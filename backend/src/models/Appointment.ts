// Counselling appointments ("counselling_appointments" table).
export const APPOINTMENT_MODES = ['phone', 'video', 'office'] as const;
export const APPOINTMENT_STATUSES = ['scheduled', 'confirmed', 'reschedule_requested', 'cancelled', 'completed', 'no_show'] as const;
export const ACTIVE_APPOINTMENT: Array<(typeof APPOINTMENT_STATUSES)[number]> = ['scheduled', 'confirmed', 'reschedule_requested'];
