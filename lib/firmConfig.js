// lib/firmConfig.js
//
/**
 * Firm Config — cached sync reader over app_settings, with env fallback.
 * lib/firmConfig.js
 *
 * WHY THIS EXISTS
 *   Firm-level values (IT email, firm phone, app URL, ...) are moving out of
 *   Cloud Run env vars into app_settings so staff can edit them. But ~25 files
 *   read these values synchronously via process.env — some at module load.
 *   This module gives them a drop-in sync replacement:
 *
 *     const { cfg } = require('../lib/firmConfig');
 *     const itEmail = cfg('email_it');
 *
 *   instead of process.env.IT_EMAIL.
 *
 * RESOLUTION ORDER (per key)
 *   1. app_settings row value (cached, TTL 60s)   — the desired end state
 *   2. process.env[REGISTRY[key].env]             — migration safety net (the implicit tenant ONLY)
 *   3. process.env[REGISTRY[key].legacyEnv]       — e.g. EMAIL_DOMAIN singular (the implicit tenant ONLY)
 *   4. null
 *
 *   An EMPTY-STRING DB value falls through to env. Rationale: during the
 *   migration window a blank row must never silently disable a feature that
 *   env still configures. To truly blank a value, delete the env var too.
 *
 * WHOSE VALUES (tenancy T3)
 *   A tenant's. Every reader keeps its signature and answers for the AMBIENT
 *   tenant (lib/tenant.js); with no ambient, for the registry's only tenant
 *   while there is exactly one, else it throws NO_TENANT (tenant.currentOrOnly
 *   — not a default tenant; read its comment). The cache below exists once per
 *   tenant and is loaded from that tenant's database (lib/tenantDb.js); this
 *   file opens no pool. The front door's keys and the operator's two
 *   process switches are the exception: platform config, read by name
 *   through platformCfg() (see PLATFORM_KEYS).
 *
 * CACHE MODEL (same shape as lib/appBuild.js minBuild cache), per tenant
 *   - One query loads ALL registry keys at once.
 *   - cfg() is fully synchronous: it serves the current cache (or env) and,
 *     if the cache is stale, kicks off a throttled fire-and-forget refresh.
 *     First call after boot therefore serves env values for ~1 query round
 *     trip, then DB values — indistinguishable in practice because env and
 *     DB agree during the migration window.
 *   - FAIL OPEN: a failed refresh keeps the last known values (or env) and
 *     retries in 5s instead of 60s. A DB blip must never change behavior.
 *   - invalidate() zeroes the TTL — called by PUT /api/app-settings so edits
 *     apply immediately on the instance that served the request. Other Cloud
 *     Run instances converge within TTL_MS.
 *
 * LOADED BEFORE A TENANT'S CODE RUNS (tenancy T8d-3)
 *   The implicit tenant is served from env until its first read lands (above)
 *   and nothing waits for it. Any OTHER tenant has no env to fall back on:
 *   until its rows have been read, cfg() answers null for every key and
 *   lib/firmTime.js throws FIRM_TZ_NOT_LOADED. So whatever ENTERS such a
 *   tenant awaits its settings first and does not run the tenant's code
 *   without them:
 *     - the request entry (lib/frontDoor.js tenantEntry): ensureLoaded(t)
 *       under its own per-request bound, else 503;
 *     - the tick fan-out (lib/tickFanOut.js runAll), the boot steps, a
 *       tenant the registry adds later and the maintenance spool warmup
 *       (startup/init.js): loadedWithin(t), which resolves, or throws the
 *       coded TENANT_SETTINGS_NOT_LOADED inside LOAD_WAIT_MS — that tenant is
 *       skipped and reported by code, the others go on.
 *   A read that FAILED is not tried again by ensureLoaded() for
 *   FAIL_BACKOFF_MS: inside that window it throws at once, with no query and
 *   no new log line (the failure was logged when it happened — for such a
 *   tenant as its id and the error's CODE, never its text). A read that never
 *   answers is abandoned after INFLIGHT_MAX_MS and counted as failed. A tenant that
 *   was never tried loads at once; a read in flight is shared. The window is
 *   for the tenants that are waited for — the implicit tenant's
 *   ensureLoaded() tries on every call, as it always did.
 *
 * ADDING A KEY
 *   Add it to REGISTRY below (and to app_settings if it should be editable).
 *   cfg() THROWS on unknown keys — a typo'd key is a bug, not a null.
 *
 * THE FIRM'S TIME ZONE
 *   Its row is here ('firm_timezone', env FIRM_TIMEZONE) but it is READ through
 *   lib/firmTime.js firmTz(), never cfg(): that reader validates the zone,
 *   takes env only for the implicit tenant, and throws for another tenant
 *   that has no valid row instead of answering a default. rowState() below
 *   is its one door into this cache. Changing the value is still a migration
 *   event for the DATA: stored firm-local times are read under the new zone.
 */

