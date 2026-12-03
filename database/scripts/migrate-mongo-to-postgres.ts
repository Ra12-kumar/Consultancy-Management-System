// Copies every record from this project's MongoDB database into the PostgreSQL (Neon) schema
// (`npm run db:migrate-to-postgres`). See docs/POSTGRES_MIGRATION_PLAN.md.
//
// Safety
// - MongoDB is only READ. Nothing in it is changed or deleted.
// - Target: POSTGRES_MIGRATION_URL, or else DIRECT_URL (Neon's direct, non-pooled connection). The schema must
//   already exist (`npx prisma migrate deploy` in backend/).
// - Everything runs in ONE transaction: on any error nothing is written.
// - Re-running is safe: rows are matched on their id and updated, never duplicated (append-only tables are only
//   inserted once). Child lists (an enquiry's courses, documents …) are replaced with MongoDB's current list.
// - Validation: a reference to a record that does not exist is an error for required links and is cleared (and
//   reported) for optional ones. Values the database refuses (CHECK constraints) stop the run with the table and id.
// - Verification after copying: record counts per table, every child list, and every password hash are compared
//   with MongoDB. Output names tables and counts only, never personal data or connection strings.
//
// --dry-run  copies and verifies, then rolls the transaction back (nothing is kept).
import crypto from 'node:crypto';
import '../../backend/src/config/env.js';
import { MongoClient, ObjectId, type Db, type Document } from 'mongodb';
import pg from 'pg';

const DRY_RUN = process.argv.includes('--dry-run');

type Row = Record<string, unknown>;
type Doc = Document & { _id: ObjectId | string };

// ---------------------------------------------------------------- value helpers

const id = (v: unknown): string | null => (v == null ? null : v instanceof ObjectId ? v.toHexString() : String(v));
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => id(x)!).filter(Boolean) : []);
const date = (v: unknown): Date | null => (v == null ? null : v instanceof Date ? v : new Date(v as string));
const str = (v: unknown, fallback = ''): string => (v == null ? fallback : String(v));
const num = (v: unknown): number | null => (v == null || v === '' ? null : Number(v));
const bool = (v: unknown, fallback = false): boolean => (v == null ? fallback : Boolean(v));
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x) => x != null).map(String) : []);
// Plain JSON for JSONB columns: ObjectIds become hex strings, dates ISO strings.
const json = (v: unknown): unknown =>
  v == null ? null : JSON.parse(JSON.stringify(v, (_k, x) => (x instanceof ObjectId ? x.toHexString() : x && typeof x === 'object' && x._bsontype === 'ObjectId' ? String(x) : x)));
const created = (d: Doc) => date(d.createdAt) ?? (d._id instanceof ObjectId ? d._id.getTimestamp() : new Date());
const stamps = (d: Doc) => ({ createdAt: created(d), updatedAt: date(d.updatedAt) ?? created(d) });

// ---------------------------------------------------------------- reference validation

const problems: string[] = [];
let known = new Map<string, Set<string>>();
function ref(table: string, value: unknown, where: string, required: boolean): string | null {
  const v = id(value);
  if (v == null) {
    if (required) problems.push(`${where}: required link to ${table} is empty`);
    return null;
  }
  if (known.get(table)?.has(v)) return v;
  if (required) problems.push(`${where}: links to a ${table} record that does not exist (${v})`);
  else warnings.push(`${where}: optional link to missing ${table} record cleared`);
  return null;
}
const warnings: string[] = [];

// ---------------------------------------------------------------- writing

const quote = (c: string) => `"${c.replace(/"/g, '""')}"`;
async function upsert(db: pg.PoolClient, table: string, rows: Row[], key: string[], mode: 'update' | 'nothing' = 'update') {
  if (!rows.length) return;
  const cols = Object.keys(rows[0]!);
  for (let i = 0; i < rows.length; i += 200) {
    const batch = rows.slice(i, i + 200);
    const params: unknown[] = [];
    const values = batch.map((r) => `(${cols.map((c) => {
      // JSONB values arrive as JSON text (asJsonb); string lists go as PostgreSQL arrays; dates as timestamps.
      params.push(r[c]);
      return `$${params.length}`;
    }).join(', ')})`);
    const update = cols.filter((c) => !key.includes(c));
    const conflict = mode === 'nothing' || !update.length ? 'DO NOTHING' : `DO UPDATE SET ${update.map((c) => `${quote(c)} = EXCLUDED.${quote(c)}`).join(', ')}`;
    const sql = `INSERT INTO ${quote(table)} (${cols.map(quote).join(', ')}) VALUES ${values.join(', ')} ON CONFLICT (${key.map(quote).join(', ')}) ${conflict}`;
    try {
      await db.query(sql, params);
    } catch (err) {
      const e = err as { message: string; detail?: string; constraint?: string };
      // Find the offending row for a precise message (by id only).
      throw new Error(`${table}: ${e.message}${e.constraint ? ` [${e.constraint}]` : ''} (rows ${i + 1}-${i + batch.length}: ${batch.map((r) => r.id ?? key.map((k) => r[k]).join('/')).slice(0, 5).join(', ')}${batch.length > 5 ? ', …' : ''})`);
    }
  }
}
// Replaces a parent's child rows with MongoDB's list (keeps re-runs exact, never duplicates).
async function replaceChildren(db: pg.PoolClient, table: string, parentCol: string, parentIds: string[], rows: Row[], key: string[]) {
  if (parentIds.length) await db.query(`DELETE FROM ${quote(table)} WHERE ${quote(parentCol)} = ANY($1::text[])`, [parentIds]);
  await upsert(db, table, rows, key, 'nothing');
}

