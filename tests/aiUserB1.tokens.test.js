// tests/aiUserB1.tokens.test.js
//
// AI user B1 — services/mcpOauthTokens.js for a connection that acts as an AI
// user, over a SCRIPTED database (ref/MCP_OAUTH_DESIGN.md §14.11).
//
// What a script can show: which statements are sent and in what order, that a
// refusal is decided before any write, which rows are locked first, what the
// answer holds. What MySQL does with those statements — the locks, the
// column that is not there, a value's type — is the twin's:
// tests/aiUserB1.mysql.test.js. This file is what runs where no scratch
// server is set (CI).
//
// The world: users 5 and 6 are superusers, 7 is staff, 9 and 10 are AI users
// (10 not shown as staff), 11 is a disabled AI user. A users read hands back
// only the columns its statement selects.
//
// Only `//` comments in this file.
'use strict';

const crypto = require('crypto');

const HOST = 'app.example.test';
const CLIENT = 'https://ai.example.test/oauth/client.json';
const TOKEN = 'ycoa_' + 'K'.repeat(22);   // the shape of a token; never a real one
const REQUEST = 'Rq'.repeat(11);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

const USERS = () => ({
  5: { user: 5, username: 'second.root', user_name: 'Second Root', user_type: 1, user_auth: 'authorized', roles: 'staff,su', ai_as_staff: 0, password_version: 0 },
  6: { user: 6, username: 'root.person', user_name: 'Root Person', user_type: 1, user_auth: 'authorized', roles: 'it,admin,staff,su', ai_as_staff: 0, password_version: 0 },
  7: { user: 7, username: 'staff.person', user_name: 'Staff Person', user_type: 1, user_auth: 'authorized', roles: 'staff', ai_as_staff: 0, password_version: 0 },
  9: { user: 9, username: 'ai-1', user_name: 'Helper Bot', user_type: 2, user_auth: 'authorized', roles: 'staff', ai_as_staff: 1, password_version: 0 },
  10: { user: 10, username: 'ai-2', user_name: 'Quiet Bot', user_type: 2, user_auth: 'authorized', roles: 'staff', ai_as_staff: 0, password_version: 0 },
  11: { user: 11, username: 'ai-3', user_name: 'Off Bot', user_type: 2, user_auth: 'disabled', roles: 'staff', ai_as_staff: 1, password_version: 0 },
});
const GRANT = (over = {}) => ({ id: 41, user_id: 9, approved_by: 6, mcp_client_id: 3, resource: `https://${HOST}/mcp`, host: HOST, jwt_version: 1, redirect_uri: 'https://ai.example.test/cb', created_at: null, last_used_at: null, revoked_at: null, revoked_reason: null, ...over });

// Only the keys of `row` that the statement's select list names.
function selected(sql, row) {
  const list = /^SELECT (.*?) FROM /.exec(sql)[1];
  return Object.fromEntries(Object.entries(row).filter(([k]) => new RegExp(`(^|[ ,.])${k}(,|$| )`).test(list)));
}

