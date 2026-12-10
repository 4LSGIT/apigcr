// tests/followupsRoutes.test.js
//
// Follow-ups F4 — routes/api.followups.js gates, driven over HTTP through the real
// requireAuth + lib/capabilities (no copy of the module under test). Runs everywhere
// (CI has no MySQL lane): the db is a fake that answers only the auth plumbing and
// the list's reads with no rows — every refusal happens before a follow-up query, and
// the test asserts that. Behaviour on a real engine: tests/followupActions.mysql.test.js.
// Synthetic data only.
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-followups-routes';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-internal-key-followups';

const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const apiKeys = require('../lib/apiKeys');
const router = require('../routes/api.followups');

const KEYS = {
  view: { raw: 'yck_' + 'v'.repeat(22), row: { id: 31, label: 'view-bot', revoked_at: null, expires_at: null, scopes: ['followups.view'] } },   // secret-scan: allow
  manage: { raw: 'yck_' + 'm'.repeat(22), row: { id: 32, label: 'manage-bot', revoked_at: null, expires_at: null, scopes: ['followups.manage'] } }, // secret-scan: allow
  other: { raw: 'yck_' + 'o'.repeat(22), row: { id: 33, label: 'other-bot', revoked_at: null, expires_at: null, scopes: ['firm.lists'] } },  // secret-scan: allow
};
const byHash = Object.fromEntries(Object.values(KEYS).map((k) => [apiKeys.hashKey(k.raw), k.row]));

let followupSql = [];
const db = {
  query: jest.fn(async (sql, params) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO jwt_api_audit_log/.test(s)) return [{ affectedRows: 1 }];
    if (/FROM api_keys WHERE key_hash/.test(s)) { const r = byHash[params[0]]; return [r ? [{ ...r }] : []]; }
    if (/^UPDATE api_keys SET last_used_at/.test(s)) return [{ affectedRows: 1 }];
    if (/followup_/.test(s)) { followupSql.push(s); return [[]]; }
    if (/FROM app_settings/.test(s)) return [[]];   // F4b: the list names the default reviewer (none set here)
    if (/FROM users/.test(s)) { followupSql.push(s); return [[]]; }   // F4b flag / report: a recipient or name read
    throw new Error(`unexpected query: ${s.slice(0, 80)}`);
  }),
  getConnection: jest.fn(async () => { throw new Error('no transaction expected in this suite'); }),
};

let server, base;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(router);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((r) => server.close(r)));
beforeEach(() => { followupSql = []; db.getConnection.mockClear(); });

const tok = (roles, sub = 5) => ({ authorization: 'Bearer ' + jwt.sign(
  { sub, username: 'u', user_type: 1, user_auth: 'authorized', roles, aud: 'staff', ver: 1 }, process.env.JWT_SECRET, { expiresIn: '5m' }) });
async function call(method, path, headers) {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: method === 'POST' ? '{}' : undefined });
  let body = {}; try { body = await r.json(); } catch (_) { /* none */ }
  return { status: r.status, body };
}
const SEGS = Object.keys(router.ROUTE_ACTIONS);

test('the action segments are exactly the six of design §6', () => {
  expect(SEGS).toEqual(['done', 'snooze', 'not-needed', 'reassign', 'task', 'restore']);
});

test('no credentials → 401 on every route, no follow-up query', async () => {
  expect((await call('GET', '/api/followups', {})).status).toBe(401);
  expect((await call('GET', '/api/followups/7', {})).status).toBe(401);
  for (const s of SEGS) expect([s, (await call('POST', `/api/followups/7/${s}`, {})).status]).toEqual([s, 401]);
  expect(followupSql).toEqual([]);
});

test.each([[['automation']], [['form_dev']], [[]], [['bogus']]])('JWT roles %j → 403 on every route, no follow-up query', async (roles) => {
  const h = tok(roles);
  expect((await call('GET', '/api/followups', h)).status).toBe(403);
  expect((await call('GET', '/api/followups/7', h)).status).toBe(403);
  for (const s of SEGS) expect([s, (await call('POST', `/api/followups/7/${s}`, h)).status]).toEqual([s, 403]);
  expect(followupSql).toEqual([]);
});

