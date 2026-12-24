// tests/noAmbientProbe.test.js
//
/**
 * Tenancy T8c — POST /api/readonly/no-ambient-probe, the positive control of
 * the `[tenant] no ambient` tally (routes/api.readonly.js →
 * lib/tenant.js probeNoAmbient).
 *
 * REAL: express, the router, readonlyApiKeyAuth + requireKeyScope, the
 * limiter, lib/tenant.js and its tally. The request is entered into the
 * implicit tenant's ambient before the router, as server.js enters every
 * request — the probe must fire from INSIDE one. STUBBED: the database edge
 * only (the key row, the two log inserts). The key is a test literal.
 *
 * The site NAME is proven in a plain node child (tests/fixtures/
 * noAmbientProbe.fixture.js): jest renames stack frames.
 *
 * The two-tenant case is the LAST test: a tenant added through the test seam
 * stays for the life of the module.
 *
 * Mutation-checked by jest exit code (T8c report).
 */
'use strict';

const http = require('http');
const path = require('path');
const { execFileSync } = require('child_process');
const express = require('express');

jest.mock('../startup/dbReadonly', () => ({
  getConnection: async () => { throw new Error('the probe must not touch the RO pool'); },
}));

const tenant = require('../lib/tenant');
const router = require('../routes/api.readonly');

const KEY = 'ycro_TESTKEYTESTKEYTESTKEY00';   // secret-scan: allow
const PATH = '/api/readonly/no-ambient-probe';
const HOUR = 3600e3;

let keyRow;
const logs = [];
const audits = [];
const db = {
  query: async (q, params = []) => {
    const s = String(q).replace(/\s+/g, ' ').trim();
    if (/FROM readonly_api_keys/.test(s)) return [keyRow ? [keyRow] : []];
    if (/^UPDATE readonly_api_keys/.test(s)) return [{}];
    if (/^INSERT INTO readonly_query_log/.test(s)) {
      const cols = s.match(/\(([^)]*)\) VALUES/)[1].split(',').map((c) => c.trim());
      logs.push(Object.fromEntries(cols.map((c, i) => [c, params[i]])));
      return [{}];
    }
    if (/admin_audit_log/.test(s)) { audits.push(params); return [{ insertId: 1 }]; }
    throw new Error('unscripted: ' + s);
  },
};
let nextId = 500;
const liveKey = (over = {}) => ({
  id: (nextId += 1), label: 'probe', expires_at: new Date(Date.now() + HOUR), revoked_at: null, scopes: ['sql.ro'],
  parent_key_id: null, created_by: 6, parent_id: null, parent_expires_at: null, parent_revoked_at: null, parent_scopes: null, ...over,
});

let server, port, logSpy, ambientSeen;
const tallyLines = () => logSpy.mock.calls.map((c) => c.join(' ')).filter((l) => l.startsWith('[tenant] no ambient'));

function call({ method = 'POST', headers = { 'x-readonly-api-key': KEY } } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: PATH, method, headers, timeout: 5000, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch (_) { /* not json */ } resolve({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.db = db;
    req.tenant = tenant.implicit();
    res.on('finish', () => { try { ambientSeen = tenant.current().id; } catch (_) { ambientSeen = null; } });
    tenant.run(req.tenant, next);
  });
  app.use(router);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});
