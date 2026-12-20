// lib/taskQueue.js
//
/**
 * Cloud Tasks accelerator — push dispatch for near-immediate scheduled jobs.
 *
 * WHY THIS EXISTS (P1, 2026-08)
 *   The background-CPU slice (2026-08-20) moved workflow starts from a
 *   detached advanceWorkflow to a queued scheduled_jobs row so the advance
 *   runs request-bound at full CPU. Correct — but /process-jobs is driven by
 *   a 60s Cloud Scheduler tick, so every hook-started workflow then waited a
 *   uniform 0–60s (measured live: mean ~35s, 76% of immediate resumes over
 *   20s; the work itself is ~530ms). Inbound SMS (Clio 2FA codes), call
 *   logging, and website lead intake all ride this path.
 *
 *   This module enqueues a Google Cloud Task that POSTs
 *   {the tenant's app_url}/process-job/{id} shortly after the row becomes due
 *   (DISPATCH_BUFFER_MS past it, plus task delivery). The task
 *   handler claims THAT job with the same predicates as the cron batch and
 *   runs it inside a request at full CPU. The win COMPOUNDS on multi-hop
 *   workflows: scheduleSelfContinue re-queues at now+1s per hop, so every
 *   hop pays the queue wait separately — 15% of executions take 2+ resume
 *   jobs (live, 14d), meaning a 2-hop workflow waited ~70s and a 3-hop
 *   ~105s pre-slice. Post-slice: ~3s per hop. MEASURED start latency
 *   (2026-08-24, 17h post-flip, n=43): ~4–6s typical, matching the
 *   pre-regression 3.8s baseline — with a ~3% tail that silently falls
 *   back to the 60s cron when the awaited createTask RPC starves in the
 *   throttled post-response tail at idle hours (min-instances=0, nothing
 *   else waking the instance). That tail was the argument for the
 *   split-phase hook dispatch slice (2026-08-24: workflow/sequence hook
 *   targets ran request-bound in phase 1, so their enqueues left the
 *   throttled tail). Since the ack-first receiver (2026-10-27) the hook path
 *   enqueues ONE thing in the webhook request — the he-{id} doorbell
 *   (enqueueHookExecutionDispatch, awaited before the answer) — and every
 *   workflow start a hook causes happens inside the drain's own request
 *   (lib/hookDrain.js), at full CPU. The tail is structural, not a bug here.
 *   At ~50 jobs/day + ~170 hook doorbells/day this sits deep inside the
 *   Cloud Tasks free tier (1M ops/month) — effectively $0.
 *
 * DESIGN INVARIANTS — do not weaken these
 *   1. The scheduled_jobs row stays. The 60s cron stays. A task is a latency
 *      accelerator bolted on top, never the scheduling authority. If Cloud
 *      Tasks is disabled, misconfigured, throttled, or down, behavior
 *      degrades to exactly the pre-slice 0–60s wait. Nothing is removed.
 *   2. enqueueJobDispatch NEVER rejects. It is called from inside
 *      scheduleResume / scheduleStepJob — the critical path for every
 *      workflow advance. A Cloud Tasks outage must not break scheduling.
 *      Catch everything, warn, return.
 *   3. Only near-immediate jobs are enqueued (callers gate on
 *      ACCEL_WINDOW_MS). Cloud Tasks is a DOORBELL, not a CALENDAR — the
 *      scheduled_jobs row is the calendar, and a task is worth creating
 *      exactly when a human is plausibly waiting. Note carefully what the
 *      reason is NOT: it is not cancellation safety. The targeted claim
 *      predicate (status='pending' AND active=1 AND scheduled_time<=NOW()
 *      AND not expired AND under max_executions) makes any stale task a
 *      wasted HTTP request, never a wrong execution. The reasons the
 *      window must stay narrow are structural:
 *        (a) Recurring rows are immortal — one id, rescheduled in place
 *            (job 867 has 2,000+ executions on a single row). Far-future
 *            named tasks against a reused id would collide with the ~1h
 *            completed-name retention and be silently swallowed.
 *        (b) Several writers reschedule rows in place (failure backoff,
 *            admin PATCH, sequence run-now, recurring resume). A task
 *            pinned days out has no reconciliation with any of them.
 *        (c) Cloud Tasks caps scheduleTime at 30 days; task reminders
 *            already reach 17 and staff set due dates freely.
 *        (d) Blast radius: as a bolt-on, any Cloud Tasks failure degrades
 *            to today's 0–60s. As the authority for all scheduling it
 *            would be a single point of failure — including for the error
 *            sweep that would report the outage.
 *        (e) The cron is irreducible anyway (recoverStuckJobs, heartbeat,
 *            crash recovery), so a far-future task buys "fires at :23
 *            instead of :24" — unobservable.
 *      Widening the window therefore requires defeating (a)–(c) with
 *      engineering AND accepting (d)–(e), for no visible benefit. Don't.
 *   4. Double-dispatch is safe WITHOUT this module's help: the targeted
 *      claim in routes/process_jobs.js (status='pending' ... FOR UPDATE) and
 *      the workflow_resume status guard are the real protection. The named
 *      task (d-t{tenant}-{jobId}-{due}) is belt-and-braces dedupe at the queue layer only —
 *      note Cloud Tasks retains executed task names for ~1h+, so a name can
 *      briefly refuse re-creation after completion. Job ids are never
 *      reused, so this cannot bite.
 *
 * TENANCY (T7) — a task says whose it is
 *   A task names a ROW BY ID and ids collide across tenant databases, so:
 *   - WHOSE: _enqueue reads the ambient tenant ONCE, at its top
 *     (tenant.ambientOrSoleOrNull), and that tenant decides all four of the
 *     task's name, its tenant header, its URL and its key. With no ambient:
 *     one tenant in the registry → that tenant, counted by lib/tenant's
 *     no-ambient tally under `taskQueue:<kind>`; two → nobody can say whose
 *     row it is, so NO task (one warning per kind of task, naming the first label; the never-rejects
 *     contract holds) and the row rides its tenant's cron tick.
 *   - NAME: d-t{tenant}-{jobId}-{due}, de-t{tenant}-{id}, he-t{tenant}-{id}
 *     (built by lib/doorbellTenant.js). Names dedupe per QUEUE and every
 *     tenant shares the queue: without the tenant in it, tenant 2's de-41
 *     would be refused as tenant 1's.
 *   - HEADER: x-yc-task-tenant: {tenant id}. The handler's host still SELECTS
 *     the tenant; the header can only refuse — another tenant's task touches
 *     no row, is answered 200 and raises one grouped alert
 *     (lib/doorbellTenant.js has the whole rule, the pre-T7 allowance
 *     included).
 *   - URL and KEY: that tenant's own app_url and internal_api_key rows, read
 *     by name (firmConfig.cfgFor) — never through whatever ambient the awaits
 *     happen to resume in.
 *   WHAT IT DOES NOT SEE: the handle the row was written on. A caller that
 *   wrote the row on one tenant's handle while running in another tenant's
 *   ambient would ring the wrong tenant's doorbell; that tenant's handler
 *   then finds no such claimable row (or, ids colliding, judges its OWN row
 *   by the claim predicate — a wasted request or an early run of a row that
 *   was due anyway, never another firm's data). Nothing does this today: the
 *   ticks enter each tenant's ambient before they hand out its handle
 *   (lib/tickFanOut.js), and a request's handle is its ambient's.
 *   THE ROLLOUT MINUTE: an instance from before T7 names a task d-{id}-{due},
 *   one from after d-t1-{id}-{due}, so a row can be rung twice. The second
 *   delivery is a no-op by the handler's claim — status='pending' … FOR
 *   UPDATE SKIP LOCKED for a job, a conditional UPDATE for the two drains —
 *   exactly the double-dispatch of invariant 4
 *   (tests/tenantTicks.oneTenant.test.js).
 *   HOW LONG A HEADER-LESS TASK CAN STILL ARRIVE: this queue retries a task
 *   3 times, 10–60 s apart (ref/INFRA_GCP.md), and nothing here schedules a
 *   doorbell more than ACCEL_WINDOW_MS (90 s) ahead — so a few minutes after
 *   the last pre-T7 instance is gone. The spool queue is different
 *   (lib/hookSpool.js: weeks), which is why the allowance has no end date.
 *
 * AUTH
 *   The task carries x-api-key: the tenant's internal_api_key — the same app-level
 *   credential lib/auth.jwtOrApiKey accepts on /process-jobs. The key is read
 *   at ENQUEUE time; the dual-slot verifier (internal_api_key_prev) makes
 *   key rotation safe for tasks already in flight. Cloud Run ingress is
 *   public (app-level auth), so no OIDC token is needed. If ingress is ever
 *   locked to IAM, add oidcToken:{serviceAccountEmail} to httpRequest here.
 *
 * CONFIG
 *   cloud_tasks_enabled  — firmConfig registry key (app_settings row, env
 *                          fallback CLOUD_TASKS_ENABLED). '1' = on. This is
 *                          the kill switch: flip the setting to '0' (NOT
 *                          blank — firmConfig's empty-string rule falls
 *                          through to env) and instances converge ≤60s.
 *   CLOUD_TASKS_LOCATION — queue region, e.g. us-central1 (env only).
 *   CLOUD_TASKS_QUEUE    — queue name (env, default 'yc-jobs').
 *   CLOUD_TASKS_TARGET_URL — optional base URL override. NOT SET on the
 *                          service: a task goes to its tenant's app_url, so
 *                          the host it arrives on selects the right tenant.
 *                          If it is ever SET, every tenant's task goes to
 *                          that ONE host, the host selects one tenant, and
 *                          the header check refuses every task but that
 *                          tenant's (the closed direction: the others' rows
 *                          wait for the cron, none runs under the wrong
 *                          firm). Do not set it with more than one tenant.
 *                          Project id comes from ADC.
 */

