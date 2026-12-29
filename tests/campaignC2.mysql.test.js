/**
 * YisraMail C2 — the marketing send path on REAL MySQL (ref/YISRAMAIL_DESIGN.md §4.5, §6.4, §6.5
 * "As built (C2)").
 *
 *   S  a marketing send end to end — REAL emailService.sendEmailDirect + the REAL smtp adapter and
 *      SES driver; only nodemailer's transport is a recorder: the footer in the html AND the text,
 *      the unsubscribe URL (href + visible), the three headers exactly, the Reply-To, the tags as
 *      strings, the token row with send_ref = the result id, provider_message_id stored, the
 *      email_log row WITHOUT the body, no signature; the switch '0' still records
 *      marketing_disabled
 *   N  the send-start snapshot is written once and reused after a mid-send settings change
 *   O  consent by topic reaches findOptedOut (klass marketing + topic); an opt_in topic blocks a
 *      destination without state opted_in, sends once it has it
 *   H  the HOLD: a held transport pauses the campaign (its pending sends parked), records nothing,
 *      sends nothing, alerts once a day; createCampaign refuses 422; the thresholds SET it
 *      (complaints > 0.3 %, hard bounces > 5 %, ≥ 200 delivered) and pause every marketing
 *      campaign on the transport; below `enough` or under 0.3 % nothing holds (0.1 % warns)
 *   R  the SU release lifts it, audited in the same transaction, info alert; 409 / 404
 *   A  an account-level SES refusal holds the transport, pauses every marketing campaign on it and
 *      puts the recipient back to pending (reservation cleared, a deferral)
 *   F  the post-render assert: a gutted footer → failed footer_missing, NO provider call; a firm
 *      hole (the builder throws) → failed per recipient, the campaign finalizes, no snapshot
 *   T  the test send: [TEST] subject, the same transport + headers, to the caller; no token row, no
 *      result row, body logged; works with the switch off; campaigns.bulk required
 *   U  a definite transient failure clears the reservation; the retry re-uses the unused token
 *
 * NOTHING CAN SEND: nodemailer.createTransport returns a recorder (no socket); fetch refuses.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3321/yc_c2_test npx jest tests/campaignC2.mysql.test.js --runInBand
 * Its OWN *_test DB family: it drops and rebuilds every table it touches (cloned from
 * ref/database.sql, the consent tables from the P1 migration, then the C1 and C2 migration
 * scripts — idempotent, so the twin is independent of whether the dump carries them yet).
 */
'use strict';

