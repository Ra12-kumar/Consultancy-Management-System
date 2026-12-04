import fs from 'node:fs/promises';
import path from 'node:path';
import type { Request, Response } from 'express';
import { env } from '../config/env.js';
import { prisma } from '../config/database.js';
import { ApiError } from '../utils/ApiError.js';
import { isObjectId } from '../utils/ids.js';
import { actorFrom, audit } from './audit.service.js';
import { imageUrl } from './collegeImages.service.js';
import { invalidateDirectoryCache } from './directory/cache.js';
import { PDF_TYPES, PHOTO_TYPES, deleteStoredFiles, saveUpload, sendFile } from './files.service.js';

// College logo and brochure, and course pictures and brochures. Pictures are public college_image files
// (served by /api/colleges/images/:id like the gallery); brochures are public PDFs (/api/colleges/brochures/:id).
// Types are decided by the file's content; old files are removed when replaced.

export const brochureUrl = (fileId: unknown) => (fileId ? `/api/colleges/brochures/${String(fileId)}` : null);
export const pictureUrl = (fileId: unknown) => (fileId ? imageUrl(fileId) : null);

type Slot = { model: 'college' | 'offering'; field: 'logoFile' | 'brochureFile' | 'imageFile' };
const SLOTS = {
  'college:logo': { model: 'college', field: 'logoFile' },
  'college:brochure': { model: 'college', field: 'brochureFile' },
  'offering:image': { model: 'offering', field: 'imageFile' },
  'offering:brochure': { model: 'offering', field: 'brochureFile' },
} as const satisfies Record<string, Slot>;
export type MediaSlot = keyof typeof SLOTS;

// The column behind each slot (the PostgreSQL columns end in "Id").
const column = (slot: Slot) => `${slot.field}Id` as 'logoFileId' | 'brochureFileId' | 'imageFileId';
async function current(slot: Slot, id: string): Promise<Record<string, string | null> | null> {
  if (!isObjectId(id)) return null;
  return slot.model === 'college'
    ? prisma.college.findUnique({ where: { id }, select: { logoFileId: true, brochureFileId: true, logoUrl: true } })
    : prisma.collegeCourse.findUnique({ where: { id }, select: { imageFileId: true, brochureFileId: true } });
}
async function save(slot: Slot, id: string, data: Record<string, string | null>) {
  if (slot.model === 'college') await prisma.college.update({ where: { id }, data });
  else await prisma.collegeCourse.update({ where: { id }, data });
}

export async function setMedia(req: Request, slotName: MediaSlot, id: string, file: Express.Multer.File | undefined) {
  const slot = SLOTS[slotName];
  const before = await current(slot, id);
  if (!before) throw ApiError.notFound(slot.model === 'college' ? 'College not found' : 'Course offering not found');
  const pdf = slot.field === 'brochureFile';
  const stored = await saveUpload(file, { owner: req.user!.id, uploadedBy: req.user!.id, kind: pdf ? 'brochure' : 'college_image', allowed: pdf ? PDF_TYPES : PHOTO_TYPES });
  const set: Record<string, string | null> = { [column(slot)]: stored.id };
  // An uploaded logo replaces the logo address, so every page that shows logoUrl shows the upload.
  if (slotName === 'college:logo') set.logoUrl = imageUrl(stored.id);
  await save(slot, id, set);
  const old = before[column(slot)];
  if (old) await deleteStoredFiles({ id: old, kind: pdf ? 'brochure' : 'college_image' });
  if (slot.model === 'college') invalidateDirectoryCache();
  await audit(actorFrom(req), `catalog.${slotName.replace(':', '_')}_uploaded`, { type: slot.model, id }, req, { file: stored.id, size: stored.size });
  return { url: pdf ? brochureUrl(stored.id) : pictureUrl(stored.id), name: stored.originalName };
}

