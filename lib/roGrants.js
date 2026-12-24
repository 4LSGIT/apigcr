// lib/roGrants.js
//
/**
 * What the read-only SQL account may read (MCP OAuth P1c —
 * ref/MCP_OAUTH_DESIGN.md §12).
 *
 * Once scripts/roGrantsProvision.js has run on a database, the account behind
 * /api/readonly/sql (startup/dbReadonly.js, env `user_ro`; a tenant's `ro`
 * credential) holds SELECT there table by table: every table and view, whole,
 * except the WITHHELD ones, which it is not granted at all. Whole tables only,
 * never a column list: a column grant does not keep the other columns' values
 * from a join or an EXPLAIN.
 *
 *   scripts/roGrantsProvision.js   the one-time switch, run as root
 *   reconcile(db, roDb)            at every boot (startup/init.js): a table a
 *                                  migration added is granted, so no root step
 *                                  follows a migration
 *   reconcileSoon(db, roDb)        the same before a read-only SQL query, at
 *                                  most once a minute (routes/api.readonly.js)
 *   freshRights(conn)              that query's connection holds the rights the
 *                                  account has NOW (below)
 *
 * WITHHELD is lib/sqlGuard.js SECRET_TABLES less TEXT_CHECK_ONLY — one list: a
 * table added there is withheld here in the same commit, and the grant it
 * already holds is then reported (below) until the script takes it away.
 *
 * A NEW SECRET TABLE: its name goes into SECRET_TABLES in a build that is LIVE
 * before the migration creates the table. SQL runs before the backend deploys,
 * so with both in one step the build still running would see an ordinary new
 * table and grant it.
 *
 * LOOK-ALIKES. A table that is on no list is still withheld, with one alert
 * per process and pool, when it (a) has a column named like a withheld table's
 * secret (LOOKALIKE_COLUMNS; `setting_key` is the settings history's), (b)
 * looks like the settings table: a name that starts with `app_settings_`, an
 * `is_secret` column beside a value column, or a `key` column beside `value`,
 * or (c) is a view whose definition names a SECRET table (app_settings
 * included) or another withheld object, or cannot be read. That is what keeps
 * a copy (`users_bak`) from being granted by the next boot. It goes by NAMES:
 * a copy whose columns were renamed, a copy that leaves the telling column out,
 * or a view that calls a stored function which reads the table, is not
 * recognised. KNOWN_COLUMNS lists the reviewed
 * exceptions.
 *
 * WHAT IS THERE is asked of the read-only account itself — SHOW GRANTS needs
 * no privilege — so nothing here reads mysql.*. In the steady state no GRANT
 * is issued.
 *
 * IT ONLY EVER ADDS. The app account can pass its rights on, and take them
 * back (the script gives it GRANT OPTION for this), but reconcile never
 * revokes: when the read-only account holds more than it should it throws
 * RO_GRANTS_OVER and grants NOTHING, so one grant too many stops all upkeep
 * until a person with root puts it right: with the script, or by hand when
 * what it holds is not SELECT (the script refuses that).
 *
 * WHERE IT RUNS: on the production service only (inProduction). A developer's
 * machine reaches the same database through a proxy, perhaps from an old
 * checkout with an old list; it never issues a GRANT. A tenant whose read-only
 * credentials are unset gets no upkeep: for the .env tenant reconcile skips,
 * for any other lib/tenantDb.js has no pool to give. Each tenant's database
 * needs its own run of the script, which handles the .env database alone.
 *
 * RIGHTS ON AN OPEN CONNECTION: MySQL applies a change of table rights at once,
 * but a database-wide right taken away stays with a connection until its next
 * USE. freshRights() issues one on every connection the SQL route takes, so a
 * pooled connection never outlives a revoke.
 *
 * Identifiers come from information_schema and CURRENT_USER() only, never from
 * a request; they are backtick-quoted all the same.
 */
'use strict';

const { SECRET_TABLES } = require('./sqlGuard');
const { SECRET_COLUMNS } = require('./userSecrets');
const { isTransient } = require('./dbTransientRetry');

// SECRET tables the account still reads: GET /api/readonly/settings serves the
// non-secret rows of app_settings on this pool (ref/plans.md: moving it off).
const TEXT_CHECK_ONLY = Object.freeze(['app_settings']);

