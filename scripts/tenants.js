#!/usr/bin/env node
// scripts/tenants.js
//
/**
 * The platform's command line over the tenant registry (tenancy T8e): a thin
 * wrapper around services/platform/provisionTenant.js — the code a console
 * button would call. Run by hand, as root through the Auth Proxy; the
 * request-serving app never holds an account that can do this. The steps and
 * who does each today: ref/TENANCY_RUNBOOK.md.
 *
 * ── VERBS ────────────────────────────────────────────────────────────────────
 *   list                                 every tenant row
 *   status <slug>                        one tenant: row, hosts, ledger, its
 *                                        document, uploads and comms-archive
 *                                        buckets, which credentials are
 *                                        stored (never a value); a `note:` line
 *                                        for a seeded users row whose user_type
 *                                        is not the seed's (said, never changed);
 *                                        the tenant's last 10 migration ledger
 *                                        rows
 *   provision --slug <s> --db <schema> --app-host <name> --timezone <zone>
 *             [--host <name>:<app|public|portal>]… [--id <n>]
 *             [--alert-email <a,b>] [--doc-bucket <name>]
 *             [--i-know-second-row] [--apply]
 *                                        CHECK by default (SELECTs only): the
 *                                        plan; the registry's second row is a
 *                                        WARNING there. --apply first checks
 *                                        every step and writes nothing if one
 *                                        cannot work, then runs the steps that
 *                                        are not done and resumes a run that
 *                                        stopped; it refuses the second row
 *                                        without --i-know-second-row (typed by
 *                                        the operator: no "Next:" line carries
 *                                        it). Prints — never runs — the CREATE
 *                                        USER / GRANT statements of the
 *                                        tenant's three accounts.
 *   store-credentials <slug> [--stdin] [--apply]
 *                                        after the accounts exist. CHECK by
 *                                        default: proves that each account
 *                                        logs in to the tenant's database with
 *                                        the password given and says what
 *                                        would be stored or replaced. --apply
 *                                        encrypts the three passwords into
 *                                        tenant_credentials.
 *   activate <slug> [--apply]            provisioning → active (and suspended →
 *                                        active); refuses unless the ledger is
 *                                        complete and all three credentials are
 *                                        stored
 *   suspend <slug> [--apply]             active → suspended
 *   operator-login <slug> --stdin [--apply]
 *                                        lets the platform operator sign in to
 *                                        an active (or suspended) tenant: the
 *                                        seeded operator user gets the password
 *                                        read from stdin and, when disabled, is
 *                                        enabled. CHECK by default: says what
 *                                        would change (a password it has now is
 *                                        REPLACED). Never the implicit tenant.
 *   set-doc-bucket <slug> --doc-bucket <name> [--apply]
 *   set-doc-bucket <slug> --clear [--apply]
 *                                        records which document bucket is the
 *                                        tenant's (the bucket is made first, by
 *                                        the storage runbook), or takes the
 *                                        name away. CHECK by default. Refuses
 *                                        the implicit tenant (its bucket is the service's
 *                                        DOC_BUCKET), a name another tenant
 *                                        holds, and a swap of one name for
 *                                        another (clear first). The implicit
 *                                        tenant's three buckets are not on the
 *                                        registry: a name equal to one of the
 *                                        three bucket names THIS shell's
 *                                        environment holds (DOC_BUCKET,
 *                                        GCS_BUCKET, COMMS_ARCHIVE_BUCKET) is
 *                                        refused, and one `!` line names each
 *                                        of the three it does not hold.
 *                                        `--clear` also works on an abandoned
 *                                        tenant. `provision --doc-bucket`
 *                                        writes it with a NEW tenant's row, and
 *                                        never changes a row that exists; it
 *                                        refuses and warns the same way.
 *   set-uploads-bucket <slug> --uploads-bucket <name> [--apply]
 *   set-uploads-bucket <slug> --clear [--apply]
 *   set-archive-bucket <slug> --archive-bucket <name> [--apply]
 *   set-archive-bucket <slug> --clear [--apply]
 *                                        the same for the tenant's uploads
 *                                        bucket and its comms-archive bucket
 *                                        (tenants.uploads_bucket,
 *                                        tenants.archive_bucket — added by
 *                                        scripts/ycMasterStorageBuckets.js).
 *                                        The name is any bucket name Google
 *                                        Cloud Storage accepts, not the
 *                                        document bucket's prefix. One bucket
 *                                        has ONE holder and ONE kind: a name
 *                                        any row holds in any of the three
 *                                        bucket columns is refused (and by
 *                                        set-doc-bucket too). The implicit
 *                                        tenant's are the service's GCS_BUCKET
 *                                        and COMMS_ARCHIVE_BUCKET; a name
 *                                        equal to one of the three bucket
 *                                        names THIS shell's environment holds
 *                                        is refused, and one `!` line names
 *                                        each of the three it does not hold
 *                                        (this shell is not the service).
 *                                        Whether the bucket exists is not
 *                                        asked: it is made first, by hand.
 *   migrate <script> [--only <slug> | --from <slug>] [--timeout <s>] [--apply]
 *           [-- <arguments handed on to the script>]
 *                                        runs ONE migration script (a file
 *                                        directly in scripts/) on every active
 *                                        and suspended tenant's schema, the implicit
 *                                        first, then by id — each as a child
 *                                        process whose env `database` names that
 *                                        tenant's schema. Without --apply every
 *                                        tenant is run in the script's CHECK
 *                                        mode, also after one fails. --apply
 *                                        stops at the first tenant whose script
 *                                        does not exit 0 and names the command
 *                                        that resumes there (--from). Each child
 *                                        has a time limit (600 s; --timeout).
 *                                        --apply writes one row per tenant to
 *                                        the registry's tenant_migrations (made
 *                                        by scripts/ycMasterMigrationsLedger.js;
 *                                        without the table the run goes on and
 *                                        says that nothing is recorded). The
 *                                        rules: services/platform/migrateTenants.js.
 *                                        Options come BEFORE the `--`.
 *   migrations [--script <path>]         read-only: what the ledger records as
 *                                        applied on each live tenant, and which
 *                                        tenants are BEHIND on a script that is
 *                                        applied on another (NO-GO when any is)
 *   drift [--only <slug>] [--json]       read-only (it refuses --apply), no lock:
 *                                        with --json the output is the JSON
 *                                        document alone and every other line goes
 *                                        to the error stream. Is each active or
 *                                        suspended tenant's schema in step with
 *                                        the implicit tenant's? Reads the server's own
 *                                        description of both (tables, columns,
 *                                        indexes, foreign keys, checks, triggers,
 *                                        views) and prints, per tenant, "in step"
 *                                        or what differs, by class — the first 50,
 *                                        every one with --json. A column a
 *                                        tenant's own custom fields account for
 *                                        is not a difference. NO-GO when a tenant
 *                                        is behind, ahead, holds a custom column
 *                                        no field accounts for, or cannot be
 *                                        read; differing comments alone are a GO.
 *                                        The ledger (`migrations`) says what was
 *                                        RUN through `migrate`; this says what
 *                                        each schema IS. The rules:
 *                                        services/platform/schemaDrift.js.
 *   every verb: [--master <schema>]      the registry schema (default yc_master)
 *
 * ── INPUT THAT IS NOT AN ARGUMENT ────────────────────────────────────────────
 *   IMPLICIT_TENANT_ID     which tenant is the environment-wired ("implicit")
 *                          one: the id lib/tenant.js reads, unset = 1. This
 *                          shell must say what the service says (keep it in
 *                          `.env` once the service has it): every verb judges
 *                          by it — canary order, the five verbs the implicit
 *                          tenant is refused, the drift reference — and every
 *                          verb but `list` first proves it against the
 *                          registry: that id's row must be in the schema this
 *                          shell's `database` names, else NO-GO.
 *   PLATFORM_APP_ZONE      the platform's app zone (provision): a host on it is
 *                          kind 'platform', any other 'custom'. In no committed
 *                          file — this repository is public.
 *   TENANT_APP_PASSWORD, TENANT_RO_PASSWORD, TENANT_REPORT_PASSWORD
 *                          (store-credentials) — or `--stdin`: three lines, in
 *                          that order. NEVER an argument (shell history), never
 *                          printed. TENANT_APP_USER / _RO_USER / _REPORT_USER
 *                          name the accounts when they are not the printed
 *                          `<prefix><id>_<role>`; TENANT_ACCOUNT_PREFIX (default
 *                          `yc_t`) and TENANT_ACCOUNT_HOST (default `%`) shape
 *                          the printed statements.
 *   stdin, ONE line        (operator-login) the operator's new password: 16
 *                          characters at least, 72 bytes at most, no control
 *                          or zero-width character, no white space at either
 *                          end. NEVER an argument, never the environment,
 *                          never printed.
 *   MASTER_CREDENTIALS_KEY the key lib/masterCredentials.js encrypts with — the
 *                          same value the service holds.
 *   admin_host, admin_port, admin_user, admin_password
 *                          the connection, as scripts/ycMasterCreate.js takes
 *                          them (else the `.env` login). The first line printed
 *                          names the server the run is talking to.
 *
 * ── CONVENTIONS ──────────────────────────────────────────────────────────────
 * ONE connection, no default database (every name is written out); no
 * prompts; every statement has a time limit; lock_wait_timeout is set low
 * before anything is written; a verb that writes holds the registry's named
 * lock while it does (a second operator's run is refused, not queued); each
 * verb ends on ONE `GO — …` / `NO-GO — …`
 * line that names the next command. Nothing is ever altered or dropped.
 */
