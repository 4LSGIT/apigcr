#!/usr/bin/env node
// scripts/frontDoor.js
//
/**
 * Hosts-routes S4b2 — putting the front door in front of a host, in short
 * stages that can each be run again (ref/FRONT_DOOR_RUNBOOK.md is the order
 * and the steps that are Fred's own hands; ref/plans.md "Front door" the why).
 *
 *   node scripts/frontDoor.js check                       read-only: where things stand
 *   node scripts/frontDoor.js deploy  --apply             wrangler deploy of cloudflare/front-door
 *   node scripts/frontDoor.js secret  --apply             the shared secret, both sides (makes one only when none is stored)
 *   node scripts/frontDoor.js rotate  --apply             a NEW shared secret, both sides
 *   node scripts/frontDoor.js host    --apply --host H    the hosts row (role app) for H
 *   node scripts/frontDoor.js host    --public --brand N --apply --host H
 *                                                         the hosts row (role public) for H, a host of brand N
 *   node scripts/frontDoor.js host    --portal [--brand N] --apply --host H
 *                                                         the hosts row (role portal) for H: the client portal of brand N,
 *                                                         or the firm's own without --brand
 *   node scripts/frontDoor.js prove   --host H            read-only: what the origin sees through H
 *   node scripts/frontDoor.js prove   --direct            read-only: what the origin sees with no Worker
 *   (status = check)
 *
 * EVERY STAGE: no prompt; a time limit on every external call; read-only
 * without --apply (it says what --apply would do); asserts the state it
 * expects before it changes anything; a finished stage run again is a GO and
 * writes nothing new; ends on exactly ONE line, `GO — … Next: …` (exit 0) or
 * `NO-GO — …` (exit 1). It never prints a secret, the Cloudflare token, an
 * account id (last 4 characters at most), the origin URL or an email address:
 * every line, the children's output included, goes through one masker.
 *
 * NOT HERE, on purpose (Fred's hands, from the runbook): the Cloud Run env
 * var FRONT_DOOR_MODE, the Worker route, the zone Cache Rule, anything DNS.
 *
 * THREE KINDS OF HOST. An APP host (the staff app, the whole hostname routed)
 * is what the numbered runbook steps are for. A BRAND'S PUBLIC host whose
 * website lives elsewhere has only some PATHS routed to the Worker (zone
 * routes with path patterns): `host --public --brand N` writes its row,
 * `check --host` counts it as routed when a route of that hostname names the
 * Worker, and `prove --host` picks its proofs by the ROLE of the host's active
 * row — for a public row it asks only paths that are routed (runbook, "A
 * brand's public host on someone else's site"). A FIRM's public host is the
 * crossover and is not here. A PORTAL host (role portal) is a hostname of ours
 * that serves the client portal and nothing else (routes/pageLanding.js): the
 * WHOLE hostname goes to the Worker, as an app host's does; `host --portal`
 * writes its row, `check --host` counts it as routed only when a Custom Domain
 * or a route `<host>/*` names the Worker, and `prove --host` asks only paths
 * that exist on a portal host — and before any request carries the session
 * key it reads the routes, asks the keyless question a public host is asked,
 * and holds the host to the portal's allowlist (runbook, "A portal host").
 *
 * CONFIG: --config <path>, default <main checkout>/local/front-door.env where
 * the main checkout is the directory holding this worktree's shared .git
 * (`git rev-parse --git-common-dir`) — so a detached verify worktree finds the
 * one gitignored file without a copy. The path used is printed; there is no
 * second place it looks. Keys: CLOUDFLARE_ACCOUNT_ID (the only account the
 * Worker may go to), FRONT_DOOR_OTHER_ACCOUNT_ID (must differ; masked in
 * every line — it proves nothing by itself), WRANGLER_VERSION (exact),
 * FRONT_DOOR_APP_ZONE (the platform domain app hosts live under). The
 * database comes from .env next to scripts/, as every migration script here.
 *
 * THE WRONG-ACCOUNT GUARD is the zone: FRONT_DOOR_APP_ZONE must be a zone OF
 * the configured account (one GET; Cloudflare names the zone's account).
 * With the two ids swapped in the config file wrangler's login still lists
 * the account, and only this refuses. `check` marks it ✗; `deploy`, `secret`
 * and `rotate` ask before they change anything.
 *
 * THE SECRET (`secret`, `rotate`) — the order ref/plans.md gives: the app's
 * row first, one settings TTL, then the Worker. The wait does NOT mean every
 * instance knows the new value: lib/firmConfig answers from its cache and
 * re-reads only on a request that comes at least 60 s after that instance's
 * own last settings read — and answers that request from the old cache. A
 * first secret with no route loses nothing by that. After a ROTATION, on a
 * firm this small, the Worker's first request to an instance being judged
 * against the old cache (and so taken for a stranger's) is the expected case;
 * the origin re-reading its settings on a mismatch is what makes a rotation
 * seamless (ref/plans.md, before enforce; front-door/lib.js, SETTINGS_WAIT_S).
 * wrangler cannot read a secret back, so nothing here ever asks "does the
 * Worker have it?". Instead:
 *   - `secret` never makes a second secret: with one stored it only sends the
 *     stored one to the Worker again (the same value put twice is harmless).
 *     It is the repair for every half-finished state.
 *   - `rotate` ALWAYS sends the STORED secret to the Worker first — finishing
 *     whatever an earlier run left — and stores a new one (old into
 *     front_door_secret_prev) only when the locked row still holds exactly
 *     the value it has just sent. So what the Worker sends is the current or
 *     the previous slot at every moment, whichever step fails. Between that
 *     put and the rotation it waits 30 s (lib.js WORKER_SPREAD_WAIT_S): a
 *     Cloudflare location still running the Worker's older version may be
 *     sending the value the rotation pushes out of both slots.
 *   - a `rotate` run again within ten minutes of the last new secret makes no
 *     other one: it finishes that one. Young or old is decided once, inside
 *     the write's transaction, from the row it has locked.
 * The value lives in the row and in the Worker and nowhere else; it reaches
 * wrangler on stdin.
 *
 * WHAT WRANGLER IS GIVEN: an environment built from a short allowlist (a
 * shell CLOUDFLARE_API_TOKEN or WRANGLER_* never reaches it), its config by
 * --config (a wrangler.json anywhere above the directory would otherwise
 * outrank wrangler.toml), and a directory whose listing is checked before
 * every call (front-door/lib.js assertWorkerDir). Every --apply stage runs
 * only from a clean checkout of a commit on origin/main.
 *
 * Ctrl-C / SIGTERM / SIGHUP (a closed terminal, a dropped session): the
 * running child's process group is killed, the temp log directory removed,
 * and ONE NO-GO line says what may be half-done.
 *
 * Tests: tests/frontDoorScript.test.js, tests/frontDoorScript.mysql.test.js;
 * the real wrangler against a local stand-in for Cloudflare's API:
 * node scripts/front-door/stubRun.js
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const L = require('./front-door/lib');

const { go, noGo, Stop } = L;
const ROOT = path.join(__dirname, '..');
const WORKER_DIR = path.join(ROOT, 'cloudflare', 'front-door');
const WORKER = 'yc-front-door';
const SERVICE = { name: 'svpcac', region: 'us-east1', project: 'lsg-api-425223' };
const DIAG = '/api/readonly/front-door';
const CMD = 'node scripts/frontDoor.js';
const PUBLIC_RUNBOOK = 'runbook, "A brand\'s public host on someone else\'s site"';
const PORTAL_RUNBOOK = 'runbook, "A portal host"';
// What `prove` asks of a portal host besides the diagnostic route — each is the app's own answer there
// (routes/pageLanding.js portalAllowed / servePortalHost): a page and a script of public/portal, the one
// unauthenticated API read, and paths that are the staff app's everywhere else and a 404 here. The last is
// sent raw: express.static would decode it to the staff shell if the gate let it through.
const PORTAL_PAGE = '/portal/login.html';
const PORTAL_ASSET = '/portal/portal.js';
const PORTAL_BRANDING = '/api/portal/branding';
const PORTAL_404 = Object.freeze(['/login', '/index.html', '/scripts.js', '/api/version', '/api/portal-access-admin/x', '/api/portal/..%2f..%2findex.html']);
const STAGES = ['check', 'status', 'deploy', 'secret', 'rotate', 'host', 'prove'];
const UPLOAD_BYTES = 20 * 1024 * 1024;
const LOG_LIMIT = 1000;
// Not application/octet-stream: a pathless express.raw for that type, mounted by
// another route file, may buffer the body (12 MB cap) before the route sees it.
const PROOF_TYPE = 'application/vnd.yisracase.proof';
const T = { wrangler: 120000, deploy: 180000, gcloud: 60000, git: 30000, http: 20000, upload: 120000 };

// ─────────────────────────────────────────────────────────────────────────────
// Arguments
// ─────────────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const a = { stage: null, apply: false, host: null, config: null, appUrl: null, allowOtherZone: false, direct: false, allowUnlanded: false, public: false, portal: false, brand: null };
  const rest = [...argv];
  while (rest.length) {
    const x = rest.shift();
    const val = (name) => {
      const v = rest.shift();
      if (v == null || v.startsWith('--')) throw new Stop(`${name} needs a value`);
      return v;
    };
    if (x === '--apply') a.apply = true;
    else if (x === '--direct') a.direct = true;
    else if (x === '--allow-other-zone') a.allowOtherZone = true;
    else if (x === '--allow-unlanded') a.allowUnlanded = true;
    else if (x === '--public') a.public = true;
    else if (x === '--portal') a.portal = true;
    else if (x === '--brand') {
      const v = val('--brand');
      if (!/^[1-9]\d{0,8}$/.test(v)) throw new Stop('--brand is a brand id: a positive whole number');
      a.brand = Number(v);
    } else if (x === '--host') a.host = val('--host');
    else if (x === '--config') a.config = val('--config');
    else if (x === '--app-url') a.appUrl = val('--app-url');
    else if (x.startsWith('--')) throw new Stop(`unknown argument ${x.slice(0, 40)}`);
    else if (a.stage == null) a.stage = x;
    else throw new Stop(`one stage at a time — got a second word "${x.slice(0, 40)}"`);
  }
  if (!a.stage) throw new Stop(`name a stage: ${STAGES.join(' | ')}`);
  if (!STAGES.includes(a.stage)) throw new Stop(`unknown stage "${a.stage.slice(0, 40)}" — the stages are ${STAGES.join(' | ')}`);
  if (a.stage === 'status') a.stage = 'check';
  if (a.apply && (a.stage === 'check' || a.stage === 'prove')) throw new Stop(`${a.stage} is read-only and takes no --apply`);
  if (a.direct && a.stage !== 'prove') throw new Stop('--direct belongs to prove');
  if ((a.public || a.brand != null) && a.stage !== 'host') throw new Stop('--public and --brand belong to host');
  if (a.portal && a.stage !== 'host') throw new Stop('--portal belongs to host');
  if (a.portal && a.public) throw new Stop('host takes --portal or --public, not both: a host has one role');
  if (a.public && a.brand == null) throw new Stop('host --public needs --brand <id>: this stage writes a BRAND\'s public host. A firm\'s own public host is not written here — it belongs to the crossover (ref/plans.md, "Front door")');
  if (a.brand != null && !a.public && !a.portal) throw new Stop('--brand goes with --public (a brand\'s public host) or --portal (a brand\'s client portal); an app host belongs to the firm and takes no brand');
  if (a.host != null && !L.isHostname(a.host)) throw new Stop('--host is not a lower-case DNS host name (no scheme, port, path or capitals)');
  if (a.stage === 'host' && !a.host) throw new Stop('host needs --host <hostname>');
  if (a.stage === 'prove' && !a.host && !a.direct) throw new Stop('prove needs --host <hostname> or --direct');
  if (a.stage === 'prove' && a.host && a.direct) throw new Stop('prove takes --host or --direct, not both');
  return a;
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP with a time limit, the path sent as written, no redirect followed
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `body`: a Buffer (sent with content-length) or { stream: Readable } (sent
 * chunked). `rawPath` replaces the URL's path + query verbatim — node's
 * http.request does not normalise it, which fetch would.
 * → { status, headers, body: Buffer }; rejects on a network error or timeout.
 */
function request(url, { method = 'GET', headers = {}, body, family, timeoutMs = T.http, rawPath } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    const h = { 'user-agent': 'yc-front-door-script', ...headers };
    if (Buffer.isBuffer(body)) h['content-length'] = String(body.length);
    const req = mod.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || undefined, method,
      path: rawPath != null ? rawPath : u.pathname + u.search, headers: h, family: family || undefined,
    });
    const timer = setTimeout(() => req.destroy(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
    req.on('response', (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (d) => { size += d.length; if (size <= 4 * 1024 * 1024) chunks.push(d); });
      res.on('error', (e) => { clearTimeout(timer); reject(e); });
      res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }); });
    });
    if (body && body.stream) body.stream.pipe(req);
    else req.end(Buffer.isBuffer(body) ? body : undefined);
  });
}

const json = (r) => { try { return JSON.parse(r.body.toString('utf8')); } catch (_) { return null; } };
const isLoopbackUrl = (u) => u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname);

// ─────────────────────────────────────────────────────────────────────────────
// The context every stage runs in
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Everything a stage touches outside this process comes through `deps`, so a
 * test replaces exactly that: { env, write, runChild, request, sleep, connect }.
 */
