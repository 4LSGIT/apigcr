// tests/contactNameLookup.mysql.test.js
//
/**
 * The same-name hint — contactService.findContactsByName and its route
 * GET /api/contact-lookup/by-name (routes/api.contactLookup.js) — on REAL
 * MySQL: real handler, real pool, production sql_mode.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_name_lookup_test npx jest tests/contactNameLookup.mysql.test.js --runInBand
 * The database name must end in _test; this suite DROPS and recreates
 * contacts, cases and case_relate in it, cloned from ref/database.sql (FK
 * constraints and the json-derived VIRTUAL cf_* columns left out — neither
 * bears on a name lookup, and MariaDB can't parse the latter).
 *
 * WHAT IS LOCKED
 *   - EQUALITY ON FIRST + LAST: a middle name is ignored ("Michael J Walker"
 *     is Michael / Walker); Michaela and Walkerson are not matches; case does
 *     not matter; a whole-name match counts too.
 *   - A SUFFIX is tried with and without ("John Smith Jr" finds lname
 *     "Smith Jr" and "Smith").
 *   - PERSONS ONLY: an org with the same name is not listed.
 *   - CASES: only Primary / Secondary relations count; the latest case is the
 *     newest relation; contacts with a case list first, then newest.
 *   - A one-word name matches nothing; limit clamps to 1..25 (0 / junk → 10).
 *   - The route: 400 on a blank name, { status, matches } otherwise, and the
 *     phone/email lookup beside it keeps its 400 without phone or email.
 */
'use strict';

const http = require('http');
const express = require('express');
const mysql = require('mysql2/promise');

jest.mock('../lib/auth.jwtOrApiKey', () => (req, _res, next) => { req.auth = { type: 'jwt', userId: 6 }; next(); });

const { schemaFor } = require('./helpers/commsArchiveSchema');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[contactNameLookup.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['contacts', 'cases', 'case_relate'];

/** ref/database.sql's CREATE blocks without the json_value VIRTUAL columns. */
function creates() {
  const { creates: cs, alters } = schemaFor(TABLES);
  const stripped = cs.map((s) => s.split('\n')
    .filter((l) => !/ GENERATED ALWAYS AS \(/.test(l))
    .join('\n')
    .replace(/,(\s*\n\) ENGINE=)/, '$1'));
  return [...stripped, ...alters];
}

function call(app, urlPath) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(app).listen(0, () => {
      http.get({ port: srv.address().port, path: urlPath }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => { srv.close(); resolve({ status: res.statusCode, body: data ? JSON.parse(data) : {} }); });
      }).on('error', (e) => { srv.close(); reject(e); });
    });
  });
}

