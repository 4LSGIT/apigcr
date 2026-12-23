// ref/migrations/2026-12-23_court_installments.console.js
// Docket numbers and names below are placeholders (this repo is public); the copy
// that runs, with the real ones, is in the gitignored local/ folder.
//
// Court: filing fee installment orders — replaces the Pabbly workflow
// "Filing Fee Installments". Paste into the main YisraCase tab's DevTools
// console (apiSend).
//
// The court grants installments under two docket events:
//   "Order on Application for Individuals to Pay Filing Fee In Installments"
//       … Final Installment Payment due by 1/28/2027.
//   "Pay Filing Fee in Installments (text)"
//       … The Final Installment in the amount of $313.00 is due by 01/05/2027.
// Pabbly only knew the first; three cases got the second and had no date.
//
//   1. creates + publishes the workflow: finds the case by docket number and
//      writes cases.final_installment; a due date it cannot read, or a docket
//      no case carries, becomes a task for the office (office_alerts_to)
//   2. creates the email rule that starts it
//
// Pabbly also copied the date to Clio; that is dropped (Fred, 2026-12-23).
//
// DRY = true proves it on stored court emails and writes nothing. DRY = false
// does the same, then writes. Re-runnable: a finished part is recognized and
// skipped. Once it says GO, switch the Pabbly workflow off.
(async () => {
const DRY = true;
const NAME = 'Court: filing fee installments';
// Stored events (email_ingest_executions ids, read 2026-12-23) → docket, due date.
const POS = {
  36870: ['26-00005', '2027-02-01'], 31463: ['26-00006', '2027-01-05'], 25298: ['26-00007', '2026-12-04'], // (text)
  33371: ['26-00008', '2027-02-26'], 31356: ['26-00009', '2027-01-28'], 31353: ['26-00010', '2027-03-01'],
  22980: ['26-00011', '2027-01-04'] }; // this one also names a first and a second installment
// The application, a fee receipt, the final-payment notice and its certificate, a fee-status change.
const NEG = [36117, 34794, 33308, 33336, 20153];
const WF_DESCRIPTION = 'Started by the email rule of the same name for each court order letting a client pay the filing fee ' +
  'in installments. Writes the final due date to the case (final_installment). If the date cannot be read, or no case has ' +
  'the docket number, the office gets a task. Replaced the Pabbly workflow "Filing Fee Installments" ' +
  '(ref/migrations/2026-12-23_court_installments.console.js).';
const RULE_DESCRIPTION = 'Both forms of the installment order: "Order on Application for Individuals to Pay Filing Fee In ' +
  'Installments" and "Pay Filing Fee in Installments (text)". Not the application itself, and not payment receipts.';

const MATCH = { operator: 'and', conditions: [
  { op: 'equals', path: 'from.email', value: 'mieb_ecfadmin@mieb.uscourts.gov' },
  { operator: 'or', conditions: [
    { op: 'contains', path: 'subject', value: '"Order on Application for Individuals to Pay Filing Fee In Installments"' },
    { op: 'contains', path: 'subject', value: '"Pay Filing Fee in Installments (text)"' } ] } ] };

const CODE = String.raw`// Installment order -> docket number + final due date. Whatever cannot be read
// is left '' and the workflow turns it into a task; nothing is guessed.
var subject = String(input.subject || '').replace(/\s+/g, ' ').trim();
var text = String(input.text || input.html || input.body || '')
  .replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ');
var dm = /^(\d{2}-\d{5})\b/.exec(subject);
var due = /Final Installment (?:Payment |in the amount of \$?[\d,.]{1,12} is )?due by (\d{1,2})\/(\d{1,2})\/(\d{4})\b/i.exec(text);
var iso = '';
if (due) {
  var p = function (n) { return (n.length < 2 ? '0' : '') + n; };
  var s = due[3] + '-' + p(due[1]) + '-' + p(due[2]);
  var d = new Date(s + 'T00:00:00Z');
  if (!isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s) iso = s;
}
return {
  docket: dm ? dm[1] : '',
  due_iso: iso,
  subject: subject,
  message_id: (input.headers && input.headers.message_id) || null
};
`;

const fn = (label, function_name, params, set_vars, error_policy) => Object.assign(
  { label, type: 'internal_function', config: Object.assign({ function_name, params }, set_vars ? { set_vars } : {}) },
  error_policy ? { error_policy } : {});
const retry = { strategy: 'retry_then_abort', max_retries: 2, backoff_seconds: 20 };
const STEPS = [
  /* 1 */ fn('Could we read the due date?', 'evaluate_condition', { variable: 'due_iso', operator: 'is_not_empty', then: 2, else: 6 }),
  /* 2 */ fn('Find the case by docket number', 'query_db',
    { select: ['cases.case_id'], from: 'cases', where: [{ column: 'cases.case_number', op: '=', value: '{{docket}}' }],
      format: 'first', output_var: 'found' }, { case_id: '{{this.output.case_id}}' }, retry),
  /* 3 */ fn('Is the case in YisraCase?', 'evaluate_condition', { variable: 'case_id', operator: 'is_not_empty', then: 4, else: 6 }),
  /* 4 */ fn('Write the final installment date', 'update_case',
    { case_id: '{{case_id}}', fields: { final_installment: '{{due_iso}}' } }, null, retry),
  /* 5 */ fn('Done', 'set_next', { value: 'end' }),
  /* 6 */ fn('Task: enter the date by hand', 'create_task',
    { title: 'Enter the filing fee installment date by hand: {{docket}}',
      description: 'The court approved filing fee installments, but YisraCase could not record the final due date.\n\nCourt email: {{subject}}\nDocket number read: {{docket}}\nDue date read: {{due_iso}}\n\nA blank above is what could not be read. If both are filled in, no case has that docket number yet. Open the court email, then put the date in Final Installment on the case.',
      assigned_to: '{{setting.office_alerts_to.id}}', assigned_by: 0, source: 'court_installments', dedupe_key: 'ffi:{{message_id}}' },
    null, retry) ];

const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x))
  ? Object.keys(x).sort().reduce((o, key) => (o[key] = x[key], o), {}) : x);
