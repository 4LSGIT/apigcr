// lib/firmTime.js
//
/**
 * The firm's time zone — firmTz() — for the tenant the running code works for.
 * (tenancy T8d-2; the tenant spine is lib/tenant.js, the cache lib/firmConfig.js)
 *
 * WHY THIS EXISTS
 *   The zone was env FIRM_TIMEZONE, read into module-scope constants at load.
 *   With a database per tenant a second firm would have been given the first
 *   firm's zone everywhere: appointment times, reminders, digests, "today".
 *   The zone is a tenant's value, so it is read AT THE POINT OF USE:
 *
 *     const { firmTz } = require('../lib/firmTime');
 *     DateTime.now().setZone(firmTz())
 *
 *   Never keep its answer in a module-scope constant, and never destructure
 *   it into one at load: both freeze one tenant's zone for the whole process.
 *
 * WHOSE ZONE
 *   firmTz() answers for the AMBIENT tenant; with no ambient, for the
 *   registry's only tenant while there is exactly one, else it throws
 *   NO_TENANT — tenant.currentOrOnly, reached through firmConfig.rowState, so
 *   exactly cfg()'s rule. firmTzFor(t) answers for a tenant the caller names.
 *
 * SOURCE ORDER
 *   1. the tenant's app_settings row `firm_timezone`, when it is a valid zone
 *   2. THE IMPLICIT TENANT ONLY: env FIRM_TIMEZONE, when it is a valid zone
 *   3. THE IMPLICIT TENANT ONLY: DEFAULT_ZONE — the literal every site
 *      defaulted to before this module
 *   For ANY OTHER tenant there is no 2 and no 3 — never the first firm's
 *   zone, never UTC. It throws a coded error instead:
 *     FIRM_TZ_NOT_LOADED  its settings have not been read from its database
 *                         yet (a cold instance, a tenant just added) — nothing
 *                         is known, so nothing is answered. Transient.
 *     FIRM_TZ_UNSET       they have been read and hold no valid zone.
 *                         Provisioning seeds the row; this is a setup fault.
 *   Both errors carry `tenantId` and never the row's text.
 *
 * VALID means a zone BOTH Luxon and Intl.DateTimeFormat accept (isValidZone):
 *   the call sites use both, and Intl THROWS on a zone it does not know where
 *   Luxon returns an invalid DateTime. A value that is not valid is treated
 *   as absent (logged once per value), because the row can be written from
 *   the SU console, which validates nothing.
 *
 * WHEN A CHANGE TAKES EFFECT
 *   firmConfig's cache rules, nothing added: the instance that served the
 *   edit after invalidate(), every other within its TTL (60 s); a failed
 *   refresh keeps the last known value. Nothing here remembers a tenant's
 *   zone — only which zone STRINGS are valid.
 *
 * WHAT A JOB PATH MUST DO
 *   Whatever enters a tenant other than the implicit one awaits that tenant's
 *   settings before it reaches a firmTz() call, or the first run after a cold
 *   start throws FIRM_TZ_NOT_LOADED. The entries that exist do (lib/firmConfig.js,
 *   LOADED BEFORE A TENANT'S CODE RUNS): the request entry (lib/frontDoor.js
 *   tenantEntry — firmConfig.ensureLoaded(t), else 503), and the tick fan-out
 *   (lib/tickFanOut.js), the boot steps and a tenant the registry adds later
 *   (startup/init.js) — firmConfig.loadedWithin(t), which skips a tenant whose
 *   settings cannot be read (TENANT_SETTINGS_NOT_LOADED) instead of running
 *   it. A NEW way into a tenant — a queue handler that does not arrive
 *   through the request entry, a timer — must do the same.
 *
 * The implicit tenant with no row behaves exactly as the env read did.
 */
'use strict';

const { IANAZone } = require('luxon');
const firmConfig = require('./firmConfig');

const KEY = 'firm_timezone';
const DEFAULT_ZONE = 'America/Detroit';

// zone string → is it valid. Bounded: the strings come from config, so there
// are a handful; past the cap a string is checked each time instead of kept.
const MAX_KNOWN = 64;
const known = new Map();

/** True for a zone name that Luxon AND Intl.DateTimeFormat both accept. */
function isValidZone(zone) {
  if (typeof zone !== 'string' || zone === '') return false;   // a padded name is refused by both libraries below
  const seen = known.get(zone);
  if (seen !== undefined) return seen;
  let ok = false;
  try {
    ok = IANAZone.isValidZone(zone);
    if (ok) new Intl.DateTimeFormat('en-US', { timeZone: zone });   // throws RangeError on a zone it does not know
  } catch (_) {
    ok = false;
  }
  if (known.size < MAX_KNOWN) {
    known.set(zone, ok);
    if (!ok) console.error('[firmTime] not a time zone both Luxon and Intl accept — ignored (' + zone.length + ' characters)');
  }
  return ok;
}

function coded(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function resolve(state) {
  if (isValidZone(state.value)) return state.value;
  if (!state.implicit) {
    const err = state.loaded
      ? coded('FIRM_TZ_UNSET', 'This firm has no valid time zone setting (firm_timezone)')
      : coded('FIRM_TZ_NOT_LOADED', 'This firm\'s settings have not been read yet, so its time zone is not known — await firmConfig.ensureLoaded() for the tenant first');
    err.tenantId = state.tenantId;
    throw err;
  }
  const env = process.env.FIRM_TIMEZONE;
  if (isValidZone(env)) return env;
  return DEFAULT_ZONE;
}

/** The zone of the tenant the running code works for. See the header. */
function firmTz() {
  return resolve(firmConfig.rowState(KEY));
}

/** The zone of a tenant the caller names (a registry tenant; TypeError otherwise). */
function firmTzFor(t) {
  return resolve(firmConfig.rowState(KEY, t));
}

module.exports = { firmTz, firmTzFor, isValidZone, DEFAULT_ZONE, KEY };
