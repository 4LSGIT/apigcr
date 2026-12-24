// tests/tenantDefaults.fixes.test.js
//
// Tenancy T8d-1, the review's fixes: a tenant with a value missing loses THAT
// value and nothing around it. Each case runs for the implicit tenant (4LSG's
// literal, pinned — beside a second tenant, so the literal is not an accident
// of there being one) and for tenant 2 with nothing set.
//
//   F2  clientUploadCompletionService   no app_url → only the notice is lost
//       emailAttachmentFilingService    no app_url → the step fails BEFORE any read or write
//   F3  POST /api/compose-docs-message  no app_url → no portal sentence, a warning; never a link with no host
//   F4  GET /api/firm-data              no public address → publicUrl null, the route answers
//       videoLanding landingBaseFor     no public address → '' (the page renders; canonical is the path)
//       brandService template identity  no public address → public_url null; a brand's own still serves
//
// The one-tenant pins of the same routes are their own suites
// (tests/sendingDocsEmail.test.js, clientUploadCompletion.test.js,
// publicOriginLinks.test.js, pageBrand.test.js). The AI credential (F1) and
// the dead-link alt text (F6) are rows of tests/tenantDefaults.sites.test.js.
//
// The world around the two services is scripted (where the upload went, what
// landed, who reviews, the mailer, the log); firmConfig, lib/tenant,
// lib/tenantDefaults, lib/docsEmail, brandService and the notice renderer are
// real. Nothing leaves the process; every wait is jest's default.
'use strict';

for (const k of ['APP_URL', 'AUTO_EMAIL', 'IT_EMAIL', 'FIRM_EMAIL', 'FIRM_LOGO', 'FIRM_PHONE', 'FIRM_URL']) delete process.env[k];

jest.mock('../lib/auth.jwtOrApiKey', () => (req, _res, next) => { req.auth = { userId: 9, type: 'jwt' }; next(); });
jest.mock('../services/uploadTargetService', () => ({
  ...jest.requireActual('../services/uploadTargetService'),
  inspectUploadDestination: jest.fn(),
  raiseUnsortedUploadTask: jest.fn(async () => ({ ok: true })),
}));
jest.mock('../services/documentIngestService', () => ({ registerLandedInFolder: jest.fn() }));
jest.mock('../services/documentSourceService', () => {
  const provider = { ensureSharedLink: jest.fn(async (db, p) => `https://dbx.example.test/sh${encodeURIComponent(p)}`) };
  return { configured: () => 'dropbox', get: () => provider };
});
jest.mock('../services/docsReviewerService', () => ({ resolveReviewer: jest.fn(), REVIEWER_SETTING: 'email_attachments_reviewer' }));
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({ ok: true })) }));
jest.mock('../services/docsIntakeLog', () => ({ logDocsIntake: jest.fn(async () => ({ log_id: 9 })) }));

const express = require('express');
const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');
const uploadTarget = require('../services/uploadTargetService');
const ingest = require('../services/documentIngestService');
const reviewerSvc = require('../services/docsReviewerService');
const emailService = require('../services/emailService');
const docsLog = require('../services/docsIntakeLog');

const A = tenant.implicit();
const B = tenant._test({ add: { id: 2, slug: 'tenant-two' } });
const LEAK = /4lsg|legalsolutions|Legal Solutions|Sandweiss|iili\.io|559-2400/i;
const noLeak = (v) => expect(typeof v === 'string' ? v : JSON.stringify(v)).not.toMatch(LEAK);
const MISSING = expect.objectContaining({ code: 'TENANT_SETTING_MISSING', tenantId: 2, setting: 'app_url' });

// One db for every route and service here: the case, its client, a user; anything else is empty.
const CASE = { case_id: 'PVXC1RMM', case_display: '26-44274' };
const db = {
  query: jest.fn(async (sql) => {
    if (/FROM cases c WHERE/.test(sql)) return [[CASE]];
    if (/case_relate_type = 'Primary'/.test(sql)) return [[{ contact_name: 'Tristan Sims' }]];
    if (/SELECT \* FROM users WHERE user = \?/.test(sql)) return [[{ user: 9, user_name: 'U', roles: 'staff' }]];
    return [[]];
  }),
};
const setB = async (rows) => {
  firmConfig._test({ tenant: B, db: { query: async () => [Object.entries(rows).map(([key, value]) => ({ key, value }))] }, resetCache: true });
  await tenant.run(B, () => firmConfig.prime());
};