/** The tables the read-only account is never granted. */
const WITHHELD = Object.freeze(SECRET_TABLES.filter((t) => !TEXT_CHECK_ONLY.includes(t)));

/** The withheld tables' credential, token and hash columns: a table holding one is not granted. */
const LOOKALIKE_COLUMNS = Object.freeze([
  ...SECRET_COLUMNS,                                 // user_secrets
  'token_hash', 'successor_enc',                     // mcp_tokens
  'request_hash',                                    // mcp_auth_requests
  'api_key',                                         // email_ingest_sources
  'setting_key',                                     // app_settings_versions
]);

/** Reviewed: a table that holds a column of that name for something else, and stays granted. */
const KNOWN_COLUMNS = Object.freeze({
  // the password of one action link, never a person's; the table is lib/sqlGuard's SENSITIVE tier
  cta_links: Object.freeze(['password_hash']),
});

const GRANT_LOCK_WAIT_S = 2;       // how long one GRANT may wait for a metadata lock (the server default is a year)
const GRANT_CALL_MS = 5 * 1000;    // …and for an answer at all
const READ_MS = 5 * 1000;          // how long one read of information_schema or SHOW GRANTS may take
const SOON_MS = 60 * 1000;         // reconcileSoon looks at most this often per read-only pool
const REMIND_MS = 24 * 60 * 60 * 1000;   // a state that stays wrong and stays the same is alerted again after this, not before
const SOON_WAIT_MS = 1500;         // …and never holds a request longer than this

