'use strict';
// The credential-use gate — who may CHOOSE a stored credential for an
// automation, shared by every surface that saves or tests one: workflow steps
// and test-step (routes/workflows.js), sequence steps (routes/sequences.js),
// scheduled jobs (routes/scheduled_jobs.js), trigger rule actions
// (routes/api.triggers.js), email / phone ingest rule actions
// (routes/api.emailIngest.js, routes/api.phoneIngest.js) and the
// credential override of the Dropbox and Calendar routes. Hooks need no call:
// every hook writer already requires automations.manage (routes/api.hooks.js).
//
// Why: a credential's allowed URLs say WHERE it may be sent
// (lib/credentialInjection.js), not WHO may send it. The internal credential
// is allowed the whole app origin and carries the internal API key, which
// holds every capability — so any staff login that could save or test a
// webhook step naming it could call any route of this app as the machine. The
// other credentials reach the firm's accounts at Clio, RingCentral, Migadu…
//
// Policy (Fred, 2026-12-24): naming a credential needs automations.manage
// ('Manage workflows, sequences and trigger rules'; su / it / admin, and an
// API key per lib/capabilities can). A caller without it may still SAVE a
// definition that keeps a credential use exactly as it is already stored in
// the same workflow / sequence / job / rule — so staff can edit the body,
// label or timing of a credentialed step — but may not add one, may not change
// its credential, URL or method, and may not TEST one.
//
// A "use" is reduced to a string, compared for equality with the stored ones:
//   - webhook step / http action: credential, method, URL. The top-level
//     credential_id is the credential; body / headers / body_template are the
//     payload, where a key named credential_id is not a use (it is one for
//     the route that receives it, which gates it itself). A credential key
//     anywhere else in the config is a use, as below.
//   - anything else (an internal_function's params or params_mapping, a type
//     not known today): every key named credential_id / credentialId, at any
//     depth, with its path, the type and the function name. Fails closed: a
//     new shape that names a credential is gated before anyone thinks of it.
// An absent / null / '' credential is no use. Method and URL are compared as
// written (method upper-cased): a step saved without a method and resaved
// with the default spelled out reads as changed — refused, never waved
// through.
//
// Returns null when allowed, or { status, missingCapability, error, message }.

const { can } = require('./capabilities');
const { functionLookupKey } = require('./functionLookupKey');

const CAPABILITY = 'automations.manage';
const HTTP_TYPES = new Set(['webhook', 'http']);
const CREDENTIAL_KEYS = new Set(['credential_id', 'credentialid']);
// What an http request SENDS — payload, where a key named credential_id is data.
const HTTP_PAYLOAD_KEYS = new Set(['body', 'headers', 'body_template']);

function credentialValue(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number' || typeof v === 'string') {
    const n = Number(v);
    if (typeof v === 'string' && v.trim() === '') return null;
    return Number.isFinite(n) ? String(n) : String(v);
  }
  // An object or array where an id belongs: not a value the engine can use,
  // but it is someone naming a credential — keep it visible to the gate.
  return JSON.stringify(v);
}

function asObject(config) {
  let c = config;
  if (typeof c === 'string') {
    try { c = JSON.parse(c); } catch { return null; }
  }
  return (c != null && typeof c === 'object') ? c : null;
}

/**
 * The credential uses of one step / action / job payload.
 * @param {string} type    step type, action_type or job data.type
 * @param {object|string} config  its config (JSON text is parsed)
 * @returns {string[]} one comparable string per use; [] when it names none
 */
