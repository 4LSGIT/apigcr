#!/usr/bin/env node
// scripts/ycMasterRenumber.js
//
/**
 * Give ONE tenant of the control-plane registry another id (tenancy R0):
 * the `tenants` row moves from id <from> to a FREE id <to>, with every row
 * of every table that references it. Written for one use — the firm that was
 * made as tenant 1 becomes tenant 3, so that the platform's own tenant can
 * take id 1 — and general enough to undo it (3 → 1 while no row 1 exists).
 * The runbook, with the order of this script and the service's environment:
 * ref/TENANCY_RUNBOOK.md "Renumbering a tenant / the platform tenant".
 *
 * IT DOES NOT CARE WHICH TENANT IS THE ENVIRONMENT-WIRED ONE: it reads the
 * registry and nothing of lib/tenant.js. It runs BEFORE the service is told
 * (env IMPLICIT_TENANT_ID). Renumbering the wired tenant makes every registry
 * load of a process that still holds the old id REFUSED WHOLE
 * (TENANT_REGISTRY_REFUSED:slug_taken — the wired tenant's slug now stands
 * under another id; measured): running instances keep their
 * last good registry, and a NEW instance cannot start until the service has
 * the new id. That window is the operator's to keep short.
 *
 * ── HOW (measured on MySQL 8.4, 2026-12-29) ─────────────────────────────────
 * The foreign keys to tenants.id are NO ACTION with no ON UPDATE rule: the
 * engine refuses `UPDATE tenants SET id` while a child row names the id
 * (ER_ROW_IS_REFERENCED_2) and refuses moving a child first
 * (ER_NO_REFERENCED_ROW_2). Turning foreign_key_checks off for the session
 * would let both through — and the engine then checks NOTHING at COMMIT (a
 * child left behind stays dangling, measured), so the proof would rest on
 * this script's own queries alone. So the checks stay ON, and the engine
 * proves every step:
 *   1. INSERT the row again under <to>, copied column by column in SQL, with
 *      a temporary slug and database name and no bucket name — document,
 *      uploads, comms-archive (each of those is UNIQUE: two rows cannot hold
 *      one value);
 *   2. UPDATE each child table's rows <from> → <to> (the new parent exists);
 *   3. DELETE the old row (the engine refuses it if ANY row still names it —
 *      also one of a table this script never heard of);
 *   4. UPDATE the new row's slug, database name and bucket names to the real ones.
 * All four in ONE transaction, DML only, so a failure anywhere rolls back to
 * exactly the prior state; the registry loader reads in a consistent
 * snapshot and sees the registry before or after, never between. Before
 * COMMIT the script still verifies for itself: the new row equals the old
 * one in every column but the id; each child table holds the same number of
 * rows with the same content under <to> and none under <from>; no child row
 * of any tenant lacks its parent; the number of tenants is unchanged. A
 * column that sets itself on update (`updated_at`) keeps its value.
 *
 * The child tables are DISCOVERED (information_schema), not listed: every
 * foreign key on tenants.id. Refused, as something this script does not know
 * how to move: a foreign key from another schema, on another column than
 * `id`, or of more than one column; a column of the registry named like a
 * tenant id that no foreign key covers; a UNIQUE key of `tenants` other than
 * slug / db_name / doc_bucket / uploads_bucket / archive_bucket; a generated
 * column of `tenants`.
 * NOT FOUND, and so not moved: a registry column that holds a tenant id
 * under a name without the word `tenant` and with no foreign key (none
 * exists today), and an id written inside a JSON or text value.
 *
 * ── REFUSED ─────────────────────────────────────────────────────────────────
 *   <to> is taken; <from> is not there (when <to> is there and <from> is
 *   not, there is NOTHING TO DO — the answer of a second run); a tenant with
 *   STORED CREDENTIALS (lib/masterCredentials.js binds each ciphertext to the
 *   tenant id: under another id none of them decrypts, and its accounts are
 *   named after the id too — out of scope, so NO-GO); a tenant in
 *   `provisioning`; a run while `scripts/tenants.js` holds the registry's
 *   lock (provision, store-credentials, activate, suspend, migrate).
 * Not moved, and said: the id inside tokens, task names and logs minted
 * before (the runbook says what ends them), and the id written INSIDE a
 * ledger row's `detail` JSON, if any.
 *
 * ── THE COLUMN COMMENT ──────────────────────────────────────────────────────
 * `tenants.id`'s COMMENT said "never … changed. 1 is the first firm". BEFORE
 * the transaction — a COMMENT is DDL, which commits on its own, and it
 * changes no row — the script replaces that text with the one
 * scripts/ycMasterCreate.js now writes (TENANT_ID_COMMENT), only when the old
 * words are there and the column is exactly `int unsigned NOT NULL` with no
 * default: ALGORITHM=INSTANT, so it is refused rather than ever rebuilding
 * the table. First, so that nothing is owed once the tenant has moved: when
 * it fails, nothing is moved. Run again = nothing to do. Filed as
 * ref/migrations/2026-12-29_yc_master_tenant_id_comment.sql.
 *
 * ── WHAT THE LAST LINE SAYS ─────────────────────────────────────────────────
 * Whenever the registry holds the tenant under <to> — just moved, moved by an
 * earlier run, or moved with a later check failing — the last line's first
 * "Next" is the service's environment (IMPLICIT_TENANT_ID), because until
 * that is set a service wired to this tenant is refused its registry. A
 * COMMIT that did not answer is reported as NOT KNOWN, never as rolled back:
 * the registry is read again, and when it cannot be, the line names the
 * read-only check as the first thing to run.
 *
 * ── USAGE ────────────────────────────────────────────────────────────────────
 *   admin_user=root admin_password=<root pw> \
 *     node scripts/ycMasterRenumber.js 1 3            # CHECK — read-only
 *   … node scripts/ycMasterRenumber.js 1 3 --apply    # move + verify
 *   … --database <name>                               # another registry schema
 * The connection is the `.env` login or the admin_* overrides, as
 * scripts/ycMasterCreate.js takes them. No default database. The first line
 * printed names the server the run is talking to.
 *
 * ── CONVENTIONS (CLAUDE.md "A migration that needs a session") ───────────────
 * ONE connection; read-only CHECK by default; --apply takes the registry's
 * provisioning lock, sets lock_wait_timeout and innodb_lock_wait_timeout
 * low, sets foreign_key_checks to 1 and never to anything else, reads the
 * state again inside the transaction (rows locked), writes, verifies, and
 * commits; the end state is read once more; one GO / NO-GO line naming the
 * next command. Nothing is dropped.
 */
