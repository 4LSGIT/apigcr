// routes/auth.recovery.js
//
/**
 * The recovery address — where a person's forgotten-password link is mailed
 * (users.recovery_email; lib/resetAddress.js; ref/MCP_OAUTH_DESIGN.md R7).
 *
 *   GET  /api/auth/recovery-email   — the caller's own: the address, where a
 *                                     reset goes today, whether that is firm mail
 *   POST /api/auth/recovery-email   { recovery_email, current_password }
 *                                   — ask for a new one (it takes effect only
 *                                     once confirmed), or clear it with '' / null
 *   POST /api/auth/recovery-email/confirm   { code }
 *                                   — the code mailed to the new address:
 *                                     the address takes effect
 *
 * A NEW ADDRESS IS CONFIRMED BEFORE IT COUNTS. A mistyped address would send
 * the next forgotten-password link to a stranger, so asking for one stores it
 * apart (user_recovery_pending) and mails a code to it; until that code is
 * entered here, by the person, signed in, the reset goes where it went before
 * and every rule that reads users.recovery_email sees the old value. The code
 * is 12 random letters and digits, kept only as a SHA-256, good for an hour
 * and for five tries, and only for a sign-in made with the current password:
 * a password change kills a request in waiting. Removing an address needs no
 * code: the reset falls back to the staff address at once.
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
 * before (an old recovery address is told it was changed or removed), and IT.
 * A request for a new address is audited and told to the same places when it
 * is made (without naming the new address), and again when it takes effect. A wrong password is
 * a 403, never a 401: the shell reads any other 401 as an expired sign-in.
 * The password check and its limit are lib/ownPassword.js.
 */
'use strict';

const express = require('express');
const router = express.Router();

const requireAuth = require('../lib/auth.requireAuth');
const { getClientIp } = require('../lib/rateLimiter');
const { verifyOwnPassword } = require('../lib/ownPassword');
const { personWithHash, clearResetLink } = require('../lib/userSecrets');
const userKind = require('../lib/userKind');
const { withTransaction } = require('../lib/withTransaction');
const { auditAdminAction, rowIsSuperuser } = require('../lib/auth.superuser');
const { cfg } = require('../lib/firmConfig');
const { norm, resetAddressOf, isOneAddress, landsInside } = require('../lib/resetAddress');
const crypto = require('crypto');

const CODE_MINUTES = 60;
const CODE_TRIES = 5;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // no 0/O, 1/I/L: it is read off one screen and typed on another
const CODE_RE = /^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{12}$/;   // CODE_ALPHABET, nothing else

/** Twelve characters, ~59 bits: shown as XXXX-XXXX-XXXX. */
function newCode() {
  let out = '';
  while (out.length < 12) {
    const b = crypto.randomBytes(1)[0];
    if (b < 248) out += CODE_ALPHABET[b % 31];              // 248 = 8 × 31: no modulo bias
  }
  return out;
}
/** What a person typed → the bare code, or '' (dashes, spaces and case do not matter). */
function cleanCode(v) {
  if (typeof v !== 'string' || v.length > 40) return '';   // text before it is a SQL parameter or a hash input
  const c = v.replace(/[\s-]/g, '').toUpperCase();
  return CODE_RE.test(c) ? c : '';
}
const hashCode = (userId, code) => crypto.createHash('sha256').update(`recovery:${userId}:${code}`).digest('hex');

/** The person's live request for a new address, or null. */
async function pendingOf(db, userId) {
  const [rows] = await db.query(
    'SELECT address, expires_at FROM user_recovery_pending WHERE user = ? AND expires_at > UTC_TIMESTAMP() AND tries < ?', [userId, CODE_TRIES]);
  return rows[0] ? { address: rows[0].address, expires_at: rows[0].expires_at } : null;
}

/**
 * The address in force (null = none), and any reset link mailed to the old home cleared: one transaction.
 * codeHash: the request being confirmed, consumed in the same transaction — one use, and only the caller that
 * deletes it writes the address; a write that fails leaves the request and its code as they were.
 * → false when that request was already gone (nothing written).
 */
