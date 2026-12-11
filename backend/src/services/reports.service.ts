import type { Request } from 'express';
import { prisma } from '../config/database.js';
import { FINISHED_STATUSES } from '../models/Enquiry.js';
import { ENQUIRY_INCLUDE, legacyEnquiry } from './legacy.js';
import { ApiError } from '../utils/ApiError.js';
import { actorFrom, audit } from './audit.service.js';

// Operational reports. Every metric states what it counts; enquiries are never counted as admissions.

type Range = { from: Date; to: Date };
// Course or college names for grouped counts.
const named = async (table: 'course' | 'college', rows: Array<{ key: string | null; n: number }>) => {
  const ids = rows.map((r) => r.key).filter((k): k is string => Boolean(k));
  const list = table === 'course' ? await prisma.course.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : await prisma.college.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
  const names = new Map(list.map((d) => [d.id, d.name]));
  return rows.map((r) => ({ label: (r.key && names.get(r.key)) ?? 'Unknown', count: r.n }));
};

export function defaultRange(q: { from?: Date; to?: Date }): Range {
  const to = q.to ?? new Date();
  const from = q.from ?? new Date(to.getTime() - 90 * 86_400_000);
  if (from > to) throw new ApiError(422, 'VALIDATION_ERROR', '"from" must be before "to"', [{ field: 'from', message: 'Must be before "to"' }]);
  return { from, to };
}

export async function reportSummary(q: { from?: Date; to?: Date }) {
  const { from, to } = defaultRange(q);
  type G = { key: string | null; n: number };
  const created = { createdAt: { gte: from, lte: to } };
  const [registrations, byCourse, byState, byCollege, enquiryStatuses, appStatuses, confirmed, followUps, schStatuses, awards, emailFailures, fees] = await Promise.all([
    prisma.$queryRaw<G[]>`SELECT to_char("createdAt" AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS key, count(*)::int AS n FROM users WHERE role = 'student' AND "createdAt" BETWEEN ${from} AND ${to} GROUP BY 1 ORDER BY 1`,
    // The student's main (first) course.
    prisma.$queryRaw<G[]>`SELECT c."courseId" AS key, count(*)::int AS n FROM enquiries e LEFT JOIN enquiry_courses c ON c."enquiryId" = e.id AND c.position = 0 WHERE e."createdAt" BETWEEN ${from} AND ${to} GROUP BY 1 ORDER BY n DESC, key LIMIT 20`,
    prisma.$queryRaw<G[]>`SELECT e."studentState" AS key, count(*)::int AS n FROM enquiries e WHERE e."createdAt" BETWEEN ${from} AND ${to} GROUP BY 1 ORDER BY n DESC, key LIMIT 20`,
    prisma.$queryRaw<G[]>`SELECT c."collegeId" AS key, count(*)::int AS n FROM enquiries e JOIN enquiry_colleges c ON c."enquiryId" = e.id WHERE e."createdAt" BETWEEN ${from} AND ${to} GROUP BY 1 ORDER BY n DESC, key LIMIT 20`,
    prisma.enquiry.groupBy({ by: ['status'], where: created, _count: { _all: true } }),
    prisma.admissionApplication.groupBy({ by: ['status'], where: created, _count: { _all: true } }),
    prisma.admissionApplication.findMany({ where: { status: 'admitted', evidenceVerifiedAt: { not: null }, enquiry: created }, distinct: ['enquiryId'], select: { enquiryId: true } }),
    prisma.enquiry.count({ where: { status: { notIn: FINISHED_STATUSES }, followUpAt: { lte: new Date() } } }),
    prisma.scholarshipApplication.groupBy({ by: ['status'], where: created, _count: { _all: true } }),
    prisma.scholarshipApplication.aggregate({ where: { ...created, status: 'approved' }, _sum: { decisionAwardMinor: true } }),
    prisma.emailDelivery.groupBy({ by: ['template'], where: { ...created, status: 'failed' }, _count: { _all: true } }),
    prisma.collegeFee.groupBy({ by: ['courseId'], where: { status: 'published' }, _count: { _all: true }, _min: { officialTotalMinor: true }, _avg: { officialTotalMinor: true }, _max: { officialTotalMinor: true } }),
  ]);
  const totalEnquiries = enquiryStatuses.reduce((t, s) => t + s._count._all, 0);
  const courseNames = new Map((await prisma.course.findMany({ where: { id: { in: fees.map((f) => f.courseId) } }, select: { id: true, name: true } })).map((c) => [c.id, c.name]));
  const sortedFees = [...fees].sort((x, y) => y._count._all - x._count._all);
  const failures = [...emailFailures].sort((x, y) => y._count._all - x._count._all);
  return {
    range: { from, to },
    definitions: {
      conversion: 'Enquiries created in the period that have at least one college application confirmed as admitted with verified evidence, divided by all enquiries created in the period.',
      byCourse: "Enquiries by the student's main (first) course.",
      byCollege: 'Each preferred college counts once per enquiry, so totals can exceed the number of enquiries.',
      fees: 'Currently published official course totals (whole course, before discounts; excludes the consultancy charge and optional fees).',
    },
    registrations: registrations.map((r) => ({ date: r.key, count: r.n })),
    enquiries: {
      total: totalEnquiries,
      byStatus: Object.fromEntries(enquiryStatuses.map((s) => [s.status, s._count._all])),
      byCourse: await named('course', byCourse),
      byState: byState.map((s) => ({ label: s.key || 'Not given', count: s.n })),
      byCollege: await named('college', byCollege),
      conversion: { confirmedAdmissions: confirmed.length, rate: totalEnquiries ? Math.round((confirmed.length / totalEnquiries) * 1000) / 10 : 0 },
      pendingFollowUps: followUps,
    },
    applications: Object.fromEntries(appStatuses.map((s) => [s.status, s._count._all])),
    scholarships: { byStatus: Object.fromEntries(schStatuses.map((s) => [s.status, s._count._all])), approvedAwardsMinor: awards._sum.decisionAwardMinor ?? 0 },
    fees: sortedFees.map((f) => ({ course: courseNames.get(f.courseId) ?? 'Unknown', published: f._count._all, minMinor: f._min.officialTotalMinor, avgMinor: Math.round(f._avg.officialTotalMinor ?? 0), maxMinor: f._max.officialTotalMinor })),
    emailFailures: failures.map((e) => ({ template: e.template, count: e._count._all })),
  };
}

