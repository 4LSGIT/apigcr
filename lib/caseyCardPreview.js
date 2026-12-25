// lib/caseyCardPreview.js — Casey v2 S8: a card that ENROLLS a contact in a
// sequence or STARTS a workflow shows what the client will receive. Both
// routes message clients, yet their request JSON names only a template id and
// a contact id — v1's enroll card (A18.4b) showed each step's wording; v2's
// generic `api_write` card did not. This puts it back, for both.
//
// Computed ON READ, never stored (the seam of lib/caseyOptoutHint and
// lib/caseyCardNames: services/casey/cards.js presentFor — the turn's `card`
// line and GET /api/casey/cards/:id), on the PENDING steps of an OPEN card
// (a settled step's ledger says what ran). Each such step gets
// `preview: { kind, title, lines: [{ n, when, what, skip }], note, error }`:
//
//   POST /sequences/enroll     kind 'sequence'
//     by `template_id`         first the refusals the route makes before any
//                              row exists (no such template, inactive, never
//                              published) as the preview's error; then
//                              the engine's own zero-side-effect dry run
//                              (lib/sequenceEngine previewEnrollmentSteps,
//                              version 'published' — exactly what an enroll
//                              RUNS), placeholders resolved against the real
//                              contact and trigger data: one line per step with
//                              its fire time (firm-local), the destination and
//                              the exact text / subject; a step the engine
//                              would skip says so. `note` carries the
//                              engine's enrollment verdict when it is not a
//                              plain enroll (a template condition that fails
//                              or errors).
//     by `template_type`       the engine picks a template at run time by its
//                              cascade rules (enrollContact): the wording
//                              cannot be known here. The type row is checked
//                              first as the engine does (unknown / inactive →
//                              error), the value UNTRIMMED as the route hands
//                              it on; the lines list the candidates (active,
//                              published templates of that type) and `note`
//                              says the choice is the engine's. Fail-closed
//                              honesty, not a guess.
//   POST /workflows/:id/start  kind 'workflow'
//                              the steps of the version the start would run
//                              (the draft when the path carries
//                              `?use_draft=1|true` or a wrapped body says
//                              `use_draft: true`, else the published
//                              current_version — routes/workflows.js), one
//                              line per step: its label or function, and for
//                              send_sms / send_email the destination and the
//                              message / subject as AUTHORED — `{{…}}`
//                              placeholders fill at run time, which `note`
//                              says. A workflow's steps are not previewed
//                              against the contact (there is no engine dry run
//                              for a whole workflow); showing the authored text
//                              is still what the user needs to catch the wrong
//                              template.
//
// The text is shown in FULL up to TEXT_MAX chars; a longer one is cut with a
// marker saying so. Each step's preview is bounded by PREVIEW_TIMEOUT_MS and
// the card's previews together by CARD_PREVIEW_BUDGET_MS (env
// CASEY_PREVIEW_TIMEOUT_MS / CASEY_CARD_PREVIEW_BUDGET_MS; the engine's dry
// run computes fire times through the calendar service, which calls out):
// past either the step reads "could not be previewed in time".
//
// FAILURE IS SHOWN, NOT HIDDEN: unlike the opt-out hint (a courtesy on top of
// the route's own gate), the preview is the only place the user sees what a
// template sends, so a failure here (no such template, a never-published one,
// the engine throwing) yields `preview: { kind, error }` and the page shows it
// in red. Never throws past this module. The request JSON stays the truth.
'use strict';

const ENROLL_RE = /^\/sequences\/enroll$/;
const START_RE = /^\/workflows\/([^/]+)\/start$/;
const REF_RE = /^\$\d+\./;
const OPEN_CARD = Object.freeze(['proposed', 'approved']);   // = services/casey/cards.js OPEN
const TEXT_MAX = 2000;   // chars of one message / body shown per step — a cut is MARKED (review r1: nothing else on the card shows the resolved text)
const PREVIEW_TIMEOUT_MS = Number(process.env.CASEY_PREVIEW_TIMEOUT_MS) || 8000;   // per step: the engine's dry run calls out (Hebcal per step): a slow one ends as the step's preview error, not a stalled card
const CARD_PREVIEW_BUDGET_MS = Number(process.env.CASEY_CARD_PREVIEW_BUDGET_MS) || 12000;   // per CARD (review r2): five slow steps would otherwise hold the card line 40 s; the steps past the budget read as not previewed in time
const { firmTz } = require('./firmTime');

