// tests/codeBoxSnippetOpeners.test.js
//
// Snippet box S4 — the people an owner names to open, read and run the code
// the owner's AI connections file (ref/MCP_OAUTH_DESIGN.md §13.6): the REAL
// routes/api.codeBox.js behind the real staff gate, over the real
// services/mcpSnippets.js and lib/snippetReview.js, on a stub pool that
// answers the statements they send (an unscripted one throws) and models a
// transaction (begin / commit / rollback). The model call is the one thing
// replaced: services/aiService.converse is a jest.fn.
//   - a named person OPENS and READS (mine: false, the owner's name and
//     nothing else of the owner, may_run by the server) and may ask for
//     Casey's read; never discards;
//   - whoever is NOT named gets the byte-identical answers a stranger got
//     before S4: the one 404 on read / review / discard; on a run the sealed
//     refusal, the same bytes for an id that does not exist;
//   - a named person's RUN: every condition, each read at that moment — named,
//     active staff, the OWNER a superuser, runnable, the hash; Casey's read
//     asks of them exactly what it asks of the owner (the tick, by their own
//     review_ack), and the alert for a flagged run says who ticked; the run's
//     row names the owner;
//   - the list's two routes: who may read and replace it, the body's shape,
//     the step-up, the audit row, what a failed save leaves behind;
//   - closed to a sealed run, to Casey and to a connection's api_get;
//   - the migration file holds the script's own statement.
// The SQL predicates (who is active staff, the replace as one transaction on
// an engine, the missing table) are tests/codeBoxSnippetOpeners.mysql.test.js —
// this stub only models them. Hosts are example.test; every name is made up.

'use strict';

process.env.JWT_SECRET = 'code-box-snippet-openers-test-secret';
process.env.JWT_VERSION = '1';

jest.mock('../services/aiService', () => ({ ...jest.requireActual('../services/aiService'), converse: jest.fn() }));

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

const ai = require('../services/aiService');
const alerting = require('../lib/alerting');
const router = require('../routes/api.codeBox');
const { REVIEW_ACK_NEEDED } = router;
const S = require('../services/mcpSnippets');
const rules = require('../lib/codeRunRules');
const { RUN_LIFETIME_MIN } = require('../lib/codeRunGate');
const { mintElevationToken } = require('../lib/auth.superuser');

const sha = (s) => crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
const CODE = 'const c = await apiSend("/api/cases/5");\r\nreturn c.status;  ';
const NOT_FOUND = { status: 404, body: { status: 'error', message: 'Snippet not found' } };
const SEALED_REFUSED = { status: 403, body: { status: 'error', message: 'Sealed runs are not open to your account.' } };
const T0 = Date.parse('2026-12-27T12:00:00Z');
const REVIEW = (over = {}) => ({ verdict: 'ok', summary: 'Reads case 5 and returns its status.', calls: [{ method: 'GET', path: '/api/cases/5', what: 'reads the case' }], concerns: [], ...over });
const stored = (verdict, over = {}) => ({ review_status: verdict, review_json: JSON.stringify(REVIEW({ verdict, concerns: verdict === 'ok' ? [] : ['c'] })), review_model: 'm',
  review_started_at: new Date(T0 - 5000), reviewed_at: new Date(T0 - 1000), ...over });
const answer = (obj) => ({ ok: true, content: [{ type: 'text', text: JSON.stringify(obj) }], stop_reason: 'end_turn', cost_cents: 1, callId: 3 });

// 6 owns snippet 5 and is a superuser; 9 owns snippet 6 and is not. 6 named 7 (plain staff) and 8 (a superuser); 9 named 7.
const OWNER = 6; const NAMED = 7; const NAMED_SU = 8; const PLAIN_OWNER = 9; const STRANGER = 10; const DISABLED = 11; const NOT_STAFF = 12;
const USERS = () => ({
  [OWNER]: { user_auth: 'authorized', roles: 'staff,su', user_type: 1, user_name: 'Olive Owner' },
  [NAMED]: { user_auth: 'authorized', roles: 'staff', user_type: 1, user_name: 'Nat Named' },
  [NAMED_SU]: { user_auth: 'authorized', roles: 'su', user_type: 1, user_name: 'Sam Super' },
  [PLAIN_OWNER]: { user_auth: 'authorized', roles: 'staff', user_type: 1, user_name: 'Pat Plain' },
  [STRANGER]: { user_auth: 'authorized', roles: 'staff', user_type: 1, user_name: 'Abe Other' },
  [DISABLED]: { user_auth: 'disabled', roles: 'staff', user_type: 1, user_name: 'Dee Disabled' },
  [NOT_STAFF]: { user_auth: 'authorized', roles: 'staff', user_type: 0, user_name: 'Zed Zero' },
});
const READ = 'SELECT id, user_id, grant_id, client_name, title, purpose, code, code_sha256, OCTET_LENGTH(code) AS bytes, replaces_id, created_at, withdrawn_at FROM mcp_snippets WHERE id = ?';
const ACTIVE = "u.user_auth LIKE 'authorized%' AND (u.user_type NOT IN (0, 2))";
const CLAIM_SQL = "UPDATE mcp_snippets SET review_status = 'pending', review_started_at = UTC_TIMESTAMP() WHERE id = ? AND user_id = ? AND (review_status IS NULL "
  + "OR (review_status = 'failed' AND (review_started_at IS NULL OR review_started_at <= UTC_TIMESTAMP() - INTERVAL 900 SECOND)) "
  + "OR (review_status = 'pending' AND (review_started_at IS NULL OR review_started_at < UTC_TIMESTAMP() - INTERVAL 120 SECOND)))";
const STORE_SQL = "UPDATE mcp_snippets SET review_status = ?, review_json = ?, review_model = ?, reviewed_at = UTC_TIMESTAMP() WHERE id = ? AND user_id = ? AND review_status = 'pending'";

/**
 * A pool holding snippets (with their review columns), grants, users, settings and the named people, that
 * answers only the statements it knows. `review`: the casey_snippet_review row (null = no row = on).
 */
