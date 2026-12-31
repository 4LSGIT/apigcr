// tests/codeRunConfirm.inventory.test.js
//
// Snippet box S2c — every staff route has ONE classification for a sealed
// code run (lib/codeRunRules.js classify): never; or a KIND (what the request
// is: a send, an appointment, a saved definition, a firm setting, …); or a
// line of the read list in lib/codeRunOrdinary.js; or, for a write route on
// none of those, kind `unlisted`.
//
// WHO IS ASKED (Fred, 2026-12-27: ask only before "an outside call to an
// endpoint that the script determines"). The person is asked before a request
// exactly when the CONFIRM rule that matches it carries `ask: true`: the
// request itself sends or delivers to an address, a number or a host that
// the request names, or starts at once a job that does. The routes that ask
// are pinned below as a literal list (ASKED_ROUTES: route, kind, words): a
// route that starts or stops asking fails here until both files say so. A
// route's KIND is pinned exactly as before, asked or not; the kind does not
// decide whether to ask.
//
// The live route catalog (lib/routeCatalog.js, every routes/*.js mounted as
// server.js mounts them) is swept here against the lists: RULES and CONFIRM
// in lib/codeRunRules.js, and ORDINARY and DEFINITIONS in
// lib/codeRunOrdinary.js.
//
// A NEW WRITE ROUTE FAILS THIS SUITE until someone has read its handler. A
// write route on none of the lists is kind `unlisted`, which is not asked
// about: a sealed run calls it as its user may. So the routes of that kind
// are pinned below as a literal list (UNLISTED_ROUTES), and a route that is
// on no list and not pinned there fails. Whoever adds the route reads the
// handler and the service functions it calls, and then does ONE of: gives it
// a rule in CONFIRM with its kind and a label that says what it does (and
// its row in KIND_ROUTES below) — with `ask: true`, and its line in
// ASKED_ROUTES, if the request itself delivers to a destination it names; a rule in RULES (never); its line in
// lib/codeRunOrdinary.js (read, and it stays inside YisraCase); or its line
// in UNLISTED_ROUTES (read, and not an external call). A line added to
// either list is a statement that the handler was read.
//
// What ALSO fails here is a defect in the lists themselves:
//   - a line of the read list, or a row of KIND_ROUTES, that names no live
//     staff route (the route was renamed or removed: take the line out, or
//     the list drifts into fiction);
//   - a route with two classifications: a line of the read list that a never
//     rule, a CONFIRM rule or the definitions list also covers (the rule wins
//     at run time, so the line is a lie);
//   - a route whose kind changed, a never rule that stopped matching the
//     route it was written for, and a CONFIRM rule that matches no live route;
//   - a route that is asked about without being in ASKED_ROUTES, or the
//     other way round.
//
// HOW A ROUTE WAS GIVEN ITS KIND (the handler was traced into its service,
// never judged by its name): as a direct result of the request, in its
// ordinary course, it
//   (a) sends an email, a text or another message to a person the request
//       names (or a record it names names) — a client, a signer, a staff
//       member or IT (kinds send, esign, appointment, event, court, notify,
//       task);
//   (b) starts, enrols, resumes, replays or queues an automation that can do
//       (a): a workflow, a sequence, a hook, a trigger, a bulk send, the job
//       runners themselves, and the SQL console (kinds start, runner,
//       campaign, sql); or creates, changes or switches on a scheduled job
//       (kind job);
//   (c) makes a link or access for someone outside, or makes or changes
//       something people outside can see or reach (kinds link, portal,
//       publish), or writes at the firm's own Dropbox or Google account
//       (kind outside);
//   (d) changes where a sender, mailbox, phone line or stored login points
//       (kind sender);
//   (e) changes who or where later messages go: a contact's email or phone,
//       a contact's link to a case (kind recipient), a firm setting (kind
//       settings);
//   (f) saves a definition that acts later: a workflow, sequence, hook,
//       trigger rule, ingest rule, template, email design, e-sign template,
//       report or shared value (kind definition, the DEFINITIONS list).
// WHICH OF THOSE ASK is a second, narrower reading of the same handler: does
// the REQUEST carry the destination as a literal value (a recipient address
// or number in the body, attendees to invite, a job's webhook address or
// recipient)? Only then. A stored contact, signer, audience, sender, login
// or account is the firm's destination, not the request's.
//
// WHAT THE READ LIST STILL INCLUDES, so that nobody reads more into it (the
// header of lib/codeRunOrdinary.js says what a line there records; the whole
// list was read against it on 2026-12-27):
//   - a write that records a domain event (a case, contact, appointment,
//     document or form changed). The firm's own trigger rules may answer
//     such an event with an automation; whom that reaches is the rule's
//     choice, not the request's;
//   - a contact's booking link (not a secret: CLAUDE.md), read or made.
// ref/MCP_OAUTH_DESIGN.md §13.4 says the same, and what not asking costs.
//
// GET: a plain GET route that sends something would be a finding of its own;
// none exists today (asserted below). The two `router.all` job runners answer
// a GET as they answer a POST: kind runner for every method, not asked about.

'use strict';

process.env.JWT_SECRET = 'code-run-inventory-test-secret';
process.env.JWT_VERSION = '1';

const catalog = require('../lib/routeCatalog');
const rules = require('../lib/codeRunRules');

const STAFF = new Set(['staff', 'staff:can', 'su']);

