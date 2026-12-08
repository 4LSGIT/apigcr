/**
 * routes/api.hostRoutes.js — the Addresses API over the real service
 * (hosts-routes S2). Auth is stood in (the gate is jwtOrApiKey, the same as
 * /api/pages, pinned on source below); the service is real, on a small
 * in-memory table that enforces the unique (host, path) key the way the engine
 * does. The engine itself: tests/hostRoutes.mysql.test.js.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');

let mockAuth = { userId: 6 };
jest.mock('../lib/auth.jwtOrApiKey', () => (req, _res, next) => { req.auth = mockAuth; next(); });

const firmConfig = require('../lib/firmConfig');
const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');
const svc = require('../services/hostRouteService');

function memDb() {
  const rows = [];
  let seq = 0;
  const db = { rows, failNext: null, queries: 0 };
  db.query = async (sql, params = []) => {
    db.queries += 1;
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (db.failNext) { const e = db.failNext; db.failNext = null; throw e; }
    if (/^SELECT `\w+` AS v FROM `pages`/.test(s)) return [params[0] === 'promo' ? [{ v: 'promo' }] : []];
    if (/^SELECT `\w+` AS v FROM/.test(s)) return [[]];
    if (/^INSERT INTO host_routes SET/.test(s)) {
      const d = params[0];
      if (rows.some((r) => r.host === d.host && r.path === d.path)) { const e = new Error('dup'); e.code = 'ER_DUP_ENTRY'; throw e; }
      seq += 1;
      rows.push({ id: seq, mode: 'serve', src_tag: null, is_site: 0, active: 1, created_by: null, updated_by: null, ...d });
      return [{ insertId: seq }];
    }
    if (/^UPDATE host_routes SET/.test(s)) {
      const r = rows.find((x) => x.id === params[1]);
      const d = params[0];
      if (rows.some((x) => x !== r && x.host === (d.host || r.host) && x.path === (d.path !== undefined ? d.path : r.path))) { const e = new Error('dup'); e.code = 'ER_DUP_ENTRY'; throw e; }
      Object.assign(r, d);
      return [{ affectedRows: 1 }];
    }
    if (/^DELETE FROM host_routes WHERE id = \?/.test(s)) {
      const i = rows.findIndex((x) => x.id === params[0]);
      if (i >= 0) rows.splice(i, 1);
      return [{ affectedRows: i >= 0 ? 1 : 0 }];
    }
    if (/FROM host_routes WHERE id = \?/.test(s)) return [rows.filter((x) => x.id === params[0])];
    if (/FROM host_routes ORDER BY host, path/.test(s)) return [[...rows].sort((a, b) => (a.host + a.path).localeCompare(b.host + b.path))];
    return [[]];
  };
  return db;
}

let server, base, db, errSpy;
const call = async (method, p, body) => {
  const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};

beforeAll((done) => {
  seedPublicHosts('4lsg.com,www.4lsg.com');
  process.env.APP_URL = 'https://app.4lsg.com';
  firmConfig._test({ resetCache: true });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(require('../routes/api.hostRoutes'));
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => {
  resetPublicHosts(); delete process.env.APP_URL;
  firmConfig._test({ resetCache: true });
  if (server.closeAllConnections) server.closeAllConnections();
  server.close(done);
});
beforeEach(() => {
  db = memDb(); mockAuth = { userId: 6 }; svc._reset();
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => errSpy.mockRestore());

const BODY = { host: '4lsg.com', path: '/offer', kind: 'page', target: 'promo' };

test('every route is behind jwtOrApiKey — the gate /api/pages uses', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'api.hostRoutes.js'), 'utf8');
  const routes = src.match(/^router\.(get|post|patch|delete)\([^\n]+/gm);
  expect(routes).toHaveLength(4);
  for (const line of routes) expect(line).toMatch(/^router\.\w+\('\/api\/host-routes(\/:id)?', jwtOrApiKey, async/);
});

test('create → list (with the public hosts, primary first) → patch → delete', async () => {
  const made = await call('POST', '/api/host-routes', BODY);
  expect(made.status).toBe(200);
  expect(made.body).toMatchObject({ status: 'success', route: { id: 1, host: '4lsg.com', path: '/offer', kind: 'page', target: 'promo', mode: 'serve', active: true, is_site: false, created_by: 6 } });

  const listed = await call('GET', '/api/host-routes');
  expect(listed.body.hosts).toEqual(['4lsg.com', 'www.4lsg.com']);
  // what each host does, the firm's primary first; never the row's id or status
  expect(listed.body.host_rows).toEqual([
    { hostname: '4lsg.com', is_primary: true, redirect_to_primary: false, redirects_to: null, brand_id: null },
    { hostname: 'www.4lsg.com', is_primary: false, redirect_to_primary: true, redirects_to: '4lsg.com', brand_id: null },
  ]);
  expect(listed.body.routes.map((r) => r.id)).toEqual([1]);

  // S3c: a brand's hosts lead and redirect inside their own group
  seedPublicHosts([
    { id: 1, hostname: '4lsg.com', is_primary: 1, redirect_to_primary: 0, brand_id: null },
    { id: 2, hostname: 'www.4lsg.com', is_primary: 0, redirect_to_primary: 1, brand_id: null },
    { id: 3, hostname: 'www.vmc.example', is_primary: 0, redirect_to_primary: 1, brand_id: 7 },
    { id: 4, hostname: 'vmc.example', is_primary: 1, redirect_to_primary: 0, brand_id: 7 },
    { id: 5, hostname: 'solo.example', is_primary: 0, redirect_to_primary: 1, brand_id: 9 },
  ]);
  try {
    const branded = await call('GET', '/api/host-routes');
    expect(branded.body.hosts).toEqual(['4lsg.com', 'www.4lsg.com', 'vmc.example', 'www.vmc.example', 'solo.example']);
    expect(branded.body.host_rows.slice(2)).toEqual([
      { hostname: 'vmc.example', is_primary: true, redirect_to_primary: false, redirects_to: null, brand_id: 7 },
      { hostname: 'www.vmc.example', is_primary: false, redirect_to_primary: true, redirects_to: 'vmc.example', brand_id: 7 },
      // alone in its group it leads it, whatever its flags say
      { hostname: 'solo.example', is_primary: true, redirect_to_primary: true, redirects_to: null, brand_id: 9 },
    ]);
  } finally { seedPublicHosts('4lsg.com,www.4lsg.com'); }

  mockAuth = { userId: 5 };
  const patched = await call('PATCH', '/api/host-routes/1', { mode: 'redirect', active: false });
  expect(patched.body.route).toMatchObject({ mode: 'redirect', active: false, updated_by: 5, created_by: 6 });

  expect((await call('DELETE', '/api/host-routes/1')).body).toEqual({ status: 'success' });
  expect(db.rows).toHaveLength(0);
});

test('an API key (no user id) writes NULL audit columns, never a made-up user', async () => {
  mockAuth = { keyId: 12 };
  const made = await call('POST', '/api/host-routes', BODY);
  expect(made.body.route.created_by).toBeNull();
});

test('a refused row is a 400 carrying the rule', async () => {
  const r = await call('POST', '/api/host-routes', { ...BODY, host: 'app.4lsg.com' });
  expect(r).toEqual({ status: 400, body: { status: 'error', message: 'host app.4lsg.com is the app host — public addresses never serve there' } });
  expect((await call('POST', '/api/host-routes', { ...BODY, path: '/x' })).body.message).toMatch(/one-character/);
  expect((await call('POST', '/api/host-routes', { ...BODY, target: 'nope' })).body.message).toBe('no page "nope" exists');
  expect((await call('PATCH', '/api/host-routes/1', {})).status).toBe(404);
  await call('POST', '/api/host-routes', BODY);
  expect(await call('PATCH', '/api/host-routes/1', {})).toEqual({ status: 400, body: { status: 'error', message: 'No updatable fields provided' } });
  expect(db.rows).toHaveLength(1);
});

test('a taken address is a 409, on create and on a PATCH that moves onto it', async () => {
  await call('POST', '/api/host-routes', BODY);
  expect(await call('POST', '/api/host-routes', BODY)).toEqual({ status: 409, body: { status: 'error', message: 'That address is already in use' } });
  await call('POST', '/api/host-routes', { ...BODY, path: '/other' });
  expect((await call('PATCH', '/api/host-routes/2', { path: '/offer' })).status).toBe(409);
  // the same path on ANOTHER host is a different address
  expect((await call('POST', '/api/host-routes', { ...BODY, host: 'www.4lsg.com' })).status).toBe(200);
});

test('an unknown or malformed id is a 404 that never reaches the database', async () => {
  await call('POST', '/api/host-routes', BODY);
  for (const id of ['0', 'abc', '1e3', '-1', '12345678901', '1.0', '01', ' 1']) {
    db.queries = 0;
    expect([id, (await call('PATCH', `/api/host-routes/${encodeURIComponent(id)}`, { active: false })).status]).toEqual([id, 404]);
    expect([id, (await call('DELETE', `/api/host-routes/${encodeURIComponent(id)}`)).status]).toEqual([id, 404]);
    expect([id, db.queries]).toEqual([id, 0]);
  }
  // a well-formed id that is not there: looked up, 404, nothing touched
  expect((await call('PATCH', '/api/host-routes/99', { active: false })).status).toBe(404);
  expect((await call('DELETE', '/api/host-routes/99')).status).toBe(404);
  expect(db.rows).toHaveLength(1);
  expect(db.rows[0].active).toBe(1);
});

test('an unexpected failure is a 500 with no detail', async () => {
  db.failNext = Object.assign(new Error('ECONNRESET secret-host:3306'), { code: 'ECONNRESET' });
  const r = await call('GET', '/api/host-routes');
  expect(r).toEqual({ status: 500, body: { status: 'error', message: 'Failed to list addresses' } });
  db.failNext = new Error('boom');
  const w = await call('POST', '/api/host-routes', BODY);
  expect(w).toEqual({ status: 500, body: { status: 'error', message: 'Failed to save the address' } });
});

test('a write here drops the lookup cache, so the address serves at once on this instance', async () => {
  const lookupDb = { n: 0, query: async (sql) => { if (/WHERE active = 1/.test(sql)) { lookupDb.n += 1; return [db.rows.filter((r) => r.active)]; } return [[]]; } };
  expect(await svc.lookup(lookupDb, '4lsg.com', '/offer')).toBeNull();
  await call('POST', '/api/host-routes', BODY);
  expect(await svc.lookup(lookupDb, '4lsg.com', '/offer')).toMatchObject({ target: 'promo' });
  expect(lookupDb.n).toBe(2);
});
