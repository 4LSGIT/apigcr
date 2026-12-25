// tests/helpers/isolationServer.js
//
/**
 * The CHILD PROCESS of tests/tenantIsolation.mysql.test.js (tenancy S6a): the
 * real server.js, booted by plain `node` — not by jest — so every branch the
 * production process takes is the one taken here. Under jest five modules
 * refuse to open a pool (lib/tenantRegistry.js, lib/firmConfig.js,
 * lib/publicHosts.js, lib/appBuild.js, lib/healthProbe.js) and lib/tenant.js
 * ignores countNoAmbient(); in this process JEST_WORKER_ID is unset and
 * NODE_ENV is not 'test', so none of those branches exists (asserted below).
 *
 * NOT a test, never loaded by jest, loads no `.env`. It refuses to start
 * unless its environment was built for it: a vetted host and a port that is
 * not 3306, every database name ending in `_test`.
 *
 * WHAT IS REPLACED — four modules at their boundary, in require.cache, before
 * server.js loads; everything else is the repository's own code:
 *   dotenv              config() reads nothing. On a dev machine `.env` is
 *                       the production login; this process gets its whole
 *                       environment from the suite.
 *   lib/dbTarget.js     the real function, with the PORT added. The main
 *                       pool, every tenant's app pool and the registry pool
 *                       pass no port (mysql2's default, 3306 — production on
 *                       a dev machine); here every target is the vetted
 *                       host:port, a socket target is refused, and a host
 *                       that is not the vetted one is refused. The same seam
 *                       as tests/tenantPools.mysql.test.js (roleTarget).
 *   nodemailer          createTransport() → a recorder. Nothing is sent; what
 *                       would have been is kept for op `state`.
 *   @google-cloud/tasks CloudTasksClient → a recorder that DELIVERS a task the
 *                       way Cloud Tasks does: a POST to the task's own URL,
 *                       which here means this process through the front door
 *                       (the door header + x-original-host = the URL's host),
 *                       with the task's own headers. Delivery can be turned
 *                       off (op `deliver`).
 * And one guard: dns.lookup of any name but localhost fails and is recorded
 * (`egress`) — nothing in this process may reach another machine.
 *
 * THE CONTROL CHANNEL is node's IPC (process.send): { id, op, args } →
 * { id, ok, value | error: { code, message } }. Ops:
 *   state     what the recorders hold: mails, tasks, egress, the no-ambient tally
 *   pools     every pool of every live tenant, as its own config says:
 *             { tenant, role, host, port, database, user } (and the registry's)
 *   refresh   lib/tenantRegistry.js refresh(), awaited → live and active ids
 *   alert     lib/alerting.js alert() on lib/tenantDb.js getDb(tenant id)
 *   direct    one named call made OUTSIDE any tenant ambient, or inside a
 *             named tenant's: cfg, firmTz, current, enqueueJob, ownerOfHost,
 *             uploadTicket (lib/uploadTicket.js sign), fieldDefKeys
 *             (services/fieldDefService.js listActive), getDbOfLookAlike
 *   deliver   turn the task recorder's delivery on or off
 *   selfCall  one request from this process to itself on loopback, carrying
 *             lib/loopbackTenant.js headersFor(tenant) — what the MCP tools send
 */
'use strict';

const fatal = (text) => { process.stderr.write(`[isolationServer] ${text}\n`); process.exit(3); };

const DB_HOST = process.env.S6A_DB_HOST;
const DB_PORT = Number(process.env.S6A_DB_PORT);
const APP_PORT = Number(process.env.PORT);
if (process.env.JEST_WORKER_ID !== undefined) fatal('this file is the child process — jest must not load it');
if (process.env.NODE_ENV === 'test') fatal('NODE_ENV=test would switch the jest-only branches on');
if (typeof process.send !== 'function') fatal('no IPC channel — started by the suite only');
if (!DB_HOST || !Number.isInteger(DB_PORT) || DB_PORT <= 0 || DB_PORT === 3306) fatal('no vetted database target (3306 is production on a dev machine)');
if (process.env.host !== DB_HOST) fatal('env host is not the vetted host');
for (const k of ['database', 'MASTER_DATABASE']) {
  if (!/^[a-z0-9_]+_test$/.test(String(process.env[k] || ''))) fatal(`env ${k} is not a *_test database`);
}
for (const k of ['INSTANCE_CONNECTION_NAME', 'INSTANCE_CONNECTION_NAME_RO', 'INSTANCE_CONNECTION_NAME_REPORT', 'host_ro', 'host_report', 'database_ro', 'database_report']) {
  if (process.env[k] !== undefined) fatal(`env ${k} must not be set here`);
}
if (!Number.isInteger(APP_PORT) || APP_PORT <= 0) fatal('no PORT');

