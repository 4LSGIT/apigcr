// scripts/front-door/lib.js
//
/**
 * The parts of scripts/frontDoor.js that are worth testing on their own
 * (hosts-routes S4b2): the output masker, the bounded child runner, the
 * config file, host-name and address judgement, and the database half of the
 * `secret` / `rotate` / `host` stages (an app host, a brand's public host, and a portal host). No stage logic lives here and nothing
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
  function mask(text) {
    let s = String(text == null ? '' : text);
    for (const { value, shown } of values) {
      if (s.includes(value)) s = s.split(value).join(shown);
    }
    return s
      .replace(RE_RUN_APP, '<origin>')
      .replace(RE_EMAIL, '<email>')
      .replace(RE_BEARER, '$1 ' + HIDDEN)
      .replace(RE_HEX32, (m) => `<id …${m.slice(-4)}>`);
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
  return { add, mask, lines, size: () => values.length };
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
  return { account, other, version, zone: zone || null, file };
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
 * one the app serves there and no other (routes/pageLanding.js: the booking
 * shell and its API, the manage shell and its API, the manage page's config,
 * and the diagnostic route `prove` asks). `/m` and `/m/*`, never `/m*`: that
 * one would take /media… and /mediation… of the brand's own site.
 * `check` requires a route `<host><path>` naming the Worker for each.
 */
const PUBLIC_ROUTE_PATHS = Object.freeze(['/b/*', '/book/*', '/api/book/*', '/m', '/m/*', '/api/m/*', '/api/manage-config', '/api/readonly/front-door*']);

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
async function ensureAppHost(conn, hostname) {
  if (!isHostname(hostname)) throw new Stop(`"${String(hostname).slice(0, 80)}" is not a lower-case DNS host name`);
  await assertHostsShape(conn);
  await conn.query('START TRANSACTION');
  try {
    const [rows] = await conn.query('SELECT id, hostname, role, is_primary, brand_id, status FROM hosts WHERE hostname = ? FOR UPDATE', [hostname]);
    const row = rows[0];
    if (row) {
      await conn.query('COMMIT');
      if (roleOf(row) !== 'app') throw new Stop(`${hostname} is already a hosts row with role '${row.role}' (id ${row.id}) — a host has one role; nothing was written`);
      if (row.status !== 'active') throw new Stop(`${hostname} is an app row with status '${row.status}' (id ${row.id}) — set it active in the SU db console if that is meant; nothing was written`);
      if (row.brand_id != null) throw new Stop(`${hostname} is an app row carrying brand ${row.brand_id} (id ${row.id}) — an app host belongs to the firm; nothing was written`);
      return { wrote: false, row };
    }
    const [r] = await conn.query(
      "INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, brand_id, status) VALUES (?, 'app', 0, 0, NULL, 'active')", [hostname]);
    if (r.affectedRows !== 1) throw new Stop(`the insert wrote ${r.affectedRows} rows, expected 1 — nothing was committed`);
    const [[made]] = await conn.query('SELECT id, hostname, role, is_primary, brand_id, status FROM hosts WHERE hostname = ?', [hostname]);
    if (!made || roleOf(made) !== 'app' || made.status !== 'active' || made.hostname !== hostname) {
      throw new Stop('the row read back is not the row that was inserted — nothing was committed');
    }
    await conn.query('COMMIT');
    return { wrote: true, row: made };
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    if (err && err.code === 'ER_DUP_ENTRY') throw new Stop(`${hostname} was inserted by another run at the same moment — run the stage again`);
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
async function ensurePublicHost(conn, hostname, brandId) {
  if (!isHostname(hostname)) throw new Stop(`"${String(hostname).slice(0, 80)}" is not a lower-case DNS host name`);
  await assertHostsShape(conn);
  await assertBrandsShape(conn);
  await conn.query('START TRANSACTION');
  try {
    const plan = await planPublicHost(conn, hostname, brandId, { lock: true });
    if (plan.row) {
      await conn.query('COMMIT');
      return { wrote: false, row: plan.row, brand: plan.brand };
    }
    const [r] = await conn.query(
      "INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, brand_id, status) VALUES (?, 'public', ?, 0, ?, 'active')", [hostname, plan.isPrimary, brandId]);
    if (r.affectedRows !== 1) throw new Stop(`the insert wrote ${r.affectedRows} rows, expected 1 — nothing was committed`);
    const [[made]] = await conn.query('SELECT id, hostname, role, is_primary, redirect_to_primary, brand_id, status FROM hosts WHERE hostname = ?', [hostname]);
    if (!made || roleOf(made) !== 'public' || made.status !== 'active' || made.hostname !== hostname || Number(made.brand_id) !== brandId
      || Number(made.is_primary) !== plan.isPrimary || Number(made.redirect_to_primary) !== 0) {
      throw new Stop('the row read back is not the row that was inserted — nothing was committed');
    }
    await conn.query('COMMIT');
    return { wrote: true, row: made, brand: plan.brand };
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
async function ensurePortalHost(conn, hostname, brandId) {
  if (!isHostname(hostname)) throw new Stop(`"${String(hostname).slice(0, 80)}" is not a lower-case DNS host name`);
  await assertHostsShape(conn);
  if (brandId !== null) await assertBrandsShape(conn);
  await conn.query('START TRANSACTION');
  try {
    const plan = await planPortalHost(conn, hostname, brandId, { lock: true });
    if (plan.row) {
      await conn.query('COMMIT');
      return { wrote: false, row: plan.row, brand: plan.brand };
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
    await conn.query('COMMIT');
    return { wrote: true, row: made, brand: plan.brand };
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    // as ensurePublicHost: two runs for one name each hold the gap where it goes
    if (err && ['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(err.code)) {
      throw new Stop(`${hostname} was being inserted by another run at the same moment — run the stage again; nothing was written`);
    }
    throw err;
  }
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
  parseEnvFile, loadConfig, judgeConfig,
  isHostname, isUnderZone, routeCoversHost, routeParts, exactRouteOutranks,
  routeSplit, routeCoversUrl, routeCoversWholeHost, routeMightTake, PUBLIC_ROUTE_PATHS, expectedPublicRoute, routePathsOverlap, inCidr, classifyIp, describeIp,
  go, noGo, Stop,
  KEY_CUR, KEY_PREV, LOCK_NAME, SETTINGS_WAIT_S, WORKER_SPREAD_WAIT_S, ROTATE_MIN_AGE_S, TEST_DB,
  newSecret, storedSecret, sessionSetup, assertSettingsShape, readSecrets, takeLock, writeSecret, secretReadiness,
  assertHostsShape, readHosts, HOST_ROLES, roleOf, hostRole, ensureAppHost, assertBrandsShape, brandLabel, planPublicHost, ensurePublicHost, portalOwner, planPortalHost, ensurePortalHost, assertTestUrl,
};
