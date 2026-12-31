#!/usr/bin/env node
// scripts/hostsS12AdoptedAtComment.js
//
/**
 * hosts-s12 — the COMMENT of hosts.cf_adopted_at. It said the mark is set when
 * "a host the app already served" was attached as a client hostname. Since
 * hosts-s12 `hostname add --adopt` also takes an active PORTAL row, which
 * nothing served before its tenant's DNS record. The comment now says both.
 * Comment only: type, nullability, default, position, keys and rows stay as
 * they are. The app reads neither the column nor its comment.
 *
 *   node scripts/tenants.js migrate scripts/hostsS12AdoptedAtComment.js            # CHECK, every tenant (read-only)
 *   node scripts/tenants.js migrate scripts/hostsS12AdoptedAtComment.js --apply
 *
 * Order does not matter against the backend. The old text is frozen below
 * (it is the one scripts/hostsS5eAdoptedAt.js wrote). A comment already new is
 * left; one that is neither is refused, not rewritten. The ALTER says
 * ALGORITHM=INPLACE, LOCK=NONE, so the server refuses rather than copy the
 * table. ONE connection, lock_wait_timeout 5; a rerun resumes. Ends on ONE
 * GO / NO-GO line. Record: ref/migrations/2026-12-31_hosts_s12_adopted_at_comment.sql.
 */
'use strict';

const path = require('path');

const TABLES = ['hosts'];
// `ddl`: the column without its comment. `shape`: type|nullable|default|collation.
const TARGETS = Object.freeze([
  {
    table: 'hosts', column: 'cf_adopted_at', ddl: 'datetime DEFAULT NULL', shape: 'datetime|YES|NULL|null',
    old: "UTC. Set when a host the app already served (an active row) was attached as a client hostname (scripts/frontDoor.js hostname add --adopt), in the statement that writes cf_custom_hostname_id. While set, that script never switches the row off: hostname remove refuses it. Cleared, with the id, by hostname release. NULL = not adopted. Written and read by that script only: the app does not read it",
    now: "UTC. Set when an ACTIVE row — a public host the app already served, or a portal row — was attached as a custom hostname (scripts/frontDoor.js hostname add --adopt), in the statement that writes cf_custom_hostname_id. While set, that script never switches the row off: hostname remove refuses it. Cleared, with the id, by hostname release. NULL = not adopted. Written and read by that script only: the app does not read it",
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
  if (!todo.length) { say('\nGO — the comment of hosts.cf_adopted_at already names a portal row; nothing to do.'); return { ok: true, changed: [] }; }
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
  say('\nGO — the comment of hosts.cf_adopted_at names a portal row; nothing else changed.');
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
