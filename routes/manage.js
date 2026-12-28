// routes/manage.js
//
/**
 * Client Manage Page Backend — Scheduler Slice 9
 * routes/manage.js
 *
 * PUBLIC (no auth — token IS the auth):
 *   GET  /m/:token                    — serve public/manage.html
 *   GET  /api/m/:token                — appt summary (first name only, no PII)
 *   GET  /api/m/:token/slots?date=    — reschedule picker slots
 *   GET  /api/m/:token/calendar.ics   — "Add to calendar" (Scheduled only)
 *   POST /api/m/:token/cancel         — cancel (full apptService side effects)
 *   POST /api/m/:token/reschedule     — reschedule (Scheduled) or rebook
 *                                       (Canceled); same provider/type/length
 *
 * ── Authorization model ──────────────────────────────────────
 * Every request resolves :token → one appt row via appts.appt_manage_token
 * (char(32) UNIQUE, minted on every createAppt since slice 6a). Bad format
 * and unknown token return the SAME 404 — no oracle distinguishing "bad
 * token" from "no such appt". Legacy rows with NULL token are simply
 * unreachable. This is deliberately shaped as "resolve to an appt you may
 * touch" so the future portal can feed session→contact→appt into the same
 * handlers.
 *
 * ── View-independence for CONSTRAINTS; view linkage for BRANDING ──
 * Constraints come from the appt row (appt_with / appt_length / appt_type)
 * + app_settings — never from booking_views. Slice 9b adds
 * appts.appt_view_id (stored at booking time — no source_tag inference),
 * used here ONLY for branding: the originating view's logo / accent / link
 * win over the appointment's brand's and the firm-wide fe-* defaults, so each
 * part of the firm sees its own look. A deleted view degrades to the
 * brand's / firm's branding, never breaks.
 *
 * ── The appointment's brand (appts.brand_id, Brands BR2) ──
 * The two SMS templates, the fallback link, the logo, the site link and the
 * "call us" phone are the brand's where the brand has one, else the firm's
 * (loadManageSettingsFor); the texts go out from the brand's line. The
 * policy toggles, the cutoff and the horizon are firm-wide, never branded.
 * /api/manage-config has no appointment: it is the brand of the public HOST
 * the request came for (hosts.brand_id — a dead link on a brand's host shows
 * that brand), else the firm.
 * Reschedule/rebook keep provider, type, length identical; changing those
 * = call the office.
 *
 * ── Rebook-from-Canceled (unbounded) ─────────────────────────
 * A Canceled appt's page is NOT terminal: it offers "pick a new time".
 * POST /reschedule on a Canceled appt does a direct createAppt copy
 * (provider/type/length/platform/case/view carried over; hook event
 * 'rebooked' with rescheduled_from) — it must NOT call rescheduleAppt,
 * which would flip the Canceled row to 'Rescheduled' and falsify history.
 * The old row stays Canceled and gets a log entry pointing at the new
 * appt. Rescheduled / Attended / No Show remain terminal.
 *
 * ── Settings (seeded by the slice-9 migration, is_editable=1) ─
 *   manage_cutoff_min          240  — no self-service inside this window
 *   manage_horizon_days        30   — reschedule picker bound
 *   manage_reschedule_template ''   — optional SMS (resolver), '' = no SMS
 *   manage_cancel_template     ''   — optional SMS (resolver), '' = no SMS
 *   fe-firm_phone (optional, not seeded) — shown in "call us" copy when set
 *
 * ── Self-service policy toggles (2026-09 migration, bool, is_editable=1) ─
 *   manage_allow_cancel        '1' — client may cancel a Scheduled appt
 *   manage_allow_reschedule    '0' — client may move a Scheduled appt
 *   manage_allow_rebook        '0' — Canceled appt offers "pick a new time"
 *   Missing/blank/garbage rows fall back to the SAME values (see
 *   DEFAULT_ALLOW_*), so a deploy without the migration still fails closed
 *   on rescheduling. allow_rebook must track allow_reschedule — rebook-on
 *   with reschedule-off is cancel-then-rebook = a reschedule in two clicks.
 *   Flip to '1' in the app-settings UI once SS approves; no deploy needed.
 *
 * ── Anti-abuse ───────────────────────────────────────────────
 * Same in-memory fixed-window limiter pattern as routes/booking.js
 * (per-instance, Cloud Run best-effort). Reads 30/min/IP, mutations
 * 5/10min/IP. Mutation overflow returns a REAL 429 — booking's
 * "silent fake success" is wrong here: faking success on a cancel would
 * leave the client believing a still-live appt is gone. Token-gated
 * endpoints don't need the bot-ambiguity trick anyway.
 *
 * ── Concurrency ──────────────────────────────────────────────
 * Reschedule runs under the SAME per-provider named lock key as booking
 * (`book:<provider>`), on a dedicated connection (named locks are
 * session-scoped — see booking.js bookUnderLock). Inside the lock:
 * re-read appt status, re-derive the slot via getSlots (min_notice =
 * cutoff), only then rescheduleAppt. Slot gone → 409 slot_taken.
 * NOTE: the lock helper here mirrors booking.js's bookUnderLock rather
 * than sharing code — extracting both into lib/providerLock.js is a safe
 * follow-up but was not worth touching the live booking pipeline for.
 *
 * Auto-mounts via the routes/ scan in server.js. /m/:token and /api/m/…
 * are ≥2 path segments, so the single-segment GET /:page static catch-all
 * never intercepts them (same reasoning as /p/:slug, /book/:slug). The
 * tokenless GET /m IS single-segment, but /:page calls next() for it
 * (no public/m.html), so it still reaches this router → branded fallback.
 *
 * ── Landing host (2026-08-16 follow-up slice) ───────────────────────
 * These routes are allowlisted on the landing origin (routes/pageLanding.js)
 * and the app host 302s GET /m and /m/* there when landing_redirect='1'.
 * Nothing here is host-aware: public/manage.html builds every API URL
 * relative, so the shell always talks to the host that served it.
 *
 * The single-segment /m matters on the landing host in a way it does not
 * here: that host ALSO resolves root paths as page slugs, so /m could in
 * principle be shadowed by a staff-created page named "m". It is not — the
 * allowlist is checked before the root-slug branch, deliberately, because a
 * page rename silently breaking every manage link the firm has ever sent is
 * a far worse failure than a page being reachable only at /p/m. That ordering
 * is test-locked in tests/pageLanding.originsep.test.js; do not "tidy" it.
 *
 * ALL of /m, /m/*, /api/m/* carry X-Robots-Tag noindex on the landing host —
 * appt_manage_token is in the path, and a client's own page is not for a
 * search index. /api/manage-config
 * does not (public config of the firm or of the host's brand, no token in any variant).
 */

