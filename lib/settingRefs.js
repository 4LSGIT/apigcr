// lib/settingRefs.js
//
// {{setting.KEY}} — read an app_settings value from an automation definition
// (RG→SB routing arc, 2026-11-30: "replace every hardcoded staff reference
// with app_settings", not a find-replace of one user id for another).
//
// ONE reference syntax, resolved by all three automation resolvers:
//   • workflow steps        lib/workflow_engine.js   (resolvePlaceholders)
//   • sequence steps        services/resolverService (pseudo-table `setting`)
//   • rule params_mapping   lib/actionDispatchers    (trigger / email-ingest /
//                           phone-ingest rule actions and hook targets of type
//                           internal_function) — a mapping value containing
//                           {{…}} is a template (hookMapper's language, event
//                           fields + settings, |transforms allowed):
//                           "to": "{{setting.office_alerts_to.email}}, x@y.z"
//   • http targets          lib/actionDispatchers.deliverHttp — body template
//                           (as above); url + header values: settings only
//   • scheduled jobs        routes/process_jobs → resolveJobData (standalone
//                           webhook / internal_function / custom_code jobs)
//
// EVERY substitution is SINGLE-PASS: tokens are found in the author's text and
// replaced once; a substituted value is never scanned again. So data that
// arrives from outside (an inbound email's subject, a form field) containing
// "{{setting.x}}" is delivered as that literal text, never expanded.
//
// Forms:
//   {{setting.KEY}}          the stored value, verbatim
//   {{setting.KEY.id}}       ┐ user / user_csv settings only (registry type):
//   {{setting.KEY.email}}    │ .id = the FIRST active user in the value;
//   {{setting.KEY.phone}}    │ .email/.phone/.name = every active user's, joined
//   {{setting.KEY.name}}     ┘ with ", " (one entry for a type 'user' setting).
//   "Active" = users.user_auth LIKE 'authorized%' — the rule firmData and
//   intakeService already use. Inactive / unknown ids are skipped, so a value
//   naming nobody active resolves EMPTY and the consumer fails at its own
//   boundary (createTask: "requires to"; send_email/send_sms: falsy `to`).
//
// THE READ GATE IS get_setting's (lib/internal_functions/system.js), on purpose:
// a definition can read through a placeholder exactly what it can already read
// with a get_setting step, and nothing more.
//   • the key must exist, spelled EXACTLY (app_settings.key is case-insensitive
//     in MySQL; a different spelling is refused, did-you-mean included)
//   • a secret NEVER resolves — settingsRegistry.isSecret: a registered secret
//     or a row flagged is_secret
//
// Errors are per reference and never thrown by load()/valueFor(): each caller
// picks its own posture. The workflow engine and the rule dispatcher FAIL the
// step/action with the message (prefetch() throws); the sequence resolver
// keeps its soft contract (the placeholder stays unresolved) except for a
// secret, which is a security failure there like a blocked column.
'use strict';

const settingsRegistry = require('./settingsRegistry');

// KEY charset = app_settings keys in use (letters, digits, _ and -; no dots,
// verified live 2026-11-30), so KEY.FIELD splits unambiguously.
const REF_RE = /{{\s*setting\.([^{}\s]+?)\s*}}/g;
// hookMapper templates: the token grammar is hookMapper's OWN ({{…}} whose
// content may hold single braces — regex quantifiers — and |transforms), and a
// token is a setting reference when its path (before the first |) starts with
// "setting.". Finding them with any narrower pattern leaves tokens the engine
// resolves but the pre-check never validated — they came out EMPTY with no
// error ({{setting.k|regex:(\d{6})}}, fixed 2026-12-01).
const HOOK_TOKEN_RE = /\{\{([\s\S]+?)\}\}/g;
const PATH_RE = /^([A-Za-z0-9_-]+)(?:\.([A-Za-z_]+))?$/;
const USER_FIELDS = Object.freeze(['id', 'email', 'phone', 'name']);
const USER_TYPES = new Set(['user', 'user_csv']);

