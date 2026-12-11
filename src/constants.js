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
  // record-loss: no next-order offer for this play (reward off, the play was a
  // win, or a late retry of yesterday's game). Final: the popup does not retry.
  OFFER_UNAVAILABLE: 'offer_unavailable',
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

// Row status values for mb_rewards (the next-order reward for losers).
export const REWARD_STATUS = Object.freeze({
  RECEIVED: 'received', // order stored from the webhook, not yet checked
  GRANTED: 'granted', // eligible; this row holds the customer's one reward; code chosen, not yet in Shopify
  CODE_CREATED: 'code_created', // discount exists in Shopify, email not sent yet
  SENT: 'sent', // emailed (final unless the order is cancelled)
  INELIGIBLE: 'ineligible', // final, see `reason`
  DEACTIVATED: 'deactivated', // order cancelled before the code was used; code switched off (final)
  USED_BEFORE_CANCEL: 'used_before_cancel', // order cancelled after the code was used (final, alert)
  FAILED: 'failed', // gave up after retries (final, alert; keeps `granted` so nobody gets a second code)
});
