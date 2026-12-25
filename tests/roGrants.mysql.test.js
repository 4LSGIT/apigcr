// tests/roGrants.mysql.test.js
//
/**
 * The read-only account's grants on REAL MySQL (lib/roGrants.js,
 * scripts/roGrantsProvision.js) — what only the engine can say: what a grant
 * lets an account read, and what it refuses.
 *
 * ── GATED ON YC_ROGRANTS_MYSQL_URL — SKIPPED OTHERWISE ─────────────────────
 *   YC_ROGRANTS_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_rogrants2_test \
 *     npx jest tests/roGrants.mysql.test.js
 * A local scratch server, as an account that may create databases and
 * accounts, reached by TCP. Judged ONCE by tests/helpers/twinUrl.js checkTwinUrl() (an
 * explicit port that is not 3306, no socket path, a *_test database), plus
 * two rules of its own: a local host, and a database named yc_rogrants…, for
 * it CREATES AND DROPS that database. It also creates and drops the accounts
 * yc_rog2_ro_test, yc_rog2_app_test and yc_rog2_adm_test, two roles, and three
 * more databases named from the first — with every `_` turned into `x` (a
 * NEIGHBOUR: a name the first one covers when it is read as a pattern), with
 * every `_` taken out (a name the two readings agree on), and that one with a
 * letter outside ASCII at its end — and leaves nothing behind.
 *
 * IT CHANGES A SERVER GLOBAL, SO IT RUNS ALONE, ON A PRIVATE SERVER — never on
 * a scratch server other suites or sessions use (CLAUDE.md, the rule for a twin
 * that changes a server global). One block sets @@partial_revokes to 0 and then
 * to 1 (how the server reads a database's name in a grant on the whole of it)
 * and RESTORES the value it found when the block ends. While it is flipped,
 * another suite's GRANT on the same server means something else; after a run
 * that was killed, read SELECT @@GLOBAL.partial_revokes and put the server's
 * own value back. Everything outside that block runs under
 * the value the server has, with every grant written in the form that is exact
 * for it: run the suite on a server started with 0 and on one started with 1.
 *
 *   1. The script, stage by stage, through its exported run(): CHECK, the
 *      refusals, --apply, resuming after a failure at each stage. After it the
 *      read-only account, signed in for real, is refused every withheld table
 *      with errno 1142 in every form listed in REFUSED_FORMS.
 *   2. reconcile / reconcileSoon on the pools production builds
 *      (lib/dbPoolFactory.js), aimed at the scratch server.
 * ONE TEST HOLDS THE SERVER'S BACKUP LOCK for about four seconds: every other
 * suite's DDL on the same server waits meanwhile. Give this one a server of
 * its own while others run.
 * The command-line half of the script (its .env, the proxy) is not run here.
 * Every value is made up; the passwords are random per run.
 */
'use strict';

