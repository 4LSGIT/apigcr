// services/platform/schemaDrift.js
//
// Is a tenant's schema in step with tenant 1's? (tenancy PC2.5)
//
// "TENANT 1" here, in the findings' words and in every caller, is the REFERENCE:
// the implicit tenant (lib/tenant.js implicit()), the environment-wired one that
// migrations reach first. This file is handed two handles and knows no tenant
// id; its callers ask lib/tenant.js which tenant that is and never compare an
// id with 1. A platform tenant is to take id 1 (ruled): the words change then.
//
// Every tenant has its own schema, and a migration is applied to each by hand
// or by `scripts/tenants.js migrate`. The migration ledger knows what was RUN
// through that runner; this file says what each schema IS, by reading the
// server's own description of it (information_schema) and comparing.
//
//   snapshot(q, schemaName?)        one schema's shape → a plain object
//   expectedCustomColumns(q, name?) the columns that schema's own field_defs
//                                   account for (the reconciler's rule)
//   diff(reference, tenant, { refCustom, tenantCustom })  → [{ class, object, detail }]
//   summary(findings)               → { byClass, behind, ahead, comments, orphans, total }
//   cap(findings, n)                → { shown, total, more }
//   read(q, schemaName?)            snapshot + custom columns, one at a time per handle
//   check(refQ, tenantQ)            both read, compared → { findings, summary }
//
// `q` is anything with query({ sql, values, timeout }) → [rows]: a tenant's
// pool (no schema name: every statement says DATABASE()) or the operator's
// one connection (the schema's name is bound). This file opens nothing.
//
// THE REFERENCE IS TENANT 1's LIVE SCHEMA, not ref/database.sql. Every
// migration is applied to tenant 1 first, and the committed dump is written
// from tenant 1 at the next commit: between a migration and the deploy of
// that commit the copy of the dump a running instance holds is BEHIND the
// live schema, so a comparison against it would call a tenant that has the
// migration "ahead" and one that lacks it "in step".
//
// WHAT IS READ: tables (engine, collation, comment), columns (type, nullable,
// default, extra, character set, collation, generation expression, comment —
// never the position), indexes (uniqueness, type, visibility, the columns in
// order with sub-part, expression and direction), foreign keys (columns,
// referenced table and columns, both rules), CHECK constraints (clause,
// enforced), triggers (table, timing, event, body) and views (definition,
// security). NOT READ: stored routines and events (the schema template
// refuses a dump that holds one), table options other than the three above,
// partitions, and what a trigger was created under (its sql_mode and
// character set: tenant 1's triggers were typed in whatever session made
// them).
//
// WHAT TWO HEALTHY SCHEMAS DIFFER IN, and is therefore not compared:
//   - AUTO_INCREMENT counters and DEFINERs: never selected;
//   - a column's position: a migration appends, a new tenant is built in the
//     dump's order;
//   - the schema's own name inside a view's definition, a trigger's body or a
//     CHECK clause: taken out of the text (`name`. → nothing) where it is read.
//     The name is used for that and is in nothing this file returns;
//   - the contacts trigger the template rewrites (services/platform/
//     schemaTemplate.js TRIGGER_FIX): the REFERENCE's body is passed through
//     schemaTemplate.tenantTriggerText — the template's own four edits — and
//     compared after it. A reference whose trigger is not tenant 1's version
//     is compared as it stands;
//   - the table the template leaves out (IGNORED_TABLES): the TABLE of that
//     name with its columns, indexes, keys, checks and its own triggers — not
//     a column, an index, a view or a trigger that merely has the same name;
//   - custom-field columns. A tenant's active field_defs each have a column
//     of the field's name on the entity's table, and an index when indexed
//     (services/fieldDefReconciler.js planFor — asked, not re-derived). Such a
//     column, and an index that covers only such columns, is that tenant's
//     own and is left out on that side. A `cf_` column on an entity table
//     that NO active field definition of its own schema accounts for, and
//     an index over only `cf_` columns that none accounts for (its field is
//     not indexed, or the index is not the reconciler's), is reported, class
//     orphan_custom, and not compared further. NOT judged: whether an
//     accounted column has the type its field asks for, and a field
//     definition whose column is not there yet — both are the reconciler's
//     to repair, and its own report.
//
// AN ACCOUNT THAT CANNOT SEE IS NOT "NOTHING THERE". information_schema shows
// a trigger only to an account with TRIGGER on the table, and a view's text
// only with SHOW VIEW; without them the rows are silently absent or empty and
// every trigger would read as missing. Blindness is judged by EVIDENCE, and
// an account that fails it is refused (DRIFT_BLIND, with `reason`):
//   - `triggers`: SHOW GRANTS, which answers for the session and so includes
//     what its ACTIVE roles hold (Cloud SQL's root holds everything through a
//     role, and information_schema's privilege tables list none of it), must
//     carry TRIGGER or ALL PRIVILEGES on *.* or on this schema's database
//     level. How a database-level name is read depends on the server's
//     partial_revokes, read with the first statement: ON (production), the
//     name is the schema's own name, compared as written; OFF, it is a
//     pattern, and the server goes by ONE fitting grant, the most specific,
//     never the union, so when several fit EVERY one must carry the
//     privilege. A role that is granted and not active adds no line. TRIGGER
//     on single tables is NOT enough: such an account sees those tables'
//     triggers and no others, with nothing to say the rest are hidden (3 of 13
//     on the scratch engine), so it is refused, which is a false refusal when
//     it happens to hold every table and never a false finding; and a
//     table-level TRIGGER line beside database-level sight is refused too,
//     as a sign that the database-level grant did not count. A REVOKE line
//     that names TRIGGER on this schema, or one that cannot be read, refuses.
//     So does every line of a session in ANSI_QUOTES mode, which prints
//     "db".* where the parser wants backticks: fail closed.
//   - `triggers_none_seen`: the grants say the account sees triggers, the
//     schema has a `contacts` table and no trigger came back. Every schema
//     built from the template has triggers on that table, so either the
//     grants were read wrongly or the schema lost every trigger: the two kinds
//     of evidence disagree and the read is refused, not believed.
//   - `views`: a view whose text comes back empty (no SHOW VIEW).
// SHOW GRANTS takes no optimizer hint, so it is the one statement here with no
// server-side limit: only the driver's timeout bounds it. It reads the
// session's own grants from memory and takes no table lock.
//
// BOUNDS. Every statement carries MAX_EXECUTION_TIME, so the SERVER ends it
// and the connection goes back (the driver's own timeout only stops waiting;
// see services/platform/tenantOverview.js). One read is out on a handle at a
// time: a second caller waits for THAT read (`readsOut`, a WeakMap keyed by
// the handle, emptied as the read settles), so tenant 1's schema is read once
// however many tenants are compared at the same moment. A read stops sending
// statements once READ_MS has passed.
'use strict';

