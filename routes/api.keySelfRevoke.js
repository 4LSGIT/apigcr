// routes/api.keySelfRevoke.js
//
/**
 * A KEY REVOKES ITSELF (2026-12-01).
 *
 *   POST /api/keys/self/revoke        body { reason? }   (plain text, ≤ 200 chars)
 *     header  x-api-key: yck_…            an external machine key (api_keys), or
 *     header  X-Readonly-Api-Key: ycro_…  a session key (readonly_api_keys)
 *   → { status: 'success', revoked: true, kind: 'api_key' | 'session_key',
 *       id, label, notified }
 *     or, when the key was revoked a moment ago and this instance had not
 *     caught up: { status: 'success', revoked: true, already: true, … } — no
 *     second audit row, no second email.
 *
 * WHY IT EXISTS. Revoking a key is otherwise a superuser act (JWT + elevation,
 * routes/admin.apiKeys.js, routes/api.readonlyKeys.js). A holder who suspects a
 * leak, or a session that has finished the one job its key was minted for, had
 * no way to kill the key it holds. Possession of the key is the whole proof
 * this route asks for, and it is enough: revoking yourself only removes
 * authority. A leaked key gains nothing here — the worst a thief can do with
 * this route is what the owner wanted done.
 *
 * WHAT IT IS NOT. The ONLY self-management a key has. No self-renew, no
 * self-extend, no self-rescope: those stay behind the SU + elevation gates.
 * Revocation is terminal (there is no un-revoke); the row stays, so its log
 * and the audit trail stay readable and an SU can mint a replacement.
 *
 * SCOPES DO NOT APPLY. A scoped machine key (route:/ scopes) and a session
 * key with any scope list — or none of the surfaces at all — can still revoke
 * itself: a key asking about itself reaches no surface
 * (routes/api.keyRenewalRequests.js is the precedent). That is why this file
 * carries its own auth (selfKeyAuth) instead of mounting jwtOrApiKey, whose
 * route-scope check would 403 exactly the keys that most need this.
 *
 * NOT REVOCABLE HERE:
 *   - the INTERNAL key (yci_, current or previous slot): it is not a row, it
 *     is rotated (POST /api/api-keys/rotate-internal) → 409
 *   - an unknown, already-revoked or expired key → 401, as everywhere. An
 *     expired key is already dead; whether to renew it is the SU's call.
 *
 * A SESSION KEY'S CHILDREN die with it (lib/auth.readonly: a child of a
 * revoked parent is refused) — the same rule as an SU revoke.
 *
 * PROPAGATION — the same as an SU revoke. A session key is checked against
 * the DB on every request: dead at once, everywhere. A machine key is cached
 * per instance for up to 60 s (lib/apiKeys CACHING): dead at once on the
 * instance that took this call, within a minute on the others.
 *
 * AUDIT + NOTICE. One admin_audit_log row, status 'self_revoked', under the
 * key family's own tool tag ('api_keys' / 'readonlyKeys'), user_id NULL — a
 * key acted, not a person. And one email to the key's creator: an unexpected
 * self-revoke is itself a leak signal, and an expected one is a receipt. A
 * failed or impossible email (no creator on the row, no address on file, no
 * sender configured) never fails the revoke — `notified: false` says so.
 */

'use strict';

const express = require('express');
const { firmTz } = require('../lib/firmTime');
const router = express.Router();
const { DateTime } = require('luxon');
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const { readonlyApiKeyAuth } = require('../lib/auth.readonly');
const apiKeys = require('../lib/apiKeys');
const { auditAdminAction } = require('../lib/auth.superuser');
const { getSetting } = require('../services/settingsService');

const { logJwtApiAttempt } = jwtOrApiKey;
const REASON_MAX = 200;

const KINDS = Object.freeze({
  api_key: { table: 'api_keys', tool: 'api_keys', noun: 'API key' },
  session_key: { table: 'readonly_api_keys', tool: 'readonlyKeys', noun: 'Session key' },
});