function makeContext(args, deps = {}) {
  const env = deps.env || process.env;
  const masker = L.makeMasker();
  const rawWrite = deps.write || ((s) => process.stdout.write(s + '\n'));
  // after an interrupt has printed its verdict, nothing more is printed
  const write = (s) => { if (!live.interrupted) rawWrite(s); };
  const out = (s = '') => String(s).split('\n').forEach((l) => write(masker.mask(L.stripAnsi(l))));
  const run = deps.runChild || L.runChild;
  const req = deps.request || request;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const stub = env.FRONT_DOOR_STUB === '1';
  const workerDir = deps.workerDir || WORKER_DIR;

  // A stand-in for Cloudflare's API and a scratch database belong together
  // and to a rehearsal only; neither may leak into a real run, nor a real
  // database into a rehearsal.
  const base = env.CLOUDFLARE_API_BASE_URL || '';
  if (stub) {
    if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(base)) throw new Stop('FRONT_DOOR_STUB=1 needs CLOUDFLARE_API_BASE_URL on http://127.0.0.1:<port>/');
    if (!env.FRONT_DOOR_TEST_DB_URL) throw new Stop('FRONT_DOOR_STUB=1 needs FRONT_DOOR_TEST_DB_URL — a rehearsal never opens the real database');
    L.assertTestUrl(env.FRONT_DOOR_TEST_DB_URL);
  } else {
    if (base) throw new Stop('CLOUDFLARE_API_BASE_URL is set in the environment — wrangler would talk to something that is not Cloudflare; unset it');
    if (env.FRONT_DOOR_TEST_DB_URL) throw new Stop('FRONT_DOOR_TEST_DB_URL is set without FRONT_DOOR_STUB=1 — unset it');
    if (args.allowUnlanded) throw new Stop('--allow-unlanded is for the rehearsal against the stand-in API only');
  }

  const ctx = {
    args, env, out, masker, run, req, sleep, stub, cfg: null, configPath: null, conn: null,
    uploadBytes: deps.uploadBytes || UPLOAD_BYTES, tmpDirs: new Set(), inFlight: null, workerDir,
  };

  ctx.git = async (gitArgs) => {
    const r = await run('git', ['-C', ROOT, ...gitArgs], { env, timeoutMs: T.git });
    return { ok: r.code === 0 && !r.timedOut, text: r.stdout.trim(), r };
  };

  ctx.loadConfig = async () => {
    if (ctx.cfg) return ctx.cfg;
    let file = args.config;
    if (!file) {
      const g = await ctx.git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
      if (!g.ok || !g.text) throw new Stop('cannot find the main checkout (git rev-parse --git-common-dir failed) — pass --config <path to front-door.env>');
      file = path.join(path.dirname(g.text), 'local', 'front-door.env');
    }
    ctx.configPath = path.resolve(file);
    let cfg;
    try { cfg = L.loadConfig(ctx.configPath); } catch (e) { throw new Stop(e.message); }
    masker.add(cfg.account, { label: 'account', tail: 4 });
    masker.add(cfg.other, { label: 'other account', tail: 4 });
    ctx.cfg = cfg;
    return cfg;
  };

  /** The pinned wrangler, in the Worker's directory, never interactive. */
  ctx.wrangler = async (wArgs, { input, timeoutMs = T.wrangler, show = false } = {}) => {
    const cfg = await ctx.loadConfig();
    // at the moment it has to hold: the directory wrangler is about to read
    L.assertWorkerDir(workerDir);
    const logDir = fs.mkdtempSync(path.join(env.TMPDIR || os.tmpdir(), 'yc-front-door-wlog-'));
    ctx.tmpDirs.add(logDir);
    const childEnv = L.wranglerEnv(env, { account: cfg.account, logDir, rehearsal: stub });
    const filter = show ? masker.lines((l) => { const t = L.stripAnsi(l).trimEnd(); if (t.trim()) write(masker.mask('    │ ' + t)); }) : null;
    ctx.inFlight = wArgs.join(' ');
    let r;
    try {
      // --config: without it wrangler looks for wrangler.json, then .jsonc, then
      // .toml, each in this directory AND every directory above it
      r = await run('npx', ['--yes', `wrangler@${cfg.version}`, '--config', path.join(workerDir, 'wrangler.toml'), ...wArgs], {
        env: childEnv, cwd: workerDir, input: input == null ? '' : input, timeoutMs,
        onChunk: filter ? (_s, d) => filter.push(d) : undefined,
      });
    } finally {
      ctx.inFlight = null;
      fs.rmSync(logDir, { recursive: true, force: true });
      ctx.tmpDirs.delete(logDir);
    }
    if (filter) filter.end();
    r.text = L.stripAnsi(r.stdout + '\n' + r.stderr);
    r.ok = r.code === 0 && !r.timedOut;
    r.notFound = /\[code: 10007\]|\[code: 10090\]|Worker "[^"]+" not found|does not exist on your account/.test(r.text);
    return r;
  };

  /** Why a child failed, safe to print: its last lines, masked. */
  ctx.why = (r) => {
    if (r.timedOut) return `no answer within ${Math.round(r.ms / 1000)} s (killed)`;
    if (r.error) return `could not start: ${r.error}`;
    const tail = L.stripAnsi(r.stdout + '\n' + r.stderr).split('\n').map((l) => l.trim()).filter((l) => l && !/Logs were written|If you think this is a bug|^[─━]+$/.test(l)).slice(-3).join(' / ');
    return masker.mask(`exit ${r.code}${tail ? `: ${tail.slice(0, 400)}` : ''}`);
  };

  ctx.gcloud = async (gArgs, { timeoutMs = T.gcloud } = {}) => {
    const r = await run('gcloud', gArgs, { env: { ...env, CLOUDSDK_CORE_DISABLE_PROMPTS: '1' }, timeoutMs });
    r.ok = r.code === 0 && !r.timedOut;
    return r;
  };

  /** The Cloud Run service as gcloud describes it (read-only), or { error }. */
  ctx.service = async () => {
    if (ctx._service) return ctx._service;
    if (stub) {
      const url = env.FRONT_DOOR_STUB_ORIGIN_URL || '';
      masker.add(url, { label: 'origin' });
      ctx._service = { stub: true, url, urls: [url], env: {} };
      return ctx._service;
    }
    const r = await ctx.gcloud(['run', 'services', 'describe', SERVICE.name, '--region', SERVICE.region, '--project', SERVICE.project, '--format=json']);
    if (!r.ok) { ctx._service = { error: ctx.why(r) }; return ctx._service; }
    let j;
    try { j = JSON.parse(r.stdout); } catch (_) { ctx._service = { error: 'gcloud did not answer JSON' }; return ctx._service; }
    const url = (j.status && j.status.url) || '';
    let urls = [];
    try { urls = JSON.parse(((j.metadata || {}).annotations || {})['run.googleapis.com/urls'] || '[]'); } catch (_) { /* older services have none */ }
    for (const u of [url, ...urls]) {
      masker.add(u, { label: 'origin' });
      try { masker.add(new URL(u).host, { label: 'origin' }); } catch (_) { /* not a URL */ }
    }
    const c = (((j.spec || {}).template || {}).spec || {}).containers || [];
    const envList = (c[0] && c[0].env) || [];
    ctx._service = { url, urls, env: Object.fromEntries(envList.map((e) => [e.name, e.value == null ? '(from a secret)' : e.value])) };
    return ctx._service;
  };

  /** Cloudflare's API, GET only, with wrangler's own token. → { status, body } | { error } */
  ctx.cfGet = async (apiPath) => {
    if (!ctx._token) {
      const r = await ctx.wrangler(['auth', 'token', '--json']);
      let tok = null;
      try { tok = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))).token; } catch (_) { /* below */ }
      if (!r.ok || typeof tok !== 'string' || !tok) return { error: 'wrangler gave no token to read with' };
      masker.add(tok, { label: 'token' });
      ctx._token = tok;
    }
    const baseUrl = stub ? base : 'https://api.cloudflare.com/client/v4';
    try {
      const r = await req(baseUrl.replace(/\/$/, '') + apiPath, { headers: { authorization: 'Bearer ' + ctx._token } });
      return { status: r.status, body: json(r) };
    } catch (e) {
      return { error: e.message };
    }
  };

  ctx.db = async () => {
    if (ctx.conn) return ctx.conn;
    if (deps.connect) { ctx.conn = await deps.connect(); return ctx.conn; }
    const mysql = require('mysql2');
    if (stub) {
      ctx.conn = mysql.createConnection({ uri: env.FRONT_DOOR_TEST_DB_URL, timezone: 'Z', connectTimeout: 15000 }).promise();
      ctx.dbLabel = `the scratch database ${L.TEST_DB}`;
    } else {
      require('dotenv').config({ path: path.join(ROOT, '.env') });
      const { ensureSqlProxy } = require('./ensure-sql-proxy');
      const proxy = await ensureSqlProxy();
      if (proxy.status === 'failed') throw new Stop(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      for (const k of ['host', 'user', 'password', 'database']) {
        if (!process.env[k]) throw new Stop(`missing env var "${k}" (is .env present next to scripts/?)`);
      }
      masker.add(process.env.password, { label: 'db password' });
      ctx.conn = mysql.createConnection({
        host: process.env.host, user: process.env.user, password: process.env.password,
        database: process.env.database, timezone: 'Z', connectTimeout: 15000,
      }).promise();
      ctx.dbLabel = 'the database of .env (production)';
    }
    await ctx.conn.query('SET SESSION max_execution_time = 15000');   // SELECTs only
    await L.sessionSetup(ctx.conn);
    return ctx.conn;
  };

  ctx.close = async () => {
    if (ctx.conn && !deps.connect) await ctx.conn.end().catch(() => {});
    ctx.conn = null;
  };

  /**
   * The app's own URL: the app_url row of the database the script is
   * connected to — the only place it comes from. `--app-url` may repeat it
   * and is refused when it says anything else: `prove` sends a session key
   * there. In a rehearsal it is FRONT_DOOR_STUB_APP_URL, and must be loopback.
   */
  ctx.appUrl = async () => {
    if (ctx._appUrl) return ctx._appUrl;
    const originOf = (u) => { try { return new URL(u); } catch (_) { return null; } };
    let parsed;
    if (stub) {
      parsed = originOf(env.FRONT_DOOR_STUB_APP_URL || '');
      if (!parsed || !isLoopbackUrl(parsed)) throw new Stop('a rehearsal talks to this machine only: FRONT_DOOR_STUB_APP_URL must be http on 127.0.0.1 or localhost');
    } else {
      const conn = await ctx.db();
      const [rows] = await conn.query("SELECT `value` AS v FROM app_settings WHERE `key` = 'app_url'");
      parsed = originOf(rows[0] && rows[0].v ? String(rows[0].v).trim() : '');
      if (!parsed) throw new Stop('the app URL is not known: the app_url row is empty or not a URL');
      if (parsed.protocol !== 'https:') throw new Stop('the app URL (the app_url row) must be https');
    }
    if (args.appUrl) {
      const given = originOf(args.appUrl);
      if (!given || given.origin !== parsed.origin) throw new Stop('--app-url is not the app this database names in its app_url row — nothing was sent there. Leave --app-url out');
    }
    ctx._appUrl = parsed.origin;
    return ctx._appUrl;
  };

  return ctx;
}

// ─────────────────────────────────────────────────────────────────────────────
// Facts several stages read
// ─────────────────────────────────────────────────────────────────────────────

/** wrangler runs, is the pinned version, and its login lists the one account. Throws Stop. */
async function assertWrangler(ctx) {
  const cfg = await ctx.loadConfig();
  const v = await ctx.wrangler(['--version']);
  const got = (/(\d+\.\d+\.\d+)/.exec(v.stdout) || [])[1];
  if (!v.ok || got !== cfg.version) throw new Stop(`wrangler@${cfg.version} did not run as that version (${v.ok ? `it says ${got || 'nothing'}` : ctx.why(v)})`);
  const w = await ctx.wrangler(['whoami', '--json']);
  let who = null;
  try { who = JSON.parse(w.stdout.slice(w.stdout.indexOf('{'))); } catch (_) { /* below */ }
  if (!w.ok || !who || who.loggedIn !== true) throw new Stop(`wrangler is not logged in (${w.ok ? 'whoami says so' : ctx.why(w)}) — run \`npx wrangler@${cfg.version} login\` in a terminal`);
  const ids = (who.accounts || []).map((a) => String(a.id).toLowerCase());
  if (!ids.includes(cfg.account)) throw new Stop(`wrangler's login does not list the configured account (${ctx.masker.mask(cfg.account)}) — it lists ${ids.length} other(s)`);
  const toml = fs.readFileSync(path.join(ctx.workerDir, 'wrangler.toml'), 'utf8');
  if (/^\s*account_id\s*=/m.test(toml)) throw new Stop('cloudflare/front-door/wrangler.toml names an account_id — the account comes from the config file only');
  if (/^\s*(routes?|\[\[routes\]\])\s*=?/m.test(toml)) throw new Stop('cloudflare/front-door/wrangler.toml names a route — routes are added per host by hand; wrangler would REPLACE every route of the Worker with the file\'s');
  if (!/^\s*workers_dev\s*=\s*false\s*$/m.test(toml) || !/^\s*preview_urls\s*=\s*false\s*$/m.test(toml)) throw new Stop('cloudflare/front-door/wrangler.toml must say workers_dev = false and preview_urls = false');
  return { version: got, accounts: ids.length, authType: who.authType || 'unknown' };
}

/**
 * What runs is what landed: a clean checkout of a commit on origin/main.
 * Every --apply stage calls this before it changes anything (the script and
 * the Worker's directory are part of that tree). → the short HEAD. Throws Stop.
 */
async function assertLandedTree(ctx, what) {
  const head = await ctx.git(['rev-parse', '--short', 'HEAD']);
  if (!head.ok) throw new Stop('git rev-parse failed — is this a checkout?');
  if (ctx.stub && ctx.args.allowUnlanded) {
    ctx.out(`  ! ${head.text}: not checked against git (--allow-unlanded, rehearsal only)`);
    return head.text;
  }
  // wrangler leaves a build directory behind (.wrangler/); it is not part of the tree
  const dirty = await ctx.git(['status', '--porcelain', '--', '.', ':(exclude)cloudflare/front-door/.wrangler']);
  if (!dirty.ok) throw new Stop('git status failed');
  if (dirty.text) throw new Stop(`this checkout (${head.text}) has uncommitted changes — ${what} only from a clean checkout of a landed commit; nothing was changed`);
  const f = await ctx.git(['fetch', '--quiet', 'origin', 'main']);
  if (!f.ok) throw new Stop('git fetch origin main failed — cannot tell whether this commit is on main; nothing was changed');
  // the remote-tracking ref by its full name: a local branch or tag named origin/main cannot stand in for it
  const anc = await ctx.git(['merge-base', '--is-ancestor', 'HEAD', 'refs/remotes/origin/main']);
  if (!anc.ok) throw new Stop(`this checkout (${head.text}) is not on origin/main — ${what} only what has landed; nothing was changed`);
  ctx.out(`  ✓ a clean checkout of ${head.text}, which is on origin/main`);
  return head.text;
}

/**
 * The wrong-account guard: FRONT_DOOR_APP_ZONE is a zone OF the configured
 * account. One read-only GET, asked for by name and account, and the answer's
 * own `account.id` compared too. wrangler's login listing the account proves
 * nothing (it lists every account of the login): with the two ids swapped in
 * the config file this is the only thing that differs.
 * → { ok: true } | { ok: false, why }   (why is safe to print)
 */
async function accountZone(ctx) {
  const cfg = await ctx.loadConfig();
  if (!cfg.zone) return { ok: false, why: `FRONT_DOOR_APP_ZONE is not in ${ctx.configPath} — without it nothing shows that the configured account is the right one; add the line FRONT_DOOR_APP_ZONE=<the platform domain app hosts live under>` };
  const z = await ctx.cfGet(`/zones?name=${encodeURIComponent(cfg.zone)}&account.id=${cfg.account}`);
  if (z.error || !z.body || z.body.success !== true || !Array.isArray(z.body.result)) {
    return { ok: false, why: `Cloudflare did not say whether the zone ${cfg.zone} is in the configured account (${z.error || 'HTTP ' + z.status})` };
  }
  const hit = z.body.result.filter((r) => r && r.name === cfg.zone);
  if (!hit.length) return { ok: false, why: `the zone ${cfg.zone} is NOT a zone of the configured account (${cfg.account}) — CLOUDFLARE_ACCOUNT_ID in ${ctx.configPath} names the wrong account` };
  if (String((hit[0].account || {}).id || '').toLowerCase() !== cfg.account) {
    return { ok: false, why: `Cloudflare lists the zone ${cfg.zone} under another account than the configured one (${cfg.account})` };
  }
  return { ok: true };
}

/** The guard as a precondition of a stage that changes something. Throws Stop. */
async function assertAccountZone(ctx) {
  const az = await accountZone(ctx);
  if (!az.ok) throw new Stop(`${az.why} — nothing was changed`);
  ctx.out(`  ✓ the zone ${ctx.cfg.zone} is a zone of the configured account`);
}

/** → { deployed: false } | { deployed: true, secrets: [names], versions: n } ; throws Stop when it cannot tell. */
async function workerState(ctx) {
  const s = await ctx.wrangler(['secret', 'list', '--format', 'json']);
  if (!s.ok) {
    if (s.notFound) return { deployed: false, secrets: [] };
    throw new Stop(`could not ask Cloudflare whether the Worker exists (${ctx.why(s)})`);
  }
  let names;
  try { names = JSON.parse(s.stdout.slice(s.stdout.indexOf('['))).map((x) => x.name); } catch (_) {
    throw new Stop('wrangler secret list did not answer JSON');
  }
  return { deployed: true, secrets: names };
}

/**
 * Routes of the zone, the Custom Domains of `host` (or of the zone when no
 * host is asked about), and the Worker's workers.dev switch — by API GET.
 * A Custom Domain makes the Worker the origin of the whole hostname; it is the
 * other way a host reaches the Worker, and no zone route lists it.
 */