'use strict';

const path = require('path');

const VERBS = ['list', 'status', 'provision', 'store-credentials', 'activate', 'suspend', 'operator-login', 'set-doc-bucket', 'set-uploads-bucket', 'set-archive-bucket', 'migrate', 'migrations', 'drift'];
const FLAGS = { '--only': 1, '--from': 1, '--timeout': 1, '--script': 1, '--master': 1, '--slug': 1, '--db': 1, '--app-host': 1, '--host': 1, '--timezone': 1, '--id': 1, '--alert-email': 1, '--doc-bucket': 1, '--uploads-bucket': 1, '--archive-bucket': 1, '--apply': 0, '--json': 0, '--i-know-second-row': 0, '--stdin': 0, '--clear': 0 };
const SHOWN = /^[A-Za-z0-9_.:,@/+-]*$/;       // an argument is echoed in a "Next:" line only when it is plain

/**
 * argv → { verb, positional: [..], flags: { name: [values] } } or { error }. With a bare `--` in argv (the migrate
 * verb only) also `passthrough`: everything after it, handed on to the script unread.
 */
function parseArgs(argv) {
  const cutAt = argv.indexOf('--');
  const [verb, ...rest] = cutAt < 0 ? argv : argv.slice(0, cutAt);
  if (!VERBS.includes(verb)) return { error: `the verb must be one of: ${VERBS.join(', ')}` };
  if (cutAt >= 0 && verb !== 'migrate') return { error: `${verb} takes nothing after --` };
  const flags = {};
  const positional = [];
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (!a.startsWith('--')) { positional.push(a); continue; }
    if (!(a in FLAGS)) return { error: `unknown option ${SHOWN.test(a) ? a : '(not shown)'} — a password is never an argument` };
    if (FLAGS[a] === 0) { flags[a] = [true]; continue; }
    if (i + 1 >= rest.length || rest[i + 1].startsWith('--')) return { error: `${a} needs a value` };
    (flags[a] = flags[a] || []).push(rest[i + 1]);
    i += 1;
  }
  return cutAt < 0 ? { verb, positional, flags } : { verb, positional, flags, passthrough: argv.slice(cutAt + 1) };
}

