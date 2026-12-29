// tests/schemaDump.fidelity.test.js
//
/**
 * lib/schemaDump.js — two things the dump must say for a schema re-created
 * from it to be the schema it was read from (template fidelity, tenancy arc):
 * a view's SQL SECURITY, and what follows AUTO_INCREMENT in a column's
 * definition (its COMMENT). Without a database: the texts are the ones MySQL
 * 8.4 answers (SHOW CREATE VIEW / SHOW CREATE TABLE, read on the scratch
 * server 2026-12-29) and the database is a stand-in that answers them.
 * The same on an engine, and the dump read back by the schema template:
 * tests/tenantTemplateFidelity.mysql.test.js.
 */
'use strict';

const { buildSchemaDump, schemaFingerprint, schemaSections, parseCreateTable, viewStatement } = require('../lib/schemaDump');
const { splitSql } = require('../services/platform/schemaTemplate');

const BODY = 'select `ai_calls`.`id` AS `id`,`ai_calls`.`model` AS `model` from `ai_calls`';
const SHOWN = (clauses) => `CREATE ${clauses}VIEW \`ai_spend\` AS ${BODY}`;

describe('viewStatement: the DEFINER goes, the SQL SECURITY stays', () => {
  test('what SHOW CREATE VIEW answers → what the dump writes', () => {
    const cases = [
      ['ALGORITHM=UNDEFINED DEFINER=`app`@`%` SQL SECURITY INVOKER ', 'SQL SECURITY INVOKER '],
      ['ALGORITHM=UNDEFINED DEFINER=`root`@`localhost` SQL SECURITY DEFINER ', 'SQL SECURITY DEFINER '],
      ['ALGORITHM=MERGE DEFINER=`app`@`10.0.0.%` SQL SECURITY INVOKER ', 'ALGORITHM=MERGE SQL SECURITY INVOKER '],
      ['ALGORITHM=TEMPTABLE DEFINER=`a``b`@`%` SQL SECURITY DEFINER ', 'ALGORITHM=TEMPTABLE SQL SECURITY DEFINER '],
      ['ALGORITHM=UNDEFINED DEFINER=`SQL SECURITY DEFINER VIEW`@`%` SQL SECURITY INVOKER ', 'SQL SECURITY INVOKER '],
    ];
    for (const [shown, written] of cases) expect([shown, viewStatement(SHOWN(shown))]).toEqual([shown, SHOWN(written)]);
  });

  test('a text that is already the dump\'s is not changed, and only the head of the statement is read', () => {
    for (const head of ['SQL SECURITY INVOKER ', 'SQL SECURITY DEFINER ', '']) expect(viewStatement(SHOWN(head))).toBe(SHOWN(head));
    const worded = "CREATE ALGORITHM=UNDEFINED DEFINER=`app`@`%` SQL SECURITY INVOKER VIEW `v` AS select 'CREATE DEFINER=`x`@`y` SQL SECURITY DEFINER VIEW' AS `t`";
    expect(viewStatement(worded)).toBe("CREATE SQL SECURITY INVOKER VIEW `v` AS select 'CREATE DEFINER=`x`@`y` SQL SECURITY DEFINER VIEW' AS `t`");
    expect(viewStatement(undefined)).toBe('');
  });
});

const TABLE = (idLine) => [
  'CREATE TABLE `email_designs` (',
  `  ${idLine},`,
  "  `name` varchar(255) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'not AUTO_INCREMENT, a name',",
  '  PRIMARY KEY (`id`),',
  '  KEY `idx_name` (`name`)',
  ') ENGINE=InnoDB AUTO_INCREMENT=42 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci',
].join('\n');
const COMMENT = " COMMENT 'the design id; campaigns.design_id points here (it''s AUTO_INCREMENT, \\\\ too)'";

