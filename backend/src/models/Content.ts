// Site settings, email template overrides, editable pages, announcements and payments.
export const PAGE_SLUGS = ['about', 'faq', 'privacy', 'terms', 'cookies', 'admission-process', 'contact'] as const;
export const AUDIENCES = ['public', 'students_all', 'students_verified', 'students_open_enquiry'] as const;
export const PAYMENT_STATUSES = ['requested', 'pending', 'paid', 'failed', 'cancelled'] as const;
export type Organisation = { name: string; supportEmail: string; supportPhone: string; whatsapp: string; address: string; officeHours: string; instagram: string; facebook: string; contactPerson: string; mapsUrl: string; linkedin: string; youtube: string; x: string };
export type PageFaq = { question: string; answer: string };
export type PageRevision = { title: string; intro: string; body: string; faqs: PageFaq[]; savedAt: string | Date; savedBy: string | null };