const one = (flags, name) => (flags[name] ? flags[name][flags[name].length - 1] : undefined);
const show = (v) => (SHOWN.test(String(v)) ? String(v) : '<value>');

/** The command that comes next for a tenant in this state. */
function nextFor(st, provisioning, base, tail, accountsPrinted) {
  const slug = st.tenant.slug;
  if (st.tenant.id === implicitTenantId()) return `${base} list${tail}`;
  const undone = st.steps.find((s) => s.status !== 'done' && s.name !== 'credentials' && s.name !== 'activate');
  if (undone) return `${base} provision … --apply (step ${undone.name} is ${undone.status})`;
  if (st.credentialRoles.length < provisioning.CREDENTIAL_ROLES.length) {
    return `${accountsPrinted ? 'create the three accounts above' : `create the three accounts (${base} provision … prints them)`}, then: ${base} store-credentials ${slug} --stdin${tail}`;
  }
  if (st.tenant.status !== 'active') return `${base} activate ${slug}${tail}`;
  return `${base} status ${slug}${tail}`;
}

/**
 * The login proof storeCredentials() uses: → async ({ user, password,
 * database }) that connects to the server at host:port AS that account, on
 * that database, reads one row and closes; it throws when the account cannot.
 * It also reads the account's own grants (SHOW GRANTS needs no right): a
 * database-level grant whose schema name THIS server reads as a pattern — an
 * unescaped `_` with partial_revokes = 0 — reaches a neighbour schema too, and
 * is refused (GRANT_IS_A_PATTERN). The printed text never is one; a grant typed
 * by hand, or printed on a server that reads names the other way, can be.
 * Here and not in the service: nothing under services/ opens a connection of
 * its own (tests/tenantSpine.sweep.test.js).
 */
function connectLogin({ host, port } = {}) {
  return async ({ user, password, database }) => {
    const c = await require('mysql2/promise').createConnection({ host, ...(port ? { port } : {}), user, password, database, connectTimeout: 10_000 });
    try {
      const ask = { query: (sql) => c.query({ sql, timeout: 10_000 }) };
      await ask.query('SELECT 1');
      const { grantNaming, patternGrants } = require('./ycMasterCreate');
      const naming = await grantNaming(ask);
      const [held] = await ask.query('SHOW GRANTS');
      const wide = patternGrants(held.map((r) => String(Object.values(r)[0])), naming.literal);
      if (wide.length) throw Object.assign(new Error('a database-level grant on a pattern'), { code: 'GRANT_IS_A_PATTERN', scope: wide[0] });
    } finally { c.destroy(); }
  };
}

/**
 * Run one verb. io: { conn (ONE mysql2 promise connection), log, readStdin
 * (→ Promise<string>), cipher (lib/masterCredentials.js or null), login (the
 * proof that an account logs in: connectLogin below), env, spawn
 * (child_process.spawn — the migrate verb's children) }.
 * → { ok } — the last line logged is the GO / NO-GO line.
 */
// The id of the tenant this process's environment is wired to (lib/tenant.js: env IMPLICIT_TENANT_ID, unset = 1).
const implicitTenantId = () => require('../lib/tenant').rules.IMPLICIT_ID;       // lazy require: `.env` is loaded first
// Every verb that gives a tenant a bucket name, of any kind (provision --doc-bucket, set-doc-bucket,
// set-uploads-bucket, set-archive-bucket): the three env names that hold the implicit tenant's buckets, as THIS shell
// has them. A name equal to one — as typed or lower-cased, as lib/tenant.js reserves them — is refused (problem);
// each one this shell lacks is said (missing): the name is not on the registry, so no check here can see it, and the
// service refuses a row that names it only where ITS environment holds it. This shell's environment is not the service's.
const WIRED_BUCKET_ENV = Object.freeze(['DOC_BUCKET', 'GCS_BUCKET', 'COMMS_ARCHIVE_BUCKET']);
function wiredBucketNames(env, name) {
  const held = WIRED_BUCKET_ENV.map((k) => [k, env[k] === undefined || String(env[k]).trim() === '' ? null : String(env[k]).trim()]);
  const same = held.find(([, v]) => v !== null && (v === name || v.toLowerCase() === name));
  return {
    problem: same ? `that name is the bucket this environment holds for tenant ${implicitTenantId()} (${same[0]}) — one bucket has one holder and one kind` : null,
    missing: held.filter(([, v]) => v === null).map(([k]) => k),
  };
}
// → the problem (a NO-GO: nothing is asked of the registry), or null after saying what could not be compared
function wiredBucketProblem(env, name, log) {
  const wired = wiredBucketNames(env, String(name));
  if (wired.problem === null && wired.missing.length) log(noEnvStorageWarning(wired.missing));
  return wired.problem;
}
const noEnvStorageWarning = (missing) => `  ! WARNING: this shell has no ${missing.join(', ')}, so the name cannot be compared with tenant ${implicitTenantId()}'s ${missing.length === 1 ? 'bucket of that kind' : 'buckets of those kinds'} here — confirm by hand: it must be none of them`;

