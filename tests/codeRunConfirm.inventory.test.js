// tests/codeRunConfirm.inventory.test.js
//
// Snippet box S2c — every staff route is in ONE of three classes for a sealed
// code run (lib/codeRunRules.js classify): never, confirm, ordinary.
//
// The live route catalog (lib/routeCatalog.js, every routes/*.js mounted as
// server.js mounts them) is swept here against the three lists: RULES and
// CONFIRM in lib/codeRunRules.js, and the "no need to ask" list in
// lib/codeRunOrdinary.js.
//
// THE DEFAULT IS TO ASK, AND THAT IS WHY A NEW ROUTE DOES NOT FAIL THIS SUITE.
// A write route that is on none of the lists is confirm-class at run time
// (kind `unlisted`): the person is shown the request and asked. So a route
// another arc adds is safe the moment it exists, and making that arc's CI red
// over a list it never heard of would buy nothing. What this suite does with
// such a route is PRINT it (console.warn), so whoever runs it sees what asks
// by default; someone who has read the handler then either lists it in
// lib/codeRunOrdinary.js (it stays inside YisraCase), gives it a rule in
// CONFIRM with a label that says what it does (and its row in CONFIRM_ROUTES
// below), or a rule in RULES (never).
//
// What DOES fail here is a defect in the lists themselves:
//   - a line of the ordinary list, or a row of CONFIRM_ROUTES, that names no
//     live staff route (the route was renamed or removed: take the line out,
//     or the list drifts into fiction);
//   - a route in two classes: an ordinary-list line that a never or confirm
//     rule also covers (the rule wins at run time, so the line is a lie);
//   - a confirm or never rule that stopped matching the route it was written
//     for, and a CONFIRM rule that matches no live route at all.
//
// HOW A ROUTE WAS CLASSIFIED `confirm` (the handler was traced into its
// service, never judged by its name): as a direct result of the request, in
// its ordinary course, it
//   (a) sends an email, a text or another message to a person the request
//       names (or a record it names names) — a client, a signer, a staff
//       member, IT;
//   (b) starts, enrols, resumes, replays or queues an automation that can do
//       (a): a workflow, a sequence, a scheduled job, a hook, a trigger, a
//       bulk send, the job runners themselves, and the SQL console (a
//       statement can queue any of them);
//   (c) makes a link or access for someone outside, or makes or changes
//       something people outside can see or reach: a share or upload link,
//       portal access, a public page, redirect, portal card, booking view,
//       form, video, address on a firm host, brand, action link, public file;
//   (d) sends a document for signature or messages its signer;
//   (e) makes, changes, reopens or hands over a task whose assignee is then
//       emailed or texted;
//   (f) changes who or where later messages go: a contact's email or phone,
//       a contact's link to a case, a sender, mailbox, phone line or stored
//       login (kind `sender`), a firm setting.
//
// WHAT `ordinary` STILL INCLUDES, so that nobody reads more into it (the
// header of lib/codeRunOrdinary.js says what a line there claims; the whole
// list was read against it on 2026-12-27):
//   - a write that records a domain event (a case, contact, appointment,
//     document or form changed). The firm's own trigger rules may answer
//     such an event with an automation; whom that reaches is the rule's
//     choice, not the request's;
//   - a contact's booking link (not a secret: CLAUDE.md), read or made.
// SAVING A DEFINITION (a workflow, sequence, hook, trigger rule, ingest rule,
// template, email design, e-sign template, report or shared value) is NOT
// ordinary: it is asked about, kind `definition` (owner's ruling 2026-12-27).
// Those are named in ref/MCP_OAUTH_DESIGN.md §13.4 ("What stays ordinary").
//
// GET: a plain GET route that sends something would be a finding of its own;
// none exists today (asserted below). The two `router.all` job runners answer
// a GET as they answer a POST, and are `confirm` for every method.

'use strict';

process.env.JWT_SECRET = 'code-run-inventory-test-secret';
process.env.JWT_VERSION = '1';

