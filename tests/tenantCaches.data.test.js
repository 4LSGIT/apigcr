// tests/tenantCaches.data.test.js
//
/**
 * Tenancy T4b, first cut — the write-path data caches and the configured
 * storage provider answer per tenant. Two registry tenants with COLLIDING
 * keys (the same table, the same entity, the same type_key on both): no cross
 * answer, no shared "last good copy".
 *
 *  1. lib/internal_functions/db.js `_schemaCache` (update_db / insert_db) —
 *     (tenant, table). Its reader is handed a TRANSACTION connection, which
 *     names no tenant: the tenant comes from the handle the function was
 *     given, before the transaction opens.
 *  2. services/fieldDefService.js `_cache` / `_colCache` — (tenant, entity).
 *  3. services/calendarTypeService.js — one state per tenant: registry,
 *     options, fail-soft last good copy, and no re-read of shared state after
 *     an await.
 *  4. services/documentSourceService.js configured() — one value per tenant.
 *  5. lib/apiKeys.js `touched` is bounded.
 *  6. tenantFor's `caller`: the no-ambient tally lists the code that lacked
 *     the ambient, not the cache it called.
 *
 * Every reader is also driven with a handle that names no tenant (what a
 * transaction connection is): it goes by the ambient, and with two tenants
 * and no ambient it throws NO_TENANT before any query.
 *
 * The ONE-TENANT block runs first (a registered tenant cannot be removed) and
 * pins statements and query counts.
 *
 * No pool: the three startup/ modules are stubs and every db is a recorder
 * (on a dev machine 127.0.0.1:3306 is production). Every wait is bounded.
 * Mutation-checked by jest exit code (T4b report).
 *
 * Run: npx jest tests/tenantCaches.data.test.js
 */
'use strict';

jest.mock('../startup/db', () => ({ __pool: 'main', query: async () => [[], []] }));
jest.mock('../startup/dbReadonly', () => ({ __pool: 'readonly', query: async () => [[], []] }));
jest.mock('../startup/dbReport', () => ({ __pool: 'report', query: async () => [[], []] }));
const mockSettings = { getSetting: jest.fn() };
jest.mock('../services/settingsService', () => mockSettings);

const tenant = require('../lib/tenant');
const tenantDb = require('../lib/tenantDb');
const dbFns = require('../lib/internal_functions/db');
const fieldDefs = require('../services/fieldDefService');
const calTypes = require('../services/calendarTypeService');
const sources = require('../services/documentSourceService');
const apiKeys = require('../lib/apiKeys');

const A = tenant.implicit();
// a second registered provider, so a value other than the default can be configured
const other = 't4b_other';
sources.register(other, sources.dropboxProvider);
let B;
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const bounded = (p, ms = 2000) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), ms).unref())]);
const tick = () => new Promise((r) => setImmediate(r));
const codeOf = async (fn) => { try { await fn(); return 'no throw'; } catch (err) { return err.code || err.message; } };

// ─── recorders ────────────────────────────────────────────────────────────

/** One tenant's database for update_db / insert_db: `columns` is its checkitems table. */
function writeDb(name, columns) {
  const calls = [];
  const conn = {
    query: async (sql, params = []) => {
      const f = flat(sql);
      calls.push(f);
      if (/information_schema\.COLUMNS/.test(f)) {
        return [columns.map((c) => ({ COLUMN_NAME: c, COLUMN_KEY: c === 'id' ? 'PRI' : '', EXTRA: c === 'id' ? 'auto_increment' : '', COLUMN_DEFAULT: null, GENERATION_EXPRESSION: '' }))];
      }
      if (/^SELECT COUNT/i.test(f)) return [[{ n: 1, c: 1, cnt: 1 }]];
      if (/^SELECT/i.test(f)) return [[{ id: params[params.length - 1] }]];
      return [{ affectedRows: 1, changedRows: 1, insertId: 77 }];
    },
  };
  return { name, calls, withTransaction: (fn) => fn(conn), query: conn.query, schemaReads: () => calls.filter((c) => /information_schema\.COLUMNS/.test(c)).length };
}

