/**
 * Brands BR7b — a campaign sent as a brand, on REAL MySQL.
 *
 * campaigns.brand_id (scripts/brandsBr7CampaignsBrandId.js) is chosen at
 * compose, on an OPERATIONAL campaign only. What this twin pins on the engine,
 * with the resolver, brandService and lib/staffRef all real:
 *   C  createCampaign stores an active brand's id (number or digit string) and
 *      NULL when none is given; an unknown
 *      brand, a retired one and a malformed id are each refused, nothing
 *      written; getCampaign names the brand
 *   S  executeSend: a branded campaign's {{firm.X}} / {{brand.X}} / {{staff.X}}
 *      are the brand's, in the body AND the subject, email and SMS; an
 *      unbranded campaign sends exactly the firm's; a brand retired after the
 *      campaign was created still sends as that brand
 *   P  previewCampaign resolves like the send; refusals as in C
 *   O  compose-options lists the active brands only
 *
 * NOTHING CAN SEND: emailService.sendEmail / sendEmailDirect and
 * phoneService.sendSms are spied; below them nodemailer and fetch refuse and
 * afterAll asserts neither was reached.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Its OWN local *_test DB (it drops and rebuilds every table it touches):
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_brands7_test npx jest tests/brandsBr7b.mysql.test.js --runInBand
 */
'use strict';

