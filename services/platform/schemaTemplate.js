// services/platform/schemaTemplate.js
//
/**
 * The schema a NEW tenant's database is created with (tenancy T8e): the
 * statements of ref/database.sql — the dump scripts/dump-schema.js writes
 * from the live schema at every commit — read at run time, minus what a new
 * firm must not get. Nothing here opens a connection.
 *
 *   splitSql(text)        the dump cut into statements, the way the mysql
 *                         command-line client cuts it: `DELIMITER x` lines,
 *                         quoted text ('…', "…", `…`, backslash escapes),
 *                         `-- ` / `#` line comments and C comments (a
 *                         delimiter inside any of them is not one). A comment
 *                         BETWEEN statements is dropped; one inside a
 *                         statement is kept (a trigger's body stays as it was
 *                         written). → [text], each without its delimiter.
 *   buildTemplate(text)   → { statements: [{ kind, name, sql }], counts:
 *                         { tables, triggers, views }, hash, customColumns,
 *                         restored: { views: [name], comments: [{ table,
 *                         column }] } }
 *
 * WHAT THE TEMPLATE LEAVES OUT OR CHANGES — each asserted, and a dump that no
 * longer fits throws (code SCHEMA_TEMPLATE_REFUSED, with `rule`) instead of
 * building something else:
 *   - every `DROP TABLE / VIEW IF EXISTS` (the schema is new; provisioning never
 *     drops), and START TRANSACTION / COMMIT (DDL commits by itself);
 *   - the `test` table, its triggers and its ALTERs (a leftover of tenant 1);
 *   - tenant 1's CUSTOM-FIELD columns: on the entity tables
 *     (services/fieldDefService.js ENTITY_TABLES) a column that is named as
 *     the field reconciler names one (services/fieldDefReconciler.js
 *     COLUMN_NAME_RE) AND is VIRTUAL GENERATED, and the index the reconciler
 *     gives such a column (indexName). They belong to tenant 1's field
 *     definitions, which a new firm does not get; a new firm's own fields
 *     make its own. Nothing else is taken: a column that is not generated,
 *     or not on an entity table, stays whatever it is called. A statement
 *     that still names a left-out column afterwards (another index over it, a
 *     foreign key) is refused, rule `custom_column`. `counts.customColumns`
 *     says how many were left out;
 *   - the contacts trigger `after_contact_update`, which in tenant 1 writes
 *     its log row in a hard-coded zone as user 1: the template's version
 *     reads the zone from the tenant's own setting into a variable
 *     (app_settings key TIMEZONE_KEY, seeded at provisioning; a missing or
 *     unknown zone gives UTC, never a NULL that would refuse the contact
 *     update) and writes the row as user SYSTEM_USER (0, the seeded
 *     Automations user). Four edits (TRIGGER_FIX.edits), each of which must
 *     match that trigger exactly once.
 * WHAT THE TEMPLATE PUTS BACK — two things a dump written before
 * lib/schemaDump.js kept them does not say, so that a new tenant is built as
 * tenant 1 is whichever text the committed dump has (the dump is rewritten
 * only when its fingerprint moves; until then, and in a worktree not yet
 * rebased onto that commit, the older text is what is read). A dump that says them is passed through
 * unchanged, and both texts give the same statements and the same `hash`;
 * `restored` names what was put back (empty for a dump that says both):
 *   - a view's SQL SECURITY. `CREATE VIEW …` without the clause is built as
 *     `CREATE SQL SECURITY INVOKER VIEW …`: left to the server it would be
 *     SQL SECURITY DEFINER with the PROVISIONING account as its definer — a
 *     view that reads with that account's rights whatever its reader holds.
 *     INVOKER grants nothing its reader could not already SELECT, and is
 *     what tenant 1's one view (ai_spend, scripts/accessSec3SensitiveTier.js)
 *     is. A view the dump declares SQL SECURITY DEFINER is REFUSED, rule
 *     `view_security`: whose rights it should read with in a new tenant is a
 *     decision, never the provisioning account by default;
 *   - what follows AUTO_INCREMENT in a column's definition (its COMMENT). The
 *     dump creates every table without AUTO_INCREMENT and adds it afterwards
 *     with `ALTER TABLE … MODIFY <column> … AUTO_INCREMENT`, and a MODIFY
 *     restates the column: written without the comment, it removes the one
 *     the CREATE TABLE had just given. Each such MODIFY is checked against
 *     the column's own line of its CREATE TABLE and must be that line with
 *     AUTO_INCREMENT added — with the rest of the line after it (the dump
 *     that says it) or with nothing after it (the older dump: the rest is
 *     put back). The rest may be one COMMENT and nothing else. Anything
 *     else is refused, rule `auto_increment`.
 * The rest is an allowlist, so a dump this code has not seen is refused:
 *   - a statement of a kind not listed in KINDS (a routine, an event, a
 *     view with an ALGORITHM or a DEFINER clause, RENAME, a DROP that is not
 *     the dump's own);
 *   - a SET that is not, to the letter, one of SETS (so no SET GLOBAL, no
 *     other session state);
 *   - the words DROP, RENAME, GLOBAL or PERSIST anywhere outside quoted text
 *     and comments (an ALTER … DROP / RENAME), and a version-conditional
 *     comment (slash, star, bang) inside a statement — text the server
 *     runs that reads as a comment;
 *   - a name with a schema in front of it (`other`.`table` after FROM, JOIN,
 *     INTO, UPDATE, TABLE, REFERENCES, ON, VIEW or TRIGGER): every object of
 *     the template is created in, and reads, the tenant's own schema;
 *   - a trigger that converts time zones or touches `time_zone` other than
 *     by the one edit above, whatever the zone is called (a name with a
 *     slash or without one), and a trigger that writes a `log` row as a
 *     numbered user other than SYSTEM_USER.
 *
 * `hash` is over the statements as they will run, so a run that stopped half
 * way can tell that the dump changed before it is resumed.
 */
