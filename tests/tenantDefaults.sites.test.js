// tests/tenantDefaults.sites.test.js
//
// Tenancy T8d-1: the sites that carried a 4LSG literal as their last resort.
//
// Part 1 — BEHAVIOUR, for every site an export or a route reaches without a
// world of fixtures. Each runs four ways, with the setting MISSING (no env, no
// row — jest reads no database):
//   one tenant, no ambient        → 4LSG's literal, pinned here literally
//   one tenant, implicit ambient  → the same
//   two tenants, implicit ambient → the same
//   two tenants, tenant 2 ambient → the site's fail-closed result, and the
//                                   literal NOWHERE in what came out or went out
// The order is fixed by the registry: a second tenant cannot be un-registered,
// so the one-tenant runs come first, in this file's one module registry.
//
// Part 2 — SOURCE PINS, for the sites this file does not drive (they sit deep
// inside a job or a send with a dozen collaborators): the exact guarded
// expression, literal and all, with its count. Their behaviour is the
// helper's (tests/tenantDefaults.test.js) by composition — NOT proven per
// site here; the T8d-1 report lists them.
//
// Outbound calls are mocks (the People/Calendar/AI credential builder, the
// tracking probe); nothing leaves the process. Every wait is jest's default.
'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');

for (const k of ['APP_URL', 'AUTO_EMAIL', 'IT_EMAIL', 'FIRM_EMAIL', 'EMAIL_DOMAINS', 'EMAIL_DOMAIN', 'FIRM_LOGO', 'FIRM_PHONE', 'FIRM_URL']) delete process.env[k];

const mockBuildHeaders = jest.fn(async () => { const e = new Error('stop here'); e.code = 'TEST_STOP'; throw e; });
jest.mock('../lib/credentialInjection', () => ({ ...jest.requireActual('../lib/credentialInjection'), buildHeadersForCredential: (...a) => mockBuildHeaders(...a) }));
const mockProbe = jest.fn(async () => ({ status: 200 }));
jest.mock('../lib/trackingDomainCheck', () => ({ ...jest.requireActual('../lib/trackingDomainCheck'), probe: (...a) => mockProbe(...a), verdictFor: () => null }));

const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');

const A = tenant.implicit();
let B = null;                                     // registered in the last describe
const MISSING = expect.objectContaining({ code: 'TENANT_SETTING_MISSING', tenantId: 2 });
// Everything of 4LSG's that a changed site could let through.
const LEAK = /4lsg|legalsolutions|Legal Solutions|Sandweiss|iili\.io|559-2400/i;
const noLeak = (v) => expect(typeof v === 'string' ? v : JSON.stringify(v, (k, x) => (x instanceof Set ? [...x] : x))).not.toMatch(LEAK);

// A db with no settings rows; `fail` makes every read throw.
const emptyDb = (fail) => ({ query: jest.fn(async () => { if (fail) throw new Error('db down'); return [[]]; }) });

let server; let base; let ambient = null;
beforeAll((done) => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  firmConfig._test({ resetCache: true });
  const app = express();
  app.use((req, res, next) => { req.db = emptyDb(); return ambient ? tenant.run(ambient, next) : next(); });
  app.use(require('../routes/api.redirects'));
  app.use(require('../routes/taskActions'));
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => {
  jest.restoreAllMocks();
  if (server.closeAllConnections) server.closeAllConnections();
  server.close(done);
});
const page = async (p) => { const r = await fetch(base + p, { redirect: 'manual' }); return { status: r.status, html: await r.text() }; };