const TTL_MS = 60 * 1000;
// After a tenant's settings read FAILED, how long ensureLoaded() answers "not
// loaded" at once instead of starting another read. 5 s is refresh()'s own
// retry interval after a failure (below), so the two retry clocks agree; it
// is longer than the request entry's whole wait (3 s) and its Retry-After
// (2 s), so a client that retries as told cannot start a read per attempt;
// and it bounds the worst case at one read per tenant per instance every 5 s
// while the database is away, and at 5 s of extra refusals once it is back.
const FAIL_BACKOFF_MS = 5000;
// How long a JOB entry point (tick fan-out, boot step, spool warmup) waits in
// loadedWithin() for a tenant's first read. Nobody is waiting on these, so it
// is longer than the request entry's 3 s: room for a cold pool's first
// connection (mysql2 gives up connecting at 10 s by default, and then the
// failure is named by its code rather than as a timeout). Small next to the
// tick's per-tenant wait; a tick passes its own, smaller, budget when it has one.
const LOAD_WAIT_MS = 10 * 1000;
// How old a read IN FLIGHT may get, for a tenant other than the implicit one,
// before it is ABANDONED: a query that never settles (a pool with no free
// connection, a socket nobody closes) would otherwise hold `inflight` for the
// life of the instance — no new read, every wait a timeout, every request of
// that tenant a 503. 30 s is three times mysql2's connect timeout and three
// times LOAD_WAIT_MS, so a read that is merely slow is never cut while
// somebody could still be waiting for it; and it is half the tick's cadence,
// so the tick after the one that met the hang starts a fresh read. An
// abandoned read counts as a read that FAILED at the moment it passed the
// limit (the back-off window runs from then). Its late answer: rows are
// accepted unless a newer read has landed since; a late error is logged and
// changes nothing.
const INFLIGHT_MAX_MS = 30 * 1000;