'use strict';

const crypto = require('crypto');

const TIMEZONE_KEY = 'firm_timezone';
const SYSTEM_USER = 0;
const LEFT_OUT_TABLE = 'test';

// The one trigger whose text is edited. Each `from` (a text, or a pattern
// without groups) must occur exactly once in that trigger.
const ZONE_READ = "SET log_zone = (SELECT `value` FROM `app_settings` WHERE `key` = '" + TIMEZONE_KEY + "');";
const ZONE_USE = "COALESCE(CONVERT_TZ(NOW(), 'UTC', log_zone), NOW())";
// The conversion as tenant 1's trigger spells it: one quoted zone name,
// whichever name — the template keeps none, so none is spelt here.
const ZONE_LITERAL_USE = /CONVERT_TZ\(NOW\(\), 'UTC', '[A-Za-z][A-Za-z0-9_+\-/]{0,63}'\)/;
const TRIGGER_FIX = Object.freeze({
  trigger: 'after_contact_update',
  edits: Object.freeze([
    Object.freeze({ from: 'DECLARE log_data TEXT;', to: 'DECLARE log_data TEXT;\n    DECLARE log_zone VARCHAR(64);' }),
    Object.freeze({ from: 'IF JSON_LENGTH(log_data) > 1 THEN', to: 'IF JSON_LENGTH(log_data) > 1 THEN\n        ' + ZONE_READ }),
    Object.freeze({ from: ZONE_LITERAL_USE, to: ZONE_USE }),
    Object.freeze({ from: ', NEW.contact_id, 1, log_data);', to: ', NEW.contact_id, ' + SYSTEM_USER + ', log_data);' }),
  ]),
});

/**
 * The template's text of the edited trigger, from tenant 1's text of it: the
 * four edits, each of which must match exactly once — else null (the text is
 * not tenant 1's version; nothing is guessed). The edits all fall inside the
 * trigger's body, so this takes the whole CREATE statement or the body alone
 * (information_schema's ACTION_STATEMENT): services/platform/schemaDrift.js
 * compares tenant 1's live trigger with another tenant's through it.
 */
function tenantTriggerText(text) {
  let out = String(text);
  for (const e of TRIGGER_FIX.edits) {
    if (out.split(e.from).length !== 2) return null;
    out = out.replace(e.from, () => e.to);
  }
  return out;
}

