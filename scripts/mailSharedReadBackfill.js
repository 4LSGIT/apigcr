#!/usr/bin/env node
// scripts/mailSharedReadBackfill.js
//
/**
 * Migadu-native E3a — the SHARED read rows of the mail that was read while read
 * state was one person's own. A message is read for everyone when
 * mail_read_state holds a row for it with user = -1 (SHARED_READER in
 * lib/mailReadState.js; spelled out here, a test holds the two equal, so this
 * file loads no app module and the migrate runner has nothing to warn of). This writes that row, once, for every message some
 * person has read: read_at = the earliest of their own rows. It inserts shared
 * rows and nothing else — no person's row is written, changed or deleted.
 *
 *   node scripts/tenants.js migrate scripts/mailSharedReadBackfill.js            # CHECK, every tenant (read-only)
 *   node scripts/tenants.js migrate scripts/mailSharedReadBackfill.js --apply    # write
 *
 * WHEN. Once BEFORE the backend deploys: the code before it binds a real user
 * id everywhere it reads the table, so it does not see these rows. And once
 * RIGHT AFTER the deploy, for what people read through the old code in between
 * — with the time the first run printed:
 *
 *   … --apply -- --since <time>
 *
 * WHY --since. Once the new code is live, a message with personal rows and no
 * shared row can also be one somebody marked UNREAD (their rows stay, as
 * history), and it looks the same in the table. So once the table holds shared
 * rows, a run that would write anything must say from when: it takes the
 * messages somebody read at or after that time. Without it the run is a NO-GO
 * and writes nothing. A time later than the run itself is refused too (a local
 * time typed with a Z would skip everything and still say GO).
 *
 * TWO GAPS between the runs, both short if the second run follows the deploy at once:
 *   - a message read after <time> and marked unread through the NEW code before
 *     the second run is marked read again by it;
 *   - a message marked unread through the OLD code after the first run stays read
 *     for everyone: that code deletes only the person's own row, and the shared
 *     row the first run wrote is still there. Mark unread again puts it right.
 *
 * SENT COPIES, accepted (Fred's rule is one state for everyone; E3a review). The
 * code before the deploy marked a send read for its sender on EVERY copy they
 * could read, the copy that arrived in another mailbox included. Such an inbox
 * copy, opened by nobody, becomes read for everyone here. They are not left out:
 * the table cannot tell them from a copy the sender really opened. Both runs
 * print how many there are (SMTP sends; a Gmail send has no Message-ID here, and
 * its Gmail id is no other account's).
 *
 * CHECK (default) prints the messages read by somebody that have no shared row,
 * and the shared rows present. One INSERT … SELECT, so a stopped run wrote all
 * of it or nothing; a rerun finds nothing left. Rows whose message is gone are
 * left alone. ONE connection from the environment; session UTC, READ COMMITTED
 * (the SELECT takes no locks: people keep reading mail), lock_wait_timeout and
 * innodb_lock_wait_timeout 10. Ends on ONE GO / NO-GO line.
 */
'use strict';

const path = require('path');

const SHARED_READER = -1; // = lib/mailReadState.js (tests/mailSharedRead.mysql.test.js)

const SINCE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** Messages somebody has read (from `since` on, when given) that have no shared row. */
function candidates(since) {
  return {
    sql: `FROM mail_read_state p
          JOIN mail_messages m ON m.id = p.message_fk
          LEFT JOIN mail_read_state s ON s.user = ? AND s.message_fk = p.message_fk
         WHERE p.user <> ? AND s.message_fk IS NULL`
      + (since ? ' AND EXISTS (SELECT 1 FROM mail_read_state n WHERE n.message_fk = p.message_fk AND n.user <> ? AND n.read_at >= ?)' : ''),
    params: since ? [SHARED_READER, SHARED_READER, SHARED_READER, since] : [SHARED_READER, SHARED_READER],
  };
}

async function count(conn, since, before = null) {
  const c = candidates(since);
  const [[r]] = await conn.query(
    `SELECT COUNT(DISTINCT p.message_fk) AS n ${c.sql}${before ? ' AND p.read_at < ?' : ''}`,
    before ? [...c.params, before] : c.params);
  return Number(r.n);
}
/** Of the candidates: a copy that ARRIVED in another mailbox of mail the same person sent, read by nobody else (SENT COPIES, header). */
async function arrivedCopies(conn, since) {
  const c = candidates(since);
  const [[r]] = await conn.query(
    `SELECT COUNT(DISTINCT p.message_fk) AS n ${c.sql}
        AND p.user > 0
        AND EXISTS (SELECT 1 FROM mail_sends sent JOIN mailboxes b ON b.id = sent.mailbox_id
                     WHERE sent.user = p.user AND sent.message_id = m.message_id AND m.mailbox_id <> COALESCE(b.alias_of, b.id))
        AND NOT EXISTS (SELECT 1 FROM mail_read_state o WHERE o.message_fk = p.message_fk AND o.user > 0 AND o.user <> p.user)`,
    c.params);
  return Number(r.n);
}
async function sharedRows(conn) {
  const [[r]] = await conn.query('SELECT COUNT(*) AS n FROM mail_read_state WHERE user = ?', [SHARED_READER]);
  return Number(r.n);
}

