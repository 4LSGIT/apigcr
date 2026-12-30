// routes/api.firmData.js
//
/**
 * Firm Data API
 * routes/api.firmdata.js
 *
 * GET /api/firm-data   unified endpoint returning all firm-wide lookup data
 *
 * Returns:
 *   currentUser  — full row (stripped of sensitive fields) for the JWT user
 *   phoneLines   — active phone lines
 *   emailFrom    — email sender addresses; bulk_ok rows (a marketing
 *                  transport, YisraMail T1) are never included. A stored
 *                  signature that may not be shown (lib/signatureHtml.js) comes
 *                  as signature_html '' + signature_blocked: true
 *   users        — EVERY user, disabled ones included (pages resolve names on old
 *                  records through this list — never filter it). Each row
 *                  carries `active` (boolean): user_auth LIKE 'authorized%',
 *                  the login gate — the same predicate as
 *                  taskService.findAssignableStaff. Assignee PICKERS filter on
 *                  `u.user_type && u.active !== false` (tolerant of a cached
 *                  payload without the field); name lookups don't.
 *                  Each row also carries `ai` (an AI user, user_type 2) and
 *                  `as_staff` (that AI user is shown as staff), both booleans
 *                  (lib/userKind.js); a person's are both false. A picker of
 *                  staff also asks `!(u.ai && !u.as_staff)`, a picker of
 *                  people `!u.ai` (tests/userKindPickers.test.js).
 *   settings     — frontend settings map: every app_settings row keyed 'fe-*'
 *                  (prefix stripped, value JSON-parsed, raw-string fallback).
 *                  settings.trustees is OVERRIDDEN from contacts +
 *                  contact_roles via lib/trusteeRoster (slice 7) — the
 *                  fe-trustees setting is decommissioned; the key keeps its
 *                  name and entry shape so casedetails-bk's dropdown and
 *                  forms optionsFrom sources (firmData.settings.trustees)
 *                  need no change.
 *   denied       — launcher item keys denied to this user (access-control A5,
 *                  services/entitlementService.deniedFor): firm ∪ the user's
 *                  roles ∪ the user, undeniables stripped; [] when none. ONE
 *                  query. Visibility-only — ui-custom's launcher hides them.
 *   ui           — the launcher's config layers (ui-custom S3.1,
 *                  services/uiConfigService.readFor — the same read as
 *                  GET /api/ui-config): { firm: { <config_key>: config },
 *                  user: { … } }. user only for a staff JWT caller ({} for an
 *                  x-api-key one). Fail-SOFT to { firm: {}, user: {} }.
 *   publicUrl    — the client-facing origin (lib/firmConfig publicUrl():
 *                  https://<the primary public host>, else app_url). Panes that copy
 *                  a public link (/b/, /p/, /f/, /v/) build it on this, never
 *                  on their own location.origin — that is the staff host.
 *   firmEmail    — the firm's office email (setting firm_email) when it is a
 *                  plain address, else null.
 *   rebookUrl    — the url of the firm's "Manage fallback link" setting
 *                  (manage_fallback_url) when it is http(s), else null.
 *
 * This replaces the need for separate calls to:
 *   GET /api/phone-lines
 *   GET /api/email-from
 *   GET /api/users/me
 *   GET /api/users (filtered)
 * Those individual routes still work — switch consumers at your own pace.
 *
 */

