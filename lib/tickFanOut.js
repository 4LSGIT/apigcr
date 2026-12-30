// lib/tickFanOut.js
//
/**
 * A Scheduler tick runs for every tenant (tenancy P0, slice T7).
 *
 * Cloud Scheduler has ONE job per tick (process-jobs, mailbox-ingest) and it
 * posts to the platform's door. Fred's ruling (2026-12-19): the tick loops
 * over the registry INSIDE that request, awaited — work inside a request has
 * CPU; one tick per tenant would be a Scheduler job per client firm.
 *
 * WHO FANS OUT — plan(req, tick) answers the list, or null for "this request
 * runs its own tenant only, exactly as before":
 *   - one LIVE tenant in the registry   → null, and nothing below is evaluated;
 *   - the request's tenant is not the implicit one → null (a tenant's own host
 *     runs that tenant's pass, never another's);
 *   - the caller is not the Scheduler   → null. "The Scheduler" is an API-key
 *     caller that is the internal key, or a minted machine key holding the
 *     `tick.fanout` scope (lib/capabilities MACHINE_KEY_SCOPES). A staff token
 *     never fans out — the comms hub's Refresh button calls /mailbox-ingest —
 *     and neither does a machine key without the scope, NULL-scope keys
 *     included.
 * A key caller that may not fan out, on the implicit tenant, while a second
 * tenant exists, is most likely the Scheduler with a key nobody re-scoped:
 * the other tenants' work is NOT running. That raises one alert
 * (tick_no_fanout, one group per tick, error) — every minute it happens, so it
 * groups; it never pages per tick.
 *
 * The list, when there is one, is tenant.active(): a SUSPENDED tenant is live
 * (it counts above) but its jobs do not run (T8a).
 *
 * HOW — runAll(tick, tenants, pass, budgetMs): the tenants in registry order,
 * one at a time, each inside tenant.run(t, …) on tenantDb.getDb(t). The handle
 * comes from the loop; nothing the pass does may reach for the request's.
 * A tenant that throws, or whose handle cannot be had, is caught, alerted
 * (tick_tenant_failed, grouped by tick and tenant; a warning for the first
 * transient error or timeout, an error for anything else and for a second
 * failure in a row) and does not stop the next. The platform's alert names a
 * code only; the text goes to the failing tenant's own alerts.
 *
 * SETTINGS FIRST (T8d-3). A tenant other than the implicit one has no env to
 * fall back on: on a cold instance its settings are not in memory, cfg()
 * answers null and lib/firmTime.js throws FIRM_TZ_NOT_LOADED. So inside that
 * tenant's run the loop takes its handle (a tenant with no database fails
 * with THAT code), then awaits firmConfig.loadedWithin(t) — bounded by
 * firmConfig's LOAD_WAIT_MS or the tenant's wait budget, whichever is
 * smaller, and counted inside that budget — and only then calls the pass. A
 * tenant whose settings cannot be read is SKIPPED for this tick: its pass is
 * never called, not even late; it fails like any other
 * (TENANT_SETTINGS_NOT_LOADED — a warning the first time when the read timed
 * out or died on a socket, an error otherwise and from the second in a row).
 * The implicit tenant is not waited for: its pass is called at once, as before.
 *
 * WHAT "TIMEOUT" MEANS. Each tenant gets a wait budget so the whole tick ends
 * inside the Scheduler's attempt deadline. The budget is one number for every
 * tenant, or a function asked when each tenant's turn STARTS — so a caller can
 * hand a later tenant the time the earlier ones did not use
 * (routes/mailboxIngest.js). The pass cannot be cancelled: when
 * the budget runs out the loop STOPS WAITING for that tenant, alerts, and
 * starts the next one — the timed-out pass KEEPS RUNNING in the same process,
 * so two tenants' passes can overlap (each on its own handle, in its own
 * ambient). Whatever it has not finished when the response goes out continues
 * CPU-throttled, like any detached tail; rows it claimed and did not finish
 * are returned by the existing 15-minute recoveries (recoverStuckJobs and the
 * two drains' sweepStale). The real fixes for many tenants — a task per
 * tenant, or a deadline inside the pass — are in ref/plans.md.
 */