function makeDb({ users = USERS(), openers = [[OWNER, NAMED], [OWNER, NAMED_SU], [PLAIN_OWNER, NAMED]], review = null, snippetsOn = '1', over = {}, openersTable = true, columns = true, corrupt = false } = {}) {
  const base = { review_status: null, review_json: null, review_model: null, review_started_at: null, reviewed_at: null };
  const rows = [
    { id: 5, user_id: OWNER, grant_id: 11, client_name: 'Example AI', title: 'Close the Smith file', purpose: 'p', code: CODE, code_sha256: sha(CODE), replaces_id: null, created_at: new Date('2026-12-26T15:04:05Z'), withdrawn_at: null, ...base, ...over },
    { id: 6, user_id: PLAIN_OWNER, grant_id: 12, client_name: 'Other AI', title: 'Theirs', purpose: 'p', code: 'return 9;', code_sha256: sha('return 9;'), replaces_id: null, created_at: new Date('2026-12-26T16:00:00Z'), withdrawn_at: null, ...base, ...stored('ok') },
  ];
  const grants = { 11: { id: 11, user_id: OWNER, revoked_at: null, jwt_version: 1, user_auth: 'authorized', has_key: 1 }, 12: { id: 12, user_id: PLAIN_OWNER, revoked_at: null, jwt_version: 1, user_auth: 'authorized', has_key: 1 } };
  const db = { rows, grants, users, openers: openers.map((o) => o.slice()), audits: [], seen: [], tx: [], claims: [], now: T0,
    settings: { mcp_snippets_enabled: snippetsOn, casey_snippet_review: review } };
  const active = (id) => !!users[id] && String(users[id].user_auth).startsWith('authorized') && users[id].user_type !== 0;
  const named = (list) => list.map((id) => ({ user: id, user_name: users[id].user_name })).sort((a, b) => (a.user_name < b.user_name ? -1 : a.user_name > b.user_name ? 1 : a.user - b.user));
  const noOpeners = () => Object.assign(new Error("Table 'x.mcp_snippet_openers' doesn't exist"), { code: 'ER_NO_SUCH_TABLE', sqlMessage: "Table 'x.mcp_snippet_openers' doesn't exist" });
  const noColumn = () => Object.assign(new Error("Unknown column 'review_status' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR', sqlMessage: "Unknown column 'review_status' in 'field list'" });
  const shown = (r) => ({ id: r.id, user_id: r.user_id, grant_id: r.grant_id, client_name: r.client_name, title: r.title, purpose: r.purpose, code: r.code,
    code_sha256: corrupt ? sha('other') : r.code_sha256, bytes: Buffer.byteLength(r.code, 'utf8'), replaces_id: r.replaces_id, created_at: r.created_at, withdrawn_at: r.withdrawn_at });
  const mine = (p) => rows.find((x) => x.id === p[0] && x.user_id === p[1]);
  const numbers = (params) => { for (const p of params) if (typeof p !== 'number') throw new Error('a non-number reached an id comparison: ' + JSON.stringify(params)); };
  db.query = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/INSERT INTO jwt_api_audit_log/.test(s)) return [{ affectedRows: 1 }];
    db.seen.push(s);
    if (s === 'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1') {
      if (!(params[0] in db.settings)) throw new Error('unexpected setting ' + params[0]);
      const v = db.settings[params[0]];
      return [v === null ? [] : [{ value: v }]];
    }
    if (s === 'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)') return [[]];                       // Casey's cap: the code default
    if (/^SELECT COALESCE\(SUM\(cost_cents\), 0\) AS c FROM ai_calls /.test(s)) return [[{ c: 0 }]];
    if (s === 'SELECT user_auth, roles, user_type FROM users WHERE user = ? LIMIT 1') { numbers(params); const u = users[params[0]]; return [u ? [{ user_auth: u.user_auth, roles: u.roles }] : []]; }
    if (s === 'SELECT user_name FROM users WHERE user = ? LIMIT 1') { numbers(params); const u = users[params[0]]; return [u ? [{ user_name: u.user_name }] : []]; }
    if (/mcp_snippet_openers/.test(s) && !openersTable) throw noOpeners();
    if (/review_|reviewed_at/.test(s) && !columns) throw noColumn();
    if (s === READ + ' AND user_id = ? LIMIT 1') { numbers(params); const r = mine(params); return [r ? [shown(r)] : []]; }
    if (s === READ + ' LIMIT 1') { numbers(params); const r = rows.find((x) => x.id === params[0]); return [r ? [shown(r)] : []]; }
    // AI user B2: on the way to "is the caller named", the filing grant is read whole to learn for whom the row opens
    // (services/mcpSnippets openOwnerOf). Every grant here is a person's own: no approver, a person's kind.
    if (s === 'SELECT g.*, u.user_auth, u.user_type FROM users u LEFT JOIN mcp_grants g ON g.id = ? AND g.user_id = u.user WHERE u.user = ? LIMIT 1') {
      const x = grants[params[0]];
      return [[x && x.user_id === params[1] ? { ...x, user_type: 1 } : { id: null, user_auth: 'authorized', user_type: 1 }]];   // every user of this file is a person; no grant of theirs: the grant's columns are NULL
    }
    if (s === `SELECT 1 AS named FROM mcp_snippet_openers o JOIN users u ON u.user = o.opener_user_id JOIN users ow ON ow.user = o.owner_user_id WHERE o.owner_user_id = ? AND o.opener_user_id = ? AND ${ACTIVE} AND (ow.user_type NOT IN (0, 2)) LIMIT 1`) {
      numbers(params);
      return [db.openers.some((o) => o[0] === params[0] && o[1] === params[1]) && active(params[1]) ? [{ named: 1 }] : []];
    }
    if (s === `SELECT u.user, u.user_name FROM mcp_snippet_openers o JOIN users u ON u.user = o.opener_user_id WHERE o.owner_user_id = ? AND ${ACTIVE} ORDER BY u.user_name, u.user`) {
      numbers(params);
      return [named(db.openers.filter((o) => o[0] === params[0] && active(o[1])).map((o) => o[1]))];
    }
    if (s === `SELECT u.user, u.user_name FROM users u WHERE ${ACTIVE} AND u.user <> ? ORDER BY u.user_name, u.user`) {
      numbers(params);
      return [named(Object.keys(users).map(Number).filter((id) => active(id) && id !== params[0]))];
    }
    if (/^SELECT g\.id, g\.user_id, g\.revoked_at, g\.jwt_version, u\.user_auth, EXISTS \(.*\) AS has_key FROM mcp_grants g LEFT JOIN users u ON u\.user = g\.user_id WHERE g\.id = \? LIMIT 1$/.test(s)) return [grants[params[0]] ? [grants[params[0]]] : []];
    if (s === 'SELECT id, replaces_id FROM mcp_snippets WHERE user_id = ?') return [rows.filter((x) => x.user_id === params[0]).map((x) => ({ id: x.id, replaces_id: x.replaces_id }))];
    if (s === 'SELECT MAX(id) AS id FROM mcp_snippets WHERE replaces_id = ? AND user_id = ? AND withdrawn_at IS NULL') return [[{ id: null }]];
    if (s === 'SELECT review_status, review_json, review_model, review_started_at, reviewed_at FROM mcp_snippets WHERE id = ? AND user_id = ? LIMIT 1') {
      numbers(params);
      const r = mine(params);
      return [r ? [{ review_status: r.review_status, review_json: r.review_json, review_model: r.review_model, review_started_at: r.review_started_at, reviewed_at: r.reviewed_at }] : []];
    }
    if (s === 'SELECT COUNT(*) AS n FROM mcp_snippets WHERE user_id = ? AND review_started_at > UTC_TIMESTAMP() - INTERVAL 1 HOUR') {
      db.claims.push(['count', params[0]]);
      return [[{ n: rows.filter((x) => x.user_id === params[0] && x.review_started_at && x.review_started_at.getTime() > db.now - 3600000).length }]];
    }
    if (s === CLAIM_SQL) {
      db.claims.push(['claim', ...params]);
      const r = mine(params);
      const can = !!r && r.review_status == null;
      if (can) { r.review_status = 'pending'; r.review_started_at = new Date(db.now); }
      return [{ affectedRows: can ? 1 : 0 }];
    }
    if (s === STORE_SQL) {
      db.claims.push(['store', params[3], params[4]]);
      const r = rows.find((x) => x.id === params[3] && x.user_id === params[4] && x.review_status === 'pending');
      if (r) { r.review_status = params[0]; r.review_json = params[1]; r.review_model = params[2]; r.reviewed_at = new Date(db.now); }
      return [{ affectedRows: r ? 1 : 0 }];
    }
    if (/INSERT INTO admin_audit_log/.test(s)) {
      const [tool, user_id, username, route, method, status, , , , , details] = params;
      db.audits.push({ tool, user_id, username, route, method, status, details: JSON.parse(details) });
      return [{ insertId: 40 + db.audits.length }];
    }
    throw new Error('unscripted query: ' + s);
  };
  // lib/withTransaction.js: one connection, begin → the callback's statements → commit, or rollback.
  db.getConnection = async () => {
    let before = null;
    return {
      beginTransaction: async () => { before = db.openers.map((o) => o.slice()); db.tx.push('begin'); },
      commit: async () => { db.tx.push('commit'); },
      rollback: async () => { if (before) db.openers = before; db.tx.push('rollback'); },
      release: () => { db.tx.push('release'); },
      destroy: () => {},
      query: async (sql, params = []) => {
        const s = String(sql).replace(/\s+/g, ' ').trim();
        db.seen.push(s);
        if (!openersTable) throw noOpeners();
        if (s === 'SELECT opener_user_id FROM mcp_snippet_openers WHERE owner_user_id = ? ORDER BY opener_user_id FOR UPDATE') {
          numbers(params);
          return [db.openers.filter((o) => o[0] === params[0]).map((o) => ({ opener_user_id: o[1] })).sort((a, b) => a.opener_user_id - b.opener_user_id)];
        }
        if (s === 'DELETE FROM mcp_snippet_openers WHERE owner_user_id = ?') {
          numbers(params);
          const n = db.openers.length;
          db.openers = db.openers.filter((o) => o[0] !== params[0]);
          return [{ affectedRows: n - db.openers.length }];
        }
        if (s === `INSERT INTO mcp_snippet_openers (owner_user_id, opener_user_id, added_at) SELECT ?, u.user, UTC_TIMESTAMP() FROM users u WHERE u.user IN (?) AND ${ACTIVE}`) {
          if (typeof params[0] !== 'number' || !Array.isArray(params[1])) throw new Error('unexpected parameters: ' + JSON.stringify(params));
          numbers(params[1]);
          const add = params[1].filter(active);
          for (const id of add) db.openers.push([params[0], id]);
          return [{ affectedRows: add.length }];
        }
        throw new Error('unscripted statement in the transaction: ' + s);
      },
    };
  };
  return db;
}

