// ref/migrations/2026-12-22_evergreen_certs.console.js
//
// Evergreen certificates — replaces the Pabbly workflow "Evergreen certs".
// Paste into the main YisraCase tab's DevTools console (apiSend).
//
// Evergreen (support@evergreenclass.com) emails stuart@ one message per
// certificate: "<name> Credit Counseling Certificate" (1st course, link
// …/certificate/First/…) or "<name> Financial Education Certificate" (2nd
// course, …/certificate/Second/…), the PDF attached and linked.
//
//   1. creates + publishes the workflow "Evergreen certificates"
//   2. creates the email rule "Evergreen certificates" that starts it
//
// What the workflow does with one certificate:
//   - reads the name printed on the certificate (parse_pdf); the email's name
//     is the fallback when the PDF has no readable text
//   - finds the client: contact_name LIKE %first%last%, on a Bankruptcy case
//     that is Open / Pending / Filed / Closed (Open first, the newest of two)
//   - one client found: makes sure the case has a folder, saves the PDF there
//     as "Credit Counseling Certificate - <name> - <date>.pdf" (2nd course:
//     "Debtor Education Certificate - …"), ADDS Sent Info + Received to
//     case_1st_course / case_2nd_course (Filed is kept), and — when the name on
//     the certificate differs from the contact's — overwrites the contact's
//     first / middle / last name with the certificate's and emails the office
//     (the firm's rule: the certificate's name wins)
//   - nobody found, or two different clients: files the PDF in the unsorted
//     client-uploads folder and gives the office a task saying why
// Notices and tasks go to the Office alerts setting (office_alerts_to).
//
// A re-run for one certificate, naming the client yourself, is
//   apiSend('/workflows/<id>/start', 'POST', { …the transform's output…,
//     use_contact_id: <contact id>, use_case_id: '<case id>' })
// — step 4 then takes that client and case instead of searching by name.
//
// DRY = true proves everything on real mail and writes nothing: the match and
// the transform on stored events, the name on real certificates, the client
// search, every step's saved shape. DRY = false does the same, then writes.
// Re-runnable: each part recognizes its own finished state and skips it.
// Switch the Pabbly workflow off once this says GO — while both run, each
// certificate is filed twice.
(async () => {
const DRY = true;
const WF_NAME = 'Evergreen certificates';
const RULE_NAME = 'Evergreen certificates';
const FROM = 'automations@4lsg.com';
// Stored events (email_ingest_executions ids, read 2026-12-22): three 1st-course
// certificates, one 2nd-course; an Evergreen newsletter and unrelated mail.
const POS_EXECS = [37325, 37326, 35702, 33559];
const NEG_EXECS = [16001, 37345];
const WF_DESCRIPTION = 'Started by the email rule "Evergreen certificates" for each certificate Evergreen emails ' +
  '(1st course: Credit Counseling; 2nd course: Financial Education). Finds the client by the name on the certificate, ' +
  'saves the PDF in the case folder, marks the course Received and — when the certificate spells the name differently — ' +
  'renames the contact to match it and emails the office. No client, or two: the PDF goes to the unsorted ' +
  'client-uploads folder and the office gets a task. Notices go to the Office alerts setting. ' +
  'Replaced the Pabbly workflow "Evergreen certs" (ref/migrations/2026-12-22_evergreen_certs.console.js).';
const RULE_DESCRIPTION = 'Each certificate email from Evergreen (support@evergreenclass.com, subject ending "Certificate") ' +
  'starts the workflow "Evergreen certificates". The transform refuses an email with no certificate link on Evergreen\'s own host.';

const MATCH = { operator: 'and', conditions: [
  { op: 'equals', path: 'from.email', value: 'support@evergreenclass.com' },
  { op: 'ends_with', path: 'subject', value: ' Certificate' } ] };

const CODE_TRANSFORM = String.raw`// Evergreen certificates — email ingest rule, transform_mode 'code' (QuickJS guest).
// Output = the "Evergreen certificates" workflow's init_data. Throws (nothing is
// started) when the email carries no certificate link on Evergreen's own host.
// body = text || html, added by the rule engine; a stored event shown in the editor has only body.
var body = [input.text, input.html, input.body].map(function (p) { return String(p || ''); }).join(' ');
var link = /https:\/\/dqk2wgcp81x76\.cloudfront\.net\/certificate\/(First|Second)\/(?:\d{1,20}\/)?\d{1,20}-\d{1,20}\.pdf/.exec(body);
if (!link) throw new Error('no Evergreen certificate link in this email');
var subject = String(input.subject || '').replace(/\s+/g, ' ').trim();
var sm = /^(.{1,120}?) (?:Credit Counseling|Financial Education) Certificate$/.exec(subject);
var bm = /([A-Za-z][^<>\n]{0,120}?) Certificate link/.exec(String(input.text || input.body || ''));
var name = (sm ? sm[1] : (bm ? bm[1] : '')).replace(/\s+/g, ' ').trim();
return {
  course: link[1],
  cert_url: link[0],
  email_name: name,
  subject: subject,
  mail_message_id: (input.mailbox && input.mailbox.message_row_id) || null,
  source: input.source || null,
  message_id: (input.headers && input.headers.message_id) || null,
  use_contact_id: '',
  use_case_id: ''
};
`;

const CODE_NAME = String.raw`// The name as printed on the certificate, split into first / middle / last.
// Falls back to the name in Evergreen's email when the PDF text cannot be read
// (then nobody is renamed: from_certificate is 'no').
var clean = function (s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); };
var text = clean(input.text);
var hit = /o'clock [AP]M [A-Z]{2,5}, (.{1,120}?) (?:received from|completed a course)/.exec(text);
var certName = hit ? clean(hit[1]) : '';
var name = certName || clean(input.email_name);
var parts = name.replace(/\s*-\s*/g, '-').replace(/,/g, ' ').split(' ').filter(function (p) { return p; });
var suffix = '';
if (parts.length > 2 && /^(jr|sr|ii|iii|iv)\.?$/i.test(parts[parts.length - 1])) suffix = parts.pop();
var first = parts.length ? parts[0] : '';
var lastOnly = parts.length > 1 ? parts[parts.length - 1] : '';
var cut = parts.length - 1;
while (cut > 1 && /^(de|del|della|la|le|van|von|der|den|st\.?|al|el)$/i.test(parts[cut - 1])) {
  cut -= 1;
  lastOnly = parts[cut] + ' ' + lastOnly;
}
var middle = parts.slice(1, Math.max(cut, 1)).join(' ');
var esc = function (s) { return s.replace(/[%_\\]/g, ''); };
var result = {
  cert_name: name,
  from_certificate: certName ? 'yes' : 'no',
  first: first,
  middle: middle,
  last: lastOnly + (suffix ? ' ' + suffix : ''),
  last_only: lastOnly,
  like: (first && lastOnly) ? '%' + esc(first) + '%' + esc(lastOnly) + '%' : ''
};
result;
`;

const CODE_PICK = String.raw`// One client, one bankruptcy case — or say why not. Never guesses between two
// different clients: that goes to a person.
var clean = function (s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); };
var rows = Array.isArray(input.rows) ? input.rows : [];
var second = input.course === 'Second';
var field = second ? 'case_2nd_course' : 'case_1st_course';
var certName = clean(input.cert_name);
var people = [];
rows.forEach(function (r) {
  var id = String(r.contact_id);
  if (!people.some(function (p) { return p.id === id; })) people.push({ id: id, name: clean(r.contact_name) });
});
var out = { outcome: 'none', reason: '', contact_id: '', case_id: '', contact_name_was: '', rename: 'no',
  course_field: field, course_value: '', filename: '' };
if (!certName || !people.length) {
  out.reason = certName
    ? 'No client with a bankruptcy case (Open, Pending, Filed or Closed) has a name like "' + certName + '".'
    : 'No name could be read from the certificate or the email.';
} else if (people.length > 1) {
  out.outcome = 'ambiguous';
  out.reason = 'More than one client has a name like "' + certName + '": ' +
    people.slice(0, 8).map(function (p) { return p.name + ' (#' + p.id + ')'; }).join(', ') + '.';
} else {
  var RANK = { open: 1, pending: 2, filed: 3, closed: 4 };
  var rank = function (r) { return RANK[String(r.case_stage || '').toLowerCase()] || 9; };
  var best = rows.slice().sort(function (a, b) {
    return (rank(a) - rank(b)) || (String(b.case_open_date || '') < String(a.case_open_date || '') ? -1 : 1);
  })[0];
  var have = String(best[field] || '').split(',').map(clean).filter(function (v) { return v; });
  ['Sent Info', 'Received'].forEach(function (v) { if (have.indexOf(v) < 0) have.push(v); });
  var kept = ['Sent Info', 'Received', 'Filed'].filter(function (v) { return have.indexOf(v) >= 0; });
  var fileName = clean(input.email_name) || certName;
  out.outcome = 'match';
  out.contact_id = String(best.contact_id);
  out.case_id = String(best.case_id);
  out.contact_name_was = clean(best.contact_name);
  out.rename = (input.from_certificate === 'yes' && clean(best.contact_name) !== certName) ? 'yes' : 'no';
  out.course_value = kept.join(',');
  out.filename = (second ? 'Debtor Education Certificate' : 'Credit Counseling Certificate') + ' - ' +
    fileName.replace(/[\/\\:*?"<>|]/g, '') + ' - ' + clean(input.today) + '.pdf';
}
out;
`;

const CASE_SELECT = ['contacts.contact_id', 'contacts.contact_name', 'cases.case_id', 'cases.case_stage',
  'cases.case_open_date', 'cases.case_1st_course', 'cases.case_2nd_course'];
const CASE_JOIN = [
  { type: 'inner', table: 'case_relate', alias: 'cr', on: { left: 'contacts.contact_id', right: 'cr.case_relate_client_id' } },
  { type: 'inner', table: 'cases', on: { left: 'cr.case_relate_case_id', right: 'cases.case_id' } } ];
const OFFICE_ID = '{{setting.office_alerts_to.id}}';
const OFFICE_EMAIL = '{{setting.office_alerts_to.email}}';
const fn = (label, function_name, params, extra) => Object.assign(
  { label, type: 'internal_function', config: Object.assign({ function_name, params }, (extra && extra.set_vars) ? { set_vars: extra.set_vars } : {}) },
  (extra && extra.error_policy) ? { error_policy: extra.error_policy } : {});
const policy = (strategy, max_retries, backoff_seconds) => ({ strategy, max_retries, backoff_seconds });

const STEPS = [
  /* 1 */ fn('Today\'s date (firm time)', 'transform',
    { input: { now: '{{env.now}}' },
      rules: [{ to: 'today', from: 'now', transforms: ['tz:America/Detroit', 'regex:^(\\d{4}-\\d{2}-\\d{2})'] }] }),
  /* 2 */ fn('Read the certificate', 'parse_pdf', { url: '{{cert_url}}', output_var: 'pdf' },
    { error_policy: policy('retry_then_ignore', 2, 20) }),
  /* 3 */ { label: 'The name on the certificate', type: 'custom_code',
    config: { code_mode: 'safe', code: CODE_NAME, input: { text: '{{pdf.text}}', email_name: '{{email_name}}' },
      set_vars: { nm: '{{this}}' } },
    error_policy: policy('abort', 0, 5) },
  /* 4 */ fn('Was the client named for us?', 'evaluate_condition',
    { variable: 'use_contact_id', operator: 'is_not_empty', then: 7, else: 5 }),
  /* 5 */ fn('Find the client by name', 'query_db',
    { select: CASE_SELECT, from: 'contacts', join: CASE_JOIN,
      where: [
        { column: 'contacts.contact_name', op: 'LIKE', value: '{{nm.like}}' },
        { column: 'cases.case_type', op: 'LIKE', value: 'Bankruptcy%' },
        { column: 'cases.case_stage', op: 'IN', value: ['Open', 'Pending', 'Filed', 'Closed'] } ],
      limit: 50, format: 'raw', output_var: 'cands' },
    { error_policy: policy('retry_then_abort', 1, 10) }),
  /* 6 */ fn('Go on to the choice', 'set_next', { value: 8 }),
  /* 7 */ fn('Take the client and case that were named', 'query_db',
    { select: CASE_SELECT, from: 'contacts', join: CASE_JOIN,
      where: [
        { column: 'contacts.contact_id', op: '=', value: '{{use_contact_id}}' },
        { column: 'cases.case_id', op: '=', value: '{{use_case_id}}' } ],
      limit: 5, format: 'raw', output_var: 'cands' },
    { error_policy: policy('retry_then_abort', 1, 10) }),
  /* 8 */ { label: 'One client, one case?', type: 'custom_code',
    config: { code_mode: 'safe', code: CODE_PICK,
      input: { rows: '{{cands}}', course: '{{course}}', cert_name: '{{nm.cert_name}}',
        from_certificate: '{{nm.from_certificate}}', email_name: '{{email_name}}', today: '{{today}}' },
      set_vars: { m: '{{this}}', outcome: '{{this.outcome}}', rename: '{{this.rename}}' } },
    error_policy: policy('abort', 0, 5) },
  /* 9 */ fn('Found exactly one?', 'evaluate_condition',
    { variable: 'outcome', operator: '==', value: 'match', then: 10, else: 22 }),
  /* 10 */ fn('Make sure the case has a folder', 'storage_ensure_case_folder', { case_id: '{{m.case_id}}' },
    { set_vars: { folder_link: '{{this.output.shared_link}}' }, error_policy: policy('retry_then_ignore', 1, 15) }),
  /* 11 */ fn('Save the certificate in the case folder', 'storage_import_url',
    { url: '{{cert_url}}', human_link: '{{folder_link}}', filename: '{{m.filename}}',
      case_id: '{{m.case_id}}', contact_id: '{{m.contact_id}}', wait: true, timeout_ms: 60000 },
    { set_vars: { upload_status: '{{this.output.status}}' }, error_policy: policy('retry_then_ignore', 1, 20) }),
  /* 12 */ fn('Which course?', 'evaluate_condition',
    { variable: 'course', operator: '==', value: 'Second', then: 15, else: 13 }),
  /* 13 */ fn('Mark the 1st course received', 'update_case',
    { case_id: '{{m.case_id}}', fields: { case_1st_course: '{{m.course_value}}' } },
    { error_policy: policy('retry_then_ignore', 1, 10) }),
  /* 14 */ fn('Go on to the upload check', 'set_next', { value: 16 }),
  /* 15 */ fn('Mark the 2nd course received', 'update_case',
    { case_id: '{{m.case_id}}', fields: { case_2nd_course: '{{m.course_value}}' } },
    { error_policy: policy('retry_then_ignore', 1, 10) }),
  /* 16 */ fn('Did the certificate reach the folder?', 'evaluate_condition',
    { variable: 'upload_status', operator: '==', value: 'complete', then: 18, else: 17 }),
  /* 17 */ fn('Task: save the certificate by hand', 'create_task',
    { title: 'Evergreen certificate NOT saved to the case folder: {{email_name}}',
      description: 'The course was marked received on case {{m.case_id}} ({{m.contact_name_was}}), but the certificate did not reach the case folder (upload: {{upload_status}}).\n\nCertificate: {{cert_url}}\nSave it in the case folder as:\n{{m.filename}}\n\n{{subject}}',
      assigned_to: OFFICE_ID, assigned_by: 0, link_type: 'case', link_id: '{{m.case_id}}',
      source: 'evergreen_certs', dedupe_key: 'evg-up:{{message_id}}' },
    { error_policy: policy('retry_then_ignore', 1, 10) }),
  /* 18 */ fn('Does the certificate spell the name differently?', 'evaluate_condition',
    { variable: 'rename', operator: '==', value: 'yes', then: 19, else: 21 }),
  /* 19 */ fn('Rename the contact to match the certificate', 'update_contact',
    { contact_id: '{{m.contact_id}}',
      fields: { contact_fname: '{{nm.first}}', contact_mname: '{{nm.middle}}', contact_lname: '{{nm.last}}' } },
    { error_policy: policy('abort', 0, 5) }),
  /* 20 */ fn('Tell the office about the rename', 'send_email',
    { from: FROM, to: OFFICE_EMAIL,
      subject: 'Client renamed to match their Evergreen certificate: {{m.contact_name_was}} → {{nm.cert_name}}',
      text: 'Contact #{{m.contact_id}} was "{{m.contact_name_was}}". Their Evergreen certificate says "{{nm.cert_name}}", so the contact is now:\n\n  First: {{nm.first}}\n  Middle: {{nm.middle}}\n  Last: {{nm.last}}\n\nThe certificate\'s name is the one the court filing has to match. If the certificate is the one that is wrong, put the name back on the contact and have the client fix it with Evergreen.\n\nContact: {{setting.app_url}}/?contact={{m.contact_id}}\nCase: {{m.case_id}}\nCertificate: {{cert_url}}\n{{subject}}' },
    { error_policy: policy('retry_then_ignore', 2, 30) }),
  /* 21 */ fn('Done', 'set_next', { value: 'end' }),
  /* 22 */ fn('No client: file the PDF in the unsorted folder', 'email_attachments_file',
    { mail_message_id: '{{mail_message_id}}', source: '{{source}}', message_id: '{{message_id}}',
      target: 'unsorted', output_var: 'filing' },
    { error_policy: policy('retry_then_ignore', 1, 20) }),
  /* 23 */ fn('Task: match the certificate by hand', 'create_task',
    { title: 'Evergreen certificate, no client match: {{email_name}}',
      description: '{{m.reason}}\n\nName on the certificate: {{nm.cert_name}}\n{{subject}}\nCertificate: {{cert_url}}\nUnsorted folder: {{filing.folder_link}}\n\nOften the client\'s name in their file is wrong, or they are not in YisraCase yet. Fix or add the contact, save the certificate in the case folder and tick the course on the case. If the certificate is the one that is wrong, the client has to fix it with Evergreen.',
      assigned_to: OFFICE_ID, assigned_by: 0, source: 'evergreen_certs', dedupe_key: 'evg:{{message_id}}' },
    { error_policy: policy('retry_then_abort', 2, 20) })
];

const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x))
  ? Object.keys(x).sort().reduce((o, key) => (o[key] = x[key], o), {}) : x);
