import crypto from 'node:crypto';
import type { Request } from 'express';
import { env } from '../config/env.js';
import { prisma } from '../config/database.js';
import { isObjectId } from '../utils/ids.js';
import { legacyPayment } from './legacy.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';
import { actorFrom, audit } from './audit.service.js';
import { pageMeta } from './catalog.service.js';
import { addEvent, eventActor, frontendLink, nextReference, safeEmail } from './enquiryShared.js';

// Online payment of the consultancy's own service charge through Razorpay. Official college fees are never collected
// here. A payment is "paid" only after the signature from Razorpay is verified on the server (checkout callback or
// webhook); the browser's word is never trusted.

type Lean = Record<string, any> & { _id: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
const P = (p: Parameters<typeof legacyPayment>[0]) => legacyPayment(p) as unknown as Lean;
const OPEN = ['requested', 'pending', 'failed'];
const inr = (minor: number) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(minor / 100);

// ---- Razorpay client (replaceable in tests) ----

type OrderRequest = { amount: number; currency: 'INR'; receipt: string; notes: Record<string, string> };
type RazorpayClient = { createOrder(o: OrderRequest): Promise<{ id: string; amount: number; currency: string; status: string }> };

const httpClient: RazorpayClient = {
  async createOrder(order) {
    const auth = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64');
    const res = await fetch('https://api.razorpay.com/v1/orders', { method: 'POST', headers: { authorization: `Basic ${auth}`, 'content-type': 'application/json' }, body: JSON.stringify(order), signal: AbortSignal.timeout(15_000) });
    const json = (await res.json().catch(() => null)) as { id?: string; amount?: number; currency?: string; status?: string; error?: { description?: string } } | null;
    if (!res.ok || !json?.id) {
      logger.error({ status: res.status, reason: json?.error?.description ?? 'unknown' }, 'Razorpay order creation failed');
      throw new ApiError(502, 'PAYMENT_PROVIDER_ERROR', 'The payment service is not available right now. Please try again shortly.');
    }
    return { id: json.id, amount: json.amount!, currency: json.currency!, status: json.status! };
  },
};
let client: RazorpayClient = httpClient;
let configured = () => env.paymentsConfigured;
export function setRazorpayClient(c: RazorpayClient | null, opts?: { configured?: boolean; keySecret?: string; webhookSecret?: string }) {
  client = c ?? httpClient;
  configured = opts?.configured === undefined ? () => env.paymentsConfigured : () => opts.configured!;
  secrets = { key: opts?.keySecret, webhook: opts?.webhookSecret };
}
let secrets: { key?: string; webhook?: string } = {};
const keySecret = () => secrets.key ?? env.RAZORPAY_KEY_SECRET ?? '';
const webhookSecret = () => secrets.webhook ?? env.RAZORPAY_WEBHOOK_SECRET ?? '';

const hmac = (key: string, data: string | Buffer) => crypto.createHmac('sha256', key).update(data).digest('hex');
function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---- Views ----

const toPayment = (p: Lean) => ({
  reference: p.reference,
  id: p._id,
  description: p.description,
  amountMinor: p.amountMinor,
  currency: p.currency,
  status: p.status,
  receiptNumber: p.receiptNumber,
  paidAt: p.paidAt ?? null,
  razorpayPaymentId: p.razorpayPaymentId,
  enquiry: p.enquiry ? String(p.enquiry) : null,
  createdAt: p.createdAt,
});

export const paymentsStatus = () => ({ enabled: configured(), keyId: configured() ? (env.RAZORPAY_KEY_ID ?? 'rzp_test_stub') : null });

// ---- Admin (payments.manage) ----

export async function requestPayment(enquiryId: string, input: { amountMinor: number; description: string }, req: Request) {
  const e = isObjectId(enquiryId) ? await prisma.enquiry.findUnique({ where: { id: enquiryId }, select: { id: true, studentId: true, studentSnapshot: true } }) : null;
  if (!e) throw ApiError.notFound('Enquiry not found');
  const snap = e.studentSnapshot as { email: string; name: string };
  const p = await prisma.payment.create({ data: { ...input, reference: await nextReference('PAY'), studentId: e.studentId, enquiryId: e.id, requestedById: req.user!.id } });
  await addEvent(e.id, { type: 'message', visibility: 'student', actor: eventActor(req), body: `Payment request ${p.reference}: ${inr(input.amountMinor)} – ${input.description || 'consultancy service charge'}.` });
  await audit(actorFrom(req), 'payment.requested', { type: 'payment', id: p.id }, req, { amountMinor: input.amountMinor, enquiry: enquiryId });
  await safeEmail({ to: snap.email, template: 'payment_request', params: { name: snap.name, reference: p.reference, amount: inr(input.amountMinor), description: input.description, link: frontendLink('/student/payments') }, dedupeKey: `pay-req:${p.id}` });
  return toPayment(P(p));
}

export async function cancelPayment(id: string, req: Request) {
  const r = isObjectId(id) ? await prisma.payment.updateMany({ where: { id, status: { in: OPEN } }, data: { status: 'cancelled' } }) : { count: 0 };
  if (r.count !== 1) throw new ApiError(409, 'PAYMENT_LOCKED', 'Only an unpaid request can be cancelled');
  await audit(actorFrom(req), 'payment.cancelled', { type: 'payment', id }, req);
  return toPayment(P((await prisma.payment.findUnique({ where: { id } }))!));
}

export async function adminPayments(q: { status?: string; page: number; limit: number }) {
  const where = q.status ? { status: q.status } : {};
  const [rows, total] = await Promise.all([prisma.payment.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (q.page - 1) * q.limit, take: q.limit }), prisma.payment.count({ where })]);
  const items = rows.map(P);
  const students = new Map((await prisma.user.findMany({ where: { id: { in: items.map((p) => p.student) } }, select: { id: true, name: true, email: true } })).map((u) => [u.id, u]));
  return { items: items.map((p) => ({ ...toPayment(p), studentName: students.get(p.student)?.name ?? '—', studentEmail: students.get(p.student)?.email ?? '' })), meta: pageMeta(q.page, q.limit, total) };
}

