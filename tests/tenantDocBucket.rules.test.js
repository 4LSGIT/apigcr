// tests/tenantDocBucket.rules.test.js
//
/**
 * A tenant's document bucket NAME lives on the platform registry
 * (`tenants.doc_bucket`) and reaches the app as `docBucket` on the tenant's
 * record (lib/tenant.js). No database: the loader reads a stub handle that
 * answers by SQL text (the real engine is tests/tenantDocBucket.mysql.test.js).
 *
 *   - the shape has ONE source, services/gcsDocumentProvider.js BUCKET_SHAPE:
 *     the registry's CHECK pattern is that rule to the character, and
 *     lib/tenant.js loads the provider only when a record is built — never
 *     while it loads;
 *   - tenant 1: env DOC_BUCKET (unset, blank, good, not the shape); its
 *     registry row's column is not read;
 *   - every other tenant: the row's value — null, a good name, and each way a
 *     name is not kept (bad_doc_bucket, duplicate_doc_bucket,
 *     doc_bucket_is_implicit, doc_bucket_shape_unread). None of them refuses
 *     the load or sets the tenant aside; each is one error alert per tenant
 *     and rule;
 *   - a registry WITHOUT the column loads: the question is asked first, the
 *     column is not named, every bucket is null, one warning alert;
 *   - what a reader gets: tenantDb.tenantFor() answers the tenant OBJECT
 *     ({ id, slug }, made once), so the bucket is read from that tenant's
 *     record — the object itself never carries it;
 *   - the filed migration record is the statement scripts/ycMasterDocBucket.js
 *     runs; the command line knows the verb and its two options.
 *
 *   npx jest tests/tenantDocBucket.rules.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const mockAlert = jest.fn();
jest.mock('../lib/alerting', () => ({ alert: (...args) => mockAlert(...args) }));
jest.mock('../lib/platformDb', () => ({ platformDb: () => ({ sink: true }) }));
jest.mock('../startup/db', () => ({ __pool: 'main' }));       // tenant 1's main pool, as tenantDb.getDb hands it out
// counts each load of the provider, and lets one test take its export away
const mockProvider = { loads: 0, broken: false, noShape: false };
jest.mock('../services/gcsDocumentProvider', () => {
  mockProvider.loads += 1;
  if (mockProvider.broken) throw new Error('the provider does not load');
  const real = jest.requireActual('../services/gcsDocumentProvider');
  return mockProvider.noShape ? { ...real, BUCKET_SHAPE: undefined } : real;
});

const ENV = ['MASTER_DATABASE', 'MASTER_CREDENTIALS_KEY', 'TENANT_SLUG', 'database', 'DOC_BUCKET'];
const kept = {};
const GOOD = 'lsg-yc-docs-acme-7f3a';
const OTHER = 'lsg-yc-docs-birch-01';
const ONES = 'lsg-yc-docs-one';

beforeEach(() => {
  for (const k of ENV) { kept[k] = process.env[k]; delete process.env[k]; }
  mockAlert.mockReset();
  mockProvider.loads = 0; mockProvider.broken = false; mockProvider.noShape = false;
  jest.resetModules();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  for (const k of ENV) { if (kept[k] === undefined) delete process.env[k]; else process.env[k] = kept[k]; }
  jest.restoreAllMocks();
});

/** A fresh lib/tenant.js + loader (+ tenantDb), required here so every lazy require lands in the same registry. */
function fresh() {
  jest.resetModules();
  const tenant = require('../lib/tenant');
  const reg = require('../lib/tenantRegistry');
  const tenantDb = require('../lib/tenantDb');
  return { tenant, reg, tenantDb };
}

const row = (id, slug, db_name, doc_bucket = null, status = 'active') => ({ id, slug, db_name, status, credential_ref: null, doc_bucket });
const ONE = row(1, '4lsg', 'yc_one');

