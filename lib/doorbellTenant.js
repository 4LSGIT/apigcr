// lib/doorbellTenant.js
//
/**
 * Whose doorbell is it (tenancy P0, slice T7).
 *
 * A Cloud Task this app creates — the three doorbells of lib/taskQueue.js and
 * the maintenance spool of lib/hookSpool.js — names a ROW BY ID, and ids
 * collide across tenant databases: job 41 exists in every one of them. The
 * task is delivered to a host, and the host SELECTS the tenant (server.js),
 * so a task that reached the wrong host would run the wrong firm's row 41.
 * Two things stop that, and this module owns both:
 *
 *   the task NAME carries the tenant   d-t<tenant>-<job>-<due>, de-t<tenant>-<id>,
 *                                      he-t<tenant>-<id>, hs-t<tenant>-<spool id>
 *     Cloud Tasks dedupes names per QUEUE, and every tenant shares the queue:
 *     without the tenant in it, tenant 2's de-41 would be refused as a
 *     duplicate of tenant 1's and its event would wait for the cron.
 *
 *   the task carries a HEADER naming the tenant   x-yc-task-tenant: <tenant id>
 *     and the handler compares it with the tenant its host selected, before
 *     it touches a row. The header never selects anything — it can only
 *     refuse.
 *       equal      the handler goes on as before
 *       different  no row is touched; the answer is 200 (Cloud Tasks retries
 *                  anything else, and a retry can never succeed) with a body
 *                  that says so, and ONE alert is raised on the platform sink,
 *                  grouped by the kind of task — not one per task
 *       absent     a task created before this slice. Accepted on the implicit
 *                  tenant only (every task from before a second tenant existed
 *                  is the implicit tenant's); on any other tenant it is
 *                  "different". No date ends this: an old task on the paused
 *                  spool queue may be delivered weeks later (31-day lifetime).
 *       malformed  anything present that is not a tenant id is "different".
 *
 * The handlers do not compare by hand: each calls refused(req, res, kind) and
 * returns when it answers true (tests/doorbellTenant.sweep.test.js pins the
 * list of handlers and that no other file reads the header).
 *
 * The four of them sit behind lib/auth.jwtOrApiKey, so a caller that reaches
 * this check already holds a key or a staff token OF THE HOST'S TENANT; a
 * staff member running one by hand sends no header and is judged as "absent".
 */
'use strict';

const tenants = require('./tenant');
const tokenTenant = require('./tokenTenant');

/** Request header carrying the registry id of the tenant that created the task. */
const HEADER = 'x-yc-task-tenant';

/** Task kinds → the name prefix each has always had. */
const KINDS = Object.freeze({ job: 'd', domain_event: 'de', hook_execution: 'he', hook_spool: 'hs' });

const ID_RE = /^[1-9][0-9]{0,15}$/;

/**
 * The tenant the request's host selected (server.js sets it on every request).
 * Present: a registry tenant, or null — anything else is refused. ABSENT can
 * only be a route mounted without server.js, i.e. a test: under jest, while
 * the registry holds one tenant, that is the implicit tenant; anywhere else
 * it is null and the task is refused. That rule is lib/tokenTenant.js's and
 * is asked of it — the jest allowance lives in one place.
 */
function hostTenant(req) {
  return tokenTenant.ofHolder(req);
}

function kindPrefix(kind) {
  const p = Object.prototype.hasOwnProperty.call(KINDS, kind) ? KINDS[kind] : null;
  if (!p) throw new TypeError(`doorbellTenant: unknown task kind "${kind}"`);
  return p;
}

function mustBeTenant(tenant, what) {
  if (!tenants.isTenant(tenant)) throw new TypeError(`doorbellTenant.${what}: not a tenant from the registry`);
}

/**
 * The Cloud Tasks task id for one piece of work of one tenant.
 * @param {string} kind    a key of KINDS
 * @param {object} tenant  a registry tenant
 * @param {string|number} rest  what the name ended in before T7 (`41-1766220000000`, `41`, a spool id)
 */
function taskName(kind, tenant, rest) {
  const prefix = kindPrefix(kind);
  mustBeTenant(tenant, 'taskName');
  const tail = String(rest);
  if (!/^[A-Za-z0-9_-]+$/.test(tail)) throw new TypeError('doorbellTenant.taskName: the tail must be letters, digits, - or _');
  return `${prefix}-t${tenant.id}-${tail}`;
}

/** The header to put on the task's HTTP request: { 'x-yc-task-tenant': '<id>' }. */
function headersFor(tenant) {
  mustBeTenant(tenant, 'headersFor');
  return { [HEADER]: String(tenant.id) };
}