function token({ sub = OWNER, username = 'user' + sub, extra = {} } = {}) {
  return jwt.sign({ sub, username, user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff', ver: 1, ...extra }, process.env.JWT_SECRET, { expiresIn: '1h' });
}
const as = (sub) => token({ sub });
const elevated = (sub) => ({ 'X-SU-Elevation': mintElevationToken(sub) });

async function call(db, method, url, body, tok = token(), extraHeaders = {}) {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(router);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const payload = body === undefined ? null : JSON.stringify(body);
    return await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: url,
        headers: { ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }), ...(tok ? { Authorization: 'Bearer ' + tok } : {}), ...extraHeaders } }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => { let b = null; try { b = data ? JSON.parse(data) : null; } catch (_) { b = data; } resolve({ status: res.statusCode, body: b, cache: res.headers['cache-control'] }); });
      });
      req.setTimeout(10000, () => req.destroy(new Error('no answer in 10 s')));   // bounded
      req.on('error', reject);
      req.end(payload === null ? undefined : payload);
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
}
const plain = ({ status, body }) => ({ status, body });
const get = async (db, id, who) => plain(await call(db, 'GET', '/api/code-box/snippets/' + id, undefined, as(who)));
const ask = async (db, id, who) => plain(await call(db, 'POST', '/api/code-box/snippets/' + id + '/review', {}, as(who)));
const withdraw = async (db, id, who) => plain(await call(db, 'POST', '/api/code-box/snippets/' + id + '/withdraw', {}, as(who)));
const run = async (db, body, who) => plain(await call(db, 'POST', '/api/code-box/runs', body, as(who)));
const list = (db, who) => call(db, 'GET', '/api/code-box/snippet-openers', undefined, as(who));
const save = (db, body, who = OWNER, headers = elevated(who)) => call(db, 'PUT', '/api/code-box/snippet-openers', body, as(who), headers);
const sealed = (over = {}) => ({ snippet_id: 5, mode: 'sealed', ...over });
const settle = () => new Promise((r) => setTimeout(r, 20));   // a fire-and-forget alert has been handed over

let errSpy; let alertSpy;
beforeEach(() => {
  ai.converse.mockReset();
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  alertSpy = jest.spyOn(alerting, 'alert').mockResolvedValue(undefined);
});
afterEach(() => { errSpy.mockRestore(); alertSpy.mockRestore(); });