const escaped = { fetch: [], smtp: [] };
jest.mock('nodemailer', () => {
  const actual = jest.requireActual('nodemailer');
  return { ...actual, createTransport: jest.fn(() => { escaped.smtp.push('createTransport'); throw new Error('test: SMTP is unreachable'); }) };
});
jest.mock('../lib/taskQueue', () => {
  const actual = jest.requireActual('../lib/taskQueue');
  return { ...actual, enqueueJobDispatch: jest.fn(async () => true) };
});
const realFetch = global.fetch;
global.fetch = async (url) => { escaped.fetch.push(String(url)); throw new Error('test: network is unreachable'); };

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[brandsBr7b.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

const TABLES = ['campaigns', 'campaign_contacts', 'campaign_results', 'scheduled_jobs', 'job_results',
  'contacts', 'contact_phones', 'contact_emails', 'app_settings', 'email_credentials', 'admin_audit_log',
  'users', 'workflow_executions', 'domain_event_queue', 'hook_executions', 'hooks', 'brands', 'phone_lines'];

d('a campaign sent as a brand, on real MySQL', () => {
  const mysql = require('mysql2/promise');
  const schema = require('./helpers/commsArchiveSchema');
  const { buildConsentTables } = require('./helpers/consentSchema');
  const { primeFirm, resetFirm, FIRM_CONFIG } = require('./helpers/brandsBr2World');
  const { withTransaction } = require('../lib/withTransaction');
  const c1Migrate = require('../scripts/yisramailC1Migrate');
  const c2Migrate = require('../scripts/yisramailC2Migrate');
  const c3Migrate = require('../scripts/yisramailC3Migrate');
  const br7Migrate = require('../scripts/brandsBr7CampaignsBrandId');
  const campaignService = require('../services/campaignService');
  const brandService = require('../services/brandService');
  const emailService = require('../services/emailService');
  const phoneService = require('../services/phoneService');

  let pool; let sendEmail; let sendSms;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const STAFF = { type: 'jwt', roles: ['staff'], userId: 9, username: 'sam' };
  const STUART = 1; const FRED = 6; const VMC = 3; const RETIRED = 4;
  const BODY = '<p>{{contacts.contact_fname}}: {{firm.name}} / {{firm.phone}} / {{staff.fname}}</p>';
  const base = { type: 'email', sender: 'ops@firm.test', subject: 'From {{firm.name}}', body: BODY, contactIds: [2], createdBy: 9, auth: STAFF };
  const campRow = async (id) => (await q('SELECT campaign_id, class, brand_id, status FROM campaigns WHERE campaign_id = ?', [id]))[0];
  const count = async () => (await q('SELECT COUNT(*) n FROM campaigns'))[0].n;
  const send = (id, contactId = 2) => campaignService.executeSend(pool, id, contactId, { attempt: 1, maxAttempts: 3, jobId: 700 + id });

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 6, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    pool.withTransaction = (fn, opts) => withTransaction(pool, fn, opts);
    await schema.build(pool, TABLES);
    await buildConsentTables(q);
    const c = await pool.getConnection();
    try {
      for (const m of [c1Migrate, c2Migrate, c3Migrate]) expect((await m.run(c, { apply: true, say: () => {} })).ok).toBe(true);
      // Idempotent: adds campaigns.brand_id until ref/database.sql carries it, a no-op after.
      expect((await br7Migrate.run(c, { apply: true, log: () => {} })).ok).toBe(true);
    } finally { c.release(); }
    await q('SET FOREIGN_KEY_CHECKS = 1');
    await q(`INSERT INTO contacts (contact_id, contact_name, contact_fname, contact_lname, contact_phone, contact_email) VALUES
      (2, 'Sam Two', 'Sam', 'Two', '3135550002', 'sam@example.com')`);
    await q("INSERT INTO contact_emails (id, contact_id, email, label, is_primary, email_optout, end_date) VALUES (22, 2, 'sam@example.com', 'Personal', 1, 0, NULL)");
    await q(`INSERT INTO email_credentials (id, email, smtp_host, smtp_port, smtp_user, smtp_pass, provider, from_name, bulk_ok, events_driver) VALUES
      (4, 'ops@firm.test', 'mail.firm.test', 587, 'ops@firm.test', 'x', 'smtp', 'Ops', 0, NULL)`);
    await q(`INSERT INTO users (username, user_real_name, user_name, user_fname, user_lname, user_initials, user_auth, user, email, default_email, phone, default_phone, ringcentral)
             VALUES ('stuart', 'Stuart Sandweiss', 'Stuart', 'Stuart', 'Sandweiss', 'SS', 'authorized', ?, 'stuart@firm.test', NULL, NULL, NULL, 0),
                    ('fred',   'Fred Example',     'Fred',   'Fred',   'Example',   'FE', 'authorized - su', ?, 'fred@firm.test', NULL, NULL, NULL, 0)`, [STUART, FRED]);
    await q("INSERT INTO phone_lines (id, phone_number, provider, display_name, active, credential_id, mms_capable) VALUES (1, '2485550199', 'ringcentral', 'Main', 1, 1, 0)");
  });

  beforeEach(async () => {
    for (const t of ['campaigns', 'campaign_contacts', 'campaign_results', 'scheduled_jobs', 'job_results', 'admin_audit_log', 'brands', 'app_settings']) await q(`DELETE FROM ${t}`);
    brandService.invalidate();
    // no night hours: with none set the default (21:00 to 08:00 firm time) defers every executeSend as firm_closed for 11 hours a day
    await primeFirm({ ...FIRM_CONFIG, firm_night: '[]' });
    await q("INSERT INTO app_settings (`key`, `value`) VALUES ('firm_default_staff', ?)", [String(STUART)]);
    await q(`INSERT INTO brands (id, slug, name, active, phone, staff_user) VALUES
      (?, 'vmc', 'Mediation Brand', 1, '2487832000', ?), (?, 'old', 'Old Brand', 0, NULL, NULL)`, [VMC, FRED, RETIRED]);
    sendEmail = jest.spyOn(emailService, 'sendEmail').mockImplementation(async (db, o) => ({ messageId: `<m-${o.to}>`, provider: 'smtp' }));
    jest.spyOn(emailService, 'sendEmailDirect').mockImplementation(async () => { throw new Error('test: no bulk send here'); });
    sendSms = jest.spyOn(phoneService, 'sendSms').mockImplementation(async () => ({ id: 'p1' }));
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    global.fetch = realFetch;
    resetFirm();
    if (pool) await pool.end();
    expect(escaped).toEqual({ fetch: [], smtp: [] });
  });

  describe('C: createCampaign', () => {
    test('an active brand is stored — as a number or a digit string; none given is NULL', async () => {
      const a = await campaignService.createCampaign(pool, { ...base, brandId: VMC });
      const b = await campaignService.createCampaign(pool, { ...base, brandId: String(VMC) });
      const c = await campaignService.createCampaign(pool, { ...base });
      const e = await campaignService.createCampaign(pool, { ...base, brandId: '' });
      expect((await campRow(a.campaignId)).brand_id).toBe(VMC);
      expect((await campRow(b.campaignId)).brand_id).toBe(VMC);
      expect((await campRow(c.campaignId)).brand_id).toBeNull();
      expect((await campRow(e.campaignId)).brand_id).toBeNull();
      expect(await campaignService.getCampaign(pool, a.campaignId)).toMatchObject({ brand_id: VMC, brand_name: 'Mediation Brand' });
      expect(await campaignService.getCampaign(pool, c.campaignId)).toMatchObject({ brand_id: null, brand_name: null });
    });

    test('refused, nothing written: an unknown brand, a retired one, a malformed id', async () => {
      await q("INSERT INTO app_settings (`key`, `value`) VALUES ('marketing_send_enabled', '1')");
      const cases = [
        [{ brandId: 999 }, { status: 400, code: 'bad_brand' }],
        [{ brandId: RETIRED }, { status: 400, code: 'bad_brand', message: expect.stringMatching(/retired/) }],
        [{ brandId: 'vmc' }, { status: 400, code: 'bad_brand' }],
        [{ brandId: '3 OR 1=1' }, { status: 400, code: 'bad_brand' }],
        [{ brandId: 0 }, { status: 400, code: 'bad_brand' }],
      ];
      for (const [extra, want] of cases) {
        await expect(campaignService.createCampaign(pool, { ...base, ...extra })).rejects.toMatchObject({ name: 'CampaignError', ...want });
      }
      expect(await count()).toBe(0);
      expect((await q('SELECT COUNT(*) n FROM scheduled_jobs'))[0].n).toBe(0);
    });

    test('an SMS campaign takes a brand too', async () => {
      const r = await campaignService.createCampaign(pool, { ...base, type: 'sms', sender: '2485550199', subject: null, body: 'Hi from {{firm.name}}', brandId: VMC });
      expect((await campRow(r.campaignId)).brand_id).toBe(VMC);
    });
  });

  describe('S: executeSend', () => {
    test('a branded email: firm, brand and staff tokens are the brand\'s — body and subject', async () => {
      const r = await campaignService.createCampaign(pool, { ...base, body: `${BODY}<i>[{{brand.name}}]</i>`, brandId: VMC });
      expect(await send(r.campaignId)).toMatchObject({ sent: true });
      const o = sendEmail.mock.calls[0][1];
      expect(o.subject).toBe('From Mediation Brand');
      expect(o.html).toContain('<p>Sam: Mediation Brand / 2487832000 / Fred</p><i>[Mediation Brand]</i>');
      expect(o.html).not.toContain(FIRM_CONFIG.firm_name);
    });

    test('an unbranded campaign sends exactly the firm\'s', async () => {
      const r = await campaignService.createCampaign(pool, { ...base });
      expect(await send(r.campaignId)).toMatchObject({ sent: true });
      const o = sendEmail.mock.calls[0][1];
      expect(o.subject).toBe(`From ${FIRM_CONFIG.firm_name}`);
      expect(o.html).toContain(`<p>Sam: ${FIRM_CONFIG.firm_name} / ${FIRM_CONFIG['fe-firm_phone']} / Stuart</p>`);
      expect(o.html).not.toContain('Mediation Brand');
    });

    test('a branded SMS', async () => {
      await q("INSERT INTO campaigns (campaign_id, type, class, sender, body, status, contact_count, created_by, brand_id) VALUES (50, 'sms', 'operational', '2485550199', '{{firm.name}}: call {{firm.phone}}', 'sending', 1, 9, ?)", [VMC]);
      await q('INSERT INTO campaign_contacts (campaign_id, contact_id) VALUES (50, 2)');
      expect(await send(50)).toMatchObject({ sent: true });
      expect(sendSms.mock.calls[0][3]).toBe('Mediation Brand: call 2487832000');
    });

    test('a brand retired after the campaign was created still sends as that brand', async () => {
      const r = await campaignService.createCampaign(pool, { ...base, brandId: VMC });
      await q('UPDATE brands SET active = 0 WHERE id = ?', [VMC]);
      brandService.invalidate();
      expect(await send(r.campaignId)).toMatchObject({ sent: true });
      expect(sendEmail.mock.calls[0][1].subject).toBe('From Mediation Brand');
    });
  });

  describe('P: previewCampaign', () => {
    const args = { body: BODY, subject: 'From {{firm.name}}', contactId: 2, type: 'email', class: 'operational' };
    test('resolves like the send, with and without a brand', async () => {
      const b = await campaignService.previewCampaign(pool, { ...args, brandId: VMC });
      expect([b.subject, b.body]).toEqual(['From Mediation Brand', '<p>Sam: Mediation Brand / 2487832000 / Fred</p>']);
      const f = await campaignService.previewCampaign(pool, { ...args });
      expect([f.subject, f.body]).toEqual([`From ${FIRM_CONFIG.firm_name}`, `<p>Sam: ${FIRM_CONFIG.firm_name} / ${FIRM_CONFIG['fe-firm_phone']} / Stuart</p>`]);
    });
    test('refusals: a retired brand', async () => {
      await expect(campaignService.previewCampaign(pool, { ...args, brandId: RETIRED })).rejects.toMatchObject({ status: 400, code: 'bad_brand' });
    });
  });

  test('O: compose-options lists the active brands only', async () => {
    await q("INSERT INTO brands (id, slug, name, active) VALUES (9, 'aaa', 'Aardvark Brand', 1)");
    expect((await campaignService.getComposeOptions(pool, STAFF)).brands).toEqual([{ id: 9, name: 'Aardvark Brand' }, { id: VMC, name: 'Mediation Brand' }]);
  });
});
