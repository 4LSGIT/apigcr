// ref/migrations/2026-12-24_court_schedules_deadline.console.js
// Docket numbers below are placeholders (this repo is public); the copy that
// runs, with the real ones, is in the gitignored local/ folder.
//
// Court: schedules deadline. Workflow 23 puts "Schedules Deadline" on the
// calendar at petition + 14 days. The clerk's "Notice of Missing Documents"
// then states the real due date, usually a day or more later, and nothing read
// it; nothing closed the event when the schedules were filed either, so the
// nightly sweep marked every one of them missed.
// Paste into the main YisraCase tab's DevTools console (apiSend).
//
//   1. creates + publishes the workflow:
//        Notice of Missing Documents → moves the open event to the court's date
//          (no such event at all → creates it)
//        Schedules A-J, or Schedule A/B in a business case → marks it met
//        a notice whose schedules date cannot be read → office task
//   2. creates the email rule that starts it
//   3. repairs: the open event below gets the court's date, and the events the
//      sweep marked missed although the schedules were filed on time become met
//
// Not covered: an order extending the schedules deadline (none stored to read).
// Move the event by hand; a repeat of the old notice would move it back.
//
// DRY = true proves it on stored court emails and writes nothing. DRY = false
// does the same, then writes. Re-runnable.
(async () => {
const DRY = true;
const NAME = 'Court: schedules deadline';
// Stored events (email_ingest_executions ids, read 2026-12-24) → docket, kind, date.
const POS = {
  36177: ['26-00001', 'due', '2026-12-28'], 33469: ['26-00009', 'due', '2026-12-01'], 31073: ['26-00008', 'due', '2026-11-16'],
  22746: ['26-00004', 'due', '2026-10-20'], 14410: ['26-00002', 'due', '2026-08-27'], 18538: ['26-00003', 'due', '2026-09-18'], // the last is the business-case wording
  35077: ['26-00009', 'filed', ''], 33291: ['26-00007', 'filed', ''], 20366: ['26-00003', 'filed', ''] };
// The declaration, an amendment cover sheet, a motion to extend, Schedule E/F, an order to extend (the fee).
const NEG = [35084, 34921, 23403, 20371, 34849];
// Open event → the court's date.
const OPEN = [233, '26-00001', '2026-12-24', '2026-12-28'];
// Marked missed; schedules docketed on or before the court's date.
const ONTIME = [[158, '26-00003'], [179, '26-00004'], [187, '26-00005'], [210, '26-00006'], [211, '26-00007'], [212, '26-00008'], [226, '26-00009']];
const WF_DESCRIPTION = 'Started by the email rule of the same name. The court\'s Notice of Missing Documents moves the open Schedules Deadline ' +
  'event to the date the court states (workflow 23 first sets it to petition + 14 days). The schedules being filed marks it met. ' +
  'A date that cannot be read becomes an office task. (ref/migrations/2026-12-24_court_schedules_deadline.console.js)';
const RULE_DESCRIPTION = '"Notice of Missing Documents", and our own schedules landing on the docket ("Schedules A-J"; "Schedule A/B" in a business case). ' +
  'Not the declaration about schedules, amendment cover sheets, or motions to extend.';

const MATCH = { operator: 'and', conditions: [
  { op: 'equals', path: 'from.email', value: 'mieb_ecfadmin@mieb.uscourts.gov' },
  { operator: 'or', conditions: [
    { op: 'contains', path: 'subject', value: '"Notice of Missing Documents"' },
    { op: 'contains', path: 'subject', value: '"Schedules A-J"' },
    { op: 'contains', path: 'subject', value: '"Schedule A/B' } ] } ] };

const CODE = String.raw`// Court notice -> docket number, kind (due | filed | other) and the schedules
// due date. A date that cannot be read stays '' and becomes a task.
var subject = String(input.subject || '').replace(/\s+/g, ' ').trim();
var text = String(input.text || input.html || input.body || '')
  .replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ');
var dm = /^(\d{2}-\d{5})\b/.exec(subject);
var nm = /Case Name:[\s*]*(.+?)[\s*]*Case Number:/i.exec(text);
var notice = subject.indexOf('"Notice of Missing Documents"') !== -1;
var kind = notice ? (/Schedules? (?:A-J|A\/B)/i.test(text) ? 'due' : 'other') : 'filed';
var due = notice ? /Schedules? (?:A-J|A\/B) due:? (?:by |on )?(\d{1,2})\/(\d{1,2})\/(\d{4})\b/i.exec(text) : null;
var iso = '', shown = '';
if (due) {
  var p = function (n) { return (n.length < 2 ? '0' : '') + n; };
  var s = due[3] + '-' + p(due[1]) + '-' + p(due[2]);
  var d = new Date(s + 'T00:00:00Z');
  if (!isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s) {
    iso = s;
    // Same form as get_events' format_date, to tell whether the event is already there.
    shown = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getUTCMonth()] + '. ' + d.getUTCDate() + ', ' + due[3];
  }
}
return {
  docket: dm ? dm[1] : '',
  case_name: nm ? nm[1].slice(0, 120) : '',
  kind: kind,
  due_iso: iso,
  due_shown: shown,
  subject: subject,
  message_id: (input.headers && input.headers.message_id) || null
};
`;

const fn = (label, function_name, params, set_vars, error_policy) => Object.assign(
  { label, type: 'internal_function', config: Object.assign({ function_name, params }, set_vars ? { set_vars } : {}) },
  error_policy ? { error_policy } : {});
const retry = { strategy: 'retry_then_abort', max_retries: 2, backoff_seconds: 20 };
const EVENT = { link_type: 'case_number', link_id: '{{docket}}', type: 'Schedules Deadline' };
const NOTE = 'Date from the court\'s Notice of Missing Documents (first set to petition + 14 days).';
const STEPS = [
  /* 1 */ fn('Could we read the notice?', 'evaluate_condition', { branches: [
    { variable: 'kind', operator: '==', value: 'other', then: 7 },
    { variable: 'docket', operator: 'is_empty', then: 12 },
    { conditions: [{ variable: 'kind', operator: '==', value: 'due' }, { variable: 'due_iso', operator: 'is_empty' }], match: 'all', then: 12 } ], else: 2 }),
  /* 2 */ fn('Find the open schedules deadline', 'get_events', { ...EVENT, status: 'Scheduled', limit: 1 },
    { event_id: '{{this.output.rows.0.event_id}}', event_shown: '{{this.output.rows.0.format_date}}', open_count: '{{this.output.count}}' }, retry),
  /* 3 */ fn('What does the notice change?', 'evaluate_condition', { branches: [
    { conditions: [{ variable: 'open_count', operator: '<', value: 1 }, { variable: 'kind', operator: '==', value: 'due' }], match: 'all', then: 8 },
    { variable: 'open_count', operator: '<', value: 1, then: 7 },
    { variable: 'kind', operator: '==', value: 'filed', then: 6 },
    { variable: 'event_shown', operator: '==', value: '{{due_shown}}', then: 7 } ], else: 4 }),
  /* 4 */ fn('Move it to the court\'s date', 'update_event', { event_id: '{{event_id}}', fields: { event_date: '{{due_iso}}', event_note: NOTE } }, null, retry),
  /* 5 */ fn('Done: moved', 'set_next', { value: 'end' }),
  /* 6 */ fn('Schedules filed: mark it met', 'complete_event', { event_id: '{{event_id}}', resolution: 'met' }, null, retry),
  /* 7 */ fn('Done', 'set_next', { value: 'end' }),
  /* 8 */ fn('Was there ever one?', 'get_events', { ...EVENT, status: 'all', limit: 1 }, { any_count: '{{this.output.count}}' }, retry),
  /* 9 */ fn('Only create it if there never was', 'evaluate_condition', { variable: 'any_count', operator: '<', value: 1, then: 10, else: 7 }),
  /* 10 */ fn('Create it on the court\'s date', 'create_event', { event_type: 'Schedules Deadline', event_title: 'Schedules Deadline — {{case_name}} ({{docket}})',
    event_link_type: 'case_number', event_link_id: '{{docket}}', event_date: '{{due_iso}}', event_all_day: true,
    event_note: 'Date from the court\'s Notice of Missing Documents.' }, null, retry),
  /* 11 */ fn('Done: created', 'set_next', { value: 'end' }),
  /* 12 */ fn('Task: set the deadline by hand', 'create_task',
    { title: 'Set the schedules deadline by hand: {{docket}}',
      description: 'The court sent a notice about the schedules, but YisraCase could not read it.\n\nCourt email: {{subject}}\nDocket number read: {{docket}}\nSchedules due date read: {{due_iso}}\n\nOpen the court email and put the date it gives for the schedules on the case\'s Schedules Deadline event.',
      assigned_to: '{{setting.office_alerts_to.id}}', assigned_by: 0, source: 'court_schedules', dedupe_key: 'sched:{{message_id}}' }, null, retry) ];

const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x))
  ? Object.keys(x).sort().reduce((o, key) => (o[key] = x[key], o), {}) : x);
