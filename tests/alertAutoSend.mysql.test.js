// tests/alertAutoSend.mysql.test.js
//
// Tenancy E2 on a REAL MySQL 8.4: the SQL of the automatic alert report
// (lib/alerting.js _autoSendToOperator). A mocked database cannot show any of:
//   - what the SELECT really picks: error and critical only (never warning
//     or info), only rows whose sent_to_operator_at IS NULL, only rows
//     created inside the last 24 hours ON THE SERVER'S CLOCK, oldest first by
//     created_at then id, 20 at most — and that its count counts the same rows;
//   - that the JSON context, the DATETIMEs and the group's alert_state columns
//     (a LEFT JOIN: a group without a state row) come back in the types the
//     mail is built from;
//   - that `id IN (?)` with a list of bigint ids stamps exactly those rows,
//     with UTC now and a NULL person, and leaves a row a person stamped
//     meanwhile as it is;
//   - that the named lock is this database's (lib/dbLock.js), is refused to a
//     second session while the first holds it, and is given back: two steps
//     at the same moment send ONE notice;
//   - that a schema without the two columns answers the SELECT with the
//     error the step reads as no_columns.
//
// THE WORLD is tests/alertAutoSend.test.js's with ONE difference: tenant 2's
// database is the real one. The platform tenant's is a stand-in holding its
// settings; emailService is a stand-in (nothing leaves the process).
//
// ITS OWN DATABASE: it drops and builds system_alerts, alert_state and
// app_settings (from ref/database.sql), so it must not share a database with
// a twin that keeps rows in them. Changes no server global.
//
//   YC_TEN_E2_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_ten_e2_test \
//     npx jest --runTestsByPath tests/alertAutoSend.mysql.test.js
//
// Unset, or refused by tests/helpers/twinUrl.js (port 3306, no port, a
// database not named *_test), the suite is skipped and nothing connects.
// Every wait is bounded. Only `//` comments in this file.
'use strict';

