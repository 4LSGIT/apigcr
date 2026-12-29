// tests/helpers/grantsFake.js
//
// For scripted-database tests of routes that end a person's AI-app
// connections (lib/mcpOauthUserRevoke.js → services/mcpOauthTokens
// .revokeUserGrants): the four statements that function runs, over a small
// in-memory `grants` list, plus the connection a transaction asks the pool
// for. The real statements on a real engine are tests/mcpOauthP1a4.mysql.test.js.
//
//   const g = grantsFake(d);                 // d: the test's fake db (has .query)
//   …inside d.query:  const r = g.handle(f, params); if (r) return r;
//   d.grants.push({ id: 1, user_id: 7, revoked_at: null });
//   g.failNext = new Error('db down');       // the next grant SELECT throws
//
// d.order records 'grants:<userId>' when the grants are read, so a test can
// assert the order against the route's own UPDATE: connections ended BEFORE a
// disable; for a password, the hash written FIRST and the grants ended after
// it in the same transaction (replacePassword — d.tx counts it; this fake
// cannot undo a write, so a rollback is read from d.tx.rolledBack).
//
// Also, for the same routes: a person's credentials (tests/helpers/secretsFake.js).
'use strict';

const { handleSecrets } = require('./secretsFake');

function grantsFake(d) {
  d.grants = d.grants || [];
  d.order = d.order || [];
  d.tx = { begun: 0, committed: 0, rolledBack: 0 };
  const api = {
    failNext: null,
    handle(f, params) {
      const s = handleSecrets(d, f, params); if (s) return s;
      if (f === 'SELECT id, revoked_at FROM mcp_grants WHERE id = ? FOR UPDATE') {
        return [d.grants.filter((g) => g.id === params[0]).map((g) => ({ id: g.id, revoked_at: g.revoked_at })), []];
      }
      if (f === 'SELECT id FROM mcp_grants WHERE user_id = ? AND revoked_at IS NULL ORDER BY id') {
        d.order.push(`grants:${params[0]}`);
        if (api.failNext) { const e = api.failNext; api.failNext = null; throw e; }
        return [d.grants.filter((g) => g.user_id === params[0] && !g.revoked_at).map((g) => ({ id: g.id })), []];
      }
      // replacePassword also reads the live connections of AI users, whole, to end the ones this person approved
      // (AI user B1). Here an AI user's connection is a grant row that names an approver.
      if (f.startsWith('SELECT g.* FROM mcp_grants g JOIN users u ON u.user = g.user_id WHERE g.revoked_at IS NULL AND ') && f.endsWith(' ORDER BY g.id')) {
        return [d.grants.filter((g) => !g.revoked_at && g.approved_by != null).map((g) => ({ ...g })), []];
      }
      if (f === 'UPDATE mcp_grants SET revoked_at = UTC_TIMESTAMP(), revoked_reason = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL') {
        const g = d.grants.find((x) => x.id === params[2] && !x.revoked_at);
        if (g) Object.assign(g, { revoked_at: 'now', revoked_reason: params[0], revoked_by: params[1] });
        return [{ affectedRows: g ? 1 : 0 }, []];
      }
      if (f === 'UPDATE mcp_tokens SET successor_enc = NULL WHERE grant_id = ? AND successor_enc IS NOT NULL') return [{ affectedRows: 0 }, []];
      return null;
    },
  };
  d.getConnection = async () => ({
    beginTransaction: async () => { d.tx.begun++; },
    commit: async () => { d.tx.committed++; },
    rollback: async () => { d.tx.rolledBack++; },
    release() {}, destroy() {},
    query: (sql, params) => d.query(sql, params),
  });
  return api;
}

module.exports = { grantsFake };