// setting key → env fallback(s). Keep in sync with the migration SQL.
const REGISTRY = {
  'email_it':          { env: 'IT_EMAIL' },
  'email_automations': { env: 'AUTO_EMAIL' },
  'firm_email':        { env: 'FIRM_EMAIL' },
  'email_domains':     { env: 'EMAIL_DOMAINS', legacyEnv: 'EMAIL_DOMAIN' },
  'fe-firm_logo_url':  { env: 'FIRM_LOGO' },
  'fe-firm_phone':     { env: 'FIRM_PHONE' },
  'fe-firm_site_url':  { env: 'FIRM_URL' },
  // Firm identity for rendered legal documents (e-sign templates). No env
  // fallback: these have never lived in env, so an empty descriptor is
  // correct — cfg() returns null and the caller applies its own default.
  'firm_name':          {},
  'firm_address':       {},   // json_array of address lines — read via cfgJson
  'firm_attorney_name': {},
  // Marketing-email compliance footer (YisraMail P3, lib/complianceFooter.js).
  // No env fallback; blank → the builder's code default (the statutory §528
  // sentence / "Advertisement"). Descriptors are required: cfg() throws on an
  // unknown key.
  'marketing_debt_relief_statement': {},
  'marketing_ad_label': {},
  'marketing_ad_label_off': {},   // '1' = no ad line at all (T8d-5); anything else, or no row, = the label is sent
  // YisraMail C2: the marketing Reply-To (blank → firm_email; campaignService).
  'marketing_reply_to': {},
  // Where clients are told to email documents (lib/docsEmail.js): blank →
  // firm_email. No env fallback.
  'firm_docs_email': {},
  // The firm's closed and quiet days (lib/closedDays.js). Read after
  // ensureLoaded(): blank or absent is an error there, never "open".
  'firm_closed_days': {},
  // The last list that could be read; services/closedHours.js writes it.
  'firm_closed_days_last_good': {},
  // Beside the list (services/closedDaysService.js): the holiday calendars
  // turned on, the firm's hours, minutes around sunset, and the dates and
  // sunset times that service stores.
  'firm_calendars':     {},
  'firm_hours':         {},
  'firm_night':         {},
  'shabbos_lead_min':   {},
  'shabbos_end_min':    {},
  'firm_calendar_data': {},
  // The firm's IANA time zone. Read with lib/firmTime.js firmTz() — not
  // cfg(): see THE FIRM'S TIME ZONE in the header.
  'firm_timezone':     { env: 'FIRM_TIMEZONE' },
  'app_url':           { env: 'APP_URL' },
  // NOT here, and never to be added back: gcs_bucket and comms_archive_bucket.
  // A tenant's uploads bucket and comms-archive bucket are named by the
  // platform registry (lib/tenantDb.js uploadsBucketFor / archiveBucketFor),
  // because a tenant writes its own app_settings and one service account
  // serves every tenant. cfg() of either throws (unknown key): a forgotten
  // reader fails, it does not read a tenant's row.
  // Origin separation (2026-08-16, ref/archive/ORIGIN_SEPARATION_ROLLOUT.md).
  // The PUBLIC hosts themselves are rows of the `hosts` table, read through
  // lib/publicHosts.js — not a setting. No public host = feature off.
  //   landing_redirect — '1' redirects GET /p/*, /f/*, and ext-mode render
  //                      from every non-public host to the primary public
  //                      host. Kept separate from the host list so the public
  //                      origin can be mapped/tested BEFORE live links move.
  // Registered edit: 'console' (lib/settingsRegistry.js — shown read-only in
  // Config → System): it is part of a security boundary, so changing it is
  // an SU act in the db console, not a settings-tab edit.
  'landing_redirect':  { env: 'LANDING_REDIRECT' },
  // Internal app-to-self credential slots (is_secret rows — never served by
  // the settings API; managed by the API Keys admin rotate endpoint). Dual
  // slot: verifier accepts either, so rotation never races the cache TTL.
  'internal_api_key':      { env: 'INTERNAL_API_KEY' },
  'internal_api_key_prev': {},
  // The front door (lib/frontDoor.js, hosts-routes S4a). PLATFORM-level, SU
  // console only — they are settings rows only because, with one tenant,
  // that is the one store that changes without a deploy.
  //   front_door_mode   — 'off' | 'accept' | 'enforce'; unset, blank or any
  //                       other value = 'off' (nothing new is trusted or refused).
  //                       No `env` here on purpose: the env var FRONT_DOOR_MODE
  //                       is read by lib/frontDoor.js itself and WINS over this
  //                       row (the registry's env is a fallback UNDER the row —
  //                       the wrong order for this key).
  //   front_door_secret / _prev — the shared secret the proxy in front sends
  //                       in x-yc-front-door (is_secret rows — never served by
  //                       the settings API). Dual slot, like the pair above:
  //                       either is accepted, so a rotation never races the
  //                       cache TTL or the proxy's own deploy.
  'front_door_mode':        {},
  'front_door_secret':      { env: 'FRONT_DOOR_SECRET' },
  'front_door_secret_prev': {},
  // Cloud Tasks accelerator kill switch (P1, 2026-08 — lib/taskQueue.js).
  // '1' = near-immediate scheduled_jobs also get a push dispatch via Google
  // Cloud Tasks; anything else = off (jobs ride the 60s cron, pre-slice
  // behavior). NOTE the empty-string-falls-through-to-env rule above: to
  // disable from the settings tab, write '0', not blank.
  'cloud_tasks_enabled':   { env: 'CLOUD_TASKS_ENABLED' },
  // custom_code execution boundary (lib/customCodeRunner.js). '0' = the legacy
  // in-process vm path, which is the one an escape walks out of; anything else
  // — including no row and no env var — = a workflow code step runs in a
  // forked, scrubbed child (fail closed since 2026-10-26). A descriptor
  // is REQUIRED here as well as in settingsRegistry: cfg() throws on an
  // unknown key, so registering it in only one place would make every code
  // step throw. Same empty-string-falls-through-to-env rule as the sibling
  // above: to force the legacy path, set '0', not blank.
  'custom_code_child_process': { env: 'CUSTOM_CODE_CHILD_PROCESS' },
  // Ack-first webhook receiver (routes/api.hooks.js, lib/hookDrain.js). Only
  // an explicit '0' selects the previous request-bound pipeline; a descriptor
  // is required here too — cfg() throws on an unknown key.
  'hook_async_ack':          { env: 'HOOK_ASYNC_ACK' },
  'casey_v2_model': { env: 'CASEY_V2_MODEL' },
  'casey_v2_models': { env: 'CASEY_V2_MODELS' },
  'casey_v2_model_notes': { env: 'CASEY_V2_MODEL_NOTES' },
  'casey_v2_effort': { env: 'CASEY_V2_EFFORT' },
  'casey_web_lookup': { env: 'CASEY_WEB_LOOKUP' },
  'casey_web_lookup_model': { env: 'CASEY_WEB_LOOKUP_MODEL' },
  'casey_web_lookup_blocked_domains': { env: 'CASEY_WEB_LOOKUP_BLOCKED_DOMAINS' },
  'casey_web_lookup_blocked_patterns': { env: 'CASEY_WEB_LOOKUP_BLOCKED_PATTERNS' },
};

