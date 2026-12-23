// ref/migrations/2026-12-23_payment_failed.console.js
//
// Payment failed: the YisraCase copy of Pabbly's "Payment Failed Sequence" and
// "Payment Failed - Old Delinquents", as they stood 2026-12-23. Temporary, until
// the billing arc. Paste into the main YisraCase tab's DevTools
// console (apiSend).
//
// On purpose different from Pabbly:
//   - Sunday is skipped (Pabbly counted it as a workday).
//   - The Clio "Payment Failed" task is checked before EVERY message (Pabbly did
//     not check before the first text). Only status "pending" goes on.
//   - Clio unreachable = the run fails and IT is alerted; nothing is sent. Resume
//     it from the step that failed.
//   - The matter is the contact's newest, found by contact id (Pabbly searched by
//     name and sometimes picked another person's).
//   - A client without the "Old Delinquent?" field counts as not delinquent
//     (Pabbly stopped without a word).
//   - TASKMASTER mails come from automations@4lsg.com.
//   - The `payment_failed` table is not written: nothing reads it.
//   - A client who called or texted since the failure gets no further message
//     until Shoshana answers an email that quotes them: continue or stop. No
//     answer in 7 days = stop. (Fred, 2026-12-23. Emails are not looked at yet:
//     hers are not logged reliably until her mailbox moves to Migadu.)
//
// The first version, without that hold, went live as workflow 60 on 2026-12-23
// (this file at 26e4722). This one is a workflow of its own; clients who started
// in 60 finish there. To go back, point the rule's action at 60 again.
//
// MODE
//   'DRY'     proves it on stored emails; writes nothing.
//   'INSTALL' creates + publishes the workflow. Nothing starts it.
//   'TRIAL'   creates a second workflow, "(TRIAL)", where every message goes to
//             TRIAL.phone / TRIAL.email and every wait is 2 minutes, and starts it
//             for TRIAL.contact. It creates real Clio tasks on that contact.
//   'LIVE'    moves email rule 21 from workflow 60 to this one, for new failures.
(async () => {
const MODE = 'DRY';
const TRIAL = { phone: '', email: '', contact: '', name: '', oldDelinquent: false };

// ── DEFINITION (tests/paymentFailed*.test.js read between these two lines) ──
const NAME = 'Payment failed (Clio) v2';
const WF_DESCRIPTION = 'Started by email rule 21 for each payment-plan installment that fails in Clio. Creates the Clio tasks ' +
  '"Payment Failed" and "Late Fee", then texts and emails the client over five workdays until the "Payment Failed" task is ' +
  'completed in Clio. When the client calls or texts, it holds and asks Shoshana by email whether to go on. An "Old Delinquent?" client gets no messages, only a notice to Shoshana. Copied from Pabbly; temporary ' +
  'until billing moves into YisraCase. (ref/migrations/2026-12-23_payment_failed.console.js)';

const CODE = String.raw`// Clio "[Attention] Payment plan installment for X failed" -> flat payload.
// The Clio contact id exists only in the HTML (the link around the client's name).
var subj = String(input.subject || '');
var text = String(input.text || '');
var html = String(input.html || '');
function m1(re, s) { var m = String(s).match(re); return m ? String(m[1]).trim() : ''; }
var clioContactId = m1(/app\.clio\.com\/nc#\/contacts\/(\d+)/i, html);
var clientName = m1(/^\[Attention\]\s*Payment plan installment for\s+([\s\S]+?)\s+failed\s*$/i, subj).replace(/\s+/g, ' ');
var amount = m1(/Total failed payment:?\s*(\$[\d,]+\.\d{2})/i, text);
// "Dec 21, 2026 12:06pm EST" since December; "Mon Nov 30, 2026 01:04PM EST" before.
var failedAt = m1(/^\s*Date:?[ \t]+(.+?)\s*$/m, text);
var MON = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
var DAY = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
var dm = /\b([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),\s*(\d{4})\b/.exec(failedAt);
var mi = dm ? MON.indexOf(dm[1].toLowerCase()) : -1;
var failedDay = mi >= 0 ? DAY[new Date(Date.UTC(Number(dm[3]), mi, Number(dm[2]))).getUTCDay()] : '';
return {
  source: 'clio_payment_failed',
  clioContactId: clioContactId,
  clientName: clientName,
  amount: amount,
  failedAt: failedAt,
  failedDay: failedDay,
  message_id: (input.headers && input.headers.message_id) || null
};
`;

const SB = 'shoshana@metrodetroitbankruptcylaw.com';
const SS = 'stuart@4lsg.com';
const AUTO = 'automations@4lsg.com';
const SB_LINE = '2489654574';
const SS_LINE = '2485592400';
const SB_USER = 5; // whose phone lines decide what the hold email may quote
const CLIO = 'https://app.clio.com/api/v4/';

const TEXTS = {
  sms1: 'Hi {{firstName}}, This is Shoshana at Mr. Sandweiss’s bankruptcy law office. Your debit card payment of {{amount}} did not go through. Please contact me and let me know what’s going on. Thank you',
  sms2: 'Hi {{firstName}}, This is Shoshana from Mr. Sandweiss’s bankruptcy law office. Your debit card payment of {{amount}} did not go through on {{failedDay}}. Would you please contact me and let me know what’s going on? I am usually available via telephone between 9:30 a.m. and 3:00 p.m. and by text most other times. I hope to hear from you soon!',
  sms4: 'Hi, it’s Shoshana from Mr. Sandweiss’s office. We tried contacting you a couple times and have not heard back from you. Please call me ASAP at 248-965-4574. Thank you!',
  sms5: 'Hi {{firstName}}! It’s Stuart Sandweiss. PLEASE call Shoshana at 248-965-4574 ASAP regarding the missed payment as I don’t want it to affect your case. Thanks!',
  mail1: '<p>Hi {{firstName}},</p> <p>This is Shoshana from BFS / Legal Solutions Group (Mr. Sandweiss’s office). Your debit card payment of {{amount}} did not go through. Can you please contact me and let me know what’s going on? I am usually available via telephone at 248-965-4574 between 9:30 a.m. and 3:00 p.m. and by text most other times.</p> <p>I hope to hear from you soon!</p> <p>Thanks!!</p> <p>Shoshana</p>',
  mail3: '<p>Hi {{firstName}}!</p> <p>It’s been a couple days since your payment did not go through and, despite our attempts to contact you, we have not heard back from you.  Especially in our business, we understand that life happens and circumstances may influence your ability to pay.  That’s why we are contacting you -- as we hope that this was just a temporary oversight.  </p> <p>Please call me at 248-965-4574 ASAP to make payments arrangements.</p> <p>Thank you!</p> <p>Shoshana</p>',
  mail4: '<p>Hi {{firstName}},</p> <p>This is Shoshana from BFS / Legal Solutions Group.  Both Mr. Sandweiss and I have attempted to contact you over the past few days because your payment of {{amount}} did not go through.  </p> <p>Under the terms of the contract, you were automatically assessed a $25 late fee for the missed payment.  As a courtesy, I am authorized to waive the $25 late fee – but only if you make the payment within the next 24 hours. </p> <p>Please let me know what you want to do.</p> <p>Thank you!</p> <p>Shoshana</p>',
  mail5: '<p>Hi {{firstName}};</p> <p>It’s Stuart Sandweiss.  My staff informed me that they have not heard back from you regarding the recent missed payment.  PLEASE get back to Shoshana ASAP to make payment arrangements as I don’t want this to affect your case.</p> <p>Thank you!!</p> <p>Stuart Sandweiss</p>',
};
const LINKS = '<p>Here is a link to their <a href="https://app.clio.com/nc/#/contacts/{{clioContactId}}">Contact</a>, <a href="https://app.clio.com/nc/#/matters/{{matterId}}">Matter</a>, and <a href="https://app.clio.com/nc/#/matters/{{matterId}}/tasks">Task</a> in Clio</p>' +
  '<p>please note: occasionally the wrong matter may be selected, but it really does not matter as the contact should be accurate, please continue as advised and report any errors to the nearest (5999 mile range) IT department.</p>' +
  '<p>Thank you for your diligence,</p><p>Team Rosen</p><p>P.S. <a href="https://dafyomireview.com/380">This helps</a></p>';
const REMIND2 = '<p>Hi Mrs. Beitner,</p><p>Please call {{clientName}} at {{phone}} regarding a failed payment of {{amount}} on {{failedAt}}.</p>' +
  '<p>If {{firstName}} does not answer please leave a detailed message (after the tone). Don\'t forget your professional voice!</p>' +
  '<p>If the issue has been resolved, please be sure to mark the "Payment Failed" task in {{firstName}}\'s matter. If it hasn\'t been resolved, tear out your hair and leave the matter alone.</p>' + LINKS;
const REMIND5 = '<p>Hi Mrs. Beitner,</p><p>Please call {{clientName}} at {{phone}} (AGAIN!) regarding a failed payment of {{amount}} (plus $25 late fee??) on {{failedDay}}, {{failedAt}}.</p>' +
  '<p>If {{firstName}} does not answer please leave a detailed message (after the tone). Don\'t forget your <b>stern</b> professional voice!</p>' +
  '<p>If the issue has been resolved, please be sure to mark the "Failed Payment?" task in {{firstName}}\'s matter. If it hasn\'t been resolved, tear out {{firstName}}\'s hair and leave the matter alone.</p>' + LINKS;
const OD_MAIL = '<p><b>This is a test</b></p><p>Hi Mrs. Beitner,</p><p>There was a failed payment for {{clientName}} for {{amount}} just now ({{failedAt}}).</p>' +
  '<p>As {{firstName}} is an "Old Delinquent" they have not been added to the Payment Failed Reminder Sequence.</p>' +
  '<p>{{firstName}}\'s phone number is {{phone}} and email address is {{email}}.</p>' +
  '<p>Here is a link to their <a href="https://app.clio.com/nc/#/contacts/{{clioContactId}}">Contact.</a></p>' +
  '<p>Do with this information as you please!</p><p></p><p>Team Rosen</p><p>P.S. <a href="https://dafyomireview.com/380">This helps</a></p>';

const ASK = '<p>Hi Mrs. Beitner,</p><p>{{clientName}} got in touch after the failed payment of {{amount}} ({{failedAt}}), so the automatic messages to them are on hold. This is what we have:</p>{{inboundHtml}}' +
  '<p>If you continue, the next thing out is {{nextUp}}.</p><p>[[options_html]]</p>' +
  '<p>Stop ends the automatic messages only: the "Payment Failed" task in Clio stays open until you complete it. If the payment is settled, just complete the task.</p>' +
  '<p>Until you answer, nothing goes out. With no answer by [[expires_at]], the messages stop.</p>' +
  '<p><a href="https://app.clio.com/nc/#/contacts/{{clioContactId}}">Contact</a> and <a href="https://app.clio.com/nc/#/matters/{{matterId}}/tasks">Task</a> in Clio. Phone: {{phone}}</p>';

// A failure of these stops the run (and alerts IT): never message on a guess.
const STOP = { strategy: 'retry_then_abort', max_retries: 2, backoff_seconds: 20 };
// A client without a phone or an email still gets the rest, as in Pabbly.
const SEND = { strategy: 'retry_then_ignore', max_retries: 1, backoff_seconds: 20 };
const POST_STOP = { strategy: 'retry_then_abort', max_retries: 1, backoff_seconds: 20 };

const CONTACT_CODE = String.raw`var cfv = Array.isArray(input.cfv) ? input.cfv : [];
var od = 0;
for (var i = 0; i < cfv.length; i++) {
  var f = cfv[i] || {};
  if (String(f.field_name || '').trim().toLowerCase() === 'old delinquent?') {
    od = (f.value === true || String(f.value) === 'true' || String(f.value) === '1') ? 1 : 0;
  }
}
({ oldDelinquent: od });`;

// A placeholder alone would send the id as text; an object keeps the number.
const MATTER_CODE = String.raw`var id = Number(input.id);
if (!(id > 0)) throw new Error('this client has no matter in Clio, so the tasks cannot be created');
({ matter: { id: id } });`;

/** The steps, by name; `trial` redirects every message and shortens every wait. */
function buildSteps(trial) {
  const S = [];
  const add = (key, label, type, config, error_policy) => S.push({ key, label, type, config, error_policy });
  const fn = (key, label, function_name, params, set_vars, error_policy) =>
    add(key, label, 'internal_function', Object.assign({ function_name, params }, set_vars ? { set_vars } : {}), error_policy);
  const clio = (key, label, method, path, extra, error_policy) =>
    add(key, label, 'webhook', Object.assign({ url: CLIO + path, method, credential_id: 7, timeout_ms: 20000 }, extra), error_policy);
  const to = (real, kind) => (trial ? trial[kind] : real);
  const tag = trial ? '[TRIAL] ' : '';
  const sms = (key, label, from, message) =>
    fn(key, label, 'send_sms', { from, to: to('{{phone}}', 'phone'), message: tag + message }, null, SEND);
  const mail = (key, label, from, toReal, subject, html, signed) =>
    fn(key, label, 'send_email', Object.assign({ from, to: to(toReal, 'email'), subject: tag + subject, html }, signed ? { include_signature: true } : {}), null, SEND);
  const pause = (key, label, duration, next, jitter) =>
    fn(key, label, 'wait_for', trial ? { duration: '2m', nextStep: '@' + next }
      : Object.assign({ duration, nextStep: '@' + next }, jitter ? { randomizeMinutes: jitter } : {}), null, STOP);
  // The next open workday (never Sunday) at `time` ± jitter.
  const nextDay = (key, label, time, next, jitter) => {
    fn(key, label + ': which day', 'business_deadline', { days: 1, time, noSunday: true }, { sendAt: '{{this.output.deadline_at}}' }, STOP);
    fn(key + '_wait', label + ': wait', 'wait_for', trial ? { duration: '2m', nextStep: '@' + next }
      : Object.assign({ at: '{{sendAt}}', nextStep: '@' + next }, jitter ? { randomizeMinutes: jitter } : {}), null, STOP);
  };
  // Before every message: is it still unpaid, and has the client been in touch
  // since the failure (or since Shoshana last said "continue")? If so, ask her.
  const sites = [];
  const check = (key, next, nextUp) => {
    clio(key, 'Clio: is the task still open?', 'GET', 'tasks/{{clioTaskId}}.json?fields=status', { set_vars: { taskStatus: '{{this.data.status}}' } }, STOP);
    fn(key + '_if', 'Still pending?', 'evaluate_condition', { variable: 'taskStatus', operator: '==', value: 'pending', then: '@' + key + '_in', else: '@done' }, null, STOP);
    fn(key + '_in', 'Has the client called or texted?', 'inbound_since', { phone: '{{phone}}', since: '{{inboundMark}}', for_user: SB_USER },
      { inboundCount: '{{this.output.count}}', inboundHtml: '{{this.output.html}}' }, STOP);
    fn(key + '_in_if', 'Nothing from the client?', 'evaluate_condition', { variable: 'inboundCount', operator: '==', value: 0, then: '@' + next, else: '@' + key + '_hold' }, null, STOP);
    fn(key + '_hold', 'They were in touch: hold the messages', 'set_next', { value: '@ask' }, { heldAt: key, nextUp }, STOP);
    sites.push(key);
  };
  const task = (name, type) => ({ body: { data: { assignee: { id: 347656009, type: 'User' }, description: tag + 'Payment of {{amount}} failed on {{failedAt}}',
    matter: '{{matter}}', name, task_type: { id: type } } } });
  const matter = (key) => {
    clio(key, 'Clio: the client’s newest matter', 'GET',
      'matters.json?client_id={{clioContactId}}&order=created_at%28desc%29&limit=1&fields=id%2Cdisplay_number', { set_vars: { matterId: '{{this.data.0.id}}' } }, STOP);
    add(key + '_ref', 'The matter, as Clio wants it', 'custom_code', { code_mode: 'safe', code: MATTER_CODE, input: { id: '{{matterId}}' }, set_vars: { matter: '{{this.matter}}' } }, { strategy: 'abort' });
  };

  clio('contact', 'Clio: the client', 'GET',
    'contacts/{{clioContactId}}.json?fields=id%2Cname%2Cfirst_name%2Cprimary_email_address%2Cprimary_phone_number%2Ccustom_field_values%7Bfield_name%2Cvalue%7D',
    { set_vars: { firstName: '{{this.data.first_name}}', phone: '{{this.data.primary_phone_number}}', email: '{{this.data.primary_email_address}}', cfv: '{{this.data.custom_field_values}}' } }, STOP);
  add('flag', 'Read "Old Delinquent?"', 'custom_code', { code_mode: 'safe', code: CONTACT_CODE, input: { cfv: '{{cfv}}' }, set_vars: { oldDelinquent: '{{this.oldDelinquent}}' } }, STOP);
  fn('flag_if', 'Old delinquent?', 'evaluate_condition', { variable: 'oldDelinquent', operator: '==', value: 1, then: '@od_mail', else: '@matter' }, null, STOP);
  matter('matter');
  clio('task_pf', 'Clio task: Payment Failed', 'POST', 'tasks.json', Object.assign(task('Payment Failed', 1643599), { set_vars: { clioTaskId: '{{this.data.id}}' } }), POST_STOP);
  clio('task_lf', 'Clio task: Late Fee', 'POST', 'tasks.json', task('Late Fee', 1889155), SEND);

  // From here on, any call or text of theirs counts.
  fn('mark', 'From now on, watch for the client', 'inbound_since', { phone: '{{phone}}' }, { inboundMark: '{{this.output.last_id}}' }, STOP);

  fn('d1', 'Day 1: now, or the next workday at 9', 'business_deadline', { days: 0, time: '09:00', noSunday: true, orNow: true }, { sendAt: '{{this.output.deadline_at}}' }, STOP);
  fn('d1_wait', 'Day 1: wait for it', 'wait_for', trial ? { duration: '2m', nextStep: '@d1_pause' } : { at: '{{sendAt}}', nextStep: '@d1_pause' }, null, STOP);
  pause('d1_pause', 'Wait 10 to 20 minutes', '15m', 'c1', 5);
  check('c1', 'sms1', 'the first text, saying the payment did not go through');
  sms('sms1', 'Text 1 (Shoshana)', SB_LINE, TEXTS.sms1);
  pause('p1', 'Wait 42 minutes', '42m', 'c2');
  check('c2', 'mail1', 'the first email, saying the payment did not go through');
  mail('mail1', 'Email 1 (Shoshana)', SB, '{{email}}', 'Please call me ASAP!', TEXTS.mail1, true);

  nextDay('d2', 'Day 2', '09:21', 'c3', 5);
  check('c3', 'remind2', 'a reminder to you to call them, and later the second text');
  mail('remind2', 'Reminder to Shoshana', AUTO, SB, 'Please call {{clientName}} re: failed payment', REMIND2);
  pause('p2', 'Wait 6 hours', '6h', 'c4');
  check('c4', 'sms2', 'the second text, saying the payment did not go through');
  sms('sms2', 'Text 2 (Shoshana)', SB_LINE, TEXTS.sms2);

  nextDay('d3', 'Day 3', '09:18', 'c5');
  check('c5', 'mail3', 'an email saying we have not heard back from them');
  mail('mail3', 'Email 2 (Shoshana)', SB, '{{email}}', 'Whats going on?', TEXTS.mail3, true);

  nextDay('d4', 'Day 4', '09:20', 'c6', 10);
  check('c6', 'sms4', 'a text saying we have not heard back from them, and the $25 late fee email');
  sms('sms4', 'Text 3 (Shoshana)', SB_LINE, TEXTS.sms4);
  mail('mail4', 'Email 3 (Shoshana)', SB, '{{email}}', 'I can waive the late fee ONLY for the next 24 hours!', TEXTS.mail4, true);

  nextDay('d5', 'Day 5', '09:25', 'c7', 15);
  check('c7', 'sms5', 'a text and an email from Stuart, asking them to call you');
  sms('sms5', 'Text 4 (Stuart)', SS_LINE, TEXTS.sms5);
  mail('mail5', 'Email 4 (Stuart)', SS, '{{email}}', 'We need to fix this ASAP!', TEXTS.mail5, true);
  mail('remind5', 'Last reminder to Shoshana', AUTO, SB, 'Please call {{clientName}} re: DELINQUENCY!', REMIND5);
  fn('done', 'Done', 'set_next', { value: 'end' });

  fn('ask', 'Ask Shoshana: continue or stop?', 'request_decision', {
    question: '{{clientName}} has been in touch since the payment failed. Continue the automatic messages?',
    options: [{ label: 'Continue the messages', value: 'continue' }, { label: 'Stop the messages', value: 'stop' }],
    result_var: 'sbAnswer', timeout: trial ? '30m' : '7d', timeout_value: 'no_answer', nextStep: '@ask_if',
    recipient_kind: 'raw', recipient_email: to(SB, 'email'), create_task: false, email_from: AUTO,
    email_subject: tag + '{{clientName}} got in touch: continue the payment messages?', email_html: ASK, context_html: '{{inboundHtml}}',
  }, null, STOP);
  fn('ask_if', 'Continue?', 'evaluate_condition', { variable: 'sbAnswer', operator: '==', value: 'continue', then: '@go_mark', else: '@done' }, null, STOP);
  // What came in before she answered, she has dealt with.
  fn('go_mark', 'From her answer on, watch again', 'inbound_since', { phone: '{{phone}}' }, { inboundMark: '{{this.output.last_id}}' }, STOP);
  // She may answer at night or on Shabbos; the client hears from us in hours.
  fn('go', 'Continue: now, or the next workday at 9', 'business_deadline', { days: 0, time: '09:00', noSunday: true, orNow: true }, { sendAt: '{{this.output.deadline_at}}' }, STOP);
  fn('go_wait', 'Continue: wait for it', 'wait_for', trial ? { duration: '2m', nextStep: '@back' } : { at: '{{sendAt}}', nextStep: '@back' }, null, STOP);
  fn('back', 'Back to the message that was held', 'evaluate_condition', { branches: sites.map((k) => ({ variable: 'heldAt', operator: '==', value: k, then: '@' + k })), else: '@done' }, null, STOP);

  mail('od_mail', 'Old delinquent: tell Shoshana', AUTO, SB, 'Old Delinquent Failed Payment - {{clientName}}', OD_MAIL);
  matter('od_matter');
  clio('od_task', 'Old delinquent: Clio task Late Fee', 'POST', 'tasks.json', task('Late Fee', 1889155), SEND);

  const at = Object.fromEntries(S.map((s, i) => [s.key, i + 1]));
  const num = (v) => {
    if (typeof v !== 'string' || v[0] !== '@') return v;
    if (!at[v.slice(1)]) throw new Error('no step ' + v);
    return at[v.slice(1)];
  };
  return S.map(({ label, type, config, error_policy }) => {
    const c = JSON.parse(JSON.stringify(config));
    if (c.params) for (const k of ['nextStep', 'then', 'else', 'value']) if (k in c.params) c.params[k] = num(c.params[k]);
    if (c.params && c.params.branches) for (const b of c.params.branches) b.then = num(b.then);
    return Object.assign({ label, type, config: c }, error_policy ? { error_policy } : {});
  });
}
// ── END DEFINITION ──
const RULE = 21, ACTION = 24, OLD_WF = 60;
// Stored events (email_ingest_executions ids): installment failures in both date formats…
const POS = [37157, 36991, 36931, 36930, 36395, 36293, 36048, 35946, 35657, 35514, 35350, 35017, 34763, 34654, 34506, 34036];
// …and Clio mail that must start nothing: a bill, two installments that went through.
const NEG = [37219, 36189, 35202];

const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x))
  ? Object.keys(x).sort().reduce((o, key) => (o[key] = x[key], o), {}) : x);