'use strict';

const path = require('path');
const master = require('./ycMasterCreate');
const { withRegistryLock } = require('./ycMasterProvisioningLedger');

const SCHEMA_RE = /^[a-z0-9_]{1,64}$/;
const ID_RE = /^[1-9][0-9]{0,8}$/;
// Shorter than the registry loader's own statement limit (lib/tenantRegistry.js QUERY_TIMEOUT_MS, 5 s).
const LOCK_WAIT_S = 3;
const ROW_LOCK_WAIT_S = 3;
const STATEMENT_MS = 30_000;
// The UNIQUE columns of `tenants` this script knows how to carry through the two-row moment.
const KNOWN_UNIQUE = Object.freeze(['id', 'slug', 'db_name', 'doc_bucket', 'uploads_bucket', 'archive_bucket']);
// Of those, the bucket names: each waits as NULL on the new row while the old row still holds it, and is given
// back with the slug (a registry made before one of the columns simply has fewer).
const BUCKET_COLUMNS = Object.freeze(['doc_bucket', 'uploads_bucket', 'archive_bucket']);
const CREDENTIALS = 'tenant_credentials';
const OLD_COMMENT_MARK = '1 is the first firm';
const NULL_MARK = '\u0001NULL';
const q = (name) => '`' + String(name).replace(/`/g, '``') + '`';
const codeOf = (err) => String((err && err.code) || 'ERROR').replace(/[^A-Za-z0-9_]/g, '').slice(0, 64) || 'ERROR';

/** argv → { from, to, apply, masterDb } or { error }. */
function parseArgs(argv) {
  const rest = [];
  let masterDb = master.DEFAULT_MASTER;
  let apply = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--apply') apply = true;
    else if (a === '--database') { masterDb = String(argv[i + 1] === undefined ? '' : argv[i + 1]); i += 1; } else if (a.startsWith('--')) return { error: 'the options are --apply and --database <schema>' };
    else rest.push(a);
  }
  if (rest.length !== 2 || !ID_RE.test(rest[0]) || !ID_RE.test(rest[1])) return { error: 'give two tenant ids, each a positive whole number: <from> <to>' };
  const from = Number(rest[0]);
  const to = Number(rest[1]);
  if (from === to) return { error: '<from> and <to> are the same id' };
  return { from, to, apply, masterDb };
}

function sender(conn) {
  return async (sql, params) => (await conn.query({ sql, values: params || [], timeout: STATEMENT_MS }))[0];
}

