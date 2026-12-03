import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Request } from 'express';
import ExcelJS from 'exceljs';
import { env } from '../../config/env.js';
import { isUniqueViolation, prisma, type Prisma } from '../../config/database.js';
import { IMPORTABLE_FIELDS, normalizeName } from '../../models/College.js';
import { ApiError } from '../../utils/ApiError.js';
import { isObjectId, newId } from '../../utils/ids.js';
import { legacyImportJob } from '../legacy.js';
import { logger } from '../../utils/logger.js';
import { actorFrom, audit } from '../audit.service.js';
import { pageMeta } from '../catalog.service.js';
import { frontendLink, safeEmail } from '../enquiryShared.js';
import { LocationCache, slugify } from './geo.js';
import { importerById, mapHeaders, type ImporterDef, type Institution } from './importers.js';
import { invalidateDirectoryCache } from './cache.js';

type Lean = Record<string, any> & { _id: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
const J = (j: Parameters<typeof legacyImportJob>[0]) => legacyImportJob(j) as unknown as Lean;
const BATCH = 500;
const MAX_ROW_ERRORS = 200;
const LOCK = 'college-import';

// ---- Reading the uploaded file ----

function detectFormat(buf: Buffer): 'xlsx' | 'csv' | null {
  if (buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return 'xlsx';
  // Text: no NUL bytes in the first 4 KB.
  if (!buf.subarray(0, 4096).includes(0)) return 'csv';
  return null;
}

const cellText = (v: ExcelJS.CellValue): string => {
  if (v == null) return '';
  if (typeof v === 'object') {
    if ('text' in v && v.text != null) return String(v.text);
    if ('result' in v && v.result != null) return String(v.result);
    if ('richText' in v) return v.richText.map((r) => r.text).join('');
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    return '';
  }
  return String(v);
};

// All rows of the first worksheet as text, starting at the header row (the first row naming the required columns).
export async function readRows(file: string, format: 'xlsx' | 'csv', def: ImporterDef) {
  const wb = new ExcelJS.Workbook();
  const ws = format === 'xlsx' ? (await wb.xlsx.readFile(file), wb.worksheets[0]) : await wb.csv.readFile(file);
  if (!ws) throw new ApiError(422, 'EMPTY_FILE', 'The file has no worksheet');
  const all: string[][] = [];
  const numbers: number[] = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const values = row.values as ExcelJS.CellValue[];
    all.push(values.slice(1).map((v) => cellText(v).trim()));
    numbers.push(row.number);
  });
  for (let h = 0; h < Math.min(all.length, 15); h++) {
    const { index, missing } = mapHeaders(def, all[h]!);
    if (!missing.length) {
      const rows = all.slice(h + 1).map((cells) => Object.fromEntries(Object.entries(index).map(([field, i]) => [field, cells[i] ?? ''])));
      // Spreadsheet row numbers, so error reports point at the right line even when blank rows are skipped.
      return { rows, rowNumbers: numbers.slice(h + 1), headerRow: numbers[h]! };
    }
  }
  const { missing } = mapHeaders(def, all[0] ?? []);
  throw new ApiError(422, 'MISSING_COLUMNS', `This file does not have the expected columns for "${def.label}": ${missing.join(', ')}`, missing.map((m) => ({ field: 'file', message: `Missing column: ${m}` })));
}

// ---- Creating and listing jobs ----

const toJob = (j: Lean) => ({
  id: j._id,
  importer: j.importer,
  sourceName: j.sourceName,
  fileName: j.fileName,
  sourceDataDate: j.sourceDataDate ?? null,
  fullSnapshot: j.fullSnapshot,
  status: j.status,
  attempts: j.attempts,
  totalRows: j.totalRows,
  checkpoint: j.checkpoint,
  progress: j.totalRows ? Math.min(100, Math.round((j.checkpoint / j.totalRows) * 100)) : 0,
  counts: j.counts,
  rowErrors: j.rowErrors ?? [],
  failure: j.failure,
  startedAt: j.startedAt ?? null,
  finishedAt: j.finishedAt ?? null,
  createdAt: j.createdAt,
});