'use strict';

/**
 * Enqueue window: callers only accelerate jobs due within this horizon.
 * 90s = "immediate or scheduleSelfContinue-shaped", with margin for clock
 * skew and slow inserts. Lives here so the window has exactly one home.
 */
const ACCEL_WINDOW_MS = 90 * 1000;

/**
 * Safety buffer added to the task's scheduleTime. Guards one thing: the
 * claim predicate is `scheduled_time <= NOW()` against MySQL's clock, and a
 * task firing a hair early finds 0 rows, burns itself as already_claimed,
 * and the job silently waits for the cron (≤60s) — the exact tail shape the
 * start-latency alert watches.
 *
 * Sized 750ms (was 2000; reduced 2026-08-24 after the post-deploy report
 * showed the buffer was the single largest designed component of the ~4s
 * floor). Basis, both halves verified rather than assumed:
 *   (a) SKEW — measured mysql-minus-GCP at +0.223s with MySQL AHEAD (the
 *       safe direction); 750ms covers a full reversal at ~3x the measured
 *       magnitude plus NOW()'s whole-second truncation.
 *   (b) COMMIT VISIBILITY — every path reaching this module was enumerated
 *       (hookService dispatch, actionDispatchers, composition,
 *       sequenceEngine enroll/advance, workflow_engine delay/self-continue,
 *       process_jobs recovery, and the three route doorbells): ALL use the
 *       autocommit pool, except workflow_engine.parkWithResume (delay /
 *       self-continue, 2026-09-22), which inserts inside a transaction and
 *       rings this doorbell only AFTER commit. The row is committed before
 *       this function is awaited.
 * INVARIANT: if a future caller ever invokes scheduleResume/scheduleStepJob
 * on a TRANSACTION connection, either commit first or raise this buffer —
 * an uncommitted row makes the task a guaranteed already_claimed no-op.
 * Rollback signal if 750ms proves tight: the silent-fallback rate in the
 * alert/verification queries rises; revert this one constant.
 */
