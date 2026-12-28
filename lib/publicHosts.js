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
 * WHOSE HOSTS (tenancy T3). A tenant's: the copy below exists once per tenant
 * and is loaded from that tenant's database (lib/tenantDb.js); this file opens
 * no pool. forTenant(t) gives every reader for a NAMED tenant; the readers
 * exported by name answer for the ambient tenant (lib/tenant.js), and with no
 * ambient for the registry's only tenant while there is exactly one, else
 * they throw NO_TENANT (tenant.currentOrOnly — not a default tenant).
 * lib/frontDoor.js reads forTenant(tenant.implicit()): it judges a host
 * before a request has a tenant.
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
 * Nothing writes the table from the app: the rows were seeded by
 * scripts/hostsS3aMigrate.js and are written by scripts/frontDoor.js (its
 * host and hostname stages). brand_id
 * groups the public hosts: the firm's (NULL) and each brand's, one primary
 * per group (hosts-routes S3c).
 *
 * role 'app' rows name hosts of the STAFF app (hosts-routes S4a). They are
 * read by lib/frontDoor.js — kindOfHost / kindOfHostFor, which tell a known
 * host from an unknown one, and the entry — and are kept strictly apart: an app row is never in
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

const tenant = require('./tenant');
const tenantDb = require('./tenantDb');

// ── per-tenant state ──────────────────────────────────────────────────────
// One copy of the table PER TENANT, keyed by tenant id, loaded for an
// EXPLICIT tenant: refresh(t) asks lib/tenantDb for t's handle and writes t's
// entry. Nothing in refresh(), its promise callbacks or its timer reads the
// ambient — a single-flight load runs in the context of whichever caller
// started it (tests/tenantSpine.sweep).
const states = new Map();   // tenant id → state (below)
let loadTimeoutMs = LOAD_TIMEOUT_MS;
let viaTenantDb = false;    // test seam: let a jest run ask lib/tenantDb (see refresh)

function stateOf(t) {
  let st = states.get(t.id);
  if (!st) {
    st = {
      db: null,            // a handle a test injected; production asks lib/tenantDb
      cache: [],           // [{ id, hostname, is_primary, redirect_to_primary, brand_id }], the firm's primary first
      appCache: [],        // hostnames of the active role 'app' rows, id order
      portalCache: [],     // [{ hostname, brand_id }] of the active role 'portal' rows, id order
      cacheAt: 0,          // epoch ms of the last successful (or fail-open) load
      inflight: null,      // in-progress refresh promise (never rejects), or null
      firstDone: false,    // the first load attempt has finished, success or failure
      attemptSeq: 0,       // one per load attempt
      landedSeq: 0,        // the attempt whose rows are in `cache`
      epoch: 0,            // bumped by a test reset, so a load from before it writes nothing
    };
    states.set(t.id, st);
  }
  return st;
}

