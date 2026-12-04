import type { Request } from 'express';
import { env } from '../config/env.js';
import { isUniqueViolation, Prisma, prisma, runAtomically } from '../config/database.js';
import { FINISHED_STATUSES } from '../models/Enquiry.js';
import { FINISHED_SCHOLARSHIP_APPS } from '../models/Scholarship.js';
import { ApiError } from '../utils/ApiError.js';
import { isObjectId } from '../utils/ids.js';
import { actorFrom, audit } from './audit.service.js';
import { pageMeta } from './catalog.service.js';
import { frontendLink, nextReference, safeEmail } from './enquiryShared.js';
import { SCHOLARSHIP_INCLUDE, legacyScholarship, legacyScholarshipApplication } from './legacy.js';
import { checkEligibility, type Facts } from './scholarshipEligibility.js';

type Lean = Record<string, any> & { _id: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
const invalid = (field: string, message: string, code = 'VALIDATION_ERROR') => new ApiError(422, code, message, [{ field, message }]);
const isDuplicate = (err: unknown) => isUniqueViolation(err);
const S = (rows: Array<Parameters<typeof legacyScholarship>[0]>) => rows.map(legacyScholarship) as unknown as Lean[];
const A = (a: Parameters<typeof legacyScholarshipApplication>[0]) => legacyScholarshipApplication(a) as unknown as Lean;
const ACTIVE_APP = ['submitted', 'under_review', 'documents_pending', 'approved'];
export const STATUS_LABELS: Record<string, string> = { submitted: 'Submitted', under_review: 'Under review', documents_pending: 'Documents needed', approved: 'Approved', rejected: 'Not approved', withdrawn: 'Withdrawn' };

// ---- Views ----

const withLegacyId = <T extends { id: string }>(rows: T[]) => rows.map((x) => ({ ...x, _id: x.id }));

async function lookups(list: Lean[]) {
  const ids = (k: (s: Lean) => unknown[]) => [...new Set(list.flatMap(k).filter(Boolean).map(String))];
  const [courses, states, colleges] = await Promise.all([
    prisma.course.findMany({ where: { id: { in: ids((s) => s.eligibility?.courses ?? []) } }, select: { id: true, name: true, slug: true } }).then(withLegacyId),
    prisma.location.findMany({ where: { id: { in: ids((s) => s.eligibility?.states ?? []) } }, select: { id: true, name: true, slug: true } }).then(withLegacyId),
    prisma.college.findMany({ where: { id: { in: ids((s) => [s.college]) } }, select: { id: true, name: true, slug: true, status: true } }).then(withLegacyId),
  ]);
  const map = <T extends { _id: unknown }>(a: T[]) => new Map(a.map((x) => [String(x._id), x]));
  return { courses: map(courses), states: map(states), colleges: map(colleges) };
}
type Lookups = Awaited<ReturnType<typeof lookups>>;

const isOpen = (s: Lean, now = new Date()) => !s.applicationDeadline || s.applicationDeadline.getTime() >= now.getTime();

export function toPublicScholarship(s: Lean, l: Lookups) {
  const college = s.college ? l.colleges.get(String(s.college)) : null;
  const pick = (m: Map<string, { _id: unknown; name: string; slug: string }>, ids: unknown[]) => ids.map((id) => m.get(String(id))).filter(Boolean).map((x) => ({ id: String(x!._id), name: x!.name, slug: x!.slug }));
  return {
    id: String(s._id),
    name: s.name,
    slug: s.slug,
    providerType: s.providerType,
    providerName: s.providerName || college?.name || '',
    // A college link only while the college itself is public.
    college: college ? { name: college.name, slug: college.status === 'published' ? college.slug : null } : null,
    description: s.description,
    benefit: s.benefit,
    eligibility: {
      courses: pick(l.courses as never, s.eligibility.courses),
      minPercentage: s.eligibility.minPercentage ?? null,
      maxFamilyIncomeMinor: s.eligibility.maxFamilyIncomeMinor ?? null,
      states: pick(l.states as never, s.eligibility.states),
      categories: s.eligibility.categories,
      genders: s.eligibility.genders,
      notes: s.eligibility.notes,
    },
    documentsRequired: s.documentsRequired,
    academicYear: s.academicYear,
    applicationDeadline: s.applicationDeadline ?? null,
    open: isOpen(s),
    officialUrl: s.officialUrl || null,
    sourceRef: s.sourceRef,
    lastVerifiedAt: s.lastVerifiedAt ?? null,
    isSample: Boolean(s.isSample),
  };
}

const rulesOf = (s: Lean) => ({
  courses: (s.eligibility.courses ?? []).map(String),
  minPercentage: s.eligibility.minPercentage ?? null,
  maxFamilyIncomeMinor: s.eligibility.maxFamilyIncomeMinor ?? null,
  states: (s.eligibility.states ?? []).map(String),
  categories: s.eligibility.categories ?? [],
  genders: s.eligibility.genders ?? [],
});
const labelsOf = (l: Lookups) => Object.fromEntries([...l.courses.values(), ...l.states.values()].map((x) => [String(x._id), (x as { name: string }).name]));

// ---- Public ----

export async function listScholarships(q: { q?: string; provider?: string; college?: string; course?: string; state?: string; open?: 'yes'; page: number; limit: number }) {
  const where: Prisma.ScholarshipWhereInput[] = [{ status: 'published' }];
  if (q.q) where.push({ OR: [{ name: { contains: q.q, mode: 'insensitive' } }, { providerName: { contains: q.q, mode: 'insensitive' } }] });
  if (q.provider) where.push({ providerType: q.provider });
  const empty = { items: [], meta: pageMeta(q.page, q.limit, 0) };
  if (q.college) {
    const c = await prisma.college.findFirst({ where: { slug: q.college, status: 'published' }, select: { id: true } });
    if (!c) return empty;
    where.push({ collegeId: c.id });
  }
  if (q.course) {
    const c = await prisma.course.findUnique({ where: { slug: q.course }, select: { id: true } });
    if (!c) return empty;
    // Scholarships for that course or for any course.
    where.push({ OR: [{ eligibilityCourses: { some: { courseId: c.id } } }, { eligibilityCourses: { none: {} } }] });
  }
  if (q.state) {
    const st = await prisma.location.findUnique({ where: { slug: q.state }, select: { id: true } });
    if (!st) return empty;
    where.push({ OR: [{ eligibilityStates: { some: { locationId: st.id } } }, { eligibilityStates: { none: {} } }] });
  }
  if (q.open === 'yes') where.push({ OR: [{ applicationDeadline: null }, { applicationDeadline: { gte: new Date() } }] });
  // Scholarships with a deadline first (soonest first), then by name.
  const [rows, total] = await Promise.all([
    prisma.scholarship.findMany({ where: { AND: where }, orderBy: [{ applicationDeadline: { sort: 'asc', nulls: 'last' } }, { name: 'asc' }, { id: 'asc' }], skip: (q.page - 1) * q.limit, take: q.limit, include: SCHOLARSHIP_INCLUDE }),
    prisma.scholarship.count({ where: { AND: where } }),
  ]);
  const items = S(rows);
  const l = await lookups(items);
  return { items: items.map((s) => toPublicScholarship(s, l)), meta: pageMeta(q.page, q.limit, total) };
}

export async function scholarshipDetail(slug: string) {
  const row = await prisma.scholarship.findFirst({ where: { slug, status: 'published' }, include: SCHOLARSHIP_INCLUDE });
  if (!row) throw ApiError.notFound('Scholarship not found');
  const s = S([row])[0]!;
  return toPublicScholarship(s, await lookups([s]));
}

// College ids that have published college scholarships (for the directory's "has scholarships" filter).
export const collegesWithScholarships = async () =>
  (await prisma.scholarship.findMany({ where: { status: 'published', providerType: 'college', collegeId: { not: null } }, distinct: ['collegeId'], select: { collegeId: true } })).map((s) => s.collegeId!);

// ---- Student: preliminary eligibility ----

type Declared = { familyIncomeMinor?: number | null; category?: string | null; gender?: string | null; course?: string | null };

// The student's facts: marks and state from their profile, courses from the declared course or their open enquiries,
// and what they declare now (income, category, gender). Declared facts are not stored on the profile.
async function studentFacts(req: Request, declared: Declared): Promise<Facts & { stateName: string }> {
  const profile = await prisma.studentProfile.findUnique({ where: { userId: req.user!.id } });
  const stateName = profile?.state ?? '';
  const state = stateName ? await prisma.location.findFirst({ where: { kind: 'state', name: { equals: stateName, mode: 'insensitive' } }, select: { id: true } }) : null;
  let courses = declared.course ? [declared.course] : [];
  if (!courses.length) {
    const enquiries = await prisma.enquiry.findMany({ where: { studentId: req.user!.id, status: { notIn: FINISHED_STATUSES } }, orderBy: { id: 'asc' }, select: { courses: { orderBy: { position: 'asc' }, select: { courseId: true } } } });
    courses = [...new Set(enquiries.flatMap((e) => e.courses.map((c) => c.courseId)))];
  }
  const percentage = (profile?.academic as { percentage?: number | null } | undefined)?.percentage ?? null;
  return { courses, percentage, familyIncomeMinor: declared.familyIncomeMinor ?? null, state: state?.id ?? null, category: declared.category ?? null, gender: declared.gender ?? null, stateName };
}

export async function checkMyEligibility(req: Request, declared: Declared, slug?: string) {
  // MongoDB's ascending order: scholarships without a deadline first.
  const list = S(await prisma.scholarship.findMany({ where: { status: 'published', ...(slug && { slug }) }, orderBy: [{ applicationDeadline: { sort: 'asc', nulls: 'first' } }, { name: 'asc' }, { id: 'asc' }], take: 200, include: SCHOLARSHIP_INCLUDE }));
  if (slug && !list.length) throw ApiError.notFound('Scholarship not found');
  const facts = await studentFacts(req, declared);
  const l = await lookups(list);
  const labels = labelsOf(l);
  return {
    preliminary: true,
    facts: { percentage: facts.percentage, state: facts.stateName || null, courses: facts.courses.map((c) => l.courses.get(c)?.name ?? null).filter(Boolean) },
    results: list.map((s) => ({ scholarship: toPublicScholarship(s, l), ...checkEligibility(rulesOf(s), facts, { deadline: s.applicationDeadline, labels }) })),
  };
}

// ---- Student: applications ----

const toStudentApplication = (a: Lean) => ({
  reference: a.reference,
  scholarshipName: a.scholarshipName,
  scholarship: String(a.scholarship),
  status: a.status,
  statusLabel: STATUS_LABELS[a.status],
  preliminary: a.preliminary,
  declared: { familyIncomeMinor: a.declared?.familyIncomeMinor ?? null, category: a.declared?.category ?? null, gender: a.declared?.gender ?? null },
  statement: a.statement,
  decision: a.status === 'approved' || a.status === 'rejected' ? { awardMinor: a.decision?.awardMinor ?? null, note: a.decision?.note ?? '', at: a.decision?.at ?? null } : null,
  // Student-visible history: status and the note written for the student (never internal notes or who reviewed).
  history: (a.history ?? []).map((h: Lean) => ({ status: h.to, statusLabel: STATUS_LABELS[h.to], note: h.note, at: h.at })),
  createdAt: a.createdAt,
  updatedAt: a.updatedAt,
});

async function notifyAdmins(a: Lean) {
  const admins = await prisma.user.findMany({ where: { role: 'admin', status: 'active', permissions: { has: 'scholarships.manage' } }, select: { email: true } });
  for (const to of new Set([...admins.map((x) => x.email), ...env.ADMIN_NOTIFY_EMAILS])) {
    await safeEmail({ to, template: 'scholarship_new_admin', params: { reference: a.reference, name: a.studentSnapshot.name, scholarship: a.scholarshipName, link: frontendLink(`/admin/scholarship-applications/${String(a._id)}`) }, dedupeKey: `sch-new:${String(a._id)}:${to}` });
  }
}

export async function applyForScholarship(req: Request, input: Declared & { scholarship: string; enquiry?: string | null; statement: string }) {
  const row = await prisma.scholarship.findFirst({ where: { id: input.scholarship, status: 'published' }, include: SCHOLARSHIP_INCLUDE });
  if (!row) throw ApiError.notFound('Scholarship not found');
  const s = S([row])[0]!;
  if (!isOpen(s)) throw new ApiError(409, 'SCHOLARSHIP_CLOSED', 'Applications for this scholarship have closed');
  if (input.enquiry && !(await prisma.enquiry.findFirst({ where: { id: input.enquiry, studentId: req.user!.id }, select: { id: true } }))) throw invalid('enquiry', 'Choose one of your enquiries');
  if (await prisma.scholarshipApplication.findFirst({ where: { studentId: req.user!.id, scholarshipId: s._id, status: { in: ACTIVE_APP } }, select: { id: true } })) {
    throw new ApiError(409, 'ALREADY_APPLIED', 'You already have an application for this scholarship');
  }
  const facts = await studentFacts(req, input);
  const l = await lookups([s]);
  const prelim = checkEligibility(rulesOf(s), facts, { deadline: s.applicationDeadline, labels: labelsOf(l) });
  if (prelim.result === 'not_eligible') {
    throw new ApiError(422, 'NOT_ELIGIBLE', 'Based on the details given you do not meet this scholarship’s criteria. Talk to your counsellor if you think this is wrong.', prelim.reasons.filter((r) => r.ok === false).map((r) => ({ field: r.rule, message: r.message })));
  }
  const user = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true, email: true } });
  let a;
  try {
    a = await prisma.scholarshipApplication.create({
      data: {
        reference: await nextReference('SCH'),
        scholarshipId: s._id,
        scholarshipName: s.name,
        studentId: req.user!.id,
        enquiryId: input.enquiry ?? null,
        studentSnapshot: { name: user!.name, email: user!.email, percentage: facts.percentage, state: facts.stateName },
        declaredFamilyIncomeMinor: input.familyIncomeMinor ?? null,
        declaredCategory: input.category ?? null,
        declaredGender: input.gender ?? null,
        declaredCourseId: input.course ?? null,
        statement: input.statement,
        preliminary: prelim as unknown as Prisma.InputJsonValue,
        history: [{ from: null, to: 'submitted', by: req.user!.id, byName: user!.name, note: '', at: new Date().toISOString() }],
      },
    });
  } catch (err) {
    if (isDuplicate(err)) throw new ApiError(409, 'ALREADY_APPLIED', 'You already have an application for this scholarship');
    throw err;
  }
  const doc = A(a);
  await audit(actorFrom(req), 'scholarship.applied', { type: 'scholarship_application', id: a.id }, req, { scholarship: s._id });
  await safeEmail({ to: user!.email, template: 'scholarship_received', params: { reference: a.reference, name: user!.name, scholarship: s.name, link: frontendLink('/student/scholarships') }, dedupeKey: `sch-ack:${a.id}` });
  await notifyAdmins(doc);
  return toStudentApplication(doc);
}