const same = (a, b) => canon(a) === canon(b);
const J = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const fail = (m, extra) => { console.error('NO-GO — paste this to Claude:', m, extra ?? ''); throw new Error(m); };
const stepView = (s) => ({ label: s.label ?? null, type: s.type, config: J(s.config), error_policy: J(s.error_policy) ?? null });
const want = STEPS.map((s) => ({ label: s.label, type: s.type, config: s.config, error_policy: s.error_policy ?? null }));
const stepsMatch = (rows) => rows.length === want.length && rows.every((r, i) => same(stepView(r), want[i]));
const testStep = (step, variables, dry_run) => apiSend('/workflows/test-step', 'POST', { step, variables: variables || {}, dry_run: dry_run === true });
if (STEPS.length !== 23) fail('STEPS is not the 23 steps this script was written for: ' + STEPS.length);

// ── 0. the deployed server knows every function the workflow uses ──
const meta = (await apiSend('/workflows/functions', 'GET')).meta || {};
const missing = [...new Set(STEPS.filter((s) => s.type === 'internal_function').map((s) => s.config.function_name))].filter((n) => !meta[n]);
if (missing.length) fail('this server lacks: ' + missing.join(', '));

// ── 1. read both bases ──
const named = ((await apiSend('/workflows', 'GET', { search: WF_NAME, limit: 100 })).workflows || []).filter((w) => w.name === WF_NAME);
if (named.length > 1) fail('more than one workflow is named ' + JSON.stringify(WF_NAME) + ': ' + named.map((w) => w.id).join(', '));
const allRules = (await apiSend('/api/email-ingest/rules', 'GET')).rules || [];
const rulesNamed = allRules.filter((r) => r.name === RULE_NAME);
if (rulesNamed.length > 1) fail('more than one email rule is named ' + JSON.stringify(RULE_NAME) + ': ' + rulesNamed.map((r) => r.id).join(', '));
if (!allRules.length) fail('the rule list came back empty — wrong window?');

