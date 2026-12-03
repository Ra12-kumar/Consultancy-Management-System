// College directory imports ("college_import_jobs") and the review queue ("directory_review_items").
export const JOB_STATUSES = ['queued', 'running', 'completed', 'completed_with_errors', 'failed', 'interrupted'] as const;
export const REVIEW_KINDS = ['possible_duplicate', 'field_conflict'] as const;
