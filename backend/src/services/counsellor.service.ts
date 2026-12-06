import type { Request } from 'express';
import { env } from '../config/env.js';
import { isUniqueViolation, Prisma, prisma, runAtomically } from '../config/database.js';
import { FINISHED_STATUSES, type EnquiryStatus } from '../models/Enquiry.js';
import { toPublicUser } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';
import { isObjectId } from '../utils/ids.js';
import { generateTemporaryPassword, hashPassword } from '../utils/password.js';
import { legacyOffering } from './legacy.js';
import { actorFrom, audit } from './audit.service.js';
import { enqueueEmail } from './email.service.js';
import * as admin from './enquiryAdmin.service.js';
import { addEvent, eventActor } from './enquiryShared.js';
import { checkEligibility, type StudentAcademics } from './eligibility.service.js';
import { endAllSessions } from './session.service.js';
import { getSiteSettings } from './settings.service.js';
import { marksOf } from './student.service.js';
import { issueToken } from './token.service.js';

// Counsellors: accounts with role "counsellor" that work only on the enquiries assigned to them. Admins manage
// them (create, edit, activate/deactivate, delete), assign work and see each counsellor's performance.

type Lean = Record<string, any> & { _id: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
const frontend = (path: string) => `${env.FRONTEND_URL.replace(/\/+$/, '')}${path}`;
const CONTACTED: EnquiryStatus[] = ['CONTACTED', 'INTERESTED', 'ELIGIBILITY_CHECK', 'COUNSELLING_SCHEDULED', 'COUNSELLING_COMPLETED', 'DOCUMENTS_PENDING', 'APPLICATION_IN_PROGRESS', 'SUBMITTED', 'OFFER_RECEIVED', 'ADMITTED'];
const CLOSED: EnquiryStatus[] = ['NOT_INTERESTED', 'REJECTED', 'WITHDRAWN', 'CLOSED'];

// ---- The counsellor's own work ----

// Any enquiry not assigned to this counsellor answers 404 (no hint that it exists).
async function assignedOr404(id: string, userId: string) {
  if (!isObjectId(id)) throw ApiError.notFound('Enquiry not found');
  const e = await admin.loadEnquiry({ id, assignedToId: userId });
  if (!e) throw ApiError.notFound('Enquiry not found');
  return e;
}

export async function counsellorSummary(userId: string) {
  const open: Prisma.EnquiryWhereInput = { assignedToId: userId, status: { notIn: FINISHED_STATUSES } };
  const { start, end } = admin.istDay();
  const [assignedOpen, assignedTotal, converted, followUpsToday, followUpsOverdue] = await Promise.all([
    prisma.enquiry.count({ where: open }),
    prisma.enquiry.count({ where: { assignedToId: userId } }),
    prisma.enquiry.count({ where: { assignedToId: userId, status: 'ADMITTED' } }),
    prisma.enquiry.count({ where: { ...open, followUpAt: { gte: start, lt: end } } }),
    prisma.enquiry.count({ where: { ...open, followUpAt: { lt: start } } }),
  ]);
  return { assignedOpen, assignedTotal, converted, followUpsToday, followUpsOverdue };
}

// The admin list and filters, always limited to "assigned to me".
export async function listMine(req: Request, q: Parameters<typeof admin.listEnquiries>[1]) {
  return admin.listEnquiries(req, { ...q, assigned: 'me' });
}

async function academicsOf(e: Lean): Promise<StudentAcademics & { stream: string; graduationDegree: string; exams: Array<{ name: string; score: string; year: number | null }> }> {
  const row = await prisma.studentProfile.findUnique({ where: { userId: e.student } });
  const p = row ? ({ academic: row.academic, marks: row.marks } as unknown as Lean) : null;
  const marks = marksOf(p?.marks);
  const snap = e.studentSnapshot ?? {};
  const exams = ((p?.academic?.entranceExams ?? snap.entranceExams ?? []) as Array<{ name: string; score: string; year: number | null }>).map(({ name, score, year }) => ({ name, score, year }));
  return {
    highestQualification: p?.academic?.highestQualification ?? snap.qualification ?? null,
    percentage: p?.academic?.percentage ?? snap.percentage ?? null,
    marks: { class10: marks.class10.percentage ?? snap.marks?.class10 ?? null, class12: marks.class12.percentage ?? snap.marks?.class12 ?? null, graduation: marks.graduation.percentage ?? snap.marks?.graduation ?? null },
    entranceExams: exams.map((x) => x.name),
    stream: marks.class12.stream,
    graduationDegree: marks.graduation.degree,
    exams,
  };
}

// Eligibility for the active courses at the colleges the student chose, and for the courses they want elsewhere.
async function eligibilityFor(e: Lean, s: StudentAcademics, limit = 30) {
  const or: Prisma.CollegeCourseWhereInput[] = [];
  if (e.preferences.colleges?.length) or.push({ collegeId: { in: e.preferences.colleges } });
  if (e.preferences.courses?.length) or.push({ courseId: { in: e.preferences.courses } });
  if (!or.length) return [];
  const candidates = (await prisma.collegeCourse.findMany({ where: { status: 'active', OR: or }, orderBy: { id: 'asc' }, take: 500 })).map(legacyOffering) as unknown as Lean[];
  const published = new Set((await prisma.college.findMany({ where: { id: { in: candidates.map((o) => o.college) }, status: 'published' }, select: { id: true } })).map((c) => c.id));
  return offeringRows(candidates.filter((o) => published.has(String(o.college))).slice(0, limit), s);
}

async function offeringRows(offerings: Lean[], s: StudentAcademics) {
  const [courses, colleges] = await Promise.all([
    prisma.course.findMany({ where: { id: { in: offerings.map((o) => o.course) } }, select: { id: true, name: true, slug: true, level: true } }),
    prisma.college.findMany({ where: { id: { in: offerings.map((o) => o.college) } }, select: { id: true, name: true, slug: true, city: true, state: true } }),
  ]);
  const course = new Map(courses.map((c) => [c.id, c]));
  const college = new Map(colleges.map((c) => [c.id, c]));
  return offerings.map((o) => {
    const c = course.get(String(o.course));
    const k = college.get(String(o.college));
    const check = checkEligibility(s, { level: c?.level ?? 'ug', minQualification: o.minQualification ?? null, minPercentage: o.minPercentage ?? null, entranceExams: o.entranceExams ?? [] });
    return { offeringId: String(o._id), courseName: c?.name ?? 'Course', courseSlug: c?.slug ?? '', specialization: o.specialization ?? '', collegeName: k?.name ?? 'College', collegeSlug: k?.slug ?? '', place: [k?.city, k?.state].filter(Boolean).join(', '), eligibility: check.result, reasons: check.reasons };
  });
}

export async function mineDetail(id: string, userId: string) {
  const e = await assignedOr404(id, userId);
  const view = await admin.enquiryDetail(id);
  const academics = await academicsOf(e);
  return { ...view, academics, eligibility: await eligibilityFor(e, academics) };
}

export async function updateMine(id: string, req: Request, patch: { followUpAt?: Date | null }) {
  await assignedOr404(id, req.user!.id);
  await admin.updateEnquiry(id, { followUpAt: patch.followUpAt }, req);
  return mineDetail(id, req.user!.id);
}
export async function statusMine(id: string, req: Request, input: Parameters<typeof admin.changeStatus>[1]) {
  await assignedOr404(id, req.user!.id);
  await admin.changeStatus(id, input, req);
  return mineDetail(id, req.user!.id);
}
export async function noteMine(id: string, req: Request, body: string) {
  await assignedOr404(id, req.user!.id);
  await admin.addNote(id, body, req);
  return mineDetail(id, req.user!.id);
}
export async function contactMine(id: string, req: Request, input: { channel: string; outcome: string; note: string }) {
  await assignedOr404(id, req.user!.id);
  await admin.addContactAttempt(id, input, req);
  return mineDetail(id, req.user!.id);
}
export async function replyMine(id: string, req: Request, body: string) {
  await assignedOr404(id, req.user!.id);
  await admin.replyToStudent(id, body, req);
  return mineDetail(id, req.user!.id);
}

// Suggested courses, visible to the student with their eligibility (never a promise of admission).
export async function recommend(id: string, req: Request, input: { offerings: string[]; note: string }) {
  const e = req.user!.role === 'counsellor' ? await assignedOr404(id, req.user!.id) : ((await admin.enquiryOr404(id)) as Lean);
  const offerings = (await prisma.collegeCourse.findMany({ where: { id: { in: input.offerings }, status: 'active' }, orderBy: { id: 'asc' } })).map(legacyOffering) as unknown as Lean[];
  const published = new Set((await prisma.college.findMany({ where: { id: { in: offerings.map((o) => o.college) }, status: 'published' }, select: { id: true } })).map((c) => c.id));
  const usable = offerings.filter((o) => published.has(String(o.college)));
  if (usable.length !== input.offerings.length) throw new ApiError(422, 'VALIDATION_ERROR', 'Recommend only active courses of active colleges', [{ field: 'offerings', message: 'One or more courses are not available' }]);
  const rows = await offeringRows(usable, await academicsOf(e));
  await addEvent(e._id, { type: 'recommendation', visibility: 'student', actor: eventActor(req), body: input.note, meta: { items: rows } });
  await prisma.enquiry.update({ where: { id: e._id }, data: { lastActivityAt: new Date() } });
  await audit(actorFrom(req), 'enquiry.recommended', { type: 'enquiry', id }, req, { offerings: input.offerings });
  return req.user!.role === 'counsellor' ? mineDetail(id, req.user!.id) : admin.enquiryDetail(id);
}

// Eligibility of any active course for this enquiry's student (counsellor checks a college/course on request).
export async function eligibilityCheck(id: string, req: Request, offeringIds: string[]) {
  const e = req.user!.role === 'counsellor' ? await assignedOr404(id, req.user!.id) : ((await admin.enquiryOr404(id)) as Lean);
  const offerings = (await prisma.collegeCourse.findMany({ where: { id: { in: offeringIds }, status: 'active' }, orderBy: { id: 'asc' } })).map(legacyOffering) as unknown as Lean[];
  return offeringRows(offerings, await academicsOf(e));
}

// ---- Admin: counsellor accounts and performance ----

export async function performance(range: { from?: Date; to?: Date } = {}) {
  const people = await prisma.user.findMany({ where: { role: 'counsellor', status: { not: 'deleted' } }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
  const ids = people.map((p) => p.id);
  const { start } = admin.istDay();
  const rows = ids.length
    ? await prisma.$queryRaw<Array<{ id: string; assigned: number; contacted: number; pending: number; converted: number; closed: number; overdue: number }>>`
        SELECT e."assignedToId" AS id,
          count(*)::int AS assigned,
          count(*) FILTER (WHERE e.status = ANY(${CONTACTED}::text[]))::int AS contacted,
          count(*) FILTER (WHERE e.status IN ('NEW', 'CONTACT_PENDING'))::int AS pending,
          count(*) FILTER (WHERE e.status = 'ADMITTED')::int AS converted,
          count(*) FILTER (WHERE e.status = ANY(${CLOSED}::text[]))::int AS closed,
          count(*) FILTER (WHERE e."followUpAt" < ${start} AND e.status <> ALL(${FINISHED_STATUSES}::text[]))::int AS overdue
        FROM enquiries e
        WHERE e."assignedToId" = ANY(${ids}::text[])
          ${range.from ? Prisma.sql`AND e."createdAt" >= ${range.from}` : Prisma.empty}
          ${range.to ? Prisma.sql`AND e."createdAt" <= ${range.to}` : Prisma.empty}
        GROUP BY e."assignedToId"`
    : [];
  const by = new Map(rows.map((r) => [r.id, r]));
  return people.map((p) => {
    const r = by.get(p.id);
    const assigned = r?.assigned ?? 0;
    return {
      ...toPublicUser(p as never),
      stats: { assigned, contacted: r?.contacted ?? 0, pending: r?.pending ?? 0, converted: r?.converted ?? 0, closed: r?.closed ?? 0, overdue: r?.overdue ?? 0, conversionRate: assigned ? Math.round(((r?.converted ?? 0) / assigned) * 1000) / 10 : 0 },
    };
  });
}

// How long a temporary password can be used for the first sign-in.
const TEMP_PASSWORD_MS = 72 * 60 * 60_000;

// Only an admin creates counsellors. The account gets a random temporary password, returned this one time for the
// admin to hand over (only its hash is stored) and to be changed at the first sign-in. The counsellor is also
// emailed a single-use link to set a password directly; the password itself is never emailed.
export async function createCounsellor(input: { name: string; email: string; mobile?: string }, req: Request) {
  const inUse = () => new ApiError(409, 'EMAIL_IN_USE', 'An account with this email already exists');
  if (await prisma.user.findUnique({ where: { email: input.email }, select: { id: true } })) throw inUse();
  const temporaryPassword = generateTemporaryPassword();
  const temporaryPasswordExpiresAt = new Date(Date.now() + TEMP_PASSWORD_MS);
  let user;
  try {
    user = await prisma.user.create({
      data: { name: input.name, email: input.email, mobile: input.mobile || null, role: 'counsellor', permissions: [], passwordHash: await hashPassword(temporaryPassword), mustChangePassword: true, tempPasswordExpiresAt: temporaryPasswordExpiresAt, emailVerifiedAt: new Date() },
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw inUse();
    throw err;
  }
  const { token, id } = await issueToken(user.id, 'set_password');
  const setLink = `${frontend('/set-password')}?token=${encodeURIComponent(token)}`;
  await enqueueEmail({ to: input.email, template: 'counsellor_invite', params: { name: input.name, invitedBy: req.user!.name }, secretParams: { link: setLink }, dedupeKey: `counsellor-invite:${id}` });
  await audit(actorFrom(req), 'counsellor.created', { type: 'user', id: user.id }, req, { email: input.email });
  return { ...toPublicUser(user), temporaryPassword, temporaryPasswordExpiresAt };
}

async function counsellorOr404(id: string) {
  if (!isObjectId(id)) throw ApiError.notFound('Counsellor not found');
  const u = await prisma.user.findFirst({ where: { id, role: 'counsellor', status: { not: 'deleted' } } });
  if (!u) throw ApiError.notFound('Counsellor not found');
  return u;
}

export async function updateCounsellor(id: string, patch: { name?: string; mobile?: string }, req: Request) {
  await counsellorOr404(id);
  const user = await prisma.user.update({ where: { id }, data: patch });
  await audit(actorFrom(req), 'counsellor.updated', { type: 'user', id }, req, { fields: Object.keys(patch) });
  return toPublicUser(user);
}

// Deactivating signs the counsellor out everywhere; their enquiries stay assigned so they can be reassigned.
export async function setCounsellorActive(id: string, active: boolean, req: Request) {
  await counsellorOr404(id);
  const user = await prisma.user.update({ where: { id }, data: { status: active ? 'active' : 'disabled' } });
  if (!active) await endAllSessions(id);
  const open = await prisma.enquiry.count({ where: { assignedToId: id, status: { notIn: FINISHED_STATUSES } } });
  await audit(actorFrom(req), active ? 'counsellor.activated' : 'counsellor.deactivated', { type: 'user', id }, req, { openEnquiries: open });
  return { ...toPublicUser(user), openEnquiries: open };
}

// Deleting removes the account for good: it cannot sign in or be activated again, its email address can be used
// anew, and its open work goes back to "unassigned". The name stays on past enquiry history.
export async function deleteCounsellor(id: string, req: Request) {
  const before = await counsellorOr404(id);
  const unassigned = await runAtomically(async (tx) => {
    await tx.user.update({ where: { id }, data: { status: 'deleted', email: `deleted-${id}@deleted.invalid`, mobile: null, passwordHash: null, mustChangePassword: false, tempPasswordExpiresAt: null, failedLogins: 0, lockedUntil: null } });
    await tx.session.deleteMany({ where: { userId: id } });
    await tx.authToken.deleteMany({ where: { userId: id } });
    await tx.callbackLead.updateMany({ where: { assignedToId: id, status: { not: 'closed' } }, data: { assignedToId: null } });
    return (await tx.enquiry.updateMany({ where: { assignedToId: id, status: { notIn: FINISHED_STATUSES } }, data: { assignedToId: null } })).count;
  });
  await audit(actorFrom(req), 'counsellor.deleted', { type: 'user', id }, req, { email: before.email, unassignedEnquiries: unassigned });
  return { deleted: true, unassignedEnquiries: unassigned };
}

// ---- Automatic assignment (site setting, off by default) ----

// The active counsellor with the fewest open enquiries (ties: the one assigned least recently by name order).
export async function autoAssign(enquiryId: string) {
  const settings = await getSiteSettings();
  if (!settings.crm?.autoAssign) return null;
  const people = await prisma.user.findMany({ where: { role: 'counsellor', status: 'active' }, select: { id: true, name: true, email: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
  if (!people.length) return null;
  const loads = await prisma.enquiry.groupBy({ by: ['assignedToId'], where: { assignedToId: { in: people.map((p) => p.id) }, status: { notIn: FINISHED_STATUSES } }, _count: { _all: true } });
  const load = new Map(loads.map((l) => [l.assignedToId, l._count._all]));
  const pick = [...people].sort((a, b) => (load.get(a.id) ?? 0) - (load.get(b.id) ?? 0))[0]!;
  const done = await prisma.enquiry.updateMany({ where: { id: enquiryId, assignedToId: null }, data: { assignedToId: pick.id } });
  if (!done.count) return null;
  await addEvent(enquiryId, { type: 'assignment', visibility: 'internal', actor: { user: null, role: 'system', name: 'Automatic assignment' }, body: `Assigned to ${pick.name} (fewest open enquiries)` });
  return pick;
}

// ---- Daily follow-up reminders (sent once a day after 09:00 IST) ----

export async function sendFollowUpDigests(now = new Date()) {
  const ist = new Date(now.getTime() + 330 * 60_000);
  if (ist.getUTCHours() < 9) return 0;
  const day = ist.toISOString().slice(0, 10);
  const { start, end } = admin.istDay(now);
  const people = await prisma.user.findMany({ where: { role: 'counsellor', status: 'active' }, select: { id: true, name: true, email: true }, orderBy: { id: 'asc' } });
  let sent = 0;
  for (const p of people) {
    const open: Prisma.EnquiryWhereInput = { assignedToId: p.id, status: { notIn: FINISHED_STATUSES } };
    const [today, overdue] = await Promise.all([prisma.enquiry.count({ where: { ...open, followUpAt: { gte: start, lt: end } } }), prisma.enquiry.count({ where: { ...open, followUpAt: { lt: start } } })]);
    if (!today && !overdue) continue;
    await enqueueEmail({ to: p.email, template: 'followup_digest', params: { name: p.name, today: String(today), overdue: String(overdue) }, secretParams: { link: frontend('/counsellor/enquiries?quick=today') }, dedupeKey: `followup-digest:${p.id}:${day}` });
    sent += 1;
  }
  return sent;
}

// New enquiries assigned to this counsellor per India-time day, for the last `days` days (oldest first, days with
// none included as 0). One aggregation instead of one request per day.
export async function counsellorTrend(userId: string, days: number) {
  const { start } = admin.istDay();
  const since = new Date(start.getTime() - (days - 1) * 86_400_000);
  const rows = await prisma.$queryRaw<Array<{ day: string; count: number }>>`
    SELECT to_char("createdAt" AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS day, count(*)::int AS count
    FROM enquiries WHERE "assignedToId" = ${userId} AND "createdAt" >= ${since} GROUP BY 1`;
  const byDay = new Map(rows.map((r) => [r.day, r.count]));
  return Array.from({ length: days }, (_, i) => {
    const day = new Date(since.getTime() + i * 86_400_000 + 330 * 60_000).toISOString().slice(0, 10);
    return { day, count: byDay.get(day) ?? 0 };
  });
}
