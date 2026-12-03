import type { Request } from 'express';
import { env } from '../config/env.js';
import { prisma, type Prisma } from '../config/database.js';
import { ACTIVE_APPOINTMENT } from '../models/Appointment.js';
import { isObjectId } from '../utils/ids.js';
import { legacyAppointment } from './legacy.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';
import { actorFrom, audit } from './audit.service.js';
import { pageMeta } from './catalog.service.js';
import { autoStatus, enquiryDetail, enquiryOr404 } from './enquiryAdmin.service.js';
import { addEvent, eventActor, fmtIST, frontendLink, safeEmail } from './enquiryShared.js';
import { toAdminAppointment, toStudentAppointment } from './enquiryViews.js';
import { isOpen } from './enquiryWorkflow.js';

type Lean = Record<string, any> & { _id: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
const MODES: Record<string, string> = { phone: 'phone', video: 'video', office: 'in-person' };
const STUDENT_LINK = frontendLink('/student/appointments');
const ADMIN_LINK = frontendLink('/admin/appointments');

async function appointmentOr404(where: Prisma.AppointmentWhereInput) {
  const a = typeof where.id !== 'string' || isObjectId(where.id) ? await prisma.appointment.findFirst({ where }) : null;
  if (!a) throw ApiError.notFound('Appointment not found');
  return legacyAppointment(a) as unknown as Lean;
}

async function assertCounsellor(id: string) {
  if (!(await prisma.user.findFirst({ where: { id, role: 'admin', status: 'active', permissions: { has: 'enquiries.manage' } }, select: { id: true } }))) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'Choose a counsellor from the list', [{ field: 'counsellor', message: 'Choose a counsellor' }]);
  }
}

// A counsellor cannot be in two active sessions at once.
async function assertFree(counsellor: string, startsAt: Date, durationMinutes: number, exceptId?: string) {
  const end = new Date(startsAt.getTime() + durationMinutes * 60_000);
  // Overlap: the other session starts before this one ends and ends after this one starts.
  const clash = await prisma.$queryRaw<unknown[]>`
    SELECT 1 FROM counselling_appointments
    WHERE "counsellorId" = ${counsellor} AND status = ANY(${ACTIVE_APPOINTMENT}::text[]) AND id <> ${exceptId ?? ''}
      AND "startsAt" < ${end} AND "startsAt" + make_interval(mins => "durationMinutes") > ${startsAt}
    LIMIT 1`;
  if (clash.length) throw new ApiError(409, 'COUNSELLOR_BUSY', 'The counsellor already has a session at that time');
}

async function emailStudent(a: Lean, template: 'appointment_scheduled' | 'appointment_updated' | 'appointment_cancelled', extra: Record<string, string> = {}) {
  const [e, counsellor] = await Promise.all([prisma.enquiry.findUnique({ where: { id: a.enquiry }, select: { reference: true, studentSnapshot: true } }), prisma.user.findUnique({ where: { id: a.counsellor }, select: { name: true } })]);
  if (!e) return;
  await safeEmail({
    to: (e.studentSnapshot as { email: string; name: string }).email,
    template,
    params: { name: (e.studentSnapshot as { email: string; name: string }).name, reference: e.reference, when: fmtIST(a.startsAt), mode: MODES[a.mode]!, counsellor: counsellor?.name ?? 'your counsellor', details: a.meetingDetails, link: STUDENT_LINK, ...extra },
    dedupeKey: `appt:${a._id}:${template}:${Date.now()}`,
    related: { type: 'appointment', id: a._id },
  });
}

// ---- Admin ----