// ── 2. the match, on stored events ──
const tm = async (exec_id) => ((await apiSend('/api/email-ingest/rules/test-match', 'POST',
  { match_mode: 'conditions', match_config: MATCH, exec_id, include_misses: true })).rows || [])[0];
for (const id of POS_EXECS) { const r = await tm(id); if (!r || r.matched !== true) fail('certificate event ' + id + ' does not match', r); }
for (const id of NEG_EXECS) { const r = await tm(id); if (!r || r.matched !== false) fail('event ' + id + ' matches and must not', r); }
const hits = ((await apiSend('/api/email-ingest/rules/test-match', 'POST', { match_mode: 'conditions', match_config: MATCH, limit: 300 })).rows || []).filter((r) => r.matched);
console.log('match: ' + POS_EXECS.length + ' certificates match, ' + NEG_EXECS.length + ' other emails do not; ' + hits.length + ' of the last 300 events match');

// ── 3. the transform, on the same events ──
const LINK_RE = /^https:\/\/dqk2wgcp81x76\.cloudfront\.net\/certificate\/(First|Second)\/(?:\d{1,20}\/)?\d{1,20}-\d{1,20}\.pdf$/;
const inits = [];
for (const id of POS_EXECS) {
  const t = await apiSend('/api/email-ingest/rules/test-transform', 'POST', { transform_mode: 'code', transform_config: { code: CODE_TRANSFORM }, exec_id: id });
  if (!t.transform || !t.transform.ok) fail('the transform fails on event ' + id, t.transform);
  const o = t.transform.output;
  const lm = LINK_RE.exec(String(o.cert_url));
  if (!lm || lm[1] !== o.course) fail('event ' + id + ': link / course', { course: o.course, link_ok: !!lm });
  if (typeof o.email_name !== 'string' || o.email_name.length < 3 || !String(o.subject).startsWith(o.email_name + ' ')) fail('event ' + id + ': the name is not the start of the subject', { name_length: String(o.email_name).length });
  if ((o.course === 'Second') !== /Financial Education Certificate$/.test(o.subject)) fail('event ' + id + ': the subject and the link disagree about the course');
  if (typeof o.message_id !== 'string' || !o.message_id || typeof o.source !== 'string' || !('mail_message_id' in o)) fail('event ' + id + ': message reference missing', Object.keys(o));
  if (o.use_contact_id !== '' || o.use_case_id !== '') fail('event ' + id + ': the override fields are not empty');
  inits.push({ id, o });
}
if (!inits.some((x) => x.o.course === 'Second') || !inits.some((x) => x.o.course === 'First')) fail('the samples do not cover both courses');
{ const t = await apiSend('/api/email-ingest/rules/test-transform', 'POST', { transform_mode: 'code', transform_config: { code: CODE_TRANSFORM }, exec_id: NEG_EXECS[0] });
  if (!t.transform || t.transform.ok !== false) fail('the transform accepts the newsletter ' + NEG_EXECS[0], t.transform); }