const lower = (s) => String(s).toLowerCase();
const q = (id) => '`' + String(id).replace(/`/g, '``') + '`';
const lit = (s) => "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "''") + "'";

/** The Cloud Run service (it sets K_SERVICE on every instance), not a machine that says it is for development. */
const inProduction = (env) => !!env.K_SERVICE && env.ENVIRONMENT !== 'development';

/** A failure that goes away by itself: a dead or slow connection, a lock not had in time. */
const passing = (err) => isTransient(err) || !!err && err.code === 'ER_LOCK_WAIT_TIMEOUT';

/** `conn` with a time limit on every statement. */
const bounded = (conn, ms) => ({ query: (sql, values) => conn.query({ sql, values, timeout: ms }), threadId: conn.threadId });

/** fn(connection) on one of the pool's; a failure throws the connection away (a statement may still be running on it). */
async function lent(pool, fn) {
  const conn = await pool.getConnection();
  let done = false;
  try {
    const out = await fn(bounded(conn, READ_MS));
    done = true;
    return out;
  } finally {
    if (done) conn.release(); else conn.destroy();
  }
}

/** Make `conn` hold the rights its account has now: a database-wide right that was revoked goes at a USE. */
async function freshRights(conn) {
  const { db } = await whoIs(conn);
  await conn.query(`USE ${q(db)}`);
}

/** 'name@host' (what CURRENT_USER() returns) → `'name'@'host'`. Throws on anything else. */
function accountOf(currentUser) {
  const s = typeof currentUser === 'string' ? currentUser : '';
  const at = s.lastIndexOf('@');
  if (at < 1 || at === s.length - 1) throw new Error(`roGrants: not an account name: ${JSON.stringify(s).slice(0, 80)}`);
  return `${lit(s.slice(0, at))}@${lit(s.slice(at + 1))}`;
}

async function whoIs(conn) {
  const [[me]] = await conn.query('SELECT DATABASE() AS db, CURRENT_USER() AS user');
  if (!me || !me.db) throw new Error('roGrants: the connection has no database selected');
  return { db: me.db, user: me.user };
}

/**
 * The database as an account with rights on all of it sees it:
 *   { db, user, tables: [name…] (views too), secretColumns: { table: [column…] },
 *     settingsLike: { name: [is_secret | key…] } (is_secret beside a value column, key beside `value`), views: { name: definition } }
 */
async function seenBy(conn) {
  const me = await whoIs(conn);
  const [t] = await conn.query('SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME', [me.db]);
  const [c] = await conn.query(
    "SELECT TABLE_NAME AS name, COLUMN_NAME AS col FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND (LOWER(COLUMN_NAME) IN (?) OR LOWER(COLUMN_NAME) LIKE '%value%') ORDER BY TABLE_NAME, ORDINAL_POSITION",
    [me.db, [...LOOKALIKE_COLUMNS, 'is_secret', 'key']]);
  const [v] = await conn.query('SELECT TABLE_NAME AS name, VIEW_DEFINITION AS def FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME', [me.db]);
  const secretColumns = {};
  const cols = {};          // per table: the settings-shaped columns it has
  for (const r of c) {
    const col = lower(r.col);
    if (LOOKALIKE_COLUMNS.includes(col)) (secretColumns[r.name] = secretColumns[r.name] || []).push(r.col);
    else (cols[r.name] = cols[r.name] || []).push(col);
  }
  const settingsLike = {};
  for (const [name, has] of Object.entries(cols)) {
    const told = [];
    if (has.includes('is_secret') && has.some((c) => c.includes('value'))) told.push('is_secret');
    if (has.includes('key') && has.includes('value')) told.push('key');
    if (told.length) settingsLike[name] = told;
  }
  return { ...me, tables: t.map((r) => r.name), secretColumns, settingsLike, views: Object.fromEntries(v.map((r) => [r.name, r.def])) };
}

/**
 * seenBy()'s picture → { tables: [to grant, whole], withheld: [{ name, why }] }.
 * why: 'listed' | 'column <name>' | 'named like app_settings' | 'is_secret beside a value' | 'key beside a value' |
 *      'view of <name>' | 'view whose definition cannot be read'.
 */
function classify(full, exceptions = KNOWN_COLUMNS) {
  const why = new Map();
  for (const name of full.tables) {
    if (WITHHELD.includes(lower(name))) { why.set(name, 'listed'); continue; }
    const known = exceptions[lower(name)] || [];
    const col = (full.secretColumns[name] || []).find((c) => !known.includes(lower(c)));
    if (col) why.set(name, `column ${col}`);
    else if (lower(name).startsWith('app_settings_')) why.set(name, 'named like app_settings');
    else if (!TEXT_CHECK_ONLY.includes(lower(name))) {
      const told = (full.settingsLike[name] || []).find((c) => !known.includes(c));
      if (told) why.set(name, `${told} beside a value`);
    }
  }
  // a view of a withheld view is one too: go round until nothing is added
  for (let before = -1; before !== why.size;) {
    before = why.size;
    // the listed names count whether or not the table is there (a view outlives its table)
    const names = [...new Set([...SECRET_TABLES, ...why.keys()])];
    for (const [view, def] of Object.entries(full.views)) {
      if (why.has(view)) continue;
      if (typeof def !== 'string' || !def) { why.set(view, 'view whose definition cannot be read'); continue; }
      const text = lower(def);                       // MySQL stores it with every name in backticks
      const hit = names.find((n) => n !== view && text.includes(lower(q(n))));
      if (hit) why.set(view, `view of ${hit}`);
    }
  }
  return {
    tables: full.tables.filter((n) => !why.has(n)),
    withheld: full.tables.filter((n) => why.has(n)).map((name) => ({ name, why: why.get(name) })),
  };
}

const SCOPE = /^GRANT (.+?) ON (\*|`(?:[^`]|``)*`)\.(\*|`(?:[^`]|``)*`) TO (.+?)( WITH GRANT OPTION)?$/;
const unq = (s) => s.slice(1, -1).replace(/``/g, '`');

/**
 * SHOW GRANTS lines, as they bear on database `db`:
 *   dbLevel  [{ on, privs, grantOption }]  `on` is the scope as MySQL stores it
 *            (`my\_db`.* and `my_db`.* are two different rows): a REVOKE or a
 *            GRANT that is to change the row names it exactly so
 *   tables   { name: { privs, grantOption } }
 *   other    every line that is neither, nor plain USAGE: a global right, a
 *            role, a routine, another database, a pattern
 */
function parseGrants(lines, db) {
  const out = { dbLevel: [], tables: {}, other: [] };
  for (const line of lines) {
    const m = SCOPE.exec(line);
    if (!m) { out.other.push(line); continue; }
    const [, privs, d, t, , go] = m;
    const grantOption = !!go;
    if (d === '*') { if (t !== '*' || privs !== 'USAGE' || grantOption) out.other.push(line); continue; }
    if (t === '*' && unq(d).replace(/\\([_%])/g, '$1') === db) out.dbLevel.push({ on: `${d}.*`, privs, grantOption });
    else if (t !== '*' && unq(d) === db) out.tables[unq(t)] = { privs, grantOption };
    else out.other.push(line);
  }
  return out;
}

/** The grants of the account `conn` is signed in as (or of `account`), parsed. */
async function heldBy(conn, db, account) {
  const [rows] = await conn.query(account ? `SHOW GRANTS FOR ${account}` : 'SHOW GRANTS');
  return parseGrants(rows.map((r) => String(Object.values(r)[0])), db);
}

/**
 * What should be held (classify) against what is (heldBy) →
 *   { missing: [table…], over: [text…], byHand }
 * byHand — some of it is not plain SELECT, or not this database's: the script
 * refuses to touch that, root revokes it by hand.
 * `visible` — the tables the read-only account sees in information_schema, a
 * second witness: one it can see it can reach by some road.
 */
function compare(cls, held, visible = []) {
  const no = new Map(WITHHELD.map((t) => [t, 'listed']));
  for (const w of cls.withheld) no.set(lower(w.name), w.why);
  const over = [];
  const told = new Set();
  const withheld = (t) => { told.add(t); 
    const why = no.get(lower(t));
    const g = held.tables[t];
    const more = [...(why === 'listed' ? [] : [why]), ...(g && !plain(g) ? [rights(g)] : [])];
    over.push(more.length ? `${t} (${more.join('; ')})` : t);
  };
  for (const d of held.dbLevel) over.push(`the whole database (${rights(d)})`);
  // the line itself names accounts, and may name another database: this text goes into an alert
  if (held.other.length) over.push(`${held.other.length} grant(s) not on this database or its tables (a global right, a role, another database)`);
  for (const [t, g] of Object.entries(held.tables)) {
    if (no.has(lower(t))) withheld(t);
    else if (!plain(g)) over.push(`${t} (${rights(g)}, not SELECT on the whole table alone)`);
  }
  for (const t of visible) if (no.has(lower(t)) && !told.has(t)) withheld(t);
  const byHand = held.other.length > 0 || [...held.dbLevel, ...Object.values(held.tables)].some((g) => !selectOnly(g));
  return { missing: cls.tables.filter((t) => !held.tables[t]), over, byHand };
}

/**
 * An over-grant's identity: the text, and every raw fact behind it — each right
 * by kind, columns and GRANT OPTION, and the grant lines the text only counts.
 * A digest, so that it can go in an alert's group without naming anything.
 */
function stateOf(cls, held, over) {
  const no = [...WITHHELD, ...cls.withheld.map((w) => lower(w.name))];
  const facts = [
    over,
    held.other,
    held.dbLevel.map((g) => JSON.stringify([g.on, g.privs, g.grantOption])),
    Object.entries(held.tables).filter(([t, g]) => no.includes(lower(t)) || !plain(g)).map(([t, g]) => JSON.stringify([t, g.privs, g.grantOption])),
  ];
  return require('crypto').createHash('sha256').update(JSON.stringify(facts.map((l) => [...l].sort()))).digest('hex').slice(0, 12);
}

/** What the account is meant to hold on a table: SELECT, whole, not to be passed on. */
const plain = (g) => g.privs === 'SELECT' && !g.grantOption;
const rights = (g) => `${g.privs}${g.grantOption ? ' WITH GRANT OPTION' : ''}`;

/** A grant the script may take away: SELECT, on whole tables or on columns, that cannot be passed on. */
const selectOnly = (g) => !g.grantOption && /^SELECT(?: \([^)]*\))?(?:, SELECT \([^)]*\))?$/.test(g.privs);

