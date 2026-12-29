// routes/api.mcpOauthConnections.js
//
/**
 * MCP OAuth P1a-4b — the connections page's routes
 * (ref/MCP_OAUTH_DESIGN.md §7.5, §12). Pane: public/mcpConnections.html.
 *
 *   GET  /api/mcp-oauth/connections            one's own AI-app connections, and
 *                                              those one approved for an AI user
 *                                              (ref/MCP_OAUTH_DESIGN.md §14.11);
 *                                              ?all=1 — everyone's (superuser)
 *   POST /api/mcp-oauth/connections/:id/revoke end one — one's own, one that one
 *                                              approved for an AI user, or anyone's
 *                                              for a stepped-up superuser
 *   PUT  /api/mcp-oauth/settings               the switch and the two approved
 *                                              lists (stepped-up superuser)
 *   POST /api/mcp-oauth/connections/:id/levels/:level/remove
 *                                              narrow one's OWN connection by a
 *                                              level (`dev` or `write`; 404 for
 *                                              any other, and were the level not
 *                                              a shipped one). No
 *                                              password: taking access away is
 *                                              always safe. Turning `dev` back on
 *                                              is consent-dev's, with the password
 *                                              (routes/api.mcpOauthConsent.js);
 *                                              `write` comes back only by connecting
 *                                              the app again and ticking it.
 *
 * WHO: a real staff login only. The gate takes no machine key
 * (requireAuth staff, no allowApiKey); pageGate refuses View-as and re-reads
 * the users row, so "superuser" is what the row says NOW, not what the token
 * said at sign-in. A grant's own token never reaches here (it is not a JWT).
 *
 * THESE ROUTES ANSWER WHATEVER `mcp_oauth_enabled` SAYS — unlike the consent
 * routes, which are 404 while it is off. Ending a connection is always safe
 * and must work after the connector is turned off; and this page is where a
 * superuser turns it on.
 *
 * THE SETTINGS are registered `edit: 'console'` (lib/settingsRegistry.js): the
 * general settings route refuses them to everyone, including every holder of
 * `system.settings`. This route is their one editor in the app — a superuser,
 * with the password step-up, each change audited and versioned. From here the
 * switch goes to off or superusers-only; "all staff" is not offered until the
 * consent route asks staff for their password (§12).
 *
 * Step-up: a 401 with code `elevation_required` is the shell's cue to ask for
 * the password and replay. No other 401 is sent — the shell reads one as an
 * expired login.
 *
 * Closed to Casey: every path under /api/mcp-oauth/ (lib/caseySensitivity.js).
 */
'use strict';

const express = require('express');
const router = express.Router();

const requireAuth = require('../lib/auth.requireAuth');
const { makeLimiter, getClientIp, tenantKey } = require('../lib/rateLimiter');
const { auditAdminAction, rowIsSuperuser, stepupEnabled, verifyElevationToken } = require('../lib/auth.superuser');
const clients = require('../lib/mcpOauthClients');
const svc = require('../services/mcpOauthService');
const tokens = require('../services/mcpOauthTokens');
const { appHostOf } = require('./mcpOauth');
const mcpLevels = require('../lib/mcpLevels');   // asked through the module object, never copied (its header says why)

// The levels a person may take off a connection here. `read` is not one: a connection with no level is ended, not narrowed.
const NARROWABLE = Object.freeze([mcpLevels.DEV, mcpLevels.WRITE]);

const staff = requireAuth({ audience: 'staff' });

// Per person: the page is a list and the odd click.
const pageLimited = makeLimiter(60 * 1000, 60);

const ID_RE = /^[1-9]\d{0,8}$/;
const LIST_MAX_ENTRIES = 50;   // lib/mcpOauthClients: the registry's own cap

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

const SETTING_KEYS = new Map([['mode', svc.MODE_SETTING], ['redirectUris', svc.REDIRECTS_SETTING], ['clientHosts', svc.HOSTS_SETTING]]);

