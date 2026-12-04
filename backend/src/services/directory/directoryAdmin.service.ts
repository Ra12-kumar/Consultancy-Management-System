import type { Request } from 'express';
import { Prisma, prisma } from '../../config/database.js';
import { normalizeName } from '../../models/College.js';
import { ApiError } from '../../utils/ApiError.js';
import { isObjectId } from '../../utils/ids.js';
import { legacyCollege, legacyReviewItem } from '../legacy.js';
import { actorFrom, audit } from '../audit.service.js';
import { pageMeta } from '../catalog.service.js';
import { invalidateDirectoryCache } from './cache.js';

type Lean = Record<string, any> & { _id: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
const brief = (c: Lean | undefined) => (c ? { id: c._id, name: c.name, slug: c.slug, aisheCode: c.aisheCode ?? null, state: c.state, district: c.district ?? '', status: c.status, source: c.source?.name ?? '' } : null);

// ---- Review queue ----

export async function listReviews({ kind, status, page, limit }: { kind?: string; status: 'open' | 'resolved'; page: number; limit: number }) {
  const where = { status, ...(kind && { kind }) };
  const [rows, total] = await Promise.all([prisma.directoryReviewItem.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * limit, take: limit }), prisma.directoryReviewItem.count({ where })]);
  const items = rows.map(legacyReviewItem);
  const colleges = new Map(((await prisma.college.findMany({ where: { id: { in: items.flatMap((i) => [i.college, i.otherCollege].filter((x): x is string => Boolean(x))) } } })).map(legacyCollege) as unknown as Lean[]).map((c) => [c._id, c]));
  return {
    items: items.map((i) => ({
      id: i._id,
      kind: i.kind,
      college: brief(colleges.get(i.college)),
      otherCollege: i.otherCollege ? brief(colleges.get(i.otherCollege)) : null,
      field: i.field,
      currentValue: i.currentValue,
      incomingValue: i.incomingValue,
      reason: i.reason,
      status: i.status,
      resolution: i.resolution,
      note: i.note,
      createdAt: i.createdAt,
      resolvedAt: i.resolvedAt ?? null,
    })),
    meta: pageMeta(page, limit, total),
  };
}

export const REVIEW_ACTIONS = {
  possible_duplicate: ['not_duplicate', 'archive_new', 'archive_existing'],
  field_conflict: ['keep_current', 'accept_incoming'],
} as const;

export async function resolveReview(id: string, input: { action: string; note: string }, req: Request) {
  const row = isObjectId(id) ? await prisma.directoryReviewItem.findFirst({ where: { id, status: 'open' } }) : null;
  if (!row) throw ApiError.notFound('Open review item not found');
  const item = legacyReviewItem(row);
  if (!(REVIEW_ACTIONS[item.kind as keyof typeof REVIEW_ACTIONS] as readonly string[]).includes(input.action)) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'That action does not apply to this item', [{ field: 'action', message: 'Choose a valid action' }]);
  }
  const changes: Record<string, unknown> = {};
  // The college changes and the resolved item are saved together.
  const resolved = await prisma.$transaction(async (tx) => {
    if (item.kind === 'possible_duplicate') {
      if (input.action === 'not_duplicate') {
        await tx.college.updateMany({ where: { id: item.college, status: 'needs_review' }, data: { status: 'published' } });
        changes.published = item.college;
      } else if (input.action === 'archive_new') {
        await tx.college.updateMany({ where: { id: item.college }, data: { status: 'archived' } });
        changes.archived = item.college;
      } else {
        // Keep the record from the authorised source; archive the hand-entered twin (nothing is deleted).
        if (item.otherCollege) await tx.college.updateMany({ where: { id: item.otherCollege }, data: { status: 'archived' } });
        await tx.college.updateMany({ where: { id: item.college, status: 'needs_review' }, data: { status: 'published' } });
        changes.archived = item.otherCollege;
      }
    } else if (input.action === 'accept_incoming') {
      // The admin accepts the source's value; the field stays locked (now with the verified new value).
      const set: Record<string, unknown> = { [item.field]: item.incomingValue };
      if (item.field === 'name') set.normalizedName = normalizeName(String(item.incomingValue ?? ''));
      await tx.college.update({ where: { id: item.college }, data: set as Prisma.CollegeUncheckedUpdateInput });
      changes[item.field] = { from: item.currentValue, to: item.incomingValue };
    }
    const r = await tx.directoryReviewItem.updateMany({ where: { id, status: 'open' }, data: { status: 'resolved', resolution: input.action, note: input.note, resolvedById: req.user!.id, resolvedAt: new Date() } });
    if (r.count !== 1) throw ApiError.notFound('Open review item not found');
    return (await tx.directoryReviewItem.findUnique({ where: { id } }))!;
  });
  invalidateDirectoryCache();
  await audit(actorFrom(req), 'directory.review_resolved', { type: 'college', id: item.college }, req, { kind: item.kind, action: input.action, changes });
  return { id: resolved.id, status: resolved.status, resolution: resolved.resolution };
}

