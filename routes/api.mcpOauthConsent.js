// routes/api.mcpOauthConsent.js
//
// MCP OAuth connector — the consent routes (ref/MCP_OAUTH_DESIGN.md §7.2).
//
//   GET  /api/mcp-oauth/request/:id   what the consent pane shows
//   POST /api/mcp-oauth/consent       { request, approve, levels, resetRiskAck }
//   POST /api/mcp-oauth/consent-dev   { grant } — tick, or tick again, the
//                                     developer level on one's own connection
//                                     (asked from the connections page,
//                                     public/mcpConnections.html)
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
// THE WRITE LEVEL (`write`, P3) is ticked on /consent, under three rules of
// its own, each tested by name (tests/mcpWriteConsent.test.js):
//   - the FIRM's switch (the setting mcp_write_enabled) is on, read in this
//     request; off or unreadable, the pane is not offered the level and a
//     body that names it is a 400 (`write_off`);
//   - it is ticked WITH `read`, never alone (its tool is used with the reads);
//   - THE PASSWORD, IN THIS REQUEST: `password` in the body, the person's
//     current one, checked exactly as consent-dev checks it (lib/ownPassword.js,
//     the same budget of tries) after every other refusal, so nobody types a
//     password to be told no. It stands in place of the superuser's step-up
//     for that approval: the password version handed to approveRequest is the
//     one read with the hash it was checked against. A body without `write`
//     is judged exactly as before, and a `password` it sends is not read.
//
// A CONNECTION THAT ACTS AS AN AI USER (ref/MCP_OAUTH_DESIGN.md §14.11) is
// approved here too, by a superuser, each rule tested by name
// (tests/aiUserB1.consent.test.js):
//   - the body's `actAs`: the AI user's number AS TEXT (digits, 1–127). It is
//     judged for what it is before anything is compared or bound; a body
//     without the key is a person's own approval, judged exactly as before;
//   - only a superuser, by the users row read in this request, may send it.
//     Anyone else who sends it is REFUSED — never answered with a connection
//     of their own instead;
//   - every refusal about `actAs` — its shape, who sent it, and whatever the
//     service finds about the target under its locks (no such user, a person,
//     a disabled AI user) — is ONE answer, AI_REFUSED: nothing says which
//     numbers exist;
//   - the levels are those offered to a person here (CONSENT_LEVELS: `read`,
//     and `write` while the firm's switch is on, with `read` and the
//     approver's password). Never `dev`: consent-dev finds no connection of
//     the caller's own to tick it on;
//   - the approver's password is proven as for their own connection (the
//     step-up, or the password in the request with `write`);
//   - the reset-address rule is NOT asked: it is about the mailbox of the
//     connection's own user, and an AI user has no address, no password and
//     no reset. reset_risk_ack_at stays NULL.
//   The pane is told whom it may offer (`actAs` on the GET) only for a
//   superuser, and only while an active AI user exists; otherwise the answer
//   is the one it always was.
//
// THE DEVELOPER LEVEL never comes through /consent: its tick is consent-dev's
// alone, whatever lib/mcpLevels.js lists (CONSENT_LEVELS leaves it out), so
// the level being shipped does not open it to a plain consent. An app that
// ASKED for the `dev` scope gets what the person ticks — `read` — and the
// pane is told (`devLater`) to say where the developer tools are added, only
// for a person who may hold them. consent-dev's rules,
// each tested by name (tests/mcpDevConsent.test.js):
//   - everything consentGate asks: the setting, a real staff login (no
//     machine key, no View-as, no connection's own token), the fresh row;
//   - were `dev` taken off the shipped list the route would be INERT: it
//     answers what /consent answers for a level that has not shipped (400
//     bad_request, the same sentence), before the body is read, and writes
//     nothing;
//   - the person may hold the level NOW (lib/mcpLevels.mayHoldDev, the row);
//   - the body is { grant, password }: `grant` a whole number — never text,
//     never a list; `password` text, not empty, at most DEV_PASSWORD_MAX
//     characters — each checked for what it is before anything is compared;
//   - the reset-address rule (R7, extended): refused while the forgotten-
//     password link would be mailed to an address YisraCase reads;
//   - THE PASSWORD, IN THIS REQUEST, EACH TIME: the person's current
//     password, checked by lib/ownPassword.js on its one budget of tries
//     (shared with the recovery address, a staff-email change and a password
//     change). A password already confirmed for something else in the same
//     tab does not count: the step-up token (X-SU-Elevation) is not read
//     here, and SU_STEPUP has no say. The password is never logged, audited
//     or answered back;
//   - only then the connection: one of the caller's OWN (anyone else's reads
//     as none), not ended, not lapsed, made on this host. Nothing about any
//     connection is answered before the password is right.
//   services/mcpOauthTokens.tickDev has the last word, under its locks; the
//   password version it is handed is the one read with the hash the password
//   was checked against.
// It is mounted as a staff route, like /consent, not superuserOnlyFor(…): that
// chain judges the role from a token up to 24 h old and takes a step-up in
// place of the password. The grant rule and Casey are closed to it by its path
// (/api/mcp-oauth/, lib/mcpGrantRule.js OWN_ROUTES, lib/caseySensitivity.js).
//
// Answers are JSON, never a redirect (apiSend refuses redirects). The ONE 401
// of our own is a superuser's password step-up on /consent
// (`elevation_required`), which apiSend answers with its password dialog; it
// reads any other 401 as an expired login — so consent-dev never answers 401.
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
const { verifyOwnPassword } = require('../lib/ownPassword');
const { personWithHash } = require('../lib/userSecrets');
const { resetAddressOf, landsInside } = require('../lib/resetAddress');
const clients = require('../lib/mcpOauthClients');
const svc = require('../services/mcpOauthService');
const tokens = require('../services/mcpOauthTokens');
const { appHostOf, LEVELS_SHIPPED } = require('./mcpOauth');
const mcpLevels = require('../lib/mcpLevels');   // asked through the module object, never copied (its header says why)