/**
 * Judge a delivered task against the tenant its host selected.
 * @returns {{ok: true, legacy: boolean} | {ok: false, claimed: string, reason: string}}
 */
function judge(req) {
  const here = hostTenant(req);
  if (!here) return { ok: false, claimed: 'unknown', reason: 'no_request_tenant' };
  const raw = req.headers ? req.headers[HEADER] : undefined;
  if (raw === undefined) {
    return here === tenants.implicit()
      ? { ok: true, legacy: true }
      : { ok: false, claimed: 'none', reason: 'absent_on_named_tenant' };
  }
  // A header sent twice reaches node joined with ", " — not an id, so refused.
  if (typeof raw !== 'string' || !ID_RE.test(raw)) return { ok: false, claimed: 'invalid', reason: 'malformed' };
  if (Number(raw) !== here.id) return { ok: false, claimed: raw, reason: 'other_tenant' };
  return { ok: true, legacy: false };
}

/** A spooled event's id as the log line and the alert name it — the body is the sender's, so only id characters are kept. */
function spoolRef(req) {
  const id = req && req.body && typeof req.body.spool_id === 'string' ? req.body.spool_id : '';
  return id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'unknown';
}

/**
 * A refused hook_spool task is answered 2xx, so Cloud Tasks deletes it — and
 * the task body is the only copy of the event (lib/hookSpool.js stores no
 * row). THIS LOG LINE IS THEN THE LAST COPY OF THE PAYLOAD, exactly as the
 * dropped_no_hook line of routes/internal/hookReplay.js is. Never throws.
 */
function keepSpoolPayload(req) {
  let payload;
  try { payload = JSON.stringify(req && req.body !== undefined ? req.body : null); }
  catch (_) { payload = '[unserializable]'; }
  try { console.error(`[doorbellTenant] REFUSED spooled event ${spoolRef(req)}: delivered to another tenant's host, nothing ran. PAYLOAD ${payload}`); }
  catch (_) { /* a log that cannot be written must not turn the answer into a retry */ }
}

/** Raise the one alert a refused task gets. Never throws. */
function raise(req, kind, verdict) {
  try {
    const here = hostTenant(req);
    const hereId = here ? here.id : null;
    require('./alerting').alert(require('./platformDb').platformDb(), {
      source: 'app',
      kind: 'task_tenant_mismatch',
      group_key: `task_tenant_mismatch:${kind}`,
      severity: 'error',
      title: `A ${kind} task reached the wrong tenant's host and was refused`,
      message:
        `A Cloud Task of kind "${kind}" for tenant ${verdict.claimed} was delivered to a host that belongs to tenant ${hereId === null ? 'unknown' : hereId} ` +
        `(${verdict.reason}). No row was touched and the task was answered 200 so it is not retried; ` +
        (kind === 'hook_spool'
          ? `the task was the ONLY copy of that event and Cloud Tasks has deleted it — nothing will pick it up. Its payload is in the Cloud Run log: search for "REFUSED spooled event ${spoolRef(req)}". `
          : 'the row it was for is picked up by its own tenant\'s next tick. ') +
        'Check the tenant\'s app_url and CLOUD_TASKS_TARGET_URL (lib/taskQueue.js header).',
      context: { task_kind: kind, reason: verdict.reason, task_tenant: verdict.claimed, host_tenant: hereId, path: (req && req.path) || null },
    });
  } catch (e) {
    console.error('[doorbellTenant] could not raise the mismatch alert:', e && e.message);
  }
}

/**
 * The handlers' one call. True = this task is not this tenant's: the answer
 * has been sent (200, no row touched) and the handler must return at once.
 * False = go on.
 */
function refused(req, res, kind) {
  kindPrefix(kind);
  const verdict = judge(req);
  if (verdict.ok) return false;
  const here = hostTenant(req);
  const hereId = here ? here.id : 'unknown';
  console.warn(`[doorbellTenant] ${kind} task of tenant ${verdict.claimed} on tenant ${hereId} (${verdict.reason}) — refused, no row touched`);
  if (kind === 'hook_spool') keepSpoolPayload(req);   // before the 200 that makes Cloud Tasks delete the task
  raise(req, kind, verdict);
  res.status(200).json({ processed: 0, results: [], refused: 'task_tenant_mismatch', reason: verdict.reason });
  return true;
}

module.exports = Object.freeze({ HEADER, KINDS, taskName, headersFor, hostTenant, judge, refused });
