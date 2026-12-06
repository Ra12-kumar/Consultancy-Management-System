import type { Request } from 'express';
import { env } from '../config/env.js';
import { isUniqueViolation, prisma, runAtomically, type Prisma } from '../config/database.js';
import { toPublicUser } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';
import { isObjectId } from '../utils/ids.js';
import { loadEnquiry } from './enquiryAdmin.service.js';
import { legacyDataRequest, legacyFeedback } from './legacy.js';
import { actorFrom, audit } from './audit.service.js';
import { pageMeta } from './catalog.service.js';
import { addEvent, eventActor, frontendLink, nextReference, safeEmail } from './enquiryShared.js';
import { DOCUMENT_TYPES, PHOTO_TYPES, deleteStoredFiles, saveUpload } from './files.service.js';

type Lean = Record<string, any> & { _id: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
const me = (req: Request) => req.user!.id;
const F = (f: Parameters<typeof legacyFeedback>[0]) => legacyFeedback(f) as unknown as Lean;
const R = (r: Parameters<typeof legacyDataRequest>[0]) => legacyDataRequest(r) as unknown as Lean;
// A thread entry as stored (JSON).
const entry = (req: Request, role: 'student' | 'admin', body: string) => ({ by: me(req), role, name: req.user!.name, body, at: new Date().toISOString() });

// ---- Profile photo ----

export async function setMyPhoto(req: Request) {
  const file = await saveUpload(req.file, { owner: req.user!.id, uploadedBy: req.user!.id, kind: 'photo', allowed: PHOTO_TYPES });
  const before = await prisma.user.findUnique({ where: { id: me(req) }, select: { photoFileId: true } });
  await prisma.user.update({ where: { id: me(req) }, data: { photoFileId: file.id } });
  if (before?.photoFileId) await deleteStoredFiles({ id: before.photoFileId, ownerId: me(req) });
  return toPublicUser((await prisma.user.findUnique({ where: { id: me(req) } }))!);
}

export async function removeMyPhoto(req: Request) {
  const before = await prisma.user.findUnique({ where: { id: me(req) }, select: { photoFileId: true } });
  await prisma.user.update({ where: { id: me(req) }, data: { photoFileId: null } });
  if (before?.photoFileId) await deleteStoredFiles({ id: before.photoFileId, ownerId: me(req) });
  return toPublicUser((await prisma.user.findUnique({ where: { id: me(req) } }))!);
}

// ---- Requested documents ----

// A student uploads a file for a document their counsellor requested (their own enquiry only).
export async function uploadEnquiryDocument(req: Request, reference: string, docId: string) {
  const e = await loadEnquiry({ reference, studentId: me(req) });
  if (!e) throw ApiError.notFound('Enquiry not found');
  const doc = (e.documents ?? []).find((d: Lean) => String(d._id) === docId);
  if (!doc) throw ApiError.notFound('Document not found');
  if (doc.status !== 'requested') throw new ApiError(409, 'DOCUMENT_CLOSED', 'This document is no longer needed');
  if ((doc.files?.length ?? 0) >= 5) throw new ApiError(409, 'TOO_MANY_FILES', 'You can upload up to 5 files for one document');
  const file = await saveUpload(req.file, { owner: req.user!.id, uploadedBy: req.user!.id, kind: 'document', allowed: DOCUMENT_TYPES, enquiry: e._id, documentId: doc._id });
  // Attached only while the document is still requested and has room (checked again under a row lock).
  const attached = await runAtomically(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ status: string }>>`SELECT status FROM enquiry_documents WHERE id = ${docId} AND "enquiryId" = ${e._id} FOR UPDATE`;
    if (rows[0]?.status !== 'requested') return false;
    const count = await tx.enquiryDocumentFile.count({ where: { documentId: docId } });
    if (count >= 5) return false;
    await tx.enquiryDocumentFile.create({ data: { documentId: docId, fileId: file.id, position: count } });
    await tx.enquiry.update({ where: { id: e._id }, data: { lastActivityAt: new Date() } });
    return true;
  });
  if (!attached) {
    await deleteStoredFiles({ id: file.id });
    throw new ApiError(409, 'DOCUMENT_CLOSED', 'This document is no longer needed');
  }
  const ev = await addEvent(e._id, { type: 'document', visibility: 'student', actor: eventActor(req), body: `Uploaded ${file.originalName} for ${doc.name}.` });
  if (e.assignedTo) {
    const counsellor = await prisma.user.findUnique({ where: { id: e.assignedTo }, select: { email: true } });
    if (counsellor) await safeEmail({ to: counsellor.email, template: 'enquiry_message', params: { reference: e.reference, from: e.studentSnapshot.name, body: `Uploaded a file for “${doc.name}”. Check it and mark the document as received.`, link: frontendLink(`/admin/enquiries/${e._id}`) }, dedupeKey: `doc-upload:${ev.id}` });
  }
  return { id: file.id, url: `/api/files/${file.id}`, name: file.originalName };
}