const crypto = require('crypto');
const { tenantTriggerText, TRIGGER_FIX, LEFT_OUT_TABLE } = require('./schemaTemplate');

// services/platform/schemaTemplate.js leaves this table of tenant 1 out of every new tenant's schema.
const IGNORED_TABLES = Object.freeze([LEFT_OUT_TABLE]);

const STATEMENT_SERVER_MS = 3000;      // the server ends a statement itself at this
const STATEMENT_MS = 4000;             // and the driver stops waiting at this (above it, so the server is first)
const READ_MS = 10 * 1000;             // one schema's whole read: no statement is sent after it
const CHECK_MS = 12 * 1000;            // a caller of check() waits this long, the wait for connections included
const DETAIL_MAX = 160;                // one value inside a finding's detail

const CLASSES = Object.freeze([
  'missing_table', 'extra_table', 'table_differs',
  'missing_column', 'extra_column', 'column_differs',
  'missing_index', 'extra_index', 'index_differs',
  'fk_differs', 'check_differs', 'trigger_differs', 'view_differs',
  'comment_differs', 'orphan_custom',
]);
const BEHIND = Object.freeze(CLASSES.filter((c) => (c.startsWith('missing_') || c.endsWith('_differs')) && c !== 'comment_differs'));
const AHEAD = Object.freeze(CLASSES.filter((c) => c.startsWith('extra_')));
const CUSTOM_LOOKING = /^cf_/i;
// every schema built from the template has triggers on this table (the per-tenant one among them)
const TRIGGERED_TABLE = 'contacts';

const HINT = `/*+ MAX_EXECUTION_TIME(${STATEMENT_SERVER_MS}) */`;