const express = require('express');
const path    = require('path');
const { DateTime } = require('luxon');

const router = express.Router();

const { getSlots }    = require('../services/availabilityService');
const apptService     = require('../services/apptService');
const phoneService    = require('../services/phoneService');
const { resolve: resolveTemplate } = require('../services/resolverService');
const { getSettings } = require('../services/settingsService');
const { firmTz }      = require('../lib/firmTime');
const { workingName } = require('../lib/staffName');
const { alert }       = require('../lib/alerting');
const dbLock          = require('../lib/dbLock');
const { makeLimiter, getClientIp } = require('../lib/rateLimiter');
const { PUBLIC_TOKEN_RE } = require('../lib/token');
const apptIcs         = require('../lib/apptIcs');
const shellMeta       = require('../lib/shellMeta');

// ─────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────

// appt_manage_token format gate. Shared class (lib/token): accepts legacy
// 32-hex and current 22-char base62 mints alike. public/manage.html keeps an
// inline copy (client-side, can't require) — keep in sync.
const TOKEN_RE = PUBLIC_TOKEN_RE;
const DATE_RE  = /^\d{4}-\d{2}-\d{2}$/;
const START_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

const LOCK_TIMEOUT_SECONDS = 10;   // matches booking.js / oauthService
const SLOT_GRANULARITY     = 15;   // locked: manage picker grid
const SLOT_BUFFER_MIN      = 0;    // locked: no buffer on manage reschedules

const DEFAULT_CUTOFF_MIN   = 240;
const DEFAULT_HORIZON_DAYS = 30;

// Self-service policy defaults — used when the app_settings row is missing,
// blank, or unparseable. Cancel is client-safe (it only frees the firm's
// calendar); reschedule and rebook hand the client write access to the
// provider's availability, so they stay OFF until the firm turns them on
// (app_settings: manage_allow_reschedule / manage_allow_rebook = '1').
//
// allow_rebook governs the Canceled→"pick a new time" path. It is a SEPARATE
// key from allow_reschedule but must be considered together: leaving rebook on
// while reschedule is off is not a restriction — a client simply cancels, then
// rebooks, and has rescheduled themselves in two clicks.
const DEFAULT_ALLOW_CANCEL     = true;
const DEFAULT_ALLOW_RESCHEDULE = false;
const DEFAULT_ALLOW_REBOOK     = false;

// ─────────────────────────────────────────────────────────────
// Helpers — rate limiting
// ─────────────────────────────────────────────────────────────
//
// makeLimiter + getClientIp come from lib/rateLimiter (the local makeLimiter
// they replace was byte-identical). Keying is the LAST X-Forwarded-For
// element — NOT the old cf-connecting-ip||req.ip: app.4lsg.com is direct
// Cloud Run, so cf-connecting-ip was client-suppliable and handed every
// request a fresh bucket. Windows/maxes unchanged.

const readLimited = makeLimiter(60 * 1000, 30);      // GET summary + slots
const postLimited = makeLimiter(10 * 60 * 1000, 5);  // cancel / reschedule

// ─────────────────────────────────────────────────────────────
// Helpers — settings, appt loading, modifiability
// ─────────────────────────────────────────────────────────────

/** Manage settings with hard defaults; bad values fall back. */
async function loadManageSettings(db) {
  const s = await getSettings(db, [
    'manage_cutoff_min',
    'manage_horizon_days',
    'manage_reschedule_template',
    'manage_cancel_template',
    'manage_fallback_url',
    'manage_allow_cancel',
    'manage_allow_reschedule',
    'manage_allow_rebook',
    'fe-firm_logo_url',
    'fe-firm_site_url',
    'fe-firm_phone',
  ]);
  const num = (v, d) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : d;
  };
  // '1'/'true'/'yes'/'on' = allowed; '0'/'false'/'no'/'off' = blocked;
  // missing/blank/garbage = the hard default below. Defaults deliberately
  // mirror the intended policy (cancel yes, reschedule/rebook no) so a
  // code-deployed-before-migration window still fails CLOSED on rescheduling.
  const bool = (v, d) => {
    const t = String(v == null ? '' : v).trim().toLowerCase();
    if (t === '1' || t === 'true' || t === 'yes' || t === 'on')  return true;
    if (t === '0' || t === 'false' || t === 'no' || t === 'off') return false;
    return d;
  };
  return {
    cutoff_min:          num(s.manage_cutoff_min, DEFAULT_CUTOFF_MIN),
    horizon_days:        num(s.manage_horizon_days, DEFAULT_HORIZON_DAYS),
    allow_cancel:        bool(s.manage_allow_cancel, DEFAULT_ALLOW_CANCEL),
    allow_reschedule:    bool(s.manage_allow_reschedule, DEFAULT_ALLOW_RESCHEDULE),
    allow_rebook:        bool(s.manage_allow_rebook, DEFAULT_ALLOW_REBOOK),
    reschedule_template: (s.manage_reschedule_template || '').trim(),
    cancel_template:     (s.manage_cancel_template || '').trim(),
    fallback_url_raw:    (s.manage_fallback_url || '').trim() || null,  // slice 10: JSON {url, button_text}
    firm_logo_url:       s['fe-firm_logo_url'] || null,
    firm_site_url:       s['fe-firm_site_url'] || null,
    // fe-firm_phone is stored digits-canonical (e.g. 2484179800); format
    // here so manage/book pages render "(248) 417-9800" in "call us" copy.
    firm_phone:          formatDisplayPhone(s['fe-firm_phone']),   // optional — null when unset
    // The tab icon (BR10). The firm has no setting for it: the pages carry the
    // firm's icons themselves, and null leaves them. Only a brand sets it.
    favicon_url:         null,
    // The accent colour (BR15): the firm has none of its own here — a view's, else
    // the appointment's brand's, else the page's default.
    accent_color:        null,
  };
}