async function main(argv, io) {
  const { conn, log, env = {} } = io;
  const provisioning = require('../services/platform/provisionTenant');
  const args = parseArgs(argv);
  // `drift --json`: the document is the ONLY thing on the output; every other line (the heading, the verdict, a
  // refusal) goes to the error stream. The exit code is the verdict either way.
  const say = args.verb === 'drift' && args.flags && args.flags['--json'] ? (io.errLog || (() => {})) : log;
  const noGo = (text) => { say(`\nNO-GO — ${text}`); return { ok: false }; };
  const go = (text) => { say(`\nGO — ${text}`); return { ok: true }; };
  if (args.error) return noGo(`${args.error}. Nothing was changed.`);
  const { verb, positional, flags } = args;
  const masterDb = one(flags, '--master') || provisioning.DEFAULT_MASTER;
  const base = 'node scripts/tenants.js';
  const tail = masterDb === provisioning.DEFAULT_MASTER ? '' : ` --master ${show(masterDb)}`;
  const apply = !!flags['--apply'];
  // every verb reads the registry: an account that cannot see it must not be told a tenant, or the registry, is absent
  // (provision asks the same itself, after it has judged the request)
  if (verb !== 'provision') {
    const blind = await provisioning.registryUnseen(conn, { masterDb });
    if (blind) return noGo(`${blind}. Nothing was changed.`);
  }

  // Which tenant is the environment-wired one is this shell's claim (IMPLICIT_TENANT_ID); every verb below judges by
  // it. `list` only prints rows and `migrate` proves the claim itself (services/platform/migrateTenants.js).
  const implicitId = implicitTenantId();
  // (`provision` asks it itself, after the request has been judged: a bad request is refused before anything is read.)
  if (verb !== 'list' && verb !== 'migrate' && verb !== 'provision') {
    const wired = await provisioning.wiredTenantProblem(conn, { masterDb, database: env.database });
    if (wired) return noGo(`${wired}. Nothing was changed. Next: ${base} list${tail}`);
  }

  if (verb === 'list') {
    const rows = await provisioning.list(conn, { masterDb });
    for (const r of rows) log(`  ${r.id}  ${r.slug}  ${r.db_name}  ${r.status}  hosts ${r.active_hosts} active of ${r.hosts}`);
    return go(`${rows.length} tenant(s) in ${masterDb}. Next: ${base} status <slug>${tail}`);
  }

  if (verb === 'provision') {
    const hosts = [];
    for (const h of flags['--app-host'] || []) hosts.push({ hostname: h, role: 'app' });
    for (const h of flags['--host'] || []) {
      const at = h.lastIndexOf(':');
      hosts.push(at < 0 ? { hostname: h, role: null } : { hostname: h.slice(0, at), role: h.slice(at + 1) });
    }
    const idRaw = one(flags, '--id');
    const request = { slug: one(flags, '--slug'), dbName: one(flags, '--db'), hosts, timezone: one(flags, '--timezone'), alertRecipients: one(flags, '--alert-email'), docBucket: one(flags, '--doc-bucket') };
    if (idRaw !== undefined) request.id = /^[0-9]{1,9}$/.test(idRaw) ? Number(idRaw) : NaN;
    const again = [base, 'provision'];
    for (const [name, values] of Object.entries(flags)) {
      if (name === '--apply' || name === '--i-know-second-row') continue;   // the second-row word is typed by the operator, never handed back
      for (const v of values) again.push(v === true ? name : `${name} ${show(v)}`);
    }
    const rerun = again.join(' ');
    log(`provision — ${apply ? 'APPLY' : 'CHECK (read-only)'}; registry schema ${masterDb}`);
    if (request.docBucket !== undefined && String(request.docBucket).trim() !== '') {
      const wired = wiredBucketProblem(env, request.docBucket, log);
      if (wired) return noGo(`${wired}. Nothing was changed. Next: ${base} list${tail}`);
    }
    const r = await provisioning.provision(conn, request, {
      apply, masterDb, log,
      platformZone: String(env.PLATFORM_APP_ZONE || '').trim().toLowerCase() || null,
      allowSecondRow: !!flags['--i-know-second-row'],
      wired: { database: env.database },
    });
    if (!r.ok) {
      if (r.wired) return noGo(`${r.problem}. Nothing was changed. Next: ${base} list${tail}`);
      if (r.failed) return noGo(`${r.problem}. Steps marked ✓ above stay done. Run again to resume: ${rerun} --apply`);
      return noGo(`${r.problem} (above); ${r.ran.length ? `${r.ran.length} step(s) ran before it` : 'nothing was changed'}. Fix it, then: ${rerun}`);
    }
    if (r.pending) return go(`${r.pending} step(s) to run, nothing changed yet${r.warnings.length ? `; ${r.warnings.length} WARNING above — read it: --apply is refused until you add the option it names` : ''}. Next: ${rerun} --apply`);
    const accounts = await provisioning.accountStatements(conn, {
      tenantId: r.tenantId, dbName: request.dbName,
      userHost: env.TENANT_ACCOUNT_HOST || '%', prefix: env.TENANT_ACCOUNT_PREFIX || 'yc_t',
    });
    log('\nThe tenant\'s three accounts (run as root, once; this script does not — each password is a NEW one you generate):');
    for (const s of accounts.statements) log(`  ${s}`);
    for (const n of accounts.notes) log(`  note: ${n}`);
    const now = await provisioning.status(conn, { slug: request.slug, masterDb });
    return go(`tenant ${r.tenantId} (${request.slug}) is provisioned, status ${now.tenant.status} (${r.ran.length ? `${r.ran.length} step(s) ran, end state verified` : 'nothing to do'}). Next: ${nextFor(now, provisioning, base, tail, true)}`);
  }

  if (verb === 'migrate') {
    if (positional.length !== 1) return noGo('migrate takes one script (scripts/<name>.js); options come before the --. Nothing was run.');
    const migrating = require('../services/platform/migrateTenants');
    const r = await migrating.migrate(conn, {
      script: positional[0], only: one(flags, '--only'), from: one(flags, '--from'), timeout: one(flags, '--timeout'), apply, args: args.passthrough || [],
    }, { spawn: io.spawn, log, env, masterDb, ...(io.root ? { root: io.root } : {}), ...(io.now ? { now: io.now } : {}), ...(io.graceMs ? { graceMs: io.graceMs } : {}), ...(io.signals ? { signals: io.signals } : {}) });
    return r.ok ? go(r.verdict) : noGo(r.verdict);
  }

  if (verb === 'migrations') {
    if (positional.length) return noGo('migrations takes no tenant (--script <path> narrows it to one script). Nothing was changed.');
    const migrating = require('../services/platform/migrateTenants');
    const r = await migrating.report(conn, { masterDb, script: one(flags, '--script') === undefined ? null : one(flags, '--script') });
    const ledgerScript = `node ${migrating.LEDGER_SCRIPT}${masterDb === provisioning.DEFAULT_MASTER ? '' : ` --database ${show(masterDb)}`}`;
    if (!r.table) return go(`nothing is recorded: the registry ${masterDb} has no migration ledger yet. Next: ${ledgerScript}`);
    if (r.problem) return noGo(`${r.problem}. Nothing was changed.`);
    log('  the ledger holds only runs made through `tenants.js migrate --apply`: a migration applied before the ledger existed, or by running its script directly, is not in it — a tenant is called behind only on a script recorded applied on another tenant. Whether a tenant\'s schema really lacks something is judged by `node scripts/tenants.js drift`, not here');
    for (const t of r.tenants) {
      log(`  tenant ${t.target.id} (${t.target.slug}), ${t.target.status}: ${t.scripts.length ? `${t.scripts.length} script(s) recorded` : 'none recorded'}`);
      for (const s of t.scripts) log(`    ${s.script}  ${s.outcome}  ${s.finished_at}  sha256 ${s.sha256.slice(0, 12)}…`);
    }
    for (const v of r.versions) log(`  note: ${v.script} is recorded applied as DIFFERENT versions of the file (sha256) on: ${v.slugs.join(', ')}`);
    for (const b of r.behind) log(`  ! BEHIND on ${b.script} (applied on ${b.on.join(', ')}): ${b.missing.map((x) => `${x.slug} — ${x.why}`).join('; ')}`);
    const scripts = new Set(r.tenants.flatMap((t) => t.scripts.filter((x) => x.outcome === 'applied').map((x) => x.script)));
    if (r.behind.length) {
      const first = r.behind[0];
      return noGo(`${r.behind.length} script(s) are applied on one tenant and not on another (above). Nothing was changed. Next: ${base} migrate ${first.script} --only ${first.missing[0].slug}${tail}`);
    }
    return go(`${scripts.size} script(s) recorded applied${r.script ? ` (${r.script} only)` : ''} on ${r.tenants.length} live tenant(s); none is behind. Next: ${base} list${tail}`);
  }

  if (verb === 'drift') {
    if (apply) return noGo('drift only reads: it takes no --apply. Nothing was changed.');
    if (positional.length) return noGo('drift takes no tenant (--only <slug> narrows it to one). Nothing was changed.');
    const drift = require('../services/platform/schemaDrift');
    const PRINTED = 50;
    const only = one(flags, '--only');
    const rows = await provisioning.list(conn, { masterDb });
    // The reference is the IMPLICIT tenant, the one every migration reaches first: its id follows lib/tenant.js.
    const referenceId = implicitId;
    const reference = rows.find((r) => Number(r.id) === referenceId);
    if (!reference) return noGo(`tenant ${referenceId} is not on the registry ${masterDb}: there is nothing to compare with. Nothing was changed.`);
    const walked = rows.filter((r) => Number(r.id) !== referenceId && (r.status === 'active' || r.status === 'suspended'));
    if (only !== undefined && !walked.some((r) => r.slug === only)) return noGo(`--only ${show(only)} names no active or suspended tenant other than tenant ${referenceId}. Nothing was changed. Next: ${base} list${tail}`);
    const targets = only === undefined ? walked : walked.filter((r) => r.slug === only);
    // a failure is said as a code: a database error's text can hold a schema's name
    const codeOf = (e) => { const c = String((e && e.code) || 'ERROR') + (e && typeof e.reason === 'string' ? `:${e.reason}` : ''); return /^[A-Za-z0-9_:.-]{1,80}$/.test(c) ? c : 'ERROR'; };
    let ref;
    try { ref = await drift.read(conn, reference.db_name); } catch (e) { return noGo(`tenant ${referenceId}'s schema could not be read (${codeOf(e)}). Nothing was changed.`); }
    say(`drift — read-only; every tenant's schema against tenant ${referenceId}'s, as the server describes them`);
    const report = [];
    for (const t of targets) {
      const entry = { id: Number(t.id), slug: t.slug, status: t.status, error: null, summary: null, findings: [] };
      try {
        const got = await drift.read(conn, t.db_name);
        entry.findings = drift.diff(ref.snap, got.snap, { refCustom: ref.custom, tenantCustom: got.custom });
        entry.summary = drift.summary(entry.findings);
      } catch (e) { entry.error = codeOf(e); }
      report.push(entry);
      if (flags['--json']) continue;
      const who = `tenant ${entry.id} (${entry.slug}), ${entry.status}`;
      if (entry.error) { log(`  ${who}: could not be read (${entry.error})`); continue; }
      if (!entry.findings.length) { log(`  ${who}: in step`); continue; }
      const sm = entry.summary;
      log(`  ${who}: ${sm.behind} behind, ${sm.ahead} ahead, ${sm.orphans} custom column(s) no field accounts for, ${sm.comments} comment(s) differ`);
      const { shown, more } = drift.cap(entry.findings, PRINTED);
      let cls = null;
      for (const f of shown) {
        if (f.class !== cls) { cls = f.class; log(`    ${cls} (${sm.byClass[cls]})`); }
        log(`      ${f.object} — ${f.detail}`);
      }
      if (more > 0) log(`    … and ${more} more (--json prints every one)`);
    }
    if (flags['--json']) log(JSON.stringify({ reference: `tenant ${referenceId}`, tenants: report }, null, 2));
    const off = report.filter((r) => r.error || r.summary.behind || r.summary.ahead || r.summary.orphans);
    if (off.length) {
      const said = off.map((r) => (r.error ? `${r.slug}: could not be read (${r.error})` : `${r.slug}: ${r.summary.behind} behind, ${r.summary.ahead} ahead${r.summary.orphans ? `, ${r.summary.orphans} custom column(s) no field accounts for` : ''}`));
      return noGo(`${said.join('; ')}. Nothing was changed. Next: ${base} migrations${tail}`);
    }
    const notes = report.filter((r) => r.summary.comments).map((r) => `${r.slug}: ${r.summary.comments}`);
    return go(`${report.length} tenant(s) in step with tenant ${referenceId}${notes.length ? ` (note: comments differ and nothing else — ${notes.join(', ')})` : ''}. Next: ${base} migrations${tail}`);
  }

  const slug = positional[0];
  if (!slug || positional.length !== 1) return noGo(`${verb} takes one tenant slug. Nothing was changed.`);
  const st = await provisioning.status(conn, { slug, masterDb, seedNotes: verb === 'status' });
  if (!st) return noGo(`no tenant with the slug "${show(slug)}" in ${masterDb}. Next: ${base} list${tail}`);
  const who = `tenant ${st.tenant.id} (${st.tenant.slug})`;

  if (verb === 'status') {
    log(`  ${who}: database ${st.tenant.db_name}, status ${st.tenant.status}`);
    for (const h of st.hosts) log(`  host ${h.hostname}  ${h.role}  ${h.kind}  ${h.status}`);
    for (const s of st.steps) log(`  step ${s.name}: ${s.status}`);
    for (const s of st.records || []) log(`  step ${s.name}: ${s.status}`);
    for (const n of st.notes || []) log(`  note: ${n}`);
    if (st.tenant.id === implicitId) log(`  document bucket: the service's DOC_BUCKET (tenant ${implicitId}'s row is not read for it)`);
    else log(`  document bucket: ${st.docBucketColumn ? (st.docBucket === null ? 'none' : st.docBucket) : 'none — this registry has no doc_bucket column yet (node scripts/ycMasterDocBucket.js)'}`);
    for (const [noun, envName, value] of [['uploads bucket', 'GCS_BUCKET', st.uploadsBucket], ['comms-archive bucket', 'COMMS_ARCHIVE_BUCKET', st.archiveBucket]]) {
      if (st.tenant.id === implicitId) log(`  ${noun}: the service's ${envName} (tenant ${implicitId}'s row is not read for it)`);
      else log(`  ${noun}: ${st.storageBucketColumns ? (value === null || value === undefined ? 'none' : value) : 'none — this registry has no uploads_bucket / archive_bucket columns yet (node scripts/ycMasterStorageBuckets.js)'}`);
    }
    log(`  credentials stored for: ${st.credentialRoles.length ? st.credentialRoles.join(', ') : 'none'}`);
    // the tenant's last migration ledger rows: a courtesy like the notes above — a read that fails gives no section
    const led = await require('../services/platform/migrateTenants').recent(conn, { tenantId: st.tenant.id, masterDb });
    if (led && !led.table) log('  migrations: no migration ledger yet (node scripts/ycMasterMigrationsLedger.js)');
    else if (led && !led.rows.length) log('  migrations: none recorded');
    else if (led) for (const r of led.rows) log(`  migration ${r.script}: ${r.outcome}  ${r.finished_at}`);
    return go(`${who} is ${st.tenant.status}. Next: ${nextFor(st, provisioning, base, tail, false)}`);
  }

  if (verb === 'store-credentials') {
    const { cipher } = io;
    if (!cipher) return noGo('lib/masterCredentials.js is not in this build. Nothing was changed.');
    if (typeof cipher.keyState === 'function' && cipher.keyState() !== 'ok') return noGo('MASTER_CREDENTIALS_KEY is not set to a usable key (base64 of 32 bytes — the value the service holds). Nothing was changed.');
    let passwords;
    if (flags['--stdin']) {
      const lines = String(await io.readStdin()).split(/\r?\n/);
      passwords = { app: lines[0], ro: lines[1], report: lines[2] };
    } else passwords = { app: env.TENANT_APP_PASSWORD, ro: env.TENANT_RO_PASSWORD, report: env.TENANT_REPORT_PASSWORD };
    let names;
    try { names = provisioning.accountNames(st.tenant.id, env.TENANT_ACCOUNT_PREFIX || 'yc_t'); } catch (err) { return noGo(`${err.message}. Nothing was changed.`); }
    const credentials = {};
    for (const role of provisioning.CREDENTIAL_ROLES) {
      credentials[role] = { username: env[`TENANT_${role.toUpperCase()}_USER`] || names[role], password: passwords[role] };
    }
    const how = flags['--stdin'] ? ' --stdin' : '';
    log(`store-credentials — ${apply ? 'APPLY' : 'CHECK (read-only)'}; ${who}; registry schema ${masterDb}`);
    const r = await provisioning.storeCredentials(conn, { slug, credentials, cipher, login: io.login, apply, masterDb, log });
    if (!r.ok) return noGo(`${r.problem}. Set TENANT_APP_PASSWORD, TENANT_RO_PASSWORD and TENANT_REPORT_PASSWORD (or --stdin: three lines), then: ${base} store-credentials ${st.tenant.slug}${how}${tail}`);
    if (r.pending) return go(`the three accounts log in; nothing was written. Next: ${base} store-credentials ${st.tenant.slug}${how} --apply${tail}`);
    return go(`the three credentials of ${who} are stored, encrypted, and read back. Next: ${st.tenant.status === 'provisioning' ? `${base} activate ${st.tenant.slug}${tail}` : `${base} status ${st.tenant.slug}${tail}`}`);
  }

  if (verb === 'set-doc-bucket') {
    const clear = !!flags['--clear'];
    const name = one(flags, '--doc-bucket');
    const again = `${base} set-doc-bucket ${st.tenant.slug}${clear ? ' --clear' : ` --doc-bucket ${name === undefined ? '<name>' : show(name)}`}`;
    log(`set-doc-bucket — ${apply ? 'APPLY' : 'CHECK (read-only)'}; ${who}; registry schema ${masterDb}`);
    if (!clear && name !== undefined) {
      const wired = wiredBucketProblem(env, name, log);
      if (wired) return noGo(`${wired}; nothing was changed. Next: ${base} status ${st.tenant.slug}${tail}`);
    }
    const r = await provisioning.setDocBucket(conn, { slug, docBucket: name, clear, apply, masterDb, log });
    if (!r.ok) return noGo(`${r.problem}; ${r.changed ? 'the row WAS written — read it' : 'nothing was changed'}. Next: ${base} status ${st.tenant.slug}${tail}`);
    if (r.pending) return go(`1 change to make, nothing changed yet. Next: ${again} --apply${tail}`);
    return go(`${who} ${clear ? 'has no document bucket' : `has the document bucket ${show(name)}`}${r.changed ? ' (written and read back)' : ' (nothing to do)'}. Next: ${base} status ${st.tenant.slug}${tail}`);
  }

  if (verb === 'set-uploads-bucket' || verb === 'set-archive-bucket') {
    const kind = verb === 'set-uploads-bucket' ? 'uploads' : 'archive';
    const k = provisioning.BUCKETS[kind];
    const clear = !!flags['--clear'];
    const name = one(flags, k.flag);
    const again = `${base} ${verb} ${st.tenant.slug}${clear ? ' --clear' : ` ${k.flag} ${name === undefined ? '<name>' : show(name)}`}`;
    log(`${verb} — ${apply ? 'APPLY' : 'CHECK (read-only)'}; ${who}; registry schema ${masterDb}`);
    if (!clear && name !== undefined) {
      const wired = wiredBucketProblem(env, name, log);
      if (wired) return noGo(`${wired}; nothing was changed. Next: ${base} status ${st.tenant.slug}${tail}`);
    }
    const set = kind === 'uploads' ? provisioning.setUploadsBucket : provisioning.setArchiveBucket;
    const r = await set(conn, { slug, [kind === 'uploads' ? 'uploadsBucket' : 'archiveBucket']: name, clear, apply, masterDb, log });
    if (!r.ok) return noGo(`${r.problem}; ${r.changed ? 'the row WAS written — read it' : 'nothing was changed'}. Next: ${base} status ${st.tenant.slug}${tail}`);
    if (r.pending) return go(`1 change to make, nothing changed yet. Next: ${again} --apply${tail}`);
    return go(`${who} ${clear ? `has no ${k.noun}` : `has the ${k.noun} ${show(name)}`}${r.changed ? ' (written and read back)' : ' (nothing to do)'}. Next: ${base} status ${st.tenant.slug}${tail}`);
  }

  if (verb === 'operator-login') {
    const again = `${base} operator-login ${st.tenant.slug} --stdin`;
    if (!flags['--stdin']) return noGo(`operator-login reads the new password from stdin, one line (never an argument, never the environment). Nothing was changed. Next: ${again}${tail}`);
    // ONE line: its own line end is taken off, anything else in it is judged as it arrived
    const password = String(await io.readStdin()).replace(/\r?\n$/, '');
    log(`operator-login — ${apply ? 'APPLY' : 'CHECK (read-only)'}; ${who}; registry schema ${masterDb}`);
    const r = await provisioning.operatorLogin(conn, { slug, password, apply, masterDb, log });
    if (!r.ok && r.unknown) return noGo(`${r.problem}. Next: ${again}${tail}`);
    if (!r.ok) return noGo(`${r.problem}; ${r.changed ? 'the rows WERE written — read them' : 'nothing was changed'}. Next: ${again}${tail}`);
    if (r.pending) return go(`${r.pending} change(s) to make, nothing changed yet. Next: ${again} --apply${tail}`);
    const host = st.hosts.find((h) => h.role === 'app' && h.status === 'active');
    return go(`the operator of ${who} signs in as "${provisioning.OPERATOR_USERNAME}" with the password given (written, read back, the hash compared). Next: ${host ? `sign in at https://${host.hostname}` : `${base} status ${st.tenant.slug}${tail}`}`);
  }

  const act = verb === 'activate' ? provisioning.activate : provisioning.suspend;
  const rerun = `${base} ${verb} ${st.tenant.slug}${tail}`;
  log(`${verb} — ${apply ? 'APPLY' : 'CHECK (read-only)'}; ${who}; registry schema ${masterDb}`);
  const r = await act(conn, { slug, apply, masterDb, log });
  if (!r.ok) return noGo(`${r.problem}; ${r.changed ? 'the rows WERE written — read them' : 'nothing was changed'}. Next: ${base} status ${st.tenant.slug}${tail}`);
  if (r.pending) return go(`1 change to make, nothing changed yet. Next: ${rerun} --apply`);
  return go(`${who} is ${verb === 'activate' ? 'active' : 'suspended'}${r.changed ? ' (written and read back)' : ' (nothing to do)'}. Next: ${base} status ${st.tenant.slug}${tail}`);
}

/**
 * lib/masterCredentials.js, or null when THAT file is not in this build. A
 * module missing from INSIDE it (a dependency not installed) is an error,
 * never "no cipher".
 */
function loadCipher(load) {
  try { return load(); } catch (e) {
    const first = String(e && e.message).split('\n')[0];
    if (e && e.code === 'MODULE_NOT_FOUND' && /^Cannot find module '\.\.\/lib\/masterCredentials'$/.test(first)) return null;
    throw e;
  }
}

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const adminHost = process.env.admin_host || process.env.host;
  const adminPort = process.env.admin_port ? Number(process.env.admin_port) : undefined;
  const adminUser = process.env.admin_user || process.env.user;
  const adminPass = process.env.admin_password !== undefined ? process.env.admin_password : process.env.password;
  (async () => {
    let conn;
    try {
      for (const [k, v] of Object.entries({ host: adminHost, user: adminUser })) {
        if (!v) throw new Error(`missing connection env "${k}" (is .env present?)`);
      }
      try {
        const { ensureSqlProxy } = require('./ensure-sql-proxy');
        const proxy = await ensureSqlProxy();
        if (proxy && proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      } catch (e) {
        if (/proxy is not working/.test(e.message)) throw e;
        // ensure-sql-proxy is inert without DEV_SQL_PROXY_INSTANCE — ignore.
      }
      console.log(`server ${adminHost}:${adminPort || 3306} as ${adminUser}`);
      conn = mysql.createConnection({ host: adminHost, ...(adminPort ? { port: adminPort } : {}), user: adminUser, password: adminPass, timezone: 'Z', connectTimeout: 15_000 }).promise();
      const cipher = loadCipher(() => require('../lib/masterCredentials'));
      const readStdin = () => new Promise((resolve, reject) => {
        let text = '';
        const timer = setTimeout(() => reject(new Error('nothing arrived on stdin within 30 s')), 30_000);
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (d) => { text += d; });
        process.stdin.on('end', () => { clearTimeout(timer); resolve(text); });
        process.stdin.on('error', (e) => { clearTimeout(timer); reject(e); });
      });
      const login = connectLogin({ host: adminHost, port: adminPort });
      const r = await main(process.argv.slice(2), { conn, log: console.log, errLog: console.error, readStdin, cipher, login, env: process.env, spawn: require('child_process').spawn });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err && err.code ? `${err.code}: ` : ''}${err.message}\n\nNO-GO — could not ${conn ? 'finish' : 'start'}. Nothing was changed unless a ✓ line says so. Run again to resume.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}

module.exports = { main, parseArgs, loadCipher, connectLogin, VERBS };
