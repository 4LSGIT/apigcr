// tests/tenantMigrate.rules.test.js
//
// The per-tenant migration runner without a database (tenancy PC1):
// services/platform/migrateTenants.js and the `migrate` / `migrations` verbs
// and the migrations section of `status` in scripts/tenants.js. The connection
// is a stand-in that answers the statements the code sends and THROWS on any
// other; the children are either a stand-in spawn (what a child is started
// with, a child that never ends) or REAL child processes of the fixtures in
// tests/fixtures/tenMigrate/scripts (none of those opens a connection).
// The same runner against a real engine, with a real migration:
// tests/tenantMigrate.mysql.test.js.
//
//   npx jest tests/tenantMigrate.rules.test.js
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const childProcess = require('child_process');

const M = require('../services/platform/migrateTenants');
const cli = require('../scripts/tenants');
const master = require('../scripts/ycMasterCreate');
const ledgerScript = require('../scripts/ycMasterMigrationsLedger');

const REPO = path.join(__dirname, '..');
const ROOT = path.join(__dirname, 'fixtures', 'tenMigrate');
const REG = 'reg_x';
const TENANTS = [
  { id: 3, slug: 'birch', db_name: 'firm_b', status: 'suspended' },
  { id: 1, slug: 'one', db_name: 'firm_one', status: 'active' },
  { id: 4, slug: 'elm', db_name: 'firm_e', status: 'provisioning' },
  { id: 2, slug: 'acme', db_name: 'firm_a', status: 'active' },
];
const sha = (rel) => crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex');

// A stand-in for the ONE admin connection. `ledger`: is the table there. `insert`: called for a ledger INSERT.
function fakeConn({ tenants = TENANTS, ledger = true, ledgerRows = [], lock = 1, insert = null, failOn = null } = {}) {
  const sent = [];
  const written = [];
  return {
    sent, written,
    query: async (arg) => {
      const sql = String(arg.sql).replace(/\s+/g, ' ').trim();
      const values = arg.values || [];
      if (typeof arg.timeout !== 'number') throw new Error(`a statement without a time limit: ${sql}`);
      sent.push(sql);
      if (failOn && failOn.test(sql)) throw Object.assign(new Error('refused by the stand-in'), { code: 'ER_STAND_IN' });
      if (/^SELECT schema_name AS s FROM information_schema\.schemata /.test(sql)) return [[{ s: values[0] }]];
      if (sql === `SELECT id, slug, db_name, status FROM \`${REG}\`.\`tenants\` ORDER BY id`) return [tenants.map((t) => ({ ...t }))];
      if (sql === 'SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ? AND table_name = ?') {
        expect(values).toEqual([REG, 'tenant_migrations']);
        return [[{ n: ledger ? 1 : 0 }]];
      }
      if (sql === 'SELECT GET_LOCK(?, 0) AS got') return [[{ got: lock }]];
      if (sql === 'SELECT RELEASE_LOCK(?)') return [[{}]];
      if (sql === 'SET SESSION lock_wait_timeout = 5') return [[]];
      if (/^INSERT INTO `reg_x`\.`tenant_migrations` \(tenant_id, script, script_sha256, args, outcome, exit_code, last_line, started_at, finished_at\) VALUES \(\?, \?, \?, \?, \?, \?, \?, \?, \?\)$/.test(sql)) {
        if (insert) insert(values);
        written.push(values);
        return [{ affectedRows: 1 }];
      }
      if (/^SELECT script, outcome, finished_at FROM `reg_x`\.`tenant_migrations` WHERE tenant_id = \? ORDER BY id DESC LIMIT \?$/.test(sql)) {
        return [ledgerRows.filter((r) => r.tenant_id === values[0]).sort((a, b) => b.id - a.id).slice(0, values[1])];
      }
      if (/^SELECT id, tenant_id, script, script_sha256, outcome, finished_at FROM `reg_x`\.`tenant_migrations`( WHERE script = \?)? ORDER BY id$/.test(sql)) {
        return [ledgerRows.filter((r) => values.length === 0 || r.script === values[0])];
      }
      throw new Error(`the stand-in does not know: ${sql}`);
    },
  };
}

// A stand-in for child_process.spawn: `script(call)` says how each child ends — { code, out: [lines], err: [lines] },
// or { hang: true } for one that ends only when it is killed.
function fakeSpawn(script) {
  const calls = [];
  const spawn = (file, argv, opts) => {
    const call = { file, argv, opts, env: opts.env, killed: [] };
    calls.push(call);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const plan = script(call, calls.length - 1) || { code: 0 };
    child.kill = (signal) => {
      call.killed.push(signal);
      if (plan.hang && (!plan.deaf || signal === 'SIGKILL')) setImmediate(() => child.emit('close', null, signal));
    };
    if (plan.error) setImmediate(() => child.emit('error', Object.assign(new Error('spawn failed'), { code: plan.error })));
    else if (!plan.hang) {
      setImmediate(() => {
        for (const l of plan.out || []) child.stdout.emit('data', `${l}\n`);
        for (const l of plan.err || []) child.stderr.emit('data', `${l}\n`);
        child.emit('close', plan.code === undefined ? 0 : plan.code, null);
      });
    }
    return child;
  };
  return { spawn, calls };
}

const ENV = Object.freeze({ database: 'firm_one', host: 'db.example.test', user: 'app_account', password: 'app-pw', OTHER: 'kept' });
let tick = 0;
const now = () => new Date(Date.UTC(2026, 11, 29, 10, 0, tick++));

// The command line, as a person runs it. → { ok, last, text, lines, conn, calls }
async function run(argv, { conn = fakeConn(), spawn = fakeSpawn(() => ({ code: 0, out: ['GO — fine.'] })), env = ENV, root = ROOT, graceMs = 20, signals = null } = {}) {
  const lines = [];
  tick = 0;
  const r = await cli.main([...argv.slice(0, argv.includes('--') ? argv.indexOf('--') : argv.length), '--master', REG, ...(argv.includes('--') ? argv.slice(argv.indexOf('--')) : [])],
    { conn, log: (l) => lines.push(String(l)), env, spawn: spawn.spawn, root, now, graceMs, ...(signals ? { signals } : {}), readStdin: async () => { throw new Error('stdin must not be read'); } });
  const verdicts = lines.filter((l) => /^\n(GO|NO-GO) — /.test(l));
  expect(verdicts).toHaveLength(1);
  expect(lines[lines.length - 1]).toBe(verdicts[0]);
  expect(r.ok).toBe(/^\nGO — /.test(verdicts[0]));
  return { ok: r.ok, last: verdicts[0].trim(), text: lines.join('\n'), lines, conn, calls: spawn.calls };
}
const BASE = 'node scripts/tenants.js';
const TAIL = ` --master ${REG}`;
const writes = (conn) => conn.sent.filter((s) => !/^(SELECT|SET SESSION)\b/.test(s));

describe('the command line: what comes after a bare -- is handed on, unread', () => {
  test('parseArgs cuts at the first --; options before it are the runner\'s', () => {
    expect(cli.parseArgs(['migrate', 'x.js', '--only', 'acme', '--apply', '--', '--force', '--only', 'z', '--'])).toEqual({
      verb: 'migrate', positional: ['x.js'], flags: { '--only': ['acme'], '--apply': [true] }, passthrough: ['--force', '--only', 'z', '--'],
    });
    expect(cli.parseArgs(['migrate', 'x.js'])).toEqual({ verb: 'migrate', positional: ['x.js'], flags: {} });
    expect(cli.parseArgs(['migrate', 'x.js', '--'])).toEqual({ verb: 'migrate', positional: ['x.js'], flags: {}, passthrough: [] });
    expect(cli.parseArgs(['migrations', '--script', 'scripts/x.js']).flags).toEqual({ '--script': ['scripts/x.js'] });
  });
  test('no other verb takes a --, and an unknown option before it is still refused', () => {
    for (const verb of cli.VERBS.filter((v) => v !== 'migrate')) expect([verb, cli.parseArgs([verb, 'acme', '--', 'x']).error]).toEqual([verb, `${verb} takes nothing after --`]);
    expect(cli.parseArgs(['migrate', 'x.js', '--force']).error).toMatch(/^unknown option --force/);
    expect(cli.VERBS).toEqual(expect.arrayContaining(['migrate', 'migrations']));
  });
  test('migrate takes exactly one script; migrations takes none', async () => {
    const spawn = fakeSpawn(() => ({ code: 0 }));
    expect((await run(['migrate'], { spawn })).last).toBe('NO-GO — migrate takes one script (scripts/<name>.js); options come before the --. Nothing was run.');
    expect((await run(['migrate', 'echoEnv.js', 'hang.js'], { spawn })).last).toMatch(/^NO-GO — migrate takes one script/);
    expect((await run(['migrations', 'acme'], { spawn })).last).toMatch(/^NO-GO — migrations takes no tenant/);
    expect(spawn.calls).toHaveLength(0);
  });
});

