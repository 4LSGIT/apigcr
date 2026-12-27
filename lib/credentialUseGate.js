'use strict';
// The credential-use gate — who may CHOOSE a stored credential for an
// automation, shared by every surface that saves or tests one: workflow steps
// and test-step (routes/workflows.js), sequence steps (routes/sequences.js),
// scheduled jobs (routes/scheduled_jobs.js), trigger rule actions
// (routes/api.triggers.js), email / phone ingest rule actions
// (routes/api.emailIngest.js, routes/api.phoneIngest.js) and the
// credential override of the Dropbox and Calendar routes. Every hook writer
// already requires automations.manage (routes/api.hooks.js); they call the
// gate all the same, for a sealed code run (below). The duplicate routes of
// all five call refuseRunCopy: only a run is refused a copy.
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
// A SEALED CODE RUN (lib/codeRunGate.js sets req.codeRun) is judged more
// strictly than a caller without the capability, whoever runs it. A step that
// names a credential which authenticates to this app calls it as the machine,
// with no run tag, so a run that could save or aim one would reach every
// route the run itself is refused. For a run:
//   - a step, action, job or target that names a credential is saved only
//     when the WHOLE of it — its type and every key of its config — equals
//     one already stored in the same definition (key order ignored: MySQL
//     re-orders JSON keys). Not only credential, method and URL: the body,
//     the headers and every other key too. What is stored outside the config
//     (a label, a position, timing, a condition, an error policy) is not
//     compared, and deleting or reordering steps is not this gate's;
//   - refuseRunCopy: a copy of a definition that holds a credential use is
//     refused (the five duplicate routes). Anyone who is not a run copies as
//     before, with or without the capability: a duplicate keeps the uses of
//     its original;
//   - a credentialed step is never live-tested and a request never carries a
//     credential override;
//   - refuseRunEdit: a part of a definition that shapes what its credentialed
//     steps send (a hook's own filter, transform, auth, slug, active) is not
//     changed while the definition holds a credential use.
// What it does NOT close: a run may still START an automation that already
// holds a credential use, with its own start data, and may edit the parts of
// a definition that hold none.
// Every call site passes callerOf(req), never req.auth: that is how the run
// reaches this gate (tests/credentialUseGate.codeRun.test.js sweeps the
// routes for it). The whole of an item rides on the array credentialUses /
// usesOfRows / mergeUses / asItem return, under a symbol; uses built any
// other way have none, and a run that names them is refused.
//
// Returns null when allowed, or { status, missingCapability, error, message }
// (a run's refusal carries no missingCapability: no capability would allow it).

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

// The WHOLE of each item that names a credential rides on its uses array, lazily (only a run reads it).
const WHOLE = Symbol('credentialUseGate.whole');
function attach(uses, thunks) {
  Object.defineProperty(uses, WHOLE, { value: thunks });
  return uses;
}
/** `uses` of ONE item, with the value that is the whole of it (compared by canonical()). */
function asItem(uses, whole) {
  return attach(uses, uses.length ? [() => whole] : []);
}
/** The uses of several items as one list, each keeping its whole. */
function mergeUses(lists) {
  const out = [];
  const thunks = [];
  let known = true;
  for (const u of lists || []) {
    if (!Array.isArray(u) || u.length === 0) continue;
    out.push(...u);
    if (Array.isArray(u[WHOLE])) thunks.push(...u[WHOLE]);
    else known = false;
  }
  return known ? attach(out, thunks) : out;
}
function sortDeep(v) {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v != null && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) o[`k:${k}`] = sortDeep(v[k]);
    return o;
  }
  return v === undefined ? null : v;
}
/** One string per value, the same whatever the order of an object's keys. */
function canonical(v) {
  return JSON.stringify(sortDeep(v));
}
/** The whole of each credentialed item in `uses`, or null when it cannot be told (then a run is refused). */
function wholesOf(uses) {
  const thunks = uses && uses[WHOLE];
  if (!Array.isArray(thunks) || thunks.length === 0) return null;
  try {
    return thunks.map((f) => canonical(f()));
  } catch {
    return null;   // nested deeper than the call stack: not compared, refused
  }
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
  return asItem(uses, [t, cfg]);
}