// ── the sites ───────────────────────────────────────────────────────────────
// run(): what the site gives; implicit: the pinned tenant-1 value (a function
// receives the result); other: 'throws' | a function that checks the result.
const SITES = [
  {
    name: 'firmConfig.publicUrl (link)',
    run: () => firmConfig.publicUrl(),
    implicit: 'https://app.4lsg.com', other: 'throws',
  },
  {
    name: 'deepLinks.automationLink (link)',
    run: () => require('../lib/deepLinks').automationLink('workflow_execution', 5),
    implicit: 'https://app.4lsg.com/?open=tabMore~moreAutomations~workflows~5~execution',
    other: (v) => expect(v).toBeNull(),
  },
  {
    name: 'shellLinks.caseLink with no base (link)',
    run: () => require('../lib/shellLinks').caseLink(undefined, 'ABC12345'),
    implicit: 'https://app.4lsg.com/?files=cABC12345&open=file:0', other: 'throws',
  },
  {
    name: 'shellLinks.contactLink with a null base (link)',
    run: () => require('../lib/shellLinks').contactLink(null, 42),
    implicit: 'https://app.4lsg.com/?files=p42&open=file:0', other: 'throws',
  },
  {
    name: 'docsEmail.firmContact (send + link)',
    run: () => require('../lib/docsEmail').firmContact(),
    implicit: { email: 'DOCS@4LSG.COM', base: 'https://app.4lsg.com', brand_id: null, unread: false },
    other: (v) => expect(v).toEqual({ email: '', base: '', brand_id: null, unread: false }),
  },
  {
    name: 'taskService.getFromEmail (send)',
    run: () => require('../services/taskService').getFromEmail(emptyDb()),
    implicit: 'automations@4lsg.com', other: (v) => expect(v).toBeNull(),
  },
  {
    name: 'taskService.getFromEmail, settings unreadable (send)',
    run: () => require('../services/taskService').getFromEmail(emptyDb(true)),
    implicit: 'automations@4lsg.com', other: (v) => expect(v).toBeNull(),
  },
  {
    name: 'emailAttachmentFilingService.appUrl (link)',
    run: () => require('../services/emailAttachmentFilingService').appUrl(),
    implicit: 'https://app.4lsg.com', other: 'throws',
  },
  {
    name: 'eventService.buildEventDigestEmail (link)',
    run: () => require('../services/eventService').buildEventDigestEmail('Pat', [{ dateName: 'Monday', events: [
      { event_id: 1, event_title: 'Hearing', event_link_type: 'case', event_link_id: 'ABC12345', case_id: 'ABC12345', case_number: '25-12345' },
    ] }], {}),
    implicit: (html) => expect(html).toContain('href="https://app.4lsg.com/?files=cABC12345&amp;open=file:0"'),
    other: 'throws',
  },
  {
    name: 'api.keyRenewalRequests requestLink (link)',
    run: () => require('../routes/api.keyRenewalRequests')._test.requestLink(7),
    implicit: 'https://app.4lsg.com/?open=tabPanel~adminReadonlyKeys~renew-7', other: 'throws',
  },
  {
    name: 'emailIngestService.firmDomains (matcher)',
    run: () => {
      const svc = require('../services/emailIngestService');
      const d = svc.firmDomains();
      return { domains: [...d], direction: svc.inferDirection('someone@4lsg.com', d), firmToFirm: svc.isFirmToFirm(['a@4lsg.com', 'b@4lsg.com'], d) };
    },
    implicit: { domains: ['4lsg.com'], direction: 'outgoing', firmToFirm: true },
    // tenant 2: 4LSG's domain is nobody's own — an address on it is an outside address
    other: (v) => expect(v).toEqual({ domains: [], direction: 'incoming', firmToFirm: false }),
    leakCheck: (v) => noLeak(v.domains),
  },
  {
    name: 'mailReadService.firmAddressPattern (matcher)',
    run: () => require('../services/mailbox/mailReadService').firmAddressPattern(),
    implicit: '@([^@]*[.])?(4lsg\\.com)$',
    other: (v) => { expect(v).toBe('@([^@]*[.])?()$'); expect(new RegExp(v).test('someone@4lsg.com')).toBe(false); },
  },
  {
    name: 'gcalService._resolveTarget (credential)',
    run: () => require('../services/gcalService')._resolveTarget(emptyDb()),
    implicit: { credentialId: 11, calendarId: 'primary' }, other: 'throws',
  },
  {
    name: 'gcalService._resolveTarget, settings unreadable (credential)',
    run: () => require('../services/gcalService')._resolveTarget(emptyDb(true)),
    implicit: { credentialId: 11, calendarId: 'primary' }, other: 'throws',
  },
  {
    name: 'gContactsService._resolveConfig (credential)',
    run: () => require('../services/gContactsService')._resolveConfig(emptyDb()),
    implicit: { credentialId: 11, groupResourceName: null, excludeDomains: ['4lsg.com'] }, other: 'throws',
  },
  {
    name: 'gContactsService._resolveConfig with its own credential (matcher)',
    run: () => require('../services/gContactsService')._resolveConfig(emptyDb(), { credentialId: 99 }),
    implicit: { credentialId: 99, groupResourceName: null, excludeDomains: ['4lsg.com'] },
    other: (v) => expect(v).toEqual({ credentialId: 99, groupResourceName: null, excludeDomains: [] }),
  },
  {
    name: 'esignPrefillService attorney.name (document)',
    run: () => require('../services/esignPrefillService').RESOLVERS['attorney.name']({}),
    implicit: 'Stuart Sandweiss', other: (v) => expect(v).toBe(''),
  },
  {
    name: 'esignPrefillService firm.name (document)',
    run: () => require('../services/esignPrefillService').RESOLVERS['firm.name']({}),
    implicit: 'Legal Solutions Group', other: (v) => expect(v).toBe(''),
  },
  {
    name: 'tracking_domain_check default probe (outbound)',
    run: async () => {
      mockProbe.mockClear();
      const out = await require('../lib/internal_functions/trackingCheck').tracking_domain_check({}, emptyDb());
      return { probed: mockProbe.mock.calls.map((c) => c[0]), healthy: out.output.healthy };
    },
    implicit: { probed: ['https://r.news.4lsg.com/favicon.ico'], healthy: true },
    other: 'throws',
    after: () => expect(mockProbe).not.toHaveBeenCalled(),          // tenant 2: nothing was probed
  },
  {
    name: 'aiService.call credential (outbound)',
    run: async () => {
      mockBuildHeaders.mockClear();
      let err = null; let out = null;
      try { out = await require('../services/aiService').call(emptyDb(), { inlineSystem: 'sys', userInput: 'hi', model: 'test-model', max_tokens: 16 }); } catch (e) { err = e; }
      return { ids: mockBuildHeaders.mock.calls.map((c) => c[1]), code: err ? err.code : null, out };
    },
    implicit: (v) => expect({ ids: v.ids, code: v.code }).toEqual({ ids: [12], code: 'TEST_STOP' }),
    // tenant 2: no credential is looked up at all, and the caller gets the documented no_auth answer — not a throw
    other: (v) => expect(v).toEqual({ ids: [], code: null, out: { ok: false, error: 'no_auth', callId: null } }),
  },
  {
    name: 'aiService.converse credential (outbound)',
    run: async () => {
      mockBuildHeaders.mockClear();
      let err = null; let out = null;
      try { out = await require('../services/aiService').converse(emptyDb(), { messages: [{ role: 'user', content: 'hi' }], model: 'test-model', max_tokens: 16 }); } catch (e) { err = e; }
      return { ids: mockBuildHeaders.mock.calls.map((c) => c[1]), code: err ? err.code : null, out };
    },
    implicit: (v) => expect({ ids: v.ids, code: v.code }).toEqual({ ids: [12], code: 'TEST_STOP' }),
    other: (v) => expect(v).toEqual({ ids: [], code: null, out: { ok: false, error: 'no_auth', callId: null } }),
  },
  {
    name: 'the dead short-link page (public page)',
    run: async () => (await page('/r/gone-link')).html,
    implicit: (html) => {
      expect(html).toContain('    <img class="logo" src="https://iili.io/Jy2nXHv.md.png" alt="Legal Solutions Group">\n');
      expect(html).toContain([
        '      <p class="footer-note">',
        '        Questions? Call our office at <a href="tel:2485592400">(248) 559-2400</a>',
        '        or email <a href="mailto:info@4lsg.com">info@4lsg.com</a>.',
        '      </p>',
      ].join('\n'));
    },
    other: (html) => {
      expect(html).toContain('<h1>This link is no longer available</h1>');
      expect(html).not.toContain('<img');
      expect(html).not.toContain('Questions?');
      expect(html).not.toContain('footer-note">');
    },
  },
  {
    name: 'the task action page shell (public page)',
    run: async () => (await page('/t/NoSuchToken1234567890')).html,
    implicit: (html) => expect(html).toContain('YisraCase task action page. <a href="https://app.4lsg.com" style="color:#4f46e5">Log in</a> for full task management.'),
    other: (html) => { expect(html).toContain('YisraCase task action page. Log in for full task management.'); expect(html).not.toContain('<a href="null"'); },
  },
];

