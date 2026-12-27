// tests/senderOwnership.mysql.test.js
//
/**
 * What the Channels page reads (E2b), on the REAL ENGINE:
 * services/mailboxService.js listMailboxesFor / getMailbox (`sender`),
 * senderOwners, deleteSender, the two writes that link a sender, listLinesFor.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * A scratch MySQL 8.4 and a `*_test` database of this twin's own. It builds the
 * TABLES below from ref/database.sql, keys included (dropping them first), and
 * drops them when done.
 *
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/<name>_test npx jest --runInBand tests/senderOwnership.mysql.test.js
 *
 *   states   a mailbox's sender, state by state, and who is told;
 *   owners   a sender's kind and mailboxes; a hold; other spellings of an address;
 *   delete   refused while linked; a link and a delete at once, both ways round;
 *   worlds   random mailboxes, links and senders, several seeds: `sender`, the
 *            owners, the rule in plain JS and what the send gate enforces agree
 *            for every sender and mailbox;
 *   lines    grant counts, and the lines managed but not readable;
 *   plans    keys.
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'sender-ownership-test-secret';

const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[senderOwnership.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['users', 'mailboxes', 'phone_lines', 'channel_grants', 'email_credentials'];

const STAFF = 5; const ATTORNEY = 1; const SU = 6; const DISABLED = 8; const STRANGER = 9; const EVERYONE = -1;

maybe('whose a sender is, on real MySQL', () => {
  const mysql = require('mysql2/promise');
  const { build } = require('./helpers/commsArchiveSchema');
  const grantContext = require('../lib/mcpGrantContext');
  const mbx = require('../services/mailboxService');

  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const sender = (id, email, over = {}) => q('INSERT INTO email_credentials SET ?', [{ id, email, provider: 'smtp', smtp_host: 'h', smtp_port: 587, smtp_user: 'login-name', smtp_pass: 'cipher', from_name: `N${id}`, signature_html: '<b>sig</b>', ...over }]);
  const box = (id, address, link = null, active = 1) => q('INSERT INTO mailboxes SET ?', [{ id, address, domain: 'firm.test', imap_host: 'h', imap_user: 'u', active, send_credential_id: link, ingest_folders: '{}' }]);
  const line = (id, over = {}) => q('INSERT INTO phone_lines SET ?', [{ id, phone_number: `313555000${id}`, provider: 'quo', display_name: `L${id}`, credential_id: 1, provider_id: 'PNx', ...over }]);
  const grant = (user, id, flags = 's', type = 'mailbox') => q('INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES (?, ?, ?, ?, ?, ?, 6)',
    [user, type, id, ...['r', 's', 'm'].map((f) => (flags.includes(f) ? 1 : 0))]);
  const wipe = async () => { for (const t of ['mailboxes', 'channel_grants', 'email_credentials', 'phone_lines']) await q(`DELETE FROM ${t}`); };

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectTimeout: 8000, connectionLimit: 6 });
    pool.pool.on('connection', (c) => { c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}', foreign_key_checks = 0, innodb_lock_wait_timeout = 5, lock_wait_timeout = 10`); });
    await build(pool, TABLES);
    for (const [user, roles, auth] of [[STAFF, 'staff', 'authorized'], [ATTORNEY, 'staff,attorney', 'authorized'], [SU, 'it,admin,su', 'authorized'], [DISABLED, 'staff', 'disabled'], [STRANGER, 'staff', 'authorized']]) {
      await q('INSERT INTO users SET ?', [{ user, username: `u${user}`, user_name: `U${user}`, user_fname: 'f', user_lname: 'l', user_initials: 'x', user_auth: auth, ringcentral: 0, roles }]);
    }
  }, 60000);
  afterAll(async () => {
    if (!pool) return;
    try { for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``); } finally { await pool.end(); }
  }, 60000);
  beforeEach(wipe);

  const sendersOf = async (uid) => new Map((await mbx.listMailboxesFor(pool, uid)).mailboxes.map((m) => [m.id, m.sender]));
  const N = (id, email, over = {}) => ({ id, email, from_name: `N${id}`, provider: 'smtp', candidate_id: null, ...over });
  const NOBODY = { id: null, email: null, from_name: null, provider: null, candidate_id: null };

  describe('a mailbox\'s sender', () => {
    test('state by state; a switched-off mailbox and two on one sender like any other', async () => {
      await sender(1, 'office@firm.test'); await sender(2, 'free@firm.test', { provider: 'gmail' }); await sender(3, 'gone-link@firm.test');
      await sender(4, 'news@firm.test', { bulk_ok: 1 }); await sender(5, 'both@firm.test');
      await box(1, 'office@firm.test', 1);
      await box(2, 'alias@firm.test', 1, 0);
      await box(3, 'free@firm.test', null, 0);
      await box(4, 'reader@firm.test');
      await box(5, 'dead@firm.test', 99);
      await box(6, 'gone-link@firm.test', 99);
      await box(7, 'news@firm.test');       // a marketing sender is no mailbox's
      await box(8, 'both@firm.test', 1);    // links elsewhere while a sender has its address
      const want = {
        1: { state: 'linked', ...N(1, 'office@firm.test') },
        2: { state: 'linked_other_address', ...N(1, 'office@firm.test') },
        3: { state: 'unlinked_same_address', ...N(2, 'free@firm.test', { provider: 'gmail', candidate_id: 2 }) },
        4: { state: 'none', ...NOBODY },
        5: { state: 'missing', ...NOBODY },
        6: { state: 'missing', ...NOBODY, candidate_id: 3 },
        7: { state: 'none', ...NOBODY },
        8: { state: 'linked_other_address', ...N(1, 'office@firm.test', { candidate_id: 5 }) },
      };
      expect(Object.fromEntries(await sendersOf(SU))).toEqual(want);
      for (const id of Object.keys(want)) expect((await mbx.getMailbox(pool, id, { su: true })).sender).toEqual(want[id]);
      // a manager reads the same of the mailboxes they manage
      for (const id of Object.keys(want)) await grant(STAFF, id, 'm');
      expect(Object.fromEntries(await sendersOf(STAFF))).toEqual(want);
    });

    test('the same address is the columns\' own question: case, accents and trailing look-alikes; the Kelvin sign is another letter', async () => {
      const PAIRS = [['Ren\u00e9@firm.test', 'rene@firm.test', true], ['UP@FIRM.TEST', 'up@firm.test', true], ['\u017filk@firm.test', 'silk@firm.test', true], ['mi\u212ae@firm.test', 'mike@firm.test', false]];
      for (const [i, [email, address]] of PAIRS.entries()) { await sender(i + 1, email); await box(i + 1, address, i + 1); await box(i + 11, `x${i}@firm.test`); }
      let got = await sendersOf(SU);
      expect(PAIRS.map((_, i) => got.get(i + 1).state)).toEqual(PAIRS.map((p) => (p[2] ? 'linked' : 'linked_other_address')));
      await q('UPDATE mailboxes SET send_credential_id = NULL');
      got = await sendersOf(SU);
      expect(PAIRS.map((_, i) => got.get(i + 1).state)).toEqual(PAIRS.map((p) => (p[2] ? 'unlinked_same_address' : 'none')));
      const owners = await mbx.senderOwners(pool);
      expect(PAIRS.map((_, i) => owners.get(i + 1).kind)).toEqual(PAIRS.map((p) => (p[2] ? 'mailbox' : 'open')));
    });

    test('who is told: a superuser and whoever manages the box; not a reader, a sender, an attorney; no other column of either row for a manager', async () => {
      await sender(1, 'office@firm.test');
      await box(1, 'office@firm.test', 1);
      await box(2, 'other@firm.test', 1);
      await grant(STAFF, 1, 'rs'); await grant(STAFF, 2, 'm');
      await grant(ATTORNEY, 2, 'm');
      for (const uid of [STAFF, ATTORNEY]) {
        const { mailboxes } = await mbx.listMailboxesFor(pool, uid);
        expect(mailboxes.map((m) => [m.id, 'sender' in m])).toEqual([[1, false], [2, true]]);
        expect(Object.keys(mailboxes[1]).sort()).toEqual(['access', 'active', 'address', 'color', 'display_name', 'domain', 'grant_count', 'grant_everyone', 'id', 'provider_password', 'sender']);
        expect(Object.keys(mailboxes[0]).sort()).toEqual(['access', 'active', 'address', 'color', 'display_name', 'domain', 'id']);
      }
      const su = await mbx.listMailboxesFor(pool, SU);
      expect(Object.keys(su.mailboxes[0]).filter((k) => /sender/.test(k))).toEqual(['sender']);
      expect(su.mailboxes[0]).toMatchObject({ send_credential_id: 1, send_credential_email: 'office@firm.test' });
      expect(JSON.stringify(su)).not.toMatch(/login-name|cipher|sig/);
      await grantContext.run({ id: 1, levels: ['read'] }, async () => expect((await mbx.listMailboxesFor(pool, SU)).mailboxes).toEqual([]));
    });
  });

  test('a sender: a mailbox\'s, open, or marketing with its hold', async () => {
    await sender(1, 'office@firm.test'); await sender(2, 'print@firm.test'); await sender(3, 'panel@firm.test');
    await sender(4, 'news@firm.test', { bulk_ok: 1, held_at: '2026-12-01 10:00:00', held_reason: 'too many complaints' });
    await sender(5, 'letter@firm.test', { bulk_ok: 1 });
    await box(1, 'office@firm.test', 1); await box(2, 'alias@firm.test', 1); await box(3, 'panel@firm.test', null, 0); await box(4, 'news@firm.test', 4);
    expect(Object.fromEntries(await mbx.senderOwners(pool))).toEqual({
      1: { kind: 'mailbox', mailboxes: [{ id: 1, address: 'office@firm.test', how: 'linked', same_address: true }, { id: 2, address: 'alias@firm.test', how: 'linked', same_address: false }] },
      2: { kind: 'open', mailboxes: [] },
      3: { kind: 'mailbox', mailboxes: [{ id: 3, address: 'panel@firm.test', how: 'same_address', same_address: true }] },
      4: { kind: 'marketing', mailboxes: [], held_at: new Date('2026-12-01T10:00:00Z'), held_reason: 'too many complaints' },
      5: { kind: 'marketing', mailboxes: [], held_at: null, held_reason: null },
    });
  });

  describe('deleting a sender', () => {
    const ROW = { id: 1, email: 'office@firm.test' };
    const left = async () => (await q('SELECT id FROM email_credentials ORDER BY id')).map((r) => r.id);
    const linkOf = async (id) => (await q('SELECT send_credential_id FROM mailboxes WHERE id = ?', [id]))[0]?.send_credential_id;
    // Whatever a test that failed half way left stopped goes on and ends here: an
    // open transaction would hold the next test's DELETE and the last DROP.
    const started = []; const gates = [];
    afterEach(async () => { gates.splice(0).forEach((go) => go()); await Promise.all(started.splice(0)); });
    const outcome = (p) => {
      const end = p.then((v) => ({ v }), (e) => ({ status: e.status, code: e.code, message: e.message }));
      started.push(end);
      return end;
    };
    const soon = (p, ms) => {
      let timer;
      const late = new Promise((r) => { timer = setTimeout(() => r('still waiting'), ms); });
      return Promise.race([p, late]).finally(() => clearTimeout(timer));
    };

    /** The pool, but its transactions stop before the statement `re` matches: {db, reached, go}. */
    function stopping(re) {
      let reach; let go;
      const reached = new Promise((r) => { reach = r; });
      const gate = new Promise((r) => { go = r; });
      gates.push(go);
      const db = {
        query: (...a) => pool.query(...a),
        getConnection: async () => {
          const c = await pool.getConnection();
          return {
            beginTransaction: () => c.beginTransaction(), commit: () => c.commit(), rollback: () => c.rollback(), release: () => c.release(), destroy: () => c.destroy(),
            query: async (sql, p) => { if (re.test(sql)) { reach(); await gate; } return c.query(sql, p); },
          };
        },
      };
      return { db, reached, go };
    }

    test('refused while a mailbox links to it, switched off or not, naming each; nothing deleted', async () => {
      await sender(1, 'office@firm.test'); await sender(2, 'print@firm.test');
      await box(1, 'other@firm.test', 1, 0);
      expect(await outcome(mbx.deleteSender(pool, ROW))).toEqual({ status: 409, code: undefined,
        message: 'office@firm.test is the sender of the mailbox other@firm.test, so it was not deleted. Choose another sender for that mailbox, or switch its sending off, first.' });
      await box(2, 'b@firm.test', 1); await box(3, 'c@firm.test', 1); await box(4, 'd@firm.test', 2);
      expect((await outcome(mbx.deleteSender(pool, ROW))).message).toBe('office@firm.test is the sender of the mailboxes other@firm.test, b@firm.test and c@firm.test, so it was not deleted. '
        + 'Choose another sender for those mailboxes, or switch their sending off, first.');
      expect(await left()).toEqual([1, 2]);
    });

    test('a mailbox that only has its address does not hold it; one already gone is false', async () => {
      await sender(1, 'office@firm.test'); await sender(2, 'print@firm.test');
      await box(1, 'office@firm.test');
      expect(await mbx.deleteSender(pool, ROW)).toBe(true);
      expect(await left()).toEqual([2]);
      expect(await mbx.deleteSender(pool, ROW)).toBe(false);
    });

    test('a link under way when the delete comes: the delete waits for it, then is refused', async () => {
      await sender(1, 'office@firm.test'); await box(1, 'office@firm.test');
      const { db, reached, go } = stopping(/FROM email_credentials[\s\S]*FOR SHARE/);
      const link = outcome(mbx.updateMailbox(db, 1, { send_credential_id: 1 }, { su: true }));
      expect(await soon(reached.then(() => 'written'), 4000)).toBe('written');
      const del = outcome(mbx.deleteSender(pool, ROW));
      expect(await soon(del, 400)).toBe('still waiting');
      go();
      expect((await link).v.mailbox.sender.state).toBe('linked');
      expect((await del).status).toBe(409);
      expect([await left(), await linkOf(1)]).toEqual([[1], 1]);
    }, 20000);

    test.each([
      ['a link', async () => { await box(1, 'office@firm.test'); return () => mbx.updateMailbox(pool, 1, { send_credential_id: 1 }, { su: true }); }, null],
      ['a new mailbox', async () => () => mbx.createMailbox(pool, { address: 'office@firm.test', imap_host: 'imap.firm.test', imap_user: 'u', send_credential_id: 1 }), undefined],
    ])('a delete under way when %s comes: it waits, then is refused, and nothing points at the deleted sender', async (_, arrange, stored) => {
      await sender(1, 'office@firm.test');
      const act = await arrange();
      const { db, reached, go } = stopping(/^DELETE FROM email_credentials/);
      const del = outcome(mbx.deleteSender(db, ROW));
      expect(await soon(reached.then(() => 'checked'), 4000)).toBe('checked');
      const link = outcome(act());
      expect(await soon(link, 400)).toBe('still waiting');
      go();
      expect(await del).toEqual({ v: true });
      expect(await link).toMatchObject({ status: 400, message: 'send_credential_id 1 is not an email_credentials row' });
      expect([await left(), (await q('SELECT send_credential_id FROM mailboxes'))[0]?.send_credential_id]).toEqual([[], stored]);
    }, 20000);
  });

  describe('generated worlds', () => {
    const rng = (seed) => { let s = seed; return (n) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor((s / 2147483648) * n); }; };
    // the same address to the engine, spelled apart: [as a mailbox, as a sender]
    const NAMES = [['ann@firm.test', 'ANN@firm.test'], ['bob@firm.test', 'bob@firm.test'], ['rene@firm.test', 'Ren\u00e9@Firm.test'], ['dov@firm.test', 'dov@firm.test'], ['silk@firm.test', '\u017filk@firm.test'], ['fay@firm.test', 'Fay@firm.test']];

    test.each([1, 2, 3, 4, 5, 6])('seed %i: `sender` = the owners = the rule in plain words = what the gate enforces', async (seed) => {
      const r = rng(seed * 7919);
      const states = new Set(); const kinds = new Set();
      for (let round = 0; round < 6; round++) {
        await wipe();
        const S = []; const M = [];
        for (let i = 0; i < NAMES.length; i++) {
          if (r(4) === 0) continue;
          const s = { id: i + 1, name: i, email: NAMES[i][1], bulk: r(6) === 0 };
          S.push(s); await sender(s.id, s.email, { bulk_ok: s.bulk ? 1 : 0 });
        }
        for (let i = 0; i < 8; i++) {
          if (r(4) === 0) continue;
          const m = { id: i + 1, name: i < NAMES.length ? i : -1, address: i < NAMES.length ? NAMES[i][0] : `extra${i}@firm.test`, link: r(2) ? (r(3) ? i + 1 : r(NAMES.length) + 1) : null };
          M.push(m); await box(m.id, m.address, m.link, r(4) ? 1 : 0);
        }
        const at = [seed, round];
        const owners = await mbx.senderOwners(pool);
        const of = await sendersOf(SU);
        expect([...at, [...owners.keys()].sort()]).toEqual([...at, S.map((s) => s.id)]);
        const belongs = (s, m) => !s.bulk && (m.link === s.id || m.name === s.name);

        for (const s of S) {
          const o = owners.get(s.id);
          const mine = M.filter((m) => belongs(s, m));
          expect([...at, s.id, o.kind, o.mailboxes]).toEqual([...at, s.id, s.bulk ? 'marketing' : mine.length ? 'mailbox' : 'open',
            mine.map((m) => ({ id: m.id, address: m.address, how: m.link === s.id ? 'linked' : 'same_address', same_address: m.name === s.name }))]);
          kinds.add(o.kind);
          // the gate: open to a person with nothing = no mailbox; Send on all the others opens nothing, on the owners' it does
          const may = async (ids) => {
            await q('DELETE FROM channel_grants');
            for (const id of ids) await grant(STAFF, id);
            return (await mbx.staffEmailSenderIdGate(pool, STAFF, s.id)).ok;
          };
          const ids = o.mailboxes.map((m) => m.id);
          expect([...at, s.id, await may([])]).toEqual([...at, s.id, o.kind !== 'mailbox']);
          if (o.kind !== 'mailbox') continue;
          expect([...at, s.id, await may(M.map((m) => m.id).filter((id) => !ids.includes(id))), await may(ids)]).toEqual([...at, s.id, false, true]);
        }
        for (const m of M) {
          const has = of.get(m.id);
          states.add(has.state);
          const link = S.find((s) => s.id === m.link) || null;
          const own = S.find((s) => s.name === m.name && !s.bulk) || null;
          const state = m.link == null ? (own ? 'unlinked_same_address' : 'none') : !link ? 'missing' : link.name === m.name ? 'linked' : 'linked_other_address';
          const shown = m.link == null ? own : link;
          expect([...at, m.id, has]).toEqual([...at, m.id, { state, ...(shown ? N(shown.id, shown.email) : NOBODY), candidate_id: own && own !== link ? own.id : null }]);
          // the senders the mailbox names = the senders that name the mailbox
          const named = [...new Set([has.id, has.candidate_id])].filter((id) => id != null && owners.get(id).kind !== 'marketing').sort();
          expect([...at, m.id, named]).toEqual([...at, m.id, [...owners].filter(([, o]) => o.mailboxes.some((b) => b.id === m.id)).map(([id]) => id).sort()]);
        }
      }
      expect([...kinds].sort()).toEqual(['mailbox', 'marketing', 'open']);
      expect([...states].sort()).toEqual(['linked', 'linked_other_address', 'missing', 'none', 'unlinked_same_address']);
    }, 60000);
  });

  describe('phone lines', () => {
    test('a superuser: every line with who is on it — people, a disabled one too, and Everyone apart; a mailbox\'s grants on the same id do not count', async () => {
      await line(1); await line(2, { active: 0 }); await line(3);
      await grant(STAFF, 1, 'r', 'phone_line'); await grant(DISABLED, 1, 's', 'phone_line'); await grant(EVERYONE, 1, 'r', 'phone_line');
      await grant(EVERYONE, 2, 'rs', 'phone_line'); await grant(STAFF, 3, 'r'); await grant(EVERYONE, 3, 'r');
      const { su, lines, managed } = await mbx.listLinesFor(pool, SU);
      expect([su, managed]).toEqual([true, []]);
      expect(lines.map((l) => [l.id, l.active, l.grant_count, l.grant_everyone])).toEqual([[1, true, 2, true], [2, false, 0, true], [3, true, 0, false]]);
      expect(lines[0]).toEqual({ id: 1, phone_number: '3135550001', display_name: 'L1', provider: 'quo', active: true, mms_capable: false, can_read: true, can_send: true, can_manage: true, grant_count: 2, grant_everyone: true });
      // the same three grants on a mailbox: the same two numbers
      await box(1, 'a@firm.test'); await q('DELETE FROM channel_grants WHERE channel_type = ?', ['mailbox']);
      await grant(STAFF, 1, 'r'); await grant(DISABLED, 1, 's'); await grant(EVERYONE, 1, 'r');
      expect((await mbx.listMailboxesFor(pool, SU)).mailboxes[0]).toMatchObject({ grant_count: 2, grant_everyone: true });
    });

    test('anyone else: `lines` is what they read, counts only where they manage; managed but not readable stands apart', async () => {
      for (const id of [1, 2, 3, 4]) await line(id);
      await grant(STAFF, 1, 'rm', 'phone_line'); await grant(STAFF, 2, 'm', 'phone_line'); await grant(STAFF, 3, 'r', 'phone_line');
      await grant(STAFF, 4, 'm', 'phone_line'); await grant(EVERYONE, 4, 's', 'phone_line'); await grant(STRANGER, 2, 'rsm', 'phone_line');
      const { su, lines, managed } = await mbx.listLinesFor(pool, STAFF);
      expect(su).toBe(false);
      expect(lines.map(({ grant_count, grant_everyone, ...l }) => l)).toEqual(await mbx.listReadable(pool, STAFF, 'phone_line')); // eslint-disable-line no-unused-vars
      expect(lines.map((l) => [l.id, l.grant_count, l.grant_everyone])).toEqual([[1, 1, false], [3, undefined, undefined]]);
      expect('grant_count' in lines[1] || 'grant_everyone' in lines[1]).toBe(false);
      expect(managed).toEqual([
        { id: 2, phone_number: '3135550002', display_name: 'L2', provider: 'quo', active: true, mms_capable: false, can_read: false, can_send: false, can_manage: true, grant_count: 2, grant_everyone: false },
        { id: 4, phone_number: '3135550004', display_name: 'L4', provider: 'quo', active: true, mms_capable: false, can_read: false, can_send: true, can_manage: true, through_everyone: ['can_send'], grant_count: 1, grant_everyone: true },
      ]);
      // an attorney reads every line, so nothing stands apart
      await grant(ATTORNEY, 2, 'm', 'phone_line');
      const ss = await mbx.listLinesFor(pool, ATTORNEY);
      expect([ss.managed, ss.lines.map((l) => [l.id, l.grant_count])]).toEqual([[], [[1, undefined], [2, 3], [3, undefined], [4, undefined]]]);
      for (const uid of [null, 'x', DISABLED]) expect(await mbx.listLinesFor(pool, uid)).toEqual({ su: false, lines: [], managed: [] });
    });
  });

  test('plans: far beyond the firm\'s size, senders are found by key from a mailbox, and grants by theirs', async () => {
    const S = []; const M = []; const L = []; const G = [];
    for (let i = 1; i <= 200; i++) {
      S.push([i, `s${i}@firm.test`, 'h', 587, 'u', 'p', 'smtp', 'N']);
      M.push([i, `s${i}@firm.test`, 'firm.test', 'h', 'u', i, '{}']);
      L.push([i, String(3135550000 + i), 'quo', 1]);
      for (let u = 1; u <= 30; u++) for (const t of ['mailbox', 'phone_line']) G.push([u, t, i, 1, 1, u === STAFF ? 1 : 0, 6]);
    }
    await q('INSERT INTO email_credentials (id, email, smtp_host, smtp_port, smtp_user, smtp_pass, provider, from_name) VALUES ?', [S]);
    await q('INSERT INTO mailboxes (id, address, domain, imap_host, imap_user, send_credential_id, ingest_folders) VALUES ?', [M]);
    await q('INSERT INTO phone_lines (id, phone_number, provider, credential_id) VALUES ?', [L]);
    await q('INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES ?', [G]);
    await q('ANALYZE TABLE channel_grants, users, mailboxes, email_credentials, phone_lines');
    const seen = [];
    const db = { query: async (sql, p) => { seen.push([sql, p]); return pool.query(sql, p); } };
    await mbx.listMailboxesFor(db, SU);
    await mbx.listMailboxesFor(db, STAFF);
    await mbx.listMailboxesFor(db, ATTORNEY);
    await mbx.listLinesFor(db, SU);
    await mbx.listLinesFor(db, STAFF);
    await mbx.senderOwners(db);
    const plans = [];
    for (const [sql, p] of seen.filter(([s]) => /own_sender_id|AS grant_count|AS linked/.test(s))) {
      const plan = await q(`EXPLAIN ${sql}`, p);
      if (process.env.YC_SHOW_PLANS) process.stdout.write(`${plan.map((r) => `${plans.length} ${r.select_type}|${r.table}|${r.type}|${r.key}|${r.rows}`).join('\n')}\n`);
      plans.push(plan);
    }
    expect(plans).toHaveLength(6);
    for (const [i, plan] of plans.entries()) {
      const of = (t) => plan.find((r) => r.table === t);
      if (i < 3) expect([of('ec').type, of('ec').key, of('own').type, of('own').key]).toEqual(['eq_ref', 'PRIMARY', 'eq_ref', 'idx_email']);
      for (const g of plan.filter((r) => ['cg', 'channel_grants'].includes(r.table))) expect([i, g.type]).toEqual([i, expect.stringMatching(/^(ref|range|eq_ref)$/)]);
      // the owners: each table read once; the join is an OR of two columns, one without an index (as in the gate's list)
      if (i === 5) expect(plan.map((r) => [r.table, Number(r.rows) <= 200])).toEqual([['ec', true], ['m', true]]);
    }
  });
});
