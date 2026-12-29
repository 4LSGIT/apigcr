// tests/campaignAdLabelOff.test.js
//
// Tenancy T8d-5, the campaign half of "the advertisement label can be left out"
// (setting marketing_ad_label_off), without a database engine: the real
// campaignService, complianceFooter and emailService down to the smtp adapter,
// over a scripted db (an unknown statement throws) and a mocked nodemailer —
// what the relay is handed is what is asserted. The real-engine twin of this is
// in tests/campaignC2.mysql.test.js, which CI skips.
//
// What is pinned:
//   - a campaign that starts with the label left out mails no label, and its
//     snapshot says so (firm.ad_label null, omit ['ad_label']);
//   - a campaign that starts with the label sent has NO omit key in its snapshot
//     (the snapshot an unbranded campaign always had);
//   - every later recipient is rendered from the SNAPSHOT, whatever the setting
//     has become since — in both directions.
//
// Run:  npx jest tests/campaignAdLabelOff.test.js

'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'ad-label-off-test-secret';

const mockSendMail = jest.fn();
jest.mock('nodemailer', () => {
  const actual = jest.requireActual('nodemailer');
  return { ...actual, createTransport: jest.fn(() => ({ sendMail: mockSendMail })) };
});

const campaignService = require('../services/campaignService');
const optout = require('../services/optoutService');
const sendGate = require('../services/sendGate');
const settingsService = require('../services/settingsService');
const unsubService = require('../services/unsubService');
const mailEventService = require('../services/mailEventService');
const firmConfig = require('../lib/firmConfig');
const { encrypt } = require('../lib/credentialCrypto');

const BULK = { id: 17, email: 'news@firm.test', from_name: 'Ops', provider: 'smtp', credential_id: null, smtp_host: 'h', smtp_port: 587,
  smtp_secure: 0, smtp_user: 'news@firm.test', smtp_pass: encrypt('pw'), bulk_ok: 1, events_driver: null, driver_config: null,
  signature_html: null, signature_text: null, held_at: null };

let campaign; let cfgRows;
const db = {
  async query(sql, p = []) {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/^(INSERT|UPDATE|DELETE)/.test(s)) {
      if (s.startsWith('UPDATE campaigns SET send_snapshot')) { if (campaign.send_snapshot == null) campaign.send_snapshot = p[0]; }
      return [{ affectedRows: 1, insertId: 31 }];
    }
    if (/FROM email_credentials/.test(s)) return [[BULK].filter((r) => (/bulk_ok = 1/.test(s) ? r.bulk_ok : r.email === p[0]))];
    if (/FROM campaigns WHERE campaign_id/.test(s)) return [[campaign]];
    if (/FROM campaign_results WHERE campaign_id = \? AND contact_id/.test(s)) return [[]];
    if (/COUNT\(\*\) AS n/.test(s)) return [[{ n: 0 }]];
    if (/AS total/.test(s)) return [[{ total: 9, done: 1 }]];
    if (/FROM `contacts`/.test(s)) return [[{ contacts__contact_fname: 'Pat' }]];
    if (/FROM contacts WHERE contact_id/.test(s)) return [[{ contact_id: p[0], contact_name: 'Pat', contact_email: 'pat@out.test' }]];
    if (/FROM comm_topics/.test(s)) return [[{ topic_key: 'news', label: 'News', consent_model: 'opt_out', active: 1, channel: 'email' }]];
    if (/FROM brands/.test(s)) return [[]];
    throw new Error(`unscripted: ${s}`);
  },
};

