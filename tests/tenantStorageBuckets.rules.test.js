// tests/tenantStorageBuckets.rules.test.js
//
/**
 * A tenant's UPLOADS bucket and its COMMS-ARCHIVE bucket are named on the
 * platform registry (`tenants.uploads_bucket`, `tenants.archive_bucket`) and
 * reach the app as `uploadsBucket` / `archiveBucket` on the tenant's record
 * (lib/tenant.js), as its document bucket does. No database: the loader reads
 * a stub handle that answers by SQL text (the real engine is
 * tests/tenantStorageBuckets.mysql.test.js). No reader of either name is
 * changed by the slice that added them; this suite is the registry half.
 *
 *   - the shape: Google Cloud Storage's rule for a bucket name, in ONE place
 *     (lib/tenant.js BUCKET_NAME_RE); the registry's CHECK is that rule,
 *     derived here character by character; linear, timed on its worst cases;
 *   - the environment-wired tenant: env GCS_BUCKET and COMMS_ARCHIVE_BUCKET
 *     (unset, blank, good, not a name, one name typed for two kinds); its
 *     row's columns are not read;
 *   - every other tenant: the row's value, and each way a name is not kept.
 *     ONE NAME, ONE HOLDER, ONE KIND across the three bucket columns and the
 *     wired tenant's three env names: a name two cells carry is kept for
 *     neither;
 *   - a registry without the two columns loads: asked first, never named;
 *   - alerts: two kinds, the column in the group key;
 *   - tenantDb.uploadsBucketFor / archiveBucketFor: docBucketFor's contract;
 *   - the statements: a new registry's, the migration's, the filed record.
 *
 * The two names ref/INFRA_GCP.md records for the firm are used once, to show
 * the rule keeps what production holds today. Every other name is made up.
 *
 *   npx jest tests/tenantStorageBuckets.rules.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const mockAlert = jest.fn();
jest.mock('../lib/alerting', () => ({ alert: (...args) => mockAlert(...args) }));
jest.mock('../lib/platformDb', () => ({ platformDb: () => ({ sink: true }) }));
jest.mock('../startup/db', () => ({ __pool: 'main' }));       // the wired tenant's main pool, as tenantDb.getDb hands it out

const ENV = ['MASTER_DATABASE', 'MASTER_CREDENTIALS_KEY', 'TENANT_SLUG', 'database', 'DOC_BUCKET', 'GCS_BUCKET', 'COMMS_ARCHIVE_BUCKET'];
const kept = {};
const DOCS = 'lsg-yc-docs-acme-7f3a';
const DOCS_ONE = 'lsg-yc-docs-one';
const UP = 'uploads.acme.example.test';
const UP2 = 'uploads.birch.example.test';
const AR = 'acme-comms-archive';
const AR2 = 'birch-comms-archive';
const UP_ONE = 'uploads.one.example.test';
const AR_ONE = 'one-comms-archive';

beforeEach(() => {
  for (const k of ENV) { kept[k] = process.env[k]; delete process.env[k]; }
  mockAlert.mockReset();
  jest.resetModules();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  for (const k of ENV) { if (kept[k] === undefined) delete process.env[k]; else process.env[k] = kept[k]; }
  jest.restoreAllMocks();
});

/** A fresh lib/tenant.js + loader + tenantDb, in one module registry. */
function fresh() {
  jest.resetModules();
  const tenant = require('../lib/tenant');
  const reg = require('../lib/tenantRegistry');
  const tenantDb = require('../lib/tenantDb');
  return { tenant, reg, tenantDb };
}

const row = (id, slug, { doc = null, up = null, ar = null, status = 'active' } = {}) => ({ id, slug, db_name: `yc_${slug.replace(/-/g, '_')}`, status, credential_ref: null, doc_bucket: doc, uploads_bucket: up, archive_bucket: ar });
const ONE = row(1, '4lsg');
const DOC_Q = "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'tenants' AND column_name = 'doc_bucket'";
const STORAGE_Q = "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'tenants' AND column_name IN ('uploads_bucket', 'archive_bucket')";
const T_NONE = 'SELECT id, slug, db_name, status, credential_ref FROM tenants ORDER BY id';
const T_DOC = 'SELECT id, slug, db_name, status, credential_ref, doc_bucket FROM tenants ORDER BY id';
const T_ALL = 'SELECT id, slug, db_name, status, credential_ref, doc_bucket, uploads_bucket, archive_bucket FROM tenants ORDER BY id';
const SNAP = 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY';

/** A registry handle answering by SQL text. state: { tenants, docColumn (default true), storage (the second answer; default [{ n: 2 }]) } */
function stubDb(state) {
  const sent = [];
  const query = async (arg) => {
    const sql = arg && arg.sql;
    sent.push(sql);
    if (sql === SNAP || sql === 'COMMIT') return [{}, undefined];
    if (/FROM tenant_hosts ORDER BY hostname$/.test(sql)) return [[], []];
    if (/FROM tenant_credentials ORDER BY tenant_id, role$/.test(sql)) return [[], []];
    const docColumn = state.docColumn !== false;
    const storage = state.storage !== undefined ? state.storage : [{ n: 2 }];
    const both = docColumn && storage.length === 1 && Number(storage[0].n) === 2;
    if (sql === DOC_Q) return [[{ n: docColumn ? 1 : 0 }], []];
    if (sql === STORAGE_Q) {
      if (state.storageFails) throw state.storageFails;
      return [storage, []];
    }
    // what the engine says to a column that is not there
    const unknown = (c) => Object.assign(new Error(`Unknown column '${c}' in 'field list'`), { code: 'ER_BAD_FIELD_ERROR' });
    if (sql === T_ALL) {
      if (!both) throw unknown('uploads_bucket');
      return [state.tenants.map((r) => ({ ...r })), []];
    }
    if (sql === T_DOC) {
      if (!docColumn) throw unknown('doc_bucket');
      return [state.tenants.map(({ uploads_bucket, archive_bucket, ...r }) => ({ ...r })), []];
    }
    if (sql === T_NONE) return [state.tenants.map(({ doc_bucket, uploads_bucket, archive_bucket, ...r }) => ({ ...r })), []];
    throw new Error('unscripted statement: ' + sql);
  };
  return { sent, getConnection: async () => ({ query, release() {}, destroy() {} }) };
}
const alerts = () => mockAlert.mock.calls.map(([, o]) => ({ kind: o.kind, severity: o.severity, group_key: o.group_key, context: o.context }));
const codes = () => alerts().map((a) => [a.context.tenant_id, a.context.column, a.context.code]);
const said = () => [...console.error.mock.calls, ...console.warn.mock.calls, ...console.log.mock.calls].map((c) => c.join(' ')).join('\n') + JSON.stringify(mockAlert.mock.calls.map(([, o]) => o));
const buckets = (s, id) => { const r = s.tenant.record(s.tenant.byId(id)); return [r.docBucket, r.uploadsBucket, r.archiveBucket]; };
async function loaded(tenants, more = {}) {
  const s = fresh();
  const state = { tenants, ...more };
  const db = stubDb(state);
  s.reg._test({ db });
  expect(await s.reg.refresh()).toBe(true);
  return { ...s, state, db };
}

// name → is it a bucket name. The twin asks the engine about names of each of these kinds.
const CORPUS = [
  ['abc', true], ['a1b', true], ['a-b', true], ['a_b', true], ['a--b', true], ['a_-b', true], ['0ab', true], ['ab0', true],
  ['a'.repeat(63), true], ['uploads.acme.example.test', true], ['a.b', true], ['a.b.c.d.e', true], ['1.2.3', true], ['1.2.3.4.5', true], ['1.2.3.a', true], ['g00g', true], ['agoog', true],
  [`${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(30)}`, true],                // 222 in all
  ['lsg-yc-docs-acme-7f3a', true],                                       // a document bucket's name IS a bucket name: the kinds are kept apart by holder, not by shape
  ['', false], ['a', false], ['ab', false], ['a'.repeat(64), false], [`a.${'b'.repeat(64)}`, false],
  ['Abc', false], ['abC', false], ['a b', false], [' abc', false], ['abc ', false], ['a/b', false], ['abé', false], ['a,b', false], ['gs://abc', false],
  ['-ab', false], ['ab-', false], ['_ab', false], ['ab_', false], ['.ab', false], ['ab.', false], ['a..b', false], ['a.-b', false], ['a-.b', false], ['a._b', false],
  ['goog', false], ['goog-x', false], ['google', false], ['googly.example', false],
  ['1.2.3.4', false], ['192.168.5.4', false], ['0.0.0.0', false],
  ['abc\n', false], ['abc\r', false], ['abc\r\n', false], ['abc\u2028', false], ['abc\u0085', false], ['abc\nabc', false],
];

