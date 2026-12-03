import type { Request } from 'express';
import { isUniqueViolation, prisma, type Prisma } from '../config/database.js';
import { IMPORTABLE_FIELDS, normalizeName } from '../models/College.js';
import { invalidateDirectoryCache } from './directory/cache.js';
import { ApiError } from '../utils/ApiError.js';
import { isObjectId } from '../utils/ids.js';
import { COLLEGE_INCLUDE, LOCATION_INCLUDE, legacyCollege, legacyCourse, legacyLocation, legacyOffering } from './legacy.js';
import type { CollegeInput, OfferingInput } from '../validators/catalog.validators.js';
import { actorFrom, audit } from './audit.service.js';
import { galleryView } from './collegeImages.service.js';
import { brochureUrl, pictureUrl } from './collegeMedia.service.js';

type Id = string;
export const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const pageMeta = (page: number, limit: number, total: number) => ({ page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) });
const isDuplicate = (err: unknown) => isUniqueViolation(err);
const collegeDuplicate = (err: unknown) =>
  isUniqueViolation(err, 'aishe') || isUniqueViolation(err, 'aisheCode') ? new ApiError(409, 'AISHE_CODE_IN_USE', 'Another college already has this AISHE code') : new ApiError(409, 'SLUG_IN_USE', 'A college with this slug already exists');

// ---- Serialisers (what the API returns) ----

type Lean = Record<string, unknown> & { _id: unknown };
export const toLocation = (l: Lean) => ({ id: String(l._id), name: l.name, slug: l.slug, kind: l.kind, parents: ((l.parents as unknown[]) ?? []).map(String), isActive: l.isActive, sortOrder: l.sortOrder });
export const toCourse = (c: Lean) => ({ id: String(c._id), name: c.name, slug: c.slug, level: c.level, category: c.category, typicalDurationMonths: c.typicalDurationMonths ?? null, isActive: c.isActive, sortOrder: c.sortOrder });
export const toOffering = (o: Lean) => ({
  id: String(o._id),
  college: String(o.college),
  course: String(o.course),
  specialization: o.specialization,
  durationMonths: o.durationMonths,
  seats: o.seats ?? null,
  eligibilityText: o.eligibilityText,
  minPercentage: o.minPercentage ?? null,
  entranceExams: o.entranceExams,
  applicationDeadline: o.applicationDeadline ?? null,
  admissionProcess: o.admissionProcess,
  status: o.status,
  description: o.description ?? '',
  mode: o.mode ?? 'offline',
  minQualification: o.minQualification ?? null,
  imageUrl: pictureUrl(o.imageFile),
  brochureUrl: brochureUrl(o.brochureFile),
});
// Columns that exist only in PostgreSQL (their values are in the nested fields the API has always returned).
const COLUMN_ONLY = ['id', 'locationId', 'logoFileId', 'brochureFileId', 'primaryImageId', 'geoLat', 'geoLng', 'sourceName', 'sourceUrl', 'sourceImporter', 'sourceFirstImportedAt', 'sourceLastSyncedAt', 'sourceLastSeenAt', 'sourceJobId', 'feeMinTotalMinor', 'feeMaxTotalMinor', 'feeMinAnnualMinor', 'feeMaxAnnualMinor', 'feeCurrency'];
export function toAdminCollege(input: Lean) {
  const c = Object.fromEntries(Object.entries(input).filter(([k]) => !COLUMN_ONLY.includes(k))) as Lean;
  const { _id, __v: _v, locationIds, courseIds, location, ...rest } = c;
  return { id: String(_id), ...rest, brochureUrl: brochureUrl(c.brochureFile), images: galleryView(c), primaryImage: c.primaryImage ? String(c.primaryImage) : null, location: location ? String(location) : null, locationIds: ((locationIds as unknown[]) ?? []).map(String), courseIds: ((courseIds as unknown[]) ?? []).map(String) };
}

// ---- Derived data ----

