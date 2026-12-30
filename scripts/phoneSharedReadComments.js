#!/usr/bin/env node
// scripts/phoneSharedReadComments.js
//
/**
 * Migadu-native E3b — the schema comments of phone_read_state that say the Phone
 * tab's read state is one person's own. It is shared: the rows with user = -1
 * decide, a person's rows are the history of what they last did
 * (services/phoneCommsService.js "READ STATE"). Rewritten here: the table's
 * comment and those of `user`, `line_number` and `read_through_id`.
 * Comments only: type, collation, nullability, default, position, keys and rows
 * stay as they are.
 *
 *   node scripts/tenants.js migrate scripts/phoneSharedReadComments.js            # CHECK, every tenant (read-only)
 *   node scripts/tenants.js migrate scripts/phoneSharedReadComments.js --apply
 *
 * Order does not matter against the backend: a comment is not read by code. The
 * old texts are frozen below. A comment already new is left; one that is
 * neither is refused, not rewritten (another slice changed it: read it first).
 * Every ALTER says ALGORITHM=INPLACE, LOCK=NONE, so the server refuses rather
 * than copy the table. ONE connection, lock_wait_timeout 5 (a comment-only
 * ALTER still takes the metadata lock); a rerun resumes. Ends on ONE GO / NO-GO
 * line. Record: ref/migrations/2026-12-30_phone_shared_read_comments.sql.
 */
'use strict';

const path = require('path');

const TABLES = ['phone_read_state'];
const KEY_SHAPE = 'varchar(32)|NO|NULL|utf8mb4_general_ci';
const KEY_DDL = 'varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL';
// column null = the table's own comment. `ddl`: the column without its comment. `shape`: type|nullable|default|collation.
const TARGETS = Object.freeze([
  {
    table: 'phone_read_state', column: null,
    old: 'PER-USER read state of the Comms Phone tab (comms-polish-2 B, 2026-11-16; migration 2026-11-16_phone_read_state.sql): conversations = (line, outside number). Rows outlive their events (no FK) — harmless. The rule lives in services/phoneCommsService.js "Read state"; manual/08-Admin-Tools/08-mailboxes.md "Phone lines — Comms"',
    now: 'Read state of the Comms Phone tab, SHARED (Fred 2026-12-30): the rows with user = -1 say how far each conversation = (line, outside number) is read, for everyone who can read the line. Rows with a real user = what that person last did, read_at = when: history for the open conversation\'s "Read by" line, they decide nothing. Rows outlive their events (no FK) — harmless. The rule lives in services/phoneCommsService.js "READ STATE"; the -1 is SHARED_READER in lib/mailReadState.js; manual/08-Admin-Tools/08-mailboxes.md "Phone lines — Comms"',
  },
  {
    table: 'phone_read_state', column: 'user', ddl: 'tinyint NOT NULL', shape: 'tinyint|NO|NULL|null',
    old: 'users.user (FK by convention); the state is PER USER, like mail_read_state',
    now: '-1 = the SHARED rows, which alone decide read / unread; else users.user (FK by convention) = who marked it. A query that decides unread binds -1, never the caller, like mail_read_state',
  },
  {
    table: 'phone_read_state', column: 'line_number', ddl: KEY_DDL, shape: KEY_SHAPE,
    old: 'phone_lines.phone_number = phone_event_log.line_number (10 digits): read state is per LINE — the same outside number on two lines is two conversations (the Phone tab lists them so). \'*\' with other_party \'*\' = the user\'s global baseline (seeded at the migration)',
    now: 'phone_lines.phone_number = phone_event_log.line_number (10 digits): read state is per LINE — the same outside number on two lines is two conversations (the Phone tab lists them so). \'*\' with other_party \'*\' = the global baseline: user -1, the shared one (every write locks it first); a real user, theirs as seeded on 2026-11-16',
  },
  {
    table: 'phone_read_state', column: 'read_through_id', ddl: 'int unsigned NOT NULL', shape: 'int unsigned|NO|NULL|null',
    old: 'phone_event_log.id: events of the conversation with id <= this are read for this user. UNREAD when the newest incoming text or missed/unanswered incoming call has a larger id. A conversation\'s own row WINS over the baselines; 0 in it = marked unread by hand. Writers: phoneCommsService setConversationRead / setLinesRead only',
    now: 'phone_event_log.id: in a user -1 row, events of the conversation with id <= this are read for everyone. UNREAD when the newest incoming text or missed/unanswered incoming call has a larger id. A conversation\'s own row WINS over the baselines; 0 in it = marked unread by hand. In a person\'s row: the value their last mark left. Writers: phoneCommsService setConversationRead / setLinesRead only',
  },
]);
const label = (t) => (t.column ? `${t.table}.${t.column}` : `${t.table} (table)`);