const tenant = require('./tenant');
const tenantDb = require('./tenantDb');

// ── per-tenant state ──────────────────────────────────────────────────────
// One cache PER TENANT, keyed by tenant id, and loaded for an EXPLICIT tenant:
// refresh(t) asks lib/tenantDb for t's handle and writes t's entry. Nothing in
// refresh(), its .then or its .finally reads the ambient — a single-flight
// load runs in the context of whichever caller started it, and must not
// decide whose values it is loading from that (tests/tenantSpine.sweep).
const states = new Map();          // tenant id → { cache, cacheAt, inflight, db }
let viaTenantDb = false;           // test seam: let a jest run ask lib/tenantDb (see refresh)

function stateOf(t) {
  let st = states.get(t.id);
  if (!st) {
    st = {
      cache: {},        // key → value as loaded from DB
      cacheAt: 0,       // epoch ms of last successful (or fail-open) load
      loaded: false,    // has a load ever SUCCEEDED (cacheAt moves on a failure too)
      failed: null,     // the last load FAILED: { at, code, transient } — no text; null after a success
      inflight: null,   // in-progress refresh promise, or null
      inflightAt: 0,    // epoch ms the read in flight started
      seq: 0,           // reads started; `landed` is the seq of the last one whose rows were taken
      landed: 0,
      db: null,         // a handle a test injected; production asks lib/tenantDb
    };
    states.set(t.id, st);
  }
  return st;
}

/**
 * Throttled fire-and-forget refresh of ONE tenant's values. Safe to call on
 * every cfg() read. Never throws.
 */
function refresh(t) {
  const st = stateOf(t);
  abandonStale(t);
  if (st.inflight || Date.now() - st.cacheAt < TTL_MS) return;
  // Under jest, never open the real DB pool — unit tests that transitively
  // hit cfg() must not open connections (they'd reject after the suite ends:
  // "Cannot log after tests are done"). Tests that want DB-backed behavior
  // inject a fake via _test({ db }); one that has MOCKED the pool modules and
  // wants the production lookup says _test({ viaTenantDb: true }).
  if (!st.db && !viaTenantDb && process.env.JEST_WORKER_ID !== undefined) return;
  // The lookup itself can throw (module load failure; a tenant with no
  // database). That must fail open like a query failure — never propagate
  // synchronously out of cfg().
  let db;
  try {
    db = st.db || tenantDb.getDb(t);
  } catch (err) {
    logFailure(t, 'db module unavailable', err);
    st.cacheAt = Date.now() - (TTL_MS - 5000);
    st.failed = failureOf(err);
    return;
  }
  const keys = Object.keys(REGISTRY);
  const seq = st.seq += 1;
  st.inflightAt = Date.now();
  const mine = db
    .query('SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)', [keys])
    .then(([rows]) => {
      if (seq < st.landed) return;                  // an abandoned read answering after a newer one landed: its rows are older
      const next = {};
      for (const r of rows) next[r.key] = r.value;
      st.cache = next;
      st.cacheAt = Date.now();
      st.loaded = true;
      st.failed = null;
      st.landed = seq;
    })
    .catch((err) => {
      // FAIL OPEN: keep last known values, retry in 5s rather than 60s.
      logFailure(t, 'refresh failed', err);
      if (st.inflight !== mine) return;             // an abandoned read failing late: already counted (abandonStale)
      st.cacheAt = Date.now() - (TTL_MS - 5000);
      st.failed = failureOf(err);
    })
    .finally(() => {
      if (st.inflight === mine) st.inflight = null;  // never a newer read's slot
    });
  st.inflight = mine;
}

/**
 * The log line of a failed load. The implicit tenant's is what it always was
 * (the error's message). Any other tenant's names the tenant and the error's
 * CODE only: this log is the platform's, and a database error's text names
 * the tenant's account and can quote its data.
 */
function logFailure(t, what, err) {
  if (t === tenant.implicit()) console.error(`[firmConfig] ${what}:`, err.message);
  else console.error(`[firmConfig] ${what} for tenant ${t.id}:`, String((err && (err.code || err.errno)) || 'error').slice(0, 60));
}

/**
 * A read in flight for longer than INFLIGHT_MAX_MS, for a tenant other than
 * the implicit one, is given up (see the constant): the slot is freed so a
 * new read can start, and it is stamped as a read that failed when it passed
 * the limit. The implicit tenant's reads are never abandoned.
 */
