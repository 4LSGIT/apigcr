// tests/tenantTemplateFidelityFix.rules.test.js
//
/**
 * scripts/tenantTemplateFidelityFix.js without a database: what the tenant
 * runner checks of its source, the texts it takes from the view's script of
 * record, the columns it reads from the schema template, and run() over a
 * stand-in connection that answers the script's own statements and keeps the
 * state they change — which statements are sent, in which order, and what
 * each verdict is. That the engine reads those statements the same way (the
 * view's definition as information_schema spells it, a comment-only MODIFY
 * accepted ALGORITHM=INSTANT, the script as a child process) is
 * tests/tenantTemplateFidelity.mysql.test.js.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const REL = 'scripts/tenantTemplateFidelityFix.js';
const SOURCE = fs.readFileSync(path.join(ROOT, REL), 'utf8');
const DUMP = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8');
const fix = require('../scripts/tenantTemplateFidelityFix');
const sec3 = require('../scripts/accessSec3SensitiveTier');
const runner = require('../services/platform/migrateTenants');
const { buildTemplate } = require('../services/platform/schemaTemplate');

// the dump in the text lib/schemaDump.js wrote before, and in the one it writes now (see tests/schemaTemplate.test.js)
const OLDER = DUMP.replace(/^CREATE SQL SECURITY \w+ VIEW /gm, 'CREATE VIEW ').replace(/^( {2}MODIFY `[^`]+` .+? AUTO_INCREMENT).*;$/gm, '$1;');

describe('the script, as the tenant runner judges it', () => {
  test('it takes its schema and its port from the environment, has an --apply mode, and is a file the runner runs', () => {
    expect(runner.scriptPath(REL)).toEqual({ rel: REL });
    expect(runner.resolveScript(REL, ROOT)).toMatchObject({ rel: REL, source: SOURCE });
    expect([runner.takesSchemaFromEnv(SOURCE), runner.readsPortFromEnv(SOURCE), runner.hasApplyMode(SOURCE)]).toEqual([true, true, true]);
    expect(SOURCE).toMatch(/database: process\.env\.database,/);
    expect(SOURCE).toMatch(/port: process\.env\.port \? Number\(process\.env\.port\) : undefined,/);
    // it loads the schema template (the runner says so in a WARNING), and no variable named like a test database's address
    expect(runner.usesAppModules(SOURCE)).toBe(true);
    expect([...SOURCE.matchAll(/['"`]([A-Z][A-Z0-9_]*(?:URL|URI)[A-Z0-9_]*)['"`]/g)].map((m) => m[1])).toEqual([]);
    expect(SOURCE).toMatch(/SET SESSION lock_wait_timeout = 5/);
  });

  test('the view\'s texts are the script of record\'s, never a second copy', () => {
    expect(sec3.VIEW_SQL).toMatch(/^CREATE SQL SECURITY INVOKER VIEW `ai_spend` AS SELECT /);
    expect(fix.ALTER_VIEW_SQL).toBe(sec3.VIEW_SQL.replace(/^CREATE /, 'ALTER '));
    expect(fix.VIEW_DEFINITION).toBe(`select ${sec3.SPEND_COLUMNS.map((c) => `\`ai_calls\`.\`${c}\` AS \`${c}\``).join(',')} from \`ai_calls\``);
    expect(fix.VIEW_DEFINITION).not.toMatch(/response|request_excerpt|`error`/);
    expect(SOURCE).not.toMatch(/prompt_key|cost_cents/);          // no column of the view is spelt in this script
    // the committed dump's own view is that definition too
    const dumped = buildTemplate(DUMP).statements.find((s) => s.kind === 'view' && s.name === 'ai_spend').sql;
    expect(dumped).toBe(`CREATE SQL SECURITY INVOKER VIEW \`ai_spend\` AS ${fix.VIEW_DEFINITION}`);
  });

  test('the columns it reads from the template: every AUTO_INCREMENT column, its comment as the dump quotes it — the same from either dump text', () => {
    const cols = fix.templateColumns(DUMP);
    expect(fix.templateColumns(OLDER)).toEqual(cols);
    const modifies = buildTemplate(DUMP).statements.filter((s) => s.kind === 'alter' && /\n {2}MODIFY /.test(s.sql));
    expect(cols.map((c) => c.table)).toEqual(modifies.map((s) => s.name));
    expect(cols.length).toBeGreaterThan(150);
    expect(cols.filter((c) => c.table === 'test')).toEqual([]);
    expect(cols.filter((c) => c.literal !== null)).toEqual(expect.arrayContaining([
      { table: 'email_designs', column: 'id', literal: "'the design id; campaigns.design_id points here'" },
      { table: 'key_renewal_requests', column: 'id', literal: "'Request id; the email link names it (?open=tabPanel~adminReadonlyKeys~renew-<id>).'" },
    ]));
    for (const c of cols) expect([c.table, c.literal === null || /^'(?:[^'\\]|''|\\[\s\S])*'$/.test(c.literal)]).toEqual([c.table, true]);
    expect(() => fix.templateColumns('SELECT 1;')).toThrow(/schema template refused/);
  });
});

describe('firstDifference: where a view departs from the view of record', () => {
  test('the first character that differs, counted from 1, with what each text says around it', () => {
    const want = fix.VIEW_DEFINITION;
    const got = want.replace('`created_at` AS `created_at`', '`response` AS `response`');
    const at = want.indexOf('`created_at`') + 1;
    const said = fix.firstDifference(got, want);
    expect(said).toBe(`at character ${at + 1}: it reads "...${got.slice(at - 30, at + 40)}...", expected "...${want.slice(at - 30, at + 40)}..."`);
    expect(got.slice(at - 30, at + 40)).not.toBe(want.slice(at - 30, at + 40));
    expect(said).toContain('`ai_calls`.`response` AS');
    expect(said).toContain('`ai_calls`.`created_at` AS');
    // at the start, and a text that only goes on: no dots where nothing was cut
    expect(fix.firstDifference('xbc', 'abc')).toBe('at character 1: it reads "xbc", expected "abc"');
    expect(fix.firstDifference('abc where 1', 'abc')).toBe('at character 4: it reads "abc where 1", expected "abc"');
  });
});

// A stand-in for the script's one connection. `state` is what the statements read and change.
function standIn(over = {}) {
  const cols = fix.templateColumns(DUMP);
  const unquote = (lit) => lit.slice(1, -1).replace(/''/g, "'");
  const state = {
    type: 'VIEW', sec: 'DEFINER', def: fix.VIEW_DEFINITION, chk: 'NONE', algorithm: 'UNDEFINED',
    comments: new Map(cols.map((c) => [`${c.table}.${c.column}`, ''])),          // every such column there, without a comment
    extraAfterAlter: null,                                                          // a MODIFY that moves more than the comment
    keepComment: false,                                                             // a MODIFY the server answers and that changes nothing
    failOn: null,
    ...over,
  };
  const sent = [];
  const row = (key) => ({ pos: 1, dflt: null, nullable: 'NO', data_type: 'int', type: 'int', charset: null, collation: null, col_key: 'PRI', extra: state.extraOf && state.extraOf.get(key) ? state.extraOf.get(key) : 'auto_increment', expr: '', srs: null, comment: state.comments.get(key) });
  const query = async (sql, params) => {
    const text = typeof sql === 'string' ? sql : sql.sql;
    sent.push(text);
    if (state.failOn && state.failOn.test(text)) throw Object.assign(new Error('Lock wait timeout exceeded'), { code: 'ER_LOCK_WAIT_TIMEOUT' });
    if (/^SET SESSION /.test(text)) return [{}];
    if (/^SELECT CURRENT_USER\(\)/.test(text)) return [[{ cu: 'root@%', db: 'firm_a', v: '8.4.0' }]];
    if (/^SELECT DATABASE\(\) AS db$/.test(text)) return [[{ db: 'firm_a' }]];
    if (/^SELECT TABLE_TYPE AS type FROM information_schema\.TABLES/.test(text)) return [state.type ? [{ type: state.type }] : []];
    if (/FROM information_schema\.VIEWS/.test(text)) return [[{ def: state.def.split('`ai_calls`').join('`firm_a`.`ai_calls`'), chk: state.chk, sec: state.sec }]];
    if (/^SHOW CREATE VIEW `ai_spend`$/.test(text)) return [[{ 'Create View': `CREATE ALGORITHM=${state.algorithm} DEFINER=\`root\`@\`%\` SQL SECURITY ${state.sec} VIEW \`ai_spend\` AS ${state.def}` }]];
    if (/^SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_COMMENT AS k FROM information_schema\.COLUMNS WHERE TABLE_SCHEMA = DATABASE\(\)$/.test(text)) {
      return [[...state.comments].map(([key, k]) => ({ t: key.split('.')[0], c: key.split('.')[1], k }))];
    }
    if (/^SELECT '(?:[^'\\]|'')*' AS c$/.test(text)) return [[{ c: unquote(text.slice('SELECT '.length, -' AS c'.length)) }]];
    if (/FROM information_schema\.COLUMNS WHERE TABLE_SCHEMA = DATABASE\(\) AND TABLE_NAME = \? AND COLUMN_NAME = \?$/.test(text)) {
      return [state.comments.has(params.join('.')) ? [row(params.join('.'))] : []];
    }
    let m = /^SHOW CREATE TABLE `([^`]+)`$/.exec(text);
    if (m) return [[{ 'Create Table': `CREATE TABLE \`${m[1]}\` (\n  \`id\` int NOT NULL AUTO_INCREMENT,\n  \`id_other\` int DEFAULT NULL,\n  PRIMARY KEY (\`id\`)\n) ENGINE=InnoDB AUTO_INCREMENT=7` }]];
    m = /^ALTER TABLE `([^`]+)` MODIFY COLUMN `id` int NOT NULL AUTO_INCREMENT COMMENT ('(?:[^'\\]|'')*'), ALGORITHM=INSTANT$/.exec(text);
    if (m) {
      if (!state.keepComment) state.comments.set(`${m[1]}.id`, unquote(m[2]));
      if (state.extraAfterAlter) (state.extraOf = state.extraOf || new Map()).set(`${m[1]}.id`, state.extraAfterAlter);
      return [{}];
    }
    if (text === fix.ALTER_VIEW_SQL) { if (!state.keepSecurity) state.sec = 'INVOKER'; return [{}]; }
    if (/^SELECT \* FROM `ai_spend` LIMIT 1$/.test(text)) return [[], (state.answers || sec3.SPEND_COLUMNS).map((name) => ({ name }))];
    throw new Error(`the stand-in does not know: ${text}`);
  };
  return { query, sent, state, cols, writes: () => sent.filter((s) => /^(ALTER|CREATE|DROP|INSERT|UPDATE|DELETE|GRANT|REVOKE|RENAME|TRUNCATE)\b/i.test(s)) };
}
const go = async (db, opts = {}) => { const lines = []; const r = await fix.run(db, { say: (l) => lines.push(String(l)), dumpText: DUMP, ...opts }); return { ...r, lines, text: lines.join('\n') }; };
const WANT = (cols) => cols.filter((c) => c.literal !== null);
const FIRST = WANT(fix.templateColumns(DUMP))[0];      // the first statement after the view's: whichever commented id column sorts first
const LEFT0 = '0 column(s) with another comment left as found, 0 not in this schema';

describe('run() over a stand-in connection', () => {
  test('CHECK: the plan, GO, and no statement that writes', async () => {
    const db = standIn();
    const r = await go(db);
    const n = WANT(db.cols).length + 1;
    expect(r).toMatchObject({ ok: true, changed: 0, line: `GO — CHECK passed, nothing written (${LEFT0}). Next: node scripts/tenantTemplateFidelityFix.js --apply` });
    expect(r.lines[r.lines.length - 1]).toBe(r.line);
    expect(db.writes()).toEqual([]);
    expect(r.text).toContain(`Plan (${n} statements):\n${fix.ALTER_VIEW_SQL};\nALTER TABLE \`${FIRST.table}\` MODIFY COLUMN \`id\` int NOT NULL AUTO_INCREMENT COMMENT ${FIRST.literal}, ALGORITHM=INSTANT;`);
    expect(r.text).toContain(`AUTO_INCREMENT columns of the template: ${db.cols.length} — comment as the template says: ${db.cols.length - n + 1}, empty where it says one: ${n - 1}, another comment: 0, not in this schema: 0`);
  });

  test('--apply: the lock wait is limited first; the view, then each comment, each from the column\'s own line; verified; GO', async () => {
    const db = standIn();
    const r = await go(db, { apply: true });
    const want = WANT(db.cols);
    expect(r).toMatchObject({ ok: true, changed: want.length + 1, line: `GO — applied and verified: ${want.length + 1} statements (${LEFT0}).` });
    expect(db.writes()).toEqual([fix.ALTER_VIEW_SQL, ...want.map((c) => `ALTER TABLE \`${c.table}\` MODIFY COLUMN \`id\` int NOT NULL AUTO_INCREMENT COMMENT ${c.literal}, ALGORITHM=INSTANT`)]);
    expect(db.sent.indexOf('SET SESSION lock_wait_timeout = 5')).toBeGreaterThan(-1);
    expect(db.sent.indexOf('SET SESSION lock_wait_timeout = 5')).toBeLessThan(db.sent.indexOf(fix.ALTER_VIEW_SQL));
    expect(db.state.sec).toBe('INVOKER');
    expect(db.state.comments.get('email_designs.id')).toBe('the design id; campaigns.design_id points here');
    expect([...db.state.comments].filter(([, k]) => k !== '').length).toBe(want.length);
    // and again: nothing to do, nothing written
    db.sent.length = 0;
    const again = await go(db, { apply: true });
    expect(again).toMatchObject({ ok: true, changed: 0, line: `GO — nothing to do: ai_spend is SQL SECURITY INVOKER and no AUTO_INCREMENT column lacks its comment (${LEFT0}).` });
    expect(db.writes()).toEqual([]);
  });

  test('only what is left is done: the view alone, or one comment alone', async () => {
    const all = fix.templateColumns(DUMP);
    const right = new Map(all.map((c) => [`${c.table}.${c.column}`, c.literal === null ? '' : c.literal.slice(1, -1)]));
    const view = standIn({ comments: new Map(right) });
    expect((await go(view, { apply: true })).line).toBe(`GO — applied and verified: 1 statement (${LEFT0}).`);
    expect(view.writes()).toEqual([fix.ALTER_VIEW_SQL]);
    const one = standIn({ sec: 'INVOKER', comments: new Map(right).set('key_renewal_requests.id', '') });
    expect((await go(one, { apply: true })).line).toBe(`GO — applied and verified: 1 statement (${LEFT0}).`);
    expect(one.writes()).toEqual(["ALTER TABLE `key_renewal_requests` MODIFY COLUMN `id` int NOT NULL AUTO_INCREMENT COMMENT 'Request id; the email link names it (?open=tabPanel~adminReadonlyKeys~renew-<id>).', ALGORITHM=INSTANT"]);
  });

  test('another comment is left and counted; a column the schema lacks is skipped and counted; a comment where the template says none is "another"', async () => {
    const db = standIn({ sec: 'INVOKER' });
    db.state.comments.set('email_designs.id', 'a firm\'s own words');
    db.state.comments.delete('key_renewal_requests.id');
    db.state.comments.set('hosts.id', 'said here only');
    const todo = WANT(db.cols).length - 2;
    const r = await go(db, { apply: true });
    const left = '2 column(s) with another comment left as found, 1 not in this schema';
    expect(r.line).toBe(todo ? `GO — applied and verified: ${todo} statement${todo === 1 ? '' : 's'} (${left}).` : `GO — nothing to do: ai_spend is SQL SECURITY INVOKER and no AUTO_INCREMENT column lacks its comment (${left}).`);
    expect(r.text).toContain('left as it is: email_designs.id has "a firm\'s own words", the template says "the design id; campaigns.design_id points here"');
    expect(r.text).toContain('left as it is: hosts.id has "said here only", the template says ""');
    expect(r.text).toContain('not in this schema: key_renewal_requests.id');
    expect(db.writes().filter((s) => /email_designs|key_renewal_requests|hosts/.test(s))).toEqual([]);
    expect(db.state.comments.get('email_designs.id')).toBe('a firm\'s own words');
  });

  test.each([
    ['another body', { def: 'select `ai_calls`.`id` AS `id`,`ai_calls`.`response` AS `response` from `ai_calls`' }, /is not the view of record/],
    ['another body that is INVOKER already', { sec: 'INVOKER', def: 'select `ai_calls`.`id` AS `id` from `ai_calls`' }, /is not the view of record/],
    ['a CHECK OPTION', { chk: 'CASCADED' }, /has WITH CASCADED CHECK OPTION/],
    ['an ALGORITHM', { algorithm: 'MERGE' }, /is ALGORITHM=MERGE/],
    ['a SQL SECURITY it does not know', { sec: 'NONE' }, /is SQL SECURITY NONE/],
    ['a base table of that name', { type: 'BASE TABLE' }, /exists as a BASE TABLE, not a view/],
    ['no view', { type: null }, /ai_spend does not exist/],
  ])('the view — %s: NO-GO, CHECK and --apply, and nothing is written (the comments neither)', async (_what, over, said) => {
    for (const apply of [false, true]) {
      const db = standIn(over);
      const r = await go(db, { apply });
      expect(r).toMatchObject({ ok: false, changed: 0, line: 'NO-GO — the view is not in a state this script expects (above); it never alters a view it does not know. Nothing was changed.' });
      expect(r.text).toMatch(said);
      expect(db.writes()).toEqual([]);
    }
  });

  test('a change that does not verify is a NO-GO at that statement: more than the comment moved, the comment did not take, the view stayed DEFINER, the view answers other columns', async () => {
    const more = standIn({ sec: 'INVOKER', extraAfterAlter: 'on update x' });
    const a = await go(more, { apply: true });
    expect(a).toMatchObject({ ok: false, changed: 1 });
    expect(a.line).toContain(`NO-GO — ${FIRST.table}.id comment: `);
    expect(a.line).toMatch(/^NO-GO — \w+\.id comment: more than the comment changed \(before \{.*"extra":"auto_increment".*\}, after \{.*"extra":"on update x".*\}\)\. Paste this output to Claude\.$/);
    expect(more.writes()).toHaveLength(1);                         // it stopped there

    const kept = standIn({ sec: 'INVOKER', keepComment: true });
    const b = await go(kept, { apply: true });
    expect(b).toMatchObject({ ok: false, changed: 1, line: `NO-GO — ${FIRST.table}.id comment: the comment reads "" after the change. Paste this output to Claude.` });
    expect(kept.writes()).toHaveLength(1);

    const definer = standIn({ keepSecurity: true });
    const c = await go(definer, { apply: true });
    expect(c).toMatchObject({ ok: false, changed: 1, line: 'NO-GO — ai_spend does not verify after the change (above). Paste this output to Claude.' });
    expect(definer.writes()).toEqual([fix.ALTER_VIEW_SQL]);

    const leaky = standIn({ answers: [...sec3.SPEND_COLUMNS, 'response'] });
    const d = await go(leaky, { apply: true });
    expect(d).toMatchObject({ ok: false, changed: 1, line: 'NO-GO — ai_spend answers other columns than the view of record. Paste this output to Claude.' });
    expect(leaky.writes()).toEqual([fix.ALTER_VIEW_SQL]);
  });

  test('a statement the server refuses: NO-GO that says what stays done; a template that cannot be read: NO-GO before anything is read of the schema', async () => {
    const db = standIn({ failOn: new RegExp(`^ALTER TABLE \`${FIRST.table}\``) });
    const r = await go(db, { apply: true });
    expect(r).toMatchObject({ ok: false, changed: 1 });
    expect(r.line).toBe(`NO-GO — ${FIRST.table}.id comment failed: ER_LOCK_WAIT_TIMEOUT Lock wait timeout exceeded. A failed statement changes nothing; what a line above marks ✓ stays done. Re-run node scripts/tenantTemplateFidelityFix.js (CHECK), then --apply.`);
    expect(r.lines.filter((l) => /^ {2}✓/.test(l))).toEqual(['  ✓ ai_spend → SQL SECURITY INVOKER']);
    const bad = standIn();
    const no = await go(bad, { apply: true, dumpText: 'SELECT 1;' });
    expect(no.ok).toBe(false);
    expect(no.line).toMatch(/^NO-GO — the schema template cannot be read: schema template refused: unknown_statement.*Nothing was changed\.$/);
    expect(bad.sent.filter((s) => !/^SET SESSION |^SELECT CURRENT_USER/.test(s))).toEqual([]);
  });

  test('a column that already shows a COMMENT in SHOW CREATE TABLE while information_schema says none: NO-GO before the first write', async () => {
    const db = standIn();
    const query = db.query;
    db.query = async (sql, params) => (/^SHOW CREATE TABLE `key_renewal_requests`$/.test(sql)
      ? [[{ 'Create Table': "CREATE TABLE `key_renewal_requests` (\n  `id` int NOT NULL AUTO_INCREMENT COMMENT 'x',\n  PRIMARY KEY (`id`)\n) ENGINE=InnoDB" }]]
      : query(sql, params));
    const r = await go(db, { apply: true });
    expect(r).toMatchObject({ ok: false, changed: 0, line: 'NO-GO — key_renewal_requests.id already carries a COMMENT in SHOW CREATE TABLE. Nothing was changed.' });
    expect(db.writes()).toEqual([]);
  });
});
