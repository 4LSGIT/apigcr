// services/leadsService.js
//
// The Leads page's read model and its one write (2026-12-01): everyone who
// reached the firm inside a rolling window, ONE ROW EACH, whether or not they
// became a case. The live twin of the lead-summary email
// (lib/internal_functions/leadSummary.js), plus the people that email never
// sees.
//
// Two sources, neither a firm constant:
//   1. Runs of the firm's LEAD WORKFLOWS — app_settings lead_workflow_ids
//      (csv of workflow ids; Config → Firm → Routing). Classified by
//      leadSummary's own classifyRuns, so the page and the email cannot
//      disagree about what was dropped, what became a lead and what stopped
//      short. The contract a lead workflow keeps is the set of variables that
//      classifier reads (lead_name / lead_email / lead_phone, lead_case_id,
//      spam_final or ai_spam, spam_override) — AI_CONTEXT §0, the Leads entry.
//   2. Cases whose FIRST stage row on the intake-role pipeline template falls
//      in the window (case_stage_log.template_id = the active role='intake'
//      template). That is every lead a workflow did not bring: a booking, a
//      phone call, a case opened by hand.
//
// Merge: a run that created a case and that case's pipeline entry are one
// row (keyed by case id); several runs for one case fold into it. A run with
// no case (dropped as spam, or stopped short) is its own row. A dropped run
// that somebody already re-entered is not shown — the re-entry run carries
// the person from then on.
//
// Channel — how they reached the firm. Two layers:
//   stored   the case custom field named by app_settings lead_channel_field
//            (a select such as cf_intake_channel: web_form / booking / phone /
//            …). Lead workflows fill it (intake_case's `stamp`, update_case's
//            only_if_empty); staff set it by hand for a phone call or a
//            walk-in. When the case holds a value, that IS the channel.
//   derived  when it holds none (or no field is configured): web_form if a
//            lead workflow brought them, booking if an appointment on the
//            case carries a booking source (that source's own name when it
//            is one of the field's options — 'calendly'), else staff_entered.
// The field's own option labels name the channels; the three derived keys
// read "Web form" / "Booking" / "Staff-entered" unless an option of that
// value says otherwise.
//
// getChannelField / setChannel serve the New Client and New Case dialogs:
// staff pick the channel as they enter the lead. setChannel FILLS — a case
// that already holds a channel keeps it (the dialogs also land on existing
// cases: "case found").
//
// reenterLead is the page's "Not spam" button: the same single-use CTA the
// spam alert email carries (claimed here, so the emailed button dies with
// it), or — when that link has expired or was never minted — a direct start
// of the run's own workflow with its own init_data plus spam_override.

'use strict';

const { DateTime } = require('luxon');
const leadSummary = require('../lib/internal_functions/leadSummary');

const DAY_MAX = 90;
const DAY_DEFAULT = 30;
const RUN_CAP = 500;          // leadSummary's ROW_CAP: a window this full is an attack
const ENTRANT_CAP = 1000;
const MESSAGE_MAX = 1200;
const REENTRY_LOOKBACK_DAYS = 400;   // a CTA lives <= 365 d; nothing older is re-enterable here

const CF_KEY_RE = /^cf_[a-z][a-z0-9_]{1,56}$/;   // field_defs.field_key's shape — it lands inside backticks
// The third derived key: a case on the intake pipeline that no lead workflow
// brought and no booking page booked was opened by staff in the app (New
// Client, New Case, the appointment form). That is HOW IT WAS RECORDED, not
// how the person reached the firm — the label says the channel is still to set.
const DERIVED_CHANNELS = [['web_form', 'Web form'], ['booking', 'Booking'], ['staff_entered', 'Staff-entered']];

const nz = (s) => (s == null ? '' : String(s)).trim();

function httpError(status, message, code) {
  const e = new Error(message);
  e.status = status;
  if (code) e.code = code;
  return e;
}

function clampDays(v) {
  let d = parseInt(v, 10);
  if (!Number.isFinite(d) || d < 1) d = DAY_DEFAULT;
  return d > DAY_MAX ? DAY_MAX : d;
}

