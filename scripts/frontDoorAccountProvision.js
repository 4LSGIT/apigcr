#!/usr/bin/env node
// scripts/frontDoorAccountProvision.js
//
/**
 * The front-door operator account — a MySQL account that holds exactly what
 * scripts/frontDoor.js needs to write a host: the tenant's `hosts`
 * table (read and write), its `app_settings` and `brands` tables (read), and
 * in the tenant registry the `tenants` table (read) and the `tenant_hosts`
 * table (read and write).
 *
 * ── WHY ──────────────────────────────────────────────────────────────────────
 * A host stage (`host`, `hostname add|status|remove`) writes the tenant's
 * `hosts` row and the registry's `tenant_hosts` row in ONE transaction on ONE
 * connection, so the account it runs as must reach both schemas. The app's
 * own account cannot read the registry, and must not be able to write it: an
 * account that writes `tenant_hosts` decides which tenant a host name is
 * entered as. Without this account the stages run as root. This one can do
 * nothing else: no DELETE anywhere, no DDL, no other table of the tenant, no
 * `tenant_credentials`, no write to `app_settings`.
 *
 * ── THE GRANTS (the whole list) ──────────────────────────────────────────────
 *   SELECT, INSERT, UPDATE  ON <tenant db>.hosts
 *   SELECT                  ON <tenant db>.app_settings
 *   SELECT, UPDATE (updated_by)  ON <tenant db>.brands
 *       (the stages write nothing to brands: they read a brand's row FOR
 *        UPDATE, and MySQL refuses a locking read without a write privilege
 *        on the table — one column that nothing reads is the least that works)
 *   SELECT                  ON <registry>.tenants
 *   SELECT, INSERT, UPDATE  ON <registry>.tenant_hosts
 * `app_settings` is the tenant's settings table, secrets included: this
 * account READS all of it, as the app's own account does (MySQL grants no
 * rows, and the columns the stages read are the ones holding every secret).
 * It cannot write it: the `secret` stage, which does, runs as the `.env`
 * account, without admin_user. It is an operator's account, kept by the
 * operator — never given to the service.
 *
 * ── USAGE ────────────────────────────────────────────────────────────────────
 *   admin_user=root admin_password=<root pw> \
 *     node scripts/frontDoorAccountProvision.js            # CHECK — read-only
 *
 *   HOSTS_DB_PASSWORD=<a new password> admin_user=root admin_password=<root pw> \
 *     node scripts/frontDoorAccountProvision.js --apply    # create + grant + verify
 *
 *   … --apply --rotate    # the account exists: set the NEW password and bring
 *                         # its grants back to the list above
 *
 * HOSTS_DB_USER (default `yc_hosts`) and HOSTS_DB_HOST (the host half of the
 * ACCOUNT name, default `%`) name the account. The registry schema is env
 * MASTER_DATABASE, else `yc_master`. The password comes from env only — never
 * a CLI argument, never printed. The connection is the `.env` login or the
 * admin_* overrides (admin_host, admin_port, admin_user, admin_password), the
 * way scripts/ycMasterCreate.js takes them: CREATE USER and GRANT need root.
 *
 * Then a host stage is run as the new account:
 *   admin_user=yc_hosts admin_password=<its password> node scripts/frontDoor.js hostname add …
 *
 * ── CONVENTIONS (CLAUDE.md "A migration that needs a session") ───────────────
 * ONE connection; read-only CHECK by default; --apply asserts the live state
 * (the five tables exist), writes, and VERIFIES the end state from SHOW GRANTS
 * — the account must hold exactly the list above, no line more; one GO / NO-GO
 * line. An account that exists is never given a password silently: --apply
 * without --rotate changes nothing on it (GO when its grants already match,
 * NO-GO when they do not). Existing grants are revoked line by line, the
 * grant option included, never by a global REVOKE ALL (Cloud SQL's root has
 * no rights on sys / mysql); an account holding a role, or the same name at
 * another host, is refused untouched. A run that stops between its ✓ lines
 * is finished by --apply --rotate.
 */
'use strict';

const path = require('path');
const { ensureAccount } = require('./reportGrantUserProvision');

const DEFAULT_USER = 'yc_hosts';
const DEFAULT_REGISTRY = 'yc_master';
const ACCOUNT_RE = /^[A-Za-z0-9_]{1,32}$/;
const ACCOUNT_HOST_RE = /^[A-Za-z0-9_.%~-]{1,255}$/;
const SCHEMA_RE = /^[a-z0-9_]{1,64}$/;
const PASSWORD_MIN = 20;

// A host stage reads the brand's row FOR UPDATE (the one lock that orders two writes for a brand), and
// MySQL refuses a locking read to an account with no write privilege on the table. One column is
// enough; this one changes nothing anyone reads.
const BRANDS_LOCK_COLUMN = 'updated_by';

