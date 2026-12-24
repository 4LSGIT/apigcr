/**
 * Follow-ups F1b — who sent an outgoing text or email: every caller of
 * phoneService.sendSms / sendMms and emailService.sendEmail / sendEmailDirect
 * states it (lib/sentBy.js; rulings: Fred 2026-12-09, FOLLOW_MAN 2026-12-09).
 *
 *   1. lib/sentBy: a staff JWT → the person at the keyboard (the ACTOR under
 *      live View-as), an API key → 0, anything else → null; checkSentBy
 *      refuses what is not a users.user.
 *   2. THE INVENTORY: one row per call site in routes/, services/, lib/ with
 *      the value it passes. The sweep (tests/helpers/sendCallScan.js) fails
 *      when a call appears that has no row — a new sender would otherwise
 *      write NULL, silently — when a row's call is gone, or when a call does
 *      not carry its row's value WHERE THE SERVICE READS IT: in the LAST
 *      top-level argument, with the service's argument count (an options
 *      object in another positional slot is ignored by the service), and
 *      with no spread after `sent_by` / `sentBy` in that literal (the spread
 *      could override it).
 *      KNOWN BLIND SPOTS of the call scan — forms that reach a send function
 *      without a `name(` call: bracket access (`svc['sendSms'](`), an alias
 *      or passed reference (`const s = svc.sendSms; s(`), a renamed
 *      destructure (`const { sendSms: s } = …`), `.call` / `.apply` /
 *      `.bind`. A second sweep fails when any of those forms appears for
 *      these names in routes/, services/ or lib/, so a call cannot hide in
 *      one. Also asserted: the scanner does not desync on any scanned file
 *      (regex literals such as /"/g once left the rest of a file's comments
 *      unblanked).
 *   3. Driven: the staff routes (Comms hub SMS, /internal/sms|mms|email) with
 *      a staff JWT, an API key and a live View-as token; the legacy
 *      /ringcentral shim (states nothing → NULL); the workflow functions
 *      send_sms / send_mms / send_email (0). The send seam is spied, the
 *      route and the function run for real. More callers are pinned where
 *      their own suites already assert the call shape (brandsBr2, ctaInputs,
 *      esignSend, emailAttachments.workflow, portalCallbackService,
 *      apptService.providerCancelNotice) and the comms hub's mail sends in
 *      mailboxS3.send / mailboxSendExtras.send (the email_log row's sent_by).
 *      The writes themselves are proven on the real engine in
 *      tests/followupsF1bSentBy.mysql.test.js.
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'f1b-sent-by-test-secret';
process.env.INTERNAL_API_KEY = 'yci_f1b_sent_by_internal';   // secret-scan: allow
process.env.RINGCENTRAL_API_KEY = 'f1b-legacy-rc-key';       // secret-scan: allow

const fs = require('fs');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');

const { sentByOf, sentByOfAuth, checkSentBy, AUTOMATION } = require('../lib/sentBy');
const { findCalls, scan, splitArgs, spreadAfterSender, blindSpotForms } = require('./helpers/sendCallScan');

const ROOT = path.join(__dirname, '..');

// ─────────────────────────────────────────────────────────────────────────────
describe('lib/sentBy', () => {
  test('a staff JWT → its user id; an API key → 0 (AUTOMATION); nothing / a portal token → null', () => {
    expect(sentByOf({ auth: { type: 'jwt', userId: '22' } })).toBe(22);
    expect(sentByOf({ auth: { type: 'jwt', userId: 6 } })).toBe(6);
    expect(AUTOMATION).toBe(0);
    expect(sentByOf({ auth: { type: 'api_key', key_label: 'internal' } })).toBe(0);
    expect(sentByOf({ auth: { type: 'api_key', key_id: 4, scopes: null } })).toBe(0);
    expect(sentByOf({})).toBeNull();
    expect(sentByOf(null)).toBeNull();
    expect(sentByOf({ auth: { type: 'portal', contactId: 9 } })).toBeNull();
  });

  test('live View-as: the ACTOR (req.auth.impersonator) — the column says who typed it', () => {
    expect(sentByOf({ auth: { type: 'jwt', userId: '22', impersonator: { userId: 6, username: 'fred' } } })).toBe(6);
  });

  test('a JWT whose id is not a staff users.user (0, out of tinyint range, not a number, empty) → null, never a wrong id', () => {
    for (const userId of ['0', 0, '128', 300, '-1', 'abc', '', null, undefined, '1.5']) {
      expect([userId, sentByOf({ auth: { type: 'jwt', userId } })]).toEqual([userId, null]);
    }
    expect(sentByOf({ auth: { type: 'jwt', userId: '22', impersonator: { userId: 'x' } } })).toBeNull();
    expect(sentByOfAuth({ type: 'jwt', userId: '127' })).toBe(127);
    expect(sentByOfAuth(null)).toBeNull();
  });

  test('checkSentBy: absent → null; a users.user (0…127) as itself; anything else throws', () => {
    expect(checkSentBy(undefined, 'x')).toBeNull();
    expect(checkSentBy(null, 'x')).toBeNull();
    expect(checkSentBy(0, 'x')).toBe(0);
    expect(checkSentBy(127, 'x')).toBe(127);
    for (const bad of ['6', '0', 128, -1, 1.5, NaN, true, false, {}, []]) {
      expect(() => checkSentBy(bad, 'phoneService.sendSms')).toThrow(/^phoneService\.sendSms: sentBy must be a users\.user \(0-127\) or absent/);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. THE INVENTORY. One row per call, in source order within its file.
//    STAFF     the signed-in sender (sentByOf(req) — JWT → id, API key → 0)
//    AUTO      0 — an automation
//    PASS      hands on its own caller's value (the comms hub's two services)
//    WRAPPER   a call of a file-local wrapper that sets the value itself
//    NULL      states nothing → NULL (the legacy /ringcentral shims, ruled)
// ─────────────────────────────────────────────────────────────────────────────
const STAFF_SMS = /\{\s*sentBy:\s*sentByOf\(req\)\s*\}/;
const STAFF_MAIL = /sent_by:\s*sentByOf\(req\)/;
const AUTO_SMS = /\{\s*sentBy:\s*0\s*(?:,\s*purpose:[^}]*)?\}/;
const AUTO_MAIL = /sent_by:\s*0\b/;
// The service's argument count: the sender rides in the LAST one (phoneService's options; emailService's opts).
// A row overrides it when the name is another module's function (phoneCommsService.sendSms takes 4).
const ARITY = { sendSms: 5, sendMms: 6, sendEmail: 2, sendEmailDirect: 3 };

/**
 * The four names called in RAW source, counted per line with NO help from the
 * scanner's tokenizer: comment-led lines and block comments skipped, a match
 * after a `//` with no quote between them skipped, definitions (`function x(`,
 * a method `x(…) {` on one line) skipped. Naive on purpose — it is the net for
 * a tokenizer that over-blanks (reads a division as a regex, a backtick in a
 * regex as a template) and so hides a call: such a file counts more here than
 * in findCalls.
 */
