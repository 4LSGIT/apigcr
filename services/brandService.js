// services/brandService.js
//
/**
 * Brands — the one reader and writer of the `brands` table
 * (ref/BRANDS_DESIGN.md).
 *
 * A brand is a separately branded public face of the one firm account: an
 * OVERRIDE LAYER on the firm identity. Every nullable column inherits the firm
 * setting its schema COMMENT names; NULL is "use the firm's", never "blank".
 * Not a tenant — brands share data, staff and calendars.
 *
 * BR1 stores and serves the rows. Nothing sends from them yet: the merged
 * read (brand value ?? firm value) arrives with its first consumers in BR2.
 *
 *   list(db)                     every brand, active first
 *   get(db, id)                  one row, or null
 *   getCached(db, id)            the same through a 60 s cache — for hot paths
 *   create(db, body, userId)     → the stored row
 *   update(db, id, body, userId) → the stored row (partial: only keys present)
 *   exists(db, id)               for writers of a brand_id column
 *
 * There is no delete. Rows on other tables point at a brand without a foreign
 * key (booking_views.brand_id, appts.brand_id), so a brand is retired with
 * active = 0 and keeps serving the records already stamped with it.
 *
 * Writes throw { status: 400|404|409, message } for the route to answer with.
 *
 * mysql2 JSON: postal_address and manage_fallback_url are json columns —
 * stringified on write, parsed (already objects) on read.
 *
 * getCached hands every caller the SAME row object, and a read in flight
 * across a write can re-cache the old row for one TTL. Both are harmless while
 * nothing consumes it (BR1); its first consumer (BR2) clones what it merges
 * and gives the cache a generation check.
 */

'use strict';

const TTL_MS = 60 * 1000;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;
const EMAIL_RE = /^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']+$/;

// Every column a caller may set. `id` and the audit columns are ours.
const FIELDS = Object.freeze([
  'slug', 'name', 'active',
  'logo_url', 'phone', 'site_url', 'email', 'postal_address',
  'sms_from', 'email_from',
  'manage_cancel_template', 'manage_reschedule_template', 'manage_fallback_url',
  'public_url', 'favicon_url',
]);
const JSON_FIELDS = Object.freeze(['postal_address', 'manage_fallback_url']);

function bad(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  return e;
}

/** '' / null / undefined / whitespace → null; else the trimmed string. */
function blankToNull(v) {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s : null;
}

function tenDigits(v) {
  const d = String(v).replace(/\D/g, '');
  const ten = d.length === 11 && d[0] === '1' ? d.slice(1) : d;
  return ten.length === 10 ? ten : null;
}

function httpUrl(v, what, max, { httpsOnly = false } = {}) {
  const s = blankToNull(v);
  if (s === null) return null;
  if (s.length > max) throw bad(`${what} is longer than ${max} characters.`);
  let u;
  try { u = new URL(s); } catch { throw bad(`${what} must be a full URL.`); }
  const ok = httpsOnly ? u.protocol === 'https:' : (u.protocol === 'https:' || u.protocol === 'http:');
  if (!ok || !u.hostname) throw bad(`${what} must be an ${httpsOnly ? 'https://' : 'http(s)://'} URL.`);
  // The parser's serialization, not the raw text: quotes and spaces arrive
  // percent-encoded, so the stored value is safe to place in an attribute.
  if (u.href.length > max) throw bad(`${what} is longer than ${max} characters.`);
  return u.href;
}

function parseMaybeJson(v, what) {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { throw bad(`${what} is not valid JSON.`); }
}

/**
 * Normalize ONE field's value (DB-ready except the json fields, which stay
 * objects). Pure — the two existence checks that need the db are in
 * assertSenders. Throws a 400.
 */
function cleanField(field, raw) {
  switch (field) {
    case 'slug': {
      const s = String(raw == null ? '' : raw).trim();
      if (!SLUG_RE.test(s)) throw bad('Slug must be 1–60 characters: lower-case letters, numbers and hyphens, not starting or ending with a hyphen.');
      return s;
    }
    case 'name': {
      const s = blankToNull(raw);
      if (!s) throw bad('Name is required.');
      if (s.length > 150) throw bad('Name is longer than 150 characters.');
      return s;
    }
    case 'active':
      // Refused, never guessed: anything read as "0" here would retire a brand.
      if (raw === true || raw === 1 || raw === '1') return 1;
      if (raw === false || raw === 0 || raw === '0') return 0;
      throw bad('Active must be true or false.');
    case 'logo_url':    return httpUrl(raw, 'Logo URL', 500);
    case 'site_url':    return httpUrl(raw, 'Site URL', 500);
    case 'favicon_url': return httpUrl(raw, 'Favicon URL', 500);
    case 'public_url': {
      // The base that client links are minted on: an https origin, nothing after it.
      const s = httpUrl(raw, 'Public URL', 255, { httpsOnly: true });
      if (s === null) return null;
      const u = new URL(s);
      if ((u.pathname && u.pathname !== '/') || u.search || u.hash || u.username || u.password) {
        throw bad('Public URL must be the site address only, like https://example.com — no path, query or login.');
      }
      return u.origin;
    }
    case 'phone':
    case 'sms_from': {
      const s = blankToNull(raw);
      if (s === null) return null;
      const ten = tenDigits(s);
      if (!ten) throw bad(`${field === 'phone' ? 'Phone' : 'Text-from number'} must be a 10-digit US number.`);
      return ten;
    }
    case 'email':
    case 'email_from': {
      const s = blankToNull(raw);
      if (s === null) return null;
      if (s.length > 255 || !EMAIL_RE.test(s)) throw bad(`${field === 'email' ? 'Email' : 'Email-from address'} is not an email address.`);
      return s.toLowerCase();
    }
    case 'postal_address': {
      if (raw == null || raw === '') return null;
      const v = parseMaybeJson(raw, 'Postal address');
      if (!Array.isArray(v)) throw bad('Postal address must be a list of lines.');
      const lines = v.map((l) => (l == null ? '' : String(l).trim())).filter(Boolean);
      if (lines.length > 6 || lines.some((l) => l.length > 200)) throw bad('Postal address may have up to 6 lines of up to 200 characters.');
      return lines.length ? lines : null;
    }
    case 'manage_cancel_template':
    case 'manage_reschedule_template': {
      if (raw == null || String(raw).trim() === '') return null;
      const s = String(raw);
      if (s.length > 2000) throw bad('A manage-page message may be up to 2000 characters.');
      return s;
    }
    case 'manage_fallback_url': {
      // The firm setting's one canonical shape (routes/manage.js): {url, button_text}.
      if (raw == null || raw === '') return null;
      const v = parseMaybeJson(raw, 'Fallback link');
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad('Fallback link must be {url, button_text}.');
      const url = httpUrl(v.url, 'Fallback link URL', 500);
      if (url === null) return null;
      const text = blankToNull(v.button_text);
      if (text && text.length > 60) throw bad('Fallback link button text may be up to 60 characters.');
      return text ? { url, button_text: text } : { url };
    }
    default:
      throw new Error(`brandService: unknown field ${field}`);
  }
}

