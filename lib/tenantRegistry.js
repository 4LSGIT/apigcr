// lib/tenantRegistry.js
//
/**
 * The registry loader (tenancy T8a): reads which tenants exist from the
 * control-plane database `yc_master` and installs them in lib/tenant.js.
 *
 * THE SWITCH is env MASTER_DATABASE (with MASTER_DB_USER / MASTER_DB_PASSWORD
 * — startup/dbMaster.js). UNSET, this module does nothing: enabled() is
 * false, server.js never calls boot(), no pool module is required, no timer
 * is armed, nothing is logged, and lib/tenant.js keeps its one implicit
 * tenant. Requiring this file takes lib/tenant.js's write side
 * (claimRegistry — given once, so nothing loaded later can take it) and
 * otherwise only keeps the functions onAdded() is handed.
 *
 * A LOAD is two bounded reads on ONE connection inside
 * START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY — both tables as of
 * one moment, so a tenant and its hosts are never seen half inserted —
 * handed whole to lib/tenant.js's apply(), which checks every row and then
 * installs the load or refuses it (its header lists the rules, and which
 * faults set ONE tenant aside instead). tenant_hosts is still read first:
 * were the server ever not at REPEATABLE READ, a row inserted between the
 * reads would show as a tenant without its host, not as a host naming an
 * unknown tenant. Each statement has the query's own `timeout`, and one
 * guard bounds the whole read, the wait for a connection included; a load
 * the guard gave up on installs nothing (apply() runs only after both reads
 * came back) and its connection is destroyed, never returned to the pool
 * with a transaction open.
 *
 * BOOT. server.js calls boot() INSTEAD of listening, and listens when it
 * resolves: up to BOOT_ATTEMPTS loads, BOOT_RETRY_MS apart; if none succeeds
 * boot() rejects and server.js exits non-zero. A process never serves on the
 * implicit registry while the switch says there is a real one. What that
 * exit costs depends on why the process started: on a DEPLOY Cloud Run keeps
 * the old revision; on a COLD START of the serving revision (scale from
 * zero, a replaced instance) there is no older process to fall back to —
 * the instance does not come up, and with every instance gone the service
 * is down until the registry reads and passes again. That is why a fault in
 * one tenant's own row sets that tenant aside instead of refusing the load,
 * and why the tables carry CHECK constraints (scripts/ycMasterCreate.js).
 * What server.js and startup/init.js run per tenant at load ran for the
 * implicit tenant only (the one tenant known then); every OTHER live tenant
 * the first load brings gets those steps through onAdded. They are STARTED
 * before listen, not finished: a hook's promise is not awaited (a slow
 * tenant must not hold the port closed), so the first requests can arrive
 * while a new tenant's public hosts are still loading. Nothing routes a
 * request to such a tenant yet; the slice that does (T8c) must await that
 * tenant's prime before it resolves a host to it.
 *
 * REFRESH every TTL_MS (an unref'd timer, one load in flight). A refresh that
 * fails or is refused KEEPS THE LAST GOOD REGISTRY and raises an alert on the
 * platform sink — the first transient failure in a row a warning, a repeat or
 * anything else (a refused load) an error — carrying a code and a tenant id,
 * never a row's text. A tenant that stops being live (row gone, or back to
 * 'provisioning') IS applied — all() drops it — and alerted as an error;
 * 'active' → 'suspended' is not that (a suspended tenant is live). A tenant
 * SET ASIDE for a fault of its own row is one error alert naming the rule
 * and its id — raised when it is first set aside and again only if the rule
 * changes, PER PROCESS (each instance alerts once, a new instance once at its
 * boot; the rule named is the same on all — apply() reads rows in a fixed
 * order); if it was live it has left exactly as above, and this alert
 * stands for that one.
 *
 * onAdded(fn): fn(tenant) runs ONCE per tenant, inside that tenant's ambient,
 * the first time a load finds it live — at boot for the tenants of the first
 * load, later for one a refresh adds (a new customer needs no revision). It
 * never runs for the implicit tenant. A hook that throws or rejects is an
 * alert (tenant_added_hook_failed) — never a crash, never a failed load —
 * whatever the hook does inside: startup/init.js's steps report their own
 * failures as boot_step_failed first, server.js's prime does not. Hooks are
 * registered at module load, before the first load: onAdded() after a load
 * has been installed THROWS (the tenants already added would never get it).
 *
 * UNDER JEST no pool is opened (the rule of lib/healthProbe.js): a test
 * injects a handle with _test({ db }), or — having mocked startup/dbMaster —
 * asks for the production lookup with _test({ viaMaster: true }). _test is
 * exported only while jest runs the process.
 */
