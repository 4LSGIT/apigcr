// routes/api.bookingViews.js
//
/**
 * Booking Views CRUD — Scheduler Slice 6b
 *
 * Staff management API for the booking_views table that backs the public
 * booking widget (routes/booking.js). Plain jwtOrApiKey like the pages /
 * redirects routes — NOT admin-gated.
 *
 *   GET    /api/booking-views            — list all views (incl. inactive)
 *   GET    /api/booking-views/providers  — users with does_appts=1 (reference data)
 *   GET    /api/booking-views/stats      — visits and bookings per view over the
 *                                          firm's last 7, 30 or 90 days (leads L3b,
 *                                          services/bookingStatsService.js)
 *   GET    /api/booking-views/:id        — single view
 *   POST   /api/booking-views            — create
 *   PATCH  /api/booking-views/:id        — partial update (merged-row validation)
 *   DELETE /api/booking-views/:id        — SOFT delete (active=0)
 *
 * Soft delete is deliberate (diverges from pages/redirects hard-DELETE):
 * views are embedded as iframes on third-party sites, so "delete" should
 * stop serving (booking.js loadView only reads active=1) without destroying
 * the config. Re-activation is a PATCH {active:1}.
 *
 * Validation mirrors booking.js loadView's sanity checks so a saved view
 * can never trip the misconfigured-view alert path:
 *   - slug ^[a-zA-Z0-9_-]{1,100}$, unique
 *   - type_key must name a calendar_item_types row (U5). REQUIRED ON CREATE,
 *     optional on PATCH: the six pre-U5 views were backfilled by the U5
 *     migration, but a row hand-INSERTed without one must still load and save
 *     rather than becoming uneditable through its own admin screen.
 *   - provider_mode ∈ enum; provider_ids non-empty int array;
 *     fixed_one → exactly one id; ids must exist in users (does_appts=1)
 *   - appt_length int 1–127 (appts.appt_length is tinyint even though
 *     booking_views.appt_length is smallint — booking.js enforces 1–127)
 *   - granularity_min ≥ 5; horizon_days 1–365; buffer/min_notice ≥ 0
 *   - slots_per_day null (every open time is shown) or 1–100
 *   - brand_id null (the firm) or an existing brands row
 *   - create_case_type (leads L1b) null = a booking makes no case, or one of
 *     the firm's case types (lib/caseTypeVocab — the setting the editor's
 *     picker is built from). A value the firm does not have is refused with
 *     the reason, EXCEPT the one the row already stores: a type removed from
 *     the firm's list afterwards must not make the view unsaveable (the
 *     brand_id rule). A booking on such a view is refused and IT is told
 *     (routes/booking.js bookingCase).
 *   - share_image_url (leads L1b) null or an https address that is not an
 *     SVG (lib/shareImageUrl)
 *   - questions (leads L2a) null, or up to five intake questions the public
 *     page asks (lib/bookingQuestions.js normalizeQuestions: ids unique,
 *     wording ≤ 200, four types, a choice with 2–12 options of ≤ 80). Refused
 *     with the reason, never cut. Keys the module does not know are dropped.
 *     A question may also name a custom field its answer fills (leads L2c:
 *     field_entity + field_key). services/bookingFieldService.js checkMappings
 *     refuses, with the reason, a field that does not exist, is retired, has
 *     a default value or does not fit the question's type, and a case field
 *     on a view that creates no case. A mapping the row already holds on an
 *     unchanged question is kept (the brand_id rule).
 *   - sms_consent_mode / sms_consent_text (leads L2b) the text-message
 *     consent the public page shows: mode null (off), 'notice' or 'required';
 *     the wording is plain text, at most 600 characters, and required with a
 *     mode (lib/bookingConsent.js normalize). Refused with the reason, never
 *     cut. No wording is supplied by the code: the firm's attorney approves it.
 *
 * mysql2 JSON gotcha: provider_ids, page_windows and questions are json
 * columns — must JSON.stringify before binding to a `?` placeholder on write;
 * they arrive parsed on read. Both directions handled here (dbValue, rowOut).
 *
 * Auto-mounts via the routes/ scan in server.js.
 */