let server; let base; let ambient = A;
beforeAll((done) => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  firmConfig._test({ resetCache: true });
  seedPublicHosts('');   // a finished load with no public host, for both tenants: the address is app_url or nothing
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; req.tenant = ambient; tenant.run(ambient, next); });
  app.use(require('../routes/api.sending'));
  app.use(require('../routes/api.firmData'));
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => {
  jest.restoreAllMocks();
  resetPublicHosts();
  if (server.closeAllConnections) server.closeAllConnections();
  server.close(done);
});
beforeEach(async () => {
  jest.clearAllMocks();
  await setB({});
});

// ── F2: the client-upload notice ────────────────────────────────────────────
describe('completeClientUpload — a tenant with no app_url loses the notice, and only the notice', () => {
  const svc = require('../services/clientUploadCompletionService');
  const DEST = { case_id: CASE.case_id, placement: 'unsorted', path: '/Unsorted/PVXC1RMM - Sims, Tristan', link: 'https://dbx.example.test/unsorted' };
  const arrange = () => {
    uploadTarget.inspectUploadDestination.mockResolvedValue(DEST);
    ingest.registerLandedInFolder.mockResolvedValue({ registered: 1, folder_path: DEST.path, documents: [{ id: 901, name: 'paystub.pdf', path: `${DEST.path}/paystub.pdf`, size: 10 }] });
    reviewerSvc.resolveReviewer.mockResolvedValue({ user_id: 5, name: 'Reviewer', email: 'reviewer@firm.example.test' });
  };
  const run = (t) => tenant.run(t, () => svc.completeClientUpload(db, { source: 'docreq', caseId: CASE.case_id, files: [{ name: 'paystub.pdf' }] }));

  test('the implicit tenant: the notice goes out, from 4LSG\'s sender, on 4LSG\'s address', async () => {
    arrange();
    const out = await run(A);
    expect(out).toMatchObject({ sent: true, warnings: [] });
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    const mail = emailService.sendEmail.mock.calls[0][1];
    expect([mail.from, mail.to]).toEqual(['automations@4lsg.com', 'reviewer@firm.example.test']);
    expect(mail.html).toContain('https://app.4lsg.com/?files=cPVXC1RMM');
    expect(docsLog.logDocsIntake).toHaveBeenCalledTimes(1);
    expect(uploadTarget.raiseUnsortedUploadTask).toHaveBeenCalledTimes(1);
  });

  test('tenant 2: it does not throw, no mail is built or sent, and the log row and the unsorted task are still written', async () => {
    arrange();
    const out = await run(B);
    expect(out.sent).toBe(false);
    expect(out.subject).toBeNull();
    expect(out.warnings).toEqual(['notice not sent: "app_url" is not set for tenant 2']);
    expect(emailService.sendEmail).not.toHaveBeenCalled();
    expect(docsLog.logDocsIntake).toHaveBeenCalledTimes(1);
    expect(docsLog.logDocsIntake.mock.calls[0][1]).toMatchObject({ action: 'client_upload', caseId: CASE.case_id, placement: 'unsorted', fileCount: 1 });
    expect(uploadTarget.raiseUnsortedUploadTask).toHaveBeenCalledTimes(1);
    expect(out.log).toEqual({ log_id: 9 });
    noLeak(out);
  });

  test('tenant 2 with its own app_url and sender: its notice goes out, on its address', async () => {
    arrange();
    await setB({ app_url: 'https://app.two.example.test', email_automations: 'auto@two.example.test', firm_timezone: 'Asia/Jerusalem' });
    const out = await run(B);
    expect(out).toMatchObject({ sent: true, warnings: [] });
    const mail = emailService.sendEmail.mock.calls[0][1];
    expect(mail.from).toBe('auto@two.example.test');
    expect(mail.html).toContain('https://app.two.example.test/?files=cPVXC1RMM');
    noLeak(mail.html);
  });
});

// ── F2: filing a message's attachments ──────────────────────────────────────
describe('fileMessageAttachments — the app address is read before anything else', () => {
  const filing = require('../services/emailAttachmentFilingService');
  const run = (t, d) => tenant.run(t, () => filing.fileMessageAttachments(d, { ref: { mail_message_id: 41 }, target: 'auto' })).then((value) => ({ value }), (error) => ({ error }));
  const freshDb = () => ({ query: jest.fn(async () => [[]]) });

  test('the implicit tenant gets past it: the next thing to fail is the message read', async () => {
    const d = freshDb();
    const r = await run(A, d);
    expect(r.error).toMatchObject({ code: 'MESSAGE_NOT_STORED' });
    expect(d.query).toHaveBeenCalled();
  });

  test('tenant 2 with no app_url: TENANT_SETTING_MISSING, and the database was never touched — nothing read, claimed, filed or queued', async () => {
    const d = freshDb();
    const r = await run(B, d);
    expect(r.error).toEqual(MISSING);
    expect(d.query).not.toHaveBeenCalled();
    noLeak(r.error.message);
  });
});

