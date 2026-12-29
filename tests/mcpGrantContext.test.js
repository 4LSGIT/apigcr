// tests/mcpGrantContext.test.js
//
/**
 * MCP OAuth P1b-3 — under a connected AI app's grant, the superuser role read
 * from the users ROW counts for nothing (lib/mcpGrantContext.js;
 * ref/MCP_OAUTH_DESIGN.md §4.2, §12 P1b-3).
 *
 * The staff gates take `su` off a grant token's roles (P1b-2). The mail,
 * phone and comms-archive services do not look at the token: they read the
 * role from the users row by user id. This suite drives a SUPERUSER's grant:
 *   1. the context itself — entered by both gates, alive for the whole
 *      request, absent outside it;
 *   2. the one row check everything calls (mailboxService.isSuperuser) and
 *      what is built on it (getAccess, the comms-archive gates), with a users
 *      row that IS a superuser;
 *   3. every read a grant can reach, on the real routes: with an ordinary
 *      superuser token the row check runs on a couple of dozen of them (the
 *      control); with the same person's grant token it never runs, on any.
 *   4. the same for every change a grant holding `write` can reach (P3,
 *      WRITE_ALLOW), each sent with an empty body.
 *
 * The users row here is the stub's; tokens are signed by the test.
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'mcp-grant-context-test-secret';

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

const catalog = require('../lib/routeCatalog');
const sensitivity = require('../lib/caseySensitivity');
const { grantMayCall } = require('../lib/mcpGrantRule');
const grantContext = require('../lib/mcpGrantContext');
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const requireAuth = require('../lib/auth.requireAuth');
const mbx = require('../services/mailboxService');
const archiveAdmin = require('../services/commsArchiveAdmin');

const ROUTES = path.join(__dirname, '..', 'routes');
const SU_ROW_SQL = 'SELECT user_auth, roles, user_type FROM users WHERE user = ? LIMIT 1';   // mailboxService.isSuperuser's read
const GRANT = { id: 41, levels: ['read'] };

// a database in which user 6 IS a superuser (and an attorney is not asked for: roles hold only su)
const seen = [];
const dbStub = {
  query: async (sql, params) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    seen.push(s);
    if (s === SU_ROW_SQL) return [[{ user_auth: 'authorized', roles: 'staff,su' }], []];
    if (s === 'SELECT roles, user_type FROM users WHERE user = ? LIMIT 1') return [[{ roles: 'staff,su' }], []];
    void params;
    return [[], []];
  },
  execute: async () => [[], []],
  withTransaction: async (fn) => fn(dbStub),
  getConnection: async () => ({ query: dbStub.query, execute: async () => [[], []], release() {}, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {} }),
};

const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.db = dbStub; next(); });
// one route per gate that reports what the request runs under — now, and after the handler has waited
const report = async (req, res) => {
  const first = grantContext.current();
  await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setImmediate(r));
  const su = await mbx.isSuperuser(req.db, req.auth.userId);
  res.json({ first, later: grantContext.current(), su, access: await mbx.getAccess(req.db, req.auth.userId, 'mailbox', 1) });
};
app.get('/zz-grant-ctx/plain', jwtOrApiKey, report);
app.get('/zz-grant-ctx/can', requireAuth({ audience: 'staff' }), report);
for (const f of fs.readdirSync(ROUTES).filter((n) => n.endsWith('.js')).sort()) app.use(require(path.join(ROUTES, f)));

const cat = catalog.catalogFor(app);
// every route's handler (the last function of its chain) notes what it was entered under — wrapped after the
// catalog is built, so the catalog judged the real functions
const entered = new Map();
for (const l of catalog.listRouteLayers(app)) {
  const last = l.layer.route.stack[l.layer.route.stack.length - 1];
  if (last.handle.__ctxNoted || last.handle.length > 3) continue;
  const orig = last.handle;
  const keys = [].concat(l.layer.route.path).map((p) => `${l.prefix}${p}`);
  const noted = function (req, res, next) { for (const k of keys) entered.set(`${req.method} ${k}`, grantContext.current()); return orig.call(this, req, res, next); };
  noted.__ctxNoted = true;
  last.handle = noted;
}
// every role a person can hold, so no capability gate answers before the handler does
const sign = (claims = {}) => jwt.sign({ sub: 6, username: 'ctx-test', user_type: 'staff', user_auth: 'authorized', roles: ['it', 'admin', 'staff', 'su'], aud: 'staff', ...claims }, process.env.JWT_SECRET, { expiresIn: '5m' });
const SU_TOKEN = sign();
const GRANT_TOKEN = sign({ mcp_grant: GRANT });

let server; let port;
beforeAll(async () => { server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r)); port = server.address().port; });
afterAll(() => new Promise((r) => server.close(r)));
beforeEach(() => { for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

function hit(urlPath, bearer, wait = 3000, method = 'GET') {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, agent: false, headers: { authorization: `Bearer ${bearer}`, ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) } },
      (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch (_) { /* not JSON */ } resolve({ status: res.statusCode, json }); }); });
    req.setTimeout(wait, () => { req.destroy(); resolve({ status: 0, json: null }); });
    req.on('error', () => resolve({ status: 0, json: null }));
    req.end(method === 'GET' ? undefined : '{}');
  });
}
const concrete = (row) => {
  const p = row.path.replace(/:[A-Za-z0-9_]+(\((?:[^()]|\([^()]*\))*\))?[?*+]?/g, '1').replace(/\*/g, 'x');
  return row.matches(p) ? p : null;
};