'use strict';

const tenants = require('./tenant');
const { hostTenant } = require('./doorbellTenant');

const FANOUT_SCOPE = 'tick.fanout';

/** The internal key, as lib/auth.jwtOrApiKey records it (routes/internal/hookReplay.js asks the same). */
function isInternalKey(auth) {
  return !!auth && auth.type === 'api_key' && auth.key_label === 'internal' && auth.key_id == null;
}

/**
 * May a machine key of `tenant` be GIVEN the fan-out scope? Only the platform's
 * own (the implicit) tenant's keys — lib/apiKeys.machineKeyScopes asks at mint
 * and at scope-edit. Anything that is not that tenant, null included: no.
 */
function grantableOn(tenant) {
  return tenant === tenants.implicit();
}

/**
 * May this request's caller run every tenant's pass? Implicit tenant + the
 * Scheduler's kind of key. The key is the HOST tenant's: lib/apiKeys.lookup
 * answers per tenant (T4), so req.auth.key_id is a row of hostTenant(req)'s
 * own table — a key of any other tenant is refused on the first line even if
 * its row holds the scope.
 */
function mayFanOut(req) {
  if (hostTenant(req) !== tenants.implicit()) return false;
  const auth = req.auth;
  if (!auth || auth.type !== 'api_key') return false;
  if (isInternalKey(auth)) return true;
  return auth.key_id != null && require('./capabilities').keyAllows(auth, FANOUT_SCOPE);
}

function raiseNoFanOut(req, tick, count) {
  try {
    require('./alerting').alert(require('./platformDb').platformDb(), {
      source: 'app',
      kind: 'tick_no_fanout',
      group_key: `tick_no_fanout:${tick}`,
      severity: 'error',
      title: `The ${tick} tick ran for one tenant only — ${count - 1} other tenant(s) are not being served`,
      message:
        `A key without the ${FANOUT_SCOPE} scope called the ${tick} tick on the platform's host while the registry holds ${count} tenants. ` +
        'Only the implicit tenant\'s pass ran. If this is the Cloud Scheduler job, give its key the scope (ref/INFRA_GCP.md, the Scheduler rows).',
      context: { tick, tenants: count, key_id: (req.auth && req.auth.key_id) || null },
    });
  } catch (e) {
    console.error(`[tickFanOut] could not raise the no-fan-out alert for ${tick}:`, e && e.message);
  }
}

/**
 * The tenants this tick request runs for, or null = its own tenant only, on
 * today's code path. See WHO FANS OUT.
 */
function plan(req, tick) {
  const all = tenants.all();
  if (all.length === 1) return null;
  if (hostTenant(req) !== tenants.implicit()) return null;
  if (mayFanOut(req)) return tenants.active();   // a suspended firm's jobs do not run (T8a)
  if (req.auth && req.auth.type === 'api_key') {
    console.error(`[tickFanOut] ${tick}: caller may not fan out (no ${FANOUT_SCOPE} scope) — ${all.length - 1} other tenant(s) NOT run`);
    raiseNoFanOut(req, tick, all.length);
  }
  return null;
}

// Consecutive failed passes per (tick, tenant), in this process — the alert
// convention's "first occurrence": a transient failure or a timeout is a
// warning the FIRST time and an error from the second in a row; that tenant's
// next successful pass clears it. (Each instance counts its own; a restart
// forgets. Good enough to stop "a warning forever", which nobody is emailed.)
const failures = new Map();

/** What a failed pass is called outside its own tenant: a code, never a message. */
function codeOf(err, timedOut) {
  return timedOut ? 'timeout' : String((err && (err.code || err.errno)) || 'error').slice(0, 60);
}