/**
 * Split "KEY" / "KEY.FIELD". Returns { key, field|null } or null if malformed.
 */
function parsePath(path) {
  const m = PATH_RE.exec(String(path || '').trim());
  return m ? { key: m[1], field: m[2] || null } : null;
}

/**
 * Every {{setting.…}} path in a template (string / array / object, walked the
 * way resolvePlaceholders walks it). Returns a Set of raw paths ("KEY.FIELD").
 */
function collectRefs(template, out = new Set(), { transforms = false } = {}) {
  if (typeof template === 'string') {
    if (template.includes('setting.')) {
      if (transforms) {
        for (const m of template.matchAll(HOOK_TOKEN_RE)) {
          const path = m[1].split('|')[0].trim();
          if (path.startsWith('setting.')) out.add(path.slice(8));
        }
      } else {
        for (const m of template.matchAll(REF_RE)) out.add(m[1].trim());
      }
    }
  } else if (Array.isArray(template)) {
    for (const item of template) collectRefs(item, out, { transforms });
  } else if (template && typeof template === 'object') {
    for (const v of Object.values(template)) collectRefs(v, out, { transforms });
  }
  return out;
}

/**
 * Load the settings a set of paths names, gated like get_setting.
 * @returns {Promise<Map<string, object>>} key → { value, isUser, users[] } | { error }
 */
async function load(db, paths) {
  const map = new Map();
  const keys = new Set();
  for (const p of paths) {
    const parsed = parsePath(p);
    if (parsed) keys.add(parsed.key);
  }
  if (!keys.size) return map;

  const [rows] = await db.query(
    'SELECT `key`, `value`, is_secret FROM app_settings WHERE `key` IN (?)',
    [[...keys]]
  );
  const byLower = new Map(rows.map((r) => [String(r.key).toLowerCase(), r]));

  const userIds = new Set();
  for (const key of keys) {
    const row = byLower.get(key.toLowerCase());
    if (!row) { map.set(key, { error: `no setting named "${key}"` }); continue; }
    if (row.key !== key) {
      map.set(key, { error: `no setting named "${key}" (keys match exactly — did you mean "${row.key}"?)` });
      continue;
    }
    if (settingsRegistry.isSecret(key, row.is_secret)) {
      map.set(key, { error: `"${key}" is a secret and cannot be read by automation`, secret: true });
      continue;
    }
    const entry = settingsRegistry.get(key);
    const isUser = !!(entry && USER_TYPES.has(entry.type));
    const value = row.value == null ? '' : String(row.value);
    const ids = isUser ? userIdsOf(value) : [];
    ids.forEach((id) => userIds.add(id));
    map.set(key, { value, isUser, ids, users: [] });
  }

  if (userIds.size) {
    const [users] = await db.query(
      "SELECT user, email, phone, user_name FROM users WHERE user IN (?) AND user_auth LIKE 'authorized%'",
      [[...userIds]]
    );
    const byId = new Map(users.map((u) => [Number(u.user), u]));
    for (const e of map.values()) {
      if (!e.isUser) continue;
      // The setting's own order: "first active user" is the first id listed.
      e.users = e.ids.map((id) => byId.get(id)).filter(Boolean).map((u) => ({
        id: String(u.user),
        email: u.email ? String(u.email).trim() : '',
        phone: u.phone ? String(u.phone).trim() : '',
        name: u.user_name ? String(u.user_name).trim() : '',
      }));
    }
  }
  return map;
}