async function cloudflareTriggers(ctx, host) {
  const cfg = await ctx.loadConfig();
  const res = { zone: null, routes: null, domains: null, subdomain: null, notes: [] };
  const sub = await ctx.cfGet(`/accounts/${cfg.account}/workers/scripts/${WORKER}/subdomain`);
  if (sub.error || !sub.body) res.notes.push(`workers.dev state unread (${sub.error || 'HTTP ' + sub.status})`);
  else if (sub.body.success) res.subdomain = { enabled: !!sub.body.result.enabled, previews: !!sub.body.result.previews_enabled };
  const zoneName = cfg.zone && host && L.isUnderZone(host, cfg.zone) ? cfg.zone : (host ? host.split('.').slice(-2).join('.') : cfg.zone);
  if (!zoneName) { res.notes.push('no zone to look in (FRONT_DOOR_APP_ZONE unset)'); return res; }
  const z = await ctx.cfGet(`/zones?name=${encodeURIComponent(zoneName)}&account.id=${cfg.account}`);
  if (z.error || !z.body || !z.body.success || !Array.isArray(z.body.result)) { res.notes.push(`zone ${zoneName} unread (${z.error || 'HTTP ' + z.status})`); return res; }
  if (!z.body.result.length) { res.notes.push(`zone ${zoneName} is not in the configured account`); return res; }
  // [docs 2026-12-10, List Zones: result[].name, result[].status = initializing | pending | active | moved]
  const zr = z.body.result.find((x) => x && x.name === zoneName);
  if (!zr) { res.notes.push(`zone ${zoneName} unread (Cloudflare answered with another zone's name)`); return res; }
  if (zr.status !== 'active') { res.notes.push(`zone ${zoneName} is "${String(zr.status).slice(0, 20)}" at Cloudflare, not active — its routes do nothing, so nothing of it counts as read`); return res; }
  res.zone = { name: zoneName, id: zr.id, plan: (zr.plan || {}).name || null };
  // [docs 2026-12-09: GET /accounts/:id/workers/domains, filters hostname / zone_id; result[].hostname / .service]
  const dm = await ctx.cfGet(`/accounts/${cfg.account}/workers/domains?${host ? `hostname=${encodeURIComponent(host)}` : `zone_id=${res.zone.id}`}`);
  if (dm.error || !dm.body || !dm.body.success || !Array.isArray(dm.body.result)) res.notes.push(`custom domains of ${zoneName} unread (${dm.error || 'HTTP ' + dm.status})`);
  else res.domains = dm.body.result.map((x) => ({ hostname: String(x.hostname || '').toLowerCase(), service: x.service || null }));
  const r = await ctx.cfGet(`/zones/${res.zone.id}/workers/routes`);
  if (r.error || !r.body || !r.body.success || !Array.isArray(r.body.result)) { res.notes.push(`routes of ${zoneName} unread (${r.error || 'HTTP ' + r.status})`); return res; }
  res.routes = r.body.result.map((x) => ({ pattern: x.pattern, script: x.script || null }));
  return res;
}

/** The routes whose pattern covers `host` — an exact host or a leading wildcard (lib routeCoversHost). */
const routesFor = (routes, host) => (routes || []).filter((r) => L.routeCoversHost(r.pattern, host));

/**
 * Who answers the WHOLE of an app or a portal host, from Cloudflare's lists. Pure.
 *   whole         routes naming the Worker that take every https request of the host (`<host>/*`, or a wildcard hostname's `/*`)
 *   exact         one of them is the host's own `<host>/*`
 *   part          routes naming the Worker that take only some of the host's paths
 *   wins / loses  routes covering the host, on any path, that name another Worker or none: `loses` are the ones our exact
 *                 `<host>/*` is known to outrank (lib exactRouteOutranks); every other is not known to lose
 *   domain        the host is a Custom Domain of the Worker;  otherDomains  Custom Domains of the host naming anything else
 */
function wholeHostState(routes, domains, host) {
  const mine = host ? routesFor(routes, host) : [];
  const whole = mine.filter((r) => r.script === WORKER && L.routeCoversWholeHost(r.pattern, host));
  // "exact" is our `<host>/*` written with no scheme: one with https:// leaves http to whatever else covers the host.
  const exact = whole.some((r) => { const s = L.routeSplit(r.pattern); return s.scheme === '' && s.host === host; });
  // Somebody else's routes are read with the OVER-matching reader (every doubt is a yes: a port, a trailing dot,
  // a scheme we do not know, a pattern that cannot be read) — routesFor's strict reader would not see those at all.
  const foreign = host ? (routes || []).filter((r) => r.script !== WORKER && L.routeMightTake(r.pattern, host, '/')) : [];
  const loses = exact ? foreign.filter((r) => L.exactRouteOutranks(r.pattern)) : [];
  const dmine = host ? (domains || []).filter((d) => d.hostname === host) : [];
  return {
    whole, exact, loses, wins: foreign.filter((r) => !loses.includes(r)), part: mine.filter((r) => r.script === WORKER && !whole.includes(r)),
    domain: dmine.some((d) => d.service === WORKER), otherDomains: dmine.filter((d) => d.service !== WORKER),
  };
}

/**
 * The routes covering a PUBLIC host, sorted by what they mean there. Pure.
 *   ours       an expected path route (lib PUBLIC_ROUTE_PATHS) naming the Worker
 *   foreign    an expected path route naming another Worker or none — to repoint
 *   extraOurs  any other covering route naming the Worker: `<host>/*`, the root,
 *              a wildcard hostname, a wider path — pages of the brand's own site
 *   overlap    not ours, not expected, but matching URLs an expected route matches
 *   other      everything else: the brand's own business
 *   missing    the expected paths no route of which names the Worker
 */
function publicRouteState(routes, host) {
  const st = { ours: [], foreign: [], extraOurs: [], overlap: [], other: [] };
  for (const r of routesFor(routes, host)) {
    const path = L.expectedPublicRoute(r.pattern, host);
    if (path) (r.script === WORKER ? st.ours : st.foreign).push({ ...r, path });
    else if (r.script === WORKER) st.extraOurs.push(r);
    else (L.PUBLIC_ROUTE_PATHS.some((p) => L.routePathsOverlap(L.routeSplit(r.pattern).path, p)) ? st.overlap : st.other).push(r);
  }
  st.missing = L.PUBLIC_ROUTE_PATHS.filter((p) => !st.ours.some((r) => r.path === p));
  return st;
}

/**
 * What `check` says comes next, from the facts it gathered. Pure.
 * st: { accountProven, host, worker: { deployed }, secretSet, workerReady, mode, hosts, routed, log: { unread, incomplete } }
 */
