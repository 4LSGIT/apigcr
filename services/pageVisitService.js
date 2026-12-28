// services/pageVisitService.js
//
// One visit to a public page, counted (leads L3a). Written by
// POST /api/book/:slug/visit (routes/booking.js) and by nothing else. Read by
// the staff view of the counts (leads L3b, services/bookingStatsService.js).
//
// WHAT A ROW HOLDS: which page (kind + target_id), the host name it was served
// on, when (UTC), and where the visitor came from as the page's own address
// said it — lib/pageVisit.js cleanVisit. WHAT IT NEVER HOLDS: the client
// address, the user agent, a full URL, a query string, a click id, a contact.
//
// visitor_day_hash is the one value derived from the address and the user
// agent, and the whole of it is visitorDayHash() below, so another rule
// (or none) replaces one function:
//   HMAC-SHA256 over "<client address>\n<user agent>" under a RANDOM key that
//   lives for one UTC day (page_visit_salts), cut to 16 hex characters.
// The same visitor reads the same within a day, so a day's visits can be
// counted by visitor; a new day has a new key, so nothing links two days, and
// the key is deleted after its second day, so an old hash can no longer be
// tested against a guessed address. UTC days, not the firm's: the key's
// lifetime must not move with a setting, and a count by visitor is per UTC day.
//
// The day's key is made by the day's first visit: INSERT IGNORE, then read —
// two first visits at once both read the one row that won. No copy is kept in
// this process (one primary-key read per visit), so there is nothing to key by
// tenant and nothing to go stale.
'use strict';

const crypto = require('crypto');
const net = require('net');
const { generateToken } = require('../lib/token');
const { KINDS, cleanVisit, normalizeHost } = require('../lib/pageVisit');

const HASH_CHARS = 16;      // of 64: plenty to tell a day's visitors apart, useless as an identifier elsewhere
const UA_MAX = 512;         // of the user agent, what goes into the hash

const SALT_READ_SQL = 'SELECT salt FROM page_visit_salts WHERE day = UTC_DATE()';
const SALT_MAKE_SQL = 'INSERT IGNORE INTO page_visit_salts (day, salt) VALUES (UTC_DATE(), ?)';
// Today's and yesterday's stay: a key is at least a day past its own day when it goes.
const SALT_PURGE_SQL = 'DELETE FROM page_visit_salts WHERE day < UTC_DATE() - INTERVAL 1 DAY';
const INSERT_SQL = `INSERT INTO page_visits
    (token, kind, target_id, host, visited_at, src, utm_source, utm_medium, utm_campaign, ref_host, ad, visitor_day_hash)
  VALUES (?, ?, ?, ?, UTC_TIMESTAMP(), ?, ?, ?, ?, ?, ?, ?)`;

// → today's key (a 32-byte Buffer), made if this is the day's first visit.
async function daySalt(db) {
  const [[have]] = await db.query(SALT_READ_SQL);
  if (have && Buffer.isBuffer(have.salt) && have.salt.length === 32) return have.salt;
  await db.query(SALT_MAKE_SQL, [crypto.randomBytes(32)]);
  const [[made]] = await db.query(SALT_READ_SQL);
  if (!made || !Buffer.isBuffer(made.salt) || made.salt.length !== 32) throw new Error('page_visit_salts: no key for today after making one');
  // A new day began: the keys of the days before yesterday go. Best effort —
  // a failed delete costs nothing today and is tried again tomorrow.
  try { await db.query(SALT_PURGE_SQL); } catch (_) {
    // tried again by tomorrow's first visit
  }
  return made.salt;
}

// THE rule of visitor_day_hash, whole. → 16 hex characters, or null when the
// request had no client address (lib/frontDoor.js clientIpOf answers 'unknown'
// then): nothing to tell visitors apart by, and no key is read or made.
async function visitorDayHash(db, { ip, userAgent }) {
  const addr = typeof ip === 'string' ? ip.trim() : '';
  if (!net.isIP(addr)) return null;
  const ua = typeof userAgent === 'string' ? userAgent.slice(0, UA_MAX) : '';
  const salt = await daySalt(db);
  return crypto.createHmac('sha256', salt).update(addr + '\n' + ua).digest('hex').slice(0, HASH_CHARS);
}

// Store one visit. → the row's token.
//   kind      one of lib/pageVisit.js KINDS (anything else throws — a caller's bug)
//   targetId  the row visited (booking_views.id)
//   host      the host name the page was served on, or '' — kept only when it
//             reads as a bare host name (in front-door mode off it is a header
//             any client can set)
//   body      what the page sent — anything at all; cleanVisit keeps six values
//   ip, userAgent   go into the hash and nowhere else
async function recordVisit(db, { kind, targetId, host, body, ip, userAgent }) {
  if (!KINDS.includes(kind)) throw new Error('recordVisit: unknown kind');
  if (!Number.isInteger(targetId) || targetId <= 0) throw new Error('recordVisit: no target');
  const v = cleanVisit(body);
  const servedOn = normalizeHost(host);
  const hash = await visitorDayHash(db, { ip, userAgent });
  const token = generateToken();
  await db.query(INSERT_SQL, [token, kind, targetId, servedOn, v.src, v.utm_source, v.utm_medium, v.utm_campaign, v.ref_host, v.ad, hash]);
  return token;
}

module.exports = { recordVisit, visitorDayHash, daySalt, HASH_CHARS, SALT_READ_SQL, SALT_MAKE_SQL, SALT_PURGE_SQL, INSERT_SQL };
