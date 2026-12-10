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
 *   - one query loads every active row of the three roles; the PUBLIC rows
 *     are kept the firm's first, then primary first, then id order; the app
 *     rows apart, as names only (appHosts()); the portal rows apart too, as
 *     name + brand (portalHosts());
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
 * scripts/hostsS3aMigrate.js and changed in the SU db console. brand_id
 * groups the public hosts: the firm's (NULL) and each brand's, one primary
 * per group (hosts-routes S3c).
 *
 * role 'app' rows name hosts of the STAFF app (hosts-routes S4a). They are
 * read for one caller — lib/frontDoor.kindOfHost, which tells a known host
 * from an unknown one — and are kept strictly apart: an app row is never in
 * list() / rows() (that would gate the staff app as a public host) and a
 * public row never in appHosts().
 *
 * role 'portal' rows name hosts of the CLIENT PORTAL (hosts-routes S4d): an
 * origin that serves only /portal and /api/portal — the portal keeps its
 * login token in localStorage, so neither the staff app nor an authored page
 * may ever answer there (routes/pageLanding.js, the portal branch). brand_id
 * says whose portal it is (NULL = the firm's). A portal row is in
 * portalHosts() / isPortal() and NOWHERE else: never in list() / rows() /
 * primary*() / redirectsToPrimary() (it is not a landing host, and no link
 * is minted on it) and never in appHosts(). brandOfHost() answers for a
 * public or a portal host; brandOf() stays public-only.
 *
 * A row of any other role is ignored.
 */
'use strict';

const TTL_MS = 60 * 1000;
const RETRY_MS = 5000;
const LOAD_TIMEOUT_MS = 5000;   // a load that has not answered by then is over: a failure, retried

const SELECT_SQL =
  "SELECT id, hostname, role, is_primary, redirect_to_primary, brand_id FROM hosts " +
  "WHERE role IN ('public', 'app', 'portal') AND status = 'active' ORDER BY (brand_id IS NULL) DESC, is_primary DESC, id";

let dbRef = null;        // lazy — tests inject a fake before the first refresh
let cache = [];          // [{ id, hostname, is_primary, redirect_to_primary, brand_id }], the firm's primary first
let appCache = [];       // hostnames of the active role 'app' rows, id order
let portalCache = [];    // [{ hostname, brand_id }] of the active role 'portal' rows, id order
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

/** A brand id as the cache keys it: a positive integer, else null (the firm). */
function brandKey(v) {
  // a number or a string of digits only: Number() would also take true, '0x7', [7]
  if (typeof v !== 'number' && !(typeof v === 'string' && /^\d{1,15}$/.test(v))) return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * The host a GROUP's links are made on — the group is the firm (brand null)
 * or one brand: its row marked primary, else its lowest id. Null when the
 * group has no active public host.
 */
function leader(brand) {
  return cache.find((r) => r.brand_id === brand) || null;
}

/**
 * A row's role as the reader keys it. The column is NOT NULL; a row object
 * without the key (a test seed) is a public row. Compared the way the
 * column's collation would: case-insensitive, trailing spaces ignored.
 */
function roleOf(r) {
  if (!r || r.role == null) return 'public';
  return String(r.role).toLowerCase().trimEnd();
}

/** DB rows → the normalized hostnames of the role 'app' rows, id order. */
function shapeAppRows(rows) {
  const picked = [];
  const seen = new Set();
  for (const r of rows || []) {
    if (roleOf(r) !== 'app') continue;
    const hostname = normalize(r.hostname);
    if (!hostname || seen.has(hostname)) continue;
    seen.add(hostname);
    picked.push({ id: r.id == null ? 0 : Number(r.id), hostname });
  }
  picked.sort((a, b) => a.id - b.id);
  return picked.map((r) => r.hostname);
}

/** DB rows → [{ hostname, brand_id }] of the role 'portal' rows, id order. */
function shapePortalRows(rows) {
  const picked = [];
  const seen = new Set();
  for (const r of rows || []) {
    if (roleOf(r) !== 'portal') continue;
    const hostname = normalize(r.hostname);
    if (!hostname || seen.has(hostname)) continue;
    seen.add(hostname);
    picked.push({ id: r.id == null ? 0 : Number(r.id), hostname, brand_id: brandKey(r.brand_id) });
  }
  picked.sort((a, b) => a.id - b.id);
  return picked.map((r) => ({ hostname: r.hostname, brand_id: r.brand_id }));
}

/** DB rows → the cached shape of the PUBLIC rows. mysql2 hands tinyint back as 1/0: map to booleans. */
function shapeRows(rows) {
  const out = [];
  const seen = new Set();
  for (const r of rows || []) {
    if (roleOf(r) !== 'public') continue;
    const hostname = normalize(r && r.hostname);
    if (!hostname || seen.has(hostname)) continue;
    seen.add(hostname);
    out.push({
      id: r.id == null ? null : Number(r.id),
      hostname,
      is_primary: !!Number(r.is_primary),
      redirect_to_primary: !!Number(r.redirect_to_primary),
      brand_id: brandKey(r.brand_id),
    });
  }
  // The query orders already; sorting here keeps the contract for any source:
  // the firm's hosts (no brand) first, then primary first, then id.
  out.sort((a, b) => (Number(b.brand_id === null) - Number(a.brand_id === null))
    || (Number(b.is_primary) - Number(a.is_primary)) || ((a.id || 0) - (b.id || 0)));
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
        // one primary per group: the firm's hosts, and each brand's
        const groups = new Map();
        for (const r of next) {
          const g = groups.get(r.brand_id) || { n: 0, first: r.hostname };
          if (r.is_primary) g.n += 1;
          groups.set(r.brand_id, g);
        }
        for (const [brand, g] of groups) {
          if (g.n !== 1) {
            console.error(`[publicHosts] ${g.n} active public hosts of ${brand === null ? 'the firm' : 'brand ' + brand} are marked primary (expected 1) — using ${g.first}`);
          }
        }
        cache = next;
        appCache = shapeAppRows(rows);
        portalCache = shapePortalRows(rows);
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

/**
 * The active hosts of the STAFF app (role 'app'), normalized. Never a public
 * host. [] before the first good load.
 */
function appHosts() {
  refresh();
  return appCache.slice();
}

/**
 * The active hosts of the CLIENT PORTAL (role 'portal'), normalized, a copy.
 * Never a public or an app host. [] before the first good load.
 */
function portalHosts() {
  refresh();
  return portalCache.map((r) => r.hostname);
}

/** True when `host` is an active portal host. */
function isPortal(host) {
  refresh();
  const h = normalize(host);
  return !!h && portalCache.some((r) => r.hostname === h);
}

/**
 * The brand an active PUBLIC or PORTAL host belongs to (its id), or null:
 * the firm's own host, or a host that is neither.
 */
function brandOfHost(host) {
  refresh();
  const h = normalize(host);
  if (!h) return null;
  const row = cache.find((r) => r.hostname === h) || portalCache.find((r) => r.hostname === h);
  return row ? row.brand_id : null;
}

/** The host the FIRM's links are minted on, or null when it has no public host. */
function primary() {
  refresh();
  const row = leader(null);
  return row ? row.hostname : null;
}

/**
 * The host a BRAND's links are minted on, or null when that brand has no
 * active public host. Keyed on the host row's own status only — never on
 * whether the brand is still active: a retired brand's host keeps resolving
 * (links already sent point at it). null / undefined / not an id → null.
 */
function primaryFor(brandId) {
  refresh();
  const brand = brandKey(brandId);
  if (brand === null) return null;
  const row = leader(brand);
  return row ? row.hostname : null;
}

/** The brand an active public host belongs to (its id), or null: the firm's, or not a public host. */
function brandOf(host) {
  refresh();
  const h = normalize(host);
  const row = h && cache.find((r) => r.hostname === h);
  return row ? row.brand_id : null;
}

/**
 * The primary host of `host`'s own group (the firm's hosts, or its brand's),
 * or null when `host` is not an active public host.
 */
function primaryOfGroup(host) {
  refresh();
  const h = normalize(host);
  const row = h && cache.find((r) => r.hostname === h);
  if (!row) return null;
  return leader(row.brand_id).hostname;
}

/** Copies of the cached rows, primary first. */
function rows() {
  refresh();
  return cache.map((r) => ({ ...r }));
}

/**
 * True when `host` is an active public host, is not the primary of its own
 * group, and is flagged to send GET / HEAD to that primary.
 */
function redirectsToPrimary(host) {
  refresh();
  const h = normalize(host);
  const row = h && cache.find((r) => r.hostname === h);
  if (!row || !row.redirect_to_primary) return false;
  return leader(row.brand_id).hostname !== h;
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
 *                ({ hostname, is_primary, redirect_to_primary, id }); one
 *                with role 'app' seeds appHosts() instead, one with role
 *                'portal' portalHosts().
 */
function _test({ db, resetCache, rows: seed, loadTimeoutMs: limit } = {}) {
  if (db !== undefined) dbRef = db;
  if (limit !== undefined) loadTimeoutMs = limit === null ? LOAD_TIMEOUT_MS : limit;
  if (resetCache) {
    epoch += 1;
    cache = [];
    appCache = [];
    portalCache = [];
    cacheAt = 0;
    inflight = null;
    firstDone = false;
  }
  if (seed !== undefined) {
    cache = shapeRows(seed);
    appCache = shapeAppRows(seed);
    portalCache = shapePortalRows(seed);
    cacheAt = Date.now();
    firstDone = true;
    landedSeq = ++attemptSeq;   // newer than any load still out
  }
}

module.exports = {
  list, appHosts, portalHosts, isPortal, primary, primaryFor, brandOf, brandOfHost, primaryOfGroup, rows, redirectsToPrimary, normalize,
  invalidate, prime, ready, isReady, _test,
  TTL_MS, RETRY_MS, LOAD_TIMEOUT_MS, SELECT_SQL,
};
