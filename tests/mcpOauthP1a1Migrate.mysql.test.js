// tests/mcpOauthP1a1Migrate.mysql.test.js
//
/**
 * scripts/mcpOauthP1a1Migrate.js on REAL MySQL — the six mcp_* tables created
 * from ref/migrations/2026-12-23_mcp_oauth_p1a1_tables.sql and read back
 * against the shape the script parses from that same file.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_mcp_p1a1_test npx jest tests/mcpOauthP1a1Migrate.mysql.test.js --runInBand
 * The database name must end in _test, and its DEFAULT collation must be
 * utf8mb4_general_ci, as production's is (the tables inherit it; on any other
 * default the script says NO-GO and creates nothing — one test below proves
 * it). This suite DROPS and recreates the six mcp_* tables. Give it its own
 * database: no other twin creates these tables.
 *
 * WHAT IS LOCKED
 *   - CHECK writes nothing; --apply creates all six and they read back exactly
 *     as the file (the parse and information_schema agree on a real engine);
 *     a second run is a no-op GO;
 *   - a stopped run resumes: with the first two tables in place, --apply
 *     creates the other four;
 *   - a table already there with another shape — a column type, a missing
 *     unique key, an extra index, a bin column gone case-insensitive, a
 *     missing foreign key, a comment — is NO-GO and nothing is created;
 *   - the schema does what the design needs: a token hash and a request hash
 *     are unique; two client ids differing only in case are two clients; a
 *     grant level is one row per grant and level; the foreign keys refuse an
 *     orphan; the defaults (outcome 'started', scope '') apply.
 */
'use strict';