// JSONB columns are written as JSON text; text[] columns as arrays. Columns listed here are JSONB even when the
// value is an array (e.g. accreditations), so they are serialised instead of sent as PostgreSQL arrays.
const JSONB = new Set(['academic', 'marks', 'preferences', 'metadata', 'social', 'accreditations', 'contact', 'affiliatedUniversity', 'components', 'discount', 'studentSnapshot', 'feeEstimates', 'meta', 'preliminary', 'history', 'thread', 'organisation', 'faqs', 'revisions', 'params', 'counts', 'rowErrors', 'currentValue', 'incomingValue']);
const asJsonb = (r: Row): Row => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, JSONB.has(k) ? (v == null ? null : JSON.stringify(json(v))) : v]));

// ---------------------------------------------------------------- mapping, collection by collection

async function all(m: Db, name: string): Promise<Doc[]> {
  return (await m.collection(name).find().sort({ _id: 1 }).toArray()) as Doc[];
}

async function main() {
  const mongoUri = process.env.MONGODB_URI;
  const pgUri = process.env.POSTGRES_MIGRATION_URL ?? process.env.DIRECT_URL;
  if (!mongoUri) throw new Error('MONGODB_URI is not set');
  if (!pgUri) throw new Error('Set DIRECT_URL (Neon direct connection) in .env, or POSTGRES_MIGRATION_URL');
  const mongo = new MongoClient(mongoUri);
  await mongo.connect();
  const pool = new pg.Pool({ connectionString: pgUri, max: 1 });
  const db = await pool.connect();
  const expected = new Map<string, number>();
  try {
    const m = mongo.db();
    console.error(`Source: MongoDB "${m.databaseName}" (read only). Target: PostgreSQL${DRY_RUN ? ' (dry run: rolled back at the end)' : ''}.`);
    const c = Object.fromEntries(await Promise.all(['users', 'studentprofiles', 'sessions', 'authtokens', 'emailOtps', 'invitecodes', 'auditLogs', 'locations', 'courses', 'collegeImportJobs', 'colleges', 'storedFiles', 'collegecourses', 'collegefees', 'shortlists', 'savedcomparisons', 'counters', 'enquiries', 'enquiryEvents', 'admissionApplications', 'counsellingAppointments', 'callbackleads', 'scholarships', 'scholarshipApplications', 'feedback', 'dataRequests', 'siteSettings', 'emailTemplateOverrides', 'contentPages', 'announcements', 'payments', 'emailDeliveryLogs', 'directoryReviewItems'].map(async (n) => [n, await all(m, n)] as const)));
    const listed = (await m.listCollections().toArray()).map((x) => x.name).filter((n) => !n.startsWith('system.'));
    const unmapped = listed.filter((n) => !(n in c));
    if (unmapped.length) throw new Error(`MongoDB collections with no PostgreSQL table: ${unmapped.join(', ')}`);
    known = new Map([
      ['users', c.users!], ['locations', c.locations!], ['courses', c.courses!], ['college_import_jobs', c.collegeImportJobs!], ['colleges', c.colleges!],
      ['stored_files', c.storedFiles!], ['college_courses', c.collegecourses!], ['enquiries', c.enquiries!], ['scholarships', c.scholarships!],
    ].map(([t, docs]) => [t as string, new Set((docs as Doc[]).map((d) => id(d._id)!))]));
    const U = (v: unknown, w: string, req = false) => ref('users', v, w, req);

    await db.query('BEGIN');

    // 1. accounts (photo set in pass 2)
    const users = c.users!.map((d) => ({ id: id(d._id), name: str(d.name), email: str(d.email).trim().toLowerCase(), mobile: d.mobile ?? null, passwordHash: d.passwordHash ?? null, role: str(d.role, 'student'), permissions: strings(d.permissions), emailVerifiedAt: date(d.emailVerifiedAt), status: str(d.status, 'active'), passwordChangedAt: date(d.passwordChangedAt), termsAcceptedAt: date(d.termsAcceptedAt), termsVersion: d.termsVersion ?? null, failedLogins: num(d.failedLogins) ?? 0, lockedUntil: date(d.lockedUntil), lastLoginAt: date(d.lastLoginAt), photoFileId: null, anonymisedAt: date(d.anonymisedAt), mfaEnabled: bool(d.mfa?.enabled), mfaSecret: d.mfa?.secret ?? null, mfaPendingSecret: d.mfa?.pendingSecret ?? null, mfaRecoveryHashes: strings(d.mfa?.recoveryHashes), mfaLastStep: num(d.mfa?.lastStep) ?? 0, ...stamps(d) }));
    await upsert(db, 'users', users, ['id']);
    const w = (t: string, d: Doc) => `${t} ${id(d._id)}`;
    await upsert(db, 'student_profiles', c.studentprofiles!.map((d) => asJsonb({ id: id(d._id), userId: U(d.user, w('student_profiles', d), true), city: str(d.personal?.city), state: str(d.personal?.state), guardianName: str(d.personal?.guardianName), guardianPhone: str(d.personal?.guardianPhone), preferredContact: str(d.personal?.preferredContact, 'email'), academic: d.academic ?? {}, marks: d.marks ?? {}, preferences: d.preferences ?? {}, ...stamps(d) })), ['id']);
    await upsert(db, 'sessions', c.sessions!.map((d) => ({ id: id(d._id), tokenHash: d.tokenHash, userId: U(d.user, w('sessions', d), true), expiresAt: date(d.expiresAt), absoluteExpiresAt: date(d.absoluteExpiresAt), lastSeenAt: date(d.lastSeenAt), userAgent: str(d.userAgent).slice(0, 300), ip: str(d.ip), ...stamps(d) })), ['id']);
    await upsert(db, 'auth_tokens', c.authtokens!.map((d) => ({ id: id(d._id), type: d.type, userId: U(d.user, w('auth_tokens', d), true), tokenHash: d.tokenHash, expiresAt: date(d.expiresAt), usedAt: date(d.usedAt), ...stamps(d) })), ['id']);
    await upsert(db, 'email_otps', c.emailOtps!.map((d) => ({ id: id(d._id), userId: U(d.user, w('email_otps', d), true), purpose: d.purpose, codeHash: d.codeHash, expiresAt: date(d.expiresAt), attempts: num(d.attempts) ?? 0, usedAt: date(d.usedAt), lastSentAt: date(d.lastSentAt), sendWindowStart: date(d.sendWindowStart), sendsInWindow: num(d.sendsInWindow) ?? 1, ...stamps(d) })), ['id']);
    await upsert(db, 'invite_codes', c.invitecodes!.map((d) => ({ id: id(d._id), codeHash: d.codeHash, hint: d.hint, role: d.role, permissions: strings(d.permissions), email: d.email ?? null, note: str(d.note), expiresAt: date(d.expiresAt), usedAt: date(d.usedAt), usedById: U(d.usedBy, w('invite_codes', d)), revokedAt: date(d.revokedAt), createdById: U(d.createdBy, w('invite_codes', d)), createdByLabel: str(d.createdByLabel), ...stamps(d) })), ['id']);
    await upsert(db, 'audit_logs', c.auditLogs!.map((d) => asJsonb({ id: id(d._id), actorUserId: id(d.actor?.user), actorRole: str(d.actor?.role, 'system'), actorLabel: str(d.actor?.label, 'System'), action: d.action, targetType: d.target?.type ?? null, targetId: d.target?.id == null ? null : String(d.target.id), ip: str(d.ip), requestId: str(d.requestId), metadata: d.metadata ?? null, createdAt: created(d) })), ['id'], 'nothing');

    // 2. catalogue
    await upsert(db, 'locations', c.locations!.map((d) => ({ id: id(d._id), name: d.name, slug: d.slug, kind: d.kind, isActive: bool(d.isActive, true), sortOrder: num(d.sortOrder) ?? 100, ...stamps(d) })), ['id']);
    await replaceChildren(db, 'location_parents', 'locationId', c.locations!.map((d) => id(d._id)!), c.locations!.flatMap((d) => ids(d.parents).map((p, position) => ({ locationId: id(d._id), parentId: ref('locations', p, w('locations', d), true), position }))), ['locationId', 'parentId']);
    await upsert(db, 'courses', c.courses!.map((d) => ({ id: id(d._id), name: d.name, slug: d.slug, level: d.level, category: str(d.category), typicalDurationMonths: num(d.typicalDurationMonths), isActive: bool(d.isActive, true), sortOrder: num(d.sortOrder) ?? 100, ...stamps(d) })), ['id']);
    await upsert(db, 'college_import_jobs', c.collegeImportJobs!.map((d) => asJsonb({ id: id(d._id), importer: str(d.importer), sourceName: d.sourceName, sourceUrl: str(d.sourceUrl), fileName: d.fileName, fileKey: d.fileKey, fileSha256: d.fileSha256, sourceDataDate: date(d.sourceDataDate), fullSnapshot: bool(d.fullSnapshot, true), status: str(d.status, 'queued'), lock: d.lock ?? null, startedAt: date(d.startedAt), finishedAt: date(d.finishedAt), attempts: num(d.attempts) ?? 0, checkpoint: num(d.checkpoint) ?? 0, totalRows: num(d.totalRows) ?? 0, counts: d.counts ?? {}, rowErrors: d.rowErrors ?? [], failure: str(d.failure), startedById: U(d.startedBy, w('college_import_jobs', d), true), ...stamps(d) })), ['id']);
    await upsert(db, 'colleges', c.colleges!.map((d) => asJsonb({
      id: id(d._id), name: d.name, slug: d.slug, type: d.type, status: str(d.status, 'draft'), locationId: ref('locations', d.location, w('colleges', d), false), city: str(d.city), state: str(d.state), address: str(d.address), website: str(d.website), logoUrl: str(d.logoUrl), logoFileId: null, brochureFileId: null,
      social: d.social ?? {}, admissionInfo: str(d.admissionInfo), coverUrl: str(d.coverUrl), about: str(d.about), accreditations: d.accreditations ?? [], approvals: strings(d.approvals), admissionProcess: str(d.admissionProcess), campusInfo: str(d.campusInfo), placementInfo: str(d.placementInfo), placementVerified: bool(d.placementVerified), contact: d.contact ?? {}, featured: bool(d.featured), featuredRank: num(d.featuredRank), primaryImageId: id(d.primaryImage),
      applicationUrl: str(d.applicationUrl), eligibility: str(d.eligibility), entranceExams: strings(d.entranceExams), facilities: strings(d.facilities), highlights: strings(d.highlights), academicSession: str(d.academicSession), admissionDeadline: date(d.admissionDeadline), lastVerifiedAt: date(d.lastVerifiedAt), verificationSource: str(d.verificationSource), isSample: bool(d.isSample),
      aisheCode: d.aisheCode ?? null, category: d.category ?? null, ownership: d.ownership ?? null, subtype: str(d.subtype), district: str(d.district), postalCode: str(d.postalCode), areaType: d.areaType ?? null, yearEstablished: num(d.yearEstablished), affiliatedUniversity: d.affiliatedUniversity ?? {}, geoLat: num(d.geo?.lat), geoLng: num(d.geo?.lng), aliases: strings(d.aliases), regulator: str(d.regulator), hostelAvailable: d.hostelAvailable ?? null, listingLevel: str(d.listingLevel, 'detailed'),
      sourceName: str(d.source?.name), sourceUrl: str(d.source?.url), sourceImporter: str(d.source?.importer), sourceFirstImportedAt: date(d.source?.firstImportedAt), sourceLastSyncedAt: date(d.source?.lastSyncedAt), sourceLastSeenAt: date(d.source?.lastSeenAt), sourceJobId: ref('college_import_jobs', d.source?.job, w('colleges', d), false),
      lockedFields: strings(d.lockedFields), verificationNotes: str(d.verificationNotes), normalizedName: str(d.normalizedName), locationIds: ids(d.locationIds), courseIds: ids(d.courseIds), feeMinTotalMinor: num(d.feeSummary?.minTotalMinor), feeMaxTotalMinor: num(d.feeSummary?.maxTotalMinor), feeMinAnnualMinor: num(d.feeSummary?.minAnnualMinor), feeMaxAnnualMinor: num(d.feeSummary?.maxAnnualMinor), feeCurrency: str(d.feeSummary?.currency, 'INR'), ...stamps(d),
    })), ['id']);
    await upsert(db, 'stored_files', c.storedFiles!.map((d) => ({ id: id(d._id), ownerId: U(d.owner, w('stored_files', d), true), kind: d.kind, enquiryId: null, documentId: id(d.documentId), key: d.key, originalName: str(d.originalName), mime: d.mime, size: num(d.size), sha256: d.sha256, uploadedById: U(d.uploadedBy, w('stored_files', d), true), createdAt: created(d) })), ['id']);
    const F = (v: unknown, where: string, req = false) => ref('stored_files', v, where, req);
    await replaceChildren(db, 'college_images', 'collegeId', c.colleges!.map((d) => id(d._id)!), c.colleges!.flatMap((d) => (Array.isArray(d.images) ? d.images : []).map((img: Document, position: number) => ({ id: id(img._id) ?? new ObjectId().toHexString(), collegeId: id(d._id), fileId: F(img.file, w('colleges.images', d), true), alt: str(img.alt), position }))), ['id']);
    await upsert(db, 'college_courses', c.collegecourses!.map((d) => ({ id: id(d._id), collegeId: ref('colleges', d.college, w('college_courses', d), true), courseId: ref('courses', d.course, w('college_courses', d), true), specialization: str(d.specialization), durationMonths: num(d.durationMonths), seats: num(d.seats), eligibilityText: str(d.eligibilityText), minPercentage: num(d.minPercentage), entranceExams: strings(d.entranceExams), applicationDeadline: date(d.applicationDeadline), admissionProcess: str(d.admissionProcess), status: str(d.status, 'active'), description: str(d.description), mode: str(d.mode, 'offline'), minQualification: d.minQualification ?? null, imageFileId: null, brochureFileId: null, ...stamps(d) })), ['id']);
    known.set('college_courses', new Set(c.collegecourses!.map((d) => id(d._id)!)));
    await upsert(db, 'college_fees', c.collegefees!.map((d) => asJsonb({ id: id(d._id), collegeCourseId: ref('college_courses', d.collegeCourse, w('college_fees', d), true), collegeId: ref('colleges', d.college, w('college_fees', d), true), courseId: ref('courses', d.course, w('college_fees', d), true), academicYear: d.academicYear, intake: str(d.intake), currency: str(d.currency, 'INR'), components: d.components ?? [], consultancyServiceChargeMinor: num(d.consultancyServiceChargeMinor) ?? 0, discount: d.discount ?? null, paymentSchedule: str(d.paymentSchedule), notes: str(d.notes), effectiveFrom: date(d.effectiveFrom), lastVerifiedAt: date(d.lastVerifiedAt), sourceRef: str(d.sourceRef), status: str(d.status, 'draft'), version: num(d.version), durationMonths: num(d.durationMonths), officialTotalMinor: num(d.officialTotalMinor), annualOfficialMinor: num(d.annualOfficialMinor), hostelAnnualMinor: num(d.hostelAnnualMinor), overallEstimateMinor: num(d.overallEstimateMinor), createdById: U(d.createdBy, w('college_fees', d)), publishedById: U(d.publishedBy, w('college_fees', d)), publishedAt: date(d.publishedAt), ...stamps(d) })), ['id']);
    await upsert(db, 'shortlists', c.shortlists!.map((d) => ({ id: id(d._id), studentId: U(d.student, w('shortlists', d), true), collegeId: ref('colleges', d.college, w('shortlists', d), true), note: str(d.note), ...stamps(d) })), ['id']);
    await upsert(db, 'saved_comparisons', c.savedcomparisons!.map((d) => ({ id: id(d._id), studentId: U(d.student, w('saved_comparisons', d), true), name: d.name, courseId: ref('courses', d.course, w('saved_comparisons', d), false), ...stamps(d) })), ['id']);
    await replaceChildren(db, 'saved_comparison_colleges', 'comparisonId', c.savedcomparisons!.map((d) => id(d._id)!), c.savedcomparisons!.flatMap((d) => ids(d.colleges).map((col, position) => ({ comparisonId: id(d._id), collegeId: ref('colleges', col, w('saved_comparisons', d), true), position }))), ['comparisonId', 'collegeId']);

    // 3. enquiries
    await upsert(db, 'counters', c.counters!.map((d) => ({ id: String(d._id), seq: num(d.seq) ?? 0 })), ['id']);
    await upsert(db, 'enquiries', c.enquiries!.map((d) => {
      const p = d.preferences ?? {};
      const cb = d.callbackRequest;
      return asJsonb({
        id: id(d._id), reference: d.reference, studentId: U(d.student, w('enquiries', d), true), status: str(d.status, 'NEW'), studentSnapshot: d.studentSnapshot ?? {}, studentState: str(d.studentSnapshot?.state), studentCity: str(d.studentSnapshot?.city),
        specialization: str(p.specialization), institutionTypes: strings(p.institutionTypes), budgetMinor: num(p.budgetMinor), hostel: bool(p.hostel), scholarship: bool(p.scholarship), admissionYear: num(p.admissionYear), intake: str(p.intake), country: str(p.country), entranceExamNotes: str(p.entranceExamNotes), counsellingRequest: str(p.counsellingRequest),
        feeEstimates: d.feeEstimates ?? [], assignedToId: U(d.assignedTo, w('enquiries', d)), followUpAt: date(d.followUpAt), studentMessage: str(d.studentMessage), lastActivityAt: date(d.lastActivityAt) ?? created(d), idempotencyKey: d.idempotencyKey, source: str(d.source, 'direct'), campaign: str(d.campaign), callbackTime: str(d.callbackTime, 'any'),
        callbackKind: cb?.kind ?? null, callbackPreferredDate: date(cb?.preferredDate), callbackSlot: cb ? str(cb.slot, 'any') : null, callbackMode: cb ? str(cb.mode, 'phone') : null, callbackNote: cb ? str(cb.note) : null, callbackRequestedAt: date(cb?.requestedAt), callbackHandledAt: date(cb?.handledAt), lastContactAt: date(d.lastContactAt), ...stamps(d),
      });
    }), ['id']);
    const enquiryIds = c.enquiries!.map((d) => id(d._id)!);
    const links = (field: string, table: string, col: string) => c.enquiries!.flatMap((d) => ids(d.preferences?.[field]).map((x, position) => ({ enquiryId: id(d._id), [col]: ref(table, x, w(`enquiries.preferences.${field}`, d), true), position })));
    await replaceChildren(db, 'enquiry_courses', 'enquiryId', enquiryIds, links('courses', 'courses', 'courseId'), ['enquiryId', 'courseId']);
    await replaceChildren(db, 'enquiry_colleges', 'enquiryId', enquiryIds, links('colleges', 'colleges', 'collegeId'), ['enquiryId', 'collegeId']);
    await replaceChildren(db, 'enquiry_locations', 'enquiryId', enquiryIds, links('locations', 'locations', 'locationId'), ['enquiryId', 'locationId']);
    const docs = c.enquiries!.flatMap((d) => (Array.isArray(d.documents) ? d.documents : []).map((x: Document, position: number) => ({ doc: x, row: { id: id(x._id), enquiryId: id(d._id), position, name: str(x.name), status: str(x.status, 'requested'), note: str(x.note), requestedAt: date(x.requestedAt) ?? created(d), receivedAt: date(x.receivedAt) } })));
    await replaceChildren(db, 'enquiry_documents', 'enquiryId', enquiryIds, docs.map((x) => x.row), ['id']);
    await upsert(db, 'enquiry_document_files', docs.flatMap(({ doc, row }) => ids(doc.files).map((f, position) => ({ documentId: row.id, fileId: F(f, `enquiry document ${String(row.id)}`, true), position }))), ['documentId', 'fileId'], 'nothing');
    await upsert(db, 'enquiry_events', c.enquiryEvents!.map((d) => asJsonb({ id: id(d._id), enquiryId: ref('enquiries', d.enquiry, w('enquiry_events', d), true), type: d.type, visibility: d.visibility, actorUserId: U(d.actor?.user, w('enquiry_events', d)), actorRole: str(d.actor?.role, 'system'), actorName: str(d.actor?.name, 'System'), fromStatus: d.fromStatus ?? null, toStatus: d.toStatus ?? null, reason: str(d.reason), body: str(d.body), meta: d.meta ?? null, createdAt: created(d) })), ['id'], 'nothing');
    await upsert(db, 'admission_applications', c.admissionApplications!.map((d) => ({ id: id(d._id), reference: d.reference, enquiryId: ref('enquiries', d.enquiry, w('admission_applications', d), true), studentId: U(d.student, w('admission_applications', d), true), collegeId: ref('colleges', d.college, w('admission_applications', d), true), courseId: ref('courses', d.course, w('admission_applications', d), true), collegeName: d.collegeName, courseName: d.courseName, applicationNumber: str(d.applicationNumber), status: str(d.status, 'planned'), submittedAt: date(d.submittedAt), decisionAt: date(d.decisionAt), evidenceType: d.evidence?.type ?? null, evidenceReference: str(d.evidence?.reference), evidenceVerifiedById: U(d.evidence?.verifiedBy, w('admission_applications', d)), evidenceVerifiedAt: date(d.evidence?.verifiedAt), internalNote: str(d.internalNote), ...stamps(d) })), ['id']);
    await upsert(db, 'counselling_appointments', c.counsellingAppointments!.map((d) => ({ id: id(d._id), enquiryId: ref('enquiries', d.enquiry, w('appointments', d), true), studentId: U(d.student, w('appointments', d), true), counsellorId: U(d.counsellor, w('appointments', d), true), startsAt: date(d.startsAt), durationMinutes: num(d.durationMinutes), mode: d.mode, meetingDetails: str(d.meetingDetails), agenda: str(d.agenda), status: str(d.status, 'scheduled'), studentNote: str(d.studentNote), outcomeNote: str(d.outcomeNote), reminderSentAt: date(d.reminderSentAt), ...stamps(d) })), ['id']);
    await upsert(db, 'callback_leads', c.callbackleads!.map((d) => ({ id: id(d._id), name: d.name, mobile: d.mobile, role: d.role, education: d.education, interest: str(d.interest), consentAt: date(d.consentAt), source: str(d.source, 'landing'), status: str(d.status, 'new'), assignedToId: U(d.assignedTo, w('callback_leads', d)), note: str(d.note), contactedAt: date(d.contactedAt), ...stamps(d) })), ['id']);

    // 4. scholarships, support, content, payments, email, directory
    await upsert(db, 'scholarships', c.scholarships!.map((d) => ({ id: id(d._id), name: d.name, slug: d.slug, providerType: d.providerType, providerName: str(d.providerName), collegeId: ref('colleges', d.college, w('scholarships', d), false), description: str(d.description), benefitType: d.benefit?.type, benefitValue: num(d.benefit?.value), benefitMaxMinor: num(d.benefit?.maxMinor), benefitDescription: str(d.benefit?.description), eligibilityMinPercentage: num(d.eligibility?.minPercentage), eligibilityMaxFamilyIncomeMinor: num(d.eligibility?.maxFamilyIncomeMinor), eligibilityCategories: strings(d.eligibility?.categories), eligibilityGenders: strings(d.eligibility?.genders), eligibilityNotes: str(d.eligibility?.notes), documentsRequired: strings(d.documentsRequired), academicYear: str(d.academicYear), applicationDeadline: date(d.applicationDeadline), officialUrl: str(d.officialUrl), sourceRef: str(d.sourceRef), lastVerifiedAt: date(d.lastVerifiedAt), status: str(d.status, 'draft'), isSample: bool(d.isSample), ...stamps(d) })), ['id']);
    const scholarshipIds = c.scholarships!.map((d) => id(d._id)!);
    await replaceChildren(db, 'scholarship_courses', 'scholarshipId', scholarshipIds, c.scholarships!.flatMap((d) => ids(d.eligibility?.courses).map((x, position) => ({ scholarshipId: id(d._id), courseId: ref('courses', x, w('scholarships.eligibility', d), true), position }))), ['scholarshipId', 'courseId']);
    await replaceChildren(db, 'scholarship_states', 'scholarshipId', scholarshipIds, c.scholarships!.flatMap((d) => ids(d.eligibility?.states).map((x, position) => ({ scholarshipId: id(d._id), locationId: ref('locations', x, w('scholarships.eligibility', d), true), position }))), ['scholarshipId', 'locationId']);
    await upsert(db, 'scholarship_applications', c.scholarshipApplications!.map((d) => asJsonb({ id: id(d._id), reference: d.reference, scholarshipId: ref('scholarships', d.scholarship, w('scholarship_applications', d), true), scholarshipName: d.scholarshipName, studentId: U(d.student, w('scholarship_applications', d), true), enquiryId: ref('enquiries', d.enquiry, w('scholarship_applications', d), false), studentSnapshot: d.studentSnapshot ?? {}, declaredFamilyIncomeMinor: num(d.declared?.familyIncomeMinor), declaredCategory: d.declared?.category ?? null, declaredGender: d.declared?.gender ?? null, declaredCourseId: ref('courses', d.declared?.course, w('scholarship_applications', d), false), statement: str(d.statement), preliminary: d.preliminary ?? {}, status: str(d.status, 'submitted'), decisionAwardMinor: num(d.decision?.awardMinor), decisionNote: str(d.decision?.note), decisionById: U(d.decision?.by, w('scholarship_applications', d)), decisionAt: date(d.decision?.at), internalNote: str(d.internalNote), history: d.history ?? [], ...stamps(d) })), ['id']);
    await upsert(db, 'feedback', c.feedback!.map((d) => asJsonb({ id: id(d._id), studentId: U(d.student, w('feedback', d), true), enquiryId: ref('enquiries', d.enquiry, w('feedback', d), false), rating: num(d.rating), category: d.category, message: d.message, status: str(d.status, 'open'), thread: d.thread ?? [], publishConsent: bool(d.publishConsent), testimonialStatus: str(d.testimonial?.status, 'none'), testimonialDisplayName: str(d.testimonial?.displayName), testimonialReviewedById: U(d.testimonial?.reviewedBy, w('feedback', d)), testimonialReviewedAt: date(d.testimonial?.reviewedAt), ...stamps(d) })), ['id']);
    await upsert(db, 'data_requests', c.dataRequests!.map((d) => ({ id: id(d._id), reference: d.reference, studentId: U(d.student, w('data_requests', d), true), type: d.type, details: str(d.details), status: str(d.status, 'pending'), resolutionNote: str(d.resolutionNote), handledById: U(d.handledBy, w('data_requests', d)), handledAt: date(d.handledAt), ...stamps(d) })), ['id']);
    await upsert(db, 'site_settings', c.siteSettings!.map((d) => asJsonb({ id: String(d._id), organisation: d.organisation ?? {}, crmAutoAssign: bool(d.crm?.autoAssign), updatedById: U(d.updatedBy, w('site_settings', d)), ...stamps(d) })), ['id']);
    await upsert(db, 'email_template_overrides', c.emailTemplateOverrides!.map((d) => ({ id: id(d._id), template: d.template, subject: str(d.subject), intro: str(d.intro), updatedById: U(d.updatedBy, w('email_template_overrides', d)), ...stamps(d) })), ['id']);
    await upsert(db, 'content_pages', c.contentPages!.map((d) => asJsonb({ id: id(d._id), slug: d.slug, title: d.title, intro: str(d.intro), body: str(d.body), faqs: d.faqs ?? [], status: str(d.status, 'published'), updatedById: U(d.updatedBy, w('content_pages', d)), revisions: d.revisions ?? [], ...stamps(d) })), ['id']);
    await upsert(db, 'announcements', c.announcements!.map((d) => ({ id: id(d._id), title: d.title, body: d.body, audience: d.audience, sendEmail: bool(d.sendEmail), startsAt: date(d.startsAt) ?? created(d), expiresAt: date(d.expiresAt), status: str(d.status, 'active'), emailedCount: num(d.emailedCount) ?? 0, createdById: U(d.createdBy, w('announcements', d), true), ...stamps(d) })), ['id']);
    await upsert(db, 'payments', c.payments!.map((d) => ({ id: id(d._id), reference: d.reference, studentId: U(d.student, w('payments', d), true), enquiryId: ref('enquiries', d.enquiry, w('payments', d), false), purpose: str(d.purpose, 'consultancy_service_charge'), description: str(d.description), amountMinor: num(d.amountMinor), currency: str(d.currency, 'INR'), status: str(d.status, 'requested'), razorpayOrderId: d.razorpayOrderId ?? null, razorpayPaymentId: d.razorpayPaymentId ?? null, receiptNumber: d.receiptNumber ?? null, paidAt: date(d.paidAt), failureReason: str(d.failureReason), requestedById: U(d.requestedBy, w('payments', d), true), ...stamps(d) })), ['id']);
    await upsert(db, 'email_delivery_logs', c.emailDeliveryLogs!.map((d) => asJsonb({ id: id(d._id), to: d.to, template: d.template, subject: d.subject, params: d.params ?? {}, secretParams: d.secretParams ?? null, status: str(d.status, 'queued'), attempts: num(d.attempts) ?? 0, nextAttemptAt: date(d.nextAttemptAt) ?? created(d), lockedUntil: date(d.lockedUntil), lastError: str(d.lastError).slice(0, 300), providerMessageId: d.providerMessageId ?? null, sentAt: date(d.sentAt), dedupeKey: d.dedupeKey, relatedType: d.relatedType ?? null, relatedId: d.relatedId == null ? null : String(d.relatedId), ...stamps(d) })), ['id']);
    await upsert(db, 'directory_review_items', c.directoryReviewItems!.map((d) => asJsonb({ id: id(d._id), kind: d.kind, collegeId: ref('colleges', d.college, w('directory_review_items', d), true), otherCollegeId: ref('colleges', d.otherCollege, w('directory_review_items', d), false), field: str(d.field), currentValue: d.currentValue ?? null, incomingValue: d.incomingValue ?? null, reason: str(d.reason), jobId: ref('college_import_jobs', d.job, w('directory_review_items', d), false), status: str(d.status, 'open'), resolution: str(d.resolution), note: str(d.note), resolvedById: U(d.resolvedBy, w('directory_review_items', d)), resolvedAt: date(d.resolvedAt), ...stamps(d) })), ['id']);

    // 5. links that form cycles (written last)
    for (const d of c.users!) if (d.photoFile) await db.query('UPDATE users SET "photoFileId" = $2 WHERE id = $1', [id(d._id), F(d.photoFile, w('users', d))]);
    for (const d of c.colleges!) if (d.logoFile || d.brochureFile) await db.query('UPDATE colleges SET "logoFileId" = $2, "brochureFileId" = $3 WHERE id = $1', [id(d._id), F(d.logoFile, w('colleges', d)), F(d.brochureFile, w('colleges', d))]);
    for (const d of c.collegecourses!) if (d.imageFile || d.brochureFile) await db.query('UPDATE college_courses SET "imageFileId" = $2, "brochureFileId" = $3 WHERE id = $1', [id(d._id), F(d.imageFile, w('college_courses', d)), F(d.brochureFile, w('college_courses', d))]);
    for (const d of c.storedFiles!) if (d.enquiry) await db.query('UPDATE stored_files SET "enquiryId" = $2 WHERE id = $1', [id(d._id), ref('enquiries', d.enquiry, w('stored_files', d), false)]);

    if (problems.length) throw new Error(`Data validation failed (${problems.length}):\n  - ${problems.slice(0, 30).join('\n  - ')}`);

    // ---------------------------------------------------------------- verification
    const tableOf: Record<string, string> = { users: 'users', studentprofiles: 'student_profiles', sessions: 'sessions', authtokens: 'auth_tokens', emailOtps: 'email_otps', invitecodes: 'invite_codes', auditLogs: 'audit_logs', locations: 'locations', courses: 'courses', collegeImportJobs: 'college_import_jobs', colleges: 'colleges', storedFiles: 'stored_files', collegecourses: 'college_courses', collegefees: 'college_fees', shortlists: 'shortlists', savedcomparisons: 'saved_comparisons', counters: 'counters', enquiries: 'enquiries', enquiryEvents: 'enquiry_events', admissionApplications: 'admission_applications', counsellingAppointments: 'counselling_appointments', callbackleads: 'callback_leads', scholarships: 'scholarships', scholarshipApplications: 'scholarship_applications', feedback: 'feedback', dataRequests: 'data_requests', siteSettings: 'site_settings', emailTemplateOverrides: 'email_template_overrides', contentPages: 'content_pages', announcements: 'announcements', payments: 'payments', emailDeliveryLogs: 'email_delivery_logs', directoryReviewItems: 'directory_review_items' };
    for (const [col, table] of Object.entries(tableOf)) expected.set(table, c[col]!.length);
    const sumArr = (docs: Doc[], get: (d: Doc) => unknown) => docs.reduce((n, d) => n + (Array.isArray(get(d)) ? (get(d) as unknown[]).length : 0), 0);
    expected.set('location_parents', sumArr(c.locations!, (d) => d.parents));
    expected.set('college_images', sumArr(c.colleges!, (d) => d.images));
    expected.set('saved_comparison_colleges', sumArr(c.savedcomparisons!, (d) => d.colleges));
    expected.set('enquiry_courses', sumArr(c.enquiries!, (d) => d.preferences?.courses));
    expected.set('enquiry_colleges', sumArr(c.enquiries!, (d) => d.preferences?.colleges));
    expected.set('enquiry_locations', sumArr(c.enquiries!, (d) => d.preferences?.locations));
    expected.set('enquiry_documents', sumArr(c.enquiries!, (d) => d.documents));
    expected.set('enquiry_document_files', c.enquiries!.reduce((n, d) => n + sumArr((d.documents ?? []) as Doc[], (x) => x.files), 0));
    expected.set('scholarship_courses', sumArr(c.scholarships!, (d) => d.eligibility?.courses));
    expected.set('scholarship_states', sumArr(c.scholarships!, (d) => d.eligibility?.states));

    let mismatches = 0;
    console.error(`\n${'Table'.padEnd(28)} ${'MongoDB'.padStart(8)} ${'Postgres'.padStart(8)}`);
    for (const [table, n] of expected) {
      const got = Number((await db.query(`SELECT count(*) AS n FROM ${quote(table)}`)).rows[0].n);
      if (got !== n) mismatches += 1;
      console.error(`${table.padEnd(28)} ${String(n).padStart(8)} ${String(got).padStart(8)}${got === n ? '' : '  <-- MISMATCH'}`);
    }
    // Every password hash, role and permission list must be identical.
    const digest = (rows: Array<{ id: string; h: string | null; r: string; p: string[] }>) => crypto.createHash('sha256').update(rows.map((x) => `${x.id}|${x.h ?? ''}|${x.r}|${[...x.p].sort().join(',')}`).sort().join('\n')).digest('hex');
    const pgUsers = (await db.query('SELECT id, "passwordHash" AS h, role AS r, permissions AS p FROM users')).rows as Array<{ id: string; h: string | null; r: string; p: string[] }>;
    const sameAuth = digest(pgUsers) === digest(c.users!.map((d) => ({ id: id(d._id)!, h: (d.passwordHash as string) ?? null, r: String(d.role), p: strings(d.permissions) })));
    console.error(`\nPassword hashes, roles and permissions identical for all ${pgUsers.length} accounts: ${sameAuth ? 'yes' : 'NO'}`);
    if (!sameAuth) mismatches += 1;
    if (warnings.length) console.error(`\nCleared ${warnings.length} optional link(s) to missing records:\n  - ${warnings.slice(0, 20).join('\n  - ')}`);
    if (mismatches) throw new Error(`Verification failed (${mismatches} difference(s)); nothing was kept.`);

    await db.query(DRY_RUN ? 'ROLLBACK' : 'COMMIT');
    console.error(DRY_RUN ? '\nDry run passed: every count matches. Rolled back; nothing was kept.' : '\nMigration committed and verified.');
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    db.release();
    await pool.end();
    await mongo.close();
  }
}

main().catch((err: Error) => {
  console.error(`\nMigration stopped, nothing written: ${err.message.replace(/(mongodb(\+srv)?|postgres(ql)?):\/\/[^\s]+/g, '[connection string]')}`);
  process.exitCode = 1;
});