// What /consent may grant: the shipped levels, never `dev` (its own route, below).
const CONSENT_LEVELS = Object.freeze(LEVELS_SHIPPED.filter((l) => l !== mcpLevels.DEV));
const NOT_SHIPPED = `levels must be one or more of: ${CONSENT_LEVELS.join(', ')}`;

const staff = requireAuth({ audience: 'staff' });

// Per person: a consent is a handful of calls.
const consentLimited = makeLimiter(60 * 1000, 30);

// What each level means, in the words the pane shows (§5).
const LEVEL_TEXT = Object.freeze({
  read: { label: 'Look things up', text: 'Cases, contacts, appointments, tasks, the manual. It sees what you can see. It can also make tasks for staff (whoever gets a task is emailed, and texted if they allow texts), alert IT and, where the firm has set it up, email staff, the firm\'s own addresses and its YisraCase mailboxes, each under your name.' },
  write: { label: 'Change records', text: 'Change records inside YisraCase (cases, contacts, tasks, notes…). No sending, no deleting, no settings. It does this as you, without asking you each time; every change is recorded under your name. Needs your password.' },
});
// The levels that take the person's password in the consent request itself.
const PASSWORD_LEVELS = Object.freeze([mcpLevels.WRITE]);
/** Has the firm switched changes on? Anything that cannot be read is off (the reader never throws). */
const writeOn = (db) => svc.writeEnabled(db);

// Said for `read` ONLY while filing is switched on (the setting mcp_snippets_enabled, read per request): the
// snippet tools ride the read level (services/mcp/snippetTools.js SNIPPET_LEVEL). Off, the text above is whole.
const READ_FILING = ' It can also file a piece of code for you: nothing runs when it does — you open it in YisraCase, read it, and run it yourself or not. Running it is limited to superusers for now.';
// The same for a connection that acts as an AI user (AI user B2, §14.12), said to the superuser who is about to
// approve it: an AI user opens no link, so what it files opens for THEM and for the people on their own list.
const AI_READ_FILING = ' It can also file a piece of code: nothing runs when it does. An AI user cannot open it, so that code opens in YisraCase for you, and for everyone on your own list of people who may open code your AI connections file. Whoever opens it reads it and runs it or not, under their own login, with their own access.';
/** Is filing on? Anything that cannot be read is off. */
async function filingOn(db) {
  try { return await require('../services/mcpSnippets').enabled(db) === true; } catch (_) { return false; }   // lazy require (convention)
}

