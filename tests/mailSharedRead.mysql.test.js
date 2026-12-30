// tests/mailSharedRead.mysql.test.js
//
/**
 * Migadu-native E3a on a real MySQL 8.4: mail read state is SHARED
 * (lib/mailReadState.js, services/mailbox/mailReadService.js "READ STATE").
 *   - one person opens a message: read for another on every surface that decides
 *     unread; another marks it unread: unread for the first; every person's own
 *     row stays; "Read by" follows the newest of them;
 *   - somebody with no access changes nothing;
 *   - two people opening the same new mail at once: no error, each message
 *     counted once, both of their own rows there;
 *   - the shared row and the person's own row are written together or not at all;
 *   - the plans: the shared row is an eq_ref probe, "Read by" a probe by message;
 *   - the sender's Sent copy is born read, the arrived one is not; sent as an
 *     alias, reading its parent is enough;
 *   - scripts/mailSharedReadBackfill.js: 0, 1 and 2 personal rows, a rerun, the
 *     second run with --since, a message marked unread in between, and that the
 *     statements the code before E3a ran do not see its rows; a --since in the
 *     future is refused; the count of arrived copies of the sender's own mail;
 *   - scripts/mailSharedReadComments.js: comments only, a rerun, an unknown one.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — THE ENGINE HALF IS SKIPPED OTHERWISE ───────
 * tests/helpers/twinUrl.js judges the URL. The suite builds the tables it
 * touches from ref/database.sql and DROPS them first: give it a database of its
 * own, never one a suite that loads the whole dump uses.
 *
 *   mysql -uroot -e "CREATE DATABASE e3a_twin_test CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci"
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/e3a_twin_test npx jest --runInBand tests/mailSharedRead.mysql.test.js
 */
'use strict';

process.env.EMAIL_DOMAINS = 'firm.test';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { checkTwinUrl } = require('./helpers/twinUrl');
const { schemaFor } = require('./helpers/commsArchiveSchema');
const { SHARED_READER } = require('../lib/mailReadState');
const backfill = require('../scripts/mailSharedReadBackfill');
const comments = require('../scripts/mailSharedReadComments');
const migrating = require('../services/platform/migrateTenants');

