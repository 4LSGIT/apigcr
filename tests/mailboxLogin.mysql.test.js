// tests/mailboxLogin.mysql.test.js
//
/**
 * YisraCase's own login on a mailbox, on the REAL ENGINE: the transaction and
 * the predicates of services/mailboxLoginService.js.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * A scratch MySQL 8.4 and a `*_test` database of this twin's own. It builds the
 * TABLES below from ref/database.sql (dropping them first) and drops them when
 * done.
 *
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/<name>_test npx jest --runInBand tests/mailboxLogin.mysql.test.js
 *
 * Real: the service, mailboxService, the sender rules, the Migadu driver over
 * the credentials / app_settings tables, dbLock. Stubbed: global.fetch (a
 * small stateful provider), imapTransport.listFolders, nodemailer. No network.
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'b'.repeat(64);

jest.mock('../services/mailbox/imapTransport', () => ({ ...jest.requireActual('../services/mailbox/imapTransport'), listFolders: jest.fn(async () => ({ folders: [] })) }));
jest.mock('nodemailer', () => ({ ...jest.requireActual('nodemailer'), createTransport: jest.fn(() => ({ verify: async () => true, close: () => {} })) }));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(async () => {}) }));

const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[mailboxLogin.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;

const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['mailboxes', 'email_credentials', 'channel_grants', 'admin_audit_log', 'app_settings', 'credentials'];

maybe('own login on real MySQL', () => {
  const fs = require('fs');
  const path = require('path');
  const mysql = require('mysql2/promise');
  const { encrypt, decrypt } = require('../lib/credentialCrypto');
  const { withTransaction } = require('../lib/withTransaction');
  const { alert } = require('../lib/alerting');
  const { adoptProviderLogin, writeLogin } = require('../services/mailboxLoginService');

  const OLD = 'old-mailbox-password-1';
  const LOGIN = 'yc-shoshana@firm.test';
  const ACTOR = { userId: 6, username: 'it', route: '/x', method: 'POST', ip: '1.1.1.1', userAgent: 'jest' };
  let pool; let atProvider;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const adopt = () => adoptProviderLogin(pool, 1, ACTOR, { pauseMs: 1, timeoutMs: 500, retireDelayMs: 0 });
  const rows = async () => {
    const [m] = await q('SELECT imap_user, imap_secret FROM mailboxes WHERE id = 1');
    const [s] = await q('SELECT smtp_user, smtp_pass FROM email_credentials WHERE id = 3');
    return { imap: m.imap_user, secret: decrypt(m.imap_secret), smtp: s.smtp_user, pass: decrypt(s.smtp_pass) };
  };
  const UNTOUCHED = { imap: 'shoshana@firm.test', secret: OLD, smtp: 'shoshana@firm.test', pass: OLD };

  function ddl(table) {
    const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    const create = new RegExp('CREATE TABLE `' + table + '` \\([\\s\\S]*?\\n\\) ENGINE[^\\n]*;').exec(dump);
    if (!create) throw new Error(`mailboxLogin.mysql: no CREATE TABLE for ${table} in ref/database.sql`);
    const alters = [...dump.matchAll(new RegExp('ALTER TABLE `' + table + '`\\n[\\s\\S]*?;\\n', 'g'))].map((m) => m[0]).filter((a) => !/ADD CONSTRAINT/.test(a));
    return [create[0], ...alters].map((s) => s.trim().replace(/;$/, ''));
  }
  const addBox = (over) => q('INSERT INTO mailboxes SET ?', [{
    address: 'x@firm.test', domain: 'firm.test', imap_host: 'imap.migadu.com', imap_port: 993, imap_user: 'x@firm.test',
    imap_secret: encrypt(OLD), ingest_folders: '{"INBOX": {"emit_to_rules": true}}', ...over,
  }]);
  const addSender = (over) => q('INSERT INTO email_credentials SET ?', [{
    email: 'x@firm.test', provider: 'smtp', smtp_host: 'smtp.migadu.com', smtp_port: 465, smtp_user: 'x@firm.test', smtp_pass: encrypt(OLD), from_name: 'X', ...over,
  }]);

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectTimeout: 8000, connectionLimit: 4 });
    pool.pool.on('connection', (c) => { c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`); });
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    for (const t of TABLES) for (const s of ddl(t)) await q(s);
  }, 60000);
  afterAll(async () => {
    if (!pool) return;
    try { for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``); } finally { await pool.end(); }
  }, 60000);

  beforeEach(async () => {
    await q('DROP TRIGGER IF EXISTS t_fail');
    for (const t of TABLES) await q(`DELETE FROM \`${t}\``);
    await addBox({ id: 1, address: 'shoshana@firm.test', imap_user: 'shoshana@firm.test', send_credential_id: 3 });
    await addSender({ id: 3, email: 'Shoshana@firm.test', smtp_user: 'shoshana@firm.test' });
    await q('INSERT INTO credentials SET ?', [{ id: 7, name: 'mail host', type: 'basic', config: JSON.stringify({ username: 'u', password: 'k' }), allowed_urls: JSON.stringify(['https://api.migadu.com/*']) }]);
    await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mail_provider_credential_id', '7')");
    atProvider = new Map();
    alert.mockClear();
    for (const k of ['log', 'warn', 'error']) jest.spyOn(console, k).mockImplementation(() => {});
    global.fetch = jest.fn(async (url, { method, body }) => {
      const say = (status, o) => ({ ok: status < 300, status, text: async () => JSON.stringify(o) });
      const m = /^https:\/\/api\.migadu\.com\/v1\/domains\/firm\.test\/mailboxes\/shoshana(?:\/identities(?:\/([^/]+))?)?$/.exec(url);
      if (!m) return say(404, { error: 'no such mailbox' });
      if (method === 'POST') { const b = JSON.parse(body); atProvider.set(b.local_part, b.password); return say(200, {}); }
      if (!m[1]) return say(200, { identities: [...atProvider.keys()].map((l) => ({ local_part: l })) });
      if (!atProvider.has(m[1])) return say(404, { error: 'no such identity' });
      if (method === 'PUT') atProvider.set(m[1], JSON.parse(body).password);
      if (method === 'DELETE') atProvider.delete(m[1]);
      return say(200, {});
    });
  });
  afterEach(() => jest.restoreAllMocks());

  test('both rows are written together, hold the provider\'s password, and it is stored whole', async () => {
    const out = await adopt();
    const pw = atProvider.get('yc-shoshana');
    expect(pw).toMatch(/^[A-Za-z0-9]{40}$/);
    expect(await rows()).toEqual({ imap: LOGIN, secret: pw, smtp: LOGIN, pass: pw });
    expect(out.login).toEqual({ imap_user: LOGIN, sender: 'repointed' });
    expect(out.mailbox).toMatchObject({ id: 1, has_secret: true, provider_login: { provider: 'Migadu', own_login: true } });
    const [{ n }] = await q('SELECT CHAR_LENGTH(smtp_pass) AS n FROM email_credentials WHERE id = 3');
    expect(n).toBeLessThanOrEqual(255);
    const [a] = await q('SELECT tool, user_id, status, details FROM admin_audit_log');
    expect(a).toMatchObject({ tool: 'mailboxes', status: 'success', details: { mailbox_id: 1, sender_id: 3, imap_user: { from: 'shoshana@firm.test', to: LOGIN } } });
  });

  test('a renewal: a NEW login in both rows, the one before it gone at the provider', async () => {
    await adopt();
    const first = atProvider.get('yc-shoshana');
    const out = await adopt();
    expect(out.login.imap_user).toMatch(/^yc-shoshana-[a-z][0-9][a-z][0-9]@firm\.test$/);
    const [[name, second], ...rest] = [...atProvider];
    expect([`${name}@firm.test`, rest]).toEqual([out.login.imap_user, []]);
    expect(second).not.toBe(first);
    expect(await rows()).toEqual({ imap: out.login.imap_user, secret: second, smtp: out.login.imap_user, pass: second });
  });

  test('the sender\'s UPDATE fails: the mailbox\'s is rolled back with it, and the login is removed', async () => {
    await q("CREATE TRIGGER t_fail BEFORE UPDATE ON email_credentials FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'no'");
    await expect(adopt()).rejects.toMatchObject({ status: 500 });
    expect(await rows()).toEqual(UNTOUCHED);
    expect(atProvider.size).toBe(0);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(await q('SELECT id FROM admin_audit_log')).toEqual([]);
  });

  test('the engine DOES cut a longer value silently (why the length is checked), and writeLogin refuses one', async () => {
    await q('UPDATE email_credentials SET smtp_pass = ? WHERE id = 3', ['x'.repeat(300)]);
    const [{ n }] = await q('SELECT CHAR_LENGTH(smtp_pass) AS n FROM email_credentials WHERE id = 3');
    expect(n).toBe(255);
    await q('UPDATE email_credentials SET smtp_pass = ? WHERE id = 3', [encrypt(OLD)]);
    await expect(withTransaction(pool, (c) => writeLogin(c, { mailboxId: 1, login: LOGIN, password: 'p'.repeat(200), senderId: 3 })))
      .rejects.toMatchObject({ status: 400 });
    expect(await rows()).toEqual(UNTOUCHED);
  });

  test('a marketing sender on the same login: writeLogin refuses, both rows as before', async () => {
    await addSender({ id: 4, email: 'news@firm.test', smtp_user: LOGIN.toUpperCase(), bulk_ok: 1 });
    await expect(withTransaction(pool, (c) => writeLogin(c, { mailboxId: 1, login: LOGIN, password: 'p', senderId: 3 })))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/bulk/) });
    expect(await rows()).toEqual(UNTOUCHED);
  });

  test('who shares the sender: its own send-as address may, another mailbox or another box\'s alias may not', async () => {
    await addBox({ id: 2, address: 'rena@firm.test', imap_user: 'shoshana@firm.test', imap_secret: null, alias_of: 1, send_credential_id: 3, ingest_enabled: 0 });
    expect((await adopt()).login).toMatchObject({ sender: 'repointed', reason: expect.stringMatching(/^rena@firm\.test sends/) });
    await q('UPDATE email_credentials SET smtp_user = ? WHERE id = 3', ['shoshana@firm.test']);
    for (const aliasOf of [null, 9]) {
      await q('UPDATE mailboxes SET alias_of = ? WHERE id = 2', [aliasOf]);
      expect((await adopt()).login).toMatchObject({ sender: 'unchanged', reason: expect.stringMatching(/also used by mailbox #2/) });
    }
    expect((await rows()).smtp).toBe('shoshana@firm.test');
  });

  test('who signs in with a name, in any case and at any host: it is not taken, and not removed; an alias copy does not count', async () => {
    const LEFT = 'leftover-password';
    const start = async () => {
      atProvider = new Map([['yc-shoshana', LEFT], ['phone', LEFT]]);
      await q("UPDATE mailboxes SET imap_user = 'shoshana@firm.test' WHERE id = 1");
      await q("UPDATE email_credentials SET smtp_user = 'shoshana@firm.test' WHERE id = 3");
    };
    const avoided = async () => {
      await start();
      expect((await adopt()).login.imap_user).toMatch(/^yc-shoshana-[a-z0-9]{4}@/);
      expect(atProvider.get('yc-shoshana')).toBe(LEFT);
      expect([...atProvider.values()].filter((p) => p === LEFT)).toHaveLength(2);   // the hand-made one too
    };
    await addBox({ id: 2, address: 'b@firm.test', imap_host: 'imap.other.test', imap_user: 'YC-Shoshana@firm.test' });
    await avoided();
    await q('UPDATE mailboxes SET alias_of = 1 WHERE id = 2');
    await start();
    expect((await adopt()).login.imap_user).not.toBe(LOGIN);
    expect([atProvider.has('yc-shoshana'), atProvider.get('phone')]).toEqual([false, LEFT]);   // a leftover: removed
    await addSender({ id: 4, email: 'b@firm.test', smtp_host: 'smtp.other.test', smtp_user: 'YC-Shoshana@firm.test' });
    await avoided();
    // The same sender keeps a login that a press moves away from.
    await q('UPDATE mailboxes SET imap_user = ? WHERE id = 1', [LOGIN]);
    expect((await adopt()).login.note).toMatch(/kept: sender #4/);
    expect(atProvider.get('yc-shoshana')).toBe(LEFT);
  });

  test('a commit whose answer is lost while it is still being applied: waited for, then a success', async () => {
    const get = pool.getConnection.bind(pool);
    let landed = false;
    jest.spyOn(pool, 'getConnection').mockImplementation(async () => {
      const c = await get();
      const commit = c.commit.bind(c); const rollback = c.rollback.bind(c); const release = c.release.bind(c);
      const back = () => { Object.assign(c, { commit, rollback, release }); };
      c.commit = async () => {
        c.rollback = async () => {};                       // the socket is gone: no rollback reaches the server …
        c.release = () => {};
        setTimeout(async () => { await commit(); landed = true; back(); release(); }, 300);   // … and the commit lands later
        throw Object.assign(new Error('gone'), { code: 'PROTOCOL_CONNECTION_LOST' });
      };
      return c;
    });
    const out = await adopt();
    expect(landed).toBe(true);
    expect(out.login).toEqual({ imap_user: LOGIN, sender: 'repointed' });
    expect(await rows()).toMatchObject({ imap: LOGIN, secret: atProvider.get('yc-shoshana') });
    expect(alert).not.toHaveBeenCalled();
  });

  test('two at once: one is refused, and the stored password is the one at the provider', async () => {
    const out = await Promise.allSettled([adopt(), adopt()]);
    expect(out.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(out.find((r) => r.status === 'rejected').reason).toMatchObject({ status: 409 });
    const pw = atProvider.get('yc-shoshana');
    expect(await rows()).toMatchObject({ secret: pw, pass: pw });
    // The lock was given back.
    await expect(adopt()).resolves.toBeTruthy();
  });
});