/** The uses of a list of stored rows, e.g. usesOfRows(rows, 'type', 'config'). */
function usesOfRows(rows, typeKey, configKey) {
  const lists = [];
  for (const row of rows || []) {
    if (!row) continue;
    lists.push(credentialUses(row[typeKey], row[configKey]));
  }
  return mergeUses(lists);
}

// The caller of a request that is part of a sealed code run. Made only by callerOf().
class RunCaller {
  constructor(auth) { this.auth = auth; Object.freeze(this); }
}

/**
 * Who is asking, for the three judges below: req.auth — or, for a request
 * that is part of a sealed code run, a marker that holds it.
 */
function callerOf(req) {
  if (!req) return undefined;
  return req.codeRun ? new RunCaller(req.auth) : req.auth;
}

const RUN_MESSAGE = 'Code that is running cannot add or change a stored login in an automation.';
const RUN_COPY_MESSAGE = 'Code that is running cannot copy an automation that holds a stored login.';
const RUN_TEST_MESSAGE = 'Code that is running cannot test a step that uses a stored login.';
const RUN_OVERRIDE_MESSAGE = 'Code that is running cannot choose which stored login a request uses.';

function runRefusal(message) {
  return { status: 403, error: 'code that is running cannot choose a stored credential', message };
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
 * @param {object} auth        callerOf(req)
 * @param {string[]} uses      credentialUses(...) of what is being written
 * @param {Function} [loadStored]  async () => string[] — the uses already
 *   stored in the same definition; called only for a caller without the
 *   capability whose write names a credential. Absent = nothing is stored
 *   (a create).
 */
async function refuseCredentialUse(auth, uses, loadStored) {
  if (!Array.isArray(uses) || uses.length === 0) return null;
  if (auth instanceof RunCaller) {
    // A run: every credentialed item written must be, whole, one that is stored.
    const written = wholesOf(uses);
    const kept = wholesOf(typeof loadStored === 'function' ? await loadStored() : []);
    if (written && kept && written.every((w) => kept.includes(w))) return null;
    return runRefusal(RUN_MESSAGE);
  }
  if (can(auth, CAPABILITY)) return null;
  const stored = new Set(typeof loadStored === 'function' ? await loadStored() : []);
  if (uses.every((u) => stored.has(u))) return null;
  return refusal(
    'This uses a stored credential. You can edit the rest of it, but adding a credential, or changing '
    + 'its credential, URL or method, needs an administrator.'
  );
}

/**
 * For a sealed run only: refuse a change to a part of a definition that shapes
 * what its credentialed steps send, while the definition holds a credential
 * use. `loadUses` — async () => the uses stored in the definition. Anyone
 * else: null (not this function's business).
 */
async function refuseRunEdit(auth, loadUses) {
  if (!(auth instanceof RunCaller)) return null;
  const uses = await loadUses();
  if (Array.isArray(uses) && uses.length === 0) return null;
  return runRefusal(RUN_MESSAGE);
}

/**
 * For a sealed run only: refuse a copy of a definition that holds a credential
 * use. `uses` — the uses of the rows being copied. Anyone else: null — a
 * duplicate keeps the uses of its original, whoever makes it.
 */
function refuseRunCopy(auth, uses) {
  if (!(auth instanceof RunCaller)) return null;
  if (Array.isArray(uses) && uses.length === 0) return null;
  return runRefusal(RUN_COPY_MESSAGE);
}

/** Judge a live test: a caller without the capability tests no credentialed step. */
function refuseCredentialTest(auth, uses) {
  if (!Array.isArray(uses) || uses.length === 0) return null;
  if (auth instanceof RunCaller) return runRefusal(RUN_TEST_MESSAGE);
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
  if (auth instanceof RunCaller) return runRefusal(RUN_OVERRIDE_MESSAGE);
  if (can(auth, CAPABILITY)) return null;
  return refusal('Choosing which stored credential a request uses needs an administrator. Leave credential_id out to use the bound one.');
}

module.exports = {
  CAPABILITY,
  RUN_MESSAGE,
  callerOf,
  credentialUses,
  usesOfRows,
  asItem,
  mergeUses,
  refuseCredentialUse,
  refuseRunEdit,
  refuseRunCopy,
  RUN_COPY_MESSAGE,
  refuseCredentialTest,
  refuseCredentialOverride,
};