describe('parseCreateTable: the deferred AUTO_INCREMENT carries the rest of the column\'s line', () => {
  test('a column with a COMMENT after AUTO_INCREMENT: the CREATE TABLE keeps the comment, and so does the tail', () => {
    const p = parseCreateTable('email_designs', TABLE('`id` int unsigned NOT NULL AUTO_INCREMENT' + COMMENT));
    expect([p.autoIncCol, p.autoIncTypeSpec, p.autoIncTail]).toEqual(['id', 'int unsigned NOT NULL', COMMENT]);
    expect(p.createTable.split('\n')[1]).toBe('  `id` int unsigned NOT NULL' + COMMENT + ',');
    expect(p.createTable).not.toMatch(/AUTO_INCREMENT=/);
    expect(p.createTable.split('\n').slice(-1)[0]).toBe(') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;');
    expect(p.indexes).toEqual(['PRIMARY KEY (`id`)', 'KEY `idx_name` (`name`)']);
  });

  test('a column whose name holds a backtick is read as any other, AUTO_INCREMENT or not', () => {
    const plain = parseCreateTable('t', 'CREATE TABLE `t` (\n  `a``b` int NOT NULL,\n  `c` int DEFAULT NULL\n) ENGINE=InnoDB');
    expect([plain.autoIncCol, plain.createTable.split('\n')[1]]).toEqual([null, '  `a``b` int NOT NULL,']);
    const auto = parseCreateTable('t', "CREATE TABLE `t` (\n  `a``b` int NOT NULL AUTO_INCREMENT COMMENT 'x',\n  PRIMARY KEY (`a``b`)\n) ENGINE=InnoDB");
    expect([auto.autoIncCol, auto.autoIncTypeSpec, auto.autoIncTail, auto.createTable.split('\n')[1]]).toEqual(['a``b', 'int NOT NULL', " COMMENT 'x'", "  `a``b` int NOT NULL COMMENT 'x'"]);
  });

  test('the counter is taken off the table\'s options, never out of the table\'s COMMENT', () => {
    const footer = (opts) => parseCreateTable('t', 'CREATE TABLE `t` (\n  `i` int NOT NULL\n' + opts).createTable.split('\n').slice(-1)[0];
    expect(footer(") ENGINE=InnoDB AUTO_INCREMENT=42 DEFAULT CHARSET=utf8mb4 COMMENT='starts at AUTO_INCREMENT=7, it''s said'")).toBe(") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='starts at AUTO_INCREMENT=7, it''s said';");
    expect(footer(") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='starts at AUTO_INCREMENT=7'")).toBe(") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='starts at AUTO_INCREMENT=7';");
    expect(footer(') ENGINE=InnoDB auto_increment=9 DEFAULT CHARSET=utf8mb4')).toBe(') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;');
    expect(footer(') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4')).toBe(') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;');
  });

  test('a column without one: an empty tail; a table without AUTO_INCREMENT: none of the three', () => {
    const p = parseCreateTable('email_designs', TABLE('`id` bigint NOT NULL AUTO_INCREMENT'));
    expect([p.autoIncCol, p.autoIncTypeSpec, p.autoIncTail]).toEqual(['id', 'bigint NOT NULL', '']);
    const none = parseCreateTable('email_designs', TABLE('`id` bigint NOT NULL'));
    expect([none.autoIncCol, none.autoIncTypeSpec, none.autoIncTail]).toEqual([null, null, '']);
    expect(none.createTable.split('\n')[2]).toMatch(/COMMENT 'not AUTO_INCREMENT, a name'$/);   // the word in another column's comment is not the keyword
    // nor after a quote the comment escapes with a backslash, or doubles
    for (const comment of ["'it\\'s AUTO_INCREMENT, they say'", "'it''s AUTO_INCREMENT, they say'"]) {
      const q = parseCreateTable('t', 'CREATE TABLE `t` (\n  `n` int NOT NULL COMMENT ' + comment + '\n) ENGINE=InnoDB');
      expect([comment, q.autoIncCol, q.createTable.split('\n')[1]]).toEqual([comment, null, '  `n` int NOT NULL COMMENT ' + comment]);
    }
    // and quoted text that ENDS in an escaped backslash is closed by its quote: the keyword after it is the keyword
    const closed = parseCreateTable('t', "CREATE TABLE `t` (\n  `n` int NOT NULL DEFAULT 'x\\\\' AUTO_INCREMENT COMMENT 'c'\n) ENGINE=InnoDB");
    expect([closed.autoIncCol, closed.autoIncTypeSpec, closed.autoIncTail]).toEqual(['n', "int NOT NULL DEFAULT 'x\\\\'", " COMMENT 'c'"]);
  });
});

