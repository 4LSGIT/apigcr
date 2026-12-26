// lib/auth.requireAuth.js
//
// Unified auth middleware factory — Client Portal Slice 1.
//
//   requireAuth({ audience, roles, can, allowApiKey }) → Express middleware
//
//   audience:    'contact' | 'staff'   (required)
//   roles:       string[]              staff only; default []. Non-empty ⇒
//                                      caller must hold ≥1 listed role
//                                      ('it' bypasses the role check —
//                                      ONLY the role check, never the
//                                      audience gate).
//   can:         string                staff only. A lib/capabilities name;
//                                      caller must pass can(req.auth, cap)
//                                      (access-control arc A1). Unknown
//                                      name, or roles AND can together,
//                                      throws at mount time.
//   allowApiKey: boolean               staff only; default false. When true,
//                                      an x-api-key header delegates
//                                      wholesale to lib/auth.jwtOrApiKey.
//                                      api_key callers skip ROLE gates; on
//                                      a can gate a NULL-scopes key passes
//                                      (machine trust) and a scoped key
//                                      passes only if its scopes name the
//                                      capability (access-control B2).
//
// MOUNTING STATUS: the CONTACT path serves the portal routes. The STAFF
// path is mounted route by route as staff routes leave jwtOrApiKey (phased
// coexistence): routes/api.appSettings.js, api.calendarTypesAdmin.js,
// api.contactRoles.js (the role-type writes), api.entitlements.js,
// api.fieldDefs.js, api.hooks.js, api.pages.js, api.pipelineAdmin.js and
// api.uiConfig.js as of 2026-10-18 —
// `grep -l "requireAuth(" routes/*.js` for the current set; every other
// staff route is still on jwtOrApiKey. The staff path deliberately mirrors
// jwtOrApiKey's JWT semantics exactly and writes the SAME jwt_api_audit_log
// rows via the reused logJwtApiAttempt — a route migrated to requireAuth
// must not vanish from the audit trail.
//
// Design note: opts.audience is a switch, not a boolean — future audiences
// (e.g. a referral-partner portal) slot in as new cases without reshaping
// the opts.
//
// CONTACT path per request:
//   1. res.on('finish') hook installed FIRST → one portal_access_log row per
//      request (even failures). contact_id filled once known; case_id from
//      req.portalCaseId (S2 hook — nothing sets it yet); event from
//      req.portalLogEvent (routes may set it, e.g. logout).
//   2. Bearer JWT, aud === 'contact', integer sub.
//   3. Global kill switch: app_settings.portal_live — '0' means the portal
//      is DOWN (uniform 401 here; the login endpoints give a friendly 503).
//      Absent or anything else = live: the switch postdates the portal, so
//      a missing row must never take it down (fail-open).
//   4. One indexed contacts read: portal_enabled must be 1 and token ver
//      must equal portal_session_version (bump = all-device revoke).
//   5. req.auth = { type: 'portal', contactId }.
//   EVERY failure → uniform 401 { error: 'Unauthorized' } — no branch
//   distinguishability (no oracle for token-vs-disabled-vs-revoked-vs-down).
//   Portal requests are logged to portal_access_log, NOT jwt_api_audit_log.

'use strict';

const jwt = require('jsonwebtoken');
const tokenTenant = require('./tokenTenant');
const jwtOrApiKey = require('./auth.jwtOrApiKey');
const { logJwtApiAttempt } = jwtOrApiKey;
const { getClientIp } = require('./rateLimiter');
const { getSetting } = require('../services/settingsService');
const { CAPABILITIES, can } = require('./capabilities');
const { actorFromPayload, auditIdentity, isViewAsPayload, rejectReadonlyViewAsWrite } = require('./auth.impersonation');
const { judgeGrantToken, grantRoles } = require('./mcpGrantRule');
const grantContext = require('./mcpGrantContext');
const codeRunGate = require('./codeRunGate');