/** One row of `table` as text, every column: [column, text | null] in column order. `lock` appends FOR UPDATE. */
async function rowText(send, m, columns, id, lock) {
  const list = columns.map((c) => `CAST(${q(c)} AS CHAR) AS ${q(c)}`).join(', ');
  const rows = await send(`SELECT ${list} FROM ${m}.\`tenants\` WHERE \`id\` = ?${lock ? ' FOR UPDATE' : ''}`, [id]);
  return rows.length ? columns.map((c) => [c, rows[0][c] === null || rows[0][c] === undefined ? null : String(rows[0][c])]) : null;
}

/** How many rows of a child table name this tenant, and a digest of everything in them but the tenant column. */
async function childState(send, m, child, id) {
  const others = child.columns.filter((c) => c !== child.column);
  const digest = others.length
    ? `COALESCE(SUM(CRC32(CONCAT_WS('|', ${others.map((c) => `COALESCE(CAST(${q(c)} AS CHAR), '${NULL_MARK}')`).join(', ')}))), 0)`
    : '0';
  const [r] = await send(`SELECT COUNT(*) AS n, ${digest} AS d FROM ${m}.${q(child.table)} WHERE ${q(child.column)} = ?`, [id]);
  return { n: Number(r.n), d: String(r.d) };
}

/**
 * Read everything and say what is wrong and what would be done. Read-only.
 * → { problems: [text], state: 'move' | 'done' | null, tenant, columns, onUpdate, children: [{ table, column,
 *     columns, onUpdate, rows }], comment: 'old' | 'new' | 'other' | 'unknown shape' }
 */
