// tests/accountMailScrub.mysql.test.js
//
/**
 * REAL-ENGINE twin of tests/accountMailScrub.test.js (MCP OAuth P1b-1):
 * services/emailIngestService.ingestEmail, run whole against MySQL, leaves no
 * forgotten-password link in ANY column of the tables it writes — whichever
 * way the message is classified (firm-to-firm, the Sent copy of a reset
 * mailed to an outside recovery address, a reply quoting it, an envelope too
 * big for raw_input, a duplicate, an envelope that fails validation).
 *
 * The check does not name columns: it reads every row of email_log,
 * email_ingest_executions and log back and searches the lot, so a column this
 * test never heard of cannot hide a copy.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * The protocol of tests/emailIngestSurrogate.mysql.test.js: ONE throwaway
 * *_test database of its OWN, loaded from ref/database.sql (named time zones
 * loaded on the server — the log triggers CONVERT_TZ), --runInBand:
 *   mysql -uroot -e 'CREATE DATABASE yc_mailscrub_test'
 *   mysql -uroot yc_mailscrub_test < ref/database.sql
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_mailscrub_test npx jest tests/accountMailScrub.mysql.test.js
 *
 * TOKEN is built here; it was never a reset token. Hosts are example.test.
 */
'use strict';

process.env.EMAIL_DOMAINS = 'firm.example.test';

