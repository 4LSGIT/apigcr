// tests/mailProviderWatch.mysql.test.js
//
/**
 * The mail provider's watch on the REAL ENGINE: the rows it opens, raises and
 * closes in system_alerts / alert_state, its own mail_provider_watch_state row
 * (which no sweep writes), and which mailboxes rows it judges
 * (services/mailProviderWatchService.js).
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * A scratch MySQL 8.4 and a `*_test` database of this twin's own, plus a second
 * one it creates beside it (<name>_b_test) for the second tenant. It builds the
 * TABLES below in both from ref/database.sql (dropping them first), and drops
 * the tables and the second database when done.
 *
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/<name>_test npx jest --runInBand tests/mailProviderWatch.mysql.test.js
 *
 * Real: the service, the panel's line-up, the setting reads, the sweep. Stubbed at the
 * driver seam: the Migadu driver's five reads, answering from `there`. Mail and
 * SMS senders are stubs. The
 * failing DNS value is INVENTED (none has ever been seen). No network. Time is
 * passed in; nothing waits. Mutation-checked by exit code.
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'b'.repeat(64);

jest.mock('../services/mailProvider/migaduDriver', () => ({
  ...jest.requireActual('../services/mailProvider/migaduDriver'),
  listDomains: jest.fn(), domainChecks: jest.fn(), listMailboxes: jest.fn(), listAliases: jest.fn(), getMailbox: jest.fn(),
}));
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => { throw new Error('no mail from a twin'); }) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => { throw new Error('no SMS from a twin'); }) }));

const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[mailProviderWatch.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;

const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['system_alerts', 'alert_state', 'app_settings', 'mailboxes'];
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-12-25T00:00:00Z');
const iso = (ms) => new Date(ms).toISOString();

maybe('the watch on real MySQL', () => {
  const fs = require('fs');
  const path = require('path');
  const mysql = require('mysql2/promise');
  const driver = require('../services/mailProvider/migaduDriver');
  const { providerError } = require('../services/mailProvider/providerCommon');
  const { run } = require('../services/mailProviderWatchService');
  const alerting = require('../lib/alerting');

  let one; let two; let there; let dbB;
  const q = async (sql, p, pool = one) => (await pool.query(sql, p))[0];
  function ddl(table) {
    const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    const create = new RegExp('CREATE TABLE `' + table + '` \\([\\s\\S]*?\\n\\) ENGINE[^\\n]*;').exec(dump);
    if (!create) throw new Error(`mailProviderWatch.mysql: no CREATE TABLE for ${table} in ref/database.sql`);
    const alters = [...dump.matchAll(new RegExp('ALTER TABLE `' + table + '`\\n[\\s\\S]*?;\\n', 'g'))].map((m) => m[0]).filter((a) => !/ADD CONSTRAINT/.test(a));
    return [create[0], ...alters].map((s) => s.trim().replace(/;$/, ''));
  }
  const pool = (config) => {
    const p = mysql.createPool({ ...config, timezone: 'Z', connectTimeout: 8000, connectionLimit: 4 });
    p.pool.on('connection', (c) => { c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`); });
    return p;
  };

  beforeAll(async () => {
    one = pool(TWIN.config);
    dbB = TWIN.config.database.replace(/_test$/, '_b_test');
    await q(`DROP DATABASE IF EXISTS \`${dbB}\``);
    await q(`CREATE DATABASE \`${dbB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    two = pool({ ...TWIN.config, database: dbB });
    for (const p of [one, two]) {
      for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``, [], p);
      for (const t of TABLES) for (const s of ddl(t)) await q(s, [], p);
    }
  }, 60000);
  afterAll(async () => {
    if (!one) return;
    try {
      for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
      await q(`DROP DATABASE IF EXISTS \`${dbB}\``);
    } finally { await one.end(); if (two) await two.end(); }
  }, 60000);

  const emptyDomain = () => ({ checks: { ok: true, failing: [], passing: ['mx', 'spf', 'dkim'] }, mailboxes: [], aliases: [] });
  const reads = () => ['listDomains', 'domainChecks', 'listMailboxes', 'listAliases', 'getMailbox'].reduce((n, k) => n + driver[k].mock.calls.length, 0);
  beforeEach(async () => {
    for (const p of [one, two]) {
      for (const t of TABLES) await q(`DELETE FROM \`${t}\``, [], p);
      await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mail_provider_credential_id', '7'), ('error_sweep_state', '{\"wf_step_id\": 5}')", [], p);
    }
    there = new Map([[one, { 'firm1.test': emptyDomain(), 'firm2.test': emptyDomain() }], [two, { 'firm9.test': emptyDomain() }]]);
    const domainOf = (db, name) => { const d = there.get(db)[name]; if (d.fails) throw d.fails; return d; };
    driver.listDomains.mockReset().mockImplementation(async (db) => {
      if (there.get(db).fails) throw there.get(db).fails;
      return Object.keys(there.get(db)).map((name) => ({ name, active: true, canSend: true, canReceive: true, catchAll: [] }));
    });
    driver.domainChecks.mockReset().mockImplementation(async (db, domain) => domainOf(db, domain).checks);
    driver.listMailboxes.mockReset().mockImplementation(async (db, { domain }) => domainOf(db, domain).mailboxes);
    driver.listAliases.mockReset().mockImplementation(async (db, { domain }) => domainOf(db, domain).aliases);
    // `hidden` = there, and left out of the list of mailboxes; `ask` = what asking for one box answers instead.
    driver.getMailbox.mockReset().mockImplementation(async (db, { domain, local }) => {
      const d = domainOf(db, domain);
      if (d.ask) throw d.ask;
      if (!(d.hidden || []).includes(local)) throw GONE;
      return { address: `${local}@${domain}` };
    });
    for (const k of ['warn', 'error']) jest.spyOn(console, k).mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  const failing = (...names) => ({ ok: false, failing: names.map((check) => ({ check, value: 'x' })), passing: ['mx', 'spf', 'dkim'].filter((n) => !names.includes(n)) });
  const FAILING = { ...failing('spf'), failing: [{ check: 'spf', value: 'record not found' }] };
  const GONE = providerError('PROVIDER_NOT_FOUND', 'Migadu answered 404', { httpStatus: 404 });
  const FORBIDDEN = providerError('PROVIDER_UNAUTHORIZED', 'Migadu answered 403', { httpStatus: 403 });
  const DOWN = providerError('PROVIDER_UNREACHABLE', 'Migadu did not answer in time');
  const REFUSED = providerError('PROVIDER_UNAUTHORIZED', 'Migadu answered 401', { httpStatus: 401 });
  const boxThere = (address, over = {}) => ({ address, local: address.split('@')[0], name: '', active: true, maySend: true, mayReceive: true, mayReadImap: true, forwards: [], logins: [], whole: true, ...over });
  const waiting = (askedAt) => ({ address: 'person1@elsewhere.test', state: 'waiting', askedAt });
  const addBox = (id, address, over = {}, p = one) => q('INSERT INTO mailboxes SET ?', [{
    id, address, domain: address.split('@').pop(), imap_host: 'imap.migadu.com', imap_port: 993, imap_user: address, ingest_folders: '{}', ...over,
  }], p);
  const at = (n, p = one) => run(p, { now: T0 + n * DAY });
  const openRows = (p = one) => q('SELECT group_key, kind, severity FROM system_alerts WHERE resolved_at IS NULL ORDER BY group_key', [], p).then((r) => r.map((x) => [x.group_key, x.kind, x.severity]));
  const count = async (p = one) => (await q('SELECT COUNT(*) AS n FROM system_alerts', [], p))[0].n;
  const STATE = 'mail_provider_watch_state';
  const setting = async (key) => ((await q('SELECT `value` FROM app_settings WHERE `key` = ?', [key]))[0] || {}).value;
  const kept = async () => JSON.parse(await setting(STATE));
  const FWD = 'mailprov:fwd:box1@firm1.test:person1@elsewhere.test';

  /** Every condition at once. */
  async function allWrong() {
    const d = there.get(one);
    d['firm1.test'].checks = FAILING;
    d['firm1.test'].mailboxes = [
      boxThere('box1@firm1.test', { forwards: [waiting(iso(T0 - 4 * DAY)), { address: 'person2@elsewhere.test', state: 'blocked', askedAt: null }] }),
      boxThere('off@firm1.test', { active: false }), boxThere('noimap@firm1.test', { mayReadImap: false }),
    ];
    await addBox(1, 'gone@firm1.test'); await addBox(2, 'off@firm1.test'); await addBox(3, 'noimap@firm1.test');
  }
  const ALL = (second) => [
    ['mailprov:dns:firm1.test', 'dns_failing', second], [FWD, 'forward_waiting', second],
    ['mailprov:fwd:box1@firm1.test:person2@elsewhere.test', 'forward_blocked', 'error'],
    ['mailprov:read:1', 'cannot_read', 'error'], ['mailprov:read:2', 'cannot_read', 'error'], ['mailprov:read:3', 'cannot_read', 'error'],
  ];

  test('each condition opens one row, and its state; found again it is the same row, a warning now an error; gone, it closes', async () => {
    await allWrong();
    expect(await at(0)).toEqual({ ran: true, found: 6, opened: 6, closed: 0, raised: 0, unread: [] });
    expect(await openRows()).toEqual(ALL('warning'));
    const [row] = await q("SELECT * FROM system_alerts WHERE group_key = 'mailprov:read:1'");
    expect(row).toMatchObject({ source: 'mail_provider', ref_table: 'mailboxes', ref_id: 1, dedup_key: null, digested_at: null, context: { domain: 'firm1.test', mailbox_id: 1, address: 'gone@firm1.test' } });
    expect(await q('SELECT group_key, occurrence_count FROM alert_state')).toHaveLength(6);

    expect(await at(1)).toMatchObject({ found: 6, opened: 0, closed: 0, raised: 2 });
    expect(await openRows()).toEqual(ALL('error'));
    expect(await at(2)).toMatchObject({ found: 6, opened: 0, closed: 0, raised: 0 });
    expect(await count()).toBe(6);

    there.get(one)['firm1.test'] = { ...emptyDomain(), mailboxes: ['gone', 'off', 'noimap'].map((n) => boxThere(`${n}@firm1.test`)) };
    expect(await at(3)).toMatchObject({ found: 0, opened: 0, closed: 6 });
    expect(await openRows()).toEqual([]);
    expect((await q('SELECT resolved_at FROM system_alerts')).every((r) => r.resolved_at instanceof Date)).toBe(true);
  });

  test('raised: it says what fails now and goes to the digest again; one already an error is not mailed twice', async () => {
    there.get(one)['firm1.test'].checks = FAILING;
    await at(0);
    await q('UPDATE system_alerts SET digested_at = NOW()');
    there.get(one)['firm1.test'].checks = failing('dkim');
    await at(1);
    let [row] = await q('SELECT severity, digested_at, title, message, context FROM system_alerts');
    expect(row).toMatchObject({ severity: 'error', digested_at: null, title: 'firm1.test: DNS checks failing at Migadu (dkim)', context: { domain: 'firm1.test', failing: [{ check: 'dkim', value: 'x' }] } });
    expect(row.message).toContain('dkim = x');
    await q('UPDATE system_alerts SET digested_at = NOW()');
    await at(2);
    [row] = await q('SELECT severity, digested_at FROM system_alerts');
    expect(row.severity).toBe('error');
    expect(row.digested_at).toBeInstanceOf(Date);
  });

  test('acknowledged and then worse: still acknowledged, so the digest does not carry it', async () => {
    const d = there.get(one)['firm1.test'];
    d.checks = failing('spf');
    await at(0); await at(1);
    await q("UPDATE system_alerts SET acked_at = NOW(), acked_by = 'it', digested_at = NOW()");
    d.checks = failing('spf', 'mx');
    await at(2);
    const [row] = await q('SELECT acked_at, acked_by, title FROM system_alerts');
    expect(row).toMatchObject({ acked_at: expect.any(Date), acked_by: 'it' });
    expect(row.title).toContain('mx');
    // The digest of a sweep, with it acknowledged and without. (The scans fail here, so there is always something to mail.)
    await q("INSERT INTO app_settings (`key`, `value`) VALUES ('alert_recipients', 'it@firm1.test'), ('alert_from_email', 'auto@firm1.test')");
    const send = require('../services/emailService').sendEmail.mockReset().mockResolvedValue({});
    const mailed = async () => { send.mockClear(); await alerting.runErrorSweep(one); expect(send).toHaveBeenCalledTimes(1); return send.mock.calls[0][1].html.includes('mailprov:dns:firm1.test'); };
    expect(await mailed()).toBe(false);
    await q("UPDATE system_alerts SET acked_at = IF(source = 'mail_provider', NULL, acked_at)");
    await q("UPDATE system_alerts SET digested_at = NULL WHERE source = 'sweep'");
    await q('DELETE FROM alert_state');
    expect(await mailed()).toBe(true);
  });

  test('rows of other sources are never touched; one a person acknowledged is raised and stays acknowledged', async () => {
    await q('INSERT INTO system_alerts SET ?', [{ source: 'oauth', kind: 'refresh_failed', group_key: 'oauth:3', severity: 'warning', title: 'x', context: '{"domain": "firm1.test"}' }]);
    there.get(one)['firm1.test'].checks = FAILING;
    await at(0);
    await q("UPDATE system_alerts SET acked_at = NOW(), acked_by = 'it' WHERE source = 'mail_provider'");
    expect(await at(1)).toMatchObject({ opened: 0, closed: 0, raised: 1 });
    const [row] = await q("SELECT severity, acked_at FROM system_alerts WHERE source = 'mail_provider'");
    expect(row).toEqual({ severity: 'error', acked_at: expect.any(Date) });
    expect(await openRows()).toContainEqual(['oauth:3', 'refresh_failed', 'warning']);
  });

  test('a mailbox read here that takes no mail there: one error; not said, it stays; retired here, it closes', async () => {
    await addBox(1, 'box1@firm1.test');
    const say = (mayReceive) => { there.get(one)['firm1.test'].mailboxes = [boxThere('box1@firm1.test', { mayReceive })]; };
    say(false);
    expect(await at(0)).toMatchObject({ found: 1, opened: 1 });
    expect(await openRows()).toEqual([['mailprov:recv:1', 'not_receiving', 'error']]);
    say(null);
    expect(await at(1)).toMatchObject({ found: 0, closed: 0 });
    say(true);
    expect(await at(2)).toMatchObject({ closed: 1 });
    say(false);
    expect(await at(3)).toMatchObject({ opened: 1 });
    await q('UPDATE mailboxes SET active = 0 WHERE id = 1');
    expect(await at(4)).toMatchObject({ found: 0, closed: 1 });
  });

  test('a waiting forward that is then blocked: the same row, an error', async () => {
    there.get(one)['firm1.test'].mailboxes = [boxThere('box1@firm1.test', { forwards: [waiting(iso(T0 - 4 * DAY))] })];
    await at(0);
    there.get(one)['firm1.test'].mailboxes[0].forwards[0].state = 'blocked';
    expect(await at(1)).toMatchObject({ opened: 0, raised: 1 });
    expect(await openRows()).toEqual([[FWD, 'forward_blocked', 'error']]);
  });

  test('a waiting forward with no date: counted from the first look, across an unread one, forgotten when it is gone', async () => {
    const d = there.get(one);
    d['firm1.test'].mailboxes = [boxThere('box1@firm1.test', { forwards: [waiting(null)] })];
    await at(0);
    expect(await kept()).toEqual({ at: iso(T0), waiting: { [FWD]: { since: iso(T0), domain: 'firm1.test' } }, unread: {} });
    d['firm1.test'].fails = DOWN;
    await at(2);
    delete d['firm1.test'].fails;
    await at(3);
    expect(await openRows()).toEqual([]);
    await at(4);
    expect(await openRows()).toEqual([[FWD, 'forward_waiting', 'warning']]);
    d['firm1.test'].mailboxes = [];
    expect(await at(5)).toMatchObject({ closed: 1 });
    expect((await kept()).waiting).toEqual({});
  });

  test('a failed read closes nothing of that domain and opens nothing; the other domain is judged', async () => {
    await allWrong();
    there.get(one)['firm2.test'].checks = FAILING;
    await at(0);
    there.set(one, { 'firm1.test': { ...emptyDomain(), fails: DOWN }, 'firm2.test': emptyDomain() });
    expect(await at(1)).toMatchObject({ ran: true, found: 0, opened: 0, closed: 1, raised: 0, unread: ['firm1.test'] });
    expect(await openRows()).toEqual(ALL('warning'));
    there.get(one).fails = DOWN;
    expect(await at(2)).toMatchObject({ ran: true, reason: 'unreadable', opened: 0, closed: 0 });
    expect(await openRows()).toEqual(ALL('warning'));
  });

  test('not authorized: closes nothing anywhere, opens only its own row, once; the next good read closes that', async () => {
    await allWrong();
    await at(0);
    const wrong = there.get(one);
    there.set(one, { fails: REFUSED });
    expect(await at(1)).toMatchObject({ reason: 'not_authorized', opened: 1, closed: 0, raised: 0 });
    expect(await at(2)).toMatchObject({ reason: 'not_authorized', opened: 0, closed: 0, raised: 0 });
    expect(await openRows()).toEqual([['mailprov:auth', 'not_authorized', 'error'], ...ALL('warning')]);
    // At a domain, after the list was read: the same.
    there.set(one, { 'firm1.test': emptyDomain(), 'firm2.test': { ...emptyDomain(), fails: REFUSED } });
    expect(await at(3)).toMatchObject({ reason: 'not_authorized', opened: 0, closed: 0 });
    there.set(one, wrong);
    expect(await at(4)).toMatchObject({ opened: 0, closed: 1 });
    expect(await openRows()).toEqual(ALL('error'));
  });

  test('no credential chosen, or switched off: the provider is not asked and no row is touched', async () => {
    await allWrong();
    await at(0);
    there.set(one, { 'firm1.test': emptyDomain() });
    const asked = reads();
    const snap = async () => JSON.stringify([await q('SELECT * FROM system_alerts ORDER BY id'), await q('SELECT * FROM alert_state ORDER BY group_key'), await q('SELECT * FROM app_settings ORDER BY `key`')]);
    await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mail_provider_watch', '0')");
    let was = await snap();
    expect(await at(1)).toMatchObject({ ran: false, reason: 'switched_off' });
    expect(await snap()).toBe(was);
    await q("DELETE FROM app_settings WHERE `key` IN ('mail_provider_watch', 'mail_provider_credential_id')");
    was = await snap();
    expect(await at(1)).toMatchObject({ ran: false, reason: 'no_credential' });
    expect(await snap()).toBe(was);
    expect(reads()).toBe(asked);
  });

  test('once in 6 hours, however often it is run, two at once included; the sweep\'s own row is not touched', async () => {
    const both = await Promise.all([run(one, { now: T0 }), run(one, { now: T0 })]);
    expect(both.map((r) => r.reason || 'ran').sort()).toEqual(['not_due', 'ran']);
    const asked = reads();
    expect(await run(one, { now: T0 + 6 * HOUR - 1 })).toMatchObject({ ran: false, reason: 'not_due' });
    expect(reads()).toBe(asked);
    expect(await run(one, { now: T0 + 6 * HOUR })).toMatchObject({ ran: true });
    expect(await kept()).toEqual({ at: iso(T0 + 6 * HOUR), waiting: {}, unread: {} });
    expect(JSON.parse(await setting('error_sweep_state'))).toEqual({ wf_step_id: 5 });
    // A check that failed waits its turn too.
    there.set(one, { fails: DOWN });
    expect(await run(one, { now: T0 + 12 * HOUR })).toMatchObject({ ran: true, reason: 'unreadable' });
    expect(await run(one, { now: T0 + 13 * HOUR })).toMatchObject({ ran: false, reason: 'not_due' });
  });

  test('a mailbox not active, not read, a send-as address or at another host never opens one', async () => {
    await addBox(1, 'a@firm1.test', { active: 0 });
    await addBox(2, 'b@firm1.test', { ingest_enabled: 0 });
    await addBox(3, 'c@firm1.test', { alias_of: 1 });
    await addBox(4, 'd@firm1.test', { imap_host: 'imap.gmail.com' });
    await addBox(5, 'e@notlisted.test');
    expect(await at(0)).toMatchObject({ found: 0, opened: 0 });
    // Listed there, and useless there.
    there.get(one)['firm1.test'].mailboxes = ['a', 'b', 'c', 'd'].map((n) => boxThere(`${n}@firm1.test`, { active: false, mayReadImap: false }));
    expect(await at(1)).toMatchObject({ found: 0, opened: 0 });
    await addBox(6, 'f@firm1.test');
    expect(await at(2)).toMatchObject({ found: 1, opened: 1 });
  });

  test('overlapping sweeps: one look, and a sweep writing its own row back leaves the turn and the dates alone', async () => {
    there.get(one)['firm1.test'].mailboxes = [boxThere('box1@firm1.test', { forwards: [waiting(null)] })];
    await Promise.all([alerting.runErrorSweep(one), alerting.runErrorSweep(one)]);
    expect(driver.listDomains).toHaveBeenCalledTimes(1);
    const was = await kept();
    expect(was).toEqual({ at: expect.any(String), waiting: { [FWD]: { since: was.at, domain: 'firm1.test' } }, unread: {} });
    // The sweep that read its row before the look and writes it back whole after it.
    await q("UPDATE app_settings SET `value` = '{\"wf_step_id\": 5}' WHERE `key` = 'error_sweep_state'");
    await alerting.runErrorSweep(one);
    expect(JSON.parse(await setting('error_sweep_state'))).toEqual({ wf_step_id: 5, campaign_sent_at: expect.any(String) });
    expect(await kept()).toEqual(was);
    expect(driver.listDomains).toHaveBeenCalledTimes(1);
  });

  test('a look overtaken by a later turn does not write its dates; a row that is no JSON object counts as empty', async () => {
    there.get(one)['firm1.test'].mailboxes = [boxThere('box1@firm1.test', { forwards: [waiting(null)] })];
    const list = driver.listDomains.getMockImplementation();
    const later = { at: iso(T0 + DAY), waiting: { other: { since: iso(T0), domain: 'firm2.test' } } };
    driver.listDomains.mockImplementationOnce(async (db) => { await q('UPDATE app_settings SET `value` = ? WHERE `key` = ?', [JSON.stringify(later), STATE]); return list(db); });
    expect(await at(0)).toMatchObject({ ran: true });
    expect(await kept()).toEqual(later);
    for (const bad of ['', 'not json', '[]', '7', 'null']) {
      await q('UPDATE app_settings SET `value` = ? WHERE `key` = ?', [bad, STATE]);
      expect([bad, await at(2)]).toEqual([bad, expect.objectContaining({ ran: true, unread: [] })]);
      expect((await kept()).at).toBe(iso(T0 + 2 * DAY));
    }
  });

  test('a stamp that is no time in the last 6 hours never stops the watch; one just taken by a clock a little ahead does', async () => {
    const put = (state) => q('UPDATE app_settings SET `value` = ? WHERE `key` = ?', [JSON.stringify(state), STATE]);
    await at(0);
    for (const bad of [null, 5, 'soon', {}, [], true, '', iso(T0 + 30 * DAY), iso(T0 + HOUR), '9999']) {
      await put({ at: bad, waiting: { k: null }, unread: { x: null } });
      expect([bad, await at(0)]).toEqual([bad, { ran: true, found: 0, opened: 0, closed: 0, raised: 0, unread: [] }]);
      expect(await kept()).toEqual({ at: iso(T0), waiting: {}, unread: {} });
    }
    expect(await run(one, { now: T0 - 60 * 1000 })).toMatchObject({ ran: false, reason: 'not_due' });
  });

  test('a forward that still waits keeps its alert when its date goes, or the memory of it; confirmed or removed, it closes', async () => {
    const d = there.get(one)['firm1.test'];
    const say = (over) => { d.mailboxes = [boxThere('box1@firm1.test', { forwards: over ? [{ ...waiting(null), ...over }] : [] })]; };
    say({ askedAt: iso(T0 - 4 * DAY) });
    await at(0);
    say({});
    expect(await at(1)).toMatchObject({ closed: 0 });
    await q("UPDATE app_settings SET `value` = '{}' WHERE `key` = ?", [STATE]);
    expect(await at(2)).toMatchObject({ closed: 0 });
    expect(await openRows()).toEqual([[FWD, 'forward_waiting', 'warning']]);
    expect(await at(6)).toMatchObject({ closed: 0, raised: 1 });   // more than 3 days after it was seen again
    say({ state: 'confirmed' });
    expect(await at(7)).toMatchObject({ closed: 1 });
    say({ askedAt: iso(T0) });
    expect(await at(8)).toMatchObject({ opened: 1 });
    say(null);
    expect(await at(9)).toMatchObject({ closed: 1 });
  });

  test('a domain not read on 4 looks in a row: a warning that stays one, and closes when it is read', async () => {
    const d = there.get(one)['firm1.test'];
    d.fails = DOWN;
    for (const n of [0, 1, 2]) expect(await at(n)).toMatchObject({ opened: 0 });
    expect(await at(3)).toMatchObject({ found: 1, opened: 1, unread: ['firm1.test'] });
    await q('UPDATE system_alerts SET digested_at = NOW()');
    expect(await at(4)).toMatchObject({ found: 1, opened: 0, raised: 0, closed: 0 });
    const [row] = await q('SELECT group_key, kind, severity, digested_at, context FROM system_alerts');
    expect(row).toEqual({ group_key: 'mailprov:unread:firm1.test', kind: 'domain_unread', severity: 'warning', digested_at: expect.any(Date), context: { domain: 'firm1.test', since: iso(T0), looks: 5 } });
    expect((await kept()).unread).toEqual({ 'firm1.test': { looks: 5, since: iso(T0) } });
    delete d.fails;
    expect(await at(5)).toMatchObject({ found: 0, closed: 1 });
    expect((await kept()).unread).toEqual({});
  });

  test('a mailbox name the provider cannot be asked for is skipped alone', async () => {
    await addBox(1, '50%off@firm1.test'); await addBox(2, 'Gone@firm1.test');
    const real = driver.getMailbox.getMockImplementation();
    driver.getMailbox.mockImplementation(async (db, a) => { if (/%/.test(a.local)) throw providerError('PROVIDER_BAD_ADDRESS', 'not a mailbox name'); return real(db, a); });
    expect(await at(0)).toMatchObject({ opened: 1, unread: [] });
    expect(await openRows()).toEqual([['mailprov:read:2', 'cannot_read', 'error']]);
    expect(driver.getMailbox).toHaveBeenLastCalledWith(one, { domain: 'firm1.test', local: 'gone' });
  });

  test('a mailbox entry with something left out, or DNS checks that could not be read: that domain stays as it is', async () => {
    await allWrong();
    await at(0);
    const mended = { ...emptyDomain(), mailboxes: ['gone', 'off', 'noimap'].map((n) => boxThere(`${n}@firm1.test`)) };
    there.get(one)['firm1.test'] = { ...mended, mailboxes: [...mended.mailboxes, boxThere('x@firm1.test', { whole: false })] };
    expect(await at(1)).toMatchObject({ found: 0, closed: 0, unread: ['firm1.test'] });
    there.get(one)['firm1.test'] = mended;
    driver.domainChecks.mockImplementationOnce(async () => { throw providerError('PROVIDER_FAILED', 'Migadu sent no checks'); });
    expect(await at(2)).toMatchObject({ found: 0, closed: 0, unread: ['firm1.test'] });
    expect(await openRows()).toEqual(ALL('warning'));
    expect(await at(3)).toMatchObject({ closed: 6, unread: [] });
  });

  test('a domain that left the list closes nothing, and an empty list nothing at all; a mailbox no longer read here closes its row', async () => {
    await allWrong();
    await at(0);
    there.set(one, {});
    expect(await at(1)).toMatchObject({ reason: 'unreadable', closed: 0 });
    there.set(one, { 'firm2.test': emptyDomain() });
    expect(await at(2)).toMatchObject({ closed: 0, unread: [] });
    expect(await openRows()).toEqual(ALL('warning'));
    // Reading off, not active; then moved to another host.
    await q('UPDATE mailboxes SET ingest_enabled = 0 WHERE id = 1');
    await q('UPDATE mailboxes SET active = 0 WHERE id = 2');
    expect(await at(3)).toMatchObject({ closed: 2 });
    await q("UPDATE mailboxes SET imap_host = 'imap.gmail.com' WHERE id = 3");
    expect(await at(4)).toMatchObject({ closed: 1 });
    // Removed, and one that became a send-as address.
    await addBox(4, 'd@firm2.test'); await addBox(5, 'e@firm2.test');
    expect(await at(5)).toMatchObject({ opened: 2 });
    await q('DELETE FROM mailboxes WHERE id = 4'); await q('UPDATE mailboxes SET alias_of = 3 WHERE id = 5');
    expect(await at(6)).toMatchObject({ closed: 2 });
    expect(await openRows()).toEqual(ALL('warning').slice(0, 3));
  });

  test('not in the list of mailboxes: only what the provider confirms opens; a cut-off list judges nothing of that domain', async () => {
    const d = there.get(one)['firm1.test'];
    d.checks = FAILING;
    await addBox(1, 'gone@firm1.test');
    d.hidden = ['gone'];
    expect(await at(0)).toMatchObject({ opened: 0, unread: ['firm1.test'] });
    delete d.hidden; d.ask = DOWN;
    expect(await at(1)).toMatchObject({ opened: 0, unread: ['firm1.test'] });
    delete d.ask;
    expect(await at(2)).toMatchObject({ opened: 2, unread: [] });
    expect(driver.getMailbox).toHaveBeenLastCalledWith(one, { domain: 'firm1.test', local: 'gone' });
    // Open, and now the list is cut off: neither closed nor raised.
    d.hidden = ['gone']; d.checks = emptyDomain().checks;
    expect(await at(3)).toMatchObject({ closed: 0, raised: 0, unread: ['firm1.test'] });
    expect(await openRows()).toEqual([['mailprov:dns:firm1.test', 'dns_failing', 'warning'], ['mailprov:read:1', 'cannot_read', 'error']]);
  });

  test('there only as an alias: not a mailbox, so it cannot be read', async () => {
    there.get(one)['firm1.test'].aliases = ['info', 'off', 'sendas', 'away', 'none'].map((n) => ({ address: `${n}@firm1.test`, local: n, to: [] }));
    await addBox(1, 'info@firm1.test');
    await addBox(2, 'off@firm1.test', { ingest_enabled: 0 });
    await addBox(3, 'sendas@firm1.test', { alias_of: 1 });
    await addBox(4, 'away@firm1.test', { imap_host: 'imap.gmail.com' });
    expect(await at(0)).toMatchObject({ opened: 1, unread: [] });
    expect(await openRows()).toEqual([['mailprov:read:1', 'cannot_read', 'error']]);
    expect(driver.getMailbox).toHaveBeenCalledTimes(1);
    there.get(one)['firm1.test'].mailboxes = [boxThere('info@firm1.test')];
    expect(await at(1)).toMatchObject({ closed: 1 });
  });

  test('one domain refused with a 403: that domain is unread and the rest is judged; the list refused with a 403: the credential', async () => {
    await allWrong();
    await at(0);
    there.set(one, { 'firm1.test': { ...emptyDomain(), fails: FORBIDDEN }, 'firm2.test': { ...emptyDomain(), checks: FAILING } });
    expect(await at(1)).toMatchObject({ opened: 1, closed: 0, unread: ['firm1.test'] });
    expect((await openRows()).map((r) => r[0])).not.toContain('mailprov:auth');
    there.get(one).fails = FORBIDDEN;
    expect(await at(2)).toMatchObject({ reason: 'not_authorized', opened: 1, closed: 0 });
  });

  test('mailed again only when it got worse: a check that did not fail before, or a waiting forward now blocked', async () => {
    const d = there.get(one)['firm1.test'];
    const mailed = async (n) => { await q('UPDATE system_alerts SET digested_at = NOW()'); await at(n); return (await q('SELECT digested_at FROM system_alerts ORDER BY id')).map((r) => r.digested_at === null); };
    d.checks = failing('spf', 'dkim');
    await at(0);
    expect(await mailed(1)).toEqual([true]);    // raised
    d.checks = failing('dkim', 'spf');
    expect(await mailed(2)).toEqual([false]);   // reordered
    d.checks = failing('dkim');
    expect(await mailed(3)).toEqual([false]);   // shrank, and says so
    expect((await q('SELECT title FROM system_alerts'))[0].title).toContain('(dkim)');
    d.checks = failing('dkim', 'mx');
    expect(await mailed(4)).toEqual([true]);
    // An error row that is a waiting forward, then blocked, then still blocked.
    d.checks = emptyDomain().checks;
    d.mailboxes = [boxThere('box1@firm1.test', { forwards: [waiting(iso(T0 - 4 * DAY))] })];
    await at(5); await at(6);
    expect((await mailed(7))[1]).toBe(false);
    d.mailboxes[0].forwards[0].state = 'blocked';
    expect((await mailed(8))[1]).toBe(true);
    expect((await mailed(9))[1]).toBe(false);
  });

  test('gone and back: a new row, and the second time it was seen', async () => {
    const d = there.get(one)['firm1.test'];
    for (const [n, checks] of [FAILING, emptyDomain().checks, FAILING].entries()) { d.checks = checks; await at(n); }
    expect(await count()).toBe(2);
    expect(await q('SELECT group_key, occurrence_count FROM alert_state')).toEqual([{ group_key: 'mailprov:dns:firm1.test', occurrence_count: 2 }]);
  });

  test('two tenants: each reads its own setting, provider and mailboxes, and touches its own alerts', async () => {
    await allWrong();
    await at(0);
    const asked = reads();
    await addBox(1, 'gone@firm9.test', {}, two);
    await q('DELETE FROM app_settings WHERE `key` = ?', ['mail_provider_credential_id'], two);
    expect(await at(0, two)).toMatchObject({ reason: 'no_credential' });
    expect(reads()).toBe(asked);
    await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mail_provider_credential_id', '7')", [], two);
    expect(await at(0, two)).toMatchObject({ ran: true, opened: 1, closed: 0 });   // the first tenant's turn is not this one's
    expect(await openRows(two)).toEqual([['mailprov:read:1', 'cannot_read', 'error']]);
    expect(await openRows()).toEqual(ALL('warning'));
    there.set(two, { 'firm9.test': emptyDomain() });
    await q('UPDATE mailboxes SET active = 0', [], two);
    expect(await at(1, two)).toMatchObject({ closed: 1 });
    expect(await openRows()).toEqual(ALL('warning'));
  });
});
