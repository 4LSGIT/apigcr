// tests/phoneSharedRead.mysql.test.js
//
/**
 * Migadu-native E3b on a real MySQL 8.4: the Phone tab's read state is SHARED
 * (services/phoneCommsService.js "READ STATE").
 *   - over HTTP: one person opens a conversation: read for another in the line's
 *     list, All numbers, the counts and the thread; another marks it unread:
 *     unread for the first; Mark all read clears hand-marked unread ones;
 *   - somebody who reads one of two lines clears that one only, through All
 *     numbers too; somebody with no access is refused; nothing else is written;
 *   - an older pane never lowers what is read; through_id is a number or a 400;
 *   - the people's own rows: what each last did, never removed by another;
 *   - "Read by": the newest mark that covers the conversation, or null;
 *   - shared and own rows are written together or not at all, own first; many
 *     people marking at once: no error, no mark lost;
 *   - scripts/phoneSharedReadBackfill.js: against a brute-force reading of the old
 *     rule over seeded random tables; the statements the code before E3b ran do
 *     not see its rows; the run after the deploy over random mixes of old-code
 *     and new-code marks; a mark that cannot be verified is rolled back;
 *   - scripts/phoneSharedReadComments.js: comments only, a rerun, an unknown one.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — THE ENGINE HALF IS SKIPPED OTHERWISE ───────
 * tests/helpers/twinUrl.js judges the URL. The suite builds the tables it
 * touches from ref/database.sql and DROPS them first: give it a database of its
 * own, never one a suite that loads the whole dump uses.
 *
 *   mysql -uroot -e "CREATE DATABASE e3b_twin_test CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci"
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/e3b_twin_test npx jest --runInBand tests/phoneSharedRead.mysql.test.js
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'phone-shared-read-test-secret';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { checkTwinUrl } = require('./helpers/twinUrl');
const { schemaFor } = require('./helpers/commsArchiveSchema');
const { SHARED_READER } = require('../lib/mailReadState');
const backfill = require('../scripts/phoneSharedReadBackfill');
const comments = require('../scripts/phoneSharedReadComments');
const migrating = require('../services/platform/migrateTenants');

const ROOT = path.join(__dirname, '..');
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[phoneSharedRead.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the gated half is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['users', 'mailboxes', 'channel_grants', 'phone_lines', 'phone_event_log', 'phone_read_state', 'contacts', 'contact_phones', 'log', 'cases', 'case_relate',
  'comms_media', 'comms_transcripts', 'app_settings', 'admin_audit_log'];

// twin: db-free — runs with no URL; it builds no connection
describe('the two scripts, without a database', () => {
  test('the shared reader is spelled out in the backfill and is the app\'s', () => {
    expect(backfill.SHARED_READER).toBe(SHARED_READER);
  });
  test.each(['phoneSharedReadBackfill.js', 'phoneSharedReadComments.js'])('scripts/%s can be run on every tenant: schema and port from the environment, an --apply mode, no app module', (name) => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts', name), 'utf8');
    expect([migrating.takesSchemaFromEnv(src), migrating.readsPortFromEnv(src), migrating.hasApplyMode(src), migrating.usesAppModules(src)]).toEqual([true, true, true, false]);
  });
  test('ref/migrations holds exactly the comment script\'s statements', () => {
    const sql = fs.readFileSync(path.join(ROOT, 'ref', 'migrations', '2026-12-30_phone_shared_read_comments.sql'), 'utf8');
    const lit = (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
    for (const t of comments.TARGETS) {
      expect(sql).toContain(t.column
        ? `ALTER TABLE \`${t.table}\` MODIFY COLUMN \`${t.column}\` ${t.ddl}\n  COMMENT ${lit(t.now)}, ALGORITHM=INPLACE, LOCK=NONE;`
        : `ALTER TABLE \`${t.table}\`\n  COMMENT = ${lit(t.now)}, ALGORITHM=INPLACE, LOCK=NONE;`);
      expect(t.now.length).toBeLessThanOrEqual(1024);
    }
    expect(sql.match(/^ALTER TABLE/gm)).toHaveLength(comments.TARGETS.length);
  });
});

maybe('shared phone read state on real MySQL', () => {
  jest.setTimeout(120_000);
  const mysql = require('mysql2/promise');
  const express = require('express');
  const jwt = require('jsonwebtoken');
  const phone = require('../services/phoneCommsService');
  const router = require('../routes/api.phoneComms');

  let pool;
  let onePool;
  let one;      // onePool, ONE connection: `SET TIMESTAMP` on it sets the time its marks are written at
  /**
   * A pool whose getConnection gives up after `ms`. mysql2 waits for a free
   * connection for ever, so a transaction that asks the pool for a second one of
   * one would hang the run; here it fails. One that comes after that goes back.
   */
  const bounded = (p, ms) => {
    const getConnection = () => new Promise((resolve, reject) => {
      let late = false;
      const timer = setTimeout(() => { late = true; reject(new Error(`no free connection within ${ms} ms`)); }, ms);
      p.getConnection().then((c) => { if (late) { c.release(); return; } clearTimeout(timer); resolve(c); }, (e) => { clearTimeout(timer); reject(e); });
    });
    return { getConnection, query: async (...a) => { const c = await getConnection(); try { return await c.query(...a); } finally { c.release(); } } };
  };
  let server; let base;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const SS = 1; const READER = 5; const SU = 6; const SENDER = 8; const NOBODY = 9;
  const L1 = '2485550101'; const L2 = '2485550102'; const L3 = '2485550103';
  const X = '3135550111'; const Y = '3135550112'; const Z = '3135550113';
  const rows = async () => (await q("SELECT user, line_number AS line, other_party AS party, read_through_id AS v FROM phone_read_state ORDER BY user, line_number, other_party")).map((r) => [r.user, r.line, r.party, r.v]);
  const shared = async () => (await rows()).filter((r) => r[0] === SHARED_READER && r[1] !== '*').map((r) => r.slice(1));
  const own = async () => (await rows()).filter((r) => r[0] !== SHARED_READER);
  const put = (user, line, party, v, at = '2026-12-01 00:00:00', on = pool) => on.query('REPLACE INTO phone_read_state (user, line_number, other_party, read_through_id, read_at) VALUES (?, ?, ?, ?, ?)', [user, line, party, v, at]);
  const event = (id, line, party, over = {}) => {
    const e = { direction: 'incoming', event_type: 'sms', ...over };
    const [from, to] = e.direction === 'incoming' ? [party, line] : [line, party];
    return q(`INSERT INTO phone_event_log (id, provider, provider_ref, event_type, direction, from_number, to_number, other_party, body, suppressed, raw_extra, processed_at)
              VALUES (?, 'quo', ?, ?, ?, ?, ?, ?, 'x', ?, NULL, ?)`, [id, `r${id}`, e.event_type, e.direction, from, to, party, e.suppressed || 0, new Date(Date.UTC(2026, 10, 1, 0, id))]);
  };

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 10 });
    onePool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 1 });
    one = bounded(onePool, 5000);
    // no lock is waited for longer than 10 s, so a run that would block fails
    for (const p of [pool, onePool]) p.pool.on('connection', (c) => { c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`); c.query('SET SESSION innodb_lock_wait_timeout = 10'); });
    const { creates, alters } = schemaFor(TABLES);
    const conn = await pool.getConnection();
    try {
      await conn.query('SET FOREIGN_KEY_CHECKS = 0');
      for (const t of TABLES) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
      for (const s of [...creates, ...alters]) await conn.query(s);
      await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    } finally { conn.release(); }
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = pool; next(); });
    app.use(router);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (onePool) await onePool.end();
    if (pool) await pool.end();
  });

  beforeEach(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const conn = await pool.getConnection();
    try {
      await conn.query('SET FOREIGN_KEY_CHECKS = 0');
      for (const t of ['users', 'channel_grants', 'phone_lines', 'phone_event_log', 'phone_read_state']) await conn.query(`DELETE FROM ${t}`);
      for (const [id, n] of [[1, L1], [2, L2], [3, L3]]) await conn.query("INSERT INTO phone_lines (id, phone_number, provider, display_name, active, credential_id) VALUES (?, ?, 'quo', ?, 1, 1)", [id, n, `Line ${id}`]);
      await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    } finally { conn.release(); }
    for (const [id, initials, roles] of [[SS, 'SS', 'staff,attorney'], [READER, 'RR', 'staff'], [SU, 'IT', 'it,admin,form_dev,su'], [SENDER, 'SE', 'staff'], [NOBODY, 'NN', 'staff']]) {
      await q(`INSERT INTO users (user, username, user_type, user_name, user_fname, user_lname, user_initials, user_auth, ringcentral, roles)
               VALUES (?, ?, 1, ?, 'f', 'l', ?, 'authorized', 0, ?)`, [id, `u${id}`, `User ${id}`, initials, roles]);
    }
    await q("INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES (?, 'phone_line', 1, 1, 0, 0, 6), (?, 'phone_line', 1, 0, 1, 0, 6)", [READER, SENDER]);
    // X on lines 1 and 2, Y on 1, Z on 3 (Z's newest is ours)
    await event(1, L1, X); await event(2, L2, X); await event(3, L1, Y); await event(4, L3, Z); await event(5, L1, X); await event(6, L3, Z, { direction: 'outgoing' });
  });
  afterEach(() => jest.restoreAllMocks());

  const http = async (method, url, user, body) => {
    const t = jwt.sign({ sub: String(user), username: `u${user}`, user_auth: 'authorized', roles: user === SU ? ['su'] : [], aud: 'staff' }, process.env.JWT_SECRET);
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  const ok = async (...a) => { const r = await http(...a); expect([a[0], a[1], r.status, r.json.message]).toEqual([a[0], a[1], 200, undefined]); return r.json; };
  /** Every surface that says unread, for one person. */
  const surfaces = async (user, line, party) => {
    const home = await ok('GET', '/api/phone-lines/readable', user);
    const find = (o) => o.conversations.find((c) => c.other_party === party).unread;
    return {
      list: find(await ok('GET', `/api/phone-lines/${line}/conversations`, user)),
      texts: find(await ok('GET', `/api/phone-lines/${line}/conversations?kind=sms`, user)),
      all: find(await ok('GET', '/api/phone-lines/all/conversations', user)),
      thread: (await ok('GET', `/api/phone-lines/${line}/conversations/${party}`, user)).unread,
      all_thread: (await ok('GET', `/api/phone-lines/all/conversations/${party}`, user)).unread,
      on_line: home.lines.find((l) => l.id === line).unread,
      total: home.unread_total,
    };
  };

  test('one person opens it: read for another everywhere; that one marks it unread: unread for the first; both histories stay', async () => {
    const unread = { list: true, texts: true, all: true, thread: true, all_thread: true, on_line: 2 };
    const isRead = { list: false, texts: false, all: false, thread: false, all_thread: false, on_line: 1 };
    const both = async () => [await surfaces(READER, 1, Y), await surfaces(SS, 1, Y)];
    expect(await both()).toEqual([{ ...unread, total: 2 }, { ...unread, total: 3 }]);
    expect(await ok('POST', `/api/phone-lines/1/conversations/${Y}/read`, READER, { through_id: 3 })).toMatchObject({ unread: false, lines: 1 });
    expect(await both()).toEqual([{ ...isRead, total: 1 }, { ...isRead, total: 2 }]);
    expect(await ok('DELETE', `/api/phone-lines/1/conversations/${Y}/read`, SS)).toMatchObject({ unread: true });
    expect(await both()).toEqual([{ ...unread, total: 2 }, { ...unread, total: 3 }]);
    expect(await shared()).toEqual([[L1, Y, 0]]);
    expect(await own()).toEqual([[SS, L1, Y, 0], [READER, L1, Y, 3]]);
    // a later text makes a read conversation unread for both
    await ok('POST', `/api/phone-lines/1/conversations/${Y}/read`, SS);
    await event(7, L1, Y);
    expect((await both()).map((s) => s.list)).toEqual([true, true]);
  });

  test('Mark all read on a line: read for everyone, a colleague\'s hand-marked unread included; the people\'s conversation rows stay; other lines do not move', async () => {
    await ok('POST', `/api/phone-lines/1/conversations/${X}/read`, SS);
    await ok('DELETE', `/api/phone-lines/1/conversations/${Y}/read`, SS);
    expect(await ok('POST', '/api/phone-lines/1/read', READER)).toMatchObject({ lines: 1, read_through_id: 5 });
    expect(await shared()).toEqual([[L1, '*', 5]]);
    expect(await own()).toEqual([[SS, L1, X, 5], [SS, L1, Y, 0], [READER, L1, '*', 5]]);
    expect([await surfaces(SS, 1, X), await surfaces(SS, 1, Y)].map((s) => [s.list, s.on_line])).toEqual([[false, 0], [false, 0]]);
    expect((await surfaces(SS, 2, X)).list).toBe(true);
    // marked unread by hand after it: beats the line's baseline, for everyone
    await ok('DELETE', `/api/phone-lines/1/conversations/${Y}/read`, READER);
    expect((await surfaces(SS, 1, Y)).list).toBe(true);
  });

  test('All numbers writes on the lines the CALLER can read, and no other', async () => {
    await ok('POST', `/api/phone-lines/all/conversations/${X}/read`, READER);
    expect(await shared()).toEqual([[L1, X, 5]]);
    expect([(await surfaces(READER, 1, X)).all, (await surfaces(SS, 1, X)).all]).toEqual([false, true]);   // line 2's copy is still unread for who sees it
    await ok('POST', '/api/phone-lines/all/read', READER);
    expect(await shared()).toEqual([[L1, '*', 5]]);
    expect((await ok('GET', '/api/phone-lines/readable', SS)).lines.map((l) => l.unread)).toEqual([0, 1, 1]);
    await ok('DELETE', `/api/phone-lines/all/conversations/${X}/read`, READER);
    expect(await shared()).toEqual([[L1, '*', 5], [L1, X, 0]]);
    await ok('POST', '/api/phone-lines/all/read', SS);
    expect(await shared()).toEqual([[L1, '*', 6], [L2, '*', 6], [L3, '*', 6]]);
    await ok('POST', '/api/phone-lines/1/read', READER);                                                  // line 1's own newest is 5: never lowered
    expect((await shared())[0]).toEqual([L1, '*', 6]);
    expect((await ok('GET', '/api/phone-lines/readable', READER)).unread_total).toBe(0);
  });

  test('no access, or send only: refused, and nothing is written', async () => {
    await ok('POST', `/api/phone-lines/1/conversations/${Y}/read`, READER);
    const before = await rows();
    const tries = [['POST', `/api/phone-lines/1/conversations/${Y}/read`], ['DELETE', `/api/phone-lines/1/conversations/${Y}/read`], ['POST', '/api/phone-lines/1/read'], ['POST', '/api/phone-lines/2/read']];
    for (const [m, u] of tries) expect([m, u, (await http(m, u, NOBODY)).status]).toEqual([m, u, 404]);
    expect((await http('DELETE', `/api/phone-lines/2/conversations/${X}/read`, READER)).status).toBe(404);
    expect((await http('POST', '/api/phone-lines/1/read', SENDER)).status).toBe(403);
    expect((await http('DELETE', `/api/phone-lines/all/conversations/${Y}/read`, SENDER)).status).toBe(404);
    expect((await http('POST', '/api/phone-lines/all/read', NOBODY)).json).toMatchObject({ lines: 0 });
    expect(await rows()).toEqual(before);
  });

  test('an older pane never lowers what a colleague read; a newer text stays unread; through_id is a positive whole number or a 400', async () => {
    const url = `/api/phone-lines/1/conversations/${X}/read`;
    await ok('POST', url, SS);                                                       // through 5
    expect(await ok('POST', url, READER, { through_id: 1 })).toMatchObject({ unread: false });
    expect(await shared()).toEqual([[L1, X, 5]]);
    await ok('POST', '/api/phone-lines/1/read', SS);
    expect(await ok('POST', url, READER, { through_id: 1 })).toMatchObject({ unread: false });   // nor below the line's baseline
    expect(await shared()).toEqual([[L1, '*', 5], [L1, X, 5]]);
    await event(7, L1, X);
    expect(await ok('POST', url, READER, { through_id: '5' })).toMatchObject({ unread: true });
    expect(await ok('POST', url, READER, { through_id: 999999 })).toMatchObject({ unread: false });
    expect(await shared()).toEqual([[L1, '*', 5], [L1, X, 7]]);
    const before = await rows();
    for (const through_id of [[5], ['5'], [], true, false, { a: 1 }, '5x', '5.5', 1.5, 0, -1, '-1', 1e20]) {
      expect([through_id, (await http('POST', url, READER, { through_id })).status]).toEqual([through_id, 400]);
    }
    for (const party of [[X], Number(X), null, '*', `${X}|`]) await expect(phone.setConversationRead(pool, READER, [L1], party, true)).rejects.toMatchObject({ status: 400 });
    for (const who of [SHARED_READER, 0, null, undefined, [READER], 'x']) {
      await expect(phone.setConversationRead(pool, who, [L1], X, false)).rejects.toMatchObject({ status: 403 });
      await expect(phone.setLinesRead(pool, who, [L1])).rejects.toMatchObject({ status: 403 });
    }
    expect(await rows()).toEqual(before);
  });

  describe('Read by', () => {
    const by = async (line, party, user = SU) => { const r = await ok('GET', `/api/phone-lines/${line}/conversations/${party}`, user); return [r.unread, r.read_by && [r.read_by.initials, r.read_by.name, r.read_by.at]]; };
    const T = (d) => `2026-12-${d} 10:00:00`;
    const iso = (d) => `2026-12-${d}T10:00:00.000Z`;

    test('the newest mark that covers it: the conversation\'s or the line\'s; nobody while it is unread, or when only the global baseline makes it read', async () => {
      await put(SHARED_READER, '*', '*', 3);
      await put(READER, '*', '*', 3, T(20));
      expect(await by(1, Y)).toEqual([false, null]);                                  // the global baseline alone
      expect(await by(1, X)).toEqual([true, null]);
      await put(SHARED_READER, L1, X, 5, T(25)); await put(READER, L1, X, 5, T(10)); await put(SS, L1, X, 1, T(12));   // the shared row is nobody, however new
      expect(await by(1, X)).toEqual([false, ['RR', 'User 5', iso(10)]]);             // SS read an earlier part only
      await put(SS, L1, '*', 5, T(13));
      expect(await by(1, X)).toEqual([false, ['SS', 'User 1', iso(13)]]);             // a Mark all read counts as reading it
      await put(SS, L2, '*', 5, T(15)); await put(SS, L1, Z, 5, T(16));
      expect(await by(1, X)).toEqual([false, ['SS', 'User 1', iso(13)]]);             // another line's, another number's: not this one
      await q('DELETE FROM users WHERE user = ?', [SS]);
      expect(await by(1, X)).toEqual([false, [null, null, iso(13)]]);
      await put(SHARED_READER, L1, X, 0);
      expect(await by(1, X)).toEqual([true, null]);
      expect(await by(3, Z)).toEqual([true, null]);
    });

    test('somebody\'s Mark all read does not count for a conversation they marked by hand after it', async () => {
      await put(SHARED_READER, L1, X, 5, T(10)); await put(READER, L1, X, 5, T(10));
      await put(SS, L1, '*', 5, T(11)); await put(SS, L1, X, 0, T(12));               // carried over: SS had it unread, READER's read made it read
      expect(await by(1, X)).toEqual([false, ['RR', 'User 5', iso(10)]]);
      await put(SU, L1, X, 0, T(13));                                                  // another person's hand mark takes nothing from SS
      await put(SS, L1, X, 0, T(10));                                                  // before their Mark all read: that is the later word
      expect(await by(1, X)).toEqual([false, ['SS', 'User 1', iso(11)]]);
      await q('DELETE FROM phone_read_state WHERE user = ? AND other_party = ?', [SS, X]);
      await put(SS, L2, X, 0, T(14)); await put(SHARED_READER, L2, X, 2, T(14));       // nor does theirs on another line, under All numbers
      expect((await ok('GET', `/api/phone-lines/all/conversations/${X}`, SU)).read_by).toMatchObject({ user: SS, at: iso(11) });
    });

    test('a person is credited with what their page showed, not with what a colleague had read', async () => {
      const url = `/api/phone-lines/1/conversations/${X}/read`;
      await ok('POST', url, READER);                                                   // through 5
      await q('UPDATE phone_read_state SET read_at = ? WHERE user = ?', [T(10), READER]);
      await ok('POST', url, SS, { through_id: 1 });
      expect([await shared(), await own()]).toEqual([[[L1, X, 5]], [[SS, L1, X, 1], [READER, L1, X, 5]]]);
      expect(await by(1, X)).toEqual([false, ['RR', 'User 5', iso(10)]]);
      await ok('POST', url, SS, { through_id: 999999 });
      expect(await own()).toEqual([[SS, L1, X, 5], [READER, L1, X, 5]]);               // never past the newest
      expect((await by(1, X))[1][0]).toBe('SS');
      await put(SHARED_READER, L1, '*', 6); await ok('POST', '/api/phone-lines/1/read', SS);
      expect((await rows()).filter((r) => r[2] === '*' && r[1] === L1)).toEqual([[SHARED_READER, L1, '*', 6], [SS, L1, '*', 5]]);
    });

    test('All numbers: nobody while a line of it is unread, else the newest over the lines; only lines the viewer reads count', async () => {
      await put(SHARED_READER, L1, X, 5); await put(READER, L1, X, 5, T(10));
      const all = async (user) => { const r = await ok('GET', `/api/phone-lines/all/conversations/${X}`, user); return [r.unread, r.read_by && r.read_by.user]; };
      expect([await all(SU), await all(READER)]).toEqual([[true, null], [false, READER]]);
      await put(SHARED_READER, L2, X, 2); await put(SS, L2, X, 2, T(12));
      expect([await all(SU), await all(READER)]).toEqual([[false, SS], [false, READER]]);
    });

    test('a page reached by a cursor, and the lists, carry no read_by; a number that only we texted has none', async () => {
      const first = await ok('GET', `/api/phone-lines/1/conversations/${X}?limit=1`, SU);
      const older = await ok('GET', `/api/phone-lines/1/conversations/${X}?limit=1&cursor=${first.next_cursor}`, SU);
      expect([Object.hasOwn(first, 'read_by'), Object.hasOwn(older, 'read_by'), Object.hasOwn(older, 'unread')]).toEqual([true, false, false]);
      expect((await ok('GET', '/api/phone-lines/1/conversations', SU)).conversations.some((c) => Object.hasOwn(c, 'read_by'))).toBe(false);
      await event(9, L2, Y, { direction: 'outgoing' });
      await ok('POST', '/api/phone-lines/2/read', SS);
      expect(await by(2, Y)).toEqual([false, null]);
    });
  });

  /** The pool with one statement of a transaction refused. */
  const refusing = (when) => ({
    query: (...a) => pool.query(...a),
    getConnection: async () => {
      const c = await pool.getConnection();
      return new Proxy(c, { get: (t, k) => {
        if (k === 'query') return (sql, p) => (when(sql, p) ? Promise.reject(new Error('refused')) : t.query(sql, p));
        return typeof t[k] === 'function' ? t[k].bind(t) : t[k];
      } });
    },
  });
  const upsertOf = (sql, p) => /INSERT INTO phone_read_state/.test(sql) && p.length === 5;

  test('shared and own rows are one write, own first: when a later statement fails, none of it is there', async () => {
    await ok('POST', `/api/phone-lines/1/conversations/${Y}/read`, READER);
    const before = await rows();
    const sharedRefused = refusing((sql, p) => upsertOf(sql, p) && p[0] === SHARED_READER);
    await expect(phone.setConversationRead(sharedRefused, SS, [L1], Y, false)).rejects.toThrow('refused');
    await expect(phone.setLinesRead(refusing((sql) => /^DELETE/.test(sql)), SS, [L1])).rejects.toThrow('refused');
    expect(await rows()).toEqual(before);
    const seen = [];
    const spy = refusing((sql, p) => { if (upsertOf(sql, p)) seen.push([p[0], p[1], p[2]]); return false; });
    await phone.setConversationRead(spy, SS, [L1], X, true);
    await phone.setLinesRead(spy, SS, [L1, L2]);
    expect(seen).toEqual([[SS, L1, X], [SHARED_READER, L1, X], [SS, L1, '*'], [SHARED_READER, L1, '*'], [SS, L2, '*'], [SHARED_READER, L2, '*']]);
  });

  test('many people marking at once, from an empty table: no error, no mark lost', async () => {
    for (let round = 0; round < 15; round++) {
      await q('DELETE FROM phone_read_state');
      await Promise.all([
        phone.setConversationRead(pool, READER, [L1], X, true), phone.setConversationRead(pool, SS, [L2, L1], X, true, { throughId: 1 }),
        phone.setLinesRead(pool, SS, [L3, L1]), phone.setLinesRead(pool, SU, [L1, L2, L3]), phone.setConversationRead(pool, SU, [L1, L2], X, true),
        phone.setConversationRead(pool, READER, [L1], Y, true),
      ]);
      expect((await phone.unreadCounts(pool, [L1, L2, L3])).distinct).toBe(0);
      expect((await own()).map((r) => r.slice(0, 3))).toEqual([[SS, L1, '*'], [SS, L1, X], [SS, L2, X], [SS, L3, '*'], [READER, L1, X], [READER, L1, Y],
        [SU, L1, '*'], [SU, L1, X], [SU, L2, '*'], [SU, L2, X], [SU, L3, '*']]);
    }
  });

  test('one write at a time: a mark waits for whoever holds the shared global row, on every path', async () => {
    const held = await pool.getConnection();
    try {
      for (const mark of [() => phone.setConversationRead(pool, SS, [L1], X, true), () => phone.setLinesRead(pool, SS, [L2])]) {
        await held.beginTransaction();
        await held.query("INSERT INTO phone_read_state (user, line_number, other_party, read_through_id, read_at) VALUES (?, '*', '*', 0, UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE read_through_id = read_through_id", [SHARED_READER]);
        let done = false;
        const p = mark().then(() => { done = true; });
        await new Promise((resolve) => setTimeout(resolve, 400));
        const early = done;
        await held.commit();
        await p;
        expect(early).toBe(false);
      }
    } finally { await held.rollback(); held.release(); }
    expect(await shared()).toEqual([[L1, X, 5], [L2, '*', 2]]);
  });

  test('a deadlock is run again, whole', async () => {
    let left = 1;
    const once = { getConnection: async () => {
      const c = await pool.getConnection();
      return new Proxy(c, { get: (t, k) => {
        if (k === 'query') return (sql, p) => (upsertOf(sql, p) && p[0] === SHARED_READER && left-- > 0 ? Promise.reject(Object.assign(new Error('Deadlock found'), { code: 'ER_LOCK_DEADLOCK', errno: 1213 })) : t.query(sql, p));
        return typeof t[k] === 'function' ? t[k].bind(t) : t[k];
      } });
    }, query: (...a) => pool.query(...a) };
    await phone.setConversationRead(once, SS, [L1], X, true);
    expect(left).toBeLessThan(0);
    expect([await shared(), await own()]).toEqual([[[L1, X, 5]], [[SS, L1, X, 5]]]);
  });

  test('every statement that decides unread binds the shared reader, never the caller', async () => {
    const seen = [];
    const spy = { query: (sql, p) => { seen.push([sql, p]); return pool.query(sql, p); } };
    await phone.unreadCounts(spy, [L1, L2]);
    await phone.listConversations(spy, { id: 1, phone_number: L1 }, {}, { withUnread: true });
    await phone.listAllConversations(spy, SS, {});
    await phone.threadState(spy, [L1], X);
    const on = seen.filter(([s]) => /phone_read_state/.test(s));
    expect(on.map(([, p]) => p[0])).toEqual([SHARED_READER, SHARED_READER, SHARED_READER, SHARED_READER]);
  });

  // The code before E3b, frozen (5bfbe39 services/phoneCommsService.js): its statements and its rule, each for ONE person.
  const old = {
    async rows(db, user, lines) {
      const [r] = await db.query("SELECT line_number, other_party, read_through_id FROM phone_read_state WHERE user = ? AND (line_number IN (?) OR line_number = '*')", [user, lines]);
      return new Map(r.map((x) => [`${x.line_number}|${x.other_party}`, Number(x.read_through_id)]));
    },
    through(m, line, party) { const o = m.get(`${line}|${party}`); return o != null ? o : Math.max(m.get(`${line}|*`) || 0, m.get('*|*') || 0); },
    upsert: (db, user, line, party, v) => db.query(`INSERT INTO phone_read_state (user, line_number, other_party, read_through_id, read_at) VALUES (?, ?, ?, ?, UTC_TIMESTAMP())
      ON DUPLICATE KEY UPDATE read_through_id = ?, read_at = UTC_TIMESTAMP()`, [user, line, party, v, v]),
    async all(db, user, line, v) {
      await old.upsert(db, user, line, '*', v);
      await db.query('DELETE FROM phone_read_state WHERE user = ? AND line_number IN (?) AND other_party <> ?', [user, [line], '*']);
    },
  };
  const LINES = [L1, L2]; const PARTIES = [X, Y, Z]; const PEOPLE = [SS, READER, SU];
  const CELLS = LINES.flatMap((l) => PARTIES.map((p) => [l, p]));
  /** How far each conversation is read by the rule, for one `user` value (a person's under the old code, SHARED_READER's under the new). */
  const throughs = async (db, user) => { const m = await old.rows(db, user, LINES); return CELLS.map(([l, p]) => old.through(m, l, p)); };
  const everybody = async (db) => { const per = []; for (const u of PEOPLE) per.push(await throughs(db, u)); return CELLS.map((_, i) => Math.max(...per.map((v) => v[i]))); };
  const random = (seed) => { let s = seed >>> 0; return (n) => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return Math.floor((s / 4294967296) * n); }; };
  /** People's rows at random: a global for most, lines and conversations for some, a third of the conversations' at 0. */
  const randomRows = (rnd) => {
    const out = [];
    const day = () => `2026-12-0${1 + rnd(8)} 0${rnd(9)}:00:0${rnd(9)}`;
    for (const u of PEOPLE) {
      if (rnd(4)) out.push([u, '*', '*', rnd(3) ? 4 : rnd(13), day()]);
      for (const l of LINES) if (!rnd(3)) out.push([u, l, '*', rnd(13), day()]);
      for (const [l, p] of CELLS) if (!rnd(3)) out.push([u, l, p, rnd(3) ? 1 + rnd(12) : 0, day()]);
    }
    return out;
  };
  const twelveEvents = async () => { await q('DELETE FROM phone_event_log'); for (let i = 1; i <= 12; i++) await event(i, LINES[i % 2], PARTIES[i % 3]); };

  describe('scripts/phoneSharedReadBackfill.js', () => {
    const withConn = async (fn) => { const c = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' }); try { return await fn(c); } finally { await c.end(); } };
    const run = (opts = {}) => withConn(async (c) => { const out = []; const r = await backfill.run(c, { ...opts, say: (l) => out.push(l) }); return { ...r, out: out.join('\n') }; });

    test('a table like the live one: each level, the counts, no person\'s row touched, a rerun has nothing to do', async () => {
      for (const u of PEOPLE) await put(u, '*', '*', 3, '2026-11-16 12:00:00');
      await put(SU, L1, X, 5, '2026-12-02 08:00:00');         // read by one: read
      await put(READER, L1, X, 0, '2026-12-03 08:00:00');     // another's hand-marked unread loses
      await put(SU, L1, Y, 3, '2026-12-02 09:00:00');         // what the global row says already: no row needed
      for (const u of PEOPLE) await put(u, L2, X, 0, `2026-12-0${u} 09:00:00`);   // everybody's hand-marked unread stands
      await put(SS, L3, '*', 4, '2026-12-05 08:00:00');
      const before = await own();
      const check = await run();
      expect([check.ok, check.written]).toEqual([true, 0]);
      expect(check.out).toBe(['people with rows: 3', 'their rows: global 3, line 1, conversation 6', 'shared rows present: global 0, line 0, conversation 0',
        'shared rows to write: global 1, line 1, conversation 2', 'conversations one person marked unread and another had read (read for everyone): 1',
        'conversations marked unread for everyone since they were read (left unread): 0', '\nGO — CHECK passed, nothing written. --apply writes 4 shared row(s).'].join('\n'));
      expect(await rows()).toEqual(before);
      expect(await run({ apply: true })).toMatchObject({ ok: true, written: 4, line: expect.stringMatching(/^GO — every conversation is read for everyone.*once more right after the backend is deployed/) });
      expect(await rows()).toEqual([[-1, '*', '*', 3], [-1, L1, X, 5], [-1, L2, X, 0], [-1, L3, '*', 4], ...before]);
      const at = await q("SELECT line_number AS l, other_party AS p, DATE_FORMAT(read_at, '%Y-%m-%d %H:%i') AS at FROM phone_read_state WHERE user = -1 ORDER BY l, p");
      expect(at.map((r) => r.at)).toEqual(['2026-11-16 12:00', '2026-12-03 08:00', '2026-12-06 09:00', '2026-12-05 08:00']);
      for (const opts of [{}, { apply: true }]) expect(await run(opts)).toMatchObject({ ok: true, written: 0, line: expect.stringMatching(/^GO — nothing to write/) });
      expect((await phone.unreadCounts(pool, [L1, L2, L3])).byLine).toEqual(new Map([[L2, 1]]));
    });

    test('an empty table: GO, nothing written', async () => {
      expect(await run({ apply: true })).toMatchObject({ ok: true, written: 0 });
      expect(await rows()).toEqual([]);
    });

    test('oracle: over 300 random tables, every conversation is read exactly as far as the person who read it furthest; unread for everyone only when it was for each of them; the code before sees no change', async () => {
      await twelveEvents();
      const kinds = { raised: 0, lowered: 0, zero: 0 };
      await withConn(async (c) => {
        for (let seed = 1; seed <= 300; seed++) {
          await c.query('DELETE FROM phone_read_state');
          const people = randomRows(random(seed));
          if (people.length) await c.query('INSERT INTO phone_read_state (user, line_number, other_party, read_through_id, read_at) VALUES ?', [people]);
          const each = []; for (const u of PEOPLE) each.push(await throughs(c, u));
          const want = CELLS.map((_, i) => Math.max(...each.map((v) => v[i])));
          const r = await backfill.run(c, { apply: true, say: () => {} });
          expect([seed, r.ok, await throughs(c, SHARED_READER)]).toEqual([seed, true, want]);
          const still = []; for (const u of PEOPLE) still.push(await throughs(c, u));
          expect([seed, still]).toEqual([seed, each]);
          expect([seed, (await backfill.run(c, { apply: true, say: () => {} })).written]).toEqual([seed, 0]);
          // and as the lists would say it, over the real events
          for (const [i, [l, p]] of CELLS.entries()) {
            const lastIn = Math.max(...Array.from({ length: 12 }, (_, k) => k + 1).filter((k) => LINES[k % 2] === l && PARTIES[k % 3] === p));
            const { unread } = await phone.threadState(c, [l], p);
            expect([seed, l, p, unread]).toEqual([seed, l, p, each.every((v) => lastIn > v[i])]);
          }
          const m = await old.rows(c, SHARED_READER, LINES);
          for (const [l, p] of CELLS) {
            const row = m.get(`${l}|${p}`); if (row == null) continue;
            const b = Math.max(m.get(`${l}|*`) || 0, m.get('*|*') || 0);
            if (row === 0) kinds.zero += 1; else if (row < b) kinds.lowered += 1; else if (row > b) kinds.raised += 1;
          }
        }
      });
      for (const [k, n] of Object.entries(kinds)) expect([k, n > 20]).toEqual([k, true]);   // each shape of row was really met
    });

    test('the run after the deploy: over 200 random mixes of old-code and new-code marks it only raises, keeps every new-code mark unread, and carries every old-code read', async () => {
      await twelveEvents();
      const met = { keptUnread: 0, carried: 0, carriedAll: 0 };
      const [c] = [await one.getConnection()]; c.release();     // the pool's only connection: every statement below runs on it
      for (let seed = 1; seed <= 200; seed++) {
        const rnd = random(7000 + seed);
        await one.query('DELETE FROM phone_read_state');
        const people = randomRows(rnd);
        if (people.length) await one.query('INSERT INTO phone_read_state (user, line_number, other_party, read_through_id, read_at) VALUES ?', [people]);
        const script = async () => { const conn = await one.getConnection(); try { return await backfill.run(conn, { apply: true, say: () => {} }); } finally { conn.release(); } };
        await script();
        const lastOp = new Map(); const log = [];
        const start = Date.UTC(2026, 11, 20) / 1000;
        for (let i = 0; i < 7; i++) {
          await one.query(`SET TIMESTAMP = ${start + i * 5}`);
          const u = PEOPLE[rnd(3)]; const isNew = !!rnd(2); const [line, party] = CELLS[rnd(6)]; const kind = ['read', 'unread', 'all', 'read'][rnd(4)];
          const max = Math.max(...Array.from({ length: 12 }, (_, k) => k + 1).filter((k) => LINES[k % 2] === line && (kind === 'all' || PARTIES[k % 3] === party)));
          const through = kind === 'read' && !rnd(4) ? 1 + rnd(max) : max;
          if (isNew) {
            if (kind === 'all') await phone.setLinesRead(one, u, [line]);
            else await phone.setConversationRead(one, u, [line], party, kind === 'read', { throughId: through });
          } else if (kind === 'all') await old.all(one, u, line, max);
          else await old.upsert(one, u, line, party, kind === 'read' ? through : 0);
          log.push(`${isNew ? 'new' : 'old'} ${kind} ${u} ${line} ${kind === 'all' ? '' : party} ${through}`);
          for (const [l, p] of CELLS) if (l === line && (kind === 'all' || p === party)) lastOp.set(`${l}|${p}`, { isNew, kind, value: kind === 'unread' ? 0 : through });
        }
        await one.query('SET TIMESTAMP = DEFAULT');
        const before = await throughs(one, SHARED_READER);
        const theirs = await everybody(one);
        const r = await script();
        const after = await throughs(one, SHARED_READER);
        const say = (i, what, ok2) => expect([seed, CELLS[i], what, ok2, log]).toEqual([seed, CELLS[i], what, true, log]);
        expect(r.ok).toBe(true);
        CELLS.forEach(([l, p], i) => {
          const op = lastOp.get(`${l}|${p}`);
          say(i, 'never lowered', after[i] >= before[i]);
          say(i, 'never past what somebody read', after[i] <= Math.max(before[i], theirs[i]));
          if (op && op.isNew) say(i, 'the new code had the last word', after[i] === before[i]);
          if (op && op.isNew && op.kind === 'unread') { say(i, 'marked unread stays unread', after[i] === 0); met.keptUnread += 1; }
          if (op && !op.isNew && op.kind !== 'unread') {
            say(i, 'an old-code read is carried', after[i] >= op.value);
            if (before[i] < op.value) { if (op.kind === 'all') met.carriedAll += 1; else met.carried += 1; }
          }
        });
        expect([seed, (await script()).written]).toEqual([seed, 0]);
      }
      for (const [k, n] of Object.entries(met)) expect([k, n > 20]).toEqual([k, true]);
    });

    test('marked unread through the new code: left alone and counted; read through the old code later than that: read', async () => {
      await put(READER, L1, X, 5, '2026-12-02 08:00:00');
      await run({ apply: true });
      await phone.setConversationRead(pool, SS, [L1], X, false);
      const r = await run({ apply: true });
      expect([r.ok, r.written, await shared()]).toEqual([true, 0, [[L1, X, 0]]]);
      expect(r.out).toMatch(/left unread\): 1/);
      // read by one and marked unread by another within one second: the times cannot say which came last, the shared row does
      await put(READER, L1, X, 5, '2026-12-03 08:00:00'); await put(SS, L1, X, 0, '2026-12-03 08:00:00'); await put(SHARED_READER, L1, X, 0, '2026-12-03 08:00:00');
      expect((await run({ apply: true })).written).toBe(0);
      expect(await shared()).toEqual([[L1, X, 0]]);
      await put(SU, L1, X, 5, '2099-01-01 00:00:00');
      expect((await run({ apply: true })).written).toBe(1);
      expect(await shared()).toEqual([[L1, X, 5]]);
    });

    test('a write that does not take is a NO-GO and rolled back; so is one that fails', async () => {
      await put(READER, L1, X, 5, '2026-12-02 08:00:00'); await put(READER, '*', '*', 2, '2026-12-01 08:00:00');
      const before = await rows();
      const faulty = (c, how) => new Proxy(c, { get: (t, k) => {
        if (k === 'query') return (sql, p) => (/INSERT INTO phone_read_state/.test(sql) && p.length === 7 && p[2] === X ? how(t) : t.query(sql, p));
        return typeof t[k] === 'function' ? t[k].bind(t) : t[k];
      } });
      expect(await withConn((c) => backfill.run(faulty(c, (t) => t.query('SELECT 1')), { apply: true, say: () => {} })))
        .toMatchObject({ ok: false, written: 0, line: expect.stringMatching(/^NO-GO — 1 shared row\(s\).*Rolled back/) });
      expect(await rows()).toEqual(before);
      await withConn(async (c) => {
        await expect(backfill.run(faulty(c, () => Promise.reject(new Error('lost'))), { apply: true, say: () => {} })).rejects.toThrow('lost');
        expect((await c.query('SELECT COUNT(*) AS n FROM phone_read_state'))[0][0].n).toBe(before.length);
      });
    });

    test('--apply waits for whoever holds the shared global row, and then decides on what they left: a colleague\'s Mark unread is not written over', async () => {
      await put(SHARED_READER, '*', '*', 3); await put(READER, L1, X, 5, '2026-12-02 08:00:00');
      await put(READER, L2, X, 5, '2026-12-02 08:00:00');
      const held = await pool.getConnection();
      try {
        await held.beginTransaction();
        await held.query("SELECT 1 FROM phone_read_state WHERE user = ? AND line_number = '*' AND other_party = '*' FOR UPDATE", [SHARED_READER]);
        let done = false;
        const p = run({ apply: true }).then((r) => { done = true; return r; }, (e) => { done = true; return e; });
        await new Promise((resolve) => setTimeout(resolve, 600));
        const early = done;
        await put(SHARED_READER, L1, X, 0, '2026-12-20 08:00:00', held);
        await held.commit();
        const r = await p;                                      // bounded: the script's own lock wait is 10 s
        expect([early, r.ok, r.written]).toEqual([false, true, 1]);
      } finally { await held.rollback(); held.release(); }
      expect(await shared()).toEqual([[L1, X, 0], [L2, X, 5]]);
    });

    test('from the command line: the environment names the schema; exit 0 on GO, 1 on NO-GO', async () => {
      await put(READER, L1, X, 5);
      const cli = (args) => {
        const { host, port, user, password, database } = TWIN.config;
        // Every value is set here, so nothing is taken from .env; the proxy variable empty = no proxy is started.
        const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'phoneSharedReadBackfill.js'), ...args], {
          env: { PATH: process.env.PATH, HOME: process.env.HOME, host, port: String(port), user, password: password || '', database, DEV_SQL_PROXY_INSTANCE: '', INSTANCE_CONNECTION_NAME: '' }, encoding: 'utf8', timeout: 30_000,
        });
        return [r.status, r.stdout.trim().split('\n').pop()];
      };
      expect(cli([])).toEqual([0, 'GO — CHECK passed, nothing written. --apply writes 1 shared row(s).']);
      expect(await shared()).toEqual([]);
      expect(cli(['--force'])).toEqual([1, expect.stringMatching(/^NO-GO/)]);
      expect(cli(['--apply', '--apply'])).toEqual([1, expect.stringMatching(/^NO-GO/)]);
      expect(await shared()).toEqual([]);
      expect(cli(['--apply'])).toEqual([0, expect.stringMatching(/^GO — every conversation/)]);
      expect(await shared()).toEqual([[L1, X, 5]]);
    });
  });

  describe('scripts/phoneSharedReadComments.js', () => {
    const on = async (fn) => { const c = await pool.getConnection(); try { return await fn(c); } finally { c.release(); } };
    const run = (opts) => on((c) => comments.run(c, { say: () => {}, ...opts }));
    const state = () => on((c) => comments.state(c));
    const set = (t, text) => q(t.column
      ? `ALTER TABLE \`${t.table}\` MODIFY COLUMN \`${t.column}\` ${t.ddl} COMMENT ?` : `ALTER TABLE \`${t.table}\` COMMENT = ?`, [text]);

    test('CHECK writes nothing; --apply rewrites the four comments and nothing else; a rerun has nothing to do; an unknown comment is refused', async () => {
      for (const t of comments.TARGETS) await set(t, t.old);
      await put(READER, L1, X, 5);
      const before = await state(); const data = await rows();
      expect(await run({})).toEqual({ ok: true, changed: [] });
      expect(comments.TARGETS.map((t) => before.get(t).comment)).toEqual(comments.TARGETS.map((t) => t.old));
      expect((await run({ apply: true })).changed).toEqual(['phone_read_state (table)', 'phone_read_state.user', 'phone_read_state.line_number', 'phone_read_state.read_through_id']);
      const after = await state();
      expect(after.fixed).toBe(before.fixed);
      expect(comments.TARGETS.map((t) => after.get(t).comment)).toEqual(comments.TARGETS.map((t) => t.now));
      expect(await rows()).toEqual(data);
      expect(await run({ apply: true })).toEqual({ ok: true, changed: [] });
      await set(comments.TARGETS[1], 'something else');
      await expect(run({ apply: true })).rejects.toThrow(/neither the old nor the new one/);
      await set(comments.TARGETS[1], comments.TARGETS[1].old);
      expect((await run({ apply: true })).changed).toEqual(['phone_read_state.user']); // resumes
    });

    test('the old texts are the ones the table was made with', () => {
      const sql = fs.readFileSync(path.join(ROOT, 'ref', 'migrations', '2026-11-16_phone_read_state.sql'), 'utf8');
      for (const t of comments.TARGETS) expect(sql).toContain(`'${t.old.replace(/'/g, "''")}'`);
    });
  });
});
