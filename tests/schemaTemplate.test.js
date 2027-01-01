// tests/schemaTemplate.test.js
//
/**
 * Tenancy T8e — services/platform/schemaTemplate.js, without a database: the
 * splitter on hand-written cases and on the real ref/database.sql, and what
 * the template leaves out or changes. That every statement APPLIES on a real
 * engine, and that the result equals a mysql command-line load of the same
 * file, is tests/tenantProvisioning.mysql.test.js.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { splitSql, buildTemplate, TIMEZONE_KEY, SYSTEM_USER, TRIGGER_FIX, SETS, VIEW_SECURITY } = require('../services/platform/schemaTemplate');

const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
// What the dump holds, less the `test` table and its triggers, which no tenant gets. Counted here from the dump's own
// text, so a new table or trigger moves no number in this file.
const DUMP_COUNTS = {
  tables: (DUMP.match(/^CREATE TABLE `/gm) || []).length - 1,
  triggers: [...DUMP.matchAll(/^CREATE TRIGGER `[^`]+` \w+ \w+ ON `([^`]+)`/gm)].filter((m) => m[1] !== 'test').length,
  views: (DUMP.match(/^CREATE (?:SQL SECURITY \w+ )?VIEW /gm) || []).length,
};
const refusal = (fn) => { try { fn(); } catch (err) { return err.code === 'SCHEMA_TEMPLATE_REFUSED' ? err.rule : `threw ${err.message}`; } return 'built'; };

describe('splitSql', () => {
  test('a delimiter inside quoted text, a comment or a DELIMITER block is not one', () => {
    const text = [
      "SELECT 'a;b', \"c;d\", `e;f`;",
      "SELECT 'it''s; here', 'back\\'slash; too';",
      '-- a comment; between statements',
      'SELECT 1 -- trailing; comment',
      ', 2;',
      'SELECT /* inner; */ 3;',
      '# hash; comment',
      'DELIMITER $$',
      'CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW BEGIN',
      '  -- kept; inside',
      "  SET NEW.a = ';';",
      'END',
      '$$',
      'DELIMITER ;',
      '/*!40101 SET NAMES utf8mb4 */;',
      'SELECT 4',
    ].join('\n');
    expect(splitSql(text)).toEqual([
      "SELECT 'a;b', \"c;d\", `e;f`",
      "SELECT 'it''s; here', 'back\\'slash; too'",
      'SELECT 1 -- trailing; comment\n, 2',
      'SELECT /* inner; */ 3',
      "CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW BEGIN\n  -- kept; inside\n  SET NEW.a = ';';\nEND",
      '/*!40101 SET NAMES utf8mb4 */',
      'SELECT 4',
    ]);
  });

  test('a double dash that is not a comment (no white space after it) stays in the statement', () => {
    expect(splitSql('SELECT 5--2;')).toEqual(['SELECT 5--2']);
  });

  test('text that never closes is refused, not guessed at', () => {
    expect(refusal(() => splitSql("SELECT 'open;"))).toBe('unclosed_quote');
    expect(refusal(() => splitSql('SELECT 1 /* open;'))).toBe('unclosed_comment');
  });

  test('the real dump: every statement is whole — as many CREATE / ALTER statements as the file has at line starts', () => {
    const all = splitSql(DUMP);
    const starts = (re) => (DUMP.match(re) || []).length;
    const count = (re) => all.filter((s) => re.test(s)).length;
    expect(count(/^CREATE TABLE /)).toBe(starts(/^CREATE TABLE /gm));
    expect(count(/^CREATE TRIGGER /)).toBe(starts(/^CREATE TRIGGER /gm));
    expect(count(/^CREATE (?:SQL SECURITY \w+ )?VIEW /)).toBe(starts(/^CREATE (?:SQL SECURITY \w+ )?VIEW /gm));
    expect(count(/^CREATE (?:SQL SECURITY \w+ )?VIEW /)).toBeGreaterThan(0);
    expect(count(/^ALTER TABLE /)).toBe(starts(/^ALTER TABLE /gm));
    expect(count(/^CREATE TABLE /)).toBeGreaterThan(150);
    // nothing was cut inside a body: no statement is a fragment
    expect(all.filter((s) => !/^(SET|START|COMMIT|DROP|CREATE|ALTER|\/\*!)/.test(s))).toEqual([]);
    // every trigger body came through to its END (or is the one-statement SET form)
    for (const s of all.filter((x) => /^CREATE TRIGGER /.test(x))) expect(/END$/.test(s) || /FOR EACH ROW SET\b/.test(s)).toBe(true);
  });
});

