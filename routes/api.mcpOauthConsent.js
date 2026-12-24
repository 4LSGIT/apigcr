// routes/api.mcpOauthConsent.js
//
// MCP OAuth connector — the consent routes (ref/MCP_OAUTH_DESIGN.md §7.2).
//
//   GET  /api/mcp-oauth/request/:id   what the consent pane shows
//   POST /api/mcp-oauth/consent       { request, approve, levels, resetRiskAck }
//
// The pane (public/mcpConnect.html) runs inside the shell, so the staff login
// rides apiSend. Both routes take a staff JWT from a REAL login only: no
// machine key (requireAuth without allowApiKey), no View-as or impersonation
// (refused in the handler — a live View-as passes the gate), and the person
// is read fresh from `users`, never believed from a token up to 24 h old.
//
// services/mcpOauthTokens.approveRequest trusts its caller for WHO may approve
// WHAT. Those rules are here, and each is tested by name:
//   - the setting: off → 404 for every signed-in caller ('su' → superusers
//     only). The staff gate runs first, so a caller with no login gets its
//     401 whatever the setting — the routes' existence is no secret;
//   - the user id comes from the login, never the body;
//   - the request must be answered on the app host it was made on;
//   - only levels that have shipped (LEVELS_SHIPPED), at least one;
//   - a person whose password reset would land in a mailbox YisraCase reads:
//     ordinary staff must tick the acknowledgement (recorded on the grant);
//     a superuser is REFUSED until their address is an outside one (R7);
//   - `approve` and `resetRiskAck` are real booleans.
//
// Answers are JSON, never a redirect (apiSend refuses redirects). The ONE 401
// of our own is a superuser's password step-up (`elevation_required`), which
// apiSend answers with its password dialog; it reads any other 401 as an
// expired login.
//
// Cross-site forgery: there are no auth cookies — the JWT is a header only
// script on our origin can attach. Framing: the pane acts only when the shell
// is the top window, and the shell and this pane are sent frame-ancestors
// 'self' (lib/shellFraming.js).
'use strict';

const express = require('express');
const router = express.Router();

const requireAuth = require('../lib/auth.requireAuth');
const { makeLimiter, getClientIp, tenantKey } = require('../lib/rateLimiter');
const { auditAdminAction, rowIsSuperuser, stepupEnabled, elevationPasswordVersion } = require('../lib/auth.superuser');
const { resetAddressOf, landsInside } = require('../lib/resetAddress');
const clients = require('../lib/mcpOauthClients');
const svc = require('../services/mcpOauthService');
const tokens = require('../services/mcpOauthTokens');
const { appHostOf, LEVELS_SHIPPED } = require('./mcpOauth');

const staff = requireAuth({ audience: 'staff' });

// Per person: a consent is a handful of calls.
const consentLimited = makeLimiter(60 * 1000, 30);

// What each level means, in the words the pane shows (§5).
const LEVEL_TEXT = Object.freeze({
  read: { label: 'Look things up', text: 'Cases, contacts, appointments, tasks, the manual. It sees what you can see.' },
});

const GONE = 'This sign-in request has expired or was already answered. Start again from your AI app.';
const SIGN_IN_AGAIN = 'Your password has changed since you signed in. Sign out of YisraCase, sign in again, then start again from your AI app.';
const RESET_FIX = 'Your forgotten-password link is emailed to an address YisraCase itself reads. '
  + 'A superuser may connect an AI app only when that link goes somewhere outside the firm\'s mail. '
  + 'Add a recovery address under My Settings → Password recovery, then start again from your AI app.';

function fail(res, status, code, message) {
  return res.status(status).json({ status: 'error', code, message });
}

async function audit(req, status, details) {
  try {
    await auditAdminAction(req.db, {
      tool: 'mcpOauth', userId: req.auth.userId, username: req.auth.username,
      route: req.route ? req.route.path : req.path, method: req.method, status,
      ip: String(getClientIp(req) || '').slice(0, 45) || null,
      userAgent: String(req.headers['user-agent'] || '').slice(0, 255) || null,
      details,
    });
  } catch (err) {
    console.error('[mcpOauth] audit write failed:', err && err.message);
  }
}

// Would this person's emailed password reset land somewhere YisraCase reads?
// The link goes to the recovery address when one is set, else the staff
// address; the test and its fail-closed rule are lib/resetAddress.js.
const resetLandsInside = (db, user) => landsInside(db, resetAddressOf(user));