const grantStatements = (tables, db, account) => tables.map((t) => `GRANT SELECT ON ${q(db)}.${q(t)} TO ${account}`);

// Per TENANT, by its read-only pool: when it was last looked at, which look-alikes
// have been alerted for it in this process, and what is wrong with it since the
// last look that found it right (`over`, `failed`: the state as it is now, and when it was alerted).
// Weak: a retired pool's entry goes with the pool.
const looks = new WeakMap();
function lookOf(roDb) {
  if (!looks.has(roDb)) looks.set(roDb, { at: null, busy: false, alerted: new Set(), over: {}, failed: {} });
  return looks.get(roDb);
}
/** true the first time `what` is met for this pool in this process. */
function firstTime(roDb, what) {
  const seen = lookOf(roDb).alerted;
  if (seen.has(what)) return false;
  seen.add(what);
  return true;
}

/** true when `state` is to be alerted: not what the last look met (a good one leaves nothing), or alerted REMIND_MS ago. */
function due(told, state, now) {
  if (told.state === state && now - told.at < REMIND_MS) return false;
  Object.assign(told, { state, at: now });      // the current one only: a state that comes back is a change, and is told
  return true;
}

/** An alert on the platform sink: table and view names (the schema's, never data) and the tenant's id. Never throws. */
function raise(roDb, o) {
  try {
    const t = require('./tenantDb').tenantOf(roDb);                                        // lazy requires (they load the pool modules)
    const id = t ? t.id : null;
    require('./alerting').alert(require('./platformDb').platformDb(), {
      source: 'app', severity: 'error', ...o, group_key: `${o.group_key}:${id}`, context: { ...o.context, tenant: { id } },
    });
  } catch (e) {
    console.error(`[roGrants] could not raise the ${o.kind} alert:`, e && e.code);
  }
}

