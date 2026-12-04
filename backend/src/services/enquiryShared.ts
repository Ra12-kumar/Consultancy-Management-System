import type { Request } from 'express';
import { env } from '../config/env.js';
import { prisma, type Prisma, type Tx } from '../config/database.js';
import type { EnquiryStatus } from '../models/Enquiry.js';
import { logger } from '../utils/logger.js';
import { enqueueEmail } from './email.service.js';
import type { TemplateName } from './emailTemplates.js';
import { STUDENT_LABELS } from './enquiryWorkflow.js';

type Id = string;
// Ids are plain 24-character strings in PostgreSQL; kept as a function so callers read the same.
export const oid = (id: Id) => String(id);
export const frontendLink = (path: string) => `${env.FRONTEND_URL.replace(/\/+$/, '')}${path}`;
export const studentEnquiryLink = (reference: string) => frontendLink(`/student/enquiries/${reference}`);
export const adminEnquiryLink = (id: Id) => frontendLink(`/admin/enquiries/${String(id)}`);

// India time for emails and labels.
export const fmtIST = (d: Date) => new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }).format(d);

// ENQ-2026-000123 / APP-2026-000045 / SCH-2026-000007 from an atomic per-year counter.
export async function nextReference(prefix: 'ENQ' | 'APP' | 'SCH' | 'DRQ' | 'PAY' | 'RCP') {
  const year = new Date().getFullYear();
  const [c] = await prisma.$queryRaw<Array<{ seq: number }>>`
    INSERT INTO counters (id, seq) VALUES (${`${prefix.toLowerCase()}-${year}`}, 1)
    ON CONFLICT (id) DO UPDATE SET seq = counters.seq + 1 RETURNING seq`;
  return `${prefix}-${year}-${String(c!.seq).padStart(6, '0')}`;
}

export type EventActor = { user: string | null; role: string; name: string };
export const eventActor = (req?: Request): EventActor => (req?.user ? { user: req.user.id, role: req.user.role, name: req.user.name } : { user: null, role: 'system', name: 'System' });

export async function addEvent(
  enquiry: Id,
  e: { type: string; visibility: 'internal' | 'student'; actor: EventActor; fromStatus?: EnquiryStatus | null; toStatus?: EnquiryStatus | null; reason?: string; body?: string; meta?: Record<string, unknown> | null },
  tx?: Tx,
) {
  const { actor, ...rest } = e;
  return (tx ?? prisma).enquiryEvent.create({
    data: { enquiryId: String(enquiry), type: rest.type, visibility: rest.visibility, actorUserId: actor.user, actorRole: actor.role.slice(0, 20), actorName: actor.name.slice(0, 80), fromStatus: rest.fromStatus ?? null, toStatus: rest.toStatus ?? null, reason: rest.reason ?? '', body: rest.body ?? '', meta: (rest.meta ?? undefined) as Prisma.InputJsonValue | undefined },
  });
}

// Emails never block or undo the action that triggered them.
export async function safeEmail(input: { to: string; template: TemplateName; params: Record<string, string>; dedupeKey: string; related?: { type: string; id: string } }) {
  try {
    await enqueueEmail(input);
  } catch (err) {
    logger.error({ err: { name: (err as Error).name, message: (err as Error).message }, template: input.template }, 'Could not queue enquiry email');
  }
}

// Admins who can act as counsellors (and receive new-enquiry emails).
export async function counsellors() {
  return prisma.user.findMany({ where: { role: 'admin', status: 'active', permissions: { has: 'enquiries.manage' } }, select: { id: true, name: true, email: true }, orderBy: { name: 'asc' } });
}

// Everyone an enquiry can be assigned to: active counsellors and admins who handle enquiries. Counsellors are
// not sent other students' new enquiries; they hear only about the ones assigned to them.
export const ASSIGNABLE: Prisma.UserWhereInput = { status: 'active', OR: [{ role: 'counsellor' }, { role: 'admin', permissions: { has: 'enquiries.manage' } }] };
export async function assignableCounsellors() {
  return prisma.user.findMany({ where: ASSIGNABLE, select: { id: true, name: true, email: true, role: true }, orderBy: { name: 'asc' } });
}

export const statusLabel = (s: EnquiryStatus) => STUDENT_LABELS[s];