const mysql = require('mysql2/promise');
const M = require('../scripts/mcpOauthP1a1Migrate');
const { checkTwinUrl } = require('./helpers/twinUrl');

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[mcpOauthP1a1Migrate.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const LIVE_MODE = 'NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const quiet = { say: () => {} };
const H = (c) => c.repeat(64);

d('the six mcp_* tables on real MySQL', () => {
  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const present = async () => (await q("SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'mcp\\_%' ORDER BY TABLE_NAME")).map((r) => r.t);
  const dropAll = async () => { for (const t of M.TABLES.slice().reverse()) await q(`DROP TABLE IF EXISTS \`${t}\``); };
  async function runOn(opts) {
    const c = await pool.getConnection();
    try { return await M.run(c, { ...quiet, ...opts }); } finally { c.release(); }
  }
  const createOnly = async (names) => { for (const { table, sql } of M.plan()) if (names.includes(table)) await q(sql); };

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 3, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}'`));
    await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');     // production's default
  });
  afterAll(async () => { if (pool) { await dropAll(); await pool.end(); } });

  test('CHECK writes nothing; --apply creates all six, verified against the file; a second run is a no-op', async () => {
    await dropAll();
    const chk = await runOn({});
    expect([chk.ok, await present()]).toEqual([true, []]);
    const r = await runOn({ apply: true });
    expect([r.ok, r.created]).toEqual([true, M.TABLES.slice()]);
    expect(await present()).toEqual(M.TABLES.slice().sort());
    const again = await runOn({ apply: true });
    expect([again.ok, again.created]).toEqual([true, []]);
    expect((await runOn({})).line).toBe('CHECK OK — all 6 tables are in place as expected. GO (nothing to apply).');
  });

  test('the schema does its job: unique hashes, case-sensitive client ids, one row per grant and level, foreign keys, defaults', async () => {
    const dup = async (sql, p) => { try { await q(sql, p); return null; } catch (e) { return e.code; } };
    await q("INSERT INTO mcp_clients (client_id, redirect_uris, fetched_at) VALUES ('https://client.example/Meta.json', '[]', UTC_TIMESTAMP())");
    expect(await dup("INSERT INTO mcp_clients (client_id, redirect_uris, fetched_at) VALUES ('https://client.example/meta.json', '[]', UTC_TIMESTAMP())")).toBe(null);   // another case = another client
    expect(await dup("INSERT INTO mcp_clients (client_id, redirect_uris, fetched_at) VALUES ('https://client.example/Meta.json', '[]', UTC_TIMESTAMP())")).toBe('ER_DUP_ENTRY');
    const [{ id: client }] = await q("SELECT id FROM mcp_clients WHERE client_id = 'https://client.example/Meta.json'");
    expect((await q("SELECT COUNT(*) AS n FROM mcp_clients WHERE client_id = 'HTTPS://CLIENT.EXAMPLE/META.JSON'"))[0].n).toBe(0);

    const g = await q("INSERT INTO mcp_grants (user_id, mcp_client_id, redirect_uri, resource, host, jwt_version) VALUES (6, ?, 'https://cb.example/cb', 'https://app.example/mcp', 'app.example', 1)", [client]);
    expect(await dup("INSERT INTO mcp_grants (user_id, mcp_client_id, redirect_uri, resource, host, jwt_version) VALUES (6, 999999, 'x', 'y', 'z', 1)")).toBe('ER_NO_REFERENCED_ROW_2');
    await q("INSERT INTO mcp_grant_levels (grant_id, level, granted_by) VALUES (?, 'read', 6)", [g.insertId]);
    expect(await dup("INSERT INTO mcp_grant_levels (grant_id, level, granted_by) VALUES (?, 'read', 6)", [g.insertId])).toBe('ER_DUP_ENTRY');
    expect(await dup("INSERT INTO mcp_grant_levels (grant_id, level, granted_by) VALUES (999999, 'read', 6)")).toBe('ER_NO_REFERENCED_ROW_2');

    await q("INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at) VALUES (?, 'access', ?, UTC_TIMESTAMP())", [H('a'), g.insertId]);
    expect(await dup("INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at) VALUES (?, 'refresh', ?, UTC_TIMESTAMP())", [H('a'), g.insertId])).toBe('ER_DUP_ENTRY');
    expect(await dup("INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at) VALUES (?, 'access', ?, UTC_TIMESTAMP())", [H('A'), g.insertId])).toBe(null);       // bin: another hash
    expect(await dup("INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at) VALUES (?, 'access', 999999, UTC_TIMESTAMP())", [H('b')])).toBe('ER_NO_REFERENCED_ROW_2');
    // a refresh token has ONE successor: a forked chain is refused; NULL (codes, access tokens, a grant's first refresh) never collides
    const [{ id: first }] = await q('SELECT id FROM mcp_tokens WHERE token_hash = ?', [H('a')]);
    expect(await dup("INSERT INTO mcp_tokens (token_hash, kind, grant_id, rotated_from, expires_at) VALUES (?, 'refresh', ?, ?, UTC_TIMESTAMP())", [H('d'), g.insertId, first])).toBe(null);
    expect(await dup("INSERT INTO mcp_tokens (token_hash, kind, grant_id, rotated_from, expires_at) VALUES (?, 'refresh', ?, ?, UTC_TIMESTAMP())", [H('e'), g.insertId, first])).toBe('ER_DUP_ENTRY');

    const ar = "INSERT INTO mcp_auth_requests (request_hash, mcp_client_id, redirect_uri, code_challenge, resource, host, expires_at) VALUES (?, ?, 'https://cb.example/cb', 'ch', 'https://app.example/mcp', 'app.example', UTC_TIMESTAMP())";
    await q(ar, [H('c'), client]);
    expect(await dup(ar, [H('c'), client])).toBe('ER_DUP_ENTRY');
    expect((await q('SELECT scope, used_at, outcome FROM mcp_auth_requests WHERE request_hash = ?', [H('c')]))[0]).toEqual({ scope: '', used_at: null, outcome: null });

    const l = await q("INSERT INTO mcp_call_log (grant_id, user_id, mcp_client_id, tool) VALUES (?, 6, ?, 'whoami')", [g.insertId, client]);
    expect((await q('SELECT outcome, args_truncated, finished_at FROM mcp_call_log WHERE id = ?', [l.insertId]))[0]).toEqual({ outcome: 'started', args_truncated: 0, finished_at: null });
    expect((await q("SELECT COUNT(*) AS n FROM mcp_grants WHERE resource = 'https://app.example/MCP'"))[0].n).toBe(0);   // resource is compared exactly
    expect((await q("SELECT COUNT(*) AS n FROM mcp_grants WHERE resource = 'https://app.example/mcp'"))[0].n).toBe(1);
    expect(await dup('DELETE FROM mcp_grants WHERE id = ?', [g.insertId])).toBe('ER_ROW_IS_REFERENCED_2');      // a grant with levels and tokens is never deleted
    expect((await runOn({})).ok).toBe(true);                                                                    // rows do not disturb the check
  });

  test('a stopped run resumes: with the first two in place, --apply creates the other four', async () => {
    await dropAll();
    await createOnly(['mcp_clients', 'mcp_auth_requests']);
    const r = await runOn({ apply: true });
    expect([r.ok, r.created]).toEqual([true, ['mcp_grants', 'mcp_grant_levels', 'mcp_tokens', 'mcp_call_log']]);
  });

  test.each([
    ['a column type', "ALTER TABLE mcp_clients MODIFY fetched_at date NOT NULL COMMENT 'when the document was last fetched (UTC)'", /mcp_clients\.fetched_at is date, expected datetime/],
    ['a bin column gone case-insensitive', 'ALTER TABLE mcp_clients MODIFY client_id varchar(500) NOT NULL', /mcp_clients\.client_id collation utf8mb4_general_ci, expected utf8mb4_bin/],
    ['a missing unique key', 'ALTER TABLE mcp_clients DROP INDEX uk_mcp_clients_client_id', /index uk_mcp_clients_client_id is missing/],
    ['an extra index', 'ALTER TABLE mcp_clients ADD INDEX extra_ix (fetched_at)', /unexpected index extra_ix/],
    ['a column comment', "ALTER TABLE mcp_clients MODIFY fetched_at datetime NOT NULL COMMENT 'other'", /mcp_clients\.fetched_at comment differs/],
    ['a table comment', "ALTER TABLE mcp_clients COMMENT='other'", /mcp_clients table comment differs/],
    ['a nullable column', 'ALTER TABLE mcp_clients MODIFY redirect_uris json NULL', /redirect_uris IS_NULLABLE YES/],
  ])('mcp_clients already there with %s different → NO-GO, nothing created', async (_, alter, re) => {
    await dropAll();
    await createOnly(['mcp_clients']);
    await q(alter);
    const lines = [];
    const r = await runOn({ apply: true, say: (x) => lines.push(x) });
    expect([r.ok, r.created, await present()]).toEqual([false, [], ['mcp_clients']]);
    expect(lines.join('\n')).toMatch(re);
  });

  test('a child whose foreign key is missing → NO-GO', async () => {
    await dropAll();
    await createOnly(['mcp_clients', 'mcp_auth_requests', 'mcp_grants', 'mcp_grant_levels']);
    await q('ALTER TABLE mcp_grant_levels DROP FOREIGN KEY fk_mcp_grant_levels_grant');
    const lines = [];
    const r = await runOn({ apply: true, say: (x) => lines.push(x) });
    expect([r.ok, r.created]).toEqual([false, []]);
    expect(lines.join('\n')).toMatch(/mcp_grant_levels: foreign keys are \[\]/);
  });

  test('a database whose default collation is not general_ci: the tables would inherit it → NO-GO, nothing created', async () => {
    await dropAll();
    await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci');
    try {
      const lines = [];
      const r = await runOn({ apply: true, say: (x) => lines.push(x) });
      expect([r.ok, r.created, await present()]).toEqual([false, [], []]);
      expect(lines.join('\n')).toMatch(/default collation is utf8mb4_0900_ai_ci, not utf8mb4_general_ci/);
    } finally {
      await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
      await dropAll();
    }
  });
});
