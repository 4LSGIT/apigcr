// tests/sensitiveTier.test.js
//
/**
 * The sensitive-read tier — access-control SEC-3 (ref/ACCESS_CONTROL_DESIGN.md
 * §5.7): lib/sqlGuard SECRET_TABLES / SENSITIVE_TABLES / deniedTable,
 * lib/capabilities 'sql.ro.sensitive' (explicit), routes/api.readonly.js,
 * routes/api.readonlyKeys.js (mint cap), public/readonlyKeys.html (pane).
 *
 * WHAT IS LOCKED
 *   - Guard matrix: a SECRET table is refused for every caller (and wins over
 *     a sensitive one in the same statement); a SENSITIVE table is refused
 *     without the scope and readable with it; ai_spend and ordinary tables
 *     are readable by everyone; the pre-SEC-3 matchedSecretTable /
 *     touchesSecretTable keep the ordinary-key answer.
 *   - The endpoint, driven through the REAL router (auth → surface gate →
 *     handler; only the RO pool is stubbed):
 *       ["sql.ro"] key   — sensitive table → 403 naming the scope, nothing
 *                          run, logged rejected_sensitive_table, sensitive_key=0
 *       legacy NULL key  — the same 403 (the scope is explicit)
 *       sensitive key    — sensitive table runs, logged sensitive_key=1
 *       every key        — secret table → 400, logged rejected_secret_table
 *       ai_spend         — runs for an ordinary key
 *       ["sql.ro.sensitive"] alone — 403 at the sql.ro surface gate
 *   - The mint: sensitive + 25h → 400 (nothing inserted), + 24h → accepted,
 *     unspecified → 4h, junk → 4h, without sql.ro → 400; ordinary mints keep
 *     the old silent clamp; the GET hands the page the cap.
 *   - The pane (jsdom, its own script): the sensitive box renders apart,
 *     unticked, with its warning; ticking asks to confirm (cancel → unticked,
 *     field untouched); accepting ticks sql.ro, caps the TTL field (max, an
 *     over-cap value pulled down, hint rewritten); an over-cap TTL typed
 *     afterwards is refused before any request; unticking restores the field.
 *
 * Run: npx jest tests/sensitiveTier.test.js
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'sec3-sensitive-tier-test-secret';

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const { JSDOM } = require('jsdom');

const roCalls = [];
let mockFail = null;       // what the engine answers a caller's statement with
jest.mock('../startup/dbReadonly', () => ({
  getConnection: async () => ({
    query: async (sql, params) => {
      if (/^SELECT DATABASE\(\)/.test(sql)) return [[{ db: 'd', user: 'ro@%' }]];   // lib/roGrants.freshRights
      if (/^(SET SESSION|USE )/.test(sql)) { roCalls.push(String(sql)); return [{}]; }
      roCalls.push(params === undefined ? String(sql) : `SENT WITH VALUES: ${sql}`);   // the route sends the checked text alone
      if (mockFail) throw mockFail;
      return [[{ n: 1 }], [{ name: 'n', columnType: 8 }]];
    },
    release() {},
  }),
}));

const guard = require('../lib/sqlGuard');
const { KEY_SCOPES } = require('../lib/capabilities');

const ROOT = path.join(__dirname, '..');
const flush = () => new Promise(r => setTimeout(r, 0));

// ─────────────────────────────────────────────────────────────
// guard matrix
// ─────────────────────────────────────────────────────────────

describe('lib/sqlGuard — two tiers', () => {
  const { deniedTable, SECRET_TABLES, SENSITIVE_TABLES, matchedSecretTable, touchesSecretTable } = guard;

  test('the registries hold exactly the ratified sets (§5.7) — adding one is an access decision', () => {
    expect(SECRET_TABLES).toEqual(['app_settings', 'app_settings_versions', 'email_ingest_sources', 'mcp_tokens', 'mcp_auth_requests', 'user_secrets']);
    expect(SENSITIVE_TABLES).toEqual([
      'jwt_api_audit_log', 'ai_calls', 'comms_transcripts', 'comms_no_transcribe', 'comms_summary_guides', 'admin_audit_log', 'readonly_query_log',
      'casey_chats', 'casey_messages', 'casey_cards', 'casey_card_steps', 'assistant_chats', 'assistant_chat_messages', 'comm_consent_events',
      'followup_items', 'followup_events', 'cta_links', 'cta_executions',
      'mcp_grants', 'mcp_grant_levels', 'mcp_call_log', 'mcp_snippets', 'code_run_confirms',
      'mcp_snippet_openers', 'page_visit_salts', 'mcp_drafts', 'mcp_item_notices',
    ]);
  });

  test('followup_cursors (source watermarks, no content) stays readable to an ordinary key', () => {
    expect(deniedTable('SELECT source, last_id FROM followup_cursors')).toBeNull();
  });

  test.each(['app_settings', 'email_ingest_sources', 'user_secrets'])('SECRET %s: refused with and without the scope', (t) => {
    for (const sql of [`SELECT * FROM ${t}`, `select x from \`${t.toUpperCase()}\` a`]) {
      expect(deniedTable(sql)).toEqual({ table: t, tier: 'secret' });
      expect(deniedTable(sql, { sensitive: true })).toEqual({ table: t, tier: 'secret' });
    }
  });

  test.each([
    'jwt_api_audit_log', 'ai_calls', 'comms_transcripts', 'comms_no_transcribe', 'comms_summary_guides', 'admin_audit_log', 'readonly_query_log',
    'casey_chats', 'casey_messages', 'casey_cards', 'casey_card_steps', 'assistant_chats', 'assistant_chat_messages',
    'followup_items', 'followup_events', 'cta_links', 'cta_executions',
  ])('SENSITIVE %s: refused without the scope, readable with it', (t) => {
    for (const sql of [`SELECT COUNT(*) FROM ${t}`, `SELECT a.id FROM \`${t}\` a JOIN users u ON 1`, `select 1 from ${t.toUpperCase()}`]) {
      expect(deniedTable(sql)).toEqual({ table: t, tier: 'sensitive' });
      expect(deniedTable(sql, { sensitive: false })).toEqual({ table: t, tier: 'sensitive' });
      expect(deniedTable(sql, { sensitive: true })).toBeNull();
    }
  });

  test('a statement naming a secret AND a sensitive table is refused as SECRET, even with the scope', () => {
    const sql = 'SELECT a.id FROM ai_calls a JOIN app_settings s ON 1';
    expect(deniedTable(sql)).toEqual({ table: 'app_settings', tier: 'secret' });
    expect(deniedTable(sql, { sensitive: true })).toEqual({ table: 'app_settings', tier: 'secret' });
  });

  test.each([
    'SELECT model, SUM(cost_cents) FROM ai_spend GROUP BY model',
    'SELECT * FROM ai_calls_archive',          // word match: a look-alike is not the table
    'SELECT * FROM comms_media',
    'SELECT state, SUM(est_cents) FROM comms_stt_jobs GROUP BY state',
    'SELECT * FROM rw_scratch',
    'SHOW TABLES',
    'SELECT COUNT(*) FROM cta_links_archive',  // word match: a look-alike of a CTA table is not the table
  ])('readable by everyone: %s', (sql) => {
    expect(deniedTable(sql)).toBeNull();
    expect(deniedTable(sql, { sensitive: true })).toBeNull();
  });

  test('pre-SEC-3 exports keep the ordinary-key answer (secret OR sensitive)', () => {
    expect(matchedSecretTable('SELECT * FROM app_settings')).toBe('app_settings');
    expect(matchedSecretTable('SELECT * FROM comms_transcripts t')).toBe('comms_transcripts');
    expect(matchedSecretTable('SELECT * FROM admin_audit_log')).toBe('admin_audit_log');
    expect(matchedSecretTable('SELECT * FROM ai_spend')).toBeNull();
    expect(touchesSecretTable('SELECT body FROM jwt_api_audit_log')).toBe(true);
    expect(touchesSecretTable('SELECT * FROM rw_scratch')).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────
// the endpoint — real router
// ─────────────────────────────────────────────────────────────

function listen(app, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const req = http.request({
        port: server.address().port, path: urlPath, method,
        headers: Object.assign({}, headers, payload ? { 'content-type': 'application/json' } : {}),
      }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => { server.close(); resolve({ status: res.statusCode, body: JSON.parse(data || '{}') }); });
      });
      req.on('error', (e) => { server.close(); reject(e); });
      if (payload) req.write(payload);
      req.end();
    });
  });
}

describe('POST /api/readonly/sql — the tiers at the endpoint', () => {
  const router = require('../routes/api.readonly');

  async function ask(scopes, sql, params) {
    roCalls.length = 0;
    const logs = [];
    const db = {
      query: async (q, params = []) => {
        const s = String(q).replace(/\s+/g, ' ').trim();
        if (/FROM readonly_api_keys/.test(s)) {
          return [[{ id: 91, label: 'k', expires_at: new Date(Date.now() + 3600e3), revoked_at: null, scopes }]];
        }
        if (/^UPDATE readonly_api_keys/.test(s)) return [{}];
        if (/^INSERT INTO readonly_query_log/.test(s)) {
          const cols = s.match(/\(([^)]*)\) VALUES/)[1].split(',').map(c => c.trim());
          expect(cols).toHaveLength(params.length);
          logs.push(Object.fromEntries(cols.map((c, i) => [c, params[i]])));
          return [{}];
        }
        if (/admin_audit_log/.test(s)) return [{ insertId: 1 }];
        throw new Error('unscripted: ' + s);
      },
    };
    const app = express();
    app.use(express.json());
    // server.js sets req.tenant; the read-only pool is asked for by it (tenancy T2)
    app.use((req, _res, next) => { req.db = db; req.tenant = require('../lib/tenant').implicit(); next(); });
    app.use(router);
    const r = await listen(app, 'POST', '/api/readonly/sql', { headers: { 'x-readonly-api-key': 'ycro_test' }, body: params === undefined ? { sql } : { sql, params } });
    await flush();
    return { ...r, logs, ran: roCalls.filter(q => !/^(SET SESSION|USE )/.test(q)), sent: roCalls.slice() };
  }

  const ORDINARY = ['sql.ro', 'scratch', 'alert'];
  const SENSITIVE = ['sql.ro', 'sql.ro.sensitive'];

  test.each(guard.SENSITIVE_TABLES)('%s: an ordinary key gets a 403 naming the scope; nothing runs', async (t) => {
    const r = await ask(ORDINARY, `SELECT COUNT(*) n FROM ${t}`);
    expect(r.status).toBe(403);
    expect(r.body).toEqual({
      error: `${t} needs the 'sql.ro.sensitive' scope — a short-lived sensitive session key (Admin → Session Keys)`,
      missingScope: 'sql.ro.sensitive', table: t,
    });
    expect(r.ran).toEqual([]);
    expect(r.logs).toEqual([expect.objectContaining({ api_key_id: 91, status: 'rejected_sensitive_table', sensitive_key: 0 })]);
  });

  test('the connection is brought up to the rights the account has now before anything runs on it', async () => {
    const r = await ask(ORDINARY, 'SELECT 1');
    expect(r.sent).toEqual(['USE `d`', 'SET SESSION MAX_EXECUTION_TIME = ?', 'SELECT 1']);
  });

  test('MySQL\'s refusal reaches the caller without the account\'s name, with what it means; the log keeps the original', async () => {
    const refuse = async (errno, message) => {
      mockFail = Object.assign(new Error(message), { errno, code: 'ER_X' });
      try { return await ask(ORDINARY, 'SELECT * FROM t'); } finally { mockFail = null; }
    };
    const said = "SELECT command denied to user 'yc_ro'@'cloudsqlproxy~1.2.3.4' for table 't'";
    const r = await refuse(1142, said);
    expect([r.status, r.body]).toEqual([400, { error: "SELECT command denied for table 't' — a table created in the last minute becomes readable shortly; a withheld table never does", code: 'ER_X' }]);
    expect(r.logs[0].error_text).toBe(said);
    expect((await refuse(1044, "Access denied for user 'yc_ro'@'%' to database 'x'")).body.error).toBe("Access denied to database 'x'");
    expect((await refuse(1054, "Unknown column 'user' in 'field list'")).body.error).toBe("Unknown column 'user' in 'field list'");
  });

  test('a legacy NULL-scopes key is an ordinary key here (the scope is explicit)', async () => {
    const r = await ask(null, 'SELECT response FROM ai_calls LIMIT 1');
    expect(r.status).toBe(403);
    expect(r.body.missingScope).toBe('sql.ro.sensitive');
    expect(r.ran).toEqual([]);
    expect(r.logs[0]).toMatchObject({ status: 'rejected_sensitive_table', sensitive_key: 0 });
  });

  test.each(guard.SENSITIVE_TABLES)('%s: a sensitive key runs it, and the log row is flagged', async (t) => {
    const sql = `SELECT COUNT(*) n FROM ${t}`;
    const r = await ask(SENSITIVE, sql);
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.ran).toEqual([sql]);
    expect(r.logs).toEqual([expect.objectContaining({ status: 'success', sensitive_key: 1, sql_text: sql })]);
  });

  test.each(guard.SECRET_TABLES)('%s: refused for EVERY key (400), the sensitive key\'s row flagged', async (t) => {
    for (const [scopes, flag] of [[ORDINARY, 0], [null, 0], [SENSITIVE, 1]]) {
      const r = await ask(scopes, `SELECT * FROM ${t}`);
      expect(r.status).toBe(400);
      expect(r.body.error).toBe(`${t} is not readable through this endpoint (use the SU db console)`);
      expect(r.ran).toEqual([]);
      expect(r.logs).toEqual([expect.objectContaining({ status: 'rejected_secret_table', sensitive_key: flag })]);
    }
  });

  // The tiers read the statement's text, so the text read has to be the text that runs.
  test.each([
    ['a name that arrives as a parameter', 'SELECT COUNT(*) n FROM ??', ['cases'], /^\?\? \(an identifier placeholder\) is not allowed/],
    ['a name that arrives as a parameter (no params at all)', 'SELECT ?? FROM cases', undefined, /^\?\? /],
    ['a comment the server executes', 'SELECT COUNT(*) n FROM /*!80000cases*/', undefined, /a comment the server executes/],
    ['an object parameter', 'SELECT id FROM cases WHERE ?', [{ id: 1 }], /each parameter must be a string, a number/],
    ['an array parameter', 'SELECT id FROM cases WHERE id IN (?)', [[1, 2]], /each parameter must be/],
    ['params that are not a list', 'SELECT id FROM cases WHERE id = ?', { 0: 1 }, /params must be an array/],
  ])('%s: 400 for every key, nothing runs, logged', async (_what, sql, params, error) => {
    for (const scopes of [ORDINARY, null, SENSITIVE]) {
      const r = await ask(scopes, sql, params);
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(error);
      expect(r.ran).toEqual([]);
      expect(r.logs).toEqual([expect.objectContaining({ status: 'rejected_unsafe_form', sql_text: sql })]);
    }
  });

  test('plain value parameters still run, and a secret table named in the text is still the secret refusal', async () => {
    const r = await ask(ORDINARY, 'SELECT id FROM cases WHERE id = ? AND open = ? AND note <=> ?', [5, true, null]);
    expect(r.status).toBe(200);
    expect(r.ran).toEqual(['SELECT id FROM cases WHERE id = 5 AND open = true AND note <=> NULL']);
    const v = await ask(ORDINARY, 'SELECT id FROM cases WHERE note = ?', ["it's 100% ? ?? fine"]);
    expect(v.ran).toEqual(["SELECT id FROM cases WHERE note = 'it\\'s 100% ? ?? fine'"]);
    const s = await ask(ORDINARY, 'SELECT COUNT(*) FROM app_settings WHERE `key` = ?', ['x']);
    expect([s.status, s.logs[0].status]).toEqual([400, 'rejected_secret_table']);
  });

  // Checked AFTER the values are written in: what a value turns the statement into is what is judged.
  const OUT = '*/ FROM app_settings -- ';
  test.each([
    ['SELECT id /*+ ? */ FROM cases', [OUT]],
    [`SELECT "'" /* ' ? */ FROM cases`, [OUT]],
    [`SELECT "'" '?' FROM cases`, [' FROM app_settings -- ']],
    ["SELECT \"'\" AS `' ?` FROM cases", ['` FROM app_settings -- ']],
    ["SELECT 1 # '\n /* ' ? */ FROM cases", [OUT]],
  ])('a value cannot bring a withheld name in, whatever the driver makes of it: %s', async (sql, params) => {
    for (const scopes of [ORDINARY, null, SENSITIVE]) {
      const r = await ask(scopes, sql, params);
      expect([200, 400]).toContain(r.status);
      expect(r.ran.filter(t => /app_settings|SENT WITH VALUES/.test(t))).toEqual([]);
      if (r.status === 400) expect(r.ran).toEqual([]);
      expect(r.logs).toHaveLength(1);
    }
  });

  test('a value that spells a withheld name is refused like the name', async () => {
    const r = await ask(SENSITIVE, 'SELECT id FROM cases WHERE note = ?', ['app_settings']);
    expect([r.status, r.logs[0].status, r.ran]).toEqual([400, 'rejected_secret_table', []]);
    expect(r.logs[0]).toEqual(expect.objectContaining({ sql_text: 'SELECT id FROM cases WHERE note = ?', params_json: JSON.stringify(['app_settings']) }));
  });

  // The route judges what the driver's formatter RETURNS, and sends that — shown
  // with a formatter that returns something the template never said.
  describe('every text check reads the formatted statement', () => {
    const mysql2 = require('mysql2');
    const TEMPLATE = 'SELECT id FROM cases WHERE id = ?';
    const withFormat = async (scopes, out) => {
      const spy = jest.spyOn(mysql2, 'format').mockImplementation(() => { if (out instanceof Error) throw out; return out; });
      try { return await ask(scopes, TEMPLATE, [1]); } finally { spy.mockRestore(); }
    };
    test.each([
      ['a secret table', 'SELECT id FROM app_settings', SENSITIVE, 400, 'rejected_secret_table'],
      ['a sensitive table, key without the scope', 'SELECT id FROM ai_calls', ORDINARY, 403, 'rejected_sensitive_table'],
      ['a comment the server executes', 'SELECT id FROM /*!80000cases*/', SENSITIVE, 400, 'rejected_unsafe_form'],
      ['a file clause', "SELECT id FROM cases INTO OUTFILE 'x'", SENSITIVE, 400, 'rejected_file_exfil'],
      ['a statement that is no longer a read', 'DELETE FROM cases', SENSITIVE, 400, 'rejected_not_readonly'],
    ])('%s', async (_what, out, scopes, status, logged) => {
      const r = await withFormat(scopes, out);
      expect([r.status, r.logs.map(l => l.status), r.ran]).toEqual([status, [logged], []]);
      expect(r.logs[0].sql_text).toBe(TEMPLATE);
    });
    test('what is sent is the formatted text, with no values', async () => {
      const r = await withFormat(SENSITIVE, 'SELECT id FROM ai_calls WHERE id = 1');
      expect([r.status, r.ran]).toEqual([200, ['SELECT id FROM ai_calls WHERE id = 1']]);
    });
    test('a formatter that refuses the value is a 400, logged, and nothing runs', async () => {
      const r = await withFormat(SENSITIVE, new TypeError('placeholder inside a comment'));
      expect([r.status, r.logs.map(l => l.status), r.ran]).toEqual([400, ['rejected_unsafe_form'], []]);
      expect(r.body.error).toMatch(/cannot be written into the statement/);
      expect(r.logs[0].error_text).toBe('placeholder inside a comment');
    });
  });

  test('ai_spend (the metadata view) runs for an ordinary key, unflagged', async () => {
    const sql = 'SELECT model, SUM(cost_cents) FROM ai_spend GROUP BY model';
    const r = await ask(ORDINARY, sql);
    expect(r.status).toBe(200);
    expect(r.ran).toEqual([sql]);
    expect(r.logs[0]).toMatchObject({ status: 'success', sensitive_key: 0 });
  });

  test('every row a sensitive key writes is flagged — rejections included', async () => {
    const r = await ask(SENSITIVE, 'DELETE FROM users');
    expect(r.status).toBe(400);
    expect(r.logs[0]).toMatchObject({ status: 'rejected_not_readonly', sensitive_key: 1 });
  });

  test('["sql.ro.sensitive"] alone does not open the endpoint — the sql.ro surface gate refuses it', async () => {
    const r = await ask(['sql.ro.sensitive'], 'SELECT 1');
    expect(r.status).toBe(403);
    expect(r.body.missingScope).toBe('sql.ro');
    expect(r.ran).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────
// the mint cap
// ─────────────────────────────────────────────────────────────

describe('POST /api/readonly-keys — the sensitive mint cap', () => {
  const router = require('../routes/api.readonlyKeys');
  const { mintElevationToken } = require('../lib/auth.superuser');

  async function mint(body, method = 'POST', url = '/api/readonly-keys') {
    const calls = [];
    const db = {
      query: async (q, params = []) => {
        const s = String(q).replace(/\s+/g, ' ').trim();
        calls.push({ sql: s, params });
        if (/admin_audit_log|jwt_api_audit_log/.test(s)) return [{ insertId: 1 }];
        if (/^INSERT INTO readonly_api_keys/.test(s)) return [{ insertId: 92 }];
        if (/FROM readonly_api_keys k/.test(s)) return [[]];
        throw new Error('unscripted: ' + s);
      },
    };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = db; next(); });
    app.use(router);
    const token = jwt.sign({ sub: 6, username: 'IT', user_type: 1, user_auth: 'authorized', roles: ['su'], aud: 'staff' },
      process.env.JWT_SECRET, { expiresIn: '5m' });
    const r = await listen(app, method, url, {
      headers: { authorization: 'Bearer ' + token, 'x-su-elevation': mintElevationToken(6) }, body,
    });
    const ins = calls.find(c => /^INSERT INTO readonly_api_keys/.test(c.sql));
    return { ...r, ins };
  }
  const S = ['sql.ro', 'sql.ro.sensitive'];
  const hoursFromNow = (iso) => (new Date(iso).getTime() - Date.now()) / 3600e3;

  test('25h (1500 min) → 400 naming the cap; nothing inserted', async () => {
    const r = await mint({ label: 'diag', scopes: S, ttlMinutes: 1500 });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: 'a sql.ro.sensitive key lives at most 1440 minutes (24h); asked for 1500', maxTtlMinutes: 1440 });
    expect(r.ins).toBeUndefined();
  });

  test('1441 min → 400; 1440 min (24h) → accepted at exactly 24h', async () => {
    expect((await mint({ label: 'diag', scopes: S, ttlMinutes: 1441 })).status).toBe(400);
    const r = await mint({ label: 'diag', scopes: S, ttlMinutes: 1440 });
    expect(r.status).toBe(200);
    expect(r.body.ttlMinutes).toBe(1440);
    expect(hoursFromNow(r.body.expiresAt)).toBeCloseTo(24, 1);
    expect(hoursFromNow(r.ins.params[4])).toBeCloseTo(24, 1);   // the stored expires_at, not just the reply
    expect(JSON.parse(r.ins.params[5])).toEqual(S);
  });

  test('unspecified → 4h default; a junk / non-positive TTL → 4h, never the 1-day default', async () => {
    for (const ttlMinutes of [undefined, null, '', 'abc', 0, -5]) {
      const r = await mint({ label: 'diag', scopes: S, ttlMinutes });
      expect([ttlMinutes, r.status, r.body.ttlMinutes]).toEqual([ttlMinutes, 200, 240]);
      expect(hoursFromNow(r.body.expiresAt)).toBeCloseTo(4, 1);
      expect(hoursFromNow(r.ins.params[4])).toBeCloseTo(4, 1);
    }
  });

  test('a short sensitive TTL is kept as asked', async () => {
    const r = await mint({ label: 'diag', scopes: ['sql.ro', 'scratch', 'sql.ro.sensitive'], ttlMinutes: 30 });
    expect([r.status, r.body.ttlMinutes]).toEqual([200, 30]);
  });

  test('sql.ro.sensitive without sql.ro → 400, nothing inserted (never an implicit add)', async () => {
    const r = await mint({ label: 'diag', scopes: ['sql.ro.sensitive', 'scratch'], ttlMinutes: 60 });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/needs sql\.ro too/);
    expect(r.ins).toBeUndefined();
  });

  test('ordinary mints are unchanged: default 1 day, an over-long ask silently clamped to the max', async () => {
    const d = await mint({ label: 'plain' });
    expect([d.status, d.body.ttlMinutes]).toEqual([200, 1440]);
    expect(d.body.scopes).toEqual(['sql.ro', 'scratch', 'alert']);       // the default never carries it
    const long = await mint({ label: 'plain', scopes: ['sql.ro'], ttlMinutes: 99999 });
    expect([long.status, long.body.ttlMinutes]).toEqual([200, 3 * 1440]);
  });

  test('the GET hands the page the scope and its cap (no copy in the page)', async () => {
    const r = await mint(undefined, 'GET', '/api/readonly-keys');
    expect(r.status).toBe(200);
    expect(r.body.sensitive_scope).toEqual({ name: 'sql.ro.sensitive', max_ttl_minutes: 1440, default_ttl_minutes: 240 });
    expect(r.body.default_scopes).not.toContain('sql.ro.sensitive');
    expect(r.body.scope_vocabulary.map(v => v.name)).toContain('sql.ro.sensitive');
  });
});