// ---- Stale data ----

// Published records not seen in the latest full import of their source, and detailed records verified more than a
// year ago. Nothing is changed automatically: admins decide.
export async function staleRecords({ reason, page, limit }: { reason?: 'not_in_source' | 'verification_due'; page: number; limit: number }) {
  const lastFull = (await prisma.collegeImportJob.groupBy({ by: ['importer'], where: { status: { in: ['completed', 'completed_with_errors'] }, fullSnapshot: true }, _max: { createdAt: true } })).map((f) => ({ importer: f.importer, at: f._max.createdAt! }));
  const notInSource: Prisma.CollegeWhereInput[] = lastFull.map((f) => ({ sourceImporter: f.importer, sourceLastSeenAt: { lt: f.at } }));
  const verificationDue: Prisma.CollegeWhereInput = { listingLevel: 'detailed', isSample: false, lastVerifiedAt: { not: null, lt: new Date(Date.now() - 365 * 86_400_000) } };
  const or = [...(reason !== 'verification_due' ? notInSource : []), ...(reason !== 'not_in_source' ? [verificationDue] : [])];
  if (!or.length) return { items: [], meta: pageMeta(page, limit, 0) };
  const where: Prisma.CollegeWhereInput = { status: { in: ['published', 'needs_review'] }, OR: or };
  const [rows, total] = await Promise.all([prisma.college.findMany({ where, orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }], skip: (page - 1) * limit, take: limit }), prisma.college.count({ where })]);
  const fullAt = new Map(lastFull.map((f) => [f.importer, f.at]));
  return {
    items: (rows.map(legacyCollege) as unknown as Lean[]).map((c) => {
      const latest = c.source?.importer ? fullAt.get(c.source.importer) : undefined;
      return { ...brief(c), lastVerifiedAt: c.lastVerifiedAt ?? null, lastSeenAt: c.source?.lastSeenAt ?? null, reason: latest && c.source?.lastSeenAt && c.source.lastSeenAt < latest ? 'not_in_source' : 'verification_due' };
    }),
    meta: pageMeta(page, limit, total),
  };
}

// ---- Coverage by state ----

export async function coverageByState() {
  const rows = await prisma.$queryRaw<Array<{ state: string; total: number; universities: number; colleges: number; standalone: number; basic: number; review: number; withFees: number }>>`
    SELECT c.state,
      count(*)::int AS total,
      count(*) FILTER (WHERE c.category = 'university')::int AS universities,
      count(*) FILTER (WHERE c.category = 'college')::int AS colleges,
      count(*) FILTER (WHERE c.category = 'standalone')::int AS standalone,
      count(*) FILTER (WHERE c."listingLevel" = 'basic')::int AS basic,
      count(*) FILTER (WHERE c.status = 'needs_review')::int AS review,
      count(*) FILTER (WHERE EXISTS (SELECT 1 FROM college_fees f WHERE f."collegeId" = c.id AND f.status = 'published'))::int AS "withFees"
    FROM colleges c
    WHERE c.status IN ('published', 'needs_review') AND c.state <> ''
    GROUP BY c.state ORDER BY c.state COLLATE "C"`;
  return rows.map((s) => ({ state: s.state, total: s.total, universities: s.universities, colleges: s.colleges, standalone: s.standalone, basicListings: s.basic, needsReview: s.review, withVerifiedFees: s.withFees }));
}
