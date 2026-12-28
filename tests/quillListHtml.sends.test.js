// tests/quillListHtml.sends.test.js
//
// LIST1: every path that mails HTML a Rich Text editor may have written mails real lists.
// One test per path. Real services down to the smtp adapter; mocked at the edges: nodemailer
// (what the relay is handed is what is asserted), the db (scripted, an unknown statement
// throws), and the marketing gates that are not the subject (consent, health, token).
// The comms hub's own path, with its Sent copy, is in tests/mailboxS3.send.test.js.
//
// Run:  npx jest tests/quillListHtml.sends.test.js

'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'quill-lists-test-secret';

const mockSendMail = jest.fn();
jest.mock('nodemailer', () => {
  const actual = jest.requireActual('nodemailer');
  return { ...actual, createTransport: jest.fn(() => ({ sendMail: mockSendMail })) };
});

// Who may call the route is not the subject: a signed-in staff member does.
jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => { req.auth = { type: 'jwt', userId: 6, roles: ['staff'] }; next(); });

const express = require('express');
const emailService = require('../services/emailService');
const campaignService = require('../services/campaignService');
const optout = require('../services/optoutService');
const sendGate = require('../services/sendGate');
const settingsService = require('../services/settingsService');
const unsubService = require('../services/unsubService');
const mailEventService = require('../services/mailEventService');
const firmConfig = require('../lib/firmConfig');
const fns = require('../lib/internal_functions');
const { encrypt } = require('../lib/credentialCrypto');

const UI = '<span class="ql-ui" contenteditable="false"></span>';
const STORED = `<p>Hi</p><ol><li data-list="bullet">${UI}first</li><li data-list="bullet" class="ql-indent-1">${UI}inner</li><li data-list="ordered">${UI}{{contacts.contact_fname}}</li></ol><p>Bye</p>`;
const mailed = (name) => `<p>Hi</p><ul><li>first<ul><li>inner</li></ul></li></ul><ol><li>${name}</li></ol><p>Bye</p>`;
const TEXT = 'Hi\n\n- first\n  - inner\n1. Pat\nBye';
const RESOLVED = STORED.replace('{{contacts.contact_fname}}', 'Pat');

const PLAIN = { id: 4, email: 'ops@firm.test', from_name: 'Ops', provider: 'smtp', credential_id: null, smtp_host: 'h', smtp_port: 587,
  smtp_secure: 0, smtp_user: 'ops@firm.test', smtp_pass: encrypt('pw'), bulk_ok: 0, events_driver: null, driver_config: null,
  signature_html: '<p>Jane Doe</p>', signature_text: null, held_at: null };
const BULK = { ...PLAIN, id: 17, email: 'news@firm.test', bulk_ok: 1, signature_html: null };
const ROWS = [PLAIN, BULK];

let campaign; let writes; let design; let jobs;
const db = {
  async query(sql, p = []) {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/^(INSERT|UPDATE|DELETE)/.test(s)) {
      writes.push({ s, p });
      if (s.startsWith('UPDATE campaigns SET send_snapshot')) campaign.send_snapshot = p[0];
      if (s.startsWith('INSERT INTO scheduled_jobs')) jobs.push(p[2]);
      return [{ affectedRows: 1, insertId: 31 }];
    }
    if (/FROM email_credentials/.test(s)) return [ROWS.filter((r) => (/bulk_ok = 1/.test(s) ? r.bulk_ok : r.email === p[0]))];
    if (/FROM campaigns WHERE campaign_id/.test(s)) return [[campaign]];
    if (/FROM campaign_results WHERE campaign_id = \? AND contact_id/.test(s)) return [[]];
    if (/COUNT\(\*\) AS n/.test(s)) return [[{ n: 0 }]];
    if (/AS total/.test(s)) return [[{ total: 9, done: 1 }]];
    if (/FROM `contacts`/.test(s)) return [[{ contacts__contact_fname: 'Pat' }]];
    if (/FROM contacts WHERE contact_id/.test(s)) return [[{ contact_id: 7, contact_name: 'Pat', contact_email: 'pat@out.test' }]];
    if (/FROM comm_topics/.test(s)) return [[{ topic_key: 'news', label: 'News', consent_model: 'opt_out', active: 1, channel: 'email' }]];
    if (/FROM brands/.test(s)) return [[]];
    if (/SELECT email FROM users/.test(s)) return [[{ email: 'me@firm.test' }]];
    throw new Error(`unscripted: ${s}`);
  },
};