const clientIp = (req) => req.headers['x-forwarded-for']?.split(',').shift()?.trim() || req.socket?.remoteAddress || null;
const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * Auth for this route only: exactly one key, and the key is the caller.
 *   X-Readonly-Api-Key → lib/auth.readonly's own check (its 401s, its reject
 *     audit rows), with NO requireKeyScope behind it — see SCOPES DO NOT APPLY.
 *   x-api-key → the api_keys lookup jwtOrApiKey uses, minus its route-scope
 *     check; the internal key is recognized first and refused.
 * Sets req.selfKey = { kind, id, label }.
 */
async function selfKeyAuth(req, res, next) {
  const session = req.headers['x-readonly-api-key'];
  const machine = req.headers['x-api-key'];
  if (session && machine) {
    return res.status(400).json({ error: 'Send one key — the key that is revoking itself' });
  }
  if (session) {
    return readonlyApiKeyAuth(req, res, () => {
      req.selfKey = { kind: 'session_key', id: req.auth.keyId, label: req.auth.label };
      next();
    });
  }
  if (!machine || typeof machine !== 'string') {
    logJwtApiAttempt(req, 'none', null, 'unauthorized');
    return res.status(401).json({ error: 'A key is required (x-api-key or X-Readonly-Api-Key) — the key that is revoking itself' });
  }
  try {
    const { cfg } = require('../lib/firmConfig');   // deferred, as in jwtOrApiKey
    const cur = cfg('internal_api_key');
    const prev = cfg('internal_api_key_prev');
    if ((cur && machine === cur) || (prev && machine === prev)) {
      logJwtApiAttempt(req, 'api_key', 'internal', 'unauthorized');
      return res.status(409).json({ error: 'The internal key is rotated, not revoked (POST /api/api-keys/rotate-internal, superuser)' });
    }
    const rec = await apiKeys.lookup(req.db, machine, req.tenant);
    if (!rec) {
      logJwtApiAttempt(req, 'api_key', null, 'unauthorized');
      return res.status(401).json({ error: 'Unauthorized' });
    }
    req.auth = { type: 'api_key', key_id: rec.id, key_label: rec.label, scopes: rec.scopes ?? null };
    req.selfKey = { kind: 'api_key', id: rec.id, label: rec.label };
    logJwtApiAttempt(req, 'api_key', rec.label, 'authorized');
    return next();
  } catch (err) {
    console.error('[key self-revoke] auth failed:', err.message);
    return res.status(500).json({ error: 'Auth lookup failed' });
  }
}
// lib/routeCatalog: a key-authed route (never proposable, never auto-run by Casey).
selfKeyAuth.authMeta = Object.freeze({ kind: 'key', allowExpired: false });