async function attempt(site) {
  try { return { value: await site.run() }; } catch (error) { return { error }; }
}
async function expectImplicit(site) {
  const r = await attempt(site);
  expect([site.name, r.error ? `${r.error.code || ''} ${r.error.message}` : null]).toEqual([site.name, null]);
  if (typeof site.implicit === 'function') site.implicit(r.value); else expect(r.value).toEqual(site.implicit);
}

describe('one tenant, the setting missing: 4LSG\'s literal, as before', () => {
  beforeAll(() => { expect(tenant.all()).toHaveLength(1); });
  for (const site of SITES) {
    test(`${site.name} — no ambient`, async () => { ambient = null; await expectImplicit(site); });
    test(`${site.name} — the implicit tenant ambient`, async () => { ambient = A; await tenant.run(A, () => expectImplicit(site)); });
  }
});

describe('two tenants, the setting missing', () => {
  beforeAll(() => { B = tenant._test({ add: { id: 2, slug: 'tenant-two' } }); });
  for (const site of SITES) {
    test(`${site.name} — the implicit tenant still gets its literal`, async () => { ambient = A; await tenant.run(A, () => expectImplicit(site)); });
    test(`${site.name} — tenant 2 gets nothing of 4LSG's, and the site fails closed`, async () => {
      ambient = B;
      const r = await tenant.run(B, () => attempt(site));
      if (site.other === 'throws') {
        expect([site.name, r.error]).toEqual([site.name, MISSING]);
        noLeak(`${r.error.message} ${r.error.stack}`.replace(/\(\/.*?\)/g, ''));
      } else {
        expect([site.name, r.error ? `${r.error.code || ''} ${r.error.message}` : null]).toEqual([site.name, null]);
        site.other(r.value);
        (site.leakCheck || noLeak)(r.value);
      }
      if (site.after) site.after();
    });
  }

  test('the matchers\' one-per-process memo never hands tenant 1\'s default to tenant 2, in either order', () => {
    const svc = require('../services/emailIngestService');
    for (let i = 0; i < 3; i += 1) {
      expect([...tenant.run(A, () => svc.firmDomains())]).toEqual(['4lsg.com']);
      expect([...tenant.run(B, () => svc.firmDomains())]).toEqual([]);
    }
    // a caller that adds to what it was given cannot poison the next tenant-2 read
    tenant.run(B, () => svc.firmDomains()).add('planted.example.test');
    expect([...tenant.run(B, () => svc.firmDomains())]).toEqual([]);
  });

  test('tenant 2 with its OWN settings gets them (the helper is only the last resort)', async () => {
    firmConfig._test({ tenant: B, db: { query: async () => [[
      { key: 'app_url', value: 'https://app.two.example.test/' }, { key: 'email_domains', value: 'two.example.test' }, { key: 'firm_name', value: 'Two LLP' },
      { key: 'fe-firm_logo_url', value: 'https://two.example.test/logo.png' },
    ]] } });
    await tenant.run(B, () => firmConfig.prime());
    // the dead short-link page: its own logo, and its own firm name as the alt text (the literal's guard is named
    // for what it is, not 'firm_name' — a PINS row below: the warn-once set makes a behavioural check of that vacuous here)
    ambient = B;
    expect((await page('/r/gone-link')).html).toContain('    <img class="logo" src="https://two.example.test/logo.png" alt="Two LLP">\n');
    tenant.run(B, () => {
      expect(firmConfig.publicUrl()).toBe('https://app.two.example.test');
      expect(require('../lib/deepLinks').automationLink('scheduled_job', 9)).toBe('https://app.two.example.test/?open=tabMore~moreAutomations~scheduledJobs~9');
      expect([...require('../services/emailIngestService').firmDomains()]).toEqual(['two.example.test']);
      expect(require('../services/esignPrefillService').RESOLVERS['firm.name']({})).toBe('Two LLP');
    });
    expect([...tenant.run(A, () => require('../services/emailIngestService').firmDomains())]).toEqual(['4lsg.com']);
  });

  test('the implicit tenant with a firm_name set: the dead-link logo\'s alt text is still the literal, as it always was', async () => {
    firmConfig._test({ tenant: A, db: { query: async () => [[{ key: 'firm_name', value: 'Another Name PLLC' }]] } });
    await tenant.run(A, () => firmConfig.prime());
    expect(tenant.run(A, () => firmConfig.cfg('firm_name'))).toBe('Another Name PLLC');
    ambient = A;
    expect((await page('/r/gone-link')).html).toContain('    <img class="logo" src="https://iili.io/Jy2nXHv.md.png" alt="Legal Solutions Group">\n');
  });
});

