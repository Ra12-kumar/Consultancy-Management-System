// PostgreSQL rows → the record shapes the views and API answers were built on (MongoDB documents: `_id`, nested
// objects, id lists). Only the storage changed: these mappers let every view keep producing exactly the same API
// answers. Writes go to the PostgreSQL columns directly (see each service).
import type * as P from '../generated/prisma/client.js';
import { Prisma } from '../generated/prisma/client.js';
import type { FeeEstimate, StudentSnapshot } from '../models/Enquiry.js';

const byPosition = <T extends { position: number }>(rows: T[] | undefined) => [...(rows ?? [])].sort((a, b) => a.position - b.position);

// ---- relation includes that the mappers need ----

export const COLLEGE_INCLUDE = { images: { orderBy: { position: 'asc' } } } satisfies Prisma.CollegeInclude;
export const LOCATION_INCLUDE = { parents: { orderBy: { position: 'asc' } } } satisfies Prisma.LocationInclude;
export const ENQUIRY_INCLUDE = {
  courses: { orderBy: { position: 'asc' } },
  colleges: { orderBy: { position: 'asc' } },
  locations: { orderBy: { position: 'asc' } },
  documents: { orderBy: { position: 'asc' }, include: { files: { orderBy: { position: 'asc' } } } },
} satisfies Prisma.EnquiryInclude;
export const SCHOLARSHIP_INCLUDE = { eligibilityCourses: { orderBy: { position: 'asc' } }, eligibilityStates: { orderBy: { position: 'asc' } } } satisfies Prisma.ScholarshipInclude;
export const COMPARISON_INCLUDE = { colleges: { orderBy: { position: 'asc' } } } satisfies Prisma.SavedComparisonInclude;

export type CollegeRow = P.College & { images?: P.CollegeImage[] };
export type LocationRow = P.Location & { parents?: P.LocationParent[] };
export type EnquiryRow = P.Enquiry & Partial<Prisma.EnquiryGetPayload<{ include: typeof ENQUIRY_INCLUDE }>>;
export type ScholarshipRow = P.Scholarship & Partial<Prisma.ScholarshipGetPayload<{ include: typeof SCHOLARSHIP_INCLUDE }>>;

// ---- mappers ----

export const legacyCourse = (c: P.Course) => ({ ...c, _id: c.id });

export const legacyLocation = (l: LocationRow) => ({ ...l, _id: l.id, parents: byPosition(l.parents).map((p) => p.parentId) });

export function legacyCollege(c: CollegeRow) {
  return {
    ...c,
    _id: c.id,
    location: c.locationId,
    logoFile: c.logoFileId,
    brochureFile: c.brochureFileId,
    primaryImage: c.primaryImageId,
    images: (c.images ?? []).map((i) => ({ _id: i.id, file: i.fileId, alt: i.alt })),
    social: (c.social ?? {}) as Record<string, string>,
    contact: (c.contact ?? {}) as { phone?: string; email?: string },
    accreditations: (c.accreditations ?? []) as Array<{ body: string; grade: string; validUntil: Date | null; sourceUrl: string }>,
    affiliatedUniversity: (c.affiliatedUniversity ?? {}) as { name?: string; type?: string },
    geo: { lat: c.geoLat, lng: c.geoLng },
    source: { name: c.sourceName, url: c.sourceUrl, importer: c.sourceImporter, firstImportedAt: c.sourceFirstImportedAt, lastSyncedAt: c.sourceLastSyncedAt, lastSeenAt: c.sourceLastSeenAt, job: c.sourceJobId },
    feeSummary: { minTotalMinor: c.feeMinTotalMinor, maxTotalMinor: c.feeMaxTotalMinor, minAnnualMinor: c.feeMinAnnualMinor, maxAnnualMinor: c.feeMaxAnnualMinor, currency: c.feeCurrency },
  };
}
export type LegacyCollege = ReturnType<typeof legacyCollege>;

export const legacyOffering = (o: P.CollegeCourse) => ({ ...o, _id: o.id, college: o.collegeId, course: o.courseId, imageFile: o.imageFileId, brochureFile: o.brochureFileId });

export const legacyFee = (f: P.CollegeFee) => ({
  ...f,
  _id: f.id,
  collegeCourse: f.collegeCourseId,
  college: f.collegeId,
  course: f.courseId,
  createdBy: f.createdById,
  publishedBy: f.publishedById,
  components: (f.components ?? []) as Array<{ key: string; amountMinor: number; frequency: string }>,
  discount: (f.discount ?? null) as { type: 'percent' | 'fixed'; value: number; maxMinor: number | null; note: string } | null,
});