describe('buildTemplate on the real dump', () => {
  const tpl = buildTemplate(DUMP);
  const names = (kind) => tpl.statements.filter((s) => s.kind === kind).map((s) => s.name);

  test('no `test` table, none of its triggers or ALTERs, and nothing else lost', () => {
    const tables = (DUMP.match(/^CREATE TABLE `([^`]+)`/gm) || []).map((l) => l.replace(/^CREATE TABLE `|`$/g, ''));
    expect(tables).toContain('test');
    expect(names('table').sort()).toEqual(tables.filter((t) => t !== 'test').sort());
    expect(tpl.statements.filter((s) => /`test`/.test(s.sql.split('\n')[0]))).toEqual([]);
    const triggers = [...DUMP.matchAll(/^CREATE TRIGGER `([^`]+)` \w+ \w+ ON `([^`]+)`/gm)];
    expect(names('trigger').sort()).toEqual(triggers.filter((m) => m[2] !== 'test').map((m) => m[1]).sort());
    expect(triggers.filter((m) => m[2] === 'test').length).toBeGreaterThan(0);
    expect(tpl.counts).toEqual({ tables: tables.length - 1, triggers: triggers.filter((m) => m[2] !== 'test').length, views: (DUMP.match(/^CREATE (?:SQL SECURITY \w+ )?VIEW /gm) || []).length });
  });

  test('never a DROP, a transaction statement or a statement of an unknown kind', () => {
    expect(tpl.statements.filter((s) => /^\s*(DROP|START|COMMIT)\b/i.test(s.sql))).toEqual([]);
    expect([...new Set(tpl.statements.map((s) => s.kind))].sort()).toEqual(['alter', 'set', 'table', 'trigger', 'view']);
  });

  test('the contacts trigger reads the zone from the tenant\'s setting into a variable and logs as the system user', () => {
    const before = splitSql(DUMP).find((x) => x.startsWith('CREATE TRIGGER `after_contact_update`'));
    for (const e of TRIGGER_FIX.edits) expect({ from: e.from, n: before.split(e.from).length - 1 }).toEqual({ from: e.from, n: 1 });
    const trg = tpl.statements.find((s) => s.name === 'after_contact_update').sql;
    expect(trg).not.toContain("'America/");
    expect(trg).toContain('DECLARE log_data TEXT;\n    DECLARE log_zone VARCHAR(64);\n');
    // the zone is read by a statement of its own, before the INSERT — no subquery inside INSERT … VALUES
    expect(trg).toContain(`THEN\n        SET log_zone = (SELECT \`value\` FROM \`app_settings\` WHERE \`key\` = '${TIMEZONE_KEY}');\n        INSERT INTO log (log_type, log_date, log_link, log_by, log_data)`);
    expect(trg).toMatch(/VALUES \('update', COALESCE\(CONVERT_TZ\(NOW\(\), 'UTC', log_zone\), NOW\(\)\), NEW\.contact_id, 0, log_data\);\s+END IF;\s+END$/);
    expect(trg.slice(trg.indexOf('INSERT INTO log'))).not.toMatch(/SELECT/i);
    expect(SYSTEM_USER).toBe(0);
    // and, with the two entity tables (below) and what the template puts back (`restored`, further down — nothing
    // once the dump says it), it is the only statement that differs from the dump's own text
    const dumped = new Set(splitSql(DUMP));
    const putBack = [...tpl.restored.views, ...tpl.restored.comments.map((c) => c.table)];
    expect(tpl.statements.filter((s) => !dumped.has(s.sql)).map((s) => s.name).sort()).toEqual(['cases', 'contacts', 'after_contact_update', ...putBack].sort());
    // it is the only trigger that converts a time zone at all, and none names one
    expect(tpl.statements.filter((x) => x.kind === 'trigger' && /CONVERT_TZ|time_zone/i.test(x.sql)).map((x) => x.name)).toEqual(['after_contact_update']);
  });

  test('every SET of the template is one of the listed ones, to the letter', () => {
    const sets = tpl.statements.filter((x) => x.kind === 'set').map((x) => x.sql);
    expect(sets.length).toBeGreaterThan(5);
    expect(sets.filter((x) => !SETS.includes(x))).toEqual([]);
    expect(SETS.filter((x) => /GLOBAL|PERSIST/i.test(x))).toEqual([]);
  });

  test('the hash is over what will run: stable for the same dump, different when a statement changes', () => {
    expect(buildTemplate(DUMP).hash).toBe(tpl.hash);
    expect(tpl.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(buildTemplate(DUMP.replace('CREATE TABLE `app_settings` (', 'CREATE TABLE `app_settings` (\n  `extra` int DEFAULT NULL,')).hash).not.toBe(tpl.hash);
  });
});

describe('tenant 1\'s custom-field columns are not a new firm\'s (PC2.5)', () => {
  const reconciler = require('../services/fieldDefReconciler');
  const { ENTITY_TABLES } = require('../services/fieldDefService');
  const tpl = buildTemplate(DUMP);
  const table = (t, name) => t.statements.find((x) => x.kind === 'table' && x.name === name).sql;
  const alter = (t, name) => t.statements.filter((x) => x.kind === 'alter' && x.name === name).map((x) => x.sql);
  // a custom column as the dump writes one, and the same dump with more of them
  const CF = (name, how = 'VIRTUAL') => `  \`${name}\` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci GENERATED ALWAYS AS (json_value(\`custom\`, _utf8mb4'$.${name}' returning char(255) character set utf8mb4)) ${how}`;
  const LAST = CF('cf_intake_channel');
  const CASES_KEYS = '  ADD KEY `idx_cases_trustee_contact` (`case_trustee_contact_id`);';

  test('the dump still carries them, on the entity tables the reconciler names, in the shape this test edits', () => {
    expect(Object.values(ENTITY_TABLES).sort()).toEqual(['cases', 'contacts']);
    expect(DUMP.split(LAST + '\n)').length).toBe(2);
    expect(DUMP.split(CASES_KEYS).length).toBe(2);
    const dumped = splitSql(DUMP).filter((x) => /^CREATE TABLE `(cases|contacts)` /.test(x)).join('\n');
    expect((dumped.match(/^ {2}`cf_[a-z0-9_]+` .* VIRTUAL,?$/gm) || []).length).toBe(tpl.customColumns);
    expect(tpl.customColumns).toBeGreaterThan(0);
  });

  test('every VIRTUAL GENERATED cf_ column of an entity table is left out, and the statement still closes its list', () => {
    for (const t of Object.values(ENTITY_TABLES)) {
      const sql = table(tpl, t);
      expect(sql).not.toMatch(/`cf_/);
      const lines = sql.split('\n');
      expect(lines[lines.length - 1]).toMatch(/^\) ENGINE=InnoDB /);
      expect(lines[lines.length - 2]).toMatch(/^ {2}`custom` json NOT NULL .*[^,]$/);      // the column before them ends the list now
      expect(lines.slice(1, -2).filter((l) => !/,$/.test(l))).toEqual([]);
      // nothing else of the statement changed
      const dumped = splitSql(DUMP).find((x) => x.startsWith(`CREATE TABLE \`${t}\` (`)).split('\n');
      expect(dumped.filter((l) => !/^ {2}`cf_/.test(l)).map((l) => l.replace(/,$/, ''))).toEqual(lines.map((l) => l.replace(/,$/, '')));
    }
    expect(tpl.counts).toEqual(DUMP_COUNTS);   // counts of objects are what they were: a tenant built before this change reads the same
  });

  test('a column that only looks like one stays: another table\'s, one that is not generated, one that is STORED', () => {
    expect(table(tpl, 'hosts')).toContain('`cf_custom_hostname_id`');
    const plain = buildTemplate(DUMP.replace(LAST + '\n)', LAST + ',\n  `cf_plain` int DEFAULT NULL,\n' + CF('cf_kept', 'STORED') + '\n)'));
    expect(plain.customColumns).toBe(tpl.customColumns);
    const sql = table(plain, 'cases').split('\n');
    expect(sql.slice(-3, -1)).toEqual(['  `cf_plain` int DEFAULT NULL,', CF('cf_kept', 'STORED')]);
    expect(sql.filter((l) => / VIRTUAL/.test(l))).toEqual([]);
    // a VIRTUAL GENERATED column that is not named as the reconciler names one, and one that is — on a table that is not an entity table
    const other = buildTemplate(DUMP
      .replace(LAST + '\n)', LAST + ',\n' + CF('shown_name') + '\n)')
      .replace('CREATE TABLE `hosts` (\n', 'CREATE TABLE `hosts` (\n' + CF('cf_on_hosts') + ',\n'));
    expect(other.customColumns).toBe(tpl.customColumns);
    expect(table(other, 'cases').split('\n').slice(-2, -1)).toEqual([CF('shown_name')]);
    expect(table(other, 'hosts').split('\n')[1]).toBe(CF('cf_on_hosts') + ',');
  });

  test('a custom column in the middle of the list, and the index the reconciler gives one — in the table or in its ALTER', () => {
    expect(reconciler.indexName('cf_court')).toBe('idx_cf_court');
    const mid = buildTemplate(DUMP.replace(LAST + '\n)', LAST + ',\n  `after_them` int DEFAULT NULL,\n  KEY `idx_cf_court` (`cf_court`)\n)'));
    expect(table(mid, 'cases').split('\n').slice(-2, -1)).toEqual(['  `after_them` int DEFAULT NULL']);
    const keyed = buildTemplate(DUMP.replace(CASES_KEYS, CASES_KEYS.replace(/;$/, ',') + '\n  ADD KEY `idx_cf_court` (`cf_court`),\n  ADD KEY `IDX_CF_CLIO_MATTER` (`cf_clio_matter`);'));
    expect(alter(keyed, 'cases')[0]).toBe(alter(tpl, 'cases')[0]);
    expect(keyed.statements.length).toBe(tpl.statements.length);
    // an ALTER that added nothing else is not sent at all
    const only = buildTemplate(DUMP.replace(CASES_KEYS, CASES_KEYS + '\nALTER TABLE `cases`\n  ADD KEY `idx_cf_court` (`cf_court`);'));
    expect(only.statements.map((x) => x.sql)).toEqual(tpl.statements.map((x) => x.sql));
    expect(only.hash).toBe(tpl.hash);
  });

  test('anything else that names a left-out column is refused, not built without it', () => {
    expect(refusal(() => buildTemplate(DUMP.replace(CASES_KEYS, CASES_KEYS.replace(/;$/, ',') + '\n  ADD KEY `idx_other_name` (`cf_court`);')))).toBe('custom_column');
    expect(refusal(() => buildTemplate(DUMP.replace(CASES_KEYS, CASES_KEYS.replace(/;$/, ',') + '\n  ADD KEY `idx_cf_court` (`cf_court`,`cf_clio_matter`),\n  ADD KEY `idx_two` (`case_number`,`cf_clio_matter`);')))).toBe('custom_column');
    // the same index name on a table that is not an entity table is that table's own
    expect(refusal(() => buildTemplate(DUMP.replace(CASES_KEYS, CASES_KEYS + '\nALTER TABLE `hosts`\n  ADD KEY `idx_cf_court` (`cf_custom_hostname_id`);')))).toBe('built');
  });
});

describe('what the template puts back: a view\'s SQL SECURITY and an AUTO_INCREMENT column\'s comment (template fidelity)', () => {
  // The committed dump is rewritten only when the live schema changes, so it may be in either text. Both are made
  // here from whichever one is committed, by rules of this test's own (regular expressions over the file):
  //   OLD  as lib/schemaDump.js wrote it before: `CREATE VIEW`, and a MODIFY that ends at AUTO_INCREMENT
  //   NEW  as it writes it now: the view's SQL SECURITY, and the rest of the column's line after AUTO_INCREMENT
  const MODIFY = /^(ALTER TABLE `([^`]+)`\n {2}MODIFY `([^`]+)` (.+?) AUTO_INCREMENT)(.*);$/gm;
  const OLD = DUMP.replace(/^CREATE SQL SECURITY \w+ VIEW /gm, 'CREATE VIEW ').replace(MODIFY, '$1;');
  const lineOf = (text, table, column) => {
    const create = new RegExp('^CREATE TABLE `' + table + '` \\(\\n([\\s\\S]*?)\\n\\) ENGINE=', 'm').exec(text)[1];
    const lines = create.split('\n').filter((l) => l.startsWith('  `' + column + '` '));
    expect([table, column, lines.length]).toEqual([table, column, 1]);
    return lines[0].trim().replace(/,$/, '');
  };
  const tails = [];                                             // every AUTO_INCREMENT column whose line says more
  const NEW = OLD.replace(/^CREATE VIEW /gm, `CREATE SQL SECURITY ${VIEW_SECURITY} VIEW `).replace(MODIFY, (_all, head, table, column, spec) => {
    const line = lineOf(OLD, table, column);
    expect(line.startsWith('`' + column + '` ' + spec)).toBe(true);
    const tail = line.slice(('`' + column + '` ' + spec).length);
    if (tail) tails.push({ table, column, tail });
    return `${head}${tail};`;
  });
  const old = buildTemplate(OLD);
  const neu = buildTemplate(NEW);
  const refusedAs = (text) => refusal(() => buildTemplate(text));
  const view = (t, name = 'ai_spend') => t.statements.find((s) => s.kind === 'view' && s.name === name).sql;
  const modify = (t, table) => t.statements.find((s) => s.kind === 'alter' && s.name === table && /\n {2}MODIFY /.test(s.sql)).sql;

  test('the two texts are what this test takes them for, and the committed dump is one of them', () => {
    expect([OLD, NEW]).toContain(DUMP);
    expect(OLD).not.toBe(NEW);
    expect((OLD.match(/^CREATE VIEW `ai_spend` AS /gm) || []).length).toBe(1);
    expect(OLD).not.toMatch(/SQL SECURITY/);
    expect((NEW.match(/^CREATE SQL SECURITY INVOKER VIEW `ai_spend` AS /gm) || []).length).toBe(1);
    expect(OLD).not.toMatch(/^ {2}MODIFY .* AUTO_INCREMENT.+;$/m);
    // the two columns the drift check found on 2026-12-29 are among those whose line says more than the old MODIFY did
    expect(tails.map((t) => `${t.table}.${t.column}`)).toEqual(expect.arrayContaining(['email_designs.id', 'key_renewal_requests.id']));
    for (const t of tails) expect([t.table, t.tail]).toEqual([t.table, expect.stringMatching(/^ COMMENT '.+'$/)]);
    expect((OLD.match(MODIFY) || []).length).toBeGreaterThan(150);
  });

  test('the older dump: the view is built SQL SECURITY INVOKER and each such MODIFY repeats the rest of the column\'s line; `restored` names them', () => {
    expect(VIEW_SECURITY).toBe('INVOKER');
    expect(view(old)).toMatch(/^CREATE SQL SECURITY INVOKER VIEW `ai_spend` AS select /);
    expect(view(old)).toBe(splitSql(OLD).find((s) => s.startsWith('CREATE VIEW `ai_spend`')).replace('CREATE VIEW ', 'CREATE SQL SECURITY INVOKER VIEW '));
    // every view of the dump, in its order. The dump is regenerated from the live schema by every land, so it holds
    // ai_spend and, from the day its migration runs, page_visit_report (leads L3f) — and NO other: a view nobody listed
    // here fails this test. A slice that adds a view names it in KNOWN_VIEWS in a test-only precursor that lands BEFORE
    // the view is made on any tenant.
    const KNOWN_VIEWS = ['ai_spend', 'page_visit_report'];
    const views = [...OLD.matchAll(/^CREATE VIEW `([^`]+)` AS /gm)].map((m) => m[1]);
    expect(views).toContain('ai_spend');
    expect({ unknown: views.filter((v) => !KNOWN_VIEWS.includes(v)), twice: views.filter((v, i) => views.indexOf(v) !== i) }).toEqual({ unknown: [], twice: [] });
    expect(views.length).toBe(DUMP_COUNTS.views);
    expect(old.restored).toEqual({ views, comments: tails.map(({ table, column }) => ({ table, column })) });
    for (const t of tails) {
      expect(modify(old, t.table)).toBe(`ALTER TABLE \`${t.table}\`\n  MODIFY ${lineOf(OLD, t.table, t.column).replace(t.tail, '')} AUTO_INCREMENT${t.tail}`);
      expect(modify(old, t.table)).toMatch(/ AUTO_INCREMENT COMMENT '.+'$/);
    }
    expect(modify(old, 'email_designs')).toBe("ALTER TABLE `email_designs`\n  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT COMMENT 'the design id; campaigns.design_id points here'");
    expect(Object.isFrozen(old.restored) && Object.isFrozen(old.restored.views) && Object.isFrozen(old.restored.comments)).toBe(true);
  });

  test('the dump that says both is passed through, nothing is put back, and both texts give the same statements and hash', () => {
    expect(neu.restored).toEqual({ views: [], comments: [] });
    const dumped = new Set(splitSql(NEW));
    expect(neu.statements.filter((s) => !dumped.has(s.sql)).map((s) => s.name).sort()).toEqual(['after_contact_update', 'cases', 'contacts']);
    expect(neu.statements.map((s) => s.sql)).toEqual(old.statements.map((s) => s.sql));
    expect(neu.hash).toBe(old.hash);
    expect(neu.counts).toEqual(old.counts);
  });

  test('every AUTO_INCREMENT statement of the template is the column\'s own line of its CREATE TABLE with AUTO_INCREMENT added', () => {
    const all = old.statements.filter((s) => s.kind === 'alter' && /\bMODIFY\b/.test(s.sql));
    expect(all.length).toBe((OLD.match(MODIFY) || []).length - 1);           // every one but the `test` table's
    for (const s of all) {
      const m = /^ALTER TABLE `([^`]+)`\n {2}MODIFY (`([^`]+)` .+)$/.exec(s.sql);
      const created = old.statements.find((x) => x.kind === 'table' && x.name === m[1]).sql;
      const line = created.split('\n').filter((l) => l.startsWith('  `' + m[3] + '` ')).map((l) => l.trim().replace(/,$/, ''));
      expect(line).toHaveLength(1);
      expect([m[1], m[2].replace(' AUTO_INCREMENT', '')]).toEqual([m[1], line[0]]);
      expect(m[2].split(' AUTO_INCREMENT').length).toBe(2);
    }
  });

  test('a view the dump declares SQL SECURITY DEFINER is refused: it would read with the provisioning account\'s rights', () => {
    expect(refusedAs(NEW.replace('CREATE SQL SECURITY INVOKER VIEW `ai_spend`', 'CREATE SQL SECURITY DEFINER VIEW `ai_spend`'))).toBe('view_security');
    expect(refusedAs(NEW.replace('CREATE SQL SECURITY INVOKER VIEW `ai_spend`', 'CREATE SQL SECURITY NONE VIEW `ai_spend`'))).toBe('view_security');
    // a spelling the dump never writes, an ALGORITHM (kept by the dump when it is not the default), a DEFINER
    for (const head of ['CREATE sql security invoker VIEW', 'CREATE ALGORITHM=MERGE SQL SECURITY INVOKER VIEW', 'CREATE ALGORITHM=MERGE VIEW', 'CREATE DEFINER=`root`@`%` SQL SECURITY INVOKER VIEW', 'CREATE OR REPLACE VIEW', 'CREATE SQL SECURITY INVOKER SQL SECURITY DEFINER VIEW']) {
      expect({ head, rule: refusedAs(NEW.replace('CREATE SQL SECURITY INVOKER VIEW `ai_spend`', `${head} \`ai_spend\``)) }).toEqual({ head, rule: 'unknown_statement' });
    }
    // a second view without the clause is built INVOKER too, and named
    const two = buildTemplate(NEW.replace('SET FOREIGN_KEY_CHECKS = 1;', 'CREATE VIEW `v9` AS select 1 AS `one`;\nSET FOREIGN_KEY_CHECKS = 1;'));
    expect(view(two, 'v9')).toBe('CREATE SQL SECURITY INVOKER VIEW `v9` AS select 1 AS `one`');
    expect(two.restored).toEqual({ views: ['v9'], comments: [] });
    // the words inside the view's own text are not its clause
    const worded = buildTemplate(NEW.replace('SET FOREIGN_KEY_CHECKS = 1;', "CREATE VIEW `v9` AS select 'SQL SECURITY DEFINER VIEW' AS `one`;\nSET FOREIGN_KEY_CHECKS = 1;"));
    expect(view(worded, 'v9')).toBe("CREATE SQL SECURITY INVOKER VIEW `v9` AS select 'SQL SECURITY DEFINER VIEW' AS `one`");
  });

  test('an AUTO_INCREMENT statement that is not the column\'s own line is refused, never rebuilt from a guess', () => {
    const AT = 'ALTER TABLE `email_designs`\n  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT';
    const TAIL = " COMMENT 'the design id; campaigns.design_id points here'";
    expect(OLD.split(`${AT};`).length).toBe(2);
    expect(NEW.split(`${AT}${TAIL};`).length).toBe(2);
    const cases = {
      'another comment after it': NEW.replace(`${AT}${TAIL};`, `${AT} COMMENT 'another';`),
      'part of the comment': NEW.replace(`${AT}${TAIL};`, `${AT} COMMENT 'the design id';`),
      'another type': OLD.replace(`${AT};`, 'ALTER TABLE `email_designs`\n  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;'),
      'a type that is the start of the line\'s': OLD.replace(`${AT};`, 'ALTER TABLE `email_designs`\n  MODIFY `id` int unsigned NOT AUTO_INCREMENT;'),
      'a type of the same length': OLD.replace(`${AT};`, 'ALTER TABLE `email_designs`\n  MODIFY `id` int unsigned NOT NULX AUTO_INCREMENT;'),
      'a column the table defines twice': OLD.replace("  `id` int unsigned NOT NULL COMMENT 'the design id; campaigns.design_id points here',", "  `id` int unsigned NOT NULL COMMENT 'the design id; campaigns.design_id points here',\n  `id` int unsigned NOT NULL COMMENT 'the design id; campaigns.design_id points here',"),
      'a column the table does not have': OLD.replace(`${AT};`, 'ALTER TABLE `email_designs`\n  MODIFY `nope` int unsigned NOT NULL AUTO_INCREMENT;'),
      'no AUTO_INCREMENT': OLD.replace(`${AT};`, 'ALTER TABLE `email_designs`\n  MODIFY `id` int unsigned NOT NULL;'),
      'two columns': OLD.replace(`${AT};`, `${AT},\n  MODIFY \`name\` varchar(10) NOT NULL;`),
      'on one line': OLD.replace(`${AT};`, 'ALTER TABLE `email_designs` MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;'),
      'a table the dump does not create': OLD.replace(`${AT};`, 'ALTER TABLE `email_designs_x`\n  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;'),
      'a comment the CREATE TABLE does not have': OLD.replace(/(ALTER TABLE `hosts`\n {2}MODIFY `id` [^;]+ AUTO_INCREMENT);/, "$1 COMMENT 'made up';"),
      'a line that says something else than a COMMENT after it': OLD.replace("  `id` int unsigned NOT NULL COMMENT 'the design id; campaigns.design_id points here',", "  `id` int unsigned NOT NULL COLUMN_FORMAT FIXED COMMENT 'the design id',"),
      'a comment and more': OLD.replace("  `id` int unsigned NOT NULL COMMENT 'the design id; campaigns.design_id points here',", "  `id` int unsigned NOT NULL COMMENT 'the design id' COLUMN_FORMAT FIXED,"),
    };
    for (const [what, text] of Object.entries(cases)) {
      expect([what, text === OLD || text === NEW]).toEqual([what, false]);                 // the edit applied
      expect({ what, rule: refusedAs(text) }).toEqual({ what, rule: 'auto_increment' });
    }
    // the word inside the comment is not the keyword: the first one of the line is
    const worded = "  `id` int unsigned NOT NULL COMMENT 'no AUTO_INCREMENT here; the design id'";
    const text = OLD.replace("  `id` int unsigned NOT NULL COMMENT 'the design id; campaigns.design_id points here'", worded);
    expect(text).not.toBe(OLD);
    expect(modify(buildTemplate(text), 'email_designs')).toBe("ALTER TABLE `email_designs`\n  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT COMMENT 'no AUTO_INCREMENT here; the design id'");
    expect(modify(buildTemplate(text.replace(`${AT};`, `${AT} COMMENT 'no AUTO_INCREMENT here; the design id';`)), 'email_designs')).toBe(modify(buildTemplate(text), 'email_designs'));
  });
});

describe('a dump the template no longer fits is refused, never built differently', () => {
  test('no `test` table to leave out', () => {
    expect(refusal(() => buildTemplate(DUMP.replace('CREATE TABLE `test` (', 'CREATE TABLE `test_renamed` (')))).toBe('left_out_table');
  });
  const withStatement = (sql) => DUMP.replace('SET FOREIGN_KEY_CHECKS = 1;', `${sql}\nSET FOREIGN_KEY_CHECKS = 1;`);
  const withTrigger = (name, body) => withStatement(`DELIMITER $$\nCREATE TRIGGER \`${name}\` BEFORE INSERT ON \`cases\` FOR EACH ROW BEGIN\n  ${body}\nEND\n$$\nDELIMITER ;`);
  // the conversion as the dump spells it today, found by the edit's own pattern
  const ZONE = splitSql(DUMP).find((x) => x.startsWith('CREATE TRIGGER `after_contact_update`')).match(TRIGGER_FIX.edits[2].from)[0];
  const USER = TRIGGER_FIX.edits[3].from;

  test('the trigger no longer carries what the four edits replace', () => {
    // whichever zone NAME tenant 1's trigger spells, the template's trigger is the same text and keeps none
    const named = (zone) => buildTemplate(DUMP.replace(ZONE, `CONVERT_TZ(NOW(), 'UTC', '${zone}')`)).statements.find((x) => x.name === 'after_contact_update').sql;
    expect(ZONE).toMatch(/^CONVERT_TZ\(NOW\(\), 'UTC', '[A-Za-z_/]+'\)$/);
    for (const zone of ['America/Detroit', 'EST5EDT', 'Europe/Paris']) expect(named(zone)).toBe(buildTemplate(DUMP).statements.find((x) => x.name === 'after_contact_update').sql);
    // anything that is not one quoted zone name there is not the edit this code knows
    for (const arg of ["'-05:00'", '@zone', 'log_zone', "'x' || 'y'", "''", "(SELECT 'UTC')"]) {
      expect({ arg, rule: refusal(() => buildTemplate(DUMP.replace(ZONE, `CONVERT_TZ(NOW(), 'UTC', ${arg})`))) }).toEqual({ arg, rule: 'trigger_fix' });
    }
    expect(refusal(() => buildTemplate(DUMP.replace(ZONE, ZONE.replace("'UTC'", "'+00:00'"))))).toBe('trigger_fix');
    expect(refusal(() => buildTemplate(DUMP.replace(USER, USER.replace(', 1,', ', 2,'))))).toBe('trigger_fix');
    expect(refusal(() => buildTemplate(DUMP.replace(USER, `${USER}\n        INSERT INTO log (log_type, log_by) VALUES ('x'${USER}`)))).toBe('trigger_fix');
    for (const e of TRIGGER_FIX.edits.slice(0, 2)) {
      const at = DUMP.indexOf('CREATE TRIGGER `after_contact_update`');
      const cut = DUMP.slice(0, at) + DUMP.slice(at).replace(e.from, e.from.replace('log_data', 'log_dat4'));
      expect(refusal(() => buildTemplate(cut))).toBe('trigger_fix');
    }
    expect(refusal(() => buildTemplate(DUMP.replace('CREATE TRIGGER `after_contact_update`', 'CREATE TRIGGER `after_contact_update2`')))).toBe('trigger_fix');
  });
  test('another trigger that converts to a zone, however the zone is spelled — or sets the session\'s', () => {
    for (const zone of ["'America/Detroit'", "'EST5EDT'", "'US/Eastern'", "'-05:00'", '@zone', "(SELECT `value` FROM `app_settings` WHERE `key` = 'firm_timezone')"]) {
      expect({ zone, rule: refusal(() => buildTemplate(withTrigger('zone_trg', `SET NEW.case_open_date = CONVERT_TZ(NOW(), 'UTC', ${zone});`))) }).toEqual({ zone, rule: 'trigger_zone' });
    }
    expect(refusal(() => buildTemplate(withTrigger('zone_trg', "SET time_zone = 'EST5EDT';")))).toBe('trigger_zone');
    expect(refusal(() => buildTemplate(withTrigger('zone_trg', "SET @@session.time_zone = 'EST5EDT';")))).toBe('trigger_zone');
    expect(refusal(() => buildTemplate(withTrigger('zone_trg', "SET NEW.case_notes = 'America/Detroit';")))).toBe('trigger_zone');
    // a second conversion inside the edited trigger itself
    expect(refusal(() => buildTemplate(DUMP.replace(USER, `${USER}\n        SET log_data = CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', 'EST5EDT');`)))).toBe('trigger_zone');
    expect(refusal(() => buildTemplate(DUMP.replace(USER, `${USER}\n        SET log_data = CONVERT_TZ(NOW(), 'UTC', 'EST5EDT');`)))).toBe('trigger_fix');
  });
  test('another trigger that writes a log row as a numbered user', () => {
    expect(refusal(() => buildTemplate(withTrigger('user_trg', "INSERT INTO log (log_type, log_date, log_link, log_by, log_data) VALUES ('x', NOW(), NEW.case_id, 1, 'a, b (c)');")))).toBe('trigger_user_literal');
    expect(refusal(() => buildTemplate(withTrigger('user_trg', "INSERT INTO `log` (`log_by`, `log_type`) VALUES (6, CONCAT('x', ')'));")))).toBe('trigger_user_literal');
    // the system user, or the row's own column, is not a numbered user
    expect(refusal(() => buildTemplate(withTrigger('user_trg', "INSERT INTO log (log_type, log_date, log_link, log_by, log_data) VALUES ('x', NOW(), NEW.case_id, 0, 'y');")))).toBe('built');
    expect(refusal(() => buildTemplate(withTrigger('user_trg', "INSERT INTO log (log_type, log_date, log_link, log_by, log_data) VALUES ('x', NOW(), NEW.case_id, NEW.case_id, 'y');")))).toBe('built');
  });
  test('a SET that is not one of the dump\'s own', () => {
    for (const set of ['SET GLOBAL sql_mode = ""', 'SET PERSIST max_connections = 1', 'SET @@GLOBAL.read_only = 0', 'SET SESSION sql_mode = ""', 'SET FOREIGN_KEY_CHECKS = 0, UNIQUE_CHECKS = 0', 'set foreign_key_checks = 0', 'SET foreign_key_checks = 0, sql_log_bin = 0', '/*!40101 SET GLOBAL read_only = 0 */', 'SET PASSWORD FOR root = "x"']) {
      expect({ set, rule: refusal(() => buildTemplate(withStatement(`${set};`))) }).toEqual({ set, rule: 'set_statement' });
    }
  });
  test('a name with a schema in front of it, wherever a table is named', () => {
    const cases = {
      'CREATE TABLE `other`.`t` (`i` int);': 'unknown_statement',
      'CREATE TABLE `t9` (`i` int, CONSTRAINT `f9` FOREIGN KEY (`i`) REFERENCES `other`.`users` (`user`));': 'schema_qualified',
      'CREATE TABLE `t9` (`i` int, CONSTRAINT `f9` FOREIGN KEY (`i`) REFERENCES other.users (`user`));': 'schema_qualified',
      'ALTER TABLE `other`.`users` ADD KEY `k9` (`user`);': 'unknown_statement',
      'ALTER TABLE `users` ADD CONSTRAINT `f9` FOREIGN KEY (`user`) REFERENCES `other` . `users` (`user`);': 'schema_qualified',
      'CREATE VIEW `v9` AS select `u`.`user` AS `user` from `other`.`users` `u`;': 'schema_qualified',
      'CREATE VIEW `v9` AS select 1 AS `one` from (`users` `a` join `other`.`users` `b`);': 'schema_qualified',
      'CREATE VIEW `other`.`v9` AS select 1 AS `one`;': 'unknown_statement',
    };
    for (const [sql, rule] of Object.entries(cases)) expect({ sql, rule: refusal(() => buildTemplate(withStatement(sql))) }).toEqual({ sql, rule });
    for (const body of ['INSERT INTO `other`.`log` (log_type) VALUES (1);', 'INSERT INTO other.log (log_type) VALUES (1);', 'UPDATE other.users SET user_lname = 1;', 'SET NEW.case_id = (SELECT MAX(`user`) FROM mysql.user);', 'DELETE FROM `other`.users;']) {
      expect({ body, rule: refusal(() => buildTemplate(withTrigger('q_trg', body))) }).toEqual({ body, rule: 'schema_qualified' });
    }
    expect(refusal(() => buildTemplate(withStatement('DELIMITER $$\nCREATE TRIGGER `q_trg` BEFORE INSERT ON `other`.`cases` FOR EACH ROW SET NEW.case_id = 1\n$$\nDELIMITER ;')))).toBe('unknown_statement');
    // a trigger's own rows, a comment and quoted text are not schema names
    expect(refusal(() => buildTemplate(withTrigger('q_trg', "SET NEW.case_notes = CONCAT('copied from other.users', EXTRACT(YEAR FROM NEW.case_open_date)); -- not from other.users")))).toBe('built');
  });
  test('DROP, RENAME, GLOBAL or PERSIST anywhere but in quoted text, and code inside a version comment', () => {
    for (const sql of ['ALTER TABLE `users` DROP COLUMN `user_lname`;', 'ALTER TABLE `users` RENAME TO `users2`;', 'ALTER TABLE `users` RENAME COLUMN `user_lname` TO `x`;', 'ALTER TABLE `users` ADD KEY `k9` (`user`), DROP PRIMARY KEY;']) {
      expect({ sql, rule: refusal(() => buildTemplate(withStatement(sql))) }).toEqual({ sql, rule: 'forbidden_word' });
    }
    expect(refusal(() => buildTemplate(withStatement('RENAME TABLE `users` TO `users2`;')))).toBe('unknown_statement');
    expect(refusal(() => buildTemplate(withStatement('DROP TABLE `users`;')))).toBe('unknown_statement');
    expect(refusal(() => buildTemplate(withStatement('DROP DATABASE `other`;')))).toBe('unknown_statement');
    expect(refusal(() => buildTemplate(withTrigger('g_trg', 'SET GLOBAL read_only = 0;')))).toBe('forbidden_word');
    expect(refusal(() => buildTemplate(withStatement('CREATE TABLE `t9` (`i` int) /*!50100 PARTITION BY HASH (`i`) */;')))).toBe('conditional_comment');
    // the words as a column's name or inside its COMMENT are not statements
    expect(refusal(() => buildTemplate(withStatement("CREATE TABLE `t9` (`drop` int COMMENT 'never DROP or RENAME this; global default', `rename` int);")))).toBe('built');
  });
  test('a statement of a kind the template does not know (a routine, an event, an INSERT)', () => {
    expect(refusal(() => buildTemplate(DUMP.replace('SET FOREIGN_KEY_CHECKS = 1;', 'DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; END\n$$\nDELIMITER ;\nSET FOREIGN_KEY_CHECKS = 1;')))).toBe('unknown_statement');
    expect(refusal(() => buildTemplate(DUMP.replace('SET FOREIGN_KEY_CHECKS = 1;', "INSERT INTO `app_settings` (`key`) VALUES ('x');\nSET FOREIGN_KEY_CHECKS = 1;")))).toBe('unknown_statement');
    expect(refusal(() => buildTemplate(DUMP.replace('SET FOREIGN_KEY_CHECKS = 1;', 'DROP TABLE `users`;\nSET FOREIGN_KEY_CHECKS = 1;')))).toBe('unknown_statement');
  });
});
