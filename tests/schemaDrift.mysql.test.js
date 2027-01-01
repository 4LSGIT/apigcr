// tests/schemaDrift.mysql.test.js
//
/**
 * services/platform/schemaDrift.js on a REAL MySQL (tenancy PC2.5): its own
 * statements against schemas built from the committed dump — tenant 1's the
 * way tenant 1 is (the dump as it stands, `test` table and tenant-1 trigger
 * included), every other tenant's the way provisioning builds one (the real
 * buildTemplate()). The rules without a database:
 * tests/schemaDrift.rules.test.js.
 *
 * WHAT ONLY AN ENGINE CAN SHOW
 *   - how the server itself describes a schema: two schemas built from the
 *     same statements compare with NO finding — defaults, generation
 *     expressions, CHECK clauses, index parts, view text and trigger bodies
 *     all read back the same — and tenant 1's schema compares equal to a
 *     template-built one once the template's own differences are taken out;
 *   - what an account sees: the same snapshot through an account granted the
 *     way provisioning grants a tenant's app account as through root, and a
 *     refusal (never "no triggers") for one that lacks TRIGGER / SHOW VIEW;
 *   - one real change at a time, each giving exactly its finding: a table, a
 *     column, a wider column, a default, a dropped index, a trigger body, a
 *     view, a comment, a custom column with and without its field definition,
 *     a foreign key rule, a CHECK; and what is NOT a finding: counters that
 *     moved, an object re-created under another DEFINER;
 *   - the command (`scripts/tenants.js drift`) end to end over a registry
 *     made by the real registry script;
 *   - the Tenants page's service through the pool a tenant really has
 *     (lib/dbPoolFactory.js buildMain): the list sends no schema statement, a
 *     stalled tenant holds ONE statement however many details ask and each is
 *     answered when the SERVER ends it;
 *   - the daily watch: its turn and its state row as the engine judges them,
 *     and the alert rows the real lib/alerting.js writes (one per tenant and
 *     day).
 *
 * ── GATED ON YC_TEN_DRIFT_MYSQL_URL — SKIPPED OTHERWISE ────────────────────
 *   YC_TEN_DRIFT_MYSQL_URL=mysql://root@127.0.0.1:3379/ten_drift_master_test \
 *     npx jest tests/schemaDrift.mysql.test.js --runInBand
 * The URL is judged by tests/helpers/twinUrl.js (an explicit port that is not
 * the production one, a database ending in _test): on a dev machine the
 * default MySQL port on 127.0.0.1 is production. Scratch server: MySQL 8.4,
 * root. This twin LOADS THE WHOLE DUMP: give it a database prefix of its own
 * and share it with no other twin. No server global is changed
 * (partial_revokes is read at the start and at the end and must not move).
 *
 * Created and dropped by the suite, all named from the URL's database
 * (`<p>_master_test` → prefix `<p>`): the registry (the URL's), `<p>_src_test`
 * (tenant 1), `<p>_a_test` (tenant 2, active), `<p>_b_test` (tenant 3,
 * suspended), `<p>_c_test` (one test's own small schema), the accounts
 * `<p>_app`, `<p>_blind`, `<p>_viarole`, `<p>_viaschema`, `<p>_setrole`,
 * `<p>_tbl` and `<p>_mixed` at localhost, with made-up passwords, and the roles `<p>_r_all`
 * and `<p>_r_schema`.
 *
 * The tests run in order and share state.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEN_DRIFT_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEN_DRIFT_MYSQL_URL) {
  console.warn(`[schemaDrift.mysql] YC_TEN_DRIFT_MYSQL_URL refused (${TWIN.reason}) — suite skipped`);
}
const gated = TWIN.ok ? describe : describe.skip;

// tenant 1's own pools are never built here (their env would dial the developer's proxy)
jest.mock('../startup/db', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReadonly', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReport', () => { throw new Error('not in this suite'); });

jest.setTimeout(180000);

gated('schema drift on a real engine', () => {
  const mysql = require('mysql2/promise');
  const master = require('../scripts/ycMasterCreate');
  const template = require('../services/platform/schemaTemplate');
  const drift = require('../services/platform/schemaDrift');
  const overview = require('../services/platform/tenantOverview');
  const reconciler = require('../services/fieldDefReconciler');
  const cli = require('../scripts/tenants');
  // jest runs this callback even when the suite is skipped (to collect the
  // tests): nothing here may read the vetted config unless there is one.
  const CONFIG = TWIN.ok ? TWIN.config : { host: null, port: null, user: null, password: null, database: 'skipped_master_test' };
  const MASTER = CONFIG.database;
  const P = MASTER.replace(/_master_test$/, '').replace(/_test$/, '');
  const db = (x) => `${P}_${x}_test`;
  const SRC = db('src'); const A = db('a'); const B = db('b');
  const C = db('c');
  const ALL_DBS = [MASTER, SRC, A, B, C];
  const APP = { user: `${P}_app`, password: 'drift-Twin-App-Value-0001' };       // made up: this suite creates and drops the account
  const BLIND = { user: `${P}_blind`, password: 'drift-Twin-Blind-Value-0002' };
  // the account shapes of the "who sees triggers" test; one made-up password for the five
  const SHAPES = ['viarole', 'viaschema', 'setrole', 'tbl', 'mixed'].map((x) => `${P}_${x}`);
  const SHAPE_PASSWORD = 'drift-Twin-Shape-Value-0003';
  const ROLES = [`${P}_r_all`, `${P}_r_schema`];
  const dropShapes = async () => {
    for (const u of SHAPES) await root.query(`DROP USER IF EXISTS '${u}'@'localhost'`);
    for (const r of ROLES) await root.query(`DROP ROLE IF EXISTS '${r}'`);
  };
  const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
  const server = { host: CONFIG.host, port: CONFIG.port, user: CONFIG.user, password: CONFIG.password, timezone: 'Z' };
  const NOW = Date.parse('2026-12-29T12:00:00.000Z');
  // the custom columns the committed dump carries (tenant 1's own fields): a template-built schema does not get them
  const DUMP_CUSTOM = [['case', 'cases', 'cf_clio_matter'], ['case', 'cases', 'cf_court'], ['case', 'cases', 'cf_intake_channel'], ['contact', 'contacts', 'cf_clio_id']];
  let root; let masterPool; let revokesBefore;
  const pools = [];
  const rows = async (sql, params) => (await root.query(sql, params))[0];
  const pool = (o) => { const p = mysql.createPool({ ...server, connectionLimit: 3, ...o }); pools.push(p); return p; };
  const read = (schema) => drift.read(root, schema);
  const compare = async (ref = SRC, ten = A) => { const r = await read(ref); const t = await read(ten); return drift.diff(r.snap, t.snap, { refCustom: r.custom, tenantCustom: t.custom }); };
  const inSchema = async (schema, statements) => {
    await root.query(`USE \`${schema}\``);
    try { for (const s of statements) await root.query(s); } finally { await root.query('SET SESSION sql_mode = DEFAULT, foreign_key_checks = 1'); }
  };
  // one change on tenant 2's schema, what the comparison then says, and the change undone
  const changed = async (make, undo, schema = A) => {
    await inSchema(schema, [].concat(make));
    try { return await compare(); } finally { await inSchema(schema, [].concat(undo)); }
  };

  // the command: `lines` is what it writes to the output, `err` what it writes to the error stream
  const run = async (argv) => {
    const lines = [];
    const err = [];
    const r = await cli.main([...argv, '--master', MASTER], { conn: root, log: (l) => lines.push(String(l)), errLog: (l) => err.push(String(l)), env: {} });
    return { r, lines, err, text: [...lines, ...err].join('\n') };
  };

  beforeAll(async () => {
    root = await mysql.createConnection(server);
    revokesBefore = (await rows('SELECT @@GLOBAL.partial_revokes AS v'))[0].v;
    for (const d of ALL_DBS) await root.query(`DROP DATABASE IF EXISTS \`${d}\``);
    for (const a of [APP, BLIND]) await root.query(`DROP USER IF EXISTS '${a.user}'@'localhost'`);
    await dropShapes();
    for (const d of [SRC, A, B]) await root.query(`CREATE DATABASE \`${d}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    await inSchema(SRC, template.splitSql(DUMP));                                 // tenant 1: the dump as it stands
    const built = template.buildTemplate(DUMP);
    for (const d of [A, B]) await inSchema(d, built.statements.map((s) => s.sql));   // any other tenant: what provisioning runs
    // tenant 1 the way tenant 1 IS: where the committed dump does not say a view's SQL SECURITY or an AUTO_INCREMENT
    // column's comment (schemaTemplate.js `restored`; nothing once the dump says both), a plain load of it loses them
    const stated = new Map(built.statements.map((s) => [`${s.kind} ${s.name}${s.kind === 'alter' && /\n {2}MODIFY /.test(s.sql) ? ' modify' : ''}`, s.sql]));
    await inSchema(SRC, [
      ...built.restored.views.flatMap((v) => [`DROP VIEW \`${v}\``, stated.get(`view ${v}`)]),
      ...built.restored.comments.map((c) => stated.get(`alter ${c.table} modify`)),
    ]);
    await root.query(`INSERT INTO \`${SRC}\`.\`hosts\` (id, hostname, role, is_primary, status) VALUES (1, 'one.platform.example.test', 'app', 1, 'active')`);
    await root.query(`INSERT INTO \`${SRC}\`.\`app_settings\` (\`key\`, \`value\`, is_secret, is_editable) VALUES ('app_url', 'https://one.platform.example.test', 0, 0)`);
    const made = await master.run(root, { apply: true, masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: 'platform.example.test', log: () => {} });
    if (!made.ok) throw new Error('the registry was not created');
    await root.query(`INSERT INTO \`${MASTER}\`.tenants (id, slug, db_name, status) VALUES (2, 'acme', ?, 'active'), (3, 'birch', ?, 'suspended'), (4, 'elm', ?, 'provisioning')`, [A, B, db('never_made')]);
    masterPool = pool({ database: MASTER, connectionLimit: 2 });
    // the accounts: one granted the way provisioning grants a tenant's app account (the schema's name as THIS server
    // reads it in a GRANT), one that can read rows and nothing else
    const naming = await master.grantNaming({ query: (sql) => root.query(sql) });
    for (const a of [APP, BLIND]) await root.query(`CREATE USER '${a.user}'@'localhost' IDENTIFIED BY '${a.password}'`);
    await root.query(`GRANT ALL PRIVILEGES ON ${master.grantDb(A, naming.literal)}.* TO '${APP.user}'@'localhost' WITH GRANT OPTION`);
    await root.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${master.grantDb(A, naming.literal)}.* TO '${BLIND.user}'@'localhost'`);
  });

  afterAll(async () => {
    for (const p of pools) await p.end().catch(() => {});
    if (!root) return;
    for (const d of ALL_DBS) await root.query(`DROP DATABASE IF EXISTS \`${d}\``).catch(() => {});
    for (const a of [APP, BLIND]) await root.query(`DROP USER IF EXISTS '${a.user}'@'localhost'`).catch(() => {});
    await dropShapes().catch(() => {});
    const after = (await rows('SELECT @@GLOBAL.partial_revokes AS v'))[0].v;
    await root.end();
    expect(after).toBe(revokesBefore);
  });

  // ── two healthy schemas ────────────────────────────────────────────────────

  test('two schemas built from the real template compare with NO finding, and hold none of tenant 1\'s custom columns', async () => {
    expect(await compare(A, B)).toEqual([]);
    const cf = (schema) => rows("SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('cases', 'contacts') AND COLUMN_NAME LIKE 'cf\\_%' ORDER BY 1", [schema]);
    expect((await cf(SRC)).map((r) => r.c)).toEqual(DUMP_CUSTOM.map(([, t, c]) => `${t}.${c}`));   // the dump has them
    expect(await cf(A)).toEqual([]);
    expect(await cf(B)).toEqual([]);
    // the snapshot is not empty-handed: it read what the template built
    const snap = (await read(A)).snap;
    const built = template.buildTemplate(DUMP);
    expect(built.customColumns).toBe(DUMP_CUSTOM.length);
    expect([Object.keys(snap.tables).length, Object.keys(snap.triggers).length, Object.keys(snap.views).length]).toEqual([built.counts.tables, built.counts.triggers, built.counts.views]);
    expect(Object.values(snap.checks).reduce((n, x) => n + Object.keys(x).length, 0)).toBeGreaterThan(0);
    expect(Object.values(snap.fks).reduce((n, x) => n + Object.keys(x).length, 0)).toBeGreaterThan(10);
    expect(Object.values(snap.columns).some((cols) => Object.values(cols).some((c) => c.expr !== ''))).toBe(true);
    expect(JSON.stringify(snap)).not.toContain(A);
  });

  test('tenant 1 as it really is — its fields defined — against a new tenant with NO field of its own: NO finding at all (the `test` table, the rewritten contacts trigger, counters, tenant 1\'s custom columns)', async () => {
    // before tenant 1's fields are defined its custom columns are unaccounted for, on tenant 1, and that is all
    expect(await compare(SRC, A)).toEqual(DUMP_CUSTOM.map(([, t, c]) => ({ class: 'orphan_custom', object: `${t}.${c}`, detail: 'on tenant 1: no active field definition accounts for this column' })));
    await root.query(`INSERT INTO \`${SRC}\`.field_defs (id, entity, field_key, label, field_type) VALUES ?`, [DUMP_CUSTOM.map(([entity, , key], i) => [i + 1, entity, key, key, 'text'])]);
    expect((await rows(`SELECT COUNT(*) AS n FROM \`${A}\`.field_defs`))[0].n).toBe(0);
    expect(await compare(SRC, A)).toEqual([]);
    expect(await compare(SRC, B)).toEqual([]);
    expect(drift.summary(await compare(SRC, A))).toEqual({ byClass: {}, behind: 0, ahead: 0, comments: 0, orphans: 0, total: 0 });
    // tenant 1's schema really is different underneath: the left-out table and tenant 1's words in the trigger
    const src = (await read(SRC)).snap; const a = (await read(A)).snap;
    expect([template.LEFT_OUT_TABLE in src.tables, template.LEFT_OUT_TABLE in a.tables]).toEqual([true, false]);
    expect(src.triggers[template.TRIGGER_FIX.trigger].body).not.toBe(a.triggers[template.TRIGGER_FIX.trigger].body);
    expect(template.tenantTriggerText(src.triggers[template.TRIGGER_FIX.trigger].body)).toBe(a.triggers[template.TRIGGER_FIX.trigger].body);
  });

  test('a tenant built BEFORE the template left them out holds tenant 1\'s custom columns with no field: reported, and gone at its first reconcile', async () => {
    const asBuiltThen = reconciler.planFor(DUMP_CUSTOM.map(([entity, , field_key]) => ({ entity, field_key, field_type: 'text', indexed: 0 })), [], []).steps;
    expect(asBuiltThen.map((s) => s.action)).toEqual(DUMP_CUSTOM.map(() => 'add_column'));
    await inSchema(B, asBuiltThen.map((s) => s.sql));
    const found = await compare(SRC, B);
    expect(found.map((f) => [f.class, f.object, f.detail.split(':')[0]])).toEqual(DUMP_CUSTOM.map(([, t, c]) => ['orphan_custom', `${t}.${c}`, 'on this tenant']));
    expect(drift.summary(found)).toMatchObject({ behind: 0, ahead: 0, orphans: DUMP_CUSTOM.length });
    const [defs] = await root.query(`SELECT entity, field_key, field_type, indexed FROM \`${B}\`.field_defs WHERE active = 1`);
    const [columns] = await root.query("SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, COLLATION_NAME, EXTRA, GENERATION_EXPRESSION FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('cases', 'contacts') AND COLUMN_NAME LIKE 'cf\\_%'", [B]);
    const plan = reconciler.planFor(defs, columns, []);
    expect(plan.steps.map((s) => s.action)).toEqual(DUMP_CUSTOM.map(() => 'drop_column'));
    await inSchema(B, plan.steps.map((s) => s.sql));
    expect(await compare(SRC, B)).toEqual([]);
  });

  // ── what an account sees ───────────────────────────────────────────────────

  test('through a pool, as root and as an account granted the way provisioning grants a tenant\'s app account: the same snapshot, no finding', async () => {
    const ref = await drift.read(pool({ database: SRC }));
    const asRoot = await drift.read(pool({ database: A }));
    const asApp = await drift.read(pool({ database: A, user: APP.user, password: APP.password }));
    expect(asApp).toEqual(asRoot);
    expect(asRoot).toEqual(await read(A));                             // and the bound-name statements read the same as DATABASE()
    expect(drift.diff(ref.snap, asApp.snap, { refCustom: ref.custom, tenantCustom: asApp.custom })).toEqual([]);
    expect(Object.keys(asApp.snap.triggers).length).toBeGreaterThan(5);
    expect(Object.values(asApp.snap.views)[0].definition.length).toBeGreaterThan(100);
  });

  test('an account without TRIGGER and SHOW VIEW is REFUSED: the server would have shown it no trigger and an empty view', async () => {
    const blind = pool({ database: A, user: BLIND.user, password: BLIND.password });
    const [t] = await blind.query(drift.OWN_SQL.triggers);
    const [v] = await blind.query(drift.OWN_SQL.views);
    // what "nothing there" would have been read from: no trigger, and every view of the schema with an empty text
    expect(v.length).toBe(template.buildTemplate(DUMP).counts.views);
    expect(v.length).toBeGreaterThan(0);
    expect([t.length, v.map((x) => String(x.definition))]).toEqual([0, v.map(() => '')]);
    await expect(drift.read(blind)).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason: 'triggers' });
    await expect(drift.check(pool({ database: SRC }), blind)).rejects.toMatchObject({ code: 'DRIFT_BLIND', side: 'tenant' });
    // SHOW VIEW alone is missing: still refused, by the view's empty text
    await root.query(`GRANT TRIGGER ON ${master.grantDb(A, (await master.grantNaming({ query: (sql) => root.query(sql) })).literal)}.* TO '${BLIND.user}'@'localhost'`);
    const half = pool({ database: A, user: BLIND.user, password: BLIND.password });
    await expect(drift.read(half)).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason: 'views' });
  });

  test('who sees triggers is judged by what the session holds, a role included: no account that sees is refused and none that is blind is believed', async () => {
    const G = master.grantDb(A, (await master.grantNaming({ query: (sql) => root.query(sql) })).literal);
    const [VIAROLE, VIASCHEMA, SETROLE, TBL, MIXED] = SHAPES;
    const [R_ALL, R_SCHEMA] = ROLES;
    const asRoot = await read(A);
    const total = Object.keys(asRoot.snap.triggers).length;
    expect(total).toBeGreaterThan(5);
    // what information_schema's privilege tables say this session's account holds, by the account's own name
    const listed = async (q, user) => (await q.query(
      `SELECT PRIVILEGE_TYPE AS p FROM information_schema.USER_PRIVILEGES WHERE GRANTEE = ? AND PRIVILEGE_TYPE = 'TRIGGER'
       UNION ALL SELECT PRIVILEGE_TYPE FROM information_schema.SCHEMA_PRIVILEGES WHERE GRANTEE = ? AND PRIVILEGE_TYPE = 'TRIGGER'`,
      [`'${user}'@'localhost'`, `'${user}'@'localhost'`]))[0].length;
    const lines = async (q) => (await q.query('SHOW GRANTS'))[0].map((r) => String(Object.values(r)[0]));
    const seen = async (q) => (await q.query(drift.OWN_SQL.triggers))[0].length;
    try {
      for (const r of ROLES) await root.query(`CREATE ROLE '${r}'`);
      await root.query(`GRANT ALL PRIVILEGES ON *.* TO '${R_ALL}'`);
      await root.query(`GRANT ALL PRIVILEGES ON ${G}.* TO '${R_SCHEMA}'`);
      for (const u of SHAPES) await root.query(`CREATE USER '${u}'@'localhost' IDENTIFIED BY '${SHAPE_PASSWORD}'`);
      // a managed server's root: everything through a role that is active at login, and nothing of its own
      await root.query(`GRANT '${R_ALL}' TO '${VIAROLE}'@'localhost'`);
      await root.query(`SET DEFAULT ROLE '${R_ALL}' TO '${VIAROLE}'@'localhost'`);
      await root.query(`GRANT '${R_SCHEMA}' TO '${VIASCHEMA}'@'localhost'`);
      await root.query(`SET DEFAULT ROLE ALL TO '${VIASCHEMA}'@'localhost'`);
      // the role granted and NOT active at login; rows of its own, so that it can connect
      await root.query(`GRANT SELECT ON ${G}.* TO '${SETROLE}'@'localhost'`);
      await root.query(`GRANT '${R_ALL}' TO '${SETROLE}'@'localhost'`);
      // TRIGGER table by table: one table of several that carry triggers
      await root.query(`GRANT SELECT, SHOW VIEW ON ${G}.* TO '${TBL}'@'localhost'`);
      await root.query(`GRANT TRIGGER ON \`${A}\`.\`contacts\` TO '${TBL}'@'localhost'`);

      for (const user of [VIAROLE, VIASCHEMA]) {
        const p = pool({ database: A, user, password: SHAPE_PASSWORD });
        expect([user, await listed(p, user), await seen(p)]).toEqual([user, 0, total]);   // the privilege tables list nothing, and it sees every trigger
        expect(await drift.read(p)).toEqual(asRoot);
      }
      // through the role on *.* the server writes the privileges out one by one, never the words ALL PRIVILEGES
      const viaRole = await lines(pool({ database: A, user: VIAROLE, password: SHAPE_PASSWORD }));
      expect(viaRole.some((l) => /^GRANT SELECT, .*\bTRIGGER\b.* ON \*\.\* TO /.test(l))).toBe(true);
      expect(viaRole.some((l) => l.startsWith(`GRANT \`${R_ALL}\`@\`%\` TO `))).toBe(true);
      expect(drift.triggerSight(viaRole, A, false)).toEqual({ sees: true, why: null });
      expect(drift.triggerSight(viaRole, A, true)).toEqual({ sees: true, why: null });      // and on a server that reads names as written
      // the operator's statements, on that account's connection, for a schema it names
      const named = pool({ user: VIAROLE, password: SHAPE_PASSWORD });
      expect(await drift.read(named, A)).toEqual(asRoot);

      // one session, before and after it takes the role up
      const conn = await mysql.createConnection({ ...server, database: A, user: SETROLE, password: SHAPE_PASSWORD });
      try {
        expect([(await conn.query('SELECT CURRENT_ROLE() AS r'))[0][0].r, await seen(conn)]).toEqual(['NONE', 0]);
        expect((await lines(conn)).some((l) => l.startsWith(`GRANT \`${R_ALL}\`@\`%\` TO `))).toBe(true);      // the role's name is there, what it holds is not
        await expect(drift.read(conn)).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason: 'triggers', message: expect.stringMatching(/no TRIGGER on/) });
        await conn.query(`SET ROLE '${R_ALL}'`);
        expect(await seen(conn)).toBe(total);
        expect(await drift.read(conn)).toEqual(asRoot);
        await conn.query('SET ROLE NONE');
        await expect(drift.read(conn)).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason: 'triggers' });
      } finally { await conn.end(); }

      // table by table: SOME triggers come back and nothing says the rest are hidden
      const tbl = pool({ database: A, user: TBL, password: SHAPE_PASSWORD });
      const some = await seen(tbl);
      expect(some).toBeGreaterThan(0);
      expect(some).toBeLessThan(total);
      expect((await tbl.query(drift.OWN_SQL.views))[0].every((v) => String(v.definition).length > 100)).toBe(true);
      await expect(drift.read(tbl)).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason: 'triggers', message: expect.stringMatching(/held on 1 table\(s\) only/) });
      await expect(drift.check(pool({ database: SRC }), tbl)).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason: 'triggers', side: 'tenant' });

      // the server goes by ONE fitting database-level grant, the most specific, never the union: rows on the exact
      // name hide TRIGGER on a wider pattern, and the table grant then shows that table's triggers alone
      expect(revokesBefore).toBe(0);                                                   // a pattern is a pattern only on such a server
      const escaped = A.replace(/_/g, '\\_');
      await root.query(`GRANT SELECT, SHOW VIEW ON \`${escaped}\`.* TO '${MIXED}'@'localhost'`);
      await root.query(`GRANT TRIGGER ON \`${escaped.slice(0, -1)}%\`.* TO '${MIXED}'@'localhost'`);
      const wide = pool({ database: A, user: MIXED, password: SHAPE_PASSWORD });
      expect(await seen(wide)).toBe(0);                                                // TRIGGER is "held" on a fitting name, and not one trigger shows
      await expect(drift.read(wide)).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason: 'triggers', message: expect.stringMatching(/1 of them without TRIGGER/) });
      await root.query(`GRANT TRIGGER ON \`${A}\`.\`contacts\` TO '${MIXED}'@'localhost'`);
      const mixed = pool({ database: A, user: MIXED, password: SHAPE_PASSWORD });
      expect(await seen(mixed)).toBe(some);                                            // the same few the table-by-table account sees
      await expect(drift.read(mixed)).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason: 'triggers' });
      await expect(drift.read(pool({ user: MIXED, password: SHAPE_PASSWORD }), A)).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason: 'triggers' });
      // every fitting grant with TRIGGER and the table grant gone: it sees them all and is read
      await root.query(`REVOKE TRIGGER ON \`${A}\`.\`contacts\` FROM '${MIXED}'@'localhost'`);
      await root.query(`GRANT TRIGGER ON \`${escaped}\`.* TO '${MIXED}'@'localhost'`);
      const both = pool({ database: A, user: MIXED, password: SHAPE_PASSWORD });
      expect(await seen(both)).toBe(total);
      expect(await drift.read(both)).toEqual(asRoot);

      // the two kinds of evidence against each other: grants that see, a contacts table, and no trigger back
      await root.query(`CREATE DATABASE \`${C}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
      await root.query(`CREATE TABLE \`${C}\`.\`field_defs\` LIKE \`${A}\`.\`field_defs\``);
      await root.query(`CREATE TABLE \`${C}\`.\`other\` (id INT PRIMARY KEY, n INT)`);
      expect(Object.keys((await read(C)).snap.triggers)).toEqual([]);                    // no contacts table: an empty schema is read as one
      await root.query(`CREATE TABLE \`${C}\`.\`contacts\` (contact_id INT PRIMARY KEY, n INT)`);
      await expect(read(C)).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason: 'triggers_none_seen' });
      await expect(drift.read(pool({ database: C }))).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason: 'triggers_none_seen' });
      await inSchema(C, ['CREATE TRIGGER drift_c_one BEFORE INSERT ON contacts FOR EACH ROW SET NEW.n = 1']);
      expect(Object.keys((await read(C)).snap.triggers)).toEqual(['drift_c_one']);
    } finally {
      await root.query(`DROP DATABASE IF EXISTS \`${C}\``);
      await dropShapes();
    }
  });

  // ── one change at a time ───────────────────────────────────────────────────

  test('a table, a column, a wider column, a default, a dropped index', async () => {
    expect(await changed('CREATE TABLE drift_extra (id INT PRIMARY KEY)', 'DROP TABLE drift_extra')).toEqual([{ class: 'extra_table', object: 'drift_extra', detail: 'this tenant has it, tenant 1 does not' }]);
    expect(await changed('ALTER TABLE log ADD COLUMN drift_note VARCHAR(20) NULL', 'ALTER TABLE log DROP COLUMN drift_note')).toEqual([{ class: 'extra_column', object: 'log.drift_note', detail: 'this tenant has it, tenant 1 does not' }]);
    const [[col]] = await root.query("SELECT COLUMN_TYPE AS type, COLUMN_COMMENT AS comment, IS_NULLABLE AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users' AND COLUMN_NAME = 'username'", [A]);
    expect(col.type).toMatch(/^varchar\(\d+\)$/);
    const was = `ALTER TABLE users MODIFY username ${col.type} ${col.n === 'YES' ? 'NULL' : 'NOT NULL'} COMMENT ${root.escape(col.comment)}`;
    expect(await changed(`ALTER TABLE users MODIFY username varchar(999) ${col.n === 'YES' ? 'NULL' : 'NOT NULL'} COMMENT ${root.escape(col.comment)}`, was)).toEqual([{ class: 'column_differs', object: 'users.username', detail: `type: ${col.type} → varchar(999)` }]);
    expect(await changed("ALTER TABLE field_defs ALTER COLUMN sort_order SET DEFAULT '7'", "ALTER TABLE field_defs ALTER COLUMN sort_order SET DEFAULT '0'")).toEqual([{ class: 'column_differs', object: 'field_defs.sort_order', detail: 'dflt: 0 → 7' }]);
    const [[ix]] = await root.query("SELECT TABLE_NAME AS t, INDEX_NAME AS i, COLUMN_NAME AS c FROM information_schema.STATISTICS s WHERE TABLE_SCHEMA = ? AND NON_UNIQUE = 1 AND INDEX_NAME LIKE 'idx%' AND SEQ_IN_INDEX = 1 AND SUB_PART IS NULL AND (SELECT COUNT(*) FROM information_schema.STATISTICS x WHERE x.TABLE_SCHEMA = s.TABLE_SCHEMA AND x.TABLE_NAME = s.TABLE_NAME AND x.INDEX_NAME = s.INDEX_NAME) = 1 AND NOT EXISTS (SELECT 1 FROM information_schema.KEY_COLUMN_USAGE k WHERE k.TABLE_SCHEMA = s.TABLE_SCHEMA AND k.TABLE_NAME = s.TABLE_NAME AND k.COLUMN_NAME = s.COLUMN_NAME AND k.REFERENCED_TABLE_NAME IS NOT NULL) ORDER BY t, i LIMIT 1", [A]);
    expect(await changed(`DROP INDEX \`${ix.i}\` ON \`${ix.t}\``, `CREATE INDEX \`${ix.i}\` ON \`${ix.t}\` (\`${ix.c}\`)`)).toEqual([{ class: 'missing_index', object: `${ix.t}.${ix.i}`, detail: 'tenant 1 has it, this tenant does not' }]);
    expect(await compare()).toEqual([]);
  });

  test('a migration applied to tenant 1 alone puts every other tenant BEHIND', async () => {
    const found = await changed('ALTER TABLE log ADD COLUMN drift_new_on_one INT NULL', 'ALTER TABLE log DROP COLUMN drift_new_on_one', SRC);
    expect(found).toEqual([{ class: 'missing_column', object: 'log.drift_new_on_one', detail: 'tenant 1 has it, this tenant does not' }]);
    expect(drift.summary(found)).toMatchObject({ behind: 1, ahead: 0 });
  });

  test('a trigger\'s body, a view, a column\'s comment, a foreign key\'s rule, a CHECK', async () => {
    const [[g]] = await root.query('SELECT TRIGGER_NAME AS g, EVENT_OBJECT_TABLE AS t, ACTION_TIMING AS timing, EVENT_MANIPULATION AS event, ACTION_STATEMENT AS body FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME <> ? ORDER BY TRIGGER_NAME LIMIT 1', [A, template.TRIGGER_FIX.trigger]);
    const create = (body) => `CREATE TRIGGER \`${g.g}\` ${g.timing} ${g.event} ON \`${g.t}\` FOR EACH ROW ${body}`;
    const other = await changed([`DROP TRIGGER \`${g.g}\``, create('BEGIN\n  SET @drift_twin = 1;\nEND')], [`DROP TRIGGER \`${g.g}\``, create(g.body)]);
    expect(other).toHaveLength(1);
    expect(other[0]).toMatchObject({ class: 'trigger_differs', object: `trigger.${g.g}` });
    expect(other[0].detail).toMatch(/^body differs \(tenant 1 [0-9a-f]{8}, this tenant [0-9a-f]{8}\)$/);
    expect(await changed(`DROP TRIGGER \`${g.g}\``, create(g.body))).toEqual([{ class: 'trigger_differs', object: `trigger.${g.g}`, detail: 'only on tenant 1' }]);

    const [[v]] = await root.query('SELECT TABLE_NAME AS v, VIEW_DEFINITION AS definition, SECURITY_TYPE AS security FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ? LIMIT 1', [A]);
    const view = await changed(`CREATE OR REPLACE SQL SECURITY ${v.security} VIEW \`${v.v}\` AS SELECT 1 AS one`, `CREATE OR REPLACE SQL SECURITY ${v.security} VIEW \`${v.v}\` AS ${v.definition}`);
    expect(v.security).toBe('INVOKER');                              // as provisioning builds it, and as tenant 1's is
    expect(view.map((f) => [f.class, f.object])).toEqual([['view_differs', `view.${v.v}`]]);

    expect(await changed("ALTER TABLE field_defs MODIFY label varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'Other words.'", 'ALTER TABLE field_defs MODIFY label varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL'))
      .toEqual([{ class: 'comment_differs', object: 'field_defs.label', detail: 'comment:  → Other words.' }]);

    const [[fk]] = await root.query('SELECT r.TABLE_NAME AS t, r.CONSTRAINT_NAME AS k, r.REFERENCED_TABLE_NAME AS rt, r.DELETE_RULE AS del, r.UPDATE_RULE AS upd, k.COLUMN_NAME AS c, k.REFERENCED_COLUMN_NAME AS rc FROM information_schema.REFERENTIAL_CONSTRAINTS r JOIN information_schema.KEY_COLUMN_USAGE k ON k.CONSTRAINT_SCHEMA = r.CONSTRAINT_SCHEMA AND k.CONSTRAINT_NAME = r.CONSTRAINT_NAME AND k.TABLE_NAME = r.TABLE_NAME WHERE r.CONSTRAINT_SCHEMA = ? AND r.DELETE_RULE = \'CASCADE\' AND (SELECT COUNT(*) FROM information_schema.KEY_COLUMN_USAGE x WHERE x.CONSTRAINT_SCHEMA = r.CONSTRAINT_SCHEMA AND x.CONSTRAINT_NAME = r.CONSTRAINT_NAME AND x.TABLE_NAME = r.TABLE_NAME) = 1 ORDER BY t, k LIMIT 1', [A]);
    const addFk = (del) => `ALTER TABLE \`${fk.t}\` ADD CONSTRAINT \`${fk.k}\` FOREIGN KEY (\`${fk.c}\`) REFERENCES \`${fk.rt}\` (\`${fk.rc}\`) ON DELETE ${del} ON UPDATE ${fk.upd}`;
    expect(await changed([`ALTER TABLE \`${fk.t}\` DROP FOREIGN KEY \`${fk.k}\``, addFk('RESTRICT')], [`ALTER TABLE \`${fk.t}\` DROP FOREIGN KEY \`${fk.k}\``, addFk('CASCADE')]))
      .toEqual([{ class: 'fk_differs', object: `${fk.t}.${fk.k}`, detail: 'onDelete: CASCADE → RESTRICT' }]);

    expect(await changed('ALTER TABLE field_defs ADD CONSTRAINT chk_drift_twin CHECK (sort_order > -9999)', 'ALTER TABLE field_defs DROP CHECK chk_drift_twin'))
      .toEqual([{ class: 'check_differs', object: 'field_defs.chk_drift_twin', detail: 'only on this tenant' }]);
    expect(await compare()).toEqual([]);
  });

  test('a custom column: with its field definition it is the tenant\'s own; without one it is reported, and so is its index; the definition, not the name, decides', async () => {
    const defs = [{ entity: 'case', field_key: 'cf_drift_court', field_type: 'text', indexed: 1 }];
    const plan = reconciler.planFor(defs, [], []).steps;                 // the column and the index exactly as the reconciler makes them
    expect(plan.map((s) => s.action)).toEqual(['add_column', 'create_index']);
    await inSchema(A, plan.map((s) => s.sql));
    const HERE = 'on this tenant: no active field definition accounts for this';
    const UNACCOUNTED = [{ class: 'orphan_custom', object: 'cases.cf_drift_court', detail: `${HERE} column` }, { class: 'orphan_custom', object: 'cases.idx_cf_drift_court', detail: `${HERE} index` }];
    try {
      expect(await compare()).toEqual(UNACCOUNTED);
      await root.query(`INSERT INTO \`${A}\`.field_defs (id, entity, field_key, label, field_type, indexed) VALUES (90, 'case', 'cf_drift_court', 'Court', 'text', 1)`);
      expect(await compare()).toEqual([]);
      expect((await drift.read(pool({ database: A }))).custom).toMatchObject({ columns: ['cases.cf_drift_court'], indexes: ['cases.idx_cf_drift_court'] });
      await root.query(`UPDATE \`${A}\`.field_defs SET indexed = 0 WHERE id = 90`);   // the field stays, its index is no longer asked for
      expect(await compare()).toEqual([UNACCOUNTED[1]]);
      await root.query(`UPDATE \`${A}\`.field_defs SET indexed = 1, active = 0 WHERE id = 90`);   // retired: the reconciler would drop both
      expect(await compare()).toEqual(UNACCOUNTED);
      expect((await drift.read(pool({ database: A }))).custom).toMatchObject({ columns: [], indexes: [] });   // a pool's own statement leaves a retired field out too
      // the same definition on TENANT 1 accounts for nothing on the tenant
      await root.query(`INSERT INTO \`${SRC}\`.field_defs (id, entity, field_key, label, field_type, indexed) VALUES (90, 'case', 'cf_drift_court', 'Court', 'text', 1)`);
      expect(await compare()).toEqual(UNACCOUNTED);
      // the command: a custom column no field accounts for is a NO-GO, with nothing behind and nothing ahead
      const cli1 = await run(['drift', '--only', 'acme']);
      expect(cli1.r).toEqual({ ok: false });
      expect(cli1.lines.filter((l) => /^ {2}/.test(l))).toEqual([
        '  tenant 2 (acme), active: 0 behind, 0 ahead, 2 custom column(s) no field accounts for, 0 comment(s) differ',
        '    orphan_custom (2)',
        `      cases.cf_drift_court — ${HERE} column`,
        `      cases.idx_cf_drift_court — ${HERE} index`,
      ]);
      expect(cli1.lines[cli1.lines.length - 1]).toBe(`\nNO-GO — acme: 0 behind, 0 ahead, 2 custom column(s) no field accounts for. Nothing was changed. Next: node scripts/tenants.js migrations --master ${MASTER}`);
    } finally {
      await root.query(`DELETE FROM \`${A}\`.field_defs WHERE id = 90`);
      await root.query(`DELETE FROM \`${SRC}\`.field_defs WHERE id = 90`);
      await inSchema(A, ['DROP INDEX `idx_cf_drift_court` ON `cases`', 'ALTER TABLE `cases` DROP COLUMN `cf_drift_court`']);
    }
    expect(await compare()).toEqual([]);
  });

  test('what is NOT a finding: counters that moved, and a trigger and a view re-created under another DEFINER', async () => {
    await root.query(`INSERT INTO \`${A}\`.app_settings (\`key\`, \`value\`, is_secret, is_editable) VALUES ('drift_twin_a', '1', 0, 0), ('drift_twin_b', '2', 0, 0)`);
    await root.query(`ALTER TABLE \`${A}\`.field_defs AUTO_INCREMENT = 5000`);
    const [[g]] = await root.query('SELECT TRIGGER_NAME AS g, EVENT_OBJECT_TABLE AS t, ACTION_TIMING AS timing, EVENT_MANIPULATION AS event, ACTION_STATEMENT AS body, DEFINER AS definer FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME <> ? ORDER BY TRIGGER_NAME LIMIT 1', [A, template.TRIGGER_FIX.trigger]);
    const [[v]] = await root.query('SELECT TABLE_NAME AS v, VIEW_DEFINITION AS definition, SECURITY_TYPE AS security FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ? LIMIT 1', [A]);
    await inSchema(A, [
      `DROP TRIGGER \`${g.g}\``,
      `CREATE DEFINER = '${APP.user}'@'localhost' TRIGGER \`${g.g}\` ${g.timing} ${g.event} ON \`${g.t}\` FOR EACH ROW ${g.body}`,
      `CREATE OR REPLACE DEFINER = '${APP.user}'@'localhost' SQL SECURITY ${v.security} VIEW \`${v.v}\` AS ${v.definition}`,
    ]);
    const [[now]] = await root.query('SELECT DEFINER AS definer FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME = ?', [A, g.g]);
    expect(now.definer).not.toBe(g.definer);
    expect(await compare()).toEqual([]);
  });

  // ── the command ────────────────────────────────────────────────────────────

  test('tenants.js drift: every active and suspended tenant against tenant 1 — GO in step, and tenant 1\'s schema is never named', async () => {
    const { r, lines, text } = await run(['drift']);
    expect(r).toEqual({ ok: true });
    expect(lines.filter((l) => /^ {2}tenant /.test(l))).toEqual(['  tenant 2 (acme), active: in step', '  tenant 3 (birch), suspended: in step']);
    expect(lines[lines.length - 1]).toBe(`\nGO — 2 tenant(s) in step with tenant 1. Next: node scripts/tenants.js migrations --master ${MASTER}`);
    expect(text).not.toContain(SRC);
    expect(text).not.toContain('elm');                                 // a tenant in provisioning is not walked
  });

  test('tenants.js drift: a tenant behind and ahead is a NO-GO with the findings by class; --only and --json; a comment alone is a GO with a note', async () => {
    await inSchema(SRC, ['ALTER TABLE log ADD COLUMN drift_cli_one INT NULL']);
    await inSchema(A, ['CREATE TABLE drift_cli_extra (id INT PRIMARY KEY)']);
    try {
      const all = await run(['drift']);
      expect(all.r).toEqual({ ok: false });
      expect(all.lines.filter((l) => /^ {2}/.test(l))).toEqual([
        '  tenant 2 (acme), active: 1 behind, 1 ahead, 0 custom column(s) no field accounts for, 0 comment(s) differ',
        '    extra_table (1)',
        '      drift_cli_extra — this tenant has it, tenant 1 does not',
        '    missing_column (1)',
        '      log.drift_cli_one — tenant 1 has it, this tenant does not',
        '  tenant 3 (birch), suspended: 1 behind, 0 ahead, 0 custom column(s) no field accounts for, 0 comment(s) differ',
        '    missing_column (1)',
        '      log.drift_cli_one — tenant 1 has it, this tenant does not',
      ]);
      expect(all.lines[all.lines.length - 1]).toBe(`\nNO-GO — acme: 1 behind, 1 ahead; birch: 1 behind, 0 ahead. Nothing was changed. Next: node scripts/tenants.js migrations --master ${MASTER}`);
      expect(all.text).not.toContain(SRC);

      const only = await run(['drift', '--only', 'birch']);
      expect(only.lines.filter((l) => /^ {2}tenant /.test(l))).toHaveLength(1);
      expect(only.lines[only.lines.length - 1]).toMatch(/^\nNO-GO — birch: 1 behind, 0 ahead\. /);
      for (const slug of ['nobody', '4lsg', 'elm']) {
        const none = await run(['drift', '--only', slug]);
        expect([slug, none.r.ok, none.lines.length]).toEqual([slug, false, 1]);
        expect(none.text).toContain(`--only ${slug} names no active or suspended tenant other than tenant 1`);
      }
      expect((await run(['drift', 'acme'])).text).toContain('drift takes no tenant');

      const json = await run(['drift', '--json', '--only', 'acme']);
      // the output is the document and nothing else; the heading and the verdict are on the error stream
      expect(json.lines).toHaveLength(1);
      expect(json.err).toEqual(['drift — read-only; every tenant\'s schema against tenant 1\'s, as the server describes them', `\nNO-GO — acme: 1 behind, 1 ahead. Nothing was changed. Next: node scripts/tenants.js migrations --master ${MASTER}`]);
      expect(json.r).toEqual({ ok: false });
      const doc = JSON.parse(json.lines[0]);
      expect(doc).toEqual({ reference: 'tenant 1', tenants: [{ id: 2, slug: 'acme', status: 'active', error: null, summary: { byClass: { extra_table: 1, missing_column: 1 }, behind: 1, ahead: 1, comments: 0, orphans: 0, total: 2 }, findings: [
        { class: 'extra_table', object: 'drift_cli_extra', detail: 'this tenant has it, tenant 1 does not' },
        { class: 'missing_column', object: 'log.drift_cli_one', detail: 'tenant 1 has it, this tenant does not' },
      ] }] });
      expect(json.text).not.toContain(SRC);
      // a refusal with --json leaves the output EMPTY, never half a document; and drift takes no --apply
      const refused = await run(['drift', '--json', '--only', 'nobody']);
      expect([refused.r.ok, refused.lines, refused.err.length]).toEqual([false, [], 1]);
      for (const argv of [['drift', '--apply'], ['drift', '--apply', '--only', 'acme'], ['drift', '--json', '--apply']]) {
        const applied = await run(argv);
        expect([argv.join(' '), applied.r.ok, applied.text]).toEqual([argv.join(' '), false, '\nNO-GO — drift only reads: it takes no --apply. Nothing was changed.']);
      }
    } finally {
      await inSchema(SRC, ['ALTER TABLE log DROP COLUMN drift_cli_one']);
      await inSchema(A, ['DROP TABLE drift_cli_extra']);
    }
    await inSchema(A, ["ALTER TABLE field_defs MODIFY label varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'Other words.'"]);
    try {
      const note = await run(['drift']);
      expect(note.r).toEqual({ ok: true });
      expect(note.lines[note.lines.length - 1]).toBe(`\nGO — 2 tenant(s) in step with tenant 1 (note: comments differ and nothing else — acme: 1). Next: node scripts/tenants.js migrations --master ${MASTER}`);
    } finally {
      await inSchema(A, ['ALTER TABLE field_defs MODIFY label varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL']);
    }
  });

  test('tenants.js drift: more than 50 findings are cut on the screen and whole in --json; a tenant whose schema is gone is a code, and a NO-GO', async () => {
    const names = Array.from({ length: 60 }, (_, i) => `drift_many_${String(i).padStart(2, '0')}`);
    await inSchema(A, names.map((n) => `CREATE TABLE ${n} (id INT PRIMARY KEY)`));
    try {
      const cut = await run(['drift', '--only', 'acme']);
      expect(cut.lines.filter((l) => /^ {6}drift_many_/.test(l))).toHaveLength(50);
      expect(cut.lines).toContain('    … and 10 more (--json prints every one)');
      expect(cut.r).toEqual({ ok: false });                           // ahead alone is not in step
      expect(cut.lines[cut.lines.length - 1]).toMatch(/^\nNO-GO — acme: 0 behind, 60 ahead\. /);
      const json = await run(['drift', '--only', 'acme', '--json']);
      expect(json.lines).toHaveLength(1);
      expect(JSON.parse(json.lines[0]).tenants[0].findings).toHaveLength(60);
    } finally { await inSchema(A, names.map((n) => `DROP TABLE ${n}`)); }
    await root.query(`UPDATE \`${MASTER}\`.tenants SET db_name = ? WHERE id = 3`, [db('gone')]);
    try {
      const gone = await run(['drift']);
      expect(gone.r).toEqual({ ok: false });
      expect(gone.lines).toContain('  tenant 3 (birch), suspended: could not be read (ER_BAD_DB_ERROR)');
      expect(gone.lines[gone.lines.length - 1]).toMatch(/^\nNO-GO — birch: could not be read \(/);
      expect(gone.text).not.toContain(db('gone'));
    } finally { await root.query(`UPDATE \`${MASTER}\`.tenants SET db_name = ? WHERE id = 3`, [B]); }
    await root.query(`UPDATE \`${MASTER}\`.tenants SET db_name = ? WHERE id = 1`, [db('gone_one')]);
    try {
      const blindRef = await run(['drift']);
      expect(blindRef.r).toEqual({ ok: false });
      expect(blindRef.lines).toEqual([`\nNO-GO — tenant 1's schema could not be read (ER_BAD_DB_ERROR). Nothing was changed.`]);
    } finally { await root.query(`UPDATE \`${MASTER}\`.tenants SET db_name = ? WHERE id = 1`, [SRC]); }
  });

  // ── the Tenants page's service, through the pool a tenant really has ───────

  test('the overview through the PRODUCTION pool: the list sends no schema statement; the detail compares, and keeps it', async () => {
    const factory = require('../lib/dbPoolFactory');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const one = factory.buildMain({ target: { config: { host: CONFIG.host, port: CONFIG.port } }, user: CONFIG.user, password: CONFIG.password, database: SRC, tag: ' drift-twin-1' });
    const two = factory.buildMain({ target: { config: { host: CONFIG.host, port: CONFIG.port } }, user: APP.user, password: APP.password, database: A, tag: ' drift-twin-2' });
    pools.push(one, two);
    const sent = [];
    const OURS = new Set([...Object.values(drift.OWN_SQL), drift.DEFS_SQL]);         // the heartbeat goes through the same pool
    const spied = (p, id) => ({ query: (arg) => { if (OURS.has(arg && arg.sql)) sent.push(id); return p.query(arg); } });
    const handles = { 1: spied(one, 1), 2: spied(two, 2) };
    const mk = () => overview.create({ masterPool, tenantPoolFor: (row) => handles[row.id], now: () => NOW, registryHealth: () => ({ enabled: true }), implicitId: 1 });
    overview._test({ resetDrift: true });
    try {
      const o = await mk().overview();
      expect(o.tenants.map((t) => [t.slug, t.drift])).toEqual([['4lsg', null], ['acme', null], ['birch', null], ['elm', null]]);
      expect(sent).toEqual([]);
      await inSchema(SRC, ['ALTER TABLE log ADD COLUMN drift_page_one INT NULL']);
      const d = (await mk().detail('acme')).tenant.drift;
      expect(d).toEqual({ behind: 1, ahead: 0, comments: 0, orphans: 0, checkedAt: '2026-12-29T12:00:00.000Z', error: null, total: 1, findings: [{ class: 'missing_column', object: 'log.drift_page_one', detail: 'tenant 1 has it, this tenant does not' }] });
      expect([sent.filter((x) => x === 1).length, sent.filter((x) => x === 2).length]).toEqual([11, 11]);
      const again = await mk().overview();
      expect(again.tenants[1].drift).toEqual({ behind: 1, ahead: 0, comments: 0, orphans: 0, checkedAt: '2026-12-29T12:00:00.000Z', error: null });
      expect(sent).toHaveLength(22);
      await inSchema(SRC, ['ALTER TABLE log DROP COLUMN drift_page_one']);
      expect((await mk().detail('acme')).tenant.drift.behind).toBe(1);                    // what is kept, for ten minutes
      expect((await mk().detail('acme', { fresh: true })).tenant.drift).toMatchObject({ behind: 0, total: 0, findings: [] });
      expect((await mk().detail('birch')).tenant.drift).toBeNull();                      // suspended: not asked
    } finally {
      await root.query(`ALTER TABLE \`${SRC}\`.log DROP COLUMN drift_page_one`).catch(() => {});
      warn.mockRestore();
    }
  });

  test('a stalled tenant through the PRODUCTION pool: five details leave ONE statement of ours on the server, each is answered when the server ends it, nothing is kept, nothing is left', async () => {
    const factory = require('../lib/dbPoolFactory');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const one = factory.buildMain({ target: { config: { host: CONFIG.host, port: CONFIG.port } }, user: CONFIG.user, password: CONFIG.password, database: SRC, tag: ' drift-twin-3' });
    const two = factory.buildMain({ target: { config: { host: CONFIG.host, port: CONFIG.port } }, user: APP.user, password: APP.password, database: A, tag: ' drift-twin-4' });
    pools.push(one, two);
    const mk = () => overview.create({ masterPool, tenantPoolFor: (row) => (row.id === 1 ? one : two), now: () => NOW, registryHealth: () => ({ enabled: true }), implicitId: 1 });
    const ours = async () => (await rows("SELECT id FROM information_schema.processlist WHERE db = ? AND info LIKE '%field_defs%' AND id <> CONNECTION_ID()", [A])).length;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const locker = await mysql.createConnection(server);
    overview._test({ resetDrift: true });
    try {
      expect((await mk().detail('acme', { fresh: true })).tenant.drift.error).toBeNull();   // the pools work
      await locker.query(`LOCK TABLES \`${A}\`.\`field_defs\` WRITE`);
      const runs = [];
      for (let i = 0; i < 5; i += 1) {
        const started = Date.now();
        runs.push(mk().detail('acme', { fresh: true }).then((dt) => ({ drift: dt.tenant.drift, took: Date.now() - started })));
        await sleep(100);
      }
      await sleep(600);
      expect(await ours()).toBe(1);                                     // five requests, one statement
      const done = await Promise.all(runs);
      for (const { drift: d, took } of done) {
        expect(d).toMatchObject({ error: 'DRIFT_TIMEOUT', side: 'tenant', behind: null, findings: [] });
        expect(took).toBeLessThan(drift.STATEMENT_MS + 500);            // the SERVER ended it (3 s), before the driver's own limit
      }
      expect(await ours()).toBe(0);                                     // nothing was sent a second time
      expect((await mk().overview()).tenants[1].drift).toBeNull();      // a failure is not kept
    } finally {
      await locker.query('UNLOCK TABLES').catch(() => {});
      await locker.end().catch(() => {});
      warn.mockRestore();
    }
    expect((await mk().detail('acme', { fresh: true })).tenant.drift).toMatchObject({ error: null, behind: 0 });   // and the pool is whole again
  });

  // ── the daily watch ────────────────────────────────────────────────────────

  test('the watch on a real engine: a lease and then the day\'s stamp in its state row, one alert row per subject and day from the real lib/alerting.js, a warning then an error — for a tenant behind and for one that cannot be read', async () => {
    const watch = require('../services/platform/schemaDriftWatch');
    const one = pool({ database: SRC });
    const two = pool({ database: A, user: APP.user, password: APP.password });
    const blind = pool({ database: A, user: BLIND.user, password: BLIND.password });   // TRIGGER by now, no SHOW VIEW
    const tenants = [{ id: 2, slug: 'acme' }];
    const state = async () => JSON.parse((await rows(`SELECT \`value\` FROM \`${SRC}\`.app_settings WHERE \`key\` = ?`, [watch.STATE_KEY]))[0].value);
    const setState = (o) => root.query(`UPDATE \`${SRC}\`.app_settings SET \`value\` = ? WHERE \`key\` = ?`, [JSON.stringify(o), watch.STATE_KEY]);
    const alerts = () => rows(`SELECT source, kind, group_key, severity, title, message, dedup_key FROM \`${SRC}\`.system_alerts WHERE kind LIKE 'schema_drift%' ORDER BY id`);
    const DAY = 24 * 60 * 60 * 1000;
    const iso = (ms) => new Date(ms).toISOString();
    const RAN = { ran: true, checked: 0, behind: 0, raised: 0, unread: 0, skipped: 0 };
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    await inSchema(SRC, ['ALTER TABLE log ADD COLUMN drift_watch_one INT NULL']);
    try {
      expect(await watch.run({ reference: one, sink: one }, { tenants, poolFor: () => two, now: NOW })).toEqual({ ...RAN, checked: 1, behind: 1, raised: 1 });
      expect(await state()).toEqual({ at: '2026-12-29T12:00:00.000Z', behind: { 2: { since: '2026-12-29' } }, unread: {}, next: null });   // finished: stamped, the lease given back
      expect(await watch.run({ reference: one, sink: one }, { tenants, poolFor: () => two, now: NOW + DAY - 1000 })).toMatchObject({ ran: false, reason: 'not_due' });
      // two instances at the same minute of the next day: one compares
      const both = await Promise.all([watch.run({ reference: one, sink: one }, { tenants, poolFor: () => two, now: NOW + DAY }), watch.run({ reference: one, sink: one }, { tenants, poolFor: () => two, now: NOW + DAY + 7 })]);
      expect(both.map((r) => r.ran).sort()).toEqual([false, true]);
      // the same day again, the stamp damaged by hand: due, compared — and the day's row is not written twice
      await root.query(`UPDATE \`${SRC}\`.app_settings SET \`value\` = JSON_SET(\`value\`, '$.at', 'damaged') WHERE \`key\` = ?`, [watch.STATE_KEY]);
      expect(await watch.run({ reference: one, sink: one }, { tenants, poolFor: () => two, now: NOW + DAY + 60000 })).toEqual({ ...RAN, checked: 1, behind: 1, raised: 0 });
      let got = await alerts();
      expect(got.map((a) => [a.source, a.kind, a.group_key, a.severity, a.dedup_key])).toEqual([
        ['app', 'schema_drift', 'schema_drift:2', 'warning', 'schema_drift:2:2026-12-29'],
        ['app', 'schema_drift', 'schema_drift:2', 'error', 'schema_drift:2:2026-12-30'],
      ]);
      expect(got[1].title).toBe("Tenant acme's schema is behind tenant 1's (1 difference)");
      expect(got[1].message.split('\n').slice(0, 2)).toEqual(["acme: 1 behind, 0 ahead of tenant 1's schema.", 'missing_column log.drift_watch_one.']);

      // a run that died holds a lease and stamped nothing: inside the half hour nobody compares, after it the check runs the same day
      const T3 = NOW + 2 * DAY + 60000;
      await setState({ ...(await state()), at: iso(NOW), lease: iso(T3 - watch.LEASE_MS + 1000) });
      expect(await watch.run({ reference: one, sink: one }, { tenants, poolFor: () => blind, now: T3 })).toMatchObject({ ran: false, reason: 'not_due' });
      await setState({ ...(await state()), lease: iso(T3 - watch.LEASE_MS) });
      // …and this time the tenant's account cannot see its views: nothing is concluded, what was known stays, and it is an ERROR at once
      expect(await watch.run({ reference: one, sink: one }, { tenants, poolFor: () => blind, now: T3 })).toEqual({ ...RAN, unread: 1, raised: 1 });
      expect(await state()).toEqual({ at: iso(T3), behind: { 2: { since: '2026-12-29' } }, unread: { 2: { since: '2026-12-31' } }, next: null });
      got = await alerts();
      expect(got.slice(2).map((a) => [a.kind, a.group_key, a.severity, a.dedup_key, a.message])).toEqual([
        ['schema_drift_unread', 'schema_drift:unread:2', 'error', 'schema_drift:unread:2:2026-12-31', 'DRIFT_BLIND:views. Nothing is concluded from this. Try: node scripts/tenants.js drift --only acme'],
      ]);
      expect(JSON.stringify(got)).not.toContain(SRC);
      expect(JSON.stringify(got)).not.toContain(A);

      // readable and in step the next day: both forgotten; switched off: not even the turn
      await inSchema(SRC, ['ALTER TABLE log DROP COLUMN drift_watch_one']);
      expect(await watch.run({ reference: one, sink: one }, { tenants, poolFor: () => two, now: T3 + DAY })).toEqual({ ...RAN, checked: 1 });
      expect(await state()).toEqual({ at: iso(T3 + DAY), behind: {}, unread: {}, next: null });
      await root.query(`INSERT INTO \`${SRC}\`.app_settings (\`key\`, \`value\`, is_secret, is_editable) VALUES (?, '0', 0, 0)`, [watch.SWITCH_KEY]);
      expect(await watch.run({ reference: one, sink: one }, { tenants, poolFor: () => two, now: NOW + 9 * DAY })).toMatchObject({ ran: false, reason: 'switched_off' });
      expect((await state()).at).toBe(iso(T3 + DAY));
      expect(await alerts()).toHaveLength(3);
    } finally {
      await root.query(`ALTER TABLE \`${SRC}\`.log DROP COLUMN drift_watch_one`).catch(() => {});
      err.mockRestore();
    }
  });

  // R2a: the reference schema and the operator's database are two handles. Here they are two SCHEMAS: the reference
  // is tenant 1's, the sink is tenant 3's (any schema holding app_settings and system_alerts will do).
  test('the watch with reference ≠ sink: the lease, the state row and the alert rows are the SINK\'s; the reference is read for its schema alone — and the switch left off on the reference does not stop it', async () => {
    const watch = require('../services/platform/schemaDriftWatch');
    const reference = pool({ database: SRC });
    const sink = pool({ database: B });
    const two = pool({ database: A, user: APP.user, password: APP.password });
    const tenants = [{ id: 2, slug: 'acme' }];
    const stateIn = async (schema) => (await rows(`SELECT \`value\` FROM \`${schema}\`.app_settings WHERE \`key\` = ?`, [watch.STATE_KEY])).map((r) => JSON.parse(r.value));
    const alertsIn = (schema) => rows(`SELECT kind, group_key, severity, dedup_key FROM \`${schema}\`.system_alerts WHERE kind LIKE 'schema_drift%' ORDER BY id`);
    const LATER = NOW + 20 * 24 * 60 * 60 * 1000;
    const day = new Date(LATER).toISOString().slice(0, 10);
    const RAN = { ran: true, checked: 0, behind: 0, raised: 0, unread: 0, skipped: 0 };
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const refStateBefore = await stateIn(SRC);
    const refAlertsBefore = await alertsIn(SRC);
    expect((await rows(`SELECT \`value\` FROM \`${SRC}\`.app_settings WHERE \`key\` = ?`, [watch.SWITCH_KEY]))[0].value).toBe('0');   // off, on the reference
    expect(await stateIn(B)).toEqual([]);
    await inSchema(SRC, ['ALTER TABLE log ADD COLUMN drift_watch_two INT NULL']);
    try {
      // compared with the REFERENCE: acme lacks the column the reference gained (the sink's own schema lacks it too)
      expect(await watch.run({ reference, sink }, { tenants, poolFor: () => two, now: LATER })).toEqual({ ...RAN, checked: 1, behind: 1, raised: 1 });
      expect(await stateIn(B)).toEqual([{ at: new Date(LATER).toISOString(), behind: { 2: { since: day } }, unread: {}, next: null }]);
      expect(await alertsIn(B)).toEqual([{ kind: 'schema_drift', group_key: 'schema_drift:2', severity: 'warning', dedup_key: `schema_drift:2:${day}` }]);
      // the turn is the sink's: the stamp just written there makes the same day not due
      expect(await watch.run({ reference, sink }, { tenants, poolFor: () => two, now: LATER + 1000 })).toMatchObject({ ran: false, reason: 'not_due' });
      // nothing of it on the reference: its state row and its alert rows are what they were
      expect(await stateIn(SRC)).toEqual(refStateBefore);
      expect(await alertsIn(SRC)).toEqual(refAlertsBefore);
      // the other way round (reference: the sink's schema, without the column): acme is in step with THAT reference
      await root.query(`DELETE FROM \`${B}\`.app_settings WHERE \`key\` = ?`, [watch.STATE_KEY]);
      expect(await watch.run({ reference: sink, sink }, { tenants, poolFor: () => two, now: LATER + 2000 })).toEqual({ ...RAN, checked: 1 });
    } finally {
      await root.query(`ALTER TABLE \`${SRC}\`.log DROP COLUMN drift_watch_two`).catch(() => {});
      await root.query(`DELETE FROM \`${B}\`.app_settings WHERE \`key\` = ?`, [watch.STATE_KEY]).catch(() => {});
      await root.query(`DELETE FROM \`${B}\`.system_alerts WHERE kind LIKE 'schema_drift%'`).catch(() => {});
      err.mockRestore();
    }
  });

  test('at the end: every schema is as it was built, and the server\'s global is where it was', async () => {
    expect(await compare(SRC, A)).toEqual([]);
    expect(await compare(SRC, B)).toEqual([]);
    expect((await rows('SELECT @@GLOBAL.partial_revokes AS v'))[0].v).toBe(revokesBefore);
  });
});
