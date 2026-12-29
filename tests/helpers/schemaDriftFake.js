// tests/helpers/schemaDriftFake.js
//
// A handle that answers services/platform/schemaDrift.js's own statements
// from a hand-built snapshot — the shape snapshot() returns — so the rules can
// be tested without a database. What the real server answers is
// tests/schemaDrift.mysql.test.js's business; this only turns a snapshot back
// into the rows the statements would have given.
//
//   base()                 a small healthy schema (a fresh copy each call)
//   handle(snap, opts)     → { query, sent } ; opts: own (the schema's name),
//                          grants (the lines SHOW GRANTS answers; by default
//                          everything on the schema, as a tenant's own account
//                          holds it), literalNames (the server's partial_revokes,
//                          0 by default), defs (field_defs rows), fail { on: key,
//                          err }, hang: key, named (the operator's statements)
//   NO_SIGHT, allOn(own)   grant lines: a login and nothing else; all on a schema
// Every name is made up.
'use strict';

const drift = require('../../services/platform/schemaDrift');

const col = (type, over = {}) => ({ type, nullable: 'NO', dflt: null, extra: '', charset: null, collation: null, expr: '', comment: '', ...over });
const text = (type, over = {}) => col(type, { charset: 'utf8mb4', collation: 'utf8mb4_general_ci', ...over });
const index = (columns, over = {}) => ({ unique: false, type: 'BTREE', visible: 'YES', parts: columns.map((c) => ({ column: c, subPart: null, expr: null, dir: 'A' })), ...over });

function base() {
  return {
    tables: {
      cases: { engine: 'InnoDB', collation: 'utf8mb4_general_ci', comment: 'One row per case.' },
      contacts: { engine: 'InnoDB', collation: 'utf8mb4_general_ci', comment: '' },
      log: { engine: 'InnoDB', collation: 'utf8mb4_general_ci', comment: '' },
    },
    views: { case_names: { definition: 'select `cases`.`case_id` AS `case_id`,`cases`.`case_name` AS `case_name` from `cases`', security: 'DEFINER' } },
    columns: {
      cases: {
        case_id: col('int', { extra: 'auto_increment' }),
        case_name: text('varchar(100)', { dflt: '', comment: 'The name shown.' }),
        case_contact: col('int', { nullable: 'YES' }),
        custom: col('json', { nullable: 'YES' }),
      },
      contacts: { contact_id: col('int', { extra: 'auto_increment' }), contact_name: text('varchar(100)'), custom: col('json', { nullable: 'YES' }) },
      log: { log_id: col('int', { extra: 'auto_increment' }), log_data: text('text', { nullable: 'YES' }) },
    },
    indexes: {
      cases: { PRIMARY: index(['case_id'], { unique: true }), idx_case_name: index(['case_name']), fk_case_contact: index(['case_contact']) },
      contacts: { PRIMARY: index(['contact_id'], { unique: true }) },
      log: { PRIMARY: index(['log_id'], { unique: true }) },
    },
    fks: { cases: { fk_case_contact: { columns: ['case_contact'], refTable: 'contacts', refColumns: ['contact_id'], elsewhere: false, onUpdate: 'NO ACTION', onDelete: 'SET NULL' } } },
    checks: { cases: { chk_case_name: { clause: "(`case_name` <> _utf8mb4\\'x\\')", enforced: 'YES' } } },
    triggers: { after_case_insert: { table: 'cases', timing: 'AFTER', event: 'INSERT', body: 'BEGIN\n  INSERT INTO log (log_data) VALUES (NEW.case_name);\nEND' } },
  };
}

const NO_SIGHT = Object.freeze(['GRANT USAGE ON *.* TO `yc_made_up_app`@`%`']);
// as the server writes it: the name is a pattern, so its underscores are escaped
const allOn = (own) => [NO_SIGHT[0], 'GRANT ALL PRIVILEGES ON `' + String(own).replace(/[_%\\]/g, '\\$&') + '`.* TO `yc_made_up_app`@`%` WITH GRANT OPTION'];

function handle(snap, { own = 'yc_made_up', grants = null, literalNames = 0, defs = [], fail = null, hang = null, named = false } = {}) {
  const SQL = named ? drift.NAMED_SQL : drift.OWN_SQL;
  const sent = [];
  const rows = {
    self: () => [{ own, literal_names: literalNames }],
    grants: () => (grants || allOn(own)).map((line) => ({ 'Grants for yc_made_up_app@%': line })),
    tables: () => [
      ...Object.entries(snap.tables).map(([t, v]) => ({ t, kind: 'BASE TABLE', engine: v.engine, collation: v.collation, comment: v.comment })),
      ...Object.keys(snap.views).map((t) => ({ t, kind: 'VIEW', engine: null, collation: null, comment: 'VIEW' })),
    ],
    columns: () => [
      ...Object.entries(snap.columns).flatMap(([t, cols]) => Object.entries(cols).map(([c, v]) => ({ t, c, type: v.type, nullable: v.nullable, dflt: v.dflt, extra: v.extra, charset: v.charset, collation: v.collation, expr: v.expr, comment: v.comment }))),
      ...Object.keys(snap.views).map((t) => ({ t, c: 'a_view_column', type: 'int', nullable: 'NO', dflt: null, extra: '', charset: null, collation: null, expr: '', comment: '' })),
    ],
    // out of order on purpose: the reader sorts by seq
    indexes: () => Object.entries(snap.indexes).flatMap(([t, ixs]) => Object.entries(ixs).flatMap(([i, v]) => v.parts.map((p, n) => ({ t, i, non_unique: v.unique ? 0 : 1, seq: n + 1, c: p.column, sub_part: p.subPart, type: v.type, expr: p.expr, dir: p.dir, visible: v.visible })))).reverse(),
    fkColumns: () => Object.entries(snap.fks).flatMap(([t, fks]) => Object.entries(fks).flatMap(([k, v]) => v.columns.map((c, n) => ({ t, k, seq: n + 1, c, elsewhere: v.elsewhere ? 1 : 0, rt: v.refTable, rc: v.refColumns[n] })))).reverse(),
    fkRules: () => Object.entries(snap.fks).flatMap(([t, fks]) => Object.entries(fks).map(([k, v]) => ({ t, k, on_update: v.onUpdate, on_delete: v.onDelete }))),
    checks: () => Object.entries(snap.checks).flatMap(([t, cs]) => Object.entries(cs).map(([k, v]) => ({ t, k, enforced: v.enforced, clause: v.clause }))),
    triggers: () => Object.entries(snap.triggers).map(([g, v]) => ({ g, t: v.table, timing: v.timing, event: v.event, body: v.body })),
    views: () => Object.entries(snap.views).map(([v, x]) => ({ v, definition: x.definition, security: x.security })),
  };
  const keyOf = (sql) => Object.keys(SQL).find((k) => SQL[k] === sql) || (sql === drift.DEFS_SQL || /\.field_defs WHERE active = 1 ORDER BY id$/.test(sql) ? 'defs' : null);
  const query = async (arg) => {
    sent.push(arg);
    if (typeof arg !== 'object' || typeof arg.sql !== 'string') throw new Error('a bare statement');
    const key = keyOf(arg.sql);
    if (key === null) throw new Error('unscripted statement: ' + arg.sql);
    if (fail && fail.on === key) throw fail.err;
    if (hang === key) return new Promise(() => {});
    if (key === 'defs') return [defs.map((r) => ({ ...r })), []];
    return [rows[key](), []];
  };
  return { query, sent, keyOf };
}

module.exports = { base, handle, col, text, index, NO_SIGHT, allOn };
