// tests/mailboxCreate.mysql.test.js
//
/**
 * Creating a mailbox at the provider, on the REAL ENGINE: the one transaction of
 * createProviderMailbox (services/mailboxLoginService.js) that makes the sender,
 * the mailbox's row and the link between them, under the production foreign keys;
 * and the same for addProviderMailbox ("Add to YisraCase"), whose other predicates
 * are tests/mailboxAdd.mysql.test.js's.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * A scratch MySQL 8.4 and a `*_test` database of this twin's own (made when it is
 * not there). It drops and rebuilds the TABLES below from ref/database.sql WITH
 * their keys, and drops them when done.
 *
 * Run three ways — the URL unset, one the gate refuses, the scratch server:
 *   npx jest tests/mailboxCreate.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_migadu_m5b1 npx jest tests/mailboxCreate.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_migadu_m5b1_test npx jest tests/mailboxCreate.mysql.test.js --runInBand
 *
 * Real: the service, mailboxService, emailCredentialRules, the Migadu driver over
 * the credentials / app_settings tables, dbLock. Stubbed: global.fetch (a small
 * stateful provider), imapTransport.listFolders, nodemailer. No network.
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'b'.repeat(64);

jest.mock('../services/mailbox/imapTransport', () => ({ ...jest.requireActual('../services/mailbox/imapTransport'), listFolders: jest.fn(async () => ({ folders: [] })) }));
jest.mock('nodemailer', () => ({ ...jest.requireActual('nodemailer'), createTransport: jest.fn(() => ({ verify: async () => true, close: () => {} })) }));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(async () => {}) }));

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { build } = require('./helpers/commsArchiveSchema');
const { checkTwinUrl } = require('./helpers/twinUrl');
const { decrypt } = require('../lib/credentialCrypto');
const mailboxService = require('../services/mailboxService');
const { createProviderMailbox, addProviderMailbox } = require('../services/mailboxLoginService');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[mailboxCreate.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;

const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['mailboxes', 'email_credentials', 'channel_grants', 'admin_audit_log', 'app_settings', 'credentials', 'users'];

maybe('creating a mailbox on real MySQL', () => {
  const ADDRESS = 'shoshana@example-firm.test';
  const LOGIN = 'yc-shoshana@example-firm.test';
  const AT = { domain: 'example-firm.test', local: 'shoshana' };
  const TYPED = 'typed-Pw-9431';
  const ACTOR = { userId: 6, username: 'it', route: '/x', method: 'POST', ip: '1.1.1.1', userAgent: 'jest' };
  const API = 'https://api.migadu.com/v1/domains';
  let pool; let admin; let host; let answerCreate; let asked;
  const q = async (sql, p) => (await admin.query(sql, p))[0];
  const create = (more = {}) => createProviderMailbox(pool, { ...AT, name: 'Shoshana R', ...more }, ACTOR, { pauseMs: 1, timeoutMs: 8000 });
  const add = () => addProviderMailbox(pool, AT, ACTOR, { pauseMs: 1, timeoutMs: 8000 });
  const listed = (over = {}) => host.boxes.set('shoshana', { local_part: 'shoshana', name: 'Shoshana R', ...over });   // it exists at the provider
  const boxes = () => q('SELECT id, address, imap_user, send_credential_id AS link FROM mailboxes ORDER BY id');
  const senders = () => q('SELECT id, email, smtp_user FROM email_credentials ORDER BY id');
  const sender = (over) => q('INSERT INTO email_credentials SET ?', [{ email: ADDRESS, provider: 'smtp', smtp_host: 'h', smtp_port: 587, smtp_user: 'u', smtp_pass: 'p', from_name: 'X', ...over }]);

  beforeAll(async () => {
    const { database, ...server } = TWIN.config;
    const root = await mysql.createConnection({ ...server, connectTimeout: 8000 });
    await root.query(`CREATE DATABASE IF NOT EXISTS \`${database}\``);
    await root.end();
    admin = await mysql.createConnection({ ...TWIN.config, timezone: 'Z', connectTimeout: 8000 });
    await q(`SET SESSION sql_mode = '${PROD_SQL_MODE}', innodb_lock_wait_timeout = 5, lock_wait_timeout = 10`);
    await build(admin, TABLES);                                  // without the foreign keys; leaves foreign_key_checks 0
    const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    for (const t of ['mailboxes', 'email_credentials']) {
      const keys = [...dump.matchAll(new RegExp('ALTER TABLE `' + t + '`\\n  ADD CONSTRAINT[\\s\\S]*?;\\n', 'g'))].map((m) => m[0]);
      if (keys.length !== 1) throw new Error(`mailboxCreate.mysql: ${keys.length} sets of foreign keys for ${t} in ref/database.sql`);
      await q(keys[0]);
    }
    await q('SET SESSION foreign_key_checks = 1');
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectTimeout: 8000, connectionLimit: 6 });
    pool.pool.on('connection', (c) => { c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}', innodb_lock_wait_timeout = 5`); });
  }, 60000);
  afterAll(async () => {
    if (pool) await pool.end();
    if (!admin) return;
    try {
      await q('SET SESSION foreign_key_checks = 0');
      for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    } finally { await admin.end(); }
  }, 60000);

  beforeEach(async () => {
    await q('DROP TRIGGER IF EXISTS t_fail');
    for (const t of TABLES) await q(`DELETE FROM \`${t}\``);
    await q('INSERT INTO credentials SET ?', [{ id: 7, name: 'mail host', type: 'basic', config: JSON.stringify({ username: 'u', password: 'k' }), allowed_urls: JSON.stringify(['https://api.migadu.com/*']) }]);
    await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mail_provider_credential_id', '7')");
    host = { boxes: new Map(), logins: new Map() };
    asked = [];
    answerCreate = (say, b) => { host.boxes.set(b.local_part, b); return say(200, { address: `${b.local_part}@example-firm.test`, ...b }); };
    for (const k of ['log', 'warn', 'error']) jest.spyOn(console, k).mockImplementation(() => {});
    global.fetch = jest.fn(async (url, { method, body }) => {
      const say = (status, o) => ({ ok: status < 300, status, text: async () => JSON.stringify(o) });
      const b = body && JSON.parse(body);
      asked.push(`${method} ${url.replace(API, '')}`);
      if (url === API) return say(200, { domains: [{ name: 'example-firm.test', state: 'active', can_send: true, can_receive: true }] });
      if (url === `${API}/example-firm.test/aliases`) return say(200, { address_aliases: [] });
      if (url === `${API}/example-firm.test/mailboxes`) {
        if (method === 'POST') return answerCreate(say, b);
        return say(200, { mailboxes: [...host.boxes.values()].map((x) => ({
          address: `${x.local_part}@example-firm.test`, local_part: x.local_part, name: x.name, is_active: true, may_send: true, may_receive: true, may_access_imap: true,
          forwardings: [], identities: [...host.logins.keys()].map((l) => ({ local_part: l })),
        })) });
      }
      if (url === `${API}/example-firm.test/mailboxes/shoshana` && method === 'PUT') { Object.assign(host.boxes.get('shoshana'), b); return say(200, {}); }
      const m = /\/example-firm\.test\/mailboxes\/shoshana\/identities(?:\/([^/]+))?$/.exec(url);
      if (!m) return say(404, { error: 'no such thing' });
      if (method === 'POST') { host.logins.set(b.local_part, b.password); return say(200, {}); }
      if (!host.logins.has(m[1])) return say(404, { error: 'no such identity' });
      if (method === 'DELETE') host.logins.delete(m[1]);
      return say(200, {});
    });
  });
  afterEach(() => {
    expect(asked.filter((a) => /^DELETE/.test(a) && !/\/identities\/yc-/.test(a))).toEqual([]);
    expect(asked.filter((a) => /^POST \/example-firm\.test\/mailboxes$/.test(a)).length).toBeLessThanOrEqual(1);
    jest.restoreAllMocks();
  });

  test('the table is production\'s: the link is a foreign key that restricts', async () => {
    expect(await q(`SELECT CONSTRAINT_NAME AS n, DELETE_RULE AS r FROM information_schema.REFERENTIAL_CONSTRAINTS
       WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'mailboxes' AND REFERENCED_TABLE_NAME = 'email_credentials'`)).toEqual([{ n: 'fk_mailboxes_send_credential', r: 'RESTRICT' }]);
  });

  test('one mailbox, one sender, linked; both sign in as the login; the key holds the sender; no grant; audited', async () => {
    const out = await create({ password: TYPED });
    expect(host.boxes.get('shoshana')).toEqual({ name: 'Shoshana R', local_part: 'shoshana', password: TYPED });
    const [box, ...more] = await q('SELECT * FROM mailboxes');
    const [s, ...others] = await q('SELECT * FROM email_credentials');
    expect([more, others]).toEqual([[], []]);
    expect(box).toMatchObject({ id: out.mailbox.id, address: ADDRESS, domain: 'example-firm.test', display_name: 'Shoshana R', imap_host: 'imap.migadu.com', imap_port: 993, imap_user: LOGIN, send_credential_id: s.id, alias_of: null, active: 1, ingest_enabled: 0 });
    expect(s).toMatchObject({ email: ADDRESS, provider: 'smtp', smtp_host: 'smtp.migadu.com', smtp_port: 465, smtp_secure: 1, smtp_user: LOGIN, from_name: 'Shoshana R', bulk_ok: 0, credential_id: null, owner_user: null, signature_html: null, events_driver: null, driver_config: null, held_at: null });
    expect([decrypt(box.imap_secret), decrypt(s.smtp_pass)]).toEqual([host.logins.get('yc-shoshana'), host.logins.get('yc-shoshana')]);
    expect(await q('SELECT id FROM channel_grants')).toEqual([]);
    const [a] = await q('SELECT status, details FROM admin_audit_log');
    expect(a).toEqual({ status: 'success', details: { action: 'mailbox_provider_create', address: ADDRESS, outcome: 'success', mailbox_id: box.id, imap_user: LOGIN, sender_id: s.id, send_tries: 1, password: 'typed' } });
    await expect(q('DELETE FROM email_credentials WHERE id = ?', [s.id])).rejects.toMatchObject({ code: 'ER_ROW_IS_REFERENCED_2' });
    const seen = await mailboxService.getMailbox(pool, box.id, { su: true });
    expect(seen.sender).toMatchObject({ state: 'linked', id: s.id, email: ADDRESS, candidate_id: null });
  });

  test('the longest names: 128 characters on the mailbox, 64 on the sender, whole characters by the engine\'s count', async () => {
    await create({ name: `${'x'.repeat(63)}\u{1F600}${'y'.repeat(200)}` });
    const [r] = await q('SELECT m.display_name AS d, ec.from_name AS f FROM mailboxes m JOIN email_credentials ec ON ec.id = m.send_credential_id');
    expect(r).toEqual({ d: `${'x'.repeat(63)}\u{1F600}${'y'.repeat(63)}`, f: 'x'.repeat(63) });
  });

  test.each(['smtp', 'gmail'])('a %s sender for the address in another case: linked, not one column of it changed', async (provider) => {
    await sender({ id: 8, email: 'Shoshana@EXAMPLE-firm.test', provider });
    const was = await q('SELECT * FROM email_credentials');
    expect((await create()).did[3]).toMatch(/^A sender for this address was there already \(#8\)/);
    expect(await q('SELECT * FROM email_credentials')).toEqual(was);
    expect((await boxes())[0].link).toBe(8);
  });
  test.each([['marketing', { bulk_ok: 1 }], ['Pabbly', { provider: 'pabbly' }]])('a %s sender for the address: no link, no second sender', async (_, over) => {
    await sender({ id: 8, ...over });
    expect((await create()).did[3]).toMatch(/^No sender was made or linked/);
    expect([(await senders()).length, (await boxes())[0].link]).toEqual([1, null]);
  });

  test.each([['smtp', {}, false], ['gmail', { provider: 'gmail' }, false], ['Pabbly', { provider: 'pabbly' }, false], ['marketing', { bulk_ok: 1 }, true]])('who may send as it now, by the real gate, is what the answer says: a %s sender', async (_, over, still) => {
    await q('INSERT INTO users SET ?', [{ user: 5, user_auth: 'authorized', roles: '' }]);
    await sender({ id: 8, ...over });
    expect((await mailboxService.staffEmailSendGate(pool, 5, ADDRESS)).ok).toBe(true);
    const { did } = await create();
    expect((await mailboxService.staffEmailSendGate(pool, 5, ADDRESS)).ok).toBe(still);
    expect(did.join(' ').includes(`Staff who send as ${ADDRESS} now need Send on this mailbox to do it.`)).toBe(!still);
  });

  test('a failure after the sender is written, before the link is: neither is there, the login gone; Add then brings it in', async () => {
    await q("CREATE TRIGGER t_fail BEFORE INSERT ON mailboxes FOR EACH ROW BEGIN IF (SELECT COUNT(*) FROM email_credentials) = 0 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'the sender is not first'; END IF; SIGNAL SQLSTATE '45001' SET MESSAGE_TEXT = 'no'; END");
    const e = await create().catch((x) => x);
    expect(e).toMatchObject({ status: 500, message: expect.stringMatching(/^The mailbox could not be saved in YisraCase\. .*Add to YisraCase/), not_done: [`${ADDRESS} is not in YisraCase.`, 'No sender was made for it.'] });
    expect([await boxes(), await senders(), host.logins.size, host.boxes.has('shoshana')]).toEqual([[], [], 0, true]);
    await q('DROP TRIGGER t_fail');
    await expect(create()).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/already a mailbox at Migadu/) });
    await add();
    const [s, ...more] = await senders();
    expect([(await boxes()).map((b) => [b.address, b.link]), s.email, more]).toEqual([[[ADDRESS, s.id]], ADDRESS, []]);
  });
  test('the sender itself cannot be written: the same', async () => {
    await q("CREATE TRIGGER t_fail BEFORE INSERT ON email_credentials FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'no'");
    await expect(create()).rejects.toMatchObject({ status: 500 });
    expect([await boxes(), await senders(), host.logins.size]).toEqual([[], [], 0]);
  });

  test('no clear answer to the create, and it landed: found in the list, the typed password set, one create', async () => {
    answerCreate = (say, b) => { host.boxes.set(b.local_part, { ...b, password: 'something else' }); return say(504, { error: 'late' }); };
    await create({ password: TYPED });
    expect(host.boxes.get('shoshana').password).toBe(TYPED);
    expect(asked.filter((a) => a.startsWith('PUT'))).toEqual(['PUT /example-firm.test/mailboxes/shoshana']);
    expect((await boxes()).length).toBe(1);
  });

  test('somebody deletes the sender that was there while it is being linked: whoever wins, no link to a sender that is gone', async () => {
    for (let i = 0; i < 12; i++) {
      for (const t of ['mailboxes', 'email_credentials']) await q(`DELETE FROM ${t}`);
      host.boxes.clear(); host.logins.clear(); asked = [];
      await sender({ id: 8 });
      const imap = require('../services/mailbox/imapTransport');
      let gone;
      imap.listFolders.mockImplementationOnce(async () => {
        gone = new Promise((ok) => setTimeout(ok, i % 6)).then(() => mailboxService.deleteSender(pool, { id: 8, email: ADDRESS })).then(() => 'deleted', (e) => e.status);
        return { folders: [] };
      });
      await create();
      const del = await gone;
      const [box] = await boxes();
      const all = await senders();
      expect(all.map((s) => s.id)).toContain(box.link);                    // a sender, and it is there
      expect(all).toHaveLength(1);
      expect([del, box.link === 8]).toEqual(del === 409 ? [409, true] : ['deleted', false]);
    }
  });
  test.each([[0, 'ER_LOCK_DEADLOCK', true], [40, 'deleted', false]])('a deadlock with a delete of the sender (which has written %i rows, so the server ends the other one): one sender, linked', async (rows, ends, kept) => {
    await sender({ id: 8 });
    const c = await mysql.createConnection({ ...TWIN.config, timezone: 'Z', connectTimeout: 8000 });
    try {
      await c.query('SET SESSION innodb_lock_wait_timeout = 5');
      await c.beginTransaction();
      for (let i = 0; i < rows; i++) await c.query('INSERT INTO app_settings (`key`, `value`) VALUES (?, 1)', [`weight_${i}`]);
      await c.query('SELECT id FROM mailboxes WHERE send_credential_id = 8 FOR UPDATE');       // deleteSender's first statement
      const imap = require('../services/mailbox/imapTransport');
      let del;
      imap.listFolders.mockImplementationOnce(async () => {
        setTimeout(() => { del = c.query('DELETE FROM email_credentials WHERE id = 8').then(() => c.commit()).then(() => 'deleted', async (e) => { await c.rollback(); return e.code; }); }, 400);
        return { folders: [] };
      });
      await create();
      expect(await del).toBe(ends);
    } finally { await c.end(); }
    const [box] = await boxes();
    expect((await senders()).map((s) => s.id)).toEqual([box.link]);
    expect(box.link === 8).toBe(kept);
  });
  test('a sender made by hand at the same moment: it waits for ours and is a duplicate, or is there first and is linked; never two', async () => {
    let byHand;
    const conn = await pool.getConnection();
    try {
      const was = pool.getConnection.bind(pool);
      let nth = 0;
      jest.spyOn(pool, 'getConnection').mockImplementation(async () => {
        const c = await was();
        if (++nth !== 2) return c;                          // 1 = the lock's connection, 2 = the transaction's
        const query = c.query.bind(c);
        c.query = async (sql, p) => {
          const r = await query(sql, p);
          if (/FROM email_credentials WHERE email = \? LIMIT 1 FOR UPDATE/.test(sql)) {
            byHand = conn.query('INSERT INTO email_credentials SET ?', [{ email: ADDRESS, smtp_host: 'h', smtp_port: 1, smtp_user: 'u', smtp_pass: 'p', from_name: 'X' }]).then(() => 'made', (e) => e.code);
            await new Promise((ok) => setTimeout(ok, 200));  // it has reached the server and waits
          }
          return r;
        };
        return c;
      });
      await create();
      const [s, ...more] = await senders();
      expect(more).toEqual([]);
      expect(s.smtp_user).toBe((await byHand) === 'made' ? 'u' : LOGIN);
      expect((await boxes())[0].link).toBe(s.id);
    } finally { conn.release(); }
  });

  describe('Add to YisraCase', () => {
    test('one sender, one row, linked; both sign in as the login; the key holds the sender; no grant; audited', async () => {
      listed();
      const out = await add();
      const [box, ...more] = await q('SELECT * FROM mailboxes');
      const [s, ...others] = await q('SELECT * FROM email_credentials');
      expect([more, others]).toEqual([[], []]);
      expect(box).toMatchObject({ id: out.mailbox.id, imap_user: LOGIN, send_credential_id: s.id, active: 1, ingest_enabled: 0 });
      expect(s).toMatchObject({ email: ADDRESS, provider: 'smtp', smtp_host: 'smtp.migadu.com', smtp_port: 465, smtp_secure: 1, smtp_user: LOGIN, from_name: 'Shoshana R', bulk_ok: 0, owner_user: null });
      expect([decrypt(box.imap_secret), decrypt(s.smtp_pass)]).toEqual([host.logins.get('yc-shoshana'), host.logins.get('yc-shoshana')]);
      expect(out.did[2]).toBe(`A sender for the address (#${s.id}) was made and linked to the mailbox. It signs in with that same login.`);
      expect(await q('SELECT id FROM channel_grants')).toEqual([]);
      expect(await q('SELECT status, details FROM admin_audit_log')).toEqual([{ status: 'success', details: { action: 'mailbox_provider_add', address: ADDRESS, outcome: 'success', mailbox_id: box.id, imap_user: LOGIN, sender_id: s.id } }]);
      await expect(q('DELETE FROM email_credentials WHERE id = ?', [s.id])).rejects.toMatchObject({ code: 'ER_ROW_IS_REFERENCED_2' });
    });
    test('a mailbox with no name at the provider: added, its sender named by the part before the @ (the column takes no NULL)', async () => {
      expect((await q("SELECT IS_NULLABLE AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'email_credentials' AND COLUMN_NAME = 'from_name'"))).toEqual([{ n: 'NO' }]);
      listed({ name: '' });
      await add();
      expect(await q('SELECT m.display_name AS d, ec.from_name AS f FROM mailboxes m JOIN email_credentials ec ON ec.id = m.send_credential_id')).toEqual([{ d: null, f: 'shoshana' }]);
    });
    test.each([['smtp', {}, 8], ['gmail', { provider: 'gmail' }, 8], ['marketing', { bulk_ok: 1 }, null], ['Pabbly', { provider: 'pabbly' }, null]])('a %s sender for the address in another case: linked when a mailbox can send through it, not one column of it changed, no second one', async (_, over, link) => {
      await sender({ id: 8, email: 'Shoshana@EXAMPLE-firm.test', ...over });
      const was = await q('SELECT * FROM email_credentials');
      listed();
      expect((await add()).did[2]).toMatch(link ? /^A sender for this address was there already \(#8\)/ : /^No sender was made or linked.*\(#8\)/);
      expect(await q('SELECT * FROM email_credentials')).toEqual(was);
      expect((await boxes()).map((b) => b.link)).toEqual([link]);
    });
    test.each([['made by it', null, null], ['smtp', {}, false], ['Pabbly', { provider: 'pabbly' }, false], ['marketing', { bulk_ok: 1 }, true]])('who may send as it afterwards, by the real gate, is what the answer says: a sender %s', async (_, over, still) => {
      await q('INSERT INTO users SET ?', [{ user: 5, user_auth: 'authorized', roles: '' }]);
      if (over) {
        await sender({ id: 8, ...over });
        expect((await mailboxService.staffEmailSendGate(pool, 5, ADDRESS)).ok).toBe(true);
      }
      listed();
      const { did } = await add();
      expect((await mailboxService.staffEmailSendGate(pool, 5, ADDRESS)).ok).toBe(!!still);      // a new one is open to nobody without Send
      expect(did.join(' ').includes(`Staff who send as ${ADDRESS} now need Send on this mailbox to do it.`)).toBe(still === false);
    });
    test.each([['the sender', 'email_credentials'], ['the row, after the sender', 'mailboxes']])('%s cannot be written: neither is there, the login gone; pressed again, one of everything', async (_, table) => {
      await q(`CREATE TRIGGER t_fail BEFORE INSERT ON ${table} FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'no'`);
      listed();
      await expect(add()).rejects.toMatchObject({ status: 500, done: [], not_done: [`${ADDRESS} was not added to YisraCase by this press.`] });
      expect([await boxes(), await senders(), host.logins.size]).toEqual([[], [], 0]);
      await q('DROP TRIGGER t_fail');
      await add();
      expect([(await boxes()).length, (await senders()).length, host.logins.size]).toEqual([1, 1, 1]);
    });
    test('a deadlock with a delete of the sender that is there: run once more; one sender, linked', async () => {
      await sender({ id: 8 });
      listed();
      const c = await mysql.createConnection({ ...TWIN.config, timezone: 'Z', connectTimeout: 8000 });
      try {
        await c.query('SET SESSION innodb_lock_wait_timeout = 5');
        await c.beginTransaction();
        for (let i = 0; i < 40; i++) await c.query('INSERT INTO app_settings (`key`, `value`) VALUES (?, 1)', [`weight_${i}`]);      // so the server ends ours
        await c.query('SELECT id FROM mailboxes WHERE send_credential_id = 8 FOR UPDATE');       // deleteSender's first statement
        const imap = require('../services/mailbox/imapTransport');
        let del;
        imap.listFolders.mockImplementationOnce(async () => {
          setTimeout(() => { del = c.query('DELETE FROM email_credentials WHERE id = 8').then(() => c.commit()).then(() => 'deleted', async (e) => { await c.rollback(); return e.code; }); }, 400);
          return { folders: [] };
        });
        await add();
        expect(await del).toBe('deleted');
      } finally { await c.end(); }
      const [s, ...more] = await senders();
      expect([more, s.smtp_user, (await boxes()).map((b) => b.link)]).toEqual([[], LOGIN, [s.id]]);
    });
  });

  test('two at once: one works, the other is told to wait; one of everything', async () => {
    const out = await Promise.allSettled([create(), create({ local: 'Shoshana' })]);
    expect(out.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(out.find((r) => r.status === 'rejected').reason).toMatchObject({ status: 409 });
    expect([(await boxes()).length, (await senders()).length, host.logins.size]).toEqual([1, 1, 1]);
  });
});
