import type { Request } from 'express';
import { isUniqueViolation, prisma } from '../config/database.js';
import { ApiError } from '../utils/ApiError.js';
import { toCollegeCard } from './collegeSearch.service.js';
import { COLLEGE_INCLUDE, COMPARISON_INCLUDE, legacyCollege } from './legacy.js';

export const SHORTLIST_LIMIT = 50;
export const COMPARISON_LIMIT = 20;

// Every function takes the student id from the session (req.user), never from the request.
const me = (req: Request) => req.user!.id;

async function cards(ids: string[]) {
  const colleges = (await prisma.college.findMany({ where: { id: { in: ids } }, include: COLLEGE_INCLUDE })).map(legacyCollege);
  const courses = await prisma.course.findMany({ where: { id: { in: colleges.flatMap((c) => c.courseIds) } } });
  const courseMap = new Map(courses.map((c) => [c.id, { id: c.id, name: c.name, slug: c.slug, level: c.level }]));
  // Colleges that were unpublished since saving are shown as unavailable, without their details.
  return new Map(colleges.map((c) => [c.id, c.status === 'published' ? { ...toCollegeCard(c as never, courseMap), available: true } : { id: c.id, name: c.name, available: false }]));
}

export async function listShortlist(req: Request) {
  const items = await prisma.shortlist.findMany({ where: { studentId: me(req) }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  const byId = await cards(items.map((i) => i.collegeId));
  return items.filter((i) => byId.has(i.collegeId)).map((i) => ({ collegeId: i.collegeId, note: i.note, addedAt: i.createdAt, college: byId.get(i.collegeId)! }));
}

export async function addToShortlist(req: Request, { collegeId, note }: { collegeId: string; note: string }) {
  if (!(await prisma.college.findFirst({ where: { id: collegeId, status: 'published' }, select: { id: true } }))) throw ApiError.notFound('College not found');
  const key = { studentId_collegeId: { studentId: me(req), collegeId } };
  const exists = await prisma.shortlist.findUnique({ where: key, select: { id: true } });
  if (!exists && (await prisma.shortlist.count({ where: { studentId: me(req) } })) >= SHORTLIST_LIMIT) {
    throw new ApiError(409, 'LIMIT_REACHED', `You can save up to ${SHORTLIST_LIMIT} colleges. Remove one first.`);
  }
  try {
    await prisma.shortlist.upsert({ where: key, update: { note }, create: { studentId: me(req), collegeId, note } });
  } catch (err) {
    // The same college saved twice at once: the other request created it.
    if (!isUniqueViolation(err)) throw err;
    await prisma.shortlist.update({ where: key, data: { note } });
  }
  return { collegeId, saved: true };
}

export async function removeFromShortlist(req: Request, collegeId: string) {
  const r = await prisma.shortlist.deleteMany({ where: { studentId: me(req), collegeId } });
  if (!r.count) throw ApiError.notFound('This college is not in your list');
  return { collegeId, saved: false };
}

export async function listComparisons(req: Request) {
  const items = await prisma.savedComparison.findMany({ where: { studentId: me(req) }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], include: COMPARISON_INCLUDE });
  const byId = await cards(items.flatMap((i) => i.colleges.map((c) => c.collegeId)));
  const courseIds = items.map((i) => i.courseId).filter((x): x is string => Boolean(x));
  const courses = new Map((await prisma.course.findMany({ where: { id: { in: courseIds } } })).map((c) => [c.id, { id: c.id, name: c.name, slug: c.slug }]));
  return items.map((i) => ({
    id: i.id,
    name: i.name,
    createdAt: i.createdAt,
    course: i.courseId ? (courses.get(i.courseId) ?? null) : null,
    colleges: i.colleges.map((c) => byId.get(c.collegeId)).filter(Boolean),
  }));
}

export async function saveComparison(req: Request, { name, colleges, course }: { name: string; colleges: string[]; course: string | null }) {
  if ((await prisma.college.count({ where: { id: { in: colleges }, status: 'published' } })) !== new Set(colleges).size || new Set(colleges).size !== colleges.length) throw ApiError.notFound('One or more colleges are not available');
  if (course && !(await prisma.course.findUnique({ where: { id: course }, select: { id: true } }))) throw ApiError.notFound('Course not found');
  if ((await prisma.savedComparison.count({ where: { studentId: me(req) } })) >= COMPARISON_LIMIT) {
    throw new ApiError(409, 'LIMIT_REACHED', `You can save up to ${COMPARISON_LIMIT} comparisons. Delete one first.`);
  }
  const c = await prisma.savedComparison.create({ data: { studentId: me(req), name, courseId: course, colleges: { create: colleges.map((collegeId, position) => ({ collegeId, position })) } } });
  return { id: c.id, name: c.name };
}

export async function deleteComparison(req: Request, id: string) {
  // Scoped to the owner: another student's comparison looks like it does not exist.
  const r = await prisma.savedComparison.deleteMany({ where: { id, studentId: me(req) } });
  if (!r.count) throw ApiError.notFound('Comparison not found');
  return { deleted: true };
}
