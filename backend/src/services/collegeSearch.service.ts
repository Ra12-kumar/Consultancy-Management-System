import { Prisma, prisma } from '../config/database.js';
import { brochureUrl, pictureUrl } from './collegeMedia.service.js';
import { normalizeName } from '../models/College.js';
import { ApiError } from '../utils/ApiError.js';
import { COLLEGE_INCLUDE, legacyCollege, legacyFee, legacyOffering } from './legacy.js';
import { safeExternalUrl } from '../utils/safeUrl.js';
import type { CompareQuery, ListCollegesQuery } from '../validators/catalog.validators.js';
import { pageMeta } from './catalog.service.js';
import { breakdownOf } from './fee.service.js';
import { cached } from './directory/cache.js';
import { collegesWithScholarships } from './scholarship.service.js';
import { galleryView, primaryImageUrl } from './collegeImages.service.js';

type Lean = Record<string, unknown> & { _id: string };
type CourseRef = { id: string; name: string; slug: string; level: string };

export async function courseMap(ids: unknown[]) {
  const courses = await prisma.course.findMany({ where: { id: { in: [...new Set(ids.map(String))] } } });
  return new Map<string, CourseRef>(courses.map((c) => [c.id, { id: c.id, name: c.name, slug: c.slug, level: c.level }]));
}

// What a directory card shows. Only public fields; sample records and basic listings are always flagged.
export function toCollegeCard(c: Lean, courses: Map<string, CourseRef>, extra: { fee?: CardFee; stale?: boolean } = {}) {
  const fee = c.feeSummary as { minTotalMinor: number | null; maxTotalMinor: number | null; minAnnualMinor?: number | null; maxAnnualMinor?: number | null } | undefined;
  const source = c.source as { name?: string; lastSyncedAt?: Date | null; importer?: string } | undefined;
  return {
    id: String(c._id),
    name: c.name as string,
    slug: c.slug as string,
    type: c.type as string,
    ownership: (c.ownership as string | null) ?? null,
    category: (c.category as string | null) ?? null,
    subtype: (c.subtype as string) ?? '',
    aisheCode: (c.aisheCode as string | null) ?? null,
    city: c.city as string,
    district: (c.district as string) ?? '',
    state: c.state as string,
    // An uploaded logo (our own public image route) wins over an external https address.
    logoUrl: pictureUrl(c.logoFile) ?? safeExternalUrl(c.logoUrl, { httpsOnly: true }),
    // A photo of this college, added by an admin (never a stock or another college's image).
    coverUrl: safeExternalUrl(c.coverUrl, { httpsOnly: true }),
    // The primary gallery photo uploaded by an admin, else the cover photo.
    imageUrl: primaryImageUrl(c) ?? safeExternalUrl(c.coverUrl, { httpsOnly: true }),
    featuredRank: (c.featuredRank as number | null) ?? null,
    academicSession: (c.academicSession as string) ?? '',
    admissionDeadline: (c.admissionDeadline as Date | null) ?? null,
    applicationUrl: safeExternalUrl(c.applicationUrl),
    website: safeExternalUrl(c.website),
    featured: Boolean(c.featured),
    isSample: Boolean(c.isSample),
    listingLevel: ((c.listingLevel as string) ?? 'detailed') as 'basic' | 'detailed',
    lastVerifiedAt: (c.lastVerifiedAt as Date | null) ?? null,
    source: source?.name ? { name: source.name, lastSyncedAt: source.lastSyncedAt ?? null } : null,
    stale: Boolean(extra.stale),
    accreditations: ((c.accreditations as Array<{ body: string; grade: string }>) ?? []).map((a) => ({ body: a.body, grade: a.grade })),
    approvals: (c.approvals as string[]) ?? [],
    courses: ((c.courseIds as unknown[]) ?? []).map((id) => courses.get(String(id))).filter((x): x is CourseRef => Boolean(x)),
    feeFromMinor: fee?.minTotalMinor ?? null,
    feeToMinor: fee?.maxTotalMinor ?? null,
    annualFeeFromMinor: fee?.minAnnualMinor ?? null,
    // The fee for the searched course and basis (or the college's lowest), never a guess.
    fee: extra.fee ?? null,
  };
}

type CardFee = { basis: 'annual' | 'total'; amountMinor: number | null; status: 'verified' | 'not_verified' | 'not_comparable'; academicYear: string | null; lastVerifiedAt: Date | null };