/** Shared front of the three routes. → { user, superuser } | null (answered). `user` is the fresh row. */
async function pageGate(req, res) {
  res.set('Cache-Control', 'no-store');
  if (!appHostOf(req)) { res.status(404).json({ status: 'error', message: 'Not Found' }); return null; }
  const a = req.auth || {};
  if (a.type !== 'jwt' || !Number.isInteger(a.userId)) { fail(res, 403, 'login_required', 'Sign in to YisraCase as yourself.'); return null; }
  if (a.viewAs || a.impersonator) { fail(res, 403, 'not_as_someone_else', 'AI connections cannot be managed while you are viewing as someone else. Sign in as yourself.'); return null; }
  if (pageLimited(tenantKey(req, `mcp-connections-${a.userId}`))) { fail(res, 429, 'slow_down', 'Too many tries. Wait a minute.'); return null; }
  const [[user]] = await req.db.query('SELECT user, username, user_auth, roles, user_type FROM users WHERE user = ?', [a.userId]);
  if (!user || !String(user.user_auth || '').startsWith('authorized')) { fail(res, 403, 'not_authorized', 'Your account may not manage AI connections.'); return null; }
  return { user, superuser: rowIsSuperuser(user) };
}

/** The password step-up, for what only a superuser may do here. → true | false (answered). */
async function steppedUp(req, res, what) {
  if (!stepupEnabled() || verifyElevationToken(req.headers['x-su-elevation'], req.auth.userId, req.tenant)) return true;
  await audit(req, 'connections_refused', { reason: 'no_elevation', what });
  res.status(401).json({ error: 'Confirm your password to continue.', code: 'elevation_required' });
  return false;
}

router.get('/api/mcp-oauth/connections', staff, async (req, res, next) => {
  try {
    const gate = await pageGate(req, res);
    if (!gate) return;
    const everyone = req.query.all === '1';
    if (everyone && !gate.superuser) return fail(res, 403, 'superuser_only', 'Only a superuser may see everyone\'s AI connections.');
    const connections = await tokens.listGrants(req.db, everyone ? null : gate.user.user);
    const out = {
      status: 'ok',
      // mayHoldDev: the page draws the developer level's controls only on this word — the server's, from the row read now.
      me: { userId: gate.user.user, superuser: gate.superuser, mayHoldDev: mcpLevels.isShipped(mcpLevels.DEV) && mcpLevels.mayHoldDev(gate.user) },
      everyone,
      connections,
      capped: connections.capped === true || connections.length >= tokens.LIST_MAX,   // the service says when its LIMIT cut rows before it filtered one's own list
      endedDays: tokens.LIST_ENDED_DAYS,
      idleDays: tokens.REFRESH_IDLE_DAYS,
      devDays: tokens.DEV_DAYS,
      // Is the firm's switch for the `write` level on NOW? The page says so beside a connection that holds the
      // level — so the setting is read only when a listed connection does.
      writeEnabled: mcpLevels.isShipped(mcpLevels.WRITE) && connections.some((c) => c.levels.some((l) => l.level === mcpLevels.WRITE)) && await svc.writeEnabled(req.db) === true,
    };
    if (gate.superuser) {
      out.settings = {
        ...(await svc.readSettingsView(req.db)),
        modes: svc.PAGE_MODES,
        defaultRedirectUris: clients.DEFAULT_REDIRECT_URIS,
        defaultClientHosts: clients.DEFAULT_CLIENT_HOSTS,
        maxEntries: LIST_MAX_ENTRIES,
      };
    }
    return res.json(out);
  } catch (err) { return next(err); }
});