// Every SET the dump carries, to the letter.
const SETS = Object.freeze([
  'SET SQL_MODE = "NO_AUTO_VALUE_ON_ZERO"',
  'SET time_zone = "+00:00"',
  'SET FOREIGN_KEY_CHECKS = 0',
  '/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */',
  '/*!40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS */',
  '/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */',
  '/*!40101 SET NAMES utf8mb4 */',
  'SET FOREIGN_KEY_CHECKS = 1',
  '/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */',
  '/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */',
  '/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */',
]);

const refused = (rule, text) => Object.assign(new Error(`schema template refused: ${rule}${text ? ` — ${text}` : ''}`), { code: 'SCHEMA_TEMPLATE_REFUSED', rule });

/** See the header. */
function splitSql(text) {
  const src = String(text);
  const out = [];
  let delimiter = ';';
  let buf = '';
  let i = 0;
  let lineStart = true;
  const push = () => { const s = buf.trim(); if (s) out.push(s); buf = ''; };
  while (i < src.length) {
    const ch = src[i];
    if (lineStart && buf.trim() === '') {
      const eol = src.indexOf('\n', i);
      const line = src.slice(i, eol === -1 ? src.length : eol);
      const m = /^[ \t]*DELIMITER[ \t]+(\S+)[ \t\r]*$/i.exec(line);
      if (m) { delimiter = m[1]; buf = ''; i = eol === -1 ? src.length : eol + 1; continue; }
    }
    lineStart = ch === '\n';
    // a line comment: `-- ` (dash dash and a white-space character, or the end of the line) or `#`
    if ((ch === '-' && src[i + 1] === '-' && (i + 2 >= src.length || /\s/.test(src[i + 2]))) || ch === '#') {
      const eol = src.indexOf('\n', i);
      const end = eol === -1 ? src.length : eol;
      if (buf.trim() !== '') buf += src.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      if (close === -1) throw refused('unclosed_comment');
      // `/*! … */` is a statement the server runs: kept even at the start of one
      if (buf.trim() !== '' || src[i + 2] === '!') buf += src.slice(i, close + 2);
      i = close + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      for (;;) {
        if (j >= src.length) throw refused('unclosed_quote');
        if (src[j] === '\\' && ch !== '`') { j += 2; continue; }
        if (src[j] === ch) { j += 1; break; }       // a doubled quote closes and opens again: the same text
        j += 1;
      }
      buf += src.slice(i, j);
      i = j;
      continue;
    }
    if (src.startsWith(delimiter, i)) { push(); i += delimiter.length; continue; }
    buf += ch;
    i += 1;
  }
  push();
  return out;
}

/** A statement without its quoted text and its comments ('…' and "…" become '', comments a space); with `names`, without its `…` names too. */
function bare(sql, { names = false } = {}) {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if ((ch === '-' && sql[i + 1] === '-' && (i + 2 >= sql.length || /\s/.test(sql[i + 2]))) || ch === '#') {
      const eol = sql.indexOf('\n', i);
      i = eol === -1 ? sql.length : eol;
      out += ' ';
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2);
      i = close === -1 ? sql.length : close + 2;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === '\\' && ch !== '`') { j += 2; continue; }
        if (sql[j] === ch) { j += 1; break; }
        j += 1;
      }
      out += ch === '`' && !names ? sql.slice(i, j) : ch + ch;
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

// a name with a schema in front of it, where a table is named (NEW.x / OLD.x are a trigger's rows, not schemas)
const QUALIFIED = /\b(?:FROM|JOIN|INTO|UPDATE|TABLE|REFERENCES|ON|VIEW|TRIGGER)\s+(?!(?:NEW|OLD)\s*\.)(?:`[^`]*`|[A-Za-z0-9_$]+)\s*\.\s*(?:`|[A-Za-z_$])/i;
const FORBIDDEN_WORD = /\b(?:DROP|RENAME|GLOBAL|PERSIST|PERSIST_ONLY)\b/i;

