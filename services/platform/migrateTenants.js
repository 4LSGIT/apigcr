// services/platform/migrateTenants.js
//
// Running ONE migration script on every tenant's schema, and the record of it
// (tenancy PC1). scripts/tenants.js is the thin command line over this file:
// the verbs `migrate` and `migrations`, and the migrations section of `status`.
// The request-serving app never calls it. Operator's steps: ref/TENANCY_RUNBOOK.md.
//
// WHAT A MIGRATION SCRIPT IS HERE: a file directly in scripts/, following the
// ordinary convention — it loads `.env` with dotenv, connects with env `host`,
// `user`, `password`, `database` (some read `port`), is a read-only CHECK by
// default and writes with `--apply`, and ends on its own GO / NO-GO line with
// exit code 0 for GO. Such a script only ever reached the implicit tenant, because `.env`
// names the implicit tenant's schema. The runner starts it once per tenant as a CHILD
// process whose environment names THAT tenant's schema in `database`: dotenv
// never replaces a variable that is already set, so the child's own `.env`
// load cannot put the implicit tenant's schema back (tests/tenantMigrate.mysql.test.js
// proves it with a real child). The child's EXIT CODE is the verdict.
//
// ORDER: the IMPLICIT tenant first — the one this shell's environment is wired
// to (lib/tenant.js: env IMPLICIT_TENANT_ID, unset = 1) — then the others by
// id: it is the canary. While the implicit tenant is tenant 1 that is plain id
// order; once the platform tenant holds id 1 the walk is 3, 1, 2. The shell
// must say which tenant is the wired one exactly as the service does, and the
// runner checks it against the registry before anything is run: the row of
// the implicit id must be in the schema this shell's `database` names, or the
// run is refused (a shell that lacks IMPLICIT_TENANT_ID after the renumbering
// would otherwise take the platform tenant for the wired one). A tenant that is `active`
// or `suspended` is walked (a suspended tenant's schema must not fall behind);
// any other status is skipped and said. CHECK runs every selected tenant even
// after one fails; `--apply` stops at the first tenant whose child did not
// exit 0 and names the command that resumes there (`--from <slug>`).
//
// WHAT THE RUNNER CANNOT SEE: inside the child. Three static checks of the
// script's source stand in, and all fail closed: the script must take its
// schema from the environment (takesSchemaFromEnv); it must have an `--apply`
// mode (hasApplyMode) — one without it writes on every run, so a CHECK of it
// on every tenant would be a write on every tenant; and when this run talks
// to a server on a port that is not the default, the script must read its
// port from the environment too (readsPortFromEnv) — one that does not would
// dial the default port, i.e. another server than the registry was read from.
// Two more things are done for it. Every variable of the parent's environment
// that is named like a test database's address (DB_URL_ENV) is REMOVED from
// the child's: some thirty scripts connect to such an address in place of env
// `database` whenever one is set. And a script that loads app modules
// (usesAppModules) is run with a WARNING on every tenant but the implicit tenant: the
// child inherits this shell's environment, which is the implicit tenant's — its
// statements go to the tenant's schema, but whatever it derives from the
// environment or from lib/ and services/ is the implicit tenant's value.
//
// A SIGNAL to the runner (SIGINT, SIGTERM, SIGHUP) while it walks: the live
// child is sent SIGTERM, then SIGKILL after the grace period; its row is
// written as `failed` with a last line that says interrupted; the registry
// lock is released; the verdict is NO-GO with the command that resumes. The
// handlers are there for the walk only.
//
// THE LEDGER: `<registry>.tenant_migrations`, one row per tenant per `--apply`
// run, written when the child has ended (applied, failed or timeout). A CHECK
// run writes nothing. The table is made by scripts/ycMasterCreate.js for a new
// registry and by scripts/ycMasterMigrationsLedger.js for one that is already
// there; WITHOUT it `--apply` still runs and says in one WARNING that nothing
// is being recorded. The ledger is the record, never the authority: nothing
// here skips a tenant because a row says applied — the script is run, and
// says itself that nothing is left to do.
//
// Never: a connection of its own (the caller hands ONE), a statement without
// a time limit, a child without a time limit, a secret in the ledger (the
// arguments handed on to a script are recorded — a password is never an
// argument).
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_MASTER = 'yc_master';
const PLATFORM_TENANT_ID = 1;        // lib/tenant.js rules.PLATFORM_ID — the id the implicit tenant holds unless env IMPLICIT_TENANT_ID says otherwise
const LEDGER = 'tenant_migrations';
const LEDGER_SCRIPT = 'scripts/ycMasterMigrationsLedger.js';
const REPO_ROOT = path.join(__dirname, '..', '..');
const STATEMENT_MS = 60_000;
const LOCK_WAIT_S = 5;
const DEFAULT_TIMEOUT_S = 600;
const MAX_TIMEOUT_S = 86_400;
const KILL_GRACE_MS = 10_000;
const DEFAULT_PORT = 3306;
const TEXT_MAX = 500;                    // tenant_migrations.args and .last_line
const WALKED = Object.freeze(['active', 'suspended']);
const OUTCOMES = Object.freeze(['applied', 'failed', 'timeout']);
// A script path as the ledger's CHECK accepts it (scripts/ycMasterCreate.js MIGRATION_SCRIPT_CHECK, the same rule
// spelt for the engine): one file directly in scripts/, no directory below it.
const SCRIPT_RE = /^scripts\/[A-Za-z0-9._-]{1,180}\.js$/;
// Scripts the runner refuses by NAME (the file's own name, inside scripts/). Each of them is about the registry or
// about a tenant's ACCOUNTS, not about one tenant's schema: it takes the registry or the tenant as its own argument
// (--database / --master / a slug), and handing it a tenant's schema in env `database` would point it at the wrong
// thing — ycMasterCreate.js reads env `database` as TENANT 1's schema, the source of the registry's day-one rows.
//   ycMaster*.js                  the registry's own tables
//   tenants.js                    this command line
//   roGrantsProvision.js          a tenant's read-only account
//   reportGrantUserProvision.js   a tenant's report account (run per tenant with --database and that account)
//   frontDoor*.js                 the front door's stages and its account
// And two that are not migrations and write FILES of the checkout from whatever schema they are pointed at:
//   dump-schema.js                writes ref/database.sql
//   updateRoutes.js               writes ref/routes.md
// Matched without regard to letter case: on a file system that ignores case, another spelling opens the same file.
const DENIED_SCRIPTS = Object.freeze([
  /^ycMaster.*\.js$/i, /^tenants\.js$/i, /^roGrantsProvision\.js$/i, /^reportGrantUserProvision\.js$/i, /^frontDoor.*\.js$/i, /^dump-schema\.js$/i, /^updateRoutes\.js$/i,
]);
// An environment variable NAMED like the address of a test database: <X>_DB_URL, <X>_MYSQL_URL[_<Y>], <X>_TEST_URL,
// DATABASE_URL and the _URI spellings. Scripts that read one connect to IT and ignore env `database`
// (`createConnection({ uri })`), so none reaches a child. tests/tenantMigrate.rules.test.js sweeps scripts/ for every
// URL-named variable a script reads: a new one fails there until this pattern covers it or it is listed as not a
// database's.
const DB_URL_ENV = /(^|_)(DB|DATABASE|MYSQL|TEST)_(URL|URI)(_|$)/i;
// What the runner itself answers to while it walks.
const SIGNALS = Object.freeze(['SIGINT', 'SIGTERM', 'SIGHUP']);
// Arguments the runner owns: handed on after `--` they would change what a run IS behind the runner's back.
const OWNED_ARGS = Object.freeze(['--apply', '--database']);
const PLAIN = /^[A-Za-z0-9_.:,@/+=-]+$/;   // an argument is echoed in a command only when it is plain