/**
 * Manage settings for ONE appointment: the firm's (above), with the
 * appointment's brand laid over the brandable ones — the two texts, the
 * fallback link, logo, site, phone and tab icon. A brand's blank inherits the firm's.
 * The allow flags, the cutoff and the horizon are firm-wide and never branded.
 * No brand (or a brand_id naming no row) → loadManageSettings' result as is.
 * A retired brand still applies: the appointment carries it.
 */
/** A brand's colour as brandService stores it (cleanField): the only shape a page is handed. */
const HEX_COLOUR = /^#[0-9a-f]{6}$/i;

async function loadManageSettingsFor(db, appt) {
  const cfg = await loadManageSettings(db);
  if (!appt || appt.brand_id == null) return cfg;
  const brand = await require('../services/brandService').getCached(db, appt.brand_id);
  if (!brand) return cfg;
  const str = (v) => (v == null ? '' : String(v).trim());
  return {
    ...cfg,
    reschedule_template: str(brand.manage_reschedule_template) || cfg.reschedule_template,
    cancel_template:     str(brand.manage_cancel_template) || cfg.cancel_template,
    // The brand's link is stored as the object; resolveFallback reads the JSON text.
    fallback_url_raw:    brand.manage_fallback_url ? JSON.stringify(brand.manage_fallback_url) : cfg.fallback_url_raw,
    firm_logo_url:       brand.logo_url || cfg.firm_logo_url,
    firm_site_url:       brand.site_url || cfg.firm_site_url,
    firm_phone:          formatDisplayPhone(brand.phone) || cfg.firm_phone,
    favicon_url:         brand.favicon_url || cfg.favicon_url,
    accent_color:        HEX_COLOUR.test(String(brand.accent_color || '')) ? brand.accent_color : cfg.accent_color,
  };
}