/** One tenant's database for fieldDefService: its field definitions and its entity columns. */
function defsDb(name, keys, columns = ['case_id']) {
  const calls = [];
  return {
    name, calls,
    query: async (sql, params = []) => {
      const f = flat(sql);
      calls.push([f, params]);
      if (/information_schema/i.test(f)) return [columns.map((c) => ({ COLUMN_NAME: c, EXTRA: '', GENERATION_EXPRESSION: '' }))];
      return [keys.map((k, i) => ({ id: i + 1, entity: params[0], field_key: k, label: `${name} ${k}`, field_type: 'text', options: null, validation: null, active: 1, sort_order: i }))];
    },
  };
}

/** One tenant's database for calendarTypeService. `fail` makes every query reject. */
function typesDb(name, labels) {
  const db = {
    name, calls: [], fail: false, gate: null,
    query: async (sql) => {
      const f = flat(sql);
      db.calls.push(f);
      if (db.gate) await db.gate;
      if (db.fail) throw new Error(`${name} is down`);
      if (/calendar_type_options/.test(f)) return [labels.map((l, i) => ({ id: i + 1, type_key: 'consult', label: `${l} option`, length: 30, surfaces: '["staff"]', active: 1, sort_order: i }))];
      return [labels.map((l) => ({ type_key: 'consult', label: l, kind: 'meeting', singleton: 0, client_attends: 1, active: 1 }))];
    },
  };
  return db;
}