const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const stub = (id, exports) => { require.cache[id] = { id, filename: id, loaded: true, exports, children: [], paths: [] }; };

// ── dotenv: reads nothing ───────────────────────────────────────────────────
stub(require.resolve('dotenv'), { config: () => ({ parsed: {} }) });

// ── lib/dbTarget.js: the real answer, on the vetted port ────────────────────
const targetId = require.resolve(path.join(ROOT, 'lib', 'dbTarget.js'));
const realTarget = require(targetId);
const targets = [];
stub(targetId, {
  ...realTarget,
  dbTarget(opts) {
    const real = realTarget.dbTarget(opts);
    if (real.socket) throw new Error('isolationServer: a socket target');
    if (real.config.host !== DB_HOST) throw new Error('isolationServer: a target on another host');
    targets.push({ asked: real.config.port === undefined ? null : Number(real.config.port) });
    return { ...real, config: { host: DB_HOST, port: DB_PORT }, label: `${DB_HOST}:${DB_PORT}` };
  },
});

// ── nodemailer: a recorder ──────────────────────────────────────────────────
const mails = [];
stub(require.resolve('nodemailer'), {
  createTransport(options = {}) {
    return {
      async sendMail(m = {}) {
        mails.push({ smtpUser: (options.auth && options.auth.user) || null, smtpHost: options.host || null, from: String(m.from || ''), to: String(m.to || ''), subject: String(m.subject || ''), text: String(m.text || ''), html: String(m.html || '') });
        return { messageId: `<s6a-${mails.length}@isolation.example.test>`, response: '250 recorded', accepted: [m.to], rejected: [] };
      },
      async verify() { return true; },
      close() {},
    };
  },
});