/** CHECK (apply:false) or write (apply:true). `since`: '2026-01-31T00:00:00Z' or null. → { ok, line, inserted, started } */
async function run(conn, { apply = false, since = null, say = console.log } = {}) {
  const done = (ok, line, inserted = 0, started = null) => { say(`\n${line}`); return { ok, line, inserted, started }; };
  if (since !== null && (!SINCE_RE.test(since) || Number.isNaN(Date.parse(since)))) {
    return done(false, 'NO-GO — --since must be a UTC time like 2026-01-31T09:30:00Z. Nothing was changed.');
  }
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 10');
  await conn.query('SET SESSION innodb_lock_wait_timeout = 10');
  await conn.query('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED');
  const sinceSql = since && since.replace('T', ' ').replace('Z', '');

  const [[{ started }]] = await conn.query("SELECT DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%sZ') AS started");
  if (since && since > started) return done(false, `NO-GO — --since ${since} is later than now (${started} UTC). Give the UTC time the first run printed. Nothing was changed.`);
  const shared = await sharedRows(conn);
  const all = await count(conn, null);
  const todo = since ? await count(conn, sinceSql) : all;
  say(`messages read by somebody with no shared row: ${all}`);
  if (since) say(`  of them, read by somebody at or after ${since}: ${todo}`);
  say(`${await arrivedCopies(conn, sinceSql)} of these are copies that arrived in another mailbox of mail the same person sent; they become read for everyone`);
  say(`shared rows present: ${shared}`);

  const again = `Right after the backend is deployed, run once more with: --apply -- --since ${started} (several tenants: the earliest time printed).`;
  if (!todo) {
    return done(true, `GO — nothing to write${since && all ? ` (the other ${all} were read before ${since}: marked unread since, and left so)` : ''}.${since || shared ? '' : ` ${again}`}`, 0, started);
  }
  if (shared && !since) {
    return done(false, `NO-GO — shared rows are already here, so some of these ${all} may be messages somebody marked unread. Run it again with the time the first run printed: -- --since <time>. Nothing was changed.`);
  }
  if (!apply) return done(true, `GO — CHECK passed, nothing written. --apply writes ${todo} shared row(s).`, 0, started);

  const c = candidates(sinceSql);
  const [r] = await conn.query(
    `INSERT IGNORE INTO mail_read_state (user, message_fk, read_at)
     SELECT ?, p.message_fk, MIN(p.read_at) ${c.sql} GROUP BY p.message_fk`,
    [SHARED_READER, ...c.params]);
  const inserted = Number(r.affectedRows) || 0;
  say(`  ✓ ${inserted} shared row(s) written`);

  // The end state, of what was there when the run began: people go on reading meanwhile.
  const left = await count(conn, sinceSql, started.replace('T', ' ').replace('Z', ''));
  if (left) return done(false, `NO-GO — ${left} message(s) read before the run still have no shared row. Run it again.`, inserted, started);
  const now = await sharedRows(conn);
  say(`shared rows present: ${now}`);
  return done(true, since
    ? 'GO — every message read since then is read for everyone.'
    : `GO — every message read so far is read for everyone. ${again}`, inserted, started);
}

/** argv → { apply, since } or { error }. */
function parseArgs(argv) {
  const out = { apply: false, since: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--apply' && !out.apply) out.apply = true;
    else if (argv[i] === '--since' && out.since === null && argv[i + 1]) out.since = argv[++i];
    else return { error: `Unknown or malformed arguments: ${argv.join(' ')}` };
  }
  return out;
}

module.exports = { run, parseArgs, candidates, SHARED_READER };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    console.log(`${args.error}\n\nNO-GO — pass nothing (CHECK), --apply, and --since <UTC time> on the second run. Nothing was changed.`);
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
      const r = await run(conn, { apply: args.apply, since: args.since });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — could not ${conn ? 'finish' : 'connect'}. Nothing was changed unless a line above says ✓.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}
