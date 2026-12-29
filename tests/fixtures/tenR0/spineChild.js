// tests/fixtures/tenR0/spineChild.js
//
// The CHILD PROCESS of tests/tenantRenumber.mysql.test.js (tenancy R0): the
// real tenant spine — lib/tenant.js, lib/tenantRegistry.js, lib/tenantDb.js
// and the pool modules — loaded by plain `node`, so lib/tenant.js reads env
// IMPLICIT_TENANT_ID at its load exactly as the service does, and none of the
// jest-only branches exists. It boots the registry the way server.js does
// (tenantRegistry.boot()), says what it found, and exits. NOT a test, never
// loaded by jest, loads no `.env`.
//
// It refuses to start unless its environment was built for it: a vetted host
// and a port that is not 3306 (production on a dev machine), every database
// name ending in `_test`. Two modules are replaced at their boundary before
// anything loads, as tests/helpers/isolationServer.js does: dotenv (reads
// nothing) and lib/dbTarget.js (the real answer, on the vetted port — the
// main pool, a tenant's app pool and the registry pool pass no port).
//
// Output: ONE line of JSON on stdout, prefixed `TEN_R0 `.
//   { implicit: { id, slug }, platformId, platformIsImplicit,
//     boot: { ok, live } | { ok: false, code, cause, rule, tenantId },
//     all: [ids], active: [ids], platform: { id, slug } | null,
//     pools: [{ tenant, database, user, port }],
//     owners: { <host>: { kind, tenantId } },
//     tokens: { stamped: { <id>: tn }, legacy: { <id>: bool } },
//     tasks: { <id>: name }, loopback: { <id>: header value } }
// TEN_R0_HOSTS is a comma-separated list of host names to ask ownerOfHost.
'use strict';

const fatal = (text) => { process.stderr.write(`[tenR0 spineChild] ${text}\n`); process.exit(3); };

const DB_HOST = process.env.TEN_R0_DB_HOST;
const DB_PORT = Number(process.env.TEN_R0_DB_PORT);
if (process.env.JEST_WORKER_ID !== undefined) fatal('this file is the child process — jest must not load it');
if (process.env.NODE_ENV === 'test') fatal('NODE_ENV=test would switch the jest-only branches on');
if (!DB_HOST || !Number.isInteger(DB_PORT) || DB_PORT <= 0 || DB_PORT === 3306) fatal('no vetted database target (3306 is production on a dev machine)');
if (process.env.host !== DB_HOST) fatal('env host is not the vetted host');
for (const k of ['database', 'MASTER_DATABASE']) {
  if (!/^[a-z0-9_]+_test$/.test(String(process.env[k] || ''))) fatal(`env ${k} is not a *_test database`);
}
for (const k of ['INSTANCE_CONNECTION_NAME', 'INSTANCE_CONNECTION_NAME_RO', 'INSTANCE_CONNECTION_NAME_REPORT', 'host_ro', 'host_report', 'database_ro', 'database_report']) {
  if (process.env[k] !== undefined) fatal(`env ${k} must not be set here`);
}

const path = require('path');
const ROOT = path.join(__dirname, '..', '..', '..');
const stub = (id, exports) => { require.cache[id] = { id, filename: id, loaded: true, exports, children: [], paths: [] }; };

stub(require.resolve('dotenv'), { config: () => ({ parsed: {} }) });
const targetId = require.resolve(path.join(ROOT, 'lib', 'dbTarget.js'));
const realTarget = require(targetId);
stub(targetId, {
  ...realTarget,
  dbTarget(opts) {
    const real = realTarget.dbTarget(opts);
    if (real.socket) throw new Error('spineChild: a socket target');
    if (real.config.host !== DB_HOST) throw new Error('spineChild: a target on another host');
    return { ...real, config: { host: DB_HOST, port: DB_PORT }, label: `${DB_HOST}:${DB_PORT}` };
  },
});
// the alert sink is not part of this proof: what the loader would raise is counted, never written
const raised = [];
stub(require.resolve(path.join(ROOT, 'lib', 'alerting.js')), { alert: (_db, o) => { raised.push(o && o.kind); return Promise.resolve(); } });