export async function myScholarshipApplications(req: Request) {
  return (await prisma.scholarshipApplication.findMany({ where: { studentId: req.user!.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] })).map((a) => toStudentApplication(A(a)));
}

export async function withdrawScholarshipApplication(req: Request, reference: string) {
  const a = await prisma.scholarshipApplication.findFirst({ where: { reference, studentId: req.user!.id } });
  if (!a) throw ApiError.notFound('Application not found');
  if (FINISHED_SCHOLARSHIP_APPS.includes(a.status)) throw new ApiError(409, 'APPLICATION_FINISHED', 'This application is already decided or withdrawn');
  return toStudentApplication(await runAtomically((tx) => moveApplication(tx, a.id, a.status, 'withdrawn', { by: req.user!.id, byName: req.user!.name, note: 'Withdrawn by you' }, {})));
}

// ---- Admin: scholarships (scholarships.manage) ----

export async function adminScholarships(q: { q?: string; status?: string; page: number; limit: number }) {
  const where: Prisma.ScholarshipWhereInput = { ...(q.q && { name: { contains: q.q, mode: 'insensitive' } }), ...(q.status && { status: q.status }) };
  const [rows, total] = await Promise.all([prisma.scholarship.findMany({ where, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], skip: (q.page - 1) * q.limit, take: q.limit, include: SCHOLARSHIP_INCLUDE }), prisma.scholarship.count({ where })]);
  const items = S(rows);
  const counts = new Map((await prisma.scholarshipApplication.groupBy({ by: ['scholarshipId'], where: { scholarshipId: { in: items.map((i) => i._id) } }, _count: { _all: true } })).map((c) => [c.scholarshipId, c._count._all]));
  return { items: items.map((s) => ({ ...toAdmin(s), applications: counts.get(s._id) ?? 0 })), meta: pageMeta(q.page, q.limit, total) };
}