// Said for `read` ONLY while message drafts are switched on (the setting mcp_drafts_enabled, read per request):
// draft_message rides the read level (services/mcp/draftTools.js DRAFT_LEVEL). Said to a person connecting the app
// as themselves, never for a connection that acts as an AI user: such a connection files no draft.
const READ_DRAFTS = ' It can also prepare a draft of one email or one text for you: nothing is sent when it does. You open the draft in YisraCase, read it, change it if you wish, and send it yourself or not.';
/** Are message drafts on? Anything that cannot be read is off. */
async function draftsOn(db) {
  try { return await require('../services/mcpDrafts').enabled(db) === true; } catch (_) { return false; }   // lazy require (convention)
}

const GONE = 'This sign-in request has expired or was already answered. Start again from your AI app.';
const SIGN_IN_AGAIN = 'Your password has changed since you signed in. Sign out of YisraCase, sign in again, then start again from your AI app.';
const RESET_FIX = 'Your forgotten-password link is emailed to an address YisraCase itself reads. '
  + 'A superuser may connect an AI app only when that link goes somewhere outside the firm\'s mail. '
  + 'Add a recovery address under My Settings → Password recovery, then start again from your AI app.';
const DEV_RESET_FIX = 'Your forgotten-password link is emailed to an address YisraCase itself reads. '
  + 'The developer level may be turned on only when that link goes somewhere outside the firm\'s mail. '
  + 'Add a recovery address under My Settings → Password recovery, then try again.';
const NO_CONNECTION = 'No such connection.';
const DEV_PASSWORD_MAX = 1024;   // characters; a bound on what is handed to the hash check, not a password rule
const WRITE_OFF = 'Changing records through an AI app is not switched on for this firm. Untick it, or start again from your AI app.';
const WRITE_NEEDS_READ = 'An app that may change records must also be allowed to look things up. Tick both, or untick the second.';
const WRITE_PASSWORD_ASK = 'Enter your current password to let this app change records.';
const DEV_PASSWORD_ASK = 'Enter your current password to turn on the developer level.';
const DEV_LAPSED = 'This connection no longer works. Connect the AI app again, then turn the developer level on.';
// One sentence for every refusal about the AI user a connection is to act as (the header says why).
const AI_REFUSED = 'This app cannot be connected as that AI user. Reload the page and choose again, or connect it as yourself.';
const AI_NOT_SET_UP = 'Connecting an app as an AI user is not set up on this system yet (a database update is owed). Nothing was connected. IT can finish the setup.';
const ACT_AS_RE = /^[1-9]\d{0,2}$/;   // an AI user's number as text; users.user ends at 127
// What each level means when the connection acts as an AI user (§14.11).
const AI_LEVEL_TEXT = Object.freeze({
  read: { label: 'Look things up', text: 'Cases, contacts, appointments, tasks, the manual. It sees what the AI user is allowed to see, not what you can see. It can also make tasks for staff (whoever gets a task is emailed, and texted if they allow texts) and alert IT, each under the AI user\'s name.' },
  write: { label: 'Change records', text: 'Change records inside YisraCase (cases, contacts, tasks, notes…). No sending, no deleting, no settings. It does this as the AI user, without asking anyone each time; every change is recorded under the AI user\'s name. Needs your password.' },
});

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
 * The users.password_version the request's step-up was checked against, or
 * null (none, not this person's, expired) — for /consent. (consent-dev
 * takes the password itself and reads no step-up.)
 */