process.env.IMPLICIT_TENANT_ID = '3';   // read once, when lib/tenant.js loads below; this file's own process.env
for (const k of ['APP_URL', 'AUTO_EMAIL', 'IT_EMAIL', 'FIRM_EMAIL', 'MASTER_DATABASE', 'OPERATOR_NOTICES', 'ALERT_SINK', 'ALERT_LAST_RESORT_URL']) delete process.env[k];
process.env.ENVIRONMENT = 'test';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { checkTwinUrl } = require('./helpers/twinUrl');

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_TEN_E2_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEN_E2_MYSQL_URL) {
  console.warn(`[alertAutoSend.mysql] YC_TEN_E2_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;

const mockFlat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
// The platform tenant's and the wired tenant's databases: settings only. Tenant 2's is the real pool, set in beforeAll.
function mockSettingsDb(name) {
  const db = { name, settings: {}, sql: [] };
  db.query = async (sql, params = []) => {
    const f = mockFlat(sql);
    db.sql.push(f);
    if (f.startsWith('SELECT `value` FROM app_settings WHERE `key` = ?')) return [db.settings[params[0]] != null ? [{ value: db.settings[params[0]] }] : [], []];
    if (f.startsWith('SELECT `key`, `value` FROM app_settings')) return [Object.entries(db.settings).filter(([k, v]) => v != null && params[0].includes(k)).map(([key, value]) => ({ key, value })), []];
    throw new Error(`${name}: unscripted statement: ${f.slice(0, 160)}`);
  };
  return db;
}
const mockDbs = { 1: mockSettingsDb('platform (1)'), 2: null, 3: mockSettingsDb('the firm (3)') };

jest.mock('../startup/db', () => mockDbs[3]);
jest.mock('../startup/dbReadonly', () => ({ __pool: 'never used' }));
jest.mock('../startup/dbReport', () => ({ __pool: 'never used' }));
jest.mock('../lib/tenantDb', () => {
  const real = jest.requireActual('../lib/tenantDb');
  const idOf = (t) => (t && require('../lib/tenant').isTenant(t) ? t.id : null);
  return Object.freeze({
    ...real,
    getDb: (t) => (idOf(t) === 1 ? mockDbs[1] : idOf(t) === 2 ? mockDbs[2] : real.getDb(t)),
    tenantOf: (h) => (h === mockDbs[1] ? require('../lib/tenant').byId(1) : h === mockDbs[2] ? require('../lib/tenant').byId(2) : real.tenantOf(h)),
  });
});
const mockSent = [];
const mockMail = { gate: null, atSend: null };
jest.mock('../services/emailService', () => ({
  sendEmail: jest.fn(async (db, m) => {
    if (mockMail.atSend) await mockMail.atSend();
    if (mockMail.gate) await mockMail.gate;
    mockSent.push({ m, db });
    return {};
  }),
}));

const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const platformDb = require('../lib/platformDb');
const notice = require('../lib/operatorNotice');
const dbLock = require('../lib/dbLock');
const alerting = require('../lib/alerting');

const P = tenant._test({ add: { id: 1, slug: 'platform' } });
const D = tenant._test({ add: { id: 2, slug: 'birch-firm' } });
const PLAT = { email_it: 'ops@platform.example.test', email_automations: 'robot@platform.example.test' };
const KEY = 'alert_auto_send_to_operator';
const [AT, BY] = ['sent_to_operator_at', 'sent_to_operator_by'];
const TABLES = ['system_alerts', 'alert_state', 'app_settings'];
const settle = () => new Promise((r) => setImmediate(r));

// Every gate a test closes is opened again when the test ends, passed or failed: a request or a step left waiting
// on one would keep the server (and the lock's connection) busy and the jest process from exiting.
const gatesToOpen = [];

// One table of ref/database.sql: its CREATE (to the end of its last line: a table COMMENT may hold a semicolon), its
// keys and its AUTO_INCREMENT — the three places the dump keeps them.
function ddlFor(table) {
  const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
  const create = new RegExp('^CREATE TABLE `' + table + '` \\([\\s\\S]*?^\\) ENGINE=.*;$', 'm').exec(dump);
  if (!create) throw new Error(`ref/database.sql has no table ${table}`);
  const after = (title) => {
    const at = dump.indexOf(`-- ${title} for table \`${table}\`\n`);
    if (at < 0) return null;
    const m = /^ALTER TABLE [\s\S]*?;$/m.exec(dump.slice(at));
    return m ? m[0] : null;
  };
  return [create[0], after('Indexes'), after('AUTO_INCREMENT')].filter(Boolean);
}

