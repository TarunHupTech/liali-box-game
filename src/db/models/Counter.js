// mb_counters — one document per campaign for the total won, and one per
// campaign-day for that day's wins and e-mails sent. Caps are enforced with a
// conditional $inc (findOneAndUpdate with a {$lt: cap} guard), which is atomic
// on the single document. Counting mb_claims inside the claim transaction does
// NOT work: snapshot isolation would let two concurrent claims both see
// "cap - 1". (docs: "Data model".)
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true }, // "<campaign>:total" | "<campaign>:day:<day>"
    campaign_id: { type: String, required: true },
    scope: { type: String, enum: ['total', 'day'], required: true },
    day: String, // only for scope:'day'
    won: { type: Number, default: 0 },
    emails_sent: { type: Number, default: 0 },
  },
  {
    collection: 'mb_counters',
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
    minimize: false,
  }
);

export const Counter = mongoose.model('Counter', schema);

export const totalKey = (campaignId) => `${campaignId}:total`;
export const dayKey = (campaignId, day) => `${campaignId}:day:${day}`;