router.post('/api/mcp-oauth/connections/:id/revoke', staff, async (req, res, next) => {
  try {
    const gate = await pageGate(req, res);
    if (!gate) return;
    if (!ID_RE.test(req.params.id)) return fail(res, 404, 'not_found', 'No such connection.');
    const grantId = Number(req.params.id);
    // Whose it is decides whether the step-up is owed; asked without a lock, decided again under one (revokeOne).
    // The row is read whole: a connection that acts as an AI user is its approver's to end, and no statement
    // here names that column (services/mcpOauthTokens.js approverOf).
    const [[row]] = await req.db.query('SELECT * FROM mcp_grants WHERE id = ?', [grantId]);
    const mine = !!row && (row.user_id === gate.user.user || tokens.approverOf(row) === gate.user.user);
    if (!row || (!mine && !gate.superuser)) return fail(res, 404, 'not_found', 'No such connection.');
    if (!mine && !(await steppedUp(req, res, 'revoke'))) return;
    const r = await tokens.revokeOne(req.db, grantId, { userId: gate.user.user, any: !mine && gate.superuser });
    if (!r.ok) return fail(res, 404, 'not_found', 'No such connection.');
    if (!r.already) await audit(req, 'grant_revoked', { grant: r.grantId, user: r.userId, reason: mine ? 'user' : 'admin' });
    return res.json({ status: 'ok', id: r.grantId, already: r.already });
  } catch (err) { return next(err); }
});

// Narrow one's own connection. req.params are text; the level is matched against a fixed list.
router.post('/api/mcp-oauth/connections/:id/levels/:level/remove', staff, async (req, res, next) => {
  try {
    const gate = await pageGate(req, res);
    if (!gate) return;
    const level = NARROWABLE.find((l) => l === req.params.level);
    if (!level || !mcpLevels.isShipped(level) || !ID_RE.test(req.params.id)) return fail(res, 404, 'not_found', 'No such connection or level.');
    const r = await tokens.removeLevel(req.db, { grantId: Number(req.params.id), userId: gate.user.user, level });
    if (!r.ok) return fail(res, 404, 'not_found', 'No such connection or level.');
    if (!r.already) await audit(req, 'level_removed', { grant: r.grantId, level });
    return res.json({ status: 'ok', id: r.grantId, level, already: r.already });
  } catch (err) { return next(err); }
});

// One setting per request. `value`: the switch — '0' | 'su'; a list — an array
// of strings (stored as JSON), or null for the shipped defaults (stored blank).
router.put('/api/mcp-oauth/settings', staff, async (req, res, next) => {
  try {
    const gate = await pageGate(req, res);
    if (!gate) return;
    if (!gate.superuser) return fail(res, 403, 'superuser_only', 'Only a superuser may change the AI connector\'s settings.');
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const key = SETTING_KEYS.get(body.setting);   // a Map: 'constructor' and '__proto__' name nothing
    if (!key) return fail(res, 400, 'bad_setting', 'setting must be mode, redirectUris or clientHosts.');
    let value;
    if (key === svc.MODE_SETTING) {
      if (typeof body.value !== 'string') return fail(res, 400, 'bad_value', 'The value must be text.');
      value = body.value;
    } else if (body.value === null) {
      value = '';
    } else {
      const v = body.value;
      if (!Array.isArray(v) || v.length > LIST_MAX_ENTRIES || v.some((e) => typeof e !== 'string' || e.length > 600)) {
        return fail(res, 400, 'bad_value', `The value must be a list of at most ${LIST_MAX_ENTRIES} addresses, or null for the defaults.`);
      }
      value = JSON.stringify(v);
    }
    // Judged before the password is asked for: a value that cannot be stored is refused at once.
    const check = svc.checkSetting(key, value);
    if (check !== true) {
      await audit(req, 'setting_refused', { setting: key, reason: check });
      return fail(res, 400, 'bad_value', check);
    }
    if (!(await steppedUp(req, res, 'settings'))) return;
    const r = await svc.writeSetting(req.db, key, value, gate.user.user);
    if (!r.ok) {
      await audit(req, 'setting_refused', { setting: key, reason: r.message });
      return fail(res, 400, 'bad_value', r.message);
    }
    if (r.changed) await audit(req, 'setting_changed', { setting: key, from: r.was, to: value });
    return res.json({ status: 'ok', changed: r.changed, settings: await svc.readSettingsView(req.db) });
  } catch (err) { return next(err); }
});

module.exports = router;
