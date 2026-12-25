#!/usr/bin/env node
// scripts/roGrantsProvision.js
//
/**
 * The read-only SQL account reads table by table, and not the credential and
 * token tables (MCP OAuth P1c — ref/MCP_OAUTH_DESIGN.md §12; lib/roGrants.js).
 *
 * MySQL cannot take one table out of a database-wide grant, so this replaces
 * the account's `GRANT SELECT ON <db>.*` with SELECT on every table and view,
 * each granted whole, except lib/roGrants WITHHELD and what classify() finds
 * to look like one. It also gives the APP account GRANT OPTION on the
 * database, so the app grants a table a later migration adds
 * (lib/roGrants.reconcile, at boot and before a read-only query).
 *
 *   WHAT GRANT OPTION MEANS: MySQL has no "may pass on SELECT only". The app
 *   account can pass on, and take away, ANY right it holds on this database,
 *   to and from any existing account; a GRANT typed in the SU database console
 *   works too. That includes its own rights: a REVOKE mistyped in the console
 *   can lock the app out of its database, and root then grants them again
 *   (ref/INFRA_GCP.md, the accounts step). It cannot create accounts and gains
 *   no right over data it did not have. lib/roGrants.js is the only app code
 *   that issues a GRANT, and only ever SELECT on one table to the read-only
 *   account.
 *
 * ── BEFORE --apply ────────────────────────────────────────────────────────────
 *   - `users` no longer has password_hash, reset_token, reset_expires (the
 *     script refuses while it does: `users` is granted whole).
 *   - The build that holds lib/roGrants.js is LIVE (GET /api/version). Until it
 *     is, nothing grants a table a migration adds, and after this script such a
 *     table would be unreadable. That build alerts RO_GRANTS_OVER at each boot
 *     until this script has run: expected, and the reason to run it soon after.
 *   - The read-only account holds SELECT and nothing else. When it holds another
 *     right, a role, a proxy line, or a right on another database, the script
 *     refuses and changes nothing: root revokes that by hand (SHOW GRANTS FOR it
 *     lists it). The app's own upkeep is not stopped by the last two (they can
 *     be put on an account from outside this database); here root is at hand.
 *   - The app account holds its rights on this database in ONE grant whose
 *     database name is exact for this server (below). Otherwise the script
 *     refuses: giving GRANT OPTION on a name that is a pattern would give it
 *     over every database the pattern covers, and a second grant beside it on
 *     the exact name would be read by the server INSTEAD of the first.
 *
 * ── THE DATABASE'S NAME IN A GRANT ON THE WHOLE OF IT ─────────────────────────
 * The server reads it in one of two ways, and the script asks which
 * (@@partial_revokes) before it plans anything; with no answer it does nothing.
 *   1  as written: `my_db`.* is that database alone, and `my\_db`.* names none
 *   0  as a pattern: `_` and `%` stand for other characters, so `my_db`.* also
 *      covers a database named like it, and `my\_db`.* is the exact one
 * A name with neither character reads the same either way. Every grant the
 * script reads is taken as this server takes it: one written for the other
 * setting is named in the output, never counted as held. What the script
 * writes: a table grant (its database name is always as written), GRANT
 * OPTION on the app account's own exact grant, and the REVOKE of each
 * database-wide SELECT of the read-only account by the name it is stored under.
 *
 * ONE DATABASE: this handles the .env database and its two accounts. Another
 * tenant's database needs its own run, with that database and those accounts
 * in the environment.
 *
 * ── USAGE (as root through the Auth Proxy; the other names from .env) ─────────
 *   admin_user=root admin_password=<root pw> node scripts/roGrantsProvision.js            # CHECK, read-only
 *   admin_user=root admin_password=<root pw> node scripts/roGrantsProvision.js --apply
 *
 *   The read-only account is .env `user_ro` (+ `password_ro`, used only to
 *   sign in AS it for the proof); the app account is APP_DB_USER, else .env
 *   `user`. RO_DB_HOST / APP_DB_HOST are the host halves of the ACCOUNT names
 *   and default to '%' (ref/INFRA_GCP.md §1).
 *
 * ── ORDER, AND WHY NOTHING GOES UNREADABLE ────────────────────────────────────
 *   0. sign in as the read-only account: without it nothing is written
 *   1. the table grants                     (the account now holds both kinds)
 *   2. GRANT OPTION to the app account
 *   3. the database-wide SELECT is revoked  (only now)
 *   4. the read-only account's open connections are closed: MySQL re-reads a
 *      database-wide right only at a connection's next USE, so one opened
 *      before step 3 would keep it. The app's own connections do a USE before
 *      every query (lib/roGrants.freshRights); this is for any other holder.
 *      It is done over the sign-in of step 0, kept open until here: an account
 *      may list and close its own connections without any privilege, where
 *      root without PROCESS sees none of them and does not say so. That
 *      connection has to find itself in the list, or the list is not believed.
 *      The pool opens new ones by itself; a query running then fails once.
 *   5. proof, signed in as the read-only account on a new connection.
 * Every run reads SHOW GRANTS and does only what is left, so after a failure
 * at any step the same command carries on from there.
 *
 * ── LOCKS (measured on MySQL 8.4) ─────────────────────────────────────────────
 * GRANT and REVOKE take no lock on the table they name: an open transaction or
 * a LOCK TABLES on it does not hold them up, and they do not hold it up. They
 * do take a global intention lock and the lock on MySQL's grant tables, so
 * they wait behind a FLUSH TABLES WITH READ LOCK (a backup) or another GRANT.
 * lock_wait_timeout is 5 s here, and no call waits longer than 20 s.
 *
 * ── UNDOING IT, as root ───────────────────────────────────────────────────────
 *   GRANT SELECT ON `<db>`.* TO '<user_ro>'@'%';
 *   REVOKE GRANT OPTION ON `<db>`.* FROM '<app user>'@'%';
 * In the GRANT, <db> is the name that is exact for the server (above): as it
 * is when SELECT @@partial_revokes answers 1; with a backslash before each `_`
 * and `%` when it answers 0. In the REVOKE it is spelled as SHOW GRANTS shows
 * the app account's grant (`my\_db` and `my_db` are two rows).
 * The table grants may stay. The app then alerts RO_GRANTS_OVER at each boot.
 *
 * One line at the end, which names the next command: GO (exit 0), GO-PENDING
 * (the grants are switched, but a connection opened before may still hold the
 * old right; exit 1) or NO-GO (exit 1). No password is printed.
 */