// The kinds, as a literal list: a new one is an edit here as well as in lib/codeRunRules.js. A kind does not decide
// who is asked (ASKED_ROUTES below does).
// THE ROUTES A RUN IS ASKED ABOUT, pinned: route, kind, the words shown. Fred, 2026-12-27: ask only before "an
// outside call to an endpoint that the script determines". A route is here when answering the request ITSELF sends
// or delivers to a destination the REQUEST names as a literal value (an email address, a phone number, an address
// or host), or starts at once a job that does. Adding a line, or taking one out, is a decision: it fails here until
// the rule in lib/codeRunRules.js carries (or drops) `ask: true`. Sorted by route.
const EMAIL = 'send an email';
const TEXT = 'send a text message';
const ESIGN = 'send a document for signature, or message its signer';
const INVITE = 'create or change a calendar event, which can invite the people it names';
const JOB = 'create or change a scheduled job, which can send to an address or number it names';
const SENDER = 'change where a stored login, mailbox or phone line points, which can send its password or its messages somewhere else';
// Three kinds are here by the owner's ruling as stated exceptions, although the request names no destination:
// campaign (a bulk send started or resumed), sql (the database console), sender (a stored login, mailbox or line).
// A fourth is not the owner's (tenancy E1, the stricter default until the owner rules): one notify route, a system
// alert's text sent to the platform operator — a firm's own records leave the firm.
const ASKED_ROUTES = Object.freeze([
  ['PATCH /api/campaigns/:id', 'campaign', 'start or resume a bulk send'],
  ['PATCH /api/gcal/events/:id', 'event', INVITE],
  ['PATCH /api/mailboxes/:id', 'sender', SENDER],
  ['PATCH /scheduled-jobs/:id', 'job', JOB],
  ['POST /admin/db/batch', 'sql', 'run SQL in the database console'],
  ['POST /admin/db/query', 'sql', 'run SQL in the database console'],
  ['POST /admin/system-alerts/:id/send-to-operator', 'notify', 'send the text of one of this firm\'s system alerts to the people who run YisraCase'],
  ['POST /api/campaigns', 'campaign', 'start a bulk send, which can fetch an attachment from an address it names'],
  ['POST /api/campaigns/transports/:id/release', 'campaign', 'start or resume a bulk send'],
  ['POST /api/credentials', 'sender', SENDER],
  ['POST /api/credentials/:id/revoke', 'sender', SENDER],
  ['POST /api/cta/:id/send', 'send', 'send an action link by email or text'],
  ['POST /api/email-credentials', 'sender', SENDER],
  ['POST /api/email-credentials/:id/test', 'send', EMAIL],
  ['POST /api/esign/:id/resend', 'esign', ESIGN],
  ['POST /api/esign/send', 'esign', ESIGN],
  ['POST /api/esign/send-from-template', 'esign', ESIGN],
  ['POST /api/gcal/events', 'event', INVITE],
  ['POST /api/mail/send', 'send', EMAIL],
  ['POST /api/mail/send/schedule', 'send', EMAIL],
  ['POST /api/mailboxes', 'sender', SENDER],
  ['POST /api/mailboxes/:id/bring-back', 'sender', SENDER],
  ['POST /api/mailboxes/:id/retire', 'sender', SENDER],
  ['POST /api/phone-lines/:id/sms', 'send', TEXT],
  ['POST /api/phone-lines/admin', 'sender', SENDER],
  ['POST /api/phone-lines/admin/:id/test-sms', 'send', TEXT],
  ['POST /internal/sms/send', 'send', TEXT],
  ['POST /scheduled-jobs', 'job', JOB],
  ['PUT /api/credentials/:id', 'sender', SENDER],
  ['PUT /api/email-credentials/:id', 'sender', SENDER],
  ['PUT /api/phone-lines/admin/:id', 'sender', SENDER],
]);
const ASKED_KEYS = new Set(ASKED_ROUTES.map((a) => a[0]));
// Every kind a route can have, asked about or not. A new kind fails here until it is named.
const KINDS = Object.freeze(['appointment', 'campaign', 'court', 'definition', 'esign', 'event', 'job', 'link', 'notify', 'outside', 'portal', 'publish', 'recipient', 'runner', 'send', 'sender', 'settings', 'sql', 'start', 'task', 'unlisted']);

// `METHOD /registered/path`, by the kind its rule carries (asked about or not).
const KIND_ROUTES = Object.freeze({
  sql: [
    'POST /admin/db/batch', 'POST /admin/db/query',
  ],
  appointment: [
    'POST /api/appts', 'PATCH /api/appts/:id', 'POST /api/appts/:id/no-show', 'POST /api/appts/cancel', 'POST /api/appts/reschedule',
  ],
  campaign: [
    'POST /api/campaigns', 'PATCH /api/campaigns/:id', 'POST /api/campaigns/transports/:id/release',
  ],
  court: [
    'POST /api/court-preview/run', 'POST /api/court-review/adopt-rerun', 'POST /api/court-review/approve', 'POST /api/court-review/force-apply',
    'POST /api/court-review/reextract', 'POST /api/court-review/rerun',
  ],
  send: [
    'POST /api/cta/:id/send', 'POST /api/email-credentials/:id/test', 'POST /api/mail/attachments/notice', 'POST /api/mail/send',
    'POST /api/mail/send/schedule', 'POST /api/phone-lines/:id/sms', 'POST /api/phone-lines/admin/:id/test-sms', 'POST /internal/sms/send',
  ],
  link: [
    'POST /api/documents/:id/share', 'POST /api/documents/upload-link', 'POST /api/dropbox/shared-link', 'POST /api/dropbox/upload-link',
    'POST /api/dropbox/create-folder', 'POST /internal/dropbox/create-folder', 'POST /api/documents/relink', 'POST /api/intake/case',
  ],
  outside: [
    'POST /api/dropbox/move', 'POST /api/dropbox/rename', 'POST /api/dropbox/delete', 'POST /api/dropbox/upload',
    'POST /api/documents/generate', 'POST /api/forms/submissions/:id/pdf/file', 'POST /api/mail/messages/:id/attachments/file',
    'POST /api/gcontacts/push/:contactId', 'POST /api/gcontacts/sync-pending', 'POST /api/gcontacts/ensure-group',
    'POST /api/comms-archive/media/:id/purge',
  ],
  esign: [
    'POST /api/esign/:id/recall', 'POST /api/esign/:id/remind', 'POST /api/esign/:id/resend', 'POST /api/esign/send',
    'POST /api/esign/send-from-template',
  ],
  start: [
    'POST /api/esign/:id/satisfied-external', 'POST /api/hooks/:id/live-test', 'POST /api/leads/reenter', 'POST /api/triggers/replay',
    'POST /executions/:id/resume', 'POST /internal/hook-replay', 'POST /internal/sequence/enroll', 'POST /sequences/enroll',
    'POST /sequences/enrollments/:id/fire-next', 'POST /sequences/enrollments/:id/recover', 'POST /workflows/:id/start',
    'POST /api/forms/submissions/submit-draft',
  ],
  event: [
    'POST /api/events', 'PATCH /api/events/:id(\\d+)', 'POST /api/events/batch', 'POST /api/gcal/events', 'DELETE /api/gcal/events/:id',
    'PATCH /api/gcal/events/:id', 'PATCH /api/events/:id(\\d+)/cancel',
  ],
  notify: [
    'POST /api/feature-requests', 'PATCH /api/feature-requests/:id', 'POST /api/feature-requests/:id/comments', 'POST /api/issue-reports',
    'POST /api/issue-reports/:id/respond', 'POST /admin/system-alerts/:id/send-to-operator',
  ],
  task: [
    'POST /api/followups/:id(\\d+)/flag', 'POST /api/followups/:id(\\d+)/task', 'POST /api/followups/report',
  ],
  publish: [
    'POST /api/pages', 'PATCH /api/pages/:id', 'POST /api/portal-cards-admin/cards', 'PUT /api/portal-cards-admin/cards/:id', 'POST /api/redirects',
    'PUT /api/redirects/:id',
    'POST /api/booking-views', 'PATCH /api/booking-views/:id', 'POST /api/form-templates/:id/publish', 'POST /api/form-templates/:id/visibility',
    'POST /api/videos', 'PATCH /api/videos/:id', 'POST /api/host-routes', 'PATCH /api/host-routes/:id', 'POST /api/brands', 'PATCH /api/brands/:id',
    'PATCH /api/cta/:id', 'POST /api/assets', 'POST /api/videos/upload-asset',
    'DELETE /api/booking-views/:id', 'DELETE /api/host-routes/:id', 'DELETE /api/pages/:id', 'DELETE /api/redirects/:id', 'DELETE /api/videos/:id',
    'DELETE /api/portal-cards-admin/cards/:id', 'POST /api/pages/:id/create-hook', 'PUT /api/form-templates/:id',
    'POST /api/tools', 'PATCH /api/tools/:id', 'DELETE /api/tools/:id', 'POST /api/tools/:id/restore/:vid',
    'POST /api/availability-blocks', 'PATCH /api/availability-blocks/:id', 'DELETE /api/availability-blocks/:id',
    'POST /api/user-availability', 'PATCH /api/user-availability/:id', 'DELETE /api/user-availability/:id', 'PATCH /api/users/:id/freebusy-calendars',
    'DELETE /api/pipeline-admin/requirements/:id', 'PUT /api/pipeline-admin/requirements/:id', 'DELETE /api/pipeline-admin/stages/:id',
    'PUT /api/pipeline-admin/stages/:id', 'POST /api/pipeline-admin/stages/:id/requirements', 'POST /api/pipeline-admin/stages/:id/requirements/reorder',
    'POST /api/pipeline-admin/templates', 'DELETE /api/pipeline-admin/templates/:id', 'PUT /api/pipeline-admin/templates/:id',
    'POST /api/pipeline-admin/templates/:id/stages', 'POST /api/pipeline-admin/templates/:id/stages/reorder',
    'DELETE /checkitems/:id', 'PATCH /checkitems/:id', 'POST /checklists', 'DELETE /checklists/:id', 'PATCH /checklists/:id',
    'POST /checklists/:id/items', 'PUT /checklists/:id/items/order', 'POST /checklists/upsert-items',
  ],
  recipient: [
    'PATCH /api/contacts/:id', 'POST /api/contact-emails', 'PATCH /api/contact-emails/:id', 'POST /api/contact-phones', 'PATCH /api/contact-phones/:id',
    'POST /api/cases/:id/contacts', 'PATCH /api/cases/:id/contacts/:contactId',
    'DELETE /api/contact-emails/:id', 'DELETE /api/contact-phones/:id', 'DELETE /api/cases/:id/contacts/:contactId', 'POST /api/cases/:id/merge',
    'POST /api/contacts', 'POST /api/intake/contact', 'POST /api/intake/petition',
  ],
  sender: [
    'POST /api/credentials', 'PUT /api/credentials/:id', 'POST /api/credentials/:id/revoke', 'POST /api/email-credentials', 'PUT /api/email-credentials/:id',
    'POST /api/mailboxes', 'PATCH /api/mailboxes/:id', 'POST /api/mailboxes/:id/retire', 'POST /api/mailboxes/:id/bring-back', 'POST /api/phone-lines/admin', 'PUT /api/phone-lines/admin/:id',
  ],
  settings: [
    'POST /api/app-settings', 'PUT /api/app-settings/:key', 'POST /api/app-settings/:key/restore', 'PUT /api/closed-days',
  ],
  portal: [
    'PUT /api/portal-access-admin/contacts/:id',
  ],
  runner: [
    '_ALL /mailbox-ingest', 'POST /process-domain-event/:id', 'POST /process-hook-execution/:id', 'POST /process-job/:id', '_ALL /process-jobs',
  ],
  definition: [...require('../lib/codeRunOrdinary').DEFINITIONS],   // saving an automation, template, rule or report: the list lives in the module
  job: [
    'POST /scheduled-jobs', 'PATCH /scheduled-jobs/:id', 'PATCH /scheduled-jobs/:id/active',
  ],
});