const same = (a, b) => canon(a) === canon(b);
const J = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const fail = (m, extra) => { console.error('NO-GO — paste this to Claude:', m, extra ?? ''); throw new Error(m); };
const view = (s) => ({ label: s.label ?? null, type: s.type, config: J(s.config), error_policy: J(s.error_policy) ?? null });
const stepsMatch = (rows) => rows.length === STEPS.length && rows.every((r, i) => same(view(r), view(STEPS[i])));
const testStep = (step, variables, dry_run) => apiSend('/workflows/test-step', 'POST', { step, variables, dry_run });
const day = (v) => String(v || '').slice(0, 10);
const getEvent = async (id, docket) => { const e = (await apiSend('/api/events/' + id, 'GET')).data;
  if (!e || e.event_type !== 'Schedules Deadline' || e.event_link_id !== docket) fail('event ' + id + ' is not the schedules deadline of ' + docket, e);
  return e; };

// ── 0. the server knows the functions; what exists already ──
const meta = (await apiSend('/workflows/functions', 'GET')).meta || {};
const missing = STEPS.map((s) => s.config.function_name).filter((n) => !meta[n]);
if (missing.length) fail('this server lacks: ' + missing.join(', '));
const wfs = ((await apiSend('/workflows', 'GET', { search: NAME, limit: 100 })).workflows || []).filter((w) => w.name === NAME);
const allRules = (await apiSend('/api/email-ingest/rules', 'GET')).rules || [];
const rules = allRules.filter((r) => r.name === NAME);
if (!allRules.length) fail('the rule list came back empty — wrong window?');
if (wfs.length > 1 || rules.length > 1) fail('more than one workflow or rule has this name', { wfs: wfs.map((w) => w.id), rules: rules.map((r) => r.id) });

