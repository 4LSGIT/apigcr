// Run by tests/tokenTenant.chain.test.js in a plain node child — no jest, so
// neither NODE_ENV=test nor JEST_WORKER_ID is set and lib/tokenTenant.js has no
// allowance for a request without a tenant. Loads the REAL server.js (one
// registry tenant, as production today), serves it on a loopback port and
// reports what each verify site answers with req.tenant in place and with
// req.tenant deleted by a probe middleware. Prints one JSON object.
//
// NO REAL POOL, NO .env: `dotenv`, the three pool modules and startup/init are
// replaced in the module cache BEFORE server.js can require them, and the
// parent asserts the stand-ins are what the app holds.
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const Module = require('module');
const root = path.join(__dirname, '..', '..');

const lines = [];
for (const m of ['log', 'warn', 'error']) console[m] = (...a) => { lines.push(a.join(' ')); };

const put = (file, exports) => { require.cache[file] = { id: file, filename: file, loaded: true, exports, children: [], paths: [] }; };

const bcrypt = require(require.resolve('bcrypt', { paths: [root] }));
const HASH = bcrypt.hashSync('correct horse', 4);
const fakePool = {
  __fake: true,
  query: async (sql) => {
    const f = String(sql).replace(/\s+/g, ' ').trim();
    if (/FROM users u .* WHERE u\.username = \?/.test(f)) return [[{ user: 6, username: 'IT', user_type: 1, user_auth: 'authorized', roles: 'su,it', password_hash: HASH }], []];
    if (/^SELECT portal_enabled, portal_session_version FROM contacts/.test(f)) return [[{ portal_enabled: 1, portal_session_version: 3 }], []];
    return [[], []];
  },
  execute: async () => [[], []],
  withTransaction: async (fn) => fn(fakePool),
  getConnection: async () => ({ query: async () => [[], []], execute: async () => [[], []], release() {}, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {} }),
};
put(require.resolve('dotenv', { paths: [root] }), { config: () => ({}) });
const poolPaths = ['db', 'dbReadonly', 'dbReport'].map((m) => require.resolve(path.join(root, 'startup', m)));
for (const p of poolPaths) put(p, fakePool);
put(require.resolve(path.join(root, 'startup', 'init')), () => {});

// the probe router: a module that exists only in the cache, mounted first
const probePath = path.join(root, 'routes', '__t6Probe.js');
const realResolve = Module._resolveFilename;
Module._resolveFilename = function resolveProbe(request, ...rest) {
  return request === './routes/__t6Probe.js' ? probePath : realResolve.call(this, request, ...rest);
};
const reached = [];
{
  const express = require(require.resolve('express', { paths: [root] }));
  const jwtOrApiKey = require(path.join(root, 'lib', 'auth.jwtOrApiKey'));
  const requireAuth = require(path.join(root, 'lib', 'auth.requireAuth'));
  const su = require(path.join(root, 'lib', 'auth.superuser'));
  const router = express.Router();
  const ok = (req, res) => res.json({ ok: true });
  const hit = (req, res) => { reached.push(req.originalUrl); res.json({ ok: true }); };
  const drop = (req, _res, next) => { delete req.tenant; next(); };
  for (const [prefix, pre, end] of [['/__t6', [], ok], ['/__t6/dropped', [drop], hit]]) {
    router.get(`${prefix}/jwtOrApiKey`, ...pre, jwtOrApiKey, end);
    router.get(`${prefix}/requireAuth-staff`, ...pre, requireAuth({ audience: 'staff' }), end);
    router.get(`${prefix}/requireAuth-contact`, ...pre, requireAuth({ audience: 'contact' }), end);
    router.get(`${prefix}/elevation`, ...pre, ...su.superuserOnlyFor('t6_probe'), end);
  }
  router.post('/__t6/dropped/login', drop, (req, _res, next) => { req.url = '/login'; next(); });
  put(probePath, router);
}

