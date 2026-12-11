// Enquiries ("enquiries" with their course/college/location/document tables) and their append-only history
// ("enquiry_events"; a database trigger refuses changes and deletions).
export const PIPELINE = ['NEW', 'CONTACT_PENDING', 'CONTACTED', 'INTERESTED', 'ELIGIBILITY_CHECK', 'COUNSELLING_SCHEDULED', 'COUNSELLING_COMPLETED', 'DOCUMENTS_PENDING', 'APPLICATION_IN_PROGRESS', 'SUBMITTED', 'OFFER_RECEIVED', 'ADMITTED'] as const;
export const SIDE_STATUSES = ['ON_HOLD', 'NOT_INTERESTED', 'REJECTED', 'WITHDRAWN', 'CLOSED'] as const;
export const ENQUIRY_STATUSES = [...PIPELINE, ...SIDE_STATUSES] as const;
export type EnquiryStatus = (typeof ENQUIRY_STATUSES)[number];
export const FINISHED_STATUSES: EnquiryStatus[] = ['ADMITTED', 'NOT_INTERESTED', 'REJECTED', 'WITHDRAWN', 'CLOSED'];
export const LEAD_SOURCES = ['college_search', 'live_search', 'featured_college', 'top_colleges', 'college_page', 'compare', 'shortlist', 'recommended', 'home', 'campaign', 'direct'] as const;
export const CALLBACK_TIMES = ['any', 'morning', 'afternoon', 'evening'] as const;
export const CALLBACK_KINDS = ['callback', 'counselling'] as const;
export const INSTITUTION_TYPES = ['government', 'private', 'deemed', 'autonomous', 'other'] as const;
export const DOCUMENT_STATUSES = ['requested', 'received', 'waived'] as const;
export const EVENT_TYPES = ['created', 'status_change', 'note', 'contact_attempt', 'assignment', 'follow_up', 'document', 'application', 'appointment', 'message', 'callback_request', 'recommendation'] as const;

// The student's details as they were when the enquiry was made (JSON).
export type StudentSnapshot = {
  name: string;
  email: string;
  mobile: string | null;
  city: string;
  state: string;
  qualification: string | null;
  percentage: number | null;
  passingYear: number | null;
  cgpa: number | null;
  cgpaScale: number | null;
  entranceExams: Array<{ name: string; score: string; year: number | null }>;
  marks: { class10: number | null; class12: number | null; graduation: number | null };
};
// A published fee as quoted when the enquiry was made (JSON list).
export type FeeEstimate = { college: string; collegeName: string; course: string; courseName: string; fee: string; version: number; academicYear: string; intake: string; officialTotalMinor: number; consultancyServiceChargeMinor: number; estimatedTotalMinor: number; isSample: boolean };