describe('GET /api/code-box/snippets/:id — a person the owner named', () => {
  test('opens and reads it: the same snippet, mine false, the owner\'s NAME and nothing else of the owner, and may_run by the server', async () => {
    const db = makeDb({ over: stored('ok') });
    const owner = await get(db, 5, OWNER);
    const r = await get(db, 5, NAMED);
    expect(r.status).toBe(200);
    expect(r.body.snippet).toEqual({ ...owner.body.snippet, mine: false, owner_name: 'Olive Owner', may_run: true });
    expect([owner.body.snippet.mine, owner.body.snippet.may_run, 'owner_name' in owner.body.snippet]).toEqual([true, true, false]);
    expect(Object.keys(r.body.snippet).sort()).toEqual(['bytes', 'client_name', 'code', 'created_at', 'id', 'may_run', 'mine', 'newer_id', 'owner_name', 'purpose', 'reason', 'runnable', 'sha256', 'title', 'version', 'withdrawn']);
    expect(r.body.snippet.code).toBe(CODE);
    expect([r.body.review_enabled, r.body.review.status]).toEqual([true, 'ok']);          // Casey's read, as the owner sees it
    expect(JSON.stringify(r.body)).not.toMatch(/user_id|user_auth|roles|staff,su|"6"|grant/);
    // a superuser the owner named is served the same way
    expect((await get(db, 5, NAMED_SU)).body.snippet).toEqual(r.body.snippet);
  });

  test('may_run is asked NOW: false when the OWNER is not a superuser, is disabled, or the snippet cannot run — though the named person still reads it', async () => {
    const of = async (db, id = 5, who = NAMED) => { const s = (await get(db, id, who)).body.snippet; return [s.mine, s.runnable, s.may_run, s.code.length > 0]; };
    expect(await of(makeDb())).toEqual([false, true, true, true]);
    const users = USERS(); users[OWNER].roles = 'staff';
    expect(await of(makeDb({ users }))).toEqual([false, true, false, true]);
    expect(await of(makeDb({ users }), 5, NAMED_SU)).toEqual([false, true, false, true]);   // the caller's own role is not the question
    expect(await of(makeDb(), 6)).toEqual([false, true, false, true]);                      // snippet 6: its owner never was one
    expect(await of(makeDb({ over: { withdrawn_at: new Date(T0) } }))).toEqual([false, false, false, true]);
    const gone = USERS(); gone[OWNER].user_auth = 'disabled';
    expect((await get(makeDb({ users: gone }), 5, NAMED)).body.snippet.may_run).toBe(false);
  });

  test('NOT named: the byte-identical 404 a stranger got before — never named, taken off the list, named by another owner only, disabled, not staff, no table', async () => {
    const answers = [];
    const push = async (what, db, id, who) => answers.push([what, JSON.stringify(await get(db, id, who))]);
    await push('a stranger', makeDb(), 5, STRANGER);
    await push('a missing id', makeDb(), 999, NAMED);
    await push('taken off the list', makeDb({ openers: [[OWNER, NAMED_SU]] }), 5, NAMED);
    await push('named by ANOTHER owner only', makeDb({ openers: [[PLAIN_OWNER, NAMED]] }), 5, NAMED);
    await push('the pair the other way round', makeDb({ openers: [[NAMED, OWNER]] }), 5, NAMED);
    const off = USERS(); off[NAMED].user_auth = 'disabled';
    await push('named, and disabled since', makeDb({ users: off }), 5, NAMED);
    const zero = USERS(); zero[NAMED].user_type = 0;
    await push('named, and not staff', makeDb({ users: zero }), 5, NAMED);
    await push('the table not there', makeDb({ openersTable: false }), 5, NAMED);
    await push('the snippets switch off', makeDb({ snippetsOn: '0' }), 5, NAMED);
    for (const a of answers) expect(a).toEqual([a[0], JSON.stringify(NOT_FOUND)]);
    // with no table the owner's own read is untouched
    expect((await get(makeDb({ openersTable: false }), 5, OWNER)).status).toBe(200);
  });

  test('the handler refuses View-as and a connection\'s token for a named person too, before any row is read', async () => {
    const layer = router.stack.find((l) => l.route && l.route.path === '/api/code-box/snippets/:id' && l.route.methods.get);
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    const go = async (auth) => {
      const db = makeDb(); const out = { status: 200, body: null };
      await handler({ params: { id: '5' }, body: {}, auth: { userId: NAMED, username: 'nat', ...auth }, db, headers: {}, socket: {} }, { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; }, set() {} });
      return [out, db.seen];
    };
    expect((await go({}))[0].status).toBe(200);
    for (const auth of [{ viewAs: true }, { impersonator: { userId: 1, username: 'x' } }, { mcpGrant: { id: 11 } }, { userId: [NAMED] }, { userId: '7 OR 1=1' }]) {
      expect(await go(auth)).toEqual([NOT_FOUND, []]);
    }
  });
});

describe('Casey\'s read and Discard, for a named person', () => {
  test('a named person\'s view may start Casey\'s read: the claim, the store and the hourly count all name the OWNER', async () => {
    const db = makeDb();
    ai.converse.mockResolvedValue(answer(REVIEW()));
    const r = await ask(db, 5, NAMED);
    expect([r.status, r.body.status, r.body.review.status]).toEqual([200, 'success', 'ok']);
    expect(db.claims).toEqual([['count', OWNER], ['claim', 5, OWNER], ['store', 5, OWNER]]);
    expect(ai.converse).toHaveBeenCalledTimes(1);
    // …and whoever is not named gets the one 404, with nothing claimed or asked
    const other = makeDb();
    expect(await ask(other, 5, STRANGER)).toEqual(NOT_FOUND);
    expect(await ask(makeDb({ openers: [] }), 5, NAMED)).toEqual(NOT_FOUND);
    expect(other.claims).toEqual([]);
    expect(ai.converse).toHaveBeenCalledTimes(1);
  });

  test('Discard stays the owner\'s: a named person gets the one 404 — a superuser among them — and nothing changes', async () => {
    const db = makeDb();
    for (const who of [NAMED, NAMED_SU, STRANGER]) expect([who, await withdraw(db, 5, who)]).toEqual([who, NOT_FOUND]);
    expect(db.rows[0].withdrawn_at).toBeNull();
    expect(db.seen.some((s) => /^UPDATE mcp_snippets SET withdrawn_at/.test(s))).toBe(false);
  });
});

