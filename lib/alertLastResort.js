// lib/alertLastResort.js
//
/**
 * Last-resort page — one POST to a webhook outside everything else we run,
 * for when a CRITICAL alert could be delivered by neither email nor SMS
 * (Fred, 2026-12-20). The main case is the database being down: the alert
 * email reads its recipients and sender from app_settings, the SMS fallback
 * reads its numbers and line from app_settings and its credential from
 * Connections, so a dead database silences both. This module therefore reads
 * NOTHING from the database — its whole configuration is one env var.
 *
 *   fire({ reason, tenantId? })  never throws; resolves { sent, skipped?, status? }
 *
 * Configuration: ALERT_LAST_RESORT_URL (env, read at call time; a platform-
 * level value — one receiver for the whole service, never per tenant, and not
 * an app_settings key). Unset or empty → inert (`skipped:'unset'`, logged
 * once per process). It must parse with `new URL` and be `https:` — anything
 * else is refused (`skipped:'bad_url'`). The receiving flow must notify by a
 * channel that is NOT our mailbox and NOT RingCentral, or it fails with them.
 *
 * Body: a FIXED, small JSON with NO alert content — alerts quote client data
 * and the receiver is a third party. Exactly BODY_KEYS:
 *   { source:'yisracase', event:'critical_alert_undelivered',
 *     reason: one of REASONS, at: ISO UTC, revision: K_REVISION | null,
 *     commit: lib/appBuild's commit | null, test: reason === 'test' }
 * An unknown reason is refused (`skipped:'bad_reason'`) rather than sent:
 * the reason is the only field a caller chooses, and the closed set is what
 * keeps content out of it.
 *
 * Transport: POST, application/json, redirect:'error' (a redirect could carry
 * the request to a host nobody chose), bounded by FIRE_TIMEOUT_MS. The
 * response body is never read; a 2xx is `sent:true`.
 *
 * Rate limit, per PROCESS (each Cloud Run instance keeps its own): at most one
 * real request per RATE_LIMIT_MS — a dead database turns every request into a
 * critical alert. The window starts when a request is MADE, answered or not
 * (a receiver that is down is not retried in a loop). A suppressed call is
 * `skipped:'rate_limited'`. A test fire (reason 'test') bypasses the limit
 * and does not start the window.
 *
 * ONE SLOT PER TENANT, AND THE PLATFORM'S OWN (T8d-3). The receiver is the
 * platform's — the operator's pager. A call with no `tenantId` uses the
 * platform's slot: the implicit tenant's criticals and the platform's own
 * (an uncaught exception), which is every call while there is one tenant. A
 * call that names a `tenantId` (lib/alerting.js passes the id of any OTHER
 * tenant whose own critical neither its email nor its SMS delivered) uses
 * THAT tenant's slot and never the platform's: a firm with no alert
 * recipients, or whose database is down, pages the operator at most once per
 * window and cannot spend the slot the platform's own criticals need — nor
 * another firm's. The page is still sent (a firm whose criticals reach nobody
 * is the operator's to know), with the same body: the tenant's id is in the
 * log line, never in the request. `tenantId` must be a positive safe integer;
 * anything else is refused (`skipped:'bad_tenant'`) rather than counted
 * against the platform's slot.
 *
 * Logs: one line per outcome, carrying the HTTP status or an error CODE —
 * never the URL, any part of it, an error message (DNS errors quote the
 * hostname) or the response body.
 *
 * Callers: lib/alerting.js alert() (critical only — see its header; it names
 * the tenant for every owner of the alert's handle but the implicit one).
 * Operator test fire: scripts/alertLastResortTest.js.
 */

'use strict';

const FIRE_TIMEOUT_MS = 5000;
const RATE_LIMIT_MS = 15 * 60 * 1000;
const REASONS = Object.freeze(['email_and_sms_failed', 'delivery_path_threw', 'test']);
const BODY_KEYS = Object.freeze(['source', 'event', 'reason', 'at', 'revision', 'commit', 'test']);
const TAG = '[alert-last-resort]';

let lastSentAt = null;      // ms of the last REAL (non-test) request made on the PLATFORM's slot
const tenantSentAt = new Map();   // tenant id → the same, for that tenant's own slot (one entry per tenant)
let unsetLogged = false;

function _commit() {
  try { return require('./appBuild').commit || null; } catch (_) { return null; }
}

