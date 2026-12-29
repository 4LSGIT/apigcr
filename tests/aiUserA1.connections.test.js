// tests/aiUserA1.connections.test.js
//
/**
 * AI user A1 — services/mcpOauthTokens.js never judges an AI user's row a
 * superuser or a holder of the developer level, whatever roles the row holds:
 * resolveAccess (the /mcp gate), devState, listGrants, devExpiring.
 *
 * The database below answers a users statement with ONLY the columns the
 * statement selects, so a row handed to rowIsSuperuser / mayHoldDev without
 * user_type shows here as a wrong answer, not only as a changed string. The
 * consent gate's case is in tests/mcpOauthConsent.test.js ("mode 'su'").
 *
 * Every name, address and token here is made up.
 *
 * Run:  npx jest --runTestsByPath tests/aiUserA1.connections.test.js
 */
'use strict';

const crypto = require('crypto');

const HOST = 'app.example.test';
const TOKEN = 'ycoa_' + 'K'.repeat(22);   // the shape of a token; never a real one
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Only the keys of `row` that the statement's select list names. */
function selected(sql, row) {
  const list = /^SELECT (.*?) FROM /.exec(sql)[1];
  return Object.fromEntries(Object.entries(row).filter(([k]) => new RegExp(`(^|[ ,.])${k}(,|$| )`).test(list)));
}

function makeDb(user) {
  const row = { user: 9, username: 'helper', user_auth: 'authorized', roles: 'staff,su', ...user };
  const d = {
    sent: [],
    async query(sql, params = []) {
      const f = String(sql).replace(/\s+/g, ' ').trim();
      d.sent.push(f);
      if (f.startsWith('SELECT grant_id, (expires_at <= UTC_TIMESTAMP()) AS expired FROM mcp_tokens')) return [params[0] === sha(TOKEN) ? [{ grant_id: 41, expired: 0 }] : [], []];
      if (f.startsWith('SELECT g.*, c.client_id AS client_url, c.client_name FROM mcp_grants g')) return [[{ id: 41, user_id: 9, mcp_client_id: 3, resource: `https://${HOST}/mcp`, host: HOST, jwt_version: 1, revoked_at: null, client_url: 'https://ai.example.test/c.json', client_name: 'Example AI' }], []];
      if (/^SELECT [\w, ]+ FROM users WHERE user = \?$/.test(f)) return [[selected(f, row)], []];
      // AI user B1 — listGrants: who the AI users and approvers of the listed connections are
      if (/^SELECT [\w, ]+ FROM users WHERE user IN \(\?\)$/.test(f)) return [[selected(f, row)], []];
      if (f.startsWith('SELECT level FROM mcp_grant_levels WHERE grant_id = ? AND removed_at IS NULL')) return [[{ level: 'read' }, { level: 'dev' }], []];
      if (f.startsWith('SELECT removed_at, (expires_at IS NOT NULL AND expires_at > UTC_TIMESTAMP()) AS live FROM mcp_grant_levels')) return [[{ removed_at: null, live: 1 }], []];
      // listGrants: the grants joined to their person, then the live levels, then the developer level's row
      if (f.startsWith('SELECT g.*, u.username, u.user_auth, u.roles, u.user_type,')) {
        const g = { id: 41, user_id: 9, host: HOST, redirect_uri: 'https://ai.example.test/cb', jwt_version: 1, created_at: null, last_used_at: null, revoked_at: null, revoked_reason: null, client_id: 'https://ai.example.test/c.json', client_name: 'Example AI', has_key: 1 };
        return [[{ ...g, ...selected(f, { username: row.username, user_auth: row.user_auth, roles: row.roles, user_type: row.user_type }) }], []];
      }
      if (f.startsWith('SELECT grant_id, level, expires_at FROM mcp_grant_levels')) return [[{ grant_id: 41, level: 'read', expires_at: null }, { grant_id: 41, level: 'dev', expires_at: 'later' }], []];
      if (f.startsWith('SELECT grant_id, expires_at, (removed_at IS NOT NULL) AS removed')) return [[{ grant_id: 41, expires_at: 'later', removed: 0, live: 1 }], []];
      // devExpiring: the developer levels about to end, joined to their person
      if (f.startsWith('SELECT l.id AS level_id, l.grant_id, g.user_id,')) {
        const l = { level_id: 7, grant_id: 41, user_id: 9, host: HOST, redirect_uri: 'https://ai.example.test/cb', jwt_version: 1, client_id: 'https://ai.example.test/c.json', client_name: 'Example AI', ends_utc: '2027-01-01 00:00', expires_key: '2027-01-01 00:00:00', hours_left: 30 };
        return [[{ ...l, ...selected(f, { username: row.username, email: null, user_auth: row.user_auth, roles: row.roles, user_type: row.user_type }) }], []];
      }
      throw new Error('unexpected SQL: ' + f.slice(0, 140));
    },
  };
  return d;
}

