// ref/migrations/2026-12-23_court_petition_intake.console.js
// Docket numbers and names below are placeholders (this repo is public); the copy
// that runs, with the real ones, is in the gitignored local/ folder.
//
// Court: Voluntary Petition (workflow 23, email rule 8) records the filing
// itself — replaces the Pabbly workflow "Case Filed: Voluntary Petition", which
// called POST /api/intake/petition. Needs the intake_petition function deployed.
// Paste into the main YisraCase tab's DevTools console (apiSend).
//
//   workflow 23, new steps 2–4 between the audit email and the deadline steps:
//     2 intake_petition   docket, chapter and date onto the client's case → filed
//     3 anything to check? no → 5
//     4 task              what a person must finish (also when step 2 failed)
//   rule 8: the debtor's name is read to the end of its line. The old pattern
//     stopped at the first hyphen, apostrophe, comma or digit ("O'Brien" → "O").
//
// Pabbly's other steps are not carried over: the client's "We filed your case!"
// email with the questionnaire and its reminders (trigger rule 23 → workflow 51)
// and the staff notice (rule 19 → workflow 52) already run here when a case
// reaches "filed"; the Clio lookup is dropped (Fred, 2026-12-23).
//
// DRY = true proves the name pattern on stored petitions and writes nothing.
// DRY = false does the same, then writes. Re-runnable. Once it says GO, switch
// the Pabbly workflow off. Rollback: republish the previous version of workflow
// 23, and put the old pattern (OLD_NAME below) back in rule 8.
(async () => {
const DRY = true;
const WF = 23; const RULE = 8; const NAME = 'Court: Voluntary Petition';
const OLD_NAME = 'regex:Case Name[^A-Za-z]+([A-Za-z. ]+[A-Za-z])';
const NEW_NAME = 'regex:Case Name[^A-Za-z0-9]+([^*<\n\r]+?) *(Case Number|[*<\n\r])';
// Stored petitions (email_ingest_executions ids) → docket, chapter, debtor, filing date.
const POS = {
  36112: ['26-00012', '13', 'Debtor A', '12/10/2026'], 33315: ['26-00005', '7', 'Debtor B', '11/16/2026'],
  30647: ['26-00010', '7', 'Debtor C', '10/31/2026'], 30625: ['26-00008', '7', 'Debtor D', '10/31/2026'],
  30585: ['26-00009', '13', 'Debtor E', '10/31/2026'], 23411: ['26-00006', '13', 'Debtor F', '10/7/2026'],
  22542: ['26-00011', '13', 'Debtor G', '10/5/2026'], 20780: ['26-00007', '13', 'Debtor H', '9/22/2026'],
  18496: ['26-00013', '11', 'SAMPLE COMPANY, INC.', '9/3/2026'] };

const fn = (label, function_name, params, set_vars, error_policy) => Object.assign(
  { label, type: 'internal_function', config: Object.assign({ function_name, params }, set_vars ? { set_vars } : {}) },
  error_policy ? { error_policy } : {});
const retry = { strategy: 'retry_then_abort', max_retries: 2, backoff_seconds: 20 };
const INTAKE = fn('Record the filing on the client\'s case', 'intake_petition',
  { case_name: '{{case_name}}', case_number: '{{case_number}}', chapter: '{{chapter}}', file_date: '{{file_date}}' },
  { intake_review: '{{this.output.needs_review}}', intake_reason: '{{this.output.review_reason}}', intake_case: '{{this.output.case_id}}' },
  { strategy: 'retry_then_ignore', max_retries: 2, backoff_seconds: 20 });
const CHECK = fn('Anything for a person to check?', 'evaluate_condition', { variable: 'intake_review', operator: '==', value: 'no', then: 5, else: 4 });
const TASK = fn('Task: finish the filing by hand', 'create_task',
  { title: 'Check the new filing: {{case_name}} ({{case_number}})',
    description: 'The court sent a filed petition, and it needs a person.\n\nDebtor: {{case_name}}\nDocket number: {{case_number}}\nChapter: {{chapter}}\nFiled: {{file_date}}\nYisraCase case: {{intake_case}}\n\nWhat to check: {{intake_reason}}\n\nIf that is blank, YisraCase could not record the filing at all. If the case is still not marked Filed, put the docket number, chapter and filing date on it and move it to Filed: that is what sends the client the "We filed your case!" email and the questionnaire.',
    assigned_to: '{{setting.default_task_assignee.id}}', assigned_by: 0, source: 'petition_intake', dedupe_key: 'petition:{{case_number}}' },
  null, { strategy: 'retry_then_ignore', max_retries: 2, backoff_seconds: 20 });
const NEW_STEPS = [INTAKE, CHECK, TASK];

const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x))
  ? Object.keys(x).sort().reduce((o, key) => (o[key] = x[key], o), {}) : x);
const same = (a, b) => canon(a) === canon(b);
const J = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const fail = (m, extra) => { console.error('NO-GO — paste this to Claude:', m, extra ?? ''); throw new Error(m); };
const view = (s) => ({ label: s.label ?? null, type: s.type, config: J(s.config), error_policy: J(s.error_policy) ?? null });
const testStep = (step, variables, dry_run) => apiSend('/workflows/test-step', 'POST', { step, variables, dry_run });

