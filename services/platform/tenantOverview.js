// services/platform/tenantOverview.js
//
// What the platform operator's Tenants page shows (tenancy PC2): every tenant
// of the registry with its hosts, which database credentials are stored, where
// its provisioning and its migrations stand, and whether its own database
// answers. READ-ONLY, and the one caller is routes/admin.platform.js — a
// stepped-up superuser on the PLATFORM tenant (tenancy R1), which is not the
// implicit tenant wherever the two differ: nothing here reads an ambient
// tenant, and `implicitId` names the schema reference. Operator's side: ref/TENANCY_RUNBOOK.md,
// "Seeing tenants in the app".
//
// THE REGISTRY is read through the control-plane handle the caller injects
// (`masterPool`; its default database IS the registry, so no statement names a
// schema). Every statement is one of the fixed texts below, with its own
// column list and its own time limit, and one guard bounds the whole read. Any
// statement failing fails the read: the caller answers 503 and nothing partial.
// The reads are one after another, not one snapshot: a tenant added between
// two of them can show without its hosts until the next Refresh.
//
// NEVER READ, NEVER RETURNED: a credential's value. Of the credentials table
// this file selects the tenant id and the role, and nothing else — not the
// account name, not the stored password in any form
// (tests/tenantOverview.rules.test.js pins the source; the real-engine twin
// searches the answer for the stored value).
//
// A TENANT'S OWN DATABASE is asked ONE small question — the two state rows of
// its `app_settings` that routes/api.systemStatus.js reads for the firm's own
// banner — through that tenant's own pool, handed in by `tenantPoolFor` (this
// file creates no pool and requires no pool module). All tenants are asked at
// once, each under its own time limit, and a failure is that tenant's alone:
// `health.ok` false with a CODE, never an error's text, never a failed
// overview. Only an ACTIVE tenant is asked: a view of this page must not build
// a pool, so a suspended tenant (whose pool nothing else builds, and whose
// stored login may be bad) has health null, like one that is not yet live.
//
// A TENANT THAT DOES NOT ANSWER costs it ONE connection of its own pool, for
// at most the server's limit. The statement carries MAX_EXECUTION_TIME, so the
// SERVER ends it (measured on 8.4: ER_QUERY_TIMEOUT at the limit behind LOCK
// TABLES ... WRITE and behind a queued ALTER alike) and the connection goes
// back; the driver's own `timeout` only stops waiting, leaves the statement
// running, and the pool wrapper (lib/dbPoolFactory.js) then sends a read a
// second time. And one question per pool at a time: while one is out, another
// overview waits for THAT answer (`healthInFlight`, a WeakMap keyed by the
// pool, emptied when the read settles) and sends nothing.
//
// THE REGISTRY READ STOPS WHEN ITS GUARD GIVES UP: once the whole-read limit
// has passed no further statement of that read is sent, and each statement
// carries its own MAX_EXECUTION_TIME — the control-plane pool has two
// connections, and the loader needs one.
//
// MIGRATIONS: who is behind is services/platform/migrateTenants.js behindOf(),
// the command line's own rule, fed the LATEST ledger row of each tenant and
// script (all it reads). A registry without the ledger table gives null.
//
// SCHEMA DRIFT (PC2.5): is an ACTIVE tenant's schema in step with the implicit tenant's?
// services/platform/schemaDrift.js reads both through their own pools — every
// statement with the server's own time limit, one read out on a pool at a
// time (a second asker waits for that read) — and compares. It costs some ten
// statements on each of the two pools, so the LIST never computes it: the
// list answers what `driftCache` holds for the tenant (a result is kept
// DRIFT_TTL_MS, in this process) or null, "not checked yet". The DETAIL
// computes when nothing fresh is kept, or when asked to (`fresh`), and keeps
// the result. A check that fails is an error CODE for that tenant, is not
// kept, and takes what was kept with it. The findings handed on are capped
// (DRIFT_FINDINGS_MAX) and `total` says how many there are. They name
// tables, columns and indexes of the two schemas — never a schema's name,
// never a row.
//
// Apart from that no tenant's data is kept here: every call reads again (the
// module values are `healthInFlight`, above, and `driftCache`).
'use strict';

