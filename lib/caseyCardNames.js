// lib/caseyCardNames.js — Casey v2 S8: a card step NAMES the records its ids
// point at. The step's content block prints body values as stored
// (`case_id: MKKHP4AX`, `contact_id: 4351`, `to: 6`), and the only thing tying
// those to a person was the model's summary line, which design §4.4 says may
// be wrong. For a law firm the realistic failure is a note or a message filed
// to the WRONG client — so, before Approve, the card says who each id is.
//
// Computed ON READ, never stored (the opt-out hint's seam, lib/caseyOptoutHint:
// services/casey/cards.js presentFor — the turn's `card` line and
// GET /api/casey/cards/:id). Each step gets `names: [{ kind, label, id, name,
// from }]` — one entry per id found, `name` null when NO SUCH ROW exists (the
// page shows that in red: an id that points nowhere is itself the warning).
// Every card gets them, open or closed (the ledger reads better too). A missing
// `names` key means the step names no id, or the lookup failed here — logged,
// never thrown: the names are a courtesy, the request JSON stays the truth.
//
// WHERE IDS ARE FOUND (the step's stored request, as apiSend will send it):
//   • top-level body keys, by name (KEYS below) — `case_id`, `contact_id`,
//     `user_id`, `appt_with`, `mailbox_id`, `line_id`, … ; the polymorphic
//     PAIRS a note / task / document / form is filed with (`link_type` +
//     `link_id`, `about_type` + `about_id`, `task_link_type` + `task_link_id`
//     — 'case' or 'contact' resolve, 'email' / 'phone' stay as they are);
//     `to` is a USER id only on the tasks route (`POST /api/tasks` assigns by
//     user id; on a send it is a recipient — not resolved here);
//   • a path segment right after `/api/cases`, `/api/contacts`, `/api/users`,
//     `/api/mailboxes`, `/api/phone-lines` (the route's `:id`).
// A `$N.field` reference (S3c) is not known until the claim: skipped. Values
// are checked by shape first — a case id is the firm's opaque 1–20 char key
// (`cases.case_id`, not numeric), the rest positive integers — so a malformed
// value earns no query (and no entry: the content block already shows it).
// Lookups batch per kind (one `IN (…)` query each) and read ONLY name
// columns: no SSN, no notes, nothing a card should not carry.
'use strict';

const REF_RE = /^\$\d+\./;
const CASE_ID_RE = /^[A-Za-z0-9_-]{1,20}$/;
const MAX_IDS = 40;   // per card: a body with hundreds of ids is not a card a person reads anyway

/** Body keys → record kind. Order is the display order within a step. */
const KEYS = Object.freeze({
  case_id: 'case', appt_case_id: 'case',
  contact_id: 'contact', appt_client_id: 'contact',
  user_id: 'user', appt_with: 'user', assigned_to: 'user', task_to: 'user', task_from: 'user',
  mailbox_id: 'mailbox',
  line_id: 'line',
});
/**
 * Polymorphic pairs — THE way a note (`POST /api/log`), a task, a document or a form is filed to a case or a contact
 * (review r1: the headline wrong-client case): the TYPE key says which kind, the ID key the id. Only 'case' and
 * 'contact' resolve; 'email' / 'phone' / anything else is left as it is.
 */
const PAIRS = Object.freeze([['link_type', 'link_id'], ['about_type', 'about_id'], ['task_link_type', 'task_link_id']]);
const PAIR_KINDS = Object.freeze({ case: 'case', contact: 'contact' });
/** Route-conditional keys: on the tasks routes `to` is the assignee's user id (routes/api.tasks.js; `from` there is the caller — the route ignores a JWT caller's body `from`); on a send `to` is a recipient. */
const ROUTE_KEYS = Object.freeze([
  { re: /^\/api\/tasks(\/|$)/, keys: { to: 'user' } },
]);
/** `/api/<collection>/<id>` → kind; the segment right after the collection is the route's `:id`. */
const PATH_KINDS = Object.freeze({ cases: 'case', contacts: 'contact', users: 'user', mailboxes: 'mailbox', 'phone-lines': 'line' });

const LABEL = Object.freeze({ case: 'Case', contact: 'Contact', user: 'User', mailbox: 'Mailbox', line: 'Phone line' });

