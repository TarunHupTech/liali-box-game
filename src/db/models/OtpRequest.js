// mb_otp_requests — one row per play_token (and email). The active row for a
// play_token is the current one; superseding (player edits e-mail) flips the old
// row to active:false / status:superseded and creates a new active row.
import mongoose from 'mongoose';
import { STATUS } from '../../constants.js';

const PURGE_AFTER_DAYS = 45;

const schema = new mongoose.Schema(
  {
    otp_id: { type: String, required: true, unique: true },
    campaign_id: { type: String, required: true, index: true },
    play_token: { type: String, required: true },
    active: { type: Boolean, default: true },
    status: {
      type: String,
      enum: Object.values(STATUS),
      default: STATUS.OTP_SENT,
    },

    // identity
    name: String,
    email: String, // as typed (trimmed) — what we send to / check out with
    email_normalized: String, // for limits & uniqueness
    country_code: String,
    phone: String,
    phone_e164: String,

    // config echo (checked, never trusted)
    product_id: String,
    variant_id: String,
    shop: String,
    marketing_opt_in: { type: Boolean, default: false },

    // OTP material (never the plain code)
    otp_hash: String,
    otp_expires_at: Date,
    prev_otp_hash: String,
    prev_otp_expires_at: Date,
    attempts: { type: Number, default: 0 },
    send_count: { type: Number, default: 0 },
    last_sent_at: Date,
    last_send_ok: Boolean,

    verified_at: Date,
    discount_code: String,
    discount_expires_at: Date,

    ip: String,
    user_agent: String,

    purge_at: {
      type: Date,
      default: () => new Date(Date.now() + PURGE_AFTER_DAYS * 24 * 60 * 60 * 1000),
    },
  },
  {
    collection: 'mb_otp_requests',
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
    minimize: false,
  }
);

// One ACTIVE row per play_token (superseded rows don't count).
schema.index(
  { play_token: 1 },
  { unique: true, partialFilterExpression: { active: true } }
);
schema.index({ email_normalized: 1, created_at: -1 });
// TTL — rows self-delete after purge_at. (mb_claims keeps the long-lived
// one-prize record, so purging requests here is safe.)
schema.index({ purge_at: 1 }, { expireAfterSeconds: 0 });

export const OtpRequest = mongoose.model('OtpRequest', schema);
