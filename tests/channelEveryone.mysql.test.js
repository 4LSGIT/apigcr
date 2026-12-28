// tests/channelEveryone.mysql.test.js
//
/**
 * "Everyone (all staff)" on a mailbox or a phone line (E1a) on the REAL
 * ENGINE: services/mailboxService.js EFFECTIVE_GRANTS and every reader of it.
 * The fake worlds only match statement text; what the statement answers is
 * decided here.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * A scratch MySQL 8.4 and a `*_test` database of this twin's own. It builds the
 * TABLES below from ref/database.sql, keys included (dropping them first), and
 * drops them when done.
 *
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/<name>_test npx jest --runInBand tests/channelEveryone.mysql.test.js
 *
 *   matrix  who (staff, attorney, superuser, superuser in a connected AI app,
 *           user 0, disabled, no such user) × own row × Everyone row, for both
 *           channel types, through every function that answers for access;
 *   pairs   a person's row and Everyone's on two DIFFERENT channels of one type:
 *           neither reaches the other channel;
 *   noise   a stranger's full grant on the same channel, and full grants on the
 *           same id of the OTHER channel type, never count;
 *   model   tests/helpers/effectiveGrants.js (what the fakes answer) = engine;
 *   writes  tests/helpers/everyoneWrites.js through both routers;
 *   plans   the statements read channel_grants by its keys.
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'channel-everyone-test-secret';
delete process.env.SU_STEPUP; // step-up ON (the default)

const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[channelEveryone.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['users', 'mailboxes', 'phone_lines', 'channel_grants', 'email_credentials', 'mail_messages', 'mail_read_state', 'admin_audit_log', 'jwt_api_audit_log'];

const STAFF = 5; const ATTORNEY = 1; const SU = 6; const AUTOMATION = 0; const DISABLED = 8; const STRANGER = 9; const PLAIN = 10; const UNKNOWN = 77;

// [who, own row, Everyone row, effective access, of it through Everyone alone]
// flags as letters: r read, s send, m manage. SU access is 'su'; `ai` = in a connected AI app.
const MATRIX = [
  ['staff', STAFF, '', '', '', ''],
  ['staff', STAFF, '', 'r', 'r', 'r'],
  ['staff', STAFF, '', 's', 's', 's'],
  ['staff', STAFF, '', 'rs', 'rs', 'rs'],
  ['staff', STAFF, 'rs', '', 'rs', ''],
  ['staff, own row narrower', STAFF, 'r', 'rs', 'rs', 's'],
  ['staff, own row wider', STAFF, 'rsm', 'r', 'rsm', ''],
  ['staff, own send + Everyone read', STAFF, 's', 'r', 'rs', 'r'],
  ['staff, own manage only', STAFF, 'm', 'r', 'rm', 'r'],
  ['staff, a stray manage on the Everyone row', STAFF, '', 'rsm', 'rs', 'rs'],
  ['staff, a stray manage-only Everyone row', STAFF, '', 'm', '', ''],
  ['attorney', ATTORNEY, '', '', 'r', ''],
  ['attorney', ATTORNEY, '', 'r', 'r', ''],
  ['attorney', ATTORNEY, '', 's', 'rs', 's'],
  ['attorney, own send', ATTORNEY, 's', 'rs', 'rs', ''],
  ['superuser', SU, '', '', 'su', ''],
  ['superuser', SU, '', 'r', 'su', ''],
  ['superuser, own read', SU, 'r', 's', 'su', ''],
  ['superuser, ai', SU, '', '', '', ''],
  ['superuser, ai', SU, '', 'r', 'r', 'r'],
  ['superuser, ai', SU, '', 'rs', 'rs', 'rs'],
  ['superuser, ai, own send', SU, 's', 'r', 'rs', 'r'],
  ['user 0', AUTOMATION, '', 'rs', '', ''],
  ['disabled', DISABLED, '', 'rs', '', ''],
  ['disabled, own row as before', DISABLED, 'r', 'rs', 'r', ''],
  ['no such user', UNKNOWN, '', 'rs', '', ''],
  ['the reserved id itself', -1, '', 'rs', '', ''],
];

maybe('Everyone (all staff) on real MySQL', () => {
  const express = require('express');
  const jwt = require('jsonwebtoken');
  const mysql = require('mysql2/promise');
  const { build } = require('./helpers/commsArchiveSchema');
  const { EG, effectiveGrants } = require('./helpers/effectiveGrants');
  const { mintElevationToken, _resetRateLimits } = require('../lib/auth.superuser');
  const grantContext = require('../lib/mcpGrantContext');
  const mbx = require('../services/mailboxService');
  const read = require('../services/mailbox/mailReadService');
  const send = require('../services/mailbox/mailboxSendService');
  const phone = require('../services/phoneCommsService');

  let pool; let server; let base;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const grant = (user, type, id, flags) => q('INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES (?, ?, ?, ?, ?, ?, 6)',
    [user, type, id, ...['r', 's', 'm'].map((f) => (flags.includes(f) ? 1 : 0))]);

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectTimeout: 8000, connectionLimit: 4 });
    pool.pool.on('connection', (c) => { c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}', foreign_key_checks = 0`); });
    await build(pool, TABLES);
    const people = [[STAFF, 'staff', 'authorized'], [ATTORNEY, 'staff,attorney', 'authorized'], [SU, 'it,admin,su', 'authorized'], [100, 'automation', 'authorized'],
      [DISABLED, 'staff', 'disabled'], [STRANGER, 'staff', 'authorized'], [PLAIN, 'staff', 'authorized']];
    for (const [user, roles, auth] of people) {
      await q('INSERT INTO users SET ?', [{ user, username: `u${user}`, user_name: `U${user}`, user_fname: 'f', user_lname: 'l', user_initials: 'x', user_auth: auth, ringcentral: 0, roles }]);
    }
    await q('UPDATE users SET user = 0 WHERE user = 100'); // an inserted 0 would be numbered
    await q('INSERT INTO email_credentials SET ?', [{ id: 3, email: '*@firm.test', provider: 'smtp', smtp_host: 'h', smtp_user: 'u', smtp_pass: 'p', from_name: 'F' }]);
    for (const id of [1, 2]) {
      await q('INSERT INTO mailboxes SET ?', [{ id, address: `box${id}@firm.test`, domain: 'firm.test', imap_host: 'h', imap_user: 'u', active: 1, send_credential_id: 3, ingest_folders: '{}' }]);
      await q('INSERT INTO phone_lines SET ?', [{ id, phone_number: `313555000${id}`, provider: 'quo', display_name: `L${id}`, credential_id: 1 }]);
    }
    await q('INSERT INTO mail_messages SET ?', [{ id: 70, mailbox_id: 1, folder: 'INBOX', uid: 1, message_id: '<a@x>', from_addr: 'client@x.test', to_addrs: 'box2@firm.test, box1@firm.test', subject: 'hi', date: '2026-12-01 10:00:00' }]);

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.db = pool; next(); });
    app.use(require('../routes/api.mailboxes'));
    app.use(require('../routes/api.phoneComms'));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  }, 60000);
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (!pool) return;
    try { for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``); } finally { await pool.end(); }
  }, 60000);
  beforeEach(async () => {
    _resetRateLimits();
    await q('DELETE FROM channel_grants');
    await q('DELETE FROM admin_audit_log');
  });

  /** The status a call was refused with, or 'ok'. */
  const outcome = (p) => p.then(() => 'ok', (e) => { if (!e.status) throw e; return e.status; });
  const flagsOf = (s) => ({ can_read: s.includes('r'), can_send: s.includes('s'), can_manage: s.includes('m') });

  describe.each(['mailbox', 'phone_line'])('the matrix: %s', (type) => {
    const other = type === 'mailbox' ? 'phone_line' : 'mailbox';

    test.each(MATRIX)('%s (%s): own "%s", Everyone "%s" → "%s"', async (label, uid, own, all, want, through) => {
      if (own) await grant(uid, type, 1, own);
      if (all) await grant(-1, type, 1, all);
      await grant(STRANGER, type, 1, 'rsm');
      await grant(STRANGER, type, 2, 'rsm');
      await grant(-1, other, 1, 'rsm');
      await grant(uid === -1 ? 11 : uid, other, 1, 'rsm');

      const ai = /\bai\b/.test(label);
      const su = want === 'su';
      const role = uid === ATTORNEY ? 'attorney' : null;
      const flags = su ? flagsOf('rsm') : flagsOf(want);
      const extra = { ...(role ? { role } : {}), ...(through ? { through_everyone: ['can_read', 'can_send'].filter((f) => through.includes(f[4])) } : {}) };
      const once = (rows) => rows.filter((r) => Number(r.id) === 1).length;
      const everywhere = su || !!role; // the bypass reads channel 2 as well

      const check = async () => {
        expect(await mbx.getAccess(pool, uid, type, 1)).toEqual({ ...flags, su, ...extra });
        expect(await mbx.getAccess(pool, uid, type, 2)).toEqual({ ...(su ? flags : flagsOf(role ? 'r' : '')), su, ...(role ? { role } : {}) });

        const readable = await mbx.listReadable(pool, uid, type);
        expect([once(readable), readable.length]).toEqual([flags.can_read ? 1 : 0, (flags.can_read ? 1 : 0) + (everywhere ? 1 : 0)]);
        if (flags.can_read) {
          const r = readable.find((x) => Number(x.id) === 1);
          expect(r).toMatchObject({ ...flags, ...extra });
          expect(['own_read', 'own_send'].some((k) => k in r) || ('through_everyone' in r) !== !!through).toBe(false);
        }
        const sendable = await mbx.listSendable(pool, uid, type);
        expect([once(sendable), sendable.length]).toEqual([flags.can_send ? 1 : 0, (flags.can_send ? 1 : 0) + (su ? 1 : 0)]);

        if (type === 'phone_line') {
          expect((await phone.staffSendGate(pool, uid, '(313) 555-0001')).ok).toBe(flags.can_send);
          expect((await phone.staffSendGate(pool, uid, '3135550002')).ok).toBe(su);
          expect(await outcome(phone.resolveRead(pool, uid, 1))).toBe(flags.can_read ? 'ok' : flags.can_send || flags.can_manage ? 403 : 404);
          return;
        }
        const list = await mbx.listMailboxesFor(pool, uid);
        const any = flags.can_read || flags.can_send || flags.can_manage;
        expect([once(list.mailboxes), list.mailboxes.length]).toEqual([any ? 1 : 0, (any ? 1 : 0) + (everywhere ? 1 : 0)]);
        if (any) {
          const m = list.mailboxes.find((x) => x.id === 1);
          expect(m.access).toEqual({ ...flags, su, ...extra });
          // the people, and Everyone apart from them — for whoever manages the box
          expect([m.grant_count, m.grant_everyone]).toEqual(flags.can_manage ? [own ? 2 : 1, !!all] : [undefined, undefined]);
          expect('own_read' in m || 'own_send' in m).toBe(false);
        }
        const sum = await read.summary(pool, uid);
        expect(sum.viewer.can_send).toBe(flags.can_send);
        expect(once(sum.mailboxes)).toBe(flags.can_read ? 1 : 0);
        if (flags.can_read) expect(sum.mailboxes.find((x) => x.id === 1).can_send).toBe(flags.can_send);
        expect((await send.listIdentities(pool, uid)).identities.map((i) => i.id)).toEqual(su ? [1, 2] : flags.can_send ? [1] : []);
        expect(await outcome(send.resolveIdentity(pool, uid, 1))).toBe(flags.can_send ? 'ok' : flags.can_read ? 403 : 404);
        expect(await outcome(send.loadParent(pool, uid, 70))).toBe(flags.can_read ? 'ok' : 404);
        // grants alone, without the superuser bypass
        const granted = own.includes('s') || (all.includes('s') && [STAFF, ATTORNEY, SU].includes(uid));
        expect([...await mbx.grantedSendIds(pool, uid)]).toEqual(granted ? [1] : []);
        if (flags.can_read) {
          // To: box2, box1. A superuser replies as the box they hold (or Everyone gives); with none, as the first in To.
          expect((await send.replyDefaults(pool, uid, 70)).mailbox_id).toBe(granted ? 1 : su ? 2 : null);
        }
      };
      await (ai ? grantContext.run({ id: 1, levels: ['read'] }, check) : check());
    });
  });

  // one channel each: [own row on, own flags, Everyone's row on, its flags]
  describe.each(['mailbox', 'phone_line'])('a named row and Everyone on two different channels: %s', (type) => {
    test.each([[2, 's', 1, 'r'], [2, 'r', 1, 's'], [1, 's', 2, 'r'], [1, 'r', 2, 's'], [2, 'rsm', 1, 'r'], [1, 'm', 2, 'rs']])('own on %i "%s", Everyone on %i "%s"', async (mine, own, theirs, all) => {
      await grant(STAFF, type, mine, own);
      await grant(-1, type, theirs, all);
      const want = { [mine]: { ...flagsOf(own), su: false }, [theirs]: { ...flagsOf(all), su: false, through_everyone: ['can_read', 'can_send'].filter((f) => all.includes(f[4])) } };
      for (const id of [1, 2]) expect([id, await mbx.getAccess(pool, STAFF, type, id)]).toEqual([id, want[id]]);
      const having = (f) => [1, 2].filter((id) => want[id][f]);
      const ids = (rows) => rows.map((r) => Number(r.id)).sort();
      const readable = await mbx.listReadable(pool, STAFF, type);
      expect(ids(readable)).toEqual(having('can_read'));
      for (const r of readable) {
        const { su, ...flags } = want[Number(r.id)]; // eslint-disable-line no-unused-vars
        expect([r.id, r.can_read, r.can_send, r.can_manage, r.through_everyone]).toEqual([r.id, flags.can_read, flags.can_send, flags.can_manage, flags.through_everyone]);
      }
      expect(ids(await mbx.listSendable(pool, STAFF, type))).toEqual(having('can_send'));
      // these two answer for mailboxes only: a phone line's rows must not reach them
      const list = (await mbx.listMailboxesFor(pool, STAFF)).mailboxes;
      expect(list.map((m) => [m.id, m.access]).sort((a, b) => a[0] - b[0])).toEqual(type === 'mailbox' ? [[1, want[1]], [2, want[2]]] : []);
      expect([...await mbx.grantedSendIds(pool, STAFF)].map(Number)).toEqual(type === 'mailbox' ? having('can_send') : []);
    });
  });

  test('the fakes\' model answers what the engine answers, for every pair of rows and every person', async () => {
    const people = await q('SELECT user, user_auth, user_type, ai_as_staff FROM users');
    let n = 0;
    for (const own of ['', 'r', 's', 'm', 'rs', 'rsm']) {
      for (const all of ['', 'r', 's', 'rs', 'm']) {
        await q('DELETE FROM channel_grants');
        for (const { user } of people) {
          if (own) await grant(user, 'mailbox', 1, own);
          await grant(user, 'mailbox', 2, 'r');
          await grant(user, 'phone_line', 1, 'rsm');
        }
        if (all) await grant(-1, 'mailbox', 1, all);
        const T = { users: people, channel_grants: await q('SELECT * FROM channel_grants') };
        for (const uid of [...people.map((p) => p.user), UNKNOWN]) {
          const params = ['mailbox', uid, uid];
          const engine = (await q(`SELECT g.* FROM ${EG} g ORDER BY g.channel_id`, params)).map((r) => ({ ...r }));
          expect([own, all, uid, effectiveGrants(T, params).sort((a, b) => a.channel_id - b.channel_id)]).toEqual([own, all, uid, engine]);
          n += 1;
        }
      }
    }
    expect(n).toBe(6 * 5 * 8);
  });

  const tok = (user, roles = []) => jwt.sign({ sub: String(user), username: `u${user}`, user_auth: 'authorized', roles, aud: 'staff' }, process.env.JWT_SECRET);
  const call = async (method, url, { t, elev, body } = {}) => {
    const r = await fetch(base + url, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}`, ...(elev ? { 'X-SU-Elevation': elev } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, json: await r.json() };
  };
  for (const [noun, type, path] of [['mailbox', 'mailbox', 'mailboxes'], ['phone line', 'phone_line', 'phone-lines']]) {
    require('./helpers/everyoneWrites')({
      noun, call, t: tok, su: () => tok(SU, ['su']), elev: () => mintElevationToken(SU),
      url: (id) => `/api/${path}/${id}/grants`,
      setup: async () => { await grant(STAFF, type, 1, 'rm'); await grant(STRANGER, type, 1, 'r'); return { id: 1, manager: STAFF, reader: STRANGER, nobody: PLAIN }; },
      rows: () => q('SELECT * FROM channel_grants WHERE channel_type = ? ORDER BY id', [type]),
      alien: async (id) => (await grant(77, type === 'mailbox' ? 'phone_line' : 'mailbox', id, 'r')).insertId,
      alienRow: async (gid) => (await q('SELECT * FROM channel_grants WHERE id = ?', [gid]))[0],
      // the audit row is written behind the answer: wait for the third, not for ever
      audits: async () => {
        for (let i = 0; i < 100; i++) {
          const got = await q("SELECT details FROM admin_audit_log WHERE status = 'success' ORDER BY id");
          if (got.length >= 3) return got.map((r) => r.details);
          await new Promise((r) => setTimeout(r, 20));
        }
        throw new Error('the audit rows never came');
      },
    });
  }

  test('plans: at a size far beyond the firm\'s, every statement reads channel_grants by a key', async () => {
    const rows = [];
    for (const type of ['mailbox', 'phone_line']) {
      for (let ch = 1; ch <= 60; ch++) {
        rows.push([-1, type, ch, 1, 0, 0, 6]);
        for (let u = 1; u <= 50; u++) rows.push([u, type, ch, 1, 1, 0, 6]);
      }
    }
    await q('INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES ?', [rows]);
    await q('ANALYZE TABLE channel_grants, users, mailboxes, phone_lines');
    const seen = [];
    const db = { query: async (sql, p) => { if (/FROM channel_grants/.test(sql)) seen.push([sql, p]); return pool.query(sql, p); } };
    for (const type of ['mailbox', 'phone_line']) {
      for (const uid of [STAFF, ATTORNEY]) {
        await mbx.getAccess(db, uid, type, 1);
        await mbx.listReadable(db, uid, type);
      }
      await mbx.listSendable(db, STAFF, type);
    }
    await mbx.grantedSendIds(db, STAFF);
    await mbx.listMailboxesFor(db, STAFF);
    await mbx.listMailboxesFor(db, ATTORNEY);
    expect(seen).toHaveLength(4 + 4 + 2 + 1 + 2);
    const plans = [];
    for (const [sql, p] of seen) {
      const plan = await q(`EXPLAIN ${sql}`, p);
      const grants = plan.filter((r) => ['channel_grants', 'cg'].includes(r.table));
      expect(grants.length).toBeGreaterThan(0);
      for (const r of grants) {
        expect([r.table, r.type, r.key]).toEqual([r.table, expect.stringMatching(/^(const|ref|range|eq_ref)$/), expect.stringMatching(/^(uq_channel_grants_user_channel|idx_channel_grants_channel)$/)]);
        expect(Number(r.rows)).toBeLessThanOrEqual(130); // one person's rows and Everyone's, of 6120
      }
      plans.push(plan.map((r) => `${r.select_type}|${r.table}|${r.type}|${r.key}|${r.rows}`).join('  '));
    }
    if (process.env.YC_SHOW_PLANS) process.stdout.write(`${plans.map((x, i) => `${seen[i][0].replace(/\s+/g, ' ').slice(0, 90)}\n    ${x}`).join('\n')}\n`);
  });
});