describe('the shape of an uploads or comms-archive bucket name', () => {
  const master = require('../scripts/ycMasterCreate');
  const { rules } = require('../lib/tenant');

  test('BUCKET_NAME_RE takes exactly the names Google Cloud Storage takes, name by name', () => {
    expect(CORPUS.map(([n]) => [n, rules.BUCKET_NAME_RE.test(n)])).toEqual(CORPUS);
    expect(CORPUS.map(([n]) => [n, rules.isBucketName(n)])).toEqual(CORPUS);
    expect(CORPUS.filter(([, ok]) => ok).length).toBeGreaterThan(15);
    expect(rules.BUCKET_NAME_RE.flags).toBe('');
    expect(rules.BUCKET_NAME_MAX).toBe(222);
  });

  test('222 characters is the longest name, 63 the longest part; a value that is not text is no name and is not converted to one', () => {
    const longest = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(30)}`;
    expect([longest.length, rules.isBucketName(longest), rules.isBucketName(longest + 'd'), rules.BUCKET_NAME_RE.test(longest + 'd')]).toEqual([222, true, false, false]);
    for (const v of [undefined, null, 7, true, ['abc'], { toString: () => 'abc' }, Buffer.from('abc')]) expect([v, rules.isBucketName(v)]).toEqual([v, false]);
  });

  test('the registry\'s CHECK is that rule: BUCKET_NAME_RE, spelled as the engine spells it, to the character', () => {
    // four differences, each one a spelling: the length is the column's (varchar(222)), so only the least is asked;
    // a group is `(`, the engine has no `(?:`; a dot is `[.]`, so the pattern holds no backslash but its end;
    // the end is `\z` (the engine's `$` also matches before a closing line end), the backslash doubled as a SQL literal doubles it.
    const src = rules.BUCKET_NAME_RE.source;
    expect(src.split('(?=.{3,222}$)')).toHaveLength(2);
    const sql = src.replace('(?=.{3,222}$)', '(?=.{3})').replace(/\(\?:/g, '(').replace(/\\\./g, '[.]').replace(/\$/g, '\\\\z');
    expect(master.STORAGE_BUCKET_CHECK).toBe(sql);
    expect(master.STORAGE_BUCKETS.pattern).toBe(master.STORAGE_BUCKET_CHECK);
    expect(master.STORAGE_BUCKET_CHECK.replace(/\\\\z/g, '')).not.toMatch(/['\\$]|\(\?:/);
    expect(master.STORAGE_BUCKET_CHECK.match(/\\\\z/g)).toHaveLength(2);
    expect(master.STORAGE_BUCKET_CHECK.endsWith('\\\\z')).toBe(true);
    expect(master.SHAPE.tenants.checks.chk_tenants_uploads_bucket).toEqual(['uploads_bucket', sql]);
    expect(master.SHAPE.tenants.checks.chk_tenants_archive_bucket).toEqual(['archive_bucket', sql]);
  });

  test('linear: the worst texts a request or a row can carry are judged in a moment, at the limit and far past it', () => {
    const worst = [
      'a' + '-'.repeat(221), 'a' + '_-'.repeat(110) + '.', ('a' + '-'.repeat(61) + '.').repeat(3) + 'a' + '-'.repeat(32),
      ('a' + '-'.repeat(61) + 'a.').repeat(3) + '-', '1.'.repeat(110) + '1-', ('1'.repeat(63) + '.').repeat(3) + '1'.repeat(29) + '!',
      'a.'.repeat(110) + 'a!', 'a'.repeat(221) + '!', 'a.'.repeat(60000), 'a' + '-'.repeat(120000), '1.'.repeat(60000) + '!', 'a'.repeat(250000),
    ];
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < 200; i += 1) for (const w of worst) { expect(rules.BUCKET_NAME_RE.test(w)).toBe(false); expect(rules.isBucketName(w)).toBe(false); }
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    expect(ms).toBeLessThan(1500);                                        // 4,800 judgements; a backtracking rule takes minutes on one
  });
});

describe('the environment-wired tenant: env GCS_BUCKET and COMMS_ARCHIVE_BUCKET', () => {
  const KINDS = [['GCS_BUCKET', 'uploadsBucket', 'uploads_bucket', UP_ONE], ['COMMS_ARCHIVE_BUCKET', 'archiveBucket', 'archive_bucket', AR_ONE]];

  test('the kinds: which column fills which field, and which env name holds the wired tenant\'s', () => {
    const { tenant } = fresh();
    expect(tenant.rules.BUCKET_KINDS).toEqual([
      { column: 'doc_bucket', field: 'docBucket', env: 'DOC_BUCKET' },
      { column: 'uploads_bucket', field: 'uploadsBucket', env: 'GCS_BUCKET' },
      { column: 'archive_bucket', field: 'archiveBucket', env: 'COMMS_ARCHIVE_BUCKET' },
    ]);
    expect(Object.isFrozen(tenant.rules.BUCKET_KINDS) && tenant.rules.BUCKET_KINDS.every(Object.isFrozen)).toBe(true);
  });

  describe.each(KINDS)('%s → record().%s', (envName, field, column, good) => {
    test.each([
      ['unset', undefined, null],
      ['blank', '   ', null],
      ['a good name', good, good],
      ['a good name with white space around it', `  ${good}\n`, good],
    ])('%s → %j, nothing logged; the other kind is untouched', (_what, value, want) => {
      if (value !== undefined) process.env[envName] = value;
      const { tenant } = fresh();
      const r = tenant.record(tenant.implicit());
      expect(r[field]).toBe(want);
      expect(Object.isFrozen(r)).toBe(true);
      const otherField = field === 'uploadsBucket' ? 'archiveBucket' : 'uploadsBucket';
      expect([r[otherField], r.docBucket]).toEqual([null, null]);
      expect(console.error).not.toHaveBeenCalled();
      expect(tenant.all()).toEqual([tenant.implicit()]);
    });

    test.each([['upper case', 'Uploads.Example'], ['a path', 'bucket/x'], ['a gs: address', 'gs://bucket-one'], ['two characters', 'ab'], ['an IP address', '10.0.0.7'], ['a goog name', 'goog-bucket'], ['a trailing hyphen', 'bucket-']])(
      'not a bucket name (%s): null, ONE log line that carries a code and never the value, nothing throws, the tenant is live', (_what, value) => {
        process.env[envName] = value;
        let tenant;
        expect(() => { tenant = fresh().tenant; }).not.toThrow();
        expect(tenant.record(tenant.implicit())[field]).toBeNull();
        expect(console.error.mock.calls.map((c) => c.join(' '))).toEqual([`[tenant] env ${envName} cannot be used (bad_${column}_env): tenant 1 has no ${column}`]);
        expect(said()).not.toContain(value);
        expect(tenant.all()).toEqual([tenant.implicit()]);
      });

    test('a registry load: the record carries the env name and NOT its row\'s column; a bad env value is ONE error alert, by code, saying the environment is to be corrected', async () => {
      process.env[envName] = good;
      const inRow = row(1, '4lsg', { up: 'in-the-row-uploads', ar: 'in-the-row-archive' });
      let s = await loaded([inRow]);
      expect(s.tenant.record(s.tenant.implicit())).toEqual({ dbName: 'yc_4lsg', status: 'active', credentialRef: null, docBucket: null, uploadsBucket: null, archiveBucket: null, hosts: [], [field]: good });
      expect(alerts()).toEqual([]);

      delete process.env[envName];                                        // unset: null, whatever the row says
      s = await loaded([inRow]);
      expect(buckets(s, 1)).toEqual([null, null, null]);
      expect(alerts()).toEqual([]);

      process.env[envName] = 'Not/A-Bucket';
      s = await loaded([inRow]);
      expect(await s.reg.refresh()).toBe(true);                           // the same rule: not alerted again
      expect(buckets(s, 1)).toEqual([null, null, null]);
      expect(s.tenant.all()).toEqual([s.tenant.implicit()]);
      expect(alerts()).toEqual([{ kind: 'tenant_registry_bad_bucket', severity: 'error', group_key: `tenant_registry_bad_bucket:${column}:1`, context: { code: `bad_${column}_env`, tenant_id: 1, column } }]);
      expect(mockAlert.mock.calls[0][1].message).toBe(`rule bad_${column}_env; tenant 1 has no ${column} until the service's environment is corrected — the tenant itself is untouched`);
      expect(said()).not.toContain('Not/A-Bucket');
    });
  });

  test('the two names the firm\'s service holds today (ref/INFRA_GCP.md) are kept as typed — the uploads bucket is named as a host is', () => {
    process.env.GCS_BUCKET = 'uploads.4lsg.com';
    process.env.COMMS_ARCHIVE_BUCKET = 'lsg-yc-comms-archive';
    const { tenant } = fresh();
    const r = tenant.record(tenant.implicit());
    expect([r.uploadsBucket, r.archiveBucket]).toEqual(['uploads.4lsg.com', 'lsg-yc-comms-archive']);
    expect(console.error).not.toHaveBeenCalled();
  });

  test('all three env names, each its own: all three kept', async () => {
    Object.assign(process.env, { DOC_BUCKET: DOCS_ONE, GCS_BUCKET: UP_ONE, COMMS_ARCHIVE_BUCKET: AR_ONE });
    const s = await loaded([ONE]);
    expect(buckets(s, 1)).toEqual([DOCS_ONE, UP_ONE, AR_ONE]);
    expect(alerts()).toEqual([]);
    expect(console.error).not.toHaveBeenCalled();
  });

  test('one name typed for the uploads AND the comms-archive bucket: kept for NEITHER — a private archive is never the bucket anyone with a link reads', async () => {
    Object.assign(process.env, { DOC_BUCKET: DOCS_ONE, GCS_BUCKET: 'one-bucket', COMMS_ARCHIVE_BUCKET: ' one-bucket ' });
    const s = await loaded([ONE]);
    expect(buckets(s, 1)).toEqual([DOCS_ONE, null, null]);
    expect(codes()).toEqual([[1, 'archive_bucket', 'duplicate_archive_bucket_env'], [1, 'uploads_bucket', 'duplicate_uploads_bucket_env']]);
    expect(console.error.mock.calls.map((c) => c.join(' ')).filter((l) => l.startsWith('[tenant] '))).toEqual([
      '[tenant] env GCS_BUCKET cannot be used (duplicate_uploads_bucket_env): tenant 1 has no uploads_bucket',
      '[tenant] env COMMS_ARCHIVE_BUCKET cannot be used (duplicate_archive_bucket_env): tenant 1 has no archive_bucket',
    ]);
    expect(said()).not.toContain('one-bucket');
  });

  test.each([['GCS_BUCKET', 'uploads_bucket', 1], ['COMMS_ARCHIVE_BUCKET', 'archive_bucket', 2]])('env DOC_BUCKET typed again as %s: neither is kept — the document bucket too — and the third is', async (envName, column, at) => {
    Object.assign(process.env, { DOC_BUCKET: DOCS_ONE, GCS_BUCKET: UP_ONE, COMMS_ARCHIVE_BUCKET: AR_ONE, [envName]: DOCS_ONE });
    const s = await loaded([ONE]);
    const want = [null, UP_ONE, AR_ONE]; want[at] = null;
    expect(buckets(s, 1)).toEqual(want);
    expect(alerts()).toEqual([
      { kind: 'tenant_registry_bad_doc_bucket', severity: 'error', group_key: 'tenant_registry_bad_doc_bucket:1', context: { code: 'duplicate_doc_bucket_env', tenant_id: 1 } },
      { kind: 'tenant_registry_bad_bucket', severity: 'error', group_key: `tenant_registry_bad_bucket:${column}:1`, context: { code: `duplicate_${column}_env`, tenant_id: 1, column } },
    ]);
    expect(console.error.mock.calls.map((c) => c.join(' '))).toContain('[tenant] env DOC_BUCKET is also the name of another kind of bucket (duplicate_doc_bucket_env): tenant 1 has no document bucket');
    expect(said()).not.toContain(DOCS_ONE);
  });

  test('a name that is not a bucket name shares nothing: it is bad, and the good name of the other kind is kept', async () => {
    Object.assign(process.env, { GCS_BUCKET: 'Bad/Name', COMMS_ARCHIVE_BUCKET: AR_ONE });
    const s = await loaded([ONE]);
    expect(buckets(s, 1)).toEqual([null, null, AR_ONE]);
    expect(codes()).toEqual([[1, 'uploads_bucket', 'bad_uploads_bucket_env']]);
  });
});