// ── 1. match + transform on stored court emails; the event lookup; every step ──
const matches = async (exec_id) => { const r = ((await apiSend('/api/email-ingest/rules/test-match', 'POST',
  { match_mode: 'conditions', match_config: MATCH, exec_id, include_misses: true })).rows || [])[0];
  if (!r || typeof r.matched !== 'boolean') fail('no match answer for event ' + exec_id, r); return r.matched; };
for (const id of NEG) if (await matches(id)) fail('event ' + id + ' matches and must not');
let sample = null;
for (const id of Object.keys(POS).map(Number)) {
  const [docket, kind, iso] = POS[id];
  if (!(await matches(id))) fail('court email ' + id + ' does not match');
  const t = await apiSend('/api/email-ingest/rules/test-transform', 'POST', { transform_mode: 'code', transform_config: { code: CODE }, exec_id: id });
  if (!t.transform || !t.transform.ok) fail('the transform fails on event ' + id, t.transform);
  const o = t.transform.output;
  if (o.docket !== docket || o.kind !== kind || o.due_iso !== iso || !o.message_id || !o.case_name) fail('event ' + id + ' read wrong', o);
  const q = await testStep(STEPS[7], o, false);
  if (!q || q.success !== true || !(Number(q.set_vars && q.set_vars.any_count) > 0)) fail('no schedules deadline found for ' + docket, q);
  if (iso) sample = { ...o, event_id: 1, event_shown: 'x', open_count: 1, any_count: 1 };
  console.log('email ' + id + ': ' + docket + ' ' + kind + (iso ? ' ' + iso : ''));
}
for (let i = 0; i < STEPS.length; i++) {
  const r = await testStep(STEPS[i], sample, true);
  if (!r || r.success !== true || r.validation_error || r.setting_ref_error) fail('step ' + (i + 1) + ' does not validate', r);
  const loose = (r.unresolved_placeholders || []).filter((p) => !/^\{\{this[.}]/.test(String(p)));
  if (loose.length) fail('step ' + (i + 1) + ' has placeholders nothing fills', loose);
}
console.log(Object.keys(POS).length + ' court emails read correctly, ' + NEG.length + ' lookalikes ignored, all ' + STEPS.length + ' steps validate');

// ── what the repair would do ──
const repairs = [];
{ const [id, docket, from, to] = OPEN; const e = await getEvent(id, docket);
  if (e.event_status === 'Scheduled' && day(e.event_date) === from) repairs.push([id, docket + ': move ' + from + ' → ' + to, { event_date: to, event_note: NOTE }]);
  else if (e.event_resolution === 'missed' && day(e.event_date) === from) repairs.push([id, docket + ': reopen on ' + to, { event_status: 'Scheduled', event_date: to, event_note: NOTE }]);
  else console.log(docket + ': already ' + e.event_status + ' ' + day(e.event_date) + ', left alone'); }
for (const [id, docket] of ONTIME) { const e = await getEvent(id, docket);
  if (e.event_status === 'Completed' && e.event_resolution === 'missed') repairs.push([id, docket + ': missed → met', { event_resolution: 'met' }]);
  else console.log(docket + ': already ' + e.event_status + '/' + e.event_resolution + ', left alone'); }
repairs.forEach((r) => console.log('repair event ' + r[0] + ' — ' + r[1]));
if (DRY) { console.log('GO (dry run) — nothing was written. Next: set DRY = false and run again.'); return; }

// ── 2. the workflow ──
let wfId = wfs.length ? Number(wfs[0].id) : null;
if (wfId == null) {
  const r = await apiSend('/workflows/bulk', 'POST', { name: NAME, description: WF_DESCRIPTION, steps: STEPS });
  wfId = Number(r.workflowId);
  if (!(wfId > 0) || r.stepCount !== STEPS.length) fail('bulk create answered oddly', r);
}
let wf = await apiSend('/workflows/' + wfId, 'GET');
if (Number(wf.workflow.active) !== 1 || !stepsMatch(wf.steps || [])) fail('workflow ' + wfId + ' is inactive or its steps differ', wf.workflow);
if (wf.has_draft) {
  if (Number(wf.workflow.current_version) !== 0 || Number(wf.workflow.draft_version) !== 1) fail('workflow ' + wfId + ' has an unexpected draft', wf.workflow);
  await apiSend('/workflows/' + wfId + '/publish', 'POST', { expected_base: { draft_version: 1, step_count: STEPS.length } });
  wf = await apiSend('/workflows/' + wfId, 'GET');
}
if (wf.has_draft || Number(wf.workflow.current_version) !== 1 || !stepsMatch(wf.steps || [])) fail('workflow ' + wfId + ' is not published v1', wf.workflow);

// ── 3. the rule, born with its one action ──
let ruleId = rules.length ? Number(rules[0].id) : null;
if (ruleId == null) {
  const r = await apiSend('/api/email-ingest/rules', 'POST', { name: NAME, description: RULE_DESCRIPTION, active: 1, position: 105,
    match_mode: 'conditions', match_config: MATCH, transform_mode: 'code', transform_config: { code: CODE },
    actions: [{ action_type: 'workflow', name: NAME, position: 0, active: 1, config: { workflow_id: wfId } }] });
  ruleId = Number(r && r.rule && r.rule.id);
  if (!(ruleId > 0)) fail('rule create answered oddly', r);
}
const rule = (await apiSend('/api/email-ingest/rules/' + ruleId, 'GET')).rule;
const acts = rule.actions || [];
if (Number(rule.active) !== 1 || rule.match_mode !== 'conditions' || rule.transform_mode !== 'code' ||
  !same(J(rule.match_config), MATCH) || (J(rule.transform_config) || {}).code !== CODE) fail('rule ' + ruleId + ' is not as written', rule);
if (acts.length !== 1 || acts[0].action_type !== 'workflow' || Number(acts[0].active) !== 1 ||
  !same(J(acts[0].config), { workflow_id: wfId })) fail('rule ' + ruleId + ' does not carry exactly the one workflow action', acts);

// ── 4. the repair ──
for (const [id, what, patch] of repairs) {
  const e = (await apiSend('/api/events/' + id, 'PATCH', patch)).data;
  if (!e || (patch.event_date && (day(e.event_date) !== patch.event_date || e.event_status !== 'Scheduled')) ||
    (patch.event_resolution && e.event_resolution !== patch.event_resolution)) fail('event ' + id + ' did not take the repair', e);
  console.log('done: ' + what);
}
console.log('GO — live: rule ' + ruleId + ' starts workflow ' + wfId + '; ' + repairs.length + ' event(s) repaired.');
})();