test.each([[['staff']], [['attorney']], [['admin']], [['it']], [['su']]])('JWT roles %j read the list', async (roles) => {
  const r = await call('GET', '/api/followups', tok(roles));
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ status: 'success', rows: [], groups: [], counts: { open: 0, snoozed: 0 } });
  expect(r.body.firm_tz).toBe(require('../services/followupListService').FIRM_TZ);   // the page renders dates in the firm's zone
  expect(r.body).toHaveProperty('review_user_id', null);   // F4b: no reviewer setting → the dialog makes the person pick
});

// ── F4b: Flag (one item) and Report a problem (no item) ─────────────────────
const F4B = ['/api/followups/7/flag', '/api/followups/report'];
const send = (path, headers, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

test('F4b routes: no credentials → 401; a role without the capability → 403; no query', async () => {
  for (const p of F4B) expect([p, (await call('POST', p, {})).status]).toEqual([p, 401]);
  for (const p of F4B) expect([p, (await call('POST', p, tok(['form_dev']))).status]).toEqual([p, 403]);
  expect(followupSql).toEqual([]);
});

test('F4b routes: a view-scoped key → 403 naming followups.manage; a manage key and the internal key → 403 no_user; no query, no transaction', async () => {
  for (const p of F4B) {
    const v = await send(p, { 'x-api-key': KEYS.view.raw }, { note: 'x', to: 6 });
    expect([p, v.status, v.body.missingCapability]).toEqual([p, 403, 'followups.manage']);
    for (const raw of [KEYS.manage.raw, process.env.INTERNAL_API_KEY]) {
      const r = await send(p, { 'x-api-key': raw }, { note: 'x', to: 6 });
      expect([p, r.status, r.body.code]).toEqual([p, 403, 'no_user']);
    }
  }
  expect(followupSql).toEqual([]);
  expect(db.getConnection).not.toHaveBeenCalled();
});

test('F4b routes: a staff JWT with no note → 400 bad_input before any read', async () => {
  for (const p of F4B) {
    const r = await send(p, tok(['staff']), { note: '   ', to: 6 });
    expect([p, r.status, r.body.code]).toEqual([p, 400, 'bad_input']);
  }
  expect(followupSql).toEqual([]);
});

test('a view-scoped key reads; every action → 403 naming followups.manage, no transaction', async () => {
  const h = { 'x-api-key': KEYS.view.raw };
  expect((await call('GET', '/api/followups', h)).status).toBe(200);
  for (const s of SEGS) {
    const r = await call('POST', `/api/followups/7/${s}`, h);
    expect([s, r.status, r.body.missingCapability]).toEqual([s, 403, 'followups.manage']);
  }
  expect(db.getConnection).not.toHaveBeenCalled();
});

test('a manage-scoped key cannot read (view is its own capability) and cannot act (no user to record)', async () => {
  const h = { 'x-api-key': KEYS.manage.raw };
  const g = await call('GET', '/api/followups', h);
  expect([g.status, g.body.missingCapability]).toEqual([403, 'followups.view']);
  for (const s of SEGS) {
    const r = await call('POST', `/api/followups/7/${s}`, h);
    expect([s, r.status, r.body.code]).toEqual([s, 403, 'no_user']);
  }
  expect(db.getConnection).not.toHaveBeenCalled();
});

test('a key with another scope → 403; the internal (NULL-scope) key reads but cannot act', async () => {
  expect((await call('GET', '/api/followups', { 'x-api-key': KEYS.other.raw })).status).toBe(403);
  const n = { 'x-api-key': process.env.INTERNAL_API_KEY };
  expect((await call('GET', '/api/followups', n)).status).toBe(200);
  const r = await call('POST', '/api/followups/7/done', n);
  expect([r.status, r.body.code]).toEqual([403, 'no_user']);
  expect(db.getConnection).not.toHaveBeenCalled();
});

test('a bad list filter is a 400 before any follow-up query', async () => {
  const r = await call('GET', '/api/followups?state=bogus', tok(['staff']));
  expect([r.status, r.body.status]).toEqual([400, 'error']);
  expect(followupSql).toEqual([]);
});