// The fixed statements, for a schema named by `S`: DATABASE() on a tenant's own pool, a bound ? on the operator's
// connection. Nothing else varies.
function statementsFor(S) {
  return Object.freeze({
    self: `SELECT ${HINT} ${S} AS own, @@partial_revokes AS literal_names`,
    // no hint is possible on SHOW: the driver's timeout is its only limit (see the header)
    grants: 'SHOW GRANTS',
    tables: `SELECT ${HINT} TABLE_NAME AS t, TABLE_TYPE AS kind, ENGINE AS engine, TABLE_COLLATION AS collation, TABLE_COMMENT AS comment FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${S}`,
    columns: `SELECT ${HINT} TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra, CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation, GENERATION_EXPRESSION AS expr, COLUMN_COMMENT AS comment FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${S}`,
    indexes: `SELECT ${HINT} TABLE_NAME AS t, INDEX_NAME AS i, NON_UNIQUE AS non_unique, SEQ_IN_INDEX AS seq, COLUMN_NAME AS c, SUB_PART AS sub_part, INDEX_TYPE AS type, EXPRESSION AS expr, COLLATION AS dir, IS_VISIBLE AS visible FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ${S}`,
    fkColumns: `SELECT ${HINT} TABLE_NAME AS t, CONSTRAINT_NAME AS k, ORDINAL_POSITION AS seq, COLUMN_NAME AS c, (REFERENCED_TABLE_SCHEMA <> TABLE_SCHEMA) AS elsewhere, REFERENCED_TABLE_NAME AS rt, REFERENCED_COLUMN_NAME AS rc FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ${S} AND REFERENCED_TABLE_NAME IS NOT NULL`,
    fkRules: `SELECT ${HINT} TABLE_NAME AS t, CONSTRAINT_NAME AS k, UPDATE_RULE AS on_update, DELETE_RULE AS on_delete FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ${S}`,
    checks: `SELECT ${HINT} tc.TABLE_NAME AS t, tc.CONSTRAINT_NAME AS k, tc.ENFORCED AS enforced, cc.CHECK_CLAUSE AS clause FROM information_schema.TABLE_CONSTRAINTS tc JOIN information_schema.CHECK_CONSTRAINTS cc ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME WHERE tc.CONSTRAINT_SCHEMA = ${S} AND tc.CONSTRAINT_TYPE = 'CHECK'`,
    triggers: `SELECT ${HINT} TRIGGER_NAME AS g, EVENT_OBJECT_TABLE AS t, ACTION_TIMING AS timing, EVENT_MANIPULATION AS event, ACTION_STATEMENT AS body FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ${S}`,
    views: `SELECT ${HINT} TABLE_NAME AS v, VIEW_DEFINITION AS definition, SECURITY_TYPE AS security FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ${S}`,
  });
}
const OWN_SQL = statementsFor('DATABASE()');
const NAMED_SQL = statementsFor('?');
const DEFS_SQL = `SELECT ${HINT} entity, field_key, field_type, indexed FROM field_defs WHERE active = 1 ORDER BY id`;
const backtick = (name) => '`' + String(name).replace(/`/g, '``') + '`';
const defsSqlIn = (schemaName) => `SELECT ${HINT} entity, field_key, field_type, indexed FROM ${backtick(schemaName)}.field_defs WHERE active = 1 ORDER BY id`;

const failure = (code, text, extra) => Object.assign(new Error(text), { code }, extra || {});
const str = (v) => (v === null || v === undefined ? null : (Buffer.isBuffer(v) ? v.toString('utf8') : String(v)));

// ── what SHOW GRANTS says ──────────────────────────────────────────────────
// One line → { kind } : 'privileges' { revoke, all, privileges[], level 'global' | 'schema' | 'table' | 'routine',
// schema, table }, 'roles' (GRANT `r`@`%` TO …: a role's NAME, which carries no privilege itself; what an active role
// holds is already in the account's own lines), 'other' (PROXY and the like), 'unread'. Text inside quotes and column
// lists is stepped over, never searched, so a name cannot pose as a keyword.
function topLevel(text, from, words) {
  let quote = null;
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) { if (text[i + 1] === quote) i++; else quote = null; }
      continue;
    }
    if (ch === '`' || ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '(') { depth++; continue; }
    if (ch === ')') { depth--; continue; }
    if (depth !== 0 || ch !== ' ') continue;
    for (const w of words) if (text.startsWith(' ' + w + ' ', i)) return { at: i, word: w };
  }
  return null;
}
const QUOTED = '`((?:[^`]|``)+)`';
const OBJECT = new RegExp('^(?:(TABLE|FUNCTION|PROCEDURE) )?(?:(\\*)\\.\\*|' + QUOTED + '\\.(?:(\\*)|' + QUOTED + '))$');
const unquoted = (name) => name.replace(/``/g, '`');
function grantLine(line) {
  const text = String(line === null || line === undefined ? '' : line).trim();
  const head = /^(GRANT|REVOKE) /.exec(text);
  if (!head) return { kind: 'unread' };
  const revoke = head[1] === 'REVOKE';
  const first = topLevel(text, head[0].length - 1, ['ON', revoke ? 'FROM' : 'TO']);
  if (!first) return { kind: 'unread', revoke };
  if (first.word !== 'ON') return { kind: 'roles', revoke };
  const end = topLevel(text, first.at + 3, [revoke ? 'FROM' : 'TO']);
  if (!end) return { kind: 'unread', revoke };
  const object = OBJECT.exec(text.slice(first.at + 4, end.at));
  if (!object) return { kind: 'other', revoke };
  const privileges = [];
  const list = text.slice(head[0].length, first.at);
  let start = 0;
  for (;;) {
    const comma = topLevelComma(list, start);
    const one = list.slice(start, comma === -1 ? list.length : comma).trim().toUpperCase().replace(/\s+/g, ' ');
    // a privilege with a column list holds only on those columns: it is no privilege on the table
    if (one && !one.includes('(')) privileges.push(one);
    if (comma === -1) break;
    start = comma + 1;
  }
  const routine = object[1] === 'FUNCTION' || object[1] === 'PROCEDURE';
  const level = routine ? 'routine' : (object[2] ? 'global' : (object[4] ? 'schema' : 'table'));
  return {
    kind: 'privileges', revoke, level, privileges,
    all: privileges.includes('ALL PRIVILEGES') || privileges.includes('ALL'),
    schema: object[3] === undefined ? null : unquoted(object[3]),
    table: object[5] === undefined ? null : unquoted(object[5]),
  };
}
function topLevelComma(text, from) {
  let quote = null;
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) { if (text[i + 1] === quote) i++; else quote = null; }
      continue;
    }
    if (ch === '`' || ch === "'" || ch === '"') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) return i;
  }
  return -1;
}
// With partial_revokes OFF a database name in a grant is a LIKE pattern: `_` one character, `%` any run, a backslash
// before either (or itself) makes it literal. (With it ON the name is the name: triggerSight then compares, and does
// not call this.) Exact case. No backtracking beyond the last `%`.
function patternFits(pattern, name) {
  const parts = [];
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\' && i + 1 < pattern.length) parts.push({ ch: pattern[++i] });
    else if (ch === '%') parts.push({ run: true });
    else if (ch === '_') parts.push({ one: true });
    else parts.push({ ch });
  }
  let p = 0;
  let n = 0;
  let star = -1;
  let mark = 0;
  while (n < name.length) {
    if (p < parts.length && !parts[p].run && (parts[p].one || parts[p].ch === name[n])) { p++; n++; }
    else if (p < parts.length && parts[p].run) { star = p++; mark = n; }
    else if (star !== -1) { p = star + 1; n = ++mark; }
    else return false;
  }
  while (p < parts.length && parts[p].run) p++;
  return p === parts.length;
}
// → { sees, why }. See the header. `literal` is the server's @@partial_revokes: true, a database-level name is the
// schema's own name and nothing else; false, it is a pattern, and the server judges by ONE fitting grant, so every
// fitting one must carry the privilege. Anything else (the value could not be read) is refused.
function triggerSight(lines, schema, literal) {
  if (!Array.isArray(lines) || lines.length === 0) return { sees: false, why: 'SHOW GRANTS answered nothing' };
  if (literal !== true && literal !== false) return { sees: false, why: 'the server did not say how it reads a database name in a grant (partial_revokes)' };
  let everywhere = false;
  let tables = 0;
  let fitting = 0;
  let holding = 0;
  for (const line of lines) {
    const g = grantLine(line);
    if (g.kind === 'unread') return { sees: false, why: 'a line of SHOW GRANTS could not be read' };
    if (g.kind === 'other' && g.revoke) return { sees: false, why: 'a REVOKE line of SHOW GRANTS could not be read' };
    if (g.kind !== 'privileges' || g.level === 'routine') continue;
    const holds = g.all || g.privileges.includes('TRIGGER');
    if (g.revoke) {
      // read both ways, whatever the server's setting: a line that takes away is never read narrowly
      if (holds && (g.level === 'global' || g.schema === schema || patternFits(g.schema, schema))) return { sees: false, why: 'TRIGGER is revoked on this schema' };
      continue;
    }
    if (g.level === 'global') { if (holds) everywhere = true; continue; }
    if (g.level === 'table') { if (holds && g.schema === schema) tables++; continue; }
    if (!(literal ? g.schema === schema : patternFits(g.schema, schema))) continue;
    fitting++;
    if (holds) holding++;
  }
  if (everywhere) return { sees: true, why: null };
  if (holding === 0) return { sees: false, why: tables ? `TRIGGER is held on ${tables} table(s) only, so other tables' triggers would be hidden` : 'no TRIGGER on *.* or on this schema, directly or through an active role' };
  if (holding !== fitting) return { sees: false, why: `${fitting} database-level grants fit this schema and ${fitting - holding} of them without TRIGGER: the server goes by one of them` };
  if (tables) return { sees: false, why: `TRIGGER is also held on ${tables} table(s) of this schema one by one, which a database-level grant that counted would make needless` };
  return { sees: true, why: null };
}