function userIdsOf(value) {
  const out = [];
  for (const part of String(value).split(',')) {
    const s = part.trim();
    if (!/^\d{1,10}$/.test(s)) continue;
    const n = Number(s);
    if (n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * Value of one path against a loaded map.
 * @returns {{ value: string } | { error: string, secret?: true }}
 *   value '' = resolved to nothing (blank setting / no active user).
 */
function valueFor(map, path) {
  const parsed = parsePath(path);
  if (!parsed) return { error: `malformed setting reference "${path}" (use setting.KEY or setting.KEY.FIELD)` };
  const e = map && map.get(parsed.key);
  if (!e) return { error: `setting "${parsed.key}" was not loaded` };
  if (e.error) return e.secret ? { error: e.error, secret: true } : { error: e.error };
  if (!parsed.field) return { value: e.value };
  if (!USER_FIELDS.includes(parsed.field)) {
    return { error: `unknown field ".${parsed.field}" on setting "${parsed.key}" (use .id, .email, .phone or .name)` };
  }
  if (!e.isUser) {
    return { error: `".${parsed.field}" needs a user setting — "${parsed.key}" is not one` };
  }
  if (parsed.field === 'id') return { value: e.users.length ? e.users[0].id : '' };
  return { value: e.users.map((u) => u[parsed.field]).filter(Boolean).join(', ') };
}

/**
 * Load every setting a template references and check each reference.
 * Returns the map (null when the template references no setting — no query),
 * or THROWS on the first bad reference: for callers that fail the step/action.
 * { transforms: true } for hookMapper templates ({{setting.k|upper}}).
 */
async function prefetch(db, template, { transforms = false } = {}) {
  const paths = collectRefs(template, new Set(), { transforms });
  if (!paths.size) return null;
  const map = await load(db, paths);
  for (const p of paths) {
    const r = valueFor(map, p);
    if (r.error) throw new Error(`{{setting.${p}}}: ${r.error}`);
  }
  return map;
}

/**
 * Replace every {{setting.…}} token in a structure's strings — SINGLE PASS,
 * settings only (any other {{…}} is left as written). Never throws: run
 * prefetch() first, which fails on a bad reference; an unloaded/bad one here
 * becomes ''.
 */
function substitute(value, map) {
  if (typeof value === 'string') {
    if (!value.includes('setting.')) return value;
    return value.replace(REF_RE, (_, path) => {
      const r = valueFor(map, path.trim());
      return r.error ? '' : r.value;
    });
  }
  if (Array.isArray(value)) return value.map((v) => substitute(v, map));
  if (value && typeof value === 'object') {
    const out = {};
    // defineProperty: an own "__proto__" key stays a key (lib/workflow_engine.js resolvePlaceholders).
    for (const [k, v] of Object.entries(value)) Object.defineProperty(out, k, { value: substitute(v, map), enumerable: true, writable: true, configurable: true });
    return out;
  }
  return value;
}

// The job.data fields a standalone scheduled job reads settings into — per
// type, so a custom_code job's CODE is never rewritten (only its input).
const JOB_FIELDS = Object.freeze({
  webhook: ['url', 'headers', 'body'],
  internal_function: ['params'],
  custom_code: ['input'],
});

/**
 * A standalone scheduled job's data with its {{setting.…}} references filled
 * (routes/process_jobs, right before executeJob). Returns jobData itself when
 * there is nothing to do (a type it does not read, or an internal_function /
 * custom_code job with no reference — no query); a webhook job comes back a
 * copy carrying url_template (below). THROWS on a
 * bad reference: the job then fails through its own retry/backoff path.
 * NOT for executeJob itself — a workflow / sequence step reaches executeJob
 * already resolved, and a second pass would expand text that came in as data.
 */
async function resolveJobData(db, jobData) {
  const fields = jobData && JOB_FIELDS[jobData.type];
  if (!fields) return jobData;
  const scope = {};
  for (const f of fields) if (jobData[f] !== undefined) scope[f] = jobData[f];
  const map = await prefetch(db, scope);
  // A webhook job always leaves here with its url AS STORED beside the one
  // that will be requested (url_template): under a credential the executor
  // compares the two and refuses a job that carries none
  // (lib/credentialUrlTemplate.js). Assigned last — a url_template key in the
  // stored data never stands in for it.
  const written = jobData.type === 'webhook' ? { url_template: jobData.url } : null;
  if (!map) return written ? { ...jobData, ...written } : jobData;
  return { ...jobData, ...substitute(scope, map), ...written };
}

module.exports = { collectRefs, parsePath, load, valueFor, prefetch, substitute, resolveJobData, JOB_FIELDS, USER_FIELDS };