// The location and every ancestor (city -> state -> regions), following parents transitively.
export async function locationAncestry(locationId: Id | null) {
  if (!locationId) return [];
  const seen = new Map<string, Lean>();
  let frontier = [String(locationId)];
  while (frontier.length && seen.size < 50) {
    const found = (await prisma.location.findMany({ where: { id: { in: frontier } }, include: LOCATION_INCLUDE })).map(legacyLocation) as unknown as Lean[];
    frontier = [];
    for (const l of found) {
      if (seen.has(String(l._id))) continue;
      seen.set(String(l._id), l);
      frontier.push(...((l.parents as unknown[]) ?? []).map(String).filter((p) => !seen.has(p)));
    }
  }
  return [...seen.values()];
}

// Recomputes a college's derived fields from its location, active offerings and published fees.
export async function refreshCollegeSummary(collegeId: Id) {
  const college = await prisma.college.findUnique({ where: { id: String(collegeId) }, select: { id: true, locationId: true } });
  if (!college) return;
  // Colleges without a city record (e.g. imported from AISHE) keep the state/district locations set by the importer.
  const hasCity = Boolean(college.locationId);
  const ancestry = await locationAncestry(college.locationId ?? null);
  const city = ancestry.find((l) => String(l._id) === college.locationId);
  const state = ancestry.find((l) => l.kind === 'state');
  const offerings = await prisma.collegeCourse.findMany({ where: { collegeId: college.id, status: 'active' }, select: { id: true, courseId: true }, orderBy: { id: 'asc' } });
  const totals = await prisma.collegeFee.aggregate({
    where: { collegeId: college.id, status: 'published', collegeCourseId: { in: offerings.map((o) => o.id) } },
    _min: { officialTotalMinor: true, annualOfficialMinor: true },
    _max: { officialTotalMinor: true, annualOfficialMinor: true },
  });
  await prisma.college.update({
    where: { id: college.id },
    data: {
      ...(hasCity && { locationIds: ancestry.map((l) => String(l._id)), city: (city?.name as string) ?? '', state: (state?.name as string) ?? '' }),
      courseIds: [...new Set(offerings.map((o) => o.courseId))],
      feeMinTotalMinor: totals._min.officialTotalMinor ?? null,
      feeMaxTotalMinor: totals._max.officialTotalMinor ?? null,
      feeMinAnnualMinor: totals._min.annualOfficialMinor ?? null,
      feeMaxAnnualMinor: totals._max.annualOfficialMinor ?? null,
      feeCurrency: 'INR',
      // A college with published courses and fees is no longer only a basic directory listing.
      ...(offerings.length && { listingLevel: 'detailed' }),
    },
  });
}

export async function rebuildAllSummaries() {
  const ids = (await prisma.college.findMany({ select: { id: true }, orderBy: { id: 'asc' } })).map((c) => c.id);
  for (const id of ids) await refreshCollegeSummary(id);
  return ids.length;
}

// ---- Public lists ----

// Districts (hundreds, created by imports) are listed per state by GET /colleges/districts instead.
export async function publicLocations() {
  return (await prisma.location.findMany({ where: { isActive: true, kind: { not: 'district' } }, orderBy: [{ kind: 'asc' }, { sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }], include: LOCATION_INCLUDE })).map((l) => toLocation(legacyLocation(l) as unknown as Lean));
}
export async function publicCourses() {
  return (await prisma.course.findMany({ where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }] })).map((c) => toCourse(legacyCourse(c) as unknown as Lean));
}

// ---- Admin: locations ----

export async function adminLocations() {
  return (await prisma.location.findMany({ where: { kind: { not: 'district' } }, orderBy: [{ kind: 'asc' }, { sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }], include: LOCATION_INCLUDE })).map((l) => toLocation(legacyLocation(l) as unknown as Lean));
}

async function assertParents(parents: string[] | undefined, selfId?: string) {
  if (!parents?.length) return;
  if (selfId && parents.includes(selfId)) throw new ApiError(422, 'VALIDATION_ERROR', 'A location cannot be its own parent', [{ field: 'parents', message: 'A location cannot be its own parent' }]);
  if ((await prisma.location.count({ where: { id: { in: parents } } })) !== new Set(parents).size) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'Unknown parent location', [{ field: 'parents', message: 'Choose existing locations' }]);
  }
  // No cycles: the new parents must not descend from this location.
  if (selfId && (await Promise.all(parents.map(locationAncestry))).flat().some((l) => String(l._id) === selfId)) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'That would make a loop of locations', [{ field: 'parents', message: 'That would make a loop of locations' }]);
  }
}

