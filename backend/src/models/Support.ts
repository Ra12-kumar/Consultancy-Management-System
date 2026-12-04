// Private files ("stored_files"), feedback ("feedback") and personal-data requests ("data_requests").
export const FILE_KINDS = ['photo', 'document', 'college_image', 'brochure'] as const;
export const FEEDBACK_CATEGORIES = ['counselling', 'service', 'website', 'college_information', 'admission_process', 'other'] as const;
export const FEEDBACK_STATUSES = ['open', 'responded', 'resolved'] as const;
export const DATA_REQUEST_TYPES = ['correction', 'deletion'] as const;
export const DATA_REQUEST_STATUSES = ['pending', 'completed', 'rejected', 'cancelled'] as const;
export type FeedbackThreadEntry = { by: string | null; role: string; name: string; body: string; at: string | Date };