function toAdmin(s: Lean) {
  return {
    id: String(s._id),
    name: s.name,
    slug: s.slug,
    providerType: s.providerType,
    providerName: s.providerName,
    college: s.college ? String(s.college) : null,
    description: s.description,
    benefit: s.benefit,
    eligibility: { ...s.eligibility, courses: (s.eligibility.courses ?? []).map(String), states: (s.eligibility.states ?? []).map(String) },
    documentsRequired: s.documentsRequired,
    academicYear: s.academicYear,
    applicationDeadline: s.applicationDeadline ?? null,
    officialUrl: s.officialUrl,
    sourceRef: s.sourceRef,
    lastVerifiedAt: s.lastVerifiedAt ?? null,
    status: s.status,
    isSample: Boolean(s.isSample),
    updatedAt: s.updatedAt,
  };
}

export async function adminScholarship(id: string) {
  const row = isObjectId(id) ? await prisma.scholarship.findUnique({ where: { id }, include: SCHOLARSHIP_INCLUDE }) : null;
  if (!row) throw ApiError.notFound('Scholarship not found');
  return toAdmin(S([row])[0]!);
}

async function assertRefs(input: Record<string, any>) { // eslint-disable-line @typescript-eslint/no-explicit-any
  if (input.college && !(await prisma.college.findUnique({ where: { id: input.college }, select: { id: true } }))) throw invalid('college', 'Choose a college');
  const courses = input.eligibility?.courses ?? [];
  if (courses.length && (await prisma.course.count({ where: { id: { in: courses } } })) !== courses.length) throw invalid('eligibility.courses', 'Choose courses from the list');
  const states = input.eligibility?.states ?? [];
  if (states.length && (await prisma.location.count({ where: { id: { in: states }, kind: 'state' } })) !== states.length) throw invalid('eligibility.states', 'Choose states from the list');
}