/** 10-digit → "(xxx) xxx-xxxx"; anything else passes through; blank → null. */
function formatDisplayPhone(p) {
  if (!p || !String(p).trim()) return null;
  const digits = String(p).replace(/\D/g, '');
  return digits.length === 10
    ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`
    : String(p);
}

/**
 * Slice 10 — booking-CTA fallback for any state with NO in-page action
 * (invalid/unknown token, or a terminal/non-rebookable appt). Resolution
 * chain: manage_fallback_url → fe-firm_site_url → none ("call us").
 *
 * manage_fallback_url has ONE canonical shape — a JSON object
 *   { "url": "https://…", "button_text": "Book now!" }   (button_text optional)
 * There is NO bare-URL form. A missing/blank setting, invalid JSON, or a url
 * that isn't http(s) is treated as unset and falls through to the firm site,
 * then to the call-us copy. The page never customizes the *message* — it keeps
 * its own per-state copy (invalid-link line / status-specific terminal line);
 * the setting controls only the button label + destination.
 *
 * PRECEDENCE (load-bearing): consulted ONLY when a token resolves to nothing
 * actionable. A valid token resolving to a Canceled+rebookable appt ALWAYS
 * shows its own rebook picker — the scoped page wins; the fallback never
 * overrides it. See renderActionState() in manage.html.
 */
function resolveFallback(cfg) {
  if (cfg.fallback_url_raw) {
    try {
      const o = JSON.parse(cfg.fallback_url_raw);
      const url = o && typeof o.url === 'string' ? o.url.trim() : '';
      if (/^https?:\/\//i.test(url)) {
        const bt = (o && typeof o.button_text === 'string' && o.button_text.trim())
          ? o.button_text.trim()
          : 'Book a new time \u2192';
        return { kind: 'book', url, button_text: bt };
      }
      console.warn('[manage] manage_fallback_url has no valid http(s) "url" — ignoring');
    } catch (e) {
      console.warn('[manage] manage_fallback_url is not valid JSON — ignoring:', e.message);
    }
  }
  if (cfg.firm_site_url) {
    return { kind: 'site', url: cfg.firm_site_url, button_text: 'Visit our website \u2192' };
  }
  return { kind: 'none', url: null, button_text: null };
}

/**
 * Slice 10 — the token-contact's OTHER upcoming Scheduled appts.
 *
 * Portal-stable projection — expose ONLY type / start / provider_name /
 * manage_token. NEVER an id or any contact PII: it is the SAME contact, so
 * there is nothing new to echo. A row whose appt_manage_token is NULL
 * (legacy / Pabbly — 2141 of 2146 rows today) is returned with
 * manage_token:null and MUST render as plain text; the page must never
 * borrow the current page's token for it.
 *
 * "now" is computed firm-local (Luxon, firmTz()) and compared against
 * appt_date, which is a firm-local naive datetime — so the `>` is correct
 * regardless of the MySQL session timezone (same reasoning the rest of the
 * scheduler uses for appt_date). Ascending, capped at 10.
 *
 * This is the read the future client portal will reuse for its appt list
 * (session→contact→appt feeds the same projection) — keep it minimal.
 */
async function loadOtherUpcoming(db, appt) {
  const clientId = appt.appt_client_id;
  if (!clientId) return [];
  const nowLocal = DateTime.now().setZone(firmTz()).toFormat('yyyy-MM-dd HH:mm:ss');
  const [rows] = await db.query(
    `SELECT a.appt_type AS type,
            DATE_FORMAT(a.appt_date, '%Y-%m-%d %H:%i') AS start,
            a.appt_manage_token AS manage_token,
            u.user_fname, u.user_lname, u.user_name
       FROM appts a
       LEFT JOIN users u ON u.user = a.appt_with
      WHERE a.appt_client_id = ?
        AND a.appt_status    = 'Scheduled'
        AND a.appt_date      > ?
        AND a.appt_id       <> ?
      ORDER BY a.appt_date ASC
      LIMIT 10`,
    [clientId, nowLocal, appt.appt_id]
  );
  return rows.map(r => ({
    type:          r.type || null,
    start:         r.start,                              // 'YYYY-MM-DD HH:mm' firm-local
    provider_name: workingName(r),                         // lib/staffName: never user_real_name
    manage_token:  r.manage_token || null,               // null → page renders text, no link
  }));
}

/**
 * Resolve token → appt row (+ contact first name + provider name).
 * Uniform null on bad-format AND unknown token — callers 404 both.
 * appt_date is fetched as a DATE_FORMAT string so the mysql2
 * timezone:"Z" fake-UTC Date wrapping never enters the picture
 * (same convention as availabilityService).
 */
async function loadApptByToken(db, token) {
  if (!TOKEN_RE.test(String(token || ''))) return null;
  const [[row]] = await db.query(
    `SELECT a.appt_id, a.appt_client_id, a.appt_case_id, a.appt_status,
            a.appt_type, a.appt_platform, a.appt_length, a.appt_with,
            a.appt_view_id, a.appt_source, a.brand_id,
            DATE_FORMAT(a.appt_date, '%Y-%m-%d %H:%i') AS appt_start,
            c.contact_fname,
            u.user_fname, u.user_lname, u.user_name,
            bv.logo_url      AS view_logo_url,
            bv.logo_link_url AS view_logo_link_url,
            bv.accent_color  AS view_accent_color
       FROM appts a
       LEFT JOIN contacts      c  ON c.contact_id = a.appt_client_id
       LEFT JOIN users         u  ON u.user = a.appt_with
       LEFT JOIN booking_views bv ON bv.id = a.appt_view_id
      WHERE a.appt_manage_token = ?
      LIMIT 1`,
    [token]
  );
  return row || null;
}

/** Firm-local "today" at start of day. */
function firmToday() {
  return DateTime.now().setZone(firmTz()).startOf('day');
}

/** Is 'YYYY-MM-DD' within [today, today + horizonDays] firm-local? */
function dateWithinHorizon(dateStr, horizonDays) {
  const d = DateTime.fromISO(dateStr, { zone: firmTz() }).startOf('day');
  if (!d.isValid) return false;
  const today = firmToday();
  return d >= today && d <= today.plus({ days: Math.max(0, horizonDays) });
}

/**
 * Window check shared by cancel and reschedule:
 * Scheduled AND start > now + cutoff AND sane appt_length.
 * (A NULL/invalid appt_length can't be re-verified through getSlots, so
 * such rows — legacy-shaped — are view-only; staff handle changes.)
 *
 * Policy split (2026-09): the window is necessary but no longer sufficient.
 * Each action is additionally gated by its manage_allow_* setting:
 *   can_cancel     = window AND cfg.allow_cancel
 *   can_reschedule = window AND cfg.allow_reschedule
 * computeCanModify (the pre-split name) survives as the OR of the two so the
 * summary payload keeps its old field for any cached manage.html.
 */
function computeWindowOk(appt, cutoffMin) {
  if (appt.appt_status !== 'Scheduled') return false;
  const len = Number(appt.appt_length);
  if (!Number.isInteger(len) || len < 1) return false;
  const startDt = DateTime.fromFormat(appt.appt_start, 'yyyy-MM-dd HH:mm', { zone: firmTz() });
  if (!startDt.isValid) return false;
  const earliest = DateTime.now().setZone(firmTz()).plus({ minutes: cutoffMin });
  return startDt > earliest;
}

function computeCanCancel(appt, cfg) {
  return cfg.allow_cancel && computeWindowOk(appt, cfg.cutoff_min);
}

function computeCanReschedule(appt, cfg) {
  return cfg.allow_reschedule && computeWindowOk(appt, cfg.cutoff_min);
}

/**
 * can_rebook = Canceled AND sane appt_length (same getSlots requirement)
 * AND cfg.allow_rebook. The time-unbounded part is unchanged — an old
 * canceled appt's link booking a fresh slot is lead reactivation; the log
 * records the client-initiated provenance. But the whole path now sits
 * behind manage_allow_rebook, which must track manage_allow_reschedule:
 * rebook-with-reschedule-off would let a client reschedule via
 * cancel-then-rebook in two clicks.
 */
function computeCanRebook(appt, cfg) {
  if (!cfg.allow_rebook) return false;
  if (appt.appt_status !== 'Canceled') return false;
  const len = Number(appt.appt_length);
  return Number.isInteger(len) && len >= 1;
}

const NOT_FOUND = { status: 'error', code: 'not_found' };

// ─────────────────────────────────────────────────────────────
// Optional template SMS (fire-and-forget, resolver placeholders)
// ─────────────────────────────────────────────────────────────

/**
 * Resolve `template` against {contacts, appts} refs and SMS the contact from
 * the appointment's brand's line, else sms_default_from (brandService.
 * sendersFor). `brandId` is the appointment's stamped brand (null = the firm);
 * the template sees the same brand. Empty template / missing phone / missing
 * sender → no-op. Never affects the response; failures alert.
 */
function fireManageSms(db, template, { contactId, apptId, kind, brandId = null }) {
  if (!template) return;
  (async () => {
    const r = await resolveTemplate({
      db,
      text:   template,
      refs:   { contacts: { contact_id: contactId }, appts: { appt_id: apptId }, brand_id: brandId ?? null },
      strict: false,
    });
    const message = (r.text || '').trim();
    if (!message) return;
    if (r.unresolved?.length) {
      console.warn(`[manage] ${kind} template left unresolved placeholders:`, r.unresolved);
    }
    const senders = await require('../services/brandService').sendersFor(db, { brandId, email: false });
    const [[contact]] = await db.query(
      'SELECT contact_phone FROM contacts WHERE contact_id = ?',
      [contactId]
    );
    if (contact?.contact_phone && senders.sms_from) {
      // An automated text never goes to an opted-out number (ruling
      // 2026-10-27) — logged, not alerted: expected behaviour.
      const optedOut = await require('../services/optoutService').findOptedOut(db, 'sms', contact.contact_phone);
      if (optedOut.length) {
        console.log(`[manage] ${kind} SMS skipped — contact ${contactId}'s number opted out (appt ${apptId})`);
        return;
      }
      await phoneService.sendSms(db, senders.sms_from, contact.contact_phone, message, { sentBy: 0, purpose: 'reply' });
    }
  })().catch(err => alert(db, {
    source: 'app', kind: `manage_${kind}_sms_failed`, severity: 'error',
    group_key: `manage_sms:${kind}`,
    title: `Manage-page ${kind} SMS failed`,
    message: `appt=${apptId} contact=${contactId}: ${err.message}`,
  }));
}

