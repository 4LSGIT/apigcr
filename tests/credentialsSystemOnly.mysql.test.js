// Own local *_test DB only (YC_TEST_MYSQL_URL; give this twin its own DB — it
// drops and rebuilds `credentials`). Runs scripts/credentialsSystemOnlyAdd.js
// against a real MySQL 8.4 — the information_schema shape read, the INSTANT
// ALTER after `verbose`, the session lock_wait_timeout, the rerun, a
// wrong-shaped column — and then the statements the code runs against the
// column on the real table: lib/credentialInjection.loadCredential and
// buildHeadersForCredential (mysql2 hands TINYINT(1) back as a number, which
// a mocked row cannot show), and the credentials service's INSERT … SET.
//
// The table is built from ref/database.sql as it stands, so the twin follows
// the schema: before the migration has run live the dump lacks the column;
// after, the twin drops it first, to replay the migration. Every name, key
// and address is made up.
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const script = require('../scripts/credentialsSystemOnlyAdd');
const injection = require('../lib/credentialInjection');

const { checkTwinUrl } = require('./helpers/twinUrl');

// Judged ONCE, by tests/helpers/twinUrl.js (an explicit port that is not 3306,
// no socket path, a *_test database); refused, the suite is skipped and
// nothing connects. Every connection is built from TWIN.config.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[credentialsSystemOnly.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const suite = TWIN.ok ? describe : describe.skip;

function ddlOf(table) {
  // Line-based: column COMMENTs carry ';', so a regex to ENGINE=…; truncates.
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const start = lines.findIndex((l) => l.startsWith(`CREATE TABLE \`${table}\``));
  if (start < 0) throw new Error(`${table} missing from ref/database.sql`);
  const end = lines.findIndex((l, i) => i > start && /^\) ENGINE=.*;$/.test(l));
  return lines.slice(start, end + 1).join('\n');
}

