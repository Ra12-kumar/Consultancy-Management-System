import fs from 'node:fs/promises';
import path from 'node:path';
import type { Request, Response } from 'express';
import { env } from '../config/env.js';
import { prisma, runAtomically, type Tx } from '../config/database.js';
import { MAX_COLLEGE_IMAGES } from '../models/College.js';
import { ApiError } from '../utils/ApiError.js';
import { isObjectId } from '../utils/ids.js';
import { actorFrom, audit } from './audit.service.js';
import { PHOTO_TYPES, deleteStoredFiles, saveUpload, sendFile } from './files.service.js';

// College photo galleries. Admins upload JPEG/PNG/WebP files (checked by content, stored under random names);
// they are public pictures, served read-only by /api/colleges/images/:fileId.

type Image = { _id: string; file: string; alt: string };

export const imageUrl = (fileId: unknown) => `/api/colleges/images/${String(fileId)}`;

// The gallery as the API shows it (c is a college in the legacy shape: images [{ _id, file, alt }], primaryImage).
export function galleryView(c: Record<string, any>) { // eslint-disable-line @typescript-eslint/no-explicit-any
  const images = (c.images as Image[] | undefined) ?? [];
  const primary = c.primaryImage && images.some((i) => String(i._id) === String(c.primaryImage)) ? String(c.primaryImage) : images[0] ? String(images[0]._id) : null;
  return images.map((i) => ({ id: String(i._id), url: imageUrl(i.file), alt: i.alt || String(c.name ?? ''), primary: String(i._id) === primary }));
}

export const primaryImageUrl = (c: Record<string, any>) => // eslint-disable-line @typescript-eslint/no-explicit-any
  galleryView(c).find((i) => i.primary)?.url ?? null;

// The college's gallery in the shape galleryView reads.
async function gallery(db: Tx | typeof prisma, id: string) {
  const c = await db.college.findUnique({ where: { id }, select: { name: true, primaryImageId: true, images: { orderBy: { position: 'asc' } } } });
  return c && { name: c.name, primaryImage: c.primaryImageId, images: c.images.map((i) => ({ _id: i.id, file: i.fileId, alt: i.alt })) };
}

