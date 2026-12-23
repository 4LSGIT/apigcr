// ref/migrations/2026-12-23_court_staff_notices.console.js
// Docket numbers and names below are placeholders (this repo is public); the copy
// that runs, with the real ones, is in the gitignored local/ folder.
//
// Court notices for staff — replaces what is left of the Pabbly workflow
// "court emails". Paste into the main YisraCase tab's DevTools console
// (apiSend).
//
// Creates two email rules, each with one send_email action:
//   "Court: show cause / fee extension → billing"  to the Billing tasks person
//       "Order to Show Cause on Dismissal of Case for Failure to Pay",
//       "Minute Entry. Order to Show Cause Dissolved", "Order to Extend"
//   "Court: Schedules A-J filed → Rena"
// The subject lines start as Pabbly's did, so mailbox filters keep working.
// (Ch 7 fee waiver orders already have rule 16; logging is rule 15.)
//
// DRY = true proves both on stored court emails and writes nothing. DRY = false
// does the same, then writes. Re-runnable: a rule that exists as written is
// skipped. Once it says GO, switch the Pabbly workflow off.
(async () => {
const DRY = true;
const FROM = 'mieb_ecfadmin@mieb.uscourts.gov';

const CODE_BILLING = String.raw`// Show cause / dissolved / fee extension -> a short email for billing.
// Always sends: what cannot be read is said so, never guessed.
var clean = function (s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); };
var esc = function (s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); };
var subj = clean(input.subject);
var text = clean(String(input.text || input.html || input.body || '')
  .replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
  .replace(/&#39;|&apos;/gi, "'").replace(/&quot;/gi, '"').replace(/&amp;/gi, '&').replace(/\*/g, ' '));
var cut = function (from, to, max) {
  var a = text.indexOf(from); if (a < 0) return '';
  a += from.length; var b = text.indexOf(to, a);
  return clean(text.slice(a, Math.min(b < 0 ? a + max : b, a + max)));
};
var cm = /^(\d{2}-\d{5}(?:-[a-z]{2,4})?)\b/i.exec(subj);
var docketNo = cm ? cm[1] : '(case number not read)';
var debtor = cut('Case Name:', 'Case Number:', 200);
var ruling = cut('Docket Text:', 'The following document', 1500);
var kind = /Show Cause Dissolved/i.test(subj) ? 'Order to Show Cause Dissolved'
  : (/Show Cause/i.test(subj) ? 'Show Cause' : 'Order to Extend');
var extra = '';
var m;
if (kind === 'Show Cause') {
  m = /hearing to be held on (\d{1,2}\/\d{1,2}\/\d{4})(?: at (\d{1,2}:\d{2} [AP]M))?/i.exec(ruling);
  if (m) extra = 'hearing ' + m[1] + (m[2] ? ' ' + m[2] : '');
} else if (kind === 'Order to Extend') {
  m = /Filing Fee to (\d{1,2}\/\d{1,2}\/\d{4})/i.exec(ruling);
  extra = m ? 'extended to ' + m[1] : '';
}
var row = function (k, v) { return '<tr><td style="padding:2px 14px 2px 0;color:#555"><b>' + k + '</b></td><td>' + esc(v) + '</td></tr>'; };
return {
  subject: kind + ' - ' + docketNo + (extra ? ' (' + extra + ')' : ''),
  html: '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#222;line-height:1.5"><table>' +
    row('Debtor', debtor || '(not read)') + row('Case', docketNo) + (extra ? row('Date', extra) : '') + '</table>' +
    '<p style="margin:12px 0 4px"><b>Court&#39;s docket text:</b></p>' +
    '<p style="margin:0;padding:8px 10px;background:#f4f4f4;border-left:3px solid #bbb">' +
    esc(ruling || '(could not read it - see the original court email)') + '</p>' +
    (kind === 'Order to Extend' && !extra ? '<p>The court did not state the new due date in its email. It is in the order itself.</p>' : '') + '</div>'
};
`;

const CODE_SCHEDULES = String.raw`// Schedules A-J filed -> the reminder to update the spreadsheet.
var clean = function (s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); };
var esc = function (s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); };
var text = clean(String(input.text || input.html || input.body || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\*/g, ' '));
var cm = /^(\d{2}-\d{5}(?:-[a-z]{2,4})?)\b/i.exec(clean(input.subject));
var docketNo = cm ? cm[1] : '(case number not read)';
var a = text.indexOf('Case Name:'), b = text.indexOf('Case Number:');
var debtor = (a >= 0 && b > a && b - a < 220) ? clean(text.slice(a + 10, b)) : '';
var f = /and filed on (\d{1,2}\/\d{1,2}\/\d{4})/i.exec(text);
return {
  subject: 'Schedules filed for case ' + docketNo,
  html: '<p>Schedules were filed for case <b>' + esc(docketNo) + '</b>' + (debtor ? ' (' + esc(debtor) + ')' : '') +
    (f ? ' on ' + f[1] : '') + '.</p>' +
    '<p>Please check Schedule B for garnishments and Schedule D for a secured claim on a car and update the spreadsheet!</p>'
};
`;

const subjectIs = (v) => ({ op: 'contains', path: 'subject', value: '"' + v + '"' });
const from = { op: 'equals', path: 'from.email', value: FROM };
const mail = (to) => ({ function_name: 'send_email', params_mapping: { to, from: "'automations@4lsg.com'", subject: 'subject', html: 'html' } });
// want: stored event (email_ingest_executions id, read 2026-12-23) → the exact subject line.
const RULES = [
  { name: 'Court: show cause / fee extension → billing', position: 105,
    description: 'Emails the Billing tasks person when the court orders a client to show cause for not paying the filing fee, dissolves that order, or extends the time to pay.',
    match: { operator: 'and', conditions: [from, { operator: 'or', conditions: [
      subjectIs('Order to Show Cause on Dismissal of Case for Failure to Pay'),
      subjectIs('Minute Entry. Order to Show Cause Dissolved'), subjectIs('Order to Extend') ] }] },
    code: CODE_BILLING, action: mail('{{setting.billing_tasks_to.email}}'),
    want: {
      33645: 'Show Cause - 26-00014-mar (hearing 1/20/2027 02:00 PM)',
      25055: 'Show Cause - 26-00015-tjt (hearing 10/28/2026 09:00 AM)',
      33380: 'Order to Show Cause Dissolved - 26-00016-mar',
      18271: 'Order to Show Cause Dissolved - 26-00017-mar',
      34849: 'Order to Extend - 26-00002-mlo',
      22127: 'Order to Extend - 26-00001-mlo (extended to 05/10/2027)' } },
  { name: 'Court: Schedules A-J filed → Rena', position: 106,
    description: 'Emails Rena when a client\'s Schedules A-J are filed, to check Schedules B and D and update the spreadsheet.',
    match: { operator: 'and', conditions: [from, subjectIs('Schedules A-J')] },
    code: CODE_SCHEDULES, action: mail("'rena@4lsg.com'"),
    want: {
      35077: 'Schedules filed for case 26-00005-lsg', 33291: 'Schedules filed for case 26-00008-prh',
      26852: 'Schedules filed for case 26-00011-mar' } } ];
// Amended-schedule cover sheet, the debtor's declaration, motions and orders to
// extend other things, a motion about the schedules deadline, an installment order.
const NEG = [37279, 35084, 36813, 36629, 33835, 29057, 23403, 36870];

const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x))
  ? Object.keys(x).sort().reduce((o, key) => (o[key] = x[key], o), {}) : x);