'use strict';

const tenant = require('./tenant');

const TTL_MS = 60 * 1000;
const QUERY_TIMEOUT_MS = 5000;        // each statement
const LOAD_TIMEOUT_MS = 12 * 1000;    // the whole read: a connection, the snapshot, two reads, the commit
const BOOT_ATTEMPTS = 3;
const BOOT_RETRY_MS = 1000;

// Ordered: which fault names a tenant set aside must not depend on the order
// the engine happens to deliver rows in (apply() sorts too; this is the belt).
const HOSTS_SQL = 'SELECT hostname, tenant_id, role, kind, status FROM tenant_hosts ORDER BY hostname';
const TENANTS_SQL = 'SELECT id, slug, db_name, status, credential_ref FROM tenants ORDER BY id';
const SNAPSHOT_SQL = 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY';
const COMMIT_SQL = 'COMMIT';

// PLATFORM state: one registry per process, whichever tenant's request runs.
const hooks = new Set();           // onAdded functions, in registration order
const hooked = new Set();          // tenant ids whose onAdded hooks have run
const aside = new Map();           // tenant id → the rule it is set aside for (alerted once per rule)
// lib/tenant.js's { apply }, taken at MODULE LOAD: the write side is given
// once, so with this file loaded nothing else in the process can take it.
const port = tenant.claimRegistry();
let timer = null;                  // the refresh interval, armed by boot()
let inflight = null;               // the one refresh in flight (never rejects)
let failures = 0;                  // consecutive failed loads
let loads = 0;                     // successful loads
let testDb = null;                 // test seam: the handle to read instead of startup/dbMaster
let viaMaster = false;             // test seam: let a jest run require startup/dbMaster (mocked)

/** Is the switch set? */
function enabled() {
  return String(process.env.MASTER_DATABASE || '').trim() !== '';
}

function handle() {
  if (testDb) return testDb;                       // set only through _test, which exists only under jest
  if (!viaMaster && process.env.JEST_WORKER_ID !== undefined) {
    throw Object.assign(new Error('no handle under jest'), { code: 'NO_HANDLE_UNDER_JEST' });
  }
  return require('../startup/dbMaster');           // lazy require: only a load opens the pool
}

const failure = (code, text) => Object.assign(new Error(text), { code });

function rowsOf(result) {
  const rows = Array.isArray(result) ? result[0] : null;
  if (!Array.isArray(rows)) throw failure('REGISTRY_BAD_RESULT', 'registry read answered no rows array');
  return rows;
}

function discard(conn) {
  try { conn.destroy(); } catch (_) { /* already gone */ }
}

/**
 * Both tables as of one moment: one connection, one read-only snapshot
 * transaction. Rejects with code REGISTRY_TIMEOUT when the guard wins. The
 * connection goes back to the pool only after a clean COMMIT; on any failure
 * — or when it arrives after the guard gave up — it is destroyed.
 */
function readBoth(db) {
  let conn = null;
  let over = false;                                 // the guard won, or the work failed: nothing may be kept
  let guard;
  const bound = new Promise((_, reject) => {
    guard = setTimeout(() => reject(failure('REGISTRY_TIMEOUT', 'registry read timed out')), LOAD_TIMEOUT_MS);
    if (guard && typeof guard.unref === 'function') guard.unref();
  });
  const work = (async () => {
    const got = await db.getConnection();
    if (over) { discard(got); throw failure('REGISTRY_TIMEOUT', 'registry connection arrived late'); }
    conn = got;
    await conn.query({ sql: SNAPSHOT_SQL, timeout: QUERY_TIMEOUT_MS });
    const hosts = rowsOf(await conn.query({ sql: HOSTS_SQL, timeout: QUERY_TIMEOUT_MS }));
    const tenants = rowsOf(await conn.query({ sql: TENANTS_SQL, timeout: QUERY_TIMEOUT_MS }));
    await conn.query({ sql: COMMIT_SQL, timeout: QUERY_TIMEOUT_MS });
    return { hosts, tenants };
  })();
  work.catch(() => {});                             // a late rejection after the guard won is nobody's
  return Promise.race([work, bound]).then(
    (out) => { clearTimeout(guard); const c = conn; conn = null; try { c.release(); } catch (_) { discard(c); } return out; },
    (err) => { clearTimeout(guard); over = true; if (conn) { discard(conn); conn = null; } throw err; },
  );
}

