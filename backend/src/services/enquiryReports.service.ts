import { Prisma, prisma } from '../config/database.js';
import { FINISHED_STATUSES, type EnquiryStatus } from '../models/Enquiry.js';

// Enquiry reports for admins: totals and counsellor-, college- and course-wise tables over the same filters
// (date range, college, course, counsellor, status). "Converted" = admission confirmed with evidence.

export type ReportFilter = { from?: Date; to?: Date; college?: string; course?: string; counsellor?: string; status?: EnquiryStatus };
const CLOSED: EnquiryStatus[] = ['NOT_INTERESTED', 'REJECTED', 'WITHDRAWN', 'CLOSED'];

// The WHERE clause for enquiries (alias e) matching the filters.
export function reportWhere(f: ReportFilter) {
  const parts: Prisma.Sql[] = [Prisma.sql`TRUE`];
  if (f.from) parts.push(Prisma.sql`e."createdAt" >= ${f.from}`);
  if (f.to) parts.push(Prisma.sql`e."createdAt" <= ${f.to}`);
  if (f.college) parts.push(Prisma.sql`EXISTS (SELECT 1 FROM enquiry_colleges x WHERE x."enquiryId" = e.id AND x."collegeId" = ${f.college})`);
  if (f.course) parts.push(Prisma.sql`EXISTS (SELECT 1 FROM enquiry_courses x WHERE x."enquiryId" = e.id AND x."courseId" = ${f.course})`);
  if (f.counsellor) parts.push(f.counsellor === 'unassigned' ? Prisma.sql`e."assignedToId" IS NULL` : Prisma.sql`e."assignedToId" = ${f.counsellor}`);
  if (f.status) parts.push(Prisma.sql`e.status = ${f.status}`);
  return Prisma.join(parts, ' AND ');
}

// Counts for one group: total, new, pending (not yet finished), converted, closed.
const STATS = Prisma.sql`count(*)::int AS total,
  count(*) FILTER (WHERE e.status = 'NEW')::int AS fresh,
  count(*) FILTER (WHERE e.status <> ALL(${FINISHED_STATUSES}::text[]))::int AS pending,
  count(*) FILTER (WHERE e.status = 'ADMITTED')::int AS converted,
  count(*) FILTER (WHERE e.status = ANY(${CLOSED}::text[]))::int AS closed`;
type Stats = { total: number; fresh: number; pending: number; converted: number; closed: number };
type Row = Stats & { key: string | null };
const shape = (s: Partial<Stats> | undefined) => {
  const total = s?.total ?? 0;
  return { total, new: s?.fresh ?? 0, pending: s?.pending ?? 0, converted: s?.converted ?? 0, closed: s?.closed ?? 0, conversionRate: total ? Math.round(((s?.converted ?? 0) / total) * 1000) / 10 : 0 };
};

export async function enquiryReport(f: ReportFilter) {
  const where = reportWhere(f);
  const [totals, byCounsellor, byCollege, byCourse] = await Promise.all([
    prisma.$queryRaw<Stats[]>`SELECT ${STATS} FROM enquiries e WHERE ${where}`,
    prisma.$queryRaw<Row[]>`SELECT e."assignedToId" AS key, ${STATS} FROM enquiries e WHERE ${where} GROUP BY e."assignedToId" ORDER BY total DESC, key NULLS FIRST LIMIT 100`,
    prisma.$queryRaw<Row[]>`SELECT x."collegeId" AS key, ${STATS} FROM enquiries e JOIN enquiry_colleges x ON x."enquiryId" = e.id WHERE ${where} GROUP BY x."collegeId" ORDER BY total DESC, key LIMIT 50`,
    prisma.$queryRaw<Row[]>`SELECT x."courseId" AS key, ${STATS} FROM enquiries e JOIN enquiry_courses x ON x."enquiryId" = e.id WHERE ${where} GROUP BY x."courseId" ORDER BY total DESC, key LIMIT 50`,
  ]);
  const ids = (rows: Row[]) => rows.map((r) => r.key).filter((k): k is string => Boolean(k));
  const [people, colleges, courses] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: ids(byCounsellor) } }, select: { id: true, name: true } }),
    prisma.college.findMany({ where: { id: { in: ids(byCollege) } }, select: { id: true, name: true } }),
    prisma.course.findMany({ where: { id: { in: ids(byCourse) } }, select: { id: true, name: true } }),
  ]);
  const name = (list: Array<{ id: string; name: string }>) => new Map(list.map((x) => [x.id, x.name]));
  const p = name(people);
  const c = name(colleges);
  const k = name(courses);
  return {
    totals: shape(totals[0]),
    byCounsellor: byCounsellor.map((r) => ({ id: r.key, name: r.key ? (p.get(r.key) ?? 'Former staff') : 'Unassigned', ...shape(r) })),
    byCollege: byCollege.map((r) => ({ id: r.key!, name: c.get(r.key!) ?? 'Removed college', ...shape(r) })),
    byCourse: byCourse.map((r) => ({ id: r.key!, name: k.get(r.key!) ?? 'Removed course', ...shape(r) })),
  };
}

// Headline totals for the admin dashboard.
export async function platformTotals() {
  const [students, activeColleges, activeCourses, counsellors, enquiries, fresh, pending, converted, closed] = await Promise.all([
    prisma.user.count({ where: { role: 'student' } }),
    prisma.college.count({ where: { status: 'published' } }),
    prisma.collegeCourse.count({ where: { status: 'active' } }),
    prisma.user.count({ where: { role: 'counsellor', status: 'active' } }),
    prisma.enquiry.count(),
    prisma.enquiry.count({ where: { status: 'NEW' } }),
    prisma.enquiry.count({ where: { status: { notIn: FINISHED_STATUSES } } }),
    prisma.enquiry.count({ where: { status: 'ADMITTED' } }),
    prisma.enquiry.count({ where: { status: { in: CLOSED } } }),
  ]);
  return { students, activeColleges, activeCourses, counsellors, enquiries, new: fresh, pending, converted, closed };
}