describe('POST /api/code-box/runs { snippet_id } — a person the owner named runs it as themselves', () => {
  test('accepted on Casey\'s ok and on caution: the run is the CALLER\'S, the code is the row\'s, and the row names the owner', async () => {
    for (const verdict of ['ok', 'caution']) {
      for (const who of [NAMED, NAMED_SU]) {
        const db = makeDb({ over: stored(verdict) });
        expect([verdict, who, await run(db, sealed(), who)]).toEqual([verdict, who,
          { status: 200, body: { status: 'success', run_id: 41, mode: 'sealed', lifetime_s: RUN_LIFETIME_MIN * 60, snippet_id: 5, sha256: sha(CODE), code: CODE } }]);
        expect(db.audits).toEqual([{ tool: 'code_box', user_id: who, username: 'user' + who, route: '/api/code-box/runs', method: 'POST', status: 'run',
          details: { code: CODE, mode: 'sealed', snippet_id: 5, snippet_sha256: sha(CODE), snippet_owner_user_id: OWNER, review_status: verdict, review_ack: null } }]);
      }
    }
    await settle();
    expect(alertSpy).not.toHaveBeenCalled();
    // the owner's own run carries no such key
    const db = makeDb({ over: stored('ok') });
    expect((await run(db, sealed(), OWNER)).status).toBe(200);
    expect('snippet_owner_user_id' in db.audits[0].details).toBe(false);
  });

  test('Casey\'s read asks of a named person what it asks of the owner: no usable review needs the word none, danger the word danger — 409 naming it, nothing runs; with the word it runs and the row records both', async () => {
    const need = (word) => ({ status: 409, body: { status: 'error', code: 'snippet_review_ack_required', review_ack: word, message: REVIEW_ACK_NEEDED[word] } });
    const cases = [
      ['never asked', {}, 'none', null],
      ['pending', { over: { review_status: 'pending', review_started_at: new Date(T0) } }, 'none', 'pending'],
      ['failed', { over: { review_status: 'failed', review_started_at: new Date(T0 - 9000), reviewed_at: new Date(T0 - 1000) } }, 'none', 'failed'],
      ['danger', { over: stored('danger') }, 'danger', 'danger'],
      ['says ok over text that is no review', { over: stored('ok', { review_json: '{not json' }) }, 'none', 'failed'],
      ['says ok over a danger review', { over: { ...stored('danger'), review_status: 'ok' } }, 'none', 'failed'],
      ['a status nobody writes', { over: stored('ok', { review_status: 'fine' }) }, 'none', 'failed'],
    ];
    for (const [what, opts, word, status] of cases) {
      const other = word === 'none' ? 'danger' : 'none';
      for (const who of [NAMED, NAMED_SU, OWNER]) {
        // no word, and the wrong word: the same 409, and no run
        for (const body of [sealed(), sealed({ review_ack: other })]) {
          const db = makeDb(opts);
          expect([what, who, body.review_ack, await run(db, body, who)]).toEqual([what, who, body.review_ack, need(word)]);
          expect(db.audits).toEqual([]);
        }
        // the caller's own word: it runs, as the caller, and the row says what the review was and what was ticked
        const db = makeDb(opts);
        expect([what, who, (await run(db, sealed({ review_ack: word }), who)).status]).toEqual([what, who, 200]);
        expect(db.audits.map((x) => [x.user_id, x.details.review_status, x.details.review_ack, x.details.snippet_owner_user_id]))
          .toEqual([[who, status, word, who === OWNER ? undefined : OWNER]]);
      }
    }
    // a word that is not one of the two is a 400 for a named person as for anyone
    for (const review_ack of ['yes', ['danger'], true, '']) {
      const db = makeDb({ over: stored('danger') });
      expect([review_ack, (await run(db, sealed({ review_ack }), NAMED)).status]).toEqual([review_ack, 400]);
      expect(db.audits).toEqual([]);
    }
    // on an ok review nothing is asked, and a word sent anyway is recorded, not needed
    const db = makeDb({ over: stored('ok') });
    expect((await run(db, sealed({ review_ack: 'none' }), NAMED)).status).toBe(200);
    expect([db.audits[0].details.review_status, db.audits[0].details.review_ack]).toEqual(['ok', 'none']);
    // nobody is answered the retired refusal
    expect(fs.readFileSync(path.join(__dirname, '..', 'routes', 'api.codeBox.js'), 'utf8')).not.toMatch(/snippet_review_owner_only|REVIEW_OWNER_ONLY|ACK_OWNER_ONLY/);
  });

  test('Casey\'s read off, or its columns missing: no review is asked of a named person, as of the owner — it runs, and the row holds no review keys', async () => {
    for (const [what, opts] of [['switched off, over a danger review', { review: '0', over: stored('danger') }], ['switched off, never asked', { review: '0' }], ['the review columns not there', { columns: false }]]) {
      for (const who of [NAMED, NAMED_SU, OWNER]) {
        const db = makeDb(opts);
        expect([what, who, (await run(db, sealed(), who)).status]).toEqual([what, who, 200]);
        expect([what, who, Object.keys(db.audits[0].details).sort()]).toEqual([what, who,
          who === OWNER ? ['code', 'mode', 'snippet_id', 'snippet_sha256'] : ['code', 'mode', 'snippet_id', 'snippet_owner_user_id', 'snippet_sha256']]);
      }
    }
    await settle();
    expect(alertSpy).not.toHaveBeenCalled();
  });

  test('a named person\'s run of flagged code tells IT WHO ticked, by user number; the owner\'s alert is word for word what it was; neither holds the title, the code or the review', async () => {
    const text = (who) => 'Snippet 5 (owner user 6, AI connection 11): Casey\'s read of its code was "danger". '
      + `${who} ticked the box that says they read the code themselves and pressed Run — a deliberate override by a person, not a fault. Run 41 in admin_audit_log (tool code_box) holds the code that ran.`;
    for (const [who, words] of [[NAMED, `User ${NAMED}, a person its owner named,`], [NAMED_SU, `User ${NAMED_SU}, a person its owner named,`], [OWNER, 'Its owner']]) {
      alertSpy.mockClear();
      const db = makeDb({ over: stored('danger') });
      expect(await run(db, sealed(), who)).toMatchObject({ status: 409 });
      await settle();
      expect(alertSpy).not.toHaveBeenCalled();          // a refused run raises nothing
      expect((await run(db, sealed({ review_ack: 'danger' }), who)).status).toBe(200);
      await settle();
      expect(alertSpy.mock.calls).toEqual([[db, {
        source: 'app', kind: 'snippet_danger_run', severity: 'error', group_key: 'code_box:snippet_danger_run',
        title: 'A filed snippet that Casey flagged was run anyway', message: text(words), ref_table: 'mcp_snippets', ref_id: 5,
      }]]);
      expect(JSON.stringify(alertSpy.mock.calls[0][1])).not.toMatch(/Smith|Close the|apiSend|c\.status|Reads case|Nat Named|Sam Super|Olive/);
    }
  });

  test('the OWNER must be a superuser at that moment: not one, or disabled → the sealed refusal for every named person', async () => {
    const plainOwner = USERS(); plainOwner[OWNER].roles = 'staff,admin';
    const disabledOwner = USERS(); disabledOwner[OWNER].user_auth = 'disabled';
    for (const users of [plainOwner, disabledOwner]) {
      for (const who of [NAMED, NAMED_SU]) {
        const db = makeDb({ users, over: stored('ok') });
        expect([who, await run(db, sealed(), who)]).toEqual([who, SEALED_REFUSED]);
        expect(db.audits).toEqual([]);
      }
    }
    // snippet 6: Casey's ok, its owner named 7 — and its owner is not a superuser
    const db = makeDb();
    expect(await run(db, sealed({ snippet_id: 6 }), NAMED)).toEqual(SEALED_REFUSED);
    expect(db.audits).toEqual([]);
  });

  test('named is asked at that moment: off the list, disabled, not staff, no table — a non-superuser gets the SAME BYTES as for an id that does not exist; a superuser the one 404', async () => {
    const disabled = USERS(); disabled[NAMED].user_auth = 'disabled'; disabled[NAMED_SU].user_auth = 'disabled';
    const notStaff = USERS(); notStaff[NAMED].user_type = 0; notStaff[NAMED_SU].user_type = 0;
    const answers = [];
    const push = async (what, db, body, who) => { answers.push([what, JSON.stringify(await run(db, body, who))]); expect(db.audits).toEqual([]); };
    const ok = { over: stored('ok') };
    await push('an id that does not exist', makeDb(ok), sealed({ snippet_id: 999 }), NAMED);
    await push('taken off the list', makeDb({ ...ok, openers: [[OWNER, NAMED_SU]] }), sealed(), NAMED);
    await push('never named', makeDb(ok), sealed(), STRANGER);
    await push('disabled since', makeDb({ ...ok, users: disabled }), sealed(), NAMED);
    await push('not staff', makeDb({ ...ok, users: notStaff }), sealed(), NAMED);
    await push('the table not there', makeDb({ ...ok, openersTable: false }), sealed(), NAMED);
    await push('the snippets switch off', makeDb({ ...ok, snippetsOn: '0' }), sealed(), NAMED);
    await push('their OWN snippet (not a superuser)', makeDb(), sealed({ snippet_id: 6 }), PLAIN_OWNER);
    for (const id of ['5', [5], { id: 5 }, null, 5.5, 0, -5, true]) await push('a malformed id ' + JSON.stringify(id), makeDb(ok), sealed({ snippet_id: id }), NAMED);
    await push('no snippet_id at all: free-form sealed code', makeDb(ok), { code: 'return 1;', mode: 'sealed' }, NAMED);
    for (const a of answers) expect(a).toEqual([a[0], JSON.stringify(SEALED_REFUSED)]);
    // a superuser who is not (or no longer) named: the one 404, as before S4
    expect(await run(makeDb({ ...ok, openers: [[OWNER, NAMED]] }), sealed(), NAMED_SU)).toEqual(NOT_FOUND);
    expect(await run(makeDb({ ...ok, users: notStaff }), sealed(), NAMED_SU)).toEqual(NOT_FOUND);
    expect(await run(makeDb({ ...ok, users: disabled }), sealed(), NAMED_SU)).toEqual(SEALED_REFUSED);   // a disabled account is no superuser
  });

  test('the checks that were there still hold for a named person: not runnable → 409 with the reason; a hash that does not match → 500, nothing runs, and IT is told WHO pressed Run', async () => {
    const gone = makeDb({ over: { ...stored('ok'), withdrawn_at: new Date(T0) } });
    expect(await run(gone, sealed(), NAMED)).toEqual({ status: 409, body: { status: 'error', code: 'snippet_not_runnable', message: 'This snippet was discarded. It can no longer be run.' } });
    const bad = makeDb({ over: stored('ok'), corrupt: true });
    expect(await run(bad, sealed(), NAMED)).toEqual({ status: 500, body: { status: 'error', message: 'The snippet could not be verified' } });
    expect([gone.audits, bad.audits]).toEqual([[], []]);
    await settle();
    expect(alertSpy.mock.calls.map((c) => [c[1].kind, c[1].message])).toEqual([['snippet_hash_mismatch',
      'Snippet 5 (owner user 6, AI connection 11): the code in mcp_snippets does not match its stored SHA-256. User 7, a person its owner named, pressed Run and the run was refused; nothing ran. The code of a row never changes after it is filed, so find out what wrote to it.']]);
    // a body that carries code, and page mode, are refused before anyone is asked who they are
    expect((await run(makeDb({ over: stored('ok') }), sealed({ code: CODE }), NAMED)).status).toBe(400);
    expect((await run(makeDb({ over: stored('ok') }), { snippet_id: 5 }, NAMED)).status).toBe(400);
  });
});

