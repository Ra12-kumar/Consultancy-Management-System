import { prisma, type Prisma } from '../config/database.js';
import { COLLEGE_INCLUDE, legacyCollege } from './legacy.js';
import { courseMap, toCollegeCard } from './collegeSearch.service.js';
import { checkEligibility, type Eligibility } from './eligibility.service.js';
import { marksOf } from './student.service.js';

// College suggestions for a student, from what they told us: courses, places and budget from their latest
// enquiry, and the preferred course and location in their profile. Only published colleges; each suggestion
// says which preferences it matched. With nothing to go on, the featured colleges are shown instead.

const LIMIT = 6;
const DEADLINE_WINDOW_DAYS = 60;

// Case-insensitive "contains", like the former regular expression.
const byName = (text: string) => ({ contains: text.trim(), mode: 'insensitive' as const });

export async function recommendationsFor(userId: string) {
  const [profileRow, enquiry, shortlisted] = await Promise.all([
    prisma.studentProfile.findUnique({ where: { userId } }),
    prisma.enquiry.findFirst({ where: { studentId: userId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], include: { courses: { orderBy: { position: 'asc' } }, locations: { orderBy: { position: 'asc' } } } }),
    prisma.shortlist.findMany({ where: { studentId: userId }, select: { collegeId: true } }),
  ]);
  const profile = profileRow && { preferences: profileRow.preferences as { course?: string; location?: string }, academic: profileRow.academic as { highestQualification?: string | null; percentage?: number | null; entranceExams?: Array<{ name: string }> }, marks: profileRow.marks };
  const wantCourse = profile?.preferences?.course?.trim() ?? '';
  const wantPlace = profile?.preferences?.location?.trim() ?? '';

  const courseIds: string[] = (enquiry?.courses ?? []).map((c) => c.courseId);
  if (wantCourse.length >= 2) courseIds.push(...(await prisma.course.findMany({ where: { OR: [{ name: byName(wantCourse) }, { slug: byName(wantCourse) }] }, select: { id: true }, orderBy: { id: 'asc' }, take: 10 })).map((c) => c.id));
  const locationIds: string[] = (enquiry?.locations ?? []).map((l) => l.locationId);
  if (wantPlace.length >= 2) locationIds.push(...(await prisma.location.findMany({ where: { isActive: true, name: byName(wantPlace) }, select: { id: true }, orderBy: { id: 'asc' }, take: 10 })).map((l) => l.id));
  const budget = enquiry?.budgetMinor ?? null;

  const saved = shortlisted.map((s) => s.collegeId);
  const base: Prisma.CollegeWhereInput = { status: 'published', id: { notIn: saved } };
  const criteria: Array<[string, Prisma.CollegeWhereInput]> = [];
  if (courseIds.length) criteria.push(['course', { courseIds: { hasSome: courseIds } }]);
  if (locationIds.length) criteria.push(['location', { locationIds: { hasSome: locationIds } }]);
  if (budget) criteria.push(['budget', { feeMinTotalMinor: { not: null, lte: budget } }]);

  // Every preference first, then fewer (course before location before budget), then the featured colleges.
  const attempts: Array<[string[], Prisma.CollegeWhereInput]> = [];
  for (let n = criteria.length; n >= 1; n -= 1) attempts.push([criteria.slice(0, n).map(([k]) => k), { AND: criteria.slice(0, n).map(([, f]) => f) }]);
  attempts.push([['featured'], { featured: true }]);

  let basis: string[] = [];
  let found: ReturnType<typeof legacyCollege>[] = [];
  for (const [keys, filter] of attempts) {
    found = (
      await prisma.college.findMany({ where: { AND: [base, filter] }, orderBy: [{ featured: 'desc' }, { featuredRank: { sort: 'asc', nulls: 'first' } }, { name: 'asc' }, { id: 'asc' }], take: LIMIT, include: COLLEGE_INCLUDE })
    ).map(legacyCollege);
    if (found.length) {
      basis = keys;
      break;
    }
  }
  const courses = await courseMap(found.flatMap((c) => c.courseIds));

  // Admission deadlines coming up for shortlisted colleges.
  const now = new Date();
  const deadlines = await prisma.college.findMany({
    where: { id: { in: saved }, status: 'published', admissionDeadline: { gte: now, lte: new Date(now.getTime() + DEADLINE_WINDOW_DAYS * 86_400_000) } },
    select: { name: true, slug: true, admissionDeadline: true, academicSession: true, applicationUrl: true },
    orderBy: [{ admissionDeadline: 'asc' }, { id: 'asc' }],
    take: 10,
  });

  // Eligibility for the wanted course at each suggested college (best match among its active courses).
  const marks = marksOf(profile?.marks);
  const academics = {
    highestQualification: profile?.academic?.highestQualification ?? null,
    percentage: profile?.academic?.percentage ?? null,
    marks: { class10: marks.class10.percentage, class12: marks.class12.percentage, graduation: marks.graduation.percentage },
    entranceExams: ((profile?.academic?.entranceExams ?? []) as Array<{ name: string }>).map((e) => e.name),
  };
  const offerings = await prisma.collegeCourse.findMany({ where: { collegeId: { in: found.map((c) => c.id) }, status: 'active', ...(courseIds.length && { courseId: { in: courseIds } }) }, orderBy: { id: 'asc' } });
  const levels = await courseMap(offerings.map((o) => o.courseId));
  const ORDER: Record<Eligibility, number> = { eligible: 0, potentially_eligible: 1, not_eligible: 2 };
  const best = new Map<string, { result: Eligibility; course: string; reasons: string[] }>();
  for (const o of offerings) {
    const course = levels.get(o.courseId);
    const check = checkEligibility(academics, { level: course?.level ?? 'ug', minQualification: o.minQualification ?? null, minPercentage: o.minPercentage ?? null, entranceExams: o.entranceExams ?? [] });
    const prev = best.get(o.collegeId);
    if (!prev || ORDER[check.result] < ORDER[prev.result]) best.set(o.collegeId, { result: check.result, course: course?.name ?? 'Course', reasons: check.reasons });
  }

  return {
    basis,
    items: found.map((c) => ({ ...toCollegeCard(c as never, courses), eligibility: best.get(c.id) ?? null })),
    deadlines: deadlines.map((d) => ({ name: d.name, slug: d.slug, deadline: d.admissionDeadline, academicSession: d.academicSession ?? '' })),
  };
}
