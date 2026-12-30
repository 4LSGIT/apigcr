// lib/platformDb.js
//
/**
 * The platform sink (tenancy P0, slice T2): the database that faults of the
 * APPLICATION are written to — a 5xx, an unhandled rejection, an uncaught
 * exception, a saturated guest-code lane. Those are the platform's to hear
 * about, whichever tenant's request tripped them, and two of them happen with
 * no request and no tenant ambient at all.
 *
 *   sinkOwner()    the tenant whose database IS the sink — THE ONE ANSWER
 *   platformDb()   the handle to pass to lib/alerting's alert(db, …):
 *                  tenantDb.getDb(sinkOwner())
 *   isSinkOwner(t) is `t` that tenant
 *
 * WHO OWNS THE SINK (tenancy R2a, R2c). One function says it, sinkOwner(),
 * and every question about the sink is asked of it — here (platformDb, owns,
 * about, raise) and at the sites that decide by tenant (lib/alerting.js,
 * lib/tickFanOut.js, startup/init.js). The control plane (`yc_master`) holds
 * no alert tables, so the sink is a tenant's database, one of two:
 *   - the environment-wired tenant's (lib/tenant.js implicit()) — the answer
 *     whenever env ALERT_SINK is not exactly `platform`: unset, blank or any
 *     other value. For 4LSG, exactly where these alerts have always landed;
 *   - the platform tenant's (lib/tenant.js platform(), id 1) — the answer
 *     while env ALERT_SINK is exactly `platform` AND that tenant can be
 *     written to at this moment: it is known to the registry, its row is
 *     'active' (a suspended tenant's sweep does not run, so nothing written
 *     there would be mailed) and lib/tenantDb hands out its main pool.
 * No site asks implicit() for a reason of the sink's:
 * tests/alertSinkOwner.sweep.test.js lists every implicit() and platform()
 * that is left and why. Resolved at CALL time, never at load: requiring this
 * file opens no pool, and a caller keeps neither the owner nor the handle
 * (the owner is asked again at each alert).
 *
 * THE SWITCH is read from the environment at each call, not once at load:
 * the value cannot change under a running service (Cloud Run replaces the
 * revision), and a value read per call is what a test can set without
 * loading this file again. A value that is neither unset, blank nor
 * `platform` (`Platform`, `1`, ` platform`) does NOT move the sink and is
 * said once per value in the process log.
 *
 * THE FALLBACK IS PERMANENT, and decided inside sinkOwner(). The platform
 * tenant's database login is a row of the registry, so a registry that
 * cannot be read — the very fault the sink must report — leaves no platform
 * handle: sinkOwner() then answers the wired tenant, and because the choice
 * is made THERE, platformDb(), owns(), about() and isSinkOwner() agree with
 * one another at every moment. A question asked while that choice is being
 * made (lib/tenantDb raising its own alert about the platform tenant's
 * credential) is answered the wired tenant. "Can be written to" is what can
 * be known without waiting: a handle that is handed out to a database that
 * does not answer is NOT a fallback here — that is what the wired tenant's
 * sweep watches for (lib/alerting.js, the sink watchdog).
 * A fallback is never silent. Each change is one line in the process log,
 * and ONE alert a day is written on the WIRED tenant's store
 * (alert_sink_fallback, a code and no text of any tenant's): a warning when
 * the fallback is first used, an error once this process has been falling
 * back for FALLBACK_ERROR_MS. Before the registry's first load there is no
 * platform tenant to know (this process has made one tenant object): that
 * state is told only once it has lasted FALLBACK_BOOT_GRACE_MS, so a boot is
 * not an alert and a registry that never loads is.
 *
 * THE THREE QUESTIONS a site asks, each with its own function:
 *   (a) which database is the operator's alert written into — platformDb()
 *       (and owns(handle): is this that handle);
 *   (b) is THIS tenant the sink's owner, so that an alert about its own work
 *       may carry the text there instead of a coded row — about(t).full,
 *       raise(), isSinkOwner(t);
 *   (c) is this the sink owner's own sweep or delivery, which does the
 *       operator's extras (the schema drift watch, the platform's last-resort
 *       slot) — isSinkOwner(owner).
 *
 * NOT THE SINK: wiredDb(). Four callers want the wired tenant's main pool for
 * a reason that does not move with the sink, and ask for it by that name so a
 * change of sinkOwner() cannot move them: server.js's bare call at load (the
 * wired pool module must be creatable or the boot stops), lib/healthProbe.js
 * (the process's default database, and ownsWired(handle)), lib/appBuild.js
 * (min_client_build is the operator's SETTING, a row of the wired tenant's
 * app_settings until the Platform settings move) and lib/operatorNotice.js
 * (a notice is sent as the wired tenant, through its handle, whenever the
 * wired tenant is the notices' operator — its noticeOwner(), tenancy R3).
 *
 * THE PLATFORM TENANT FOR ANOTHER DUTY: platformNow(). The operator's notices
 * (lib/operatorNotice.js, R3) move to the platform tenant behind a switch of
 * their own, env OPERATOR_NOTICES, on a day of their own. That file asks
 * "can the platform tenant be had at this moment" HERE, so the question has
 * one answer in the code: platformNow() is the test sinkOwner() makes
 * (whyNot) and nothing else — { who, db, why: null } when it can be
 * written to (`who` the platform tenant, `db` its handle),
 * { who: null, db: null, why: <code> } when it cannot. It
 * reads no switch and notes no fallback: the sink's stay sinkOwner()'s, the
 * notices' are that file's. It is not the sink and says nothing about it.
 *
 * WHAT THE SINK MAY BE TOLD (T8d-3). The sink is a tenant's database — its
 * owner's — so the TEXT of a fault met while working for any other
 * tenant never goes into it: a response body, a stack, a path, a user name
 * can each quote that firm's rows. Two helpers keep every caller to one rule:
 *
 *   about(t)   { full, tenantId } — `full` is true when the sink may carry the
 *              text: `t` is the sink's owner, or no tenant is known (null /
 *              undefined) while this process has made exactly one tenant
 *              object (lib/tenant.js soleOrNull — the count currentOrOnly
 *              uses: a second row counts from the moment it is read, in
 *              'provisioning' too) — the fault can then only be the
 *              platform's or the one tenant's, who owns the sink. Anything else — another registry
 *              tenant, an object that is not a registry tenant, or nobody
 *              while two tenants exist — is false: the sink gets a CODE.
 *              `tenantId` is a registry tenant's id, else null.
 *   raise(t, full, coded, { platformDb, getDb })
 *              about(t).full → alert(sink, full): ONE row, as before T8d-3.
 *              Otherwise alert(sink, coded) — the caller builds `coded` from
 *              codes and ids alone — and, when `t` is a registry tenant, the
 *              `full` alert is written to THAT tenant's own database through
 *              its own handle, best effort and not awaited (that database may
 *              be what is down); lib/alerting.js delivers it as that tenant.
 *              The model is lib/tickFanOut.js raiseTenantFailed. Never throws
 *              past a sink that cannot be resolved (the caller's try).
 *              When the text reaches NO database — nobody's fault with two
 *              tenants, an object that is not a registry tenant, a tenant
 *              whose handle cannot be had or whose write rejects — it is
 *              printed to the process log, so it is not lost. (An insert that
 *              fails INSIDE alert() is not seen here: alert() never rejects.)
 *   codeOf(err)  an error's `code` when it is shaped like one
 *              (/^[A-Z][A-Z0-9_]{1,59}$/ — ER_DUP_ENTRY, ECONNRESET), else an
 *              Error's class name (TypeError), else 'error' — never a
 *              message, and never a free-form `code` a provider filled in.
 *   owns(handle) is this the sink's own handle (handed out for the sink's
 *              owner)? For a module that is GIVEN the sink at boot and must
 *              not keep it: lib/guestCode.js asks platformDb() per alert.
 *
 * WHO USES THE SPLIT: lib/errorMiddleware.js raise5xx (both 5xx emitters; the
 * tenant is req.tenant, a property of the request and exact). server.js's two
 * process guards ask about() of the AMBIENT tenant and raise the coded alert
 * alone for another tenant, with no copy to that tenant's database: a guard's
 * ambient can be another request's (lib/tenant.js, THE OTHER HAZARD — an
 * exception thrown from a timer or socket callback; a promise REJECTED from
 * one, which is the context its rejection handler runs in), and a stack
 * written to the wrong firm's table is worse than one kept in the process
 * log, where it always is.
 *
 * NOT for a tenant's own data, and not a way around lib/tenantDb: a route or
 * a service that wants "the database" asks tenantDb for its tenant's. The
 * callers are an exact list (tests/tenantSpine.sweep.test.js): server.js's two
 * process guards, startup/init.js (its own boot alerts, and the switch that
 * turns lib/guestCode's alerts on), lib/responseObserver.js and
 * lib/errorMiddleware.js (a 5xx), the four callers of wiredDb() above, and
 * the modules that raise a platform fact of their own, ids and codes only:
 * since T7 lib/doorbellTenant.js (a task refused on the wrong tenant's host)
 * and lib/tickFanOut.js (a tick that could not fan out, a tenant whose pass
 * failed — the text of that failure goes to the tenant's own database), since
 * T8 lib/tenantRegistry.js, lib/tenantDb.js and lib/frontDoor.js,
 * lib/roGrants.js (what the read-only SQL account holds: table names and the
 * tenant's id, never a row or an account name), and since
 * T8d-3 lib/alerting.js (a tenant whose digest is held because its time zone
 * is not known; since R2a also whose sweep runs the operator's extras; since
 * R2c the wired tenant's sweep reads the sink's sweep heartbeat through this
 * handle, the one READ of the sink made from here) and
 * lib/guestCode.js (a saturated lane — asked for at each alert, never kept).
 */
