// mb_rewards — one row per order that matched a losing play (next-order
// reward). Stored by the orders/create webhook (or reconciliation) and moved
// through REWARD_STATUS by the background worker with conditional updates.
//
// The unique indexes ARE the rules: one row per order; one reward per customer
// and one per play (partial on granted:true, so refused or switched-off rows
// don't block a later order); a discount code is never reused. No TTL: the
// rows are the campaign's record of who already got a code.
import mongoose from 'mongoose';
import { REWARD_STATUS } from '../../constants.js';

const schema = new mongoose.Schema(
  {
    campaign_id: { type: String, required: true },

    // the order that earned (or failed to earn) the reward
    order_id: { type: String, required: true }, // numeric id as a string (from the GID)
    order_gid: String,
    order_name: String, // e.g. "#1234"
    order_created_at: Date,
    order_total: String, // total_price as sent (shop currency)
    currency: String,
    order_test: Boolean,
    customer_id: String, // numeric id as a string (or the mock id)
    customer_gid: String,
    // order email, kept only until the code is emailed or the row becomes final
    email: String,

    play_id: String, // the matched play
    match: { type: String, enum: ['attribute', 'email'] }, // how the play was found
    source: { type: String, enum: ['webhook', 'reconcile'] }, // which path stored the row

    // a later order's discount_codes contained this row's code
    used_at: Date,
    used_order_id: String,

    status: { type: String, enum: Object.values(REWARD_STATUS) },
    reason: String, // why ineligible / failed / used_before_cancel
    granted: { type: Boolean, default: false }, // true while this row holds the customer's one reward

    // Never set to null: the unique sparse index below indexes explicit nulls.
    discount_code: String,
    discount_node_id: String,
    discount_ends_at: Date, // fixed when granted, so a retry creates the same discount
    order_cancelled_at: Date,

    // worker state
    attempts: { type: Number, default: 0 },
    next_attempt_at: Date,
    locked_until: Date,
    last_error: String, // first 300 chars

    granted_at: Date,
    code_created_at: Date,
    sent_at: Date,
    deactivated_at: Date,
  },
  {
    collection: 'mb_rewards',
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
    minimize: false,
  }
);

schema.index({ order_id: 1 }, { unique: true });
schema.index(
  { campaign_id: 1, customer_id: 1 },
  { unique: true, partialFilterExpression: { granted: true } }
);
schema.index(
  { campaign_id: 1, play_id: 1 },
  { unique: true, partialFilterExpression: { granted: true } }
);
schema.index({ discount_code: 1 }, { unique: true, sparse: true });
// the worker's due-row scan
schema.index({ status: 1, next_attempt_at: 1 });

export const Reward = mongoose.model('Reward', schema);