/** A skipped tenant (SETTINGS FIRST) whose settings read timed out or died on a socket: transient by lib/firmConfig's own word. */
function settingsBlip(err) {
  return !!err && err.code === 'TENANT_SETTINGS_NOT_LOADED' && err.transient === true;
}

/**
 * The pass the loop calls for tenant `t` (SETTINGS FIRST). The implicit
 * tenant: the caller's own function, untouched. Any other: the same pass
 * behind that tenant's settings — the loop has already taken the handle (it
 * is this function's argument) and is inside the tenant's ambient.
 */
function passFor(t, run, budgetMs) {
  if (t === tenants.implicit()) return run;
  return async (tenant, db) => {
    const firmConfig = require('./firmConfig');   // lazy require: only another tenant's turn needs it
    await firmConfig.loadedWithin(tenant, Math.min(firmConfig.LOAD_WAIT_MS, budgetMs));
    return run(tenant, db);
  };
}

/**
 * The alert for one tenant's failed pass. WHERE THE TEXT GOES: an error's
 * message and stack can quote that tenant's rows, and the platform sink is a
 * tenant's own database — its owner's (lib/platformDb.js sinkOwner, today the
 * implicit tenant). So the platform sink
 * gets the code, the tenant's id and the tick, nothing else; the full text is
 * written to the failing tenant's OWN database (best effort and not awaited:
 * that database may be what is down). For the sink's owner the two are the
 * same database: ONE row, carrying the full text. Never throws.
 */
function raiseTenantFailed(tick, t, err, timedOut, getDb) {
  try {
    const key = `${tick}:${t.id}`;
    const streak = (failures.get(key) || 0) + 1;
    failures.set(key, streak);
    const transient = timedOut || require('./dbTransientRetry').isTransient(err) || settingsBlip(err);
    const code = codeOf(err, timedOut);
    const { alert } = require('./alerting');
    const sink = require('./platformDb');
    const platform = sink.platformDb();
    const base = {
      source: 'app',
      kind: 'tick_tenant_failed',
      group_key: `tick_tenant_failed:${tick}:${t.id}`,
      severity: transient && streak === 1 ? 'warning' : 'error',
    };
    const context = { tick, tenant_id: t.id, code, timed_out: !!timedOut, transient, consecutive: streak };
    const full = {
      ...base,
      title: timedOut ? `The ${tick} tick stopped waiting for this firm's pass` : `The ${tick} tick failed for this firm`,
      message: timedOut
        ? 'Its pass outlasted the per-tenant wait; the tick went on to the next tenant and the pass was left running (lib/tickFanOut.js, WHAT "TIMEOUT" MEANS).'
        : ((err && (err.stack || err.message)) || String(err)),
      context,
    };
    if (sink.isSinkOwner(t)) {
      alert(platform, full);
      return;
    }
    alert(platform, {
      ...base,
      title: timedOut ? `The ${tick} tick stopped waiting for tenant ${t.id}` : `The ${tick} tick failed for tenant ${t.id}`,
      message: `${code}. The text of the failure is in tenant ${t.id}'s own alerts, not here.`,
      context,
    });
    try {
      const own = alert(getDb(t), full);
      if (own && typeof own.catch === 'function') own.catch((e) => console.error(`[tickFanOut] tenant ${t.id}'s own alert for ${tick} failed:`, e && e.code ? e.code : 'error'));
    } catch (e) {
      console.error(`[tickFanOut] tenant ${t.id}'s own alert for ${tick} could not be written:`, e && e.code ? e.code : 'error');
    }
  } catch (e) {
    console.error(`[tickFanOut] could not raise the alert for ${tick} (tenant ${t.id}):`, e && e.message);
  }
}

const TIMED_OUT = Symbol('timed out');

