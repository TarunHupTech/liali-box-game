// mb_plays — one row per losing play recorded by POST /mystery-box/record-loss
// (next-order reward). The play_id is what the theme writes into the cart
// attribute, so it is random and unguessable: knowing one gives no way to
// forge another. `day` and `order_before` are fixed when the play is first
// stored and never moved, so a retry the next day cannot extend the deadline.
// Plays self-delete after 60 days; mb_rewards keeps the play_id it used.
import mongoose from 'mongoose';

const PURGE_AFTER_DAYS = 60;

const schema = new mongoose.Schema(
  {
    play_id: { type: String, required: true }, // 'mbp_' + 32 hex
    campaign_id: { type: String, required: true },
    play_token: { type: String, required: true }, // the popup's play token
    day: { type: String, required: true }, // YYYY-MM-DD in the campaign timezone, of played_at
    played_at: { type: Date, required: true }, // server time when first recorded
    order_before: { type: Date, required: true }, // next midnight in the campaign timezone
    // keyed HMAC of the logged-in shopper's sha256(email), never the raw hash
    email_key: { type: String, default: null },
    ip: String,
    user_agent: String,
    purge_at: {
      type: Date,
      default: () => new Date(Date.now() + PURGE_AFTER_DAYS * 24 * 60 * 60 * 1000),
    },
  },
  {
    collection: 'mb_plays',
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
    minimize: false,
  }
);

schema.index({ play_id: 1 }, { unique: true });
// One play per popup token: replays return the same play_id and deadline.
schema.index({ campaign_id: 1, play_token: 1 }, { unique: true });
// The email match (shopper played while logged in, ordered without the cart attribute).
schema.index({ campaign_id: 1, email_key: 1, day: 1 });
schema.index({ purge_at: 1 }, { expireAfterSeconds: 0 });

export const Play = mongoose.model('Play', schema);