'use strict';

const tenant = require('./tenant');
const tenantDb = require('./tenantDb');

const SINK_ENV = 'ALERT_SINK';
const SINK_PLATFORM = 'platform';
// How long this process falls back before the alert about it is an error (the alert convention: first a warning).
const FALLBACK_ERROR_MS = 15 * 60 * 1000;
// Before the registry's first load no platform tenant can be known: not told for this long (the header).
const FALLBACK_BOOT_GRACE_MS = 2 * 60 * 1000;
const REASON_SHAPE = /^[a-z][a-z0-9_]{1,39}$/;

let ownerForTest = null;   // test seam (_test): a function that answers in sinkOwner()'s place
let choosing = false;      // sinkOwner() is deciding: a question asked meanwhile is answered the wired tenant
let fallback = null;       // the fallback in use: { reason, since, level, day } — null while the switch's answer stands
let saidEnv = null;        // the last value of the switch that was said in the log as not understood

/** Is the switch set to the platform tenant? Read per call (the header); any other value is said once. */
function wantsPlatform() {
  const raw = process.env[SINK_ENV];
  if (raw === SINK_PLATFORM) return true;
  if (raw !== undefined && String(raw).trim() !== '' && raw !== saidEnv) {
    saidEnv = raw;
    console.error(`[platformDb] env ${SINK_ENV} is ${JSON.stringify(String(raw).slice(0, 40))}, not "${SINK_PLATFORM}": the alert sink stays the wired tenant's`);
  }
  return false;
}