const { behindOf, WALKED } = require('./migrateTenants');
const schemaDrift = require('./schemaDrift');

const STATEMENT_MS = 5000;             // each registry statement
const REGISTRY_READ_MS = 15 * 1000;    // the whole registry read, the wait for a connection included
const HEALTH_MS = 2000;                // one tenant's health question, the wait for a connection included
const HEALTH_SERVER_MS = 1500;         // the server ends the health statement itself at this (below HEALTH_MS, so the driver never times out first)
const STATEMENT_SERVER_MS = 4000;      // and a registry statement at this (below STATEMENT_MS)
const RECENT_MIGRATIONS = 20;
const DRIFT_TTL_MS = 10 * 60 * 1000;   // how long a tenant's drift result is kept
const DRIFT_CACHE_MAX = 500;           // tenants kept at once: the oldest entry goes first
const DRIFT_FINDINGS_MAX = 200;        // findings handed on for one tenant
const HEARTBEAT_KEY = 'process_jobs_last_heartbeat_at';
const SWEEP_KEY = 'alert_last_sweep_at';
const CREDENTIAL_ROLES = Object.freeze(['app', 'ro', 'report']);
// A slug as the registry's own CHECK accepts it (scripts/ycMasterCreate.js chk_tenants_slug).
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
// A code as it may be shown: a short token, never a sentence.
const CODE_SHAPE = /^[A-Za-z0-9_:.-]{1,80}$/;
// A key of a ledger row's detail that is never handed on, whatever it holds. The ledger's rule is codes and ids
// only; this is the belt.
const DETAIL_DENIED = /pass|secret|key|token|cipher/i;

const TABLES_SQL = `SELECT /*+ MAX_EXECUTION_TIME(${STATEMENT_SERVER_MS}) */ table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name IN ('tenant_provisioning_steps', 'tenant_migrations')`;
const BUCKET_COLUMN_SQL = `SELECT /*+ MAX_EXECUTION_TIME(${STATEMENT_SERVER_MS}) */ COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'tenants' AND column_name = 'doc_bucket'`;
const TENANTS_SQL = `SELECT /*+ MAX_EXECUTION_TIME(${STATEMENT_SERVER_MS}) */ id, slug, db_name, status, created_at, doc_bucket FROM tenants ORDER BY id`;
const TENANTS_SQL_NO_BUCKET = `SELECT /*+ MAX_EXECUTION_TIME(${STATEMENT_SERVER_MS}) */ id, slug, db_name, status, created_at FROM tenants ORDER BY id`;
// The uploads and comms-archive bucket columns (scripts/ycMasterStorageBuckets.js adds both, to a registry that has doc_bucket):
// asked only when doc_bucket is there, and read only when the answer is exactly two — as lib/tenantRegistry.js asks.
const STORAGE_COLUMNS_SQL = `SELECT /*+ MAX_EXECUTION_TIME(${STATEMENT_SERVER_MS}) */ COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'tenants' AND column_name IN ('uploads_bucket', 'archive_bucket')`;
const TENANTS_SQL_STORAGE = `SELECT /*+ MAX_EXECUTION_TIME(${STATEMENT_SERVER_MS}) */ id, slug, db_name, status, created_at, doc_bucket, uploads_bucket, archive_bucket FROM tenants ORDER BY id`;
const HOSTS_SQL = `SELECT /*+ MAX_EXECUTION_TIME(${STATEMENT_SERVER_MS}) */ hostname, tenant_id, role, kind, status, verified_at FROM tenant_hosts ORDER BY hostname`;
const CREDENTIAL_ROLES_SQL = `SELECT /*+ MAX_EXECUTION_TIME(${STATEMENT_SERVER_MS}) */ tenant_id, role FROM tenant_credentials ORDER BY tenant_id, role`;
const STEPS_SQL = `SELECT /*+ MAX_EXECUTION_TIME(${STATEMENT_SERVER_MS}) */ tenant_id, step, status, started_at, finished_at FROM tenant_provisioning_steps ORDER BY tenant_id, step`;
const STEPS_DETAIL_SQL = `SELECT /*+ MAX_EXECUTION_TIME(${STATEMENT_SERVER_MS}) */ step, status, started_at, finished_at, detail FROM tenant_provisioning_steps WHERE tenant_id = ? ORDER BY COALESCE(finished_at, started_at), step`;
const MIGRATIONS_LATEST_SQL = `SELECT /*+ MAX_EXECUTION_TIME(${STATEMENT_SERVER_MS}) */ m.id, m.tenant_id, m.script, m.script_sha256, m.outcome, m.finished_at FROM tenant_migrations m JOIN (SELECT MAX(id) AS id FROM tenant_migrations GROUP BY tenant_id, script) l ON l.id = m.id ORDER BY m.id`;
const MIGRATIONS_COUNT_SQL = `SELECT /*+ MAX_EXECUTION_TIME(${STATEMENT_SERVER_MS}) */ tenant_id, COUNT(*) AS n FROM tenant_migrations GROUP BY tenant_id`;
const MIGRATIONS_RECENT_SQL = `SELECT /*+ MAX_EXECUTION_TIME(${STATEMENT_SERVER_MS}) */ id, script, script_sha256, outcome, exit_code, last_line, started_at, finished_at FROM tenant_migrations WHERE tenant_id = ? ORDER BY id DESC LIMIT ${RECENT_MIGRATIONS}`;
const HEALTH_SQL = `SELECT /*+ MAX_EXECUTION_TIME(${HEALTH_SERVER_MS}) */ \`key\`, \`value\` FROM app_settings WHERE \`key\` IN (?, ?)`;