describe('GET and PUT /api/code-box/snippet-openers — the caller\'s own list', () => {
  test('GET, for someone who may name people: the list (active staff only, by name), the limit, and whom to pick from — everyone active but themselves', async () => {
    const db = makeDb({ openers: [[OWNER, NAMED], [OWNER, NAMED_SU], [OWNER, DISABLED], [OWNER, NOT_STAFF], [PLAIN_OWNER, STRANGER]] });
    const r = await list(db, OWNER);
    expect([r.status, r.cache]).toEqual([200, 'no-store']);
    expect(r.body).toEqual({ status: 'success', can_name: true, max: 20,
      openers: [{ user: NAMED, user_name: 'Nat Named' }, { user: NAMED_SU, user_name: 'Sam Super' }],
      staff: [{ user: STRANGER, user_name: 'Abe Other' }, { user: NAMED, user_name: 'Nat Named' }, { user: PLAIN_OWNER, user_name: 'Pat Plain' }, { user: NAMED_SU, user_name: 'Sam Super' }] });
    expect(S.OPENERS_MAX).toBe(20);
  });

  test('GET, for anyone else: can_name false, their own (empty) list, and NO pick list; with the table missing the list is empty', async () => {
    const r = await list(makeDb(), NAMED);
    expect([r.status, r.cache, r.body]).toEqual([200, 'no-store', { status: 'success', can_name: false, max: 20, openers: [] }]);
    const none = await list(makeDb({ openersTable: false }), OWNER);
    expect([none.status, none.body.can_name, none.body.openers]).toEqual([200, true, []]);
    // a superuser by the token only (the row says otherwise) may not name
    const users = USERS(); users[OWNER].roles = 'staff';
    const tok = token({ sub: OWNER, extra: { roles: ['staff', 'su'] } });
    expect((await call(makeDb({ users }), 'GET', '/api/code-box/snippet-openers', undefined, tok)).body.can_name).toBe(false);
  });

  test('PUT replaces the caller\'s OWN list, in one transaction, and records the list before and after', async () => {
    const db = makeDb();
    const r = await save(db, { users: [STRANGER, NAMED] });
    expect([r.status, r.cache, r.body]).toEqual([200, 'no-store', { status: 'success', openers: [{ user: STRANGER, user_name: 'Abe Other' }, { user: NAMED, user_name: 'Nat Named' }] }]);
    expect(db.openers.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1])).toEqual([[OWNER, NAMED], [OWNER, STRANGER], [PLAIN_OWNER, NAMED]]);   // another owner's row is not touched
    expect(db.tx).toEqual(['begin', 'commit', 'release']);
    expect(db.audits).toEqual([{ tool: 'code_box', user_id: OWNER, username: 'user' + OWNER, route: '/api/code-box/snippet-openers', method: 'PUT', status: 'openers_set',
      details: { before: [NAMED, NAMED_SU], after: [NAMED, STRANGER] } }]);
    // what was saved is what counts at once: 8 no longer opens the snippet, 10 does
    expect((await get(db, 5, NAMED_SU)).status).toBe(404);
    expect((await get(db, 5, STRANGER)).status).toBe(200);
    // an empty list names nobody
    const cleared = await save(db, { users: [] });
    expect([cleared.status, cleared.body.openers, db.openers]).toEqual([200, [], [[PLAIN_OWNER, NAMED]]]);
    expect(db.audits[1].details).toEqual({ before: [NAMED, STRANGER], after: [] });
  });

  test('`users` is an ARRAY of whole numbers above zero, at most 20, each once, never the caller — anything else is 400 before the password is asked for, and nothing is written', async () => {
    const twentyOne = Array.from({ length: 21 }, (_, i) => 100 + i);
    const shapes = ['7', 7, { 0: 7 }, { length: 1, 0: 7 }, [[7]], [7.5], ['7'], [7, '8'], [null], [0], [-7], [1e21], [true], [{}], null, undefined, twentyOne, [OWNER], [NAMED, OWNER], [NAMED, NAMED]];
    for (const users of shapes) {
      for (const headers of [elevated(OWNER), {}]) {
        const db = makeDb();
        const r = await save(db, users === undefined ? {} : { users }, OWNER, headers);
        expect([JSON.stringify(users), r.status, r.body.status, typeof r.body.message]).toEqual([JSON.stringify(users), 400, 'error', 'string']);
        expect([db.tx, db.audits, db.openers]).toEqual([[], [], [[OWNER, NAMED], [OWNER, NAMED_SU], [PLAIN_OWNER, NAMED]]]);
      }
    }
    // a body that is itself a list, or nothing
    for (const body of [[7], 'x']) expect((await save(makeDb(), body)).status).toBe(400);
    // exactly 20 is allowed
    const users = USERS();
    const twenty = twentyOne.slice(0, 20);
    for (const id of twenty) users[id] = { user_auth: 'authorized', roles: 'staff', user_type: 1, user_name: 'Staff ' + id };
    const db = makeDb({ users });
    expect((await save(db, { users: twenty })).status).toBe(200);
    expect(db.openers.filter((o) => o[0] === OWNER).map((o) => o[1])).toEqual(twenty);
  });

  test('everyone named is active staff NOW: a disabled account, one that is not staff, an id nobody has → 400, and the OLD list is intact (the span is rolled back)', async () => {
    for (const bad of [DISABLED, NOT_STAFF, 999]) {
      const db = makeDb();
      const r = await save(db, { users: [STRANGER, bad] });
      expect([bad, r.status, r.body]).toEqual([bad, 400, { status: 'error', message: 'Everyone named must be an active staff member' }]);
      expect(db.tx).toEqual(['begin', 'rollback', 'release']);
      expect(db.openers).toEqual([[OWNER, NAMED], [OWNER, NAMED_SU], [PLAIN_OWNER, NAMED]]);
      expect(db.audits).toEqual([]);
    }
  });

  test('the password step-up: without it 401 elevation_required (the shell\'s cue), nothing written; another person\'s confirmation is not this one\'s', async () => {
    for (const headers of [{}, { 'X-SU-Elevation': 'not-a-token' }, elevated(NAMED_SU)]) {
      const db = makeDb();
      const r = await save(db, { users: [STRANGER] }, OWNER, headers);
      expect([r.status, r.body]).toEqual([401, { error: 'Confirm your password to continue.', code: 'elevation_required' }]);
      expect([db.tx, db.openers.length]).toEqual([[], 3]);
      expect(db.audits).toEqual([{ tool: 'code_box', user_id: OWNER, username: 'user' + OWNER, route: '/api/code-box/snippet-openers', method: 'PUT', status: 'openers_refused', details: { reason: 'no_elevation' } }]);
    }
  });

  test('naming is a superuser\'s, by the stored row: anyone else is 403 — with a password confirmation of their own, with a token that says su — and nothing is written', async () => {
    const refused = { status: 'error', message: 'Naming people is limited to superusers for now.' };
    for (const who of [NAMED, PLAIN_OWNER, STRANGER]) {
      const db = makeDb();
      const r = await save(db, { users: [OWNER] }, who);
      expect([who, r.status, r.body]).toEqual([who, 403, refused]);
      expect([db.tx, db.audits, db.openers.length]).toEqual([[], [], 3]);
    }
    const users = USERS(); users[OWNER].roles = 'staff';
    const tok = token({ sub: OWNER, extra: { roles: ['staff', 'su'] } });
    expect((await call(makeDb({ users }), 'PUT', '/api/code-box/snippet-openers', { users: [NAMED] }, tok, elevated(OWNER))).status).toBe(403);
    const off = USERS(); off[OWNER].user_auth = 'disabled';
    expect((await save(makeDb({ users: off }), { users: [NAMED] })).status).toBe(403);
  });

  test('the table not there (the migration has not run): PUT is 503 and says so; nothing is recorded as saved', async () => {
    const db = makeDb({ openersTable: false });
    const r = await save(db, { users: [NAMED] });
    expect([r.status, r.body]).toEqual([503, { status: 'error', code: 'snippet_openers_not_set_up', message: 'Naming people is not set up on this server yet.' }]);
    expect(db.audits).toEqual([]);
    expect(db.tx).toEqual(['begin', 'rollback', 'release']);
  });

  test('a plain staff session only: no token and an API key are the staff gate\'s 401; View-as and a connection\'s token are 404 from the handler, before anything is read', async () => {
    const db = makeDb();
    expect((await call(db, 'GET', '/api/code-box/snippet-openers', undefined, null)).status).toBe(401);
    expect((await call(db, 'PUT', '/api/code-box/snippet-openers', { users: [] }, null)).status).toBe(401);
    const fc = require('../lib/firmConfig');
    const spy = jest.spyOn(fc, 'cfg').mockImplementation((k) => (k === 'internal_api_key' ? 'internal-test-key' : null));
    try {
      expect((await call(db, 'GET', '/api/code-box/snippet-openers', undefined, null, { 'x-api-key': 'internal-test-key' })).status).toBe(401);
      expect((await call(db, 'PUT', '/api/code-box/snippet-openers', { users: [] }, null, { 'x-api-key': 'internal-test-key' })).status).toBe(401);
    } finally { spy.mockRestore(); }
    expect(db.seen).toEqual([]);
    for (const method of ['get', 'put']) {
      const layer = router.stack.find((l) => l.route && l.route.path === '/api/code-box/snippet-openers' && l.route.methods[method]);
      const handler = layer.route.stack[layer.route.stack.length - 1].handle;
      const go = async (auth) => {
        const d = makeDb(); const out = { status: 200, body: null };
        await handler({ params: {}, body: { users: [NAMED] }, auth: { userId: OWNER, username: 'olive', ...auth }, db: d, headers: elevated(OWNER), socket: {}, originalUrl: '/api/code-box/snippet-openers', method: method.toUpperCase() },
          { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; }, set() {} });
        return [out, d.seen, d.tx];
      };
      for (const auth of [{ viewAs: true }, { impersonator: { userId: 1, username: 'x' } }, { mcpGrant: { id: 11 } }, { userId: [OWNER] }, { userId: '6 OR 1=1' }]) {
        expect([method, await go(auth)]).toEqual([method, [{ status: 404, body: { status: 'error', message: 'Not found' } }, [], []]]);
      }
    }
  });
});