// ---- Feedback ----

const toFeedback = (f: Lean, admin = false) => ({
  id: f._id,
  rating: f.rating,
  category: f.category,
  message: f.message,
  status: f.status,
  enquiry: f.enquiry ? String(f.enquiry) : null,
  thread: (f.thread ?? []).map((t: Lean) => ({ role: t.role, name: t.role === 'student' && !admin ? 'You' : t.name, body: t.body, at: t.at })),
  publishConsent: f.publishConsent,
  testimonial: { status: f.testimonial?.status ?? 'none', displayName: f.testimonial?.displayName ?? '' },
  createdAt: f.createdAt,
  updatedAt: f.updatedAt,
  ...(admin && { student: f.studentInfo ?? null }),
});

export async function submitFeedback(req: Request, input: { rating: number; category: string; message: string; enquiry?: string | null; publishConsent: boolean }) {
  if (input.enquiry && !(await prisma.enquiry.findFirst({ where: { id: input.enquiry, studentId: me(req) }, select: { id: true } }))) throw new ApiError(422, 'VALIDATION_ERROR', 'Choose one of your enquiries', [{ field: 'enquiry', message: 'Choose one of your enquiries' }]);
  // At most 10 feedback messages a day per student.
  if ((await prisma.feedback.count({ where: { studentId: me(req), createdAt: { gte: new Date(Date.now() - 86_400_000) } } })) >= 10) throw new ApiError(429, 'RATE_LIMITED', 'You have sent a lot of feedback today. Please try again tomorrow.');
  const { enquiry, ...fields } = input;
  const f = await prisma.feedback.create({ data: { ...fields, enquiryId: enquiry ?? null, studentId: me(req) } });
  await safeEmail({ to: req.user!.email, template: 'feedback_ack', params: { name: req.user!.name, link: frontendLink('/student/feedback') }, dedupeKey: `fb-ack:${f.id}` });
  const admins = await prisma.user.findMany({ where: { role: 'admin', status: 'active', permissions: { has: 'feedback.manage' } }, select: { email: true } });
  for (const to of new Set([...admins.map((a) => a.email), ...env.ADMIN_NOTIFY_EMAILS])) {
    await safeEmail({ to, template: 'feedback_admin', params: { name: req.user!.name, rating: String(input.rating), link: frontendLink('/admin/feedback') }, dedupeKey: `fb-new:${f.id}:${to}` });
  }
  return toFeedback(F(f));
}

export async function myFeedback(req: Request) {
  return (await prisma.feedback.findMany({ where: { studentId: me(req) }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100 })).map((f) => toFeedback(F(f)));
}

async function ownFeedback(req: Request, id: string) {
  const row = isObjectId(id) ? await prisma.feedback.findFirst({ where: { id, studentId: me(req) } }) : null;
  const f = row ? F(row) : null;
  if (!f) throw ApiError.notFound('Feedback not found');
  return f;
}

// Adds a message to the conversation (atomically, so two replies at once are both kept) and sets the status.
async function appendThread(id: string, item: Record<string, unknown>, status: string) {
  await prisma.$executeRaw`UPDATE feedback SET thread = thread || ${JSON.stringify([item])}::jsonb, status = ${status}, "updatedAt" = now() WHERE id = ${id}`;
  return F((await prisma.feedback.findUnique({ where: { id } }))!);
}

export async function studentFollowUp(req: Request, id: string, body: string) {
  const f = await ownFeedback(req, id);
  if (f.status === 'resolved') throw new ApiError(409, 'FEEDBACK_RESOLVED', 'This conversation is closed. Send new feedback instead.');
  if ((f.thread?.length ?? 0) >= 30) throw new ApiError(409, 'THREAD_FULL', 'This conversation is full. Send new feedback instead.');
  return toFeedback(await appendThread(id, entry(req, 'student', body), 'open'));
}

// Students can withdraw publishing consent at any time; an approved testimonial then disappears.
export async function setConsent(req: Request, id: string, publishConsent: boolean) {
  await ownFeedback(req, id);
  const updated = await prisma.feedback.update({ where: { id }, data: { publishConsent, ...(!publishConsent && { testimonialStatus: 'none' }) } });
  return toFeedback(F(updated));
}