function rawCallCount(src) {
  const RE = /(?<![\w$])(?:sendSms|sendMms|sendEmail|sendEmailDirect)\s*\(/g;
  let n = 0; let inBlock = false;
  for (const line of src.split('\n')) {
    const t = line.trim();
    if (inBlock) { if (t.includes('*/')) inBlock = false; continue; }
    if (t.startsWith('//') || t.startsWith('*')) continue;
    if (t.startsWith('/*')) { if (!t.includes('*/')) inBlock = true; continue; }
    for (const m of line.matchAll(RE)) {
      const before = line.slice(0, m.index);
      if (/\bfunction\s*$/.test(before)) continue;
      if (/^\s*(?:async\s+)?$/.test(before) && /\)\s*\{\s*$/.test(line)) continue;
      if (/\/\/[^'"`]*$/.test(before)) continue;
      n++;
    }
  }
  return n;
}

/** What is wrong with call `c` (from findCalls) against its inventory row `r` — null when nothing. */
function rowProblem(c, r) {
  const args = splitArgs(c.args);
  if (c.fn !== r.fn) return `is ${c.fn}, the row says ${r.fn}`;
  if (args.some(spreadAfterSender)) return `${c.fn}: a spread follows the sender in its literal — it could override the value`;
  if (r.v === null || r.v === 'WRAPPER') {
    return /sent(?:By|_by)/.test(c.args) ? `${c.fn} states a sender, the row says ${r.v === null ? 'NULL' : 'its wrapper does'}` : null;
  }
  const n = r.n || ARITY[c.fn];
  if (args.length !== n) return `${c.fn} has ${args.length} arguments, the service reads the sender from argument ${n}`;
  if (!r.re.test(args[args.length - 1])) return `${c.fn} does not pass ${r.v === 0 ? '0' : r.v} in its last argument (${r.why})`;
  return null;
}
const S = (fn, why) => ({ v: 'STAFF', fn, re: fn.startsWith('sendEmail') ? STAFF_MAIL : STAFF_SMS, why });
const A = (fn, why) => ({ v: 0, fn, re: fn.startsWith('sendEmail') ? AUTO_MAIL : AUTO_SMS, why });
const INVENTORY = {
  'lib/alerting.js': [A('sendEmail', 'system alert'), A('sendSms', 'system alert text')],
  'lib/internal_functions/communication.js': [A('sendSms', 'send_sms'), A('sendEmail', 'send_email'), A('sendMms', 'send_mms')],
  'lib/internal_functions/connections.js': [A('sendEmail', 'connection notice')],
  'lib/internal_functions/court.js': [A('sendEmail', 'court digest')],
  'lib/internal_functions/decisions.js': [A('sendEmail', 'decision notice'), A('sendSms', 'decision text')],
  'lib/internal_functions/forwarding.js': [A('sendEmail', 'forwarder'), A('sendSms', 'forwarder')],
  'lib/internal_functions/leadSummary.js': [A('sendEmail', 'lead summary')],
  'lib/internal_functions/mailDigest.js': [A('sendEmail', 'mail digest')],
  'lib/internal_functions/portalCallback.js': [A('sendSms', 'callback reminder'), A('sendEmail', 'callback reminder')],
  'lib/internal_functions/reports.js': [A('sendEmail', 'scheduled report')],
  'lib/internal_functions/tasks.js': [A('sendEmail', 'task summary'), A('sendSms', 'task summary')],
  'lib/internal_functions/trustee.js': [A('sendEmail', 'trustee dry-run debug mail')],
  'lib/job_executor.js': [A('sendEmail', 'task due'), A('sendSms', 'task due'), A('sendEmail', 'task starts'), A('sendSms', 'task starts')],
  'routes/api.alertIt.js': [A('sendEmail', 'IT alert'), A('sendSms', 'IT alert text')],
  'routes/api.cta.js': [S('sendEmail', 'SU sends a CTA (JWT-only)'), S('sendSms', 'SU sends a CTA (JWT-only)')],
  'routes/api.emailCredentials.js': [A('sendEmail', 'sender test: canned text (ruled 0)')],
  'routes/api.featureRequests.js': [
    A('sendEmail', 'the file-local sendEmail wrapper'),
    { v: 'WRAPPER', fn: 'sendEmail', why: 'via the wrapper — notifyOperator, the two operator notices (T8d-3)' },
    { v: 'WRAPPER', fn: 'sendEmail', why: 'via the wrapper' }, { v: 'WRAPPER', fn: 'sendEmail', why: 'via the wrapper' },
  ],
  'routes/api.issueReports.js': [A('sendEmail', 'issue report notice')],
  'routes/api.keyRenewalRequests.js': [A('sendEmail', 'key renewal notice')],
  'routes/api.keySelfRevoke.js': [A('sendEmail', 'key revoke notice')],
  'routes/api.phoneComms.js': [{ ...S('sendSms', 'Comms hub composer (phoneCommsService.sendSms)'), n: 4 }],
  'routes/api.phoneLines.js': [S('sendSms', 'SU test SMS: the SU types it')],
  'routes/auth.recovery.js': [A('sendEmail', 'recovery address: the code to the address being confirmed'), A('sendEmail', 'recovery address change asked for: the staff address, the reset address, IT (one loop)'), A('sendEmail', 'recovery address changed: the staff address, the old reset address, IT (one loop)')],
  'routes/auth.profile.js': [A('sendEmail', 'staff address changed: the old address, IT (one loop)')],
  'services/mcpOauthNotice.js': [A('sendEmail', 'new AI-app connection: the user'), A('sendEmail', 'new AI-app connection: IT')],
  'routes/auth.password.js': [A('sendEmail', 'password reset'), A('sendEmail', 'IT notice of a reset')],
  'routes/booking.js': [A('sendSms', 'booking confirmation'), A('sendEmail', 'booking confirmation')],
  'routes/internal/email.js': [S('sendEmail', 'Communicate tab / sending forms')],
  'routes/internal/emailTest.js': [S('sendEmail', 'email diagnostic, public path'), S('sendEmailDirect', 'email diagnostic, override path')],
  'routes/internal/mms.js': [S('sendMms', 'Communicate tab / sending forms')],
  'routes/internal/sms.js': [S('sendSms', 'Communicate tab / sending forms')],
  'routes/manage.js': [A('sendSms', 'manage-page text')],
  'routes/ringcentral.js': [
    A('sendEmail', 'legacy-route-hit alert'),
    { v: null, fn: 'sendSms', why: 'legacy trap shim — unknown external caller (ruled NULL)' },
    { v: null, fn: 'sendMms', why: 'legacy trap shim — unknown external caller (ruled NULL)' },
  ],
  'services/apptService.js': [A('sendSms', 'staff alert of a client change'), A('sendSms', 'provider cancel notice'), A('sendSms', 'appt confirmation'), A('sendEmail', 'appt confirmation')],
  'services/campaignService.js': [
    { v: 'STAFF', fn: 'sendEmailDirect', re: /sent_by:\s*sentByOfAuth\(auth\)/, why: 'marketing test send to oneself' },
    A('sendEmailDirect', 'sendPromotional'), A('sendMms', 'campaign'), A('sendSms', 'campaign'),
    A('sendEmailDirect', 'campaign marketing bulk'), A('sendEmailDirect', 'campaign over the cap'), A('sendEmail', 'campaign operational'),
  ],
  'services/clientUploadCompletionService.js': [A('sendEmail', 'upload-complete notice')],
  'services/courtDocDigestService.js': [A('sendEmail', 'court documents review email, from automations@')],
  'services/emailAttachmentCommsService.js': [A('sendEmail', 'filing notice: generated, from automations@ (ruled 0)')],
  'services/esignSendService.js': [A('sendEmail', 'e-sign recall notice')],
  'services/followupDigestService.js': [A('sendEmail', 'follow-ups digest (F3), from automations@')],
  'services/eventService.js': [A('sendEmail', 'gcal failure alert'), A('sendEmail', 'upcoming events'), A('sendSms', 'upcoming events')],
  'services/issueReportService.js': [{ v: 'STAFF', fn: 'sendEmail', re: /sent_by:\s*sentBy\b/, why: 'Support Inbox reply: the admin types it; respond() gets the route\'s sentByOf(req) (F1b review)' }],
  'services/mailbox/mailboxScheduledSendService.js': [A('sendEmail', 'scheduled-send failure notice')],
  'services/mailbox/mailboxSendService.js': [{ v: 'PASS', fn: 'sendEmailDirect', re: /sent_by:\s*sentBy\b/, why: 'comms hub mail: the route\'s sender, or the scheduler' }],
  'services/sendGate.js': [
    { v: 'PASS', fn: 'sendEmail', re: /sent_by: args\[0\]\.sent_by/, why: 'a held email, released: its first caller\'s sender' },
    { v: 'PASS', fn: 'sendMms', re: /\bsentBy \}/, why: 'a held MMS, released' }, { v: 'PASS', fn: 'sendSms', re: /\bsentBy \}/, why: 'a held text, released' },
  ],
  'services/phoneCommsService.js': [{ v: 'PASS', fn: 'sendSms', re: /\{\s*sentBy\s*\}/, why: 'comms hub SMS: the route\'s sender' }],
  'services/portalAuthService.js': [A('sendSms', 'portal login code'), A('sendEmail', 'portal login code')],
  'services/portalCallbackService.js': [A('sendSms', 'callback cancel notice'), A('sendEmail', 'callback cancel notice')],
  'services/taskService.js': [A('sendEmail', 'task assigned'), A('sendSms', 'task assigned'), A('sendEmail', 'task completed (carries the assignee\'s note; still a system notice)')],
};
// The send services themselves and the adapters define, not call.
const NOT_CALLERS = new Set(['services/phoneService.js', 'services/emailService.js']);

function jsFiles(dir) {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) return jsFiles(rel);
    return e.name.endsWith('.js') ? [rel.split(path.sep).join('/')] : [];
  });
}
const SCANNED = ['routes', 'services', 'lib'].flatMap(jsFiles)
  .filter((f) => !NOT_CALLERS.has(f) && !f.startsWith('services/adapters/')).sort();