const q = (id) => '`' + String(id).replace(/`/g, '``') + '`';
const quser = (u) => "'" + String(u).replace(/'/g, "''") + "'";

/** The whole grant list: [schema, table, privileges]. Frozen — the script grants nothing else. */
function plan(db, registry) {
  return Object.freeze([
    Object.freeze({ schema: db, table: 'hosts', privs: Object.freeze(['SELECT', 'INSERT', 'UPDATE']) }),
    Object.freeze({ schema: db, table: 'app_settings', privs: Object.freeze(['SELECT']) }),
    Object.freeze({ schema: db, table: 'brands', privs: Object.freeze(['SELECT', `UPDATE (${BRANDS_LOCK_COLUMN})`]) }),
    Object.freeze({ schema: registry, table: 'tenants', privs: Object.freeze(['SELECT']) }),
    Object.freeze({ schema: registry, table: 'tenant_hosts', privs: Object.freeze(['SELECT', 'INSERT', 'UPDATE']) }),
  ]);
}

const privSql = (priv) => priv.replace(/\(([^)]*)\)/, (_, cols) => '(' + cols.split(',').map((c) => q(c.trim())).join(', ') + ')');
const grantStatements = (p, account) => p.map((g) => `GRANT ${g.privs.map(privSql).join(', ')} ON ${q(g.schema)}.${q(g.table)} TO ${account}`);

// One SHOW GRANTS line of a plain grant: privileges, object, and whether it carries the grant option.
const GRANT_LINE = /^GRANT (.+) ON (.+) TO (?:'[^']*'|`[^`]*`)@(?:'[^']*'|`[^`]*`)( WITH GRANT OPTION)?$/;
/** 'SELECT, UPDATE (`a`, `b`)' → ['SELECT', 'UPDATE (a, b)'], sorted; privilege words upper-case, columns as written. */
function privList(text) {
  const out = [];
  let depth = 0; let cur = '';
  for (const ch of String(text)) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out.map((x) => {
    const t = x.trim().replace(/`/g, '');
    const at = t.indexOf('(');
    return at < 0 ? t.toUpperCase() : `${t.slice(0, at).trim().toUpperCase()} (${t.slice(at + 1).replace(/\)\s*$/, '').split(',').map((c) => c.trim()).join(', ')})`;
  }).sort();
}