/** One whole load: read, check, install. Rejects on any failure, having installed nothing. */
async function loadOnce() {
  const { hosts, tenants } = await readBoth(handle());
  const res = port.apply({ tenants, hosts });
  loads += 1;
  return res;
}

function raise(o) {
  try {
    require('./alerting').alert(require('./platformDb').platformDb(), { source: 'app', ...o });
  } catch (e) {
    console.error(`[tenantRegistry] could not raise the ${o.kind} alert:`, e && e.code);
  }
}

const codeOf = (err) => (err && (err.rule ? `${err.code}:${err.rule}` : err.code)) || 'error';
const tenantOf = (err) => (err && Number.isSafeInteger(err.tenantId) ? err.tenantId : null);
/** For a log line: the code and, when the failure names one, the tenant id — never an error's text. */
const where = (err) => `${codeOf(err)}${tenantOf(err) === null ? '' : `, tenant ${tenantOf(err)}`}`;

function isTransient(err) {
  if (!err) return false;
  if (err.code === 'REGISTRY_TIMEOUT' || err.code === 'PROTOCOL_SEQUENCE_TIMEOUT') return true;
  try { return require('./dbTransientRetry').isTransient(err); } catch (_) { return false; }
}

function loadFailed(err) {
  failures += 1;
  const transient = isTransient(err);
  const code = codeOf(err);
  const tenantId = tenantOf(err);
  console.error(`[tenantRegistry] load failed (${where(err)}) — keeping the last good registry; consecutive failures: ${failures}`);
  raise({
    kind: 'tenant_registry_load_failed',
    group_key: 'tenant_registry_load_failed',
    severity: transient && failures === 1 ? 'warning' : 'error',
    title: 'Tenant registry load failed — the last good registry is kept',
    message: `code ${code}; consecutive failures ${failures}`,
    context: { code, tenant_id: tenantId, transient, consecutive: failures },
  });
}

function hookFailed(t, err) {
  const code = (err && err.code) || 'error';
  console.error(`[tenantRegistry] a boot step for added tenant ${t.id} failed (${code})`);
  raise({
    kind: 'tenant_added_hook_failed',
    group_key: `tenant_added_hook_failed:${t.id}`,
    severity: 'error',
    title: `A boot step for added tenant ${t.id} failed`,
    message: `code ${code}`,
    context: { code, tenant_id: t.id },
  });
}

function runHooks(t) {
  for (const fn of hooks) {
    try {
      const out = tenant.run(t, () => fn(t));
      if (out && typeof out.catch === 'function') out.catch((err) => hookFailed(t, err));
    } catch (err) {
      hookFailed(t, err);
    }
  }
}

/** What follows a successful load: hooks for tenants newly live, an alert for tenants no longer live or set aside. */
function landed(res) {
  failures = 0;
  const now = new Map(res.quarantined.map((q) => [q.id, q.rule]));
  for (const id of [...aside.keys()]) if (!now.has(id)) aside.delete(id);
  for (const [id, rule] of now) {
    if (aside.get(id) === rule) continue;           // already alerted for this rule
    aside.set(id, rule);
    console.error(`[tenantRegistry] tenant ${id} is set aside (${rule})`);
    raise({
      kind: 'tenant_registry_tenant_quarantined',
      group_key: `tenant_registry_tenant_quarantined:${id}`,
      severity: 'error',
      title: `Tenant ${id} is set aside: its registry row or hosts break a rule`,
      message: `rule ${rule}; tenant ${id} is not live until its row is corrected — the rest of the registry is applied`,
      context: { code: rule, tenant_id: id },
    });
  }
  for (const t of res.left) {
    if (now.has(t.id)) continue;                    // set aside: the alert above stands for it
    console.error(`[tenantRegistry] tenant ${t.id} is no longer live`);
    raise({
      kind: 'tenant_registry_tenant_left',
      group_key: `tenant_registry_tenant_left:${t.id}`,
      severity: 'error',
      title: `Tenant ${t.id} is no longer live in the registry`,
      message: `tenant ${t.id} was live and is not after this load (its row is gone or not active / suspended)`,
      context: { tenant_id: t.id },
    });
  }
  for (const t of res.live) {
    if (t === tenant.implicit() || hooked.has(t.id)) continue;
    hooked.add(t.id);
    console.log(`[tenantRegistry] tenant ${t.id} added`);
    runHooks(t);
  }
}