const same = (a, b) => canon(a) === canon(b);
const J = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const fail = (m, extra) => { console.error('NO-GO — paste this to Claude:', m, extra ?? ''); throw new Error(m); };
const view = (s) => ({ label: s.label ?? null, type: s.type, config: J(s.config), error_policy: J(s.error_policy) ?? null });
const stepsMatch = (rows, steps) => rows.length === steps.length && rows.every((r, i) => same(view(r), view(steps[i])));
const testStep = (step, variables, dry_run) => apiSend('/workflows/test-step', 'POST', { step, variables, dry_run });
const liveStep = async (step, vars, what) => {
  const r = await testStep(step, vars, false);
  if (!r || r.success !== true) fail(what + ': ' + ((r && r.error) || 'no answer'), r);
  return Object.assign({}, vars, r.set_vars || {});
};
const words = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
if (!['DRY', 'INSTALL', 'TRIAL', 'LIVE'].includes(MODE)) fail('MODE is ' + MODE);

// ── 0. the server has the new options; the rule is the one this was written for ──
const meta = (await apiSend('/workflows/functions', 'GET')).meta || {};
const STEPS = buildSteps(null);
const missing = STEPS.filter((s) => s.type === 'internal_function' && !meta[s.config.function_name]);
if (missing.length) fail('this server lacks: ' + missing.map((s) => s.config.function_name).join(', '));
const bd = (meta.business_deadline.params || []).map((p) => p.name);
if (!bd.includes('noSunday') || !bd.includes('orNow')) fail('business_deadline has no noSunday / orNow — the code is not deployed yet');
const readRule = async () => (await apiSend('/api/email-ingest/rules/' + RULE, 'GET')).rule;
const rule = await readRule();
if (!rule || rule.name !== 'clio payment failed' || Number(rule.active) !== 1 || rule.match_mode !== 'conditions') fail('email rule ' + RULE + ' is not the one expected', rule);
const theAction = (r) => { const a = r.actions || [];
  if (a.length !== 1 || Number(a[0].id) !== ACTION || a[0].action_type !== 'workflow') fail('email rule ' + RULE + ' does not carry exactly its one workflow action', a);
  return { active: Number(a[0].active), wf: Number(J(a[0].config).workflow_id), config: J(a[0].config) }; };
