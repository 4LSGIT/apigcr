/**
 * scripts/mcpOauthP1a1Migrate.js — the migration file's parse (pure), and
 * every path of run() over a stand-in connection that answers
 * information_schema the way MySQL 8.4 does for these tables (measured on the
 * real engine by tests/mcpOauthP1a1Migrate.mysql.test.js, gated). The file's
 * conventions are pinned here too, so CI sees them without a database.
 */
'use strict';
const fs = require('fs');
const M = require('../scripts/mcpOauthP1a1Migrate');

const TEXT = fs.readFileSync(M.MIGRATION, 'utf8');
const GC = 'utf8mb4_general_ci';
const quiet = { say: () => {} };

/** A stand-in DB: `have` maps table → the shape it reads back as. */
function db(over = {}) {
  const st = { have: {}, coll: {}, failOn: null, dbColl: GC, ...over };
  const calls = [];
  const conn = {
    st, calls,
    async query(sql, params) {
      calls.push(sql);
      const t = params && params[0];
      if (/^SET SESSION/.test(sql)) return [{}];
      if (sql === M.SQL.who) return [[{ cu: 'app@%', db: 'yc', v: '8.4.13', dbColl: st.dbColl }]];
      if (sql === M.SQL.table) { const s = st.have[t]; return [s ? [{ coll: st.coll[t] || GC, comment: s.comment, engine: 'InnoDB' }] : []]; }
      if (sql === M.SQL.columns) return [(st.have[t] ? st.have[t].columns : []).map((c) => ({ ...c }))];
      if (sql === M.SQL.indexes) {
        const out = [];
        for (const [name, d] of Object.entries(st.have[t] ? st.have[t].indexes : {})) d.cols.forEach((col, i) => out.push({ name, col, seq: i + 1, nonUnique: d.unique ? 0 : 1 }));
        return [out];
      }
      if (sql === M.SQL.fks) return [Object.entries(st.have[t] ? st.have[t].fks : {}).map(([name, f]) => ({ name, ...f }))];
      const m = /^CREATE TABLE IF NOT EXISTS (\w+) \(/.exec(sql);
      if (m) {
        if (st.failOn === m[1]) { const e = new Error('boom'); e.code = 'ER_TEST'; throw e; }
        st.have[m[1]] = M.shapeOf(sql);
        return [{}];
      }
      throw new Error('unscripted SQL: ' + sql);
    },
  };
  return conn;
}
const creates = (c) => c.calls.filter((s) => /^CREATE TABLE/.test(s)).map((s) => /EXISTS (\w+)/.exec(s)[1]);
const allShapes = () => Object.fromEntries(M.plan().map((p) => [p.table, JSON.parse(JSON.stringify(p.shape))]));

describe('the migration file', () => {
  const p = M.plan();

  test('six tables, parents before children, exactly these columns (adding one is a deliberate edit here)', () => {
    expect(p.map((x) => x.table)).toEqual(['mcp_clients', 'mcp_auth_requests', 'mcp_grants', 'mcp_grant_levels', 'mcp_tokens', 'mcp_call_log']);
    expect(Object.fromEntries(p.map((x) => [x.table, x.shape.columns.map((c) => c.name).join(' ')]))).toEqual({
      mcp_clients: 'id client_id client_name redirect_uris fetched_at created_at',
      mcp_auth_requests: 'id request_hash mcp_client_id redirect_uri code_challenge resource scope state host request_ip user_agent created_at expires_at used_at outcome user_id',
      mcp_grants: 'id user_id mcp_client_id auth_request_id redirect_uri resource host jwt_version reset_risk_ack_at created_at last_used_at idle_warned_at revoked_at revoked_reason revoked_by',
      mcp_grant_levels: 'id grant_id level granted_at expires_at granted_by expiry_warned_at removed_at',
      mcp_tokens: 'id token_hash kind grant_id auth_request_id rotated_from created_at expires_at spent_at successor_enc successor_until',
      mcp_call_log: 'id grant_id user_id mcp_client_id tool method route tier args args_truncated outcome http_status error duration_ms request_ip user_agent created_at finished_at',
    });
  });

  test('conventions: no DEFAULT CHARSET (tables inherit general_ci); every table and every bin column says why in a comment', () => {
    expect(TEXT.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n')).not.toMatch(/DEFAULT CHARSET|CHARSET=/i);
    for (const { table, shape } of p) {
      expect([table, shape.comment.length > 20]).toEqual([table, true]);
      for (const c of shape.columns.filter((x) => x.coll === 'utf8mb4_bin')) expect([table, c.name, c.comment.length > 10]).toEqual([table, c.name, true]);
    }
  });

  test('opaque case-sensitive values are utf8mb4_bin — exactly these; hashes are char(64); no token is stored in clear', () => {
    const bin = p.flatMap(({ table, shape }) => shape.columns.filter((c) => c.coll === 'utf8mb4_bin').map((c) => `${table}.${c.name}`));
    expect(bin).toEqual(['mcp_clients.client_id', 'mcp_auth_requests.request_hash', 'mcp_auth_requests.redirect_uri', 'mcp_auth_requests.code_challenge',
      'mcp_auth_requests.resource', 'mcp_auth_requests.state', 'mcp_grants.redirect_uri', 'mcp_grants.resource', 'mcp_tokens.token_hash']);
    const col = (t, n) => p.find((x) => x.table === t).shape.columns.find((c) => c.name === n);
    expect([col('mcp_tokens', 'token_hash').type, col('mcp_auth_requests', 'request_hash').type]).toEqual(['char(64)', 'char(64)']);
    const all = p.flatMap(({ shape }) => shape.columns.map((c) => c.name));
    expect(all.filter((n) => /^(token|access_token|refresh_token|code|secret|request_id)$/.test(n))).toEqual([]);
  });

  test('keys: each hash and client id is UNIQUE; every foreign key points at an mcp_ table created earlier in the file and has an index leading with its column', () => {
    const by = Object.fromEntries(p.map((x) => [x.table, x.shape]));
    expect(by.mcp_tokens.indexes.uk_mcp_tokens_hash).toEqual({ cols: ['token_hash'], unique: true });
    expect(by.mcp_auth_requests.indexes.uk_mcp_auth_requests_hash).toEqual({ cols: ['request_hash'], unique: true });
    expect(by.mcp_clients.indexes.uk_mcp_clients_client_id).toEqual({ cols: ['client_id'], unique: true });
    expect(by.mcp_grant_levels.indexes.uk_mcp_grant_levels).toEqual({ cols: ['grant_id', 'level'], unique: true });
    const fks = p.flatMap(({ table, shape }) => Object.entries(shape.fks).map(([n, f]) => [table, n, f.col, f.refTable, f.refCol]));
    expect(fks).toEqual([
      ['mcp_auth_requests', 'fk_mcp_auth_requests_client', 'mcp_client_id', 'mcp_clients', 'id'],
      ['mcp_grants', 'fk_mcp_grants_client', 'mcp_client_id', 'mcp_clients', 'id'],
      ['mcp_grant_levels', 'fk_mcp_grant_levels_grant', 'grant_id', 'mcp_grants', 'id'],
      ['mcp_tokens', 'fk_mcp_tokens_grant', 'grant_id', 'mcp_grants', 'id'],
    ]);
    for (const [table, , col, refTable] of fks) {
      expect(M.TABLES.indexOf(refTable)).toBeLessThan(M.TABLES.indexOf(table));
      expect([table, col, Object.values(by[table].indexes).some((i) => i.cols[0] === col)]).toEqual([table, col, true]);
    }
  });

  test('silent truncation is named: every bounded value a client supplies says in its comment that longer is refused (sql_mode is not strict)', () => {
    const col = (t, n) => p.find((x) => x.table === t).shape.columns.find((c) => c.name === n);
    for (const [t, n] of [['mcp_clients', 'client_id'], ['mcp_auth_requests', 'redirect_uri'], ['mcp_auth_requests', 'code_challenge'],
      ['mcp_auth_requests', 'resource'], ['mcp_auth_requests', 'scope'], ['mcp_auth_requests', 'state']]) expect([t, n, /refused/i.test(col(t, n).comment)]).toEqual([t, n, true]);
    expect(p.find((x) => x.table === 'mcp_tokens').shape.comment).toMatch(/KEPT until their grant is dead/);
    expect(col('mcp_tokens', 'rotated_from')).toMatchObject({ type: 'bigint unsigned', nullable: 'YES' });
    expect(p.find((x) => x.table === 'mcp_tokens').shape.indexes.uk_mcp_tokens_rotated_from).toEqual({ cols: ['rotated_from'], unique: true });   // one successor per refresh token
    expect(p.find((x) => x.table === 'mcp_auth_requests').shape.comment).toMatch(/APPROVED row is kept while its grant exists/);
  });

  test('the parse never guesses: an unknown column line, a non-CREATE statement, a missing or reordered table all throw', () => {
    expect(() => M.shapeOf('CREATE TABLE IF NOT EXISTS x (\n  id int NOT NULL,\n  y geometry NOT NULL,\n  PRIMARY KEY (id)\n) ENGINE=InnoDB COMMENT=\'c\'')).toThrow(/unreadable column line: y geometry/);
    expect(() => M.shapeOf('CREATE TABLE IF NOT EXISTS x (\n  id int NOT NULL,\n  PRIMARY KEY (id)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4')).toThrow(/unreadable table options/);
    expect(() => M.statements('DROP TABLE users;\n')).toThrow(/not CREATE TABLE IF NOT EXISTS/);
    const without = TEXT.replace(/CREATE TABLE IF NOT EXISTS mcp_call_log[\s\S]*$/, '');
    expect(() => M.plan(without)).toThrow(/expected \(mcp_clients, .*mcp_call_log\)/);
  });

  test('the parse reads defaults, extras and inherited collation the way information_schema reports them', () => {
    const col = (t, n) => p.find((x) => x.table === t).shape.columns.find((c) => c.name === n);
    expect(col('mcp_clients', 'id')).toMatchObject({ type: 'int', nullable: 'NO', dflt: null, coll: null, extra: 'auto_increment' });
    expect(col('mcp_clients', 'created_at')).toMatchObject({ type: 'datetime', nullable: 'NO', dflt: 'CURRENT_TIMESTAMP', extra: 'DEFAULT_GENERATED' });
    expect(col('mcp_call_log', 'outcome')).toMatchObject({ type: 'varchar(16)', nullable: 'NO', dflt: 'started', coll: GC, extra: '' });
    expect(col('mcp_call_log', 'args_truncated')).toMatchObject({ type: 'tinyint(1)', dflt: '0', coll: null });
    expect(col('mcp_tokens', 'successor_enc')).toMatchObject({ type: 'text', nullable: 'YES', dflt: null, coll: GC });
    expect(col('mcp_clients', 'client_id').comment).toContain("the client's id");          // '' in SQL → ' read back
    expect([M.normType('int(11)'), M.normType('tinyint(4)'), M.normType('tinyint(1)'), M.normType('bigint(20) unsigned')]).toEqual(['int', 'tinyint', 'tinyint(1)', 'bigint unsigned']);
  });
});

describe('run()', () => {
  test('CHECK on an empty database: GO, six to create, nothing created', async () => {
    const c = db();
    const r = await M.run(c, quiet);
    expect([r.ok, creates(c)]).toEqual([true, []]);
    expect(r.line).toBe('CHECK OK — GO. 6 of 6 to create. Next: node scripts/mcpOauthP1a1Migrate.js --apply');
  });

  test('--apply: the session settings first, six CREATEs in file order, verified; a second run creates nothing', async () => {
    const c = db();
    const r = await M.run(c, { apply: true, ...quiet });
    expect([r.ok, r.created, creates(c)]).toEqual([true, M.TABLES.slice(), M.TABLES.slice()]);
    expect(c.calls.slice(0, 2)).toEqual(["SET SESSION time_zone = '+00:00'", 'SET SESSION lock_wait_timeout = 5']);
    expect(r.line).toMatch(/^APPLIED — the 6 mcp_\* tables are verified\. GO\./);
    c.calls.length = 0;
    const again = await M.run(c, { apply: true, ...quiet });
    expect([again.ok, again.created, creates(c)]).toEqual([true, [], []]);
    expect(again.line).toMatch(/^ALREADY IN PLACE/);
    expect((await M.run(c, quiet)).line).toBe('CHECK OK — all 6 tables are in place as expected. GO (nothing to apply).');
  });

  test('a CREATE that fails mid-way: NO-GO naming what was created; the next --apply creates only the rest', async () => {
    const c = db({ failOn: 'mcp_grant_levels' });
    const r = await M.run(c, { apply: true, ...quiet });
    expect([r.ok, r.created]).toEqual([false, ['mcp_clients', 'mcp_auth_requests', 'mcp_grants']]);
    expect(r.line).toMatch(/CREATE TABLE mcp_grant_levels failed: ER_TEST boom\. Created so far: mcp_clients, mcp_auth_requests, mcp_grants\. Re-run/);
    c.st.failOn = null; c.calls.length = 0;
    const again = await M.run(c, { apply: true, ...quiet });
    expect([again.ok, again.created]).toEqual([true, ['mcp_grant_levels', 'mcp_tokens', 'mcp_call_log']]);
  });

  const drift = [
    ['a column type', (h) => { h.mcp_tokens.columns.find((c) => c.name === 'token_hash').type = 'varchar(64)'; }, /mcp_tokens\.token_hash is varchar\(64\), expected char\(64\)/],
    ['a nullable column', (h) => { h.mcp_grants.columns.find((c) => c.name === 'user_id').nullable = 'YES'; }, /mcp_grants\.user_id IS_NULLABLE YES/],
    ['a default', (h) => { h.mcp_call_log.columns.find((c) => c.name === 'outcome').dflt = 'ok'; }, /mcp_call_log\.outcome DEFAULT ok/],
    ['a bin column gone general_ci', (h) => { h.mcp_tokens.columns.find((c) => c.name === 'token_hash').coll = GC; }, /mcp_tokens\.token_hash collation utf8mb4_general_ci, expected utf8mb4_bin/],
    ['an extra', (h) => { h.mcp_clients.columns.find((c) => c.name === 'id').extra = ''; }, /mcp_clients\.id EXTRA ""/],
    ['a column comment', (h) => { h.mcp_tokens.columns.find((c) => c.name === 'kind').comment = 'x'; }, /mcp_tokens\.kind comment differs/],
    ['a missing column', (h) => { h.mcp_grants.columns = h.mcp_grants.columns.filter((c) => c.name !== 'jwt_version'); }, /mcp_grants columns are/],
    ['an extra column', (h) => { h.mcp_grants.columns.push({ name: 'x', type: 'int', nullable: 'YES', dflt: null, coll: null, extra: '', comment: '' }); }, /mcp_grants columns are/],
    ['reordered columns', (h) => { h.mcp_grant_levels.columns.reverse(); }, /mcp_grant_levels columns are/],
    ['a missing index', (h) => { delete h.mcp_tokens.indexes.uk_mcp_tokens_hash; }, /mcp_tokens: index uk_mcp_tokens_hash is missing/],
    ['a unique index gone plain', (h) => { h.mcp_tokens.indexes.uk_mcp_tokens_hash.unique = false; }, /uk_mcp_tokens_hash is not unique, expected unique/],
    ['an index on other columns', (h) => { h.mcp_grant_levels.indexes.uk_mcp_grant_levels.cols = ['grant_id']; }, /uk_mcp_grant_levels is \(grant_id\)/],
    ['an unexpected index', (h) => { h.mcp_clients.indexes.extra = { cols: ['client_name'], unique: false }; }, /mcp_clients: unexpected index extra/],
    ['a missing foreign key', (h) => { h.mcp_tokens.fks = {}; }, /mcp_tokens: foreign keys are \[\]/],
    ['a foreign key to another table', (h) => { h.mcp_tokens.fks.fk_mcp_tokens_grant.refTable = 'users'; }, /mcp_tokens: foreign keys are/],
    ['a table comment', (h) => { h.mcp_call_log.comment = 'x'; }, /mcp_call_log table comment differs/],
  ];
  test.each(drift)('a table already there with %s different → NO-GO, nothing created, CHECK and --apply alike', async (_, bend, re) => {
    for (const apply of [false, true]) {
      const have = allShapes(); delete have.mcp_call_log; delete have.mcp_tokens;
      const full = allShapes(); have.mcp_tokens = full.mcp_tokens; have.mcp_call_log = full.mcp_call_log;
      bend(have);
      const lines = [];
      const c = db({ have });
      const r = await M.run(c, { apply, say: (x) => lines.push(x) });
      expect([apply, r.ok, creates(c)]).toEqual([apply, false, []]);
      expect(lines.join('\n')).toMatch(re);
      expect(r.line).toBe('NO-GO — the database is not in a state this script expects (above). Nothing was changed.');
    }
  });

  test('a table on the wrong collation (a database whose default is not general_ci) → NO-GO', async () => {
    const c = db({ have: allShapes(), coll: { mcp_grants: 'utf8mb4_0900_ai_ci' } });
    const lines = [];
    const r = await M.run(c, { apply: true, say: (x) => lines.push(x) });
    expect(r.ok).toBe(false);
    expect(lines.join('\n')).toMatch(/mcp_grants collation utf8mb4_0900_ai_ci, expected utf8mb4_general_ci/);
  });

  test('a database whose default collation is not general_ci → NO-GO before any CREATE while a table is missing; irrelevant once all six exist', async () => {
    for (const apply of [false, true]) {
      const have = allShapes(); delete have.mcp_call_log;
      const c = db({ have, dbColl: 'utf8mb4_0900_ai_ci' });
      const lines = [];
      const r = await M.run(c, { apply, say: (x) => lines.push(x) });
      expect([apply, r.ok, creates(c)]).toEqual([apply, false, []]);
      expect(lines.join('\n')).toMatch(/default collation is utf8mb4_0900_ai_ci, not utf8mb4_general_ci/);
    }
    expect((await M.run(db({ have: allShapes(), dbColl: 'utf8mb4_0900_ai_ci' }), quiet)).ok).toBe(true);
  });

  test('a migration file that no longer parses → NO-GO before any query', async () => {
    const c = db();
    const r = await M.run(c, { apply: true, ...quiet, text: TEXT.replace('kind varchar(8) NOT NULL', 'kind geometry NOT NULL') });
    expect([r.ok, c.calls.length]).toEqual([false, 0]);
    expect(r.line).toMatch(/unreadable column line: kind geometry/);
  });
});