function world(over = {}) {
  const w = {
    users: USERS(), grants: [GRANT()], levels: { 41: ['read'] }, settings: {}, request: { id: 8, mcp_client_id: 3, redirect_uri: 'https://ai.example.test/cb', resource: `https://${HOST}/mcp`, host: HOST, state: 'st-1', used_at: null, expired: 0 },
    noColumn: false, sent: [], writes: [], locks: [], tx: [], ...over,
  };
  const grantOut = (g) => { const row = { ...g }; if (w.noColumn) delete row.approved_by; return row; };
  const conn = {
    async beginTransaction() { w.tx.push('begin'); }, async commit() { w.tx.push('commit'); }, async rollback() { w.tx.push('rollback'); }, release() {}, destroy() {},
    async query(sql, params = []) {
      const f = String(sql).replace(/\s+/g, ' ').trim();
      w.sent.push(f);
      let m;
      if ((m = /^SELECT ([\w, ]+) FROM users WHERE user = \?( FOR (SHARE|UPDATE))?$/.exec(f))) {
        if (m[3]) w.locks.push(`${m[3]} ${params[0]}`);
        const u = w.users[params[0]];
        return [u ? [selected(f, u)] : [], []];
      }
      if (/^SELECT [\w, ]+ FROM users WHERE user IN \(\?\)$/.test(f)) return [params[0].filter((id) => w.users[id]).map((id) => selected(f, w.users[id])), []];
      if (f.startsWith("SELECT user, user_name, user_type, ai_as_staff FROM users WHERE user_auth LIKE 'authorized%' AND ")) {
        expect(f).toContain(require('../lib/userKind').aiSql());
        expect(f).toMatch(/ORDER BY user_name, user$/);
        return [w.aiListRows || Object.values(w.users).filter((u) => u.user_type === 2 && u.user_auth.startsWith('authorized')).sort((a, b) => a.user_name.localeCompare(b.user_name)).map((u) => selected(f, u)), []];
      }
      if (f.startsWith('SELECT grant_id, (expires_at <= UTC_TIMESTAMP()) AS expired FROM mcp_tokens WHERE token_hash = ?')) return [params[0] === sha(TOKEN) ? [{ grant_id: 41, expired: 0 }] : [], []];
      if (f.startsWith('SELECT g.*, c.client_id AS client_url, c.client_name FROM mcp_grants g')) { const g = w.grants.find((x) => x.id === params[0]); return [g ? [{ ...grantOut(g), client_url: CLIENT, client_name: 'Example AI' }] : [], []]; }
      if (f === 'SELECT * FROM mcp_grants WHERE id = ? FOR UPDATE') { const g = w.grants.find((x) => x.id === params[0]); return [g ? [grantOut(g)] : [], []]; }
      // replacePassword: a person's own live grants; the live grants of AI users, whole; each locked by id
      if (f === 'SELECT id FROM mcp_grants WHERE user_id = ? AND revoked_at IS NULL ORDER BY id') return [w.grants.filter((g) => g.user_id === params[0] && !g.revoked_at).map((g) => ({ id: g.id })), []];
      if (f.startsWith('SELECT g.* FROM mcp_grants g JOIN users u ON u.user = g.user_id WHERE g.revoked_at IS NULL AND ')) {
        expect(f).toBe(`SELECT g.* FROM mcp_grants g JOIN users u ON u.user = g.user_id WHERE g.revoked_at IS NULL AND ${require('../lib/userKind').aiSql('u')} ORDER BY g.id`);
        return [w.grants.filter((g) => !g.revoked_at && w.users[g.user_id] && w.users[g.user_id].user_type === 2).map(grantOut), []];
      }
      if (f === 'SELECT id, revoked_at FROM mcp_grants WHERE id = ? FOR UPDATE') { const g = w.grants.find((x) => x.id === params[0]); return [g ? [{ id: g.id, revoked_at: g.revoked_at }] : [], []]; }
      if (f === 'SELECT client_id FROM mcp_clients WHERE id = ?') return [[{ client_id: CLIENT }], []];
      if (f.startsWith('SELECT level FROM mcp_grant_levels WHERE grant_id = ? AND removed_at IS NULL')) return [(w.levels[params[0]] || []).map((level) => ({ level })), []];
      if (f === 'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)') return [params[0].filter((k) => w.settings[k] != null).map((k) => ({ key: k, value: w.settings[k] })), []];
      if (f.startsWith('SELECT *, (expires_at <= UTC_TIMESTAMP()) AS expired FROM mcp_auth_requests WHERE request_hash = ? FOR UPDATE')) return [params[0] === sha(REQUEST) && w.request ? [{ ...w.request }] : [], []];
      // listGrants
      if (f.startsWith('SELECT g.*, u.username, u.user_auth, u.roles, u.user_type,')) {
        w.listSql = f; w.listParams = params;
        return [w.grants.map((g) => ({ ...grantOut(g), ...selected('SELECT username, user_auth, roles, user_type FROM x', w.users[g.user_id] || {}), client_id: CLIENT, client_name: 'Example AI', has_key: 1 })).sort((a, b) => b.id - a.id), []];
      }
      if (f.startsWith('SELECT grant_id, level, expires_at FROM mcp_grant_levels')) return [params[0].flatMap((id) => (w.levels[id] || []).map((level) => ({ grant_id: id, level, expires_at: level === 'dev' ? 'later' : null }))), []];
      if (f.startsWith('SELECT grant_id, expires_at, (removed_at IS NOT NULL) AS removed')) return [params[0].filter((id) => (w.levels[id] || []).includes('dev')).map((id) => ({ grant_id: id, expires_at: 'later', removed: 0, live: 1 })), []];
      if (/^(UPDATE|INSERT)/.test(f)) {
        if (w.noColumn && /approved_by/.test(f)) { const e = new Error("Unknown column 'approved_by' in 'field list'"); e.code = 'ER_BAD_FIELD_ERROR'; e.sqlMessage = e.message; throw e; }
        if (w.failInsert && f.startsWith('INSERT INTO mcp_grants')) throw w.failInsert;
        w.writes.push({ sql: f, params });
        return [{ insertId: 77, affectedRows: 1 }, []];
      }
      throw new Error('unscripted SQL: ' + f.slice(0, 120));
    },
  };
  w.db = { getConnection: async () => conn, query: conn.query };
  w.conn = conn;
  return w;
}

