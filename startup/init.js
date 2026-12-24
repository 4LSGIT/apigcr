// startup/init.js
//
// Boot-time initialization hook, invoked once from server.js:
//   require("./startup/init")();
// It takes no pool (tenancy T2): what runs against a tenant's database runs
// once PER REGISTRY TENANT, inside that tenant's ambient, on the handle
// lib/tenantDb hands out for it; one tenant's failure does not stop the next
// and raises an alert on the platform sink (lib/platformDb.js).
//
// HISTORY: originally pre-warmed the legacy RingCentral token cache; that
// went away and this sat as a kept-alive no-op. It has a real job again:
//
// Cloud Tasks accelerator warmup (P1 follow-up, 2026-08-23). The enqueue
// call sites (lib/workflow_engine.scheduleResume, sequenceEngine
// scheduleStepJob) run in DETACHED post-response context on the hook path —
// routes/api.hooks.js responds, THEN executes the pipeline — i.e. under
// Cloud Run's request-based CPU throttling, the very condition the whole
// slice exists to dodge. A cold CloudTasksClient does its expensive one-time
// setup (ADC token, HTTP/2 + TLS to cloudtasks.googleapis.com) on the first
// createTask; doing that throttled at 20–45× risks eating the RPC deadline
// and silently degrading the first enqueue per instance to cron latency.
// Boot runs at full CPU — pay the setup cost here, once per instance.
//
// warmup() never throws, no-ops when CLOUD_TASKS_LOCATION is unset, and is
// deliberately NOT awaited: a slow metadata server must not delay serving.
//
// Custom-field column reconcile (custom-fields S3): brings the cf_ VIRTUAL
// columns in line with field_defs once per instance boot — the backstop for a
// post-mutation run that failed or was skipped. Also not awaited; the first
// query waits for the pool, an empty registry is a three-read no-op, and a
// sibling instance booting at the same moment just waits its turn on the
// named lock (services/fieldDefReconciler.js).

// Maintenance revisions (MAINTENANCE_MODE=1, lib/maintenance.js) boot
// differently: the hook spool's Cloud Tasks channel is warmed (and its queue
// state logged) because captured webhooks depend on it, and the custom-field
// reconcile is SKIPPED — it is DDL, the database is meant to be frozen, and
// such a revision is expected to hold the read-only DB user anyway.

/**
 * One tenant's boot step failed: say so on stderr AND raise an alert on the
 * platform sink — before T2 a step that threw rejected init, which reached IT
 * as an unhandled rejection; a log line alone would be a quieter boot than
 * that. Severity by the house convention: a dead-socket error on this, the
 * instance's first and only attempt, is a warning; anything else an error.
 * Never throws (alert() does not; a sink that cannot be resolved is logged).
 *
 * For a tenant OTHER than the implicit one the line and the alert carry the
 * step, the tenant id and the error's CODE (its constructor's name when it
 * has none) — never its message or stack: the platform sink is tenant 1's
 * database, and a database error's text names the other tenant's account
 * ("Access denied for user …") and can quote its data. Tenant 1's own alert
 * is what it always was.
 */
function stepFailed(label, t, err, platformDb) {
  if (t !== require('../lib/tenant').implicit()) return otherTenantStepFailed(label, t, err, platformDb);
  console.error(`[init] ${label} failed for tenant ${t.id} (${t.slug}):`, err && err.message);
  try {
    const transient = require('../lib/dbTransientRetry').isTransient(err);
    require('../lib/alerting').alert(platformDb(), {
      source: 'app',
      kind: 'boot_step_failed',
      group_key: `boot_step_failed:${label}:${t.id}`,
      severity: transient ? 'warning' : 'error',
      title: `Boot step "${label}" failed for tenant ${t.slug}`,
      message: (err && (err.stack || err.message)) || String(err),
      context: { step: label, tenant: { id: t.id, slug: t.slug }, transient },
    });
  } catch (e) {
    console.error(`[init] could not raise the alert for "${label}" (tenant ${t.id}):`, e && e.message);
  }
}

// lib/tenantDb.js's four reasons for "no database" — fixed words, the only part of an error's `reason` that is ever reported
const NO_DATABASE_REASONS = Object.freeze(['not_live', 'no_credentials', 'no_key', 'bad_credentials']);

function otherTenantStepFailed(label, t, err, platformDb) {
  const code = String((err && (err.code || (err.constructor && err.constructor.name))) || 'error');
  const reason = NO_DATABASE_REASONS.find((r) => err && err.reason === r) || null;
  console.error(`[init] ${label} failed for tenant ${t.id} (${code}${reason ? `: ${reason}` : ''})`);
  try {
    const transient = require('../lib/dbTransientRetry').isTransient(err);
    require('../lib/alerting').alert(platformDb(), {
      source: 'app',
      kind: 'boot_step_failed',
      group_key: `boot_step_failed:${label}:${t.id}`,
      severity: transient ? 'warning' : 'error',
      title: `Boot step "${label}" failed for tenant ${t.id}`,
      message: `code ${code}; step ${label}; tenant ${t.id}${reason ? `; reason ${reason}` : ''}`,
      context: reason ? { step: label, code, reason, tenant: { id: t.id }, transient } : { step: label, code, tenant: { id: t.id }, transient },
    });
  } catch (e) {
    console.error(`[init] could not raise the alert for "${label}" (tenant ${t.id}):`, e && e.code);
  }
}

