// tests/mcpGrantRule.test.js
//
/**
 * MCP OAuth P1b-2 — what a connected AI app's grant may call
 * (lib/mcpGrantRule.js; ref/MCP_OAUTH_DESIGN.md §4.3, §12 P1b-2).
 *
 * Three parts:
 *   1. the rule itself, over the catalog of EVERY real route (routes/*.js
 *      mounted as server.js mounts them) — what it must never open, and that
 *      what it opens is exactly Casey's own-run reads;
 *   2. the staff gates ask it: a real request with a grant token to every
 *      staff and superuser route of the app is answered by the rule — refused
 *      at the gate wherever the rule refuses, whichever of the two gates the
 *      route mounts. Neither gate can skip the question;
 *   3. what a grant token is: the claim's shape (anything malformed opens
 *      nothing), the roles it acts with (never `su`), its audit row.
 *
 * Nothing mints a grant token before P1b-4; the tokens here are signed by the
 * test with the suite's own secret.
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'mcp-grant-rule-test-secret';

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

const catalog = require('../lib/routeCatalog');
const sensitivity = require('../lib/caseySensitivity');
const rule = require('../lib/mcpGrantRule');
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const requireAuth = require('../lib/auth.requireAuth');
const { isSuperuser } = require('../lib/auth.superuser');
const { auditIdentity } = require('../lib/auth.impersonation');

const { grantMayCall, LEVELS } = rule;
const ROUTES = path.join(__dirname, '..', 'routes');
const ALL = ['read', 'write', 'send', 'dev'];
const at = (r) => `${r.method} ${r.path}`;

// every audit insert the gates make lands here
const audit = [];
const dbStub = {
  query: async (sql, params) => { if (/INSERT INTO jwt_api_audit_log/.test(String(sql))) audit.push(params); return [[], []]; },
  execute: async () => [[], []],
  withTransaction: async (fn) => fn(dbStub),
  getConnection: async () => ({ query: async () => [[], []], execute: async () => [[], []], release() {}, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {} }),
};

const app = express();
app.use(express.json());
// the request is tenant 1's, as server.js makes every request of the one firm: the platform operator's routes
// (routes/admin.platform.js) are no route at all to any other request, and would never reach their gate
app.use((req, _res, next) => { req.db = dbStub; req.tenant = require('../lib/tenant').implicit(); next(); });
app.use((req, _res, next) => { if (req.url === '/zz-grant-test/plain?to=reveal') req.url = '/zz-grant-test/reveal'; next(); });
// routes of the test's own, registered first: one per gate, and one handler that asks about the superuser role
app.get('/zz-grant-test/plain', jwtOrApiKey, (req, res) => res.json({ auth: req.auth, su: isSuperuser(req.auth) }));
app.get('/zz-grant-test/can', requireAuth({ audience: 'staff' }), (req, res) => res.json({ auth: req.auth, su: isSuperuser(req.auth) }));
app.post('/zz-grant-test/plain', jwtOrApiKey, (req, res) => res.json({ wrote: true }));
// a route the rule closes (its path ends in /reveal), and a middleware that re-points one URL at it — as
// routes/pageLanding.js re-points a pinned page: the rule must judge the route that answers, not the URL that was asked
app.get('/zz-grant-test/reveal', jwtOrApiKey, (req, res) => res.json({ revealed: true }));
for (const f of fs.readdirSync(ROUTES).filter((n) => n.endsWith('.js')).sort()) app.use(require(path.join(ROUTES, f)));

const cat = catalog.catalogFor(app);
const rows = cat.rows;

const sign = (claims = {}) => jwt.sign({ sub: 6, username: 'grant-test', user_type: 'staff', user_auth: 'authorized', roles: ['staff', 'admin', 'it', 'attorney', 'su'], aud: 'staff', ...claims }, process.env.JWT_SECRET, { expiresIn: '5m' });
const grantToken = (levels = ALL, extra = {}) => sign({ mcp_grant: { id: 41, levels }, ...extra });

let server; let port;
beforeAll(async () => { server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r)); port = server.address().port; });
afterAll(() => new Promise((r) => server.close(r)));
beforeEach(() => { for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

function hit(method, urlPath, bearer, wait = 8000) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: bearer ? { authorization: `Bearer ${bearer}` } : {} },
      (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch (_) { /* not JSON */ } resolve({ status: res.statusCode, json, body: b }); }); });
    req.setTimeout(wait, () => { req.destroy(new Error(`timeout ${method} ${urlPath}`)); });
    req.on('error', reject);
    req.end();
  });
}