// A stand-in for the one connection buildSchemaDump reads through: answers by the statement's text.
function standIn({ security = 'INVOKER', idLine = '`id` int unsigned NOT NULL AUTO_INCREMENT' + COMMENT } = {}) {
  const sent = [];
  return {
    sent,
    query: async (sql) => {
      sent.push(String(sql));
      if (/^SELECT DATABASE\(\)/.test(sql)) return [[{ db: 'firm' }]];
      if (/^SHOW CREATE TABLE `email_designs`$/.test(sql)) return [[{ 'Create Table': TABLE(idLine) }]];
      if (/^SHOW CREATE VIEW `ai_spend`$/.test(sql)) return [[{ 'Create View': SHOWN(`ALGORITHM=UNDEFINED DEFINER=\`app\`@\`%\` SQL SECURITY ${security} `) }]];
      if (/FROM information_schema\.TABLES\b[\s\S]*TABLE_TYPE = 'BASE TABLE'/.test(sql)) return [[{ name: 'email_designs', TABLE_NAME: 'email_designs' }]];
      if (/FROM information_schema\.VIEWS/.test(sql)) return [[{ name: 'ai_spend', TABLE_NAME: 'ai_spend', VIEW_DEFINITION: BODY, ...(/SECURITY_TYPE/.test(sql) ? { SECURITY_TYPE: security } : {}) }]];
      if (/FROM information_schema\./.test(sql)) return [[]];
      throw new Error(`the stand-in does not know: ${sql}`);
    },
  };
}

describe('buildSchemaDump: the file says both', () => {
  test('the view with its SQL SECURITY and without a DEFINER; the MODIFY with the column\'s comment', async () => {
    const { body } = await buildSchemaDump(standIn(), 'test');
    const statements = splitSql(body);
    expect(statements).toContain(SHOWN('SQL SECURITY INVOKER '));
    expect(statements).toContain('ALTER TABLE `email_designs`\n  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT' + COMMENT);
    expect(statements.find((s) => s.startsWith('CREATE TABLE `email_designs`')).split('\n')[1]).toBe('  `id` int unsigned NOT NULL' + COMMENT + ',');
    expect(body).not.toMatch(/DEFINER=/);
    expect(body).not.toMatch(/ALGORITHM=/);
    // the statements a client runs, in the dump's order: table, view, keys, AUTO_INCREMENT
    expect(statements.filter((s) => /^(CREATE|ALTER) /.test(s)).map((s) => s.split('\n')[0].replace(/ AS .*$/, ''))).toEqual([
      'CREATE TABLE `email_designs` (', 'CREATE SQL SECURITY INVOKER VIEW `ai_spend`', 'ALTER TABLE `email_designs`', 'ALTER TABLE `email_designs`']);
  });

  test('a DEFINER view is written as one, and a column without a comment as before', async () => {
    const { body } = await buildSchemaDump(standIn({ security: 'DEFINER', idLine: '`id` int NOT NULL AUTO_INCREMENT' }), 'test');
    expect(splitSql(body)).toContain(SHOWN('SQL SECURITY DEFINER '));
    expect(body).toContain('ALTER TABLE `email_designs`\n  MODIFY `id` int NOT NULL AUTO_INCREMENT;\n');
  });
});

describe('the fingerprint moves when a view\'s SQL SECURITY does', () => {
  test('SECURITY_TYPE is read with the view\'s definition, and two schemas that differ only in it hash differently', async () => {
    const invoker = standIn();
    const sections = await schemaSections(invoker);
    expect(Object.keys(sections)).toEqual(['tables', 'columns', 'indexes', 'fks', 'checks', 'triggers', 'views']);   // the order is part of the hash
    expect(sections.views).toEqual([{ name: 'ai_spend', TABLE_NAME: 'ai_spend', VIEW_DEFINITION: BODY, SECURITY_TYPE: 'INVOKER' }]);
    expect(invoker.sent.filter((s) => /information_schema\.VIEWS/.test(s))).toEqual([expect.stringMatching(/SELECT TABLE_NAME, VIEW_DEFINITION, SECURITY_TYPE\s+FROM information_schema\.VIEWS/)]);
    const a = await schemaFingerprint(standIn());
    expect(a).toMatch(/^sha256:[0-9a-f]{32}$/);
    expect(await schemaFingerprint(standIn())).toBe(a);
    expect(await schemaFingerprint(standIn({ security: 'DEFINER' }))).not.toBe(a);
  });
});