'use strict';

const path = require('path');
const ro = require(path.join(__dirname, '..', 'lib', 'roGrants'));
const { SECRET_COLUMNS } = require('../lib/userSecrets');       // what must be gone from `users` first

const CALL_MS = 20 * 1000;
const LOCK_WAIT_S = 5;
const REFUSED = 1142;              // ER_TABLEACCESS_DENIED_ERROR
const NO_SUCH_THREAD = 1094;
const CLOSE_WAIT_MS = 3000;        // how long a closed connection may take to leave the list
const CHECK_CMD = 'node scripts/roGrantsProvision.js';
const APPLY_CMD = `${CHECK_CMD} --apply`;

const { q } = ro;
// a grant on the whole database whose name this server does not read as this database alone (lib/roGrants.js reachOf)
const REACH = Object.freeze({
  wide: 'this server reads as a pattern that may cover other databases too',
  inert: 'this server does not read as this database (it was written for the other setting and reaches nothing now)',
  unknown: 'may or may not be this database on this server',
});
const acct = (name, host) => ro.accountOf(`${name}@${host}`);

/** The connection with a time limit on every statement. */
const bounded = (conn) => ro.bounded(conn, CALL_MS);

/**
 * Close every other connection of the account `c` is signed in as.
 * → { closed, left }: left = how many are still there, or null when it cannot be known.
 */