console.log('transform: ' + inits.map((x) => x.id + ' → ' + x.o.course).join(', ') + '; the newsletter is refused');

// ── 4. the steps, on real certificates: date, name, search, choice (all read-only) ──
const live = async (step, variables, what) => {
  const r = await testStep(step, variables, false);
  if (!r || r.success !== true) fail(what + ' failed', r && (r.error || r));
  return r;
};
const today = (await live(STEPS[0], {}, 'step 1 (date)')).set_vars.today;
if (!/^\d{4}-\d{2}-\d{2}$/.test(String(today))) fail('step 1 gave no date', today);
let found = 0, sample = null;
for (const { id, o } of inits) {
  const pdf = (await live(STEPS[1], o, 'step 2 (read the certificate) on event ' + id)).output.output;
  if (!pdf || typeof pdf.text !== 'string' || pdf.text.length < 200) fail('event ' + id + ': the certificate has no text', pdf && pdf.text_length);
  const nm = (await live(STEPS[2], { ...o, pdf }, 'step 3 (name) on event ' + id)).set_vars.nm;
  const lastWord = o.email_name.split(' ').pop().toLowerCase();
  if (!nm || nm.from_certificate !== 'yes' || !nm.first || !nm.last_only || !nm.like) fail('event ' + id + ': no name read from the certificate', nm && { from_certificate: nm.from_certificate, has_like: !!nm.like });
  if (nm.cert_name.toLowerCase().indexOf(lastWord) < 0) fail('event ' + id + ': the certificate\'s name does not contain the email\'s last name');
  const cands = (await live(STEPS[4], { ...o, nm }, 'step 5 (search) on event ' + id)).set_vars.cands;
  if (!Array.isArray(cands)) fail('event ' + id + ': the search returned no list', typeof cands);
  if (cands.length && !['contact_id', 'contact_name', 'case_id', 'case_stage', 'case_1st_course', 'case_2nd_course'].every((k) => k in cands[0])) fail('the search rows lack a column the choice reads', Object.keys(cands[0]));
  const pick = (await live(STEPS[7], { ...o, nm, cands, today }, 'step 8 (choice) on event ' + id)).set_vars;
  const m = pick.m;
  if (!m || !['match', 'none', 'ambiguous'].includes(m.outcome) || pick.outcome !== m.outcome || pick.rename !== m.rename) fail('event ' + id + ': the choice is malformed', pick);
  if (m.outcome === 'match') {
    found += 1;
    sample = { ...o, today, pdf, nm, cands, m, outcome: m.outcome, rename: m.rename };
    if (!m.contact_id || !m.case_id || !/ - \d{4}-\d{2}-\d{2}\.pdf$/.test(m.filename) || !/Received/.test(m.course_value)) fail('event ' + id + ': a match is missing a field', { ...m, contact_name_was: '…' });
    if (m.course_field !== (o.course === 'Second' ? 'case_2nd_course' : 'case_1st_course')) fail('event ' + id + ': wrong course field', m.course_field);
  } else if (!m.reason) fail('event ' + id + ': no reason given for ' + m.outcome);
  console.log('event ' + id + ' (' + o.course + '): ' + m.outcome + (m.outcome === 'match'
    ? ' → contact ' + m.contact_id + ', case ' + m.case_id + ', ' + m.course_field + ' = "' + m.course_value + '"' + (m.rename === 'yes' ? ', WOULD RENAME' : '')
    : ' — ' + m.outcome));
}
if (!found) fail('none of the ' + inits.length + ' sample certificates found its client — the search is wrong');
// every step, with one matched certificate's values: the server resolves and validates it, nothing runs
const sampleVars = { ...sample, folder_link: 'https://www.dropbox.com/scl/fo/sample', upload_status: 'complete',
  filing: { folder_link: 'https://www.dropbox.com/scl/fo/sample' } };