async function inspect(conn, { masterDb, from, to }) {
  const send = sender(conn);
  const out = { problems: [], state: null, tenant: null, columns: [], onUpdate: [], children: [], comment: 'other' };
  const stop = (text) => { out.problems.push(text); return out; };
  if (!SCHEMA_RE.test(String(masterDb))) return stop(`the schema name "${masterDb}" is not lower-case [a-z0-9_] (1-64)`);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < 1 || from === to) return stop('<from> and <to> must be two different positive whole numbers');
  const m = q(masterDb);
  const cols = await send(
    'SELECT table_name AS t, column_name AS c, column_type AS ty, is_nullable AS nul, column_default AS def, extra AS ex, column_comment AS com FROM information_schema.columns WHERE table_schema = ? ORDER BY table_name, ordinal_position',
    [masterDb]);
  const byTable = new Map();
  for (const r of cols) { if (!byTable.has(r.t)) byTable.set(r.t, []); byTable.get(r.t).push(r); }
  if (!byTable.has('tenants')) {
    // not seen is not absent: an account without a right on the registry is shown none of it
    const blind = await master.cannotSee(conn, masterDb);
    return stop(blind || `${masterDb}.tenants does not exist — there is no registry to renumber`);
  }
  const tcols = byTable.get('tenants');
  out.columns = tcols.map((r) => r.c);
  out.onUpdate = tcols.filter((r) => /on update/i.test(String(r.ex))).map((r) => r.c);
  for (const need of ['id', 'slug', 'db_name', 'status']) if (!out.columns.includes(need)) out.problems.push(`${masterDb}.tenants has no ${need} column — not the registry this script knows`);
  // `DEFAULT_GENERATED` is only a column whose DEFAULT is an expression (created_at): that one copies as any other
  const generated = tcols.filter((r) => /\b(VIRTUAL|STORED) GENERATED\b/i.test(String(r.ex))).map((r) => r.c);
  if (generated.length) out.problems.push(`${masterDb}.tenants has a generated column (${generated.join(', ')}) — this script does not know how to copy the row`);
  const idCol = tcols.find((r) => r.c === 'id');
  if (idCol) {
    const plain = String(idCol.ty).toLowerCase() === 'int unsigned' && idCol.nul === 'NO' && idCol.def === null && String(idCol.ex) === '';
    out.comment = !plain ? 'unknown shape' : String(idCol.com) === master.TENANT_ID_COMMENT_TEXT ? 'new' : String(idCol.com).includes(OLD_COMMENT_MARK) ? 'old' : 'other';
  }

  // ── what a second row of the same tenant would collide on ──
  const uniq = await send('SELECT DISTINCT column_name AS c FROM information_schema.statistics WHERE table_schema = ? AND table_name = ? AND non_unique = 0', [masterDb, 'tenants']);
  const unknownUnique = uniq.map((r) => r.c).filter((c) => !KNOWN_UNIQUE.includes(c));
  if (unknownUnique.length) out.problems.push(`${masterDb}.tenants has a UNIQUE key on ${unknownUnique.join(', ')} — this script does not know how to hold two rows of one tenant for a moment`);

  // ── every foreign key on tenants, wherever it is ──
  const fks = await send(
    `SELECT k.constraint_schema AS s, k.table_name AS t, k.column_name AS c, k.constraint_name AS n, k.referenced_column_name AS rc,
            (SELECT COUNT(*) FROM information_schema.key_column_usage x WHERE x.constraint_schema = k.constraint_schema AND x.table_name = k.table_name AND x.constraint_name = k.constraint_name AND x.referenced_table_name IS NOT NULL) AS parts
       FROM information_schema.key_column_usage k
      WHERE k.referenced_table_schema = ? AND k.referenced_table_name = ?
      ORDER BY k.table_name, k.constraint_name, k.ordinal_position`,
    [masterDb, 'tenants']);
  const covered = new Set();
  for (const f of fks) {
    const name = `${f.t}.${f.c} (${f.n})`;
    if (f.s !== masterDb) { out.problems.push(`a foreign key of another schema references ${masterDb}.tenants: ${name} — this script does not know how to move it`); continue; }
    if (f.rc !== 'id') { out.problems.push(`the foreign key ${name} references tenants.${f.rc}, not tenants.id — this script does not know how to move it`); continue; }
    if (Number(f.parts) !== 1) { out.problems.push(`the foreign key ${name} has more than one column — this script does not know how to move it`); continue; }
    if (f.t === 'tenants') { out.problems.push(`the foreign key ${name} is tenants referencing itself — this script does not know how to move it`); continue; }
    if (covered.has(`${f.t}.${f.c}`)) continue;                           // two constraints on one column: moved once
    covered.add(`${f.t}.${f.c}`);
    const ccols = byTable.get(f.t) || [];
    out.children.push({ table: f.t, column: f.c, columns: ccols.map((r) => r.c), onUpdate: ccols.filter((r) => /on update/i.test(String(r.ex))).map((r) => r.c), rows: 0 });
  }
  // ── a column that looks like a tenant id and that no foreign key covers ──
  for (const [t, list] of byTable) {
    if (t === 'tenants') continue;
    for (const r of list) if (/tenant/i.test(r.c) && !covered.has(`${t}.${r.c}`)) out.problems.push(`${masterDb}.${t}.${r.c} looks like a tenant id and no foreign key on tenants.id covers it — this script does not know whether to move it`);
  }
  if (out.problems.length) return out;

  // ── the two rows ──
  const rows = await send(`SELECT id, slug, db_name, status FROM ${m}.\`tenants\` WHERE id IN (?, ?)`, [from, to]);
  const fromRow = rows.find((r) => Number(r.id) === from);
  const toRow = rows.find((r) => Number(r.id) === to);
  for (const ch of out.children) {
    ch.rows = (await childState(send, m, ch, from)).n;
    ch.rowsAtTo = (await childState(send, m, ch, to)).n;
  }
  if (!fromRow && toRow) {
    const left = out.children.filter((ch) => ch.rows > 0);
    if (left.length) return stop(`tenant ${from} is not on the registry, yet ${left.map((ch) => `${ch.table} holds ${ch.rows} row(s)`).join(' and ')} that name it — read the registry before anything else`);
    out.state = 'done';
    out.tenant = { id: to, slug: String(toRow.slug), status: String(toRow.status) };
    return out;
  }
  if (!fromRow) return stop(`tenant ${from} is not on the registry ${masterDb} (and neither is tenant ${to})`);
  out.tenant = { id: from, slug: String(fromRow.slug), status: String(fromRow.status) };
  if (toRow) return stop(`tenant id ${to} is taken (${toRow.slug}) — a tenant is moved to a FREE id only`);
  const strays = out.children.filter((ch) => ch.rowsAtTo > 0);
  if (strays.length) return stop(`no tenant ${to} is on the registry, yet ${strays.map((ch) => `${ch.table} holds ${ch.rowsAtTo} row(s)`).join(' and ')} that name it — read the registry before anything else`);
  if (String(fromRow.status) === 'provisioning') out.problems.push(`tenant ${from} (${fromRow.slug}) is still being provisioned — finish or abandon that first`);
  const creds = out.children.find((ch) => ch.table === CREDENTIALS);
  if (!byTable.has(CREDENTIALS) || !creds) out.problems.push(`${masterDb} has no ${CREDENTIALS} table with a foreign key on tenants.id — whether tenant ${from} has stored credentials cannot be told`);
  else if (creds.rows > 0) out.problems.push(`tenant ${from} (${fromRow.slug}) has ${creds.rows} stored credential(s): each is encrypted bound to the tenant id (lib/masterCredentials.js) and would not decrypt under id ${to}, and its database accounts are named after the id — renumbering such a tenant is not done here`);
  if (!out.problems.length) out.state = 'move';
  return out;
}

