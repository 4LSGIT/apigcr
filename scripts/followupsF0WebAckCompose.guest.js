// Follow-ups F0 - wf 27 step 52 "ack: compose" (custom_code, SAFE mode).
// Source of the step's code; scripts/followupsF0Wf27V13.js builds it into the
// definition payload. Runs in the QuickJS guest: `input` in, the final
// expression out ({ set_vars }). ref/FOLLOWUPS_DESIGN.md section 13.
//
// NEVER write two opening or two closing braces next to each other in this
// file, comments included: the engine resolves placeholders across the WHOLE
// step config, this code too, before the step runs. The token strings are
// built from OPEN + name + CLOSE below for that reason.
//
// What it does, in one pass over each text:
//   - fills exactly four tokens: first_name, firm.name, firm.phone,
//     response_time (the list the settings registry's ackTemplateCheck
//     allows; tests/followupsF0.test.js pins the two lists equal). A text
//     holding any other token, or a stray brace pair, turns its channel off.
//   - a filled value is never scanned again, so a lead who types a token
//     into the name field gets that text back verbatim, not expanded.
//   - first_name = the first word of the name the lead typed, trimmed, used
//     only when it is 1-30 letters (any script, with their marks),
//     apostrophes or hyphens and holds at least one letter. Anything else (a
//     URL, an address, digits, a longer word) counts as no name: the token
//     and ONE space before it are dropped ("Hello ," never appears: the
//     greeting reads "Hello,"). The lead chooses both the name and the
//     address it goes to, so the firm never writes them an arbitrary word.
//   - any other token the text uses whose value is empty (firm.name,
//     firm.phone, response_time) turns that channel OFF, with an ack_note
//     naming it: "within ." or "call us at ." is never sent.
//   - firm.phone: 10 digits (or 11 starting with 1) are written (248) 555-0100;
//     anything else is left as stored (the workflow engine has no |phone).
//   - the lead's phone is texted only when it is 10 digits, or 11 starting
//     with 1 (sent as the last 10); anything else = no text.
//   - each channel: its switch (anything but '0' = on), the site allowlist,
//     the lead's address, a sender (the setting, else the firm default), a
//     non-empty text. The text also stays off when the form says
//     preferred_contact is exactly 'email' (the email always goes).
// Sets ack_email / ack_sms to '1' or '' - the next steps send only on '1' -
// and ack_note, one line saying why a channel is off, for the run history.
var OPEN = '{' + '{';
var CLOSE = '}' + '}';
var TOKENS = ['first_name', 'firm.name', 'firm.phone', 'response_time'];
var TOKEN_RE = new RegExp('( ?)\\{\\{([^{}]*)\\}\\}', 'g');

function str(v) { return v == null ? '' : String(v); }
function digits(v) { return str(v).replace(/\D/g, ''); }
function ten(v) {
  var d = digits(v);
  if (d.length === 11 && d.charAt(0) === '1') d = d.slice(1);
  return d.length === 10 ? d : '';
}
function on(v) { return str(v).trim() !== '0'; }

// null = fine; else the reason the text cannot be used.
function problem(tpl) {
  if (str(tpl).trim() === '') return 'empty';
  var bad = [];
  var rest = str(tpl).replace(TOKEN_RE, function (m, sp, name) {
    if (TOKENS.indexOf(name.trim()) === -1) bad.push(OPEN + name.trim() + CLOSE);
    return '';
  });
  if (bad.length) return 'unknown placeholder ' + bad.join(', ');
  if (rest.indexOf(OPEN) !== -1 || rest.indexOf(CLOSE) !== -1) return 'a stray brace pair';
  return null;
}

// Anchored, one character class, bounded: linear.
var NAME_RE = new RegExp("^[\\p{L}\\p{M}'\u2019-]{1,30}$", 'u');
var LETTER_RE = new RegExp('\\p{L}', 'u');
function greetingName(v) {
  var w = str(v).trim().split(/\s+/)[0] || '';
  return (NAME_RE.test(w) && LETTER_RE.test(w)) ? w : '';
}

