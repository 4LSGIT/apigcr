// routes/auth.recovery.js
//
/**
 * The recovery address — where a person's forgotten-password link is mailed
 * (users.recovery_email; lib/resetAddress.js; ref/MCP_OAUTH_DESIGN.md R7).
 *
 *   GET  /api/auth/recovery-email   — the caller's own: the address, where a
 *                                     reset goes today, whether that is firm mail
 *   POST /api/auth/recovery-email   { recovery_email, current_password }
 *                                   — set it, or clear it with '' / null
 *
 * Whoever controls this address controls the account, so the write is the
 * person's own and nobody else's: a staff session only (no machine key), not
 * while viewing as someone else, and with their CURRENT PASSWORD in the same
 * request — once a recovery address is set, a borrowed session alone cannot
 * point the reset somewhere new. (Until one is set the reset follows the staff
 * address, and changing that takes the password too: routes/auth.profile.js.
 * Both, and a password change, share one ten-tries budget: lib/ownPassword.js.)
 * There is deliberately no admin write: a superuser who must get someone back
 * in sets their password (Admin → Users).
 *
 * The address must be one plain address that YisraCase does NOT read — the
 * field exists to take the reset out of firm mail, so an inside address is
 * refused for everyone. A superuser may not clear theirs when the staff
 * address is inside (the rule the AI-app consent screen enforces).
 *
 * Every change writes admin_audit_log (tool 'users'), ends any reset link
 * already sent, and mails the staff address, the address the reset went to
 * before (an old recovery address is told it was changed or removed), and IT. A wrong password is
 * a 403, never a 401: the shell reads any other 401 as an expired sign-in.
 * The password check and its limit are lib/ownPassword.js.
 */
'use strict';

const express = require('express');
const router = express.Router();

const requireAuth = require('../lib/auth.requireAuth');
const { getClientIp } = require('../lib/rateLimiter');
const { verifyOwnPassword } = require('../lib/ownPassword');
const { auditAdminAction, rowIsSuperuser } = require('../lib/auth.superuser');
const { cfg } = require('../lib/firmConfig');
const { norm, resetAddressOf, isOneAddress, landsInside } = require('../lib/resetAddress');

const staff = requireAuth({ audience: 'staff' });

function fail(res, status, code, message) {
  return res.status(status).json({ status: 'error', code, message });
}

/** The caller as themselves, with their fresh row — or null (answered). */
async function ownRow(req, res) {
  res.set('Cache-Control', 'no-store');
  const a = req.auth || {};
  if (a.type !== 'jwt' || !Number.isInteger(a.userId)) { fail(res, 403, 'login_required', 'Sign in to YisraCase as yourself.'); return null; }
  if (a.viewAs || a.impersonator) { fail(res, 403, 'not_as_someone_else', 'A recovery address cannot be read or changed while you are viewing as someone else.'); return null; }
  const [[user]] = await req.db.query(
    'SELECT user, username, user_auth, roles, email, recovery_email, password_hash FROM users WHERE user = ?', [a.userId]);
  if (!user || !String(user.user_auth || '').startsWith('authorized')) { fail(res, 403, 'not_authorized', 'Your account may not do this.'); return null; }
  return user;
}

/** What the page shows. Never the password hash. */
async function describe(db, user) {
  const recovery = norm(user.recovery_email);
  const to = resetAddressOf(user);
  return {
    recovery_email: recovery || null,
    resetTo: to || null,
    resetVia: recovery ? 'recovery' : (to ? 'staff' : 'none'),
    inside: await landsInside(db, to),
    required: rowIsSuperuser(user),
  };
}

router.get('/api/auth/recovery-email', staff, async (req, res, next) => {
  try {
    const user = await ownRow(req, res);
    if (!user) return;
    return res.json({ status: 'ok', ...(await describe(req.db, user)) });
  } catch (err) { next(err); }
});

