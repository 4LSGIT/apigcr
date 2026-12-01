// lib/userRefs.js
//
// {{user(PATH).FIELD}} — look up a staff user whose id sits in the data
// (2026-12-01, the companion of lib/settingRefs.js).
//
//   {{user(apptWith).email}}              a workflow variable holding a user id
//   {{user(appt.appt_with).phone}}        an event field (rule / hook mapping)
//   {{user(setting.office_alerts_to).name}}   a setting (same as
//                                             {{setting.office_alerts_to.name}})
//
// ONE token, one level — PATH is anything the host resolver can already read;
// there is no nesting of {{ }} (every resolver assumes a token holds no "{{").
//
// WHERE: workflow steps (lib/workflow_engine.attachSettingRefs) and rule / hook
// internal_function params_mapping templates
// (lib/actionDispatchers.resolveParamsMappingWithSettings). NOT sequences — the
// resolver there already reaches the appointment's provider as {{users.*}} —
// and not http targets or scheduled jobs.
//
// SEMANTICS (the user-setting rules, lib/settingRefs.js):
//   • PATH's value is a user id, or a comma-separated list of ids.
//   • Only ACTIVE users count (users.user_auth LIKE 'authorized%').
//   • FIELD: id (the FIRST active user, in the value's own order) | email |
//     phone | name (every active user's, joined with ", ").
//   • PATH empty / missing, or naming nobody active → the token resolves EMPTY
//     and the consumer fails at its own boundary (createTask "requires to",
//     send_email's falsy `to`).
//   • PATH holding something that is not an id ("Stuart", an object), an
//     unknown FIELD, or a malformed token → an ERROR: the step / action fails.
//
// The value comes from the users table and is never scanned for tokens again
// (single pass, like every substitution here).
'use strict';

const FIELDS = Object.freeze(['id', 'email', 'phone', 'name']);
const TOKEN_RE = /^user\(\s*([^(){}|,\s]+)\s*\)\.([A-Za-z_]+)$/;
const WF_TOKEN_RE = /{{([^}]+)}}/g;              // workflow_engine.resolvePlaceholders' own
const HOOK_TOKEN_RE = /\{\{([\s\S]+?)\}\}/g;      // hookMapper.resolveTemplate's own

/** "user(PATH).FIELD" → { path, field, key } (key = the normalized token), or null. */
function parse(tokenPath) {
  const m = TOKEN_RE.exec(String(tokenPath || '').trim());
  return m ? { path: m[1], field: m[2], key: `user(${m[1]}).${m[2]}` } : null;
}

/** Does this token path address a user lookup (well-formed or not)? */
const isUserToken = (tokenPath) => /^user\(/.test(String(tokenPath || '').trim());

/**
 * Every user(…) token in a template (strings / arrays / objects).
 * @returns {Map<string, {path?, field?, raw, malformed?}>} key → ref
 * { hook: true } reads tokens with hookMapper's grammar (|transforms).
 */
function collect(template, { hook = false } = {}, out = new Map()) {
  if (typeof template === 'string') {
    if (template.includes('user(')) {
      for (const m of template.matchAll(hook ? HOOK_TOKEN_RE : WF_TOKEN_RE)) {
        const tokenPath = (hook ? m[1].split('|')[0] : m[1]).trim();
        if (!isUserToken(tokenPath)) continue;
        const p = parse(tokenPath);
        if (p) out.set(p.key, { path: p.path, field: p.field, raw: tokenPath });
        else out.set(tokenPath, { raw: tokenPath, malformed: true });
      }
    }
  } else if (Array.isArray(template)) {
    for (const item of template) collect(item, { hook }, out);
  } else if (template && typeof template === 'object') {
    for (const v of Object.values(template)) collect(v, { hook }, out);
  }
  return out;
}

/** The refs' PATHs that read a setting, as "{{setting.X}}" strings for settingRefs.prefetch/collectRefs. */
function settingTemplates(refs) {
  return [...refs.values()].filter((r) => r.path && r.path.startsWith('setting.')).map((r) => `{{${r.path}}}`);
}

function idsOf(raw) {
  if (raw == null || raw === '') return { ids: [] };
  if (typeof raw === 'object') return { error: 'holds an object, not a user id' };
  const ids = [];
  for (const part of String(raw).split(',')) {
    const s = part.trim();
    if (!s) continue;
    if (!/^\d{1,10}$/.test(s)) return { error: `holds ${JSON.stringify(String(raw)).slice(0, 60)}, not a user id` };
    const n = Number(s);
    if (!ids.includes(n)) ids.push(n);
  }
  return { ids };
}

/**
 * Resolve collected refs. resolvePath(path) → the raw value at PATH (sync; the
 * host's own lookup). One users query for every id named.
 * @returns {Promise<Map<string,string>>} key → value ('' = nobody). THROWS on
 *   the first bad token: "{{user(x).email}}: …".
 */
async function load(db, refs, resolvePath) {
  const fail = (ref, msg) => { throw new Error(`{{${ref.raw}}}: ${msg}`); };
  const plan = [];
  const all = new Set();
  for (const [key, ref] of refs) {
    if (ref.malformed) fail(ref, 'malformed user lookup (use user(PATH).FIELD — FIELD is id, email, phone or name)');
    if (!FIELDS.includes(ref.field)) fail(ref, `unknown field ".${ref.field}" (use .id, .email, .phone or .name)`);
    const r = idsOf(resolvePath(ref.path));
    if (r.error) fail(ref, `${ref.path} ${r.error}`);
    r.ids.forEach((id) => all.add(id));
    plan.push([key, ref, r.ids]);
  }
  const byId = new Map();
  if (all.size) {
    const [rows] = await db.query(
      "SELECT user, email, phone, user_name FROM users WHERE user IN (?) AND user_auth LIKE 'authorized%'",
      [[...all]]
    );
    for (const u of rows) {
      byId.set(Number(u.user), {
        id: String(u.user),
        email: u.email ? String(u.email).trim() : '',
        phone: u.phone ? String(u.phone).trim() : '',
        name: u.user_name ? String(u.user_name).trim() : '',
      });
    }
  }
  const out = new Map();
  for (const [key, ref, ids] of plan) {
    const users = ids.map((id) => byId.get(id)).filter(Boolean);
    out.set(key, ref.field === 'id'
      ? (users.length ? users[0].id : '')
      : users.map((u) => u[ref.field]).filter(Boolean).join(', '));
  }
  return out;
}

/** Value of one token path against a loaded map ('' when absent). undefined if not a user token. */
function valueFor(map, tokenPath) {
  const p = parse(tokenPath);
  if (!p) return undefined;
  return (map && map.get(p.key)) ?? '';
}

module.exports = { parse, isUserToken, collect, settingTemplates, load, valueFor, FIELDS };