/** A registry handle answering by SQL text. state: { tenants, noBucketColumn, columnAnswer } */
function stubDb(state) {
  const sent = [];
  const query = async (arg) => {
    const sql = arg && arg.sql;
    sent.push(sql);
    if (sql === 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY' || sql === 'COMMIT') return [{}, undefined];
    if (state.failOn && state.failOn.test(sql)) throw state.failWith;
    if (/FROM tenant_hosts ORDER BY hostname$/.test(sql)) return [[], []];
    if (/FROM tenant_credentials ORDER BY tenant_id, role$/.test(sql)) return [[], []];
    if (sql === "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'tenants' AND column_name = 'doc_bucket'") {
      if (state.columnFails) throw state.columnFails;
      return [state.columnAnswer !== undefined ? state.columnAnswer : [{ n: state.noBucketColumn ? 0 : 1 }], []];
    }
    // the second question (tests/tenantStorageBuckets.rules.test.js is its suite): here the two later columns are there, and empty
    if (sql === "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'tenants' AND column_name IN ('uploads_bucket', 'archive_bucket')") return [[{ n: 2 }], []];
    if (sql === 'SELECT id, slug, db_name, status, credential_ref, doc_bucket FROM tenants ORDER BY id' || sql === 'SELECT id, slug, db_name, status, credential_ref, doc_bucket, uploads_bucket, archive_bucket FROM tenants ORDER BY id') {
      // what the engine says to a column that is not there
      if (state.noBucketColumn) throw Object.assign(new Error("Unknown column 'doc_bucket' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR' });
      return [state.tenants.map((r) => ({ ...r })), []];
    }
    if (sql === 'SELECT id, slug, db_name, status, credential_ref FROM tenants ORDER BY id') return [state.tenants.map(({ doc_bucket, ...r }) => ({ ...r })), []];
    throw new Error('unscripted statement: ' + sql);
  };
  return { sent, getConnection: async () => ({ query, release() {}, destroy() {} }) };
}
const alerts = () => mockAlert.mock.calls.map(([, o]) => ({ kind: o.kind, severity: o.severity, group_key: o.group_key, context: o.context }));
const said = () => [...console.error.mock.calls, ...console.warn.mock.calls, ...console.log.mock.calls].map((c) => c.join(' ')).join('\n') + JSON.stringify(mockAlert.mock.calls.map(([, o]) => o));

describe('the shape has one source', () => {
  const master = require('../scripts/ycMasterCreate');
  const mig = require('../scripts/ycMasterDocBucket');
  const { BUCKET_SHAPE } = jest.requireActual('../services/gcsDocumentProvider');

  // The engine's `$` also matches before a line end that closes the text (the twin shows it), so the
  // CHECK ends on `\z`, spelled as a SQL string literal spells it: the backslash doubled.
  const SQL_SHAPE = BUCKET_SHAPE.source.replace(/\$$/, '\\\\z');

  test('the registry\'s CHECK pattern is the provider\'s BUCKET_SHAPE to the character but for its end, which is the end of the text and no line end before it', () => {
    expect(BUCKET_SHAPE.source.endsWith('[a-z0-9]$')).toBe(true);
    expect(master.DOC_BUCKET_CHECK).toBe(SQL_SHAPE);
    expect(master.DOC_BUCKET_CHECK.endsWith('[a-z0-9]\\\\z')).toBe(true);
    expect(BUCKET_SHAPE.flags).toBe('');
    expect(master.DOC_BUCKET_CHECK.slice(0, -3)).not.toMatch(/['\\$]|\(\?/);   // before that end: no quote, no backslash, no `$`, no group the engine spells differently
    expect(master.DOC_BUCKET.pattern).toBe(master.DOC_BUCKET_CHECK);
    expect(master.SHAPE.tenants.checks.chk_tenants_doc_bucket).toEqual(['doc_bucket', SQL_SHAPE]);
    expect(master.SHAPE.tenants.indexes.uq_tenants_doc_bucket).toEqual([true, ['doc_bucket']]);
    // the longest name the shape takes is the column's length, and GCS's
    const longest = 'lsg-yc-docs-' + 'a'.repeat(51);
    expect([longest.length, BUCKET_SHAPE.test(longest), BUCKET_SHAPE.test(longest + 'a')]).toEqual([63, true, false]);
  });

  test('a new registry is created with the column, where the migration puts it; the two statements spell it alike', () => {
    const create = master.ddl('`m`')[0][1];
    const line = "  `doc_bucket` varchar(63) DEFAULT NULL COMMENT '" + master.DOC_BUCKET.comment + "'";
    // this script still writes the comment it wrote on 2026-12-28 (its filed record); scripts/ycMasterStorageBuckets.js corrects it
    const first = "  `doc_bucket` varchar(63) DEFAULT NULL COMMENT '" + master.DOC_BUCKET.commentFirst + "'";
    expect(create).toContain(`${line},\n  \`uploads_bucket\``);                  // the two columns added after it (tests/tenantStorageBuckets.rules.test.js) come next
    expect(create).toContain("COMMENT 'Reserved for the migration runner: the last migration applied to this tenant''s schema. NULL = not recorded. Read by nothing yet',\n  `doc_bucket`");
    expect(create).toContain('UNIQUE KEY `uq_tenants_doc_bucket` (`doc_bucket`),');
    expect(create).toContain(`CONSTRAINT \`chk_tenants_doc_bucket\` CHECK (regexp_like(\`doc_bucket\`, '${SQL_SHAPE}', 'c'))`);
    const alter = mig.ddl('`m`');
    expect(alter).toContain(`ADD COLUMN${first.slice(1)} AFTER \`schema_version\`,`);
    expect(alter).toContain('ADD UNIQUE KEY `uq_tenants_doc_bucket` (`doc_bucket`),');
    expect(alter).toContain(`ADD CONSTRAINT \`chk_tenants_doc_bucket\` CHECK (regexp_like(\`doc_bucket\`, '${SQL_SHAPE}', 'c')),`);
    expect(alter.endsWith('ALGORITHM=COPY, LOCK=SHARED')).toBe(true);
    expect(alter.match(/\b(ALTER|CREATE|DROP|UPDATE|INSERT) /g)).toEqual(['ALTER ']);   // one statement
    // the comment says what it is and who writes it; a doubled quote is the only quote in it
    expect(master.DOC_BUCKET.comment).toMatch(/document bucket/);
    expect(master.DOC_BUCKET.comment).toMatch(/Written ONLY by scripts\/tenants\.js/);
    expect(master.DOC_BUCKET.comment).toMatch(/For the environment-wired tenant the column is NOT read/);
    expect(master.DOC_BUCKET.comment).not.toMatch(/tenant 1/);
    expect(master.DOC_BUCKET.commentFirst).toBe(master.DOC_BUCKET.comment.replace('For the environment-wired tenant the column', 'For tenant 1 the column'));
    expect(master.DOC_BUCKET.commentFirst).not.toBe(master.DOC_BUCKET.comment);
    expect(master.DOC_BUCKET.comment.replace(/''/g, '')).not.toMatch(/['\\]/);
    expect(master.COLUMNS.tenants).toEqual(['id', 'slug', 'db_name', 'status', 'credential_ref', 'schema_version', 'doc_bucket', 'uploads_bucket', 'archive_bucket', 'created_at', 'updated_at']);
  });

  test('the table as it was before the column: the same columns and shape, less the column, its key and its CHECK', () => {
    expect(master.BEFORE_DOC_BUCKET.columns).toEqual(['id', 'slug', 'db_name', 'status', 'credential_ref', 'schema_version', 'created_at', 'updated_at']);
    expect(Object.keys(master.BEFORE_DOC_BUCKET.shape.checks)).toEqual(['chk_tenants_slug', 'chk_tenants_db_name', 'chk_tenants_status']);
    expect(Object.keys(master.BEFORE_DOC_BUCKET.shape.indexes)).toEqual(['PRIMARY', 'uq_tenants_slug', 'uq_tenants_db_name']);
    expect(master.BEFORE_DOC_BUCKET.shape.exprs).toEqual({ chk_tenants_id: '(`id`>=1)' });     // and not the CHECK that came with the two later bucket columns
  });

  test('the filed record is the statement the script runs, and names no row', () => {
    const filed = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-28_yc_master_doc_bucket.sql'), 'utf8');
    expect(filed.endsWith(`\n\n${mig.ddl('`yc_master`')};\n`)).toBe(true);
    expect(filed.split('ALTER TABLE')).toHaveLength(2);
    expect(filed).not.toMatch(/INSERT INTO|UPDATE /i);
  });

  test('the SELECT a revision from before the column sends is still one the loader keeps, word for word', () => {
    const { reg } = fresh();
    expect(reg.TENANTS_SQL_NO_BUCKET).toBe('SELECT id, slug, db_name, status, credential_ref FROM tenants ORDER BY id');
    expect(reg.TENANTS_SQL).toBe('SELECT id, slug, db_name, status, credential_ref, doc_bucket FROM tenants ORDER BY id');
    expect(reg.BUCKET_COLUMN_SQL).toBe("SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'tenants' AND column_name = 'doc_bucket'");
  });
});

describe('tenant 1: env DOC_BUCKET', () => {
  test('lib/tenant.js loads no service while it loads, whatever the env; the shape is fetched when a record is first asked for', () => {
    process.env.DOC_BUCKET = ONES;
    const { tenant } = fresh();
    expect(mockProvider.loads).toBe(0);
    expect(tenant.record(tenant.implicit()).docBucket).toBe(ONES);
    expect(mockProvider.loads).toBe(1);
  });

  test.each([
    ['unset', undefined, null],
    ['blank', '   ', null],
    ['a good name', ONES, ONES],
    ['a good name with white space around it', `  ${ONES}\n`, ONES],
  ])('%s → %j, nothing logged', (_what, value, want) => {
    if (value !== undefined) process.env.DOC_BUCKET = value;
    const { tenant } = fresh();
    const r = tenant.record(tenant.implicit());
    expect(r.docBucket).toBe(want);
    expect(Object.isFrozen(r)).toBe(true);
    expect(tenant.record(tenant.implicit())).toBe(r);                   // the same record, asked again
    expect(console.error).not.toHaveBeenCalled();
    expect(tenant.all()).toEqual([tenant.implicit()]);
  });

  test.each([['another prefix', 'my-bucket'], ['upper case', 'LSG-YC-DOCS-ONE'], ['a trailing hyphen', 'lsg-yc-docs-one-'], ['64 characters', 'lsg-yc-docs-' + 'a'.repeat(52)], ['a path', 'lsg-yc-docs-one/x']])(
    'not the shape (%s): null, ONE log line that carries a code and never the value, and nothing throws', (_what, value) => {
      process.env.DOC_BUCKET = value;
      let tenant;
      expect(() => { tenant = fresh().tenant; }).not.toThrow();           // never a crash at load
      expect(tenant.record(tenant.implicit()).docBucket).toBeNull();
      expect(tenant.record(tenant.implicit()).docBucket).toBeNull();
      expect(console.error.mock.calls.map((c) => c.join(' '))).toEqual(['[tenant] env DOC_BUCKET is not a document bucket name (bad_doc_bucket_env): tenant 1 has no document bucket']);
      expect(said()).not.toContain(value);
      expect(tenant.all()).toEqual([tenant.implicit()]);                  // tenant 1 is live all the same
    });

  test('a registry load: tenant 1\'s record carries the env name and NOT its row\'s column; a bad env value is one error alert naming the service\'s DOC_BUCKET', async () => {
    process.env.DOC_BUCKET = ONES;
    let s = fresh();
    s.reg._test({ db: stubDb({ tenants: [row(1, '4lsg', 'yc_one', 'lsg-yc-docs-in-the-row')] }) });
    expect(await s.reg.refresh()).toBe(true);
    expect(s.tenant.record(s.tenant.implicit())).toEqual({ dbName: 'yc_one', status: 'active', credentialRef: null, docBucket: ONES, uploadsBucket: null, archiveBucket: null, hosts: [] });
    expect(alerts()).toEqual([]);

    delete process.env.DOC_BUCKET;                                        // unset: null, whatever the row says
    s = fresh();
    s.reg._test({ db: stubDb({ tenants: [row(1, '4lsg', 'yc_one', 'lsg-yc-docs-in-the-row')] }) });
    expect(await s.reg.refresh()).toBe(true);
    expect(s.tenant.record(s.tenant.implicit()).docBucket).toBeNull();
    expect(alerts()).toEqual([]);

    process.env.DOC_BUCKET = 'Not-A-Bucket';
    s = fresh();
    const db = stubDb({ tenants: [row(1, '4lsg', 'yc_one', 'lsg-yc-docs-in-the-row')] });
    s.reg._test({ db });
    expect(await s.reg.refresh()).toBe(true);
    expect(await s.reg.refresh()).toBe(true);
    expect(s.tenant.record(s.tenant.implicit()).docBucket).toBeNull();
    expect(s.tenant.all()).toEqual([s.tenant.implicit()]);
    expect(alerts()).toEqual([{ kind: 'tenant_registry_bad_doc_bucket', severity: 'error', group_key: 'tenant_registry_bad_doc_bucket:1', context: { code: 'bad_doc_bucket_env', tenant_id: 1 } }]);
    expect(mockAlert.mock.calls[0][1].message).toMatch(/until the service's DOC_BUCKET is corrected/);
    expect(said()).not.toContain('Not-A-Bucket');
  });
});

describe('every other tenant: the registry row', () => {
  test('null, a good name: on the record, frozen; a later load changes it; no alert', async () => {
    const s = fresh();
    const state = { tenants: [ONE, row(2, 'acme', 'yc_acme', GOOD), row(3, 'birch', 'yc_birch', null)] };
    s.reg._test({ db: stubDb(state) });
    expect(await s.reg.refresh()).toBe(true);
    const [acme, birch] = [s.tenant.byId(2), s.tenant.byId(3)];
    expect(s.tenant.record(acme)).toEqual({ dbName: 'yc_acme', status: 'active', credentialRef: null, docBucket: GOOD, uploadsBucket: null, archiveBucket: null, hosts: [] });
    expect(s.tenant.record(birch).docBucket).toBeNull();
    expect(s.tenant.record(s.tenant.implicit()).docBucket).toBeNull();
    expect(() => { s.tenant.record(acme).docBucket = 'x'; }).toThrow(TypeError);
    state.tenants = [ONE, row(2, 'acme', 'yc_acme', null), row(3, 'birch', 'yc_birch', OTHER)];   // cleared for one, set for the other
    expect(await s.reg.refresh()).toBe(true);
    expect([s.tenant.record(acme).docBucket, s.tenant.record(birch).docBucket]).toEqual([null, OTHER]);
    expect(s.tenant.byId(2)).toBe(acme);                                  // the object is the one made first
    expect(alerts()).toEqual([]);
  });

  test.each([
    ['another prefix', 'their-bucket'],
    ['upper case', 'LSG-YC-DOCS-ACME'],
    ['an empty string', ''],
    ['a number', 7],
    ['an object', { name: GOOD }],
  ])('not the shape (%s): that tenant has NO bucket and is otherwise untouched — live, not set aside, the load stands; ONE error alert, by code', async (_what, value) => {
    const s = fresh();
    s.reg._test({ db: stubDb({ tenants: [ONE, row(2, 'acme', 'yc_acme', value), row(3, 'birch', 'yc_birch', OTHER)] }) });
    expect(await s.reg.refresh()).toBe(true);
    expect(await s.reg.refresh()).toBe(true);                             // the same rule: not alerted again
    expect(s.tenant.all().map((t) => t.id)).toEqual([1, 2, 3]);
    expect(s.tenant.record(s.tenant.byId(2))).toEqual({ dbName: 'yc_acme', status: 'active', credentialRef: null, docBucket: null, uploadsBucket: null, archiveBucket: null, hosts: [] });
    expect(s.tenant.record(s.tenant.byId(3)).docBucket).toBe(OTHER);
    expect(alerts()).toEqual([{ kind: 'tenant_registry_bad_doc_bucket', severity: 'error', group_key: 'tenant_registry_bad_doc_bucket:2', context: { code: 'bad_doc_bucket', tenant_id: 2 } }]);
    expect(mockAlert.mock.calls[0][1].message).toMatch(/until its registry row is corrected/);
    if (typeof value === 'string' && value !== '') expect(said()).not.toContain(value);
  });

  test('corrected, the alert is armed again: the same fault later is a second alert', async () => {
    const s = fresh();
    const state = { tenants: [ONE, row(2, 'acme', 'yc_acme', 'bad')] };
    s.reg._test({ db: stubDb(state) });
    expect(await s.reg.refresh()).toBe(true);
    state.tenants = [ONE, row(2, 'acme', 'yc_acme', GOOD)];
    expect(await s.reg.refresh()).toBe(true);
    expect(s.tenant.record(s.tenant.byId(2)).docBucket).toBe(GOOD);
    expect(alerts()).toHaveLength(1);
    state.tenants = [ONE, row(2, 'acme', 'yc_acme', 'bad')];
    expect(await s.reg.refresh()).toBe(true);
    expect(alerts().map((a) => a.context.code)).toEqual(['bad_doc_bucket', 'bad_doc_bucket']);
  });

  test('one name on two rows (the UNIQUE key gone): NEITHER tenant gets the bucket', async () => {
    const s = fresh();
    s.reg._test({ db: stubDb({ tenants: [ONE, row(2, 'acme', 'yc_acme', GOOD), row(3, 'birch', 'yc_birch', GOOD), row(4, 'cedar', 'yc_cedar', OTHER)] }) });
    expect(await s.reg.refresh()).toBe(true);
    expect([2, 3, 4].map((id) => s.tenant.record(s.tenant.byId(id)).docBucket)).toEqual([null, null, OTHER]);
    expect(alerts().map((a) => [a.context.tenant_id, a.context.code])).toEqual([[2, 'duplicate_doc_bucket'], [3, 'duplicate_doc_bucket']]);
    expect(s.tenant.all().map((t) => t.id)).toEqual([1, 2, 3, 4]);
  });

  test('tenant 1\'s row is not read for it, so a name written there takes nothing from the tenant that holds the same name', async () => {
    const s = fresh();
    s.reg._test({ db: stubDb({ tenants: [row(1, '4lsg', 'yc_one', GOOD), row(2, 'acme', 'yc_acme', GOOD)] }) });
    expect(await s.reg.refresh()).toBe(true);
    expect([1, 2].map((id) => s.tenant.record(s.tenant.byId(id)).docBucket)).toEqual([null, GOOD]);
    expect(alerts()).toEqual([]);
  });

  test('the name the service\'s own DOC_BUCKET holds is tenant 1\'s: a row naming it gets no bucket', async () => {
    process.env.DOC_BUCKET = ONES;
    const s = fresh();
    s.reg._test({ db: stubDb({ tenants: [ONE, row(2, 'acme', 'yc_acme', ONES)] }) });
    expect(await s.reg.refresh()).toBe(true);
    expect(s.tenant.record(s.tenant.implicit()).docBucket).toBe(ONES);
    expect(s.tenant.record(s.tenant.byId(2)).docBucket).toBeNull();
    expect(alerts().map((a) => [a.context.tenant_id, a.context.code])).toEqual([[2, 'doc_bucket_is_implicit']]);
  });

  test('a tenant set aside for a fault of its row is ONE alert — its bucket is not a second', async () => {
    const s = fresh();
    s.reg._test({ db: stubDb({ tenants: [ONE, row(2, 'acme', 'yc_acme', 'bad', 'nonsense')] }) });
    expect(await s.reg.refresh()).toBe(true);
    expect(alerts().map((a) => a.kind)).toEqual(['tenant_registry_tenant_quarantined']);
  });

  test.each([['its export is missing', 'noShape'], ['it does not load', 'broken']])('the shape cannot be had (%s): nobody gets a bucket, every tenant stays live, the load stands — never a refused load', async (_what, how) => {
    process.env.DOC_BUCKET = ONES;
    mockProvider[how] = true;
    const s = fresh();
    s.reg._test({ db: stubDb({ tenants: [ONE, row(2, 'acme', 'yc_acme', GOOD), row(3, 'birch', 'yc_birch', null)] }) });
    expect(await s.reg.refresh()).toBe(true);
    expect(s.tenant.all().map((t) => t.id)).toEqual([1, 2, 3]);
    expect([1, 2, 3].map((id) => s.tenant.record(s.tenant.byId(id)).docBucket)).toEqual([null, null, null]);
    expect(alerts().map((a) => [a.context.tenant_id, a.context.code, a.severity])).toEqual([[1, 'doc_bucket_shape_unread', 'error'], [2, 'doc_bucket_shape_unread', 'error']]);
    // once the shape can be read again the names come back: nothing was kept as judged
    mockProvider[how] = false;
    jest.resetModules();                                                  // only the provider's registry entry matters: lib/tenant.js is the one already loaded
    expect(await s.reg.refresh()).toBe(true);
    expect([1, 2].map((id) => s.tenant.record(s.tenant.byId(id)).docBucket)).toEqual([ONES, GOOD]);
  });
});

describe('a registry made before the column', () => {
  test('the load asks first and does not name the column: every tenant is live, every bucket null, ONE warning alert naming the script', async () => {
    const s = fresh();
    const state = { tenants: [ONE, row(2, 'acme', 'yc_acme', GOOD)], noBucketColumn: true };
    const db = stubDb(state);
    s.reg._test({ db });
    expect(await s.reg.refresh()).toBe(true);
    expect(await s.reg.refresh()).toBe(true);
    expect(db.sent.slice(0, 6)).toEqual([s.reg.SNAPSHOT_SQL, s.reg.HOSTS_SQL, s.reg.BUCKET_COLUMN_SQL, s.reg.TENANTS_SQL_NO_BUCKET, s.reg.CREDENTIALS_SQL, s.reg.COMMIT_SQL]);
    expect(db.sent).not.toContain(s.reg.TENANTS_SQL);
    expect(s.tenant.all().map((t) => t.id)).toEqual([1, 2]);
    expect(s.tenant.record(s.tenant.byId(2))).toEqual({ dbName: 'yc_acme', status: 'active', credentialRef: null, docBucket: null, uploadsBucket: null, archiveBucket: null, hosts: [] });
    expect(alerts()).toEqual([{ kind: 'tenant_registry_no_doc_bucket_column', severity: 'warning', group_key: 'tenant_registry_no_doc_bucket_column', context: { code: 'doc_bucket_column_absent' } }]);
    expect(mockAlert.mock.calls[0][1].message).toMatch(/node scripts\/ycMasterDocBucket\.js --apply/);
    // the column arrives (the migration ran): the next load reads it, with no restart and no further alert
    state.noBucketColumn = false;
    expect(await s.reg.refresh()).toBe(true);
    expect(db.sent.slice(-5)).toEqual([s.reg.BUCKET_COLUMN_SQL, s.reg.STORAGE_COLUMNS_SQL, s.reg.TENANTS_SQL_STORAGE, s.reg.CREDENTIALS_SQL, s.reg.COMMIT_SQL]);
    expect(s.tenant.record(s.tenant.byId(2)).docBucket).toBe(GOOD);
    expect(alerts()).toHaveLength(1);
    // and gone again (a registry restored from before it): the warning is armed again, once
    state.noBucketColumn = true;
    expect(await s.reg.refresh()).toBe(true);
    expect(await s.reg.refresh()).toBe(true);
    expect(alerts().map((a) => a.kind)).toEqual(['tenant_registry_no_doc_bucket_column', 'tenant_registry_no_doc_bucket_column']);
  });

  test('tenant 1 has its env bucket on such a registry too', async () => {
    process.env.DOC_BUCKET = ONES;
    const s = fresh();
    s.reg._test({ db: stubDb({ tenants: [ONE], noBucketColumn: true }) });
    expect(await s.reg.refresh()).toBe(true);
    expect(s.tenant.record(s.tenant.implicit()).docBucket).toBe(ONES);
  });

  test.each([['no row', []], ['two rows', [{ n: 1 }, { n: 1 }]], ['a count of 2', [{ n: 2 }]], ['a NULL', [{ n: null }]]])('an answer that is not exactly one column (%s) reads the registry without it', async (_what, columnAnswer) => {
    const s = fresh();
    const db = stubDb({ tenants: [ONE, row(2, 'acme', 'yc_acme', GOOD)], columnAnswer });
    s.reg._test({ db });
    expect(await s.reg.refresh()).toBe(true);
    expect(db.sent).toContain(s.reg.TENANTS_SQL_NO_BUCKET);
    expect(db.sent).not.toContain(s.reg.TENANTS_SQL);
    expect(s.tenant.record(s.tenant.byId(2)).docBucket).toBeNull();
  });

  test('the question itself failing fails the load like any other read: the last good registry is kept', async () => {
    const s = fresh();
    const state = { tenants: [ONE, row(2, 'acme', 'yc_acme', GOOD)] };
    s.reg._test({ db: stubDb(state) });
    expect(await s.reg.refresh()).toBe(true);
    state.columnFails = Object.assign(new Error('gone'), { code: 'ECONNRESET' });
    state.tenants = [ONE];
    expect(await s.reg.refresh()).toBe(false);
    expect(s.tenant.record(s.tenant.byId(2)).docBucket).toBe(GOOD);
    // a first transient failure with a fresh registry is counted, not alerted (tests/tenantRegistry.test.js); the second is
    expect(s.reg._test().failures).toBe(1);
    expect(alerts()).toEqual([]);
    expect(await s.reg.refresh()).toBe(false);
    expect(alerts().map((a) => [a.kind, a.severity])).toEqual([['tenant_registry_load_failed', 'error']]);
  });
});

describe('the migration running under a load', () => {
  test('the engine refusing a read because `tenants` was altered after the snapshot (ER_TABLE_DEF_CHANGED) is a transient failure: tried once more, counted and (the registry being fresh) not alerted the first time, the last good registry kept, the next load reads', async () => {
    const s = fresh();
    const state = { tenants: [ONE, row(2, 'acme', 'yc_acme', null)], noBucketColumn: true };
    s.reg._test({ db: stubDb(state) });
    expect(await s.reg.refresh()).toBe(true);
    mockAlert.mockReset();
    state.failOn = / FROM tenants ORDER BY id$/;
    state.failWith = Object.assign(new Error('Table definition has changed, please retry transaction'), { code: 'ER_TABLE_DEF_CHANGED', errno: 1412 });
    expect(await s.reg.refresh()).toBe(false);
    expect(alerts()).toEqual([]);
    expect(s.reg._test().failures).toBe(1);
    expect(s.tenant.all().map((t) => t.id)).toEqual([1, 2]);
    expect(await s.reg.refresh()).toBe(false);
    expect(alerts()).toEqual([{ kind: 'tenant_registry_load_failed', severity: 'error', group_key: 'tenant_registry_load_failed', context: { code: 'ER_TABLE_DEF_CHANGED', tenant_id: null, transient: true, consecutive: 2 } }]);
    state.failOn = null;
    state.noBucketColumn = false;
    state.tenants = [ONE, row(2, 'acme', 'yc_acme', GOOD)];
    expect(await s.reg.refresh()).toBe(true);
    expect(s.tenant.record(s.tenant.byId(2)).docBucket).toBe(GOOD);
  });
});

describe('what a reader gets', () => {
  test('tenantDb.tenantFor(db, what, { strict: true }) answers the tenant OBJECT — { id, slug }, never changed — and the bucket is on that tenant\'s record', async () => {
    const s = fresh();
    const state = { tenants: [ONE, row(2, 'acme', 'yc_acme', GOOD), row(3, 'birch', 'yc_birch', OTHER)] };
    s.reg._test({ db: stubDb(state) });
    expect(await s.reg.refresh()).toBe(true);
    const handle = {};                                                    // a db handle no tenant is known for: the ambient decides
    const named = (id) => s.tenant.run(s.tenant.byId(id), () => s.tenantDb.tenantFor(handle, 'docBucket.test', { strict: true }));
    expect(named(2)).toBe(s.tenant.byId(2));
    expect(Object.keys(named(2))).toEqual(['id', 'slug']);
    expect(named(2).docBucket).toBeUndefined();                            // NOT on the object: it is made once and a bucket can be set later
    expect(s.tenant.record(named(2)).docBucket).toBe(GOOD);
    expect(s.tenant.record(named(3)).docBucket).toBe(OTHER);
    expect(s.tenant.record(named(1)).docBucket).toBeNull();
    // strict: no ambient and two tenants is a throw, never tenant 1's bucket
    expect(() => s.tenantDb.tenantFor(handle, 'docBucket.test', { strict: true })).toThrow(expect.objectContaining({ code: 'NO_TENANT' }));
    // a bucket set later reaches the same object's record at the next load
    state.tenants = [ONE, row(2, 'acme', 'yc_acme', null), row(3, 'birch', 'yc_birch', OTHER)];
    expect(await s.reg.refresh()).toBe(true);
    expect(s.tenant.record(named(2)).docBucket).toBeNull();
  });

  describe('tenantDb.docBucketFor(db, what): the one way to the name', () => {
    const coded = (fn) => { try { fn(); return 'no throw'; } catch (e) { return e.code || e.name; } };
    const fake = () => ({ query() {} });                                   // a handle nobody handed out

    test.each([['set', ONES, ONES], ['unset', undefined, null], ['blank', '  ', null], ['of another shape', 'their-bucket', null]])('tenant 1, env DOC_BUCKET %s: asked on tenant 1\'s own pool, with no ambient', (_what, env, want) => {
      if (env === undefined) delete process.env.DOC_BUCKET; else process.env.DOC_BUCKET = env;
      const s = fresh();
      const one = s.tenantDb.getDb(s.tenant.implicit());
      expect(s.tenantDb.tenantOf(one)).toBe(s.tenant.implicit());
      expect(s.tenantDb.docBucketFor(one, 'docs.test')).toBe(want);
      // strict: with ONE tenant in the registry a handle nobody handed out still names no tenant
      expect(coded(() => s.tenantDb.docBucketFor(fake(), 'docs.test'))).toBe('NO_TENANT');
      expect(coded(() => s.tenantDb.docBucketFor(null, 'docs.test'))).toBe('NO_TENANT');
      expect(coded(() => s.tenantDb.docBucketFor(undefined, 'docs.test'))).toBe('NO_TENANT');
    });

    test('each tenant gets its own and no other\'s: a name, none, a faulted row (none); a handle of one tenant under another\'s ambient is refused', async () => {
      process.env.DOC_BUCKET = ONES;
      const s = fresh();
      const state = { tenants: [ONE, row(2, 'acme', 'yc_acme', GOOD), row(3, 'birch', 'yc_birch', null), row(4, 'cedar', 'yc_cedar', 'their-bucket')] };
      s.reg._test({ db: stubDb(state) });
      expect(await s.reg.refresh()).toBe(true);
      const T = (id) => s.tenant.byId(id);
      const one = s.tenantDb.getDb(s.tenant.implicit());
      const as = (id, handle = fake()) => s.tenant.run(T(id), () => s.tenantDb.docBucketFor(handle, 'docs.test'));
      expect([1, 2, 3, 4].map((id) => as(id))).toEqual([ONES, GOOD, null, null]);
      expect(alerts().map((a) => [a.context.tenant_id, a.context.code])).toEqual([[4, 'bad_doc_bucket']]);
      // the answer is a string or null, never the record
      expect(typeof as(2)).toBe('string');
      // tenant 1's pool: tenant 1's bucket with no ambient and under its own; under tenant 2's ambient it is a refusal, never either bucket
      expect(s.tenantDb.docBucketFor(one, 'docs.test')).toBe(ONES);
      expect(as(1, one)).toBe(ONES);
      let err = null;
      try { as(2, one); } catch (e) { err = e; }
      expect(err).toMatchObject({ code: 'TENANT_MISMATCH' });
      expect(err.message).toBe('docs.test: the db handle belongs to tenant 1 but the ambient tenant is 2');
      // nothing names a tenant: a throw — not tenant 1's bucket, not the only other one's
      expect(coded(() => s.tenantDb.docBucketFor(fake(), 'docs.test'))).toBe('NO_TENANT');
      expect(coded(() => s.tenantDb.docBucketFor(null, 'docs.test'))).toBe('NO_TENANT');
      // the same refusals strict tenantFor gives, for the same arguments
      for (const [handle, id] of [[one, 2], [fake(), null], [null, null]]) {
        const ask = (fn) => (id === null ? coded(fn) : coded(() => s.tenant.run(T(id), fn)));
        expect(ask(() => s.tenantDb.docBucketFor(handle, 'x'))).toBe(ask(() => s.tenantDb.tenantFor(handle, 'x', { strict: true })));
      }
    });

    test('nothing is kept: a name set, changed or taken away at a registry load is the next answer; a tenant that left has none', async () => {
      const s = fresh();
      const state = { tenants: [ONE, row(2, 'acme', 'yc_acme', null), row(3, 'birch', 'yc_birch', OTHER)] };
      s.reg._test({ db: stubDb(state) });
      expect(await s.reg.refresh()).toBe(true);
      const two = s.tenant.byId(2); const three = s.tenant.byId(3);
      const as = (t) => s.tenant.run(t, () => s.tenantDb.docBucketFor({}, 'docs.test'));
      expect([as(two), as(three)]).toEqual([null, OTHER]);
      state.tenants = [ONE, row(2, 'acme', 'yc_acme', GOOD), row(3, 'birch', 'yc_birch', null)];
      expect(await s.reg.refresh()).toBe(true);
      expect([as(two), as(three)]).toEqual([GOOD, null]);
      state.tenants = [ONE, row(2, 'acme', 'yc_acme', GOOD)];
      expect(await s.reg.refresh()).toBe(true);
      expect(s.tenant.record(three)).toBeNull();
      expect(as(three)).toBeNull();                                        // no record: no bucket — never another tenant's
      expect(as(two)).toBe(GOOD);
    });
  });

  test('the jest seam: a record given a docBucket carries it; one given none has null', () => {
    const { tenant } = fresh();
    const acme = tenant._test({ add: { id: 2, slug: 'acme', record: { dbName: 'yc_acme', docBucket: GOOD } } });
    const birch = tenant._test({ add: { id: 3, slug: 'birch' } });
    expect([tenant.record(acme).docBucket, tenant.record(birch).docBucket]).toEqual([GOOD, null]);
  });
});

describe('the command line and the request', () => {
  const cli = require('../scripts/tenants');
  const dead = { query() { throw new Error('a refused command line must not reach the database'); } };

  test('set-doc-bucket is a verb; --doc-bucket takes a value, --clear none', () => {
    expect(cli.VERBS).toContain('set-doc-bucket');
    expect(cli.parseArgs(['set-doc-bucket', 'acme', '--doc-bucket', GOOD, '--apply'])).toEqual({ verb: 'set-doc-bucket', positional: ['acme'], flags: { '--doc-bucket': [GOOD], '--apply': [true] } });
    expect(cli.parseArgs(['set-doc-bucket', 'acme', '--clear'])).toEqual({ verb: 'set-doc-bucket', positional: ['acme'], flags: { '--clear': [true] } });
    expect(cli.parseArgs(['set-doc-bucket', 'acme', '--doc-bucket'])).toEqual({ error: '--doc-bucket needs a value' });
    expect(cli.parseArgs(['set-doc-bucket', 'acme', '--doc-bucket', '--clear'])).toEqual({ error: '--doc-bucket needs a value' });
    expect(cli.parseArgs(['provision', '--slug', 'acme', '--doc-bucket', GOOD]).flags['--doc-bucket']).toEqual([GOOD]);
  });

  test('a command line that cannot be read is one NO-GO line and never reaches the database', async () => {
    const lines = [];
    const r = await cli.main(['set-doc-bucket', 'acme', '--doc-bucket'], { conn: dead, log: (l) => lines.push(String(l)), env: {} });
    expect(r).toEqual({ ok: false });
    expect(lines).toEqual(['\nNO-GO — --doc-bucket needs a value. Nothing was changed.']);
  });

  test('provisioning\'s request: no bucket is null; a name must be the provider\'s shape — judged before anything is read', () => {
    const { validateRequest } = require('../services/platform/provisionTenant');
    const ok = { slug: 'acme', dbName: 'yc_acme', hosts: [{ hostname: 'acme.platform.example.test', role: 'app' }], timezone: 'America/Chicago' };
    const opts = { platformZone: 'platform.example.test' };
    expect(validateRequest(ok, opts).request.docBucket).toBeNull();
    expect(validateRequest({ ...ok, docBucket: null }, opts).request.docBucket).toBeNull();
    expect(validateRequest({ ...ok, docBucket: GOOD }, opts).request.docBucket).toBe(GOOD);
    for (const bad of ['their-bucket', 'LSG-YC-DOCS-ACME', '', ' ' + GOOD, GOOD + ' ', 7, [GOOD], { name: GOOD }, 'lsg-yc-docs-' + 'a'.repeat(52)]) {
      const v = validateRequest({ ...ok, docBucket: bad }, opts);
      expect([bad, v.request, v.problems.length]).toEqual([bad, null, 1]);
      expect(v.problems[0]).toMatch(/^the document bucket name is not one the storage provider accepts/);
    }
  });
});