// ---- CSV exports ----

type Row = Record<string, unknown>;
const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : '');
const rupees = (m: unknown) => (typeof m === 'number' ? (m / 100).toFixed(2) : '');

// Each dataset lists the fields that may be exported. Personal data fields are marked; they are only included
// when asked for explicitly.
export const DATASETS = {
  students: { pii: ['name', 'email', 'mobile'], fields: ['createdAt', 'emailVerified', 'city', 'state', 'percentage', 'name', 'email', 'mobile'] },
  enquiries: { pii: ['studentName', 'studentEmail', 'studentMobile'], fields: ['reference', 'status', 'createdAt', 'courses', 'colleges', 'city', 'state', 'budgetRupees', 'admissionYear', 'assignedTo', 'studentName', 'studentEmail', 'studentMobile'] },
  applications: { pii: ['studentName'], fields: ['reference', 'enquiryReference', 'collegeName', 'courseName', 'status', 'submittedAt', 'decisionAt', 'admissionConfirmed', 'studentName'] },
  'scholarship-applications': { pii: ['studentName', 'studentEmail'], fields: ['reference', 'scholarshipName', 'status', 'preliminaryResult', 'awardRupees', 'createdAt', 'studentName', 'studentEmail'] },
} as const;
export type Dataset = keyof typeof DATASETS;
export const MAX_EXPORT_ROWS = 5000;
// Byte-order mark so spreadsheet apps read the file as UTF-8 (₹ and Indian names).
const BOM = String.fromCharCode(0xfeff);