function elevatedVersion(req, userId, needsStepup) {
  const elevated = needsStepup ? elevationPasswordVersion(req.headers['x-su-elevation'], userId, req.tenant) : null;
  return elevated;
}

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
  const [[user]] = await req.db.query('SELECT user, username, user_auth, roles, user_type, email, recovery_email, password_version FROM users WHERE user = ?', [a.userId]);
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
    const filing = await filingOn(req.db);
    const drafting = await draftsOn(req.db);
    const writing = mcpLevels.isShipped(mcpLevels.WRITE) && await writeOn(req.db) === true;
    // A superuser may connect the app as an AI user instead (§14.11): offered only while an active one exists.
    const aiUsers = rowIsSuperuser(gate.user) ? await tokens.aiUsersToActAs(req.db) : [];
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
      // `write` is offered only while the firm's switch is on, read now.
      levels: CONSENT_LEVELS.filter((id) => id !== mcpLevels.WRITE || writing).map((id) => {
        const t = LEVEL_TEXT[id] || { label: id, text: '' };
        return { id, label: t.label, text: t.text + (filing && id === 'read' ? READ_FILING : '') + (drafting && id === 'read' ? READ_DRAFTS : ''), ...(PASSWORD_LEVELS.includes(id) ? { password: true } : {}) };
      }),
      // The app asked for the developer level. It is never ticked here; the pane says where it is added — to its holder only.
      devLater: String(r.scope || '').split(' ').includes(mcpLevels.DEV) && mcpLevels.isShipped(mcpLevels.DEV) && mcpLevels.mayHoldDev(gate.user),
      reset: { inside, to: resetAddressOf(gate.user) || null, refused: inside && rowIsSuperuser(gate.user), fix: inside && rowIsSuperuser(gate.user) ? RESET_FIX : null },
      ...(aiUsers.length ? {
        actAs: {
          aiUsers,
          levels: CONSENT_LEVELS.filter((id) => id !== mcpLevels.WRITE || writing).map((id) => {
            const t = AI_LEVEL_TEXT[id] || { label: id, text: '' };
            return { id, label: t.label, text: t.text + (filing && id === 'read' ? AI_READ_FILING : ''), ...(PASSWORD_LEVELS.includes(id) ? { password: true } : {}) };
          }),
        },
      } : {}),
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
    if (b.approve && (!Array.isArray(levels) || !levels.length || levels.length > CONSENT_LEVELS.length
      || new Set(levels).size !== levels.length || !levels.every((l) => typeof l === 'string' && CONSENT_LEVELS.includes(l)))) {
      return fail(res, 400, 'bad_request', NOT_SHIPPED);
    }
    // Is the connection to act as an AI user (§14.11)? Only an approval reads the key. TEXT first, then who sent it.
    let actAs = null;
    if (b.approve === true && Object.prototype.hasOwnProperty.call(b, 'actAs')) {
      const shaped = typeof b.actAs === 'string' && ACT_AS_RE.test(b.actAs) && Number(b.actAs) <= 127;
      if (!shaped || !rowIsSuperuser(user)) {
        await audit(req, 'consent_refused', { reason: shaped ? 'ai_user_not_superuser' : 'ai_user_shape', host });
        return fail(res, 403, 'ai_user_refused', AI_REFUSED);
      }
      actAs = Number(b.actAs);
    }
    // The write level: its own rules, each judged for what the value is before anything is compared.
    const wantsWrite = b.approve === true && levels.includes(mcpLevels.WRITE);
    if (wantsWrite) {
      if (!(mcpLevels.isShipped(mcpLevels.WRITE) && await writeOn(req.db) === true)) return fail(res, 400, 'write_off', WRITE_OFF);
      if (!levels.includes('read')) return fail(res, 400, 'bad_request', WRITE_NEEDS_READ);
      if (typeof b.password !== 'string' || !b.password) return fail(res, 400, 'password_required', WRITE_PASSWORD_ASK);
      if (b.password.length > DEV_PASSWORD_MAX) return fail(res, 400, 'bad_request', 'password is too long');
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
      if (out.reason === 'ai_user' || out.reason === 'approver_not_superuser') return fail(res, 403, 'ai_user_refused', AI_REFUSED);
      if (out.reason === 'ai_not_set_up') return fail(res, 409, 'ai_not_set_up', AI_NOT_SET_UP);
      return fail(res, 410, 'request_gone', GONE);
    };

    if (!b.approve) {
      const out = await tokens.declineRequest(req.db, { requestId: b.request, userId, host });
      if (!out.ok) return refused(out);
      await audit(req, 'consent_declined', { host });
      return res.json({ status: 'ok', redirectUrl: out.redirectUrl });
    }

    // The reset-address rule is about the mailbox of the connection's own user: not asked when that is an AI user.
    const inside = actAs === null ? await resetLandsInside(req.db, user) : false;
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
    //
    // With `write` ticked the password is in THIS request, whoever the person is (consent-dev's check, on its
    // budget): the row and the hash are read together and that row's version is what the service is handed.
    // It is the stronger proof, so the step-up is not asked for as well.
    let passwordVersion;
    if (wantsWrite) {
      const fresh = await personWithHash(req.db, { user: userId }, ['user', 'username', 'user_auth', 'password_version']);
      if (!fresh || !String(fresh.user_auth || '').startsWith('authorized')) return fail(res, 403, 'not_authorized', 'Your account may not connect an AI app.');
      const pw = await verifyOwnPassword(req, fresh, b.password);
      if (pw === 'limited') return fail(res, 429, 'slow_down', 'Too many tries. Wait 15 minutes.');
      if (pw !== 'ok') {
        await audit(req, 'consent_refused', { reason: 'bad_password', host });
        return fail(res, 403, 'bad_password', 'That is not your current password.');
      }
      passwordVersion = Number(fresh.password_version) || 0;
    } else {
      const needsStepup = rowIsSuperuser(user) && stepupEnabled();
      const elevated = elevatedVersion(req, userId, needsStepup);
      if (needsStepup && (elevated === null || elevated !== (Number(user.password_version) || 0))) {
        await audit(req, 'consent_refused', { reason: elevated === null ? 'no_elevation' : 'stale_elevation', host });
        return res.status(401).json({ error: 'Confirm your password to connect an AI app.', code: 'elevation_required' });
      }
      passwordVersion = needsStepup ? elevated : (Number.isInteger(req.auth.passwordVersion) ? req.auth.passwordVersion : 0);
    }

    const out = await tokens.approveRequest(req.db, { requestId: b.request, userId, host, levels, resetRiskAck: inside, passwordVersion, ...(actAs === null ? {} : { actAs }) });
    if (!out.ok) return refused(out);
    const g = {
      grantId: out.grantId, userId, username: user.username, email: user.email || null,
      clientId: shown.clientId, clientName: shown.clientName, redirectUri: shown.redirectUri, levels, host,
      ...(actAs === null ? {} : { actsAs: out.actsAs }),
    };
    await audit(req, 'consent_approved', {
      grant_id: g.grantId, client_id: g.clientId, redirect_uri: g.redirectUri, levels, reset_risk_ack: inside, host,
      ...(actAs === null ? {} : { acts_as_ai_user: actAs }),
    });
    // Post-commit, not awaited: a mail failure must not undo a connection.
    try { require('../services/mcpOauthNotice').notifyNewGrant(req.db, g); } catch (err) { console.error('[mcpOauth] new-connection email failed:', err && err.message); }
    return res.json({ status: 'ok', redirectUrl: out.redirectUrl });
  } catch (err) { next(err); }
});