d('tenancy E2 on a real MySQL — the automatic alert report\'s SQL', () => {
  let pool; let logged;
  const q = async (sql, params) => (await pool.query(sql, params))[0];
  async function freshTables() {
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    for (const t of TABLES) for (const sql of ddlFor(t)) await q(sql);
  }
  const setSwitch = async (v) => {
    await q('DELETE FROM app_settings WHERE `key` = ?', [KEY]);
    if (v != null) await q('INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) VALUES (?, ?, 0, 1)', [KEY, v]);
  };
  let seq = 0;
  // minsAgo: the row's age on the SERVER's clock, written as the server writes created_at.
  async function alertRow(over = {}, minsAgo = 5) {
    seq += 1;
    const r = { source: 'app', kind: 'route_500', group_key: `route_500:GET /api/x/${seq}`, severity: 'error', title: `A request failed (${seq})`, message: `TypeError: x is not a function (${seq})`, context: JSON.stringify({ route: 'GET /api/x', n: seq, nested: { a: [1, 2] } }), ...over };
    const res = await q('INSERT INTO system_alerts (source, kind, group_key, severity, title, message, context, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NOW() - INTERVAL ? MINUTE)',
      [r.source, r.kind, r.group_key, r.severity, r.title, r.message, r.context, minsAgo]);
    return { id: res.insertId, ...r };
  }
  const stampsOf = async () => (await q(`SELECT id, ${AT} IS NOT NULL AS sent, ${BY} AS \`by\`, TIMESTAMPDIFF(SECOND, ${AT}, UTC_TIMESTAMP()) AS age FROM system_alerts ORDER BY id`))
    .map((r) => [r.id, !!r.sent, r.by, r.age]);
  const sentIds = async () => (await stampsOf()).filter(([, sent]) => sent).map(([id]) => id);
  async function step() {
    const out = {};
    const thrown = await tenant.run(D, () => alerting._autoSendToOperator(pool, D, out)).then(() => null, (e) => e);
    await settle();
    return { out, thrown };
  }
  const lockFree = async () => {
    const [[r]] = await pool.query(`SELECT IS_FREE_LOCK(${dbLock.literalExpr('alert_auto_send')}) AS free`);
    return Number(r.free);
  };
  const blocksOf = (text) => text.match(/^=== .*$/gm) || [];

  beforeAll(async () => {
    const admin = await mysql.createConnection({ ...TWIN.config, database: undefined });
    try { await admin.query(`CREATE DATABASE IF NOT EXISTS \`${TWIN.config.database}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`); } finally { await admin.end(); }
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 8, timezone: 'Z' });
    // A short row-lock wait on THIS pool's own sessions (never a server global), set as each connection is made and
    // before its first statement: the locked-row test below must fail in a second, not in the server's 50.
    pool.pool.on('connection', (c) => { c.query('SET SESSION innodb_lock_wait_timeout = 1'); });
    mockDbs[2] = pool;
    await freshTables();
    mockDbs[1].settings = { ...PLAT };
    firmConfig._test({ tenant: P, resetCache: true, db: mockDbs[1] });
    await firmConfig.prime(P);
    process.env.OPERATOR_NOTICES = 'platform';
    platformDb._test({ sinkOwner: null, reset: true });
  }, 60000);

  afterAll(async () => {
    delete process.env.OPERATOR_NOTICES;
    if (pool) {
      for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
      await pool.end();
    }
  }, 60000);

  beforeEach(async () => {
    mockSent.length = 0; mockMail.gate = null; mockMail.atSend = null;
    require('../services/emailService').sendEmail.mockClear();
    notice._test({ reset: true });
    await freshTables();
    logged = [];
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation((...a) => { logged.push(a.map(String).join(' ')); });
  }, 60000);
  afterEach(() => { jest.restoreAllMocks(); });
  afterEach(() => { for (const open of gatesToOpen.splice(0)) open(); });   // the header of gatesToOpen

  test('the world: the two columns are in the schema as ref/database.sql has it, and the platform tenant is the operator', async () => {
    const cols = (await q("SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'system_alerts'")).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining([AT, BY]));
    expect(notice.noticeOwner()).toBe(P);
  });

  test.each([['no row', null], ['0', '0'], ['true', 'true'], ['blank', '']])('the switch %s: MySQL is asked for the setting and nothing else; no mail, no stamp', async (_n, v) => {
    await setSwitch(v);
    await alertRow();
    const got = await step();
    expect([got.thrown, got.out]).toEqual([null, {}]);
    expect(mockSent).toEqual([]);
    expect(await sentIds()).toEqual([]);
    expect(logged).toEqual([]);
  });

  test('what the SELECT picks: error and critical, never sent, created in the last 24 hours — and the count counts the same rows', async () => {
    await setSwitch('1');
    const err = await alertRow({ severity: 'error' });
    const crit = await alertRow({ severity: 'critical' });
    await alertRow({ severity: 'warning' });
    await alertRow({ severity: 'info' });
    const inside = await alertRow({}, 24 * 60 - 2);           // two minutes inside the window
    await alertRow({}, 24 * 60 + 2);                          // two minutes outside
    await alertRow({ severity: 'critical' }, 3 * 24 * 60);    // days old: switching it on does not send the history
    const byHand = await alertRow();
    await q(`UPDATE system_alerts SET ${AT} = UTC_TIMESTAMP() - INTERVAL 1 HOUR, ${BY} = 41 WHERE id = ?`, [byHand.id]);
    const before = await stampsOf();

    const got = await step();
    expect(got.thrown).toBeNull();
    expect(got.out).toEqual({ operator_auto: { code: 'sent', sent: 3, recorded: 3, waiting: 0 } });
    expect(mockSent).toHaveLength(1);
    expect(mockSent[0].db).toBe(mockDbs[1]);
    expect(mockSent[0].m.subject).toBe('[tenant 2 birch-firm] [YisraCase] Alert report (automatic): 3 alert(s)');
    // oldest first: the one a day old, then the two of five minutes ago in id order
    expect(blocksOf(mockSent[0].m.text)).toEqual([`=== 1 of 3: alert #${inside.id} ===`, `=== 2 of 3: alert #${err.id} ===`, `=== 3 of 3: alert #${crit.id} ===`]);
    expect(mockSent[0].m.text).not.toContain('More waiting');
    const after = await stampsOf();
    expect(after.filter(([, sent]) => sent).map(([id]) => id)).toEqual([err.id, crit.id, inside.id, byHand.id].sort((a, b) => a - b));
    // the three it sent: UTC now, no person; the hand-sent one as it was; every other row untouched
    for (const [id, , by, age] of after.filter(([id]) => [err.id, crit.id, inside.id].includes(id))) {
      expect([id, by]).toEqual([id, null]);
      expect(age).toBeGreaterThanOrEqual(0);
      expect(age).toBeLessThan(30);
    }
    const hand = after.find(([id]) => id === byHand.id);
    expect([hand[2], hand[3] >= 3600, hand[3] < 3700]).toEqual([41, true, true]);
    expect(after.filter(([id]) => ![err.id, crit.id, inside.id].includes(id))).toEqual(before.filter(([id]) => ![err.id, crit.id, inside.id].includes(id)).map(([id, sent, by, age]) => [id, sent, by, age == null ? null : expect.any(Number)]));
    // and nothing is left for the next sweep
    expect((await step()).out).toEqual({ operator_auto: { code: 'none', sent: 0 } });
    expect(mockSent).toHaveLength(1);
    expect(await lockFree()).toBe(1);
  });

  test('the types the mail is built from: the JSON context as an object, DATETIMEs as dates, the group\'s state beside the row — and a group with no state row', async () => {
    await setSwitch('1');
    const a = await alertRow({ message: 'line one\nline two — “quoted” <b>' });
    const b = await alertRow({ context: null, message: null });
    await q("INSERT INTO alert_state (group_key, first_seen, last_seen, occurrence_count) VALUES (?, '2026-12-29 08:00:00', '2026-12-30 14:05:06', 12)", [a.group_key]);
    const [[made]] = await pool.query("SELECT DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS s FROM system_alerts WHERE id = ?", [a.id]);
    await step();
    const text = mockSent[0].m.text;
    const first = text.slice(text.indexOf(`=== 1 of 2: alert #${a.id} ===`), text.indexOf(`=== 2 of 2: alert #${b.id} ===`));
    expect(first.split('\n')).toEqual([
      `=== 1 of 2: alert #${a.id} ===`,
      `Alert: #${a.id}`, 'Severity: error', 'Source: app', 'Kind: route_500', `Group: ${a.group_key}`,
      `Created: ${made.s} UTC`,
      'First seen: 2026-12-29 08:00:00 UTC', 'Last seen: 2026-12-30 14:05:06 UTC', 'Occurrences: 12',
      '', '--- title ---', a.title, '', '--- message ---', 'line one', 'line two — “quoted” <b>', '',
      // MySQL keeps a JSON object's keys in its own order (n before route): the mail shows the column as MySQL returns it
      '--- context ---', '{', '  "n": ' + JSON.parse(a.context).n + ',', '  "route": "GET /api/x",', '  "nested": {', '    "a": [', '      1,', '      2', '    ]', '  }', '}', '', '',
    ]);
    const second = text.slice(text.indexOf(`=== 2 of 2: alert #${b.id} ===`));
    expect(second).not.toMatch(/First seen|Last seen|Occurrences/);
    expect(second.endsWith('--- message ---\n(none)\n\n--- context ---\n(none)')).toBe(true);
  });

  test('more than 20 waiting: LIMIT takes the 20 oldest, the count says how many more, `id IN (?)` stamps exactly those 20; the next step sends the rest', async () => {
    await setSwitch('1');
    const rows = [];
    for (let i = 0; i < 23; i += 1) rows.push(await alertRow({}, 600 - i));     // made oldest first
    const got = await step();
    expect(got.out).toEqual({ operator_auto: { code: 'sent', sent: 20, recorded: 20, waiting: 3 } });
    expect(blocksOf(mockSent[0].m.text)).toEqual(rows.slice(0, 20).map((r, i) => `=== ${i + 1} of 20: alert #${r.id} ===`));
    expect(mockSent[0].m.text).toContain('\nMore waiting: 3 (not in this notice and not marked as sent; they follow in later notices, at most 20 in each)\n');
    expect(await sentIds()).toEqual(rows.slice(0, 20).map((r) => r.id));
    const again = await step();
    expect(again.out).toEqual({ operator_auto: { code: 'sent', sent: 3, recorded: 3, waiting: 0 } });
    expect(blocksOf(mockSent[1].m.text)).toEqual(rows.slice(20).map((r, i) => `=== ${i + 1} of 3: alert #${r.id} ===`));
    expect(await sentIds()).toEqual(rows.map((r) => r.id));
  });

  test('the order is created_at first, id second: a row with a higher id and an older time goes before', async () => {
    await setSwitch('1');
    const young = await alertRow({}, 10);
    const old = await alertRow({}, 500);
    const mid = await alertRow({}, 100);
    await step();
    expect(blocksOf(mockSent[0].m.text)).toEqual([`=== 1 of 3: alert #${old.id} ===`, `=== 2 of 3: alert #${mid.id} ===`, `=== 3 of 3: alert #${young.id} ===`]);
  });

  test('a row a person stamps between the read and the stamp keeps the person\'s stamp: the UPDATE is conditional, on the engine', async () => {
    await setSwitch('1');
    const a = await alertRow();
    const b = await alertRow();
    mockMail.atSend = async () => { await q(`UPDATE system_alerts SET ${AT} = UTC_TIMESTAMP() - INTERVAL 1 HOUR, ${BY} = 41 WHERE id = ?`, [a.id]); };
    const got = await step();
    expect(got.out).toEqual({ operator_auto: { code: 'sent', sent: 2, recorded: 1, waiting: 0 } });
    const after = await stampsOf();
    expect(after.map(([id, sent, by]) => [id, sent, by])).toEqual([[a.id, true, 41], [b.id, true, null]]);
    expect(after[0][3]).toBeGreaterThanOrEqual(3600);
  });

  test('a row locked by another connection\'s open transaction: the write probe fails BEFORE the mail — nothing is sent, nothing stamped; sent once the lock is gone', async () => {
    await setSwitch('1');
    const a = await alertRow();
    const b = await alertRow();
    const globalBefore = (await q('SELECT @@GLOBAL.innodb_lock_wait_timeout AS g, @@SESSION.innodb_lock_wait_timeout AS s'))[0];
    expect(globalBefore.s).toBe(1);
    const blocker = await mysql.createConnection({ ...TWIN.config });
    try {
      await blocker.query('START TRANSACTION');
      await blocker.query('SELECT id FROM system_alerts WHERE id = ? FOR UPDATE', [b.id]);
      const t0 = Date.now();
      const got = await step();
      const took = Date.now() - t0;
      expect([got.thrown, got.out]).toEqual([null, { operator_auto: { code: 'failed', sent: 0 } }]);
      expect(took).toBeGreaterThanOrEqual(900);          // it waited for the row, on the engine
      expect(took).toBeLessThan(10000);                  // and no longer than this session's own lock wait
      expect(require('../services/emailService').sendEmail).not.toHaveBeenCalled();
      expect(mockSent).toEqual([]);
      expect(logged).toEqual(['[alerting] tenant 2: the automatic alert report to the platform operator was not sent (failed: ER_LOCK_WAIT_TIMEOUT) — nothing sent, nothing recorded']);
      await blocker.query('ROLLBACK');
      expect(await sentIds()).toEqual([]);
      expect(await lockFree()).toBe(1);
    } finally {
      await blocker.query('ROLLBACK').catch(() => {});
      await blocker.end();
    }
    expect((await step()).out.operator_auto).toEqual({ code: 'sent', sent: 2, recorded: 2, waiting: 0 });
    expect(await sentIds()).toEqual([a.id, b.id]);
    expect(mockSent).toHaveLength(1);
    // the server's own value was never touched
    expect((await q('SELECT @@GLOBAL.innodb_lock_wait_timeout AS g'))[0].g).toBe(globalBefore.g);
  }, 30000);

  test('the probe asks only for the rows IN the notice: an alert the 120 KB cut left out, locked by another connection, does not stop the send of the ones in it', async () => {
    await setSwitch('1');
    // 20 alerts of about 7 KB each (message 4,000, context 2,000, title 1,000 after the bounds): more than 120 KB, so the last are cut
    const rows = [];
    for (let i = 0; i < 20; i += 1) rows.push(await alertRow({ title: `T${i} ${'t'.repeat(1200)}`, message: 'm'.repeat(5000), context: JSON.stringify({ c: 'c'.repeat(3000) }) }));
    const last = rows[rows.length - 1];
    // A table of a real size. On a table of 20 rows the optimizer reads the WHOLE primary key for `id IN (16 of 20)`
    // (EXPLAIN type `index`), and an UPDATE locks every row it reads — so there the probe waits on a locked row it
    // never asked for. With rows around them it looks the ids up (`range`) and locks those only; the premise is asserted.
    const filler = Array.from({ length: 600 }, (_, i) => ['app', 'filler', `filler:${i}`, 'warning', `filler ${i}`, 'x']);
    await q('INSERT INTO system_alerts (source, kind, group_key, severity, title, message) VALUES ?', [filler]);
    await q('ANALYZE TABLE system_alerts');
    const plan = await q('EXPLAIN UPDATE system_alerts SET sent_to_operator_by = NULL WHERE id IN (?) AND sent_to_operator_at IS NULL', [rows.slice(0, 16).map((r) => r.id)]);
    expect(plan[0].type).toBe('range');
    const blocker = await mysql.createConnection({ ...TWIN.config });
    let got;
    try {
      await blocker.query('START TRANSACTION');
      await blocker.query('SELECT id FROM system_alerts WHERE id = ? FOR UPDATE', [last.id]);
      got = await step();
    } finally {
      await blocker.query('ROLLBACK').catch(() => {});
      await blocker.end();
    }
    expect(logged).toEqual([expect.stringContaining('alert(s) sent to the platform operator automatically')]);
    expect(got.thrown).toBeNull();
    expect(got.out.operator_auto.code).toBe('sent');
    const sent = await sentIds();
    expect(sent.length).toBeGreaterThanOrEqual(10);
    expect(sent.length).toBeLessThan(20);                    // the cut did leave some out
    expect(sent).toEqual(rows.slice(0, sent.length).map((r) => r.id));
    expect(sent).not.toContain(last.id);
    expect(got.out.operator_auto).toEqual({ code: 'sent', sent: sent.length, recorded: sent.length, waiting: 20 - sent.length });
    expect(mockSent).toHaveLength(1);
    expect(Buffer.byteLength(mockSent[0].m.text)).toBeLessThanOrEqual(120 * 1024);
  }, 30000);

  test('the write probe changes nothing, on the engine: a row a person stamped between the read and the probe keeps who sent it, and an unsent row reads as it did', async () => {
    await setSwitch('1');
    const a = await alertRow();
    const b = await alertRow();
    const real = pool.query.bind(pool);
    let stamped = false; let atProbe = null;
    jest.spyOn(pool, 'query').mockImplementation(async (sql, params) => {
      if (/^\s*UPDATE system_alerts SET sent_to_operator_by = NULL/.test(String(sql)) && atProbe === null) {
        const out = await real(sql, params);
        atProbe = { info: out[0], rows: (await real(`SELECT id, ${AT} IS NOT NULL AS sent, ${BY} AS \`by\` FROM system_alerts ORDER BY id`))[0].map((r) => [r.id, !!r.sent, r.by]), mails: mockSent.length };
        return out;
      }
      const out = await real(sql, params);
      if (/SELECT COUNT\(\*\) AS n\s+FROM system_alerts/.test(String(sql)) && !stamped) {
        stamped = true;
        await real(`UPDATE system_alerts SET ${AT} = UTC_TIMESTAMP() - INTERVAL 1 HOUR, ${BY} = 41 WHERE id = ?`, [a.id]);
      }
      return out;
    });
    const got = await step();
    expect(stamped).toBe(true);
    expect(atProbe).not.toBeNull();
    // the probe matched only the unsent row, changed no row, and ran before any mail
    expect([atProbe.info.affectedRows, atProbe.info.changedRows, atProbe.mails]).toEqual([1, 0, 0]);
    expect(atProbe.rows).toEqual([[a.id, true, 41], [b.id, false, null]]);
    expect(got.out).toEqual({ operator_auto: { code: 'sent', sent: 2, recorded: 1, waiting: 0 } });
    expect((await stampsOf()).map(([id, sent, by]) => [id, sent, by])).toEqual([[a.id, true, 41], [b.id, true, null]]);
  });

  test('two steps at the same moment: the named lock of THIS database lets one through — one notice, one stamp, and the lock is given back', async () => {
    await setSwitch('1');
    const a = await alertRow();
    let open;
    mockMail.gate = new Promise((r) => { open = r; gatesToOpen.push(r); });
    const first = step();
    // bounded: until the first holds the lock (it is at its mail)
    let held = false;
    for (let i = 0; i < 200 && !held; i += 1) { held = (await lockFree()) === 0; if (!held) await new Promise((r) => setTimeout(r, 10)); }
    expect(held).toBe(true);
    // the lock's name is the helper's, suffixed with this database
    const [[named]] = await pool.query('SELECT IS_USED_LOCK(?) IS NOT NULL AS used', [dbLock.lockName('alert_auto_send', TWIN.config.database)]);
    expect(Number(named.used)).toBe(1);
    const second = await step();
    expect(second.out).toEqual({ operator_auto: { code: 'busy', sent: 0 } });
    expect(mockSent).toEqual([]);
    expect(await sentIds()).toEqual([]);
    open();
    expect((await first).out).toEqual({ operator_auto: { code: 'sent', sent: 1, recorded: 1, waiting: 0 } });
    expect(mockSent).toHaveLength(1);
    expect(await sentIds()).toEqual([a.id]);
    expect(await lockFree()).toBe(1);
    // free again: the next step takes it
    await alertRow();
    expect((await step()).out.operator_auto.code).toBe('sent');
    expect(await lockFree()).toBe(1);
  });

  test('the lock is given back when the mail fails, and nothing is stamped', async () => {
    await setSwitch('1');
    await alertRow();
    mockMail.atSend = async () => { throw new Error('relay down'); };
    const got = await step();
    expect([got.thrown, got.out]).toEqual([null, { operator_auto: { code: 'failed', sent: 0 } }]);
    expect(await sentIds()).toEqual([]);
    expect(await lockFree()).toBe(1);
    expect((await q('SELECT COUNT(*) AS n FROM system_alerts'))[0].n).toBe(1);      // no row raised about it
  });

  test('a schema without the two columns: MySQL\'s own error is read as no_columns — nothing sent, the lock given back', async () => {
    await setSwitch('1');
    await alertRow();
    for (const c of [BY, AT]) await q(`ALTER TABLE system_alerts DROP COLUMN ${c}`);
    const got = await step();
    expect([got.thrown, got.out]).toEqual([null, { operator_auto: { code: 'no_columns', sent: 0 } }]);
    expect(mockSent).toEqual([]);
    expect(await lockFree()).toBe(1);
    expect(logged).toEqual(['[alerting] tenant 2: the automatic alert report to the platform operator was not sent (no_columns: ER_BAD_FIELD_ERROR) — nothing sent, nothing recorded']);
  });
});