function parseBody(body) {
  if (body == null) return null;
  if (typeof body === 'object') return Array.isArray(body) ? null : body;
  try { const v = JSON.parse(body); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch (_) { return null; }
}
function cut(v, n = TEXT_MAX) { if (v == null) return null; const s = typeof v === 'string' ? v : JSON.stringify(v); return s.length > n ? `${s.slice(0, n)}… [cut: ${s.length} chars in all]` : s; }
function posInt(v) { const n = typeof v === 'number' ? v : (typeof v === 'string' && /^\d{1,10}$/.test(v.trim()) ? Number(v.trim()) : NaN); return Number.isInteger(n) && n > 0 ? n : null; }
function isRef(v) { return typeof v === 'string' && REF_RE.test(v); }

/** A fire time as the firm reads it ("Tue Dec 2, 9:15 AM"), from the engine's ISO string. */
function firmTime(iso) {
  if (!iso) return null;
  try {
    const { DateTime } = require('luxon'); // lazy require (convention)
    const d = DateTime.fromISO(iso, { zone: 'utc' }).setZone(firmTz());
    return d.isValid ? d.toFormat('EEE MMM d, h:mm a') : String(iso);
  } catch (err) {
    // A firm whose time zone is not known (lib/firmTime.js): the preview still
    // shows the step, with the engine's own UTC time SAID to be UTC — never the
    // bare string, which reads as the firm's clock. No tenant at all is a fault.
    if (err && err.code === 'NO_TENANT') throw err;
    if (err && /^FIRM_TZ_/.test(String(err.code))) return `${String(iso)} (UTC — this firm's time zone is not set)`;
    return String(iso);
  }
}

/** What a step DOES, in one line, from its (resolved or authored) config — the shape the engines store: {function_name, params} for internal functions. */
function describe(actionType, cfg, label) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const p = c.params && typeof c.params === 'object' ? c.params : {};
  const fn = c.function_name;
  if (fn === 'send_sms') return `text${p.to != null ? ` to ${cut(p.to, 80)}` : ''}: ${p.message != null ? cut(p.message) : '(no message)'}`;
  if (fn === 'send_mms') return `picture message${p.to != null ? ` to ${cut(p.to, 80)}` : ''}: ${p.text != null ? cut(p.text) : '(no text)'}${p.attachment_url != null ? ` — attachment ${cut(p.attachment_url, 200)}` : ''}`;
  if (fn === 'send_email') return `email${p.to != null ? ` to ${cut(p.to, 80)}` : ''}${p.subject != null ? ` — subject: ${cut(p.subject, 300)}` : ''}${(p.text ?? p.html) != null ? ` — ${cut(p.text ?? p.html)}` : ''}`;
  if (fn) return `${label ? `${label} — ` : ''}${fn}${Object.keys(p).length ? ` (${Object.keys(p).join(', ')})` : ''}`;
  if (actionType === 'webhook') return `webhook ${c.method || ''} ${cut(c.url, 120) || ''}`.trim();
  if (actionType === 'start_workflow') return `start workflow #${c.workflow_id}`;
  if (actionType === 'custom_code') return `${label ? `${label} — ` : ''}custom code`;
  return label || actionType || 'step';
}

