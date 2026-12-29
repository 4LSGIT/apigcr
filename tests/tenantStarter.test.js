// tests/tenantStarter.test.js
//
/**
 * Tenancy T8d-4 — the starter rows of a new tenant (services/platform/
 * tenantStarter.js) and the script that gives them to a tenant built before
 * provisioning wrote them (scripts/tenantStarterSeed.js). No database: the
 * engine here is a small in-memory stand-in that answers exactly the
 * statements the two files send and THROWS on any other, so a new statement
 * fails here until it is modelled. The real engine is
 * tests/tenantStarter.mysql.test.js.
 *
 *   the list      what is in it, that the app's own validators accept it, and
 *                 that it names no practice area
 *   pending       a setting only where the tenant has no row; a group only
 *                 where every one of its tables is empty; a missing table
 *   write         INSERTs only
 *   the script    never the environment-wired tenant; a schema the registry
 *                 does not know; CHECK reads only; apply is one transaction;
 *                 a failed COMMIT is "not known"
 *   provisioning  writes the starter only with the users (source pin)
 *   the runner    accepts the script (its three static checks)
 *
 * Run: npx jest tests/tenantStarter.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const starter = require('../services/platform/tenantStarter');
const script = require('../scripts/tenantStarterSeed');

const DB = 'tenant_db';
const MASTER = 'reg';

/** An engine of one tenant schema and one registry. tables: { name: [rows] } */
function engine({ tables = {}, owners = [{ id: 2, slug: 'demo' }], wired = [{ id: 1, slug: 'firm' }], fail = {} } = {}) {
  const t = { app_settings: [], pipeline_templates: [], pipeline_stages: [], calendar_item_types: [], calendar_type_options: [], ...tables };
  for (const k of Object.keys(t)) if (t[k] === undefined) delete t[k];
  const sent = [];
  let nextId = 40;
  let inTx = null;
  const send = async (sql, values = []) => {
    const flat = String(sql).replace(/\s+/g, ' ').trim();
    sent.push(flat);
    for (const [pattern, err] of Object.entries(fail)) if (new RegExp(pattern).test(flat)) throw Object.assign(new Error('refused by the test'), { code: err });
    if (/^SET SESSION (innodb_)?lock_wait_timeout = 5$/.test(flat)) return [];
    if (flat === 'SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v') return [{ cu: 'root@localhost', db: DB, v: '8.4.0' }];
    if (flat === `SELECT id, slug FROM \`${MASTER}\`.\`tenants\` WHERE db_name = ?`) { expect(values).toEqual([DB]); return owners; }
    if (flat === `SELECT id, slug FROM \`${MASTER}\`.\`tenants\` WHERE id = ?`) return wired.filter((r) => r.id === values[0]);
    if (flat === 'SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ? AND table_name IN (?)') {
      expect(values[0]).toBe(DB);
      return values[1].filter((n) => t[n]).map((n) => ({ t: n }));
    }
    if (flat === `SELECT \`key\` AS k FROM \`${DB}\`.\`app_settings\` WHERE \`key\` IN (?)`) return t.app_settings.filter((r) => values[0].includes(r.key)).map((r) => ({ k: r.key }));
    let m = /^SELECT COUNT\(\*\) AS n FROM `tenant_db`\.`([a-z_]+)`$/.exec(flat);
    if (m) return [{ n: t[m[1]].length }];
    if (flat === 'START TRANSACTION') { inTx = JSON.stringify(t); return []; }
    if (flat === 'COMMIT') { inTx = null; return []; }
    if (flat === 'ROLLBACK') { if (inTx) { const old = JSON.parse(inTx); for (const k of Object.keys(t)) t[k] = old[k]; } inTx = null; return []; }
    m = /^INSERT INTO `tenant_db`\.`([a-z_]+)` \(([^)]+)\) VALUES \(([?, ]+)\)$/.exec(flat);
    if (m) {
      const cols = m[2].split(', ').map((c) => c.replace(/`/g, ''));
      expect(values.length).toBe(cols.length);
      const row = Object.fromEntries(cols.map((c, i) => [c, values[i]]));
      const id = /^(pipeline_templates|pipeline_stages|calendar_type_options)$/.test(m[1]) ? (nextId += 1) : 0;
      t[m[1]].push(id ? { id, ...row } : row);
      return { insertId: id, affectedRows: 1 };
    }
    m = /^INSERT INTO `tenant_db`\.`app_settings` \(`key`, `value`, is_secret, is_editable\) VALUES \(\?, \?, 0, 0\)$/.exec(flat);
    if (m) { t.app_settings.push({ key: values[0], value: values[1], is_secret: 0, is_editable: 0 }); return { insertId: 0, affectedRows: 1 }; }
    throw new Error(`the stand-in engine does not know: ${flat}`);
  };
  return { t, sent, send, conn: { query: async (sql, values) => [await send(sql, values)] }, writes: () => sent.filter((s) => !/^(SELECT|SET SESSION)/.test(s)) };
}

describe('the list', () => {
  test('two settings, one intake pipeline of three stages, one appointment type with one length — and nothing else', () => {
    expect(starter.SETTINGS.map((s) => s.key)).toEqual(['firm_closed_days', 'storage_folders']);
    expect(starter.GROUPS.map((g) => [g.name, g.tables, g.rows])).toEqual([
      ['pipeline', ['pipeline_templates', 'pipeline_stages'], 4],
      ['appointment type', ['calendar_item_types', 'calendar_type_options'], 2],
    ]);
    expect(starter.TABLES).toEqual(['app_settings', 'pipeline_templates', 'pipeline_stages', 'calendar_item_types', 'calendar_type_options']);
    expect(starter.PIPELINE.template).toEqual({ name: 'Intake', case_type: '', case_subtype: '', role: 'intake', is_default: 0, description: null, active: 1 });
    expect(starter.PIPELINE.stages.map((s) => [s.stage_number, s.stage_key, s.internal_label, s.case_stage, s.is_terminal, s.lane, s.active])).toEqual([
      [1, 'new', 'New', 'Open', 0, 'main', 1], [2, 'in_progress', 'In progress', 'Open', 0, 'main', 1], [3, 'closed', 'Closed', 'Closed', 1, 'main', 1],
    ]);
    expect(starter.APPOINTMENT.type).toMatchObject({ type_key: 'meeting', label: 'Meeting', kind: 'meeting', default_length: 30, active: 1 });
    expect(starter.APPOINTMENT.option).toMatchObject({ type_key: 'meeting', length: 30, active: 1 });
  });

  test('the app\'s own rules accept every value', () => {
    const closedDays = require('../lib/closedDays');
    expect(closedDays.parse(starter.SETTINGS[0].value)).toEqual([]);                       // open every day — and loadRules no longer throws
    const tree = JSON.parse(starter.SETTINGS[1].value);
    expect(tree).toEqual(JSON.parse(JSON.stringify(require('../lib/settingsRegistry').defaultOf('storage_folders'))));
    const { nameRules } = (() => { const s = require('../services/documentSourceService'); return s.get('dropbox'); })();
    expect(require('../lib/storageFolderCheck').problem(tree, nameRules)).toBeFalsy();
    // pipeline: the admin API's key rule, a label that fits cases.case_status, the engine's enums, one key per template
    const src = fs.readFileSync(path.join(__dirname, '..', 'services/pipelineAdminService.js'), 'utf8');
    expect(src).toContain('const STAGE_KEY_RE = /^[a-z0-9_]{1,50}$/;');
    for (const s of starter.PIPELINE.stages) {
      expect([s.stage_key, /^[a-z0-9_]{1,50}$/.test(s.stage_key), s.internal_label.length <= 50]).toEqual([s.stage_key, true, true]);
      expect(['Open', 'Pending', 'Filed', 'Concluded', 'Closed']).toContain(s.case_stage);
      expect(['main', 'offramp']).toContain(s.lane);
    }
    expect(new Set(starter.PIPELINE.stages.map((s) => s.stage_key)).size).toBe(starter.PIPELINE.stages.length);
    expect(['intake', 'case']).toContain(starter.PIPELINE.template.role);
    // the appointment type: the registry's vocabularies
    const types = require('../services/calendarTypeService');
    expect(types.KINDS).toContain(starter.APPOINTMENT.type.kind);
    expect(types.BLOCKS).toContain(starter.APPOINTMENT.type.blocks_default);
    const surfaces = JSON.parse(starter.APPOINTMENT.option.surfaces);
    expect(surfaces.length).toBeGreaterThan(0);
    for (const s of surfaces) expect(types.SURFACES).toContain(s);
    expect(starter.APPOINTMENT.option.type_key).toBe(starter.APPOINTMENT.type.type_key);
    expect(starter.APPOINTMENT.type.kind).toBe('meeting');                                  // options are for meeting types only
  });

  test('it names no practice area and no firm', () => {
    const all = JSON.stringify([starter.SETTINGS, starter.PIPELINE, starter.APPOINTMENT, starter.GROUPS.map((g) => g.what)]);
    expect(all).not.toMatch(/bankrupt|chapter|341|trustee|petition|debtor|creditor|attorney|lawyer|law |legal|court|retain|4lsg|law office/i);
  });
});

describe('pending and write', () => {
  test('a blank tenant: everything is pending; write sends INSERTs only, the stages under the id the server gave', async () => {
    const e = engine();
    const plan = await starter.pending(e.send, DB);
    expect([plan.settings.map((s) => s.key), plan.groups.map((g) => g.name), plan.kept, plan.problems]).toEqual([['firm_closed_days', 'storage_folders'], ['pipeline', 'appointment type'], [], []]);
    expect(e.writes()).toEqual([]);
    expect(starter.rowsOf(plan)).toBe(8);
    expect(starter.describe(plan)).toEqual([
      'setting firm_closed_days = []',
      `setting storage_folders = ${starter.SETTINGS[1].value.slice(0, 57)}...`,
      'one pipeline ("Intake", role intake) with 3 stages (New, In progress, Closed)',
      'one appointment type ("Meeting", 30 minutes)',
    ]);
    expect(await starter.write(e.send, DB, plan)).toBe(8);
    expect(e.writes().every((s) => /^INSERT INTO `tenant_db`\./.test(s))).toBe(true);
    expect(e.writes().length).toBe(8);
    expect(e.t.app_settings).toEqual([
      { key: 'firm_closed_days', value: '[]', is_secret: 0, is_editable: 0 },
      { key: 'storage_folders', value: starter.SETTINGS[1].value, is_secret: 0, is_editable: 0 },
    ]);
    expect(e.t.pipeline_templates).toEqual([{ id: 41, ...starter.PIPELINE.template }]);
    expect(e.t.pipeline_stages.map((s) => [s.template_id, s.stage_number, s.stage_key])).toEqual([[41, 1, 'new'], [41, 2, 'in_progress'], [41, 3, 'closed']]);
    expect(e.t.calendar_item_types).toEqual([starter.APPOINTMENT.type]);
    expect(e.t.calendar_type_options.map(({ id, ...row }) => row)).toEqual([starter.APPOINTMENT.option]);
    // and again: nothing is pending, each thing is said to be the tenant's
    const again = await starter.pending(e.send, DB);
    expect([again.settings, again.groups, again.kept.length]).toEqual([[], [], 4]);
    expect(starter.rowsOf(again)).toBe(0);
  });

  test('a setting the tenant has — even blank — is never written; the other still is', async () => {
    const e = engine({ tables: { app_settings: [{ key: 'firm_closed_days', value: '' }] } });
    const plan = await starter.pending(e.send, DB);
    expect(plan.settings.map((s) => s.key)).toEqual(['storage_folders']);
    expect(plan.kept).toEqual(['setting firm_closed_days: the tenant has its own row']);
    await starter.write(e.send, DB, plan);
    expect(e.t.app_settings.map((r) => [r.key, r.value])).toEqual([['firm_closed_days', ''], ['storage_folders', starter.SETTINGS[1].value]]);
  });

  test.each([
    ['pipeline_templates', 'pipeline', 'pipeline: pipeline_templates holds 1 row(s)'],
    ['pipeline_stages', 'pipeline', 'pipeline: pipeline_stages holds 1 row(s)'],
    ['calendar_item_types', 'appointment type', 'appointment type: calendar_item_types holds 1 row(s)'],
    ['calendar_type_options', 'appointment type', 'appointment type: calendar_type_options holds 1 row(s)'],
  ])('one row in %s: the whole %s group is the tenant\'s, and no row of it is written', async (table, group, kept) => {
    const e = engine({ tables: { [table]: [{ own: 1 }] } });
    const plan = await starter.pending(e.send, DB);
    expect(plan.groups.map((g) => g.name)).toEqual(['pipeline', 'appointment type'].filter((g) => g !== group));
    expect(plan.kept).toEqual([kept]);
    await starter.write(e.send, DB, plan);
    const groupTables = starter.GROUPS.find((g) => g.name === group).tables;
    for (const t of groupTables) expect([t, e.t[t]]).toEqual([t, t === table ? [{ own: 1 }] : []]);
    expect(e.writes().some((s) => groupTables.some((t) => s.includes(`\`${t}\``)))).toBe(false);
  });

  test('a table the schema lacks: a problem, nothing counted, and write refuses', async () => {
    const e = engine({ tables: { calendar_type_options: undefined } });
    const plan = await starter.pending(e.send, DB);
    expect(plan).toEqual({ settings: [], groups: [], kept: [], problems: ['the schema has no `calendar_type_options` table'] });
    await expect(starter.write(e.send, DB, plan)).rejects.toMatchObject({ code: 'STARTER_NOT_READY' });
    expect(e.writes()).toEqual([]);
  });

  test('a server that gives no id for the pipeline row: stopped before any stage is written', async () => {
    const e = engine();
    const send = async (sql, values) => { const r = await e.send(sql, values); return /INSERT INTO `tenant_db`\.`pipeline_templates`/.test(sql) ? { affectedRows: 1 } : r; };
    await expect(starter.write(send, DB, await starter.pending(e.send, DB))).rejects.toMatchObject({ code: 'STARTER_NO_ID' });
    expect(e.t.pipeline_stages).toEqual([]);
  });
});