afterAll(async () => {
  tenant._test({ countNoAmbient: false, resetNoAmbient: true });
  if (server) await new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
});
beforeEach(() => {
  keyRow = liveKey();
  logs.length = 0; audits.length = 0;
  tenant._test({ countNoAmbient: true, resetNoAmbient: true });
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { logSpy.mockRestore(); });

const TOP_KEYS = ['ok', 'commit', 'revision', 'hint', 'counting', 'answered', 'code', 'hint_calls', 'site', 'site_stacks'];

test('one call: the real tally counts it and logs its line — from inside an ambient, which it leaves as it found it', async () => {
  const r = await call();
  expect(r.status).toBe(200);
  expect(Object.keys(r.json)).toEqual(TOP_KEYS);
  expect(r.json).toEqual(expect.objectContaining({ ok: true, hint: 'probe:no-ambient', counting: true, answered: 1, code: null, hint_calls: 1, site_stacks: 1 }));
  expect(r.json.site).toEqual(expect.any(String));
  expect(r.headers['cache-control']).toBe('no-store');
  expect(tallyLines()).toEqual([`[tenant] no ambient: ${r.json.site}`]);
  const tally = tenant.noAmbientSites();
  expect([tally.calls, tally.sites]).toEqual([1, [[r.json.site, 1]]]);
  expect(logs).toEqual([expect.objectContaining({ sql_text: 'POST /api/readonly/no-ambient-probe', status: 'success' })]);
  expect(ambientSeen).toBe(1);
});

test('once a minute per ROOT key: the second call is a 429 that counts nothing; another key has its own minute; a child spends its parent\'s', async () => {
  expect((await call()).status).toBe(200);
  const again = await call();
  expect(again.status).toBe(429);
  expect(again.headers['retry-after']).toBe('60');
  expect(again.json).toEqual({ ok: false, error: expect.any(String) });
  expect(tenant.noAmbientSites().calls).toBe(1);
  expect(logs.map((l) => l.status)).toEqual(['success', 'error']);
  const parentId = keyRow.id;
  keyRow = liveKey();
  const other = await call();
  expect([other.status, other.json.hint_calls, other.json.site_stacks]).toEqual([200, 2, 2]);
  expect(tallyLines()).toHaveLength(1);                 // a site is new once: no second line
  keyRow = liveKey({ parent_key_id: parentId, parent_id: parentId, parent_expires_at: new Date(Date.now() + HOUR), parent_revoked_at: null, parent_scopes: ['sql.ro', 'keys.mint'] });
  const child = await call();
  expect(child.status).toBe(429);
  expect(tenant.noAmbientSites().calls).toBe(2);
});

test('key auth and the sql.ro scope come first: no key 401, a key without the scope 403 — neither counts, neither spends the minute', async () => {
  const none = await call({ headers: {} });
  expect(none.status).toBe(401);
  const id = keyRow.id;
  keyRow = { ...keyRow, scopes: ['scratch'] };
  const scoped = await call();
  expect(scoped.status).toBe(403);
  expect(JSON.stringify(scoped.json)).toMatch(/sql\.ro/);
  expect(tenant.noAmbientSites().calls).toBe(0);
  expect(tallyLines()).toEqual([]);
  keyRow = { ...keyRow, id, scopes: ['sql.ro'] };
  expect((await call()).status).toBe(200);
  expect((await call({ method: 'GET' })).status).toBe(404);     // POST only
});

test('a process whose tally is off says so: counting false, nothing listed, no line', async () => {
  tenant._test({ countNoAmbient: false });
  const r = await call();
  expect(r.status).toBe(200);
  expect(r.json).toEqual(expect.objectContaining({ ok: true, counting: false, answered: 1, code: null, hint_calls: 0, site: null, site_stacks: 0 }));
  expect(tallyLines()).toEqual([]);
});

test('in a plain node process the probe is listed under its CALLER, by name — from inside an ambient and outside one', () => {
  const out = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'fixtures', 'noAmbientProbe.fixture.js')], { timeout: 20000, env: { PATH: process.env.PATH } }).toString('utf8'));
  const SITE = 'tests/fixtures/noAmbientProbe.fixture.js:noAmbientProbe';
  expect(out.hasTestSeam).toBe(false);
  expect(out.first).toEqual({ hint: 'probe:no-ambient', counting: true, answered: 1, code: null, hint_calls: 1, site: SITE, site_stacks: 1 });
  expect(out.second).toEqual({ ...out.first, hint_calls: 2, site_stacks: 2 });
  expect(out.ambientAfter).toBe(1);
  expect(out.lines).toEqual([`[tenant] no ambient: ${SITE}`]);
  expect(out.tally).toEqual({ calls: 3, overflow: 0, sites: [[SITE, 3]] });
});

test('LAST — with a second tenant registered the probe answers NO_TENANT: the tally\'s last line, not a fault', async () => {
  tenant._test({ add: { id: 2, slug: 'two' } });
  const r = await call();
  expect(r.status).toBe(200);
  expect(r.json).toEqual(expect.objectContaining({ ok: true, counting: true, answered: null, code: 'NO_TENANT', hint_calls: 0, site: null, site_stacks: 0 }));
  expect(tallyLines()).toEqual([]);
});
