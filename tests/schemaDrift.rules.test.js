// tests/schemaDrift.rules.test.js
//
// services/platform/schemaDrift.js without a database (tenancy PC2.5): the
// comparison over hand-built snapshots — every class of finding, the
// custom-column rule in both directions, a custom column nothing accounts
// for, the table the template leaves out, the trigger the template rewrites,
// the order of the findings, the counts and the caps — and the readers over a
// handle that answers the module's own statements (tests/helpers/
// schemaDriftFake.js): what is taken out of the text, an account that cannot
// see, one read out on a handle at a time, the time limits.
// What a real server answers: tests/schemaDrift.mysql.test.js.
//
// Every name is made up (schemas yc_*).
'use strict';

const fs = require('fs');
const path = require('path');

const drift = require('../services/platform/schemaDrift');
const template = require('../services/platform/schemaTemplate');
const fake = require('./helpers/schemaDriftFake');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'services', 'platform', 'schemaDrift.js'), 'utf8');
const CUSTOM = (columns = [], indexes = []) => ({ tables: ['cases', 'contacts'], columns, indexes });
const both = (change) => { const ref = fake.base(); const ten = fake.base(); change(ref, ten); return drift.diff(ref, ten, { refCustom: CUSTOM(), tenantCustom: CUSTOM() }); };
const one = (change) => { const f = both(change); expect(f).toHaveLength(1); return f[0]; };

afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

describe('diff: two schemas that are the same', () => {
  test('no finding; a column\'s position, and the order anything was read in, are not compared', () => {
    expect(both(() => {})).toEqual([]);
    expect(both((ref, ten) => {
      ten.columns.cases = Object.fromEntries(Object.entries(ten.columns.cases).reverse());
      ten.tables = Object.fromEntries(Object.entries(ten.tables).reverse());
      ten.indexes.cases = Object.fromEntries(Object.entries(ten.indexes.cases).reverse());
    })).toEqual([]);
  });
});

describe('diff: every class', () => {
  test('a table on one side only — and nothing inside it is reported again', () => {
    expect(both((ref, ten) => { delete ten.tables.log; delete ten.columns.log; delete ten.indexes.log; })).toEqual([{ class: 'missing_table', object: 'log', detail: 'tenant 1 has it, this tenant does not' }]);
    expect(both((ref) => { delete ref.tables.log; delete ref.columns.log; delete ref.indexes.log; })).toEqual([{ class: 'extra_table', object: 'log', detail: 'this tenant has it, tenant 1 does not' }]);
  });

  test('a table\'s engine or collation', () => {
    expect(one((ref, ten) => { ten.tables.log.engine = 'MyISAM'; })).toEqual({ class: 'table_differs', object: 'log', detail: 'engine: InnoDB → MyISAM' });
    expect(one((ref, ten) => { ten.tables.log.collation = 'utf8mb4_bin'; })).toEqual({ class: 'table_differs', object: 'log', detail: 'collation: utf8mb4_general_ci → utf8mb4_bin' });
  });

  test('a column on one side only', () => {
    expect(one((ref, ten) => { delete ten.columns.log.log_data; })).toEqual({ class: 'missing_column', object: 'log.log_data', detail: 'tenant 1 has it, this tenant does not' });
    expect(one((ref) => { delete ref.columns.log.log_data; })).toEqual({ class: 'extra_column', object: 'log.log_data', detail: 'this tenant has it, tenant 1 does not' });
  });

  test.each([
    ['type', 'varchar(255)', 'type: varchar(100) → varchar(255)'],
    ['nullable', 'YES', 'nullable: NO → YES'],
    ['dflt', 'unnamed', 'dflt:  → unnamed'],
    ['extra', 'INVISIBLE', 'extra:  → INVISIBLE'],
    ['charset', 'latin1', 'charset: utf8mb4 → latin1'],
    ['collation', 'utf8mb4_bin', 'collation: utf8mb4_general_ci → utf8mb4_bin'],
    ['expr', 'upper(`x`)', 'expr:  → upper(`x`)'],
  ])('a column whose %s differs', (attr, value, detail) => {
    expect(one((ref, ten) => { ten.columns.cases.case_name[attr] = value; })).toEqual({ class: 'column_differs', object: 'cases.case_name', detail });
  });

  test('a default that is NULL on one side is "none", and several attributes are one finding', () => {
    expect(one((ref, ten) => { ten.columns.cases.case_name.dflt = null; ten.columns.cases.case_name.type = 'text'; })).toEqual({ class: 'column_differs', object: 'cases.case_name', detail: 'type: varchar(100) → text; dflt:  → none' });
  });

  test('an index on one side only, and one that differs: uniqueness, the columns and their order, a sub-part', () => {
    expect(one((ref, ten) => { delete ten.indexes.cases.idx_case_name; })).toEqual({ class: 'missing_index', object: 'cases.idx_case_name', detail: 'tenant 1 has it, this tenant does not' });
    expect(one((ref) => { delete ref.indexes.cases.idx_case_name; })).toEqual({ class: 'extra_index', object: 'cases.idx_case_name', detail: 'this tenant has it, tenant 1 does not' });
    expect(one((ref, ten) => { ten.indexes.cases.idx_case_name.unique = true; })).toMatchObject({ class: 'index_differs', object: 'cases.idx_case_name', detail: 'unique: false → true' });
    expect(one((ref, ten) => { ref.indexes.cases.idx_case_name = fake.index(['case_name', 'case_contact']); ten.indexes.cases.idx_case_name = fake.index(['case_contact', 'case_name']); }).class).toBe('index_differs');
    expect(one((ref, ten) => { ten.indexes.cases.idx_case_name.parts[0].subPart = 20; }).class).toBe('index_differs');
    expect(one((ref, ten) => { ten.indexes.cases.idx_case_name.visible = 'NO'; }).detail).toBe('visible: YES → NO');
  });

  test('a foreign key: missing, only here, a rule, the referenced column', () => {
    expect(one((ref, ten) => { delete ten.fks.cases; })).toEqual({ class: 'fk_differs', object: 'cases.fk_case_contact', detail: 'only on tenant 1' });
    expect(one((ref) => { delete ref.fks.cases; })).toEqual({ class: 'fk_differs', object: 'cases.fk_case_contact', detail: 'only on this tenant' });
    expect(one((ref, ten) => { ten.fks.cases.fk_case_contact.onDelete = 'CASCADE'; })).toEqual({ class: 'fk_differs', object: 'cases.fk_case_contact', detail: 'onDelete: SET NULL → CASCADE' });
    expect(one((ref, ten) => { ten.fks.cases.fk_case_contact.refColumns = ['contact_name']; }).detail).toBe('refColumns: ["contact_id"] → ["contact_name"]');
    expect(one((ref, ten) => { ten.fks.cases.fk_case_contact.elsewhere = true; }).detail).toBe('elsewhere: false → true');
  });

  test('a CHECK constraint', () => {
    expect(one((ref, ten) => { delete ten.checks.cases; })).toEqual({ class: 'check_differs', object: 'cases.chk_case_name', detail: 'only on tenant 1' });
    expect(one((ref, ten) => { ten.checks.cases.chk_case_name.enforced = 'NO'; })).toEqual({ class: 'check_differs', object: 'cases.chk_case_name', detail: 'enforced: YES → NO' });
    expect(one((ref, ten) => { ten.checks.cases.chk_case_name.clause = '(1 = 1)'; }).class).toBe('check_differs');
  });

  test('a trigger: its body is named by two short hashes, never quoted', () => {
    const f = one((ref, ten) => { ten.triggers.after_case_insert.body = 'BEGIN\n  SET @secret_looking = 1;\nEND'; });
    expect(f).toMatchObject({ class: 'trigger_differs', object: 'trigger.after_case_insert' });
    expect(f.detail).toMatch(/^body differs \(tenant 1 [0-9a-f]{8}, this tenant [0-9a-f]{8}\)$/);
    expect(one((ref, ten) => { delete ten.triggers.after_case_insert; })).toEqual({ class: 'trigger_differs', object: 'trigger.after_case_insert', detail: 'only on tenant 1' });
    expect(one((ref) => { delete ref.triggers.after_case_insert; })).toEqual({ class: 'trigger_differs', object: 'trigger.after_case_insert', detail: 'only on this tenant' });
    expect(one((ref, ten) => { ten.triggers.after_case_insert.timing = 'BEFORE'; }).detail).toBe('timing: AFTER → BEFORE');
  });

  test('a view', () => {
    const f = one((ref, ten) => { ten.views.case_names.definition = 'select 1 AS `one`'; });
    expect(f).toMatchObject({ class: 'view_differs', object: 'view.case_names' });
    expect(f.detail).toMatch(/^definition differs \(tenant 1 [0-9a-f]{8}, this tenant [0-9a-f]{8}\)$/);
    expect(one((ref, ten) => { delete ten.views.case_names; })).toEqual({ class: 'view_differs', object: 'view.case_names', detail: 'only on tenant 1' });
  });

  test('a comment, of a column and of a table: its own class, and not a difference of the column', () => {
    expect(one((ref, ten) => { ten.columns.cases.case_name.comment = 'Another.'; })).toEqual({ class: 'comment_differs', object: 'cases.case_name', detail: 'comment: The name shown. → Another.' });
    expect(one((ref, ten) => { ten.tables.cases.comment = ''; })).toEqual({ class: 'comment_differs', object: 'cases', detail: 'comment: One row per case. → ' });
  });

  test('a long value in a detail is cut', () => {
    const f = one((ref, ten) => { ten.columns.cases.case_name.dflt = 'x'.repeat(500); });
    expect(f.detail.length).toBeLessThan(200);
    expect(f.detail.endsWith('…')).toBe(true);
  });
});