export async function createImportJob(req: Request, input: { importer: string; sourceDataDate: Date | null; fullSnapshot: boolean }) {
  const def = importerById(input.importer);
  if (!def) throw new ApiError(422, 'VALIDATION_ERROR', 'Unknown importer', [{ field: 'importer', message: 'Choose a data source' }]);
  const file = req.file;
  if (!file?.buffer?.length) throw new ApiError(422, 'VALIDATION_ERROR', 'Choose a file to import', [{ field: 'file', message: 'Choose a file' }]);
  const format = detectFormat(file.buffer);
  if (!format || !def.formats.includes(format)) throw new ApiError(415, 'UNSUPPORTED_FILE', `Upload the ${def.formats.join(' or ').toUpperCase()} file from the source`);
  const key = `imports/${randomBytes(16).toString('hex')}.${format}`;
  const full = path.join(env.uploadDir, key);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, file.buffer, { flag: 'wx', mode: 0o600 });
  // Check the columns now, so an admin learns about a wrong file immediately rather than from a failed job.
  try {
    await readRows(full, format, def);
  } catch (err) {
    await fs.rm(full, { force: true });
    throw err;
  }
  const job = await prisma.collegeImportJob.create({
    data: {
      importer: def.id,
      sourceName: def.sourceName,
      sourceUrl: def.sourceUrl,
      fileName: path.basename(file.originalname).replace(/[^\w.\- ()]/g, '_').slice(-200) || 'upload',
      fileKey: key,
      fileSha256: createHash('sha256').update(file.buffer).digest('hex'),
      sourceDataDate: input.sourceDataDate,
      fullSnapshot: input.fullSnapshot,
      startedById: req.user!.id,
    },
  });
  await audit(actorFrom(req), 'directory.import_queued', { type: 'college_import', id: job.id }, req, { importer: def.id, file: job.fileName });
  kickImports();
  return toJob(J(job));
}

export async function listImportJobs({ page, limit }: { page: number; limit: number }) {
  const [items, total] = await Promise.all([prisma.collegeImportJob.findMany({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * limit, take: limit }), prisma.collegeImportJob.count()]);
  return { items: items.map((j) => toJob(J(j))), meta: pageMeta(page, limit, total) };
}

export async function importJob(id: string) {
  const j = isObjectId(id) ? await prisma.collegeImportJob.findUnique({ where: { id } }) : null;
  if (!j) throw ApiError.notFound('Import not found');
  return toJob(J(j));
}

// Failed or interrupted jobs continue from their last checkpoint.
export async function retryImportJob(id: string, req: Request) {
  const r = isObjectId(id) ? await prisma.collegeImportJob.updateMany({ where: { id, status: { in: ['failed', 'interrupted'] } }, data: { status: 'queued', failure: '' } }) : { count: 0 };
  if (r.count !== 1) throw new ApiError(409, 'NOT_RETRYABLE', 'Only a failed or interrupted import can be retried');
  const j = (await prisma.collegeImportJob.findUnique({ where: { id } }))!;
  await audit(actorFrom(req), 'directory.import_retried', { type: 'college_import', id }, req, { from: j.checkpoint });
  kickImports();
  return toJob(J(j));
}

// ---- Running ----

const pickInstitutionFields = (v: Institution) => ({
  name: v.name,
  type: v.type,
  ownership: v.ownership,
  category: v.category,
  subtype: v.subtype,
  state: v.state,
  district: v.district,
  areaType: v.areaType,
  yearEstablished: v.yearEstablished,
  affiliatedUniversity: v.affiliatedUniversity,
});
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const slugFor = (v: Institution) => `${slugify(v.name).slice(0, 60).replace(/-+$/, '')}-${(v.aisheCode ?? createHash('sha1').update(normalizeName(v.name) + v.state).digest('hex').slice(0, 8)).toLowerCase()}`;