const CFG = { firm_name: 'Test Firm PLLC', 'fe-firm_phone': '2485550100', firm_attorney_name: 'A. Lawyer' };
beforeEach(() => {
  writes = []; jobs = []; design = null;
  campaign = null;
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  mockSendMail.mockReset();
  mockSendMail.mockImplementation(async (o) => ({ messageId: '<m@x>', response: '250 ok', accepted: [o.to], rejected: [] }));
  jest.spyOn(sendGate, 'check').mockResolvedValue(null);
  jest.spyOn(sendGate, 'holdMessage').mockResolvedValue(null);
  jest.spyOn(sendGate, 'holdCall').mockResolvedValue(null);
  jest.spyOn(optout, 'findOptedOut').mockResolvedValue([]);
  jest.spyOn(settingsService, 'getSettings').mockResolvedValue({ marketing_send_enabled: '1' });
  jest.spyOn(mailEventService, 'transportHealth').mockResolvedValue({ enough: false });
  jest.spyOn(unsubService, 'mintOrReuseUnsubToken').mockResolvedValue({ token: 'TESTTOKENALLUPPERCASE0', reused: false });
  jest.spyOn(firmConfig, 'cfg').mockImplementation((k) => (k in CFG ? CFG[k] : null));
  jest.spyOn(firmConfig, 'cfgJson').mockImplementation((k, d) => (k === 'firm_address' ? { line1: '1 Main St', city: 'Detroit', state: 'MI', zip: '48201' } : d));
  jest.spyOn(firmConfig, 'publicUrl').mockReturnValue('https://firm.test');
});
afterEach(() => jest.restoreAllMocks());

// What the relay was handed, once.
function relay() {
  expect(mockSendMail).toHaveBeenCalledTimes(1);
  return mockSendMail.mock.calls[0][0];
}
const stored = (over) => { campaign = { campaign_id: 1, type: 'email', class: 'operational', topic_key: null, bulk_confirmed_count: null,
  sender: 'ops@firm.test', subject: 'S', body: STORED, attachment_url: null, include_signature: 0, status: 'sending', send_snapshot: null, brand_id: null, ...over }; };
// The campaign's own body: as it was, and no statement wrote one.
function bodyUnchanged() {
  expect(campaign.body).toBe(STORED);
  expect(writes.filter((w) => /\bbody\s*=/.test(w.s))).toEqual([]);
}

describe('emailService', () => {
  test('sendEmail (every automation and notice): html converted, the derived text has marks', async () => {
    await emailService.sendEmail(db, { from: 'ops@firm.test', to: 'x@y.test', subject: 's', html: RESOLVED });
    expect(relay()).toMatchObject({ html: mailed('Pat'), text: TEXT });
  });

  test('sendEmailDirect: the signature goes on after, as stored; a text the caller gave is kept', async () => {
    await emailService.sendEmailDirect(db, PLAIN, { from: 'ops@firm.test', to: 'x@y.test', subject: 's', html: RESOLVED, text: 'mine', signature: true });
    expect(relay()).toMatchObject({ html: `${mailed('Pat')}<br><br><p>Jane Doe</p>`, text: 'mine\n\nJane Doe' });
  });

  test('a body with no Rich Text list is byte for byte what it was, text part included', async () => {
    const html = '<p>a</p><ul><li>x</li><li>y</li></ul><ol><li class="ql-indent-1">z</li></ol>';
    expect(emailService.normalizeBodies(undefined, html)).toEqual({ html, text: 'a\n\nx\ny\nz' });
  });

  test('a list straight after a heading starts its own line in the text part', () => {
    expect(emailService.normalizeBodies('', `<h1>Bring</h1><ol><li data-list="unchecked">${UI}ID</li></ol>`).text).toBe('Bring\n☐ ID');
  });
});

