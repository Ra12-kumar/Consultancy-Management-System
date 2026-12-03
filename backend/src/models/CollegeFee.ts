// Versioned fee structures ("college_fees" table). Components are a JSON list of { key, amountMinor, frequency }.
export const FEE_FREQUENCIES = ['one_time', 'per_year', 'per_semester', 'total_course'] as const;
export const OFFICIAL_FEE_KEYS = ['tuition', 'registration', 'admission', 'examination', 'laboratory', 'other_mandatory'] as const;
export const OPTIONAL_FEE_KEYS = ['hostel', 'transport'] as const;
export const FEE_KEYS = [...OFFICIAL_FEE_KEYS, ...OPTIONAL_FEE_KEYS] as const;
export const FEE_STATUSES = ['draft', 'published', 'superseded', 'archived'] as const;
export type FeeComponent = { key: (typeof FEE_KEYS)[number]; amountMinor: number; frequency: (typeof FEE_FREQUENCIES)[number] };
export type FeeDiscount = { type: 'percent' | 'fixed'; value: number; maxMinor: number | null; note: string };