// ── global portal kill switch ───────────────────────────────────────────────
// app_settings.portal_live: '0' = portal down; absent/'1'/anything else =
// live (fail-open — see doc above). Lives HERE (not portalAuthService) to
// avoid a require cycle: portalAuthService already requires this module for
// _insertPortalAccessLog. portal.auth.js imports it for the login gates so
// there is exactly ONE reading of the switch.

const PORTAL_LIVE_KEY = 'portal_live';

async function isPortalLive(db) {
  const v = await getSetting(db, PORTAL_LIVE_KEY);
  return v === null || String(v).trim() !== '0';
}

// ── portal access log (fire-and-forget) ─────────────────────────────────────

function insertPortalAccessLog(db, row) {
  // Returns the promise (testability) but self-catches — callers never await.
  return db.query(
    `INSERT INTO portal_access_log
       (contact_id, case_id, route, method, status, event, meta, ip)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.contact_id ?? null,
      row.case_id ?? null,
      row.route,
      row.method ?? '',
      row.status ?? null,
      row.event ?? null,
      row.meta != null ? JSON.stringify(row.meta) : null,
      row.ip ?? null,
    ]
  ).catch(err => console.error('[portal] access log insert failed:', err.message));
}

// ── contact path ────────────────────────────────────────────────────────────

function contactMiddleware(req, res, next) {
  // 1. Log hook FIRST — installed before any check so failures log too.
  const logRef = { contactId: null };
  res.on('finish', () => {
    insertPortalAccessLog(req.db, {
      contact_id: logRef.contactId,
      case_id: req.portalCaseId || null,        // S2 hook — unset this slice
      route: req.originalUrl,
      method: req.method,
      status: res.statusCode,
      event: req.portalLogEvent || null,        // routes may set (e.g. logout)
      ip: getClientIp(req),
    });
  });

  const fail = () => res.status(401).json({ error: 'Unauthorized' });

  (async () => {
    // 2. Bearer JWT with contact audience.
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return fail();

    let payload;
    try {
      payload = jwt.verify(authHeader.slice(7), process.env.JWT_SECRET);
    } catch (_) {
      return fail();
    }
    // T6: another tenant's token is an invalid token here.
    if (!tokenTenant.checkRequest(payload, req)) return fail();
    if (payload.aud !== 'contact' || !Number.isInteger(payload.sub)) return fail();

    // 3. Global kill switch — after token checks (junk requests never cost
    //    the extra read), before the contacts read. Uniform 401.
    if (!(await isPortalLive(req.db))) return fail();

    // 4. Enabled + session-version check (one indexed PK read).
    const [[contact]] = await req.db.query(
      'SELECT portal_enabled, portal_session_version FROM contacts WHERE contact_id = ?',
      [payload.sub]
    );
    if (!contact) return fail();
    if (contact.portal_enabled !== 1) return fail();
    if (payload.ver !== contact.portal_session_version) return fail();

    // 5. Success.
    req.auth = { type: 'portal', contactId: payload.sub };
    logRef.contactId = payload.sub;
    next();
  })().catch(err => {
    // DB error etc. — same uniform 401 (a distinguishable 500 here would be
    // a partial oracle and leaks nothing useful to a legitimate client).
    console.error('[portal] requireAuth(contact) error:', err.message);
    fail();
  });
}

// ── staff path ──────────────────────────────────────────────────────────────

function roleCheckPasses(roles, required) {
  if (!required.length) return true;
  if (roles.includes('it')) return true;           // bypasses ONLY the role check
  return required.some(r => roles.includes(r));
}

function makeStaffMiddleware(opts) {
  // Config errors, not request errors — fail at mount time, loudly (same
  // convention as the unknown-audience throw in the factory).
  if (opts.can !== undefined) {
    if (!Object.prototype.hasOwnProperty.call(CAPABILITIES, opts.can)) {
      throw new Error(`requireAuth: unknown capability ${JSON.stringify(opts.can)}`);
    }
    if (opts.roles !== undefined) {
      throw new Error('requireAuth: pass roles OR can, not both');
    }
  }
  const required = Array.isArray(opts.roles) ? opts.roles : [];
  const cap = opts.can;
  const allowApiKey = !!opts.allowApiKey;

  // The one authz gate: capability (lib/capabilities can()) when `can` is
  // set, else the literal-role gate.
  const gatePasses = auth => (cap !== undefined
    ? can(auth, cap)
    : roleCheckPasses(Array.isArray(auth?.roles) ? auth.roles : [], required));

  function staffAuth(req, res, next) {
    // 1. API-key delegation — wholesale to jwtOrApiKey (its own audit rows,
    //    dual-slot internal key, external api_keys, refresh-on-miss, and its
    //    JWT fallthrough all apply unchanged).
    if (allowApiKey && req.headers['x-api-key']) {
      // A capability gate judges a SCOPED machine key by its capability
      // scopes (can()), not by route scopes — tell jwtOrApiKey to skip its
      // route check (access-control B2). Roles gates leave it on.
      if (cap !== undefined) req._keyCapabilityGate = cap;
      return jwtOrApiKey(req, res, () => {
        if (req.auth?.type === 'api_key') {
          // Machine keys skip ROLE gates (they hold no roles). On a can gate,
          // can() passes a NULL-scopes key (Q3 machine trust) and a scoped
          // key only when its scopes name the capability.
          if (cap !== undefined && !can(req.auth, cap)) {
            logJwtApiAttempt(req, 'api_key', req.auth.key_label, 'forbidden_scope');
            return res.status(403).json({ error: 'Forbidden', missingCapability: cap });
          }
          return next();
        }
        // jwtOrApiKey fell through to its JWT branch (unrecognized key +
        // Bearer header) and authenticated a staff JWT — req.auth.roles is
        // present via the D3 change. Apply the role/capability gate.
        if (!gatePasses(req.auth)) {
          return res.status(403).json({ error: 'Forbidden' });
        }
        next();
      });
    }

    // 2. Bearer JWT — mirrors jwtOrApiKey's JWT branch semantics exactly,
    //    including identical jwt_api_audit_log rows via the shared logger.
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        logJwtApiAttempt(req, 'none', null, 'unauthorized');
        return res.status(401).json({ error: 'Unauthorized' });
      }

      let payload;
      try {
        payload = jwt.verify(authHeader.slice(7), process.env.JWT_SECRET);
        // T6: another tenant's token is answered exactly as a bad signature.
        if (!tokenTenant.checkRequest(payload, req)) throw new Error('tenant');
      } catch (_) {
        logJwtApiAttempt(req, 'none', null, 'invalid_token');
        return res.status(401).json({ error: 'Invalid token or API key' });
      }

      // Audience guard — same as jwtOrApiKey's D1 guard: legacy no-aud
      // tokens pass, aud:"staff" passes, anything else (portal) rejected.
      if (payload.aud && payload.aud !== 'staff') {
        { const who = auditIdentity(payload); logJwtApiAttempt(req, who.authType, who.username, 'unauthorized'); }
        return res.status(401).json({ error: 'Unauthorized' });
      }

      if (!payload.sub || !payload.user_auth || !payload.user_auth.startsWith('authorized')) {
        { const who = auditIdentity(payload); logJwtApiAttempt(req, who.authType, who.username, 'unauthorized'); }
        return res.status(401).json({ error: 'Unauthorized' });
      }

      if (process.env.JWT_VERSION && payload.ver !== parseInt(process.env.JWT_VERSION)) {
        { const who = auditIdentity(payload); logJwtApiAttempt(req, who.authType, who.username, 'unauthorized'); }
        return res.status(401).json({ error: 'Token expired (version mismatch)' });
      }

      if (rejectReadonlyViewAsWrite(req, res, payload, logJwtApiAttempt)) return;

      // A connected AI app's token (MCP OAuth P1b-2): the grant rule decides, here
      // as in the tool layer, and the token acts without the superuser role —
      // BEFORE the capability gate below, which judges the roles it leaves.
      const mcp = judgeGrantToken(req, res, payload, logJwtApiAttempt);
      if (mcp && mcp.refused) return;

      const roles = mcp ? grantRoles(payload.roles) : (Array.isArray(payload.roles) ? payload.roles : []);
      const impersonator = actorFromPayload(payload);

      // jwtOrApiKey's req.auth shape + roles — built before the gate so
      // can() judges exactly what the route will see.
      const auth = {
        type: 'jwt',
        userId: payload.sub,
        username: payload.username,
        user_type: payload.user_type,
        user_auth: payload.user_auth,
        roles,
        ...(mcp ? { mcpGrant: mcp.grant } : {}),
        ...(impersonator ? { impersonator } : {}),
        ...(isViewAsPayload(payload) ? { viewAs: true } : {}),
        // Which password this sign-in was checked against (routes/auth.login.js); absent on a
        // token from before the claim. Read by the AI-app consent only.
        ...(Number.isInteger(payload.pwv) ? { passwordVersion: payload.pwv } : {}),
      };

      // 3. Role/capability gate — AFTER the audience/auth gates. Legacy
      //    tokens without a roles claim ⇒ [] ⇒ fail closed on roles-required
      //    routes (a can gate still honours the legacy SU string until A2).
      //    403 (authz failure, matching auth.superuser's status choice) vs
      //    the 401s above (authn failures).
      if (!gatePasses(auth)) {
        { const who = auditIdentity(payload); logJwtApiAttempt(req, who.authType, who.username, 'unauthorized'); }
        return res.status(403).json({ error: 'Forbidden' });
      }

      // 4. Success.
      const proceed = () => {
        req.auth = auth;
        const who = auditIdentity(payload);
        logJwtApiAttempt(req, who.authType, who.username, 'authorized');
        // The rest of a connection's request runs in the grant's context (lib/mcpGrantContext.js).
        if (mcp) grantContext.run(mcp.grant, next); else next();
      };
      // A sealed code run's request (lib/codeRunGate.js): the run it names must be this
      // person's, sealed and live — the same question jwtOrApiKey asks. judge() answers
      // its own refusal and never rejects. Untagged: straight on, as before.
      if (!codeRunGate.tagged(req)) return proceed();
      return void codeRunGate.judge(req, res, payload, logJwtApiAttempt).then((ok) => { if (ok) proceed(); });
    } catch (err) {
      console.error('[requireAuth] staff path error:', err.message);
      logJwtApiAttempt(req, 'none', null, 'invalid_token');
      return res.status(401).json({ error: 'Unauthorized' });
    }
  }
  // Casey v2 S0 (lib/routeCatalog.js): what this gate enforces, readable from
  // the route stack. Describes the gate; changes nothing about it.
  staffAuth.authMeta = Object.freeze({ kind: 'staff', can: cap ?? null, roles: Object.freeze([...required]), allowApiKey });
  // It calls codeRunGate.judge on its token branch (above); see the mark's reader, lib/codeRunGate.js.
  staffAuth.judgesCodeRun = true;
  return staffAuth;
}

// ── factory ─────────────────────────────────────────────────────────────────

function requireAuth(opts = {}) {
  switch (opts.audience) {
    case 'contact':
      return contactMiddleware;
    case 'staff':
      return makeStaffMiddleware(opts);
    default:
      // Config error, not a request error — fail at mount time, loudly.
      throw new Error(`requireAuth: unknown audience ${JSON.stringify(opts.audience)}`);
  }
}

// Casey v2 S0 (lib/routeCatalog.js): the portal gate, readable from the stack.
contactMiddleware.authMeta = Object.freeze({ kind: 'portal' });

module.exports = requireAuth;
module.exports._insertPortalAccessLog = insertPortalAccessLog; // shared with portalAuthService
module.exports.isPortalLive = isPortalLive;       // shared with portal.auth.js login gates
module.exports.PORTAL_LIVE_KEY = PORTAL_LIVE_KEY;