describe('the caller inventory', () => {
  const found = {};
  for (const f of SCANNED) {
    const calls = findCalls(fs.readFileSync(path.join(ROOT, f), 'utf8'));
    if (calls.length) found[f] = calls;
  }

  test('every call of sendSms / sendMms / sendEmail / sendEmailDirect in routes/, services/, lib/ has a row — a new sender must state who sent', () => {
    const missing = [];
    for (const [f, calls] of Object.entries(found)) {
      const rows = INVENTORY[f] || [];
      calls.slice(rows.length).forEach((c) => missing.push(`${f}:${c.line} ${c.fn}(…) — add a row to INVENTORY (and pass sentBy / sent_by)`));
    }
    expect(missing).toEqual([]);
  });

  test('every row still names a call (a removed call removes its row)', () => {
    const stale = [];
    for (const [f, rows] of Object.entries(INVENTORY)) {
      const calls = found[f] || [];
      rows.slice(calls.length).forEach((r) => stale.push(`${f}: ${r.fn} (${r.why})`));
    }
    expect(stale).toEqual([]);
  });

  test('each call passes its row\'s value — in the LAST argument, with the service\'s argument count, no spread after it', () => {
    const wrong = [];
    for (const [f, rows] of Object.entries(INVENTORY)) {
      (found[f] || []).forEach((c, i) => {
        const problem = rows[i] && rowProblem(c, rows[i]);
        if (problem) wrong.push(`${f}:${c.line} ${problem}`);
      });
    }
    expect(wrong).toEqual([]);
  });

  // What goes out while the firm is closed is decided HERE, call by call
  // (services/sendGate.js): 'reply' passes a closed day, so a new one is a
  // ruling, not a convenience. A call that names no purpose is held.
  test('the calls that name what the message is, exactly', () => {
    const named = {};
    for (const [f, calls] of Object.entries(found)) {
      calls.forEach((c, i) => {
        const m = /\bpurpose:\s*([^\n]*?)\s*(?:,\s*sent|,?\s*\/\/|,\s*\n|,\s*$|\}|$)/.exec(c.raw);
        if (m) (named[f] = named[f] || []).push(`${(INVENTORY[f][i] || {}).why}: ${m[1].replace(/['"]/g, '')}`);
      });
    }
    expect(named).toEqual({
      'lib/alerting.js': ['system alert: alert', 'system alert text: alert'],
      'lib/internal_functions/communication.js': ['send_sms: purposeOf(params)', 'send_email: purposeOf(params)', 'send_mms: purposeOf(params)'],
      'lib/internal_functions/court.js': ['court digest: staff'],
      'lib/internal_functions/leadSummary.js': ['lead summary: staff'],
      'lib/internal_functions/mailDigest.js': ['mail digest: staff'],
      'routes/api.alertIt.js': ['IT alert: severity === critical ? alert : later', 'IT alert text: alert'],
      'routes/api.emailCredentials.js': ['sender test: canned text (ruled 0): person'],
      'routes/auth.password.js': ['password reset: reply'],
      'routes/auth.profile.js': ['staff address changed: the old address, IT (one loop): reply'],
      'routes/auth.recovery.js': ['recovery address: the code to the address being confirmed: reply', 'recovery address change asked for: the staff address, the reset address, IT (one loop): reply', 'recovery address changed: the staff address, the old reset address, IT (one loop): reply'],
      'routes/booking.js': ['booking confirmation: reply', 'booking confirmation: reply'],
      'routes/manage.js': ['manage-page text: reply'],
      'services/apptService.js': ['appt confirmation: reply', 'appt confirmation: reply'],
      'services/courtDocDigestService.js': ['court documents review email, from automations@: staff'],
      'services/esignSendService.js': ['e-sign recall notice: Number(createdBy) > 0 ? reply : automated'],
      'services/mailbox/mailboxScheduledSendService.js': ['scheduled-send failure notice: reply'],
      'services/mcpOauthNotice.js': ['new AI-app connection: the user: reply'],
      'services/portalAuthService.js': ['portal login code: reply', 'portal login code: reply'],
      'services/sendGate.js': ["a held email, released: its first caller's sender: reply", 'a held MMS, released: reply', 'a held text, released: reply'],
    });
  });

  test('the row check itself: the sender in the wrong slot, a short call, a spread after it, a NULL row that states one', () => {
    const call = (line) => findCalls(line)[0];
    const autoSms = A('sendSms', 't'); const autoMail = A('sendEmail', 't'); const staffMail = S('sendEmail', 't');
    expect(rowProblem(call("phoneService.sendSms(db, f, t, 'm', { sentBy: 0 });"), autoSms)).toBeNull();
    expect(rowProblem(call("phoneService.sendSms(db, f, t, { sentBy: 0 }, 'm');"), autoSms)).toMatch(/last argument/);
    expect(rowProblem(call("phoneService.sendSms(db, f, t, { sentBy: 0 });"), autoSms)).toMatch(/has 4 arguments/);
    expect(rowProblem(call("phoneService.sendSms(db, f, t, { sentBy: 0 });"), { ...autoSms, n: 4 })).toBeNull();
    expect(rowProblem(call("phoneService.sendMms(db, f, t, x, u, { sentBy: 0 });"), autoSms)).toMatch(/is sendMms/);
    expect(rowProblem(call("emailService.sendEmail(db, { ...m, sent_by: 0 });"), autoMail)).toBeNull();
    expect(rowProblem(call("emailService.sendEmail(db, { sent_by: 0, ...m });"), autoMail)).toMatch(/spread follows/);
    expect(rowProblem(call("emailService.sendEmail(db, { sent_by: sentByOf(req) }, extra);"), staffMail)).toMatch(/has 3 arguments/);
    expect(rowProblem(call("emailService.sendEmail(db, { subject: 'sent_by: 0' });"), autoMail)).toMatch(/does not pass 0/);
    expect(rowProblem(call("phoneService.sendSms(db, f, t, m, { sentBy: 0 });"), { v: null, fn: 'sendSms' })).toMatch(/states a sender/);
    expect(rowProblem(call("phoneService.sendSms(db, f, t, m);"), { v: null, fn: 'sendSms' })).toBeNull();
  });

  test('the scan sees the calls a grep sees (the scanner is not blind): 89 calls, every value class used', () => {
    const n = Object.values(found).reduce((a, c) => a + c.length, 0);
    expect(n).toBe(89);   // (+1 court-docs S3a: the review email) (-1 T8d-3: the feature-request route's two operator notices share one wrapper call, notifyOperator) (+2 2026-12-24: the recovery address's code and its asked-for notice) = grep -rnE '\b(sendSms|sendMms|sendEmail|sendEmailDirect)\s*\(' minus definitions / comments, 2026-12-10 (F3 digest: +1)
    const classes = new Set(Object.values(INVENTORY).flat().map((r) => String(r.v)));
    expect([...classes].sort()).toEqual(['0', 'PASS', 'STAFF', 'WRAPPER', 'null']);
  });

  test('the scanner ignores comments and definitions, and reads past strings holding parentheses', () => {
    const src = [
      '// emailService.sendEmail(db, { from })',
      '/* phoneService.sendSms(db, a, b, c) */',
      'function sendEmail(db, opts) { return 1; }',
      'const o = { async sendSms(db, { to }) { return to; } };',
      "phoneService.sendSms(db, from, to, 'sad :( face', { sentBy: 0 });",
      'emailService.sendEmail(db, { subject: `x ${a ? `(y` : \'\'}`, sent_by: sentByOf(req) });',
    ].join('\n');
    const calls = findCalls(src);
    expect(calls.map((c) => [c.fn, c.line])).toEqual([['sendSms', 5], ['sendEmail', 6]]);
    expect(calls[0].args).toMatch(AUTO_SMS);
    expect(calls[1].args).toMatch(STAFF_MAIL);
  });

  test('the scanner models regex literals: a quote or // inside one does not desync the rest of the file', () => {
    const src = [
      "const esc = (x) => x.replace(/\"/g, '&quot;').replace(/'/g, '&#39;');",
      "const half = a / 2; const re = /[/'\"]/; // emailService.sendEmail(db, { sent_by: 0 })",
      "if (ok) return /\\/.test(x);",
      "const url = 'https://x.test'; phoneService.sendSms(db, f, t, 'm', { sentBy: 0 });",
      "/* phoneService.sendMms(db, f, t, 'x', u) */",
      "const q = /'/; phoneService.sendMms(db, f, t, 'x', u, { sentBy: 0 });",
      "const tick = /`/;",
      "emailService.sendEmail(db, { subject: 's', sent_by: 0 });",
    ].join('\n');
    const calls = findCalls(src);
    expect(calls.map((c) => [c.fn, c.line])).toEqual([['sendSms', 4], ['sendMms', 6], ['sendEmail', 8]]);
    expect(splitArgs(calls[0].args)).toHaveLength(5);
    expect(scan(src).noc.split('\n')[4].trim()).toBe('');
  });

  test('splitArgs splits at top-level commas only; the sender in the wrong slot or before a spread is caught', () => {
    expect(splitArgs("db, f(a, b), [1, 2], { x: { y: 1 }, z: (p, q) }, ")).toEqual(['db', 'f(a, b)', '[1, 2]', '{ x: { y: 1 }, z: (p, q) }']);
    const one = (line) => findCalls(line)[0];
    // phoneService.sendSms with the options object in the 4th slot: the service reads argument 5.
    const misplaced = splitArgs(one("phoneService.sendSms(db, from, to, { sentBy: 0 }, message);").args);
    expect(misplaced).toHaveLength(5);
    expect(misplaced[4]).not.toMatch(AUTO_SMS);
    const short = splitArgs(one("phoneService.sendSms(db, from, to, { sentBy: 0 });").args);
    expect(short).toHaveLength(4);   // ≠ ARITY.sendSms → fails the row check
    expect(ARITY.sendSms).toBe(5);
    // a spread AFTER the sender overrides it; one before it does not
    expect(spreadAfterSender('{ sent_by: 0, ...opts }')).toBe(true);
    expect(spreadAfterSender('{ sentBy: 0, a: 1, ...{ b } }')).toBe(true);
    expect(spreadAfterSender('{ ...opts, sent_by: 0 }')).toBe(false);
    expect(spreadAfterSender('{ ...opts, nested: { sent_by: 0, ...x } }')).toBe(false);
    expect(splitArgs(one("emailService.sendEmail(db, { from, sent_by: sentByOf(req), ...mail });").args).some(spreadAfterSender)).toBe(true);
  });

  test('no scanned file hides a call from the scanner: a naive per-line count of the four names equals findCalls\' count, file by file', () => {
    const differ = [];
    for (const f of SCANNED) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
      const raw = rawCallCount(src); const seen = findCalls(src).length;
      if (raw !== seen) differ.push(`${f}: ${raw} in the raw source, ${seen} found by the scanner`);
    }
    expect(differ).toEqual([]);
  });

  test('regex or division: after an if (…) condition a regex, after a plain ( … ) or i++ a division — and the net sees a hidden call', () => {
    const cases = [
      'if (ok) /`/.test(s);\nemailService.sendEmail(db, { sent_by: 0 });',
      'let a = i++ / 2; emailService.sendEmail(db, { sent_by: 0 });',
      'let b = i-- / 2; emailService.sendEmail(db, { sent_by: 0 });',
      'const r = (a) / 2; emailService.sendEmail(db, { sent_by: 0 });',
      'while (x) /\'/.test(y); emailService.sendEmail(db, { sent_by: 0 });',
    ];
    for (const src of cases) expect([src, findCalls(src).length, rawCallCount(src)]).toEqual([src, 1, 1]);
    // the net is independent: a call in a comment, a definition, after a trailing comment is not counted
    expect(rawCallCount([
      '// emailService.sendEmail(db, x)', ' * phoneService.sendSms(db)', 'function sendSms(db, a) {', '  async sendEmail(db, o) {',
      'x(); // then sendEmail(db, y)', '/* phoneService.sendMms(', '   still a comment sendSms( */', 'phoneService.sendSms(db, a, b, c, {});',
    ].join('\n'))).toBe(1);
  });

  test('no scanned file desyncs the scanner: every comment-led line is masked at the comment', () => {
    const desync = [];
    for (const f of SCANNED) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
      const { code } = scan(src);
      const L = src.split('\n'); const C = code.split('\n');
      for (let i = 0; i < L.length; i++) {
        const at = L[i].search(/\S/);
        if (at >= 0 && /^(?:\/\/|\/\*)/.test(L[i].slice(at)) && C[i].slice(at, at + 2).trim() !== '') { desync.push(`${f}:${i + 1}`); break; }
      }
    }
    expect(SCANNED.length).toBeGreaterThan(300);
    expect(desync).toEqual([]);
  });
});

