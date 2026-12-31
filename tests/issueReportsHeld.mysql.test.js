// tests/issueReportsHeld.mysql.test.js
//
// GET /api/issue-reports on a REAL MySQL 8.4: the `never_emailed` count
// (routes/api.issueReports.js). A report whose notice is HELD for the
// operator's open hours keeps emailed_at NULL and an email_error that begins
// "held:" — it did not fail, and the count of failures must leave it out. The
// predicate is SQL over a nullable column (NULL NOT LIKE … is NULL, not
// true), so it is proven on the engine: a mocked database returns whatever
// count the test wrote.
//
// ITS OWN TABLE: it drops and builds issue_reports (from ref/database.sql) in
// the database the URL names, and no other table. Changes no server global.
//
//   YC_TEN_E1_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_ten_e1_test \
//     npx jest --runTestsByPath tests/issueReportsHeld.mysql.test.js
//
// Unset, or refused by tests/helpers/twinUrl.js, the suite is skipped and
// nothing connects. Only `//` comments in this file.
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { checkTwinUrl } = require('./helpers/twinUrl');

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_TEN_E1_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEN_E1_MYSQL_URL) {
  console.warn(`[issueReportsHeld.mysql] YC_TEN_E1_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;

jest.mock('../startup/db', () => ({ query: async () => { throw new Error('the wired pool is not used here'); } }));
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({})) }));
jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => { req.auth = { type: 'jwt', userId: 6, username: 'sam.super', roles: ['staff', 'su'] }; next(); });

const express = require('express');

function ddlFor(table) {
  const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
  const create = new RegExp('^CREATE TABLE `' + table + '` \\([\\s\\S]*?^\\) ENGINE=[^;]*;', 'm').exec(dump);
  if (!create) throw new Error(`ref/database.sql has no table ${table}`);
  const after = (title) => {
    const at = dump.indexOf(`-- ${title} for table \`${table}\`\n`);
    if (at < 0) return null;
    const m = /^ALTER TABLE [\s\S]*?;$/m.exec(dump.slice(at));
    return m ? m[0] : null;
  };
  return [create[0], after('Indexes'), after('AUTO_INCREMENT')].filter(Boolean);
}

d('GET /api/issue-reports on a real MySQL — a held notice is not a failed one', () => {
  let pool; let server; let base;
  const q = async (sql, params) => (await pool.query(sql, params))[0];
  const row = (over) => q('INSERT INTO issue_reports (user_id, user_name, kind, note, emailed_at, email_error, resolved_at) VALUES (5, ?, ?, ?, ?, ?, ?)',
    ['Shoshana', over.kind || 'problem', over.note, over.emailed_at || null, over.email_error === undefined ? null : over.email_error, over.resolved_at || null]);
  const list = async (qs = '') => { const r = await fetch(`${base}/api/issue-reports${qs}`); return { status: r.status, body: await r.json() }; };

  beforeAll(async () => {
    const admin = await mysql.createConnection({ ...TWIN.config, database: undefined });
    try { await admin.query(`CREATE DATABASE IF NOT EXISTS \`${TWIN.config.database}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`); } finally { await admin.end(); }
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 4, timezone: 'Z' });
    await q('DROP TABLE IF EXISTS issue_reports');
    for (const sql of ddlFor('issue_reports')) await q(sql);
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.db = pool; next(); });
    app.use(require('../routes/api.issueReports'));
    await new Promise((done) => { server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); }); });
  }, 60000);

  afterAll(async () => {
    if (server) await new Promise((done) => server.close(done));
    if (pool) { await q('DROP TABLE IF EXISTS issue_reports').catch(() => {}); await pool.end(); }
  }, 60000);

  test('an empty table: the count is 0, not null', async () => {
    const got = await list();
    expect(got.status).toBe(200);
    expect(got.body.counts.never_emailed).toBe(0);
  });

  test('never_emailed counts a report with no stamp and no note, and one with a failure note; never a held one, never a sent one', async () => {
    await row({ note: 'sent', emailed_at: '2026-12-30 10:00:00' });
    await row({ note: 'failed, with the reason', email_error: 'the notice to the platform operator could not be sent' });
    await row({ note: 'failed before any note was written', email_error: null });
    await row({ note: 'held, another tenant', email_error: 'held: the notice goes out when the operator reopens' });
    await row({ note: 'held, the operator\'s own', email_error: 'held: closed for the day; it goes at 2026-07-16T13:00:00.000Z' });
    await row({ note: 'a failure whose text only CONTAINS the word', email_error: 'the relay said: message held: for review' });
    await row({ note: 'a failure that begins with a longer word', email_error: 'held back by the provider' });
    await row({ note: 'held and resolved', email_error: 'held: the notice goes out when the operator reopens', resolved_at: '2026-12-31 09:00:00' });
    const got = await list('?status=all');
    expect(got.status).toBe(200);
    expect(got.body.total).toBe(8);
    expect(got.body.counts.never_emailed).toBe(4);
    expect(got.body.counts.open_total).toBe(7);
    // the rows still carry the note the page reads the held mark from
    const held = got.body.rows.filter((r) => r.emailed_at == null && /^held:/.test(r.email_error || '')).map((r) => r.note).sort();
    expect(held).toEqual(['held and resolved', 'held, another tenant', 'held, the operator\'s own']);
  });

  test('the count is of the whole table, whatever the list is filtered to', async () => {
    const got = await list('?status=resolved');
    expect(got.body.total).toBe(1);
    expect(got.body.counts.never_emailed).toBe(4);
  });
});