function abandonStale(t) {
  if (t === tenant.implicit()) return;
  const st = stateOf(t);
  if (!st.inflight) return;
  const age = Date.now() - st.inflightAt;
  if (age < INFLIGHT_MAX_MS) return;                 // (a clock set back: not abandoned yet, never early)
  console.error(`[firmConfig] refresh abandoned for tenant ${t.id}: no answer in ${INFLIGHT_MAX_MS} ms`);
  st.inflight = null;
  st.cacheAt = Date.now() - (TTL_MS - 5000);
  st.failed = { at: st.inflightAt + INFLIGHT_MAX_MS, code: 'SETTINGS_READ_ABANDONED', transient: true };
}

/** What is kept of a failed load: when, the error's CODE, whether it was a dead socket. Never its text. Never throws. */
function failureOf(err) {
  let transient = false;
  try { transient = require('./dbTransientRetry').isTransient(err); } catch (_) { /* a stamp must never break a read */ }   // lazy require: only a failure needs it
  return { at: Date.now(), code: String((err && (err.code || err.errno)) || 'error').slice(0, 60), transient };
}

/** Is `who` inside the window after a failed load in which ensureLoaded() starts no read? Never the implicit tenant. */
function backingOff(who) {
  if (who === tenant.implicit()) return false;
  const { failed } = stateOf(who);
  if (!failed) return false;
  const since = Date.now() - failed.at;
  return since >= 0 && since < FAIL_BACKOFF_MS;     // a clock set back must not hold the window open
}

// PLATFORM keys: read by lib/frontDoor.js BEFORE a request has a tenant (the
// host that selects the tenant is only believed once the mode and the secret
// are known), so they cannot be a tenant's. They are read for the implicit
// tenant BY NAME, through platformCfg() — never through the ambient. Their
// rows stay in app_settings until the platform has a database of its own (T8).
//   - the three front_door_* keys are platform-ONLY: cfg() refuses them, so
//     no second reader can appear on the ordinary path;
//   - app_url is ALSO a tenant value (links, lib/taskQueue.js): cfg('app_url')
//     stays legal everywhere; platformCfg('app_url') is for the gate's own
//     question "is this host the app's?", asked before a tenant exists;
//   - custom_code_child_process and hook_async_ack are the OPERATOR's
//     switches over the one process every tenant shares, platform-ONLY too.
//     The first chooses where a standard code step runs: '0' is the legacy
//     in-process path, where a vm escape reaches process.env (the wired
//     tenant's database login, the key that opens every tenant's stored
//     credentials). Read through the ambient, a tenant's own row chose that
//     for its own steps, and a tenant superuser can write any row of its own
//     app_settings (the SU console), so no editor rule could close it: the
//     READER must not honour a tenant's row. And the operator's own '0'
//     reaches the WIRED tenant's steps only (callerIsWired(), ruled
//     2026-12-30): any other tenant's standard step runs in the child
//     whatever the switch says. The second is the receiver's
//     rollback lever. Both fail to the safe side unread: no value is not '0',
//     so the child runs and the receiver acks first.
// The operator's settings are the implicit (environment-wired) tenant's rows
// today; platformCfg() is the ONE place that says so. Moving them to the
// platform tenant is that one line.
const PLATFORM_ONLY_KEYS = Object.freeze(['front_door_mode', 'front_door_secret', 'front_door_secret_prev', 'custom_code_child_process', 'hook_async_ack']);
const PLATFORM_KEYS = Object.freeze([...PLATFORM_ONLY_KEYS, 'app_url']);

/** One tenant's value for a REGISTRY key: its row, else env, else legacy env, else null. */
function valueFor(t, key) {
  const reg = REGISTRY[key];
  refresh(t);
  const dbVal = stateOf(t).cache[key];
  if (dbVal != null && dbVal !== '') return dbVal;
  // The env fallback is the IMPLICIT tenant's migration net only (T4): the
  // process's environment is the first firm's, never another tenant's value.
  if (t !== tenant.implicit()) return null;
  const envVal = reg.env ? process.env[reg.env] : undefined;
  if (envVal != null && envVal !== '') return envVal;
  if (reg.legacyEnv) {
    const legacy = process.env[reg.legacyEnv];
    if (legacy != null && legacy !== '') return legacy;
  }
  return null;
}

/**
 * Synchronous config read. See resolution order in the header comment.
 * @param {string} key - a REGISTRY key (throws on unknown key)
 * @returns {string|null}
 */
function cfg(key) {
  if (!REGISTRY[key]) throw new Error(`[firmConfig] unknown key "${key}" — add it to REGISTRY`);
  if (PLATFORM_ONLY_KEYS.includes(key)) {
    throw new Error(`[firmConfig] "${key}" is platform config — read it with platformCfg(): it is the operator's, never the calling tenant's`);
  }
  return valueFor(tenant.currentOrOnly('cfg:' + key), key);
}