/** The exact body a fire sends. No caller-supplied text reaches it but `reason`. */
function buildBody(reason, nowMs) {
  return {
    source: 'yisracase',
    event: 'critical_alert_undelivered',
    reason,
    at: new Date(nowMs).toISOString(),
    revision: process.env.K_REVISION || null,
    commit: _commit(),
    test: reason === 'test',
  };
}

/** The configured target, read now: { state: 'ok' | 'unset' | 'bad_url', url? }. */
function _target() {
  const raw = String(process.env.ALERT_LAST_RESORT_URL || '').trim();
  if (!raw) return { state: 'unset' };
  let url;
  try { url = new URL(raw); } catch (_) { return { state: 'bad_url' }; }
  return url.protocol === 'https:' ? { state: 'ok', url } : { state: 'bad_url' };
}

/** 'ok' | 'unset' | 'bad_url' — for the operator script's dry run; never the URL. */
function configState() {
  return _target().state;
}

/** An error CODE only — never a message (DNS / TLS messages quote the host). */
function _errCode(err) {
  if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) return 'timeout';
  const raw = (err && err.cause && err.cause.code) || (err && err.code) || 'fetch_failed';
  const s = String(raw);
  return /^[A-Za-z0-9_]{1,40}$/.test(s) ? s : 'fetch_failed';
}

/**
 * @param {{ reason: string, tenantId?: number }} o   tenantId: the id of a tenant other than the implicit one — its own slot
 * @param {object} [deps]  test seam: { fetch, now, timeoutMs }
 */
async function fire(o = {}, deps = {}) {
  try {
    const reason = o && o.reason;
    if (!REASONS.includes(reason)) {
      console.error(`${TAG} refused: unknown reason`);
      return { sent: false, skipped: 'bad_reason' };
    }
    const named = o.tenantId !== undefined && o.tenantId !== null;
    if (named && !(Number.isSafeInteger(o.tenantId) && o.tenantId > 0)) {
      console.error(`${TAG} refused: not a tenant id`);
      return { sent: false, skipped: 'bad_tenant' };
    }
    const slot = named ? o.tenantId : null;                   // null = the platform's
    const who = named ? ` (tenant ${slot})` : '';
    const { state, url } = _target();
    if (state === 'unset') {
      if (!unsetLogged) {
        unsetLogged = true;
        console.warn(`${TAG} ALERT_LAST_RESORT_URL is not set — inert`);
      }
      return { sent: false, skipped: 'unset' };
    }
    if (state === 'bad_url') {
      console.error(`${TAG} refused: ALERT_LAST_RESORT_URL is not an https URL`);
      return { sent: false, skipped: 'bad_url' };
    }

    const now = typeof deps.now === 'function' ? deps.now : Date.now;
    const t = now();
    const isTest = reason === 'test';
    const last = slot === null ? lastSentAt : (tenantSentAt.has(slot) ? tenantSentAt.get(slot) : null);
    if (!isTest && last != null && t - last >= 0 && t - last < RATE_LIMIT_MS) {
      console.warn(`${TAG} rate limited (one per ${RATE_LIMIT_MS / 60000} min per process): ${reason}${who}`);
      return { sent: false, skipped: 'rate_limited' };
    }
    if (!isTest) { if (slot === null) lastSentAt = t; else tenantSentAt.set(slot, t); }

    const doFetch = typeof deps.fetch === 'function' ? deps.fetch : globalThis.fetch;
    const timeoutMs = Number.isFinite(deps.timeoutMs) ? deps.timeoutMs : FIRE_TIMEOUT_MS;
    let res;
    try {
      res = await doFetch(url.href, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(buildBody(reason, t)),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const code = _errCode(err);
      console.error(`${TAG} ${reason}${who}: failed code=${code}`);
      return { sent: false, code };
    }
    const status = Number(res && res.status) || 0;
    try { if (res && res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {}); } catch (_) { /* never read */ }
    const ok = status >= 200 && status < 300;
    console[ok ? 'log' : 'error'](`${TAG} ${reason}${who}: ${ok ? 'sent' : 'failed'} status=${status}`);
    return { sent: ok, status };
  } catch (err) {
    // Unreachable by design; the contract is "never throws" regardless.
    console.error(`${TAG} failed code=internal`);
    return { sent: false, code: 'internal' };
  }
}

/** Test seam: forget the rate-limit window and the once-per-process log. */
function _resetForTests() {
  lastSentAt = null;
  tenantSentAt.clear();
  unsetLogged = false;
}

module.exports = {
  fire, buildBody, configState,
  FIRE_TIMEOUT_MS, RATE_LIMIT_MS, REASONS, BODY_KEYS,
  _resetForTests,
};
