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
const { splitSql, buildTemplate, TIMEZONE_KEY, SYSTEM_USER, TRIGGER_FIX, SETS } = require('../services/platform/schemaTemplate');

const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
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
    expect(count(/^CREATE VIEW /)).toBe(starts(/^CREATE VIEW /gm));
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
    expect(tpl.counts).toEqual({ tables: tables.length - 1, triggers: triggers.filter((m) => m[2] !== 'test').length, views: (DUMP.match(/^CREATE VIEW /gm) || []).length });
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
    // and it is the only statement that differs from the dump's own text
    const dumped = new Set(splitSql(DUMP));
    expect(tpl.statements.filter((s) => !dumped.has(s.sql)).map((s) => s.name)).toEqual(['after_contact_update']);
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