/** Why `p`, the platform tenant or null, cannot be written to at this moment: a code, or null when it can. Never throws. */
function whyNot(p) {
  try {
    if (p === null) return 'no_platform_tenant';
    if (!tenant.active().includes(p)) return 'not_active';
    tenantDb.getDb(p);
    return null;
  } catch (e) {
    const reason = e && e.code === 'TENANT_DB_UNAVAILABLE' ? e.reason : null;
    return typeof reason === 'string' && REASON_SHAPE.test(reason) ? reason : 'no_handle';
  }
}

/** The alert about a fallback in use, on the WIRED tenant's store: codes only. Never throws. */
function tellFallback(reason, severity, day) {
  try {
    const { alert } = require('./alerting');   // lazy require (lib/alerting requires this file lazily too)
    const told = alert(wiredDb(), {
      source: 'app',
      kind: 'alert_sink_fallback',
      group_key: 'alert_sink:fallback',
      severity,
      title: 'The operator\'s alerts are being written here: the platform tenant\'s store cannot be had',
      message: `code ${reason}. Env ${SINK_ENV} is "${SINK_PLATFORM}", and the platform tenant's database cannot be written to from this process, so the operator's alerts are written on the wired tenant's store until it can. Nothing is lost; they are read and mailed from here meanwhile.`,
      context: { code: reason },
      dedup_key: `alert_sink:fallback:${severity}:${day}`,
    });
    if (told && typeof told.catch === 'function') told.catch(() => {});
  } catch (e) {
    console.error('[platformDb] the alert about the sink\'s fallback could not be raised:', codeOf(e));
  }
}