const DISPATCH_BUFFER_MS = 750;

let client = null;            // lazy CloudTasksClient (ADC, like storageService)
let projectIdPromise = null;  // cached client.getProjectId()
const warnedOff = new Set();  // tenant ids whose disabled/misconfigured state was logged — once per tenant, not per job
const warnedNoTenant = new Set();   // task kinds that logged "no tenant, two in the registry" — once per kind for the life of the process

/** The enqueue's config, read for ONE named tenant — never through the ambient. */
function resolveConfig(t) {
  // Deferred require: firmConfig lazily touches startup/db; loading it at
  // module time from here would recreate the load-order cycle jwtOrApiKey
  // already defers around.
  const { cfgFor } = require('./firmConfig');
  return {
    enabled: cfgFor(t, 'cloud_tasks_enabled') === '1',
    location: process.env.CLOUD_TASKS_LOCATION || null,
    queue: process.env.CLOUD_TASKS_QUEUE || 'yc-jobs',
    targetBase: process.env.CLOUD_TASKS_TARGET_URL || cfgFor(t, 'app_url'),
    apiKey: cfgFor(t, 'internal_api_key'),
  };
}

/**
 * Enqueue a push dispatch for scheduled_jobs row `jobId`.
 * Fire-and-forget from the caller's perspective: NEVER rejects.
 *
 * @param {number} jobId          scheduled_jobs.id (insertId of the fresh row)
 * @param {number|string|Date} scheduleTime  when the job is due (ms epoch,
 *                                ISO string, or Date). Task fires at
 *                                max(scheduleTime, now) + DISPATCH_BUFFER_MS.
 * @returns {Promise<boolean>}    true if a task was created — for tests and
 *                                logging only; callers must not branch on it.
 */