// ── F3: the document-request message ────────────────────────────────────────
describe('POST /api/compose-docs-message — no app address, no portal sentence', () => {
  const post = async (t, body) => {
    ambient = t;
    const res = await fetch(base + '/api/compose-docs-message', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return res.json();
  };
  const HEAD = '<h3>Homework Assignment</h3>\n<p>We need the following documents:</p>\n<ul>\n  <li>Driver license</li>\n</ul>\n';
  const NO_ADDRESS = 'The app has no address set (app_url) - the message carries no upload link';

  test('the implicit tenant beside tenant 2: the link and the address as always, no warning', async () => {
    const r = await post(A, { docs: ['Driver license'], send_docs_to: 'portal', case_id: 'FIRMCASE' });
    expect(r.warnings).toEqual([]);
    expect(r.email_html).toBe(`${HEAD}<p><strong>Please send the requested documents to DOCS@4LSG.COM or use our <a href="https://app.4lsg.com/docReq?case=FIRMCASE">secure document upload portal</a>. Thanks!</strong></p>`);
    expect(r.sms).toContain('portal at https://app.4lsg.com/docReq?case=FIRMCASE . Thanks!');
  });

  test.each([['with a case', { case_id: 'ANYCASE1' }], ['without a case', {}]])('tenant 2, nothing set, %s: no instruction at all, and the sender is told', async (_n, extra) => {
    const r = await post(B, { docs: ['Driver license'], send_docs_to: 'portal', ...extra });
    expect(r.status).toBe('success');
    expect(r.warnings).toEqual([NO_ADDRESS]);
    expect(r.email_html).toBe(HEAD);
    expect(r.sms).toBe('HOMEWORK ASSIGNMENT\nWe need the following documents:\n\n• Driver license');
    expect(r.email_text).toBe('Homework Assignment\n\nWe need the following documents:\n\n• Driver license');
    for (const body of [r.sms, r.email_text, r.email_html]) { expect(body).not.toMatch(/docReq|href|portal/); noLeak(body); }
  });

  test('tenant 2 with a documents address and no app_url: the address alone, no portal, the warning', async () => {
    await setB({ firm_docs_email: 'docs@two.example.test' });
    const r = await post(B, { docs: ['Driver license'], send_docs_to: 'portal', case_id: 'ANYCASE1' });
    expect(r.warnings).toEqual([NO_ADDRESS]);
    expect(r.email_html).toBe(`${HEAD}<p><strong>Please send the requested documents to docs@two.example.test. Thanks!</strong></p>`);
    expect(r.sms).toBe('HOMEWORK ASSIGNMENT\nWe need the following documents:\n\n• Driver license\n\nPlease send the requested documents to docs@two.example.test. Thanks!');
    expect(r.email_html + r.sms).not.toMatch(/docReq|href|portal/);
  });

  test('tenant 2 with its own app_url: its own link, no warning', async () => {
    await setB({ firm_docs_email: 'docs@two.example.test', app_url: 'https://app.two.example.test' });
    const r = await post(B, { docs: ['Driver license'], send_docs_to: 'portal', case_id: 'ANYCASE1' });
    expect(r.warnings).toEqual([]);
    expect(r.email_html).toContain('<a href="https://app.two.example.test/docReq?case=ANYCASE1">secure document upload portal</a>');
    noLeak(r.email_html + r.sms);
  });

  test('tenant 2, pdf mode, no app_url: that mode names no portal, so no warning about one', async () => {
    await setB({ firm_docs_email: 'docs@two.example.test' });
    const r = await post(B, { docs: ['Driver license'], send_docs_to: 'pdf' });
    expect(r.warnings).toEqual([]);
    expect(r.sms).toContain('Please send the .PDF documents to docs@two.example.test.');
  });
});

// ── F4: pages that must load ────────────────────────────────────────────────
describe('GET /api/firm-data — the shell boots without a public address', () => {
  const get = async (t) => { ambient = t; const r = await fetch(base + '/api/firm-data'); return { status: r.status, body: await r.json() }; };

  test('the implicit tenant: publicUrl is 4LSG\'s app address', async () => {
    const r = await get(A);
    expect([r.status, r.body.publicUrl]).toEqual([200, 'https://app.4lsg.com']);
  });

  test('tenant 2 with nothing set: 200 and publicUrl null — not a 500', async () => {
    const r = await get(B);
    expect([r.status, r.body.status, r.body.publicUrl, r.body.firmTimezone]).toEqual([200, 'success', null, null]);
    expect(Object.keys(r.body)).toContain('publicUrl');
    expect(Object.keys(r.body)).toContain('firmTimezone');
    noLeak(r.body);
  });

  test('tenant 2 with its own app_url: its address', async () => {
    await setB({ app_url: 'https://app.two.example.test/', firm_timezone: 'Asia/Jerusalem' });
    const r = await get(B);
    expect([r.body.publicUrl, r.body.firmTimezone]).toEqual(['https://app.two.example.test', 'Asia/Jerusalem']);
  });
});

describe('the video page\'s canonical address', () => {
  const { landingBaseFor } = require('../routes/videoLanding')._test;
  const BRAND_BARE = { id: 7, slug: 'vmc', name: 'VMC', active: 1 };

  test('the implicit tenant: the firm\'s, with and without a brand that has no address of its own', () => {
    expect(tenant.run(A, () => landingBaseFor(null))).toBe('https://app.4lsg.com');
    expect(tenant.run(A, () => landingBaseFor(BRAND_BARE))).toBe('https://app.4lsg.com');
  });

  test('tenant 2 with no public address: \'\' — the page renders and its canonical is the path alone', () => {
    expect(tenant.run(B, () => landingBaseFor(null))).toBe('');
    expect(tenant.run(B, () => landingBaseFor(BRAND_BARE))).toBe('');
  });

  test('a brand with its own public_url serves it for either tenant', () => {
    const own = { ...BRAND_BARE, public_url: 'https://brand.example.test' };
    expect(tenant.run(B, () => landingBaseFor(own))).toBe('https://brand.example.test');
    expect(tenant.run(A, () => landingBaseFor(own))).toBe('https://brand.example.test');
  });

  test('another failure is not swallowed', () => {
    const spy = jest.spyOn(firmConfig, 'publicUrl').mockImplementation(() => { throw new Error('something else'); });
    try { expect(() => tenant.run(B, () => landingBaseFor(null))).toThrow('something else'); } finally { spy.mockRestore(); }
  });
});

describe('brandService template identity — {{firm.public_url}}', () => {
  const brandService = require('../services/brandService');
  const OWN = { id: 7, name: 'VMC', public_url: 'https://brand.example.test' };
  const BARE = { id: 8, name: 'Bare' };

  test('the implicit tenant: the firm\'s address, for no brand and for a brand with none of its own', () => {
    tenant.run(A, () => {
      expect(brandService.firmIdentity().public_url).toBe('https://app.4lsg.com');
      expect(brandService.mergeTemplateIdentity(null).public_url).toBe('https://app.4lsg.com');
      expect(brandService.mergeTemplateIdentity(BARE).public_url).toBe('https://app.4lsg.com');
      expect(brandService.mergeTemplateIdentity(OWN).public_url).toBe('https://brand.example.test');
    });
  });

  test('tenant 2 with no public address: null for the firm and for a brand without one — nothing thrown', () => {
    tenant.run(B, () => {
      expect(brandService.firmIdentity().public_url).toBeNull();
      expect(brandService.mergeTemplateIdentity(null).public_url).toBeNull();
      expect(brandService.mergeTemplateIdentity(BARE).public_url).toBeNull();
      expect(brandService.mergeTemplateIdentity(BARE, new Set(['public_url'])).public_url).toBeNull();
    });
  });

  test('tenant 2: a brand WITH its own public_url serves it, whether or not the text names the field', () => {
    tenant.run(B, () => {
      expect(brandService.mergeTemplateIdentity(OWN).public_url).toBe('https://brand.example.test');
      expect(brandService.mergeTemplateIdentity(OWN, new Set(['public_url'])).public_url).toBe('https://brand.example.test');
      expect('public_url' in brandService.mergeTemplateIdentity(OWN, new Set(['email']))).toBe(false);
    });
  });

  test('another failure is not swallowed', () => {
    const spy = jest.spyOn(firmConfig, 'publicUrl').mockImplementation(() => { throw new Error('something else'); });
    try { expect(() => tenant.run(B, () => brandService.firmIdentity())).toThrow('something else'); } finally { spy.mockRestore(); }
  });
});
