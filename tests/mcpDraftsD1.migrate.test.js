// tests/mcpDraftsD1.migrate.test.js
//
// Message drafts D1 — scripts/mcpDraftsD1Migrate.js, against a scripted
// connection.
//
// What a mock CAN show: the statement the script would run, that CHECK sends
// no CREATE, that --apply creates the table only when it is absent, that a
// table of another shape or a base the script does not expect stops the run
// before the first write, that the comments say what the code holds a row to,
// that the migration file holds the script's own statement, and that the
// per-tenant runner (services/platform/migrateTenants.js) accepts the script.
// That MySQL accepts the statement, reads it back as written and enforces the
// three CHECK constraints is the twin's: tests/mcpDrafts.mysql.test.js.
//
// ref/database.sql is read here for what the table rests on (the parent's
// key, the columns whose ids it holds). Nothing below says whether the dump
// holds mcp_drafts: it does only once the migration has run and a commit has
// regenerated it, and this suite passes before and after.
//
// Run:  npx jest --runTestsByPath tests/mcpDraftsD1.migrate.test.js
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const M = require('../scripts/mcpDraftsD1Migrate');
const S = require('../services/mcpDrafts');

const GC = 'utf8mb4_general_ci';
const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'mcpDraftsD1Migrate.js');
const RECORD = path.join(ROOT, 'ref', 'migrations', '2026-12-30_mcp_drafts_d1.sql');
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

// The table as information_schema would report it once the script's own CREATE has run.
function asWritten() {
  return {
    table: { coll: GC, comment: M.SHAPE.comment, engine: 'InnoDB' },
    columns: M.SHAPE.columns.map((c) => ({ ...c })),
    indexes: Object.entries(M.INDEXES).flatMap(([name, i]) => i.cols.map((col, n) => ({ name, col, seq: n + 1, nonUnique: i.unique ? 0 : 1 }))),
    fks: Object.entries(M.FKS).map(([name, f]) => ({ name, ...f })),
    // as MySQL 8.4 stores a clause: introducers and escaped quotes (the script reads them through checkText)
    checks: Object.entries(M.CHECKS).map(([name, c]) => ({ name, clause: c.reads.replace(/'([a-z]+)'/g, "_utf8mb4\\'$1\\'"), enforced: 'YES' })),
  };
}

