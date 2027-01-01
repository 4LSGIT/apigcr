// routes/booking.js
//
/**
 * Public Booking Backend — Scheduler Slice 6a
 * routes/booking.js
 *
 * PUBLIC (no auth):
 *   GET  /book/:slug              — serve the booking widget shell
 *                                   (public/book.html lands in slice 6b)
 *   GET  /b/:slug                 — permanent short alias for the same shell
 *                                   (2026-08-16). Same handler, not a
 *                                   redirect: the visitor's address bar keeps
 *                                   the short URL they were sent, and a
 *                                   cold-start Cloud Run instance doesn't pay
 *                                   an extra round trip on an SMS tap.
 *                                   /book/:slug keeps working forever —
 *                                   neither is deprecated. Duplicate-content
 *                                   is a non-issue because both carry
 *                                   X-Robots-Tag noindex on the landing host
 *                                   (see routes/pageLanding.js).
 *   GET  /api/book/:slug/config   — public-safe view config + ts/sig pair
 *   GET  /api/book/:slug/slots    — open slot starts for one civil day
 *   GET  /api/book/:slug/calendar.ics?start= — "Add to calendar" for the
 *                                   thank-you step (see bookedEvent)
 *   POST /api/book/:slug          — book a slot (the view's questions,
 *                                   answered → identity → provider →
 *                                   lock → re-verify → the view's case,
 *                                   when it asks for one (bookingCase) →
 *                                   createAppt →
 *                                   fire-and-forget confirmations; the
 *                                   view hook fires inside createAppt)
 *
 * INTERNAL (jwtOrApiKey):
 *   POST /api/contacts/:id/booking-link — mint-or-return contacts.contact_token
 *     (column renamed from booking_token 2026-08-17: the same per-contact
 *      bearer now also identifies the contact on video landing pages, so the
 *      booking-specific name was a lie. Route path is unchanged.)
 *
 * ── Server-authoritative config ──────────────────────────────
 * Everything that matters (length, buffer, granularity, min_notice, horizon,
 * provider set) is re-derived from the booking_views row on every request.
 * The client never sends scheduling parameters; provider is the single
 * client-influenced knob and only in client_choice mode. The config endpoint
 * never exposes buffer, min_notice, source_tag, hook_id, confirm_template,
 * or (outside client_choice) provider_ids.
 *
 * ── Intake questions (leads L2a) ─────────────────────────────
 * A view may ask up to five questions (booking_views.questions; shape and
 * every rule in lib/bookingQuestions.js). /config sends each question's id,
 * label, type, required and options — the keys forPage names, nothing else of
 * the stored question. The POST carries `answers: { <id>: text }`; they are
 * judged BEFORE the contact is looked up or created (a refused answer creates
 * nothing): 400 invalid_answers / missing_answer, a code and no more — nothing
 * a visitor typed is echoed in any response. The rate-limit, honeypot and
 * too-fast drops come first and still answer the fake success. What was asked
 * and answered is stored on the appointment (appts.appt_intake, a snapshot of
 * the questions AS SHOWN), written into the appointment's log entry as text
 * and handed to the view's hook as `answers` — all three by
 * apptService.createAppt, in the appointment's own transaction. Never appended
 * to appt_note. A stored question list that no longer passes the rules asks
 * nothing and alerts; it never takes the page down.
 *
 * A question may also name a custom field of the contact or the case that its
 * answer FILLS (leads L2c; field_entity + field_key on the stored question).
 * That mapping is staff configuration: /config never sends it and the POST
 * never reads one. services/bookingFieldService.js fill runs under the
 * provider lock, after the slot re-check and the view's case, before
 * createAppt: it writes only a field that holds NOTHING (the real writers,
 * customFillOnly, decided under the record's row lock), never a contact field
 * of a visitor matched by email only, and never fails the booking. What
 * became of each answer rides the snapshot into createAppt (questions[].field
 * .outcome) and the creation log entry ("Intake N field"); an answer that
 * differs from the record, or was held back, raises ONE warning alert per
 * booking (review). No response says anything about any of it.
 *
 * ── Text-message consent (leads L2b) ─────────────────────────
 * A view may show consent wording above its Book button
 * (booking_views.sms_consent_mode 'notice' | 'required' + sms_consent_text;
 * every rule in lib/bookingConsent.js). /config sends `sms_consent`: the mode
 * and the wording, or null. With 'required' the POST must carry
 * `sms_consent: true` — a literal boolean, judged with the answers, BEFORE any
 * contact is looked up or made: 400 consent_required (absent or false) /
 * invalid_consent (anything that is not a boolean, in any mode). The wording
 * AS SHOWN, with the tick, the view, the host, address and browser of the
 * request and the time, is stored in the appointment's snapshot
 * (appts.appt_intake `consent`) in the appointment's own transaction — a view
 * with a mode therefore always stores a snapshot. AFTER the appointment
 * exists, services/bookingConsentService.js afterBooking writes ONE opt-in to
 * the consent ledger (source web_form) — only for the contact's own number,
 * never for a number that is opted out — and never fails the booking.
 *
 * NO OPT-OUT ORACLE. Whether a number has text messages turned off is read
 * only AFTER a booking was really made, and is said only in that booking's
 * success body (`texts_off: true` + `texts_off_line`, for any view). /config,
 * /slots, every refusal and the fake success are made without reading consent
 * state and never carry either key. A PUBLIC FORM NEVER UNDOES AN OPT-OUT.
 *
 * ── Visits (leads L3a) ───────────────────────────────────────
 * POST /api/book/:slug/visit — the page reports ONE visit per load, after its
 * config loaded, and never waits for the answer. Stored by
 * services/pageVisitService.js in page_visits: the view, the host name, the
 * time, and where the visitor came from as the page's own address said it
 * (lib/pageVisit.js: src, utm_source / utm_medium / utm_campaign, the HOST
 * name of the referrer, an ad flag). Never the client address, the user
 * agent, the address of the page, a click id or the contact token — the page
 * sends none of them and the row has no column for one. A page that runs no
 * script (a link preview, most robots) is not counted, and the shell GET
 * counts nothing. The path sits under /api/book/ because that prefix is
 * already routed to the app on a brand's host on someone else's site
 * (scripts/front-door/lib.js PUBLIC_ROUTE_PATHS); a path of its own would
 * need a new route on every such host. ONE ANSWER, WHATEVER HAPPENED: 200
 * { v: <22 characters> } for a counted visit, an unknown or inactive view, a
 * slug of another shape, an oversize body, a caller over the limit (30 a
 * minute per address, its own bucket) and a failed write alike — nothing is
 * stored in every case but the first, and the caller cannot tell which it
 * was. A failed write raises one warning alert a day (page_visit_write_failed).
 *
 * ── The visit a booking was made on (leads L3c) ──────────────
 * The page sends the visit's token back with its booking as `visit`. It is
 * OPTIONAL AND NEVER AN ERROR: a value that is not a string of the token's
 * shape, a token that names no row, another view's visit, one older than a
 * day (pageVisitService ATTRIBUTION_MAX_HOURS) and one another booking has
 * already taken are all the same as no token — the booking is made exactly
 * as without one, and NO RESPONSE DIFFERS because of it, so the route tells
 * nobody whether a token exists. For a visit that passes,
 * pageVisitService.findBookingVisit copies the STORED row (never the body of
 * this request, never the token, never the visitor hash) into the value
 * createAppt receives as `attribution`; inside the appointment's transaction
 * createAppt claims the row (page_visits.appt_id, only while NULL) and, when
 * the claim took it, stores the copy in appts.appt_attribution. Of two
 * bookings presenting one token the first to claim gets the visit; the other
 * books normally with no attribution — one visit names one appointment.
 * appt_source (above) is separate and is not changed by any of this.
 *
 * ── Anti-abuse (all per-instance / in-memory, Cloud Run best-effort) ──
 *   - Rate limits: POSTs 5 / 10 min / IP; config+slots reads 30 / min / IP.
 *     Read overflow → 429. POST overflow → silent fake success (see below).
 *   - Honeypot: non-empty `website` field → silent fake success.
 *   - Min-fill-time: config hands out { ts, sig } where
 *     sig = HMAC-SHA256(JWT_SECRET, "tn=<tenant id>;" + String(ts)) — the
 *     tenant is inside the signed bytes (lib/tokenTenant.js macInput; the
 *     bare String(ts) shape of before T6 passes on the implicit tenant
 *     only). POST requires a valid pair
 *     with 3s ≤ now − ts ≤ 2h.
 *       too-fast (<3s)   → silent fake success (bot signal)
 *       bad sig          → 400 invalid_request (tampered)
 *       stale (>2h)      → 400 stale_form (legit user with an old tab —
 *                          recoverable: "refresh the page")
 *   "Silent fake success" returns the normal { success, thankyou_html,
 *   redirect_url } response (successBody) without creating anything — bots
 *   can't distinguish it.
 *   Client IP = lib/rateLimiter.getClientIp — the LAST X-Forwarded-For
 *   element (the GFE-appended peer). NOT cf-connecting-ip: app.4lsg.com is
 *   direct Cloud Run, so that header is client-suppliable and keying on it
 *   handed every request its own bucket. See lib/rateLimiter.js.
 *
 * ── Concurrency ──────────────────────────────────────────────
 * Per-provider MySQL named lock `book:<provider>:<DATABASE()>` (lib/dbLock —
 * per database since Tenancy T5; shared with routes/manage.js) held on a DEDICATED pool
 * connection (GET_LOCK / critical section / RELEASE_LOCK all on the same
 * session — named locks are session-scoped, so pool-level db.query() can
 * acquire and "release" on different sessions and leak the lock). Inside
 * the lock the requested slot is re-derived via getSlots; only then does
 * createAppt run. Slot gone → 409 slot_taken.
 *
 * ── Identity (POST, priority order) ──────────────────────────
 *   1. c (contact_token, 32 hex)  → contact lookup; invalid → fall through
 *      to the public path when public-identity fields were also sent, else
 *      400 invalid_token. No contact PII is EVER echoed on the token path
 *      (masked display via GET /contact is the only, deliberate exception).
 *   2. public: first + last + phone required (phone must normalize to 10
 *      digits — contactService.normalizePhone), email/note optional.
 *      Find-or-create via resolveContactsByValue → createContact. Existing
 *      match (strongest source, phone over email) is reused — no dupes.
 *
 * (The raw-contact-id `client` fallback was removed: with contact_token
 * minted at contact creation + backfilled, it had no legitimate use left
 * and was an enumeration/impersonation surface — sequential ids, books on
 * behalf of arbitrary contacts, fires their confirmation SMS.)
 *
 * Auto-mounts via the routes/ scan in server.js. /book/:slug, /b/:slug and
 * /api/book/:slug are ≥2 segments so the single-segment GET /:page static
 * catch-all never intercepts them (same reasoning as /p/:slug, /r/:slug).
 * NOTE the corollary: BARE /book IS single-segment and public/book.html
 * exists, so /book on the app host is served the raw shell by that catch-all
 * (it then boots with slug='book' and shows its own not-found state). On a
 * landing host bare /book is deliberately NOT allowlisted, so it falls to the
 * root-slug branch — a marketing page with slug "book" serves there cleanly.
 *
 * ── Landing host (2026-08-16 follow-up slice) ───────────────────────
 * These routes are allowlisted on the landing origin (routes/pageLanding.js)
 * and the app host 302s GET /book/* and /b/* there when landing_redirect='1'.
 * A secondary landing host (www) canonicalizes GETs to the primary public host
 * first, so a booking link always ends on one origin.
 * Nothing in this file is host-aware and nothing needs to be: public/book.html
 * builds every API URL relative, so the shell always talks to the host that
 * served it. The rate limiters key on getClientIp
 * (lib/frontDoor.clientIpOf): the visitor's address as the front door passed
 * it for a host behind the Worker, the last X-Forwarded-For element for a
 * host mapped straight to Cloud Run — one bucket per visitor on both.
 */