type Counts = { processed: number; created: number; updated: number; unchanged: number; skipped: number; rejected: number; duplicates: number; conflicts: number };

async function processBatch(job: Lean, rows: Array<{ row: number; value: Institution }>, places: LocationCache, now: Date, counts: Counts) {
  const codes = rows.map((r) => r.value.aisheCode).filter(Boolean) as string[];
  const existing = new Map((await prisma.college.findMany({ where: { aisheCode: { in: codes } } })).map((c) => [c.aisheCode as string, c as unknown as Lean]));
  // Possible duplicates for new institutions: same name and state, but no AISHE code (e.g. added by hand).
  const fresh = rows.filter((r) => !existing.has(r.value.aisheCode!));
  const lookalikes = fresh.length ? await prisma.college.findMany({ where: { normalizedName: { in: fresh.map((r) => normalizeName(r.value.name)) }, aisheCode: null }, select: { id: true, normalizedName: true, state: true }, orderBy: { id: 'asc' } }) : [];
  const inserts: Prisma.CollegeCreateManyInput[] = [];
  const updates: Array<{ id: string; data: Prisma.CollegeUncheckedUpdateInput }> = [];
  const reviews: Array<{ kind: string; collegeId: string; otherCollegeId: string | null; field: string; currentValue?: unknown; incomingValue?: unknown; reason: string; jobId: string }> = [];
  const source = { sourceName: job.sourceName, sourceUrl: job.sourceUrl, sourceImporter: job.importer, sourceLastSeenAt: now, sourceJobId: job._id };
  for (const { value } of rows) {
    const locationIds = await places.place(value.state, value.district);
    const current = existing.get(value.aisheCode!);
    if (!current) {
      const twin = lookalikes.find((l) => l.normalizedName === normalizeName(value.name) && l.state === value.state);
      const id = newId();
      inserts.push({
        id,
        ...(pickInstitutionFields(value) as Omit<Prisma.CollegeCreateManyInput, 'slug'>),
        aisheCode: value.aisheCode,
        slug: slugFor(value),
        normalizedName: normalizeName(value.name),
        // Basic listings are public at once, unless they may duplicate an existing record.
        status: twin ? 'needs_review' : 'published',
        listingLevel: 'basic',
        locationIds,
        ...source,
        sourceFirstImportedAt: now,
        sourceLastSyncedAt: now,
      });
      counts.created += 1;
      if (twin) {
        counts.duplicates += 1;
        reviews.push({ kind: 'possible_duplicate', collegeId: id, otherCollegeId: twin.id, field: '', reason: 'Same name and state as an existing record without an AISHE code', jobId: job._id });
      }
      continue;
    }
    const incoming = pickInstitutionFields(value);
    const set: Record<string, unknown> = {};
    for (const field of IMPORTABLE_FIELDS) {
      const next = incoming[field];
      if (same(current[field], next)) continue;
      if ((current.lockedFields ?? []).includes(field)) {
        // An admin verified this field: keep it and ask for a decision.
        counts.conflicts += 1;
        reviews.push({ kind: 'field_conflict', collegeId: current.id, otherCollegeId: null, field, currentValue: current[field] ?? null, incomingValue: next ?? null, reason: `${job.sourceName} has a different value`, jobId: job._id });
      } else set[field] = next;
    }
    if (Object.keys(set).length) {
      if (set.name) set.normalizedName = normalizeName(String(set.name));
      if (set.state || set.district) set.locationIds = locationIds;
      updates.push({ id: current.id, data: { ...set, ...source, sourceLastSyncedAt: now } as Prisma.CollegeUncheckedUpdateInput });
      counts.updated += 1;
    } else {
      updates.push({ id: current.id, data: source });
      counts.unchanged += 1;
    }
  }
  // The whole batch is saved together, so a checkpoint never covers half a batch.
  await prisma.$transaction(
    async (tx) => {
      if (inserts.length) await tx.college.createMany({ data: inserts });
      for (const u of updates) await tx.college.update({ where: { id: u.id }, data: u.data });
      for (const r of reviews) {
        // One open item per college/kind/field; a repeat import refreshes it instead of adding another.
        const data = { kind: r.kind, collegeId: r.collegeId, otherCollegeId: r.otherCollegeId, field: r.field, currentValue: (r.currentValue ?? null) as Prisma.InputJsonValue, incomingValue: (r.incomingValue ?? null) as Prisma.InputJsonValue, reason: r.reason, jobId: r.jobId };
        const open = await tx.directoryReviewItem.findFirst({ where: { collegeId: r.collegeId, kind: r.kind, field: r.field, otherCollegeId: r.otherCollegeId, status: 'open' }, select: { id: true } });
        if (open) await tx.directoryReviewItem.update({ where: { id: open.id }, data });
        else await tx.directoryReviewItem.create({ data });
      }
    },
    { timeout: 120_000 },
  );
}