describe('every other tenant: the registry row', () => {
  test('none, a good name of each kind: on the record, frozen; a later load changes it; no alert; the read names all three columns', async () => {
    const s = await loaded([ONE, row(2, 'acme', { doc: DOCS, up: UP, ar: AR }), row(3, 'birch', { up: UP2 }), row(4, 'cedar')]);
    expect(s.db.sent).toEqual([SNAP, expect.stringMatching(/FROM tenant_hosts/), DOC_Q, STORAGE_Q, T_ALL, expect.stringMatching(/FROM tenant_credentials/), 'COMMIT']);
    expect(s.tenant.record(s.tenant.byId(2))).toEqual({ dbName: 'yc_acme', status: 'active', credentialRef: null, docBucket: DOCS, uploadsBucket: UP, archiveBucket: AR, hosts: [] });
    expect(buckets(s, 3)).toEqual([null, UP2, null]);
    expect(buckets(s, 4)).toEqual([null, null, null]);
    expect(buckets(s, 1)).toEqual([null, null, null]);
    const acme = s.tenant.byId(2);
    expect(() => { s.tenant.record(acme).uploadsBucket = 'x'; }).toThrow(TypeError);
    expect(() => { s.tenant.record(acme).archiveBucket = 'x'; }).toThrow(TypeError);
    expect(Object.keys(acme)).toEqual(['id', 'slug']);                    // the object never carries a bucket
    s.state.tenants = [ONE, row(2, 'acme', { doc: DOCS, ar: AR }), row(3, 'birch', { up: UP2, ar: AR2 }), row(4, 'cedar', { up: UP })];   // cleared, added, moved to another tenant
    expect(await s.reg.refresh()).toBe(true);
    expect([2, 3, 4].map((id) => buckets(s, id))).toEqual([[DOCS, null, AR], [null, UP2, AR2], [null, UP, null]]);
    expect(s.tenant.byId(2)).toBe(acme);
    expect(alerts()).toEqual([]);
    expect(s.reg.TENANTS_SQL_STORAGE).toBe(T_ALL);
    expect(s.reg.STORAGE_COLUMNS_SQL).toBe(STORAGE_Q);
  });

  describe.each([['uploads_bucket', 'up', 1], ['archive_bucket', 'ar', 2]])('%s', (column, key, at) => {
    test.each([
      ['upper case', 'Their-Bucket'], ['a path', 'their/bucket'], ['an empty string', ''], ['two characters', 'ab'], ['an IP address', '10.1.2.3'], ['a goog name', 'google-bucket'],
      ['223 characters', `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(31)}`], ['a number', 7], ['a list', ['their-bucket']], ['an object', { name: 'their-bucket' }],
    ])('not a bucket name (%s): that tenant has NO such bucket and is otherwise untouched — its other buckets, its place in the registry, every other tenant; ONE error alert, by code', async (_what, value) => {
      const mine = { doc: DOCS, up: UP, ar: AR, [key]: value };
      const s = await loaded([ONE, row(2, 'acme', mine), row(3, 'birch', { up: UP2, ar: AR2 })]);
      expect(await s.reg.refresh()).toBe(true);                           // the same rule: not alerted again
      expect(s.tenant.all().map((t) => t.id)).toEqual([1, 2, 3]);
      const want = [DOCS, UP, AR]; want[at] = null;
      expect(buckets(s, 2)).toEqual(want);
      expect(buckets(s, 3)).toEqual([null, UP2, AR2]);
      expect(alerts()).toEqual([{ kind: 'tenant_registry_bad_bucket', severity: 'error', group_key: `tenant_registry_bad_bucket:${column}:2`, context: { code: `bad_${column}`, tenant_id: 2, column } }]);
      expect(mockAlert.mock.calls[0][1].message).toBe(`rule bad_${column}; tenant 2 has no ${column} until its registry row is corrected — the tenant itself is untouched`);
      expect(mockAlert.mock.calls[0][1].title).toBe(`Tenant 2: its ${column} name cannot be used`);
      if (typeof value === 'string' && value.length > 2) expect(said()).not.toContain(value);
    });

    test('one name on two rows of the column (its UNIQUE key gone): NEITHER tenant gets it; the third keeps its own', async () => {
      const s = await loaded([ONE, row(2, 'acme', { [key]: 'shared-bucket' }), row(3, 'birch', { [key]: 'shared-bucket' }), row(4, 'cedar', { [key]: 'cedar-bucket' })]);
      expect([2, 3, 4].map((id) => buckets(s, id)[at])).toEqual([null, null, 'cedar-bucket']);
      expect(codes()).toEqual([[2, column, `duplicate_${column}`], [3, column, `duplicate_${column}`]]);
      expect(s.tenant.all().map((t) => t.id)).toEqual([1, 2, 3, 4]);
      expect(said()).not.toContain('shared-bucket');
    });

    test('the wired tenant\'s row is not read, so a name written there takes nothing from the tenant that holds the same name', async () => {
      const s = await loaded([row(1, '4lsg', { [key]: 'shared-bucket' }), row(2, 'acme', { [key]: 'shared-bucket' })]);
      expect([buckets(s, 1)[at], buckets(s, 2)[at]]).toEqual([null, 'shared-bucket']);
      expect(alerts()).toEqual([]);
    });

    test.each([['DOC_BUCKET', DOCS_ONE], ['GCS_BUCKET', UP_ONE], ['COMMS_ARCHIVE_BUCKET', AR_ONE]])('a row naming the bucket the service\'s own %s holds does not get it — whatever kind the wired tenant holds it as', async (envName, name) => {
      Object.assign(process.env, { DOC_BUCKET: DOCS_ONE, GCS_BUCKET: UP_ONE, COMMS_ARCHIVE_BUCKET: AR_ONE });
      const s = await loaded([ONE, row(2, 'acme', { [key]: name })]);
      expect(buckets(s, 1)).toEqual([DOCS_ONE, UP_ONE, AR_ONE]);          // the wired tenant loses nothing
      expect(buckets(s, 2)).toEqual([null, null, null]);
      expect(codes()).toEqual([[2, column, `${column}_is_implicit`]]);
      expect(envName in process.env).toBe(true);
    });
  });

  test('a row\'s DOCUMENT bucket that is the service\'s own uploads or comms-archive name is not kept either', async () => {
    Object.assign(process.env, { GCS_BUCKET: 'lsg-yc-docs-typed-as-uploads', COMMS_ARCHIVE_BUCKET: 'lsg-yc-docs-typed-as-archive' });
    const s = await loaded([ONE, row(2, 'acme', { doc: 'lsg-yc-docs-typed-as-uploads' }), row(3, 'birch', { doc: 'lsg-yc-docs-typed-as-archive' }), row(4, 'cedar', { doc: DOCS })]);
    expect([2, 3, 4].map((id) => buckets(s, id)[0])).toEqual([null, null, DOCS]);
    expect(alerts().map((a) => [a.kind, a.group_key, a.context])).toEqual([
      ['tenant_registry_bad_doc_bucket', 'tenant_registry_bad_doc_bucket:2', { code: 'doc_bucket_is_implicit', tenant_id: 2 }],
      ['tenant_registry_bad_doc_bucket', 'tenant_registry_bad_doc_bucket:3', { code: 'doc_bucket_is_implicit', tenant_id: 3 }],
    ]);
  });

  test('an env name the wired tenant itself could not keep (two kinds) is still not a row\'s to take', async () => {
    Object.assign(process.env, { GCS_BUCKET: 'one-bucket', COMMS_ARCHIVE_BUCKET: 'one-bucket' });
    const s = await loaded([ONE, row(2, 'acme', { up: 'one-bucket' })]);
    expect(buckets(s, 1)).toEqual([null, null, null]);
    expect(buckets(s, 2)).toEqual([null, null, null]);
    expect(codes()).toEqual([[1, 'archive_bucket', 'duplicate_archive_bucket_env'], [1, 'uploads_bucket', 'duplicate_uploads_bucket_env'], [2, 'uploads_bucket', 'uploads_bucket_is_implicit']]);
  });

  test('an env name typed in another case still reserves the real, lower-case bucket: a row naming it does not get it, in any column', async () => {
    Object.assign(process.env, { DOC_BUCKET: 'LSG-YC-Docs-One', GCS_BUCKET: 'Uploads.One.Example.TEST', COMMS_ARCHIVE_BUCKET: AR_ONE });
    const s = await loaded([ONE, row(2, 'acme', { doc: 'lsg-yc-docs-one', ar: 'uploads.one.example.test' }), row(3, 'birch', { up: 'lsg-yc-docs-one', ar: 'uploads.one.example.tes' }), row(4, 'cedar', { up: 'uploads.one.example.test' })]);
    expect(buckets(s, 1)).toEqual([null, null, AR_ONE]);                  // the mistyped names are no bucket names: the wired tenant has neither
    expect(buckets(s, 2)).toEqual([null, null, null]);
    expect(buckets(s, 3)).toEqual([null, null, 'uploads.one.example.tes']);   // a name that is not the env name in any case is the row's own
    expect(buckets(s, 4)).toEqual([null, null, null]);
    // one name on two rows AND reserved: the duplicate rule is asked first, as for any name
    expect(codes()).toEqual(expect.arrayContaining([[1, 'uploads_bucket', 'bad_uploads_bucket_env'], [2, 'archive_bucket', 'duplicate_archive_bucket'], [4, 'uploads_bucket', 'duplicate_uploads_bucket']]));
    expect(alerts().filter((a) => a.kind === 'tenant_registry_bad_doc_bucket').map((a) => [a.context.tenant_id, a.context.code]).sort()).toEqual([[1, 'bad_doc_bucket_env'], [2, 'duplicate_doc_bucket']]);
    expect(codes()).toContainEqual([3, 'uploads_bucket', 'duplicate_uploads_bucket']);
    // … and alone on the registry, each is refused as the wired tenant's
    mockAlert.mockClear();
    const t = await loaded([ONE, row(2, 'acme', { doc: 'lsg-yc-docs-one' }), row(3, 'birch', { ar: 'uploads.one.example.test' })]);
    expect([buckets(t, 2), buckets(t, 3)]).toEqual([[null, null, null], [null, null, null]]);
    expect(codes()).toContainEqual([3, 'archive_bucket', 'archive_bucket_is_implicit']);
    expect(alerts().filter((a) => a.kind === 'tenant_registry_bad_doc_bucket').map((a) => [a.context.tenant_id, a.context.code]).sort()).toEqual([[1, 'bad_doc_bucket_env'], [2, 'doc_bucket_is_implicit']]);
  });

  describe('one name, one holder, one kind: across the columns', () => {
    const NAME = 'lsg-yc-docs-shared';                                    // a name every kind\'s shape takes

    test.each([
      ['tenant 2\'s document bucket and tenant 3\'s uploads bucket', { doc: NAME }, { up: NAME }, [[2, undefined, 'duplicate_doc_bucket'], [3, 'uploads_bucket', 'duplicate_uploads_bucket']]],
      ['tenant 2\'s document bucket and tenant 3\'s comms-archive bucket', { doc: NAME }, { ar: NAME }, [[2, undefined, 'duplicate_doc_bucket'], [3, 'archive_bucket', 'duplicate_archive_bucket']]],
      ['tenant 2\'s uploads bucket and tenant 3\'s comms-archive bucket', { up: NAME }, { ar: NAME }, [[2, 'uploads_bucket', 'duplicate_uploads_bucket'], [3, 'archive_bucket', 'duplicate_archive_bucket']]],
      ['tenant 2\'s comms-archive bucket and tenant 3\'s uploads bucket', { ar: NAME }, { up: NAME }, [[2, 'archive_bucket', 'duplicate_archive_bucket'], [3, 'uploads_bucket', 'duplicate_uploads_bucket']]],
    ])('%s: NEITHER holds it, and each keeps the buckets it holds alone', async (_what, two, three, want) => {
      const s = await loaded([ONE, row(2, 'acme', { ar: AR, ...two }), row(3, 'birch', { doc: 'lsg-yc-docs-birch-01', ...three }), row(4, 'cedar', { up: UP })]);
      const mine = (given, own) => [given.doc === NAME ? null : (own.doc || null), given.up === NAME ? null : (own.up || null), given.ar === NAME ? null : (own.ar || null)];
      expect(buckets(s, 2)).toEqual(mine(two, { ar: two.ar === NAME ? null : AR }));
      expect(buckets(s, 3)).toEqual(mine(three, { doc: 'lsg-yc-docs-birch-01' }));
      expect(buckets(s, 4)).toEqual([null, UP, null]);
      expect(codes()).toEqual(want);
      expect(s.tenant.all().map((t) => t.id)).toEqual([1, 2, 3, 4]);
    });

    test.each([
      ['its document and its uploads bucket', { doc: NAME, up: NAME, ar: AR }, [null, null, AR], [[2, undefined, 'duplicate_doc_bucket'], [2, 'uploads_bucket', 'duplicate_uploads_bucket']]],
      ['its uploads and its comms-archive bucket', { doc: DOCS, up: NAME, ar: NAME }, [DOCS, null, null], [[2, 'archive_bucket', 'duplicate_archive_bucket'], [2, 'uploads_bucket', 'duplicate_uploads_bucket']]],
      ['all three', { doc: NAME, up: NAME, ar: NAME }, [null, null, null], [[2, undefined, 'duplicate_doc_bucket'], [2, 'archive_bucket', 'duplicate_archive_bucket'], [2, 'uploads_bucket', 'duplicate_uploads_bucket']]],
    ])('one row naming one bucket twice (%s — the row\'s CHECK gone): it holds none of them', async (_what, given, want, alerted) => {
      const s = await loaded([ONE, row(2, 'acme', given)]);
      expect(buckets(s, 2)).toEqual(want);
      expect(codes()).toEqual(alerted);
    });

    test('three rows, three columns, one name: nobody holds it — the first judged does not win it by being first', async () => {
      const s = await loaded([ONE, row(2, 'acme', { doc: NAME }), row(3, 'birch', { up: NAME }), row(4, 'cedar', { ar: NAME })]);
      expect([2, 3, 4].map((id) => buckets(s, id))).toEqual([[null, null, null], [null, null, null], [null, null, null]]);
      expect(alerts()).toHaveLength(3);
    });

    test('a name that is not the column\'s shape is still a holder: the well-formed cell that shares it is not kept', async () => {
      // 'shared.example' is no document bucket name; as an uploads bucket it is one
      const s = await loaded([ONE, row(2, 'acme', { doc: 'shared.example' }), row(3, 'birch', { up: 'shared.example' })]);
      expect([buckets(s, 2), buckets(s, 3)]).toEqual([[null, null, null], [null, null, null]]);
      expect(alerts().map((a) => a.context.code)).toEqual(['bad_doc_bucket', 'duplicate_uploads_bucket']);
    });
  });

  test('the faults are handed over in order — by tenant, then column — whatever order the rows came in, frozen', () => {
    jest.resetModules();
    const tenant = require('../lib/tenant');                              // alone: the loader has not claimed the registry
    const res = tenant.claimRegistry().apply({
      tenants: [ONE, row(4, 'cedar', { up: 'shared-bucket' }), row(3, 'birch', { up: 'Bad-3', ar: 'shared-bucket' }), row(2, 'acme', { ar: 'Bad-2', up: 'x' })],
      hosts: [],
    });
    expect(res.storageBucketFaults).toEqual([
      { id: 2, column: 'archive_bucket', rule: 'bad_archive_bucket' }, { id: 2, column: 'uploads_bucket', rule: 'bad_uploads_bucket' },
      { id: 3, column: 'archive_bucket', rule: 'duplicate_archive_bucket' }, { id: 3, column: 'uploads_bucket', rule: 'bad_uploads_bucket' },
      { id: 4, column: 'uploads_bucket', rule: 'duplicate_uploads_bucket' },
    ]);
    expect(Object.isFrozen(res.storageBucketFaults) && res.storageBucketFaults.every(Object.isFrozen)).toBe(true);
    expect(res.bucketFaults).toEqual([]);
  });

  test('a tenant set aside for a fault of its row is ONE alert — its buckets are not more', async () => {
    await loaded([ONE, row(2, 'acme', { up: 'Bad', ar: 'Bad', status: 'nonsense' })]);
    expect(alerts().map((a) => a.kind)).toEqual(['tenant_registry_tenant_quarantined']);
  });

  test('corrected, the alert is armed again; another rule for the same cell is another alert; two columns of one tenant are two alerts under two group keys', async () => {
    const s = await loaded([ONE, row(2, 'acme', { up: 'Bad', ar: 'Bad' })]);
    expect(alerts().map((a) => a.group_key)).toEqual(['tenant_registry_bad_bucket:archive_bucket:2', 'tenant_registry_bad_bucket:uploads_bucket:2']);
    expect(await s.reg.refresh()).toBe(true);
    expect(alerts()).toHaveLength(2);
    s.state.tenants = [ONE, row(2, 'acme', { up: UP, ar: 'Bad' })];       // one corrected
    expect(await s.reg.refresh()).toBe(true);
    expect(alerts()).toHaveLength(2);
    expect(buckets(s, 2)).toEqual([null, UP, null]);
    s.state.tenants = [ONE, row(2, 'acme', { up: 'Bad', ar: 'Bad' })];    // and wrong again: a third alert, for that column alone
    expect(await s.reg.refresh()).toBe(true);
    expect(codes().slice(2)).toEqual([[2, 'uploads_bucket', 'bad_uploads_bucket']]);
    s.state.tenants = [ONE, row(2, 'acme', { up: 'Bad', ar: UP2 }), row(3, 'birch', { up: UP2 })];   // the archive cell: another rule now
    expect(await s.reg.refresh()).toBe(true);
    expect(codes().slice(3)).toEqual([[2, 'archive_bucket', 'duplicate_archive_bucket'], [3, 'uploads_bucket', 'duplicate_uploads_bucket']]);
  });
});