export async function createLocation(input: { name: string; slug: string; kind: string; parents: string[]; isActive: boolean; sortOrder: number }, req: Request) {
  await assertParents(input.parents);
  try {
    const { parents, ...fields } = input;
    const l = await prisma.location.create({ data: { ...fields, parents: { create: [...new Set(parents)].map((parentId, position) => ({ parentId, position })) } }, include: LOCATION_INCLUDE });
    await audit(actorFrom(req), 'catalog.location_created', { type: 'location', id: l.id }, req, { slug: input.slug });
    return toLocation(legacyLocation(l) as unknown as Lean);
  } catch (err) {
    if (isDuplicate(err)) throw new ApiError(409, 'SLUG_IN_USE', 'A location with this slug already exists');
    throw err;
  }
}

export async function updateLocation(id: string, patch: Record<string, unknown>, req: Request) {
  await assertParents(patch.parents as string[] | undefined, id);
  if (!isObjectId(id) || !(await prisma.location.findUnique({ where: { id }, select: { id: true } }))) throw ApiError.notFound('Location not found');
  const { parents, ...fields } = patch as Prisma.LocationUpdateInput & { parents?: string[] };
  let l;
  try {
    l = await prisma.$transaction(async (tx) => {
      if (parents) {
        await tx.locationParent.deleteMany({ where: { locationId: id } });
        await tx.locationParent.createMany({ data: [...new Set(parents)].map((parentId, position) => ({ locationId: id, parentId, position })) });
      }
      return tx.location.update({ where: { id }, data: fields, include: LOCATION_INCLUDE });
    });
  } catch (err) {
    if (isDuplicate(err)) throw new ApiError(409, 'SLUG_IN_USE', 'A location with this slug already exists');
    throw err;
  }
  // Parents or names changed: colleges' derived location data follows.
  const affected = (await prisma.college.findMany({ where: { locationIds: { has: l.id } }, select: { id: true } })).map((c) => c.id);
  for (const c of affected) await refreshCollegeSummary(c);
  await audit(actorFrom(req), 'catalog.location_updated', { type: 'location', id }, req, { fields: Object.keys(patch) });
  return toLocation(legacyLocation(l) as unknown as Lean);
}

export async function deleteLocation(id: string, req: Request) {
  const inUse =
    (await prisma.college.findFirst({ where: { OR: [{ locationIds: { has: id } }, { locationId: id }] }, select: { id: true } })) ||
    (await prisma.locationParent.findFirst({ where: { parentId: id } })) ||
    (await prisma.enquiryLocation.findFirst({ where: { locationId: id } })) ||
    (await prisma.scholarshipState.findFirst({ where: { locationId: id } }));
  if (inUse) throw new ApiError(409, 'IN_USE', 'This location is in use. Deactivate it instead.');
  const r = await prisma.location.deleteMany({ where: { id } });
  if (!r.count) throw ApiError.notFound('Location not found');
  await audit(actorFrom(req), 'catalog.location_deleted', { type: 'location', id }, req);
  return { deleted: true };
}

// ---- Admin: courses ----

export async function adminCourses() {
  return (await prisma.course.findMany({ orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }] })).map((c) => toCourse(legacyCourse(c) as unknown as Lean));
}

export async function createCourse(input: Record<string, unknown>, req: Request) {
  try {
    const c = await prisma.course.create({ data: input as Prisma.CourseCreateInput });
    await audit(actorFrom(req), 'catalog.course_created', { type: 'course', id: c.id }, req, { slug: input.slug });
    return toCourse(legacyCourse(c) as unknown as Lean);
  } catch (err) {
    if (isDuplicate(err)) throw new ApiError(409, 'SLUG_IN_USE', 'A course with this slug already exists');
    throw err;
  }
}

export async function updateCourse(id: string, patch: Record<string, unknown>, req: Request) {
  if (!isObjectId(id) || !(await prisma.course.findUnique({ where: { id }, select: { id: true } }))) throw ApiError.notFound('Course not found');
  let c;
  try {
    c = await prisma.course.update({ where: { id }, data: patch as Prisma.CourseUpdateInput });
  } catch (err) {
    if (isDuplicate(err)) throw new ApiError(409, 'SLUG_IN_USE', 'A course with this slug already exists');
    throw err;
  }
  await audit(actorFrom(req), 'catalog.course_updated', { type: 'course', id }, req, { fields: Object.keys(patch) });
  return toCourse(legacyCourse(c) as unknown as Lean);
}