export async function adminFeedback(q: { status?: string; category?: string; rating?: number; testimonial?: 'candidates'; page: number; limit: number }) {
  const where: Prisma.FeedbackWhereInput = {
    ...(q.status && { status: q.status }),
    ...(q.category && { category: q.category }),
    ...(q.rating && { rating: q.rating }),
    ...(q.testimonial === 'candidates' && { publishConsent: true, testimonialStatus: 'none' }),
  };
  const [rows, total] = await Promise.all([prisma.feedback.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (q.page - 1) * q.limit, take: q.limit }), prisma.feedback.count({ where })]);
  const items = rows.map(F);
  const students = new Map((await prisma.user.findMany({ where: { id: { in: items.map((f) => f.student) } }, select: { id: true, name: true, email: true } })).map((u) => [u.id, u]));
  return { items: items.map((f) => toFeedback({ ...f, studentInfo: students.get(f.student) ?? null }, true)), meta: pageMeta(q.page, q.limit, total) };
}

export async function respondToFeedback(id: string, input: { body: string; resolve: boolean }, req: Request) {
  const row = isObjectId(id) ? await prisma.feedback.findUnique({ where: { id } }) : null;
  if (!row) throw ApiError.notFound('Feedback not found');
  const f = F(row);
  if ((f.thread?.length ?? 0) >= 30) throw new ApiError(409, 'THREAD_FULL', 'This conversation is full');
  const updated = await appendThread(id, entry(req, 'admin', input.body), input.resolve ? 'resolved' : 'responded');
  await audit(actorFrom(req), 'feedback.responded', { type: 'feedback', id }, req, { resolved: input.resolve });
  const student = await prisma.user.findUnique({ where: { id: f.student }, select: { name: true, email: true, anonymisedAt: true } });
  if (student && !student.anonymisedAt) await safeEmail({ to: student.email, template: 'feedback_response', params: { name: student.name, body: input.body, link: frontendLink('/student/feedback') }, dedupeKey: `fb-reply:${id}:${updated.thread.length}` });
  return toFeedback(updated, true);
}

export async function resolveFeedback(id: string, req: Request) {
  const r = isObjectId(id) ? await prisma.feedback.updateMany({ where: { id }, data: { status: 'resolved' } }) : { count: 0 };
  if (!r.count) throw ApiError.notFound('Feedback not found');
  await audit(actorFrom(req), 'feedback.resolved', { type: 'feedback', id }, req);
  return toFeedback(F((await prisma.feedback.findUnique({ where: { id } }))!), true);
}

// Only feedback the student agreed to publish can become a testimonial, and only by an admin's decision.
export async function reviewTestimonial(id: string, decision: 'approved' | 'rejected', req: Request) {
  const row = isObjectId(id) ? await prisma.feedback.findUnique({ where: { id } }) : null;
  if (!row) throw ApiError.notFound('Feedback not found');
  const f = F(row);
  if (decision === 'approved' && !f.publishConsent) throw new ApiError(409, 'NO_CONSENT', 'The student has not agreed to publish this feedback');
  let displayName = '';
  if (decision === 'approved') {
    const [student, profile] = await Promise.all([prisma.user.findUnique({ where: { id: f.student }, select: { name: true } }), prisma.studentProfile.findUnique({ where: { userId: f.student }, select: { city: true } })]);
    displayName = [student?.name.split(/\s+/)[0], profile?.city].filter(Boolean).join(', ');
  }
  const updated = await prisma.feedback.update({ where: { id }, data: { testimonialStatus: decision, testimonialDisplayName: displayName, testimonialReviewedById: me(req), testimonialReviewedAt: new Date() } });
  await audit(actorFrom(req), `feedback.testimonial_${decision}`, { type: 'feedback', id }, req);
  return toFeedback(F(updated), true);
}

// Public: approved, consented testimonials only, as first name and city.
export async function publicTestimonials() {
  const items = await prisma.feedback.findMany({ where: { publishConsent: true, testimonialStatus: 'approved' }, orderBy: [{ testimonialReviewedAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }], take: 6 });
  return items.map((f) => ({ id: f.id, rating: f.rating, quote: f.message.length > 300 ? `${f.message.slice(0, 297)}…` : f.message, name: f.testimonialDisplayName || 'An UddanPath Consultancy student' }));
}

// ---- Personal data requests ----