function nextStep(st) {
  const hostArg = st.host || '<hostname>';
  if (st.accountProven !== true) return noGo('the platform zone was not shown to be a zone of the configured account — no stage runs until it is (the "account guard" line).');
  if (!st.worker || !st.worker.deployed) return go('ready for the deploy stage (the Worker does not exist yet).', `${CMD} deploy --apply`);
  if (!st.secretSet || !st.workerReady) return go('ready for the secret stage.', `${CMD} secret --apply`);
  if (st.mode == null) return go('the Worker and the secret are in place; the mode could not be read (gcloud).', 'log gcloud in and run check again');
  if (st.mode === 'off') {
    // `accept` is decided on what mode off logged; an unread log is not "nothing logged"
    if (st.log && st.log.unread) return noGo(`the Worker and the secret are in place and the app runs mode off, but the off-mode log was not read (${st.log.unread}). Runbook step 4 (accept) waits on that log: put it right and run ${CMD} check again.`);
    if (st.log && st.log.incomplete) return noGo(`the Worker and the secret are in place and the app runs mode off, but the off-mode log is incomplete (${st.log.incomplete}). Runbook step 4 (accept) waits on a complete log: find what sends those headers (the pairs that were logged are above), then run ${CMD} check again.`);
    return go('the Worker and the secret are in place; the app still runs mode off.', `Fred: runbook step 4 (FRONT_DOOR_MODE=accept on the service), then ${CMD} check`);
  }
  const row = (st.hosts || []).find((h) => h.status === 'active' && h.hostname === hostArg);
  const role = row ? L.roleOf(row) : null;
  if (row && !L.HOST_ROLES.includes(role)) return noGo(`the hosts row of ${hostArg} has role '${String(row.role).slice(0, 40)}' — not app, public or portal: the app serves no such host and this script will not guess what it is. Correct the row.`);
  if (!row) return go(`mode ${st.mode}; no hosts row for the host yet.`, `${CMD} host --apply --host ${hostArg} (an app host under the platform domain), or ${CMD} host --public --brand <id> --host ${hostArg} (a brand's public host), or ${CMD} host --portal [--brand <id>] --host ${hostArg} (a client-portal host)`);
  if (role === 'portal') {
    // the WHOLE hostname or nothing: the portal keeps its login token in the browser, so whatever answers any path of
    // this origin can read it. st.unread: false only when both the routes and the Custom Domains were read
    if (st.unread !== false) return go(`mode ${st.mode}, ${hostArg} is a portal host; its routes or its Custom Domains were not read (the ! line above).`, `put that right, then ${CMD} check --host ${hostArg}`);
    if (st.routed !== true) return go(`mode ${st.mode}, ${hostArg} is a portal host; the whole hostname does not go to the Worker yet (no Custom Domain and no route ${hostArg}/* names it).`, `Fred: ${PORTAL_RUNBOOK} (the Cache Rule, then the Custom Domain or the route ${hostArg}/*), then ${CMD} check --host ${hostArg}`);
    return go(`mode ${st.mode}, ${hostArg} is a portal host and the whole hostname goes to the Worker.`, `${CMD} prove --host ${hostArg}`);
  }
  if (role === 'public') {
    // only some paths of a public host are routed, each by a route of its own; a Custom Domain would take the brand's whole site
    // st.missing: the expected path routes (lib PUBLIC_ROUTE_PATHS) that do not name the Worker; not a list = the routes were not read
    const all = L.PUBLIC_ROUTE_PATHS.length;
    if (!Array.isArray(st.missing)) return go(`mode ${st.mode}, ${hostArg} is a public host; its routes were not read (the ! line above).`, `put that right, then ${CMD} check --host ${hostArg}`);
    if (st.missing.length === all) return go(`mode ${st.mode}, ${hostArg} is a public host; none of its ${all} expected routes exists.`, `Fred: ${PUBLIC_RUNBOOK} (the Cache Rule, then the path routes), then ${CMD} check --host ${hostArg}`);
    if (st.missing.length) return go(`mode ${st.mode}, ${hostArg} is a public host; ${st.missing.length} of its ${all} expected routes do not exist: ${st.missing.map((p) => hostArg + p).join(', ')}.`, `Fred: ${PUBLIC_RUNBOOK}, step (c) — add them, each to ${WORKER}, then ${CMD} check --host ${hostArg}`);
    return go(`mode ${st.mode}, ${hostArg} is a public host and all ${all} of its expected routes name the Worker.`, `${CMD} prove --host ${hostArg}`);
  }
  if (st.unread === true) return go(`mode ${st.mode}, ${hostArg} is an app host; its routes or its Custom Domains were not read (the ! line above).`, `put that right, then ${CMD} check --host ${hostArg}`);
  // an app host is the Worker's as a whole or not at all: path routes leave every other path to whatever the DNS record names
  if (!st.routed && st.part) return go(`mode ${st.mode}, ${hostArg} is an app host; only some of its paths are routed to the Worker (the ! line above) — the whole hostname does not go to it yet.`, `Fred: runbook step 7 (a Custom Domain or the route ${hostArg}/*), then ${CMD} check --host ${hostArg}`);
  if (!st.routed) return go(`mode ${st.mode}, ${hostArg} is an app host; the Worker has neither a route nor a Custom Domain for it.`, `Fred: runbook steps 6 and 7 (the Cache Rule, then the route ${hostArg}/*), then ${CMD} check --host ${hostArg}`);
  return go(`mode ${st.mode}, ${hostArg} is routed to the Worker.`, `${CMD} prove --host ${hostArg}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// check
// ─────────────────────────────────────────────────────────────────────────────

async function stageCheck(ctx) {
  const { out, args } = ctx;
  const rows = [];
  const row = (what, value, mark = ' ') => { rows.push([mark, what, value]); };
  const st = {};
  let cfg;

  // 1. config + wrangler — without these nothing else can be trusted
  cfg = await ctx.loadConfig();
  row('config file', `${ctx.configPath} (account ${ctx.masker.mask(cfg.account)}, wrangler ${cfg.version}, app zone ${cfg.zone || 'NOT SET'})`, cfg.zone ? '✓' : '!');
  const w = await assertWrangler(ctx);
  row('wrangler', `${w.version}, logged in (${w.authType}), lists the configured account among ${w.accounts}`, '✓');
  const az = await accountZone(ctx);
  st.accountProven = az.ok;
  row('account guard', az.ok ? `the zone ${cfg.zone} is a zone of the configured account` : az.why, az.ok ? '✓' : '✗');

  // 2. the live app
  let appUrl = null;
  try { appUrl = await ctx.appUrl(); } catch (e) { row('app URL', e.message, '✗'); }
  if (appUrl) {
    try {
      const v = json(await ctx.req(appUrl + '/api/version'));
      st.commit = v && v.commit ? String(v.commit) : null;
      row('live app', `${new URL(appUrl).host} runs commit ${st.commit ? st.commit.slice(0, 7) : 'unknown'}`, st.commit ? '✓' : '!');
      if (st.commit && !ctx.stub) {
        const anc = await ctx.git(['merge-base', '--is-ancestor', 'e38b21e', st.commit]);
        st.hasOrigin = anc.ok;
        row('origin half (lib/frontDoor + x-yc-client-ip, S4b1)', anc.ok ? 'in the live commit' : 'NOT provable from this checkout (commit unknown here — git fetch) or not live', anc.ok ? '✓' : '!');
      }
      const d = await ctx.req(appUrl + DIAG);
      st.diag = d.status === 401;
      row('diagnostic route ' + DIAG, st.diag ? 'live (answers 401 without a key)' : d.status === 404 ? 'NOT live (404) — prove cannot run yet' : `answers ${d.status} without a key (401 = live, 404 = not deployed) — prove may not run`, st.diag ? '✓' : '!');
    } catch (e) {
      row('live app', `no answer (${e.message})`, '✗');
    }
  }

  // 3. Cloud Run: the mode by env, read-only
  const svc = await ctx.service();
  if (svc.error) {
    row('Cloud Run service', `unread — gcloud: ${svc.error}. Continuing without it`, '!');
  } else if (!svc.stub) {
    const m = svc.env.FRONT_DOOR_MODE;
    st.envMode = m == null ? null : String(m).trim().toLowerCase();
    row('FRONT_DOOR_MODE (env, wins)', m == null ? 'unset' : `"${m}"`, ' ');
    if (svc.env.FRONT_DOOR_SECRET != null) row('FRONT_DOOR_SECRET (env)', 'SET on the service — it is the secret while the row is empty; the row replaces it', '!');
    row('service URL', `gcloud gives ${svc.urls.length || 1} URL(s) for the service (not shown)`, '✓');
  }

  // 4. the database
  const conn = await ctx.db();
  await L.assertSettingsShape(conn);
  const [srows] = await conn.query(
    "SELECT `key` AS k, (`value` IS NOT NULL AND TRIM(`value`) <> '') AS is_set, is_secret AS s, TIMESTAMPDIFF(SECOND, updated_at, NOW()) AS age " +
    "FROM app_settings WHERE `key` IN ('front_door_secret', 'front_door_secret_prev')");
  const slot = (k) => srows.find((r) => r.k === k);
  const cur = slot(L.KEY_CUR);
  const prev = slot(L.KEY_PREV);
  st.secretSet = !!(cur && Number(cur.is_set) === 1);
  row('front_door_secret (row)', st.secretSet ? `set, ${cur.age} s old${Number(cur.s) === 1 ? '' : ' — is_secret is 0!'}` : (cur ? 'row present, EMPTY' : 'no row'), st.secretSet ? '✓' : ' ');
  row('front_door_secret_prev (row)', prev && Number(prev.is_set) === 1 ? 'set' : 'empty');
  const [mrows] = await conn.query("SELECT `value` AS v FROM app_settings WHERE `key` = 'front_door_mode'");
  st.rowMode = mrows[0] && mrows[0].v ? String(mrows[0].v).trim().toLowerCase() : null;
  row('front_door_mode (row)', st.rowMode ? `"${st.rowMode}"` : 'unset');
  const known = (m) => (['off', 'accept', 'enforce'].includes(m) ? m : null);
  st.mode = svc.error ? null : (known(st.envMode) || known(st.rowMode) || 'off');
  row('the mode in effect', st.mode ? st.mode : `unknown (the env var is unread); the row alone would give ${known(st.rowMode) || 'off'}`, st.mode && st.mode !== 'off' ? '✓' : ' ');
  await L.assertHostsShape(conn);
  const hosts = await L.readHosts(conn);
  st.hosts = hosts;
  row('hosts rows', hosts.length ? hosts.map((h) => `${h.hostname} [${h.role}${h.is_primary ? ', primary' : ''}${h.status === 'active' ? '' : ', ' + h.status}]`).join('; ') : 'none');

  // 5. the Worker
  const ws = await workerState(ctx);
  st.worker = ws;
  if (!ws.deployed) row(`Worker ${WORKER}`, 'not deployed');
  else {
    const need = ['FRONT_DOOR_SECRET', 'ORIGIN_URL'];
    const miss = need.filter((n) => !ws.secrets.includes(n));
    row(`Worker ${WORKER}`, `deployed; secrets: ${ws.secrets.join(', ') || 'none'}${miss.length ? ` — MISSING ${miss.join(', ')} (it answers 503 and calls nothing)` : ''}`, miss.length ? '!' : '✓');
    st.workerReady = miss.length === 0;
  }
  const host = args.host || (hosts.find((h) => h.role === 'app' && h.status === 'active') || {}).hostname || null;
  // a public host's own site answers every path that is not routed: its routes are path routes, one by one
  const hostIsPublic = !!host && hosts.some((h) => h.hostname === host && h.status === 'active' && h.role === 'public');
  // a portal host: the whole hostname is ours, as an app host's — and nothing but the Worker may answer any of it
  const hostIsPortal = !!host && hosts.some((h) => h.hostname === host && h.status === 'active' && h.role === 'portal');
  const trig = await cloudflareTriggers(ctx, host);
  st.trig = trig;
  // an app host and a portal host: the whole hostname or nothing, and never "routed" on a list that was not read
  if (host && !hostIsPublic) st.unread = !trig.routes || !trig.domains;
  if (trig.subdomain) row('workers.dev address', trig.subdomain.enabled || trig.subdomain.previews ? 'ENABLED — the Worker has an address nobody routed' : 'off (and preview URLs off)', trig.subdomain.enabled || trig.subdomain.previews ? '✗' : '✓');
  if (trig.zone) row(`zone ${trig.zone.name}`, `in the configured account, plan ${trig.zone.plan || 'unknown'}`, '✓');
  if (trig.routes && hostIsPublic) {
    // a public host: exactly the expected path routes go to the Worker — fewer is not routed yet, more is the brand's own site sent to the app
    const show = (list) => list.map((r) => `${r.pattern} → ${r.script || '(no Worker)'}`).join('; ');
    row('Worker routes of the zone', trig.routes.length ? show(trig.routes) : 'none');
    const pr = publicRouteState(trig.routes, host);
    st.missing = pr.missing;
    st.routed = pr.missing.length === 0;
    if (pr.foreign.length) row(`route covering ${host}`, `${show(pr.foreign)} — not ${WORKER}: these expected paths of the public host still go elsewhere. Repoint each one to ${WORKER} in place (${PUBLIC_RUNBOOK}); do not add ${host}/* — the rest of the host is the brand's own site`, '✗');
    if (pr.extraOurs.length) row(`route sending more of ${host} to the Worker`, `${show(pr.extraOurs)} — names ${WORKER} and is not one of the expected path routes: it hands pages of the brand's own site to the app. Delete it (the expected ones: ${L.PUBLIC_ROUTE_PATHS.join(' ')})`, '✗');
    if (pr.overlap.length) row(`route overlapping an expected path of ${host}`, `${show(pr.overlap)} — not ${WORKER} and not an expected pattern, but it matches URLs an expected route matches (an older /m*?). Which one runs is Cloudflare's "most specific pattern": delete it at the cutover unless it is the brand's own site`, '!');
    if (pr.other.length) row(`other routes of ${host}`, `${show(pr.other)} — the brand's own: not ${WORKER}, not an expected path`);
    const absent = pr.missing.filter((p) => !pr.foreign.some((r) => r.path === p));
    if (absent.length) row(`expected routes of ${host} that do not exist`, absent.map((p) => host + p).join('; '), '!');
    else if (!pr.missing.length) row(`expected routes of ${host}`, `all ${L.PUBLIC_ROUTE_PATHS.length} name ${WORKER}`, '✓');
  } else if (trig.routes) {
    const mine = host ? routesFor(trig.routes, host) : [];
    // an app host and a portal host are routed by a route for the WHOLE hostname only: path routes leave the rest to
    // whatever the DNS record names (the judgement prove makes before the key: wholeHostState)
    const ws = wholeHostState(trig.routes, [], host);
    st.routed = ws.whole.length > 0;
    row('Worker routes of the zone', trig.routes.length ? trig.routes.map((r) => `${r.pattern} → ${r.script || '(no Worker)'}`).join('; ') : 'none');
    // "the most specific route pattern wins": with our exact <host>/* in place, a
    // wildcard-hostname /* route loses to it — a thing to read, not a fault.
    // Every other covering route to another Worker (or to none) is not known to lose.
    const ours = ws.exact;
    const { loses, wins } = ws;
    const show = (list) => list.map((r) => `${r.pattern} → ${r.script || '(no Worker)'}`).join('; ');
    if (wins.length) row(`route covering ${host}`, `${show(wins)} — not ${WORKER}${ours ? `, and not known to lose to ${host}/*` : `, and there is no ${host}/* → ${WORKER} route to outrank it`}; look at it in the dashboard`, '✗');
    if (loses.length) row(`less specific route covering ${host}`, `${show(loses)} — not ${WORKER}; ${host}/* → ${WORKER} is the more specific pattern and wins for this host`, '!');
  }
  if (trig.domains) {
    // the filter is Cloudflare's; equality is ours
    const dmine = host ? trig.domains.filter((d) => d.hostname === host) : [];
    const show = (list) => list.map((d) => `${d.hostname} → ${d.service || '(no Worker)'}`).join('; ');
    row(host ? `Custom Domains for ${host}` : 'Custom Domains of the zone', (host ? dmine : trig.domains).length ? show(host ? dmine : trig.domains) : 'none');
    if (hostIsPublic) {
      // a Custom Domain makes its Worker the origin of the WHOLE hostname; another Worker's is the brand's own site
      if (dmine.some((d) => d.service === WORKER)) row(`Custom Domain ${host}`, `${show(dmine.filter((d) => d.service === WORKER))} — the Worker is the origin of the WHOLE hostname: the brand's entire site goes to the app. Remove the Custom Domain; a public host takes path routes only (${PUBLIC_RUNBOOK})`, '✗');
    } else if (dmine.some((d) => d.service === WORKER)) st.routed = true;
    const other = hostIsPublic ? [] : dmine.filter((d) => d.service !== WORKER);
    if (other.length) row(`Custom Domain ${host}`, `${show(other)} — not ${WORKER}: the host's origin is another Worker; look at it in the dashboard`, '✗');
  }
  // only a host that HAS an app or a portal row: a hostname with no row yet has no kind to judge its routes by
  const hostIsApp = !!host && hosts.some((h) => h.hostname === host && h.status === 'active' && h.role === 'app');
  if ((hostIsApp || hostIsPortal) && trig.routes && !st.routed) {
    const part = wholeHostState(trig.routes, [], host).part;
    st.part = part.length;
    if (part.length && hostIsPortal) row(`routes sending only part of ${host} to the Worker`, `${part.map((r) => r.pattern).join('; ')} — every other path is answered by whatever the hostname's DNS record names, on the origin that holds the client's portal login. A portal host takes a Custom Domain or the route ${host}/* (${PORTAL_RUNBOOK})`, '!');
    else if (part.length) row(`routes sending only part of ${host} to the Worker`, `${part.map((r) => r.pattern).join('; ')} — every other path is answered by whatever the hostname's DNS record names. An app host takes a Custom Domain or the route ${host}/* (runbook step 7)`, '!');
  }
  for (const n of trig.notes) row('Cloudflare (read)', n, '!');
  // a public host: an answer that was not read could hide the whole hostname going to the Worker
  if (hostIsPublic && !trig.routes) row(`Worker routes for ${host}`, 'NOT READ (the ! line above) — on a public host nothing is shown about what goes to the Worker; put the read right and run check again', '✗');
  if (hostIsPublic && !trig.domains) row(`Custom Domains for ${host}`, 'NOT READ (the ! line above) — a Custom Domain would hand the whole hostname, the brand\'s own site, to its Worker, and that is not ruled out; put the read right and run check again', '✗');

  // 6. what the host answers now
  // on a public host /api/version is not a routed path; the diagnostic path is
  if (hostIsPublic) {
    try {
      const r = await ctx.req(`https://${host}${DIAG}`);
      st.hostStatus = r.status;
      row(`https://${host}${DIAG}`, `${r.status} without a key${r.headers['cf-ray'] ? ', through Cloudflare' : ', NOT through Cloudflare (no cf-ray)'}${r.status === 401 ? ' — the app\'s key gate: this path reaches the app' : r.status === 503 ? ' — the Worker is routed but not configured' : ' — not the app\'s key gate (401): the route for this path is missing or names another Worker, and whatever serves the rest of the host answered'}`, r.status === 401 ? '✓' : ' ');
    } catch (e) {
      row(`https://${host}`, `no answer (${e.message})`, '!');
    }
  } else if (hostIsPortal) {
    // /api/version is a 404 on a portal host; the diagnostic path answers the app's key gate there, and only to the front door
    try {
      const r = await ctx.req(`https://${host}${DIAG}`);
      st.hostStatus = r.status;
      const why = notOurKeyGate(r);
      row(`https://${host}${DIAG}`, why ? `${why} — the hostname does not reach the app as a portal host: it is not routed to the Worker, the Worker lacks a secret, the mode is off, or the app has not read the row yet` : '401 without a key, through Cloudflare — the app\'s key gate: the hostname reaches the app through the Worker', why ? ' ' : '✓');
    } catch (e) {
      row(`https://${host}`, `no answer (${e.message})`, '!');
    }
  } else if (host) {
    try {
      const r = await ctx.req(`https://${host}/api/version`);
      const viaCf = !!r.headers['cf-ray'];
      st.hostStatus = r.status;
      row(`https://${host}/api/version`, `${r.status}${viaCf ? ', through Cloudflare' : ', NOT through Cloudflare (no cf-ray)'}${r.status === 522 ? ' — proxied, nothing behind it (no route yet)' : ''}${r.status === 503 ? ' — the Worker is routed but not configured' : ''}`);
    } catch (e) {
      row(`https://${host}`, `no answer (${e.message})`, '!');
    }
  } else row('host', 'no app host row yet and no --host given: nothing to probe');

  // 7. the evidence for `accept`: what mode off has logged
  st.log = { unread: null, incomplete: null };
  if (!ctx.stub && !svc.error) {
    const g = await ctx.gcloud(['logging', 'read',
      `resource.type="cloud_run_revision" AND resource.labels.service_name="${SERVICE.name}" AND (textPayload:"[frontDoor] client-sent host header" OR textPayload:"client-sent host header pairs not shown")`,
      '--project', SERVICE.project, '--freshness=7d', `--limit=${LOG_LIMIT}`, '--format=json']);
    let entries = null;
    if (g.ok) { try { entries = JSON.parse(g.stdout || '[]'); } catch (_) { /* below */ } }
    if (!g.ok) st.log.unread = `gcloud: ${ctx.why(g)}`;
    else if (!Array.isArray(entries)) st.log.unread = 'gcloud did not answer JSON';
    else if (entries.length >= LOG_LIMIT) st.log.unread = `the answer stopped at its limit of ${LOG_LIMIT} lines — there are more than were read`;
    if (st.log.unread) row('off-mode log (7 d)', `UNREAD — ${st.log.unread}`, '!');
    else {
      const pairs = new Map();
      let pairLines = 0;
      let overflow = 0;
      let notShown = 0;
      for (const e of entries) {
        const text = String(e.textPayload || '');
        // the app logs at most so many pairs an hour and then only counts them
        const more = /\[frontDoor\] (\d+) more client-sent host header pairs not shown/.exec(text);
        if (more) { overflow += 1; notShown += Number(more[1]); continue; }
        const m = /Host=(\S+)\s+(x-original-host|x-forwarded-host)=(\S+)/i.exec(text);
        if (!m) continue;
        pairLines += 1;
        const k = `Host=${m[1]} ${m[2].toLowerCase()}=${m[3]}`;
        pairs.set(k, (pairs.get(k) || 0) + 1);
      }
      st.logPairs = pairs.size;
      if (overflow) st.log.incomplete = `${overflow} line(s) say ${notShown} more pair(s) were sent than the app logged`;
      row('off-mode log (7 d): client-sent host headers', pairLines
        ? `${pairLines} line(s) (one per pair per instance-hour), ${pairs.size} distinct: ${[...pairs].map(([k, n]) => `${k} ×${n}`).join('; ')}`
        : (overflow ? 'no pair line' : 'no line — nothing sends x-original-host / X-Forwarded-Host without the secret'), pairLines || overflow ? '!' : '✓');
      if (overflow) row('off-mode log (7 d): INCOMPLETE', `${st.log.incomplete} — the pairs above are not all of them`, '!');
    }
  }

  out('');
  const wide = Math.max(...rows.map((r) => r[1].length));
  for (const [mark, what, value] of rows) out(`  ${mark} ${what.padEnd(wide)}  ${value}`);
  out('');
  out('  ✓ as it should be   ! read this   ✗ wrong   (blank) a fact');
  out('');
  if (rows.some((r) => r[0] === '✗')) return noGo('a line above is marked ✗ — put that right before any stage.');

  st.host = host;
  return nextStep(st);
}

// ─────────────────────────────────────────────────────────────────────────────
// deploy
// ─────────────────────────────────────────────────────────────────────────────

async function stageDeploy(ctx) {
  const { out, args } = ctx;
  await assertWrangler(ctx);
  out('  ✓ wrangler is the pinned version and its login lists the configured account');
  await assertAccountZone(ctx);

  // the tree that is uploaded is a clean checkout of something on main —
  // checked for the dry run too: it bundles the same tree
  const head = { text: await assertLandedTree(ctx, 'deploy') };

  const before = await workerState(ctx);
  out(`  ${before.deployed ? `✓ the Worker exists (secrets: ${before.secrets.join(', ') || 'none'}) — this uploads the code again; secrets and routes are kept` : '· the Worker does not exist yet — this creates it'}`);

  if (!args.apply) {
    const d = await ctx.wrangler(['deploy', '--dry-run'], { timeoutMs: T.deploy, show: true });
    if (!d.ok) return noGo(`the dry run of wrangler deploy failed (${ctx.why(d)}) — nothing was uploaded.`);
    return go(`CHECK passed, nothing uploaded: wrangler bundles ${head.text} without error.`, `${CMD} deploy --apply`);
  }

  out('  → wrangler deploy');
  const d = await ctx.wrangler(['deploy'], { timeoutMs: T.deploy, show: true });
  if (!d.ok) {
    return noGo(`wrangler deploy failed (${ctx.why(d)}). ${before.deployed ? 'The Worker keeps the version it had.' : 'Whether the Worker was created is unknown:'} run ${CMD} check, then this stage again.`);
  }
  if (/workers\.dev/i.test(d.text.replace(/workers_dev/g, '')) && !/No deploy targets|no triggers|No targets/i.test(d.text)) {
    out('  ! wrangler\'s output names workers.dev — checking the switch');
  }
  const after = await workerState(ctx);
  if (!after.deployed) return noGo('wrangler deploy ended without error but Cloudflare does not list the Worker — run check.');
  const trig = await cloudflareTriggers(ctx, null);
  if (!trig.subdomain) return noGo(`the Worker is deployed, but its workers.dev switch could not be read (${trig.notes.join('; ') || 'no answer'}) — run ${CMD} check; it must say "off".`);
  if (trig.subdomain.enabled || trig.subdomain.previews) return noGo('the Worker is deployed and has a workers.dev or preview address — wrangler.toml says it must not; look at Settings → Domains & Routes in the dashboard.');
  out('  ✓ the Worker is listed; workers.dev and preview URLs are off');
  const miss = ['FRONT_DOOR_SECRET', 'ORIGIN_URL'].filter((n) => !after.secrets.includes(n));
  if (miss.length) {
    return go(`${WORKER} is deployed from ${head.text} with no address and no route. Without ${miss.join(' and ')} it answers 503 and calls nothing.`, `${CMD} secret --apply`);
  }
  return go(`${WORKER} is deployed from ${head.text}; its secrets and routes are as they were.`, `${CMD} check`);
}

