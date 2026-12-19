// tests/reportServiceTenant.test.js
//
/**
 * Tenancy P0, slice T2 — whose report pool services/reportService.execute
 * reads: the tenant the `db` handle was handed out for (lib/tenantDb.tenantOf)
 * first, the ambient second, a refusal when the two disagree, a refusal when
 * there is neither.
 *
 * The three startup/ pool modules are MOCKED: nothing here can reach a
 * database. The main pool's mock is what tenantDb hands out for the implicit
 * tenant, so it is a KNOWN handle once getDb has returned it; a plain fake is
 * an unknown one. A second registry tenant comes from lib/tenant's test seam
 * — it has no pool (TENANT_DB_UNAVAILABLE), which is exactly what the refusal
 * tests need: if execute ever reached for a pool on its behalf, it could only
 * be the wrong one.
 *
 * Mutation-checked by jest exit code (T2 report).
 *
 * Run: npx jest tests/reportServiceTenant.test.js
 */
'use strict';

const mockReportConn = { query: jest.fn(), release: jest.fn() };
const mockMain = { __pool: 'main', query: jest.fn(async () => [{ insertId: 1 }]) };
const mockReport = { __pool: 'report', getConnection: jest.fn(async () => mockReportConn) };
const mockRo = { __pool: 'readonly', getConnection: jest.fn(async () => { throw new Error('the read-only pool is not the report pool'); }) };
jest.mock('../startup/db', () => mockMain);
jest.mock('../startup/dbReport', () => mockReport);
jest.mock('../startup/dbReadonly', () => mockRo);

const tenant = require('../lib/tenant');
const tenantDb = require('../lib/tenantDb');
const reportService = require('../services/reportService');

const A = tenant.implicit();
const B = tenant._test({ add: { id: 2, slug: 'second' } });
const SQL = 'SELECT contact_id FROM contacts LIMIT 5';
const OPTS = { sql: SQL, expectedParams: 0, logMeta: { report_key: 'tenant_test' } };
const fakeDb = () => ({ query: jest.fn(async () => [{ insertId: 1 }]) });

beforeEach(() => {
  mockReport.getConnection.mockClear();
  mockRo.getConnection.mockClear();
  mockMain.query.mockClear();
  mockReportConn.release.mockClear();
  mockReportConn.query.mockReset().mockImplementation(async (sql) => {
    if (/^SET SESSION/i.test(sql)) return [[], []];
    if (/^EXPLAIN/i.test(sql)) return [[{ id: 1, rows: 1 }], []];
    return [[{ contact_id: 7 }], [{ name: 'contact_id', columnType: 3 }]];
  });
});

const ran = () => mockReportConn.query.mock.calls.map((c) => c[0]).filter((s) => s === SQL).length;

// FIRST in the file on purpose: nothing has asked tenantDb for the main pool yet.
test('before tenantDb has handed the pool out, the same pool object is an unknown handle: the ambient decides, or it throws', async () => {
  const direct = require('../startup/db');                // the door lib/firmConfig and lib/publicHosts still use
  expect(direct).toBe(mockMain);
  expect(tenantDb.tenantOf(direct)).toBeNull();
  await expect(reportService.execute(direct, OPTS)).rejects.toMatchObject({ code: 'NO_TENANT' });
  expect(mockReport.getConnection).not.toHaveBeenCalled();
  expect(mockMain.query).not.toHaveBeenCalled();
  const out = await tenant.run(A, () => reportService.execute(direct, OPTS));
  expect(out.rows).toEqual([{ contact_id: 7 }]);
  expect(mockReport.getConnection).toHaveBeenCalledTimes(1);
});

describe('once the handle is known', () => {
  let handle;
  beforeAll(() => { handle = tenantDb.getDb(A); });

  test('the handle alone, no ambient: its tenant\'s report pool, and the run is logged through the handle', async () => {
    expect(handle).toBe(mockMain);
    expect(tenantDb.tenantOf(handle)).toBe(A);
    expect(tenant.current()).toBeNull();
    const out = await reportService.execute(handle, OPTS);
    expect(out.rows).toEqual([{ contact_id: 7 }]);
    expect(mockReport.getConnection).toHaveBeenCalledTimes(1);
    expect(mockRo.getConnection).not.toHaveBeenCalled();
    expect(ran()).toBe(1);
    expect(mockMain.query).toHaveBeenCalledTimes(1);
    expect(mockMain.query.mock.calls[0][0]).toMatch(/INSERT INTO report_runs/);
    expect(mockReportConn.release).toHaveBeenCalledTimes(1);
  });

  test('the ambient alone (an unknown handle — a fake, a transaction connection): the ambient\'s report pool', async () => {
    const db = fakeDb();
    expect(tenantDb.tenantOf(db)).toBeNull();
    const out = await tenant.run(A, () => reportService.execute(db, OPTS));
    expect(out.rows).toEqual([{ contact_id: 7 }]);
    expect(mockReport.getConnection).toHaveBeenCalledTimes(1);
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  test('both, agreeing: runs', async () => {
    const out = await tenant.run(A, () => reportService.execute(handle, OPTS));
    expect(out.rows).toEqual([{ contact_id: 7 }]);
    expect(mockReport.getConnection).toHaveBeenCalledTimes(1);
    expect(ran()).toBe(1);
  });

  test('both, DISAGREEING: refused with TENANT_MISMATCH naming both — no connection asked for, nothing read, nothing logged', async () => {
    let err;
    try { await tenant.run(B, () => reportService.execute(handle, OPTS)); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('TENANT_MISMATCH');
    expect(err.message).toMatch(/tenant 1\b/);
    expect(err.message).toMatch(/tenant is 2\b/);
    expect(mockReport.getConnection).not.toHaveBeenCalled();
    expect(mockRo.getConnection).not.toHaveBeenCalled();
    expect(mockReportConn.query).not.toHaveBeenCalled();
    expect(mockMain.query).not.toHaveBeenCalled();
  });

  test('neither (an unknown handle, no ambient): NO_TENANT — no connection asked for, nothing logged', async () => {
    const db = fakeDb();
    await expect(reportService.execute(db, OPTS)).rejects.toMatchObject({ code: 'NO_TENANT' });
    expect(mockReport.getConnection).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
  });

  test('an ambient tenant with no database: its own failure, never the implicit tenant\'s report pool', async () => {
    const db = fakeDb();
    // (execute's own catch re-shapes the error; the tenantDb message survives)
    await expect(tenant.run(B, () => reportService.execute(db, OPTS))).rejects.toThrow(/no database for tenant 2/);
    expect(mockReport.getConnection).not.toHaveBeenCalled();
    expect(ran()).toBe(0);
  });

  test('runReport reaches the same decision (it calls execute): a mismatch is refused there too', async () => {
    mockMain.query.mockImplementation(async (sql) => {
      if (/FROM report_definitions/i.test(sql)) return [[{ id: 5, report_key: 'r', name: 'R', sql_text: SQL, params_json: '[]', is_active: 1, row_limit: 50 }]];
      return [{ insertId: 1 }];
    });
    try {
      await expect(tenant.run(B, () => reportService.runReport(handle, 5, {}, 0))).rejects.toMatchObject({ code: 'TENANT_MISMATCH' });
      expect(mockReport.getConnection).not.toHaveBeenCalled();
      const ok = await reportService.runReport(handle, 5, {}, 0);
      expect(ok.rows).toEqual([{ contact_id: 7 }]);
      expect(mockReport.getConnection).toHaveBeenCalledTimes(1);
    } finally {
      mockMain.query.mockImplementation(async () => [{ insertId: 1 }]);
    }
  });
});