const express = require('express');
const crypto  = require('crypto');
const tokenTenant = require('../lib/tokenTenant');
const path    = require('path');
const { DateTime } = require('luxon');

const router = express.Router();

const jwtOrApiKey      = require('../lib/auth.jwtOrApiKey');
const { getSlots }     = require('../services/availabilityService');
const apptService      = require('../services/apptService');
const contactService   = require('../services/contactService');
const intakeService    = require('../services/intakeService');
const caseTypeVocab    = require('../lib/caseTypeVocab');
const emailService     = require('../services/emailService');
const phoneService     = require('../services/phoneService');
const { resolve: resolveTemplate } = require('../services/resolverService');
const { firmTz }       = require('../lib/firmTime');
const { alert }        = require('../lib/alerting');
const dbLock           = require('../lib/dbLock');
const { makeLimiter, getClientIp } = require('../lib/rateLimiter');
const { generateToken, PUBLIC_TOKEN_RE } = require('../lib/token');
const apptIcs          = require('../lib/apptIcs');
const shellMeta        = require('../lib/shellMeta');
const bookingQuestions = require('../lib/bookingQuestions');
const slotPick = require('../lib/bookingSlotPick');
const bookingConsent   = require('../lib/bookingConsent');
const bookingConsentService = require('../services/bookingConsentService');
const bookingFields = require('../services/bookingFieldService');
const pageVisitService = require('../services/pageVisitService');

// ─────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────

const SLUG_RE  = /^[a-zA-Z0-9_-]{1,100}$/;

// ?src=<tag> — per-embed attribution (2026-11-25). One view (bk-consult) sits
// on several websites; the widget forwards the tag from its own query string
// as body.src, and the booking lands as appt_source = "<base>:<tag>", base =
// the view's source_tag, else its slug. The tag is trimmed and lower-cased,
// then must match SRC_TAG_RE; anything else is IGNORED and the booking goes
// through untagged — attribution never fails a booking, never 400s. It touches
// appt_source alone (and the view hook's `source`, which reads the row):
// never the redirect, the branding or the thank-you — a tag is not a redirect.
// The tag's shape lives in lib/bookingSrc.js (shared with the default tag on
// a pinned booking address, services/hostRouteService.js), and so does
// composeApptSource: untagged → exactly the view's source_tag || null;
// tagged → "<base>:<tag>" within the column's 60.
const { normalizeSrcTag, composeApptSource } = require('../lib/bookingSrc');
const { workingName } = require('../lib/staffName');
const DATE_RE  = /^\d{4}-\d{2}-\d{2}$/;
const START_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
// contact_token format gate. Shared class (lib/token): accepts legacy 32-hex
// and current 22-char base62 mints alike.
const TOKEN_RE = PUBLIC_TOKEN_RE;

const MIN_FILL_MS  = 3 * 1000;            // POST must arrive ≥ 3s after config ts
const MAX_FORM_AGE = 2 * 60 * 60 * 1000;  // …and ≤ 2h after

const LOCK_TIMEOUT_SECONDS = 10;          // GET_LOCK wait (matches oauthService)

const DEFAULT_THANKYOU_HTML =
  '<p>Thank you — your appointment has been booked.</p>';

// ─────────────────────────────────────────────────────────────
// Helpers — IP, HMAC, rate limiting
// ─────────────────────────────────────────────────────────────

function hmacHex(text) {
  return crypto
    .createHmac('sha256', process.env.JWT_SECRET)
    .update(text)
    .digest('hex');
}

// T6: the form signature covers the tenant as well as the timestamp, so a
// page served by one tenant cannot be submitted to another (one JWT_SECRET
// signs for all of them). lib/tokenTenant.js owns the framing.
function signTs(ts, tenant) {
  return hmacHex(tokenTenant.macInput(tokenTenant.ofArgument(tenant), String(ts)));
}

function sameHex(expected, sig) {
  try {
    return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(sig, 'hex'));
  } catch {
    return false;
  }
}

function sigValid(ts, sig, tenant) {
  if (typeof sig !== 'string' || !/^[a-f0-9]{64}$/.test(sig)) return false;
  const owner = tokenTenant.forVerify({ tenant, via: 'booking' });
  if (!owner) return false;
  if (sameHex(signTs(ts, owner), sig)) return true;
  // A page loaded before T6 deployed signed the bare timestamp. Accepted on
  // the implicit tenant only; MAX_FORM_AGE ends it two hours after the deploy.
  return tokenTenant.legacyAllowed(owner) && sameHex(hmacHex(String(ts)), sig);
}

// makeLimiter now comes from lib/rateLimiter (the local copy it replaces was
// byte-identical). Windows/maxes unchanged.
const readLimited = makeLimiter(60 * 1000, 30);       // config + slots
const postLimited = makeLimiter(10 * 60 * 1000, 5);   // bookings
const visitLimited = makeLimiter(60 * 1000, 30);      // visit reports (leads L3a) — their own bucket

// ─────────────────────────────────────────────────────────────
// Helpers — view loading
// ─────────────────────────────────────────────────────────────

const PW_HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Validate + normalize a booking_views.page_windows value (the optional
 * per-view weekly time restriction). Pure — the caller decides fail-open policy.
 *
 * mysql2 returns the json column already parsed; a string is tolerated
 * (defensive, mirroring provider_ids). Accepted shape:
 *   null | [] → unrestricted            → { ok:true,  value:null }
 *   [{ weekday:0–6, start?:'HH:mm', end?:'HH:mm',
 *      valid_from?:'YYYY-MM-DD', valid_to?:'YYYY-MM-DD' }, …]
 *     (both start/end or neither; start < end when present;
 *      valid_from/valid_to each optional + independent, inclusive;
 *      when both present valid_from <= valid_to — string compare)
 *                                        → { ok:true,  value:[normalized] }
 *   anything malformed                   → { ok:false, reason }
 *
 * Normalized entries carry only { weekday, start?, end?, valid_from?,
 * valid_to? } (extra keys stripped).
 *
 * @param {*} raw — booking_views.page_windows
 * @returns {{ok:true, value:?object[]} | {ok:false, reason:string}}
 */