const crypto = require('crypto');
const mysql = require('mysql2/promise');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_ROGRANTS_MYSQL_URL);
if (!TWIN.ok && process.env.YC_ROGRANTS_MYSQL_URL) {
  console.warn(`[roGrants.mysql] YC_ROGRANTS_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) && /^yc_rogrants/.test(TWIN.config.database) ? describe : describe.skip;

const mockAlert = jest.fn();
jest.mock('../lib/alerting', () => ({ alert: (...a) => mockAlert(...a) }));
jest.mock('../lib/platformDb', () => ({ platformDb: () => ({ sink: true }), codeOf: jest.requireActual('../lib/platformDb').codeOf }));
// tenant 1's own pools are never built here (their env would dial the developer's proxy)
jest.mock('../startup/db', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReadonly', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReport', () => { throw new Error('not in this suite'); });

const roGrants = require('../lib/roGrants');
const factory = require('../lib/dbPoolFactory');
const script = require('../scripts/roGrantsProvision');

const DENIED = 1142;
const WITHHELD = ['app_settings_versions', 'email_ingest_sources', 'mcp_auth_requests', 'mcp_tokens', 'user_secrets'];
// every way the review found, or could think of, to reach a value; `users` shares `user` with one, `rog_notes` `id` with the others
const SHARED = { app_settings_versions: ['rog_notes', 'id'], user_secrets: ['users', 'user'], mcp_tokens: ['rog_notes', 'id'], mcp_auth_requests: ['rog_notes', 'id'], email_ingest_sources: ['rog_notes', 'id'] };
const SECRET = { app_settings_versions: 'old_value', user_secrets: 'password_hash', mcp_tokens: 'token_hash', mcp_auth_requests: 'request_hash', email_ingest_sources: 'api_key' };
const REFUSED_FORMS = (t) => {
  const [o, col] = SHARED[t];
  const s = SECRET[t];
  return [
    `SELECT ${s} FROM ${t}`, `SELECT * FROM ${t}`, `SELECT COUNT(*) FROM ${t}`, `TABLE ${t}`,
    `SELECT o.${col} FROM ${o} o JOIN ${t} USING (${col})`,
    `SELECT o.${col} FROM ${o} o LEFT JOIN ${t} USING (${col})`,
    `SELECT ${col} FROM ${o} NATURAL JOIN ${t}`,
    `SELECT o.${col} FROM ${o} o JOIN ${t} s ON s.${col} = o.${col} WHERE s.${s} LIKE 'a%'`,
    `SELECT ${col} FROM ${o} WHERE ${col} IN (SELECT ${col} FROM ${t})`,
    `SELECT (SELECT ${s} FROM ${t} LIMIT 1)`,
    `SELECT x.v FROM (SELECT ${s} AS v FROM ${t}) x`,
    `SELECT ${col} FROM ${o} UNION SELECT ${s} FROM ${t}`,
    `EXPLAIN SELECT * FROM ${t} WHERE ${s} = 'x'`,
    `EXPLAIN FORMAT=TREE SELECT * FROM ${t}`, `EXPLAIN FORMAT=JSON SELECT * FROM ${t}`, `EXPLAIN ANALYZE SELECT * FROM ${t}`,
    `EXPLAIN FORMAT=TREE SELECT 1 FROM ${o} JOIN ${t} USING (${col})`, `EXPLAIN FORMAT=JSON SELECT 1 FROM ${o} NATURAL JOIN ${t}`,
    `SHOW CREATE TABLE ${t}`, `SHOW COLUMNS FROM ${t}`, `DESCRIBE ${t}`, `SHOW INDEX FROM ${t}`,
  ];
};

suite('the read-only account reads table by table — real engine', () => {
  jest.setTimeout(60000);
  const RO = 'yc_rog2_ro_test';
  const APP = 'yc_rog2_app_test';
  const ADM = 'yc_rog2_adm_test';
  const admA = `'${ADM}'@'%'`;
  const roA = `'${RO}'@'%'`;
  const appA = `'${APP}'@'%'`;
  const pw = { [RO]: crypto.randomBytes(12).toString('hex'), [APP]: crypto.randomBytes(12).toString('hex'), [ADM]: crypto.randomBytes(12).toString('hex') };
  const ENV = { user_ro: RO, password_ro: 'set', K_SERVICE: 'svc', ENVIRONMENT: 'production' };
  const DB = TWIN.ok ? TWIN.config.database : '';
  const dbQ = `\`${DB}\``;
  const NEIGHBOUR = DB.replace(/_/g, 'x');              // covered by `DB` read as a pattern
  const PLAIN = DB.replace(/_/g, '');                   // no `_`, no `%`: one reading
  const ACCENT = `${PLAIN}é`;                           // its last letter is two bytes
  const BARE = dbQ;                                     // the two ways to write DB in a grant on the whole of it
  const ESCAPED = `\`${DB.replace(/_/g, '\\_')}\``;
  let literal;                                          // how the server reads such a name: asked in beforeAll
  let dbX = dbQ;                                        // …and the form that is this database alone under it
  let boot; let root; let out;
  let open = []; let pools = [];

  const as = async (user) => { const c = await mysql.createConnection({ ...TWIN.config, user, password: pw[user], timezone: 'Z' }); c.on('error', () => {}); open.push(c); return c; };
  const poolOf = (build, user, database = DB) => {
    const p = factory[build]({ target: { config: { host: TWIN.config.host, port: TWIN.config.port } }, user, password: pw[user], database });
    pools.push(p);
    return p;
  };
  const appPool = () => poolOf('buildMain', APP);
  const roPool = () => poolOf('buildReadonly', RO);
  const optsOf = (apply, extra) => ({ apply, roUser: RO, roHost: '%', appUser: APP, appHost: '%', proveAs: () => as(RO), log: (l) => out.push(l), ...extra });
  const run = (apply, extra, conn = root) => { out = []; return script.run(conn, optsOf(apply, extra)); };
  const verdicts = () => out.join('\n').split('\n').filter((l) => /^(GO|GO-PENDING|NO-GO) /.test(l));
  const errnoOf = async (p) => { try { await p; return 0; } catch (e) { return e.errno || e.code; } };
  const grantsOf = async (a) => (await root.query(`SHOW GRANTS FOR ${a}`))[0].map((r) => Object.values(r)[0]).sort();

  async function dropAccounts() { for (const a of [roA, appA, admA]) await boot.query(`DROP USER IF EXISTS ${a}`); }
  async function closeAll() {
    for (const c of open) c.destroy();
    for (const p of pools) await p.end().catch(() => {});
    open = []; pools = [];
  }

  const TABLES = [
    'CREATE TABLE users (user tinyint PRIMARY KEY, username varchar(40), email varchar(80), password_version int NOT NULL DEFAULT 0)',
    'CREATE TABLE user_secrets (user tinyint PRIMARY KEY, password_hash varchar(255), reset_token varchar(64), reset_expires datetime)',
    'CREATE TABLE mcp_tokens (id bigint PRIMARY KEY, token_hash char(64), successor_enc text)',
    'CREATE TABLE mcp_auth_requests (id int PRIMARY KEY, request_hash char(64))',
    'CREATE TABLE email_ingest_sources (id int PRIMARY KEY, name varchar(64), api_key varchar(255))',
    'CREATE TABLE app_settings (`key` varchar(64) PRIMARY KEY, value text, is_secret tinyint)',
    'CREATE TABLE app_settings_versions (id int PRIMARY KEY, setting_key varchar(100), old_value text, new_value text)',
    "INSERT INTO app_settings_versions VALUES (1, 'k', 'OLD', 'NEW')",
    'CREATE TABLE cta_links (id int PRIMARY KEY, password_hash varchar(100))',
    'CREATE TABLE rog_notes (id int PRIMARY KEY, body text)',
    'CREATE VIEW rog_view AS SELECT id, body FROM rog_notes',
    "INSERT INTO users VALUES (1, 'a.person', 'a@example.test', 0)",
    "INSERT INTO user_secrets VALUES (1, 'HASH', 'TOKEN', NULL)",
    "INSERT INTO mcp_tokens VALUES (1, 'THASH', NULL)", "INSERT INTO mcp_auth_requests VALUES (1, 'RHASH')",
    "INSERT INTO email_ingest_sources VALUES (1, 'src', 'KEY')", "INSERT INTO rog_notes VALUES (1, 'n')",
  ];
  /** A database of the same tables under another name, and a root connection on it. */
  const another = async (name) => {
    await boot.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    const c = await mysql.createConnection({ ...TWIN.config, database: name, timezone: 'Z' });
    c.on('error', () => {}); open.push(c);
    for (const sql of TABLES) await c.query(sql);
    return c;
  };
  const dropOthers = async () => { for (const name of [NEIGHBOUR, PLAIN, ACCENT]) await boot.query(`DROP DATABASE IF EXISTS \`${name}\``); };
  const newAccounts = async () => { for (const [a, u] of [[roA, RO], [appA, APP]]) await boot.query(`CREATE USER ${a} IDENTIFIED BY '${pw[u]}'`); };

  beforeAll(async () => {
    const { database, ...server } = TWIN.config;
    boot = await mysql.createConnection({ ...server, timezone: 'Z' });
    literal = await roGrants.namesAsWritten(boot);
    expect(typeof literal).toBe('boolean');
    dbX = roGrants.exactScope(DB, literal).slice(0, -2);
    expect(dbX).toBe(literal ? BARE : ESCAPED);
  });
  afterAll(async () => {
    if (!boot) return;
    await closeAll();
    if (root) root.destroy();
    await dropAccounts();
    await dropOthers();
    await boot.query(`DROP DATABASE IF EXISTS ${dbQ}`);
    await boot.end();
  });

  // the two accounts as production has them before the switch
  beforeEach(async () => {
    mockAlert.mockClear();
    await closeAll();
    if (root) root.destroy();
    await dropAccounts();
    await dropOthers();
    await boot.query(`DROP DATABASE IF EXISTS ${dbQ}`);
    await boot.query(`CREATE DATABASE ${dbQ} CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    root = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    root.on('error', () => {});
    for (const sql of TABLES) await root.query(sql);
    await newAccounts();
    // each on the name that is this database alone, as the server reads names
    await root.query(`GRANT SELECT ON ${dbX}.* TO ${roA}`);
    await root.query(`GRANT ALL PRIVILEGES ON ${dbX}.* TO ${appA}`);
  });

  const ORDINARY = ['app_settings', 'cta_links', 'rog_notes', 'rog_view', 'users'];
  const SETTLED_RO = ['GRANT USAGE ON *.* TO `yc_rog2_ro_test`@`%`', ...ORDINARY.map((t) => `GRANT SELECT ON ${dbQ}.\`${t}\` TO \`yc_rog2_ro_test\`@\`%\``)].sort();
  const beforeRo = () => ['GRANT USAGE ON *.* TO `yc_rog2_ro_test`@`%`', `GRANT SELECT ON ${dbX}.* TO \`yc_rog2_ro_test\`@\`%\``].sort();
  const expectSettled = async () => {
    expect(await grantsOf(roA)).toEqual(SETTLED_RO);
    expect(await grantsOf(appA)).toContain(`GRANT ALL PRIVILEGES ON ${dbX}.* TO \`yc_rog2_app_test\`@\`%\` WITH GRANT OPTION`);
  };

  describe('the root script', () => {
    test('CHECK writes nothing, before and after; one verdict line that names the next command', async () => {
      const ro = await as(RO);
      expect((await ro.query('SELECT password_hash FROM user_secrets'))[0]).toEqual([{ password_hash: 'HASH' }]);   // what the switch is for
      const app = await grantsOf(appA);
      await expect(run(false)).resolves.toEqual({ ok: true, settled: false });
      expect(verdicts()).toEqual(['GO — CHECK passed, nothing written. Next: once the build with lib/roGrants.js is live, node scripts/roGrantsProvision.js --apply']);
      expect(await grantsOf(roA)).toEqual(beforeRo());
      expect(await grantsOf(appA)).toEqual(app);
      await run(true);
      await expect(run(false)).resolves.toEqual({ ok: true, settled: true });
      expect(verdicts()).toEqual([expect.stringMatching(/^GO — CHECK passed, nothing written: the grants are in place\. CHECK cannot tell .* Next: if the last --apply did not end in GO, node scripts\/roGrantsProvision\.js --apply .*; if it did, nothing$/)]);
      for (const secret of Object.values(pw)) expect(out.join('\n')).not.toContain(secret);
    });

    test('--apply: every withheld table is refused with 1142 in every form; everything else reads; the account still cannot write; a rerun proves it again', async () => {
      const early = await as(RO);                                    // a connection from before the switch
      await expect(run(true)).resolves.toEqual({ ok: true });
      expect(verdicts()).toHaveLength(1);
      await expectSettled();
      const ro = await as(RO);
      for (const t of WITHHELD) {
        for (const sql of REFUSED_FORMS(t)) expect([sql, await errnoOf(ro.query(sql))]).toEqual([sql, DENIED]);
        for (const v of ['COLUMNS', 'TABLES', 'STATISTICS']) {
          const [[r]] = await ro.query(`SELECT COUNT(*) AS n FROM information_schema.${v} WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`, [DB, t]);
          expect([v, t, r.n]).toEqual([v, t, 0]);
        }
      }
      for (const t of ORDINARY) await ro.query(`SELECT * FROM ${t}`);
      expect((await ro.query('SELECT * FROM users'))[0]).toEqual([{ user: 1, username: 'a.person', email: 'a@example.test', password_version: 0 }]);
      expect(await errnoOf(ro.query("INSERT INTO rog_notes VALUES (2, 'x')"))).toBe(DENIED);
      // the connection from before was closed: MySQL would have let it go on reading
      expect(await errnoOf(early.query('SELECT * FROM user_secrets'))).not.toBe(0);
      expect(out.join('\n')).toMatch(/✓ 4\. 1 other open connection\(s\) of the account closed, none left/);
      await expect(run(true)).resolves.toEqual({ ok: true });
      await expectSettled();
    });

    test('why step 4 is there: a connection opened before the revoke keeps the database-wide right until its next USE', async () => {
      const ro = await as(RO);
      await root.query(`GRANT SELECT ON ${dbQ}.users TO ${roA}`);
      await root.query(`REVOKE SELECT ON ${dbX}.* FROM ${roA}`);
      expect(await errnoOf(ro.query('SELECT * FROM user_secrets'))).toBe(0);
      await ro.query(`USE ${dbQ}`);
      expect(await errnoOf(ro.query('SELECT * FROM user_secrets'))).toBe(DENIED);
    });

    // what the admin may see and close does not matter: the read-only account closes its own connections
    test.each([
      ['without PROCESS (it sees none of them)', [], 0],
      ['with PROCESS, unable to close them', ['PROCESS'], 1],
      ['with both', ['PROCESS', 'CONNECTION_ADMIN'], 1],
    ])('an admin %s: the old connection is closed all the same, GO', async (_n, more, sees) => {
      await root.query(`CREATE USER ${admA} IDENTIFIED BY '${pw[ADM]}'`);
      await root.query(`GRANT ALL PRIVILEGES ON ${dbX}.* TO ${admA} WITH GRANT OPTION`);
      await root.query(`GRANT SELECT ON mysql.* TO ${admA}`);
      if (more.length) await root.query(`GRANT ${more.join(', ')} ON *.* TO ${admA}`);
      const early = await as(RO);
      const adm = await as(ADM);
      expect((await adm.query('SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE USER = ?', [RO]))[0][0].n).toBe(sees);
      if (more.length < 2) expect(await errnoOf(adm.query(`KILL CONNECTION ${early.threadId}`))).toBe(1095);
      await expect(run(true, {}, adm)).resolves.toEqual({ ok: true });
      expect(verdicts()).toEqual([expect.stringMatching(/^GO — /)]);
      expect(out.join('\n')).toMatch(/✓ 4\. 1 other/);
      expect(await errnoOf(early.query('SELECT * FROM user_secrets'))).not.toBe(0);
    });

    test('a closed connection that is listed a moment longer is waited for; the sign-ins of the script are closed', async () => {
      const early = await as(RO);
      const made = [];
      let before = null;
      let killed = false;
      const slow = async () => {
        const c = await as(RO);
        const probe = { destroy: jest.fn(() => c.destroy()), query: async (o) => {
          if (/^KILL/.test(o.sql)) killed = true;
          if (/PROCESSLIST/.test(o.sql) && killed && before) { const old = before; before = null; return old; }
          const r = await c.query(o);
          if (/PROCESSLIST/.test(o.sql) && !killed) before = r;
          return r;
        } };
        made.push(probe);
        return probe;
      };
      await expect(run(true, { proveAs: slow })).resolves.toEqual({ ok: true });
      expect([killed, before]).toEqual([true, null]);
      expect(await errnoOf(early.query('SELECT 1'))).not.toBe(0);
      expect(made.map((p) => p.destroy.mock.calls.length)).toEqual([1, 1]);
    });

    describe('an old connection may still be there: GO-PENDING, not ok; the rerun closes it and reaches GO', () => {
      // the sign-in whose answers about connections are bent; every other statement is the engine's
      const bent = (bend) => async () => { const c = await as(RO); return { destroy: () => c.destroy(), query: (o) => bend(o.sql, () => c.query(o)) }; };
      test.each([
        ['closing is refused', (sql, go) => (/^KILL/.test(sql) ? Promise.reject(Object.assign(new Error('no'), { errno: 1095 })) : go()), /1 connection\(s\) opened before may still read/],
        ['closing says yes and does nothing', (sql, go) => (/^KILL/.test(sql) ? Promise.resolve([{}]) : go()), /1 connection\(s\) opened before/],
        ['the list does not hold the connection that asks', (sql, go) => (/PROCESSLIST/.test(sql) ? Promise.resolve([[]]) : go()), /but connections opened before may still read/],
        ['the list cannot be read', (sql, go) => (/PROCESSLIST/.test(sql) ? Promise.reject(new Error('denied')) : go()), /but connections opened before may still read/],
      ])('%s', async (_n, bend, says) => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const early = await as(RO);
        await expect(run(true, { proveAs: bent(bend) })).resolves.toEqual({ ok: false, pending: true });
        jest.restoreAllMocks();
        expect(verdicts()).toEqual([expect.stringMatching(/^GO-PENDING — .*Next: deploy a new revision .*, then node scripts\/roGrantsProvision\.js --apply$/)]);
        expect(verdicts()[0]).toMatch(says);
        expect(await errnoOf(early.query('SELECT * FROM user_secrets'))).toBe(0);          // it is true: that one still reads
        await expect(run(true)).resolves.toEqual({ ok: true });
        expect(await errnoOf(early.query('SELECT * FROM user_secrets'))).not.toBe(0);
      });
    });

    test('copies and views of a withheld table are withheld too, named, and refused', async () => {
      await root.query('CREATE TABLE users_bak AS SELECT * FROM user_secrets');
      await root.query('CREATE VIEW rog_a AS SELECT 1 AS one');
      await root.query('CREATE VIEW rog_secret_view AS SELECT user, password_hash AS h FROM user_secrets');
      await root.query('CREATE OR REPLACE VIEW rog_a AS SELECT h FROM rog_secret_view');            // a view of the view, no secret column name
      await expect(run(true)).resolves.toEqual({ ok: true });
      const text = out.join('\n');
      expect(text).toMatch(/users_bak {3}← not on the list: column password_hash/);
      expect(text).toMatch(/rog_secret_view {3}← not on the list: view of user_secrets/);
      expect(text).toMatch(/rog_a {3}← not on the list: view of rog_secret_view/);
      expect(await grantsOf(roA)).toEqual(SETTLED_RO);
      const ro = await as(RO);
      for (const t of ['users_bak', 'rog_a', 'rog_secret_view']) {
        for (const sql of [`SELECT * FROM ${t}`, `EXPLAIN SELECT * FROM ${t}`, `SELECT 1 FROM users NATURAL JOIN ${t}`, `SHOW CREATE TABLE ${t}`]) expect([sql, await errnoOf(ro.query(sql))]).toEqual([sql, DENIED]);
      }
    });

    test('the settings: a view of them, a copy by name, a table of the same shape', async () => {
      await root.query('CREATE VIEW rog_set AS SELECT value AS v FROM app_settings');
      await root.query('CREATE TABLE app_settings_bak AS SELECT * FROM app_settings');
      await root.query('CREATE TABLE rog_prefs (id int, is_secret tinyint, new_value text)');
      await root.query('CREATE TABLE rog_flag (id int, is_secret tinyint)');
      await expect(run(true)).resolves.toEqual({ ok: true });
      expect(out.join('\n')).toMatch(/app_settings_bak {3}← not on the list: named like app_settings[\s\S]*rog_prefs {3}← not on the list: is_secret beside a value[\s\S]*rog_set {3}← not on the list: view of app_settings\./);
      const ro = await as(RO);
      for (const t of ['rog_set', 'app_settings_bak', 'rog_prefs']) expect([t, await errnoOf(ro.query(`SELECT * FROM ${t}`))]).toEqual([t, DENIED]);
      for (const t of ['app_settings', 'rog_flag']) await ro.query(`SELECT * FROM ${t}`);
    });

    test('a copy of the settings with only key and value, a copy of their history, the history renamed: withheld; a copy without the telling column is not seen', async () => {
      await root.query("INSERT INTO app_settings VALUES ('k', 'VAL', 1)");
      await root.query('CREATE TABLE rog_kv AS SELECT `key`, value FROM app_settings');
      await root.query('CREATE TABLE rog_hist AS SELECT * FROM app_settings_versions');
      await root.query('CREATE TABLE rog_blind AS SELECT id, old_value FROM app_settings_versions');
      await expect(run(true)).resolves.toEqual({ ok: true });
      const ro = await as(RO);
      for (const t of ['rog_kv', 'rog_hist']) expect([t, await errnoOf(ro.query(`SELECT * FROM ${t}`))]).toEqual([t, DENIED]);
      expect((await ro.query('SELECT old_value FROM rog_blind'))[0]).toEqual([{ old_value: 'OLD' }]);      // the documented limit
    });

    test('grants an earlier hand left — a withheld table, a column list, both kinds, a dropped table — are put right', async () => {
      await root.query('CREATE TABLE rog_old (id int)');
      await root.query(`GRANT SELECT ON ${dbQ}.user_secrets TO ${roA}`);
      await root.query(`GRANT SELECT (id) ON ${dbQ}.mcp_tokens TO ${roA}`);
      await root.query(`GRANT SELECT (user, email) ON ${dbQ}.users TO ${roA}`);
      await root.query(`GRANT SELECT (id) ON ${dbQ}.rog_notes TO ${roA}`);
      await root.query(`GRANT SELECT ON ${dbQ}.rog_notes TO ${roA}`);
      await root.query(`GRANT SELECT (id) ON ${dbQ}.rog_old TO ${roA}`);
      await root.query('DROP TABLE rog_old');
      await expect(run(false)).resolves.toEqual({ ok: true, settled: false });
      await expect(run(true)).resolves.toEqual({ ok: true });
      await expectSettled();
    });

    test('with the database-wide grant already gone, a column grant alone is not "settled"', async () => {
      await run(true);
      await root.query(`GRANT SELECT (id) ON ${dbQ}.rog_notes TO ${roA}`);
      await expect(run(false)).resolves.toEqual({ ok: true, settled: false });
      await root.query(`REVOKE SELECT (id) ON ${dbQ}.rog_notes FROM ${roA}`);
      await expect(run(false)).resolves.toEqual({ ok: true, settled: true });
      await root.query(`GRANT SELECT ON ${dbQ}.user_secrets TO ${roA}`);
      await expect(run(false)).resolves.toEqual({ ok: true, settled: false });
      await expect(run(true)).resolves.toEqual({ ok: true });
      await expectSettled();
    });

    describe('it refuses, and changes nothing', () => {
      const cases = [
        ['users still holds a credential column', async () => { await root.query('ALTER TABLE users ADD COLUMN reset_token varchar(64)'); }, {}, /users still has reset_token/],
        ['a withheld table is not there', async () => { await root.query('DROP TABLE mcp_tokens'); }, {}, /has no table mcp_tokens/],
        ['the account can write', async () => { await root.query(`GRANT INSERT ON ${dbQ}.rog_notes TO ${roA}`); }, {}, /holds INSERT on rog_notes, not SELECT alone/],
        ['the account can pass a table on', async () => { await root.query(`GRANT SELECT ON ${dbQ}.rog_notes TO ${roA} WITH GRANT OPTION`); }, {}, /holds SELECT WITH GRANT OPTION on rog_notes/],
        ['the account can write everywhere', async () => { await root.query(`GRANT INSERT ON ${dbX}.* TO ${roA}`); }, {}, /holds SELECT, INSERT on the whole database/],
        ['a grant it does not expect', async () => { await root.query(`GRANT SELECT ON mysql.time_zone TO ${roA}`); }, {}, /a grant this script does not expect: GRANT SELECT ON `mysql`/],
        ['the app account has nothing', async () => { await root.query(`REVOKE ALL PRIVILEGES ON ${dbX}.* FROM ${appA}`); }, {}, /is APP_DB_USER the app's account/],
        ['no such app account', async () => {}, { appUser: 'yc_rog2_nobody_test' }, /stopped at reading the grants/],
        ['one name twice', async () => {}, { appUser: RO }, /the same name/],
        ['no way to sign in as the account', async () => {}, { proveAs: null }, /--apply needs user_ro and password_ro/],
        ['a wrong password for the account', async () => {}, { proveAs: () => mysql.createConnection({ ...TWIN.config, user: RO, password: 'wrong' }) }, /stopped at signing in as the read-only account/],
        ['the sign-in is another account', async () => {}, { proveAs: () => as(APP) }, /user_ro signs in as yc_rog2_app_test@%/],
      ];
      test.each(cases)('%s', async (_n, arrange, extra, why) => {
        await arrange();
        const before = [await grantsOf(roA), await grantsOf(appA)];
        await expect(run(true, extra)).resolves.toEqual({ ok: false });
        expect(verdicts()).toEqual([expect.stringMatching(why)]);
        expect(verdicts()[0]).toMatch(/Nothing was changed\. Next: /);
        expect([await grantsOf(roA), await grantsOf(appA)]).toEqual(before);
      });
    });

    describe('a failure at any stage: NO-GO naming it, no ordinary table ever unreadable, and the same command finishes', () => {
      test.each([
        ['the first table grant', /^GRANT SELECT/, 1, 'granting the tables'],
        ['the third table grant', /^GRANT SELECT/, 3, 'granting the tables'],
        ['GRANT OPTION', /^GRANT USAGE/, 1, 'giving the app account GRANT OPTION'],
        ['the revoke', /^REVOKE SELECT ON `[^`]+`\.\*/, 1, 'revoking the database-wide SELECT'],
        ['the grants read back', /^SHOW GRANTS FOR 'yc_rog2_app/, 2, 'the proof'],
      ])('%s', async (_n, re, nth, stage) => {
        let n = 0;
        const written = stage === 'the proof' ? 'Nothing was changed' : 'What was done, if anything, stays';
        const flaky = { threadId: root.threadId, query: (o) => (re.test(o.sql) && (n += 1) === nth ? Promise.reject(new Error('the line went dead')) : root.query(o)) };
        await expect(run(true, {}, flaky)).resolves.toEqual({ ok: false });
        expect(verdicts()).toEqual([expect.stringMatching(new RegExp(`^NO-GO — stopped at ${stage}: the line went dead\\..*Next: .*node scripts/roGrantsProvision\\.js`))]);
        expect(verdicts()[0]).toContain('What was done, if anything, stays');
        const ro = await as(RO);
        for (const t of ORDINARY) await ro.query(`SELECT * FROM ${t}`);
        // failing there again, with the steps before it done by the first run: still not "nothing was changed"
        n = 0;
        await expect(run(true, {}, flaky)).resolves.toEqual({ ok: false });
        expect(verdicts()[0]).toContain(written);
        await expect(run(true)).resolves.toEqual({ ok: true });
        await expectSettled();
      });

      test('the proof cannot sign in: NO-GO, and the rerun finishes', async () => {
        let n = 0;
        await expect(run(true, { proveAs: () => ((n += 1) === 2 ? Promise.reject(new Error('refused')) : as(RO)) })).resolves.toEqual({ ok: false });
        expect(verdicts()[0]).toMatch(/^NO-GO — stopped at the proof: refused\. What was done, if anything, stays.*Next: node scripts\/roGrantsProvision\.js --apply$/);
        await expect(run(true)).resolves.toEqual({ ok: true });
      });

      test('the proof is a real one: a table it can still read is a NO-GO', async () => {
        // the revoke is reported done and is not
        const lying = { threadId: root.threadId, query: (o) => (/^REVOKE SELECT ON `[^`]+`\.\*/.test(o.sql) ? Promise.resolve([{}]) : root.query(o)) };
        await expect(run(true, {}, lying)).resolves.toEqual({ ok: false });
        expect(verdicts()[0]).toMatch(/^NO-GO — signed in as .*it still holds: the whole database \(SELECT\)/);
        // SHOW GRANTS looks right, the table reads all the same: the forms themselves are what refuses
        await run(true);
        const both = async () => { const c = await as(RO); const r = await mysql.createConnection({ ...TWIN.config }); open.push(r); return { destroy: () => {}, query: (o) => (/^(SHOW GRANTS|SELECT DATABASE|SELECT TABLE_NAME|SELECT ID AS id|KILL)/.test(o.sql) ? c.query(o) : r.query(o)) }; };
        await expect(run(true, { proveAs: both })).resolves.toEqual({ ok: false });
        expect(verdicts()[0]).toMatch(/^NO-GO — signed in as .*: SELECT 1 FROM `\w+` was NOT refused/);
      });
      // a sign-in for the proof whose answer to one statement is another error than "refused"
      test('a withheld table that answers with any other error is not proved refused', async () => {
        let n = 0;
        const odd = async () => { const c = await as(RO); const proof = (n += 1) === 2; return { destroy: () => c.destroy(), query: (o) => (proof && /^EXPLAIN SELECT \* FROM `mcp_tokens`/.test(o.sql) ? Promise.reject(Object.assign(new Error('x'), { errno: 1146 })) : c.query(o)) }; };
        await expect(run(true, { proveAs: odd })).resolves.toEqual({ ok: false });
        expect(verdicts()[0]).toMatch(/^NO-GO — signed in as .*EXPLAIN SELECT \* FROM `mcp_tokens` was answered with error 1146, not 1142/);
      });

      test('a table grant reported done that is not there is a NO-GO', async () => {
        const lying = { threadId: root.threadId, query: (o) => (/^GRANT SELECT ON .*`rog_notes`/.test(o.sql) ? Promise.resolve([{}]) : root.query(o)) };
        await expect(run(true, {}, lying)).resolves.toEqual({ ok: false });
        expect(verdicts()[0]).toMatch(/^NO-GO — signed in as .*: not granted: rog_notes \(1\)/);
      });

      test.each([
        ['GRANT OPTION reported given, and not there', (o) => (/^GRANT USAGE/.test(o.sql) ? [{}] : null)],
        ['fewer rights than it had', (o, nth) => (nth === 2 ? [[{ g: `GRANT SELECT ON ${dbX}.* TO ${appA} WITH GRANT OPTION` }]] : null)],
      ])('the app account at the end — %s: NO-GO', async (_n, bend) => {
        let nth = 0;
        const conn = { threadId: root.threadId, query: async (o) => { if (/^SHOW GRANTS FOR 'yc_rog2_app/.test(o.sql)) nth += 1; return bend(o, /^SHOW GRANTS FOR 'yc_rog2_app/.test(o.sql) ? nth : 0) || root.query(o); } };
        await expect(run(true, {}, conn)).resolves.toEqual({ ok: false });
        expect(verdicts()[0]).toMatch(/^NO-GO — 'yc_rog2_app_test'@'%' does not hold what it held, with GRANT OPTION/);
      });
    });
  });

  describe('the app keeps the grants up to date', () => {
    const switched = async () => { await expect(run(true)).resolves.toEqual({ ok: true }); };

    test('before the switch: RO_GRANTS_OVER, nothing granted', async () => {
      await expect(roGrants.reconcile(appPool(), roPool(), { env: ENV })).rejects.toMatchObject({ code: 'RO_GRANTS_OVER', message: expect.stringMatching(/the whole database \(SELECT\)/) });
      expect(await grantsOf(roA)).toEqual(beforeRo());
    });

    test('a table and a view created after the switch are granted by the APP account, on a pool opened before it; then nothing is missing', async () => {
      const app = appPool();
      await app.query('SELECT 1');                                   // this connection signed in without GRANT OPTION
      await switched();
      const roP = roPool();
      await expect(roGrants.reconcile(app, roP, { env: ENV })).resolves.toEqual({ granted: [] });
      await app.query('CREATE TABLE rog_late (id int PRIMARY KEY)');
      await app.query('CREATE VIEW rog_late_view AS SELECT id FROM rog_late');
      expect(await errnoOf(roP.query('SELECT * FROM rog_late'))).toBe(DENIED);
      const r = await roGrants.reconcile(app, roP, { env: ENV });
      expect(r.granted).toEqual([`GRANT SELECT ON ${dbQ}.\`rog_late\` TO ${roA}`, `GRANT SELECT ON ${dbQ}.\`rog_late_view\` TO ${roA}`]);
      for (const t of ['rog_late', 'rog_late_view']) expect((await roP.query(`SELECT * FROM ${t}`))[0]).toEqual([]);
      await expect(roGrants.reconcile(app, roP, { env: ENV })).resolves.toEqual({ granted: [] });
      expect(await errnoOf(roP.query('SELECT * FROM user_secrets'))).toBe(DENIED);
      expect(mockAlert).not.toHaveBeenCalled();
      // the low lock wait stayed on the connection that was thrown away
      expect((await app.query('SELECT @@session.lock_wait_timeout = @@global.lock_wait_timeout AS same'))[0]).toEqual([{ same: 1 }]);
    });

    test('a pooled connection that signed in before the revoke: it reads on, freshRights() stops it, and a look does not take it for an over-grant', async () => {
      const roP = roPool();
      const c = await roP.getConnection();
      await c.query('SELECT 1 FROM user_secrets');
      for (const t of ORDINARY) await root.query(`GRANT SELECT ON ${dbQ}.\`${t}\` TO ${roA}`);
      await root.query(`GRANT USAGE ON ${dbX}.* TO ${appA} WITH GRANT OPTION`);
      await root.query(`REVOKE SELECT ON ${dbX}.* FROM ${roA}`);
      expect(await errnoOf(c.query('SELECT password_hash FROM user_secrets'))).toBe(0);
      c.release();
      const again = await roP.getConnection();                       // the pool hands the same one out
      expect(again.threadId).toBe(c.threadId);
      expect(await errnoOf(again.query('SELECT password_hash FROM user_secrets'))).toBe(0);
      await roGrants.freshRights(again);
      for (const sql of REFUSED_FORMS('user_secrets')) expect([sql, await errnoOf(again.query(sql))]).toEqual([sql, DENIED]);
      await again.query('SELECT * FROM users');
      again.release();
      const other = roPool();
      await other.query('SELECT 1');
      await expect(roGrants.reconcile(appPool(), other, { env: ENV })).resolves.toEqual({ granted: [] });
    });

    test('the look itself brings its connection up to date (a stale one would see the withheld tables)', async () => {
      const roP = roPool();
      await roP.query('SELECT 1');
      for (const t of ORDINARY) await root.query(`GRANT SELECT ON ${dbQ}.\`${t}\` TO ${roA}`);
      await root.query(`REVOKE SELECT ON ${dbX}.* FROM ${roA}`);
      expect((await roP.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'user_secrets'"))[0][0].n).toBe('1');
      await expect(roGrants.reconcile(appPool(), roP, { env: ENV })).resolves.toEqual({ granted: [] });
    });

    test('GRANT OPTION gone: a look before a query raises one alert, and the query goes on', async () => {
      await switched();
      await root.query(`REVOKE GRANT OPTION ON ${dbX}.* FROM ${appA}`);
      await root.query('CREATE TABLE rog_late (id int PRIMARY KEY)');
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const app = appPool(); const roP = roPool();
      for (const now of [1, 1 + roGrants.SOON_MS]) await expect(roGrants.reconcileSoon(app, roP, { env: ENV, now })).resolves.toEqual({ failed: 'ER_TABLEACCESS_DENIED_ERROR' });
      jest.restoreAllMocks();
      expect(mockAlert.mock.calls.map(([, o]) => [o.kind, o.context.code])).toEqual([['ro_grants_failed', 'ER_TABLEACCESS_DENIED_ERROR']]);
    });

    test('a granted table dropped and made again as a copy keeps its grant: reported, by the column', async () => {
      await switched();
      await root.query('DROP TABLE rog_notes');
      await root.query('CREATE TABLE rog_notes AS SELECT * FROM user_secrets');
      const roP = roPool();
      expect(await errnoOf(roP.query('SELECT * FROM rog_notes'))).toBe(0);
      await expect(roGrants.reconcile(appPool(), roP, { env: ENV })).rejects.toMatchObject({ code: 'RO_GRANTS_OVER', over: ['rog_notes (column password_hash)', 'rog_view (view of rog_notes)'] });
      await expect(run(true)).resolves.toEqual({ ok: true });
      expect(await errnoOf(roP.query('SELECT * FROM rog_notes'))).toBe(DENIED);
    });

    test('it is GRANT OPTION that lets the app do it: without it the engine refuses, and the table stays unreadable', async () => {
      await switched();
      await root.query(`REVOKE GRANT OPTION ON ${dbX}.* FROM ${appA}`);
      await root.query('CREATE TABLE rog_late (id int PRIMARY KEY)');
      const roP = roPool();
      await expect(roGrants.reconcile(appPool(), roP, { env: ENV })).rejects.toMatchObject({ errno: DENIED, message: expect.stringMatching(/GRANT command denied/) });
      expect(await errnoOf(roP.query('SELECT * FROM rog_late'))).toBe(DENIED);
    });

    test('a copy or a view made later is not granted; one alert each; the app account sees other people\'s view definitions', async () => {
      await switched();
      const app = appPool(); const roP = roPool();
      await root.query('CREATE TABLE users_bak AS SELECT * FROM user_secrets');
      await root.query('CREATE VIEW rog_v AS SELECT password_hash AS h FROM user_secrets');          // root is its definer
      await expect(roGrants.reconcile(app, roP, { env: ENV })).resolves.toEqual({ granted: [] });
      await roGrants.reconcile(app, roP, { env: ENV });
      expect(mockAlert.mock.calls.map(([, o]) => [o.kind, o.context.table, o.context.why])).toEqual([
        ['ro_grants_withheld', 'rog_v', 'view of user_secrets'], ['ro_grants_withheld', 'users_bak', 'column password_hash'],
      ]);
      for (const t of ['users_bak', 'rog_v']) expect(await errnoOf(roP.query(`SELECT * FROM ${t}`))).toBe(DENIED);
    });

    test('the settings\' history copied, or renamed, and a key / value copy of the settings: not granted, one alert each', async () => {
      await switched();
      await root.query('CREATE TABLE rog_hist AS SELECT * FROM app_settings_versions');
      await root.query('CREATE TABLE rog_kv AS SELECT `key`, value FROM app_settings');
      await root.query('RENAME TABLE app_settings_versions TO rog_moved');
      const roP = roPool();
      await expect(roGrants.reconcile(appPool(), roP, { env: ENV })).resolves.toEqual({ granted: [] });
      expect(mockAlert.mock.calls.map(([, o]) => [o.context.table, o.context.why])).toEqual([['rog_hist', 'column setting_key'], ['rog_kv', 'key beside a value'], ['rog_moved', 'column setting_key']]);
      for (const t of ['rog_hist', 'rog_kv', 'rog_moved']) expect([t, await errnoOf(roP.query(`SELECT * FROM ${t}`))]).toEqual([t, DENIED]);
    });

    test('a table dropped between the look and the GRANT: the engine says 1146, the others are granted', async () => {
      await switched();
      for (const t of ['rog_l1', 'rog_l2', 'rog_l3']) await root.query(`CREATE TABLE ${t} (id int)`);
      const real = appPool();
      const app = { getConnection: async () => { const c = await real.getConnection(); return { threadId: c.threadId, release: () => c.release(), destroy: () => c.destroy(), query: async (o) => { if (/^GRANT .*rog_l2/.test(o.sql)) await root.query('DROP TABLE rog_l2'); return c.query(o); } }; } };
      const r = await roGrants.reconcile(app, roPool(), { env: ENV });
      expect(r.granted.map((s) => /`(rog_l\d)`/.exec(s)[1])).toEqual(['rog_l1', 'rog_l3']);
      expect(await errnoOf(root.query(`GRANT SELECT ON ${dbQ}.rog_l2 TO ${roA}`))).toBe(1146);
    });

    test('a view whose table is gone does not stop the others', async () => {
      await switched();
      await root.query('CREATE TABLE rog_base (id int)');
      await root.query('CREATE VIEW rog_dangling AS SELECT id FROM rog_base');
      await root.query('DROP TABLE rog_base');
      await root.query('CREATE TABLE rog_late (id int)');
      const roP = roPool();
      await roGrants.reconcile(appPool(), roP, { env: ENV });
      expect((await roP.query('SELECT * FROM rog_late'))[0]).toEqual([]);
    });

    test('alerted before the switch, then a withheld table granted with no restart: alerted, once until it is put right', async () => {
      const app = appPool(); const roP = roPool();
      let now = 1; const look = () => roGrants.reconcileSoon(app, roP, { env: ENV, now: (now += roGrants.SOON_MS) });
      jest.spyOn(console, 'error').mockImplementation(() => {});
      await look();
      await switched();
      await look();
      const told = () => mockAlert.mock.calls.map(([, o]) => o.context.over.join());
      const hand = await as(APP);                                                        // the app account can
      expect(told()).toHaveLength(1);
      for (let i = 2; i <= 3; i += 1) {
        await hand.query(`GRANT SELECT ON user_secrets TO ${roA}`);
        await look(); await look();
        expect(told()).toHaveLength(i);
        expect(told()[i - 1]).toBe('user_secrets');
        await hand.query(`REVOKE SELECT ON user_secrets FROM ${roA}`);
        await expect(look()).resolves.toEqual({ granted: [] });
      }
      jest.restoreAllMocks();
    });

    test('one over-grant turned into another is a new alert: by column, by right, by GRANT OPTION', async () => {
      await switched();
      const roP = roPool(); const app = appPool();
      let now = 1; const look = () => roGrants.reconcileSoon(app, roP, { env: ENV, now: (now += roGrants.SOON_MS) });
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const US = `ON ${dbQ}.user_secrets`; const ALL = `ON ${dbX}.*`;
      for (const sql of [
        `GRANT SELECT (user) ${US} TO ${roA}`, [`REVOKE SELECT (user) ${US} FROM ${roA}`, `GRANT SELECT ${US} TO ${roA}`],
        `GRANT INSERT, UPDATE ${US} TO ${roA}`, [`REVOKE INSERT, UPDATE ${US} FROM ${roA}`, `GRANT SELECT ${US} TO ${roA} WITH GRANT OPTION`],
        [`REVOKE SELECT, GRANT OPTION ${US} FROM ${roA}`, `GRANT SELECT ${ALL} TO ${roA}`], `GRANT UPDATE ${US} TO ${roA}`,
        [`REVOKE UPDATE ${US} FROM ${roA}`, `GRANT SELECT ${ALL} TO ${roA} WITH GRANT OPTION`],
      ]) { for (const s of [].concat(sql)) await root.query(s); await look(); await look(); }
      jest.restoreAllMocks();
      const said = mockAlert.mock.calls.map(([, o]) => o.context.over.filter((t) => /user_secrets|whole/.test(t)).join());
      expect(said).toEqual([
        'user_secrets (SELECT (`user`))', 'user_secrets', 'user_secrets (SELECT, INSERT, UPDATE)', 'user_secrets (SELECT WITH GRANT OPTION)',
        'the whole database (SELECT),user_secrets', 'the whole database (SELECT),user_secrets (UPDATE)', 'the whole database (SELECT WITH GRANT OPTION),user_secrets',
      ]);
    });

    test.each([
      ['a withheld table granted by hand', `GRANT SELECT ON user_secrets TO ${roA}`, /user_secrets/],
      ['a column of one', `GRANT SELECT (user) ON user_secrets TO ${roA}`, /user_secrets/],
      ['a column of an ordinary table', `GRANT SELECT (id) ON rog_notes TO ${roA}`, /rog_notes \(SELECT, SELECT \(`id`\)/],
      ['the database-wide grant given back', () => `GRANT SELECT ON ${dbX}.* TO ${roA}`, /the whole database \(SELECT\)/],
      ['a granted table that gains a secret column', 'ALTER TABLE rog_notes ADD COLUMN api_key varchar(20)', /rog_notes/],
      ['a granted view turned onto a withheld table', 'CREATE OR REPLACE VIEW rog_view AS SELECT api_key AS k FROM email_ingest_sources', /rog_view/],
    ])('over-grant: %s — it throws, grants nothing else and revokes nothing', async (_n, sql, what) => {
      await switched();
      await root.query(typeof sql === 'function' ? sql() : sql);
      await root.query('CREATE TABLE rog_late (id int PRIMARY KEY)');
      const before = await grantsOf(roA);
      await expect(roGrants.reconcile(appPool(), roPool(), { env: ENV })).rejects.toMatchObject({ code: 'RO_GRANTS_OVER', message: expect.stringMatching(what) });
      expect(await grantsOf(roA)).toEqual(before);
    });

    test('a right on another database, given by an account that holds nothing here, and a proxy line: alerted, and the new table is granted all the same', async () => {
      await switched();
      const there = await another(NEIGHBOUR);
      // the other database's own account: every right there, none here
      await root.query(`CREATE USER ${admA} IDENTIFIED BY '${pw[ADM]}'`);
      await there.query(`GRANT ALL PRIVILEGES ON ${roGrants.exactScope(NEIGHBOUR, literal)} TO ${admA} WITH GRANT OPTION`);
      const stranger = await mysql.createConnection({ ...TWIN.config, database: NEIGHBOUR, user: ADM, password: pw[ADM] }); open.push(stranger);
      expect(await errnoOf(stranger.query(`SELECT 1 FROM ${dbQ}.users`))).toBe(DENIED);
      await stranger.query(`GRANT SELECT ON \`${NEIGHBOUR}\`.rog_notes TO ${roA}`);
      await stranger.query(`GRANT SELECT ON ${roGrants.exactScope(NEIGHBOUR, literal)} TO ${roA}`);
      await root.query('CREATE TABLE rog_late (id int PRIMARY KEY)');
      const app = appPool(); const roP = roPool();
      let now = 1; const look = () => roGrants.reconcileSoon(app, roP, { env: ENV, now: (now += roGrants.SOON_MS) });
      await expect(look()).resolves.toEqual({ granted: [`GRANT SELECT ON ${dbQ}.\`rog_late\` TO ${roA}`], imposed: { proxy: 0, elsewhere: 2 } });
      expect((await roP.query('SELECT * FROM rog_late'))[0]).toEqual([]);
      await expect(look()).resolves.toEqual({ granted: [], imposed: { proxy: 0, elsewhere: 2 } });
      await root.query(`GRANT PROXY ON ${admA} TO ${roA}`);
      await expect(look()).resolves.toEqual({ granted: [], imposed: { proxy: 1, elsewhere: 2 } });
      // boot: it resolves too
      await expect(roGrants.reconcile(app, roPool(), { env: ENV })).resolves.toEqual({ granted: [], imposed: { proxy: 1, elsewhere: 2 } });
      const told = mockAlert.mock.calls.map(([, o]) => o);
      expect(told.map((o) => [o.kind, o.context.imposed])).toEqual([
        ['ro_grants_imposed', { proxy: 0, elsewhere: 2 }], ['ro_grants_imposed', { proxy: 1, elsewhere: 2 }], ['ro_grants_imposed', { proxy: 1, elsewhere: 2 }],     // the last: another pool, at boot
      ]);
      expect(JSON.stringify(told)).not.toMatch(new RegExp(`${NEIGHBOUR}|yc_rog2_`));
      // the withheld tables of THIS database are as refused as before
      expect(await errnoOf(roP.query('SELECT * FROM user_secrets'))).toBe(DENIED);
      // root's script still refuses while they are there, and says which line
      await expect(run(false)).resolves.toEqual({ ok: false });
      expect(verdicts()[0]).toMatch(/^NO-GO — .* holds a grant this script does not expect: GRANT .* — root revokes it by hand\. Nothing was changed/);
    });

    test('a right on the whole of this database is a stop whichever way its name was written, and so is a role', async () => {
      await switched();
      await root.query('CREATE TABLE rog_late (id int PRIMARY KEY)');
      await root.query('CREATE ROLE IF NOT EXISTS yc_rog2_role_test');
      try {
        for (const [grant, revoke, says] of [
          [`GRANT SELECT ON ${literal ? ESCAPED : BARE}.* TO ${roA}`, `REVOKE SELECT ON ${literal ? ESCAPED : BARE}.* FROM ${roA}`, literal ? /does not read as this one/ : /reads as a pattern that may cover others/],
          [`GRANT yc_rog2_role_test TO ${roA}`, `REVOKE yc_rog2_role_test FROM ${roA}`, /1 grant\(s\) not on this database's tables/],
        ]) {
          await root.query(grant);
          await expect(roGrants.reconcile(appPool(), roPool(), { env: ENV })).rejects.toMatchObject({ code: 'RO_GRANTS_OVER', message: expect.stringMatching(says) });
          await root.query(revoke);
        }
        await expect(roGrants.reconcile(appPool(), roPool(), { env: ENV })).resolves.toMatchObject({ granted: [expect.stringContaining('rog_late')] });
      } finally { await boot.query('DROP ROLE IF EXISTS yc_rog2_role_test'); }
    });

    // A name can hold any text. What the engine then writes in SHOW GRANTS is read name by name, never as a piece of the line.
    test('a role and a column whose names hold a backtick, a bracket and the words of a grant line: read for what they are, and a stop', async () => {
      await switched();
      const ODD = 'x) ON `.` TO y';
      const oddQ = `\`${ODD.replace(/`/g, '``')}\``;
      const oddRole = `'${ODD}'@'%'`;
      await root.query(`CREATE TABLE rog_odd (id int PRIMARY KEY, ${oddQ} int)`);
      await root.query(`CREATE ROLE IF NOT EXISTS yc_rog2_role_test, ${oddRole}`);
      try {
        for (const [grant, revoke, says] of [
          [`GRANT yc_rog2_role_test, ${oddRole} TO ${roA}`, `REVOKE yc_rog2_role_test, ${oddRole} FROM ${roA}`, /1 grant\(s\) not on this database's tables/],
          [`GRANT INSERT (${oddQ}) ON rog_odd TO ${roA}`, `REVOKE INSERT (${oddQ}) ON rog_odd FROM ${roA}`, /rog_odd \(INSERT .* not SELECT on the whole table alone\)/],
        ]) {
          await root.query(grant);
          const lines = await grantsOf(roA);
          expect(lines.filter((l) => l.includes(' ON ``.`` TO y'))).toHaveLength(1);         // the engine wrote the name into the line
          const held = await roGrants.heldBy(root, DB, roA);
          expect(held.imposed).toEqual([]);
          mockAlert.mockClear();
          await expect(roGrants.reconcile(appPool(), roPool(), { env: ENV })).rejects.toMatchObject({ code: 'RO_GRANTS_OVER', message: expect.stringMatching(says) });
          expect(mockAlert.mock.calls.map(([, o]) => o.kind)).toEqual([]);
          await root.query(revoke);
        }
        await expect(roGrants.reconcile(appPool(), roPool(), { env: ENV })).resolves.toEqual({ granted: [`GRANT SELECT ON ${dbQ}.\`rog_odd\` TO ${roA}`] });
      } finally { await boot.query(`DROP ROLE IF EXISTS yc_rog2_role_test, ${oddRole}`); }
    });

    test('at boot a read the driver gives up on is looked at once more, and the table is granted: nothing thrown, nothing alerted', async () => {
      await switched();
      await root.query('CREATE TABLE rog_late (id int PRIMARY KEY)');
      const real = appPool();
      let lentOut = 0; let gaveUp = null;
      // the first connection lent answers the table list too late for a limit of 150 ms — the driver's own timeout, on a real statement
      const app = { getConnection: async () => { const c = await real.getConnection(); const nth = (lentOut += 1); return { threadId: c.threadId, release: () => c.release(), destroy: () => c.destroy(),
        query: (o) => (nth === 1 && /information_schema\.TABLES/.test(o.sql) ? c.query({ sql: 'SELECT SLEEP(2)', timeout: 150 }).catch((e) => { gaveUp = e; throw e; }) : c.query(o)) }; } };
      const t0 = Date.now();
      await expect(roGrants.reconcile(app, roPool(), { env: ENV, retryAfterMs: 50 })).resolves.toEqual({ granted: [`GRANT SELECT ON ${dbQ}.\`rog_late\` TO ${roA}`] });
      expect([gaveUp && gaveUp.code, gaveUp && gaveUp.message, roGrants.passing(gaveUp)]).toEqual(['PROTOCOL_SEQUENCE_TIMEOUT', 'Query inactivity timeout', true]);
      expect(Date.now() - t0).toBeLessThan(1500);                     // it did not wait for the statement to end
      expect(mockAlert).not.toHaveBeenCalled();
      // before a query the same failure is the answer: one look
      lentOut = 0;
      jest.spyOn(console, 'error').mockImplementation(() => {});
      await expect(roGrants.reconcileSoon(app, roPool(), { env: ENV, now: 1 })).resolves.toEqual({ failed: 'PROTOCOL_SEQUENCE_TIMEOUT' });
      jest.restoreAllMocks();
      expect(lentOut).toBe(1);
    });

    test('the environment\'s read-only credential is tenant 1\'s: pools that are not tenant 1\'s are kept up without it', async () => {
      await switched();
      await root.query('CREATE TABLE rog_late (id int PRIMARY KEY)');
      const { user_ro, password_ro, ...env } = ENV;
      await expect(roGrants.reconcile(appPool(), roPool(), { env })).resolves.toMatchObject({ granted: [expect.stringContaining('rog_late')] });
      const app = appPool();
    });

    test('the app\'s own pool handed as the read-only one: never skipped — it throws, marked to be alerted, and grants nothing', async () => {
      await switched();
      await root.query('CREATE TABLE rog_late (id int PRIMARY KEY)');
      const before = await grantsOf(roA);
      const app = appPool();
      await expect(roGrants.reconcile(app, app, { env: ENV })).rejects.toMatchObject({ code: 'RO_GRANTS_SAME_ACCOUNT', first: true });
      const again = appPool();                             // before a query, on a pool not looked at yet: the alert, by its code
      jest.spyOn(console, 'error').mockImplementation(() => {});
      await expect(roGrants.reconcileSoon(again, again, { env: ENV, now: 1 })).resolves.toEqual({ failed: 'RO_GRANTS_SAME_ACCOUNT' });
      jest.restoreAllMocks();
      expect(mockAlert.mock.calls.map(([, o]) => [o.kind, o.context.code])).toEqual([['ro_grants_failed', 'RO_GRANTS_SAME_ACCOUNT']]);
      expect(await grantsOf(roA)).toEqual(before);
    });

    test('seenBy for a database the connection has not selected: the same picture, the name bound', async () => {
      const here = await roGrants.seenBy(root);
      expect(here.tables).toEqual([...ORDINARY, ...WITHHELD].sort());
      expect(await roGrants.seenBy(boot, DB)).toEqual(here);
      await expect(roGrants.seenBy(boot)).rejects.toThrow('the connection has no database selected');
      await another(NEIGHBOUR);
      await boot.query(`CREATE TABLE \`${NEIGHBOUR}\`.rog_only_there (id int)`);
      expect((await roGrants.seenBy(root, NEIGHBOUR)).tables).toContain('rog_only_there');          // not the one it has selected
      expect(here.tables).not.toContain('rog_only_there');
      expect(await roGrants.seenBy(boot, "no_such` OR '1'='1")).toMatchObject({ tables: [], views: {} });
    });

    test('the lock wait is bounded: behind a held metadata lock the GRANT gives up, the request is let go earlier, and the next look grants', async () => {
      await switched();
      await root.query('CREATE TABLE rog_late (id int PRIMARY KEY)');
      const app = appPool(); const roP = roPool();
      const holder = await mysql.createConnection({ ...TWIN.config }); open.push(holder);
      // a LOCK TABLES on the table itself does not hold a GRANT up …
      await holder.query('LOCK TABLES rog_notes WRITE');
      await root.query(`GRANT SELECT ON ${dbQ}.rog_notes TO ${roA}`);
      await holder.query('UNLOCK TABLES');
      // … the backup lock does (account changes wait for it). It is the whole server's: the wait for it is bounded, and it is held for about four seconds
      await holder.query('SET SESSION lock_wait_timeout = 5');
      await holder.query('LOCK INSTANCE FOR BACKUP');
      try {
        let t0 = Date.now();
        await expect(roGrants.reconcile(app, roP, { env: ENV, retryAfterMs: null })).rejects.toMatchObject({ code: 'ER_LOCK_WAIT_TIMEOUT' });
        const waited = Date.now() - t0;
        expect(waited).toBeGreaterThanOrEqual(roGrants.GRANT_LOCK_WAIT_S * 1000 - 100);     // it did wait on the lock
        expect(waited).toBeLessThan(roGrants.GRANT_LOCK_WAIT_S * 1000 + 1500);
        jest.spyOn(console, 'error').mockImplementation(() => {});
        t0 = Date.now();
        await expect(roGrants.reconcileSoon(app, roP, { env: ENV, now: 1 })).resolves.toEqual({ late: true });
        expect(Date.now() - t0).toBeLessThan(roGrants.SOON_WAIT_MS + 400);
        await new Promise((r) => setTimeout(r, 1500));                                       // let that GRANT give up
      } finally {
        await holder.query('UNLOCK INSTANCE');
        jest.restoreAllMocks();
      }
      expect(await errnoOf(roP.query('SELECT * FROM rog_late'))).toBe(DENIED);
      await expect(roGrants.reconcileSoon(app, roP, { env: ENV, now: 1 + roGrants.SOON_MS })).resolves.toMatchObject({ granted: [expect.stringContaining('rog_late')] });
      expect((await roP.query('SELECT * FROM rog_late'))[0]).toEqual([]);
    });
  });

  // How the server reads a database's name in a grant on the whole of it (@@partial_revokes). DB has `_` in its
  // name, NEIGHBOUR is a name it covers as a pattern, PLAIN is a name the two readings agree on.
  describe.each([[0, 'a pattern'], [1, 'as written']])('with partial_revokes = %i (the name is read %s)', (setting) => {
    const exact = setting ? BARE : ESCAPED;                // DB alone, under this setting
    const other = setting ? ESCAPED : BARE;                // written for the other one
    let was;
    const set = async (v) => { await boot.query(`SET GLOBAL partial_revokes = ${v}`); await boot.query('FLUSH PRIVILEGES'); };
    beforeAll(async () => { was = (await boot.query('SELECT @@partial_revokes AS v'))[0][0].v; });
    afterAll(async () => { if (boot && was !== undefined) await set(Number(was)); });
    // after the outer beforeEach: the two accounts again, with no grant at all
    beforeEach(async () => {
      await closeAll();
      await dropAccounts();
      await set(setting);
      await newAccounts();
    });
    const readsThere = async (user) => { const c = await mysql.createConnection({ host: TWIN.config.host, port: TWIN.config.port, user, password: pw[user] }); open.push(c); return errnoOf(c.query(`SELECT * FROM \`${NEIGHBOUR}\`.rog_notes`)); };
    const signsIn = async (user) => errnoOf(as(user));
    const written = (conn) => { const sent = []; return { sent, conn: { threadId: conn.threadId, query: (o) => { if (/^(GRANT|REVOKE)/.test(o.sql)) sent.push(o.sql); return conn.query(o); } } }; };

    test('the server says so, and the code reads it', async () => {
      expect(await roGrants.namesAsWritten(boot)).toBe(setting === 1);
      expect(roGrants.exactScope(DB, setting === 1)).toBe(`${exact}.*`);
    });

    test('grants on the exact name: GO; GRANT OPTION is given on that name and reaches no neighbour; the app then grants a later table', async () => {
      await another(NEIGHBOUR);
      await root.query(`GRANT SELECT ON ${exact}.* TO ${roA}`);
      await root.query(`GRANT ALL PRIVILEGES ON ${exact}.* TO ${appA}`);
      const w = written(root);
      await expect(run(true, {}, w.conn)).resolves.toEqual({ ok: true });
      expect(w.sent).toEqual([
        ...ORDINARY.map((t) => `GRANT SELECT ON ${dbQ}.\`${t}\` TO ${roA}`),          // a table grant names its database as written, under either setting
        `GRANT USAGE ON ${exact}.* TO ${appA} WITH GRANT OPTION`,
        `REVOKE SELECT ON ${exact}.* FROM ${roA}`,
      ]);
      expect(await grantsOf(roA)).toEqual(SETTLED_RO);
      expect(await grantsOf(appA)).toEqual([`GRANT ALL PRIVILEGES ON ${exact}.* TO \`yc_rog2_app_test\`@\`%\` WITH GRANT OPTION`, 'GRANT USAGE ON *.* TO `yc_rog2_app_test`@`%`']);
      // the neighbour: not read by either account, and the app account can hand nothing of it on
      expect([await readsThere(RO), await readsThere(APP)]).toEqual([DENIED, DENIED]);
      const app = await as(APP);
      expect(await errnoOf(app.query(`GRANT SELECT ON \`${NEIGHBOUR}\`.rog_notes TO ${roA}`))).toBe(DENIED);
      await app.query("INSERT INTO rog_notes VALUES (9, 'the app still writes')");
      await root.query('CREATE TABLE rog_late (id int PRIMARY KEY)');
      const roP = roPool();
      await expect(roGrants.reconcile(appPool(), roP, { env: ENV })).resolves.toEqual({ granted: [`GRANT SELECT ON ${dbQ}.\`rog_late\` TO ${roA}`] });
      expect((await roP.query('SELECT * FROM rog_late'))[0]).toEqual([]);
      expect(await readsThere(RO)).toBe(DENIED);
      await expect(run(false)).resolves.toEqual({ ok: true, settled: true });
    });

    test('the app account granted on the name written for the other setting: NO-GO at CHECK and at --apply, nothing written — and the engine agrees it is not this database alone', async () => {
      await another(NEIGHBOUR);
      await root.query(`GRANT SELECT ON ${exact}.* TO ${roA}`);
      await root.query(`GRANT ALL PRIVILEGES ON ${other}.* TO ${appA}`);
      // what the server makes of that grant
      if (setting) expect(await signsIn(APP)).toBe(1044);                       // as written: it names no database, the account holds nothing
      else expect(await readsThere(APP)).toBe(0);                               // a pattern: it covers the neighbour too
      const before = [await grantsOf(roA), await grantsOf(appA)];
      for (const apply of [false, true]) {
        const w = written(root);
        await expect(run(apply, {}, w.conn)).resolves.toEqual({ ok: false });
        expect(w.sent).toEqual([]);
        expect(verdicts()).toEqual([expect.stringMatching(setting
          ? /^NO-GO — 'yc_rog2_app_test'@'%' holds ALL PRIVILEGES under the name `[^`]+`\.\*, which this server does not read as this database .*Nothing was changed/
          : /^NO-GO — 'yc_rog2_app_test'@'%' holds ALL PRIVILEGES under the name `[^`]+`\.\*, which this server reads as a pattern that may cover other databases too.*Nothing was changed/)]);
        expect(verdicts()[0]).toContain(`root grants the app account its rights on ${exact}.*`);
      }
      expect([await grantsOf(roA), await grantsOf(appA)]).toEqual(before);
      // why the script does not just add GRANT OPTION on the exact name beside it: where names are patterns the server
      // reads the closer one INSTEAD of the other, and the account is left with nothing on its own database
      if (!setting) {
        await root.query(`GRANT USAGE ON ${exact}.* TO ${appA} WITH GRANT OPTION`);
        const c = await mysql.createConnection({ host: TWIN.config.host, port: TWIN.config.port, user: APP, password: pw[APP] }); open.push(c);
        expect([await errnoOf(c.query(`SELECT * FROM ${dbQ}.rog_notes`)), await errnoOf(c.query(`SELECT * FROM \`${NEIGHBOUR}\`.rog_notes`))]).toEqual([DENIED, 0]);
        await root.query(`REVOKE GRANT OPTION ON ${exact}.* FROM ${appA}`);
        expect([await grantsOf(roA), await grantsOf(appA)]).toEqual(before);
      }
      // both forms at once is no better: the server would read one of them instead of the other
      await root.query(`GRANT ALL PRIVILEGES ON ${exact}.* TO ${appA}`);
      await expect(run(false)).resolves.toEqual({ ok: false });
      expect(verdicts()[0]).toMatch(/holds ALL PRIVILEGES under the name/);
      // put right as the line says, it goes on
      await root.query(`REVOKE ALL PRIVILEGES ON ${other}.* FROM ${appA}`);
      await expect(run(true)).resolves.toEqual({ ok: true });
      expect(await grantsOf(roA)).toEqual(SETTLED_RO);
    });

    test('the read-only account granted on the name written for the other setting: an over-grant to the upkeep, said for what it is; the script takes it away by its stored name', async () => {
      await another(NEIGHBOUR);
      await root.query(`GRANT ALL PRIVILEGES ON ${exact}.* TO ${appA}`);
      await root.query(`GRANT SELECT ON ${other}.* TO ${roA}`);
      await root.query(`GRANT SELECT ON ${dbQ}.users TO ${roA}`);               // so that it can sign in under either setting
      expect(await readsThere(RO)).toBe(setting ? DENIED : 0);
      const roSees = await as(RO);
      expect(await errnoOf(roSees.query('SELECT * FROM user_secrets'))).toBe(setting ? DENIED : 0);
      await expect(roGrants.reconcile(appPool(), roPool(), { env: ENV })).rejects.toMatchObject({
        code: 'RO_GRANTS_OVER',
        over: [setting
          ? 'the whole database under a name the server does not read as this one (it reaches nothing now, and would with the other setting) (SELECT)'
          : 'the whole database, under a name the server reads as a pattern that may cover others (SELECT)',
        ...(setting ? [] : WITHHELD.slice().sort())],                          // at 0 it also SEES the withheld tables
      });
      await expect(run(false)).resolves.toEqual({ ok: true, settled: false });
      expect(out.join('\n')).toContain(setting ? 'does not read as this database' : 'reads as a pattern that may cover other databases too');
      const w = written(root);
      await expect(run(true, {}, w.conn)).resolves.toEqual({ ok: true });
      expect(w.sent.slice(-2)).toEqual([`GRANT USAGE ON ${exact}.* TO ${appA} WITH GRANT OPTION`, `REVOKE SELECT ON ${other}.* FROM ${roA}`]);
      expect(await grantsOf(roA)).toEqual(SETTLED_RO);
      expect(await readsThere(RO)).toBe(DENIED);
      await expect(roGrants.reconcile(appPool(), roPool(), { env: ENV })).resolves.toEqual({ granted: [] });
    });

    test('a database whose name has no _ and no %: the same statements, the same end state and the same upkeep as under the other setting', async () => {
      const plain = await another(PLAIN);
      const P = `\`${PLAIN}\``;
      expect(/[_%\\]/.test(PLAIN)).toBe(false);
      expect([roGrants.exactScope(PLAIN, true), roGrants.exactScope(PLAIN, false)]).toEqual([`${P}.*`, `${P}.*`]);
      await plain.query(`GRANT SELECT ON ${P}.* TO ${roA}`);
      await plain.query(`GRANT ALL PRIVILEGES ON ${P}.* TO ${appA}`);
      const asRo = async () => { const c = await mysql.createConnection({ ...TWIN.config, database: PLAIN, user: RO, password: pw[RO], timezone: 'Z' }); c.on('error', () => {}); open.push(c); return c; };
      const env = ENV;
      const pools = () => [poolOf('buildMain', APP, PLAIN), poolOf('buildReadonly', RO, PLAIN)];
      await expect(roGrants.reconcile(...pools(), { env })).rejects.toMatchObject({ code: 'RO_GRANTS_OVER', over: ['the whole database (SELECT)', ...WITHHELD.slice().sort()] });
      await expect(run(false, { proveAs: asRo }, plain)).resolves.toEqual({ ok: true, settled: false });
      const w = written(plain);
      await expect(run(true, { proveAs: asRo }, w.conn)).resolves.toEqual({ ok: true });
      // exactly these, whatever the setting
      expect(w.sent).toEqual([
        ...ORDINARY.map((t) => `GRANT SELECT ON ${P}.\`${t}\` TO ${roA}`),
        `GRANT USAGE ON ${P}.* TO ${appA} WITH GRANT OPTION`,
        `REVOKE SELECT ON ${P}.* FROM ${roA}`,
      ]);
      expect(await grantsOf(roA)).toEqual(['GRANT USAGE ON *.* TO `yc_rog2_ro_test`@`%`', ...ORDINARY.map((t) => `GRANT SELECT ON ${P}.\`${t}\` TO \`yc_rog2_ro_test\`@\`%\``)].sort());
      expect(await grantsOf(appA)).toEqual([`GRANT ALL PRIVILEGES ON ${P}.* TO \`yc_rog2_app_test\`@\`%\` WITH GRANT OPTION`, 'GRANT USAGE ON *.* TO `yc_rog2_app_test`@`%`']);
      const c = await asRo();
      for (const t of WITHHELD) expect([t, await errnoOf(c.query(`SELECT * FROM ${t}`))]).toEqual([t, DENIED]);
      for (const t of ORDINARY) await c.query(`SELECT * FROM ${t}`);
      await plain.query('CREATE TABLE rog_late (id int PRIMARY KEY)');
      const [app, roP] = pools();
      await expect(roGrants.reconcile(app, roP, { env })).resolves.toEqual({ granted: [`GRANT SELECT ON ${P}.\`rog_late\` TO ${roA}`] });
      await expect(roGrants.reconcile(app, roP, { env })).resolves.toEqual({ granted: [] });
      await expect(run(false, { proveAs: asRo }, plain)).resolves.toEqual({ ok: true, settled: true });    // rog_late was granted by the app: a CHECK finds nothing to do
    });

    // The engine compares a pattern with a name byte by byte; the last letter of ACCENT is two bytes.
    test('a database whose name ends in a letter outside ASCII: what a pattern reaches is told as the engine has it', async () => {
      await another(ACCENT);
      const reads = async () => { const c = await mysql.createConnection({ host: TWIN.config.host, port: TWIN.config.port, user: RO, password: pw[RO] }); open.push(c); return [await errnoOf(c.query(`SELECT * FROM \`${ACCENT}\`.rog_notes`)), await roGrants.heldBy(c, ACCENT)]; };
      const two = `\`${PLAIN}__\``; const one = `\`${PLAIN}_\``;
      // two `_` for the one letter: under the pattern reading the account reads that database, and the line is told as its own
      await root.query(`GRANT SELECT ON ${two}.* TO ${roA}`);
      let [errno, held] = await reads();
      expect(errno).toBe(setting ? DENIED : 0);
      expect([held.imposed, held.other, held.dbLevel.map((d) => [d.on, d.reach])]).toEqual([[], [], [[`${two}.*`, setting ? 'inert' : 'wide']]]);
      // one `_`: it does not reach it under either reading, for the engine and for the code
      await root.query(`REVOKE SELECT ON ${two}.* FROM ${roA}`);
      await root.query(`GRANT SELECT ON ${one}.* TO ${roA}`);
      [errno, held] = await reads();
      expect(errno).toBe(DENIED);
      expect([held.imposed.map((i) => i.kind), held.other, held.dbLevel]).toEqual([['elsewhere'], [], []]);
    });

    test('a server that does not say how it reads names: the script does nothing', async () => {
      await root.query(`GRANT SELECT ON ${exact}.* TO ${roA}`);
      await root.query(`GRANT ALL PRIVILEGES ON ${exact}.* TO ${appA}`);
      const mute = { threadId: root.threadId, query: (o) => (/partial_revokes/.test(o.sql) ? Promise.resolve([[{ v: null }]]) : root.query(o)) };
      const before = [await grantsOf(roA), await grantsOf(appA)];
      await expect(run(true, {}, mute)).resolves.toEqual({ ok: false });
      expect(verdicts()[0]).toMatch(/^NO-GO — this server did not say how it reads a database name in a GRANT .*Nothing was changed/);
      expect([await grantsOf(roA), await grantsOf(appA)]).toEqual(before);
    });
  });
});
