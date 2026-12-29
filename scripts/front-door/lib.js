// scripts/front-door/lib.js
//
/**
 * The parts of scripts/frontDoor.js that are worth testing on their own
 * (hosts-routes S4b2): the output masker, the bounded child runner, the
 * config file, host-name and address judgement, and the database half of the
 * `secret` / `rotate` / `host` / `hostname` stages (an app host, a brand's public host, a portal host, and a client's own hostname). No stage logic lives here and nothing
 * here prints: scripts/frontDoor.js owns every line that reaches a terminal.
 *
 * Tests: tests/frontDoorScript.test.js (in memory) and
 * tests/frontDoorScript.mysql.test.js (real engine, gated).
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

// ─────────────────────────────────────────────────────────────────────────────
// The masker
// ─────────────────────────────────────────────────────────────────────────────

/** Never shown in any form. */
const HIDDEN = '<hidden>';

// the last label is letters: `wrangler@4.168.0` (a package at a version) is not an address
const RE_EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;
const RE_RUN_APP = /(?:https?:\/\/)?[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.run\.app\b/gi;
const RE_BEARER = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const RE_HEX32 = /\b[0-9a-f]{32}\b/gi;

/**
 * A masker knows VALUES (each with how it may be shown) and four SHAPES that
 * are masked whether or not anybody registered them: an email address, a
 * *.run.app host or URL, a Bearer token, and a 32-hex id (a Cloudflare
 * account, zone or version id — shown as its last 4 characters).
 *
 *   add(value, { label, tail })   tail = how many trailing characters may be
 *                                 shown (0 = none; at most 4, whatever is asked)
 *   mask(text)                    → the text with every value and shape replaced
 *   lines(write)                  → { push(chunk), end() }: a stream filter
 *                                 that emits COMPLETE lines only, so a value
 *                                 split across two chunks is whole again
 *                                 before it is looked for
 */
function makeMasker() {
  const values = [];           // { value, shown }, longest first
  function add(value, { label = 'secret', tail = 0 } = {}) {
    if (typeof value !== 'string') return;
    const v = value.trim();
    // Too short to tell from ordinary text: masking it would shred the output
    // and hide nothing.
    if (v.length < 6) return;
    if (values.some((x) => x.value === v)) return;
    const n = Math.max(0, Math.min(4, tail | 0, Math.floor(v.length / 4)));
    values.push({ value: v, shown: n > 0 ? `<${label} …${v.slice(-n)}>` : `<${label}>` });
    values.sort((a, b) => b.value.length - a.value.length);
  }
  // PUBLIC values the four shapes must not shred: a DNS validation record's value is to be copied out whole, and one
  // may be 32 hex characters. A registered value always wins — it is replaced first, so an allowed text that IS a
  // secret, or holds one, is still masked — and nothing shorter than 16 characters is taken.
  const allowed = [];
  function allow(value) {
    if (typeof value !== 'string') return;
    const v = value.trim();
    if (v.length < 16 || v.length > 512 || !/^[A-Za-z0-9._~+/=-]+$/.test(v) || allowed.includes(v)) return;
    allowed.push(v);
    allowed.sort((a, b) => b.length - a.length);
  }
  function mask(text) {
    let s = String(text == null ? '' : text);
    for (const { value, shown } of values) {
      if (s.includes(value)) s = s.split(value).join(shown);
    }
    // an allowed value is held aside while the shapes run, and put back as it was
    const held = [];
    for (const v of allowed) {
      if (!s.includes(v)) continue;
      const key = `\u0000${held.length}\u0000`;
      held.push([key, v]);
      s = s.split(v).join(key);
    }
    s = s
      .replace(RE_RUN_APP, '<origin>')
      .replace(RE_EMAIL, '<email>')
      .replace(RE_BEARER, '$1 ' + HIDDEN)
      .replace(RE_HEX32, (m) => `<id …${m.slice(-4)}>`);
    for (const [key, v] of held) s = s.split(key).join(v);
    return s;
  }
  function lines(write) {
    let buf = '';
    return {
      push(chunk) {
        buf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          write(mask(buf.slice(0, i)));
          buf = buf.slice(i + 1);
        }
      },
      end() {
        if (buf) write(mask(buf));
        buf = '';
      },
    };
  }
  return { add, allow, mask, lines, size: () => values.length };
}

// ANSI colour and cursor codes: wrangler writes them even to a pipe.
const RE_ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const stripAnsi = (s) => String(s).replace(RE_ANSI, '');

// ─────────────────────────────────────────────────────────────────────────────
// A child process with a time limit
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Run a command to its end or to `timeoutMs`, whichever comes first.
 *   input     written to the child's stdin, which is then closed (a secret
 *             travels this way: never in argv, never in the environment)
 *   onChunk   (stream, buffer) for live output; the caller masks
 * The child gets its own process group and the WHOLE group is killed on
 * timeout — `npx` starts node, which may start more.
 * → { code, signal, timedOut, pid, stdout, stderr, ms }. Never throws: a command
 *   that cannot be started comes back as code null with `error`.
 *
 * Because the child is in its own group, a Ctrl-C in the terminal does NOT
 * reach it: every live child is kept in `active`, and killActive() — called
 * by the script's SIGINT / SIGTERM / SIGHUP handler — kills each one's group.
 */
const active = new Set();
function killGroupOf(child) {
  if (!child || !child.pid) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch (_) {
    try { child.kill('SIGKILL'); } catch (__) { /* already gone */ }
  }
}
/** Kill every child still running. → the pids that were signalled. */
function killActive() {
  const pids = [];
  for (const child of active) { pids.push(child.pid); killGroupOf(child); }
  return pids;
}