/**
 * Shared front of both routes. → { host, mode, user } | null (answered).
 * `user` is the fresh row: { user, username, user_auth, roles, email, recovery_email, password_version }.
 */
async function consentGate(req, res) {
  res.set('Cache-Control', 'no-store');
  const host = appHostOf(req);
  if (!host) { res.status(404).json({ status: 'error', message: 'Not Found' }); return null; }
  // The setting first: while off, the answer is 404 and only ever 404.
  const mode = await svc.readMode(req.db);
  if (mode === 'off') { res.status(404).json({ status: 'error', message: 'Not Found' }); return null; }
  const a = req.auth || {};
  if (a.type !== 'jwt' || !Number.isInteger(a.userId)) { fail(res, 403, 'login_required', 'Sign in to YisraCase as yourself to connect an AI app.'); return null; }
  if (a.viewAs || a.impersonator) { fail(res, 403, 'not_as_someone_else', 'An AI app cannot be connected while you are viewing as someone else. Sign in as yourself.'); return null; }
  if (consentLimited(tenantKey(req, `mcp-consent-${a.userId}`))) { fail(res, 429, 'slow_down', 'Too many tries. Wait a minute.'); return null; }
  const [[user]] = await req.db.query('SELECT user, username, user_auth, roles, email, recovery_email, password_version FROM users WHERE user = ?', [a.userId]);
  if (!user || !String(user.user_auth || '').startsWith('authorized')) { fail(res, 403, 'not_authorized', 'Your account may not connect an AI app.'); return null; }
  if (mode === 'su' && !rowIsSuperuser(user)) { fail(res, 403, 'not_open_yet', 'Connecting an AI app is not open to your account yet.'); return null; }
  return { host, mode, user };
}

router.get('/api/mcp-oauth/request/:id', staff, async (req, res, next) => {
  try {
    const gate = await consentGate(req, res);
    if (!gate) return;
    const r = await tokens.readRequest(req.db, req.params.id);
    if (!r) return fail(res, 410, 'request_gone', GONE);
    if (r.host !== gate.host) return fail(res, 409, 'wrong_host', `This sign-in request was started on ${r.host}. Open YisraCase there and start again from your AI app.`);
    const inside = await resetLandsInside(req.db, gate.user);
    let clientHost = null;
    try { clientHost = new URL(r.clientId).hostname; } catch (_) { /* shown as unknown */ }
    const loopback = (u) => /^http:\/\/(localhost|127\.0\.0\.1)(?=[:/])/.test(String(u));
    return res.json({
      status: 'ok',
      request: {
        redirectUri: r.redirectUri,
        clientHost: clientHost && clients.isHostname(clientHost) ? clientHost : null,
        clientId: r.clientId,
        clientName: r.clientName,
        loopbackOnly: r.clientRedirectUris.length > 0 && r.clientRedirectUris.every(loopback),
        secondsLeft: Math.max(0, r.secondsLeft),
        appHost: r.host,
      },
      user: { username: gate.user.username, email: gate.user.email || null },
      levels: LEVELS_SHIPPED.map((id) => ({ id, ...(LEVEL_TEXT[id] || { label: id, text: '' }) })),
      reset: { inside, to: resetAddressOf(gate.user) || null, refused: inside && rowIsSuperuser(gate.user), fix: inside && rowIsSuperuser(gate.user) ? RESET_FIX : null },
    });
  } catch (err) { next(err); }
});