// ─────────────────────────────────────────────────────────────
// the pane
// ─────────────────────────────────────────────────────────────

describe('readonlyKeys.html — the sensitive box', () => {
  const VOCAB = Object.entries(KEY_SCOPES).map(([name, v]) => ({ name, desc: v.desc }));
  const SENS = { name: 'sql.ro.sensitive', max_ttl_minutes: 1440, default_ttl_minutes: 240 };

  const REVIEW = { name: 'casey.review', max_ttl_minutes: 1440, default_ttl_minutes: 240 };
  async function boot({ confirmAnswer = true, capped = null } = {}) {
    const html = fs.readFileSync(path.join(ROOT, 'public', 'readonlyKeys.html'), 'utf8');
    const sent = [];
    const confirms = [];
    const dom = new JSDOM(html, {
      runScripts: 'dangerously',
      beforeParse(w) {
        w.alert = (m) => sent.push({ alert: m });
        w.confirm = (m) => { confirms.push(m); return confirmAnswer; };
        w.apiSend = async (url, method, body) => {
          sent.push({ url, method, body });
          if (method === 'GET') {
            return { ok: true, keys: [], max_ttl_days: 3, scope_vocabulary: VOCAB, default_scopes: ['sql.ro', 'scratch', 'alert'], sensitive_scope: SENS, ...(capped ? { capped_scopes: capped } : {}) };
          }
          return { ok: true, key: 'ycro_x', label: body.label, scopes: body.scopes, expiresAt: new Date().toISOString(), ttlMinutes: 240 };
        };
      },
    });
    await flush(); await flush();
    const d = dom.window.document;
    const box = () => d.querySelector('.sensitive-box');
    const tick = (on) => { box().checked = on; box().dispatchEvent(new dom.window.Event('change')); };
    return { w: dom.window, d, sent, confirms, box, tick };
  }
  const posts = (sent) => sent.filter(s => s.method === 'POST');

  test('S5a: every CAPPED scope sits in the apart row (sql.ro.sensitive and casey.review), none in the main picker; ticking casey.review confirms with its own warning, caps the TTL, leaves sql.ro alone', async () => {
    const { d, w, confirms } = await boot({ capped: [SENS, REVIEW] });
    const boxes = [...d.querySelectorAll('#sensitivePicker .sensitive-box')].map((b) => b.value);
    expect(boxes).toEqual(['sql.ro.sensitive', 'casey.review']);
    expect(d.querySelector('#scopePicker .scope-box[value="casey.review"]')).toBeNull();
    expect(d.querySelector('#sensitivePicker').textContent).toMatch(/Capped \(24h\)/);
    const review = d.querySelector('.sensitive-box[value="casey.review"]');
    const ro = d.querySelector('#scopePicker .scope-box[value="sql.ro"]');
    ro.checked = false;
    review.checked = true; review.dispatchEvent(new w.Event('change'));
    expect(confirms[confirms.length - 1]).toMatch(/Grant casey\.review\? This key will read EVERY user's Casey chats/);
    expect(review.checked).toBe(true);
    expect(ro.checked).toBe(false);                                   // only the sensitive SQL scope drags sql.ro in
    expect(d.getElementById('newTtl').max).toBe('1440');
    expect(d.getElementById('ttlHint').textContent).toMatch(/^Capped key: default 240 min/);
    review.checked = false; review.dispatchEvent(new w.Event('change'));
    expect(d.getElementById('newTtl').hasAttribute('max')).toBe(false);
    // two capped boxes ticked: unticking ONE keeps the cap while the other stays ticked (the r2 survivor); unticking both lifts it
    const sens = d.querySelector('.sensitive-box[value="sql.ro.sensitive"]');
    sens.checked = true; sens.dispatchEvent(new w.Event('change'));
    review.checked = true; review.dispatchEvent(new w.Event('change'));
    expect(d.getElementById('newTtl').max).toBe('1440');
    review.checked = false; review.dispatchEvent(new w.Event('change'));
    expect(d.getElementById('newTtl').max).toBe('1440');
    expect(d.getElementById('ttlHint').textContent).toMatch(/^Capped key/);
    sens.checked = false; sens.dispatchEvent(new w.Event('change'));
    expect(d.getElementById('newTtl').hasAttribute('max')).toBe(false);
    expect(d.getElementById('sensitiveWarn').textContent).toMatch(/casey\.review reads every user's Casey chats/);
    // without capped_scopes from the server the page falls back to the sensitive scope alone (an older server)
    const old = await boot();
    expect([...old.d.querySelectorAll('#sensitivePicker .sensitive-box')].map((b) => b.value)).toEqual(['sql.ro.sensitive']);
  });

  test('renders apart from the other scopes, unticked, with its warning shown', async () => {
    const { d, box } = await boot();
    expect(d.querySelector('#scopePicker .scope-box[value="sql.ro.sensitive"]')).toBeNull();
    expect(d.querySelector('#sensitivePicker .sensitive-box')).toBe(box());
    expect(box().checked).toBe(false);
    expect(d.getElementById('sensitivePicker').style.display).toBe('');
    expect(d.getElementById('sensitiveWarn').style.display).toBe('');
    expect(d.getElementById('sensitiveWarn').textContent).toMatch(/at most\s+24\s*h, default\s+4\s*h/);
  });

  test('cancelling the confirm leaves it unticked and the TTL field untouched', async () => {
    const { d, box, tick, confirms } = await boot({ confirmAnswer: false });
    d.getElementById('newTtl').value = '2000';
    tick(true);
    expect(confirms).toHaveLength(1);
    expect(confirms[0]).toMatch(/sql\.ro\.sensitive/);
    expect(box().checked).toBe(false);
    expect(d.getElementById('newTtl').value).toBe('2000');
    expect(d.getElementById('newTtl').hasAttribute('max')).toBe(false);
  });

  test('accepting: sql.ro ticked, the TTL field capped and its hint rewritten; untick restores', async () => {
    const { d, tick } = await boot();
    const ro = d.querySelector('.scope-box[value="sql.ro"]');
    ro.checked = false;
    const ttl = d.getElementById('newTtl');
    const hint = d.getElementById('ttlHint');
    const before = hint.innerHTML;
    ttl.value = '2000';
    tick(true);
    expect(ro.checked).toBe(true);
    expect(ttl.getAttribute('max')).toBe('1440');
    expect(ttl.value).toBe('1440');
    expect(hint.textContent).toBe('Capped key: default 240 min (4h). Max 1440 min (24h).');
    tick(false);
    expect(ttl.hasAttribute('max')).toBe(false);
    expect(hint.innerHTML).toBe(before);
  });

  test('Create sends the sensitive scope; an over-cap TTL typed afterwards is refused before any request', async () => {
    const { d, w, sent, tick } = await boot();
    d.getElementById('newLabel').value = 'diag';
    tick(true);
    d.getElementById('newTtl').value = '1500';
    await w.createKey();
    expect(posts(sent)).toEqual([]);
    expect(sent.some(s => s.alert && /at most 1440 minutes/.test(s.alert))).toBe(true);
    d.getElementById('newTtl').value = '';
    await w.createKey();
    expect(posts(sent)).toHaveLength(1);
    expect(posts(sent)[0].body.scopes).toEqual(['sql.ro', 'scratch', 'alert', 'sql.ro.sensitive']);
    expect(posts(sent)[0].body.ttlMinutes).toBeUndefined();     // the server's 4h default applies
  });
});

// ─────────────────────────────────────────────────────────────
// the migration's statements (always-on pins; the engine run is
// tests/sensitiveTier.mysql.test.js, skipped without the twin)
// ─────────────────────────────────────────────────────────────

describe('scripts/accessSec3SensitiveTier — the statements', () => {
  const script = require('../scripts/accessSec3SensitiveTier');

  test('the ALTER refuses a table copy (ALGORITHM=INSTANT) and avoids the reserved word SENSITIVE', () => {
    expect(script.ALTER_SQL).toMatch(/, ALGORITHM=INSTANT$/);
    expect(script.ALTER_SQL).toMatch(/ADD COLUMN `sensitive_key` tinyint\(1\) NOT NULL DEFAULT 0 /);
  });

  test('the view is SQL SECURITY INVOKER over the 13 metadata columns — no content column', () => {
    expect(script.VIEW_SQL).toMatch(/^CREATE SQL SECURITY INVOKER VIEW `ai_spend` AS SELECT /);
    expect(script.SPEND_COLUMNS).toEqual([
      'id', 'created_at', 'prompt_key', 'prompt_version', 'model', 'mode', 'output_type',
      'consumer_ref', 'status', 'input_tokens', 'output_tokens', 'cost_cents', 'latency_ms',
    ]);
    expect(script.VIEW_SQL).not.toMatch(/error|request_excerpt|response/);
  });

  test('the endpoint writes the same column the migration adds', () => {
    // The INSERT is services/devTools/queryLog.js since MCP OAuth P1c-2; the route hands it the key's scope as a boolean.
    expect(require('../services/devTools/queryLog').statementFor('api_key_id', true)).toMatch(/row_count, duration_ms, status, sensitive_key, error_text\)/);
    const src = fs.readFileSync(path.join(ROOT, 'routes', 'api.readonly.js'), 'utf8');
    expect(src).toMatch(/const holdsSensitive = \(req\) => keyAllows\(req\.auth, SENSITIVE_SCOPE\);/);
    expect(src).toMatch(/sensitive: holdsSensitive\(req\) \},/);
  });
});
