// tests/mcpDevWarn.mysql.test.js
//
/**
 * MCP OAuth P1c-3b on REAL MySQL — the email a week before a connection's
 * developer level runs out: which rows are due (services/mcpOauthTokens.js
 * devExpiring), the claim and its release (claimDevWarning,
 * releaseDevWarning), and the daily step that ties them to the mail
 * (services/mcpOauthSweep.js warnDevExpiry → services/mcpOauthNotice.js
 * sendDevExpiryWarning).
 *
 * ── GATED ON YC_P1C3B_MYSQL_URL — SKIPPED OTHERWISE ─────────────────────────
 *   YC_P1C3B_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_p1c3b_test npx jest tests/mcpDevWarn.mysql.test.js --runInBand
 * A scratch server only: the URL needs an explicit port that is not 3306 (on a
 * dev machine 3306 is production) and a database matching /^[a-z0-9_]+_test$/
 * (tests/helpers/twinUrl.js), or the suite is skipped with nothing connected.
 * Give it its OWN database: it DROPS and recreates the six mcp_* tables and
 * users. It makes no account, takes no server-wide lock, changes no global.
 *
 * THE MAIL SERVICE is the one stand-in (services/emailService.sendEmail):
 * nothing is sent anywhere. Everything else is the real code on the engine.
 *
 * THE CLOCK is MySQL's. The window's edges run on a pool of ONE connection
 * whose session `timestamp` the test sets, so "exactly seven days" is an
 * exact second and nothing waits. The two-runs-at-once tests use two pools
 * and the server's own clock, with dates well inside the window.
 *
 * WHAT IS LOCKED (what a scripted pool cannot prove)
 *   - the window, to the second, on DATETIME values as the engine compares
 *     them: due from one second before the end back to exactly 7 days before;
 *   - what is never due: a removed level, one already warned for this date,
 *     an ended connection, a person who may not hold the level or is
 *     disabled, a connection from before a log-everyone-out, another level;
 *   - the mark: set by the claim BEFORE the mail, kept only when the mail was
 *     handed over, given back when it was not — and a tick in between is
 *     never undone by a late release (the date is compared as MySQL's text);
 *   - a re-tick clears the mark, so the new date is warned of in its turn;
 *   - two runs at once: each level is claimed by exactly one, mailed once.
 *
 * Every person, app and address here is made up (example.test).
 */
'use strict';

jest.setTimeout(60000);

const crypto = require('crypto');
const mysql = require('mysql2/promise');
const { checkTwinUrl } = require('./helpers/twinUrl');
const M = require('../scripts/mcpOauthP1a1Migrate');