export async function scheduleAppointment(enquiryId: string, input: { startsAt: Date; durationMinutes: number; mode: string; meetingDetails: string; agenda: string; counsellor?: string }, req: Request) {
  const e = await enquiryOr404(enquiryId);
  if (!isOpen(e.status)) throw new ApiError(409, 'ENQUIRY_FINISHED', 'This enquiry is finished');
  if (input.startsAt.getTime() <= Date.now()) throw new ApiError(422, 'VALIDATION_ERROR', 'Choose a time in the future', [{ field: 'startsAt', message: 'Choose a time in the future' }]);
  const counsellor = input.counsellor ?? (e.assignedTo ? String(e.assignedTo) : req.user!.id);
  await assertCounsellor(counsellor);
  await assertFree(counsellor, input.startsAt, input.durationMinutes);
  const { counsellor: _c, ...fields } = input as typeof input & { counsellor?: string };
  const a = legacyAppointment(await prisma.appointment.create({ data: { ...fields, counsellorId: counsellor, enquiryId: e._id, studentId: e.student } })) as unknown as Lean;
  await addEvent(e._id, { type: 'appointment', visibility: 'student', actor: eventActor(req), body: `Counselling session booked for ${fmtIST(input.startsAt)} (${MODES[input.mode]}).` });
  await audit(actorFrom(req), 'appointment.scheduled', { type: 'appointment', id: a._id }, req, { enquiry: enquiryId });
  await emailStudent(a.toObject() as Lean, 'appointment_scheduled');
  if (e.callbackRequest?.requestedAt && !e.callbackRequest.handledAt) await prisma.enquiry.update({ where: { id: e._id }, data: { callbackHandledAt: new Date() } });
  await autoStatus(e, 'COUNSELLING_SCHEDULED', ['NEW', 'CONTACT_PENDING', 'CONTACTED', 'INTERESTED'], eventActor(req), 'Counselling session booked');
  return enquiryDetail(enquiryId);
}

export async function updateAppointment(id: string, patch: { startsAt?: Date; durationMinutes?: number; mode?: string; meetingDetails?: string; agenda?: string; counsellor?: string }, req: Request) {
  const a = await appointmentOr404({ id });
  if (!ACTIVE_APPOINTMENT.includes(a.status)) throw new ApiError(409, 'APPOINTMENT_CLOSED', 'This appointment is no longer active');
  if (patch.startsAt && patch.startsAt.getTime() <= Date.now()) throw new ApiError(422, 'VALIDATION_ERROR', 'Choose a time in the future', [{ field: 'startsAt', message: 'Choose a time in the future' }]);
  const counsellor = patch.counsellor ?? String(a.counsellor);
  if (patch.counsellor) await assertCounsellor(patch.counsellor);
  const startsAt = patch.startsAt ?? a.startsAt;
  const durationMinutes = patch.durationMinutes ?? a.durationMinutes;
  const timeChanged = (patch.startsAt && patch.startsAt.getTime() !== a.startsAt.getTime()) || durationMinutes !== a.durationMinutes || counsellor !== String(a.counsellor);
  if (timeChanged) await assertFree(counsellor, startsAt, durationMinutes, a._id);
  // A new time needs the student's confirmation again and a fresh reminder.
  const { counsellor: _c, ...fields } = patch;
  const updated = legacyAppointment(await prisma.appointment.update({ where: { id }, data: { ...fields, counsellorId: counsellor, ...(timeChanged && { status: 'scheduled', reminderSentAt: null }) } })) as unknown as Lean;
  await addEvent(a.enquiry, { type: 'appointment', visibility: 'student', actor: eventActor(req), body: timeChanged ? `Counselling session moved to ${fmtIST(startsAt)}.` : 'Counselling session details updated.' });
  await audit(actorFrom(req), 'appointment.updated', { type: 'appointment', id }, req, { fields: Object.keys(patch) });
  await emailStudent(updated, 'appointment_updated');
  return enquiryDetail(a.enquiry);
}

