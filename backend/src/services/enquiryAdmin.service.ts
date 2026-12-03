import type { Request } from 'express';
import { env } from '../config/env.js';
import { Prisma, prisma } from '../config/database.js';
import { ACTIVE_APPOINTMENT } from '../models/Appointment.js';
import { FINISHED_STATUSES, PIPELINE, type EnquiryStatus } from '../models/Enquiry.js';
import { ApiError } from '../utils/ApiError.js';
import { isObjectId } from '../utils/ids.js';
import { actorFrom, audit } from './audit.service.js';
import { pageMeta } from './catalog.service.js';
import { ENQUIRY_INCLUDE, legacyEnquiry } from './legacy.js';
import { csvCell } from './reports.service.js';
import { ASSIGNABLE, addEvent, adminEnquiryLink, assignableCounsellors, frontendLink, eventActor, safeEmail, statusLabel, studentEnquiryLink, type EventActor } from './enquiryShared.js';
import { toAdminEnquiry } from './enquiryViews.js';
import { APPLICATION_GATES, NOTIFY_STATUSES, allowedTransitions, isOpen, reasonRequired } from './enquiryWorkflow.js';

type Lean = Record<string, any> & { _id: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
const invalid = (field: string, message: string, code = 'VALIDATION_ERROR') => new ApiError(422, code, message, [{ field, message }]);

// An enquiry in the shape the views read (preferences, documents and callback request nested as before).
export async function loadEnquiry(where: Prisma.EnquiryWhereInput) {
  const e = await prisma.enquiry.findFirst({ where, include: ENQUIRY_INCLUDE });
  return e ? (legacyEnquiry(e) as unknown as Lean) : null;
}

export async function enquiryOr404(id: string) {
  const e = isObjectId(id) ? await loadEnquiry({ id }) : null;
  if (!e) throw ApiError.notFound('Enquiry not found');
  return e;
}

const touch = (id: string) => prisma.enquiry.update({ where: { id }, data: { lastActivityAt: new Date() } });

async function notifyStatus(e: Lean, to: EnquiryStatus, message: string) {
  if (!NOTIFY_STATUSES.includes(to)) return;
  await safeEmail({
    to: e.studentSnapshot.email,
    template: 'enquiry_status',
    params: { reference: e.reference, name: e.studentSnapshot.name, status: statusLabel(to), message, link: studentEnquiryLink(e.reference) },
    dedupeKey: `enq-status:${e._id}:${to}:${Date.now()}`,
    related: { type: 'enquiry', id: e._id },
  });
}

// Moves the status as a side effect of another action (an appointment or a document request), only forward from
// the given earlier statuses. Recorded and emailed like a manual change.
export async function autoStatus(e: Lean, to: EnquiryStatus, fromAllowed: EnquiryStatus[], actor: EventActor, note: string) {
  if (!fromAllowed.includes(e.status)) return e;
  const r = await prisma.enquiry.updateMany({ where: { id: e._id, status: e.status }, data: { status: to, studentMessage: '', lastActivityAt: new Date() } });
  if (r.count !== 1) return e;
  const updated = (await enquiryOr404(e._id))!;
  await addEvent(e._id, { type: 'status_change', visibility: 'student', actor, fromStatus: e.status, toStatus: to, reason: note, body: '' });
  await notifyStatus(updated, to, '');
  return updated;
}

// ---- Lists ----

type Filters = { q?: string; status?: EnquiryStatus; open?: 'yes'; assigned?: string; course?: string; college?: string; state?: string; from?: Date; to?: Date; followUpDue?: 'yes'; followUpFrom?: Date; followUpTo?: Date; quick?: 'new' | 'today' | 'overdue' | 'admitted' | 'callback'; source?: string; sort: 'newest' | 'oldest' | 'activity' | 'follow_up' };
type ListQuery = Filters & { page: number; limit: number };

// Start and end of today in India (follow-ups are planned in IST).
export function istDay(now = new Date()) {
  const offset = 330 * 60_000;
  const start = new Date(Math.floor((now.getTime() + offset) / 86_400_000) * 86_400_000 - offset);
  return { start, end: new Date(start.getTime() + 86_400_000) };
}

// "Contains", ignoring case, with the input's own % and _ taken literally.
const like = (v: string) => `%${v.replace(/[\\%_]/g, '\\$&')}%`;

async function enquiryFilter(req: Request, q: Filters): Promise<Prisma.EnquiryWhereInput> {
  const and: Prisma.EnquiryWhereInput[] = [];
  if (q.q) {
    const t = like(q.q.trim());
    const found = await prisma.$queryRaw<Array<{ id: string }>>`SELECT id FROM enquiries WHERE reference ILIKE ${t} OR "studentSnapshot"->>'name' ILIKE ${t} OR "studentSnapshot"->>'email' ILIKE ${t} OR "studentSnapshot"->>'mobile' ILIKE ${t}`;
    and.push({ id: { in: found.map((r) => r.id) } });
  }
  // As before: one status condition, which later filters may replace.
  let status: Prisma.EnquiryWhereInput['status'] = q.status ? q.status : q.open === 'yes' ? { notIn: FINISHED_STATUSES } : undefined;
  let followUpAt: Prisma.EnquiryWhereInput['followUpAt'];
  if (q.assigned === 'me') and.push({ assignedToId: req.user!.id });
  else if (q.assigned === 'unassigned') and.push({ assignedToId: null });
  else if (q.assigned) and.push({ assignedToId: q.assigned });
  if (q.course) and.push({ courses: { some: { courseId: q.course } } });
  if (q.college) and.push({ colleges: { some: { collegeId: q.college } } });
  if (q.state) and.push({ studentState: { equals: q.state, mode: 'insensitive' } });
  if (q.source) and.push({ source: q.source });
  if (q.from || q.to) and.push({ createdAt: { ...(q.from && { gte: q.from }), ...(q.to && { lte: q.to }) } });
  // Optional follow-up date range (e.g. a week in the counsellor calendar).
  if (q.followUpFrom || q.followUpTo) followUpAt = { ...(q.followUpFrom && { gte: q.followUpFrom }), ...(q.followUpTo && { lte: q.followUpTo }) };
  if (q.followUpDue === 'yes') {
    followUpAt = { lte: new Date() };
    status = status ?? { notIn: FINISHED_STATUSES };
  }
  const openOnly = () => (status = status ?? { notIn: FINISHED_STATUSES });
  if (q.quick === 'new') status = 'NEW';
  if (q.quick === 'admitted') status = 'ADMITTED';
  if (q.quick === 'today') {
    const { start, end } = istDay();
    followUpAt = { gte: start, lt: end };
    openOnly();
  }
  if (q.quick === 'overdue') {
    followUpAt = { lt: istDay().start };
    openOnly();
  }
  if (q.quick === 'callback') {
    and.push({ callbackRequestedAt: { not: null }, callbackHandledAt: null });
    openOnly();
  }
  if (status !== undefined) and.push({ status });
  if (followUpAt !== undefined) and.push({ followUpAt });
  return { AND: and };
}

// MongoDB's order: an empty follow-up date sorts first when ascending.
const SORTS: Record<Filters['sort'], Prisma.EnquiryOrderByWithRelationInput[]> = {
  newest: [{ createdAt: 'desc' }],
  oldest: [{ createdAt: 'asc' }],
  activity: [{ lastActivityAt: 'desc' }],
  follow_up: [{ followUpAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
};
const orderOf = (sort: Filters['sort']) => [...SORTS[sort], { id: 'asc' as const }];

async function listRows(items: Lean[]) {
  const people = new Map((await prisma.user.findMany({ where: { id: { in: items.map((i) => i.assignedTo).filter(Boolean) } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
  const courseNames = new Map((await prisma.course.findMany({ where: { id: { in: items.flatMap((i) => i.preferences!.courses) } }, select: { id: true, name: true } })).map((c) => [c.id, c.name]));
  const collegeNames = new Map((await prisma.college.findMany({ where: { id: { in: items.flatMap((i) => i.preferences!.colleges ?? []) } }, select: { id: true, name: true } })).map((c) => [c.id, c.name]));
  const now = Date.now();
  return items.map((e) => ({
    id: e._id,
    reference: e.reference,
    status: e.status,
    studentName: e.studentSnapshot!.name,
    studentEmail: e.studentSnapshot!.email,
    studentMobile: e.studentSnapshot!.mobile ?? null,
    place: [e.studentSnapshot!.city, e.studentSnapshot!.state].filter(Boolean).join(', '),
    courses: e.preferences!.courses.map((c: unknown) => courseNames.get(String(c)) ?? '—'),
    colleges: (e.preferences!.colleges ?? []).map((c: unknown) => collegeNames.get(String(c)) ?? '—'),
    assignedTo: e.assignedTo ? (people.get(String(e.assignedTo)) ?? '—') : null,
    source: e.source ?? 'direct',
    callbackTime: e.callbackTime ?? 'any',
    callbackRequested: Boolean(e.callbackRequest?.requestedAt && !e.callbackRequest.handledAt),
    lastContactAt: e.lastContactAt ?? null,
    followUpAt: e.followUpAt ?? null,
    followUpDue: Boolean(e.followUpAt && e.followUpAt.getTime() <= now && isOpen(e.status as EnquiryStatus)),
    createdAt: e.createdAt,
    lastActivityAt: e.lastActivityAt,
  }));
}

const MAX_EXPORT = 5000;
const EXPORT_FIELDS = ['reference', 'status', 'createdAt', 'studentName', 'studentEmail', 'studentMobile', 'place', 'courses', 'colleges', 'source', 'callbackTime', 'assignedTo', 'lastContactAt', 'followUpAt'] as const;

// The enquiry list as CSV, with the same filters as the screen. Personal data, so it is audited.
export async function exportEnquiries(req: Request, q: Filters) {
  const where = await enquiryFilter(req, q);
  const items = (await prisma.enquiry.findMany({ where, orderBy: orderOf(q.sort), take: MAX_EXPORT + 1, include: ENQUIRY_INCLUDE })).map(legacyEnquiry) as unknown as Lean[];
  if (items.length > MAX_EXPORT) throw new ApiError(422, 'TOO_MANY_ROWS', `More than ${MAX_EXPORT} enquiries match. Narrow the filters (for example a date range).`);
  const rows = await listRows(items);
  const cell = (r: (typeof rows)[number], f: (typeof EXPORT_FIELDS)[number]) => {
    const v = r[f];
    if (Array.isArray(v)) return v.join('; ');
    if (v instanceof Date) return v.toISOString();
    return v;
  };
  const csv = [EXPORT_FIELDS.map(csvCell).join(','), ...rows.map((r) => EXPORT_FIELDS.map((f) => csvCell(cell(r, f))).join(','))].join('\r\n');
  await audit(actorFrom(req), 'enquiry.exported', { type: 'report', id: 'enquiries' }, req, { rows: rows.length, filters: q, personalData: ['studentName', 'studentEmail', 'studentMobile'] });
  return { csv: `\uFEFF${csv}\r\n`, filename: `enquiries-${new Date().toISOString().slice(0, 10)}.csv`, rows: rows.length };
}

export async function listEnquiries(req: Request, q: ListQuery) {
  const where = await enquiryFilter(req, q);
  const [items, total] = await Promise.all([prisma.enquiry.findMany({ where, orderBy: orderOf(q.sort), skip: (q.page - 1) * q.limit, take: q.limit, include: ENQUIRY_INCLUDE }), prisma.enquiry.count({ where })]);
  return { items: await listRows(items.map(legacyEnquiry) as unknown as Lean[]), meta: pageMeta(q.page, q.limit, total) };
}

export async function enquiryDetail(id: string) {
  return toAdminEnquiry(await enquiryOr404(id));
}

export async function listCounsellors() {
  return (await assignableCounsellors()).map((u) => ({ id: u.id, name: u.name, email: u.email, role: u.role }));
}

// ---- Assignment and follow-up ----

export async function updateEnquiry(id: string, patch: { assignedTo?: string | null; followUpAt?: Date | null }, req: Request) {
  const e = await enquiryOr404(id);
  const set: Prisma.EnquiryUncheckedUpdateInput = { lastActivityAt: new Date() };
  if (patch.assignedTo !== undefined) {
    if (patch.assignedTo && !(await prisma.user.findFirst({ where: { id: patch.assignedTo, ...ASSIGNABLE }, select: { id: true } }))) throw invalid('assignedTo', 'Choose a counsellor from the list');
    set.assignedToId = patch.assignedTo || null;
  }
  if (patch.followUpAt !== undefined) set.followUpAt = patch.followUpAt;
  await prisma.enquiry.update({ where: { id }, data: set });

  if (patch.assignedTo !== undefined && String(patch.assignedTo ?? '') !== String(e.assignedTo ?? '')) {
    const counsellor = patch.assignedTo ? await prisma.user.findUnique({ where: { id: patch.assignedTo }, select: { id: true, name: true, email: true, role: true } }) : null;
    await addEvent(id, { type: 'assignment', visibility: 'internal', actor: eventActor(req), body: counsellor ? `Assigned to ${counsellor.name}` : 'Unassigned' });
    if (counsellor && counsellor.id !== req.user!.id) {
      const course = e.preferences.courses[0] ? await prisma.course.findUnique({ where: { id: e.preferences.courses[0] }, select: { name: true } }) : null;
      await safeEmail({ to: counsellor.email, template: 'enquiry_assigned', params: { reference: e.reference, name: e.studentSnapshot.name, course: course?.name ?? 'a course', assignedBy: req.user!.name, link: counsellor.role === 'counsellor' ? frontendLink(`/counsellor/enquiries/${id}`) : adminEnquiryLink(id) }, dedupeKey: `enq-assign:${id}:${counsellor.id}:${Date.now()}` });
    }
    await audit(actorFrom(req), 'enquiry.assigned', { type: 'enquiry', id }, req, { assignedTo: patch.assignedTo ?? null });
  }
  if (patch.followUpAt !== undefined && String(patch.followUpAt ?? '') !== String(e.followUpAt ?? '')) {
    await addEvent(id, { type: 'follow_up', visibility: 'internal', actor: eventActor(req), body: patch.followUpAt ? `Follow-up set for ${patch.followUpAt.toISOString()}` : 'Follow-up cleared', meta: { followUpAt: patch.followUpAt } });
  }
  return enquiryDetail(id);
}

// ---- Status ----

export async function changeStatus(id: string, input: { fromStatus: EnquiryStatus; toStatus: EnquiryStatus; reason: string; studentMessage: string }, req: Request) {
  const e = await enquiryOr404(id);
  if (e.status !== input.fromStatus) throw new ApiError(409, 'STATUS_CHANGED', 'This enquiry was updated by someone else. Reload to see its current status.');
  if (input.toStatus === 'ADMITTED') throw invalid('toStatus', 'Admission is confirmed from a college application with evidence, not set directly', 'USE_CONFIRM_ADMISSION');
  if (!allowedTransitions(e.status).includes(input.toStatus)) throw invalid('toStatus', `An enquiry cannot move from ${e.status} to ${input.toStatus}`, 'INVALID_TRANSITION');
  if (reasonRequired(e.status, input.toStatus) && !input.reason) throw invalid('reason', 'Give a reason for this change');
  const gate = APPLICATION_GATES[input.toStatus];
  if (gate && !(await prisma.admissionApplication.findFirst({ where: { enquiryId: e._id, status: { in: gate.statuses } }, select: { id: true } }))) throw invalid('toStatus', gate.message, 'NEEDS_APPLICATION');

  const r = await prisma.enquiry.updateMany({ where: { id, status: input.fromStatus }, data: { status: input.toStatus, studentMessage: input.studentMessage, lastActivityAt: new Date() } });
  if (r.count !== 1) throw new ApiError(409, 'STATUS_CHANGED', 'This enquiry was updated by someone else. Reload to see its current status.');
  const updated = await enquiryOr404(id);
  await addEvent(id, { type: 'status_change', visibility: 'student', actor: eventActor(req), fromStatus: input.fromStatus, toStatus: input.toStatus, reason: input.reason, body: input.studentMessage });
  await audit(actorFrom(req), 'enquiry.status_changed', { type: 'enquiry', id }, req, { from: input.fromStatus, to: input.toStatus });
  await notifyStatus(updated as Lean, input.toStatus, input.studentMessage);
  return enquiryDetail(id);
}

// ---- Notes, contact attempts and messages ----

export async function addNote(id: string, body: string, req: Request) {
  await enquiryOr404(id);
  await addEvent(id, { type: 'note', visibility: 'internal', actor: eventActor(req), body });
  await touch(id);
  return enquiryDetail(id);
}

export async function addContactAttempt(id: string, input: { channel: string; outcome: string; note: string }, req: Request) {
  const e = await enquiryOr404(id);
  await addEvent(id, { type: 'contact_attempt', visibility: 'internal', actor: eventActor(req), body: input.note, meta: { channel: input.channel, outcome: input.outcome } });
  const now = new Date();
  await prisma.enquiry.update({ where: { id }, data: { lastActivityAt: now, lastContactAt: now, ...(e.callbackRequest?.requestedAt && !e.callbackRequest.handledAt && { callbackHandledAt: now }) } });
  // Reaching the student for the first time moves a new enquiry to CONTACTED.
  if (input.outcome === 'reached') await autoStatus(e, 'CONTACTED', ['NEW', 'CONTACT_PENDING'], eventActor(req), `Reached by ${input.channel}`);
  return enquiryDetail(id);
}

export async function replyToStudent(id: string, body: string, req: Request) {
  const e = await enquiryOr404(id);
  const ev = await addEvent(id, { type: 'message', visibility: 'student', actor: eventActor(req), body });
  await prisma.enquiry.update({ where: { id }, data: { lastActivityAt: new Date(), lastContactAt: new Date() } });
  await safeEmail({ to: e.studentSnapshot.email, template: 'enquiry_message', params: { reference: e.reference, from: `${req.user!.name} (${env.APP_NAME})`, body, link: studentEnquiryLink(e.reference) }, dedupeKey: `enq-msg:${ev.id}` });
  return enquiryDetail(id);
}

// ---- Documents checklist (names only; uploads arrive in a later stage) ----

const DOC_STAGE_BEFORE: EnquiryStatus[] = PIPELINE.slice(0, PIPELINE.indexOf('DOCUMENTS_PENDING')) as EnquiryStatus[];

async function emailDocuments(e: Lean, key: string) {
  const pending = (e.documents ?? []).filter((d: Lean) => d.status === 'requested').map((d: Lean) => d.name);
  if (!pending.length) return false;
  await safeEmail({ to: e.studentSnapshot.email, template: 'documents_requested', params: { reference: e.reference, name: e.studentSnapshot.name, documents: pending.join(', '), link: studentEnquiryLink(e.reference) }, dedupeKey: key });
  return true;
}

export async function requestDocuments(id: string, input: { names: string[]; note: string }, req: Request) {
  const e = await enquiryOr404(id);
  if ((e.documents?.length ?? 0) + input.names.length > 20) throw invalid('names', 'An enquiry can track up to 20 documents');
  // New documents go to the end of the checklist; the enquiry row is locked so parallel requests keep their order.
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM enquiries WHERE id = ${id} FOR UPDATE`;
    const last = await tx.enquiryDocument.aggregate({ where: { enquiryId: id }, _max: { position: true } });
    const start = (last._max.position ?? -1) + 1;
    await tx.enquiryDocument.createMany({ data: input.names.map((name, i) => ({ enquiryId: id, position: start + i, name, note: input.note })) });
    await tx.enquiry.update({ where: { id }, data: { lastActivityAt: new Date() } });
  });
  const updated = await enquiryOr404(id);
  const ev = await addEvent(id, { type: 'document', visibility: 'student', actor: eventActor(req), body: `Documents requested: ${input.names.join(', ')}${input.note ? `. ${input.note}` : ''}` });
  await emailDocuments(updated, `docs:${ev.id}`);
  await autoStatus(updated, 'DOCUMENTS_PENDING', DOC_STAGE_BEFORE, eventActor(req), 'Documents requested');
  await audit(actorFrom(req), 'enquiry.documents_requested', { type: 'enquiry', id }, req, { names: input.names });
  return enquiryDetail(id);
}

export async function updateDocument(id: string, docId: string, input: { status?: 'requested' | 'received' | 'waived'; note?: string }, req: Request) {
  const e = await enquiryOr404(id);
  const doc = (e.documents ?? []).find((d: Lean) => String(d._id) === docId);
  if (!doc) throw ApiError.notFound('Document not found');
  await prisma.$transaction([
    prisma.enquiryDocument.updateMany({
      where: { id: docId, enquiryId: id },
      data: { ...(input.status && { status: input.status, receivedAt: input.status === 'received' ? new Date() : null }), ...(input.note !== undefined && { note: input.note }) },
    }),
    prisma.enquiry.update({ where: { id }, data: { lastActivityAt: new Date() } }),
  ]);
  if (input.status && input.status !== doc.status) {
    await addEvent(id, { type: 'document', visibility: 'student', actor: eventActor(req), body: `${doc.name}: ${{ requested: 'requested again', received: 'received', waived: 'no longer needed' }[input.status]}` });
  }
  return enquiryDetail(id);
}

export async function remindDocuments(id: string) {
  const e = await enquiryOr404(id);
  const day = new Date().toISOString().slice(0, 10);
  if (!(await emailDocuments(e, `docs-remind:${id}:${day}`))) throw new ApiError(409, 'NOTHING_TO_REMIND', 'No documents are waiting');
  return { reminded: true };
}

// ---- Dashboard counts ----

export type DashboardFilter = { from?: Date; to?: Date; course?: string; college?: string; state?: string; status?: EnquiryStatus; scholarshipStatus?: string };

// Enquiry-based dashboard figures, optionally narrowed by date, course, college, state and status.
export async function enquiryCounts(f: DashboardFilter = {}) {
  const base: Prisma.EnquiryWhereInput = {
    ...((f.from || f.to) && { createdAt: { ...(f.from && { gte: f.from }), ...(f.to && { lte: f.to }) } }),
    ...(f.course && { courses: { some: { courseId: f.course } } }),
    ...(f.college && { colleges: { some: { collegeId: f.college } } }),
    ...(f.state && { studentState: { equals: f.state, mode: 'insensitive' } }),
    ...(f.status && { status: f.status }),
  };
  const filtered = Object.keys(base).length > 0;
  const scope = filtered ? { enquiryId: { in: (await prisma.enquiry.findMany({ where: base, select: { id: true } })).map((e) => e.id) } } : {};
  const now = new Date();
  const week = new Date(now.getTime() + 7 * 86_400_000);
  const open: Prisma.EnquiryWhereInput = { ...base, status: f.status ? f.status : { notIn: FINISHED_STATUSES } };
  const { start: todayStart, end: todayEnd } = istDay(now);
  const trendFrom = new Date(todayStart.getTime() - 29 * 86_400_000);
  const [total, fresh, unassigned, openCount, followUpsDue, inProgress, admitted, upcoming, recent, pending, interested, followingUp, followUpsToday, followUpsOverdue, callbackRequests, trendRows, statuses, topColleges, sources] = await Promise.all([
    prisma.enquiry.count({ where: base }),
    f.status && f.status !== 'NEW' ? Promise.resolve(0) : prisma.enquiry.count({ where: { ...base, status: 'NEW' } }),
    prisma.enquiry.count({ where: { ...open, assignedToId: null } }),
    prisma.enquiry.count({ where: open }),
    prisma.enquiry.count({ where: { ...open, followUpAt: { lte: now } } }),
    prisma.admissionApplication.count({ where: { ...scope, status: { in: ['planned', 'submitted', 'offer_received'] } } }),
    // Only admissions confirmed with evidence count as confirmed.
    prisma.admissionApplication.count({ where: { ...scope, status: 'admitted', evidenceVerifiedAt: { not: null } } }),
    prisma.appointment.count({ where: { ...scope, status: { in: ACTIVE_APPOINTMENT }, startsAt: { gte: now, lte: week } } }),
    prisma.enquiry.findMany({ where: base, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 6, select: { id: true, reference: true, status: true, studentSnapshot: true, createdAt: true } }),
    prisma.enquiry.count({ where: { ...base, status: f.status ?? { in: ['NEW', 'CONTACT_PENDING'] } } }),
    prisma.enquiry.count({ where: { ...base, status: f.status ?? 'INTERESTED' } }),
    // Open enquiries the team has started working (contacted or later) that have a follow-up planned.
    prisma.enquiry.count({ where: { ...open, ...(f.status ? {} : { status: { notIn: [...FINISHED_STATUSES, 'NEW', 'CONTACT_PENDING'] } }), followUpAt: { not: null } } }),
    prisma.enquiry.count({ where: { ...open, followUpAt: { gte: todayStart, lt: todayEnd } } }),
    prisma.enquiry.count({ where: { ...open, followUpAt: { lt: todayStart } } }),
    prisma.enquiry.count({ where: { ...open, callbackRequestedAt: { not: null }, callbackHandledAt: null } }),
    // Charts: enquiries per day (last 30 days, IST), by status, by college and by lead source.
    prisma.enquiry.findMany({ where: { AND: [base, { createdAt: { gte: trendFrom } }] }, select: { createdAt: true } }),
    prisma.enquiry.groupBy({ by: ['status'], where: base, _count: { _all: true } }),
    prisma.enquiryCollege.groupBy({ by: ['collegeId'], where: { enquiry: base }, _count: { _all: true }, orderBy: [{ _count: { collegeId: 'desc' } }, { collegeId: 'asc' }], take: 5 }),
    prisma.enquiry.groupBy({ by: ['source'], where: base, _count: { _all: true } }),
  ]);
  const collegeNames = new Map((await prisma.college.findMany({ where: { id: { in: topColleges.map((c) => c.collegeId) } }, select: { id: true, name: true } })).map((c) => [c.id, c.name]));
  // The India date of each recent enquiry.
  const istDate = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
  const perDay = new Map<string, number>();
  for (const t of trendRows) perDay.set(istDate(t.createdAt), (perDay.get(istDate(t.createdAt)) ?? 0) + 1);
  const days = Array.from({ length: 30 }, (_, i) => new Date(trendFrom.getTime() + i * 86_400_000 + 330 * 60_000).toISOString().slice(0, 10));
  return {
    filtered,
    enquiries: { total, new: fresh, unassigned, open: openCount, followUpsDue, pending, interested, followingUp, followUpsToday, followUpsOverdue, callbackRequests },
    // Confirmed admissions (with evidence) per enquiry; enquiries are never counted as admissions.
    conversionRate: total ? Math.round((admitted / total) * 1000) / 10 : 0,
    charts: {
      enquiriesByDay: days.map((d) => ({ date: d, count: perDay.get(d) ?? 0 })),
      byStatus: statuses.map((s) => ({ status: s.status, count: s._count._all })).sort((a, b) => b.count - a.count),
      topColleges: topColleges.map((c) => ({ id: c.collegeId, name: collegeNames.get(c.collegeId) ?? 'Unknown college', count: c._count._all })),
      bySource: sources.map((s) => ({ source: s.source ?? 'direct', count: s._count._all })).sort((a, b) => b.count - a.count),
    },
    applications: { inProgress, confirmedAdmissions: admitted },
    appointments: { next7Days: upcoming },
    recentEnquiries: recent.map((e) => ({ id: e.id, reference: e.reference, status: e.status, studentName: (e.studentSnapshot as { name: string }).name, createdAt: e.createdAt })),
  };
}