const express = require('express');
const router  = express.Router();

const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const calendarTypeService = require('../services/calendarTypeService');
const brandService = require('../services/brandService');
const caseTypeVocab = require('../lib/caseTypeVocab');
const shareImageUrl = require('../lib/shareImageUrl');
const bookingQuestions = require('../lib/bookingQuestions');
const slotPick = require('../lib/bookingSlotPick');
const bookingConsent = require('../lib/bookingConsent');
const bookingFields = require('../services/bookingFieldService');
const { workingName } = require('../lib/staffName');
const bookingStats = require('../services/bookingStatsService');
const { firmTz } = require('../lib/firmTime');

const SLUG_RE = /^[a-zA-Z0-9_-]{1,100}$/;

const PROVIDER_MODES = ['fixed_one', 'client_choice', 'any_auto'];
const PLATFORMS      = ['telephone', 'Zoom', 'in-person'];
const IDENTITY_MODES = ['public', 'prefill'];

// Columns the API accepts on create/update (everything except id/timestamps).
const FIELDS = [
  'slug', 'active', 'provider_mode', 'provider_ids', 'page_windows',
  'appt_type', 'type_key', 'appt_length', 'platform',
  'buffer_min', 'min_notice_min', 'horizon_days', 'granularity_min', 'slots_per_day',
  'identity_mode', 'source_tag', 'collect_note',
  'confirm_template', 'confirm_sms', 'confirm_email', 'hook_id',
  'title', 'subtitle', 'accent_color', 'logo_url', 'logo_link_url', 'thankyou_html',
  'footer_html', 'redirect_url', 'brand_id',
  'create_case_type', 'share_image_url',
  'questions',
  'sms_consent_mode', 'sms_consent_text',
];

// ─────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────

/** provider_ids from DB (parsed array) or request (array) → clean int array or null. */
function cleanProviderIds(v) {
  let arr = v;
  if (typeof arr === 'string') {
    try { arr = JSON.parse(arr); } catch { return null; }
  }
  if (!Array.isArray(arr)) return null;
  const ids = arr.map(Number).filter(n => Number.isInteger(n) && n > 0);
  if (!ids.length || ids.length !== arr.length) return null;
  return [...new Set(ids)];
}

function intIn(v, min, max) {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

function bool01(v) {
  return (v === true || v === 1 || v === '1') ? 1 : 0;
}

/** True for an absolute https URL with a host (the redirect_url rule). */
function isHttpsUrl(s) {
  try {
    const u = new URL(String(s));
    return u.protocol === 'https:' && !!u.hostname;
  } catch { return false; }
}

function trimOrNull(v, max) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;
  return s.slice(0, max);
}

/**
 * Validate + normalize a FULL view object (create, or existing-row-merged-
 * with-patch). Returns { values } (normalized, DB-ready except provider_ids
 * still an array) or { error: 'message' }.
 */