function normalizePageWindows(raw) {
  let arr = raw;
  if (arr === undefined || arr === null) return { ok: true, value: null };
  if (typeof arr === 'string') {
    const t = arr.trim();
    if (!t) return { ok: true, value: null };
    try { arr = JSON.parse(t); } catch { return { ok: false, reason: 'not valid JSON' }; }
  }
  if (!Array.isArray(arr)) return { ok: false, reason: 'not an array' };
  if (arr.length === 0) return { ok: true, value: null };

  const out = [];
  for (const entry of arr) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, reason: 'entry is not an object' };
    }
    const wd = Number(entry.weekday);
    if (!Number.isInteger(wd) || wd < 0 || wd > 6) {
      return { ok: false, reason: `entry weekday ${JSON.stringify(entry.weekday)} is not an int 0–6` };
    }
    const hasStart = entry.start !== undefined && entry.start !== null && entry.start !== '';
    const hasEnd   = entry.end   !== undefined && entry.end   !== null && entry.end   !== '';
    if (hasStart !== hasEnd) {
      return { ok: false, reason: 'entry has exactly one of start/end (need both or neither)' };
    }

    // Optional validity range (Slice C): each of valid_from/valid_to is
    // independent; inclusive 'YYYY-MM-DD'; both present → vf <= vt.
    const hasVf = entry.valid_from !== undefined && entry.valid_from !== null && entry.valid_from !== '';
    const hasVt = entry.valid_to   !== undefined && entry.valid_to   !== null && entry.valid_to   !== '';
    let vf = null, vt = null;
    if (hasVf) {
      vf = String(entry.valid_from);
      if (!DATE_RE.test(vf)) {
        return { ok: false, reason: `entry valid_from not "YYYY-MM-DD" (${vf})` };
      }
    }
    if (hasVt) {
      vt = String(entry.valid_to);
      if (!DATE_RE.test(vt)) {
        return { ok: false, reason: `entry valid_to not "YYYY-MM-DD" (${vt})` };
      }
    }
    if (vf && vt && !(vf <= vt)) {
      return { ok: false, reason: `entry valid_from ${vf} is after valid_to ${vt}` };
    }

    const norm = { weekday: wd };
    if (hasStart) {
      const s = String(entry.start);
      const e = String(entry.end);
      if (!PW_HHMM_RE.test(s) || !PW_HHMM_RE.test(e)) {
        return { ok: false, reason: `entry start/end not "HH:mm" (${s} / ${e})` };
      }
      if (!(s < e)) {
        return { ok: false, reason: `entry start ${s} is not earlier than end ${e}` };
      }
      norm.start = s;
      norm.end = e;
    } // else all-day
    if (vf) norm.valid_from = vf;
    if (vt) norm.valid_to = vt;
    out.push(norm);
  }
  return { ok: true, value: out };
}

/**
 * Load an active booking view by slug, parse provider_ids, and sanity-check
 * config. Misconfigured views (bad provider list, appt_length outside the
 * 1–127 product cap, non-positive granularity) are
 * treated as not-found — fail safe for the visitor — and alerted so staff
 * see it. Returns null when missing/inactive/misconfigured.
 */
async function loadView(db, slug) {
  if (!SLUG_RE.test(String(slug || ''))) return null;

  const [[view]] = await db.query(
    'SELECT * FROM booking_views WHERE slug = ? AND active = 1 LIMIT 1',
    [slug]
  );
  if (!view) return null;

  // provider_ids: json column — mysql2 usually returns it parsed.
  let pids = view.provider_ids;
  if (typeof pids === 'string') {
    try { pids = JSON.parse(pids); } catch { pids = null; }
  }
  if (!Array.isArray(pids)) pids = null;
  else {
    pids = pids.map(Number).filter(n => Number.isInteger(n) && n > 0);
    if (!pids.length) pids = null;
  }

  const len  = Number(view.appt_length);
  const gran = Number(view.granularity_min);
  const bad =
    !pids ||
    !Number.isInteger(len) || len < 1 || len > 127 ||   // product cap on bookable length (column is smallint since 2026-10-28; raising this is a product decision)
    !Number.isInteger(gran) || gran < 1 ||
    (view.provider_mode === 'fixed_one' && pids.length !== 1);

  if (bad) {
    alert(db, {
      source: 'app', kind: 'booking_view_misconfigured', severity: 'error',
      group_key: `booking_view_config:${view.slug}`,
      title: `Booking view "${view.slug}" is misconfigured`,
      message:
        `booking_views.id=${view.id} failed config sanity checks ` +
        `(provider_ids=${JSON.stringify(view.provider_ids)}, ` +
        `appt_length=${view.appt_length}, granularity_min=${view.granularity_min}, ` +
        `provider_mode=${view.provider_mode}). The public widget is serving ` +
        `404s for this view until it is fixed.`,
    });
    return null;
  }

  view._provider_ids = pids; // parsed + validated

  // page_windows — optional per-view weekly time restriction (Slice A).
  // FAIL-OPEN: unlike the misconfigured-view 404 above, a broken restriction
  // must NOT block clients. Invalid → serve NORMAL availability + alert staff.
  const pw = normalizePageWindows(view.page_windows);
  if (pw.ok) {
    view._page_windows = pw.value;
  } else {
    view._page_windows = null; // serve regular availability
    alert(db, {
      source: 'app', kind: 'booking_view_windows_invalid', severity: 'error',
      group_key: `booking_view_windows:${view.slug}`,
      title: `Booking view "${view.slug}" has invalid page_windows`,
      message:
        `booking_views.id=${view.id} page_windows failed validation ` +
        `(${pw.reason}; value=${JSON.stringify(view.page_windows)}). ` +
        `The time restriction is being IGNORED — the view is serving regular ` +
        `availability until this is fixed.`,
    });
  }

  // questions — the view's intake questions (leads L2a). FAIL-OPEN like
  // page_windows: a stored list that no longer passes asks nothing, the page
  // goes on booking and staff are told.
  const asked = bookingQuestions.normalizeQuestions(view.questions);
  if (asked.ok) {
    view._questions = asked.value;
  } else {
    view._questions = null;
    alert(db, {
      source: 'app', kind: 'booking_view_questions_invalid', severity: 'error',
      group_key: `booking_view_questions:${view.slug}`,
      title: `Booking view "${view.slug}" has invalid questions`,
      message:
        `booking_views.id=${view.id} questions failed validation (${asked.reason}). ` +
        `The questions are being IGNORED — the page books without asking them ` +
        `until the view is opened and saved in the Booking Manager.`,
    });
  }

  // sms_consent_mode / sms_consent_text — the view's text-message consent
  // (leads L2b). A stored pair that no longer passes (an unknown mode, a mode
  // with no wording) shows NOTHING and records nothing — the page never
  // claims a consent it did not show — and staff are told.
  const consent = bookingConsent.normalize(view.sms_consent_mode, view.sms_consent_text);
  if (consent.ok) {
    view._consent = consent;
  } else {
    view._consent = { ok: true, mode: null, text: null };
    alert(db, {
      source: 'app', kind: 'booking_view_consent_invalid', severity: 'error',
      group_key: `booking_view_consent:${view.slug}`,
      title: `Booking view "${view.slug}" has an invalid text consent setting`,
      message:
        `booking_views.id=${view.id} sms_consent_mode / sms_consent_text failed validation (${consent.reason}). ` +
        `The consent wording is NOT being shown and no consent is recorded ` +
        `until the view is opened and saved in the Booking Manager.`,
    });
  }

  return view;
}

/** The host the page was served on, as the request says it; '' when it cannot be read. Evidence only. */
function servedHost(req) {
  try { return String(require('../lib/frontDoor').hostOf(req) || ''); } catch { return ''; }   // lazy require (convention)
}

/** Today (firm-local) as a Luxon DateTime at start of day. */
function firmToday() {
  return DateTime.now().setZone(firmTz()).startOf('day');
}

/** Is 'YYYY-MM-DD' within [today, today + horizon_days] firm-local? */
function dateWithinHorizon(dateStr, horizonDays) {
  const today = firmToday();
  const d = DateTime.fromISO(dateStr, { zone: firmTz() }).startOf('day');
  if (!d.isValid) return false;
  const last = today.plus({ days: Math.max(0, Number(horizonDays) || 0) });
  return d >= today && d <= last;
}

// ─────────────────────────────────────────────────────────────
// GET /book/:slug — widget shell (file lands in slice 6b)
// ─────────────────────────────────────────────────────────────

// '/b/:slug' is an ALIAS, not a redirect — see the header block.
//
// An ACTIVE view's shell goes out with its own title, description, Open Graph
// tags and its brand's tab icon written into <head> (lib/shellMeta.js): a
// texted link is previewed from the static head alone, before any script
// runs. An unknown or inactive slug — and a view or brand that cannot be
// read — is the file itself, exactly as before.
router.get(['/book/:slug', '/b/:slug'], async (req, res) => {
  if (!SLUG_RE.test(String(req.params.slug || ''))) {
    return res.status(404).type('text').send('Not found');
  }
  const html = await shellMeta.book(req, req.db, req.params.slug);   // never throws; null = the file
  if (html != null) {
    return res.status(200).set('Cache-Control', 'no-cache').type('html').send(html);
  }
  const file = path.join(__dirname, '..', 'public', 'book.html');
  res.sendFile(file, err => {
    if (err) res.status(404).type('text').send('Not found');
  });
});

// ─────────────────────────────────────────────────────────────
// GET /api/book/:slug/config
// ─────────────────────────────────────────────────────────────