const express = require(require.resolve('express', { paths: [root] }));
const realReaddir = fs.readdirSync;
const routesDir = path.join(root, 'routes');
let routers = 0;
fs.readdirSync = function readdirWithProbe(p, ...rest) {
  const out = realReaddir.call(fs, p, ...rest);
  if (rest.length === 0 && path.resolve(String(p)) === routesDir) { routers = out.filter((f) => f.endsWith('.js')).length; return ['__t6Probe.js', ...out]; }
  return out;
};
let app;
const realListen = express.application.listen;
express.application.listen = function captureApp() { app = this; return { close() {} }; };
global.__ycProcessGuards = true;

(async () => {
  require(path.join(root, 'server.js'));
  express.application.listen = realListen;
  fs.readdirSync = realReaddir;

  const jwt = require(require.resolve('jsonwebtoken', { paths: [root] }));
  const tenant = require(path.join(root, 'lib', 'tenant'));
  const tokenTenant = require(path.join(root, 'lib', 'tokenTenant'));
  const su = require(path.join(root, 'lib', 'auth.superuser'));
  const SECRET = process.env.JWT_SECRET;
  const A = tenant.implicit();
  const STAFF = { sub: 6, username: 'IT', user_auth: 'authorized', aud: 'staff', roles: ['su'] };
  const CONTACT = { sub: 77, aud: 'contact', ver: 3 };
  const sign = (p, secret = SECRET) => jwt.sign(p, secret, { expiresIn: 600 });
  const tokens = {
    staff: sign(tokenTenant.stamp(STAFF, A)), contact: sign(tokenTenant.stamp(CONTACT, A)),
    staffClaimless: sign(STAFF), contactClaimless: sign(CONTACT),
    staffForged: sign(tokenTenant.stamp(STAFF, A), 'not-the-secret'), contactForged: sign(tokenTenant.stamp(CONTACT, A), 'not-the-secret'),
    elevation: su.mintElevationToken(6, A),
  };

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let n = 0;
  const get = async (pathname, token, elevation, init = {}) => {
    const res = await fetch(base + pathname, {
      ...init,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(elevation ? { 'x-su-elevation': elevation } : {}),
        'x-forwarded-for': `10.8.0.${++n}`, ...(init.headers || {}) },
      redirect: 'manual', signal: AbortSignal.timeout(8000),
    });
    return { status: res.status, body: await res.text() };
  };

  const out = {
    env: { NODE_ENV: process.env.NODE_ENV ?? null, JEST_WORKER_ID: process.env.JEST_WORKER_ID ?? null },
    tenants: tenant.all().length,
    routers,
    poolsAreFake: poolPaths.every((p) => require(p) === fakePool),
    kept: {}, claimless: {}, forged: {}, dropped: {},
  };
  const SITES = [['jwtOrApiKey', 'staff'], ['requireAuth-staff', 'staff'], ['requireAuth-contact', 'contact']];
  for (const [site, kind] of SITES) {
    out.kept[site] = (await get(`/__t6/${site}`, tokens[kind])).status;
    out.claimless[site] = (await get(`/__t6/${site}`, tokens[`${kind}Claimless`])).status;
    out.forged[site] = await get(`/__t6/${site}`, tokens[`${kind}Forged`]);
    out.dropped[site] = await get(`/__t6/dropped/${site}`, tokens[kind]);
  }
  out.kept.elevation = (await get('/__t6/elevation', tokens.staff, tokens.elevation)).status;
  // a tenant-less request is refused by jwtOrApiKey before the elevation check: the staff site's answer
  out.forged.elevation = await get('/__t6/elevation', tokens.staffForged, tokens.elevation);
  out.dropped.elevation = await get('/__t6/dropped/elevation', tokens.staff, tokens.elevation);

  const login = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'IT', password: 'correct horse' }) };
  const kept = await get('/login', null, null, login);
  out.loginKept = { status: kept.status, tn: kept.status === 200 ? jwt.decode(JSON.parse(kept.body).token).tn : null };
  out.loginDropped = await get('/__t6/dropped/login', null, null, login);

  out.reached = reached;
  out.lines = lines.filter((l) => l.startsWith('[auth]'));
  process.stdout.write(`\n${JSON.stringify(out)}\n`);
  process.exit(0);
})().catch((e) => { process.stdout.write(`\n${JSON.stringify({ fixtureError: String(e && e.stack || e) })}\n`); process.exit(1); });
