/**
 * Billing B1b part 2 — the clio_mirror import (services/billing/clioMirror.js,
 * scripts/billingClioImport.js, scripts/billingClioFetch.js).
 *
 * Every Clio row here is INVENTED: ids, amounts, numbers and dates are made up
 * for the test, and no client record is in this file.
 *
 * On the real engine, through the real writer: a bill becomes an invoice, its
 * lines posted charges, its allocations payments and credits, a voided
 * allocation a reversal; a second run writes nothing; a later export brings
 * only what Clio gained; a bill Clio now tells differently is listed and left
 * as stored, whole; a bill whose matter or client is on no row, or on two, is
 * listed and left out; CHECK writes nothing.
 *
 * ── GATED ON YC_BILLING_CLIO_MYSQL_URL — SKIPPED OTHERWISE ──────────────────
 * Its OWN local *_test DB, dropped and rebuilt once per run as the whole
 * tenant schema from ref/database.sql. The server needs its named time zones.
 *   YC_BILLING_CLIO_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_billing_clio_test npx jest tests/billingClioImport.mysql.test.js
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const mysql = require('mysql2/promise');

const mirror = require('../services/billing/clioMirror');
const importer = require('../scripts/billingClioImport');
const fetcher = require('../scripts/billingClioFetch');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_BILLING_CLIO_MYSQL_URL);
if (!TWIN.ok && process.env.YC_BILLING_CLIO_MYSQL_URL) {
  console.warn(`[billingClioImport.mysql] YC_BILLING_CLIO_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

// ── invented Clio rows ───────────────────────────────────────────────────────
const bill = (id, over = {}) => ({ id, number: String(1000 + id), state: 'awaiting_payment', issued_at: '2026-01-02', due_at: '2026-02-01', total: 0, due: 0, matters: [{ id: 500 + id }], client: { id: 900 + id }, ...over });
const line = (id, billId, total, over = {}) => ({ id, type: 'ActivityLineItem', kind: 'Expense', date: '2026-01-02', total, quantity: 1, price: total, description: `line ${id}`, bill: { id: billId }, matter: { id: 500 + billId }, ...over });
const alloc = (id, billId, amount, over = {}) => ({ id, date: '2026-01-10', amount, voided_at: null, description: 'Payment', bill: { id: billId }, matter: { id: 500 + billId }, contact: { id: 900 + billId }, parent: { id: 7000 + id, type: 'Payment' }, ...over });
const MAPS = () => ({
  caseByMatter: new Map([['501', ['C1']], ['502', ['C2']], ['503', ['C3']], ['504', ['C4', 'C5']], ['506', ['C1']], ['507', ['C2']], ['508', ['C3']]]),
  contactByClient: new Map([['901', [7]], ['902', [8]], ['903', [7]], ['904', [8]], ['905', [7]], ['907', [8, 7]], ['908', [7]]]),
});
function export1() {
  return {
    bills: [
      bill(1, { total: 300.5, due: 100.5 }),                               // open: two lines, one payment, one credit
      bill(2, { state: 'paid', total: 50, due: 0 }),                        // paid in two payments, one of them voided and paid again
      bill(3, { state: 'void', total: 80, due: 80 }),                       // void: an invoice, nothing owed whatever Clio's due says
      bill(4), bill(5), bill(6, { matters: [] }), bill(7),                   // matter on two cases; matter on no case; no matter; client on two contacts
      bill(8, { state: 'draft' }),                                           // not issued yet
    ],
    lineItems: [
      line(11, 1, 200.5, { kind: 'Service', quantity: 1.3333333, price: 150.38, description: 'x'.repeat(600) }), line(12, 1, 100),
      line(13, 1, 300.5, { type: 'SummaryLineItem', kind: 'Aggregate' }),   // a summary of the two: not a charge
      line(21, 2, 50, { kind: 'Other' }), line(31, 3, 80), line(81, 8, 10),
      line(99, 77, 5),                                                       // on a bill that is not in the export
    ],
    allocations: [
      alloc(101, 1, 150), alloc(102, 1, 50, { parent: { id: 6001, type: 'CreditMemo' }, description: 'Courtesy' }),
      alloc(201, 2, 30), alloc(202, 2, 20, { voided_at: '2026-01-15T09:00:00-05:00' }), alloc(203, 2, 20, { date: '2026-01-16', description: '  ' }),
      alloc(301, 3, 5),                                                      // on the void bill: not written
      alloc(999, 77, 5),
    ],
  };
}

// twin: db-free — runs with no URL; it builds no connection
test('the plan: one fact per bill, what is left out and why, nothing guessed', () => {
  const p = mirror.plan(export1(), MAPS());
  expect(p.bills.map((b) => [b.bill_id, b.case_id, b.payer_contact_id, b.state, b.number, b.lines.length, b.allocations.length])).toEqual([
    [1, 'C1', 7, 'issued', '1001', 2, 2], [2, 'C2', 8, 'issued', '1002', 1, 3], [3, 'C3', 7, 'void', null, 0, 0],
  ]);
  expect(p.skipped).toEqual([
    { bill_id: 4, number: '1004', reason: 'matter 504 is on 2 cases' }, { bill_id: 5, number: '1005', reason: 'matter 505 is on no case' },
    { bill_id: 6, number: '1006', reason: 'the bill names 0 matters' }, { bill_id: 7, number: '1007', reason: 'client 907 is on 2 contacts' },
    { bill_id: 8, number: '1008', reason: 'the bill is draft in Clio' },
  ]);
  expect(p.loose).toEqual({ lines: 1, allocations: 1 });
  const [a, b] = p.bills[0].lines;
  expect([a.kind, a.quantity, a.unit_amount_minor, a.amount_minor, a.description.length, b.kind]).toEqual(['service', 1.3333, 15038, 20050, 500, 'expense']);
  expect(p.bills[1].lines[0].kind).toBe('fee');
  expect(p.bills[0].left_out).toEqual({ lines: 1, allocations: 0 });
  expect(p.bills[2]).toMatchObject({ left_out: { lines: 1, allocations: 1 }, clio: { state: 'void', number: '1003', total_minor: null, due_minor: null } });
  expect(p.bills[1].allocations.map((x) => [x.id, x.parent, x.amount_minor, x.date, x.voided_date, x.description])).toEqual([
    [201, 'Payment', 3000, '2026-01-10', null, 'Payment'], [202, 'Payment', 2000, '2026-01-10', '2026-01-15', 'Payment'], [203, 'Payment', 2000, '2026-01-16', null, null]]);
  expect(p.bills[0].clio).toEqual({ state: 'awaiting_payment', number: '1001', total_minor: 30050, due_minor: 10050 });
  expect(mirror.plan({ bills: [bill(1, { matters: [{ id: 501 }, { id: 502 }] })], lineItems: [], allocations: [] }, MAPS()).skipped.map((s) => s.reason)).toEqual(['the bill names 2 matters']);
  // a deleted bill is a void one; a dead bill's own figures are not read; a cut never ends on half a character pair
  const odd = mirror.plan({ bills: [bill(1, { state: 'deleted', total: null, due: null }), bill(2)], lineItems: [line(21, 2, 5, { description: `${'x'.repeat(499)}\u{1F600}` }), line(22, 2, 5, { description: `${'x'.repeat(498)}\u{1F600}` })], allocations: [alloc(201, 2, 5, { description: `${'y'.repeat(499)}\u{1F600}` })] }, MAPS());
  expect(odd.bills.map((b) => [b.bill_id, b.state, b.number])).toEqual([[1, 'void', null], [2, 'issued', '1002']]);
  expect(odd.bills[1].lines.map((l) => l.description)).toEqual(['x'.repeat(499), `${'x'.repeat(498)}\u{1F600}`]);
  expect(odd.bills[1].allocations[0].description).toBe('y'.repeat(499));
  // half a pair inside Clio's own text is the replacement character, as the database would store it; a blank number is no number
  const lone = mirror.plan({ bills: [bill(1, { number: ' ' }), bill(4, { number: '' })], lineItems: [line(11, 1, 5, { description: 'a\ud83dz' })], allocations: [] }, MAPS());
  expect([lone.bills[0].number, lone.bills[0].clio.number, lone.bills[0].lines[0].description, lone.skipped[0].number]).toEqual([null, null, 'a\ufffdz', null]);
  // a client on no contact; a row the import cannot read stops the plan, it is not skipped over
  expect(mirror.plan({ bills: [bill(1, { client: { id: 955 } }), bill(2, { client: null })], lineItems: [], allocations: [] }, MAPS()).skipped.map((s) => s.reason)).toEqual(['client 955 is on no contact', 'the bill names no client']);
  for (const [what, data] of [
    ['an amount finer than a cent', { bills: [bill(1)], lineItems: [line(11, 1, 10.005)], allocations: [] }],
    ['an amount as text', { bills: [bill(1, { total: '5' })], lineItems: [], allocations: [] }],
    ['a line with no date', { bills: [bill(1)], lineItems: [line(11, 1, 10, { date: null })], allocations: [] }],
    ['an allocation of an unknown parent', { bills: [bill(1)], lineItems: [], allocations: [alloc(101, 1, 5, { parent: { id: 1, type: 'TrustTransfer' } })] }],
    ['an allocation of nothing', { bills: [bill(1)], lineItems: [], allocations: [alloc(101, 1, 0)] }],
    ['a negative allocation', { bills: [bill(1)], lineItems: [], allocations: [alloc(101, 1, -5)] }],
  ]) expect([what, (() => { try { mirror.plan(data, MAPS()); return 'planned'; } catch (err) { return err.code; } })()]).toEqual([what, 'CLIO_MIRROR_DATA']);
});

// twin: db-free — runs with no URL; it builds no connection
test('the scripts read their arguments strictly', () => {
  expect(importer.parseArgs(['--from', 'd', '--matter-field', 'cf_m', '--client-field', 'cf_c'])).toEqual({ from: 'd', matterField: 'cf_m', clientField: 'cf_c', apply: false });
  expect(importer.parseArgs(['--apply', '--from', 'd', '--matter-field', 'cf_m', '--client-field', 'cf_c']).apply).toBe(true);
  expect(importer.parseArgs(['--matter-field', 'a', '--client-field', 'c']).error).toMatch(/--from/);
  for (const bad of [[], ['--from', 'd'], ['--from', 'd', '--matter-field', 'cf_m'], ['--from', 'd', '--matter-field', "a'b", '--client-field', 'c'], ['--from', 'd', '--matter-field', 'a', '--client-field', '$.c'],
    ['--from', 'd', '--from', 'e', '--matter-field', 'a', '--client-field', 'c'], ['--from', 'd', '--matter-field', 'a', '--client-field', 'c', '--force'], ['--apply', '--apply', '--from', 'd', '--matter-field', 'a', '--client-field', 'c']]) {
    expect([bad, typeof importer.parseArgs(bad).error]).toEqual([bad, 'string']);
  }
  expect(fetcher.parseArgs(['--app', 'https://app.example.test', '--out', 'x'])).toEqual({ app: 'https://app.example.test', out: 'x' });
  for (const bad of [[], ['--app', 'https://app.example.test'], ['--out', 'x'], ['--app', 'http://app.example.test', '--out', 'x'], ['--app', 'https://app.example.test/path', '--out', 'x'], ['--app', 'https://a.test', '--out', 'x', '--y']]) {
    expect([bad, typeof fetcher.parseArgs(bad).error]).toEqual([bad, 'string']);
  }
});

// twin: db-free — runs with no URL; it builds no connection
test('the fetch reads every page, waits out a rate limit a bounded number of times, and refuses a short or failed list', async () => {
  const spec = { path: '/api/v4/things', fields: 'id' };
  const pages = (list) => { const calls = []; let i = 0; return { calls, call: async (body) => { calls.push(body); return list[i++]; } }; };
  const ok = (data, next, records) => ({ status: 200, body_json: { data, meta: { paging: next ? { next } : {}, records } } });
  const a = pages([ok([{ id: 1 }, { id: 2 }], 'https://clio.example.test/p2'), { status: 429, rate_limit: { 'retry-after': '3' } }, ok([{ id: 3 }], null, 3)]);
  const slept = [];
  expect(await fetcher.list(a.call, spec, { sleep: async (ms) => { slept.push(ms); } })).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  expect(a.calls).toEqual([{ method: 'GET', path: '/api/v4/things', query: { limit: 200, fields: 'id', order: 'id(asc)' } }, { method: 'GET', url: 'https://clio.example.test/p2' }, { method: 'GET', url: 'https://clio.example.test/p2' }]);
  expect(slept).toEqual([3000]);
  await expect(fetcher.list(pages([ok([{ id: 1 }], null, 2)]).call, spec)).rejects.toThrow(/counts 2 records, 1 were read/);
  await expect(fetcher.list(pages([{ status: 401, error: 'no' }]).call, spec)).rejects.toThrow(/answered 401/);
  await expect(fetcher.list(pages([{ status: 500, body_json: { data: [{ id: 1 }], meta: {} } }]).call, spec)).rejects.toThrow(/answered 500/);
  await expect(fetcher.list(pages([{ status: 200, body_json: { error: 'x' } }]).call, spec)).rejects.toThrow(/answered 200/);
  // both stand-ins give up by themselves, so a list that never stops fails the test and does not hang it
  let w = 0;
  await expect(fetcher.list(async () => { if (++w > 40) throw new Error('the stand-in was asked 40 times'); return { status: 429 }; }, spec, { sleep: async () => {} })).rejects.toThrow(/rate-limited 20 times/);
  let n = 0;
  await expect(fetcher.list(async () => { if (n > 600) throw new Error('the stand-in was asked 600 times'); return ok([{ id: ++n }], 'https://clio.example.test/again'); }, spec)).rejects.toThrow(/more than 500 pages/);
});

// twin: db-free — runs with no URL; it builds no connection
test('the fetch refuses a folder git does not ignore, and keeps the files it writes out of the repository', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clio-fetch-'));
  try {
    expect(fetcher.ignored(tmp)).toBe(false);                                                   // not in a repository at all
    expect(fetcher.ignored(path.join(__dirname, '..', 'tests'))).toBe(false);                     // tracked
    expect(fetcher.ignored(path.join(__dirname, '..', 'local', 'billing-fetch'))).toBe(true);   // local/ is ignored
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  expect(fetcher.LISTS.map((l) => [l.file, l.path])).toEqual([['bills.json', '/api/v4/bills'], ['line_items.json', '/api/v4/line_items'], ['allocations.json', '/api/v4/allocations']]);
});

// twin: db-free — runs with no URL; it builds no connection
test('the fetch asks the app\'s Clio proxy with the session key, only into a folder git ignores; the import reads one whole fetch or nothing', async () => {
  const { execFileSync } = require('child_process');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clio-fetch-run-')));
  try {
    execFileSync('git', ['init', '-q', tmp]);
    fs.writeFileSync(path.join(tmp, '.gitignore'), 'private/\n');
    const sent = [];
    const rowsOf = { '/api/v4/bills': [{ id: 1 }], '/api/v4/line_items': [{ id: 11 }, { id: 12 }], '/api/v4/allocations': [] };
    const fetchImpl = async (url, init) => { sent.push([url, init.method, init.redirect, init.headers['X-Readonly-Api-Key'], JSON.parse(init.body)]); return { ok: true, json: async () => ({ status: 200, body_json: { data: rowsOf[JSON.parse(init.body).path], meta: { paging: {} } } }) }; };
    const out = path.join(tmp, 'private', 'y');
    const base = { app: 'https://app.example.test', out, key: 'k-test-0001', fetchImpl, log: () => {} };
    expect(await fetcher.run(base)).toEqual({ 'bills.json': 1, 'line_items.json': 2, 'allocations.json': 0 });
    expect(sent.map((x) => [x[0], x[1], x[2], x[3], x[4].path, x[4].timeout_ms])).toEqual(['/api/v4/bills', '/api/v4/line_items', '/api/v4/allocations'].map((pth) => ['https://app.example.test/api/temp/clio/request', 'POST', 'error', 'k-test-0001', pth, 60000]));
    expect(importer.readData(out)).toEqual({ bills: [{ id: 1 }], lineItems: [{ id: 11 }, { id: 12 }], allocations: [] });
    expect(JSON.parse(fs.readFileSync(path.join(out, 'fetched.json'), 'utf8')).counts).toEqual({ 'bills.json': 1, 'line_items.json': 2, 'allocations.json': 0 });

    // a folder git would pick up is refused before anything is asked or written; so is a key that is not one, without echoing it
    sent.length = 0;
    await expect(fetcher.run({ ...base, out: path.join(tmp, 'public') })).rejects.toThrow(/is not ignored by git/);
    expect([sent.length, fs.existsSync(path.join(tmp, 'public', 'bills.json'))]).toEqual([0, false]);
    for (const key of ['k-test\n0002', '', undefined, 'short']) {
      const said = await fetcher.run({ ...base, key }).then(() => 'ran', (err) => err.message);
      expect(said).toBe('env YC_SESSION_KEY does not look like a session key (letters, digits, _ and - only)');
    }
    expect(sent.length).toBe(0);

    // a fetch that dies part-way leaves no count file, and the import refuses the folder: new bills beside old lines are not one fetch
    let n = 0;
    await expect(fetcher.run({ ...base, fetchImpl: async (url, init) => (++n > 1 ? { ok: false, status: 403 } : fetchImpl(url, init)) })).rejects.toThrow(/the app answered 403/);
    expect(fs.existsSync(path.join(out, 'fetched.json'))).toBe(false);
    expect(() => importer.readData(out)).toThrow(/holds no whole fetch/);
    await fetcher.run(base);
    fs.writeFileSync(path.join(out, 'line_items.json'), '[{"id":11}]');
    expect(() => importer.readData(out)).toThrow(/line_items\.json holds 1 rows, the fetch counted 2/);
    fs.writeFileSync(path.join(out, 'line_items.json'), '{"data":[]}');
    expect(() => importer.readData(out)).toThrow(/line_items\.json is not a list/);
    fs.writeFileSync(path.join(out, 'fetched.json'), '{}');
    expect(() => importer.readData(out)).toThrow(/holds no whole fetch/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

suite('the clio_mirror import on the real engine', () => {
  let db;
  const q = (sql, params) => db.query(sql, params);
  const counts = async () => { const [[r]] = await q('SELECT (SELECT COUNT(*) FROM billing_invoices) i, (SELECT COUNT(*) FROM billing_charges) c, (SELECT COUNT(*) FROM billing_payments) p, (SELECT COUNT(*) FROM billing_ledger) e, (SELECT COUNT(*) FROM billing_funds) f'); return [r.i, r.c, r.p, r.e, r.f].map(Number); };
  const maps = () => importer.readMaps(db, { matterField: 'cf_test_matter', clientField: 'cf_test_client' });
  const go = async (data) => mirror.run(db, mirror.plan(data, await maps()));
  const due = async (ext) => Number((await q("SELECT COALESCE(SUM(l.amount_minor), 0) AS d FROM billing_invoices i LEFT JOIN billing_ledger l ON l.invoice_id = i.invoice_id AND l.account = 'receivable' WHERE i.external_id = ?", [ext]))[0][0].d);

  beforeAll(async () => {
    const { buildTemplate } = require('../services/platform/schemaTemplate');
    const name = TWIN.config.database;
    const root = await mysql.createConnection({ ...TWIN.config, database: undefined });
    try {
      await root.query(`DROP DATABASE IF EXISTS \`${name}\``);
      await root.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
      await root.query(`USE \`${name}\``);
      await root.query('SET SESSION sql_mode = ?', [PROD_SQL_MODE]);
      for (const s of buildTemplate(fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8')).statements) await root.query(s.sql);
    } finally { await root.end(); }
    db = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 3 });
    db.pool.on('connection', (c) => c.query('SET SESSION sql_mode = ?', [PROD_SQL_MODE]));
  }, 120000);
  afterAll(async () => { if (db) await db.end(); });
  beforeEach(async () => {
    const one = await db.getConnection();
    try {
      await one.query('SET FOREIGN_KEY_CHECKS = 0');
      for (const t of ['billing_ledger', 'billing_payments', 'billing_charges', 'billing_invoices', 'billing_items', 'billing_funds', 'cases', 'contacts']) await one.query(`TRUNCATE TABLE \`${t}\``);
      await one.query('SET FOREIGN_KEY_CHECKS = 1');
    } finally { one.release(); }
    // the ids the firm stored, in the custom-field JSON: matter 504 on two cases, client 907 on two contacts, a blank that names nothing
    for (const [id, m] of [['C1', '501'], ['C2', '502'], ['C3', '503'], ['C4', '504'], ['C5', '504'], ['C6', ''], ['C7', null]]) await q('INSERT INTO cases (case_id, custom) VALUES (?, ?)', [id, JSON.stringify(m === null ? {} : { cf_test_matter: m })]);
    for (const [id, c] of [[7, '901'], [8, '902'], [9, '903'], [10, '907'], [11, '907'], [12, ' 908 ']]) await q('INSERT INTO contacts (contact_id, contact_fname, contact_lname, custom) VALUES (?, ?, ?, ?)', [id, 'T', `Payer${id}`, JSON.stringify({ cf_test_client: c })]);
  });

  test('the links are read from the custom fields: every row that carries an id, a blank names nothing', async () => {
    const m = await maps();
    expect([...m.caseByMatter].sort()).toEqual([['501', ['C1']], ['502', ['C2']], ['503', ['C3']], ['504', ['C4', 'C5']]]);
    expect([...m.contactByClient].sort()).toEqual([['901', [7]], ['902', [8]], ['903', [9]], ['907', [10, 11]], ['908', [12]]]);
  });

  test('an export is imported whole through the writer; a second run writes nothing', async () => {
    const out = await go(export1());
    expect({ ...out, differing: out.differing.length }).toEqual({ imported: 3, wrote: { invoice: 3, charges: 3, payments: 4, credits: 1, reversals: 1 }, changed: [], failed: [], differing: 0 });
    expect(await counts()).toEqual([3, 3, 4, 3 + 4 + 1 + 1, 1]);
    const [inv] = await q("SELECT external_id AS ext, case_id AS c, payer_contact_id AS p, number, state, DATE_FORMAT(issued_date, '%Y-%m-%d') AS issued, DATE_FORMAT(due_date, '%Y-%m-%d') AS due, currency, source, attributes FROM billing_invoices ORDER BY invoice_id");
    expect(inv).toEqual([
      { ext: 'bill:1', c: 'C1', p: 7, number: '1001', state: 'issued', issued: '2026-01-02', due: '2026-02-01', currency: 'USD', source: 'clio_mirror', attributes: { clio_state: 'awaiting_payment', clio_number: '1001' } },
      { ext: 'bill:2', c: 'C2', p: 8, number: '1002', state: 'issued', issued: '2026-01-02', due: '2026-02-01', currency: 'USD', source: 'clio_mirror', attributes: { clio_state: 'paid', clio_number: '1002' } },
      { ext: 'bill:3', c: 'C3', p: 9, number: null, state: 'void', issued: '2026-01-02', due: '2026-02-01', currency: 'USD', source: 'clio_mirror', attributes: { clio_state: 'void', clio_number: '1003' } },
    ]);
    const [ch] = await q("SELECT c.external_id AS ext, c.kind, c.amount_minor AS amt, c.quantity + 0 AS qty, c.unit_amount_minor AS unit, CHAR_LENGTH(c.description) AS len, c.posted_at IS NOT NULL AS posted, i.external_id AS inv, DATE_FORMAT(c.charge_date, '%Y-%m-%d') AS d FROM billing_charges c JOIN billing_invoices i ON i.invoice_id = c.invoice_id ORDER BY c.charge_id");
    expect(ch.map((r) => ({ ...r, amt: Number(r.amt), qty: Number(r.qty), unit: Number(r.unit) }))).toEqual([
      { ext: 'line:11', kind: 'service', amt: 20050, qty: 1.3333, unit: 15038, len: 500, posted: 1, inv: 'bill:1', d: '2026-01-02' },
      { ext: 'line:12', kind: 'expense', amt: 10000, qty: 1, unit: 10000, len: 7, posted: 1, inv: 'bill:1', d: '2026-01-02' },
      { ext: 'line:21', kind: 'fee', amt: 5000, qty: 1, unit: 5000, len: 7, posted: 1, inv: 'bill:2', d: '2026-01-02' },
    ]);
    const [led] = await q("SELECT l.entry_type AS t, l.account AS a, l.external_id AS ext, l.amount_minor AS amt, l.case_id AS c, l.payer_contact_id AS p, i.external_id AS inv, DATE_FORMAT(l.effective_date, '%Y-%m-%d') AS d, l.memo, l.reverses_entry_id IS NOT NULL AS rev, l.source FROM billing_ledger l LEFT JOIN billing_invoices i ON i.invoice_id = l.invoice_id ORDER BY l.entry_id");
    expect(led.map((r) => ({ ...r, amt: Number(r.amt) }))).toEqual([
      { t: 'charge', a: 'receivable', ext: 'charge:line:11', amt: 20050, c: 'C1', p: 7, inv: 'bill:1', d: '2026-01-02', memo: null, rev: 0, source: 'clio_mirror' },
      { t: 'charge', a: 'receivable', ext: 'charge:line:12', amt: 10000, c: 'C1', p: 7, inv: 'bill:1', d: '2026-01-02', memo: null, rev: 0, source: 'clio_mirror' },
      { t: 'payment', a: 'receivable', ext: 'allocation:101', amt: -15000, c: 'C1', p: 7, inv: 'bill:1', d: '2026-01-10', memo: null, rev: 0, source: 'clio_mirror' },
      { t: 'credit', a: 'receivable', ext: 'allocation:102', amt: -5000, c: 'C1', p: 7, inv: 'bill:1', d: '2026-01-10', memo: 'Courtesy', rev: 0, source: 'clio_mirror' },
      { t: 'charge', a: 'receivable', ext: 'charge:line:21', amt: 5000, c: 'C2', p: 8, inv: 'bill:2', d: '2026-01-02', memo: null, rev: 0, source: 'clio_mirror' },
      { t: 'payment', a: 'receivable', ext: 'allocation:201', amt: -3000, c: 'C2', p: 8, inv: 'bill:2', d: '2026-01-10', memo: null, rev: 0, source: 'clio_mirror' },
      { t: 'payment', a: 'receivable', ext: 'allocation:202', amt: -2000, c: 'C2', p: 8, inv: 'bill:2', d: '2026-01-10', memo: null, rev: 0, source: 'clio_mirror' },
      { t: 'reversal', a: 'receivable', ext: 'allocation_void:202', amt: 2000, c: 'C2', p: 8, inv: 'bill:2', d: '2026-01-15', memo: null, rev: 1, source: 'clio_mirror' },
      { t: 'payment', a: 'receivable', ext: 'allocation:203', amt: -2000, c: 'C2', p: 8, inv: 'bill:2', d: '2026-01-16', memo: null, rev: 0, source: 'clio_mirror' },
    ]);
    const [pay] = await q('SELECT p.external_id AS ext, p.state, p.amount_minor AS amt, p.driver, p.kind, f.code AS fund, f.kind AS fund_kind, p.attributes FROM billing_payments p JOIN billing_funds f ON f.fund_id = p.fund_id ORDER BY p.payment_id');
    expect(pay.map((r) => ({ ...r, amt: Number(r.amt) }))).toEqual([
      { ext: 'payment:7101:101', state: 'succeeded', amt: 15000, driver: 'clio_mirror', kind: 'payment', fund: 'clio', fund_kind: 'other', attributes: { clio_payment_id: 7101, description: 'Payment' } },
      { ext: 'payment:7201:201', state: 'succeeded', amt: 3000, driver: 'clio_mirror', kind: 'payment', fund: 'clio', fund_kind: 'other', attributes: { clio_payment_id: 7201, description: 'Payment' } },
      { ext: 'payment:7202:202', state: 'voided', amt: 2000, driver: 'clio_mirror', kind: 'payment', fund: 'clio', fund_kind: 'other', attributes: { clio_payment_id: 7202, description: 'Payment' } },
      { ext: 'payment:7203:203', state: 'succeeded', amt: 2000, driver: 'clio_mirror', kind: 'payment', fund: 'clio', fund_kind: 'other', attributes: { clio_payment_id: 7203 } },
    ]);
    expect([await due('bill:1'), await due('bill:2'), await due('bill:3')]).toEqual([10050, 0, 0]);

    const before = await counts();
    const again = await go(export1());
    expect({ ...again, differing: again.differing.length }).toEqual({ imported: 3, wrote: { invoice: 0, charges: 0, payments: 0, credits: 0, reversals: 0 }, changed: [], failed: [], differing: 0 });
    expect(await counts()).toEqual(before);
  });

  test('a later export brings only what Clio gained: a payment, a void, a number and a due date', async () => {
    const first = export1();
    first.bills[0].number = null;                         // not numbered yet
    await go(first);
    expect((await q("SELECT number FROM billing_invoices WHERE external_id = 'bill:1'"))[0][0].number).toBeNull();
    const later = export1();
    later.bills[0] = { ...later.bills[0], due_at: '2026-03-01', due: 60.5 };
    later.allocations.push(alloc(103, 1, 40, { date: '2026-01-20' }));
    later.allocations.find((a) => a.id === 201).voided_at = '2026-01-21T10:00:00-05:00';
    later.bills[1] = { ...later.bills[1], state: 'awaiting_payment', due: 30 };
    const out = await go(later);
    expect({ ...out, differing: out.differing.length }).toEqual({ imported: 3, wrote: { invoice: 0, charges: 0, payments: 1, credits: 0, reversals: 1 }, changed: [], failed: [], differing: 0 });
    expect((await q("SELECT number, DATE_FORMAT(due_date, '%Y-%m-%d') AS due FROM billing_invoices WHERE external_id = 'bill:1'"))[0][0]).toEqual({ number: '1001', due: '2026-03-01' });
    // what Clio says of the bill is kept beside it, as of this run
    expect((await q("SELECT attributes AS a FROM billing_invoices WHERE external_id IN ('bill:1', 'bill:2') ORDER BY invoice_id"))[0].map((r) => r.a)).toEqual([{ clio_state: 'awaiting_payment', clio_number: '1001' }, { clio_state: 'awaiting_payment', clio_number: '1002' }]);
    expect((await q("SELECT state FROM billing_payments WHERE external_id IN ('payment:7201:201', 'payment:7202:202') ORDER BY payment_id"))[0].map((r) => r.state)).toEqual(['voided', 'voided']);
    expect([await due('bill:1'), await due('bill:2')]).toEqual([6050, 3000]);
    const settled = await go(later);
    expect(settled.wrote).toEqual({ invoice: 0, charges: 0, payments: 0, credits: 0, reversals: 0 });
  });

  test('a bill Clio now tells differently is listed and left as stored, whole; a balance that is not Clio\'s is listed; a bill voided since is void and listed', async () => {
    await go(export1());
    const before = await counts();
    const later = export1();
    later.lineItems.find((x) => x.id === 12).total = 120;                 // a line was edited in Clio
    later.allocations.push(alloc(104, 1, 10));                            // and a payment arrived on the same bill
    later.bills[1] = { ...later.bills[1], due: 5 };                       // Clio's own figure is not what its rows add up to
    const out = await go(later);
    expect(out.imported).toBe(2);
    expect(out.changed).toEqual([{ bill_id: 1, number: '1001', case_id: 'C1', code: 'BILLING_DIFFERS', reason: expect.stringMatching(/charge clio_mirror\/line:12 .* differs in amount/) }]);
    expect(out.differing).toEqual([{ bill_id: 2, number: '1002', case_id: 'C2', clio_due_minor: 500, derived_minor: 0 }]);
    expect(out.failed).toEqual([]);
    expect(await counts()).toEqual(before);                                // the new payment on the changed bill was not written either
    expect(await due('bill:1')).toBe(10050);

    expect(await mirror.voidWithEntries(db)).toEqual([]);                                  // bill 3 was imported void: nothing of it is in the ledger
    const voided = export1();
    voided.bills[0] = { ...voided.bills[0], state: 'void', due: 0 };
    const v = await go(voided);
    // listed for as long as its entries stand: whatever they add up to, and once it has left the export
    expect(await mirror.voidWithEntries(db)).toEqual([{ bill_id: 1, number: '1001', case_id: 'C1', entries: 4, derived_minor: 10050 }]);
    const lines = [];
    const said = await importer.run(db, { data: { ...voided, bills: voided.bills.filter((b) => b.id !== 1) }, matterField: 'cf_test_matter', clientField: 'cf_test_client', log: (s) => lines.push(s) });
    expect(said.line).toMatch(/Next: the same command with --apply 1 void bills still have ledger entries \(listed above\)\.$/);
    expect(lines.join('\n')).toMatch(/VOID IN CLIO, 4 entries still in the ledger — bill 1001 \(case C1\): they add 100\.50 to what the case owes/);
    expect(said.report.void_with_entries).toEqual([{ bill_id: 1, number: '1001', case_id: 'C1', entries: 4, derived_minor: 10050 }]);
    expect(v.differing).toEqual([{ bill_id: 1, number: '1001', case_id: 'C1', clio_due_minor: 0, derived_minor: 10050 }]);
    expect((await q("SELECT state, number, attributes FROM billing_invoices WHERE external_id = 'bill:1'"))[0][0]).toEqual({ state: 'void', number: null, attributes: { clio_state: 'void', clio_number: '1001' } });
    expect(await counts()).toEqual(before);
  });

  test('a bill that is refused is listed and nothing of it is written; the others go on', async () => {
    const data = export1();
    const m = await maps();
    m.contactByClient.set('901', [4040]);                                  // a contact that does not exist
    const out = await mirror.run(db, mirror.plan(data, m));
    expect(out.imported).toBe(2);
    expect(out.failed).toEqual([{ bill_id: 1, number: '1001', case_id: 'C1', code: 'BILLING_NOT_FOUND', reason: 'contact 4040 does not exist' }]);
    expect(await counts()).toEqual([2, 1, 3, 5, 1]);
    // refused after its invoice, its charges and a payment were written: taken back whole
    const late = export1();
    late.allocations.push(alloc(105, 1, 5, { date: '2026-02-30' }));                    // a day that does not exist: the writer refuses it, after the rest
    const again = await go({ ...late, bills: [late.bills[0]] });
    expect([again.imported, again.changed, again.failed.map((c) => [c.bill_id, c.code])]).toEqual([0, [], [[1, 'BILLING_INVALID']]]);
    expect((await q("SELECT COUNT(*) AS n FROM billing_invoices WHERE external_id = 'bill:1'"))[0][0].n).toBe(0);
    expect(await counts()).toEqual([2, 1, 3, 5, 1]);
    // a bill that differs from ITSELF and is not stored is refused, not "left as stored"
    const twice = export1();
    twice.lineItems.push(line(11, 1, 7));                                                // one line id, two amounts
    const self = await go({ ...twice, bills: [twice.bills[0]] });
    expect([self.imported, self.changed, self.failed.map((c) => [c.bill_id, c.code])]).toEqual([0, [], [[1, 'BILLING_DIFFERS']]]);
    expect(await counts()).toEqual([2, 1, 3, 5, 1]);
  });

  test('one Clio payment on two bills, and one voided and allocated again, are a row per allocation that names it', async () => {
    const pay = (id) => ({ parent: { id, type: 'Payment' } });
    const data = { bills: [bill(1, { total: 100, due: 39.99 }), bill(2, { total: 50, due: 10 })], lineItems: [line(11, 1, 100), line(21, 2, 50)],
      allocations: [alloc(101, 1, 60, pay(70)), alloc(201, 2, 40, pay(70)),
        alloc(102, 1, 25, { ...pay(71), voided_at: '2026-01-12T10:00:00-05:00' }), alloc(103, 1, 0.01, pay(71))] };
    const out = await go(data);
    expect([out.imported, out.changed, out.failed, out.differing]).toEqual([2, [], [], []]);
    expect((await q('SELECT external_id AS e, state, amount_minor AS a, attributes AS t FROM billing_payments ORDER BY external_id'))[0].map((r) => [r.e, r.state, Number(r.a), r.t.clio_payment_id])).toEqual([
      ['payment:70:101', 'succeeded', 6000, 70], ['payment:70:201', 'succeeded', 4000, 70], ['payment:71:102', 'voided', 2500, 71], ['payment:71:103', 'succeeded', 1, 71]]);
    expect([await due('bill:1'), await due('bill:2')]).toEqual([3999, 1000]);
    expect((await go(data)).wrote).toEqual({ invoice: 0, charges: 0, payments: 0, credits: 0, reversals: 0 });
  });

  test('a stored bill the run does not cover is listed and stays; a number another bill gives up in the same run is taken; one import writes at a time', async () => {
    await go(export1());
    expect(await mirror.storedNotPlanned(db, mirror.plan(export1(), await maps()))).toEqual([]);
    const later = export1();
    later.bills = later.bills.filter((b) => b.id !== 1 && b.id !== 3);                    // two gone from the export; the void one is not owed and not listed
    later.bills[0] = { ...later.bills[0], state: 'draft' };                               // bill 2: back to a draft in Clio
    const planned = mirror.plan(later, await maps());
    expect(await mirror.storedNotPlanned(db, planned)).toEqual([
      { bill_id: 1, number: '1001', case_id: 'C1', reason: 'the bill is not in this export' }, { bill_id: 2, number: '1002', case_id: 'C2', reason: 'the bill is draft in Clio' }]);
    await mirror.run(db, planned);
    expect((await q("SELECT state FROM billing_invoices WHERE external_id IN ('bill:1', 'bill:2')"))[0].map((r) => r.state)).toEqual(['issued', 'issued']);

    // bill 1 takes the number bill 2 holds, and bill 2 a new one: in id order bill 1 meets a duplicate, and is run again after bill 2 let go
    const chain = export1();
    chain.bills[0] = { ...chain.bills[0], number: '1002' };
    chain.bills[1] = { ...chain.bills[1], number: '2002' };
    const moved = await go(chain);
    expect([moved.imported, moved.failed, moved.changed]).toEqual([3, [], []]);
    expect((await q("SELECT number FROM billing_invoices WHERE external_id IN ('bill:1', 'bill:2') ORDER BY invoice_id"))[0].map((r) => r.number)).toEqual(['1002', '2002']);
    // a chain of three: bill 1 takes 2's number, 2 takes 3's, 3 a new one — each is freed one pass later
    const three = export1();
    three.bills[2] = { ...three.bills[2], state: 'awaiting_payment', number: '3003', total: 0, due: 0 };
    three.lineItems = three.lineItems.filter((x) => x.id !== 31);
    three.allocations = three.allocations.filter((a) => a.id !== 301);
    three.bills[0] = { ...three.bills[0], number: '1002' };
    three.bills[1] = { ...three.bills[1], number: '2002' };
    expect((await go(three)).failed).toEqual([]);
    const links = export1();
    links.bills[2] = { ...three.bills[2], number: '4004' };
    links.lineItems = three.lineItems; links.allocations = three.allocations;
    links.bills[0] = { ...links.bills[0], number: '2002' };
    links.bills[1] = { ...links.bills[1], number: '3003' };
    const linked = await go(links);
    expect([linked.imported, linked.failed]).toEqual([3, []]);
    expect((await q("SELECT number FROM billing_invoices WHERE external_id IN ('bill:1', 'bill:2', 'bill:3') ORDER BY invoice_id"))[0].map((r) => r.number)).toEqual(['2002', '3003', '4004']);
    expect((await go(chain)).failed).toEqual([]);                                          // back to 1002 / 2002 for what follows
    // two bills that swap numbers never both fit: both are refused, as ER_DUP_ENTRY, and neither moved
    const swap = export1();
    swap.bills[0] = { ...swap.bills[0], number: '2002' };
    swap.bills[1] = { ...swap.bills[1], number: '1002' };
    const stuck = await go(swap);
    expect([stuck.imported, stuck.failed.map((f) => [f.bill_id, f.code])]).toEqual([1, [[1, 'ER_DUP_ENTRY'], [2, 'ER_DUP_ENTRY']]]);
    expect((await q("SELECT number FROM billing_invoices WHERE external_id IN ('bill:1', 'bill:2') ORDER BY invoice_id"))[0].map((r) => r.number)).toEqual(['1002', '2002']);

    // a second import beside a running one is refused whole, and the first is not disturbed
    const before = await counts();
    const other = await db.getConnection();
    try {
      // the runs before this one let the lock go: another connection takes it at once
      expect(Number((await other.query("SELECT GET_LOCK(CONCAT('billing_clio_import:', DATABASE()), 0) AS got"))[0][0].got)).toBe(1);
      expect(await mirror.run(db, mirror.plan(export1(), await maps())).then(() => 'ran', (err) => err.code)).toBe('CLIO_MIRROR_BUSY');
      const viaScript = await importer.run(db, { data: export1(), matterField: 'cf_test_matter', clientField: 'cf_test_client', apply: true, log: () => {} });
      expect([viaScript.ok, viaScript.line]).toEqual([false, 'NO-GO — another Clio import is writing to this database. Nothing was written by this run. Wait for it and run again.']);
      await other.query("SELECT RELEASE_LOCK(CONCAT('billing_clio_import:', DATABASE()))");
    } finally { other.release(); }
    expect(await counts()).toEqual(before);
    // the lock is let go after a run, also one that met refusals
    expect((await go(swap)).failed.length).toBe(2);
    const free = await db.getConnection();
    try { expect(Number((await free.query("SELECT IS_FREE_LOCK(CONCAT('billing_clio_import:', DATABASE())) AS f"))[0][0].f)).toBe(1); } finally { free.release(); }
  });

  test('the script: CHECK writes nothing and says what would happen; --apply ends on GO, or on NO-GO when a bill was refused; unreadable rows stop it before anything', async () => {
    const lines = [];
    const base = { matterField: 'cf_test_matter', clientField: 'cf_test_client', log: (s) => lines.push(s) };
    const check = await importer.run(db, { ...base, data: export1() });
    expect(check.ok).toBe(true);
    expect(check.line).toBe('GO (CHECK) — 3 bills would be imported or brought up to date, 5 left out, 0 stored and not covered (above); 0 are stored already. Nothing was written. Next: the same command with --apply');
    expect(await counts()).toEqual([0, 0, 0, 0, 0]);
    expect(lines.join('\n')).toMatch(/to import: 3 bills \(1 void\), 3 line items, 5 allocations\n {2}left out: 5 bills; on no bill of this export: 1 line items, 1 allocations\n {4}bill 1004: matter 504 is on 2 cases/);
    expect(lines.join('\n')).toMatch(/not written, on bills that are imported: 2 line items, 1 allocations .*\n {4}bill 1003 \(case C3\) is void in Clio and has 1 allocations there/);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clio-import-'));
    try {
      const data = export1();
      data.bills[1] = { ...data.bills[1], due: 5 };
      const applied = await importer.run(db, { ...base, data, apply: true, reportPath: path.join(tmp, 'r.json') });
      expect([applied.ok, applied.line]).toEqual([true, "GO — 3 of 3 bills are imported and up to date (0 changed in Clio and left as stored, 1 whose balance differs from Clio's, 5 left out, 0 stored and not covered; each is listed above)."]);
      expect(lines.join('\n')).toMatch(/BALANCE DIFFERS — bill 1002 \(case C2\): Clio says 5\.00 due, the ledger derives 0\.00/);
      const report = JSON.parse(fs.readFileSync(path.join(tmp, 'r.json'), 'utf8'));
      expect([report.applied, report.planned, report.imported, report.skipped.length, report.differing.length, report.stored_before, report.not_written, report.stored_not_covered]).toEqual([true, 3, 3, 5, 1, 0, { lines: 2, allocations: 1 }, []]);
      expect((await importer.run(db, { ...base, data: export1() })).line).toMatch(/3 are stored already/);
      // a bill Clio now tells differently is listed; the run is still a GO
      const edited = export1();
      edited.lineItems.find((x) => x.id === 21).total = 55;
      const listed = await importer.run(db, { ...base, data: edited, apply: true });
      expect([listed.ok, listed.line]).toEqual([true, "GO — 2 of 3 bills are imported and up to date (1 changed in Clio and left as stored, 0 whose balance differs from Clio's, 5 left out, 0 stored and not covered; each is listed above)."]);
      // a stored bill that is gone from the export is named, in CHECK and in the report
      const fewer = export1();
      fewer.bills = fewer.bills.filter((b) => b.id !== 1);
      const gone = await importer.run(db, { ...base, data: fewer });
      expect(gone.line).toMatch(/2 bills would be imported or brought up to date, 5 left out, 1 stored and not covered \(above\)/);
      expect(lines.join('\n')).toMatch(/STORED HERE, not covered by this run — bill 1001 \(case C1\): the bill is not in this export\. It stays as stored\.$/m);
      expect(gone.report.stored_not_covered).toEqual([{ bill_id: 1, number: '1001', case_id: 'C1', reason: 'the bill is not in this export' }]);
      const goneApplied = await importer.run(db, { ...base, data: fewer, apply: true });
      expect([goneApplied.ok, goneApplied.line]).toEqual([true, expect.stringMatching(/^GO — 2 of 2 bills .* 1 stored and not covered; each is listed above\)\.$/)]);
      expect(lines.join('\n')).toMatch(/CHANGED IN CLIO, left as stored — bill 1002 \(case C2\): /);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }

    await q('DELETE FROM contacts WHERE contact_id = 9');                  // bill 3's payer is gone… but its link is too: left out, not refused
    expect((await importer.run(db, { ...base, data: export1(), apply: true })).ok).toBe(true);
    await q("INSERT INTO cases (case_id, custom) VALUES ('C9', ?)", [JSON.stringify({ cf_test_matter: '509' })]);
    await q("INSERT INTO contacts (contact_id, contact_fname, contact_lname, custom) VALUES (19, 'T', 'P', ?)", [JSON.stringify({ cf_test_client: '909' })]);
    const clash = export1();
    clash.bills.push(bill(9, { number: '1001' }));                         // a number another stored invoice holds
    const refused = await importer.run(db, { ...base, data: clash, apply: true });
    expect(refused.ok).toBe(false);
    expect(refused.line).toMatch(/^NO-GO — 1 bills were refused and not written .* Run it again; if the same bills are refused, paste the REFUSED lines to Claude\.$/);
    expect(lines.join('\n')).toMatch(/REFUSED, not written — bill 1001 \(case C9\): ER_DUP_ENTRY/);

    const before = await counts();
    const bad = export1();
    bad.lineItems[0].total = 1.005;
    const stopped = await importer.run(db, { ...base, data: bad, apply: true });
    expect([stopped.ok, stopped.line]).toEqual([false, 'NO-GO — line 11 total: 1.005 is finer than a cent. Nothing was written.']);
    expect(await counts()).toEqual(before);
  });
});