describe('diff: custom-field columns', () => {
  const cf = () => fake.text('varchar(255)', { nullable: 'YES', extra: 'VIRTUAL GENERATED', expr: "json_value(`custom`, _utf8mb4\\'$.cf_court\\' returning char(255))" });
  const withCol = (snap, table, name, column = cf()) => { snap.columns[table][name] = column; return snap; };

  test('a column the TENANT\'s own field definitions account for is not drift; neither is its index', () => {
    const ten = withCol(fake.base(), 'cases', 'cf_court');
    ten.indexes.cases.idx_cf_court = fake.index(['cf_court']);
    expect(drift.diff(fake.base(), ten, { refCustom: CUSTOM(), tenantCustom: CUSTOM(['cases.cf_court'], ['cases.idx_cf_court']) })).toEqual([]);
  });

  test('a column TENANT 1\'s field definitions account for, which the tenant lacks, is not drift', () => {
    const ref = withCol(fake.base(), 'contacts', 'cf_clio_id');
    ref.indexes.contacts.idx_cf_clio_id = fake.index(['cf_clio_id']);
    expect(drift.diff(ref, fake.base(), { refCustom: CUSTOM(['contacts.cf_clio_id'], ['contacts.idx_cf_clio_id']), tenantCustom: CUSTOM() })).toEqual([]);
  });

  test('the same name on both sides, each accounted for by its own side, is not compared — a field is each firm\'s own', () => {
    const ref = withCol(fake.base(), 'cases', 'cf_court');
    const ten = withCol(fake.base(), 'cases', 'cf_court', fake.col('decimal(18,4)', { nullable: 'YES', extra: 'VIRTUAL GENERATED' }));
    expect(drift.diff(ref, ten, { refCustom: CUSTOM(['cases.cf_court']), tenantCustom: CUSTOM(['cases.cf_court']) })).toEqual([]);
  });

  test('a cf_ column NO field definition of its own schema accounts for is reported, once, as orphan_custom — on either side', () => {
    const ten = withCol(fake.base(), 'cases', 'cf_left_behind');
    expect(drift.diff(fake.base(), ten, { refCustom: CUSTOM(), tenantCustom: CUSTOM(['cases.cf_other']) })).toEqual([
      { class: 'orphan_custom', object: 'cases.cf_left_behind', detail: 'on this tenant: no active field definition accounts for this column' },
    ]);
    const ref = withCol(fake.base(), 'cases', 'cf_left_behind');
    expect(drift.diff(ref, fake.base(), { refCustom: CUSTOM(), tenantCustom: CUSTOM() })).toEqual([
      { class: 'orphan_custom', object: 'cases.cf_left_behind', detail: 'on tenant 1: no active field definition accounts for this column' },
    ]);
    // the other side's definition does not account for this side's column
    const f = drift.diff(withCol(fake.base(), 'cases', 'cf_court'), withCol(fake.base(), 'cases', 'cf_court'), { refCustom: CUSTOM(['cases.cf_court']), tenantCustom: CUSTOM() });
    expect(f).toEqual([{ class: 'orphan_custom', object: 'cases.cf_court', detail: 'on this tenant: no active field definition accounts for this column' }]);
  });

  test('an index over custom columns only that NO field definition accounts for is reported too — the field is not indexed, or the index is not the reconciler\'s', () => {
    const ten = withCol(fake.base(), 'cases', 'cf_court');
    ten.indexes.cases.idx_cf_court = fake.index(['cf_court']);
    // the column is accounted for, its field is not indexed: the reconciler would drop the index
    expect(drift.diff(fake.base(), ten, { refCustom: CUSTOM(), tenantCustom: CUSTOM(['cases.cf_court']) })).toEqual([
      { class: 'orphan_custom', object: 'cases.idx_cf_court', detail: 'on this tenant: no active field definition accounts for this index' },
    ]);
    // an index of another name over the same column, beside the accounted one
    ten.indexes.cases.by_hand = fake.index(['cf_court']);
    expect(drift.diff(fake.base(), ten, { refCustom: CUSTOM(), tenantCustom: CUSTOM(['cases.cf_court'], ['cases.idx_cf_court']) }).map((x) => [x.class, x.object])).toEqual([['orphan_custom', 'cases.by_hand']]);
    // on the reference it is said of tenant 1; the name is matched without regard to case; an index on another table accounts for nothing
    const ref = withCol(fake.base(), 'cases', 'cf_court');
    ref.indexes.cases.IDX_CF_Court = fake.index(['cf_court']);
    expect(drift.diff(ref, fake.base(), { refCustom: CUSTOM(['cases.cf_court'], ['cases.idx_cf_court']), tenantCustom: CUSTOM() })).toEqual([]);
    expect(drift.diff(ref, fake.base(), { refCustom: CUSTOM(['cases.cf_court'], ['contacts.idx_cf_court']), tenantCustom: CUSTOM() })).toEqual([
      { class: 'orphan_custom', object: 'cases.IDX_CF_Court', detail: 'on tenant 1: no active field definition accounts for this index' },
    ]);
    // an orphan column with its index: both, and counted as orphans — never as behind or ahead
    const both = withCol(fake.base(), 'cases', 'cf_stray');
    both.indexes.cases.idx_cf_stray = fake.index(['cf_stray']);
    const found = drift.diff(fake.base(), both, { refCustom: CUSTOM(), tenantCustom: CUSTOM() });
    expect(found.map((x) => x.object)).toEqual(['cases.cf_stray', 'cases.idx_cf_stray']);
    expect(drift.summary(found)).toMatchObject({ behind: 0, ahead: 0, orphans: 2 });
    // an index that also covers an ordinary column is an ordinary index: compared, not judged here
    const mixed = withCol(fake.base(), 'cases', 'cf_court');
    mixed.indexes.cases.idx_mixed = fake.index(['case_name', 'cf_court']);
    expect(drift.diff(fake.base(), mixed, { refCustom: CUSTOM(), tenantCustom: CUSTOM(['cases.cf_court']) }).map((x) => [x.class, x.object])).toEqual([['extra_index', 'cases.idx_mixed']]);
  });

  test('a definition on another table does not account for it; the name is matched without regard to case', () => {
    const ten = withCol(fake.base(), 'cases', 'cf_court');
    expect(drift.diff(fake.base(), ten, { refCustom: CUSTOM(), tenantCustom: CUSTOM(['contacts.cf_court']) }).map((x) => x.class)).toEqual(['orphan_custom']);
    const upper = withCol(fake.base(), 'cases', 'CF_Court');
    expect(drift.diff(fake.base(), upper, { refCustom: CUSTOM(), tenantCustom: CUSTOM(['cases.cf_court']) })).toEqual([]);
  });

  test('an index that also covers an ordinary column is still compared; a cf_ column on a table that holds no fields is an ordinary column', () => {
    const ten = withCol(fake.base(), 'cases', 'cf_court');
    ten.indexes.cases.idx_mixed = fake.index(['case_name', 'cf_court']);
    expect(drift.diff(fake.base(), ten, { refCustom: CUSTOM(), tenantCustom: CUSTOM(['cases.cf_court']) })).toEqual([{ class: 'extra_index', object: 'cases.idx_mixed', detail: 'this tenant has it, tenant 1 does not' }]);
    const log = fake.base();
    log.columns.log.cf_note = cf();
    expect(drift.diff(fake.base(), log, { refCustom: CUSTOM(), tenantCustom: CUSTOM() })).toEqual([{ class: 'extra_column', object: 'log.cf_note', detail: 'this tenant has it, tenant 1 does not' }]);
  });

  test('with no field definitions handed in, nothing is treated as custom', () => {
    expect(drift.diff(fake.base(), withCol(fake.base(), 'cases', 'cf_court')).map((x) => x.class)).toEqual(['extra_column']);
  });

  test('customOf: the reconciler\'s own plan says which columns and indexes the definitions account for', () => {
    const defs = [
      { entity: 'case', field_key: 'cf_court', field_type: 'text', indexed: 1 },
      { entity: 'case', field_key: 'cf_tags', field_type: 'multiselect', indexed: 1 },     // a JSON column is never indexed
      { entity: 'contact', field_key: 'cf_clio_id', field_type: 'number', indexed: 0 },
      { entity: 'contact', field_key: 'not_a_key', field_type: 'text', indexed: 0 },        // refused by the reconciler: accounts for nothing
      { entity: 'contact', field_key: 'cf_odd', field_type: 'no_such_type', indexed: 0 },
    ];
    expect(drift.customOf(defs)).toEqual({ tables: ['cases', 'contacts'], columns: ['cases.cf_court', 'cases.cf_tags', 'contacts.cf_clio_id'], indexes: ['cases.idx_cf_court'] });
    expect(drift.customOf([])).toEqual({ tables: ['cases', 'contacts'], columns: [], indexes: [] });
  });
});

