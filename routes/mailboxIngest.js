// routes/mailboxIngest.js
//
/**
 * Mailbox ingest job endpoint — mailbox-system arc, slice S1
 *
 *   ALL /mailbox-ingest    one lock-guarded IMAP poll pass
 *                          (services/mailbox/mailboxIngestService.runIngest)
 *
 * Shaped like /process-jobs (routes/process_jobs.js) on purpose — design D4 +
 * §6: a cron-fired entry, ticked every 2 min by Cloud Scheduler with an
 * x-api-key, auth by jwtOrApiKey, router.all (GET or POST). A signed-in
 * staff JWT may also run it (apiSend('/mailbox-ingest','POST') from a
 * console) — it is idempotent and lock-guarded, so a manual run is a no-op
 * when there is nothing new.
 *
 * Response: 200 with the run summary on every path the worker handles —
 * including {skipped:true} when another run holds the lock (overlap is
 * normal; the scheduler must not see it as a failure) and runs where
 * individual mailboxes failed (those are recorded in ingest_state and
 * alerted after a streak). 500 only when the run could not start at all
 * (no DB connection / lock query failed).
 *
 * STAFF-TRIGGERED RUNS (S3 follow-up, 2026-10-12): the comms hub's Refresh
 * button POSTs here so new mail need not wait for the tick. Staff JWT runs
 * are throttled to STAFF_RUN_MAX per STAFF_RUN_WINDOW_MS for all staff
 * together (per instance, lib/rateLimiter) — each run logs into every
 * mailbox's IMAP server — and a throttled call is a 200 {skipped:true,
 * throttled:true}. The scheduler's x-api-key tick is never throttled. A staff
 * caller who is not an SU gets the run's COUNTS only (STAFF_SUMMARY_KEYS):
 * `details` names every mailbox's folders and its last error, readable by
 * that person or not.
 *
 * The work happens INSIDE the request on purpose: Cloud Run allocates CPU to
 * in-flight requests only. The run's budget (MAILBOX_INGEST_BUDGET_MS,
 * default 100 s — under the 2-minute tick, so runs do not overlap into lock
 * skips) sits well inside the service's 900 s request timeout and the
 * scheduler job's attempt deadline. A staff Refresh is a run like any other:
 * it adds to a failing folder's streak, but alerts and quarantines need a
 * span of time as well as runs, so extra runs page no sooner.
 *
 * TENANCY (T7). The Scheduler's tick serves every tenant, by the rules of
 * lib/tickFanOut.js: on the platform's host, from the Scheduler's kind of key,
 * with two or more tenants in the registry, the run happens once per tenant,
 * in order, each on that tenant's handle. Each tenant's run then gets a
 * share of the run budget above (MAILBOX_INGEST_BUDGET_MS, 100 s by default),
 * never under 20 s, and the tick waits that plus 30 s for it (runIngest stops
 * itself at its budget; the extra wait is for a run that does not). The share
 * ROLLS FORWARD: it is worked out when each tenant's turn starts, as what is
 * LEFT of the budget divided by the tenants still to run — so a tenant with
 * no mailboxes, which returns at once, leaves its time to the ones after it.
 * (Shared out up front, three tenants gave the firm that runs last a third of
 * the budget while the two before it used none.) The shares add up to at
 * most the budget while the 20 s floor does not bind — up to 5 tenants at the
 * default budget; past that the floor is what each gets. The whole tick ends
 * within the budget plus 30 s per tenant: 100 s as today when every run stops
 * itself; at worst 160 s with two tenants and 190 s with three — past the
 * 2-minute cadence, where the next tick's runs meet the ingest lock and skip.
 * That worst case needs runs that ignore their own budget. A runAll that
 * REJECTS (its own bug, never a tenant's failure) is answered 500 like a run
 * that could not start. The answer's top level is the implicit
 * tenant's summary as today; `tenants` (new, only when more than one ran)
 * holds one small entry each. A STAFF caller never fans out: Refresh runs the
 * caller's own tenant, and the staff throttle is kept per tenant. With one
 * tenant none of this is evaluated.
 */

'use strict';