async function sequencePreview(db, body) {
  const contactId = isRef(body.contact_id) ? null : posInt(body.contact_id);
  const triggerData = body.trigger_data && typeof body.trigger_data === 'object' && !Array.isArray(body.trigger_data) ? body.trigger_data : {};
  const hasType = body.template_type !== undefined && body.template_type !== null && String(body.template_type).trim() !== '';
  if (hasType) {
    const type = String(body.template_type);   // as the route hands it to the engine — UNTRIMMED (the route trims only to detect an empty one)
    const [[typeRow]] = await db.query(`SELECT type, active FROM sequence_template_types WHERE type = ?`, [type]);   // enrollContact's first check
    const [rows] = typeRow ? await db.query(`SELECT id, name FROM sequence_templates WHERE type = ? AND active = 1 AND current_version > 0 ORDER BY id`, [type]) : [[]];
    const title = `a ${JSON.stringify(type)} sequence — chosen by the engine when this runs`;
    if (!typeRow) return { kind: 'sequence', title, lines: [], note: null, error: `no sequence type ${JSON.stringify(type)}: the enroll would be refused` };
    if (!typeRow.active) return { kind: 'sequence', title, lines: [], note: null, error: `sequence type ${JSON.stringify(type)} is inactive: the enroll would be refused` };
    return {
      kind: 'sequence', title,
      lines: rows.map((r, i) => ({ n: i + 1, when: null, what: `candidate: ${r.name} (template #${r.id})`, skip: null })),
      note: rows.length ? 'The engine picks ONE of these by its rules for the type and the trigger data; the wording cannot be previewed here — ask Casey to enroll by template id to see it first.' : `No active, published template has type ${JSON.stringify(type)}: the enroll would fail.`,
      error: null,
    };
  }
  const templateId = isRef(body.template_id) ? null : posInt(body.template_id);
  if (!templateId) return { kind: 'sequence', title: null, lines: [], note: null, error: 'template_id is not a template id the engine would accept' };
  if (!contactId) return { kind: 'sequence', title: null, lines: [], note: null, error: isRef(body.contact_id) ? 'the contact is filled from an earlier step: the steps cannot be previewed until then' : 'contact_id is not a contact id the engine would accept' };
  const [[tpl]] = await db.query(`SELECT id, name, active, current_version FROM sequence_templates WHERE id = ?`, [templateId]);   // what enrollContactByTemplateId refuses before any row exists
  if (!tpl) return { kind: 'sequence', title: null, lines: [], note: null, error: `no sequence template #${templateId}: the enroll would be refused` };
  if (!tpl.active) return { kind: 'sequence', title: `${tpl.name} (template #${tpl.id})`, lines: [], note: null, error: `template #${templateId} is inactive: the enroll would be refused` };
  if (!Number(tpl.current_version)) return { kind: 'sequence', title: `${tpl.name} (template #${tpl.id})`, lines: [], note: null, error: `template #${templateId} was never published: the enroll would be refused` };
  const { previewEnrollmentSteps } = require('./sequenceEngine'); // lazy require (convention)
  const pv = await previewEnrollmentSteps(db, { template_id: templateId, contact_id: contactId, trigger_data: triggerData, version: 'published' });
  const lines = (pv.steps || []).map((s) => ({
    n: s.step_number,
    when: s.timing_error ? `timing error: ${s.timing_error}` : (firmTime(s.computed_time) || 'not schedulable'),
    what: describe(s.action_type, s.resolved_config, null) + (s.resolution_error ? ` (placeholders unresolved: ${s.resolution_error})` : (Array.isArray(s.unresolved) && s.unresolved.length ? ` (unresolved: ${s.unresolved.join(', ')})` : '')),
    skip: s.would_skip ? String(s.would_skip).replace(/_/g, ' ') : (s.condition_error ? `condition error: ${s.condition_error}` : null),
  }));
  const verdict = pv.enrollment_verdict && pv.enrollment_verdict !== 'would_proceed' ? `Engine verdict: ${String(pv.enrollment_verdict).replace(/_/g, ' ')}${pv.template_condition_error ? ` — ${pv.template_condition_error}` : ''}.` : null;
  return {
    kind: 'sequence', title: `${pv.template.name} (template #${pv.template.id}${pv.version ? `, v${pv.version}` : ''})`,
    lines, note: [verdict, 'Times are from now, as the engine would schedule them; the text is resolved against this contact.'].filter(Boolean).join(' '), error: null,
  };
}

