// tests/tenantStarter.mysql.test.js
//
/**
 * The starter rows on a REAL MySQL (tenancy T8d-4): services/platform/
 * tenantStarter.js through scripts/tenantStarterSeed.js — its run() and the
 * script as the tenant runner starts it, a child process — and then the app's
 * own readers over the rows it wrote: services/pipelineService.js getPipeline,
 * services/calendarTypeService.js, lib/closedDays.js.
 *
 * ── GATED ON YC_TEN_STARTER_MYSQL_URL — SKIPPED OTHERWISE ──────────────────
 *   YC_TEN_STARTER_MYSQL_URL=mysql://root@127.0.0.1:3379/ten_t8d4_starter_master_test \
 *     npx jest tests/tenantStarter.mysql.test.js --runInBand
 * The URL is judged by tests/helpers/twinUrl.js (an explicit port that is not
 * 3306, a database ending in _test): on a dev machine 127.0.0.1:3306 is
 * production. Scratch server: MySQL 8.4, root. No server global is read or
 * changed, no account is created. The script's connections keep whatever
 * sql_mode the server gives a session — the scratch server's is NOT strict, as
 * production's is not — so this suite does not show that every NOT NULL column
 * is named; the rows are compared column by column instead.
 *
 * Databases, each CREATED and DROPPED by the suite, named from the URL's
 * (`<p>_master_test` → prefix `<p>`): the registry stand-in (the URL's: one
 * `tenants` table with the columns the script reads), `<p>_firm_test` (the
 * environment-wired tenant, id 1), `<p>_a_test` (tenant 2, blank),
 * `<p>_own_test` (tenant 3, with rows of its own), `<p>_x_test` (a schema the
 * registry does not know), and `<p>_moved_test`, a second registry in which
 * the firm's schema is tenant 3 (a renumbered registry, for the shell that
 * still says 1). Each tenant schema holds the starter's five tables
 * plus cases and case_stage_log, built from ref/database.sql by the schema
 * template's own statements.
 *
 * The tests run in order and share state.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEN_STARTER_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEN_STARTER_MYSQL_URL) {
  console.warn(`[tenantStarter.mysql] YC_TEN_STARTER_MYSQL_URL refused (${TWIN.reason}) — suite skipped`);
}
const gated = TWIN.ok ? describe : describe.skip;

jest.setTimeout(120000);

gated('the starter rows, on a real engine', () => {
  const mysql = require('mysql2/promise');
  const starter = require('../services/platform/tenantStarter');
  const script = require('../scripts/tenantStarterSeed');
  const ROOT = path.join(__dirname, '..');
  const SCRIPT = path.join(ROOT, 'scripts', 'tenantStarterSeed.js');
  // jest runs this callback even when the suite is skipped (to collect the
  // tests): nothing here may read the vetted config unless there is one.
  const CONFIG = TWIN.ok ? TWIN.config : { host: null, port: null, user: null, password: null, database: 'skipped_master_test' };
  const MASTER = CONFIG.database;
  const P = MASTER.replace(/_master_test$/, '').replace(/_test$/, '');
  const db = (x) => `${P}_${x}_test`;
  const FIRM = db('firm'); const A = db('a'); const OWN = db('own'); const X = db('x');
  const MOVED = db('moved');
  const TENANTS = [FIRM, A, OWN, X];
  const server = { host: CONFIG.host, port: CONFIG.port, user: CONFIG.user, password: CONFIG.password, timezone: 'Z' };
  const BUILT = [...starter.TABLES, 'cases', 'case_stage_log'];
  let root;
  const rows = async (sql, params) => (await root.query(sql, params))[0];
  const counts = async (schema) => {
    const out = {};
    for (const t of starter.TABLES) out[t] = Number((await rows(`SELECT COUNT(*) AS n FROM \`${schema}\`.\`${t}\``))[0].n);
    return out;
  };
  const NONE = { app_settings: 0, pipeline_templates: 0, pipeline_stages: 0, calendar_item_types: 0, calendar_type_options: 0 };
  /** run() of the script on a connection of its own whose default schema is the tenant's. */
  async function run(schema, opts = {}) {
    const conn = await mysql.createConnection({ ...server, database: schema });
    const lines = [];
    try { return { ...(await script.run(conn, { masterDb: MASTER, implicitId: 1, implicitSlug: 'firm', say: (l) => lines.push(l), ...opts })), lines }; } finally { await conn.end(); }
  }
  /** The script as the tenant runner starts it: a child process, its schema and its port in the environment. */
  function child(schema, ...args) { return childOn({ master: MASTER, shell: { IMPLICIT_TENANT_ID: '1' } }, schema, ...args); }
  /** `shell`: what this shell says of the wired tenant (IMPLICIT_TENANT_ID; left out = unset, which lib/tenant.js reads as 1). */
  function childOn({ master, shell }, schema, ...args) {
    if (!TWIN.ok || CONFIG.port === 3306) throw new Error('no child without a vetted scratch server');
    const r = childProcess.spawnSync(process.execPath, [SCRIPT, ...args, '--master', master], {
      cwd: ROOT, encoding: 'utf8', timeout: 90000,
      // every name the script reads is given here, so its own .env load replaces none of them; no proxy is started
      env: { PATH: process.env.PATH, host: CONFIG.host, port: String(CONFIG.port), user: CONFIG.user, password: CONFIG.password, database: schema, DEV_SQL_PROXY_INSTANCE: '', TENANT_SLUG: 'firm', ...shell },
    });
    const lines = String(r.stdout).split('\n').filter((l) => l.trim() !== '');
    return { status: r.status, last: lines[lines.length - 1] || '', text: String(r.stdout) };
  }

  beforeAll(async () => {
    root = await mysql.createConnection(server);
    for (const d of [MASTER, MOVED, ...TENANTS]) await root.query(`DROP DATABASE IF EXISTS \`${d}\``);
    await root.query(`CREATE DATABASE \`${MASTER}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    await root.query(`CREATE TABLE \`${MASTER}\`.\`tenants\` (id int unsigned NOT NULL PRIMARY KEY, slug varchar(63) NOT NULL, db_name varchar(64) NOT NULL, status varchar(20) NOT NULL DEFAULT 'active')`);
    await root.query(`INSERT INTO \`${MASTER}\`.\`tenants\` (id, slug, db_name) VALUES (1, 'firm', ?), (2, 'demo', ?), (3, 'own', ?)`, [FIRM, A, OWN]);
    const template = require('../services/platform/schemaTemplate').buildTemplate(fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8'));
    const statements = template.statements.filter((s) => (s.kind === 'table' || s.kind === 'alter') && BUILT.includes(s.name)).map((s) => s.sql);
    expect(statements.filter((s) => /^CREATE TABLE/.test(s)).length).toBe(BUILT.length);
    for (const d of TENANTS) {
      await root.query(`CREATE DATABASE \`${d}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
      await root.query(`USE \`${d}\``);
      for (const s of statements) await root.query(s);
    }
    await root.query(`USE \`${MASTER}\``);
  });
  afterAll(async () => {
    if (!root) return;
    try { for (const d of [MASTER, MOVED, ...TENANTS]) await root.query(`DROP DATABASE IF EXISTS \`${d}\``); } finally { await root.end(); }
  });

  test('the environment-wired tenant is given nothing, in either mode, by run() and by the child — though every table of it is empty', async () => {
    const GO = 'GO — nothing to do: tenant 1 is the environment-wired tenant, which is never given starter rows. Nothing was read further, nothing was changed.';
    for (const apply of [false, true]) {
      expect(await run(FIRM, { apply })).toMatchObject({ ok: true, changed: 0, line: GO });
      const c = child(FIRM, ...(apply ? ['--apply'] : []));
      expect([c.status, c.last]).toEqual([0, GO]);
    }
    expect(await counts(FIRM)).toEqual(NONE);
    // … and it is the shell's word for who is wired that decides: told tenant 2 is, tenant 2 is given nothing
    expect((await run(A, { apply: true, implicitId: 2, implicitSlug: 'demo' })).line).toMatch(/^GO — nothing to do: tenant 2 is the environment-wired tenant/);
    // … but only a word the registry bears out: told tenant 2 is wired under the firm's slug, nothing is believed
    expect((await run(A, { apply: true, implicitId: 2 })).line).toMatch(/^NO-GO — tenant 2 on the registry \S+ has the slug demo, not firm/);
    expect(await counts(A)).toEqual(NONE);
    // the child reads the slug as it reads the id, from its own shell (lib/tenant.js): a shell wired to tenant 3, slug own
    const own = childOn({ master: MASTER, shell: { IMPLICIT_TENANT_ID: '3', TENANT_SLUG: 'own' } }, OWN, '--apply');
    expect([own.status, own.last]).toEqual([0, 'GO — nothing to do: tenant 3 is the environment-wired tenant, which is never given starter rows. Nothing was read further, nothing was changed.']);
    expect(await counts(OWN)).toEqual(NONE);
  });

  test('a shell that is wrong about who is wired never seeds the firm: the registry holds the firm under id 3 and the shell lacks IMPLICIT_TENANT_ID', async () => {
    await root.query(`CREATE DATABASE \`${MOVED}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    await root.query(`CREATE TABLE \`${MOVED}\`.\`tenants\` (id int unsigned NOT NULL PRIMARY KEY, slug varchar(63) NOT NULL, db_name varchar(64) NOT NULL, status varchar(20) NOT NULL DEFAULT 'active')`);
    await root.query(`INSERT INTO \`${MOVED}\`.\`tenants\` (id, slug, db_name) VALUES (3, 'firm', ?), (2, 'demo', ?)`, [FIRM, A]);
    const on = { master: MOVED, shell: {} };                       // no IMPLICIT_TENANT_ID: this shell says 1
    const FIRM_IS_3 = `NO-GO — the registry ${MOVED} holds this schema under tenant 3 with the slug firm, the environment-wired tenant's, and this shell takes tenant 1 for the wired one: set IMPLICIT_TENANT_ID=3 in this shell, as the service has it. Nothing was changed.`;
    const NO_ROW_1 = `NO-GO — the registry ${MOVED} has no tenant 1, which this shell takes for the environment-wired one: IMPLICIT_TENANT_ID is not what the service has. Nothing was changed.`;
    const NOT_FIRM = `NO-GO — tenant 1 on the registry ${MOVED} has the slug platform, not firm: this shell's IMPLICIT_TENANT_ID or TENANT_SLUG does not name the environment-wired tenant. Nothing was changed.`;
    // the reviewer's case, as it was run: the firm's schema, --apply, registry row 1 gone
    for (const args of [[], ['--apply']]) {
      const c = childOn(on, FIRM, ...args);
      expect([c.status, c.last]).toEqual([1, FIRM_IS_3]);
      expect(await run(FIRM, { apply: args.length === 1, masterDb: MOVED })).toMatchObject({ ok: false, changed: 0, line: FIRM_IS_3 });
      // … and another tenant's schema from the same shell: the registry has no tenant 1 at all
      const a = childOn(on, A, ...args);
      expect([a.status, a.last]).toEqual([1, NO_ROW_1]);
    }
    // row 1 is the platform tenant's now (in a schema of its own): the same two shells, the same refusals by name
    await root.query(`INSERT INTO \`${MOVED}\`.\`tenants\` (id, slug, db_name) VALUES (1, 'platform', ?)`, [X]);
    for (const args of [[], ['--apply']]) {
      const c = childOn(on, FIRM, ...args);
      expect([c.status, c.last]).toEqual([1, FIRM_IS_3]);
      const a = childOn(on, A, ...args);
      expect([a.status, a.last]).toEqual([1, NOT_FIRM]);
      // the platform tenant's own schema is not "tenant 1, the wired one, nothing to do" either
      const x = childOn(on, X, ...args);
      expect([x.status, x.last]).toEqual([1, NOT_FIRM]);
    }
    expect([await counts(FIRM), await counts(A), await counts(X)]).toEqual([NONE, NONE, NONE]);
    // the shell told what the service has: the firm is given nothing, and says so as GO
    const right = childOn({ master: MOVED, shell: { IMPLICIT_TENANT_ID: '3' } }, FIRM, '--apply');
    expect([right.status, right.last]).toEqual([0, 'GO — nothing to do: tenant 3 is the environment-wired tenant, which is never given starter rows. Nothing was read further, nothing was changed.']);
    expect(await counts(FIRM)).toEqual(NONE);
    await root.query(`DROP DATABASE \`${MOVED}\``);
  });

  test('a schema the registry does not know, and a registry that is not there: NO-GO, nothing written', async () => {
    const r = await run(X, { apply: true });
    expect(r).toMatchObject({ ok: false, changed: 0, line: `NO-GO — the registry ${MASTER} holds 0 tenants for this schema, not one: it is not known whose rows these would be. Nothing was changed.` });
    const gone = await run(A, { apply: true, masterDb: `${P}_nowhere` });
    expect(gone).toMatchObject({ ok: false, changed: 0 });
    expect(gone.line).toMatch(/^NO-GO — the registry \S+ could not be read \((ER_NO_SUCH_TABLE|ER_BAD_DB_ERROR)\), so it is not known which tenant this schema belongs to\. Nothing was changed\.$/);
    const c = child(X, '--apply');
    expect([c.status, c.last.slice(0, 7)]).toEqual([1, 'NO-GO —']);
    expect([await counts(X), await counts(A)]).toEqual([NONE, NONE]);
  });

  test('a blank tenant, CHECK: the plan and nothing written', async () => {
    const r = await run(A);
    expect(r).toMatchObject({ ok: true, changed: 0, line: 'GO — CHECK passed, nothing written: 8 row(s) to write (0 left as the tenant has them). Next: node scripts/tenantStarterSeed.js --apply' });
    const c = child(A);
    expect([c.status, c.last]).toEqual([0, r.line]);
    expect(c.text).toContain('  would write: one pipeline ("Intake", role intake) with 3 stages (New, In progress, Closed)');
    expect(await counts(A)).toEqual(NONE);
  });

  test('a blank tenant, --apply as the runner starts it: the rows, exactly', async () => {
    const c = child(A, '--apply');
    expect([c.status, c.last]).toEqual([0, 'GO — applied and verified: 8 row(s) written for tenant 2 (0 left as the tenant has them).']);
    expect(await counts(A)).toEqual({ app_settings: 2, pipeline_templates: 1, pipeline_stages: 3, calendar_item_types: 1, calendar_type_options: 1 });
    expect(await rows(`SELECT \`key\`, \`value\`, is_secret, is_editable FROM \`${A}\`.app_settings ORDER BY \`key\``)).toEqual([
      { key: 'firm_closed_days', value: '[]', is_secret: 0, is_editable: 0 },
      { key: 'storage_folders', value: JSON.stringify(require('../lib/storageDefaults').STORAGE_DEFAULTS.storage_folders), is_secret: 0, is_editable: 0 },
    ]);
    const [tpl] = await rows(`SELECT id, name, case_type, case_subtype, role, is_default, description, active FROM \`${A}\`.pipeline_templates`);
    expect(tpl).toEqual({ id: tpl.id, ...starter.PIPELINE.template });
    expect(await rows(`SELECT template_id, stage_number, stage_key, internal_label, client_label, case_stage, client_visible, is_terminal, lane, default_rec, config, active FROM \`${A}\`.pipeline_stages ORDER BY stage_number`))
      .toEqual(starter.PIPELINE.stages.map((s) => ({ template_id: tpl.id, ...s, config: null })));
    expect(await rows(`SELECT type_key, label, kind, singleton, blocks_default, client_attends, default_length, approaching_offsets, ingest_aliases, case_types, active, sort_order FROM \`${A}\`.calendar_item_types`))
      .toEqual([{ ...starter.APPOINTMENT.type, approaching_offsets: null, ingest_aliases: null, case_types: null }]);
    expect(await rows(`SELECT type_key, label, length, surfaces, sort_order, active FROM \`${A}\`.calendar_type_options`))
      .toEqual([{ ...starter.APPOINTMENT.option, surfaces: ['new_client', 'follow_up'] }]);
  });

  test('the app reads what was written: closed days parse to "open every day", a new case resolves to the pipeline, the pickers offer the type', async () => {
    const pool = mysql.createPool({ ...server, database: A, connectionLimit: 2 });
    try {
      const [[closed]] = await pool.query("SELECT `value` FROM app_settings WHERE `key` = 'firm_closed_days'");
      expect(require('../lib/closedDays').parse(closed.value)).toEqual([]);
      // a case as intake makes one: only its id and type given, the rest the columns' own defaults (relaxed mode, as production)
      const conn = await pool.getConnection();
      try {
        await conn.query("SET SESSION sql_mode = ''");
        await conn.query("INSERT INTO cases (case_id, case_type) VALUES ('T8D4case', 'General')");
      } finally { await conn.query('SET SESSION sql_mode = DEFAULT'); conn.release(); }
      const pipeline = await require('../services/pipelineService').getPipeline(pool, 'T8D4case');
      expect(pipeline.template).toMatchObject({ name: 'Intake', role: 'intake' });
      expect(pipeline.current).toBeNull();
      expect(pipeline.stages.map((s) => [s.stage_key, s.internal_label])).toEqual([['new', 'New'], ['in_progress', 'In progress'], ['closed', 'Closed']]);
      const types = require('../services/calendarTypeService');
      types.invalidate();
      expect((await types.listTypes(pool)).map((t) => [t.type_key, t.label, t.kind])).toEqual([['meeting', 'Meeting', 'meeting']]);
      for (const surface of types.SURFACES) {
        expect((await types.listOptions(pool, { surface })).map((o) => [o.type_key, o.length])).toEqual([['meeting', 30]]);
      }
      expect((await types.resolveForCreate(pool, null, 'Meeting')).type_key).toBe('meeting');
    } finally { require('../services/calendarTypeService').invalidate(); await pool.end(); }
  });

  test('run again, either mode: nothing to do, no row added', async () => {
    const before = await counts(A);
    for (const apply of [false, true]) {
      expect(await run(A, { apply })).toMatchObject({ ok: true, changed: 0, line: 'GO — nothing to do: tenant 2 has every starter row or its own in their place (4 left as the tenant has them).' });
    }
    expect(await counts(A)).toEqual(before);
  });

  test('a tenant with rows of its own keeps every one of them: only what it lacks is written, and a tenant that emptied a table since is not refilled by a second group\'s rows', async () => {
    await root.query(`INSERT INTO \`${OWN}\`.app_settings (\`key\`, \`value\`) VALUES ('firm_closed_days', ''), ('other_setting', 'x')`);
    await root.query(`INSERT INTO \`${OWN}\`.pipeline_templates (name, role) VALUES ('Ours', 'intake')`);
    await root.query(`INSERT INTO \`${OWN}\`.calendar_type_options (type_key, length, surfaces) VALUES ('ours', 45, '["follow_up"]')`);
    const before = { settings: await rows(`SELECT * FROM \`${OWN}\`.app_settings ORDER BY \`key\``), tpl: await rows(`SELECT * FROM \`${OWN}\`.pipeline_templates`), opts: await rows(`SELECT * FROM \`${OWN}\`.calendar_type_options`) };
    const r = await run(OWN, { apply: true });
    expect(r).toMatchObject({ ok: true, changed: 1, line: 'GO — applied and verified: 1 row(s) written for tenant 3 (3 left as the tenant has them).' });
    expect(r.lines.filter((l) => l.startsWith('  = left as it is'))).toEqual([
      '  = left as it is — setting firm_closed_days: the tenant has its own row',
      '  = left as it is — pipeline: pipeline_templates holds 1 row(s)',
      '  = left as it is — appointment type: calendar_type_options holds 1 row(s)',
    ]);
    expect(await counts(OWN)).toEqual({ app_settings: 3, pipeline_templates: 1, pipeline_stages: 0, calendar_item_types: 0, calendar_type_options: 1 });
    const after = { settings: await rows(`SELECT * FROM \`${OWN}\`.app_settings WHERE \`key\` <> 'storage_folders' ORDER BY \`key\``), tpl: await rows(`SELECT * FROM \`${OWN}\`.pipeline_templates`), opts: await rows(`SELECT * FROM \`${OWN}\`.calendar_type_options`) };
    expect(after).toEqual(before);
  });

  test('a write that fails part way leaves nothing behind', async () => {
    // the option's table refuses its row (a row under the same unique key appears first is not possible on an empty table, so the table is made to refuse)
    await root.query(`DELETE FROM \`${A}\`.calendar_item_types`);
    await root.query(`DELETE FROM \`${A}\`.calendar_type_options`);
    await root.query(`ALTER TABLE \`${A}\`.calendar_type_options ADD CONSTRAINT t8d4_refuse CHECK (length <> 30)`);
    try {
      const r = await run(A, { apply: true });
      expect(r).toMatchObject({ ok: false, changed: 0 });
      expect(r.line).toMatch(/^NO-GO — not written \(ER_CHECK_CONSTRAINT_VIOLATED: .*\)\. The transaction was rolled back; nothing was changed\.$/);
      expect(await counts(A)).toEqual({ app_settings: 2, pipeline_templates: 1, pipeline_stages: 3, calendar_item_types: 0, calendar_type_options: 0 });
    } finally { await root.query(`ALTER TABLE \`${A}\`.calendar_type_options DROP CONSTRAINT t8d4_refuse`); }
    expect(await run(A, { apply: true })).toMatchObject({ ok: true, changed: 2 });
    expect(await counts(A)).toEqual({ app_settings: 2, pipeline_templates: 1, pipeline_stages: 3, calendar_item_types: 1, calendar_type_options: 1 });
  });
});