const empty = (page: number, limit: number) => ({ items: [], meta: { ...pageMeta(page, limit, 0), hasSamples: false } });

async function locationId(slugValue: string) {
  return (await prisma.location.findFirst({ where: { slug: slugValue, isActive: true }, select: { id: true } }))?.id ?? null;
}

// When each importer last completed a full snapshot (records not seen since then are stale).
const lastFullImports = () =>
  cached('last-full-imports', async () => {
    const rows = await prisma.collegeImportJob.groupBy({ by: ['importer'], where: { status: { in: ['completed', 'completed_with_errors'] }, fullSnapshot: true }, _max: { createdAt: true } });
    return new Map(rows.map((r) => [r.importer, r._max.createdAt!]));
  });
const STALE_VERIFICATION_MS = 365 * 86_400_000;
export async function isStale(c: Lean) {
  const src = c.source as { importer?: string; lastSeenAt?: Date | null } | undefined;
  const full = src?.importer ? (await lastFullImports()).get(src.importer) : undefined;
  if (full && src?.lastSeenAt && src.lastSeenAt < full) return true;
  const verified = c.lastVerifiedAt as Date | null;
  return c.listingLevel === 'detailed' && !c.isSample && Boolean(verified) && Date.now() - verified!.getTime() > STALE_VERIFICATION_MS;
}

// LIKE pattern for "contains" (the input's own % and _ are literal).
const contains = (v: string) => `%${v.replace(/[\\%_]/g, '\\$&')}%`;
// A regular expression literal for PostgreSQL (same metacharacters as JavaScript's).
const reLiteral = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id);