theAction(rule);

const findWf = async (name) => {
  const w = ((await apiSend('/workflows', 'GET', { search: name, limit: 100 })).workflows || []).filter((x) => x.name === name);
  if (w.length > 1) fail('more than one workflow is named ' + name, w.map((x) => x.id));
  return w.length ? Number(w[0].id) : null;
};
/** Workflow `name` exists, published once, with exactly these steps. */
const publishedAs = async (id, steps) => {
  const w = await apiSend('/workflows/' + id, 'GET');
  if (Number(w.workflow.active) !== 1 || w.has_draft || Number(w.workflow.current_version) < 1 || !stepsMatch(w.steps || [], steps)) fail('workflow ' + id + ' is not published as written here', w.workflow);
};
const install = async (name, description, steps) => {
  let id = await findWf(name);
  if (id == null) {
    const r = await apiSend('/workflows/bulk', 'POST', { name, description, steps });
    id = Number(r.workflowId);
    if (!(id > 0) || r.stepCount !== steps.length) fail('bulk create answered oddly', r);
  }
  const w = await apiSend('/workflows/' + id, 'GET');
  if (!stepsMatch(w.steps || [], steps)) fail('workflow ' + id + ' has other steps than this script', w.workflow);
  if (w.has_draft) {
    if (Number(w.workflow.current_version) !== 0 || Number(w.workflow.draft_version) !== 1) fail('workflow ' + id + ' has an unexpected draft', w.workflow);
    await apiSend('/workflows/' + id + '/publish', 'POST', { expected_base: { draft_version: 1, step_count: steps.length } });
  }
  await publishedAs(id, steps);
  return id;
};