// One statement → its rows. `ctl.until` is when the read gives up: nothing is sent after it.
async function rowsOf(q, ctl, sql, values) {
  if (ctl && Date.now() > ctl.until) throw failure('DRIFT_TIMEOUT', 'the schema read was given up on');
  const out = await q.query({ sql, values: values || [], timeout: STATEMENT_MS });
  const rows = Array.isArray(out) ? out[0] : null;
  if (!Array.isArray(rows)) throw failure('DRIFT_BAD_RESULT', 'a schema read answered no rows array');
  return rows;
}

// See the header. → { tables, views, columns, indexes, fks, checks, triggers } — every key a plain object by name.
async function snapshot(q, schemaName, ctl) {
  const named = schemaName !== undefined && schemaName !== null;
  if (named && (typeof schemaName !== 'string' || schemaName === '')) throw failure('DRIFT_BAD_SCHEMA', 'not a schema name');
  const SQL = named ? NAMED_SQL : OWN_SQL;
  const ask = (key) => rowsOf(q, ctl, SQL[key], named ? Array((SQL[key].match(/\?/g) || []).length).fill(schemaName) : []);

  const self = await ask('self');
  const own = self.length === 1 ? str(self[0].own) : null;
  if (!own) throw failure('DRIFT_NO_SCHEMA', 'the handle has no schema to read');
  // 1 or 0 as the server answers it; any other answer is not known, and refused below
  const flag = str(self[0].literal_names);
  const literal = flag === '1' ? true : (flag === '0' ? false : null);
  const sight = triggerSight((await ask('grants')).map((r) => str(Object.values(r || {})[0])), own, literal);
  if (!sight.sees) throw failure('DRIFT_BLIND', `the account cannot be shown to see the schema's triggers: ${sight.why}`, { reason: 'triggers' });
  // the schema's own name in front of an object, in text the server wrote: taken out
  const mine = backtick(own) + '.';
  const unqualified = (text) => (text === null ? null : text.split(mine).join(''));

  const snap = { tables: {}, views: {}, columns: {}, indexes: {}, fks: {}, checks: {}, triggers: {} };
  for (const r of await ask('tables')) {
    if (String(r.kind) !== 'BASE TABLE') continue;                 // a view is read below
    snap.tables[str(r.t)] = { engine: str(r.engine), collation: str(r.collation), comment: str(r.comment) || '' };
  }
  const under = (bag, t) => (bag[t] = bag[t] || {});
  for (const r of await ask('columns')) {
    const t = str(r.t);
    if (!snap.tables[t]) continue;                                 // a view's columns are its definition's
    under(snap.columns, t)[str(r.c)] = {
      type: str(r.type), nullable: str(r.nullable), dflt: str(r.dflt), extra: str(r.extra) || '', charset: str(r.charset), collation: str(r.collation),
      expr: unqualified(str(r.expr)) || '', comment: str(r.comment) || '',
    };
  }
  const parts = [];
  for (const r of await ask('indexes')) parts.push(r);
  parts.sort((a, b) => Number(a.seq) - Number(b.seq));
  for (const r of parts) {
    const ix = (under(snap.indexes, str(r.t))[str(r.i)] = under(snap.indexes, str(r.t))[str(r.i)] || { unique: Number(r.non_unique) === 0, type: str(r.type), visible: str(r.visible), parts: [] });
    ix.parts.push({ column: str(r.c), subPart: r.sub_part === null || r.sub_part === undefined ? null : Number(r.sub_part), expr: unqualified(str(r.expr)), dir: str(r.dir) });
  }
  const fkParts = [];
  for (const r of await ask('fkColumns')) fkParts.push(r);
  fkParts.sort((a, b) => Number(a.seq) - Number(b.seq));
  for (const r of fkParts) {
    const fk = (under(snap.fks, str(r.t))[str(r.k)] = under(snap.fks, str(r.t))[str(r.k)] || { columns: [], refTable: str(r.rt), refColumns: [], elsewhere: Number(r.elsewhere) === 1, onUpdate: null, onDelete: null });
    fk.columns.push(str(r.c));
    fk.refColumns.push(str(r.rc));
  }
  for (const r of await ask('fkRules')) {
    const fk = snap.fks[str(r.t)] && snap.fks[str(r.t)][str(r.k)];
    if (fk) { fk.onUpdate = str(r.on_update); fk.onDelete = str(r.on_delete); }
  }
  for (const r of await ask('checks')) under(snap.checks, str(r.t))[str(r.k)] = { clause: unqualified(str(r.clause)) || '', enforced: str(r.enforced) };
  for (const r of await ask('triggers')) snap.triggers[str(r.g)] = { table: str(r.t), timing: str(r.timing), event: str(r.event), body: unqualified(str(r.body)) || '' };
  if (Object.keys(snap.triggers).length === 0 && snap.tables[TRIGGERED_TABLE]) {
    throw failure('DRIFT_BLIND', `the grants say the account sees triggers and none came back on a schema that has ${TRIGGERED_TABLE}: the account is blind or the schema has lost every trigger (look with SHOW TRIGGERS as root)`, { reason: 'triggers_none_seen' });
  }
  for (const r of await ask('views')) {
    const definition = str(r.definition) || '';
    if (definition === '') throw failure('DRIFT_BLIND', 'the account cannot see a view\'s text', { reason: 'views' });
    snap.views[str(r.v)] = { definition: unqualified(definition), security: str(r.security) };
  }
  return snap;
}