function buildEmail({ kind, key, reason, ip, userAgent, at }) {
  const K = KINDS[kind];
  // A firm whose time zone is not known (lib/firmTime.js; never the implicit
  // tenant): the creator is still told — a key that revoked itself is security
  // news — with the time given in UTC and SAID to be UTC.
  let when;
  try {
    when = DateTime.fromJSDate(at).setZone(firmTz()).toFormat("LLL d, yyyy h:mm a ZZZZ");
  } catch (err) {
    if (!(err && /^FIRM_TZ_/.test(String(err.code)))) throw err;
    when = `${DateTime.fromJSDate(at, { zone: 'utc' }).toFormat("LLL d, yyyy h:mm a")} UTC (this firm's time zone is not set)`;
  }
  const subject = `[YisraCase] ${K.noun} #${key.id} "${key.label}" revoked itself`;
  const rows = [
    ['Key', `#${key.id} "${key.label}" (${key.key_prefix}…)${key.parent_key_id ? ` — child of session key #${key.parent_key_id}` : ''}`],
    ['When', when],
    ['From IP', ip || 'unknown'],
    ['Client', String(userAgent || 'unknown').slice(0, 160)],
    ['Reason', reason || '(none given)'],
  ];
  const lead = `A key you created was revoked by a caller holding the key itself. It is dead now and cannot be un-revoked.`;
  const foot = [
    'If you or a session you run did this, there is nothing to do.',
    'If not, somebody else held this key. It can no longer be used — check its usage log (Admin → API keys / Session keys) for what it reached, and mint a replacement for whatever depended on it.',
  ];
  const text = [lead, '', ...rows.map(([l, v]) => `${(l + ':').padEnd(10)}${v}`), '', ...foot].join('\n');
  const td = 'padding:3px 14px 3px 0;color:#6b7280;white-space:nowrap;vertical-align:top';
  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;font-size:14px;line-height:1.45;color:#111827">
  <p style="margin:0 0 12px">${escHtml(lead)}</p>
  <table style="border-collapse:collapse;margin:0 0 14px">
${rows.map(([l, v]) => `    <tr><td style="${td}">${escHtml(l)}</td><td style="padding:3px 0">${escHtml(v)}</td></tr>`).join('\n')}
  </table>
${foot.map((f) => `  <p style="margin:0 0 8px;color:#374151">${escHtml(f)}</p>`).join('\n')}
</div>`;
  return { subject, text, html };
}

/** Email the key's creator. → true when sent. Never throws: the revoke already happened. */
async function notifyCreator(db, mail) {
  try {
    const to = String(mail.key.creator_email || '').trim();
    if (!to.includes('@')) return false;
    const { cfg } = require('../lib/firmConfig');
    const from = ((await getSetting(db, 'alert_from_email')) || '').trim() || cfg('email_automations') || '';
    if (!from) return false;
    const { subject, text, html } = buildEmail(mail);
    const emailService = require('../services/emailService');   // lazy (circular-dep convention)
    await emailService.sendEmail(db, { from, to, subject, text, html, sent_by: 0 });
    return true;
  } catch (err) {
    console.warn('[key self-revoke] creator notice failed:', err.message);
    return false;
  }
}

router.post('/api/keys/self/revoke', selfKeyAuth, async (req, res) => {
  const started = Date.now();
  const { kind, id, label } = req.selfKey;
  const K = KINDS[kind];
  const raw = (req.body || {}).reason;
  if (raw != null && typeof raw !== 'string') {
    return res.status(400).json({ status: 'error', message: 'reason must be text' });
  }
  const reason = raw == null ? null : (raw.replace(/\s+/g, ' ').trim().slice(0, REASON_MAX) || null);
  try {
    // Conditional, so a second call (a machine key another instance still has
    // cached as live for up to 60 s) is a no-op: no second audit row or email.
    const [r] = await req.db.query(
      `UPDATE ${K.table} SET revoked_at = NOW() WHERE id = ? AND revoked_at IS NULL`, [id]);
    if (kind === 'api_key') apiKeys.invalidateCache();
    if (!r.affectedRows) {
      return res.json({ status: 'success', revoked: true, already: true, kind, id, label, notified: false });
    }
    const [[key]] = await req.db.query(
      `SELECT k.id, k.label, k.key_prefix, k.created_by, ${kind === 'session_key' ? 'k.parent_key_id' : 'NULL AS parent_key_id'},
              u.username AS creator_username, u.email AS creator_email
         FROM ${K.table} k
         LEFT JOIN users u ON u.user = k.created_by
        WHERE k.id = ?`, [id]);
    const ip = clientIp(req);
    const userAgent = req.headers['user-agent'] || 'unknown';
    const notified = await notifyCreator(req.db, { kind, key, reason, ip, userAgent, at: new Date() });
    await auditAdminAction(req.db, {
      tool: K.tool, userId: null, username: null,
      route: req.originalUrl, method: req.method, status: 'self_revoked',
      durationMs: Date.now() - started, ip, userAgent,
      details: { key_id: id, label, parent_key_id: key.parent_key_id ?? null, created_by: key.created_by ?? null, reason, notified },
    });
    res.json({ status: 'success', revoked: true, kind, id, label, notified });
  } catch (err) {
    console.error('POST /api/keys/self/revoke error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to revoke the key' });
  }
});

module.exports = router;
// test handles
module.exports.selfKeyAuth = selfKeyAuth;
module.exports.buildEmail = buildEmail;
