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
 * WHAT STOPS IT, AND WHAT DOES NOT. A stop is a right that bears on THIS
 * database, or may: more than the plan on one of its tables, a right on the
 * whole of it under any reading of the name (below), a routine of it, a
 * global right, a role, a line that is not understood. A line that could have
 * been put on the account by someone who holds nothing over this database —
 * a right on another database, a proxy line — is IMPOSED: it is alerted
 * (ro_grants_imposed: how many of which kind, never a name) and the upkeep
 * goes on, so a right that names another database alone does not stop this
 * one's upkeep. One case of another database's grant IS a stop: a grant on the
 * whole of a database whose name, read as a pattern, covers this one's (below)
 * is this database's under one reading, so it is never imposed. The alert has
 * one group per tenant: each change of the lines is told once, the same lines
 * once in REMIND_MS, and however often they change it is one group's mail. The
 * script still refuses while such a line is there: root is at hand to take it
 * away. When a line cannot be told to be the one or the other, it is a stop,
 * and a line is told only when the whole of it fits what SHOW GRANTS writes
 * (parseGrants).
 *
 * A DATABASE'S NAME IN A GRANT ON THE WHOLE OF IT is read by the server in
 * one of two ways (@@partial_revokes): as written, or as a pattern in which
 * `_` and `%` stand for other BYTES of the name (a letter outside ASCII is
 * more than one) unless a backslash comes before them. SHOW GRANTS gives the text back as it was written under either. So
 * the setting is asked for on the connection the grants are read from
 * (heldBy), and each such line is given its `reach`: 'exact' (this database
 * alone), 'wide' (a pattern that covers this one and may cover others),
 * 'inert' (written for the other setting: it reaches nothing now, and would
 * if the setting changed) or 'unknown' (the server did not say, and the two
 * readings differ). A name with none of `_`, `%` and `\` reads the same
 * either way. For the read-only account every one of them is an over-grant;
 * for the app account the script goes on only from an exact one. A grant on
 * ONE table names its database as written under either setting.
 *
 * WHERE IT RUNS: on the production service only (inProduction). A developer's
 * machine reaches the same database through a proxy, perhaps from an old
 * checkout with an old list; it never issues a GRANT. Whether a tenant has
 * upkeep is decided on the pools reconcile is handed. The environment's
 * `user_ro` / `password_ro` are the implicit (environment-wired) tenant's
 * credential — lib/tenant.js implicit(), whatever its id — and are looked at for
 * that tenant's pool only (it is built even when they are unset, and could not
 * sign in); for any other tenant lib/tenantDb.js has no pool to give when its
 * credential is missing, and its getter throws before reconcile is called.
 * A read-only pool that IS the app's pool, or is signed in as the app account,
 * is never skipped: it throws RO_GRANTS_SAME_ACCOUNT, which the caller alerts
 * (read-only SQL would be running with the app's rights).
 * Each tenant's database needs its own run of the script, which handles the
 * .env database alone.
 *
 * AT BOOT a read may take BOOT_READ_MS, and a look that fails in a way that
 * passes by itself (a slow or dead connection, a lock not had in time) is
 * made once more after BOOT_RETRY_MS before anything is reported: the first
 * reads of information_schema on an instance that has just started are slow.
 * Before a query the bounds are the short ones (READ_MS, SOON_WAIT_MS) and
 * nothing is tried twice.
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
const READ_MS = 5 * 1000;          // how long one read of information_schema or SHOW GRANTS may take before a query
const BOOT_READ_MS = 20 * 1000;    // …and at boot, where nobody waits for it
const BOOT_RETRY_MS = 3 * 1000;    // at boot, a look that failed in a passing way is made once more after this
const PARTIAL_REVOKES = 'SELECT @@partial_revokes AS v';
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
async function lent(pool, fn, ms = READ_MS) {
  const conn = await pool.getConnection();
  let done = false;
  try {
    const out = await fn(bounded(conn, ms));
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

/** The same for a database the caller names: the connection need not have selected it. */
async function whoIsOn(conn, schema) {
  if (typeof schema !== 'string' || !schema) throw new Error('roGrants: the database to list is not a name');
  const [[me]] = await conn.query('SELECT CURRENT_USER() AS user');
  return { db: schema, user: me && me.user };
}

/**
 * The database as an account with rights on all of it sees it:
 *   { db, user, tables: [name…] (views too), secretColumns: { table: [column…] },
 *     settingsLike: { name: [is_secret | key…] } (is_secret beside a value column, key beside `value`), views: { name: definition } }
 * `schema` (optional): the database to list instead of the one the connection has selected — it needs none then.
 * The name is only ever a bound value.
 */
async function seenBy(conn, schema) {
  const me = schema === undefined ? await whoIs(conn) : await whoIsOn(conn, schema);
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

const NAME = '`(?:[^`]|``)*`';
const ACCOUNT = `${NAME}@${NAME}`;
// What is granted, as SHOW GRANTS writes it: privilege words in capitals, each with or without a list of quoted
// columns, commas between. ` ON ` is looked for only after a list that fits, and a quoted name is read to its
// own end, so nothing inside a name can pass for a part of the line. Every repeat is over one kind of text.
const WORDS = '[A-Z][A-Z_]*(?: [A-Z][A-Z_]*)*';
const PRIVS = `${WORDS}(?: \\(${NAME}(?:, ${NAME})*\\))?(?:, ?${WORDS}(?: \\(${NAME}(?:, ${NAME})*\\))?)*`;
const SCOPE = new RegExp(`^GRANT (${PRIVS}) ON (\\*|${NAME})\\.(\\*|${NAME}) TO ${ACCOUNT}( WITH GRANT OPTION)?$`);
const ROUTINE = new RegExp(`^GRANT ${PRIVS} ON (?:PROCEDURE|FUNCTION) (${NAME})\\.${NAME} TO ${ACCOUNT}(?: WITH GRANT OPTION)?$`);
const QUOTED_FIRST = /^GRANT [`"']/;                     // a role, or names quoted some other way: not read further
const PROXY = new RegExp(`^GRANT PROXY ON ${ACCOUNT} TO ${ACCOUNT}$`);            // one the account can pass on is not understood here: a stop
const unq = (s) => s.slice(1, -1).replace(/``/g, '`');

const ONE = Symbol('_');
const ANY = Symbol('%');
const bytes = (text) => Buffer.from(String(text), 'utf8');
const fold = (c) => (c >= 0x41 && c <= 0x5a ? c + 32 : c);           // A–Z, as the server folds a byte
/**
 * A database name as the server reads a PATTERN, over the BYTES of the name (UTF-8), as the server does: `_`
 * one byte, `%` any run, a backslash makes the next byte itself. A letter outside ASCII is two bytes or more.
 */
function patternOf(text) {
  const b = bytes(text);
  const out = [];
  for (let i = 0; i < b.length; i += 1) {
    const c = b[i];
    if (c === 0x5c && i + 1 < b.length) { i += 1; out.push(b[i]); }
    else out.push(c === 0x5f ? ONE : c === 0x25 ? ANY : c);
  }
  return out;
}
/** Does the pattern cover `name`? Case is ignored (some servers do): in doubt it does. No backtracking beyond one mark: the text is another account's to choose. */
function covers(text, name) {
  const p = patternOf(text).map((c) => (typeof c === 'number' ? fold(c) : c));
  const s = bytes(name).map(fold);
  let pi = 0; let si = 0; let star = -1; let mark = 0;
  while (si < s.length) {
    if (pi < p.length && (p[pi] === ONE || p[pi] === s[si])) { pi += 1; si += 1; }
    else if (pi < p.length && p[pi] === ANY) { star = pi; pi += 1; mark = si; }
    else if (star !== -1) { pi = star + 1; mark += 1; si = mark; }
    else return false;
  }
  while (pi < p.length && p[pi] === ANY) pi += 1;
  return pi === p.length;
}

/**
 * What a grant on the whole of the database written `name` is to database `db`, on a server that reads the
 * name as written (`literal` true), as a pattern (false), or that did not say (anything else):
 * 'exact' | 'wide' | 'inert' | 'unknown' (the header), or null — another database's under either reading.
 */
function reachOf(name, db, literal) {
  const same = name === db;
  const fits = covers(name, db);
  if (!same && !fits) return null;
  if (same && !/[_%\\]/.test(name)) return 'exact';              // the two readings agree
  if (literal === true) return same ? 'exact' : lower(name) === lower(db) ? 'unknown' : 'inert';
  if (literal !== false) return 'unknown';
  if (!fits) return 'inert';
  const p = patternOf(name);
  if (p.includes(ONE) || p.includes(ANY)) return 'wide';
  return Buffer.from(p).equals(bytes(db)) ? 'exact' : 'unknown'; // the same but for case: which it is depends on the server
}

/**
 * The database's name in a grant on the whole of it, exact on a server that reads it as written (`literal`
 * true) or as a pattern (false). Anything else throws: nothing is written on a guess.
 */
function exactScope(db, literal) {
  if (typeof literal !== 'boolean') throw new Error('roGrants: how the server reads a database name in a GRANT is not known');
  return `${q(literal ? db : String(db).replace(/([_%\\])/g, '\\$1'))}.*`;
}

/** How the server `conn` is on reads a database name in a grant on the whole of it → true (as written), false (a pattern), null (it did not say). */
async function namesAsWritten(conn) {
  const [rows] = await conn.query(PARTIAL_REVOKES);
  const v = rows && rows[0] ? rows[0].v : undefined;
  return v === 1 || v === '1' ? true : v === 0 || v === '0' ? false : null;
}

/**
 * SHOW GRANTS lines, as they bear on database `db`:
 *   dbLevel  [{ on, privs, grantOption, reach }]  `on` is the scope as MySQL
 *            stores it (`my\_db`.* and `my_db`.* are two different rows): a
 *            REVOKE or a GRANT that is to change the row names it exactly so.
 *            `reach` — reachOf() under `literal`; with no `literal` the two
 *            readings are both taken, so a line that reaches this database
 *            under either is here, never left out
 *   tables   { name: { privs, grantOption } }
 *   imposed  [{ kind: 'proxy' | 'elsewhere', line }]  could have been put there
 *            by someone who holds nothing over this database: a proxy line; a
 *            right on another database, its tables or its routines
 *   other    every line that is none of these, nor plain USAGE: a global
 *            right, a role, a routine of this database, a database whose name
 *            is this one's but for case, a line that is not understood
 *
 * A line is understood only when the WHOLE of it fits what SHOW GRANTS writes:
 * a list of privilege words (PRIVS), ` ON `, the two names in backticks, ` TO `
 * one account. A line whose first word after GRANT is quoted is a role's and is
 * not read further; one whose database has no name is not understood.
 */
function parseGrants(lines, db, literal) {
  const out = { dbLevel: [], tables: {}, other: [], imposed: [] };
  const elsewhere = (name, line) => { if (lower(name) === lower(db)) out.other.push(line); else out.imposed.push({ kind: 'elsewhere', line }); };
  for (const line of lines) {
    if (QUOTED_FIRST.test(line)) { out.other.push(line); continue; }
    if (PROXY.test(line)) { out.imposed.push({ kind: 'proxy', line }); continue; }
    const r = ROUTINE.exec(line);
    if (r && unq(r[1]) === '') { out.other.push(line); continue; }
    if (r) { elsewhere(unq(r[1]), line); continue; }
    const m = SCOPE.exec(line);
    if (!m) { out.other.push(line); continue; }
    const [, privs, d, t, go] = m;
    const grantOption = !!go;
    if (d === '*') { if (t !== '*' || privs !== 'USAGE' || grantOption) out.other.push(line); continue; }
    const name = unq(d);
    if (name === '') { out.other.push(line); continue; }             // no database has no name
    if (t !== '*') {
      if (name === db) out.tables[unq(t)] = { privs, grantOption }; else elsewhere(name, line);
      continue;
    }
    const reach = reachOf(name, db, literal);
    if (reach) out.dbLevel.push({ on: `${d}.*`, privs, grantOption, reach }); else elsewhere(name, line);
  }
  return out;
}

/**
 * The grants of the account `conn` is signed in as (or of `account`), parsed as the server `conn` is on reads
 * them; `literal` is how (namesAsWritten).
 */
async function heldBy(conn, db, account) {
  const literal = await namesAsWritten(conn);
  const [rows] = await conn.query(account ? `SHOW GRANTS FOR ${account}` : 'SHOW GRANTS');
  return { ...parseGrants(rows.map((r) => String(Object.values(r)[0])), db, literal), literal };
}

/**
 * What should be held (classify) against what is (heldBy) →
 *   { missing: [table…], over: [text…], byHand, imposed: { proxy, elsewhere } }
 * byHand — some of it is not plain SELECT, or not this database's: the script
 * refuses to touch that, root revokes it by hand.
 * imposed — how many lines of each kind (parseGrants): no part of `over`.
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
  for (const d of held.dbLevel) over.push(`${WHOLE[d.reach] || WHOLE.unknown} (${rights(d)})`);
  // the line itself names accounts, and may name another database: this text goes into an alert
  if (held.other.length) over.push(`${held.other.length} grant(s) not on this database's tables (a global right, a role, a routine, a line that is not understood)`);
  for (const [t, g] of Object.entries(held.tables)) {
    if (no.has(lower(t))) withheld(t);
    else if (!plain(g)) over.push(`${t} (${rights(g)}, not SELECT on the whole table alone)`);
  }
  for (const t of visible) if (no.has(lower(t)) && !told.has(t)) withheld(t);
  const byHand = held.other.length > 0 || [...held.dbLevel, ...Object.values(held.tables)].some((g) => !selectOnly(g));
  const lines = held.imposed || [];
  const imposed = { proxy: lines.filter((i) => i.kind === 'proxy').length, elsewhere: lines.filter((i) => i.kind !== 'proxy').length };
  return { missing: cls.tables.filter((t) => !held.tables[t]), over, byHand, imposed };
}

/** A grant on the whole database, by its reach (reachOf): what the alert says of it. No name is in it. */
const WHOLE = Object.freeze({
  exact: 'the whole database',
  wide: 'the whole database, under a name the server reads as a pattern that may cover others',
  inert: 'the whole database under a name the server does not read as this one (it reaches nothing now, and would with the other setting)',
  unknown: 'the whole database, if the server reads its name that way (it did not say how)',
});

/** The imposed lines' identity: a digest of the lines, which names nothing. */
const imposedState = (held) => require('crypto').createHash('sha256').update(JSON.stringify((held.imposed || []).map((i) => i.line).sort())).digest('hex').slice(0, 12);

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
// last look that found it right (`over`, `failed`, `imposed`: the state as it is now, and when it was alerted).
// Weak: a retired pool's entry goes with the pool.
const looks = new WeakMap();
function lookOf(roDb) {
  if (!looks.has(roDb)) looks.set(roDb, { at: null, busy: false, alerted: new Set(), over: {}, failed: {}, imposed: {} });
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
 * different databases or one account (the same pool handed twice included), when the read-only account holds more
 * than it should (RO_GRANTS_OVER; nothing is granted), and when a GRANT is
 * refused or cannot get its lock. The caller alerts for a throw when `first` is
 * set on the error: it does not pass by itself, and this state — what exactly
 * is held too much and with which rights, or the failure's code — is not the
 * one alerted last with no good look since (or was alerted REMIND_MS ago). So
 * each change of an over-grant is alerted, a return to an earlier one included,
 * at most once a look; one that just stays is not. A look-alike is alerted
 * here, and so are imposed lines (the header), by the same rule as an
 * over-grant: they do not stop it, and the result then carries
 * `imposed: { proxy, elsewhere }`.
 *
 * This is the BOOT look: a read may take BOOT_READ_MS (opts.readMs), and a
 * failure that passes by itself is tried once more after BOOT_RETRY_MS
 * (opts.retryAfterMs; null: not at all) before it is thrown.
 */
async function reconcile(db, roDb, opts) {
  const env = (opts && opts.env) || process.env;
  if (!inProduction(env)) return { skipped: 'not the production service' };
  // The implicit tenant's pool is built whether or not its credential is set: the environment says which, for that
  // tenant alone. WHICH tenant that is is asked, never written: the constant that stood here said 1 and went on saying
  // it after the wired tenant became another id (tests/tenantLiteralOne.sweep.test.js now fails on such a constant).
  if (ofEnvTenant(roDb) && (!env.user_ro || !env.password_ro)) return { skipped: 'no read-only account configured' };
  const look = lookOf(roDb);
  if (look.busy) return { skipped: 'a look is running' };
  look.busy = true;
  const o = opts || {};
  const how = { readMs: o.readMs || BOOT_READ_MS, now: () => o.now || Date.now() };
  const again = o.retryAfterMs === undefined ? BOOT_RETRY_MS : o.retryAfterMs;
  try {
    let done;
    try {
      done = await bringUpToDate(db, roDb, how);
    } catch (err) {
      if (again === null || !passing(err)) throw err;
      await new Promise((resolve) => { setTimeout(resolve, again); });
      done = await bringUpToDate(db, roDb, how);
    }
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

const isPool = (p) => p !== null && (typeof p === 'object' || typeof p === 'function');

/** Was this pool handed out for the implicit tenant — the one whose read-only credential is the environment's? Never throws. */
function ofEnvTenant(pool) {
  try {
    return tenantIdOf(pool) === require('./tenant').implicit().id;                         // lazy require, as its neighbours
  } catch (_) {
    return false;                               // nobody's environment: the look goes on, and says what it finds
  }
}

/** The id of the tenant a pool was handed out for (lib/tenantDb.js), or null. Never throws. */
function tenantIdOf(pool) {
  try {
    const t = require('./tenantDb').tenantOf(pool);                                        // lazy require (it loads the pool modules)
    return t ? t.id : null;
  } catch (_) {
    return null;
  }
}

async function bringUpToDate(db, roDb, how) {
  const full = await lent(db, (conn) => seenBy(conn), how.readMs);
  const { ro, held, seen } = await lent(roDb, async (conn) => {
    await freshRights(conn);                    // or a right taken away since it was opened would be reported as held
    const me = await whoIs(conn);
    const [rows] = await conn.query('SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?', [me.db]);
    return { ro: me, held: await heldBy(conn, me.db), seen: rows.map((r) => r.name) };
  }, how.readMs);
  const misconfigured = (code, text) => Object.assign(new Error(`roGrants: ${text}`), { code });
  if (full.db !== ro.db) throw misconfigured('RO_GRANTS_OTHER_DATABASE', `the read-only pool is on database ${ro.db}, the app on ${full.db}`);
  if (full.user === ro.user) throw misconfigured('RO_GRANTS_SAME_ACCOUNT', 'the read-only pool is signed in as the app account');
  const cls = classify(full);
  const { missing, over, byHand, imposed } = compare(cls, held, seen);
  // Lines someone with no right over this database could have put on the account: told, and the upkeep goes on.
  const strays = imposed.proxy + imposed.elsewhere;
  if (!strays) lookOf(roDb).imposed = {};
  else if (due(lookOf(roDb).imposed, imposedState(held), how.now())) {
    raise(roDb, {
      kind: 'ro_grants_imposed',
      group_key: 'ro_grants_imposed',               // one group per tenant, whatever the lines: a state that keeps changing is one group's mail
      title: 'The read-only account holds a grant that is not this database\'s',
      message: `${strays} grant line(s) on the read-only account that someone with no right over this database could have put there: ${imposed.elsewhere} on another database, ${imposed.proxy} proxy. They do not stop its upkeep. As root, SHOW GRANTS FOR the account lists them; REVOKE what is not meant to be there.`,
      context: { imposed },
    });
  }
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
  return strays ? { granted, imposed } : { granted };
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
  if (!isPool(roDb)) return { skipped: 'no pool' };
  const look = lookOf(roDb);
  if (look.busy) return { skipped: 'a look is running' };
  const now = (opts && opts.now) || Date.now();
  if (look.at !== null && now - look.at < SOON_MS) return { skipped: 'looked a moment ago' };
  look.at = now;                                // before the await: concurrent requests do not each look
  // the bounds of a look a request waits for: the short read, and no second try
  const work = reconcile(db, roDb, { ...opts, readMs: READ_MS, retryAfterMs: null }).catch((err) => {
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
  WITHHELD, TEXT_CHECK_ONLY, LOOKALIKE_COLUMNS, KNOWN_COLUMNS, SOON_MS, SOON_WAIT_MS, REMIND_MS, GRANT_LOCK_WAIT_S, READ_MS, BOOT_READ_MS, BOOT_RETRY_MS,
  q, accountOf, inProduction, passing, bounded, freshRights, whoIs, seenBy, classify, parseGrants, reachOf, exactScope, namesAsWritten, heldBy, compare, stateOf, selectOnly,
  grantStatements, reconcile, reconcileSoon,
};
