// tests/mailProviderView.mysql.test.js
//
/**
 * Which YisraCase mailboxes belong to a domain, on the REAL ENGINE: the
 * predicate of services/mailProviderViewService.js domainView, and the types its
 * columns come back as.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * A scratch MySQL 8.4 and a `*_test` database of this twin's own. It builds the
 * TABLES below from ref/database.sql (dropping them first) and drops them when
 * done.
 *
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/<name>_test npx jest --runInBand tests/mailProviderView.mysql.test.js
 *
 * Real: the service, the Migadu driver over the credentials / app_settings
 * tables. Stubbed: global.fetch. No network. Mutation-checked by exit code.
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'b'.repeat(64);

const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[mailProviderView.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;

const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['mailboxes', 'email_credentials', 'contact_emails', 'app_settings', 'credentials'];

maybe('the mailboxes of a domain on real MySQL', () => {
  const fs = require('fs');
  const path = require('path');
  const mysql = require('mysql2/promise');
  const { overview, domainView } = require('../services/mailProviderViewService');

  let pool; let there;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  function ddl(table) {
    const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    const create = new RegExp('CREATE TABLE `' + table + '` \\([\\s\\S]*?\\n\\) ENGINE[^\\n]*;').exec(dump);
    if (!create) throw new Error(`mailProviderView.mysql: no CREATE TABLE for ${table} in ref/database.sql`);
    const alters = [...dump.matchAll(new RegExp('ALTER TABLE `' + table + '`\\n[\\s\\S]*?;\\n', 'g'))].map((m) => m[0]).filter((a) => !/ADD CONSTRAINT/.test(a));
    return [create[0], ...alters].map((s) => s.trim().replace(/;$/, ''));
  }
  const addBox = (id, address, over = {}) => q('INSERT INTO mailboxes SET ?', [{
    id, address, domain: address.split('@').pop(), imap_host: 'imap.migadu.com', imap_port: 993, imap_user: address, ingest_folders: '{}', ...over,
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
    for (const t of TABLES) await q(`DELETE FROM \`${t}\``);
    await q('INSERT INTO credentials SET ?', [{ id: 7, name: 'mail host', type: 'basic', config: JSON.stringify({ username: 'u', password: 'k' }), allowed_urls: JSON.stringify(['https://api.migadu.com/*']) }]);
    await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mail_provider_credential_id', '7')");
    there = [];
    global.fetch = jest.fn(async (url) => ({
      ok: true, status: 200,
      text: async () => JSON.stringify(/aliases$/.test(url) ? { address_aliases: [] } : { mailboxes: there, domains: [] }),
    }));
  });

  const ids = async (domain) => (await domainView(pool, domain)).missing.map((r) => r.id).sort();

  test('exactly the domain: not one it is the tail of, not a subdomain, not one it is the start of', async () => {
    await addBox(1, 'a@firm1.test');
    await addBox(2, 'a@xfirm1.test');
    await addBox(3, 'a@sub.firm1.test');
    await addBox(4, 'a@firm1.test.other.test');
    await addBox(5, 'firm1.test@other.test');
    await addBox(6, 'b@FIRM1.test');
    expect(await ids('firm1.test')).toEqual([1, 6]);
    expect(await ids('xfirm1.test')).toEqual([2]);
    expect(await ids('sub.firm1.test')).toEqual([3]);
  });

  test('_ and % in a name are letters, and match only themselves', async () => {
    await addBox(1, 'a_b@firm1.test', { imap_user: 'yc-ab@firm1.test' });
    await addBox(2, 'axb@firm1.test');
    await addBox(3, '50%off@firm1.test');
    there = [{ local_part: 'a_b', address: 'a_b@firm1.test' }, { local_part: '50%off', address: '50%off@firm1.test' }];
    const got = await domainView(pool, 'firm1.test');
    expect(got.mailboxes.map((m) => m.yc)).toEqual([{ id: 1, label: 'a_b@firm1.test', own_login: true, active: true, reads: true }, { id: 3, label: '50%off@firm1.test', own_login: false, active: true, reads: true }]);
    expect(got.missing).toEqual([{ id: 2, address: 'axb@firm1.test', alias: false, active: true, reads: true }]);
  });

  test('a send-as row and the types; a retired row counts and is not read, nor is one with reading off; another host is not missing', async () => {
    await addBox(1, 'a@firm1.test', { active: 0, display_name: 'Old desk' });
    await addBox(2, 'b@firm1.test', { alias_of: 1, ingest_enabled: 0 });
    await addBox(3, 'c@firm1.test', { imap_host: 'imap.gmail.com' });
    expect((await domainView(pool, 'firm1.test')).missing).toEqual([{ id: 1, address: 'a@firm1.test', alias: false, active: false, reads: false }, { id: 2, address: 'b@firm1.test', alias: true, active: true, reads: false }]);
    there = [{ address: 'A@firm1.test' }, { address: 'b@firm1.test' }];
    expect((await domainView(pool, 'firm1.test')).mailboxes.map((m) => m.yc)).toEqual([{ id: 1, label: 'Old desk', own_login: false, active: false, reads: false }, { id: 2, label: 'b@firm1.test', own_login: null, active: true, reads: false }]);
  });

  test('what adding would change: the first row on a domain, a sender staff can use, a contact\'s address today', async () => {
    const sender = (id, email, bulk_ok) => q('INSERT INTO email_credentials SET ?', [{ id, email, bulk_ok, smtp_host: 'h', smtp_port: 465, smtp_user: 'u', smtp_pass: 'p', from_name: 'X' }]);
    await sender(8, 'A@Firm1.test', 0);
    await sender(9, 'b@firm1.test', 1);
    for (const [contact_id, email, end_date] of [[1, 'B@firm1.test', null], [2, 'a@firm1.test', '2026-01-01'], [3, 'xc@firm1.test', null]]) await q('INSERT INTO contact_emails SET ?', [{ contact_id, email, end_date }]);
    there = ['a', 'b', 'c'].map((l) => ({ local_part: l, address: `${l}@firm1.test` }));
    const view = async () => { const v = await domainView(pool, 'firm1.test'); return [v.first_on_domain, ...v.mailboxes.map((m) => [m.sender_id, m.is_contact_email])]; };
    await addBox(5, 'x@sub.firm1.test');
    expect(await view()).toEqual([true, [8, false], [null, true], [null, false]]);
    await addBox(6, 'c@FIRM1.test', { active: 0, alias_of: 5 });
    expect(await view()).toEqual([false, [8, false], [null, true], [null, null]]);
    // The rule it speaks of agrees, on the same rows.
    const { landsInside } = require('../lib/resetAddress');
    expect([await landsInside(pool, 'anyone@firm1.test'), await landsInside(pool, 'anyone@firm2.test')]).toEqual([true, false]);
  });

  test('the setting: none, then one', async () => {
    expect(await overview(pool)).toEqual({ provider: 'Migadu', domains: [] });
    await q('DELETE FROM app_settings');
    expect(await overview(pool)).toBeNull();
  });
});