/** Keep what is known of the fallback (`reason`, or null: none), and say each change. See the header. */
function noteFallback(reason) {
  if (reason === null) {
    if (fallback !== null) console.log(`[platformDb] the alert sink is the platform tenant's again (it was the wired tenant's: ${fallback.reason})`);
    fallback = null;
    return;
  }
  const now = Date.now();
  if (fallback === null) {
    fallback = { reason, since: now, level: 0, day: null };
    // before the registry's first load this is every boot's state: a warning line there, an error line otherwise
    const say = reason === 'no_platform_tenant' && tenant.soleOrNull() !== null ? console.warn : console.error;
    say(`[platformDb] env ${SINK_ENV} is "${SINK_PLATFORM}" and the platform tenant's store cannot be had (${reason}): the alert sink is the wired tenant's`);
  } else if (fallback.reason !== reason) {
    console.error(`[platformDb] the alert sink is still the wired tenant's (${fallback.reason} → ${reason})`);
    fallback.reason = reason;
  }
  const lasted = now - fallback.since;
  if (reason === 'no_platform_tenant' && tenant.soleOrNull() !== null && lasted < FALLBACK_BOOT_GRACE_MS) return;   // no load yet
  const level = lasted >= FALLBACK_ERROR_MS ? 2 : 1;
  const day = new Date(now).toISOString().slice(0, 10);
  if (fallback.level >= level && fallback.day === day) return;
  fallback.level = level;
  fallback.day = day;
  tellFallback(reason, level === 2 ? 'error' : 'warning', day);
}

/** The platform tenant while it can be written to, else null — and the fallback is noted. */
function platformIfThere() {
  if (choosing) return null;
  choosing = true;
  try {
    const p = tenant.platform();
    const why = whyNot(p);
    noteFallback(why);
    return why === null ? p : null;
  } finally {
    choosing = false;
  }
}

/**
 * The platform tenant and its handle when it can be written to at this
 * moment, else why not — for a duty that is not the sink (the header, THE
 * PLATFORM TENANT FOR ANOTHER DUTY). The sink's own test; no switch is read
 * and no fallback is noted here. Never throws.
 */
function platformNow() {
  try {
    const p = tenant.platform();
    const why = whyNot(p);
    if (why === null) return { who: p, db: tenantDb.getDb(p), why: null };
    return { who: null, db: null, why };
  } catch (_) {
    return { who: null, db: null, why: 'no_handle' };
  }
}

/**
 * The tenant whose database is the operator's alert sink. See the header:
 * every question about the sink comes here, and its answer is asked for
 * again at each alert, never kept.
 */
function sinkOwner() {
  if (ownerForTest !== null) return ownerForTest();
  return (wantsPlatform() && platformIfThere()) || tenant.implicit();
}

/** Is `t` the tenant whose database is the sink? */
function isSinkOwner(t) {
  return t === sinkOwner();
}

function platformDb() {
  return tenantDb.getDb(sinkOwner());
}

