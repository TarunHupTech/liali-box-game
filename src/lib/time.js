// Campaign-time helpers. The per-day counters bucket by the campaign timezone,
// not UTC, so "today" matches the merchant's day. The next-order reward uses
// the same day: a loser has until the next midnight in that timezone to order
// (nextDayStart), so "that day" means the merchant's calendar day.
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

// Local-minus-UTC offset (ms) of `timeZone` at the instant `date`. Built from
// Intl parts so it works for any IANA zone, DST included.
export function tzOffsetMs(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);
  const part = (type) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(
    part('year'),
    part('month') - 1,
    part('day'),
    part('hour') % 24, // some ICU builds print midnight as 24
    part('minute'),
    part('second')
  );
  // The parts have no milliseconds, so compare against the whole second.
  const wholeSecond = Math.floor(date.getTime() / 1000) * 1000;
  return asUtc - wholeSecond;
}

// The UTC instant of 00:00 on `dayStr` (YYYY-MM-DD) in `timeZone`. The second
// pass settles days where the offset changes (DST).
export function zonedMidnight(dayStr, timeZone) {
  const [y, m, d] = String(dayStr).split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d);
  let t = guess - tzOffsetMs(new Date(guess), timeZone);
  t = guess - tzOffsetMs(new Date(t), timeZone);
  return new Date(t);
}

// Start of the day after `day` in the campaign timezone: the deadline for a
// loser's order. Adds the calendar day to the date parts (not +24h to the
// instant), so DST days are handled.
export function nextDayStart(day, timeZone = config.campaign.timezone) {
  const [y, m, d] = String(day).split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  return zonedMidnight(next, timeZone);
}

export function addMinutes(date, minutes) {
  return new Date(date.getTime() + minutes * 60_000);
}

export function secondsUntil(date, now = new Date()) {
  return Math.max(0, Math.floor((date.getTime() - now.getTime()) / 1000));
}