for (let i = 0; i < STEPS.length; i++) {
  const r = await testStep(STEPS[i], sampleVars, true);
  if (!r || r.success !== true || r.validation_error) fail('step ' + (i + 1) + ' (' + STEPS[i].label + ') does not validate', r && (r.validation_error || r));
  if (r.setting_ref_error) fail('step ' + (i + 1) + ' (' + STEPS[i].label + ') names a setting the server refuses', r.setting_ref_error);
  // {{this…}} is the step's own result; mail_message_id is null for mail the worker did not store
  const loose = (r.unresolved_placeholders || []).filter((p) => !/^\{\{(this[.}]|mail_message_id\}\})/.test(String(p)));
  if (loose.length) fail('step ' + (i + 1) + ' (' + STEPS[i].label + ') has placeholders nothing fills', loose);
}
console.log('steps: all ' + STEPS.length + ' validate; ' + found + ' of ' + inits.length + ' sample certificates find their client');
if (DRY) { console.log('GO (dry run) — nothing was written. Workflow ' + (named.length ? named[0].id + ' exists' : 'not created yet') + ', rule ' + (rulesNamed.length ? rulesNamed[0].id + ' exists' : 'not created yet') + '. Next: set DRY = false and run again.'); return; }

// ── 5. the workflow: create (unpublished draft v1) → verify → publish → verify ──
let wfId = named.length ? Number(named[0].id) : null;
const readWf = async () => apiSend('/workflows/' + wfId, 'GET');
if (wfId == null) {
  const r = await apiSend('/workflows/bulk', 'POST', { name: WF_NAME, description: WF_DESCRIPTION, steps: STEPS });
  wfId = Number(r.workflowId);
  if (!Number.isInteger(wfId) || wfId <= 0 || r.stepCount !== STEPS.length) fail('bulk create answered oddly', r);
  console.log('created workflow ' + wfId);
}
let wf = await readWf();
if (Number(wf.workflow.active) !== 1) fail('workflow ' + wfId + ' is inactive', wf.workflow);
if (!stepsMatch(wf.steps || [])) fail('workflow ' + wfId + ' steps differ from STEPS (version ' + wf.editing_version + ')', (wf.steps || []).map((s) => s.label));
if (wf.has_draft) {
  if (Number(wf.workflow.current_version) !== 0 || Number(wf.workflow.draft_version) !== 1) fail('workflow ' + wfId + ' has an unexpected draft', wf.workflow);
  await apiSend('/workflows/' + wfId + '/publish', 'POST', { expected_base: { draft_version: 1, step_count: STEPS.length } });
  wf = await readWf();
}
if (wf.has_draft || Number(wf.workflow.current_version) !== 1 || !stepsMatch(wf.steps || [])) fail('workflow ' + wfId + ' is not published v1 with STEPS', wf.workflow);
console.log('workflow ' + wfId + ' published v1');

