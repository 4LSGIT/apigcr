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
 * The rows are consumed through merged reads (brand value, else the firm's;
 * public_url tries the brand's primary public host in between),
 * each made where the firm value was already read:
 *
 *   sendersFor(db, { brandId })        { sms_from, email_from } for a client send
 *   mergeTemplateIdentity(brand, …)    what the resolver's {{firm.*}} serves
 *   rawBrandValues(brand)              what {{brand.*}} serves (nothing inherited)
 *   routes/manage.js loadManageSettingsFor   the manage page's texts and links
 *
 * brandId null, invalid or naming no row → the firm, exactly. A RETIRED brand
 * still brands the records stamped with it: retiring only stops offering it.
 * attorney_name, debt_relief_statement and ad_label are never brandable
 * (ruling 7) — always the firm's.
 *
 * The firm identity has two read paths and each caller keeps its own, so an
 * unbranded send is what it was before brands existed: lib/firmConfig (cached,
 * env fallback) for the template values, and a fresh app_settings read for
 * the senders — which are not in firmConfig's registry at all. sendersFor is
 * that fresh read; the resolver's {{firm.sms_from}} goes through it too, so a
 * template and the send's real sender cannot disagree.
 *
 *   list(db)                     every brand, active first
 *   get(db, id)                  one row, or null
 *   getCached(db, id)            the same through a 60 s cache — for hot paths;
 *                                every caller gets its own copy
 *   create(db, body, userId)     → the stored row
 *   update(db, id, body, userId) → the stored row (partial: only keys present)
 *   exists(db, id)               for writers of a brand_id column
 *   stampable(db, v)             the brand a staff write may stamp on a new appointment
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
 * The cache carries a generation, bumped by every write: a read that was in
 * flight across a write returns what it read but does not cache it, so the
 * old row cannot outlive the write by a TTL.
 */

'use strict';

const TTL_MS = 60 * 1000;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;
const EMAIL_RE = /^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']+$/;

// Every column a caller may set. `id` and the audit columns are ours.
const FIELDS = Object.freeze([
  'slug', 'name', 'active',
  'logo_url', 'phone', 'site_url', 'email', 'docs_email', 'postal_address',
  'sms_from', 'email_from', 'staff_user',
  'manage_cancel_template', 'manage_reschedule_template', 'manage_fallback_url',
  'public_url', 'favicon_url', 'accent_color', 'marketing_footer',
  'marketing_sender', 'marketing_reply_to', 'unsub_own_host',
  'share_image_url',
]);
const JSON_FIELDS = Object.freeze(['postal_address', 'manage_fallback_url', 'marketing_footer']);

// brands.marketing_footer: the three footer lines a brand may set for its
// marketing email, and the longest own text of each.
const FOOTER_FIELDS = Object.freeze({ attorney_name: 150, debt_relief_statement: 500, ad_label: 60 });
const EMAIL_LABELS = Object.freeze({ email: 'Email', docs_email: 'Documents email', email_from: 'Email-from address', marketing_sender: 'Marketing sender', marketing_reply_to: 'Marketing Reply-To' });
const FOOTER_LABELS = Object.freeze({ attorney_name: 'Responsible attorney', debt_relief_statement: 'Debt-relief statement', ad_label: 'Advertisement label' });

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
    case 'unsub_own_host':
      // BR14b: unsubscribe links on the brand's own site address. Absent on a
      // create = off (the firm's host, which always serves /u/). Refused, never
      // guessed: a value read as "1" here could mint dead unsubscribe links.
      if (raw === undefined || raw === null || raw === false || raw === 0 || raw === '0') return 0;
      if (raw === true || raw === 1 || raw === '1') return 1;
      throw bad('Unsubscribe links on the brand\'s own site must be true or false.');
    case 'logo_url':    return httpUrl(raw, 'Logo URL', 500);
    case 'site_url':    return httpUrl(raw, 'Site URL', 500);
    case 'favicon_url': return httpUrl(raw, 'Favicon URL', 500);
    case 'share_image_url': {
      // leads L1b: the picture a link preview of the brand's booking pages
      // shows (lib/shellMeta.js). https and not an SVG — lib/shareImageUrl,
      // the rule a booking view's own share image is saved under.
      const shareImageUrl = require('../lib/shareImageUrl');   // lazy require (convention)
      const why = shareImageUrl.problem(raw);
      if (why) throw bad(why);
      return shareImageUrl.clean(raw);
    }
    case 'accent_color': {
      // BR15: the brand's colour on its public pages. One spelling only — it is
      // written into style attributes and CSS by pages that trust this check.
      const s = blankToNull(raw);
      if (s == null) return null;
      if (!/^#[0-9a-fA-F]{6}$/.test(s)) throw bad('Colour must be a # and six hex digits, like #8c52ff.');
      return s.toLowerCase();
    }
    case 'public_url': {
      // The base that client links are minted on: an https origin, nothing after it.
      const s = httpUrl(raw, 'Address for client links', 255, { httpsOnly: true });
      if (s === null) return null;
      const u = new URL(s);
      if ((u.pathname && u.pathname !== '/') || u.search || u.hash || u.username || u.password) {
        throw bad('Address for client links must be the address only, like https://example.com — no path, query or login.');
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
    case 'docs_email':
    case 'email_from':
    case 'marketing_sender':
    case 'marketing_reply_to': {
      const s = blankToNull(raw);
      if (s === null) return null;
      if (s.length > 255 || !EMAIL_RE.test(s)) throw bad(`${EMAIL_LABELS[field]} is not an email address.`);
      return s.toLowerCase();
    }
    case 'staff_user': {
      // Shape only; that it names an ACTIVE user is assertStaff's (it needs the db).
      if (raw == null || raw === '') return null;
      const n = require('../lib/staffRef').userId(raw);
      if (!n) throw bad('Default person must be a user id or blank.');
      return n;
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
    case 'marketing_footer': {
      // { field: {mode:'firm'} | {mode:'none'} | {mode:'own', text} } — 'firm' is
      // stored as an absent key, and a value with nothing left is NULL.
      if (raw == null || raw === '') return null;
      const v = parseMaybeJson(raw, 'Marketing footer');
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad('Marketing footer must be an object.');
      const out = {};
      for (const key of Object.keys(v)) {
        if (!Object.prototype.hasOwnProperty.call(FOOTER_FIELDS, key)) throw bad(`Marketing footer has no line "${key}".`);
        const e = v[key];
        const mode = e && typeof e === 'object' && !Array.isArray(e) ? e.mode : undefined;
        if (e == null || mode === 'firm') continue;
        if (mode === 'none') { out[key] = { mode: 'none' }; continue; }
        if (mode !== 'own') throw bad(`${FOOTER_LABELS[key]}: choose the firm's, none, or the brand's own text.`);
        if (e.text != null && typeof e.text !== 'string') throw bad(`${FOOTER_LABELS[key]}: the brand's own text must be text.`);
        const text = blankToNull(e.text);
        if (!text) throw bad(`${FOOTER_LABELS[key]}: the brand's own text is empty — write it, or choose the firm's or none.`);
        if (text.length > FOOTER_FIELDS[key]) throw bad(`${FOOTER_LABELS[key]} may be up to ${FOOTER_FIELDS[key]} characters.`);
        out[key] = { mode: 'own', text };
      }
      return Object.keys(out).length ? out : null;
    }
    default:
      throw new Error(`brandService: unknown field ${field}`);
  }
}

/**
 * The senders must be ones a send can actually use, or the brand fails at its
 * first message. `selfId` = the brand being updated (null on create): its own
 * claim on a marketing transport is not a clash.
 */
async function assertSenders(db, values, selfId = null) {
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
  if (values.marketing_sender) {
    // A marketing transport (BR14): a bulk_ok sender, and one brand's only —
    // two brands on one transport would share its reputation and its List-Id.
    const [[cred]] = await db.query('SELECT id, bulk_ok FROM email_credentials WHERE email = ? LIMIT 1', [values.marketing_sender]);
    if (!cred) throw bad(`Marketing sender ${values.marketing_sender} has no sending credentials.`);
    if (!Number(cred.bulk_ok)) throw bad(`Marketing sender ${values.marketing_sender} is not a marketing transport — tick Bulk on it in Admin → Channels → Senders first.`);
    const owner = await marketingTransportOwner(db, values.marketing_sender);
    if (owner && owner.id !== validId(selfId)) throw bad(`Marketing sender ${values.marketing_sender} is already ${owner.name}'s — a transport belongs to one brand.`);
  }
}

/**
 * The brand that claims a marketing transport (brands.marketing_sender =
 * the address), retired brands included — a retired brand's transport does
 * not fall back to the firm. → { id, name, active } | null. Read fresh: the answer
 * gates a send. `active` false = the claimant is retired.
 */
async function marketingTransportOwner(db, email) {
  const s = blankToNull(email);
  if (s === null) return null;
  const [[row]] = await db.query('SELECT id, name, active FROM brands WHERE marketing_sender = ? ORDER BY id LIMIT 1', [s.toLowerCase()]);
  return row ? { id: Number(row.id), name: row.name, active: !!Number(row.active) } : null;
}

/** The default person must be an ACTIVE user; the one the brand already holds (`prior`) is kept as it is. */
async function assertStaff(db, values, prior = null) {
  if (values.staff_user == null) return;
  await require('../lib/staffRef').assignableKeeping(db, values.staff_user, prior, 'Default person');
}

/**
 * A brand's Public URL is the base its clients' links are written on
 * ({{firm.public_url}}/m/…, /b/…, /v/…), so its host must be one this firm's
 * pages are served on: an active public or app row of `hosts`
 * (lib/publicHosts, the tenant's own), or the host of the firm's app address.
 * Any other host would hand clients links nothing answers. Blank is always
 * allowed (the brand's primary public host, else the firm's, is used), and the
 * address a brand already holds (`prior`) is kept as it is. The host list is
 * awaited: before its first load it is empty, which would refuse every host.
 */
async function assertPublicHost(values, prior = null) {
  const v = values.public_url;
  if (v == null || v === prior) return;
  const hosts = require('../lib/publicHosts');   // lazy require (convention)
  await hosts.ready();
  const served = new Set([...hosts.list(), ...hosts.appHosts()]);
  try {
    const app = require('../lib/firmConfig').cfg('app_url');
    if (app) served.add(new URL(app).host.toLowerCase());
  } catch { /* no app address: the host rows decide */ }
  if (!served.has(new URL(v).host.toLowerCase())) {
    throw bad('Address for client links must be one of this firm\'s own addresses' + (served.size ? ' (' + [...served].map((h) => 'https://' + h).join(', ') + ')' : '')
      + ', or blank. Booking, manage and video links are written on it, and another site cannot answer them. The brand\'s own website goes in Website.');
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
  r.unsub_own_host = Number(r.unsub_own_host) ? 1 : 0;
  return r;
}

const bind = (field, v) => (JSON_FIELDS.includes(field) && v != null ? JSON.stringify(v) : v);

function validId(id) {
  const n = Number(id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// ── cache (per instance; other Cloud Run instances converge within TTL_MS) ──
// Keyed `<tenant id>:<brand id>` (T4): a brand id is a row id of one tenant's
// table. Whose: the tenant of the db handed in, else the ambient
// (lib/tenantDb.tenantFor). invalidate() clears every tenant's.
let cache = new Map();   // `<tenant id>:<brand id>` → { row, at }
let generation = 0;

function invalidate() { cache = new Map(); generation += 1; }

const copy = (row) => (row == null ? null : structuredClone(row));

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
  const slot = `${require('../lib/tenantDb').tenantFor(db, 'brandService.getCached').id}:${n}`;   // before the first await
  const hit = cache.get(slot);
  if (hit && now - hit.at < TTL_MS) return copy(hit.row);
  const gen = generation;
  const row = await get(db, n);
  if (gen === generation) cache.set(slot, { row, at: now });
  return copy(row);
}

// ── the merged reads ──

const has = (v) => v != null && v !== '';

/** The brand's row for a brand_id, or null — null, invalid and unknown ids alike. */
async function rowFor(db, brandId) {
  return brandId == null ? null : getCached(db, brandId);
}

/** json list of address lines → 'a, b' (lib/complianceFooter's rendering of firm_address). */
function addressText(lines) {
  if (!Array.isArray(lines)) return null;
  const out = lines.map((l) => (l == null ? '' : String(l).trim())).filter(Boolean);
  return out.length ? out.join(', ') : null;
}

/**
 * The firm's own template identity, read now from lib/firmConfig (in memory —
 * no query): what {{firm.*}} serves when a send has no brand. `fields` (a Set
 * of field names) limits the reads beyond firmValues() to the ones asked for,
 * so a text that names only {{firm.name}} reads what it always read.
 */
const FIRM_EXTRA = Object.freeze({
  email:      (fc) => fc.cfg('firm_email'),
  logo_url:   (fc) => fc.cfg('fe-firm_logo_url'),
  site_url:   (fc) => fc.cfg('fe-firm_site_url'),
  public_url: (fc) => publicUrlOrNull(() => fc.publicUrl()),
});

// A tenant with no public host and no app_url has no public address
// (publicUrl() throws TENANT_SETTING_MISSING, lib/tenantDefaults.js). Here that
// is a missing VALUE, null like any other blank identity field: a text that
// names {{firm.public_url}} does not resolve and is not sent, and a text that
// does not name it — or a brand with a public_url of its own — is untouched.
function publicUrlOrNull(read) {
  try { return read(); } catch (err) { if (err && err.code === 'TENANT_SETTING_MISSING') return null; throw err; }
}

function firmIdentity(fields = null) {
  const fc = require('../lib/firmConfig');
  const t = (v) => { const s = v == null ? '' : String(v).trim(); return s || null; };
  const out = { ...require('../lib/complianceFooter').firmValues() };
  for (const f of Object.keys(FIRM_EXTRA)) {
    if (!fields || fields.has(f)) out[f] = t(FIRM_EXTRA[f](fc));
  }
  return out;
}

/** The identity fields of firmIdentity() a brand row may override (never ruling 7's three). */
const TEMPLATE_OVERRIDES = Object.freeze(['name', 'phone', 'email', 'logo_url', 'site_url', 'public_url']);

/**
 * firmIdentity() with a brand row's own values laid over it. Sync, no query.
 * public_url: the brand's own, else its primary public host
 * (firmConfig.publicUrlFor), else the firm's.
 */
function mergeTemplateIdentity(brand, fields = null) {
  const out = firmIdentity(fields);
  if (!brand) return out;
  for (const f of TEMPLATE_OVERRIDES) if (has(brand[f]) && (!fields || f in out)) out[f] = brand[f];
  // No public_url of its own: the brand's primary public host (a `hosts` row
  // naming it), else the firm's — null when the tenant has neither (publicUrlOrNull).
  if (!has(brand.public_url) && 'public_url' in out) {
    out.public_url = publicUrlOrNull(() => require('../lib/firmConfig').publicUrlFor(brand.id));
  }
  const addr = addressText(brand.postal_address);
  if (addr) out.postal_address = addr;
  return out;
}

/**
 * What a MARKETING email sent as a brand says about its sender: the firm's
 * footer values (lib/complianceFooter.firmValues — the six {{firm.X}} fields a
 * marketing body has) with the brand's name, phone and postal address laid
 * over them, and each of the three footer lines as brands.marketing_footer
 * sets it: the firm's (no entry), the brand's own text, or left out.
 * → { firm, omit } — `firm` is firmValues()-shaped (an omitted line is null, so
 * a body that names it does not resolve and is not sent); `omit` is what
 * buildComplianceFooter leaves out. No brand: { firm: firmValues(), omit: firmOmit() }.
 * Sync, no query.
 */
function marketingValues(brand) {
  const footerLib = require('../lib/complianceFooter');
  const firm = { ...footerLib.firmValues() };
  // What the firm's own settings leave out (the ad label switched off): a brand
  // on "the firm's" for that line leaves it out too; its own text puts it back.
  const omit = footerLib.firmOmit();
  if (!brand) return { firm, omit };
  if (has(brand.name)) firm.name = brand.name;
  if (has(brand.phone)) firm.phone = brand.phone;
  const addr = addressText(brand.postal_address);
  if (addr) firm.postal_address = addr;
  const footer = brand.marketing_footer && typeof brand.marketing_footer === 'object' ? brand.marketing_footer : {};
  for (const key of Object.keys(FOOTER_FIELDS)) {
    const e = footer[key];
    if (!e || typeof e !== 'object') continue;
    if (e.mode === 'none') { firm[key] = null; if (!omit.includes(key)) omit.push(key); }
    else if (e.mode === 'own' && has(e.text)) { firm[key] = String(e.text); if (omit.includes(key)) omit.splice(omit.indexOf(key), 1); }
  }
  return { firm, omit };
}

/** What {{brand.*}} serves: the brand's OWN stored values, nothing inherited. */
const RAW_FIELDS = Object.freeze(['name', 'slug', 'phone', 'email', 'logo_url', 'site_url',
  'sms_from', 'email_from', 'public_url', 'favicon_url', 'accent_color']);

function rawBrandValues(brand) {
  if (!brand) return null;
  const out = {};
  for (const f of RAW_FIELDS) out[f] = has(brand[f]) ? brand[f] : null;
  out.postal_address = addressText(brand.postal_address);
  return out;
}

/**
 * The senders of a client-facing send: the brand's line / address, else the
 * firm settings sms_default_from / email_default_from, read fresh — the same
 * read each send site made before brands. `sms` / `email` false leaves that
 * key out of the settings read (and out of the result).
 */
async function sendersFor(db, { brandId = null, sms = true, email = true } = {}) {
  return sendersOf(db, await rowFor(db, brandId), { sms, email });
}

/**
 * sendersFor for a caller that already holds the brand row (or null). The
 * settings read asks only for the keys the brand does not supply: with no
 * brand it is the read the send sites always made; when the brand supplies
 * every sender asked for there is no read at all.
 */
async function sendersOf(db, brand, { sms = true, email = true } = {}) {
  const out = {};
  const keys = [];
  if (sms) { if (brand && has(brand.sms_from)) out.sms_from = brand.sms_from; else keys.push('sms_default_from'); }
  if (email) { if (brand && has(brand.email_from)) out.email_from = brand.email_from; else keys.push('email_default_from'); }
  if (keys.length) {
    const settings = await require('./settingsService').getSettings(db, keys);
    if (keys.includes('sms_default_from')) out.sms_from = settings.sms_default_from;
    if (keys.includes('email_default_from')) out.email_from = settings.email_default_from;
  }
  return out;
}

async function exists(db, id) {
  const n = validId(id);
  if (!n) return false;
  const [[row]] = await db.query('SELECT id FROM brands WHERE id = ? LIMIT 1', [n]);
  return !!row;
}

/**
 * The brand a STAFF write may stamp on a new appointment (POST /api/appts):
 * null / '' / absent → null (the firm); else the id of an ACTIVE brand. A
 * malformed id, an unknown brand and a retired one are each a 400 — a retired
 * brand keeps the appointments it has and takes no new ones. Read fresh, not
 * from the cache: a brand retired a moment ago must not be stamped.
 */
async function stampable(db, v) {
  if (v === undefined || v === null || v === '') return null;
  const n = (typeof v === 'number' || (typeof v === 'string' && /^\d{1,10}$/.test(v))) ? validId(v) : null;
  if (!n) throw bad('brand_id must be a brand id or null.');
  const [[row]] = await db.query('SELECT id, active FROM brands WHERE id = ? LIMIT 1', [n]);
  if (!row) throw bad(`Brand ${n} does not exist.`);
  if (!Number(row.active)) throw bad('That brand is retired — pick an active brand or the firm.');
  return n;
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
  await assertStaff(db, values);
  await assertPublicHost(values);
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
  await assertSenders(db, values, n);
  if (values.staff_user != null) {
    const [[current]] = await db.query('SELECT staff_user FROM brands WHERE id = ? LIMIT 1', [n]);
    await assertStaff(db, values, current ? current.staff_user : null);
  }
  if (values.public_url != null) {
    const [[current]] = await db.query('SELECT public_url FROM brands WHERE id = ? LIMIT 1', [n]);
    await assertPublicHost(values, current ? current.public_url : null);
  }
  try {
    await db.query(
      `UPDATE brands SET ${touched.map((f) => `${f} = ?`).join(', ')}, updated_by = ? WHERE id = ?`,
      [...touched.map((f) => bind(f, values[f])), validId(userId), n]);
  } catch (err) { throw dupSlug(err); }
  invalidate();
  return get(db, n);
}

module.exports = {
  list, get, getCached, exists, stampable, create, update, invalidate,
  sendersFor, sendersOf, marketingTransportOwner, firmIdentity, mergeTemplateIdentity, rawBrandValues, marketingValues, FOOTER_FIELDS, cleanField,
  FIELDS, JSON_FIELDS, TTL_MS, RAW_FIELDS,
  _test: { cleanField, assertSenders, assertPublicHost, rowOut },
};