export async function closeAppointment(id: string, action: 'cancel' | 'complete' | 'no_show', note: string, req: Request) {
  const a = await appointmentOr404({ id });
  if (!ACTIVE_APPOINTMENT.includes(a.status)) throw new ApiError(409, 'APPOINTMENT_CLOSED', 'This appointment is no longer active');
  const status = { cancel: 'cancelled', complete: 'completed', no_show: 'no_show' }[action];
  await prisma.appointment.updateMany({ where: { id, status: a.status }, data: { status, outcomeNote: note } });
  const body = { cancel: `Counselling session on ${fmtIST(a.startsAt)} cancelled.${note ? ` Reason: ${note}` : ''}`, complete: 'Counselling session completed.', no_show: 'Counselling session missed.' }[action];
  // The cancellation reason is shared with the student; completion notes stay internal.
  await addEvent(a.enquiry, { type: 'appointment', visibility: 'student', actor: eventActor(req), body });
  if (action !== 'cancel' && note) await addEvent(a.enquiry, { type: 'note', visibility: 'internal', actor: eventActor(req), body: `Session notes: ${note}` });
  await audit(actorFrom(req), `appointment.${status}`, { type: 'appointment', id }, req);
  if (action === 'cancel') await emailStudent(a, 'appointment_cancelled', { reason: note });
  return enquiryDetail(a.enquiry);
}

export async function listAppointments(req: Request, q: { from?: Date; to?: Date; counsellor?: string; status?: string; page: number; limit: number }) {
  const where: Prisma.AppointmentWhereInput = {
    ...(q.counsellor && { counsellorId: q.counsellor === 'me' ? req.user!.id : q.counsellor }),
    ...(q.status && { status: q.status }),
    ...((q.from || q.to) && { startsAt: { ...(q.from && { gte: q.from }), ...(q.to && { lte: q.to }) } }),
  };
  const [rows, total] = await Promise.all([prisma.appointment.findMany({ where, orderBy: [{ startsAt: 'asc' }, { id: 'asc' }], skip: (q.page - 1) * q.limit, take: q.limit }), prisma.appointment.count({ where })]);
  const items = rows.map(legacyAppointment) as unknown as Lean[];
  const people = new Map((await prisma.user.findMany({ where: { id: { in: items.map((a) => a.counsellor) } }, select: { id: true, name: true } })).map((u) => [u.id, { ...u, _id: u.id } as unknown as Lean]));
  const enquiries = new Map((await prisma.enquiry.findMany({ where: { id: { in: items.map((a) => a.enquiry) } }, select: { id: true, reference: true, studentSnapshot: true } })).map((e) => [e.id, e]));
  return {
    items: items.map((a) => ({ ...toAdminAppointment(a, people, enquiries.get(a.enquiry)?.reference), studentName: (enquiries.get(a.enquiry)?.studentSnapshot as { name?: string } | undefined)?.name ?? null })),
    meta: pageMeta(q.page, q.limit, total),
  };
}

// ---- Student ----

const mine = (req: Request) => req.user!.id;