/**
 * One NAMED tenant's value for a key — the ambient is not consulted. For code
 * that already holds the tenant it works for and must not depend on which
 * ambient it happens to run in (lib/taskQueue.js: a task's URL and key are
 * the tenant's whose row it rings for). Same resolution as cfg(): the env
 * fallback answers the IMPLICIT tenant only, so another tenant with no row
 * for the key gets null — never the deployment's env value (INTERNAL_API_KEY,
 * APP_URL). Refuses the platform-only keys exactly as cfg() does.
 * @param {object} t   a registry tenant (throws TypeError otherwise)
 * @param {string} key
 * @returns {string|null}
 */
function cfgFor(t, key) {
  if (!tenant.isTenant(t)) throw new TypeError('[firmConfig] cfgFor: not a tenant from the registry');
  if (!REGISTRY[key]) throw new Error(`[firmConfig] unknown key "${key}" — add it to REGISTRY`);
  if (PLATFORM_ONLY_KEYS.includes(key)) {
    throw new Error(`[firmConfig] "${key}" is platform config — read it with platformCfg(): it is the operator's, never the calling tenant's`);
  }
  return valueFor(t, key);
}

/**
 * For lib/firmTime.js, and for lib/operatorNotice.js, which asks only `loaded`
 * (may the platform tenant's settings be answered from yet): one key's ROW as
 * this cache holds it, with what
 * cfg() hides — no env fallback, and whether the tenant's values have ever
 * been read. `t` names the tenant; omitted, the caller's (the ambient, or the
 * only tenant — tenant.currentOrOnly, so NO_TENANT with two tenants and no
 * ambient). Starts the throttled refresh like every read.
 * @returns {{ value: string|null, loaded: boolean, implicit: boolean, tenantId: number }}
 */
function rowState(key, t) {
  if (!REGISTRY[key]) throw new Error(`[firmConfig] unknown key "${key}" — add it to REGISTRY`);
  if (PLATFORM_ONLY_KEYS.includes(key)) {
    throw new Error(`[firmConfig] "${key}" is platform config — read it with platformCfg(): it is the operator's, never the calling tenant's`);
  }
  const who = t === undefined ? tenant.currentOrOnly('cfg:' + key) : mustBeTenant(t);
  refresh(who);
  const st = stateOf(who);
  const value = st.cache[key];
  return { value: value == null ? null : value, loaded: st.loaded, implicit: who === tenant.implicit(), tenantId: who.id };
}

/**
 * A PLATFORM key's value (see PLATFORM_KEYS): the implicit tenant's, named
 * explicitly — the ambient is not consulted, so the answer is the same
 * inside any tenant's request and outside all of them. Throws on any key not
 * on the list.
 * @param {string} key
 * @returns {string|null}
 */
function platformCfg(key) {
  if (!PLATFORM_KEYS.includes(key)) throw new Error(`[firmConfig] "${key}" is not a platform key`);
  return valueFor(tenant.implicit(), key);
}

/**
 * Is the caller the implicit (environment-wired) tenant? The ambient, or the
 * registry's only tenant. With more than one tenant and no ambient the answer
 * is NO, never a throw: it guards the legacy in-process code path
 * (lib/job_executor.js), which exists for the wired tenant alone, and a step
 * nobody can name a tenant for must not get it.
 * @returns {boolean}
 */
function callerIsWired() {
  try {
    return tenant.currentOrOnly('cfg:callerIsWired') === tenant.implicit();
  } catch (_) {
    return false;
  }
}

/**
 * CSV read: cfg() split on commas, trimmed, empties dropped.
 * cfgList('email_domains') → ['@4lsg.com', '@metrodetroitbankruptcylaw.com']
 * @param {string} key
 * @returns {string[]}
 */