// ── @google-cloud/tasks: a recorder that delivers through the front door ────
const tasks = [];
let deliver = true;
const http = require('http');
function post(urlText, headers, body) {
  return new Promise((resolve) => {
    const u = new URL(urlText);
    const req = http.request({ host: '127.0.0.1', port: APP_PORT, method: 'POST', path: u.pathname + u.search, timeout: 20000,
      headers: { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-yc-front-door': process.env.FRONT_DOOR_SECRET, 'x-original-host': u.host } }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: text.slice(0, 2000) }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ status: 0, body: String(e && e.message) }));
    req.end(body);
  });
}
class CloudTasksClient {
  async getProjectId() { return 's6a-project'; }
  queuePath(p, l, q) { return `projects/${p}/locations/${l}/queues/${q}`; }
  taskPath(p, l, q, t) { return `${this.queuePath(p, l, q)}/tasks/${t}`; }
  async getQueue() { return [{}]; }
  async createTask({ task }) {
    const h = task.httpRequest;
    const row = { name: String(task.name).split('/').pop(), url: h.url, taskTenant: h.headers['x-yc-task-tenant'] || null, hasKey: !!h.headers['x-api-key'], delivering: deliver, delivered: null };
    tasks.push(row);
    if (deliver) {
      const body = h.body ? Buffer.from(h.body, 'base64').toString('utf8') : '{}';
      // not awaited by createTask: Cloud Tasks delivers after it has answered
      // …and not before the task's own schedule time (a job is claimable only once it is due); the wait is bounded
      const wait = Math.max(0, Math.min(10000, (Number(task.scheduleTime && task.scheduleTime.seconds) || 0) * 1000 - Date.now()));
      row.done = new Promise((r) => { setTimeout(r, wait); }).then(() => post(h.url, h.headers, body)).then((r) => { row.delivered = r; });
    }
    return [{ name: task.name }];
  }
}
stub(require.resolve('@google-cloud/tasks'), { CloudTasksClient });

// ── nothing leaves the machine ──────────────────────────────────────────────
const egress = [];
const dns = require('dns');
const realLookup = dns.lookup;
dns.lookup = function lookup(name, options, cb) {
  const done = typeof options === 'function' ? options : cb;
  if (name === 'localhost' || name === '127.0.0.1' || name === '::1') return realLookup.call(dns, name, options, cb);
  egress.push(String(name));
  const err = Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: 'ENOTFOUND', hostname: name });
  return process.nextTick(() => done(err));
};

// ── the control channel ─────────────────────────────────────────────────────
const lib = (name) => require(path.join(ROOT, 'lib', name));
// a number per pool OBJECT, given at first sight: a pool that was replaced shows a new one
const serials = new WeakMap();
let lastSerial = 0;
const serialOf = (pool) => { if (!serials.has(pool)) serials.set(pool, ++lastSerial); return serials.get(pool); };
const configOf = (handle) => {
  const c = handle && handle.pool && handle.pool.config && handle.pool.config.connectionConfig;
  return c ? { host: c.host, port: c.port, database: c.database, user: c.user, serial: serialOf(handle.pool) } : { unreadable: true };
};
const ops = {
  async state() {
    await Promise.all(tasks.map((t) => t.done).filter(Boolean));
    return { mails, tasks: tasks.map(({ done, ...t }) => t), egress, noAmbient: lib('tenant').noAmbientSites(), targets };
  },
  async pools() {
    const tenant = lib('tenant'); const tenantDb = lib('tenantDb');
    const out = [];
    for (const t of tenant.all()) {
      for (const [role, get] of [['main', tenantDb.getDb], ['readonly', tenantDb.getRoDb], ['report', tenantDb.getReportDb]]) {
        try { out.push({ tenant: t.id, role, ...configOf(get(t)) }); } catch (e) { out.push({ tenant: t.id, role, error: e.code || 'error', reason: e.reason || null }); }
      }
    }
    out.push({ tenant: null, role: 'registry', ...configOf(require(path.join(ROOT, 'startup', 'dbMaster.js'))) });
    return out;
  },
  async refresh() {
    const tenant = lib('tenant');
    await lib('tenantRegistry').refresh();
    return { live: tenant.all().map((t) => t.id), active: tenant.active().map((t) => t.id) };
  },
  async alert({ tenantId, alert }) {
    const tenant = lib('tenant');
    await lib('alerting').alert(lib('tenantDb').getDb(tenant.byId(tenantId)), alert);
    return true;
  },
  async direct({ what, tenantId = null, arg = null }) {
    const tenant = lib('tenant');
    const call = async () => {
      if (what === 'cfg') return lib('firmConfig').cfg(arg);
      if (what === 'firmTz') return lib('firmTime').firmTz();
      if (what === 'current') { const t = tenant.current(); return t ? t.id : null; }
      if (what === 'enqueueJob') return lib('taskQueue').enqueueJobDispatch(arg, Date.now());
      if (what === 'ownerOfHost') { const o = tenant.ownerOfHost(arg); return { kind: o.kind, tenantId: o.tenant ? o.tenant.id : (o.tenantId || null) }; }
      if (what === 'fieldDefKeys') return (await require(path.join(ROOT, 'services', 'fieldDefService.js')).listActive(lib('tenantDb').getDb(tenant.current()), arg)).map((d) => d.field_key);
      if (what === 'uploadTicket') return lib('uploadTicket').sign(arg, undefined, tenant.current());
      if (what === 'getDbOfLookAlike') return configOf(lib('tenantDb').getDb({ id: arg, slug: 'demo' }));
      throw new Error(`isolationServer: unknown direct call ${what}`);
    };
    if (tenantId === null) return call();
    return tenant.run(tenant.byId(tenantId), call);
  },
  async deliver({ on }) { deliver = !!on; return deliver; },
  // the process calling itself the way services/mcp/tools.js does: loopback, with lib/loopbackTenant.js's pair for the tenant
  async selfCall({ tenantId, method = 'GET', path: urlPath, headers = {} }) {
    const pair = lib('loopbackTenant').headersFor(lib('tenant').byId(tenantId));
    if (!pair['x-yc-tenant']) throw new Error('isolationServer: no self-call pair for that tenant');
    return new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: APP_PORT, method, path: urlPath, timeout: 20000, headers: { ...headers, ...pair } }, (res) => {
        let text = '';
        res.on('data', (d) => { text += d; });
        res.on('end', () => resolve({ status: res.statusCode, refused: res.headers['x-yc-refused'] || null, body: text.slice(0, 2000) }));
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', (e) => resolve({ status: 0, body: String(e && e.message) }));
      req.end();
    });
  },
};
process.on('message', (m) => {
  const { id, op, args } = m || {};
  Promise.resolve().then(() => {
    if (!Object.prototype.hasOwnProperty.call(ops, op)) throw new Error(`isolationServer: unknown op ${op}`);
    return ops[op](args || {});
  }).then(
    (value) => process.send({ id, ok: true, value: value === undefined ? null : value }),
    (e) => process.send({ id, ok: false, error: { code: (e && e.code) || null, name: (e && e.constructor && e.constructor.name) || null, message: String((e && e.message) || e).slice(0, 300), reason: (e && e.reason) || null } }),
  );
});
process.on('disconnect', () => process.exit(0));

// ── the real server ─────────────────────────────────────────────────────────
require(path.join(ROOT, 'server.js'));