async function validateView(db, v, { isCreate = false, stored = null, storedQuestions = null } = {}) {
  const out = {};

  // slug
  const slug = String(v.slug || '').trim();
  if (!SLUG_RE.test(slug)) {
    return { error: 'Slug must be 1–100 chars: letters, numbers, _ and - only.' };
  }
  out.slug = slug;

  // active
  out.active = bool01(v.active === undefined ? 1 : v.active);

  // provider_mode + provider_ids
  if (!PROVIDER_MODES.includes(v.provider_mode)) {
    return { error: `provider_mode must be one of: ${PROVIDER_MODES.join(', ')}` };
  }
  out.provider_mode = v.provider_mode;

  const pids = cleanProviderIds(v.provider_ids);
  if (!pids) {
    return { error: 'provider_ids must be a non-empty array of positive integers.' };
  }
  if (out.provider_mode === 'fixed_one' && pids.length !== 1) {
    return { error: 'fixed_one mode requires exactly one provider.' };
  }
  // Providers must exist and do appointments — keeps the public widget from
  // ever computing slots for a non-provider.
  const [urows] = await db.query(
    'SELECT user FROM users WHERE user IN (?) AND does_appts = 1',
    [pids]
  );
  const found = new Set(urows.map(r => Number(r.user)));
  const missing = pids.filter(id => !found.has(id));
  if (missing.length) {
    return { error: `Unknown or non-appointment provider id(s): ${missing.join(', ')}` };
  }
  out.provider_ids = pids;

  // page_windows — optional per-view weekly time restriction (Slice A) with
  // optional per-entry validity range (Slice C). null/''/[]/undefined →
  // unrestricted (stored NULL). Otherwise an array of
  // { weekday:0–6, start?:'HH:mm', end?:'HH:mm',
  //   valid_from?:'YYYY-MM-DD', valid_to?:'YYYY-MM-DD' }
  // (both times or neither; start < end; valid_from/valid_to independent,
  // inclusive; both present → valid_from <= valid_to). Max 28 entries.
  // Extra keys are stripped, not rejected.
  const PW_ERR = 'page_windows must be null or an array of {weekday:0-6, start?:"HH:mm", end?:"HH:mm", valid_from?:"YYYY-MM-DD", valid_to?:"YYYY-MM-DD"} (both times or neither; start < end).';
  let pw = v.page_windows;
  if (pw === undefined || pw === null || pw === '') {
    out.page_windows = null;
  } else {
    if (typeof pw === 'string') {
      try { pw = JSON.parse(pw); } catch { return { error: PW_ERR }; }
    }
    if (!Array.isArray(pw)) {
      return { error: PW_ERR };
    } else if (pw.length === 0) {
      out.page_windows = null;
    } else if (pw.length > 28) {
      return { error: 'page_windows may not exceed 28 entries.' };
    } else {
      const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
      const YMD  = /^\d{4}-\d{2}-\d{2}$/;
      const norm = [];
      for (const entry of pw) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          return { error: PW_ERR };
        }
        const wd = Number(entry.weekday);
        if (!Number.isInteger(wd) || wd < 0 || wd > 6) {
          return { error: 'page_windows entry weekday must be an integer 0–6.' };
        }
        const hasStart = entry.start !== undefined && entry.start !== null && entry.start !== '';
        const hasEnd   = entry.end   !== undefined && entry.end   !== null && entry.end   !== '';
        if (hasStart !== hasEnd) {
          return { error: 'Each page_windows entry needs both start and end, or neither.' };
        }

        // Optional validity range (Slice C) — each independent, inclusive.
        const hasVf = entry.valid_from !== undefined && entry.valid_from !== null && entry.valid_from !== '';
        const hasVt = entry.valid_to   !== undefined && entry.valid_to   !== null && entry.valid_to   !== '';
        let vf = null, vt = null;
        if (hasVf) {
          vf = String(entry.valid_from);
          if (!YMD.test(vf)) {
            return { error: 'page_windows valid_from must be "YYYY-MM-DD".' };
          }
        }
        if (hasVt) {
          vt = String(entry.valid_to);
          if (!YMD.test(vt)) {
            return { error: 'page_windows valid_to must be "YYYY-MM-DD".' };
          }
        }
        if (vf && vt && !(vf <= vt)) {
          return { error: 'page_windows entry valid_from must not be after valid_to.' };
        }

        const n = { weekday: wd };
        if (hasStart) {
          const s = String(entry.start);
          const e = String(entry.end);
          if (!HHMM.test(s) || !HHMM.test(e)) {
            return { error: 'page_windows start/end must be "HH:mm" (00:00–23:59).' };
          }
          if (!(s < e)) {
            return { error: 'page_windows entry start must be earlier than end.' };
          }
          n.start = s;
          n.end = e;
        } // else all-day
        if (vf) n.valid_from = vf;
        if (vt) n.valid_to = vt;
        norm.push(n);
      }
      out.page_windows = norm;
    }
  }

  // appt_type / title — NOT NULL columns
  const apptType = trimOrNull(v.appt_type, 60);
  if (!apptType) return { error: 'appt_type is required.' };
  out.appt_type = apptType;

  // type_key (U5) — the registry key the booked appt is written with.
  // appt_type stays as the DISPLAY LABEL: the confirmation template
  // interpolates {{appts.appt_type}} and staff wrote those strings, so the
  // key never overwrites them here (v0.5 §3.3 "labels").
  //
  // Validated against calendar_item_types by EXACT KEY — getType, not
  // resolveTypeKey: a label or an ingest alias must not be accepted where a
  // key is asked for, or the column would hold two vocabularies again.
  // Registry reads are cached 60s and fail-soft; a registry that will not load
  // yields no row and therefore a 400, which is the right way round for a
  // write path (createAppt's read is the one that must never block a booking).
  const typeKey = trimOrNull(v.type_key, 40);
  if (!typeKey) {
    if (isCreate) return { error: 'type_key is required — pick an appointment type from the registry.' };
    out.type_key = null;
  } else {
    const row = await calendarTypeService.getType(db, typeKey);
    if (!row) return { error: `Unknown type_key ${JSON.stringify(typeKey)} — not a calendar_item_types key.` };
    out.type_key = row.type_key;   // canonical casing from the registry
  }

  const title = trimOrNull(v.title, 200);
  if (!title) return { error: 'title is required.' };
  out.title = title;

  // numeric knobs
  out.appt_length = intIn(v.appt_length, 1, 127);
  if (out.appt_length === null) return { error: 'appt_length must be an integer 1–127.' };

  out.granularity_min = intIn(v.granularity_min === undefined ? 15 : v.granularity_min, 5, 1440);
  if (out.granularity_min === null) return { error: 'granularity_min must be an integer ≥ 5.' };

  // slots_per_day — how many of a day's open times the page shows
  // (lib/bookingSlotPick.js); null = all of them.
  if (v.slots_per_day == null || v.slots_per_day === '') {
    out.slots_per_day = null;
  } else {
    out.slots_per_day = intIn(v.slots_per_day, 1, slotPick.MAX);
    if (out.slots_per_day === null) return { error: `slots_per_day must be an integer 1–${slotPick.MAX}, or null to show every open time.` };
  }

  out.horizon_days = intIn(v.horizon_days === undefined ? 30 : v.horizon_days, 1, 365);
  if (out.horizon_days === null) return { error: 'horizon_days must be an integer 1–365.' };

  out.buffer_min = intIn(v.buffer_min === undefined ? 0 : v.buffer_min, 0, 1440);
  if (out.buffer_min === null) return { error: 'buffer_min must be an integer 0–1440.' };

  out.min_notice_min = intIn(v.min_notice_min === undefined ? 120 : v.min_notice_min, 0, 525600);
  if (out.min_notice_min === null) return { error: 'min_notice_min must be a non-negative integer.' };

  // enums
  const platform = v.platform === undefined ? 'telephone' : v.platform;
  if (!PLATFORMS.includes(platform)) {
    return { error: `platform must be one of: ${PLATFORMS.join(', ')}` };
  }
  out.platform = platform;

  const identityMode = v.identity_mode === undefined ? 'public' : v.identity_mode;
  if (!IDENTITY_MODES.includes(identityMode)) {
    return { error: `identity_mode must be one of: ${IDENTITY_MODES.join(', ')}` };
  }
  out.identity_mode = identityMode;

  // flags
  out.collect_note  = bool01(v.collect_note);
  out.confirm_sms   = bool01(v.confirm_sms);
  out.confirm_email = bool01(v.confirm_email);

  // hook_id — null or an existing hook (active not required at save time;
  // booking.js checks active at fire time and warns).
  if (v.hook_id == null || v.hook_id === '') {
    out.hook_id = null;
  } else {
    const hid = intIn(v.hook_id, 1, 2147483647);
    if (hid === null) return { error: 'hook_id must be a positive integer or null.' };
    const [[hook]] = await db.query('SELECT id FROM hooks WHERE id = ? LIMIT 1', [hid]);
    if (!hook) return { error: `hook_id ${hid} does not exist.` };
    out.hook_id = hid;
  }

  // optional text
  out.source_tag       = trimOrNull(v.source_tag, 60);
  out.subtitle         = trimOrNull(v.subtitle, 500);
  out.accent_color     = trimOrNull(v.accent_color, 20);
  out.logo_url         = trimOrNull(v.logo_url, 500);
  out.logo_link_url    = trimOrNull(v.logo_link_url, 500);
  out.confirm_template = (v.confirm_template == null || String(v.confirm_template).trim() === '')
    ? null : String(v.confirm_template);
  out.thankyou_html    = (v.thankyou_html == null || String(v.thankyou_html).trim() === '')
    ? null : String(v.thankyou_html);
  out.footer_html      = (v.footer_html == null || String(v.footer_html).trim() === '')
    ? null : String(v.footer_html);

  if (out.logo_url && !/^https?:\/\//i.test(out.logo_url)) {
    return { error: 'logo_url must be an http(s) URL.' };
  }
  if (out.logo_link_url && !/^https?:\/\//i.test(out.logo_link_url)) {
    return { error: 'logo_link_url must be an http(s) URL.' };
  }

  // redirect_url — where the widget sends the visitor after a booking
  // (routes/booking.js successBody; public/book.html afterBooked). https only:
  // it becomes a top-level navigation of the visitor's browser, often on
  // another site (a landing page on a vanity domain). Rejected, never
  // truncated, past 500 — trimOrNull's slice would store a broken URL.
  const redirect = v.redirect_url == null ? '' : String(v.redirect_url).trim();
  if (!redirect) {
    out.redirect_url = null;
  } else {
    if (redirect.length > 500) return { error: 'redirect_url is longer than 500 characters.' };
    if (!isHttpsUrl(redirect)) return { error: 'redirect_url must be an https:// URL.' };
    out.redirect_url = redirect;
  }

  // share_image_url (leads L1b) — the picture a link preview of this view
  // shows; null = the brand's. Refused, never cut or stripped.
  const shareProblem = shareImageUrl.problem(v.share_image_url);
  if (shareProblem) return { error: shareProblem };
  out.share_image_url = shareImageUrl.clean(v.share_image_url);

  // create_case_type (leads L1b) — null = a booking makes no case; a case
  // type = a booking finds the contact's open lead of this type or makes a
  // case of this type (routes/booking.js bookingCase). TEXT before anything else: a JSON
  // body can send an array or a number here.
  if (v.create_case_type == null || v.create_case_type === '') {
    out.create_case_type = null;
  } else {
    if (typeof v.create_case_type !== 'string') return { error: 'create_case_type must be a case type name or null.' };
    const want = v.create_case_type.trim();
    if (!want) {
      out.create_case_type = null;
    } else if (want.length > 40) {
      return { error: 'create_case_type is longer than 40 characters.' };
    } else {
      const known = await caseTypeVocab.canonical(db, want);
      if (known) {
        out.create_case_type = known;   // the firm's own spelling
      } else if (typeof stored === 'string' && stored.trim() === want) {
        out.create_case_type = want;    // already on the row: kept, never newly picked
      } else {
        const all = await caseTypeVocab.names(db);
        return {
          error: `${JSON.stringify(want)} is not one of the firm's case types` +
            (all.length ? ` (${all.join(', ')}).` : ' — no case types are set up (YisraCase Config, Types & Subtypes).'),
        };
      }
    }
  }

  // questions (leads L2a) — what the public page asks before it books.
  const asked = bookingQuestions.normalizeQuestions(v.questions);
  if (!asked.ok) return { error: asked.reason };
  out.questions = asked.value;
  // …and the custom field an answer also fills (leads L2c), judged against
  // the registry and against create_case_type AS IT WILL BE STORED (above).
  const mapped = await bookingFields.checkMappings(db, asked.value, {
    createCaseType: out.create_case_type, stored: storedQuestions,
  });
  if (!mapped.ok) return { error: mapped.reason };

  // sms_consent_mode / sms_consent_text (leads L2b) — the text-message
  // consent the public page shows above its Book button.
  const consent = bookingConsent.normalize(v.sms_consent_mode, v.sms_consent_text);
  if (!consent.ok) return { error: consent.reason };
  out.sms_consent_mode = consent.mode;
  out.sms_consent_text = consent.text;

  // brand_id (Brands BR1) — null = the firm, or an existing brands.id. The
  // booking widget stamps it onto every appt it creates (ref/BRANDS_DESIGN.md).
  // A retired brand may stay on a view that already has it; picking one anew
  // is the editor's to prevent, not a reason to make the view unsaveable.
  if (v.brand_id == null || v.brand_id === '') {
    out.brand_id = null;
  } else {
    const bid = intIn(v.brand_id, 1, 4294967295);
    if (bid === null) return { error: 'brand_id must be a positive integer or null.' };
    if (!(await brandService.exists(db, bid))) return { error: `brand_id ${bid} does not exist.` };
    out.brand_id = bid;
  }

  return { values: out };
}

