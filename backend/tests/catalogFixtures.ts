import { prisma } from '../src/config/database.js';
import { normalizeName } from '../src/models/College.js';
import { refreshCollegeSummary } from '../src/services/catalog.service.js';
import { calculateFee, storedTotals, type FeeComponent } from '../src/services/feeCalculator.js';

export const rupees = (r: number) => r * 100;

// Records come back with `_id` (the same value as `id`), as the tests have always read them.
const withId = <T extends { id: string }>(r: T) => ({ ...r, _id: r.id });

async function location(name: string, slug: string, kind: string, parents: Array<{ id: string }> = []) {
  return withId(await prisma.location.create({ data: { name, slug, kind, parents: { create: parents.map((p, position) => ({ parentId: p.id, position })) } } }));
}

// A small location tree: North India > Delhi NCR > Noida (also in Uttar Pradesh); South India > Tamil Nadu > Chennai.
export async function seedPlaces() {
  const north = await location('North India', 'north-india', 'region');
  const ncr = await location('Delhi NCR', 'delhi-ncr', 'region', [north]);
  const up = await location('Uttar Pradesh', 'uttar-pradesh', 'state', [north]);
  const noida = await location('Noida', 'noida', 'city', [up, ncr]);
  const south = await location('South India', 'south-india', 'region');
  const tn = await location('Tamil Nadu', 'tamil-nadu', 'state', [south]);
  const chennai = await location('Chennai', 'chennai', 'city', [tn]);
  const btech = withId(await prisma.course.create({ data: { name: 'B.Tech / B.E.', slug: 'btech-be', level: 'ug', category: 'Engineering', typicalDurationMonths: 48 } }));
  const mba = withId(await prisma.course.create({ data: { name: 'MBA / PGDM', slug: 'mba-pgdm', level: 'pg', category: 'Management', typicalDurationMonths: 24 } }));
  return { north, ncr, up, noida, south, tn, chennai, btech, mba };
}

// A college with one offering and (optionally) a published fee, written straight to the database.
export async function makeCollege(o: {
  slug: string;
  name?: string;
  status?: 'draft' | 'published' | 'archived';
  location: unknown;
  course: unknown;
  months?: number;
  minPercentage?: number | null;
  tuitionPerYear?: number | null;
  // Explicit fee components (instead of tuitionPerYear).
  components?: FeeComponent[];
  type?: string;
  featured?: boolean;
  isSample?: boolean;
}) {
  const name = o.name ?? o.slug;
  const college = withId(
    await prisma.college.create({
      data: { name, normalizedName: normalizeName(name), slug: o.slug, type: o.type ?? 'private', status: o.status ?? 'published', locationId: o.location ? String(o.location) : null, featured: o.featured ?? false, isSample: o.isSample ?? false, lastVerifiedAt: new Date() },
    }),
  );
  const offering = withId(await prisma.collegeCourse.create({ data: { collegeId: college.id, courseId: String(o.course), durationMonths: o.months ?? 48, minPercentage: o.minPercentage ?? null } }));
  if (o.tuitionPerYear != null || o.components) {
    const components: FeeComponent[] = o.components ?? [{ key: 'tuition', amountMinor: rupees(o.tuitionPerYear!), frequency: 'per_year' }];
    const b = calculateFee({ components, durationMonths: offering.durationMonths });
    await prisma.collegeFee.create({
      data: { collegeCourseId: offering.id, collegeId: college.id, courseId: String(o.course), academicYear: '2026-27', components, status: 'published', version: 1, durationMonths: offering.durationMonths, ...storedTotals(b), sourceRef: 'https://example.edu/fees.pdf', lastVerifiedAt: new Date() },
    });
  }
  await refreshCollegeSummary(college.id);
  return { college, offering };
}