// ── Part 2: source pins ─────────────────────────────────────────────────────
// [file, guard, literal as written, what, count]
const Q = (s) => `'${s}'`;
const PINS = [
  ['lib/job_executor.js', 'implicitOrThrow', Q('https://app.4lsg.com'), Q('app_url'), 2],
  ['lib/internal_functions/events.js', 'implicitOnly', Q('https://app.4lsg.com'), Q('app_url'), 1],
  ['lib/internal_functions/appointments.js', 'implicitOnly', Q('https://app.4lsg.com'), Q('app_url'), 1],
  ['lib/internal_functions/db.js', 'implicitOnly', Q('https://app.4lsg.com'), Q('app_url'), 1],
  ['lib/internal_functions/db.js', 'implicitOrThrow', 'null', Q('app_url'), 1],
  ['lib/internal_functions/portalCallback.js', 'implicitOrThrow', Q('https://app.4lsg.com'), Q('app_url'), 1],
  ['lib/internal_functions/court.js', 'implicitOnly', Q('automations@4lsg.com'), Q('email_automations'), 1],
  ['lib/internal_functions/court.js', 'implicitOnly', Q('stuart@4lsg.com'), Q('email_default_to'), 1],
  ['lib/internal_functions/reports.js', 'implicitOnly', Q('automations@4lsg.com'), Q('email_automations'), 1],
  ['routes/logs.js', 'implicitOnly', '["@4lsg.com"]', '"email_domains"', 1],
  ['routes/api.redirects.js', 'implicitOnly', Q('Legal Solutions Group'), Q('dead link logo alt'), 1],
  ['routes/videoLanding.js', 'implicitOnly', 'FIRM_HEAD_ICONS', Q('video page firm icons'), 1],
  ['routes/videoLanding.js', 'implicitOnly', 'FIRM_HEADER_HTML', Q('video page firm header'), 1],
  ['routes/api.temp.clio.js', 'implicitOrThrow', 'PINNED_CREDENTIAL_ID', Q('temp.clio credential'), 1],
  ['routes/api.temp.dropbox.js', 'implicitOrThrow', 'PINNED_CREDENTIAL_ID', Q('temp.dropbox credential'), 1],
  ['routes/api.temp.zohosign.js', 'implicitOrThrow', 'PINNED_CREDENTIAL_ID', Q('temp.zohosign credential'), 1],
  ['services/followupFlagService.js', 'implicitOrThrow', Q('https://app.4lsg.com'), Q('app_url'), 1],
  ['services/followupDigestService.js', 'implicitOrThrow', Q('https://app.4lsg.com'), Q('app_url'), 1],
  ['services/hostRouteService.js', 'implicitOnly', Q('https://app.4lsg.com'), Q('app_url'), 1],
  ['services/taskService.js', 'implicitOrThrow', Q('https://app.4lsg.com'), Q('app_url'), 1],
  ['services/esignSendService.js', 'implicitOnly', Q('Legal Solutions Group'), Q('firm_name'), 1],
  ['services/clientUploadCompletionService.js', 'implicitOnly', Q('automations@4lsg.com'), Q('email_automations'), 1],
  ['services/emailAttachmentCommsService.js', 'implicitOnly', Q('automations@4lsg.com'), Q('email_automations'), 1],
];