/** Normalize a DB row for JSON responses (provider_ids → array). */
function rowOut(row) {
  if (!row) return row;
  const r = { ...row };
  if (typeof r.provider_ids === 'string') {
    try { r.provider_ids = JSON.parse(r.provider_ids); } catch { r.provider_ids = []; }
  }
  if (typeof r.page_windows === 'string') {
    try { r.page_windows = JSON.parse(r.page_windows); } catch { r.page_windows = null; }
  }
  if (typeof r.questions === 'string') {
    try { r.questions = JSON.parse(r.questions); } catch { r.questions = null; }
  }
  return r;
}

/** One validated value as it is bound: the json columns as JSON text (NULL stays NULL). */
function dbValue(v, c) {
  if (c === 'provider_ids') return JSON.stringify(v.provider_ids); // NOT NULL
  if (c === 'page_windows') return v.page_windows == null ? null : JSON.stringify(v.page_windows);
  if (c === 'questions') return v.questions == null ? null : JSON.stringify(v.questions);
  return v[c];
}

// ─────────────────────────────────────────────────────────────
// Reference data — providers (declared before /:id)
// ─────────────────────────────────────────────────────────────

router.get('/api/booking-views/providers', jwtOrApiKey, async (req, res) => {
  try {
    const [rows] = await req.db.query(
      `SELECT user, user_fname, user_lname, user_name
         FROM users
        WHERE does_appts = 1
        ORDER BY user_fname, user_lname, user_name, user`
    );
    const providers = rows.map(r => ({
      id:   Number(r.user),
      name: workingName(r) || `Provider ${r.user}`,   // lib/staffName: never user_real_name
    }));
    res.json({ status: 'success', providers });
  } catch (err) {
    console.error('GET /api/booking-views/providers error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// Counts — visits and bookings per view (leads L3b; declared before /:id)
// ─────────────────────────────────────────────────────────────
//
// ?days= 7, 30 or 90 (absent → 30). Anything else is a 400, judged as TEXT
// first: ?days[]=30 arrives as an array. What each number means, and what it
// does not, is the header of services/bookingStatsService.js. The same gate
// as the list below; it reads only.
router.get('/api/booking-views/stats', jwtOrApiKey, async (req, res) => {
  const days = bookingStats.parseDays(req.query ? req.query.days : undefined);
  if (days === null) {
    return res.status(400).json({ status: 'error', message: 'days must be 7, 30 or 90.' });
  }
  try {
    const out = await bookingStats.stats(req.db, { days, zone: firmTz() });
    res.json({ status: 'success', ...out });
  } catch (err) {
    console.error('GET /api/booking-views/stats error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// CRUD
// ─────────────────────────────────────────────────────────────

router.get('/api/booking-views', jwtOrApiKey, async (req, res) => {
  try {
    const [rows] = await req.db.query(
      'SELECT * FROM booking_views ORDER BY active DESC, slug'
    );
    res.json({ status: 'success', views: rows.map(rowOut) });
  } catch (err) {
    console.error('GET /api/booking-views error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.get('/api/booking-views/:id', jwtOrApiKey, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ status: 'error', message: 'Invalid id' });
    }
    const [[row]] = await req.db.query(
      'SELECT * FROM booking_views WHERE id = ? LIMIT 1', [id]
    );
    if (!row) return res.status(404).json({ status: 'error', message: 'View not found' });
    res.json({ status: 'success', view: rowOut(row) });
  } catch (err) {
    console.error('GET /api/booking-views/:id error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.post('/api/booking-views', jwtOrApiKey, async (req, res) => {
  try {
    const result = await validateView(req.db, req.body || {}, { isCreate: true });
    if (result.error) {
      return res.status(400).json({ status: 'error', message: result.error });
    }
    const v = result.values;
    const cols = FIELDS;
    const vals = cols.map(c => dbValue(v, c));
    const [ins] = await req.db.query(
      `INSERT INTO booking_views (${cols.join(', ')})
       VALUES (${cols.map(() => '?').join(', ')})`,
      vals
    );
    res.json({ status: 'success', id: ins.insertId });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ status: 'error', message: 'A booking view with this slug already exists.' });
    }
    console.error('POST /api/booking-views error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.patch('/api/booking-views/:id', jwtOrApiKey, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ status: 'error', message: 'Invalid id' });
    }
    const [[existing]] = await req.db.query(
      'SELECT * FROM booking_views WHERE id = ? LIMIT 1', [id]
    );
    if (!existing) return res.status(404).json({ status: 'error', message: 'View not found' });

    // Merge patch onto the existing row, then validate the whole thing —
    // catches cross-field breakage (e.g. PATCHing provider_mode to fixed_one
    // while the stored provider_ids has three entries).
    const merged = { ...rowOut(existing) };
    const body = req.body || {};
    let touched = 0;
    for (const f of FIELDS) {
      if (body[f] !== undefined) { merged[f] = body[f]; touched++; }
    }
    if (!touched) {
      return res.status(400).json({ status: 'error', message: 'No updatable fields in request.' });
    }

    const result = await validateView(req.db, merged, { stored: existing.create_case_type, storedQuestions: existing.questions });
    if (result.error) {
      return res.status(400).json({ status: 'error', message: result.error });
    }
    const v = result.values;
    const sets = FIELDS.map(c => `${c} = ?`).join(', ');
    const vals = FIELDS.map(c => dbValue(v, c));
    await req.db.query(
      `UPDATE booking_views SET ${sets} WHERE id = ?`,
      [...vals, id]
    );
    res.json({ status: 'success' });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ status: 'error', message: 'A booking view with this slug already exists.' });
    }
    console.error('PATCH /api/booking-views/:id error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// Soft delete — deactivate. The public widget 404s immediately (loadView
// filters active=1); the row and its config survive for re-activation.
router.delete('/api/booking-views/:id', jwtOrApiKey, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ status: 'error', message: 'Invalid id' });
    }
    const [upd] = await req.db.query(
      'UPDATE booking_views SET active = 0 WHERE id = ?', [id]
    );
    if (upd.affectedRows === 0) {
      return res.status(404).json({ status: 'error', message: 'View not found' });
    }
    res.json({ status: 'success' });
  } catch (err) {
    console.error('DELETE /api/booking-views/:id error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

module.exports = router;