// The form's nested fields as columns; eligible courses and states go to their own tables.
type ScholarshipForm = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
function scholarshipColumns(input: ScholarshipForm) {
  const { college, benefit, eligibility, ...rest } = input;
  return {
    ...rest,
    ...(college !== undefined && { collegeId: college }),
    ...(benefit !== undefined && { benefitType: benefit.type, benefitValue: benefit.value ?? null, benefitMaxMinor: benefit.maxMinor ?? null, benefitDescription: benefit.description ?? '' }),
    ...(eligibility !== undefined && {
      eligibilityMinPercentage: eligibility.minPercentage ?? null,
      eligibilityMaxFamilyIncomeMinor: eligibility.maxFamilyIncomeMinor ?? null,
      eligibilityCategories: eligibility.categories ?? [],
      eligibilityGenders: eligibility.genders ?? [],
      eligibilityNotes: eligibility.notes ?? '',
    }),
  } as Prisma.ScholarshipUncheckedCreateInput;
}
async function replaceEligibilityLists(tx: Prisma.TransactionClient, id: string, eligibility: ScholarshipForm | undefined) {
  if (!eligibility) return;
  await tx.scholarshipCourse.deleteMany({ where: { scholarshipId: id } });
  await tx.scholarshipState.deleteMany({ where: { scholarshipId: id } });
  await tx.scholarshipCourse.createMany({ data: [...new Set<string>(eligibility.courses ?? [])].map((courseId, position) => ({ scholarshipId: id, courseId, position })) });
  await tx.scholarshipState.createMany({ data: [...new Set<string>(eligibility.states ?? [])].map((locationId, position) => ({ scholarshipId: id, locationId, position })) });
}

