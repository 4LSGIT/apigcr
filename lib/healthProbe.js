// lib/healthProbe.js
//
/**
 * Is the database answering? — the probe behind GET /api/healthz
 * (routes/api.healthz.js), for readers that only want a yes or a no: a Google
 * Cloud Monitoring uptime check (ref/INFRA_GCP.md, "Uptime check") and a
 * status light that polls it. GET /api/version cannot answer this: it catches
 * a failed database read and still answers 200, so it proves only that the
 * process serves.
 *
 *   check(db?) → Promise<boolean>; never rejects. true = the database
 *               answered `SELECT 1 AS ok` with ok = 1 inside the bound.
 *
 * THE HANDLE. With no argument — and for the implicit tenant's own request —
 * it is a platform value, like the build floor (lib/appBuild.js): the probe
 * runs on lib/platformDb's wiredDb(), the implicit tenant's main pool — the
 * process's default database, by that name, NOT the alert sink's handle —
 * resolved at call time, never at load. It reads no ambient, so it cannot
 * throw NO_TENANT.
 *
 * ANOTHER TENANT'S HOST (T8d-3). The route passes the request's own handle
 * (req.db — its tenant's main pool). A handle that is NOT the wired tenant's
 * (lib/platformDb ownsWired()) is probed ITSELF, with a cached answer of its own:
 * a firm's uptime check on its own host is told about ITS database, and
 * neither it nor the platform's answer is ever read for the other — a
 * tenant's host cannot learn whether another firm's database is up. Keyed by
 * the handle (a WeakMap), so this file asks for no tenant and no pool: the
 * request brought both. A tenant with no database never gets here — its
 * request ends before the route (server.js, req.db).
 *
 * BOUNDED. 3 s twice over: the query's own mysql2 `timeout`, and a
 * Promise.race guard, so a socket that never answers (or a pool that never
 * hands out a connection) cannot hold the request. The late result of a query
 * the guard gave up on is ignored.
 *
 * CACHED. The result — success and failure alike — is kept for 15 s per
 * process, and concurrent callers share ONE in-flight probe, so no amount of
 * polling becomes database load, and a dead database is asked once per 15 s
 * per instance, not once per poll.
 *
 * QUIET. No write, no alert, no email: each would need the database that is
 * down. One console.warn when the answer turns to down (including the first
 * answer of a process, if it is down), one console.log when it turns back to
 * ok — never one per request. The warn names an error CODE (or 'timeout'),
 * never an error message (a connect error quotes the host).
 *
 * UNDER JEST no pool is opened (the rule of lib/appBuild.js): a test injects
 * a handle with _test({ db }), or — having mocked the pool modules — asks for
 * the production lookup with _test({ viaPlatformDb: true }). With neither,
 * the probe reports down.
 */
'use strict';

const TTL_MS = 15 * 1000;
const TIMEOUT_MS = 3000;
const SQL = 'SELECT 1 AS ok';

// One answer per process (a platform value, not a tenant's): { at, ok }, ok
// null until the first probe has finished.
let last = { at: 0, ok: null };
let inflight = null;
// Another tenant's own handle → { at, ok, inflight }: the same cache and the
// same one-probe-in-flight rule, per handle (THE HANDLE, above).
let others = new WeakMap();
let testDb = null;            // test seam: the handle to probe instead of wiredDb()
let viaPlatformDb = false;    // test seam: let a jest run ask lib/platformDb

function handle() {
  if (testDb) return testDb;
  if (!viaPlatformDb && process.env.JEST_WORKER_ID !== undefined) {
    throw Object.assign(new Error('no handle under jest'), { code: 'NO_HANDLE_UNDER_JEST' });
  }
  return require('./platformDb').wiredDb();   // lazy require: nothing at load
}

/** One bounded probe of get()'s handle (the platform's, by default) → { ok, reason }. Never rejects. */
function probeOnce(get = handle) {
  let timer;
  const bound = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), TIMEOUT_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  let query;
  try {
    query = Promise.resolve(get().query({ sql: SQL, timeout: TIMEOUT_MS })).then(
      (result) => {
        const rows = Array.isArray(result) ? result[0] : null;
        const ok = Array.isArray(rows) && rows.length === 1 && rows[0] != null && Number(rows[0].ok) === 1;
        return ok ? { ok: true } : { ok: false, reason: 'unexpected_result' };
      },
      (err) => ({ ok: false, reason: (err && err.code) || 'error' }),
    );
  } catch (err) {
    query = Promise.resolve({ ok: false, reason: (err && err.code) || 'error' });
  }
  return Promise.race([query, bound]).finally(() => clearTimeout(timer));
}

function record({ ok, reason }) {
  const was = last.ok;
  last = { at: Date.now(), ok };
  if (!ok && was !== false) console.warn(`[healthz] database probe failed (${String(reason).slice(0, 64)}) — /api/healthz answers down`);
  if (ok && was === false) console.log('[healthz] database probe ok again — /api/healthz answers ok');
  return ok;
}

/** Is `db` a handle to probe for itself — a real handle that is not the platform's own? */
function isOther(db) {
  if (db === undefined || db === null || (typeof db !== 'object' && typeof db !== 'function')) return false;
  if (testDb && db === testDb) return false;
  try {
    return require('./platformDb').ownsWired(db) !== true;   // lazy require: nothing at load
  } catch (_) {
    return true;   // cannot tell whose it is: the request's own handle is the one honest thing to ask
  }
}

/** check() for a tenant's own handle: its own cached answer, its own probe in flight. */
function checkOther(db) {
  let s = others.get(db);
  if (!s) { s = { at: 0, ok: null, inflight: null }; others.set(db, s); }
  if (s.ok !== null && Date.now() - s.at < TTL_MS) return Promise.resolve(s.ok);
  if (!s.inflight) {
    s.inflight = probeOnce(() => db)
      .then((r) => r, () => ({ ok: false, reason: 'error' }))
      .then(({ ok, reason }) => {
        const was = s.ok;
        s.at = Date.now();
        s.ok = ok;
        if (!ok && was !== false) console.warn(`[healthz] a tenant's database probe failed (${String(reason).slice(0, 64)}) — /api/healthz answers down on its host`);
        if (ok && was === false) console.log('[healthz] a tenant\'s database probe ok again — /api/healthz answers ok on its host');
        return ok;
      })
      .finally(() => { s.inflight = null; });
  }
  return s.inflight;
}

/**
 * The cached answer, or the one probe in flight, or a new probe. Never rejects.
 * @param {object} [db]  the request's own handle; one that is not the platform's is probed itself (THE HANDLE)
 */
function check(db) {
  if (isOther(db)) return checkOther(db);
  if (last.ok !== null && Date.now() - last.at < TTL_MS) return Promise.resolve(last.ok);
  if (!inflight) {
    inflight = probeOnce()
      .then(record, () => record({ ok: false, reason: 'error' }))
      .finally(() => { inflight = null; });
  }
  return inflight;
}

/**
 * Test seam. Not for production use.
 *   db            — the handle probed (null = none)
 *   viaPlatformDb — true: with no injected handle, ask lib/platformDb as
 *                   production does (only in a suite that mocks the pool modules)
 *   resetCache    — forget the last answer and any probe in flight
 */
function _test({ db, viaPlatformDb: via, resetCache } = {}) {
  if (db !== undefined) testDb = db;
  if (via !== undefined) viaPlatformDb = !!via;
  if (resetCache) { last = { at: 0, ok: null }; inflight = null; others = new WeakMap(); }
}

module.exports = { check, _test, TTL_MS, TIMEOUT_MS, SQL };