/** Is `handle` the sink's own — one lib/tenantDb handed out for the sink's owner? (A handle to ask for again, not to keep.) */
function owns(handle) {
  return tenantDb.tenantOf(handle) === sinkOwner();
}

/** The environment-wired tenant's main pool, for the callers the header names (NOT THE SINK). Never the alert sink by this name. */
function wiredDb() {
  return tenantDb.getDb(tenant.implicit());
}

/** Is `handle` one lib/tenantDb handed out for the environment-wired tenant? */
function ownsWired(handle) {
  return tenantDb.tenantOf(handle) === tenant.implicit();
}

/** What the sink may be told of a fault met while working for `t`. See the header. */
function about(t) {
  if (isSinkOwner(t)) return { full: true, tenantId: t.id };
  if (t === null || t === undefined) return { full: tenant.soleOrNull() !== null, tenantId: null };
  return { full: false, tenantId: tenant.isTenant(t) ? t.id : null };
}

/** An error's code when it is shaped like one, else an Error's class name, else 'error'. Never its message. See the header. */
function codeOf(err) {
  try {
    const code = err && err.code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,59}$/.test(code)) return code;
    const name = err instanceof Error && err.constructor && err.constructor.name;
    if (typeof name === 'string' && /^(?:[A-Z][A-Za-z]{0,40})?Error$/.test(name)) return name;
  } catch (_) { /* a getter that throws: no code */ }
  return 'error';
}

/** The text of a fault that reaches no database: the process log has it. */
function lost(t, full, why) {
  try {
    console.error(`[platformDb] ${full.kind} (${tenant.isTenant(t) ? `tenant ${t.id}` : 'no tenant'}): its text is in no database (${why}) —\n${full.title}\n${full.message}`);
  } catch (_) { /* a log line never throws past here */ }
}

/**
 * One fault, told to whoever may read it. See the header.
 * @param {object|null} t     the tenant the fault was met for (a request's, never a guess)
 * @param {object} full       the alert with its text
 * @param {object} coded      the same fault as codes and ids — what the sink gets when it may not hold the text
 * @param {object} [seams]    platformDb: the sink's resolver; getDb: a tenant's own handle (tests: a second tenant has no pool)
 */
function raise(t, full, coded, { platformDb: sink = platformDb, getDb = tenantDb.getDb } = {}) {
  const { alert } = require('./alerting');   // lazy require (lib/alerting requires this file lazily too)
  if (about(t).full) { alert(sink(), full); return; }
  alert(sink(), coded);
  if (!tenant.isTenant(t)) { lost(t, full, 'nobody to write it for'); return; }   // nobody whose database the text could go to
  try {
    const own = alert(getDb(t), full);
    if (own && typeof own.catch === 'function') own.catch((e) => { console.error(`[platformDb] tenant ${t.id}'s own ${full.kind} alert failed:`, codeOf(e)); lost(t, full, 'its own write failed'); });
  } catch (e) {
    console.error(`[platformDb] tenant ${t.id}'s own ${full.kind} alert could not be written:`, codeOf(e));
    lost(t, full, 'its own database cannot be had');
  }
}

/**
 * Test seam, refused outside jest. sinkOwner: a function answering in
 * sinkOwner()'s place (a registry tenant), or null for the real answer.
 * reset: forget the fallback in use and the switch value last said.
 */
function _test({ sinkOwner: fn, reset } = {}) {
  if (process.env.JEST_WORKER_ID === undefined) throw new Error('platformDb._test is a test seam');
  if (fn !== undefined) {
    if (fn !== null && typeof fn !== 'function') throw new TypeError('platformDb._test: sinkOwner is a function or null');
    ownerForTest = fn;
  }
  if (reset) { fallback = null; saidEnv = null; }
}

module.exports = Object.freeze({ sinkOwner, isSinkOwner, platformDb, owns, wiredDb, ownsWired, platformNow, about, codeOf, raise, _test, FALLBACK_ERROR_MS, FALLBACK_BOOT_GRACE_MS });