// ── TRIAL ──
if (MODE === 'TRIAL') {
  if (!/^\d{10}$/.test(TRIAL.phone) || !/^[^@\s]+@[^@\s]+$/.test(TRIAL.email) || !/^\d+$/.test(TRIAL.contact) || !TRIAL.name) fail('fill in TRIAL: phone (10 digits), email, contact (Clio id), name');
  const steps = buildSteps({ phone: TRIAL.phone, email: TRIAL.email });
  // Nothing in the trial may be able to reach anyone else.
  for (const s of steps) if (['send_sms', 'send_email'].includes(s.config.function_name) && s.config.params.to !== (s.config.function_name === 'send_sms' ? TRIAL.phone : TRIAL.email)) fail('a trial message is addressed to ' + s.config.params.to);
  const init = { source: 'trial', clioContactId: TRIAL.contact, clientName: TRIAL.name, amount: '$1.00', failedAt: 'Dec 23, 2026 12:00pm EST', failedDay: 'Wednesday' };
  const who = await testStep(steps[0], init, false);
  if (!who || who.success !== true) fail('Clio did not return contact ' + TRIAL.contact, who);
  const c = who.output && who.output.data;
  if (!c || words(c.name) !== words(TRIAL.name)) fail('Clio contact ' + TRIAL.contact + ' is "' + (c && c.name) + '", not "' + TRIAL.name + '"');
  const flag = await liveStep(steps[1], Object.assign({}, init, who.set_vars), 'reading "Old Delinquent?"');
  if ((Number(flag.oldDelinquent) === 1) !== (TRIAL.oldDelinquent === true)) fail('"Old Delinquent?" on this contact is ' + flag.oldDelinquent + ', TRIAL.oldDelinquent says ' + TRIAL.oldDelinquent);
  const m = await liveStep(steps.find((s) => /newest matter/.test(s.label)), init, 'finding the matter');
  if (!m.matterId) fail('that contact has no matter in Clio, and the tasks need one');
  const id = await install(NAME + ' (TRIAL)', 'Trial copy: every message goes to one tester. Safe to delete. (ref/migrations/2026-12-23_payment_failed.console.js)', steps);
  const run = await apiSend('/workflows/' + id + '/start', 'POST', { init_data: init });
  console.log('GO — trial run ' + run.executionId + ' of workflow ' + id + ' started; all messages go to ' + TRIAL.phone + ' and ' + TRIAL.email + (TRIAL.oldDelinquent ? '.' : ' over about 25 minutes. Completing the "Payment Failed" task in Clio stops it.'));
  return;
}