/**
 * Run GRANTs on a connection of their own, each bounded; the connection is not given back to the pool.
 * → the ones that took. A table dropped since it was listed is passed over: there is nothing to grant.
 */
async function issue(db, dbName, statements) {
  const conn = await db.getConnection();
  const run = (sql) => conn.query({ sql, timeout: GRANT_CALL_MS });
  try {
    await run(`SET SESSION lock_wait_timeout = ${GRANT_LOCK_WAIT_S}`);
    // A connection keeps the database-wide rights it signed in with until its next USE:
    // without this one opened before GRANT OPTION was given is refused.
    await run(`USE ${q(dbName)}`);
    const done = [];
    for (const sql of statements) {
      try { await run(sql); done.push(sql); } catch (e) { if (e.code !== 'ER_NO_SUCH_TABLE') throw e; }
    }
    return done;
  } finally {
    conn.destroy();
  }
}

/**
 * Grant the read-only account what has been added since it was last looked at.
 * `db` is the app's pool, `roDb` the read-only pool, of ONE tenant.
 * → { skipped } | { granted: [statement…] }. Throws when the two pools are on
 * different databases or one account, when the read-only account holds more
 * than it should (RO_GRANTS_OVER; nothing is granted), and when a GRANT is
 * refused or cannot get its lock. The caller alerts for a throw when `first` is
 * set on the error: it does not pass by itself, and this state — what exactly
 * is held too much and with which rights, or the failure's code — is not the
 * one alerted last with no good look since (or was alerted REMIND_MS ago). So
 * each change of an over-grant is alerted, a return to an earlier one included,
 * at most once a look; one that just stays is not. A look-alike is alerted here.
 */
async function reconcile(db, roDb, opts) {
  const env = (opts && opts.env) || process.env;
  if (!inProduction(env)) return { skipped: 'not the production service' };
  if (!env.user_ro || !env.password_ro) return { skipped: 'no read-only account configured' };
  const look = lookOf(roDb);
  if (look.busy) return { skipped: 'a look is running' };
  look.busy = true;
  try {
    const done = await bringUpToDate(db, roDb);
    look.failed = {};
    return done;
  } catch (err) {
    const now = (opts && opts.now) || Date.now();
    if (err.code === 'RO_GRANTS_OVER') err.first = due(look.over, err.state, now);
    else if (!passing(err)) err.first = due(look.failed, String(err.code || err.name), now);
    throw err;
  } finally {
    look.busy = false;
  }
}

