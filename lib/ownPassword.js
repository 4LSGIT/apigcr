// lib/ownPassword.js
//
// "Type your current password to do this" — the check behind the three
// routes by which a person changes who can get into their OWN account: the
// recovery address (routes/auth.recovery.js), a staff-email change
// (routes/auth.profile.js) and a password change (routes/auth.password.js).
//
// ONE budget for the three: ten tries per person per fifteen minutes, right
// or wrong. Each route is an online check of the same secret, so a budget per
// route would let a borrowed session guess three times as fast — and the
// password it finds also passes the superuser step-up. (In memory, so the
// real ceiling is ten per instance; a runaway guard, like every limiter here.)
//
// NOT the only place a password is checked, and not the tightest limit on a
// superuser's: sign-in (/login), the superuser step-up (/admin/elevate, ten a
// minute, superusers only) and the comms-archive purge
// (services/commsArchiveAdmin.js, its own hourly limit) each keep their own
// limiter. Folding those into one stored counter is in ref/plans.md.
//
// Never answers 401: the shell reads any 401 but the step-up's as an expired
// sign-in. The caller audits a 'bad' outcome.
'use strict';

const bcrypt = require('bcrypt');
const { makeLimiter, tenantKey, getClientIp } = require('./rateLimiter');

const tooMany = makeLimiter(15 * 60 * 1000, 10);

/**
 * verifyOwnPassword(req, user, password) → 'ok' | 'limited' | 'missing' | 'bad'
 * user: the caller's own fresh row — { user, password_hash } (lib/userSecrets.js personWithHash).
 * The limit is counted first, so a locked-out caller learns nothing more.
 */
async function verifyOwnPassword(req, user, password) {
  if (tooMany(tenantKey(req, `own-password-${user.user}`))) return 'limited';
  if (typeof password !== 'string' || !password) return 'missing';
  if (!user.password_hash || !(await bcrypt.compare(password, user.password_hash))) return 'bad';
  return 'ok';
}

/** One admin_audit_log row (tool 'users') about the caller's OWN account. Never throws; never holds a password. */
async function auditOwn(req, user, status, details) {
  try {
    await require('./auth.superuser').auditAdminAction(req.db, {   // lazy require (convention)
      tool: 'users', userId: user.user, username: user.username ?? req.auth?.username ?? null,
      route: req.route ? req.route.path : req.path, method: req.method, status,
      ip: String(getClientIp(req) || '').slice(0, 45) || null,
      userAgent: String(req.headers['user-agent'] || '').slice(0, 255) || null,
      details,
    });
  } catch (err) {
    console.error('[own-account] audit write failed:', err && err.message);
  }
}

module.exports = { verifyOwnPassword, auditOwn };