async function enqueueJobDispatch(jobId, scheduleTime) {
  const dueMsRaw = new Date(scheduleTime).getTime();
  const dueMs = Number.isFinite(dueMsRaw) ? dueMsRaw : Date.now();
  return _enqueue({
    // Named task: queue-layer dedupe on double enqueue of the SAME
    // (job, due-time) pair. The due-time suffix is load-bearing: several
    // paths reschedule an existing row to now (sequence run-now, admin
    // PATCH), and Cloud Tasks retains completed task names for ~1h — a
    // name without the due time would collide with the row's original task and be
    // silently swallowed as ALREADY_EXISTS, un-ringing the doorbell.
    // Distinct due time → distinct name → the reschedule dispatches.
    kind:     'job',
    tail:     `${jobId}-${Math.floor(dueMs)}`,
    path:     `/process-job/${jobId}`,
    dueMs,
    label:    `job ${jobId}`,
  });
}

/**
 * Enqueue a push dispatch for domain_event_queue row `queueId`
 * (POST /process-domain-event/{id}). Fire-and-forget: NEVER rejects.
 *
 * Sibling of enqueueJobDispatch, same doorbell contract, same fallback: if
 * this returns false the row is drained by the batch pass inside the 60s
 * /process-jobs cron instead. lib/domainEvents.emit() must never break
 * because Cloud Tasks is having a bad day.
 *
 * ALWAYS immediate — there is no far-future case here, so no ACCEL_WINDOW_MS
 * gate at the call site. A domain event is by definition due the instant it
 * is emitted; the window exists for scheduled_jobs because that table is a
 * CALENDAR (task reminders 17 days out, recurring rows rescheduled in place)
 * and this one is a work queue.
 *
 * `de-t{tenant}-{queueId}` name, no due-time suffix, and that is safe here for a
 * reason that does NOT hold for scheduled_jobs: nothing ever reschedules a
 * queue row in place. Ids are never reused, so the ~1h completed-name
 * retention can never swallow a legitimate second doorbell.
 *
 * @param {number} queueId  domain_event_queue.id (insertId of the fresh row)
 * @returns {Promise<boolean>}  true if a task was created — logging/tests
 *                              only; callers must not branch on it.
 */
async function enqueueDomainEventDispatch(queueId) {
  return _enqueue({
    kind:     'domain_event',
    tail:     String(queueId),
    path:     `/process-domain-event/${queueId}`,
    dueMs:    Date.now(),
    label:    `domain event ${queueId}`,
  });
}

/**
 * Doorbell for one queued webhook event (async hook receiver, 2026-10-27).
 * The receiver INSERTs the hook_executions row, awaits THIS (request-bound,
 * full CPU — the whole point; see lib/domainEvents.js for why a detached
 * enqueue starves), then answers the sender. lib/hookDrain.drainOne claims and
 * runs the row from POST /process-hook-execution/:id; the 60 s cron drains
 * anything whose doorbell never landed. NEVER rejects (same contract as the
 * two above): a lost doorbell costs a cron tick, never the event.
 *
 * Task name he-t{tenant}-{id}: an execution row is rung ONCE — a BUSY re-queue rides the
 * cron, it does not ring again — and ids are never reused, so the ~1h
 * completed-name retention cannot swallow a legitimate second doorbell.
 *
 * @param {number} executionId  hook_executions.id (insertId of the fresh row)
 * @returns {Promise<boolean>}  true if a task was created — logging/tests
 *                              only; callers must not branch on it.
 */