const ROOT = path.join(__dirname, '..');
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[mailSharedRead.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the gated half is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['users', 'mailboxes', 'channel_grants', 'mail_messages', 'mail_read_state', 'inbox_views', 'log', 'cases', 'mail_sends', 'mail_image_senders',
  'email_ingest_executions', 'email_ingest_sources', 'email_log', 'app_settings', 'contacts', 'contact_emails', 'contact_phones', 'phone_lines', 'phone_event_log'];

// twin: db-free — runs with no URL; it builds no connection
describe('the two scripts, without a database', () => {
  test('the shared reader is -1, which no account has (users.user is counted up from 1)', () => {
    expect(SHARED_READER).toBe(-1);
    expect(backfill.SHARED_READER).toBe(SHARED_READER);   // spelled out there: the script loads no app module
  });
  test('the backfill\'s arguments: nothing, --apply, --since <time>; anything else is refused', () => {
    expect(backfill.parseArgs([])).toEqual({ apply: false, since: null });
    expect(backfill.parseArgs(['--apply', '--since', '2026-01-31T00:00:00Z'])).toEqual({ apply: true, since: '2026-01-31T00:00:00Z' });
    for (const bad of [['--force'], ['--apply', '--apply'], ['--since'], ['x'], ['--since', 'a', '--since', 'b']]) {
      expect([bad, typeof backfill.parseArgs(bad).error]).toEqual([bad, 'string']);
    }
  });
  test.each(['mailSharedReadBackfill.js', 'mailSharedReadComments.js'])('scripts/%s can be run on every tenant: schema and port from the environment, an --apply mode, no app module', (name) => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts', name), 'utf8');
    expect([migrating.takesSchemaFromEnv(src), migrating.readsPortFromEnv(src), migrating.hasApplyMode(src), migrating.usesAppModules(src)]).toEqual([true, true, true, false]);
  });
  test('ref/migrations holds exactly the comment script\'s statements', () => {
    const sql = fs.readFileSync(path.join(ROOT, 'ref', 'migrations', '2026-12-30_mail_shared_read_comments.sql'), 'utf8');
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

maybe('shared mail read state on real MySQL', () => {
  jest.setTimeout(60_000);
  const mysql = require('mysql2/promise');
  const read = require('../services/mailbox/mailReadService');
  const send = require('../services/mailbox/mailboxSendService');
  const entityComms = require('../services/entityCommsService');

  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const SS = 1; const READER = 5; const SU = 6; const NOBODY = 9;
  const rows = () => q("SELECT user, message_fk, DATE_FORMAT(read_at, '%Y-%m-%d %H:%i:%s') AS at FROM mail_read_state ORDER BY message_fk, user");
  const own = async () => (await rows()).filter((r) => r.user !== SHARED_READER);
  const shared = async () => (await rows()).filter((r) => r.user === SHARED_READER);
  const mark = (user, message_fk, at) => q('INSERT INTO mail_read_state (user, message_fk, read_at) VALUES (?, ?, ?)', [user, message_fk, at]);
  const msg = (id, mb, over = {}) => {
    const r = { folder: 'INBOX', message_id: `m${id}@x.test`, thread_key: `m${id}@x.test`, from_addr: 'C <client@outside.test>', to_addrs: 'billing@firm.test', gmail_labels: null, provider_id: null, ...over };
    return q(`INSERT INTO mail_messages (id, mailbox_id, folder, uid, message_id, thread_key, from_addr, to_addrs, gmail_labels, provider_id, subject, date, snippet, body_text, attachments, ingested_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 's', ?, 's', 'b', '[]', '2026-10-02 00:00:00')`,
    [id, mb, r.folder, id, r.message_id, r.thread_key, r.from_addr, r.to_addrs, r.gmail_labels, r.provider_id, new Date(Date.UTC(2026, 9, 1, 12, id % 60))]);
  };

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 10 });
    pool.pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    const { creates, alters } = schemaFor(TABLES);
    const conn = await pool.getConnection();
    try {
      await conn.query('SET FOREIGN_KEY_CHECKS = 0');
      for (const t of TABLES) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
      for (const s of [...creates, ...alters]) await conn.query(s);
      await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    } finally { conn.release(); }
  });
  afterAll(async () => { if (pool) await pool.end(); });

  beforeEach(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    for (const t of ['users', 'mailboxes', 'channel_grants', 'mail_messages', 'mail_read_state', 'inbox_views', 'contacts', 'contact_emails']) await q(`DELETE FROM ${t}`);
    for (const [id, initials, roles] of [[SS, 'SS', 'staff,attorney'], [READER, 'RR', 'staff'], [SU, 'IT', 'it,admin,form_dev,su'], [NOBODY, 'NN', 'staff']]) {
      await q(`INSERT INTO users (user, username, user_type, user_name, user_fname, user_lname, user_initials, user_auth, ringcentral, roles)
               VALUES (?, ?, 1, ?, 'f', 'l', ?, 'authorized', 0, ?)`, [id, `u${id}`, `User ${id}`, initials, roles]);
    }
    await q(`INSERT INTO mailboxes (id, address, domain, imap_host, imap_user, ingest_folders, alias_of, alias_label) VALUES
      (1, 'billing@firm.test', 'firm.test', 'h', 'u', '{"INBOX":{"emit_to_rules":true}}', NULL, NULL),
      (2, 'stuart@firm.test', 'firm.test', 'h', 'u', '{"[Gmail]/All Mail":{"emit_to_rules":true}}', NULL, NULL),
      (3, 'desk@firm.test', 'firm.test', NULL, NULL, NULL, 2, 'Desk')`);
    await q("INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES (?, 'mailbox', 1, 1, 0, 0, 6)", [READER]);
    for (const id of [101, 102, 103, 104]) await msg(id, 1);
  });
  afterEach(() => jest.restoreAllMocks());

  /** What every place that decides unread says about message `id` to `user`. */
  async function surfaces(user, id) {
    await q('DELETE FROM inbox_views');
    await q("INSERT INTO inbox_views (id, user, name, mailbox_ids, filters, is_default, sort_order) VALUES (1, ?, 'v', '[1]', '{}', 0, 0)", [user]);
    const one = (ms) => ms.find((m) => m.id === id);
    const sum = await read.summary(pool, user);
    return {
      list: one((await read.listMessages(pool, user, {})).messages).unread,
      in_unread_list: !!one((await read.listMessages(pool, user, { unread_only: '1' })).messages),
      message: (await read.getMessage(pool, user, id)).messages[0].unread,
      thread: (await read.getThread(pool, user, `m${id}@x.test`)).messages[0].unread,
      box: sum.mailboxes.find((m) => m.id === 1).inbox_unread,
      badge: sum.inbox_unread_distinct,
      view: (await read.viewCounts(pool, user)).counts[1],
      contact: (await entityComms.list(pool, { userId: user }, 'contact', 700, {})).items.find((i) => i.kind === 'email' && i.id === id).email.unread,
    };
  }

  test('one person opens it: read for the other everywhere; the other marks it unread: unread for the first; the history stays', async () => {
    await q("INSERT INTO contacts (contact_id, contact_name) VALUES (700, 'Client')");
    await q("INSERT INTO contact_emails (contact_id, email) VALUES (700, 'client@outside.test')");
    const all = async () => [await surfaces(READER, 101), await surfaces(SS, 101)];
    const unread = { list: true, in_unread_list: true, message: true, thread: true, box: 4, badge: 4, view: 4, contact: true };
    const isRead = { list: false, in_unread_list: false, message: false, thread: false, box: 3, badge: 3, view: 3, contact: false };
    expect(await all()).toEqual([unread, unread]);
    expect(await read.setRead(pool, READER, 101, true)).toEqual({ id: 101, unread: false });
    expect(await all()).toEqual([isRead, isRead]);
    expect((await rows()).map((r) => r.user)).toEqual([SHARED_READER, READER]);
    expect(await read.setRead(pool, SS, 101, false)).toEqual({ id: 101, unread: true });
    expect(await all()).toEqual([unread, unread]);
    expect((await rows()).map((r) => r.user)).toEqual([READER]);
  });

  test('opening again: the shared row keeps the first time, the person\'s own row takes the new one; "Read by" is the newest own row', async () => {
    await mark(SHARED_READER, 101, '2026-10-01 10:00:00');
    await mark(READER, 101, '2026-10-01 10:00:00');
    await mark(SS, 101, '2026-10-02 10:00:00');
    expect((await read.getMessage(pool, READER, 101)).messages[0].read_by)
      .toEqual({ user: SS, initials: 'SS', name: 'User 1', at: new Date('2026-10-02T10:00:00Z') });
    await read.setRead(pool, READER, 101, true);
    const after = await rows();
    expect(after.find((r) => r.user === SHARED_READER).at).toBe('2026-10-01 10:00:00');
    expect(after.find((r) => r.user === SS).at).toBe('2026-10-02 10:00:00');
    expect((await read.getThread(pool, SU, 'm101@x.test')).messages[0].read_by).toMatchObject({ user: READER, initials: 'RR' });
    await q('DELETE FROM users WHERE user = ?', [READER]);
    expect((await read.getMessage(pool, SU, 101)).messages[0].read_by).toMatchObject({ user: READER, initials: null, name: null, at: expect.any(Date) });
    await read.setRead(pool, SU, 101, false);
    expect((await read.getMessage(pool, SU, 101)).messages[0].read_by).toBeNull();
  });

  test('somebody who cannot read the mailbox is refused and changes nothing', async () => {
    await expect(read.setRead(pool, NOBODY, 101, true)).rejects.toMatchObject({ status: 404 });
    expect(await read.markRead(pool, NOBODY, { ids: [101, 102] })).toMatchObject({ marked: 0 });
    expect(await read.markRead(pool, NOBODY, { all: true })).toMatchObject({ marked: 0 });
    expect(await rows()).toEqual([]);
    await read.setRead(pool, READER, 101, true);
    await expect(read.setRead(pool, NOBODY, 101, false)).rejects.toMatchObject({ status: 404 });
    expect(await shared()).toHaveLength(1);
  });

  test('two people open the same new mail at once, many times: no error, each message counted once, both histories there', async () => {
    const N = 40; const base = 2000;
    for (let i = 0; i < N; i++) await msg(base + i, 1);
    const ids = Array.from({ length: N }, (_, i) => base + i);
    let marked = 0;
    for (let round = 0; round < 15; round++) {
      await q('DELETE FROM mail_read_state');
      const out = await Promise.all([
        read.markRead(pool, READER, { ids }), read.markRead(pool, SS, { ids: [...ids].reverse() }), read.markRead(pool, SU, { all: true, mailbox_ids: [1] }),
        read.setRead(pool, READER, base, true), read.setRead(pool, SS, base, true),
      ]);
      marked = out.slice(0, 3).reduce((n, r) => n + r.marked, 0);
      expect(marked).toBeLessThanOrEqual(N + 4);
      expect((await shared()).map((r) => r.message_fk).filter((x) => x >= base)).toEqual(ids);
      const mine = await own();
      for (const u of [READER, SS]) expect(mine.filter((r) => r.user === u && r.message_fk === base)).toHaveLength(1);
    }
    expect(marked).toBeGreaterThanOrEqual(N + 3); // the 4 of beforeEach too; at most one was counted by setRead, which answers no number
  });

  test('the shared row and the person\'s own row are one write: when the second fails, neither is there', async () => {
    const failing = {
      query: (...a) => pool.query(...a),
      getConnection: async () => {
        const c = await pool.getConnection();
        return new Proxy(c, { get: (t, k) => {
          if (k === 'query') return (sql, p) => (/ON DUPLICATE KEY UPDATE read_at/.test(sql) ? Promise.reject(new Error('own row refused')) : t.query(sql, p));
          return typeof t[k] === 'function' ? t[k].bind(t) : t[k];
        } });
      },
    };
    await expect(read.setRead(failing, READER, 101, true)).rejects.toThrow('own row refused');
    await expect(read.markRead(failing, READER, { ids: [101, 102] })).rejects.toThrow('own row refused');
    expect(await rows()).toEqual([]);
  });

  test('a bulk of more than one transaction\'s worth marks and counts every message; the ids come back ascending', async () => {
    const many = Array.from({ length: 1203 }, (_, i) => [3000 + i, 1, 'INBOX', 3000 + i, `b${i}@x.test`, `b${i}@x.test`, '2026-10-01 00:00:00', '[]']);
    await q('INSERT INTO mail_messages (id, mailbox_id, folder, uid, message_id, thread_key, date, attachments) VALUES ?', [many]);
    expect((await read.markRead(pool, READER, { all: true })).marked).toBe(1207);
    expect([(await shared()).length, (await own()).length]).toEqual([1207, 1207]);
    expect((await read.markRead(pool, SS, { all: true })).marked).toBe(0);
    expect((await own()).filter((r) => r.user === SS)).toEqual([]);
  });

  test('the plans: the shared row is probed on the primary key per message, "Read by" on the message index', async () => {
    const seen = [];
    const spy = { query: (sql, p) => { seen.push([sql, p]); return pool.query(sql, p); } };
    await read.setRead(pool, READER, 101, true);
    await read.listMessages(spy, READER, {});
    await read.getMessage(spy, READER, 101);
    const plan = async (re) => { const [sql, p] = seen.find(([s]) => re.test(s)); return q(`EXPLAIN ${sql}`, p); };
    const rs = (await plan(/FORCE INDEX/)).find((r) => r.table === 'rs');
    expect([rs.type, rs.key]).toEqual(['eq_ref', 'PRIMARY']);
    const by = (await plan(/SELECT rs\.message_fk, rs\.user, rs\.read_at/)).find((r) => r.table === 'rs');
    expect(by.key).toBe('idx_mail_read_state_message');
    for (const [sql, p] of seen.filter(([s]) => /\brs\.user = \?/.test(s))) {
      expect(p.filter((x) => x === SHARED_READER).length).toBe(sql.match(/\brs\.user = \?/g).length);
      expect(p).not.toContain(READER);
    }
  });

  test('the sender\'s Sent copy is born read; the copy that arrived in a mailbox is not', async () => {
    const sent = { folder: '[Gmail]/All Mail', gmail_labels: '["\\\\Sent"]', from_addr: 'Stuart <stuart@firm.test>' };
    const job = (over) => ({ user: SS, mailbox_id: 2, sent_at: '2026-10-01T12:00:00Z', provider_id: null, message_id: null, ...over });
    await msg(210, 2, { ...sent, message_id: 'k1@firm.test', to_addrs: 'billing@firm.test' });
    await msg(110, 1, { message_id: 'k1@firm.test', from_addr: 'Stuart <stuart@firm.test>' });
    expect(await send.seedSentReadState(pool, job({ message_id: 'k1@firm.test' }))).toEqual({ seeded: 1, found: 1 });
    expect((await shared()).map((r) => r.message_fk)).toEqual([210]);
    await msg(211, 2, { ...sent, provider_id: 'aa01', to_addrs: 'Stuart <stuart@firm.test>' });
    await msg(212, 2, { ...sent, provider_id: 'aa02', gmail_labels: '["\\\\Sent", "Desk"]', to_addrs: 'x@outside.test' });
    await msg(213, 2, { ...sent, provider_id: 'aa03', to_addrs: 'x@outside.test' });
    const out = [];
    for (const provider_id of ['aa01', 'aa02', 'aa03']) out.push(await send.seedSentReadState(pool, job({ provider_id })));
    expect(out).toEqual([{ seeded: 0, found: 1, left_unread: 1 }, { seeded: 0, found: 1, left_unread: 1 }, { seeded: 1, found: 1 }]);
    expect((await shared()).map((r) => r.message_fk)).toEqual([210, 213]);
  });

  test('sent as an alias the sender may not read: the Sent copy in its parent is marked when they read the parent, else nothing', async () => {
    await msg(220, 2, { folder: '[Gmail]/All Mail', gmail_labels: '["\\\\Sent", "Desk"]', provider_id: 'bb01', from_addr: 'Desk <desk@firm.test>', to_addrs: 'x@outside.test' });
    const job = { user: READER, mailbox_id: 3, sent_at: '2026-10-01T12:00:00Z', provider_id: 'bb01', message_id: null };
    expect(await send.seedSentReadState(pool, job)).toEqual({ seeded: 0, skipped: 'the sender cannot read the mailbox it was sent from' });
    expect(await rows()).toEqual([]);
    await q("INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES (?, 'mailbox', 2, 1, 0, 0, 6)", [READER]);
    expect(await send.seedSentReadState(pool, job)).toEqual({ seeded: 1, found: 1 });
    expect((await rows()).map((r) => [r.user, r.message_fk])).toEqual([[SHARED_READER, 220], [READER, 220]]);
  });

  describe('scripts/mailSharedReadBackfill.js', () => {
    const withConn = async (fn) => { const c = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' }); try { return await fn(c); } finally { await c.end(); } };
    const run = (opts = {}) => withConn(async (c) => { const out = []; const r = await backfill.run(c, { ...opts, say: (l) => out.push(l) }); return { ...r, out: out.join('\n') }; });
    // 101: nobody; 102: one person; 103: two; 999: a message that is gone
    const history = async () => {
      await mark(READER, 102, '2026-09-01 08:00:00');
      await mark(SS, 103, '2026-09-03 08:00:00');
      await mark(READER, 103, '2026-09-02 08:00:00');
      await mark(READER, 999, '2026-09-02 08:00:00');
    };

    test('CHECK counts and writes nothing; --apply writes one shared row per read message, at its earliest time, and no person\'s row; a rerun has nothing to do', async () => {
      await history();
      const before = await rows();
      const check = await run();
      expect([check.ok, check.inserted]).toEqual([true, 0]);
      expect(check.out).toMatch(/no shared row: 2\n0 of these are copies .*\nshared rows present: 0/);
      expect(check.line).toMatch(/^GO — CHECK passed, nothing written/);
      expect(await rows()).toEqual(before);

      const applied = await run({ apply: true });
      expect([applied.ok, applied.inserted]).toEqual([true, 2]);
      expect(applied.line).toContain(`--apply -- --since ${applied.started}`);
      expect(await shared()).toEqual([{ user: -1, message_fk: 102, at: '2026-09-01 08:00:00' }, { user: -1, message_fk: 103, at: '2026-09-02 08:00:00' }]);
      expect(await own()).toEqual(before);

      const after = await rows();
      for (const opts of [{}, { apply: true }]) expect(await run(opts)).toMatchObject({ ok: true, inserted: 0, line: 'GO — nothing to write.' });
      expect(await rows()).toEqual(after);
    });

    test('a message read before the run and still without its shared row at the end is a NO-GO', async () => {
      await history();
      const r = await withConn((c) => backfill.run({
        query: (sql, p) => (/^\s*INSERT/.test(sql) ? c.query(`${sql} LIMIT 1`, p) : c.query(sql, p)),
      }, { apply: true, say: () => {} }));
      expect(r).toMatchObject({ ok: false, inserted: 1, line: expect.stringMatching(/^NO-GO — 1 message\(s\) read before the run still have no shared row/) });
    });

    test('the arrived copies of a person\'s own sent mail are counted by name, in every run, and still written', async () => {
      await q('DELETE FROM mail_sends');
      const line = (r) => Number(/^(\d+) of these are copies that arrived in another mailbox of mail the same person sent; they become read for everyone$/m.exec(r.out)[1]);
      const sendRow = (id, mailbox_id, user, message_id) => q('INSERT INTO mail_sends (id, mailbox_id, user, message_id, sent_at) VALUES (?, ?, ?, ?, ?)', [id, mailbox_id, user, message_id, '2026-09-01 07:00:00']);
      const at = '2026-09-01 08:00:00';
      // SS sent four from box 2 (one as its alias 3); each also arrived in box 1
      await msg(230, 2, { message_id: 'm101@x.test' });
      await sendRow(1, 2, SS, 'm101@x.test'); await mark(SS, 101, at); await mark(SS, 230, at);   // 101 counted; 230 is the Sent copy in the box itself
      await sendRow(2, 3, SS, 'm102@x.test'); await mark(SS, 102, at);                            // counted: an alias's own box is its parent
      await msg(231, 2, { message_id: 'k2@firm.test' });
      await sendRow(3, 3, SS, 'k2@firm.test'); await mark(SS, 231, at);                           // the alias's Sent copy, in the parent: not counted
      await sendRow(4, 2, SS, 'm103@x.test'); await mark(SS, 103, at); await mark(READER, 103, at); // somebody else read it too: not counted
      await sendRow(5, 2, SS, 'm104@x.test'); await mark(READER, 104, at);                        // read by another, not by the sender: not counted
      expect(line(await run())).toBe(2);
      expect(line(await run({ since: '2026-09-01T09:00:00Z' }))).toBe(0);
      expect(line(await run({ since: '2026-09-01T08:00:00Z' }))).toBe(2);
      const r = await run({ apply: true });
      expect([line(r), r.inserted]).toEqual([2, 6]);
      expect((await shared()).map((x) => x.message_fk)).toEqual([101, 102, 103, 104, 230, 231]);
      expect(line(await run())).toBe(0);
      await q('DELETE FROM mail_sends');
    });

    test('--since: later than now is refused; the very second of a mark is taken; a first run with nothing to write names the time too', async () => {
      const first = await run({ apply: true });
      expect(first).toMatchObject({ ok: true, inserted: 0 });
      expect(first.line).toContain(`GO — nothing to write. Right after the backend is deployed, run once more with: --apply -- --since ${first.started}`);
      await history();
      const ahead = new Date(Date.now() + 2 * 3600_000).toISOString().replace(/\.\d+Z$/, 'Z');
      for (const apply of [false, true]) {
        const r = await run({ apply, since: ahead });
        expect(r).toMatchObject({ ok: false, inserted: 0 });
        expect(r.line).toMatch(/^NO-GO — --since \S+ is later than now/);
      }
      expect(await shared()).toEqual([]);
      expect(await run({ apply: true, since: '2026-09-03T08:00:01Z' })).toMatchObject({ ok: true, inserted: 0 });
      expect(await run({ apply: true, since: '2026-09-03T08:00:00Z' })).toMatchObject({ ok: true, inserted: 1 });
      expect((await shared()).map((r) => r.message_fk)).toEqual([103]);
    });

    test('what the new code says after it: read for everyone, 101 still unread; the statements before E3a do not see its rows', async () => {
      await history();
      // the unread join and the counts of the code before, each binding a person
      const oldUnread = (u) => q('SELECT m.id FROM mail_messages m LEFT JOIN mail_read_state rs ON rs.user = ? AND rs.message_fk = m.id WHERE m.mailbox_id = 1 AND rs.message_fk IS NULL ORDER BY m.id', [u]);
      const was = [await oldUnread(READER), await oldUnread(SS), await oldUnread(NOBODY)];
      await run({ apply: true });
      expect([await oldUnread(READER), await oldUnread(SS), await oldUnread(NOBODY)]).toEqual(was);
      for (const u of [READER, SS, SU]) {
        expect((await read.listMessages(pool, u, { unread_only: '1' })).messages.map((m) => m.id)).toEqual([104, 101]);
      }
    });

    test('the second run, after the deploy: only what was read since; a message marked unread before then stays unread', async () => {
      await history();
      await run({ apply: true });
      await read.setRead(pool, SS, 103, false);               // new code: the shared row goes, two personal rows stay
      await mark(READER, 104, '2026-09-10 08:00:00');         // old code, between the first run and the deploy
      const blind = await run({ apply: true });
      expect([blind.ok, blind.inserted]).toEqual([false, 0]);
      expect(blind.line).toMatch(/^NO-GO — shared rows are already here.*--since/);
      expect((await shared()).map((r) => r.message_fk)).toEqual([102]);
      const check = await run({ since: '2026-09-09T00:00:00Z' });
      expect(check.out).toMatch(/no shared row: 2\n.*at or after 2026-09-09T00:00:00Z: 1/);
      expect(await run({ apply: true, since: '2026-09-09T00:00:00Z' })).toMatchObject({ ok: true, inserted: 1 });
      expect((await shared()).map((r) => r.message_fk)).toEqual([102, 104]);
      expect(await run({ apply: true, since: '2026-09-09T00:00:00Z' })).toMatchObject({ ok: true, inserted: 0, line: expect.stringMatching(/the other 1 were read before/) });
      for (const since of ['yesterday', '2026-09-09', '2026-13-09T00:00:00Z', '']) expect(await run({ apply: true, since })).toMatchObject({ ok: false, inserted: 0 });
      expect((await shared()).map((r) => r.message_fk)).toEqual([102, 104]);
    });

    test('from the command line: the environment names the schema; exit 0 on GO, 1 on NO-GO', async () => {
      await history();
      const cli = (args) => {
        const { host, port, user, password, database } = TWIN.config;
        // Every value is set here, so nothing is taken from .env; the proxy variable empty = no proxy is started.
        const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'mailSharedReadBackfill.js'), ...args], {
          env: { PATH: process.env.PATH, HOME: process.env.HOME, host, port: String(port), user, password: password || '', database, DEV_SQL_PROXY_INSTANCE: '', INSTANCE_CONNECTION_NAME: '' }, encoding: 'utf8', timeout: 30_000,
        });
        return [r.status, r.stdout.trim().split('\n').pop()];
      };
      expect(cli([])).toEqual([0, 'GO — CHECK passed, nothing written. --apply writes 2 shared row(s).']);
      expect(await shared()).toEqual([]);
      const ahead = new Date(Date.now() + 2 * 3600_000).toISOString().replace(/\.\d+Z$/, 'Z');
      expect(cli(['--apply', '--since', ahead])).toEqual([1, expect.stringMatching(/^NO-GO/)]);
      const [code, line] = cli(['--apply']);
      expect([code, line]).toEqual([0, expect.stringMatching(/^GO — every message read so far/)]);
      expect(await shared()).toHaveLength(2);
      await q('DELETE FROM mail_read_state WHERE user = -1 AND message_fk = 102');
      expect(cli(['--apply'])).toEqual([1, expect.stringMatching(/^NO-GO/)]);
      expect(cli(['--force'])).toEqual([1, expect.stringMatching(/^NO-GO/)]);
    });
  });

  describe('scripts/mailSharedReadComments.js', () => {
    const run = async (opts) => { const c = await pool.getConnection(); try { return await comments.run(c, { say: () => {}, ...opts }); } finally { c.release(); } };
    const state = async () => { const c = await pool.getConnection(); try { return await comments.state(c); } finally { c.release(); } };
    const put = (t, text) => q(t.column
      ? `ALTER TABLE \`${t.table}\` MODIFY COLUMN \`${t.column}\` ${t.ddl} COMMENT ?` : `ALTER TABLE \`${t.table}\` COMMENT = ?`, [text]);

    test('CHECK writes nothing; --apply rewrites the three comments and nothing else; a rerun has nothing to do; an unknown comment is refused', async () => {
      for (const t of comments.TARGETS) await put(t, t.old);
      await mark(READER, 101, '2026-09-01 08:00:00');
      const before = await state(); const data = await rows();
      expect(await run({})).toEqual({ ok: true, changed: [] });
      expect(comments.TARGETS.map((t) => before.get(t).comment)).toEqual(comments.TARGETS.map((t) => t.old));
      expect((await run({ apply: true })).changed).toEqual(['mail_read_state (table)', 'mail_read_state.user', 'mail_messages.flags']);
      const after = await state();
      expect(after.fixed).toBe(before.fixed);
      expect(comments.TARGETS.map((t) => after.get(t).comment)).toEqual(comments.TARGETS.map((t) => t.now));
      expect(await rows()).toEqual(data);
      expect(await run({ apply: true })).toEqual({ ok: true, changed: [] });
      await put(comments.TARGETS[1], 'something else');
      await expect(run({ apply: true })).rejects.toThrow(/neither the old nor the new one/);
      await put(comments.TARGETS[1], comments.TARGETS[1].old);
      expect((await run({ apply: true })).changed).toEqual(['mail_read_state.user']); // resumes
    });
  });
});