const quiet = { log: console.log, warn: console.warn, error: console.error };
console.log = () => {}; console.warn = () => {}; console.error = () => {};

(async () => {
  const out = {};
  let tenant;
  try {
    tenant = require(path.join(ROOT, 'lib', 'tenant'));
  } catch (e) {
    out.loadError = String(e && e.message);
    process.stdout.write(`TEN_R0 ${JSON.stringify(out)}\n`);
    process.exit(0);
  }
  const registry = require(path.join(ROOT, 'lib', 'tenantRegistry'));
  const tenantDb = require(path.join(ROOT, 'lib', 'tenantDb'));
  out.implicit = { id: tenant.implicit().id, slug: tenant.implicit().slug };
  out.rules = { IMPLICIT_ID: tenant.rules.IMPLICIT_ID, PLATFORM_ID: tenant.rules.PLATFORM_ID };
  try {
    out.boot = { ok: true, live: await registry.boot() };
  } catch (e) {
    const c = (e && e.cause) || {};
    out.boot = { ok: false, code: e && e.code, cause: c.code || null, rule: c.rule || null, tenantId: c.tenantId === undefined ? null : c.tenantId, health: registry.health().lastErrorCode };
  }
  out.all = tenant.all().map((t) => t.id);
  out.active = tenant.active().map((t) => t.id);
  const p = tenant.platform();
  out.platform = p ? { id: p.id, slug: p.slug } : null;
  out.platformIsImplicit = p === tenant.implicit();
  out.records = Object.fromEntries(tenant.all().map((t) => { const r = tenant.record(t); return [t.id, { slug: t.slug, dbName: r.dbName, status: r.status, hosts: r.hosts.map((h) => h.hostname) }]; }));
  out.pools = [];
  if (out.boot.ok) {
    for (const t of tenant.all()) {
      try {
        const [rows] = await tenantDb.getDb(t).query('SELECT DATABASE() AS d, SUBSTRING_INDEX(CURRENT_USER(), \'@\', 1) AS u, @@port AS p');
        out.pools.push({ tenant: t.id, database: rows[0].d, user: rows[0].u, port: Number(rows[0].p) });
      } catch (e) { out.pools.push({ tenant: t.id, error: String((e && e.code) || 'ERROR') }); }
    }
  }
  out.owners = {};
  for (const h of String(process.env.TEN_R0_HOSTS || '').split(',').filter(Boolean)) {
    const o = tenant.ownerOfHost(h);
    out.owners[h] = { kind: o.kind, tenantId: o.kind === 'tenant' ? o.tenant.id : o.kind === 'held' ? o.tenantId : null };
  }
  const tokenTenant = require(path.join(ROOT, 'lib', 'tokenTenant'));
  const doorbell = require(path.join(ROOT, 'lib', 'doorbellTenant'));
  const loopback = require(path.join(ROOT, 'lib', 'loopbackTenant'));
  out.tokens = { stamped: {}, legacy: {}, cross: {} };
  out.tasks = {}; out.loopback = {}; out.absentTaskHeader = {};
  for (const t of tenant.all()) {
    out.tokens.stamped[t.id] = tokenTenant.stamp({ sub: 6 }, t).tn;
    out.tokens.legacy[t.id] = tokenTenant.legacyAllowed(t);
    // a token stamped tn:1 (minted when the firm was tenant 1), judged on each tenant of this process
    out.tokens.cross[t.id] = tokenTenant.check({ sub: 6, tn: 1 }, t);
    out.tasks[t.id] = doorbell.taskName('job', t, '41');
    out.loopback[t.id] = loopback.headersFor(t)[loopback.HEADER];
    out.absentTaskHeader[t.id] = doorbell.judge({ tenant: t, headers: {} });
  }
  out.raised = raised;
  process.stdout.write(`TEN_R0 ${JSON.stringify(out)}\n`);
  process.exit(0);
})().catch((e) => { quiet.error(e); process.stdout.write(`TEN_R0 ${JSON.stringify({ crash: String(e && e.message) })}\n`); process.exit(4); });