export async function myAppointments(req: Request) {
  const items = (await prisma.appointment.findMany({ where: { studentId: mine(req) }, orderBy: [{ startsAt: 'desc' }, { id: 'asc' }], take: 100 })).map(legacyAppointment) as unknown as Lean[];
  const people = new Map((await prisma.user.findMany({ where: { id: { in: items.map((a) => a.counsellor) } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
  const refs = new Map((await prisma.enquiry.findMany({ where: { id: { in: items.map((a) => a.enquiry) } }, select: { id: true, reference: true } })).map((e) => [e.id, e.reference]));
  return items.map((a) => toStudentAppointment(a, people.get(String(a.counsellor)) ?? 'Counsellor', refs.get(String(a.enquiry))));
}

export async function studentAppointmentAction(req: Request, id: string, action: 'confirm' | 'reschedule' | 'cancel', note: string) {
  // Scoped to the student: someone else's appointment looks like it does not exist.
  const a = await appointmentOr404({ id, studentId: mine(req) });
  const from = { confirm: ['scheduled'], reschedule: ['scheduled', 'confirmed'], cancel: ACTIVE_APPOINTMENT as string[] }[action];
  if (!from.includes(a.status)) throw new ApiError(409, 'APPOINTMENT_STATE', 'This appointment cannot be changed that way now');
  if (action !== 'confirm' && !note) throw new ApiError(422, 'VALIDATION_ERROR', 'Tell your counsellor why', [{ field: 'note', message: 'Add a short note' }]);
  const status = { confirm: 'confirmed', reschedule: 'reschedule_requested', cancel: 'cancelled' }[action];
  const r = await prisma.appointment.updateMany({ where: { id, status: a.status }, data: { status, ...(action !== 'confirm' && { studentNote: note }) } });
  if (!r.count) throw new ApiError(409, 'APPOINTMENT_STATE', 'This appointment was just changed. Reload and try again.');
  const verb = { confirm: 'confirmed', reschedule: 'asked to reschedule', cancel: 'cancelled' }[action];
  await addEvent(a.enquiry, { type: 'appointment', visibility: 'student', actor: eventActor(req), body: `You ${verb} the session on ${fmtIST(a.startsAt)}.${note ? ` Note: ${note}` : ''}` });
  if (action !== 'confirm') {
    const [counsellor, e] = await Promise.all([prisma.user.findUnique({ where: { id: a.counsellor }, select: { email: true } }), prisma.enquiry.findUnique({ where: { id: a.enquiry }, select: { reference: true } })]);
    if (counsellor) {
      await safeEmail({ to: counsellor.email, template: 'appointment_change_request', params: { name: req.user!.name, action: verb, when: fmtIST(a.startsAt), reference: e?.reference ?? '', note, link: ADMIN_LINK }, dedupeKey: `appt:${id}:${action}:${Date.now()}` });
    }
  }
  return (await myAppointments(req)).find((x) => x.id === id);
}

// ---- Reminders ----

// Emails a reminder once for each active session starting within the next 24 hours. Each appointment is claimed
// atomically (reminderSentAt), so overlapping runs or several servers never send twice. Rescheduling clears it.
export async function sendAppointmentReminders(now = new Date()) {
  const due = (await prisma.appointment.findMany({ where: { status: { in: ['scheduled', 'confirmed'] }, reminderSentAt: null, startsAt: { gt: now, lte: new Date(now.getTime() + 24 * 3_600_000) } }, orderBy: { id: 'asc' }, take: 100 })).map(legacyAppointment) as unknown as Lean[];
  let sent = 0;
  for (const a of due as Lean[]) {
    const claimed = await prisma.appointment.updateMany({ where: { id: a._id, reminderSentAt: null }, data: { reminderSentAt: now } });
    if (!claimed.count) continue;
    const [e, counsellor] = await Promise.all([prisma.enquiry.findUnique({ where: { id: a.enquiry }, select: { reference: true, studentSnapshot: true } }), prisma.user.findUnique({ where: { id: a.counsellor }, select: { name: true } })]);
    if (!e) continue;
    await safeEmail({
      to: (e.studentSnapshot as { email: string; name: string }).email,
      template: 'appointment_reminder',
      params: { name: (e.studentSnapshot as { email: string; name: string }).name, reference: e.reference, when: fmtIST(a.startsAt), mode: MODES[a.mode]!, counsellor: counsellor?.name ?? 'your counsellor', details: a.meetingDetails, link: STUDENT_LINK },
      dedupeKey: `appt-reminder:${a._id}:${a.startsAt.toISOString()}`,
    });
    sent += 1;
  }
  return sent;
}

let timer: NodeJS.Timeout | null = null;
export function startAppointmentReminders(intervalMs = 5 * 60_000) {
  if (timer || env.isTest) return stopAppointmentReminders;
  const run = () => sendAppointmentReminders().catch((err: Error) => logger.error({ err: { name: err.name, message: err.message } }, 'Appointment reminder run failed'));
  timer = setInterval(run, intervalMs);
  timer.unref();
  void run();
  return stopAppointmentReminders;
}
export function stopAppointmentReminders() {
  if (timer) clearInterval(timer);
  timer = null;
}