// The one stand-in: the mail service. `mockSend` is what each test scripts.
let mockSend = async () => ({ ok: true });
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn((...a) => mockSend(...a)) }));

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_P1C3B_MYSQL_URL);
if (!TWIN.ok && process.env.YC_P1C3B_MYSQL_URL) {
  console.warn(`[mcpDevWarn.mysql] YC_P1C3B_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const LIVE_MODE = 'NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

const APP = 'app.example.test';
const CLIENT = 'https://ai.example.test/oauth/client.json';
const CB = 'https://ai.example.test/callback';
const DAY = 86400;
const T0 = 1900000000;                                          // a made-up second; the frozen pool's statements run "then"
const utc = (s) => new Date(s * 1000).toISOString().slice(0, 19).replace('T', ' ');

d('the week-before email of the developer level, on real MySQL', () => {
  let conn;                       // root on the scratch database: fixtures, reading rows back
  let pool;                       // one run of the job
  let pool2;                      // a second run, as another instance would make it
  let frozen;                     // ONE connection whose clock the test sets
  let T; let S; let levels; let email;
  let clientRow; let errors;
  const savedVer = process.env.JWT_VERSION;
  const q = async (sql, p) => (await conn.query(sql, p))[0];
  const dropAll = async () => {
    for (const t of M.TABLES.slice().reverse()) await q(`DROP TABLE IF EXISTS \`${t}\``);
    await q('DROP TABLE IF EXISTS users');
  };
  const at = (s) => frozen.query('SET SESSION timestamp = ?', [s]);

  beforeAll(async () => {
    delete process.env.JWT_VERSION;
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await q(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00'`);
    await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
    await dropAll();
    for (const { sql } of M.plan()) await q(sql);
    // the columns the connector reads, typed as production's (ref/database.sql)
    await q(`CREATE TABLE users (
      user tinyint NOT NULL PRIMARY KEY, username varchar(50) NOT NULL, user_type tinyint(1) NOT NULL DEFAULT '1', user_auth varchar(20) NOT NULL,
      email varchar(50) DEFAULT NULL,
      roles set('it','admin','staff','attorney','automation','form_dev','su') NOT NULL DEFAULT '',
      password_version int unsigned NOT NULL DEFAULT 0)`);
    const mk = (n) => {
      const p = mysql.createPool({ ...TWIN.config, connectionLimit: n, timezone: 'Z' });
      p.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00', innodb_lock_wait_timeout = 10`));
      return p;
    };
    pool = mk(4); pool2 = mk(4); frozen = mk(1);
    T = require('../services/mcpOauthTokens');
    S = require('../services/mcpOauthSweep');
    levels = require('../lib/mcpLevels');
    email = require('../services/emailService');
  });
  afterAll(async () => {
    if (savedVer === undefined) delete process.env.JWT_VERSION; else process.env.JWT_VERSION = savedVer;
    for (const p of [frozen, pool2, pool]) if (p) await p.end().catch(() => {});
    if (conn) { await dropAll().catch(() => {}); await conn.end(); }
  });
  beforeEach(async () => {
    delete process.env.JWT_VERSION;
    errors = [];
    jest.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a.map(String).join(' ')); });
    mockSend = async () => ({ ok: true });
    email.sendEmail.mockClear();
    for (const t of ['mcp_tokens', 'mcp_grant_levels', 'mcp_grants', 'mcp_auth_requests', 'mcp_clients', 'users']) await q(`DELETE FROM ${t}`);
    await q(`INSERT INTO users (user, username, user_auth, email, roles) VALUES
      (6, 'root.person', 'authorized', 'root.person@outside.example.test', 'it,admin,staff,su'),
      (7, 'staff.person', 'authorized', 'staff.person@outside.example.test', 'staff'),
      (9, 'other.root', 'authorized', 'other.root@outside.example.test', 'staff,su')`);
    const r = await q("INSERT INTO mcp_clients (client_id, client_name, redirect_uris, fetched_at) VALUES (?, 'Example AI', ?, UTC_TIMESTAMP())", [CLIENT, JSON.stringify([CB])]);
    clientRow = r.insertId;
    await at(T0);
    expect(levels.isShipped('dev')).toBe(true);                   // the code as it stands
  });
  afterEach(async () => { jest.restoreAllMocks(); await frozen.query('SET SESSION timestamp = DEFAULT'); });

  let seq = 0;
  /** A connection of `userId` (rows written directly) with a developer row ending at `expires` — a SQL expression or a second. */
  async function held(userId, expires, over = {}) {
    seq += 1;
    const rq = await q(
      `INSERT INTO mcp_auth_requests (request_hash, mcp_client_id, redirect_uri, code_challenge, resource, scope, state, host, created_at, expires_at, used_at, outcome, user_id)
       VALUES (?, ?, ?, ?, ?, 'read', 's', ?, UTC_TIMESTAMP(), UTC_TIMESTAMP() + INTERVAL 10 MINUTE, UTC_TIMESTAMP(), 'approved', ?)`,
      [crypto.createHash('sha256').update(`rq-${seq}-${process.pid}`).digest('hex'), clientRow, CB, 'c'.repeat(43), `https://${APP}/mcp`, APP, userId]);
    const g = await q(
      'INSERT INTO mcp_grants (user_id, mcp_client_id, auth_request_id, redirect_uri, resource, host, jwt_version) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [userId, clientRow, rq.insertId, CB, `https://${APP}/mcp`, APP, over.jwtVersion ?? 1]);
    await q("INSERT INTO mcp_grant_levels (grant_id, level, granted_by, expires_at) VALUES (?, 'read', ?, NULL)", [g.insertId, userId]);
    // a key still to use (a hash of a word, no token): tickDev refuses a connection that has none left
    await q("INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at) VALUES (?, 'refresh', ?, '2099-01-01 00:00:00')", [crypto.createHash('sha256').update(`key-${seq}-${process.pid}`).digest('hex'), g.insertId]);
    const when = typeof expires === 'number' ? `'${utc(expires)}'` : expires;
    const l = await q(`INSERT INTO mcp_grant_levels (grant_id, level, granted_at, granted_by, expires_at) VALUES (?, ?, UTC_TIMESTAMP(), ?, ${when})`, [g.insertId, over.level || 'dev', userId]);
    return { grantId: g.insertId, levelId: l.insertId, userId };
  }
  const row = async (c) => (await q('SELECT expires_at, expiry_warned_at, removed_at, granted_at, granted_by FROM mcp_grant_levels WHERE id = ?', [c.levelId]))[0];
  const marked = async (c) => (await row(c)).expiry_warned_at !== null;
  const due = async (db = frozen) => (await T.devExpiring(db)).map((w) => w.levelId);
  const sentTo = () => email.sendEmail.mock.calls.map((c) => c[1].to);

  // ───────────────────────────────────────────────────────────────────────
  describe('which levels are due', () => {
    test('the window to the second: from one second before the end, back to exactly seven days before', async () => {
      const cases = [
        ['ended a second ago', T0 - 1, false],
        ['ends this second', T0, false],
        ['ends in a second', T0 + 1, true],
        ['ends in a day', T0 + DAY, true],
        ['ends in seven days less a second', T0 + 7 * DAY - 1, true],
        ['ends in exactly seven days', T0 + 7 * DAY, true],
        ['ends in seven days and a second', T0 + 7 * DAY + 1, false],
        ['ends in thirty days', T0 + 30 * DAY, false],
      ];
      const made = [];
      for (const [, when] of cases) made.push(await held(6, when));
      expect(await due()).toEqual(made.filter((_, i) => cases[i][2]).map((c) => c.levelId));
      // the claim restates the window under the row's lock — the same edges, row by row
      for (const [i, [name, , yes]] of cases.entries()) expect([name, await T.claimDevWarning(frozen, made[i].levelId)]).toEqual([name, yes]);
      for (const [i, [name, , yes]] of cases.entries()) expect([name, await marked(made[i])]).toEqual([name, yes]);
      expect((await row(made[2])).expiry_warned_at).toEqual(new Date(T0 * 1000));    // MySQL's clock, as mysql2 hands a DATETIME back
      expect(await due()).toEqual([]);
    });

    test('the same rows a day later, a week later: the window moves with the clock', async () => {
      const soon = await held(6, T0 + 8 * DAY);
      expect(await due()).toEqual([]);
      await at(T0 + DAY - 1);
      expect(await due()).toEqual([]);
      await at(T0 + DAY);
      expect(await due()).toEqual([soon.levelId]);
      await at(T0 + 8 * DAY - 1);
      expect(await due()).toEqual([soon.levelId]);
      await at(T0 + 8 * DAY);
      expect(await due()).toEqual([]);                             // it has run out: nothing to warn of
      expect(await T.claimDevWarning(frozen, soon.levelId)).toBe(false);
    });

    test('what a due row carries: text made by MySQL, never a Date of this process', async () => {
      const c = await held(6, T0 + 3 * DAY + 3600 + 61);
      expect(await T.devExpiring(frozen)).toEqual([{
        levelId: c.levelId, grantId: c.grantId, userId: 6, username: 'root.person', email: 'root.person@outside.example.test',
        host: APP, clientId: CLIENT, clientName: 'Example AI', redirectUri: CB,
        endsUtc: utc(T0 + 3 * DAY + 3600 + 61).slice(0, 16), hoursLeft: 73, expiresKey: utc(T0 + 3 * DAY + 3600 + 61),
      }]);
    });

    test('never due: removed, already warned, an ended connection, a person who may not hold it or is disabled, another level, a connection from before a log-everyone-out', async () => {
      const ok = await held(6, T0 + DAY);
      const removed = await held(6, T0 + DAY);
      await q('UPDATE mcp_grant_levels SET removed_at = UTC_TIMESTAMP() WHERE id = ?', [removed.levelId]);
      const warned = await held(6, T0 + DAY);
      await q('UPDATE mcp_grant_levels SET expiry_warned_at = UTC_TIMESTAMP() WHERE id = ?', [warned.levelId]);
      const ended = await held(6, T0 + DAY);
      await q("UPDATE mcp_grants SET revoked_at = UTC_TIMESTAMP(), revoked_reason = 'user' WHERE id = ?", [ended.grantId]);
      const staff = await held(7, T0 + DAY);                      // a developer row on a person without the role
      const other = await held(6, T0 + DAY, { level: 'send' });   // not a row this code writes; never the warning's business
      const old = await held(9, T0 + DAY, { jwtVersion: 1 });
      expect(await due()).toEqual([ok.levelId, old.levelId]);

      // the claim itself refuses the first two and the other level (the rest are the reader's judgement, on rows)
      for (const c of [removed, warned, other]) expect(await T.claimDevWarning(frozen, c.levelId)).toBe(false);
      expect((await row(other)).expiry_warned_at).toBe(null);
      expect((await row(removed)).expiry_warned_at).toBe(null);

      await q("UPDATE users SET user_auth = 'disabled' WHERE user = 9");
      expect(await due()).toEqual([ok.levelId]);
      await q("UPDATE users SET user_auth = 'authorized' WHERE user = 9");
      process.env.JWT_VERSION = '2';                               // everyone was signed out since these were made
      expect(await due()).toEqual([]);
      process.env.JWT_VERSION = '1';
      expect(await due()).toEqual([ok.levelId, old.levelId]);
      delete process.env.JWT_VERSION;
      await q("UPDATE users SET roles = 'it,admin,staff' WHERE user = 6");
      expect(await due()).toEqual([old.levelId]);
      // were the level taken off the list, nobody would be warned
      jest.spyOn(levels, 'isShipped').mockImplementation((l) => l === 'read');
      expect(await due()).toEqual([]);
    });
  });

  // ───────────────────────────────────────────────────────────────────────
  describe('one run of the job', () => {
    test('mails the holder once, at their staff address, and marks the row — a second run sends nothing', async () => {
      const c = await held(6, T0 + 5 * DAY);
      await held(6, T0 + 20 * DAY);                               // not due
      let markedWhenSent = null;
      mockSend = async () => { markedWhenSent = await marked(c); return { ok: true }; };
      expect(await S.warnDevExpiry(frozen)).toEqual({ dev_expiry_warned: 1, dev_expiry_not_mailed: 0 });
      expect(markedWhenSent).toBe(true);                           // claimed BEFORE the mail went
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
      const [db, m] = email.sendEmail.mock.calls[0];
      expect(db).toBe(frozen);
      expect(m).toEqual({ from: expect.any(String), to: 'root.person@outside.example.test', subject: 'The developer tools on your AI app connection end soon', text: expect.any(String), sent_by: 0 });
      expect(m.text.split('\n')).toEqual([
        `The developer tools on one of your AI app connections to YisraCase end in 5 days: ${utc(T0 + 5 * DAY).slice(0, 16)} UTC.`,
        '',
        `Sends the person back to: ${CB}`,
        `App's address:            ${CLIENT}`,
        "App's own name (unverified): Example AI",
        `YisraCase address: ${APP}`,
        `Connection number: ${c.grantId}`,
        '',
        'To keep them: open YisraCase, go to AI connections, and choose "Renew for 30 days" on that connection. You will be asked for your password. Nothing has to be connected again.',
        'If you do nothing, only the developer tools stop on that date. The connection and its other tools go on working.',
      ]);
      expect((await row(c)).expiry_warned_at).toEqual(new Date(T0 * 1000));

      await at(T0 + DAY);
      expect(await S.warnDevExpiry(frozen)).toEqual({ dev_expiry_warned: 0, dev_expiry_not_mailed: 0 });
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
      expect(errors).toEqual([]);
    });

    test('a mail that fails does not mark the row: the next run tries again, and the other rows are still mailed', async () => {
      const a = await held(6, T0 + 2 * DAY);
      const b = await held(9, T0 + 3 * DAY);
      mockSend = async (_db, m) => { if (m.to.startsWith('root.person@')) throw new Error('relay down'); return { ok: true }; };
      expect(await S.warnDevExpiry(frozen)).toEqual({ dev_expiry_warned: 1, dev_expiry_not_mailed: 1 });
      expect([await marked(a), await marked(b)]).toEqual([false, true]);
      expect(errors).toEqual([expect.stringMatching(new RegExp(`warning for connection ${a.grantId} was not sent: relay down`))]);
      expect(sentTo()).toEqual(['root.person@outside.example.test', 'other.root@outside.example.test']);

      mockSend = async () => ({ ok: true });
      await at(T0 + DAY);
      expect(await S.warnDevExpiry(frozen)).toEqual({ dev_expiry_warned: 1, dev_expiry_not_mailed: 0 });
      expect([await marked(a), sentTo().length]).toEqual([true, 3]);
      expect(await S.warnDevExpiry(frozen)).toEqual({ dev_expiry_warned: 0, dev_expiry_not_mailed: 0 });
    });

    test('a person with no address is not mailed and not marked; a held mail counts as sent', async () => {
      const a = await held(6, T0 + 2 * DAY);
      await q('UPDATE users SET email = NULL WHERE user = 6');
      expect(await S.warnDevExpiry(frozen)).toEqual({ dev_expiry_warned: 0, dev_expiry_not_mailed: 1 });
      expect([await marked(a), email.sendEmail.mock.calls.length]).toEqual([false, 0]);
      await q("UPDATE users SET email = '' WHERE user = 6");
      expect(await S.warnDevExpiry(frozen)).toEqual({ dev_expiry_warned: 0, dev_expiry_not_mailed: 1 });
      expect(await marked(a)).toBe(false);
      await q("UPDATE users SET email = 'root.person@outside.example.test' WHERE user = 6");
      mockSend = async () => ({ held: true, reason: 'the firm is closed' });   // the send gate kept it for the opening hours: it will go
      expect(await S.warnDevExpiry(frozen)).toEqual({ dev_expiry_warned: 1, dev_expiry_not_mailed: 0 });
      expect(await marked(a)).toBe(true);
    });

    test('a re-tick clears the mark and starts thirty days over: the new date is warned of in its turn, the old one never again', async () => {
      const c = await held(6, T0 + 2 * DAY);
      expect((await S.warnDevExpiry(frozen)).dev_expiry_warned).toBe(1);
      expect(await marked(c)).toBe(true);

      await at(T0 + DAY);
      expect(await T.tickDev(frozen, { grantId: c.grantId, userId: 6, host: APP, passwordVersion: 0 })).toMatchObject({ ok: true, renewed: true });
      const r = await row(c);
      expect([r.expiry_warned_at, r.expires_at]).toEqual([null, new Date((T0 + 31 * DAY) * 1000)]);
      expect(await S.warnDevExpiry(frozen)).toEqual({ dev_expiry_warned: 0, dev_expiry_not_mailed: 0 });

      await at(T0 + 24 * DAY - 1);
      expect((await S.warnDevExpiry(frozen)).dev_expiry_warned).toBe(0);
      await at(T0 + 24 * DAY);
      expect((await S.warnDevExpiry(frozen)).dev_expiry_warned).toBe(1);
      expect(email.sendEmail.mock.calls[1][1].text).toContain(`end in 7 days: ${utc(T0 + 31 * DAY).slice(0, 16)} UTC.`);
      await at(T0 + 25 * DAY);
      expect((await S.warnDevExpiry(frozen)).dev_expiry_warned).toBe(0);
      expect(email.sendEmail).toHaveBeenCalledTimes(2);
    });

    test('a tick made while the mail was failing is not undone by the release: the date is compared, as MySQL\'s own text', async () => {
      const c = await held(6, T0 + 2 * DAY);
      const [w] = await T.devExpiring(frozen);
      expect(w.expiresKey).toBe(utc(T0 + 2 * DAY));
      expect(await T.claimDevWarning(frozen, c.levelId)).toBe(true);
      expect(await T.claimDevWarning(frozen, c.levelId)).toBe(false);          // once

      // the row moved to another date and carries a mark of its own: a late release for the OLD date leaves it alone
      await q(`UPDATE mcp_grant_levels SET expires_at = '${utc(T0 + 4 * DAY)}' WHERE id = ?`, [c.levelId]);
      expect(await T.releaseDevWarning(frozen, c.levelId, w.expiresKey)).toBe(false);
      expect(await marked(c)).toBe(true);
      // the same date: released, once
      expect(await T.releaseDevWarning(frozen, c.levelId, utc(T0 + 4 * DAY))).toBe(true);
      expect(await marked(c)).toBe(false);
      expect(await T.releaseDevWarning(frozen, c.levelId, utc(T0 + 4 * DAY))).toBe(false);
      // a real tick during the send: the mail fails afterwards, and the new thirty days keep their clean mark
      mockSend = async () => { await T.tickDev(pool, { grantId: c.grantId, userId: 6, host: APP, passwordVersion: 0 }); throw new Error('relay down'); };
      await q(`UPDATE mcp_grant_levels SET expires_at = UTC_TIMESTAMP() + INTERVAL 2 DAY WHERE id = ?`, [c.levelId]);
      expect(await S.warnDevExpiry(pool)).toEqual({ dev_expiry_warned: 0, dev_expiry_not_mailed: 1 });
      const r = await row(c);
      expect([r.expiry_warned_at, r.removed_at, r.granted_by]).toEqual([null, null, 6]);
      expect(r.expires_at.getTime()).toBeGreaterThan(Date.now() + 29 * DAY * 1000);
    });

    test('the internal function reports the cleanup and the warnings together; a database failure throws', async () => {
      await held(6, 'UTC_TIMESTAMP() + INTERVAL 2 DAY');
      const fn = require('../lib/internal_functions').mcp_oauth_sweep;
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      expect(await fn({}, pool)).toEqual({ success: true, output: { ciphertext_cleared: 0, access_deleted: 0, codes_deleted: 0, revoked_grant_tokens_deleted: 0, requests_deleted: 0, dev_expiry_warned: 1, dev_expiry_not_mailed: 0 } });
      expect(log).toHaveBeenCalledTimes(1);
      const broken = { query: (sql, ...a) => (/mcp_grant_levels l/.test(String(sql)) ? Promise.reject(new Error('db down')) : pool.query(sql, ...a)) };
      await expect(fn({}, broken)).rejects.toThrow('db down');
    });
  });

  // ───────────────────────────────────────────────────────────────────────
  describe('two runs at once', () => {
    test('one row, two claims on two connections, forty times: exactly one wins each time', async () => {
      const c = await held(6, 'UTC_TIMESTAMP() + INTERVAL 2 DAY');
      for (let i = 0; i < 40; i++) {
        const won = await Promise.all([T.claimDevWarning(pool, c.levelId), T.claimDevWarning(pool2, c.levelId)]);
        expect([i, won.filter(Boolean).length]).toEqual([i, 1]);
        await q('UPDATE mcp_grant_levels SET expiry_warned_at = NULL WHERE id = ?', [c.levelId]);
      }
    });

    test('two whole runs over thirty levels: every holder is mailed once, every row is marked, the two counts add up', async () => {
      const made = [];
      for (let i = 0; i < 30; i++) made.push(await held(i % 2 ? 6 : 9, `UTC_TIMESTAMP() + INTERVAL ${1 + (i % 6)} DAY`));
      const seen = [];
      mockSend = async (_db, m) => { seen.push(Number(/Connection number: (\d+)/.exec(m.text)[1])); await new Promise((r) => setTimeout(r, 3)); return { ok: true }; };
      const [a, b] = await Promise.all([S.warnDevExpiry(pool), S.warnDevExpiry(pool2)]);
      expect(a.dev_expiry_warned + b.dev_expiry_warned).toBe(30);
      expect([a.dev_expiry_not_mailed, b.dev_expiry_not_mailed]).toEqual([0, 0]);
      expect(seen.slice().sort((x, y) => x - y)).toEqual(made.map((c) => c.grantId));      // each connection once, none twice
      expect((await q('SELECT COUNT(*) AS n FROM mcp_grant_levels WHERE level = ? AND expiry_warned_at IS NOT NULL', ['dev']))[0].n).toBe(30);
      expect(await S.warnDevExpiry(pool)).toEqual({ dev_expiry_warned: 0, dev_expiry_not_mailed: 0 });
      expect(seen).toHaveLength(30);
    });

    test('two runs at once while the mail is down: nothing is left marked, and the next run mails each once', async () => {
      const made = [];
      for (let i = 0; i < 10; i++) made.push(await held(6, 'UTC_TIMESTAMP() + INTERVAL 3 DAY'));
      mockSend = async () => { await new Promise((r) => setTimeout(r, 2)); throw new Error('relay down'); };
      await Promise.all([S.warnDevExpiry(pool), S.warnDevExpiry(pool2)]);
      expect((await q("SELECT COUNT(*) AS n FROM mcp_grant_levels WHERE level = 'dev' AND expiry_warned_at IS NOT NULL"))[0].n).toBe(0);
      const seen = [];
      mockSend = async (_db, m) => { seen.push(Number(/Connection number: (\d+)/.exec(m.text)[1])); return { ok: true }; };
      expect(await S.warnDevExpiry(pool)).toEqual({ dev_expiry_warned: 10, dev_expiry_not_mailed: 0 });
      expect(seen).toEqual(made.map((c) => c.grantId));
    });
  });
});