// ── 6. the rule, born with its one action ──
const ACTION = { action_type: 'workflow', name: 'Evergreen certificates workflow', position: 0, active: 1, config: { workflow_id: wfId } };
let ruleId = rulesNamed.length ? Number(rulesNamed[0].id) : null;
if (ruleId == null) {
  const r = await apiSend('/api/email-ingest/rules', 'POST', { name: RULE_NAME, description: RULE_DESCRIPTION, active: 1, position: 30,
    match_mode: 'conditions', match_config: MATCH, transform_mode: 'code', transform_config: { code: CODE_TRANSFORM }, actions: [ACTION] });
  ruleId = Number(r && r.rule && r.rule.id);
  if (!Number.isInteger(ruleId) || ruleId <= 0) fail('rule create answered oddly', r);
  console.log('created rule ' + ruleId);
}
const rule = (await apiSend('/api/email-ingest/rules/' + ruleId, 'GET')).rule;
const acts = rule.actions || [];
if (Number(rule.active) !== 1 || rule.match_mode !== 'conditions' || rule.transform_mode !== 'code' || !same(J(rule.match_config), MATCH) || (J(rule.transform_config) || {}).code !== CODE_TRANSFORM) fail('rule ' + ruleId + ' is not as written', { active: rule.active, match_mode: rule.match_mode, transform_mode: rule.transform_mode });
if (acts.length !== 1 || acts[0].action_type !== 'workflow' || Number(acts[0].active) !== 1 || !same(J(acts[0].config), { workflow_id: wfId })) fail('rule ' + ruleId + ' does not carry exactly the one workflow action', acts);
console.log('GO — live: email rule ' + ruleId + ' ("' + RULE_NAME + '") starts workflow ' + wfId + ' for every Evergreen certificate from now on. ' +
  'Next: switch the Pabbly workflow "Evergreen certs" off (while both run, each certificate is filed twice), then run today\'s two certificates through workflow ' + wfId + '.');
})();