export function legacyEnquiry(e: EnquiryRow) {
  return {
    ...e,
    _id: e.id,
    student: e.studentId,
    assignedTo: e.assignedToId,
    studentSnapshot: e.studentSnapshot as unknown as StudentSnapshot,
    feeEstimates: (e.feeEstimates ?? []) as unknown as FeeEstimate[],
    preferences: {
      courses: byPosition(e.courses).map((x) => x.courseId),
      colleges: byPosition(e.colleges).map((x) => x.collegeId),
      locations: byPosition(e.locations).map((x) => x.locationId),
      specialization: e.specialization,
      institutionTypes: e.institutionTypes,
      budgetMinor: e.budgetMinor,
      hostel: e.hostel,
      scholarship: e.scholarship,
      admissionYear: e.admissionYear,
      intake: e.intake,
      country: e.country,
      entranceExamNotes: e.entranceExamNotes,
      counsellingRequest: e.counsellingRequest,
    },
    documents: byPosition(e.documents).map((d) => ({ _id: d.id, name: d.name, status: d.status, note: d.note, requestedAt: d.requestedAt, receivedAt: d.receivedAt, files: byPosition(d.files).map((f) => f.fileId) })),
    callbackRequest: e.callbackKind
      ? { kind: e.callbackKind, preferredDate: e.callbackPreferredDate, slot: e.callbackSlot ?? 'any', mode: e.callbackMode ?? 'phone', note: e.callbackNote ?? '', requestedAt: e.callbackRequestedAt, handledAt: e.callbackHandledAt }
      : null,
  };
}
export type LegacyEnquiry = ReturnType<typeof legacyEnquiry>;

export const legacyEvent = (v: P.EnquiryEvent) => ({ ...v, _id: v.id, enquiry: v.enquiryId, actor: { user: v.actorUserId, role: v.actorRole, name: v.actorName } });

export const legacyApplication = (a: P.AdmissionApplication) => ({
  ...a,
  _id: a.id,
  enquiry: a.enquiryId,
  student: a.studentId,
  college: a.collegeId,
  course: a.courseId,
  evidence: { type: a.evidenceType, reference: a.evidenceReference, verifiedBy: a.evidenceVerifiedById, verifiedAt: a.evidenceVerifiedAt },
});

export const legacyAppointment = (a: P.Appointment) => ({ ...a, _id: a.id, enquiry: a.enquiryId, student: a.studentId, counsellor: a.counsellorId });

export const legacyScholarship = (s: ScholarshipRow) => ({
  ...s,
  _id: s.id,
  college: s.collegeId,
  benefit: { type: s.benefitType, value: s.benefitValue, maxMinor: s.benefitMaxMinor, description: s.benefitDescription },
  eligibility: {
    courses: byPosition(s.eligibilityCourses).map((x) => x.courseId),
    states: byPosition(s.eligibilityStates).map((x) => x.locationId),
    minPercentage: s.eligibilityMinPercentage,
    maxFamilyIncomeMinor: s.eligibilityMaxFamilyIncomeMinor,
    categories: s.eligibilityCategories,
    genders: s.eligibilityGenders,
    notes: s.eligibilityNotes,
  },
});
export type LegacyScholarship = ReturnType<typeof legacyScholarship>;

export const legacyScholarshipApplication = (a: P.ScholarshipApplication) => ({
  ...a,
  _id: a.id,
  scholarship: a.scholarshipId,
  student: a.studentId,
  enquiry: a.enquiryId,
  studentSnapshot: a.studentSnapshot as { name: string; email: string; percentage: number | null; state: string },
  declared: { familyIncomeMinor: a.declaredFamilyIncomeMinor, category: a.declaredCategory, gender: a.declaredGender, course: a.declaredCourseId },
  preliminary: a.preliminary as { result: string; reasons: Array<{ rule: string; ok: boolean | null; message: string }> },
  decision: { awardMinor: a.decisionAwardMinor, note: a.decisionNote, by: a.decisionById, at: a.decisionAt },
  history: (a.history ?? []) as Array<{ from: string | null; to: string; by: string | null; byName: string; note: string; at: Date | string }>,
});

export const legacyFeedback = (f: P.Feedback) => ({
  ...f,
  _id: f.id,
  student: f.studentId,
  enquiry: f.enquiryId,
  thread: (f.thread ?? []) as Array<{ by: string | null; role: string; name: string; body: string; at: Date | string }>,
  testimonial: { status: f.testimonialStatus, displayName: f.testimonialDisplayName, reviewedBy: f.testimonialReviewedById, reviewedAt: f.testimonialReviewedAt },
});

export const legacyDataRequest = (r: P.DataRequest) => ({ ...r, _id: r.id, student: r.studentId, handledBy: r.handledById });
export const legacyFile = (f: P.StoredFile) => ({ ...f, _id: f.id, owner: f.ownerId, enquiry: f.enquiryId, uploadedBy: f.uploadedById });
export const legacyPayment = (p: P.Payment) => ({ ...p, _id: p.id, student: p.studentId, enquiry: p.enquiryId, requestedBy: p.requestedById });
export const legacyLead = (l: P.CallbackLead) => ({ ...l, _id: l.id, assignedTo: l.assignedToId });
export const legacyImportJob = (j: P.CollegeImportJob) => ({ ...j, _id: j.id, startedBy: j.startedById, counts: (j.counts ?? {}) as Record<string, number>, rowErrors: (j.rowErrors ?? []) as Array<{ row: number; code: string; message: string }> });
export const legacyReviewItem = (r: P.DirectoryReviewItem) => ({ ...r, _id: r.id, college: r.collegeId, otherCollege: r.otherCollegeId, job: r.jobId, resolvedBy: r.resolvedById });

// JSON for a Prisma Json column (undefined keeps the column unchanged; null stores JSON null).
export const asJson = (v: unknown) => (v === null ? Prisma.JsonNull : (v as Prisma.InputJsonValue));
