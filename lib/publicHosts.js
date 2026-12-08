// lib/publicHosts.js
//
/**
 * Public hosts — the one reader of the `hosts` table (hosts-routes S3a,
 * ref/plans.md "Front door, hosts and routes").
 *
 * The firm's PUBLIC hosts (4lsg.com, www.4lsg.com) are rows of `hosts` with
 * role 'public' and status 'active'. The row marked is_primary is the host
 * client-facing links are minted on (lib/firmConfig publicUrl()); a row with
 * redirect_to_primary = 1 sends GET / HEAD to that host
 * (routes/pageLanding.js, the canonicalize step). Which hosts are public is a
 * SECURITY boundary — authored page HTML serves only there, never on the
 * origin that holds the staff JWT (AI_CONTEXT §3) — so this file is the only
 * place that decides it: pageLanding's gate, hostRouteService's host rule and
 * publicUrl() all read here.
 *
 * READS ARE SYNCHRONOUS over a cached copy — the shape of lib/firmConfig.js:
 *   - one query loads every active public row, primary first, then id order;
 *   - list() / primary() / redirectsToPrimary() serve the current copy and,
 *     when it is older than 60 s, start a fire-and-forget refresh;
 *   - FAIL OPEN TO THE LAST GOOD ROWS: a refresh that fails keeps what was
 *     loaded before and retries in 5 s; a load that has not answered in
 *     5 s is ended as a failure the same way (pure JS — the query is not
 *     cancelled; its late answer is still installed unless a newer load
 *     has landed). A DB blip never empties the list —
 *     an empty list would un-gate every public host;
 *   - before the first successful load the list is EMPTY. ready() resolves
 *     when the first load attempt has finished (it never rejects), so the
 *     host middleware can hold a cold instance's first requests until the
 *     list is known; server.js primes it at boot.
 *   - invalidate() zeroes the TTL (for a future writer on this instance;
 *     other Cloud Run instances converge within the TTL).
 *
 * Nothing writes the table from the app yet: the rows are seeded by
 * scripts/hostsS3aMigrate.js and changed in the SU db console. role 'app'
 * rows and brand_id are not read here.
 */
'use strict';

const TTL_MS = 60 * 1000;
const RETRY_MS = 5000;
const LOAD_TIMEOUT_MS = 5000;   // a load that has not answered by then is over: a failure, retried

const SELECT_SQL =
  "SELECT id, hostname, is_primary, redirect_to_primary FROM hosts " +
  "WHERE role = 'public' AND status = 'active' ORDER BY is_primary DESC, id";

let dbRef = null;        // lazy — tests inject a fake before the first refresh
let cache = [];          // [{ id, hostname, is_primary, redirect_to_primary }], primary first
let cacheAt = 0;         // epoch ms of the last successful (or fail-open) load
let inflight = null;     // in-progress refresh promise (never rejects), or null
let firstDone = false;   // the first load attempt has finished, success or failure
let attemptSeq = 0;      // one per load attempt
let landedSeq = 0;       // the attempt whose rows are in `cache`
let loadTimeoutMs = LOAD_TIMEOUT_MS;
let epoch = 0;           // bumped by a test reset, so a load from before it writes nothing

/** Lower-case, no scheme / path / port. Same rule as pageService.normalizeHost. */
function normalize(raw) {
  if (raw == null) return '';
  return String(raw).trim().toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '');
}

/** DB rows → the cached shape. mysql2 hands tinyint back as 1/0: map to booleans. */
function shapeRows(rows) {
  const out = [];
  const seen = new Set();
  for (const r of rows || []) {
    const hostname = normalize(r && r.hostname);
    if (!hostname || seen.has(hostname)) continue;
    seen.add(hostname);
    out.push({
      id: r.id == null ? null : Number(r.id),
      hostname,
      is_primary: !!Number(r.is_primary),
      redirect_to_primary: !!Number(r.redirect_to_primary),
    });
  }
  // The query orders already; sorting here keeps the contract for any source.
  out.sort((a, b) => (Number(b.is_primary) - Number(a.is_primary)) || ((a.id || 0) - (b.id || 0)));
  return out;
}

function getDb() {
  if (!dbRef) dbRef = require('../startup/db');
  return dbRef;
}