// ─────────────────────────────────────────────────────────────────────────────
// secret / rotate
// ─────────────────────────────────────────────────────────────────────────────

/** The origin's URL from gcloud, proven to be the app. Never printed. */
async function originUrl(ctx) {
  const svc = await ctx.service();
  if (svc.error) throw new Stop(`the origin URL comes from gcloud, and gcloud did not answer (${svc.error}) — log in (gcloud auth login) and run the stage again; nothing was written`);
  let u;
  try { u = new URL(svc.url); } catch (_) { throw new Stop('gcloud gave no service URL'); }
  const bare = u.pathname === '/' && !u.search && !u.hash && !u.username && !u.password;
  if ((u.protocol !== 'https:' && !ctx.stub) || !bare) throw new Stop('the service URL gcloud gave is not a bare https origin');
  try {
    const r = await ctx.req(u.origin + '/api/version');
    const v = json(r);
    if (r.status !== 200 || !v || !v.commit) throw new Error(`it answers ${r.status} to /api/version`);
  } catch (e) {
    throw new Stop(`the service URL gcloud gave does not answer as the app (${e.message}) — nothing was written`);
  }
  ctx.masker.add(u.origin, { label: 'origin' });
  ctx.masker.add(u.host, { label: 'origin' });
  return u.origin;
}

async function putSecret(ctx, name, value) {
  ctx.out(`  → wrangler secret put ${name}   (the value on stdin)`);
  const r = await ctx.wrangler(['secret', 'put', name], { input: value, show: true });
  if (!r.ok || !/Success! Uploaded secret/.test(r.text)) return { ok: false, why: ctx.why(r) };
  return { ok: true };
}

async function stageSecret(ctx, { rotate }) {
  const { out, args } = ctx;
  const me = rotate ? 'rotate' : 'secret';
  const waitMs = (s) => (ctx.stub && ctx.env.FRONT_DOOR_STUB_WAIT_MS != null ? Math.min(s * 1000, Number(ctx.env.FRONT_DOOR_STUB_WAIT_MS)) : s * 1000);
  await assertWrangler(ctx);
  await assertAccountZone(ctx);

  // The Worker must exist BEFORE anything is written: `wrangler secret put`
  // on a missing Worker creates an empty draft Worker without asking.
  const ws = await workerState(ctx);
  if (!ws.deployed) throw new Stop(`the Worker ${WORKER} is not deployed — run ${CMD} deploy --apply first; nothing was written`);
  out(`  ✓ the Worker exists (secrets: ${ws.secrets.join(', ') || 'none'})`);
  const needOrigin = !ws.secrets.includes('ORIGIN_URL');
  const origin = needOrigin ? await originUrl(ctx) : null;
  out(needOrigin ? '  ✓ ORIGIN_URL is not on the Worker yet; gcloud gave the service URL and it answers as the app' : '  ✓ ORIGIN_URL is on the Worker already (left alone)');

  const conn = await ctx.db();
  await L.assertSettingsShape(conn);
  const st = await L.readSecrets(conn);
  out(`  · ${ctx.dbLabel || 'the database'}: front_door_secret ${st.cur ? `set (${st.curAge} s old)` : 'empty'}, front_door_secret_prev ${st.prev ? 'set' : 'empty'}`);
  if (!st.cur && st.prev) throw new Stop('front_door_secret_prev holds a value while front_door_secret is empty — a state this script never leaves; look at both rows in the SU db console; nothing was written');
  if (rotate && !st.cur) throw new Stop(`there is no secret to rotate — run ${CMD} secret --apply; nothing was written`);
  if (!st.cur) {
    // While the row is empty the service's FRONT_DOOR_SECRET env var IS the
    // secret (lib/firmConfig falls back to it), and a Worker may be sending
    // it. A new row would replace it at once: that Worker's value would be in
    // neither slot. Refused rather than adopted — moving a secret from an env
    // var into a row is a decision, not a repair.
    const svc = await ctx.service();
    if (svc.error) throw new Stop(`a first secret needs gcloud: the service may carry a FRONT_DOOR_SECRET env var, which is the secret while the row is empty, and gcloud did not answer (${svc.error}) — nothing was written`);
    if (svc.env && svc.env.FRONT_DOOR_SECRET != null) throw new Stop('the Cloud Run service carries a FRONT_DOOR_SECRET env var — it is the secret while the row is empty, and a new row would replace it under any Worker that sends it. Remove the env var from the service (or put its value in the row by hand) and run the stage again; nothing was written');
    out('  ✓ the service carries no FRONT_DOOR_SECRET env var for a new row to replace');
  }
  // for the read-only plan only: --apply decides this again, under the lock
  const young = rotate && st.curAge != null && st.curAge < L.ROTATE_MIN_AGE_S;

  if (!args.apply) {
    const plan = [];
    if (needOrigin) plan.push('put ORIGIN_URL on the Worker');
    if (!st.cur) plan.push('store a new secret in front_door_secret', `wait ${L.SETTINGS_WAIT_S} s`, 'put it on the Worker');
    else if (!rotate) plan.push('put the STORED secret on the Worker again (no new secret)');
    else if (young) plan.push(`finish the secret stored ${st.curAge} s ago: put it on the Worker (no new secret — under ${L.ROTATE_MIN_AGE_S} s old; decided again at the moment of the write)`);
    else plan.push('put the stored secret on the Worker (finishing any earlier run)', `wait ${L.WORKER_SPREAD_WAIT_S} s`, 'move it to front_door_secret_prev and store a new one', `wait ${L.SETTINGS_WAIT_S} s`, 'put the new one on the Worker');
    return go(`CHECK passed, nothing written. --apply will: ${plan.join('; ')}.`, `${CMD} ${me} --apply`);
  }

  await assertLandedTree(ctx, me);
  if (!(await L.takeLock(conn))) throw new Stop(`another run of this stage holds the lock (it may be in its ${L.SETTINGS_WAIT_S} s wait) — let it finish, then run ${CMD} check; nothing was written by this run`);
  out('  ✓ this run holds the lock');
  const finishHint = `The row is ahead of the Worker or equal to it, never behind: the Worker's value is the current or the previous slot. Finish with: ${CMD} secret --apply`;

  const holdsLock = async () => {
    const [[lk]] = await conn.query('SELECT IS_USED_LOCK(?) = CONNECTION_ID() AS mine', [L.LOCK_NAME]);
    return Number(lk.mine) === 1;
  };

  /** Wait one settings TTL from the moment the secret was stored, re-read it, send it. → the value sent */
  const push = async (what) => {
    const ready = await L.secretReadiness(conn);
    if (!ready.secret) throw new Stop('front_door_secret is empty where a value was expected — nothing was sent');
    ctx.masker.add(ready.secret, { label: 'secret' });
    if (ready.wait > 0) {
      out(`  … waiting ${ready.wait} s: the secret was stored ${ready.age} s ago, and an instance reads its settings again only on a request at least 60 s after its last read. Sent sooner, the Worker's requests would be strangers to every instance; after the wait, to each one once at most.`);
      await ctx.sleep(waitMs(ready.wait));
    }
    // the moment it has to hold: the row still says what is about to be sent
    const again = await L.readSecrets(conn);
    if (again.cur !== ready.secret) throw new Stop(`front_door_secret changed during the wait — nothing was sent. ${finishHint}`);
    if (!(await holdsLock())) throw new Stop(`this run lost its lock during the wait — nothing was sent. ${finishHint}`);
    const p = await putSecret(ctx, 'FRONT_DOOR_SECRET', ready.secret);
    if (!p.ok) throw new Stop(`the ${what} is stored in the row but wrangler did not take it (${p.why}). ${finishHint}`);
    out(`  ✓ the Worker has the ${what}`);
    return ready.secret;
  };

  if (needOrigin) {
    const p = await putSecret(ctx, 'ORIGIN_URL', origin);
    if (!p.ok) return noGo(`wrangler did not take ORIGIN_URL (${p.why}); the database was not touched. Run the stage again.`);
    out('  ✓ the Worker has ORIGIN_URL');
  }

  let summary;
  if (rotate) {
    // ALWAYS: finish whatever an earlier run left. Only a run that has just
    // put the locked current value on the Worker may rotate — writeSecret
    // refuses anything else, and decides young-or-old from its own locked read.
    const sent = await push('stored secret');
    // The put made a new Worker version, and Cloudflare's locations take it up
    // one after another: one still on the older version may be sending the
    // value a rotation pushes out of both slots. Never skipped — wrangler
    // cannot say whether the put changed anything.
    out(`  … waiting ${L.WORKER_SPREAD_WAIT_S} s before the rotation: the Worker version carrying the stored secret has to reach every Cloudflare location first`);
    await ctx.sleep(waitMs(L.WORKER_SPREAD_WAIT_S));
    // the moment it has to hold: still the lock, still the row that was sent
    if (!(await holdsLock())) throw new Stop(`this run lost its lock during the wait — nothing was rotated. ${finishHint}`);
    if ((await L.readSecrets(conn)).cur !== sent) throw new Stop(`front_door_secret changed during the wait — nothing was rotated. ${finishHint}`);
    const w = await L.writeSecret(conn, { mode: 'rotate', proven: sent });
    ctx.masker.add(w.secret, { label: 'secret' });
    out(`  ✓ row: ${w.reason}`);
    if (w.wrote === 'rotated') {
      await push('new secret');
      summary = 'a new secret is in the row and on the Worker; the one before it is in front_door_secret_prev and still accepted.';
    } else summary = 'the stored secret is on the Worker; no new one was made (it is too young — see above).';
  } else {
    const w = await L.writeSecret(conn, { mode: 'ensure' });
    ctx.masker.add(w.secret, { label: 'secret' });
    out(`  ✓ row: ${w.reason}`);
    await push(w.wrote === 'first' ? 'new secret' : 'stored secret');
    summary = w.wrote === 'first' ? 'a new secret is in the row and on the Worker.' : 'the stored secret is on the Worker (no new one was made).';
  }

  const after = await workerState(ctx);
  const miss = ['FRONT_DOOR_SECRET', 'ORIGIN_URL'].filter((n) => !after.secrets.includes(n));
  if (miss.length) return noGo(`wrangler reported success but the Worker does not list ${miss.join(', ')} — run ${CMD} secret --apply again.`);
  return go(`${summary} The Worker lists FRONT_DOOR_SECRET and ORIGIN_URL.`, `${CMD} check`);
}

// ─────────────────────────────────────────────────────────────────────────────
// host
// ─────────────────────────────────────────────────────────────────────────────

async function stageHost(ctx) {
  const { out, args } = ctx;
  const cfg = await ctx.loadConfig();
  const host = args.host;
  if (!cfg.zone) throw new Stop(`FRONT_DOOR_APP_ZONE is not in ${ctx.configPath} — add the line FRONT_DOOR_APP_ZONE=<the platform domain app hosts live under>; nothing was written`);
  if (!L.isUnderZone(host, cfg.zone)) {
    if (!args.allowOtherZone) throw new Stop(`${host} is not under the platform domain ${cfg.zone} — a firm's own domain takes --allow-other-zone; nothing was written`);
    out(`  ! ${host} is outside ${cfg.zone} (--allow-other-zone)`);
  }
  const conn = await ctx.db();
  await L.assertHostsShape(conn);
  const rows = await L.readHosts(conn);
  out(`  · ${ctx.dbLabel || 'the database'}: hosts holds ${rows.length ? rows.map((h) => `${h.hostname} [${h.role}]`).join(', ') : 'no row'}`);
  if (args.public) return hostPublic(ctx, conn, host);
  if (args.portal) return hostPortal(ctx, conn, host);
  const have = rows.find((r) => r.hostname === host);
  if (!args.apply) {
    if (have && have.role === 'app' && have.status === 'active' && have.brand_id == null) return go(`CHECK passed: ${host} is an active app host already (id ${have.id}); nothing left to write.`, `Fred: runbook steps 6 and 7 (the Cache Rule, then the route ${host}/*)`);
    if (have) return noGo(`${host} is already a row (id ${have.id}, role '${have.role}', status '${have.status}'${have.brand_id != null ? `, brand ${have.brand_id}` : ''}) that this stage will not change.`);
    return go(`CHECK passed, nothing written. --apply will insert ${host} as role 'app', active, the firm's, not primary.`, `${CMD} host --apply --host ${host}`);
  }
  await assertLandedTree(ctx, 'host');
  const r = await L.ensureAppHost(conn, host);
  if (!r.wrote) return go(`${host} is an active app host already (id ${r.row.id}); nothing was written.`, `Fred: runbook steps 6 and 7 (the Cache Rule, then the route ${host}/*), then ${CMD} check --host ${host}`);
  out(`  ✓ inserted ${host} as an app host (id ${r.row.id})`);
  return go(`${host} is an app host (id ${r.row.id}). Every instance reads the host list again within 60 s — wait a minute before routing.`, `Fred: runbook steps 6 and 7 (the Cache Rule, then the route ${host}/*), then ${CMD} check --host ${host}`);
}

/**
 * `host --public --brand N`: the row of a brand's public host. The read-only
 * run asks lib's planPublicHost — the same judgement --apply makes inside its
 * transaction — so it refuses what --apply refuses and names what it inserts.
 */
async function hostPublic(ctx, conn, host) {
  const { out, args } = ctx;
  const next = `Fred: ${PUBLIC_RUNBOOK} (the Cache Rule, then the path routes), then ${CMD} check --host ${host}`;
  const primary = (n) => (n ? 'primary (the brand has no other active public host)' : 'not primary (the brand has an active public host already)');
  if (!args.apply) {
    await L.assertBrandsShape(conn);
    const p = await L.planPublicHost(conn, host, args.brand);
    if (p.row) return go(`CHECK passed: ${host} is an active public host of ${L.brandLabel(p.brand)} already (id ${p.row.id}); nothing left to write.`, next);
    return go(`CHECK passed, nothing written. --apply will insert ${host} as role 'public', active, ${L.brandLabel(p.brand)}, ${primary(p.isPrimary)}, no redirect.`,
      `${CMD} host --public --brand ${args.brand} --apply --host ${host}${args.allowOtherZone ? ' --allow-other-zone' : ''}`);
  }
  await assertLandedTree(ctx, 'host');
  const r = await L.ensurePublicHost(conn, host, args.brand);
  if (!r.wrote) return go(`${host} is an active public host of ${L.brandLabel(r.brand)} already (id ${r.row.id}); nothing was written.`, next);
  const isPrimary = Number(r.row.is_primary) === 1;
  out(`  ✓ inserted ${host} as a public host of ${L.brandLabel(r.brand)}, ${primary(isPrimary ? 1 : 0)} (id ${r.row.id})`);
  return go(`${host} is a public host of ${L.brandLabel(r.brand)} (id ${r.row.id})${isPrimary ? ', and its primary: the brand\'s client links are minted on it unless brands.public_url names another base' : ''}. Every instance reads the host list again within 60 s — wait a minute before routing.`, next);
}

/**
 * `host --portal [--brand N]`: the row of a client-portal host — a brand's, or
 * the firm's own without --brand. As hostPublic: the read-only run asks lib's
 * planPortalHost, the judgement --apply makes inside its transaction.
 */