async function enqueueHookExecutionDispatch(executionId) {
  return _enqueue({
    kind:       'hook_execution',
    tail:       String(executionId),
    path:       `/process-hook-execution/${executionId}`,
    dueMs:      Date.now(),
    label:      `hook execution ${executionId}`,
    deadlineMs: HOOK_DOORBELL_DEADLINE_MS,
  });
}

/**
 * RPC deadline for the hook doorbell. A WEBHOOK SENDER is waiting on this
 * call (the receiver awaits it before answering), and RingCentral counts an
 * answer slower than 3 s as a failure — ~10 min of those blacklists the
 * subscription. The row is already durable and the 60 s cron drains it, so
 * giving up on a slow Cloud Tasks costs latency, never the event: cap the
 * wait well inside the 3 s. The other two doorbells keep the 15 s default
 * (nobody waits on them). Measured healthy createTask on a warm channel:
 * ~50–150 ms.
 */
const HOOK_DOORBELL_DEADLINE_MS = 1500;

/**
 * Shared enqueue body. ONE code path for every doorbell — a copy-pasted
 * second one would diverge on the config gate, the never-rejects contract,
 * the projectId cache semantics, or the ALREADY_EXISTS handling, and the
 * divergence would only surface during an outage.
 */
async function _enqueue({ kind, tail, path, dueMs, label, deadlineMs = 15000 }) {
  try {
    // WHOSE task this is — read ONCE, here, before anything awaits, and used
    // for the name, the header, the URL and the key alike (see TENANCY in the
    // header). No ambient with one tenant in the registry: that tenant,
    // counted by lib/tenant's no-ambient tally. No ambient with two: nobody
    // can say whose row this is, so no task — the row rides its tenant's cron.
    const t = require('./tenant').ambientOrSoleOrNull('taskQueue:' + kind);
    if (!t) {
      if (!warnedNoTenant.has(kind)) {
        warnedNoTenant.add(kind);
        console.warn(`[taskQueue] no tenant in context for ${label} — no task created, the row rides the cron (enqueue from inside tenant.run)`);
      }
      return false;
    }
    const doorbellTenant = require('./doorbellTenant');
    const conf = resolveConfig(t);

    if (!conf.enabled) {
      if (!warnedOff.has(t.id)) {
        warnedOff.add(t.id);
        console.log('[taskQueue] cloud_tasks_enabled != 1 — accelerator off, work rides the 60s cron');
      }
      return false;
    }
    if (!conf.location || !conf.targetBase || !conf.apiKey) {
      if (!warnedOff.has(t.id)) {
        warnedOff.add(t.id);
        console.warn('[taskQueue] enabled but misconfigured (need CLOUD_TASKS_LOCATION + app_url/CLOUD_TASKS_TARGET_URL + internal_api_key) — accelerator off');
      }
      return false;
    }
    warnedOff.delete(t.id); // healthy again — re-arm this tenant's one-shot warning

    if (!client) {
      const { CloudTasksClient } = require('@google-cloud/tasks');
      client = new CloudTasksClient();
    }
    if (!projectIdPromise) {
      // Never cache a rejection: a single metadata-server blip must not kill
      // the accelerator for the life of the instance. On failure, null the
      // cache so the NEXT enqueue retries; this call still fails (caught
      // below → warn → work rides the cron).
      projectIdPromise = client.getProjectId().catch((err) => {
        projectIdPromise = null;
        throw err;
      });
    }
    const projectId = await projectIdPromise;

    const etaMs = Math.max(dueMs, Date.now()) + DISPATCH_BUFFER_MS;

    const url = String(conf.targetBase).replace(/\/+$/, '') + path;
    const parent = client.queuePath(projectId, conf.location, conf.queue);
    const task = {
      name: client.taskPath(projectId, conf.location, conf.queue, doorbellTenant.taskName(kind, t, tail)),
      scheduleTime: { seconds: Math.ceil(etaMs / 1000) },
      httpRequest: {
        httpMethod: 'POST',
        url,
        headers: { 'x-api-key': conf.apiKey, ...doorbellTenant.headersFor(t) },
      },
    };

    // Deadline: 15 s by default — it exists only to eventually free the
    // socket of a truly hung RPC, and the detached (CPU-throttled) callers
    // need the headroom (5 s was not comfortable at 20–45× slowdown). The
    // hook doorbell passes its own, short one (HOOK_DOORBELL_DEADLINE_MS): a
    // webhook sender is waiting on it. Boot-time warmup() (startup/init.js)
    // pays the expensive one-time client setup at full CPU so this per-item
    // call is a small request on a warm channel.
    await client.createTask({ parent, task }, { timeout: deadlineMs });
    console.log(`[taskQueue] enqueued dispatch for ${label} (eta ${new Date(etaMs).toISOString()})`);
    return true;
  } catch (err) {
    // gRPC 6 = ALREADY_EXISTS — the named task is already queued (or its name
    // is inside the post-execution retention window). Expected, silent.
    if (err && err.code === 6) return false;
    console.warn(`[taskQueue] enqueue failed for ${label} (falls back to the cron): ${err.message}`);
    return false;
  }
}

