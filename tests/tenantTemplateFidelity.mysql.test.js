// tests/tenantTemplateFidelity.mysql.test.js
//
/**
 * Template fidelity on a REAL MySQL (tenancy arc): a tenant built from the
 * schema template has what tenant 1 has, and one built before the template
 * kept it is repaired by scripts/tenantTemplateFidelityFix.js. Without a
 * database: tests/schemaTemplate.test.js (the template's rule on both dump
 * texts), tests/schemaDump.fidelity.test.js (the dump's own text),
 * tests/tenantTemplateFidelityFix.rules.test.js (the script's plan).
 *
 * WHAT ONLY AN ENGINE CAN SHOW
 *   - the cause: the older dump text, loaded as it stands, gives a view that
 *     is SQL SECURITY DEFINER (the server's default, the loading account its
 *     definer) and AUTO_INCREMENT columns without the comment their CREATE
 *     TABLE had just given them — the MODIFY that follows restates the column;
 *   - the template's statements, whichever text they were read from, build
 *     the view SQL SECURITY INVOKER and keep those comments;
 *   - the dump written by lib/schemaDump.js FROM such a schema says both, and
 *     a plain load of that text is the same schema again;
 *   - the repair script as a child process, the way the tenant runner starts
 *     it (schema and port from the environment): CHECK writes nothing,
 *     --apply repairs and the schema then equals a template-built one,
 *     a second --apply is a no-op GO; a view of another body, a table of that
 *     name or no view is a NO-GO with nothing changed; a column with another
 *     comment is left; the comment-only MODIFY is accepted ALGORITHM=INSTANT
 *     on the real tables (foreign keys and all) and moves no counter;
 *   - what SQL SECURITY INVOKER means for an account: one that holds SELECT on
 *     the view AND on ai_calls reads it before and after; one that holds the
 *     view alone reads the DEFINER view and is refused the INVOKER one.
 *
 * ── GATED ON YC_TEN_TPLFIX_MYSQL_URL — SKIPPED OTHERWISE ───────────────────
 *   YC_TEN_TPLFIX_MYSQL_URL=mysql://root@127.0.0.1:3379/ten_tplfix_test \
 *     npx jest tests/tenantTemplateFidelity.mysql.test.js --runInBand
 * The URL is judged by tests/helpers/twinUrl.js (an explicit port that is not
 * the production one, a database ending in _test). Scratch server: MySQL 8.4,
 * root. This twin builds whole schemas: give it a database prefix of its own
 * and share it with no other twin. No server global is changed
 * (partial_revokes is read at the start and at the end and must not move).
 *
 * Created and dropped by the suite, all named from the URL's database
 * (`<p>_test` → prefix `<p>`): `<p>_a_test` (template-built), `<p>_old_test`
 * (the older dump text, loaded as it stands), `<p>_back_test` (a load of the
 * dump written from `<p>_a_test`), `<p>_b_test` (built as the template built
 * before: the schema the script repairs), and two accounts at localhost,
 * `<p>_ro` and `<p>_view`, with made-up passwords.
 *
 * The tests run in order and share state.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEN_TPLFIX_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEN_TPLFIX_MYSQL_URL) {
  console.warn(`[tenantTemplateFidelity.mysql] YC_TEN_TPLFIX_MYSQL_URL refused (${TWIN.reason}) — suite skipped`);
}
const gated = TWIN.ok ? describe : describe.skip;

// tenant 1's own pools are never built here (their env would dial the developer's proxy)
jest.mock('../startup/db', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReadonly', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReport', () => { throw new Error('not in this suite'); });

jest.setTimeout(240000);

gated('template fidelity on a real engine', () => {
  const mysql = require('mysql2/promise');
  const template = require('../services/platform/schemaTemplate');
  const { buildSchemaDump } = require('../lib/schemaDump');
  const sec3 = require('../scripts/accessSec3SensitiveTier');
  const fix = require('../scripts/tenantTemplateFidelityFix');
  // jest runs this callback even when the suite is skipped (to collect the tests): nothing below may read what
  // the gate withheld before a hook or a test runs
  const CONFIG = TWIN.ok ? TWIN.config : { host: '', port: 0, user: '', password: '', database: 'skipped_test' };
  const ROOT = path.join(__dirname, '..');
  const SCRIPT = path.join(ROOT, 'scripts', 'tenantTemplateFidelityFix.js');
  const P = CONFIG.database.replace(/_test$/, '');
  const db = (x) => `${P}_${x}_test`;
  const A = db('a'); const OLD_DB = db('old'); const BACK = db('back'); const B = db('b');
  const ALL_DBS = [A, OLD_DB, BACK, B];
  const RO = { user: `${P}_ro`, password: 'tplfix-Twin-Ro-Value-0001' };          // made up: this suite creates and drops the account
  const VIEW_ONLY = { user: `${P}_view`, password: 'tplfix-Twin-View-Value-0002' };
  const server = { host: CONFIG.host, port: CONFIG.port, user: CONFIG.user, password: CONFIG.password, timezone: 'Z' };
  const DUMP = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8');
  // the dump as lib/schemaDump.js wrote it before: no SQL SECURITY, a MODIFY that ends at AUTO_INCREMENT. Of the views only
  // ai_spend: it was the one view then, and a view made since (page_visit_report, leads L3f) was never written without its
  // SQL SECURITY, nor is it one the repair script knows.
  const asOlder = (text) => text.replace(/^CREATE SQL SECURITY \w+ VIEW `ai_spend` /gm, 'CREATE VIEW `ai_spend` ').replace(/^( {2}MODIFY `[^`]+` .+? AUTO_INCREMENT).*;$/gm, '$1;');
  const OLDER = asOlder(DUMP);
  const WHOLE_COMMENT = / COMMENT ('(?:[^'\\]|''|\\[\s\S])*')$/;
  let root; let revokesBefore; let built; let commented;
  const rows = async (sql, params) => (await root.query(sql, params))[0];
  const inSchema = async (schema, statements) => {
    await root.query(`USE \`${schema}\``);
    try { for (const s of statements) await root.query(s); } finally { await root.query('SET SESSION sql_mode = DEFAULT, foreign_key_checks = 1'); }
  };
  const fresh = async (schema, statements) => {
    await root.query(`DROP DATABASE IF EXISTS \`${schema}\``);
    await root.query(`CREATE DATABASE \`${schema}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    await inSchema(schema, statements);
  };
  /** What information_schema and SHOW CREATE say of a schema's columns, views and counters, without the schema's own name. */
  async function snapshot(schema) {
    const out = {};
    out.columns = await rows('SELECT table_name AS t, column_name AS c, ordinal_position AS o, column_type AS ty, is_nullable AS n, column_default AS d, extra AS x, character_set_name AS cs, collation_name AS co, column_key AS k, column_comment AS cm, generation_expression AS g FROM information_schema.columns WHERE table_schema = ? ORDER BY table_name, ordinal_position', [schema]);
    out.views = (await rows('SELECT table_name AS t, view_definition AS d, check_option AS co, security_type AS s, definer AS df FROM information_schema.views WHERE table_schema = ? ORDER BY table_name', [schema])).map((r) => ({ ...r, d: String(r.d).split(`\`${schema}\`.`).join('') }));
    out.tables = await rows('SELECT table_name AS t, table_type AS ty, engine AS e, table_collation AS c, table_comment AS k, auto_increment AS ai FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name', [schema]);
    out.indexes = await rows('SELECT table_name AS t, index_name AS i, seq_in_index AS s, column_name AS c, non_unique AS nu FROM information_schema.statistics WHERE table_schema = ? ORDER BY table_name, index_name, seq_in_index', [schema]);
    out.fks = await rows('SELECT table_name AS t, constraint_name AS c, referenced_table_name AS rt, delete_rule AS d, update_rule AS u FROM information_schema.referential_constraints WHERE constraint_schema = ? ORDER BY table_name, constraint_name', [schema]);
    return out;
  }
  const security = async (schema) => (await rows("SELECT security_type AS s FROM information_schema.views WHERE table_schema = ? AND table_name = 'ai_spend'", [schema])).map((r) => r.s);
  /** The AUTO_INCREMENT columns of a schema that carry a comment → ['table.column: comment']. */
  const autoComments = async (schema) => (await rows("SELECT table_name AS t, column_name AS c, column_comment AS k FROM information_schema.columns WHERE table_schema = ? AND extra LIKE '%auto_increment%' AND column_comment <> '' ORDER BY table_name", [schema])).map((r) => `${r.t}.${r.c}: ${r.k}`);
  /** One column's comment set to the quoted text given, or taken away (null): a MODIFY of the column's own live line. */
  async function setComment(schema, c, literal) {
    const line = (await rows(`SHOW CREATE TABLE \`${schema}\`.\`${c.table}\``))[0]['Create Table'].split('\n').find((l) => l.startsWith(`  \`${c.column}\` `)).trim().replace(/,$/, '');
    await root.query(`ALTER TABLE \`${schema}\`.\`${c.table}\` MODIFY COLUMN ${line.replace(WHOLE_COMMENT, '')}${literal === null ? '' : ` COMMENT ${literal}`}`);
  }
  const commentOf = async (schema, table, column) => (await rows('SELECT column_comment AS k FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND column_name = ?', [schema, table, column]))[0].k;

  /** The script as the tenant runner starts it: a child process, its schema and its port in the environment. */
  function child(schema, ...args) {
    if (!TWIN.ok || CONFIG.port === 3306) throw new Error('no child without a vetted scratch server');
    const r = childProcess.spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: ROOT, encoding: 'utf8', timeout: 90000,
      // every name the script reads is given here, so its own .env load replaces none of them; no proxy is started
      env: { PATH: process.env.PATH, host: CONFIG.host, port: String(CONFIG.port), user: CONFIG.user, password: CONFIG.password, database: schema, DEV_SQL_PROXY_INSTANCE: '' },
    });
    const lines = String(r.stdout).split('\n').filter((l) => l.trim() !== '');
    return { status: r.status, last: lines[lines.length - 1] || '', text: String(r.stdout), err: String(r.stderr) };
  }
  // the schema the template built BEFORE it put anything back: the same statements, minus what `restored` names
  const asBuiltBefore = (tpl) => tpl.statements.map((s) => {
    if (s.kind === 'view' && s.name === 'ai_spend') return s.sql.replace(/^CREATE SQL SECURITY INVOKER VIEW /, 'CREATE VIEW ');
    if (s.kind === 'alter' && /\n {2}MODIFY /.test(s.sql)) return s.sql.replace(/^([\s\S]+? AUTO_INCREMENT)[\s\S]*$/, '$1');
    return s.sql;
  });

  beforeAll(async () => {
    root = await mysql.createConnection(server);
    revokesBefore = (await rows('SELECT @@GLOBAL.partial_revokes AS v'))[0].v;
    await root.query('SET SESSION information_schema_stats_expiry = 0');           // a table's counter is read as it is, not from a cache
    for (const d of ALL_DBS) await root.query(`DROP DATABASE IF EXISTS \`${d}\``);
    for (const a of [RO, VIEW_ONLY]) await root.query(`DROP USER IF EXISTS '${a.user}'@'localhost'`);
    built = template.buildTemplate(DUMP);
    // what the template says each AUTO_INCREMENT column's comment is, read here by this test's own pattern
    commented = built.statements.filter((s) => s.kind === 'alter' && WHOLE_COMMENT.test(s.sql) && /\n {2}MODIFY /.test(s.sql))
      .map((s) => ({ table: s.name, column: /MODIFY `([^`]+)`/.exec(s.sql)[1], literal: WHOLE_COMMENT.exec(s.sql)[1] }));
    await fresh(A, built.statements.map((s) => s.sql));
    await fresh(B, asBuiltBefore(built));
  });

  afterAll(async () => {
    if (!root) return;
    for (const d of ALL_DBS) await root.query(`DROP DATABASE IF EXISTS \`${d}\``).catch(() => {});
    for (const a of [RO, VIEW_ONLY]) await root.query(`DROP USER IF EXISTS '${a.user}'@'localhost'`).catch(() => {});
    const after = (await rows('SELECT @@GLOBAL.partial_revokes AS v'))[0].v;
    await root.end();
    expect(after).toBe(revokesBefore);
  });

  describe('the cause, and the template', () => {
    test('the older dump text, loaded as it stands: the view is SQL SECURITY DEFINER and the AUTO_INCREMENT columns have lost their comment', async () => {
      expect(OLDER).not.toMatch(/^CREATE SQL SECURITY \w+ VIEW `ai_spend`/m);
      expect(OLDER).toMatch(/^CREATE VIEW `ai_spend` AS /m);
      expect(commented.map((c) => `${c.table}.${c.column}`)).toEqual(expect.arrayContaining(['email_designs.id', 'key_renewal_requests.id']));
      await fresh(OLD_DB, template.splitSql(OLDER));
      expect(await security(OLD_DB)).toEqual(['DEFINER']);
      expect(await autoComments(OLD_DB)).toEqual([]);
      // the CREATE TABLE of that text does give the comment: it is the MODIFY after it that takes it away
      const createOnly = template.splitSql(OLDER).filter((s) => !/^ALTER TABLE `[^`]+`\n {2}MODIFY /.test(s));
      await fresh(OLD_DB, createOnly);
      expect((await rows("SELECT table_name AS t FROM information_schema.columns WHERE table_schema = ? AND column_name = 'id' AND column_comment <> '' AND table_name IN (?)", [OLD_DB, commented.map((c) => c.table)])).map((r) => r.t).sort()).toEqual(commented.map((c) => c.table).sort());
    });

    test('a template-built schema: ai_spend is SQL SECURITY INVOKER, the view of record, and every such column has its comment', async () => {
      expect(await security(A)).toEqual(['INVOKER']);
      const [view] = (await snapshot(A)).views;
      expect(view).toMatchObject({ t: 'ai_spend', d: fix.VIEW_DEFINITION, co: 'NONE', s: 'INVOKER' });
      const want = [];
      for (const c of commented) want.push(`${c.table}.${c.column}: ${(await rows(`SELECT ${c.literal} AS k`))[0].k}`);
      expect(await autoComments(A)).toEqual(want.sort());
      expect(await autoComments(A)).toEqual(expect.arrayContaining([
        'email_designs.id: the design id; campaigns.design_id points here',
        'key_renewal_requests.id: Request id; the email link names it (?open=tabPanel~adminReadonlyKeys~renew-<id>).',
      ]));
      // the same from either dump text
      expect(template.buildTemplate(OLDER).statements.map((s) => s.sql)).toEqual(built.statements.map((s) => s.sql));
    });

    test('the view of record: what scripts/accessSec3SensitiveTier.js creates reads back as the definition the repair script expects', async () => {
      await inSchema(A, ['DROP VIEW `ai_spend`', sec3.VIEW_SQL]);
      const conn = await mysql.createConnection({ ...server, database: A });
      try {
        expect(await fix.viewState(conn)).toEqual({ state: 'present', lines: ['ai_spend: the view of record, SQL SECURITY INVOKER'], problems: [] });
        await conn.query(fix.ALTER_VIEW_SQL);                                           // the repair's own statement parses and keeps it so
        expect((await fix.viewState(conn)).state).toBe('present');
      } finally { await conn.end(); }
      expect((await snapshot(A)).views[0]).toMatchObject({ d: fix.VIEW_DEFINITION, s: 'INVOKER' });
    });

    test('the dump written from that schema says both, and a load of it is the same schema again', async () => {
      // a table whose COMMENT says the counter's own words, with a counter beside it: the option goes, the comment stays
      await root.query(`ALTER TABLE \`${A}\`.\`hosts\` COMMENT = 'said here: AUTO_INCREMENT=7 stays', AUTO_INCREMENT = 900`);
      const conn = await mysql.createConnection({ ...server, database: A });
      let body;
      try { ({ body } = await buildSchemaDump(conn, 'twin')); } finally { await conn.end(); }
      expect(body).toMatch(/^\) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='said here: AUTO_INCREMENT=7 stays';$/m);
      expect(body).not.toMatch(/AUTO_INCREMENT=900/);
      await root.query(`ALTER TABLE \`${A}\`.\`hosts\` AUTO_INCREMENT = 1`);
      expect(body).toMatch(/^CREATE SQL SECURITY INVOKER VIEW `ai_spend` AS select /m);
      expect(body).not.toMatch(/DEFINER=/);
      for (const c of commented) expect(body).toMatch(new RegExp('^ALTER TABLE `' + c.table + '`\\n {2}MODIFY `' + c.column + '` .+ AUTO_INCREMENT COMMENT \'.+\';$', 'm'));
      expect(body).toContain("  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT COMMENT 'the design id; campaigns.design_id points here';\n");
      await fresh(BACK, template.splitSql(body));
      const a = await snapshot(A); const back = await snapshot(BACK);
      for (const part of Object.keys(a)) expect({ part, value: back[part] }).toEqual({ part, value: a[part] });
      // and the same text as the dump wrote it before is NOT: exactly the two things differ
      await fresh(BACK, template.splitSql(asOlder(body)));
      const older = await snapshot(BACK);
      expect(older.views.filter((v) => v.t === 'ai_spend').map((v) => v.s)).toEqual(['DEFINER']);
      expect(older.views.filter((v) => v.t !== 'ai_spend')).toEqual(a.views.filter((v) => v.t !== 'ai_spend'));
      expect(a.columns.filter((c, i) => JSON.stringify(c) !== JSON.stringify(older.columns[i])).map((c) => `${c.t}.${c.c}`)).toEqual(commented.map((c) => `${c.table}.${c.column}`));
      expect({ ...older, views: null, columns: null }).toEqual({ ...a, views: null, columns: null });
    });
  });

  describe('the repair script, as a child process', () => {
    const N = () => commented.length + 1;
    let before;

    test('the schema built as the template built before is the finding: DEFINER, and those comments empty', async () => {
      expect(await security(B)).toEqual(['DEFINER']);
      expect(await autoComments(B)).toEqual([]);
      await root.query(`ALTER TABLE \`${B}\`.\`email_designs\` AUTO_INCREMENT = 500`);      // a counter the repair must not move
      before = await snapshot(B);
      const a = await snapshot(A);
      expect(before.columns.filter((c, i) => JSON.stringify(c) !== JSON.stringify(a.columns[i])).map((c) => `${c.t}.${c.c}`)).toEqual(commented.map((c) => `${c.table}.${c.column}`));
    });

    test('CHECK: GO, the plan printed, nothing written', async () => {
      const r = child(B);
      expect({ status: r.status, last: r.last }).toEqual({ status: 0, last: `GO — CHECK passed, nothing written (0 column(s) with another comment left as found, 0 not in this schema). Next: node scripts/tenantTemplateFidelityFix.js --apply` });
      expect(r.text).toContain(`database ${B} on MySQL `);
      expect(r.text).toContain('ai_spend: the view of record, SQL SECURITY DEFINER — to do: INVOKER');
      expect(r.text).toContain(`Plan (${N()} statements):\n${fix.ALTER_VIEW_SQL};\n`);
      expect(r.text).toContain("ALTER TABLE `email_designs` MODIFY COLUMN `id` int unsigned NOT NULL AUTO_INCREMENT COMMENT 'the design id; campaigns.design_id points here', ALGORITHM=INSTANT;");
      expect(r.text).toContain(`empty where it says one: ${commented.length}, another comment: 0, not in this schema: 0`);
      expect(await snapshot(B)).toEqual(before);
    });

    test('an unknown flag: NO-GO before anything is read', async () => {
      const r = child(B, '--aply');
      expect({ status: r.status, last: r.last }).toEqual({ status: 1, last: 'NO-GO — pass nothing (CHECK) or --apply. Nothing was changed.' });
      expect(await snapshot(B)).toEqual(before);
    });

    test('--apply: GO; the view is INVOKER, the comments are back, and nothing else of the schema moved', async () => {
      const r = child(B, '--apply');
      expect({ status: r.status, last: r.last }).toEqual({ status: 0, last: `GO — applied and verified: ${N()} statements (0 column(s) with another comment left as found, 0 not in this schema).` });
      expect((r.text.match(/^ {2}✓ /gm) || []).length).toBe(N());
      const after = await snapshot(B);
      const a = await snapshot(A);
      expect(after.views).toEqual(a.views);
      expect(after.columns).toEqual(a.columns);
      expect(await autoComments(B)).toEqual(await autoComments(A));
      // everything but the view's security and those comments is what it was — the counter included
      expect(after.tables).toEqual(before.tables);
      expect(after.tables.find((t) => t.t === 'email_designs').ai).toBe(500);
      expect(after.indexes).toEqual(before.indexes);
      expect(after.fks).toEqual(before.fks);
      expect(after.columns.map((c) => ({ ...c, cm: null }))).toEqual(before.columns.map((c) => ({ ...c, cm: null })));
      expect(after.views.map((v) => ({ ...v, s: null }))).toEqual(before.views.map((v) => ({ ...v, s: null })));
      before = after;
    });

    test('a second --apply and a CHECK: GO, nothing to do, nothing written — as on a schema that was right all along', async () => {
      const NOTHING = 'GO — nothing to do: ai_spend is SQL SECURITY INVOKER and no AUTO_INCREMENT column lacks its comment (0 column(s) with another comment left as found, 0 not in this schema).';
      for (const args of [['--apply'], []]) {
        const r = child(B, ...args);
        expect({ args, status: r.status, last: r.last }).toEqual({ args, status: 0, last: NOTHING });
        expect(r.text).not.toMatch(/✓|Plan \(/);
      }
      expect(await snapshot(B)).toEqual(before);
      const a = await snapshot(A);
      for (const args of [['--apply'], []]) expect({ args, last: child(A, ...args).last }).toEqual({ args, last: NOTHING });
      expect(await snapshot(A)).toEqual(a);
    });

    test('resumed: a run that stopped after the view does the comments that are left', async () => {
      const c = commented[0];
      await setComment(B, c, null);
      expect(await commentOf(B, c.table, c.column)).toBe('');
      const r = child(B, '--apply');
      expect({ status: r.status, last: r.last }).toEqual({ status: 0, last: 'GO — applied and verified: 1 statement (0 column(s) with another comment left as found, 0 not in this schema).' });
      expect(await snapshot(B)).toEqual(before);
    });

    test('a column with ANOTHER comment is reported, counted and left; a table the schema does not have is said and skipped', async () => {
      const [c, d] = commented;
      await setComment(B, c, "'a firm''s own words'");
      await inSchema(B, ['SET FOREIGN_KEY_CHECKS = 0', `DROP TABLE \`${d.table}\``]);
      const mine = await snapshot(B);
      for (const args of [[], ['--apply']]) {
        const r = child(B, ...args);
        expect({ args, status: r.status, last: r.last }).toEqual({ args, status: 0, last: 'GO — nothing to do: ai_spend is SQL SECURITY INVOKER and no AUTO_INCREMENT column lacks its comment (1 column(s) with another comment left as found, 1 not in this schema).' });
        expect(r.text).toContain(`left as it is: ${c.table}.${c.column} has "a firm's own words", the template says "`);
        expect(r.text).toContain(`not in this schema: ${d.table}.${d.column}`);
      }
      expect(await snapshot(B)).toEqual(mine);
    });

    describe('a view this script does not know is a NO-GO, and NOTHING is changed — the comments neither', () => {
      const COLS = sec3.SPEND_COLUMNS.map((c) => `\`${c}\``).join(', ');
      const cases = [
        ['another body, DEFINER', 'CREATE SQL SECURITY DEFINER VIEW `ai_spend` AS SELECT `id`, `response` FROM `ai_calls`', /ai_spend is not the view of record: at character \d+: it reads ".*`ai_calls`\.`response` AS `response` from `ai_calls`", expected ".*`ai_calls`\.`created_at` AS `created_at`/],
        ['another body, INVOKER', 'CREATE SQL SECURITY INVOKER VIEW `ai_spend` AS SELECT `id` FROM `ai_calls`', /ai_spend is not the view of record/],
        ['the columns of record in another order', `CREATE VIEW \`ai_spend\` AS SELECT ${sec3.SPEND_COLUMNS.slice().reverse().map((c) => `\`${c}\``).join(', ')} FROM \`ai_calls\``, /ai_spend is not the view of record/],
        ['the columns of record with a WHERE', `CREATE VIEW \`ai_spend\` AS SELECT ${COLS} FROM \`ai_calls\` WHERE \`id\` > 5`, /ai_spend is not the view of record/],
        ['the columns of record from another table', `CREATE VIEW \`ai_spend\` AS SELECT ${COLS} FROM \`ai_calls_x\``, /ai_spend is not the view of record/],
        ['a CHECK OPTION', `CREATE VIEW \`ai_spend\` AS SELECT ${COLS} FROM \`ai_calls\` WITH CASCADED CHECK OPTION`, /ai_spend has WITH CASCADED CHECK OPTION/],
        ['an ALGORITHM', `CREATE ALGORITHM=MERGE VIEW \`ai_spend\` AS SELECT ${COLS} FROM \`ai_calls\``, /ai_spend is ALGORITHM=MERGE/],
        ['a base table of that name', 'CREATE TABLE `ai_spend` (`id` int)', /ai_spend exists as a BASE TABLE, not a view/],
        ['no view at all', null, /ai_spend does not exist/],
      ];
      test.each(cases)('%s', async (_what, make, said) => {
        const c = commented[0];
        await inSchema(B, ['DROP TABLE IF EXISTS `ai_spend`', 'DROP VIEW IF EXISTS `ai_spend`', 'DROP TABLE IF EXISTS `ai_calls_x`', 'CREATE TABLE `ai_calls_x` LIKE `ai_calls`', ...(make ? [make] : [])]);
        await setComment(B, c, null);                             // a comment to do, so that a run that went on would write
        const mine = await snapshot(B);
        expect(await commentOf(B, c.table, c.column)).toBe('');
        for (const args of [[], ['--apply']]) {
          const r = child(B, ...args);
          expect({ args, status: r.status, last: r.last }).toEqual({ args, status: 1, last: 'NO-GO — the view is not in a state this script expects (above); it never alters a view it does not know. Nothing was changed.' });
          expect(r.text).toMatch(said);
          expect(r.text).not.toMatch(/✓/);
        }
        expect(await snapshot(B)).toEqual(mine);
      });
    });
  });

  describe('what SQL SECURITY INVOKER means for an account that reads the view', () => {
    const as = async (account, sql) => {
      const conn = await mysql.createConnection({ ...server, user: account.user, password: account.password, database: B });
      try { await conn.query(sql); return 'answered'; } catch (err) { return err.code; } finally { await conn.end(); }
    };

    test('granted the view AND ai_calls (the read-only account, lib/roGrants.js): reads it as DEFINER and as INVOKER; granted the view alone: reads the DEFINER view, is refused the INVOKER one', async () => {
      const COLS = sec3.SPEND_COLUMNS.map((c) => `\`${c}\``).join(', ');
      await inSchema(B, ['DROP TABLE IF EXISTS `ai_spend`', 'DROP VIEW IF EXISTS `ai_spend`', `CREATE VIEW \`ai_spend\` AS SELECT ${COLS} FROM \`ai_calls\``]);
      expect(await security(B)).toEqual(['DEFINER']);
      for (const a of [RO, VIEW_ONLY]) await root.query(`CREATE USER '${a.user}'@'localhost' IDENTIFIED BY '${a.password}'`);
      // a table grant names its schema as written, whatever partial_revokes is
      await root.query(`GRANT SELECT ON \`${B}\`.\`ai_spend\` TO '${RO.user}'@'localhost'`);
      await root.query(`GRANT SELECT ON \`${B}\`.\`ai_calls\` TO '${RO.user}'@'localhost'`);
      await root.query(`GRANT SELECT ON \`${B}\`.\`ai_spend\` TO '${VIEW_ONLY.user}'@'localhost'`);
      const READ = 'SELECT model, SUM(cost_cents) FROM ai_spend GROUP BY model';
      expect([await as(RO, READ), await as(VIEW_ONLY, READ)]).toEqual(['answered', 'answered']);
      expect(await as(VIEW_ONLY, 'SELECT id FROM ai_calls')).toBe('ER_TABLEACCESS_DENIED_ERROR');
      const r = child(B, '--apply');
      expect(r.status).toBe(0);
      expect(r.last).toMatch(/^GO — applied and verified: \d+ statements? \(/);
      expect(await security(B)).toEqual(['INVOKER']);
      expect(await as(RO, READ)).toBe('answered');
      expect(await as(VIEW_ONLY, READ)).toBe('ER_VIEW_INVALID');
    });
  });
});