// ─────────────────────────────────────────────────────────────────────────────
describe('the context', () => {
  test('absent by default; present for the length of run(), across awaits and timers; gone after', async () => {
    expect(grantContext.current()).toBeNull();
    expect(grantContext.underGrant()).toBe(false);
    const inside = await grantContext.run(GRANT, async () => {
      const a = grantContext.current();
      await new Promise((r) => setTimeout(r, 2));
      await Promise.resolve();
      return [a, grantContext.current(), grantContext.underGrant(), grantContext.underGrant({})];
    });
    expect(inside).toEqual([GRANT, GRANT, true, true]);
    expect(grantContext.current()).toBeNull();
    for (const bad of [null, undefined, 0, 'x', true]) expect(() => grantContext.run(bad, () => {})).toThrow(TypeError);
  });

  test('the second signal: a req.auth that carries a grant, with no context at all', () => {
    expect(grantContext.underGrant({ mcpGrant: GRANT })).toBe(true);
    for (const auth of [null, undefined, {}, { type: 'jwt' }, { mcpGrant: null }]) expect(grantContext.underGrant(auth)).toBe(false);
  });

  test('both gates enter it for a grant token — still there after the handler has waited — and not for any other token', async () => {
    for (const p of ['/zz-grant-ctx/plain', '/zz-grant-ctx/can']) {
      const g = await hit(p, GRANT_TOKEN);
      expect([p, g.status, g.json.first, g.json.later]).toEqual([p, 200, GRANT, GRANT]);
      const s = await hit(p, SU_TOKEN);
      expect([p, s.status, s.json.first, s.json.later]).toEqual([p, 200, null, null]);
    }
  });

  test('a person\'s and a connection\'s requests in flight together never see each other\'s', async () => {
    const jobs = [];
    for (let i = 0; i < 60; i++) {
      const conn = i % 2 === 0;
      const p = i % 4 < 2 ? '/zz-grant-ctx/plain' : '/zz-grant-ctx/can';
      jobs.push(hit(p, conn ? GRANT_TOKEN : SU_TOKEN).then((r) => [i, r.status, r.json && r.json.first, r.json && r.json.later, r.json && r.json.su]));
    }
    const got = await Promise.all(jobs);
    expect(got).toEqual(got.map(([i]) => (i % 2 === 0 ? [i, 200, GRANT, GRANT, false] : [i, 200, null, null, true])));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('a superuser\'s row, read under a grant', () => {
  test('mailboxService.isSuperuser: true for the person, false for their connection — and the row is not even read', async () => {
    seen.length = 0;
    expect(await mbx.isSuperuser(dbStub, 6)).toBe(true);
    expect(seen).toEqual([SU_ROW_SQL]);
    seen.length = 0;
    expect(await grantContext.run(GRANT, () => mbx.isSuperuser(dbStub, 6))).toBe(false);
    expect(seen).toEqual([]);
  });

  test('getAccess: the full reach outside, an ordinary user\'s (here: none) under a grant — seen through either gate', async () => {
    const full = await mbx.getAccess(dbStub, 6, 'mailbox', 1);
    expect(full).toMatchObject({ su: true, can_read: true, can_send: true, can_manage: true });
    const under = await grantContext.run(GRANT, () => mbx.getAccess(dbStub, 6, 'mailbox', 1));
    expect(under).toMatchObject({ su: false, can_read: false, can_send: false, can_manage: false });
    for (const p of ['/zz-grant-ctx/plain', '/zz-grant-ctx/can']) {
      const s = await hit(p, SU_TOKEN);
      expect([p, s.json.su, s.json.access.su, s.json.access.can_read]).toEqual([p, true, true, true]);
      const g = await hit(p, GRANT_TOKEN);
      expect([p, g.json.su, g.json.access.su, g.json.access.can_read]).toEqual([p, false, false, false]);
    }
  });

  test('the comms-archive gates: by the context, and by the req.auth they are handed when there is no context', async () => {
    const person = { type: 'jwt', userId: 6, roles: ['staff'] };
    const connection = { ...person, mcpGrant: GRANT };
    for (const fn of ['isArchiveSu', 'hasLineBypass', 'isArchiveAdmin', 'isEvalReviewer']) {
      expect([fn, await archiveAdmin[fn](dbStub, person)]).toEqual([fn, true]);                                   // the control: the row is a superuser's
      expect([fn, await grantContext.run(GRANT, () => archiveAdmin[fn](dbStub, person))]).toEqual([fn, false]);   // the context
      seen.length = 0;
      expect([fn, await archiveAdmin[fn](dbStub, connection)]).toEqual([fn, false]);                              // the auth alone
      expect([fn, seen.includes(SU_ROW_SQL)]).toEqual([fn, false]);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('every read a grant can reach, on the real routes', () => {
  const targets = cat.rows.filter((r) => sensitivity.STAFF_CLASSES.has(r.authClass) && r.method === 'GET')
    .map((r) => ({ r, p: concrete(r) })).filter((x) => x.p && catalog.findRoute(cat, 'GET', x.p) === x.r)
    .filter((x) => grantMayCall(['read'], 'GET', x.p, cat).ok);

  test('as the superuser the row check runs on many of them; as the same person\'s connection, on none', async () => {
    expect(targets.length).toBeGreaterThan(200);
    const asked = { person: [], connection: [] };
    const notEntered = { person: [], connection: [] };
    const wrongContext = [];
    for (const [who, token] of [['person', SU_TOKEN], ['connection', GRANT_TOKEN]]) {
      for (const x of targets) {
        seen.length = 0; entered.clear();
        const res = await hit(x.p, token, 1500);
        expect([who, x.p, res.status === 0, res.status === 401, !!(res.json && res.json.code === 'mcp_grant_refused')]).toEqual([who, x.p, false, false, false]);
        if (seen.includes(SU_ROW_SQL)) asked[who].push(`GET ${x.r.path}`);
        // the handler itself ran, and ran under the right thing: the grant for the connection, nothing for the person
        const k = `GET ${x.r.path}`;
        if (!entered.has(k)) notEntered[who].push(k);
        else if (JSON.stringify(entered.get(k)) !== JSON.stringify(who === 'connection' ? GRANT : null)) wrongContext.push(`${who} ${k}`);
      }
    }
    expect(wrongContext).toEqual([]);
    expect(notEntered).toEqual({ person: [], connection: [] });
    expect(asked.connection).toEqual([]);
    // the control: these are the reads whose handlers decide by the users row — mail, mailboxes, phone lines,
    // the comms archive and its evaluation (a case's or contact's communications read it too, past a row the stub lacks)
    expect(asked.person.length).toBeGreaterThanOrEqual(20);
    for (const k of ['GET /api/mail/mailboxes', 'GET /api/mailboxes', 'GET /api/phone-lines/readable', 'GET /api/mailboxes/:id/folders', 'GET /api/comms-eval/items']) {
      expect([k, asked.person.includes(k)]).toEqual([k, true]);
    }
  }, 180000);

  // P3: the changes a connection holding `write` may make (lib/mcpGrantRule.js WRITE_ALLOW), each sent with an
  // empty body. The property is the same one: whatever the handler goes on to answer, it ran under the grant
  // and the superuser row was never read for the connection.
  test('every change a grant can reach: as the superuser the row check runs on some; as the same person\'s connection holding write, on none', async () => {
    const WRITER = { id: 41, levels: ['read', 'write'] };
    const WRITE_TOKEN = sign({ mcp_grant: WRITER });
    const { WRITE_ALLOW } = require('../lib/mcpGrantRule');
    const writes = WRITE_ALLOW.map((line) => { const at = line.indexOf(' '); const method = line.slice(0, at); const r = cat.rows.find((x) => x.method === method && x.path === line.slice(at + 1)); return { line, method, r, p: r ? concrete(r) : null }; });
    expect(writes.length).toBeGreaterThan(30);
    for (const x of writes) expect([x.line, !!x.p && catalog.findRoute(cat, x.method, x.p) === x.r, grantMayCall(WRITER.levels, x.method, x.p, cat).ok]).toEqual([x.line, true, true]);
    const asked = { person: [], connection: [] };
    const notEntered = { person: [], connection: [] };
    const wrongContext = [];
    for (const [who, token] of [['person', SU_TOKEN], ['connection', WRITE_TOKEN]]) {
      for (const x of writes) {
        seen.length = 0; entered.clear();
        const res = await hit(x.p, token, 1500, x.method);
        expect([who, x.line, res.status === 0, res.status === 401, !!(res.json && res.json.code === 'mcp_grant_refused')]).toEqual([who, x.line, false, false, false]);
        if (seen.includes(SU_ROW_SQL)) asked[who].push(x.line);
        if (!entered.has(x.line)) notEntered[who].push(x.line);
        else if (JSON.stringify(entered.get(x.line)) !== JSON.stringify(who === 'connection' ? WRITER : null)) wrongContext.push(`${who} ${x.line}`);
      }
    }
    expect(wrongContext).toEqual([]);
    expect(notEntered).toEqual({ person: [], connection: [] });
    expect(asked.connection).toEqual([]);
    // the control: the changes whose handlers decide by the users row
    expect(asked.person.length).toBeGreaterThanOrEqual(4);
    for (const k of ['POST /api/comms-archive/media/:id/restrict', 'PUT /api/comms-eval/items/:id/review/:stage', 'POST /api/phone-lines/:id/read', 'POST /api/phone-lines/all/read']) {
      expect([k, asked.person.includes(k)]).toEqual([k, true]);
    }
    // a read-only connection is refused every one of them by the gate, before any handler
    for (const x of writes) {
      entered.clear();
      const res = await hit(x.p, GRANT_TOKEN, 1500, x.method);
      expect([x.line, res.status, res.json && res.json.code, entered.has(x.line)]).toEqual([x.line, 403, 'mcp_grant_refused', false]);
    }
  }, 120000);

  test('no other place reads the superuser role from the users row: the files that do are these', () => {
    const files = ['lib', 'routes', 'services'].flatMap((d) => fs.readdirSync(path.join(__dirname, '..', d), { recursive: true }).filter((n) => String(n).endsWith('.js')).map((n) => `${d}/${n}`))
      .filter((f) => /rowIsSuperuser\(/.test(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'))).sort();
    // every one but services/mailboxService.js sits behind a route the grant rule closes (account, users admin,
    // View-as, the connector's own pages, CTA minting) or picks WHO IS TOLD, not what the caller may do
    // (lib/alerting looks for a superuser to address an alert to — it can run inside a request), or IS the
    // /mcp gate's own check (services/mcpOauthTokens.resolveAccess: it runs before any grant context exists, and
    // its answer only narrows — 'su' mode, the dev level). services/mcpDrafts.js (superuserSender) is the ONE place
    // a connection's own call reads the role to allow something: FILING a message draft from a mailbox or line the
    // superuser holds no Send grant on. Filing sends nothing; the send is the person's own request, where the
    // route asks a superuser for the password (ref/MCP_OAUTH_DESIGN.md §15.1)
    expect(files).toEqual([
      'lib/alerting.js', 'lib/auth.superuser.js', 'lib/mcpLevels.js', 'lib/resetAddress.js',
      'routes/admin.users.js', 'routes/api.impersonation.js', 'routes/api.mcpOauthConnections.js', 'routes/api.mcpOauthConsent.js', 'routes/auth.recovery.js',
      'services/ctaService.js', 'services/mailboxService.js', 'services/mcpDrafts.js', 'services/mcpOauthTokens.js',
    ]);
    const src = fs.readFileSync(path.join(__dirname, '..', 'services/mailboxService.js'), 'utf8');
    const fn = src.slice(src.indexOf('async function isSuperuser('), src.indexOf('async function roleBypass('));
    expect(fn.indexOf('if (grantContext.current()) return false;')).toBeGreaterThan(0);
    expect(fn.indexOf('if (grantContext.current()) return false;')).toBeLessThan(fn.indexOf('db.query('));
    expect((src.match(/rowIsSuperuser\(/g) || []).length).toBe(1);          // …and it is the only row check in that file
  });

  test('…nor by its own reading of users.roles: the files that select the roles column, or ask SQL for su, are these', () => {
    const files = ['lib', 'routes', 'services'].flatMap((d) => fs.readdirSync(path.join(__dirname, '..', d), { recursive: true }).filter((n) => String(n).endsWith('.js')).map((n) => `${d}/${n}`))
      .filter((f) => /roles[^;`]{0,200}FROM users|personWithHash\([^;]{0,200}["']roles["']|FIND_IN_SET\('su'/.test(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'))).sort();
    // a new file here reads roles from the row: it must not decide a superuser's reach under a grant by that
    // read (ask mailboxService.isSuperuser, which knows the context). Today: the row checks above; the account
    // sign-in, account, recovery and View-as pages (closed to a grant) and the follow-up digest (it picks who
    // gets the digest, from a timer)
    expect(files).toEqual([
      'lib/alerting.js', 'lib/internal_functions/followupDigest.js',
      'routes/admin.users.js', 'routes/api.impersonation.js', 'routes/api.mcpOauthConnections.js', 'routes/api.mcpOauthConsent.js',
      'routes/auth.login.js', 'routes/auth.profile.js', 'routes/auth.recovery.js',
      'services/ctaService.js', 'services/followupDigestService.js', 'services/mailboxService.js', 'services/mcpOauthTokens.js',
      // the operator-login verb of scripts/tenants.js: a person with root at a terminal, never a request, so never under a grant
      'services/platform/provisionTenant.js',
    ]);
  });
});