// a concrete path the row's own matcher accepts: every :param (with or without a pattern) becomes 1
function concrete(row) {
  const p = row.path.replace(/:[A-Za-z0-9_]+(\((?:[^()]|\([^()]*\))*\))?[?*+]?/g, '1').replace(/\*/g, 'x');
  return row.matches(p) ? p : null;
}

// ─────────────────────────────────────────────────────────────────────────────
describe('the rule, over every real route', () => {
  const verdicts = rows.map((r) => ({ r, p: concrete(r) })).filter((x) => x.p && x.r.method !== '_ALL')
    .map((x) => ({ ...x, v: grantMayCall(ALL, x.r.method, x.p, cat), hit: catalog.findRoute(cat, x.r.method, x.p) }))
    .filter((x) => x.hit === x.r);                       // the row its own concrete path is dispatched to
  const open = verdicts.filter((x) => x.v.ok);

  test('the catalog is the real one, and nearly every row could be given a path', () => {
    expect(rows.length).toBeGreaterThan(700);
    expect(verdicts.length).toBeGreaterThan(rows.length * 0.9);
    expect(open.length).toBeGreaterThan(100);              // it opens something: the reads
  });

  test('with every level ticked it opens exactly the reads Casey may run by itself — and, of the writes, exactly the lines of WRITE_ALLOW (P3)', () => {
    for (const x of verdicts) {
      const read = x.r.method === 'GET' && !rule.GRANT_NEVER_GET.includes(x.r.path) && x.r.autoGet === true && x.r.tier === 0 && x.r.proposable === true && !x.r.multipart
        && (x.r.authClass === 'staff' || x.r.authClass === 'staff:can') && !rule.OWN_ROUTES.some((re) => re.test(x.p));
      const write = x.r.method !== 'GET' && rule.WRITE_ALLOW.includes(at(x.r));
      expect([at(x.r), x.v.ok]).toEqual([at(x.r), read || write]);
    }
    // every line of the list is a real route this sweep reached, and nothing else that is not a GET is open
    expect(open.filter((x) => x.r.method !== 'GET').map((x) => at(x.r)).sort()).toEqual([...rule.WRITE_ALLOW].sort());
    // without the write level every one of them is closed (the list itself is swept in tests/mcpWriteAllow.test.js)
    for (const x of verdicts.filter((v) => v.r.method !== 'GET')) expect([at(x.r), grantMayCall(['read', 'send', 'dev'], x.r.method, x.p, cat).ok]).toEqual([at(x.r), false]);
    // closed to a connection though Casey may read it: each is a real, otherwise-open route
    expect(rule.GRANT_NEVER_GET).toEqual(['/api/documents/:id/view', '/api/comms-eval/items/:id/transcript']);
    for (const p of rule.GRANT_NEVER_GET) {
      const r = rows.find((row) => row.method === 'GET' && row.path === p);
      expect([p, r && r.autoGet, grantMayCall(ALL, 'GET', concrete(r), cat).ok]).toEqual([p, true, false]);
    }
    for (const k of ['GET /api/comms-eval/items/:id/audio', 'GET /api/cause_error', 'GET /api/comms-archive/media/:id/url']) {
      const r = rows.find((row) => at(row) === k);
      expect([k, !!r && grantMayCall(ALL, 'GET', concrete(r), cat).ok]).toEqual([k, false]);
    }
    expect(rule.WRITE_ALLOW).toHaveLength(43);
    expect(Object.isFrozen(rule.WRITE_ALLOW)).toBe(true);
  });

  test('never, whatever the levels: superuser routes, tier 2 and 3, the never-lists, non-staff classes, uploads, the connector itself', () => {
    const closedByList = (r) => [sensitivity.NEVER_PROPOSABLE, sensitivity.SECRET_RETURNING, sensitivity.NEVER_AUTO_GET].some((list) => list.some((re) => re.test(at(r))));
    let n = 0;
    for (const x of verdicts) {
      const must = x.r.authClass === 'su' || x.r.tier >= 2 || closedByList(x.r) || !sensitivity.STAFF_CLASSES.has(x.r.authClass) || x.r.multipart
        || /^\/(oauth|mcp|api\/mcp-oauth|\.well-known)(\/|$)/.test(x.p);
      if (!must) continue;
      n++;
      expect([at(x.r), x.v.ok]).toEqual([at(x.r), false]);
    }
    expect(n).toBeGreaterThan(200);
    for (const k of ['POST /api/auth/change-password', 'POST /oauth/token', 'GET /api/impersonation/users', 'POST /api/readonly-keys', 'POST /admin/db/query', 'POST /admin/elevate']) {
      const r = rows.find((row) => at(row) === k);
      expect([k, !!r]).toEqual([k, true]);
      expect([k, grantMayCall(ALL, r.method, concrete(r), cat).ok]).toEqual([k, false]);
    }
  });

  test('the levels: a read needs `read`; nothing else stands in for it', () => {
    const x = open[0];
    expect(grantMayCall(['read'], 'GET', x.p, cat)).toMatchObject({ ok: true, reason: 'read', row: x.r });
    expect(grantMayCall(['write', 'send', 'dev'], 'GET', x.p, cat).ok).toBe(false);
    expect(grantMayCall([], 'GET', x.p, cat).ok).toBe(false);
    expect(grantMayCall(['read'], 'HEAD', x.p, cat).ok).toBe(true);          // HEAD is served by the GET
    expect(grantMayCall(['read'], 'get', x.p, cat).ok).toBe(true);
    expect(grantMayCall(['read'], 'GET', `${x.p}?a=1&b=/admin/db`, cat).ok).toBe(true);   // the query is not part of the path
  });

  test('what it cannot judge is refused, and it never throws', () => {
    const p = open[0].p;
    for (const levels of [null, undefined, 'read', ['read', 'su'], ['read', 7], { 0: 'read', length: 1 }, [['read']]]) expect([String(levels), grantMayCall(levels, 'GET', p, cat).ok]).toEqual([String(levels), false]);
    for (const m of ['OPTIONS', 'TRACE', 'CONNECT', '', null, undefined, 5, ['GET']]) expect([String(m), grantMayCall(ALL, m, p, cat).ok]).toEqual([String(m), false]);
    for (const bad of ['', 'api/cases', null, undefined, 5, ['/x'], '/no/such/route/anywhere', '//', `https://app.example.test${p}`]) expect([String(bad), grantMayCall(ALL, 'GET', bad, cat).ok]).toEqual([String(bad), false]);
    for (const c of [null, undefined, {}, { rows: 'x' }, { rows: [{ method: 'GET', matches: () => { throw new Error('boom'); } }] }]) expect(grantMayCall(ALL, 'GET', p, c).ok).toBe(false);
    expect(LEVELS).toEqual(ALL);
  });

  test('a row the catalog cannot place is refused: a router.all route, an unknown class', () => {
    const fake = (over) => ({ rows: [{ seq: 1, method: 'GET', path: '/x', authClass: 'staff', tier: 0, proposable: true, autoGet: true, multipart: false, matches: (p) => p === '/x', ...over }] });
    expect(grantMayCall(ALL, 'GET', '/x', fake({})).ok).toBe(true);        // the control: this shape is what opens
    for (const over of [{ method: '_ALL' }, { authClass: 'su' }, { authClass: 'unknown' }, { authClass: 'public' }, { authClass: 'key' }, { authClass: 'portal' }, { multipart: true }, { tier: 1 }, { tier: 2 }, { tier: 3 }, { tier: undefined }, { proposable: false }, { proposable: undefined }, { autoGet: false }, { autoGet: null }, { autoGet: 'yes' }]) {
      expect([JSON.stringify(over), grantMayCall(ALL, 'GET', '/x', fake(over)).ok]).toEqual([JSON.stringify(over), false]);
    }
    // the connector's own paths, even on a row that would otherwise open
    for (const p of ['/oauth/authorize', '/api/mcp-oauth/connections', '/API/MCP-OAuth/x', '/mcp', '/.well-known/oauth-protected-resource']) {
      expect([p, grantMayCall(ALL, 'GET', p, fake({ path: p, matches: (x) => x === p })).ok]).toEqual([p, false]);
    }
    // a write: tier 1, on no allow-list
    const w = { rows: [{ seq: 1, method: 'POST', path: '/x', authClass: 'staff', tier: 1, proposable: true, autoGet: null, multipart: false, matches: (p) => p === '/x' }] };
    expect(grantMayCall(ALL, 'POST', '/x', w)).toMatchObject({ ok: false, reason: 'this change is not open to a connection' });
    for (const m of ['PUT', 'PATCH', 'DELETE']) expect(grantMayCall(ALL, m, '/x', { rows: [{ ...w.rows[0], method: m }] }).ok).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('the staff gates ask the rule — a real request to every staff and superuser route', () => {
  test('wherever the rule refuses, the gate refuses: 403 mcp_grant_refused, before any handler or capability check', async () => {
    const token = grantToken(ALL);
    const targets = rows.filter((r) => sensitivity.STAFF_CLASSES.has(r.authClass) && r.method !== '_ALL')
      .map((r) => ({ r, p: concrete(r) })).filter((x) => x.p && catalog.findRoute(cat, x.r.method, x.p) === x.r)
      .filter((x) => !grantMayCall(ALL, x.r.method, x.p, cat).ok);
    expect(targets.length).toBeGreaterThan(300);
    // a router.all route answers every method: asked with two
    for (const r of rows.filter((row) => sensitivity.STAFF_CLASSES.has(row.authClass) && row.method === '_ALL')) {
      for (const m of ['GET', 'POST']) {
        expect([at(r), m, grantMayCall(ALL, m, concrete(r), cat).ok]).toEqual([at(r), m, false]);
        targets.push({ r: { ...r, method: m }, p: concrete(r) });
      }
    }
    // what the sweep cannot reach, by name: a second registration of a path, which Express never dispatches to
    const unswept = rows.filter((r) => sensitivity.STAFF_CLASSES.has(r.authClass) && r.method !== '_ALL').filter((r) => !concrete(r) || catalog.findRoute(cat, r.method, concrete(r)) !== r).map(at);
    expect(unswept).toEqual(['GET /api/events']);
    const wrong = [];
    let i = 0;
    const worker = async () => {
      while (i < targets.length) {
        const x = targets[i++];
        const res = await hit(x.r.method, x.p, token);
        if (!(res.status === 403 && res.json && res.json.code === 'mcp_grant_refused')) wrong.push(`${at(x.r)} → ${res.status} ${String(res.body).slice(0, 80)}`);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
    expect(wrong).toEqual([]);
  }, 120000);

  test('wherever the rule opens a read, the gate lets it through: no route is refused that the rule would open', async () => {
    const token = grantToken(['read']);
    const targets = rows.filter((r) => sensitivity.STAFF_CLASSES.has(r.authClass) && r.method !== '_ALL')
      .map((r) => ({ r, p: concrete(r) })).filter((x) => x.p && catalog.findRoute(cat, x.r.method, x.p) === x.r)
      .filter((x) => grantMayCall(['read'], x.r.method, x.p, cat).ok);
    expect(targets.length).toBeGreaterThan(100);
    const slow = [];
    const wrong = [];
    let i = 0;
    const worker = async () => {
      while (i < targets.length) {
        const x = targets[i++];
        let res;
        try { res = await hit(x.r.method, x.p, token, 1500); } catch (e) { if (/timeout/.test(e.message)) { slow.push(at(x.r)); continue; } throw e; }   // a stream that stays open got past the gate
        if (res.status === 401 || (res.json && res.json.code === 'mcp_grant_refused')) wrong.push(`${at(x.r)} → ${res.status} ${String(res.body).slice(0, 80)}`);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
    expect(wrong).toEqual([]);
    expect(slow).toEqual([]);                    // none hangs on the stub today; one that starts to is named here, not skipped
  }, 120000);

  test('the same routes still answer a token WITHOUT the claim as before (the control), and a read the rule opens goes through', async () => {
    const plain = sign();
    for (const p of ['/zz-grant-test/plain', '/zz-grant-test/can']) {
      expect((await hit('GET', p, plain)).status).toBe(200);
      expect((await hit('GET', p, grantToken(['read']))).status).toBe(200);
      const refused = await hit('GET', p, grantToken(['write']));
      expect([refused.status, refused.json.code]).toEqual([403, 'mcp_grant_refused']);
    }
    expect((await hit('POST', '/zz-grant-test/plain', plain)).json).toEqual({ wrote: true });
    const w = await hit('POST', '/zz-grant-test/plain', grantToken(ALL));
    expect([w.status, w.json.code]).toEqual([403, 'mcp_grant_refused']);
    expect(w.json.error).toBe('This connection may not do that: this change is not open to a connection.');
    // the query changes nothing
    const q = await hit('GET', '/zz-grant-test/plain?x=1', grantToken(['read']));
    expect(q.status).toBe(200);
  });

  test('a re-pointed request is judged by the route that answers it', async () => {
    const plain = await hit('GET', '/zz-grant-test/plain?to=reveal', sign());
    expect(plain.json).toEqual({ revealed: true });                           // the control: the URL asked for /plain, /reveal answered
    expect(grantMayCall(['read'], 'GET', '/zz-grant-test/plain?to=reveal', cat).ok).toBe(true);
    expect(grantMayCall(['read'], 'GET', '/zz-grant-test/reveal', cat).ok).toBe(false);
    const r = await hit('GET', '/zz-grant-test/plain?to=reveal', grantToken(ALL));
    expect([r.status, r.json.code]).toEqual([403, 'mcp_grant_refused']);
  });

  test('both gates carry the question in their token path (the sweep above drives them; this pins where)', () => {
    for (const f of ['lib/auth.jwtOrApiKey.js', 'lib/auth.requireAuth.js']) {
      const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
      expect([f, (src.match(/judgeGrantToken\(req, res, payload, logJwtApiAttempt\)/g) || []).length]).toEqual([f, 1]);
      expect([f, (src.match(/if \(mcp && mcp\.refused\) return;/g) || []).length]).toEqual([f, 1]);
      // …after the token is verified and before req.auth is built
      const verify = src.lastIndexOf('jwt.verify(');
      const judge = src.indexOf('judgeGrantToken(req, res, payload');
      expect([f, verify > 0 && judge > verify]).toEqual([f, true]);
      // every place that verifies a staff token is one of these two files (lib/auth.superuser verifies the step-up token, audience-bound)
    }
    const verifiers = ['lib', 'routes', 'services'].flatMap((d) => fs.readdirSync(path.join(__dirname, '..', d), { recursive: true }).filter((n) => String(n).endsWith('.js')).map((n) => `${d}/${n}`))
      .concat(['server.js']).filter((f) => /jwt\.verify\(|jwt\.decode\(|jwtVerify\(/.test(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'))).sort();
    // routes/api.impersonation.js only DECODES a token its gate already verified — and /api/impersonation is on the never-list
    expect(verifiers).toEqual(['lib/auth.jwtOrApiKey.js', 'lib/auth.requireAuth.js', 'lib/auth.superuser.js', 'routes/api.impersonation.js']);
    // …and whatever the call is named: these are all the files that load the token library at all (the other two only SIGN)
    const loaders = ['lib', 'routes', 'services'].flatMap((d) => fs.readdirSync(path.join(__dirname, '..', d), { recursive: true }).filter((n) => String(n).endsWith('.js')).map((n) => `${d}/${n}`))
      .concat(['server.js']).filter((f) => /jsonwebtoken|['"]jose['"]|jwt-decode/.test(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'))).sort();
    // lib/mcpInternalToken.js (P1b-5) signs the one token that carries the grant claim: 120 seconds, for a connection's own loopback read
    expect(loaders).toEqual(['lib/auth.jwtOrApiKey.js', 'lib/auth.requireAuth.js', 'lib/auth.superuser.js', 'lib/mcpInternalToken.js', 'routes/api.impersonation.js', 'routes/auth.login.js', 'services/portalAuthService.js']);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('a grant token is this process\'s own: taken on a loopback socket only (P1b-5)', () => {
  const rule = require('../lib/mcpGrantRule');
  const payload = { sub: 7, username: 'staff.person', mcp_grant: { id: 42, levels: ['read'] } };
  const ask = (remoteAddress, headers = {}) => {
    const sent = []; const logged = [];
    const res = { status(c) { sent.push(c); return this; }, json(b) { sent.push(b); return this; } };
    const req = { method: 'GET', path: '/zz-grant-test/plain', baseUrl: '', app, socket: { remoteAddress }, headers, ip: '127.0.0.1' };
    const out = rule.judgeGrantToken(req, res, payload, (_req, type, who, status) => logged.push([type, who, status]));
    return { out, sent, logged };
  };

  test.each([['127.0.0.1'], ['::1'], ['::ffff:127.0.0.1']])('from %s it is judged by the rule', (addr) => {
    const r = ask(addr);
    expect([r.out, r.sent, r.logged]).toEqual([{ grant: { id: 42, levels: ['read'] } }, [], []]);
  });

  test.each([['203.0.113.9'], ['10.0.0.4'], ['::ffff:203.0.113.9'], [undefined]])('from %s it is refused, whatever the forwarding headers say, and the refusal is logged', (addr) => {
    const r = ask(addr, { 'x-forwarded-for': '127.0.0.1', host: '127.0.0.1' });
    expect(r.out).toEqual({ refused: true });
    expect(r.sent).toEqual([403, { error: 'This connection may not do that: a connection\'s token is used only inside the app.', code: 'mcp_grant_refused' }]);
    expect(r.logged).toEqual([['jwt_mcp', 'staff.person [grant#42]', 'forbidden_mcp_grant']]);
  });

  test('a token without the claim is not asked where it came from', () => {
    const res = { status() { throw new Error('answered'); } };
    expect(rule.judgeGrantToken({ socket: { remoteAddress: '203.0.113.9' } }, res, { sub: 7 }, null)).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('a grant token', () => {
  test('acts as the person, without the superuser role, and names its grant — through either gate', async () => {
    for (const p of ['/zz-grant-test/plain', '/zz-grant-test/can']) {
      const control = await hit('GET', p, sign());
      expect([p, control.json.su, control.json.auth.roles.includes('su'), 'mcpGrant' in control.json.auth]).toEqual([p, true, true, false]);
      const r = await hit('GET', p, grantToken(['read', 'dev', 'read']));
      expect(r.status).toBe(200);
      expect(r.json.su).toBe(false);
      expect(r.json.auth).toMatchObject({ type: 'jwt', userId: 6, username: 'grant-test', roles: ['staff', 'admin', 'it', 'attorney'], mcpGrant: { id: 41, levels: ['read', 'dev'] } });
    }
  });

  test('a claim that is not exactly { id, levels } opens nothing — the token is still a grant token', async () => {
    const bad = [true, false, null, 0, 1, 'read', [], ['read'], {}, { id: 41 }, { levels: ['read'] }, { id: '41', levels: ['read'] }, { id: 0, levels: ['read'] }, { id: -1, levels: ['read'] },
      { id: 4.5, levels: ['read'] }, { id: 41, levels: 'read' }, { id: 41, levels: ['read', 'su'] }, { id: 41, levels: ['READ'] }, { id: 41, levels: [['read']] }, { id: 41, levels: ['read', 'read', 'read', 'read', 'read'] }, { id: 41, levels: { 0: 'read', length: 1 } }];
    for (const claim of bad) {
      for (const p of ['/zz-grant-test/plain', '/zz-grant-test/can']) {
        const r = await hit('GET', p, sign({ mcp_grant: claim }));
        expect([JSON.stringify(claim), p, r.status, r.json && r.json.code]).toEqual([JSON.stringify(claim), p, 403, 'mcp_grant_refused']);
      }
    }
    expect(rule.grantFromPayload({ mcp_grant: { id: 41, levels: ['read'] } })).toEqual({ id: 41, levels: ['read'] });
    expect(rule.grantFromPayload({})).toBeNull();
    for (const c of [{ id: 41, levels: ['su'] }, { id: 41, levels: ['read', 7] }, { id: 1e300, levels: ['read'] }, { id: 2 ** 53, levels: ['read'] }]) expect([JSON.stringify(c), rule.grantFromPayload({ mcp_grant: c })]).toEqual([JSON.stringify(c), null]);
    expect(rule.isGrantPayload({ mcp_grant: undefined })).toBe(true);        // the key alone marks it
    expect(rule.isGrantPayload({})).toBe(false);
    expect(rule.isGrantPayload(Object.create({ mcp_grant: { id: 1, levels: [] } }))).toBe(false);
    for (const v of [null, undefined, 'x', 5]) expect(rule.isGrantPayload(v)).toBe(false);
  });

  test('never also a View-as token', async () => {
    for (const extra of [{ view_as: true, act: { sub: 6, username: 'it' } }, { view_as: true, view_as_mode: 'live', act: { sub: 6, username: 'it' } }, { view_as: false }, { act: { sub: 6 } }]) {
      const r = await hit('GET', '/zz-grant-test/plain', grantToken(['read'], extra));
      expect([JSON.stringify(extra), r.status]).toEqual([JSON.stringify(extra), 403]);
    }
  });

  test('its audit rows: jwt_mcp, "user [grant#N]" — allowed and refused alike', async () => {
    audit.length = 0;
    await hit('GET', '/zz-grant-test/plain', grantToken(['read']));
    await hit('POST', '/zz-grant-test/plain', grantToken(ALL));
    await hit('GET', '/zz-grant-test/can', sign({ mcp_grant: 'x' }));
    await hit('GET', '/zz-grant-test/plain', sign());
    await new Promise((r) => setTimeout(r, 50));
    const seen = audit.map((p) => p.slice(-3));
    expect(seen).toEqual([
      ['jwt_mcp', 'grant-test [grant#41]', 'authorized'],
      ['jwt_mcp', 'grant-test [grant#41]', 'forbidden_mcp_grant'],
      ['jwt_mcp', 'grant-test [grant#?]', 'forbidden_mcp_grant'],
      ['jwt', 'grant-test', 'authorized'],
    ]);
    expect(auditIdentity({ username: 'a', mcp_grant: { id: 3, levels: ['read'] } })).toEqual({ authType: 'jwt_mcp', username: 'a [grant#3]' });
    expect('jwt_mcp'.length).toBeLessThanOrEqual(20);                         // jwt_api_audit_log.auth_type is varchar(20)
  });

  test('the roles it acts with never include su, whatever the token says', () => {
    expect(rule.grantRoles(['su', 'admin', 'su'])).toEqual(['admin']);
    expect(rule.grantRoles(['su'])).toEqual([]);
    for (const v of [null, undefined, 'su', { 0: 'su' }]) expect(rule.grantRoles(v)).toEqual([]);
  });
});