async function withRetry<T>(fn: () => Promise<T>, label: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const transient = /P1001|P1002|P1017|P2024|ECONNRESET|ETIMEDOUT|Connection terminated|timed out/i.test(`${(err as { code?: string }).code ?? ''} ${(err as Error).name} ${(err as Error).message}`);
      if (!transient || attempt >= 3) throw err;
      logger.warn({ label, attempt }, 'Import step failed temporarily; retrying');
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
}

export async function runImportJob(jobId: string) {
  const job = J((await prisma.collegeImportJob.findUnique({ where: { id: jobId } }))!);
  const def = importerById(job.importer)!;
  const now = new Date();
  const counts: Counts = { processed: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, duplicates: 0, conflicts: 0, ...(job.counts ?? {}) };
  const rowErrors: Array<{ row: number; code: string; message: string }> = [...(job.rowErrors ?? [])];
  const format = job.fileKey.endsWith('.xlsx') ? 'xlsx' : 'csv';
  const { rows, rowNumbers } = await readRows(path.join(env.uploadDir, job.fileKey), format, def);
  await prisma.collegeImportJob.update({ where: { id: job._id }, data: { totalRows: rows.length } });
  const places = new LocationCache();
  const seen = new Set<string>();
  for (let start = job.checkpoint; start < rows.length; start += BATCH) {
    const batch: Array<{ row: number; value: Institution }> = [];
    rows.slice(start, start + BATCH).forEach((raw, i) => {
      const rowNumber = rowNumbers[start + i]!;
      counts.processed += 1;
      if (Object.values(raw).every((v) => !String(v).trim())) {
        counts.skipped += 1;
        return;
      }
      const parsed = def.parse(raw);
      if (!parsed.ok) {
        counts.rejected += 1;
        if (rowErrors.length < MAX_ROW_ERRORS) rowErrors.push({ row: rowNumber, code: parsed.code, message: parsed.message });
        return;
      }
      // The same code twice in one file: keep the first, report the rest.
      if (parsed.value.aisheCode && seen.has(parsed.value.aisheCode)) {
        counts.skipped += 1;
        if (rowErrors.length < MAX_ROW_ERRORS) rowErrors.push({ row: rowNumber, code: 'DUPLICATE_IN_FILE', message: `${parsed.value.aisheCode} appears more than once` });
        return;
      }
      if (parsed.value.aisheCode) seen.add(parsed.value.aisheCode);
      batch.push({ row: rowNumber, value: parsed.value });
    });
    await withRetry(() => processBatch(job, batch, places, now, counts), 'batch');
    // Checkpoint: a restart continues from here.
    await prisma.collegeImportJob.update({ where: { id: job._id }, data: { checkpoint: Math.min(start + BATCH, rows.length), counts, rowErrors } });
  }
  // Records of this source missing from a full snapshot are reported (never deleted).
  const missing = job.fullSnapshot ? await prisma.college.count({ where: { sourceImporter: def.id, sourceLastSeenAt: { lt: job.createdAt } } }) : 0;
  return { counts, rowErrors, missing };
}

