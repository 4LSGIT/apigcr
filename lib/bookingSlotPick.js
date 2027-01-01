// lib/bookingSlotPick.js
//
// "Times shown per day" (booking_views.slots_per_day): which of a day's open
// times a booking page SHOWS. NULL = all of them. A display limit, not a cap
// on bookings: once a shown time is taken another open one takes its place
// (Fred, 2027-01-01), and routes/booking.js books any open time, shown or not.
//
// Every minute of a day has a fixed rank, and the n best-ranked open times are
// shown. The rank depends on the page and the date alone, so:
//   - a reload shows the same times;
//   - when one is booked, the other shown times that are still open stay, and
//     only the freed places are filled.
// The rank is the minute's bits read backwards: minutes that share a large
// power of two come first, so the first picks are far apart and later ones
// fall between them, whatever the page's spacing is. The page + date offset
// moves the pattern, so each day does not show the same hours.
'use strict';

const crypto = require('crypto');

const MAX = 100;            // the editor's and the API's upper bound
const BITS = 11;            // 2^11 = 2048 > 1440 minutes: no two minutes of a day share a rank

/** The stored value as a count, or null = show every time. Anything that is not a whole number ≥ 1 is null. */
function limitOf(raw) {
  const n = raw == null ? NaN : Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

function rank(minute, offset) {
  let m = (minute + offset) % (1 << BITS);
  let out = 0;
  for (let i = 0; i < BITS; i++) { out = (out << 1) | (m & 1); m >>= 1; }
  return out;
}

/**
 * @param {string[]} slots  one day's open starts, 'YYYY-MM-DD HH:mm'
 * @param {*} limit         booking_views.slots_per_day
 * @param {{viewId: *, date: string}} seed
 * @returns {string[]} at most `limit` of them, in time order
 */
function pick(slots, limit, { viewId, date }) {
  const n = limitOf(limit);
  const sorted = [...slots].sort();
  if (n === null || sorted.length <= n) return sorted;
  const offset = crypto.createHash('sha256').update(`${viewId}|${date}`).digest().readUInt16BE(0) % (1 << BITS);
  return sorted
    .map((s) => ({ s, r: rank(Number(s.slice(11, 13)) * 60 + Number(s.slice(14, 16)), offset) }))
    .sort((a, b) => a.r - b.r)
    .slice(0, n)
    .map((x) => x.s)
    .sort();
}

module.exports = { pick, limitOf, MAX };