const toRequest = (r: Lean) => ({ reference: r.reference, id: r._id, type: r.type, details: r.details, status: r.status, resolutionNote: r.resolutionNote, handledAt: r.handledAt ?? null, createdAt: r.createdAt });

export async function createDataRequest(req: Request, input: { type: 'correction' | 'deletion'; details: string }) {
  if (input.type === 'correction' && input.details.length < 5) throw new ApiError(422, 'VALIDATION_ERROR', 'Tell us what should be corrected', [{ field: 'details', message: 'Tell us what should be corrected' }]);
  try {
    const r = await prisma.dataRequest.create({ data: { ...input, reference: await nextReference('DRQ'), studentId: me(req) } });
    await audit(actorFrom(req), 'privacy.request_created', { type: 'data_request', id: r.id }, req, { type: input.type });
    const admins = await prisma.user.findMany({ where: { role: 'admin', status: 'active', permissions: { has: 'privacy.manage' } }, select: { email: true } });
    for (const to of new Set([...admins.map((a) => a.email), ...env.ADMIN_NOTIFY_EMAILS])) {
      await safeEmail({ to, template: 'data_request_admin', params: { reference: r.reference, type: input.type, link: frontendLink('/admin/data-requests') }, dedupeKey: `drq-new:${r.id}:${to}` });
    }
    return toRequest(R(r));
  } catch (err) {
    if (isUniqueViolation(err)) throw new ApiError(409, 'REQUEST_PENDING', `You already have a pending ${input.type} request`);
    throw err;
  }
}

export async function myDataRequests(req: Request) {
  return (await prisma.dataRequest.findMany({ where: { studentId: me(req) }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] })).map((r) => toRequest(R(r)));
}

export async function cancelDataRequest(req: Request, reference: string) {
  const r = await prisma.dataRequest.updateMany({ where: { reference, studentId: me(req), status: 'pending' }, data: { status: 'cancelled', handledAt: new Date() } });
  if (!r.count) throw ApiError.notFound('Pending request not found');
  return toRequest(R((await prisma.dataRequest.findUnique({ where: { reference } }))!));
}

export async function adminDataRequests(q: { status?: string; page: number; limit: number }) {
  const where = q.status ? { status: q.status } : {};
  const [rows, total] = await Promise.all([prisma.dataRequest.findMany({ where, orderBy: [{ status: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }], skip: (q.page - 1) * q.limit, take: q.limit }), prisma.dataRequest.count({ where })]);
  const items = rows.map(R);
  const users = new Map((await prisma.user.findMany({ where: { id: { in: items.map((r) => r.student) } }, select: { id: true, name: true, email: true, anonymisedAt: true } })).map((u) => [u.id, u]));
  return {
    items: items.map((r) => ({ ...toRequest(r), student: (({ id, name, email, anonymisedAt }) => ({ id, name, email, anonymised: Boolean(anonymisedAt) }))(users.get(r.student) ?? { id: r.student, name: '—', email: '—', anonymisedAt: null }) })),
    meta: pageMeta(q.page, q.limit, total),
  };
}

const REMOVED = '[removed at the student’s request]';