export async function createScholarship(input: Record<string, unknown>, req: Request) {
  await assertRefs(input);
  try {
    const s = await runAtomically(async (tx) => {
      const created = await tx.scholarship.create({ data: { ...scholarshipColumns(input), status: 'draft', isSample: false } });
      await replaceEligibilityLists(tx, created.id, (input as ScholarshipForm).eligibility);
      return created;
    });
    await audit(actorFrom(req), 'scholarship.created', { type: 'scholarship', id: s.id }, req, { slug: input.slug });
    return adminScholarship(s.id);
  } catch (err) {
    if (isDuplicate(err)) throw new ApiError(409, 'SLUG_IN_USE', 'A scholarship with this slug already exists');
    throw err;
  }
}

export async function updateScholarship(id: string, patch: Record<string, unknown>, req: Request) {
  await assertRefs(patch);
  if (!isObjectId(id) || !(await prisma.scholarship.findUnique({ where: { id }, select: { id: true } }))) throw ApiError.notFound('Scholarship not found');
  // Nested objects are replaced as a whole only when sent.
  try {
    await runAtomically(async (tx) => {
      await tx.scholarship.update({ where: { id }, data: scholarshipColumns(patch) as Prisma.ScholarshipUncheckedUpdateInput });
      await replaceEligibilityLists(tx, id, (patch as ScholarshipForm).eligibility);
    });
  } catch (err) {
    if (isDuplicate(err)) throw new ApiError(409, 'SLUG_IN_USE', 'A scholarship with this slug already exists');
    throw err;
  }
  await audit(actorFrom(req), 'scholarship.updated', { type: 'scholarship', id }, req, { fields: Object.keys(patch) });
  return adminScholarship(id);
}

