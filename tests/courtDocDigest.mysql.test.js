/**
 * tests/courtDocDigest.mysql.test.js
 *
 * services/courtDocDigestService.js on a real engine: its live-mode statement
 * (SQL.live) against court_doc_files as the migration creates it
 * (ref/migrations/2026-12-24_court_docs_tables.sql, read through
 * scripts/courtDocsS2Tables.js). tests/courtDocDigestService.test.js answers
 * the same statement from a JS fake, which proves the rendering and nothing
 * about the SQL: the 24-hour window on a DATETIME, the four statuses, and that
 * filed_at comes back as a Date the service's own window check reads.
 *
 * The sweep, the mailer and the reviewer lookup are fakes; no network.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_courtdigest_test \
 *     npx jest tests/courtDocDigest.mysql.test.js --runInBand
 * Refuses port 3306 (production through the proxy) and any database whose
 * name does not end in _test. It builds the two court-docs tables and drops
 * them first — the same two tests/courtDocFiling.mysql.test.js builds, so the
 * two twins are not pointed at one database in one parallel run. All data is
 * made up.
 */

'use strict';

const mysql = require('mysql2/promise');

const svc = require('../services/courtDocDigestService');
const { createTableSql, TABLES } = require('../scripts/courtDocsS2Tables');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[courtDocDigest.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;

const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const NOW = new Date('2026-12-24T15:00:00Z');
const DOCKET = '/Law/Cases/Roe - 99-40786/Docket - Roe - 99-40786';

d('the court documents review email on a real engine', () => {
  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  let n = 0;
  const add = (status, more = {}) => {
    n++;
    const r = { inbox_external_id: `id:F${n}`, original_name: `file-${n}.pdf`, status, reason: null, detail: null, docket_key: null, filed_name: null, to_path: null, filed_at: null, last_seen_at: null, ...more };
    return q(
      'INSERT INTO court_doc_files (inbox_external_id, original_name, status, reason, detail, docket_key, filed_name, to_path, filed_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [r.inbox_external_id, r.original_name, r.status, r.reason, r.detail, r.docket_key, r.filed_name, r.to_path, r.filed_at, r.last_seen_at],
    );
  };
  const sweep = jest.fn();
  const deps = {
    sweep,
    emailService: { sendEmail: jest.fn(async () => ({ ok: true })) },
    settings: { getSetting: async (_db, k) => ({ court_docs_reviewer: '7', court_docs_inbox_path: '/To Sort', court_docs_filing_enabled: '1' }[k] ?? null) },
    lookupUser: async (_db, id) => ({ user_id: id, email: 'pat@firm.example.test' }),
    fromAddress: () => 'auto@firm.example.test',
  };

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 2, timezone: 'Z' });
    pool.on('connection', (conn) => conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    for (const t of TABLES) await pool.query(`DROP TABLE IF EXISTS \`${t}\``);
    const create = createTableSql();
    for (const t of TABLES) await pool.query(create[t]);
  }, 30000);

  beforeEach(async () => {
    n = 0;
    sweep.mockClear();
    deps.emailService.sendEmail.mockClear();
    for (const t of TABLES) await pool.query(`DELETE FROM \`${t}\``);
  });

  afterAll(async () => { if (pool) await pool.end(); });

  test('the statement returns the window\'s filings and everything waiting; DATETIME comes back as a Date', async () => {
    await add('filed', { filed_at: '2026-12-24 14:00:00' });                 // 1: in
    await add('filed', { filed_at: '2026-12-23 15:01:00' });                 // 2: 23 h 59 min ago — in
    await add('filed', { filed_at: '2026-12-23 14:59:00' });                 // 3: 24 h 1 min ago — out
    await add('filed', { filed_at: '2026-12-24 15:00:00' });                 // 4: now — in
    await add('filed', { filed_at: '2026-12-24 15:00:01' });                 // 5: after now — out
    await add('filed', { filed_at: null });                                  // 6: no time — out
    await add('duplicate', { last_seen_at: '2026-12-24 09:00:00' });         // 7: in (a duplicate's moment is last_seen_at)
    await add('duplicate', { last_seen_at: '2026-12-23 14:59:00' });         // 8: out (24 h 1 min ago)
    await add('review', { reason: 'no_case', filed_at: null });              // 9: in, any age
    await add('review', { reason: 'no_stamp', filed_at: '2025-01-01 00:00:00' });   // 10: in, any age
    await add('moving', { to_path: `${DOCKET}/x.pdf` });                     // 11: in
    await add('error', { reason: 'x' });                                     // 12: out

    const [rows] = await pool.query(svc.SQL.live, [svc.utcSql(NOW.getTime() - svc.WINDOW_MS), svc.utcSql(NOW), svc.utcSql(NOW.getTime() - svc.WINDOW_MS), svc.utcSql(NOW)]);
    expect(rows.map((r) => r.original_name)).toEqual(['file-1.pdf', 'file-2.pdf', 'file-4.pdf', 'file-7.pdf', 'file-9.pdf', 'file-10.pdf', 'file-11.pdf']);
    expect(rows[0].filed_at).toBeInstanceOf(Date);
    expect(rows[0].filed_at.toISOString()).toBe('2026-12-24T14:00:00.000Z');
    expect(rows[1].filed_at.toISOString()).toBe('2026-12-23T15:01:00.000Z');
    expect(Object.keys(rows[0]).sort()).toEqual(['detail', 'docket_key', 'filed_at', 'filed_name', 'id', 'last_seen_at', 'original_name', 'reason', 'status', 'to_path']);
  });

  test('exactly 24 hours ago: the statement returns it, the service leaves it out', async () => {
    await add('filed', { filed_at: '2026-12-23 15:00:00' });
    const [rows] = await pool.query(svc.SQL.live, [svc.utcSql(NOW.getTime() - svc.WINDOW_MS), svc.utcSql(NOW), svc.utcSql(NOW.getTime() - svc.WINDOW_MS), svc.utcSql(NOW)]);
    expect(rows).toHaveLength(1);
    const out = await svc.build(pool, { now: NOW }, deps);
    expect(out.counts.filed).toBe(0);
    expect(out.empty).toBe(true);
  });

  test('build and send from the real rows: the sections, the counts, one mail, no sweep', async () => {
    await add('filed', { filed_at: '2026-12-24 14:00:00', docket_key: '99-40786#54', filed_name: '99-40786 - 054 - Notice of Hearing.pdf', to_path: `${DOCKET}/99-40786 - 054 - Notice of Hearing.pdf` });
    await add('filed', { filed_at: '2026-12-23 14:59:00', docket_key: '99-40786#50' });
    await add('duplicate', { last_seen_at: '2026-12-24 09:00:00', reason: 'already_filed', docket_key: '99-40786#54' });
    await add('review', { reason: 'no_case_folder', docket_key: '99-40787#3' });
    await add('review', { reason: 'no_notice', docket_key: '99-40786#56', detail: 'no notice matched' });
    await add('moving', { docket_key: '99-40786#57' });
    await add('review', { reason: 'empty_file' });
    await add('review', { reason: 'no_stamp', original_name: '<b>odd</b> & co.pdf' });

    const out = await svc.build(pool, { now: NOW }, deps);
    expect(out.mode).toBe('live');
    expect(out.subject).toBe('Court documents — 5 to review, 1 filed');
    expect(out.counts).toEqual({ review: 5, escalate: 1, other: 2, empty: 1, noStamp: 1, filed: 1, duplicate: 1 });
    expect(out.text).toBe([
      '1 document was filed in the last 24 hours.',
      '',
      'NEEDS A PERSON — NO CASE OR NO CASE FOLDER',
      'A case or a case folder is never created automatically. Once it exists, the sweep files these by itself.',
      '- file-4.pdf — 99-40787#3',
      '    The case has no folder on record.',
      '',
      'NEEDS A PERSON — OTHER',
      '',
      'no_notice: No notice of electronic filing has been matched to it yet, so it has no title. This is retried automatically.',
      '- file-5.pdf — 99-40786#56',
      '    no notice matched',
      '',
      'moving: A move was started and has not been confirmed yet. The next sweep settles it.',
      '- file-6.pdf — 99-40786#57',
      '',
      'EMPTY DOWNLOADS',
      'These files hold nothing. Download these again.',
      '- file-7.pdf — no docket number read',
      '',
      'NO COURT STAMP',
      '1 file has no court filing stamp, so the sweep cannot tell what it is.',
      '- <b>odd</b> & co.pdf',
      '',
      'FILED',
      '- file-1.pdf — 99-40786#54',
      '    named 99-40786 - 054 - Notice of Hearing.pdf — in Roe - 99-40786 / Docket - Roe - 99-40786',
      '- file-3.pdf — 99-40786#54',
      '    already filed — moved to Already filed',
    ].join('\n'));
    expect(out.html).toContain('&lt;b&gt;odd&lt;/b&gt; &amp; co.pdf');
    expect(out.html).not.toContain('<b>');

    const sent = await svc.send(pool, { now: NOW }, deps);
    expect(sent).toEqual({ ok: true, sent: true, to: 7, counts: out.counts, mode: 'live' });
    expect(deps.emailService.sendEmail).toHaveBeenCalledTimes(1);
    expect(deps.emailService.sendEmail.mock.calls[0][1]).toMatchObject({ to: 'pat@firm.example.test', subject: out.subject });
    expect(sweep).not.toHaveBeenCalled();
  });
});