// ---- Student ----

const mine = async (req: Request, reference: string) => {
  const row = await prisma.payment.findFirst({ where: { reference, studentId: req.user!.id } });
  const p = row ? P(row) : null;
  if (!p) throw ApiError.notFound('Payment not found');
  return p;
};

export async function myPayments(req: Request) {
  return { payments: (await prisma.payment.findMany({ where: { studentId: req.user!.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] })).map((p) => toPayment(P(p))), ...paymentsStatus() };
}

export async function myPayment(req: Request, reference: string) {
  const p = await mine(req, reference);
  const u = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true, email: true } });
  return { ...toPayment(p), payer: { name: u?.name ?? '', email: u?.email ?? '' } };
}

// Creates (or reuses) the Razorpay order for a payment request; returns what the checkout widget needs.
export async function createOrder(req: Request, reference: string) {
  if (!configured()) throw new ApiError(503, 'PAYMENTS_DISABLED', 'Online payment is not available yet. Please contact your counsellor.');
  const p = await mine(req, reference);
  if (!['requested', 'pending', 'failed'].includes(p.status)) throw new ApiError(409, 'PAYMENT_LOCKED', 'This payment is already completed or cancelled');
  let orderId = p.razorpayOrderId as string | null;
  if (!orderId || p.status === 'failed') {
    const order = await client.createOrder({ amount: p.amountMinor, currency: 'INR', receipt: p.reference, notes: { reference: p.reference } });
    if (order.amount !== p.amountMinor) throw new ApiError(502, 'PAYMENT_PROVIDER_ERROR', 'The payment service returned an unexpected amount');
    orderId = order.id;
    await prisma.payment.updateMany({ where: { id: p._id, status: p.status }, data: { razorpayOrderId: orderId, status: 'pending', failureReason: '' } });
  }
  const u = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true, email: true, mobile: true } });
  return { keyId: paymentsStatus().keyId, orderId, amount: p.amountMinor, currency: 'INR', name: env.APP_NAME, description: p.description || 'Consultancy service charge', reference: p.reference, prefill: { name: u?.name ?? '', email: u?.email ?? '', contact: u?.mobile ?? '' } };
}

// Money arrived for a request an admin had cancelled. It is not marked paid; it is recorded (once) and the
// payments admins are asked to refund it or contact the student.
async function flagPaidAfterCancel(p: Lean, paymentId: string, via: string, req?: Request) {
  const first = await prisma.payment.updateMany({
    where: { id: p._id, status: 'cancelled', razorpayPaymentId: null },
    data: { razorpayPaymentId: paymentId, failureReason: 'Money received after this request was cancelled: refund it in Razorpay or contact the student.' },
  });
  if (!first.count) return;
  logger.error({ reference: p.reference, razorpayPaymentId: paymentId }, 'Payment received for a cancelled request');
  await audit(req ? actorFrom(req) : { user: null, role: 'system', label: `Razorpay ${via}` }, 'payment.received_after_cancel', { type: 'payment', id: p._id }, req, { via, amountMinor: p.amountMinor, razorpayPaymentId: paymentId });
  const admins = await prisma.user.findMany({ where: { role: 'admin', status: 'active', permissions: { has: 'payments.manage' } }, select: { email: true } });
  for (const to of new Set([...admins.map((a) => a.email), ...env.ADMIN_NOTIFY_EMAILS])) {
    await safeEmail({ to, template: 'payment_after_cancel', params: { reference: p.reference, amount: inr(p.amountMinor), paymentId, link: frontendLink('/admin/payments') }, dedupeKey: `pay-after-cancel:${p._id}:${to}` });
  }
}