export async function removeMedia(req: Request, slotName: MediaSlot, id: string) {
  const slot = SLOTS[slotName];
  const before = await current(slot, id);
  if (!before) throw ApiError.notFound(slot.model === 'college' ? 'College not found' : 'Course offering not found');
  const old = before[column(slot)];
  if (!old) return { removed: false };
  const unset: Record<string, string | null> = { [column(slot)]: null };
  if (slotName === 'college:logo' && before.logoUrl === imageUrl(old)) unset.logoUrl = '';
  await save(slot, id, unset);
  await deleteStoredFiles({ id: old, kind: slot.field === 'brochureFile' ? 'brochure' : 'college_image' });
  if (slot.model === 'college') invalidateDirectoryCache();
  await audit(actorFrom(req), `catalog.${slotName.replace(':', '_')}_removed`, { type: slot.model, id }, req);
  return { removed: true };
}

// Public, read-only: only files stored as brochures (never student documents).
export async function streamBrochure(res: Response, fileId: string) {
  const f = isObjectId(fileId) ? await prisma.storedFile.findFirst({ where: { id: fileId, kind: 'brochure' } }) : null;
  if (!f) throw ApiError.notFound('Brochure not found');
  const full = path.join(env.uploadDir, f.key);
  try {
    await fs.access(full);
  } catch {
    throw ApiError.notFound('Brochure not found');
  }
  const name = f.originalName.replace(/[^\w.\- ]/g, '_') || 'brochure.pdf';
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Length', String(f.size));
  res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Content-Disposition', `inline; filename="${name}"`);
  await sendFile(full, res);
}

// Deleting is for colleges that were never used: drafts (or archived records) that no enquiry, application,
// shortlist, comparison or scholarship refers to. Anything used is kept and can be made inactive instead.
export async function deleteCollege(req: Request, id: string) {
  const c = isObjectId(id) ? await prisma.college.findUnique({ where: { id }, include: { images: true } }) : null;
  if (!c) throw ApiError.notFound('College not found');
  if (c.status === 'published') throw new ApiError(409, 'COLLEGE_ACTIVE', 'Unpublish (make inactive) the college before deleting it.');
  const [enquiry, quoted, application, shortlist, comparison, scholarship] = await Promise.all([
    prisma.enquiryCollege.findFirst({ where: { collegeId: id }, select: { enquiryId: true } }),
    prisma.$queryRaw<unknown[]>`SELECT 1 FROM enquiries WHERE "feeEstimates" @> ${JSON.stringify([{ college: id }])}::jsonb LIMIT 1`,
    prisma.admissionApplication.findFirst({ where: { collegeId: id }, select: { id: true } }),
    prisma.shortlist.findFirst({ where: { collegeId: id }, select: { id: true } }),
    prisma.savedComparisonCollege.findFirst({ where: { collegeId: id }, select: { comparisonId: true } }),
    prisma.scholarship.findFirst({ where: { collegeId: id }, select: { id: true } }),
  ]);
  if (enquiry || quoted.length || application || shortlist || comparison || scholarship) {
    throw new ApiError(409, 'IN_USE', 'Students or enquiries already refer to this college, so it cannot be deleted. Keep it inactive instead.');
  }
  const offerings = await prisma.collegeCourse.findMany({ where: { collegeId: id }, select: { imageFileId: true, brochureFileId: true } });
  const files = [...c.images.map((i) => i.fileId), c.logoFileId, c.brochureFileId, ...offerings.flatMap((o) => [o.imageFileId, o.brochureFileId])].filter((f): f is string => Boolean(f));
  // Fees, offerings and the college go together, or not at all (images and review items follow the college).
  await prisma.$transaction([prisma.collegeFee.deleteMany({ where: { collegeId: id } }), prisma.collegeCourse.deleteMany({ where: { collegeId: id } }), prisma.college.delete({ where: { id } })]);
  if (files.length) await deleteStoredFiles({ id: { in: files }, kind: { in: ['college_image', 'brochure'] } });
  invalidateDirectoryCache();
  await audit(actorFrom(req), 'catalog.college_deleted', { type: 'college', id }, req, { name: c.name, slug: c.slug, offerings: offerings.length });
  return { deleted: true };
}
