// tests/helpers/twinUrl.js
//
/**
 * Decide whether a gated real-engine twin may run against a MySQL URL, BEFORE
 * any hook runs and before any connection is opened (Tenancy T5 review).
 *
 * On a dev machine 127.0.0.1:3306 is the Cloud SQL Auth Proxy — production —
 * so a twin that creates and drops databases must be told about a scratch
 * server explicitly. checkTwinUrl() answers { ok: true, config } only when
 * every check passes; otherwise { ok: false, reason } and the twin skips:
 *   - the URL parses, with protocol mysql:;
 *   - a host name, and nothing that could be a socket path (no '/' or '%' in
 *     the host, no query string at all — mysql2 reads socketPath from one);
 *   - an EXPLICIT port, and not 3306 (an absent port is 3306);
 *   - one database name matching /^[a-z0-9_]+_test$/.
 * The config holds only host, port, user, password, database — what the twin
 * connects with; it never re-reads the URL.
 *
 * Two more for the twins whose code needs a URL that is not the one judged:
 *   - vettedUrl(config): the vetted config written back as a mysql:// URL,
 *     for a child process (a migration script) that takes its database as a
 *     URL — the child gets this, never the raw environment value. It throws
 *     unless the URL it writes is accepted by checkTwinUrl and reads back as
 *     the same config.
 *   - httpUrl(raw): new URL(raw) for an http: or https: URL only (a stub's
 *     request, a link the code under test minted); anything else throws, so
 *     it cannot be used to read a database URL.
 */
'use strict';

const DB_NAME = /^[a-z0-9_]+_test$/;
const PRODUCTION_PORT = 3306;

function checkTwinUrl(raw) {
  const no = (reason) => ({ ok: false, reason });
  if (typeof raw !== 'string' || raw.trim() === '') return no('unset');
  let url;
  try { url = new URL(raw); } catch (_) { return no('not a URL'); }
  if (url.protocol !== 'mysql:') return no(`protocol ${url.protocol}, not mysql:`);
  if (!url.hostname) return no('no host');
  if (/[/%]/.test(url.hostname)) return no('the host looks like a socket path');
  if (url.search || /\?/.test(raw)) return no('a query string (e.g. socketPath) is refused');
  if (url.hash) return no('a fragment is refused');
  if (url.port === '') return no(`no explicit port (an absent port is ${PRODUCTION_PORT})`);
  const port = Number(url.port);
  if (!Number.isInteger(port) || port <= 0) return no('a bad port');
  if (port === PRODUCTION_PORT) return no(`port ${PRODUCTION_PORT} — that is production on a dev machine`);
  const database = url.pathname.replace(/^\//, '');
  if (!DB_NAME.test(database)) return no(`database "${database}" does not match ${DB_NAME}`);
  return {
    ok: true,
    config: {
      host: url.hostname,
      port,
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password || ''),
      database,
    },
  };
}

function vettedUrl(config) {
  if (!config || typeof config !== 'object') throw new Error('vettedUrl: no vetted config');
  const { host, port, user, password, database } = config;
  const auth = encodeURIComponent(String(user || '')) + (password ? ':' + encodeURIComponent(String(password)) : '');
  const out = `mysql://${auth}@${host}:${port}/${database}`;
  const back = checkTwinUrl(out);
  const same = back.ok && ['host', 'port', 'user', 'password', 'database'].every((k) => back.config[k] === (k === 'password' ? String(password || '') : config[k]));
  if (!same) throw new Error(`vettedUrl: the config does not write back as an accepted URL (${back.ok ? 'it reads back differently' : back.reason})`);
  return out;
}

function httpUrl(raw) {
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`httpUrl: ${url.protocol} is not http: or https:`);
  return url;
}

module.exports = { checkTwinUrl, vettedUrl, httpUrl, DB_NAME };