async function closeOthers(c) {
  const list = async () => {
    const [rows] = await c.query("SELECT ID AS id, ID = CONNECTION_ID() AS me FROM information_schema.PROCESSLIST WHERE USER = SUBSTRING_INDEX(CURRENT_USER(), '@', 1)");
    return rows.some((r) => Number(r.me) === 1) ? rows.filter((r) => Number(r.me) !== 1).map((r) => Number(r.id)) : null;
  };
  const before = await list();
  if (before === null) return { closed: 0, left: null };
  for (const id of before) {
    try { await c.query(`KILL CONNECTION ${id}`); } catch (e) { if (e.errno !== NO_SUCH_THREAD) console.error(`could not close connection ${id}: ${e.code || e.message}`); }
  }
  // KILL only asks: the thread leaves the list a moment later. Ids that were not there before were opened after the revoke.
  for (const end = Date.now() + CLOSE_WAIT_MS; ;) {
    const now = await list();
    if (now === null) return { closed: 0, left: null };
    const left = before.filter((id) => now.includes(id)).length;
    if (!left || Date.now() > end) return { closed: before.length - left, left };
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * Signed in as the read-only account: each withheld object is refused with
 * errno 1142 in every one of these forms, and an ordinary table reads.
 * `joins`: { withheld name: { table, column } } — an ordinary table sharing a column with it.
 * → null, or what went wrong.
 */
async function prove(c, { db, cls, joins }) {
  const held = await ro.heldBy(c, db);
  const [seen] = await c.query('SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?', [db]);
  const { missing, over } = ro.compare(cls, held, seen.map((r) => r.name));
  if (over.length) return `it still holds: ${over.join('; ').slice(0, 300)}`;
  if (missing.length) return `not granted: ${missing.slice(0, 10).join(', ')} (${missing.length})`;
  await c.query('SELECT 1 FROM users LIMIT 1');
  for (const { name, why } of cls.withheld) {
    const w = q(name);
    const forms = [
      `SELECT 1 FROM ${w} LIMIT 1`,
      `SELECT * FROM ${w} LIMIT 1`,
      `SELECT 1 FROM users WHERE EXISTS (SELECT 1 FROM ${w})`,
      `SELECT 1 FROM users NATURAL JOIN ${w} LIMIT 1`,
      `EXPLAIN SELECT * FROM ${w}`,
      `EXPLAIN FORMAT=TREE SELECT * FROM ${w}`,
      `EXPLAIN FORMAT=JSON SELECT * FROM ${w}`,
      `EXPLAIN ANALYZE SELECT * FROM ${w} LIMIT 1`,
      `SHOW CREATE TABLE ${w}`,
    ];
    if (joins[name]) {
      const { table, column } = joins[name];
      forms.push(`SELECT 1 FROM ${q(table)} JOIN ${w} USING (${q(column)}) LIMIT 1`);
      forms.push(`EXPLAIN FORMAT=TREE SELECT 1 FROM ${q(table)} JOIN ${w} USING (${q(column)})`);
    } else if (why === 'listed') return `no ordinary table shares a column with ${name}: the USING proof cannot be made`;
    for (const sql of forms) {
      let errno = 0;
      try { await c.query(sql); } catch (e) { errno = e.errno || e.code || 'no code'; }
      if (errno !== REFUSED) return `${sql.replace(/ (?:LIMIT 1)$/, '')} was ${errno === 0 ? 'NOT refused' : `answered with error ${errno}, not ${REFUSED}`}`;
    }
    const [[cols]] = await c.query('SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', [db, name]);
    if (Number(cols.n) !== 0) return `information_schema.COLUMNS lists ${name}`;
  }
  return null;
}

/** For each withheld object, an ordinary table that shares a column with it. */
async function joinPartners(conn, db, cls) {
  const [cols] = await conn.query('SELECT TABLE_NAME AS name, COLUMN_NAME AS col FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ?', [db]);
  const ordinary = new Set(cls.tables);
  const by = new Map();
  for (const r of cols) if (ordinary.has(r.name) && !by.has(r.col.toLowerCase())) by.set(r.col.toLowerCase(), r.name);
  const out = {};
  for (const { name } of cls.withheld) {
    const hit = cols.find((r) => r.name === name && by.has(r.col.toLowerCase()));
    if (hit) out[name] = { table: by.get(hit.col.toLowerCase()), column: hit.col };
  }
  return out;
}

/**
 * @param root   a root connection, database selected
 * @param opts   { apply, roUser, roHost, appUser, appHost, proveAs: async () => connection signed in as the read-only account, log }
 * → { ok, settled?, pending? }. Does not throw. pending: not ok — switched, but an older connection may still read.
 */
async function run(root, opts) {
  const log = opts.log || console.log;
  let stage = 'reading the grants';
  let wrote = false;
  const probes = [];
  const fail = (why, next) => {
    log(`\nNO-GO — ${why}. ${wrote ? 'What was done, if anything, stays; the script carries on from there' : 'Nothing was changed'}. Next: ${next || `put that right, then ${CHECK_CMD}`}`);
    return { ok: false };
  };
  const signIn = async () => { const c = await opts.proveAs(); probes.push(c); return bounded(c); };

  try {
    if (opts.roUser === opts.appUser) return fail('the read-only account and the app account are the same name');
    const roA = acct(opts.roUser, opts.roHost);
    const appA = acct(opts.appUser, opts.appHost);
    const conn = bounded(root);
    await conn.query(`SET SESSION lock_wait_timeout = ${LOCK_WAIT_S}`);

    const full = await ro.seenBy(conn);
    const { db } = full;
    const cls = ro.classify(full);
    const absent = ['users', ...ro.WITHHELD].filter((t) => !full.tables.includes(t));
    if (absent.length) return fail(`${db} has no table ${absent.join(', ')} — is it the right database?`);
    const left = (full.secretColumns.users || []).filter((c) => SECRET_COLUMNS.includes(c.toLowerCase()));
    if (left.length) return fail(`users still has ${left.join(', ')}: those columns are dropped first`);
    if (!cls.tables.includes('users')) return fail(`users would be withheld (${cls.withheld.find((w) => w.name === 'users').why})`);

    const roNow = await ro.heldBy(conn, db, roA);
    const appNow = await ro.heldBy(conn, db, appA);
    // how this server reads a database name in a grant on the whole of it: asked, never assumed
    if (typeof roNow.literal !== 'boolean' || appNow.literal !== roNow.literal) return fail('this server did not say how it reads a database name in a GRANT (SELECT @@partial_revokes did not answer 0 or 1): nothing is done on a guess');
    const appDb = appNow.dbLevel[0];
    const reads = (d) => (d.reach === 'exact' ? '' : ` [${d.on}: ${REACH[d.reach] || REACH.unknown}]`);

    log(`database ${db}: ${full.tables.length} tables and views; a database name in a GRANT is read ${roNow.literal ? 'as written (partial_revokes = 1)' : 'as a pattern (partial_revokes = 0)'}`);
    log(`read-only account ${roA}: database-wide ${roNow.dbLevel.map((d) => d.privs + reads(d)).join(' + ') || '(none)'}; ${Object.keys(roNow.tables).length} table grants`);
    log(`app account ${appA}: database-wide ${appNow.dbLevel.map((d) => d.privs + (d.grantOption ? ' WITH GRANT OPTION' : '') + reads(d)).join(' + ') || '(none)'}`);
    log('withheld:');
    for (const w of cls.withheld) log(`  ${w.name}${w.why === 'listed' ? '' : `   ← not on the list: ${w.why}. Drop it, or name the column in lib/roGrants.js KNOWN_COLUMNS`}`);

    // a line the app's upkeep only alerts for (lib/roGrants.js: imposed) is refused here all the same: root is at hand to take it away
    const stray = [...roNow.other, ...roNow.imposed.map((i) => i.line)];
    if (stray.length) return fail(`${roA} holds a grant this script does not expect: ${stray[0]} — root revokes it by hand`);
    const odd = roNow.dbLevel.find((d) => !ro.selectOnly(d));
    if (odd) return fail(`${roA} holds ${odd.privs}${odd.grantOption ? ' WITH GRANT OPTION' : ''} on the whole database, not SELECT alone: root revokes the rest by hand`);
    const oddTable = Object.entries(roNow.tables).find(([, g]) => !ro.selectOnly(g));
    if (oddTable) return fail(`${roA} holds ${oddTable[1].privs}${oddTable[1].grantOption ? ' WITH GRANT OPTION' : ''} on ${oddTable[0]}, not SELECT alone: root revokes the rest by hand`);
    const appOdd = appNow.dbLevel.find((d) => d.reach !== 'exact');
    if (appOdd) return fail(`${appA} holds ${appOdd.privs} under the name ${appOdd.on}, which ${REACH[appOdd.reach] || REACH.unknown}: root grants the app account its rights on ${ro.exactScope(db, roNow.literal)} and revokes that grant, then this script goes on`);
    if (appNow.dbLevel.length !== 1 || appDb.privs === 'USAGE') return fail(`${appA} does not hold its rights in one grant on ${db} — is APP_DB_USER the app's account?`);

    // 1: a grant on a withheld table, or one by column, is taken away; then every whole table that lacks one
    const no = cls.withheld.map((w) => w.name.toLowerCase());
    const taken = Object.entries(roNow.tables).filter(([t, g]) => no.includes(t.toLowerCase()) || g.privs !== 'SELECT').map(([t]) => t);
    const lacking = cls.tables.filter((t) => !roNow.tables[t] || taken.includes(t));
    const tablePlan = [
      ...taken.map((t) => `REVOKE SELECT ON ${q(db)}.${q(t)} FROM ${roA}`),
      ...ro.grantStatements(lacking, db, roA),
    ];
    // 2, 3: on the scope exactly as MySQL stores it — the app account's is the exact one (checked above); the read-only
    // account's rows go whatever their reach, each by the name it is stored under
    const appPlan = appDb.grantOption ? [] : [`GRANT USAGE ON ${appDb.on} TO ${appA} WITH GRANT OPTION`];
    const lastPlan = roNow.dbLevel.map((d) => `REVOKE SELECT ON ${d.on} FROM ${roA}`);
    const settled = !tablePlan.length && !appPlan.length && !lastPlan.length;

    log(`plan: ${lacking.length} table grants, ${taken.length} table grants taken away; GRANT OPTION for the app account: ${appPlan.length ? 'to give' : 'held'}; database-wide SELECT: ${lastPlan.length ? 'to revoke, last' : 'gone'}`);

    if (!opts.apply) {
      log(settled
        ? `\nGO — CHECK passed, nothing written: the grants are in place. CHECK cannot tell whether a connection opened before the switch is still open. Next: if the last --apply did not end in GO, ${APPLY_CMD} (it closes them and proves the end state); if it did, nothing`
        : `\nGO — CHECK passed, nothing written. Next: once the build with lib/roGrants.js is live, ${APPLY_CMD}`);
      return { ok: true, settled };
    }

    stage = 'signing in as the read-only account';
    if (typeof opts.proveAs !== 'function') return fail('--apply needs user_ro and password_ro in .env, to prove the end state signed in as the read-only account');
    const joins = await joinPartners(conn, db, cls);
    const early = await signIn();                    // kept open until step 4
    const me = await ro.whoIs(early);
    if (me.db !== db || ro.accountOf(me.user) !== roA) return fail(`user_ro signs in as ${me.user} on ${me.db}, not as ${roA} on ${db}`);

    stage = 'granting the tables';
    for (const sql of tablePlan) { wrote = true; await conn.query(sql); }
    log(`✓ 1. ${lacking.length} tables granted${taken.length ? `, ${taken.length} grants taken away` : ''}`);
    stage = 'giving the app account GRANT OPTION';
    for (const sql of appPlan) { wrote = true; await conn.query(sql); }
    log(`✓ 2. the app account holds GRANT OPTION`);
    stage = 'revoking the database-wide SELECT';
    for (const sql of lastPlan) { wrote = true; await conn.query(sql); }
    log('✓ 3. no database-wide SELECT');

    stage = "closing the read-only account's open connections";
    let shut;
    try { shut = await closeOthers(early); } catch (e) { log(`! 4. ${e.code || e.message}`); shut = { closed: 0, left: null }; }
    const pending = shut.left !== 0;
    log(!pending ? `✓ 4. ${shut.closed} other open connection(s) of the account closed, none left`
      : shut.left === null ? '! 4. the open connections of the account could not be listed: how many there are is UNKNOWN'
        : `! 4. ${shut.left} open connection(s) of the account could not be closed`);

    stage = 'the proof';
    const appAfter = await ro.heldBy(conn, db, appA);
    if (!appAfter.dbLevel.some((d) => d.on === appDb.on && d.grantOption && d.privs === appDb.privs)) return fail(`${appA} does not hold what it held, with GRANT OPTION`, APPLY_CMD);
    const wrong = await prove(await signIn(), { db, cls, joins });
    if (wrong) return fail(`signed in as ${roA}: ${wrong}`, APPLY_CMD);
    log(`✓ 5. signed in as ${roA}: ${cls.withheld.map((w) => w.name).join(', ')} refused (${REFUSED}) in every form; ${cls.tables.length} tables and views granted`);

    if (pending) {
      log(`\nGO-PENDING — the grants are switched, but ${shut.left === null ? 'connections' : `${shut.left} connection(s)`} opened before may still read what is withheld, until closed. Next: deploy a new revision (it replaces the app's connections), then ${APPLY_CMD}`);
      return { ok: false, pending: true };
    }
    log(`\nGO — ${roA} reads table by table, the withheld tables are refused by the database. Next: nothing (${CHECK_CMD} shows the grants at any time)`);
    return { ok: true };
  } catch (e) {
    return fail(`stopped at ${stage}: ${e && (e.message || e.code)}`, wrote ? APPLY_CMD : undefined);
  } finally {
    for (const c of probes) c.destroy();
  }
}

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2/promise');
  const e = process.env;
  const base = { host: e.admin_host || e.host, port: e.port ? Number(e.port) : undefined, database: e.database, timezone: 'Z', connectTimeout: 15 * 1000 };

  (async () => {
    let conn;
    try {
      const need = { host: base.host, database: base.database, admin_user: e.admin_user, admin_password: e.admin_password, user_ro: e.user_ro, 'APP_DB_USER or user': e.APP_DB_USER || e.user };
      for (const [k, v] of Object.entries(need)) if (!v) throw new Error(`missing "${k}" (admin_user / admin_password on the command line; the rest in .env)`);
      const proxy = await require('./ensure-sql-proxy').ensureSqlProxy();
      if (proxy && proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      conn = await mysql.createConnection({ ...base, user: e.admin_user, password: e.admin_password });
      const r = await run(conn, {
        apply: process.argv.includes('--apply'),
        roUser: e.user_ro, roHost: e.RO_DB_HOST || '%',
        appUser: e.APP_DB_USER || e.user, appHost: e.APP_DB_HOST || '%',
        proveAs: e.password_ro ? () => mysql.createConnection({ ...base, user: e.user_ro, password: e.password_ro }) : null,
      });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\nNO-GO — could not start: ${err.message}. Nothing was changed. Next: put that right, then ${CHECK_CMD}`);
      process.exitCode = 1;
    } finally {
      if (conn) conn.destroy();
    }
  })();
}

module.exports = { run };