function credentialUses(type, config) {
  const cfg = asObject(config);
  if (!cfg) return [];
  // null = no text form ({ toString: 1 }): no http type and no stored use equals it, so it is refused, not thrown.
  const t = functionLookupKey(type == null ? '' : type);

  const uses = [];
  const stack = [];
  if (HTTP_TYPES.has(t)) {
    const own = Object.prototype.hasOwnProperty.call(cfg, 'credential_id');
    const id = own ? credentialValue(cfg.credential_id) : null;
    if (id !== null) {
      const m = functionLookupKey(cfg.method == null ? '' : cfg.method);
      const method = m === null ? null : m.trim().toUpperCase();
      const url = functionLookupKey(cfg.url == null ? '' : cfg.url);
      uses.push(JSON.stringify(['http', id, method, url]));
    }
    // The payload is not scanned; everything else is, like any other type —
    // so a credential key somewhere the engine has no business reading one
    // (an own "__proto__" object, a key nobody knows today) is a use no
    // stored step matches, never a blind spot.
    for (const key of Object.keys(cfg)) {
      if (key === 'credential_id' || HTTP_PAYLOAD_KEYS.has(key)) continue;
      const value = cfg[key];
      if (CREDENTIAL_KEYS.has(key.toLowerCase())) {
        const other = credentialValue(value);
        if (other !== null) uses.push(JSON.stringify(['param', t, '', key, other]));
      } else if (value != null && typeof value === 'object') {
        stack.push({ node: value, path: key });
      }
    }
  } else {
    stack.push({ node: cfg, path: '' });
  }

  const fn = HTTP_TYPES.has(t) ? '' : functionLookupKey(cfg.function_name == null ? '' : cfg.function_name);
  // Iterative: a request body can nest deeper than the call stack.
  while (stack.length) {
    const { node, path } = stack.pop();
    for (const key of Object.keys(node)) {
      const value = node[key];
      const here = path ? `${path}.${key}` : key;
      if (CREDENTIAL_KEYS.has(key.toLowerCase())) {
        const id = credentialValue(value);
        if (id !== null) uses.push(JSON.stringify(['param', t, fn, here, id]));
        continue;
      }
      if (value != null && typeof value === 'object') stack.push({ node: value, path: here });
    }
  }
  return uses;
}

/** The uses of a list of stored rows, e.g. usesOfRows(rows, 'type', 'config'). */
function usesOfRows(rows, typeKey, configKey) {
  const out = [];
  for (const row of rows || []) {
    if (!row) continue;
    for (const u of credentialUses(row[typeKey], row[configKey])) out.push(u);
  }
  return out;
}

function refusal(message) {
  return {
    status: 403,
    missingCapability: CAPABILITY,
    error: `choosing a stored credential requires the ${CAPABILITY} capability`,
    message,
  };
}

/**
 * Judge a write.
 * @param {object} auth        req.auth
 * @param {string[]} uses      credentialUses(...) of what is being written
 * @param {Function} [loadStored]  async () => string[] — the uses already
 *   stored in the same definition; called only for a caller without the
 *   capability whose write names a credential. Absent = nothing is stored
 *   (a create).
 */
async function refuseCredentialUse(auth, uses, loadStored) {
  if (!Array.isArray(uses) || uses.length === 0) return null;
  if (can(auth, CAPABILITY)) return null;
  const stored = new Set(typeof loadStored === 'function' ? await loadStored() : []);
  if (uses.every((u) => stored.has(u))) return null;
  return refusal(
    'This uses a stored credential. You can edit the rest of it, but adding a credential, or changing '
    + 'its credential, URL or method, needs an administrator.'
  );
}

/** Judge a live test: a caller without the capability tests no credentialed step. */
function refuseCredentialTest(auth, uses) {
  if (!Array.isArray(uses) || uses.length === 0) return null;
  if (can(auth, CAPABILITY)) return null;
  return refusal('Testing a step that uses a stored credential needs an administrator. A dry run is still available.');
}

/**
 * Judge a request that may carry a credential override (the Dropbox and
 * Calendar routes: body or query `credential_id` / `credentialId`).
 */
function refuseCredentialOverride(auth, ...sources) {
  const named = sources.some((s) => s != null && typeof s === 'object'
    && Object.keys(s).some((k) => CREDENTIAL_KEYS.has(k.toLowerCase()) && credentialValue(s[k]) !== null));
  if (!named) return null;
  if (can(auth, CAPABILITY)) return null;
  return refusal('Choosing which stored credential a request uses needs an administrator. Leave credential_id out to use the bound one.');
}

module.exports = {
  CAPABILITY,
  credentialUses,
  usesOfRows,
  refuseCredentialUse,
  refuseCredentialTest,
  refuseCredentialOverride,
};