/** The senders must be ones a send can actually use, or the brand fails at its first message. */
async function assertSenders(db, values) {
  if (values.sms_from) {
    const [[line]] = await db.query(
      'SELECT active, credential_id FROM phone_lines WHERE phone_number = ? LIMIT 1', [values.sms_from]);
    if (!line) throw bad(`Text-from number ${values.sms_from} is not one of the phone lines.`);
    if (!line.active) throw bad(`Text-from number ${values.sms_from} is an inactive phone line.`);
    if (!line.credential_id) throw bad(`Text-from number ${values.sms_from} has no credential to send with.`);
  }
  if (values.email_from) {
    const [[cred]] = await db.query('SELECT id FROM email_credentials WHERE email = ? LIMIT 1', [values.email_from]);
    if (!cred) throw bad(`Email-from address ${values.email_from} has no sending credentials.`);
  }
}

function rowOut(row) {
  if (!row) return null;
  const r = { ...row };
  for (const f of JSON_FIELDS) {
    if (typeof r[f] === 'string') {
      try { r[f] = JSON.parse(r[f]); } catch { r[f] = null; }
    }
  }
  r.active = Number(r.active) ? 1 : 0;
  return r;
}

const bind = (field, v) => (JSON_FIELDS.includes(field) && v != null ? JSON.stringify(v) : v);

function validId(id) {
  const n = Number(id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// ── cache (per instance; other Cloud Run instances converge within TTL_MS) ──
let cache = new Map();   // id → { row, at }

function invalidate() { cache = new Map(); }

async function list(db) {
  const [rows] = await db.query('SELECT * FROM brands ORDER BY active DESC, name, id');
  return rows.map(rowOut);
}

async function get(db, id) {
  const n = validId(id);
  if (!n) return null;
  const [[row]] = await db.query('SELECT * FROM brands WHERE id = ? LIMIT 1', [n]);
  return rowOut(row);
}

async function getCached(db, id, now = Date.now()) {
  const n = validId(id);
  if (!n) return null;
  const hit = cache.get(n);
  if (hit && now - hit.at < TTL_MS) return hit.row;
  const row = await get(db, n);
  cache.set(n, { row, at: now });
  return row;
}

async function exists(db, id) {
  const n = validId(id);
  if (!n) return false;
  const [[row]] = await db.query('SELECT id FROM brands WHERE id = ? LIMIT 1', [n]);
  return !!row;
}

function dupSlug(err) {
  return err && err.code === 'ER_DUP_ENTRY' ? bad('A brand with this slug already exists.', 409) : err;
}

async function create(db, body, userId) {
  const b = body && typeof body === 'object' ? body : {};
  const values = {};
  for (const f of FIELDS) {
    if (f === 'active') values.active = b.active === undefined ? 1 : cleanField('active', b.active);
    else values[f] = cleanField(f, b[f]);
  }
  await assertSenders(db, values);
  const cols = [...FIELDS, 'created_by', 'updated_by'];
  const uid = validId(userId);
  try {
    const [ins] = await db.query(
      `INSERT INTO brands (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
      [...FIELDS.map((f) => bind(f, values[f])), uid, uid]);
    invalidate();
    return get(db, ins.insertId);
  } catch (err) { throw dupSlug(err); }
}

async function update(db, id, body, userId) {
  const n = validId(id);
  if (!n) throw bad('Invalid id.');
  const b = body && typeof body === 'object' ? body : {};
  const touched = FIELDS.filter((f) => b[f] !== undefined);
  if (!touched.length) throw bad('No updatable fields in request.');
  const values = {};
  for (const f of touched) values[f] = cleanField(f, b[f]);
  if (!(await exists(db, n))) throw bad('Brand not found.', 404);
  await assertSenders(db, values);
  try {
    await db.query(
      `UPDATE brands SET ${touched.map((f) => `${f} = ?`).join(', ')}, updated_by = ? WHERE id = ?`,
      [...touched.map((f) => bind(f, values[f])), validId(userId), n]);
  } catch (err) { throw dupSlug(err); }
  invalidate();
  return get(db, n);
}

module.exports = {
  list, get, getCached, exists, create, update, invalidate,
  FIELDS, JSON_FIELDS, TTL_MS,
  _test: { cleanField, assertSenders, rowOut },
};