describe('which script may be run', () => {
  test('a path: scripts/<name>.js, ./scripts/<name>.js or the bare name — one file directly in scripts/', () => {
    expect(M.scriptPath('scripts/addColumn.js')).toEqual({ rel: 'scripts/addColumn.js' });
    expect(M.scriptPath('./scripts/addColumn.js')).toEqual({ rel: 'scripts/addColumn.js' });
    expect(M.scriptPath('addColumn.js')).toEqual({ rel: 'scripts/addColumn.js' });
    const refused = ['', null, undefined, 7, 'scripts/../server.js', '../server.js', 'scripts/sub/x.js', '/etc/x.js', `${REPO}/scripts/tenants.js`, 'lib/x.js', 'scripts/x.sh', 'scripts/x', 'x.mjs',
      'scripts\\x.js', 'scripts/x y.js', 'scripts/x.js ', 'scripts/.js', 'scripts//x.js', 'scripts/x.js/', `scripts/${'a'.repeat(181)}.js`];
    for (const bad of refused) expect([bad, typeof M.scriptPath(bad).problem]).toEqual([bad, 'string']);
    expect(M.scriptPath('scripts/sub/x.js').problem).toBe('the script must be one .js file directly in scripts/ (scripts/<name>.js or <name>.js; no other directory, no ..)');
  });

  test('the path rule is the ledger\'s CHECK, spelt for the engine', () => {
    // the engine's pattern as a SQL string literal spells it: it ends on \z (the end of the value), which is what
    // JavaScript's `$` means without the m flag
    expect(master.MIGRATIONS.scriptCheck).toBe('^scripts/[A-Za-z0-9._-]{1,180}[.]js\\\\z');
    expect(M.SCRIPT_RE.source).toBe('^scripts\\/[A-Za-z0-9._-]{1,180}\\.js$');
    const asJs = new RegExp(`${master.MIGRATIONS.scriptCheck.slice(0, -'\\\\z'.length)}$`);
    for (const s of ['scripts/a.js', 'scripts/a-b_c.9.js', 'scripts/sub/a.js', 'scripts/a.jsx', 'Scripts/a.js', 'scripts/.js', `scripts/${'a'.repeat(180)}.js`, `scripts/${'a'.repeat(181)}.js`, 'scripts/a.js\n']) {
      expect([s, asJs.test(s) && !/\n/.test(s)]).toEqual([s, M.SCRIPT_RE.test(s)]);
    }
  });

  test('the scripts that take their own registry or tenant arguments are refused by name — one list', () => {
    expect(M.DENIED_SCRIPTS.map(String)).toEqual(['/^ycMaster.*\\.js$/i', '/^tenants\\.js$/i', '/^roGrantsProvision\\.js$/i', '/^reportGrantUserProvision\\.js$/i', '/^frontDoor.*\\.js$/i', '/^dump-schema\\.js$/i', '/^updateRoutes\\.js$/i']);
    expect(Object.isFrozen(M.DENIED_SCRIPTS)).toBe(true);
    const denied = ['ycMasterCreate.js', 'ycMasterDocBucket.js', 'ycMasterProvisioningLedger.js', 'ycMasterMigrationsLedger.js', 'tenants.js', 'roGrantsProvision.js', 'reportGrantUserProvision.js', 'frontDoor.js', 'frontDoorAccountProvision.js', 'dump-schema.js', 'updateRoutes.js'];
    for (const name of denied) {
      expect(fs.existsSync(path.join(REPO, 'scripts', name))).toBe(true);
      for (const arg of [name, `scripts/${name}`]) {
        expect(M.resolveScript(arg, { root: REPO })).toEqual({ problem: `scripts/${name} is not run through migrate: it takes its own registry or tenant arguments — run it directly` });
      }
    }
    // a name that only resembles one is not refused by the list
    for (const name of ['tenantsX.js', 'myYcMaster.js', 'roGrantsProvision2.js']) expect(M.scriptPath(name)).toEqual({ rel: `scripts/${name}` });
  });

  test('every script of this repository that the list refuses is one, and no other file of scripts/ is named like them', () => {
    const all = fs.readdirSync(path.join(REPO, 'scripts')).filter((f) => f.endsWith('.js'));
    const refused = all.filter((f) => M.DENIED_SCRIPTS.some((re) => re.test(f))).sort();
    expect(refused).toEqual(['dump-schema.js', 'frontDoor.js', 'frontDoorAccountProvision.js', 'reportGrantUserProvision.js', 'roGrantsProvision.js', 'tenants.js', 'updateRoutes.js', 'ycMasterCreate.js', 'ycMasterDocBucket.js', 'ycMasterMigrationsLedger.js', 'ycMasterProvisioningLedger.js', 'ycMasterRenumber.js', 'ycMasterStorageBuckets.js']);
  });

  test('letter case: a refused script is refused under every spelling, and an ordinary one runs only under the name its directory gives it', () => {
    // on a file system that ignores case (macOS) each of these opens the real file
    const refusal = (name) => ({ problem: `scripts/${name} is not run through migrate: it takes its own registry or tenant arguments — run it directly` });
    for (const name of ['YCMASTERCREATE.js', 'ycmastercreate.js', 'YcMasterCreate.js', 'Tenants.js', 'TENANTS.js', 'FRONTDOOR.js', 'rograntsprovision.js', 'DUMP-SCHEMA.js', 'updateroutes.js', 'UpdateRoutes.js']) {
      expect([name, M.resolveScript(name, { root: REPO })]).toEqual([name, refusal(name)]);
      expect([name, M.scriptPath(`scripts/${name}`)]).toEqual([name, refusal(name)]);
    }
    for (const name of ['ADDCOLUMN.js', 'addcolumn.js', 'AddColumn.js', 'echoenv.js']) {
      expect([name, M.resolveScript(name, { root: ROOT })]).toEqual([name, { problem: `scripts/${name} is not how the file is named in scripts/ (letter case counts)` }]);
    }
    expect(M.resolveScript('addColumn.js', { root: ROOT }).rel).toBe('scripts/addColumn.js');
    // a root with no scripts/ at all
    expect(M.resolveScript('addColumn.js', { root: path.join(ROOT, 'scripts') })).toEqual({ problem: 'scripts/ cannot be read (ENOENT)' });
  });

  test('letter case at the command line: nothing is started, nothing is read', async () => {
    const spawn = fakeSpawn(() => ({ code: 0 }));
    for (const apply of [[], ['--apply']]) {
      expect((await run(['migrate', 'ECHOENV.js', ...apply], { spawn })).last).toBe('NO-GO — scripts/ECHOENV.js is not how the file is named in scripts/ (letter case counts). Nothing was run.');
      expect((await run(['migrate', 'scripts/YCMASTERCREATE.js', ...apply], { spawn })).last).toBe('NO-GO — scripts/YCMASTERCREATE.js is not run through migrate: it takes its own registry or tenant arguments — run it directly. Nothing was run.');
    }
    expect(spawn.calls).toHaveLength(0);
  });

  test('the file: it exists, is a plain file, is read once with its sha256', () => {
    const r = M.resolveScript('addColumn.js', { root: ROOT });
    expect(r).toEqual({ rel: 'scripts/addColumn.js', abs: path.join(ROOT, 'scripts', 'addColumn.js'), source: fs.readFileSync(path.join(ROOT, 'scripts', 'addColumn.js'), 'utf8'), sha256: sha('scripts/addColumn.js') });
    expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(M.resolveScript('notThere.js', { root: ROOT })).toEqual({ problem: 'scripts/notThere.js does not exist' });
  });

  test('a link is not a file: the script itself, or scripts/ leaving the tree', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ten-migrate-rules-'));
    try {
      const a = path.join(tmp, 'a');
      const b = path.join(tmp, 'b');
      fs.mkdirSync(path.join(a, 'scripts'), { recursive: true });
      fs.mkdirSync(path.join(b, 'elsewhere'), { recursive: true });
      fs.writeFileSync(path.join(b, 'elsewhere', 'real.js'), 'process.env.database;\n');
      fs.writeFileSync(path.join(a, 'scripts', 'plain.js'), 'process.env.database;\n');
      fs.symlinkSync(path.join(b, 'elsewhere', 'real.js'), path.join(a, 'scripts', 'linked.js'));
      fs.mkdirSync(path.join(a, 'scripts', 'dir.js'));
      expect(M.resolveScript('plain.js', { root: a }).rel).toBe('scripts/plain.js');
      expect(M.resolveScript('linked.js', { root: a })).toEqual({ problem: 'scripts/linked.js is a link, not a file' });
      expect(M.resolveScript('dir.js', { root: a })).toEqual({ problem: 'scripts/dir.js is not a file' });
      // a root whose scripts/ is itself a link out of it
      const c = path.join(tmp, 'c');
      fs.mkdirSync(c);
      fs.symlinkSync(path.join(b, 'elsewhere'), path.join(c, 'scripts'));
      expect(M.resolveScript('real.js', { root: c })).toEqual({ problem: 'scripts/real.js is reached through a link that leaves scripts/' });
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

describe('the source checks: fail closed', () => {
  test('takesSchemaFromEnv: the script reads env database, or handles --database', () => {
    for (const yes of ['database: process.env.database,', "const d = process.env['database'];", 'process.env["database"]', "if (a === '--database') x();", 'const at = argv.indexOf("--database");']) {
      expect([yes, M.takesSchemaFromEnv(yes)]).toEqual([yes, true]);
    }
    for (const no of ['', "database: 'firm_one'", 'process.env.databases', 'process.env.DATABASE', 'process.env.database_url', 'env.database', 'const { host, user, database } = process.env;', "['host', 'user', 'password', 'database']", 'a --database option, in prose only']) {
      expect([no, M.takesSchemaFromEnv(no)]).toEqual([no, false]);
    }
  });
  test('readsPortFromEnv: port or admin_port', () => {
    for (const yes of ['Number(process.env.port)', 'process.env.admin_port ? 1 : 2', "process.env['port']"]) expect([yes, M.readsPortFromEnv(yes)]).toEqual([yes, true]);
    for (const no of ['', 'port: 3306', 'process.env.ports', 'process.env.PORT', 'process.env.proxy_port']) expect([no, M.readsPortFromEnv(no)]).toEqual([no, false]);
  });

  test('hasApplyMode: the source names the option as a string, in either quote style', () => {
    for (const yes of ["process.argv.includes('--apply')", 'const APPLY = argv.indexOf("--apply") >= 0;', "if (a === '--apply') apply = true;", 'flags[`--apply`]']) expect([yes, M.hasApplyMode(yes)]).toEqual([yes, true]);
    for (const no of ['', '// run with --apply to write', "'--apply-all'", "'--applied'", "'apply'", '"--apply\'', "includes('--APPLY')", "'--dry-run'"]) expect([no, M.hasApplyMode(no)]).toEqual([no, false]);
  });

  test('a script with no --apply mode is refused, CHECK or apply, and never started: a CHECK of it would write on every tenant', async () => {
    const spawn = fakeSpawn(() => ({ code: 0 }));
    for (const apply of [[], ['--apply']]) {
      const o = await run(['migrate', 'noApply.js', ...apply], { spawn, env: { ...ENV, admin_port: '3399' } });
      expect(o.last).toBe('NO-GO — scripts/noApply.js has no --apply mode (its source never names the option), so it is not read-only without it: a CHECK of it would do on every tenant whatever the script does. Nothing was run.');
      expect(o.conn.sent).toEqual(['SELECT schema_name AS s FROM information_schema.schemata WHERE schema_name IN (?, ?)']);
    }
    expect(spawn.calls).toHaveLength(0);
    // the two real scripts the reviewer named: one writes on every run, one has no mode at all
    for (const name of ['encrypt-smtp-passwords.js']) {
      const src = fs.readFileSync(path.join(REPO, 'scripts', name), 'utf8');
      expect([name, M.takesSchemaFromEnv(src), M.hasApplyMode(src)]).toEqual([name, true, false]);
    }
  });

  test('a script that does not take its schema from the environment is refused, and never started', async () => {
    const spawn = fakeSpawn(() => ({ code: 0 }));
    for (const apply of [[], ['--apply']]) {
      const o = await run(['migrate', 'ignoresSchema.js', ...apply], { spawn });
      expect(o.last).toBe("NO-GO — scripts/ignoresSchema.js does not take its schema from the environment (it names neither process.env.database nor a --database option), so it would run on tenant 1's schema whatever tenant it is started for. Nothing was run.");
      expect(o.conn.sent).toEqual(['SELECT schema_name AS s FROM information_schema.schemata WHERE schema_name IN (?, ?)']);   // the verb's own first read; the runner sent nothing
    }
    expect(spawn.calls).toHaveLength(0);
  });

  test('a run on a port that is not the default refuses a script that does not read its port', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ten-migrate-rules-'));
    try {
      fs.mkdirSync(path.join(tmp, 'scripts'));
      fs.writeFileSync(path.join(tmp, 'scripts', 'noPort.js'), "process.env.database; process.argv.includes('--apply');\n");
      const spawn = fakeSpawn(() => ({ code: 0 }));
      const o = await run(['migrate', 'noPort.js'], { spawn, root: tmp, env: { ...ENV, admin_port: '3399' } });
      expect(o.last).toBe('NO-GO — this run talks to the server on port 3399, and scripts/noPort.js does not read its port from the environment: it would dial port 3306 — another server. Nothing was run.');
      expect(spawn.calls).toHaveLength(0);
      // on the default port the same script runs
      expect((await run(['migrate', 'noPort.js'], { spawn, root: tmp })).ok).toBe(true);
      expect((await run(['migrate', 'noPort.js'], { spawn, root: tmp, env: { ...ENV, admin_port: '3306' } })).ok).toBe(true);
      expect(spawn.calls).toHaveLength(6);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  test('env port without admin_port: the registry and the script would be two servers — refused', async () => {
    const spawn = fakeSpawn(() => ({ code: 0 }));
    const o = await run(['migrate', 'echoEnv.js'], { spawn, env: { ...ENV, port: '3399' } });
    expect(o.last).toBe('NO-GO — this shell has port=3399 and no admin_port: the registry is read on port 3306 and a script would dial 3399 — set admin_port (or unset port) so that both are one server. Nothing was run.');
    expect(spawn.calls).toHaveLength(0);
    expect(M.portOf({ port: '3306' })).toEqual({ port: 3306, problem: null });
    expect(M.portOf({ port: '3399', admin_port: '3400' })).toEqual({ port: 3400, problem: null });
    expect(M.portOf({})).toEqual({ port: 3306, problem: null });
  });

  test('every script of scripts/ that opens a connection and is not refused by name passes the schema check today', () => {
    const dir = path.join(REPO, 'scripts');
    const failing = fs.readdirSync(dir).filter((f) => f.endsWith('.js') && !M.DENIED_SCRIPTS.some((re) => re.test(f)))
      .filter((f) => { const s = fs.readFileSync(path.join(dir, f), 'utf8'); return /createConnection|createPool/.test(s) && !M.takesSchemaFromEnv(s); });
    expect(failing).toEqual([]);
  });
});

describe('test database addresses never reach a child', () => {
  // every environment variable a script of scripts/ reads whose NAME says URL or URI
  // the app's own address; the name of a secret ON the front door's Worker (scripts/frontDoor.js, never an
  // environment variable here); the read-only API's address
  const NOT_A_DATABASE = ['APP_URL', 'ORIGIN_URL', 'YC_RO_URL'];
  const urlNames = () => {
    const dir = path.join(REPO, 'scripts');
    const names = new Set();
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const m of src.matchAll(/process\.env\.([A-Za-z0-9_]+)|process\.env\[\s*['"`]([A-Za-z0-9_]+)['"`]\s*\]/g)) names.add(m[1] || m[2]);
      // a name held in a constant and read as process.env[NAME]
      for (const m of src.matchAll(/['"`]([A-Z][A-Z0-9_]*(?:URL|URI)[A-Z0-9_]*)['"`]/g)) names.add(m[1]);
    }
    return [...names].filter((n) => /UR[LI]/i.test(n)).sort();
  };

  test('the sweep: every URL-named variable a script reads is covered by DB_URL_ENV, or is listed here as not a database\'s', () => {
    const names = urlNames();
    expect(names.length).toBeGreaterThanOrEqual(25);
    for (const must of ['BRANDS_TEST_DB_URL', 'FOLLOWUPS_TEST_DB_URL', 'YV_TEST_DB_URL', 'YC_TEST_MYSQL_URL_SUPPORT', 'YV_S1_TEST_URL', 'APPT_LENGTH_DB_URL', 'HOSTS_S5E_TEST_DB_URL']) expect(names).toContain(must);
    expect(names.filter((n) => !M.DB_URL_ENV.test(n))).toEqual(NOT_A_DATABASE);
  });

  test('the pattern: what it takes and what it leaves', () => {
    for (const yes of ['BRANDS_TEST_DB_URL', 'YC_TEST_MYSQL_URL', 'YC_TEST_MYSQL_URL_SUPPORT', 'YC_TEN_MIGRATE_MYSQL_URL', 'YC_MASTER_MYSQL_URL', 'YV_S1_TEST_URL', 'DATABASE_URL', 'DB_URL', 'MYSQL_URL', 'X_DB_URI', 'brands_test_db_url', 'TEST_URL']) {
      expect([yes, M.DB_URL_ENV.test(yes)]).toEqual([yes, true]);
    }
    for (const no of ['APP_URL', 'YC_RO_URL', 'database', 'host', 'port', 'admin_port', 'CURL_HOME', 'DBURL', 'LATEST_URL', 'MASTER_DATABASE', 'DB_URLS']) expect([no, M.DB_URL_ENV.test(no)]).toEqual([no, false]);
  });

  test('childEnv leaves each of them out; the runner says how many and which — names, never a value; the parent is not touched', async () => {
    const urls = { BRANDS_TEST_DB_URL: 'mysql://someone:a-secret-value@db.example.test:3399/other_test', YC_TEST_MYSQL_URL_SUPPORT: 'mysql://x@db.example.test:3399/third_test', YV_S1_TEST_URL: '' };
    const env = Object.freeze({ ...ENV, ...urls, APP_URL: 'https://app.example.test' });
    expect(M.testUrlNames(env)).toEqual(['BRANDS_TEST_DB_URL', 'YC_TEST_MYSQL_URL_SUPPORT', 'YV_S1_TEST_URL']);
    expect(M.childEnv(env, 'firm_a')).toEqual({ ...ENV, APP_URL: 'https://app.example.test', database: 'firm_a' });
    for (const apply of [[], ['--apply']]) {
      const o = await run(['migrate', 'echoEnv.js', ...apply], { env });
      expect(o.calls).toHaveLength(3);
      for (const c of o.calls) expect(c.env).toEqual({ ...ENV, APP_URL: 'https://app.example.test', database: c.env.database });
      expect(o.lines.filter((l) => /not handed to any child/.test(l))).toEqual(["  not handed to any child (3 variable(s) of this shell named like a test database's address — a script would connect there, not to the tenant's schema): BRANDS_TEST_DB_URL, YC_TEST_MYSQL_URL_SUPPORT, YV_S1_TEST_URL"]);
      expect(o.text).not.toContain('a-secret-value');
      expect(o.text).not.toContain('other_test');
    }
    expect(env.BRANDS_TEST_DB_URL).toBe(urls.BRANDS_TEST_DB_URL);
    // none set: no such line
    expect((await run(['migrate', 'echoEnv.js'])).text).not.toContain('not handed to any child');
  });
});

describe('a script that loads app modules: said before every tenant but tenant 1', () => {
  test('usesAppModules: a require of ../lib/ or ../services/', () => {
    for (const yes of ["require('../lib/firmTime')", 'require("../services/x/y")', 'const { a } = require( `../lib/a` );']) expect([yes, M.usesAppModules(yes)]).toEqual([yes, true]);
    for (const no of ['', "require('./ensure-sql-proxy')", "require('mysql2/promise')", "require('../startup/db')", "'../lib/x' in prose", "require('./lib/x')"]) expect([no, M.usesAppModules(no)]).toEqual([no, false]);
  });
  test('the WARNING stands before the child of every tenant that is not tenant 1, and is not a refusal', async () => {
    for (const apply of [[], ['--apply']]) {
      const o = await run(['migrate', 'appModules.js', ...apply]);
      expect(o.ok).toBe(true);
      expect(o.calls.map((c) => c.env.database)).toEqual(['firm_one', 'firm_a', 'firm_b']);
      const warn = (t) => `  ! WARNING: scripts/appModules.js loads app modules (../lib/ or ../services/). Its statements go to ${t}'s schema, but any value it derives from the environment or from those modules (the app's address, the firm's time zone, an encryption key, a bucket) is TENANT 1's — read the script first`;
      expect(o.lines.filter((l) => /WARNING/.test(l))).toEqual([warn('tenant 2 (acme)'), warn('tenant 3 (birch)')]);
      expect(o.text).toContain(`\ntenant 2 (acme) → schema firm_a\n${warn('tenant 2 (acme)')}\n[acme] GO — fine.`);
      expect(o.text).toContain('\ntenant 1 (one) → schema firm_one\n[one] GO — fine.');
    }
    // tenant 1 alone: none; a plain script: none
    expect((await run(['migrate', 'appModules.js', '--only', 'one'])).text).not.toContain('WARNING');
    expect((await run(['migrate', 'echoEnv.js'])).text).not.toContain('WARNING');
  });
});

describe('who is run, and in what order', () => {
  const slugs = (list) => list.map((t) => t.slug);
  test('canary order: by id, tenant 1 first, whatever order the rows come in; active and suspended are walked', () => {
    const p = M.plan(TENANTS);
    expect(slugs(p.selected)).toEqual(['one', 'acme', 'birch']);
    expect(p.selected[0]).toEqual({ id: 1, slug: 'one', db_name: 'firm_one', status: 'active' });
    expect(p.skipped).toEqual([{ target: { id: 4, slug: 'elm', db_name: 'firm_e', status: 'provisioning' }, why: 'is provisioning' }]);
    expect(p.problem).toBeNull();
    expect(slugs(M.plan([...TENANTS].reverse()).selected)).toEqual(['one', 'acme', 'birch']);
    expect(slugs(M.plan(TENANTS.map((t) => ({ ...t, id: String(t.id) }))).selected)).toEqual(['one', 'acme', 'birch']);      // ids as text sort as numbers
    expect(slugs(M.plan([...TENANTS, { id: 10, slug: 'ten', db_name: 'firm_t', status: 'active' }].map((t) => ({ ...t, id: String(t.id) }))).selected)).toEqual(['one', 'acme', 'birch', 'ten']);
    expect(M.WALKED).toEqual(['active', 'suspended']);
  });
  test('a status this code does not know is skipped and said, never walked', () => {
    const p = M.plan([...TENANTS, { id: 5, slug: 'odd', db_name: 'firm_o', status: 'archived' }]);
    expect(slugs(p.selected)).toEqual(['one', 'acme', 'birch']);
    expect(p.skipped.map((s) => `${s.target.slug} ${s.why}`)).toEqual(['elm is provisioning', 'odd is archived']);
  });
  test('--only: that tenant alone; --from: it and the ones after it', () => {
    expect(slugs(M.plan(TENANTS, { only: 'acme' }).selected)).toEqual(['acme']);
    expect(slugs(M.plan(TENANTS, { only: 'one' }).selected)).toEqual(['one']);
    const f = M.plan(TENANTS, { from: 'acme' });
    expect([slugs(f.selected), slugs(f.before)]).toEqual([['acme', 'birch'], ['one']]);
    expect(slugs(M.plan(TENANTS, { from: 'one' }).selected)).toEqual(['one', 'acme', 'birch']);
    expect(slugs(M.plan(TENANTS, { from: 'birch' }).selected)).toEqual(['birch']);
  });
  test('what cannot be planned', () => {
    expect(M.plan(TENANTS, { only: 'nobody' })).toMatchObject({ selected: [], problem: 'no tenant with the slug "nobody" on the registry' });
    expect(M.plan(TENANTS, { from: 'no body' })).toMatchObject({ selected: [], problem: 'no tenant with the slug "(not shown)" on the registry' });
    expect(M.plan(TENANTS, { only: 'elm' })).toMatchObject({ selected: [], problem: 'tenant 4 (elm) is provisioning: only an active or suspended tenant is migrated' });
    expect(M.plan(TENANTS, { from: 'elm' })).toMatchObject({ selected: [], problem: 'tenant 4 (elm) is provisioning: only an active or suspended tenant is migrated' });
    expect(M.plan(TENANTS, { only: 'acme', from: 'one' })).toMatchObject({ selected: [], problem: '--only and --from cannot be given together' });
    expect(M.plan([TENANTS[2]])).toMatchObject({ selected: [], problem: 'the registry has no active or suspended tenant' });
  });
  test('the request: the time limit, and the arguments the runner owns', () => {
    expect(M.judgeRequest({})).toEqual({ timeoutS: 600, args: [], problem: null });
    expect(M.judgeRequest({ timeout: '45', args: ['--note', 'x'] })).toEqual({ timeoutS: 45, args: ['--note', 'x'], problem: null });
    for (const bad of ['0', '-1', '1.5', 'ten', '', '86401', '1e3']) expect([bad, M.judgeRequest({ timeout: bad }).problem]).toEqual([bad, '--timeout is a number of seconds, 1 to 86400']);
    expect(M.OWNED_ARGS).toEqual(['--apply', '--database']);
    for (const owned of ['--apply', '--database', '--database=x', '--apply=1']) expect([owned, M.judgeRequest({ args: ['a', owned] }).problem]).toEqual([owned, expect.stringMatching(/^--(apply|database) cannot be handed on to the script after -- : the runner decides it/)]);
    expect(M.judgeRequest({ args: ['--applying', 'database'] }).problem).toBeNull();
    expect(M.judgeRequest({ args: ['x'.repeat(496)] }).problem).toBeNull();                                         // ["…"] is 500 characters
    expect(M.judgeRequest({ args: ['x'.repeat(497)] }).problem).toBe('the arguments handed on to the script are longer than the ledger records (500 characters as JSON)');
  });
});

describe('what a child is started with', () => {
  test('childEnv: database names the tenant\'s schema; the admin login goes under the names an ordinary script reads; the parent is not touched', () => {
    const parent = Object.freeze({ ...ENV, admin_user: 'root', admin_password: 'root-pw', admin_host: '10.0.0.9', admin_port: '3399' });
    const before = JSON.stringify(parent);
    const child = M.childEnv(parent, 'firm_a');
    expect(child).toEqual({ database: 'firm_a', host: '10.0.0.9', port: '3399', user: 'root', password: 'root-pw', OTHER: 'kept', admin_user: 'root', admin_password: 'root-pw', admin_host: '10.0.0.9', admin_port: '3399' });
    expect(child).not.toBe(parent);
    expect(JSON.stringify(parent)).toBe(before);
  });
  test('childEnv without admin_*: the .env login as it is, and only database changes', () => {
    expect(M.childEnv(ENV, 'firm_b')).toEqual({ ...ENV, database: 'firm_b' });
    // each admin value stands for itself, as scripts/tenants.js reads its own connection: an empty admin password IS a password
    expect(M.childEnv({ ...ENV, admin_user: 'root' }, 'x')).toMatchObject({ user: 'root', password: 'app-pw', host: 'db.example.test' });
    expect(M.childEnv({ ...ENV, admin_password: '' }, 'x')).toMatchObject({ user: 'app_account', password: '' });
    expect(M.childEnv({ ...ENV, admin_port: 3399 }, 'x').port).toBe('3399');
    expect('port' in M.childEnv(ENV, 'x')).toBe(false);
  });
  test('childArgv: the script, --apply when asked, then what was handed on', () => {
    expect(M.childArgv('/r/scripts/x.js', { apply: false, args: [] })).toEqual(['/r/scripts/x.js']);
    expect(M.childArgv('/r/scripts/x.js', { apply: true, args: ['--note', 'a b'] })).toEqual(['/r/scripts/x.js', '--apply', '--note', 'a b']);
    expect(M.childArgv('/r/scripts/x.js', { apply: false, args: ['--note'] })).toEqual(['/r/scripts/x.js', '--note']);
  });

  test('the runner starts one child per tenant, in order, each with its own schema, the node binary, the repository as cwd and no stdin', async () => {
    const env = { ...ENV, admin_user: 'root', admin_password: 'root-pw', admin_host: '10.0.0.9' };
    const frozen = JSON.stringify(env);
    const spawn = fakeSpawn(() => ({ code: 0, out: ['GO — fine.'] }));
    const o = await run(['migrate', 'scripts/echoEnv.js', '--', '--note', 'x'], { spawn, env });
    expect(o.calls.map((c) => c.env.database)).toEqual(['firm_one', 'firm_a', 'firm_b']);
    for (const c of o.calls) {
      expect(c.file).toBe(process.execPath);
      expect(c.argv).toEqual([path.join(ROOT, 'scripts', 'echoEnv.js'), '--note', 'x']);
      expect(c.opts.cwd).toBe(ROOT);
      expect(c.opts.stdio).toEqual(['ignore', 'pipe', 'pipe']);
      expect(c.env).toEqual({ ...env, database: c.env.database, user: 'root', password: 'root-pw', host: '10.0.0.9' });
      expect(c.env).not.toBe(env);
    }
    expect(JSON.stringify(env)).toBe(frozen);
    expect(o.text).toContain('\ntenant 1 (one) → schema firm_one\n[one] GO — fine.\n  ✓ tenant 1 (one): scripts/echoEnv.js exited 0');
    expect(o.text).toContain('\ntenant 3 (birch) → schema firm_b\n[birch] GO — fine.');
    expect(o.text).toContain('  skipped: tenant 4 (elm) is provisioning — not migrated');
    expect(o.lines[0]).toBe(`migrate — CHECK (each script in its read-only mode); scripts/echoEnv.js (sha256 ${sha('scripts/echoEnv.js').slice(0, 12)}…); registry schema ${REG}; time limit 600 s per tenant`);
    expect(o.last).toBe(`GO — scripts/echoEnv.js checked on 3 tenant(s): one, acme, birch. Nothing was recorded. Next: ${BASE} migrate scripts/echoEnv.js --apply${TAIL} -- --note x`);
  });

  test('--apply reaches the child as its first argument, before what was handed on', async () => {
    const o = await run(['migrate', 'echoEnv.js', '--apply', '--', '--note', 'x']);
    for (const c of o.calls) expect(c.argv).toEqual([path.join(ROOT, 'scripts', 'echoEnv.js'), '--apply', '--note', 'x']);
    expect(o.calls).toHaveLength(3);
  });

  test('the registry\'s tenant 1 is not the schema this shell names: nothing is run', async () => {
    const spawn = fakeSpawn(() => ({ code: 0 }));
    const o = await run(['migrate', 'echoEnv.js', '--apply'], { spawn, env: { ...ENV, database: 'another_firm' } });
    expect(o.last).toBe(`NO-GO — tenant 1's schema on the registry ${REG} is not the one this shell's environment names in \`database\`: this is not the server, or not the checkout, the registry was made for — or the environment-wired tenant no longer holds id 1 and this shell lacks IMPLICIT_TENANT_ID. Nothing was run.`);
    expect(o.text).not.toContain('firm_one');
    expect(spawn.calls).toHaveLength(0);
    expect(writes(o.conn)).toEqual([]);
  });

  test('an argument the runner owns, a bad time limit, --only with --from, an unknown tenant: refused before anything is started', async () => {
    const spawn = fakeSpawn(() => ({ code: 0 }));
    expect((await run(['migrate', 'echoEnv.js', '--', '--apply'], { spawn })).last).toMatch(/^NO-GO — --apply cannot be handed on to the script after -- : the runner decides it .*\. Nothing was run\.$/);
    expect((await run(['migrate', 'echoEnv.js', '--', '--database', 'firm_b'], { spawn })).last).toMatch(/^NO-GO — --database cannot be handed on/);
    expect((await run(['migrate', 'echoEnv.js', '--timeout', '0'], { spawn })).last).toBe('NO-GO — --timeout is a number of seconds, 1 to 86400. Nothing was run.');
    expect((await run(['migrate', 'echoEnv.js', '--only', 'acme', '--from', 'one'], { spawn })).last).toBe('NO-GO — --only and --from cannot be given together. Nothing was run.');
    expect((await run(['migrate', 'echoEnv.js', '--only', 'nobody'], { spawn })).last).toBe('NO-GO — no tenant with the slug "nobody" on the registry. Nothing was run.');
    expect((await run(['migrate', 'echoEnv.js', '--only', 'elm', '--apply'], { spawn })).last).toBe('NO-GO — tenant 4 (elm) is provisioning: only an active or suspended tenant is migrated. Nothing was run.');
    expect((await run(['migrate', 'notThere.js'], { spawn })).last).toBe('NO-GO — scripts/notThere.js does not exist. Nothing was run.');
    expect(spawn.calls).toHaveLength(0);
  });
});

describe('CHECK shows every tenant; an apply stops at the first that does not end well', () => {
  const failSecond = () => fakeSpawn((call) => (call.env.database === 'firm_a' ? { code: 3, out: ['NO-GO — refused.'], err: ['why'] } : { code: 0, out: ['GO — fine.'] }));

  test('CHECK: a failing tenant does not stop the others; the verdict is NO-GO; nothing is written', async () => {
    const o = await run(['migrate', 'echoEnv.js'], { spawn: failSecond() });
    expect(o.calls.map((c) => c.env.database)).toEqual(['firm_one', 'firm_a', 'firm_b']);
    expect(o.text).toContain('[acme] NO-GO — refused.\n[acme] why\n  ✗ tenant 2 (acme): scripts/echoEnv.js exited 3');
    expect(o.last).toBe(`NO-GO — scripts/echoEnv.js CHECK failed on 1 of 3 tenant(s): acme (exited 3); passed: one, birch. Read the lines above, fix it, then: ${BASE} migrate scripts/echoEnv.js${TAIL}`);
    expect(writes(o.conn)).toEqual([]);
    expect(o.conn.sent.some((s) => /GET_LOCK|information_schema\.tables/.test(s))).toBe(false);       // a CHECK takes no lock and does not ask for the ledger
  });

  test('CHECK, all pass: GO, and the next command is the apply with the same selection', async () => {
    const o = await run(['migrate', 'echoEnv.js', '--from', 'acme', '--timeout', '30']);
    expect(o.calls.map((c) => c.env.database)).toEqual(['firm_a', 'firm_b']);
    expect(o.text).toContain('  not in this run (before --from): one');
    expect(o.last).toBe(`GO — scripts/echoEnv.js checked on 2 tenant(s): acme, birch. Nothing was recorded. Next: ${BASE} migrate scripts/echoEnv.js --from acme --apply --timeout 30${TAIL}`);
    expect(writes(o.conn)).toEqual([]);
  });

  test('--apply: stops at the first failure, says who ran and who did not, and names the command that resumes there', async () => {
    const o = await run(['migrate', 'echoEnv.js', '--apply', '--', '--note', 'x'], { spawn: failSecond() });
    expect(o.calls.map((c) => c.env.database)).toEqual(['firm_one', 'firm_a']);
    expect(o.last).toBe(`NO-GO — scripts/echoEnv.js exited 3 on tenant 2 (acme) (recorded). Ran before it: one. Not run: birch. Read the lines above, fix it, then resume: ${BASE} migrate scripts/echoEnv.js --from acme --apply${TAIL} -- --note x`);
    // one ledger row per tenant that was run, the failed one included; none for the tenant that was not
    expect(o.conn.written).toEqual([
      [1, 'scripts/echoEnv.js', sha('scripts/echoEnv.js'), '["--note","x"]', 'applied', 0, 'GO — fine.', '2026-12-29 10:00:00', '2026-12-29 10:00:01'],
      [2, 'scripts/echoEnv.js', sha('scripts/echoEnv.js'), '["--note","x"]', 'failed', 3, 'NO-GO — refused.', '2026-12-29 10:00:02', '2026-12-29 10:00:03'],
    ]);
  });

  test('--apply, all pass: one row each, in order, under the registry lock, lock_wait_timeout set before the first write; GO names the report', async () => {
    const o = await run(['migrate', 'echoEnv.js', '--apply']);
    expect(o.conn.written.map((v) => [v[0], v[4], v[3]])).toEqual([[1, 'applied', null], [2, 'applied', null], [3, 'applied', null]]);
    const sent = o.conn.sent;
    const firstInsert = sent.findIndex((s) => /^INSERT/.test(s));
    expect(sent.indexOf('SELECT GET_LOCK(?, 0) AS got')).toBeLessThan(firstInsert);
    expect(sent.indexOf('SET SESSION lock_wait_timeout = 5')).toBeLessThan(firstInsert);
    expect(sent[sent.length - 1]).toBe('SELECT RELEASE_LOCK(?)');
    expect(sent.filter((s) => /information_schema\.tables/.test(s))).toHaveLength(1);                   // the ledger is asked for once, at the start
    expect(o.last).toBe(`GO — scripts/echoEnv.js applied on 3 tenant(s): one, acme, birch. Next: ${BASE} migrations --script scripts/echoEnv.js${TAIL}`);
  });

  test('--apply --only resumes with --only; an argument that is not plain is not echoed', async () => {
    const o = await run(['migrate', 'echoEnv.js', '--only', 'acme', '--apply', '--', 'a b'], { spawn: failSecond() });
    expect(o.calls.map((c) => c.env.database)).toEqual(['firm_a']);
    expect(o.calls[0].argv.slice(1)).toEqual(['--apply', 'a b']);
    expect(o.last).toBe(`NO-GO — scripts/echoEnv.js exited 3 on tenant 2 (acme) (recorded). Ran before it: none. Not run: none. Read the lines above, fix it, then resume: ${BASE} migrate scripts/echoEnv.js --only acme --apply${TAIL} -- <the same arguments>`);
  });

  test('another run holds the registry lock: nothing is started', async () => {
    const spawn = fakeSpawn(() => ({ code: 0 }));
    const o = await run(['migrate', 'echoEnv.js', '--apply'], { spawn, conn: fakeConn({ lock: 0 }) });
    expect(o.last).toBe('NO-GO — another run holds the provisioning lock of this registry — wait for it, then run again. Nothing was run.');
    expect(spawn.calls).toHaveLength(0);
    expect(writes(o.conn)).toEqual([]);
  });

  test('a child that cannot be started is a failure of that tenant', async () => {
    const o = await run(['migrate', 'echoEnv.js', '--apply'], { spawn: fakeSpawn(() => ({ error: 'ENOENT' })) });
    expect(o.calls).toHaveLength(1);
    expect(o.last).toMatch(/^NO-GO — scripts\/echoEnv\.js could not be started \(ENOENT\) on tenant 1 \(one\) \(recorded\)\. Ran before it: none\. Not run: acme, birch\./);
    expect(o.conn.written).toEqual([[1, 'scripts/echoEnv.js', sha('scripts/echoEnv.js'), null, 'failed', null, null, '2026-12-29 10:00:00', '2026-12-29 10:00:01']]);
  });
});

describe('the ledger: written by an apply only, and never what stops a migration', () => {
  test('a CHECK writes nothing, whatever the children do', async () => {
    for (const code of [0, 1]) {
      const o = await run(['migrate', 'echoEnv.js'], { spawn: fakeSpawn(() => ({ code })) });
      expect(o.conn.written).toEqual([]);
      expect(writes(o.conn)).toEqual([]);
      expect(o.text).not.toContain('WARNING');
    }
  });

  test('no ledger table: an apply still runs every tenant, says ONE warning naming the script that adds it, and writes nothing', async () => {
    const o = await run(['migrate', 'echoEnv.js', '--apply'], { conn: fakeConn({ ledger: false }) });
    expect(o.calls.map((c) => c.env.database)).toEqual(['firm_one', 'firm_a', 'firm_b']);
    expect(o.lines.filter((l) => /WARNING/.test(l))).toEqual([`  ! WARNING: the registry ${REG} has no tenant_migrations table — NOTHING of this run is recorded. Add it with: node scripts/ycMasterMigrationsLedger.js --database ${REG}`]);
    expect(writes(o.conn)).toEqual([]);
    expect(o.last).toBe(`GO — scripts/echoEnv.js applied on 3 tenant(s): one, acme, birch — NOT recorded (no ledger table). Next: node scripts/ycMasterMigrationsLedger.js --database ${REG}`);
    // and a failure there stops the same way, without the word "recorded"
    const f = await run(['migrate', 'echoEnv.js', '--apply'], { conn: fakeConn({ ledger: false }), spawn: fakeSpawn((c) => ({ code: c.env.database === 'firm_a' ? 1 : 0 })) });
    expect(f.last).toBe(`NO-GO — scripts/echoEnv.js exited 1 on tenant 2 (acme). Ran before it: one. Not run: birch. Read the lines above, fix it, then resume: ${BASE} migrate scripts/echoEnv.js --from acme --apply${TAIL}`);
  });

  test('a ledger write that fails: the run stops, and the verdict says the migration DID run and its record is missing', async () => {
    const conn = fakeConn({ insert: (values) => { if (values[0] === 2) throw Object.assign(new Error('Lock wait timeout exceeded; try restarting transaction'), { code: 'ER_LOCK_WAIT_TIMEOUT' }); } });
    const o = await run(['migrate', 'echoEnv.js', '--apply'], { conn });
    expect(o.calls.map((c) => c.env.database)).toEqual(['firm_one', 'firm_a']);
    expect(o.text).toContain('  ✗ tenant 2 (acme): the ledger row was NOT written (ER_LOCK_WAIT_TIMEOUT)');
    expect(o.last).toBe(`NO-GO — scripts/echoEnv.js DID run on tenant 2 (acme) — it exited 0 — and its ledger row is MISSING (the write failed: ER_LOCK_WAIT_TIMEOUT). Ran before it: one. Not run: birch. Run it again from that tenant to record it (a script with nothing left to do says so): ${BASE} migrate scripts/echoEnv.js --from acme --apply${TAIL}`);
    expect(o.text).not.toContain('Lock wait timeout exceeded');                                          // an error's code, never its text
    expect(conn.written.map((v) => v[0])).toEqual([1]);
  });

  test('last_line: the last non-empty stdout line, cut to 500 characters; stderr is not it', async () => {
    const long = `GO — ${'é'.repeat(600)}`;
    const o = await run(['migrate', 'echoEnv.js', '--only', 'one', '--apply'], { spawn: fakeSpawn(() => ({ code: 0, out: ['first', long, '', '   '], err: ['a stderr line, later'] })) });
    expect(o.conn.written[0][6]).toBe(long.slice(0, 500));
    expect(Array.from(o.conn.written[0][6])).toHaveLength(500);
  });
});

describe('the time limit', () => {
  test('a child that does not end is sent SIGTERM at the limit: timeout, NO-GO, recorded with no exit code, the next tenant not run', async () => {
    const spawn = fakeSpawn((call) => (call.env.database === 'firm_a' ? { hang: true } : { code: 0 }));
    const t0 = Date.now();
    const o = await run(['migrate', 'echoEnv.js', '--apply', '--timeout', '1'], { spawn });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(spawn.calls[1].killed).toEqual(['SIGTERM']);
    expect(o.calls).toHaveLength(2);
    expect(o.text).toContain('  ✗ tenant 2 (acme): scripts/echoEnv.js was stopped at the time limit (1 s)');
    expect(o.last).toBe(`NO-GO — scripts/echoEnv.js was stopped at the time limit on tenant 2 (acme) (recorded). Ran before it: one. Not run: birch. Read the lines above, fix it, then resume: ${BASE} migrate scripts/echoEnv.js --from acme --apply --timeout 1${TAIL}`);
    expect(o.conn.written[1].slice(0, 7)).toEqual([2, 'scripts/echoEnv.js', sha('scripts/echoEnv.js'), null, 'timeout', null, null]);
  });

  test('a child that ignores SIGTERM is sent SIGKILL after the grace period', async () => {
    const spawn = fakeSpawn(() => ({ hang: true, deaf: true }));
    const o = await run(['migrate', 'echoEnv.js', '--only', 'one', '--timeout', '1'], { spawn, graceMs: 30 });
    expect(spawn.calls[0].killed).toEqual(['SIGTERM', 'SIGKILL']);
    expect(o.last).toMatch(/^NO-GO — scripts\/echoEnv\.js CHECK failed on 1 of 1 tenant\(s\): one \(was stopped at the time limit\); passed: none\./);
  });

  test('a child that cannot be reaped at all is not waited for', async () => {
    const calls = [];
    const spawn = () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = (s) => calls.push(s); return c; };
    const r = await M.runChild(spawn, 'node', ['x'], { cwd: ROOT, env: {}, timeoutMs: 20, graceMs: 20, onLine: () => {} });
    expect(calls).toEqual(['SIGTERM', 'SIGKILL']);
    expect(r).toEqual({ code: null, signal: 'SIGKILL', error: null, timedOut: true, interrupted: null, lastLine: null });
  });
});

describe('a signal to the runner while it walks', () => {
  const INTERRUPTED = 'interrupted: the runner received SIGTERM and stopped the script';
  // children: tenant 1 ends well; acme hangs, and `during(signals)` runs once it is live
  const hangSecond = (signals, during, { deaf = false } = {}) => fakeSpawn((call) => {
    if (call.env.database !== 'firm_a') return { code: 0, out: ['GO — fine.'] };
    setImmediate(() => during(signals));
    return { hang: true, deaf };
  });
  const noHandlers = (signals) => M.SIGNALS.map((s) => signals.listenerCount(s));

  test('the signals it answers', () => {
    expect(M.SIGNALS).toEqual(['SIGINT', 'SIGTERM', 'SIGHUP']);
    expect(Object.isFrozen(M.SIGNALS)).toBe(true);
  });

  test('--apply: the live child is sent SIGTERM, its row is written as failed and says interrupted, the lock is released, NO-GO names the resume command', async () => {
    const signals = new EventEmitter();
    let whileLive = null;
    const spawn = hangSecond(signals, (s) => { whileLive = noHandlers(s); s.emit('SIGTERM'); s.emit('SIGTERM'); s.emit('SIGINT'); });
    const t0 = Date.now();
    const o = await run(['migrate', 'echoEnv.js', '--apply', '--', '--note', 'x'], { spawn, signals, graceMs: 2000 });
    expect(Date.now() - t0).toBeLessThan(1500);                                                           // it did not wait for a limit or a grace period
    expect(whileLive).toEqual([1, 1, 1]);
    expect(spawn.calls).toHaveLength(2);
    expect(spawn.calls[1].killed).toEqual(['SIGTERM']);                                                   // once: a second signal changes nothing
    expect(o.conn.written.map((v) => [v[0], v[4], v[5], v[6]])).toEqual([[1, 'applied', 0, 'GO — fine.'], [2, 'failed', null, INTERRUPTED]]);
    expect(o.conn.sent[o.conn.sent.length - 1]).toBe('SELECT RELEASE_LOCK(?)');
    expect(o.lines.filter((l) => /received — stopping/.test(l))).toEqual(['\n  ! SIGTERM received — stopping the running script; no further tenant is started']);
    expect(o.text).toContain('  ✗ tenant 2 (acme): scripts/echoEnv.js was stopped because the runner received SIGTERM');
    expect(o.last).toBe(`NO-GO — the runner received SIGTERM while scripts/echoEnv.js ran on tenant 2 (acme): the script was stopped (recorded as failed); a statement it had already sent may still finish on the server. Ran before it: one. Not run: birch. Resume: ${BASE} migrate scripts/echoEnv.js --from acme --apply${TAIL} -- --note x`);
    expect(noHandlers(signals)).toEqual([0, 0, 0]);                                                       // the handlers are for the walk only
  });

  test('a child that ignores the SIGTERM is sent SIGKILL after the grace period; SIGHUP and SIGINT are answered alike', async () => {
    for (const sig of ['SIGHUP', 'SIGINT']) {
      const signals = new EventEmitter();
      const spawn = hangSecond(signals, (s) => s.emit(sig), { deaf: true });
      const o = await run(['migrate', 'echoEnv.js', '--apply', '--timeout', '30'], { spawn, signals, graceMs: 30 });
      expect(spawn.calls[1].killed).toEqual(['SIGTERM', 'SIGKILL']);
      expect(o.conn.written.map((v) => [v[0], v[4], v[6]])).toEqual([[1, 'applied', 'GO — fine.'], [2, 'failed', `interrupted: the runner received ${sig} and stopped the script`]]);
      expect(o.last).toMatch(new RegExp(`^NO-GO — the runner received ${sig} while scripts/echoEnv\\.js ran on tenant 2 \\(acme\\): the script was stopped \\(recorded as failed\\);.* Resume: ${BASE} migrate scripts/echoEnv\\.js --from acme --apply --timeout 30${TAIL}$`));
      expect(noHandlers(signals)).toEqual([0, 0, 0]);
    }
  });

  test('a CHECK is stopped too — it does not go on to the next tenant — writes nothing, and resumes as a CHECK; --only resumes with --only', async () => {
    const signals = new EventEmitter();
    const spawn = hangSecond(signals, (s) => s.emit('SIGINT'));
    const o = await run(['migrate', 'echoEnv.js'], { spawn, signals });
    expect(spawn.calls).toHaveLength(2);
    expect(writes(o.conn)).toEqual([]);
    expect(o.last).toBe(`NO-GO — the runner received SIGINT while scripts/echoEnv.js ran on tenant 2 (acme): the script was stopped; a statement it had already sent may still finish on the server. Ran before it: one. Not run: birch. Resume: ${BASE} migrate scripts/echoEnv.js --from acme${TAIL}`);
    const only = await run(['migrate', 'echoEnv.js', '--only', 'acme', '--apply'], { spawn: hangSecond(signals, (s) => s.emit('SIGTERM')), signals });
    expect(only.last).toMatch(new RegExp(`Ran before it: none\\. Not run: none\\. Resume: ${BASE} migrate scripts/echoEnv\\.js --only acme --apply${TAIL}$`));
    expect(noHandlers(signals)).toEqual([0, 0, 0]);
  });

  test('no ledger table, and a ledger write that fails: the verdict says which', async () => {
    const signals = new EventEmitter();
    const bare = await run(['migrate', 'echoEnv.js', '--apply'], { spawn: hangSecond(signals, (s) => s.emit('SIGTERM')), signals, conn: fakeConn({ ledger: false }) });
    expect(bare.last).toContain('the script was stopped (not recorded: no ledger table); a statement');
    expect(writes(bare.conn)).toEqual([]);
    const conn = fakeConn({ insert: (values) => { if (values[0] === 2) throw Object.assign(new Error('gone'), { code: 'ER_STAND_IN' }); } });
    const lost = await run(['migrate', 'echoEnv.js', '--apply'], { spawn: hangSecond(signals, (s) => s.emit('SIGTERM')), signals, conn });
    expect(lost.last).toContain('the script was stopped and its ledger row is MISSING (the write failed: ER_STAND_IN); a statement');
    expect(conn.sent[conn.sent.length - 1]).toBe('SELECT RELEASE_LOCK(?)');
  });

  test('a signal that finds no child running: the tenant that was running ends as it ended, and no further one is started', async () => {
    const signals = new EventEmitter();
    // sent while the first child is being started: that child is not yet live for the runner, and ends well
    const spawn = fakeSpawn((call, i) => { if (i === 0) signals.emit('SIGTERM'); return { code: 0, out: ['GO — fine.'] }; });
    const o = await run(['migrate', 'echoEnv.js', '--apply'], { spawn, signals });
    expect(spawn.calls).toHaveLength(1);
    expect(spawn.calls[0].killed).toEqual([]);
    expect(o.conn.written.map((v) => [v[0], v[4]])).toEqual([[1, 'applied']]);
    expect(o.last).toBe(`NO-GO — the runner received SIGTERM between tenants, while it ran scripts/echoEnv.js. Ran before it: one. Not run: acme, birch. Resume: ${BASE} migrate scripts/echoEnv.js --from acme --apply${TAIL}`);
    expect(noHandlers(signals)).toEqual([0, 0, 0]);
  });

  test('without a stand-in the handlers go on this process, and are gone when the run is — also when it ends on a refusal or throws', async () => {
    const before = M.SIGNALS.map((s) => process.listenerCount(s));
    let during = null;
    await run(['migrate', 'echoEnv.js', '--apply'], { spawn: fakeSpawn(() => { during = M.SIGNALS.map((s) => process.listenerCount(s)); return { code: 0 }; }) });
    expect(during).toEqual(before.map((n) => n + 1));
    expect(M.SIGNALS.map((s) => process.listenerCount(s))).toEqual(before);
    await run(['migrate', 'echoEnv.js', '--apply'], { conn: fakeConn({ lock: 0 }) });
    await expect(cli.main(['migrate', 'echoEnv.js', '--apply', '--master', REG], { conn: fakeConn({ failOn: /GET_LOCK/ }), log: () => {}, env: ENV, spawn: fakeSpawn(() => ({ code: 0 })).spawn, root: ROOT, now })).rejects.toThrow('refused by the stand-in');
    expect(M.SIGNALS.map((s) => process.listenerCount(s))).toEqual(before);
  });

  test('runChild: stop() after the time limit has struck, or after the child ended, does nothing', async () => {
    const hold = { stop: null };
    const calls = [];
    const spawn = () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = (sig) => { calls.push(sig); if (sig === 'SIGKILL') setImmediate(() => c.emit('close', null, sig)); }; return c; };
    const p = M.runChild(spawn, 'node', ['x'], { cwd: ROOT, env: {}, timeoutMs: 10, graceMs: 40, onLine: () => {}, hold });
    expect(typeof hold.stop).toBe('function');
    await new Promise((r) => setTimeout(r, 25));
    hold.stop('SIGTERM');
    const r = await p;
    expect(r).toMatchObject({ timedOut: true, interrupted: null, signal: 'SIGKILL' });
    expect(calls).toEqual(['SIGTERM', 'SIGKILL']);
    expect(hold.stop).toBe(null);
  });
});

describe('real children (no database)', () => {
  // every child started here is ended when the suite is: a runner that fails to stop one must fail a test, not hang the run
  const started = [];
  const real = { spawn: (...a) => { const c = childProcess.spawn(...a); started.push(c); return c; }, calls: [] };
  afterAll(() => { for (const c of started) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL'); });
  const env = { ...ENV, PATH: process.env.PATH, admin_port: '3399' };

  test('the child gets the tenant\'s schema and port, runs in the repository root, its lines come back prefixed, its exit code is the verdict', async () => {
    const o = await run(['migrate', 'echoEnv.js', '--apply', '--', '--note', 'x'], { spawn: real, env: { ...env, TEN_MIGRATE_FIXTURE_EXIT: '0' } });
    const said = o.lines.filter((l) => /^\[\w+\] \{/.test(l)).map((l) => [l.slice(0, l.indexOf(' ')), JSON.parse(l.slice(l.indexOf(' ') + 1))]);
    expect(said).toEqual([
      ['[one]', { apply: true, database: 'firm_one', port: '3399', argv: ['--apply', '--note', 'x'], cwd: fs.realpathSync(ROOT) }],
      ['[acme]', { apply: true, database: 'firm_a', port: '3399', argv: ['--apply', '--note', 'x'], cwd: fs.realpathSync(ROOT) }],
      ['[birch]', { apply: true, database: 'firm_b', port: '3399', argv: ['--apply', '--note', 'x'], cwd: fs.realpathSync(ROOT) }],
    ]);
    expect(o.lines).toContain('[acme] a line on stderr');
    expect(o.lines).toContain('[acme] GO — the last line, without a line end');
    expect(o.conn.written.map((v) => [v[0], v[4], v[5], v[6]])).toEqual([1, 2, 3].map((id) => [id, 'applied', 0, 'GO — the last line, without a line end']));
    expect(o.ok).toBe(true);
  });

  test('a real non-zero exit stops an apply and is recorded with its code', async () => {
    const o = await run(['migrate', 'echoEnv.js', '--apply'], { spawn: real, env: { ...env, TEN_MIGRATE_FIXTURE_EXIT: '7' } });
    expect(o.last).toMatch(/^NO-GO — scripts\/echoEnv\.js exited 7 on tenant 1 \(one\) \(recorded\)\. Ran before it: none\. Not run: acme, birch\./);
    expect(o.conn.written.map((v) => [v[0], v[4], v[5]])).toEqual([[1, 'failed', 7]]);
  });

  test('a real child that never ends is stopped at the limit; one that ignores SIGTERM is killed', async () => {
    const t0 = Date.now();
    const o = await run(['migrate', 'hang.js', '--only', 'acme', '--apply', '--timeout', '1'], { spawn: real, env });
    expect(o.lines.filter((l) => /^\[acme\] hanging on firm_a \(port 3399, apply\) pid \d+$/.test(l))).toHaveLength(1);
    expect(o.last).toMatch(/^NO-GO — scripts\/hang\.js was stopped at the time limit on tenant 2 \(acme\) \(recorded\)\./);
    expect(o.conn.written.map((v) => [v[0], v[4], v[5]])).toEqual([[2, 'timeout', null]]);
    const deaf = await run(['migrate', 'hang.js', '--only', 'acme', '--timeout', '1'], { spawn: real, env: { ...env, TEN_MIGRATE_FIXTURE_DEAF: '1' }, graceMs: 300 });
    expect(deaf.lines).toContain('[acme] SIGTERM ignored');
    expect(deaf.last).toMatch(/^NO-GO — scripts\/hang\.js CHECK failed on 1 of 1 tenant\(s\): acme \(was stopped at the time limit\)/);
    // the runner ended both itself: neither child is left running
    expect(started.filter((c) => c.exitCode === null && c.signalCode === null)).toEqual([]);
    expect(started[started.length - 1].signalCode).toBe('SIGKILL');
    expect(Date.now() - t0).toBeLessThan(15000);
  }, 20000);
});

describe('status: the tenant\'s last migrations — a courtesy, never why status fails', () => {
  const ROWS = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, tenant_id: 2, script: `scripts/m${i + 1}.js`, script_sha256: 'a'.repeat(64), outcome: i === 10 ? 'failed' : 'applied', finished_at: new Date(Date.UTC(2026, 11, 29, 9, i, 0)) }));
  test('recent(): the last 10 rows, newest first; no table; none; ANY failure is null', async () => {
    const r = await M.recent(fakeConn({ ledgerRows: ROWS }), { tenantId: 2, masterDb: REG });
    expect(r.table).toBe(true);
    expect(r.rows).toHaveLength(10);
    expect(r.rows[0]).toEqual({ script: 'scripts/m12.js', outcome: 'applied', finished_at: '2026-12-29 09:11:00Z' });
    expect(r.rows[1]).toEqual({ script: 'scripts/m11.js', outcome: 'failed', finished_at: '2026-12-29 09:10:00Z' });
    expect(r.rows[9].script).toBe('scripts/m3.js');
    expect(await M.recent(fakeConn({ ledgerRows: ROWS }), { tenantId: 3, masterDb: REG })).toEqual({ table: true, rows: [] });
    expect(await M.recent(fakeConn({ ledger: false }), { tenantId: 2, masterDb: REG })).toEqual({ table: false });
    expect(await M.recent(fakeConn({ failOn: /information_schema\.tables/ }), { tenantId: 2, masterDb: REG })).toBeNull();
    expect(await M.recent(fakeConn({ failOn: /FROM `reg_x`\.`tenant_migrations`/ }), { tenantId: 2, masterDb: REG })).toBeNull();
    expect(await M.recent(fakeConn(), { tenantId: 2, masterDb: 'Not A Schema' })).toBeNull();
  });

  // the status verb over a stand-in of the other reads it makes (services/platform/provisionTenant.js status())
  function statusConn(inner) {
    return {
      sent: inner.sent,
      query: async (arg) => {
        const sql = String(arg.sql).replace(/\s+/g, ' ').trim();
        if (/`tenant_migrations`|information_schema\.tables WHERE table_schema = \? AND table_name = \?$/.test(sql) || /information_schema\.schemata/.test(sql)) return inner.query(arg);
        if (/FROM `reg_x`\.`tenants` WHERE slug = \?/.test(sql)) return [[{ id: 2, slug: 'acme', db_name: 'firm_a', status: 'active' }]];
        if (/COUNT\(\*\) AS n/.test(sql)) return [[{ n: 0 }]];
        return [[]];
      },
    };
  }
  const statusOf = async (inner) => run(['status', 'acme'], { conn: statusConn(inner) });

  test('the section: rows, none recorded, no ledger yet', async () => {
    const o = await statusOf(fakeConn({ ledgerRows: ROWS.slice(0, 2) }));
    expect(o.ok).toBe(true);
    expect(o.lines.filter((l) => /migration/.test(l))).toEqual(['  migration scripts/m2.js: applied  2026-12-29 09:01:00Z', '  migration scripts/m1.js: applied  2026-12-29 09:00:00Z']);
    expect((await statusOf(fakeConn())).lines.filter((l) => /migration/.test(l))).toEqual(['  migrations: none recorded']);
    expect((await statusOf(fakeConn({ ledger: false }))).lines.filter((l) => /migration/.test(l))).toEqual(['  migrations: no migration ledger yet (node scripts/ycMasterMigrationsLedger.js)']);
  });

  test('a ledger read that fails gives no section and the same GO', async () => {
    const fine = await statusOf(fakeConn());
    for (const failOn of [/information_schema\.tables WHERE table_schema = \? AND table_name = \?$/, /FROM `reg_x`\.`tenant_migrations`/]) {
      const o = await statusOf(fakeConn({ failOn, ledgerRows: ROWS }));
      expect(o.ok).toBe(true);
      expect(o.last).toBe(fine.last);
      expect(o.lines.filter((l) => /migration/.test(l))).toEqual([]);
      expect(o.lines.filter((l) => !/migration/.test(l))).toEqual(fine.lines.filter((l) => !/migration/.test(l)));
    }
  });
});

describe('migrations: what is recorded, and who is behind', () => {
  const at = (m) => new Date(Date.UTC(2026, 11, 29, 9, m, 0));
  const row = (id, tenant_id, script, outcome, sha256 = 'a'.repeat(64)) => ({ id, tenant_id, script, script_sha256: sha256, outcome, finished_at: at(id) });

  test('behindOf: a tenant\'s LATEST run of a script decides; behind is said only of scripts applied somewhere; tenants that are not live are not judged', () => {
    const r = M.behindOf(TENANTS, [
      row(1, 1, 'scripts/a.js', 'applied'), row(2, 2, 'scripts/a.js', 'applied'), row(3, 3, 'scripts/a.js', 'applied'),      // everywhere
      row(4, 1, 'scripts/b.js', 'applied'), row(5, 2, 'scripts/b.js', 'failed'),                                               // acme failed, birch never ran
      row(6, 1, 'scripts/c.js', 'failed'), row(7, 2, 'scripts/c.js', 'timeout'),                                               // applied nowhere: not a script anyone is behind on
      row(8, 2, 'scripts/d.js', 'applied'), row(9, 2, 'scripts/d.js', 'failed'),                                               // applied once, then failed: the latest decides
      row(10, 3, 'scripts/e.js', 'failed'), row(11, 3, 'scripts/e.js', 'applied'),                                             // failed, then applied
      row(12, 4, 'scripts/a.js', 'applied'),                                                                                   // elm is provisioning: not listed
    ]);
    expect(r.tenants.map((t) => [t.target.slug, t.scripts.map((s) => `${s.script} ${s.outcome}`)])).toEqual([
      ['one', ['scripts/a.js applied', 'scripts/b.js applied', 'scripts/c.js failed']],
      ['acme', ['scripts/a.js applied', 'scripts/b.js failed', 'scripts/c.js timeout', 'scripts/d.js failed']],
      ['birch', ['scripts/a.js applied', 'scripts/e.js applied']],
    ]);
    expect(r.behind).toEqual([
      { script: 'scripts/b.js', on: ['one'], missing: [{ slug: 'acme', why: 'its last run failed' }, { slug: 'birch', why: 'no run recorded' }] },
      { script: 'scripts/e.js', on: ['birch'], missing: [{ slug: 'one', why: 'no run recorded' }, { slug: 'acme', why: 'no run recorded' }] },
    ]);
    expect(r.versions).toEqual([]);
  });

  test('behindOf: an empty ledger calls nobody behind — tenant 1 is not behind on what ran before the ledger existed', () => {
    expect(M.behindOf(TENANTS, [])).toEqual({ tenants: [{ target: expect.objectContaining({ slug: 'one' }), scripts: [] }, { target: expect.objectContaining({ slug: 'acme' }), scripts: [] }, { target: expect.objectContaining({ slug: 'birch' }), scripts: [] }], behind: [], versions: [] });
    // one tenant alone holds rows: the others are behind on exactly those scripts, not on anything else
    expect(M.behindOf(TENANTS, [row(1, 2, 'scripts/a.js', 'applied')]).behind).toEqual([{ script: 'scripts/a.js', on: ['acme'], missing: [{ slug: 'one', why: 'no run recorded' }, { slug: 'birch', why: 'no run recorded' }] }]);
  });

  test('behindOf: the same script applied as two versions of the file is said', () => {
    const r = M.behindOf(TENANTS, [row(1, 1, 'scripts/a.js', 'applied'), row(2, 2, 'scripts/a.js', 'applied', 'b'.repeat(64)), row(3, 3, 'scripts/a.js', 'applied')]);
    expect(r.versions).toEqual([{ script: 'scripts/a.js', slugs: ['one', 'acme', 'birch'] }]);
    expect(r.behind).toEqual([]);
  });

  test('the verb: read-only; its first line says what the ledger does not hold; NO-GO naming the catch-up command when a tenant is behind', async () => {
    const conn = fakeConn({ ledgerRows: [row(1, 1, 'scripts/a.js', 'applied'), row(2, 2, 'scripts/a.js', 'applied'), row(3, 3, 'scripts/a.js', 'applied'), row(4, 1, 'scripts/b.js', 'applied')] });
    const o = await run(['migrations'], { conn });
    expect(o.lines[0]).toBe('  the ledger holds only runs made through `tenants.js migrate --apply`: a migration applied before the ledger existed, or by running its script directly, is not in it — a tenant is called behind only on a script recorded applied on another tenant. Whether a tenant\'s schema really lacks something is judged by `node scripts/tenants.js drift`, not here');
    expect(o.text).toContain(`  tenant 1 (one), active: 2 script(s) recorded\n    scripts/a.js  applied  2026-12-29 09:01:00Z  sha256 aaaaaaaaaaaa…\n    scripts/b.js  applied  2026-12-29 09:04:00Z  sha256 aaaaaaaaaaaa…`);
    expect(o.text).toContain('  tenant 3 (birch), suspended: 1 script(s) recorded');
    expect(o.text).toContain('  ! BEHIND on scripts/b.js (applied on one): acme — no run recorded; birch — no run recorded');
    expect(o.text).not.toContain('elm');
    expect(o.last).toBe(`NO-GO — 1 script(s) are applied on one tenant and not on another (above). Nothing was changed. Next: ${BASE} migrate scripts/b.js --only acme${TAIL}`);
    expect(writes(conn)).toEqual([]);
    expect(conn.sent.every((s) => /^SELECT\b/.test(s))).toBe(true);
  });

  test('the verb: nobody behind is GO; --script narrows the read; no ledger table is GO naming the script that adds it', async () => {
    const rows = [row(1, 1, 'scripts/a.js', 'applied'), row(2, 2, 'scripts/a.js', 'applied'), row(3, 3, 'scripts/a.js', 'applied'), row(4, 1, 'scripts/b.js', 'applied')];
    expect((await run(['migrations'], { conn: fakeConn({ ledgerRows: rows.slice(0, 3) }) })).last).toBe(`GO — 1 script(s) recorded applied on 3 live tenant(s); none is behind. Next: ${BASE} list${TAIL}`);
    const narrowed = await run(['migrations', '--script', 'a.js'], { conn: fakeConn({ ledgerRows: rows }) });
    expect(narrowed.last).toBe(`GO — 1 script(s) recorded applied (scripts/a.js only) on 3 live tenant(s); none is behind. Next: ${BASE} list${TAIL}`);
    expect(narrowed.text).not.toContain('scripts/b.js');
    expect((await run(['migrations', '--script', '../x.js'], { conn: fakeConn({ ledgerRows: rows }) })).last).toMatch(/^NO-GO — the script must be one \.js file directly in scripts\//);
    expect((await run(['migrations'], { conn: fakeConn({ ledger: false }) })).last).toBe(`GO — nothing is recorded: the registry ${REG} has no migration ledger yet. Next: node scripts/ycMasterMigrationsLedger.js --database ${REG}`);
    expect((await run(['migrations'], { conn: fakeConn() })).last).toBe(`GO — 0 script(s) recorded applied on 3 live tenant(s); none is behind. Next: ${BASE} list${TAIL}`);
  });
});

describe('the ledger table\'s DDL', () => {
  test('the filed record is the statement both scripts run, and names no row', () => {
    const filed = fs.readFileSync(path.join(REPO, 'ref', 'migrations', '2026-12-29_yc_master_tenant_migrations.sql'), 'utf8');
    expect(filed.endsWith(`\n\n${ledgerScript.ddl('`yc_master`')};\n`)).toBe(true);
    expect(filed.split('CREATE TABLE')).toHaveLength(2);
    expect(filed).not.toMatch(/INSERT INTO|UPDATE |ALTER TABLE/i);
    const inCreate = master.ddl('`yc_master`');
    expect(inCreate.map(([t]) => t)).toEqual(['tenants', 'tenant_hosts', 'tenant_credentials', 'tenant_migrations']);
    expect(inCreate[3][1]).toBe(ledgerScript.ddl('`yc_master`'));
  });
  test('every column carries a COMMENT; the collation is written out; the enumerations are case-sensitive CHECKs; the outcomes are the runner\'s', () => {
    const sql = ledgerScript.ddl('`m`');
    expect(ledgerScript.COLUMNS).toEqual(['id', 'tenant_id', 'script', 'script_sha256', 'args', 'outcome', 'exit_code', 'last_line', 'started_at', 'finished_at']);
    for (const c of ledgerScript.COLUMNS) expect(sql).toMatch(new RegExp(`\\n  \`${c}\` [^\\n]* COMMENT '`));
    expect(sql).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT=');
    // each ends on \z, the end of the value: the engine's `$` also matches before a final line break
    expect(sql).toContain("CHECK (regexp_like(`outcome`, '^(applied|failed|timeout)\\\\z', 'c'))");
    expect(sql).toContain("CHECK (regexp_like(`script_sha256`, '^[0-9a-f]{64}\\\\z', 'c'))");
    expect(sql).toContain("CHECK (regexp_like(`script`, '^scripts/[A-Za-z0-9._-]{1,180}[.]js\\\\z', 'c'))");
    expect(sql.match(/regexp_like\([^)]*\$', 'c'\)/g)).toBe(null);
    expect(sql).toContain('KEY `idx_tenant_migrations_tenant_script` (`tenant_id`,`script`)');
    expect(sql).toContain('KEY `idx_tenant_migrations_script` (`script`)');
    expect(sql).toContain('FOREIGN KEY (`tenant_id`) REFERENCES `m`.`tenants` (`id`)');
    expect(sql).toContain('`args` varchar(500) DEFAULT NULL');
    expect(sql).toContain('`last_line` varchar(500) DEFAULT NULL');
    expect(master.MIGRATIONS.outcomes).toEqual([...M.OUTCOMES]);
    expect(master.MIGRATIONS.table).toBe(M.LEDGER);
    expect(master.MIGRATIONS.script).toBe(M.LEDGER_SCRIPT);
    expect(fs.existsSync(path.join(REPO, M.LEDGER_SCRIPT))).toBe(true);
  });
});