export async function deleteCourse(id: string, req: Request) {
  const used =
    (await prisma.collegeCourse.findFirst({ where: { courseId: id }, select: { id: true } })) ||
    (await prisma.enquiryCourse.findFirst({ where: { courseId: id } })) ||
    (await prisma.scholarshipCourse.findFirst({ where: { courseId: id } })) ||
    (await prisma.admissionApplication.findFirst({ where: { courseId: id }, select: { id: true } }));
  if (used) throw new ApiError(409, 'IN_USE', 'Colleges offer this course. Deactivate it instead.');
  const r = await prisma.course.deleteMany({ where: { id } });
  if (!r.count) throw ApiError.notFound('Course not found');
  await audit(actorFrom(req), 'catalog.course_deleted', { type: 'course', id }, req);
  return { deleted: true };
}

// ---- Admin: colleges ----

export async function adminColleges({ q, status, sample, page, limit }: { q?: string; status?: string; sample?: 'yes' | 'no'; page: number; limit: number }) {
  const where: Prisma.CollegeWhereInput = { ...(q && { name: { contains: q, mode: 'insensitive' } }), ...(status && { status }), ...(sample && { isSample: sample === 'yes' }) };
  const [items, total] = await Promise.all([prisma.college.findMany({ where, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * limit, take: limit, include: COLLEGE_INCLUDE }), prisma.college.count({ where })]);
  return { items: items.map((c) => toAdminCollege(legacyCollege(c) as unknown as Lean)), meta: pageMeta(page, limit, total) };
}