describe('a registry made before the two columns', () => {
  test.each([['neither column', [{ n: 0 }]], ['one of the two', [{ n: 1 }]], ['no answer', []], ['two answers', [{ n: 2 }, { n: 2 }]], ['an answer of three', [{ n: 3 }]]])(
    '%s: the load stands on the read that names doc_bucket alone; no tenant has either bucket but the wired one (its env); ONE warning, once', async (_what, storage) => {
      Object.assign(process.env, { GCS_BUCKET: UP_ONE, COMMS_ARCHIVE_BUCKET: AR_ONE });
      const s = await loaded([ONE, row(2, 'acme', { doc: DOCS, up: UP, ar: AR })], { storage });
      expect(s.db.sent).toEqual([SNAP, expect.stringMatching(/FROM tenant_hosts/), DOC_Q, STORAGE_Q, T_DOC, expect.stringMatching(/FROM tenant_credentials/), 'COMMIT']);
      expect(buckets(s, 2)).toEqual([DOCS, null, null]);
      expect(buckets(s, 1)).toEqual([null, UP_ONE, AR_ONE]);
      expect(await s.reg.refresh()).toBe(true);
      expect(alerts()).toEqual([{ kind: 'tenant_registry_no_bucket_column', severity: 'warning', group_key: 'tenant_registry_no_bucket_column:uploads_bucket+archive_bucket', context: { code: 'storage_bucket_columns_absent', columns: ['uploads_bucket', 'archive_bucket'] } }]);
      expect(mockAlert.mock.calls[0][1].message).toBe('code storage_bucket_columns_absent; every tenant but 1 is read without an uploads bucket and without a comms-archive bucket until the columns are added: node scripts/ycMasterStorageBuckets.js --apply');
    });

  test('the columns arrive while the service runs: the next load reads them, with no restart; taken away again, the warning is raised again', async () => {
    const s = await loaded([ONE, row(2, 'acme', { up: UP, ar: AR })], { storage: [{ n: 0 }] });
    expect(buckets(s, 2)).toEqual([null, null, null]);
    expect(alerts()).toHaveLength(1);
    s.state.storage = [{ n: 2 }];
    s.db.sent.length = 0;
    expect(await s.reg.refresh()).toBe(true);
    expect(s.db.sent).toContain(T_ALL);
    expect(buckets(s, 2)).toEqual([null, UP, AR]);
    expect(alerts()).toHaveLength(1);
    s.state.storage = [{ n: 0 }];
    expect(await s.reg.refresh()).toBe(true);
    expect(buckets(s, 2)).toEqual([null, null, null]);
    expect(alerts().map((a) => a.kind)).toEqual(['tenant_registry_no_bucket_column', 'tenant_registry_no_bucket_column']);
  });

  test('a registry without doc_bucket: the second question is not asked, and its warning names the script that comes FIRST — one thing to do at a time', async () => {
    const s = await loaded([ONE, row(2, 'acme', { doc: DOCS, up: UP, ar: AR })], { docColumn: false });
    expect(s.db.sent).toEqual([SNAP, expect.stringMatching(/FROM tenant_hosts/), DOC_Q, T_NONE, expect.stringMatching(/FROM tenant_credentials/), 'COMMIT']);
    expect(buckets(s, 2)).toEqual([null, null, null]);
    expect(alerts().map((a) => a.kind)).toEqual(['tenant_registry_no_doc_bucket_column']);
  });

  test('the second question failing fails the load as any read does — the registry in hand is kept, nothing is guessed', async () => {
    const s = await loaded([ONE, row(2, 'acme', { up: UP })]);
    expect(buckets(s, 2)).toEqual([null, UP, null]);
    s.state.storageFails = Object.assign(new Error('gone'), { code: 'PROTOCOL_CONNECTION_LOST' });
    s.state.tenants = [ONE, row(2, 'acme', { up: UP2 })];
    expect(await s.reg.refresh()).toBe(false);
    expect(buckets(s, 2)).toEqual([null, UP, null]);
  });
});

