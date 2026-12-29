// tests/mcpDevRules.test.js
//
/**
 * The developer level's rules in services/mcpOauthTokens.js, on a SCRIPTED
 * pool — so they are checked in every run, CI included (MCP OAuth P1c-3b,
 * ref/MCP_OAUTH_DESIGN.md §5, §12).
 *
 * WHY THIS FILE EXISTS: the SQL of these functions is proven on a real engine
 * by the gated twins (tests/mcpDevLevel.mysql.test.js, mcpDevWarn.mysql,
 * mcpOauthP1a4.mysql) — which skip where no scratch MySQL is set, CI among
 * those places. Each rule below is one a non-gated run let through when it
 * was removed. The pool here answers what the engine would for the rows it is
 * given; what is asserted is the JS check, or the predicate's own text and
 * its bound values — never that MySQL evaluates it (the twins do that).
 *
 * WHAT IS LOCKED
 *   tickDev      the grant must be the caller's own; the person may hold the
 *                level NOW; an ended grant, a lapsed one (no key left) and a
 *                password version that is not the row's are refused; nothing
 *                is written on a refusal; a tick clears the warned mark;
 *   ownGrant     the owner is in the WHERE, bound; `lapsed` is reported;
 *   removeLevel  someone else's grant is not_found, nothing written;
 *   listGrants   `levels` never shows `dev` for a person who may not hold it;
 *   the warning  the claim restates `expiry_warned_at IS NULL` (and the rest
 *                of its test); the release is held to the date it claimed.
 *
 * Fixtures are made-up numbers and words. No database, no network.
 *
 * Run: npx jest --runTestsByPath tests/mcpDevRules.test.js
 */
'use strict';

const T = require('../services/mcpOauthTokens');

const HOST = 'app.example.test';
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const one = (r) => [r ? [r] : [], []];