// ─────────────────────────────────────────────────────────────
// GET /m/:token  AND  GET /m  — page shell
// ─────────────────────────────────────────────────────────────

function serveManageShell(req, res) {
  // Serve the shell even for garbage tokens — the page itself renders the
  // friendly invalid-link state after its API fetch 404s. (Cheaper than a
  // DB hit per page load, and the API is the uniform oracle anyway.)
  //
  // Slice 10: also served for the TOKENLESS /m and /m/ forms — a truncated
  // link, or an empty-token template URL like https://app.4lsg.com/m/
  // produced by {{appts.appt_manage_token|default:}} on a NULL-token appt.
  // Without this they'd hit a bare 404; instead the page boots, finds no
  // (or a bad) token, and shows the branded invalid-link fallback.
  // Reachability: /m is single-segment, but server.js's /:page catch-all
  // calls next() because public/m.html doesn't exist, so this route (mounted
  // in the routes/ scan) is reached. /m/<token> is ≥2 segments and never
  // touches the catch-all (same reasoning as /p/:slug, /book/:slug).
  //
  // An appointment of a BRAND — or any link opened on a brand's address —
  // gets the brand's name in the title and its tab icon written into the
  // static head (lib/shellMeta.js), so a texted manage link previews as the
  // brand's before any script runs. That is one indexed read of brand_id by
  // the token; nothing of the appointment and nothing of the token is
  // written into the page. The firm's page stays the file, byte for byte.
  const file = path.join(__dirname, '..', 'public', 'manage.html');
  const sendFile = () => res.sendFile(file, err => {
    if (err) res.status(404).type('text').send('Not found');
  });
  return shellMeta.manage(req, req.db, req.params.token).then((html) => {   // never rejects; null = the file
    if (html == null) return sendFile();
    return res.status(200).set('Cache-Control', 'no-cache').type('html').send(html);
  });
}

router.get('/m/:token', serveManageShell);
router.get('/m', serveManageShell);   // tokenless / empty-token → branded fallback

// ─────────────────────────────────────────────────────────────
// GET /api/manage-config — public, token-less (slice 10)
//
// The invalid-token page has NO appt to read (its /api/m/:token GET 404s),
// so it fetches the resolved booking-CTA fallback here instead of dead-ending.
// Returns ONLY public config (a booking/site URL + the office phone — both
// already public on the website); no per-appt or contact data, so no token
// and no rate limit. WHOSE config is decided by the host the request came for
// (lib/frontDoor.hostOf — x-original-host only from the front door once the
// mode is accept): a public host that carries a brand (hosts.brand_id) gets
// that brand laid over the firm, exactly as an appointment of the brand does
// (loadManageSettingsFor — a retired brand still applies: the host row says
// whose host it is); the firm's hosts, the app host and an unknown host get
// the firm. The answer depends on the host, so it says no-store: a cache in
// front keyed on the origin's URL would hand one host's answer to another. Distinct 2-segment path → never shadows
// /api/m/:token or the single-segment static catch-all.
// ─────────────────────────────────────────────────────────────

// hostBrand: `{ brand_id }` of the host this request came for, or null — the
// firm's host, the app host, an unknown one, or a host list that cannot be
// read (lib/hostBrand.js; never throws).
const { hostBrand } = require('../lib/hostBrand');