// ── the developer level: tick, or tick again (P1c-3a) ───────────────────────
router.post('/api/mcp-oauth/consent-dev', staff, async (req, res, next) => {
  try {
    const gate = await consentGate(req, res);
    if (!gate) return;
    const { host, user } = gate;
    // Not shipped → inert: /consent's own answer for a level that has not shipped, and nothing else happens.
    if (!mcpLevels.isShipped(mcpLevels.DEV)) return fail(res, 400, 'bad_request', NOT_SHIPPED);
    const userId = user.user;
    if (!mcpLevels.mayHoldDev(user)) {
      await audit(req, 'dev_refused', { reason: 'not_allowed', host });
      return fail(res, 403, 'dev_not_allowed', 'Your account may not turn on the developer level.');
    }
    // A request value is checked for what it is before it is compared, bound or hashed.
    const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const grantId = b.grant;
    if (typeof grantId !== 'number' || !Number.isSafeInteger(grantId) || grantId < 1 || grantId > 2147483647) return fail(res, 400, 'bad_request', 'grant must be the connection\'s number');
    const password = b.password;
    if (typeof password !== 'string' || !password) return fail(res, 400, 'password_required', DEV_PASSWORD_ASK);
    if (password.length > DEV_PASSWORD_MAX) return fail(res, 400, 'bad_request', 'password is too long');

    // About the person, so nobody types a password to be told no.
    if (await resetLandsInside(req.db, user)) {
      await audit(req, 'dev_refused', { reason: 'reset_address', grant_id: grantId, host });
      return fail(res, 403, 'reset_address', DEV_RESET_FIX);
    }

    // The password, in THIS request — never a step-up made for something else (the header is not read).
    // The row and the hash are read together; that row's version is what tickDev is handed.
    const fresh = await personWithHash(req.db, { user: userId }, ['user', 'username', 'user_auth', 'password_version']);
    if (!fresh || !String(fresh.user_auth || '').startsWith('authorized')) return fail(res, 403, 'not_authorized', 'Your account may not connect an AI app.');
    const pw = await verifyOwnPassword(req, fresh, password);
    if (pw === 'limited') return fail(res, 429, 'slow_down', 'Too many tries. Wait 15 minutes.');
    if (pw !== 'ok') {
      await audit(req, 'dev_refused', { reason: 'bad_password', grant_id: grantId, host });
      return fail(res, 403, 'bad_password', 'That is not your current password.');
    }
    const passwordVersion = Number(fresh.password_version) || 0;

    // Only now the connection: nothing about one is said to a caller without the password.
    const mine = await tokens.ownGrant(req.db, grantId, userId);
    if (!mine) return fail(res, 404, 'not_found', NO_CONNECTION);   // someone else's reads the same as none
    if (mine.ended) return fail(res, 409, 'connection_ended', 'This connection has ended. Connect the AI app again, then turn the developer level on.');
    if (mine.lapsed) return fail(res, 409, 'connection_lapsed', DEV_LAPSED);
    if (mine.host !== host) return fail(res, 409, 'wrong_host', `This connection was made on ${mine.host}. Open YisraCase there.`);

    const out = await tokens.tickDev(req.db, { grantId, userId, host, passwordVersion });
    if (!out.ok) {
      await audit(req, 'dev_refused', { reason: out.reason, grant_id: grantId, host });
      if (out.reason === 'not_shipped') return fail(res, 400, 'bad_request', NOT_SHIPPED);
      if (out.reason === 'not_found') return fail(res, 404, 'not_found', NO_CONNECTION);
      if (out.reason === 'grant_revoked' || out.reason === 'jwt_version') return fail(res, 409, 'connection_ended', 'This connection has ended. Connect the AI app again, then turn the developer level on.');
      if (out.reason === 'grant_lapsed') return fail(res, 409, 'connection_lapsed', DEV_LAPSED);
      if (out.reason === 'host_mismatch') return fail(res, 409, 'wrong_host', 'This connection was made on another YisraCase address. Open YisraCase there.');
      if (out.reason === 'not_allowed') return fail(res, 403, 'dev_not_allowed', 'Your account may not turn on the developer level.');
      if (out.reason === 'password_changed') return fail(res, 403, 'sign_in_again', 'Your password has changed since you signed in. Sign out of YisraCase, sign in again, then try again.');
      return fail(res, 403, 'not_authorized', 'Your account may not connect an AI app.');
    }
    await audit(req, out.renewed ? 'dev_reticked' : 'dev_ticked', { grant_id: out.grantId, expires_at: out.expiresAt, client_id: mine.clientId, redirect_uri: mine.redirectUri, host });
    // Post-commit, not awaited: a mail failure must not undo the tick. A widening is told like a new connection (§5).
    try {
      require('../services/mcpOauthNotice').notifyNewGrant(req.db, {
        grantId: out.grantId, userId, username: user.username, email: user.email || null,
        clientId: mine.clientId, clientName: mine.clientName, redirectUri: mine.redirectUri, levels: [mcpLevels.DEV], host, widened: true,
      });
    } catch (err) { console.error('[mcpOauth] developer-level email failed:', err && err.message); }
    return res.json({ status: 'ok', grant: out.grantId, level: mcpLevels.DEV, expiresAt: out.expiresAt, renewed: out.renewed });
  } catch (err) { next(err); }
});

module.exports = router;
module.exports._test = { READ_FILING, READ_DRAFTS, AI_READ_FILING, LEVEL_TEXT, RESET_FIX, DEV_RESET_FIX, GONE, SIGN_IN_AGAIN, CONSENT_LEVELS, NOT_SHIPPED, WRITE_OFF, WRITE_NEEDS_READ, WRITE_PASSWORD_ASK, PASSWORD_LEVELS, AI_REFUSED, AI_NOT_SET_UP, AI_LEVEL_TEXT };