const express     = require('express');
const { firmTz } = require('../lib/firmTime');
// Same reason as publicUrlOrNull below: the shell boots from this route. A tenant
// whose time zone is not set or not read yet (FIRM_TZ_UNSET / FIRM_TZ_NOT_LOADED,
// lib/firmTime.js) gets null here, not a 500 on every page; the server-side users
// of the zone still refuse. The implicit tenant always has one.
function firmTzOrNull() {
  try { return firmTz(); } catch (err) { if (err && (err.code === 'FIRM_TZ_UNSET' || err.code === 'FIRM_TZ_NOT_LOADED')) return null; throw err; }
}
// A plain mailbox address or null: the shell writes it into a mailto link.
function plainEmailOrNull(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  return /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/.test(s) ? s : null;
}
// The url of the manage_fallback_url setting ({"url": "...", "button_text": "..."},
// routes/manage.js resolveFallback) as the URL parser writes it, or null: not
// JSON, no url, not http(s), longer than 500.
function fallbackLinkOrNull(v) {
  let o = v;
  if (typeof o === 'string') { try { o = JSON.parse(o); } catch { return null; } }
  const raw = o && typeof o === 'object' && typeof o.url === 'string' ? o.url : ''   // the parser drops outer spaces;
  if (!raw || raw.length > 500) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  return (u.protocol === 'https:' || u.protocol === 'http:') && u.hostname ? u.href : null;
}
const router      = express.Router();
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const tenant = require('../lib/tenant');
const { loadTrusteeRoster } = require('../lib/trusteeRoster');
const { deniedFor } = require('../services/entitlementService');
const { readFor: uiConfigFor } = require('../services/uiConfigService');
const { publicUrl } = require('../lib/firmConfig');
const { guardSignatureRow } = require('../lib/signatureHtml');
// The shell boots from this route, the Settings page included — so a tenant
// with no public host and no app_url (publicUrl() throws TENANT_SETTING_MISSING,
// lib/tenantDefaults.js) gets null here, not a 500 that locks it out of the
// page where the address is set. Any other error is still the route's failure.
function publicUrlOrNull() {
  try { return publicUrl(); } catch (err) { if (err && err.code === 'TENANT_SETTING_MISSING') return null; throw err; }
}

// Fields to strip from the current user response
const { goesBy } = require('../lib/staffName');
const USER_STRIP = ['password', 'password_hash', 'reset_token', 'reset_expires', 'recovery_email', 'password_version'];

function stripUser(row) {
  if (!row) return row;
  const clean = { ...row };
  for (const f of USER_STRIP) delete clean[f];
  return clean;
}