const same = (a, b) => canon(a) === canon(b);
const J = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const fail = (m, extra) => { console.error('NO-GO — paste this to Claude:', m, extra ?? ''); throw new Error(m); };
const checkRule = async (id, R) => {
  const r = (await apiSend('/api/email-ingest/rules/' + id, 'GET')).rule; const a = r.actions || [];
  if (Number(r.active) !== 1 || r.match_mode !== 'conditions' || r.transform_mode !== 'code' || !same(J(r.match_config), R.match) ||
    (J(r.transform_config) || {}).code !== R.code) fail('rule ' + id + ' is not as written', r);
  if (a.length !== 1 || a[0].action_type !== 'internal_function' || Number(a[0].active) !== 1 || !same(J(a[0].config), R.action)) fail('rule ' + id + ' does not carry exactly its one email action', a);
};

const all = (await apiSend('/api/email-ingest/rules', 'GET')).rules || [];
if (!all.length) fail('the rule list came back empty — wrong window?');
for (const R of RULES) {
  const mine = all.filter((r) => r.name === R.name);
  if (mine.length > 1) fail('more than one rule is named ' + R.name);
  R.id = mine.length ? Number(mine[0].id) : null;
  const matches = async (exec_id) => { const r = ((await apiSend('/api/email-ingest/rules/test-match', 'POST',
    { match_mode: 'conditions', match_config: R.match, exec_id, include_misses: true })).rows || [])[0];
    if (!r || typeof r.matched !== 'boolean') fail('no match answer for event ' + exec_id, r); return r.matched; };
  const others = RULES.filter((x) => x !== R).flatMap((x) => Object.keys(x.want).map(Number));
  for (const id of NEG.concat(others)) if (await matches(id)) fail(R.name + ': event ' + id + ' matches and must not');
  for (const id of Object.keys(R.want).map(Number)) {
    if (!(await matches(id))) fail(R.name + ': event ' + id + ' does not match');
    const t = await apiSend('/api/email-ingest/rules/test-transform', 'POST', { transform_mode: 'code', transform_config: { code: R.code },
      exec_id: id, params_mappings: [{ label: 'email', mapping: R.action.params_mapping }] });
    if (!t.transform || !t.transform.ok) fail('the transform fails on event ' + id, t.transform);
    const o = t.transform.output;
    if (o.subject !== R.want[id] || /not read/.test(o.html)) fail('event ' + id + ' read wrong', o);
    const p = ((t.resolved_params || [])[0] || {}).params || {};
    if (!/^[^@\s]+@[^@\s]+$/.test(String(p.to)) || p.from !== 'automations@4lsg.com' || p.subject !== o.subject || p.html !== o.html) fail('event ' + id + ': the email would be addressed wrong', p);
    console.log(id + ' → ' + p.to + ': ' + o.subject);
  }
}
if (DRY) { console.log('GO (dry run) — nothing was written or sent. Next: set DRY = false and run again.'); return; }

for (const R of RULES) {
  if (R.id == null) {
    const r = await apiSend('/api/email-ingest/rules', 'POST', { name: R.name, description: R.description, active: 1, position: R.position,
      match_mode: 'conditions', match_config: R.match, transform_mode: 'code', transform_config: { code: R.code },
      actions: [{ action_type: 'internal_function', name: 'Email', position: 0, active: 1, config: R.action }] });
    R.id = Number(r && r.rule && r.rule.id);
    if (!(R.id > 0)) fail('rule create answered oddly', r);
  }
  await checkRule(R.id, R);
}
console.log('GO — live: rules ' + RULES.map((R) => R.id).join(' and ') + ' send the court notices. Next: switch the Pabbly workflow "court emails" off.');
})();