/** "27, 31" → [27, 31]; anything that is not a positive integer is dropped. */
function parseWorkflowIds(raw) {
  const out = [];
  for (const part of nz(raw).split(',')) {
    const n = Number(part.trim());
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

const iso = (d) => {
  if (d == null) return null;
  const x = d instanceof Date ? d : new Date(d);
  return isNaN(x.getTime()) ? null : x.toISOString();
};
const ms = (d) => {
  const x = d instanceof Date ? d : new Date(d);
  return isNaN(x.getTime()) ? 0 : x.getTime();
};

/**
 * A case's appointments → { next, last }. `nowLocal` and appt.date are both
 * firm-local naive 'YYYY-MM-DD HH:mm:ss' strings (appts.appt_date is stored
 * that way), so they compare as text. next = the earliest still-Scheduled
 * appointment from now on; last = the latest one already past, whatever
 * became of it — except a cancelled or rescheduled row, which never happened.
 */
function pickAppts(list, nowLocal) {
  let next = null;
  let last = null;
  for (const a of list || []) {
    if (!a.date) continue;
    if (a.date >= nowLocal) {
      if (a.status === 'Scheduled' && (!next || a.date < next.date)) next = a;
    } else if (a.status !== 'Canceled' && a.status !== 'Rescheduled') {
      if (!last || a.date > last.date) last = a;
    }
  }
  return { next, last };
}

/**
 * One merged row's status.
 *   dropped     screened as spam, no case, not re-entered
 *   needs_look  a run that stopped short of a case
 *   closed      the case is Closed, or sits on a terminal stage
 *   converted   the case left the intake funnel (pipeline_phase = 'case')
 *   offramp     on an off-ramp stage (no-show, not interested, ...)
 *   booked      an appointment is scheduled ahead
 *   open        none of the above — a lead waiting on somebody
 */
function statusOf({ kase, stage, next }) {
  if (!kase) return 'needs_look';
  if (kase.case_stage === 'Closed' || (stage && stage.terminal)) return 'closed';
  if (kase.pipeline_phase === 'case') return 'converted';
  if (stage && stage.lane === 'offramp') return 'offramp';
  if (next) return 'booked';
  return 'open';
}

/**
 * Pure merge. Everything arrives already read:
 *   items      leadSummary.classifyRuns(...).items (each with workflow_id)
 *   entrants   Map(caseId → first intake entry Date)
 *   cases      Map(caseId → { case_id, case_display, case_stage, case_status,
 *                case_type, case_subtype, pipeline_phase, contact_id,
 *                contact_name, contact_phone, contact_email })
 *   stages     Map(caseId → { key, label, lane, terminal, template_id,
 *                template_name, entered_at, days })
 *   appts      Map(caseId → [{ type_key, type_label, status, date, source }])
 *   ctas       Map(executionId → cta_links row)
 *   workflows  Map(workflowId → name)
 * → { rows (newest first), counts }
 */
function buildLeadRows({ items = [], entrants = new Map(), cases = new Map(), stages = new Map(),
  appts = new Map(), ctas = new Map(), workflows = new Map(), channelOptions = [], now = new Date(), nowLocal }) {
  const local = nowLocal || DateTime.fromJSDate(now).toUTC().toFormat('yyyy-LL-dd HH:mm:ss');
  const byCase = new Map();
  const rows = [];
  // value → label: the three derived keys, overridden and extended by the
  // channel field's own options. A stored value no option names (a text
  // field, a retired option) is its own label.
  const labels = new Map(DERIVED_CHANNELS);
  for (const o of channelOptions) if (o && nz(o.value)) labels.set(String(o.value), nz(o.label) || String(o.value));
  const labelOf = (v) => labels.get(v) || v;
  // Derived booking: an appointment on the case carries a booking source. When
  // that source is itself one of the field's options (appt_source 'calendly',
  // option 'calendly') the row reads as that channel — the same value the
  // booking workflow stamps — otherwise the generic 'booking'.
  const optionValues = new Set(channelOptions.map((o) => String(o.value)));
  const bookingChannel = (list) => {
    const sources = list.map((a) => nz(a.source)).filter(Boolean);
    if (!sources.length) return null;
    return sources.find((s) => optionValues.has(s)) || 'booking';
  };

  const caseRow = (caseId) => {
    let r = byCase.get(caseId);
    if (r) return r;
    const kase = cases.get(caseId) || null;
    const stage = stages.get(caseId) || null;
    const list = appts.get(caseId) || [];
    const { next, last } = pickAppts(list, local);
    const entered = entrants.get(caseId) || null;
    r = {
      key: `case:${caseId}`,
      at: entered ? iso(entered) : null,
      name: kase ? nz(kase.contact_name) : '',
      email: kase ? nz(kase.contact_email) : '',
      phone: kase ? nz(kase.contact_phone) : '',
      // stored wins; `channel_stored` keeps a lead run below from overriding it
      channel: (kase && nz(kase.channel_value)) || bookingChannel(list) || 'staff_entered',
      channel_stored: !!(kase && nz(kase.channel_value)),
      channel_detail: '',
      message: '',
      screening: null,
      status: kase ? statusOf({ kase, stage, next }) : 'needs_look',
      note: kase ? '' : 'The case this lead pointed at no longer exists.',
      case: kase ? {
        case_id: kase.case_id,
        display: nz(kase.case_display) || kase.case_id,
        case_stage: kase.case_stage,
        case_status: nz(kase.case_status),
        case_type: [nz(kase.case_type), nz(kase.case_subtype)].filter(Boolean).join(' / '),
      } : null,
      contact: kase && kase.contact_id ? { id: kase.contact_id, name: nz(kase.contact_name) } : null,
      stage,
      next_appt: next ? { type: next.type_label, date: next.date, status: next.status } : null,
      last_appt: last ? { type: last.type_label, date: last.date, status: last.status } : null,
      runs: [],
      reentry: null,
    };
    byCase.set(caseId, r);
    rows.push(r);
    return r;
  };

  // Source 2 first: every pipeline entrant is a row, run or no run.
  for (const caseId of entrants.keys()) caseRow(caseId);

  // Source 1, oldest run first (classifyRuns keeps id order), so a row's
  // message and screening are those of the FIRST submission.
  for (const it of items) {
    const run = { id: it.id, at: iso(it.at), kind: it.kind, workflow_id: it.workflow_id || null };
    const detail = [it.site, it.form, it.source].filter(Boolean).join(' · ');
    const screening = (it.verdict || it.flag || it.category) ? {
      verdict: it.verdict, flag: it.flag, category: it.category,
      capped: !!it.capped, reasons: it.reasons || '',
    } : null;

    if (it.kind === 'lead' && it.caseId) {
      const r = caseRow(it.caseId);
      const first = r.runs.length === 0;
      r.runs.push(run);
      if (!r.channel_stored) r.channel = 'web_form';
      if (first) {
        r.channel_detail = detail || nz(workflows.get(it.workflow_id));
        r.message = it.message.slice(0, MESSAGE_MAX);
        r.screening = screening;
        if (!r.name) r.name = it.name;
        if (!r.email) r.email = it.email;
        if (!r.phone) r.phone = it.phone;
      } else if (screening && screening.flag === 'reentered' && !(r.screening && r.screening.flag)) {
        r.screening = { ...(r.screening || screening), flag: 'reentered' };
      }
      if (!r.at || ms(it.at) < ms(r.at)) r.at = iso(it.at);
      continue;
    }

    if (it.kind === 'dropped' && it.reentry) continue;   // the re-entry run carries them now

    const cta = it.kind === 'dropped' ? ctas.get(it.id) : null;
    const state = it.kind === 'dropped' ? leadSummary.__leadCtaState(cta, now) : null;
    rows.push({
      key: `run:${it.id}`,
      at: iso(it.at),
      name: it.name, email: it.email, phone: it.phone,
      channel: 'web_form',
      channel_stored: false,
      channel_detail: detail || nz(workflows.get(it.workflow_id)),
      message: it.message.slice(0, MESSAGE_MAX),
      screening,
      status: it.kind === 'dropped' ? 'dropped' : 'needs_look',
      note: it.note || '',
      case: null, contact: null, stage: null, next_appt: null, last_appt: null,
      runs: [run],
      // can: the button works while the emailed link is unused (active) and
      // after it has lapsed or was never minted (direct start). A used,
      // disabled or cancelled link is somebody's decision — not overridden here.
      reentry: it.kind === 'dropped'
        ? { execution_id: it.id, state, can: state === 'active' || state === 'expired' || state === 'none' }
        : null,
    });
  }

  for (const r of rows) r.channel_label = labelOf(r.channel);
  rows.sort((a, b) => ms(b.at) - ms(a.at) || (a.key < b.key ? 1 : -1));

  const counts = { all: rows.length, dropped: 0, needs_look: 0, open: 0, booked: 0, offramp: 0, converted: 0, closed: 0 };
  for (const r of rows) counts[r.status] = (counts[r.status] || 0) + 1;
  // The filter's choices: every channel on the list, the field's options
  // first in their own order, then the derived keys, then anything else.
  const present = new Set(rows.map((r) => r.channel));
  const order = [...channelOptions.map((o) => String(o.value)), ...DERIVED_CHANNELS.map(([v]) => v), ...present];
  const channels = [...new Set(order)].filter((v) => present.has(v)).map((v) => ({ value: v, label: labelOf(v) }));
  return { rows, counts, channels };
}

// ─────────────────────────────────────────────────────────────────────────────
// Reads
// ─────────────────────────────────────────────────────────────────────────────

async function getSetting(db, key) {
  const [[row]] = await db.query('SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1', [key]);
  return row ? row.value : null;
}

const RUNS_SQL = `
  SELECT id, workflow_id, created_at, status, init_data, variables
    FROM workflow_executions
   WHERE workflow_id IN (?)
     AND created_at >= (NOW() - INTERVAL ? DAY)
   ORDER BY id
   LIMIT ${RUN_CAP + 1}`;

// HAVING on the MIN: a case that first entered intake BEFORE the window and
// was merely moved again inside it is not a new lead.
const ENTRANTS_SQL = `
  SELECT case_id, MIN(entered_at) AS first_at
    FROM case_stage_log
   WHERE template_id = ?
   GROUP BY case_id
  HAVING first_at >= (NOW() - INTERVAL ? DAY)
   ORDER BY first_at DESC
   LIMIT ${ENTRANT_CAP + 1}`;

// Primary contact = getBoard's MIN-subquery precedent.
// `channelKey` is a field_defs.field_key (CF_KEY_RE-checked by the caller) —
// the S3 virtual column of that name; never client input.
const casesSql = (channelKey) => `
  SELECT c.case_id,
         COALESCE(NULLIF(c.case_number_full, ''), NULLIF(c.case_number, ''), c.case_id) AS case_display,
         c.case_stage, c.case_status, c.case_type, c.case_subtype, c.pipeline_phase,${
  channelKey ? `\n         c.\`${channelKey}\` AS channel_value,` : ''}
         pc.contact_id, pc.contact_name, pc.contact_phone, pc.contact_email
    FROM cases c
    LEFT JOIN (
      SELECT case_relate_case_id, MIN(case_relate_client_id) AS primary_contact_id
        FROM case_relate
       WHERE case_relate_type = 'Primary' AND case_relate_case_id IN (?)
       GROUP BY case_relate_case_id
    ) p ON p.case_relate_case_id = c.case_id
    LEFT JOIN contacts pc ON pc.contact_id = p.primary_contact_id
   WHERE c.case_id IN (?)`;

// Latest log row per case — the (entered_at DESC, id DESC) ordering
// advanceStage / getPipeline / getBoard all call "latest".
const LATEST_SQL = `
  SELECT l.case_id, l.stage_key, l.template_id, l.entered_at,
         GREATEST(TIMESTAMPDIFF(DAY, l.entered_at, NOW()), 0) AS days_in_stage
    FROM case_stage_log l
    LEFT JOIN case_stage_log l2
      ON l2.case_id = l.case_id
     AND (l2.entered_at > l.entered_at OR (l2.entered_at = l.entered_at AND l2.id > l.id))
   WHERE l.case_id IN (?) AND l2.id IS NULL`;

const APPTS_SQL = `
  SELECT a.appt_case_id AS case_id, a.type_key, a.appt_type, a.appt_status, a.appt_source,
         DATE_FORMAT(a.appt_date, '%Y-%m-%d %H:%i:%s') AS appt_date, t.label AS type_label
    FROM appts a
    LEFT JOIN calendar_item_types t ON t.type_key = a.type_key
   WHERE a.appt_case_id IN (?)`;

const CTA_SQL = `
  SELECT id, source_execution_id, token, status, uses_count, expires_at, options
    FROM cta_links
   WHERE mint_source = 'workflow' AND source_execution_id IN (?)`;

/**
 * app_settings lead_channel_field → { key, label, options } when it names an
 * ACTIVE case custom field, else { key: null, options: [] } (not set, a typo,
 * a retired field: the page falls back to derived channels, it never throws).
 */
async function channelField(db) {
  const none = { key: null, label: null, options: [] };
  const key = nz(await getSetting(db, 'lead_channel_field'));
  if (!key || !CF_KEY_RE.test(key)) return none;
  const fieldDefService = require('./fieldDefService');   // lazy: keeps the pure exports loadable alone
  const def = await fieldDefService.getByKey(db, 'case', key);
  if (!def) return none;
  const options = (Array.isArray(def.options) ? def.options : [])
    .filter((o) => o && o.value != null)
    .map((o) => ({ value: String(o.value), label: nz(o.label) || String(o.value), active: o.active !== false }));
  return { key, label: def.label, options };
}

/** Newest mint per execution (leadSummary's rule). */
function ctaMap(rows) {
  const m = new Map();
  for (const c of rows) {
    const k = Number(c.source_execution_id);
    if (!m.has(k) || new Date(c.expires_at) > new Date(m.get(k).expires_at)) m.set(k, c);
  }
  return m;
}

/**
 * GET /api/leads. → { days, template, stages, workflows, rows, counts,
 * truncated, setup }. `stages` is every active stage of every active
 * template, keyed by template id — the row's Move menu reads the list for the
 * template the case currently sits on. `setup` names what is not configured
 * (no intake template / no lead workflows) so the page can say so instead of
 * showing a short list as if it were the whole answer.
 */
async function getLeads(db, { days, now = new Date() } = {}) {
  const win = clampDays(days);
  const firmTz = process.env.FIRM_TIMEZONE || 'America/Detroit';
  const nowLocal = DateTime.fromJSDate(now).setZone(firmTz).toFormat('yyyy-LL-dd HH:mm:ss');

  const [tplRows] = await db.query(
    'SELECT id, name, role FROM pipeline_templates WHERE active = 1 ORDER BY id ASC'
  );
  const intake = tplRows.find((t) => t.role === 'intake') || null;
  const [stageRows] = await db.query(
    `SELECT template_id, stage_key, internal_label, lane, is_terminal, stage_number
       FROM pipeline_stages WHERE active = 1 ORDER BY template_id ASC, stage_number ASC, id ASC`
  );
  const tplName = new Map(tplRows.map((t) => [Number(t.id), t.name]));
  const stagesByTemplate = {};
  const stageIndex = new Map();
  for (const s of stageRows) {
    const tid = Number(s.template_id);
    if (!tplName.has(tid)) continue;
    const lane = nz(s.lane).toLowerCase() === 'offramp' ? 'offramp' : 'main';
    (stagesByTemplate[tid] = stagesByTemplate[tid] || []).push({
      stage_key: s.stage_key, label: s.internal_label, lane, terminal: !!s.is_terminal,
    });
    stageIndex.set(`${tid}|${s.stage_key}`, { label: s.internal_label, lane, terminal: !!s.is_terminal });
  }

  const workflowIds = parseWorkflowIds(await getSetting(db, 'lead_workflow_ids'));
  const workflows = new Map();
  let items = [];
  let truncated = false;
  if (workflowIds.length) {
    const [wfRows] = await db.query('SELECT id, name FROM workflows WHERE id IN (?)', [workflowIds]);
    for (const w of wfRows) workflows.set(Number(w.id), w.name);
    const [raw] = await db.query(RUNS_SQL, [workflowIds, win]);
    truncated = raw.length > RUN_CAP;
    const runRows = truncated ? raw.slice(0, RUN_CAP) : raw;
    // Classified PER WORKFLOW: a re-entry only answers a drop of its own workflow.
    for (const id of workflowIds) {
      const mine = runRows.filter((r) => Number(r.workflow_id) === id);
      const got = leadSummary.__classifyLeadRuns(mine).items;
      for (const it of got) it.workflow_id = id;
      items = items.concat(got);
    }
    items.sort((a, b) => a.id - b.id);
  }

  const channel = await channelField(db);

  const entrants = new Map();
  if (intake) {
    const [rawE] = await db.query(ENTRANTS_SQL, [intake.id, win]);
    if (rawE.length > ENTRANT_CAP) truncated = true;
    for (const e of rawE.slice(0, ENTRANT_CAP)) entrants.set(String(e.case_id), e.first_at);
  }

  const caseIds = [...new Set([...entrants.keys(),
    ...items.filter((i) => i.kind === 'lead' && i.caseId).map((i) => String(i.caseId))])];
  const cases = new Map();
  const stages = new Map();
  const appts = new Map();
  if (caseIds.length) {
    let caseRows;
    try {
      [caseRows] = await db.query(casesSql(channel.key), [caseIds, caseIds]);
    } catch (err) {
      // The def is active but its virtual column has not materialized (the
      // reconcile is post-commit) — the list must not 500 over a label.
      if (err.code !== 'ER_BAD_FIELD_ERROR' || !channel.key) throw err;
      console.warn(`[leads] channel field "${channel.key}" has no column on cases yet — showing derived channels`);
      [caseRows] = await db.query(casesSql(null), [caseIds, caseIds]);
    }
    for (const c of caseRows) cases.set(String(c.case_id), c);
    const [latest] = await db.query(LATEST_SQL, [caseIds]);
    for (const l of latest) {
      const tid = l.template_id == null ? null : Number(l.template_id);
      const def = stageIndex.get(`${tid}|${l.stage_key}`);
      stages.set(String(l.case_id), {
        key: l.stage_key,
        label: def ? def.label : l.stage_key,
        lane: def ? def.lane : 'main',
        terminal: def ? def.terminal : false,
        template_id: tid,
        template_name: tid != null ? (tplName.get(tid) || null) : null,
        entered_at: iso(l.entered_at),
        days: Number(l.days_in_stage),
      });
    }
    const [apptRows] = await db.query(APPTS_SQL, [caseIds]);
    for (const a of apptRows) {
      const k = String(a.case_id);
      if (!appts.has(k)) appts.set(k, []);
      appts.get(k).push({
        type_key: a.type_key, type_label: nz(a.type_label) || nz(a.appt_type) || 'Appointment',
        status: a.appt_status, date: a.appt_date, source: a.appt_source,
      });
    }
  }

  const droppedIds = items.filter((i) => i.kind === 'dropped' && !i.reentry).map((i) => i.id);
  let ctas = new Map();
  if (droppedIds.length) {
    const [ctaRows] = await db.query(CTA_SQL, [droppedIds]);
    ctas = ctaMap(ctaRows);
  }

  const { rows, counts, channels } = buildLeadRows({
    items, entrants, cases, stages, appts, ctas, workflows, channelOptions: channel.options, now, nowLocal,
  });
  return {
    days: win,
    firm_tz: firmTz,
    template: intake ? { id: Number(intake.id), name: intake.name } : null,
    stages: stagesByTemplate,
    workflows: [...workflows].map(([id, name]) => ({ id, name })),
    rows, counts, channels, truncated,
    channel_field: channel.key ? { key: channel.key, label: channel.label } : null,
    setup: { intake_template: !!intake, lead_workflows: workflowIds.length > 0 },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// The write: "Not spam" on a dropped row
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Re-enter a dropped submission. → { via: 'cta' | 'direct', execution_id }
 * Throws { status, code }:
 *   400 bad_id · 404 not_found · 403 not_lead_workflow ·
 *   409 not_dropped | already_reentered | link_used | link_disabled |
 *       link_cancelled | conflict · 502 failed
 */
async function reenterLead(db, executionId, { userId = null, ip = null } = {}) {
  const id = Number(executionId);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'execution_id must be a positive integer', 'bad_id');

  const [[run]] = await db.query(
    'SELECT id, workflow_id, created_at, status, init_data, variables FROM workflow_executions WHERE id = ?', [id]
  );
  if (!run) throw httpError(404, `Run ${id} not found`, 'not_found');
  const workflowIds = parseWorkflowIds(await getSetting(db, 'lead_workflow_ids'));
  if (!workflowIds.includes(Number(run.workflow_id))) {
    throw httpError(403, 'That run does not belong to a lead workflow', 'not_lead_workflow');
  }

  // The run and everything after it in its workflow, so classifyRuns can see
  // a re-entry that already happened (button clicked in the email, or here).
  const [later] = await db.query(
    `SELECT id, workflow_id, created_at, status, init_data, variables
       FROM workflow_executions
      WHERE workflow_id = ? AND id >= ? AND created_at >= (NOW() - INTERVAL ${REENTRY_LOOKBACK_DAYS} DAY)
      ORDER BY id LIMIT 5000`,
    [run.workflow_id, id]
  );
  const item = leadSummary.__classifyLeadRuns(later).items.find((i) => i.id === id);
  if (!item || item.kind !== 'dropped') throw httpError(409, 'That submission was not dropped as spam', 'not_dropped');
  if (item.reentry) throw httpError(409, 'That submission was already re-entered', 'already_reentered');

  const [ctaRows] = await db.query(CTA_SQL, [[id]]);
  const cta = ctaMap(ctaRows).get(id) || null;
  const state = leadSummary.__leadCtaState(cta);
  if (state === 'used') throw httpError(409, 'That submission was already re-entered', 'already_reentered');
  if (state === 'disabled' || state === 'cancelled') {
    throw httpError(409, `The re-entry link for that submission was ${state}`, `link_${state}`);
  }

  if (state === 'active') {
    const ctaService = require('./ctaService');   // lazy: ctaService loads the function registry
    const full = await ctaService.getCtaById(db, cta.id);
    const option = full && Array.isArray(full.options) ? full.options[0] : null;
    if (!option) throw httpError(409, 'The re-entry link has no option to run', 'conflict');
    const out = await ctaService.respond(db, {
      row: full, value: option.value, via: 'app', responderUserId: userId, ip,
    });
    if (!out.ok) {
      if (out.code === 'used') throw httpError(409, 'That submission was already re-entered', 'already_reentered');
      throw httpError(409, `The re-entry link could not be used (${out.code})`, 'conflict');
    }
    if (out.status !== 'success') throw httpError(502, 'The re-entry ran but did not succeed — check the workflow run', 'failed');
    return { via: 'cta', execution_id: id };
  }

  // expired | none — start the run's own workflow again, as the link would have.
  const init = run.init_data && typeof run.init_data === 'object' ? run.init_data
    : (() => { try { return JSON.parse(run.init_data) || {}; } catch { return {}; } })();
  const { start_workflow: startWorkflow } = require('../lib/internal_functions');   // lazy (cycle)
  let res;
  try {
    res = await startWorkflow(
      { workflow_id: Number(run.workflow_id), init_data: { ...init, spam_override: 1 } }, db
    );
  } catch (e) {
    // start_workflow refuses an inactive or never-published workflow by throwing.
    throw httpError(409, e.message, 'refused');
  }
  if (!res || res.success === false) throw httpError(502, 'The workflow did not start', 'failed');
  return { via: 'direct', execution_id: id, started: res && res.output ? res.output.workflow_execution_id : null };
}

/** GET /api/leads/channel-field → { field: { key, label, options } | null }. */
async function getChannelField(db) {
  const ch = await channelField(db);
  // A RETIRED option still labels the rows that hold it (getLeads), but is not offered for new entries.
  const offered = ch.options.filter((o) => o.active).map((o) => ({ value: o.value, label: o.label }));
  return { field: ch.key ? { key: ch.key, label: ch.label, options: offered } : null };
}

/**
 * POST /api/leads/channel — fill the configured channel field on a case.
 * → { stamped: true, channel } | { stamped: false, channel: <what it holds> }
 * Throws { status, code }: 400 bad_input · 409 no_channel_field ·
 * 404 not_found · 400 from the field's own validation (an unknown option).
 */
async function setChannel(db, caseId, value, { userId = null } = {}) {
  const id = nz(caseId);
  const v = nz(value);
  if (!id || !v) throw httpError(400, 'case_id and value are required', 'bad_input');
  const ch = await channelField(db);
  if (!ch.key) throw httpError(409, 'No lead channel field is configured', 'no_channel_field');
  // SELECT * (update_case's stamp precedent): the virtual column rides it, and
  // a def whose column has not materialized reads undefined = empty.
  const [rows] = await db.query('SELECT * FROM cases WHERE case_id = ?', [id]);
  if (!rows.length) throw httpError(404, `Case ${id} not found`, 'not_found');
  const cur = nz(rows[0][ch.key]);
  if (cur) return { stamped: false, channel: cur };
  const caseService = require('./caseService');   // lazy: keeps the pure exports loadable alone
  await caseService.updateCase(db, id, { [ch.key]: v }, { userId, source: 'manual' });
  return { stamped: true, channel: v };
}

module.exports = {
  getLeads,
  reenterLead,
  getChannelField,
  setChannel,
  // pure / test handles
  buildLeadRows,
  pickAppts,
  statusOf,
  parseWorkflowIds,
  clampDays,
};
