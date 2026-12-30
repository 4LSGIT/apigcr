// tests/ycMasterCreate.mysql.test.js
//
/**
 * Tenancy T8a on a REAL MySQL: scripts/ycMasterCreate.js builds the
 * control-plane schema, and lib/tenantRegistry.js reads what it wrote.
 *
 * ── GATED ON YC_T8A_MASTER_MYSQL_URL — SKIPPED OTHERWISE ───────────────────
 *   YC_T8A_MASTER_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_t8a_master_test \
 *     npx jest tests/ycMasterCreate.mysql.test.js --runInBand
 * The URL is judged by tests/helpers/twinUrl.js (an explicit port that is not
 * 3306, a database ending in _test): on a dev machine 127.0.0.1:3306 is
 * production. Scratch server: MySQL 8.4, root.
 *
 * Databases, each CREATED and DROPPED by the suite: the URL's — the registry
 * schema the script creates — and `<its name minus _test>_src_test`, a
 * stand-in for tenant 1's database holding a `hosts` table of the production
 * shape (the CREATE TABLE is lifted from ref/database.sql). One account,
 * `yc_t8a_reg_test`@localhost + @127.0.0.1, created from the statements the
 * script PRINTS and dropped at the end. And `<the URL's name, its first _
 * an x>`, the neighbour schema a database-level GRANT must not reach: the
 * grant is printed for the server's own partial_revokes (grantNaming), which
 * this suite reads and does not set — tests/tenantProvisioning.mysql.test.js
 * runs under both.
 *
 * Proven here: CHECK changes nothing and says what it would do; CHECK without
 * the platform zone is a NO-GO naming the env var; --apply creates and
 * verifies; a second --apply runs no statement; a drifted table / row is a
 * NO-GO that changes nothing — a missing, unenforced or altered CHECK, a
 * foreign key or an index included; the script copies the rows the app's own
 * query serves, normalized as the app normalizes; the engine itself refuses
 * a non-normal host name, a case-variant db_name and any enumeration value
 * in another case, and agrees with the JS host rule on a sample table; the
 * loader reads the script's rows inside one snapshot, sets aside a tenant
 * whose bad row got past the engine (constraint switched off for the test)
 * and refuses the load for tenant 1's; the registry account reads the three
 * tables and nothing else.
 * Host names are made-up `.example.test` names; the platform zone is a
 * test value.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_T8A_MASTER_MYSQL_URL);
if (!TWIN.ok && process.env.YC_T8A_MASTER_MYSQL_URL) {
  console.warn(`[ycMasterCreate.mysql] YC_T8A_MASTER_MYSQL_URL refused (${TWIN.reason}) — suite skipped`);
}
const gated = TWIN.ok ? describe : describe.skip;

const mockAlert = jest.fn();
jest.mock('../lib/alerting', () => ({ alert: (...args) => mockAlert(...args) }));
jest.mock('../lib/platformDb', () => ({ platformDb: () => ({ sink: true }) }));

jest.setTimeout(60000);

gated('yc_master on a real engine', () => {
  const mysql = require('mysql2/promise');
  const script = require('../scripts/ycMasterCreate');
  // jest runs this callback even when the suite is skipped (to collect the
  // tests): nothing here may read the vetted config unless there is one.
  const CONFIG = TWIN.ok ? TWIN.config : { host: null, port: null, user: null, password: null, database: 'skipped_test' };
  const MASTER = CONFIG.database;
  const SOURCE = MASTER.replace(/_test$/, '') + '_src_test';
  const BARE = MASTER.replace(/_test$/, '') + '_bare_test';      // a hosts table and nothing else
  const NOWHERE = MASTER.replace(/_test$/, '') + '_none_test';   // never created: inspect() only reads
  const ZONE = 'platform.example.test';
  const ACCOUNT = 'yc_t8a_reg_test';
  const server = { host: CONFIG.host, port: CONFIG.port, user: CONFIG.user, password: CONFIG.password };
  let root;
  const lines = [];
  const log = (l) => lines.push(String(l));
  const opts = (o = {}) => ({ masterDb: MASTER, sourceDb: SOURCE, slug: '4lsg', platformZone: ZONE, userName: ACCOUNT, userHost: 'localhost', log, ...o });
  const run = (o) => { lines.length = 0; return script.run(root, opts(o)); };
  const last = () => lines.filter((l) => /^\n?(GO|NO-GO) — /.test(l)).map((l) => l.trim());
  const count = async (sql, params) => Number((await root.query(sql, params))[0][0].n);
  const schemaExists = () => count('SELECT COUNT(*) AS n FROM information_schema.schemata WHERE schema_name = ?', [MASTER]);

  async function dropAccounts() {
    for (const h of ['localhost', '127.0.0.1']) await root.query(`DROP USER IF EXISTS '${ACCOUNT}'@'${h}'`);
  }

  beforeAll(async () => {
    root = await mysql.createConnection({ ...server, multipleStatements: false, timezone: 'Z' });
    await root.query(`DROP DATABASE IF EXISTS \`${MASTER}\``);
    await root.query(`DROP DATABASE IF EXISTS \`${SOURCE}\``);
    await root.query(`DROP DATABASE IF EXISTS \`${BARE}\``);
    await dropAccounts();
    await root.query(`CREATE DATABASE \`${SOURCE}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    const create = dump.match(/CREATE TABLE `hosts` \([\s\S]*?\n\) ENGINE=[^\n]*;/);
    if (!create) throw new Error('ref/database.sql has no hosts table');
    await root.query(create[0].replace('CREATE TABLE `hosts`', `CREATE TABLE \`${SOURCE}\`.\`hosts\``));
    await root.query(`INSERT INTO \`${SOURCE}\`.\`hosts\` (id, hostname, role, is_primary, status) VALUES
      (1, 'firm.example.test', 'public', 1, 'active'), (2, 'www.firm.example.test', 'public', 0, 'active'),
      (3, 'app.firm.example.test', 'app', 0, 'active'), (4, 'one.platform.example.test', 'app', 0, 'active'),
      (5, 'portal.firm.example.test', 'portal', 0, 'active'), (6, 'old.firm.example.test', 'public', 0, 'off'),
      (7, 'new.firm.example.test', 'public', 0, 'pending'), (8, 'odd.firm.example.test', 'weird', 0, 'active')`);
    // the staff app's own address is a SETTING, not a hosts row (mixed case, a port and a path: host only is kept)
    await root.query(`CREATE TABLE \`${SOURCE}\`.\`app_settings\` (\`key\` varchar(100) NOT NULL PRIMARY KEY, \`value\` text) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`);
    await root.query(`INSERT INTO \`${SOURCE}\`.\`app_settings\` (\`key\`, \`value\`) VALUES ('app_url', 'https://Staff.Firm.example.test:8443/login'), ('firm_name', 'x')`);
    await root.query(`CREATE DATABASE \`${BARE}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    await root.query(create[0].replace('CREATE TABLE `hosts`', `CREATE TABLE \`${BARE}\`.\`hosts\``));
  });

  afterAll(async () => {
    if (!root) return;
    await dropAccounts().catch(() => {});
    await root.query(`DROP DATABASE IF EXISTS \`${MASTER}\``).catch(() => {});
    await root.query(`DROP DATABASE IF EXISTS \`${SOURCE}\``).catch(() => {});
    await root.query(`DROP DATABASE IF EXISTS \`${BARE}\``).catch(() => {});
    await root.end();
  });

  const WANT_HOSTS = [
    { hostname: 'app.firm.example.test', tenant_id: 1, role: 'app', kind: 'custom', status: 'active', verified_at: null },
    { hostname: 'firm.example.test', tenant_id: 1, role: 'public', kind: 'custom', status: 'active', verified_at: null },
    { hostname: 'one.platform.example.test', tenant_id: 1, role: 'app', kind: 'platform', status: 'active', verified_at: null },
    { hostname: 'portal.firm.example.test', tenant_id: 1, role: 'portal', kind: 'custom', status: 'active', verified_at: null },
    { hostname: 'staff.firm.example.test', tenant_id: 1, role: 'app', kind: 'custom', status: 'active', verified_at: null },   // the app_url host
    { hostname: 'www.firm.example.test', tenant_id: 1, role: 'public', kind: 'custom', status: 'active', verified_at: null },
  ];

  test('CHECK without the platform zone: NO-GO naming the env var; nothing created', async () => {
    const r = await run({ platformZone: null });
    expect(r).toEqual({ ok: false, applied: 0, pending: expect.any(Number) });
    expect(lines.join('\n')).toMatch(/6 host row\(s\) to write and env PLATFORM_APP_ZONE is not set/);
    expect(last()).toEqual([expect.stringMatching(/^NO-GO — 1 problem\(s\) above; nothing was changed/)]);
    expect(await schemaExists()).toBe(0);
  });

  test('CHECK: read-only — says what it would do, lists what it does not copy, creates nothing', async () => {
    const r = await run();
    expect(r).toEqual({ ok: true, applied: 0, pending: 12 });
    const text = lines.join('\n');
    for (const id of [6, 7, 8]) expect(text).toMatch(new RegExp(`not copied: hosts row ${id} `));
    expect(text).toMatch(/would: create schema /);
    expect(text).toMatch(/would: insert host one\.platform\.example\.test \(app, platform\)/);
    expect(text).toMatch(/would: insert host firm\.example\.test \(public, custom\)/);
    // the app_url host is its own step, and the output says where the value came from
    expect(lines).toContain('  would: insert host staff.firm.example.test (app, custom) — the app_url host');
    expect(lines).toContain('  note: app_url host: staff.firm.example.test, from the app_settings row');
    expect(last()).toEqual([expect.stringMatching(/^GO — 12 step\(s\) to run, nothing changed yet\. Next: node scripts\/ycMasterCreate\.js --database \S+ --apply$/)]);
    expect(await schemaExists()).toBe(0);
  });

  test('--apply: creates the schema, four commented tables and the day-one rows; verified', async () => {
    const sent = [];
    const spy = jest.spyOn(root, 'query').mockImplementation(function recorded(sql, ...rest) { sent.push(String(sql)); return Object.getPrototypeOf(root).query.call(root, sql, ...rest); });
    let r;
    try { r = await run({ apply: true }); } finally { spy.mockRestore(); }
    expect(r).toEqual({ ok: true, applied: 12, pending: 0 });
    // the session's lock wait is set low BEFORE the first statement that changes anything
    const firstWrite = sent.findIndex((q) => /^(CREATE|INSERT|ALTER|DROP|UPDATE|DELETE)\b/.test(q));
    expect(sent[firstWrite - 1]).toBe('SET SESSION lock_wait_timeout = 5');
    expect(sent.filter((q) => /^(CREATE|INSERT)\b/.test(q))).toHaveLength(12);
    expect(sent.filter((q) => /^(ALTER|DROP|UPDATE|DELETE|GRANT|REVOKE)\b/.test(q) || /CREATE USER/.test(q))).toEqual([]);
    expect(last()).toEqual([expect.stringMatching(/^GO — \S+ is complete \(12 statement\(s\) ran, end state verified\)/)]);
    const [tenants] = await root.query(`SELECT id, slug, db_name, status, credential_ref, schema_version FROM \`${MASTER}\`.tenants`);
    expect(tenants).toEqual([{ id: 1, slug: '4lsg', db_name: SOURCE, status: 'active', credential_ref: null, schema_version: null }]);
    const [hosts] = await root.query(`SELECT hostname, tenant_id, role, kind, status, verified_at FROM \`${MASTER}\`.tenant_hosts ORDER BY hostname`);
    expect(hosts).toEqual(WANT_HOSTS);
    expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenant_credentials`)).toBe(0);
    // every table and every column carries a COMMENT; the house collation
    const [tables] = await root.query('SELECT table_name AS t, table_comment AS c, table_collation AS coll FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name', [MASTER]);
    expect(tables.map((t) => t.t)).toEqual(['tenant_credentials', 'tenant_hosts', 'tenant_migrations', 'tenants']);
    for (const t of tables) { expect(t.c.length).toBeGreaterThan(20); expect(t.coll).toBe('utf8mb4_general_ci'); }
    const [cols] = await root.query('SELECT table_name AS t, column_name AS c, column_comment AS k FROM information_schema.columns WHERE table_schema = ?', [MASTER]);
    expect(cols).toHaveLength(35);
    expect(cols.filter((c) => !c.k)).toEqual([]);
    // no id is handed out by the engine but the migration ledger's own row number: a tenant's id is chosen
    const [auto] = await root.query("SELECT CONCAT(table_name, '.', column_name) AS c FROM information_schema.columns WHERE table_schema = ? AND extra LIKE '%auto_increment%'", [MASTER]);
    expect(auto.map((r) => r.c)).toEqual(['tenant_migrations.id']);
    expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenant_migrations`)).toBe(0);
  });

  test('--apply again: no statement runs', async () => {
    const before = await root.query(`SELECT updated_at, created_at FROM \`${MASTER}\`.tenants`);
    const r = await run({ apply: true });
    expect(r).toEqual({ ok: true, applied: 0, pending: 0 });
    expect(last()).toEqual([expect.stringMatching(/^GO — \S+ is complete \(nothing to do\)/)]);
    expect(lines.join('\n')).not.toMatch(/✓|will:/);
    expect(await root.query(`SELECT updated_at, created_at FROM \`${MASTER}\`.tenants`).then((x) => x[0])).toEqual(before[0]);
  });

  test('a run that stopped half way is resumed: only the missing rows are written', async () => {
    await root.query(`DELETE FROM \`${MASTER}\`.tenant_hosts WHERE hostname IN ('firm.example.test', 'portal.firm.example.test')`);
    const r = await run({ apply: true });
    expect(r).toEqual({ ok: true, applied: 2, pending: 0 });
    const [hosts] = await root.query(`SELECT hostname, tenant_id, role, kind, status, verified_at FROM \`${MASTER}\`.tenant_hosts ORDER BY hostname`);
    expect(hosts).toEqual(WANT_HOSTS);
  });

  test('drift is a NO-GO that changes nothing: another slug on tenant 1, a host row with other values, a host the source lacks', async () => {
    const snapshot = async () => (await root.query(`SELECT hostname, tenant_id, role, kind, status FROM \`${MASTER}\`.tenant_hosts ORDER BY hostname`))[0];
    let r = await run({ apply: true, slug: 'other' });
    expect(r.ok).toBe(false);
    expect(lines.join('\n')).toMatch(/tenant 1 exists with other values \(slug 4lsg, /);
    await root.query(`UPDATE \`${MASTER}\`.tenant_hosts SET role = 'public' WHERE hostname = 'app.firm.example.test'`);
    await root.query(`INSERT INTO \`${MASTER}\`.tenant_hosts (hostname, tenant_id, role, kind) VALUES ('extra.example.test', 1, 'app', 'custom')`);
    const before = await snapshot();
    r = await run({ apply: true });
    expect(r).toEqual({ ok: false, applied: 0, pending: 0 });
    expect(lines.join('\n')).toMatch(/host app\.firm\.example\.test exists with other values \(tenant 1, public, custom, active\)/);
    expect(lines.join('\n')).toMatch(/tenant 1 has a host row the source does not: extra\.example\.test/);
    expect(last()).toEqual([expect.stringMatching(/^NO-GO — 2 problem\(s\) above; nothing was changed/)]);
    expect(await snapshot()).toEqual(before);
    await root.query(`UPDATE \`${MASTER}\`.tenant_hosts SET role = 'app' WHERE hostname = 'app.firm.example.test'`);
    await root.query(`DELETE FROM \`${MASTER}\`.tenant_hosts WHERE hostname = 'extra.example.test'`);
    expect((await run()).ok).toBe(true);
  });

  test('a registry row the front-door stages switched off is a note, not drift; the same row active is still a NO-GO', async () => {
    await root.query(`INSERT INTO \`${MASTER}\`.tenant_hosts (hostname, tenant_id, role, kind, status) VALUES ('gone.example.test', 1, 'public', 'custom', 'off')`);
    let r = await run();
    expect(r).toEqual({ ok: true, applied: 0, pending: 0 });
    expect(lines.join('\n')).toMatch(/tenant 1 holds gone\.example\.test \(public\) switched off — left alone/);
    await root.query(`UPDATE \`${MASTER}\`.tenant_hosts SET status = 'active' WHERE hostname = 'gone.example.test'`);
    r = await run();
    expect(r.ok).toBe(false);
    expect(lines.join('\n')).toMatch(/tenant 1 has a host row the source does not: gone\.example\.test/);
    await root.query(`DELETE FROM \`${MASTER}\`.tenant_hosts WHERE hostname = 'gone.example.test'`);
    expect((await run()).ok).toBe(true);
  });

  describe('the source rows are the ones the app serves, read the way the app reads them (lib/publicHosts.js)', () => {
    const look = () => script.inspect(root, { masterDb: NOWHERE, sourceDb: SOURCE, slug: '4lsg', platformZone: ZONE, appUrlEnv: null });
    const put = (rows) => root.query(`INSERT INTO \`${SOURCE}\`.\`hosts\` (id, hostname, role, is_primary, status) VALUES ?`, [rows]);
    afterEach(() => root.query(`DELETE FROM \`${SOURCE}\`.\`hosts\` WHERE id >= 20`));

    test('a row typed in another case or padded is served by the app, so it is copied — in normal form', async () => {
      await put([
        [20, 'Caps.Firm.Example.test', 'Public', 0, 'Active'],              // general_ci: role and status match
        [21, 'pad.firm.example.test', 'app ', 0, 'active '],                 // PAD SPACE
        [22, 'https://Scheme.firm.example.test:8443/x', 'portal', 0, 'ACTIVE'],
        [23, 'APP.firm.example.test', 'APP', 0, 'active'],                    // the same name and role as row 3
        [24, '   ', 'public', 0, 'active'],                                   // blank once normalized: the app ignores it
        [25, 'gone.firm.example.test', 'Public', 0, 'Off'],
      ]);
      // the app's own module, on the same rows: what it would serve
      const publicHosts = require('../lib/publicHosts');
      const [served] = await root.query(publicHosts.SELECT_SQL.replace(' FROM hosts ', ` FROM \`${SOURCE}\`.\`hosts\` `));
      expect(served.map((r) => Number(r.id)).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 20, 21, 22, 23, 24]);
      const st = await look();
      expect(st.problems).toEqual([]);
      expect(st.hosts.filter((h) => !h.fromAppUrl).map((h) => [h.hostname, h.role])).toEqual([
        ['firm.example.test', 'public'], ['www.firm.example.test', 'public'], ['app.firm.example.test', 'app'], ['one.platform.example.test', 'app'],
        ['portal.firm.example.test', 'portal'], ['caps.firm.example.test', 'public'], ['pad.firm.example.test', 'app'], ['scheme.firm.example.test', 'portal'],
      ]);
      for (const h of st.hosts) expect(h.hostname).toBe(publicHosts.normalize(h.hostname));
      expect(st.notes.filter((n) => /^hosts row/.test(n))).toEqual([
        'hosts row 23: the same name and role as an earlier row once normalized — one row',
        'hosts row 24: its name is blank once normalized — the app ignores it, not copied',
      ]);
      expect(st.skipped.map((r) => r.id)).toEqual([6, 7, 8, 25]);
    });

    test.each([
      ['one label', 'intranet', 'public', /hosts row 20 is served by the app, and is not a host the registry accepts/],
      ['an IP address', '10.1.2.3', 'app', /hosts row 20 is served by the app, and is not a host the registry accepts/],
      ['a name the app row holds, under another role', 'APP.firm.example.test', 'public', /hosts row 20 names a host an earlier row holds under another role \(app \/ public\)/],
    ])('a served row the registry cannot hold — %s — is a NO-GO that writes nothing', async (_l, hostname, role, re) => {
      await put([[20, hostname, role, 0, 'active']]);
      const r = await run({ apply: true });
      expect(r).toEqual({ ok: false, applied: 0, pending: expect.any(Number) });
      expect(lines.join('\n')).toMatch(re);
      expect(lines.join('\n')).not.toMatch(/✓/);
      expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenant_hosts`)).toBe(6);
    });
  });

  describe('the app_url host (read-only: inspect() against a registry schema that does not exist)', () => {
    const look = (o = {}) => script.inspect(root, { masterDb: NOWHERE, sourceDb: SOURCE, slug: '4lsg', platformZone: ZONE, appUrlEnv: null, ...o });
    const setUrl = (v) => (v === undefined
      ? root.query(`DELETE FROM \`${SOURCE}\`.\`app_settings\` WHERE \`key\` = 'app_url'`)
      : root.query(`REPLACE INTO \`${SOURCE}\`.\`app_settings\` (\`key\`, \`value\`) VALUES ('app_url', ?)`, [v]));
    const appRows = (st) => st.hosts.filter((h) => h.fromAppUrl).map(({ hostname, role, kind }) => ({ hostname, role, kind }));
    const urlNotes = (st) => st.notes.filter((n) => /^app_url host/.test(n));
    afterAll(() => setUrl('https://Staff.Firm.example.test:8443/login'));

    test('present: one more role app row, kind by the zone like any other host', async () => {
      let st = await look();
      expect(appRows(st)).toEqual([{ hostname: 'staff.firm.example.test', role: 'app', kind: 'custom' }]);
      expect(st.actions.filter((a) => /app_url host/.test(a.what)).map((a) => [a.what, a.params])).toEqual([
        ['insert host staff.firm.example.test (app, custom) — the app_url host', ['staff.firm.example.test', 'app', 'custom']],
      ]);
      await setUrl('http://two.platform.example.test');
      st = await look();
      expect(appRows(st)).toEqual([{ hostname: 'two.platform.example.test', role: 'app', kind: 'platform' }]);
      expect(st.problems).toEqual([]);
    });

    test('the row wins over env; a blank row falls back to env APP_URL and the output says so; blank everywhere adds nothing', async () => {
      await setUrl('https://row.example.test');
      let st = await look({ appUrlEnv: 'https://env.example.test' });
      expect(appRows(st).map((h) => h.hostname)).toEqual(['row.example.test']);
      expect(urlNotes(st)).toEqual(['app_url host: row.example.test, from the app_settings row']);
      for (const blank of ['', '   ', undefined]) {
        await setUrl(blank);
        st = await look({ appUrlEnv: 'https://env.example.test/' });
        expect(appRows(st).map((h) => h.hostname)).toEqual(['env.example.test']);
        expect(urlNotes(st)).toEqual(["app_url host: env.example.test, from env APP_URL of THIS machine (the row is blank) — confirm it is the service's value"]);
        st = await look({ appUrlEnv: null });
        expect(appRows(st)).toEqual([]);
        expect(urlNotes(st)).toEqual(['app_url host: not added — the setting is blank (row and env APP_URL)']);
        expect(st.hosts).toHaveLength(5);
        expect(st.problems).toEqual([]);
      }
    });

    test('already among the copied rows: no second row, whatever its role there', async () => {
      await setUrl('https://APP.firm.example.test/');
      let st = await look();
      expect(appRows(st)).toEqual([]);
      expect(st.hosts).toHaveLength(5);
      expect(urlNotes(st)).toEqual(['app_url host: app.firm.example.test is already among the copied rows (role app) — no second row']);
      await setUrl('https://firm.example.test');
      st = await look();
      expect(appRows(st)).toEqual([]);
      expect(urlNotes(st)).toEqual(['app_url host: firm.example.test is already among the copied rows (role public) — no second row']);
      // a host that is in `hosts` but NOT copied (status off) is not "already there": it gets its app row
      await setUrl('https://old.firm.example.test');
      st = await look();
      expect(appRows(st).map((h) => h.hostname)).toEqual(['old.firm.example.test']);
    });

    test.each([
      ['staff.firm.example.test', 'not an http(s) URL'],
      ['ftp://staff.firm.example.test', 'not an http(s) URL'],
      ['https://', 'not a URL'],
      ['https://bad_host.example.test', 'its host is not a host name the registry accepts (two labels at least, not an IP address)'],
      ['http://localhost:3000', 'its host is not a host name the registry accepts (two labels at least, not an IP address)'],
      ['http://127.0.0.1:8080/', 'its host is not a host name the registry accepts (two labels at least, not an IP address)'],
      ['https://exa mple.test', 'not a URL'],
    ])('malformed %j: no row, the reason printed, not a NO-GO', async (value, reason) => {
      await setUrl(value);
      const st = await look({ appUrlEnv: 'https://env.example.test' });      // a bad ROW is not papered over by env
      expect(appRows(st)).toEqual([]);
      expect(urlNotes(st)).toEqual([`app_url host: not added — the value from the app_settings row is ${reason}`]);
      expect(st.problems).toEqual([]);
    });

    test('a database with no app_settings table: no row, said so', async () => {
      const st = await script.inspect(root, { masterDb: NOWHERE, sourceDb: BARE, slug: '4lsg', platformZone: ZONE, appUrlEnv: 'https://env.example.test' });
      expect(st.hosts).toEqual([]);
      expect(urlNotes(st)).toEqual(['app_url host: not added — the database has no app_settings table']);
    });
  });

  test('a table that exists with other columns is a NO-GO: the script never alters', async () => {
    await root.query(`ALTER TABLE \`${MASTER}\`.tenant_credentials ADD COLUMN extra int NULL`);
    try {
      const r = await run({ apply: true });
      expect(r.ok).toBe(false);
      expect(lines.join('\n')).toMatch(/tenant_credentials exists with other columns/);
    } finally {
      await root.query(`ALTER TABLE \`${MASTER}\`.tenant_credentials DROP COLUMN extra`);
    }
  });

  test.each([
    ['a CHECK dropped', 'tenants', 'DROP CHECK chk_tenants_status', "ADD CONSTRAINT chk_tenants_status CHECK (regexp_like(`status`, '^(provisioning|active|suspended)$', 'c'))", /tenants: CHECK chk_tenants_status is missing/],
    ['the id CHECK dropped', 'tenants', 'DROP CHECK chk_tenants_id', 'ADD CONSTRAINT chk_tenants_id CHECK (`id` >= 1)', /tenants: CHECK chk_tenants_id is missing/],
    ['the id CHECK with another rule', 'tenants', 'DROP CHECK chk_tenants_id, ADD CONSTRAINT chk_tenants_id CHECK (`id` >= 0)', 'DROP CHECK chk_tenants_id, ADD CONSTRAINT chk_tenants_id CHECK (`id` >= 1)', /tenants: CHECK chk_tenants_id is another rule/],
    ['the id CHECK not enforced', 'tenants', 'ALTER CHECK chk_tenants_id NOT ENFORCED', 'ALTER CHECK chk_tenants_id ENFORCED', /tenants: CHECK chk_tenants_id is not enforced/],
    ['a CHECK not enforced', 'tenant_hosts', 'ALTER CHECK chk_tenant_hosts_role NOT ENFORCED', 'ALTER CHECK chk_tenant_hosts_role ENFORCED', /tenant_hosts: CHECK chk_tenant_hosts_role is not enforced/],
    ['a CHECK with another rule', 'tenant_hosts', "DROP CHECK chk_tenant_hosts_kind, ADD CONSTRAINT chk_tenant_hosts_kind CHECK (regexp_like(`kind`, '^(platform|custom)$', 'i'))", "DROP CHECK chk_tenant_hosts_kind, ADD CONSTRAINT chk_tenant_hosts_kind CHECK (regexp_like(`kind`, '^(platform|custom)$', 'c'))", /tenant_hosts: CHECK chk_tenant_hosts_kind is another rule/],
    ['a CHECK of somebody else', 'tenants', 'ADD CONSTRAINT chk_extra CHECK (id > 0)', 'DROP CHECK chk_extra', /tenants: CHECK chk_extra is not this script's/],
    ['a unique key dropped', 'tenants', 'DROP INDEX uq_tenants_db_name', 'ADD UNIQUE KEY uq_tenants_db_name (db_name)', /tenants: index uq_tenants_db_name is missing/],
    ['a unique key made plain', 'tenants', 'DROP INDEX uq_tenants_slug, ADD KEY uq_tenants_slug (slug)', 'DROP INDEX uq_tenants_slug, ADD UNIQUE KEY uq_tenants_slug (slug)', /tenants: index uq_tenants_slug is another index/],
    ['an index added', 'tenant_hosts', 'ADD KEY idx_extra (kind)', 'DROP INDEX idx_extra', /tenant_hosts: index idx_extra is not this script's/],
    ['a foreign key dropped', 'tenant_credentials', 'DROP FOREIGN KEY fk_tenant_credentials_tenant', null, /tenant_credentials: foreign key fk_tenant_credentials_tenant is missing/],
  ])('%s is a NO-GO: the end state is compared on constraints, indexes and foreign keys, not column names alone', async (_l, table, change, undo, re) => {
    const back = undo === null ? `ADD CONSTRAINT fk_tenant_credentials_tenant FOREIGN KEY (tenant_id) REFERENCES \`${MASTER}\`.tenants (id)` : undo;
    await root.query(`ALTER TABLE \`${MASTER}\`.\`${table}\` ${change}`);
    try {
      const r = await run({ apply: true });
      expect(r).toEqual({ ok: false, applied: 0, pending: 0 });
      expect(lines.join('\n')).toMatch(re);
      expect(last()).toEqual([expect.stringMatching(/^NO-GO — \d+ problem\(s\) above; nothing was changed/)]);
    } finally {
      await root.query(`ALTER TABLE \`${MASTER}\`.\`${table}\` ${back}`);
    }
    expect(await run()).toEqual({ ok: true, applied: 0, pending: 0 });       // put back: complete again
  });

  test('every foreign key names the registry schema itself, whatever database the session is in', async () => {
    const [fks] = await root.query('SELECT CONSTRAINT_NAME AS n, REFERENCED_TABLE_SCHEMA AS rs, REFERENCED_TABLE_NAME AS rt FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY CONSTRAINT_NAME', [MASTER]);
    expect(fks).toEqual([{ n: 'fk_tenant_credentials_tenant', rs: MASTER, rt: 'tenants' }, { n: 'fk_tenant_hosts_tenant', rs: MASTER, rt: 'tenants' }, { n: 'fk_tenant_migrations_tenant', rs: MASTER, rt: 'tenants' }]);
    for (const [, create] of script.ddl('`m`')) expect(create.match(/REFERENCES (\S+)/g) || []).toEqual(create.includes('FOREIGN KEY') ? ['REFERENCES `m`.`tenants`'] : []);
  });

  test('the engine refuses every enumeration value in another case or padded — under general_ci `Active` would equal `active`', async () => {
    const refusedBy = async (sql, params) => { try { await root.query(sql, params); } catch (e) { return e.code; } return 'accepted'; };
    const M = `\`${MASTER}\``;
    for (const v of ['Active', 'ACTIVE', 'active ', ' active', 'deleted', '']) {
      expect([v, await refusedBy(`INSERT INTO ${M}.tenants (id, slug, db_name, status) VALUES (7, 'seven', 'yc_seven', ?)`, [v])]).toEqual([v, 'ER_CHECK_CONSTRAINT_VIOLATED']);
    }
    const hostWith = (role, kind, status) => refusedBy(`INSERT INTO ${M}.tenant_hosts (hostname, tenant_id, role, kind, status) VALUES ('enum.example.test', 1, ?, ?, ?)`, [role, kind, status]);
    for (const v of ['App', 'app ', 'pages', '']) expect([v, await hostWith(v, 'custom', 'active')]).toEqual([v, 'ER_CHECK_CONSTRAINT_VIOLATED']);
    for (const v of ['Custom', 'platform ', 'vanity']) expect([v, await hostWith('app', v, 'active')]).toEqual([v, 'ER_CHECK_CONSTRAINT_VIOLATED']);
    for (const v of ['Active', 'OFF', 'pending ', 'gone']) expect([v, await hostWith('app', 'custom', v)]).toEqual([v, 'ER_CHECK_CONSTRAINT_VIOLATED']);
    for (const v of ['App', 'RO', 'report ', 'admin']) {
      expect([v, await refusedBy(`INSERT INTO ${M}.tenant_credentials (tenant_id, role, username, password_enc) VALUES (1, ?, 'u', 'x')`, [v])]).toEqual([v, 'ER_CHECK_CONSTRAINT_VIOLATED']);
    }
    // and the values themselves pass (rolled back: nothing stays)
    await root.query('START TRANSACTION');
    try {
      for (const v of ['provisioning', 'suspended']) expect(await refusedBy(`INSERT INTO ${M}.tenants (id, slug, db_name, status) VALUES (?, ?, ?, ?)`, [v.length + 100, `s-${v}`, `yc_${v}`, v])).toBe('accepted');
      let n = 0;
      for (const role of ['app', 'public', 'portal']) for (const kind of ['platform', 'custom']) for (const status of ['active', 'pending', 'off']) {
        expect(await refusedBy(`INSERT INTO ${M}.tenant_hosts (hostname, tenant_id, role, kind, status) VALUES (?, 1, ?, ?, ?)`, [`enum${n += 1}.example.test`, role, kind, status])).toBe('accepted');
      }
      for (const v of ['app', 'ro', 'report']) expect(await refusedBy(`INSERT INTO ${M}.tenant_credentials (tenant_id, role, username, password_enc) VALUES (1, ?, 'u', 'x')`, [v])).toBe('accepted');
    } finally {
      await root.query('ROLLBACK');
    }
    expect(await count(`SELECT COUNT(*) AS n FROM ${M}.tenants`)).toBe(1);
    expect(await count(`SELECT COUNT(*) AS n FROM ${M}.tenant_hosts`)).toBe(6);
  });

  test('the host rule is ONE rule: the engine\'s CHECK pattern and the JS HOST_RE agree on every sample', async () => {
    const samples = [
      'a.example.test', 'a.b', 'x.1a', '1.2.3.example', 'a-b.c-d.example.test', 'xn--bcher-kva.example.test', 'a'.repeat(63) + '.example.test',
      'localhost', 'intranet', '127.0.0.1', '10.0.0.7', 'a.example.7', '1.2', 'a.b.123', 'A.example.test', 'a.Example.test', 'a..b', '.a.b', 'a.b.',
      '-a.b', 'a-.b', 'a.-b', 'a.b-', 'a_b.example.test', 'a b.example.test', 'a.example.test:8080', 'https://a.example.test', 'a.example.test/x', '',
      ' a.example.test', 'a.example.test ', 'a'.repeat(64) + '.example.test', 'é.example.test',
    ];
    const got = [];
    for (const h of samples) {
      const [[r]] = await root.query("SELECT regexp_like(?, ?, 'c') AS ok", [h, script.HOST_CHECK]);
      got.push([h, Number(r.ok) === 1]);
    }
    expect(got).toEqual(samples.map((h) => [h, script.HOST_RE.test(h)]));
    expect(got.filter(([, ok]) => ok).map(([h]) => h)).toEqual(samples.slice(0, 7));
    // the length: the JS rule says 253, the column says 253
    const long = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(61)].join('.');
    expect([long.length, script.HOST_RE.test(long), script.HOST_RE.test('x' + long)]).toEqual([253, true, false]);
    const [[col]] = await root.query("SELECT CHARACTER_MAXIMUM_LENGTH AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'tenant_hosts' AND COLUMN_NAME = 'hostname'", [MASTER]);
    expect(Number(col.n)).toBe(253);
  });

  test('the engine refuses a host name that is not normal form, a case-variant db_name, an upper-case slug, an unknown tenant', async () => {
    const refusedBy = async (sql) => { try { await root.query(sql); } catch (e) { return e.code; } return 'accepted'; };
    for (const bad of ['App.Example.test', 'a.example.test:8080', 'a.example.test.', 'https://a.example.test', 'a b.example.test', 'localhost', '127.0.0.1', 'a.example.7']) {
      expect(await refusedBy(`INSERT INTO \`${MASTER}\`.tenant_hosts (hostname, tenant_id, role, kind) VALUES ('${bad}', 1, 'app', 'custom')`)).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
    }
    expect(await refusedBy(`INSERT INTO \`${MASTER}\`.tenant_hosts (hostname, tenant_id, role, kind) VALUES ('FIRM.example.test', 1, 'app', 'custom')`)).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
    expect(await refusedBy(`INSERT INTO \`${MASTER}\`.tenant_hosts (hostname, tenant_id, role, kind) VALUES ('firm.example.test', 1, 'app', 'custom')`)).toBe('ER_DUP_ENTRY');
    expect(await refusedBy(`INSERT INTO \`${MASTER}\`.tenant_hosts (hostname, tenant_id, role, kind) VALUES ('nine.example.test', 9, 'app', 'custom')`)).toBe('ER_NO_REFERENCED_ROW_2');
    expect(await refusedBy(`INSERT INTO \`${MASTER}\`.tenants (id, slug, db_name, status) VALUES (2, 'acme', '${SOURCE.toUpperCase()}', 'active')`)).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
    expect(await refusedBy(`INSERT INTO \`${MASTER}\`.tenants (id, slug, db_name, status) VALUES (2, 'acme', 'yc:acme', 'active')`)).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
    // id 0: unsigned lets it in, and lib/tenant.js would refuse the WHOLE load for it (bad_id)
    expect(await refusedBy(`INSERT INTO \`${MASTER}\`.tenants (id, slug, db_name, status) VALUES (0, 'zero', 'yc_zero', 'active')`)).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
    expect(await refusedBy(`INSERT INTO \`${MASTER}\`.tenants (id, slug, db_name, status) VALUES (2, 'Acme', 'yc_acme', 'active')`)).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
    expect(await refusedBy(`INSERT INTO \`${MASTER}\`.tenants (id, slug, db_name, status) VALUES (2, 'acme', '${SOURCE}', 'active')`)).toBe('ER_DUP_ENTRY');
    expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenants`)).toBe(1);
  });

  describe('the loader on what the script wrote', () => {
    let pool, tenant, reg;

    beforeAll(async () => {
      pool = mysql.createPool({ ...server, database: MASTER, connectionLimit: 2, timezone: 'Z' });
      jest.isolateModules(() => {
        tenant = require('../lib/tenant');
        reg = require('../lib/tenantRegistry');
      });
      reg._test({ db: pool });
    });

    afterAll(async () => { if (pool) await pool.end(); });

    beforeEach(() => {
      mockAlert.mockReset();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => jest.restoreAllMocks());

    test('reads tenant 1 and its six hosts; implicit() is the same object', async () => {
      const implicit = tenant.implicit();
      expect(await reg.refresh()).toBe(true);
      expect(tenant.implicit()).toBe(implicit);
      expect(tenant.all()).toEqual([implicit]);
      expect(tenant.record(implicit)).toEqual({
        dbName: SOURCE, status: 'active', credentialRef: null, docBucket: null, uploadsBucket: null, archiveBucket: null,
        hosts: WANT_HOSTS.map(({ hostname, role, kind }) => ({ hostname, role, kind })),
      });
      expect(mockAlert).not.toHaveBeenCalled();
    });

    test('a second tenant written to the tables is added on the next load, with its id as a NUMBER', async () => {
      await root.query(`INSERT INTO \`${MASTER}\`.tenants (id, slug, db_name, status) VALUES (2, 'acme', 'yc_acme', 'provisioning')`);
      await root.query(`INSERT INTO \`${MASTER}\`.tenant_hosts (hostname, tenant_id, role, kind, status) VALUES ('acme.platform.example.test', 2, 'app', 'platform', 'active'), ('later.acme.example.test', 2, 'public', 'custom', 'pending')`);
      expect(await reg.refresh()).toBe(true);
      expect(tenant.all().map((t) => t.id)).toEqual([1]);              // provisioning: not live
      await root.query(`UPDATE \`${MASTER}\`.tenants SET status = 'active' WHERE id = 2`);
      expect(await reg.refresh()).toBe(true);
      expect(tenant.all().map((t) => t.id)).toEqual([1, 2]);
      expect(tenant.record(tenant.byId(2))).toEqual({ dbName: 'yc_acme', status: 'active', credentialRef: null, docBucket: null, uploadsBucket: null, archiveBucket: null, hosts: [{ hostname: 'acme.platform.example.test', role: 'app', kind: 'platform' }] });
    });

    test('both tables are read as of ONE moment: a tenant and its host committed between the two reads are not in that load, and are in the next', async () => {
      const [[iso]] = await root.query('SELECT @@global.transaction_isolation AS level');
      expect(iso.level).toBe('REPEATABLE-READ');                       // what the snapshot needs; the server default
      let slipped = 0;
      const between = {
        getConnection: async () => {
          const c = await pool.getConnection();
          return {
            query: async (arg) => {
              if (arg.sql === reg.TENANTS_SQL_STORAGE && !slipped) {
                slipped += 1;
                await root.query(`INSERT INTO \`${MASTER}\`.tenants (id, slug, db_name, status) VALUES (4, 'dune', 'yc_dune', 'active')`);
                await root.query(`INSERT INTO \`${MASTER}\`.tenant_hosts (hostname, tenant_id, role, kind) VALUES ('dune.platform.example.test', 4, 'app', 'platform')`);
              }
              return c.query(arg);
            },
            release: () => c.release(),
            destroy: () => c.destroy(),
          };
        },
      };
      reg._test({ db: between });
      try {
        expect(await reg.refresh()).toBe(true);
        expect(slipped).toBe(1);
        expect(tenant.all().map((t) => t.id)).toEqual([1, 2]);         // not half of tenant 4: none of it
        expect(await reg.refresh()).toBe(true);
        expect(tenant.record(tenant.byId(4))).toEqual({ dbName: 'yc_dune', status: 'active', credentialRef: null, docBucket: null, uploadsBucket: null, archiveBucket: null, hosts: [{ hostname: 'dune.platform.example.test', role: 'app', kind: 'platform' }] });
        expect(mockAlert).not.toHaveBeenCalled();
      } finally {
        reg._test({ db: pool });
        await root.query(`DELETE FROM \`${MASTER}\`.tenant_hosts WHERE tenant_id = 4`);
        await root.query(`DELETE FROM \`${MASTER}\`.tenants WHERE id = 4`);
      }
      expect(await reg.refresh()).toBe(true);
      // the pool got every connection back clean: no transaction left open on one
      const [open] = await root.query("SELECT COUNT(*) AS n FROM information_schema.INNODB_TRX t JOIN information_schema.PROCESSLIST p ON p.ID = t.trx_mysql_thread_id WHERE p.DB = ?", [MASTER]);
      expect(Number(open[0].n)).toBe(0);
      mockAlert.mockReset();
    });

    test('a bad row of ANOTHER tenant that got past the engine sets that tenant aside — the load stands; tenant 1\'s refuses the load', async () => {
      const quarantined = () => mockAlert.mock.calls.map(([, o]) => [o.kind, o.severity, o.context.code, o.context.tenant_id]);
      mockAlert.mockReset();
      await root.query(`ALTER TABLE \`${MASTER}\`.tenant_hosts ALTER CHECK chk_tenant_hosts_hostname NOT ENFORCED`);
      await root.query(`INSERT INTO \`${MASTER}\`.tenant_hosts (hostname, tenant_id, role, kind) VALUES ('Shout.Example.test', 2, 'app', 'custom')`);
      expect(await reg.refresh()).toBe(true);
      expect(tenant.all().map((t) => t.id)).toEqual([1]);              // tenant 2 is set aside, whole
      expect(tenant.record(tenant.implicit()).hosts).toHaveLength(6);
      expect(quarantined()).toEqual([['tenant_registry_tenant_quarantined', 'error', 'host_not_normal', 2]]);
      expect(JSON.stringify(mockAlert.mock.calls)).not.toMatch(/Shout/i);
      await root.query(`DELETE FROM \`${MASTER}\`.tenant_hosts WHERE tenant_id = 2 AND role = 'app' AND kind = 'custom'`);
      expect(await reg.refresh()).toBe(true);
      expect(tenant.all().map((t) => t.id)).toEqual([1, 2]);
      const rec = tenant.record(tenant.byId(2));

      // tenant 1's own host: the whole load is refused and the last good registry stays
      await root.query(`INSERT INTO \`${MASTER}\`.tenant_hosts (hostname, tenant_id, role, kind) VALUES ('localhost', 1, 'app', 'custom')`);
      mockAlert.mockReset();
      expect(await reg.refresh()).toBe(false);
      expect(mockAlert.mock.calls[0][1]).toMatchObject({ kind: 'tenant_registry_load_failed', severity: 'error', context: { code: 'TENANT_REGISTRY_REFUSED:host_not_normal', tenant_id: 1 } });
      expect(tenant.record(tenant.byId(2))).toBe(rec);
      await root.query(`DELETE FROM \`${MASTER}\`.tenant_hosts WHERE hostname = 'localhost'`);
      await root.query(`ALTER TABLE \`${MASTER}\`.tenant_hosts ALTER CHECK chk_tenant_hosts_hostname ENFORCED`);

      // a case-variant db_name and a status in another case, constraints off
      await root.query(`ALTER TABLE \`${MASTER}\`.tenants ALTER CHECK chk_tenants_db_name NOT ENFORCED`);
      await root.query(`ALTER TABLE \`${MASTER}\`.tenants ALTER CHECK chk_tenants_status NOT ENFORCED`);
      await root.query(`INSERT INTO \`${MASTER}\`.tenants (id, slug, db_name, status) VALUES (3, 'bolt', 'YC_Bolt', 'active'), (5, 'echo', 'yc_echo', 'Active')`);
      mockAlert.mockReset();
      expect(await reg.refresh()).toBe(true);
      expect(quarantined()).toEqual([['tenant_registry_tenant_quarantined', 'error', 'bad_db_name', 3], ['tenant_registry_tenant_quarantined', 'error', 'bad_status', 5]]);
      expect(tenant.all().map((t) => t.id)).toEqual([1, 2]);
      await root.query(`DELETE FROM \`${MASTER}\`.tenants WHERE id IN (3, 5)`);
      await root.query(`ALTER TABLE \`${MASTER}\`.tenants ALTER CHECK chk_tenants_db_name ENFORCED`);
      await root.query(`ALTER TABLE \`${MASTER}\`.tenants ALTER CHECK chk_tenants_status ENFORCED`);
      expect(await reg.refresh()).toBe(true);
      expect((await run()).ok).toBe(true);                             // the constraints are back as the script wrote them
    });
  });

  describe('the registry account, created from the statements the script prints', () => {
    let asAccount;
    const PASSWORD = 'scratch-only-' + 'registry';
    const NEIGHBOUR = MASTER.replace('_', 'x');          // fits `MASTER` read as a pattern
    let grantName = null;                                // the registry's name as the server's setting has it written

    beforeAll(async () => {
      await root.query(`DROP DATABASE IF EXISTS \`${NEIGHBOUR}\``);
      await root.query(`CREATE DATABASE \`${NEIGHBOUR}\``);
      await root.query(`CREATE TABLE \`${NEIGHBOUR}\`.t (i int)`);
      const naming = await script.grantNaming(root);
      const [[own]] = await root.query('SELECT @@GLOBAL.partial_revokes AS v');
      expect(naming.literal).toBe(Number(own.v) === 1);
      grantName = naming.literal ? MASTER : MASTER.replace(/_/g, '\\_');
      for (const h of ['localhost', '127.0.0.1']) {
        const stmts = script.accountStatements({ masterDb: MASTER, userName: ACCOUNT, userHost: h, literal: naming.literal });
        expect(stmts).toEqual([
          `CREATE USER '${ACCOUNT}'@'${h}' IDENTIFIED BY '<a new password — the value of MASTER_DB_PASSWORD>';`,
          `GRANT SELECT ON \`${grantName}\`.* TO '${ACCOUNT}'@'${h}';`,
        ]);
        await root.query(stmts[0].replace(/'<[^']*>'/, `'${PASSWORD}'`).replace(/;$/, ''));
        await root.query(stmts[1].replace(/;$/, ''));
      }
      asAccount = await mysql.createConnection({ host: server.host, port: server.port, user: ACCOUNT, password: PASSWORD, database: MASTER });
    });

    afterAll(async () => {
      if (asAccount) await asAccount.end();
      await root.query(`DROP DATABASE IF EXISTS \`${NEIGHBOUR}\``).catch(() => {});
    });

    const code = async (sql) => { try { await asAccount.query(sql); } catch (e) { return e.code; } return 'ok'; };

    test('a run prints those statements for this server, and says which way it read the name', async () => {
      const said = [];
      const r = await script.run(root, { masterDb: MASTER, sourceDb: SOURCE, slug: '4lsg', platformZone: ZONE, userName: ACCOUNT, userHost: '127.0.0.1', log: (l) => said.push(String(l)) });
      expect(r.ok).toBe(true);
      const at = said.indexOf('\nThe registry account (run as root, once; this script does not):');
      expect(said.slice(at + 1, at + 4)).toEqual([
        `  CREATE USER '${ACCOUNT}'@'127.0.0.1' IDENTIFIED BY '<a new password — the value of MASTER_DB_PASSWORD>';`,
        `  GRANT SELECT ON \`${grantName}\`.* TO '${ACCOUNT}'@'127.0.0.1';`,
        `  note: ${(await script.grantNaming(root)).text}`,
      ]);
      expect(said[at + 3]).toMatch(grantName === MASTER ? /partial_revokes = 1: .* printed as it is/ : /partial_revokes = 0: .* printed with a backslash before it/);
    });

    test('the schema whose name fits the registry\'s read as a pattern stays closed', async () => {
      expect(NEIGHBOUR).not.toBe(MASTER);
      expect(await code(`SELECT * FROM \`${NEIGHBOUR}\`.t`)).toBe('ER_TABLEACCESS_DENIED_ERROR');
      expect(await code(`USE \`${NEIGHBOUR}\``)).toBe('ER_DBACCESS_DENIED_ERROR');
    });

    test('it reads the four tables', async () => {
      for (const t of ['tenants', 'tenant_hosts', 'tenant_credentials', 'tenant_migrations']) expect(await code(`SELECT * FROM \`${MASTER}\`.\`${t}\` LIMIT 1`)).toBe('ok');
      const [rows] = await asAccount.query({ sql: 'SELECT id, slug, db_name, status, credential_ref FROM tenants', timeout: 5000 });
      expect(rows.map((r) => r.id)).toEqual([1, 2]);
    });

    test('and nothing else: no write, no other schema, no DDL', async () => {
      expect(await code(`INSERT INTO \`${MASTER}\`.tenants (id, slug, db_name, status) VALUES (9, 'nine', 'yc_nine', 'active')`)).toBe('ER_TABLEACCESS_DENIED_ERROR');
      expect(await code(`UPDATE \`${MASTER}\`.tenants SET status = 'suspended' WHERE id = 1`)).toBe('ER_TABLEACCESS_DENIED_ERROR');
      expect(await code(`DELETE FROM \`${MASTER}\`.tenant_hosts`)).toBe('ER_TABLEACCESS_DENIED_ERROR');
      expect(await code(`SELECT * FROM \`${SOURCE}\`.\`hosts\``)).toBe('ER_TABLEACCESS_DENIED_ERROR');
      expect(await code(`CREATE TABLE \`${MASTER}\`.x (id int)`)).toBe('ER_TABLEACCESS_DENIED_ERROR');
      expect(await code(`USE \`${SOURCE}\``)).toBe('ER_DBACCESS_DENIED_ERROR');
      const [dbs] = await asAccount.query('SHOW DATABASES');
      expect(dbs.map((d) => d.Database).filter((d) => !['information_schema', 'performance_schema'].includes(d))).toEqual([MASTER]);
      const [grants] = await asAccount.query('SHOW GRANTS');
      expect(grants.map((g) => Object.values(g)[0]).sort()).toEqual([
        `GRANT SELECT ON \`${grantName}\`.* TO \`${ACCOUNT}\`@\`127.0.0.1\``, `GRANT USAGE ON *.* TO \`${ACCOUNT}\`@\`127.0.0.1\``,
      ]);
    });
  });
});

// twin: db-free — runs with no URL; it builds no connection
describe('the migration record is the record of what was applied that day', () => {
  const crypto = require('crypto');
  // sha256 of ref/migrations/2026-12-22_yc_master_create.sql as it was filed: a dated record is not a template
  // (ref/README.md), so a later column is a later record (2026-12-28_yc_master_doc_bucket.sql, pinned to its
  // script in tests/tenantDocBucket.rules.test.js), a later table is a later record
  // (2026-12-29_yc_master_tenant_migrations.sql, pinned in tests/tenantMigrate.rules.test.js) and this file does not change.
  const FILED_SHA = '4422e19081eb035dce0b908c5a74e4fce93bb92a209b6e90aeeb953396de5d81';

  test('ref/migrations/2026-12-22_yc_master_create.sql is the file that was filed, to the byte; the script\'s DDL is that record plus the three bucket columns and the one table added since and the COMMENT of tenants.id replaced since, and no host name', () => {
    const { ddl, DOC_BUCKET, STORAGE_BUCKETS, TENANT_ID_COMMENT } = require('../scripts/ycMasterCreate');
    const renumber = require('../scripts/ycMasterRenumber');
    const sql = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-22_yc_master_create.sql'), 'utf8');
    expect(crypto.createHash('sha256').update(sql).digest('hex')).toBe(FILED_SHA);
    expect(sql).not.toContain(DOC_BUCKET.column);
    const statements = ddl('`yc_master`');
    expect(statements.map(([t]) => t)).toEqual(['tenants', 'tenant_hosts', 'tenant_credentials', 'tenant_migrations']);
    // the two tables not changed since are still the record's, statement for statement; the fourth is not in it
    for (const [, create] of statements.slice(1, 3)) expect(sql).toContain(create + ';');
    expect(sql).not.toContain('tenant_migrations');
    // `tenants`: today's statement less the three bucket columns, their keys and their CHECKs IS the statement the record
    // holds (doc_bucket: 2026-12-28_yc_master_doc_bucket.sql; the other two and the CHECK that the three differ:
    // 2026-12-30_yc_master_storage_buckets.sql, pinned to its script in tests/tenantStorageBuckets.rules.test.js)
    const lines = statements[0][1].split('\n');
    const since = [DOC_BUCKET.column, ...STORAGE_BUCKETS.columns.map((c) => c.column)];
    const added = lines.filter((l) => since.some((c) => l.includes('`' + c + '`')));
    for (const c of since) expect(sql).not.toContain(c);
    expect(added.map((l) => l.trim().split(' ').slice(0, 3).join(' '))).toEqual([
      '`doc_bucket` varchar(63) DEFAULT', '`uploads_bucket` varchar(222) DEFAULT', '`archive_bucket` varchar(222) DEFAULT',
      'UNIQUE KEY `uq_tenants_doc_bucket`', 'UNIQUE KEY `uq_tenants_uploads_bucket`', 'UNIQUE KEY `uq_tenants_archive_bucket`',
      'CONSTRAINT `chk_tenants_doc_bucket` CHECK', 'CONSTRAINT `chk_tenants_uploads_bucket` CHECK', 'CONSTRAINT `chk_tenants_archive_bucket` CHECK', 'CONSTRAINT `chk_tenants_buckets_distinct` CHECK',
    ]);
    // `tenants.id`: its COMMENT was replaced by scripts/ycMasterRenumber.js (R0) — a later record, which holds that
    // script's one DDL statement; the record of the day holds the words it replaced
    const FILED_ID_COMMENT = require('../scripts/ycMasterCreate').TENANT_ID_COMMENT_BEFORE;
    const idLine = `  \`id\` int unsigned NOT NULL COMMENT '${TENANT_ID_COMMENT}',`;
    expect(lines.filter((l) => l === idLine)).toHaveLength(1);
    expect(FILED_ID_COMMENT).toContain(renumber.OLD_COMMENT_MARK);
    expect(TENANT_ID_COMMENT).not.toContain(renumber.OLD_COMMENT_MARK);
    const later = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-29_yc_master_tenant_id_comment.sql'), 'utf8');
    expect(later).toContain(renumber.commentSql('`yc_master`') + ';');
    expect(later.split('\n').filter((l) => l !== '' && !l.startsWith('--')).join('\n')).toBe(renumber.commentSql('`yc_master`') + ';');
    const then = lines.filter((l) => !added.includes(l)).map((l) => (l === idLine ? l.replace(TENANT_ID_COMMENT, FILED_ID_COMMENT) : l)).join('\n').replace("'c')),\n) ENGINE", "'c'))\n) ENGINE");
    expect(sql).toContain(then + ';');
    // the script's limit on db_name is lib/tenant.js's
    expect(statements[0][1]).toContain("regexp_like(`db_name`, '^[a-z0-9_]{1,32}$', 'c')");
    expect((sql.match(/^CREATE TABLE /gm) || [])).toHaveLength(3);
    expect(sql).not.toMatch(/INSERT INTO/i);
    expect((sql.match(/CONSTRAINT `chk_[a-z_]+` CHECK \(regexp_like\(`[a-z_]+`, '[^']+', 'c'\)\)/g) || [])).toHaveLength(8);
    expect(sql).toContain('CONSTRAINT `chk_tenants_id` CHECK (`id` >= 1),');
    expect(sql.match(/REFERENCES \S+/g)).toEqual(['REFERENCES `yc_master`.`tenants`', 'REFERENCES `yc_master`.`tenants`']);
  });
});

// twin: db-free — runs with no URL; it builds no connection
describe('the script\'s rules are lib/tenant.js\'s and lib/publicHosts.js\'s — three copies, pinned against each other', () => {
  const script = require('../scripts/ycMasterCreate');
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const tenantSrc = read('lib/tenant.js');
  const listOf = (name) => JSON.parse(tenantSrc.match(new RegExp(`^const ${name} = Object\\.freeze\\((\\[[^\\]]*\\])\\);`, 'm'))[1].replace(/'/g, '"'));

  test('the host rule: script HOST_RE = lib/tenant.js HOST_RE to the character, and the CHECK pattern is that rule spelt for the engine', () => {
    const inTenant = tenantSrc.match(/^const HOST_RE = (\/.*\/);$/m)[1];
    expect(String(script.HOST_RE)).toBe(inTenant);
    // engine spelling: no length look-ahead (the column is varchar(253)), plain groups, [.] for an escaped dot
    const forEngine = script.HOST_RE.source.replace('(?=.{1,253}$)', '').replace(/\(\?:/g, '(').replace(/\\\./g, '[.]');
    expect(script.HOST_CHECK).toBe(forEngine);
    expect(script.HOST_CHECK).not.toMatch(/['\\]/);                    // nothing a SQL string literal would change
    expect(script.SHAPE.tenant_hosts.checks.chk_tenant_hosts_hostname).toEqual(['hostname', script.HOST_CHECK]);
    expect(script.ddl('`m`')[1][1]).toContain(`CHECK (regexp_like(\`hostname\`, '${script.HOST_CHECK}', 'c'))`);
    expect(script.ddl('`m`')[1][1]).toContain('`hostname` varchar(253) NOT NULL');
  });

  test('the enumerations in the CHECKs are lib/tenant.js\'s lists, in its order', () => {
    const pattern = (table, name) => script.SHAPE[table].checks[name][1];
    expect(pattern('tenants', 'chk_tenants_status')).toBe(`^(${listOf('STATUSES').join('|')})$`);
    expect(pattern('tenant_hosts', 'chk_tenant_hosts_role')).toBe(`^(${listOf('HOST_ROLES').join('|')})$`);
    expect(pattern('tenant_hosts', 'chk_tenant_hosts_kind')).toBe(`^(${listOf('HOST_KINDS').join('|')})$`);
    expect(pattern('tenant_hosts', 'chk_tenant_hosts_status')).toBe(`^(${listOf('HOST_STATUSES').join('|')})$`);
    expect(pattern('tenant_credentials', 'chk_tenant_credentials_role')).toBe('^(app|ro|report)$');
    // every CHECK the DDL carries is one SHAPE knows, with that pattern and the case-sensitive flag
    for (const [table, create] of script.ddl('`m`')) {
      const inDdl = [...create.matchAll(/CONSTRAINT `(chk_[a-z0-9_]+)` CHECK \(regexp_like\(`([a-z0-9_]+)`, '([^']+)', 'c'\)\)/g)].map((m) => [m[1], [m[2], m[3]]]);
      expect(Object.fromEntries(inDdl)).toEqual(script.SHAPE[table].checks);
      // the two CHECKs that are not a pattern: tenants.id >= 1, and a row's three bucket names differ — spelt in SHAPE as the engine hands them back
      const exprs = script.SHAPE[table].exprs || {};
      expect(exprs).toEqual(table === 'tenants' ? { chk_tenants_id: '(`id`>=1)', chk_tenants_buckets_distinct: '((`doc_bucket`<>`uploads_bucket`)and(`doc_bucket`<>`archive_bucket`)and(`uploads_bucket`<>`archive_bucket`))' } : {});
      if (table === 'tenants') for (const [name, expr] of Object.entries(exprs)) expect(create.replace(/\s+/g, '')).toContain('CONSTRAINT`' + name + '`CHECK' + expr);
      expect((create.match(/ CHECK \(/g) || [])).toHaveLength(inDdl.length + Object.keys(exprs).length);
    }
  });

  test('the source rows: lib/publicHosts.js\'s own SELECT_SQL and normalize(), and its role rule', () => {
    const src = read('scripts/ycMasterCreate.js');
    expect(src).toContain("const { SELECT_SQL, normalize } = require('../lib/publicHosts');");
    expect(src).toContain('const [liveRows] = await conn.query(SELECT_SQL.replace(FROM, ` FROM ${q(sourceDb)}.\\`hosts\\` `));');
    expect(src).toContain('const hostname = normalize(r.hostname);');
    const roleRule = 'String(r.role).toLowerCase().trimEnd()';
    expect(src).toContain(`const role = ${roleRule};`);
    expect(read('lib/publicHosts.js')).toContain(`return ${roleRule};`);
    expect(require('../lib/publicHosts').SELECT_SQL.split(' FROM hosts ')).toHaveLength(2);
  });

  test('a bad MASTER_DB_USER is a NO-GO before anything is read: no statement reaches the connection', async () => {
    const conn = { query: jest.fn(async () => { throw new Error('nothing may be read'); }) };
    const lines = [];
    const r = await script.run(conn, { apply: true, masterDb: 'yc_master', sourceDb: 'yc_one', platformZone: 'platform.example.test', userName: "x'; DROP", log: (l) => lines.push(String(l)) });
    expect(r).toEqual({ ok: false, applied: 0, pending: 0 });
    expect(conn.query).not.toHaveBeenCalled();
    expect(lines.filter((l) => /GO — /.test(l)).map((l) => l.trim())).toEqual([expect.stringMatching(/^NO-GO — 1 problem\(s\) above; nothing was changed/)]);
    expect(lines.join('\n')).toMatch(/MASTER_DB_USER must be 1-32 characters/);
  });
});