// Anonymises a student: the account can no longer sign in, personal details are removed everywhere, uploaded
// files are deleted, and enquiry/application records are kept without identifying details (for statistics and
// accounting). Audit records are kept as the legal record of the request.
export async function anonymiseStudent(studentId: string) {
  const placeholderEmail = `deleted-${studentId}@deleted.invalid`;
  const user = await prisma.user.findUnique({ where: { id: studentId } });
  if (!user || user.role !== 'student') throw ApiError.notFound('Student not found');
  // Uploaded files go first (from disk too); everything else changes in one transaction.
  const files = await deleteStoredFiles({ ownerId: studentId });
  const counts = await runAtomically(
    async (tx) => {
      const enquiryIds = (await tx.enquiry.findMany({ where: { studentId }, select: { id: true } })).map((e) => e.id);
      const result = {
        files,
        sessions: (await tx.session.deleteMany({ where: { userId: studentId } })).count,
        tokens: (await tx.authToken.deleteMany({ where: { userId: studentId } })).count,
        profile: (await tx.studentProfile.deleteMany({ where: { userId: studentId } })).count,
        shortlist: (await tx.shortlist.deleteMany({ where: { studentId } })).count,
        comparisons: (await tx.savedComparison.deleteMany({ where: { studentId } })).count,
      };
      const snapshot = JSON.stringify({ name: 'Deleted student', email: placeholderEmail, mobile: null, city: '', entranceExams: [] });
      await tx.$executeRaw`UPDATE enquiries SET "studentSnapshot" = "studentSnapshot" || ${snapshot}::jsonb, "studentCity" = '', "counsellingRequest" = '', "entranceExamNotes" = '', "updatedAt" = now() WHERE "studentId" = ${studentId}`;
      await tx.enquiryDocumentFile.deleteMany({ where: { document: { enquiryId: { in: enquiryIds } } } });
      // History is append-only; a privacy redaction is the one documented exception (allowed by the database only
      // for this transaction): the student's own words are removed, the status history stays.
      await tx.$executeRaw`SELECT set_config('app.privacy_redaction', 'on', true)`;
      await tx.$executeRaw`UPDATE enquiry_events SET body = ${REMOVED}, reason = '', "actorName" = 'Deleted student' WHERE "enquiryId" = ANY(${enquiryIds}::text[]) AND "actorUserId" = ${studentId}`;
      await tx.$executeRaw`SELECT set_config('app.privacy_redaction', 'off', true)`;
      await tx.appointment.updateMany({ where: { studentId }, data: { studentNote: '' } });
      await tx.admissionApplication.updateMany({ where: { studentId }, data: { applicationNumber: '' } });
      const scholarshipSnapshot = JSON.stringify({ name: 'Deleted student', email: placeholderEmail });
      await tx.$executeRaw`UPDATE scholarship_applications SET "studentSnapshot" = "studentSnapshot" || ${scholarshipSnapshot}::jsonb, "declaredFamilyIncomeMinor" = NULL, "declaredCategory" = NULL, "declaredGender" = NULL, "declaredCourseId" = NULL, statement = '', "updatedAt" = now() WHERE "studentId" = ${studentId}`;
      await tx.feedback.updateMany({ where: { studentId }, data: { message: REMOVED, thread: [], publishConsent: false, testimonialStatus: 'none', testimonialDisplayName: '' } });
      await tx.emailDelivery.updateMany({ where: { to: user.email }, data: { to: placeholderEmail, params: {} } });
      await tx.user.update({ where: { id: studentId }, data: { name: 'Deleted student', email: placeholderEmail, mobile: null, passwordHash: null, status: 'disabled', emailVerifiedAt: null, photoFileId: null, anonymisedAt: new Date() } });
      return result;
    },
    { timeoutMs: 60_000 },
  );
  return counts;
}

export async function resolveDataRequest(id: string, input: { action: 'complete' | 'reject'; note: string }, req: Request) {
  const row = isObjectId(id) ? await prisma.dataRequest.findUnique({ where: { id } }) : null;
  if (!row) throw ApiError.notFound('Request not found');
  const r = R(row);
  if (r.status !== 'pending') throw new ApiError(409, 'REQUEST_CLOSED', 'This request is already closed');
  const student = await prisma.user.findUnique({ where: { id: r.student }, select: { name: true, email: true } });
  const status = input.action === 'complete' ? 'completed' : 'rejected';
  // Tell the student first: after anonymisation their address is gone.
  if (student) {
    await safeEmail({ to: student.email, template: 'data_request_update', params: { name: student.name, reference: r.reference, type: r.type, status, note: input.note }, dedupeKey: `drq-done:${id}` });
  }
  let counts: Record<string, number> | null = null;
  if (input.action === 'complete' && r.type === 'deletion') counts = await anonymiseStudent(r.student);
  await prisma.dataRequest.updateMany({ where: { id, status: 'pending' }, data: { status, resolutionNote: input.note, handledById: me(req), handledAt: new Date() } });
  const updated = R((await prisma.dataRequest.findUnique({ where: { id } }))!);
  await audit(actorFrom(req), `privacy.request_${status}`, { type: 'data_request', id }, req, { type: r.type, ...(counts && { removed: counts }) });
  return toRequest(updated);
}

// Admin correction of a student's contact details (students.write), used to complete correction requests.
export async function adminCorrectStudent(id: string, patch: { name?: string; mobile?: string }, req: Request) {
  const r = isObjectId(id) ? await prisma.user.updateMany({ where: { id, role: 'student', anonymisedAt: null }, data: patch }) : { count: 0 };
  if (!r.count) throw ApiError.notFound('Student not found');
  const u = (await prisma.user.findUnique({ where: { id } }))!;
  await audit(actorFrom(req), 'student.corrected', { type: 'user', id }, req, { fields: Object.keys(patch) });
  return toPublicUser(u);
}