/**
 * Run pass(t, db) for each tenant in order. No tenant's failure rejects it;
 * a budgetMs that is not a positive number does (TypeError, before anything
 * runs — a caller's bug, not a tenant's). A FUNCTION budgetMs(t, index, list)
 * is called once per tenant, when that tenant's turn starts, and answers that
 * tenant's wait; an answer that is not a positive number rejects the same way,
 * at that turn (the tenants before it have run, the rest do not).
 * @param {string} tick       'process-jobs' | 'mailbox-ingest' — names the alerts
 * @param {object[]} list     registry tenants, from plan()
 * @param {(t: object, db: object) => Promise<any>} run   the pass
 * @param {number|((t: object, index: number, list: object[]) => number)} budgetMs   how long the loop waits for one tenant
 * @param {object} [opts]     getDb — test seam (a second registry tenant has no pool)
 * @returns {Promise<Array<{of: object, ok: boolean, value?: any, error?: any, timedOut?: boolean}>>}
 */
async function runAll(tick, list, run, budgetMs, { getDb = require('./tenantDb').getDb } = {}) {
  const perTenant = typeof budgetMs === 'function';
  const positive = (ms) => Number.isFinite(ms) && ms > 0;
  if (!perTenant && !positive(budgetMs)) throw new TypeError('tickFanOut.runAll: budgetMs must be a positive number');
  const out = [];
  for (const [index, t] of list.entries()) {
    // This tenant's wait, decided now: a function is asked at the start of each turn.
    const waitMs = perTenant ? budgetMs(t, index, list) : budgetMs;
    if (!positive(waitMs)) throw new TypeError('tickFanOut.runAll: budgetMs must answer a positive number for every tenant');
    let timer = null;
    try {
      const pass = passFor(t, run, waitMs);
      const work = tenants.run(t, async () => pass(t, getDb(t)));
      // The pass outlives a timeout (it cannot be cancelled). Its late
      // rejection is not an unhandled one: the race below has already
      // attached its handlers to `work`, and they stay attached after the
      // race settles (tests/tickFanOut.test.js fires one).
      const bound = new Promise((resolve) => { timer = setTimeout(resolve, waitMs, TIMED_OUT); });
      const value = await Promise.race([work, bound]);
      if (value === TIMED_OUT) {
        console.error(`[tickFanOut] ${tick}: tenant ${t.id} (${t.slug}) outlasted its ${waitMs} ms wait — going on; its pass keeps running`);
        raiseTenantFailed(tick, t, null, true, getDb);
        out.push({ of: t, ok: false, timedOut: true });
      } else {
        failures.delete(`${tick}:${t.id}`);
        out.push({ of: t, ok: true, value });
      }
    } catch (err) {
      console.error(`[tickFanOut] ${tick}: tenant ${t.id} (${t.slug}) failed:`, err && err.code ? err.code : '', err && err.message);
      raiseTenantFailed(tick, t, err, false, getDb);
      out.push({ of: t, ok: false, error: err });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return out;
}

/**
 * The `tenants` key of a fanned-out answer: one small entry per tenant. An
 * error is a CODE — never a message, a stack or anything read from a row
 * (the caller is the platform's Scheduler, the data is a tenant's).
 * @param {Array} outcomes  from runAll
 * @param {(value: any) => object} counts  what to show of a successful pass
 */
function summary(outcomes, counts) {
  return outcomes.map((o) => {
    if (o.ok) return { id: o.of.id, ok: true, ...counts(o.value) };
    return { id: o.of.id, ok: false, error: codeOf(o.error, o.timedOut) };
  });
}

/** The implicit tenant's own outcome — the one whose result is the answer's top level (plan() only fans out from it). */
function own(outcomes) {
  return outcomes.find((o) => o.of === tenants.implicit()) || null;
}

/** Test hook — forget the consecutive-failure counts between tests. */
function _test({ resetFailures } = {}) {
  if (resetFailures) failures.clear();
}

module.exports = Object.freeze({ FANOUT_SCOPE, isInternalKey, grantableOn, mayFanOut, plan, runAll, summary, own, _test });