router.post('/api/auth/recovery-email', staff, async (req, res, next) => {
  try {
    const user = await ownRow(req, res);
    if (!user) return;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    // The password check (lib/ownPassword.js: ten tries per person per fifteen
    // minutes, shared with the other routes that ask for it), counted first.
    const pw = await verifyOwnPassword(req, user, b.current_password);
    if (pw === 'limited') return fail(res, 429, 'slow_down', 'Too many tries. Wait 15 minutes.');
    if (!(b.recovery_email == null || typeof b.recovery_email === 'string')) return fail(res, 400, 'bad_request', 'recovery_email must be text');
    if (pw === 'missing') return fail(res, 400, 'password_required', 'Enter your current password to change this.');
    const wanted = norm(b.recovery_email);
    const before = norm(user.recovery_email);
    const beforeTo = resetAddressOf(user);

    const audit = (status, details) => auditAdminAction(req.db, {
      tool: 'users', userId: user.user, username: user.username,
      route: req.route ? req.route.path : req.path, method: req.method, status,
      ip: String(getClientIp(req) || '').slice(0, 45) || null,
      userAgent: String(req.headers['user-agent'] || '').slice(0, 255) || null,
      details,
    }).catch((err) => console.error('[recovery-email] audit write failed:', err && err.message));

    // The password first: nothing below may tell a borrowed session anything.
    if (pw !== 'ok') {
      await audit('recovery_email_refused', { reason: 'bad_password' });
      return fail(res, 403, 'bad_password', 'That is not your current password.');
    }

    if (wanted) {
      if (!isOneAddress(wanted)) return fail(res, 400, 'bad_address', 'Enter one email address, like name@example.com.');
      if (await landsInside(req.db, wanted)) {
        return fail(res, 400, 'inside_address', 'That address is firm mail, which YisraCase itself reads. Use a personal address the firm does not host.');
      }
    } else if (rowIsSuperuser(user) && await landsInside(req.db, norm(user.email))) {
      return fail(res, 400, 'needed', 'A superuser whose staff address is firm mail needs a recovery address. Change it instead of removing it.');
    }
    if (wanted === before) return res.json({ status: 'ok', changed: false, ...(await describe(req.db, user)) });

    // A link already mailed to the reset's old home dies with the change.
    await req.db.query('UPDATE users SET recovery_email = ?, reset_token = NULL, reset_expires = NULL WHERE user = ?', [wanted || null, user.user]);
    await audit(wanted ? 'recovery_email_set' : 'recovery_email_cleared', { had_one: !!before, address: wanted || null });

    // Post-commit, not awaited: tell every place that could have been the
    // reset's home, and IT. The NEW address is not mailed.
    try { notify(req.db, user, { wanted, before, beforeTo }); } catch (err) { console.error('[recovery-email] notice failed:', err && err.message); }

    return res.json({ status: 'ok', changed: true, ...(await describe(req.db, { ...user, recovery_email: wanted || null })) });
  } catch (err) { next(err); }
});

function notify(db, user, { wanted, before, beforeTo }) {
  const from = cfg('email_automations');
  if (!from) return;
  const text = [
    `The password recovery address for the YisraCase account "${user.username}" was ${wanted ? (before ? 'changed' : 'added') : 'removed'} at ${new Date().toISOString()}.`,
    wanted ? 'A forgotten-password link for this account now goes to the new recovery address.' : 'A forgotten-password link for this account now goes to the staff address.',
    '',
    'If this was not you, change your YisraCase password now and tell IT.',
  ].join('\n');
  const emailService = require('../services/emailService');   // lazy require (convention)
  const to = new Set([norm(user.email), beforeTo, norm(cfg('email_it'))].filter(Boolean));
  for (const addr of to) {
    emailService.sendEmail(db, { from, to: addr, subject: `Password recovery address changed: ${user.username}`, text, sent_by: 0, purpose: 'reply' })
      .catch((err) => console.error('[recovery-email] notice failed:', err && err.message));
  }
}

module.exports = router;
