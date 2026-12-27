// tests/emailSendGate.mysql.test.js
//
/**
 * Who may send staff email from which address (E1b) on the REAL ENGINE:
 * services/mailboxService.js staffEmailSendGate, staffEmailSenderIdGate
 * and listEmailSendable. The route tests run on a fake
 * (tests/helpers/effectiveGrants.js answerSenderGate); this holds it to MySQL.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * A scratch MySQL 8.4 and a `*_test` database of this twin's own. It builds the
 * TABLES below from ref/database.sql, keys included (dropping them first), and
 * drops them when done.
 *
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/<name>_test npx jest --runInBand tests/emailSendGate.mysql.test.js
 *
 *   rules    one test per rule: open, linked, by address, whose Send counts;
 *   text     the stored spelling is what comes back; what an array would match,
 *            and that the gate and the route never let one reach the engine;
 *   letters  look-alike letters (U+212A, U+017F, U+0130) through the send, campaign,
 *            step test and profile routes and the real emailService: nothing
 *            leaves as the restricted address;
 *   worlds   random mailboxes, senders and grants, several seeds: the list, the
 *            gate, a plain-JS reading of the rule and the fakes' model agree
 *            sender by sender, for every kind of person;
 *   plans    one sender is found by a key, and grants by theirs.
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'email-send-gate-test-secret';

const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[emailSendGate.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['users', 'user_secrets', 'mailboxes', 'channel_grants', 'email_credentials'];

const STAFF = 5; const ATTORNEY = 1; const SU = 6; const AUTOMATION = 0; const DISABLED = 8; const STRANGER = 9; const UNKNOWN = 77;
const EVERYONE = -1;

maybe('the send gate on staff email, on real MySQL', () => {
  const express = require('express');
  const jwt = require('jsonwebtoken');
  const mysql = require('mysql2/promise');
  const { build } = require('./helpers/commsArchiveSchema');
  const { answerSenderGate } = require('./helpers/effectiveGrants');
  const grantContext = require('../lib/mcpGrantContext');
  const emailService = require('../services/emailService');
  const mbx = require('../services/mailboxService');

  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const sender = (id, email, over = {}) => q('INSERT INTO email_credentials SET ?', [{ id, email, provider: 'smtp', smtp_host: 'h', smtp_port: 587, smtp_user: 'u', smtp_pass: 'p', from_name: `N${id}`, ...over }]);
  const box = (id, address, link = null, active = 1) => q('INSERT INTO mailboxes SET ?', [{ id, address, domain: 'firm.test', imap_host: 'h', imap_user: 'u', active, send_credential_id: link, ingest_folders: '{}' }]);
  const grant = (user, id, flags = 's', type = 'mailbox') => q('INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES (?, ?, ?, ?, ?, ?, 6)',
    [user, type, id, ...['r', 's', 'm'].map((f) => (flags.includes(f) ? 1 : 0))]);

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectTimeout: 8000, connectionLimit: 4 });
    pool.pool.on('connection', (c) => { c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}', foreign_key_checks = 0`); });
    await build(pool, TABLES);
    for (const [user, roles, auth] of [[STAFF, 'staff', 'authorized'], [ATTORNEY, 'staff,attorney', 'authorized'], [SU, 'it,admin,su', 'authorized'], [100, 'automation', 'authorized'], [DISABLED, 'staff', 'disabled'], [STRANGER, 'staff', 'authorized']]) {
      await q('INSERT INTO users SET ?', [{ user, username: `u${user}`, user_name: `U${user}`, user_fname: 'f', user_lname: 'l', user_initials: 'x', user_auth: auth, ringcentral: 0, roles }]);
    }
    await q('UPDATE users SET user = 0 WHERE user = 100'); // an inserted 0 would be numbered
  }, 60000);
  afterAll(async () => {
    if (!pool) return;
    try { for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``); } finally { await pool.end(); }
  }, 60000);
  beforeEach(async () => { for (const t of ['mailboxes', 'channel_grants', 'email_credentials']) await q(`DELETE FROM ${t}`); });

  /** 'ok' | 403 | 'unknown' for one person and address. */
  const word = (g) => (g.ok ? 'ok' : g.unknown ? 'unknown' : g.status);
  const may = async (uid, from) => word(await mbx.staffEmailSendGate(pool, uid, from));
  const listed = async (uid) => (await mbx.listEmailSendable(pool, uid)).map((s) => s.id);

  test('a sender no mailbox has is open to every login; an unknown address is unknown; neither asks who is a superuser', async () => {
    await sender(1, 'print@firm.test');
    await box(1, 'other@firm.test', null);
    for (const uid of [STAFF, ATTORNEY, SU, DISABLED]) expect([uid, await may(uid, 'print@firm.test'), await listed(uid)]).toEqual([uid, 'ok', [1]]);
    expect(await may(STAFF, 'nobody@firm.test')).toBe('unknown');
    const seen = [];
    const db = { query: (sql, p) => { seen.push(sql); return pool.query(sql, p); } };
    await mbx.staffEmailSendGate(db, STAFF, 'print@firm.test');
    expect(seen).toHaveLength(1);
  });

  test('a linked mailbox restricts its sender: own Send, Everyone\'s Send and a superuser pass; Read, Manage, an attorney, a stranger\'s Send and a phone line\'s do not', async () => {
    await sender(1, 'office@firm.test');
    await box(1, 'office@firm.test', 1);
    await grant(STRANGER, 1, 'rsm');
    await grant(STAFF, 1, 'rsm', 'phone_line');
    expect([await may(STAFF, 'office@firm.test'), await may(ATTORNEY, 'office@firm.test'), await may(SU, 'office@firm.test'), await may(STRANGER, 'office@firm.test')]).toEqual([403, 403, 'ok', 'ok']);
    const no = await mbx.staffEmailSendGate(pool, STAFF, 'office@firm.test');
    expect(no).toEqual({ ok: false, status: 403, message: "You don't have Send access to office@firm.test. Ask a manager of that mailbox, or pick another sender." });
    await grant(STAFF, 1, 'rm');
    expect(await may(STAFF, 'office@firm.test')).toBe(403);
    await q('UPDATE channel_grants SET can_send = 1 WHERE user = ? AND channel_type = ?', [STAFF, 'mailbox']);
    expect(await mbx.staffEmailSendGate(pool, STAFF, 'office@firm.test')).toEqual({ ok: true, sender: { id: 1, email: 'office@firm.test', bulk: false } });
    await q('DELETE FROM channel_grants');
    await grant(EVERYONE, 1, 's');
    for (const [uid, want] of [[STAFF, 'ok'], [ATTORNEY, 'ok'], [SU, 'ok'], [DISABLED, 403], [AUTOMATION, 403], [UNKNOWN, 403], [EVERYONE, 403], [null, 403], ['x', 403]]) {
      expect([uid, await may(uid, 'office@firm.test')]).toEqual([uid, want]);
      expect([uid, await listed(uid)]).toEqual([uid, want === 'ok' ? [1] : []]);
    }
  });

  test('a superuser inside a connected AI app has the grants only', async () => {
    await sender(1, 'office@firm.test');
    await box(1, 'office@firm.test', 1);
    await grantContext.run({ id: 1, levels: ['read'] }, async () => expect([await may(SU, 'office@firm.test'), await listed(SU)]).toEqual([403, []]));
    await grant(SU, 1, 's');
    await grantContext.run({ id: 1, levels: ['read'] }, async () => expect([await may(SU, 'office@firm.test'), await listed(SU)]).toEqual(['ok', [1]]));
  });

  test('a mailbox with the sender\'s address restricts it with no link at all, and when it is switched off', async () => {
    await sender(1, 'panel@firm.test');
    await box(1, 'panel@firm.test', null, 0);
    expect([await may(STAFF, 'panel@firm.test'), await listed(STAFF)]).toEqual([403, []]);
    await grant(STAFF, 1);
    expect([await may(STAFF, 'panel@firm.test'), await listed(STAFF)]).toEqual(['ok', [1]]);
  });

  test('only linked, under another address: Send on any of the linked mailboxes passes', async () => {
    await sender(1, 'old-name@firm.test');
    await box(1, 'new@firm.test', 1);
    await box(2, 'newer@firm.test', 1);
    expect(await may(STAFF, 'old-name@firm.test')).toBe(403);
    await grant(STAFF, 2);
    expect(await may(STAFF, 'old-name@firm.test')).toBe('ok');
  });

  test('a main mailbox and its alias on one sender: Send on the alias is not Send on the main address', async () => {
    await sender(1, 'main@firm.test');
    await box(1, 'main@firm.test', 1);
    await box(2, 'alias@firm.test', 1);
    await grant(STAFF, 2);
    await grant(STRANGER, 1);
    expect([await may(STAFF, 'main@firm.test'), await listed(STAFF)]).toEqual([403, []]);
    expect([await may(STRANGER, 'main@firm.test'), await listed(STRANGER)]).toEqual(['ok', [1]]);
    // the same with the main mailbox known by its address alone
    await q('UPDATE mailboxes SET send_credential_id = NULL WHERE id = 1');
    expect([await may(STAFF, 'main@firm.test'), await may(STRANGER, 'main@firm.test')]).toEqual([403, 'ok']);
  });

  test('a marketing sender is outside: passed on as bulk, never listed', async () => {
    await sender(1, 'news@firm.test', { bulk_ok: 1 });
    await box(1, 'news@firm.test', 1);
    expect(await mbx.staffEmailSendGate(pool, STAFF, 'news@firm.test')).toEqual({ ok: true, sender: { id: 1, email: 'news@firm.test', bulk: true } });
    expect([await listed(STAFF), await listed(SU)]).toEqual([[], []]);
  });

  test('another spelling of the address is the same sender, and the stored spelling comes back', async () => {
    await sender(1, 'Ren\u00e9@firm.test');
    await box(1, 'rene@firm.test', null); // the columns' collation: same address to MySQL, not to JS
    for (const typed of ['Ren\u00e9@firm.test', 'RENE@FIRM.TEST', 'rene@firm.test', 'rene@firm.test  ']) expect([typed, await may(STAFF, typed)]).toEqual([typed, 403]);
    await grant(STAFF, 1);
    expect((await mbx.staffEmailSendGate(pool, STAFF, 'RENE@FIRM.TEST')).sender.email).toBe('Ren\u00e9@firm.test');
  });

  test('by id: the same answer', async () => {
    await sender(1, 'office@firm.test');
    await box(1, 'office@firm.test', 1);
    const id = async (uid, x) => word(await mbx.staffEmailSenderIdGate(pool, uid, x));
    expect([await id(STAFF, 1), await id(SU, '1'), await id(STAFF, 99)]).toEqual([403, 'ok', 'unknown']);
    await grant(STAFF, 1);
    expect(await id(STAFF, 1)).toBe('ok');
  });

  describe('text', () => {
    const post = async (body) => {
      const app = express();
      app.use(express.json());
      app.use((req, res, next) => { req.db = pool; next(); });
      app.use(require('../routes/internal/email'));
      const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
      try {
        const t = jwt.sign({ sub: String(STAFF), username: 'u5', user_auth: 'authorized', roles: ['staff'], aud: 'staff' }, process.env.JWT_SECRET);
        const r = await fetch(`http://127.0.0.1:${server.address().port}/internal/email/send`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` }, body: JSON.stringify(body) });
        return { status: r.status, json: await r.json() };
      } finally { await new Promise((resolve) => server.close(resolve)); }
    };
    afterEach(() => jest.restoreAllMocks());

    test('to the engine a JSON [0] IS the first sender; the gate and the route refuse it before any query', async () => {
      await sender(1, 'office@firm.test');
      await box(1, 'office@firm.test', 1);
      await sender(2, 'print@firm.test');
      await grant(STAFF, 1);
      expect((await q('SELECT id FROM email_credentials WHERE email = ?', [[0]])).map((r) => r.id)).toEqual([1, 2]);
      const seen = [];
      const db = { query: (sql, p) => { seen.push(sql); return pool.query(sql, p); } };
      for (const v of [[0], ['office@firm.test'], 0, true, { a: 1 }, null, undefined]) await expect(mbx.staffEmailSendGate(db, STAFF, v)).rejects.toMatchObject({ status: 400 });
      expect(seen).toEqual([]);
      const send = jest.spyOn(emailService, 'sendEmail').mockResolvedValue({ messageId: '<m>' });
      for (const m of ['log', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
      const mail = { to: 'x@y.test', subject: 'S', text: 'T' };
      for (const from of [[0], ['print@firm.test'], 1, { x: 1 }]) expect(await post({ ...mail, from })).toMatchObject({ status: 400, json: { message: 'from must be an email address' } });
      expect(send).not.toHaveBeenCalled();
      expect((await post({ ...mail, from: 'PRINT@firm.test' })).status).toBe(200);
      expect(send.mock.calls.map((c) => c[1].from)).toEqual(['print@firm.test']);
    });
  });

  describe('look-alike letters, through the routes and the real emailService', () => {
    const RESTRICTED = 'silk@silk.test'; const OPEN = 'print@firm.test';
    // general_ci: the long s is an s and the dotted I an i (so: the same sender, refused); the Kelvin sign is no k (so: no sender)
    const LOOKALIKES = [['silk@sil\u212a.test', 'unknown'], ['sil\u212a@silk.test', 'unknown'], ['silk@\u017filk.test', 403], ['\u017filk@silk.test', 403], ['silk@s\u0130lk.test', 403], ['s\u0130lk@silk.test', 403]];
    let server; let base; let left;
    beforeAll(async () => {
      // the engine for this twin's tables; settings, opt-outs, logs: empty
      const db = { query: async (sql, p) => {
        const tables = [...String(sql).matchAll(/\b(?:FROM|JOIN|INTO|UPDATE)\s+`?([a-z_]+)`?/gi)].map((m) => m[1]);
        return tables.every((t) => TABLES.includes(t)) ? pool.query(sql, p) : [/^\s*SELECT/i.test(sql) ? [] : { affectedRows: 1, insertId: 1 }];
      } };
      db.withTransaction = (fn) => fn(db);
      const app = express();
      app.use(express.json());
      app.use((req, res, next) => { req.db = db; next(); });
      for (const r of ['internal/email', 'campaign', 'workflows', 'auth.profile']) app.use(require(`../routes/${r}`));
      server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
      base = `http://127.0.0.1:${server.address().port}`;
    });
    afterAll(() => new Promise((resolve) => server.close(resolve)));
    beforeEach(async () => {
      left = [];
      for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
      jest.spyOn(require('../services/adapters/email/smtp'), 'sendEmail').mockImplementation(async (_db, o) => { left.push(o.from); return { messageId: '<m>' }; });
      await sender(1, RESTRICTED); await box(1, RESTRICTED, 1); await sender(2, OPEN);
      await q("UPDATE users SET default_email = NULL, email = 'u5@home.test' WHERE user = ?", [STAFF]);
    });
    afterEach(() => jest.restoreAllMocks());
    const post = async (url, body) => {
      const t = jwt.sign({ sub: String(STAFF), username: 'u5', user_auth: 'authorized', roles: ['staff'], aud: 'staff', ver: 1 }, process.env.JWT_SECRET);
      const r = await fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` }, body: JSON.stringify(body) });
      return { status: r.status, json: await r.json() };
    };
    const mail = (from) => ({ from, to: 'x@y.test', subject: 'S', text: 'T' });
    const defaultOf = async () => (await q('SELECT default_email FROM users WHERE user = ?', [STAFF]))[0].default_email;
    const save = (default_email) => post('/api/auth/update-profile', { user_fname: 'F', user_lname: 'L', username: 'u5', email: 'u5@home.test', default_email });
    const test_ = (from) => post('/workflows/test-step', { step: { type: 'internal_function', config: { function_name: 'send_email', params: mail(from) } } });

    test.each(LOOKALIKES)('%s', async (from, says) => {
      expect(await may(STAFF, from)).toBe(says);
      const no = says === 403;
      expect((await post('/internal/email/send', mail(from))).status).toBe(no ? 403 : 500);
      expect((await post('/api/campaigns', { type: 'email', sender: from, subject: 'S', body: 'B', contactIds: [1] }))).toMatchObject({ status: no ? 403 : 400, json: { code: no ? 'no_send_access' : 'unknown_sender' } });
      const step = await test_(from);
      if (no) expect(step.status).toBe(403); else expect(JSON.stringify(step.json)).toContain('No credentials found for sender');
      expect((await save(from)).status).toBe(no ? 403 : 400);
      expect([left, await defaultOf()]).toEqual([[], null]);
    });

    test('the same harness does send: an open sender, and the restricted one with Send — as the row spells it, whatever was typed', async () => {
      expect((await post('/internal/email/send', mail(OPEN))).status).toBe(200);
      expect((await test_(OPEN)).status).toBe(200);
      await grant(STAFF, 1);
      expect((await post('/internal/email/send', mail('\u017filk@silk.test'))).status).toBe(200);
      await test_('silk@s\u0130lk.test');
      expect(left).toEqual([OPEN, OPEN, RESTRICTED, RESTRICTED]);
      expect((await save('\u017filk@silk.test')).status).toBe(200);
      expect(await defaultOf()).toBe(RESTRICTED);
    });
  });

  describe('generated worlds: list = gate = the rule in plain words = the fakes\' model', () => {
    const rng = (seed) => { let s = seed; return (n) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor((s / 2147483648) * n); }; };
    const NAMES = ['ann', 'bob', 'cat', 'dov', 'eli', 'fay'].map((n) => `${n}@firm.test`);

    test.each([1, 2, 3, 4, 5, 6, 7, 8])('seed %i', async (seed) => {
      const r = rng(seed * 7919);
      const seenWords = new Set();
      for (let round = 0; round < 6; round++) {
        for (const t of ['mailboxes', 'channel_grants', 'email_credentials']) await q(`DELETE FROM ${t}`);
        const T = { users: await q('SELECT user, user_auth, roles FROM users'), email_credentials: [], mailboxes: [], channel_grants: [] };
        for (let i = 0; i < NAMES.length; i++) {
          if (r(5) === 0) continue;
          const c = { id: i + 1, email: r(3) ? NAMES[i] : NAMES[i].toUpperCase(), from_name: `N${i + 1}`, bulk_ok: r(8) === 0 ? 1 : 0 };
          T.email_credentials.push(c);
          await sender(c.id, c.email, { from_name: c.from_name, bulk_ok: c.bulk_ok });
        }
        for (let i = 0; i < 8; i++) {
          if (r(4) === 0) continue;
          const m = { id: i + 1, address: i < NAMES.length ? NAMES[i] : `extra${i}@firm.test`, send_credential_id: r(3) ? r(NAMES.length) + 1 : null };
          T.mailboxes.push(m);
          await box(m.id, m.address, m.send_credential_id, r(4) ? 1 : 0);
          for (const user of [STAFF, ATTORNEY, SU, DISABLED, STRANGER, EVERYONE]) {
            if (r(user === EVERYONE ? 5 : 3)) continue;
            const flags = ['r', 's', 'rs', 'm', 'rsm'][r(user === EVERYONE ? 3 : 5)];
            await grant(user, m.id, flags);
          }
        }
        T.channel_grants = await q('SELECT * FROM channel_grants');
        const fake = { query: async (sql, p) => { const a = answerSenderGate(sql, p, T); if (!a) throw new Error(`unscripted: ${sql}`); return a; } };

        for (const { user: uid, user_auth: auth, roles } of T.users) {
          const live = auth === 'authorized' && uid > 0;
          const sends = (m) => T.channel_grants.some((g) => g.channel_id === m.id && g.can_send && (g.user === uid || (g.user === EVERYONE && live)));
          const rule = (c) => {
            const same = T.mailboxes.filter((m) => m.address === c.email.toLowerCase());
            const linked = T.mailboxes.filter((m) => m.send_credential_id === c.id);
            if (!same.length && !linked.length) return true;
            return (live && String(roles).includes('su')) || (same.length ? same : linked).some(sends);
          };
          const list = await mbx.listEmailSendable(pool, uid);
          const plain = T.email_credentials.filter((c) => !c.bulk_ok);
          expect([seed, round, uid, list]).toEqual([seed, round, uid, plain.filter(rule).map((c) => ({ id: c.id, email: c.email, from_name: c.from_name }))]);
          expect(await mbx.listEmailSendable(fake, uid)).toEqual(list);
          for (const c of T.email_credentials) {
            const g = await mbx.staffEmailSendGate(pool, uid, c.email.toLowerCase());
            expect([seed, round, uid, c.id, g.ok]).toEqual([seed, round, uid, c.id, !!c.bulk_ok || list.some((s) => s.id === c.id)]);
            expect(await mbx.staffEmailSendGate(fake, uid, c.email.toLowerCase())).toEqual(g);
            expect(await mbx.staffEmailSenderIdGate(pool, uid, c.id)).toEqual(g);
            seenWords.add(word(g));
          }
        }
      }
      expect([...seenWords].sort()).toEqual([403, 'ok']); // neither answer is missing from the worlds
    });
  });

  test('plans: far beyond the firm\'s size, one sender is one key read and grants are read by their keys', async () => {
    const S = []; const M = []; const G = [];
    for (let i = 1; i <= 200; i++) {
      S.push([i, `s${i}@firm.test`, 'h', 587, 'u', 'p', 'smtp', 'N']);
      M.push([i, `s${i}@firm.test`, 'firm.test', 'h', 'u', i, '{}']);
      for (let u = 1; u <= 30; u++) G.push([u, 'mailbox', i, 1, 1, 0, 6]);
    }
    await q('INSERT INTO email_credentials (id, email, smtp_host, smtp_port, smtp_user, smtp_pass, provider, from_name) VALUES ?', [S]);
    await q('INSERT INTO mailboxes (id, address, domain, imap_host, imap_user, send_credential_id, ingest_folders) VALUES ?', [M]);
    await q('INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES ?', [G]);
    await q('ANALYZE TABLE channel_grants, users, mailboxes, email_credentials');
    const seen = [];
    const db = { query: async (sql, p) => { seen.push([sql, p]); return pool.query(sql, p); } };
    await mbx.staffEmailSendGate(db, STAFF, 's7@firm.test');
    await mbx.staffEmailSenderIdGate(db, STAFF, 7);
    await mbx.listEmailSendable(db, STAFF);
    const gates = seen.filter(([sql]) => /FROM email_credentials ec/.test(sql));
    expect(gates).toHaveLength(3);
    for (const [i, [sql, p]] of gates.entries()) {
      const plan = await q(`EXPLAIN ${sql}`, p);
      if (process.env.YC_SHOW_PLANS) process.stdout.write(`${plan.map((r) => `${i} ${r.select_type}|${r.table}|${r.type}|${r.key}|${r.rows}`).join('\n')}\n`);
      const of = (t) => plan.find((r) => r.table === t);
      expect([of('channel_grants').type, of('channel_grants').key]).toEqual([expect.stringMatching(/^(ref|range|eq_ref)$/), expect.stringMatching(/^(uq_channel_grants_user_channel|idx_channel_grants_channel)$/)]);
      if (i < 2) expect([of('ec').type, Number(of('ec').rows)]).toEqual(['const', 1]);
      // the mailbox join is an OR of two columns, one without an index: a read of that small table, once
      expect(Number(of('m').rows)).toBeLessThanOrEqual(200);
    }
  });
});
