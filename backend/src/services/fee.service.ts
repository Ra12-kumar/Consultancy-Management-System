import type { Request } from 'express';
import { isUniqueViolation, prisma, runAtomically, type Prisma } from '../config/database.js';
import { ApiError } from '../utils/ApiError.js';
import type { FeeInputBody } from '../validators/catalog.validators.js';
import { actorFrom, audit } from './audit.service.js';
import { refreshCollegeSummary, setDraftFeeRecalculator } from './catalog.service.js';
import { calculateFee, storedTotals, type FeeInput } from './feeCalculator.js';
import { asJson, legacyFee } from './legacy.js';
import { isObjectId } from '../utils/ids.js';

type Lean = Record<string, unknown> & { _id: unknown };

// Runs the calculator, turning its range errors into a 422 the form can show.
export function breakdownOf(input: FeeInput) {
  try {
    return calculateFee(input);
  } catch (err) {
    if (err instanceof RangeError) throw new ApiError(422, 'VALIDATION_ERROR', err.message, [{ field: 'components', message: err.message }]);
    throw err;
  }
}

const feeInput = (f: Lean): FeeInput => ({
  components: f.components as FeeInput['components'],
  durationMonths: f.durationMonths as number,
  consultancyServiceChargeMinor: (f.consultancyServiceChargeMinor as number) ?? 0,
  discount: (f.discount as FeeInput['discount']) ?? null,
});

// A fee version with its breakdown, always recalculated by the server.
export function toFee(f: Lean) {
  return {
    id: String(f._id),
    offering: String(f.collegeCourse),
    college: String(f.college),
    course: String(f.course),
    academicYear: f.academicYear,
    intake: f.intake,
    currency: f.currency,
    components: f.components,
    consultancyServiceChargeMinor: f.consultancyServiceChargeMinor,
    discount: f.discount ?? null,
    paymentSchedule: f.paymentSchedule,
    notes: f.notes,
    effectiveFrom: f.effectiveFrom ?? null,
    lastVerifiedAt: f.lastVerifiedAt ?? null,
    sourceRef: f.sourceRef,
    status: f.status,
    version: f.version,
    publishedAt: f.publishedAt ?? null,
    updatedAt: f.updatedAt ?? null,
    breakdown: breakdownOf(feeInput(f)),
  };
}

async function offeringOr404(id: string) {
  const o = isObjectId(id) ? await prisma.collegeCourse.findUnique({ where: { id } }) : null;
  if (!o) throw ApiError.notFound('Course offering not found');
  return o;
}

async function nextVersion(offeringId: string, academicYear: string, intake: string) {
  const last = await prisma.collegeFee.findFirst({ where: { collegeCourseId: offeringId, academicYear, intake }, orderBy: { version: 'desc' }, select: { version: true } });
  return (last?.version ?? 0) + 1;
}

// The fee form's fields as columns (discount and components are JSON).
const columns = (input: FeeInputBody) => ({
  academicYear: input.academicYear,
  intake: input.intake,
  components: input.components as Prisma.InputJsonValue,
  consultancyServiceChargeMinor: input.consultancyServiceChargeMinor,
  discount: asJson(input.discount ?? null),
  paymentSchedule: input.paymentSchedule,
  notes: input.notes,
  effectiveFrom: input.effectiveFrom,
  lastVerifiedAt: input.lastVerifiedAt,
  sourceRef: input.sourceRef,
});
const view = (f: Parameters<typeof legacyFee>[0]) => toFee(legacyFee(f) as unknown as Lean);

export async function listFees(offeringId: string) {
  await offeringOr404(offeringId);
  const fees = await prisma.collegeFee.findMany({ where: { collegeCourseId: offeringId }, orderBy: [{ academicYear: 'desc' }, { intake: 'asc' }, { version: 'desc' }, { id: 'asc' }] });
  return fees.map(view);
}

export function previewFee(input: FeeInput) {
  return breakdownOf(input);
}

export async function createFeeDraft(offeringId: string, input: FeeInputBody, req: Request) {
  const o = await offeringOr404(offeringId);
  const b = breakdownOf({ ...input, durationMonths: o.durationMonths });
  const fee = await prisma.collegeFee.create({
    data: {
      ...columns(input),
      collegeCourseId: o.id,
      collegeId: o.collegeId,
      courseId: o.courseId,
      durationMonths: o.durationMonths,
      ...storedTotals(b),
      status: 'draft',
      version: await nextVersion(o.id, input.academicYear, input.intake),
      createdById: req.user!.id,
    },
  });
  await audit(actorFrom(req), 'pricing.fee_draft_created', { type: 'fee', id: fee.id }, req, { offering: offeringId, academicYear: input.academicYear, officialTotalMinor: b.officialTotalMinor });
  return view(fee);
}

