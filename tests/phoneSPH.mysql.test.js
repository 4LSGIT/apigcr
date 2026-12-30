/**
 * REAL-ENGINE TWIN of the S-PH phone reads (tests/phoneSPH.routes.test.js runs
 * the same code over tests/helpers/phoneSPHWorld.js in CI): the migration
 * (applied TWICE — idempotence), the generated line_number column against
 * the world's lineOf(), every phoneCommsService read and the phone_line
 * branches of mailboxService on MySQL 8 with the production schema and
 * sql_mode — the engine's answers held to the world's on one seed
 * (SPH_SEED) — and the plans of the shipped query shapes.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * A THROWAWAY database whose name ends in _test (the suite deletes rows in
 * phone_event_log, phone_lines, channel_grants, contact_phones, credentials and
 * the users / contacts it seeds):
 *   mysql -uroot -e "CREATE DATABASE yc_sph_test CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci"
 *   mysql -uroot yc_sph_test < ref/database.sql      # the dump carries alias_of
 *   YC_TEST_MYSQL_URL=mysql://user:pass@127.0.0.1:3379/yc_sph_test npx jest --runInBand tests/phoneSPH.mysql.test.js
 * The suite itself applies ref/migrations/2026-10-12_phone_sph.sql (twice), so
 * a re-run needs a fresh database (the protocol in tests/mailboxS2.mysql.test.js).
 * Worker run 2026-10-12: MySQL 8.0.46, all green.
 *
 * Mutation-checked HERE (the world only matches statement TEXT):
 *   - the generated column's sides swapped / '=' → '<>'      → the attribution matrix
 *   - the seed's u.user_auth filter dropped (SU / disabled seeded)
 *                                                           → the migration test
 *   - the seed's NOT EXISTS dropped (re-run duplicates → ER_DUP_ENTRY) → the migration test
 *   - the index dropped / reordered (processed_at, line_number) → the plan test
 *   - the conversation GROUP BY on (other_party, direction)  → engine = world
 *   - comms-polish-2 A4: caseTagsFor's join (the thread items' `case`) — the
 *     seed below points three line-1 ↔ P1 items at log rows about a case, a
 *     contact and a case id with no cases row; the thread comparisons cover it
 *     (a mutation returning the short docket, or dropping the about_type
 *     predicate, splits engine from world).
 *   - comms-polish-2 B (read state): the migration's seed (every authorized
 *     user, once, at MAX(id)); unread flags / counts / the writes engine =
 *     world across users, lines and All numbers after new incoming texts,
 *     a missed call, an answered call and an outgoing text; the counts walk
 *     on idx_phone_event_line. A mutation of UNREAD_EVENT_SQL (answered calls
 *     counted, the LOWER dropped) or of the "own row wins" rule splits them.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[phoneSPH.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const MIGRATION = path.join(__dirname, '..', 'ref', 'migrations', '2026-10-12_phone_sph.sql');
const RS_MIGRATION = path.join(__dirname, '..', 'ref', 'migrations', '2026-11-16_phone_read_state.sql'); // comms-polish-2 B

maybe('S-PH phone reads on real MySQL', () => {
  const mysql = require('mysql2/promise');
  const mbx = require('../services/mailboxService');
  const phone = require('../services/phoneCommsService');
  const { makeWorld, SPH_SEED, SEARCH_SEED, REF_SEED, LINES, USERS, lineOf } = require('./helpers/phoneSPHWorld');

  let pool;
  let conn; // ONE connection for SET/PREPARE groups (multipleStatements)
  let W;
  let S;
  let X;
  let R;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const SEEDED_USERS = USERS.filter(u => u.user > 0).map(u => u.user);
  const FILLER_LINE = '2486213656'; // line 4 — engine-only volume for the plans, never compared

  beforeAll(async () => {
    const cfg = { ...TWIN.config, timezone: 'Z' };
    pool = mysql.createPool({ ...cfg, connectionLimit: 4 });
    pool.pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    conn = await mysql.createConnection({ ...cfg, multipleStatements: true });
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);

    jest.spyOn(console, 'log').mockImplementation(() => {});
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of ['phone_event_log', 'phone_lines', 'channel_grants', 'contact_phones']) await q(`DELETE FROM ${t}`);
    await q('DELETE FROM credentials WHERE id IN (1, 2)');
    await q("DELETE FROM case_relate WHERE case_relate_case_id LIKE 'CASE000%'");
    await q("DELETE FROM cases WHERE case_id LIKE 'CASE000%'");
    await q('DELETE FROM contacts WHERE contact_id IN (501, 502, 503, 504, 505, 506) OR contact_id >= 700000');
    await q('DELETE FROM log WHERE log_id >= 9001 AND log_id <= 9100'); // comms-polish-2 A4 seed
    await q(`DELETE FROM users WHERE user IN (${SEEDED_USERS.join(',')})`);
    await q("INSERT INTO credentials (id, name, type) VALUES (1, 'RC', 'oauth2'), (2, 'Quo', 'api_key')");
    for (const l of LINES) {
      await q(`INSERT INTO phone_lines (id, phone_number, display_name, provider, active, mms_capable, credential_id, provider_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [l.id, l.phone_number, l.display_name, l.provider, l.active, l.mms_capable, l.credential_id, l.provider_id]);
    }
    for (const x of USERS.filter(v => v.user > 0)) {
      await q(`INSERT INTO users (user, username, user_type, user_name, user_fname, user_lname, user_initials, user_auth, ringcentral, roles, default_phone)
               VALUES (?, ?, 1, ?, 'f', 'l', 'xx', ?, 0, ?, ?)`, [x.user, x.username, x.user_name, x.user_auth, x.roles, x.default_phone]);
    }
    // a DISABLED user whose default line exists: the seed must skip them
    await q(`INSERT INTO users (user, username, user_type, user_name, user_fname, user_lname, user_initials, user_auth, ringcentral, roles, default_phone)
             VALUES (8, 'gone', 1, 'Gone', 'f', 'l', 'xx', 'disabled', 0, 'staff', '2484179800')`);
    await q('SET FOREIGN_KEY_CHECKS = 1');
    // comms-polish-2 B: the read-state table exists for every read below (the
    // seed's baselines sit at MAX(id) = 0 here — no events yet — which reads as
    // "no row", the world's state); the B test re-applies it at the real MAX(id).
    await q('DROP TABLE IF EXISTS phone_read_state');
    await conn.query(fs.readFileSync(RS_MIGRATION, 'utf8'));
  });
  afterAll(async () => {
    if (conn) await conn.end();
    if (pool) {
      await q('DELETE FROM users WHERE user = 8').catch(() => {});
      await q('DELETE FROM log WHERE log_id >= 9001 AND log_id <= 9100').catch(() => {});
      await q("DELETE FROM case_relate WHERE case_relate_case_id LIKE 'CASE000%'").catch(() => {});
      await q("DELETE FROM cases WHERE case_id LIKE 'CASE000%'").catch(() => {});
      await pool.end();
    }
  });

  test('the migration applies TWICE: column + index once, the seed exactly Stuart→1, sb→2, Rena→3', async () => {
    // back to the pre-S-PH schema first, so run 1 is a real first apply
    const has = async (kind, name) => Number((await q(kind === 'col'
      ? "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'phone_event_log' AND COLUMN_NAME = ?"
      : "SELECT COUNT(*) AS n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'phone_event_log' AND INDEX_NAME = ?", [name]))[0].n);
    if (await has('idx', 'idx_phone_event_line')) await q('ALTER TABLE phone_event_log DROP INDEX idx_phone_event_line');
    if (await has('col', 'line_number')) await q('ALTER TABLE phone_event_log DROP COLUMN line_number');
    expect([await has('col', 'line_number'), await has('idx', 'idx_phone_event_line')]).toEqual([0, 0]);
    const sql = fs.readFileSync(MIGRATION, 'utf8');
    // The migration ran live on 2026-10-12, BEFORE access A2b moved the SU
    // off user_auth = 'su' (the fixture's user 6 is 'authorized' + the su
    // role since): model the apply-time row, or its seed takes the SU too.
    await q("UPDATE users SET user_auth = 'su' WHERE user = 6");
    await conn.query(sql);
    await conn.query(sql); // idempotence
    await q("UPDATE users SET user_auth = 'authorized' WHERE user = 6");
    const [col] = await q(`SELECT COLUMN_TYPE, EXTRA, GENERATION_EXPRESSION FROM information_schema.COLUMNS
                            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'phone_event_log' AND COLUMN_NAME = 'line_number'`);
    expect(col.EXTRA).toBe('VIRTUAL GENERATED');
    expect(col.COLUMN_TYPE).toBe('varchar(32)');
    expect(col.GENERATION_EXPRESSION).toMatch(/if\(\(`direction` = _utf8mb4\\?'incoming\\?'\),`to_number`,`from_number`\)/);
    const idx = await q(`SELECT SEQ_IN_INDEX, COLUMN_NAME FROM information_schema.STATISTICS
                          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'phone_event_log' AND INDEX_NAME = 'idx_phone_event_line' ORDER BY SEQ_IN_INDEX`);
    expect(idx.map(r => r.COLUMN_NAME)).toEqual(['line_number', 'processed_at']);
    const grants = await q(`SELECT user, channel_type, channel_id, can_read, can_send, can_manage, granted_by FROM channel_grants ORDER BY user`);
    expect(grants).toEqual([
      { user: 1, channel_type: 'phone_line', channel_id: 1, can_read: 1, can_send: 1, can_manage: 0, granted_by: 6 },
      { user: 5, channel_type: 'phone_line', channel_id: 2, can_read: 1, can_send: 1, can_manage: 0, granted_by: 6 },
      { user: 22, channel_type: 'phone_line', channel_id: 3, can_read: 1, can_send: 1, can_manage: 0, granted_by: 6 },
    ]);
    const [t] = await q(`SELECT TABLE_COMMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'channel_grants'`);
    expect(t.TABLE_COMMENT).toMatch(/phone_line rows since S-PH/);
    await q('DELETE FROM channel_grants'); // the comparisons below seed their own
  });

  test('seed both worlds; the generated column IS lineOf() on every row (NULL direction included)', async () => {
    W = makeWorld();
    S = SPH_SEED(W);
    for (const e of W.T.phone_event_log) {
      await q(`INSERT INTO phone_event_log (id, provider, provider_ref, event_type, direction, from_number, to_number, other_party, body, suppressed, log_id, raw_extra, processed_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [e.id, e.provider, e.provider_ref, e.event_type, e.direction, e.from_number, e.to_number, e.other_party, e.body, e.suppressed, e.log_id, e.raw_extra, e.processed_at]);
    }
    // contact_name is maintained by a trigger from first + last name
    const contact = (id, name) => q(`INSERT INTO contacts (contact_id, contact_kind, contact_type, contact_name, contact_lfm_name, contact_rname, contact_fname, contact_mname, contact_lname, contact_pname, contact_phone)
                                     VALUES (?, 'person', 'Client', ?, ?, ?, ?, '', ?, '', '')`, [id, name, name, name, name.split(' ')[0], name.split(' ').slice(1).join(' ')]);
    for (const c of W.T.contacts) await contact(c.contact_id, c.contact_name);
    for (const cp of W.T.contact_phones) {
      await q('INSERT INTO contact_phones (contact_id, phone, end_date, start_date) VALUES (?, ?, ?, NULL)', [cp.contact_id, cp.phone, cp.end_date]);
    }
    const rows = await q('SELECT id, line_number FROM phone_event_log ORDER BY id');
    expect(rows.map(r => [r.id, r.line_number])).toEqual(W.T.phone_event_log.map(e => [e.id, lineOf(e)]));
    // comms-polish-2 A4: firm-log rows for the case-tag probe — about a case
    // WITH a full docket, about a contact, about a case id with no cases row —
    // on the first three line-1 ↔ P1 items, in both worlds. The case row is
    // CASE0004 (the afterAll's LIKE 'CASE000%' cleans it); the search seed
    // below re-inserts every W.T.cases row, so the engine copy goes at the end
    // of the thread comparison and the world keeps its own.
    W.kase('CASE0004', { number: '26-70004', full: '26-70004-mbm' });
    await q('INSERT INTO cases (case_id, case_number, case_number_full) VALUES (?, ?, ?)', ['CASE0004', '26-70004', '26-70004-mbm']);
    const tags = [W.logRow({ about: { type: 'case', id: 'CASE0004' } }), W.logRow({ about: { type: 'contact', id: '501' } }), W.logRow({ about: { type: 'case', id: 'NOSUCH' } })];
    for (const l of W.T.log) {
      await q(`INSERT INTO log (log_id, log_type, log_date, log_link, log_link_type, log_link_id, log_about_type, log_about_id, log_by, log_data, log_message)
               VALUES (?, 'sms', UTC_TIMESTAMP(), 'contact', 'contact', '501', ?, ?, 6, '', '')`, [l.log_id, l.log_about_type, l.log_about_id]);
    }
    const picks = W.T.phone_event_log.filter(e => lineOf(e) === S.L1 && e.other_party === S.P1 && Number(e.suppressed) === 0).slice(0, 3);
    expect(picks).toHaveLength(3);
    picks.forEach((e, i) => { e.log_id = tags[i]; });
    for (const e of picks) await q('UPDATE phone_event_log SET log_id = ? WHERE id = ?', [e.log_id, e.id]);
  });

  test('ENGINE = WORLD: listReadable / listSendable / getAccess for SU, attorney, grantee, nobody', async () => {
    const g = [
      [1, 1, { can_read: 1, can_send: 1 }], [22, 3, { can_read: 1, can_send: 1 }], [22, 6, { can_send: 1 }], [22, 2, { can_manage: 1 }],
    ];
    for (const [user, line, f] of g) {
      W.grant(user, line, f);
      await q(`INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES (?, 'phone_line', ?, ?, ?, ?, 6)`,
        [user, line, f.can_read || 0, f.can_send || 0, f.can_manage || 0]);
    }
    for (const user of [6, 1, 22, 9, 7]) {
      expect([user, await mbx.listReadable(pool, user, 'phone_line')]).toEqual([user, await mbx.listReadable(W.db, user, 'phone_line')]);
      expect([user, await mbx.listSendable(pool, user, 'phone_line')]).toEqual([user, await mbx.listSendable(W.db, user, 'phone_line')]);
      for (const line of [1, 2, 3, 6]) {
        expect([user, line, await mbx.getAccess(pool, user, 'phone_line', line)]).toEqual([user, line, await mbx.getAccess(W.db, user, 'phone_line', line)]);
      }
    }
    for (const user of [6, 1, 22, 9, 7]) {
      for (const party of ['3135550001', '3135550002', '3135550004', '22395', '9999999999']) {
        expect([user, party, await phone.firstSeen(pool, user, party)]).toEqual([user, party, await phone.firstSeen(W.db, user, party)]);
      }
    }
    for (const from of ['2485592400', '(248) 965-5355', '2484179800', '2480009999', 'x']) {
      for (const user of [6, 1, 22, 9]) {
        expect([from, user, await phone.staffSendGate(pool, user, from)]).toEqual([from, user, await phone.staffSendGate(W.db, user, from)]);
      }
    }
  });

  test('ENGINE = WORLD: conversations, one conversation, calls — every page', async () => {
    const lines = { 1: S.L1, 3: S.L3, 6: S.L6 };
    const pages = async (fn, db, ...args) => {
      const out = [];
      let cursor;
      for (let i = 0; i < 10; i++) {
        const r = await fn(db, ...args, { limit: 2, cursor });
        out.push(r);
        if (!r.next_cursor) break;
        cursor = r.next_cursor;
      }
      return out;
    };
    // ?kind=sms (the Texts view): the same walk, texts only
    const sms = (fn) => (db, ...a) => fn(db, ...a.slice(0, -1), { ...a[a.length - 1], kind: 'sms' });
    for (const [id, num] of Object.entries(lines)) {
      const line = { id: Number(id), phone_number: num };
      expect([id, 'convos', await pages(phone.listConversations, pool, line)]).toEqual([id, 'convos', await pages(phone.listConversations, W.db, line)]);
      expect([id, 'texts', await pages(sms(phone.listConversations), pool, line)]).toEqual([id, 'texts', await pages(sms(phone.listConversations), W.db, line)]);
      expect([id, 'calls', await pages(phone.listCalls, pool, line)]).toEqual([id, 'calls', await pages(phone.listCalls, W.db, line)]);
      for (const party of [S.P1, S.P2, S.P3, S.P4, '22395', S.L1, S.L3]) {
        expect([id, party, await pages(phone.listMessages, pool, line, party)]).toEqual([id, party, await pages(phone.listMessages, W.db, line, party)]);
      }
    }
    // All numbers: every readable line at once, per user (SU, attorney, grantee, nobody)
    for (const user of [6, 1, 22, 9]) {
      expect([user, 'all-convos', await pages(phone.listAllConversations, pool, user)]).toEqual([user, 'all-convos', await pages(phone.listAllConversations, W.db, user)]);
      expect([user, 'all-texts', await pages(sms(phone.listAllConversations), pool, user)]).toEqual([user, 'all-texts', await pages(sms(phone.listAllConversations), W.db, user)]);
      expect([user, 'all-calls', await pages(phone.listAllCalls, pool, user)]).toEqual([user, 'all-calls', await pages(phone.listAllCalls, W.db, user)]);
      for (const party of [S.P1, S.P2, S.P3, S.P4, '22395', S.L1, S.L3]) {
        expect([user, party, await pages(phone.listAllMessages, pool, user, party)]).toEqual([user, party, await pages(phone.listAllMessages, W.db, user, party)]);
      }
    }
    // the A4 tags came through on both sides (not two empty answers agreeing)
    {
      const t = await phone.listMessages(pool, { id: 1, phone_number: S.L1 }, S.P1, {});
      const tagged = t.messages.filter(m => m.log_id != null).map(m => [m.log_id, m.case]);
      expect(tagged).toEqual([[9001, { case_id: 'CASE0004', case_number: '26-70004-mbm' }], [9002, null], [9003, { case_id: 'NOSUCH', case_number: null }]]);
      await q("DELETE FROM cases WHERE case_id = 'CASE0004'"); // the search seed re-inserts W.T.cases
    }
    const all = await phone.listAllConversations(pool, 6, {});
    expect(all.conversations.map(c => [c.other_party, c.count, c.line_ids])).toEqual([[S.P4, 1, [6]], [S.P1, 4, [1, 6]], [S.P2, 3, [1, 6]], ['22395', 1, [1]]]);
    // spot-check the engine's own answers (the world could be wrong in step)
    const c1 = await phone.listConversations(pool, { id: 1, phone_number: S.L1 }, {});
    expect(c1.conversations.map(c => [c.other_party, c.count])).toEqual([[S.P1, 3], ['22395', 1], [S.L3, 1], [S.P2, 2]]);
    // a line with no texts at all: every conversation is calls, `last` a call
    const c6 = await phone.listConversations(pool, { id: 6, phone_number: S.L6 }, {});
    expect(c6.conversations.map(c => [c.other_party, c.count, c.last.kind])).toEqual([[S.P4, 1, 'call'], [S.P2, 1, 'call'], [S.P1, 1, 'call']]);
    expect(c6.conversations[2].last).toMatchObject({ id: 10, missed: true, duration_s: 30 });
    expect(c1.conversations[0].contact).toEqual({ contact_id: 501, name: 'Pat One' });
    expect(c1.conversations.find(c => c.other_party === S.P2).contact).toBeNull();
    // one conversation = its texts AND its calls (the call's fields from raw_extra)
    const t2 = await phone.listMessages(pool, { id: 1, phone_number: S.L1 }, S.P2, {});
    expect(t2.messages.map(m => [m.id, m.kind])).toEqual([[3, 'call'], [4, 'sms']]);
    expect(t2.messages[0]).toMatchObject({ duration_s: 85, status: 'completed', unanswered: false, missed: false });
    const t6 = await phone.listMessages(pool, { id: 6, phone_number: S.L6 }, S.P1, {});
    expect(t6.messages).toEqual([expect.objectContaining({ id: 10, kind: 'call', missed: true, duration_s: 30 })]);
  });

  // ── search (slice PS) ──────────────────────────────────────────────────────
  // Mutation-checked HERE: SEARCH_SQL without its parentheses (the OR escapes
  // the line filter → another line's rows) → engine = world + the scope rows;
  // the matchers' case_relate_type list / EXISTS line filter → engine = world.
  test('ENGINE = WORLD: ?q= on all four lists — every matcher, every user, every page', async () => {
    const before = { ev: W.T.phone_event_log.length, cp: W.T.contact_phones.length, c: W.T.contacts.length };
    X = SEARCH_SEED(W, S);
    for (const e of W.T.phone_event_log.slice(before.ev)) {
      await q(`INSERT INTO phone_event_log (id, provider, provider_ref, event_type, direction, from_number, to_number, other_party, body, suppressed, log_id, raw_extra, processed_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [e.id, e.provider, e.provider_ref, e.event_type, e.direction, e.from_number, e.to_number, e.other_party, e.body, e.suppressed, e.log_id, e.raw_extra, e.processed_at]);
    }
    for (const c of W.T.contacts.slice(before.c)) {
      const [first, ...rest] = c.contact_name.split(' ');
      await q(`INSERT INTO contacts (contact_id, contact_kind, contact_type, contact_name, contact_lfm_name, contact_rname, contact_fname, contact_mname, contact_lname, contact_pname, contact_phone)
               VALUES (?, 'person', 'Client', ?, ?, ?, ?, '', ?, '', '')`, [c.contact_id, c.contact_name, c.contact_name, c.contact_name, first, rest.join(' ')]);
    }
    for (const cp of W.T.contact_phones.slice(before.cp)) {
      await q('INSERT INTO contact_phones (contact_id, phone, end_date, start_date) VALUES (?, ?, ?, NULL)', [cp.contact_id, cp.phone, cp.end_date]);
    }
    for (const cs of W.T.cases) {
      await q('INSERT INTO cases (case_id, case_number, case_number_full, case_caption) VALUES (?, ?, ?, ?)', [cs.case_id, cs.case_number, cs.case_number_full, cs.case_caption]);
    }
    for (const cr of W.T.case_relate) {
      await q('INSERT INTO case_relate (case_relate_case_id, case_relate_client_id, case_relate_type) VALUES (?, ?, ?)', [cr.case_relate_case_id, cr.case_relate_client_id, cr.case_relate_type]);
    }
    // the trigger-maintained name is the one the world searches
    expect((await q('SELECT contact_id, contact_name FROM contacts WHERE contact_id BETWEEN 501 AND 506 ORDER BY contact_id')).map(r => [r.contact_id, r.contact_name]))
      .toEqual(W.T.contacts.map(c => [c.contact_id, c.contact_name]));

    const pages = async (fn, db, ...args) => {
      const out = [];
      let cursor;
      for (let i = 0; i < 10; i++) {
        const r = await fn(db, ...args.slice(0, -1), { ...args[args.length - 1], limit: 2, cursor });
        out.push(r);
        if (!r.next_cursor) break;
        cursor = r.next_cursor;
      }
      return out;
    };
    const QS = ['2026702603', '(202) 670-2603', '202-670-2603', '202.670.2603', '+1 202 670 2603', '+12026702603', '12026702603', '670-2603', '2603',
      'smith', 'Old Owner', '%_', '50%', 'pat', 'PAT', '24-41234', '24-55555', 'bk-412', 'Rena Pal', '555', 'a', 'zq', '22395'];
    for (const qq of QS) {
      for (const [id, num] of [[1, S.L1], [3, S.L3], [6, S.L6]]) {
        const line = { id, phone_number: num };
        for (const kind of [undefined, 'sms']) {
          expect([qq, id, kind, await pages(phone.listConversations, pool, line, { q: qq, kind })])
            .toEqual([qq, id, kind, await pages(phone.listConversations, W.db, line, { q: qq, kind })]);
        }
        expect([qq, id, 'calls', await pages(phone.listCalls, pool, line, { q: qq })]).toEqual([qq, id, 'calls', await pages(phone.listCalls, W.db, line, { q: qq })]);
      }
      for (const user of [6, 1, 22, 9]) {
        expect([qq, user, await pages(phone.listAllConversations, pool, user, { q: qq })]).toEqual([qq, user, await pages(phone.listAllConversations, W.db, user, { q: qq })]);
        expect([qq, user, 'calls', await pages(phone.listAllCalls, pool, user, { q: qq })]).toEqual([qq, user, 'calls', await pages(phone.listAllCalls, W.db, user, { q: qq })]);
      }
    }
    // the engine's own answers (the world could be wrong in step)
    const byOf = (r) => r.conversations.map(c => [c.other_party, c.matched_by]);
    expect(byOf(await phone.listAllConversations(pool, 6, { q: 'pat' }))).toEqual([[X.P7, ['contact']], [S.P4, ['case']], [S.P1, ['contact', 'case']]]);
    expect(byOf(await phone.listAllConversations(pool, 6, { q: '%_' }))).toEqual([[X.P5, ['contact']]]);
    expect(byOf(await phone.listAllConversations(pool, 6, { q: '+1 (202) 670-2603' }))).toEqual([[X.NUM, ['number']]]);
    expect((await phone.listAllConversations(pool, 6, { q: '24-41234' })).conversations.find(c => c.other_party === S.P1).matched_cases)
      .toEqual([{ case_id: 'CASE0001', number: '2:24-bk-41234', caption: 'In re Pat One' }]);
    // scope: Rena (line 3 + a send-only line 6) sees her line's text with P6, not line 6's
    expect((await phone.listAllConversations(pool, 22, { q: 'Rena Pal' })).conversations.map(c => [c.other_party, c.count, c.line_ids, c.matched_by]))
      .toEqual([[X.P6, 1, [3], ['contact']]]);
    expect((await phone.listConversations(pool, { id: 3, phone_number: S.L3 }, { q: 'Rena Pal' })).conversations.map(c => [c.other_party, c.count])).toEqual([[X.P6, 1]]);
    expect(byOf(await phone.listAllConversations(pool, 22, { q: 'pat' }))).toEqual([]);
    expect((await phone.listAllCalls(pool, 22, { q: '2603' })).calls).toEqual([]);
    expect(byOf(await phone.listConversations(pool, { id: 1, phone_number: S.L1 }, { q: 'Rena Pal' }))).toEqual([]);
  });

  // ── the ref matcher (bubble reference numbers, 2026-10-15) ────────────────
  // Mutation-checked HERE (the world matches statement TEXT): REF_MATCH_SQL
  // without its line filter / its suppressed = 0 → engine = world + the scope
  // rows; SEARCH_SQL's `OR id = ?` outside the parentheses → the call rows.
  test('ENGINE = WORLD: the ref matcher on all four lists — every user, both conversation kinds; scope and suppression on the engine', async () => {
    const before = W.T.phone_event_log.length;
    R = REF_SEED(W, S);
    for (const e of W.T.phone_event_log.slice(before)) {
      await q(`INSERT INTO phone_event_log (id, provider, provider_ref, event_type, direction, from_number, to_number, other_party, body, suppressed, log_id, raw_extra, processed_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [e.id, e.provider, e.provider_ref, e.event_type, e.direction, e.from_number, e.to_number, e.other_party, e.body, e.suppressed, e.log_id, e.raw_extra, e.processed_at]);
    }
    const QS = ['#3', '#4', '# 4', '#5', '#7', '#8', '#15', '#17', '#19', `#${R.SUPP_CALL}`, `#${R.REF_ID}`, '702', '4', '13', '#99999', '#4294967296'];
    for (const qq of QS) {
      for (const [id, num] of [[1, S.L1], [3, S.L3], [6, S.L6]]) {
        const line = { id, phone_number: num };
        for (const kind of [undefined, 'sms']) {
          expect([qq, id, kind, await phone.listConversations(pool, line, { q: qq, kind })]).toEqual([qq, id, kind, await phone.listConversations(W.db, line, { q: qq, kind })]);
        }
        expect([qq, id, 'calls', await phone.listCalls(pool, line, { q: qq })]).toEqual([qq, id, 'calls', await phone.listCalls(W.db, line, { q: qq })]);
      }
      for (const user of [6, 1, 22, 9]) {
        for (const kind of [undefined, 'sms']) {
          expect([qq, user, kind, await phone.listAllConversations(pool, user, { q: qq, kind })]).toEqual([qq, user, kind, await phone.listAllConversations(W.db, user, { q: qq, kind })]);
        }
        expect([qq, user, 'calls', await phone.listAllCalls(pool, user, { q: qq })]).toEqual([qq, user, 'calls', await phone.listAllCalls(W.db, user, { q: qq })]);
      }
    }
    // the engine's own answers (the world could be wrong in step)
    const L1 = { id: 1, phone_number: S.L1 };
    const one = await phone.listConversations(pool, L1, { q: '#4' });
    expect([one.conversations.map(c => [c.other_party, c.count, c.matched_by]), one.search.ref]).toEqual([[[S.P2, 2, ['ref']]], { id: 4, kind: 'sms', other_party: S.P2, line_id: 1 }]);
    expect((await phone.listConversations(pool, L1, { q: '702' })).conversations.map(c => [c.other_party, c.matched_by]))
      .toEqual([[R.REF_PARTY, ['ref']], [X.NUM, ['number']]]);
    expect((await phone.listAllCalls(pool, 6, { q: '#3' })).calls.map(c => [c.id, c.matched_by])).toEqual([[3, ['ref']]]);
    expect((await phone.listCalls(pool, L1, { q: '#15' })).calls.map(c => [c.id, c.other_party, c.matched_by])).toEqual([[15, null, ['ref']]]);
    // scope: Rena (line 3 + a send-only line 6) — line 1's #4 and line 6's #20 are nothing, her #19 is hers
    const rena = async (qq) => phone.listAllConversations(pool, 22, { q: qq });
    expect([(await rena('#4')).conversations, (await rena('#4')).search]).toEqual([[], { q: '#4', too_short: false, capped: [] }]);
    expect((await rena('#20')).search.ref).toBeUndefined();
    expect((await rena('#19')).search.ref).toEqual({ id: 19, kind: 'sms', other_party: X.P6, line_id: 3 });
    // suppressed: nothing, anywhere
    expect((await phone.listConversations(pool, L1, { q: '#5' })).conversations).toEqual([]);
    expect((await phone.listAllCalls(pool, 6, { q: `#${R.SUPP_CALL}` })).calls).toEqual([]);
  });

  test('plans: the per-line walks use idx_phone_event_line (backward, no filesort); the contact probe uses uk_phone_active', async () => {
    // engine-only volume on line 4 + orphans so the optimizer sees a realistic table
    const filler = [];
    for (let i = 0; i < 4000; i++) {
      const incoming = i % 2 === 0;
      const party = `31399${String(i % 300).padStart(5, '0')}`;
      // ~40% on line 4, the rest on ten other numbers (live: the biggest line holds ~48% of rows)
      const line = i % 5 < 2 ? FILLER_LINE : `73446633${String(i % 10).padStart(2, '0')}`;
      filler.push(['quo', `f${i}`, i % 3 ? 'sms' : 'call', incoming ? 'incoming' : 'outgoing', incoming ? party : line, incoming ? line : party, party,
        'filler', 0, new Date(Date.parse('2026-06-01T00:00:00Z') + i * 60_000)]);
    }
    await q('INSERT INTO phone_event_log (provider, provider_ref, event_type, direction, from_number, to_number, other_party, body, suppressed, processed_at) VALUES ?', [filler]);
    const cps = [];
    for (let i = 0; i < 1500; i++) cps.push([900000 + i, `248777${String(i).padStart(4, '0')}`]);
    await q(`INSERT INTO contacts (contact_id, contact_kind, contact_type, contact_name, contact_lfm_name, contact_rname, contact_fname, contact_mname, contact_lname, contact_pname, contact_phone) VALUES ?`,
      [cps.map(([id]) => [id, 'person', 'Client', `Filler ${id}`, `Filler ${id}`, `Filler ${id}`, 'f', '', 'l', '', ''])]);
    await q('INSERT INTO contact_phones (contact_id, phone) VALUES ?', [cps]);
    await q('ANALYZE TABLE phone_event_log, contact_phones');

    // EXPLAIN the EXACT statements the service issues (recorded, not retyped).
    const recorded = [];
    const rec = { query: (sql, p) => { recorded.push([sql, p]); return pool.query(sql, p); } };
    const plansOf = async (fn) => {
      recorded.length = 0;
      await fn();
      const out = [];
      for (const [sql, p] of recorded) {
        const rows = await q(`EXPLAIN ${sql}`, p);
        out.push({ sql: sql.replace(/\s+/g, ' ').trim(), plan: rows[0] });
      }
      return out;
    };
    const line4 = { id: 4, phone_number: FILLER_LINE };
    const mid = phone.cursorOf({ processed_at: new Date('2026-06-02T09:00:00Z'), id: 2500 });
    const late = phone.cursorOf({ processed_at: new Date('2026-07-01T00:00:00Z'), id: 999999 }); // past every row — the case the optimizer got wrong unforced
    for (const cursor of [undefined, mid, late]) {
      const [walk] = await plansOf(() => phone.listCalls(rec, line4, { cursor }));
      expect([cursor, walk.plan.key, walk.plan.Extra.includes('filesort')]).toEqual([cursor, 'idx_phone_event_line', false]);
      expect(walk.plan.Extra).toMatch(/Backward index scan/);
    }
    const convo = await plansOf(() => phone.listConversations(rec, line4, {}));
    expect(convo[0].sql).toMatch(/^SELECT other_party, MAX\(id\)/);
    expect(convo[0].plan.key).toBe('idx_phone_event_line');
    expect(convo[1].sql).toMatch(/WHERE id IN \(\?\)$/);
    expect(convo[1].plan.key).toBe('PRIMARY');
    const contactProbe = convo.find((x) => /contact_phones/.test(x.sql));
    expect(contactProbe.plan.key).toBe('uk_phone_active');
    const [one] = await plansOf(() => phone.listMessages(rec, line4, '3139900001', {}));
    expect(['idx_phone_event_other_party', 'idx_phone_event_line']).toContain(one.plan.key);
    expect(one.plan.type).not.toBe('ALL');
    // the contact probe on a page of filler numbers (the uk_phone_active range)
    const [cp] = await plansOf(() => phone.contactsFor(rec, ['2487770001', '2487770002', '2487770003']));
    expect(cp.plan.key).toBe('uk_phone_active');
    const [size] = await q(`SELECT stat_value * @@innodb_page_size AS bytes FROM mysql.innodb_index_stats
                             WHERE database_name = DATABASE() AND table_name = 'phone_event_log' AND index_name = 'idx_phone_event_line' AND stat_name = 'size'`);
    expect(Number(size.bytes)).toBeLessThan(2 * 1024 * 1024);
  });

  test('plans (search): the per-line walk stays on idx_phone_event_line; the matchers reach the log and the relations through indexes; a name matcher caps', async () => {
    // engine-only: 250 contacts on the filler parties (120 of them on line 4, 3139900000-…)
    const cappers = [];
    for (let i = 0; i < 250; i++) cappers.push([700000 + i, `31399${String(i).padStart(5, '0')}`]);
    await q(`INSERT INTO contacts (contact_id, contact_kind, contact_type, contact_name, contact_lfm_name, contact_rname, contact_fname, contact_mname, contact_lname, contact_pname, contact_phone) VALUES ?`,
      [cappers.map(([id], i) => [id, 'person', 'Client', `Capper ${i}`, 'x', 'x', 'Capper', '', String(i), '', ''])]);
    await q('INSERT INTO contact_phones (contact_id, phone) VALUES ?', [cappers]);
    await q('ANALYZE TABLE phone_event_log, contact_phones, contacts, cases, case_relate');
    const recorded = [];
    const rec = { query: (sql, p) => { recorded.push([sql, p]); return pool.query(sql, p); } };
    const explain = async (fn) => {
      recorded.length = 0;
      const out = await fn();
      const plans = [];
      for (const [sql, p] of recorded) plans.push({ sql: sql.replace(/\s+/g, ' ').trim(), rows: await q(`EXPLAIN ${sql}`, p) });
      return { out, plans };
    };
    const line4 = { id: 4, phone_number: FILLER_LINE };
    const noFullDependent = (rows) => rows.every(r => !(/DEPENDENT/.test(r.select_type) && r.type === 'ALL'));
    for (const [qq, fn] of [
      ['Capper', () => phone.listConversations(rec, line4, { q: 'Capper' })],
      ['3139900', () => phone.listConversations(rec, line4, { q: '3139900', kind: 'sms' })],
      ['Capper', () => phone.listCalls(rec, line4, { q: 'Capper' })],
    ]) {
      const { out, plans } = await explain(fn);
      expect((out.conversations || out.calls).length).toBeGreaterThan(0);
      const walk = plans.find(x => x.sql.includes('other_party LIKE ? OR other_party IN (?)'));
      expect([qq, walk.rows[0].key, walk.rows[0].type]).toEqual([qq, 'idx_phone_event_line', 'ref']);
      const contact = plans.find(x => /contact_name LIKE/.test(x.sql));
      const kase = plans.find(x => /case_caption LIKE/.test(x.sql));
      for (const m of [contact, kase]) expect(noFullDependent(m.rows)).toBe(true);
      const tbl = (m, t) => m.rows.find(r => r.table === t);
      expect(['uk_phone_active', 'idx_contact_active']).toContain(tbl(contact, 'cp').key);
      expect(['idx_phone_event_line', 'idx_phone_event_other_party']).toContain(tbl(contact, 'e').key);
      expect(tbl(kase, 'cr').key).toBe('uc_case_relate_unique');
      expect(tbl(kase, 'cp').key).toBe('idx_contact_active');
      expect(tbl(kase, 'e').key).toBe('idx_phone_event_other_party');
    }
    // the cap (SEARCH_PARTY_CAP = 200): 120 Cappers on line 4 → under it; all 250 on line 4 → capped
    expect((await phone.listConversations(pool, line4, { q: 'Capper' })).search).toEqual({ q: 'Capper', too_short: false, capped: [] });
    const more = [];
    for (let i = 0; i < 250; i++) more.push(['quo', `cap${i}`, 'sms', 'incoming', `31399${String(i).padStart(5, '0')}`, FILLER_LINE, `31399${String(i).padStart(5, '0')}`, 'cap', 0, new Date(Date.parse('2026-07-01T00:00:00Z') + i * 1000)]);
    await q('INSERT INTO phone_event_log (provider, provider_ref, event_type, direction, from_number, to_number, other_party, body, suppressed, processed_at) VALUES ?', [more]);
    const capped = await phone.listConversations(pool, line4, { q: 'Capper', limit: 100 });
    expect(capped.search).toEqual({ q: 'Capper', too_short: false, capped: ['contact'] });
    expect(capped.conversations).toHaveLength(100);
    expect(capped.conversations.every(c => /^Capper /.test(c.contact.name) && c.matched_by.includes('contact'))).toBe(true);
  });

  test('plans (ref): the lookup is one PRIMARY-key const read; the walks are the search walks (per-line idx_phone_event_line; merged call log no worse)', async () => {
    const recorded = [];
    const rec = { query: (sql, p) => { recorded.push([sql, p]); return pool.query(sql, p); } };
    const explain = async (fn) => {
      recorded.length = 0;
      const out = await fn();
      const plans = [];
      for (const [sql, p] of recorded) plans.push({ sql: sql.replace(/\s+/g, ' ').trim(), rows: await q(`EXPLAIN ${sql}`, p) });
      return { out, plans };
    };
    const line4 = { id: 4, phone_number: FILLER_LINE };
    const [{ id: call4 }] = await q("SELECT MIN(id) AS id FROM phone_event_log WHERE line_number = ? AND event_type = 'call'", [FILLER_LINE]);
    const [{ id: text4 }] = await q("SELECT MIN(id) AS id FROM phone_event_log WHERE line_number = ? AND event_type = 'sms'", [FILLER_LINE]);
    // each read with a ref vs the same read with a PS number search (the cost note's baseline)
    for (const [label, fn] of [
      ['convos', (qq) => phone.listConversations(rec, line4, { q: qq })],
      ['calls', (qq) => phone.listCalls(rec, line4, { q: qq })],
      ['all-calls', (qq) => phone.listAllCalls(rec, 6, { q: qq })],
      ['all-convos', (qq) => phone.listAllConversations(rec, 6, { q: qq })],
    ]) {
      const want = label.endsWith('calls') ? call4 : text4;
      const { out, plans } = await explain(() => fn(`#${want}`));
      expect([label, out.search.ref && out.search.ref.id]).toEqual([label, want]);
      const ref = plans.find(x => /^SELECT e\.id, e\.event_type/.test(x.sql));
      const e = ref.rows.find(r => r.table === 'e');
      expect([label, e.type, e.key]).toEqual([label, 'const', 'PRIMARY']);
      const walkOf = (ps) => { const w = ps.find(x => x.sql.includes('OR id = ?')).rows[0]; return [w.key, w.type]; };
      const base = await explain(() => fn('3139900'));
      expect([label, walkOf(plans)]).toEqual([label, walkOf(base.plans)]);
      if (!label.startsWith('all')) expect([label, walkOf(plans)]).toEqual([label, ['idx_phone_event_line', 'ref']]);
    }
  });
  test('comms-polish-2 B: phone_read_state migration TWICE; ENGINE = WORLD on unread flags, counts and the writes; the counts walk uses idx_phone_event_line', async () => {
    const RS = fs.readFileSync(RS_MIGRATION, 'utf8');
    const lines = W.T.phone_lines.map(l => l.phone_number);
    // the plan first, while the filler line's volume is still there: the counts walk is one idx_phone_event_line range over the lines
    {
      const recorded = [];
      const rec = { query: (sql, p) => { recorded.push([sql, p]); return pool.query(sql, p); } };
      await phone.unreadCounts(rec, lines);
      const walk = recorded.find(([sql]) => /FORCE INDEX \(idx_phone_event_line\)/.test(sql));
      expect(walk).toBeTruthy();
      const plan = await q(`EXPLAIN ${walk[0]}`, walk[1]);
      expect([plan[0].key, plan[0].type]).toEqual(['idx_phone_event_line', 'range']);
    }
    // the filler rows are engine-only (never in the world): out before any comparison; then the migration at the REAL MAX(id)
    await q('DELETE FROM phone_event_log WHERE id NOT IN (?)', [W.T.phone_event_log.map(e => e.id)]);   // every engine-only row (the plan tests' volume)
    await q('DROP TABLE IF EXISTS phone_read_state');
    const [{ max_id }] = await q('SELECT COALESCE(MAX(id), 0) AS max_id FROM phone_event_log');
    expect(Number(max_id)).toBe(Math.max(...W.T.phone_event_log.map(e => e.id)));
    await conn.query(RS);
    const baselines = () => q("SELECT user, read_through_id FROM phone_read_state WHERE line_number = '*' AND other_party = '*' ORDER BY user");
    const b1 = await baselines();
    await conn.query(RS); // idempotent: no second row, no baseline moved
    expect(await baselines()).toEqual(b1);
    const authorized = USERS.filter(u => u.user > 0 && u.user_auth === 'authorized').map(u => u.user).sort((a, b) => a - b);
    expect(b1.map(r => r.user)).toEqual(authorized);                 // user 8 (disabled) and 0 left out
    expect([...new Set(b1.map(r => Number(r.read_through_id)))]).toEqual([Number(max_id)]);
    expect(Number((await q("SELECT COUNT(*) AS n FROM phone_read_state WHERE user = 8"))[0].n)).toBe(0);
    // the world mirrors the seed
    W.T.phone_read_state = b1.map(r => ({ user: Number(r.user), line_number: '*', other_party: '*', read_through_id: Number(r.read_through_id), read_at: new Date() }));
    // those are the people's own; the shared one is what scripts/phoneSharedReadBackfill.js makes of them
    expect((await phone.unreadCounts(pool, lines)).byLine.size).toBeGreaterThan(0);
    await q("INSERT INTO phone_read_state VALUES (-1, '*', '*', ?, UTC_TIMESTAMP())", [Number(max_id)]);
    W.T.phone_read_state.push({ user: -1, line_number: '*', other_party: '*', read_through_id: Number(max_id), read_at: new Date() });

    const L = [{ id: 1, phone_number: S.L1 }, { id: 3, phone_number: S.L3 }, { id: 6, phone_number: S.L6 }];
    const users = [6, 1, 22];
    const cmp = async (label, fn) => expect([label, await fn(pool)]).toEqual([label, await fn(W.db)]);
    const sweep = async (label) => {
      for (const u of users) {
        await cmp(`${label} counts u${u}`, (db) => phone.unreadCounts(db, lines).then(r => [[...r.byLine.entries()].sort(), r.distinct]));
        for (const ln of L) await cmp(`${label} convos u${u} l${ln.id}`, (db) => phone.listConversations(db, ln, {}, { withUnread: true }).then(r => r.conversations.map(c => [c.other_party, c.unread])));
        await cmp(`${label} all u${u}`, (db) => phone.listAllConversations(db, u, {}).then(r => r.conversations.map(c => [c.other_party, c.unread])));
      }
    };
    await sweep('baseline');                                          // everything read: the baseline is MAX(id)
    expect((await phone.unreadCounts(pool, lines)).byLine.size).toBe(0);
    // new activity, inserted on both sides
    const ins = async (id) => {
      const e = W.T.phone_event_log.find(x => x.id === id);
      await q(`INSERT INTO phone_event_log (id, provider, provider_ref, event_type, direction, from_number, to_number, other_party, body, suppressed, log_id, raw_extra, processed_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [e.id, e.provider, e.provider_ref, e.event_type, e.direction, e.from_number, e.to_number, e.other_party, e.body, e.suppressed, e.log_id, e.raw_extra, e.processed_at]);
      return id;
    };
    // ids ABOVE the baseline, as production's AUTO_INCREMENT gives them (the world's own counter trails the seeds' explicit ids)
    let nextId = Number(max_id);
    const fresh = (id) => { expect(id).toBe(nextId); return ins(id); };
    await fresh(W.sms(S.L1, S.P1, 'incoming', { body: 'B: new', id: ++nextId }));                                                       // unread-making
    await fresh(W.call(S.L6, S.P2, 'incoming', { id: ++nextId, raw_extra: JSON.stringify({ line: S.L6, provider_status: 'No-Answer' }) })); // missed (mixed case)
    await fresh(W.call(S.L3, S.L1, 'incoming', { id: ++nextId }));                                                                        // answered: not unread-making
    await fresh(W.sms(S.L1, '22395', 'outgoing', { body: 'ours', id: ++nextId }));                                                   // ours: never
    await fresh(W.sms(S.L6, S.P4, 'incoming', { body: 'B: suppressed', suppressed: 1, id: ++nextId }));                              // suppressed: never
    await sweep('new activity');
    const c6 = await phone.unreadCounts(pool, lines);
    expect([[...c6.byLine.entries()].sort(), c6.distinct]).toEqual([[[S.L6, 1], [S.L1, 1]], 2]);   // string order: 2484… before 2485…
    // the writes, compared, then everything again
    await cmp('read P1 on L1 (u6)', (db) => phone.setConversationRead(db, 6, [S.L1], S.P1, true));
    await cmp('unread 22395 on L1 (u6, by hand — its row at 0 beats the baseline)', (db) => phone.setConversationRead(db, 6, [S.L1], '22395', false));
    await cmp('read P2 everywhere (u1)', (db) => phone.setConversationRead(db, 1, lines, S.P2, true));
    await sweep('after marks');
    expect((await phone.listConversations(pool, L[0], {}, { withUnread: true })).conversations.find(c => c.other_party === '22395').unread).toBe(true);
    await cmp('all read L6 (u6)', (db) => phone.setLinesRead(db, 6, [S.L6]));
    await cmp('all read every line (u22)', (db) => phone.setLinesRead(db, 22, lines));
    await sweep('after sweeps');
    expect((await phone.unreadCounts(pool, lines)).byLine.size).toBe(0);
    // the rows themselves agree (read_at aside)
    const pick = (r) => [Number(r.user), String(r.line_number), String(r.other_party), Number(r.read_through_id)];
    const sortRows = (a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b));
    expect((await q('SELECT user, line_number, other_party, read_through_id FROM phone_read_state')).map(pick).sort(sortRows))
      .toEqual(W.T.phone_read_state.map(pick).sort(sortRows));
    await q('DROP TABLE phone_read_state');
  });
});