/** Load now (or join the load in flight). Resolves true = installed, false = failed and alerted. Never rejects. */
function refresh() {
  if (!inflight) {
    inflight = loadOnce()
      .then((res) => { landed(res); return true; }, (err) => { loadFailed(err); return false; })
      .finally(() => { inflight = null; });
  }
  return inflight;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * The first load, for server.js, before listen. Resolves with the number of
 * live tenants once a load is installed and the refresh timer armed; rejects
 * (code TENANT_REGISTRY_BOOT_FAILED) after BOOT_ATTEMPTS failures — the caller
 * exits. No alert is raised from here: the process is about to end, and the
 * boot log carries the code and, when the load was refused for one, the
 * tenant id (the error's message is built from those two alone).
 */
async function boot() {
  if (!enabled()) throw new Error('tenantRegistry.boot: MASTER_DATABASE is not set');
  let last;
  for (let attempt = 1; attempt <= BOOT_ATTEMPTS; attempt += 1) {
    try {
      const res = await loadOnce();
      landed(res);
      if (!timer) {
        timer = setInterval(refresh, TTL_MS);
        if (typeof timer.unref === 'function') timer.unref();
      }
      console.log(`[tenantRegistry] loaded: ${res.live.length} live tenant(s)`);
      return res.live.length;
    } catch (err) {
      last = err;
      console.error(`[tenantRegistry] boot load ${attempt}/${BOOT_ATTEMPTS} failed (${where(err)})`);
      if (attempt < BOOT_ATTEMPTS) await sleep(BOOT_RETRY_MS);
    }
  }
  throw Object.assign(new Error(`tenant registry could not be loaded (${where(last)})`), { code: 'TENANT_REGISTRY_BOOT_FAILED', cause: last });
}

/** Register a per-tenant boot step for tenants a load adds. See the header. */
function onAdded(fn) {
  if (typeof fn !== 'function') throw new TypeError('tenantRegistry.onAdded: fn must be a function');
  if (loads > 0) throw failure('TENANT_REGISTRY_HOOK_LATE', 'tenantRegistry.onAdded: a load is already installed — register at module load');
  hooks.add(fn);
}

/**
 * Test seam. Not for production use.
 *   db        — the handle read (null = none)
 *   viaMaster — true: with no injected handle, require startup/dbMaster as
 *               production does (only in a suite that mocks it)
 *   stop      — clear the refresh timer
 * Returns { timer: armed?, failures, loads, hooks: count }.
 */
function _test({ db, viaMaster: via, stop } = {}) {
  if (db !== undefined) testDb = db;
  if (via !== undefined) viaMaster = !!via;
  if (stop && timer) { clearInterval(timer); timer = null; }
  return { timer: timer !== null, failures, loads, hooks: hooks.size };
}

const api = { enabled, boot, refresh, onAdded, TTL_MS, QUERY_TIMEOUT_MS, LOAD_TIMEOUT_MS, BOOT_ATTEMPTS, BOOT_RETRY_MS, HOSTS_SQL, TENANTS_SQL, SNAPSHOT_SQL, COMMIT_SQL };
// The seam exists only while jest runs the process (as lib/tenant.js's does):
// in production nothing can hand the loader another handle.
if (process.env.NODE_ENV === 'test' && process.env.JEST_WORKER_ID !== undefined) api._test = _test;
module.exports = Object.freeze(api);