const ordinary = require('../lib/codeRunOrdinary');
const ORDINARY_ROUTES = ordinary.ORDINARY;   // one route per line, in the module that owns the list
const UNLISTED = 'make a change that nobody has yet marked as staying inside YisraCase';
const FIX = 'Fix it in lib/codeRunOrdinary.js (read: it stays inside), or in lib/codeRunRules.js CONFIRM (its kind and label; `ask: true` on the rule asks, and ASKED_ROUTES here pins it) or RULES (never) — and KIND_ROUTES in this file.';

const at = (r) => `${r.method} ${r.path}`;
/** A path Express would dispatch to this row: every parameter filled in. */
const concreteOf = (p) => p.replace(/\([^)]*\)/g, '').replace(/:[A-Za-z_0-9]+\??/g, '7').replace(/\*/g, 'x');

let rows;
beforeAll(() => {
  const cat = catalog.catalogFor(catalog.appFromRoutes());
  expect(cat.unknown).toEqual([]);
  rows = cat.rows.filter((r) => STAFF.has(r.authClass));
});

/** The one verdict of a row (a router.all row: the same for every method, or the test fails). */
function verdictOf(row) {
  const concrete = concreteOf(row.path);
  expect([at(row), row.matches(concrete)]).toEqual([at(row), true]);
  const methods = row.method === '_ALL' ? rules.METHODS : [row.method];
  const all = methods.map((m) => rules.classify(m, concrete));
  expect([at(row), [...new Set(all.map((v) => `${v.verdict}/${v.kind}`))].length]).toEqual([at(row), 1]);
  return all[0];
}
/** Is this the answer for a route of the read list (or a plain GET): ordinary, and of no kind. */
const plainOrdinary = (v) => v.verdict === 'ordinary' && v.kind === undefined;
const verdictFor = (key) => (ASKED_KEYS.has(key) ? 'confirm' : 'ordinary');