const same = (a, b) => canon(a) === canon(b);
const J = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const fail = (m, extra) => { console.error('NO-GO — paste this to Claude:', m, extra ?? ''); throw new Error(m); };
const view = (s) => ({ label: s.label ?? null, type: s.type, config: J(s.config), error_policy: J(s.error_policy) ?? null });
const stepsMatch = (rows) => rows.length === STEPS.length && rows.every((r, i) => same(view(r), view(STEPS[i])));
const testStep = (step, variables, dry_run) => apiSend('/workflows/test-step', 'POST', { step, variables, dry_run });

// ── 0. the server knows the functions; what exists already ──
const meta = (await apiSend('/workflows/functions', 'GET')).meta || {};
const missing = STEPS.map((s) => s.config.function_name).filter((n) => !meta[n]);
if (missing.length) fail('this server lacks: ' + missing.join(', '));
const wfs = ((await apiSend('/workflows', 'GET', { search: NAME, limit: 100 })).workflows || []).filter((w) => w.name === NAME);
const allRules = (await apiSend('/api/email-ingest/rules', 'GET')).rules || [];
const rules = allRules.filter((r) => r.name === NAME);
if (!allRules.length) fail('the rule list came back empty — wrong window?');
if (wfs.length > 1 || rules.length > 1) fail('more than one workflow or rule has this name', { wfs: wfs.map((w) => w.id), rules: rules.map((r) => r.id) });

// ── 1. match + transform on stored court emails, and the case each one finds ──
const matches = async (exec_id) => { const r = ((await apiSend('/api/email-ingest/rules/test-match', 'POST',
  { match_mode: 'conditions', match_config: MATCH, exec_id, include_misses: true })).rows || [])[0];
  if (!r || typeof r.matched !== 'boolean') fail('no match answer for event ' + exec_id, r); return r.matched; };
for (const id of NEG) if (await matches(id)) fail('event ' + id + ' matches and must not');
let sample = null;
for (const id of Object.keys(POS).map(Number)) {
  const [docket, iso] = POS[id];
  if (!(await matches(id))) fail('installment order ' + id + ' does not match');
  const t = await apiSend('/api/email-ingest/rules/test-transform', 'POST', { transform_mode: 'code', transform_config: { code: CODE }, exec_id: id });
  if (!t.transform || !t.transform.ok) fail('the transform fails on event ' + id, t.transform);
  const o = t.transform.output;
  if (o.docket !== docket || o.due_iso !== iso || !o.message_id) fail('event ' + id + ' read wrong', o);
  const q = await testStep(STEPS[1], o, false);
  const caseId = q && q.success === true && q.set_vars && q.set_vars.case_id;
  if (!caseId) fail('no case found for ' + docket, q);
  sample = { ...o, case_id: caseId };
  console.log('event ' + id + ': ' + docket + ' → ' + iso + ', case ' + caseId);
}
for (let i = 0; i < STEPS.length; i++) {
  const r = await testStep(STEPS[i], sample, true);
  if (!r || r.success !== true || r.validation_error || r.setting_ref_error) fail('step ' + (i + 1) + ' does not validate', r);
  const loose = (r.unresolved_placeholders || []).filter((p) => !/^\{\{this[.}]/.test(String(p)));
  if (loose.length) fail('step ' + (i + 1) + ' has placeholders nothing fills', loose);
}
console.log(Object.keys(POS).length + ' orders read correctly, ' + NEG.length + ' lookalikes ignored, all ' + STEPS.length + ' steps validate');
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
  const r = await apiSend('/api/email-ingest/rules', 'POST', { name: NAME, description: RULE_DESCRIPTION, active: 1, position: 104,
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
console.log('GO — live: rule ' + ruleId + ' starts workflow ' + wfId + ' for every installment order. Next: switch the Pabbly workflow "Filing Fee Installments" off.');
})();