// A connection over one database: `table` is null (absent) or the table's rows; a CREATE puts asWritten() there.
function fakeConn({ table = null, dbColl = GC, parent = { type: 'int', k: 'PRI' }, failCreate = null, mangle = null } = {}) {
  const c = {
    table, sent: [],
    query: async (sql, params = []) => {
      const f = flat(sql);
      c.sent.push(f);
      if (/^SET SESSION /.test(f)) return [{}];
      if (/^SELECT CURRENT_USER\(\)/.test(f)) return [[{ cu: 'root@localhost', db: 'x_test', v: '8.4.0' }]];
      if (f === 'SELECT @@collation_database AS coll') return [[{ coll: dbColl }]];
      if (/FROM information_schema\.COLUMNS WHERE TABLE_SCHEMA = DATABASE\(\) AND TABLE_NAME = \? AND COLUMN_NAME = 'id'$/.test(f)) return [params[0] === 'mcp_grants' && parent ? [parent] : []];
      if (/FROM information_schema\.TABLES WHERE TABLE_SCHEMA = DATABASE\(\) AND TABLE_NAME = \?$/.test(f)) return [c.table && params[0] === 'mcp_drafts' ? [c.table.table] : []];
      if (/FROM information_schema\.COLUMNS WHERE TABLE_SCHEMA = DATABASE\(\) AND TABLE_NAME = \? ORDER BY ORDINAL_POSITION$/.test(f)) return [c.table ? c.table.columns : []];
      if (/FROM information_schema\.STATISTICS/.test(f)) return [c.table ? c.table.indexes : []];
      if (/FROM information_schema\.KEY_COLUMN_USAGE/.test(f)) return [c.table ? c.table.fks : []];
      if (/FROM information_schema\.TABLE_CONSTRAINTS t JOIN information_schema\.CHECK_CONSTRAINTS c/.test(f)) return [c.table ? c.table.checks : []];
      if (/^CREATE TABLE mcp_drafts \(/.test(f)) {
        if (failCreate) throw failCreate;
        expect(sql).toBe(M.CREATE_SQL);
        c.table = asWritten();
        if (mangle) mangle(c.table);          // a server that took the CREATE and stored something else
        return [{}];
      }
      throw new Error('unscripted statement: ' + f.slice(0, 160));
    },
  };
  return c;
}
const run = async (conn, apply, extra = {}) => { const out = []; const r = await M.run(conn, { apply, say: (l) => out.push(String(l)), ...extra }); return { ...r, out: out.join('\n') }; };
// Statements that change anything: everything but a SET SESSION and a SELECT.
const writes = (conn) => conn.sent.filter((s) => !/^(SET SESSION|SELECT) /.test(s));
const SELF = 'node scripts/mcpDraftsD1Migrate.js';

describe('the table', () => {
  test('what it is: thirteen columns in this order, with these types — and the three written later are NULL at filing', () => {
    expect(M.TABLE).toBe(S.TABLE);
    expect(M.COLUMNS.map((c) => [c.name, c.type, !!c.notNull])).toEqual([
      ['id', 'int', true], ['grant_id', 'int', true], ['user_id', 'tinyint', true], ['channel', 'varchar(8)', true], ['from_id', 'int unsigned', true],
      ['recipients', 'json', true], ['subject', 'varchar(500)', false], ['body', 'mediumtext', true], ['in_reply_to_message_fk', 'bigint unsigned', false],
      ['created_at', 'datetime', true], ['sent_at', 'datetime', false], ['discarded_at', 'datetime', false], ['provider_message_id', 'varchar(512)', false],
    ]);
    for (const c of M.COLUMNS) {
      if (c.name === 'id') continue;
      expect([c.name, typeof c.comment, c.comment.length > 20, c.comment.length <= 1024]).toEqual([c.name, 'string', true, true]);   // 1024: MySQL's column-comment limit
    }
    expect(M.SHAPE.comment.length).toBeLessThanOrEqual(2048);                                                                       // and the table's
    for (const name of ['sent_at', 'discarded_at', 'provider_message_id']) expect(M.CREATE_SQL).toContain(`  ${name} ${M.COLUMNS.find((c) => c.name === name).type} DEFAULT NULL COMMENT `);
    // the INSERT names none of the three, so each is NULL on a filed row
    const code = fs.readFileSync(path.join(ROOT, 'services', 'mcpDrafts.js'), 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    expect(code).toContain('INSERT INTO ${TABLE} (grant_id, user_id, channel, from_id, recipients, subject, body, in_reply_to_message_fk, created_at)');
    expect(code).toContain('WHERE user_id = ? AND sent_at IS NULL AND discarded_at IS NULL');
    // They are written afterwards by exactly two statements (D2: the person's discard, and the record of the person's own
    // send), each for the owner's row and only while BOTH ends are still NULL — so one of them writes, never both. No DELETE.
    // The first statement is the mark that a send was started (the two columns scripts/mcpDraftsD2Migrate.js adds):
    // only while the draft waits and below the limit of starts; the first time is kept, the count goes up by one, and it writes neither end.
    expect(code.match(/\bUPDATE\b[^\n]*/g)).toEqual([
      'UPDATE ${TABLE} SET send_started_at = COALESCE(send_started_at, UTC_TIMESTAMP()), send_starts = LAST_INSERT_ID(send_starts + 1) `',
      'UPDATE ${TABLE} SET discarded_at = UTC_TIMESTAMP() WHERE id = ? AND user_id = ? AND sent_at IS NULL AND discarded_at IS NULL`, [id, userId]);',
      'UPDATE ${TABLE} SET sent_at = UTC_TIMESTAMP(), provider_message_id = ? WHERE id = ? AND user_id = ? AND sent_at IS NULL AND discarded_at IS NULL`,',
    ]);
    expect(code).not.toMatch(/\bDELETE\b/);
    expect(code).toContain("+ `WHERE id = ? AND user_id = ? AND sent_at IS NULL AND discarded_at IS NULL AND send_starts < ${SEND_STARTS_MAX}`;");
    expect(code.match(/\b(sent_at|discarded_at|provider_message_id|send_started_at|send_starts)\s*=[^=]/g)).toEqual(['send_started_at = ', 'send_starts = ', 'discarded_at = ', 'sent_at = ', 'provider_message_id = ']);
  });

  test('the keys: one person\'s drafts by time, one connection\'s filings by time; one foreign key, to the grant', () => {
    expect(M.INDEXES).toEqual({
      PRIMARY: { cols: ['id'], unique: true },
      idx_mcp_drafts_user: { cols: ['user_id', 'created_at'], unique: false },
      idx_mcp_drafts_grant: { cols: ['grant_id', 'created_at'], unique: false },
    });
    expect(M.FKS).toEqual({ fk_mcp_drafts_grant: { col: 'grant_id', refTable: 'mcp_grants', refCol: 'id' } });
    // the limit's statement is answered by the second key: its two columns, in its order
    expect(fs.readFileSync(path.join(ROOT, 'services', 'mcpDrafts.js'), 'utf8')).toContain('WHERE grant_id = ? AND created_at > UTC_TIMESTAMP() - INTERVAL 1 HOUR');
  });

  test('the three CHECK constraints, as written', () => {
    expect(Object.entries(M.CHECKS).map(([n, c]) => [n, c.sql])).toEqual([
      ['ck_mcp_drafts_channel', "CAST(channel AS CHAR CHARACTER SET binary) IN ('email', 'sms')"],
      ['ck_mcp_drafts_one_end', 'sent_at IS NULL OR discarded_at IS NULL'],
      ['ck_mcp_drafts_email_only', "channel = 'email' OR (subject IS NULL AND in_reply_to_message_fk IS NULL)"],
    ]);
    for (const [n, c] of Object.entries(M.CHECKS)) expect(M.CREATE_SQL).toContain(`  CONSTRAINT ${n} CHECK (${c.sql})`);
    // the channels the constraint names are the service's, and no other
    expect(M.CHECKS.ck_mcp_drafts_channel.sql.match(/'([a-z]+)'/g).map((x) => x.slice(1, -1))).toEqual([...S.CHANNELS]);
  });

  test('the comments say what the code holds a row to', () => {
    const of = (name) => M.COLUMNS.find((c) => c.name === name).comment;
    expect(of('grant_id')).toContain(`The filing limit (${S.HOUR_LIMIT} an hour) is counted per connection`);
    expect(of('user_id')).toContain('Taken from the connection, never from an argument');
    expect(of('user_id')).toContain('Never an AI user');
    expect(of('channel')).toContain('email | sms, exactly');
    expect(of('from_id')).toContain('mailboxes.id when channel is email, phone_lines.id when sms');
    expect(of('recipients')).toContain(`To and Cc together at most ${S.EMAIL_RECIPIENTS_MAX}, no Bcc`);
    expect(of('recipients')).toContain('{"to": "2485550123"}');
    expect(of('body')).toContain('PLAIN TEXT');
    expect(of('body')).toContain('Never HTML: render it as text and send it as text');
    expect(of('body')).toContain('at most 200,000 characters for an email, 1,000 for a text');
    expect([S.EMAIL_BODY_MAX, S.SMS_BODY_MAX]).toEqual([200000, 1000]);
    expect(of('sent_at')).toContain('Never set together with discarded_at');
    expect(of('discarded_at')).toContain('Never set together with sent_at');
    expect(M.SHAPE.comment).toContain('Filing sends nothing');
    expect(M.SHAPE.comment).toContain('never a secret');
    expect(M.SHAPE.comment).toContain('Sensitive tier (lib/sqlGuard)');
    // no column is for a secret: none is named like one
    expect(M.COLUMNS.map((c) => c.name).filter((n) => /token|secret|password|key|hash/.test(n))).toEqual([]);
  });

  test('no DEFAULT CHARSET and no column collation: the table inherits the database\'s (ref/SCHEMA_CONVENTIONS.md)', () => {
    expect(M.CREATE_SQL).not.toMatch(/DEFAULT CHARSET|COLLATE/);
    expect(M.CREATE_SQL.match(/CHARACTER SET/g)).toEqual(['CHARACTER SET']);     // the one in the channel CHECK's byte compare
    expect(M.CREATE_SQL).toMatch(/^CREATE TABLE mcp_drafts \(\n/);                // a bare table name
    expect(M.CREATE_SQL).toMatch(/\n\) ENGINE=InnoDB COMMENT='/);
  });

  test('ref/migrations/2026-12-30_mcp_drafts_d1.sql holds the script\'s own statement, byte for byte, and nothing else that runs', () => {
    const sql = fs.readFileSync(RECORD, 'utf8').split('\n').filter((l) => !l.startsWith('--')).join('\n');
    expect(sql).toBe(M.CREATE_SQL + ';\n');
  });

  test('ref/database.sql: the parent\'s key and the ids the columns hold are the types the table copies; the table itself may or may not be there yet', () => {
    const lines = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8').split('\n');
    const tableOf = (name) => {
      const start = lines.findIndex((l) => l.startsWith('CREATE TABLE `' + name + '` '));
      if (start < 0) return null;
      return lines.slice(start, lines.findIndex((l, i) => i > start && l.startsWith(') ENGINE=')) + 1);
    };
    const col = (table, name) => tableOf(table).find((l) => l.startsWith('  `' + name + '` '));
    expect(col('mcp_grants', 'id')).toMatch(/^  `id` int NOT NULL/);
    expect(col('users', 'user')).toMatch(/^  `user` tinyint NOT NULL/);
    expect(col('mcp_snippets', 'user_id')).toMatch(/^  `user_id` tinyint NOT NULL/);
    expect(col('mailboxes', 'id')).toMatch(/^  `id` int unsigned NOT NULL/);
    expect(col('phone_lines', 'id')).toMatch(/^  `id` tinyint unsigned NOT NULL/);
    expect(col('mail_messages', 'id')).toMatch(/^  `id` bigint unsigned NOT NULL/);
    // with the table or without it (the dump holds it only after the migration has run): when it is there, its columns are the script's
    const there = tableOf('mcp_drafts');
    if (there) {
      const names = there.filter((l) => /^  `\w+` /.test(l)).map((l) => /^  `(\w+)` /.exec(l)[1]);
      // … in either of its two shapes: as this script creates it, or with the two columns scripts/mcpDraftsD2Migrate.js adds (both or neither)
      const d2 = M.D2_COLUMNS.some((c) => names.includes(c.name));
      expect(names).toEqual((d2 ? M.COLUMNS_D2 : M.COLUMNS).map((c) => c.name));
      for (const c of (d2 ? M.COLUMNS_D2 : M.COLUMNS).filter((x) => x.comment)) expect([c.name, col('mcp_drafts', c.name).includes("COMMENT '" + c.comment.replace(/'/g, "''") + "'")]).toEqual([c.name, true]);
    }
  });

  test('the script asks about DATABASE() and qualifies no table with a schema name', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    expect(src.match(/TABLE_SCHEMA = DATABASE\(\)/g).length).toBeGreaterThanOrEqual(2);
    expect(src).not.toMatch(/TABLE_SCHEMA\s*=\s*['"?]/);
    expect(src).not.toMatch(/`[A-Za-z0-9_]+`\.`?(mcp_drafts|mcp_grants)/);
  });
});

describe('CHECK (no --apply)', () => {
  test('absent: the plan is printed, GO, and nothing but SET SESSION and SELECT was sent', async () => {
    const conn = fakeConn();
    const r = await run(conn, false);
    expect([r.ok, r.created, r.line]).toEqual([true, false, `GO — CHECK passed, nothing written. Next: ${SELF} --apply`]);
    expect(r.out).toContain(`Plan:\n${M.CREATE_SQL}\n`);
    expect(r.out).toContain('mcp_drafts: absent — to do: create');
    expect(writes(conn)).toEqual([]);
    expect(conn.table).toBeNull();
  });

  test('present as written: GO, nothing to apply, no plan', async () => {
    const conn = fakeConn({ table: asWritten() });
    const r = await run(conn, false);
    expect([r.ok, r.line]).toEqual([true, 'GO — mcp_drafts is in place as expected; nothing to apply. Next: land + deploy message drafts D1.']);
    expect(r.out).not.toContain('Plan:');
    expect(writes(conn)).toEqual([]);
  });

  test('the next command names the schema it was run for', async () => {
    const r = await run(fakeConn(), false, { self: `${SELF} --database t2_test` });
    expect(r.line).toBe(`GO — CHECK passed, nothing written. Next: ${SELF} --database t2_test --apply`);
  });
});

describe('--apply', () => {
  test('lock_wait_timeout is set low before anything else is asked', async () => {
    const conn = fakeConn();
    await run(conn, true);
    expect(conn.sent.slice(0, 2)).toEqual(["SET SESSION time_zone = '+00:00'", 'SET SESSION lock_wait_timeout = 5']);
  });

  test('absent: the ONE CREATE, verified, GO — and it is the only statement that writes', async () => {
    const conn = fakeConn();
    const r = await run(conn, true);
    expect([r.ok, r.created]).toEqual([true, true]);
    expect(r.line).toMatch(/^GO — migration applied\. Next: the same on every other tenant schema \(node scripts\/tenants\.js migrate scripts\/mcpDraftsD1Migrate\.js --apply runs them all\), then land \+ deploy message drafts D1/);
    expect(writes(conn)).toHaveLength(1);
    expect(writes(conn)[0]).toBe(flat(M.CREATE_SQL));
    expect(r.out).toContain('✓ verified: mcp_drafts reads back exactly as written');
    expect(r.out).toContain('the three CHECK constraints');
  });

  test('run again: nothing is sent', async () => {
    const conn = fakeConn();
    await run(conn, true);
    conn.sent.length = 0;
    const r = await run(conn, true);
    expect([r.ok, r.created, r.line]).toEqual([true, false, 'GO — mcp_drafts is in place as expected; nothing to apply. Next: land + deploy message drafts D1.']);
    expect(writes(conn)).toEqual([]);
  });

  test('the CREATE fails (a metadata lock it would not wait for): NO-GO, nothing left behind, and a re-run does it', async () => {
    const conn = fakeConn({ failCreate: Object.assign(new Error('Lock wait timeout exceeded'), { code: 'ER_LOCK_WAIT_TIMEOUT' }) });
    const r = await run(conn, true);
    expect([r.ok, r.created]).toEqual([false, false]);
    expect(r.line).toBe(`NO-GO — CREATE TABLE mcp_drafts failed: ER_LOCK_WAIT_TIMEOUT Lock wait timeout exceeded. A failed CREATE leaves nothing behind. Re-run ${SELF} (CHECK), then --apply.`);
    expect(conn.table).toBeNull();
    const again = fakeConn();
    expect((await run(again, true)).ok).toBe(true);
  });

  const OTHER_SHAPES = [
    ['a column of another type', (t) => { t.columns.find((c) => c.name === 'user_id').type = 'int'; }, 'mcp_drafts.user_id is int, expected tinyint'],
    ['a column that takes NULL', (t) => { t.columns.find((c) => c.name === 'body').nullable = 'YES'; }, 'mcp_drafts.body IS_NULLABLE YES, expected NO'],
    ['a column with another comment', (t) => { t.columns.find((c) => c.name === 'body').comment = 'text'; }, 'mcp_drafts.body comment differs from the migration file'],
    ['a column too many', (t) => { t.columns.push({ name: 'extra', type: 'int', nullable: 'YES', dflt: null, coll: null, extra: '', comment: '' }); }, /^mcp_drafts columns are \(/],
    ['a key missing', (t) => { t.indexes = t.indexes.filter((i) => i.name !== 'idx_mcp_drafts_grant'); }, 'mcp_drafts: index idx_mcp_drafts_grant is missing'],
    ['a key too many', (t) => { t.indexes.push({ name: 'idx_x', col: 'channel', seq: 1, nonUnique: 1 }); }, 'mcp_drafts: unexpected index idx_x'],
    ['no foreign key', (t) => { t.fks = []; }, /^mcp_drafts: foreign keys are \[\], expected /],
    ['another table comment', (t) => { t.table.comment = 'drafts'; }, 'mcp_drafts table comment differs from the migration file'],
    ['another collation', (t) => { t.table.coll = 'utf8mb4_0900_ai_ci'; }, 'mcp_drafts collation utf8mb4_0900_ai_ci, expected utf8mb4_general_ci'],
    ['a CHECK missing', (t) => { t.checks = t.checks.filter((c) => c.name !== 'ck_mcp_drafts_one_end'); }, 'mcp_drafts: the CHECK constraint ck_mcp_drafts_one_end is missing'],
    ['a CHECK that is not enforced', (t) => { t.checks.find((c) => c.name === 'ck_mcp_drafts_channel').enforced = 'NO'; }, 'mcp_drafts: the CHECK constraint ck_mcp_drafts_channel is NOT ENFORCED'],
    ['a CHECK with another clause', (t) => { t.checks.find((c) => c.name === 'ck_mcp_drafts_channel').clause = "(`channel` in (_utf8mb4\\'email\\',_utf8mb4\\'sms\\'))"; }, /^mcp_drafts: the CHECK constraint ck_mcp_drafts_channel reads \(`channel` in \('email','sms'\)\), expected /],
    ['a CHECK too many', (t) => { t.checks.push({ name: 'ck_x', clause: '(`id` > 0)', enforced: 'YES' }); }, 'mcp_drafts: unexpected CHECK constraint ck_x'],
  ];
  test.each(OTHER_SHAPES)('a table that is there with %s: NO-GO before the first write — nothing created, nothing altered', async (_n, change, problem) => {
    for (const apply of [false, true]) {
      const table = asWritten(); change(table);
      const conn = fakeConn({ table });
      const r = await run(conn, apply);
      expect([r.ok, r.created, r.line]).toEqual([false, false, 'NO-GO — mcp_drafts is there with another shape (above); this script never alters a table. Nothing was changed.']);
      const said = r.out.split('\n').filter((l) => l.startsWith('  ✗ ')).map((l) => l.slice(4));
      expect(said.some((l) => (typeof problem === 'string' ? l === problem : problem.test(l)))).toBe(true);
      expect(writes(conn)).toEqual([]);
    }
  });

  test.each(OTHER_SHAPES.slice(9))('a result that does not read back as written (%s): NO-GO, do not deploy', async (_n, change) => {
    const conn = fakeConn({ mangle: change });
    const r = await run(conn, true);
    expect([r.ok, r.created, r.line]).toEqual([false, true, 'NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.']);
  });

  test.each([
    ['a database on another collation', { dbColl: 'utf8mb4_0900_ai_ci' }, /default collation is utf8mb4_0900_ai_ci, not utf8mb4_general_ci/],
    ['no mcp_grants', { parent: null }, /mcp_grants\.id is not there/],
    ['an mcp_grants.id that is not an int primary key', { parent: { type: 'bigint', k: 'PRI' } }, /mcp_grants\.id is bigint \(key PRI\), expected int PRIMARY KEY/],
    ['an mcp_grants.id that is no key', { parent: { type: 'int', k: '' } }, /mcp_grants\.id is int \(key none\), expected int PRIMARY KEY/],
  ])('a base the script does not expect (%s): NO-GO, nothing sent', async (_n, over, problem) => {
    for (const apply of [false, true]) {
      const conn = fakeConn(over);
      const r = await run(conn, apply);
      expect([r.ok, r.line]).toEqual([false, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.']);
      expect(r.out).toMatch(problem);
      expect(writes(conn)).toEqual([]);
    }
  });

  // A LATER migration adds two columns (scripts/mcpDraftsD2Migrate.js). This script, run afterwards — by hand, or by the
  // per-tenant runner going over every schema again — must neither call that a NO-GO nor undo it.
  const withColumn = () => { const t = asWritten(); t.columns = M.SHAPE_D2.columns.map((c) => ({ ...c })); return t; };
  test('the second shape is the first with TWO columns more, after created_at: the time (nullable datetime, no default) and the count (smallint unsigned, NOT NULL, default 0), each with a comment', () => {
    expect(M.COLUMNS_D2.map((c) => c.name)).toEqual([
      'id', 'grant_id', 'user_id', 'channel', 'from_id', 'recipients', 'subject', 'body', 'in_reply_to_message_fk',
      'created_at', 'send_started_at', 'send_starts', 'sent_at', 'discarded_at', 'provider_message_id',
    ]);
    expect(M.COLUMNS_D2.filter((c) => c.name !== 'send_started_at' && c.name !== 'send_starts')).toEqual([...M.COLUMNS]);
    expect(M.D2_COLUMNS).toEqual([M.SEND_STARTED, M.SEND_STARTS]);
    expect([M.SEND_STARTED.name, M.SEND_STARTED.type, !!M.SEND_STARTED.notNull, M.SEND_STARTED.after]).toEqual(['send_started_at', 'datetime', false, 'created_at']);
    expect([M.SEND_STARTS.name, M.SEND_STARTS.type, M.SEND_STARTS.notNull, M.SEND_STARTS.dflt, M.SEND_STARTS.after]).toEqual(['send_starts', 'smallint unsigned', true, '0', 'send_started_at']);
    expect(M.SHAPE_D2.columns.find((c) => c.name === 'send_started_at')).toEqual({ name: 'send_started_at', type: 'datetime', nullable: 'YES', dflt: null, coll: null, extra: '', comment: M.SEND_STARTED.comment });
    expect(M.SHAPE_D2.columns.find((c) => c.name === 'send_starts')).toEqual({ name: 'send_starts', type: 'smallint unsigned', nullable: 'NO', dflt: '0', coll: null, extra: '', comment: M.SEND_STARTS.comment });
    expect({ ...M.SHAPE_D2, columns: null }).toEqual({ ...M.SHAPE, columns: null });
    expect(M.SEND_STARTED.comment).toContain('set once');
    expect(M.SEND_STARTED.comment).toContain('never cleared');
    expect(M.SEND_STARTED.comment).toContain('the message may or may not have gone out');
    expect(M.SEND_STARTS.comment).toContain('only ever raised');
    for (const c of M.D2_COLUMNS) expect(c.comment.length).toBeLessThanOrEqual(1024);
  });

  test('the table WITH those two columns: GO, in CHECK and in --apply — nothing created, nothing altered, nothing dropped', async () => {
    for (const apply of [false, true]) {
      const conn = fakeConn({ table: withColumn() });
      const r = await run(conn, apply);
      expect([r.ok, r.created, r.line]).toEqual([true, false, 'GO — mcp_drafts is in place as expected, with the columns send_started_at and send_starts that scripts/mcpDraftsD2Migrate.js adds; nothing to apply, nothing altered.']);
      expect(writes(conn)).toEqual([]);
      expect(conn.table.columns.map((c) => c.name)).toEqual(M.COLUMNS_D2.map((c) => c.name));
    }
  });

  test.each([
    ['in another place', (t) => { const i = t.columns.findIndex((c) => c.name === 'send_started_at'); const [c] = t.columns.splice(i, 1); t.columns.push(c); }, /^mcp_drafts columns are \(/],
    ['of another type', (t) => { t.columns.find((c) => c.name === 'send_started_at').type = 'timestamp'; }, /^mcp_drafts columns are \(/],
    ['that refuses NULL', (t) => { t.columns.find((c) => c.name === 'send_started_at').nullable = 'NO'; }, /^mcp_drafts columns are \(/],
    ['with another comment', (t) => { t.columns.find((c) => c.name === 'send_started_at').comment = 'x'; }, /^mcp_drafts columns are \(/],
    ['but not the count (one of the two alone)', (t) => { t.columns = t.columns.filter((c) => c.name !== 'send_starts'); }, /^mcp_drafts columns are \(/],
    ['but the count without the time (one of the two alone)', (t) => { t.columns = t.columns.filter((c) => c.name !== 'send_started_at'); }, /^mcp_drafts columns are \(/],
    ['and the count taking NULL', (t) => { t.columns.find((c) => c.name === 'send_starts').nullable = 'YES'; }, /^mcp_drafts columns are \(/],
    ['and the count of another type', (t) => { t.columns.find((c) => c.name === 'send_starts').type = 'int'; }, /^mcp_drafts columns are \(/],
    ['and the count with another default', (t) => { t.columns.find((c) => c.name === 'send_starts').dflt = null; }, /^mcp_drafts columns are \(/],
    ['and a CHECK missing', (t) => { t.checks = t.checks.filter((c) => c.name !== 'ck_mcp_drafts_one_end'); }, 'mcp_drafts: the CHECK constraint ck_mcp_drafts_one_end is missing'],
    ['and a second unknown column', (t) => { t.columns.push({ name: 'extra', type: 'int', nullable: 'YES', dflt: null, coll: null, extra: '', comment: '' }); }, /^mcp_drafts columns are \(/],
  ])('the table with the time column %s is still another shape: NO-GO, nothing sent', async (_n, change, problem) => {
    for (const apply of [false, true]) {
      const table = withColumn(); change(table);
      const conn = fakeConn({ table });
      const r = await run(conn, apply);
      expect([r.ok, r.created, r.line]).toEqual([false, false, 'NO-GO — mcp_drafts is there with another shape (above); this script never alters a table. Nothing was changed.']);
      const said = r.out.split('\n').filter((l) => l.startsWith('  ✗ ')).map((l) => l.slice(4));
      expect(said.some((l) => (typeof problem === 'string' ? l === problem : problem.test(l)))).toBe(true);
      expect(writes(conn)).toEqual([]);
    }
  });

  test('on an empty schema it still creates the FIRST shape: the statement names neither added column, and it reads back without them', async () => {
    expect(M.CREATE_SQL).not.toMatch(/send_started_at|send_starts/);
    expect(M.CREATE_SQL.match(/^  [a-z_]+ /gm).map((l) => l.trim())).toEqual(M.COLUMNS.map((c) => c.name));
    const conn = fakeConn();
    const r = await run(conn, true);
    expect([r.ok, r.created]).toEqual([true, true]);
    expect(conn.table.columns.map((c) => c.name)).toEqual(M.COLUMNS.map((c) => c.name));
    expect(r.line).toMatch(/^GO — migration applied\./);
    // the script holds no statement that could alter or drop
    const code = fs.readFileSync(SCRIPT, 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    expect(code).not.toMatch(/\b(ALTER|DROP)\b/);
  });

  test('checkText: a stored clause in one spelling', () => {
    expect(M.checkText("(cast(`channel` as char charset binary) in (_utf8mb4\\'email\\',_utf8mb4\\'sms\\'))")).toBe(M.CHECKS.ck_mcp_drafts_channel.reads);
    expect(M.checkText("(cast(`channel` as char charset binary)\n  in (_utf8mb4'email',_utf8mb4'sms'))")).toBe(M.CHECKS.ck_mcp_drafts_channel.reads);
    expect(M.checkText(null)).toBe('');
  });
});

describe('the command line', () => {
  test('the arguments: nothing, --apply, --database <schema> in either order; anything else is refused', () => {
    expect(M.parseArgs([])).toEqual({ apply: false, database: null });
    expect(M.parseArgs(['--apply'])).toEqual({ apply: true, database: null });
    expect(M.parseArgs(['--database', 'x_test', '--apply'])).toEqual({ apply: true, database: 'x_test' });
    expect(M.parseArgs(['--apply', '--database', 'x_test'])).toEqual({ apply: true, database: 'x_test' });
    for (const bad of [['--aply'], ['--apply', '--apply'], ['--database'], ['--database', 'a`b'], ['--database', 'a.b'], ['--database', ''], ['--database', 'x', '--database', 'y'], ['x_test'], ['--database', 'a b']]) {
      expect([bad.join(' '), 'error' in M.parseArgs(bad)]).toEqual([bad.join(' '), true]);
    }
  });

  test('an unknown flag is a NO-GO before .env is read and before anything connects', () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--aply'], { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH } });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('Unknown or malformed arguments: --aply');
    expect(r.stdout.trim().split('\n').pop()).toBe('NO-GO — pass nothing (CHECK), --apply, and optionally --database <schema>. Nothing was changed.');
    // the arguments are judged first: the lines that load .env and the driver come after the exit
    const src = fs.readFileSync(SCRIPT, 'utf8');
    const cli = src.slice(src.indexOf('if (require.main === module)'));
    expect(cli.indexOf('process.exit(1)')).toBeGreaterThan(0);
    expect(cli.indexOf('process.exit(1)')).toBeLessThan(cli.indexOf("require('dotenv')"));
    expect(cli.indexOf('process.exit(1)')).toBeLessThan(cli.indexOf("require('mysql2')"));
  });
});

describe('the per-tenant runner takes it (node scripts/tenants.js migrate scripts/mcpDraftsD1Migrate.js)', () => {
  const R = require('../services/platform/migrateTenants');
  const src = fs.readFileSync(SCRIPT, 'utf8');

  test('it is one script directly in scripts/, under its own name, and none the runner refuses by name', () => {
    const got = R.resolveScript('scripts/mcpDraftsD1Migrate.js');
    expect(got.problem == null ? null : got.problem).toBeNull();
    expect(got.rel).toBe('scripts/mcpDraftsD1Migrate.js');
    expect(got.source).toBe(src);
  });

  test('it takes its schema from the environment, has a read-only mode, and reads its port from the environment', () => {
    expect(R.takesSchemaFromEnv(src)).toBe(true);
    expect(R.hasApplyMode(src)).toBe(true);
    expect(R.readsPortFromEnv(src)).toBe(true);
    // each on its own: the env read and the option, so one cannot be dropped behind the other
    expect(src).toMatch(/database: args\.database \|\| process\.env\.database/);
    expect(src).toMatch(/port: process\.env\.port \? Number\(process\.env\.port\) : undefined/);
    expect(src).toMatch(/user: admin \|\| process\.env\.user, password: admin \? process\.env\.admin_password : process\.env\.password/);
  });

  test('it loads no app module, so it derives nothing from the wired tenant\'s environment', () => {
    expect(R.usesAppModules(src)).toBe(false);
    expect(src).not.toMatch(/require\(['"]\.\.\/(lib|services|routes|startup)\//);
    // the one file it does load is a script's read-back helper, which loads none either
    expect(src.match(/require\('\.\/[^']+'\)/g)).toEqual(["require('./mcpOauthP1a1Migrate')", "require('./ensure-sql-proxy')"]);
    expect(R.usesAppModules(fs.readFileSync(path.join(ROOT, 'scripts', 'mcpOauthP1a1Migrate.js'), 'utf8'))).toBe(false);
  });
});