describe('the developer level\'s rules (scripted pool)', () => {
  const saved = process.env.JWT_VERSION;
  beforeEach(() => { delete process.env.JWT_VERSION; });
  afterAll(() => { if (saved === undefined) delete process.env.JWT_VERSION; else process.env.JWT_VERSION = saved; });

  /** A pool holding one grant (5, of user 6), its person, and the level's row. */
  function pool(over = {}) {
    const st = {
      grant: { id: 5, user_id: 6, host: HOST, jwt_version: 1, revoked_at: null },
      user: { user_auth: 'authorized', roles: 'su', password_version: 3 },
      hasKey: 1,
      level: null,           // the dev row, or null
      ...over,
    };
    const log = { reads: [], writes: [], tx: [] };
    const query = async (sql, params = []) => {
      const f = flat(sql);
      if (/^(UPDATE|INSERT)/.test(f)) { log.writes.push({ sql: f, params }); return [{ insertId: 70, affectedRows: st.affected === undefined ? 1 : st.affected }, []]; }
      log.reads.push({ sql: f, params });
      if (f.startsWith('SELECT id, user_id, host, jwt_version, revoked_at FROM mcp_grants WHERE id = ? FOR UPDATE')) return one(st.grant && { ...st.grant });
      if (f.startsWith('SELECT id, user_id, revoked_at FROM mcp_grants WHERE id = ? FOR UPDATE')) return one(st.grant && { ...st.grant });
      if (f.startsWith('SELECT user_auth, roles, user_type, password_version FROM users WHERE user = ?')) return one(st.user);
      if (f.startsWith('SELECT EXISTS (SELECT 1 FROM mcp_tokens t')) return one({ has_key: st.hasKey });
      if (f.startsWith('SELECT id, removed_at, (expires_at IS NOT NULL')) return one(st.level);
      if (f.startsWith('SELECT id, removed_at FROM mcp_grant_levels WHERE grant_id = ? AND level = ? FOR UPDATE')) return one(st.level);
      if (f.startsWith('SELECT expires_at FROM mcp_grant_levels WHERE grant_id = ?')) return one({ expires_at: 'THE-NEW-END' });
      if (f.startsWith('SELECT g.id, g.host, g.redirect_uri, g.revoked_at, c.client_id, c.client_name,')) {
        // what the engine does with `WHERE g.id = ? AND g.user_id = ?`: the row only when BOTH bound values match
        const mine = st.grant && params[0] === st.grant.id && params[1] === st.grant.user_id;
        return one(mine ? { id: st.grant.id, host: st.grant.host, redirect_uri: 'https://ai.example.test/cb', revoked_at: st.grant.revoked_at, client_id: 'https://ai.example.test/c.json', client_name: 'An App', has_key: st.hasKey } : null);
      }
      throw new Error('unscripted SQL: ' + f.slice(0, 110));
    };
    const conn = {
      async beginTransaction() { log.tx.push('begin'); }, async commit() { log.tx.push('commit'); }, async rollback() { log.tx.push('rollback'); }, release() {}, destroy() {},
      query,
    };
    return { db: { getConnection: async () => conn, query }, log, st };
  }
  const tick = (s, over = {}) => T.tickDev(s.db, { grantId: 5, userId: 6, host: HOST, passwordVersion: 3, ...over });

  describe('tickDev', () => {
    test('the good case writes ONE row change and answers the new end (so the refusals below are not vacuous)', async () => {
      const s = pool();
      expect(await tick(s)).toEqual({ ok: true, grantId: 5, expiresAt: 'THE-NEW-END', renewed: false });
      expect(s.log.writes).toHaveLength(1);
      expect(s.log.writes[0].sql).toMatch(/^INSERT INTO mcp_grant_levels \(grant_id, level, granted_at, granted_by, expires_at\) VALUES \(\?, 'dev',/);
      expect(s.log.tx).toEqual(['begin', 'commit']);
    });

    test.each([
      ['someone else\'s grant reads as no grant', { grant: { id: 5, user_id: 7, host: HOST, jwt_version: 1, revoked_at: null } }, {}, 'not_found'],
      ['no such grant', { grant: null }, {}, 'not_found'],
      ['a person who may not hold the level now (not a superuser)', { user: { user_auth: 'authorized', roles: 'staff', password_version: 3 } }, {}, 'not_allowed'],
      ['a disabled person', { user: { user_auth: 'disabled', roles: 'su', password_version: 3 } }, {}, 'user'],
      ['an ended grant', { grant: { id: 5, user_id: 6, host: HOST, jwt_version: 1, revoked_at: 'ENDED' } }, {}, 'grant_revoked'],
      ['a lapsed grant: no key of it is left', { hasKey: 0 }, {}, 'grant_lapsed'],
      ['a password changed since it was proven (an older version)', {}, { passwordVersion: 2 }, 'password_changed'],
      ['a password version that is no number', {}, { passwordVersion: '3' }, 'password_changed'],
      ['no version handed in, and the row is past 0', {}, { passwordVersion: undefined }, 'password_changed'],
      ['another app host', {}, { host: 'other.example.test' }, 'host_mismatch'],
    ])('refused, and NOTHING is written: %s', async (_n, over, args, reason) => {
      const s = pool(over);
      expect(await tick(s, args)).toEqual({ ok: false, reason });
      expect(s.log.writes).toEqual([]);
    });

    test('everyone logged out since the grant was made: refused, nothing written', async () => {
      process.env.JWT_VERSION = '2';
      const s = pool();
      expect(await tick(s)).toEqual({ ok: false, reason: 'jwt_version' });
      expect(s.log.writes).toEqual([]);
    });

    test('the key question is asked of THIS grant, under the grant\'s lock, with the test of a live key', async () => {
      const s = pool();
      await tick(s);
      const at = (re) => s.log.reads.findIndex((r) => re.test(r.sql));
      const key = s.log.reads[at(/^SELECT EXISTS \(SELECT 1 FROM mcp_tokens t/)];
      expect(key.sql).toBe('SELECT EXISTS (SELECT 1 FROM mcp_tokens t WHERE t.grant_id = g.id AND t.spent_at IS NULL AND t.expires_at > UTC_TIMESTAMP()) AS has_key FROM mcp_grants g WHERE g.id = ?');
      expect(key.params).toEqual([5]);
      expect(at(/FROM mcp_grants WHERE id = \? FOR UPDATE$/)).toBeLessThan(at(/^SELECT EXISTS/));
    });

    test('a tick over a row that exists CLEARS the warned mark and the removal, and restarts the clock — for a live, a lapsed and a removed level', async () => {
      for (const [level, renewed] of [[{ id: 9, removed_at: null, live: 1 }, true], [{ id: 9, removed_at: null, live: 0 }, false], [{ id: 9, removed_at: 'GONE', live: 1 }, false]]) {
        const s = pool({ level });
        expect(await tick(s)).toMatchObject({ ok: true, renewed });
        expect(s.log.writes).toHaveLength(1);
        expect(s.log.writes[0].sql).toBe('UPDATE mcp_grant_levels SET granted_at = UTC_TIMESTAMP(), expires_at = UTC_TIMESTAMP() + INTERVAL ? DAY, granted_by = ?, expiry_warned_at = NULL, removed_at = NULL WHERE id = ?');
        expect(s.log.writes[0].params).toEqual([T.DEV_DAYS, 6, 9]);
      }
    });
  });

  describe('ownGrant', () => {
    test('the owner is part of the question: bound beside the grant, and someone else\'s grant is null — the same as none', async () => {
      const s = pool();
      expect(await T.ownGrant(s.db, 5, 6)).toEqual({ id: 5, host: HOST, redirectUri: 'https://ai.example.test/cb', clientId: 'https://ai.example.test/c.json', clientName: 'An App', ended: false, lapsed: false });
      expect(s.log.reads[0].sql).toMatch(/ WHERE g\.id = \? AND g\.user_id = \?$/);
      expect(s.log.reads[0].params).toEqual([5, 6]);
      expect(await T.ownGrant(s.db, 5, 7)).toBeNull();
      expect(s.log.reads[1].params).toEqual([5, 7]);
      expect(await T.ownGrant(s.db, 4, 6)).toBeNull();
    });
    test('lapsed: not ended and no key left; an ended grant is ended, not lapsed', async () => {
      expect(await T.ownGrant(pool({ hasKey: 0 }).db, 5, 6)).toMatchObject({ ended: false, lapsed: true });
      expect(await T.ownGrant(pool({ hasKey: 0, grant: { id: 5, user_id: 6, host: HOST, jwt_version: 1, revoked_at: 'ENDED' } }).db, 5, 6)).toMatchObject({ ended: true, lapsed: false });
      expect((await T.ownGrant(pool().db, 5, 6)).lapsed).toBe(false);
    });
    test('not a whole number: null without a query', async () => {
      const s = pool();
      for (const [g, u] of [['5', 6], [5, '6'], [[5], 6], [0, 6], [5.5, 6]]) expect(await T.ownGrant(s.db, g, u)).toBeNull();
      expect(s.log.reads).toEqual([]);
    });
  });

  describe('removeLevel', () => {
    const remove = (s, over = {}) => T.removeLevel(s.db, { grantId: 5, userId: 6, level: 'dev', ...over });
    test('one\'s own: the row is marked removed', async () => {
      const s = pool({ level: { id: 9, removed_at: null } });
      expect(await remove(s)).toEqual({ ok: true, grantId: 5, already: false });
      expect(s.log.writes).toEqual([{ sql: 'UPDATE mcp_grant_levels SET removed_at = UTC_TIMESTAMP() WHERE id = ?', params: [9] }]);
    });
    test.each([
      ['someone else\'s grant', { level: { id: 9, removed_at: null }, grant: { id: 5, user_id: 7, revoked_at: null } }],
      ['an ended grant', { level: { id: 9, removed_at: null }, grant: { id: 5, user_id: 6, revoked_at: 'ENDED' } }],
      ['no such grant', { level: { id: 9, removed_at: null }, grant: null }],
      ['a level the grant never held', { level: null }],
    ])('%s: not_found, and nothing is written', async (_n, over) => {
      const s = pool(over);
      expect(await remove(s)).toEqual({ ok: false, reason: 'not_found' });
      expect(s.log.writes).toEqual([]);
    });
  });

  describe('listGrants', () => {
    function listPool(roles) {
      const reads = [];
      const row = { id: 5, user_id: 6, username: 'someone', user_auth: 'authorized', roles, host: HOST, redirect_uri: 'https://ai.example.test/cb', jwt_version: 1,
        created_at: 'C', last_used_at: null, revoked_at: null, revoked_reason: null, client_id: 'https://ai.example.test/c.json', client_name: 'An App', has_key: 1 };
      return {
        reads,
        db: { async query(sql, params = []) {
          const f = flat(sql); reads.push({ sql: f, params });
          if (f.startsWith('SELECT g.*, u.username, u.user_auth, u.roles, u.user_type,')) return [[row], []];
          if (f.startsWith('SELECT grant_id, level, expires_at FROM mcp_grant_levels')) return [[{ grant_id: 5, level: 'read', expires_at: null }, { grant_id: 5, level: 'dev', expires_at: 'END' }], []];
          if (f.startsWith('SELECT grant_id, expires_at, (removed_at IS NOT NULL) AS removed,')) return [[{ grant_id: 5, expires_at: 'END', removed: 0, live: 1 }], []];
          throw new Error('unscripted SQL: ' + f.slice(0, 110));
        } },
      };
    }
    test('a live dev row is among `levels` only for a person who may hold it; for anyone else the list shows read alone', async () => {
      const [mine] = await T.listGrants(listPool('su').db, 6);
      expect(mine.levels).toEqual([{ level: 'read', expiresAt: null }, { level: 'dev', expiresAt: 'END' }]);
      for (const roles of ['staff', '', null]) {
        const [theirs] = await T.listGrants(listPool(roles).db, 6);
        expect([roles, theirs.levels]).toEqual([roles, [{ level: 'read', expiresAt: null }]]);
      }
    });
    test('the person\'s own list is asked for by owner, bound', async () => {
      const p = listPool('su');
      await T.listGrants(p.db, 6);
      // AI user B1: with the connections of AI users, of which the ones this person approved are kept (approved_by, read with the row)
      expect(p.reads[0].sql).toContain('AND (g.user_id = ? OR ' + require('../lib/userKind').aiSql('u') + ')');
      expect(p.reads[0].params).toEqual([6, 6]);
    });
  });

  describe('the week-before warning\'s mark', () => {
    test('the claim is ONE conditional UPDATE restating: this row, the dev level, not removed, NOT YET WARNED, not yet ended, ending inside the window', async () => {
      const s = pool();
      expect(await T.claimDevWarning(s.db, 9)).toBe(true);
      expect(s.log.writes).toEqual([{
        sql: 'UPDATE mcp_grant_levels SET expiry_warned_at = UTC_TIMESTAMP() WHERE id = ? AND level = \'dev\' AND removed_at IS NULL AND expiry_warned_at IS NULL AND expires_at > UTC_TIMESTAMP() AND expires_at <= UTC_TIMESTAMP() + INTERVAL ? DAY',
        params: [9, T.DEV_WARN_DAYS],
      }]);
    });
    test('the claim is true only for exactly one row changed', async () => {
      for (const [affected, said] of [[0, false], [1, true], [2, false]]) expect(await T.claimDevWarning(pool({ affected }).db, 9)).toBe(said);
    });
    test('the release is held to the date the claim was made for, bound — a level ticked again since keeps its own state', async () => {
      const s = pool();
      expect(await T.releaseDevWarning(s.db, 9, '2030-01-08 00:00:00')).toBe(true);
      expect(s.log.writes).toEqual([{
        sql: 'UPDATE mcp_grant_levels SET expiry_warned_at = NULL WHERE id = ? AND level = \'dev\' AND expiry_warned_at IS NOT NULL AND expires_at = ?',
        params: [9, '2030-01-08 00:00:00'],
      }]);
      expect(await T.releaseDevWarning(pool({ affected: 0 }).db, 9, '2030-01-08 00:00:00')).toBe(false);
    });
  });
});