describe('an AI user that somehow holds su, under a connection', () => {
  let T;
  beforeEach(() => { process.env.JWT_VERSION = '1'; T = require('../services/mcpOauthTokens'); });
  afterEach(() => { delete process.env.JWT_VERSION; });
  const PERSON = { user_type: 1 };
  const AI = { user_type: 2 };
  const AI_SHOWN = { user_type: 2, ai_as_staff: 1 };

  test('the fixture: the developer level is shipped, and the database hands back only what a statement selects', () => {
    const levels = require('../lib/mcpLevels');
    expect(levels.isShipped(levels.DEV)).toBe(true);
    expect(selected('SELECT user_auth, roles FROM users WHERE user = ?', { user_auth: 'a', roles: 'su', user_type: 2 })).toEqual({ user_auth: 'a', roles: 'su' });
    expect(selected('SELECT g.id, u.user_auth, u.roles, u.user_type, g.host FROM mcp_grants g', { user_auth: 'a', roles: 'su', user_type: 2, username: 'x' })).toEqual({ user_auth: 'a', roles: 'su', user_type: 2 });
  });

  // AI user B1: the connection here was approved by nobody (the grant has no approved_by), so for an AI user
  // it is a row this code never writes and it opens nothing, in either mode (tests/aiUserB1.*.test.js hold
  // the connection a superuser approved).
  test('resolveAccess: a person is a superuser with the developer level; the AI user\'s connection, approved by nobody, is refused in both modes', async () => {
    const ask = (user, mode = 'on') => T.resolveAccess(makeDb(user), { token: TOKEN, host: HOST, mode });
    const person = await ask(PERSON);
    expect([person.ok, person.user.su, person.grant.levels]).toEqual([true, true, ['read', 'dev']]);
    expect((await ask(PERSON, 'su')).ok).toBe(true);
    for (const ai of [AI, AI_SHOWN]) {
      for (const mode of ['on', 'su']) {
        const r = await ask(ai, mode);
        expect([mode, r.ok, r.reason, r.revoked]).toEqual([mode, false, 'grant_actor_mismatch', false]);
      }
    }
  });

  test('devState: live for the person, not_allowed for the AI user', async () => {
    expect(await T.devState(makeDb(PERSON), { grantId: 41, userId: 9 })).toBe('live');
    for (const ai of [AI, AI_SHOWN]) expect(await T.devState(makeDb(ai), { grantId: 41, userId: 9 })).toBe('not_allowed');
  });

  test('listGrants: the developer level is among a person\'s levels and never among the AI user\'s', async () => {
    const levelsOf = async (user) => (await T.listGrants(makeDb(user), 9))[0].levels.map((l) => l.level);
    expect(await levelsOf(PERSON)).toEqual(['read', 'dev']);
    for (const ai of [AI, AI_SHOWN]) expect(await levelsOf(ai)).toEqual(['read']);
  });

  test('devExpiring: a person is warned that the developer level is ending; an AI user holds none to warn about', async () => {
    expect((await T.devExpiring(makeDb(PERSON))).map((r) => r.levelId)).toEqual([7]);
    for (const ai of [AI, AI_SHOWN]) expect(await T.devExpiring(makeDb(ai))).toEqual([]);
  });
});
