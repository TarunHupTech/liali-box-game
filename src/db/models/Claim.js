// mb_claims — one row per reserved/won prize. The unique indexes ARE the
// one-prize-per-email and one-prize-per-phone rule, so there is deliberately no
// short TTL here: a "won" record that expired with the 30-minute discount would
// let the same person win again. (docs: "Data model".)
import mongoose from 'mongoose';
import { CLAIM_STATUS } from '../../constants.js';

const schema = new mongoose.Schema(
  {
    campaign_id: { type: String, required: true },
    email_normalized: { type: String, required: true },
    phone_e164: { type: String, required: true },
    otp_id: { type: String, required: true },
    play_token: { type: String, required: true },
    status: {
      type: String,
      enum: Object.values(CLAIM_STATUS),
      default: CLAIM_STATUS.RESERVED,
    },
    day: { type: String, required: true }, // YYYY-MM-DD in campaign timezone

    customer_gid: String,
    discount_code: String,
    discount_node_id: String,
    discount_expires_at: Date,

    reserved_at: Date,
    won_at: Date,

    // confirmation e-mail outbox state (step 12)
    confirmation_status: {
      type: String,
      enum: ['pending', 'sent', 'failed'],
      default: 'pending',
    },
    confirmation_attempts: { type: Number, default: 0 },
    confirmation_last_error: String,
    confirmation_next_attempt_at: Date,
  },
  {
    collection: 'mb_claims',
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
    minimize: false,
  }
);

schema.index({ campaign_id: 1, email_normalized: 1 }, { unique: true });
schema.index({ campaign_id: 1, phone_e164: 1 }, { unique: true });
schema.index({ otp_id: 1 }, { unique: true });
schema.index({ discount_code: 1 }, { unique: true, sparse: true });
// helps the outbox worker find claims still needing a confirmation e-mail
schema.index({ status: 1, confirmation_status: 1, confirmation_next_attempt_at: 1 });

export const Claim = mongoose.model('Claim', schema);
