import { prisma, type Prisma } from '../config/database.js';
import { pageMeta } from './catalog.service.js';
import { legacyOffering } from './legacy.js';
import { brochureUrl, pictureUrl } from './collegeMedia.service.js';

// Public course browser: active course offerings of published colleges only, filtered by degree level, place,
// fee, qualification and mode. Inactive offerings and unpublished colleges never appear.

// Qualification order for "can I apply with what I have". Diploma counts like Class 12 (lateral entry varies by
// college, so it is never shown as more than that). "other" is not ranked.
const RANK: Record<string, number> = { class_10: 1, class_12: 2, diploma: 2, undergraduate: 3, postgraduate: 4 };

export type OfferingQuery = {
  q?: string;
  level?: string;
  course?: string;
  state?: string;
  city?: string;
  maxFee?: number; // rupees per year (or in total when a course has no yearly fee)
  qualification?: string;
  mode?: string;
  sort: 'deadline' | 'fee' | 'name';
  page: number;
  limit: number;
};

type Lean = Record<string, unknown> & { _id: string };

export async function browseOfferings(q: OfferingQuery) {
  const courses = await prisma.course.findMany({ where: { isActive: true, ...(q.level && { level: q.level }), ...(q.course && { slug: q.course }) }, select: { id: true, name: true, slug: true, level: true, category: true }, orderBy: { id: 'asc' } });
  if (!courses.length) return { items: [], meta: pageMeta(q.page, q.limit, 0) };
  const courseById = new Map(courses.map((c) => [c.id, c]));

  // State and city match whole names, ignoring case (like the former anchored regular expressions).
  const collegeWhere: Prisma.CollegeWhereInput = { status: 'published', ...(q.state && { state: { equals: q.state, mode: 'insensitive' } }), ...(q.city && { city: { equals: q.city, mode: 'insensitive' } }) };
  const colleges = await prisma.college.findMany({ where: collegeWhere, select: { id: true, name: true, slug: true, city: true, state: true, logoUrl: true, isSample: true }, orderBy: { id: 'asc' } });
  const collegeById = new Map(colleges.map((c) => [c.id, c]));
  if (!colleges.length) return { items: [], meta: pageMeta(q.page, q.limit, 0) };

  let offerings = (
    await prisma.collegeCourse.findMany({ where: { status: 'active', collegeId: { in: colleges.map((c) => c.id) }, courseId: { in: courses.map((c) => c.id) }, ...(q.mode && { mode: q.mode }) }, orderBy: { id: 'asc' }, take: 5000 })
  ).map(legacyOffering) as unknown as Lean[];

  // Qualification: offerings that state no minimum are kept (eligibility is then for the counsellor to confirm).
  const mine = q.qualification ? RANK[q.qualification] : undefined;
  if (mine !== undefined) offerings = offerings.filter((o) => !o.minQualification || (RANK[String(o.minQualification)] ?? 99) <= mine);

  // Name search over the course, specialization and college.
  if (q.q) {
    const words = q.q.toLowerCase().split(/\s+/).filter(Boolean);
    offerings = offerings.filter((o) => {
      const hay = `${courseById.get(String(o.course))?.name ?? ''} ${o.specialization ?? ''} ${collegeById.get(String(o.college))?.name ?? ''}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }

  // Latest published fee of each offering.
  const fees = await prisma.collegeFee.findMany({
    where: { collegeCourseId: { in: offerings.map((o) => o._id) }, status: 'published' },
    orderBy: [{ academicYear: 'desc' }, { id: 'asc' }],
    select: { collegeCourseId: true, academicYear: true, officialTotalMinor: true, annualOfficialMinor: true },
  });
  const feeBy = new Map<string, Lean>();
  for (const f of fees) if (!feeBy.has(f.collegeCourseId)) feeBy.set(f.collegeCourseId, f as unknown as Lean);
  const yearly = (o: Lean) => {
    const f = feeBy.get(String(o._id));
    return f ? ((f.annualOfficialMinor as number | null) ?? (f.officialTotalMinor as number)) : null;
  };
  if (q.maxFee !== undefined) offerings = offerings.filter((o) => {
    const fee = yearly(o);
    return fee !== null && fee <= q.maxFee! * 100;
  });

  const deadline = (o: Lean) => (o.applicationDeadline ? new Date(o.applicationDeadline as Date).getTime() : Infinity);
  const name = (o: Lean) => `${courseById.get(String(o.course))?.name ?? ''} ${collegeById.get(String(o.college))?.name ?? ''}`;
  offerings.sort((a, b) =>
    q.sort === 'fee' ? (yearly(a) ?? Infinity) - (yearly(b) ?? Infinity) : q.sort === 'deadline' ? deadline(a) - deadline(b) : name(a).localeCompare(name(b)),
  );

  const total = offerings.length;
  const page = offerings.slice((q.page - 1) * q.limit, q.page * q.limit);
  return {
    items: page.map((o) => {
      const course = courseById.get(String(o.course))!;
      const college = collegeById.get(String(o.college))!;
      const f = feeBy.get(String(o._id));
      return {
        id: String(o._id),
        course: { name: course.name as string, slug: course.slug as string, level: course.level as string, category: (course.category as string) ?? '' },
        college: { name: college.name as string, slug: college.slug as string, city: (college.city as string) ?? '', state: (college.state as string) ?? '', logoUrl: (college.logoUrl as string) || null, isSample: Boolean(college.isSample) },
        specialization: (o.specialization as string) ?? '',
        description: (o.description as string) ?? '',
        durationMonths: o.durationMonths as number,
        mode: (o.mode as string) ?? 'offline',
        seats: (o.seats as number | null) ?? null,
        minQualification: (o.minQualification as string | null) ?? null,
        minPercentage: (o.minPercentage as number | null) ?? null,
        entranceExams: (o.entranceExams as string[]) ?? [],
        eligibilityText: (o.eligibilityText as string) ?? '',
        applicationDeadline: (o.applicationDeadline as Date | null) ?? null,
        imageUrl: pictureUrl(o.imageFile),
        brochureUrl: brochureUrl(o.brochureFile),
        fee: f ? { academicYear: f.academicYear as string, yearlyMinor: (f.annualOfficialMinor as number | null) ?? null, totalMinor: f.officialTotalMinor as number } : null,
      };
    }),
    meta: pageMeta(q.page, q.limit, total),
  };
}
