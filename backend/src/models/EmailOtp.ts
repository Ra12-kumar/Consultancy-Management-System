// One-time codes sent by email ("email_otps" table). One live code per user and purpose; only a keyed hash is stored.
export const OTP_PURPOSES = ['verify_email'] as const;
export type OtpPurpose = (typeof OTP_PURPOSES)[number];