describe('closed to a sealed run, to Casey and to a connection', () => {
  const catalog = require('../lib/routeCatalog');
  const rule = require('../lib/mcpGrantRule');
  const app = express();
  app.use(router);
  const cat = catalog.buildCatalog(app);
  test('a sealed run can neither read nor set the list (rule code-runs): the box cannot name anyone', () => {
    for (const [m, p] of [['GET', '/api/code-box/snippet-openers'], ['PUT', '/api/code-box/snippet-openers'], ['PUT', '/API/Code-Box/Snippet-Openers/'], ['POST', '/api/code-box/snippet-openers']]) {
      expect([m, p, rules.classify(m, p)]).toEqual([m, p, expect.objectContaining({ verdict: 'never', rule: 'code-runs' })]);
    }
  });
  test.each([['GET', '/api/code-box/snippet-openers'], ['PUT', '/api/code-box/snippet-openers']])('%s %s: a staff route that Casey never reads on her own and never puts on a card', (method, p) => {
    const row = cat.rows.find((r) => r.method === method && r.path === p);
    expect(row).toBeTruthy();
    expect([row.authClass, row.proposable]).toEqual(['staff', false]);
    if (method === 'GET') expect(row.autoGet).toBe(false);
  });
  test('a connection\'s api_get may not call either, at any level: nothing tells a connection who is named', () => {
    for (const levels of [['read'], ['read', 'write'], ['read', 'write', 'send', 'dev']]) {
      expect(rule.grantMayCall(levels, 'GET', '/api/code-box/snippet-openers', cat)).toEqual({ ok: false, reason: 'this route is closed to a connection' });
      expect(rule.grantMayCall(levels, 'PUT', '/api/code-box/snippet-openers', cat).ok).toBe(false);
    }
  });
  test('no tool names the table or the list: the only writer is services/mcpSnippets.js, the only callers of it routes/api.codeBox.js', () => {
    const hits = { table: [], set: [] };
    (function walk(dir) {
      for (const e of fs.readdirSync(path.join(__dirname, '..', dir), { withFileTypes: true })) {
        const rel = dir + '/' + e.name;
        if (e.isDirectory()) { walk(rel); continue; }
        if (!e.name.endsWith('.js')) continue;
        const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
        if (/mcp_snippet_openers|OPENERS_TABLE/.test(src)) hits.table.push(rel);
        if (/\bsetOpeners\b/.test(src)) hits.set.push(rel);
      }
    })('lib');
    for (const d of ['routes', 'services', 'startup']) (function walk(dir) {
      for (const e of fs.readdirSync(path.join(__dirname, '..', dir), { withFileTypes: true })) {
        const rel = dir + '/' + e.name;
        if (e.isDirectory()) { walk(rel); continue; }
        if (!e.name.endsWith('.js')) continue;
        const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
        if (/mcp_snippet_openers|OPENERS_TABLE/.test(src)) hits.table.push(rel);
        if (/\bsetOpeners\b/.test(src)) hits.set.push(rel);
      }
    })(d);
    expect(hits.table.sort()).toEqual(['lib/sqlGuard.js', 'routes/api.codeBox.js', 'services/mcpSnippets.js']);
    expect(hits.set.sort()).toEqual(['routes/api.codeBox.js', 'services/mcpSnippets.js']);
  });
});