/**
 * Boot-time warmup — call once from startup/init.js. NEVER throws.
 *
 * WHY (review 2026-08-23; narrowed by split-phase 2026-08-24): hook-path
 * enqueues from phase 2 (http/internal_function targets + finalize) run in
 * detached post-response context, CPU-throttled.
 * A cold CloudTasksClient does its expensive one-time work there (ADC token
 * acquisition, HTTP/2 + TLS handshake to cloudtasks.googleapis.com — crypto,
 * not just socket I/O), which at 20–45× throttling risks eating the RPC
 * deadline and silently degrading every first enqueue per instance to cron
 * latency. Container boot runs at full CPU: pay the setup cost here, once.
 *
 * The warm RPC is getQueue — one cheap read that (a) establishes the TLS
 * channel and auth token, and (b) VALIDATES the config: a typo'd region or
 * queue name surfaces as one loud boot log line instead of a silent per-job
 * warn stream. Runs on env config alone (location set), independent of the
 * cloud_tasks_enabled flag — the flag can flip at runtime via settings, and
 * warming an unused client costs one metadata call + one read RPC.
 *
 * IAM nuance: getQueue needs cloudtasks.queues.get (roles/cloudtasks.viewer),
 * which roles/cloudtasks.enqueuer does NOT include. Under enqueuer-only IAM
 * the RPC returns PERMISSION_DENIED — but the channel and token are already
 * established by then, so the warmup still did its job; we log that state
 * distinctly and recommend granting viewer for the config validation.
 *
 * @returns {Promise<boolean>} channel warmed (true even under
 *   PERMISSION_DENIED — see above); false = unconfigured or unreachable.
 */
async function warmup() {
  try {
    const location = process.env.CLOUD_TASKS_LOCATION;
    if (!location) return false; // accelerator not configured on this deployment
    const queue = process.env.CLOUD_TASKS_QUEUE || 'yc-jobs';

    if (!client) {
      const { CloudTasksClient } = require('@google-cloud/tasks');
      client = new CloudTasksClient();
    }
    if (!projectIdPromise) {
      projectIdPromise = client.getProjectId().catch((err) => {
        projectIdPromise = null;
        throw err;
      });
    }
    const projectId = await projectIdPromise;

    await client.getQueue(
      { name: client.queuePath(projectId, location, queue) },
      { timeout: 15000 }
    );
    console.log(`[taskQueue] warm — queue ${queue} (${location}) reachable and exists`);
    return true;
  } catch (err) {
    if (err && err.code === 7) {
      // PERMISSION_DENIED — channel + token established; only the existence
      // check was refused. Enqueues (cloudtasks.tasks.create) may still work.
      console.log('[taskQueue] warm — channel established (grant roles/cloudtasks.viewer to also validate the queue at boot)');
      return true;
    }
    if (err && err.code === 5) {
      console.warn(`[taskQueue] warmup: queue NOT FOUND — check CLOUD_TASKS_LOCATION/CLOUD_TASKS_QUEUE (${err.message})`);
      return false;
    }
    console.warn(`[taskQueue] warmup failed (first enqueue per instance will cold-start): ${err.message}`);
    return false;
  }
}

/** Test hook — inject a fake client / reset module state between tests. */
function _test({ client: c, resetWarn } = {}) {
  if (c !== undefined) { client = c; projectIdPromise = null; }
  if (resetWarn) { warnedOff.clear(); warnedNoTenant.clear(); }
}

module.exports = {
  enqueueJobDispatch, enqueueDomainEventDispatch, enqueueHookExecutionDispatch,
  warmup, ACCEL_WINDOW_MS, DISPATCH_BUFFER_MS, HOOK_DOORBELL_DEADLINE_MS, _test,
};
