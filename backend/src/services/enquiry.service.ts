import type { Request } from 'express';
import { env } from '../config/env.js';
import { isUniqueViolation, prisma, runAtomically, type Prisma } from '../config/database.js';
import { FINISHED_STATUSES } from '../models/Enquiry.js';
import { ApiError } from '../utils/ApiError.js';
import type { CreateEnquiryInput } from '../validators/enquiry.validators.js';
import { actorFrom, audit } from './audit.service.js';
import { pageMeta } from './catalog.service.js';
import { addEvent, adminEnquiryLink, counsellors, eventActor, nextReference, safeEmail, studentEnquiryLink } from './enquiryShared.js';
import { loadEnquiry } from './enquiryAdmin.service.js';
import { legacyApplication, legacyEvent } from './legacy.js';
import { breakdownOf } from './fee.service.js';
import { isOpen } from './enquiryWorkflow.js';
import { studentEnquirySummary, toStudentApplication, toStudentEnquiry, toStudentEvent } from './enquiryViews.js';

type Lean = Record<string, any> & { _id: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
const me = (req: Request) => req.user!.id;

// The student's own enquiry by reference. Anyone else's looks like it does not exist.
export async function ownEnquiry(req: Request, reference: string) {
  const e = await loadEnquiry({ reference, studentId: me(req) });
  if (!e) throw ApiError.notFound('Enquiry not found');
  return e;
}

async function validatePreferences(p: CreateEnquiryInput) {
  const fail = (field: string, message: string) => new ApiError(422, 'VALIDATION_ERROR', message, [{ field, message }]);
  if ((await prisma.course.count({ where: { id: { in: p.courses }, isActive: true } })) !== p.courses.length) throw fail('courses', 'Choose courses from the list');
  if (p.locations.length && (await prisma.location.count({ where: { id: { in: p.locations }, isActive: true } })) !== p.locations.length) throw fail('locations', 'Choose locations from the list');
  if (p.colleges.length && (await prisma.college.count({ where: { id: { in: p.colleges }, status: 'published' } })) !== p.colleges.length) throw fail('colleges', 'Choose colleges from the directory');
}

// The fee estimate for each preferred college and course, as currently published. Stored with the enquiry and never
// recalculated, so it keeps the original estimate even after fees change.
async function feeSnapshot(collegeIds: string[], courseIds: string[]) {
  if (!collegeIds.length) return [];
  // In storage order, as before (ids grow with creation time).
  const [colleges, courses] = await Promise.all([
    prisma.college.findMany({ where: { id: { in: collegeIds } }, select: { id: true, name: true, isSample: true }, orderBy: { id: 'asc' } }),
    prisma.course.findMany({ where: { id: { in: courseIds } }, select: { id: true, name: true }, orderBy: { id: 'asc' } }),
  ]);
  const out = [];
  for (const college of colleges) {
    for (const course of courses) {
      const offerings = await prisma.collegeCourse.findMany({ where: { collegeId: college.id, courseId: course.id, status: 'active' }, select: { id: true } });
      if (!offerings.length) continue;
      const fee = await prisma.collegeFee.findFirst({ where: { collegeCourseId: { in: offerings.map((o) => o.id) }, status: 'published' }, orderBy: [{ academicYear: 'desc' }, { officialTotalMinor: 'asc' }, { id: 'asc' }] });
      if (!fee) continue;
      const b = breakdownOf({ components: fee.components as never, durationMonths: fee.durationMonths, consultancyServiceChargeMinor: fee.consultancyServiceChargeMinor ?? 0, discount: (fee.discount as never) ?? null });
      out.push({
        college: college.id,
        collegeName: college.name,
        course: course.id,
        courseName: course.name,
        fee: fee.id,
        version: fee.version,
        academicYear: fee.academicYear,
        intake: fee.intake,
        officialTotalMinor: b.officialAfterDiscountMinor,
        consultancyServiceChargeMinor: b.consultancyServiceChargeMinor,
        estimatedTotalMinor: b.estimatedTotalMinor,
        isSample: Boolean(college.isSample),
      });
    }
  }
  return out;
}

export async function createEnquiry(req: Request, input: CreateEnquiryInput) {
  // A retried submission (same key) returns the enquiry already created.
  const again = await loadEnquiry({ studentId: me(req), idempotencyKey: input.idempotencyKey });
  if (again) return { enquiry: await toStudentEnquiry(again), duplicate: true };

  await validatePreferences(input);
  // One open enquiry per student and main course.
  const open = await prisma.enquiry.findFirst({ where: { studentId: me(req), courses: { some: { courseId: input.courses[0]!, position: 0 } }, status: { notIn: FINISHED_STATUSES } }, select: { reference: true } });
  if (open) throw new ApiError(409, 'DUPLICATE_ENQUIRY', `You already have an open enquiry for this course (${open.reference}). Add details to it instead.`, [{ field: 'reference', message: open.reference }]);

  const [user, profileRow] = await Promise.all([prisma.user.findUnique({ where: { id: req.user!.id } }), prisma.studentProfile.findUnique({ where: { userId: req.user!.id } })]);
  type Academic = { highestQualification?: string | null; percentage?: number | null; passingYear?: number | null; entranceExams?: unknown[] };
  type Marks = { class10?: { percentage?: number | null }; class12?: { percentage?: number | null }; graduation?: { percentage?: number | null } };
  const profile = profileRow && { city: profileRow.city, state: profileRow.state, academic: profileRow.academic as Academic, marks: profileRow.marks as Marks };
  const { idempotencyKey, source, campaign, callbackTime, qualification, passingYear, scoreType, score, cgpaScale, city, state, courses: courseIds, colleges: collegeIds, locations: locationIds, ...preferences } = input;
  const isCgpa = scoreType === 'cgpa';
  const snapshot = {
    name: user!.name,
    email: user!.email,
    mobile: user!.mobile ?? null,
    // What the student typed on the enquiry form wins; otherwise the profile is used.
    city: city ?? profile?.city ?? '',
    state: state ?? profile?.state ?? '',
    qualification: qualification ?? profile?.academic?.highestQualification ?? null,
    percentage: score !== undefined ? (isCgpa ? null : score) : (profile?.academic?.percentage ?? null),
    cgpa: isCgpa ? (score ?? null) : null,
    cgpaScale: isCgpa ? (cgpaScale ?? null) : null,
    passingYear: passingYear ?? profile?.academic?.passingYear ?? null,
    entranceExams: profile?.academic?.entranceExams ?? [],
    marks: { class10: profile?.marks?.class10?.percentage ?? null, class12: profile?.marks?.class12?.percentage ?? null, graduation: profile?.marks?.graduation?.percentage ?? null },
  };
  const feeEstimates = await feeSnapshot(collegeIds, courseIds);
  const reference = await nextReference('ENQ');
  let created;
  try {
    // The enquiry and its chosen courses, colleges and places are saved together.
    created = await runAtomically((tx) =>
      tx.enquiry.create({
        data: {
          reference,
          studentId: me(req),
          idempotencyKey,
          source,
          campaign,
          callbackTime,
          studentSnapshot: snapshot as Prisma.InputJsonValue,
          studentState: snapshot.state,
          studentCity: snapshot.city,
          ...preferences,
          feeEstimates: feeEstimates as Prisma.InputJsonValue,
          courses: { create: courseIds.map((courseId, position) => ({ courseId, position })) },
          colleges: { create: collegeIds.map((collegeId, position) => ({ collegeId, position })) },
          locations: { create: locationIds.map((locationId, position) => ({ locationId, position })) },
        },
      }),
    );
  } catch (err) {
    // Two identical submissions at the same moment: the second gets the first's enquiry.
    if (isUniqueViolation(err)) {
      const first = await loadEnquiry({ studentId: me(req), idempotencyKey });
      if (first) return { enquiry: await toStudentEnquiry(first), duplicate: true };
    }
    throw err;
  }
  await addEvent(created.id, { type: 'created', visibility: 'student', actor: eventActor(req), toStatus: 'NEW', body: 'Enquiry received.' });
  await audit(actorFrom(req), 'enquiry.created', { type: 'enquiry', id: created.id }, req, { reference: created.reference });
  // Optional (site setting): hand the enquiry to the least busy active counsellor. Never blocks the enquiry.
  await (await import('./counsellor.service.js')).autoAssign(created.id).catch(() => null);

  // Notifications (queued; a mail problem never fails the enquiry).
  const e = (await loadEnquiry({ id: created.id }))!;
  const summary = await studentEnquirySummary(e);
  const course = summary.courses.map((c) => c.name).join(', ');
  const colleges = summary.colleges.map((c) => c.name).join(', ');
  const admins = new Set([...(await counsellors()).map((a) => a.email), ...env.ADMIN_NOTIFY_EMAILS]);
  for (const to of admins) {
    await safeEmail({ to, template: 'enquiry_received_admin', params: { reference: e.reference, name: user!.name, course, colleges, year: String(input.admissionYear), link: adminEnquiryLink(e._id) }, dedupeKey: `enq-new:${e._id}:${to}`, related: { type: 'enquiry', id: e._id } });
  }
  await safeEmail({ to: user!.email, template: 'enquiry_ack', params: { reference: e.reference, name: user!.name, course, link: studentEnquiryLink(e.reference) }, dedupeKey: `enq-ack:${e._id}`, related: { type: 'enquiry', id: e._id } });
  return { enquiry: await toStudentEnquiry(e), duplicate: false };
}

export async function listMyEnquiries(req: Request) {
  const ids = await prisma.enquiry.findMany({ where: { studentId: me(req) }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100, select: { id: true } });
  const items = await Promise.all(ids.map((r) => loadEnquiry({ id: r.id })));
  return Promise.all(items.filter((e): e is Lean => Boolean(e)).map(studentEnquirySummary));
}

export async function getMyEnquiry(req: Request, reference: string) {
  return toStudentEnquiry(await ownEnquiry(req, reference));
}

// A message from the student to their counsellor (visible to both).
export async function studentMessage(req: Request, reference: string, body: string) {
  const e = await ownEnquiry(req, reference);
  if (!isOpen(e.status)) throw new ApiError(409, 'ENQUIRY_FINISHED', 'This enquiry is finished. Start a new enquiry if you need more help.');
  const ev = await addEvent(e._id, { type: 'message', visibility: 'student', actor: eventActor(req), body });
  await prisma.enquiry.update({ where: { id: e._id }, data: { lastActivityAt: new Date() } });
  const counsellor = e.assignedTo ? await prisma.user.findUnique({ where: { id: e.assignedTo }, select: { email: true } }) : null;
  const recipients = counsellor ? [counsellor.email] : env.ADMIN_NOTIFY_EMAILS;
  for (const to of recipients) {
    await safeEmail({ to, template: 'enquiry_message', params: { reference: e.reference, from: e.studentSnapshot.name, body, link: adminEnquiryLink(e._id) }, dedupeKey: `enq-msg:${ev.id}:${to}` });
  }
  return toStudentEnquiry({ ...e, lastActivityAt: new Date() });
}

const SLOT_LABELS: Record<string, string> = { any: 'any time', morning: 'morning (9am–12pm)', afternoon: 'afternoon (12pm–4pm)', evening: 'evening (4pm–7pm)' };

// The student asks for a phone call or a counselling session. The counsellor (or the team) is told, the request
// shows on the enquiry until someone acts on it, and the follow-up date moves to the requested day if sooner.
export async function requestCallback(req: Request, reference: string, input: { kind: 'callback' | 'counselling'; preferredDate: Date | null; slot: 'any' | 'morning' | 'afternoon' | 'evening'; mode: 'phone' | 'video' | 'office'; note: string }) {
  const e = await ownEnquiry(req, reference);
  if (!isOpen(e.status)) throw new ApiError(409, 'ENQUIRY_FINISHED', 'This enquiry is finished. Start a new enquiry if you need more help.');
  const now = new Date();
  const request = { ...input, requestedAt: now, handledAt: null };
  const due = input.preferredDate && input.preferredDate > now ? input.preferredDate : now;
  const followUpAt = e.followUpAt && e.followUpAt < due ? e.followUpAt : due;
  await prisma.enquiry.update({
    where: { id: e._id },
    data: { callbackKind: input.kind, callbackPreferredDate: input.preferredDate, callbackSlot: input.slot, callbackMode: input.mode, callbackNote: input.note, callbackRequestedAt: now, callbackHandledAt: null, followUpAt, lastActivityAt: now },
  });
  const when = [input.preferredDate ? input.preferredDate.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' }) : 'as soon as possible', SLOT_LABELS[input.slot]].join(', ');
  const what = input.kind === 'callback' ? 'Phone call requested' : `Counselling session requested (${input.mode})`;
  const body = [`${what}: ${when}.`, input.note].filter(Boolean).join(' ');
  const ev = await addEvent(e._id, { type: 'callback_request', visibility: 'student', actor: eventActor(req), body, meta: { kind: input.kind, slot: input.slot, mode: input.mode, preferredDate: input.preferredDate } });
  const counsellor = e.assignedTo ? await prisma.user.findUnique({ where: { id: e.assignedTo }, select: { email: true } }) : null;
  const recipients = counsellor ? [counsellor.email] : [...new Set([...(await counsellors()).map((a) => a.email), ...env.ADMIN_NOTIFY_EMAILS])];
  for (const to of recipients) {
    await safeEmail({ to, template: 'enquiry_message', params: { reference: e.reference, from: e.studentSnapshot.name, body, link: adminEnquiryLink(e._id) }, dedupeKey: `enq-callback:${ev.id}:${to}` });
  }
  await audit(actorFrom(req), 'enquiry.callback_requested', { type: 'enquiry', id: e._id }, req, { kind: input.kind });
  return toStudentEnquiry({ ...e, callbackRequest: request, followUpAt, lastActivityAt: now });
}

// Students can withdraw their own open enquiry.
export async function withdrawEnquiry(req: Request, reference: string, reason: string) {
  const e = await ownEnquiry(req, reference);
  if (!isOpen(e.status)) throw new ApiError(409, 'ENQUIRY_FINISHED', 'This enquiry is already finished');
  const r = await prisma.enquiry.updateMany({ where: { id: e._id, status: e.status }, data: { status: 'WITHDRAWN', studentMessage: 'You withdrew this enquiry.', lastActivityAt: new Date() } });
  if (r.count !== 1) throw new ApiError(409, 'STATUS_CHANGED', 'This enquiry was just updated. Reload and try again.');
  const updated = (await loadEnquiry({ id: e._id }))!;
  await addEvent(e._id, { type: 'status_change', visibility: 'student', actor: eventActor(req), fromStatus: e.status, toStatus: 'WITHDRAWN', reason, body: `Withdrawn by you: ${reason}` });
  await audit(actorFrom(req), 'enquiry.withdrawn', { type: 'enquiry', id: e._id }, req);
  return toStudentEnquiry(updated as Lean);
}

// The student's notifications feed: student-visible events across their enquiries.
export async function myUpdates(req: Request, { page, limit }: { page: number; limit: number }) {
  const enquiries = await prisma.enquiry.findMany({ where: { studentId: me(req) }, select: { id: true, reference: true } });
  const refs = new Map(enquiries.map((e) => [e.id, e.reference]));
  const where = { enquiryId: { in: enquiries.map((e) => e.id) }, visibility: 'student' };
  const [items, total] = await Promise.all([prisma.enquiryEvent.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * limit, take: limit }), prisma.enquiryEvent.count({ where })]);
  return { items: items.map((ev) => ({ ...toStudentEvent(legacyEvent(ev) as unknown as Lean), reference: refs.get(ev.enquiryId) })), meta: pageMeta(page, limit, total) };
}

export async function myApplications(req: Request) {
  const apps = (await prisma.admissionApplication.findMany({ where: { studentId: me(req) }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] })).map(legacyApplication) as unknown as Lean[];
  const refs = new Map((await prisma.enquiry.findMany({ where: { id: { in: apps.map((a) => a.enquiry) } }, select: { id: true, reference: true } })).map((e) => [e.id, e.reference]));
  return apps.map((a) => ({ ...toStudentApplication(a), enquiryReference: refs.get(String(a.enquiry)) ?? null }));
}