const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[accountMailScrub.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;

const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

maybe('no reset link in what ingest writes (real engine)', () => {
  const mysql = require('mysql2/promise');
  const svc = require('../services/emailIngestService');
  const { REMOVED, WITHHELD } = require('../lib/accountMailScrub');

  const TOKEN = 'Qx7'.repeat(7) + 'K';
  const LINK = `https://app.example.test/reset-password?token=${TOKEN}`;
  const SOURCE = { id: 1, name: 'gmail-firm' };
  const TABLES = ['email_ingest_executions', 'email_log', 'log'];
  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const everything = async () => JSON.stringify(await Promise.all(TABLES.map((t) => q(`SELECT * FROM ${t}`))));

  const mail = (mid, over = {}) => ({
    kind: 'email', source: 'gmail-firm',
    from: { email: 'automations@firm.example.test', name: 'Automations' },
    to: [{ email: 'staff.person@firm.example.test', name: '' }],
    subject: 'Password Reset Request',
    headers: { message_id: mid, all: { 'x-note': [`see ${LINK}`] } },
    text: `Hello,\nClick the link below to reset your password.\n${LINK}\n`,
    html: `<p><a href="${LINK}">${LINK}</a></p>`,
    ...over,
  });

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 4 });
    pool.pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
  });
  afterAll(async () => { if (pool) { for (const t of ['users', 'user_secrets']) await pool.query(`DELETE FROM ${t} WHERE user IN (101, 102)`); await pool.end(); } });
  beforeEach(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    for (const t of [...TABLES, 'email_ingest_rules', 'email_ingest_log_suppressions', 'email_ingest_sources']) await q(`DELETE FROM ${t}`);
    await q("INSERT INTO email_ingest_sources (id, name, api_key, active) VALUES (1, 'gmail-firm', 'test-not-a-key', 1)"); // secret-scan: allow
    for (const t of ['users', 'user_secrets']) await q(`DELETE FROM ${t} WHERE user IN (101, 102)`);
  });
  afterEach(() => jest.restoreAllMocks());

  test('the fixture would be found: a row holding the link fails the search', async () => {
    await q("INSERT INTO email_log (source, message_id, from_email, to_email, subject, body, processed_at) VALUES ('gmail-firm', 'planted', 'a@example.test', 'b@example.test', 's', ?, NOW())", [LINK]);
    expect(await everything()).toContain(TOKEN);
  });

  test('firm to firm (a reset mailed to a staff address the app reads): raw_input and email_log hold no link', async () => {
    const r = await svc.ingestEmail(pool, SOURCE, mail('reset-1@firm.example.test'), null);
    expect(r.status).toBe('skipped_firm_to_firm');
    const all = await everything();
    expect(all).not.toContain(TOKEN);
    const [log] = await q("SELECT body FROM email_log WHERE message_id LIKE '%reset-1@firm.example.test%'");
    expect(log.body).toContain(`reset-password?token=${REMOVED}`);
    const [ex] = await q('SELECT raw_input FROM email_ingest_executions WHERE id = ?', [r.executionId]);
    expect(JSON.stringify(ex.raw_input)).toContain(REMOVED);
  });

  test('the Sent copy of a reset mailed OUTSIDE the firm, a reply quoting it, and one from outside: nothing anywhere', async () => {
    await svc.ingestEmail(pool, SOURCE, mail('reset-2@firm.example.test', { to: [{ email: 'own.address@elsewhere.example.test', name: '' }] }), null);
    await svc.ingestEmail(pool, SOURCE, mail('reply-2@elsewhere.example.test', {
      from: { email: 'own.address@elsewhere.example.test', name: 'A Person' }, subject: 'Re: Password Reset Request',
      text: `is this real?\n\n> ${LINK}\n`, html: undefined,
    }), '203.0.113.9');
    // a bounce that pastes the RAW original under its notice: quoted-printable, a soft break in the link
    await svc.ingestEmail(pool, SOURCE, mail('bounce-2@elsewhere.example.test', {
      from: { email: 'mailer-daemon@elsewhere.example.test', name: '' }, to: [{ email: 'automations@firm.example.test', name: '' }], subject: 'failure notice',
      text: `Hi. This is the mail program. I could not deliver your message.\n\n--- Below this line is a copy of the message.\n\n<p><a href=3D"https://app.example.test/reset-password?=\r\ntoken=3D${TOKEN}">https://app.example.test/reset-password?=\r\ntoken=3D${TOKEN.slice(0, 12)}=\r\n${TOKEN.slice(12)}</a></p>\n`, html: undefined,
    }), null);
    const all = await everything();
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(TOKEN.slice(12));
    expect(all).toContain(REMOVED);
    expect((await q('SELECT COUNT(*) AS n FROM email_ingest_executions'))[0].n).toBe(3);
    // the activity log was written (not only the two forensic tables): its copy is the one ordinary reads reach
    const logs = await q('SELECT log_data, log_message FROM log');
    expect(logs.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(logs)).toContain(REMOVED);
  });

  test('too big for raw_input (cut to a preview), sent again (the duplicate path), and an envelope that fails validation', async () => {
    const big = mail('reset-3@firm.example.test', { text: `${LINK}\n` + 'pad '.repeat(8000) + `\n${LINK}` });
    expect(JSON.stringify(big).length).toBeGreaterThan(svc.RAW_INPUT_LIMIT);
    const a = await svc.ingestEmail(pool, SOURCE, big, null);
    const b = await svc.ingestEmail(pool, SOURCE, big, null);
    expect(b.status).toBe('duplicate');
    const [ex] = await q('SELECT raw_input FROM email_ingest_executions WHERE id = ?', [a.executionId]);
    expect(ex.raw_input._truncated).toBe(true);
    const bad = await svc.ingestEmail(pool, SOURCE, { kind: 'email', text: `no sender ${LINK}`, note: LINK }, null);
    expect(bad.status).toBe('validation_failed');
    // a caller's own snapshot is scrubbed too
    await svc.ingestEmail(pool, SOURCE, mail('reset-4@firm.example.test'), null, { caller: `kept ${LINK}` });
    const all = await everything();
    expect(all).not.toContain(TOKEN);
    expect(all).toContain(`kept https://app.example.test/reset-password?token=${REMOVED}`);
    // the caller's object is not changed: the worker and the route keep what they passed
    expect(big.text.startsWith(LINK)).toBe(true);
  });

  // The second layer: a code that is LIVE in user_secrets (the real column, the real NOW() comparison) and
  // arrives in a shape the pattern does not follow is not stored; the same shape of an EXPIRED code is.
  test('a live code in a shape the pattern does not follow: the text is not stored — an expired one is not judged', async () => {
    const mk = (seed) => Array.from({ length: 22 }, (_, i) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'[(i * 7 + seed) % 62]).join('');
    const LIVE = mk(3); const EXPIRED = mk(40);                 // built here; never reset tokens
    const person = async (id, token, when) => {
      await q(`INSERT INTO users (user, username, user_name, user_fname, user_lname, user_initials, user_auth, ringcentral)
       VALUES (?, ?, ?, 'T', 'Est', 'TE', 'authorized', 0)`, [id, `scrub${id}`, `scrub${id}`]);
      await q(`INSERT INTO user_secrets (user, reset_token, reset_expires) VALUES (?, ?, ${when})`, [id, token]);
    };
    await person(101, LIVE, 'DATE_ADD(NOW(), INTERVAL 30 MINUTE)');
    await person(102, EXPIRED, 'DATE_SUB(NOW(), INTERVAL 1 MINUTE)');
    const shaped = (t) => `--- a copy of the message, as the mail program shows it:<br>\nreset-password?token=3D${t.slice(0, 6)}=<br>\n${t.slice(6)}<br>\n`;
    const bounce = (mid, t) => mail(mid, {
      from: { email: 'mailer-daemon@elsewhere.example.test', name: '' }, to: [{ email: 'automations@firm.example.test', name: '' }], subject: 'failure notice',
      text: shaped(t), html: `<div>${t.slice(0, 9)}</div><div>${t.slice(9)}</div>`, headers: { message_id: mid, all: { 'x-note': [`code ${t.slice(0, 11)} ${t.slice(11)}`] } },
    });
    await svc.ingestEmail(pool, SOURCE, bounce('bounce-5@elsewhere.example.test', LIVE), null, { caller: `also ${LIVE}` });
    let all = await everything();
    for (const piece of [LIVE, LIVE.slice(0, 6), LIVE.slice(6), LIVE.slice(9), LIVE.slice(11)]) expect([piece, all.includes(piece)]).toEqual([piece, false]);
    expect(all).toContain(WITHHELD);
    expect(all).toContain('failure notice');                      // the row is there; only the text that carried the code is not
    await svc.ingestEmail(pool, SOURCE, bounce('bounce-6@elsewhere.example.test', EXPIRED), null);
    all = await everything();
    expect(all).toContain(EXPIRED.slice(9));                      // not live: nothing to protect, the message is kept as the pattern left it
    expect(all).not.toContain(LIVE.slice(6));
    // once the live code is used or replaced, the same message is stored like any other
    await q('UPDATE user_secrets SET reset_token = NULL, reset_expires = NULL WHERE user = 101');
    await svc.ingestEmail(pool, SOURCE, bounce('bounce-7@elsewhere.example.test', LIVE), null);
    expect(await everything()).toContain(LIVE.slice(9));
  });
});