async function writeAddress(db, userId, address, codeHash = null) {
  return withTransaction(db, async (conn) => {
    if (codeHash !== null) {
      const [gone] = await conn.query('DELETE FROM user_recovery_pending WHERE user = ? AND code_hash = ?', [userId, codeHash]);
      if (!gone.affectedRows) return false;
    }
    await conn.query('UPDATE users SET recovery_email = ? WHERE user = ?', [address, userId]);
    await clearResetLink(conn, userId);
    return true;
  });
}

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
  const user = await personWithHash(req.db, { user: a.userId }, ['user', 'username', 'user_type', 'user_auth', 'roles', 'email', 'recovery_email']);
  if (!user || !String(user.user_auth || '').startsWith('authorized')) { fail(res, 403, 'not_authorized', 'Your account may not do this.'); return null; }
  // An AI user has no password to recover (lib/userKind.js): no recovery address is read or written for one.
  if (userKind.isAi(user)) { fail(res, 403, 'not_authorized', 'Your account may not do this.'); return null; }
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
    pending: await pendingOf(db, user.user),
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
    } else if (before && rowIsSuperuser(user) && await landsInside(req.db, norm(user.email))) {   // (with none in force an empty save removes nothing: it only withdraws a request, below)
      return fail(res, 400, 'needed', 'A superuser whose staff address is firm mail needs a recovery address. Change it instead of removing it.');
    }
    if (wanted === before) {
      // The address already in force: an earlier request for another one is withdrawn.
      await req.db.query('DELETE FROM user_recovery_pending WHERE user = ?', [user.user]);
      return res.json({ status: 'ok', changed: false, ...(await describe(req.db, user)) });
    }

    if (wanted) {
      // Stored apart: nothing reads it but the confirm route below. One request per person — a new one replaces the last.
      const code = newCode();
      // Requests long dead — anyone's — go now: the table holds only what is waiting.
      await req.db.query('DELETE FROM user_recovery_pending WHERE expires_at < UTC_TIMESTAMP() - INTERVAL 1 DAY');
      await req.db.query(
        `INSERT INTO user_recovery_pending (user, address, code_hash, tries, expires_at) VALUES (?, ?, ?, 0, UTC_TIMESTAMP() + INTERVAL ${CODE_MINUTES} MINUTE)
         ON DUPLICATE KEY UPDATE address = VALUES(address), code_hash = VALUES(code_hash), tries = 0, expires_at = VALUES(expires_at), created_at = UTC_TIMESTAMP()`,
        [user.user, wanted, hashCode(user.user, code)]);
      await audit('recovery_email_requested', { had_one: !!before, address: wanted });
      // Post-commit, not awaited: the code to the NEW address; word of the request to where the reset goes today, and IT.
      try { sendCode(req.db, user, wanted, code); notifyAsked(req.db, user, beforeTo); } catch (err) { console.error('[recovery-email] notice failed:', err && err.message); }
      return res.json({ status: 'ok', changed: false, sent: !!cfg('email_automations'), ...(await describe(req.db, user)) });
    }

    // Removed: at once. A link already mailed to the reset's old home dies with the change, and so does a request in waiting.
    await writeAddress(req.db, user.user, null);
    await req.db.query('DELETE FROM user_recovery_pending WHERE user = ?', [user.user]);
    await audit('recovery_email_cleared', { had_one: !!before, address: null });

    // Post-commit, not awaited: tell every place that could have been the
    // reset's home, and IT.
    try { notify(req.db, user, { wanted, before, beforeTo }); } catch (err) { console.error('[recovery-email] notice failed:', err && err.message); }

    return res.json({ status: 'ok', changed: true, ...(await describe(req.db, { ...user, recovery_email: null })) });
  } catch (err) { next(err); }
});