router.get('/api/firm-data', jwtOrApiKey, async (req, res) => {
  try {
    const userId = req.auth.userId;

    const [
      [meRows],
      [lines],
      [emails],
      [users],
      [settingsRows],
      trustees,
      denied,
      ui
    ] = await Promise.all([
      req.db.query('SELECT * FROM users WHERE user = ?', [userId]),
      req.db.query(
        `SELECT id, phone_number, display_name, provider, mms_capable
         FROM phone_lines
         WHERE active = 1
         ORDER BY display_name DESC`
      ),
      req.db.query(
        // Ships the signature bodies (~2.3KB per configured sender, 4 rows
        // today) so compose surfaces can render an editable signature block
        // client-side. Client-side append is what makes the signature visible
        // before send and lands it in logs / stored campaign bodies.
        // bulk_ok rows (a marketing transport, YisraMail T1 §5.2) are never a
        // sender on any compose surface.
        `SELECT id, email, from_name, provider, signature_html, signature_text
         FROM email_credentials
         WHERE bulk_ok = 0
         ORDER BY id`
      ),
      req.db.query(
        `SELECT user, user_name, user_fname, user_lname, user_initials,
         user_type, does_appts, (user_auth LIKE 'authorized%') AS active,
         ai_as_staff
         FROM users
         ORDER BY user_name ASC`
      ),
      // Frontend-destined settings: any app_settings row whose key starts with
      // 'fe-'. New client settings need NO backend change — just add a row.
      // ('fe-%' uses a hyphen on purpose: in LIKE, '_' is a single-char
      //  wildcard, so 'fe_%' would also match 'feature…'. The hyphen has no
      //  wildcard meaning and matches the literal prefix.)
      req.db.query(
        "SELECT `key`, `value` FROM app_settings WHERE `key` LIKE 'fe-%' OR `key` IN ('firm_email', 'manage_fallback_url')"
      ),
      // Trustee roster (slice 7) — from contacts, in the legacy entry shape.
      // Fail-SOFT to []: this endpoint boots the entire staff shell, and a
      // degraded trustee dropdown beats a dead app.
      loadTrusteeRoster(req.db).catch(err => {
        console.error('GET /api/firm-data: trustee roster load failed:', err.message);
        return [];
      }),
      // Entitlement denies (A5). Fail-SOFT to [] for the same reason: a deny
      // only hides a launcher tile, and a dead shell is worse than a shown one.
      deniedFor(req.db, userId).catch(err => {
        console.error('GET /api/firm-data: entitlement denies load failed:', err.message);
        return [];
      }),
      // Launcher config layers (ui-custom S3.1). Fail-SOFT like denied: a
      // missing overlay shows the shipped launcher, a dead shell shows nothing.
      // The user layer needs a user: an x-api-key caller gets the firm layer only.
      uiConfigFor(req.db, req.auth.type === 'jwt' ? userId : null).catch(err => {
        console.error('GET /api/firm-data: ui config load failed:', err.message);
        return { firm: {}, user: {} };
      })
    ]);

    const currentUser = meRows[0] ? { ...stripUser(meRows[0]), goes_by: goesBy(meRows[0]) } : null;   // goes_by: the shell's greeting

    // Build the settings map: strip the 'fe-' prefix and JSON-parse each value
    // (so a row can ship an array/object/number/bool). If a value isn't valid
    // JSON it's passed through as the raw string, so plain scalars work without
    // needing to be quoted. Client reads these via window.firmData.settings.
    const settings = {};
    // Two firm settings the shell needs for text it writes to clients, sent
    // under their own names and never inside `settings`: the office email (a
    // new booking view's footer) and the link of "Manage fallback link" (the
    // Cancel dialog's "To book a new time"). Each is null unless it is plain.
    let firmEmail = null, rebookUrl = null;
    for (const row of settingsRows) {
      if (row.key === 'firm_email') { firmEmail = plainEmailOrNull(row.value); continue; }
      if (row.key === 'manage_fallback_url') { rebookUrl = fallbackLinkOrNull(row.value); continue; }
      const k = row.key.slice(3); // drop 'fe-'
      let v = row.value;
      if (typeof v === 'string') {
        try { v = JSON.parse(v); } catch { /* keep raw string */ }
      }
      settings[k] = v;
    }

    // Slice 7: the roster is served from contacts regardless of whether an
    // fe-trustees row still exists (it is deleted at decommission time).
    settings.trustees = trustees;

    res.json({
      status: 'success',
      currentUser,
      phoneLines: lines,
      emailFrom: emails.map((e) => guardSignatureRow(e)),
      // mysql2 hands the predicate back as 1 / 0; a picker's `active !== false`
      // must see a real boolean (0 !== false would let a disabled user through).
      // ai / as_staff (lib/userKind.js): booleans; the stored column is not sent.
      users: users.map(({ ai_as_staff, ...u }) => ({ ...u, active: !!u.active, ...require('../lib/userKind').flagsOf({ user_type: u.user_type, ai_as_staff }) })),
      settings,
      denied,
      ui,
      firmTimezone: firmTzOrNull(),
      publicUrl: publicUrlOrNull(),
      firmEmail,
      rebookUrl,
      // Is this tenant the platform tenant (lib/tenant.js isPlatform)? The
      // shell shows the operator's pages (the launcher's `platform` gate) only
      // where this is true. Visibility only: routes/admin.platform.js decides
      // for itself. Not a secret: the platform tenant's slug is `platform`.
      platform: tenant.isPlatform(req.tenant)
    });
  } catch (err) {
    console.error('GET /api/firm-data error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to load firm data' });
  }
});

module.exports = router;