export async function adminCollege(id: string) {
  const c = isObjectId(id) ? await prisma.college.findUnique({ where: { id }, include: COLLEGE_INCLUDE }) : null;
  if (!c) throw ApiError.notFound('College not found');
  const offerings = await prisma.collegeCourse.findMany({ where: { collegeId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  return { ...toAdminCollege(legacyCollege(c) as unknown as Lean), offerings: offerings.map((o) => toOffering(legacyOffering(o) as unknown as Lean)) };
}

async function assertCity(location: string | null | undefined) {
  if (location && !(await prisma.location.findFirst({ where: { id: location, kind: 'city' }, select: { id: true } }))) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'Choose a city', [{ field: 'location', message: 'Choose a city from the locations list' }]);
  }
}

// The form's fields as columns: the city link is locationId; social links, contact, accreditations and the
// affiliated university are JSON.
const collegeColumns = (input: Partial<CollegeInput>) => {
  const { location, ...rest } = input;
  return { ...rest, ...(location !== undefined && { locationId: location }) } as Record<string, unknown>;
};

export async function createCollege(input: CollegeInput, req: Request) {
  await assertCity(input.location);
  try {
    // New colleges always start as drafts and are never sample records.
    const c = await prisma.college.create({ data: { ...collegeColumns(input), normalizedName: normalizeName(input.name), status: 'draft', isSample: false } as Prisma.CollegeUncheckedCreateInput });
    await refreshCollegeSummary(c.id);
    await audit(actorFrom(req), 'catalog.college_created', { type: 'college', id: c.id }, req, { slug: input.slug });
    return adminCollege(c.id);
  } catch (err) {
    if (isDuplicate(err)) throw collegeDuplicate(err);
    throw err;
  }
}

export async function updateCollege(id: string, patch: Partial<CollegeInput>, req: Request) {
  await assertCity(patch.location);
  const row = isObjectId(id) ? await prisma.college.findUnique({ where: { id }, include: COLLEGE_INCLUDE }) : null;
  if (!row) throw ApiError.notFound('College not found');
  const before = legacyCollege(row);
  // Removing the city of a published college is refused; imported basic listings never had one.
  if (before.status === 'published' && patch.location === null && before.location) throw new ApiError(422, 'VALIDATION_ERROR', 'A published college needs a city', [{ field: 'location', message: 'Choose a city' }]);
  const changed = Object.keys(patch).filter((k) => JSON.stringify((before as Record<string, unknown>)[k] ?? null) !== JSON.stringify((patch as Record<string, unknown>)[k] ?? null));
  const lock = changed.filter((k) => (IMPORTABLE_FIELDS as readonly string[]).includes(k));
  const set: Record<string, unknown> = collegeColumns(patch);
  if (patch.name) set.normalizedName = normalizeName(patch.name);
  if (lock.length) set.lockedFields = [...new Set([...before.lockedFields, ...lock])];
  try {
    await prisma.college.update({ where: { id }, data: set as Prisma.CollegeUncheckedUpdateInput });
  } catch (err) {
    if (isDuplicate(err)) throw collegeDuplicate(err);
    throw err;
  }
  if ('location' in patch) await refreshCollegeSummary(id);
  invalidateDirectoryCache();
  await audit(actorFrom(req), 'catalog.college_updated', { type: 'college', id }, req, {
    fields: changed,
    changes: Object.fromEntries(changed.map((k) => [k, { from: (before as Record<string, unknown>)[k] ?? null, to: (patch as Record<string, unknown>)[k] ?? null }])),
    lockedFromImport: lock,
  });
  return adminCollege(id);
}

// Publishing needs the essentials; the public only ever sees published colleges.
export async function setCollegeStatus(id: string, action: 'publish' | 'archive' | 'restore', req: Request) {
  const row = isObjectId(id) ? await prisma.college.findUnique({ where: { id } }) : null;
  if (!row) throw ApiError.notFound('College not found');
  const c = legacyCollege(row);
  if (action === 'publish') {
    // Basic directory listings (from an authorised source) need a state; colleges entered by hand need a city.
    const missing = [!c.location && !(c.listingLevel === 'basic' && c.state) && 'location', !c.type && 'type', !c.lastVerifiedAt && !c.source?.lastSyncedAt && 'lastVerifiedAt'].filter(Boolean) as string[];
    if (missing.length) {
      throw new ApiError(422, 'NOT_READY', 'Add the city, college type and the date the details were last verified before publishing', missing.map((field) => ({ field, message: 'Required before publishing' })));
    }
  }
  const status = { publish: 'published', archive: 'archived', restore: 'draft' }[action];
  await prisma.college.update({ where: { id }, data: { status } });
  await audit(actorFrom(req), `catalog.college_${action === 'restore' ? 'restored' : `${action}ed`}`, { type: 'college', id }, req, { from: c.status, to: status });
  return adminCollege(id);
}

// ---- Admin: offerings ----

export async function createOffering(collegeId: string, input: OfferingInput, req: Request) {
  if (!isObjectId(collegeId) || !(await prisma.college.findUnique({ where: { id: collegeId }, select: { id: true } }))) throw ApiError.notFound('College not found');
  if (!(await prisma.course.findUnique({ where: { id: input.course }, select: { id: true } }))) throw new ApiError(422, 'VALIDATION_ERROR', 'Unknown course', [{ field: 'course', message: 'Choose a course from the catalogue' }]);
  try {
    const { course, ...fields } = input;
    const o = await prisma.collegeCourse.create({ data: { ...fields, courseId: course, collegeId } as Prisma.CollegeCourseUncheckedCreateInput });
    await refreshCollegeSummary(collegeId);
    await audit(actorFrom(req), 'catalog.offering_created', { type: 'offering', id: o.id }, req, { college: collegeId, course: input.course });
    return toOffering(legacyOffering(o) as unknown as Lean);
  } catch (err) {
    if (isDuplicate(err)) throw new ApiError(409, 'CONFLICT', 'This college already offers this course with the same specialization');
    throw err;
  }
}

export async function updateOffering(id: string, patch: Record<string, unknown>, req: Request) {
  let o;
  try {
    if (!isObjectId(id) || !(await prisma.collegeCourse.findUnique({ where: { id }, select: { id: true } }))) throw ApiError.notFound('Course offering not found');
    const { course, ...fields } = patch as Record<string, unknown>;
    o = await prisma.collegeCourse.update({ where: { id }, data: { ...fields, ...(course !== undefined && { courseId: course }) } as Prisma.CollegeCourseUncheckedUpdateInput });
  } catch (err) {
    if (isDuplicate(err)) throw new ApiError(409, 'CONFLICT', 'This college already offers this course with the same specialization');
    throw err;
  }
  if (!o) throw ApiError.notFound('Course offering not found');
  // The duration changes how often per-year/per-semester fees are charged; drafts follow it, published versions stay as published.
  if ('durationMonths' in patch) await recalcDraftFees(id, o.durationMonths);
  await refreshCollegeSummary(o.collegeId);
  await audit(actorFrom(req), 'catalog.offering_updated', { type: 'offering', id }, req, { fields: Object.keys(patch) });
  return toOffering(legacyOffering(o) as unknown as Lean);
}

// Hook set by fee.service (avoids a circular import).
let recalcDraftFees: (offeringId: string, durationMonths: number) => Promise<void> = async () => {};
export const setDraftFeeRecalculator = (fn: typeof recalcDraftFees) => (recalcDraftFees = fn);

export async function deleteOffering(id: string, req: Request) {
  if (await prisma.collegeFee.findFirst({ where: { collegeCourseId: id, status: { not: 'draft' } }, select: { id: true } })) throw new ApiError(409, 'IN_USE', 'This offering has fee history. Mark it inactive instead.');
  const o = isObjectId(id) ? await prisma.collegeCourse.findUnique({ where: { id } }) : null;
  if (!o) throw ApiError.notFound('Course offering not found');
  // Draft fees go with the offering, in one transaction.
  await prisma.$transaction([prisma.collegeFee.deleteMany({ where: { collegeCourseId: id, status: 'draft' } }), prisma.collegeCourse.delete({ where: { id } })]);
  await refreshCollegeSummary(o.collegeId);
  await audit(actorFrom(req), 'catalog.offering_deleted', { type: 'offering', id }, req, { college: o.collegeId });
  return { deleted: true };
}

// ---- Dashboard counts and sample removal ----

export async function catalogCounts() {
  const [published, draft, archived, sample, offerings, draftFees, publishedFees] = await Promise.all([
    prisma.college.count({ where: { status: 'published' } }),
    prisma.college.count({ where: { status: 'draft' } }),
    prisma.college.count({ where: { status: 'archived' } }),
    prisma.college.count({ where: { isSample: true } }),
    prisma.collegeCourse.count({ where: { status: 'active' } }),
    prisma.collegeFee.count({ where: { status: 'draft' } }),
    prisma.collegeFee.count({ where: { status: 'published' } }),
  ]);
  return { colleges: { published, draft, archived, sample }, offerings, fees: { draft: draftFees, published: publishedFees } };
}

// Deletes every sample college with its offerings, fees, shortlist entries and saved comparisons. Nothing else.
export async function removeSampleColleges() {
  return prisma.$transaction(async (tx) => {
    const ids = (await tx.college.findMany({ where: { isSample: true }, select: { id: true } })).map((c) => c.id);
    const scholarshipIds = (await tx.scholarship.findMany({ where: { OR: [{ isSample: true }, { collegeId: { in: ids } }] }, select: { id: true } })).map((s) => s.id);
    const scholarshipApplications = (await tx.scholarshipApplication.deleteMany({ where: { scholarshipId: { in: scholarshipIds } } })).count;
    const scholarships = (await tx.scholarship.deleteMany({ where: { id: { in: scholarshipIds } } })).count;
    if (!ids.length) return { colleges: 0, offerings: 0, fees: 0, shortlists: 0, comparisons: 0, scholarships, scholarshipApplications };
    const fees = await tx.collegeFee.deleteMany({ where: { collegeId: { in: ids } } });
    const offerings = await tx.collegeCourse.deleteMany({ where: { collegeId: { in: ids } } });
    const shortlists = await tx.shortlist.deleteMany({ where: { collegeId: { in: ids } } });
    const comparisons = await tx.savedComparison.deleteMany({ where: { colleges: { some: { collegeId: { in: ids } } } } });
    // Enquiries keep their other preferences; a removed sample college simply disappears from them (as before).
    await tx.enquiryCollege.deleteMany({ where: { collegeId: { in: ids } } });
    const colleges = await tx.college.deleteMany({ where: { id: { in: ids }, isSample: true } });
    return { colleges: colleges.count, offerings: offerings.count, fees: fees.count, shortlists: shortlists.count, comparisons: comparisons.count, scholarships, scholarshipApplications };
  }, { timeout: 60_000 });
}