router.post('/api/auth/recovery-email/confirm', staff, async (req, res, next) => {
  try {
    const user = await ownRow(req, res);
    if (!user) return;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const code = cleanCode(b.code);
    if (!code) return fail(res, 400, 'bad_code', 'Enter the 12-character code from the email.');

    const audit = (status, details) => auditAdminAction(req.db, {
      tool: 'users', userId: user.user, username: user.username,
      route: req.route ? req.route.path : req.path, method: req.method, status,
      ip: String(getClientIp(req) || '').slice(0, 45) || null,
      userAgent: String(req.headers['user-agent'] || '').slice(0, 255) || null,
      details,
    }).catch((err) => console.error('[recovery-email] audit write failed:', err && err.message));

    // Only a sign-in made with the CURRENT password confirms. The request was made with the password of its
    // time; if the password has changed since — the owner's answer to a notice they did not expect — a session
    // from before the change must not finish it. Such a request is dropped: ask again, signed in afresh.
    const [[pv]] = await req.db.query('SELECT password_version FROM users WHERE user = ?', [user.user]);
    const proven = Number.isInteger(req.auth.passwordVersion) ? req.auth.passwordVersion : 0;   // absent = 0, as the consent reads it
    if (!pv || Number(pv.password_version) !== proven) {
      await req.db.query('DELETE FROM user_recovery_pending WHERE user = ?', [user.user]);
      await audit('recovery_email_refused', { reason: 'old_session' });
      return fail(res, 403, 'sign_in_again', 'Your password was changed after you signed in. Sign out, sign in again, and save the address again.');
    }

    // The try is COUNTED before the code is looked at, in one statement: five tries, then the request is dead.
    const [counted] = await req.db.query(
      'UPDATE user_recovery_pending SET tries = tries + 1 WHERE user = ? AND expires_at > UTC_TIMESTAMP() AND tries < ?', [user.user, CODE_TRIES]);
    if (!counted.affectedRows) {
      // nothing live: a dead request (expired, or tried out) is deleted, not kept
      await req.db.query('DELETE FROM user_recovery_pending WHERE user = ? AND (expires_at <= UTC_TIMESTAMP() OR tries >= ?)', [user.user, CODE_TRIES]);
    }
    if (!counted.affectedRows) return fail(res, 400, 'no_request', 'There is no address waiting to be confirmed, or its code has expired or was tried too often. Save the address again to get a new code.');
    const [[row]] = await req.db.query('SELECT address, code_hash FROM user_recovery_pending WHERE user = ?', [user.user]);
    const want = Buffer.from(String(row && row.code_hash || ''), 'utf8');
    const got = Buffer.from(hashCode(user.user, code), 'utf8');
    if (!row || want.length !== got.length || !crypto.timingSafeEqual(want, got)) {
      await audit('recovery_email_refused', { reason: 'bad_code' });
      return fail(res, 403, 'bad_code', 'That is not the code. Check the email and try again.');
    }
    const wanted = norm(row.address);
    // Judged again NOW: the address may have become firm mail since it was asked for (a new mailbox, a new firm domain).
    if (!isOneAddress(wanted) || await landsInside(req.db, wanted)) {
      await req.db.query('DELETE FROM user_recovery_pending WHERE user = ?', [user.user]);
      return fail(res, 400, 'inside_address', 'That address is firm mail, which YisraCase itself reads. Use a personal address the firm does not host.');
    }
    const before = norm(user.recovery_email);
    const beforeTo = resetAddressOf(user);
    // The request consumed, the address written, a link already mailed to the reset's old home dead: together.
    if (!await writeAddress(req.db, user.user, wanted, row.code_hash)) return fail(res, 400, 'no_request', 'That code was already used.');
    await audit('recovery_email_set', { had_one: !!before, address: wanted, confirmed: true });

    // Post-commit, not awaited: tell every place that could have been the reset's home, and IT.
    try { notify(req.db, user, { wanted, before, beforeTo }); } catch (err) { console.error('[recovery-email] notice failed:', err && err.message); }

    return res.json({ status: 'ok', changed: true, ...(await describe(req.db, { ...user, recovery_email: wanted })) });
  } catch (err) { next(err); }
});

/** The code, to the address being confirmed — the one mail that goes there before it counts. */
function sendCode(db, user, address, code) {
  const from = cfg('email_automations');
  if (!from) return;
  const shown = `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`;
  const text = [
    `Someone signed in to YisraCase as "${user.username}" asked to use this address for password recovery.`,
    '',
    `To confirm, enter this code in YisraCase under Settings → Password recovery:   ${shown}`,
    '',
    `It works for ${CODE_MINUTES} minutes. Until it is entered, nothing changes.`,
    'If this was not you, ignore this message: without the code the address is not used.',
  ].join('\n');
  const emailService = require('../services/emailService');   // lazy require (convention)
  emailService.sendEmail(db, { from, to: address, subject: 'Confirm your YisraCase password recovery address', text, sent_by: 0, purpose: 'reply' })
    .catch((err) => console.error('[recovery-email] code mail failed:', err && err.message));
}

/** Word that a change was ASKED for, to where the reset goes today and to IT. Never names the new address. */
function notifyAsked(db, user, beforeTo) {
  const from = cfg('email_automations');
  if (!from) return;
  const text = [
    `A new password recovery address was asked for on the YisraCase account "${user.username}" at ${new Date().toISOString()}.`,
    'Nothing has changed yet: it takes effect only once a code mailed to the new address is entered in YisraCase.',
    '',
    'If this was not you, change your YisraCase password now and tell IT.',
  ].join('\n');
  const emailService = require('../services/emailService');   // lazy require (convention)
  const to = new Set([norm(user.email), beforeTo, norm(cfg('email_it'))].filter(Boolean));
  for (const addr of to) {
    emailService.sendEmail(db, { from, to: addr, subject: `Password recovery address change asked for: ${user.username}`, text, sent_by: 0, purpose: 'reply' })
      .catch((err) => console.error('[recovery-email] notice failed:', err && err.message));
  }
}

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