function cfgList(key) {
  const raw = cfg(key);
  if (!raw) return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * JSON read for `json` / `json_array` typed settings.
 * cfgJson('firm_address') → ['18481 W. 10 Mile Rd., #100', 'Southfield, MI 48075']
 *
 * NEVER THROWS. PUT /api/app-settings validates JSON by the key's type
 * (lib/settingsRegistry.js TYPE_VALIDATORS) before a value can be saved, so
 * malformed content should be unreachable through the UI — but a
 * direct DB edit or a type change could still produce it, and a firm-identity
 * read must not be able to 500 a document render. Bad JSON logs and returns
 * the fallback; the CALLER decides what an empty value means.
 *
 * @param {string} key
 * @param {*} [fallback=null]  returned for unset / unparseable
 * @returns {*} the parsed value, or `fallback`
 */
function cfgJson(key, fallback = null) {
  const raw = cfg(key);
  if (raw == null || String(raw).trim() === '') return fallback;
  try {
    return JSON.parse(raw);
  } catch (err) {
    console.error(`[firmConfig] ${key} is not valid JSON — ${err.message}`);
    return fallback;
  }
}

/**
 * Zero the TTL so the next cfg() triggers an immediate refresh.
 * Wired into PUT /api/app-settings (Slice B) — same-instance edits apply
 * immediately; other instances converge within TTL_MS.
 * One tenant's: the caller's (the ambient, or the only tenant), or `t`.
 */
function invalidate(t) {
  stateOf(t === undefined ? tenant.currentOrOnly('cfg.invalidate') : mustBeTenant(t)).cacheAt = 0;
}

/**
 * Awaited load — optional. Call from a boot path or a test when you need the
 * DB values to be live before the first cfg() read. Never throws for a
 * tenant; one tenant's: the caller's, or `t`.
 */
async function prime(t) {
  const who = t === undefined ? tenant.currentOrOnly('cfg.prime') : mustBeTenant(t);
  const st = stateOf(who);
  st.cacheAt = 0;
  refresh(who);
  if (st.inflight) await st.inflight;
}

/**
 * For the reader that must not mistake "not read yet" for "not set": resolves
 * true once the values have come from the database at least once, and THROWS if
 * they cannot. After that it is free — later reads are cfg()'s last known
 * values, as for every other key. Under jest with no handle injected there is
 * nothing to load and it resolves false.
 *
 * A read in flight is shared. For a tenant other than the implicit one, a
 * read that failed less than FAIL_BACKOFF_MS ago is not repeated: it throws
 * at once (header, LOADED BEFORE A TENANT'S CODE RUNS); and a read in flight
 * for longer than INFLIGHT_MAX_MS is abandoned and counted as failed, so a
 * query that never settles cannot hold the tenant out for good. NOTE this
 * function itself is not bounded — it waits as long as the read in flight
 * does (at most INFLIGHT_MAX_MS before a LATER caller frees the slot): a
 * caller that cannot wait races it (lib/frontDoor.js) or uses loadedWithin.
 */
async function ensureLoaded(t) {
  const who = t === undefined ? tenant.currentOrOnly('cfg.ensureLoaded') : mustBeTenant(t);
  if (stateOf(who).loaded) return true;
  abandonStale(who);
  if (stateOf(who).inflight) await stateOf(who).inflight;
  else if (!backingOff(who)) await prime(who);
  if (stateOf(who).loaded) return true;
  if (process.env.JEST_WORKER_ID !== undefined && !stateOf(who).db && !viaTenantDb) return false;
  throw new Error('[firmConfig] the settings could not be read from the database');
}

const WAITED = Symbol('waited');
const FAILED = Symbol('failed');

/**
 * ensureLoaded(t) for an ENTRY POINT that is about to run a tenant's code
 * outside a request — the tick fan-out, a boot step, the spool warmup. The
 * tenant is always NAMED. Resolves true once t's settings have been read;
 * otherwise THROWS, never later than `waitMs` from the call, an error that
 * carries no text of the failure:
 *   code       'TENANT_SETTINGS_NOT_LOADED'
 *   tenantId   t.id
 *   reason     'timeout' (the read is still in flight — it is left running
 *              and shared with the next caller) | 'failed' (it failed, now
 *              or inside the back-off window) | 'nothing_to_load' (jest only:
 *              no handle was injected)
 *   causeCode  the failed read's error code, when there was one
 *   transient  true for a timeout and for a dead-socket failure — what the
 *              alert convention calls a first-occurrence warning
 * The caller skips the tenant and reports the code. A waitMs that is not a
 * positive number is a TypeError (a wait with no bound).
 */
async function loadedWithin(t, waitMs = LOAD_WAIT_MS) {
  const who = mustBeTenant(t);
  if (!Number.isFinite(waitMs) || waitMs <= 0) throw new TypeError('[firmConfig] loadedWithin: waitMs must be a positive number');
  let timer = null;
  const bound = new Promise((resolve) => { timer = setTimeout(resolve, waitMs, WAITED); });
  let got;
  try {
    got = await Promise.race([ensureLoaded(who).then((v) => v, () => FAILED), bound]);
  } finally {
    clearTimeout(timer);
  }
  if (got === true) return true;
  const reason = got === WAITED ? 'timeout' : got === FAILED ? 'failed' : 'nothing_to_load';
  const { failed } = stateOf(who);
  const err = new Error(`[firmConfig] tenant ${who.id}'s settings are not loaded (${reason}) — its code was not run`);
  err.code = 'TENANT_SETTINGS_NOT_LOADED';
  err.tenantId = who.id;
  err.reason = reason;
  err.causeCode = reason === 'failed' && failed ? failed.code : null;
  err.transient = reason === 'timeout' || (reason === 'failed' && !!failed && failed.transient);
  throw err;
}

/**
 * The handle the settings come from, for a reader whose rows belong with them
 * (services/closedHours.js). null under jest with none injected.
 */
function dbHandle(t) {
  const who = t === undefined ? tenant.currentOrOnly('cfg.dbHandle') : mustBeTenant(t);
  const { db } = stateOf(who);
  if (db) return db;
  if (process.env.JEST_WORKER_ID !== undefined && !viaTenantDb) return null;
  return tenantDb.getDb(who);
}

function mustBeTenant(t) {
  if (!tenant.isTenant(t)) throw new TypeError('[firmConfig] not a tenant from the registry');
  return t;
}

/**
 * Test seam. Not for production use.
 *   db          — the handle refresh() queries, for `tenant`
 *   resetCache  — back to the cold state: `tenant`'s, or with no `tenant`
 *                 EVERY tenant's (each keeps the handle it was given)
 *   tenant      — whose; default the implicit tenant
 *   viaTenantDb — true: with no injected handle, ask lib/tenantDb as
 *                 production does (only in a suite that mocks the pool modules)
 */
function _test({ db, resetCache, tenant: t, viaTenantDb: via } = {}) {
  if (via !== undefined) viaTenantDb = !!via;
  if (db !== undefined) stateOf(t === undefined ? tenant.implicit() : mustBeTenant(t)).db = db;
  if (resetCache) {
    for (const st of (t === undefined ? [...states.values()] : [stateOf(mustBeTenant(t))])) {
      st.cache = {};
      st.cacheAt = 0;
      st.loaded = false;
      st.failed = null;
      st.inflight = null;
      st.inflightAt = 0;
    }
  }
}

/**
 * Canonical PUBLIC origin for client-facing links — the landing host.
 *
 * Added 2026-08-17 (task/decision action-link slice) so the three places that
 * mint client-facing absolute URLs stop hand-rolling the same lookup:
 * services/taskService.js, lib/internal_functions/decisions.js and
 * routes/videoLanding.js (og:url) all call this now.
 *
 * The landing host is the primary public host (the `hosts` table, read
 * through lib/publicHosts.js — required lazily here, so neither module's
 * load depends on the other's). Falls back to app_url when no public host is
 * known — the pre-origin-separation state, a teardown, and a cold instance
 * before the first load all keep minting working links, they just point at
 * the app host.
 *
 * NOT for staff-facing links ("Log in to YisraCase"): those must stay on
 * app_url, because the login shell only exists on the app origin. Use cfg
 * ('app_url') directly for those — the distinction is the whole point of the
 * origin split, so it stays explicit at each call site.
 *
 * @returns {string} origin with scheme, no trailing slash. A tenant other than
 *   the implicit one with no public host AND no app_url: throws
 *   TENANT_SETTING_MISSING (lib/tenantDefaults.js) — no link is minted.
 */
function publicUrl() {
  const host = require('./publicHosts').primary();   // lazy require (see above)
  if (host) return 'https://' + host;
  return (cfg('app_url') || require('./tenantDefaults').implicitOrThrow('https://app.4lsg.com', 'app_url')).replace(/\/+$/, '');   // lazy require (tenantDefaults is a leaf; kept lazy like publicHosts above)
}

/**
 * publicUrl() for a BRAND: the brand's own primary public host (a `hosts` row
 * carrying its brand_id), else publicUrl(). Never null; throws only where
 * publicUrl() does (TENANT_SETTING_MISSING: a tenant other than the implicit
 * one with no host of its own, no public host and no app_url) —
 * null / undefined / an id with no active host of its own all give the
 * firm's. A retired brand's host still resolves (lib/publicHosts primaryFor).
 * brands.public_url, when set, is the caller's to prefer (brandService).
 *
 * @param {number|null|undefined} brandId
 * @returns {string} origin with scheme, no trailing slash
 */
function publicUrlFor(brandId) {
  let host = null;
  try {
    host = require('./publicHosts').primaryFor(brandId);
  } catch (err) {
    console.error('[firmConfig] publicUrlFor:', err && err.message);
  }
  return host ? 'https://' + host : publicUrl();
}

module.exports = { cfg, cfgFor, cfgList, cfgJson, rowState, platformCfg, callerIsWired, publicUrl, publicUrlFor, invalidate, prime, ensureLoaded, loadedWithin, dbHandle, REGISTRY, PLATFORM_KEYS, FAIL_BACKOFF_MS, LOAD_WAIT_MS, INFLIGHT_MAX_MS, _test };