// The columns and indexes the schema's own active field definitions account for, by the reconciler's own plan
// against a table that has none of them yet. → { tables: [entity tables], columns: ['table.column'], indexes: ['table.index'] }
function customOf(defs) {
  const reconciler = require('../fieldDefReconciler');          // lazy: it loads the field-definition service
  const fieldDefs = require('../fieldDefService');
  const plan = reconciler.planFor(defs || [], [], []);
  const columns = [];
  const indexes = [];
  for (const step of plan.steps) {
    if (step.action === 'add_column') columns.push(`${step.table}.${String(step.key).toLowerCase()}`);
    if (step.action === 'create_index') {
      const m = /^CREATE INDEX `([^`]+)` ON /.exec(step.sql);
      if (!m) throw failure('DRIFT_PLAN_SHAPE', 'the reconciler\'s index statement is not the one this file reads');
      indexes.push(`${step.table}.${m[1].toLowerCase()}`);
    }
  }
  return { tables: Object.values(fieldDefs.ENTITY_TABLES).slice().sort(), columns: columns.sort(), indexes: indexes.sort() };
}

// See the header.
async function expectedCustomColumns(q, schemaName, ctl) {
  const named = schemaName !== undefined && schemaName !== null;
  return customOf(await rowsOf(q, ctl, named ? defsSqlIn(schemaName) : DEFS_SQL));
}

const short = (v) => {
  if (v === null || v === undefined) return 'none';
  const s = String(v);
  return s.length > DETAIL_MAX ? `${s.slice(0, DETAIL_MAX - 1)}…` : s;
};
const mark = (text) => crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 8);
// The REFERENCE in every text below: the implicit tenant (every caller's reference is its schema), said by its id —
// which follows lib/tenant.js, read once at load. "tenant 1" while the implicit tenant is 1; never a literal.
const REFERENCE_NAME = `tenant ${require('../../lib/tenant').rules.IMPLICIT_ID}`;
const HERE = 'only on this tenant';
const THERE = `only on ${REFERENCE_NAME}`;

// What differs between two records, attribute by attribute: 'type: a → b; …', or '' when nothing does. An attribute
// in `hashed` is long text (a body, a definition): its two values are named by a short hash, never quoted.
function differing(a, b, attrs, hashed = []) {
  const out = [];
  for (const k of attrs) {
    const x = typeof a[k] === 'object' && a[k] !== null ? JSON.stringify(a[k]) : a[k];
    const y = typeof b[k] === 'object' && b[k] !== null ? JSON.stringify(b[k]) : b[k];
    if (x === y) continue;
    out.push(hashed.includes(k) ? `${k} differs (${REFERENCE_NAME} ${mark(x)}, this tenant ${mark(y)})` : `${k}: ${short(x)} → ${short(y)}`);
  }
  return out.join('; ');
}

// One side without what its own field definitions account for.
// → { columns, indexes, orphans: ['table.column'], orphanIndexes: ['table.index'] }
function withoutCustom(snap, custom) {
  const columns = {};
  const indexes = {};
  const orphans = [];
  const orphanIndexes = [];
  const tables = new Set(custom ? custom.tables : []);
  const accounted = new Set(custom ? custom.columns : []);
  const accountedIndexes = new Set(custom ? custom.indexes : []);
  for (const t of Object.keys(snap.columns)) {
    const gone = new Set();
    columns[t] = {};
    for (const [c, col] of Object.entries(snap.columns[t])) {
      const isCustom = custom && tables.has(t) && CUSTOM_LOOKING.test(c);
      if (!isCustom) { columns[t][c] = col; continue; }
      gone.add(c);
      if (!accounted.has(`${t}.${c.toLowerCase()}`)) orphans.push(`${t}.${c}`);
    }
    indexes[t] = {};
    for (const [i, ix] of Object.entries(snap.indexes[t] || {})) {
      if (gone.size && ix.parts.length && ix.parts.every((p) => p.column !== null && gone.has(p.column))) {           // an index over custom columns only
        if (!accountedIndexes.has(`${t}.${i.toLowerCase()}`)) orphanIndexes.push(`${t}.${i}`);
        continue;
      }
      indexes[t][i] = ix;
    }
  }
  for (const t of Object.keys(snap.indexes)) if (!indexes[t]) indexes[t] = snap.indexes[t];
  return { columns, indexes, orphans, orphanIndexes };
}

// The reference with the one trigger the template rewrites in the template's words. See the header.
function referenceTriggers(triggers) {
  const out = { ...triggers };
  const g = out[TRIGGER_FIX.trigger];
  if (g) {
    const body = tenantTriggerText(g.body);
    if (body !== null) out[TRIGGER_FIX.trigger] = { ...g, body };
  }
  return out;
}

// See the header. `reference` is tenant 1's snapshot, `tenant` the other's. Deterministic: by class, then object.
function diff(reference, tenant, { refCustom = null, tenantCustom = null } = {}) {
  const findings = [];
  const add = (cls, object, detail) => findings.push({ class: cls, object, detail });
  const ignored = new Set(IGNORED_TABLES);
  const names = (a, b) => [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].sort();
  const ref = withoutCustom(reference, refCustom);
  const ten = withoutCustom(tenant, tenantCustom);
  for (const o of ref.orphans) if (!ignored.has(o.split('.')[0])) add('orphan_custom', o, `on ${REFERENCE_NAME}: no active field definition accounts for this column`);
  for (const o of ten.orphans) if (!ignored.has(o.split('.')[0])) add('orphan_custom', o, 'on this tenant: no active field definition accounts for this column');
  for (const o of ref.orphanIndexes) if (!ignored.has(o.split('.')[0])) add('orphan_custom', o, `on ${REFERENCE_NAME}: no active field definition accounts for this index`);
  for (const o of ten.orphanIndexes) if (!ignored.has(o.split('.')[0])) add('orphan_custom', o, 'on this tenant: no active field definition accounts for this index');

  // by name within a table: only on one side, or differing
  const within = (t, a, b, classes, attrs, hashed) => {
    for (const n of names(a, b)) {
      const object = `${t}.${n}`;
      if (!b || !(n in b)) { add(classes.missing, object, classes.missing === classes.differs ? THERE : `${REFERENCE_NAME} has it, this tenant does not`); continue; }
      if (!a || !(n in a)) { add(classes.extra, object, classes.extra === classes.differs ? HERE : `this tenant has it, ${REFERENCE_NAME} does not`); continue; }
      const d = differing(a[n], b[n], attrs, hashed);
      if (d) add(classes.differs, object, d);
      if (classes.comment && a[n].comment !== b[n].comment) add('comment_differs', object, `comment: ${short(a[n].comment)} → ${short(b[n].comment)}`);
    }
  };
  const one = (cls) => ({ missing: cls, extra: cls, differs: cls });

  for (const t of names(reference.tables, tenant.tables).filter((n) => !ignored.has(n))) {     // the ignored TABLE, and nothing else of that name
    if (!(t in tenant.tables)) { add('missing_table', t, `${REFERENCE_NAME} has it, this tenant does not`); continue; }
    if (!(t in reference.tables)) { add('extra_table', t, `this tenant has it, ${REFERENCE_NAME} does not`); continue; }
    const d = differing(reference.tables[t], tenant.tables[t], ['engine', 'collation']);
    if (d) add('table_differs', t, d);
    if (reference.tables[t].comment !== tenant.tables[t].comment) add('comment_differs', t, `comment: ${short(reference.tables[t].comment)} → ${short(tenant.tables[t].comment)}`);
    within(t, ref.columns[t], ten.columns[t], { missing: 'missing_column', extra: 'extra_column', differs: 'column_differs', comment: true }, ['type', 'nullable', 'dflt', 'extra', 'charset', 'collation', 'expr']);
    within(t, ref.indexes[t], ten.indexes[t], { missing: 'missing_index', extra: 'extra_index', differs: 'index_differs' }, ['unique', 'type', 'visible', 'parts']);
    within(t, reference.fks[t], tenant.fks[t], one('fk_differs'), ['columns', 'refTable', 'refColumns', 'elsewhere', 'onUpdate', 'onDelete']);
    within(t, reference.checks[t], tenant.checks[t], one('check_differs'), ['clause', 'enforced']);
  }
  const inBoth = (g) => !ignored.has(g.table);
  const keep = (bag) => Object.fromEntries(Object.entries(bag || {}).filter(([, g]) => inBoth(g)));
  within('trigger', keep(referenceTriggers(reference.triggers)), keep(tenant.triggers), one('trigger_differs'), ['table', 'timing', 'event', 'body'], ['body']);
  within('view', reference.views, tenant.views, one('view_differs'), ['definition', 'security'], ['definition']);

  const rank = new Map(CLASSES.map((c, i) => [c, i]));
  const cmp = (x, y) => (x < y ? -1 : (x > y ? 1 : 0));
  return findings.sort((x, y) => (rank.get(x.class) - rank.get(y.class)) || cmp(x.object, y.object) || cmp(x.detail, y.detail));
}

// → { byClass: { class: n }, behind, ahead, comments, orphans, total }
function summary(findings) {
  const byClass = {};
  for (const f of findings || []) byClass[f.class] = (byClass[f.class] || 0) + 1;
  const count = (list) => list.reduce((n, c) => n + (byClass[c] || 0), 0);
  return { byClass, behind: count(BEHIND), ahead: count(AHEAD), comments: byClass.comment_differs || 0, orphans: byClass.orphan_custom || 0, total: (findings || []).length };
}

// The first n findings, and how many there are.
function cap(findings, n) {
  const all = findings || [];
  const shown = all.slice(0, Math.max(0, n));
  return { shown, total: all.length, more: all.length - shown.length };
}

// The read that is out on a handle, by the handle: one at a time. Emptied as each read settles.
const readsOut = new WeakMap();

// One schema read whole: its snapshot and its custom columns. One read per handle at a time (see BOUNDS).
function read(q, schemaName) {
  const named = schemaName !== undefined && schemaName !== null;
  if (!named) {
    const out = readsOut.get(q);
    if (out) return out;
  }
  const ctl = { until: Date.now() + READ_MS };
  const asked = (async () => {
    const snap = await snapshot(q, named ? schemaName : null, ctl);
    const custom = await expectedCustomColumns(q, named ? schemaName : null, ctl);
    return { snap, custom };
  })();
  if (named) return asked;                                         // the operator's one connection: its caller runs one read after another
  const settled = asked.finally(() => { if (readsOut.get(q) === settled) readsOut.delete(q); });
  settled.catch(() => {});
  readsOut.set(q, settled);
  return settled;
}

function within(work, ms, code) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(failure(code, 'timed out')), ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  work.catch(() => {});
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

// Tenant 1's handle and another tenant's, each read (at once, each on its own handle) and compared. Rejects with a
// code: DRIFT_TIMEOUT, DRIFT_BLIND (reason), a database error's own code. `side` on the error says whose read failed.
async function check(refQ, tenantQ, { refSchema = null, tenantSchema = null } = {}) {
  // whose read failed; a frozen error keeps no side
  const tag = (side) => (e) => { try { if (e && typeof e === 'object' && !e.side) e.side = side; } catch (_e) { return Promise.reject(e); } throw e; };
  const [ref, ten] = await within(Promise.all([
    Promise.resolve().then(() => read(refQ, refSchema)).catch(tag('reference')),
    Promise.resolve().then(() => read(tenantQ, tenantSchema)).catch(tag('tenant')),
  ]), CHECK_MS, 'DRIFT_TIMEOUT');
  const findings = diff(ref.snap, ten.snap, { refCustom: ref.custom, tenantCustom: ten.custom });
  return { findings, summary: summary(findings) };
}

module.exports = Object.freeze({
  snapshot, expectedCustomColumns, customOf, diff, summary, cap, read, check, grantLine, patternFits, triggerSight,
  REFERENCE_NAME, IGNORED_TABLES, CLASSES, BEHIND, AHEAD, STATEMENT_SERVER_MS, STATEMENT_MS, READ_MS, CHECK_MS, OWN_SQL, NAMED_SQL, DEFS_SQL,
});