router.get('/api/manage-config', async (req, res) => {
  try {
    const brand = hostBrand(req);
    let cfg;
    try {
      cfg = await loadManageSettingsFor(req.db, brand);
    } catch (err) {
      // A brand that cannot be read must not cost the dead-link page its
      // logo, button and phone: the firm's then, as before this route knew hosts.
      if (!brand) throw err;
      console.error('GET /api/manage-config: brand overlay failed, answering as the firm:', err && err.message);
      cfg = await loadManageSettings(req.db);
    }
    const fb  = resolveFallback(cfg);
    res.set('Cache-Control', 'no-store');
    res.json({
      fallback: {                 // { kind:'book'|'site'|'none', url, button_text }
        kind:        fb.kind,
        url:         fb.url,
        button_text: fb.button_text,
      },
      logo_url:      cfg.firm_logo_url,   // the host's brand's logo, else the firm's (no view to brand from on a bad token)
      logo_link_url: cfg.firm_site_url,
      firm_phone:    cfg.firm_phone,
      favicon_url:   cfg.favicon_url,     // null → the page's built-in icons
    });
  } catch (err) {
    console.error('GET /api/manage-config error:', err);
    res.status(500).json({ status: 'error', message: 'Internal error' });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /api/m/:token — appt summary
// ─────────────────────────────────────────────────────────────

router.get('/api/m/:token', async (req, res) => {
  try {
    if (readLimited(getClientIp(req))) {
      return res.status(429).json({ status: 'error', code: 'rate_limited' });
    }
    const appt = await loadApptByToken(req.db, req.params.token);
    if (!appt) return res.status(404).json(NOT_FOUND);

    const cfg = await loadManageSettingsFor(req.db, appt);

    // Canceled appts: surface the cancel date so the banner reads as a
    // past-tense statement about THIS appt — a client who already rebooked
    // must not misread it as their rebooking having failed. Source: the
    // latest 'Canceled' appt-log entry (appts has no status timestamp).
    // Indexed via idx_log_link_type_id; runs only on Canceled page loads.
    let canceledOn = null;
    if (appt.appt_status === 'Canceled') {
      try {
        const [[row]] = await req.db.query(
          `SELECT DATE_FORMAT(log_date, '%Y-%m-%d') AS d
             FROM log
            WHERE log_type = 'appt'
              AND ((log_link_type = 'case'    AND log_link_id = ?)
                OR (log_link_type = 'contact' AND log_link_id = ?))
              AND log_data LIKE ?
              AND log_data LIKE '%"Status":"Canceled"%'
            ORDER BY log_id DESC
            LIMIT 1`,
          [String(appt.appt_case_id || ''), String(appt.appt_client_id || ''),
           `%"Appt ID":"${appt.appt_id}"%`]
        );
        canceledOn = row?.d || null;
      } catch (e) {
        console.warn('[manage] canceled_on lookup failed:', e.message); // copy degrades, page works
      }
    }

    // Slice 10: same-contact other upcoming appts (portal-stable projection)
    // + resolved booking-CTA fallback (used by terminal/non-rebookable
    // states; never overrides a rebookable Canceled appt — see precedence
    // note on resolveFallback()).
    const others = await loadOtherUpcoming(req.db, appt);
    const fb     = resolveFallback(cfg);

    // "Add to calendar" — a Scheduled appointment only. A link that cannot be
    // made (a legacy row with no length) is left off; the page works without.
    let calendar = null;
    if (appt.appt_status === 'Scheduled') {
      try {
        const google = apptIcs.googleUrl(await calendarEvent(req.db, appt, req.params.token));
        if (google) calendar = { ics_url: `/api/m/${req.params.token}/calendar.ics`, google_url: google };
      } catch (e) {
        console.warn('[manage] calendar links not made:', e.message);
      }
    }

    // First name ONLY — no last name, phone, email, or ids anywhere here.
    res.json({
      status: appt.appt_status,
      appt: {
        type:          appt.appt_type,
        platform:      appt.appt_platform,
        start:         appt.appt_start,            // 'YYYY-MM-DD HH:mm' firm-local
        length:        Number(appt.appt_length) || null,
        provider_name: workingName(appt),   // lib/staffName: never user_real_name
        contact_first: appt.contact_fname || null,
      },
      // Per-action flags (2026-09 policy split). can_modify is kept as the
      // OR for any browser-cached pre-split manage.html; such a page shows
      // both buttons, but the disallowed action's endpoints 409 server-side.
      can_cancel:     computeCanCancel(appt, cfg),
      can_reschedule: computeCanReschedule(appt, cfg),
      can_modify:     computeCanCancel(appt, cfg) || computeCanReschedule(appt, cfg),
      can_rebook:     computeCanRebook(appt, cfg),
      canceled_on:  canceledOn,                    // 'YYYY-MM-DD' | null (Canceled only)
      cutoff_min:   cfg.cutoff_min,
      horizon_days: cfg.horizon_days,
      others,                                      // [] or [{type,start,provider_name,manage_token}]
      calendar,                                    // { ics_url, google_url } | null (Scheduled only)
      // Booking-CTA fallback for no-action states (page decides when to use).
      fallback: {                                  // { kind, url, button_text }
        kind:        fb.kind,
        url:         fb.url,
        button_text: fb.button_text,
      },
      // Branding: originating view (appt_view_id) wins, then the
      // appointment's brand, then the firm-wide fe-* settings (cfg holds
      // brand-else-firm — loadManageSettingsFor).
      logo_url:      appt.view_logo_url      || cfg.firm_logo_url,
      logo_link_url: appt.view_logo_link_url || cfg.firm_site_url,
      accent_color:  appt.view_accent_color  || cfg.accent_color || null,   // the view's, else the appointment's brand's; null → page default
      firm_phone:    cfg.firm_phone,               // null → page omits the number
      favicon_url:   cfg.favicon_url,              // the appointment's brand's; null → built-in icons
      // The firm's zone: the page's "today" and its "Eastern" / "Times shown
      // in …" words come from it. A firm with none set: firmTz() throws → 500.
      firm_tz:       firmTz(),
    });
  } catch (err) {
    console.error('GET /api/m/:token error:', err);
    res.status(500).json({ status: 'error', message: 'Internal error' });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /api/m/:token/calendar.ics — "Add to calendar"
// ─────────────────────────────────────────────────────────────
//
// The file for ONE Scheduled appointment, made from its row: appt_start is
// firm-local naive and is turned into UTC instants with firmTz() (lib/apptIcs).
// Authorised by the manage token alone, as every route here is. It says what
// the page already shows this client — the type, the time, who it is with,
// how — plus the manage link the client is holding; no name, phone, email or
// id. Any status but Scheduled is the same 404 as an unknown token: a
// canceled or moved appointment is not put into a calendar.

/**
 * What the calendar event says for `appt` (a loadApptByToken row).
 * → the arguments of lib/apptIcs build() / googleUrl(). The UID is the
 * booking page's for the same appointment (view + start) so the two files
 * make one event; an appointment with no view is keyed on a hash of its token.
 */
async function calendarEvent(db, appt, token) {
  const name = await shellMeta.nameFor(db, appt.brand_id);   // the appointment's brand, else the firm
  const type = String(appt.appt_type || '').trim() || 'Appointment';
  const provider = workingName(appt);   // lib/staffName: never user_real_name
  return {
    uid: apptIcs.uidFor(appt.appt_view_id != null
      ? `view:${appt.appt_view_id}|${appt.appt_start}`
      : `token:${token}`),
    start:     appt.appt_start,
    lengthMin: Number(appt.appt_length),
    zone:      firmTz(),
    summary:   name ? `${type} \u2014 ${name}` : type,
    description: provider ? `With ${provider}` : '',
    location:  apptIcs.platformLabel(appt.appt_platform),
  };
}

router.get('/api/m/:token/calendar.ics', async (req, res) => {
  try {
    if (readLimited(getClientIp(req))) {
      return res.status(429).json({ status: 'error', code: 'rate_limited' });
    }
    // TEXT of the token's shape before it is a SQL parameter.
    const token = req.params.token;
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) return res.status(404).json(NOT_FOUND);
    const appt = await loadApptByToken(req.db, token);
    if (!appt || appt.appt_status !== 'Scheduled') return res.status(404).json(NOT_FOUND);

    const ev = await calendarEvent(req.db, appt, token);
    // The link the client is holding, on the host this request was served on
    // when that is one of the app's own (lib/shellMeta servedOrigin) — in the
    // FILE only, which stays with its owner; never in the Google link below.
    const origin = shellMeta.servedOrigin(req);
    if (origin) {
      ev.url = `${origin}/m/${token}`;
      ev.description = (ev.description ? ev.description + '\n' : '') + `Need to change or cancel? ${ev.url}`;
    }
    const text = apptIcs.build(ev);
    if (!text) return res.status(404).json(NOT_FOUND);
    return apptIcs.send(res, text);
  } catch (err) {
    console.error('GET /api/m/:token/calendar.ics error:', err);
    res.status(500).json({ status: 'error', message: 'Internal error' });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /api/m/:token/slots?date=YYYY-MM-DD
// ─────────────────────────────────────────────────────────────

router.get('/api/m/:token/slots', async (req, res) => {
  try {
    if (readLimited(getClientIp(req))) {
      return res.status(429).json({ status: 'error', code: 'rate_limited' });
    }
    const appt = await loadApptByToken(req.db, req.params.token);
    if (!appt) return res.status(404).json(NOT_FOUND);

    const cfg = await loadManageSettings(req.db);
    if (!computeCanReschedule(appt, cfg) && !computeCanRebook(appt, cfg)) {
      return res.status(409).json({ status: 'error', code: 'not_modifiable' });
    }

    const dateStr = String(req.query.date || '');
    if (!DATE_RE.test(dateStr)) {
      return res.status(400).json({ status: 'error', code: 'invalid_date' });
    }
    if (!dateWithinHorizon(dateStr, cfg.horizon_days)) {
      return res.json({ success: true, slots: [] }); // valid date, out of window
    }

    // Constraints from the appt row — view-independent (locked).
    // min_notice = cutoff: nothing bookable inside the no-self-service window.
    // The appt's own current interval is busy (appts subtraction), so "its
    // own slot" generally won't appear — harmless either way.
    const perProvider = await getSlots(req.db, {
      providerIds:    [Number(appt.appt_with)],
      appt_length:    Number(appt.appt_length),
      buffer_min:     SLOT_BUFFER_MIN,
      from:           dateStr,
      to:             dateStr,
      granularity:    SLOT_GRANULARITY,
      min_notice_min: cfg.cutoff_min,
    });
    res.json({ success: true, slots: perProvider[Number(appt.appt_with)] || [] });
  } catch (err) {
    console.error('GET /api/m/:token/slots error:', err);
    res.status(500).json({ status: 'error', message: 'Internal error' });
  }
});

// ─────────────────────────────────────────────────────────────
// POST /api/m/:token/cancel
// ─────────────────────────────────────────────────────────────

router.post('/api/m/:token/cancel', async (req, res) => {
  try {
    if (postLimited(getClientIp(req))) {
      return res.status(429).json({ status: 'error', code: 'rate_limited' });
    }
    const appt = await loadApptByToken(req.db, req.params.token);
    if (!appt) return res.status(404).json(NOT_FOUND);

    const cfg = await loadManageSettingsFor(req.db, appt);
    if (!computeCanCancel(appt, cfg)) {
      return res.status(409).json({ status: 'error', code: 'not_modifiable' });
    }

    try {
      await apptService.cancelAppt(req.db, {
        appt_id:      appt.appt_id,
        note:         '[Canceled by client via manage link]',
        cancel_gcal:  true,
        actingUserId: 0,
        source:       'client',
      });
    } catch (err) {
      // Two-tab race: the guard above read 'Scheduled' but another request
      // canceled first. The client's goal is achieved — report success.
      if (/already Canceled/i.test(err.message || '')) {
        return res.json({ success: true });
      }
      throw err;
    }

    fireManageSms(req.db, cfg.cancel_template, {
      contactId: appt.appt_client_id,
      apptId:    appt.appt_id,
      kind:      'cancel',
      brandId:   appt.brand_id ?? null,
    });

    res.json({ success: true });
  } catch (err) {
    console.error('POST /api/m/:token/cancel error:', err);
    res.status(500).json({ status: 'error', message: 'Internal error' });
  }
});

// ─────────────────────────────────────────────────────────────
// POST /api/m/:token/reschedule  { start: 'YYYY-MM-DD HH:mm' }
// ─────────────────────────────────────────────────────────────

router.post('/api/m/:token/reschedule', async (req, res) => {
  try {
    if (postLimited(getClientIp(req))) {
      return res.status(429).json({ status: 'error', code: 'rate_limited' });
    }
    const appt = await loadApptByToken(req.db, req.params.token);
    if (!appt) return res.status(404).json(NOT_FOUND);

    const cfg = await loadManageSettingsFor(req.db, appt);
    const mayReschedule = computeCanReschedule(appt, cfg);  // Scheduled path
    const mayRebook     = computeCanRebook(appt, cfg);      // Canceled path
    if (!mayReschedule && !mayRebook) {
      return res.status(409).json({ status: 'error', code: 'not_modifiable' });
    }

    // ── New start: parses, within horizon, ≥ now + cutoff ──
    const start = String((req.body || {}).start || '');
    if (!START_RE.test(start)) {
      return res.status(400).json({ status: 'error', code: 'invalid_start' });
    }
    const startDt = DateTime.fromFormat(start, 'yyyy-MM-dd HH:mm', { zone: firmTz() });
    if (!startDt.isValid) {
      return res.status(400).json({ status: 'error', code: 'invalid_start' });
    }
    const dateStr = start.slice(0, 10);
    if (!dateWithinHorizon(dateStr, cfg.horizon_days)) {
      return res.status(400).json({ status: 'error', code: 'outside_horizon' });
    }
    const earliest = DateTime.now().setZone(firmTz()).plus({ minutes: cfg.cutoff_min });
    if (startDt < earliest) {
      return res.status(409).json({ status: 'error', code: 'slot_taken' });
    }

    // ── Same per-provider named lock as booking (`book:<provider>`),
    //    held on a DEDICATED connection (named locks are session-scoped;
    //    pool-level query() could acquire and "release" on different
    //    sessions and leak the lock — see booking.js bookUnderLock). ──
    //    Per database (lib/dbLock, Tenancy T5), exactly as booking.js
    //    takes it.
    const providerId = Number(appt.appt_with);
    const lockKey = `book:${providerId}`;
    const conn = await req.db.getConnection();
    let lock = null;
    let result = null;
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

      // Status re-read on the locked session decides the branch —
      // rescheduleAppt itself does NOT guard status, and calling it on a
      // Canceled row would flip it to 'Rescheduled' (falsified history).
      // Scheduled → reschedule; Canceled → rebook (direct createAppt copy);
      // anything else (raced into Rescheduled/Attended/No Show) → 409.
      const [[freshAppt]] = await conn.query(
        'SELECT appt_status FROM appts WHERE appt_id = ? LIMIT 1',
        [appt.appt_id]
      );
      const freshStatus = freshAppt && freshAppt.appt_status;
      if (!((freshStatus === 'Scheduled' && mayReschedule) ||
            (freshStatus === 'Canceled'  && mayRebook))) {
        return res.status(409).json({ status: 'error', code: 'not_modifiable' });
      }

      // Authoritative slot re-check on the locked session's view.
      const fresh = await getSlots(conn, {
        providerIds:    [providerId],
        appt_length:    Number(appt.appt_length),
        buffer_min:     SLOT_BUFFER_MIN,
        from:           dateStr,
        to:             dateStr,
        granularity:    SLOT_GRANULARITY,
        min_notice_min: cfg.cutoff_min,
      });
      if (!(fresh[providerId] || []).includes(start)) {
        return res.status(409).json({ status: 'error', code: 'slot_taken' });
      }

      // Same provider, type, length, platform on both branches. The named
      // lock (held on `conn`) serializes check+insert; createAppt's own
      // transaction runs on its own pool connection, same as booking.
      if (freshStatus === 'Scheduled') {
        // rescheduleAppt forwards appt_view_id + fires the view hook with
        // event 'rescheduled' (slice 9b — centralized in apptService).
        const r = await apptService.rescheduleAppt(req.db, {
          appt_id:      appt.appt_id,
          newDate:      `${start}:00`,
          note:         '[Rescheduled by client via manage link]',
          actingUserId: 0,
          source:       'client',
        });
        result = { new_appt_id: r.new_appt_id, mode: 'rescheduled' };
      } else {
        // Rebook: old row stays Canceled (its 'canceled' hook event already
        // fired). Direct createAppt copy; hook event 'rebooked' references
        // the canceled appt.
        const r = await apptService.createAppt(req.db, {
          contact_id:    appt.appt_client_id,
          case_id:       appt.appt_case_id || '',
          appt_length:   Number(appt.appt_length),
          appt_type:     appt.appt_type,
          appt_platform: appt.appt_platform,
          appt_date:     `${start}:00`,
          appt_with:     Number(appt.appt_with),
          note:          '[Rebooked by client via manage link]',
          appt_view_id:  appt.appt_view_id,
          // The booking channel moves with the booking, as rescheduleAppt
          // does for the Scheduled branch (Fred, 2026-11-25).
          appt_source:   appt.appt_source,
          // Brands BR1 — and so does the brand: the canceled row's stamp.
          brand_id:      appt.brand_id ?? null,
          hook_event:    'rebooked',
          hook_rescheduled_from: appt.appt_id,
          actingUserId:  0,
          source:        'client',
        });
        result = { new_appt_id: r.appt_id, mode: 'rebooked' };
        // Log on the old (still-Canceled) appt so staff see the link.
        apptService.insertApptLog(req.db, appt.appt_id, 0, {
          'New Appt': r.appt_id,
          Note: 'Rebooked by client via manage link',
        }).catch(e => console.error('[manage] rebook log failed:', e.message));
      }
    } finally {
      if (lock && lock.held.length) {
        try { await dbLock.release(conn, lock); }
        catch (e) {
          discard = true;
          console.error('[manage] RELEASE_LOCK failed — discarding the connection:', e.message);
        }
      }
      // As booking.js: a session that may still hold the lock is destroyed.
      if (discard) conn.destroy(); else conn.release();
    }

    // New appt's manage token (createAppt mints one on every insert).
    const [[newRow]] = await req.db.query(
      'SELECT appt_manage_token FROM appts WHERE appt_id = ? LIMIT 1',
      [result.new_appt_id]
    );

    // Optional reschedule SMS — resolved against the NEW appt (covers
    // rebooks too; one client-facing template for "you have a new time").
    fireManageSms(req.db, cfg.reschedule_template, {
      contactId: appt.appt_client_id,
      apptId:    result.new_appt_id,
      kind:      'reschedule',
      brandId:   appt.brand_id ?? null,   // the successor carries the same stamp
    });

    res.json({
      success:   true,
      mode:      result.mode,            // 'rescheduled' | 'rebooked'
      new_token: newRow?.appt_manage_token || null,
      start,
    });
  } catch (err) {
    console.error('POST /api/m/:token/reschedule error:', err);
    res.status(500).json({ status: 'error', message: 'Internal error' });
  }
});

module.exports = router;

// Test-only surface (tests/manageSelfService.policy.test.js). The module's
// export IS the router — server.js's routes/ scan mounts it unchanged;
// these ride along as properties.
module.exports._test = {
  loadManageSettings,
  loadManageSettingsFor,
  computeWindowOk,
  computeCanCancel,
  computeCanReschedule,
  computeCanRebook,
  DEFAULT_ALLOW_CANCEL,
  DEFAULT_ALLOW_RESCHEDULE,
  DEFAULT_ALLOW_REBOOK,
  fireManageSms,   // tests/optout.mysql.test.js — the opted-out number skip
  calendarEvent,
};