/**
 * The move itself, on a connection that holds the registry lock: ONE transaction. Throws with nothing changed
 * (rolled back) on any failure. `inject(point)` is the test's hook: it may throw at a named point.
 */
async function move(conn, { masterDb, from, to, plan, inject = () => {} }) {
  const send = sender(conn);
  const m = q(masterDb);
  const fail = (code, text) => Object.assign(new Error(text), { code });
  await send(`SET SESSION lock_wait_timeout = ${LOCK_WAIT_S}`);
  await send(`SET SESSION innodb_lock_wait_timeout = ${ROW_LOCK_WAIT_S}`);
  await send('SET SESSION foreign_key_checks = 1');                       // the engine proves every step below: never off
  await send('START TRANSACTION');
  try {
    const [fk] = await send('SELECT @@SESSION.foreign_key_checks AS v');
    if (Number(fk.v) !== 1) throw fail('FK_CHECKS_OFF', 'foreign_key_checks is not 1 on this session');
    // the state again, under row locks: what CHECK read may be minutes old
    const before = await rowText(send, m, plan.columns, from, true);
    if (!before) throw fail('FROM_GONE', `tenant ${from} is no longer on the registry`);
    const taken = await send(`SELECT id FROM ${m}.\`tenants\` WHERE id = ? FOR UPDATE`, [to]);
    if (taken.length) throw fail('TO_TAKEN', `tenant id ${to} is taken`);
    const was = new Map(before);
    if (was.get('status') === 'provisioning') throw fail('PROVISIONING', `tenant ${from} is being provisioned`);
    const [total] = await send(`SELECT COUNT(*) AS n FROM ${m}.\`tenants\``);
    const states = [];
    for (const ch of plan.children) {
      const st = await childState(send, m, ch, from);
      if (ch.table === CREDENTIALS && st.n > 0) throw fail('HAS_CREDENTIALS', `tenant ${from} has stored credentials`);
      if ((await childState(send, m, ch, to)).n > 0) throw fail('TO_HAS_ROWS', `${ch.table} holds rows that name tenant ${to}`);
      states.push(st);
    }
    // 1 — the row again under the new id; its other UNIQUE values wait: the slug and database name under temporary ones, each bucket name as NULL
    const tmpSlug = `renumber-${from}-to-${to}`;
    const tmpDb = `renumber_${from}_to_${to}`;
    const clash = await send(`SELECT id FROM ${m}.\`tenants\` WHERE slug = ? OR db_name = ?`, [tmpSlug, tmpDb]);
    if (clash.length) throw fail('TEMP_NAME_TAKEN', 'a tenant holds the temporary slug or database name of a renumbering');
    const placed = { id: to, slug: tmpSlug, db_name: tmpDb };
    const copy = plan.columns.map((c) => (c in placed ? '?' : BUCKET_COLUMNS.includes(c) ? 'NULL' : q(c)));
    const ins = await send(`INSERT INTO ${m}.\`tenants\` (${plan.columns.map(q).join(', ')}) SELECT ${copy.join(', ')} FROM ${m}.\`tenants\` WHERE id = ?`, [...plan.columns.filter((c) => c in placed).map((c) => placed[c]), from]);
    if (Number(ins.affectedRows) !== 1) throw fail('INSERT_COUNT', 'the new row was not inserted exactly once');
    inject('after-insert');
    // 2 — the children, each to a parent that now exists
    for (let i = 0; i < plan.children.length; i += 1) {
      const ch = plan.children[i];
      const keep = ch.onUpdate.filter((c) => c !== ch.column).map((c) => `, ${q(c)} = ${q(c)}`).join('');
      const up = await send(`UPDATE ${m}.${q(ch.table)} SET ${q(ch.column)} = ?${keep} WHERE ${q(ch.column)} = ?`, [to, from]);
      if (Number(up.affectedRows) !== states[i].n) throw fail('CHILD_COUNT', `${ch.table}: ${up.affectedRows} row(s) moved, ${states[i].n} expected`);
      inject(`after-child:${ch.table}`);
    }
    // 3 — the old row: the engine refuses this while ANY row of any table still names it
    const del = await send(`DELETE FROM ${m}.\`tenants\` WHERE id = ?`, [from]);
    if (Number(del.affectedRows) !== 1) throw fail('DELETE_COUNT', 'the old row was not deleted exactly once');
    inject('after-delete');
    // 4 — the real slug, database name and bucket; a self-updating column keeps its value
    const keepSelf = plan.onUpdate.map((c) => `, ${q(c)} = ${q(c)}`).join('');
    const buckets = BUCKET_COLUMNS.filter((c) => plan.columns.includes(c));
    const fin = await send(`UPDATE ${m}.\`tenants\` SET \`slug\` = ?, \`db_name\` = ?${buckets.map((c) => `, ${q(c)} = ?`).join('')}${keepSelf} WHERE id = ?`,
      [was.get('slug'), was.get('db_name'), ...buckets.map((c) => was.get(c)), to]);
    if (Number(fin.affectedRows) !== 1) throw fail('RESTORE_COUNT', 'the new row was not given its values exactly once');
    inject('after-restore');
    // ── verified before COMMIT ──
    const after = await rowText(send, m, plan.columns, to, false);
    if (!after) throw fail('VERIFY_ROW', 'the new row is not there');
    for (const [c, v] of after) {
      if (c === 'id') { if (v !== String(to)) throw fail('VERIFY_ROW', 'the new row has another id'); continue; }
      if (v !== was.get(c)) throw fail('VERIFY_ROW', `the new row differs from the old one in ${c}`);
    }
    if ((await send(`SELECT id FROM ${m}.\`tenants\` WHERE id = ?`, [from])).length) throw fail('VERIFY_ROW', 'the old row is still there');
    const [totalNow] = await send(`SELECT COUNT(*) AS n FROM ${m}.\`tenants\``);
    if (Number(totalNow.n) !== Number(total.n)) throw fail('VERIFY_TOTAL', 'the number of tenants changed');
    for (let i = 0; i < plan.children.length; i += 1) {
      const ch = plan.children[i];
      const now = await childState(send, m, ch, to);
      if (now.n !== states[i].n || now.d !== states[i].d) throw fail('VERIFY_CHILD', `${ch.table}: the rows under ${to} are not the rows that were under ${from}`);
      if ((await childState(send, m, ch, from)).n !== 0) throw fail('VERIFY_CHILD', `${ch.table}: a row still names ${from}`);
      const [orphans] = await send(`SELECT COUNT(*) AS n FROM ${m}.${q(ch.table)} c LEFT JOIN ${m}.\`tenants\` t ON t.id = c.${q(ch.column)} WHERE t.id IS NULL`);
      if (Number(orphans.n) !== 0) throw fail('VERIFY_ORPHANS', `${ch.table}: ${orphans.n} row(s) name a tenant that is not there`);
    }
    inject('before-commit');
    // A COMMIT that does not answer is neither a commit nor a rollback: the server may have applied it before the
    // connection died. Said as it is (run() names the CHECK as the first thing to run) — never "rolled back".
    try { await send('COMMIT'); inject('after-commit'); } catch (err) { throw Object.assign(err instanceof Error ? err : new Error(String(err)), { commitUnknown: true }); }
    return { moved: states.map((s, i) => ({ table: plan.children[i].table, rows: s.n })) };
  } catch (err) {
    if (!(err && err.commitUnknown)) await send('ROLLBACK').catch(() => {});
    throw err;
  }
}