const fnsOf = (rows) => rows.map((s) => J(s.config).function_name);
const OLD_FNS = ['send_email', 'transform', 'create_event'];
const isNew = (rows) => rows.length === 6 && NEW_STEPS.every((s, i) => same(view(rows[i + 1]), view(s))) &&
  same(fnsOf([rows[0], rows[4], rows[5]]), OLD_FNS);

// ── 0. what is there now ──
const meta = (await apiSend('/workflows/functions', 'GET')).meta || {};
if (!meta.intake_petition) fail('this server has no intake_petition yet — deploy first');
const wf0 = await apiSend('/workflows/' + WF, 'GET');
if (wf0.workflow.name !== NAME || Number(wf0.workflow.active) !== 1) fail('workflow ' + WF + ' is not the active "' + NAME + '"', wf0.workflow);
if (wf0.has_draft) fail('workflow ' + WF + ' has an unpublished draft — publish or discard it first', wf0.workflow);
const wfDone = isNew(wf0.steps);
if (!wfDone && !same(fnsOf(wf0.steps), OLD_FNS)) fail('workflow ' + WF + ' has other steps than expected', fnsOf(wf0.steps));
const readRule = async () => (await apiSend('/api/email-ingest/rules/' + RULE, 'GET')).rule;
const rule0 = await readRule();
const acts = rule0.actions || [];
if (rule0.name !== NAME || Number(rule0.active) !== 1 || rule0.transform_mode !== 'mapper' || acts.length !== 1 ||
  acts[0].action_type !== 'workflow' || !same(J(acts[0].config), { workflow_id: WF })) fail('rule ' + RULE + ' is not as expected', rule0);
const conf0 = J(rule0.transform_config);
const nameOf = (conf) => (conf.find((r) => r.to === 'case_name') || { transforms: [] }).transforms[0];
if (![OLD_NAME, NEW_NAME].includes(nameOf(conf0))) fail('rule ' + RULE + ' reads the name some other way', conf0);
const CONF = conf0.map((r) => (r.to === 'case_name' ? { ...r, transforms: [NEW_NAME, 'trim'] } : r));

// ── 1. the new pattern on stored petitions, and the new steps ──
let sample = null;
for (const id of Object.keys(POS).map(Number)) {
  const t = await apiSend('/api/email-ingest/rules/test-transform', 'POST', { transform_mode: 'mapper', transform_config: CONF, exec_id: id });
  const o = t.transform && t.transform.ok && t.transform.output;
  if (!o || !same([o.case_number, o.chapter, o.case_name, o.file_date], POS[id])) fail('petition ' + id + ' read wrong', o || t.transform);
  sample = o;
}
for (const step of NEW_STEPS) {
  const r = await testStep(step, { ...sample, intake_review: 'yes', intake_reason: 'x', intake_case: 'x' }, true);
  if (!r || r.success !== true || r.validation_error || r.setting_ref_error) fail('step "' + step.label + '" does not validate', r);
  const loose = (r.unresolved_placeholders || []).filter((p) => !/^\{\{this[.}]/.test(String(p)));
  if (loose.length) fail('step "' + step.label + '" has placeholders nothing fills', loose);
}
console.log(Object.keys(POS).length + ' stored petitions read correctly; the 3 new steps validate');
if (DRY) { console.log('GO (dry run) — nothing was written. Next: set DRY = false and run again.'); return; }

// ── 2. rule 8 first: the old workflow only gains a better name from it ──
if (nameOf(conf0) !== NEW_NAME) await apiSend('/api/email-ingest/rules/' + RULE, 'PUT', { transform_config: CONF });
const rule1 = await readRule();
if (!same(J(rule1.transform_config), CONF) || (rule1.actions || []).length !== 1 || Number(rule1.active) !== 1) fail('rule ' + RULE + ' is not as written', rule1);

// ── 3. workflow 23: insert intake at 2, the task at 3, then the check before it ──
if (!wfDone) {
  const undo = async (m, x) => { await apiSend('/workflows/' + WF + '/discard-draft', 'POST', {}); fail(m + ' — the draft was discarded; the live workflow is unchanged', x); };
  let base = { draft_version: null, step_count: 3 };
  for (const [stepNumber, step] of [[2, INTAKE], [3, TASK], [3, CHECK]]) {
    try { await apiSend('/workflows/' + WF + '/steps', 'POST', { stepNumber, ...step, expected_base: base }); }
    catch (e) { if (base.draft_version == null) throw e; await undo('step "' + step.label + '" was refused', e && e.message); }
    const d = await apiSend('/workflows/' + WF, 'GET');
    base = { draft_version: Number(d.workflow.draft_version), step_count: base.step_count + 1 };
  }
  const d = await apiSend('/workflows/' + WF, 'GET');
  const kept = [d.steps[0], d.steps[4], d.steps[5]].map((s) => s && view(s));
  if (!d.has_draft || !isNew(d.steps) || !same(kept, wf0.steps.map(view))) await undo('the draft is not the intended workflow', d.steps);
  try { await apiSend('/workflows/' + WF + '/publish', 'POST', { expected_base: base }); }
  catch (e) { await undo('publishing was refused', e && e.message); }
}
const wf1 = await apiSend('/workflows/' + WF, 'GET');
if (wf1.has_draft || !isNew(wf1.steps)) fail('workflow ' + WF + ' is not published as intended', wf1.workflow);
console.log('GO — live: workflow ' + WF + ' v' + wf1.workflow.current_version + ' records each petition itself. Next: switch the Pabbly workflow "Case Filed: Voluntary Petition" off.');
})();