/** One SHOW GRANTS line → { object: 'schema.table', privs: sorted[] }, or null when it is not a plain grant. */
function parseGrant(line) {
  const m = GRANT_LINE.exec(String(line).trim().replace(/;$/, ''));
  if (!m) return null;
  const privs = privList(m[1]);
  return { object: m[2].replace(/`/g, ''), privs: m[3] ? ['GRANT OPTION', ...privs].sort() : privs };
}

/**
 * SHOW GRANTS lines → the REVOKE statements that undo every one of them, the grant option included.
 * A line that is not a plain grant (a role, a partial revoke) THROWS: the caller builds this list
 * before it changes anything, so such an account is refused untouched.
 */
function revokesFor(lines, account) {
  const out = [];
  for (const line of lines) {
    const m = GRANT_LINE.exec(String(line).trim().replace(/;$/, ''));
    if (!m) throw new Error(`a grant line this script cannot undo: ${String(line).slice(0, 160)}`);
    if (m[1].trim().toUpperCase() !== 'USAGE') out.push(`REVOKE ${m[1]} ON ${m[2]} FROM ${account}`);
    if (m[3]) out.push(`REVOKE GRANT OPTION ON ${m[2]} FROM ${account}`);
  }
  return out;
}

/**
 * SHOW GRANTS lines against the plan → the differences, as sentences. Empty = the
 * account holds exactly the list. `GRANT USAGE ON *.*` is the account existing.
 */
function grantDiff(lines, p) {
  const want = new Map(p.map((g) => [`${g.schema}.${g.table}`, privList(g.privs.join(', ')).join(', ')]));
  const out = [];
  const seen = new Set();
  for (const line of lines) {
    const g = parseGrant(line);
    if (!g) { out.push(`a grant line this script cannot read: ${String(line).slice(0, 160)}`); continue; }
    if (g.object === '*.*' && g.privs.join(', ') === 'USAGE') continue;
    const have = g.privs.join(', ');
    if (!want.has(g.object)) { out.push(`holds ${have} on ${g.object}, which is not in the list`); continue; }
    seen.add(g.object);
    if (want.get(g.object) !== have) out.push(`holds ${have} on ${g.object}; the list says ${want.get(g.object)}`);
  }
  for (const [object, privs] of want) if (!seen.has(object)) out.push(`lacks ${privs} on ${object}`);
  return out;
}

/** The five tables must exist: a grant on a missing table succeeds and means nothing. */
async function missingTables(conn, p) {
  const out = [];
  for (const g of p) {
    const [rows] = await conn.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? LIMIT 1', [g.schema, g.table]);
    if (!rows.length) out.push(`${g.schema}.${g.table}`);
  }
  return out;
}

/** → { known: false } when this login cannot read mysql.user, else { known: true, exists, lines } */
async function accountState(conn, { account, userName, userHost }) {
  let exists;
  try {
    const [[row]] = await conn.query('SELECT COUNT(*) AS n FROM mysql.user WHERE user = ? AND host = ?', [userName, userHost]);
    exists = Number(row.n) > 0;
  } catch (err) {
    if (err && /DENIED/.test(String(err.code))) return { known: false };
    throw err;
  }
  const [others] = await conn.query('SELECT host FROM mysql.user WHERE user = ? AND host <> ? ORDER BY host', [userName, userHost]);
  const otherHosts = others.map((r) => String(r.host));
  if (!exists) return { known: true, exists: false, lines: [], otherHosts };
  const [shown] = await conn.query(`SHOW GRANTS FOR ${account}`);
  return { known: true, exists: true, lines: shown.map((r) => String(Object.values(r)[0])), otherHosts };
}

/**
 * CHECK (default) or --apply. `conn` is ONE mysql2 promise connection.
 * opts: { apply, rotate, db, registry, userName, userHost, password, log }
 * → { ok }
 */
async function run(conn, opts) {
  const { apply = false, rotate = false, db, registry = DEFAULT_REGISTRY, userName = DEFAULT_USER, userHost = '%', password = null, log = console.log } = opts;
  if (!ACCOUNT_RE.test(String(userName))) throw new Error('HOSTS_DB_USER must be 1-32 characters of [A-Za-z0-9_]');
  if (!ACCOUNT_HOST_RE.test(String(userHost))) throw new Error('HOSTS_DB_HOST is not an account host');
  if (!SCHEMA_RE.test(String(db))) throw new Error('the tenant database name (env database) is not lower-case [a-z0-9_]');
  if (!SCHEMA_RE.test(String(registry))) throw new Error('the registry schema name (env MASTER_DATABASE) is not lower-case [a-z0-9_]');
  if (db === registry) throw new Error('the tenant database and the registry are the same schema — this connection is pointed at the registry');
  const account = `${quser(userName)}@${quser(userHost)}`;
  const p = plan(db, registry);
  const grants = grantStatements(p, account);

  log(`Front-door operator account: ${account} — tenant database ${q(db)}, registry ${q(registry)}`);
  log(`Mode: ${apply ? 'APPLY' : 'CHECK (read-only)'}\n`);
  log('The grants, all of them:');
  for (const g of grants) log(`  ${g};`);
  log('');

  // The login is judged first: information_schema hides a table from a login that holds nothing on
  // it, so a weak login asked about the tables would be told the registry is missing.
  const st = await accountState(conn, { account, userName, userHost });
  if (!st.known) {
    log(`NO-GO — this login cannot read mysql.user, so it cannot say whether ${account} exists, and it could not create it. Run as root: admin_user=root admin_password=<root pw> in front of the command. Nothing was changed.`);
    return { ok: false };
  }

  const missing = await missingTables(conn, p);
  if (missing.length) {
    log(`NO-GO — missing: ${missing.join(', ')}. A grant on a table that is not there means nothing. ${missing.some((t) => t.startsWith(registry + '.')) ? 'The registry is made by scripts/ycMasterCreate.js. ' : ''}Nothing was changed.`);
    return { ok: false };
  }
  if (st.otherHosts.length) {
    log(`NO-GO — the name ${userName} is also an account at ${st.otherHosts.map((h) => `'${h}'`).join(', ')}. MySQL picks the most specific host for a login, so that account, not ${account}, may be the one a stage runs as, with grants this script does not read. Drop it or name it (HOSTS_DB_HOST). Nothing was changed.`);
    return { ok: false };
  }
  const diff = st.exists ? grantDiff(st.lines, p) : [];
  if (st.exists) {
    log(`${account} exists.${diff.length ? ' Its grants differ from the list:' : ' Its grants are exactly the list.'}`);
    for (const d of diff) log(`  ! ${d}`);
  } else {
    log(`${account} does not exist.`);
  }

  if (!apply) {
    if (!st.exists) log(`\nGO (CHECK only) — nothing was changed. Next: HOSTS_DB_PASSWORD=<a new password> … node scripts/frontDoorAccountProvision.js --apply`);
    else if (diff.length) log(`\nNO-GO (CHECK only) — ${account} holds something other than the list. Nothing was changed. To set a new password and bring the grants back to the list: … --apply --rotate`);
    else log(`\nGO (CHECK only) — ${account} is as it should be. Nothing was changed.`);
    return { ok: !st.exists || !diff.length };
  }

  if (st.exists && !rotate) {
    if (!diff.length) { log(`\nGO — ${account} already holds exactly the list. Nothing was changed (its password included).`); return { ok: true }; }
    log(`\nNO-GO — ${account} exists with other grants, and --apply never touches an existing account without --rotate (which also sets a new password). Nothing was changed.`);
    return { ok: false };
  }
  if (!st.exists && rotate) {
    log(`\nNO-GO — ${account} does not exist; --rotate only changes an existing account. Run --apply without it. Nothing was changed.`);
    return { ok: false };
  }
  if (typeof password !== 'string' || password.length < PASSWORD_MIN) {
    log(`\nNO-GO — --apply needs HOSTS_DB_PASSWORD in the environment (never on the command line), at least ${PASSWORD_MIN} characters. Nothing was changed.`);
    return { ok: false };
  }

  // The revokes are worked out BEFORE the password is touched: an account holding something this
  // script cannot undo (a role) is refused as it stands.
  let revokes;
  try { revokes = st.exists ? revokesFor(st.lines, account) : []; } catch (err) {
    log(`\nNO-GO — ${account} holds ${err.message}. This script will not rotate an account it cannot bring back to the list: remove that by hand as root (or drop the account and run --apply). Nothing was changed.`);
    return { ok: false };
  }
  const made = await ensureAccount(conn, { account, userName, userHost, password, rotate });
  if (!made.ok) { log(`\nNO-GO — ${made.reason}`); return { ok: false }; }
  log(`✓ ${made.did} ${account}`);
  for (const rv of revokes) { await conn.query(rv); log(`✓ ${rv.replace(/ FROM .*$/, '')}`); }
  for (const g of grants) { await conn.query(g); log(`✓ ${g.replace(/ TO .*$/, '')}`); }
  await conn.query('FLUSH PRIVILEGES');
  log('✓ FLUSH PRIVILEGES');

  const after = await accountState(conn, { account, userName, userHost });
  const left = after.exists ? grantDiff(after.lines, p) : ['the account is not there'];
  log('\nSHOW GRANTS:');
  for (const l of after.lines) log(`  ${l}`);
  if (left.length) {
    for (const d of left) log(`  ! ${d}`);
    log(`\nNO-GO — the end state is not the list. Do not use ${account} until it is: read the lines above; --apply --rotate runs the whole thing again with a new password.`);
    return { ok: false };
  }
  log(`\nGO — ${account} holds exactly the list. Next: admin_user=${userName} admin_password=<its password> node scripts/frontDoor.js check`);
  return { ok: true };
}

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const argv = process.argv.slice(2);
  const known = new Set(['--apply', '--rotate']);

  const adminHost = process.env.admin_host || process.env.host;
  const adminPort = process.env.admin_port ? Number(process.env.admin_port) : undefined;
  const adminUser = process.env.admin_user || process.env.user;
  const adminPass = process.env.admin_password !== undefined ? process.env.admin_password : process.env.password;
  const db = process.env.database;

  (async () => {
    let conn;
    try {
      const stray = argv.filter((a) => !known.has(a));
      if (stray.length) throw new Error(`unknown argument ${stray[0].slice(0, 40)} — the account's name and password come from env (HOSTS_DB_USER, HOSTS_DB_PASSWORD), never the command line`);
      for (const [k, v] of Object.entries({ host: adminHost, user: adminUser, database: db })) {
        if (!v) throw new Error(`missing connection env "${k}" (is .env present?)`);
      }
      try {
        const { ensureSqlProxy } = require('./ensure-sql-proxy');
        const proxy = await ensureSqlProxy();
        if (proxy && proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      } catch (e) {
        if (/proxy is not working/.test(e.message)) throw e;
        // ensure-sql-proxy is inert without DEV_SQL_PROXY_INSTANCE — ignore.
      }
      conn = mysql
        .createConnection({
          host: adminHost, ...(adminPort ? { port: adminPort } : {}), user: adminUser, password: adminPass,
          database: db, timezone: 'Z', connectTimeout: 15_000,
        })
        .promise();
      const r = await run(conn, {
        apply: argv.includes('--apply'), rotate: argv.includes('--rotate'), db,
        registry: String(process.env.MASTER_DATABASE || '').trim() || DEFAULT_REGISTRY,
        userName: process.env.HOSTS_DB_USER || DEFAULT_USER, userHost: process.env.HOSTS_DB_HOST || '%',
        password: process.env.HOSTS_DB_PASSWORD || null,
      });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — could not ${conn ? 'finish' : 'start'}. Nothing was changed unless a ✓ line says so.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}

module.exports = { run, plan, grantStatements, parseGrant, privList, revokesFor, grantDiff, BRANDS_LOCK_COLUMN, missingTables, accountState, DEFAULT_USER, DEFAULT_REGISTRY, PASSWORD_MIN };