suite('scripts/credentialsSystemOnlyAdd.js and the loader — real engine', () => {
  let conn;
  const columns = async () => (await conn.query(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, COLUMN_COMMENT AS comment, ORDINAL_POSITION AS pos
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credentials' AND COLUMN_NAME IN ('verbose', 'system_only')
      ORDER BY ORDINAL_POSITION`))[0];

  beforeAll(async () => {
    conn = await mysql.createConnection({ ...(TWIN.ok ? TWIN.config : {}), timezone: 'Z' });
    await conn.query("SET SESSION sql_mode = 'NO_ENGINE_SUBSTITUTION'");   // production's relaxed mode
  });
  afterAll(async () => { if (conn) await conn.end(); });

  beforeEach(async () => {
    await conn.query('DROP TABLE IF EXISTS credentials');
    await conn.query(ddlOf('credentials'));
    const [[has]] = await conn.query(
      `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credentials' AND COLUMN_NAME = 'system_only'`);
    if (Number(has.n)) await conn.query('ALTER TABLE credentials DROP COLUMN system_only');
    await conn.query(
      `INSERT INTO credentials (id, name, type, config, allowed_urls) VALUES
         (7, 'Ordinary', 'bearer', ?, ?),
         (16, 'Mail admin', 'bearer', ?, ?)`,
      [JSON.stringify({ token: 'ordinary-made-up' }), JSON.stringify(['https://api.one.example/*']),
       JSON.stringify({ token: 'reserved-made-up' }), JSON.stringify(['https://api.mail.example/v1/*'])]);
  });

  test('CHECK writes nothing and says GO', async () => {
    const log = [];
    await expect(script.run(conn, { apply: false, log: (l) => log.push(l) })).resolves.toEqual({ ok: true });
    expect((await columns()).map((r) => r.name)).toEqual(['verbose']);
    expect(log.join('\n')).toMatch(/credentials: 2 rows[\s\S]*system_only: to add[\s\S]*GO — CHECK passed, nothing written/);
  });

  test('--apply adds the column right after verbose, exact shape, every row 0; a rerun does nothing', async () => {
    const log = [];
    await script.run(conn, { apply: true, log: (l) => log.push(l) });
    const [verbose, flag] = await columns();
    expect(flag).toMatchObject({ name: 'system_only', type: 'tinyint(1)', nullable: 'NO', dflt: '0', comment: script.COMMENT });
    expect(Number(flag.pos)).toBe(Number(verbose.pos) + 1);
    const [rows] = await conn.query('SELECT id, name, system_only FROM credentials ORDER BY id');
    expect(rows).toEqual([{ id: 7, name: 'Ordinary', system_only: 0 }, { id: 16, name: 'Mail admin', system_only: 0 }]);
    expect(log.join('\n')).toMatch(/✓ added system_only[\s\S]*GO — column live/);
    const [[{ v }]] = await conn.query('SELECT @@SESSION.lock_wait_timeout AS v');
    expect(Number(v)).toBe(5);

    const again = [];
    await expect(script.run(conn, { apply: true, log: (l) => again.push(l) })).resolves.toEqual({ ok: true });
    expect(again.join('\n')).toMatch(/system_only: already there[\s\S]*GO — nothing left to do/);
    expect(again.join('\n')).not.toMatch(/✓/);
  });

  test('a column of that name with another shape stops the script', async () => {
    await conn.query('ALTER TABLE credentials ADD COLUMN system_only INT NULL');
    await expect(script.run(conn, { apply: true, log: () => {} })).rejects.toThrow(/wrong shape/);
  });

  test('not the expected table → stops before anything', async () => {
    await conn.query('ALTER TABLE credentials DROP COLUMN verbose');
    await expect(script.run(conn, { apply: true, log: () => {} })).rejects.toThrow(/not the expected table/);
    expect((await columns()).map((r) => r.name)).toEqual([]);
  });

  describe('the loader on the migrated table', () => {
    const db = { query: (sql, params) => conn.query(sql, params) };
    let warn;
    beforeEach(async () => {
      await script.run(conn, { apply: true, log: () => {} });
      await conn.query('UPDATE credentials SET system_only = 1 WHERE id = 16');
      warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => warn.mockRestore());

    test('an ordinary credential loads for everyone', async () => {
      expect(await injection.loadCredential(db, 7)).toMatchObject({ id: 7, name: 'Ordinary', system_only: 0 });
      expect(await injection.loadCredential(db, 7, { system: true })).toMatchObject({ id: 7 });
      expect(await injection.buildHeadersForCredential(db, 7, 'https://api.one.example/x'))
        .toEqual({ Authorization: 'Bearer ordinary-made-up' });
      expect(warn).not.toHaveBeenCalled();
    });

    test('a system-only credential is absent to every caller that does not say it is the system', async () => {
      for (const opts of [undefined, null, {}, { system: false }, { system: 1 }, { system: 'true' }, { System: true }]) {
        expect(await injection.loadCredential(db, 16, opts)).toBeNull();
        expect(await injection.buildHeadersForCredential(db, 16, 'https://api.mail.example/v1/domains', opts)).toStrictEqual({});
      }
      expect(warn).toHaveBeenCalled();
      expect(warn.mock.calls.map((c) => c.join(' ')).join('\n')).not.toMatch(/reserved-made-up/);
    });

    test('…and is handed to its integration, still inside its allowed URLs', async () => {
      expect(await injection.loadCredential(db, 16, { system: true })).toMatchObject({ id: 16, system_only: 1 });
      expect(await injection.buildHeadersForCredential(db, 16, 'https://api.mail.example/v1/domains', { system: true }))
        .toEqual({ Authorization: 'Bearer reserved-made-up' });
      expect(await injection.buildHeadersForCredential(db, 16, 'https://elsewhere.example/v1/domains', { system: true }))
        .toStrictEqual({});
    });

    test('executeWebhook sends nothing with one and says why', async () => {
      const { executeWebhook } = require('../lib/webhookExecutor');
      const realFetch = global.fetch;
      const calls = [];
      global.fetch = async (...a) => { calls.push(a); return new Response('{}', { status: 200 }); };
      try {
        await expect(executeWebhook(db, { url: 'https://api.mail.example/v1/domains', method: 'GET', credential_id: 16 }))
          .rejects.toThrow(/credential 16 not found, or reserved for a built-in integration/);
        expect(calls).toEqual([]);
      } finally { global.fetch = realFetch; }
    });

    test('the service writes the flag with the row', async () => {
      const service = require('../services/credentialService');
      const id = await service.createCredential(db, { id: 30, name: 'New', type: 'bearer', config: JSON.stringify({ token: 't-made-up' }), allowed_urls: JSON.stringify(['https://n.example/*']), system_only: 1 });
      const [[row]] = await conn.query('SELECT system_only FROM credentials WHERE name = ?', ['New']);
      expect(row.system_only).toBe(1);
      expect(id).toBeDefined();
    });

    // S4: the statements GET /api/credentials runs, on the real table (the
    // route's handler is the router's own; auth is replaced, not the SQL).
    test('the list statements: ordinary rows by default, every row with system=1, names only without the capability', async () => {
      const router = require('../routes/api.credentials');
      const layer = router.stack.find((l) => l.route && l.route.path === '/api/credentials' && l.route.methods.get);
      const handler = layer.route.stack[layer.route.stack.length - 1].handle;
      const list = (auth, query) => new Promise((resolve, reject) => {
        handler({ db, auth, query }, { json: resolve, status: () => ({ json: (b) => reject(new Error(JSON.stringify(b))) }) });
      });
      const staff = { type: 'jwt', userId: 7, roles: [] };
      const admin = { type: 'jwt', userId: 6, roles: ['admin'] };
      expect((await list(staff, {})).credentials).toStrictEqual([{ id: 7, name: 'Ordinary', type: 'bearer' }]);
      expect((await list(staff, { system: '1' })).credentials).toStrictEqual([{ id: 7, name: 'Ordinary', type: 'bearer' }]);
      const mine = await list(admin, {});
      expect(mine.credentials.map((c) => [c.id, c.system_only])).toEqual([[7, 0]]);
      expect(mine.credentials[0].allowed_urls).toEqual(['https://api.one.example/*']);
      expect((await list(admin, { system: '1' })).credentials.map((c) => [c.id, c.system_only])).toEqual([[16, 1], [7, 0]]);
    });
  });
});