describe('diff: what two healthy schemas differ in', () => {
  test('the table the template leaves out is ignored whole — its columns, indexes, triggers and custom columns', () => {
    expect(drift.IGNORED_TABLES).toEqual([template.LEFT_OUT_TABLE]);
    const ref = fake.base();
    ref.tables.test = { engine: 'InnoDB', collation: 'utf8mb4_general_ci', comment: '' };
    ref.columns.test = { id: fake.col('int') };
    ref.indexes.test = { PRIMARY: fake.index(['id'], { unique: true }) };
    ref.triggers.test_insert = { table: 'test', timing: 'BEFORE', event: 'INSERT', body: 'SET NEW.id = 1' };
    expect(drift.diff(ref, fake.base(), { refCustom: CUSTOM(), tenantCustom: CUSTOM() })).toEqual([]);
    // and only that table: any other is a finding
    ref.tables.test2 = ref.tables.test;
    expect(drift.diff(ref, fake.base(), { refCustom: CUSTOM(), tenantCustom: CUSTOM() }).map((x) => [x.class, x.object])).toEqual([['missing_table', 'test2']]);
  });

  test('only the TABLE of that name is ignored: a column, an index, a key, a check, a trigger or a view called `test` on a real table is compared like any other', () => {
    const NAME = template.LEFT_OUT_TABLE;
    const withNamed = () => {
      const snap = fake.base();
      snap.columns.log[NAME] = fake.col('int');
      snap.indexes.log[NAME] = fake.index(['log_id']);
      snap.fks.log = { [NAME]: { columns: ['log_id'], refTable: 'cases', refColumns: ['case_id'], elsewhere: false, onUpdate: 'NO ACTION', onDelete: 'CASCADE' } };
      snap.checks.log = { [NAME]: { clause: '(`log_id` > 0)', enforced: 'YES' } };
      snap.triggers[NAME] = { table: 'log', timing: 'BEFORE', event: 'INSERT', body: 'SET NEW.log_id = 1' };
      snap.views[NAME] = { definition: 'select 1 AS `one`', security: 'DEFINER' };
      return snap;
    };
    const args = { refCustom: CUSTOM(), tenantCustom: CUSTOM() };
    expect(drift.diff(withNamed(), withNamed(), args)).toEqual([]);
    expect(drift.diff(withNamed(), fake.base(), args).map((x) => [x.class, x.object])).toEqual([
      ['missing_column', `log.${NAME}`], ['missing_index', `log.${NAME}`], ['fk_differs', `log.${NAME}`], ['check_differs', `log.${NAME}`], ['trigger_differs', `trigger.${NAME}`], ['view_differs', `view.${NAME}`],
    ]);
    expect(drift.diff(fake.base(), withNamed(), args).map((x) => [x.class, x.object])).toEqual([
      ['extra_column', `log.${NAME}`], ['extra_index', `log.${NAME}`], ['fk_differs', `log.${NAME}`], ['check_differs', `log.${NAME}`], ['trigger_differs', `trigger.${NAME}`], ['view_differs', `view.${NAME}`],
    ]);
    const changed = withNamed();
    changed.columns.log[NAME] = fake.col('bigint');
    changed.views[NAME].definition = 'select 2 AS `two`';
    expect(drift.diff(withNamed(), changed, args).map((x) => [x.class, x.object])).toEqual([['column_differs', `log.${NAME}`], ['view_differs', `view.${NAME}`]]);
  });

  // tenant 1's words of the one trigger the template rewrites: each of the four edits matches it once
  const TENANT_1_BODY = [
    'BEGIN',
    '    DECLARE log_data TEXT;',
    '    SET log_data = JSON_OBJECT();',
    '    IF JSON_LENGTH(log_data) > 1 THEN',
    "        INSERT INTO log (log_date, log_link, log_by, log_data) VALUES (CONVERT_TZ(NOW(), 'UTC', 'Invented/Zone'), NEW.contact_id, 1, log_data);",
    '    END IF;',
    'END',
  ].join('\n');
  const trigger = (body) => ({ table: 'contacts', timing: 'AFTER', event: 'UPDATE', body });

  test('the contacts trigger: tenant 1\'s body is compared in the template\'s words', () => {
    const rewritten = template.tenantTriggerText(TENANT_1_BODY);
    expect(rewritten).not.toBeNull();
    expect(rewritten).not.toBe(TENANT_1_BODY);
    expect(rewritten).not.toContain('Invented/Zone');
    const ref = fake.base(); const ten = fake.base();
    ref.triggers[template.TRIGGER_FIX.trigger] = trigger(TENANT_1_BODY);
    ten.triggers[template.TRIGGER_FIX.trigger] = trigger(rewritten);
    expect(drift.diff(ref, ten)).toEqual([]);
    // a tenant that still has tenant 1's words is behind the template
    ten.triggers[template.TRIGGER_FIX.trigger] = trigger(TENANT_1_BODY);
    expect(drift.diff(ref, ten).map((x) => [x.class, x.object])).toEqual([['trigger_differs', 'trigger.after_contact_update']]);
    // and the rewrite is for that trigger alone
    const other = fake.base(); const same = fake.base();
    other.triggers.another = trigger(TENANT_1_BODY); same.triggers.another = trigger(rewritten);
    expect(drift.diff(other, same).map((x) => x.class)).toEqual(['trigger_differs']);
  });

  test('a reference trigger that is not tenant 1\'s version is compared as it stands — nothing is guessed', () => {
    const rewritten = template.tenantTriggerText(TENANT_1_BODY);
    expect(template.tenantTriggerText(rewritten)).toBeNull();
    const ref = fake.base(); const ten = fake.base();
    ref.triggers[template.TRIGGER_FIX.trigger] = trigger(rewritten);
    ten.triggers[template.TRIGGER_FIX.trigger] = trigger(rewritten);
    expect(drift.diff(ref, ten)).toEqual([]);
    expect(template.tenantTriggerText(TENANT_1_BODY.replace('NEW.contact_id, 1, log_data', 'NEW.contact_id, 7, log_data'))).toBeNull();
  });

  test('tenantTriggerText is the template\'s own edit: the trigger of the committed dump, built by buildTemplate, is what it gives', () => {
    const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    const raw = template.splitSql(dump).find((s) => s.startsWith('CREATE TRIGGER `' + template.TRIGGER_FIX.trigger + '`'));
    const built = template.buildTemplate(dump).statements.find((s) => s.kind === 'trigger' && s.name === template.TRIGGER_FIX.trigger).sql;
    expect(template.tenantTriggerText(raw)).toBe(built);
  });
});