describe('which requests a run asks its user about', () => {
  const classified = () => [...new Set([...rules.CONFIRM.map((r) => r.kind), 'definition', 'unlisted'])].sort();

  test('the asked routes are exactly the pinned list, each with its kind and its words — over every staff route, GET included', () => {
    const found = [];
    for (const r of rows) {
      const v = verdictOf(r);
      if (v.verdict === 'confirm') found.push([at(r), v.kind, v.label]);
    }
    found.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    expect(found).toEqual(ASKED_ROUTES.map((a) => [...a]));
    expect(ASKED_ROUTES.length).toBe(31);
    for (const [, , label] of ASKED_ROUTES) expect(label).toMatch(/^[a-z][A-Za-z ,']{8,119}$/);
  });

  test('asking is a flag on the rule, true or absent; every flagged rule matches an asked route; there is no set of asked kinds', () => {
    expect(rules.ASKED).toBeUndefined();
    for (const r of rules.CONFIRM) expect([String(r.re), r.ask === true || r.ask === undefined]).toEqual([String(r.re), true]);
    const flagged = rules.CONFIRM.filter((r) => r.ask === true);
    expect(flagged.length).toBe(25);
    for (const r of flagged) {
      const hits = ASKED_ROUTES.filter(([key]) => r.re.test(`${key.slice(0, key.indexOf(' '))} ${concreteOf(key.slice(key.indexOf(' ') + 1)).toLowerCase()}`));
      expect([String(r.re), hits.length > 0]).toEqual([String(r.re), true]);
    }
  });

  test('every kind a route can have is named here, and the table of routes covers every kind but unlisted', () => {
    expect([...KINDS]).toEqual(['appointment', 'campaign', 'court', 'definition', 'esign', 'event', 'job', 'link', 'notify', 'outside', 'portal', 'publish', 'recipient', 'runner', 'send', 'sender', 'settings', 'sql', 'start', 'task', 'unlisted']);
    expect(classified()).toEqual([...KINDS]);
    expect(Object.keys(KIND_ROUTES).sort()).toEqual(classified().filter((k) => k !== 'unlisted'));
  });

  test('the kind does not decide: one asked and one unasked route of each kind that has both, one route of every other kind', () => {
    // kind, method, path, asked
    const one = [
      ['send', 'POST', '/api/mail/send', true], ['send', 'POST', '/api/mail/attachments/notice', false],
      ['esign', 'POST', '/api/esign/send', true], ['esign', 'POST', '/api/esign/7/resend', true], ['esign', 'POST', '/api/esign/7/remind', false], ['esign', 'POST', '/api/esign/7/recall', false],
      ['event', 'POST', '/api/gcal/events', true], ['event', 'PATCH', '/api/gcal/events/7', true], ['event', 'DELETE', '/api/gcal/events/7', false], ['event', 'POST', '/api/events', false],
      ['job', 'POST', '/scheduled-jobs', true], ['job', 'PATCH', '/scheduled-jobs/7', true], ['job', 'PATCH', '/scheduled-jobs/7/active', false],
      ['appointment', 'POST', '/api/appts', false], ['appointment', 'POST', '/api/appts/cancel', false], ['campaign', 'POST', '/api/campaigns', true], ['campaign', 'PATCH', '/api/campaigns/7', true], ['campaign', 'POST', '/api/campaigns/transports/7/release', true],
      ['court', 'POST', '/api/court-preview/run', false], ['link', 'POST', '/api/documents/7/share', false], ['link', 'POST', '/api/intake/case', false],
      ['outside', 'POST', '/api/dropbox/move', false], ['portal', 'PUT', '/api/portal-access-admin/contacts/7', false], ['publish', 'POST', '/api/pages', false],
      ['runner', 'POST', '/process-jobs', false], ['runner', 'GET', '/process-jobs', false], ['sender', 'PUT', '/api/credentials/7', true], ['sender', 'PATCH', '/api/mailboxes/7', true], ['sql', 'POST', '/admin/db/query', true], ['sql', 'POST', '/admin/db/batch', true],
      ['start', 'POST', '/workflows/7/start', false], ['definition', 'PUT', '/workflows/7', false], ['notify', 'POST', '/api/issue-reports', false], ['notify', 'POST', '/admin/system-alerts/7/send-to-operator', true],
      ['recipient', 'PATCH', '/api/contact-emails/7', false], ['settings', 'PUT', '/api/app-settings/x', false], ['task', 'POST', '/api/followups/7/task', false],
      ['unlisted', 'POST', '/api/a-route-added-tomorrow', false],
    ];
    expect([...new Set(one.map((o) => o[0]))].sort()).toEqual(classified());
    for (const [kind, m, p, asked] of one) {
      const k = rules.kindOf(m, p, true);
      expect([p, k]).toEqual([p, { kind, label: expect.stringMatching(/^[a-z][A-Za-z ,']{8,119}$/) }]);
      if (asked) {
        expect([m, p, rules.confirmFor(m, p)]).toEqual([m, p, k]);
        expect([m, p, rules.classify(m, p)]).toEqual([m, p, { verdict: 'confirm', kind, label: k.label, path: p }]);
      } else {
        expect([m, p, rules.confirmFor(m, p)]).toEqual([m, p, null]);
        expect([m, p, rules.classify(m, p)]).toEqual([m, p, { verdict: 'ordinary', path: p, kind }]);   // no label: nothing is shown
      }
    }
  });
});

describe('every staff route that is not a plain GET has exactly one classification', () => {
  test('the sweep finds the routes (it is not vacuous)', () => {
    expect(rows.length).toBeGreaterThan(700);
    expect(rows.filter((r) => r.method !== 'GET').length).toBeGreaterThan(400);
  });

  const writes = () => rows.filter((r) => r.method !== 'GET');

  test('kinds: every route listed is live and still has the kind its rule gives it — asked about exactly when it is in ASKED_ROUTES', () => {
    const live = new Map(writes().map((r) => [at(r), r]));
    const wrong = [];
    let n = 0;
    for (const [kind, list] of Object.entries(KIND_ROUTES)) {
      for (const k of list) {
        n++;
        const row = live.get(k);
        if (!row) { wrong.push(`${k}: no such live staff route`); continue; }
        const v = verdictOf(row);
        if (v.verdict !== verdictFor(k) || v.kind !== kind) wrong.push(`${k}: listed as ${verdictFor(k)}/${kind}, is ${v.verdict}${v.kind ? '/' + v.kind : ''}`);
      }
    }
    if (wrong.length) throw new Error(`KIND_ROUTES no longer matches the rules:\n  ${wrong.join('\n  ')}\n${FIX}`);
    expect(n).toBeGreaterThan(200);
  });

  test('asked exactly when the route is in ASKED_ROUTES: every write route, whatever list it is on', () => {
    const off = [];
    let asked = 0, quiet = 0;
    for (const r of writes()) {
      const v = verdictOf(r);
      if (v.verdict === 'never') { if (v.kind !== undefined) off.push(`${at(r)}: never, with a kind`); continue; }
      const should = ASKED_KEYS.has(at(r));
      if ((v.verdict === 'confirm') !== should) off.push(`${at(r)}: ${v.verdict}/${v.kind}`);
      if (v.verdict === 'confirm' && typeof v.label !== 'string') off.push(`${at(r)}: asked about with no label`);
      if (v.kind !== undefined && !KINDS.includes(v.kind)) off.push(`${at(r)}: kind ${v.kind} is not a named kind`);
      if (v.verdict === 'confirm') asked++; else if (v.kind !== undefined) quiet++;
    }
    expect(off).toEqual([]);
    expect(asked).toBe(ASKED_ROUTES.length);
    expect(quiet).toBeGreaterThan(250);
  });

  test('every live route that a CONFIRM rule or the definitions list gives a kind is in KIND_ROUTES, once', () => {
    const listed = new Set(Object.values(KIND_ROUTES).flat());
    const extra = [];
    for (const r of writes()) {
      const v = verdictOf(r);
      if (v.kind !== undefined && v.kind !== 'unlisted' && !listed.has(at(r))) extra.push(`${at(r)} (${v.kind})`);
    }
    expect(extra).toEqual([]);   // given a kind by a rule but not in KIND_ROUTES of this file: add it there
    expect(Object.values(KIND_ROUTES).flat().length).toBe(new Set(Object.values(KIND_ROUTES).flat()).size);
  });

  test('the read list: every line names a live staff route, once, and no rule or definitions line also covers it', () => {
    const live = new Map(writes().map((r) => [at(r), r]));
    const gone = ORDINARY_ROUTES.filter((k) => !live.has(k));
    const twice = ORDINARY_ROUTES.filter((k, i) => ORDINARY_ROUTES.indexOf(k) !== i);
    const shadowed = ORDINARY_ROUTES.filter((k) => live.has(k) && !plainOrdinary(verdictOf(live.get(k))))
      .map((k) => `${k} (a rule makes it ${verdictOf(live.get(k)).verdict}${verdictOf(live.get(k)).kind ? '/' + verdictOf(live.get(k)).kind : ''})`);
    if (gone.length || twice.length || shadowed.length) {
      throw new Error(`lib/codeRunOrdinary.js is out of step with the routes:\n`
        + `  names no live staff route (take the line out): ${JSON.stringify(gone)}\n`
        + `  listed twice: ${JSON.stringify(twice)}\n`
        + `  classified twice: ${JSON.stringify(shadowed)}\n${FIX}`);
    }
    expect(Object.isFrozen(ORDINARY_ROUTES)).toBe(true);
    expect(ORDINARY_ROUTES.length).toBeGreaterThan(90);
  });

  test('the file holds one route per line, and the list is what the gate reads', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'codeRunOrdinary.js'), 'utf8');
    const lines = src.split('\n').filter((l) => /^\s*'(GET|POST|PUT|PATCH|DELETE) \//.test(l));
    expect(lines.length).toBe(ORDINARY_ROUTES.length + ordinary.DEFINITIONS.length);
    for (const l of lines) expect(l).toMatch(/^  '[A-Z]+ \/[^']*',$/);
    for (const k of ORDINARY_ROUTES) expect(k).toMatch(/^(POST|PUT|PATCH|DELETE) \//);
  });

  // THE WRITE ROUTES ON NO LIST, pinned. A sealed run calls each of these with no question. A line here is a
  // statement that someone READ the handler and the service functions it calls, and found that answering the
  // request does not add, change, move, delete or send anything at an outside host, message anyone outside staff,
  // make something an outsider can open, or give an outsider access. A NEW write route fails this test until
  // someone has read its handler and either given it a CONFIRM rule in lib/codeRunRules.js (it is an external
  // call) or added its line here (it is not). Never add a line for a route nobody read. Sorted.
  const UNLISTED_ROUTES = Object.freeze([
    'DELETE /api/comms-archive/no-transcribe/:id',
    'DELETE /api/credentials/:id',
    'DELETE /api/email-credentials/:id',
    'DELETE /api/mailboxes/:id/grants/:grantId',
    'DELETE /api/phone-lines/:id/grants/:grantId',
    'PATCH /api/cases/:id',
    'PATCH /api/documents/sync-roots/:id',
    'PATCH /api/field-defs/:id',
    'PATCH /api/mailboxes/:id/grants/:grantId',
    'PATCH /api/phone-lines/:id/grants/:grantId',
    'PATCH /api/phone-lines/admin/:id/active',
    'POST /api/cases/:id/pipeline/advance',
    'POST /api/cases/:id/pipeline/move',
    'POST /api/closed-days/preview',
    'POST /api/comms-archive/media/:id/resummarize',
    'POST /api/comms-archive/media/:id/unrestrict',
    'POST /api/comms-archive/redo',
    'POST /api/comms-eval/sample',
    'POST /api/comms-eval/signing-check',
    'POST /api/consent/import',
    'POST /api/documents/register',
    'POST /api/documents/sync-roots',
    'POST /api/documents/sync-roots/:id/sync',
    'POST /api/documents/upload-commit',
    'POST /api/dropbox/download',
    'POST /api/dropbox/list',
    'POST /api/dropbox/save-url-status',
    'POST /api/dropbox/shared-link-metadata',
    'POST /api/field-defs',
    'POST /api/field-defs/:id/deactivate',
    'POST /api/field-defs/:id/reactivate',
    'POST /api/field-defs/reconcile',
    'POST /api/followups/:id(\\d+)/reassign',
    'POST /api/gcontacts/import-links',
    'POST /api/mail/attachments/folders',
    'POST /api/mailboxes/:id/grants',
    'POST /api/mailboxes/:id/labels/snapshot',
    'POST /api/phone-lines/:id/grants',
    'POST /api/portal-access-admin/contacts/:id/force-logout',
    'POST /api/reports/draft',
    'POST /api/ui-config/versions/:id/restore',
    'POST /nextBusinessDay',
    'POST /prevBusinessDay',
    'POST /sequences/preview',
    'PUT /api/me/signatures/:id',
    'PUT /api/ui-config',
  ]);

  test('a write route on none of the lists is kind `unlisted`, not asked about — and is one of the routes pinned above, each of which is live', () => {
    const unlisted = [];
    for (const r of writes()) {
      const v = verdictOf(r);
      if (v.kind === 'unlisted') {
        unlisted.push(at(r));
        expect([at(r), v.verdict]).toEqual([at(r), 'ordinary']);
        expect(rules.kindOf(r.method === '_ALL' ? 'POST' : r.method, concreteOf(r.path).toLowerCase(), true)).toEqual({ kind: 'unlisted', label: UNLISTED });
      }
    }
    const found = [...new Set(unlisted)].sort();
    const unread = found.filter((k) => !UNLISTED_ROUTES.includes(k));
    const gone = UNLISTED_ROUTES.filter((k) => !found.includes(k));
    if (unread.length || gone.length) {
      throw new Error(`The write routes on no list are not the ones pinned in UNLISTED_ROUTES.\n`
        + `  on no list and not pinned (read the handler; an external call gets a CONFIRM rule, anything else its line): ${JSON.stringify(unread)}\n`
        + `  pinned, and no longer a live route on no list (take the line out): ${JSON.stringify(gone)}`);
    }
    expect(found).toEqual([...UNLISTED_ROUTES]);
    expect([...UNLISTED_ROUTES]).toEqual([...UNLISTED_ROUTES].sort());
    expect(UNLISTED_ROUTES.length).toBe(46);
  });

  test('never + a kind + the read list is every such route, and each is in one', () => {
    const count = { never: 0, kind: 0, read: 0 };
    let n = 0;
    for (const r of writes()) {
      n++;
      const v = verdictOf(r);
      count[v.verdict === 'never' ? 'never' : v.kind !== undefined ? 'kind' : 'read']++;
    }
    expect(count.read).toBe(ORDINARY_ROUTES.length);
    expect(count.kind).toBeGreaterThanOrEqual(Object.values(KIND_ROUTES).flat().length);
    expect(count.never + count.kind + count.read).toBe(n);
    expect(count.never).toBeGreaterThan(50);
  });
});

describe('a saved definition, and a write route nobody has listed: classified, not asked about', () => {
  test('saving a definition is its own kind, with its own label, escaped or not, and is never a line of the read list', () => {
    const DEF = 'save, change or publish an automation, template, rule or report, which can send messages or act later on its own';
    expect(DEF.length).toBeLessThanOrEqual(120);
    expect(ordinary.DEFINITIONS.length).toBeGreaterThan(80);
    expect(Object.isFrozen(ordinary.DEFINITIONS)).toBe(true);
    expect(ordinary.DEFINITIONS.filter((k) => ORDINARY_ROUTES.includes(k))).toEqual([]);
    for (const k of ['PUT /workflows/:id', 'POST /api/hooks', 'PUT /api/triggers/rules/:id', 'POST /sequences/templates/:id/steps', 'PUT /api/email-designs/:id', 'POST /workflows/:id/publish']) {
      expect([k, ordinary.DEFINITIONS.includes(k)]).toEqual([k, true]);
    }
    for (const k of ordinary.DEFINITIONS) {
      const m = k.slice(0, k.indexOf(' '));
      const p = concreteOf(k.slice(k.indexOf(' ') + 1));
      expect([k, rules.classify(m, p)]).toEqual([k, { verdict: 'ordinary', path: p.toLowerCase(), kind: 'definition' }]);
      expect([k, rules.kindOf(m, p.toLowerCase(), true)]).toEqual([k, { kind: 'definition', label: DEF }]);
      expect([k, rules.confirmFor(m, p.toLowerCase(), true)]).toEqual([k, null]);
      expect([k, ordinary.listed(m, p)]).toEqual([k, false]);
    }
    expect(rules.kindOf('PUT', '/workflows/7', false)).toEqual({ kind: 'definition', label: DEF });
    expect(rules.kindOf('PUT', '/workflows/7')).toEqual({ kind: 'definition', label: DEF });
    expect(rules.kindOf('GET', '/workflows/7', true)).toBe(null);
    for (const plain of [true, false, undefined]) expect([plain, rules.confirmFor('PUT', '/workflows/7', plain)]).toEqual([plain, null]);
    expect(ordinary.definition('PUT', '/workflows/7/8/9')).toBe(false);
    expect(ordinary.definition(null, '/workflows/7')).toBe(false);
  });

  test('a route on no list is kind unlisted, in plain words, and is not asked about; the same path by GET has no kind', () => {
    expect(rules.classify('POST', '/api/a-route-added-tomorrow')).toEqual({ verdict: 'ordinary', path: '/api/a-route-added-tomorrow', kind: 'unlisted' });
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect([m, rules.kindOf(m, '/api/a-route-added-tomorrow/7')]).toEqual([m, { kind: 'unlisted', label: UNLISTED }]);
      expect([m, rules.kindOf(m, '/api/a-route-added-tomorrow/7', true)]).toEqual([m, { kind: 'unlisted', label: UNLISTED }]);
      expect([m, rules.confirmFor(m, '/api/a-route-added-tomorrow/7'), rules.confirmFor(m, '/api/a-route-added-tomorrow/7', true)]).toEqual([m, null, null]);
    }
    expect(rules.classify('GET', '/api/a-route-added-tomorrow')).toEqual({ verdict: 'ordinary', path: '/api/a-route-added-tomorrow' });
    expect(rules.kindOf('GET', '/api/a-route-added-tomorrow')).toBeNull();
    expect(rules.confirmFor('GET', '/api/a-route-added-tomorrow')).toBeNull();
  });

  test('every line of the list is matched as the gate normalises it — and only that method, that shape', () => {
    for (const k of ORDINARY_ROUTES) {
      const [m, p] = [k.slice(0, k.indexOf(' ')), concreteOf(k.slice(k.indexOf(' ') + 1))];
      expect([k, rules.classify(m, p)]).toEqual([k, { verdict: 'ordinary', path: p.toLowerCase() }]);   // of the list: no kind
      expect([k, plainOrdinary(rules.classify(m, p.toUpperCase() + '/'))]).toEqual([k, true]);       // Express would dispatch these too
      expect([k, plainOrdinary(rules.classify(m, p + '/more')) && !ORDINARY_ROUTES.some((o) => o.startsWith(k + '/'))]).toEqual([k, false]);
    }
    expect(ordinary.listed('POST', '/api/log')).toBe(true);
    expect(ordinary.listed('post', '/api/log')).toBe(true);
    for (const [m, p] of [['PATCH', '/api/log'], ['POST', '/api/logx'], ['POST', '/api/log/7/8/9'], ['POST', '/x/api/log'], ['POST', ''],
      ['POST', null], [null, '/api/log'], [['POST'], '/api/log'], ['POST', ['/api/log']]]) {
      expect([m, p, ordinary.listed(m, p)]).toEqual([m, p, false]);
    }
  });

  test('a parameter stands for ONE segment, whatever is in it', () => {
    expect(ordinary.listed('DELETE', '/api/contact-addresses/7')).toBe(true);
    expect(ordinary.listed('DELETE', '/api/contact-addresses/a.b*c')).toBe(true);
    expect(ordinary.listed('DELETE', '/api/contact-addresses/7/8')).toBe(false);
    expect(ordinary.listed('DELETE', '/api/contact-addresses/')).toBe(false);
    expect(ordinary.listed('DELETE', '/api/contact-addresses')).toBe(false);
  });

  test('the list stays linear: the longest path a request can have is looked up in well under a tenth of a second', () => {
    const worst = ['/' + 'a/'.repeat(1020), '/api/contact-addresses/' + 'a'.repeat(2000), '/workflows/' + '7/steps/'.repeat(250), '/sequences/templates/' + 'a'.repeat(1900) + '/steps/x/y'];
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < 5; i++) for (const p of worst) for (const m of rules.METHODS) ordinary.listed(m, p);
    expect(Number(process.hrtime.bigint() - t0) / 1e6).toBeLessThan(100);
  });
});

describe('the order: never, then CONFIRM, then the ordinary list', () => {
  afterEach(() => { jest.dontMock('../lib/codeRunOrdinary'); jest.resetModules(); });

  // The list is stood in for here (the module under test is lib/codeRunRules.js): one that says yes to everything.
  function rulesWithAList(listed) {
    let r;
    jest.isolateModules(() => {
      jest.doMock('../lib/codeRunOrdinary', () => ({ ...jest.requireActual('../lib/codeRunOrdinary'), ORDINARY: Object.freeze([]), listed }));
      r = require('../lib/codeRunRules');
    });
    return r;
  }

  test('a CONFIRM rule and the definitions list win over the read list: with a list that lists everything, every route still has its own kind (and asks, if it is an asked route), and a never route is still never', () => {
    const asked = [];
    const r = rulesWithAList((m, p) => { asked.push(`${m} ${p}`); return true; });
    for (const [kind, list] of Object.entries(KIND_ROUTES)) {
      for (const k of list) {
        const m = k.startsWith('_ALL') ? 'POST' : k.slice(0, k.indexOf(' '));
        const p = concreteOf(k.slice(k.indexOf(' ') + 1));
        expect([k, r.classify(m, p).verdict, r.classify(m, p).kind]).toEqual([k, verdictFor(k), kind]);
        expect([k, r.kindOf(m, p.toLowerCase(), true)]).toEqual([k, expect.objectContaining({ kind })]);
        expect([k, r.confirmFor(m, p.toLowerCase(), true)]).toEqual([k, ASKED_KEYS.has(k) ? expect.objectContaining({ kind }) : null]);
      }
    }
    expect(asked).toEqual([]);                                                // the list was never even consulted for them
    expect(r.classify('POST', '/api/code-box/runs/7/confirm').verdict).toBe('never');
    expect(r.classify('POST', '/workflows/test-step').verdict).toBe('never');
    // and the stand-in really is in use: a write route on no rule is of the list under it (no kind), where the real list has it `unlisted`
    expect(r.classify('POST', '/api/a-route-added-tomorrow')).toEqual({ verdict: 'ordinary', path: '/api/a-route-added-tomorrow' });
    expect(r.kindOf('POST', '/api/a-route-added-tomorrow', true)).toBeNull();
    expect(asked).toEqual(['POST /api/a-route-added-tomorrow', 'POST /api/a-route-added-tomorrow']);
    expect(rules.classify('POST', '/api/a-route-added-tomorrow')).toEqual({ verdict: 'ordinary', path: '/api/a-route-added-tomorrow', kind: 'unlisted' });
  });

  test('the list is read only for a path sent with no percent-escape, and only when the caller says so', () => {
    const asked = [];
    const r = rulesWithAList((m, p) => { asked.push(p); return true; });
    expect(r.classify('POST', '/api/phone-lines/%61ll/read')).toEqual({ verdict: 'ordinary', path: '/api/phone-lines/all/read', kind: 'unlisted' });
    expect(r.kindOf('POST', '/api/phone-lines/all/read', false)).toEqual({ kind: 'unlisted', label: UNLISTED });
    for (const plain of [undefined, null, 1, 'true', {}]) expect([plain, r.kindOf('POST', '/api/phone-lines/all/read', plain)]).toEqual([plain, { kind: 'unlisted', label: UNLISTED }]);
    expect(asked).toEqual([]);                                                // not consulted at all
    expect(r.kindOf('POST', '/api/phone-lines/all/read', true)).toBeNull();
    expect(asked).toEqual(['/api/phone-lines/all/read']);
  });

  test('on the real list: the line as written is of the list; with any escape in the path it is kind unlisted; the query string is not the path', () => {
    expect(rules.classify('POST', '/api/phone-lines/all/read')).toEqual({ verdict: 'ordinary', path: '/api/phone-lines/all/read' });
    for (const p of ['/api/phone-lines/%61ll/read', '/api/phone-lines/all/re%61d', '/%61pi/phone-lines/all/read', '/api/phone-lines/7/re%61d', '/api/lo%67', '/api/log%20']) {
      expect([p, rules.classify('POST', p)]).toEqual([p, expect.objectContaining({ verdict: 'ordinary', kind: 'unlisted' })]);
    }
    for (const k of ORDINARY_ROUTES) {
      const [m, p] = [k.slice(0, k.indexOf(' ')), concreteOf(k.slice(k.indexOf(' ') + 1))];
      const escaped = p.replace(/[a-z]/, (c) => '%' + c.charCodeAt(0).toString(16));
      expect([k, escaped !== p, rules.classify(m, escaped).verdict, rules.classify(m, escaped).kind]).toEqual([k, true, 'ordinary', 'unlisted']);
    }
    // CONFIRM and never read the decoded path, as before: an escaped spelling of one is still that route
    expect(rules.classify('POST', '/api/mail/s%65nd')).toMatchObject({ verdict: 'confirm', kind: 'send' });
    expect(rules.classify('POST', '/api/code-box/r%75ns/7/confirm').verdict).toBe('never');
    // and so is an escaped spelling of a route with a kind that is not asked about
    expect(rules.classify('POST', '/api/followups/7/t%61sk')).toEqual({ verdict: 'ordinary', path: '/api/followups/7/task', kind: 'task' });
    expect(rules.classify('POST', '/scheduled-j%6fbs')).toMatchObject({ verdict: 'confirm', path: '/scheduled-jobs', kind: 'job' });
    expect(rules.classify('PUT', '/api/app-s%65ttings/x')).toEqual({ verdict: 'ordinary', path: '/api/app-settings/x', kind: 'settings' });
    expect(rules.classify('PUT', '/workfl%6fws/7')).toEqual({ verdict: 'ordinary', path: '/workflows/7', kind: 'definition' });
    // GET has no kind, escaped or not
    expect(rules.classify('GET', '/api/c%61ses/7')).toEqual({ verdict: 'ordinary', path: '/api/cases/7' });
    // the spellings that were refused outright still are
    for (const p of ['/api/log%2f', '/api/%2e%2e/log', '/api/lo%2567', '/api/log%5cx', '/api/log%00', '/api/log%0a', '/api/lo%zz']) {
      expect([p, rules.classify('POST', p)]).toEqual([p, { verdict: 'never', rule: 'path' }]);
    }
  });
});

describe('GET', () => {
  test('no plain GET route is asked about or has a kind today; a job runner registered for every method has its kind for GET too, and is not asked about', () => {
    expect(rows.filter((r) => r.method === 'GET' && (verdictOf(r).verdict === 'confirm' || verdictOf(r).kind !== undefined)).map(at)).toEqual([]);
    const all = rows.filter((r) => r.method === '_ALL').map(at);
    expect(all).toEqual(['_ALL /mailbox-ingest', '_ALL /process-jobs']);
    for (const p of ['/mailbox-ingest', '/process-jobs']) {
      for (const m of rules.METHODS) expect([m, p, rules.classify(m, p)]).toEqual([m, p, { verdict: 'ordinary', path: p, kind: 'runner' }]);
    }
  });
});

describe('the CONFIRM rules themselves', () => {
  test('every rule names at least one live staff route (no dead rule), and has a kind and a plain-words label', () => {
    const concrete = rows.flatMap((r) => (r.method === '_ALL' ? rules.METHODS : [r.method]).map((m) => `${m} ${concreteOf(r.path).toLowerCase()}`));
    for (const rule of rules.CONFIRM) {
      expect([String(rule.re), concrete.some((k) => rule.re.test(k))]).toEqual([String(rule.re), true]);
      expect(typeof rule.kind).toBe('string');
      expect(rule.label).toMatch(/^[a-z][A-Za-z ,']{8,119}$/);
      expect(rule.label.length).toBeLessThanOrEqual(120);     // code_run_confirms.label is varchar(120): a label is stored whole
    }
    expect(Object.isFrozen(rules.CONFIRM)).toBe(true);
  });

  test('no live staff route matches more than one rule, so which rule comes first decides nothing today', () => {
    const twice = [];
    let n = 0;
    for (const r of rows) {
      for (const m of (r.method === '_ALL' ? rules.METHODS : [r.method])) {
        const key = `${m} ${concreteOf(r.path).toLowerCase()}`;
        const hits = rules.CONFIRM.filter((rule) => rule.re.test(key));
        if (hits.length) n++;
        if (hits.length > 1) twice.push(`${key}: ${hits.map((h) => `${h.kind}${h.ask === true ? ' (asks)' : ''}`).join(', ')}`);
      }
    }
    expect(twice).toEqual([]);
    expect(n).toBeGreaterThan(150);
  });

  test('a never-allowed route is refused before it is ever asked to be confirmed', () => {
    for (const [m, p] of [['POST', '/api/code-box/runs/7/confirm'], ['POST', '/api/cta'], ['POST', '/internal/email/send'], ['POST', '/api/campaigns/test-send'], ['POST', '/workflows/test-step']]) {
      expect([p, rules.classify(m, p).verdict]).toEqual([p, 'never']);
    }
  });

  test('the spellings Express would dispatch to a confirm route are all confirm: case, a trailing slash', () => {
    for (const p of ['/api/mail/send', '/API/Mail/Send', '/api/mail/send/', '/Scheduled-Jobs', '/api/phone-lines/12/SMS/']) {
      expect([p, rules.classify('POST', p).verdict]).toEqual([p, 'confirm']);
    }
    expect(rules.classify('post', '/api/mail/send').verdict).toBe('confirm');
    expect(rules.classify('POST', '/api/mail/sendx')).toEqual({ verdict: 'ordinary', path: '/api/mail/sendx', kind: 'unlisted' });   // not the route, and on no list
    // a neighbour that is not the route, and is on the read list (or a GET)
    for (const [m, p] of [['GET', '/api/mail/send'], ['PATCH', '/api/tasks/7/delete'], ['POST', '/api/tasks'], ['PATCH', '/api/tasks/7'], ['PATCH', '/api/tasks/7/complete'], ['PATCH', '/api/tasks/7/reopen'], ['PATCH', '/api/tasks/7/transfer'], ['PATCH', '/api/mail/views/7'], ['POST', '/api/feature-requests/7/vote'], ['POST', '/api/issue-reports/resolve'], ['POST', '/api/log']]) {
      expect([m, p, rules.classify(m, p)]).toEqual([m, p, { verdict: 'ordinary', path: p }]);
    }
  });

  test('kind outside: the routes that write at Dropbox, Google or the archive keep their kind and are not asked about (the firm stored that account); their reading neighbours are not of the kind', () => {
    const OUTSIDE = 'add, change, move or delete something kept at an outside service such as Dropbox or Google';
    const asked = [
      '/api/dropbox/move', '/api/dropbox/rename', '/api/dropbox/delete', '/api/dropbox/upload', '/api/documents/generate',
      '/api/forms/submissions/7/pdf/file', '/api/mail/messages/7/attachments/file', '/api/gcontacts/push/7', '/api/gcontacts/sync-pending',
      '/api/gcontacts/ensure-group', '/api/comms-archive/media/7/purge',
    ];
    const FILE = 'file a document in an outside folder such as Dropbox, which can make a folder link that works for anyone who has it';
    const filing = ['/api/documents/generate', '/api/forms/submissions/7/pdf/file', '/api/mail/messages/7/attachments/file'];
    for (const p of asked) {
      expect([p, rules.classify('POST', p)]).toEqual([p, { verdict: 'ordinary', kind: 'outside', path: p }]);
      expect([p, rules.kindOf('POST', p, true)]).toEqual([p, { kind: 'outside', label: filing.includes(p) ? FILE : OUTSIDE }]);
      expect([p, rules.confirmFor('POST', p)]).toEqual([p, null]);
    }
    expect(asked.length).toBe(KIND_ROUTES.outside.length);
    // the same host, read only, or the firm's own rows: live routes, not asked about, and not this kind
    const live = new Set(rows.filter((r) => r.method !== 'GET').map((r) => at(r)));
    const quiet = [
      ['/api/dropbox/list', 'POST /api/dropbox/list'], ['/api/dropbox/download', 'POST /api/dropbox/download'],
      ['/api/dropbox/shared-link-metadata', 'POST /api/dropbox/shared-link-metadata'], ['/api/dropbox/save-url-status', 'POST /api/dropbox/save-url-status'],
      ['/api/gcontacts/import-links', 'POST /api/gcontacts/import-links'], ['/api/mail/attachments/folders', 'POST /api/mail/attachments/folders'],
      ['/api/comms-archive/media/7/unrestrict', 'POST /api/comms-archive/media/:id/unrestrict'], ['/api/documents/register', 'POST /api/documents/register'],
    ];
    for (const [p, key] of quiet) {
      expect([key, live.has(key)]).toEqual([key, true]);
      expect([p, rules.classify('POST', p)]).toEqual([p, { verdict: 'ordinary', path: p, kind: 'unlisted' }]);
    }
    // not the route: one segment more or fewer, another method
    for (const p of ['/api/dropbox/movex', '/api/dropbox/move/7', '/api/gcontacts/push', '/api/gcontacts/push/7/8', '/api/comms-archive/media/purge', '/api/forms/submissions/7/pdf']) {
      expect([p, rules.classify('POST', p).kind]).not.toEqual([p, 'outside']);
    }
    expect(rules.kindOf('GET', '/api/dropbox/move', true)).toBeNull();
    // the Google group route is of this kind and no longer a firm setting
    expect(rules.kindOf('POST', '/api/gcontacts/ensure-group', true).kind).toBe('outside');
  });

  test('the intake that opens a case is a link route (not asked about: it sends nothing anywhere), decided above the recipient rule; the other two intakes stay recipient', () => {
    const INTAKE_CASE = 'open a case from an intake, which makes its outside folder and a link to it that works for anyone who has it';
    expect(rules.classify('POST', '/api/intake/case')).toEqual({ verdict: 'ordinary', kind: 'link', path: '/api/intake/case' });
    expect(rules.kindOf('POST', '/api/intake/case', true)).toEqual({ kind: 'link', label: INTAKE_CASE });
    expect(rules.classify('POST', '/API/Intake/Case/')).toMatchObject({ verdict: 'ordinary', kind: 'link' });
    for (const p of ['/api/intake/contact', '/api/intake/petition']) expect([p, rules.classify('POST', p)]).toEqual([p, { verdict: 'ordinary', path: p, kind: 'recipient' }]);
    // exactly one rule answers for it, so no later rule can take it back
    expect(rules.CONFIRM.filter((r) => r.re.test('POST /api/intake/case')).map((r) => r.kind)).toEqual(['link']);
    expect(rules.classify('POST', '/api/intake/cases').kind).toBe('unlisted');
    // and it stands above every recipient rule, so widening the intake rule there later cannot take it back
    const idx = rules.CONFIRM.findIndex((r) => r.re.test('POST /api/intake/case'));
    expect(idx).toBeGreaterThan(-1);
    expect(idx).toBeLessThan(rules.CONFIRM.findIndex((r) => r.kind === 'recipient'));
  });

  test('confirmFor and kindOf answer only for a known method and a text path', () => {
    expect(rules.confirmFor('POST', '/api/mail/send')).toEqual({ kind: 'send', label: 'send an email' });
    expect(rules.confirmFor('POST', '/api/mail/send', true)).toEqual({ kind: 'send', label: 'send an email' });
    expect(rules.kindOf('POST', '/api/mail/send', true)).toEqual({ kind: 'send', label: 'send an email' });
    for (const [m, p] of [['OPTIONS', '/process-jobs'], ['POST', null], [['POST'], '/api/mail/send'], ['POST', ['/api/mail/send']]]) {
      expect(rules.confirmFor(m, p)).toBeNull();
      expect(rules.kindOf(m, p)).toBeNull();
    }
  });

  test('the rules stay linear: the longest path a request can have is judged in well under a tenth of a second', () => {
    const worst = [
      '/' + 'a/'.repeat(1020),
      '/api/phone-lines/' + 'a'.repeat(2000) + '/sm',
      '/scheduled-jobs/' + 'a'.repeat(1990) + '/activ',
      '/api/esign/' + '-'.repeat(2000),
      '/process-' + 'job'.repeat(600),
    ];
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < 20; i++) for (const p of worst) for (const m of rules.METHODS) rules.confirmFor(m, p);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    expect(ms).toBeLessThan(100);
  });
});