// Publishing needs a verification date; government schemes need their official page; college scholarships a college;
// percentage and fixed benefits a value.
export async function setScholarshipStatus(id: string, action: 'publish' | 'archive' | 'restore', req: Request) {
  const row = isObjectId(id) ? await prisma.scholarship.findUnique({ where: { id } }) : null;
  if (!row) throw ApiError.notFound('Scholarship not found');
  const s = S([row])[0]!;
  if (action === 'publish') {
    const missing: Array<{ field: string; message: string }> = [];
    if (!s.lastVerifiedAt) missing.push({ field: 'lastVerifiedAt', message: 'Add the date the details were verified' });
    if (s.providerType === 'government' && !s.officialUrl) missing.push({ field: 'officialUrl', message: 'Add the official scheme page' });
    if (s.providerType === 'college' && !s.college) missing.push({ field: 'college', message: 'Choose the college' });
    if (s.benefit.type !== 'other' && s.benefit.value == null) missing.push({ field: 'benefit.value', message: 'Add the benefit amount' });
    if (missing.length) throw new ApiError(422, 'NOT_READY', 'Complete the details before publishing', missing);
  }
  const status = { publish: 'published', archive: 'archived', restore: 'draft' }[action];
  await prisma.scholarship.update({ where: { id }, data: { status } });
  await audit(actorFrom(req), `scholarship.${action === 'restore' ? 'restored' : `${action}ed`}`, { type: 'scholarship', id }, req);
  return adminScholarship(id);
}

// ---- Admin: applications ----

function toAdminApplication(a: Lean) {
  return { ...toStudentApplication(a), id: String(a._id), student: { id: String(a.student), ...a.studentSnapshot }, enquiry: a.enquiry ? String(a.enquiry) : null, internalNote: a.internalNote, decisionBy: a.decision?.by ? String(a.decision.by) : null, fullHistory: a.history };
}

