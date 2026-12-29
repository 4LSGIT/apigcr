// tests/aiUserB1.routes.test.js
//
// AI user B1 — a connection that acts as an AI user opens no route that the
// same connection of a staff member who is neither a superuser nor an admin
// does not open (ref/MCP_OAUTH_DESIGN.md §14.11).
//
// Three parts:
//   1. the rule (lib/mcpGrantRule.js) is asked with the connection's levels,
//      the method and the path and with nothing about who the connection acts
//      as: this slice did not touch it, and its answer cannot differ;
//   2. a REAL request to every staff and superuser route of the app (routes/
//      mounted as server.js mounts them, on a stub database), once with the
//      token the /mcp gate mints for an AI user's connection and once with
//      the one it mints for a staff person's, at each set of levels an AI
//      user's connection can hold: wherever the person is refused (401 / 403)
//      the AI user is refused. Where the two answers differ at all the AI
//      user's is the refusal, and the routes are listed by name;
//   3. capabilities (lib/capabilities.js can): an AI user's token holds what a
//      person's token with the same roles holds and never more, whatever
//      roles it names, and is never a superuser.
//
// The tokens are minted by lib/mcpInternalToken.js from the identity
// lib/auth.mcp.js builds out of services/mcpOauthTokens.resolveAccess's
// answer: that answer for an AI user is held in tests/aiUserB1.tokens.test.js
// (scripted) and tests/aiUserB1.mysql.test.js (real engine).
//
// Only `//` comments in this file.
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'ai-user-b1-routes-test-secret';   // secret-scan: allow — a made-up test value

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

const catalog = require('../lib/routeCatalog');
const sensitivity = require('../lib/caseySensitivity');
const rule = require('../lib/mcpGrantRule');
const capabilities = require('../lib/capabilities');
const userKind = require('../lib/userKind');
const internalToken = require('../lib/mcpInternalToken');
const { isSuperuser } = require('../lib/auth.superuser');
const { AI_LEVELS } = require('../services/mcpOauthTokens');

const ROUTES = path.join(__dirname, '..', 'routes');
const at = (r) => `${r.method} ${r.path}`;

const dbStub = {
  query: async () => [[], []],
  execute: async () => [[], []],
  withTransaction: async (fn) => fn(dbStub),
  getConnection: async () => ({ query: async () => [[], []], execute: async () => [[], []], release() {}, destroy() {}, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {} }),
};

const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.db = dbStub; req.tenant = require('../lib/tenant').implicit(); next(); });
for (const f of fs.readdirSync(ROUTES).filter((n) => n.endsWith('.js')).sort()) app.use(require(path.join(ROUTES, f)));
app.use((err, _req, res, _next) => { res.status(500).json({ error: 'handler threw' }); });

const cat = catalog.catalogFor(app);
const rows = cat.rows;

// The identity lib/auth.mcp.js sets for a connection, for a person and for an AI user (roles as resolveAccess hands them on).
const identity = (userId, userType, levels, roles = ['staff']) => ({ type: 'jwt', userId, username: 'u' + userId, user_type: userType, user_auth: 'authorized', roles, mcpGrant: { id: 41, clientId: 3, levels } });
const PERSON = (levels) => internalToken.mint(identity(7, 1, levels));
const AI = (levels) => internalToken.mint(identity(9, 2, levels));

let server; let port;
beforeAll(async () => { server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r)); port = server.address().port; });
afterAll(() => new Promise((r) => server.close(r)));
beforeEach(() => { for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

function hit(method, urlPath, bearer, wait = 1500) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: { authorization: `Bearer ${bearer}` } },
      (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch (_) { json = null; } resolve({ status: res.statusCode, code: json && json.code }); }); });
    // a stream that stays open got past every gate: not a refusal
    req.setTimeout(wait, () => { req.destroy(); resolve({ status: 'open', code: null }); });
    req.on('error', () => resolve({ status: 'open', code: null }));
    req.end();
  });
}
function concrete(row) {
  const p = row.path.replace(/:[A-Za-z0-9_]+(\((?:[^()]|\([^()]*\))*\))?[?*+]?/g, '1').replace(/\*/g, 'x');
  return row.matches(p) ? p : null;
}
const refused = (r) => r.status === 401 || r.status === 403;

// The levels an AI user's connection can hold: each set of AI_LEVELS that an approval can make.
const LEVEL_SETS = [['read'], ['read', 'write']];

describe('the rule is asked nothing about who the connection acts as', () => {
  test('the sets of levels swept below are exactly what such a connection can hold', () => {
    expect([...AI_LEVELS]).toEqual(['read', 'write']);
    expect(LEVEL_SETS.every((s) => s.every((l) => AI_LEVELS.includes(l)))).toBe(true);
  });

  test('grantMayCall takes the levels, the method, the path and the catalog — and lib/mcpGrantRule.js names no kind of user', () => {
    expect(rule.grantMayCall.length).toBe(4);
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'mcpGrantRule.js'), 'utf8');
    expect(src).not.toMatch(/user_type|userKind|isAi|approved_by|approvedBy/);
    // and the claim a token carries is the grant's id and levels, nothing else: the same for both
    const claimOf = (t) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()).mcp_grant;
    expect(claimOf(AI(['read', 'write']))).toEqual(claimOf(PERSON(['read', 'write'])));
    expect(claimOf(AI(['read']))).toEqual({ id: 41, levels: ['read'] });
  });

  test('the token minted for an AI user says so and carries its own roles: staff, never su', () => {
    const p = JSON.parse(Buffer.from(AI(['read']).split('.')[1], 'base64url').toString());
    expect([p.sub, p.user_type, p.roles, p.aud]).toEqual([9, 2, ['staff'], 'staff']);
    expect(userKind.isAi({ user_type: p.user_type })).toBe(true);
  });
});