const q = (name) => '`' + String(name).replace(/`/g, '``') + '`';
const codeOf = (err) => String((err && err.code) || 'ERROR').slice(0, 64);
const who = (t) => `tenant ${t.id} (${t.slug})`;
const cut = (text) => Array.from(String(text)).slice(0, TEXT_MAX).join('');
const utc = (d) => new Date(d).toISOString().slice(0, 19).replace('T', ' ');
const stamp = (v) => (v instanceof Date ? `${utc(v)}Z` : String(v));

function sender(conn) {
  return async (sql, params) => (await conn.query({ sql, values: params || [], timeout: STATEMENT_MS }))[0];
}

function context(conn, masterDb) {
  if (!/^[a-z0-9_]{1,64}$/.test(String(masterDb))) throw Object.assign(new Error(`the registry schema name "${masterDb}" is not lower-case [a-z0-9_] (1-64)`), { code: 'BAD_MASTER' });
  return { send: sender(conn), masterDb, m: q(masterDb) };
}

// ── the script ───────────────────────────────────────────────────────────────

// `scripts/x.js`, `./scripts/x.js` or bare `x.js` → { rel: 'scripts/x.js' } or { problem }. Reads nothing.
function scriptPath(arg) {
  if (typeof arg !== 'string' || arg === '') return { problem: 'no script was named' };
  let rel = arg.startsWith('./') ? arg.slice(2) : arg;
  if (!rel.includes('/') && !rel.includes('\\')) rel = `scripts/${rel}`;
  if (!SCRIPT_RE.test(rel)) return { problem: 'the script must be one .js file directly in scripts/ (scripts/<name>.js or <name>.js; no other directory, no ..)' };
  const name = rel.slice('scripts/'.length);
  if (DENIED_SCRIPTS.some((re) => re.test(name))) return { problem: `${rel} is not run through migrate: it takes its own registry or tenant arguments — run it directly` };
  return { rel };
}

// The named script, read ONCE: → { rel, abs, source, sha256 } or { problem }. A plain file inside <root>/scripts:
// not a link, and not reached through one.
function resolveScript(arg, { root = REPO_ROOT } = {}) {
  const named = scriptPath(arg);
  if (named.problem) return named;
  const abs = path.join(root, named.rel);
  // the name as the directory itself spells it: a file system that ignores letter case would open scripts/X.js for
  // scripts/x.js, under a name the deny list and the ledger's key were never asked about
  const name = named.rel.slice('scripts/'.length);
  let listed;
  try { listed = fs.readdirSync(path.join(root, 'scripts')); } catch (err) { return { problem: `scripts/ cannot be read (${codeOf(err)})` }; }
  if (!listed.includes(name)) {
    return { problem: listed.some((n) => n.toLowerCase() === name.toLowerCase()) ? `${named.rel} is not how the file is named in scripts/ (letter case counts)` : `${named.rel} does not exist` };
  }
  let stat;
  try { stat = fs.lstatSync(abs); } catch (err) {
    return { problem: err && err.code === 'ENOENT' ? `${named.rel} does not exist` : `${named.rel} cannot be read (${codeOf(err)})` };
  }
  if (stat.isSymbolicLink()) return { problem: `${named.rel} is a link, not a file` };
  if (!stat.isFile()) return { problem: `${named.rel} is not a file` };
  let bytes;
  try {
    if (fs.realpathSync(abs) !== path.join(fs.realpathSync(root), named.rel)) return { problem: `${named.rel} is reached through a link that leaves scripts/` };
    bytes = fs.readFileSync(abs);
  } catch (err) { return { problem: `${named.rel} cannot be read (${codeOf(err)})` }; }
  return { rel: named.rel, abs, source: bytes.toString('utf8'), sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}

// Does this source take its schema from the environment? True when it reads env `database`, or handles a
// `--database` option (those scripts fall back to env `database`). A text check: it cannot prove that the script
// USES the value, only refuse one that never names it.
function takesSchemaFromEnv(source) {
  const s = String(source);
  return /process\.env\.database\b/.test(s) || /process\.env\[\s*['"`]database['"`]\s*\]/.test(s) || /['"`]--database['"`]/.test(s);
}

// Does this source read its port from the environment (`port`, or `admin_port`)?
function readsPortFromEnv(source) {
  const s = String(source);
  return /process\.env\.(admin_)?port\b/.test(s) || /process\.env\[\s*['"`](admin_)?port['"`]\s*\]/.test(s);
}

// Does this source have an `--apply` mode? A script that never names the option writes (or does whatever it does)
// on every run: there is no read-only CHECK of it.
function hasApplyMode(source) {
  return /(['"`])--apply\1/.test(String(source));
}

// Does this source load app modules (../lib/ or ../services/, as a file of scripts/ names them)? Not a refusal:
// what such a module derives from the environment is the implicit tenant's.
function usesAppModules(source) {
  return /require\(\s*['"`]\.\.\/(lib|services)\//.test(String(source));
}

// The names — never the values — of the variables childEnv() leaves out.
function testUrlNames(env) {
  return Object.keys(env).filter((k) => DB_URL_ENV.test(k)).sort();
}

// ── the child ────────────────────────────────────────────────────────────────

// The environment a tenant's child gets: the parent's, with `database` naming the tenant's schema and the login
// the runner itself uses (scripts/tenants.js: admin_* when set, else the `.env` login) under the names an ordinary
// script reads. admin_* stay set: some scripts read those. Every variable named like a test database's address is
// left out (DB_URL_ENV). A NEW object — the parent's is not touched.
function childEnv(env, dbName) {
  const out = { ...env, database: String(dbName) };
  for (const k of testUrlNames(env)) delete out[k];
  if (env.admin_user) out.user = String(env.admin_user);
  if (env.admin_password !== undefined) out.password = String(env.admin_password);
  if (env.admin_host) out.host = String(env.admin_host);
  if (env.admin_port) out.port = String(env.admin_port);
  return out;
}

// What the child is started with, after the node binary: the script, `--apply` when asked, then what was handed on.
function childArgv(abs, { apply, args }) {
  return [abs, ...(apply ? ['--apply'] : []), ...args];
}

// The port this run's own connection uses (scripts/tenants.js: admin_port, else the default) and the one an
// ordinary script would be handed. → { port, problem }.
function portOf(env) {
  const admin = env.admin_port ? Number(env.admin_port) : null;
  const plain = env.port !== undefined && String(env.port).trim() !== '' ? Number(env.port) : null;
  if (admin === null && plain !== null && plain !== DEFAULT_PORT) {
    return { port: DEFAULT_PORT, problem: `this shell has port=${plain} and no admin_port: the registry is read on port ${DEFAULT_PORT} and a script would dial ${plain} — set admin_port (or unset port) so that both are one server` };
  }
  return { port: admin === null ? DEFAULT_PORT : admin, problem: null };
}

// Start one child and wait for it — never longer than timeoutMs + 2 × graceMs. Each whole line it writes goes to
// onLine(stream, text). `hold`, when given, gets `stop(why)` for as long as the child lives: SIGTERM now, SIGKILL
// after graceMs, and the result says `interrupted: why`.
// → { code, signal, timedOut, interrupted, error (a code, when it could not be started), lastLine }.
function runChild(spawn, file, argv, { cwd, env, timeoutMs, graceMs, onLine, hold = null }) {
  return new Promise((resolve) => {
    let child;
    let done = false;
    let timedOut = false;
    let interrupted = null;
    let lastLine = null;
    const timers = [];
    const rest = { stdout: '', stderr: '' };
    const say = (stream, text) => {
      if (stream === 'stdout' && text.trim() !== '') lastLine = text;
      onLine(stream, text);
    };
    const finish = (r) => {
      if (done) return;
      done = true;
      for (const t of timers) clearTimeout(t);
      if (hold) hold.stop = null;
      for (const stream of ['stdout', 'stderr']) if (rest[stream] !== '') { say(stream, rest[stream]); rest[stream] = ''; }
      resolve({ code: null, signal: null, error: null, ...r, timedOut, interrupted, lastLine });
    };
    try { child = spawn(file, argv, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (err) { finish({ error: codeOf(err) }); return; }
    // a child that is gone already cannot be signalled: nothing to do
    const kill = (signal) => { try { child.kill(signal); } catch (_err) { return; } };
    const end = () => {
      kill('SIGTERM');
      timers.push(setTimeout(() => {
        kill('SIGKILL');
        // a child that cannot be reaped (its pipes held by a process it started) is not waited for
        timers.push(setTimeout(() => finish({ signal: 'SIGKILL' }), graceMs));
      }, graceMs));
    };
    timers.push(setTimeout(() => {
      if (interrupted !== null) return;        // it is being ended already
      timedOut = true;
      end();
    }, timeoutMs));
    if (hold) {
      hold.stop = (why) => {
        if (done || timedOut || interrupted !== null) return;
        interrupted = String(why);
        end();
      };
    }
    for (const stream of ['stdout', 'stderr']) {
      const pipe = child[stream];
      if (!pipe) continue;
      if (typeof pipe.setEncoding === 'function') pipe.setEncoding('utf8');
      pipe.on('data', (chunk) => {
        if (done) return;
        const lines = (rest[stream] + String(chunk)).split(/\r?\n/);
        rest[stream] = lines.pop();
        for (const l of lines) say(stream, l);
      });
    }
    child.on('error', (err) => finish({ error: codeOf(err) }));
    child.on('close', (code, signal) => finish({ code: code === undefined ? null : code, signal: signal || null }));
  });
}

// ── the plan ─────────────────────────────────────────────────────────────────

// The id of the tenant this process's environment is wired to — lib/tenant.js's, read the way the service reads it.
function implicitTenantId() {
  return require('../../lib/tenant').rules.IMPLICIT_ID;          // lazy require: only a run or a report asks
}

// Registry rows → who is run, in canary order (the implicit tenant first, then by id).
// → { selected, before (walked tenants ahead of --from), skipped: [{ target, why }], problem }
function plan(rows, { only = null, from = null, implicitId = implicitTenantId() } = {}) {
  const first = (t) => (t.id === implicitId ? 0 : 1);
  const tenants = rows.map((r) => ({ id: Number(r.id), slug: String(r.slug), db_name: String(r.db_name), status: String(r.status) })).sort((a, b) => first(a) - first(b) || a.id - b.id);
  const walked = tenants.filter((t) => WALKED.includes(t.status));
  const skipped = tenants.filter((t) => !WALKED.includes(t.status)).map((t) => ({ target: t, why: `is ${t.status}` }));
  const out = { selected: walked, before: [], skipped, problem: null };
  const stop = (problem) => ({ ...out, selected: [], problem });
  if (only !== null && from !== null) return stop('--only and --from cannot be given together');
  const name = only !== null ? only : from;
  if (name === null) return walked.length ? out : stop('the registry has no active or suspended tenant');
  const t = tenants.find((x) => x.slug === name);
  if (!t) return stop(`no tenant with the slug "${PLAIN.test(String(name)) ? name : '(not shown)'}" on the registry`);
  if (!WALKED.includes(t.status)) return stop(`${who(t)} is ${t.status}: only an active or suspended tenant is migrated`);
  if (only !== null) return { ...out, selected: [t] };
  const at = walked.indexOf(t);
  return { ...out, selected: walked.slice(at), before: walked.slice(0, at) };
}

// What the operator asked, judged before anything is read. → { timeoutS, args, problem }
function judgeRequest({ args = [], timeout } = {}) {
  let timeoutS = DEFAULT_TIMEOUT_S;
  if (timeout !== undefined) {
    if (!/^[0-9]{1,6}$/.test(String(timeout)) || Number(timeout) < 1 || Number(timeout) > MAX_TIMEOUT_S) return { problem: `--timeout is a number of seconds, 1 to ${MAX_TIMEOUT_S}` };
    timeoutS = Number(timeout);
  }
  const list = args.map(String);
  const owned = list.find((a) => OWNED_ARGS.some((o) => a === o || a.startsWith(`${o}=`)));
  if (owned) return { problem: `${owned.split('=')[0]} cannot be handed on to the script after -- : the runner decides it (give --apply before the --; each tenant's schema is given to the script by the runner)` };
  if (list.length && JSON.stringify(list).length > TEXT_MAX) return { problem: `the arguments handed on to the script are longer than the ledger records (${TEXT_MAX} characters as JSON)` };
  return { timeoutS, args: list, problem: null };
}

async function ledgerThere(ctx) {
  const [r] = await ctx.send('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ? AND table_name = ?', [ctx.masterDb, LEDGER]);
  return Number(r.n) === 1;
}

async function record(ctx, row) {
  await ctx.send(
    `INSERT INTO ${ctx.m}.${q(LEDGER)} (tenant_id, script, script_sha256, args, outcome, exit_code, last_line, started_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [row.tenantId, row.script, row.sha256, row.args, row.outcome, row.exitCode, row.lastLine, row.startedAt, row.finishedAt]);
}

const how = (r) => (r.interrupted ? `was stopped because the runner received ${r.interrupted}` : r.outcome === 'timeout' ? 'was stopped at the time limit' : r.error ? `could not be started (${r.error})` : r.code === null ? `was ended by ${r.signal || 'a signal'}` : `exited ${r.code}`);

// ── the runner ───────────────────────────────────────────────────────────────

// CHECK (default) or apply, one child per tenant. `conn` is ONE mysql2 promise connection with no default
// database. request: { script, only, from, apply, args, timeout }. io: { spawn (child_process.spawn), log,
// now (→ Date), env (the parent's environment), root, masterDb, execPath, graceMs, lock (withRegistryLock),
// signals (what the runner's own signals arrive on: `process`, or a stand-in with on / removeListener) }.
// → { ok, verdict (the text of the GO / NO-GO line), results: [{ target, outcome, code, recorded }], notRun: [tenants] }
async function migrate(conn, request, io) {
  const { spawn, log, now = () => new Date(), env = {}, root = REPO_ROOT, masterDb = DEFAULT_MASTER, execPath = process.execPath, graceMs = KILL_GRACE_MS, signals = process } = io;
  const withLock = io.lock || require('../../scripts/ycMasterProvisioningLedger').withRegistryLock;   // lazy: the script loads nothing but `path`
  const ctx = context(conn, masterDb);
  const apply = !!request.apply;
  const base = 'node scripts/tenants.js';
  const tail = masterDb === DEFAULT_MASTER ? '' : ` --master ${masterDb}`;
  const out = { ok: false, verdict: '', results: [], notRun: [] };
  const refuse = (text) => ({ ...out, verdict: `${text}. Nothing was run.` });

  const asked = judgeRequest(request);
  if (asked.problem) return refuse(asked.problem);
  if ((request.only ?? null) !== null && (request.from ?? null) !== null) return refuse('--only and --from cannot be given together');
  const script = resolveScript(request.script, { root });
  if (script.problem) return refuse(script.problem);
  if (!takesSchemaFromEnv(script.source)) return refuse(`${script.rel} does not take its schema from the environment (it names neither process.env.database nor a --database option), so it would run on tenant ${implicitTenantId()}'s schema whatever tenant it is started for`);
  if (!hasApplyMode(script.source)) return refuse(`${script.rel} has no --apply mode (its source never names the option), so it is not read-only without it: a CHECK of it would do on every tenant whatever the script does`);
  const port = portOf(env);
  if (port.problem) return refuse(port.problem);
  if (port.port !== DEFAULT_PORT && !readsPortFromEnv(script.source)) return refuse(`this run talks to the server on port ${port.port}, and ${script.rel} does not read its port from the environment: it would dial port ${DEFAULT_PORT} — another server`);

  const rows = await ctx.send(`SELECT id, slug, db_name, status FROM ${ctx.m}.\`tenants\` ORDER BY id`);
  const implicitId = implicitTenantId();
  const wired = rows.find((r) => Number(r.id) === implicitId);
  const shellDb = env.database === undefined || env.database === null ? '' : String(env.database);
  // The registry puts this shell's schema under ANOTHER id: that tenant is the wired one, whatever this shell says.
  const holder = shellDb ? rows.find((r) => String(r.db_name) === shellDb && Number(r.id) !== implicitId) : undefined;
  if (holder) return refuse(`the registry ${masterDb} puts the schema this shell's environment names in \`database\` under tenant ${Number(holder.id)}, and this shell takes tenant ${implicitId} for the environment-wired one: set IMPLICIT_TENANT_ID=${Number(holder.id)} in this shell, as the service has it`);
  if (implicitId === PLATFORM_TENANT_ID) {
    if (wired && shellDb && String(wired.db_name) !== shellDb) return refuse(`tenant ${implicitId}'s schema on the registry ${masterDb} is not the one this shell's environment names in \`database\`: this is not the server, or not the checkout, the registry was made for — or the environment-wired tenant no longer holds id ${implicitId} and this shell lacks IMPLICIT_TENANT_ID`);
  } else {
    // The shell says the wired tenant is not tenant 1: that is proven against the registry, or nothing is run.
    if (!wired) return refuse(`the registry ${masterDb} has no tenant ${implicitId}, and this shell's IMPLICIT_TENANT_ID says that is the environment-wired tenant`);
    if (!shellDb) return refuse(`this shell's environment names no \`database\`, so IMPLICIT_TENANT_ID = ${implicitId} cannot be checked against the registry ${masterDb}`);
    if (String(wired.db_name) !== shellDb) return refuse(`tenant ${implicitId}'s schema on the registry ${masterDb} is not the one this shell's environment names in \`database\`: IMPLICIT_TENANT_ID does not name the environment-wired tenant`);
  }
  const p = plan(rows, { only: request.only ?? null, from: request.from ?? null, implicitId });
  if (p.problem) return refuse(p.problem);

  const selection = request.only != null ? ` --only ${request.only}` : request.from != null ? ` --from ${request.from}` : '';
  const limit = asked.timeoutS === DEFAULT_TIMEOUT_S ? '' : ` --timeout ${asked.timeoutS}`;
  const handed = asked.args.length ? ` -- ${asked.args.every((a) => PLAIN.test(a)) ? asked.args.join(' ') : '<the same arguments>'}` : '';
  const again = (select, withApply) => `${base} migrate ${script.rel}${select}${withApply ? ' --apply' : ''}${limit}${tail}${handed}`;
  const names = (list) => (list.length ? list.map((t) => t.slug).join(', ') : 'none');

  log(`migrate — ${apply ? 'APPLY' : 'CHECK (each script in its read-only mode)'}; ${script.rel} (sha256 ${script.sha256.slice(0, 12)}…); registry schema ${masterDb}; time limit ${asked.timeoutS} s per tenant`);
  if (implicitId !== PLATFORM_TENANT_ID) log(`  order: tenant ${implicitId}, the environment-wired tenant, first (the canary); then the others by id`);
  for (const s of p.skipped) log(`  skipped: ${who(s.target)} ${s.why} — not migrated`);
  if (p.before.length) log(`  not in this run (before --from): ${names(p.before)}`);
  const recording = apply ? await ledgerThere(ctx) : false;
  if (apply && !recording) log(`  ! WARNING: the registry ${masterDb} has no ${LEDGER} table — NOTHING of this run is recorded. Add it with: node ${LEDGER_SCRIPT}${masterDb === DEFAULT_MASTER ? '' : ` --database ${masterDb}`}`);

  const removed = testUrlNames(env);
  if (removed.length) log(`  not handed to any child (${removed.length} variable(s) of this shell named like a test database's address — a script would connect there, not to the tenant's schema): ${removed.join(', ')}`);
  const appModules = usesAppModules(script.source);

  let unrecorded = null;                     // { target, code } when a ledger write failed
  let interrupted = null;                    // the signal the runner received while it walked
  let live = null;                           // the running child's hold
  const walk = async () => {
    if (recording) await ctx.send(`SET SESSION lock_wait_timeout = ${LOCK_WAIT_S}`);
    for (let i = 0; i < p.selected.length; i += 1) {
      if (interrupted !== null) { out.notRun = p.selected.slice(i); return; }
      const t = p.selected[i];
      log(`\ntenant ${t.id} (${t.slug}) → schema ${t.db_name}`);
      if (appModules && t.id !== implicitId) log(`  ! WARNING: ${script.rel} loads app modules (../lib/ or ../services/). Its statements go to ${who(t)}'s schema, but any value it derives from the environment or from those modules (the app's address, the firm's time zone, an encryption key, a bucket) is TENANT ${implicitId}'s — read the script first`);
      const startedAt = now();
      const hold = { stop: null };
      live = hold;
      const r = await runChild(spawn, execPath, childArgv(script.abs, { apply, args: asked.args }), {
        cwd: root, env: childEnv(env, t.db_name), timeoutMs: asked.timeoutS * 1000, graceMs, hold,
        onLine: (_stream, text) => log(`[${t.slug}] ${text}`),
      });
      live = null;
      const outcome = r.timedOut ? 'timeout' : r.interrupted === null && r.error === null && r.code === 0 ? 'applied' : 'failed';
      const result = { target: t, outcome, code: r.code, signal: r.signal, error: r.error, interrupted: r.interrupted, recorded: false };
      out.results.push(result);
      log(`  ${outcome === 'applied' ? '✓' : '✗'} ${who(t)}: ${script.rel} ${how(result)}${outcome === 'timeout' ? ` (${asked.timeoutS} s)` : ''}`);
      if (recording) {
        try {
          await record(ctx, {
            tenantId: t.id, script: script.rel, sha256: script.sha256, args: asked.args.length ? JSON.stringify(asked.args) : null,
            outcome, exitCode: r.code, startedAt: utc(startedAt), finishedAt: utc(now()),
            lastLine: r.interrupted !== null ? `interrupted: the runner received ${r.interrupted} and stopped the script` : r.lastLine === null ? null : cut(r.lastLine),
          });
          result.recorded = true;
        } catch (err) {
          unrecorded = { target: t, code: codeOf(err) };
          log(`  ✗ ${who(t)}: the ledger row was NOT written (${unrecorded.code})`);
        }
      }
      // an apply stops at the first tenant that did not end well, or whose record is missing; a CHECK shows them all
      // (a run that was interrupted stops at the top of the next turn, CHECK or apply)
      if (apply && (outcome !== 'applied' || unrecorded)) { out.notRun = p.selected.slice(i + 1); return; }
    }
  };
  // the runner's own signals, for the walk only: without these the runner would die and leave its child running
  const handlers = SIGNALS.map((sig) => [sig, () => {
    if (interrupted !== null) return;
    interrupted = sig;
    log(`\n  ! ${sig} received — stopping${live ? ' the running script' : ''}; no further tenant is started`);
    if (live && live.stop) live.stop(sig);
  }]);
  for (const [sig, fn] of handlers) signals.on(sig, fn);
  try {
    if (apply) {
      const held = await withLock(ctx.send, masterDb, walk);
      if (held.locked) return refuse('another run holds the provisioning lock of this registry — wait for it, then run again');
    } else await walk();
  } finally {
    for (const [sig, fn] of handlers) signals.removeListener(sig, fn);
  }

  const passed = out.results.filter((r) => r.outcome === 'applied');
  const failed = out.results.filter((r) => r.outcome !== 'applied');
  const stopped = out.results.find((r) => r.interrupted) || null;
  if (interrupted !== null && (stopped || out.notRun.length)) {
    const next = stopped ? stopped.target : out.notRun[0];
    const resume = again(request.only != null ? ` --only ${next.slug}` : ` --from ${next.slug}`, apply);
    const record = !apply ? '' : stopped && stopped.recorded ? ' (recorded as failed)' : stopped && recording ? ` and its ledger row is MISSING (the write failed: ${unrecorded ? unrecorded.code : 'ERROR'})` : stopped ? ' (not recorded: no ledger table)' : '';
    const where = stopped ? `while ${script.rel} ran on ${who(stopped.target)}: the script was stopped${record}; a statement it had already sent may still finish on the server` : `between tenants, while it ran ${script.rel}`;
    return { ...out, verdict: `the runner received ${interrupted} ${where}. Ran before it: ${names(passed.map((r) => r.target))}. Not run: ${names(out.notRun)}. Resume: ${resume}` };
  }
  if (!apply) {
    if (!failed.length) return { ...out, ok: true, verdict: `${script.rel} checked on ${passed.length} tenant(s): ${names(passed.map((r) => r.target))}. Nothing was recorded. Next: ${again(selection, true)}` };
    return { ...out, verdict: `${script.rel} CHECK failed on ${failed.length} of ${out.results.length} tenant(s): ${failed.map((r) => `${r.target.slug} (${how(r)})`).join(', ')}; passed: ${names(passed.map((r) => r.target))}. Read the lines above, fix it, then: ${again(selection, false)}` };
  }
  const last = out.results[out.results.length - 1];
  const resume = again(request.only != null ? ` --only ${last.target.slug}` : ` --from ${last.target.slug}`, true);
  const ranBefore = `Ran before it: ${names(passed.filter((r) => r !== last).map((r) => r.target))}. Not run: ${names(out.notRun)}`;
  if (unrecorded) {
    return { ...out, verdict: `${script.rel} DID run on ${who(last.target)} — it ${how(last)} — and its ledger row is MISSING (the write failed: ${unrecorded.code}). ${ranBefore}. Run it again from that tenant to record it (a script with nothing left to do says so): ${resume}` };
  }
  if (failed.length) {
    return { ...out, verdict: `${script.rel} ${how(last)} on ${who(last.target)}${recording ? ' (recorded)' : ''}. ${ranBefore}. Read the lines above, fix it, then resume: ${resume}` };
  }
  return {
    ...out, ok: true,
    verdict: `${script.rel} applied on ${passed.length} tenant(s): ${names(passed.map((r) => r.target))}${recording ? '' : ' — NOT recorded (no ledger table)'}. Next: ${recording ? `${base} migrations --script ${script.rel}${tail}` : `node ${LEDGER_SCRIPT}${masterDb === DEFAULT_MASTER ? '' : ` --database ${masterDb}`}`}`,
  };
}

// ── reading the ledger ───────────────────────────────────────────────────────

// The last `limit` ledger rows of one tenant, newest first, for `status`. A courtesy: ANY failure gives null (no
// section), never an error. → null | { table: false } | { table: true, rows: [{ script, outcome, finished_at }] }
async function recent(conn, { tenantId, masterDb = DEFAULT_MASTER, limit = 10 } = {}) {
  try {
    const ctx = context(conn, masterDb);
    if (!(await ledgerThere(ctx))) return { table: false };
    const rows = await ctx.send(`SELECT script, outcome, finished_at FROM ${ctx.m}.${q(LEDGER)} WHERE tenant_id = ? ORDER BY id DESC LIMIT ?`, [Number(tenantId), Number(limit)]);
    return { table: true, rows: rows.map((r) => ({ script: String(r.script), outcome: String(r.outcome), finished_at: stamp(r.finished_at) })) };
  } catch (_err) { return null; }
}

// Live tenants and ledger rows (oldest first) → what each tenant's LATEST run of each script says, and who is
// behind. A script counts only when some live tenant's latest run of it is `applied`; a tenant is behind on it
// when its own latest run is not `applied`, or it has none. Scripts with no row are not known here at all.
// → { tenants: [{ target, scripts: [{ script, outcome, sha256, finished_at }] }], behind: [{ script, on: [slug], missing: [{ slug, why }] }], versions: [{ script, slugs }] }
function behindOf(tenantRows, ledgerRows) {
  const live = plan(tenantRows).selected;
  const latest = new Map(live.map((t) => [t.id, new Map()]));
  for (const r of [...ledgerRows].sort((a, b) => Number(a.id) - Number(b.id))) {
    const mine = latest.get(Number(r.tenant_id));
    if (mine) mine.set(String(r.script), { script: String(r.script), outcome: String(r.outcome), sha256: String(r.script_sha256), finished_at: stamp(r.finished_at) });
  }
  const tenants = live.map((t) => ({ target: t, scripts: [...latest.get(t.id).values()].sort((a, b) => (a.script < b.script ? -1 : a.script > b.script ? 1 : 0)) }));
  const scripts = [...new Set(tenants.flatMap((t) => t.scripts.filter((s) => s.outcome === 'applied').map((s) => s.script)))].sort();
  const behind = [];
  const versions = [];
  for (const script of scripts) {
    const on = [];
    const missing = [];
    const shas = new Set();
    for (const t of tenants) {
      const s = t.scripts.find((x) => x.script === script);
      if (s && s.outcome === 'applied') { on.push(t.target.slug); shas.add(s.sha256); } else missing.push({ slug: t.target.slug, why: s ? `its last run ${s.outcome === 'timeout' ? 'was stopped at the time limit' : 'failed'}` : 'no run recorded' });
    }
    if (missing.length) behind.push({ script, on, missing });
    if (shas.size > 1) versions.push({ script, slugs: on });
  }
  return { tenants, behind, versions };
}

// The `migrations` verb's data. Read-only. → { table: false } | { table: true, problem } | { table: true, ...behindOf() }
async function report(conn, { masterDb = DEFAULT_MASTER, script = null } = {}) {
  const ctx = context(conn, masterDb);
  let rel = null;
  if (script !== null) {
    const named = scriptPath(script);
    if (named.problem) return { table: true, problem: named.problem };
    rel = named.rel;
  }
  if (!(await ledgerThere(ctx))) return { table: false };
  const tenantRows = await ctx.send(`SELECT id, slug, db_name, status FROM ${ctx.m}.\`tenants\` ORDER BY id`);
  const ledgerRows = await ctx.send(
    `SELECT id, tenant_id, script, script_sha256, outcome, finished_at FROM ${ctx.m}.${q(LEDGER)}${rel === null ? '' : ' WHERE script = ?'} ORDER BY id`, rel === null ? [] : [rel]);
  return { table: true, script: rel, ...behindOf(tenantRows, ledgerRows) };
}

module.exports = Object.freeze({
  migrate, recent, report, behindOf, plan, judgeRequest, scriptPath, resolveScript, takesSchemaFromEnv, readsPortFromEnv, hasApplyMode, usesAppModules, testUrlNames,
  childEnv, childArgv, portOf, runChild,
  DENIED_SCRIPTS, DB_URL_ENV, SIGNALS, OWNED_ARGS, SCRIPT_RE, WALKED, OUTCOMES, LEDGER, LEDGER_SCRIPT, DEFAULT_MASTER, DEFAULT_TIMEOUT_S,
});