router.post('/api/mcp-oauth/consent', staff, async (req, res, next) => {
  try {
    const gate = await consentGate(req, res);
    if (!gate) return;
    const { host, user } = gate;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    if (typeof b.request !== 'string') return fail(res, 400, 'bad_request', 'request is required');
    if (typeof b.approve !== 'boolean') return fail(res, 400, 'bad_request', 'approve must be true or false');
    const userId = user.user;
    const levels = b.levels;
    if (b.approve && (!Array.isArray(levels) || !levels.length || levels.length > LEVELS_SHIPPED.length
      || new Set(levels).size !== levels.length || !levels.every((l) => typeof l === 'string' && LEVELS_SHIPPED.includes(l)))) {
      return fail(res, 400, 'bad_request', `levels must be one or more of: ${LEVELS_SHIPPED.join(', ')}`);
    }
    // What is being answered, read before it is spent: for the host check
    // here (the service repeats it under its lock), the audit row, the email.
    const shown = await tokens.readRequest(req.db, b.request);
    if (!shown) return fail(res, 410, 'request_gone', GONE);
    if (shown.host !== host) {
      await audit(req, 'consent_refused', { reason: 'host_mismatch', host });
      return fail(res, 409, 'wrong_host', 'This sign-in request was started on another YisraCase address. Start again from your AI app.');
    }

    const refused = async (out) => {
      await audit(req, 'consent_refused', { reason: out.reason, host });
      if (out.reason === 'host_mismatch') return fail(res, 409, 'wrong_host', 'This sign-in request was started on another YisraCase address. Start again from your AI app.');
      if (out.reason === 'user') return fail(res, 403, 'not_authorized', 'Your account may not connect an AI app.');
      if (out.reason === 'password_changed') return fail(res, 403, 'sign_in_again', SIGN_IN_AGAIN);
      if (out.reason === 'levels') return fail(res, 400, 'bad_request', 'levels must list what the app may do');
      return fail(res, 410, 'request_gone', GONE);
    };

    if (!b.approve) {
      const out = await tokens.declineRequest(req.db, { requestId: b.request, userId, host });
      if (!out.ok) return refused(out);
      await audit(req, 'consent_declined', { host });
      return res.json({ status: 'ok', redirectUrl: out.redirectUrl });
    }

    const inside = await resetLandsInside(req.db, user);
    if (inside && rowIsSuperuser(user)) {
      await audit(req, 'consent_refused', { reason: 'reset_address', host });
      return fail(res, 403, 'reset_address', RESET_FIX);
    }
    if (inside && b.resetRiskAck !== true) return fail(res, 400, 'ack_required', 'Tick the box about your password reset email to go on.');

    // A superuser confirms with their password (the SU step-up, 15 minutes,
    // per tab): a borrowed session alone must not make a lasting connection.
    // (Nor can it move the staff address and reset the password first: that
    // change takes the password too — routes/auth.profile.js, P1a-3c.)
    // The shell's apiSend answers this code with the password dialog and
    // replays the call. After every refusal above, so nobody is asked for a
    // password and then told no.
    //
    // The password behind the approval must be the CURRENT one (P1a-4c): each
    // sign-in and each step-up carries the users.password_version it was
    // checked against, and a session opened under an old password must not
    // make a new connection. A superuser's is the step-up's (a stale one is
    // answered like a missing one, so the dialog asks again); anyone else's
    // is the sign-in's. The service has the last word, under its lock.
    const needsStepup = rowIsSuperuser(user) && stepupEnabled();
    const elevated = needsStepup ? elevationPasswordVersion(req.headers['x-su-elevation'], userId, req.tenant) : null;
    if (needsStepup && (elevated === null || elevated !== (Number(user.password_version) || 0))) {
      await audit(req, 'consent_refused', { reason: elevated === null ? 'no_elevation' : 'stale_elevation', host });
      return res.status(401).json({ error: 'Confirm your password to connect an AI app.', code: 'elevation_required' });
    }
    const passwordVersion = needsStepup ? elevated : (Number.isInteger(req.auth.passwordVersion) ? req.auth.passwordVersion : 0);

    const out = await tokens.approveRequest(req.db, { requestId: b.request, userId, host, levels, resetRiskAck: inside, passwordVersion });
    if (!out.ok) return refused(out);
    const g = {
      grantId: out.grantId, userId, username: user.username, email: user.email || null,
      clientId: shown.clientId, clientName: shown.clientName, redirectUri: shown.redirectUri, levels, host,
    };
    await audit(req, 'consent_approved', {
      grant_id: g.grantId, client_id: g.clientId, redirect_uri: g.redirectUri, levels, reset_risk_ack: inside, host,
    });
    // Post-commit, not awaited: a mail failure must not undo a connection.
    try { require('../services/mcpOauthNotice').notifyNewGrant(req.db, g); } catch (err) { console.error('[mcpOauth] new-connection email failed:', err && err.message); }
    return res.json({ status: 'ok', redirectUrl: out.redirectUrl });
  } catch (err) { next(err); }
});

module.exports = router;
module.exports._test = { LEVEL_TEXT, RESET_FIX, GONE, SIGN_IN_AGAIN };