describe('tenantDb.uploadsBucketFor / archiveBucketFor: the one way to each name', () => {
  const coded = (fn) => { try { fn(); return 'no throw'; } catch (e) { return e.code || e.name; } };
  const fake = () => ({ query() {} });                                   // a handle nobody handed out
  const GETTERS = [['uploadsBucketFor', 'GCS_BUCKET', 'up', UP_ONE, UP, 1], ['archiveBucketFor', 'COMMS_ARCHIVE_BUCKET', 'ar', AR_ONE, AR, 2]];

  describe.each(GETTERS)('%s', (getter, envName, key, ones, name, at) => {
    test.each([['set', ones, ones], ['unset', undefined, null], ['blank', '  ', null], ['not a bucket name', 'Their/Bucket', null]])(`the wired tenant, env ${envName} %s: asked on its own pool, with no ambient`, (_what, env, want) => {
      if (env !== undefined) process.env[envName] = env;
      const s = fresh();
      const one = s.tenantDb.getDb(s.tenant.implicit());
      expect(s.tenantDb[getter](one, 'store.test')).toBe(want);
      // strict: with ONE tenant in the registry a handle nobody handed out still names no tenant
      expect(coded(() => s.tenantDb[getter](fake(), 'store.test'))).toBe('NO_TENANT');
      expect(coded(() => s.tenantDb[getter](null, 'store.test'))).toBe('NO_TENANT');
      expect(coded(() => s.tenantDb[getter](undefined, 'store.test'))).toBe('NO_TENANT');
    });

    test('each tenant gets its own and no other\'s: a name, none, a faulted cell (none); never another kind\'s name; one tenant\'s handle under another\'s ambient is refused', async () => {
      Object.assign(process.env, { DOC_BUCKET: DOCS_ONE, GCS_BUCKET: UP_ONE, COMMS_ARCHIVE_BUCKET: AR_ONE });
      const otherKey = key === 'up' ? 'ar' : 'up';
      const s = await loaded([ONE, row(2, 'acme', { doc: DOCS, [key]: name, [otherKey]: 'acme-other-kind' }), row(3, 'birch', { doc: 'lsg-yc-docs-birch-01', [otherKey]: 'birch-other-kind' }), row(4, 'cedar', { [key]: 'Their/Bucket' })]);
      const T = (id) => s.tenant.byId(id);
      const one = s.tenantDb.getDb(s.tenant.implicit());
      const as = (id, handle = fake()) => s.tenant.run(T(id), () => s.tenantDb[getter](handle, 'store.test'));
      expect([1, 2, 3, 4].map((id) => as(id))).toEqual([ones, name, null, null]);
      expect(typeof as(2)).toBe('string');                                // a string or null, never the record
      expect(as(2)).toBe(buckets(s, 2)[at]);
      expect(s.tenantDb[getter](one, 'store.test')).toBe(ones);
      expect(as(1, one)).toBe(ones);
      let err = null;
      try { as(2, one); } catch (e) { err = e; }
      expect(err).toMatchObject({ code: 'TENANT_MISMATCH' });
      expect(err.message).toBe('store.test: the db handle belongs to tenant 1 but the ambient tenant is 2');
      expect(coded(() => s.tenantDb[getter](fake(), 'store.test'))).toBe('NO_TENANT');
      // the same refusals strict tenantFor gives, and docBucketFor, for the same arguments
      for (const [handle, id] of [[one, 2], [fake(), null], [null, null]]) {
        const ask = (fn) => (id === null ? coded(fn) : coded(() => s.tenant.run(T(id), fn)));
        expect(ask(() => s.tenantDb[getter](handle, 'x'))).toBe(ask(() => s.tenantDb.tenantFor(handle, 'x', { strict: true })));
        expect(ask(() => s.tenantDb[getter](handle, 'x'))).toBe(ask(() => s.tenantDb.docBucketFor(handle, 'x')));
      }
    });

    test('nothing is kept: a name set, changed or taken away at a registry load is the next answer; a registry without the columns is none; a tenant that left has none', async () => {
      const s = await loaded([ONE, row(2, 'acme'), row(3, 'birch', { [key]: 'birch-bucket' })]);
      const two = s.tenant.byId(2); const three = s.tenant.byId(3);
      const as = (t) => s.tenant.run(t, () => s.tenantDb[getter]({}, 'store.test'));
      expect([as(two), as(three)]).toEqual([null, 'birch-bucket']);
      s.state.tenants = [ONE, row(2, 'acme', { [key]: name }), row(3, 'birch')];
      expect(await s.reg.refresh()).toBe(true);
      expect([as(two), as(three)]).toEqual([name, null]);
      s.state.storage = [{ n: 0 }];
      expect(await s.reg.refresh()).toBe(true);
      expect([as(two), as(three)]).toEqual([null, null]);
      s.state.storage = [{ n: 2 }];
      s.state.tenants = [ONE, row(2, 'acme', { [key]: name })];
      expect(await s.reg.refresh()).toBe(true);
      expect(s.tenant.record(three)).toBeNull();
      expect(as(three)).toBeNull();                                       // no record: no bucket — never another tenant's
      expect(as(two)).toBe(name);
    });
  });

  test('the three getters answer three different fields of one record', async () => {
    const s = await loaded([ONE, row(2, 'acme', { doc: DOCS, up: UP, ar: AR })]);
    const as = (g) => s.tenant.run(s.tenant.byId(2), () => s.tenantDb[g]({}, 'store.test'));
    expect([as('docBucketFor'), as('uploadsBucketFor'), as('archiveBucketFor')]).toEqual([DOCS, UP, AR]);
  });

  test('the jest seam: a record given the names carries them; one given none has null', () => {
    const { tenant } = fresh();
    const acme = tenant._test({ add: { id: 2, slug: 'acme', record: { dbName: 'yc_acme', uploadsBucket: UP, archiveBucket: AR } } });
    const birch = tenant._test({ add: { id: 3, slug: 'birch' } });
    expect([tenant.record(acme).uploadsBucket, tenant.record(acme).archiveBucket, tenant.record(birch).uploadsBucket, tenant.record(birch).archiveBucket]).toEqual([UP, AR, null, null]);
  });
});