async function markPaid(p: Lean, paymentId: string, via: string, req?: Request) {
  const receiptNumber = await nextReference('RCP');
  const r = await prisma.payment.updateMany({ where: { id: p._id, status: { in: OPEN } }, data: { status: 'paid', razorpayPaymentId: paymentId, receiptNumber, paidAt: new Date() } });
  const updated = r.count === 1 ? P((await prisma.payment.findUnique({ where: { id: p._id } }))!) : null;
  if (!updated) {
    const current = P((await prisma.payment.findUnique({ where: { id: p._id } }))!);
    if (current.status === 'cancelled') await flagPaidAfterCancel(current, paymentId, via, req);
    return current; // otherwise already paid (idempotent)
  }
  const u = await prisma.user.findUnique({ where: { id: p.student }, select: { name: true, email: true } });
  if (p.enquiry) await addEvent(p.enquiry, { type: 'message', visibility: 'student', actor: req ? eventActor(req) : { user: null, role: 'system', name: 'Payments' }, body: `Payment received: ${inr(p.amountMinor)} (receipt ${receiptNumber}).` });
  await audit(req ? actorFrom(req) : { user: null, role: 'system', label: `Razorpay ${via}` }, 'payment.paid', { type: 'payment', id: p._id }, req, { via, amountMinor: p.amountMinor, razorpayPaymentId: paymentId });
  if (u) await safeEmail({ to: u.email, template: 'payment_receipt', params: { name: u.name, reference: p.reference, receipt: receiptNumber, amount: inr(p.amountMinor), description: p.description, link: frontendLink(`/student/payments/${p.reference}`) }, dedupeKey: `pay-rcpt:${p._id}` });
  return updated;
}

// Checkout callback: the signature proves Razorpay produced this payment for this order.
export async function verifyCheckout(req: Request, reference: string, input: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string }) {
  const p = await mine(req, reference);
  if (!p.razorpayOrderId || p.razorpayOrderId !== input.razorpay_order_id) throw new ApiError(422, 'PAYMENT_MISMATCH', 'This payment does not match the order');
  if (!safeEqual(hmac(keySecret(), `${input.razorpay_order_id}|${input.razorpay_payment_id}`), input.razorpay_signature)) {
    await audit(actorFrom(req), 'payment.signature_rejected', { type: 'payment', id: p._id }, req);
    throw new ApiError(422, 'PAYMENT_SIGNATURE_INVALID', 'We could not confirm this payment. If money was taken, it will be confirmed automatically or refunded.');
  }
  const result = await markPaid(p, input.razorpay_payment_id, 'checkout', req);
  if (result.status === 'cancelled') throw new ApiError(409, 'PAYMENT_CANCELLED', 'This payment request was cancelled, but your payment came through. Our team has been told and will contact you about a refund. Please do not pay again.');
  return toPayment(result);
}

// Razorpay webhook (payment.captured / order.paid / payment.failed), verified with the webhook secret on the raw body.
export async function handleWebhook(rawBody: Buffer | undefined, signature: string | undefined) {
  if (!webhookSecret() || !rawBody || !signature || !safeEqual(hmac(webhookSecret(), rawBody), signature)) throw new ApiError(400, 'BAD_SIGNATURE', 'Invalid webhook signature');
  const event = JSON.parse(rawBody.toString('utf8')) as { event?: string; payload?: { payment?: { entity?: { id?: string; order_id?: string; error_description?: string } } } };
  const entity = event.payload?.payment?.entity;
  if (!entity?.order_id) return { handled: false };
  const row = await prisma.payment.findFirst({ where: { razorpayOrderId: entity.order_id } });
  const p = row ? P(row) : null;
  if (!p) return { handled: false };
  if (event.event === 'payment.captured' || event.event === 'order.paid') {
    await markPaid(p, entity.id ?? '', 'webhook');
    return { handled: true };
  }
  if (event.event === 'payment.failed') {
    await prisma.payment.updateMany({ where: { id: p._id, status: 'pending' }, data: { status: 'failed', failureReason: (entity.error_description ?? 'Payment failed').slice(0, 300) } });
    return { handled: true };
  }
  return { handled: false };
}