describe('the sites not driven above: the guarded expression, literal and all', () => {
  const src = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  test.each(PINS)('%s — %s(%s, %s) ×%i', (rel, guard, literal, what, count) => {
    expect(src(rel).split(`${guard}(${literal}, ${what})`).length - 1).toBe(count);
  });

  test('the constants those pins name still hold 4LSG\'s values', () => {
    expect(src('routes/api.temp.clio.js')).toMatch(/^const PINNED_CREDENTIAL_ID = 7;/m);
    expect(src('routes/api.temp.dropbox.js')).toMatch(/^const PINNED_CREDENTIAL_ID = 8;/m);
    expect(src('routes/api.temp.zohosign.js')).toMatch(/^const PINNED_CREDENTIAL_ID = 13;/m);
    // the video page's two firm blocks are pinned byte for byte, served, in tests/pageBrand.test.js
  });

  test('the recall notice with no firm name and no brand name ends on its own failure event, before any send', () => {
    const s = src('services/esignSendService.js');
    const from = s.indexOf("let firmName = cfg('firm_name')");
    const guard = s.indexOf("payload: { reason: 'no_firm_name'", from);
    const send = s.indexOf('const subject = `Signature request cancelled', from);
    expect(from).toBeGreaterThan(0);
    expect(guard).toBeGreaterThan(from);
    expect(send).toBeGreaterThan(guard);
    expect(s.slice(guard - 120, guard)).toContain('if (!firmName) {');
  });
});
