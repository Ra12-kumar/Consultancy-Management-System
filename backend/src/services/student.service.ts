import { prisma, type Prisma } from '../config/database.js';
import type { StudentProfile } from '../generated/prisma/client.js';
import { toPublicUser } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';
import { isObjectId } from '../utils/ids.js';
import type { ProfileInput } from '../validators/student.validators.js';

// Every function filters by the student's own id (from the session), so one student can never reach
// another student's records, whatever ids a request contains.

// Normalised percentage from the score the student entered (server-side; never taken from the client).
export function normalisedPercentage(score: ProfileInput['academic']['score']): number | null {
  if (!score) return null;
  if (score.type === 'percentage') return Math.round(score.value * 100) / 100;
  if (!score.max) return null;
  // CGPA -> percentage as a proportional share of the scale (institutions may use other formulas).
  return Math.round((score.value / score.max) * 10_000) / 100;
}

const COMPLETION_FIELDS: Array<(p: ProfileInput) => unknown> = [
  (p) => p.personal.city,
  (p) => p.personal.state,
  (p) => p.academic.highestQualification,
  (p) => p.academic.course,
  (p) => p.academic.institution,
  (p) => p.academic.boardOrUniversity,
  (p) => p.academic.passingYear,
  (p) => p.academic.score,
];

// The saved marks with every field present (older profiles have none).
export function marksOf(m: unknown) {
  const x = (m ?? {}) as Partial<typeof EMPTY_MARKS>;
  return { class10: { ...EMPTY_MARKS.class10, ...x.class10 }, class12: { ...EMPTY_MARKS.class12, ...x.class12 }, graduation: { ...EMPTY_MARKS.graduation, ...x.graduation } } as { class10: { percentage: number | null; board: string; year: number | null }; class12: { percentage: number | null; board: string; year: number | null; stream: string }; graduation: { percentage: number | null; degree: string; year: number | null } };
}

const EMPTY_MARKS = { class10: { percentage: null, board: '', year: null }, class12: { percentage: null, board: '', year: null, stream: '' }, graduation: { percentage: null, degree: '', year: null } };

// Personal details are columns; academic details, marks and preferences are JSON.
const asDoc = (r: StudentProfile | null) =>
  r && { personal: { city: r.city, state: r.state, guardianName: r.guardianName, guardianPhone: r.guardianPhone, preferredContact: r.preferredContact }, academic: r.academic, marks: r.marks, preferences: r.preferences, updatedAt: r.updatedAt };

function toProfile(doc: { personal?: unknown; academic?: unknown; preferences?: unknown; marks?: unknown; updatedAt?: Date } | null) {
  const profile = (doc ?? { personal: {}, academic: {} }) as { personal?: Partial<ProfileInput['personal']>; academic?: Partial<ProfileInput['academic']> & { percentage?: number | null }; preferences?: { course?: string; location?: string }; updatedAt?: Date };
  const p: ProfileInput = {
    personal: { city: '', state: '', guardianName: '', guardianPhone: '', preferredContact: 'email', ...profile.personal },
    academic: { highestQualification: null, course: '', institution: '', boardOrUniversity: '', passingYear: null, score: null, entranceExams: [], ...profile.academic },
  };
  if (p.academic.score && p.academic.score.type == null) p.academic.score = null;
  const done = COMPLETION_FIELDS.filter((f) => {
    const v = f(p);
    return v !== null && v !== '' && v !== undefined;
  }).length;
  return {
    personal: p.personal,
    academic: { ...p.academic, entranceExams: p.academic.entranceExams.map(({ name, score, year }) => ({ name, score, year })), percentage: profile.academic?.percentage ?? null },
    preferences: { course: profile.preferences?.course ?? '', location: profile.preferences?.location ?? '' },
    marks: marksOf(doc?.marks),
    completion: Math.round((done / COMPLETION_FIELDS.length) * 100),
    updatedAt: profile.updatedAt ?? null,
  };
}

export async function getMe(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw ApiError.notFound('Account not found');
  return toPublicUser(user);
}

export async function updateMe(userId: string, changes: { name?: string; mobile?: string }) {
  const r = await prisma.user.updateMany({ where: { id: userId, role: 'student' }, data: changes });
  const user = r.count ? await prisma.user.findUnique({ where: { id: userId } }) : null;
  if (!user) throw ApiError.notFound('Account not found');
  return toPublicUser(user);
}

export async function getProfile(userId: string) {
  return toProfile(asDoc(await prisma.studentProfile.findUnique({ where: { userId } })));
}

export async function saveProfile(userId: string, input: ProfileInput) {
  const p = input.personal;
  const data = {
    city: p.city, state: p.state, guardianName: p.guardianName, guardianPhone: p.guardianPhone, preferredContact: p.preferredContact,
    academic: { ...input.academic, percentage: normalisedPercentage(input.academic.score) } as Prisma.InputJsonValue,
    ...(input.preferences && { preferences: input.preferences as Prisma.InputJsonValue }),
    ...(input.marks && { marks: input.marks as Prisma.InputJsonValue }),
  };
  const doc = await prisma.studentProfile.upsert({ where: { userId }, update: data, create: { userId, ...data } });
  return toProfile(asDoc(doc));
}

// A student record for an authorised viewer: the student themself, or an admin with students.read.
export async function getStudent(id: string, viewer: { id: string; role: string; permissions: string[] }) {
  const isSelf = viewer.id === id;
  if (!isSelf && !(viewer.role === 'admin' && viewer.permissions.includes('students.read'))) throw ApiError.notFound('Student not found');
  if (!isObjectId(id)) throw ApiError.notFound('Student not found');
  const user = await prisma.user.findFirst({ where: { id, role: 'student' } });
  if (!user) throw ApiError.notFound('Student not found');
  return { ...toPublicUser(user), profile: await getProfile(id) };
}