let running = false;
let again = false;

// Runs queued imports one at a time (also guarded across servers by the unique "lock" index).
export async function processImportQueue() {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      for (;;) {
        let job: Lean | null = null;
        try {
          // The oldest queued job; the unique lock index allows only one running import across all servers.
          const [claimed] = await prisma.$queryRaw<Array<{ id: string }>>`
            UPDATE college_import_jobs SET status = 'running', lock = ${LOCK}, "startedAt" = now(), attempts = attempts + 1, "updatedAt" = now()
            WHERE id = (SELECT id FROM college_import_jobs WHERE status = 'queued' ORDER BY "createdAt", id LIMIT 1 FOR UPDATE SKIP LOCKED)
            RETURNING id`;
          job = claimed ? J((await prisma.collegeImportJob.findUnique({ where: { id: claimed.id } }))!) : null;
        } catch (err) {
          if (isUniqueViolation(err) || /import_single_runner|23505/.test(String((err as Error).message))) break; // another import is running
          throw err;
        }
        if (!job) break;
        try {
          const { counts, rowErrors, missing } = await runImportJob(job._id);
          const status = counts.rejected > 0 ? 'completed_with_errors' : 'completed';
          await prisma.collegeImportJob.update({ where: { id: job._id }, data: { status, lock: null, finishedAt: new Date(), counts, rowErrors, failure: missing ? `${missing} earlier record(s) from this source were not in this file (kept, marked as not seen).` : '' } });
          await notifyAdmins(job, status, counts);
        } catch (err) {
          logger.error({ err: { name: (err as Error).name, message: (err as Error).message }, job: job._id }, 'College import failed');
          await prisma.collegeImportJob.update({ where: { id: job._id }, data: { status: 'failed', lock: null, finishedAt: new Date(), failure: err instanceof ApiError ? err.message : 'The import stopped because of an unexpected error. Already imported batches are kept; retry to continue.' } });
          await notifyAdmins(job, 'failed');
        }
        invalidateDirectoryCache();
      }
    } while (again);
  } finally {
    running = false;
  }
}

export function kickImports() {
  if (env.isTest) return;
  setImmediate(() => void processImportQueue().catch((err: Error) => logger.error({ err: { message: err.message } }, 'Import queue error')));
}

// After a restart, a job left "running" was interrupted: release it so it can be retried from its checkpoint.
export async function recoverInterruptedImports() {
  const r = await prisma.collegeImportJob.updateMany({ where: { status: 'running' }, data: { status: 'interrupted', lock: null, failure: 'The server restarted during this import. Retry to continue from the last checkpoint.' } });
  if (r.count) logger.warn({ count: r.count }, 'Marked interrupted college imports');
}

// Emails catalogue admins when an import fails, or when it changes many records (a material source change).
async function notifyAdmins(job: Lean, status: string, counts?: Counts) {
  const material = counts && counts.processed > 0 && (counts.updated + counts.created) / counts.processed > 0.05;
  if (status === 'completed' && !material) return;
  const admins = await prisma.user.findMany({ where: { role: 'admin', status: 'active', permissions: { has: 'catalog.manage' } }, select: { email: true, name: true } });
  const summary = status === 'failed' ? 'failed' : counts ? `${counts.created} new, ${counts.updated} updated, ${counts.rejected} rejected, ${counts.conflicts} conflicts, ${counts.duplicates} possible duplicates` : status;
  for (const a of admins) {
    await safeEmail({ to: a.email, template: 'import_report', params: { name: a.name, source: job.sourceName, file: job.fileName, status, summary, link: frontendLink('/admin/college-data') }, dedupeKey: `import:${job._id}:${status}:${a.email}` });
  }
}