describe('diff: order, counts, caps', () => {
  const messy = () => both((ref, ten) => {
    ten.tables.zebra = ten.tables.log; ten.tables.apple = ten.tables.log;
    delete ten.columns.log.log_data;
    ten.columns.cases.case_name.type = 'text';
    ten.columns.cases.case_name.comment = 'x';
    ten.columns.cases.cf_stray = fake.col('int');
    delete ten.indexes.cases.idx_case_name;
    ten.indexes.contacts.idx_new = fake.index(['contact_name']);
    delete ten.triggers.after_case_insert;
    ten.views.case_names.security = 'INVOKER';
    delete ref.tables.contacts;
  });

  test('by class in the fixed order, then by object — the same list however the snapshots were built', () => {
    const f = messy();
    expect(f.map((x) => `${x.class} ${x.object}`)).toEqual([
      'extra_table apple', 'extra_table contacts', 'extra_table zebra',
      'missing_column log.log_data', 'column_differs cases.case_name', 'missing_index cases.idx_case_name',
      'trigger_differs trigger.after_case_insert', 'view_differs view.case_names',
      'comment_differs cases.case_name', 'orphan_custom cases.cf_stray',
    ]);
    expect(JSON.stringify(messy())).toBe(JSON.stringify(f));
    expect(drift.CLASSES).toEqual(['missing_table', 'extra_table', 'table_differs', 'missing_column', 'extra_column', 'column_differs', 'missing_index', 'extra_index', 'index_differs', 'fk_differs', 'check_differs', 'trigger_differs', 'view_differs', 'comment_differs', 'orphan_custom']);
  });

  test('summary: behind is what is missing or differs, ahead what is only here; a comment and a stray custom column are neither', () => {
    expect(drift.summary(messy())).toEqual({
      byClass: { extra_table: 3, missing_column: 1, column_differs: 1, missing_index: 1, trigger_differs: 1, view_differs: 1, comment_differs: 1, orphan_custom: 1 },
      behind: 5, ahead: 3, comments: 1, orphans: 1, total: 10,
    });
    expect(drift.summary([])).toEqual({ byClass: {}, behind: 0, ahead: 0, comments: 0, orphans: 0, total: 0 });
    expect(drift.BEHIND).toEqual(['missing_table', 'table_differs', 'missing_column', 'column_differs', 'missing_index', 'index_differs', 'fk_differs', 'check_differs', 'trigger_differs', 'view_differs']);
    expect(drift.AHEAD).toEqual(['extra_table', 'extra_column', 'extra_index']);
    for (const cls of drift.CLASSES) {
      const s = drift.summary([{ class: cls, object: 'o', detail: 'd' }]);
      expect([cls, s.behind, s.ahead, s.comments, s.orphans]).toEqual([cls, drift.BEHIND.includes(cls) ? 1 : 0, drift.AHEAD.includes(cls) ? 1 : 0, cls === 'comment_differs' ? 1 : 0, cls === 'orphan_custom' ? 1 : 0]);
    }
  });

  test('cap: the first n, the total, how many are left out', () => {
    const f = messy();
    expect(drift.cap(f, 4)).toEqual({ shown: f.slice(0, 4), total: 10, more: 6 });
    expect(drift.cap(f, 50)).toEqual({ shown: f, total: 10, more: 0 });
    expect(drift.cap([], 5)).toEqual({ shown: [], total: 0, more: 0 });
  });
});

describe('snapshot: what is read, and what is taken out', () => {
  test('a snapshot is the schema: tables without the views, columns of tables only, index and key columns in their own order', async () => {
    const h = fake.handle(fake.base());
    expect(await drift.snapshot(h)).toEqual(fake.base());
    expect(h.sent.map((a) => h.keyOf(a.sql))).toEqual(['self', 'grants', 'tables', 'columns', 'indexes', 'fkColumns', 'fkRules', 'checks', 'triggers', 'views']);
    const two = fake.base();
    two.indexes.cases.idx_two = fake.index(['case_name', 'case_contact', 'case_id']);
    two.fks.cases.fk_two = { columns: ['case_id', 'case_contact'], refTable: 'contacts', refColumns: ['contact_id', 'contact_name'], elsewhere: false, onUpdate: 'CASCADE', onDelete: 'CASCADE' };
    expect(await drift.snapshot(fake.handle(two))).toEqual(two);
  });

  test('every statement is an object with the driver\'s limit, a text the server ends itself, and no value on a tenant\'s own handle', async () => {
    const h = fake.handle(fake.base());
    await drift.read(h);
    expect(h.sent).toHaveLength(11);
    for (const a of h.sent) {
      expect([a.timeout, a.values]).toEqual([drift.STATEMENT_MS, []]);
      // SHOW takes no hint: the grants are the one statement only the driver's limit bounds
      if (a.sql !== 'SHOW GRANTS') expect(a.sql).toMatch(/^SELECT \/\*\+ MAX_EXECUTION_TIME\(3000\) \*\/ /);
    }
    expect(h.sent.filter((a) => !/MAX_EXECUTION_TIME/.test(a.sql)).map((a) => a.sql)).toEqual(['SHOW GRANTS']);
    expect([drift.STATEMENT_SERVER_MS, drift.STATEMENT_SERVER_MS < drift.STATEMENT_MS, drift.READ_MS < drift.CHECK_MS]).toEqual([3000, true, true]);
    const schemaReads = (SQL) => Object.entries(SQL).filter(([k]) => k !== 'grants').map(([, sql]) => sql);
    expect(schemaReads(drift.OWN_SQL)).toHaveLength(9);
    for (const sql of schemaReads(drift.OWN_SQL)) { expect(sql).not.toContain('?'); expect(sql).toContain('DATABASE()'); }
    for (const sql of schemaReads(drift.NAMED_SQL)) { expect(sql).toContain('?'); expect(sql).not.toContain('DATABASE()'); }
    expect(Object.keys(drift.OWN_SQL)).toEqual(Object.keys(drift.NAMED_SQL));
  });

  test('on the operator\'s connection the schema is a bound value, in every statement, and the field definitions are read from that schema', async () => {
    const h = fake.handle(fake.base(), { named: true, own: 'yc_named' });
    await drift.read(h, 'yc_named');
    for (const a of h.sent.slice(0, 10)) {
      expect(a.values.length).toBe((a.sql.match(/\?/g) || []).length);
      expect(a.values.every((v) => v === 'yc_named')).toBe(true);
      // the grants are the session's own: they name no schema
      expect(a.values.length > 0).toBe(a.sql !== 'SHOW GRANTS');
    }
    expect(h.sent[10].sql).toBe('SELECT /*+ MAX_EXECUTION_TIME(3000) */ entity, field_key, field_type, indexed FROM `yc_named`.field_defs WHERE active = 1 ORDER BY id');
    await expect(drift.snapshot(h, '')).rejects.toMatchObject({ code: 'DRIFT_BAD_SCHEMA' });
    await expect(drift.snapshot(h, 7)).rejects.toMatchObject({ code: 'DRIFT_BAD_SCHEMA' });
  });

  test('the schema\'s own name is taken out of a view, a trigger, a check and a generation expression — and is nowhere in the snapshot', async () => {
    const named = fake.base();
    named.views.case_names.definition = 'select `yc_made_up`.`cases`.`case_id` AS `case_id`,`yc_made_up`.`cases`.`case_name` AS `case_name` from `yc_made_up`.`cases`';
    named.triggers.after_case_insert.body = 'BEGIN\n  INSERT INTO `yc_made_up`.log (log_data) VALUES (NEW.case_name);\nEND';
    named.checks.cases.chk_case_name.clause = "(`yc_made_up`.`cases`.`case_name` <> _utf8mb4\\'x\\')";
    named.columns.cases.case_name.expr = '`yc_made_up`.`cases`.`case_id`';
    const plain = fake.base();
    plain.triggers.after_case_insert.body = 'BEGIN\n  INSERT INTO log (log_data) VALUES (NEW.case_name);\nEND';
    plain.checks.cases.chk_case_name.clause = "(`cases`.`case_name` <> _utf8mb4\\'x\\')";
    plain.columns.cases.case_name.expr = '`cases`.`case_id`';
    plain.views.case_names.definition = 'select `cases`.`case_id` AS `case_id`,`cases`.`case_name` AS `case_name` from `cases`';
    const snap = await drift.snapshot(fake.handle(named, { own: 'yc_made_up' }));
    expect(snap).toEqual(plain);
    expect(JSON.stringify(snap)).not.toContain('yc_made_up');
    // two schemas that differ only in their names compare equal; another schema's name stays, and is a difference
    const other = JSON.parse(JSON.stringify(named).split('yc_made_up').join('yc_other'));
    expect(drift.diff(snap, await drift.snapshot(fake.handle(other, { own: 'yc_other' })))).toEqual([]);
    expect(drift.diff(snap, await drift.snapshot(fake.handle(other, { own: 'yc_third' }))).map((x) => x.class)).toEqual(['column_differs', 'check_differs', 'trigger_differs', 'view_differs']);
  });

  test('what is never selected: a counter, a definer, a position, what a trigger was created under', () => {
    const texts = [...Object.values(drift.OWN_SQL), ...Object.values(drift.NAMED_SQL)].join('\n');
    expect(texts).not.toMatch(/AUTO_INCREMENT|DEFINER|ORDINAL_POSITION AS (?!seq)|SQL_MODE|CHARACTER_SET_CLIENT|COLLATION_CONNECTION|CREATE_TIME|UPDATE_TIME|TABLE_ROWS|\bCREATED\b/);
    expect(texts).not.toMatch(/SELECT \*/);
  });

  test.each([
    [fake.NO_SIGHT, /no TRIGGER on \*\.\* or on this schema/],
    [[fake.NO_SIGHT[0], 'GRANT SELECT, SHOW VIEW ON `yc\\_made\\_up`.* TO `a`@`%`', 'GRANT `yc_a_role`@`%` TO `a`@`%`'], /no TRIGGER on/],
    [[fake.NO_SIGHT[0], 'GRANT TRIGGER ON `yc_made_up`.`cases` TO `a`@`%`', 'GRANT TRIGGER ON `yc_made_up`.`contacts` TO `a`@`%`'], /held on 2 table\(s\) only/],
    [fake.allOn('yc_another'), /no TRIGGER on/],
    [[], /answered nothing/],
  ])('an account whose grants are %j cannot be shown to see triggers: refused with a reason, never "nothing there"', async (grants, why) => {
    const h = fake.handle(fake.base(), { grants });
    await expect(drift.snapshot(h)).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason: 'triggers', message: expect.stringMatching(why) });
    expect(h.sent.map((a) => h.keyOf(a.sql))).toEqual(['self', 'grants']);       // nothing is read after it
  });

  test('a view whose text comes back empty is the same refusal; a handle with no schema is refused', async () => {
    const blank = fake.base();
    blank.views.case_names.definition = '';
    await expect(drift.snapshot(fake.handle(blank))).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason: 'views' });
    await expect(drift.snapshot(fake.handle(fake.base(), { own: null }))).rejects.toMatchObject({ code: 'DRIFT_NO_SCHEMA' });
  });

  test('an answer that is no rows array is refused', async () => {
    await expect(drift.snapshot({ query: async () => ({ rows: [] }) })).rejects.toMatchObject({ code: 'DRIFT_BAD_RESULT' });
  });
});