const express = require('express');
const router = express.Router();
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const { makeLimiter } = require('../lib/rateLimiter');
const { runIngest, resolveBudgetMs } = require('../services/mailbox/mailboxIngestService');
const tickFanOut = require('../lib/tickFanOut');
const doorbellTenant = require('../lib/doorbellTenant');
const { isSuperuser } = require('../services/mailboxService');

const STAFF_RUN_WINDOW_MS = 30_000;
const STAFF_RUN_MAX = 1;
const STAFF_SUMMARY_KEYS = Object.freeze([
  'skipped', 'reason', 'lockLost', 'mailboxes', 'folders', 'fetched', 'stored', 'backfilled',
  'emitted', 'duplicates', 'errors', 'durationMs',
]);
let staffRunLimited = makeLimiter(STAFF_RUN_WINDOW_MS, STAFF_RUN_MAX);

// The fanned-out tick (TENANCY above): one tenant's share of the run budget,
// and how much longer the tick waits for a run that has not stopped itself.
const FANOUT_BUDGET_MIN_MS = 20_000;
const FANOUT_GRACE_MS = 30_000;
// The share of a tenant whose turn starts now: what is left of the budget
// over the tenants still to run, this one included; never under the minimum,
// however little (or less than nothing) is left.
function tenantBudgetMs(remainingMs, tenantsLeft) {
  return Math.max(FANOUT_BUDGET_MIN_MS, Math.floor(remainingMs / Math.max(1, tenantsLeft)));
}

router.all('/mailbox-ingest', jwtOrApiKey, async function runMailboxIngest(req, res) {
  const staff = !!(req.auth && req.auth.type === 'jwt');
  // One bucket per tenant: one firm's Refresh must not spend another's.
  const mine = doorbellTenant.hostTenant(req);
  if (staff && staffRunLimited('staff:' + (mine ? mine.id : 'none'))) {
    return res.json({ skipped: true, throttled: true, reason: 'a staff-triggered check ran moments ago' });
  }
  const fanOut = staff ? null : tickFanOut.plan(req, 'mailbox-ingest');
  if (fanOut) {
    const totalMs = resolveBudgetMs();
    const startedAt = Date.now();
    const shares = new Map();      // tenant → its run budget, set when its turn starts (runAll asks then)
    const waitFor = (t, index, list) => {
      const share = tenantBudgetMs(totalMs - (Date.now() - startedAt), list.length - index);
      shares.set(t, share);
      return share + FANOUT_GRACE_MS;
    };
    let outcomes;
    try {
      outcomes = await tickFanOut.runAll('mailbox-ingest', fanOut, (t, db) => runIngest(db, { budgetMs: shares.get(t) }), waitFor);
    } catch (err) {
      // Express 4 answers nothing for a rejected async handler: the Scheduler would wait out its deadline.
      return runFailed(res, err);
    }
    const own = tickFanOut.own(outcomes);
    if (own && !own.ok && !own.timedOut) return runFailed(res, own.error);
    const top = own && own.ok ? own.value : { skipped: true, reason: 'the run outlasted its wait' };
    return res.json({ ...top, tenants: tickFanOut.summary(outcomes, (v) => ({ skipped: !!(v && v.skipped), stored: (v && v.stored) || 0 })) });
  }
  try {
    const out = await runIngest(req.db);
    if (staff && !(await isSuperuser(req.db, req.auth.userId))) {
      const counts = {};
      for (const k of STAFF_SUMMARY_KEYS) if (k in (out || {})) counts[k] = out[k];
      return res.json(counts);
    }
    res.json(out);
  } catch (err) {
    runFailed(res, err);
  }
});

function runFailed(res, err) {
  // code + message only: a mysql2 error object carries the formatted SQL.
  console.error('[mailbox-ingest] run failed:', err && err.code ? err.code : '', err && err.message);
  res.status(500).json({
    error: 'Mailbox ingest run failed',
    code: (err && (err.code || err.errno)) || null,
    detail: String((err && err.message) || '').slice(0, 300),
  });
}

// Test hook (the api.mail.js _resetSendRateLimit precedent).
router._tenantBudgetMs = tenantBudgetMs;
router._fanOutLimits = Object.freeze({ FANOUT_BUDGET_MIN_MS, FANOUT_GRACE_MS });
router._resetStaffThrottle = () => { staffRunLimited = makeLimiter(STAFF_RUN_WINDOW_MS, STAFF_RUN_MAX); };

module.exports = router;