describe('Communicate: POST /internal/email/send', () => {
  test('the html is converted; the page\'s own text half is mailed as sent', async () => {
    jest.spyOn(require('../services/mailboxService'), 'staffEmailSendGate').mockResolvedValue({ ok: true, sender: { email: 'ops@firm.test' } });
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.db = db; next(); });
    app.use(require('../routes/internal/email'));
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    try {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/internal/email/send`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ from: 'ops@firm.test', to: 'x@y.test', subject: 's', text: 'first', html: RESOLVED }),
      });
      expect([r.status, await r.json()]).toEqual([200, { status: 'success', messageId: '<m@x>' }]);
    } finally { await new Promise((r) => server.close(r)); }
    expect(relay()).toMatchObject({ html: mailed('Pat'), text: 'first' });
  });
});

describe('workflow, sequence, trigger and hook step: send_email', () => {
  test('its html', async () => {
    await fns.send_email({ from: 'ops@firm.test', to: 'x@y.test', subject: 's', html: RESOLVED }, db);
    expect(relay()).toMatchObject({ html: mailed('Pat'), text: TEXT });
  });

  test('a saved design', async () => {
    design = { id: 5, name: 'D', archived: 0, html: STORED, text: 'design text' };
    jest.spyOn(require('../services/emailDesignService'), 'getDesign').mockResolvedValue(design);
    await fns.send_email({ from: 'ops@firm.test', to: 'x@y.test', subject: 's', design_id: 5, contact_id: 7 }, db);
    expect(relay()).toMatchObject({ html: mailed('Pat'), text: 'design text' });
    expect(design.html).toBe(STORED);
  });

  test('promotional', async () => {
    const r = await fns.send_email({ to: 'x@y.test', subject: 's', html: STORED, promotional: true, topic: 'news', contact_id: 7 }, db);
    expect(r.output.sent).toBe(true);
    const m = relay();
    expect(m.html.startsWith(mailed('Pat'))).toBe(true);
    expect(m.html).toContain('data-yc-compliance-footer="1"');
    expect(m.text.startsWith(`${TEXT}\n\n`)).toBe(true);
  });
});

test('a message held while the firm was closed: stored as given, converted when it goes', async () => {
  sendGate.holdMessage.mockRestore();
  sendGate.check.mockRestore();
  const args = { from: 'ops@firm.test', to: 'x@y.test', subject: 's', html: RESOLVED, text: 't' };
  const calendar = require('../services/calendarService');
  jest.spyOn(calendar, 'openStates').mockRejectedValue(Object.assign(new Error('unknown'), { code: calendar.UNKNOWN }));
  const held = await emailService.sendEmail(db, args);
  expect(held).toMatchObject({ held: true });
  expect(mockSendMail).not.toHaveBeenCalled();
  const job = JSON.parse(jobs[0]);
  expect(job.args[0].html).toBe(RESOLVED);
  // the release's own call
  await emailService.sendEmail(db, { ...job.args[0], purpose: 'reply' });
  expect(relay().html).toBe(mailed('Pat'));
});

describe('campaigns', () => {
  test('operational', async () => {
    stored();
    expect(await campaignService.executeSend(db, 1, 7)).toMatchObject({ sent: true });
    expect(relay()).toMatchObject({ html: mailed('Pat'), text: TEXT });
    bodyUnchanged();
  });

  test('operational over the cap (a marketing transport, no footer)', async () => {
    stored({ sender: 'news@firm.test', bulk_confirmed_count: 90 });
    expect(await campaignService.executeSend(db, 1, 7)).toMatchObject({ sent: true });
    expect(relay()).toMatchObject({ html: mailed('Pat'), text: TEXT, from: '"Ops" <news@firm.test>' });
    bodyUnchanged();
  });

  test('marketing: the list, then the footer; the snapshot holds the body as mailed', async () => {
    stored({ class: 'marketing', topic_key: 'news', sender: 'news@firm.test' });
    expect(await campaignService.executeSend(db, 1, 7)).toMatchObject({ sent: true });
    const m = relay();
    expect(m.html.startsWith(`${mailed('Pat')}\n<`)).toBe(true);
    expect(m.html).toContain('data-yc-compliance-footer="1"');
    expect(m.text.startsWith(`${TEXT}\n\n`)).toBe(true);
    expect(JSON.parse(campaign.send_snapshot).html.startsWith(`${mailed('{{contacts.contact_fname}}')}\n<`)).toBe(true);
    bodyUnchanged();
  });

  test('marketing: the rendered html is already the mailed one (the footer check judged it)', async () => {
    const r = await campaignService.renderMarketing(db, { body: STORED, subject: 's', contactId: 7, unsubscribeUrl: 'https://firm.test/u/T', preferencesUrl: 'https://firm.test/u/T#prefs',
      topic: { topic_key: 'news', label: 'News', consent_model: 'opt_out' }, firm: require('../lib/complianceFooter').firmValues() });
    expect(r.status).toBe('ok');
    expect(r.html.startsWith(`${mailed('Pat')}\n`)).toBe(true);
  });

  test('the marketing test send', async () => {
    const auth = { type: 'jwt', roles: ['admin'], userId: 6 };
    expect(await campaignService.testSendMarketing(db, { auth, sender: 'news@firm.test', subject: 's', body: STORED, topicKey: 'news', contactId: 7 })).toMatchObject({ sent: true });
    const m = relay();
    expect(m.html.startsWith(`${mailed('Pat')}\n`)).toBe(true);
    expect(m.text.startsWith(`${TEXT}\n\n`)).toBe(true);
  });

  test('the preview shows what is mailed; an SMS body is never converted', async () => {
    expect((await campaignService.previewCampaign(db, { body: STORED, contactId: 7 })).body).toBe(mailed('Pat'));
    expect((await campaignService.previewCampaign(db, { body: STORED, contactId: 7, type: 'sms' })).body).toBe(RESOLVED);
  });
});