const mockSent = [];
let mockSendImpl = null;
jest.mock('nodemailer', () => {
  const actual = jest.requireActual('nodemailer');
  return {
    ...actual,
    createTransport: jest.fn(() => ({
      sendMail: async (o) => {
        mockSent.push(o);
        if (mockSendImpl) return mockSendImpl(o);
        return { messageId: `<m${mockSent.length}@test>`, response: `250 Ok 0100018b5f6a1b2c-c2c2c2c2-0000-0000-0000-00000000000${mockSent.length % 10}-000000`, accepted: [o.to], rejected: [] };
      },
    })),
  };
});
jest.mock('../lib/taskQueue', () => {
  const actual = jest.requireActual('../lib/taskQueue');
  return { ...actual, enqueueJobDispatch: jest.fn(async () => true) };
});
const realFetch = global.fetch;
global.fetch = async (url) => { throw new Error(`test: network is unreachable (${url})`); };

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[campaignC2.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

const TABLES = ['campaigns', 'campaign_contacts', 'campaign_results', 'scheduled_jobs', 'job_results',
  'contacts', 'contact_phones', 'contact_emails', 'app_settings', 'email_credentials', 'admin_audit_log',
  'users', 'comm_unsub_tokens', 'email_log', 'system_alerts', 'alert_state', 'brands'];

d('C2 marketing send path on real MySQL', () => {
  const mysql = require('mysql2/promise');
  const schema = require('./helpers/commsArchiveSchema');
  const { buildConsentTables } = require('./helpers/consentSchema');
  const { withTransaction } = require('../lib/withTransaction');
  const { encrypt } = require('../lib/credentialCrypto');
  const firmConfig = require('../lib/firmConfig');
  const complianceFooter = require('../lib/complianceFooter');
  const c1Migrate = require('../scripts/yisramailC1Migrate');
  const c2Migrate = require('../scripts/yisramailC2Migrate');
  const c3Migrate = require('../scripts/yisramailC3Migrate');
  const campaignService = require('../services/campaignService');
  const emailService = require('../services/emailService');
  const optout = require('../services/optoutService');
  const unsub = require('../services/unsubService');
  const smtp = require('../services/adapters/email/smtp');

  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const ADMIN = { type: 'jwt', roles: ['admin'], userId: 6, username: 'fred' };
  const STAFF = { type: 'jwt', roles: ['staff'], userId: 9, username: 'sam' };
  const FIRM = {
    firm_name: 'Smith & Jones Law', firm_address: '["100 Main St., #2","Springfield, MI 48000"]',
    'fe-firm_phone': '2485550100', firm_attorney_name: 'Ann Smith', firm_email: 'office@firm.test',
  };
  let direct;

  async function setSettings(map) {
    await q('DELETE FROM app_settings');
    // firm_night '[]': with no row the default night hours defer every send as firm_closed between 21:00 and 08:00 firm time
    for (const [k, v] of Object.entries({ firm_closed_days: '[]', firm_night: '[]', ...map })) await q('INSERT INTO app_settings (`key`, `value`) VALUES (?, ?)', [k, v]);
    firmConfig._test({ db: pool, resetCache: true });
    await firmConfig.prime();
  }
  const ON = (extra = {}) => setSettings({ marketing_send_enabled: '1', ...FIRM, ...extra });
  async function seedCampaign({ id, klass = 'marketing', status = 'sending', sender = 'news@news.test', contacts = [2], topic = 'newsletter',
    body = '<html><body><p>Hi {{contacts.contact_fname}}, news.</p></body></html>', subject = 'News for {{contacts.contact_fname}}' }) {
    await q(`INSERT INTO campaigns (campaign_id, type, class, topic_key, sender, subject, body, status, contact_count, created_by)
             VALUES (?, 'email', ?, ?, ?, ?, ?, ?, ?, 6)`, [id, klass, klass === 'marketing' ? topic : null, sender, subject, body, status, contacts.length]);
    if (contacts.length) await q('INSERT INTO campaign_contacts (campaign_id, contact_id) VALUES ?', [contacts.map((c) => [id, c])]);
  }
  async function sendJob(campaignId, contactId, due = 'NOW()') {
    const [r] = await pool.query(
      `INSERT INTO scheduled_jobs (type, scheduled_time, status, name, data, max_attempts, backoff_seconds, idempotency_key, attempts, execution_count)
       VALUES ('one_time', ${due}, 'pending', ?, ?, 3, 60, ?, 0, 0)`,
      [`campaign:${campaignId}:send:${contactId}`, JSON.stringify({ type: 'campaign_send', campaign_id: campaignId, contact_id: contactId }), `campaign:${campaignId}:${contactId}`]);
    return r.insertId;
  }
  const send = (cid, ctid, meta = {}) => campaignService.executeSend(pool, cid, ctid, { jobId: 500 + ctid, attempt: 1, maxAttempts: 3, ...meta });
  const row = async (cid, ctid) => (await q('SELECT * FROM campaign_results WHERE campaign_id = ? AND contact_id = ?', [cid, ctid]))[0];
  const camp = async (cid) => (await q('SELECT status, send_snapshot FROM campaigns WHERE campaign_id = ?', [cid]))[0];
  const tokens = async (cid) => q('SELECT * FROM comm_unsub_tokens WHERE campaign_id <=> ? ORDER BY created_at, token', [cid]);
  const held = async () => (await q('SELECT held_at, held_reason FROM email_credentials WHERE id = 17'))[0];
  /** email_log is written fire-and-forget by the adapter — bounded wait for n rows. */
  async function logRows(n) {
    for (let i = 0; i < 50; i++) {
      const rows = await q("SELECT * FROM email_log WHERE source = 'outbound-smtp' ORDER BY id");
      if (rows.length >= n) return rows;
      await new Promise((r) => setTimeout(r, 20));
    }
    return q("SELECT * FROM email_log WHERE source = 'outbound-smtp' ORDER BY id");
  }
  /** delivery rows for the threshold tests: n rows of campaign `cid` with the given status / *_at. */
  async function seedDeliveries(cid, startContact, n, kind) {
    const vals = [];
    for (let i = 0; i < n; i++) {
      const at = 'UTC_TIMESTAMP(3) - INTERVAL 1 HOUR';
      vals.push(`(${cid}, ${startContact + i}, 'sent', NOW() - INTERVAL 2 HOUR, ${kind === 'delivered' ? `'delivered', ${at}, NULL, NULL` : kind === 'complained' ? `'complained', ${at}, NULL, ${at}` : `'bounced_hard', NULL, ${at}, NULL`})`);
    }
    await q(`INSERT INTO campaign_results (campaign_id, contact_id, status, sent_at, delivery_status, delivered_at, bounced_at, complained_at) VALUES ${vals.join(',')}`);
  }

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 6, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    pool.withTransaction = (fn, opts) => withTransaction(pool, fn, opts);
    await schema.build(pool, TABLES);
    await buildConsentTables(q);
    const c = await pool.getConnection();
    try {
      expect((await c1Migrate.run(c, { apply: true, say: () => {} })).ok).toBe(true);
      expect((await c2Migrate.run(c, { apply: true, say: () => {} })).ok).toBe(true);
      // C3's campaigns.design_id (createCampaign INSERTs it) + email_designs — idempotent.
      expect((await c3Migrate.run(c, { apply: true, say: () => {} })).ok).toBe(true);
    } finally { c.release(); }
    await q(`INSERT INTO contacts (contact_id, contact_name, contact_fname, contact_lname, contact_phone, contact_email) VALUES
      (1, 'Pat One', 'Pat', 'One', '3135550001', 'pat@example.com'),
      (2, 'Sam Two', 'Sam', 'Two', '3135550002', 'sam@example.com'),
      (3, 'Ann Three', 'Ann', 'Three', '3135550003', 'ann@example.com'),
      (4, 'Bo Four', 'Bo', 'Four', '3135550004', 'bo@example.com')`);
    await q(`INSERT INTO contact_emails (id, contact_id, email, label, is_primary, email_optout, end_date) VALUES
      (21, 1, 'pat@example.com', 'Personal', 1, 1, NULL), (22, 2, 'sam@example.com', 'Personal', 1, 0, NULL),
      (23, 3, 'ann@example.com', 'Personal', 1, 0, NULL), (24, 4, 'bo@example.com', 'Personal', 1, 0, NULL)`);
    await q(`INSERT INTO email_credentials (id, email, smtp_host, smtp_port, smtp_user, smtp_pass, smtp_secure, provider, from_name, bulk_ok, events_driver, driver_config, signature_html) VALUES
      (4, 'ops@firm.test', 'mail.firm.test', 587, 'ops@firm.test', ?, 0, 'smtp', 'Ops', 0, NULL, NULL, NULL),
      (17, 'news@news.test', 'email-smtp.test', 587, 'AKIA', ?, 0, 'smtp', 'Firm News', 1, 'ses', '{"configuration_set":"yisramail-marketing"}', '<p>SIGNATURE-MUST-NOT-APPEAR</p>'),
      (18, 'news@brand.test', 'email-smtp.test', 587, 'AKIA', ?, 0, 'smtp', 'Mediation Brand', 1, 'ses', '{"configuration_set":"yisramail-marketing"}', NULL)`,
    [encrypt('pw'), encrypt('pw'), encrypt('pw')]);   // 18: a brand's own transport (BR14), claimed by the brand block's seedBrand
    await q(`INSERT INTO users (username, user_type, user_name, user_fname, user_lname, user_initials, user_auth, user, email, ringcentral, roles) VALUES
      ('fred', 1, 'Fred', 'Fred', 'F', 'FF', 'authorized', 6, 'fred@firm.test', 0, 'admin'),
      ('sam', 1, 'Sam', 'Sam', 'S', 'SS', 'authorized', 9, 'samstaff@firm.test', 0, 'staff')`);
    await q("INSERT INTO comm_topics (topic_key, channel, label, consent_model, active) VALUES ('vip', 'email', 'VIP list', 'opt_in', 1) ON DUPLICATE KEY UPDATE label = VALUES(label)");
    const [[news]] = await pool.query("SELECT topic_key, consent_model, active FROM comm_topics WHERE topic_key = 'newsletter'");
    expect(news).toMatchObject({ consent_model: 'opt_out', active: 1 });   // seeded by the P1 migration
  });

  beforeEach(async () => {
    for (const t of ['campaigns', 'campaign_contacts', 'campaign_results', 'scheduled_jobs', 'admin_audit_log', 'comm_unsub_tokens', 'email_log', 'system_alerts', 'alert_state']) await q(`DELETE FROM ${t}`);
    await q("DELETE FROM comm_consent_state WHERE destination <> 'pat@example.com'");
    await q("DELETE FROM comm_consent_events WHERE destination <> 'pat@example.com'");
    await q('UPDATE email_credentials SET held_at = NULL, held_reason = NULL');
    await ON();
    mockSent.length = 0;
    mockSendImpl = null;
    direct = jest.spyOn(emailService, 'sendEmailDirect');                    // calls through
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    firmConfig._test({ db: null, resetCache: true });
    global.fetch = realFetch;
    if (pool) await pool.end();
  });

  // ── S ────────────────────────────────────────────────────────────────────
  describe('S: a marketing send end to end', () => {
    test('footer in html AND text, URL href + visible, headers exact, Reply-To, string tags, token send_ref, provider id, email_log without body, no signature', async () => {
      await seedCampaign({ id: 90 });
      const out = await send(90, 2);
      expect(out).toMatchObject({ sent: true });

      const r = await row(90, 2);
      expect(r.status).toBe('sent');
      const [tok] = await tokens(90);
      expect(tok).toMatchObject({ destination: 'sam@example.com', topic_key: 'newsletter', campaign_id: 90, contact_id: 2, send_ref: String(r.result_id), used_at: null });
      const url = unsub.urlFor(tok.token);

      expect(direct).toHaveBeenCalledTimes(1);
      const [, rowArg, o] = direct.mock.calls[0];
      expect(rowArg.id).toBe(17);
      expect(o.bulk).toBe(true);
      expect(o.headers).toEqual({ 'List-Unsubscribe': `<${url}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click', 'List-Id': '<newsletter.news.test>' });
      expect(o.reply_to).toBe('office@firm.test');
      expect(o.tags).toEqual({ campaign_id: '90', result_id: String(r.result_id) });
      for (const v of Object.values(o.tags)) expect(typeof v).toBe('string');
      expect(o.log_body).toBe(false);
      expect(o.signature).toBeUndefined();
      expect(o.subject).toBe('News for Sam');

      const footer = complianceFooter.buildComplianceFooter({ unsubscribeUrl: url, preferencesUrl: unsub.preferencesUrlFor(tok.token),
        topic: { topic_key: 'newsletter', label: 'Newsletter', consent_model: 'opt_out' } });
      expect(o.html).toContain(footer.html);
      expect(o.html).toContain(`href="${url}"`);
      expect(o.html.indexOf(footer.html)).toBeLessThan(o.html.indexOf('</body>'));      // before </body>, never after </html>
      expect(o.html.trim().endsWith('</html>')).toBe(true);
      expect(o.text).toContain(footer.text);
      expect(o.text).toContain(url);
      expect(o.text).toMatch(/^Hi Sam, news\./);
      expect(o.html).not.toMatch(/SIGNATURE-MUST-NOT-APPEAR/);

      // what actually went to the transport (the real adapter + SES driver)
      expect(mockSent).toHaveLength(1);
      const m = mockSent[0];
      expect(m.headers).toMatchObject({ 'List-Unsubscribe': `<${url}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click', 'List-Id': '<newsletter.news.test>', 'X-SES-CONFIGURATION-SET': 'yisramail-marketing' });
      expect(m.replyTo).toBe('office@firm.test');
      expect(m.text).toBe(o.text);
      expect(m.to).toBe('sam@example.com');

      expect(r.provider_message_id).toBe('0100018b5f6a1b2c-c2c2c2c2-0000-0000-0000-000000000001-000000');
      const logs = await logRows(1);
      expect(logs).toHaveLength(1);
      expect(logs[0].body).toBe(smtp.LOG_BODY_OMITTED);
      expect(logs[0].body).not.toMatch(/Hi Sam/);
      expect(JSON.parse(logs[0].delivery_info).response).toMatch(/^250 Ok/);
      expect(logs[0].to_email).toBe('sam@example.com');
      expect((await camp(90)).status).toBe('sent');
    });

    test('the switch not exactly "1" still records skipped marketing_disabled, nothing minted or sent', async () => {
      await setSettings({ ...FIRM, marketing_send_enabled: '0' });
      await seedCampaign({ id: 91 });
      expect(await send(91, 2)).toEqual({ skipped: true, reason: 'marketing_disabled' });
      expect(JSON.parse(JSON.stringify((await row(91, 2)).result_meta))).toEqual({ reason: 'marketing_disabled' });
      expect(await tokens(91)).toEqual([]);
      expect(direct).not.toHaveBeenCalled();
      expect(mockSent).toHaveLength(0);
    });

    test('the footer slot marker takes the footer where the body put it', async () => {
      await seedCampaign({ id: 92, body: `<div class="card"><p>Hi</p>${campaignService.FOOTER_SLOT}</div><p>outside</p>` });
      await send(92, 2);
      const o = direct.mock.calls[0][2];
      expect(o.html).not.toContain(campaignService.FOOTER_SLOT);
      expect(o.html.indexOf('data-yc-compliance-footer')).toBeLessThan(o.html.indexOf('</div><p>outside'));
    });
  });

  // ── N ────────────────────────────────────────────────────────────────────
  describe('N: the send-start snapshot', () => {
    test('written once at the first send and reused after a settings change mid-send — the campaign never splits', async () => {
      await seedCampaign({ id: 100, contacts: [2, 3] });
      expect((await camp(100)).send_snapshot).toBeNull();
      await send(100, 2);
      const snap1 = (await camp(100)).send_snapshot;
      expect(snap1).toMatchObject({ v: 1, firm: { name: 'Smith & Jones Law', attorney_name: 'Ann Smith' }, topic: { topic_key: 'newsletter', consent_model: 'opt_out' },
        reply_to: 'office@firm.test', list_id: '<newsletter.news.test>', subject: 'News for {{contacts.contact_fname}}', token_placeholder: '{token}' });
      expect(snap1.html).toContain('data-yc-compliance-footer');
      expect(snap1.html).toContain('/u/{token}');
      expect(snap1.text).toContain('Responsible attorney: Ann Smith');

      // mid-send: the firm's name, attorney and reply-to change
      await ON({ firm_name: 'Renamed Firm LLC', firm_attorney_name: 'Bob Other', marketing_reply_to: 'elsewhere@firm.test' });
      expect(complianceFooter.firmValues().name).toBe('Renamed Firm LLC');
      await send(100, 3);
      const second = direct.mock.calls[1][2];
      expect(second.html).toContain('Smith &amp; Jones Law');
      expect(second.html).toContain('Responsible attorney: Ann Smith');
      expect(second.html).not.toMatch(/Renamed Firm|Bob Other/);
      expect(second.text).not.toMatch(/Renamed Firm|Bob Other/);
      expect(second.reply_to).toBe('office@firm.test');
      expect((await camp(100)).send_snapshot).toEqual(snap1);
      // a NEW campaign takes the new values
      await seedCampaign({ id: 101 });
      await send(101, 2);
      expect(direct.mock.calls[2][2].html).toContain('Renamed Firm LLC');
      expect(direct.mock.calls[2][2].reply_to).toBe('elsewhere@firm.test');
    });
  });

  // ── O ────────────────────────────────────────────────────────────────────
  describe('O: consent by topic', () => {
    test('findOptedOut is asked as marketing + the topic; a marketing opt-out is skipped, never minted or sent', async () => {
      const spy = jest.spyOn(optout, 'findOptedOut');
      await seedCampaign({ id: 110, contacts: [1] });
      expect(await send(110, 1)).toEqual({ skipped: true, reason: 'email_optout' });
      expect(spy).toHaveBeenCalledWith(pool, 'email', 'pat@example.com', { klass: 'marketing', topic: 'newsletter' });
      expect(await tokens(110)).toEqual([]);
      expect(mockSent).toHaveLength(0);
    });

    test('an opt_in topic blocks a destination without state opted_in, and sends once it has it', async () => {
      await seedCampaign({ id: 111, topic: 'vip', contacts: [3] });
      expect(await send(111, 3)).toEqual({ skipped: true, reason: 'email_optout' });
      expect(mockSent).toHaveLength(0);
      await seedCampaign({ id: 112, topic: 'vip', contacts: [3] });
      await withTransaction(pool, (conn) => optout.recordConsent(conn, { channel: 'email', destination: 'ann@example.com', scope: 'vip', action: 'opt_in', source: 'staff' }));
      expect(await send(112, 3)).toMatchObject({ sent: true });
      // an opt_in topic: no advertisement label in the footer
      expect(direct.mock.calls[0][2].html).not.toMatch(/>Advertisement</);
    });
  });

  // ── H ────────────────────────────────────────────────────────────────────
  describe('H: the transport hold', () => {
    test('a held transport: the campaign pauses (pending sends parked), nothing recorded or sent, one error alert a day; create refuses 422', async () => {
      await q("UPDATE email_credentials SET held_at = UTC_TIMESTAMP(), held_reason = 'complaint rate 0.40%' WHERE id = 17");
      await seedCampaign({ id: 120, contacts: [2, 3] });
      await sendJob(120, 3);
      const out = await send(120, 2);
      expect(out).toMatchObject({ deferred: true, reason: 'transport_held' });
      expect(out.retryAtMs - Date.now()).toBeGreaterThan(campaignService.PAUSED_DEFER_MS - 1000);
      expect((await camp(120)).status).toBe('paused');
      expect(await row(120, 2)).toBeUndefined();
      expect(await tokens(120)).toEqual([]);
      expect(mockSent).toHaveLength(0);
      const [job] = await q("SELECT scheduled_time >= ? AS parked FROM scheduled_jobs WHERE name = 'campaign:120:send:3'", [campaignService.PARKED_AFTER]);
      expect(Number(job.parked)).toBe(1);
      // the backstop job comes back while still held: still nothing, still ONE alert today
      await q("UPDATE campaigns SET status = 'sending' WHERE campaign_id = 120");
      expect(await send(120, 2)).toMatchObject({ deferred: true, reason: 'transport_held' });
      const alerts = await q("SELECT severity, kind FROM system_alerts WHERE kind = 'mail_transport_held'");
      expect(alerts).toEqual([{ severity: 'error', kind: 'mail_transport_held' }]);
      // a new marketing campaign on it is refused
      await expect(campaignService.createCampaign(pool, { type: 'email', sender: 'news@news.test', subject: 'S', body: '<p>b</p>', contactIds: [2], createdBy: 6, klass: 'marketing', topicKey: 'newsletter', auth: ADMIN }))
        .rejects.toMatchObject({ status: 422, code: 'transport_held', extra: { held_reason: 'complaint rate 0.40%' } });
    });

    test('complaints > 0.3 % with ≥ 200 delivered SET the hold and pause every marketing campaign on the transport', async () => {
      await seedCampaign({ id: 130, status: 'sent', contacts: [] });
      await seedDeliveries(130, 1000, 299, 'delivered');
      await seedDeliveries(130, 2000, 1, 'complained');                           // 1 / 300 delivered = 0.33 %
      await seedCampaign({ id: 131, contacts: [2] });
      await seedCampaign({ id: 132, contacts: [3] });                             // a sibling on the same transport
      await seedCampaign({ id: 133, klass: 'operational', sender: 'ops@firm.test', contacts: [4] });
      expect(await send(131, 2)).toMatchObject({ deferred: true, reason: 'transport_held' });
      const h = await held();
      expect(h.held_at).not.toBeNull();
      expect(h.held_reason).toMatch(/^complaint rate 0\.33%/);
      expect((await camp(131)).status).toBe('paused');
      expect((await camp(132)).status).toBe('paused');
      expect((await camp(133)).status).toBe('sending');
      expect(mockSent).toHaveLength(0);
      expect(await q("SELECT severity FROM system_alerts WHERE kind = 'mail_transport_held'")).toEqual([{ severity: 'error' }]);
    });

    test('hard bounces > 5 % with ≥ 200 delivered SET the hold', async () => {
      await seedCampaign({ id: 134, status: 'sent', contacts: [] });
      await seedDeliveries(134, 1000, 200, 'delivered');
      await seedDeliveries(134, 3000, 11, 'bounced_hard');                        // 11 / 211 = 5.2 %
      await seedCampaign({ id: 135, contacts: [2] });
      expect(await send(135, 2)).toMatchObject({ deferred: true, reason: 'transport_held' });
      expect((await held()).held_reason).toMatch(/^hard-bounce rate 5\.21%/);
    });

    test('below `enough` nothing holds; 0.2 % complaints only warns (once) and the send goes', async () => {
      await seedCampaign({ id: 136, status: 'sent', contacts: [] });
      await seedDeliveries(136, 1000, 190, 'delivered');
      await seedDeliveries(136, 2000, 9, 'complained');                           // 9 / 199 — but 199 < 200
      await seedCampaign({ id: 137, contacts: [2] });
      expect(await send(137, 2)).toMatchObject({ sent: true });
      expect((await held()).held_at).toBeNull();

      await q('DELETE FROM campaign_results WHERE campaign_id = 136');
      await seedDeliveries(136, 1000, 499, 'delivered');
      await seedDeliveries(136, 2000, 1, 'complained');                           // 1 / 500 = 0.2 %
      await seedCampaign({ id: 138, contacts: [2, 3] });
      expect(await send(138, 2)).toMatchObject({ sent: true });
      expect(await send(138, 3)).toMatchObject({ sent: true });
      expect((await held()).held_at).toBeNull();
      expect(await q("SELECT severity FROM system_alerts WHERE kind = 'mail_complaint_rate'")).toEqual([{ severity: 'warning' }]);
    });
  });

  // ── R ────────────────────────────────────────────────────────────────────
  describe('R: the SU release', () => {
    test('lifts the hold, audited in the same transaction, info alert; campaigns stay paused; 409 when not held, 404 unknown', async () => {
      await q("UPDATE email_credentials SET held_at = UTC_TIMESTAMP(), held_reason = 'hard-bounce rate 6%' WHERE id = 17");
      await seedCampaign({ id: 140, status: 'paused' });
      // a marketing campaign does not resume onto a held transport
      await expect(campaignService.resumeCampaign(pool, 140)).rejects.toMatchObject({ status: 422, code: 'transport_held', extra: { held_reason: 'hard-bounce rate 6%' } });
      expect((await camp(140)).status).toBe('paused');
      const out = await campaignService.releaseTransport(pool, 17, { auth: ADMIN, request: { route: 'POST /api/campaigns/transports/17/release', method: 'POST', ip: '1.2.3.4', userAgent: 'jest' } });
      expect(out).toMatchObject({ released: true, credential_id: 17, held_reason: 'hard-bounce rate 6%' });
      expect(await held()).toEqual({ held_at: null, held_reason: null });
      const audit = await q('SELECT tool, user_id, status, details FROM admin_audit_log');
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ tool: 'mail_transport_release', status: 'success', details: expect.objectContaining({ credential_id: 17, held_reason: 'hard-bounce rate 6%' }) });
      expect(await q("SELECT severity FROM system_alerts WHERE kind = 'mail_transport_released'")).toEqual([{ severity: 'info' }]);
      expect((await camp(140)).status).toBe('paused');
      await expect(campaignService.releaseTransport(pool, 17, { auth: ADMIN })).rejects.toMatchObject({ status: 409, code: 'not_held' });
      await expect(campaignService.releaseTransport(pool, 999, { auth: ADMIN })).rejects.toMatchObject({ status: 404 });
      expect(await q('SELECT COUNT(*) n FROM admin_audit_log')).toEqual([{ n: 1 }]);
      // released + resumed → it sends
      await campaignService.resumeCampaign(pool, 140);
      expect(await send(140, 2)).toMatchObject({ sent: true });
    });

    test('an audit failure leaves the transport held (the write and the audit commit together)', async () => {
      await q("UPDATE email_credentials SET held_at = UTC_TIMESTAMP(), held_reason = 'x' WHERE id = 17");
      const broken = {
        query: (sql, p) => pool.query(sql, p),
        withTransaction: (fn, o) => withTransaction(pool, (conn) => fn({ query: (sql, p) => (/admin_audit_log/.test(sql) ? Promise.reject(new Error('audit down')) : conn.query(sql, p)) }), o),
      };
      await expect(campaignService.releaseTransport(broken, 17, { auth: ADMIN })).rejects.toThrow('audit down');
      expect((await held()).held_reason).toBe('x');
    });
  });

  // ── A ────────────────────────────────────────────────────────────────────
  describe('A: account-level refusal', () => {
    test('an SES "sending paused" 554 holds the transport, pauses every marketing campaign on it, the recipient back to pending', async () => {
      await seedCampaign({ id: 150, contacts: [2, 3] });
      await seedCampaign({ id: 151, contacts: [4] });
      await seedCampaign({ id: 152, klass: 'operational', sender: 'ops@firm.test', contacts: [4] });
      mockSendImpl = () => { throw Object.assign(new Error('Message rejected: Sending paused for this account. For more information, please check the AWS Support Center.'), { code: 'EMESSAGE', responseCode: 554, response: '554 Message rejected: Sending paused for this account. For more information, please check the AWS Support Center.', command: 'DATA' }); };
      const out = await send(150, 2);
      expect(out).toMatchObject({ deferred: true, reason: 'account_paused' });
      expect(await row(150, 2)).toBeUndefined();                                  // reservation cleared — pending again
      expect((await held()).held_reason).toMatch(/account level: 554 Message rejected: Sending paused/);
      expect((await camp(150)).status).toBe('paused');
      expect((await camp(151)).status).toBe('paused');
      expect((await camp(152)).status).toBe('sending');
      expect(await q("SELECT severity FROM system_alerts WHERE kind = 'mail_transport_held'")).toEqual([{ severity: 'error' }]);
      expect(mockSent).toHaveLength(1);
    });

    test('an AMBIGUOUS error whose text matches the pause family stays unknown — never re-pended, no hold (at most once)', async () => {
      await seedCampaign({ id: 154, contacts: [2] });
      mockSendImpl = () => { throw Object.assign(new Error('Connection closed unexpectedly after: Sending paused for this account'), { code: 'ECONNECTION' }); };
      expect(await send(154, 2)).toMatchObject({ unknown: true, reason: 'provider_ambiguous' });
      expect((await row(154, 2)).status).toBe('unknown');
      expect((await held()).held_at).toBeNull();
      expect((await camp(154)).status).not.toBe('paused');
    });

    test('an ordinary permanent 554 (unverified address) is still a per-recipient failure, no hold', async () => {
      await seedCampaign({ id: 153, contacts: [2] });
      mockSendImpl = () => { throw Object.assign(new Error('Message rejected: Email address is not verified.'), { code: 'EMESSAGE', responseCode: 554, response: '554 Message rejected: Email address is not verified.' }); };
      expect(await send(153, 2)).toMatchObject({ failed: true });
      expect((await held()).held_at).toBeNull();
      expect((await row(153, 2)).status).toBe('failed');
    });
  });

  // ── F ────────────────────────────────────────────────────────────────────
  describe('F: fail closed on the footer', () => {
    test('a gutted footer fails the post-render assert: failed footer_missing, NO provider call', async () => {
      await seedCampaign({ id: 160, contacts: [2] });
      const real = complianceFooter.buildComplianceFooter;
      jest.spyOn(complianceFooter, 'buildComplianceFooter').mockImplementation((o) => {
        const f = real(o);
        // the snapshot's copy builds normally; the per-recipient one loses its link
        return /\/u\/\{token\}/.test(o.unsubscribeUrl) ? f : { html: '<div data-yc-compliance-footer="1">gutted</div>', text: '--\ngutted' };
      });
      const out = await send(160, 2);
      expect(out).toMatchObject({ failed: true, reason: 'footer_missing' });
      const r = await row(160, 2);
      expect(r.status).toBe('failed');
      expect(r.error).toMatch(/^footer_missing: post-render check failed/);
      expect(direct).not.toHaveBeenCalled();
      expect(mockSent).toHaveLength(0);
      expect((await camp(160)).status).toBe('failed');
    });

    test('a firm hole (the builder throws) fails each recipient, the campaign finalizes, no snapshot is written', async () => {
      await ON({ firm_attorney_name: '' });
      await seedCampaign({ id: 161, contacts: [2, 3] });
      expect(await send(161, 2)).toMatchObject({ failed: true, reason: 'footer_missing' });
      expect(await send(161, 3)).toMatchObject({ failed: true, reason: 'footer_missing' });
      expect((await row(161, 2)).error).toMatch(/firm_attorney_name is not set/);
      const c = await camp(161);
      expect(c.send_snapshot).toBeNull();
      expect(c.status).toBe('failed');
      expect(mockSent).toHaveLength(0);
    });
  });

  // ── B (brands BR9) ───────────────────────────────────────────────────────
  describe('B: a marketing campaign sent as a brand', () => {
    const brandService = require('../services/brandService');
    const VMC = 3;
    const FOOTER = { attorney_name: { mode: 'none' }, debt_relief_statement: { mode: 'own', text: 'Mediation is not legal advice.' } };
    const BODY = '<html><body><p>Hi {{contacts.contact_fname}} from {{firm.name}} at {{firm.postal_address}}.</p></body></html>';
    async function seedBrand(footer = FOOTER, extra = {}) {
      await q('DELETE FROM brands');
      await q("INSERT INTO brands (id, slug, name, active, marketing_sender, phone, postal_address, marketing_footer) VALUES (?, ?, ?, 1, 'news@brand.test', ?, ?, ?)",
        [VMC, 'vmc', 'Mediation Brand', extra.phone === undefined ? '3135550199' : extra.phone,
          JSON.stringify(extra.address === undefined ? ['9 Brand Ave', 'Novi, MI 48375'] : extra.address), footer == null ? null : JSON.stringify(footer)]);
      brandService.invalidate();
    }
    const snapOf = async (cid) => { const s = (await camp(cid)).send_snapshot; return typeof s === 'string' ? JSON.parse(s) : s; };
    afterEach(async () => { await q('DELETE FROM brands'); brandService.invalidate(); });

    test('createCampaign stores a marketing campaign\'s brand; the send is the brand\'s — name, address, phone, its own statement, no attorney line — and is frozen', async () => {
      await seedBrand();
      const made = await campaignService.createCampaign(pool, { type: 'email', klass: 'marketing', topicKey: 'newsletter', sender: 'news@brand.test',
        subject: 'News from {{firm.name}}', body: BODY, contactIds: [2, 3], createdBy: 6, auth: ADMIN, brandId: VMC });
      const cid = made.campaignId;
      expect((await q('SELECT class, brand_id FROM campaigns WHERE campaign_id = ?', [cid]))[0]).toEqual({ class: 'marketing', brand_id: VMC });
      await q("UPDATE campaigns SET status = 'sending' WHERE campaign_id = ?", [cid]);

      expect(await send(cid, 2)).toMatchObject({ sent: true });
      const o = direct.mock.calls[0][2];
      expect(o.subject).toBe('News from Mediation Brand');
      expect(o.html).toContain('<p>Hi Sam from Mediation Brand at 9 Brand Ave, Novi, MI 48375.</p>');
      expect(o.html).toContain('Mediation Brand · 9 Brand Ave, Novi, MI 48375 · (313) 555-0199');
      expect(o.html).toContain('email from Mediation Brand.');
      expect(o.html).toContain('<p style="margin:0 0 6px;font-size:12px;line-height:1.5;color:#6b7280;font-family:Arial,Helvetica,sans-serif">Mediation is not legal advice.</p>');
      for (const part of [o.html, o.text]) {
        expect(part).not.toMatch(/Responsible attorney/);
        expect(part).not.toMatch(/Ann Smith/);
        expect(part).not.toMatch(/debt relief agency/);
        expect(part).not.toMatch(/Smith &(amp;)? Jones/);
        expect(part).toMatch(/Advertisement/);          // the label was left as the firm's
      }
      expect(o.text).toContain('Mediation is not legal advice.');
      expect(o.from).toBe('news@brand.test');             // BR14: the brand's own transport
      expect('reply_to' in o).toBe(false);                // a brand with no reply address and no email: none — never the firm's

      const snap = await snapOf(cid);
      expect(snap.brand_id).toBe(VMC);
      expect(snap.omit).toEqual(['attorney_name']);
      expect(snap.firm).toEqual({ name: 'Mediation Brand', postal_address: '9 Brand Ave, Novi, MI 48375', phone: '3135550199',
        attorney_name: null, debt_relief_statement: 'Mediation is not legal advice.', ad_label: 'Advertisement' });
      expect(snap.html).not.toMatch(/Responsible attorney/);

      // Frozen: the brand is renamed and gets its attorney line back mid-send — the second recipient reads the snapshot.
      await q("UPDATE brands SET name = 'Renamed', marketing_footer = NULL WHERE id = ?", [VMC]);
      brandService.invalidate();
      expect(await send(cid, 3)).toMatchObject({ sent: true });
      const o2 = direct.mock.calls[1][2];
      expect(o2.html).toContain('Hi Ann from Mediation Brand at');
      expect(o2.html).not.toMatch(/Responsible attorney|Renamed/);
    });

    test('the footer is written through brandService and read back as stored — JSON in, the same object out, NULL when cleared', async () => {
      await seedBrand(null);
      const saved = await brandService.update(pool, VMC, { marketing_footer: FOOTER }, 6);
      expect(saved.marketing_footer).toEqual(FOOTER);
      expect((await q('SELECT JSON_TYPE(marketing_footer) t, JSON_EXTRACT(marketing_footer, \'$.attorney_name.mode\') m FROM brands WHERE id = ?', [VMC]))[0]).toEqual({ t: 'OBJECT', m: 'none' });
      expect((await brandService.getCached(pool, VMC)).marketing_footer).toEqual(FOOTER);
      expect(brandService.marketingValues(await brandService.getCached(pool, VMC)).omit).toEqual(['attorney_name']);
      const made = await brandService.create(pool, { slug: 'two', name: 'Two', marketing_footer: { ad_label: { mode: 'own', text: 'Sponsored' } } }, 6);
      expect(made.marketing_footer).toEqual({ ad_label: { mode: 'own', text: 'Sponsored' } });
      expect((await brandService.update(pool, VMC, { marketing_footer: { attorney_name: { mode: 'firm' } } }, 6)).marketing_footer).toBeNull();
      await expect(brandService.update(pool, VMC, { marketing_footer: { ad_label: { mode: 'own', text: '' } } }, 6)).rejects.toMatchObject({ status: 400 });
    });

    test('a brand with no footer of its own keeps the firm\'s three lines; a brand without an address or phone keeps the firm\'s', async () => {
      await seedBrand(null, { phone: null, address: null });
      await seedCampaign({ id: 91, body: BODY });
      await q("UPDATE campaigns SET brand_id = ?, sender = 'news@brand.test' WHERE campaign_id = 91", [VMC]);
      expect(await send(91, 2)).toMatchObject({ sent: true });
      const o = direct.mock.calls[0][2];
      expect(o.html).toContain('Mediation Brand · 100 Main St., #2, Springfield, MI 48000 · (248) 555-0100');
      expect(o.html).toContain('Responsible attorney: Ann Smith');
      expect(o.html).toContain(complianceFooter.DEFAULTS.debt_relief_statement);
      expect((await snapOf(91)).omit).toEqual([]);
    });

    test('the snapshot reads the brand row itself, not the 60 s brand cache: a footer fixed a moment ago is the one frozen', async () => {
      await seedBrand();
      expect((await brandService.getCached(pool, VMC)).name).toBe('Mediation Brand');          // the cache now holds the old row
      await q("UPDATE brands SET name = 'Fixed Name', marketing_footer = NULL WHERE id = ?", [VMC]);   // another instance's write: no invalidate here
      await seedCampaign({ id: 95 });
      await q("UPDATE campaigns SET brand_id = ?, sender = 'news@brand.test' WHERE campaign_id = 95", [VMC]);
      expect(await send(95, 2)).toMatchObject({ sent: true });
      const snap = await snapOf(95);
      expect([snap.firm.name, snap.firm.attorney_name, snap.omit]).toEqual(['Fixed Name', 'Ann Smith', []]);
    });

    test('all three left out: no attorney, no statement, no label — the unsubscribe links, the name and the address stay', async () => {
      await seedBrand({ attorney_name: { mode: 'none' }, debt_relief_statement: { mode: 'none' }, ad_label: { mode: 'none' } });
      await seedCampaign({ id: 92 });
      await q("UPDATE campaigns SET brand_id = ?, sender = 'news@brand.test' WHERE campaign_id = 92", [VMC]);
      expect(await send(92, 2)).toMatchObject({ sent: true });
      const o = direct.mock.calls[0][2];
      const [tok] = await tokens(92);
      for (const part of [o.html, o.text]) {
        expect(part).not.toMatch(/Responsible attorney|debt relief|Advertisement/i);
        expect(part).toContain(unsub.urlFor(tok.token));
        expect(part).toContain('Mediation Brand · 9 Brand Ave, Novi, MI 48375');
      }
    });

    test('a body that names a line the brand leaves out is not sent: failed, no provider call', async () => {
      await seedBrand();
      await seedCampaign({ id: 93, body: '<html><body><p>Ask {{firm.attorney_name}}.</p></body></html>' });
      await q("UPDATE campaigns SET brand_id = ?, sender = 'news@brand.test' WHERE campaign_id = 93", [VMC]);
      const out = await send(93, 2);
      expect(out.sent).not.toBe(true);
      expect(direct).not.toHaveBeenCalled();
      expect((await row(93, 2)).status).toBe('failed');
    });

    test('an unbranded campaign is what it was: the firm\'s footer and Reply-To, a snapshot with no brand_id and no omit — with a brand and its transport present', async () => {
      await seedBrand();   // BR14: brands IS read now (is the transport a brand's?) — the firm's own is not, and nothing else changes
      try {
        await seedCampaign({ id: 94, body: BODY });
        expect(await send(94, 2)).toMatchObject({ sent: true });
        const o = direct.mock.calls[0][2];
        expect(o.html).toContain('Hi Sam from Smith &amp; Jones Law at');
        expect(o.html).toContain('Responsible attorney: Ann Smith');
        const snap = await snapOf(94);
        expect(Object.keys(snap).sort()).toEqual(['firm', 'html', 'list_id', 'reply_to', 'sender', 'subject', 'taken_at', 'text', 'token_placeholder', 'topic', 'v']);
        expect(snap.firm).toEqual(complianceFooter.firmValues());
        expect([snap.sender, snap.reply_to, o.from]).toEqual(['news@news.test', 'office@firm.test', 'news@news.test']);
      } finally { await q('DELETE FROM brands'); }
    });

    // T8d-5: the firm's own switch. Off is frozen as a brand's "none" always was: null beside the omit.
    test('the ad label left out (marketing_ad_label_off = 1): no label is mailed, the snapshot holds the omit, and a setting change mid-send does not bring it back', async () => {
      await ON({ marketing_ad_label_off: '1' });
      try {
        await seedCampaign({ id: 95, contacts: [2, 3], body: BODY });
        expect(await send(95, 2)).toMatchObject({ sent: true });
        const o = direct.mock.calls[0][2];
        expect(o.html).toContain('data-yc-compliance-footer');
        expect(o.html + o.text).not.toMatch(/Advertisement|text-transform:uppercase/);
        expect(o.text).toContain("--\nYou're receiving this");
        const snap = await snapOf(95);
        expect(Object.keys(snap).sort()).toEqual(['firm', 'html', 'list_id', 'omit', 'reply_to', 'sender', 'subject', 'taken_at', 'text', 'token_placeholder', 'topic', 'v']);
        expect([snap.firm.ad_label, snap.omit]).toEqual([null, ['ad_label']]);
        expect(snap.html + snap.text).not.toMatch(/Advertisement/);
        // switched back on mid-send: the second recipient gets the campaign's footer, not today's
        await ON();
        direct.mockClear();
        expect(await send(95, 3)).toMatchObject({ sent: true });
        expect(direct.mock.calls[0][2].html + direct.mock.calls[0][2].text).not.toMatch(/Advertisement/);
        // and a campaign that starts now carries it
        await seedCampaign({ id: 96, body: BODY });
        direct.mockClear();
        expect(await send(96, 2)).toMatchObject({ sent: true });
        expect(direct.mock.calls[0][2].text).toContain('--\nAdvertisement\n');
        expect(Object.keys(await snapOf(96))).not.toContain('omit');
      } finally { await ON(); }
    });

    test('preview and the test send read the brand now; a retired brand is refused', async () => {
      await seedBrand();
      const p = await campaignService.previewCampaign(pool, { body: '<p>{{firm.name}} / {{firm.debt_relief_statement}} / {{firm.attorney_name}}</p>', subject: '{{firm.name}}',
        contactId: 2, type: 'email', class: 'marketing', brandId: VMC });
      expect(p.subject).toBe('Mediation Brand');
      expect(p.body).toContain('Mediation Brand / Mediation is not legal advice. / ');
      expect(p.unresolved).toEqual(expect.arrayContaining([expect.stringMatching(/firm\.attorney_name/)]));
      const out = await campaignService.testSendMarketing(pool, { auth: ADMIN, sender: 'news@brand.test', subject: 'S', body: '<p>Hi from {{firm.name}}</p>',
        topicKey: 'newsletter', contactId: 2, brandId: VMC });
      expect(out).toMatchObject({ sent: true });
      const o = direct.mock.calls[0][2];
      expect(o.html).toContain('Hi from Mediation Brand');
      expect(o.html).not.toMatch(/Responsible attorney/);
      await q('UPDATE brands SET active = 0 WHERE id = ?', [VMC]);
      brandService.invalidate();
      await expect(campaignService.testSendMarketing(pool, { auth: ADMIN, sender: 'news@brand.test', subject: 'S', body: '<p>x</p>', topicKey: 'newsletter', contactId: 2, brandId: VMC }))
        .rejects.toMatchObject({ status: 400, code: 'bad_brand' });
      await expect(campaignService.previewCampaign(pool, { body: 'x', contactId: 2, class: 'marketing', brandId: VMC })).rejects.toMatchObject({ status: 400, code: 'bad_brand' });
    });
  });

  // ── P (brands BR14) ──────────────────────────────────────────────────────
  describe('P: a marketing transport belongs to one sender (BR14)', () => {
    const brandService = require('../services/brandService');
    const VMC = 3; const OTHER = 4;
    const mk = (over = {}) => campaignService.createCampaign(pool, { type: 'email', klass: 'marketing', topicKey: 'newsletter', sender: 'news@news.test',
      subject: 'S', body: '<html><body><p>Hi {{contacts.contact_fname}}</p></body></html>', contactIds: [2], createdBy: 6, auth: ADMIN, ...over });
    const count = async () => Number((await q('SELECT COUNT(*) n FROM campaigns'))[0].n);
    /** VMC claims news@brand.test (row 18); OTHER is a brand with no transport. */
    async function seed({ sender = 'news@brand.test', reply = null, email = null, active = 1 } = {}) {
      await q('DELETE FROM brands');
      await q('INSERT INTO brands (id, slug, name, active, email, marketing_sender, marketing_reply_to) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [VMC, 'vmc', 'Mediation Brand', active, email, sender, reply]);
      await q("INSERT INTO brands (id, slug, name, active) VALUES (?, 'other', 'Other Brand', 1)", [OTHER]);
      brandService.invalidate();
    }
    const snapOf = async (cid) => { const s = (await camp(cid)).send_snapshot; return typeof s === 'string' ? JSON.parse(s) : s; };
    afterEach(async () => { await q('DELETE FROM brands'); brandService.invalidate(); });

    test('create: the firm on its own transport and the brand on its own are made; every other pairing is refused and nothing is stored', async () => {
      await seed();
      const firm = await mk();
      expect((await q('SELECT brand_id, sender FROM campaigns WHERE campaign_id = ?', [firm.campaignId]))[0]).toEqual({ brand_id: null, sender: 'news@news.test' });
      const brand = await mk({ sender: 'news@brand.test', brandId: VMC });
      expect((await q('SELECT brand_id, sender FROM campaigns WHERE campaign_id = ?', [brand.campaignId]))[0]).toEqual({ brand_id: VMC, sender: 'news@brand.test' });
      const before = await count();
      await expect(mk({ sender: 'news@brand.test' })).rejects.toMatchObject({ status: 400, code: 'sender_brand_mismatch', message: expect.stringMatching(/is Mediation Brand's marketing transport — a send as the firm cannot use it/) });
      await expect(mk({ brandId: VMC })).rejects.toMatchObject({ status: 400, code: 'sender_brand_mismatch', message: 'A marketing send as Mediation Brand goes out from news@brand.test, not news@news.test.' });
      await expect(mk({ brandId: OTHER })).rejects.toMatchObject({ status: 400, code: 'brand_no_transport', message: expect.stringMatching(/^Other Brand has no marketing transport/) });
      await expect(mk({ brandId: OTHER, sender: 'news@brand.test' })).rejects.toMatchObject({ status: 400, code: 'brand_no_transport' });
      expect(await count()).toBe(before);
    });

    test('a retired brand keeps its transport: the firm is still refused it', async () => {
      await seed({ active: 0 });
      await expect(mk({ sender: 'news@brand.test' })).rejects.toMatchObject({ code: 'sender_brand_mismatch' });
    });

    test('an over-cap operational campaign that names a marketing transport is held to the same pairing', async () => {
      await seed();
      await ON({ campaign_operational_cap: '1' });
      const over = { klass: 'operational', topicKey: undefined, contactIds: [2, 3], confirmCount: 2 };
      await expect(mk({ ...over, sender: 'news@brand.test' })).rejects.toMatchObject({ status: 400, code: 'sender_brand_mismatch' });
      await expect(mk({ ...over, brandId: VMC })).rejects.toMatchObject({ status: 400, code: 'sender_brand_mismatch' });
      expect((await mk({ ...over, sender: 'news@brand.test', brandId: VMC })).campaignId).toBeGreaterThan(0);
      expect((await mk(over)).campaignId).toBeGreaterThan(0);
    });

    test('an over-cap operational send checks at every send: a transport a brand claims mid-run sends no more as the firm', async () => {
      await seed({ sender: null });
      await seedCampaign({ id: 94, klass: 'operational', contacts: [2, 3] });
      await q('UPDATE campaigns SET bulk_confirmed_count = 2 WHERE campaign_id = 94');
      expect(await send(94, 2)).toMatchObject({ sent: true });
      expect(direct).toHaveBeenCalledTimes(1);
      await q("UPDATE brands SET marketing_sender = 'news@news.test' WHERE id = ?", [VMC]);
      expect(await send(94, 3)).toMatchObject({ failed: true, reason: 'transport_refused' });
      expect(direct).toHaveBeenCalledTimes(1);
      expect((await row(94, 3))).toMatchObject({ status: 'failed', error: expect.stringMatching(/^transport_refused: news@news\.test is Mediation Brand's marketing transport/) });
    });

    test('the first send checks again: a transport a brand has claimed since, or a brand that has lost its own, sends nothing', async () => {
      await seed();
      await seedCampaign({ id: 96, sender: 'news@brand.test' });                 // made as the firm before the brand claimed the transport
      const a = await send(96, 2);
      expect(a.sent).not.toBe(true);
      await seedCampaign({ id: 97, sender: 'news@brand.test' });
      await q('UPDATE campaigns SET brand_id = ? WHERE campaign_id = 97', [VMC]);
      await q('UPDATE brands SET marketing_sender = NULL WHERE id = ?', [VMC]);  // no invalidate: the gate reads the row, not the cache
      const b = await send(97, 2);
      expect(b.sent).not.toBe(true);
      expect(direct).not.toHaveBeenCalled();
      expect([(await row(96, 2)).status, (await row(97, 2)).status]).toEqual(['failed', 'failed']);
      // Refused as the snapshot's own failure, naming the transport — not an unclassified throw.
      expect([a.reason, b.reason]).toEqual(['footer_missing', 'footer_missing']);
      expect((await row(96, 2)).error).toMatch(/^footer_missing: .*news@brand\.test/);
      expect((await row(97, 2)).error).toMatch(/^footer_missing: .*marketing sender/i);
      expect([(await camp(96)).send_snapshot, (await camp(97)).send_snapshot]).toEqual([null, null]);
    });

    test('Reply-To of a brand\'s send: its marketing reply address, else its email, else none — never the firm\'s; frozen in the snapshot', async () => {
      const cases = [
        [98, { reply: 'replies@brand.test', email: 'hello@brand.test' }, 'replies@brand.test'],
        [99, { reply: null, email: 'hello@brand.test' }, 'hello@brand.test'],
        [100, { reply: null, email: null }, null],
      ];
      for (const [id, brand, want] of cases) {
        await seed(brand);
        direct.mockClear();
        await seedCampaign({ id, sender: 'news@brand.test' });
        await q('UPDATE campaigns SET brand_id = ? WHERE campaign_id = ?', [VMC, id]);
        expect(await send(id, 2)).toMatchObject({ sent: true });
        const o = direct.mock.calls[0][2];
        expect([id, o.from, o.reply_to === undefined ? null : o.reply_to]).toEqual([id, 'news@brand.test', want]);
        expect((await snapOf(id)).reply_to).toBe(want);
        expect(o.headers['List-Id']).toBe('<newsletter.brand.test>');
      }
    });

    test('the snapshot\'s Reply-To is read past the brand cache', async () => {
      await seed({ reply: 'old@brand.test' });
      expect((await brandService.getCached(pool, VMC)).marketing_reply_to).toBe('old@brand.test');
      await q("UPDATE brands SET marketing_reply_to = 'new@brand.test' WHERE id = ?", [VMC]);   // another instance's write
      await seedCampaign({ id: 101, sender: 'news@brand.test' });
      await q('UPDATE campaigns SET brand_id = ? WHERE campaign_id = 101', [VMC]);
      expect(await send(101, 2)).toMatchObject({ sent: true });
      expect((await snapOf(101)).reply_to).toBe('new@brand.test');
    });

    test('the test send: same pairing, the brand\'s Reply-To', async () => {
      await seed({ reply: 'replies@brand.test' });
      const t = (over) => campaignService.testSendMarketing(pool, { auth: ADMIN, sender: 'news@news.test', subject: 'S', body: '<p>Hi</p>', topicKey: 'newsletter', contactId: 2, ...over });
      await expect(t({ sender: 'news@brand.test' })).rejects.toMatchObject({ status: 400, code: 'sender_brand_mismatch' });
      await expect(t({ brandId: VMC })).rejects.toMatchObject({ status: 400, code: 'sender_brand_mismatch' });
      await expect(t({ brandId: OTHER })).rejects.toMatchObject({ status: 400, code: 'brand_no_transport' });
      expect(direct).not.toHaveBeenCalled();
      expect(await t({ sender: 'news@brand.test', brandId: VMC })).toMatchObject({ sent: true });
      expect([direct.mock.calls[0][2].from, direct.mock.calls[0][2].reply_to]).toEqual(['news@brand.test', 'replies@brand.test']);
      expect(await t()).toMatchObject({ sent: true });
      expect([direct.mock.calls[1][2].from, direct.mock.calls[1][2].reply_to]).toEqual(['news@news.test', 'office@firm.test']);
    });

    // ── BR14b: the unsubscribe link's host and the token's brand ──────────
    describe('the unsubscribe link of a brand\'s send (BR14b)', () => {
      const FIRM_URL = () => firmConfig.publicUrl();
      async function brandCampaign(id, contacts = [2]) {
        await seedCampaign({ id, sender: 'news@brand.test', contacts });
        await q('UPDATE campaigns SET brand_id = ? WHERE campaign_id = ?', [VMC, id]);
      }
      const own = async (on, url = 'https://brand.test') => { await q('UPDATE brands SET unsub_own_host = ?, public_url = ? WHERE id = ?', [on, url, VMC]); };

      test('switch off (the default): the link stays on the firm\'s host, and the token is stamped with the brand', async () => {
        await seed();
        expect((await q('SELECT unsub_own_host u FROM brands WHERE id = ?', [VMC]))[0].u).toBe(0);
        await q("UPDATE brands SET public_url = 'https://brand.test' WHERE id = ?", [VMC]);   // an address of its own is not the switch
        await brandCampaign(110);
        expect(await send(110, 2)).toMatchObject({ sent: true });
        const [tok] = await tokens(110);
        expect(tok.brand_id).toBe(VMC);
        expect((await unsub.lookupToken(pool, tok.token)).brand_id).toBe(VMC);
        const o = direct.mock.calls[0][2];
        expect(FIRM_URL()).not.toBe('https://brand.test');
        expect(o.headers['List-Unsubscribe']).toBe(`<${FIRM_URL()}/u/${tok.token}>`);
        expect(o.html).toContain(`${FIRM_URL()}/u/${tok.token}`);
        expect(o.html).not.toContain('brand.test/u/');
        expect(Object.prototype.hasOwnProperty.call(await snapOf(110), 'unsub_base')).toBe(false);
      });

      test('switch on: header, footer link, preferences link and text part are on the brand\'s address; frozen in the snapshot', async () => {
        await seed();
        await own(1);
        await brandCampaign(111);
        expect(await send(111, 2)).toMatchObject({ sent: true });
        const [tok] = await tokens(111);
        expect(tok.brand_id).toBe(VMC);
        const o = direct.mock.calls[0][2];
        const url = `https://brand.test/u/${tok.token}`;
        expect(o.headers['List-Unsubscribe']).toBe(`<${url}>`);
        expect(o.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
        expect(o.html).toContain(`href="${url}"`);
        expect(o.html).toContain(`href="${url}#prefs"`);
        expect(o.text).toContain(url);
        expect(o.html).not.toContain(`${FIRM_URL()}/u/`);
        expect(o.text).not.toContain(`${FIRM_URL()}/u/`);
        const snap = await snapOf(111);
        expect(snap.unsub_base).toBe('https://brand.test');
        expect(snap.html).toContain('https://brand.test/u/{token}');
        expect(snap.html).not.toContain(`${FIRM_URL()}/u/`);
      });

      test('the base is frozen at send start — an address changed or a switch turned ON mid-campaign does not split it; a switch turned OFF does, at once', async () => {
        await seed();
        await own(1);
        await brandCampaign(112, [2, 3, 4]);
        expect(await send(112, 2)).toMatchObject({ sent: true });
        await own(1, 'https://moved.test');                     // still on, another address: the campaign keeps its own
        brandService.invalidate();
        expect(await send(112, 3)).toMatchObject({ sent: true });
        const second = direct.mock.calls[1][2];
        expect(second.headers['List-Unsubscribe']).toMatch(/^<https:\/\/brand\.test\/u\/[A-Za-z0-9]{22}>$/);
        expect(second.html).not.toContain('moved.test');
        await own(0);                                           // the operator stops links on a host that does not answer /u/
        brandService.invalidate();
        expect(await send(112, 4)).toMatchObject({ sent: true });
        const third = direct.mock.calls[2][2];
        expect(third.headers['List-Unsubscribe']).toMatch(new RegExp(`^<${FIRM_URL().replace(/[.]/g, '\\.')}/u/[A-Za-z0-9]{22}>$`));
        expect(third.html).not.toContain('brand.test/u/');
        expect(third.html).toContain(`${FIRM_URL()}/u/`);
        expect((await snapOf(112)).unsub_base).toBe('https://brand.test');   // the record of what the campaign started with

        direct.mockClear();
        await brandCampaign(113, [2, 3]);                       // started with the switch off
        expect(await send(113, 2)).toMatchObject({ sent: true });
        await own(1);
        brandService.invalidate();
        expect(await send(113, 3)).toMatchObject({ sent: true });
        for (const c of direct.mock.calls) expect(c[2].headers['List-Unsubscribe'].startsWith(`<${FIRM_URL()}/u/`)).toBe(true);
        expect((await tokens(113)).map((t) => t.brand_id)).toEqual([VMC, VMC]);
      });

      test('the switch is read past the brand cache at send start', async () => {
        await seed();
        expect((await brandService.getCached(pool, VMC)).unsub_own_host).toBe(0);
        await own(1);                                           // another instance's write: no invalidate here
        await brandCampaign(114);
        expect(await send(114, 2)).toMatchObject({ sent: true });
        expect((await snapOf(114)).unsub_base).toBe('https://brand.test');
      });

      test('the firm\'s own send: firm host, no brand on the token, no base in the snapshot', async () => {
        await seed();
        await own(1);
        await seedCampaign({ id: 115 });
        expect(await send(115, 2)).toMatchObject({ sent: true });
        const [tok] = await tokens(115);
        expect(tok.brand_id).toBeNull();
        expect(direct.mock.calls[0][2].headers['List-Unsubscribe']).toBe(`<${FIRM_URL()}/u/${tok.token}>`);
        expect(Object.prototype.hasOwnProperty.call(await snapOf(115), 'unsub_base')).toBe(false);
      });

      test('a retry re-uses the unused token and keeps it stamped', async () => {
        await seed();
        await brandCampaign(116);
        const first = await unsub.mintOrReuseUnsubToken(pool, { destination: 'sam@example.com', topicKey: 'newsletter', campaignId: 116, contactId: 2, sendRef: '1' });
        expect((await tokens(116))[0].brand_id).toBeNull();     // an attempt minted with no brand
        expect(await send(116, 2)).toMatchObject({ sent: true });
        const rows = await tokens(116);
        expect(rows).toHaveLength(1);
        expect([rows[0].token, rows[0].brand_id]).toEqual([first.token, VMC]);
      });

      test('the test send shows the host a real send would use', async () => {
        await seed();
        const t = () => campaignService.testSendMarketing(pool, { auth: ADMIN, sender: 'news@brand.test', brandId: VMC, subject: 'S', body: '<p>Hi</p>', topicKey: 'newsletter', contactId: 2 });
        expect(await t()).toMatchObject({ sent: true });
        expect(direct.mock.calls[0][2].html).toContain(`${FIRM_URL()}/u/${campaignService.TEST_SEND_TOKEN}`);
        await own(1);                                           // read fresh: no invalidate
        expect(await t()).toMatchObject({ sent: true });
        expect(direct.mock.calls[1][2].html).toContain(`href="https://brand.test/u/${campaignService.TEST_SEND_TOKEN}"`);
        expect(direct.mock.calls[1][2].html).toContain(`href="https://brand.test/u/${campaignService.TEST_SEND_TOKEN}#prefs"`);
        expect(direct.mock.calls[1][2].html).not.toContain(`${FIRM_URL()}/u/`);
        expect(await q('SELECT COUNT(*) n FROM comm_unsub_tokens')).toEqual([{ n: 0 }]);
      });

      test('the campaign list names the brand', async () => {
        await seed();
        await brandCampaign(117);
        await seedCampaign({ id: 118 });
        const { campaigns } = await campaignService.listCampaigns(pool, { limit: 100 });
        const by = Object.fromEntries(campaigns.map((c) => [c.campaign_id, [c.brand_id, c.brand_name]]));
        expect([by[117], by[118]]).toEqual([[VMC, 'Mediation Brand'], [null, null]]);
        expect(campaigns.filter((c) => c.campaign_id === 117)).toHaveLength(1);
      });
    });

    test('compose options name each transport\'s brand', async () => {
      await seed();
      const o = await campaignService.getComposeOptions(pool, ADMIN);
      expect(o.marketing_senders.map((s) => [s.email, s.brand_id])).toEqual([['news@news.test', null], ['news@brand.test', VMC]]);
    });

    test('brandService: the marketing sender must be a Bulk sender no other brand has; addresses are checked and stored lower-case', async () => {
      await seed({ sender: null });
      const up = (id, body) => brandService.update(pool, id, body, 6);
      await expect(up(VMC, { marketing_sender: 'ops@firm.test' })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/is not a marketing transport/) });
      await expect(up(VMC, { marketing_sender: 'nobody@nowhere.test' })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/has no sending credentials/) });
      await expect(up(VMC, { marketing_sender: 'not an address' })).rejects.toMatchObject({ status: 400, message: 'Marketing sender is not an email address.' });
      await expect(up(VMC, { marketing_reply_to: 'nope' })).rejects.toMatchObject({ status: 400, message: 'Marketing Reply-To is not an email address.' });
      expect(await up(VMC, { marketing_sender: 'News@Brand.test', marketing_reply_to: ' Replies@Brand.test ' })).toMatchObject({ marketing_sender: 'news@brand.test', marketing_reply_to: 'replies@brand.test' });
      await expect(up(OTHER, { marketing_sender: 'news@brand.test' })).rejects.toMatchObject({ status: 400, message: "Marketing sender news@brand.test is already Mediation Brand's — a transport belongs to one brand." });
      expect(await up(VMC, { marketing_sender: 'news@brand.test', name: 'Mediation Brand' })).toMatchObject({ marketing_sender: 'news@brand.test' });   // its own claim is no clash
      expect(await up(VMC, { marketing_sender: '', marketing_reply_to: '' })).toMatchObject({ marketing_sender: null, marketing_reply_to: null });
      expect(await up(OTHER, { marketing_sender: 'news@brand.test' })).toMatchObject({ marketing_sender: 'news@brand.test' });
      await expect(brandService.create(pool, { slug: 'third', name: 'Third', marketing_sender: 'news@brand.test' }, 6)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/is already Other Brand's/) });
      expect(await brandService.marketingTransportOwner(pool, 'NEWS@brand.test')).toEqual({ id: OTHER, name: 'Other Brand', active: true });
      expect(await brandService.marketingTransportOwner(pool, 'news@news.test')).toBeNull();
    });
  });

  // ── T ────────────────────────────────────────────────────────────────────
  describe('T: the test send', () => {
    test('[TEST] subject through the same transport + headers to the caller; no token, no result row, body logged; works with the switch off', async () => {
      await setSettings({ ...FIRM, marketing_send_enabled: '0' });
      const out = await campaignService.testSendMarketing(pool, { auth: ADMIN, sender: 'news@news.test', subject: 'News for {{contacts.contact_fname}}',
        body: '<p>Hi {{contacts.contact_fname}}</p>', topicKey: 'newsletter', contactId: 2 });
      expect(out).toMatchObject({ sent: true, to: 'fred@firm.test' });
      const o = direct.mock.calls[0][2];
      expect(o.subject).toBe('[TEST] News for Sam');
      expect(o.to).toBe('fred@firm.test');
      expect(o.bulk).toBe(true);
      const testUrl = unsub.urlFor(campaignService.TEST_SEND_TOKEN);
      expect(o.headers).toEqual({ 'List-Unsubscribe': `<${testUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click', 'List-Id': '<newsletter.news.test>' });
      expect(o.reply_to).toBe('office@firm.test');
      expect(o.tags).toBeUndefined();
      expect(o.log_body).toBeUndefined();
      expect(o.html).toContain('data-yc-compliance-footer');
      expect(o.text).toContain(testUrl);
      expect(await q('SELECT COUNT(*) n FROM comm_unsub_tokens')).toEqual([{ n: 0 }]);
      expect(await q('SELECT COUNT(*) n FROM campaign_results')).toEqual([{ n: 0 }]);
      const logs = await logRows(1);
      expect(logs[0].body).toMatch(/Hi Sam/);
      // the placeholder token can never reach the token table
      expect(await unsub.lookupToken(pool, campaignService.TEST_SEND_TOKEN)).toBeNull();
    });

    test('needs campaigns.bulk; refused on a held transport', async () => {
      const base = { sender: 'news@news.test', subject: 'S', body: '<p>b</p>', topicKey: 'newsletter', contactId: 2 };
      await expect(campaignService.testSendMarketing(pool, { auth: STAFF, ...base })).rejects.toMatchObject({ status: 403 });
      await q("UPDATE email_credentials SET held_at = UTC_TIMESTAMP(), held_reason = 'h' WHERE id = 17");
      await expect(campaignService.testSendMarketing(pool, { auth: ADMIN, ...base })).rejects.toMatchObject({ status: 422, code: 'transport_held' });
      expect(mockSent).toHaveLength(0);
    });
  });

  // ── U ────────────────────────────────────────────────────────────────────
  describe('U: token reuse across a definite retry', () => {
    test('a 451 clears the reservation; the retry re-reserves and re-uses the unused token, re-pointed at the new result id', async () => {
      await seedCampaign({ id: 170, contacts: [2] });
      let n = 0;
      mockSendImpl = (o) => {
        n += 1;
        if (n === 1) throw Object.assign(new Error('Temporary service failure'), { code: 'EMESSAGE', responseCode: 451, response: '451 Temporary service failure' });
        return { messageId: '<ok@test>', response: '250 Ok 0100018b5f6a1b2c-aaaaaaaa-0000-0000-0000-000000000000-000000', accepted: [o.to], rejected: [] };
      };
      await expect(send(170, 2, { attempt: 1 })).rejects.toMatchObject({ responseCode: 451 });
      expect(await row(170, 2)).toBeUndefined();
      const [t1] = await tokens(170);
      expect(await send(170, 2, { attempt: 2 })).toMatchObject({ sent: true });
      const r = await row(170, 2);
      const all = await tokens(170);
      expect(all).toHaveLength(1);
      expect(all[0].token).toBe(t1.token);
      expect(all[0].send_ref).toBe(String(r.result_id));
      expect(direct.mock.calls[1][2].headers['List-Unsubscribe']).toBe(`<${unsub.urlFor(t1.token)}>`);
    });

    test('the repoint re-checks used_at: a token POSTed between the lookup and the repoint is left alone and a fresh one is minted', async () => {
      await seedCampaign({ id: 171, contacts: [2] });
      const first = await unsub.mintOrReuseUnsubToken(pool, { destination: 'sam@example.com', topicKey: 'newsletter', campaignId: 171, contactId: 2, sendRef: '1' });
      expect(first.reused).toBe(false);
      // a wrapper that marks the token used right after the reuse lookup answers (the race window)
      const racing = { query: async (sql, p) => {
        const r = await pool.query(sql, p);
        if (sql === unsub.UNSUB_SQL.reusable) await pool.query('UPDATE comm_unsub_tokens SET used_at = NOW() WHERE token = ?', [first.token]);
        return r;
      } };
      const second = await unsub.mintOrReuseUnsubToken(racing, { destination: 'sam@example.com', topicKey: 'newsletter', campaignId: 171, contactId: 2, sendRef: '2' });
      expect(second.reused).toBe(false);
      expect(second.token).not.toBe(first.token);
      const rows = await tokens(171);
      expect(rows.map((t) => [t.token, t.send_ref]).sort()).toEqual([[first.token, '1'], [second.token, '2']].sort());
    });
  });

  // ── X (review round 1) ───────────────────────────────────────────────────
  describe('X: round-1 review fixes', () => {
    test('a throw after RESERVE (the token mint deadlocks) clears the reservation: nothing left sending, nothing sent, the retry sends', async () => {
      await seedCampaign({ id: 180, contacts: [2] });
      const spy = jest.spyOn(unsub, 'mintOrReuseUnsubToken').mockRejectedValueOnce(Object.assign(new Error('Deadlock found when trying to get lock'), { code: 'ER_LOCK_DEADLOCK', sqlState: '40001' }));
      await expect(send(180, 2, { attempt: 1 })).rejects.toMatchObject({ code: 'ER_LOCK_DEADLOCK' });
      expect(await row(180, 2)).toBeUndefined();
      expect(await q("SELECT COUNT(*) n FROM campaign_results WHERE status = 'sending'")).toEqual([{ n: 0 }]);
      expect(mockSent).toHaveLength(0);
      spy.mockRestore();
      expect(await send(180, 2, { attempt: 2 })).toMatchObject({ sent: true });
      expect((await row(180, 2)).status).toBe('sent');
      expect(mockSent).toHaveLength(1);
    });

    test('the snapshot is write-once: a second (stale-read) first send does not overwrite it', async () => {
      await seedCampaign({ id: 181, contacts: [2] });
      const [[c]] = await pool.query('SELECT * FROM campaigns WHERE campaign_id = 181');
      const a = await campaignService.ensureSendSnapshot(pool, c);
      await ON({ firm_name: 'Racing Firm' });
      const b = await campaignService.ensureSendSnapshot(pool, { ...c, send_snapshot: null });   // read before the first write landed
      expect(b.snapshot).toEqual(a.snapshot);
      expect(b.snapshot.firm.name).toBe('Smith & Jones Law');
      expect((await camp(181)).send_snapshot.firm.name).toBe('Smith & Jones Law');
    });

    test('a live topic flipped to opt_out mid-send puts the advertisement label back (snapshot said opt_in)', async () => {
      await seedCampaign({ id: 182, topic: 'vip', contacts: [2, 3] });
      for (const d of ['sam@example.com', 'ann@example.com']) {
        await withTransaction(pool, (conn) => optout.recordConsent(conn, { channel: 'email', destination: d, scope: 'vip', action: 'opt_in', source: 'staff' }));
      }
      await send(182, 2);
      expect(direct.mock.calls[0][2].html).not.toMatch(/>Advertisement</);
      await q("UPDATE comm_topics SET consent_model = 'opt_out' WHERE topic_key = 'vip'");
      try {
        await send(182, 3);
        expect(direct.mock.calls[1][2].html).toMatch(/>Advertisement</);
        expect((await camp(182)).send_snapshot.topic.consent_model).toBe('opt_in');
      } finally {
        await q("UPDATE comm_topics SET consent_model = 'opt_in' WHERE topic_key = 'vip'");
      }
    });

    test('an attachment goes out ONCE — marketing and an operational smtp send', async () => {
      const url = 'https://storage.googleapis.com/uploads.test/flyer.pdf';
      await seedCampaign({ id: 183, contacts: [2] });
      await q('UPDATE campaigns SET attachment_url = ? WHERE campaign_id = 183', [url]);
      await seedCampaign({ id: 184, klass: 'operational', sender: 'ops@firm.test', contacts: [2] });
      await q('UPDATE campaigns SET attachment_url = ? WHERE campaign_id = 184', [url]);
      expect(await send(183, 2)).toMatchObject({ sent: true });
      expect(await send(184, 2)).toMatchObject({ sent: true });
      expect(mockSent).toHaveLength(2);
      for (const m of mockSent) expect(m.attachments).toEqual([{ filename: 'flyer.pdf', path: url }]);
    });

    test('createCampaign refuses an email attachment that is not https:// (a local path, http, file:)', async () => {
      const base = { type: 'email', sender: 'ops@firm.test', subject: 'S', body: '<p>b</p>', contactIds: [2], createdBy: 6, auth: ADMIN };
      for (const u of ['/proc/self/environ', 'file:///etc/passwd', 'http://x.test/a.pdf']) {
        await expect(campaignService.createCampaign(pool, { ...base, attachmentUrl: u })).rejects.toMatchObject({ status: 400, code: 'bad_attachment_url' });
      }
      expect(await q('SELECT COUNT(*) n FROM campaigns')).toEqual([{ n: 0 }]);
      const ok = await campaignService.createCampaign(pool, { ...base, attachmentUrl: 'https://storage.googleapis.com/uploads.test/a.pdf' });
      expect(ok.campaignId).toBeGreaterThan(0);
    });

    test('the test send refuses a non-https attachment (nothing sent) and sends an https one ONCE', async () => {
      const base = { auth: ADMIN, sender: 'news@news.test', subject: 'S', body: '<p>b</p>', topicKey: 'newsletter', contactId: 2 };
      await expect(campaignService.testSendMarketing(pool, { ...base, attachmentUrl: '/proc/self/environ' })).rejects.toMatchObject({ status: 400, code: 'bad_attachment_url' });
      expect(mockSent).toHaveLength(0);
      await campaignService.testSendMarketing(pool, { ...base, attachmentUrl: 'https://storage.googleapis.com/uploads.test/a.pdf' });
      expect(mockSent).toHaveLength(1);
      expect(mockSent[0].attachments).toEqual([{ filename: 'a.pdf', path: 'https://storage.googleapis.com/uploads.test/a.pdf' }]);
    });

    test('a re-hold after a same-day release raises its own error alert', async () => {
      await q("UPDATE email_credentials SET held_at = '2026-11-04 10:00:00', held_reason = 'first' WHERE id = 17");
      await seedCampaign({ id: 185, contacts: [2] });
      await send(185, 2);
      await campaignService.releaseTransport(pool, 17, { auth: ADMIN });
      await q("UPDATE email_credentials SET held_at = '2026-11-04 11:00:00', held_reason = 'second' WHERE id = 17");
      await seedCampaign({ id: 186, contacts: [2] });
      await send(186, 2);
      expect(await q("SELECT COUNT(*) n FROM system_alerts WHERE kind = 'mail_transport_held'")).toEqual([{ n: 2 }]);
    });
  });
});