describe('read and check: one at a time, bounded', () => {
  test('one read is out on a handle at a time: a second asker gets THAT read, and a later one reads again', async () => {
    const h = fake.handle(fake.base());
    const a = drift.read(h); const b = drift.read(h);
    expect(b).toBe(a);
    await a;
    expect(h.sent).toHaveLength(11);
    await drift.read(h);
    expect(h.sent).toHaveLength(22);
  });

  test('a read that fails is out no longer: the next asker reads again', async () => {
    const h = fake.handle(fake.base(), { fail: { on: 'columns', err: Object.assign(new Error('gone'), { code: 'ER_BAD_DB_ERROR' }) } });
    await expect(drift.read(h)).rejects.toMatchObject({ code: 'ER_BAD_DB_ERROR' });
    const n = h.sent.length;
    await expect(drift.read(h)).rejects.toMatchObject({ code: 'ER_BAD_DB_ERROR' });
    expect(h.sent.length).toBe(n * 2);
  });

  test('a read sends nothing once its own limit has passed', async () => {
    let at = 1000;
    jest.spyOn(Date, 'now').mockImplementation(() => at);
    const inner = fake.handle(fake.base());
    const h = { query: async (arg) => { const out = await inner.query(arg); if (inner.keyOf(arg.sql) === 'tables') at += drift.READ_MS + 1; return out; } };
    await expect(drift.read(h)).rejects.toMatchObject({ code: 'DRIFT_TIMEOUT' });
    expect(inner.sent.map((a) => inner.keyOf(a.sql))).toEqual(['self', 'grants', 'tables']);
  });

  test('check: both handles are read and compared; the field definitions of each side are its own', async () => {
    const ten = fake.base();
    ten.columns.cases.cf_court = fake.col('int');
    delete ten.columns.log.log_data;
    const r = await drift.check(fake.handle(fake.base()), fake.handle(ten, { defs: [{ entity: 'case', field_key: 'cf_court', field_type: 'text', indexed: 0 }] }));
    expect(r).toEqual({ findings: [{ class: 'missing_column', object: 'log.log_data', detail: 'tenant 1 has it, this tenant does not' }], summary: { byClass: { missing_column: 1 }, behind: 1, ahead: 0, comments: 0, orphans: 0, total: 1 } });
    // the same definition on the OTHER side accounts for nothing here
    const r2 = await drift.check(fake.handle(fake.base(), { defs: [{ entity: 'case', field_key: 'cf_court', field_type: 'text', indexed: 0 }] }), fake.handle(ten));
    expect(r2.findings.map((x) => x.class)).toEqual(['missing_column', 'orphan_custom']);
  });

  test('check says whose read failed, and gives up on a side that never answers', async () => {
    const dead = Object.assign(new Error("Unknown database 'yc_named_in_the_text'"), { code: 'ER_BAD_DB_ERROR' });
    await expect(drift.check(fake.handle(fake.base(), { fail: { on: 'tables', err: dead } }), fake.handle(fake.base()))).rejects.toMatchObject({ code: 'ER_BAD_DB_ERROR', side: 'reference' });
    await expect(drift.check(fake.handle(fake.base()), fake.handle(fake.base(), { grants: fake.NO_SIGHT }))).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason: 'triggers', side: 'tenant' });
    await expect(drift.check(fake.handle(fake.base()), { query: () => { throw Object.assign(new Error('no pool'), { code: 'TENANT_NOT_LOADED' }); } })).rejects.toMatchObject({ code: 'TENANT_NOT_LOADED', side: 'tenant' });
    jest.useFakeTimers();
    const hung = fake.handle(fake.base(), { hang: 'columns' });
    const p = drift.check(fake.handle(fake.base()), hung);
    const caught = p.catch((e) => e);
    await jest.advanceTimersByTimeAsync(drift.CHECK_MS + 1);
    expect(await caught).toMatchObject({ code: 'DRIFT_TIMEOUT' });
    expect(hung.sent.map((a) => hung.keyOf(a.sql))).toEqual(['self', 'grants', 'tables', 'columns']);   // one statement is out, and no more
  });
});

