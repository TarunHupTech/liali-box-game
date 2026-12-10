// Campaign-time helpers. The per-day counters bucket by the campaign timezone,
// not UTC, so "today" matches the merchant's day.
import { config } from '../config.js';

// Is `now` inside the campaign window? Blank start/end = open-ended on that side.
export function isWithinCampaign(now = new Date()) {
  const { startAt, endAt } = config.campaign;
  if (startAt && now < startAt) return false;
  if (endAt && now > endAt) return false;
  return true;
}

// YYYY-MM-DD in the campaign timezone — the `day` key for mb_claims and the
// daily counters. Uses Intl so DST / offset is handled correctly.
export function campaignDay(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: config.campaign.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  return parts; // en-CA formats as YYYY-MM-DD
}

export function addMinutes(date, minutes) {
  return new Date(date.getTime() + minutes * 60_000);
}

export function secondsUntil(date, now = new Date()) {
  return Math.max(0, Math.floor((date.getTime() - now.getTime()) / 1000));
}