const failure = (code, text) => Object.assign(new Error(text), { code });

function codeOf(err) {
  const code = String((err && err.code) || 'ERROR') + (err && typeof err.reason === 'string' ? `:${err.reason}` : '');
  return CODE_SHAPE.test(code) ? code : 'ERROR';
}

const iso = (v) => {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

function isSlug(slug) {
  return typeof slug === 'string' && SLUG_RE.test(slug);
}

// work() under a time limit: rejects with `code` when the limit wins. The work's own late end is nobody's;
// `onLimit` tells the work the limit has won, so that it sends nothing more.
function bounded(work, ms, code, onLimit) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => { if (onLimit) onLimit(); reject(failure(code, 'timed out')); }, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  let p;
  try { p = Promise.resolve(work()); } catch (e) { p = Promise.reject(e); }
  p.catch(() => {});
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}

// A ledger row's detail with every denied key removed, at any depth. Text that is JSON is read first.
function scrubDetail(value) {
  let v = value;
  if (typeof v === 'string') {
    try { v = JSON.parse(v); } catch (_e) { return null; }
  }
  const walk = (x, depth) => {
    if (x === null || typeof x !== 'object') return x;
    if (depth > 8) return null;
    if (Array.isArray(x)) return x.map((y) => walk(y, depth + 1));
    const out = {};
    for (const k of Object.keys(x)) if (!DETAIL_DENIED.test(k)) out[k] = walk(x[k], depth + 1);
    return out;
  };
  return v === undefined ? null : walk(v, 0);
}

// The health question that is out on a pool, by the pool: one at a time. Emptied as each read settles.
const healthInFlight = new WeakMap();

function askHealth(pool) {
  const out = healthInFlight.get(pool);
  if (out) return out;
  const asked = Promise.resolve()
    .then(() => pool.query({ sql: HEALTH_SQL, values: [HEARTBEAT_KEY, SWEEP_KEY], timeout: HEALTH_MS }))
    .finally(() => { if (healthInFlight.get(pool) === asked) healthInFlight.delete(pool); });
  asked.catch(() => {});
  healthInFlight.set(pool, asked);
  return asked;
}

// A tenant's last drift result, by tenant id: { at, slug, dbName, drift }. Bounded (DRIFT_CACHE_MAX); an entry is
// dropped when it is older than DRIFT_TTL_MS, when the tenant's slug or schema is no longer the one it was made for,
// and when a later check fails.
const driftCache = new Map();

