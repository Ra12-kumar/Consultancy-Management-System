// Scholarships ("scholarships" with eligibility course/state tables) and applications ("scholarship_applications").
export const PROVIDER_TYPES = ['college', 'consultancy', 'government'] as const;
export const BENEFIT_TYPES = ['tuition_percent', 'fixed_amount', 'service_charge_percent', 'other'] as const;
export const CATEGORIES = ['general', 'obc', 'sc', 'st', 'ews'] as const;
export const GENDERS = ['female', 'male', 'other'] as const;
export const SCHOLARSHIP_STATUSES = ['draft', 'published', 'archived'] as const;
export const SCHOLARSHIP_APP_STATUSES = ['submitted', 'under_review', 'documents_pending', 'approved', 'rejected', 'withdrawn'] as const;
export const FINISHED_SCHOLARSHIP_APPS = ['approved', 'rejected', 'withdrawn'];
export type ScholarshipHistoryEntry = { from: string | null; to: string; by: string | null; byName: string; note: string; at: string | Date };