beforeEach(() => {
  cfgRows = { firm_name: 'Test Firm PLLC', 'fe-firm_phone': '2485550100', firm_attorney_name: 'A. Lawyer' };
  campaign = { campaign_id: 1, type: 'email', class: 'marketing', topic_key: 'news', bulk_confirmed_count: null,
    sender: 'news@firm.test', subject: 'S', body: '<p>Hi {{contacts.contact_fname}}</p>', attachment_url: null, include_signature: 0,
    status: 'sending', send_snapshot: null, brand_id: null };
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  mockSendMail.mockReset();
  mockSendMail.mockImplementation(async (o) => ({ messageId: '<m@x>', response: '250 ok', accepted: [o.to], rejected: [] }));
  jest.spyOn(sendGate, 'check').mockResolvedValue(null);
  jest.spyOn(optout, 'findOptedOut').mockResolvedValue([]);
  jest.spyOn(settingsService, 'getSettings').mockResolvedValue({ marketing_send_enabled: '1' });
  jest.spyOn(mailEventService, 'transportHealth').mockResolvedValue({ enough: false });
  jest.spyOn(unsubService, 'mintOrReuseUnsubToken').mockResolvedValue({ token: 'TESTTOKENALLUPPERCASE0', reused: false });
  jest.spyOn(firmConfig, 'cfg').mockImplementation((k) => (k in cfgRows ? cfgRows[k] : null));
  jest.spyOn(firmConfig, 'cfgJson').mockImplementation((k, d) => (k === 'firm_address' ? { line1: '1 Main St', city: 'Detroit', state: 'MI', zip: '48201' } : d));
  jest.spyOn(firmConfig, 'publicUrl').mockReturnValue('https://firm.test');
});
afterEach(() => jest.restoreAllMocks());

// Send to one more recipient; → what the relay was handed for it.
async function sendTo(contactId) {
  const before = mockSendMail.mock.calls.length;
  expect(await campaignService.executeSend(db, 1, contactId)).toMatchObject({ sent: true });
  expect(mockSendMail.mock.calls.length).toBe(before + 1);
  return mockSendMail.mock.calls[before][0];
}
const snapshot = () => JSON.parse(campaign.send_snapshot);
const hasLabel = (m) => [/Advertisement/.test(m.html), /Advertisement/.test(m.text)];

describe('a campaign started with the label left out (marketing_ad_label_off = 1)', () => {
  beforeEach(() => { cfgRows.marketing_ad_label_off = '1'; });

  test('mails no label, and the snapshot records that it was left out', async () => {
    const m = await sendTo(7);
    expect(m.html).toContain('data-yc-compliance-footer="1"');
    expect(hasLabel(m)).toEqual([false, false]);
    const snap = snapshot();
    expect([snap.firm.ad_label, snap.omit]).toEqual([null, ['ad_label']]);
    expect([/Advertisement/.test(snap.html), /Advertisement/.test(snap.text)]).toEqual([false, false]);
  });

  test('the setting turned back mid-send: the next recipient still gets no label', async () => {
    await sendTo(7);
    delete cfgRows.marketing_ad_label_off;
    expect(hasLabel(await sendTo(8))).toEqual([false, false]);
    cfgRows.marketing_ad_label_off = '0';
    expect(hasLabel(await sendTo(9))).toEqual([false, false]);
  });
});

describe('a campaign started with the label sent', () => {
  test.each([[undefined], ['0'], [''], [' 1']])('marketing_ad_label_off %j: the label is mailed and the snapshot has no omit key', async (v) => {
    if (v !== undefined) cfgRows.marketing_ad_label_off = v;
    expect(hasLabel(await sendTo(7))).toEqual([true, true]);
    const snap = snapshot();
    expect(snap.firm.ad_label).toBe('Advertisement');
    expect(Object.keys(snap)).not.toContain('omit');
  });

  test('the label left out, or reworded, mid-send: the next recipient still gets the one the campaign started with', async () => {
    await sendTo(7);
    cfgRows.marketing_ad_label_off = '1';
    expect(hasLabel(await sendTo(8))).toEqual([true, true]);
    delete cfgRows.marketing_ad_label_off;
    cfgRows.marketing_ad_label = 'Sponsored';
    const m = await sendTo(9);
    expect(hasLabel(m)).toEqual([true, true]);
    expect([/Sponsored/.test(m.html), /Sponsored/.test(m.text)]).toEqual([false, false]);
  });
});