const catalog = require('../lib/routeCatalog');
const rules = require('../lib/codeRunRules');

const STAFF = new Set(['staff', 'staff:can', 'su']);

// `METHOD /registered/path`, by the kind its rule carries.
const CONFIRM_ROUTES = Object.freeze({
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
    'POST /api/dropbox/create-folder', 'POST /internal/dropbox/create-folder', 'POST /api/documents/relink',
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
    'POST /api/issue-reports/:id/respond',
  ],
  task: [
    'POST /api/followups/:id(\\d+)/flag', 'POST /api/followups/:id(\\d+)/task', 'POST /api/followups/report', 'POST /api/tasks',
    'PATCH /api/tasks/:id(\\d+)', 'PATCH /api/tasks/:id(\\d+)/complete', 'PATCH /api/tasks/:id(\\d+)/reopen', 'PATCH /api/tasks/:id(\\d+)/transfer',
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
    'POST /api/contacts', 'POST /api/intake/contact', 'POST /api/intake/case', 'POST /api/intake/petition',
  ],
  sender: [
    'POST /api/credentials', 'PUT /api/credentials/:id', 'POST /api/credentials/:id/revoke', 'POST /api/email-credentials', 'PUT /api/email-credentials/:id',
    'POST /api/mailboxes', 'PATCH /api/mailboxes/:id', 'POST /api/phone-lines/admin', 'PUT /api/phone-lines/admin/:id',
  ],
  settings: [
    'POST /api/app-settings', 'PUT /api/app-settings/:key', 'POST /api/app-settings/:key/restore', 'PUT /api/closed-days', 'POST /api/gcontacts/ensure-group',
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
const FIX = 'Fix it in lib/codeRunOrdinary.js (no need to ask), or in lib/codeRunRules.js CONFIRM (ask, with a label) or RULES (never) — and CONFIRM_ROUTES in this file.';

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
  expect([at(row), [...new Set(all.map((v) => v.verdict))].length]).toEqual([at(row), 1]);
  return all[0];
}

describe('every staff route that is not a plain GET is in exactly one class', () => {
  test('the sweep finds the routes (it is not vacuous)', () => {
    expect(rows.length).toBeGreaterThan(700);
    expect(rows.filter((r) => r.method !== 'GET').length).toBeGreaterThan(400);
  });

  const writes = () => rows.filter((r) => r.method !== 'GET');

  test('confirm: every route listed is live and is still asked about under the kind its rule gives it', () => {
    const live = new Map(writes().map((r) => [at(r), r]));
    const wrong = [];
    for (const [kind, list] of Object.entries(CONFIRM_ROUTES)) {
      for (const k of list) {
        const row = live.get(k);
        if (!row) { wrong.push(`${k}: no such live staff route`); continue; }
        const v = verdictOf(row);
        if (v.verdict !== 'confirm' || v.kind !== kind) wrong.push(`${k}: listed as confirm/${kind}, is ${v.verdict}${v.kind ? '/' + v.kind : ''}`);
      }
    }
    if (wrong.length) throw new Error(`CONFIRM_ROUTES no longer matches the rules:\n  ${wrong.join('\n  ')}\n${FIX}`);
  });

  test('a live route that a CONFIRM rule catches without being in CONFIRM_ROUTES is printed, not failed (it asks: the safe side)', () => {
    const listed = new Set(Object.values(CONFIRM_ROUTES).flat());
    const extra = [];
    for (const r of writes()) {
      const v = verdictOf(r);
      if (v.verdict === 'confirm' && v.kind !== 'unlisted' && !listed.has(at(r))) extra.push(`${at(r)} (${v.kind})`);
    }
    // eslint-disable-next-line no-console
    if (extra.length) console.warn(`[sealed code runs] caught by a CONFIRM rule but not in CONFIRM_ROUTES of this file — add them there:\n  ${extra.join('\n  ')}`);
    expect(Object.values(CONFIRM_ROUTES).flat().length).toBe(new Set(Object.values(CONFIRM_ROUTES).flat()).size);
  });

  test('ordinary: every line of the list names a live staff route, once, and no rule also covers it', () => {
    const live = new Map(writes().map((r) => [at(r), r]));
    const gone = ORDINARY_ROUTES.filter((k) => !live.has(k));
    const twice = ORDINARY_ROUTES.filter((k, i) => ORDINARY_ROUTES.indexOf(k) !== i);
    const shadowed = ORDINARY_ROUTES.filter((k) => live.has(k) && verdictOf(live.get(k)).verdict !== 'ordinary')
      .map((k) => `${k} (a rule makes it ${verdictOf(live.get(k)).verdict})`);
    if (gone.length || twice.length || shadowed.length) {
      throw new Error(`lib/codeRunOrdinary.js is out of step with the routes:\n`
        + `  names no live staff route (take the line out): ${JSON.stringify(gone)}\n`
        + `  listed twice: ${JSON.stringify(twice)}\n`
        + `  in two classes: ${JSON.stringify(shadowed)}\n${FIX}`);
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

  test('a write route on none of the lists is asked about, with the generic label — printed here, never a failure', () => {
    const unlisted = [];
    for (const r of writes()) {
      const v = verdictOf(r);
      if (v.verdict === 'confirm' && v.kind === 'unlisted') {
        unlisted.push(at(r));
        expect(v.label).toBe(UNLISTED);
      }
    }
    if (unlisted.length) {
      // eslint-disable-next-line no-console
      console.warn(`[sealed code runs] ${unlisted.length} staff write route(s) are on no list, so a sealed run asks its user before each call to them:\n  `
        + `${unlisted.sort().join('\n  ')}\nNot a failure. To stop one asking, read its handler; then: ${FIX}`);
    }
    expect(Array.isArray(unlisted)).toBe(true);
  });

  test('never + confirm + ordinary is every such route, and each is in one', () => {
    const count = { never: 0, confirm: 0, ordinary: 0 };
    let n = 0;
    for (const r of writes()) {
      n++;
      count[verdictOf(r).verdict]++;
    }
    expect(count.ordinary).toBe(ORDINARY_ROUTES.length);
    expect(count.confirm).toBeGreaterThanOrEqual(Object.values(CONFIRM_ROUTES).flat().length);
    expect(count.never + count.confirm + count.ordinary).toBe(n);
    expect(count.never).toBeGreaterThan(50);
  });
});

describe('the default: a write route nobody has listed asks', () => {
  test('saving a definition is asked about under its own label, escaped or not, and never rides the ordinary list', () => {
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
      expect([k, rules.classify(m, p)]).toEqual([k, { verdict: 'confirm', kind: 'definition', label: DEF, path: p.toLowerCase() }]);
      expect([k, ordinary.listed(m, p)]).toEqual([k, false]);
    }
    expect(rules.confirmFor('PUT', '/workflows/7', false)).toEqual({ kind: 'definition', label: DEF });
    expect(rules.confirmFor('PUT', '/workflows/7')).toEqual({ kind: 'definition', label: DEF });
    expect(rules.confirmFor('GET', '/workflows/7', true)).toBe(null);
    expect(ordinary.definition('PUT', '/workflows/7/8/9')).toBe(false);
    expect(ordinary.definition(null, '/workflows/7')).toBe(false);
  });

  test('a route on no list is confirm-class, kind unlisted, in plain words; the same path by GET is not', () => {
    expect(rules.classify('POST', '/api/a-route-added-tomorrow')).toEqual({ verdict: 'confirm', kind: 'unlisted', label: UNLISTED, path: '/api/a-route-added-tomorrow' });
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) expect([m, rules.confirmFor(m, '/api/a-route-added-tomorrow/7')]).toEqual([m, { kind: 'unlisted', label: UNLISTED }]);
    expect(rules.classify('GET', '/api/a-route-added-tomorrow')).toEqual({ verdict: 'ordinary', path: '/api/a-route-added-tomorrow' });
    expect(rules.confirmFor('GET', '/api/a-route-added-tomorrow')).toBeNull();
  });

  test('every line of the list is matched as the gate normalises it — and only that method, that shape', () => {
    for (const k of ORDINARY_ROUTES) {
      const [m, p] = [k.slice(0, k.indexOf(' ')), concreteOf(k.slice(k.indexOf(' ') + 1))];
      expect([k, rules.classify(m, p).verdict]).toEqual([k, 'ordinary']);
      expect([k, rules.classify(m, p.toUpperCase() + '/').verdict]).toEqual([k, 'ordinary']);       // Express would dispatch these too
      expect([k, rules.classify(m, p + '/more').verdict === 'ordinary' && !ORDINARY_ROUTES.some((o) => o.startsWith(k + '/'))]).toEqual([k, false]);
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

  test('a CONFIRM rule wins over the list: with a list that lists everything, every confirm route still asks under its own kind, and a never route is still never', () => {
    const asked = [];
    const r = rulesWithAList((m, p) => { asked.push(`${m} ${p}`); return true; });
    for (const [kind, list] of Object.entries(CONFIRM_ROUTES)) {
      for (const k of list) {
        const m = k.startsWith('_ALL') ? 'POST' : k.slice(0, k.indexOf(' '));
        const p = concreteOf(k.slice(k.indexOf(' ') + 1));
        expect([k, r.classify(m, p).verdict, r.classify(m, p).kind]).toEqual([k, 'confirm', kind]);
        expect([k, r.confirmFor(m, p.toLowerCase(), true)]).toEqual([k, expect.objectContaining({ kind })]);
      }
    }
    expect(asked).toEqual([]);                                                // the list was never even consulted for them
    expect(r.classify('POST', '/api/code-box/runs/7/confirm').verdict).toBe('never');
    expect(r.classify('POST', '/workflows/test-step').verdict).toBe('never');
    // and the stand-in really is in use: a write route on no rule is ordinary under it, where the real list asks
    expect(r.classify('POST', '/api/a-route-added-tomorrow')).toEqual({ verdict: 'ordinary', path: '/api/a-route-added-tomorrow' });
    expect(r.confirmFor('POST', '/api/a-route-added-tomorrow', true)).toBeNull();
    expect(asked).toEqual(['POST /api/a-route-added-tomorrow', 'POST /api/a-route-added-tomorrow']);
    expect(rules.classify('POST', '/api/a-route-added-tomorrow').verdict).toBe('confirm');
  });

  test('the list is read only for a path sent with no percent-escape, and only when the caller says so', () => {
    const asked = [];
    const r = rulesWithAList((m, p) => { asked.push(p); return true; });
    expect(r.classify('POST', '/api/phone-lines/%61ll/read')).toEqual({ verdict: 'confirm', kind: 'unlisted', label: UNLISTED, path: '/api/phone-lines/all/read' });
    expect(r.confirmFor('POST', '/api/phone-lines/all/read', false)).toEqual({ kind: 'unlisted', label: UNLISTED });
    for (const plain of [undefined, null, 1, 'true', {}]) expect([plain, r.confirmFor('POST', '/api/phone-lines/all/read', plain)]).toEqual([plain, { kind: 'unlisted', label: UNLISTED }]);
    expect(asked).toEqual([]);                                                // not consulted at all
    expect(r.confirmFor('POST', '/api/phone-lines/all/read', true)).toBeNull();
    expect(asked).toEqual(['/api/phone-lines/all/read']);
  });

  test('on the real list: the line as written is ordinary; any escape in the path asks; the query string is not the path', () => {
    expect(rules.classify('POST', '/api/phone-lines/all/read').verdict).toBe('ordinary');
    for (const p of ['/api/phone-lines/%61ll/read', '/api/phone-lines/all/re%61d', '/%61pi/phone-lines/all/read', '/api/phone-lines/7/re%61d', '/api/lo%67', '/api/log%20']) {
      expect([p, rules.classify('POST', p)]).toEqual([p, expect.objectContaining({ verdict: 'confirm', kind: 'unlisted' })]);
    }
    for (const k of ORDINARY_ROUTES) {
      const [m, p] = [k.slice(0, k.indexOf(' ')), concreteOf(k.slice(k.indexOf(' ') + 1))];
      const escaped = p.replace(/[a-z]/, (c) => '%' + c.charCodeAt(0).toString(16));
      expect([k, escaped !== p, rules.classify(m, escaped).verdict, rules.classify(m, escaped).kind]).toEqual([k, true, 'confirm', 'unlisted']);
    }
    // CONFIRM and never read the decoded path, as before: an escaped spelling of one is still that route
    expect(rules.classify('POST', '/api/mail/s%65nd')).toMatchObject({ verdict: 'confirm', kind: 'send' });
    expect(rules.classify('POST', '/api/code-box/r%75ns/7/confirm').verdict).toBe('never');
    // GET is not asked about, escaped or not
    expect(rules.classify('GET', '/api/c%61ses/7').verdict).toBe('ordinary');
    // the spellings that were refused outright still are
    for (const p of ['/api/log%2f', '/api/%2e%2e/log', '/api/lo%2567', '/api/log%5cx', '/api/log%00', '/api/log%0a', '/api/lo%zz']) {
      expect([p, rules.classify('POST', p)]).toEqual([p, { verdict: 'never', rule: 'path' }]);
    }
  });
});

describe('GET', () => {
  test('no plain GET route is confirm-class today; a job runner registered for every method is, for GET too', () => {
    expect(rows.filter((r) => r.method === 'GET' && verdictOf(r).verdict === 'confirm').map(at)).toEqual([]);
    const all = rows.filter((r) => r.method === '_ALL').map(at);
    expect(all).toEqual(['_ALL /mailbox-ingest', '_ALL /process-jobs']);
    for (const p of ['/mailbox-ingest', '/process-jobs']) {
      for (const m of rules.METHODS) expect([m, p, rules.classify(m, p).verdict]).toEqual([m, p, 'confirm']);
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

  test('a never-allowed route is refused before it is ever asked to be confirmed', () => {
    for (const [m, p] of [['POST', '/api/code-box/runs/7/confirm'], ['POST', '/api/cta'], ['POST', '/internal/email/send'], ['POST', '/api/campaigns/test-send'], ['POST', '/workflows/test-step']]) {
      expect([p, rules.classify(m, p).verdict]).toEqual([p, 'never']);
    }
  });

  test('the spellings Express would dispatch to a confirm route are all confirm: case, a trailing slash', () => {
    for (const p of ['/api/mail/send', '/API/Mail/Send', '/api/mail/send/', '/Api/Tasks', '/workflows/12/START/']) {
      expect([p, rules.classify('POST', p).verdict]).toEqual([p, 'confirm']);
    }
    expect(rules.classify('post', '/api/mail/send').verdict).toBe('confirm');
    expect(rules.classify('POST', '/api/mail/sendx')).toMatchObject({ verdict: 'confirm', kind: 'unlisted' });   // not the route, and on no list
    // a neighbour that is not the route, and is on the ordinary list (or a GET)
    for (const [m, p] of [['GET', '/api/mail/send'], ['PATCH', '/api/tasks/7/delete'], ['PATCH', '/api/mail/views/7'], ['POST', '/api/feature-requests/7/vote'], ['POST', '/api/issue-reports/resolve'], ['POST', '/api/log']]) {
      expect([m, p, rules.classify(m, p).verdict]).toEqual([m, p, 'ordinary']);
    }
  });

  test('confirmFor answers only for a known method and a text path', () => {
    expect(rules.confirmFor('POST', '/api/mail/send')).toEqual({ kind: 'send', label: 'send an email' });
    expect(rules.confirmFor('POST', '/api/mail/send', true)).toEqual({ kind: 'send', label: 'send an email' });
    for (const [m, p] of [['OPTIONS', '/process-jobs'], ['POST', null], [['POST'], '/api/mail/send'], ['POST', ['/api/mail/send']]]) {
      expect(rules.confirmFor(m, p)).toBeNull();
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