router.get('/api/book/:slug/config', async (req, res) => {
  try {
    if (readLimited(getClientIp(req))) {
      return res.status(429).json({ status: 'error', code: 'rate_limited' });
    }
    const view = await loadView(req.db, req.params.slug);
    if (!view) return res.status(404).json({ status: 'error', code: 'not_found' });

    // A view without a logo of its own shows its brand's (the manage page's
    // order: view, then brand), and a branded view's tab icon is its brand's
    // (BR10 — a view has none of its own). An unbranded view reads nothing. A
    // brand that cannot be read costs the page its logo and icon, never the page.
    let brand = null;
    if (view.brand_id != null) {
      try {
        brand = await require('../services/brandService').getCached(req.db, view.brand_id);
      } catch (e) {
        console.warn('[booking] config: brand read failed, page shown without the brand\'s logo and icon:', e.message);
      }
    }

    // Provider names only in client_choice mode — fixed_one/any_auto views
    // never reveal who or how many providers back them.
    let providers = null;
    if (view.provider_mode === 'client_choice') {
      const [rows] = await req.db.query(
        'SELECT user, user_fname, user_lname, user_name FROM users WHERE user IN (?)',
        [view._provider_ids]
      );
      const byId = new Map(rows.map(r => [Number(r.user), r]));
      providers = view._provider_ids
        .filter(id => byId.has(id))
        .map(id => {
          const u = byId.get(id);
          return { id, name: workingName(u) || `Provider ${id}` };   // lib/staffName: never user_real_name
        });
    }

    // Bookable dates (Slice C — replaces Slice B's allowed_weekdays; no
    // back-compat shim: book.html and this file deploy together, and each
    // side treats the other's absence as "show everything").
    //
    // DELIBERATELY date-level windows math only — base weekly availability
    // (weekday + valid_from/valid_to) intersected with page_windows validity
    // at DATE granularity. NO busy/gcal/slot computation happens here: a
    // fully-booked or firm-blocked date still appears and simply resolves to
    // "no times available" on click. Union across providers (client_choice
    // caveat, accepted: a date can show where only SOME providers have base
    // availability).
    const today = firmToday();
    const todayStr = today.toFormat('yyyy-MM-dd');

    // Date-level truth needs weekday + validity only — no times.
    // DATE_FORMAT keeps vf/vt as plain strings (mysql2 would otherwise hand
    // back Date objects, which String(...).slice(0,10) mangles).
    const [uaRows] = await req.db.query(
      `SELECT user, weekday,
              DATE_FORMAT(valid_from, '%Y-%m-%d') AS valid_from,
              DATE_FORMAT(valid_to,   '%Y-%m-%d') AS valid_to
         FROM user_availability
        WHERE active = 1 AND user IN (?)`,
      [view._provider_ids]
    );

    const validOn = (r, dayStr, weekday) => {
      if (Number(r.weekday) !== weekday) return false;
      const vf = r.valid_from ? String(r.valid_from).slice(0, 10) : null;
      const vt = r.valid_to   ? String(r.valid_to).slice(0, 10)   : null;
      if (vf && dayStr < vf) return false;
      if (vt && dayStr > vt) return false;
      return true;
    };

    const horizon = Math.max(0, Number(view.horizon_days) || 0);
    const bookable_dates = [];
    for (let d = today, i = 0; i <= horizon; d = d.plus({ days: 1 }), i++) {
      const dayStr = d.toFormat('yyyy-MM-dd');
      const weekday = d.weekday % 7; // luxon 1=Mon…7=Sun → 0=Sun…6=Sat (engine convention)
      if (!uaRows.some(r => validOn(r, dayStr, weekday))) continue;
      if (view._page_windows && !view._page_windows.some(w => validOn(w, dayStr, weekday))) continue;
      bookable_dates.push(dayStr);
    }

    // page_expired: every window carries a valid_to and all are in the past —
    // the page as a whole can never offer a date again. Drives the widget's
    // "this booking link has expired" copy (vs the generic no-dates message).
    const page_expired =
      Array.isArray(view._page_windows) && view._page_windows.length > 0 &&
      view._page_windows.every(w => w.valid_to && String(w.valid_to) < todayStr);

    const ts = Date.now();
    res.json({
      title:           view.title,
      subtitle:        view.subtitle,
      accent_color:    view.accent_color || (brand && /^#[0-9a-f]{6}$/i.test(String(brand.accent_color || '')) ? brand.accent_color : null) || null,   // the view's own, else its brand's (BR15)
      logo_url:        view.logo_url || (brand && brand.logo_url) || null,
      logo_link_url:   view.logo_link_url || (brand && brand.site_url) || null,
      favicon_url:     (brand && brand.favicon_url) || null,   // null → the page's built-in icons
      footer_html:     view.footer_html || null, // raw passthrough (admin-trusted)
      platform:        view.platform,
      appt_type:       view.appt_type,
      appt_length:     view.appt_length,
      identity_mode:   view.identity_mode,
      collect_note:    !!view.collect_note,
      // The view's intake questions: id, label, type, required, options — the
      // keys lib/bookingQuestions.js forPage names, never the stored object.
      questions:       bookingQuestions.forPage(view._questions),
      // The view's text-message consent: { mode, text } or null — the two
      // keys lib/bookingConsent.js forPage names. Nothing about any number.
      sms_consent:     bookingConsent.forPage(view._consent),
      horizon_days:    view.horizon_days,
      bookable_dates,
      page_expired,
      providers,
      ts,
      sig: signTs(ts, req.tenant),
      // The firm's zone: the page works out "today" and its "Times shown in …"
      // words from it, and names none of its own. A firm with none set never
      // gets here — firmToday() above threw, and the answer is the 500 below.
      firm_tz: firmTz(),
    });
  } catch (err) {
    console.error('GET /api/book/:slug/config error:', err);
    res.status(500).json({ status: 'error', message: 'Internal error' });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /api/book/:slug/contact?c=<token> — masked saved details
// ─────────────────────────────────────────────────────────────
//
// Lets the tokened widget show "Booking as Fred R. · (•••) •••-2400 ·
// f•••@4lsg.com" so the visitor can confirm the prefill is theirs.
// Masking happens HERE — full PII never leaves the server on token paths
// (the 6a no-PII stance is narrowed to masked-display-only, no writes).
// Invalid/unknown token → the same 404 shape as a missing view.

function maskBookingName(fname, lname) {
  const first = String(fname || '').trim();
  if (!first) return null;
  const li = String(lname || '').trim().charAt(0);
  // '-' is the public-create lname placeholder — don't surface it.
  return (li && li !== '-') ? `${first} ${li.toUpperCase()}.` : first;
}
function maskBookingPhone(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  return d.length >= 4 ? `(•••) •••-${d.slice(-4)}` : null;
}
function maskBookingEmail(email) {
  const s = String(email || '').trim();
  const at = s.indexOf('@');
  return at >= 1 ? `${s[0]}•••@${s.slice(at + 1)}` : null;
}

router.get('/api/book/:slug/contact', async (req, res) => {
  try {
    if (readLimited(getClientIp(req))) {
      return res.status(429).json({ status: 'error', code: 'rate_limited' });
    }
    const view = await loadView(req.db, req.params.slug);
    if (!view) return res.status(404).json({ status: 'error', code: 'not_found' });

    const token = String(req.query.c || '');
    if (!TOKEN_RE.test(token)) {
      return res.status(404).json({ status: 'error', code: 'not_found' });
    }
    const [[row]] = await req.db.query(
      `SELECT contact_fname, contact_lname, contact_phone, contact_email
         FROM contacts WHERE contact_token = ? LIMIT 1`,
      [token]
    );
    if (!row) return res.status(404).json({ status: 'error', code: 'not_found' });

    res.json({
      success: true,
      display: {
        name:  maskBookingName(row.contact_fname, row.contact_lname),
        phone: maskBookingPhone(row.contact_phone),
        email: maskBookingEmail(row.contact_email),
      },
    });
  } catch (err) {
    console.error('GET /api/book/:slug/contact error:', err);
    res.status(500).json({ status: 'error', message: 'Internal error' });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /api/book/:slug/slots?date=YYYY-MM-DD&provider=N
// ─────────────────────────────────────────────────────────────

/**
 * Resolve which provider ids to compute slots for, per provider_mode.
 * Returns { pids } or { error: { status, code } }.
 *  fixed_one     → the one id; `provider` param ignored
 *  client_choice → `provider` required and must be ∈ provider_ids
 *  any_auto      → all ids (union computed by caller)
 */
function slotProviders(view, providerParam) {
  if (view.provider_mode === 'fixed_one') {
    return { pids: [view._provider_ids[0]] };
  }
  if (view.provider_mode === 'client_choice') {
    const p = Number(providerParam);
    if (!Number.isInteger(p) || !view._provider_ids.includes(p)) {
      return { error: { status: 400, code: 'invalid_provider' } };
    }
    return { pids: [p] };
  }
  // any_auto — provider param is not honored
  return { pids: view._provider_ids };
}

router.get('/api/book/:slug/slots', async (req, res) => {
  try {
    if (readLimited(getClientIp(req))) {
      return res.status(429).json({ status: 'error', code: 'rate_limited' });
    }
    const view = await loadView(req.db, req.params.slug);
    if (!view) return res.status(404).json({ status: 'error', code: 'not_found' });

    const dateStr = String(req.query.date || '');
    if (!DATE_RE.test(dateStr)) {
      return res.status(400).json({ status: 'error', code: 'invalid_date' });
    }
    if (!dateWithinHorizon(dateStr, view.horizon_days)) {
      return res.json({ success: true, slots: [] }); // valid date, out of window
    }

    const sel = slotProviders(view, req.query.provider);
    if (sel.error) {
      return res.status(sel.error.status).json({ status: 'error', code: sel.error.code });
    }

    const perProvider = await getSlots(req.db, {
      providerIds:     sel.pids,
      appt_length:     view.appt_length,
      buffer_min:      view.buffer_min,
      from:            dateStr,
      to:              dateStr,
      granularity:     view.granularity_min,
      min_notice_min:  view.min_notice_min,
      restrict_windows: view._page_windows,
    });

    // Flat array: union across providers (only any_auto has >1), deduped,
    // sorted. The widget never needs per-provider shape — provider choice
    // in any_auto happens at booking time, not here.
    const set = new Set();
    for (const pid of sel.pids) {
      for (const s of (perProvider[pid] || [])) set.add(s);
    }
    // "Times shown per day": only what is SHOWN. The POST books any open time,
    // so one that leaves the list while a visitor types still books.
    res.json({ success: true, slots: slotPick.pick([...set], view.slots_per_day, { viewId: view.id, date: dateStr }) });
  } catch (err) {
    console.error('GET /api/book/:slug/slots error:', err);
    res.status(500).json({ status: 'error', message: 'Internal error' });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /api/book/:slug/calendar.ics?start=YYYY-MM-DD HH:mm
// ─────────────────────────────────────────────────────────────
//
// The thank-you step's "Add to calendar" file (bookedEvent above says why it
// is made from the view and the start, and needs no token). `start` is TEXT
// of the slot shape or the answer is 400 — a repeated ?start= arrives as an
// array — and a day outside the view's booking window is not found: the file
// is only ever for a time this view could have booked.

router.get('/api/book/:slug/calendar.ics', async (req, res) => {
  try {
    if (readLimited(getClientIp(req))) {
      return res.status(429).json({ status: 'error', code: 'rate_limited' });
    }
    const view = await loadView(req.db, req.params.slug);
    if (!view) return res.status(404).json({ status: 'error', code: 'not_found' });

    const start = req.query.start;
    if (typeof start !== 'string' || !START_RE.test(start)) {
      return res.status(400).json({ status: 'error', code: 'invalid_start' });
    }
    if (!dateWithinHorizon(start.slice(0, 10), view.horizon_days)) {
      return res.status(404).json({ status: 'error', code: 'not_found' });
    }
    const text = apptIcs.build(await bookedEvent(req.db, view, start));
    if (!text) return res.status(400).json({ status: 'error', code: 'invalid_start' });
    return apptIcs.send(res, text);
  } catch (err) {
    console.error('GET /api/book/:slug/calendar.ics error:', err);
    res.status(500).json({ status: 'error', message: 'Internal error' });
  }
});

// ─────────────────────────────────────────────────────────────
// POST /api/book/:slug — the booking pipeline
// ─────────────────────────────────────────────────────────────

/**
 * The fake-success response. Indistinguishable from a real booking from the
 * client's perspective; used for honeypot / too-fast / POST-rate-limit drops.
 */
async function fakeSuccess(req, res, view) {
  return res.json(successBody(view, await bookedCalendar(req.db, view, (req.body || {}).start)));
}

/**
 * "Add to calendar" for the slot a visitor just booked on `view` — what the
 * calendar event says. Built from the view and the start, NOT from the
 * appointment row, and that is deliberate:
 *
 *   The row's own download is GET /api/m/<token>/calendar.ics (routes/manage.js),
 *   authorised by the manage token. The thank-you step cannot use it, because
 *   the booking response must never carry that token: on the public path a
 *   booking attaches to whichever contact owns the phone number typed in, so
 *   the token would hand a stranger that client's first name and their other
 *   appointments (GET /api/m/:token `others`, each with its own manage token).
 *   The token goes only to the phone and email on file, as it always has.
 *
 *   Nothing here needs authorising instead: the visitor chose the start, and
 *   the type, length and platform are the view's public config (/config). No
 *   contact, provider or appointment id is read or written. The start is the
 *   string the booking stored in appt_date, turned into an instant with the
 *   same zone (firmTz()), so the time is the appointment's.
 *
 * The UID is the one the manage page's file gives the same appointment
 * (view + start), so adding it from both places makes one event.
 * → the arguments of lib/apptIcs build() / googleUrl().
 */
async function bookedEvent(db, view, start) {
  const name = await shellMeta.nameFor(db, view.brand_id);   // the view's brand, else the firm
  const type = String(view.appt_type || '').trim() || 'Appointment';
  return {
    uid:       apptIcs.uidFor(`view:${view.id}|${start}`),
    start,
    lengthMin: view.appt_length,
    zone:      firmTz(),
    summary:   name ? `${type} \u2014 ${name}` : type,
    location:  apptIcs.platformLabel(view.platform),
  };
}

/**
 * The success body's `calendar`: { ics_url, google_url }, or null when the
 * start is not a slot string. Real and fake successes get the same answer for
 * the same request — it is made from the request and the view alone. Never
 * throws: a calendar link must not fail a booking that has been made.
 */
async function bookedCalendar(db, view, start) {
  try {
    if (typeof start !== 'string' || !START_RE.test(start)) return null;
    const google = apptIcs.googleUrl(await bookedEvent(db, view, start));
    if (!google) return null;
    return {
      ics_url: `/api/book/${encodeURIComponent(view.slug)}/calendar.ics?start=${encodeURIComponent(start)}`,
      google_url: google,
    };
  } catch (err) {
    console.warn('[booking] calendar links not made:', err && err.message);
    return null;
  }
}

/**
 * The ONE success shape, real or fake. redirect_url (booking_views.redirect_url,
 * https-validated on save) tells public/book.html where to send the visitor
 * after it has shown thankyou_html; null = stay on the thank-you. Re-checked
 * here so a hand-edited row can never hand the widget a javascript: or http:
 * target. `calendar` (bookedCalendar) is the thank-you's "Add to calendar":
 * present when there is one, absent otherwise.
 */
function successBody(view, calendar) {
  let redirect = null;
  if (view.redirect_url) {
    try {
      const u = new URL(String(view.redirect_url));
      if (u.protocol === 'https:' && u.hostname) redirect = u.href;
    } catch { /* not a URL: no redirect */ }
  }
  return {
    success: true,
    thankyou_html: view.thankyou_html || DEFAULT_THANKYOU_HTML,
    redirect_url: redirect,
    ...(calendar ? { calendar } : {}),
  };
}

/**
 * Resolve the contact for this booking. Returns
 *   { contactId, matchedBy }         — resolved; matchedBy is 'token', 'phone',
 *                                      'email' or 'created'. On the public path
 *                                      phoneTyped is the ten digits typed.
 *   { error: { status, code } }      — hard failure
 * The token path NEVER echoes contact PII; errors carry codes only.
 *
 * matchedBy 'email' (leads L2a): no contact has the typed number and one has
 * the typed address. The contact is reused and its phone is NOT changed; the
 * typed number is kept on the appointment (the route puts it in the snapshot
 * and the log entry) — before, it was stored nowhere.
 */
async function resolveBookingContact(db, body) {
  const hasPublicFields =
    (typeof body.first === 'string' && body.first.trim() !== '') &&
    (body.phone != null && String(body.phone).trim() !== '');

  // ── 1. contact_token ──
  if (body.c != null && body.c !== '') {
    const token = String(body.c);
    if (TOKEN_RE.test(token)) {
      const [[row]] = await db.query(
        'SELECT contact_id FROM contacts WHERE contact_token = ? LIMIT 1',
        [token]
      );
      if (row) return { contactId: row.contact_id, matchedBy: 'token' };
    }
    if (!hasPublicFields) return { error: { status: 400, code: 'invalid_token' } };
    // fall through to public path
  }

  // ── 2. public find-or-create ──
  const first = String(body.first || '').trim();
  const last  = String(body.last  || '').trim();
  if (!first || !last) return { error: { status: 400, code: 'missing_name' } };
  // A name is shown on staff pages; markup characters have no place in one.
  // Refused as a name that was not given (the page's own message for it).
  if (/[<>]/.test(first) || /[<>]/.test(last)) {
    return { error: { status: 400, code: 'missing_name' } };
  }

  const phoneNorm = contactService.normalizePhone(String(body.phone || ''));
  if (phoneNorm.length !== 10) {
    return { error: { status: 400, code: 'invalid_phone' } };
  }

  let emailNorm = '';
  if (body.email != null && String(body.email).trim() !== '') {
    emailNorm = contactService.normalizeEmail(String(body.email));
    if (!emailNorm.includes('@') || emailNorm.length < 3 || emailNorm.length > 50) {
      return { error: { status: 400, code: 'invalid_email' } };
    }
    // An address is shown on staff pages: markup characters, a double quote,
    // white space and control characters have no place in one.
    if (/[<>"\s\u0000-\u001f\u007f]/.test(emailNorm)) {
      return { error: { status: 400, code: 'invalid_email' } };
    }
  }

  // Find: phone match beats email match; within a kind, the resolver's
  // strongest source wins; final tie → lowest contact_id (matches' order).
  const resolved = await contactService.resolveContactsByValue(
    db,
    { phone: phoneNorm, email: emailNorm || null },
    { include_ended: false, include_legacy_secondary: true }
  );
  const SOURCE_RANK = { child_active: 0, child_ended: 1, legacy_primary: 2, legacy_secondary: 3 };
  const best = (kind) => {
    const k = kind === 'phone' ? 'matched_by_phone' : 'matched_by_email';
    return resolved.matches
      .filter(m => m[k])
      .sort((a, b) =>
        (SOURCE_RANK[a[k].source] - SOURCE_RANK[b[k].source]) ||
        (a.contact_id - b.contact_id))[0] || null;
  };
  const byPhone = best('phone');
  const match = byPhone || best('email');
  if (match) return { contactId: match.contact_id, matchedBy: byPhone ? 'phone' : 'email', phoneTyped: phoneNorm };

  // Create. contact_lname is NOT NULL + required by createContact;
  // last is validated above, so no placeholder needed.
  const created = await contactService.createContact(db, {
    fname: first.slice(0, 20),
    lname: last.slice(0, 30),
    phone: phoneNorm,
    email: emailNorm,
    type:  'person',                 // dominant contact_type in live data
    notes: '',
  }, { userId: 0 });
  return { contactId: created.contact_id, created: true, matchedBy: 'created', phoneTyped: phoneNorm };
}

/**
 * Pick the provider for an any_auto booking: restrict to providers whose
 * slot set (already computed) contains `start`, order by that civil day's
 * Scheduled-appt count ascending, tie → lowest user id. Returns ordered
 * candidate array (the booking loop tries them in order under per-provider
 * locks).
 */
async function anyAutoCandidates(db, view, dateStr, start, perProvider) {
  const holders = view._provider_ids.filter(
    pid => (perProvider[pid] || []).includes(start)
  );
  if (!holders.length) return [];

  const dayStart = `${dateStr} 00:00:00`;
  const dayEnd   = DateTime.fromISO(dateStr, { zone: firmTz() })
    .plus({ days: 1 }).toFormat('yyyy-MM-dd 00:00:00');

  const [rows] = await db.query(
    `SELECT appt_with, COUNT(*) AS n
       FROM appts
      WHERE appt_status = 'Scheduled'
        AND appt_with IN (?)
        AND appt_date >= ? AND appt_date < ?
      GROUP BY appt_with`,
    [holders, dayStart, dayEnd]
  );
  const load = new Map(rows.map(r => [Number(r.appt_with), Number(r.n)]));
  return holders.sort((a, b) =>
    ((load.get(a) || 0) - (load.get(b) || 0)) || (a - b));
}

/**
 * The case a booking on `view` belongs to (leads L1b) — only for a view whose
 * `create_case_type` names a case type; a view without one books case-less,
 * as every view did before. → { case_id, created }.
 *
 * WHY: the reminder sequence freezes `trigger_data.case_id` when createAppt
 * enrols it, and a sequence that reads the case (its intake form, its id in a
 * link) skips every step that asks for one. The case therefore has to exist
 * BEFORE createAppt and be handed to it. Which views need one, and of what
 * type, is the view's own setting: nothing here names a type.
 *
 * WHICH CASE: the contact's open lead OF THE VIEW'S TYPE —
 * intakeService.findIntakeCase with { caseType }: Primary, not Closed/
 * Concluded, its LATEST pipeline row on a non-terminal stage of an intake-role
 * template, and cases.case_type the view's (leads L1c: two kinds of view open
 * cases, and a mediation booking must not land on a bankruptcy lead, nor the
 * reverse; an untyped lead is not adopted either) — else a NEW case of the
 * view's type. Never "the contact's open case of the same type" whatever its
 * pipeline position: the public page knows its visitor by a typed phone number
 * alone, so that rule would put a stranger's booking, its reminder texts and
 * its intake link on a retained client's live matter. A second lead is merged
 * in a click; that is not.
 *
 * The type must be one the firm has NOW (lib/caseTypeVocab): a type removed
 * after the view was saved throws here, and the caller refuses the booking —
 * never a quiet case-less appointment.
 *
 * THE BRAND (leads L1c): a case this function CREATES is stamped with the
 * view's brand (cases.brand_id), as the appointment is — a stamp at creation,
 * never a derivation at read time — so what is later sent about the case with
 * no appointment of its own (a contract, a document request, the portal)
 * speaks for the brand the client booked with. A lead that is JOINED keeps the
 * brand it has, set or not. A brand that cannot be stamped (retired, unknown,
 * a malformed id) does not refuse the booking: the case is made with no brand
 * and a warning alert names the view and the brand id. Any other failure of
 * the brand read, or of the case, is the refusal below.
 *
 * Runs on the pool, like createAppt: intakeCase is three autocommit writes
 * (case, Primary link, log) and its own fire-and-forget case.created.
 */
async function bookingCase(db, view, contactId) {
  const want = String(view.create_case_type == null ? '' : view.create_case_type).trim();
  const type = await caseTypeVocab.canonical(db, want);
  if (!type) {
    const e = new Error(`the view's case type ${JSON.stringify(want)} is not one of the firm's case types`);
    e.code = 'BOOKING_CASE_TYPE_UNKNOWN';
    throw e;
  }
  const lead = await intakeService.findIntakeCase(db, contactId, { caseType: type });
  if (lead && lead.case_id) return { case_id: String(lead.case_id), created: false };

  // The view's brand, for the case about to be made. brandService.stampable
  // throws status 400 for a brand that may not be stamped — that alone is
  // answered with an unbranded case; a read that failed is not a verdict.
  let brandId = null;
  if (view.brand_id != null) {
    try {
      brandId = await require('../services/brandService').stampable(db, view.brand_id);   // lazy require (convention)
    } catch (err) {
      if (!err || err.status !== 400) throw err;
      alert(db, {
        source: 'app', kind: 'booking_case_brand', severity: 'warning',
        group_key: `booking_case:${view.slug}`,
        title:   `Booking: the case was created without the view's brand (view ${view.slug})`,
        message: `view=${view.slug} contact=${contactId} brand_id=${JSON.stringify(view.brand_id)}: ${err.message}`,
        context: { view_id: view.id, slug: view.slug, contact_id: contactId, brand_id: view.brand_id },
      });
    }
  }

  // duplicate:'duplicate' — intakeCase's own find is the same-type rule this
  // function exists to avoid (see above); the lead lookup already ran.
  // The brand goes in the OPTIONS, never the body (intakeCase reads no brand from a body).
  const made = await intakeService.intakeCase(db, { contact_id: contactId, case_type: type, duplicate: 'duplicate' }, { brandId });
  if (!made || made.outcome !== 'created' || !made.case_id) {
    throw new Error(`the case was not created (${(made && made.outcome) || 'no answer'}${made && made.message ? ': ' + made.message : ''})`);
  }
  return { case_id: String(made.case_id), created: true };
}

/** A view that asks for a case: `create_case_type` holds a non-blank string. */
function wantsCase(view) {
  return typeof view.create_case_type === 'string' && view.create_case_type.trim() !== '';
}

/**
 * The alert of a booking refused over its case. Severity 'error' on the first
 * one, transient or not: a visitor was shown an error and no appointment
 * exists, so somebody has to act — this never heals by itself. The title
 * names the view only; the contact is an id, never a name or a number.
 */
function alertBookingCase(db, view, contactId, kind, title, detail) {
  return alert(db, {
    source: 'app', kind, severity: 'error',
    group_key: `booking_case:${view.slug}`,
    title:   `${title} (view ${view.slug})`,
    message: `view=${view.slug} contact=${contactId} case_type=${JSON.stringify(view.create_case_type)}: ${detail}`,
    context: { view_id: view.id, slug: view.slug, contact_id: contactId },
  });
}

/**
 * Under the per-provider named lock: re-verify the slot, then createAppt.
 * GET_LOCK/RELEASE_LOCK and the in-between queries run on ONE dedicated
 * connection — named locks are session-scoped, so pool-level queries could
 * acquire and "release" on different sessions and leak the lock.
 * Returns { apptId } on success, null when the slot is no longer available,
 * and throws on infrastructure errors.
 * `intake` (leads L2a) is the snapshot of the view's questions and their
 * answers (lib/bookingQuestions.js snapshot), handed to createAppt as it is;
 * null (every caller but the booking POST — and the POST itself when the view
 * asks nothing and no number is to be kept) stores none.
 * `matchedBy` (leads L2c) is resolveBookingContact's: how the visitor was
 * identified, which decides whether an answer may fill a field of the record
 * (services/bookingFieldService.js). `report`, when the caller hands an
 * object, is filled on success with the booking's case id (`caseId`, null for
 * a view with no case) and what became of each mapped answer
 * (`fieldOutcomes`) — the return stays { apptId }.
 * `attribution` (leads L3c) is pageVisitService.findBookingVisit's answer for
 * the visit the page named, handed to createAppt as it is; null stores none.
 */
async function bookUnderLock(db, view, providerId, dateStr, start, contactId, note, apptSource, intake = null, { matchedBy = null, report = null, attribution = null } = {}) {
  // Per database (lib/dbLock, Tenancy T5): 'book:<provider>:<DATABASE()>'
  // (a lost fence double-books).
  const lockKey = `book:${providerId}`;
  const conn = await db.getConnection();
  let lock = null;
  let discard = false;
  try {
    try {
      lock = await dbLock.acquire(conn, lockKey, LOCK_TIMEOUT_SECONDS,
        { alias: 'lockAcquired' });
    } catch (err) {
      if (err && err.dbLockMayBeHeld) discard = true;
      throw err;
    }
    if (!lock.granted) {
      throw new Error(`Could not acquire booking lock for provider ${providerId}`);
    }

    // Authoritative re-check on the locked session's view of the world.
    // (getSlots reads through `conn` — a PoolConnection supports .query the
    // same as the pool.)
    const fresh = await getSlots(conn, {
      providerIds:     [providerId],
      appt_length:     view.appt_length,
      buffer_min:      view.buffer_min,
      from:            dateStr,
      to:              dateStr,
      granularity:     view.granularity_min,
      min_notice_min:  view.min_notice_min,
      restrict_windows: view._page_windows, // enforcement: out-of-window start 409s
    });
    if (!(fresh[providerId] || []).includes(start)) return null;

    // The view's case (leads L1b), only now: the slot is real and ours, so a
    // slot that was taken — and every request dropped before this function —
    // has created nothing. A case that cannot be had refuses the booking:
    // the throw leaves no appointment, the route answers its ordinary error.
    let caseRef = null;
    if (wantsCase(view)) {
      try {
        caseRef = await bookingCase(db, view, contactId);
      } catch (err) {
        alertBookingCase(db, view, contactId, 'booking_case_failed',
          'Booking refused: its case could not be created', err.message);
        throw err;
      }
    }

    // Answers that are also saved to a custom field (leads L2c), only now:
    // the slot is ours and the case exists. Fill-empty only, through the real
    // writers; never throws and never refuses the booking. What happened to
    // each answer comes back IN the snapshot, so createAppt's one transaction
    // stores it and writes it into the creation log entry.
    const fields = await bookingFields.fill(db, { view, intake, contactId, caseRef, matchedBy });
    intake = fields.intake;

    // createAppt internally takes its own pool connection for its
    // transaction — fine; the named lock (held on `conn`) is what
    // serializes check+insert across requests/instances.
    const result = await apptService.createAppt(db, {
      contact_id:    contactId,
      case_id:       caseRef ? caseRef.case_id : '',
      appt_length:   view.appt_length,
      appt_type:     view.appt_type,
      // U5 — the view's registry key, when it has one. createAppt prefers a
      // GIVEN key that exists in the registry and otherwise falls through to
      // resolving the label (U2 resolveForCreate semantics), so a view whose
      // type_key is still NULL keeps booking exactly as it did before.
      type_key:      view.type_key || null,
      appt_platform: view.platform,
      appt_date:     `${start}:00`,
      appt_with:     providerId,
      note:          note,
      intake,                         // leads L2a: appts.appt_intake + the log lines + the hook's `answers`
      appt_source:   apptSource,      // composeApptSource: the view's tag, ":<src>" appended when the embed sent one
      attribution,                    // leads L3c: the visit claimed + appts.appt_attribution + the hook's `attribution`
      appt_view_id:  view.id,         // slice 9b: branding + lifecycle hooks
      brand_id:      view.brand_id ?? null,   // Brands BR1: stamped at booking, never derived later
      confirm_sms:   false,           // confirmations are template-driven below
      confirm_email: false,
      actingUserId:  0,
      source:        'client',        // public booking widget — fires office alert
    }).catch((err) => {
      // The appointment was not written but a case made for it a moment ago
      // was: it stays (cases are never deleted here) and the same visitor's
      // retry finds it as their open lead once the pipeline has placed it.
      if (caseRef && caseRef.created) {
        alertBookingCase(db, view, contactId, 'booking_case_orphan',
          'Booking failed after its case was created',
          `case ${caseRef.case_id} has no appointment: ${err.message}`);
      }
      throw err;
    });
    if (report) {
      report.caseId = caseRef ? caseRef.case_id : null;
      report.fieldOutcomes = fields.outcomes;
    }
    return { apptId: result.appt_id };
  } finally {
    if (lock && lock.held.length) {
      try { await dbLock.release(conn, lock); }
      catch (e) {
        discard = true;
        console.error('[booking] RELEASE_LOCK failed — discarding the connection:', e.message);
      }
    }
    // A session that may still hold the lock is destroyed, never pooled: the
    // next borrower would hold this provider's booking lock without knowing.
    if (discard) conn.destroy(); else conn.release();
  }
}

/**
 * Post-create side effects: template confirmation (SMS/email from the view's
 * brand's senders, else the app_settings default senders — brandService.
 * sendersFor, same convention as apptService.sendApptConfirmation) and the
 * view's hook. The template sees the same brand ({{firm.*}} merged,
 * {{brand.*}} raw): view.brand_id is what the appointment was just stamped
 * with. All fire-and-forget; failures alert but never affect the response.
 *
 * `textsOffLine` (leads L2b): the sentence for a booker whose number has text
 * messages turned off (services/bookingConsentService.js), or null. When set,
 * the confirmation EMAIL carries it as its last paragraph — text, like the
 * rest of that email. The confirmation text is not sent to such a number at
 * all (the skip below), so the email and the booked screen are where it is said.
 */
function fireSideEffects(db, view, { apptId, contactId, providerId, start, textsOffLine = null }) {
  // ── Confirmation ──
  if (view.confirm_template && (view.confirm_sms || view.confirm_email)) {
    (async () => {
      const r = await resolveTemplate({
        db,
        text:   view.confirm_template,
        refs:   { contacts: { contact_id: contactId }, appts: { appt_id: apptId }, brand_id: view.brand_id ?? null },
        strict: false,
      });
      const message = r.text;
      if (!message || !message.trim()) return;
      if (r.unresolved?.length) {
        console.warn(`[booking] confirm template left unresolved placeholders (view=${view.slug}):`, r.unresolved);
      }

      const senders = await require('../services/brandService').sendersFor(db, { brandId: view.brand_id ?? null });
      const [[contact]] = await db.query(
        'SELECT contact_phone, contact_email FROM contacts WHERE contact_id = ?',
        [contactId]
      );

      // Automated confirmations skip an opted-out number (ruling 2026-10-27,
      // D19) — logged, never alerted: expected behaviour, not a send failure.
      // An email opt-out is marketing-only (YisraMail D18): the email check
      // never skips today; it stays for C7.
      const optout = require('../services/optoutService');
      const smsOptedOut = !!(view.confirm_sms && contact?.contact_phone
        && (await optout.findOptedOut(db, 'sms', contact.contact_phone)).length);
      const emailOptedOut = !!(view.confirm_email && contact?.contact_email
        && (await optout.findOptedOut(db, 'email', contact.contact_email)).length);
      if (smsOptedOut)   console.log(`[booking] confirmation SMS skipped — contact ${contactId}'s number opted out (view=${view.slug} appt=${apptId})`);
      if (emailOptedOut) console.log(`[booking] confirmation email skipped — contact ${contactId}'s address opted out (view=${view.slug} appt=${apptId})`);

      if (view.confirm_sms && !smsOptedOut && contact?.contact_phone && senders.sms_from) {
        phoneService.sendSms(db, senders.sms_from, contact.contact_phone, message, { sentBy: 0, purpose: 'reply' })
          .catch(err => alert(db, {
            source: 'app', kind: 'booking_confirm_sms_failed', severity: 'error',
            group_key: `booking_confirm:${view.slug}`,
            title: 'Booking confirmation SMS failed',
            message: `view=${view.slug} appt=${apptId} contact=${contactId}: ${err.message}`,
          }));
      }
      if (view.confirm_email && !emailOptedOut && contact?.contact_email && senders.email_from) {
        emailService.sendEmail(db, {
          from:    senders.email_from,
          to:      contact.contact_email,
          subject: view.title || 'Appointment Confirmation',
          text:    typeof textsOffLine === 'string' && textsOffLine ? `${message}\n\n${textsOffLine}` : message,
          sent_by: 0,
          purpose: 'reply',
        }).catch(err => alert(db, {
          source: 'app', kind: 'booking_confirm_email_failed', severity: 'error',
          group_key: `booking_confirm:${view.slug}`,
          title: 'Booking confirmation email failed',
          message: `view=${view.slug} appt=${apptId} contact=${contactId}: ${err.message}`,
        }));
      }
    })().catch(err => alert(db, {
      source: 'app', kind: 'booking_confirm_failed', severity: 'error',
      group_key: `booking_confirm:${view.slug}`,
      title: 'Booking confirmation pipeline failed',
      message: `view=${view.slug} appt=${apptId} contact=${contactId}: ${err.message}`,
    }));
  }

  // (View hook firing moved into apptService.createAppt — slice 9b. The
  // hook now fires centrally off appts.appt_view_id with an `event` field,
  // covering staff reschedules/cancels and manage-page rebooks too.)
}

// ─────────────────────────────────────────────────────────────
// POST /api/book/:slug/visit — one visit to the page (leads L3a)
// ─────────────────────────────────────────────────────────────

// The page's report is a handful of short values; a body that announces more
// than this is not one. (The app-wide JSON parser has already read the body
// by now — this bounds what is USED, and lib/pageVisit.js caps every value;
// a body sent without a length is judged by those caps alone.)
const VISIT_BODY_MAX = 2048;

/** The one answer of the visit route. `token` — the stored visit's; absent, a fresh one that names nothing. */
function visitAnswer(res, token) {
  return res.status(200).set('Cache-Control', 'no-store').json({ v: token || generateToken() });
}

router.post('/api/book/:slug/visit', async (req, res) => {
  try {
    if (visitLimited(getClientIp(req))) return visitAnswer(res);
    const announced = Number(req.headers['content-length']);
    if (announced > VISIT_BODY_MAX) return visitAnswer(res);
    const view = await loadView(req.db, req.params.slug);
    if (!view) return visitAnswer(res);
    const targetId = Number(view.id);
    if (!Number.isInteger(targetId) || targetId <= 0) return visitAnswer(res);
    let token = null;
    try {
      token = await pageVisitService.recordVisit(req.db, {
        kind: 'booking',
        targetId,
        host: servedHost(req),
        body: req.body,
        ip: getClientIp(req),
        userAgent: req.headers['user-agent'],
      });
    } catch (err) {
      // One row a day, however many visits fail (dedup_key): the page works
      // without the count, so this is a warning, never a page.
      const day = new Date().toISOString().slice(0, 10);
      Promise.resolve(alert(req.db, {
        source: 'app', kind: 'page_visit_write_failed', severity: 'warning',
        group_key: 'page_visit_write_failed',
        dedup_key: `page_visit_write_failed:${day}`,
        title: 'Booking page visits are not being counted',
        message:
          `A visit to the booking page "${view.slug}" could not be stored (${err.code || ''} ${String(err.message).slice(0, 200)}). ` +
          'The page books as before; visits go uncounted until this is fixed. ' +
          'If the tables page_visits / page_visit_salts do not exist: node scripts/leadsL3aMigrate.js. ' +
          'One alert a day, however many visits fail.',
      })).catch(() => {});
    }
    return visitAnswer(res, token);
  } catch (err) {
    console.error('[POST /api/book/:slug/visit]', err.message);
    return visitAnswer(res);
  }
});

router.post('/api/book/:slug', async (req, res) => {
  try {
    const view = await loadView(req.db, req.params.slug);
    if (!view) return res.status(404).json({ status: 'error', code: 'not_found' });

    const body = req.body || {};
    const ip = getClientIp(req);

    // ── 1. Rate limit (silent fake success — bots can't tell) ──
    if (postLimited(ip)) return fakeSuccess(req, res, view);

    // ── 2. Abuse guards ──
    if (body.website != null && String(body.website).trim() !== '') {
      return fakeSuccess(req, res, view);        // honeypot → silent drop
    }
    const ts = Number(body.ts);
    if (!Number.isFinite(ts) || !sigValid(ts, body.sig, req.tenant)) {
      return res.status(400).json({ status: 'error', code: 'invalid_request' });
    }
    const age = Date.now() - ts;
    if (age < MIN_FILL_MS) return fakeSuccess(req, res, view);   // too fast → bot
    if (age > MAX_FORM_AGE) {
      return res.status(400).json({
        status: 'error', code: 'stale_form',
        message: 'This page has expired — please refresh and try again.',
      });
    }

    // ── 3. start parses, within horizon, ≥ now + min_notice ──
    const start = String(body.start || '');
    if (!START_RE.test(start)) {
      return res.status(400).json({ status: 'error', code: 'invalid_start' });
    }
    const startDt = DateTime.fromFormat(start, 'yyyy-MM-dd HH:mm', { zone: firmTz() });
    if (!startDt.isValid) {
      return res.status(400).json({ status: 'error', code: 'invalid_start' });
    }
    const dateStr = start.slice(0, 10);
    if (!dateWithinHorizon(dateStr, view.horizon_days)) {
      return res.status(400).json({ status: 'error', code: 'outside_horizon' });
    }
    const earliest = DateTime.now().setZone(firmTz())
      .plus({ minutes: Math.max(0, Number(view.min_notice_min) || 0) });
    if (startDt < earliest) {
      return res.status(409).json({ status: 'error', code: 'slot_taken' });
    }

    // ── 3b. The view's questions (leads L2a) — judged before any contact is
    //    looked up or made: a refused answer creates nothing. A code only.
    const answered = bookingQuestions.readAnswers(view._questions, body.answers);
    if (!answered.ok) {
      return res.status(400).json({ status: 'error', code: answered.code });
    }

    // ── 3c. The view's text-message consent (leads L2b) — judged here too,
    //    before any contact: a missing tick creates nothing. The tick is a
    //    BOOLEAN or it is refused. Nothing here reads any number's consent.
    const tick = bookingConsent.readTick(view._consent.mode, body.sms_consent);
    if (!tick.ok) {
      return res.status(400).json({ status: 'error', code: tick.code });
    }

    // ── 4. Identity ──
    const ident = await resolveBookingContact(req.db, body);
    if (ident.error) {
      return res.status(ident.error.status).json({ status: 'error', code: ident.error.code });
    }
    const contactId = ident.contactId;

    // Note (only when the view collects it)
    const note = view.collect_note && typeof body.note === 'string'
      ? body.note.trim().slice(0, 500)
      : '';
    // Attribution tag (?src= on the embed, forwarded by the widget). Invalid
    // or absent → the view's own source_tag, exactly as before.
    const apptSource = composeApptSource(view, normalizeSrcTag(body.src));
    // What was asked and answered, as shown — and the number typed by a
    // visitor matched to an existing contact by email, which is not that
    // contact's and is stored nowhere else. Null when there is neither: an
    // ordinary booking on a view that asks nothing records nothing.
    // A view with a consent mode always records: the wording AS SHOWN, the
    // tick, and where the request came from (evidence).
    const intake = bookingQuestions.snapshot(view, view._questions, answered.answers, {
      typedPhone: ident.matchedBy === 'email' ? ident.phoneTyped : null,
      consent: bookingConsent.evidence(view._consent, {
        ticked: tick.ticked, viewId: view.id, host: servedHost(req), ip,
        userAgent: req.get('user-agent'), at: new Date(),
      }),
    });

    // The visit this booking was made on (leads L3c). body.visit is optional
    // and is ANYTHING: findBookingVisit proves it text of the token's shape
    // before it is bound, answers null for whatever names no usable visit of
    // THIS view, and never throws. Nothing below branches on the answer but
    // what createAppt stores: no status, no body and no side effect of this
    // request differs with or without a token.
    const attribution = await pageVisitService.findBookingVisit(req.db, { token: body.visit, viewId: view.id });

    // ── 5 + 6. Provider resolution + lock + re-verify + create ──
    let candidates;
    if (view.provider_mode === 'fixed_one') {
      candidates = [view._provider_ids[0]];
    } else if (view.provider_mode === 'client_choice') {
      const p = Number(body.provider);
      if (!Number.isInteger(p) || !view._provider_ids.includes(p)) {
        return res.status(400).json({ status: 'error', code: 'invalid_provider' });
      }
      candidates = [p];
    } else {
      // any_auto: union for the day, restrict to providers holding `start`,
      // least-loaded first. The per-candidate re-check happens inside each
      // provider's lock; this ordering pass is just the pick heuristic.
      const perProvider = await getSlots(req.db, {
        providerIds:     view._provider_ids,
        appt_length:     view.appt_length,
        buffer_min:      view.buffer_min,
        from:            dateStr,
        to:              dateStr,
        granularity:     view.granularity_min,
        min_notice_min:  view.min_notice_min,
        restrict_windows: view._page_windows,
      });
      candidates = await anyAutoCandidates(req.db, view, dateStr, start, perProvider);
      if (!candidates.length) {
        return res.status(409).json({ status: 'error', code: 'slot_taken' });
      }
    }

    let booked = null;
    let providerId = null;
    const fieldReport = { caseId: null, fieldOutcomes: [] };
    for (const pid of candidates) {
      booked = await bookUnderLock(req.db, view, pid, dateStr, start, contactId, note, apptSource, intake, { matchedBy: ident.matchedBy, report: fieldReport, attribution });
      if (booked) { providerId = pid; break; }
    }
    if (!booked) {
      return res.status(409).json({ status: 'error', code: 'slot_taken' });
    }

    // ── 6b. Text-message consent, now that the appointment exists (leads
    //    L2b): the ledger's opt-in (the contact's own number, never an
    //    opted-out one) and whether the booker must be told texts are turned
    //    off. Its own transaction, after createAppt's commit; never throws.
    const consented = await bookingConsentService.afterBooking(req.db, {
      view, intake, apptId: booked.apptId, contactId,
      matchedBy: ident.matchedBy, phoneTyped: ident.phoneTyped || null,
    });

    // ── 6c. Answers saved to custom fields (leads L2c): ONE warning alert
    //    when an answer differs from the record or was held back. Staff only:
    //    nothing about it reaches the response.
    bookingFields.review(req.db, {
      view, apptId: booked.apptId, contactId, caseId: fieldReport.caseId, outcomes: fieldReport.fieldOutcomes,
    });

    // ── 7. Post-create side effects (fire-and-forget) ──
    fireSideEffects(req.db, view, {
      apptId: booked.apptId, contactId, providerId, start,
      textsOffLine: consented.textsOff ? consented.line : null,
    });

    // ── 8. Response: nothing but success + thank-you HTML + redirect +
    //    the calendar links of the slot (never the appointment's id or token)
    //    — and, ONLY here, after a booking that was really made, whether text
    //    messages to the booker's number are turned off. fakeSuccess never
    //    carries those two keys. ──
    return res.json({
      ...successBody(view, await bookedCalendar(req.db, view, start)),
      ...(consented.textsOff ? { texts_off: true, texts_off_line: consented.line } : {}),
    });
  } catch (err) {
    console.error('POST /api/book/:slug error:', err);
    return res.status(500).json({ status: 'error', message: 'Internal error' });
  }
});

// ─────────────────────────────────────────────────────────────
// POST /api/contacts/:id/booking-link  (internal — jwtOrApiKey)
// ─────────────────────────────────────────────────────────────

router.post('/api/contacts/:id/booking-link', jwtOrApiKey, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ status: 'error', message: 'Invalid contact ID' });
    }

    const [[row]] = await req.db.query(
      'SELECT contact_token FROM contacts WHERE contact_id = ? LIMIT 1',
      [id]
    );
    if (!row) return res.status(404).json({ status: 'error', message: 'Contact not found' });
    if (row.contact_token) return res.json({ success: true, token: row.contact_token });

    // Mint. Guarded UPDATE so two concurrent mints can't overwrite each
    // other; loser re-reads the winner's token.
    const token = generateToken();
    const [upd] = await req.db.query(
      'UPDATE contacts SET contact_token = ? WHERE contact_id = ? AND contact_token IS NULL',
      [token, id]
    );
    if (upd.affectedRows === 1) return res.json({ success: true, token });

    const [[again]] = await req.db.query(
      'SELECT contact_token FROM contacts WHERE contact_id = ? LIMIT 1',
      [id]
    );
    return res.json({ success: true, token: again.contact_token });
  } catch (err) {
    console.error('POST /api/contacts/:id/booking-link error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to mint booking link' });
  }
});

module.exports = router;
// Test-only surface (tests/optout.mysql.test.js): the post-create side effects
// (the confirmation's opted-out skip). Rides along on the router export.
module.exports._test = { fireSideEffects, successBody, servedHost, normalizeSrcTag, composeApptSource, signTs, bookUnderLock, bookingCase, wantsCase, bookedEvent, bookedCalendar, resolveBookingContact, loadView };
