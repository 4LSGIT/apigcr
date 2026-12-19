// Run by tests/tokenTenant.test.js in a plain node child — no jest, so neither
// NODE_ENV=test nor JEST_WORKER_ID is set. lib/tokenTenant.js lets a holder
// with NO tenant resolve to the implicit tenant only under jest; this shows
// what the server process does instead. Prints one JSON object.
//
// NO REAL POOL: on a dev machine a pool module dials production. The three are
// replaced in the module cache BEFORE anything can require them, and the test
// asserts no query was attempted.
'use strict';
const path = require('path');
const root = path.join(__dirname, '..', '..');

let poolQueries = 0;
const fakePool = {
  query: () => { poolQueries += 1; return Promise.reject(new Error('fixture: no database')); },
  execute: () => { poolQueries += 1; return Promise.reject(new Error('fixture: no database')); },
};
for (const m of ['db', 'dbReadonly', 'dbReport']) {
  const p = require.resolve(path.join(root, 'startup', m));
  require.cache[p] = { id: p, filename: p, loaded: true, exports: fakePool, children: [], paths: [] };
}

console.error = () => {};                       // the refusal lines are asserted under jest

const tenant = require(path.join(root, 'lib', 'tenant'));
const tokenTenant = require(path.join(root, 'lib', 'tokenTenant'));
const su = require(path.join(root, 'lib', 'auth.superuser'));
const tickets = require(path.join(root, 'lib', 'uploadTicket'));
const portalAuth = require(path.join(root, 'services', 'portalAuthService'));
const booking = require(path.join(root, 'routes', 'booking'));

const A = tenant.implicit();
const name = (fn) => { try { return fn(); } catch (e) { return e instanceof TypeError ? 'TypeError' : `other: ${e.message}`; } };

(async () => {
  const out = {
    env: { NODE_ENV: process.env.NODE_ENV ?? null, JEST_WORKER_ID: process.env.JEST_WORKER_ID ?? null },
    tenants: tenant.all().length,
    tenantSeam: typeof tenant._test === 'function',
  };
  out.ofRequest = name(() => tokenTenant.ofRequest({}));
  out.ofArgument = name(() => tokenTenant.ofArgument(undefined));
  out.forVerify = tokenTenant.forVerify({ method: 'GET', originalUrl: '/x' });
  out.checkRequest = tokenTenant.checkRequest(tokenTenant.stamp({ sub: 1 }, A), {});

  out.mintElevationToken = name(() => su.mintElevationToken(6));
  const elev = su.mintElevationToken(6, A);
  out.verifyElevationToken = su.verifyElevationToken(elev, 6);
  out.verifyElevationTokenNamed = su.verifyElevationToken(elev, 6, A);

  const before = poolQueries;
  const db = { query: () => { poolQueries += 1; return Promise.resolve([[]]); } };
  out.verifyPin = await portalAuth.verifyPin(db, { identifier: '2485550100', pin: '123456' })
    .then(() => 'resolved', (e) => (e instanceof TypeError ? 'TypeError' : `other: ${e.message}`));
  out.verifyPinQueries = poolQueries - before;
  poolQueries = before;

  out.ticketSign = name(() => tickets.sign({ path: '/a/b.pdf' }));
  const ticket = tickets.sign({ path: '/a/b.pdf' }, undefined, A);
  try { tickets.verify(ticket); out.ticketVerify = 'accepted'; } catch (e) { out.ticketVerify = { status: e.status, message: e.message }; }
  out.ticketVerifyNamed = tickets.verify(ticket, A).path;

  out.signTs = name(() => booking._test.signTs(Date.now()));

  out.stamped = tokenTenant.stamp({ sub: 1 }, A);
  out.checkNamed = tokenTenant.check(out.stamped, A);
  out.claimlessOnImplicit = tokenTenant.check({ sub: 1 }, A);
  out.poolQueries = poolQueries;
  process.stdout.write(`\n${JSON.stringify(out)}\n`);
  process.exit(0);
})().catch((e) => { process.stdout.write(`\n${JSON.stringify({ fixtureError: String(e && e.stack || e) })}\n`); process.exit(1); });