async function workflowPreview(db, path, body) {
  const m = START_RE.exec(path.split('?')[0].toLowerCase());   // the router matches case-insensitively (lib/routeCatalog)
  const idSeg = m && m[1];
  if (isRef(idSeg)) return { kind: 'workflow', title: null, lines: [], note: null, error: 'the workflow is filled from an earlier step: its steps cannot be previewed until then' };
  const workflowId = posInt(idSeg);
  if (!workflowId) return { kind: 'workflow', title: null, lines: [], note: null, error: 'the path does not name a workflow id' };
  const q = path.includes('?') ? path.slice(path.indexOf('?') + 1) : '';
  const useDraft = /(^|&)use_draft=(1|true)(&|$)/.test(q) || !!(body && (Object.prototype.hasOwnProperty.call(body, 'init_data') || Object.prototype.hasOwnProperty.call(body, 'initData')) && body.use_draft === true);
  const [[wf]] = await db.query(`SELECT id, name, active, current_version, draft_version FROM workflows WHERE id = ?`, [workflowId]);
  if (!wf) return { kind: 'workflow', title: null, lines: [], note: null, error: `no workflow #${workflowId}` };
  const version = useDraft ? wf.draft_version : wf.current_version;
  if (!version) return { kind: 'workflow', title: `${wf.name} (workflow #${wf.id})`, lines: [], note: null, error: useDraft ? 'this workflow has no draft to run' : 'this workflow was never published: the start would be refused' };
  const [steps] = await db.query(`SELECT step_number, type, label, config FROM workflow_steps WHERE workflow_id = ? AND version = ? ORDER BY step_number`, [workflowId, Number(version)]);
  const lines = steps.map((s) => {
    let cfg = s.config; if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg); } catch (_) { cfg = null; } }
    return { n: Number(s.step_number), when: null, what: describe(s.type, cfg, s.label), skip: null };
  });
  return {
    kind: 'workflow', title: `${wf.name} (workflow #${wf.id}, ${useDraft ? 'DRAFT' : 'published'} v${version})${wf.active ? '' : ' — INACTIVE: the start would be refused'}`,
    lines, note: `${lines.length} step${lines.length === 1 ? '' : 's'} as authored; {{…}} placeholders fill at run time from the contact and the start data.`, error: null,
  };
}

/** The preview for one step, or null when the step is not an enroll / start. Never throws. `budgetMs` (optional) caps this step's wait below PREVIEW_TIMEOUT_MS. */
async function previewFor(db, step, { budgetMs } = {}) {
  // The path the way the router matched it: the query split off FIRST, then any trailing slash dropped (api_write keeps a
  // model's trailing slash and appends the query after it, so `/workflows/4/start/?use_draft=1` is a stored shape — review r1).
  const raw = String((step && (step.path_sent || step.path)) || '');
  const qi = raw.indexOf('?');
  const route = (qi < 0 ? raw : raw.slice(0, qi)).replace(/\/+$/, '');
  const path = route + (qi < 0 ? '' : raw.slice(qi));
  const lower = route.toLowerCase();
  const isEnroll = ENROLL_RE.test(lower);
  const isStart = START_RE.test(lower);
  if (!isEnroll && !isStart) return null;
  const kind = isEnroll ? 'sequence' : 'workflow';
  try {
    const body = parseBody(step.body_sent != null ? step.body_sent : step.body) || {};
    const work = isEnroll ? sequencePreview(db, body) : workflowPreview(db, path, body);
    const limit = Number.isFinite(budgetMs) ? Math.max(0, Math.min(budgetMs, PREVIEW_TIMEOUT_MS)) : PREVIEW_TIMEOUT_MS;
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`could not be previewed in time (${Math.round(PREVIEW_TIMEOUT_MS / 1000)} s per step, ${Math.round(CARD_PREVIEW_BUDGET_MS / 1000)} s per card)`)), limit); });
    try { return await Promise.race([work, late]); } finally { clearTimeout(timer); work.catch(() => {}); }
  } catch (err) {
    console.warn(`[casey] preview failed for step ${step && step.step_no}: ${err && err.message}`);
    const msg = (err && err.message) || 'unknown error';
    return { kind, title: null, lines: [], note: null, error: /^could not be previewed in time/.test(msg) ? msg : `could not be previewed: ${msg}` };
  }
}

/** The presented card with `preview` on each PENDING enroll / start step of an OPEN card. Never throws. */
async function withPreviews(db, card) {
  if (!card || !Array.isArray(card.steps) || !OPEN_CARD.includes(card.status)) return card;
  const steps = [];
  const deadline = Date.now() + CARD_PREVIEW_BUDGET_MS;   // one deadline for the whole card (review r2)
  for (const s of card.steps) {
    const pv = s.status === 'pending' ? await previewFor(db, s, { budgetMs: deadline - Date.now() }) : null;
    steps.push(pv ? { ...s, preview: pv } : s);
  }
  return { ...card, steps };
}

module.exports = { withPreviews, previewFor, describe, firmTime, ENROLL_RE, START_RE, OPEN_CARD, TEXT_MAX, PREVIEW_TIMEOUT_MS, CARD_PREVIEW_BUDGET_MS };