describe('scripts/tenantStarterSeed.js', () => {
  const run = async (e, opts = {}) => {
    const lines = [];
    const r = await script.run(e.conn, { masterDb: MASTER, implicitId: 1, implicitSlug: 'firm', say: (l) => lines.push(l), ...opts });
    expect(lines[lines.length - 1]).toBe(r.line);
    return { ...r, lines };
  };
  const IDENTITY = ['SET SESSION lock_wait_timeout = 5', 'SET SESSION innodb_lock_wait_timeout = 5', 'SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v', 'SELECT id, slug FROM `reg`.`tenants` WHERE db_name = ?', 'SELECT id, slug FROM `reg`.`tenants` WHERE id = ?'];

  test.each([false, true])('the environment-wired tenant (apply %s): GO, and after asking whose schema this is NOTHING is read or written', async (apply) => {
    for (const implicitId of [1, 3]) {
      const e = engine({ owners: [{ id: implicitId, slug: 'firm' }], wired: [{ id: implicitId, slug: 'firm' }] });
      const r = await run(e, { apply, implicitId });
      expect(r).toMatchObject({ ok: true, changed: 0, line: `GO — nothing to do: tenant ${implicitId} is the environment-wired tenant, which is never given starter rows. Nothing was read further, nothing was changed.` });
      expect(e.sent).toEqual(IDENTITY);
    }
  });

  test('whose schema is not known: NO-GO, nothing read further', async () => {
    for (const [owners, n] of [[[], 0], [[{ id: 2, slug: 'a' }, { id: 4, slug: 'b' }], 2]]) {
      const e = engine({ owners });
      const r = await run(e, { apply: true });
      expect(r).toMatchObject({ ok: false, changed: 0, line: `NO-GO — the registry reg holds ${n} tenants for this schema, not one: it is not known whose rows these would be. Nothing was changed.` });
      expect(e.sent).toEqual(IDENTITY);
    }
    const e = engine({ fail: { 'FROM `reg`\\.`tenants`': 'ER_TABLEACCESS_DENIED_ERROR' } });
    expect(await run(e, { apply: true })).toMatchObject({ ok: false, line: 'NO-GO — the registry reg could not be read (ER_TABLEACCESS_DENIED_ERROR), so it is not known which tenant this schema belongs to. Nothing was changed.' });
    expect(e.sent).toEqual(IDENTITY.slice(0, 4));
    // and a run that was not told who the wired tenant is, or was handed a registry name that is not one, sends nothing at all
    for (const opts of [{ implicitId: undefined }, { implicitId: 0 }, { implicitId: '1' }, { implicitSlug: undefined }, { implicitSlug: '' }, { implicitSlug: 4 }, { masterDb: 'reg`; DROP' }]) {
      const quiet = engine();
      expect(await run(quiet, { apply: true, ...opts })).toMatchObject({ ok: false, changed: 0 });
      expect(quiet.sent).toEqual([]);
    }
  });

  test('a shell that is wrong about who is wired: NO-GO before anything of the schema is read, in either mode', async () => {
    const quiet = (e) => { expect(e.sent).toEqual(IDENTITY); expect(e.t).toEqual({ app_settings: [], pipeline_templates: [], pipeline_stages: [], calendar_item_types: [], calendar_type_options: [] }); };
    for (const apply of [false, true]) {
      // the firm is tenant 3 on the registry (row 1 is the platform's, or gone) and this shell still says 1
      for (const wired of [[{ id: 1, slug: 'platform' }], [{ id: 1, slug: 'firm' }], []]) {
        const e = engine({ owners: [{ id: 3, slug: 'firm' }], wired });
        expect(await run(e, { apply })).toMatchObject({ ok: false, changed: 0, line: 'NO-GO — the registry reg holds this schema under tenant 3 with the slug firm, the environment-wired tenant\'s, and this shell takes tenant 1 for the wired one: set IMPLICIT_TENANT_ID=3 in this shell, as the service has it. Nothing was changed.' });
        quiet(e);
      }
      // another tenant's schema, from a shell whose implicit id names no row
      let e = engine({ wired: [] });
      expect(await run(e, { apply })).toMatchObject({ ok: false, changed: 0, line: 'NO-GO — the registry reg has no tenant 1, which this shell takes for the environment-wired one: IMPLICIT_TENANT_ID is not what the service has. Nothing was changed.' });
      quiet(e);
      // … or names a row that is not the wired tenant's
      e = engine({ wired: [{ id: 1, slug: 'platform' }] });
      expect(await run(e, { apply })).toMatchObject({ ok: false, changed: 0, line: 'NO-GO — tenant 1 on the registry reg has the slug platform, not firm: this shell\'s IMPLICIT_TENANT_ID or TENANT_SLUG does not name the environment-wired tenant. Nothing was changed.' });
      quiet(e);
      // the id is compared only after: the schema's row under the shell's id with ANOTHER slug is not "the wired tenant, nothing to do"
      e = engine({ owners: [{ id: 1, slug: 'platform' }], wired: [{ id: 1, slug: 'platform' }] });
      expect((await run(e, { apply })).line).toMatch(/^NO-GO — tenant 1 on the registry reg has the slug platform, not firm/);
      quiet(e);
    }
  });

  test('CHECK on a blank tenant: the plan, GO, and SELECTs only', async () => {
    const e = engine();
    const r = await run(e);
    expect(r).toMatchObject({ ok: true, changed: 0, line: 'GO — CHECK passed, nothing written: 8 row(s) to write (0 left as the tenant has them). Next: node scripts/tenantStarterSeed.js --apply' });
    expect(r.lines.filter((l) => /^ {2}would write: /.test(l))).toEqual([
      '  would write: setting firm_closed_days = []',
      `  would write: setting storage_folders = ${starter.SETTINGS[1].value.slice(0, 57)}...`,
      '  would write: one pipeline ("Intake", role intake) with 3 stages (New, In progress, Closed)',
      '  would write: one appointment type ("Meeting", 30 minutes)',
    ]);
    expect(e.writes()).toEqual([]);
    expect(e.t).toEqual({ app_settings: [], pipeline_templates: [], pipeline_stages: [], calendar_item_types: [], calendar_type_options: [] });
  });

  test('--apply: one transaction, 8 rows, verified before the COMMIT; a second run has nothing to do', async () => {
    const e = engine();
    const r = await run(e, { apply: true });
    expect(r).toMatchObject({ ok: true, changed: 8, line: 'GO — applied and verified: 8 row(s) written for tenant 2 (0 left as the tenant has them).' });
    const w = e.writes();
    expect([w[0], w[w.length - 1], w.length]).toEqual(['START TRANSACTION', 'COMMIT', 10]);
    expect(w.slice(1, -1).every((s) => /^INSERT INTO /.test(s))).toBe(true);
    expect(e.t.pipeline_stages.length).toBe(3);
    for (const apply of [false, true]) {
      const before = e.sent.length;
      const again = await run(e, { apply });
      expect(again).toMatchObject({ ok: true, changed: 0, line: 'GO — nothing to do: tenant 2 has every starter row or its own in their place (4 left as the tenant has them).' });
      expect(e.sent.slice(before).filter((s) => !/^(SELECT|SET SESSION)/.test(s))).toEqual([]);
    }
  });

  test('a tenant with its own pipeline and its own closed days keeps them; only what is missing is written', async () => {
    const own = { app_settings: [{ key: 'firm_closed_days', value: '[{"id":"sat"}]' }], pipeline_templates: [{ id: 1, name: 'Ours' }], pipeline_stages: [] };
    const e = engine({ tables: JSON.parse(JSON.stringify(own)) });
    const r = await run(e, { apply: true });
    expect(r).toMatchObject({ ok: true, changed: 3, line: 'GO — applied and verified: 3 row(s) written for tenant 2 (2 left as the tenant has them).' });
    expect(r.lines).toContain('  = left as it is — setting firm_closed_days: the tenant has its own row');
    expect(r.lines).toContain('  = left as it is — pipeline: pipeline_templates holds 1 row(s)');
    expect(e.t.app_settings[0]).toEqual(own.app_settings[0]);
    expect([e.t.pipeline_templates, e.t.pipeline_stages]).toEqual([own.pipeline_templates, []]);
    expect(e.t.calendar_item_types.length).toBe(1);
  });

  test('a missing table: NO-GO in both modes, nothing written', async () => {
    for (const apply of [false, true]) {
      const e = engine({ tables: { pipeline_stages: undefined } });
      const r = await run(e, { apply });
      expect(r).toMatchObject({ ok: false, changed: 0 });
      expect(r.line).toMatch(/^NO-GO — this schema lacks a table the starter rows go into/);
      expect(r.lines).toContain('  ✗ the schema has no `pipeline_stages` table');
      expect(e.writes()).toEqual([]);
    }
  });

  test('an INSERT that fails: rolled back, NO-GO, the tenant is as it was', async () => {
    const e = engine({ fail: { 'INSERT INTO `tenant_db`\\.`calendar_type_options`': 'ER_TEST_REFUSED' } });
    const r = await run(e, { apply: true });
    expect(r).toMatchObject({ ok: false, changed: 0 });
    expect(r.line).toMatch(/^NO-GO — not written \(ER_TEST_REFUSED: refused by the test\)\. The transaction was rolled back; nothing was changed\.$/);
    expect(e.writes().slice(-1)).toEqual(['ROLLBACK']);
    expect(e.writes()).not.toContain('COMMIT');
    expect(e.t).toEqual({ app_settings: [], pipeline_templates: [], pipeline_stages: [], calendar_item_types: [], calendar_type_options: [] });
  });

  test('rows that do not read back before the COMMIT: rolled back, NO-GO', async () => {
    const e = engine();
    // a server that answers the settings INSERTs and keeps nothing
    const conn = { query: async (sql, values) => (/INSERT INTO `tenant_db`\.`app_settings`/.test(sql) ? [{ affectedRows: 1 }] : e.conn.query(sql, values)) };
    const lines = [];
    const r = await script.run(conn, { apply: true, masterDb: MASTER, implicitId: 1, implicitSlug: 'firm', say: (l) => lines.push(l) });
    expect(r).toMatchObject({ ok: false, changed: 0, line: 'NO-GO — not written (READ_BACK: the rows do not read back). The transaction was rolled back; nothing was changed.' });
    expect(e.writes().slice(-1)).toEqual(['ROLLBACK']);
    expect(e.writes()).not.toContain('COMMIT');
    expect(e.t).toEqual({ app_settings: [], pipeline_templates: [], pipeline_stages: [], calendar_item_types: [], calendar_type_options: [] });
  });

  test('a COMMIT that does not answer: NOT known, and no ROLLBACK is claimed', async () => {
    const e = engine({ fail: { '^COMMIT$': 'PROTOCOL_CONNECTION_LOST' } });
    const r = await run(e, { apply: true });
    expect(r).toMatchObject({ ok: false, changed: 0, line: 'NO-GO — the COMMIT failed (PROTOCOL_CONNECTION_LOST): it is NOT known whether the rows were written. Run node scripts/tenantStarterSeed.js (CHECK) to read them.' });
    expect(e.writes()).not.toContain('ROLLBACK');
  });
});