describe('the statements', () => {
  const master = require('../scripts/ycMasterCreate');
  const mig = require('../scripts/ycMasterStorageBuckets');
  const P = master.STORAGE_BUCKET_CHECK;

  test('a new registry is created with the two columns after doc_bucket, their keys, their CHECKs and the CHECK that a row\'s three names differ', () => {
    const create = master.ddl('`m`')[0][1];
    const up = "  `uploads_bucket` varchar(222) DEFAULT NULL COMMENT '" + master.STORAGE_BUCKETS.columns[0].comment + "'";
    const ar = "  `archive_bucket` varchar(222) DEFAULT NULL COMMENT '" + master.STORAGE_BUCKETS.columns[1].comment + "'";
    expect(create).toContain(`${up},\n${ar},\n  \`created_at\``);
    expect(create).toContain("',\n  `uploads_bucket` varchar(222)");
    expect(create.indexOf('`doc_bucket` varchar(63)')).toBeLessThan(create.indexOf('`uploads_bucket` varchar(222)'));
    expect(create).toContain('UNIQUE KEY `uq_tenants_uploads_bucket` (`uploads_bucket`),');
    expect(create).toContain('UNIQUE KEY `uq_tenants_archive_bucket` (`archive_bucket`),');
    expect(create).toContain(`CONSTRAINT \`chk_tenants_uploads_bucket\` CHECK (regexp_like(\`uploads_bucket\`, '${P}', 'c')),`);
    expect(create).toContain(`CONSTRAINT \`chk_tenants_archive_bucket\` CHECK (regexp_like(\`archive_bucket\`, '${P}', 'c')),`);
    expect(create).toContain('CONSTRAINT `chk_tenants_buckets_distinct` CHECK ((`doc_bucket` <> `uploads_bucket`) and (`doc_bucket` <> `archive_bucket`) and (`uploads_bucket` <> `archive_bucket`))');
    expect(master.COLUMNS.tenants).toEqual(['id', 'slug', 'db_name', 'status', 'credential_ref', 'schema_version', 'doc_bucket', 'uploads_bucket', 'archive_bucket', 'created_at', 'updated_at']);
    expect(master.SHAPE.tenants.indexes.uq_tenants_uploads_bucket).toEqual([true, ['uploads_bucket']]);
    expect(master.SHAPE.tenants.indexes.uq_tenants_archive_bucket).toEqual([true, ['archive_bucket']]);
    expect(master.SHAPE.tenants.exprs.chk_tenants_buckets_distinct).toBe('((`doc_bucket`<>`uploads_bucket`)and(`doc_bucket`<>`archive_bucket`)and(`uploads_bucket`<>`archive_bucket`))');
    expect(master.STORAGE_BUCKETS.distinct).toEqual({ check: 'chk_tenants_buckets_distinct', sql: '(`doc_bucket` <> `uploads_bucket`) and (`doc_bucket` <> `archive_bucket`) and (`uploads_bucket` <> `archive_bucket`)', expr: master.SHAPE.tenants.exprs.chk_tenants_buckets_distinct });
  });

  test('the comments say what each bucket is, who writes it and that the wired tenant\'s row is not read; a doubled quote is the only quote in them', () => {
    const [up, ar] = master.STORAGE_BUCKETS.columns;
    expect([up.column, up.after, up.check, up.index]).toEqual(['uploads_bucket', 'doc_bucket', 'chk_tenants_uploads_bucket', 'uq_tenants_uploads_bucket']);
    expect([ar.column, ar.after, ar.check, ar.index]).toEqual(['archive_bucket', 'uploads_bucket', 'chk_tenants_archive_bucket', 'uq_tenants_archive_bucket']);
    expect(up.comment).toMatch(/uploads bucket/);
    expect(ar.comment).toMatch(/comms-archive bucket/);
    for (const c of [up, ar]) {
      expect(c.comment).toMatch(/Written ONLY by scripts\/tenants\.js/);
      expect(c.comment).toMatch(/NOT read/);
      expect(c.comment.replace(/''/g, '')).not.toMatch(/['\\]/);
      expect(c.comment.replace(/''/g, "'").length).toBeLessThanOrEqual(1024);   // the engine's limit for a column comment
    }
    expect(master.STORAGE_BUCKETS.script).toBe('scripts/ycMasterStorageBuckets.js');
  });

  test('the table as it was before the two columns: today\'s less the columns, their keys, their CHECKs and the CHECK that came with them; and before doc_bucket, less that too', () => {
    const b = master.BEFORE_STORAGE_BUCKETS;
    expect(b.columns).toEqual(['id', 'slug', 'db_name', 'status', 'credential_ref', 'schema_version', 'doc_bucket', 'created_at', 'updated_at']);
    expect(Object.keys(b.shape.checks)).toEqual(['chk_tenants_slug', 'chk_tenants_db_name', 'chk_tenants_status', 'chk_tenants_doc_bucket']);
    expect(Object.keys(b.shape.indexes)).toEqual(['PRIMARY', 'uq_tenants_slug', 'uq_tenants_db_name', 'uq_tenants_doc_bucket']);
    expect(b.shape.exprs).toEqual({ chk_tenants_id: '(`id`>=1)' });
    expect(master.BEFORE_DOC_BUCKET.columns).toEqual(b.columns.filter((c) => c !== 'doc_bucket'));
    expect(Object.keys(master.SHAPE.tenants.checks)).toEqual([...Object.keys(b.shape.checks), 'chk_tenants_uploads_bucket', 'chk_tenants_archive_bucket']);
  });

  test('the migration is ONE statement that adds exactly what a new registry has, where it has it', () => {
    const alter = mig.ddl('`m`');
    const [up, ar] = master.STORAGE_BUCKETS.columns;
    expect(alter.split('\n')).toEqual([
      'ALTER TABLE `m`.`tenants`',
      // doc_bucket as a new registry has it, word for word: nothing of the column changes but its comment
      `  MODIFY COLUMN \`doc_bucket\` varchar(63) DEFAULT NULL COMMENT '${master.DOC_BUCKET.comment}',`,
      `  ADD COLUMN \`uploads_bucket\` varchar(222) DEFAULT NULL COMMENT '${up.comment}' AFTER \`doc_bucket\`,`,
      `  ADD COLUMN \`archive_bucket\` varchar(222) DEFAULT NULL COMMENT '${ar.comment}' AFTER \`uploads_bucket\`,`,
      '  ADD UNIQUE KEY `uq_tenants_uploads_bucket` (`uploads_bucket`),',
      '  ADD UNIQUE KEY `uq_tenants_archive_bucket` (`archive_bucket`),',
      `  ADD CONSTRAINT \`chk_tenants_uploads_bucket\` CHECK (regexp_like(\`uploads_bucket\`, '${P}', 'c')),`,
      `  ADD CONSTRAINT \`chk_tenants_archive_bucket\` CHECK (regexp_like(\`archive_bucket\`, '${P}', 'c')),`,
      '  ADD CONSTRAINT `chk_tenants_buckets_distinct` CHECK ((`doc_bucket` <> `uploads_bucket`) and (`doc_bucket` <> `archive_bucket`) and (`uploads_bucket` <> `archive_bucket`)),',
      '  ALGORITHM=COPY, LOCK=SHARED',
    ]);
    expect(alter.match(/\b(ALTER|CREATE|DROP|UPDATE|INSERT) /g)).toEqual(['ALTER ']);
    expect(mig.TABLE).toBe('tenants');
    expect(master.ddl('`m`')[0][1]).toContain(`\n  \`doc_bucket\` varchar(63) DEFAULT NULL COMMENT '${master.DOC_BUCKET.comment}',\n`);
    // where the two columns are there and the comment is the first one: the comment, nothing else
    expect(mig.commentDdl('`m`').split('\n')).toEqual(['ALTER TABLE `m`.`tenants`', `  MODIFY COLUMN \`doc_bucket\` varchar(63) DEFAULT NULL COMMENT '${master.DOC_BUCKET.comment}'`]);
  });

  test('a server that does not answer: nothing was started is what is said, and the connection is closed', async () => {
    let ended = 0;
    const deaf = { createConnection: (o) => { deaf.options = o; return { promise: () => ({ query: async () => { throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:3306 as root'), { code: 'ECONNREFUSED' }); }, end: async () => { ended += 1; } }) }; } };
    const err = await mig.open(deaf, { host: 'h', user: 'u', password: 'p' }).catch((e) => e);
    expect(err).toMatchObject({ code: 'NOT_REACHED', message: 'the server did not answer (ECONNREFUSED)' });   // the driver's code, never its text
    expect(ended).toBe(1);
    expect(deaf.options).toEqual({ host: 'h', user: 'u', password: 'p', timezone: 'Z', connectTimeout: 15000 });
    // one that answers is handed back, asked one harmless question
    const asked = [];
    const conn = { query: async (sql) => { asked.push(sql); return [[{ 1: 1 }]]; }, end: async () => { ended += 1; } };
    expect(await mig.open({ createConnection: () => ({ promise: () => conn }) }, {})).toBe(conn);
    expect(asked).toEqual(['SELECT 1']);
    expect(ended).toBe(1);
    expect(mig.closing(false)).toBe('NO-GO — nothing was started and nothing was changed. Fix what the line above says, then run again.');
    expect(mig.closing(true)).toBe('NO-GO — could not finish. Nothing was changed unless a ✓ line says so. Run again to resume.');
    // the command line opens its connection through open() and ends on closing(): `conn` is set only once a server answered
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'ycMasterStorageBuckets.js'), 'utf8');
    expect(src).toContain('      conn = await open(mysql, {');
    expect(src).toContain('${closing(!!conn)}');
    expect(src.split('createConnection(').length - 1).toBe(1);
  });

  test('a real port nothing listens on: the same refusal, quickly', async () => {
    const err = await mig.open(require('mysql2'), { host: '127.0.0.1', port: 1, user: 'nobody', password: '' }).catch((e) => e);
    expect(err).toMatchObject({ code: 'NOT_REACHED' });
    expect(err.message).toMatch(/^the server did not answer \([A-Z_]+\)$/);
  }, 20000);

  test('the filed record is the statement the script runs, and names no row', () => {
    const filed = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-30_yc_master_storage_buckets.sql'), 'utf8');
    expect(filed.endsWith(`\n\n${mig.ddl('`yc_master`')};\n`)).toBe(true);
    expect(filed.split('ALTER TABLE')).toHaveLength(2);
    expect(filed).not.toMatch(/INSERT INTO|UPDATE |DROP /i);
  });
});

describe('the command line', () => {
  const cli = require('../scripts/tenants');
  const prov = require('../services/platform/provisionTenant');
  const dead = { query() { throw new Error('a refused command line must not reach the database'); } };

  test('set-uploads-bucket and set-archive-bucket are verbs; each option takes a value, --clear none; provision takes neither name', () => {
    expect(cli.VERBS).toEqual(expect.arrayContaining(['set-uploads-bucket', 'set-archive-bucket']));
    expect(cli.parseArgs(['set-uploads-bucket', 'acme', '--uploads-bucket', UP, '--apply'])).toEqual({ verb: 'set-uploads-bucket', positional: ['acme'], flags: { '--uploads-bucket': [UP], '--apply': [true] } });
    expect(cli.parseArgs(['set-archive-bucket', 'acme', '--archive-bucket', AR])).toEqual({ verb: 'set-archive-bucket', positional: ['acme'], flags: { '--archive-bucket': [AR] } });
    expect(cli.parseArgs(['set-archive-bucket', 'acme', '--clear'])).toEqual({ verb: 'set-archive-bucket', positional: ['acme'], flags: { '--clear': [true] } });
    expect(cli.parseArgs(['set-uploads-bucket', 'acme', '--uploads-bucket'])).toEqual({ error: '--uploads-bucket needs a value' });
    expect(cli.parseArgs(['set-archive-bucket', 'acme', '--archive-bucket', '--clear'])).toEqual({ error: '--archive-bucket needs a value' });
  });

  test.each([['set-uploads-bucket', '--uploads-bucket'], ['set-archive-bucket', '--archive-bucket']])('%s: a command line that cannot be read is one NO-GO line and never reaches the database', async (verb, flag) => {
    const lines = [];
    const r = await cli.main([verb, 'acme', flag], { conn: dead, log: (l) => lines.push(String(l)), env: {} });
    expect(r).toEqual({ ok: false });
    expect(lines).toEqual([`\nNO-GO — ${flag} needs a value. Nothing was changed.`]);
  });

  test('the three kinds the set verbs know: column, ledger step, option, the env name of the wired tenant\'s, and the shape each takes', () => {
    expect(Object.keys(prov.BUCKETS)).toEqual(['doc', 'uploads', 'archive']);
    expect(Object.values(prov.BUCKETS).map((k) => [k.column, k.step, k.noun, k.flag, k.env])).toEqual([
      ['doc_bucket', 'doc_bucket', 'document bucket', '--doc-bucket', 'DOC_BUCKET'],
      ['uploads_bucket', 'uploads_bucket', 'uploads bucket', '--uploads-bucket', 'GCS_BUCKET'],
      ['archive_bucket', 'archive_bucket', 'comms-archive bucket', '--archive-bucket', 'COMMS_ARCHIVE_BUCKET'],
    ]);
    expect([prov.UPLOADS_BUCKET_STEP, prov.ARCHIVE_BUCKET_STEP]).toEqual(['uploads_bucket', 'archive_bucket']);
    // the document bucket keeps the provider's prefix; the other two take any bucket name, and exactly those
    expect([prov.BUCKETS.doc.isName(UP), prov.BUCKETS.doc.isName(DOCS)]).toEqual([false, true]);
    for (const kind of ['uploads', 'archive']) expect(CORPUS.map(([n]) => [n, prov.BUCKETS[kind].isName(n)])).toEqual(CORPUS);
    expect(prov.BUCKETS.uploads.badName).toMatch(/^the uploads bucket name is not a bucket name Google Cloud Storage accepts/);
    expect(prov.BUCKETS.archive.badName).toMatch(/^the comms-archive bucket name is not a bucket name Google Cloud Storage accepts/);
  });

  test('provisioning\'s request takes no uploads or comms-archive name: a bucket of either kind is given by its verb alone', () => {
    const ok = { slug: 'acme', dbName: 'yc_acme', hosts: [{ hostname: 'acme.platform.example.test', role: 'app' }], timezone: 'America/Chicago' };
    const v = prov.validateRequest({ ...ok, uploadsBucket: UP, archiveBucket: AR }, { platformZone: 'platform.example.test' });
    expect(v.request).not.toHaveProperty('uploadsBucket');
    expect(v.request).not.toHaveProperty('archiveBucket');
    expect(cli.parseArgs(['provision', '--slug', 'acme', '--uploads-bucket', UP]).flags['--uploads-bucket']).toEqual([UP]);   // read by the parser, used by no step of provision
  });
});