async function hostPortal(ctx, conn, host) {
  const { out, args } = ctx;
  const brandId = args.brand == null ? null : args.brand;
  const next = `Fred: ${PORTAL_RUNBOOK} (the Cache Rule, then the Custom Domain or the route ${host}/*), then ${CMD} check --host ${host}`;
  const of = (brand) => (brand ? `of ${L.brandLabel(brand)}` : 'of the firm (no brand)');
  if (!args.apply) {
    if (brandId !== null) await L.assertBrandsShape(conn);
    const p = await L.planPortalHost(conn, host, brandId);
    if (p.row) return go(`CHECK passed: ${host} is an active portal host ${of(p.brand)} already (id ${p.row.id}); nothing left to write.`, next);
    out(`  ! before the row: a portal host answers 404 to every path that is not the portal's — look at the portal cards' links and the portal logo / favicon / logo-link settings first (${PORTAL_RUNBOOK}, "Before the row")`);
    return go(`CHECK passed, nothing written. --apply will insert ${host} as role 'portal', active, ${L.portalOwner(p.brand)}, not primary, no redirect.`,
      `${CMD} host --portal${brandId !== null ? ` --brand ${brandId}` : ''} --apply --host ${host}${args.allowOtherZone ? ' --allow-other-zone' : ''}`);
  }
  await assertLandedTree(ctx, 'host');
  const r = await L.ensurePortalHost(conn, host, brandId);
  if (!r.wrote) return go(`${host} is an active portal host ${of(r.brand)} already (id ${r.row.id}); nothing was written.`, next);
  out(`  ✓ inserted ${host} as a portal host ${of(r.brand)} (id ${r.row.id})`);
  return go(`${host} is a portal host ${of(r.brand)} (id ${r.row.id}): the app serves the client portal there and nothing else. Every instance reads the host list again within 60 s — wait a minute before routing.`, next);
}

// ─────────────────────────────────────────────────────────────────────────────
// prove
// ─────────────────────────────────────────────────────────────────────────────

/** Cloudflare's published address ranges (plain text, one CIDR per line). */
async function cloudflareRanges(ctx) {
  if (ctx.stub) return null;
  try {
    const [a, b] = await Promise.all([ctx.req('https://www.cloudflare.com/ips-v4'), ctx.req('https://www.cloudflare.com/ips-v6')]);
    const list = (a.body.toString() + '\n' + b.body.toString()).split(/\s+/).filter((c) => /^[0-9a-f:.]+\/\d+$/i.test(c));
    return list.length >= 10 ? list : null;
  } catch (_) { return null; }
}

/**
 * The ONE place a request is given the session key. `send(url, opts)` is
 * ctx.req with the key header added. For a PUBLIC host (`pub`) it refuses —
 * a Stop, nothing sent — any request whose path, as it goes on the wire
 * (opts.rawPath, else the URL's own), is not exactly the diagnostic path,
 * optionally followed by ?query: every other path of such a host may be
 * answered by the brand's own site, or by a route that is not ours.
 * `pub` is then { origin, families }: a request to that origin (the public
 * host itself) must also NAME an address family, one of `families` — those
 * whose keyless question was answered by our key gate (the gate below). A
 * request that leaves the family to the system could travel a road nobody
 * asked. Requests to any other origin (the app's own host) name what they like.
 * A PORTAL host is held to the same two rules (`pub.what` = 'portal' names it
 * in a refusal): the hostname is ours, but the key has no business on any
 * other path of it — the app answers them 404 — and none over a road that was
 * not asked. An APP host (`pub.what` = 'app') is held to the family rule
 * only: the whole hostname is the app, so any path may carry the key, but
 * never over a road whose keyless question was not answered by our key gate.
 * Any other `what`, or none, is a public host's: both rules.
 */
