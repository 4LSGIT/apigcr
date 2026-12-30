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
//
// A tenant's settings before its steps (tenancy T8d-3). The implicit tenant's
// steps run at once, as they always did — it has env to fall back on. For any
// OTHER tenant a step first takes the tenant's handle (a tenant with no
// database fails with that code and its fixed reason), then awaits
// firmConfig.loadedWithin(t) (bounded), and only then runs; a tenant whose
// settings cannot be read has that step SKIPPED and reported like any failed
// step — boot_step_failed, code TENANT_SETTINGS_NOT_LOADED, no text. Three
// steps do NOT wait (BEFORE_SETTINGS), because none of them reads a firmConfig
// value, directly or through a callee: the creation of the read-only and
// report pools (no tenant code at all; its boot line and its credential
// faults belong in the boot log whatever the settings do), the read-only
// grants (lib/roGrants.js: grants and information_schema only), and the storage
// provider read (services/documentSourceService.refreshConfigured reads its
// one row itself, through settingsService.getSetting on the handle it is
// given — and a skip would leave that tenant on the default provider on this
// instance until a restart). The custom-field reconcile and the spool warmup
// wait. A reconcile skipped here is not run again by this instance: the next
// field-definition change for that tenant, or the next instance to boot,
// reconciles (ref/plans.md).

const RO_GRANTS = 'read-only grants';

/** A failure that goes away by itself: a dead socket; for the grants step a lock not had in time too (it looks again before a query). */
const passes = (label, err) => require('../lib/dbTransientRetry').isTransient(err) || (label === RO_GRANTS && require('../lib/roGrants').passing(err));

/**
 * One tenant's boot step failed: say so on stderr AND raise an alert on the
 * platform sink — before T2 a step that threw rejected init, which reached IT
 * as an unhandled rejection; a log line alone would be a quieter boot than
 * that. Severity by the house convention: a dead-socket error on this, the
 * instance's first and only attempt, is a warning; anything else an error.
 * Never throws (alert() does not; a sink that cannot be resolved is logged).
 *
 * For a tenant OTHER than the sink's owner (lib/platformDb.js sinkOwner —
 * today the implicit tenant) the line and the alert carry the
 * step, the tenant id and the error's CODE (its constructor's name when it
 * has none) — never its message or stack: the platform sink is its owner's
 * database, and a database error's text names the other tenant's account
 * ("Access denied for user …") and can quote its data. The owner's own alert
 * is what it always was.
 */
