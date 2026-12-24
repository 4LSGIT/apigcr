// lib/loopbackTenant.js
//
/**
 * The app's calls to itself say whose they are (tenancy T8c).
 *
 * Three places call the app's own routes at http://127.0.0.1:<port> —
 * services/mcp/tools.js, services/casey/tools/api_get.js and
 * services/casey/tools/issueReportPost.js — so that a route's own gate, limits
 * and audit rows are the tool's. Such a request has no host that names a
 * tenant (its Host is the loopback address), and the tenant it is FOR is the
 * tenant of the request that is making it. So the caller names it:
 *
 *   x-yc-tenant: <tenant id>          which registry tenant
 *   x-yc-tenant-proof: <the nonce>    that the caller is this process
 *
 * and the request entry (lib/frontDoor.js, tenantVerdict) honours the pair
 * only on a LOOPBACK SOCKET, only on a request that did not come through the
 * front door, and only when the proof is this process's nonce.
 *
 * WHY A PROOF. A loopback socket alone proves nothing: a webhook step, a hook
 * target and a STANDARD custom_code step can all fetch
 * http://127.0.0.1:<port> with any header they like, and would otherwise
 * enter any tenant by naming it. What they cannot do is learn the nonce:
 *   - it is 32 random bytes made at FIRST USE, held in this module's memory
 *     and nowhere else — never an env var, never a setting, never logged,
 *     never in an error, never handed to a child process;
 *   - the code children (lib/customCodeRunner.js, lib/guestCode.js) are
 *     separate processes started with `env: {}` and no host object. Were one
 *     to load this file it would mint a nonce of its OWN, which this process
 *     does not accept (tests/loopbackTenant.test.js pins that nothing on a
 *     child's load path requires this module, and that the nonce is in no
 *     env var, log line, alert or fork argument).
 * It is compared in constant time, and the gate deletes both headers from
 * every request before anything else can read, log or forward them.
 *
 * WHO MAY SEND IT. headersFor() is called by the three files above and by
 * nothing else (sweep-pinned), and each of them fetches 127.0.0.1 only, with
 * `redirect: 'manual'` — the nonce never rides to another host. A caller
 * with no registry tenant in hand gets NO headers: the entry then serves the
 * request as the implicit tenant while the process has made one tenant
 * object, and refuses it (421) once it has made two.
 *
 * The nonce is per PROCESS: a call can only be honoured by the instance that
 * made it, which is exactly what 127.0.0.1 reaches.
 */
'use strict';

const crypto = require('crypto');
const tenants = require('./tenant');

/** Request header naming the registry id of the tenant a loopback self-call is for. */
const HEADER = 'x-yc-tenant';
/** Request header carrying this process's nonce. */
const PROOF_HEADER = 'x-yc-tenant-proof';

let nonce = null;   // 64 hex characters once made; memory only

function mint() {
  if (nonce === null) nonce = crypto.randomBytes(32).toString('hex');
  return nonce;
}

/**
 * The two headers for a self-call on behalf of `tenant`, or {} when `tenant`
 * is not a registry tenant (identity, never shape — a look-alike names
 * nobody). Spread into the request's headers.
 */
function headersFor(tenant) {
  if (!tenants.isTenant(tenant)) return {};
  return { [HEADER]: String(tenant.id), [PROOF_HEADER]: mint() };
}

/** Is `given` this process's nonce? Constant time. False for anything before a nonce exists. */
function proves(given) {
  if (nonce === null || typeof given !== 'string') return false;
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(nonce, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

module.exports = Object.freeze({ HEADER, PROOF_HEADER, headersFor, proves });