/** The value written to `log_by` by each `INSERT INTO log (…) VALUES (…)` of a statement, as text. */
function logByValues(sql) {
  const found = [];
  const re = /INSERT\s+INTO\s+`?log`?\s*\(([^)]*)\)\s*VALUES\s*\(/gi;
  let m;
  while ((m = re.exec(sql)) !== null) {
    const at = m[1].split(',').map((c) => c.replace(/[`\s]/g, '').toLowerCase()).indexOf('log_by');
    if (at < 0) continue;
    const args = [];
    let depth = 0;
    let cur = '';
    let quote = null;
    for (let i = re.lastIndex; i < sql.length; i += 1) {
      const ch = sql[i];
      if (quote) { cur += ch; if (ch === '\\') { cur += sql[i + 1] || ''; i += 1; } else if (ch === quote) quote = null; continue; }
      if (ch === "'" || ch === '"' || ch === '`') { quote = ch; cur += ch; continue; }
      if (ch === '(') depth += 1;
      if (ch === ')') { if (depth === 0) { args.push(cur); break; } depth -= 1; }
      if (ch === ',' && depth === 0) { args.push(cur); cur = ''; continue; }
      cur += ch;
    }
    found.push(String(args[at] === undefined ? '' : args[at]).trim());
  }
  return found;
}

// kind → how a statement of that kind starts; `name` is the first capture.
const KINDS = Object.freeze([
  ['set', /^(?:SET\s|\/\*!\d+\s+SET\s)/i],
  ['table', /^CREATE TABLE `([^`]+)` \(/],
  ['trigger', /^CREATE TRIGGER `([^`]+)` (?:BEFORE|AFTER) (?:INSERT|UPDATE|DELETE) ON `([^`]+)` /],
  ['view', /^CREATE (?:SQL SECURITY [A-Z]+ )?VIEW `([^`]+)` AS /],
  ['alter', /^ALTER TABLE `([^`]+)`\s/],
]);

// A view's SQL SECURITY as the dump writes it (lib/schemaDump.js viewStatement), and the one the template builds.
const VIEW_HEAD = /^CREATE (?:SQL SECURITY ([A-Z]+) )?VIEW /;
const VIEW_SECURITY = 'INVOKER';
// The dump's deferred AUTO_INCREMENT: the whole statement — the table, the column, then the rest of its one line.
const AUTO_INCREMENT_ALTER = /^ALTER TABLE `[^`]+`\s+MODIFY\b/;
const AUTO_INCREMENT_MODIFY = /^ALTER TABLE `([^`]+)`\n {2}MODIFY `([^`]+)` (.+)$/;
const AUTO_INCREMENT_WORD = ' AUTO_INCREMENT';
// What a column's line may say after it: nothing, or one COMMENT — its text as the dump quotes it, to the line's end.
const AFTER_AUTO_INCREMENT = /^(?: COMMENT '(?:[^'\\]|''|\\[\s\S])*')?$/;

/**
 * The dump's AUTO_INCREMENT statement of a table, as it must run: the column's own line of the CREATE TABLE with
 * AUTO_INCREMENT added, the rest of the line (its COMMENT) after it — see the header. `createSql` is the table's
 * CREATE TABLE as the template builds it. → { sql, restored: the column's name when the rest was put back, else null }
 */
function autoIncrementStatement(sql, createSql) {
  const m = AUTO_INCREMENT_MODIFY.exec(sql);
  const no = (why) => refused('auto_increment', `${m ? m[1] : sql.slice(0, 40).replace(/\s+/g, ' ')}: ${why}`);
  if (!m) throw no('not one MODIFY of one column');
  const [, table, column, rest] = m;
  const at = rest.indexOf(AUTO_INCREMENT_WORD);
  if (at < 1) throw no(`the MODIFY of \`${column}\` does not add AUTO_INCREMENT`);
  const head = rest.slice(0, at);
  const said = rest.slice(at + AUTO_INCREMENT_WORD.length);
  const lines = String(createSql || '').split('\n').map((l) => COLUMN_LINE.exec(l)).filter((c) => c && c[1] === column);
  if (lines.length !== 1) throw no(`its CREATE TABLE has ${lines.length} lines for \`${column}\``);
  const line = lines[0][2].replace(/,\s*$/, '');
  const tail = line.slice(head.length);
  if (!line.startsWith(head) || !AFTER_AUTO_INCREMENT.test(tail)) throw no(`\`${column}\` is not defined in its CREATE TABLE as the MODIFY restates it`);
  if (said === tail) return { sql, restored: null };
  if (said !== '') throw no(`what follows AUTO_INCREMENT for \`${column}\` is not what its CREATE TABLE says`);
  return { sql: `ALTER TABLE \`${table}\`\n  MODIFY \`${column}\` ${head}${AUTO_INCREMENT_WORD}${tail}`, restored: column };
}

// One column line of a CREATE TABLE as the dump writes it: the name, then the rest of the line.
const COLUMN_LINE = /^\s*`([^`]+)`\s(.*)$/;
// A line that adds an index, in CREATE TABLE (`KEY …`) or in the dump's ALTER (`ADD KEY …`): its name.
const INDEX_LINE = /^\s*(?:ADD\s+)?(?:UNIQUE\s+|FULLTEXT\s+|SPATIAL\s+)?(?:KEY|INDEX)\s+`([^`]+)`\s*\(/i;

/**
 * A CREATE TABLE or ALTER TABLE of an entity table without tenant 1's custom-field columns and their indexes
 * (see the header). `gone` collects the names of the columns left out, lower case, per table across statements.
 * → the statement's text, or null when nothing of it is left (an ALTER that only added such indexes).
 */
function withoutCustomColumns(kind, sql, gone, names) {
  const lines = sql.split('\n');
  const kept = [];
  for (const line of lines) {
    const col = kind === 'table' ? COLUMN_LINE.exec(line) : null;
    if (col && names.COLUMN_NAME_RE.test(col[1]) && /\sGENERATED ALWAYS AS \(.*\) VIRTUAL\b/i.test(col[2])) { gone.add(col[1].toLowerCase()); continue; }
    const ix = INDEX_LINE.exec(line);
    if (ix && [...gone].some((c) => names.indexName(c) === ix[1].toLowerCase())) continue;
    kept.push(line);
  }
  if (kept.length === lines.length) return sql;
  // the last clause of the list lost its successor: it ends the list now
  let last = kept.length - 1;
  if (kind === 'table') { while (last >= 0 && !/^\)/.test(kept[last])) last -= 1; last -= 1; }
  if (last < 1) return kind === 'alter' ? null : sql;
  kept[last] = kept[last].replace(/,\s*$/, '');
  return kept.join('\n');
}

/** See the header. */
function buildTemplate(text) {
  const statements = [];
  let leftOutTables = 0;
  let fixes = 0;
  const names = require('../fieldDefReconciler');                 // lazy: it loads the field-definition service
  const entityTables = new Set(Object.values(require('../fieldDefService').ENTITY_TABLES));
  const customGone = new Map(entityTables.size ? [...entityTables].map((t) => [t, new Set()]) : []);
  const created = new Map();                                      // table → its CREATE TABLE as built
  const restored = { views: [], comments: [] };
  for (const raw of splitSql(text)) {
    if (/^DROP (?:TABLE|VIEW) IF EXISTS `[^`]+`$/.test(raw)) continue;
    if (/^(START TRANSACTION|COMMIT)$/i.test(raw)) continue;
    let kind = null;
    let m = null;
    for (const [k, re] of KINDS) { m = re.exec(raw); if (m) { kind = k; break; } }
    if (!kind) throw refused('unknown_statement', raw.slice(0, 40).replace(/\s+/g, ' '));
    const name = kind === 'set' ? null : m[1];
    const table = kind === 'trigger' ? m[2] : name;
    if (kind !== 'set' && kind !== 'view' && table === LEFT_OUT_TABLE) {
      if (kind === 'table') leftOutTables += 1;
      continue;
    }
    let sql = raw;
    if (kind === 'set' && !SETS.includes(raw)) throw refused('set_statement', raw.slice(0, 40).replace(/\s+/g, ' '));
    if (kind === 'trigger' && name === TRIGGER_FIX.trigger) {
      for (const e of TRIGGER_FIX.edits) {
        if (sql.split(e.from).length !== 2) throw refused('trigger_fix', `expected ${TRIGGER_FIX.trigger} to carry "${String(e.from.source || e.from).slice(0, 30)}" once`);
        sql = sql.replace(e.from, () => e.to);
      }
      fixes += 1;
    }
    if ((kind === 'table' || kind === 'alter') && entityTables.has(name)) {
      sql = withoutCustomColumns(kind, sql, customGone.get(name), names);
      if (sql === null) continue;
    }
    if (kind === 'table') created.set(name, sql);
    if (kind === 'alter' && AUTO_INCREMENT_ALTER.test(sql)) {
      const fixed = autoIncrementStatement(sql, created.get(name));
      if (fixed.restored !== null) restored.comments.push(Object.freeze({ table: name, column: fixed.restored }));
      sql = fixed.sql;
    }
    if (kind === 'view') {
      const security = VIEW_HEAD.exec(sql)[1];
      if (security === undefined) {
        sql = sql.replace(VIEW_HEAD, `CREATE SQL SECURITY ${VIEW_SECURITY} VIEW `);
        restored.views.push(name);
      } else if (security !== VIEW_SECURITY) throw refused('view_security', `${name} is SQL SECURITY ${security}`);
    }
    statements.push(Object.freeze({ kind, name, sql }));
  }
  if (leftOutTables !== 1) throw refused('left_out_table', `expected one \`${LEFT_OUT_TABLE}\` table, found ${leftOutTables}`);
  if (fixes !== 1) throw refused('trigger_fix', `expected one ${TRIGGER_FIX.trigger} trigger, found ${fixes}`);
  // what must not have survived, read back from the result
  for (const s of statements) {
    if (s.kind === 'set') continue;                      // to the letter, above
    if (s.sql.includes('/*!')) throw refused('conditional_comment', s.name);   // text the server runs and bare() would skip
    if (FORBIDDEN_WORD.test(bare(s.sql, { names: true }))) throw refused('forbidden_word', s.name);
    if (QUALIFIED.test(bare(s.sql))) throw refused('schema_qualified', s.name);
    // a left-out custom column still named in its table's own statements: an index or a key this code did not expect
    const gone = (s.kind === 'table' || s.kind === 'alter') ? customGone.get(s.name) : null;
    if (gone) for (const c of gone) if (s.sql.toLowerCase().includes('`' + c + '`')) throw refused('custom_column', `${s.name}.${c}`);
    if (s.kind !== 'trigger') continue;
    // time zones: the one edit, and nothing else that names or converts one
    const fixed = s.name === TRIGGER_FIX.trigger;
    const conversions = (s.sql.match(/CONVERT_TZ/gi) || []).length;
    if (conversions !== (fixed ? 1 : 0) || (fixed && s.sql.split(ZONE_USE).length !== 2) || (fixed && s.sql.split(ZONE_READ).length !== 2)) throw refused('trigger_zone', s.name);
    if (/time_zone/i.test(s.sql) || /'[A-Z][A-Za-z]+\/[A-Za-z_]+'/.test(s.sql)) throw refused('trigger_zone', s.name);
    for (const v of logByValues(s.sql)) if (/^[0-9]+$/.test(v) && v !== String(SYSTEM_USER)) throw refused('trigger_user_literal', s.name);
    if (fixed && logByValues(s.sql).join('|') !== String(SYSTEM_USER)) throw refused('trigger_user_literal', s.name);
  }
  const count = (k) => statements.filter((s) => s.kind === k).length;
  const counts = Object.freeze({ tables: count('table'), triggers: count('trigger'), views: count('view') });
  const customColumns = [...customGone.values()].reduce((n, set) => n + set.size, 0);
  if (!counts.tables) throw refused('no_tables');
  const hash = crypto.createHash('sha256').update(statements.map((s) => s.sql).join('\n\u0000\n')).digest('hex');
  return Object.freeze({
    statements: Object.freeze(statements), counts, hash, customColumns,
    restored: Object.freeze({ views: Object.freeze(restored.views), comments: Object.freeze(restored.comments) }),
  });
}

module.exports = Object.freeze({ splitSql, buildTemplate, tenantTriggerText, TIMEZONE_KEY, SYSTEM_USER, LEFT_OUT_TABLE, TRIGGER_FIX, SETS, VIEW_SECURITY });