async function bringUpToDate(db, roDb) {
  const full = await lent(db, seenBy);
  const { ro, held, seen } = await lent(roDb, async (conn) => {
    await freshRights(conn);                    // or a right taken away since it was opened would be reported as held
    const me = await whoIs(conn);
    const [rows] = await conn.query('SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?', [me.db]);
    return { ro: me, held: await heldBy(conn, me.db), seen: rows.map((r) => r.name) };
  });
  const misconfigured = (code, text) => Object.assign(new Error(`roGrants: ${text}`), { code });
  if (full.db !== ro.db) throw misconfigured('RO_GRANTS_OTHER_DATABASE', `the read-only pool is on database ${ro.db}, the app on ${full.db}`);
  if (full.user === ro.user) throw misconfigured('RO_GRANTS_SAME_ACCOUNT', 'the read-only pool is signed in as the app account');
  const cls = classify(full);
  const { missing, over, byHand } = compare(cls, held, seen);
  if (over.length) {
    const e = new Error(`roGrants: the read-only account holds more than it should: ${over.join('; ').slice(0, 400)}. No new table is granted until that is put right: ${byHand
      ? 'some of it is not SELECT, which scripts/roGrantsProvision.js refuses to touch — as root, REVOKE it by hand (SHOW GRANTS FOR the account lists it), then run the script.'
      : 'run scripts/roGrantsProvision.js as root.'}`);
    e.code = 'RO_GRANTS_OVER';
    e.over = over;
    e.state = stateOf(cls, held, over);
    throw e;
  }
  lookOf(roDb).over = {};                       // nothing too much is held now: the next time is a new one
  for (const w of cls.withheld) {
    if (w.why === 'listed' || !firstTime(roDb, `withheld:${w.name}`)) continue;
    raise(roDb, {
      kind: 'ro_grants_withheld',
      group_key: `ro_grants_withheld:${w.name}`,
      title: `${w.name} is not readable by the read-only account: it looks like a copy or a view of a withheld table`,
      message: `${w.name} (${w.why}). If it is a leftover, drop it. If it is meant to be readable, add its column to KNOWN_COLUMNS in lib/roGrants.js, or give it another name.`,
      context: { table: w.name, why: w.why },
    });
  }
  const statements = grantStatements(missing, full.db, accountOf(ro.user));
  const granted = statements.length ? await issue(db, full.db, statements) : [];
  if (granted.length) console.log(`[roGrants] granted the read-only account ${granted.length} table(s)`);
  return { granted };
}

/**
 * The same, at most once a minute per read-only pool; it NEVER rejects and
 * never holds its caller longer than SOON_WAIT_MS (what it started goes on
 * behind). For the read-only SQL route, awaited before a query: a table a
 * migration just created is readable without waiting for the next boot. A
 * failure is logged, and alerted when reconcile marks it `first` (above).
 * → reconcile's result, { skipped }, { failed } or { late: true }.
 */
async function reconcileSoon(db, roDb, opts) {
  if (roDb === null || (typeof roDb !== 'object' && typeof roDb !== 'function')) return { skipped: 'no pool' };
  const look = lookOf(roDb);
  if (look.busy) return { skipped: 'a look is running' };
  const now = (opts && opts.now) || Date.now();
  if (look.at !== null && now - look.at < SOON_MS) return { skipped: 'looked a moment ago' };
  look.at = now;                                // before the await: concurrent requests do not each look
  const work = reconcile(db, roDb, opts).catch((err) => {
    console.error('[roGrants] could not bring the read-only grants up to date:', err && (err.code || err.message));
    if (err && err.first && err.code !== 'RO_GRANTS_OVER') {
      const code = require('./platformDb').codeOf(err);           // the code alone: the engine's text names accounts
      raise(roDb, { kind: 'ro_grants_failed', group_key: 'ro_grants_failed', title: 'New tables are not being granted to the read-only account', message: `code ${code}. Until it is put right a table a migration adds is not readable by session keys. A refused GRANT means the app account has lost GRANT OPTION: run scripts/roGrantsProvision.js as root.`, context: { code } });
    }
    if (err && err.first && err.code === 'RO_GRANTS_OVER') {
      raise(roDb, { kind: 'ro_grants_over', group_key: `ro_grants_over:${err.state}`, title: 'The read-only account holds more than it should', message: err.message, context: { over: err.over.slice(0, 20) } });
    }
    return { failed: (err && (err.code || err.message)) || 'error' };
  });
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ late: true }), SOON_WAIT_MS); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

module.exports = {
  WITHHELD, TEXT_CHECK_ONLY, LOOKALIKE_COLUMNS, KNOWN_COLUMNS, SOON_MS, SOON_WAIT_MS, REMIND_MS, GRANT_LOCK_WAIT_S,
  q, accountOf, inProduction, passing, bounded, freshRights, whoIs, seenBy, classify, parseGrants, heldBy, compare, stateOf, selectOnly,
  grantStatements, reconcile, reconcileSoon,
};