// ── 1. the stored emails ──
const matches = async (exec_id) => { const r = ((await apiSend('/api/email-ingest/rules/test-match', 'POST',
  { match_mode: rule.match_mode, match_config: J(rule.match_config), exec_id, include_misses: true })).rows || [])[0];
  if (!r || typeof r.matched !== 'boolean') fail('no match answer for event ' + exec_id, r); return r.matched; };
for (const id of NEG) if (await matches(id)) fail('event ' + id + ' matches and must not');
// Only the first part of a long email is stored, as cut-off JSON; pull a field out of it.
const field = (json, key) => {
  const at = json.indexOf('"' + key + '":"');
  if (at < 0) return '';
  let raw = '';
  for (let i = at + key.length + 4; i < json.length && json[i] !== '"'; i++) { raw += json[i]; if (json[i] === '\\') raw += json[++i] || ''; }
  for (let cut = 0; cut < 8; cut++) { try { return JSON.parse('"' + raw.slice(0, raw.length - cut) + '"'); } catch (e) { /* cut inside an escape */ } }
  return '';
};
const contactStep = STEPS[0], flagStep = STEPS[1], matterStep = STEPS[3];
let sample = null, delinquent = 0, noPhone = 0, noEmail = 0;
for (const id of POS) {
  if (!(await matches(id))) fail('failure email ' + id + ' does not match');
  const raw = J((await apiSend('/api/email-ingest/executions/' + id, 'GET')).execution.raw_input);
  const json = raw && raw._truncated ? String(raw.preview) : JSON.stringify(raw);
  const input = { subject: field(json, 'subject'), text: field(json, 'text'), html: field(json, 'html') };
  const t = await apiSend('/api/email-ingest/rules/test-transform', 'POST', { transform_mode: 'code', transform_config: { code: CODE }, input });
  if (!t.transform || !t.transform.ok) fail('the transform fails on event ' + id, t.transform);
  const o = t.transform.output;
  for (const k of ['clioContactId', 'clientName', 'amount', 'failedAt', 'failedDay']) if (!o[k]) fail('event ' + id + ' gives no ' + k, o);
  // Clio itself says whose id that is: same person as in the subject line.
  const got = await testStep(contactStep, Object.assign({}, o), false);
  if (!got || got.success !== true) fail('Clio did not return the client of event ' + id, got);
  if (words(got.output.data.name) !== words(o.clientName)) fail('event ' + id + ': the email says "' + o.clientName + '", Clio says "' + got.output.data.name + '"');
  let v = Object.assign({}, o, got.set_vars);
  if (!v.firstName) fail('event ' + id + ': no first name in Clio', got.output);
  v = await liveStep(flagStep, v, 'event ' + id + ', reading "Old Delinquent?"');
  v = await liveStep(matterStep, v, 'event ' + id + ', finding the matter');
  if (!v.matterId) fail('event ' + id + ': the client has no matter in Clio', v);
  if (Number(v.oldDelinquent) === 1) delinquent++;
  if (!v.phone) noPhone++;
  if (!v.email) noEmail++;
  console.log(id + ': ' + o.clientName + ', ' + o.amount + ', ' + o.failedDay + ' ' + o.failedAt + (Number(v.oldDelinquent) === 1 ? ', OLD DELINQUENT' : '') + (v.phone ? '' : ', NO PHONE') + (v.email ? '' : ', NO EMAIL'));
  sample = Object.assign({}, v, { matter: { id: Number(v.matterId) }, clioTaskId: 1, taskStatus: 'pending', sendAt: '2027-01-04T14:00:00.000Z',
    inboundMark: 1, inboundCount: 1, inboundHtml: '<ul><li>Text: hello</li></ul>', heldAt: 'c1', nextUp: 'the first text', sbAnswer: 'continue' });
}
for (let i = 0; i < STEPS.length; i++) {
  const r = await testStep(STEPS[i], Object.assign({}, sample), true);
  if (!r || r.success !== true || r.validation_error || r.setting_ref_error) fail('step ' + (i + 1) + ' does not validate', r);
  const loose = (r.unresolved_placeholders || []).filter((p) => !/^\{\{this[.}]/.test(String(p)));
  if (loose.length) fail('step ' + (i + 1) + ' has placeholders nothing fills', loose);
}
console.log(POS.length + ' failures read correctly and found in Clio (' + delinquent + ' old delinquent, ' + noPhone + ' without a phone, ' + noEmail + ' without an email); ' + NEG.length + ' lookalikes ignored; all ' + STEPS.length + ' steps validate');
if (MODE === 'DRY') { console.log('GO (dry run) — nothing was written. Next: MODE = INSTALL.'); return; }

// ── 2. the workflow ──
if (MODE === 'INSTALL') {
  const id = await install(NAME, WF_DESCRIPTION, STEPS);
  if (theAction(await readRule()).wf === id) fail('email rule ' + RULE + ' already points at workflow ' + id);
  console.log('GO — workflow ' + id + ' is installed; nothing starts it yet.');
  return;
}

// ── 3. LIVE: the email rule ──
const wfId = await findWf(NAME);
if (wfId == null) fail('install first (MODE = INSTALL)');
await publishedAs(wfId, STEPS);
const before = theAction(rule);
if (before.wf !== wfId) {
  if (before.wf !== OLD_WF || before.active !== 1) fail('the action of rule ' + RULE + ' does not start workflow ' + OLD_WF, before);
}
if (rule.transform_mode !== 'code' || (J(rule.transform_config) || {}).code !== CODE) fail('the reader of rule ' + RULE + ' is not the one written here', rule.transform_config);
await apiSend('/api/email-ingest/rule-actions/' + ACTION, 'PUT', { name: NAME, config: { workflow_id: wfId }, active: 1 });
const after = await readRule(), act = theAction(after);
if (Number(after.active) !== 1 || !same(J(after.match_config), J(rule.match_config)) || after.transform_mode !== 'code' || (J(after.transform_config) || {}).code !== CODE ||
  act.active !== 1 || !same(act.config, { workflow_id: wfId })) fail('rule ' + RULE + ' is not as written — switch its action off in Automations', after);
console.log('GO — LIVE: every failed installment now starts workflow ' + wfId + '. Clients already in ' + OLD_WF + ' finish there.');
})();