function mustBeTenant(t) {
  if (!tenant.isTenant(t)) throw new TypeError('[publicHosts] not a tenant from the registry');
  return t;
}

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
function leader(st, brand) {
  return st.cache.find((r) => r.brand_id === brand) || null;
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

/** Throttled fire-and-forget refresh of ONE tenant's rows. Safe on every read. Never throws. */
function refresh(t) {
  const st = stateOf(t);
  if (st.inflight || Date.now() - st.cacheAt < TTL_MS) return;
  // Under jest, never open the real DB pool (lib/firmConfig.js has the same
  // guard, for the same reason). Tests inject a fake via _test({ db }) or
  // seed rows via _test({ rows }); one that has MOCKED the pool modules and
  // wants the production lookup says _test({ viaTenantDb: true }).
  if (!st.db && !viaTenantDb && process.env.JEST_WORKER_ID !== undefined) return;
  let db;
  try {
    db = st.db || tenantDb.getDb(t);
  } catch (err) {
    console.error('[publicHosts] db module unavailable:', err.message);
    st.cacheAt = Date.now() - (TTL_MS - RETRY_MS);
    st.firstDone = true;
    return;
  }
  let query;
  try {
    query = Promise.resolve(db.query(SELECT_SQL));
  } catch (err) {
    query = Promise.reject(err);
  }
  const mine = st.epoch;
  const seq = ++st.attemptSeq;
  let over = false;          // this attempt has ended (answered, failed, or timed out)
  // The attempt is over when the query settles OR the time limit passes,
  // whichever is first. It only ever clears ITS OWN inflight: an answer that
  // arrives after the limit must not clear a newer attempt's.
  const end = () => {
    over = true;
    if (mine !== st.epoch) return;
    if (st.inflight === attempt) st.inflight = null;
    st.firstDone = true;
  };
  const attempt = new Promise((resolve) => {
    // A query that never answers would otherwise hold `inflight` for good:
    // no refresh could start again and the first load would never be "done".
    const timer = setTimeout(() => {
      if (over) return;
      if (mine === st.epoch) {
        console.error(`[publicHosts] refresh did not answer in ${loadTimeoutMs} ms — keeping the last rows, retrying in ${RETRY_MS / 1000} s`);
        st.cacheAt = Date.now() - (TTL_MS - RETRY_MS);
      }
      end();
      resolve();
    }, loadTimeoutMs);
    if (timer.unref) timer.unref();
    query
      .then(([rows]) => {
        clearTimeout(timer);
        if (mine !== st.epoch) return;
        // A late answer (after the limit) is still the table's truth: it is
        // installed unless a NEWER attempt has already landed its rows.
        if (seq < st.landedSeq) return;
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
        st.cache = next;
        st.appCache = shapeAppRows(rows);
        st.portalCache = shapePortalRows(rows);
        st.cacheAt = Date.now();
        st.landedSeq = seq;
      })
      .catch((err) => {
        clearTimeout(timer);
        if (mine !== st.epoch) return;
        if (over) return;      // it already counted as a failure when the limit passed
        // FAIL OPEN: keep the last good rows, retry in 5 s rather than 60.
        console.error('[publicHosts] refresh failed:', err && err.message);
        st.cacheAt = Date.now() - (TTL_MS - RETRY_MS);
      })
      .then(() => { end(); resolve(); });
  });
  st.inflight = attempt;
}

// ── the readers, for ONE tenant ───────────────────────────────────────────
// forTenant(t) is the one code path: every reader of this module, bound to an
// explicit tenant. The module-level readers further down are thin wrappers
// that pick the tenant (the ambient, or the only one — tenant.currentOrOnly)
// and call these. lib/frontDoor.js uses forTenant(tenant.implicit()) by name:
// it judges a host BEFORE a request has a tenant.
function readersFor(t) {
  const st = stateOf(t);
  const fresh = () => { refresh(t); return st; };
  const api = {
    /** The active public hostnames, primary first. [] before the first good load. */
    list() {
      return fresh().cache.map((r) => r.hostname);
    },
    /**
     * The active hosts of the STAFF app (role 'app'), normalized. Never a public
     * host. [] before the first good load.
     */
    appHosts() {
      return fresh().appCache.slice();
    },
    /**
     * The active hosts of the CLIENT PORTAL (role 'portal'), normalized, a copy.
     * Never a public or an app host. [] before the first good load.
     */
    portalHosts() {
      return fresh().portalCache.map((r) => r.hostname);
    },
    /** True when `host` is an active portal host. */
    isPortal(host) {
      fresh();
      const h = normalize(host);
      return !!h && st.portalCache.some((r) => r.hostname === h);
    },
    /**
     * The brand an active PUBLIC or PORTAL host belongs to (its id), or null:
     * the firm's own host, or a host that is neither.
     */
    brandOfHost(host) {
      fresh();
      const h = normalize(host);
      if (!h) return null;
      const row = st.cache.find((r) => r.hostname === h) || st.portalCache.find((r) => r.hostname === h);
      return row ? row.brand_id : null;
    },
    /** The host the FIRM's links are minted on, or null when it has no public host. */
    primary() {
      fresh();
      const row = leader(st, null);
      return row ? row.hostname : null;
    },
    /**
     * The host a BRAND's links are minted on, or null when that brand has no
     * active public host. Keyed on the host row's own status only — never on
     * whether the brand is still active: a retired brand's host keeps resolving
     * (links already sent point at it). null / undefined / not an id → null.
     */
    primaryFor(brandId) {
      fresh();
      const brand = brandKey(brandId);
      if (brand === null) return null;
      const row = leader(st, brand);
      return row ? row.hostname : null;
    },
    /** The brand an active public host belongs to (its id), or null: the firm's, or not a public host. */
    brandOf(host) {
      fresh();
      const h = normalize(host);
      const row = h && st.cache.find((r) => r.hostname === h);
      return row ? row.brand_id : null;
    },
    /**
     * The primary host of `host`'s own group (the firm's hosts, or its brand's),
     * or null when `host` is not an active public host.
     */
    primaryOfGroup(host) {
      fresh();
      const h = normalize(host);
      const row = h && st.cache.find((r) => r.hostname === h);
      if (!row) return null;
      return leader(st, row.brand_id).hostname;
    },
    /** Copies of the cached rows, primary first. */
    rows() {
      return fresh().cache.map((r) => ({ ...r }));
    },
    /**
     * True when `host` is an active public host, is not the primary of its own
     * group, and is flagged to send GET / HEAD to that primary.
     */
    redirectsToPrimary(host) {
      fresh();
      const h = normalize(host);
      const row = h && st.cache.find((r) => r.hostname === h);
      if (!row || !row.redirect_to_primary) return false;
      return leader(st, row.brand_id).hostname !== h;
    },
    /** Zero the TTL so the next read starts a refresh. */
    invalidate() {
      st.cacheAt = 0;
    },
    /** Awaited load — for a boot path or a test. Never throws. */
    async prime() {
      st.cacheAt = 0;
      refresh(t);
      if (st.inflight) await st.inflight;
    },
    /** True once the first load attempt has finished (or none can be made). */
    isReady() {
      if (st.firstDone) return true;
      refresh(t);
      return st.firstDone || !st.inflight;
    },
    /**
     * Resolves when the FIRST load attempt has finished, success or failure.
     * Never rejects. Resolved at once when nothing can be waited for (the load
     * already finished, or no db can be reached to start one).
     */
    ready() {
      if (api.isReady()) return Promise.resolve();
      return st.inflight;   // resolves when that attempt is over; never rejects
    },
  };
  return Object.freeze(api);
}

const readers = new Map();   // tenant id → its frozen reader object

/** Every reader of this module, for the tenant `t` — named, never the ambient. */
function forTenant(t) {
  mustBeTenant(t);
  let r = readers.get(t.id);
  if (!r) { r = readersFor(t); readers.set(t.id, r); }
  return r;
}

// The ambient forms: the caller's tenant (lib/tenant currentOrOnly), then the
// same reader. invalidate / prime / ready / isReady also take an explicit
// tenant as their LAST argument.
const READER_NAMES = ['list', 'appHosts', 'portalHosts', 'isPortal', 'primary', 'primaryFor', 'brandOf', 'brandOfHost', 'primaryOfGroup', 'rows', 'redirectsToPrimary'];
const ambient = {};
for (const name of READER_NAMES) {
  ambient[name] = (...args) => forTenant(tenant.currentOrOnly('hosts:' + name))[name](...args);
}
for (const name of ['invalidate', 'prime', 'ready', 'isReady']) {
  ambient[name] = (t) => forTenant(t === undefined ? tenant.currentOrOnly('hosts:' + name) : t)[name]();
}

/**
 * Test seam. Not for production use.
 *   db         — the pool refresh() queries, for `tenant`
 *   resetCache — back to the cold state (no rows, first load not attempted):
 *                `tenant`'s, or with no `tenant` EVERY tenant's (each keeps
 *                the handle it was given)
 *   loadTimeoutMs — the load's time limit (null = the default); one for all
 *   rows       — seed `tenant`'s cache as a finished, fresh load. Row objects
 *                ({ hostname, is_primary, redirect_to_primary, id }); one
 *                with role 'app' seeds appHosts() instead, one with role
 *                'portal' portalHosts().
 *   tenant     — whose; default the implicit tenant
 *   viaTenantDb — true: with no injected handle, ask lib/tenantDb as
 *                production does (only in a suite that mocks the pool modules)
 */
function _test({ db, resetCache, rows: seed, loadTimeoutMs: limit, tenant: t, viaTenantDb: via } = {}) {
  const who = t === undefined ? tenant.implicit() : mustBeTenant(t);
  if (via !== undefined) viaTenantDb = !!via;
  if (db !== undefined) stateOf(who).db = db;
  if (limit !== undefined) loadTimeoutMs = limit === null ? LOAD_TIMEOUT_MS : limit;
  if (resetCache) {
    for (const st of (t === undefined ? [...states.values()] : [stateOf(who)])) {
      st.epoch += 1;
      st.cache = [];
      st.appCache = [];
      st.portalCache = [];
      st.cacheAt = 0;
      st.inflight = null;
      st.firstDone = false;
    }
  }
  if (seed !== undefined) {
    const st = stateOf(who);
    st.cache = shapeRows(seed);
    st.appCache = shapeAppRows(seed);
    st.portalCache = shapePortalRows(seed);
    st.cacheAt = Date.now();
    st.firstDone = true;
    st.landedSeq = ++st.attemptSeq;   // newer than any load still out
  }
}

module.exports = {
  ...ambient, normalize, forTenant, _test,
  TTL_MS, RETRY_MS, LOAD_TIMEOUT_MS, SELECT_SQL,
};
