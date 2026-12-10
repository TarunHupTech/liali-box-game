// The exact error-code strings the theme expects (docs/mystery-box-api.md,
// "Error codes"). Send these verbatim in the JSON `error` field.
export const ERROR = Object.freeze({
  INVALID_PAYLOAD: 'invalid_payload',
  INVALID_EMAIL: 'invalid_email',
  INVALID_PHONE: 'invalid_phone',
  RATE_LIMITED: 'rate_limited',
  CAMPAIGN_ENDED: 'campaign_ended',
  PRIZE_LIMIT_REACHED: 'prize_limit_reached',
  EMAIL_ALREADY_CLAIMED: 'email_already_claimed',
  PHONE_ALREADY_CLAIMED: 'phone_already_claimed',
  EMAIL_SEND_FAILED: 'email_send_failed',
  INVALID_OTP: 'invalid_otp',
  EXPIRED_OTP: 'expired_otp',
  TOO_MANY_ATTEMPTS: 'too_many_attempts',
  DISCOUNT_CREATE_FAILED: 'discount_create_failed',
  SERVER_ERROR: 'server_error',
});

// Row status values for mb_otp_requests.
export const STATUS = Object.freeze({
  OTP_SENT: 'otp_sent',
  OTP_VERIFIED: 'otp_verified',
  WON: 'won',
  SUPERSEDED: 'superseded',
});

// Claim status values for mb_claims.
export const CLAIM_STATUS = Object.freeze({
  RESERVED: 'reserved',
  WON: 'won',
});
