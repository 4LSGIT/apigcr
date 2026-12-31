/**
 * AI user A1 — the inventory of the statements in lib/ routes/ services/
 * startup/ and the repo root's .js files that READ or WRITE the `users`
 * table, found by sweep, each one classified below.
 *
 * WHY: a `users` row may be an AI user (user_type = 2, lib/userKind.js). A
 * statement that lists or checks staff must say what it does about one; a
 * statement that only names who did something must be left alone. The list
 * is found by reading the code, not kept from memory: a statement that is
 * not in INVENTORY (or, for a write, WRITERS) fails this suite until its
 * author classifies it.
 *
 * WHAT THE SWEEP SEES. The whole text of each file with its comments blanked
 * by a small scanner that knows strings, templates and regex literals (so a
 * slash-star inside 'https://x/...' is not a comment), matched without
 * regard to case: FROM / JOIN users across a line break, a backticked or
 * schema-qualified name (`db`.`users`, ${q(db)}.`users`), a comma join
 * (`FROM cases c, users u`), UPDATE / INSERT INTO / REPLACE INTO / DELETE
 * FROM / TRUNCATE users.
 * WHAT IT CANNOT SEE: a table name that is not spelled next to its verb — a
 * name passed in a variable or built by concatenation ('FROM ' + table,
 * `FROM ${t}`), a statement kept in the database (a report, a workflow step),
 * a view or trigger that reads users. Those are not covered by this file.
 *
 * THE CLASSES (reads)
 *   who     a name for "who did this" (a join on an id column, a name read by
 *           id for a record): untouched, an AI user's name shows like anyone's
 *   byId    one row (or named rows) read by id, with no listing and no choice
 *           of staff: untouched. Where the row's address is then used, an AI
 *           user has none (routes/admin.users.js refuses each)
 *   staff   a person, or an AI user shown as staff: the proof (second entry)
 *   person  a person only, never an AI user: the proof
 *   ai      an AI user only, never a person: the proof (AI user B1)
 *   flags   the row is kept and handed on with `ai` / `as_staff` (flagsOf)
 *   never   neither: the second entry says why no rule is needed
 *
 * THE PROOF stands INSIDE the statement (from the previous `;` or block brace
 * to the next), never in a neighbour's lines. A SQL proof (a lib/userKind.js
 * fragment, or a constant built from one) is in the statement's own text. A
 * JavaScript proof (the row is handed to isAi, rowIsSuperuser, …) needs two
 * things: the statement selects user_type, and the judge is named within the
 * JUDGE_LINES lines that follow the statement's end. That second half can
 * still be satisfied by a later statement's judge inside those lines; the
 * behavioural suites (tests/userKind.mysql.test.js, tests/aiUserA1.*.test.js)
 * are what hold each site's answer.
 *
 * Entries are in the order the statements stand in the file. A statement
 * added, removed or moved past another changes the count or the order and
 * fails here: classify it, do not re-count to make it pass.
 *
 * WRITERS is the same for writes, and is what two sites rest on that carry
 * no check of their own (the superuser pick in lib/alerting.js and the
 * password-reset request): an AI user has no su role and no address only
 * because every writer of `users` either refuses them or cannot set them.
 * A new writer fails here until it says which it is.
 *
 * THE LITERAL SWEEP (second describe) looks for user_type compared with the
 * number 2 by = == === != !== <> < <= > >=, IN (...2...), BETWEEN, and any
 * line that puts .includes( beside user_type. It reads one line at a time
 * and does not follow a value through a variable (`const AI = 2; t === AI`),
 * arithmetic, or a comparison split across lines.
 *
 * Only `//` comments below this header: tests/tenantCaches.sweep.test.js-style
 * comment strippers read a slash-star wherever it stands.
 *
 * Run:  npx jest --runTestsByPath tests/userKind.inventory.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIRS = ['lib', 'routes', 'services', 'startup'];
const CLASSES = ['who', 'byId', 'staff', 'person', 'ai', 'flags', 'never'];
// how far below a statement's end its JavaScript judge may stand
const JUDGE_LINES = 14;

const CLASS_COUNTS = { who: 77, byId: 49, staff: 17, person: 28, ai: 4, flags: 9, never: 13 };
// how many proofs are SQL in the statement's text, and how many are a JavaScript judge after it
const SQL_COUNT = 32;
const JS_COUNT = 26;

const INVENTORY = {
  'lib/alerting.js': [
    ['never', "the first active superuser, for an alert's link: left as written (another owner's capture test pins the statement); an AI user is refused the su role, so it is never the one picked"],
  ],
  'lib/caseyCardNames.js': [
    ['byId'],
  ],
  'lib/internal_functions/appointments.js': [
    ['who'],
  ],
  'lib/internal_functions/decisions.js': [
    ['byId'],
  ],
  'lib/internal_functions/followupDigest.js': [
    ['staff', "STAFF_WHERE"],
  ],
  'lib/internal_functions/portalCallback.js': [
    ['byId'],
  ],
  'lib/internal_functions/tasks.js': [
    ['byId'],
    ['never', "the task summary goes to rows with an email and reminder days; an AI user is refused both"],
  ],
  'lib/internal_functions/users.js': [
    ['staff', "RETURNED_COLUMNS"],
  ],
  'lib/job_executor.js': [
    ['byId'],
    ['byId'],
  ],
  'lib/settingRefs.js': [
    ['byId'],
  ],
  'lib/staffRef.js': [
    ['staff', "isHiddenAi("],
    ['staff', "shownSql("],
  ],
  'lib/userRefs.js': [
    ['byId'],
  ],
  'lib/userSecrets.js': [
    ['person', "notAiSql("],
    ['person', "notAiSql("],
    ['byId'],
    ['person', "user_type"],
  ],
  'lib/usersLock.js': [
    ['never', "THE LOCK (lockUsers): every row, FOR UPDATE, for every create, every enable, an admin's edit that names a name, a username or an authorized user_auth, and a person's own new name or username. The cap, an active AI user's name being nobody else's, the last id and a free username are judged over all of them (userKind.nameHolder, isAi), whatever their kind"],
    ['never', "is this username taken, asked on the connection that holds the lock (and once before it, for the order of the refusals): every row counts, whatever its kind"],
  ],
  'routes/admin.systemAlerts.js': [
    ['byId'],
  ],
  'routes/admin.users.js': [
    ['flags', "flagsOf("],
    ['person', "isAi("],
    ['person', "isAi("],
    ['person', "user_type"],
  ],
  'routes/api.appSettings.js': [
    ['who'],
  ],
  'routes/api.appts.js': [
    ['who'],
    ['who'],
  ],
  'routes/api.bookingViews.js': [
    ['never', "appointment providers (does_appts = 1): an AI user is refused does_appts"],
    ['never', "appointment providers (does_appts = 1): an AI user is refused does_appts"],
  ],
  'routes/api.calendarFeed.js': [
    ['never', "names for the calendar feed page, with does_appts: an AI user is refused does_appts"],
  ],
  'routes/api.codeBox.js': [
    ['byId'],
  ],
  'routes/api.featureRequests.js': [
    ['who'],
    ['who'],
    ['byId'],
    ['who'],
    ['byId'],
  ],
  'routes/api.firmData.js': [
    ['byId'],
    ['flags', "ai_as_staff"],
  ],
  'routes/api.impersonation.js': [
    ['person', "user_type"],
    ['flags', "flagsOf("],
  ],
  'routes/api.issueReports.js': [
    ['byId'],
    ['byId'],
  ],
  'routes/api.keyRenewalRequests.js': [
    ['who'],
    ['who'],
    ['who'],
  ],
  'routes/api.keySelfRevoke.js': [
    ['who'],
  ],
  'routes/api.mcpOauthConnections.js': [
    ['person', "rowIsSuperuser"],
  ],
  'routes/api.mcpOauthConsent.js': [
    ['person', "rowIsSuperuser"],
  ],
  'routes/api.mySignatures.js': [
    ['byId'],
  ],
  'routes/api.readonlyKeys.js': [
    ['who'],
  ],
  'routes/api.users.js': [
    ['byId'],
    ['flags', "flagsOf("],
    ['byId'],
  ],
  'routes/auth.password.js': [
    ['never', "the reset request: left as written (another owner's capture test pins its statements); an AI user has no email or recovery address for a link to go to, and reset completion and the password write both refuse it"],
    ['byId'],
  ],
  'routes/auth.profile.js': [
    ['never', "is this username taken: every row counts, whatever its kind"],
    ['byId'],
  ],
  'routes/auth.recovery.js': [
    ['byId'],
  ],
  'routes/availabilityAdmin.js': [
    ['never', "appointment providers (does_appts = 1): an AI user is refused does_appts"],
  ],
  'routes/booking.js': [
    ['byId'],
  ],
  'routes/manage.js': [
    ['who'],
    ['who'],
  ],
  'services/apptService.js': [
    ['byId'],
    ['who'],
    ['byId'],
    ['byId'],
  ],
  'services/assetService.js': [
    ['who'],
  ],
  'services/availabilityService.js': [
    ['byId'],
  ],
  'services/campaignService.js': [
    ['who'],
    ['who'],
    ['byId'],
  ],
  'services/caseService.js': [
    ['who'],
    ['who'],
    ['who'],
    ['who'],
    ['who'],
  ],
  'services/casey/chats.js': [
    ['who'],
    ['who'],
  ],
  'services/casey/tools/whoami.js': [
    ['byId'],
  ],
  'services/closedDaysService.js': [
    ['byId'],
  ],
  'services/commTagService.js': [['who'], ['who'], ['who'], ['who']],   // who put a tag on a conversation or took it off
  'services/commsArchiveAdmin.js': [
    ['person', "isAi("],
  ],
  'services/commsArchiveView.js': [
    ['who'],
    ['who'],
  ],
  'services/commsNoTranscribe.js': [
    ['who'],
  ],
  'services/commsSummarizeSweep.js': [
    ['staff', "STAFF_WHERE"],
    ['byId'],
  ],
  'services/contactAddressService.js': [
    ['who'],
    ['who'],
  ],
  'services/contactEmailService.js': [
    ['who'],
    ['who'],
  ],
  'services/contactPhoneService.js': [
    ['who'],
    ['who'],
  ],
  'services/contactRelationService.js': [
    ['who'],
  ],
  'services/contactService.js': [
    ['who'],
    ['who'],
    ['who'],
    ['who'],
  ],
  'services/courtDocDigestService.js': [
    ['byId'],
  ],
  'services/ctaService.js': [
    ['byId'],
    ['person', "rowIsSuperuser"],
  ],
  'services/docsReviewerService.js': [
    ['byId'],
  ],
  'services/emailAttachmentCommsService.js': [
    ['byId'],
    ['never', "is this contact one of the firm's own by name: any users row of that name counts"],
  ],
  'services/entitlementService.js': [
    ['byId'],
    ['staff', "isHiddenAi("],
  ],
  'services/eventService.js': [
    ['never', "appointment providers (does_appts = 1): an AI user is refused does_appts"],
    ['byId'],
  ],
  'services/followupActionService.js': [
    ['staff', "shownSql("],
    ['who'],
  ],
  'services/followupDigestService.js': [
    ['staff', "STAFF_WHERE"],
  ],
  'services/followupFlagService.js': [
    ['staff', "shownSql("],
    ['byId'],
  ],
  'services/followupListService.js': [
    ['who'],
    ['who'],
  ],
  'services/followupTriageService.js': [
    ['staff', "shownSql("],
  ],
  'services/formService.js': [
    ['who'],
    ['who'],
    ['who'],
    ['who'],
    ['who'],
  ],
  'services/formTemplateService.js': [
    ['who'],
    ['who'],
  ],
  'services/hookService.js': [
    ['who'],
    ['who'],
  ],
  'services/intakeService.js': [
    ['staff', "shownSql("],
  ],
  'services/issueReportService.js': [
    ['who'],
  ],
  'services/logService.js': [
    ['who'],
    ['who'],
  ],
  'services/mailbox/mailReadService.js': [
    ['who'],
    ['who'],   // the last person to open a message, for its "Read by" line
  ],
  'services/mailbox/mailboxScheduledSendService.js': [
    ['byId'],
  ],
  'services/mailboxService.js': [
    ['staff', "shownSql("],
    ['person', "rowIsSuperuser"],
    ['person', "isAi("],
    ['who'],
    ['who'],
    ['staff', "isHiddenAi("],
  ],
  'services/mcp/actTools.js': [
    ['byId'],
    ['person', "personSql("],
  ],
  'services/mcpDrafts.js': [
    ['person', "user_type"],                     // filerIsPerson: the filing grant's own user, judged by isPerson — an AI user's connection files no draft
    ['person', "rowIsSuperuser"],                // superuserSender: the same row, a person who is a superuser now — judged by isPerson and rowIsSuperuser on the next line
  ],
  'services/mcpOauthTokens.js': [
    // AI user B1: a connection may act as an AI user, approved by a superuser (approved_by)
    ['person', "rowIsSuperuser"],                 // actorProblem: the approver, read now
    ['ai', "aiSql("],                             // replacePassword: the AI users' connections, to end those this person approved
    ['flags', "user_type"],                       // listGrants: a connection of an AI user is listed with actsAs
    ['flags', "flagsOf("],                        // listGrants: the AI users and approvers of those rows
    ['never', "grantProblem: the grant's own user, a person or an AI user; actorProblem, called with the row on the line after, judges which with the grant's approver"],
    ['person', "mayHoldDev("],
    ['flags', "user_type"],                       // resolveAccess: answers user.ai and judges the pair with approved_by
    ['person', "mayHoldDev("],
    ['person', "mayHoldDev("],
    ['person', "user_type"],
    ['byId'],
    ['person', "rowIsSuperuser"],                 // approveForAi: the approver, locked
    ['ai', "isAi("],                              // approveForAi: the AI user, locked
    ['ai', "aiSql("],                             // aiUsersToActAs: the consent pane's picker
    ['byId'],
  ],
  'services/mcpSnippets.js': [
    ['who'],
    ['person', "ACTIVE_STAFF"],
    ['person', "ACTIVE_STAFF"],
    ['person', "ACTIVE_STAFF"],                   // isOpener: the named person (u)
    ['person', "personSql("],                     // isOpener, the same statement: the list's owner (ow) is a person — a list under an AI user's id names nobody (AI user B2)
    ['person', "ACTIVE_STAFF"],
    ['flags', "isAi("],                           // openOwnerOf (AI user B2): the row's own user, a person or an AI user — an AI user's snippet opens for its grant's approver, or for nobody
    ['flags', "isAi("],                           // replaceable (AI user B2): the calling grant's own user decides which `replaces` rule applies
    ['ai', "aiSql("],                             // openScopeFor ("From your AI"): the AI users' connections, to find those this person — or a person who named them — approved
  ],
  'services/optoutService.js': [
    ['who'],
  ],
  'services/phoneCommsService.js': [['who']],   // the open conversation's "Read by"
  'services/platform/provisionTenant.js': [
    ['byId'],
    ['byId'],
    ['byId'],
  ],
  'services/portalCallbackService.js': [
    ['byId'],
  ],
  'services/reportService.js': [
    ['who'],
    ['who'],
  ],
  'services/sendGate.js': [
    ['person', "notAiSql("],
  ],
  'services/taskOriginService.js': [['who'], ['who']],   // whose the tasks made from a message are
  'services/taskService.js': [
    ['byId'],
    ['byId'],
    ['who'],
    ['who'],
    ['who'],
    ['who'],
    ['who'],
    ['byId'],
    ['staff', "isHiddenAi("],
    ['staff', "isHiddenAi("],
    ['staff', "staffSql("],
  ],
  'services/uiConfigService.js': [
    ['who'],
    ['who'],
  ],
  'services/unsubService.js': [
    ['staff', "shownSql("],
  ],
  'services/videoService.js': [
    ['who'],
  ],
};

// Every write of `users`, in the order the statements stand: [verb, what it may write and why an AI user gets nothing it is refused].
const WRITERS = {
  'lib/userSecrets.js': [
    ['UPDATE', 'password_version + 1 only, beside a credentials write; no hash is stored for an AI user (write() asks the kind first)'],
  ],
  'routes/admin.users.js': [
    ['INSERT', 'POST create: a person only — user_type 2 is refused before the insert; ai_as_staff is not among the columns'],
    ['INSERT', "POST { kind: 'ai' } (createAiUser): an AI user. The caller sets its name and ai_as_staff and nothing else; user_auth 'authorized', roles 'staff', no address, phone, sender or calendar and every flag 0 are written in the statement itself, not bound"],
    ['UPDATE', 'PATCH: the whitelist, after aiFixedRefusal (no roles, username, first, last or real name or initials named on an AI row), aiRowRefusal (no address, phone, sms, appointments, RingCentral, calendar or summary mode on one) and the kind-change refusal; an edit that names a name, a username or an authorized user_auth is judged under the lock first'],
    ['UPDATE', "disable: user_auth = 'disabled' only"],
    ['UPDATE', "enable: user_auth = 'authorized' only, under the lock (the cap and the name)"],
  ],
  'routes/api.users.js': [
    ['UPDATE', 'freebusy_calendar_ids only'],
  ],
  'routes/auth.profile.js': [
    ['UPDATE', 'the own-profile form: an AI user is refused before it (400), so no address, phone or reminder setting is written for one. A new name or username is judged under the lock first (lib/usersLock.js): a person does not take a name an active AI user goes by'],
  ],
  'routes/auth.recovery.js': [
    ['UPDATE', 'recovery_email only, for the row ownRow handed back: ownRow refuses an AI user (403)'],
  ],
  'services/platform/provisionTenant.js': [
    ['INSERT', 'the two seeded rows of a new tenant (Automations user_type 0, the operator user_type 1): no address'],
    ['UPDATE', "the operator's user_auth only (operator-login)"],
  ],
};
// What the text of a writer's statement must hold, where it is one fixed statement.
const WRITER_TEXT = {
  'lib/userSecrets.js#1': /UPDATE users SET password_version = password_version \+ 1 WHERE user = \?/,
  'routes/admin.users.js#2': /\(username, user_type, user_real_name, user_name, user_fname, user_lname, user_initials, user_auth, roles, email, phone, default_phone, default_email, allow_sms, ringcentral, does_appts, user_gcal_id, ai_as_staff\) VALUES \(\?, \?, \?, \?, \?, '', \?, 'authorized', 'staff', NULL, NULL, NULL, NULL, 0, 0, 0, NULL, \?\)/,
  'routes/admin.users.js#4': /UPDATE users SET user_auth = 'disabled' WHERE user = \?/,
  'routes/admin.users.js#5': /UPDATE users SET user_auth = 'authorized' WHERE user = \?/,
  'routes/api.users.js#1': /UPDATE users SET freebusy_calendar_ids = \? WHERE user = \?/,
  'routes/auth.recovery.js#1': /UPDATE users SET recovery_email = \? WHERE user = \?/,
  'services/platform/provisionTenant.js#2': /SET user_auth = \? WHERE/,
};

function walk(dir, out = []) {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(p, out);
    else if (p.endsWith('.js')) out.push(p);
  }
  return out;
}
// lib/ routes/ services/ startup/ to any depth, and the .js files that stand in the repo root
const files = () => [...DIRS.flatMap((d) => walk(d)), ...fs.readdirSync(ROOT).filter((f) => f.endsWith('.js'))].sort();

// scan(src) → { text, bounds }. text is src with every comment blanked (same length, line breaks kept).
// bounds are the offsets where a statement can end or begin: a `;` in code, and a `{` or `}` that is not
// inside parentheses. Nothing inside a string, a template or a comment is a comment start or a bound.
const SLASH = '/';
const STAR = '*';
function scan(src) {
  const out = src.split('');
  const bounds = [];
  const n = src.length;
  const blank = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' '; };
  // a slash after one of these starts a regex literal, not a division
  const PUNCT_BEFORE = new RegExp('[(,=:\\[!&|?{};+\\-' + STAR + '%<>~^]$');
  const WORD_BEFORE = new RegExp('(?:^|[^\\w$.])(?:return|typeof|case|in|of|delete|void|throw|new|else|do|await|yield)$');
  let i = 0;
  function template() {
    while (i < n && src[i] !== '`') {
      if (src[i] === '\\') { i += 2; continue; }
      if (src[i] === '$' && src[i + 1] === '{') { i += 2; code(true); i++; continue; }
      i++;
    }
    i++;
  }
  function code(inTemplate) {
    let paren = 0; let brace = 0;
    while (i < n) {
      const c = src[i]; const d = src[i + 1];
      if (c === SLASH && d === SLASH) { const e = src.indexOf('\n', i); const end = e < 0 ? n : e; blank(i, end); i = end; continue; }
      if (c === SLASH && d === STAR) { const e = src.indexOf(STAR + SLASH, i + 2); const end = e < 0 ? n : e + 2; blank(i, end); i = end; continue; }
      if (c === "'" || c === '"') { i++; while (i < n && src[i] !== c && src[i] !== '\n') { if (src[i] === '\\') i++; i++; } i++; continue; }
      if (c === '`') { i++; template(); continue; }
      if (c === SLASH) {
        const before = src.slice(Math.max(0, i - 40), i).replace(/\s+$/, '');
        if (before === '' || PUNCT_BEFORE.test(before) || WORD_BEFORE.test(before)) {
          i++; let cls = false;
          while (i < n && src[i] !== '\n' && (cls || src[i] !== SLASH)) { if (src[i] === '\\') i++; else if (src[i] === '[') cls = true; else if (src[i] === ']') cls = false; i++; }
          i++; continue;
        }
      }
      if (c === '(' || c === '[') paren++;
      else if (c === ')' || c === ']') paren--;
      else if (c === '{') { if (inTemplate) brace++; else if (paren <= 0) bounds.push(i); }
      else if (c === '}') { if (inTemplate) { if (brace === 0) return; brace--; } else if (paren <= 0) bounds.push(i); }
      else if (c === ';' && !inTemplate) bounds.push(i);
      i++;
    }
  }
  code(false);
  return { text: out.join(''), bounds };
}

// The table as a statement names it: users, `users`, \`users\` (inside a template), with a schema before it
// (db.users, `db`.`users`, ${q(db)}.`users`) or without; never users_archive, users.roles.
const TABLE = '(?:(?:\\\\?`[^`]+`|\\w+|\\$\\{[^}]*\\})\\s*\\.\\s*)?(?:\\\\?`)?users(?:\\\\?`)?(?![\\w.`])';
// White space between the words of a statement: real, or an escape written inside a quoted string ('FROM\\n users').
const WS = '(?:\\s|\\\\[nrt])+';
const reads = () => new RegExp(
  '\\b(?:FROM|JOIN)' + WS + TABLE
  // a comma join: `, users u WHERE`, `, users, cases`, `, users WHERE`
  // (a comma that follows a FROM in the same clause; prose such as "settings, users, keys" has none)
  + '|(?<=\\bFROM\\b(?:(?!\\b(?:WHERE|SELECT|GROUP|ORDER|LIMIT|SET|VALUES)\\b)[^;()]){0,300}),\\s*' + TABLE, 'gi');
const writes = () => new RegExp('\\b(UPDATE|INSERT|REPLACE|DELETE|TRUNCATE)(?:' + WS + '(?:IGNORE|LOW_PRIORITY|INTO|FROM|TABLE))*' + WS + TABLE, 'gi');

// One file's text → the statements found by `re`: [{ line, text (the match), statement, after }]
function statementsIn(src, re) {
  const { text, bounds } = scan(src);
  const lineOf = (o) => text.slice(0, o).split('\n').length;
  const lines = text.split('\n');
  const found = [];
  for (const m of text.matchAll(re)) {
    let lo = 0; let hi = text.length;
    for (const b of bounds) { if (b < m.index) lo = b + 1; else { hi = b; break; } }
    const endLine = lineOf(hi);
    found.push({ line: lineOf(m.index), text: m[0].replace(/\s+/g, ' '), verb: (m[1] || '').toUpperCase(), statement: text.slice(lo, hi), after: lines.slice(endLine - 1, endLine + JUDGE_LINES).join('\n') });
  }
  return found;
}
function sweep(re) {
  const found = [];
  for (const file of files()) for (const s of statementsIn(fs.readFileSync(path.join(ROOT, file), 'utf8'), re())) found.push({ file, ...s });
  return found;
}

const FOUND = sweep(reads);
const WROTE = sweep(writes);
const byFile = (list) => list.reduce((m, x) => { (m[x.file] = m[x.file] || []).push(x); return m; }, {});
const counts = (o, len) => Object.fromEntries(Object.keys(o).sort().map((f) => [f, len(o[f])]));

describe('the scanner and the patterns', () => {
  const stripped = (s) => scan(s).text;
  const count = (s, re = reads) => statementsIn(s, re()).length;

  test('a comment is blanked and nothing else is: same length, same lines', () => {
    const src = "const a = 'x'; // FROM users\nconst b = `y`; " + SLASH + STAR + ' JOIN users ' + STAR + SLASH + ' const c = 1;\n';
    const out = stripped(src);
    expect(out.length).toBe(src.length);
    expect(out.split('\n').length).toBe(src.split('\n').length);
    expect(out).not.toMatch(/users/);
    expect(out).toContain("const a = 'x';");
    expect(out).toContain('const c = 1;');
  });

  test('a slash-star or a double slash inside a string, a template or a regex is not a comment', () => {
    const url = "const u = 'https://api.example.test/" + STAR + "';\nconst q = 'SELECT 1 FROM users';\nconst v = \"" + STAR + SLASH + "\";\n";
    expect(stripped(url)).toBe(url);
    expect(count(url)).toBe(1);
    const tpl = 'const t = `https://x.example.test/' + STAR + ' ${a ? `//` : "' + SLASH + STAR + '"} FROM users`;\nconst z = 1;\n';
    expect(stripped(tpl)).toBe(tpl);
    expect(count(tpl)).toBe(1);
    const re = 'const r = /\\/\\/[' + SLASH + STAR + "']+/.test(s) ? 'FROM users' : x / 2; // JOIN users\n";
    expect(stripped(re)).toContain("'FROM users'");
    expect(count(re)).toBe(1);
  });

  test('code after a block comment on the same line, and a line that starts with a star inside a template, are read', () => {
    expect(count(SLASH + STAR + ' why ' + STAR + SLASH + " db.query('SELECT 1 FROM users');\n")).toBe(1);
    expect(count('db.query(`SELECT a\n  * 2 AS b FROM users`);\n')).toBe(1);
    expect(count('db.query(`SELECT a,\n * FROM users`);\n')).toBe(1);
    expect(count('  // SELECT 1 FROM users\n')).toBe(0);
  });

  test('reads: any case, a line break after the verb, backticks, a schema, a comma join', () => {
    for (const s of ["q('SELECT 1 FROM users WHERE user = ?')", "q('select 1 from users')", "q('SELECT 1 From Users')", "q('SELECT 1 FROM\\n users')", "q('SELECT 1 FROM t JOIN\\r\\n\\t users u ON 1')", 'q(`SELECT 1\n FROM\n   users`)', 'q(`SELECT 1 FROM\tusers u`)',
      "q('SELECT 1 FROM `users`')", 'q(`SELECT 1 FROM \\`users\\``)', "q('SELECT 1 FROM yc.users')", "q('SELECT 1 FROM `yc`.`users`')", 'q(`SELECT 1 FROM ${q(db)}.\\`users\\` WHERE 1`)', 'q(`SELECT 1 FROM ${db}.users`)',
      "q('SELECT 1 FROM cases c, users u WHERE u.user = c.staff_user')", "q('SELECT 1 FROM cases c, users WHERE 1')", 'q(`SELECT 1 FROM cases c,\n \\`users\\` AS u, tasks t`)', "q('SELECT 1 FROM tasks a, users b')", "q('SELECT 1 FROM cases, users, tasks')",
      "q('SELECT 1 FROM t LEFT JOIN users u ON 1')", "q('SELECT 1 FROM t left join users u ON 1')"]) {
      expect([s, count(s + ';\n')]).toEqual([s, 1]);
    }
    expect(count("q('SELECT 1 FROM users a JOIN users b ON 1');\n")).toBe(2);
    expect(count("q('SELECT 1 FROM users a, users b WHERE 1');\n")).toBe(2);
  });

  test('reads: not another table, not a column, not prose', () => {
    for (const s of ["q('SELECT 1 FROM users_archive')", "q('SELECT 1 FROM user_secrets')", "q('SELECT 1 FROM users.roles')", "const m = 'names, users and settings'", "const m = 'the firm, users of the app, and tasks'", 'x = [a, users, b]', "const m = 'settings, users, keys and stored logins'"]) {
      expect([s, count(s + ';\n')]).toEqual([s, 0]);
    }
  });

  test('writes: UPDATE, INSERT, REPLACE, DELETE, TRUNCATE, in any case and spelling of the name', () => {
    for (const s of ["q('UPDATE users SET a = 1')", "q('update users set a = 1')", "q('UPDATE\\n users SET a = 1')", "q('INSERT\\n INTO\\n users (a) VALUES (1)')", 'q(`UPDATE\n  users SET a = 1`)', "q('UPDATE `users` SET a = 1')", "q('UPDATE yc.`users` u SET a = 1')", 'q(`UPDATE ${q(db)}.\\`users\\` SET a = ?`)',
      "q('INSERT INTO users (a) VALUES (1)')", "q('insert ignore into users (a) VALUES (1)')", 'q(`INSERT INTO ${q(db)}.\\`users\\` (a) VALUES (?)`)', "q('REPLACE INTO users (a) VALUES (1)')",
      "q('DELETE FROM users WHERE user = ?')", "q('delete from `users`')", "q('TRUNCATE TABLE users')", "q('TRUNCATE users')"]) {
      expect([s, count(s + ';\n', writes)]).toEqual([s, 1]);
    }
    for (const s of ["q('UPDATE user_secrets SET a = 1')", "q('UPDATE users_x SET a = 1')", "q('INSERT INTO user_recovery_pending (user) VALUES (1)')", "q('DELETE FROM tasks WHERE task_to IN (SELECT 1)')"]) {
      expect([s, count(s + ';\n', writes)]).toEqual([s, 0]);
    }
    // a sentence in a string that says "update users …" reads as a writer: it fails closed and is reworded or listed
    expect(count("const m = 'update users about it';\n", writes)).toBe(1);
  });

  test('a statement is its own text: from the bound before it to the bound after it, never a neighbour', () => {
    const src = "async function f(db) {\n  const a = await db.query('SELECT user FROM users WHERE ' + shownSql());\n  const b = await db.query(\n    'SELECT user_name FROM users WHERE user = ?', [1]);\n  return [a, b];\n}\n";
    const [a, b] = statementsIn(src, reads());
    expect(a.statement).toContain('shownSql(');
    expect(b.statement).not.toContain('shownSql(');
    expect(b.statement).toContain('SELECT user_name FROM users');
    expect(b.after).toContain('return [a, b]');
    expect(b.after).not.toContain('shownSql(');
  });
});

describe('every statement that reads users is classified', () => {
  test('the sweep finds statements at all, in every place it walks', () => {
    expect(FOUND.length).toBeGreaterThan(150);
    expect(FOUND.some((x) => x.file === 'services/taskService.js' && /FROM users/.test(x.text))).toBe(true);
    expect(FOUND.some((x) => /LEFT JOIN users/i.test(x.statement))).toBe(true);
    expect(FOUND.some((x) => x.file === 'services/platform/provisionTenant.js')).toBe(true);
    const walked = files();
    expect(walked).toContain('server.js');
    expect(walked.some((f) => f.startsWith('startup/'))).toBe(true);
    expect(walked.some((f) => f.startsWith('lib/internal_functions/'))).toBe(true);
  });

  test('every file with such a statement is in INVENTORY, with one entry per statement, and no file is listed that has none', () => {
    expect(counts(byFile(FOUND), (v) => v.length)).toEqual(counts(INVENTORY, (v) => v.length));
  });

  test('every entry names a class; staff, person and flags name their proof; never names its reason', () => {
    for (const [file, entries] of Object.entries(INVENTORY)) {
      entries.forEach((e, i) => {
        const where = `${file} #${i + 1}`;
        expect([where, CLASSES.includes(e[0])]).toEqual([where, true]);
        if (['staff', 'person', 'ai', 'flags'].includes(e[0])) expect([where, typeof e[1] === 'string' && e[1].length >= 5]).toEqual([where, true]);
        else if (e[0] === 'never') expect([where, typeof e[1] === 'string' && e[1].length >= 30]).toEqual([where, true]);
        else expect([where, e.length]).toEqual([where, 1]);
      });
    }
  });

  // In the statement's own text.
  const SQL_PROOFS = ['staffSql(', 'shownSql(', 'personSql(', 'notAiSql(', 'aiSql(', 'STAFF_WHERE', 'ACTIVE_STAFF', 'RETURNED_COLUMNS', 'user_type', 'ai_as_staff'];
  // The row is judged in JavaScript: the statement selects what the judge reads, and the judge follows it.
  const JS_PROOFS = { 'isAi(': 'user_type', 'isHiddenAi(': 'ai_as_staff', 'flagsOf(': 'ai_as_staff', 'eligibleTarget(': 'user_type', rowIsSuperuser: 'user_type', 'mayHoldDev(': 'user_type' };

  test('staff / person / flags: the proof stands in the statement itself (and a JavaScript judge right after it)', () => {
    const found = byFile(FOUND);
    let sql = 0; let js = 0;
    const missing = [];
    for (const [file, entries] of Object.entries(INVENTORY)) {
      entries.forEach((e, i) => {
        if (!['staff', 'person', 'ai', 'flags'].includes(e[0])) return;
        const at = (found[file] || [])[i];
        const where = `${file} #${i + 1}${at ? ` (line ${at.line})` : ''}: ${e[1]}`;
        if (!at) { missing.push(where); return; }
        if (SQL_PROOFS.includes(e[1])) { sql++; if (!at.statement.includes(e[1])) missing.push(where + ' — not in the statement'); return; }
        const needs = JS_PROOFS[e[1]];
        if (!needs) { missing.push(where + ' — not a known proof'); return; }
        js++;
        if (!at.statement.includes(needs)) missing.push(`${where} — the statement does not select ${needs}`);
        // flags: the list is mapped where the answer is built, which may be far below (firm-data): anywhere after the statement
        const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
        const later = e[0] === 'flags' ? src.split('\n').slice(at.line).join('\n') : at.statement + '\n' + at.after;
        if (!later.includes(e[1])) missing.push(`${where} — no judge within ${JUDGE_LINES} lines after the statement`);
      });
    }
    expect(missing).toEqual([]);
    expect([sql, js]).toEqual([SQL_COUNT, JS_COUNT]);
  });

  test('the constants and functions the proofs lean on are themselves built on lib/userKind.js', () => {
    const src = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
    const lineOf = (f, start) => src(f).split('\n').find((l) => l.startsWith(start)) || '';
    const after = (f, start, n) => { const ls = src(f).split('\n'); const i = ls.findIndex((l) => l.startsWith(start)); return i < 0 ? '' : ls.slice(i, i + n).join('\n'); };
    expect(after('services/followupDigestService.js', 'const STAFF_WHERE =', 2)).toContain("require('../lib/userKind').shownSql()");
    expect(after('services/commsSummarizeSweep.js', 'const STAFF_WHERE =', 2)).toContain("require('../lib/userKind').shownSql()");
    expect(lineOf('services/mcpSnippets.js', 'const ACTIVE_STAFF =')).toContain("require('../lib/userKind').personSql('u')");
    expect(after('lib/auth.superuser.js', 'function rowIsSuperuser(row) {', 16)).toContain('require("./userKind").isAi(row)');
    expect(after('lib/mcpLevels.js', 'function mayHoldDev(row) {', 3)).toContain('rowIsSuperuser(row)');
    expect(after('routes/api.impersonation.js', 'function eligibleTarget(row) {', 5)).toContain('userKind.isAi(row)');
    // its list carries the two flags AND still asks eligibleTarget for each row
    expect(after('routes/api.impersonation.js', "router.get('/api/impersonation/users'", 16)).toContain('can_view_as: eligibleTarget(row) &&');
    expect(after('lib/internal_functions/users.js', 'function _isHiddenAi(u) {', 3)).toContain('userKind.isHiddenAi(u)');
    // list_users / lookup_user read every row once and drop the hidden AI user in JavaScript: the switch must be among the columns read
    expect(require('../lib/internal_functions/users').__USER_RETURNED_COLUMNS).toContain('ai_as_staff');
    expect(require('../lib/internal_functions/users').__USER_RETURNED_COLUMNS).toContain('user_type');
    // firm-data reads ai_as_staff in its list statement and maps it far below, where the answer is built
    expect(src('routes/api.firmData.js')).toContain("...require('../lib/userKind').flagsOf({ user_type: u.user_type, ai_as_staff })");
  });

  test('the counts by class (a change here is a change to say in the slice report)', () => {
    const n = {};
    for (const entries of Object.values(INVENTORY)) for (const e of entries) n[e[0]] = (n[e[0]] || 0) + 1;
    expect(n).toEqual(CLASS_COUNTS);
  });
});

describe('every statement that writes users is on the list', () => {
  test('the sweep finds the writers, and each file has one entry per statement, in order, with its verb', () => {
    expect(WROTE.length).toBeGreaterThanOrEqual(10);
    expect(counts(byFile(WROTE), (v) => v.map((x) => x.verb))).toEqual(counts(WRITERS, (v) => v.map((e) => e[0])));
  });

  test('every entry says what it may write', () => {
    for (const [file, entries] of Object.entries(WRITERS)) entries.forEach((e, i) => expect([`${file} #${i + 1}`, typeof e[1] === 'string' && e[1].length >= 20]).toEqual([`${file} #${i + 1}`, true]));
  });

  test('a writer that is one fixed statement still reads as it did', () => {
    const wrote = byFile(WROTE);
    for (const [key, re] of Object.entries(WRITER_TEXT)) {
      const [file, n] = key.split('#');
      const at = (wrote[file] || [])[Number(n) - 1];
      expect([key, !!at && re.test(at.statement.replace(/\\`/g, '`').replace(/\s+/g, ' '))]).toEqual([key, true]);
    }
  });

  test('the two writers that take a caller\'s fields refuse an AI user what it may not hold, before the statement', () => {
    const src = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
    const admin = src('routes/admin.users.js');
    const order = (text, ...parts) => parts.map((p) => text.indexOf(p));
    const sorted = (a) => a.every((x, i) => x >= 0 && (i === 0 || a[i - 1] < x));
    // POST: the kind is refused, then the insert; the insert does not name the switch
    expect(sorted(order(admin, "message: 'An AI user cannot be created here'", 'INSERT INTO users'))).toBe(true);
    expect(byFile(WROTE)['routes/admin.users.js'][0].statement).not.toMatch(/ai_as_staff/);
    // POST { kind: 'ai' }: a body that names `kind` never reaches a person's create; the kind, the field list, the name and the switch are judged, then the lock, then the insert
    expect(sorted(order(admin, "if (Object.prototype.hasOwnProperty.call(body, 'kind')) return createAiUser(req, res, body);", 'const { ok, errors, clean } = validateFields(body, { partial: false });'))).toBe(true);
    expect(sorted(order(admin, 'async function createAiUser(req, res, body) {', "if (body.kind !== 'ai') return refuse(400,", 'if (!AI_CREATE_KEYS.includes(k)) return refuse(400,',
      'const named = userKind.aiNameOf(body.user_name);', "if (asStaff === null) return refuse(400,", 'if (userKind.nameHolder(rows, [name])) return', "VALUES (?, ?, ?, ?, ?, '', ?, 'authorized', 'staff', NULL,"))).toBe(true);
    expect(admin).toMatch(/const AI_CREATE_KEYS = \['kind', 'user_name', 'as_staff'\];/);
    // the values the AI insert binds: the username, the kind, the three names, the initials, the switch, and nothing a body field reaches directly
    expect(admin).toContain('[username, userKind.AI, cols.user_real_name, name, cols.user_fname, cols.user_initials, asStaff]');
    // PATCH: the kind change and aiRowRefusal, then the update
    expect(sorted(order(admin, "router.patch('/api/admin/users/:id'", 'const fixed = aiFixedRefusal(body);', 'userKind.isAi(clean) !== ai', 'const no = aiRowRefusal(clean);', 'const refused = lockedRefusal(rows, id, clean);', 'await write(conn);'))).toBe(true);
    // a person's create: the lock, the username asked on its connection, the name, then the insert
    expect(sorted(order(admin, "message: 'An AI user cannot be created here'", 'const rows = await lockUsers(conn);', 'if (await usernameTaken(conn, clean.username)) return', 'if (held) return { no: AI_HOLDS_NAME(held) };', 'INSERT INTO users'))).toBe(true);
    expect(admin).toContain('return db.query(`UPDATE users SET ${keys.map(k => `\\`${k}\\` = ?`).join(\', \')} WHERE user = ?`, [...keys.map(k => clean[k]), id]);');
    // enable: the lock and its judgement, then the one column
    expect(sorted(order(admin, "router.post('/api/admin/users/:id/enable'", "lockedRefusal(await lockUsers(conn), id, { user_auth: 'authorized' })", "UPDATE users SET user_auth = 'authorized' WHERE user = ?"))).toBe(true);
    // the own-profile form: the refusal, then the update
    const profile = src('routes/auth.profile.js');
    expect(sorted(order(profile, 'if (userKind.isAi(currentUser)) {', 'UPDATE users SET ${sets.join(", ")} WHERE user = ?'))).toBe(true);
    // and a new name or username: the lock, the two judgements, then the write on that connection
    expect(sorted(order(profile, 'if (userKind.isAi(currentUser)) {', 'const rows = await usersLock.lockUsers(conn);', 'await usersLock.usernameTaken(conn, username, userId)', 'usersLock.personNameClash(rows, userId, { user_fname, user_lname, user_name })', 'await write(conn);'))).toBe(true);
  });
});

describe('no file but lib/userKind.js compares user_type to 2', () => {
  // user_type, then within the same expression a comparison whose other side is the number 2
  const LITERAL = /user_type\b[`'"\]\s)]*(?:={1,3}|!={1,2}|<>|<=?|>=?)\s*\(?\s*['"`]?2\b|\b2\s*(?:={1,3}|!={1,2}|<>|<=?|>=?)\s*[\w.`]*user_type\b|user_type\b[`\s]*(?:NOT\s+)?IN\s*\([^)]*\b2\b[^)]*\)|Number\([^)]*user_type[^)]*\)\s*(?:={2,3}|!={1,2}|<=?|>=?)\s*2\b|user_type\b[`'"\]\s)]*(?:NOT\s+)?BETWEEN\b|\.includes\([^)\n]*user_type|user_type\b[^;\n]{0,60}\.includes\(/i;

  test('the pattern sees the spellings it is for', () => {
    for (const s of ['WHERE user_type = 2', 'u.user_type <> 2', 'row.user_type === 2', "user.user_type == '2'", 'Number(u.user_type) === 2', 'Number(u.user_type) !== 2',
      '`user_type` = 2', 'user_type IN (0, 2)', 'u.user_type NOT IN (2)', '2 === row.user_type', 'user_type >= 2', "r['user_type'] === 2",
      'u.user_type >= 2', 'user_type > 2', 'Number(u.user_type) >= 2', '2 <= u.user_type', 'where USER_TYPE = 2',
      'user_type BETWEEN 2 AND 9', 'u.user_type NOT BETWEEN 0 AND 1', '[2].includes(u.user_type)', '[2, 3].includes(Number(row.user_type))', 'const ai = kinds.includes(row.user_type)', 'String(u.user_type).includes(x)']) {
      expect([s, LITERAL.test(s)]).toEqual([s, true]);
    }
    for (const s of ['user_type <> 0', 'Number(u.user_type) !== 0', 'user_type: 1', 'user_type = ?', 'user_type IN (0, 1)', 'user_type = 20', 'clean.user_type = n', 'n > 9) errors.push(\'user_type must', 'user_type > 0']) {
      expect([s, LITERAL.test(s)]).toEqual([s, false]);
    }
  });

  // Text written for a reader, not a comparison the app makes: a report author and a workflow author are told the number.
  const PROSE = [
    ['lib/internal_functions/users.js', "'false (default) drops AI users (user_type = 2) that are not shown as staff."],
  ];

  test('lib/ routes/ services/ startup/ and the root: none in code (a comment may say it; the note in PROSE tells a reader the number)', () => {
    const hits = [];
    const seen = new Set();
    for (const file of files()) {
      if (file === 'lib/userKind.js') continue;
      const raw = fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n');
      // comments are blanked by the scanner: a comment may SAY "user_type = 2" in prose; code may not compare
      scan(raw.join('\n')).text.split('\n').forEach((l, i) => {
        if (!LITERAL.test(l)) return;
        const prose = PROSE.findIndex(([f, text]) => f === file && raw[i].includes(text));
        if (prose >= 0) { seen.add(prose); return; }
        hits.push(`${file}:${i + 1}: ${l.trim().slice(0, 120)}`);
      });
    }
    expect(hits).toEqual([]);
    expect([...seen].sort()).toEqual(PROSE.map((_, i) => i));     // an entry that excuses nothing is taken off the list
  });

  test('lib/userKind.js is where the number lives, and its SQL is built from its constants', () => {
    const K = require('../lib/userKind');
    expect([K.AUTOMATION, K.PERSON, K.AI]).toEqual([0, 1, 2]);
    expect(K.personSql('u')).toBe('(u.user_type NOT IN (0, 2))');
    expect(K.staffSql('u')).toBe('(u.user_type <> 0 AND (u.user_type <> 2 OR u.ai_as_staff = 1))');
    expect(K.shownSql()).toBe('(user_type <> 2 OR ai_as_staff = 1)');
    expect(K.notAiSql('users')).toBe('(users.user_type <> 2)');
  });
});