describe('lib/logWriteAlert — a log row refused for a missing column (F1b review; real engine: followupsF1bSentBy.mysql)', () => {
  const { reportLogWriteFailure } = require('../lib/logWriteAlert');
  const flush = () => new Promise((r) => setTimeout(r, 10));
  test('only ER_BAD_FIELD_ERROR alerts — error severity, deduplicated per table per UTC day', async () => {
    const q = jest.fn(async () => [{ affectedRows: 1, insertId: 1 }, []]);
    reportLogWriteFailure({ query: q }, 'email_log', Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' }), 'x');
    reportLogWriteFailure({ query: q }, 'email_log', null, 'x');
    await flush();
    expect(q).not.toHaveBeenCalled();
    reportLogWriteFailure({ query: q }, 'email_log', Object.assign(new Error("Unknown column 'sent_by'"), { code: 'ER_BAD_FIELD_ERROR' }), 'smtp adapter logEmail');
    await flush();
    const [sql, p] = q.mock.calls[0];
    expect(sql).toMatch(/^INSERT IGNORE INTO system_alerts/);
    expect([p[2], p[3]]).toEqual(['log_write_missing_column:email_log', 'error']);
    expect(p[9]).toBe(`log_write_missing_column:email_log:error:${new Date().toISOString().slice(0, 10)}`);
  });
  test('never throws into the send path: a db that throws synchronously, or rejects', async () => {
    const err = Object.assign(new Error('x'), { code: 'ER_BAD_FIELD_ERROR' });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => reportLogWriteFailure({ query: () => { throw new Error('sync'); } }, 'rc_messages_log', err, 'p')).not.toThrow();
    expect(() => reportLogWriteFailure({ query: async () => { throw new Error('async'); } }, 'rc_messages_log', err, 'p')).not.toThrow();
    expect(() => reportLogWriteFailure(undefined, 'rc_messages_log', err, 'p')).not.toThrow();
    await flush();
    jest.restoreAllMocks();
  });
});