describe('a connection that acts as an AI user (scripted database)', () => {
  let T;
  beforeEach(() => { process.env.JWT_VERSION = '1'; jest.resetModules(); T = require('../services/mcpOauthTokens'); jest.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => { delete process.env.JWT_VERSION; jest.restoreAllMocks(); });
  const use = (w, mode = 'on') => T.resolveAccess(w.db, { token: TOKEN, host: HOST, mode });

  describe('what it may ever hold, and who approved it', () => {
    test('AI_LEVELS is read and write, frozen: never dev, never send', () => {
      expect([...T.AI_LEVELS]).toEqual(['read', 'write']);
      expect(Object.isFrozen(T.AI_LEVELS)).toBe(true);
    });

    test('approverOf: the number in approved_by; null for NULL, for a row read without the column, for no row', () => {
      expect([T.approverOf({ approved_by: 6 }), T.approverOf({ approved_by: '6' }), T.approverOf({ approved_by: 0 })]).toEqual([6, 6, 0]);
      expect([T.approverOf({ approved_by: null }), T.approverOf({}), T.approverOf(null), T.approverOf(undefined)]).toEqual([null, null, null, null]);
    });

    test('actorProblem: a person approved by nobody asks nothing more — no statement is sent', async () => {
      const w = world();
      expect(await T.actorProblem(w.conn, { user_id: 7 }, { user_auth: 'authorized', user_type: 1 })).toBeNull();
      expect(await T.actorProblem(w.conn, { user_id: 7, approved_by: null }, { user_auth: 'authorized', user_type: 1 })).toBeNull();
      expect(w.sent).toEqual([]);
    });

    test('actorProblem: the two pairs this code never writes are dead, before the approver is even read', async () => {
      const w = world();
      expect(await T.actorProblem(w.conn, { approved_by: null }, { user_type: 2 })).toEqual({ reason: 'grant_actor_mismatch' });
      expect(await T.actorProblem(w.conn, {}, { user_type: 2 })).toEqual({ reason: 'grant_actor_mismatch' });
      expect(await T.actorProblem(w.conn, { approved_by: 6 }, { user_type: 1 })).toEqual({ reason: 'grant_actor_mismatch' });
      expect(await T.actorProblem(w.conn, { approved_by: 6 }, { user_type: 0 })).toEqual({ reason: 'grant_actor_mismatch' });
      expect(w.sent).toEqual([]);
    });

    test('actorProblem: an AI user\'s passes only while the approver, read NOW, is an active superuser — and names no revoke', async () => {
      const ask = (w, by = 6) => T.actorProblem(w.conn, { approved_by: by }, { user_type: 2 });
      const ok = world();
      expect(await ask(ok)).toBeNull();
      expect(ok.sent).toEqual(['SELECT user_auth, roles, user_type FROM users WHERE user = ?']);
      for (const [what, change] of [
        ['no longer a superuser', (u) => { u[6].roles = 'it,admin,staff'; }],
        ['disabled', (u) => { u[6].user_auth = 'disabled'; }],
        ['not yet authorized', (u) => { u[6].user_auth = 'unauthorized'; }],
        ['gone', (u) => { delete u[6]; }],
        ['an AI user that somehow holds su', (u) => { u[6].user_type = 2; }],
      ]) {
        const w = world(); change(w.users);
        expect([what, await ask(w)]).toEqual([what, { reason: 'approver_not_superuser' }]);
      }
      // the approver named is the one read: another superuser's standing is not borrowed
      const w = world(); w.users[6].roles = 'staff';
      expect(await ask(w, 5)).toBeNull();
      expect(await ask(w, 6)).toEqual({ reason: 'approver_not_superuser' });
    });
  });

  describe('resolveAccess', () => {
    test('it answers as the AI user\'s own row: its id and name, staff and nothing an AI user is refused, never a superuser; the approver is an id', async () => {
      const w = world(); w.users[9].roles = 'staff,su,it,admin,attorney,form_dev';
      const r = await use(w);
      expect(r).toEqual({
        ok: true,
        grant: { id: 41, clientId: 3, clientUrl: CLIENT, clientName: 'Example AI', levels: ['read'], approvedBy: 6 },
        user: { id: 9, username: 'ai-1', user_type: 2, user_auth: 'authorized', roles: ['staff'], su: false, ai: true },
      });
      expect(JSON.stringify(r)).not.toMatch(/root\.person|Root Person/);
    });

    test('mode su: it passes on its approver\'s standing, which was read on this request; a person who is not a superuser is still closed', async () => {
      const w = world();
      expect((await use(w, 'su')).ok).toBe(true);
      expect(w.sent.filter((s) => s === 'SELECT user_auth, roles, user_type FROM users WHERE user = ?')).toHaveLength(1);   // the approver, in actorProblem
      const person = world({ grants: [GRANT({ user_id: 7, approved_by: null })] });
      expect([(await use(person, 'on')).ok, (await use(person, 'su')).reason]).toEqual([true, 'mode_closed']);
      const root = world({ grants: [GRANT({ user_id: 6, approved_by: null })] });
      expect((await use(root, 'su')).user).toEqual(expect.objectContaining({ su: true, ai: false }));
    });

    test('the approver demoted, disabled or gone: refused in both modes, and nothing is written', async () => {
      for (const change of [(u) => { u[6].roles = 'staff'; }, (u) => { u[6].user_auth = 'disabled'; }, (u) => { delete u[6]; }]) {
        for (const mode of ['on', 'su']) {
          const w = world(); change(w.users);
          const r = await use(w, mode);
          expect([mode, r.ok, r.reason, r.revoked, r.grantId]).toEqual([mode, false, 'approver_not_superuser', false, 41]);
          expect([w.writes, w.tx]).toEqual([[], []]);
        }
      }
    });

    test('the AI user disabled: refused and ENDED as user_disabled, as a person\'s is', async () => {
      const w = world(); w.users[9].user_auth = 'disabled';
      const r = await use(w);
      expect([r.ok, r.reason, r.revoked]).toEqual([false, 'user_not_authorized', true]);
      expect(w.writes[0].params).toEqual(['user_disabled', null, 41]);
      expect(w.tx).toEqual(['begin', 'commit']);
    });

    test('a mismatched pair is refused and never repaired or ended: AI without an approver, a person with one, a row read without the column', async () => {
      for (const [what, w] of [
        ['an AI user approved by nobody', world({ grants: [GRANT({ approved_by: null })] })],
        ['an AI user on a schema without the column', world({ noColumn: true })],
        ['a person whose grant names an approver', world({ grants: [GRANT({ user_id: 7, approved_by: 6 })] })],
        ['a superuser whose grant names an approver', world({ grants: [GRANT({ user_id: 5, approved_by: 6 })] })],
      ]) {
        for (const mode of ['on', 'su']) {
          const r = await use(w, mode);
          expect([what, mode, r.ok, r.reason, r.revoked]).toEqual([what, mode, false, 'grant_actor_mismatch', false]);
        }
        expect([what, w.writes]).toEqual([what, []]);
      }
    });

    test('the row read for the answer must agree with the grant too: a user that changes kind between the two reads is refused, nothing written', async () => {
      // grantProblem reads the users row, then resolveAccess reads it again for the answer. The scripted row says
      // one kind to the first read and the other to the second; the grant stays as it is.
      const flips = (w, id, first, then) => { let n = 0; Object.defineProperty(w.users[id], 'user_type', { enumerable: true, get() { n += 1; return n === 1 ? first : then; } }); return w; };
      for (const [what, w] of [
        ['an AI user at the first read, a person at the second', flips(world(), 9, 2, 1)],
        ['a person at the first read, an AI user at the second', flips(world({ grants: [GRANT({ user_id: 7, approved_by: null })] }), 7, 1, 2)],
      ]) {
        const r = await use(w);
        expect([what, r.ok, r.reason, r.revoked === true]).toEqual([what, false, 'grant_actor_mismatch', false]);
        expect([what, w.writes]).toEqual([what, []]);
      }
      // the control: the same rows that do not change answer
      expect((await use(world())).ok).toBe(true);
      expect((await use(world({ grants: [GRANT({ user_id: 7, approved_by: null })] }))).ok).toBe(true);
    });

    test('the levels: read; write only while the firm has it on; dev and send never, whatever the rows hold and whatever the row\'s roles say', async () => {
      const w = world({ levels: { 41: ['read', 'write', 'send', 'dev'] } }); w.users[9].roles = 'staff,su';
      expect((await use(w)).grant.levels).toEqual(['read']);
      w.settings.mcp_write_enabled = '1';
      expect((await use(w, 'su')).grant.levels).toEqual(['read', 'write']);
      // the control: a superuser's own connection with the same rows holds dev
      const root = world({ grants: [GRANT({ user_id: 6, approved_by: null })], levels: { 41: ['read', 'dev'] } });
      expect((await use(root)).grant.levels).toEqual(['read', 'dev']);
    });
  });

  describe('approveRequest with actAs', () => {
    const approve = (w, over = {}) => T.approveRequest(w.db, { requestId: REQUEST, host: HOST, userId: 6, levels: ['read'], actAs: 9, ...over });
    const INSERT_GRANT = 'INSERT INTO mcp_grants (user_id, mcp_client_id, auth_request_id, redirect_uri, resource, host, jwt_version, reset_risk_ack_at, approved_by) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)';

    test('the rows: the grant is the AI user\'s and names the approver; the levels and the request name the approver; one code', async () => {
      const w = world();
      const a = await approve(w, { levels: ['read', 'write'], resetRiskAck: true });
      expect([a.ok, a.grantId, a.actsAs]).toEqual([true, 77, { id: 9, name: 'Helper Bot' }]);
      expect(a.redirectUrl).toMatch(/^https:\/\/ai\.example\.test\/cb\?code=ycoc_[A-Za-z0-9]+&state=st-1&iss=/);
      expect(w.writes.map((x) => x.sql.split(' (')[0].split(' SET')[0])).toEqual(['INSERT INTO mcp_grants', 'INSERT INTO mcp_grant_levels', 'INSERT INTO mcp_grant_levels', 'INSERT INTO mcp_tokens', 'UPDATE mcp_auth_requests']);
      expect(w.writes[0].sql).toBe(INSERT_GRANT);                       // reset_risk_ack_at is NULL in the statement: the tick is not the AI user's
      expect(w.writes[0].params).toEqual([9, 3, 8, 'https://ai.example.test/cb', `https://${HOST}/mcp`, HOST, 1, 6]);
      expect(w.writes.slice(1, 3).map((x) => x.params)).toEqual([[77, 'read', 6], [77, 'write', 6]]);
      expect(w.writes[4].params).toEqual([6, 8]);
      expect(w.tx).toEqual(['begin', 'commit']);
    });

    test('both users rows are locked before anything is judged, in ascending id order whichever is the approver: the order lib/usersLock.js takes them', async () => {
      const low = world();
      await approve(low);                                                // approver 6, AI user 9
      expect(low.locks).toEqual(['SHARE 6', 'UPDATE 9']);
      const high = world(); high.users[2] = { ...high.users[9], user: 2, username: 'ai-0' };
      await approve(high, { actAs: 2 });                                 // AI user 2, approver 6
      expect(high.locks).toEqual(['UPDATE 2', 'SHARE 6']);
      for (const w of [low, high]) expect(w.sent.findIndex((s) => /^INSERT/.test(s))).toBeGreaterThan(w.sent.findIndex((s) => / FOR UPDATE$/.test(s) && /FROM users/.test(s)));
      // refused: still both locks, still that order
      const refused = world(); refused.users[6].roles = 'staff';
      await approve(refused);
      expect(refused.locks).toEqual(['SHARE 6', 'UPDATE 9']);
    });

    test('refused before the transaction, nothing sent: a value that is not a whole number 1–127, oneself, a level outside read and write', async () => {
      for (const [actAs, levels, reason] of [
        ['9', ['read'], 'ai_user'], [[9], ['read'], 'ai_user'], [9.5, ['read'], 'ai_user'], [0, ['read'], 'ai_user'], [-1, ['read'], 'ai_user'], [128, ['read'], 'ai_user'],
        [null, ['read'], 'ai_user'], [true, ['read'], 'ai_user'], [NaN, ['read'], 'ai_user'], [{}, ['read'], 'ai_user'], [6, ['read'], 'ai_user'],
        [9, ['read', 'dev'], 'levels'], [9, ['dev'], 'levels'], [9, ['read', 'send'], 'levels'], [9, [], 'levels'],
      ]) {
        const w = world();
        const a = await approve(w, { actAs, levels });
        expect([JSON.stringify(actAs), levels.join(), a.ok, a.reason, w.sent]).toEqual([JSON.stringify(actAs), levels.join(), false, reason, []]);
      }
    });

    test('refused under the locks, nothing written: the approver, the password, the AI user', async () => {
      for (const [what, change, over, reason] of [
        ['the approver is staff', (u) => { u[6].roles = 'staff,admin,it'; }, {}, 'approver_not_superuser'],
        ['the approver is an AI user holding su', (u) => { u[6].user_type = 2; }, {}, 'approver_not_superuser'],
        ['the approver is disabled', (u) => { u[6].user_auth = 'disabled'; }, {}, 'user'],
        ['the approver is gone', (u) => { delete u[6]; }, {}, 'user'],
        ['the password changed since it was proven', (u) => { u[6].password_version = 3; }, {}, 'password_changed'],
        ['a version that is not a whole number', () => {}, { passwordVersion: '0' }, 'password_changed'],
        ['the target is a person', () => {}, { actAs: 7 }, 'ai_user'],
        ['the target is a superuser', () => {}, { actAs: 5 }, 'ai_user'],
        ['the target is a disabled AI user', () => {}, { actAs: 11 }, 'ai_user'],
        ['the target is an AI user not yet authorized', (u) => { u[9].user_auth = 'unauthorized'; }, {}, 'ai_user'],
        ['the target does not exist', () => {}, { actAs: 99 }, 'ai_user'],
      ]) {
        const w = world(); change(w.users);
        const a = await approve(w, over);
        expect([what, a.ok, a.reason, w.writes]).toEqual([what, false, reason, []]);
      }
    });

    test('the request is judged first, as for a person: unknown, used, expired, another host', async () => {
      for (const [change, reason] of [[(w) => { w.request = null; }, 'request_unknown'], [(w) => { w.request.used_at = 'then'; }, 'request_used'], [(w) => { w.request.expired = 1; }, 'request_expired'], [(w) => { w.request.host = 'other.example.test'; }, 'host_mismatch']]) {
        const w = world(); change(w);
        const a = await approve(w);
        expect([a.ok, a.reason, w.writes, w.locks]).toEqual([false, reason, [], []]);
      }
    });

    test('a schema without approved_by: refused as ai_not_set_up from the ONE statement that names the column, and nothing else was written', async () => {
      const w = world({ noColumn: true });
      const a = await approve(w);
      expect([a.ok, a.reason, w.writes]).toEqual([false, 'ai_not_set_up', []]);
      expect(w.sent.filter((s) => /approved_by/.test(s))).toEqual([INSERT_GRANT]);
      // any other failure of that statement is thrown, not turned into words
      for (const err of [Object.assign(new Error("Unknown column 'host' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR' }), Object.assign(new Error('Lock wait timeout exceeded'), { code: 'ER_LOCK_WAIT_TIMEOUT' })]) {
        const bad = world({ failInsert: err });
        await expect(approve(bad)).rejects.toThrow(err.message);
        expect(bad.tx).toEqual(['begin', 'rollback']);
      }
    });

    test('without the key a person\'s approval names no AI user, no approver and no approved_by — on either schema', async () => {
      for (const noColumn of [false, true]) {
        const w = world({ noColumn });
        const a = await T.approveRequest(w.db, { requestId: REQUEST, host: HOST, userId: 7, levels: ['read'] });
        expect([a.ok, 'actsAs' in a]).toEqual([true, false]);
        expect(w.sent.filter((s) => /approved_by/.test(s))).toEqual([]);
        expect(w.locks).toEqual(['SHARE 7']);
        expect(w.writes[0].params[0]).toBe(7);
      }
    });
  });

  describe('no statement a person\'s flow sends names approved_by', () => {
    test('in the whole file the column is named in ONE statement: the AI approval\'s INSERT', () => {
      const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'services', 'mcpOauthTokens.js'), 'utf8');
      const code = src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).map((l) => l.replace(/\s\/\/ .*$/, '')).join('\n');
      const inSql = code.match(/`[^`]*approved_by[^`]*`/g) || [];
      expect(inSql).toHaveLength(1);
      expect(inSql[0]).toMatch(/^`INSERT INTO mcp_grants \(/);
      // everywhere else it is read off a row that was read whole
      // approverOf (three times on its one line), that statement, and the test of that statement's own error
      expect(code.split('\n').filter((l) => /approved_by/.test(l)).map((l) => l.trim().slice(0, 34))).toEqual([
        'return !g || g.approved_by === und', '`INSERT INTO mcp_grants (user_id, ', "if (err && err.code === 'ER_BAD_FI"]);
      expect(code).toContain('return !g || g.approved_by === undefined || g.approved_by === null ? null : Number(g.approved_by);');
      for (const f of ['routes/api.mcpOauthConnections.js', 'routes/api.mcpOauthConsent.js', 'routes/mcpOauth.js', 'lib/auth.mcp.js', 'services/mcpOauthService.js', 'services/mcpOauthSweep.js', 'lib/mcpOauthUserRevoke.js']) {
        const other = require('fs').readFileSync(require('path').join(__dirname, '..', f), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
        expect([f, /approved_by/.test(other)]).toEqual([f, false]);
      }
    });
  });

  describe('the consent pane\'s picker and the list', () => {
    test('aiUsersToActAs: the active AI users by name, with the switch; a row that is not an AI user is dropped whatever the statement returned', async () => {
      const w = world();
      expect(await T.aiUsersToActAs(w.db)).toEqual([{ id: 9, name: 'Helper Bot', asStaff: true }, { id: 10, name: 'Quiet Bot', asStaff: false }]);
      const odd = world({ aiListRows: [{ user: 7, user_name: 'Staff Person', user_type: 1, ai_as_staff: 1 }, { user: 9, user_name: null, user_type: 2, ai_as_staff: 1 }] });
      expect(await T.aiUsersToActAs(odd.db)).toEqual([{ id: 9, name: '', asStaff: true }]);
    });

    test('listGrants for a person: their own and the AI users\' they approved — asked with both, matched on approved_by read with the row', async () => {
      const w = world({ grants: [GRANT({ id: 41 }), GRANT({ id: 42, approved_by: 5 }), GRANT({ id: 43, user_id: 6, approved_by: null }), GRANT({ id: 44, user_id: 10, approved_by: 6, revoked_at: 'then', revoked_reason: 'user' })], levels: { 41: ['read', 'write', 'send', 'dev'], 43: ['read'] } });
      const mine = await T.listGrants(w.db, 6);
      expect(w.listSql).toContain('AND (g.user_id = ? OR ' + require('../lib/userKind').aiSql('u') + ')');
      expect(w.listParams).toEqual([6, 6]);
      expect(mine.map((c) => c.id)).toEqual([43, 41, 44]);              // live first, newest first; 42 is another approver's
      const [own, bot, ended] = mine;
      expect('actsAs' in own).toBe(false);
      expect(bot.actsAs).toEqual({ ai: true, name: 'Helper Bot', asStaff: true, approvedBy: { id: 6, username: 'root.person', name: 'Root Person' }, ok: true });
      expect([bot.userId, bot.live, bot.levels.map((l) => l.level)]).toEqual([9, true, ['read', 'write']]);   // dev and send are never among them, whatever rows the connection holds
      expect([ended.actsAs.name, ended.actsAs.asStaff, ended.live, ended.endedReason]).toEqual(['Quiet Bot', false, false, 'user']);
      // everyone's list: all four
      expect((await T.listGrants(w.db)).map((c) => c.id)).toEqual([44, 43, 42, 41]);                         // the statement's own order
    });

    test('listGrants: not live while the approver is not a superuser, or for a mismatched pair — and a person\'s list sends no second users read', async () => {
      const demoted = world(); demoted.users[6].roles = 'staff';
      const [a] = await T.listGrants(demoted.db);
      expect([a.live, a.actsAs.ok, a.actsAs.approvedBy.username]).toEqual([false, false, 'root.person']);
      const noApprover = world({ grants: [GRANT({ approved_by: null })] });
      const [b] = await T.listGrants(noApprover.db);
      expect([b.live, b.actsAs]).toEqual([false, { ai: true, name: 'Helper Bot', asStaff: true, approvedBy: null, ok: false }]);
      const personWithApprover = world({ grants: [GRANT({ user_id: 7, approved_by: 6 })] });
      const [c] = await T.listGrants(personWithApprover.db);
      expect([c.live, c.actsAs.ai, c.actsAs.name, c.actsAs.ok]).toEqual([false, false, null, false]);
      const plain = world({ grants: [GRANT({ user_id: 7, approved_by: null })] });
      const [d] = await T.listGrants(plain.db, 7);
      expect([d.live, 'actsAs' in d]).toEqual([true, false]);
      expect(plain.sent.filter((s) => /FROM users WHERE user IN/.test(s))).toEqual([]);
    });
  });

  describe('the two places a use is judged', () => {
    test('a token request (grantProblem) ends on actorProblem with the row it just read; a token answer states no level an AI user\'s connection cannot hold', () => {
      const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'services', 'mcpOauthTokens.js'), 'utf8');
      const body = (name) => { const i = src.indexOf(`async function ${name}(`); expect(i).toBeGreaterThan(-1); return src.slice(i, src.indexOf('\n}\n', i)); };
      const gp = body('grantProblem');
      expect(gp).toContain('const [[u]] = await conn.query(`SELECT user_auth, user_type FROM users WHERE user = ?`, [g.user_id]);');
      expect(gp.trim().endsWith('return actorProblem(conn, g, u);')).toBe(true);
      expect(gp.indexOf("revoke: 'user_disabled'")).toBeLessThan(gp.indexOf('return actorProblem('));   // a disabled AI user is ended before the approver is asked
      expect(body('scopeToSay')).toContain('if (approverOf(g) !== null) live = live.filter((l) => AI_LEVELS.includes(l));');
      // exchangeCode and refresh both ask grantProblem under the grant's lock
      for (const name of ['exchangeCode', 'refresh']) expect(body(name)).toMatch(/const bad = await grantProblem\(conn, g, p\);/);
    });
  });

  describe('ending one', () => {
    test('replacePassword: the approver\'s password change ends their own connections AND the AI users\' connections they approved; no other approver\'s, no ended one', async () => {
      const w = world({ grants: [GRANT({ id: 41 }), GRANT({ id: 42, approved_by: 5 }), GRANT({ id: 43, user_id: 6, approved_by: null }), GRANT({ id: 44, user_id: 10, approved_by: 6, revoked_at: 'then' }), GRANT({ id: 45, user_id: 10, approved_by: 6 }), GRANT({ id: 46, user_id: 7, approved_by: null })] });
      const out = await T.replacePassword(w.db, 6, 'not-a-real-hash', 6);
      expect(out).toEqual({ found: true, ended: [41, 43, 45] });
      const ends = w.writes.filter((x) => x.sql.startsWith('UPDATE mcp_grants SET revoked_at'));
      expect(ends.map((x) => x.params)).toEqual([['password_change', 6, 41], ['password_change', 6, 43], ['password_change', 6, 45]]);
      expect(w.tx).toEqual(['begin', 'commit']);
      // a person who approved none, on a schema without the column: their own, as before
      const old = world({ noColumn: true, grants: [GRANT({ id: 41 }), GRANT({ id: 46, user_id: 7, approved_by: null })] });
      expect(await T.replacePassword(old.db, 7, 'not-a-real-hash', 7)).toEqual({ found: true, ended: [46] });
      expect(old.sent.filter((x) => /approved_by/.test(x))).toEqual([]);
    });

    test('revokeUserGrants: user_disabled ends the person\'s own AND the AI users\' connections they approved, in id order, with the statement replacePassword uses; any other reason ends their own only', async () => {
      const grants = () => [GRANT({ id: 41 }), GRANT({ id: 42, approved_by: 5 }), GRANT({ id: 43, user_id: 6, approved_by: null }), GRANT({ id: 44, user_id: 10, approved_by: 6 }), GRANT({ id: 45, approved_by: 6, revoked_at: 'then' })];
      const w = world({ grants: grants() });
      expect(await T.revokeUserGrants(w.db, 6, 'user_disabled', 5)).toEqual([41, 43, 44]);
      expect(w.writes.filter((x) => x.sql.startsWith('UPDATE mcp_grants SET revoked_at')).map((x) => x.params)).toEqual([['user_disabled', 5, 41], ['user_disabled', 5, 43], ['user_disabled', 5, 44]]);
      expect(w.sent.filter((s) => /approved_by/.test(s))).toEqual([]);     // no statement of a disable names the column
      const noColumn = world({ grants: grants(), noColumn: true });        // a schema without it: their own, and nothing fails
      expect(await T.revokeUserGrants(noColumn.db, 6, 'user_disabled', 5)).toEqual([43]);
      for (const reason of ['user', 'admin']) {
        const o = world({ grants: grants() });
        expect([reason, await T.revokeUserGrants(o.db, 6, reason, 5)]).toEqual([reason, [43]]);
        expect(o.sent.filter((s) => s.startsWith('SELECT g.* FROM mcp_grants g JOIN users'))).toEqual([]);
      }
    });

    test('listGrants says `capped` from what the statement READ, not from what its filter left: one\'s own list can be cut by other approvers\' rows', async () => {
      const many = (n, over) => Array.from({ length: n }, (_, i) => GRANT({ id: 1000 + i, ...over }));
      // exactly LIST_MAX rows came back, all of them another approver's AI connections: none is listed, and the list was cut
      const cut = world({ grants: many(T.LIST_MAX, { approved_by: 5 }) });
      const mine = await T.listGrants(cut.db, 6);
      expect([mine.length, mine.capped]).toEqual([0, true]);
      expect(JSON.stringify(mine)).toBe('[]');                             // a property of the array, not an entry
      // one fewer: the statement was not cut
      const whole = world({ grants: many(T.LIST_MAX - 1, { approved_by: 5 }) });
      expect((await T.listGrants(whole.db, 6)).capped).toBe(false);
      // some kept, the read full: capped though far fewer than LIST_MAX are listed
      const some = world({ grants: [...many(T.LIST_MAX - 2, { approved_by: 5 }), GRANT({ id: 1, approved_by: 6 }), GRANT({ id: 2, user_id: 6, approved_by: null })] });
      const kept = await T.listGrants(some.db, 6);
      expect([kept.length, kept.capped]).toEqual([2, true]);
      expect((await T.listGrants(world().db)).capped).toBe(false);
    });

    test('revokeOne: the approver ends it as their own (reason user); a stranger gets not_found; a superuser with `any` ends it as admin', async () => {
      const mine = world();
      expect(await T.revokeOne(mine.db, 41, { userId: 6 })).toEqual({ ok: true, grantId: 41, userId: 9, already: false });
      expect(mine.writes[0].params).toEqual(['user', 6, 41]);
      for (const userId of [5, 7, 10]) {
        const w = world();
        expect(await T.revokeOne(w.db, 41, { userId })).toEqual({ ok: false, reason: 'not_found' });
        expect(w.writes).toEqual([]);
      }
      const admin = world();
      expect((await T.revokeOne(admin.db, 41, { userId: 5, any: true })).ok).toBe(true);
      expect(admin.writes[0].params).toEqual(['admin', 5, 41]);
      // a row read without the column has no approver: only its own user, or `any`
      const old = world({ noColumn: true });
      expect((await T.revokeOne(old.db, 41, { userId: 6 })).reason).toBe('not_found');
    });
  });
});