var fp = ten(input.firm_phone);
var firstName = greetingName(input.lead_name);
var VALUES = {
  'first_name': firstName,
  'firm.name': str(input.firm_name).trim(),
  'firm.phone': fp ? '(' + fp.slice(0, 3) + ') ' + fp.slice(3, 6) + '-' + fp.slice(6) : str(input.firm_phone).trim(),
  'response_time': str(input.response_time).trim()
};

// The tokens a text uses whose value is empty (first_name aside: it drops).
function emptyIn(tpl) {
  var out = [];
  str(tpl).replace(TOKEN_RE, function (m, sp, name) {
    var k = name.trim();
    if (k !== 'first_name' && VALUES[k] === '' && out.indexOf(k) === -1) out.push(k);
    return '';
  });
  return out;
}
function emptyNote(list) {
  return list.map(function (k) { return OPEN + k + CLOSE; }).join(', ') + ' has no value';
}

// One pass: each token is replaced once and the result is not read again.
function fill(tpl) {
  return str(tpl).replace(TOKEN_RE, function (m, sp, name) {
    var v = VALUES[name.trim()];
    if (name.trim() === 'first_name' && v === '') return '';
    return sp + v;
  });
}

var sites = str(input.sites).split(',').map(function (s) { return s.trim().toLowerCase(); }).filter(function (s) { return s; });
var site = str(input.site).trim().toLowerCase();
var siteOk = site !== '' && sites.indexOf(site) !== -1;

var notes = [];
var email = str(input.lead_email).trim();
var emailFrom = str(input.email_from).trim() || str(input.email_from_default).trim();
var subjectProblem = problem(input.subject_tpl);
var bodyProblem = problem(input.email_tpl);
var sendEmail = false;
if (!on(input.email_on)) notes.push('email: switched off');
else if (!siteOk) notes.push('email: site "' + str(input.site) + '" is not in the site list');
else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) notes.push('email: no usable address');
else if (!emailFrom) notes.push('email: no sender');
else if (subjectProblem) notes.push('email: subject - ' + subjectProblem);
else if (bodyProblem) notes.push('email: text - ' + bodyProblem);
else if (emptyIn(str(input.subject_tpl) + ' ' + str(input.email_tpl)).length) notes.push('email: ' + emptyNote(emptyIn(str(input.subject_tpl) + ' ' + str(input.email_tpl))));
else sendEmail = true;

var smsTo = ten(input.lead_phone);
var smsFrom = ten(input.sms_from) || ten(input.sms_from_default);
var smsProblem = problem(input.sms_tpl);
var sendSms = false;
if (!on(input.sms_on)) notes.push('text: switched off');
else if (!siteOk) notes.push('text: site "' + str(input.site) + '" is not in the site list');
else if (str(input.preferred_contact) === 'email') notes.push('text: the form asked for email');
else if (!smsTo) notes.push('text: no 10-digit phone');
else if (!smsFrom) notes.push('text: no sending line');
else if (smsProblem) notes.push('text: ' + smsProblem);
else if (emptyIn(input.sms_tpl).length) notes.push('text: ' + emptyNote(emptyIn(input.sms_tpl)));
else sendSms = true;

({ set_vars: {
  ack_email: sendEmail ? '1' : '',
  ack_sms: sendSms ? '1' : '',
  ack_from: sendEmail ? emailFrom : '',
  ack_to: sendEmail ? email : '',
  ack_subject: sendEmail ? fill(input.subject_tpl) : '',
  ack_email_text: sendEmail ? fill(input.email_tpl) : '',
  ack_sms_from: sendSms ? smsFrom : '',
  ack_sms_to: sendSms ? smsTo : '',
  ack_sms_text: sendSms ? fill(input.sms_tpl) : '',
  ack_note: notes.join('; ') || 'email and text'
} });