describe('where it is wired', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  test('provisioning writes the starter only in the run that inserts every seed user, inside the seed transaction', () => {
    const src = read('services/platform/provisionTenant.js');
    const seed = src.slice(src.indexOf("    name: 'seed',"), src.indexOf("    name: 'verify',"));
    expect((src.match(/starter\.write\(/g) || []).length).toBe(1);
    const tx = seed.slice(seed.indexOf('await withTransaction(ctx, async (conn) => {'), seed.indexOf('      } finally {'));
    expect(tx).toContain(`          if (users.length === SEED_USERS.length) {
            const plan = await starter.pending(ctx.send, db);
            if (plan.problems.length) throw coded('STARTER_NOT_READY', plan.problems.join('; '));
            started = { rows: await starter.write(ctx.send, db, plan) };
          }`);
    // verify never asks for a starter row: the seed list it reads is the same eleven keys
    expect(src.slice(src.indexOf('function seedSettings(ctx)'), src.indexOf('const ENABLED ='))).not.toMatch(/firm_closed_days|storage_folders/);
    expect(src.slice(src.indexOf('async function verifyFaults'), src.indexOf('const STEPS') > 0 ? src.indexOf('const STEPS') : undefined)).not.toMatch(/starter/i);
  });
  test('the runner takes the script: schema and port from the environment, an --apply mode, not on its deny list', () => {
    const runner = require('../services/platform/migrateTenants');
    const found = runner.resolveScript('scripts/tenantStarterSeed.js');
    expect(found.problem).toBeUndefined();
    expect([runner.takesSchemaFromEnv(found.source), runner.hasApplyMode(found.source), runner.readsPortFromEnv(found.source)]).toEqual([true, true, true]);
    expect(runner.DENIED_SCRIPTS.some((re) => re.test('tenantStarterSeed.js'))).toBe(false);
  });
});