describe('services/mcpSnippets: the list, before the database is asked', () => {
  test('checkOpenerIds: an array of distinct whole numbers above zero, at most the limit, never the owner — returned ascending; else an Error with status 400', () => {
    expect(S.checkOpenerIds(6, [9, 7, 8])).toEqual([7, 8, 9]);
    expect(S.checkOpenerIds(6, [])).toEqual([]);
    const given = [9, 7];
    S.checkOpenerIds(6, given);
    expect(given).toEqual([9, 7]);                       // the caller's array is not reordered
    for (const bad of ['7', 7, { 0: 7, length: 1 }, [[7]], [7.5], ['7'], [0], [6], [7, 7], Array.from({ length: 21 }, (_, i) => 100 + i), null, undefined]) {
      let err = null;
      try { S.checkOpenerIds(6, bad); } catch (e) { err = e; }
      expect([JSON.stringify(bad), err && err.status, typeof (err && err.message)]).toEqual([JSON.stringify(bad), 400, 'string']);
    }
  });
  test('isOpener, openersOf and readFor take numbers or answer no, without a statement; setOpeners refuses an owner that is not an id', async () => {
    const db = makeDb();
    for (const [o, u] of [['6', 7], [6, '7'], [[6], 7], [6, [7]], [6, 6], [0, 7], [6, 7.5], [null, 7]]) expect([o, u, await S.isOpener(db, o, u)]).toEqual([o, u, false]);
    expect(await S.openersOf(db, '6')).toEqual([]);
    for (const [id, u] of [['5', 7], [[5], 7], [5, '7'], [5, [7]], [5.5, 7]]) expect([id, u, await S.readFor(db, id, u)]).toEqual([id, u, null]);
    expect(db.seen).toEqual([]);
    await expect(S.setOpeners(db, '6', [7])).rejects.toThrow(/not a user id/);
    expect(db.tx).toEqual([]);
    expect(await S.isOpener(db, 6, 7)).toBe(true);
    expect((await S.readFor(db, 5, 7)).user_id).toBe(6);
    expect(await S.readFor(db, 5, 10)).toBeNull();
  });
});

describe('the migration', () => {
  const M = require('../scripts/mcpSnippetOpenersS4Migrate');
  test('ref/migrations/2026-12-27_mcp_snippet_openers.sql holds the script\'s own statement, byte for byte', () => {
    const file = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-27_mcp_snippet_openers.sql'), 'utf8');
    const sql = file.split('\n').filter((l) => !l.startsWith('--')).join('\n');
    expect(sql).toBe(M.CREATE_SQL + ';\n');
    expect(M.TABLE).toBe(S.OPENERS_TABLE);
    expect(M.CREATE_SQL).toContain('PRIMARY KEY (owner_user_id, opener_user_id)');
    expect(M.CREATE_SQL).not.toMatch(/CHARSET|COLLATE/);          // ref/SCHEMA_CONVENTIONS.md: the table inherits the database's
    expect(M.COLUMNS.map((c) => [c.name, c.type, !!c.notNull, !!c.comment])).toEqual([['owner_user_id', 'int', true, true], ['opener_user_id', 'int', true, true], ['added_at', 'datetime', true, true]]);
  });
});
