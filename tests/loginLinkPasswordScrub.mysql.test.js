// tests/loginLinkPasswordScrub.mysql.test.js
//
/**
 * scripts/loginLinkPasswordScrub.js on REAL MySQL: the old login-link password
 * leaves every column that holds it and nothing else changes.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_loginscrub_test npx jest tests/loginLinkPasswordScrub.mysql.test.js --runInBand
 * Self-building: it drops and rebuilds the script's tables from ref/database.sql.
 */

'use strict';

const { checkTwinUrl } = require('./helpers/twinUrl');
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
const maybe = TWIN.ok ? describe : describe.skip;
const S = require('../scripts/loginLinkPasswordScrub');
const SECRET = 'FAKE.canary$1'; // test literal only — secret-scan: allow
const LINK = `https://app.4lsg.com?user=someone&pass=${SECRET}&qp=1&case=AB12`;
const ZOOM = 'https://us02web.zoom.us/j/1?pwd=KEEPzoomKEEP';

maybe('login-link password scrub on real MySQL', () => {
  const mysql = require('mysql2/promise');
  const schema = require('./helpers/commsArchiveSchema');
  let conn, lines;
  const q = async (sql, p) => (await conn.query(sql, p))[0];
  const go = (apply) => { lines = []; return S.run(conn, { apply, log: (l) => lines.push(l) }); };
  const insert = async (table, given) => {   // every NOT NULL column without a default gets the relaxed mode's implicit one
    const cols = Object.keys(given);
    await q(`INSERT INTO \`${table}\` (${cols.map((c) => `\`${c}\``).join(',')}) VALUES (?)`, [cols.map((c) => given[c])]);
  };
  const holding = async () => {
    const out = {};
    for (const t of S.TARGETS) for (const c of t.columns) out[`${t.table}.${c}`] = Number((await q(`SELECT COUNT(*) n FROM \`${t.table}\` WHERE INSTR(\`${c}\`, ?) > 0`, [SECRET]))[0].n);
    return out;
  };

  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await q("SET SESSION sql_mode = 'IGNORE_SPACE,NO_ENGINE_SUBSTITUTION'");
    await q('SET FOREIGN_KEY_CHECKS = 0');
  });
  beforeEach(async () => {
    await schema.build(conn, S.TARGETS.map((t) => t.table));
    const json = new Set(['raw_input', 'transform_output', 'request_body', 'init_data', 'variables', 'output_data', 'resolved_config']);
    for (const t of S.TARGETS) {
      const val = (c) => (json.has(c) ? JSON.stringify({ text: `see ${LINK}`, zoom: ZOOM, n: 7 }) : `see ${LINK} and ${ZOOM}`);
      await insert(t.table, { [t.id]: 1, ...Object.fromEntries(t.columns.map((c) => [c, val(c)])), ...(t.keep ? { [t.keep]: '2026-05-01 00:00:00' } : {}) });
    }
    await insert('query_log', { id: 2, query: `WHERE password = '${SECRET.toUpperCase()}'` });   // typed with other capitals
    await insert('log', { log_id: 2, log_data: `only ${ZOOM}`, log_message: 'hello' });
  });
  afterAll(async () => { if (conn) await conn.end(); });

  test('CHECK counts and writes nothing', async () => {
    const before = await holding();
    const r = await go(false);
    expect(r).toMatchObject({ ok: true, line: expect.stringMatching(/^CHECK OK — 11 row/) });
    expect(await holding()).toEqual(before);
    expect(Object.values(before).every((n) => n >= 1)).toBe(true);
  });

  test('APPLY clears every column, keeps the rest of each value and updated_at, never prints the value; a re-run has nothing to do', async () => {
    const r = await go(true);
    expect(r).toMatchObject({ ok: true, line: expect.stringMatching(/^GO — APPLIED: 11 row/) });
    expect(Object.values(await holding()).every((n) => n === 0)).toBe(true);
    expect((await q('SELECT log_id, log_data FROM log ORDER BY log_id')).map((x) => x.log_data)).toEqual([`see ${LINK.replace(SECRET, S.MARK)} and ${ZOOM}`, `only ${ZOOM}`]);
    expect((await q('SELECT query FROM query_log WHERE id = 2'))[0].query).toBe(`WHERE password = '${S.MARK}'`);
    const [w] = await q('SELECT variables, updated_at FROM workflow_executions');
    expect(w.variables).toEqual({ text: `see ${LINK.replace(SECRET, S.MARK)}`, zoom: ZOOM, n: 7 });
    expect(new Date(w.updated_at).toISOString()).toBe('2026-05-01T00:00:00.000Z');
    expect(lines.join('\n')).not.toContain(SECRET);
    expect(await go(true)).toEqual({ ok: true, line: expect.stringMatching(/Nothing to do/) });
  });

  test('a run that dies before the log is reached can be resumed, and its error never quotes the value', async () => {
    const real = conn.query.bind(conn);
    conn.query = (sql, p) => (/^UPDATE `query_log`/.test(sql) ? Promise.reject(new Error(`boom near ${SECRET.toLowerCase()}`)) : real(sql, p));
    let r;
    try { r = await go(true); } finally { delete conn.query; }
    expect(r).toMatchObject({ ok: false, line: expect.stringMatching(/^NO-GO — boom near \[removed\]/) });
    expect((await holding())['log.log_data']).toBe(1);
    expect((await holding())['phone_event_log.body']).toBe(0);
    expect((await go(true)).ok).toBe(true);
    expect(Object.values(await holding()).every((n) => n === 0)).toBe(true);
  });

  test('two different passwords, or one too short, refuse and write nothing', async () => {
    await insert('log', { log_id: 3, log_data: 'https://app.4lsg.com?user=b&pass=ANOTHERone9', log_message: '' });
    expect(await go(true)).toMatchObject({ ok: false, line: expect.stringMatching(/found 2/) });
    await q('DELETE FROM log WHERE log_id = 3');
    await q("UPDATE log SET log_data = 'https://app.4lsg.com?user=b&pass=ab', log_message = '' WHERE log_id = 1");
    expect(await go(true)).toMatchObject({ ok: false, line: expect.stringMatching(/under 8/) });
    expect((await holding())['phone_event_log.body']).toBe(1);
  });
});