// Public directory: published colleges only, every filter, the order and the page resolved by PostgreSQL.
export async function searchColleges(query: ListCollegesQuery) {
  const { q, course, location, state, district, type, ownership, category, approval, scholarship, hostel, intake, feeBasis, minBudget, maxBudget, maxHostel, maxOverall, includeUnverified, percentage, sort, page, limit } = query;
  const where: Prisma.Sql[] = [Prisma.sql`c.status = 'published'`];
  let courseId: string | null = null;

  if (course) {
    const c = await prisma.course.findFirst({ where: { slug: course, isActive: true }, select: { id: true } });
    if (!c) return empty(page, limit);
    courseId = c.id;
    where.push(Prisma.sql`c."courseIds" @> ARRAY[${courseId}]::text[]`);
  }
  // locationIds holds the district/city and every ancestor, so a region or state finds everything under it.
  const placeIds: string[] = [];
  for (const s of [location, state, district]) {
    if (!s) continue;
    const id = await locationId(s);
    if (!id) return empty(page, limit);
    placeIds.push(id);
  }
  if (placeIds.length) where.push(Prisma.sql`c."locationIds" @> ${placeIds}::text[]`);
  if (type) where.push(Prisma.sql`c.type = ${type}`);
  if (query.featured === 'yes') where.push(Prisma.sql`c.featured`);
  if (ownership) where.push(Prisma.sql`c.ownership = ${ownership}`);
  if (category) where.push(Prisma.sql`c.category = ${category}`);
  if (approval) {
    // Starts with the approval body as a whole word, ignoring case (e.g. "AICTE" in approvals or accreditations).
    const rx = `^${reLiteral(approval)}\\y`;
    where.push(Prisma.sql`(EXISTS (SELECT 1 FROM unnest(c.approvals) a WHERE a ~* ${rx}) OR EXISTS (SELECT 1 FROM jsonb_array_elements(c.accreditations) x WHERE x->>'body' ~* ${rx}))`);
  }
  if (q) {
    // "btech" should find "B.Tech / B.E.": also compare letters and digits only.
    const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
    const wanted = squash(q);
    const lower = q.toLowerCase();
    const courses = (await prisma.course.findMany({ where: { isActive: true }, select: { id: true, name: true, slug: true } })).filter((c) => c.name.toLowerCase().includes(lower) || (wanted.length >= 2 && (squash(c.name).includes(wanted) || squash(c.slug).includes(wanted))));
    const like = contains(q);
    where.push(Prisma.sql`(strpos(c."normalizedName", ${normalizeName(q)}) > 0
      OR EXISTS (SELECT 1 FROM unnest(c.aliases) a WHERE a ILIKE ${like})
      OR c."aisheCode" = ${q.trim().toUpperCase()}
      OR c.city ILIKE ${like} OR c.district ILIKE ${like} OR c.state ILIKE ${like}
      ${courses.length ? Prisma.sql`OR c."courseIds" && ${ids(courses)}::text[]` : Prisma.empty})`);
  }
  if (percentage != null) {
    where.push(Prisma.sql`EXISTS (SELECT 1 FROM college_courses o WHERE o."collegeId" = c.id AND o.status = 'active'
      ${courseId ? Prisma.sql`AND o."courseId" = ${courseId}` : Prisma.empty} AND (o."minPercentage" IS NULL OR o."minPercentage" <= ${percentage}))`);
  }

  // ---- Fees: strict by default ----
  const basis = feeBasis === 'annual' ? Prisma.raw('"annualOfficialMinor"') : Prisma.raw('"officialTotalMinor"');
  // Published fees in scope (for the course and intake searched), alias f.
  const feeScope = Prisma.sql`f.status = 'published' ${courseId ? Prisma.sql`AND f."courseId" = ${courseId}` : Prisma.empty} ${intake ? Prisma.sql`AND lower(f.intake) = lower(${intake})` : Prisma.empty}`;
  if (minBudget != null || maxBudget != null || maxHostel != null || maxOverall != null) {
    const fits = Prisma.sql`EXISTS (SELECT 1 FROM college_fees f WHERE f."collegeId" = c.id AND ${feeScope} AND f.${basis} IS NOT NULL
      ${minBudget != null ? Prisma.sql`AND f.${basis} >= ${minBudget}` : Prisma.empty}
      ${maxBudget != null ? Prisma.sql`AND f.${basis} <= ${maxBudget}` : Prisma.empty}
      ${maxHostel != null ? Prisma.sql`AND f."hostelAnnualMinor" IS NOT NULL AND f."hostelAnnualMinor" <= ${maxHostel}` : Prisma.empty}
      ${maxOverall != null ? Prisma.sql`AND f."overallEstimateMinor" IS NOT NULL AND f."overallEstimateMinor" <= ${maxOverall}` : Prisma.empty})`;
    // Also list colleges with no verified fee on this basis (never colleges whose verified fee is outside the budget).
    where.push(includeUnverified === 'yes' ? Prisma.sql`(${fits} OR NOT EXISTS (SELECT 1 FROM college_fees f WHERE f."collegeId" = c.id AND ${feeScope} AND f.${basis} IS NOT NULL))` : fits);
  }
  if (hostel === 'yes') where.push(Prisma.sql`(c."hostelAvailable" IS TRUE OR EXISTS (SELECT 1 FROM college_fees f WHERE f."collegeId" = c.id AND ${feeScope} AND f."hostelAnnualMinor" IS NOT NULL))`);
  if (scholarship === 'yes') {
    const withScholarship = await collegesWithScholarships();
    where.push(withScholarship.length ? Prisma.sql`c.id = ANY(${withScholarship}::text[])` : Prisma.sql`FALSE`);
  }

  // MongoDB's order: names compared byte by byte (COLLATE "C"); empty values first when ascending, last when descending.
  const name = Prisma.sql`c.name COLLATE "C"`;
  const minField = Prisma.raw(feeBasis === 'annual' ? 'c."feeMinAnnualMinor"' : 'c."feeMinTotalMinor"');
  const maxField = Prisma.raw(feeBasis === 'annual' ? 'c."feeMaxAnnualMinor"' : 'c."feeMaxTotalMinor"');
  const noFee = Prisma.sql`(${minField} IS NULL)`;
  const order = {
    featured: Prisma.sql`c."listingLevel" COLLATE "C" ASC, c.featured DESC, COALESCE(c."featuredRank", 1000000) ASC, ${name} ASC`,
    name: Prisma.sql`${name} ASC`,
    fee_low: Prisma.sql`${noFee} ASC, ${minField} ASC NULLS FIRST, ${name} ASC`,
    fee_high: Prisma.sql`${noFee} ASC, ${maxField} DESC NULLS LAST, ${name} ASC`,
    recently_verified: Prisma.sql`c."lastVerifiedAt" DESC NULLS LAST, ${name} ASC`,
    recently_updated: Prisma.sql`c."updatedAt" DESC, ${name} ASC`,
  }[sort];

  const filter = Prisma.join(where, ' AND ');
  const [pageIds, countRows] = await Promise.all([
    prisma.$queryRaw<Array<{ id: string }>>`SELECT c.id FROM colleges c WHERE ${filter} ORDER BY ${order}, c.id ASC OFFSET ${(page - 1) * limit} LIMIT ${limit}`,
    prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM colleges c WHERE ${filter}`,
  ]);
  const total = countRows[0]?.n ?? 0;
  const rows = await prisma.college.findMany({ where: { id: { in: ids(pageIds) } }, include: COLLEGE_INCLUDE });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const items = ids(pageIds).map((id) => legacyCollege(byId.get(id)!)) as unknown as Lean[];
  // One query for the fees of the whole page (no per-card queries).
  const basisKey = feeBasis === 'annual' ? 'annualOfficialMinor' : 'officialTotalMinor';
  const fees = items.length
    ? await prisma.collegeFee.findMany({
        where: { collegeId: { in: items.map((c) => c._id) }, status: 'published', ...(courseId && { courseId }), ...(intake && { intake: { equals: intake, mode: 'insensitive' } }) },
        select: { collegeId: true, academicYear: true, lastVerifiedAt: true, officialTotalMinor: true, annualOfficialMinor: true },
        orderBy: [{ academicYear: 'desc' }, { id: 'asc' }],
      })
    : [];
  const amount = (f: (typeof fees)[number]) => f[basisKey] ?? null;
  const cardFee = (c: Lean): CardFee => {
    const own = fees.filter((f) => f.collegeId === c._id);
    const comparable = own.filter((f) => amount(f) != null);
    if (!comparable.length) return { basis: feeBasis, amountMinor: null, status: own.length ? 'not_comparable' : 'not_verified', academicYear: null, lastVerifiedAt: null };
    const best = comparable.reduce((x, y) => (amount(x)! <= amount(y)! ? x : y));
    return { basis: feeBasis, amountMinor: amount(best), status: 'verified', academicYear: best.academicYear, lastVerifiedAt: best.lastVerifiedAt ?? null };
  };
  const courses = await courseMap(items.flatMap((c) => (c.courseIds as unknown[]) ?? []));
  const hasSamples = Boolean(await prisma.college.findFirst({ where: { status: 'published', isSample: true }, select: { id: true } }));
  const cards = [];
  for (const c of items) cards.push(toCollegeCard(c, courses, { fee: cardFee(c), stale: await isStale(c) }));
  return { items: cards, meta: { ...pageMeta(page, limit, total), hasSamples, feeBasis, coverage: await directoryCoverage() } };
}

// What the directory actually contains, so it never claims to list "every college in India".
export const directoryCoverage = () =>
  cached('coverage', async () => {
    const published = { status: 'published' };
    const [total, byCategory, bySource, states, withVerifiedFees, lastImport] = await Promise.all([
      prisma.college.count({ where: published }),
      prisma.college.groupBy({ by: ['category'], where: published, _count: { _all: true } }),
      prisma.college.groupBy({ by: ['sourceName'], where: { ...published, sourceImporter: { not: '' } }, _count: { _all: true }, _max: { sourceLastSyncedAt: true } }),
      prisma.college.findMany({ where: { ...published, state: { not: '' } }, distinct: ['state'], select: { state: true } }),
      prisma.college.count({ where: { ...published, fees: { some: { status: 'published' } } } }),
      prisma.collegeImportJob.findMany({ where: { status: { in: ['completed', 'completed_with_errors'] } }, orderBy: [{ finishedAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }], select: { importer: true, finishedAt: true, sourceDataDate: true }, take: 10 }),
    ]);
    const importedAll = ['aishe-colleges', 'aishe-universities', 'aishe-standalone'].every((i) => lastImport.some((j) => j.importer === i));
    return {
      total,
      byCategory: Object.fromEntries(byCategory.map((c) => [c.category ?? 'unspecified', c._count._all])),
      sources: bySource.map((s) => ({ name: s.sourceName, records: s._count._all, lastSyncedAt: s._max.sourceLastSyncedAt })),
      statesCovered: states.length,
      statesTotal: 36,
      withVerifiedFees,
      lastImportAt: lastImport[0]?.finishedAt ?? null,
      // True until all three AISHE lists (colleges, universities, standalone) have been imported.
      partial: !importedAll,
    };
  });

// Filter options with counts (cached; cleared after imports and admin edits).
export const directoryFilters = () =>
  cached('filters', async () => {
    const [states, ownership, categories] = await Promise.all([
      prisma.$queryRaw<Array<{ state: string; n: number }>>`SELECT state, count(*)::int AS n FROM colleges WHERE status = 'published' AND state <> '' GROUP BY state ORDER BY state COLLATE "C"`,
      prisma.college.groupBy({ by: ['ownership'], where: { status: 'published', ownership: { not: null } }, _count: { _all: true } }),
      prisma.college.groupBy({ by: ['category'], where: { status: 'published', category: { not: null } }, _count: { _all: true } }),
    ]);
    const stateDocs = await prisma.location.findMany({ where: { kind: 'state', name: { in: states.map((s) => s.state) } }, select: { name: true, slug: true } });
    const slugOf = new Map(stateDocs.map((s) => [s.name, s.slug]));
    return {
      states: states.map((s) => ({ name: s.state, slug: slugOf.get(s.state) ?? null, count: s.n })).filter((s) => s.slug),
      ownership: Object.fromEntries(ownership.map((o) => [o.ownership, o._count._all])),
      categories: Object.fromEntries(categories.map((c) => [c.category, c._count._all])),
      approvals: ['AICTE', 'UGC', 'NAAC', 'NBA', 'NMC', 'PCI', 'BCI', 'INC', 'COA', 'NCTE'],
    };
  });

// Districts of one state with published institutions (for the dependent district filter).
export async function districtsOf(stateSlug: string) {
  return cached(`districts:${stateSlug}`, async () => {
    const st = await prisma.location.findFirst({ where: { slug: stateSlug, kind: 'state' }, select: { id: true } });
    if (!st) throw ApiError.notFound('State not found');
    const districts = await prisma.$queryRaw<Array<{ id: string; name: string; slug: string }>>`
      SELECT l.id, l.name, l.slug FROM locations l JOIN location_parents p ON p."locationId" = l.id
      WHERE l.kind = 'district' AND p."parentId" = ${st.id} ORDER BY l.name COLLATE "C", l.id`;
    const districtIds = districts.map((d) => d.id);
    const counts = new Map(
      districtIds.length
        ? (await prisma.$queryRaw<Array<{ id: string; n: number }>>`SELECT x AS id, count(*)::int AS n FROM colleges c, unnest(c."locationIds") x WHERE c.status = 'published' AND x = ANY(${districtIds}::text[]) GROUP BY x`).map((r) => [r.id, r.n])
        : [],
    );
    return districts.map((d) => ({ name: d.name, slug: d.slug, count: counts.get(d.id) ?? 0 })).filter((d) => d.count > 0);
  });
}

// The current published fees (one per academic year and intake), newest year first.
function toPublicFee(f: Lean) {
  return {
    id: String(f._id),
    academicYear: f.academicYear,
    intake: f.intake,
    version: f.version,
    paymentSchedule: f.paymentSchedule,
    notes: f.notes,
    effectiveFrom: f.effectiveFrom ?? null,
    lastVerifiedAt: f.lastVerifiedAt ?? null,
    sourceRef: f.sourceRef,
    publishedAt: f.publishedAt ?? null,
    // Annual figures are null when the fee has no recurring yearly or semester component (not comparable per year).
    annualOfficialMinor: (f.annualOfficialMinor as number | null) ?? null,
    hostelAnnualMinor: (f.hostelAnnualMinor as number | null) ?? null,
    breakdown: breakdownOf({
      components: f.components as never,
      durationMonths: f.durationMonths as number,
      consultancyServiceChargeMinor: (f.consultancyServiceChargeMinor as number) ?? 0,
      discount: (f.discount as never) ?? null,
    }),
  };
}

async function offeringsWithFees(collegeIds: string[], courseId?: string) {
  const offerings = (await prisma.collegeCourse.findMany({ where: { collegeId: { in: collegeIds }, status: 'active', ...(courseId && { courseId }) }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })).map(legacyOffering) as unknown as Lean[];
  const fees = (await prisma.collegeFee.findMany({ where: { collegeCourseId: { in: offerings.map((o) => o._id) }, status: 'published' }, orderBy: [{ academicYear: 'desc' }, { intake: 'asc' }, { id: 'asc' }] })).map(legacyFee) as unknown as Lean[];
  const courses = await courseMap(offerings.map((o) => o.course));
  return offerings.map((o) => ({
    id: String(o._id),
    college: String(o.college),
    course: courses.get(String(o.course)) ?? null,
    specialization: o.specialization as string,
    durationMonths: o.durationMonths as number,
    seats: (o.seats as number | null) ?? null,
    eligibilityText: o.eligibilityText as string,
    minPercentage: (o.minPercentage as number | null) ?? null,
    entranceExams: o.entranceExams as string[],
    applicationDeadline: (o.applicationDeadline as Date | null) ?? null,
    admissionProcess: o.admissionProcess as string,
    description: (o.description as string) ?? '',
    mode: (o.mode as string) ?? 'offline',
    minQualification: (o.minQualification as string | null) ?? null,
    imageUrl: pictureUrl(o.imageFile),
    brochureUrl: brochureUrl(o.brochureFile),
    fees: fees.filter((f) => String(f.collegeCourse) === String(o._id)).map(toPublicFee),
  }));
}

// A published college's public profile with its courses and current fees. Anything else is a 404.
export async function collegeDetail(slug: string) {
  const row = await prisma.college.findFirst({ where: { slug, status: 'published' }, include: COLLEGE_INCLUDE });
  if (!row) throw ApiError.notFound('College not found');
  const c = legacyCollege(row) as unknown as Lean;
  const offerings = await offeringsWithFees([c._id]);
  const courses = await courseMap((c.courseIds as unknown[]) ?? []);
  const source = c.source as { name?: string; url?: string; lastSyncedAt?: Date | null; lastSeenAt?: Date | null } | undefined;
  const affiliated = c.affiliatedUniversity as { name?: string; type?: string } | undefined;
  return {
    ...toCollegeCard(c, courses, { stale: await isStale(c) }),
    source: source?.name ? { name: source.name, url: source.url || null, lastSyncedAt: source.lastSyncedAt ?? null, lastSeenAt: source.lastSeenAt ?? null } : null,
    yearEstablished: (c.yearEstablished as number | null) ?? null,
    areaType: (c.areaType as string) ?? '',
    postalCode: (c.postalCode as string) ?? '',
    affiliatedUniversity: affiliated?.name ? { name: affiliated.name, type: affiliated.type ?? '' } : null,
    address: c.address,
    about: c.about,
    accreditations: c.accreditations,
    approvals: c.approvals,
    admissionProcess: c.admissionProcess,
    campusInfo: c.campusInfo,
    placementInfo: c.placementVerified ? c.placementInfo : '',
    contact: c.contact,
    verificationSource: c.verificationSource,
    gallery: galleryView(c),
    eligibility: (c.eligibility as string) ?? '',
    entranceExams: (c.entranceExams as string[]) ?? [],
    facilities: (c.facilities as string[]) ?? [],
    highlights: (c.highlights as string[]) ?? [],
    social: (c.social as Record<string, string> | undefined) ?? {},
    admissionInfo: (c.admissionInfo as string) ?? '',
    brochureUrl: brochureUrl(c.brochureFile),
    offerings,
  };
}

// Side-by-side data for 2-4 published colleges, optionally for one course.
export async function compareColleges({ colleges: slugs, course }: CompareQuery) {
  let courseRef: CourseRef | null = null;
  if (course) {
    const c = await prisma.course.findUnique({ where: { slug: course } });
    if (!c) throw ApiError.notFound('Course not found');
    courseRef = { id: c.id, name: c.name, slug: c.slug, level: c.level };
  }
  const found = (await prisma.college.findMany({ where: { slug: { in: slugs }, status: 'published' }, include: COLLEGE_INCLUDE })).map(legacyCollege) as unknown as Lean[];
  if (found.length < 2) throw ApiError.notFound('Choose at least two published colleges to compare');
  const ordered = slugs.map((s) => found.find((c) => c.slug === s)).filter((c): c is Lean => Boolean(c));
  const offerings = await offeringsWithFees(ordered.map((c) => c._id), courseRef?.id);
  const courses = await courseMap(ordered.flatMap((c) => (c.courseIds as unknown[]) ?? []));
  const stale = await Promise.all(ordered.map(isStale));
  return {
    course: courseRef,
    missing: slugs.filter((s) => !ordered.some((c) => c.slug === s)),
    colleges: ordered.map((c, i) => {
      const card = toCollegeCard(c, courses, { stale: stale[i] });
      const own = offerings.filter((o) => o.college === card.id);
      return { ...card, approvals: c.approvals as string[], offerings: courseRef ? own : [], offering: courseRef ? (own[0] ?? null) : null };
    }),
  };
}