d('findContactsByName + GET /api/contact-lookup/by-name (real MySQL)', () => {
  let pool;
  let app;
  let contactService;

  const person = (id, fname, mname, lname, extra = {}) => ({
    contact_id: id, contact_kind: 'person', contact_type: 'person',
    contact_name: [fname, mname, lname].filter(Boolean).join(' '),
    contact_fname: fname, contact_mname: mname || '', contact_lname: lname, ...extra,
  });
  const ROWS = [
    person(2835, 'Michael', '', 'Walker', { contact_email: 'lead@example.test' }),           // lead, no case
    person(4356, 'Michael', '', 'Walker', { contact_type: 'Client', contact_phone: '8105550000' }),
    person(5000, 'Michael', 'J', 'Walker'),                                                  // middle name
    person(5001, 'Michaela', '', 'Walker'),
    person(5002, 'Michael', '', 'Walkerson'),
    { ...person(5003, 'Michael', '', 'Walker'), contact_kind: 'org' },
    person(5004, 'John', '', 'Smith Jr'),
    person(5005, 'John', '', 'Smith'),
    // whole-name only: fname/lname stored oddly (an import put it all in fname)
    { ...person(5006, 'Ann Marie Lee', '', ''), contact_name: 'Ann Lee' },
    person(5007, 'Bystander', '', 'Only'),
    person(6000, 'Michael', '', 'Walker'),   // newest, but no case → after the cased ones
  ];

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 4, timezone: 'Z' });
    pool.on('connection', (conn) => conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    await pool.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await pool.query(`DROP TABLE IF EXISTS \`${t}\``);
    for (const s of creates()) await pool.query(s);

    for (const r of ROWS) {
      const cols = Object.keys(r);
      await pool.query(`INSERT INTO contacts (${cols.map((c) => `\`${c}\``).join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
        cols.map((c) => r[c]));
    }
    const kase = (id, type, subtype, status, opened) => pool.query(
      'INSERT INTO cases (case_id, case_type, case_subtype, case_status, case_open_date) VALUES (?,?,?,?,?)',
      [id, type, subtype, status, opened]);
    await kase('OLD7', 'Bankruptcy', 'Chapter 7', 'Closed', '2023-01-05');
    await kase('NEW13', 'Bankruptcy', 'Chapter 13', 'Lead', '2026-12-10');
    await kase('CIV1', 'Civil Litigation', '', 'Open', '2025-06-01');   // no subtype is '' (NOT NULL), surfaced as null
    await kase('BYS1', 'Bankruptcy', 'Chapter 7', 'Open', '2025-01-01');
    const rel = (caseId, contactId, type) => pool.query(
      'INSERT INTO case_relate (case_relate_case_id, case_relate_client_id, case_relate_type) VALUES (?,?,?)',
      [caseId, contactId, type]);
    await rel('NEW13', 4356, 'Primary');
    await rel('OLD7', 5000, 'Primary');     // older relation …
    await rel('CIV1', 5000, 'Secondary');   // … newer one is "latest"
    await rel('BYS1', 5007, 'Bystander');
    await rel('BYS1', 2835, 'Other');

    contactService = require('../services/contactService');
    app = express();
    app.use((req, _res, next) => { req.db = pool; next(); });
    app.use(require('../routes/api.contactLookup'));
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await pool.query(`DROP TABLE IF EXISTS \`${t}\``);
    await pool.end();
  });

  const ids = (rows) => rows.map((r) => r.contact_id);

  test('first + last equality: middle name ignored, prefixes and orgs out, cased contacts first', async () => {
    const rows = await contactService.findContactsByName(pool, 'Michael Walker');
    expect(ids(rows)).toEqual([5000, 4356, 6000, 2835]);
    expect(await contactService.findContactsByName(pool, '  michael   WALKER ')).toHaveLength(4);
    expect(ids(await contactService.findContactsByName(pool, 'Michael J Walker'))).toEqual([5000, 4356, 6000, 2835]);
  });

  test('each match carries its cases: Primary/Secondary only, latest = newest relation', async () => {
    const byId = Object.fromEntries((await contactService.findContactsByName(pool, 'Michael Walker')).map((r) => [r.contact_id, r]));
    expect(byId[4356]).toMatchObject({
      contact_name: 'Michael Walker', contact_type: 'Client', contact_phone: '8105550000', case_count: 1,
      latest_case: { case_id: 'NEW13', case_type: 'Bankruptcy', case_subtype: 'Chapter 13', case_status: 'Lead', case_open_date: '2026-12-10' },
    });
    expect(byId[5000]).toMatchObject({ case_count: 2, latest_case: { case_id: 'CIV1', case_subtype: null, case_open_date: '2025-06-01' } });
    expect(byId[2835]).toMatchObject({ case_count: 0, latest_case: null, contact_email: 'lead@example.test', contact_phone: null });
    const bys = await contactService.findContactsByName(pool, 'Bystander Only');
    expect(bys).toEqual([expect.objectContaining({ contact_id: 5007, case_count: 0, latest_case: null })]);
  });

  test('a suffix is tried with and without; a whole-name match counts', async () => {
    expect(ids(await contactService.findContactsByName(pool, 'John Smith Jr')).sort()).toEqual([5004, 5005]);
    expect(ids(await contactService.findContactsByName(pool, 'John Smith'))).toEqual([5005]);
    expect(ids(await contactService.findContactsByName(pool, 'Ann Lee'))).toEqual([5006]);
  });

  test('one word, blank or no match → []; limit clamps', async () => {
    expect(await contactService.findContactsByName(pool, 'Michael')).toEqual([]);
    expect(await contactService.findContactsByName(pool, '')).toEqual([]);
    expect(await contactService.findContactsByName(pool, null)).toEqual([]);
    expect(await contactService.findContactsByName(pool, 'Nobody Here')).toEqual([]);
    expect(await contactService.findContactsByName(pool, 'Michael Walker', { limit: 1 })).toHaveLength(1);
    expect(await contactService.findContactsByName(pool, 'Michael Walker', { limit: 'x' })).toHaveLength(4);
    expect(await contactService.findContactsByName(pool, 'Michael Walker', { limit: 0 })).toHaveLength(4);    // 0 / junk → the default 10
    expect(await contactService.findContactsByName(pool, 'Michael Walker', { limit: -5 })).toHaveLength(1);   // floor 1
  });

  test('route: 200 { status, matches }; 400 on a blank name; the phone/email lookup is unchanged', async () => {
    const ok = await call(app, '/api/contact-lookup/by-name?name=Michael%20Walker&limit=2');
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('success');
    expect(ids(ok.body.matches)).toEqual([5000, 4356]);
    expect((await call(app, '/api/contact-lookup/by-name?name=%20')).status).toBe(400);
    expect((await call(app, '/api/contact-lookup/by-name')).status).toBe(400);
    const none = await call(app, '/api/contact-lookup/by-name?name=Michael');
    expect(none).toEqual({ status: 200, body: { status: 'success', matches: [] } });
    expect((await call(app, '/api/contact-lookup')).status).toBe(400);
  });
});
