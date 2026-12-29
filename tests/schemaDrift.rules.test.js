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
    expect(h.sent.map((a) => h.keyOf(a.sql))).toEqual(['self', 'privileges', 'tables', 'columns', 'indexes', 'fkColumns', 'fkRules', 'checks', 'triggers', 'views']);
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
      expect(a.sql).toMatch(/^SELECT \/\*\+ MAX_EXECUTION_TIME\(3000\) \*\/ /);
    }
    expect([drift.STATEMENT_SERVER_MS, drift.STATEMENT_SERVER_MS < drift.STATEMENT_MS, drift.READ_MS < drift.CHECK_MS]).toEqual([3000, true, true]);
    for (const sql of Object.values(drift.OWN_SQL)) { expect(sql).not.toContain('?'); expect(sql).toContain('DATABASE()'); }
    for (const sql of Object.values(drift.NAMED_SQL)) { expect(sql).toContain('?'); expect(sql).not.toContain('DATABASE()'); }
    expect(Object.keys(drift.OWN_SQL)).toEqual(Object.keys(drift.NAMED_SQL));
  });

  test('on the operator\'s connection the schema is a bound value, in every statement, and the field definitions are read from that schema', async () => {
    const h = fake.handle(fake.base(), { named: true, own: 'yc_named' });
    await drift.read(h, 'yc_named');
    for (const a of h.sent.slice(0, 10)) {
      expect(a.values.length).toBe((a.sql.match(/\?/g) || []).length);
      expect(a.values.every((v) => v === 'yc_named')).toBe(true);
      expect(a.values.length).toBeGreaterThan(0);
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
    [['SHOW VIEW'], 'triggers'],
    [['TRIGGER'], 'views'],
    [[], 'triggers'],
  ])('an account holding %j cannot see: refused with a reason, never "nothing there"', async (privileges, reason) => {
    const h = fake.handle(fake.base(), { privileges });
    await expect(drift.snapshot(h)).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason });
    expect(h.sent.map((a) => h.keyOf(a.sql))).toEqual(['self', 'privileges']);       // nothing is read after it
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
    expect(inner.sent.map((a) => inner.keyOf(a.sql))).toEqual(['self', 'privileges', 'tables']);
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
    await expect(drift.check(fake.handle(fake.base()), fake.handle(fake.base(), { privileges: [] }))).rejects.toMatchObject({ code: 'DRIFT_BLIND', reason: 'triggers', side: 'tenant' });
    await expect(drift.check(fake.handle(fake.base()), { query: () => { throw Object.assign(new Error('no pool'), { code: 'TENANT_NOT_LOADED' }); } })).rejects.toMatchObject({ code: 'TENANT_NOT_LOADED', side: 'tenant' });
    jest.useFakeTimers();
    const hung = fake.handle(fake.base(), { hang: 'columns' });
    const p = drift.check(fake.handle(fake.base()), hung);
    const caught = p.catch((e) => e);
    await jest.advanceTimersByTimeAsync(drift.CHECK_MS + 1);
    expect(await caught).toMatchObject({ code: 'DRIFT_TIMEOUT' });
    expect(hung.sent.map((a) => hung.keyOf(a.sql))).toEqual(['self', 'privileges', 'tables', 'columns']);   // one statement is out, and no more
  });
});

describe('the source', () => {
  test('it opens nothing, writes nothing, and names no schema of its own', () => {
    const code = SOURCE.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    expect(code).not.toMatch(/createPool|createConnection|startup\/|\bINSERT\b|\bUPDATE\b|\bDELETE\b|\bALTER\b|\bDROP\b|process\.env/);
    expect(code.match(/require\('[^']+'\)/g).sort()).toEqual(["require('../fieldDefReconciler')", "require('../fieldDefService')", "require('./schemaTemplate')", "require('crypto')"]);
  });
});