/** The id as the lookup needs it, or null when the value cannot be one of this kind. */
function normId(kind, v) {
  if (v === null || v === undefined || typeof v === 'boolean') return null;
  if (typeof v === 'string' && REF_RE.test(v)) return null;   // filled at the claim (S3c)
  if (kind === 'case') return typeof v === 'string' && CASE_ID_RE.test(v) ? v : null;
  const n = typeof v === 'number' ? v : (typeof v === 'string' && /^\d{1,10}$/.test(v.trim()) ? Number(v.trim()) : NaN);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parseBody(body) {
  if (body == null) return null;
  if (typeof body === 'object') return Array.isArray(body) ? null : body;
  try { const v = JSON.parse(body); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch (_) { return null; }
}

/**
 * The ids a step names: [{ kind, id, from }] in display order (path first, then body keys in KEYS order), deduped
 * per kind+id. Pure — reads the stored request only.
 */
function idRefsOf(step) {
  const out = [];
  const seen = new Set();
  const push = (kind, raw, from) => {
    const id = normId(kind, raw);
    if (id === null) return;
    const k = `${kind}:${id}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ kind, id, from });
  };
  const path = String((step && (step.path_sent || step.path)) || '').split('?')[0];
  const segs = path.split('/').filter(Boolean);
  if (segs[0] && segs[0].toLowerCase() === 'api' && segs[1] && segs[2] !== undefined) {
    const kind = PATH_KINDS[segs[1].toLowerCase()];
    if (kind) push(kind, decodeURIComponentSafe(segs[2]), 'path');
  }
  const body = parseBody(step && (step.body_sent != null ? step.body_sent : step.body));
  if (body) {
    const routeKeys = ROUTE_KEYS.find((r) => r.re.test(path.toLowerCase()));
    const keys = { ...KEYS, ...(routeKeys ? routeKeys.keys : {}) };
    for (const key of Object.keys(keys)) if (Object.prototype.hasOwnProperty.call(body, key)) push(keys[key], body[key], key);
    for (const [typeKey, idKey] of PAIRS) {
      if (!Object.prototype.hasOwnProperty.call(body, idKey) || typeof body[typeKey] !== 'string') continue;
      const kind = PAIR_KINDS[body[typeKey].trim().toLowerCase()];
      if (kind) push(kind, body[idKey], idKey);
    }
  }
  return out;
}
function decodeURIComponentSafe(s) { try { return decodeURIComponent(s); } catch (_) { return s; } }

/** One query per kind, name columns only. → Map `${kind}:${id}` → display name (a kind's ids absent from the result are "no such row"). */
async function lookup(db, refs) {
  const byKind = new Map();
  for (const r of refs) { if (!byKind.has(r.kind)) byKind.set(r.kind, []); byKind.get(r.kind).push(r.id); }
  const found = new Map();
  const put = (kind, id, name) => found.set(`${kind}:${id}`, name);
  for (const [kind, ids] of byKind) {
    const ph = ids.map(() => '?').join(',');
    if (kind === 'case') {
      const [rows] = await db.query(`SELECT case_id, case_caption, case_number_full FROM cases WHERE case_id IN (${ph})`, ids);
      for (const r of rows) put(kind, String(r.case_id).toLowerCase(), [r.case_caption || '(no caption)', r.case_number_full || 'no case number'].join(' · '));   // cases.case_id is general_ci: the route finds 'mkkhp4ax'; so does this (keyed lower-case, review r1)
    } else if (kind === 'contact') {
      const [rows] = await db.query(`SELECT contact_id, contact_name, contact_kind FROM contacts WHERE contact_id IN (${ph})`, ids);
      for (const r of rows) put(kind, Number(r.contact_id), `${r.contact_name || '(no name)'}${r.contact_kind === 'org' ? ' (organization)' : ''}`);
    } else if (kind === 'user') {
      const [rows] = await db.query(`SELECT user, user_name FROM users WHERE user IN (${ph})`, ids);
      for (const r of rows) put(kind, Number(r.user), r.user_name || '(no name)');
    } else if (kind === 'mailbox') {
      const [rows] = await db.query(`SELECT id, address, display_name FROM mailboxes WHERE id IN (${ph})`, ids);
      for (const r of rows) put(kind, Number(r.id), r.display_name ? `${r.display_name} <${r.address}>` : String(r.address));
    } else if (kind === 'line') {
      const [rows] = await db.query(`SELECT id, phone_number, display_name FROM phone_lines WHERE id IN (${ph})`, ids);
      for (const r of rows) put(kind, Number(r.id), `${r.display_name ? `${r.display_name} ` : ''}${fmtTen(r.phone_number)}`.trim());
    }
  }
  return found;
}
function fmtTen(v) { const d = String(v || '').replace(/\D/g, ''); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(v || ''); }

/**
 * The presented card with `names` on every step that names an id. Never throws: a failure logs and leaves the
 * card as it came (no `names` key — the page shows nothing rather than something wrong).
 */
async function withNames(db, card) {
  if (!card || !Array.isArray(card.steps) || !card.steps.length) return card;
  try {
    const perStep = card.steps.map((s) => idRefsOf(s));
    const all = [];
    const seen = new Set();
    for (const refs of perStep) for (const r of refs) { const k = `${r.kind}:${r.id}`; if (!seen.has(k)) { seen.add(k); all.push(r); } }
    if (!all.length) return card;
    if (all.length > MAX_IDS) { console.warn(`[casey] card ${card.id}: ${all.length} ids — names skipped`); return card; }
    const found = await lookup(db, all);
    const steps = card.steps.map((s, i) => {
      const refs = perStep[i];
      if (!refs.length) return s;
      const names = refs.map((r) => { const k = r.kind === 'case' ? `case:${String(r.id).toLowerCase()}` : `${r.kind}:${r.id}`; return { kind: r.kind, label: LABEL[r.kind], id: r.id, name: found.has(k) ? found.get(k) : null, from: r.from }; });
      return { ...s, names };
    });
    return { ...card, steps };
  } catch (err) {
    console.warn(`[casey] names skipped for card ${card.id}: ${err && err.message}`);
    return card;
  }
}

module.exports = { withNames, idRefsOf, lookup, normId, KEYS, PAIRS, PAIR_KINDS, ROUTE_KEYS, PATH_KINDS, LABEL, MAX_IDS };