/** Throttled fire-and-forget refresh. Safe on every read. Never throws. */
function refresh() {
  if (inflight || Date.now() - cacheAt < TTL_MS) return;
  // Under jest, never lazy-require the real DB pool (lib/firmConfig.js has the
  // same guard, for the same reason). Tests inject a fake via _test({ db }) or
  // seed rows via _test({ rows }).
  if (!dbRef && process.env.JEST_WORKER_ID !== undefined) return;
  let db;
  try {
    db = getDb();
  } catch (err) {
    console.error('[publicHosts] db module unavailable:', err.message);
    cacheAt = Date.now() - (TTL_MS - RETRY_MS);
    firstDone = true;
    return;
  }
  let query;
  try {
    query = Promise.resolve(db.query(SELECT_SQL));
  } catch (err) {
    query = Promise.reject(err);
  }
  const mine = epoch;
  const seq = ++attemptSeq;
  let over = false;          // this attempt has ended (answered, failed, or timed out)
  // The attempt is over when the query settles OR the time limit passes,
  // whichever is first. It only ever clears ITS OWN inflight: an answer that
  // arrives after the limit must not clear a newer attempt's.
  const end = () => {
    over = true;
    if (mine !== epoch) return;
    if (inflight === attempt) inflight = null;
    firstDone = true;
  };
  const attempt = new Promise((resolve) => {
    // A query that never answers would otherwise hold `inflight` for good:
    // no refresh could start again and the first load would never be "done".
    const timer = setTimeout(() => {
      if (over) return;
      if (mine === epoch) {
        console.error(`[publicHosts] refresh did not answer in ${loadTimeoutMs} ms — keeping the last rows, retrying in ${RETRY_MS / 1000} s`);
        cacheAt = Date.now() - (TTL_MS - RETRY_MS);
      }
      end();
      resolve();
    }, loadTimeoutMs);
    if (timer.unref) timer.unref();
    query
      .then(([rows]) => {
        clearTimeout(timer);
        if (mine !== epoch) return;
        // A late answer (after the limit) is still the table's truth: it is
        // installed unless a NEWER attempt has already landed its rows.
        if (seq < landedSeq) return;
        const next = shapeRows(rows);
        const primaries = next.filter((r) => r.is_primary).length;
        if (next.length && primaries !== 1) {
          console.error(`[publicHosts] ${primaries} active public hosts are marked primary (expected 1) — using ${next[0].hostname}`);
        }
        cache = next;
        cacheAt = Date.now();
        landedSeq = seq;
      })
      .catch((err) => {
        clearTimeout(timer);
        if (mine !== epoch) return;
        if (over) return;      // it already counted as a failure when the limit passed
        // FAIL OPEN: keep the last good rows, retry in 5 s rather than 60.
        console.error('[publicHosts] refresh failed:', err && err.message);
        cacheAt = Date.now() - (TTL_MS - RETRY_MS);
      })
      .then(() => { end(); resolve(); });
  });
  inflight = attempt;
}

/** The active public hostnames, primary first. [] before the first good load. */
function list() {
  refresh();
  return cache.map((r) => r.hostname);
}

/** The host links are minted on, or null when no public host is known. */
function primary() {
  refresh();
  return cache.length ? cache[0].hostname : null;
}

/** Copies of the cached rows, primary first. */
function rows() {
  refresh();
  return cache.map((r) => ({ ...r }));
}

/**
 * True when `host` is an active public host, is not the primary, and is
 * flagged to send GET / HEAD to the primary.
 */
function redirectsToPrimary(host) {
  refresh();
  const h = normalize(host);
  if (!h || !cache.length || h === cache[0].hostname) return false;
  const row = cache.find((r) => r.hostname === h);
  return !!(row && row.redirect_to_primary);
}

/** Zero the TTL so the next read starts a refresh. */
function invalidate() {
  cacheAt = 0;
}

/** Awaited load — for a boot path or a test. Never throws. */
async function prime() {
  cacheAt = 0;
  refresh();
  if (inflight) await inflight;
}

/** True once the first load attempt has finished (or none can be made). */
function isReady() {
  if (firstDone) return true;
  refresh();
  return firstDone || !inflight;
}

/**
 * Resolves when the FIRST load attempt has finished, success or failure.
 * Never rejects. Resolved at once when nothing can be waited for (the load
 * already finished, or no db can be reached to start one).
 */
function ready() {
  if (isReady()) return Promise.resolve();
  return inflight;   // resolves when that attempt is over; never rejects
}

/**
 * Test seam. Not for production use.
 *   db         — the pool refresh() queries
 *   resetCache — back to the cold state (no rows, first load not attempted)
 *   loadTimeoutMs — the load's time limit (null = the default)
 *   rows       — seed the cache as a finished, fresh load. Row objects
 *                ({ hostname, is_primary, redirect_to_primary, id }).
 */
function _test({ db, resetCache, rows: seed, loadTimeoutMs: limit } = {}) {
  if (db !== undefined) dbRef = db;
  if (limit !== undefined) loadTimeoutMs = limit === null ? LOAD_TIMEOUT_MS : limit;
  if (resetCache) {
    epoch += 1;
    cache = [];
    cacheAt = 0;
    inflight = null;
    firstDone = false;
  }
  if (seed !== undefined) {
    cache = shapeRows(seed);
    cacheAt = Date.now();
    firstDone = true;
    landedSeq = ++attemptSeq;   // newer than any load still out
  }
}

module.exports = {
  list, primary, rows, redirectsToPrimary, normalize,
  invalidate, prime, ready, isReady, _test,
  TTL_MS, RETRY_MS, LOAD_TIMEOUT_MS, SELECT_SQL,
};