/** The COMMENT step: DDL, after the transaction, idempotent. → 'done' | 'nothing' | a failure CODE */
async function fixComment(conn, { masterDb, state }) {
  if (state !== 'old') return 'nothing';
  const send = sender(conn);
  try {
    await send(`SET SESSION lock_wait_timeout = ${LOCK_WAIT_S}`);
    await send(commentSql(q(masterDb)));
    return 'done';
  } catch (err) { return codeOf(err); }
}

/** The one DDL statement of this script. `m` is the back-quoted registry schema name. */
function commentSql(m) {
  return `ALTER TABLE ${m}.\`tenants\` MODIFY COLUMN \`id\` int unsigned NOT NULL COMMENT '${master.TENANT_ID_COMMENT}', ALGORITHM=INSTANT`;
}

/** CHECK (default) or --apply. `conn` is ONE mysql2 promise connection. → { ok, moved: boolean, pending } */
async function run(conn, { apply = false, masterDb = master.DEFAULT_MASTER, from, to, log = console.log, inject } = {}) {
  const dbTail = masterDb === master.DEFAULT_MASTER ? '' : ` --database ${masterDb}`;
  const rerun = `node scripts/ycMasterRenumber.js ${from} ${to}${dbTail}`;
  const list = `node scripts/tenants.js list${masterDb === master.DEFAULT_MASTER ? '' : ` --master ${masterDb}`}`;
  // Whenever the registry says <to> and a service may still say <from>, this is the FIRST thing to do: until then
  // every registry load of that service is refused. Said on every last line printed in that state.
  const tellService = `FIRST, if tenant ${to} is the environment-wired tenant: set IMPLICIT_TENANT_ID=${to} on the service NOW (until then its registry loads are refused and no new instance starts — ref/TENANCY_RUNBOOK.md "Renumbering a tenant / the platform tenant") and in this shell's .env; then ${list}`;
  log(`renumber tenant ${from} → ${to} — ${apply ? 'APPLY' : 'CHECK (read-only)'}; registry schema ${masterDb}`);
  const send = sender(conn);
  const fkOn = async () => Number((await send('SELECT @@SESSION.foreign_key_checks AS v'))[0].v) === 1;
  let state = await inspect(conn, { masterDb, from, to });
  if (state.problems.length) {
    for (const p of state.problems) log(`  ✗ ${p}`);
    log(`\nNO-GO — ${state.problems.length} problem(s) above; nothing was changed. Fix them, then: ${rerun}`);
    return { ok: false, moved: false, pending: 0 };
  }
  const commentLine = { old: 'the COMMENT of tenants.id still says the id never changes and that 1 is the first firm', new: 'the COMMENT of tenants.id is the current one', other: 'the COMMENT of tenants.id is neither text this script knows — left alone', 'unknown shape': 'tenants.id is not exactly `int unsigned NOT NULL` — its COMMENT is left alone' }[state.comment];
  const steps = (state.comment === 'old' ? 1 : 0) + (state.state === 'move' ? 1 : 0);
  // the COMMENT first: it changes no row, so a failure of it leaves nothing half done, and nothing is owed after the move
  log(`  ${state.comment === 'old' ? (apply ? 'will: ' : 'would: ') + 'replace it — ' : '= '}${commentLine}`);
  if (state.state === 'done') log(`  = tenant ${from} is not on the registry and tenant ${to} (${state.tenant.slug}) is: nothing to move`);
  else {
    log(`  ${apply ? 'will' : 'would'}: move tenant ${from} (${state.tenant.slug}, ${state.tenant.status}) to id ${to}, in one transaction`);
    for (const ch of state.children) log(`    ${ch.table}.${ch.column}: ${ch.rows} row(s)`);
    log(`  note: after this a process that still takes tenant ${from} for the environment-wired tenant refuses every registry load (slug_taken) — see ref/TENANCY_RUNBOOK.md before --apply`);
  }
  const alreadyThere = `tenant ${to} (${state.tenant.slug}) is on the registry and tenant ${from} is not`;
  if (!steps) {
    log(`\nGO — nothing to do: ${alreadyThere}. Next: ${tellService}`);
    return { ok: true, moved: false, pending: 0 };
  }
  if (!apply) {
    log(`\nGO — ${steps} step(s) to run, nothing changed yet. Next: ${rerun} --apply`);
    return { ok: true, moved: false, pending: steps };
  }
  const wasDone = state.state === 'done';
  let moved = false;
  let failure = null;
  let unknown = false;
  let comment = 'nothing';
  let held;
  try {
    held = await withRegistryLock(send, masterDb, async () => {
      comment = await fixComment(conn, { masterDb, state: state.comment });
      if (comment === 'done') log('  ✓ the COMMENT of tenants.id replaced');
      else if (comment !== 'nothing') { log(`  ✗ the COMMENT of tenants.id was not replaced (${comment}) — nothing was moved`); return; }
      if (state.state !== 'move') return;
      try {
        const res = await move(conn, { masterDb, from, to, plan: state, inject });
        moved = true;
        log(`  ✓ tenant ${from} is tenant ${to} (${res.moved.map((x) => `${x.table} ${x.rows}`).join(', ') || 'no child rows'}) — verified, committed`);
      } catch (err) {
        failure = codeOf(err);
        unknown = !!(err && err.commitUnknown);
        if (unknown) log(`  ✗ COMMIT did not answer (${failure}) — whether it was applied is NOT known`);
        else log(`  ✗ the move failed (${failure})${failure === 'ER_LOCK_WAIT_TIMEOUT' ? ` — a row or a table of the registry was in use for more than ${LOCK_WAIT_S} s` : ''} — rolled back`);
      }
    });
  } catch (err) {
    // the connection itself (the lock's own statements): nothing of the move was started unless a line above says so
    if (!unknown) { failure = failure || codeOf(err); }
    held = {};
  }
  if (held.locked) {
    log('  ✗ another run holds the provisioning lock of this registry (scripts/tenants.js) — wait for it, then run again');
    log(`\nNO-GO — nothing was changed. Run again: ${rerun} --apply`);
    return { ok: false, moved: false, pending: steps };
  }
  // the end state, read again — on a connection that may be gone
  let fk = false;
  let readable = true;
  try { fk = await fkOn(); state = await inspect(conn, { masterDb, from, to }); } catch (_err) { readable = false; }
  if (unknown || !readable) {
    if (readable && !state.problems.length && state.state === 'done') {
      log(`\nNO-GO — COMMIT did not answer (${failure}), and the registry, read again, says tenant ${from} IS tenant ${to} now. Next: ${tellService}`);
      return { ok: false, moved: true, pending: 0 };
    }
    if (readable && !state.problems.length && state.state === 'move') {
      log(`\nNO-GO — COMMIT did not answer (${failure}), and the registry, read again, is as it was: tenant ${from} was not moved. Run again: ${rerun}`);
      return { ok: false, moved: false, pending: steps };
    }
    log(`\nNO-GO — the connection failed (${failure || 'ERROR'}) and the registry could not be read again: whether tenant ${from} is tenant ${to} now is NOT KNOWN. FIRST run the check, which is read-only and says which: ${rerun} — "nothing to do" means the tenant WAS moved, and then: ${tellService}`);
    return { ok: false, moved: false, pending: steps };
  }
  if (!fk) log('  ✗ foreign_key_checks is not 1 on this session');
  if (comment !== 'done' && comment !== 'nothing') {
    log(`\nNO-GO — the COMMENT of tenants.id was not replaced (${comment}), so nothing was moved${wasDone ? `; ${alreadyThere}. Next: ${tellService}` : `. Run again: ${rerun}`}`);
    return { ok: false, moved: false, pending: steps };
  }
  if (failure !== null) {
    const asWas = !state.problems.length && state.state === 'move';
    log(`\nNO-GO — the move failed (${failure}) and ${asWas ? `the registry is as it was: no row was changed${comment === 'done' ? ' (the column COMMENT was replaced, and stands)' : ''}` : 'the registry is NOT as it was read before — read it'}. Run again: ${rerun}`);
    return { ok: false, moved: false, pending: steps };
  }
  if (state.problems.length || state.state !== 'done' || !fk) {
    for (const p of state.problems) log(`  ✗ ${p}`);
    log(`\nNO-GO — the end state is not what was written${moved ? `, and tenant ${from} WAS moved to ${to} (committed)` : ''}. Next: ${moved ? `${tellService}; and read the registry` : `read the registry: ${list}`}`);
    return { ok: false, moved, pending: 0 };
  }
  if (moved) {
    // the freed id: provisioning gives a new tenant the highest id + 1 unless told, which may be the one just left
    try {
      const [top] = await send(`SELECT MAX(id) AS m FROM ${q(masterDb)}.\`tenants\``);
      if (Number(top.m) < from) log(`  note: id ${from} is free again and is above every id on the registry, so the next \`tenants.js provision\` would take it. Tokens minted for tenant ${from} live up to 90 days: give the next tenant --id ${from + 1} or more`);
    } catch (_err) { /* a note only */ }
    log(`\nGO — tenant ${from} is tenant ${to} (${state.tenant.slug}); end state verified. Next: ${tellService}`);
    return { ok: true, moved: true, pending: 0 };
  }
  log(`\nGO — the COMMENT of tenants.id is replaced; ${alreadyThere}. Next: ${tellService}`);
  return { ok: true, moved: false, pending: 0 };
}

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const args = parseArgs(process.argv.slice(2));
  const adminHost = process.env.admin_host || process.env.host;
  const adminPort = process.env.admin_port ? Number(process.env.admin_port) : undefined;
  const adminUser = process.env.admin_user || process.env.user;
  const adminPass = process.env.admin_password !== undefined ? process.env.admin_password : process.env.password;
  (async () => {
    let conn;
    try {
      if (args.error) throw new Error(`${args.error}. Usage: node scripts/ycMasterRenumber.js <from> <to> [--apply] [--database <schema>]`);
      for (const [k, v] of Object.entries({ host: adminHost, user: adminUser })) {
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
      console.log(`server ${adminHost}:${adminPort || 3306} as ${adminUser}`);
      conn = mysql.createConnection({ host: adminHost, ...(adminPort ? { port: adminPort } : {}), user: adminUser, password: adminPass, timezone: 'Z', connectTimeout: 15_000 }).promise();
      const r = await run(conn, { apply: args.apply, masterDb: args.masterDb, from: args.from, to: args.to });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — could not ${conn ? 'finish' : 'start'}. Nothing was changed unless a ✓ line says so. Run again to resume.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}

module.exports = { run, inspect, move, parseArgs, commentSql, OLD_COMMENT_MARK, KNOWN_UNIQUE };
