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
 * A LOAD is three bounded reads on ONE connection inside
 * START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY — the three tables as
 * of one moment, so a tenant, its hosts and its credentials are never seen
 * half inserted — and, before the tenants read, one question of
 * information_schema: does `tenants` have its `doc_bucket` column (see THE
 * DOCUMENT BUCKET). Tenants and hosts are handed whole to lib/tenant.js's
 * apply(), which checks every row and then installs the load or refuses it
 * (its header lists the rules, and which faults set ONE tenant aside
 * instead). tenant_hosts is still read first:
 * were the server ever not at REPEATABLE READ, a row inserted between the
 * reads would show as a tenant without its host, not as a host naming an
 * unknown tenant. Each statement has the query's own `timeout`, and one
 * guard bounds the whole read, the wait for a connection included; a load
 * the guard gave up on installs nothing (apply() runs only after every read
 * came back) and its connection is destroyed, never returned to the pool
 * with a transaction open.
 *
 * CREDENTIALS (T8b). The third read is tenant_credentials (tenant_id, role,
 * username, password_enc — the password ENCRYPTED, lib/masterCredentials.js).
 * The rows never enter lib/tenant.js's records: they are sifted here and
 * handed to lib/tenantDb.js through its claimCredentials() port (taken at
 * this module's load, like the registry's write side), in the same
 * synchronous step as apply(). So a REFUSED load installs no credentials; a
 * tenant set aside, not live, or unknown gets none; rows naming the implicit tenant are
 * IGNORED (it keeps the service's environment) with one warning alert. A row
 * that cannot be used — role not app | ro | report, a username that is not
 * 1–32 of [A-Za-z0-9_], a password_enc that is not this cipher's format —
 * makes THAT role unavailable for THAT tenant and raises one error alert
 * (once per tenant, role and rule, per process); it never refuses a load.
 * Rows that cannot be sifted at all (a throw in here) install NOTHING — the
 * last installed credentials stay — with one error alert, code and the
 * number of rows, not repeated until a sift has succeeded.
 * Nothing of a row but its tenant id and role is logged, alerted or put in
 * an error: not the username, not the ciphertext.
 * THE KEY is env MASTER_CREDENTIALS_KEY, read once, only when the switch is
 * set. SET but not base64 of exactly 32 bytes: boot() rejects at once (code
 * MASTER_CREDENTIALS_KEY_INVALID, no retry) whether or not any row exists.
 * UNSET: the process serves; a tenant that has credential rows has no
 * database (lib/tenantDb.js, reason no_key), and the first installed load
 * that carries such a row raises one error alert per process.
 *
 * THE DOCUMENT BUCKET. `tenants.doc_bucket` is added to a registry by
 * scripts/ycMasterDocBucket.js, and a registry made before it lacks the
 * column until that script has run. A SELECT naming a column that is not
 * there fails, and a failed first load is a process that does not start —
 * so the load ASKS first, on the same connection, and reads the column only
 * when the answer is yes. Absent, every tenant's record carries docBucket
 * null and ONE warning alert per process names the script; this code and
 * that migration can therefore reach production in either order. The
 * question itself failing fails the load like any other read. A name that
 * cannot be kept (lib/tenant.js apply(): bucketFaults) is one error alert per
 * tenant and rule, per process; that tenant has no bucket and is otherwise
 * untouched.
 * `tenants.uploads_bucket` and `tenants.archive_bucket` (a tenant's uploads
 * bucket and its comms-archive bucket) are added together, by
 * scripts/ycMasterStorageBuckets.js, to a registry that has doc_bucket — so
 * the load asks a SECOND question, only when the first answered yes: are
 * both there. Yes reads them; anything else reads the registry as it was
 * before them (every record carries uploadsBucket and archiveBucket null but
 * the implicit tenant's, which are its environment's) with one warning alert
 * per process naming that script (not raised while doc_bucket itself is
 * missing: that registry's warning names the script that comes first). A name that cannot be kept (apply():
 * storageBucketFaults) is one error alert per tenant, column and rule, per
 * process. Two alert kinds serve both columns, the column in the group key:
 * tenant_registry_no_bucket_column and tenant_registry_bad_bucket.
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
 * while a new tenant's public hosts are still loading. The request entry
 * (lib/frontDoor.js tenantEntry, T8c) waits for exactly that — the tenant's
 * host list loaded and holding a row, its settings read — under one bound
 * per request, and answers 503 + Retry-After past it; it never enters a
 * tenant on a half-loaded one.
 *
 * REFRESH every TTL_MS (an unref'd timer, one load in flight). A load that
 * fails for a TRANSIENT reason (a timeout, a dead socket) is tried ONCE more
 * in the same refresh, on a new connection (the failed one was destroyed);
 * the refresh has failed only when that fails too. A refresh that fails or
 * is refused KEEPS THE LAST GOOD REGISTRY, is logged and counted (health()),
 * and raises an alert on the platform sink carrying a code and a tenant id,
 * never a row's text: a repeat in a row, or anything not transient (a refused
 * load), is an error; the FIRST transient failure in a row is a warning when
 * the last good registry is older than FRESH_MS, and NO alert while it is
 * that fresh — the registry in use is at most two reloads old and the next
 * reload is a minute away, so there is nothing for anyone to do (five such
 * alerts in a day, each healed by the next reload, 2026-12-29: the pool's
 * idle timeout was shorter than the reload interval, so every reload dialled
 * a new connection — startup/dbMaster.js IDLE_TIMEOUT_MS). Quiet is not
 * unseen: quiet failures are counted over a rolling hour (health()
 * quietFailuresLastHour), and when QUIET_ALERT_AT of them fall inside one
 * hour — a refresh that keeps failing and keeps being healed by the next —
 * the same grouped WARNING is raised, once per hour, not once per failure. A tenant that stops being live (row gone, or back to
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
 * health() says how the loading is going, for the platform operator's page
 * (routes/admin.platform.js): whether the switch is set, when a load was last
 * tried and last installed, how many failed in a row, the last failure's CODE
 * (never an error's text), how many tenants the last installed load left live
 * and whether it found the doc_bucket column. It reads this module's own
 * state and nothing else: no load, no pool, no alert. masterDb() hands that
 * same route the control-plane handle this loader reads — so this file stays
 * the one requirer of startup/dbMaster.js — and throws (REGISTRY_DISABLED)
 * while the switch is unset.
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
const LOAD_TIMEOUT_MS = 12 * 1000;    // the whole read: a connection, the snapshot, the reads (five at most), the commit
// How old the last good registry may be for a first transient failure to raise no alert: the reload that failed and
// the one before it. Past it (the timer starved, a long stall) the first failure is the warning it always was.
const FRESH_MS = 2 * TTL_MS;
// Quiet failures (see REFRESH) are counted over this window; at QUIET_ALERT_AT inside it the warning is raised, once per window.
const QUIET_WINDOW_MS = 60 * 60 * 1000;
const QUIET_ALERT_AT = 5;
const BOOT_ATTEMPTS = 3;
const BOOT_RETRY_MS = 1000;

// Ordered: which fault names a tenant set aside must not depend on the order
// the engine happens to deliver rows in (apply() sorts too; this is the belt).
const HOSTS_SQL = 'SELECT hostname, tenant_id, role, kind, status FROM tenant_hosts ORDER BY hostname';
const TENANTS_SQL = 'SELECT id, slug, db_name, status, credential_ref, doc_bucket FROM tenants ORDER BY id';
// The same read for a registry that has no doc_bucket column yet (scripts/ycMasterDocBucket.js not run).
const TENANTS_SQL_NO_BUCKET = 'SELECT id, slug, db_name, status, credential_ref FROM tenants ORDER BY id';
// Is the column there? The pool's default database is the registry (startup/dbMaster.js); the registry account
// is shown the columns of the tables it may SELECT.
const BUCKET_COLUMN_SQL = "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'tenants' AND column_name = 'doc_bucket'";
// The uploads and comms-archive bucket columns arrive together (scripts/ycMasterStorageBuckets.js, one statement):
// asked as one question, and only an answer of exactly two reads them.
const STORAGE_COLUMNS = Object.freeze(['uploads_bucket', 'archive_bucket']);
const STORAGE_COLUMNS_SQL = "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'tenants' AND column_name IN ('uploads_bucket', 'archive_bucket')";
// The tenants read for a registry that has all three bucket columns.
const TENANTS_SQL_STORAGE = 'SELECT id, slug, db_name, status, credential_ref, doc_bucket, uploads_bucket, archive_bucket FROM tenants ORDER BY id';
const CREDENTIALS_SQL = 'SELECT tenant_id, role, username, password_enc FROM tenant_credentials ORDER BY tenant_id, role';
const SNAPSHOT_SQL = 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY';
const COMMIT_SQL = 'COMMIT';

// PLATFORM state: one registry per process, whichever tenant's request runs.
const hooks = new Set();           // onAdded functions, in registration order
const hooked = new Set();          // tenant ids whose onAdded hooks have run
const aside = new Map();           // tenant id → the rule it is set aside for (alerted once per rule)
// lib/tenant.js's { apply }, taken at MODULE LOAD: the write side is given
// once, so with this file loaded nothing else in the process can take it.
const port = tenant.claimRegistry();
// lib/tenantDb.js's { install }, taken the same way: this module is the one
// source of a tenant's database credentials.
const credentialPort = require('./tenantDb').claimCredentials();
const credentialFaults = new Map();   // `${tenant id}:${role}` → the rule alerted (once per rule)
const bucketAlerts = new Map();       // tenant id → the document-bucket rule alerted (once per rule); 'column' → 'absent'
const storageAlerts = new Map();      // `${column}:${tenant id}` → the uploads / comms-archive bucket rule alerted (once per rule); 'columns' → 'absent'
let implicitRowsAlerted = false;      // credential rows naming the implicit tenant: alerted once per process
let noKeyAlerted = false;             // rows but no MASTER_CREDENTIALS_KEY: alerted once per process
let siftFailed = false;               // the last load's credential rows could not be sifted: alerted once, armed again by a good sift
let timer = null;                  // the refresh interval, armed by boot()
let inflight = null;               // the one refresh in flight (never rejects)
let failures = 0;                  // consecutive failed loads
const quietAt = [];                // when each quiet failure of the last QUIET_WINDOW_MS happened (ms, oldest first)
let quietAlertedAt = null;         // when the chronic-quiet warning was last raised (ms; null = never)
let loads = 0;                     // successful loads
let lastLoadAt = null;             // when a load last ended, installed or not (ms; null = none yet) — health()
let lastOkAt = null;               // when a load was last installed (ms; null = none yet) — health()
let lastErrorCode = null;          // the code of the last load's failure; null once a load is installed — health()
let liveCount = null;              // live tenants after the last installed load — health()
let docBucketColumn = null;        // did the last installed load find tenants.doc_bucket — health()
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
 * The three tables as of one moment: one connection, one read-only snapshot
 * transaction. Rejects with code REGISTRY_TIMEOUT when the guard wins. The
 * connection goes back to the pool only after a clean COMMIT; on any failure
 * — or when it arrives after the guard gave up — it is destroyed.
 */
function readAll(db) {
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
    const column = rowsOf(await conn.query({ sql: BUCKET_COLUMN_SQL, timeout: QUERY_TIMEOUT_MS }));
    // Only an answer of exactly one column reads it: anything else reads the registry as it was before the column.
    const bucketColumn = column.length === 1 && Number(column[0] && column[0].n) === 1;
    // The second question is asked only of a registry that has doc_bucket: the two columns are added to no other.
    let storageColumns = false;
    if (bucketColumn) {
      const two = rowsOf(await conn.query({ sql: STORAGE_COLUMNS_SQL, timeout: QUERY_TIMEOUT_MS }));
      storageColumns = two.length === 1 && Number(two[0] && two[0].n) === STORAGE_COLUMNS.length;
    }
    const tenants = rowsOf(await conn.query({ sql: storageColumns ? TENANTS_SQL_STORAGE : bucketColumn ? TENANTS_SQL : TENANTS_SQL_NO_BUCKET, timeout: QUERY_TIMEOUT_MS }));
    const credentials = rowsOf(await conn.query({ sql: CREDENTIALS_SQL, timeout: QUERY_TIMEOUT_MS }));
    await conn.query({ sql: COMMIT_SQL, timeout: QUERY_TIMEOUT_MS });
    return { hosts, tenants, credentials, bucketColumn, storageColumns };
  })();
  work.catch(() => {});                             // a late rejection after the guard won is nobody's
  return Promise.race([work, bound]).then(
    (out) => { clearTimeout(guard); const c = conn; conn = null; try { c.release(); } catch (_) { discard(c); } return out; },
    (err) => { clearTimeout(guard); over = true; if (conn) { discard(conn); conn = null; } throw err; },
  );
}

function raise(o) {
  try {
    require('./alerting').alert(require('./platformDb').platformDb(), { source: 'app', ...o });
  } catch (e) {
    console.error(`[tenantRegistry] could not raise the ${o.kind} alert:`, e && e.code);
  }
}

const CREDENTIAL_ROLES = ['app', 'ro', 'report'];
const USERNAME_RE = /^[A-Za-z0-9_]{1,32}$/;

/**
 * The credential rows of one installed load → what lib/tenantDb.js is given:
 * Map(tenant id → { app?, ro?, report? }), each { username, passwordEnc } or
 * { fault }. Only tenants live after this load; never the implicit tenant. Raises the
 * alerts the header names. Never throws (it runs right after apply(), which
 * has installed the registry by then). NULL when the rows could not be
 * sifted — a throw in here: the caller then installs nothing, so the last
 * installed credentials stay, and one error alert (code and the number of
 * rows read) is raised, not again until a sift has succeeded.
 */
function siftCredentials(rows, res) {
  const out = new Map();
  let noKey = false;
  try {
    const mc = require('./masterCredentials');     // lazy require: only a load reads the key
    const liveIds = new Set(res.live.map((t) => t.id));
    const implicitId = tenant.implicit().id;
    const seen = new Set();
    let forImplicit = false;
    for (const r of rows) {
      const id = r !== null && typeof r === 'object' ? r.tenant_id : undefined;
      if (id === implicitId) { forImplicit = true; continue; }
      if (!Number.isSafeInteger(id) || !liveIds.has(id)) continue;        // unknown, not live, set aside: no credentials
      const role = CREDENTIAL_ROLES.includes(r.role) ? r.role : null;
      let rule = null;
      if (role === null) rule = 'bad_role';
      else if (typeof r.username !== 'string' || !USERNAME_RE.test(r.username)) rule = 'bad_username';
      else if (!mc.looksEncrypted(r.password_enc)) rule = 'bad_password_enc';
      const k = `${id}:${role === null ? '?' : role}`;
      seen.add(k);
      if (role !== null) {
        if (!out.has(id)) out.set(id, {});
        out.get(id)[role] = rule ? { fault: rule } : { username: r.username, passwordEnc: r.password_enc };
      }
      if (rule === null) { credentialFaults.delete(k); continue; }
      if (credentialFaults.get(k) === rule) continue;                      // already alerted for this rule
      credentialFaults.set(k, rule);
      console.error(`[tenantRegistry] tenant ${id}: a credential row cannot be used (${rule}${role === null ? '' : `, role ${role}`})`);
      raise({
        kind: 'tenant_registry_bad_credential_row',
        group_key: `tenant_registry_bad_credential_row:${k}`,
        severity: 'error',
        title: `Tenant ${id}: a database credential row cannot be used`,
        message: `rule ${rule}; tenant ${id}; role ${role === null ? 'not app, ro or report' : role} — that role has no database until the row is corrected`,
        context: { code: rule, tenant_id: id, role },
      });
    }
    for (const k of [...credentialFaults.keys()]) if (!seen.has(k)) credentialFaults.delete(k);
    if (forImplicit && !implicitRowsAlerted) {
      implicitRowsAlerted = true;
      console.warn(`[tenantRegistry] credential rows for tenant ${implicitId} are ignored — it uses the service's environment`);
      raise({
        kind: 'tenant_registry_implicit_credentials_ignored',
        group_key: 'tenant_registry_implicit_credentials_ignored',
        severity: 'warning',
        title: `Credential rows for tenant ${implicitId} are ignored`,
        message: `tenant ${implicitId} keeps the database accounts of the service's environment; its rows in tenant_credentials are not read`,
        context: { code: 'implicit_credentials_ignored', tenant_id: implicitId },
      });
    }
    noKey = out.size > 0 && mc.keyState() === 'unset';
    if (noKey && !noKeyAlerted) {
      noKeyAlerted = true;
      console.error('[tenantRegistry] credential rows exist and MASTER_CREDENTIALS_KEY is not set — those tenants have no database');
      raise({
        kind: 'tenant_registry_no_credentials_key',
        group_key: 'tenant_registry_no_credentials_key',
        severity: 'error',
        title: 'Tenant database credentials cannot be read: no key',
        message: `code no_key; ${out.size} tenant(s) have credential rows and the service holds no MASTER_CREDENTIALS_KEY — they have no database`,
        context: { code: 'no_key', tenants: out.size },
      });
    }
  } catch (e) {
    const code = String((e && (e.code || (e.constructor && e.constructor.name))) || 'error');
    let count = null;
    try { if (Array.isArray(rows)) count = rows.length; } catch (_) { /* unreadable: no count */ }
    console.error(`[tenantRegistry] credential rows not sifted (${code})`);
    if (!siftFailed) {
      siftFailed = true;
      raise({
        kind: 'tenant_registry_credentials_not_sifted',
        group_key: 'tenant_registry_credentials_not_sifted',
        severity: 'error',
        title: 'Tenant database credential rows could not be read into use',
        message: `code ${code}; ${count === null ? 'an unknown number of' : count} credential row(s) read — the last installed set stays in use`,
        context: { code, rows: count },
      });
    }
    return null;
  }
  siftFailed = false;
  return { byTenant: out, noKey };
}

/** One whole load: read, check, install. Rejects on any failure, having installed nothing. */
async function loadOnce() {
  const { hosts, tenants, credentials, bucketColumn, storageColumns } = await readAll(handle());
  const res = port.apply({ tenants, hosts });
  res.bucketColumn = bucketColumn;                 // for landed(): was the doc_bucket column there to read
  res.storageColumns = storageColumns;             // … and the uploads and comms-archive bucket columns
  // Same synchronous step as apply(): no reader sees the new registry with the old credentials.
  const sifted = siftCredentials(credentials, res);
  if (sifted) credentialPort.install(sifted.byTenant, { noKey: sifted.noKey });
  loads += 1;
  return res;
}

const codeOf = (err) => (err && (err.rule ? `${err.code}:${err.rule}` : err.code)) || 'error';
const tenantOf = (err) => (err && Number.isSafeInteger(err.tenantId) ? err.tenantId : null);
/** For a log line: the code and, when the failure names one, the tenant id — never an error's text. */
const where = (err) => `${codeOf(err)}${tenantOf(err) === null ? '' : `, tenant ${tenantOf(err)}`}`;

function isTransient(err) {
  if (!err) return false;
  if (err.code === 'REGISTRY_TIMEOUT' || err.code === 'PROTOCOL_SEQUENCE_TIMEOUT') return true;
  // a table of the registry was altered between this load's snapshot and its read (a migration ran): the next load reads it
  if (err.code === 'ER_TABLE_DEF_CHANGED') return true;
  try { return require('./dbTransientRetry').isTransient(err); } catch (_) { return false; }
}

// A failure's code as health() may show it: a short token, never a sentence (a host or an account name could ride in one).
const CODE_SHAPE = /^[A-Za-z0-9_:.-]{1,80}$/;
function noteFailed(err) {
  lastLoadAt = Date.now();
  const code = String(codeOf(err));
  lastErrorCode = CODE_SHAPE.test(code) ? code : 'error';
}

/** Quiet failures inside the window ending at `now`; older ones (and any a clock set back left in the future) are dropped. */
function quietCount(now) {
  while (quietAt.length && (now - quietAt[0] >= QUIET_WINDOW_MS || quietAt[0] > now)) quietAt.shift();
  return quietAt.length;
}

function loadFailed(err) {
  failures += 1;
  noteFailed(err);
  const transient = isTransient(err);
  const code = codeOf(err);
  const tenantId = tenantOf(err);
  // Fresh: a good load no older than FRESH_MS. A clock set back (a negative age) is not fresh.
  const age = lastOkAt === null ? null : Date.now() - lastOkAt;
  const quiet = transient && failures === 1 && age !== null && age >= 0 && age <= FRESH_MS;
  console.error(`[tenantRegistry] load failed (${where(err)}) — keeping the last good registry; consecutive failures: ${failures}${quiet ? ' (no alert: the first transient failure, and the registry is fresh)' : ''}`);
  if (quiet) {
    // One at a time nothing is owed; the same thing over and over is a fault somebody should see.
    const now = Date.now();
    quietAt.push(now);
    const n = quietCount(now);
    const due = quietAlertedAt === null || now - quietAlertedAt >= QUIET_WINDOW_MS || quietAlertedAt > now;
    if (n >= QUIET_ALERT_AT && due) {
      quietAlertedAt = now;
      raise({
        kind: 'tenant_registry_load_failed',
        group_key: 'tenant_registry_load_failed',
        severity: 'warning',
        title: 'Tenant registry reloads keep failing and healing — the last good registry is kept',
        message: `code ${code}; ${n} failed reloads in the last hour, each healed by the next`,
        context: { code, tenant_id: tenantId, transient, consecutive: failures, quiet_last_hour: n },
      });
    }
    return;
  }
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

/** The document-bucket alerts of one installed load: the column not there yet (a warning, once), a name that could not be kept (an error, once per tenant and rule). */
function bucketsLanded(res) {
  if (res.bucketColumn) bucketAlerts.delete('column');
  else if (!bucketAlerts.has('column')) {
    bucketAlerts.set('column', 'absent');
    console.warn(`[tenantRegistry] the registry has no tenants.doc_bucket column — no tenant but ${tenant.implicit().id} has a document bucket until scripts/ycMasterDocBucket.js has run`);
    raise({
      kind: 'tenant_registry_no_doc_bucket_column',
      group_key: 'tenant_registry_no_doc_bucket_column',
      severity: 'warning',
      title: 'The tenant registry has no doc_bucket column yet',
      message: `code doc_bucket_column_absent; every tenant but ${tenant.implicit().id} is read without a document bucket until the column is added: node scripts/ycMasterDocBucket.js --apply`,
      context: { code: 'doc_bucket_column_absent' },
    });
  }
  const now = new Map((res.bucketFaults || []).map((f) => [f.id, f.rule]));
  for (const k of [...bucketAlerts.keys()]) if (k !== 'column' && !now.has(k)) bucketAlerts.delete(k);
  for (const [id, rule] of now) {
    if (bucketAlerts.get(id) === rule) continue;    // already alerted for this rule
    bucketAlerts.set(id, rule);
    console.error(`[tenantRegistry] tenant ${id} has no document bucket (${rule})`);
    raise({
      kind: 'tenant_registry_bad_doc_bucket',
      group_key: `tenant_registry_bad_doc_bucket:${id}`,
      severity: 'error',
      title: `Tenant ${id}: its document bucket name cannot be used`,
      message: `rule ${rule}; tenant ${id} has no document bucket until ${id === tenant.implicit().id ? "the service's DOC_BUCKET is corrected" : 'its registry row is corrected'} — the tenant itself is untouched`,
      context: { code: rule, tenant_id: id },
    });
  }
}

/** The same for the uploads and comms-archive buckets: the two columns not there yet (a warning, once), a name that could not be kept (an error, once per tenant, column and rule). */
function storageBucketsLanded(res) {
  if (res.storageColumns) storageAlerts.delete('columns');
  // a registry without doc_bucket has its own warning and its own script, which comes first: one thing to do at a time
  else if (res.bucketColumn && !storageAlerts.has('columns')) {
    storageAlerts.set('columns', 'absent');
    console.warn(`[tenantRegistry] the registry has no tenants.${STORAGE_COLUMNS.join(' / ')} columns — no tenant but ${tenant.implicit().id} has an uploads or comms-archive bucket until scripts/ycMasterStorageBuckets.js has run`);
    raise({
      kind: 'tenant_registry_no_bucket_column',
      group_key: `tenant_registry_no_bucket_column:${STORAGE_COLUMNS.join('+')}`,
      severity: 'warning',
      title: 'The tenant registry has no uploads_bucket and archive_bucket columns yet',
      message: `code storage_bucket_columns_absent; every tenant but ${tenant.implicit().id} is read without an uploads bucket and without a comms-archive bucket until the columns are added: node scripts/ycMasterStorageBuckets.js --apply`,
      context: { code: 'storage_bucket_columns_absent', columns: [...STORAGE_COLUMNS] },
    });
  }
  const now = new Map((res.storageBucketFaults || []).map((f) => [`${f.column}:${f.id}`, f]));
  for (const k of [...storageAlerts.keys()]) if (k !== 'columns' && !now.has(k)) storageAlerts.delete(k);
  for (const [k, f] of now) {
    if (storageAlerts.get(k) === f.rule) continue;  // already alerted for this rule
    storageAlerts.set(k, f.rule);
    console.error(`[tenantRegistry] tenant ${f.id} has no ${f.column} (${f.rule})`);
    raise({
      kind: 'tenant_registry_bad_bucket',
      group_key: `tenant_registry_bad_bucket:${f.column}:${f.id}`,
      severity: 'error',
      title: `Tenant ${f.id}: its ${f.column} name cannot be used`,
      message: `rule ${f.rule}; tenant ${f.id} has no ${f.column} until ${f.id === tenant.implicit().id ? "the service's environment is corrected" : 'its registry row is corrected'} — the tenant itself is untouched`,
      context: { code: f.rule, tenant_id: f.id, column: f.column },
    });
  }
}

/** What follows a successful load: hooks for tenants newly live, an alert for tenants no longer live or set aside. */
function landed(res) {
  failures = 0;
  lastLoadAt = Date.now();
  lastOkAt = lastLoadAt;
  lastErrorCode = null;
  liveCount = res.live.length;
  docBucketColumn = res.bucketColumn === true;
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
  bucketsLanded(res);
  storageBucketsLanded(res);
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

/** One refresh's load: loadOnce(), and ONCE more when it failed for a transient reason. Rejects with the last failure. */
async function loadWithRetry() {
  try {
    return await loadOnce();
  } catch (err) {
    if (!isTransient(err)) throw err;
    console.error(`[tenantRegistry] load failed (${where(err)}) — trying once more`);
    return loadOnce();
  }
}

/** Load now (or join the load in flight). Resolves true = installed, false = failed (logged, counted, and alerted unless loadFailed() says why not). Never rejects. */
function refresh() {
  if (!inflight) {
    inflight = loadWithRetry()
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
  // A key that is set and unusable is an operator's mistake no retry mends: refuse before the first read.
  if (require('./masterCredentials').keyState() === 'invalid') {     // lazy require
    throw failure('MASTER_CREDENTIALS_KEY_INVALID', 'MASTER_CREDENTIALS_KEY is set but is not base64 of exactly 32 bytes (MASTER_CREDENTIALS_KEY_INVALID)');
  }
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
      noteFailed(err);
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

const iso = (ms) => (ms === null ? null : new Date(ms).toISOString());

/** How the loading is going. Read-only: this module's own state, codes and counts only. See the header. */
function health() {
  if (!enabled()) return Object.freeze({ enabled: false });
  return Object.freeze({ enabled: true, loads, lastLoadAt: iso(lastLoadAt), lastOkAt: iso(lastOkAt), consecutiveFailures: failures, quietFailuresLastHour: quietCount(Date.now()), lastErrorCode, liveCount, docBucketColumn });
}

/** The control-plane handle, for the platform operator's read-only route alone. See the header. */
function masterDb() {
  if (!enabled()) throw failure('REGISTRY_DISABLED', 'tenantRegistry.masterDb: MASTER_DATABASE is not set');
  return handle();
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

const api = { enabled, boot, refresh, onAdded, health, masterDb, TTL_MS, QUERY_TIMEOUT_MS, LOAD_TIMEOUT_MS, FRESH_MS, QUIET_WINDOW_MS, QUIET_ALERT_AT, BOOT_ATTEMPTS, BOOT_RETRY_MS, HOSTS_SQL, TENANTS_SQL, TENANTS_SQL_NO_BUCKET, TENANTS_SQL_STORAGE, BUCKET_COLUMN_SQL, STORAGE_COLUMNS_SQL, CREDENTIALS_SQL, SNAPSHOT_SQL, COMMIT_SQL };
// The seam exists only while jest runs the process (as lib/tenant.js's does):
// in production nothing can hand the loader another handle.
if (process.env.NODE_ENV === 'test' && process.env.JEST_WORKER_ID !== undefined) api._test = _test;
module.exports = Object.freeze(api);