const PUBLIC_KEY_PATH = /^\/api\/readonly\/front-door(?:\?[^#]*)?$/;
function keyedSender(ctx, key, pub) {
  return async (url, opts = {}) => {
    let wire = opts.rawPath;
    if (wire == null) { const u = new URL(url); wire = u.pathname + u.search; }
    const what = pub && (pub.what === 'portal' || pub.what === 'app') ? pub.what : 'public';
    if (pub && what !== 'app' && !PUBLIC_KEY_PATH.test(String(wire))) {
      throw new Stop(`refused to send the session key to the path ${String(wire).slice(0, 120)} of a ${what} host — it goes only to ${DIAG}, as written. Nothing was sent for it`);
    }
    // fail closed: a public sender that was not told its origin treats every request as one to the public host
    if (pub && (typeof pub.origin !== 'string' || new URL(url).origin === pub.origin)) {
      const passed = Array.isArray(pub.families) ? pub.families : [];
      if (!passed.includes(opts.family)) {
        throw new Stop(`refused to send the session key to ${what === 'app' ? 'an' : 'a'} ${what} host ${opts.family == null ? 'without naming an address family' : `over IPv${String(opts.family).slice(0, 4)}`} — it goes only over a family whose keyless question the app's key gate answered (${passed.map((f) => 'IPv' + f).join(', ') || 'none'}). Nothing was sent for it`);
      }
    }
    return ctx.req(url, { ...opts, headers: { 'x-readonly-api-key': key, ...(opts.headers || {}) } });
  };
}

async function diag(send, base, opts = {}) {
  const r = await send(base + DIAG, opts);
  const j = json(r);
  return { status: r.status, j: j && j.ok === true && j.seen ? j : null, headers: r.headers };
}

const keyHint = (status) => (status === 401 ? 'YC_SESSION_KEY is not a live session key' : status === 403 ? 'the session key in YC_SESSION_KEY lacks the sql.ro scope the route needs' : 'is YC_SESSION_KEY a live session key holding sql.ro?');

function sessionKey(ctx) {
  const key = String(ctx.env.YC_SESSION_KEY || '').trim();
  if (!key) throw new Stop('prove needs a session key holding the sql.ro scope in the environment variable YC_SESSION_KEY (never as an argument)');
  ctx.masker.add(key, { label: 'session key' });
  return key;
}

function socketLines(ctx, label, j) {
  const s = j.socket || {};
  const xff = Array.isArray(j.seen.x_forwarded_for) ? j.seen.x_forwarded_for : [];
  ctx.out(`  · ${label}: socket ${L.describeIp(s.address)}, loopback=${s.loopback === true}; req_ip ${L.describeIp(j.req_ip)}; client_ip ${L.describeIp(j.client_ip)}; X-Forwarded-For ${xff.length} element(s) [${xff.map(L.describeIp).join(', ')}]`);
}

async function stageProveDirect(ctx) {
  const { out } = ctx;
  const key = sessionKey(ctx);
  const app = await ctx.appUrl();
  let d;
  try { d = await diag(keyedSender(ctx, key, false), app); } catch (e) { return noGo(`${new URL(app).host} did not answer (${e.message}).`); }
  if (d.status === 404) return noGo(`${DIAG} is not live on ${new URL(app).host} (404) — the diagnostic route has not been deployed.`);
  if (!d.j) return noGo(`${DIAG} answered ${d.status} without the expected body — ${keyHint(d.status)}.`);
  const j = d.j;
  out(`  · ${new URL(app).host}, commit ${String(j.commit || '').slice(0, 7)}, mode ${j.mode}, from_front_door=${j.from_front_door}, host_kind=${j.host_kind}`);
  socketLines(ctx, 'direct', j);
  if (d.headers['cf-ray']) out('  ! this answer came through Cloudflare (cf-ray): the app host is proxied, so this is not the bare direct path');
  const sock = L.classifyIp(j.socket && j.socket.address);
  if (j.socket && j.socket.loopback === true) {
    return noGo('MEASURED: an outside request arrives on a LOOPBACK socket. The loopback exemption of enforce would admit every request — enforce must not be turned on until it is replaced (ref/plans.md, before enforce).');
  }
  if (!sock.family) return noGo('the origin reported no socket address — the measurement cannot be judged.');
  return go(`MEASURED: an outside request arrives on a ${sock.kind} IPv${sock.family} socket, not loopback — the loopback exemption does not admit it. req_ip is ${L.describeIp(j.req_ip)}.`, 'record this line in ref/plans.md (before enforce)');
}

/**
 * Where `prove --host` may send the session key: a host this database names —
 * an active hosts row, or the app's own host. A typo, or a look-alike name,
 * gets no request at all. In a rehearsal: FRONT_DOOR_STUB_HOST_URL, loopback
 * only. There is no flag that widens this; a test replaces the database
 * (deps.connect), which the command line cannot.
 *
 * `kind` picks the proofs: 'public' when the host's ACTIVE row has role
 * 'public' (only some of its paths reach the app), 'portal' when it has role
 * 'portal' (the client portal and nothing else; `brand` is then the row's
 * brand id, null = the firm's), 'app' for an app row and for the app's own
 * host, which is never looked up.
 */
async function proveTarget(ctx, host) {
  const app = await ctx.appUrl();
  const activeRow = async () => {
    const conn = await ctx.db();
    await L.assertHostsShape(conn);
    return (await L.readHosts(conn)).find((r) => r.hostname === host && r.status === 'active') || null;
  };
  // the row's role, read as the app reads it (lib hostRole); a role that is none of the three is a Stop, never a guess
  const kindOf = (row) => (row ? L.hostRole(row) : 'app');
  const brandOf = (row) => (row && row.brand_id != null ? Number(row.brand_id) : null);
  if (ctx.stub) {
    let u = null;
    try { u = new URL(ctx.env.FRONT_DOOR_STUB_HOST_URL || ''); } catch (_) { /* below */ }
    if (!u || !isLoopbackUrl(u)) throw new Stop('a rehearsal talks to this machine only: FRONT_DOOR_STUB_HOST_URL must be http on 127.0.0.1 or localhost');
    // the scratch database's row decides the proofs; the target stays this machine
    const stubRow = await activeRow();
    return { app, via: u.origin, kind: kindOf(stubRow), brand: brandOf(stubRow) };
  }
  // the app's OWN host: the same origin as the app_url row, port and all — not merely the same name
  if (new URL(app).origin === new URL(`https://${host}`).origin) return { app, via: `https://${host}`, kind: 'app', own: true };
  const row = await activeRow();
  if (!row) {
    throw new Stop(`${host} is not an active row of the hosts table, nor the app's own host — a session key is sent only to a host this database names (a typo?). Nothing was sent`);
  }
  return { app, via: `https://${host}`, kind: kindOf(row), brand: brandOf(row) };
}

// What OUR app answers on the diagnostic path to a request with no key — the
// two values are copies; tests/frontDoorScript.test.js reads the two source
// files and fails when either no longer holds them.
//   [src lib/auth.readonly.js readonlyApiKeyAuth, the missing-header answer: res.status(401).json({ error: … })]
const APP_NO_KEY_ERROR = 'Readonly API key required (X-Readonly-Api-Key header)';
//   [src routes/api.readonly.js frontDoorEchoGuard, mounted ahead of the auth: res.set("Cache-Control", …)]
const APP_DIAG_CACHE_CONTROL = 'no-store, no-transform';

/**
 * Is `r` — the answer to the diagnostic path asked WITHOUT a key — our app's
 * key gate, reached through Cloudflare? → null when it is, else the part that
 * differed. A 401 alone proves nothing: a hostname whose DNS record is not
 * proxied has inert routes, every request goes to the brand's own server, and
 * a site behind a login answers 401 on every path. So ALL of: status 401; a
 * cf-ray header (the answer came through Cloudflare); the Cache-Control the
 * route's guard sets (case and spaces aside); the JSON body the app's key
 * gate gives for a missing key, and nothing else in it. Pure.
 */
function notOurKeyGate(r) {
  if (!r || r.status !== 401) return `answered ${r && r.status} without a key, not the app's 401`;
  const h = r.headers || {};
  if (!h['cf-ray']) return 'answered 401 without a key but with no cf-ray header — the answer did not come through Cloudflare (is the hostname\'s DNS record proxied?)';
  const squeeze = (v) => String(v == null ? '' : v).toLowerCase().replace(/\s+/g, '');
  if (squeeze(h['cache-control']) !== squeeze(APP_DIAG_CACHE_CONTROL)) return `answered 401 without a key but with Cache-Control "${String(h['cache-control'] == null ? '' : h['cache-control']).slice(0, 80)}", not the app's "${APP_DIAG_CACHE_CONTROL}"`;
  const b = json(r);
  const ours = b && typeof b === 'object' && !Array.isArray(b) && Object.keys(b).length === 1 && b.error === APP_NO_KEY_ERROR;
  if (!ours) return 'answered 401 without a key but with a body that is not the app\'s key gate\'s';
  return null;
}

/**
 * A PUBLIC host answers every path that is not routed from somebody else's
 * server. Before any request carries the session key there: (a) the zone's
 * routes, read from Cloudflare, send the diagnostic path of this hostname to
 * the Worker and to no other; (b) asked WITHOUT a key, the path answers as
 * our app's key gate through Cloudflare (notOurKeyGate — the routes alone do
 * not show the hostname is proxied at all) — asked over IPv4 and over IPv6,
 * each named: a family this machine cannot reach the host over is untested;
 * a family that ANSWERS as anything else ends the stage; one must pass.
 * Throws Stop otherwise. → { patterns: the routes that send the path to the
 * Worker, families: the families that passed — the only ones a request with
 * the key may name (keyedSender) }.
 */
async function assertKeyMayGoToPublicHost(ctx, host, via) {
  const unsent = 'No request carrying the session key was sent.';
  const trig = await cloudflareTriggers(ctx, host);
  if (!trig.routes) throw new Stop(`the Worker routes of ${host} could not be read (${trig.notes.join('; ') || 'no answer'}) — on a public host the diagnostic path belongs to the brand's own site unless a route sends it to the Worker, and that was not shown. ${unsent}`);
  // anybody else's route (or a route with no Worker) that MIGHT take a request for the path: over-matched on purpose
  const foreign = trig.routes.filter((r) => r.script !== WORKER && L.routeMightTake(r.pattern, host, DIAG));
  if (foreign.length) throw new Stop(`a route of the zone that does not name ${WORKER} might take requests for ${host}${DIAG}: ${foreign.map((r) => `${r.pattern} → ${r.script || '(no Worker)'}`).join('; ')} — the key could reach whatever is behind it. Repoint or delete it (${PUBLIC_RUNBOOK}, step (c)). ${unsent}`);
  // our own route: under-matched on purpose
  const cover = trig.routes.filter((r) => r.script === WORKER && L.routeCoversUrl(r.pattern, host, DIAG));
  if (!cover.length) throw new Stop(`no route naming ${WORKER} covers ${host}${DIAG} — the brand's own site would answer it. Add the route ${host}${DIAG}* → ${WORKER} (${PUBLIC_RUNBOOK}, step (c)). ${unsent}`);
  const families = await keylessFamilies(ctx, host, via, unsent);
  const over = families.map((f) => 'IPv' + f).join(' and ');
  ctx.out(`  ✓ ${cover.map((x) => x.pattern).join(', ')} → ${WORKER}, and without a key the path answers 401 (the app's key gate, through Cloudflare) over ${over}: the session key may go there, over ${over} only`);
  return { patterns: cover.map((x) => x.pattern), families };
}

/** The errors that mean "this machine has no road to the host over that address family" — nothing else is untested. */
const NO_ROAD = new Set(['ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL', 'ENETDOWN', 'ENOTFOUND']);

/**
 * The keyless question, over IPv4 and over IPv6, each named: does the
 * diagnostic path of `host` answer as our app's key gate through Cloudflare
 * (notOurKeyGate)? Each family is its own road to the host (its own DNS
 * record). → the families that passed; throws Stop when one ANSWERS as
 * anything else, or when none could be asked.
 */
async function keylessFamilies(ctx, host, via, unsent, hint = null) {
  const families = [];
  const unreached = [];
  for (const fam of [4, 6]) {
    let r;
    try { r = await ctx.req(via + DIAG, { family: fam }); } catch (e) {
      // "untested" is for a family this machine has no road over (no address of that family, no network).
      // Anything else — a reset, a TLS failure, a timeout — is an answer of a kind, from we do not know whom.
      if (!NO_ROAD.has(e.code)) throw new Stop(`over IPv${fam}, ${host}${DIAG} asked without a key ended in ${String(e.code || e.message).slice(0, 60)} — not a missing network, so whatever is there is not shown to be the app. ${unsent}`);
      unreached.push(`IPv${fam}: ${e.code || e.message}`); ctx.out(`  · IPv${fam}: ${host} not reachable over it from this machine (${e.code || e.message}) — untested`); continue; }
    const why = notOurKeyGate(r);
    if (why) throw new Stop(`over IPv${fam}, ${host}${DIAG} ${why}${hint ? hint(r.status) : ''} — whatever answered is not shown to be the app (the hostname's DNS record is not proxied, the route is new and not everywhere yet, the Worker lacks a secret, or the app does not know the host). ${unsent}`);
    families.push(fam);
  }
  if (!families.length) throw new Stop(`${host} did not answer the question asked without a key over either address family (${unreached.join('; ')}). ${unsent}`);
  return families;
}

/**
 * An APP host and a PORTAL host are hostnames of ours, wholly routed to the
 * Worker — when they are. A hosts row says nothing about DNS or routes: the
 * name may point at somebody else's server, only some of its paths may be
 * routed, or another Worker may hold part of it — and a request with the
 * session key would hand the key to whoever answers that path. So, before
 * any such request: (a) Cloudflare's own lists show the WHOLE hostname going
 * to the Worker (wholeHostState: a Custom Domain naming it, or a route
 * `<host>/*`), no route covering the hostname ON ANY PATH that names another
 * Worker, or none, unless our exact `<host>/*` is known to outrank it, and
 * no other Worker holding the hostname as a Custom Domain; routes or Custom
 * Domains that could not be read are a refusal; (b) the keyless question
 * over each address family (keylessFamilies). Throws Stop otherwise.
 * → { patterns, domain, families }.
 */
async function assertKeyMayGoToWholeHost(ctx, host, via, runbook, hint = null) {
  const unsent = 'No request carrying the session key was sent.';
  const trig = await cloudflareTriggers(ctx, host);
  const show = (list, f) => list.map((x) => `${x[f[0]]} → ${x[f[1]] || '(no Worker)'}`).join('; ');
  if (!trig.routes) throw new Stop(`the Worker routes of ${host} could not be read (${trig.notes.join('; ') || 'no answer'}) — that the hostname goes to ${WORKER} and to no other Worker was not shown. ${unsent}`);
  if (!trig.domains) throw new Stop(`the Custom Domains of ${host} could not be read (${trig.notes.join('; ') || 'no answer'}) — that no other Worker is the origin of the hostname was not shown. ${unsent}`);
  const ws = wholeHostState(trig.routes, trig.domains, host);
  if (ws.wins.length) throw new Stop(`a route of the zone that does not name ${WORKER} might take requests for ${host}: ${show(ws.wins, ['pattern', 'script'])} — whatever is behind it would answer them, and it is not known to lose to a route of ours. Repoint or delete it (${runbook}). ${unsent}`);
  if (ws.otherDomains.length) throw new Stop(`${host} is a Custom Domain of another Worker: ${show(ws.otherDomains, ['hostname', 'service'])} — the key would go to it. Remove that Custom Domain (${runbook}). ${unsent}`);
  if (!ws.domain && !ws.whole.length) throw new Stop(`the whole hostname ${host} is not shown to go to ${WORKER}: it has no Custom Domain naming the Worker and no route ${host}/* does${ws.part.length ? ` (only ${ws.part.map((r) => r.pattern).join(', ')})` : ''} — whatever the hostname's DNS record names would answer. Add one (${runbook}). ${unsent}`);
  if (ws.loses.length) ctx.out(`  ! less specific route covering ${host}: ${show(ws.loses, ['pattern', 'script'])} — not ${WORKER}; ${host}/* → ${WORKER} is the more specific pattern and wins for this host`);
  const families = await keylessFamilies(ctx, host, via, unsent, hint);
  const over = families.map((f) => 'IPv' + f).join(' and ');
  const by = [...(ws.domain ? [`the Custom Domain ${host}`] : []), ...ws.whole.map((x) => x.pattern)].join(', ');
  ctx.out(`  ✓ ${by} → ${WORKER} (the whole hostname), and without a key ${DIAG} answers 401 (the app's key gate, through Cloudflare) over ${over}: the session key may go there, over ${over} only`);
  return { patterns: ws.whole.map((x) => x.pattern), domain: ws.domain, families };
}

/** What the keyless answer of an APP host most likely means, by its status (the hints the keyed answer used to give). */
const APP_KEYLESS_HINT = (status) => (status === 522 ? ' (no Worker route yet)' : status === 503 ? ' (the Worker is routed but lacks a secret)' : status === 404 ? ' (the diagnostic route is not live)' : '');

/**
 * The portal's allowlist, asked through the host WITHOUT a key and before any
 * request carries one: GET / is a 302 to /portal/ (and arrives as one — the
 * Worker follows no redirect); the login page is 200 html; and each path of
 * PORTAL_404 — the staff shell, its script, a staff API, the encoded way
 * round the allowlist, sent raw — is a 404. Anything else means the app does
 * not treat the host as a portal host, or something else answers it: the
 * stage ends there, naming every path that was wrong. Throws Stop.
 */
async function assertPortalGateHolds(ctx, host, via, family) {
  const bad = [];
  const ask = async (p) => { try { return await ctx.req(via + '/', { rawPath: p, family }); } catch (e) { return { error: String(e.code || e.message).slice(0, 60), headers: {} }; } };
  const judge = (p, r, ok, want) => { if (r.error) bad.push(`${p}: no answer (${r.error})`); else if (!ok) bad.push(`${p} answered ${r.status}${r.headers.location ? ` to ${String(r.headers.location).slice(0, 80)}` : ''}, not ${want}`); };
  const root = await ask('/');
  judge('GET /', root, root.status === 302 && root.headers.location === '/portal/', '302 to /portal/');
  const page = await ask(PORTAL_PAGE);
  const isHtml = /^text\/html\b/i.test(String(page.headers['content-type'] || ''));
  judge(`GET ${PORTAL_PAGE}`, page, page.status === 200 && isHtml, page.status === 200 ? '200 with an html body (its Content-Type is not text/html)' : '200 html');
  for (const p of PORTAL_404) { const r = await ask(p); judge(p, r, r.status === 404, '404'); }
  if (bad.length) throw new Stop(`${host} does not answer as a portal host: ${bad.join('; ')}. A portal host serves the client portal and nothing else (routes/pageLanding.js); either the app does not know the host as one (the row is under a minute old, or an instance has not loaded the host list), or something else answers these paths. No request carrying the session key was sent.`);
  ctx.out(`  ✓ GET / is a 302 to /portal/, passed on unfollowed; ${PORTAL_PAGE} is 200 html`);
  ctx.out(`  ✓ 404, as on a portal host they must be: ${PORTAL_404.join('  ')}`);
}

/** `path` through the host twice: is Cloudflare's cache out of the way? → { seen: [status…], ok, first } */
async function cacheTwice(ctx, via, path) {
  const seen = [];
  const statuses = [];
  let first = null;
  for (let i = 0; i < 2; i++) {
    const r = await ctx.req(via + path);
    seen.push(String(r.headers['cf-cache-status'] || 'absent').toUpperCase());
    statuses.push(r.status);
    if (i === 0) first = r;
  }
  return { seen, statuses, first, ok: seen.every((s) => ['ABSENT', 'BYPASS', 'DYNAMIC'].includes(s)) };
}

async function stageProve(ctx) {
  const { out, args } = ctx;
  if (args.direct) return stageProveDirect(ctx);
  const host = args.host;
  const key = sessionKey(ctx);
  const { app, via, kind, brand, own } = await proveTarget(ctx, host);
  // a public host: only the routed paths reach the Worker; every other path is the brand's own site
  const pub = kind === 'public';
  if (pub) out(`  · ${host} is a PUBLIC host: only its routed paths reach the Worker and the app — the proofs ask ${DIAG} and /api/manage-config, nothing else`);
  // a portal host: the whole hostname is ours and serves the client portal only — the proofs ask paths that exist there
  const portal = kind === 'portal';
  if (portal) out(`  · ${host} is a PORTAL host (${brand == null ? "the firm's" : `brand ${brand}`}): the app serves the client portal there and nothing else — the proofs ask ${DIAG}, ${PORTAL_PAGE}, ${PORTAL_ASSET}, ${PORTAL_BRANDING} and paths that must be 404`);
  // every target but the app's own host (app_url: the key goes there by design, on the direct path of every run) is
  // judged from Cloudflare's lists and asked WITHOUT the key first — a hosts row does not show where the name's DNS
  // points, nor that every path of the name reaches the Worker
  const gate = pub ? await assertKeyMayGoToPublicHost(ctx, host, via) : portal ? await assertKeyMayGoToWholeHost(ctx, host, via, PORTAL_RUNBOOK) : own ? null : await assertKeyMayGoToWholeHost(ctx, host, via, 'runbook step 7', APP_KEYLESS_HINT);
  if (portal) await assertPortalGateHolds(ctx, host, via, gate.families[0]);
  const keyRoutes = gate && gate.patterns;
  // every request of this stage that carries the key goes through this one sender; to the target host each one
  // names a family that passed the gate — `pin` is the first of them, for the requests that are not about a family
  const send = keyedSender(ctx, key, gate ? { origin: new URL(via).origin, families: gate.families, what: kind } : false);
  const pin = gate ? { family: gate.families[0] } : {};
  const UP = ctx.uploadBytes;
  const fails = [];
  // a name that does not resolve, or no network to send on: this machine's, not an answer from the host
  let localNet = 0;
  const fail = (name, why) => { fails.push(name); if (/\b(ENOTFOUND|EAI_AGAIN|ENETDOWN|ENETUNREACH)\b/.test(String(why))) localNet += 1; out(`  ✗ ${name}: ${why}`); };
  const pass = (text) => out(`  ✓ ${text}`);

  // 1. the headline facts
  let w;
  try { w = await diag(send, via, pin); } catch (e) { return noGo(`${host} did not answer (${e.message}).`); }
  if (!w.j) {
    const hint = w.status === 522 ? 'no Worker route yet' : w.status === 503 ? 'the Worker is routed but lacks a secret' : w.status === 404 ? 'the diagnostic route is not live' : w.status === 401 || w.status === 403 ? keyHint(w.status) : 'unexpected';
    if (pub && ![401, 403, 503].includes(w.status)) return noGo(`${host}${DIAG} answered ${w.status} without the expected body — on a public host that is the brand's own site answering unless the route ${host}${DIAG}* names the Worker (${PUBLIC_RUNBOOK}); or the app does not know the host as public yet (the row is under a minute old).`);
    if (portal && w.status === 404) return noGo(`${host}${DIAG} answered 404 with the key — on a portal host the route answers only a request the app takes as the front door's: the secrets differ or the mode is off, or the app no longer knows the host as a portal host.`);
    return noGo(`${host}${DIAG} answered ${w.status} (${hint}).`);
  }
  const j = w.j;
  out(`  · through ${host}: commit ${String(j.commit || '').slice(0, 7)}, mode ${j.mode}`);
  if (j.mode === 'accept' || j.mode === 'enforce') pass(`the mode is ${j.mode}`); else fail('mode', `the origin runs mode "${j.mode}" — it believes nothing the Worker sends (runbook step 4)`);
  if (j.from_front_door === true) pass('the origin recognises the Worker (the secrets match)'); else fail('from_front_door', 'the origin does not recognise the Worker — the two secrets differ, or the mode is off');
  if (j.host === host) pass(`the origin's host is ${host}`); else fail('host', `the origin's host is "${String(j.host).slice(0, 80)}"`);
  if (pub) { if (j.host_kind === 'public') pass('the host is a public host'); else fail('host_kind', `the origin calls the host "${j.host_kind}", not "public" (the hosts row is not yet read — wait a minute)`); }
  else if (portal) { if (j.host_kind === 'portal') pass('the host is a portal host'); else fail('host_kind', `the origin calls the host "${j.host_kind}", not "portal" (the hosts row is not yet read — wait a minute)`); }
  else if (j.host_kind === 'app') pass('the host is an app host'); else fail('host_kind', `the origin calls the host "${j.host_kind}" (the hosts row is missing or not yet read — wait a minute)`);
  if (j.seen.secret_header_present === false) pass('the secret header is gone before any route sees it'); else fail('secret_header_present', 'the secret header reached the route');
  if (j.seen.cf_worker) pass(`cf-worker is "${j.seen.cf_worker}"`); else fail('cf_worker', 'the request carried no cf-worker header — it did not come from a Worker');
  if (j.seen.x_original_host === host) pass('x-original-host is the host'); else fail('x_original_host', `x-original-host is "${String(j.seen.x_original_host).slice(0, 80)}"`);
  if (j.seen.host_header && j.seen.host_header !== host) pass('the Host the origin received is its own, not the visitor\'s'); else fail('host_header', 'the origin received the visitor\'s Host');
  socketLines(ctx, 'through the Worker', j);

  // 2. the client address, per family, against the direct path
  const ranges = await cloudflareRanges(ctx);
  if (!ranges && !ctx.stub) out('  ! Cloudflare\'s address ranges could not be fetched — "not a Cloudflare address" is unchecked');
  let families = 0;
  for (const fam of [4, 6]) {
    let dw; let dd;
    if (gate && !gate.families.includes(fam)) continue;          // untested: the gate said so above, and the sender would refuse it
    try { dw = await diag(send, via, { family: fam }); } catch (e) { out(`  · IPv${fam}: ${host} not reachable over it from this machine (${e.code || e.message}) — untested`); continue; }
    try { dd = await diag(send, app, { family: fam }); } catch (e) { dd = null; }
    if (!dw.j) { fail(`client_ip IPv${fam}`, `through the Worker the route answered ${dw.status}`); continue; }
    families += 1;
    const ip = dw.j.client_ip;
    const c = L.classifyIp(ip);
    const isCf = ranges ? ranges.some((r) => L.inCidr(ip, r)) : false;
    if (c.kind !== 'public') { fail(`client_ip IPv${fam}`, `the origin's client address is ${L.describeIp(ip)}`); continue; }
    if (isCf) { fail(`client_ip IPv${fam}`, 'the origin\'s client address is one of Cloudflare\'s — the visitor\'s was not passed on'); continue; }
    if (dw.j.seen.x_yc_client_ip !== ip) { fail(`client_ip IPv${fam}`, 'the client address is not the one in x-yc-client-ip'); continue; }
    if (dd && dd.j && L.classifyIp(dd.j.client_ip).family === c.family) {
      if (dd.j.client_ip === ip) pass(`IPv${fam}: the client address through the Worker is this machine's public address, the same one the direct path reports`);
      else fail(`client_ip IPv${fam}`, 'the direct path and the Worker path report DIFFERENT addresses of the same family for this machine');
    } else {
      pass(`IPv${fam}: the client address through the Worker is public, not Cloudflare's, and equals x-yc-client-ip (${dd && dd.j ? `the direct path reported ${L.describeIp(dd.j.client_ip)} — another family, so equality is untestable` : 'the direct path gave nothing to compare over this family'})`);
    }
  }
  if (!families) fail('client_ip', 'no address family reached the host');

  // 3. uploads: 20 MB, once with a length and once streamed
  const bytes = crypto.randomBytes(UP);
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  const { Readable } = require('stream');
  const chunked = () => ({ stream: Readable.from((function* slices() { for (let i = 0; i < bytes.length; i += 65536) yield bytes.subarray(i, i + 65536); })()) });
  for (const [name, body] of [['with content-length', bytes], ['streamed (chunked)', chunked()]]) {
    try {
      const u = await diag(send, via, { ...pin, method: 'POST', body, headers: { 'content-type': PROOF_TYPE }, timeoutMs: T.upload });
      const b = u.j && u.j.body;
      if (!b) { fail(`upload ${name}`, `answered ${u.status} with no body report`); continue; }
      if (b.note) { fail(`upload ${name}`, `the body did not stream to the route: the origin says "${String(b.note).slice(0, 60)}"`); continue; }
      if (b.bytes === UP && b.sha256 === sha) pass(`upload ${name}: ${UP} bytes arrived whole (sha256 equal); the origin saw content-length=${u.j.seen.content_length == null ? 'none' : u.j.seen.content_length}, transfer-encoding=${u.j.seen.transfer_encoding || 'none'}`);
      else fail(`upload ${name}`, `the origin received ${b.bytes} bytes, sha256 ${b.sha256 === sha ? 'equal' : 'DIFFERENT'}`);
    } catch (e) { fail(`upload ${name}`, e.message); }
  }

  // 3b. a REFUSED upload (no key): the route answers 401 at once and closes the
  //     socket about a second later. What the client receives is a report, not a proof.
  for (const [name, base] of [['through the Worker', via], ['direct', app]]) {
    try {
      const r = await ctx.req(base + DIAG, { method: 'POST', body: bytes, headers: { 'content-type': PROOF_TYPE }, timeoutMs: T.upload });
      out(`  · a refused ${UP}-byte POST (no key) ${name}: the client received ${r.status}`);
    } catch (e) {
      out(`  · a refused ${UP}-byte POST (no key) ${name}: the client received no status — ${e.code || e.message}`);
    }
  }

  // 4. what path reaches the origin (a report, except the first row)
  out('  · paths — sent → what the origin saw (through the Worker | direct):');
  const forms = [`${DIAG}?x=%2F`, `/${DIAG}`, `/api/readonly/a/../front-door`, `${DIAG}/%2e%2e/front-door`, `/api/readonly/%66ront-door`, `${DIAG}?a=1&a=2&b=%20x`];
  for (const [i, p] of forms.entries()) {
    const cell = async (base) => {
      try {
        const r = await send(base, { rawPath: p, ...(base === via ? pin : {}) });
        const b = json(r);
        return b && b.seen ? `${r.status} ${b.seen.path}` : `${r.status} (not the route)`;
      } catch (e) { if (e instanceof Stop) throw e; return `error ${e.code || e.message}`; }
    };
    // on a public host the key goes only to the diagnostic path as written (the sender refuses anything else),
    // and only when one of OUR routes covers the form: any other form may be the brand's own site's
    if (pub && !PUBLIC_KEY_PATH.test(p)) {
      out(`      ${p}  →  not sent: on a public host the session key goes only to ${DIAG} as written; this form could be answered by the brand's own site`);
      continue;
    }
    if (portal && !PUBLIC_KEY_PATH.test(p)) {
      out(`      ${p}  →  not sent: on a portal host the session key goes only to ${DIAG} as written; the app answers every other path there 404 or as the portal`);
      continue;
    }
    if (pub && !keyRoutes.some((pattern) => L.routeCoversUrl(pattern, host, p))) {
      out(`      ${p}  →  not sent: no route to the Worker covers it as written, and the brand's own site would receive the session key`);
      if (i === 0) fail('path %2F', `no route to the Worker covers ${p} — a route pattern is matched against the query string too: the diagnostic route must end in *`);
      continue;
    }
    const a = await cell(via);
    const b = await cell(app);
    out(`      ${p}  →  ${a}  |  ${b}${a === b ? '' : '   ← differs'}`);
    if (i === 0 && a !== `200 ${p}`) fail('path %2F', `the origin saw "${a}" for ${p}`);
  }

  // 5. a redirect passes unfollowed — /p is not a routed path of a public host
  if (pub) out('  · NOT tested on a public host: that a redirect passes unfollowed (GET /p) — /p is not routed here; the brand\'s own site would answer it.');
  else if (portal) {
    // on a portal host /p is not the app host's page list: the app sends it to the public host (or answers 404 when
    // there is none) — its own answer for this host, so there is nothing on the direct path to compare it with
    out('  · NOT applicable on a portal host: GET /p against the direct answer — the app answers /p differently here. That a redirect passes unfollowed is shown above (GET / arrived as the 302 to /portal/) and here:');
    try {
      const rw = await ctx.req(via + '/p', pin);
      const loc = String(rw.headers.location || '');
      if (rw.status === 302 && /^https:\/\/[^/]+\/p$/.test(loc)) pass(`GET /p: 302 to the public host ${loc.slice(8, -2).slice(0, 80)}, passed on unfollowed`);
      else if (rw.status === 404) out('  · GET /p: 404 — there is no public host to send it to; untested');
      else fail('redirect', `GET /p answered ${rw.status} through the Worker — on a portal host it is a 302 to the public host or a 404: the Worker followed it, or the origin answered otherwise`);
    } catch (e) { fail('redirect', e.message); }
  }
  else try {
    const rw = await ctx.req(via + '/p');
    const rd = await ctx.req(app + '/p');
    if (rw.status >= 300 && rw.status < 400 && rw.headers.location) {
      if (rw.status === rd.status && rw.headers.location === rd.headers.location) pass(`GET /p: ${rw.status} with the same Location as the direct path — passed on unfollowed`);
      else pass(`GET /p: ${rw.status} passed on unfollowed (direct: ${rd.status}; the Location differs or the direct path does not redirect — both are the origin's own answer for their host)`);
    } else if (rd.status >= 300 && rd.status < 400) fail('redirect', `GET /p is ${rd.status} direct but ${rw.status} through the Worker — the Worker followed it or the origin answered otherwise`);
    else out(`  · GET /p redirects on neither path (${rw.status} | ${rd.status}) — no public host exists to redirect to; untested`);
  } catch (e) { fail('redirect', e.message); }

  // 6. the cache
  if (pub) {
    // /scripts.js is the staff app's and not routed here; /api/manage-config is a routed GET the app answers without a key
    out('  · NOT tested on a public host: /scripts.js (twice, and against the direct answer) — that path is not routed here; the brand\'s own site would answer it.');
    try {
      const c = await cacheTwice(ctx, via, '/api/manage-config');
      if (c.ok) pass(`/api/manage-config twice: cf-cache-status ${c.seen.join(', ')} — not served from Cloudflare's cache`);
      else fail('cache', `/api/manage-config twice: cf-cache-status ${c.seen.join(', ')} — Cloudflare's cache is in the path (the Cache Rule for ${host}: ${PUBLIC_RUNBOOK})`);
      if (c.statuses.every((s) => s === 200)) pass('/api/manage-config answered 200 both times');
      else fail('manage-config', `/api/manage-config answered ${c.statuses.join(', ')}, not 200 twice — the route ${host}/api/manage-config is missing or names another Worker, or the app did not answer it for this host`);
    } catch (e) { fail('cache', e.message); }
  } else if (portal) {
    out('  · NOT applicable on a portal host: /scripts.js (twice, and against the direct answer) — the staff app\'s script is a 404 there (above). The same proof is made on the portal\'s own script.');
    try {
      // a .js file is what Cloudflare caches unasked: this pair is the proof that the Cache Rule for the hostname is in place
      const c = await cacheTwice(ctx, via, PORTAL_ASSET);
      if (c.ok) pass(`${PORTAL_ASSET} twice: cf-cache-status ${c.seen.join(', ')} — not served from Cloudflare's cache`);
      else fail('cache', `${PORTAL_ASSET} twice: cf-cache-status ${c.seen.join(', ')} — Cloudflare's cache is in the path (the Cache Rule for ${host}: ${PORTAL_RUNBOOK})`);
      const d = await ctx.req(app + PORTAL_ASSET);
      const h = (r) => crypto.createHash('sha256').update(r.body).digest('hex');
      if (c.first.status === 200 && d.status === 200 && h(c.first) === h(d)) pass(`${PORTAL_ASSET} through the Worker is byte-for-byte the direct answer`);
      else fail('cache', `${PORTAL_ASSET} differs from the direct answer (${c.first.status} | ${d.status})`);
    } catch (e) { fail('cache', e.message); }
    try {
      // The app's own Cache-Control here is `public, max-age=300` on the firm's portal and `no-store` on a brand's
      // (routes/portal.branding.js). So: cf-cache-status shows that CLOUDFLARE neither served nor stored it — not that
      // nothing may (a browser keeps the firm's answer five minutes by design) — and the header shows whose portal the
      // app took the request for, which is the brand seam (lib/portalBrand.js) seen through the front door.
      const c = await cacheTwice(ctx, via, PORTAL_BRANDING);
      const cc = String(c.first.headers['cache-control'] == null ? '' : c.first.headers['cache-control']);
      const want = brand == null ? 'public, max-age=300' : 'no-store';
      const squeeze = (v) => v.toLowerCase().replace(/\s+/g, '');
      if (!c.statuses.every((x) => x === 200)) fail('branding', `${PORTAL_BRANDING} answered ${c.statuses.join(', ')}, not 200 twice`);
      else if (c.ok) pass(`${PORTAL_BRANDING} twice: 200, cf-cache-status ${c.seen.join(', ')} — Cloudflare neither served nor stored it (the app's own header there is "${cc.slice(0, 60)}"${brand == null ? ': a browser may keep the firm\'s answer five minutes, by design' : ''})`);
      else fail('cache', `${PORTAL_BRANDING} twice: cf-cache-status ${c.seen.join(', ')} — Cloudflare's cache is in the path (the Cache Rule for ${host}: ${PORTAL_RUNBOOK})`);
      if (squeeze(cc) === squeeze(want)) pass(`${PORTAL_BRANDING} carries Cache-Control "${want}": the app took the request for ${brand == null ? "the firm's portal" : `the portal of brand ${brand}`}`);
      else fail('branding', `${PORTAL_BRANDING} carries Cache-Control "${cc.slice(0, 60)}", not "${want}" — the app did not take the request for ${brand == null ? "the firm's portal" : `the portal of brand ${brand}`} (the row's brand, or the host list an instance holds)`);
    } catch (e) { fail('branding', e.message); }
  } else try {
    const seen = [];
    let first = null;
    for (let i = 0; i < 2; i++) {
      const r = await ctx.req(via + '/scripts.js');
      seen.push(String(r.headers['cf-cache-status'] || 'absent').toUpperCase());
      if (i === 0) first = r;
    }
    const okSet = ['ABSENT', 'BYPASS', 'DYNAMIC'];
    if (seen.every((s) => okSet.includes(s))) pass(`/scripts.js twice: cf-cache-status ${seen.join(', ')} — not served from Cloudflare's cache`);
    else fail('cache', `/scripts.js twice: cf-cache-status ${seen.join(', ')} — Cloudflare's cache is in the path (the Cache Rule, runbook step 6)`);
    const d = await ctx.req(app + '/scripts.js');
    const h = (r) => crypto.createHash('sha256').update(r.body).digest('hex');
    if (first.status === d.status && h(first) === h(d)) pass('/scripts.js through the Worker is byte-for-byte the direct answer');
    else fail('cache', `/scripts.js differs from the direct answer (${first.status} | ${d.status})`);
    out('  · NOT testable with one routed host: that a PUBLIC host\'s 404 / 302 for /scripts.js never reaches an app host asking for the same path. Run prove again when a public host is routed.');
  } catch (e) { fail('cache', e.message); }

  // 7. the direct path's socket, for the record
  try {
    const d = await diag(send, app);
    if (d.j) socketLines(ctx, 'direct (no Worker)', d.j);
  } catch (_) { /* reported by prove --direct */ }
  if (pub) out(`  · Only the paths the zone's routes name reach the app on ${host}; every other path is answered by the brand's own site and was not asked. NOT tested here: a booking and a manage page in a browser — open one of each on the host by hand.`);
  else if (portal) out(`  · NOT tested here: the portal in a browser (the brand's logo, a login code), a short link or a migrated public path (302 to the public host), and a request that reaches an instance before its first load of the host list — ${PORTAL_RUNBOOK}, "What prove cannot see".`);
  else out('  · NOT tested here: a login through the host (Set-Cookie) — sign in at the host by hand (runbook step 8).');

  const local = !localNet ? ''
    : localNet === fails.length ? ' Every one was THIS MACHINE\'S NETWORK failing (a name not resolved, or no network), not an answer from the host: check the link and run prove again before touching the route.'
      : ` ${localNet} of the failures were this machine's network (a name not resolved, or no network); the others are answers from the host and stand.`;
  if (fails.length) return noGo(`${fails.length} proof(s) failed through ${host}: ${[...new Set(fails)].join(', ')}.${local}`);
  if (portal) return go(`every proof passed through the portal host ${host}.`, `Fred: open https://${host}${PORTAL_PAGE} by hand — the ${brand == null ? "firm's" : "brand's"} logo, then request a code (${PORTAL_RUNBOOK})`);
  if (pub) return go(`every proof passed through the public host ${host}.`, `Fred: open a booking link and a manage link on ${host} by hand (${PUBLIC_RUNBOOK})`);
  return go(`every proof passed through ${host}.`, 'Fred: sign in at the host by hand (runbook step 8)');
}

// ─────────────────────────────────────────────────────────────────────────────
// main
// ─────────────────────────────────────────────────────────────────────────────

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
/** The stage that is running, for interrupt(). */
const live = { ctx: null, interrupted: false };

/**
 * SIGINT / SIGTERM / SIGHUP (a closed terminal or a dropped session sends
 * the last; node's default for it is to die at once, children left running).
 * The children run in their own process groups, so the terminal's Ctrl-C
 * never reaches them: kill them here, remove wrangler's
 * temp log directories, and end on ONE NO-GO line that does not pretend to
 * know whether a call in flight completed. The database lock and any open
 * transaction end with the connection, i.e. with this process.
 * Synchronous throughout: nothing may run between the line and the exit.
 */
function interrupt(signal, { write = (s) => fs.writeSync(1, s + '\n'), exit = (c) => process.exit(c) } = {}) {
  if (live.interrupted) return;
  live.interrupted = true;
  const ctx = live.ctx;
  const doing = ctx && ctx.inFlight ? `wrangler ${ctx.inFlight}` : null;
  const pids = L.killActive();
  if (ctx) for (const d of ctx.tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* best effort */ } }
  const line = noGo(`interrupted (${signal})${doing ? ` during \`${doing}\`` : ''}; ${pids.length} child process(es) killed; the database lock ends with this process. Whatever was in flight may or may not have completed — a \`wrangler secret put\` included: the row is never behind the Worker, and the repair is ${CMD} secret --apply (it sends the stored secret again and makes no new one). Run ${CMD} check first. A ✓ above is what was done.`).line;
  write('');
  write((ctx ? ctx.masker : L.makeMasker()).mask(line));
  exit(1);
}