async function rows(dataset: Dataset, r: Range): Promise<Row[]> {
  const created = { createdAt: { gte: r.from, lte: r.to } };
  const order = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];
  if (dataset === 'students') {
    const users = await prisma.user.findMany({ where: { role: 'student', anonymisedAt: null, ...created }, orderBy: order, take: MAX_EXPORT_ROWS + 1 });
    const profiles = new Map((await prisma.studentProfile.findMany({ where: { userId: { in: users.map((u) => u.id) } } })).map((p) => [p.userId, p]));
    return users.map((u) => {
      const p = profiles.get(u.id);
      return { createdAt: iso(u.createdAt), emailVerified: u.emailVerifiedAt ? 'yes' : 'no', city: p?.city ?? '', state: p?.state ?? '', percentage: (p?.academic as { percentage?: number | null } | undefined)?.percentage ?? '', name: u.name, email: u.email, mobile: u.mobile ?? '' };
    });
  }
  if (dataset === 'enquiries') {
    const list = (await prisma.enquiry.findMany({ where: created, orderBy: order, take: MAX_EXPORT_ROWS + 1, include: ENQUIRY_INCLUDE })).map(legacyEnquiry);
    const ids = (k: 'courses' | 'colleges') => list.flatMap((e) => e.preferences[k]);
    const [courses, colleges, admins] = await Promise.all([
      prisma.course.findMany({ where: { id: { in: ids('courses') } }, select: { id: true, name: true } }),
      prisma.college.findMany({ where: { id: { in: ids('colleges') } }, select: { id: true, name: true } }),
      prisma.user.findMany({ where: { id: { in: list.map((e) => e.assignedTo).filter((x): x is string => Boolean(x)) } }, select: { id: true, name: true } }),
    ]);
    const n = (a: Array<{ id: string; name: string }>) => new Map(a.map((x) => [x.id, x.name]));
    const [cn, gn, an] = [n(courses), n(colleges), n(admins)];
    return list.map((e) => ({
      reference: e.reference,
      status: e.status,
      createdAt: iso(e.createdAt),
      courses: e.preferences.courses.map((c) => cn.get(c)).join('; '),
      colleges: e.preferences.colleges.map((c) => gn.get(c)).join('; '),
      city: e.studentSnapshot?.city ?? '',
      state: e.studentSnapshot?.state ?? '',
      budgetRupees: rupees(e.preferences.budgetMinor),
      admissionYear: e.preferences.admissionYear ?? '',
      assignedTo: e.assignedTo ? (an.get(e.assignedTo) ?? '') : '',
      studentName: e.studentSnapshot?.name ?? '',
      studentEmail: e.studentSnapshot?.email ?? '',
      studentMobile: e.studentSnapshot?.mobile ?? '',
    }));
  }
  if (dataset === 'applications') {
    const list = await prisma.admissionApplication.findMany({ where: created, orderBy: order, take: MAX_EXPORT_ROWS + 1 });
    const enq = new Map((await prisma.enquiry.findMany({ where: { id: { in: list.map((a) => a.enquiryId) } }, select: { id: true, reference: true, studentSnapshot: true } })).map((e) => [e.id, e]));
    return list.map((a) => ({
      reference: a.reference,
      enquiryReference: enq.get(a.enquiryId)?.reference ?? '',
      collegeName: a.collegeName,
      courseName: a.courseName,
      status: a.status,
      submittedAt: iso(a.submittedAt),
      decisionAt: iso(a.decisionAt),
      admissionConfirmed: a.status === 'admitted' && a.evidenceVerifiedAt ? 'yes' : 'no',
      studentName: (enq.get(a.enquiryId)?.studentSnapshot as { name?: string } | undefined)?.name ?? '',
    }));
  }
  const list = await prisma.scholarshipApplication.findMany({ where: created, orderBy: order, take: MAX_EXPORT_ROWS + 1 });
  return list.map((a) => ({
    reference: a.reference,
    scholarshipName: a.scholarshipName,
    status: a.status,
    preliminaryResult: (a.preliminary as { result?: string } | null)?.result ?? '',
    awardRupees: rupees(a.decisionAwardMinor),
    createdAt: iso(a.createdAt),
    studentName: (a.studentSnapshot as { name?: string } | null)?.name ?? '',
    studentEmail: (a.studentSnapshot as { email?: string } | null)?.email ?? '',
  }));
}

// Quotes every cell and neutralises spreadsheet formulas (=, +, -, @, tab, CR) so a cell can never execute.
export function csvCell(v: unknown) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export async function exportCsv(req: Request, dataset: Dataset, q: { from?: Date; to?: Date; fields?: string[] }) {
  const range = defaultRange(q);
  const spec = DATASETS[dataset];
  const requested = q.fields?.length ? q.fields : spec.fields.filter((f) => !(spec.pii as readonly string[]).includes(f));
  const unknown = requested.filter((f) => !(spec.fields as readonly string[]).includes(f));
  if (unknown.length) throw new ApiError(422, 'VALIDATION_ERROR', `Unknown fields: ${unknown.join(', ')}`, unknown.map((f) => ({ field: 'fields', message: `Unknown field ${f}` })));
  const data = await rows(dataset, range);
  if (data.length > MAX_EXPORT_ROWS) throw new ApiError(422, 'TOO_MANY_ROWS', `More than ${MAX_EXPORT_ROWS} rows. Choose a shorter date range.`);
  const csv = [requested.map(csvCell).join(','), ...data.map((r) => requested.map((f) => csvCell(r[f])).join(','))].join('\r\n');
  const pii = requested.filter((f) => (spec.pii as readonly string[]).includes(f));
  await audit(actorFrom(req), 'report.exported', { type: 'report', id: dataset }, req, { fields: requested, personalData: pii, rows: data.length, from: range.from, to: range.to });
  return { csv: `${BOM}${csv}\r\n`, filename: `${dataset}-${range.from.toISOString().slice(0, 10)}-to-${range.to.toISOString().slice(0, 10)}.csv`, rows: data.length };
}