describe('the blind spots of the call scan', () => {
  test('no bracket access, alias / passed reference, renamed destructure or .call / .apply / .bind of a send function in routes/, services/, lib/', () => {
    const hits = [];
    for (const f of SCANNED) {
      for (const h of blindSpotForms(fs.readFileSync(path.join(ROOT, f), 'utf8'))) hits.push(`${f}:${h.line} ${h.form}: ${h.text}`);
    }
    expect(hits).toEqual([]);
  });

  test('the blind-spot sweep sees each form (and not plain calls, definitions, keys or shorthand exports)', () => {
    const forms = (src) => blindSpotForms(src).map((h) => h.form);
    expect(forms("svc['sendSms'](db, a, b, c, { sentBy: 0 });")).toEqual(['bracket access']);
    expect(forms('const s = phoneService.sendSms;')).toEqual(['alias / reference']);
    expect(forms('queue.push(emailService.sendEmail);')).toEqual(['alias / reference']);
    expect(forms("const { sendEmailDirect: direct } = require('../services/emailService');")).toEqual(['renamed destructure']);
    expect(forms('phoneService.sendMms.call(null, db, a, b, c, d, {});')).toEqual(['.call / .apply / .bind']);
    expect(forms('emailService.sendEmail.apply(null, args);')).toEqual(['.call / .apply / .bind']);
    expect(forms("phoneService[att ? 'sendMms' : 'sendSms'](db, a, b, c, {});")).toEqual(['computed bracket key']);
    expect(forms('emailService[fn](db, opts);')).toEqual(['computed bracket key']);
    expect(forms("const ph = require('../services/phoneService');\nph[kind](db, a);")).toEqual(['computed bracket key']);
    expect(forms('module.exports = { notify: emailService.sendEmail, other };')).toEqual(['alias / reference']);
    expect(forms("emailService['normalizeBodies'](x); phone[i] = 1;")).toEqual([]);
    expect(forms([
      "phoneService.sendSms(db, a, b, c, { sentBy: 0 });",
      'async function sendSms(db, line, body, { sentBy } = {}) { return 1; }',
      "// const s = phoneService.sendSms;",
      "log('sendEmail failed');",
      'module.exports = { sendSms, other };',
    ].join('\n'))).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Driven: the staff phone routes on the comms-hub world.
// ─────────────────────────────────────────────────────────────────────────────
describe('driven — staff phone routes (Comms hub, /internal/sms, /internal/mms)', () => {
  const phoneService = require('../services/phoneService');
  const { _resetRateLimits } = require('../lib/auth.superuser');
  const hubRouter = require('../routes/api.phoneComms');
  const { makeWorld } = require('./helpers/phoneSPHWorld');
  const RENA = 22; const SU = 6;
  let W; let server; let base; let sent;

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = W.db; next(); });
  app.use(hubRouter);
  app.use(require('../routes/internal/sms'));
  app.use(require('../routes/internal/mms'));

  beforeAll(async () => {
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise((r) => server.close(r)); });
  beforeEach(() => {
    W = makeWorld();
    _resetRateLimits();
    hubRouter._resetSendRateLimit();
    sent = [];
    jest.spyOn(phoneService, 'sendSms').mockImplementation(async (_db, from, to, message, opts) => { sent.push(['sms', from, opts]); return { id: 'p1' }; });
    jest.spyOn(phoneService, 'sendMms').mockImplementation(async (_db, from, to, text, url, opts) => { sent.push(['mms', from, opts]); return { id: 'p2' }; });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  const tok = (user, extra = {}) => jwt.sign({ sub: String(user), username: 'u' + user, user_auth: 'authorized', roles: [], aud: 'staff', ...extra }, process.env.JWT_SECRET);
  const liveViewAs = (target, actor) => tok(target, { view_as: true, view_as_mode: 'live', act: { sub: String(actor), username: 'u' + actor } });
  async function post(url, body, { t, apiKey } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (t) headers.Authorization = `Bearer ${t}`;
    if (apiKey) headers['x-api-key'] = apiKey;
    const r = await fetch(base + url, { method: 'POST', headers, body: JSON.stringify(body) });
    return r.status;
  }
  const SMS = { from: '2489655355', to: '3135550001', message: 'hi' };
  const MMS = { from: '2489655355', to: '3135550001', text: 'x', attachment_url: 'https://x.test/a.png' };

  test('the Comms hub composer: the signed-in sender', async () => {
    W.grant(RENA, 3, { can_read: true, can_send: true });
    expect(await post('/api/phone-lines/3/sms', { to: '3135550001', message: 'typed' }, { t: tok(RENA) })).toBe(200);
    expect(sent).toEqual([['sms', '2489655355', { sentBy: RENA }]]);
  });

  test('/internal/sms and /internal/mms: a staff JWT → its id; an API key → 0', async () => {
    W.grant(RENA, 3, { can_read: true, can_send: true });
    expect(await post('/internal/sms/send', SMS, { t: tok(RENA) })).toBe(200);
    expect(await post('/internal/mms/send', MMS, { t: tok(RENA) })).toBe(200);
    expect(await post('/internal/sms/send', SMS, { apiKey: process.env.INTERNAL_API_KEY })).toBe(200);
    expect(await post('/internal/mms/send', MMS, { apiKey: process.env.INTERNAL_API_KEY })).toBe(200);
    expect(sent).toEqual([
      ['sms', '2489655355', { sentBy: RENA }], ['mms', '2489655355', { sentBy: RENA }],
      ['sms', '2489655355', { sentBy: 0 }], ['mms', '2489655355', { sentBy: 0 }],
    ]);
  });

  test('live View-as: the actor, not the target', async () => {
    W.grant(RENA, 3, { can_read: true, can_send: true });
    expect(await post('/internal/sms/send', SMS, { t: liveViewAs(RENA, SU) })).toBe(200);
    expect(sent).toEqual([['sms', '2489655355', { sentBy: SU }]]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('driven — /internal/email/send', () => {
  const emailService = require('../services/emailService');
  const { answerOptout } = require('./helpers/optoutFake');
  const db = {
    async query(sql, p) {
      const oo = answerOptout(sql, p, { emails: [], contacts: [], states: [] });
      if (oo) return oo;
      if (/^\s*INSERT INTO jwt_api_audit_log/.test(sql)) return [{ insertId: 1 }];
      throw new Error(`f1b fake db: unscripted statement: ${sql}`);
    },
  };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(require('../routes/internal/email'));
  let server; let base; let sent;
  beforeAll(async () => {
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise((r) => server.close(r)); });
  beforeEach(() => {
    sent = [];
    jest.spyOn(emailService, 'sendEmail').mockImplementation(async (_db, o) => { sent.push(o.sent_by); return { messageId: '<m>' }; });
  });
  afterEach(() => jest.restoreAllMocks());

  async function post(headers) {
    const r = await fetch(`${base}/internal/email/send`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ from: 'firm@firm.test', to: 'pat@example.com', subject: 'S', text: 'T' }) });
    return r.status;
  }
  test('a staff JWT → its id; an API key → 0 (0, not absent: the property is there)', async () => {
    const t = jwt.sign({ sub: '22', username: 'rena', user_auth: 'authorized', roles: [], aud: 'staff' }, process.env.JWT_SECRET);
    expect(await post({ Authorization: `Bearer ${t}` })).toBe(200);
    expect(await post({ 'x-api-key': process.env.INTERNAL_API_KEY })).toBe(200);
    expect(sent).toEqual([22, 0]);
    expect(emailService.sendEmail.mock.calls[1][1]).toHaveProperty('sent_by', 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('driven — the legacy /ringcentral shims state nothing (NULL, ruled)', () => {
  const phoneService = require('../services/phoneService');
  const emailService = require('../services/emailService');
  const db = { async query(sql) { if (/legacy_route_log|jwt_api_audit_log/.test(sql)) return [{ insertId: 1 }]; return [[]]; } };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(require('../routes/ringcentral'));
  let server; let base;
  beforeAll(async () => {
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise((r) => server.close(r)); });
  beforeEach(() => {
    jest.spyOn(phoneService, 'sendSms').mockResolvedValue({ id: 'p' });
    jest.spyOn(phoneService, 'sendMms').mockResolvedValue({ id: 'p' });
    jest.spyOn(emailService, 'sendEmail').mockResolvedValue({ messageId: '<m>' });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  test('send-sms and send-mms pass no sender (NULL)', async () => {
    const h = { 'Content-Type': 'application/json', 'x-api-key': process.env.RINGCENTRAL_API_KEY };
    expect((await fetch(`${base}/ringcentral/send-sms`, { method: 'POST', headers: h, body: JSON.stringify({ from: '2485550001', to: '3135550001', message: 'm' }) })).status).toBe(200);
    expect((await fetch(`${base}/ringcentral/send-mms`, { method: 'POST', headers: h, body: JSON.stringify({ from: '2485550001', to: '3135550001', text: 't', attachment_url: 'https://x.test/a.png' }) })).status).toBe(200);
    expect(phoneService.sendSms.mock.calls[0]).toHaveLength(4);
    expect(phoneService.sendMms.mock.calls[0]).toHaveLength(5);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('driven — the workflow send functions are automations (0)', () => {
  const phoneService = require('../services/phoneService');
  const emailService = require('../services/emailService');
  const fns = require('../lib/internal_functions/communication');   // not the registry index: it loads the report pools
  const { answerOptout } = require('./helpers/optoutFake');
  const db = { async query(sql, p) { const oo = answerOptout(sql, p, { emails: [], contacts: [], states: [] }); if (oo) return oo; throw new Error(`unscripted: ${sql}`); } };
  beforeEach(() => {
    jest.spyOn(phoneService, 'sendSms').mockResolvedValue({ id: 'p' });
    jest.spyOn(phoneService, 'sendMms').mockResolvedValue({ id: 'p' });
    jest.spyOn(emailService, 'sendEmail').mockResolvedValue({ messageId: '<m>' });
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  test('send_sms, send_mms, send_email', async () => {
    await fns.send_sms({ from: '2485550001', to: '3135550001', message: 'm' }, db);
    await fns.send_mms({ from: '2485550001', to: '3135550001', text: 't', attachment_url: 'https://x.test/a.png' }, db);
    await fns.send_email({ from: 'firm@firm.test', to: 'pat@example.com', subject: 's', text: 't' }, db);
    expect(phoneService.sendSms.mock.calls[0][4]).toEqual({ sentBy: 0 });
    expect(phoneService.sendMms.mock.calls[0][5]).toEqual({ sentBy: 0 });
    expect(emailService.sendEmail.mock.calls[0][1]).toHaveProperty('sent_by', 0);
  });
});