// Locks the college row for the rest of the transaction, so two admins editing photos cannot overwrite each other.
async function lockCollege(tx: Tx, id: string) {
  const rows = isObjectId(id) ? await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM colleges WHERE id = ${id} FOR UPDATE` : [];
  if (!rows.length) throw ApiError.notFound('College not found');
  return (await gallery(tx, id))!;
}

const tooMany = () => new ApiError(422, 'TOO_MANY_IMAGES', `A college can have up to ${MAX_COLLEGE_IMAGES} photos. Remove one first.`);

export async function uploadCollegeImage(req: Request, id: string, file: Express.Multer.File | undefined, alt: string) {
  const before = isObjectId(id) ? await gallery(prisma, id) : null;
  if (!before) throw ApiError.notFound('College not found');
  if (before.images.length >= MAX_COLLEGE_IMAGES) throw tooMany();
  const stored = await saveUpload(file, { owner: req.user!.id, uploadedBy: req.user!.id, kind: 'college_image', allowed: PHOTO_TYPES });
  let imageId = '';
  try {
    await runAtomically(async (tx) => {
      const c = await lockCollege(tx, id);
      if (c.images.length >= MAX_COLLEGE_IMAGES) throw tooMany();
      const img = await tx.collegeImage.create({ data: { collegeId: id, fileId: stored.id, alt, position: c.images.length } });
      imageId = img.id;
      if (!c.primaryImage) await tx.college.update({ where: { id }, data: { primaryImageId: img.id } });
    });
  } catch (err) {
    await deleteStoredFiles({ id: stored.id });
    throw err;
  }
  await audit(actorFrom(req), 'catalog.college_image_added', { type: 'college', id }, req, { image: imageId });
  return galleryView((await gallery(prisma, id))!);
}

export async function replaceCollegeImage(req: Request, id: string, imageId: string, file: Express.Multer.File | undefined) {
  const before = isObjectId(id) ? await gallery(prisma, id) : null;
  if (!before) throw ApiError.notFound('College not found');
  const old = before.images.find((i) => i._id === imageId);
  if (!old) throw ApiError.notFound('Image not found');
  const stored = await saveUpload(file, { owner: req.user!.id, uploadedBy: req.user!.id, kind: 'college_image', allowed: PHOTO_TYPES });
  // Only if the photo still shows the file this admin saw.
  const r = await prisma.collegeImage.updateMany({ where: { id: imageId, collegeId: id, fileId: old.file }, data: { fileId: stored.id } });
  if (r.count !== 1) {
    await deleteStoredFiles({ id: stored.id });
    throw new ApiError(409, 'IMAGE_CHANGED', 'This photo was changed by someone else. Reload and try again.');
  }
  await deleteStoredFiles({ id: old.file, kind: 'college_image' });
  await audit(actorFrom(req), 'catalog.college_image_replaced', { type: 'college', id }, req, { image: imageId });
  return galleryView((await gallery(prisma, id))!);
}

export async function updateCollegeImages(req: Request, id: string, input: { order?: string[]; primary?: string; alts?: Record<string, string> }) {
  const updated = await runAtomically(async (tx) => {
    const c = await lockCollege(tx, id);
    const ids = c.images.map((i) => i._id);
    let next = c.images;
    if (input.order) {
      if (input.order.length !== ids.length || input.order.some((o) => !ids.includes(o)) || new Set(input.order).size !== ids.length) {
        throw new ApiError(422, 'VALIDATION_ERROR', 'The new order must list every photo exactly once', [{ field: 'order', message: 'List every photo once' }]);
      }
      next = input.order.map((o) => c.images.find((i) => i._id === o)!);
    }
    if (input.primary && !ids.includes(input.primary)) throw ApiError.notFound('Image not found');
    for (const [imgId, alt] of Object.entries(input.alts ?? {})) {
      if (!ids.includes(imgId)) throw ApiError.notFound('Image not found');
      next = next.map((i) => (i._id === imgId ? { ...i, alt } : i));
    }
    // Positions are unique per college: move every photo out of the way first, then into its new place.
    await tx.collegeImage.updateMany({ where: { collegeId: id }, data: { position: { increment: 1000 } } });
    for (const [position, i] of next.entries()) await tx.collegeImage.update({ where: { id: i._id }, data: { position, alt: i.alt } });
    if (input.primary) await tx.college.update({ where: { id }, data: { primaryImageId: input.primary } });
    return (await gallery(tx, id))!;
  });
  await audit(actorFrom(req), 'catalog.college_images_updated', { type: 'college', id }, req, { reordered: Boolean(input.order), primary: input.primary ?? null });
  return galleryView(updated);
}

export async function deleteCollegeImage(req: Request, id: string, imageId: string) {
  const { updated, file } = await runAtomically(async (tx) => {
    const c = await lockCollege(tx, id);
    const img = c.images.find((i) => i._id === imageId);
    if (!img) throw ApiError.notFound('Image not found');
    const remaining = c.images.filter((i) => i._id !== imageId);
    await tx.collegeImage.delete({ where: { id: imageId } });
    // Close the gap in the order.
    for (const [position, i] of remaining.entries()) await tx.collegeImage.update({ where: { id: i._id }, data: { position: position + 1000 } });
    for (const [position, i] of remaining.entries()) await tx.collegeImage.update({ where: { id: i._id }, data: { position } });
    if (String(c.primaryImage) === imageId) await tx.college.update({ where: { id }, data: { primaryImageId: remaining[0]?._id ?? null } });
    return { updated: (await gallery(tx, id))!, file: img.file };
  });
  await deleteStoredFiles({ id: file, kind: 'college_image' });
  await audit(actorFrom(req), 'catalog.college_image_removed', { type: 'college', id }, req, { image: imageId });
  return galleryView(updated);
}

export async function streamCollegeImage(res: Response, fileId: string) {
  const f = isObjectId(fileId) ? await prisma.storedFile.findFirst({ where: { id: fileId, kind: 'college_image' } }) : null;
  if (!f) throw ApiError.notFound('Image not found');
  const full = path.join(env.uploadDir, f.key);
  try {
    await fs.access(full);
  } catch {
    throw ApiError.notFound('Image not found');
  }
  res.setHeader('Content-Type', f.mime);
  res.setHeader('Content-Length', String(f.size));
  // File ids change whenever a photo is replaced, so the content behind an id never changes.
  res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Content-Disposition', 'inline');
  await sendFile(full, res);
}

// ---- Featured colleges and their order ----

export async function featuredColleges() {
  const list = await prisma.college.findMany({ where: { featured: true }, select: { id: true, name: true, slug: true, status: true, city: true, state: true, featuredRank: true, primaryImageId: true, images: { orderBy: { position: 'asc' } } } });
  return list
    .sort((a, b) => (a.featuredRank ?? Number.MAX_SAFE_INTEGER) - (b.featuredRank ?? Number.MAX_SAFE_INTEGER) || a.name.localeCompare(b.name))
    .map((c) => ({ id: c.id, name: c.name, slug: c.slug, status: c.status, city: c.city, state: c.state, rank: c.featuredRank ?? null, imageUrl: primaryImageUrl({ name: c.name, primaryImage: c.primaryImageId, images: c.images.map((i) => ({ _id: i.id, file: i.fileId, alt: i.alt })) }) }));
}

// Replaces the featured list: exactly these colleges, in this order. Archived colleges cannot be featured.
export async function setFeaturedOrder(req: Request, ids: string[]) {
  const found = await prisma.college.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } });
  const missing = ids.filter((id) => !found.some((c) => c.id === id));
  if (missing.length) throw new ApiError(422, 'VALIDATION_ERROR', 'Some colleges were not found', missing.map(() => ({ field: 'ids', message: 'College not found' })));
  if (found.some((c) => c.status === 'archived')) throw new ApiError(422, 'VALIDATION_ERROR', 'Archived colleges cannot be featured', [{ field: 'ids', message: 'Restore the college first' }]);
  // The whole list changes at once.
  await prisma.$transaction([
    prisma.college.updateMany({ where: { featured: true, id: { notIn: ids } }, data: { featured: false, featuredRank: null } }),
    ...ids.map((id, i) => prisma.college.update({ where: { id }, data: { featured: true, featuredRank: i + 1 } })),
  ]);
  await audit(actorFrom(req), 'catalog.featured_order_set', { type: 'college', id: 'featured' }, req, { ids });
  return featuredColleges();
}