function runChild(cmd, args, { env, cwd, input, timeoutMs = 60000, onChunk } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let child;
    let done = false;
    let timedOut = false;
    const out = [];
    const err = [];
    const finish = (extra) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child) active.delete(child);
      resolve({
        code: null, signal: null, timedOut, pid: child ? child.pid : null,
        stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'),
        ms: Date.now() - started, ...extra,
      });
    };
    const killGroup = () => killGroupOf(child);
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
      // 'close' waits for every holder of the pipes; a grandchild that
      // escaped the group could hold them open for ever. Do not wait for it,
      // and let go of the pipes so this process can end.
      setTimeout(() => {
        for (const s of [child && child.stdout, child && child.stderr, child && child.stdin]) { try { if (s) s.destroy(); } catch (_) { /* gone */ } }
        finish({ signal: 'SIGKILL' });
      }, 500).unref();
    }, timeoutMs);
    try {
      child = spawn(cmd, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (e) {
      finish({ error: e.message });
      return;
    }
    active.add(child);
    child.on('error', (e) => finish({ error: e.message }));
    child.stdout.on('data', (d) => { out.push(d); if (onChunk) onChunk('stdout', d); });
    child.stderr.on('data', (d) => { err.push(d); if (onChunk) onChunk('stderr', d); });
    child.stdin.on('error', () => { /* the child closed its stdin first */ });
    child.stdin.end(input == null ? undefined : input);
    child.on('close', (code, signal) => finish({ code, signal }));
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// What wrangler is given: its environment and its directory
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Names copied from the shell into wrangler's environment — and no other.
 * PATH finds npx and node; HOME is where npm keeps its cache and wrangler its
 * login (macOS: ~/Library/Preferences/.wrangler, or ~/.wrangler when that
 * directory exists — wrangler 4.168.0 getGlobalConfigPath / xdgConfig);
 * XDG_CONFIG_HOME moves that login when set, so it is the one thing the OAuth
 * login needs besides HOME; TMPDIR; the locale; the proxy variables.
 * Everything else stays behind: a shell CLOUDFLARE_API_TOKEN (wrangler would
 * use it INSTEAD of the login), CLOUDFLARE_API_BASE_URL, CLOUDFLARE_ACCOUNT_ID,
 * WRANGLER_API_ENVIRONMENT, WRANGLER_LOG*, WRANGLER_OUTPUT_FILE_*, npm_config_*.
 */
const WRANGLER_ENV_PASS = [
  'PATH', 'HOME', 'TMPDIR', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'XDG_CONFIG_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
];

/**
 * wrangler's whole environment. `rehearsal` (the stand-in API) adds the two
 * variables that point wrangler at it; the caller has already checked that
 * the base URL is on 127.0.0.1.
 */
function wranglerEnv(env, { account, logDir, rehearsal = false }) {
  const out = {};
  for (const k of WRANGLER_ENV_PASS) if (typeof env[k] === 'string' && env[k] !== '') out[k] = env[k];
  if (rehearsal) {
    out.CLOUDFLARE_API_BASE_URL = env.CLOUDFLARE_API_BASE_URL;
    if (env.CLOUDFLARE_API_TOKEN) out.CLOUDFLARE_API_TOKEN = env.CLOUDFLARE_API_TOKEN;
  }
  return {
    ...out,
    CLOUDFLARE_ACCOUNT_ID: account,       // by env, never in wrangler.toml
    CI: '1',                              // ci-info: no prompt, no OAuth browser flow
    WRANGLER_SEND_METRICS: 'false',
    WRANGLER_SEND_ERROR_REPORTS: 'false', // undefined = wrangler ASKS after a crash
    WRANGLER_LOG_PATH: logDir,            // its debug log: kept out of ~/Library and removed by the caller
    WRANGLER_LOG_SANITIZE: 'true',        // the default, said out loud
    NO_COLOR: '1', FORCE_COLOR: '0',
  };
}

const WORKER_DIR_ENTRIES = { required: ['src', 'wrangler.toml'], optional: ['README.md', '.wrangler'] };
const WORKER_SRC_ENTRIES = ['handler.js', 'index.mjs'];

/**
 * The Worker's directory holds exactly what the repository put there. By a
 * DIRECTORY LISTING, not git: `.env` is gitignored, so `git status` is blind
 * to the one file that matters most — wrangler loads `.env` and `.env.local`
 * from its working directory into its own environment (4.168.0: the yargs
 * check `process.env = loadDotEnv(getDefaultEnvFiles(args.env)…)`), and a
 * stray one could name another API base and be handed the real token and the
 * secret. Also refused by being unknown: `.dev.vars`, `wrangler.json(c)`
 * (which outrank wrangler.toml: findWranglerConfig tries json, jsonc, toml in
 * that order), `package.json`, `node_modules`. `.wrangler/` is wrangler's own
 * build directory; `.wrangler/deploy/` inside it is a config REDIRECT
 * (PATH_TO_DEPLOY_CONFIG) and is refused. Throws Stop.
 */
function assertWorkerDir(dir) {
  const list = (d) => { try { return fs.readdirSync(d).sort(); } catch (e) { throw new Stop(`cannot list ${d} (${e.code || 'error'})`); } };
  const top = list(dir);
  const known = [...WORKER_DIR_ENTRIES.required, ...WORKER_DIR_ENTRIES.optional];
  const stray = top.filter((n) => !known.includes(n));
  if (stray.length) throw new Stop(`cloudflare/front-door holds ${stray.length} file(s) the repository did not put there: ${stray.map((n) => n.slice(0, 40)).join(', ')} — wrangler reads .env files and other configs from this directory; remove them. Nothing was run`);
  const miss = WORKER_DIR_ENTRIES.required.filter((n) => !top.includes(n));
  if (miss.length) throw new Stop(`cloudflare/front-door/${miss.join(', ')} is missing`);
  const src = list(path.join(dir, 'src'));
  if (src.join(',') !== [...WORKER_SRC_ENTRIES].sort().join(',')) throw new Stop(`cloudflare/front-door/src must hold exactly ${WORKER_SRC_ENTRIES.join(' and ')} — it holds ${src.map((n) => n.slice(0, 40)).join(', ') || 'nothing'}. Nothing was run`);
  if (top.includes('.wrangler') && list(path.join(dir, '.wrangler')).includes('deploy')) {
    throw new Stop('cloudflare/front-door/.wrangler/deploy exists — wrangler would take its configuration from the file it names instead of wrangler.toml; remove the .wrangler directory. Nothing was run');
  }
  return top;
}

// ─────────────────────────────────────────────────────────────────────────────
// The config file (local/front-door.env)
// ─────────────────────────────────────────────────────────────────────────────

const RE_ACCOUNT = /^[0-9a-f]{32}$/;
const RE_VERSION = /^\d+\.\d+\.\d+$/;

/** KEY=VALUE lines; `#` comments; optional quotes. Unknown keys are kept. */
function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/**
 * Read and judge the config. Throws an Error whose message is safe to print
 * (it never contains a value from the file).
 */
function loadConfig(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    throw new Error(`cannot read the config file ${file} (${e.code || 'error'}) — pass --config <path> if it lives elsewhere`);
  }
  return judgeConfig(parseEnvFile(text), file);
}

function judgeConfig(kv, file = 'the config file') {
  const account = String(kv.CLOUDFLARE_ACCOUNT_ID || '').trim().toLowerCase();
  const other = String(kv.FRONT_DOOR_OTHER_ACCOUNT_ID || '').trim().toLowerCase();
  const version = String(kv.WRANGLER_VERSION || '').trim();
  const zone = String(kv.FRONT_DOOR_APP_ZONE || '').trim().toLowerCase();
  if (!account) throw new Error(`CLOUDFLARE_ACCOUNT_ID is missing from ${file}`);
  if (!RE_ACCOUNT.test(account)) throw new Error(`CLOUDFLARE_ACCOUNT_ID in ${file} is not a 32-hex account id`);
  if (!other) throw new Error(`FRONT_DOOR_OTHER_ACCOUNT_ID is missing from ${file} — it is the guard against the wrong account`);
  if (other === account) throw new Error(`CLOUDFLARE_ACCOUNT_ID equals FRONT_DOOR_OTHER_ACCOUNT_ID in ${file} — that is the account the Worker must never go to`);
  if (!RE_VERSION.test(version)) throw new Error(`WRANGLER_VERSION in ${file} must be an exact version (x.y.z)`);
  if (zone && !isHostname(zone)) throw new Error(`FRONT_DOOR_APP_ZONE in ${file} is not a domain name`);
  return { account, other, version, zone: zone || null, file, ...judgePlatform(kv, zone, file) };
}

/**
 * The three keys of a CLIENT's own hostname (Cloudflare for SaaS, hosts-routes
 * S5b) — all optional until the `platform` / `hostname` stages are used:
 *   FRONT_DOOR_PLATFORM_ZONE    the zone the custom hostnames are created on.
 *                               A zone of its own: its route `*` + `/*` takes
 *                               every hostname of the zone, so it is never
 *                               FRONT_DOOR_APP_ZONE, nor inside it, nor around it.
 *   FRONT_DOOR_CNAME_TARGET     what a client points their ONE CNAME at
 *                               (default hosts.<platform zone>)
 *   FRONT_DOOR_FALLBACK_ORIGIN  the zone's fallback origin record
 *                               (default fallback.<platform zone>)
 * → { platformZone, cnameTarget, fallbackOrigin } — all null when the zone is
 * not configured. Throws an Error that names no value of the file.
 */
function judgePlatform(kv, zone, file) {
  const read = (k) => String(kv[k] || '').trim().toLowerCase();
  const platformZone = read('FRONT_DOOR_PLATFORM_ZONE');
  if (!platformZone) {
    for (const k of ['FRONT_DOOR_CNAME_TARGET', 'FRONT_DOOR_FALLBACK_ORIGIN']) {
      if (read(k)) throw new Error(`${k} is set in ${file} without FRONT_DOOR_PLATFORM_ZONE — it is a name under that zone`);
    }
    return { platformZone: null, cnameTarget: null, fallbackOrigin: null };
  }
  if (!isHostname(platformZone)) throw new Error(`FRONT_DOOR_PLATFORM_ZONE in ${file} is not a domain name`);
  if (zone && (platformZone === zone || isUnderZone(platformZone, zone) || isUnderZone(zone, platformZone))) {
    throw new Error(`FRONT_DOOR_PLATFORM_ZONE in ${file} is FRONT_DOOR_APP_ZONE, or one lies inside the other — the zone of client hostnames is a zone of its own: its route */* takes every hostname of the zone`);
  }
  const cnameTarget = read('FRONT_DOOR_CNAME_TARGET') || `hosts.${platformZone}`;
  const fallbackOrigin = read('FRONT_DOOR_FALLBACK_ORIGIN') || `fallback.${platformZone}`;
  for (const [k, v] of [['FRONT_DOOR_CNAME_TARGET', cnameTarget], ['FRONT_DOOR_FALLBACK_ORIGIN', fallbackOrigin]]) {
    if (!isHostname(v) || !isUnderZone(v, platformZone)) throw new Error(`${k} in ${file} is not a host name under FRONT_DOOR_PLATFORM_ZONE`);
  }
  if (cnameTarget === fallbackOrigin) throw new Error(`FRONT_DOOR_CNAME_TARGET equals FRONT_DOOR_FALLBACK_ORIGIN in ${file} — the target is a CNAME TO the fallback origin: two records, two names`);
  return { platformZone, cnameTarget, fallbackOrigin };
}

/**
 * Why `host` cannot be a client hostname — or null when it can. Pure.
 *   - fewer than three labels: the apex of a zone, or it may be (which names
 *     are apexes is not knowable from here; a three-label apex such as
 *     example.co.uk is the client's to know). A client points ONE CNAME at us,
 *     an apex cannot carry one, and apex proxying is an Enterprise add-on
 *     [docs 2026-12-10, Cloudflare for SaaS plans: "Apex proxying/BYOIP … Paid add-on", Enterprise].
 *   - the platform zone or a name under it: "Do not configure a custom
 *     hostname which matches the zone name" [docs, same day, getting started],
 *     and the names under it are ours (the fallback origin, the CNAME target).
 *   - FRONT_DOOR_APP_ZONE or a name under it: a host of ours is attached by a
 *     Custom Domain or a route (the `host` stage), never as a custom hostname.
 */
function clientHostnameRefusal(host, { platformZone, zone, apex = false } = {}) {
  if (!isHostname(host)) return `"${String(host).slice(0, 80)}" is not a lower-case DNS host name`;
  // `apex`: the caller has been told the name is a zone's apex (--apex) and shows, itself, that the zone is hosted at
  // Cloudflare — the one place an apex can carry a CNAME (flattened) [docs 2026-12-16, CNAME flattening]
  if (!apex && host.split('.').length < 3) return `${host} has fewer than three labels — the apex of a zone, or it may be. A client's hostname is a SUBDOMAIN (www.…, book.…): the client points ONE CNAME at us, an apex cannot carry a CNAME, and apex proxying is an Enterprise add-on at Cloudflare. The one exception is an apex whose zone is hosted AT Cloudflare (a CNAME at the apex is flattened there): add --apex, and the stage goes on only when the name's public NS records all end in .ns.cloudflare.com`;
  if (platformZone && (host === platformZone || isUnderZone(host, platformZone))) return `${host} is the platform zone or a name under it — those names are ours (the fallback origin, the CNAME target), and a custom hostname is never the zone's own name`;
  if (zone && (host === zone || isUnderZone(host, zone))) return `${host} is under FRONT_DOOR_APP_ZONE — a host of ours is attached by the host stage (a Custom Domain or a route), not as a client's custom hostname`;
  return null;
}

/** Cloudflare's id of a custom hostname [docs 2026-12-10, Delete Custom Hostname: custom_hostname_id maxLength 36, minLength 36; the examples are UUIDs]. */
const RE_CUSTOM_HOSTNAME_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** `status` values that mean the hostname no longer routes to us, or never will [docs, same day, "Validation status": Moved, Deleted, Blocked]. */
const CUSTOM_HOSTNAME_GONE = Object.freeze(['moved', 'pending_deletion', 'deleted', 'pending_blocked', 'blocked', 'test_blocked']);
/**
 * `status` values under which the hostname itself is in service [docs, same day, List Custom Hostnames, the `status`
 * enum: active, pending, active_redeploying, moved, pending_deletion, deleted, pending_blocked, pending_migration,
 * pending_provisioned, test_pending, test_active, test_active_apex, test_blocked, test_failed, provisioned, blocked].
 * The enum is documented; what each value MEANS beyond its name is not, for most of them — so an active row is left
 * alone only under these two, and every other value is a NO-GO for it.
 */
const CUSTOM_HOSTNAME_SERVING = Object.freeze(['active', 'active_redeploying']);

/**
 * A custom hostname record as Cloudflare answers it, read for what the stages
 * need. Pure. "Treat a custom hostname as ready for production traffic when:
 * result.status is active. result.ssl.status is active." [docs 2026-12-10,
 * Cloudflare for SaaS getting started, "Check when a custom hostname is ready"]
 * → { id, hostname, status, ssl, ready, gone, errors: [text…], method, txt: [{ name, value, status }] }
 *   errors = verification_errors (strings) and ssl.validation_errors[].message
 *   [docs, same day, List Custom Hostnames: both fields as shown in the response example].
 */
function customHostnameState(rec) {
  const r = rec && typeof rec === 'object' ? rec : {};
  const sslObj = r.ssl && typeof r.ssl === 'object' ? r.ssl : {};
  const status = typeof r.status === 'string' ? r.status : 'unknown';
  const ssl = typeof sslObj.status === 'string' ? sslObj.status : 'none';
  const errors = [];
  for (const e of Array.isArray(r.verification_errors) ? r.verification_errors : []) errors.push(`hostname: ${String(e).replace(/\s+/g, ' ').slice(0, 200)}`);
  for (const e of Array.isArray(sslObj.validation_errors) ? sslObj.validation_errors : []) errors.push(`certificate: ${String(e && e.message != null ? e.message : e).replace(/\s+/g, ' ').slice(0, 200)}`);
  // the certificate's TXT validation records [docs 2026-12-16, Cloudflare for SaaS "TXT" validation: ssl.method "txt",
  // ssl.validation_records[] { status, txt_name, txt_value }; "These records can change between certificate orders"].
  // Public DNS data the tenant creates; only records that carry both a name and a value as plain DNS text are kept.
  const txt = [];
  for (const v of Array.isArray(sslObj.validation_records) ? sslObj.validation_records : []) {
    if (!v || typeof v.txt_name !== 'string' || typeof v.txt_value !== 'string') continue;
    const name = v.txt_name.trim().toLowerCase().replace(/\.$/, '');
    const value = v.txt_value.trim();
    if (!/^[a-z0-9_]([a-z0-9_.-]{0,251}[a-z0-9])?$/.test(name) || !/^[A-Za-z0-9._~+/=-]{8,512}$/.test(value)) continue;
    if (!txt.some((t) => t.name === name && t.value === value)) txt.push({ name, value, status: typeof v.status === 'string' ? v.status.slice(0, 20) : null });
  }
  return {
    id: typeof r.id === 'string' ? r.id : null, hostname: typeof r.hostname === 'string' ? r.hostname.toLowerCase() : null,
    status: status.slice(0, 40), ssl: ssl.slice(0, 40), ready: status === 'active' && ssl === 'active', gone: CUSTOM_HOSTNAME_GONE.includes(status), errors,
    method: typeof sslObj.method === 'string' ? sslObj.method.slice(0, 20) : null, txt,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Host names and addresses
// ─────────────────────────────────────────────────────────────────────────────

const RE_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Lower-case DNS syntax, at least two labels, no trailing dot, ≤ 253. */
function isHostname(h) {
  if (typeof h !== 'string' || !h || h.length > 253) return false;
  const labels = h.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((l) => RE_LABEL.test(l))) return false;
  return !/^\d+$/.test(labels[labels.length - 1]);      // not an IPv4 address
}

/** True when `host` is a name strictly below `zone` (never the zone itself). */
function isUnderZone(host, zone) {
  return typeof host === 'string' && typeof zone === 'string' && host.length > zone.length + 1 && host.endsWith('.' + zone);
}

/**
 * Does a Worker route pattern cover requests for `host`? Cloudflare's rules
 * (developers.cloudflare.com/workers/configuration/routing/routes/, "Matching
 * behavior"): the only operator is `*`; "If a route pattern hostname begins
 * with *, then it matches the host and all subhosts" — `*example.com/` covers
 * example.com and www.example.com, `*.example.com/` covers www.example.com
 * but not example.com; a pattern "may optionally begin with http:// or
 * https://". The path part is not judged: a route for any path of the host
 * is a route for the host.
 */
function routeCoversHost(pattern, host) {
  if (typeof host !== 'string' || !host) return false;
  const h = routeParts(pattern).host;
  if (!h) return false;
  if (h.startsWith('*')) return host.endsWith(h.slice(1));
  return h === host;
}

/** A route pattern's two halves, lower-cased, the optional scheme dropped: { host, path } ('' when absent). */
function routeParts(pattern) {
  if (typeof pattern !== 'string') return { host: '', path: '' };
  const p = pattern.trim().toLowerCase().replace(/^https?:\/\//, '');
  const slash = p.indexOf('/');
  return slash >= 0 ? { host: p.slice(0, slash), path: p.slice(slash) } : { host: p, path: '' };
}

/**
 * A route pattern as Cloudflare reads it: { scheme, host, path }. The host is
 * lower-cased; the PATH IS KEPT AS WRITTEN — "The path component of route
 * patterns is case sensitive" — and a pattern with no path has "an implied
 * path of /" (the same page, read 2026-12-09), so a bare `example.com` is a
 * route for the root only, not for the hostname.
 */
function routeSplit(pattern) {
  if (typeof pattern !== 'string') return { scheme: '', host: '', path: '' };
  const t = pattern.trim();
  const m = /^(https?):\/\//i.exec(t);
  const rest = m ? t.slice(m[0].length) : t;
  const slash = rest.indexOf('/');
  const host = (slash >= 0 ? rest.slice(0, slash) : rest).toLowerCase();
  return { scheme: m ? m[1].toLowerCase() : '', host, path: host ? (slash >= 0 ? rest.slice(slash) : '/') : '' };
}

/**
 * Does a route pattern cover an https request for `host` + `pathAndQuery`
 * (the path as sent, with its query string when it has one)? The rules of
 * developers.cloudflare.com/workers/configuration/routing/routes/, read
 * 2026-12-09: "The only supported operator is the wildcard (*), which matches
 * zero or more of any character"; "Route patterns may not contain infix
 * wildcards or query parameters" — so a wildcard stands only at the START of
 * the hostname and at the END of the path; "If a route pattern path ends with
 * *, then it matches all suffixes of that path"; and "Route pattern matching
 * considers the entire request URL, including the query parameter string" —
 * a pattern with no trailing * does NOT cover the same path with a query
 * string. "If you include http:// or https://, it will only match HTTP or
 * HTTPS requests, respectively" (the same page, read 2026-12-09) — a pattern
 * that names http:// covers no https request. This function UNDER-matches on
 * purpose: it is asked only about routes that name our own Worker, where a
 * route wrongly counted as covering would send a session key past the Worker.
 * For anybody else's route ask routeMightTake.
 * Literal only: whatever Cloudflare normalises in a URL before it matches a
 * route is not modelled, so a path that is covered only after normalisation
 * counts as not covered.
 */
function routeCoversUrl(pattern, host, pathAndQuery) {
  if (typeof pathAndQuery !== 'string' || !pathAndQuery.startsWith('/')) return false;
  const r = routeSplit(pattern);
  if (r.scheme === 'http' || !routeCoversHost(pattern, host)) return false;
  if (r.path.endsWith('*')) return pathAndQuery.startsWith(r.path.slice(0, -1));
  return pathAndQuery === r.path;
}

/**
 * MIGHT this route pattern take a request for `host` + `path`? The
 * OVER-matching twin of routeCoversUrl, for routes that do NOT name our
 * Worker: a yes here means "a request for that path may run somebody else's
 * code or reach the site behind it", and the caller then sends no key. So
 * every doubt is a yes: the scheme is ignored; a port and a trailing dot on
 * the pattern's hostname are dropped; a hostname that begins with * matches
 * when the host ends with the rest (`*` alone matches every host); the path,
 * less one trailing *, takes it when it is a prefix of `path` OR begins with
 * `path` (a more specific route: `<path>/*`, `<path>?*`), compared without
 * regard to case. A pattern that cannot be read is a yes.
 */
function routeMightTake(pattern, host, path) {
  if (typeof pattern !== 'string' || !pattern.trim()) return true;
  if (typeof host !== 'string' || !host || typeof path !== 'string') return true;
  const t = pattern.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  const slash = t.indexOf('/');
  const h = (slash >= 0 ? t.slice(0, slash) : t).replace(/:\d*$/, '').replace(/\.$/, '');
  const want = host.toLowerCase().replace(/\.$/, '');
  const hostHit = h.startsWith('*') ? want.endsWith(h.slice(1)) : h === want;
  if (!hostHit) return false;
  const raw = slash >= 0 ? t.slice(slash) : '/';
  const p = raw.endsWith('*') ? raw.slice(0, -1) : raw;
  const q = path.toLowerCase();
  return q.startsWith(p) || p.startsWith(q);
}

/**
 * The paths of a brand's public host that are routed to the Worker — every
 * one the app's landing allowlist serves there (routes/pageLanding.js
 * landingAllowed) but `/favicon.ico`, which stays the brand's own site's.
 * tests/frontDoorScript.test.js holds the two together: a sample request for
 * every line of the allowlist must be covered by a route here, and the count
 * of the allowlist's lines is pinned, so a path added there without a route
 * here fails the suite.
 *
 * A route pattern is matched against the WHOLE URL, query string included,
 * and one route takes every method. So:
 *   - a prefix is a FOLDER, never a bare letter: `/m` and `/m/*`, never `/m*`
 *     (it would take /media… and /mediation… of the brand's own site); `/p`
 *     and `/p/*`, never `/p*` (/pricing…); `/u/*` never /uploads…; `/c/*`
 *     never /contact; `/t/*` never /tag/…; `/f/*` never /faq; `/d/*`, `/r/*`
 *     and `/v/*` alike. `/m?…` and `/p?…` stay the brand's own site's: the
 *     app's pages never ask them that way;
 *   - `/forms/render.html*` ends in `*` because that page is only ever asked
 *     WITH a query string [src routes/f.js: 302 /forms/render.html?form_key=…];
 *     `/forms/hooks/*` is that page's per-form scripts. `/forms` itself and
 *     every other path under it stay the brand's;
 *   - the three files the pages name with no query string are EXACT routes:
 *     `/theme.css`, `/css/yc-forms.css`, `/js/yc-forms.js` [src
 *     public/forms/render.html, pinned by the test]. With a query string they
 *     would be the brand's own site's; a cache-buster added to one of those
 *     tags needs its route to gain a `*`;
 *   - the two vendored files are EXACT routes too, each by its full name —
 *     never a folder route: `/js/vendor/*` would hand a tenant's own
 *     /js/vendor/… files to the app the moment the route is saved. So a
 *     VERSION BUMP of a vendored file CHANGES THIS LIST: the new name's route
 *     (and Cache Rule clause) must exist on every brand host BEFORE the
 *     deploy that serves the new name, or forms there lose the file; the old
 *     name's route is deleted by hand afterwards (the drift guard in
 *     tests/frontDoorScript.test.js says so when it fails);
 *   - the diagnostic route `prove` asks stays LAST, and ends in `*` because
 *     it is asked with a query string.
 * `check` requires a route `<host><path>` naming the Worker for each; the
 * `routes` stage creates the missing ones; publicCacheRuleExpression is the
 * Cache Rule of the same list.
 */
const PUBLIC_ROUTE_PATHS = Object.freeze([
  '/b/*', '/book/*', '/api/book/*', '/m', '/m/*', '/api/m/*', '/api/manage-config', '/u/*',
  '/c/*', '/t/*', '/d/*', '/r/*', '/v/*', '/api/v/*', '/p', '/p/*', '/f/*',
  '/forms/render.html*', '/forms/hooks/*', '/api/ext/*',
  '/docReq*', '/api/public/docs/*', '/api/public/get-upload-link', '/api/public/upload-landed', '/api/public/upload-complete',
  '/theme.css', '/css/yc-forms.css', '/js/yc-forms.js', '/css/vendor/bootstrap-5.3.3.min.css', '/js/vendor/sweetalert2-11.26.25.all.min.js',
  '/api/readonly/front-door*',
]);

/**
 * The expression of the Cache Rule ("Bypass cache") that goes with the path
 * routes of public host `host`, from the same list: an exact route is
 * `http.request.uri.path eq`, a route ending in `*` is `starts_with` on what
 * stands before the `*`. `http.request.uri.path` carries no query string, so
 * an exact clause also covers the path asked with one — wider than its route,
 * never narrower. The runbook prints the same text (pinned by the test).
 */
function publicCacheRuleExpression(host) {
  if (!isHostname(host)) throw new Error('publicCacheRuleExpression: not a host name');
  const clause = (p) => (p.endsWith('*') ? `starts_with(http.request.uri.path, "${p.slice(0, -1)}")` : `http.request.uri.path eq "${p}"`);
  return `(http.host eq "${host}" and (${PUBLIC_ROUTE_PATHS.map(clause).join(' or ')}))`;
}

/** Is `pattern` exactly one of the expected routes of public host `host`? → its path, or null. */
function expectedPublicRoute(pattern, host) {
  const r = routeSplit(pattern);
  return r.scheme !== 'http' && r.host === host && PUBLIC_ROUTE_PATHS.includes(r.path) ? r.path : null;
}

/**
 * Does `pattern` send EVERY https request for `host` to its Worker? Only the
 * bare `/*` path does (a wildcard hostname that covers the host counts); a
 * pattern that names http:// covers no https request. What an app host and a
 * portal host need: the whole hostname, not some of its paths.
 */
function routeCoversWholeHost(pattern, host) {
  const r = routeSplit(pattern);
  return r.scheme !== 'http' && r.path === '/*' && routeCoversHost(pattern, host);
}

/** Can two route paths (each exact, or a prefix ending in *) match one URL? */
function routePathsOverlap(a, b) {
  const pa = a.endsWith('*') ? a.slice(0, -1) : null;
  const pb = b.endsWith('*') ? b.slice(0, -1) : null;
  if (pa != null && pb != null) return pa.startsWith(pb) || pb.startsWith(pa);
  if (pa != null) return b.startsWith(pa);
  if (pb != null) return a.startsWith(pb);
  return a === b;
}

/**
 * Is `<host>/*` certain to win over `pattern` for every request to `host`?
 * The same page: "the most specific route pattern wins", its example an exact
 * hostname over `*.example.com/*`. The page gives no rule for a wildcard
 * hostname that carries a longer PATH, nor for two patterns of the same
 * hostname, so only the documented case counts: the other pattern's hostname
 * is a wildcard and its path is the bare `/*`. Anything else is not known to
 * lose.
 */
function exactRouteOutranks(pattern) {
  // Only the plain form Cloudflare documents: no scheme, a wildcard hostname of ordinary characters (no port, no
  // trailing dot), the bare /* path. Anything else is not KNOWN to lose, so it is not said to.
  const r = routeSplit(pattern);
  return r.scheme === '' && /^\*[a-z0-9.-]*[a-z0-9]$|^\*$/.test(r.host) && r.path === '/*';
}

function v4ToInt(a) {
  return a.split('.').reduce((n, p) => (n * 256) + Number(p), 0);
}

function v6ToBig(a) {
  let s = a.toLowerCase();
  const zoneAt = s.indexOf('%');
  if (zoneAt >= 0) s = s.slice(0, zoneAt);
  const m = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (m) {
    const n = v4ToInt(m[2]);
    s = m[1] + ((n >>> 16) & 0xffff).toString(16) + ':' + (n & 0xffff).toString(16);
  }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail === undefined ? [] : (tail ? tail.split(':') : []);
  const fill = tail === undefined ? 0 : 8 - h.length - t.length;
  const parts = [...h, ...Array(Math.max(0, fill)).fill('0'), ...t];
  return parts.reduce((n, p) => (n << 16n) + BigInt(parseInt(p || '0', 16)), 0n);
}

/** Is `addr` inside `cidr`? Mixed families are never a match. */
function inCidr(addr, cidr) {
  const [base, bitsRaw] = String(cidr).trim().split('/');
  const fam = net.isIP(addr);
  if (!fam || net.isIP(base) !== fam) return false;
  const bits = Number(bitsRaw);
  if (fam === 4) {
    if (!(bits >= 0 && bits <= 32)) return false;
    if (bits === 0) return true;
    const mask = bits === 32 ? 0xffffffff : (~(2 ** (32 - bits) - 1)) >>> 0;
    return ((v4ToInt(addr) & mask) >>> 0) === ((v4ToInt(base) & mask) >>> 0);
  }
  if (!(bits >= 0 && bits <= 128)) return false;
  const shift = BigInt(128 - bits);
  return (v6ToBig(addr) >> shift) === (v6ToBig(base) >> shift);
}

const PRIVATE_V4 = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10'];
const PRIVATE_V6 = ['fc00::/7', 'fe80::/10'];

/**
 * 'loopback' | 'private' | 'unspecified' | 'public' | 'not-an-ip', with the
 * family. An IPv4-mapped IPv6 address is judged as the IPv4 address it holds.
 */
function classifyIp(raw) {
  let a = typeof raw === 'string' ? raw.trim() : '';
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a);
  if (mapped) a = mapped[1];
  const family = net.isIP(a);
  if (!family) return { kind: 'not-an-ip', family: 0 };
  let kind = 'public';
  if (family === 4) {
    if (inCidr(a, '127.0.0.0/8')) kind = 'loopback';
    else if (a === '0.0.0.0') kind = 'unspecified';
    else if (PRIVATE_V4.some((c) => inCidr(a, c))) kind = 'private';
  } else if (v6ToBig(a) === 1n) kind = 'loopback';
  else if (v6ToBig(a) === 0n) kind = 'unspecified';
  else if (PRIVATE_V6.some((c) => inCidr(a, c))) kind = 'private';
  return { kind, family };
}

/** An address as it may be printed: its family and kind, never the address. */
function describeIp(raw) {
  const c = classifyIp(raw);
  return c.family ? `IPv${c.family} ${c.kind}` : (raw == null || raw === '' ? '(none)' : 'not an IP');
}

// ─────────────────────────────────────────────────────────────────────────────
// The single last line
// ─────────────────────────────────────────────────────────────────────────────

const go = (text, next) => ({ ok: true, line: `GO — ${text}${next ? ` Next: ${next}` : ''}` });
const noGo = (text) => ({ ok: false, line: `NO-GO — ${text}` });

/** An error a stage throws to stop with a NO-GO whose text is already safe. */
class Stop extends Error {}

// ─────────────────────────────────────────────────────────────────────────────
// The database half
// ─────────────────────────────────────────────────────────────────────────────

const KEY_CUR = 'front_door_secret';
const KEY_PREV = 'front_door_secret_prev';
// Both named locks of this file (this one and ACTIVATION_LOCK) are taken by BARE name ON PURPOSE: a MySQL named lock is
// server-wide, and the secret (one Worker, one secret) and the client hostnames (one Cloudflare zone, a name unique across
// it) are the PLATFORM's, not a tenant's — a run for one tenant's database must exclude a run for another's. Never move
// them to a per-database name (lib/dbLock.js). What a bare name does not give: it excludes only runs on the SAME MySQL
// instance, so once the platform has a database of its own both locks are taken on a connection to that one.
const LOCK_NAME = 'yc_front_door_secret';
/**
 * One lib/firmConfig TTL (60 s) plus a margin — the wait between storing a
 * secret and sending it to the Worker. What it buys, exactly:
 * firmConfig is stale-while-revalidate. A read answers from the cache; it
 * starts a re-read in the background only when the cache is at least 60 s
 * old (`refresh()` returns at once on a younger one). So an instance knows
 * the new value only after a request that reached it AT LEAST 60 s AFTER ITS
 * OWN LAST SETTINGS READ — and that request itself is still answered from the
 * old cache. Serving requests during the wait is not enough: an instance that
 * read its settings a second before the row changed and then served nothing
 * for 60 s holds the old value however long the script waits.
 * On a small firm that is the EXPECTED case, not the rare one: after a
 * rotation the Worker's first request to an instance is usually judged
 * against the old cache, whose two slots hold the old secret and the one before
 * it — the new one is in neither. That request is "not from the front door":
 * in `accept` it is served with the raw Host and Cloudflare's address, in
 * `enforce` it is a 403. The request after it finds the refreshed cache.
 * For a first secret with no route none of this costs anything (no request
 * carries the secret yet). What makes a rotation seamless is on the origin —
 * re-read the settings once on a mismatch before judging (ref/plans.md,
 * before enforce) — not a longer wait here.
 */
const SETTINGS_WAIT_S = 75;
/**
 * `rotate` waits this long between putting the STORED secret on the Worker and
 * rotating the row. The put makes a new Worker version, and "Deployment
 * changes take time to reach every location on Cloudflare's network. During
 * this time, locations can use different versions"
 * (developers.cloudflare.com/workers/configuration/versions-and-deployments/).
 * If the Worker held the PREVIOUS slot's value before that put (the repair
 * case), a location still on the older version sends a value that the
 * rotation is about to push out of both slots. Cloudflare documents no
 * duration: 30 s is UNVERIFIED, chosen as several times the "seconds" its
 * deploys are seen to take. wrangler cannot read a secret back, so the put
 * can never be shown to have changed nothing: the wait is never skipped.
 */
const WORKER_SPREAD_WAIT_S = 30;
/** A `rotate` this soon after the last new secret finishes that one instead of making another. */
const ROTATE_MIN_AGE_S = 600;

const newSecret = () => crypto.randomBytes(32).toString('base64url');
/** A stored value as lib/frontDoor compares it: trimmed; empty = no secret. */
const storedSecret = (v) => (typeof v === 'string' ? v.trim() : '');

async function sessionSetup(conn) {
  // The global default is a year: a lock queued behind a long transaction
  // would stall every query on the table (CLAUDE.md, "A migration that needs
  // a session").
  await conn.query('SET SESSION lock_wait_timeout = 5');
  await conn.query('SET SESSION innodb_lock_wait_timeout = 5');
}

/** The table shapes the stages rely on. Throws Stop naming what is missing. */
async function assertSettingsShape(conn) {
  const [cols] = await conn.query(
    "SELECT COLUMN_NAME AS c, DATA_TYPE AS t, COLUMN_KEY AS k, EXTRA AS x FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'app_settings'");
  const by = Object.fromEntries(cols.map((r) => [r.c, r]));
  for (const [name, type] of [['key', 'varchar'], ['value', 'text'], ['is_secret', 'tinyint'], ['updated_at', 'timestamp']]) {
    if (!by[name]) throw new Stop(`app_settings has no column \`${name}\` — this is not the database the script was written for`);
    if (by[name].t !== type) throw new Stop(`app_settings.${name} is ${by[name].t}, expected ${type}`);
  }
  if (by.key.k !== 'PRI') throw new Stop('app_settings.key is not the primary key');
  // every wait here is computed from updated_at: it must move with each write
  if (!/\bon update current_timestamp\b/i.test(String(by.updated_at.x || ''))) throw new Stop('app_settings.updated_at is not ON UPDATE CURRENT_TIMESTAMP — the age of a secret cannot be read from it');
}

/**
 * Both slots, read on this connection. Never returns a value to print:
 * { cur, prev } are for the caller's memory only; the rest is safe.
 * app_settings.key ignores case and trailing spaces, so a row is taken only
 * when its key is byte-for-byte the name.
 */
async function readSecrets(conn, { forUpdate = false } = {}) {
  const [rows] = await conn.query(
    'SELECT `key` AS k, `value` AS v, is_secret AS s, TIMESTAMPDIFF(SECOND, updated_at, NOW()) AS age ' +
    'FROM app_settings WHERE `key` IN (?, ?)' + (forUpdate ? ' FOR UPDATE' : ''), [KEY_CUR, KEY_PREV]);
  const pick = (name) => {
    const hits = rows.filter((r) => r.k === name);
    const odd = rows.filter((r) => r.k !== name && String(r.k).trim().toLowerCase() === name);
    if (odd.length) throw new Stop(`app_settings holds a row whose key is ${name} in another spelling — remove it in the SU db console first`);
    return hits[0] || null;
  };
  const c = pick(KEY_CUR);
  const p = pick(KEY_PREV);
  return {
    cur: c ? storedSecret(c.v) : '', prev: p ? storedSecret(p.v) : '',
    curRaw: c ? c.v : null,          // as stored, untrimmed — for the compare-and-swap only
    curRow: !!c, prevRow: !!p,
    curSecretFlag: c ? Number(c.s) === 1 : null, prevSecretFlag: p ? Number(p.s) === 1 : null,
    curAge: c && c.age != null ? Number(c.age) : null,
  };
}

async function writeSlot(conn, key, value, rowExists) {
  if (rowExists) {
    const [r] = await conn.query('UPDATE app_settings SET `value` = ?, is_secret = 1 WHERE `key` = ?', [value, key]);
    if (r.affectedRows !== 1) throw new Stop(`the update of ${key} touched ${r.affectedRows} rows, expected 1 — nothing was committed`);
  } else {
    const [r] = await conn.query('INSERT INTO app_settings (`key`, `value`, is_secret) VALUES (?, ?, 1)', [key, value]);
    if (r.affectedRows !== 1) throw new Stop(`the insert of ${key} wrote ${r.affectedRows} rows, expected 1 — nothing was committed`);
  }
}

/** GET_LOCK with no wait. The lock lives as long as the connection. */
async function takeLock(conn) {
  const [[r]] = await conn.query('SELECT GET_LOCK(?, 0) AS got', [LOCK_NAME]);
  return Number(r.got) === 1;
}

/**
 * The write of the `secret` / `rotate` stages, in ONE transaction on the
 * caller's connection (which holds the lock):
 *
 *   mode 'ensure'  no secret stored → store a new one. A stored one is kept.
 *   mode 'rotate'  the current one moves to the previous slot and a new one
 *                  takes its place — unless the current one is younger than
 *                  ROTATE_MIN_AGE_S, which reads as "the last run's new
 *                  secret has not been finished yet": then nothing is written.
 *                  `proven` is REQUIRED: the value this run has just put on
 *                  the Worker, under the lock. A rotation happens only when
 *                  the locked current value IS that value — otherwise the
 *                  Worker could be left sending a secret that is in neither
 *                  slot. Young-or-old is decided here, from the same locked
 *                  read the write uses, and nowhere else.
 *
 * `between` is a test seam called between the two statements of a rotation.
 * → { wrote: 'none' | 'first' | 'rotated', reason, secret }   (`secret` is the
 *   current value after the call — for the caller's memory, never to print)
 */
async function writeSecret(conn, { mode, generate = newSecret, between, proven } = {}) {
  if (mode !== 'ensure' && mode !== 'rotate') throw new Error('writeSecret: mode');
  if (mode === 'rotate' && (typeof proven !== 'string' || !proven)) throw new Error('writeSecret: rotate needs the value just put on the Worker');
  await conn.query('START TRANSACTION');
  try {
    const st = await readSecrets(conn, { forUpdate: true });
    if (!st.cur && st.prev) {
      throw new Stop(`${KEY_PREV} holds a value while ${KEY_CUR} is empty — a state this script never leaves; look at both rows in the SU db console before anything else`);
    }
    let wrote = 'none';
    let reason = 'a secret is stored; kept';
    let secret = st.cur;
    if (!st.cur) {
      if (mode === 'rotate') throw new Stop(`there is no secret to rotate — run the secret stage first`);
      secret = generate();
      await writeSlot(conn, KEY_CUR, secret, st.curRow);
      wrote = 'first';
      reason = 'no secret was stored; a new one is';
    } else if (mode === 'rotate') {
      if (st.cur !== proven) {
        throw new Stop(`${KEY_CUR} is not the value this run has just put on the Worker — nothing was rotated`);
      }
      if (st.curAge != null && st.curAge < ROTATE_MIN_AGE_S) {
        reason = `the stored secret is ${st.curAge} s old (under ${ROTATE_MIN_AGE_S} s): this run finishes that one and makes no other`;
      } else {
        secret = generate();
        if (secret === st.cur) throw new Stop('the generator returned the stored secret — nothing was written');
        await writeSlot(conn, KEY_PREV, st.cur, st.prevRow);
        if (between) await between();
        // compare-and-swap on the value AS STORED: a hand-pasted row with a
        // trailing newline is read trimmed, and comparing the trimmed value
        // would never match it — rotate would be refused for ever
        const [r] = await conn.query('UPDATE app_settings SET `value` = ?, is_secret = 1 WHERE `key` = ? AND `value` = ?', [secret, KEY_CUR, st.curRaw]);
        if (r.affectedRows !== 1) throw new Stop(`${KEY_CUR} changed under this run — nothing was committed`);
        wrote = 'rotated';
        reason = 'the stored secret moved to the previous slot; a new one is current';
      }
    } else if (st.curSecretFlag === false) {
      // a hand-made row: make it a secret row without touching the value
      await conn.query('UPDATE app_settings SET is_secret = 1 WHERE `key` = ?', [KEY_CUR]);
    }
    await conn.query('COMMIT');
    return { wrote, reason, secret };
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

/**
 * How long until every instance knows the stored secret, in seconds (0 when
 * it has been stored for a settings TTL already), and the value itself.
 */
async function secretReadiness(conn) {
  const st = await readSecrets(conn);
  const wait = st.curAge == null ? SETTINGS_WAIT_S : Math.max(0, SETTINGS_WAIT_S - st.curAge);
  return { secret: st.cur, wait, age: st.curAge };
}

// ── hosts ────────────────────────────────────────────────────────────────────

async function assertHostsShape(conn) {
  const [cols] = await conn.query(
    "SELECT COLUMN_NAME AS c, COLUMN_DEFAULT AS d FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts'");
  if (!cols.length) throw new Stop('there is no hosts table — hosts-routes S3a has not run on this database');
  const have = new Set(cols.map((r) => r.c));
  for (const c of ['id', 'hostname', 'role', 'is_primary', 'redirect_to_primary', 'brand_id', 'status']) {
    if (!have.has(c)) throw new Stop(`hosts has no column \`${c}\` — this is not the table the script was written for`);
  }
  const [idx] = await conn.query(
    "SELECT INDEX_NAME AS i FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' AND COLUMN_NAME = 'hostname' AND NON_UNIQUE = 0 AND SEQ_IN_INDEX = 1");
  if (!idx.length) throw new Stop('hosts.hostname has no unique key — two runs could both insert the host');
}

async function readHosts(conn) {
  const [rows] = await conn.query('SELECT id, hostname, role, is_primary, redirect_to_primary, brand_id, status FROM hosts ORDER BY role, id');
  return rows.map((r) => ({ ...r, role: roleOf(r) }));
}

/** The three roles a hosts row can have. */
const HOST_ROLES = Object.freeze(['app', 'public', 'portal']);

/**
 * A row's role as the APP reads it — lib/publicHosts.js roleOf, mirrored: the
 * way the column's collation compares (case-insensitive, trailing spaces
 * ignored), and a row with no role is a public row. The ONE role reader of
 * this script: every comparison of a role goes through it (readHosts hands
 * its rows on already read this way), so the script and the app cannot
 * disagree on what a row is.
 */
function roleOf(row) {
  if (!row || row.role == null) return 'public';
  return String(row.role).toLowerCase().trimEnd();
}

/** roleOf, for a row whose kind decides what is sent where: a role that is none of the three is a Stop naming the row. */
function hostRole(row) {
  const role = roleOf(row);
  if (!HOST_ROLES.includes(role)) throw new Stop(`the hosts row of ${row.hostname} (id ${row.id}) has role '${String(row.role).slice(0, 40)}' — not app, public or portal: the app serves no such host and this script will not guess what it is. Correct the row. Nothing was sent`);
  return role;
}

/**
 * Make `hostname` an active app host. One transaction.
 * → { wrote: boolean, row } ; throws Stop on anything it will not overwrite.
 */
async function ensureAppHost(conn, hostname, reg) {
  if (!isHostname(hostname)) throw new Stop(`"${String(hostname).slice(0, 80)}" is not a lower-case DNS host name`);
  await assertHostsShape(conn);
  await conn.query('START TRANSACTION');
  try {
    const [rows] = await conn.query('SELECT id, hostname, role, is_primary, brand_id, status FROM hosts WHERE hostname = ? FOR UPDATE', [hostname]);
    const row = rows[0];
    if (row) {
      if (roleOf(row) !== 'app') throw new Stop(`${hostname} is already a hosts row with role '${row.role}' (id ${row.id}) — a host has one role; nothing was written`);
      if (row.status !== 'active') throw new Stop(`${hostname} is an app row with status '${row.status}' (id ${row.id}) — set it active in the SU db console if that is meant; nothing was written`);
      if (row.brand_id != null) throw new Stop(`${hostname} is an app row carrying brand ${row.brand_id} (id ${row.id}) — an app host belongs to the firm; nothing was written`);
      const registry = await syncRegistryHost(conn, reg, hostname, 'app', 'active');
      await conn.query('COMMIT');
      return { wrote: false, row, registry };
    }
    const [r] = await conn.query(
      "INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, brand_id, status) VALUES (?, 'app', 0, 0, NULL, 'active')", [hostname]);
    if (r.affectedRows !== 1) throw new Stop(`the insert wrote ${r.affectedRows} rows, expected 1 — nothing was committed`);
    const [[made]] = await conn.query('SELECT id, hostname, role, is_primary, brand_id, status FROM hosts WHERE hostname = ?', [hostname]);
    if (!made || roleOf(made) !== 'app' || made.status !== 'active' || made.hostname !== hostname) {
      throw new Stop('the row read back is not the row that was inserted — nothing was committed');
    }
    const registry = await syncRegistryHost(conn, reg, hostname, 'app', 'active');
    await conn.query('COMMIT');
    return { wrote: true, row: made, registry };
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    if (err && ['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(err.code)) throw new Stop(`${hostname} was inserted by another run at the same moment — run the stage again`);
    throw err;
  }
}

/** The three columns of `brands` a brand's public host is judged by. Throws Stop. */
async function assertBrandsShape(conn) {
  const [cols] = await conn.query(
    "SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'brands'");
  if (!cols.length) throw new Stop('there is no brands table — a brand\'s public host needs the brand\'s row; nothing was written');
  const have = new Set(cols.map((r) => r.c));
  for (const c of ['id', 'name', 'active']) {
    if (!have.has(c)) throw new Stop(`brands has no column \`${c}\` — this is not the table the script was written for; nothing was written`);
  }
}

const brandLabel = (b) => `brand ${b.id} (${String(b.name).replace(/\s+/g, ' ').trim().slice(0, 80)})`;

/**
 * What making `hostname` an active public host of brand `brandId` would do,
 * from the rows as they are — every refusal of ensurePublicHost is made here,
 * so the read-only run of the stage refuses exactly what --apply does.
 * `lock` (inside ensurePublicHost's transaction): the brand's row is read FOR
 * UPDATE first, which puts two runs for one brand in a line — the second sees
 * the first one's row when it decides is_primary.
 * → { brand: { id, name }, row, isPrimary }   row = the host's row when it is
 *   already what is asked for (then nothing is to be written), else null;
 *   isPrimary = what a new row would carry: 1 when the brand has no other
 *   ACTIVE public row (lib/publicHosts mints a brand's links on its primary).
 * Throws Stop on anything it will not write over.
 */
async function planPublicHost(conn, hostname, brandId, { lock = false } = {}) {
  if (!isHostname(hostname)) throw new Stop(`"${String(hostname).slice(0, 80)}" is not a lower-case DNS host name`);
  if (!Number.isSafeInteger(brandId) || brandId < 1) throw new Stop('the brand is named by its id, a positive whole number');
  const tail = lock ? ' FOR UPDATE' : '';
  const [brands] = await conn.query('SELECT id, name, active FROM brands WHERE id = ?' + tail, [brandId]);
  const brand = brands[0];
  if (!brand) throw new Stop(`there is no brand ${brandId} in the brands table — nothing was written`);
  if (Number(brand.active) !== 1) throw new Stop(`${brandLabel(brand)} is not active — a retired brand is given no new host; nothing was written`);
  const [rows] = await conn.query('SELECT id, hostname, role, is_primary, redirect_to_primary, brand_id, status FROM hosts WHERE hostname = ?' + tail, [hostname]);
  const row = rows[0];
  if (row) {
    if (roleOf(row) !== 'public') throw new Stop(`${hostname} is already a hosts row with role '${row.role}' (id ${row.id}) — a host has one role; nothing was written`);
    if (row.brand_id == null) throw new Stop(`${hostname} is a public row of the firm (id ${row.id}, no brand) — moving a host between the firm and a brand is not this stage; nothing was written`);
    if (Number(row.brand_id) !== brandId) throw new Stop(`${hostname} is a public row of brand ${row.brand_id} (id ${row.id}), not of brand ${brandId} — nothing was written`);
    if (row.status !== 'active') throw new Stop(`${hostname} is a public row of brand ${brandId} with status '${row.status}' (id ${row.id}) — set it active in the SU db console if that is meant; nothing was written`);
    return { brand: { id: Number(brand.id), name: brand.name }, row, isPrimary: Number(row.is_primary) };
  }
  const [others] = await conn.query(
    "SELECT COUNT(*) AS n FROM hosts WHERE role = 'public' AND status = 'active' AND brand_id = ? AND hostname <> ?" + tail, [brandId, hostname]);
  return { brand: { id: Number(brand.id), name: brand.name }, row: null, isPrimary: Number(others[0].n) === 0 ? 1 : 0 };
}

/**
 * Make `hostname` an active public host of brand `brandId`. One transaction,
 * as ensureAppHost: the row is read back and judged before COMMIT.
 * → { wrote: boolean, row, brand } ; throws Stop on anything it will not overwrite.
 */
async function ensurePublicHost(conn, hostname, brandId, reg) {
  if (!isHostname(hostname)) throw new Stop(`"${String(hostname).slice(0, 80)}" is not a lower-case DNS host name`);
  await assertHostsShape(conn);
  await assertBrandsShape(conn);
  await conn.query('START TRANSACTION');
  try {
    const plan = await planPublicHost(conn, hostname, brandId, { lock: true });
    if (plan.row) {
      const registry = await syncRegistryHost(conn, reg, hostname, 'public', 'active');
      await conn.query('COMMIT');
      return { wrote: false, row: plan.row, brand: plan.brand, registry };
    }
    const [r] = await conn.query(
      "INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, brand_id, status) VALUES (?, 'public', ?, 0, ?, 'active')", [hostname, plan.isPrimary, brandId]);
    if (r.affectedRows !== 1) throw new Stop(`the insert wrote ${r.affectedRows} rows, expected 1 — nothing was committed`);
    const [[made]] = await conn.query('SELECT id, hostname, role, is_primary, redirect_to_primary, brand_id, status FROM hosts WHERE hostname = ?', [hostname]);
    if (!made || roleOf(made) !== 'public' || made.status !== 'active' || made.hostname !== hostname || Number(made.brand_id) !== brandId
      || Number(made.is_primary) !== plan.isPrimary || Number(made.redirect_to_primary) !== 0) {
      throw new Stop('the row read back is not the row that was inserted — nothing was committed');
    }
    const registry = await syncRegistryHost(conn, reg, hostname, 'public', 'active');
    await conn.query('COMMIT');
    return { wrote: true, row: made, brand: plan.brand, registry };
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    // Two runs for one NAME under two brands each hold their own brand's row and
    // the gap where the name goes: the engine ends one of them (a deadlock) or
    // it waits out its lock; either way that run wrote nothing.
    if (err && ['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(err.code)) {
      throw new Stop(`${hostname} was being inserted by another run at the same moment — run the stage again; nothing was written`);
    }
    throw err;
  }
}

/** How a portal host's owner is said: the brand by id and name, or the firm. */
const portalOwner = (brand) => (brand ? brandLabel(brand) : "the firm's (no brand)");

/**
 * What making `hostname` an active PORTAL host would do, from the rows as they
 * are — every refusal of ensurePortalHost is made here, so the read-only run
 * of the stage refuses exactly what --apply does. `brandId` is a brand's id,
 * or null for the firm's own portal. `lock` (inside ensurePortalHost's
 * transaction): the brand's row, when there is one, and the host's row (or
 * the gap where it goes) are read FOR UPDATE.
 * → { brand: { id, name } | null, row }   row = the host's row when it is
 *   already what is asked for (then nothing is to be written), else null.
 * A portal row is never primary and never redirects: both columns belong to
 * public hosts (lib/publicHosts.js reads a portal row's name and brand only).
 * Throws Stop on anything it will not write over.
 */
async function planPortalHost(conn, hostname, brandId, { lock = false } = {}) {
  if (!isHostname(hostname)) throw new Stop(`"${String(hostname).slice(0, 80)}" is not a lower-case DNS host name`);
  if (brandId !== null && (!Number.isSafeInteger(brandId) || brandId < 1)) throw new Stop('the brand is named by its id, a positive whole number (or left out: the firm\'s own portal)');
  const tail = lock ? ' FOR UPDATE' : '';
  let brand = null;
  if (brandId !== null) {
    const [brands] = await conn.query('SELECT id, name, active FROM brands WHERE id = ?' + tail, [brandId]);
    const b = brands[0];
    if (!b) throw new Stop(`there is no brand ${brandId} in the brands table — nothing was written`);
    if (Number(b.active) !== 1) throw new Stop(`${brandLabel(b)} is not active — a retired brand is given no new host; nothing was written`);
    brand = { id: Number(b.id), name: b.name };
  }
  const [rows] = await conn.query('SELECT id, hostname, role, is_primary, redirect_to_primary, brand_id, status FROM hosts WHERE hostname = ?' + tail, [hostname]);
  const row = rows[0];
  if (row) {
    const whose = (id) => (id == null ? 'the firm (no brand)' : `brand ${id}`);
    if (roleOf(row) !== 'portal') throw new Stop(`${hostname} is already a hosts row with role '${row.role}' (id ${row.id}) — a host has one role, and a portal host serves the client portal only; nothing was written`);
    const have = row.brand_id == null ? null : Number(row.brand_id);
    if (have !== brandId) throw new Stop(`${hostname} is a portal row of ${whose(have)} (id ${row.id}), not of ${whose(brandId)} — moving a portal between owners is not this stage; nothing was written`);
    if (row.status !== 'active') throw new Stop(`${hostname} is a portal row of ${whose(have)} with status '${row.status}' (id ${row.id}) — set it active in the SU db console if that is meant; nothing was written`);
    // a portal row is never primary and never redirects: one that says otherwise was made by hand, and is not "already done"
    if (Number(row.is_primary) !== 0 || Number(row.redirect_to_primary) !== 0) throw new Stop(`${hostname} is a portal row of ${whose(have)} with is_primary = ${Number(row.is_primary)} and redirect_to_primary = ${Number(row.redirect_to_primary)} (id ${row.id}) — not the row this stage writes (a portal row has both at 0); set them to 0 in the SU db console if the row is meant; nothing was written`);
  }
  return { brand, row: row || null };
}

/**
 * Make `hostname` an active portal host of brand `brandId` (null = the
 * firm's). One transaction, as ensurePublicHost: the row is read back and
 * judged before COMMIT.
 * → { wrote: boolean, row, brand } ; throws Stop on anything it will not overwrite.
 */
async function ensurePortalHost(conn, hostname, brandId, reg) {
  if (!isHostname(hostname)) throw new Stop(`"${String(hostname).slice(0, 80)}" is not a lower-case DNS host name`);
  await assertHostsShape(conn);
  if (brandId !== null) await assertBrandsShape(conn);
  await conn.query('START TRANSACTION');
  try {
    const plan = await planPortalHost(conn, hostname, brandId, { lock: true });
    if (plan.row) {
      const registry = await syncRegistryHost(conn, reg, hostname, 'portal', 'active');
      await conn.query('COMMIT');
      return { wrote: false, row: plan.row, brand: plan.brand, registry };
    }
    const [r] = await conn.query(
      "INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, brand_id, status) VALUES (?, 'portal', 0, 0, ?, 'active')", [hostname, brandId]);
    if (r.affectedRows !== 1) throw new Stop(`the insert wrote ${r.affectedRows} rows, expected 1 — nothing was committed`);
    const [[made]] = await conn.query('SELECT id, hostname, role, is_primary, redirect_to_primary, brand_id, status FROM hosts WHERE hostname = ?', [hostname]);
    const madeBrand = made && made.brand_id != null ? Number(made.brand_id) : null;
    if (!made || roleOf(made) !== 'portal' || made.status !== 'active' || made.hostname !== hostname || madeBrand !== brandId
      || Number(made.is_primary) !== 0 || Number(made.redirect_to_primary) !== 0) {
      throw new Stop('the row read back is not the row that was inserted — nothing was committed');
    }
    const registry = await syncRegistryHost(conn, reg, hostname, 'portal', 'active');
    await conn.query('COMMIT');
    return { wrote: true, row: made, brand: plan.brand, registry };
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    // as ensurePublicHost: two runs for one name each hold the gap where it goes
    if (err && ['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(err.code)) {
      throw new Stop(`${hostname} was being inserted by another run at the same moment — run the stage again; nothing was written`);
    }
    throw err;
  }
}

// ── a client's own hostname (Cloudflare for SaaS, S5b) ───────────────────────

const CF_ID_COLUMN = 'cf_custom_hostname_id';
const CF_MIGRATION = 'node scripts/hostsS5bCustomHostname.js';
/**
 * The mark of an ADOPTED host (S5e): set, UTC, in the statement that writes the id of a host the app ALREADY served
 * (`hostname add --adopt`), cleared with the id by `hostname release`. While it is set no stage switches the row off.
 * It is what tells an adopted host from a client hostname that was born pending and turned on — two active public
 * rows that both hold an id — and it is read from the row, never worked out from anything outside the database.
 */
const CF_ADOPTED_COLUMN = 'cf_adopted_at';
const CF_ADOPTED_MIGRATION = 'node scripts/hostsS5eAdoptedAt.js';
const CLIENT_COLS = `id, hostname, role, is_primary, redirect_to_primary, brand_id, status, ${CF_ID_COLUMN}, ${CF_ADOPTED_COLUMN}`;
const isAdopted = (row) => !!row && row[CF_ADOPTED_COLUMN] != null;

async function hostsColumnNames(conn) {
  const [cols] = await conn.query(
    "SELECT COLUMN_NAME AS c, COLUMN_DEFAULT AS d FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts'");
  return cols.map((r) => r.c);
}

/** Has scripts/hostsS5bCustomHostname.js run here? (the same question assertHostsShape asks of information_schema) */
async function hasCustomHostnameColumn(conn) {
  return (await hostsColumnNames(conn)).includes(CF_ID_COLUMN);
}

/** Has scripts/hostsS5eAdoptedAt.js run here? */
async function hasAdoptedColumn(conn) {
  return (await hostsColumnNames(conn)).includes(CF_ADOPTED_COLUMN);
}

/** Why a client hostname's row cannot be read or written here: the migration that has not run, as a command. → text | null */
async function clientColumnsMissing(conn) {
  const names = await hostsColumnNames(conn);
  if (!names.includes(CF_ID_COLUMN)) return `hosts has no column \`${CF_ID_COLUMN}\` — this slice's migration has not run on this database: ${CF_MIGRATION} (a read-only CHECK), then ${CF_MIGRATION} --apply`;
  if (!names.includes(CF_ADOPTED_COLUMN)) return `hosts has no column \`${CF_ADOPTED_COLUMN}\` — the migration that marks an adopted host has not run on this database: ${CF_ADOPTED_MIGRATION} (a read-only CHECK), then ${CF_ADOPTED_MIGRATION} --apply. Until it has, no stage reads or writes a client hostname's row: whether a row is an adopted host is not something to guess`;
  return null;
}

/** Throws Stop naming the migration when hosts lacks cf_custom_hostname_id or cf_adopted_at. */
async function assertCustomHostnameColumn(conn) {
  const why = await clientColumnsMissing(conn);
  if (why) throw new Stop(`${why}. Nothing was written`);
}

/**
 * The hosts rows that carry a custom hostname id, whatever their status:
 * Map hostname → { cf, status }. Empty when the column does not exist yet —
 * then no row is a client hostname, and every other stage reads as before.
 */
async function clientHostIds(conn) {
  const out = new Map();
  const names = await hostsColumnNames(conn);
  if (!names.includes(CF_ID_COLUMN)) return out;
  // `adopted`: true | false, or null where the table has no cf_adopted_at yet — not known, and never taken for false
  const marked = names.includes(CF_ADOPTED_COLUMN);
  const [rows] = await conn.query(`SELECT hostname, ${CF_ID_COLUMN} AS cf, status${marked ? `, ${CF_ADOPTED_COLUMN} AS adopted` : ''} FROM hosts WHERE ${CF_ID_COLUMN} IS NOT NULL`);
  for (const r of rows) out.set(r.hostname, { cf: String(r.cf), status: r.status, adopted: marked ? r.adopted != null : null });
  return out;
}

/**
 * The row of `hostname` with both client columns. A table that lacks one is a Stop naming its migration — never the
 * engine's "Unknown column", and never a row read without the mark.
 */
async function readClientHost(conn, hostname, { lock = false } = {}) {
  let rows;
  try {
    [rows] = await conn.query(`SELECT ${CLIENT_COLS} FROM hosts WHERE hostname = ?` + (lock ? ' FOR UPDATE' : ''), [hostname]);
  } catch (err) {
    if (err && err.code === 'ER_BAD_FIELD_ERROR') {
      const why = await clientColumnsMissing(conn);
      if (why) throw new Stop(`${why}. Nothing was written`);
    }
    throw err;
  }
  return rows[0] || null;
}

const whoseHost = (id) => (id == null ? 'the firm (no brand)' : `brand ${id}`);
const brandIdOf = (row) => (row.brand_id == null ? null : Number(row.brand_id));

/**
 * What `hostname add` would do with `hostname` for brand `brandId` (null = the
 * firm), from the rows as they are — every refusal of ensureClientHost is made
 * here, so the read-only run refuses exactly what --apply does.
 * → { brand: { id, name } | null, row }   row = the host's row when one exists
 *   that this stage may go on from (pending, or active with its id), else null.
 * Refused: a row that carries the adoption mark, whatever else it is (an
 * adopted host: nothing to add); a row of another role (an ACTIVE portal row is told `hostname add
 * --adopt`) or another owner; a row switched off (a
 * client that left is not re-added over its old row); an ACTIVE public row
 * with no custom hostname id (a host attached by path routes — `host
 * --public` — is not a client hostname); a pending row that is primary (a
 * pending row must never mint links); a missing or retired brand.
 */
const adoptedNotAdded = (row) => (roleOf(row) === 'portal'
  ? `${row.hostname} is an ADOPTED portal host (id ${row.id}, status '${String(row.status).slice(0, 20)}': ${CF_ADOPTED_COLUMN} is set) — a portal row attached as a custom hostname: there is nothing to add, and this stage writes nothing to such a row. hostname status says where it stands; its way off the platform is hostname release; nothing was written`
  : adoptedPublicNotAdded(row));
const adoptedPublicNotAdded = (row) => `${row.hostname} is an ADOPTED host (id ${row.id}, status '${String(row.status).slice(0, 20)}': ${CF_ADOPTED_COLUMN} is set) — a host the app served before it was attached as a custom hostname: there is nothing to add, and this stage writes nothing to such a row. hostname status says where it stands; its way off the platform is hostname release; nothing was written`;
async function planClientHost(conn, hostname, brandId, { lock = false } = {}) {
  if (!isHostname(hostname)) throw new Stop(`"${String(hostname).slice(0, 80)}" is not a lower-case DNS host name`);
  if (brandId !== null && (!Number.isSafeInteger(brandId) || brandId < 1)) throw new Stop('the brand is named by its id, a positive whole number (or left out: a host of the firm)');
  const tail = lock ? ' FOR UPDATE' : '';
  let brand = null;
  if (brandId !== null) {
    const [brands] = await conn.query('SELECT id, name, active FROM brands WHERE id = ?' + tail, [brandId]);
    const b = brands[0];
    if (!b) throw new Stop(`there is no brand ${brandId} in the brands table — nothing was written`);
    if (Number(b.active) !== 1) throw new Stop(`${brandLabel(b)} is not active — a retired brand is given no new host; nothing was written`);
    brand = { id: Number(b.id), name: b.name };
  }
  const row = await readClientHost(conn, hostname, { lock });
  if (row) {
    // FIRST, whatever else the row is: a row that carries the adoption mark is not this stage's — nothing below, and
    // nothing the caller says after it, may name the removal of such a row
    if (isAdopted(row)) throw new Stop(adoptedNotAdded(row));
    // an ACTIVE portal row is attached by --adopt, never added: this stage writes a PUBLIC row, born pending
    if (roleOf(row) === 'portal' && row.status === 'active') throw new Stop(`${hostname} is an active portal row (id ${row.id}) — plain hostname add writes a PUBLIC client hostname, born pending, and a host has one role. A portal row is attached AS IT STANDS by hostname add --adopt, which writes the id and the adoption mark and nothing else; nothing was written`);
    if (roleOf(row) !== 'public') throw new Stop(`${hostname} is already a hosts row with role '${row.role}' (id ${row.id}) — a host has one role; nothing was written`);
    if (brandIdOf(row) !== brandId) throw new Stop(`${hostname} is a public row of ${whoseHost(brandIdOf(row))} (id ${row.id}), not of ${whoseHost(brandId)} — moving a host between owners is not this stage; nothing was written`);
    if (row.status === 'off') throw new Stop(`${hostname} is a row that was switched off (status 'off', id ${row.id}) — a client hostname that was removed is not added again over its old row: delete the row in the SU db console if the client is back, then run the stage again; nothing was written`);
    if (row.status !== 'active' && row.status !== 'pending') throw new Stop(`${hostname} is a public row with status '${String(row.status).slice(0, 20)}' (id ${row.id}) — not active, pending or off; look at it in the SU db console; nothing was written`);
    if (row.status === 'active' && row[CF_ID_COLUMN] == null) throw new Stop(`${hostname} is an active public row with no custom hostname id (id ${row.id}) — a public host attached by path routes (the host --public stage), not a client hostname. A host the app already serves on a road of its own is attached AS IT STANDS by hostname add --adopt, which writes the id and the adoption mark and nothing else; nothing was written`);
    if (row.status === 'pending' && (Number(row.is_primary) !== 0 || Number(row.redirect_to_primary) !== 0)) throw new Stop(`${hostname} is a pending row with is_primary = ${Number(row.is_primary)} and redirect_to_primary = ${Number(row.redirect_to_primary)} (id ${row.id}) — not the row this stage writes (a pending row has both at 0: it must never mint links); set them to 0 in the SU db console; nothing was written`);
  }
  return { brand, row: row || null };
}

/**
 * The database half of `hostname add --apply`, after the custom hostname
 * exists at Cloudflare (id `cfId`). One transaction:
 *   no row            → INSERT role public, status PENDING, not primary, no redirect, the brand, the id
 *   a pending row     → its NULL id is filled; nothing else of an existing row is ever written
 *   the row is there  → nothing
 * A row that holds ANOTHER id is refused: it belongs to an earlier custom
 * hostname of the same name.
 * → { wrote: 'row' | 'id' | false, row, brand }
 */
async function ensureClientHost(conn, hostname, brandId, cfId, reg) {
  if (!RE_CUSTOM_HOSTNAME_ID.test(String(cfId))) throw new Stop('Cloudflare\'s id of the custom hostname is not the 36-character id its API documents — nothing was written');
  await assertHostsShape(conn);
  await assertCustomHostnameColumn(conn);
  if (brandId !== null) await assertBrandsShape(conn);
  await conn.query('START TRANSACTION');
  try {
    const plan = await planClientHost(conn, hostname, brandId, { lock: true });
    let wrote = false;
    if (plan.row) {
      const have = plan.row[CF_ID_COLUMN];
      if (have != null && String(have) !== cfId) throw new Stop(`${hostname} (id ${plan.row.id}) holds the id of another custom hostname than the one Cloudflare has for this name — an earlier one of the same name. ${isAdopted(plan.row) ? 'It is an ADOPTED host: hostname status says where it stands, and hostname release is its way off the platform' : 'Run the hostname remove stage for it, delete the row, then add it again'}; nothing was written`);
      if (have == null) {
        const [r] = await conn.query(`UPDATE hosts SET ${CF_ID_COLUMN} = ? WHERE id = ? AND status = 'pending' AND ${CF_ID_COLUMN} IS NULL AND ${CF_ADOPTED_COLUMN} IS NULL`, [cfId, plan.row.id]);
        if (r.affectedRows !== 1) throw new Stop(`the update touched ${r.affectedRows} rows, expected 1 — nothing was committed`);
        wrote = 'id';
      }
    } else {
      const [r] = await conn.query(
        `INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, brand_id, status, ${CF_ID_COLUMN}) VALUES (?, 'public', 0, 0, ?, 'pending', ?)`, [hostname, brandId, cfId]);
      if (r.affectedRows !== 1) throw new Stop(`the insert wrote ${r.affectedRows} rows, expected 1 — nothing was committed`);
      wrote = 'row';
    }
    const made = await readClientHost(conn, hostname);
    const okStatus = wrote === 'row' ? made && made.status === 'pending' : made && (made.status === 'pending' || made.status === 'active');
    if (!made || roleOf(made) !== 'public' || !okStatus || made.hostname !== hostname || brandIdOf(made) !== brandId || String(made[CF_ID_COLUMN]) !== cfId
      || (made.status === 'pending' && Number(made.is_primary) !== 0) || Number(made.redirect_to_primary) !== 0) {
      throw new Stop('the row read back is not the row this stage writes — nothing was committed');
    }
    const registry = await syncRegistryHost(conn, reg, hostname, 'public', made.status);
    await conn.query('COMMIT');
    return { wrote, row: made, brand: plan.brand, registry };
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    if (err && ['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(err.code)) {
      throw new Stop(`${hostname} was being written by another run at the same moment — run the stage again; nothing was written by this one`);
    }
    throw err;
  }
}

/**
 * What turning the pending row of `hostname` ACTIVE would do — asked only
 * once Cloudflare reports the custom hostname `cfId` ready. `lock` (inside
 * activateClientHost's transaction): the brand's row, then the host's.
 * → { row, already, isPrimary }   already = the row is active (nothing to
 *   write); isPrimary = what the row gets: 1 when its owner — the brand, or
 *   the firm — has no other ACTIVE public row (planPublicHost's rule).
 * Refused: no row, a row that carries the adoption mark, a row that is not this custom hostname's, a row that is
 * neither pending nor active, a brand that is gone or retired.
 */
async function planActivation(conn, hostname, cfId, { lock = false } = {}) {
  const tail = lock ? ' FOR UPDATE' : '';
  const seen = await readClientHost(conn, hostname);
  if (!seen) throw new Stop(`${hostname} has no hosts row — run the hostname add stage first; nothing was written`);
  if (seen.brand_id != null) {
    const [brands] = await conn.query('SELECT id, name, active FROM brands WHERE id = ?' + tail, [seen.brand_id]);
    const b = brands[0];
    if (!b) throw new Stop(`${hostname} is a row of brand ${seen.brand_id}, and there is no such brand — nothing was written`);
    if (Number(b.active) !== 1) throw new Stop(`${brandLabel(b)} is not active — a retired brand's host is not turned on; nothing was written`);
  }
  const row = lock ? await readClientHost(conn, hostname, { lock: true }) : seen;
  if (!row || brandIdOf(row) !== brandIdOf(seen)) throw new Stop(`${hostname} changed under this run — run the stage again; nothing was written`);
  // a row that carries the adoption mark is never turned on by this stage: an adoption leaves its row active as it stood
  if (isAdopted(row)) throw new Stop(`${hostname} (id ${row.id}, status '${String(row.status).slice(0, 20)}') carries the adoption mark (${CF_ADOPTED_COLUMN}) — an adopted host is attached as it stands and is never turned on by this stage; nothing was written`);
  if (roleOf(row) !== 'public') throw new Stop(`${hostname} is a hosts row with role '${row.role}' (id ${row.id}), not a client hostname — nothing was written`);
  if (row[CF_ID_COLUMN] == null || String(row[CF_ID_COLUMN]) !== cfId) throw new Stop(`${hostname} (id ${row.id}) does not hold the id of the custom hostname Cloudflare has for this name — nothing was written`);
  if (row.status !== 'pending' && row.status !== 'active') throw new Stop(`${hostname} has status '${String(row.status).slice(0, 20)}' (id ${row.id}) — only a pending row is turned active; nothing was written`);
  const [others] = await conn.query(
    "SELECT COUNT(*) AS n FROM hosts WHERE role = 'public' AND status = 'active' AND brand_id <=> ? AND hostname <> ?" + tail, [brandIdOf(row), hostname]);
  return { row, already: row.status === 'active', isPrimary: Number(others[0].n) === 0 ? 1 : 0 };
}

const ACTIVATION_LOCK = 'yc_front_door_client_host_activation';
const ACTIVATION_LOCK_WAIT_S = 5;

/** The pending row of `hostname` → active, primary by the rule above. One transaction, under the server's named lock. → { wrote, row, isPrimary } */
async function activateClientHost(conn, hostname, cfId, reg) {
  await assertHostsShape(conn);
  await assertCustomHostnameColumn(conn);
  // ONE activation at a time, whatever the isolation level: "its owner has no other active public host" is a count,
  // and two runs for one owner — the firm has no brands row to lock — could each count zero and both become primary.
  // A named lock of the server, bounded wait; the session that holds it is this connection.
  const [[lk]] = await conn.query('SELECT GET_LOCK(?, ?) AS got', [ACTIVATION_LOCK, ACTIVATION_LOCK_WAIT_S]);
  if (Number(lk.got) !== 1) throw new Stop(`another run is turning a client hostname on at this moment (the lock ${ACTIVATION_LOCK} was not free within ${ACTIVATION_LOCK_WAIT_S} s) — run the stage again; nothing was written`);
  try {
    return await activateLocked(conn, hostname, cfId, reg);
  } finally {
    await conn.query('SELECT RELEASE_LOCK(?)', [ACTIVATION_LOCK]).catch(() => {});
  }
}

async function activateLocked(conn, hostname, cfId, reg) {
  await conn.query('START TRANSACTION');
  try {
    const plan = await planActivation(conn, hostname, cfId, { lock: true });
    if (plan.already) {
      const registry = await syncRegistryHost(conn, reg, hostname, 'public', 'active');
      await conn.query('COMMIT');
      return { wrote: false, row: plan.row, isPrimary: Number(plan.row.is_primary), registry };
    }
    const [r] = await conn.query(`UPDATE hosts SET status = 'active', is_primary = ? WHERE id = ? AND status = 'pending' AND ${CF_ADOPTED_COLUMN} IS NULL`, [plan.isPrimary, plan.row.id]);
    if (r.affectedRows !== 1) throw new Stop(`the update touched ${r.affectedRows} rows, expected 1 — nothing was committed`);
    const made = await readClientHost(conn, hostname);
    if (!made || made.status !== 'active' || Number(made.is_primary) !== plan.isPrimary || String(made[CF_ID_COLUMN]) !== cfId || roleOf(made) !== 'public') {
      throw new Stop('the row read back is not the row this stage writes — nothing was committed');
    }
    const registry = await syncRegistryHost(conn, reg, hostname, 'public', 'active');
    await conn.query('COMMIT');
    return { wrote: true, row: made, isPrimary: plan.isPrimary, registry };
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    if (err && ['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(err.code)) throw new Stop(`${hostname} was being written by another run at the same moment — run the stage again; nothing was written by this one`);
    throw err;
  }
}

/**
 * ADOPTION (S5e): an existing ACTIVE row attached to the platform as a custom
 * hostname, as it stands — a PUBLIC row (a host the app serves already, on a
 * road of its own) or a PORTAL row (made by `host --portal`; a portal host
 * whose zone is in another Cloudflare account has no other way to the Worker,
 * and nothing serves its name until the tenant's DNS record points at the
 * platform). What `hostname add --adopt` would do with `hostname`, from the
 * rows as they are; every refusal of adoptClientHost is made here.
 * → { row, already }   already = the row holds an id (nothing to write)
 * Refused: no row (a new hostname is born pending: plain `hostname add`), an
 * app row, a row that is not active (a pending public row is a born-pending
 * client hostname; off is not a host), a portal row that holds an id without
 * the mark (no stage writes that).
 */
const ADOPTABLE_ROLES = Object.freeze(['public', 'portal']);
// Two hand states of a row, each said in ONE sentence by every stage that meets it (add --adopt, status, release,
// remove). Pure; '' / null when the row is not in that state.
// the adoption mark with no id: the id and the mark are written and cleared together, in one statement
const markWithoutId = (row) => (row && isAdopted(row) && row[CF_ID_COLUMN] == null
  ? `${row.hostname} (id ${row.id}) carries the adoption mark (${CF_ADOPTED_COLUMN}) and no custom hostname id — not a state this script writes. Look at the row before anything is added to it`
  : null);
// an ACTIVE portal row with an id and no mark: a public row in that state is a client hostname born pending; a portal
// row is never born pending
const portalIdWithoutMark = (row) => (row && roleOf(row) === 'portal' && row.status === 'active' && row[CF_ID_COLUMN] != null && !isAdopted(row)
  ? `${row.hostname} is an active portal row that holds a custom hostname id and no adoption mark (id ${row.id}: no ${CF_ADOPTED_COLUMN}) — not a state this script writes, and none undoes it: look at the row in the SU db console`
  : null);

async function planAdoption(conn, hostname, { lock = false } = {}) {
  if (!isHostname(hostname)) throw new Stop(`"${String(hostname).slice(0, 80)}" is not a lower-case DNS host name`);
  const row = await readClientHost(conn, hostname, { lock });
  if (!row) throw new Stop(`${hostname} has no hosts row — --adopt attaches a row that EXISTS: an active public row (a host the app already serves) or an active portal row (made by host --portal). A new hostname is added without --adopt and is born pending; nothing was written`);
  const role = roleOf(row);
  if (!ADOPTABLE_ROLES.includes(role)) throw new Stop(`${hostname} is a hosts row with role '${row.role}' (id ${row.id}) — only a public or a portal host is attached as a custom hostname; nothing was written`);
  if (role === 'portal') {
    if (row.status !== 'active') throw new Stop(`${hostname} is a portal row with status '${String(row.status).slice(0, 20)}' (id ${row.id}), not active — --adopt takes an ACTIVE row and leaves it as it is; nothing was written`);
    // an id without the mark on a portal row: no stage writes it, and none marks it on its own word
    if (row[CF_ID_COLUMN] != null && !isAdopted(row)) throw new Stop(`${hostname} is an active portal row that holds a custom hostname id and no adoption mark (id ${row.id}: no ${CF_ADOPTED_COLUMN}) — not a state this script writes. Look at the row before anything is added to it; nothing was written`);
  }
  if (row.status !== 'active') throw new Stop(`${hostname} is a public row with status '${String(row.status).slice(0, 20)}' (id ${row.id}), not active — --adopt takes a row the app serves today and leaves it as it is. A pending row is a client hostname on its way (hostname status); an off row is no host; nothing was written`);
  const hasId = row[CF_ID_COLUMN] != null;
  // an id without the mark: a client hostname that was born pending and turned on. Marking it now would change what
  // `hostname remove` does with it, on this stage's word alone
  if (hasId && !isAdopted(row)) throw new Stop(`${hostname} is an active client hostname already (id ${row.id}): it holds a custom hostname id and was NOT adopted — it was added without --adopt and turned on. There is nothing to adopt, and this stage does not mark such a row; nothing was written`);
  if (markWithoutId(row)) throw new Stop(`${markWithoutId(row)}; nothing was written`);
  return { row, already: hasId };
}

const SAME_BUT_ID = ['id', 'hostname', 'role', 'is_primary', 'redirect_to_primary', 'brand_id', 'status'];
const sameButId = (a, b) => !!a && !!b && SAME_BUT_ID.every((k) => String(a[k]) === String(b[k]));

/**
 * The database half of `hostname add --adopt --apply`, after the custom
 * hostname exists at Cloudflare (id `cfId`): TWO columns of ONE row, in one
 * statement — the NULL id of the active row (public or portal) is filled and the
 * adoption mark set (UTC). status, is_primary, redirect_to_primary and
 * brand_id are not in the statement, and the row is read back inside the
 * transaction and compared column by column. A row that holds this id and
 * the mark already: nothing. A row that holds ANOTHER id: refused.
 * → { wrote: 'id' | false, row }
 */
async function adoptClientHost(conn, hostname, cfId) {
  if (!RE_CUSTOM_HOSTNAME_ID.test(String(cfId))) throw new Stop('Cloudflare\'s id of the custom hostname is not the 36-character id its API documents — nothing was written');
  await assertHostsShape(conn);
  await assertCustomHostnameColumn(conn);
  await conn.query('START TRANSACTION');
  try {
    const plan = await planAdoption(conn, hostname, { lock: true });
    const have = plan.row[CF_ID_COLUMN];
    if (have != null && String(have) !== cfId) throw new Stop(`${hostname} (id ${plan.row.id}) holds the id of another custom hostname than the one Cloudflare has for this name — an earlier one of the same name. hostname release clears it; nothing was written`);
    let wrote = false;
    if (have == null) {
      const [r] = await conn.query(`UPDATE hosts SET ${CF_ID_COLUMN} = ?, ${CF_ADOPTED_COLUMN} = UTC_TIMESTAMP() WHERE id = ? AND status = 'active' AND ${CF_ID_COLUMN} IS NULL AND ${CF_ADOPTED_COLUMN} IS NULL`, [cfId, plan.row.id]);
      if (r.affectedRows !== 1) throw new Stop(`the update touched ${r.affectedRows} rows, expected 1 — nothing was committed`);
      wrote = 'id';
    }
    const made = await readClientHost(conn, hostname);
    if (!sameButId(made, plan.row) || String(made[CF_ID_COLUMN]) !== cfId || !isAdopted(made)) throw new Stop('the row read back is not the row as it stood with the id and the adoption mark added — nothing was committed');
    await conn.query('COMMIT');
    return { wrote, row: made };
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    if (err && ['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(err.code)) throw new Stop(`${hostname} was being written by another run at the same moment — run the stage again; nothing was written by this one`);
    throw err;
  }
}

/**
 * May `hostname release` touch this row? → null, or why not. Pure. Only an
 * ACTIVE public or portal row that holds an id and the adoption mark: release
 * takes both away and leaves the row as it was — a public row a host of the
 * app on its own road, a portal row active and reached by nothing.
 */
const adoptedNotActive = (row) => `${row.hostname} carries the adoption mark (${CF_ADOPTED_COLUMN}) and its row has status '${String(row.status).slice(0, 20)}' (id ${row.id}), not active — a state no stage of this script writes, and none undoes: release acts on an ACTIVE row only, and a marked row is never switched off or turned on here. Look at the row in the SU db console and put it right there (an adopted host is an active row)`;
function releaseRefusal(row) {
  if (!row) return 'there is no hosts row of that name';
  const role = roleOf(row);
  if (!ADOPTABLE_ROLES.includes(role)) return `${row.hostname} is a hosts row with role '${row.role}' (id ${row.id}), not a client hostname`;
  if (isAdopted(row) && row.status !== 'active') return adoptedNotActive(row);
  if (markWithoutId(row)) return markWithoutId(row);
  if (role === 'portal') {
    if (row.status !== 'active') return `${row.hostname} is a portal row with status '${String(row.status).slice(0, 20)}' (id ${row.id}), not active — release is the undo of an adoption and leaves an ACTIVE row behind`;
    if (row[CF_ID_COLUMN] == null) return `${row.hostname} is an active portal row with no custom hostname id (id ${row.id}) — it is not attached as a custom hostname: nothing to release`;
    if (portalIdWithoutMark(row)) return portalIdWithoutMark(row);
    return null;
  }
  if (row.status !== 'active') return `${row.hostname} is a row with status '${String(row.status).slice(0, 20)}' (id ${row.id}), not active — release is the undo of an adoption and leaves an ACTIVE row behind; a pending or an off client hostname is taken out by hostname remove`;
  if (row[CF_ID_COLUMN] == null) return `${row.hostname} is an active public row with no custom hostname id (id ${row.id}) — it is not attached as a custom hostname: nothing to release`;
  if (!isAdopted(row)) return `${row.hostname} is an active client hostname that was NOT adopted (id ${row.id}: no ${CF_ADOPTED_COLUMN}) — it was born pending and turned on, and the platform is its only road: release would leave an active host nothing can reach. Such a hostname is taken out by hostname remove`;
  return null;
}

/**
 * The database half of `hostname release --apply`, after the custom hostname
 * is gone at Cloudflare: the id and the mark of the ACTIVE row (public or
 * portal) → NULL, and nothing else — the row stays active, with its primary
 * flag, its redirect and its owner.
 * `cfId` = the id this run saw on the row (compare-and-swap).
 * → { wrote, row }
 */
async function releaseClientHost(conn, hostname, cfId) {
  await assertHostsShape(conn);
  await assertCustomHostnameColumn(conn);
  await conn.query('START TRANSACTION');
  try {
    const was = await readClientHost(conn, hostname, { lock: true });
    if (was && ADOPTABLE_ROLES.includes(roleOf(was)) && was.status === 'active' && was[CF_ID_COLUMN] == null && !isAdopted(was)) {
      await conn.query('COMMIT');
      return { wrote: false, row: was };
    }
    const why = releaseRefusal(was);
    if (why) throw new Stop(`${why} — nothing was written`);
    if (String(was[CF_ID_COLUMN]) !== String(cfId)) throw new Stop(`${hostname} (id ${was.id}) holds another custom hostname id than this run read — it changed under the run; run the stage again; nothing was written`);
    const [r] = await conn.query(`UPDATE hosts SET ${CF_ID_COLUMN} = NULL, ${CF_ADOPTED_COLUMN} = NULL WHERE id = ? AND status = 'active' AND ${CF_ID_COLUMN} = ? AND ${CF_ADOPTED_COLUMN} IS NOT NULL`, [was.id, String(cfId)]);
    if (r.affectedRows !== 1) throw new Stop(`the update touched ${r.affectedRows} rows, expected 1 — nothing was committed`);
    const row = await readClientHost(conn, hostname);
    if (!sameButId(row, was) || row[CF_ID_COLUMN] != null || isAdopted(row)) throw new Stop('the row read back is not the row as it stood with the id and the adoption mark cleared — nothing was committed');
    await conn.query('COMMIT');
    return { wrote: true, row };
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    if (err && ['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(err.code)) throw new Stop(`${hostname} was being written by another run at the same moment — run the stage again; nothing was written by this one`);
    throw err;
  }
}

/**
 * Is this row a client hostname's at all? → null, or why not. Pure. Only a
 * row that IS a client hostname (it holds an id) or a pending one (an add
 * that stopped half-way): an active public row with no id is a host attached
 * by path routes, and switching it off would take a brand's links down. A
 * portal row counts only when it carries the adoption mark.
 */
function clientRowRefusal(row) {
  if (!row) return null;
  // a PORTAL row that carries the adoption mark is attached as a custom hostname (hostname add --adopt): judged as one.
  // A portal row without the mark is a portal host and nothing else
  if (roleOf(row) === 'portal' && isAdopted(row)) return null;
  // …and one that holds an id WITHOUT the mark is said as release and add --adopt say it, not as "role 'portal'"
  if (portalIdWithoutMark(row)) return portalIdWithoutMark(row);
  if (roleOf(row) !== 'public') return `${row.hostname} is a hosts row with role '${row.role}' (id ${row.id}), not a client hostname`;
  if (row[CF_ID_COLUMN] == null && row.status !== 'pending') return `${row.hostname} is a public row with no custom hostname id (id ${row.id}, status '${String(row.status).slice(0, 20)}') — a host attached by path routes, not a client hostname`;
  return null;
}

/**
 * May `hostname remove` switch this row off? → null, or why not. Pure, and
 * from the ROW alone: a row that carries the adoption mark is a host the app
 * served before it was attached and serves on a road of its own — switched
 * off, the name would go on arriving with no active row. It is refused
 * whatever its status, whatever Cloudflare reports and whatever can or
 * cannot be read elsewhere; `hostname release` is its way back.
 */
const ADOPTED_NO_WAY_OFF = 'ref/FRONT_DOOR_RUNBOOK.md, under "A client\'s own hostname (Cloudflare for SaaS)" — "An adopted host whose domain mapping is gone has no scripted way off"';
function removalRefusal(row) {
  if (isAdopted(row) && row.status !== 'active') return adoptedNotActive(row);
  // a portal row attached as a custom hostname: never served on a road of its own, and release asks for none
  if (isAdopted(row) && roleOf(row) === 'portal') return `${row.hostname} is an ADOPTED portal host (id ${row.id}: ${CF_ADOPTED_COLUMN} is set) — a portal row attached as a custom hostname. Its row is NEVER switched off by this script. It is taken off the platform by hostname release, which deletes the custom hostname and leaves the row active and reached by nothing; switching the row off afterwards is the portal undo of the runbook ("A portal host"), in the SU db console`;
  if (isAdopted(row)) return `${row.hostname} is an ADOPTED host (id ${row.id}: ${CF_ADOPTED_COLUMN} is set) — a host the app served before it was attached as a custom hostname. Its row is NEVER switched off by this script: the name would go on arriving with no active row, and every link sent on it would be dead. It is taken off the platform by hostname release, which deletes the custom hostname and leaves the row active — and which refuses too when the name's Cloud Run domain mapping is gone: ${ADOPTED_NO_WAY_OFF} says what is left then`;
  return clientRowRefusal(row);
}

/** The row of `hostname` → off (so the app stops serving it within the host list's 60 s). One transaction. → { wrote, row, was } */
async function switchOffClientHost(conn, hostname, reg) {
  await assertHostsShape(conn);
  await assertCustomHostnameColumn(conn);
  await conn.query('START TRANSACTION');
  try {
    const was = await readClientHost(conn, hostname, { lock: true });
    const why = removalRefusal(was);
    if (why) throw new Stop(`${why} — nothing was written`);
    if (!was || was.status === 'off') {
      // no hosts row: the registry is not this stage's to touch. An off row: its registry row follows it
      const registry = was ? await syncRegistryHost(conn, reg, hostname, 'public', 'off') : null;
      await conn.query('COMMIT');
      return { wrote: false, row: was, was, registry };
    }
    // the decision is made HERE, on the locked row, and restated in the statement: a row adopted since any earlier read is not written
    const [r] = await conn.query(`UPDATE hosts SET status = 'off' WHERE id = ? AND status IN ('active', 'pending') AND ${CF_ADOPTED_COLUMN} IS NULL`, [was.id]);
    if (r.affectedRows !== 1) throw new Stop(`the update touched ${r.affectedRows} rows, expected 1 — nothing was committed`);
    const row = await readClientHost(conn, hostname);
    if (!row || row.status !== 'off') throw new Stop('the row read back is not off — nothing was committed');
    const registry = await syncRegistryHost(conn, reg, hostname, 'public', 'off');
    await conn.query('COMMIT');
    return { wrote: true, row, was, registry };
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    if (err && ['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(err.code)) throw new Stop(`${hostname} was being written by another run at the same moment — run the stage again; nothing was written by this one`);
    throw err;
  }
}

/** The host the owner's links are minted on once `row` is gone: lib/publicHosts leads with `is_primary DESC, id` among the active public rows. → { hostname, is_primary } | null */
async function nextMintingHost(conn, row) {
  const [rows] = await conn.query(
    "SELECT hostname, is_primary FROM hosts WHERE role = 'public' AND status = 'active' AND brand_id <=> ? AND hostname <> ? ORDER BY is_primary DESC, id LIMIT 1", [brandIdOf(row), row.hostname]);
  return rows[0] ? { hostname: rows[0].hostname, is_primary: Number(rows[0].is_primary) } : null;
}

// ── the tenant registry (tenancy T8) ─────────────────────────────────────────

/**
 * WHOSE NAME IS IT, for every tenant of the deployment: `<registry>.tenant_hosts` (scripts/ycMasterCreate.js), whose
 * PRIMARY KEY is the host name. A tenant's own `hosts` table says what the app serves for that tenant; the registry
 * says which tenant a name belongs to (lib/tenant.js ownerOfHost), and a name two tenants hold is served as the wrong
 * one on an instance whose tenant-1 host list failed to load — closed HERE, at the write: every stage that inserts a
 * hosts row or changes its status writes the name's registry row IN THE SAME TRANSACTION (one connection, two
 * schemas of one server), and refuses a name the registry gives to another tenant. So the engine's primary key, not a
 * read made earlier, is what keeps a name with one owner.
 *
 * readRegistry answers for the connection's own database (`tenants.db_name = DATABASE()`):
 *   { on: false }                       the server has no such schema — said only by an account that could see it
 *                                       (ER_BAD_DB_ERROR). No registry: the stages write the hosts row alone.
 *   { on: true, name, zone, tenant }    the registry, and the tenant this database is.
 * It THROWS Stop when it cannot tell: an account without the privilege gets the same "denied" for a schema that is
 * missing and for one it may not read (MySQL 8.4, measured), so "denied" is never read as "no registry".
 * Statuses are the two tables' own and the same three words: active | pending | off. A row switched off keeps its
 * registry row, `off`: the name stays this tenant's (held) until someone deletes the registry row on purpose.
 */
/**
 * A Stop made by the registry half of a write. `retry`: the same command run by an account that can read and write the
 * registry puts it right (true), or the registry's own rows are what refuse (false). A removal reads it: it is the one
 * write the registry never holds up (scripts/frontDoor.js hostnameRemoveRow).
 */
class RegistryStop extends Stop {
  constructor(retry, message) { super(message); this.retry = retry === true; }
}
const REGISTRY_DEFAULT = 'yc_master';
const TEST_REGISTRY = 'yc_frontdoor_test_registry';
const REGISTRY_RE = /^[a-z0-9_]{1,64}$/;
const REGISTRY_OFF = Object.freeze({ on: false });
const REGISTRY_STATUSES = Object.freeze(['active', 'pending', 'off']);
const REGISTRY_ACCOUNT = 'run the stage as an account that can read and write the registry: admin_user=<account> admin_password=<its password> in front of the command (the way scripts/ycMasterCreate.js is run)';
const REGISTRY_DENIED = ['ER_TABLEACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR'];
const qid = (name) => '`' + String(name).replace(/`/g, '``') + '`';

async function readRegistry(conn, name, appZone) {
  if (!REGISTRY_RE.test(String(name))) throw new RegistryStop(false, `the registry schema name "${String(name).slice(0, 80)}" is not lower-case [a-z0-9_] (env MASTER_DATABASE) — nothing was written`);
  let rows;
  try {
    [rows] = await conn.query(`SELECT id, slug, status, DATABASE() AS db FROM ${qid(name)}.\`tenants\` WHERE db_name = DATABASE()`);
  } catch (err) {
    if (err && err.code === 'ER_BAD_DB_ERROR') return REGISTRY_OFF;
    if (err && REGISTRY_DENIED.includes(err.code)) throw new RegistryStop(true, `this database account cannot read the tenant registry ${name} — it cannot tell whether the registry exists, nor whose a host name is there, so no hosts row is written through it: ${REGISTRY_ACCOUNT}. Nothing was written`);
    if (err && err.code === 'ER_NO_SUCH_TABLE') throw new RegistryStop(false, `the schema ${name} exists and has no tenants table — it is not the registry scripts/ycMasterCreate.js makes. Nothing was written`);
    throw err;
  }
  if (rows.length !== 1) throw new RegistryStop(false, `the tenant registry ${name} names ${rows.length ? 'more than one tenant' : 'no tenant'} for the database this run is connected to — a hosts row is written only for a tenant the registry knows. Nothing was written`);
  const id = Number(rows[0].id);
  if (!Number.isSafeInteger(id) || id < 1) throw new RegistryStop(false, `the tenant registry ${name} gives this database a tenant id that is not a positive whole number. Nothing was written`);
  return Object.freeze({ on: true, name, zone: appZone || null, tenant: Object.freeze({ id, slug: String(rows[0].slug), status: String(rows[0].status) }) });
}

/** The registry row of `hostname`, or null. `lock`: FOR UPDATE — the row, or the gap where it goes. */
async function readRegistryHost(conn, reg, hostname, { lock = false } = {}) {
  const [rows] = await conn.query(`SELECT hostname, tenant_id, role, kind, status FROM ${qid(reg.name)}.\`tenant_hosts\` WHERE hostname = ?` + (lock ? ' FOR UPDATE' : ''), [hostname]);
  return rows[0] || null;
}

/**
 * What writing `hostname` as this tenant's (`role`, `status`) would do to the registry, from its row as it is — every
 * refusal of syncRegistryHost is made here, so a read-only run refuses what --apply refuses.
 * → { action: 'off' }                         no registry
 *   { action: 'none', row }                   the row is this tenant's, this role, this status already
 *   { action: 'insert', kind }                no row: the name is free
 *   { action: 'status', row, from }           this tenant's row, this role, another status
 * Throws Stop: the name is another tenant's; this tenant holds it under another role; the row cannot be read.
 */
async function planRegistryHost(conn, reg, hostname, role, status, { lock = false } = {}) {
  if (!reg || reg.on !== true) return { action: 'off' };
  if (!HOST_ROLES.includes(role) || !REGISTRY_STATUSES.includes(status)) throw new Error(`planRegistryHost: not a role and a status (${role}, ${status})`);
  let row;
  try { row = await readRegistryHost(conn, reg, hostname, { lock }); } catch (err) {
    // the locked read is the first statement of the write: an account that may only SELECT is refused here (FOR UPDATE)
    if (err && REGISTRY_DENIED.includes(err.code) && lock) throw new RegistryStop(true, `this database account may read the tenant registry ${reg.name} and not write it — the hosts row is not written without its registry row: ${REGISTRY_ACCOUNT}. Nothing was written`);
    if (err && REGISTRY_DENIED.includes(err.code)) throw new RegistryStop(true, `this database account cannot read ${reg.name}.tenant_hosts — whose name ${hostname} is cannot be told: ${REGISTRY_ACCOUNT}. Nothing was written`);
    throw err;
  }
  if (!row) {
    if (!reg.zone) throw new RegistryStop(false, `${hostname} has no row in the tenant registry ${reg.name}, and a new row says whether the name is on the platform's app zone (kind platform | custom): FRONT_DOOR_APP_ZONE is not in the config file. Nothing was written`);
    return { action: 'insert', kind: isUnderZone(hostname, reg.zone) ? 'platform' : 'custom' };
  }
  if (Number(row.tenant_id) !== reg.tenant.id) throw new RegistryStop(false, `${hostname} belongs to ANOTHER tenant in the tenant registry (${reg.name}.tenant_hosts: tenant ${Number(row.tenant_id)}, status '${String(row.status).slice(0, 20)}'; this database is tenant ${reg.tenant.id}) — a host name has one owner, and this stage never takes one over. Nothing was written`);
  if (String(row.role) !== role) throw new RegistryStop(false, `${hostname} is this tenant's in the tenant registry under role '${String(row.role).slice(0, 20)}', not '${role}' (${reg.name}.tenant_hosts) — a host has one role, and this stage does not change one. Nothing was written`);
  if (String(row.status) === status) return { action: 'none', row };
  return { action: 'status', row, from: String(row.status) };
}

/**
 * The registry half of a hosts write, INSIDE the caller's open transaction (the caller commits or rolls back both):
 * the plan above made under lock, carried out, read back and compared. → the plan's action.
 */
async function syncRegistryHost(conn, reg, hostname, role, status) {
  try {
    return await syncRegistryRow(conn, reg, hostname, role, status);
  } catch (err) {
    if (err instanceof RegistryStop) throw err;
    // a lock another run holds, a table that is not there, anything the engine says of the registry: never a raw error,
    // and never taken for a fault of the hosts row
    const code = String((err && err.code) || 'no code').slice(0, 60);
    const busy = ['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(code);
    throw new RegistryStop(busy, `the tenant registry ${reg && reg.name} could not be written for ${hostname} (${code})${busy ? ' — another run holds the name\'s row there at this moment: run the stage again' : ''}. Nothing was committed`);
  }
}

async function syncRegistryRow(conn, reg, hostname, role, status) {
  const plan = await planRegistryHost(conn, reg, hostname, role, status, { lock: true });
  if (plan.action === 'off' || plan.action === 'none') return plan.action;
  const t = `${qid(reg.name)}.\`tenant_hosts\``;
  try {
    if (plan.action === 'insert') {
      const [r] = await conn.query(`INSERT INTO ${t} (hostname, tenant_id, role, kind, status) VALUES (?, ?, ?, ?, ?)`, [hostname, reg.tenant.id, role, plan.kind, status]);
      if (r.affectedRows !== 1) throw new RegistryStop(false, `the registry insert wrote ${r.affectedRows} rows, expected 1 — nothing was committed`);
    } else {
      const [r] = await conn.query(`UPDATE ${t} SET status = ? WHERE hostname = ? AND tenant_id = ? AND role = ? AND status = ?`, [status, hostname, reg.tenant.id, role, plan.from]);
      if (r.affectedRows !== 1) throw new RegistryStop(false, `the registry update touched ${r.affectedRows} rows, expected 1 — nothing was committed`);
    }
  } catch (err) {
    if (err && REGISTRY_DENIED.includes(err.code)) throw new RegistryStop(true, `this database account may read the tenant registry ${reg.name} and not write it — the hosts row is not written without its registry row: ${REGISTRY_ACCOUNT}. Nothing was committed`);
    if (err && err.code === 'ER_CHECK_CONSTRAINT_VIOLATED') throw new RegistryStop(false, `the tenant registry ${reg.name} refuses ${hostname} (a CHECK of tenant_hosts: a host name there is lower-case labels, two at least, the last not all digits) — nothing was committed`);
    throw err;
  }
  const made = await readRegistryHost(conn, reg, hostname);
  if (!made || made.hostname !== hostname || Number(made.tenant_id) !== reg.tenant.id || String(made.role) !== role || String(made.status) !== status
    || (plan.action === 'insert' && String(made.kind) !== plan.kind)) {
    throw new RegistryStop(false, 'the registry row read back is not the row this stage writes — nothing was committed');
  }
  return plan.action;
}

/** Refuses anything but a local scratch database named for this script. */
const TEST_DB = 'yc_frontdoor_test';
function assertTestUrl(raw) {
  let url;
  try { url = new URL(raw); } catch (_) { throw new Error('FRONT_DOOR_TEST_DB_URL is not a URL'); }
  if (url.protocol !== 'mysql:' || url.pathname !== '/' + TEST_DB || !['127.0.0.1', 'localhost'].includes(url.hostname) || Number(url.port || 3306) === 3306) {
    throw new Error(`FRONT_DOOR_TEST_DB_URL must be a local database named ${TEST_DB} on a port other than 3306`);
  }
  return url;
}

module.exports = {
  HIDDEN, makeMasker, stripAnsi, runChild, killActive,
  WRANGLER_ENV_PASS, wranglerEnv, assertWorkerDir,
  parseEnvFile, loadConfig, judgeConfig, judgePlatform, clientHostnameRefusal, RE_CUSTOM_HOSTNAME_ID, CUSTOM_HOSTNAME_GONE, CUSTOM_HOSTNAME_SERVING, ACTIVATION_LOCK, ACTIVATION_LOCK_WAIT_S, customHostnameState,
  isHostname, isUnderZone, routeCoversHost, routeParts, exactRouteOutranks,
  routeSplit, routeCoversUrl, routeCoversWholeHost, routeMightTake, PUBLIC_ROUTE_PATHS, publicCacheRuleExpression, expectedPublicRoute, routePathsOverlap, inCidr, classifyIp, describeIp,
  go, noGo, Stop,
  KEY_CUR, KEY_PREV, LOCK_NAME, SETTINGS_WAIT_S, WORKER_SPREAD_WAIT_S, ROTATE_MIN_AGE_S, TEST_DB,
  newSecret, storedSecret, sessionSetup, assertSettingsShape, readSecrets, takeLock, writeSecret, secretReadiness,
  assertHostsShape, readHosts, HOST_ROLES, roleOf, hostRole, ensureAppHost, assertBrandsShape, brandLabel, planPublicHost, ensurePublicHost, portalOwner, planPortalHost, ensurePortalHost, assertTestUrl,
  CF_ID_COLUMN, CF_MIGRATION, CF_ADOPTED_COLUMN, CF_ADOPTED_MIGRATION, isAdopted, hasAdoptedColumn, clientColumnsMissing, clientRowRefusal, hasCustomHostnameColumn, assertCustomHostnameColumn, clientHostIds, readClientHost, planClientHost, ensureClientHost, planActivation, activateClientHost,
  removalRefusal, ADOPTED_NO_WAY_OFF, switchOffClientHost, nextMintingHost, ADOPTABLE_ROLES, markWithoutId, portalIdWithoutMark, planAdoption, adoptClientHost, releaseRefusal, releaseClientHost,  RegistryStop, REGISTRY_DEFAULT, TEST_REGISTRY, REGISTRY_OFF, readRegistry, readRegistryHost, planRegistryHost, syncRegistryHost,
};