/** Everything that must not change, and each target's comment. */
async function state(conn) {
  const [cols] = await conn.query(
    `SELECT TABLE_NAME AS tbl, COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra,
            ORDINAL_POSITION AS pos, COLLATION_NAME AS coll, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?) ORDER BY TABLE_NAME, ORDINAL_POSITION`, [TABLES]);
  const [tabs] = await conn.query(
    `SELECT TABLE_NAME AS tbl, ENGINE AS engine, TABLE_COLLATION AS coll, TABLE_COMMENT AS comment
       FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?) ORDER BY TABLE_NAME`, [TABLES]);
  if (tabs.length !== TABLES.length) throw new Error(`expected the tables ${TABLES.join(', ')} here, found ${tabs.map((t) => t.tbl).join(', ') || 'none'}`);
  const [idx] = await conn.query(
    `SELECT TABLE_NAME AS tbl, INDEX_NAME AS name, NON_UNIQUE AS nu, SEQ_IN_INDEX AS seq, COLUMN_NAME AS col
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?) ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`, [TABLES]);
  const dflt = (c) => (c.dflt === null ? 'NULL' : c.dflt);
  const of = (t) => (t.column ? cols.find((c) => c.tbl === t.table && c.name === t.column) : tabs.find((x) => x.tbl === t.table));
  const isTarget = (tbl, column) => TARGETS.some((t) => t.table === tbl && t.column === column);
  return {
    fixed: [
      ...tabs.map((t) => `${t.tbl}|${t.engine}|${t.coll}${isTarget(t.tbl, null) ? '' : `|${t.comment}`}`),
      ...cols.map((c) => `${c.tbl}.${c.name}|${c.type}|${c.nullable}|${dflt(c)}|${c.extra}|${c.pos}|${c.coll}${isTarget(c.tbl, c.name) ? '' : `|${c.comment}`}`),
      ...idx.map((i) => `${i.tbl}:${i.name}:${Number(i.nu)}:${i.seq}:${i.col}`),
    ].join('\n'),
    get: (t) => {
      const x = of(t);
      return x && { comment: String(x.comment || ''), shape: t.column ? `${x.type}|${x.nullable}|${dflt(x)}|${x.coll || null}` : null };
    },
  };
}

/** The targets still to rewrite. Throws on anything unexpected. */
function pending(st) {
  return TARGETS.filter((t) => {
    const x = st.get(t);
    if (!x) throw new Error(`${label(t)} is not here — this is not the expected database`);
    if (t.column && x.shape !== t.shape) throw new Error(`${label(t)} is ${x.shape}, expected ${t.shape} — not rewriting a column of another shape`);
    if (x.comment === t.now) return false;
    if (x.comment !== t.old) throw new Error(`${label(t)} has a comment that is neither the old nor the new one — read it before changing it:\n  ${x.comment}`);
    return true;
  });
}

async function run(conn, { apply = false, say = console.log } = {}) {
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const before = await state(conn);
  const todo = pending(before);
  say(`comments to rewrite: ${todo.map(label).join(', ') || 'none'}`);
  if (!todo.length) { say('\nGO — the comments already say read state is shared; nothing to do.'); return { ok: true, changed: [] }; }
  if (!apply) { say('\nGO — CHECK passed, nothing written. --apply rewrites these comments and nothing else.'); return { ok: true, changed: [] }; }
  for (const t of todo) {
    await conn.query(t.column
      ? `ALTER TABLE \`${t.table}\` MODIFY COLUMN \`${t.column}\` ${t.ddl} COMMENT ?, ALGORITHM=INPLACE, LOCK=NONE`
      : `ALTER TABLE \`${t.table}\` COMMENT = ?, ALGORITHM=INPLACE, LOCK=NONE`, [t.now]);
    const after = await state(conn);
    if (after.fixed !== before.fixed) throw new Error(`something besides the comment of ${label(t)} changed:\nwas\n${before.fixed}\nnow\n${after.fixed}`);
    if (after.get(t).comment !== t.now) throw new Error(`the comment of ${label(t)} is not the new one after the ALTER`);
    say(`  ✓ ${label(t)}`);
  }
  if (pending(await state(conn)).length) throw new Error('a comment is still the old one after the run');
  say('\nGO — the comments say read state is shared; nothing else changed.');
  return { ok: true, changed: todo.map(label) };
}

module.exports = { run, TARGETS, state, pending };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const argv = process.argv.slice(2);
  if (argv.some((a) => a !== '--apply') || argv.length > 1) {
    console.log(`Unknown arguments: ${argv.join(' ')}\n\nNO-GO — pass nothing (CHECK) or --apply. Nothing was changed.`);
    process.exit(1);
  }
  (async () => {
    let conn;
    try {
      const proxy = await ensureSqlProxy();
      if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      for (const k of ['host', 'user', 'database']) {
        if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
      }
      if (process.env.password == null) throw new Error('missing env var "password" (is .env present?)');
      conn = mysql.createConnection({
        host: process.env.host, port: process.env.port ? Number(process.env.port) : undefined,
        user: process.env.user, password: process.env.password,
        database: process.env.database, timezone: 'Z', connectTimeout: 15_000,
      }).promise();
      const r = await run(conn, { apply: argv.length === 1 });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — stopped. A ✓ above is what landed; rerun to resume.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}