let logSpy; let warnSpy;
beforeEach(() => {
  dbFns.__resetWriteSchemaCache();
  fieldDefs.bump();
  calTypes.invalidate();
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { logSpy.mockRestore(); warnSpy.mockRestore(); });

const SET = { table: 'checkitems', set: { name: 'x' }, where_column: 'id', where_value: 1 };

// ═══ ONE TENANT ═══════════════════════════════════════════════════════════

describe('one tenant in the registry: statements and counts are what they were', () => {
  test('update_db / insert_db: one information_schema read per table, whatever the handle and with no ambient', async () => {
    expect(tenant.all()).toEqual([A]);
    const db = writeDb('only', ['id', 'name']);
    await dbFns.update_db(SET, db);
    const first = [...db.calls];
    expect(first[0]).toBe('SELECT COLUMN_NAME, COLUMN_KEY, EXTRA, COLUMN_DEFAULT, GENERATION_EXPRESSION FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?');
    await dbFns.update_db(SET, db);
    await dbFns.insert_db({ table: 'checkitems', values: { name: 'y' } }, db);
    expect(db.schemaReads()).toBe(1);
    expect(db.calls.slice(first.length, first.length * 2 - 1)).toEqual(first.slice(1));   // the second update: the same statements less the schema read
  });

  test('fieldDefService: one defs read and one column read per entity inside the TTL', async () => {
    const db = defsDb('only', ['cf_a']);
    expect((await fieldDefs.listActive(db, 'case')).map((r) => r.field_key)).toEqual(['cf_a']);
    expect((await fieldDefs.getByKey(db, 'case', 'cf_a')).label).toBe('only cf_a');
    await fieldDefs.writableColumns(db, 'case');
    await fieldDefs.writableColumns(db, 'case');
    expect(db.calls).toHaveLength(2);
    expect(db.calls[0][1]).toEqual(['case']);
    await fieldDefs.listActive(db, 'contact');
    expect(db.calls).toHaveLength(3);
  });

  test('calendarTypeService: one registry read and one options read inside the TTL; a prime with no tenant named serves every reader', async () => {
    const db = typesDb('only', ['Consult']);
    expect((await calTypes.getType(db, 'consult')).label).toBe('Consult');
    await calTypes.listTypes(db, {});
    await calTypes.loadRegistry(db);
    await calTypes.loadOptions(db);
    await calTypes.loadOptions(db);
    expect(db.calls).toHaveLength(2);
    calTypes._primeCache([{ type_key: 'primed', label: 'Primed', kind: 'meeting' }]);
    calTypes._primeOptions([]);
    expect((await calTypes.getType(db, 'primed')).label).toBe('Primed');
    expect(await calTypes.getType({ query: async () => { throw new Error('a primed cache reads nothing'); } }, 'consult')).toBeNull();
    expect(db.calls).toHaveLength(2);
  });

  test('calendarTypeService: a load that is out when invalidate() runs is not cached — the next reader queries again (before T4b it was put back for the TTL)', async () => {
    const db = typesDb('only', ['Before the write']);
    let open;
    db.gate = new Promise((r) => { open = r; });
    const early = calTypes.getType(db, 'consult');                              // out before the admin write
    await tick();
    calTypes.invalidate();                                                      // the write lands
    open();
    expect((await bounded(early)).label).toBe('Before the write');              // its own caller still gets what it read
    db.gate = null;
    const after = typesDb('only', ['After the write']);
    expect((await calTypes.getType(after, 'consult')).label).toBe('After the write');
    expect([db.calls.length, after.calls.length]).toEqual([1, 1]);
  });

  test('calendarTypeService fail-soft: a failed load serves the last good registry, and an empty one when there is none', async () => {
    const db = typesDb('only', ['Consult']);
    db.fail = true;
    expect((await calTypes.loadRegistry(db)).size).toBe(0);
    expect(await calTypes.loadOptions(db)).toEqual([]);
    db.fail = false;
    expect((await calTypes.loadRegistry(db, { force: true })).get('consult').label).toBe('Consult');
    db.fail = true;
    expect((await calTypes.loadRegistry(db, { force: true })).get('consult').label).toBe('Consult');
    expect((await calTypes.getType(db, 'consult')).label).toBe('Consult');
  });

  test('documentSource: configured() answers with no ambient; a refresh sets it, a failed or refused one keeps it', async () => {
    expect(sources.configured()).toBe(sources.CONFIGURED_DEFAULT);
    mockSettings.getSetting.mockResolvedValueOnce(other);
    expect(await sources.refreshConfigured({})).toBe(true);
    expect(sources.configured()).toBe(other);
    mockSettings.getSetting.mockRejectedValueOnce(new Error('down'));
    expect(await sources.refreshConfigured({})).toBe(false);
    mockSettings.getSetting.mockResolvedValueOnce('no_such_provider');
    expect(await sources.refreshConfigured({})).toBe(false);
    expect(sources.configured()).toBe(other);
    expect(sources._setConfigured(null)).toBe(true);
    expect(sources.configured()).toBe(sources.CONFIGURED_DEFAULT);
  });

  test('apiKeys `touched` is bounded: lapsed entries go first, and a map of live ones is emptied', async () => {
    const touched = apiKeys._touchedForTests;
    const db = { query: jest.fn(async (sql) => (/^SELECT/.test(flat(sql)) ? [[{ id: 9, label: 'k', revoked_at: null, expires_at: null, scopes: null }]] : [{ affectedRows: 1 }])) };
    touched.clear();
    const old = Date.now() - 24 * 3600 * 1000;
    for (let i = 0; i < apiKeys.TOUCHED_MAX; i++) touched.set(`${A.id}:old${i}`, old);
    touched.set(`${A.id}:live`, Date.now());
    apiKeys.invalidateCache();
    await apiKeys.lookup(db, 'yck_bound_one', A);   // secret-scan: allow
    expect([...touched.keys()].sort()).toEqual([`${A.id}:9`, `${A.id}:live`]);
    touched.clear();
    for (let i = 0; i < apiKeys.TOUCHED_MAX; i++) touched.set(`${A.id}:live${i}`, Date.now());
    apiKeys.invalidateCache();
    await apiKeys.lookup(db, 'yck_bound_one', A);   // secret-scan: allow
    expect(touched.size).toBe(0);
    touched.set(`${A.id}:x`, Date.now());
    expect(touched.size).toBeLessThanOrEqual(apiKeys.TOUCHED_MAX);
  });

  test('the no-ambient tally lists the CALLER of update_db and of configured(), not the cache', async () => {
    tenant._test({ countNoAmbient: true, resetNoAmbient: true });
    try {
      function whoWritesWithoutAmbient() { const p = dbFns.update_db(SET, writeDb('only', ['id', 'name'])); return p; }
      await whoWritesWithoutAmbient();
      function whoAsksTheProvider() { const v = sources.configured(); return v; }
      whoAsksTheProvider();
      const sites = tenant.noAmbientSites().sites.map(([s]) => s);
      // Both sites are THIS file — the callers. Under jest the frame's name is the
      // source map's identifier at the call (the callee's name); plain node prints
      // the calling function (tests/tenant.test.js pins that on its fixture).
      expect(sites.sort()).toEqual(['tests/tenantCaches.data.test.js:configured', 'tests/tenantCaches.data.test.js:update_db']);
    } finally {
      tenant._test({ countNoAmbient: false, resetNoAmbient: true });
    }
  });
});

// ═══ TWO TENANTS ══════════════════════════════════════════════════════════

describe('two tenants, colliding keys', () => {
  beforeAll(() => { B = tenant._test({ add: { id: 2, slug: 'tenant-two' } }); });

  test('update_db / insert_db: the write whitelist is the tenant\'s own table — a column only B has is refused on A and accepted on B', async () => {
    const a = writeDb('a', ['id', 'name']);
    const b = writeDb('b', ['id', 'name', 'only_b']);
    const setB = { table: 'checkitems', set: { only_b: 'x' }, where_column: 'id', where_value: 1 };
    await tenant.run(A, () => dbFns.update_db(SET, a));
    await tenant.run(B, () => dbFns.update_db(setB, b));                      // A's cached schema would refuse this
    await expect(tenant.run(A, () => dbFns.update_db(setB, a))).rejects.toThrow(/only_b/);
    await tenant.run(B, () => dbFns.insert_db({ table: 'checkitems', values: { only_b: 'y' } }, b));
    await expect(tenant.run(A, () => dbFns.insert_db({ table: 'checkitems', values: { only_b: 'y' } }, a))).rejects.toThrow(/only_b/);
    expect([a.schemaReads(), b.schemaReads()]).toEqual([1, 1]);
  });

  test('update_db / insert_db: the reader holds a transaction connection — no ambient and two tenants is NO_TENANT before the transaction opens', async () => {
    const a = writeDb('a', ['id', 'name']);
    expect(await codeOf(() => dbFns.update_db(SET, a))).toBe('NO_TENANT');
    expect(await codeOf(() => dbFns.insert_db({ table: 'checkitems', values: { name: 'y' } }, a))).toBe('NO_TENANT');
    expect(a.calls).toEqual([]);
  });

  test('update_db: a handle that belongs to a tenant wins nothing over a different ambient — TENANT_MISMATCH, nothing run', async () => {
    const real = tenantDb.getDb(A);                                             // the stub pool: a handle the registry knows as A's
    expect(tenantDb.tenantOf(real)).toBe(A);
    const opened = jest.fn();
    real.withTransaction = opened;
    try {
      expect(await codeOf(() => tenant.run(B, () => dbFns.update_db(SET, real)))).toBe('TENANT_MISMATCH');
      expect(await codeOf(() => tenant.run(B, () => dbFns.insert_db({ table: 'checkitems', values: { name: 'y' } }, real)))).toBe('TENANT_MISMATCH');
      expect(opened).not.toHaveBeenCalled();
    } finally { delete real.withTransaction; }
  });

  test('fieldDefService: the same entity on both — each tenant gets its own defs and its own columns, one read each', async () => {
    const a = defsDb('a', ['cf_a'], ['case_id', 'col_a']);
    const b = defsDb('b', ['cf_b'], ['case_id', 'col_b']);
    const keys = async (t, db) => tenant.run(t, async () => (await fieldDefs.listActive(db, 'case')).map((r) => r.field_key));
    expect(await keys(A, a)).toEqual(['cf_a']);
    expect(await keys(B, b)).toEqual(['cf_b']);
    expect(await keys(A, a)).toEqual(['cf_a']);
    expect(await tenant.run(B, () => fieldDefs.getByKey(b, 'case', 'cf_a'))).toBeNull();
    expect(await tenant.run(A, () => fieldDefs.getByKey(a, 'case', 'cf_b'))).toBeNull();
    const cols = async (t, db) => tenant.run(t, async () => [...await fieldDefs.writableColumns(db, 'case')].sort());
    expect(await cols(A, a)).toEqual(expect.arrayContaining(['col_a']));
    expect(await cols(B, b)).toEqual(expect.arrayContaining(['col_b']));
    expect(await cols(B, b)).not.toEqual(expect.arrayContaining(['col_a']));
    expect(await cols(A, a)).not.toEqual(expect.arrayContaining(['col_b']));
    expect([a.calls.length, b.calls.length]).toEqual([2, 2]);
  });

  test('fieldDefService: a handle that names no tenant (a transaction connection) goes by the ambient; with none it is NO_TENANT and no query', async () => {
    const conn = defsDb('conn-of-b', ['cf_b']);
    await tenant.run(A, () => fieldDefs.listActive(defsDb('a', ['cf_a']), 'case'));
    expect((await tenant.run(B, () => fieldDefs.listActive(conn, 'case'))).map((r) => r.field_key)).toEqual(['cf_b']);
    const bare = defsDb('bare', ['x']);
    expect(await codeOf(() => fieldDefs.listActive(bare, 'case'))).toBe('NO_TENANT');
    expect(await codeOf(() => fieldDefs.writableColumns(bare, 'case'))).toBe('NO_TENANT');
    expect(bare.calls).toEqual([]);
  });

  test('fieldDefService: two tenants loading the same entity at once each keep their own result', async () => {
    const a = defsDb('a', ['cf_a']);
    const b = defsDb('b', ['cf_b']);
    const [ra, rb] = await bounded(Promise.all([
      tenant.run(A, () => fieldDefs.listActive(a, 'case')),
      tenant.run(B, () => fieldDefs.listActive(b, 'case')),
    ]));
    expect([ra.map((r) => r.field_key), rb.map((r) => r.field_key)]).toEqual([['cf_a'], ['cf_b']]);
    expect((await tenant.run(A, () => fieldDefs.listActive(a, 'case')))[0].field_key).toBe('cf_a');
    expect((await tenant.run(B, () => fieldDefs.listActive(b, 'case')))[0].field_key).toBe('cf_b');
    expect([a.calls.length, b.calls.length]).toEqual([1, 1]);
  });

  test('calendarTypeService: the same type_key on both — each tenant reads its own registry and options, once', async () => {
    const a = typesDb('a', ['A consult']);
    const b = typesDb('b', ['B consult']);
    const label = (t, db) => tenant.run(t, async () => (await calTypes.getType(db, 'consult')).label);
    expect(await label(A, a)).toBe('A consult');
    expect(await label(B, b)).toBe('B consult');
    expect(await label(A, a)).toBe('A consult');
    expect((await tenant.run(B, () => calTypes.loadOptions(b)))[0].label).toBe('B consult option');
    expect((await tenant.run(A, () => calTypes.loadOptions(a)))[0].label).toBe('A consult option');
    expect((await tenant.run(B, () => calTypes.loadOptions(b)))[0].label).toBe('B consult option');
    expect([a.calls.length, b.calls.length]).toEqual([2, 2]);
  });

  test('calendarTypeService: a reader whose load finishes AFTER another tenant\'s gets its own index, not the one written last', async () => {
    const a = typesDb('a', ['A consult']);
    const b = typesDb('b', ['B consult']);
    // BOTH loads are out at once and released in the same tick: each has
    // written before either reader resumes, so a "last index written" shared
    // by the two would hand one of them the other's — in either start order.
    for (const order of [[A, B], [B, A]]) {
      calTypes.invalidate();
      let open;
      const gate = new Promise((r) => { open = r; });
      a.gate = gate; b.gate = gate;
      const dbOf = (t) => (t === A ? a : b);
      const started = order.map((t) => tenant.run(t, () => calTypes.getType(dbOf(t), 'consult')));
      const listed = order.map((t) => tenant.run(t, () => calTypes.loadOptions(dbOf(t))));
      await tick();
      open();
      const got = await bounded(Promise.all([...started, ...listed]));
      const want = (t) => (t === A ? 'A consult' : 'B consult');
      expect(got.slice(0, 2).map((r) => r.label)).toEqual(order.map(want));
      expect(got.slice(2).map((rows) => rows[0].label)).toEqual(order.map((t) => `${want(t)} option`));
    }
    a.gate = null; b.gate = null;
    const maps = await bounded(Promise.all([tenant.run(A, () => calTypes.loadRegistry(a)), tenant.run(B, () => calTypes.loadRegistry(b))]));
    expect(maps.map((m) => m.get('consult').label)).toEqual(['A consult', 'B consult']);
  });

  test('fieldDefService: bump(tenant) clears that tenant\'s caches only, and discards only ITS load in flight; bump() clears all', async () => {
    const a = defsDb('a', ['cf_a']);
    const b = defsDb('b', ['cf_b']);
    const read = (t, db) => tenant.run(t, async () => { await fieldDefs.listActive(db, 'case'); await fieldDefs.writableColumns(db, 'case'); });
    await read(A, a); await read(B, b);
    expect([a.calls.length, b.calls.length]).toEqual([2, 2]);
    fieldDefs.bump(B);
    await read(A, a); await read(B, b);
    expect([a.calls.length, b.calls.length]).toEqual([2, 4]);                   // A still cached
    // a load of A that is out while B is bumped IS cached; one out while A itself is bumped is not
    fieldDefs.bump();
    let release;
    const hold = new Promise((r) => { release = r; });
    const slowA = { calls: 0, query: async (sql, p) => { slowA.calls += 1; await hold; return a.query(sql, p); } };
    const pa = tenant.run(A, () => fieldDefs.listActive(slowA, 'case'));
    fieldDefs.bump(B);
    release();
    await bounded(pa);
    await tenant.run(A, () => fieldDefs.listActive(slowA, 'case'));
    expect(slowA.calls).toBe(1);                                                // kept: B's bump is not A's
    fieldDefs.bump();
    let release2;
    const hold2 = new Promise((r) => { release2 = r; });
    const slowA2 = { calls: 0, query: async (sql, p) => { slowA2.calls += 1; if (slowA2.calls === 1) await hold2; return a.query(sql, p); } };
    const pa2 = tenant.run(A, () => fieldDefs.listActive(slowA2, 'case'));
    fieldDefs.bump(A);
    release2();
    await bounded(pa2);
    await tenant.run(A, () => fieldDefs.listActive(slowA2, 'case'));
    expect(slowA2.calls).toBe(2);                                               // discarded: read again
    expect(() => fieldDefs.bump({ id: 2, slug: 'tenant-two' })).toThrow(TypeError);
    fieldDefs.bump();
    await read(A, a); await read(B, b);
    expect([a.calls.length, b.calls.length]).toEqual([7, 6]);                   // a: 2 + the three slow reads it served + 2
  });

  test('fieldDefService.queryListWithCf: a tenant whose list query hits a missing cf_ column heals by bumping ITS caches — the other tenant\'s stay', async () => {
    const a = defsDb('a', ['cf_a']);
    await tenant.run(A, () => fieldDefs.listActive(a, 'case'));
    expect(a.calls).toHaveLength(1);
    let listRuns = 0;
    const b = {
      query: async (sql, params = []) => {
        const f = flat(sql);
        if (/FROM field_defs/i.test(f)) return [[{ id: 1, entity: params[0], field_key: 'cf_bee', label: 'B', field_type: 'text', options: null, validation: null, active: 1, sort_order: 0, list_column: 1 }]];
        if (/information_schema/i.test(f)) return [[]];
        listRuns += 1;
        if (listRuns === 1) { const e = new Error("Unknown column 'cf_bee'"); e.code = 'ER_BAD_FIELD_ERROR'; throw e; }
        return [[{ case_id: 1 }]];
      },
    };
    const rows = await tenant.run(B, () => fieldDefs.queryListWithCf(b, { entity: 'case', cf: ['cf_bee'], buildSql: (defs) => `SELECT case_id${defs.map((d) => `, ${d.field_key}`).join('')} FROM cases`, params: [], caller: 'test' }));
    expect(rows).toEqual([{ case_id: 1 }]);
    expect(listRuns).toBe(2);                                                   // B failed once and healed
    await tenant.run(A, () => fieldDefs.listActive(a, 'case'));
    expect(a.calls).toHaveLength(1);                                            // A's defs were not cleared by B's heal
  });

  test('calendarTypeService fail-soft is per tenant: B\'s failed load serves an EMPTY registry, never A\'s last good copy — and A\'s stays', async () => {
    const a = typesDb('a', ['A consult']);
    const b = typesDb('b', ['B consult']);
    expect((await tenant.run(A, () => calTypes.loadRegistry(a))).size).toBe(1);
    await tenant.run(A, () => calTypes.loadOptions(a));
    b.fail = true;
    expect((await tenant.run(B, () => calTypes.loadRegistry(b))).size).toBe(0);
    expect(await tenant.run(B, () => calTypes.getType(b, 'consult'))).toBeNull();
    expect(await tenant.run(B, () => calTypes.loadOptions(b))).toEqual([]);
    a.fail = true;                                                              // A fails later: its own last good copy
    expect((await tenant.run(A, () => calTypes.loadRegistry(a, { force: true }))).get('consult').label).toBe('A consult');
    expect((await tenant.run(A, () => calTypes.loadOptions(a, { force: true })))[0].label).toBe('A consult option');
  });

  test('calendarTypeService: a prime names its tenant (or goes by the ambient) and reaches no other; no tenant known is NO_TENANT', async () => {
    calTypes._primeCache([{ type_key: 'consult', label: 'Primed for B', kind: 'meeting' }], B);
    calTypes._primeOptions([{ id: 1, type_key: 'consult', label: 'B primed option' }], B);
    const a = typesDb('a', ['A consult']);
    const never = { query: async () => { throw new Error('a primed cache reads nothing'); } };
    expect((await tenant.run(B, () => calTypes.getType(never, 'consult'))).label).toBe('Primed for B');
    expect((await tenant.run(B, () => calTypes.loadOptions(never)))[0].label).toBe('B primed option');
    expect((await tenant.run(A, () => calTypes.getType(a, 'consult'))).label).toBe('A consult');
    tenant.run(A, () => calTypes._primeCache([{ type_key: 'consult', label: 'Primed for A', kind: 'meeting' }]));
    expect((await tenant.run(A, () => calTypes.getType(never, 'consult'))).label).toBe('Primed for A');
    expect((await tenant.run(B, () => calTypes.getType(never, 'consult'))).label).toBe('Primed for B');
    expect(await codeOf(async () => calTypes._primeCache([]))).toBe('NO_TENANT');
    expect(await codeOf(() => calTypes.getType(never, 'consult'))).toBe('NO_TENANT');   // a connection, no ambient
    expect(await codeOf(() => calTypes.loadOptions(never))).toBe('NO_TENANT');
  });

  test('documentSource: a refresh for one tenant never sets or clears the other\'s; a failed one leaves its tenant where it was', async () => {
    const D = sources.CONFIGURED_DEFAULT;
    const both = () => [tenant.run(A, () => sources.configured()), tenant.run(B, () => sources.configured())];
    sources._setConfigured(null, A);
    expect(both()).toEqual([D, D]);                                              // B never read: the default
    mockSettings.getSetting.mockResolvedValueOnce(other);
    expect(await tenant.run(A, () => sources.refreshConfigured({ of: 'a' }))).toBe(true);
    expect(both()).toEqual([other, D]);                                          // A set, B untouched
    mockSettings.getSetting.mockRejectedValueOnce(new Error('b is down'));
    expect(await tenant.run(B, () => sources.refreshConfigured({ of: 'b' }))).toBe(false);
    expect(both()).toEqual([other, D]);                                          // B failed: still the default, not A's value
    mockSettings.getSetting.mockResolvedValueOnce(null);
    expect(await tenant.run(B, () => sources.refreshConfigured({ of: 'b' }))).toBe(true);
    expect(both()).toEqual([other, D]);                                          // B read "unset": A not cleared
    expect(sources._setConfigured(other, B)).toBe(true);
    mockSettings.getSetting.mockRejectedValueOnce(new Error('b is down again'));
    await tenant.run(B, () => sources.refreshConfigured({ of: 'b' }));
    sources._setConfigured(null, A);
    expect(both()).toEqual([D, other]);                                          // a failed refresh keeps B's last good value
    sources._setConfigured(null, B);
  });

  test('documentSource: the boot loop\'s handle names the tenant with no ambient; configured() and a bare refresh without one do not answer', async () => {
    mockSettings.getSetting.mockResolvedValueOnce(other);
    expect(await sources.refreshConfigured(tenantDb.getDb(A))).toBe(true);       // startup/init.js: refreshConfigured(getDb(t))
    expect(tenant.run(A, () => sources.configured())).toBe(other);
    expect(await codeOf(async () => sources.configured())).toBe('NO_TENANT');
    const before = mockSettings.getSetting.mock.calls.length;
    warnSpy.mockClear();
    expect(await sources.refreshConfigured({ bare: true })).toBe(false);         // never throws; reads nothing
    expect(warnSpy.mock.calls.map((c) => c[0])).toEqual([expect.stringMatching(/^\[documentSourceService\] storage_provider not read — no tenant could be named for this handle, nothing set: /)]);
    expect(mockSettings.getSetting.mock.calls.length).toBe(before);
    expect(tenant.run(A, () => sources.configured())).toBe(other);
    sources._setConfigured(null, A);
  });
});
