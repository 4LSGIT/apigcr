'use strict';
/**
 * services/reportService.execute validates the statement as it will run: the
 * values are written in by the driver's formatter, the report rules read that
 * text, and that text — with no values — is what the report pool is sent
 * (EXPLAIN and the run alike). The pool is a stand-in that flags any call
 * carrying values.
 */
process.env.TZ = 'Asia/Tokyo';   // a Date value is written in the report pool's zone (UTC), whatever the machine's
const sent = [];
const mockConn = {
  query: jest.fn(async (sql, values) => {
    const s = String(sql);
    if (s.startsWith('SET SESSION')) return [[], []];
    sent.push(values === undefined ? s : `SENT WITH VALUES: ${s}`);
    if (s.startsWith('EXPLAIN')) return [[{ id: 1, rows: 1 }], []];
    return [[{ case_id: 7 }], [{ name: 'case_id', columnType: 3 }]];
  }),
  release: jest.fn(),
};
jest.mock('../startup/dbReadonly', () => ({ getConnection: jest.fn(async () => mockConn) }));

const reportService = require('../services/reportService');
const tenant = require('../lib/tenant');

async function run(opts) {
  sent.length = 0;
  const logs = [];
  const db = { query: jest.fn(async (_sql, params) => { logs.push(params); return [{ insertId: 1 }]; }) };
  let out, error;
  try { out = await tenant.run(tenant.implicit(), () => reportService.execute(db, opts)); } catch (e) { error = e; }
  await new Promise((r) => setImmediate(r));
  return { out, error, logs, sent: sent.slice() };
}

describe('reportService.execute — the text validated is the text sent', () => {
  test('values are written in once, and EXPLAIN and the run are sent that text with no values', async () => {
    const r = await run({
      sql: 'SELECT case_id FROM cases WHERE open_date > ? AND case_id <> ? AND case_number = ? LIMIT 5',
      values: [new Date(Date.UTC(2026, 0, 2, 3, 4, 5)), 7, "o'k ? ??"],
      expectedParams: 3,
    });
    expect(r.error).toBeUndefined();
    const text = "SELECT case_id FROM cases WHERE open_date > '2026-01-02 03:04:05.000' AND case_id <> 7 AND case_number = 'o\\'k ? ??' LIMIT 5";
    expect(r.sent).toEqual([`EXPLAIN ${text}`, text]);
    expect(r.out.rowCount).toBe(1);
  });

  test('a formatter that refuses the values is a logged 400, not a crash', async () => {
    const spy = jest.spyOn(require('mysql2'), 'format').mockImplementation(() => { throw new TypeError('placeholder inside a comment'); });
    let r;
    try { r = await run({ sql: 'SELECT case_id FROM cases WHERE case_id = ? LIMIT 5', values: [5], expectedParams: 1 }); } finally { spy.mockRestore(); }
    expect(r.error).toMatchObject({ status: 400 });
    expect(r.sent).toEqual([]);
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toEqual(expect.arrayContaining(['rejected_validation']));
  });

  test('a statement with no values is sent as it is', async () => {
    const sql = 'SELECT case_id FROM cases LIMIT 5';
    const r = await run({ sql, expectedParams: 0 });
    expect(r.sent).toEqual([`EXPLAIN ${sql}`, sql]);
  });

  // execute judges what the formatter RETURNS — shown with a formatter that
  // returns something the template never said.
  test('the rules read the formatted statement: refused before anything is sent, and logged', async () => {
    const sql = 'SELECT case_id FROM cases WHERE case_id = ? LIMIT 5';
    const before = mockConn.query.mock.calls.length;
    const spy = jest.spyOn(require('mysql2'), 'format').mockReturnValue('SELECT case_id FROM cases, app_settings LIMIT 5');
    let r;
    try { r = await run({ sql, values: [5], expectedParams: 1, logMeta: { report_key: 'k' } }); } finally { spy.mockRestore(); }
    expect(r.error).toMatchObject({ status: 400 });
    expect(r.error.message).toMatch(/app_settings/);
    expect(r.sent).toEqual([]);
    expect(mockConn.query.mock.calls.length).toBe(before);   // no connection was even asked for a SET
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toEqual(expect.arrayContaining(['rejected_validation', sql]));
    expect(r.logs[0].some((p) => /^with its values: /.test(String(p)))).toBe(true);
  });
});
