import type { Request } from 'express';
import { prisma, type Prisma } from '../config/database.js';
import { ApiError } from '../utils/ApiError.js';
import { actorFrom, audit } from './audit.service.js';
import { pageMeta } from './catalog.service.js';
import { enquiryDetail, enquiryOr404 } from './enquiryAdmin.service.js';
import { addEvent, eventActor, nextReference, safeEmail, statusLabel, studentEnquiryLink } from './enquiryShared.js';
import { toAdminApplication } from './enquiryViews.js';
import { isOpen } from './enquiryWorkflow.js';
import { legacyApplication } from './legacy.js';
import { isObjectId } from '../utils/ids.js';

const LABELS: Record<string, string> = { planned: 'planned', submitted: 'submitted', offer_received: 'offer received', admitted: 'admission confirmed', rejected: 'not successful', withdrawn: 'withdrawn' };

async function applicationOr404(id: string) {
  const a = isObjectId(id) ? await prisma.admissionApplication.findUnique({ where: { id } }) : null;
  if (!a) throw ApiError.notFound('Application not found');
  return legacyApplication(a);
}

export async function createApplication(enquiryId: string, input: { college: string; course: string; applicationNumber: string; status: 'planned' | 'submitted'; internalNote: string }, req: Request) {
  const e = await enquiryOr404(enquiryId);
  const [college, course] = await Promise.all([prisma.college.findUnique({ where: { id: input.college }, select: { name: true } }), prisma.course.findUnique({ where: { id: input.course }, select: { name: true } })]);
  if (!college) throw new ApiError(422, 'VALIDATION_ERROR', 'Choose a college', [{ field: 'college', message: 'Choose a college' }]);
  if (!course) throw new ApiError(422, 'VALIDATION_ERROR', 'Choose a course', [{ field: 'course', message: 'Choose a course' }]);
  const a = await prisma.admissionApplication.create({
    data: {
      reference: await nextReference('APP'),
      enquiryId: e.id,
      studentId: e.studentId,
      collegeId: input.college,
      courseId: input.course,
      applicationNumber: input.applicationNumber,
      status: input.status,
      internalNote: input.internalNote,
      collegeName: college.name,
      courseName: course.name,
      submittedAt: input.status === 'submitted' ? new Date() : null,
    },
  });
  await addEvent(e.id, { type: 'application', visibility: 'student', actor: eventActor(req), body: `Application ${a.reference} to ${college.name} for ${course.name}: ${LABELS[input.status]}.` });
  await prisma.enquiry.update({ where: { id: e.id }, data: { lastActivityAt: new Date() } });
  await audit(actorFrom(req), 'application.created', { type: 'application', id: a.id }, req, { enquiry: enquiryId });
  return enquiryDetail(enquiryId);
}

// Any change except admission, which needs confirmAdmission. Confirmed admissions are locked.
export async function updateApplication(id: string, patch: { applicationNumber?: string; status?: string; internalNote?: string }, req: Request) {
  const a = await applicationOr404(id);
  if (a.status === 'admitted') throw new ApiError(409, 'APPLICATION_LOCKED', 'A confirmed admission cannot be changed');
  const set: Prisma.AdmissionApplicationUpdateInput = { ...patch };
  if (patch.status === 'submitted' && !a.submittedAt) set.submittedAt = new Date();
  if (patch.status && ['offer_received', 'rejected', 'withdrawn'].includes(patch.status)) set.decisionAt = new Date();
  await prisma.admissionApplication.update({ where: { id }, data: set });
  if (patch.status && patch.status !== a.status) {
    await addEvent(a.enquiry, { type: 'application', visibility: 'student', actor: eventActor(req), body: `Application ${a.reference} (${a.collegeName}): ${LABELS[patch.status]}.` });
  }
  await prisma.enquiry.update({ where: { id: a.enquiryId }, data: { lastActivityAt: new Date() } });
  await audit(actorFrom(req), 'application.updated', { type: 'application', id }, req, { fields: Object.keys(patch), status: patch.status ?? null });
  return enquiryDetail(a.enquiryId);
}

// The only way to a confirmed admission: an offer on record, evidence, and an admin with admissions.confirm.
// The application becomes `admitted` and the enquiry `ADMITTED`.
export async function confirmAdmission(id: string, input: { evidenceType: string; evidenceReference: string; studentMessage: string }, req: Request) {
  const a = await applicationOr404(id);
  if (a.status !== 'offer_received') throw new ApiError(422, 'NEEDS_OFFER', 'Record the college’s offer on this application before confirming admission', [{ field: 'status', message: 'Record the offer first' }]);
  const e = await enquiryOr404(a.enquiryId);
  if (!isOpen(e.status)) throw new ApiError(409, 'ENQUIRY_FINISHED', 'Reopen the enquiry before confirming an admission');
  const now = new Date();
  const confirmed = await prisma.admissionApplication.updateMany({
    where: { id, status: 'offer_received' },
    data: { status: 'admitted', decisionAt: now, evidenceType: input.evidenceType, evidenceReference: input.evidenceReference, evidenceVerifiedById: req.user!.id, evidenceVerifiedAt: now },
  });
  if (confirmed.count !== 1) throw new ApiError(409, 'APPLICATION_CHANGED', 'This application was just changed. Reload and try again.');
  const message = input.studentMessage || `Your admission to ${a.collegeName} for ${a.courseName} is confirmed.`;
  const updated = await prisma.enquiry.updateMany({ where: { id: e.id, status: e.status }, data: { status: 'ADMITTED', studentMessage: message, lastActivityAt: now } });
  if (updated.count === 1) {
    await addEvent(e.id, { type: 'status_change', visibility: 'student', actor: eventActor(req), fromStatus: e.status, toStatus: 'ADMITTED', reason: `Evidence: ${input.evidenceType} ${input.evidenceReference}`, body: message, meta: { application: a.reference } });
    await safeEmail({ to: e.studentSnapshot.email, template: 'enquiry_status', params: { reference: e.reference, name: e.studentSnapshot.name, status: statusLabel('ADMITTED'), message, link: studentEnquiryLink(e.reference) }, dedupeKey: `enq-admitted:${e.id}:${id}` });
  }
  await audit(actorFrom(req), 'application.admission_confirmed', { type: 'application', id }, req, { enquiry: e.id, evidenceType: input.evidenceType });
  return enquiryDetail(e.id);
}

export async function listApplications({ status, page, limit }: { status?: string; page: number; limit: number }) {
  const where = status ? { status } : {};
  const [rows, total] = await Promise.all([prisma.admissionApplication.findMany({ where, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * limit, take: limit }), prisma.admissionApplication.count({ where })]);
  const items = rows.map(legacyApplication);
  const refs = new Map((await prisma.enquiry.findMany({ where: { id: { in: items.map((a) => a.enquiryId) } }, select: { id: true, reference: true, studentSnapshot: true } })).map((e) => [e.id, e]));
  return {
    items: items.map((a) => ({ ...toAdminApplication(a), enquiryReference: refs.get(a.enquiryId)?.reference ?? null, studentName: (refs.get(a.enquiryId)?.studentSnapshot as { name?: string } | undefined)?.name ?? null })),
    meta: pageMeta(page, limit, total),
  };
}