function stepFailed(label, t, err, platformDb) {
  if (!require('../lib/platformDb').isSinkOwner(t)) return otherTenantStepFailed(label, t, err, platformDb);
  console.error(`[init] ${label} failed for tenant ${t.id} (${t.slug}):`, err && err.message);
  try {
    const transient = passes(label, err);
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
    // a step skipped for settings that timed out or died on a socket is transient by lib/firmConfig's own word
    const transient = passes(label, err) || (code === 'TENANT_SETTINGS_NOT_LOADED' && err.transient === true);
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

// The steps that do NOT wait for a tenant's settings (header), by label — a
// step's label is its identity everywhere else too (its alert, its log line).
const BEFORE_SETTINGS = Object.freeze(['read-only and report pools', 'storage provider read', RO_GRANTS]);

/** Another tenant's step: its handle, its settings (bounded — throws TENANT_SETTINGS_NOT_LOADED), then the step. */
async function settingsThen(t, step, getDb) {
  getDb(t);
  await require('../lib/firmConfig').loadedWithin(t);
  return step(t);
}

/**
 * Run step(tenant) for every registry tenant, each inside its own ambient.
 * A throw — from a handle lookup or from the step — is reported (stepFailed)
 * and the loop goes on. A promise the step returns is not awaited (boot must
 * not wait on a database); its rejection is reported the same way.
 *
 * The implicit tenant's step is called at once. Any other tenant's goes
 * through settingsThen() — unless the step is one of BEFORE_SETTINGS.
 * init() binds `getDb` once and calls this as forEachTenant(label, …).
 */
function eachTenant(getDb, label, platformDb, step, only) {
  const tenant = require('../lib/tenant');
  const waits = !BEFORE_SETTINGS.includes(label);
  for (const t of only || tenant.all()) {
    try {
      const out = tenant.run(t, waits && t !== tenant.implicit() ? () => settingsThen(t, step, getDb) : () => step(t));
      if (out && typeof out.catch === 'function') {
        out.catch((err) => stepFailed(label, t, err, platformDb));
      }
    } catch (err) {
      stepFailed(label, t, err, platformDb);
    }
  }
}

/**
 * One tenant's spool warmup on a maintenance revision with MORE THAN ONE
 * tenant, called inside that tenant's ambient: lib/hookSpool.js warmup()
 * reads its config through the ambient reader and its own log lines name no
 * tenant, so the answer is logged here with the tenant's id.
 */
async function spoolWarmup(t) {
  const state = await require('../lib/hookSpool').warmup();
  console.log(`[init] hook spool warmup for tenant ${t.id}: ${state}`);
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
  const forEachTenant = (label, sink, step, only) => eachTenant(getDb, label, sink, step, only);
  // A tenant the registry adds AFTER this ran (lib/tenantRegistry.js: at boot
  // for the tenants of its first load, later on a refresh) gets the same
  // per-tenant steps, for itself only, each reported like the ones below — a
  // tenant that has no database yet fails its steps into alerts and the
  // process goes on. With MASTER_DATABASE unset nothing ever calls this.
  onAdded((t) => {
    forEachTenant('read-only and report pools', platformDb, (x) => { getRoDb(x); getReportDb(x); }, [t]);
    forEachTenant('storage provider read', platformDb, (x) =>
      require('../services/documentSourceService').refreshConfigured(getDb(x)), [t]);
    // a maintenance revision: this tenant's spool warmup (as the boot below does for the tenants it knows), no reconcile, no grants
    const frozen = require('../lib/maintenance').isOn();
    if (frozen) {
      forEachTenant('hook spool warmup', platformDb, spoolWarmup, [t]);
      return;
    }
    forEachTenant('custom-field reconcile', platformDb, (x) =>
      require('../services/fieldDefReconciler').scheduleReconcile(getDb(x), { trigger: 'boot' }), [t]);
    forEachTenant(RO_GRANTS, platformDb, (x) =>
      require('../lib/roGrants').reconcile(getDb(x), getRoDb(x)), [t]);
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
    if (require('../lib/tenant').all().length === 1) {
      // warmup() never rejects by contract; the catch keeps a future regression
      // from becoming an unhandledRejection alert aimed at a frozen database.
      Promise.resolve(require('../lib/hookSpool').warmup()).catch(() => {});
      return;
    }
    // More than one tenant: the spool's URL and key are each tenant's own
    // rows, so the warmup runs once per tenant, inside its ambient and after
    // its settings (a tenant the registry adds later gets the same from the
    // hook above).
    forEachTenant('hook spool warmup', platformDb, spoolWarmup);
    return;
  }
  forEachTenant('custom-field reconcile', platformDb, (t) =>
    require('../services/fieldDefReconciler').scheduleReconcile(getDb(t), { trigger: 'boot' }));
  // The read-only SQL account reads table by table (lib/roGrants.js): a table a
  // migration added is granted here, so no root step follows a migration. An
  // account that holds more than it should, or a refused GRANT, rejects — and is
  // reported like any boot step. Not on a maintenance revision: a GRANT is a write.
  forEachTenant(RO_GRANTS, platformDb, (t) =>
    require('../lib/roGrants').reconcile(getDb(t), getRoDb(t)));
};

// ── Legacy RingCentral cleanup checklist (what is left) ──
// NOTE step 5 is SUPERSEDED: this file now hosts the Cloud Tasks warmup
// and must NOT be deleted. The SQL below remains valid.
// # 1–3. DONE: services/smsService.js and services/quoService.js deleted
// #    2026-10-28, services/ringcentralService.js 2026-12-20 (nothing
// #    required it), routes/ringcentral.js 2026-12-24 (legacy_route_log
// #    never recorded a /ringcentral/* hit; the RINGCENTRAL_* env vars are
// #    unread and can come off the service — ref/INFRA_GCP.md).
// # 4. DONE 2026-10-12 (mailbox-system slice S-PH): routes/internal/phoneTest.js
// #    deleted — last called 2026-05-09, and any staff JWT could send from any line.
// # 5. SUPERSEDED (above): startup/init.js stays.

// -- Drop legacy app_settings rows (tokens + key now live in credentials)
// DELETE FROM app_settings WHERE `key` IN ('rc_token', 'quo_api_key');

// -- Contract the column once everything is stable:
// ALTER TABLE phone_lines MODIFY credential_id INT NOT NULL;