export async function updateFeeDraft(id: string, input: FeeInputBody, req: Request) {
  const fee = isObjectId(id) ? await prisma.collegeFee.findUnique({ where: { id } }) : null;
  if (!fee) throw ApiError.notFound('Fee not found');
  if (fee.status !== 'draft') throw new ApiError(409, 'FEE_LOCKED', 'Published fees cannot be changed. Create a new draft version instead.');
  const o = await offeringOr404(fee.collegeCourseId);
  const b = breakdownOf({ ...input, durationMonths: o.durationMonths });
  const moved = input.academicYear !== fee.academicYear || input.intake !== fee.intake;
  const r = await prisma.collegeFee.updateMany({
    where: { id, status: 'draft' },
    data: { ...columns(input), durationMonths: o.durationMonths, ...storedTotals(b), ...(moved && { version: await nextVersion(o.id, input.academicYear, input.intake) }) },
  });
  if (r.count !== 1) throw new ApiError(409, 'FEE_LOCKED', 'This fee was published or archived meanwhile. Reload and try again.');
  await audit(actorFrom(req), 'pricing.fee_draft_updated', { type: 'fee', id }, req, { officialTotalMinor: b.officialTotalMinor });
  return view((await prisma.collegeFee.findUnique({ where: { id } }))!);
}

// Publishing supersedes the previous published version in the same transaction: there is always exactly one
// published fee per offering, year and intake (also enforced by a partial unique index).
export async function publishFee(id: string, req: Request) {
  const fee = isObjectId(id) ? await prisma.collegeFee.findUnique({ where: { id } }) : null;
  if (!fee) throw ApiError.notFound('Fee not found');
  if (fee.status !== 'draft') throw new ApiError(409, 'FEE_LOCKED', 'Only a draft can be published');
  const missing = [!fee.sourceRef && 'sourceRef', !fee.lastVerifiedAt && 'lastVerifiedAt'].filter(Boolean) as string[];
  if (missing.length) throw new ApiError(422, 'NOT_READY', 'Add the official source and the date the fees were verified before publishing', missing.map((field) => ({ field, message: 'Required before publishing' })));
  const o = await offeringOr404(fee.collegeCourseId);
  const b = breakdownOf({ ...feeInput(legacyFee(fee) as unknown as Lean), durationMonths: o.durationMonths });

  const scope = { collegeCourseId: fee.collegeCourseId, academicYear: fee.academicYear, intake: fee.intake };
  let result: { previous: { id: string } | null; published: Awaited<ReturnType<typeof prisma.collegeFee.findUnique>> };
  try {
    result = await runAtomically(async (tx) => {
      const previous = await tx.collegeFee.findFirst({ where: { ...scope, status: 'published' }, select: { id: true } });
      if (previous) await tx.collegeFee.update({ where: { id: previous.id }, data: { status: 'superseded' } });
      const r = await tx.collegeFee.updateMany({ where: { id, status: 'draft' }, data: { status: 'published', publishedById: req.user!.id, publishedAt: new Date(), durationMonths: o.durationMonths, ...storedTotals(b) } });
      // Throwing rolls the whole transaction back, so the previous version stays published.
      if (r.count !== 1) throw new ApiError(409, 'FEE_LOCKED', 'This draft was published or archived meanwhile. Reload and try again.');
      return { previous, published: await tx.collegeFee.findUnique({ where: { id } }) };
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new ApiError(409, 'CONFLICT', 'Another version was published at the same time. Reload and try again.');
    throw err;
  }
  await refreshCollegeSummary(fee.collegeId);
  await audit(actorFrom(req), 'pricing.fee_published', { type: 'fee', id }, req, { offering: fee.collegeCourseId, academicYear: fee.academicYear, version: fee.version, supersedes: result.previous?.id ?? null, officialTotalMinor: b.officialTotalMinor });
  return view(result.published!);
}

export async function archiveFee(id: string, req: Request) {
  const fee = isObjectId(id) ? await prisma.collegeFee.findUnique({ where: { id } }) : null;
  if (!fee) throw ApiError.notFound('Fee not found');
  const r = await prisma.collegeFee.updateMany({ where: { id, status: fee.status, AND: { status: { in: ['draft', 'published'] } } }, data: { status: 'archived' } });
  if (r.count !== 1) throw new ApiError(409, 'FEE_LOCKED', 'Only a draft or the published version can be archived');
  if (fee.status === 'published') await refreshCollegeSummary(fee.collegeId);
  await audit(actorFrom(req), 'pricing.fee_archived', { type: 'fee', id }, req, { from: fee.status });
  return view((await prisma.collegeFee.findUnique({ where: { id } }))!);
}

setDraftFeeRecalculator(async (offeringId, durationMonths) => {
  const drafts = await prisma.collegeFee.findMany({ where: { collegeCourseId: String(offeringId), status: 'draft' } });
  for (const d of drafts) {
    const b = breakdownOf({ ...feeInput(legacyFee(d) as unknown as Lean), durationMonths });
    await prisma.collegeFee.updateMany({ where: { id: d.id, status: 'draft' }, data: { durationMonths, ...storedTotals(b) } });
  }
});