/** Run one stage. → { ok, line }; the line is already printed, last. Never throws. */
async function main(argv, deps = {}) {
  const write = deps.write || ((s) => process.stdout.write(s + '\n'));
  let ctx = null;
  let result;
  try {
    const args = parseArgs(argv);
    ctx = makeContext(args, deps);
    live.ctx = ctx;
    live.interrupted = false;
    ctx.out(`front door — ${args.stage}${args.apply ? ' --apply' : ' (read-only)'}${args.host ? ` — ${args.host}` : ''}${ctx.stub ? '   [REHEARSAL: stand-in Cloudflare API, scratch database]' : ''}`);
    const cfg = await ctx.loadConfig();
    ctx.out(`  · config: ${ctx.configPath}; account ${ctx.masker.mask(cfg.account)}`);
    const fn = { check: stageCheck, deploy: stageDeploy, secret: (c) => stageSecret(c, { rotate: false }), rotate: (c) => stageSecret(c, { rotate: true }), host: stageHost, prove: stageProve }[args.stage];
    result = await fn(ctx);
  } catch (err) {
    const safe = ctx ? ctx.masker.mask(err && err.message) : L.makeMasker().mask(err && err.message);
    result = err instanceof Stop ? noGo(safe) : noGo(`stopped on an error: ${String(safe).slice(0, 400)}. A ✓ above is what was done; the stage can be run again.`);
  } finally {
    if (ctx) await ctx.close().catch(() => {});
    if (live.ctx === ctx) live.ctx = null;
  }
  // one line, the last one, and nothing in it that the masker would have caught
  const line = (ctx ? ctx.masker.mask(result.line) : L.makeMasker().mask(result.line)).replace(/\s*\n\s*/g, ' ');
  // an interrupt has printed the verdict already: there is only ever one
  if (live.interrupted) return { ok: false, line: 'interrupted' };
  write('');
  write(line);
  return { ok: result.ok, line };
}

module.exports = { main, parseArgs, request, makeContext, interrupt, nextStep, routesFor, wholeHostState, publicRouteState, keyedSender, PUBLIC_KEY_PATH, PORTAL_404, PORTAL_PAGE, PORTAL_ASSET, PORTAL_BRANDING, notOurKeyGate, APP_NO_KEY_ERROR, APP_DIAG_CACHE_CONTROL, SIGNALS, WORKER, DIAG, STAGES, UPLOAD_BYTES, PROOF_TYPE };

if (require.main === module) {
  for (const sig of SIGNALS) process.on(sig, () => interrupt(sig));
  main(process.argv.slice(2)).then((r) => { process.exit(r.ok ? 0 : 1); }, () => { process.stdout.write('\nNO-GO — the script itself failed.\n'); process.exit(1); });
}