function create({ masterPool, tenantPoolFor, now = Date.now, registryHealth = () => ({ enabled: true }), implicitId = require('../../lib/tenant').rules.IMPLICIT_ID } = {}) {
  if (!masterPool || typeof masterPool.query !== 'function') throw new TypeError('tenantOverview: masterPool is required');
  if (typeof tenantPoolFor !== 'function') throw new TypeError('tenantOverview: tenantPoolFor is required');

  const read = async (ctl, sql, values) => {
    if (ctl.stopped) throw failure('REGISTRY_TIMEOUT', 'the registry read was given up on');   // send nothing after the guard gave up
    const out = await masterPool.query({ sql, values: values || [], timeout: STATEMENT_MS });
    const rows = Array.isArray(out) ? out[0] : null;
    if (!Array.isArray(rows)) throw failure('REGISTRY_BAD_RESULT', 'registry read answered no rows array');
    return rows;
  };

  // One tenant's own database: the two state rows. Never throws.
  async function healthOf(row) {
    const out = { ok: false, heartbeatAt: null, heartbeatAgeSec: null, alertSweepAt: null, error: null };
    try {
      const rows = await bounded(async () => {
        const pool = tenantPoolFor({ id: row.id, slug: row.slug, status: row.status });
        const res = await askHealth(pool);
        const got = Array.isArray(res) ? res[0] : null;
        if (!Array.isArray(got)) throw failure('HEALTH_BAD_RESULT', 'health read answered no rows array');
        return got;
      }, HEALTH_MS, 'HEALTH_TIMEOUT');
      const valueOf = (key) => { const r = rows.find((x) => x && x.key === key); return r ? iso(r.value) : null; };
      out.heartbeatAt = valueOf(HEARTBEAT_KEY);
      out.alertSweepAt = valueOf(SWEEP_KEY);
      if (out.heartbeatAt !== null) out.heartbeatAgeSec = Math.max(0, Math.floor((Number(now()) - new Date(out.heartbeatAt).getTime()) / 1000));
      out.ok = true;
    } catch (e) {
      const code = codeOf(e);
      out.error = code === 'ER_QUERY_TIMEOUT' ? 'HEALTH_TIMEOUT' : code;   // the server's limit and ours are one answer
    }
    return out;
  }

  // The registry, read whole. → { ledgerTable, provisioningTable, docBucketColumn, storageBucketColumns, rows: [the tenant records, without health] }
  async function registry(ctl) {
    const tables = (await read(ctl, TABLES_SQL)).map((r) => String(r.t));
    const provisioningTable = tables.includes('tenant_provisioning_steps');
    const ledgerTable = tables.includes('tenant_migrations');
    const column = await read(ctl, BUCKET_COLUMN_SQL);
    const docBucketColumn = column.length === 1 && Number(column[0] && column[0].n) === 1;
    const two = docBucketColumn ? await read(ctl, STORAGE_COLUMNS_SQL) : [];
    const storageBucketColumns = two.length === 1 && Number(two[0] && two[0].n) === 2;
    const tenantRows = await read(ctl, storageBucketColumns ? TENANTS_SQL_STORAGE : docBucketColumn ? TENANTS_SQL : TENANTS_SQL_NO_BUCKET);
    const hostRows = await read(ctl, HOSTS_SQL);
    const credentialRows = await read(ctl, CREDENTIAL_ROLES_SQL);
    const stepRows = provisioningTable ? await read(ctl, STEPS_SQL) : [];
    const latestRows = ledgerTable ? await read(ctl, MIGRATIONS_LATEST_SQL) : [];
    const countRows = ledgerTable ? await read(ctl, MIGRATIONS_COUNT_SQL) : [];

    const behind = ledgerTable ? behindOf(tenantRows, latestRows).behind : [];
    const counts = new Map(countRows.map((r) => [Number(r.tenant_id), Number(r.n)]));
    const rows = tenantRows.map((t) => {
      const id = Number(t.id);
      const slug = String(t.slug);
      const status = String(t.status);
      const steps = stepRows.filter((s) => Number(s.tenant_id) === id).map((s) => ({ step: String(s.step), status: String(s.status), at: iso(s.finished_at) || iso(s.started_at) }));
      const last = steps.reduce((a, b) => (a === null || String(b.at) > String(a.at) ? b : a), null);
      const walked = WALKED.includes(status);
      return {
        id,
        slug,
        status,
        isImplicit: id === implicitId,
        dbName: String(t.db_name),
        docBucket: docBucketColumn && t.doc_bucket != null ? String(t.doc_bucket) : null,
        // the row's names, as doc_bucket is: for the implicit tenant the service reads its environment, not these
        uploadsBucket: storageBucketColumns && t.uploads_bucket != null ? String(t.uploads_bucket) : null,
        archiveBucket: storageBucketColumns && t.archive_bucket != null ? String(t.archive_bucket) : null,
        createdAt: iso(t.created_at),
        hosts: hostRows.filter((h) => Number(h.tenant_id) === id).map((h) => ({ hostname: String(h.hostname), role: String(h.role), kind: String(h.kind), status: String(h.status), verifiedAt: iso(h.verified_at) })),
        credentialRoles: CREDENTIAL_ROLES.filter((role) => credentialRows.some((c) => Number(c.tenant_id) === id && c.role === role)),
        provisioning: last === null ? null : { lastStep: last.step, lastStatus: last.status, at: last.at },
        migrations: ledgerTable
          ? { recorded: counts.get(id) || 0, walked, behind: walked ? behind.filter((b) => b.missing.some((m) => m.slug === slug)).map((b) => b.script) : [] }
          : null,
      };
    });
    return { ledgerTable, provisioningTable, docBucketColumn, storageBucketColumns, rows };
  }

  const withHealth = async (row) => ({ ...row, health: row.status === 'active' ? await healthOf(row) : null });

  // Drift is asked of an ACTIVE tenant other than the implicit tenant (the reference): no pool is built for any other.
  const driftable = (row) => row.status === 'active' && row.isImplicit !== true;

  // What is kept for this tenant and still fresh, or null.
  function keptDrift(row) {
    const e = driftCache.get(row.id);
    if (!e) return null;
    if (Number(now()) - e.at >= DRIFT_TTL_MS || e.slug !== row.slug || e.dbName !== row.dbName) { driftCache.delete(row.id); return null; }
    return e.drift;
  }

  // The list's part of a result: the counts, never the findings.
  const driftCounts = (d) => (d === null ? null : { behind: d.behind, ahead: d.ahead, comments: d.comments, orphans: d.orphans, checkedAt: d.checkedAt, error: d.error });

  // One tenant's schema against the implicit tenant's, now. Never throws: a failure is a code, and is not kept.
  async function driftOf(row, reference) {
    const checkedAt = iso(Number(now()));
    try {
      if (!reference) throw failure('DRIFT_NO_REFERENCE', `tenant ${implicitId} is not on the registry`);
      const poolOf = (r) => tenantPoolFor({ id: r.id, slug: r.slug, status: r.status });
      const res = await schemaDrift.check(poolOf(reference), poolOf(row));
      const capped = schemaDrift.cap(res.findings, DRIFT_FINDINGS_MAX);
      const drift = {
        behind: res.summary.behind, ahead: res.summary.ahead, comments: res.summary.comments, orphans: res.summary.orphans, checkedAt, error: null,
        total: capped.total, findings: capped.shown.map((f) => ({ class: String(f.class), object: String(f.object), detail: String(f.detail) })),
      };
      driftCache.delete(row.id);                                   // set again below: the newest entry is the last key
      while (driftCache.size >= DRIFT_CACHE_MAX) driftCache.delete(driftCache.keys().next().value);
      driftCache.set(row.id, { at: Number(now()), slug: row.slug, dbName: row.dbName, drift });
      return drift;
    } catch (e) {
      driftCache.delete(row.id);
      const code = codeOf(e);
      const side = e && (e.side === 'reference' || e.side === 'tenant') ? e.side : null;
      return { behind: null, ahead: null, comments: null, orphans: null, checkedAt, error: code === 'ER_QUERY_TIMEOUT' ? 'DRIFT_TIMEOUT' : code, side, total: null, findings: [] };
    }
  }

  /** Every tenant. Rejects (a code) when the registry cannot be read. */
  async function overview() {
    const ctl = { stopped: false };
    const reg = await bounded(() => registry(ctl), REGISTRY_READ_MS, 'REGISTRY_TIMEOUT', () => { ctl.stopped = true; });
    // the list never computes drift: what is kept, or null
    const tenants = (await Promise.all(reg.rows.map(withHealth))).map((t) => ({ ...t, drift: driftable(t) ? driftCounts(keptDrift(t)) : null }));
    return { asOf: iso(Number(now())), registry: registryHealth(), ledgerTable: reg.ledgerTable, provisioningTable: reg.provisioningTable, docBucketColumn: reg.docBucketColumn, storageBucketColumns: reg.storageBucketColumns, tenants };
  }

  /**
   * One tenant by slug, with its ledgers and its schema drift: null when the slug is not a slug or names no tenant.
   * `fresh` computes the drift again even when a result is kept.
   */
  async function detail(slug, { fresh = false } = {}) {
    if (!isSlug(slug)) return null;
    const ctl = { stopped: false };
    const found = await bounded(async () => {
      const reg = await registry(ctl);
      const row = reg.rows.find((r) => r.slug === slug);
      if (!row) return null;
      const steps = reg.provisioningTable ? await read(ctl, STEPS_DETAIL_SQL, [row.id]) : [];
      const recent = reg.ledgerTable ? await read(ctl, MIGRATIONS_RECENT_SQL, [row.id]) : [];
      return { reg, row, steps, recent };
    }, REGISTRY_READ_MS, 'REGISTRY_TIMEOUT', () => { ctl.stopped = true; });
    if (found === null) return null;
    const { reg, row, steps, recent } = found;
    let drift = null;
    if (driftable(row)) drift = (fresh === true ? null : keptDrift(row)) || await driftOf(row, reg.rows.find((r) => r.isImplicit === true) || null);
    return {
      asOf: iso(Number(now())),
      registry: registryHealth(),
      ledgerTable: reg.ledgerTable,
      provisioningTable: reg.provisioningTable,
      docBucketColumn: reg.docBucketColumn,
      storageBucketColumns: reg.storageBucketColumns,
      tenant: {
        ...(await withHealth(row)),
        drift,
        provisioningSteps: steps.map((s) => ({ step: String(s.step), status: String(s.status), startedAt: iso(s.started_at), finishedAt: iso(s.finished_at), detail: scrubDetail(s.detail) })),
        recentMigrations: reg.ledgerTable
          ? recent.map((m) => ({ id: Number(m.id), script: String(m.script), sha256: String(m.script_sha256), outcome: String(m.outcome), exitCode: m.exit_code == null ? null : Number(m.exit_code), lastLine: m.last_line == null ? null : String(m.last_line), startedAt: iso(m.started_at), finishedAt: iso(m.finished_at) }))
          : null,
      },
    };
  }

  return Object.freeze({ overview, detail });
}

// Test seam: forget every kept drift result.
function _test({ resetDrift } = {}) {
  if (resetDrift) driftCache.clear();
  return { driftKept: driftCache.size };
}

module.exports = Object.freeze({
  create, isSlug, scrubDetail, codeOf, _test, DRIFT_TTL_MS, DRIFT_CACHE_MAX, DRIFT_FINDINGS_MAX, SLUG_RE, STATEMENT_MS, STATEMENT_SERVER_MS, REGISTRY_READ_MS, HEALTH_MS, HEALTH_SERVER_MS, RECENT_MIGRATIONS, HEARTBEAT_KEY, SWEEP_KEY, CREDENTIAL_ROLES,
  TABLES_SQL, BUCKET_COLUMN_SQL, STORAGE_COLUMNS_SQL, TENANTS_SQL, TENANTS_SQL_NO_BUCKET, TENANTS_SQL_STORAGE, HOSTS_SQL, CREDENTIAL_ROLES_SQL, STEPS_SQL, STEPS_DETAIL_SQL, MIGRATIONS_LATEST_SQL, MIGRATIONS_COUNT_SQL, MIGRATIONS_RECENT_SQL, HEALTH_SQL,
});
