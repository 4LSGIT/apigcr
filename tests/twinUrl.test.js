// tests/twinUrl.test.js
//
/**
 * tests/helpers/twinUrl.js checkTwinUrl — the gate tests/dbLock.mysql.test.js
 * applies at module scope: a URL that fails any check means "skip, no
 * connection". On a dev machine 127.0.0.1:3306 is production, so every way of
 * reaching it (an explicit 3306, no port at all, a socket path) is refused, as
 * is a database name the suite could drop that is not a *_test name.
 *
 * The twin itself is checked from its source here too: the gate is decided at
 * module scope from checkTwinUrl alone, connections come only from the vetted
 * config, and afterAll drops only what the run created.
 *
 *   npx jest tests/twinUrl.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { checkTwinUrl, vettedUrl, httpUrl } = require('./helpers/twinUrl');

describe('checkTwinUrl — a bad URL is a skip', () => {
  // Each case names the check that refuses it, so no check is carried by another.
  const PORT = 'no explicit port';
  const DB = 'does not match';
  test.each([
    ['unset', undefined, 'unset'],
    ['empty', '', 'unset'],
    ['not a URL', 'nonsense', 'not a URL'],
    ['another protocol', 'postgres://root@127.0.0.1:3379/yc_t5_lock_test', 'not mysql:'],
    ['port 3306', 'mysql://root@127.0.0.1:3306/yc_t5_lock_test', 'port 3306'],
    ['port 3306 on localhost', 'mysql://root@localhost:3306/yc_t5_lock_test', 'port 3306'],
    ['no port (an absent port is 3306)', 'mysql://root@127.0.0.1/yc_t5_lock_test', PORT],
    ['localhost with no port', 'mysql://root@localhost/yc_t5_lock_test', PORT],
    ['no port, a password', 'mysql://root:pw@127.0.0.1/yc_t5_lock_test', PORT],
    ['no host at all', 'mysql:///yc_t5_lock_test', 'no host'],
    ['a socket path as the host', 'mysql://root@%2Ftmp%2Fmysql.sock/yc_t5_lock_test', 'socket path'],
    ['a socket path as the host, with a port', 'mysql://root@%2Ftmp%2Fs:3379/yc_t5_lock_test', 'socket path'],
    ['a socket path in the query', 'mysql://root@127.0.0.1:3379/yc_t5_lock_test?socketPath=/tmp/mysql.sock', 'query string'],
    ['an empty host (a path where the host goes)', 'mysql://root@/tmp/mysql.sock/yc_t5_lock_test', 'not a URL'],
    ['any query string', 'mysql://root@127.0.0.1:3379/yc_t5_lock_test?x=1', 'query string'],
    ['a db not ending _test', 'mysql://root@127.0.0.1:3379/yc_app', DB],
    ['a db ending _test_x', 'mysql://root@127.0.0.1:3379/yc_test_x', DB],
    ['a db with upper case', 'mysql://root@127.0.0.1:3379/YC_T5_test', DB],
    ['a db with a dash', 'mysql://root@127.0.0.1:3379/yc-t5_test', DB],
    ['a db with a backtick', 'mysql://root@127.0.0.1:3379/yc%60x_test', DB],
    ['no db', 'mysql://root@127.0.0.1:3379/', DB],
    ['two path segments', 'mysql://root@127.0.0.1:3379/a_test/b_test', DB],
    ['just _test', 'mysql://root@127.0.0.1:3379/_test', DB],
  ])('%s → refused by its own check', (_label, url, reason) => {
    const r = checkTwinUrl(url);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain(reason);
    expect(r.config).toBeUndefined();
  });

  test('a scratch URL passes, and the config is exactly what the twin connects with', () => {
    expect(checkTwinUrl('mysql://root@127.0.0.1:3379/yc_t5_lock_test')).toEqual({
      ok: true, config: { host: '127.0.0.1', port: 3379, user: 'root', password: '', database: 'yc_t5_lock_test' },
    });
    expect(checkTwinUrl('mysql://u%40x:p%3Aw@localhost:13306/a1_test').config)
      .toEqual({ host: 'localhost', port: 13306, user: 'u@x', password: 'p:w', database: 'a1_test' });
  });
});

describe('vettedUrl — the vetted config as the URL a child process is handed', () => {
  test('a vetted config writes back as a URL that checkTwinUrl accepts as the same config', () => {
    for (const raw of ['mysql://root@127.0.0.1:3379/yc_t5_lock_test', 'mysql://u%40x:p%3Aw@localhost:13306/a1_test']) {
      const t = checkTwinUrl(raw);
      expect(vettedUrl(t.config)).toBe(raw);
      expect(checkTwinUrl(vettedUrl(t.config))).toEqual(t);
    }
  });

  test.each([
    ['no config (a refused verdict has none)', undefined, 'no vetted config'],
    ['port 3306', { host: '127.0.0.1', port: 3306, user: 'root', password: '', database: 'a_test' }, 'port 3306'],
    ['no port', { host: '127.0.0.1', user: 'root', password: '', database: 'a_test' }, 'does not write back'],
    ['a database not *_test', { host: '127.0.0.1', port: 3379, user: 'root', password: '', database: 'app' }, 'does not match'],
    ['a host carrying a query', { host: '127.0.0.1:3379/a_test?socketPath=/x#', port: 3379, user: 'root', password: '', database: 'a_test' }, 'does not write back'],
  ])('%s → throws, nothing handed on', (_label, config, reason) => {
    expect(() => vettedUrl(config)).toThrow(reason);
  });
});

describe('httpUrl — a stub may parse an http(s) URL, never a database URL', () => {
  test('http and https parse', () => {
    expect(httpUrl('https://api.assemblyai.com/v2/transcript').host).toBe('api.assemblyai.com');
    expect(httpUrl('http://127.0.0.1:8080/c/x/respond').pathname).toBe('/c/x/respond');
  });
  test.each(['mysql://root@127.0.0.1:3379/a_test', 'mysql://root@127.0.0.1/a_test', 'file:///etc/passwd', 'gs://bucket/x'])('%s throws', (raw) => {
    expect(() => httpUrl(raw)).toThrow(/is not http: or https:/);
  });
});

describe('tests/dbLock.mysql.test.js uses the gate before anything runs', () => {
  const src = fs.readFileSync(path.join(__dirname, 'dbLock.mysql.test.js'), 'utf8');

  test('gated at module scope on checkTwinUrl alone', () => {
    expect(src).toContain("const TWIN = checkTwinUrl(process.env.YC_T5_LOCK_MYSQL_URL);");
    expect(src).toContain('const d = TWIN.ok ? describe : describe.skip;');
    expect(src.match(/process\.env\.YC_T5_LOCK_MYSQL_URL/g)).toHaveLength(2);   // the gate and the refusal warning
    expect(src).not.toMatch(/new URL\(/);
  });

  test('every connection comes from the vetted config, and open() refuses without it', () => {
    expect(src.match(/mysql\.createConnection\(/g)).toHaveLength(1);
    expect(src).toContain("if (!TWIN.ok) throw new Error('dbLock.mysql: no vetted URL — refusing to connect');");
    expect(src).toContain('const { host, port, user, password } = TWIN.config;');
  });

  test('afterAll drops only the names this run created', () => {
    const drops = src.match(/DROP DATABASE[^\n]*/g);
    expect(drops).toEqual(['DROP DATABASE IF EXISTS \\`${name}\\``);']);
    expect(src).toContain('for (const name of created) await root.query(`DROP DATABASE IF EXISTS');
    expect(src.match(/created\.push\(name\);/g)).toHaveLength(1);
  });
});