describe('what SHOW GRANTS says: who can be shown to see a schema\'s triggers', () => {
  const R = String.raw;
  const S = 'yc_made_up';
  const USAGE = 'GRANT USAGE ON *.* TO `a`@`%`';
  // as the scratch 8.4 engine wrote them, with made-up names
  const STATIC_LIST = 'GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, RELOAD, SHUTDOWN, PROCESS, FILE, REFERENCES, INDEX, ALTER, SHOW DATABASES, SUPER, CREATE TEMPORARY TABLES, LOCK TABLES, EXECUTE, REPLICATION SLAVE, REPLICATION CLIENT, CREATE VIEW, SHOW VIEW, CREATE ROUTINE, ALTER ROUTINE, CREATE USER, EVENT, TRIGGER, CREATE TABLESPACE, CREATE ROLE, DROP ROLE ON *.* TO `a`@`%` WITH GRANT OPTION';
  const DYNAMIC = 'GRANT APPLICATION_PASSWORD_ADMIN,AUDIT_ABORT_EXEMPT,SYSTEM_VARIABLES_ADMIN,TABLE_ENCRYPTION_ADMIN ON *.* TO `a`@`%` WITH GRANT OPTION';
  const ROLE = 'GRANT `yc_a_role`@`%`,`yc_b_role`@`%` TO `a`@`%` WITH ADMIN OPTION';

  test('one line: the privileges, the level and the names, whatever is written inside a name', () => {
    expect(drift.grantLine(R`GRANT ALL PRIVILEGES ON ` + '`' + R`yc\_made\_up` + '`.* TO `a`@`localhost` WITH GRANT OPTION'))
      .toEqual({ kind: 'privileges', revoke: false, level: 'schema', privileges: ['ALL PRIVILEGES'], all: true, schema: R`yc\_made\_up`, table: null });
    expect(drift.grantLine('GRANT  select,  Show   View, trigger ON *.* TO `a`@`%`')).toMatchObject({ level: 'global', privileges: ['SELECT', 'SHOW VIEW', 'TRIGGER'], all: false, schema: null, table: null });
    expect(drift.grantLine('GRANT TRIGGER ON `yc_made_up`.`contacts` TO `a`@`%`')).toMatchObject({ level: 'table', schema: 'yc_made_up', table: 'contacts' });
    expect(drift.grantLine('GRANT TRIGGER ON TABLE `yc_made_up`.`contacts` TO `a`@`%`')).toMatchObject({ level: 'table', table: 'contacts' });
    expect(drift.grantLine('GRANT EXECUTE ON PROCEDURE `yc_made_up`.`p` TO `a`@`%`')).toMatchObject({ level: 'routine' });
    expect(drift.grantLine('GRANT EXECUTE ON FUNCTION `yc_made_up`.`f` TO `a`@`%`')).toMatchObject({ level: 'routine' });
    expect(drift.grantLine('GRANT ALL ON `a``b`.* TO `a`@`%`')).toMatchObject({ all: true, schema: 'a`b' });
    // a privilege with a column list holds on those columns only
    expect(drift.grantLine('GRANT SELECT (`a`, `b`), TRIGGER (`c`), INSERT ON `yc_made_up`.`contacts` TO `a`@`%`')).toMatchObject({ privileges: ['INSERT'] });
    expect(drift.grantLine(DYNAMIC)).toMatchObject({ level: 'global', privileges: ['APPLICATION_PASSWORD_ADMIN', 'AUDIT_ABORT_EXEMPT', 'SYSTEM_VARIABLES_ADMIN', 'TABLE_ENCRYPTION_ADMIN'] });
    expect(drift.grantLine(STATIC_LIST)).toMatchObject({ level: 'global', all: false });
    expect(drift.grantLine(STATIC_LIST).privileges).toEqual(expect.arrayContaining(['TRIGGER', 'SHOW VIEW', 'CREATE TEMPORARY TABLES']));
    expect(drift.grantLine('REVOKE TRIGGER ON `yc_made_up`.* FROM `a`@`%`')).toMatchObject({ kind: 'privileges', revoke: true, level: 'schema', privileges: ['TRIGGER'] });
  });

  test('a line that names roles carries no privilege; PROXY is another matter; anything else is unread', () => {
    expect(drift.grantLine(ROLE)).toEqual({ kind: 'roles', revoke: false });
    expect(drift.grantLine('GRANT `TRIGGER ON *.* TO x`@`%` TO `a`@`%`')).toEqual({ kind: 'roles', revoke: false });
    expect(drift.grantLine("GRANT PROXY ON ``@`` TO `a`@`%` WITH GRANT OPTION")).toEqual({ kind: 'other', revoke: false });
    expect(drift.grantLine('GRANT TRIGGER ON yc_made_up.* TO `a`@`%`')).toEqual({ kind: 'other', revoke: false });      // an unquoted name: not what the server writes
    for (const bad of ['', null, undefined, 'SHOW GRANTS', 'grant trigger on *.* to `a`@`%`', 'GRANT TRIGGER', 'GRANT TRIGGER ON *.*', 'GRANT TRIGGER ON *.* FROM `a`@`%`', 'REVOKE TRIGGER ON *.* TO `a`@`%`']) {
      expect(drift.grantLine(bad).kind).toBe('unread');
    }
  });

  test('a keyword inside a quoted name or a column list is never read as one', () => {
    // a column called "x ON *.* TO y": the line is still a grant on ONE table
    const posed = 'GRANT SELECT (`x ON *.* TO y`), TRIGGER ON `yc_made_up`.`contacts` TO `a`@`%`';
    expect(drift.grantLine(posed)).toMatchObject({ level: 'table', privileges: ['TRIGGER'], table: 'contacts' });
    expect(drift.triggerSight([USAGE, posed], S, false)).toMatchObject({ sees: false });
    expect(drift.grantLine('GRANT SELECT (`a, TRIGGER`) ON `yc_made_up`.`t` TO `a`@`%`')).toMatchObject({ privileges: [] });
    expect(drift.grantLine('GRANT TRIGGER ON `x`.`.* TO z` TO `a`@`%`')).toMatchObject({ level: 'table', schema: 'x', table: '.* TO z' });
    expect(drift.grantLine('GRANT TRIGGER ON `x``.* TO z`.`t` TO `a`@`%`')).toMatchObject({ level: 'table', schema: 'x`.* TO z' });
    // the same inside a column list with no quotes round the name, and a bracket inside a quoted name
    expect(drift.grantLine('GRANT SELECT (a ON *.* TO b), TRIGGER ON `yc_made_up`.`t` TO `a`@`%`')).toMatchObject({ level: 'table', privileges: ['TRIGGER'], table: 't' });
    expect(drift.grantLine('GRANT SELECT (`a(`), TRIGGER ON `yc_made_up`.`t` TO `a`@`%`')).toMatchObject({ level: 'table', privileges: ['TRIGGER'] });
    // roles taken back are a line about roles too, and its word is FROM
    expect(drift.grantLine('REVOKE `yc_a_role`@`%` FROM `a`@`%`')).toEqual({ kind: 'roles', revoke: true });
  });

  test.each([
    [R`yc\_made\_up`, 'yc_made_up', true],
    [R`yc\_made\_up`, 'ycxmadexup', false],
    ['yc_made_up', 'ycxmadexup', true],                  // unescaped: one character each
    ['yc_made_up', 'yc_made_up', true],
    ['yc_made_up', 'yc_made_upp', false],
    ['yc_made_up', 'yc_made_u', false],
    [R`yc\_%`, 'yc_made_up', true],
    [R`yc\_%`, 'yc_', true],
    [R`yc\_%`, 'ycx', false],
    ['%', 'anything', true],
    ['%up', 'yc_made_up', true],
    ['%up', 'yc_made_upx', false],
    ['%made%', 'yc_made_up', true],
    ['y%m%p', 'yc_made_up', true],
    ['y%m%q', 'yc_made_up', false],
    ['a%b%', 'acbxb', true],
    [R`a\%b`, 'a%b', true],
    [R`a\%b`, 'axb', false],
    [R`a\\b`, R`a\b`, true],
    ['YC_MADE_UP', 'yc_made_up', false],                 // exact case: a name is never widened
    ['', '', true],
    ['', 'x', false],
    ['%%', '', true],
  ])('a database name in a grant is a pattern: %s against %s is %s', (pattern, name, fits) => {
    expect(drift.patternFits(pattern, name)).toBe(fits);
  });

  test('a worst-case pattern is answered quickly', () => {
    const t = Date.now();
    expect(drift.patternFits('%a'.repeat(200) + 'b', 'a'.repeat(4000))).toBe(false);
    expect(Date.now() - t).toBeLessThan(1000);
  });

  test.each([
    ['all on the schema, directly', [USAGE, R`GRANT ALL PRIVILEGES ON ` + '`' + R`yc\_made\_up` + '`.* TO `a`@`%` WITH GRANT OPTION']],
    ['the full list on *.* through an active role, as a managed root holds it', [STATIC_LIST, DYNAMIC, ROLE]],
    ['ALL PRIVILEGES ON *.*', ['GRANT ALL PRIVILEGES ON *.* TO `a`@`%`']],
    ['TRIGGER alone on the schema', [USAGE, 'GRANT SELECT ON *.* TO `a`@`%`', 'GRANT TRIGGER ON `yc_made_up`.* TO `a`@`%`']],
    ['a pattern that covers the schema', [USAGE, R`GRANT SELECT, TRIGGER ON ` + '`' + R`yc\_%` + '`.* TO `a`@`%`']],
    ['two fitting database-level grants, TRIGGER on both', [USAGE, R`GRANT SELECT, TRIGGER ON ` + '`' + R`yc\_%` + '`.* TO `a`@`%`', 'GRANT ALL PRIVILEGES ON `yc_made_up`.* TO `a`@`%`']],
    ['everything on *.*, whatever a narrower grant lacks and whatever tables are named', [STATIC_LIST, 'GRANT SELECT ON `yc_made_up`.* TO `a`@`%`', 'GRANT TRIGGER ON `yc_made_up`.`cases` TO `a`@`%`']],
    ['a table grant of this schema that is not TRIGGER', [USAGE, 'GRANT TRIGGER ON `yc_made_up`.* TO `a`@`%`', 'GRANT SELECT, INSERT ON `yc_made_up`.`cases` TO `a`@`%`']],
    ['a table grant on ANOTHER schema beside sight of this one', [USAGE, 'GRANT TRIGGER ON `yc_made_up`.* TO `a`@`%`', 'GRANT TRIGGER ON `yc_other`.`cases` TO `a`@`%`']],
  ])('sees, a name read as a pattern: %s', (_what, lines) => {
    expect(drift.triggerSight(lines, S, false)).toEqual({ sees: true, why: null });
  });

  // partial_revokes ON, as production runs: SHOW GRANTS cannot be had from such a server here (the global is not
  // ours to set), so these lines are written as provisioning writes them there: the name as it is, no escape
  test.each([
    ['a tenant\'s app account: all on its schema, the name as written', [USAGE, 'GRANT ALL PRIVILEGES ON `yc_made_up`.* TO `a`@`%` WITH GRANT OPTION']],
    ['the managed root: the full list on *.* through an active role', [STATIC_LIST, DYNAMIC, ROLE]],
    ['TRIGGER alone on the schema', [USAGE, 'GRANT TRIGGER ON `yc_made_up`.* TO `a`@`%`']],
    ['a look-alike name beside it counts for nothing', [USAGE, 'GRANT SELECT ON `yc_made_u_`.* TO `a`@`%`', 'GRANT SELECT ON `yc%`.* TO `a`@`%`', 'GRANT TRIGGER ON `yc_made_up`.* TO `a`@`%`']],
  ])('sees, a name read as written: %s', (_what, lines) => {
    expect(drift.triggerSight(lines, S, true)).toEqual({ sees: true, why: null });
  });

  test.each([
    ['the name with its underscores escaped', [USAGE, R`GRANT ALL PRIVILEGES ON ` + '`' + R`yc\_made\_up` + '`.* TO `a`@`%`'], /no TRIGGER on/],
    ['a pattern that would cover it', [USAGE, R`GRANT ALL PRIVILEGES ON ` + '`' + R`yc\_%` + '`.* TO `a`@`%`'], /no TRIGGER on/],
    ['a name one character wide of it', [USAGE, 'GRANT ALL PRIVILEGES ON `yc_made_u_`.* TO `a`@`%`', 'GRANT ALL PRIVILEGES ON `%`.* TO `a`@`%`'], /no TRIGGER on/],
    ['the schema by name beside a table of it', [USAGE, 'GRANT TRIGGER ON `yc_made_up`.* TO `a`@`%`', 'GRANT TRIGGER ON `yc_made_up`.`cases` TO `a`@`%`'], /one by one/],
    ['TRIGGER taken back, the REVOKE naming the schema escaped', ['GRANT ALL PRIVILEGES ON *.* TO `a`@`%`', R`REVOKE TRIGGER ON ` + '`' + R`yc\_made\_up` + '`.* FROM `a`@`%`'], /revoked/],
  ])('does not see, a name read as written: %s', (_what, lines, why) => {
    const out = drift.triggerSight(lines, S, true);
    expect(out.sees).toBe(false);
    expect(out.why).toMatch(why);
  });

  test.each([undefined, null, 0, 1, 'true', {}])('how the server reads a name is not known (%j): refused', (literal) => {
    const out = drift.triggerSight([USAGE, 'GRANT ALL PRIVILEGES ON `yc_made_up`.* TO `a`@`%`'], S, literal);
    expect(out).toEqual({ sees: false, why: expect.stringMatching(/partial_revokes/) });
  });

  test('the snapshot asks the server how it reads a name, with its first statement, and judges by the answer', async () => {
    expect(drift.OWN_SQL.self).toBe('SELECT /*+ MAX_EXECUTION_TIME(3000) */ DATABASE() AS own, @@partial_revokes AS literal_names');
    const asWritten = [fake.NO_SIGHT[0], 'GRANT ALL PRIVILEGES ON `yc_made_up`.* TO `a`@`%` WITH GRANT OPTION'];
    for (const literalNames of [1, '1']) {
      expect(await drift.snapshot(fake.handle(fake.base(), { literalNames, grants: asWritten }))).toEqual(fake.base());
      await expect(drift.snapshot(fake.handle(fake.base(), { literalNames }))).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason: 'triggers' });   // the escaped name is another name there
    }
    for (const literalNames of [0, '0']) expect(await drift.snapshot(fake.handle(fake.base(), { literalNames }))).toEqual(fake.base());
    for (const literalNames of [null, 2, 'ON', '', true]) {
      await expect(drift.snapshot(fake.handle(fake.base(), { literalNames, grants: asWritten }))).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason: 'triggers', message: expect.stringMatching(/partial_revokes/) });
    }
  });

  test('no trigger back: the message says where to look', async () => {
    const none = fake.base();
    none.triggers = {};
    await expect(drift.snapshot(fake.handle(none))).rejects.toMatchObject({ reason: 'triggers_none_seen', message: expect.stringMatching(/look with SHOW TRIGGERS as root/) });
  });

  test('a session in ANSI_QUOTES mode prints other quotes: every line is refused, never guessed at', () => {
    expect(drift.grantLine('GRANT ALL PRIVILEGES ON "yc_made_up".* TO "a"@"%"')).toEqual({ kind: 'other', revoke: false });
    expect(drift.triggerSight(['GRANT USAGE ON *.* TO "a"@"%"', 'GRANT ALL PRIVILEGES ON "yc_made_up".* TO "a"@"%"'], S, false).sees).toBe(false);
    expect(drift.triggerSight(['GRANT USAGE ON *.* TO "a"@"%"', 'GRANT ALL PRIVILEGES ON "yc_made_up".* TO "a"@"%"'], S, true).sees).toBe(false);
  });

  test.each([
    ['the reviewer\'s three grants: rows on the exact name, TRIGGER on a wider pattern, TRIGGER on one table',
      [USAGE, R`GRANT SELECT, SHOW VIEW ON ` + '`' + R`yc\_made\_up` + '`.* TO `a`@`%`', R`GRANT TRIGGER ON ` + '`' + R`yc\_made%` + '`.* TO `a`@`%`', 'GRANT TRIGGER ON `yc_made_up`.`contacts` TO `a`@`%`'], /2 database-level grants fit this schema and 1 of them without TRIGGER/],
    ['the same without the table', [USAGE, R`GRANT SELECT ON ` + '`' + R`yc\_made\_up` + '`.* TO `a`@`%`', 'GRANT TRIGGER ON `yc%`.* TO `a`@`%`'], /1 of them without TRIGGER/],
    ['a schema grant beside a table grant of the same schema', [USAGE, 'GRANT TRIGGER ON `yc_made_up`.`cases` TO `a`@`%`', 'GRANT TRIGGER ON `yc_made_up`.* TO `a`@`%`'], /also held on 1 table\(s\) of this schema one by one/],
  ])('does not see, a name read as a pattern: %s', (_what, lines, why) => {
    const out = drift.triggerSight(lines, S, false);
    expect(out.sees).toBe(false);
    expect(out.why).toMatch(why);
  });

  test.each([
    ['a login and nothing else', [USAGE], /no TRIGGER on/],
    ['rows only', [USAGE, 'GRANT SELECT, INSERT, UPDATE, DELETE ON `yc_made_up`.* TO `a`@`%`'], /no TRIGGER on/],
    ['a role that is granted and not active: its name and no line of its own', [USAGE, 'GRANT SELECT ON `yc_made_up`.* TO `a`@`%`', ROLE], /no TRIGGER on/],
    ['TRIGGER on single tables', [USAGE, 'GRANT SELECT, SHOW VIEW ON `yc_made_up`.* TO `a`@`%`', 'GRANT TRIGGER ON `yc_made_up`.`contacts` TO `a`@`%`'], /held on 1 table\(s\) only/],
    ['all on ANOTHER schema', [USAGE, 'GRANT ALL PRIVILEGES ON `yc_other`.* TO `a`@`%`', 'GRANT TRIGGER ON `yc_other`.`contacts` TO `a`@`%`'], /no TRIGGER on/],
    ['a name that differs by an escaped character', [USAGE, R`GRANT ALL PRIVILEGES ON ` + '`' + R`yc\_made\_u\_` + '`.* TO `a`@`%`'], /no TRIGGER on/],
    ['TRIGGER on a routine of that name', [USAGE, 'GRANT ALL PRIVILEGES ON PROCEDURE `yc_made_up`.`p` TO `a`@`%`'], /no TRIGGER on/],
    ['all on *.* with TRIGGER taken back on this schema', ['GRANT ALL PRIVILEGES ON *.* TO `a`@`%`', 'REVOKE TRIGGER ON `yc_made_up`.* FROM `a`@`%`'], /revoked/],
    ['the same, the REVOKE first', ['REVOKE ALL PRIVILEGES ON `yc_made_up`.* FROM `a`@`%`', 'GRANT ALL PRIVILEGES ON *.* TO `a`@`%`'], /revoked/],
    ['a line that cannot be read', ['GRANT ALL PRIVILEGES ON *.* TO `a`@`%`', 'something new'], /could not be read/],
    ['a REVOKE whose object cannot be read', ['GRANT ALL PRIVILEGES ON *.* TO `a`@`%`', 'REVOKE TRIGGER ON yc_made_up.* FROM `a`@`%`'], /REVOKE line/],
    ['no line at all', [], /answered nothing/],
    ['no array', null, /answered nothing/],
  ])('does not see: %s', (_what, lines, why) => {
    const out = drift.triggerSight(lines, S, false);
    expect(out.sees).toBe(false);
    expect(out.why).toMatch(why);
  });

  test('a REVOKE on another schema, or of another privilege, takes nothing away here', () => {
    expect(drift.triggerSight(['GRANT ALL PRIVILEGES ON *.* TO `a`@`%`', 'REVOKE TRIGGER ON `yc_other`.* FROM `a`@`%`', 'REVOKE INSERT ON `yc_made_up`.* FROM `a`@`%`'], S, false).sees).toBe(true);
  });

  test('the snapshot: grants that see and no trigger back on a schema with contacts is a refusal of its own; without contacts it is an empty schema', async () => {
    const none = fake.base();
    none.triggers = {};
    const h = fake.handle(none);
    await expect(drift.snapshot(h)).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason: 'triggers_none_seen' });
    expect(h.sent.map((a) => h.keyOf(a.sql))).toEqual(['self', 'grants', 'tables', 'columns', 'indexes', 'fkColumns', 'fkRules', 'checks', 'triggers']);
    const bare = { tables: { log: none.tables.log }, views: {}, columns: { log: none.columns.log }, indexes: { log: none.indexes.log }, fks: {}, checks: {}, triggers: {} };
    expect(await drift.snapshot(fake.handle(bare))).toEqual(bare);
    // one trigger is enough: which ones are missing is the comparison's to say
    const one = fake.base();
    expect(Object.keys((await drift.snapshot(fake.handle(one))).triggers)).toEqual(['after_case_insert']);
  });

  test('the grants are asked for the session itself, with the driver\'s limit and no schema name', async () => {
    expect(drift.OWN_SQL.grants).toBe('SHOW GRANTS');
    expect(drift.NAMED_SQL.grants).toBe('SHOW GRANTS');
    const h = fake.handle(fake.base(), { named: true, own: 'yc_named' });
    await drift.snapshot(h, 'yc_named');
    expect(h.sent[1]).toEqual({ sql: 'SHOW GRANTS', values: [], timeout: drift.STATEMENT_MS });
    // a grant on another schema's name does not open the one that was asked for
    await expect(drift.snapshot(fake.handle(fake.base(), { named: true, own: 'yc_named', grants: fake.allOn('yc_made_up') }), 'yc_named')).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason: 'triggers' });
  });
});