/**
 * Run step(tenant) for every registry tenant, each inside its own ambient.
 * A throw — from a handle lookup or from the step — is reported (stepFailed)
 * and the loop goes on. A promise the step returns is not awaited (boot must
 * not wait on a database); its rejection is reported the same way.
 */
function forEachTenant(label, platformDb, step, only) {
  const tenant = require('../lib/tenant');
  for (const t of only || tenant.all()) {
    try {
      const out = tenant.run(t, () => step(t));
      if (out && typeof out.catch === 'function') {
        out.catch((err) => stepFailed(label, t, err, platformDb));
      }
    } catch (err) {
      stepFailed(label, t, err, platformDb);
    }
  }
}

// The five options are test seams (a second registry tenant has no pool
// without its credential rows, and no test may open a real one). A pool passed the old way is
// refused rather than ignored.
module.exports = async function init({
  getDb = require('../lib/tenantDb').getDb,
  getRoDb = require('../lib/tenantDb').getRoDb,
  getReportDb = require('../lib/tenantDb').getReportDb,
  platformDb = require('../lib/platformDb').platformDb,
  onAdded = require('../lib/tenantRegistry').onAdded,
  query,
} = {}) {
  if (typeof query === 'function') throw new TypeError('startup/init no longer takes a pool');
  // A tenant the registry adds AFTER this ran (lib/tenantRegistry.js: at boot
  // for the tenants of its first load, later on a refresh) gets the same
  // per-tenant steps, for itself only, each reported like the ones below — a
  // tenant that has no database yet fails its steps into alerts and the
  // process goes on. With MASTER_DATABASE unset nothing ever calls this.
  onAdded((t) => {
    forEachTenant('read-only and report pools', platformDb, (x) => { getRoDb(x); getReportDb(x); }, [t]);
    forEachTenant('storage provider read', platformDb, (x) =>
      require('../services/documentSourceService').refreshConfigured(getDb(x)), [t]);
    if (require('../lib/maintenance').isOn()) return;
    forEachTenant('custom-field reconcile', platformDb, (x) =>
      require('../services/fieldDefReconciler').scheduleReconcile(getDb(x), { trigger: 'boot' }), [t]);
  });
  // The read-only and report pools are CREATED here, at boot, for every
  // tenant — a require, no I/O. Before T2 routes/api.readonly.js and
  // services/reportService.js required them at load, and startup/dbReport's
  // boot line (least-privilege account, or the loud fallback to the broad
  // pool) is a documented check of a deploy (ref/plans.md): it must be in the
  // boot log, not wait for the first report. Maintenance revisions included,
  // as before.
  forEachTenant('read-only and report pools', platformDb, (t) => { getRoDb(t); getReportDb(t); });
  require('../lib/taskQueue').warmup();
  // Guest-code saturation alerts (lib/guestCode.js): the module never opens a
  // pool of its own, so the platform's sink is handed over here (an
  // application fault, not a tenant's — lib/platformDb.js). Synchronous, no I/O.
  require('../lib/guestCode').setAlertDb(platformDb());
  // D3e: which storage provider each firm's documents live in (app_settings
  // storage_provider) — read at boot, re-read when the row changes
  // (routes/api.appSettings.js). A read: it runs on a maintenance revision too.
  // Its cache in services/documentSourceService.js is one value per tenant,
  // set for the tenant of the handle passed here.
  forEachTenant('storage provider read', platformDb, (t) =>
    require('../services/documentSourceService').refreshConfigured(getDb(t)));
  if (require('../lib/maintenance').isOn()) {
    console.warn('[maintenance] MAINTENANCE_MODE=1 — every route answers 503 except POST /hooks/:slug, which captures to the hook spool');
    // warmup() never rejects by contract; the catch keeps a future regression
    // from becoming an unhandledRejection alert aimed at a frozen database.
    Promise.resolve(require('../lib/hookSpool').warmup()).catch(() => {});
    return;
  }
  forEachTenant('custom-field reconcile', platformDb, (t) =>
    require('../services/fieldDefReconciler').scheduleReconcile(getDb(t), { trigger: 'boot' }));
};

// ── Legacy RingCentral cleanup checklist (still pending) ──
// NOTE step 5 is SUPERSEDED: this file now hosts the Cloud Tasks warmup
// and must NOT be deleted. Step 3 and the SQL remain valid.
// # 1–2. DONE: the legacy service files are deleted — services/smsService.js
// #    and services/quoService.js 2026-10-28, services/ringcentralService.js
// #    2026-12-20 (nothing required it).

// # 3. After 1+ week of empty [LEGACY-RINGCENTRAL] traps in Cloud Run logs:
// rm routes/ringcentral.js

// # 4. DONE 2026-10-12 (mailbox-system slice S-PH): routes/internal/phoneTest.js
// #    deleted — last called 2026-05-09, and any staff JWT could send from any line.

// # 5. Drop startup/init.js and remove the require + invocation from your
// #    server entry point.
// rm startup/init.js



// -- Drop legacy app_settings rows (tokens + key now live in credentials)
// DELETE FROM app_settings WHERE `key` IN ('rc_token', 'quo_api_key');

// -- Contract the column once everything is stable:
// ALTER TABLE phone_lines MODIFY credential_id INT NOT NULL;