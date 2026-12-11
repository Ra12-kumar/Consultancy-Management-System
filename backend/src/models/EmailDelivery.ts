// The email outbox and delivery log ("email_delivery_logs"). Links with tokens are kept only in secretParams,
// encrypted, and deleted once the message is sent or will not be tried again.
export const EMAIL_STATUSES = ['queued', 'sending', 'sent', 'retrying', 'failed', 'not_sent_unconfigured'] as const;
export type EmailStatus = (typeof EMAIL_STATUSES)[number];