describe('the source', () => {
  test('it opens nothing, writes nothing, and names no schema of its own', () => {
    const code = SOURCE.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    expect(code).not.toMatch(/createPool|createConnection|startup\/|\bINSERT\b|\bUPDATE\b|\bDELETE\b|\bALTER\b|\bDROP\b|process\.env/);
    expect(code.match(/require\('[^']+'\)/g).sort()).toEqual(["require('../../lib/tenant')", "require('../fieldDefReconciler')", "require('../fieldDefService')", "require('./schemaTemplate')", "require('crypto')"]);
  });
});

// T8d-5: the reference is the implicit tenant, and the texts say its id — 1 today, another after the renumber.
describe('the reference is named by the implicit tenant\'s id', () => {
  const KEYS = ['IMPLICIT_TENANT_ID', 'TENANT_SLUG', 'database'];
  const saved = {};
  beforeAll(() => { for (const k of KEYS) saved[k] = process.env[k]; });
  afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } jest.resetModules(); });
  // every text of diff() that names the reference, built in a world where the implicit tenant has `id`
  function texts(id) {
    for (const k of KEYS) delete process.env[k];
    if (id !== null) process.env.IMPLICIT_TENANT_ID = String(id);
    jest.resetModules();
    const d = require('../services/platform/schemaDrift');
    const f = require('./helpers/schemaDriftFake');
    const run = (change, custom = {}) => { const ref = f.base(); const ten = f.base(); change(ref, ten); return d.diff(ref, ten, { refCustom: CUSTOM(), tenantCustom: CUSTOM(), ...custom }).map((x) => x.detail.replace(/[0-9a-f]{8}/g, 'H')); };
    return {
      name: d.REFERENCE_NAME,
      missingTable: run((ref, ten) => { delete ten.tables.log; delete ten.columns.log; delete ten.indexes.log; }),
      extraTable: run((ref) => { delete ref.tables.log; delete ref.columns.log; delete ref.indexes.log; }),
      missingColumn: run((ref, ten) => { delete ten.columns.log.log_data; }),
      extraColumn: run((ref) => { delete ref.columns.log.log_data; }),
      onlyThere: run((ref, ten) => { delete ten.triggers.after_case_insert; }),
      onlyHere: run((ref) => { delete ref.triggers.after_case_insert; }),
      body: run((ref, ten) => { ten.triggers.after_case_insert.body += ' -- x'; }),
      orphanColumn: run((ref) => { ref.columns.cases.cf_left_behind = { ...ref.columns.cases.case_name }; }),
      // a custom column the reference's fields account for, under an index they do not
      orphanIndex: run((ref) => { ref.columns.cases.cf_court = { ...ref.columns.cases.case_name }; ref.indexes.cases.idx_cf_court = f.index(['cf_court']); },
        { refCustom: CUSTOM(['cases.cf_court'], []) }),
    };
  }
  const expected = (n) => ({
    name: `tenant ${n}`,
    missingTable: [`tenant ${n} has it, this tenant does not`],
    extraTable: [`this tenant has it, tenant ${n} does not`],
    missingColumn: [`tenant ${n} has it, this tenant does not`],
    extraColumn: [`this tenant has it, tenant ${n} does not`],
    onlyThere: [`only on tenant ${n}`],
    onlyHere: ['only on this tenant'],
    body: [`body differs (tenant ${n} H, this tenant H)`],
    orphanColumn: [`on tenant ${n}: no active field definition accounts for this column`],
    orphanIndex: [`on tenant ${n}: no active field definition accounts for this index`],
  });
  test('unset, and 1: "tenant 1", as it always read', () => {
    expect(texts(null)).toEqual(expected(1));
    expect(texts(1)).toEqual(expected(1));
  });
  test('3 (the firm after the renumber): "tenant 3" in every text, and "tenant 1" in none', () => {
    const t = texts(3);
    expect(t).toEqual(expected(3));
    expect(JSON.stringify(t)).not.toMatch(/tenant 1/);
  });
});