describe('a real request to every staff and superuser route, as an AI user\'s connection and as a staff person\'s', () => {
  const targets = [];
  for (const r of rows.filter((row) => sensitivity.STAFF_CLASSES.has(row.authClass))) {
    const p = concrete(r);
    if (!p) continue;
    if (r.method === '_ALL') { for (const m of ['GET', 'POST']) targets.push({ r: { ...r, method: m }, p }); continue; }
    if (catalog.findRoute(cat, r.method, p) === r) targets.push({ r, p });
  }

  test.each(LEVEL_SETS.map((s) => [s.join(' + '), s]))('levels %s: wherever the person is refused the AI user is refused; no route is open to the AI user alone', async (_, levels) => {
    expect(targets.length).toBeGreaterThan(600);
    const person = PERSON(levels); const ai = AI(levels);
    const opensToAiAlone = []; const differs = []; let bothPast = 0; let ruleOpen = 0;
    let i = 0;
    const worker = async () => {
      while (i < targets.length) {
        const x = targets[i++];
        const open = rule.grantMayCall(levels, x.r.method, x.p, cat).ok === true;
        if (open) ruleOpen++;
        const [a, b] = await Promise.all([hit(x.r.method, x.p, person), hit(x.r.method, x.p, ai)]);
        // the rule refuses at the gate for both alike
        if (!open && !(a.code === 'mcp_grant_refused' && b.code === 'mcp_grant_refused' && a.status === 403 && b.status === 403)) differs.push(`${at(x.r)}: rule closed, person ${a.status} ${a.code}, AI ${b.status} ${b.code}`);
        if (refused(a) && !refused(b)) opensToAiAlone.push(`${at(x.r)}: person ${a.status}, AI ${b.status}`);
        else if (refused(a) !== refused(b) || (open && a.status !== b.status)) differs.push(`${at(x.r)}: person ${a.status}, AI ${b.status}`);
        if (!refused(a) && !refused(b)) bothPast++;
      }
    };
    await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
    expect(opensToAiAlone).toEqual([]);
    // Where the answers differ at all, the AI user's is the stricter one — by name. On this stub database
    // (every read answers no rows) none does: the refusals A1 made for an AI user are judged on rows.
    expect(differs.sort()).toEqual([]);
    expect(ruleOpen).toBeGreaterThan(100);
    expect(bothPast).toBeGreaterThan(100);       // the sweep reached handlers: it is not 403s compared with 403s
    expect(bothPast).toBeLessThanOrEqual(ruleOpen);
  }, 180000);
});

describe('the control: the sweep sees a route that opens to one token alone', () => {
  test('a token that names the admin role (which resolveAccess never hands on for an AI user) gets past a capability check the staff person does not', async () => {
    const levels = ['read'];
    const person = PERSON(levels);
    const withAdmin = internalToken.mint(identity(9, 2, levels, ['staff', 'admin']));
    const targets = rows.filter((r) => r.authClass === 'staff:can' && r.method === 'GET').map((r) => ({ r, p: concrete(r) }))
      .filter((x) => x.p && catalog.findRoute(cat, 'GET', x.p) === x.r && rule.grantMayCall(levels, 'GET', x.p, cat).ok === true);
    expect(targets.length).toBeGreaterThan(5);
    const alone = [];
    for (const x of targets) {
      const [a, b] = await Promise.all([hit('GET', x.p, person), hit('GET', x.p, withAdmin)]);
      if (refused(a) && !refused(b)) alone.push(at(x.r));
    }
    expect(alone.length).toBeGreaterThan(0);
  }, 60000);
});

describe('capabilities', () => {
  const CAPS = Object.keys(capabilities.CAPABILITIES);
  const auth = (userType, roles) => ({ type: 'jwt', userId: 9, user_type: userType, roles });
  const subsets = (list) => list.reduce((acc, r) => acc.concat(acc.map((s) => [...s, r])), [[]]);

  test('an AI user\'s own roles (staff; nothing it is refused) hold exactly what a person with those roles holds', () => {
    expect(CAPS.length).toBeGreaterThan(5);
    const mayHold = capabilities.ROLE_MEMBERS.filter((r) => !userKind.AI_REFUSED_ROLES.includes(r));
    expect(mayHold).toEqual(['staff', 'automation']);
    for (const roles of subsets(mayHold)) {
      for (const cap of CAPS) expect([roles.join(','), cap, capabilities.can(auth(2, roles), cap)]).toEqual([roles.join(','), cap, capabilities.can(auth(1, roles), cap)]);
    }
    expect(CAPS.filter((c) => capabilities.can(auth(2, ['staff']), c))).toEqual(CAPS.filter((c) => capabilities.ROLE_CAPS.staff.includes(c)));
  });

  test('whatever roles its token names, it never holds a capability a person with those roles lacks, and is never a superuser', () => {
    let narrower = 0;
    for (const roles of subsets(capabilities.ROLE_MEMBERS)) {
      const ai = auth(2, roles); const person = auth(1, roles);
      for (const cap of CAPS) {
        const [a, p] = [capabilities.can(ai, cap), capabilities.can(person, cap)];
        expect([roles.join(','), cap, a && !p]).toEqual([roles.join(','), cap, false]);
        if (p && !a) narrower++;
      }
      expect([roles.join(','), isSuperuser(ai)]).toEqual([roles.join(','), false]);
    }
    expect(narrower).toBeGreaterThan(0);   // su and it open nothing for it
    expect(isSuperuser(auth(1, ['su']))).toBe(true);
  });
});