export async function adminScholarshipApplications(q: { status?: string; scholarship?: string; q?: string; page: number; limit: number }) {
  const parts: Prisma.Sql[] = [Prisma.sql`TRUE`];
  if (q.status) parts.push(Prisma.sql`a.status = ${q.status}`);
  if (q.scholarship) parts.push(Prisma.sql`a."scholarshipId" = ${q.scholarship}`);
  if (q.q) {
    const like = `%${q.q.replace(/[\\%_]/g, '\\$&')}%`;
    parts.push(Prisma.sql`(a.reference ILIKE ${like} OR a."studentSnapshot"->>'name' ILIKE ${like} OR a."studentSnapshot"->>'email' ILIKE ${like} OR a."scholarshipName" ILIKE ${like})`);
  }
  const where = Prisma.join(parts, ' AND ');
  const [pageIds, countRows] = await Promise.all([
    prisma.$queryRaw<Array<{ id: string }>>`SELECT a.id FROM scholarship_applications a WHERE ${where} ORDER BY a."createdAt" DESC, a.id DESC OFFSET ${(q.page - 1) * q.limit} LIMIT ${q.limit}`,
    prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM scholarship_applications a WHERE ${where}`,
  ]);
  const total = countRows[0]?.n ?? 0;
  const rows = new Map((await prisma.scholarshipApplication.findMany({ where: { id: { in: pageIds.map((r) => r.id) } } })).map((a) => [a.id, a]));
  return { items: pageIds.map((r) => toAdminApplication(A(rows.get(r.id)!))), meta: pageMeta(q.page, q.limit, total) };
}

export async function adminScholarshipApplication(id: string) {
  const a = isObjectId(id) ? await prisma.scholarshipApplication.findUnique({ where: { id } }) : null;
  if (!a) throw ApiError.notFound('Application not found');
  return toAdminApplication(A(a));
}

// Moves an application on, only if its status is still the one read, and appends the step to its history.
// Runs inside the caller's transaction, so the status, the history and the other changes are saved together.
async function moveApplication(tx: Prisma.TransactionClient, id: string, from: string, to: string, entry: { by: string; byName: string; note: string }, data: Record<string, unknown>) {
  const step = JSON.stringify([{ from, to, by: entry.by, byName: entry.byName, note: entry.note, at: new Date().toISOString() }]);
  const r = await tx.$executeRaw`UPDATE scholarship_applications SET history = history || ${step}::jsonb, status = ${to}, "updatedAt" = now() WHERE id = ${id} AND status = ${from}`;
  if (r !== 1) throw new ApiError(409, 'STATUS_CHANGED', 'This application was just updated. Reload and try again.');
  const updated = Object.keys(data).length ? await tx.scholarshipApplication.update({ where: { id }, data: data as Prisma.ScholarshipApplicationUncheckedUpdateInput }) : await tx.scholarshipApplication.findUnique({ where: { id } });
  return A(updated!);
}

async function transition(id: string, to: string, from: string[], req: Request, set: Record<string, unknown>, note: string): Promise<Lean> {
  const a = isObjectId(id) ? await prisma.scholarshipApplication.findUnique({ where: { id } }) : null;
  if (!a) throw ApiError.notFound('Application not found');
  if (!from.includes(a.status)) throw new ApiError(409, 'INVALID_TRANSITION', `This application is ${STATUS_LABELS[a.status]?.toLowerCase()} and cannot be moved to ${STATUS_LABELS[to]?.toLowerCase()}`);
  return runAtomically((tx) => moveApplication(tx, id, a.status, to, { by: req.user!.id, byName: req.user!.name, note }, set));
}

// Review steps (scholarships.manage): under review / documents needed, with a note for the student.
export async function reviewScholarshipApplication(id: string, input: { status: 'under_review' | 'documents_pending'; note: string; internalNote?: string }, req: Request) {
  const a = await transition(id, input.status, ['submitted', 'under_review', 'documents_pending'], req, input.internalNote !== undefined ? { internalNote: input.internalNote } : {}, input.note);
  await audit(actorFrom(req), 'scholarship.application_reviewed', { type: 'scholarship_application', id }, req, { to: input.status });
  await safeEmail({ to: a.studentSnapshot.email, template: 'scholarship_update', params: { reference: a.reference, name: a.studentSnapshot.name, scholarship: a.scholarshipName, status: STATUS_LABELS[input.status]!, note: input.note, link: frontendLink('/student/scholarships') }, dedupeKey: `sch-upd:${id}:${input.status}:${Date.now()}` });
  return toAdminApplication(a);
}

// The award decision (scholarships.approve). The preliminary check never approves anything by itself.
export async function decideScholarshipApplication(id: string, input: { decision: 'approved' | 'rejected'; note: string; awardMinor: number | null }, req: Request) {
  const a = await transition(id, input.decision, ['submitted', 'under_review', 'documents_pending'], req, { decisionAwardMinor: input.decision === 'approved' ? input.awardMinor : null, decisionNote: input.note, decisionById: req.user!.id, decisionAt: new Date() }, input.note);
  await audit(actorFrom(req), `scholarship.application_${input.decision}`, { type: 'scholarship_application', id }, req, { awardMinor: input.awardMinor });
  await safeEmail({ to: a.studentSnapshot.email, template: 'scholarship_decision', params: { reference: a.reference, name: a.studentSnapshot.name, scholarship: a.scholarshipName, decision: input.decision, note: input.note, link: frontendLink('/student/scholarships') }, dedupeKey: `sch-dec:${id}` });
  return toAdminApplication(a);
}

// ---- Dashboard ----

export async function scholarshipCounts(f: { from?: Date; to?: Date; scholarshipStatus?: string } = {}) {
  const range = f.from || f.to ? { createdAt: { ...(f.from && { gte: f.from }), ...(f.to && { lte: f.to }) } } : {};
  const count = (status: string | string[]) => (f.scholarshipStatus && ![status].flat().includes(f.scholarshipStatus) ? Promise.resolve(0) : prisma.scholarshipApplication.count({ where: { ...range, status: f.scholarshipStatus ?? (Array.isArray(status) ? { in: status } : status) } }));
  const [published, submitted, underReview, approved, rejected] = await Promise.all([
    prisma.scholarship.count({ where: { status: 'published' } }),
    count('submitted'),
    count(['under_review', 'documents_pending']),
    count('approved'),
    count('rejected'),
  ]);
  return { published, applications: { submitted, underReview, approved, rejected } };
}
