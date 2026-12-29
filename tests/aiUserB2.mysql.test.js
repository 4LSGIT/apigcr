// tests/aiUserB2.mysql.test.js
//
// AI user B2 on REAL MySQL, with the production table definitions
// (ref/database.sql): code filed by a connection that acts as an AI user
// opens for the superuser who approved that connection and for the people
// that superuser named (ref/MCP_OAUTH_DESIGN.md §14.12) — the real tools
// (services/mcp/snippetTools.js through services/mcp/grantTools.js callFor),
// the real routes (routes/api.codeBox.js behind the real staff gate and the
// real code-run gate) and the real services/mcpSnippets.js.
//
// ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
//   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/ai_user_b2_test npx jest --runTestsByPath tests/aiUserB2.mysql.test.js --runInBand
// The database name must end in _test. This suite DROPS and recreates every
// table it touches (the list TABLES below). Give it its OWN database: the
// other snippet and mcpOauth twins drop the same tables. It sets no server
// global. mcp_grants.approved_by is added here when the dump does not hold it
// yet (the column of scripts/aiUserB1Migrate.js, as that script writes it).
//
// WHAT IS LOCKED
//   - FILING through an AI user's connection: the three tools are listed and
//     work; the row is the AI user's, on that grant; the answer's note is the
//     AI one; the same per-user cap refuses; list and withdraw are scoped to
//     the calling grant AND its user — the approver's OWN connection, and a
//     connection of the same AI user that another superuser approved, list
//     nothing of it and cannot withdraw it; `replaces` crosses to no other
//     approver and does cross to a second connection of the same approver.
//   - WHO OPENS: the approver (mine false, the AI user and approver named,
//     may_discard) and a person on the APPROVER's list (through the list, no
//     discard). A superuser who is not on the list, a person on a list held
//     under the AI user's own id, a person on another person's list, and the
//     approver of ANOTHER connection of the same AI user get the answer a
//     stranger gets for a person's snippet, byte for byte.
//   - THE RUN is the caller's own: the row's user is the caller, and it names
//     the AI user and the approver; a named person runs without being a
//     superuser while the approver is one.
//   - DISCARD: the approver's; a named person gets the one 404.
//   - EVERY STATE OF THE GRANT, on the engine's rows: the approver no longer
//     a superuser, the approver disabled, the AI user disabled, the grant
//     ended, no key left, an AI user's grant with no approver, a person's
//     grant that names one — what each reader is answered, and that it works
//     again when the state is put back (an AI grant with no approver opens
//     for nobody).
//   - A PERSON'S snippet beside it answers as it did.
//
// Hosts are example.test only; every name is made up. Only `//` comments.
'use strict';

process.env.JWT_SECRET = 'ai-user-b2-twin-made-up';   // secret-scan: allow — a made-up test value
process.env.JWT_VERSION = '1';

jest.setTimeout(60000);

jest.mock('../services/aiService', () => ({ ...jest.requireActual('../services/aiService'), converse: jest.fn() }));   // Casey's side call: no provider is reached from a test

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const express = require('express');
const jwt = require('jsonwebtoken');
const router = require('../routes/api.codeBox');
const gate = require('../lib/codeRunGate');
const G = require('../services/mcp/grantTools');
const T = require('../services/mcp/snippetTools');
const S = require('../services/mcpSnippets');
const ai = require('../services/aiService');
const { checkTwinUrl } = require('./helpers/twinUrl');

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[aiUserB2.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const LIVE_MODE = 'NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const sha = (s) => crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');

// CREATE + index/auto-increment ALTER blocks for `tables`, line-based (COMMENTs carry ';'). No triggers, no foreign keys.
function schemaFor(tables) {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const c = lines[i].match(/^CREATE TABLE `([^`]+)` \($/);
    const a = lines[i].match(/^ALTER TABLE `([^`]+)`$/);
    if ((c && tables.includes(c[1])) || (a && tables.includes(a[1]))) {
      const buf = [];
      for (; i < lines.length; i++) { buf.push(lines[i]); if (c ? /^\) ENGINE=.*;$/.test(lines[i]) : /;$/.test(lines[i])) break; }
      const s = buf.join('\n');
      if (!/ADD CONSTRAINT/.test(s)) out.push(s);
    }
  }
  return out;
}

d('AI user B2 on real MySQL: code filed by an AI user\'s connection', () => {
  let pool; let server; let base;
  // Every wait here is bounded: a query or a request that never answers fails the run, it does not hang it.
  const bounded = (p, ms, what) => Promise.race([p, new Promise((_, no) => { setTimeout(() => no(new Error(`${what} got no answer in ${ms} ms`)), ms).unref(); })]);
  const q = async (sql, p) => (await bounded(pool.query(sql, p), 15000, 'a query'))[0];
  const TABLES = ['mcp_snippet_openers', 'mcp_snippets', 'mcp_grants', 'mcp_tokens', 'mcp_call_log', 'app_settings', 'users', 'admin_audit_log', 'jwt_api_audit_log', 'system_alerts', 'alert_state'];
  // 6: the approver, a superuser. 7: plain staff, on 6's list. 8: another superuser, on nobody's list (and the
  // approver of the AI user's OTHER connection). 9: plain staff, who owns a snippet and has a list of their own.
  // 10: plain staff, on 9's list and on a list written by hand under the AI user's id. 11: plain staff, a stranger.
  // 20: the AI user. 21: an AI user nobody connected.
  const ROOT = 6; const NAMED = 7; const OTHER_SU = 8; const PLAIN = 9; const WRONG_LIST = 10; const STRANGER = 11; const BOT = 20; const IDLE_BOT = 21;
  const USERS = [
    [ROOT, 'Rae Root', 1, 'authorized', 'it,staff,su'], [NAMED, 'Nat Named', 1, 'authorized', 'staff'], [OTHER_SU, 'Sam Super', 1, 'authorized', 'staff,su'],
    [PLAIN, 'Pat Plain', 1, 'authorized', 'staff'], [WRONG_LIST, 'Wes Wrong', 1, 'authorized', 'staff'], [STRANGER, 'Abe Other', 1, 'authorized', 'staff'],
    [BOT, 'Intake Bot', 2, 'authorized', 'staff'], [IDLE_BOT, 'Idle Bot', 2, 'authorized', 'staff'],
  ];
  const GRANT = {};   // name → mcp_grants.id
  const CODE = 'const c = await apiSend("/api/cases/5");\r\nreturn [c.status, \'é😀\'];  \n';
  const NOT_FOUND = { status: 404, body: { status: 'error', message: 'Snippet not found' } };
  const SEALED_REFUSED = { status: 403, body: { status: 'error', message: 'Sealed runs are not open to your account.' } };
  const NOT_LIVE = { status: 409, body: { status: 'error', code: 'snippet_not_runnable', message: 'The AI connection that filed this snippet is no longer active. It can no longer be run.' } };
  const OK = { verdict: 'ok', summary: 'Reads one case and returns its status.', calls: [{ method: 'GET', path: '/api/cases/5', what: 'reads case 5' }], concerns: [] };

  const auth = (id) => jwt.sign({ sub: id, username: 'staff' + id, user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff', ver: 1 }, process.env.JWT_SECRET, { expiresIn: '1h' });
  async function call(method, url, { actor = ROOT, body } = {}) {
    const res = await bounded(fetch(base + url, { method,
      headers: { Authorization: 'Bearer ' + auth(actor), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), 15000, `${method} ${url}`);
    let b = null; try { b = await res.json(); } catch (_) { b = null; }
    return { status: res.status, body: b };
  }
  const get = (id, actor) => call('GET', '/api/code-box/snippets/' + id, { actor });
  const run = (id, actor, extra = {}) => call('POST', '/api/code-box/runs', { actor, body: { snippet_id: id, mode: 'sealed', ...extra } });
  const discard = (id, actor) => call('POST', `/api/code-box/snippets/${id}/withdraw`, { actor, body: {} });
  const review = (id, actor) => call('POST', `/api/code-box/snippets/${id}/review`, { actor, body: {} });
  const filed = async (userId, grantId) => (await S.file(pool, { userId, grantId, clientName: 'Example AI', title: 'Close the Smith file', purpose: 'p', code: CODE, replaces: null })).id;
  const reviewed = (id) => q("UPDATE mcp_snippets SET review_status = 'ok', review_json = ?, review_started_at = UTC_TIMESTAMP(), reviewed_at = UTC_TIMESTAMP() WHERE id = ?", [JSON.stringify(OK), id]);
  const snippetRow = async (id) => (await q('SELECT * FROM mcp_snippets WHERE id = ?', [id]))[0];

  // the tools, as routes/mcp.js hands a call to them: the kind is the one the gate read from the users row
  const ctxOf = (userId, grantId, type) => ({
    db: pool, auth: { type: 'jwt', userId, username: `user${userId}`, user_type: type, mcpGrant: { id: grantId, clientId: 3, levels: ['read'] } },
    ip: '198.51.100.9', userAgent: 'jest', headers: {}, connection: { clientName: 'Example AI' },
  });
  const bot = () => ctxOf(BOT, GRANT.bot, 2);
  const tool = (c, name, args) => bounded(G.callFor(c.auth, c, name, args), 20000, `the ${name} call`);
  const textOf = (r) => r.content[0].text;
  const dataOf = (r) => { const t = textOf(r); return JSON.parse(t.slice(t.indexOf('{'))); };
  const GOOD = { title: 'Close the Smith file', purpose: 'Sets the case status to Closed.', code: CODE };

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 8, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00', innodb_lock_wait_timeout = 10`));
    await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');     // production's default
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    const ddl = schemaFor(TABLES);
    expect(ddl.filter((s) => /^CREATE TABLE/.test(s))).toHaveLength(TABLES.length);   // every table was found in the dump
    for (const s of ddl) await q(s);
    // the dump is the live schema as of its last commit: it holds the column once a commit after the B1 migration regenerated it
    if ((await q("SHOW COLUMNS FROM mcp_grants LIKE 'approved_by'")).length === 0) await q('ALTER TABLE mcp_grants ADD COLUMN approved_by tinyint DEFAULT NULL');
    expect((await q("SHOW COLUMNS FROM mcp_grants LIKE 'approved_by'"))).toHaveLength(1);
    for (const [user, name, type, user_auth, roles] of USERS) {
      await q('INSERT INTO users (`user`, username, user_name, user_fname, user_lname, user_initials, user_type, user_auth, ringcentral, roles) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)',
        [user, 'staff' + user, name, 'F', 'L', 'S' + user, type, user_auth, roles]);
    }
    const grant = async (name, userId, approver) => {
      const r = await q(`INSERT INTO mcp_grants (user_id, mcp_client_id, redirect_uri, resource, host, jwt_version, approved_by)
        VALUES (?, 3, 'https://ai.example.test/callback', 'https://app.example.test/mcp', 'app.example.test', 1, ?)`, [userId, approver]);
      GRANT[name] = r.insertId;
    };
    // bot: the AI user's connection that ROOT approved. bot2: a second one ROOT approved. botOther: one OTHER_SU approved.
    await grant('bot', BOT, ROOT); await grant('bot2', BOT, ROOT); await grant('botOther', BOT, OTHER_SU);
    await grant('root', ROOT, null); await grant('plain', PLAIN, null);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = pool; next(); });
    app.use(gate.middleware());          // as server.js mounts it: before every route
    app.use(router);
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = 'http://127.0.0.1:' + server.address().port;
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    if (server) await new Promise((resolve) => server.close(resolve));
    if (pool) {
      await new Promise((r) => setTimeout(r, 200));   // the request log's inserts are fire-and-forget
      for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
      await bounded(pool.end(), 5000, 'closing the pool').catch(() => {});
    }
  });
  beforeEach(async () => {
    for (const [user, , type, user_auth, roles] of USERS) await q('UPDATE users SET user_type = ?, user_auth = ?, roles = ? WHERE user = ?', [type, user_auth, roles, user]);
    await q('UPDATE mcp_grants SET revoked_at = NULL, revoked_reason = NULL, jwt_version = 1');
    for (const [name, by] of [['bot', ROOT], ['bot2', ROOT], ['botOther', OTHER_SU], ['root', null], ['plain', null]]) await q('UPDATE mcp_grants SET approved_by = ? WHERE id = ?', [by, GRANT[name]]);
    await q('DELETE FROM mcp_tokens');
    for (const id of Object.values(GRANT)) await q("INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at) VALUES (?, 'refresh', ?, UTC_TIMESTAMP() + INTERVAL 30 DAY)", [sha(`made-up-key-of-grant-${id}`), id]);
    await q('DELETE FROM mcp_snippet_openers');
    // ROOT named NAMED. PLAIN named WRONG_LIST. A row nobody's code writes: a list held under the AI user's own id.
    await q('INSERT INTO mcp_snippet_openers (owner_user_id, opener_user_id, added_at) VALUES (?, ?, UTC_TIMESTAMP()), (?, ?, UTC_TIMESTAMP()), (?, ?, UTC_TIMESTAMP())', [ROOT, NAMED, PLAIN, WRONG_LIST, BOT, WRONG_LIST]);
    await q('DELETE FROM mcp_snippets');
    await q('DELETE FROM mcp_call_log');
    await q('DELETE FROM admin_audit_log');
    await q('DELETE FROM app_settings');
    await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mcp_snippets_enabled', '1')");   // casey_snippet_review: no row = on
  });

  // ── filing ─────────────────────────────────────────────────────────────────
  test('an AI user\'s connection files, lists and withdraws: the row is the AI user\'s on that grant, the note is the AI one, and the tools are in its list', async () => {
    const ready = await G.readyFor(bot());
    expect(['snippet_save', 'snippet_list', 'snippet_withdraw'].map((n) => ready.has(n))).toEqual([true, true, true]);
    expect(G.definitionsFor(bot().auth, ready).map((x) => x.name)).toEqual(expect.arrayContaining(['snippet_save', 'snippet_list', 'snippet_withdraw']));
    expect(G.definitionsFor(bot().auth, ready).map((x) => x.name)).not.toContain('email_send');

    const r = await tool(bot(), 'snippet_save', GOOD);
    expect(r.isError).toBeFalsy();
    const made = dataOf(r);
    expect(made).toEqual({ id: expect.any(Number), version: 1, link: `https://app.example.test/?snippet=${made.id}`, note: T.SAVED_NOTE_AI });
    const row = await snippetRow(made.id);
    expect([row.user_id, row.grant_id, row.code, row.code_sha256, row.replaces_id, row.withdrawn_at]).toEqual([BOT, GRANT.bot, CODE, sha(CODE), null, null]);
    const [log] = await q("SELECT user_id, grant_id, outcome FROM mcp_call_log WHERE tool = 'snippet_save'");
    expect([log.user_id, log.grant_id, log.outcome]).toEqual([BOT, GRANT.bot, 'ok']);

    expect(dataOf(await tool(bot(), 'snippet_list', {})).data.map((x) => [x.id, x.version, x.withdrawn])).toEqual([[made.id, 1, false]]);
    const gone = dataOf(await tool(bot(), 'snippet_withdraw', { id: made.id }));
    expect([gone.id, gone.withdrawn]).toEqual([made.id, true]);
    expect((await snippetRow(made.id)).withdrawn_at).not.toBeNull();
    expect(dataOf(await tool(bot(), 'snippet_list', {})).data.map((x) => [x.id, x.withdrawn])).toEqual([[made.id, true]]);
  });

  test('the per-user cap is the AI user\'s own, as a person\'s is theirs', async () => {
    const one = [BOT, GRANT.bot2, 'Example AI', 't', 'p', 'x', sha('x'), null, null];
    await q('INSERT INTO mcp_snippets (user_id, grant_id, client_name, title, purpose, code, code_sha256, replaces_id, withdrawn_at) VALUES ?', [Array.from({ length: S.DAY_LIMIT }, () => one)]);
    const r = await tool(bot(), 'snippet_save', GOOD);
    expect([r.isError, textOf(r)]).toEqual([true, expect.stringMatching(/^SNIPPET_LIMIT: 100 snippets were filed for this person in the last 24 hours/)]);
    expect((await q('SELECT COUNT(*) n FROM mcp_snippets'))[0].n).toBe(S.DAY_LIMIT);
    // the approver's own connection is not counted with it
    expect((await tool(ctxOf(ROOT, GRANT.root, 1), 'snippet_save', GOOD)).isError).toBeFalsy();
  });

  test('scoping: the approver\'s OWN connection, and a connection of the same AI user that another superuser approved, neither list nor withdraw it; `replaces` crosses to no other approver', async () => {
    const id = dataOf(await tool(bot(), 'snippet_save', GOOD)).id;
    const mine = ctxOf(ROOT, GRANT.root, 1);
    const other = ctxOf(BOT, GRANT.botOther, 2);
    const second = ctxOf(BOT, GRANT.bot2, 2);
    for (const c of [mine, other, second]) {
      expect(dataOf(await tool(c, 'snippet_list', {})).data).toEqual([]);
      const w = await tool(c, 'snippet_withdraw', { id });
      expect([w.isError, textOf(w)]).toEqual([true, T.NOT_FOUND]);
    }
    expect((await snippetRow(id)).withdrawn_at).toBeNull();
    // a missing id is answered in the same words
    expect(textOf(await tool(mine, 'snippet_withdraw', { id: id + 1000 }))).toBe(T.NOT_FOUND);

    // `replaces`: not from the approver's own connection, not from a connection another superuser approved
    for (const c of [mine, other]) {
      const r = await tool(c, 'snippet_save', { ...GOOD, replaces: id });
      expect([r.isError, textOf(r)]).toEqual([true, T.NOT_FOUND_REPLACES]);
    }
    expect((await q('SELECT COUNT(*) n FROM mcp_snippets'))[0].n).toBe(1);
    // …and it does cross to a second connection that the SAME person approved: a new version, which opens for that person
    const v2 = dataOf(await tool(second, 'snippet_save', { ...GOOD, replaces: id }));
    expect([v2.version, (await snippetRow(v2.id)).replaces_id, (await snippetRow(v2.id)).grant_id]).toEqual([2, id, GRANT.bot2]);
    expect((await get(v2.id, ROOT)).status).toBe(200);
    expect(await get(v2.id, OTHER_SU)).toEqual(NOT_FOUND);
    // a snippet the other approver's connection filed is not replaceable from this one either
    const theirs = dataOf(await tool(other, 'snippet_save', GOOD)).id;
    expect(textOf(await tool(bot(), 'snippet_save', { ...GOOD, replaces: theirs }))).toBe(T.NOT_FOUND_REPLACES);
    // a person's connection still replaces across their own connections, as before
    const own = dataOf(await tool(mine, 'snippet_save', GOOD)).id;
    expect(dataOf(await tool(mine, 'snippet_save', { ...GOOD, replaces: own })).version).toBe(2);
  });

  // ── who opens ──────────────────────────────────────────────────────────────
  test('the approver opens it: never as their own, with the AI user and the approver named, and may discard; a person on the approver\'s list opens it through that list', async () => {
    const id = await filed(BOT, GRANT.bot);
    const a = await get(id, ROOT);
    expect(a.status).toBe(200);
    expect(a.body.snippet).toMatchObject({ id, mine: false, owner_name: 'Rae Root', may_run: true, runnable: true, reason: null, withdrawn: false, code: CODE, client_name: 'Example AI', version: 1,
      ai: { user_name: 'Intake Bot', approver_name: 'Rae Root', approved_by_you: true }, may_discard: true });
    const n = await get(id, NAMED);
    expect(n.status).toBe(200);
    expect(n.body.snippet).toMatchObject({ id, mine: false, owner_name: 'Rae Root', may_run: true, runnable: true, code: CODE,
      ai: { user_name: 'Intake Bot', approver_name: 'Rae Root', approved_by_you: false } });
    expect('may_discard' in n.body.snippet).toBe(false);
    // the service's own word for each
    expect([(await S.openFor(pool, id, ROOT)).as, (await S.openFor(pool, id, NAMED)).as]).toEqual(['approver', 'named']);
    expect(await S.openOwnerOf(pool, await snippetRow(id))).toEqual({ ownerId: ROOT, ai: { userId: BOT, approverId: ROOT }, problem: null });
  });

  test('nobody else opens it — a superuser not on the list, a person on a list held under the AI user\'s id, a person on another person\'s list, the approver of the AI user\'s other connection — each answered as a stranger is for a person\'s snippet', async () => {
    const id = await filed(BOT, GRANT.bot);
    const persons = await filed(ROOT, GRANT.root);   // a person's snippet: the comparison
    await reviewed(id); await reviewed(persons);
    // OTHER_SU: a superuser, the approver of botOther, on nobody's list. WRONG_LIST: on the AI user's own (hand-written) list and on PLAIN's.
    for (const who of [OTHER_SU, WRONG_LIST, STRANGER, PLAIN]) {
      const [mineGet, theirGet] = [await get(id, who), await get(persons, who)];
      expect([who, mineGet]).toEqual([who, NOT_FOUND]);
      expect(mineGet).toEqual(theirGet);                                   // the same bytes a stranger gets for a person's snippet
      expect(await review(id, who)).toEqual(await review(persons, who));
      expect(await review(id, who)).toEqual(NOT_FOUND);
      expect(await discard(id, who)).toEqual(NOT_FOUND);
      const [mineRun, theirRun, noneRun] = [await run(id, who), await run(persons, who), await run(id + 1000, who)];
      expect([who, mineRun]).toEqual([who, who === OTHER_SU ? NOT_FOUND : SEALED_REFUSED]);
      expect([mineRun, mineRun]).toEqual([theirRun, noneRun]);             // …and on a run: the same as for a person's, and for no snippet at all
      expect(await S.openFor(pool, id, who)).toBeNull();
    }
    expect((await q("SELECT COUNT(*) AS n FROM admin_audit_log WHERE status = 'run'"))[0].n).toBe(0);
    expect((await snippetRow(id)).withdrawn_at).toBeNull();
    // the hand-written row IS there, and names nobody — twice over: the snippet is never asked under the AI user's id,
    // and the list's own statement refuses an owner that is not a person
    expect((await q('SELECT COUNT(*) AS n FROM mcp_snippet_openers WHERE owner_user_id = ? AND opener_user_id = ?', [BOT, WRONG_LIST]))[0].n).toBe(1);
    expect([await S.isOpener(pool, BOT, WRONG_LIST), await S.isOpener(pool, PLAIN, WRONG_LIST), await S.isOpener(pool, ROOT, NAMED)]).toEqual([false, true, true]);
    // an id that is not a number is no id: text and a list are answered as a missing snippet is
    expect(await call('POST', '/api/code-box/runs', { actor: ROOT, body: { snippet_id: String(id), mode: 'sealed' } })).toEqual(NOT_FOUND);
    expect(await call('POST', '/api/code-box/runs', { actor: ROOT, body: { snippet_id: [id], mode: 'sealed' } })).toEqual(NOT_FOUND);
  });

  // ── the run, and discard ───────────────────────────────────────────────────
  test('the approver runs it as themselves; a named person runs it as themselves without being a superuser; each row is the caller\'s and names the AI user and the approver', async () => {
    const id = await filed(BOT, GRANT.bot);
    const needs = (word) => ({ status: 409, body: { status: 'error', code: 'snippet_review_ack_required', review_ack: word, message: router.REVIEW_ACK_NEEDED[word] } });
    expect(await run(id, ROOT)).toEqual(needs('none'));                    // Casey has not read it: the caller's own word is asked, as for an owner
    expect(await run(id, NAMED)).toEqual(needs('none'));
    await reviewed(id);
    for (const who of [ROOT, NAMED]) {
      const ran = await run(id, who);
      expect(ran).toEqual({ status: 200, body: { status: 'success', run_id: expect.any(Number), mode: 'sealed', lifetime_s: gate.RUN_LIFETIME_MIN * 60, snippet_id: id, sha256: sha(CODE), code: CODE } });
      const [a] = await q(`SELECT user_id, username, status, JSON_EXTRACT(details, '$.snippet_owner_user_id') AS owner, JSON_EXTRACT(details, '$.snippet_approver_user_id') AS approver,
          JSON_EXTRACT(details, '$.snippet_id') AS sid, SHA2(JSON_UNQUOTE(JSON_EXTRACT(details, '$.code')), 256) AS code_hash FROM admin_audit_log WHERE id = ?`, [ran.body.run_id]);
      expect([a.user_id, a.username, a.status, Number(a.owner), Number(a.approver), Number(a.sid), a.code_hash]).toEqual([who, 'staff' + who, 'run', BOT, ROOT, id, sha(CODE)]);
      // a live sealed run for the gate — the caller's own, never the AI user's
      expect([!!(await gate.liveSealedRun(pool, ran.body.run_id, who)), !!(await gate.liveSealedRun(pool, ran.body.run_id, BOT))]).toEqual([true, false]);
    }
    // a person's own snippet beside it: its row carries neither key, as before
    const own = await filed(ROOT, GRANT.root);
    await reviewed(own);
    const mine = await run(own, ROOT);
    const [p] = await q("SELECT JSON_CONTAINS_PATH(details, 'one', '$.snippet_owner_user_id', '$.snippet_approver_user_id') AS has FROM admin_audit_log WHERE id = ?", [mine.body.run_id]);
    expect([mine.status, p.has]).toEqual([200, 0]);
    const theirs = await run(own, NAMED);
    const [t] = await q("SELECT JSON_EXTRACT(details, '$.snippet_owner_user_id') AS owner, JSON_CONTAINS_PATH(details, 'one', '$.snippet_approver_user_id') AS has FROM admin_audit_log WHERE id = ?", [theirs.body.run_id]);
    expect([theirs.status, Number(t.owner), t.has]).toEqual([200, ROOT, 0]);
  });

  test('discard is the approver\'s; a named person gets the one 404 and nothing changes', async () => {
    const id = await filed(BOT, GRANT.bot);
    expect(await discard(id, NAMED)).toEqual(NOT_FOUND);
    expect((await snippetRow(id)).withdrawn_at).toBeNull();
    const done = await discard(id, ROOT);
    expect([done.status, done.body.status, done.body.id]).toEqual([200, 'success', id]);
    expect((await snippetRow(id)).withdrawn_at).not.toBeNull();
    // read-only from then on, for both
    await reviewed(id);
    for (const who of [ROOT, NAMED]) {
      const g = await get(id, who);
      expect([g.status, g.body.snippet.withdrawn, g.body.snippet.runnable, g.body.snippet.may_run]).toEqual([200, true, false, false]);
      expect((await run(id, who)).body).toMatchObject({ code: 'snippet_not_runnable', message: 'This snippet was discarded. It can no longer be run.' });
    }
  });

  // ── every state of the grant ───────────────────────────────────────────────
  test('each state of the connection, on the engine\'s rows: read-only for everyone while it does not work, and runnable again when it does', async () => {
    const id = await filed(BOT, GRANT.bot);
    await reviewed(id);
    const works = async () => {
      for (const who of [ROOT, NAMED]) {
        const g = await get(id, who);
        expect([who, g.status, g.body.snippet.runnable, g.body.snippet.may_run]).toEqual([who, 200, true, true]);
        expect([who, (await run(id, who)).status]).toEqual([who, 200]);
      }
    };
    // what a reader who still opens it is shown, and what a run is answered
    const readOnly = async (who, runAnswer) => {
      const g = await get(id, who);
      expect([who, g.status, g.body.snippet.runnable, g.body.snippet.may_run, g.body.snippet.reason, g.body.snippet.code]).toEqual([who, 200, false, false, NOT_LIVE.body.message, CODE]);
      expect([who, await run(id, who)]).toEqual([who, runAnswer]);
    };
    const runs = async () => Number((await q("SELECT COUNT(*) AS n FROM admin_audit_log WHERE status = 'run'"))[0].n);
    await works();
    const before = await runs();

    // the approver is no longer a superuser (still active): refused while that is so, nothing ended
    await q("UPDATE users SET roles = 'it,staff' WHERE user = ?", [ROOT]);
    expect((await S.openOwnerOf(pool, await snippetRow(id))).problem).toBe('approver_not_superuser');
    await readOnly(ROOT, SEALED_REFUSED);        // a non-superuser's own run is the sealed refusal, as for a person's own
    await readOnly(NAMED, SEALED_REFUSED);       // the person it opens for is not a superuser
    expect((await q('SELECT revoked_at FROM mcp_grants WHERE id = ?', [GRANT.bot]))[0].revoked_at).toBeNull();
    await q("UPDATE users SET roles = 'it,staff,su' WHERE user = ?", [ROOT]);
    await works();

    // the approver's row says disabled (they cannot sign in; a named person still reads, and cannot run)
    await q("UPDATE users SET user_auth = 'disabled' WHERE user = ?", [ROOT]);
    await readOnly(NAMED, SEALED_REFUSED);
    await q("UPDATE users SET user_auth = 'authorized' WHERE user = ?", [ROOT]);
    await works();

    // the AI user is disabled
    await q("UPDATE users SET user_auth = 'disabled' WHERE user = ?", [BOT]);
    await readOnly(ROOT, NOT_LIVE);
    await readOnly(NAMED, NOT_LIVE);
    await q("UPDATE users SET user_auth = 'authorized' WHERE user = ?", [BOT]);
    await works();

    // no key left (lapsed)
    await q('DELETE FROM mcp_tokens WHERE grant_id = ?', [GRANT.bot]);
    await readOnly(ROOT, NOT_LIVE);
    await readOnly(NAMED, NOT_LIVE);
    await q("INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at) VALUES (?, 'refresh', ?, UTC_TIMESTAMP() + INTERVAL 30 DAY)", [sha('made-up-second-key'), GRANT.bot]);
    await works();

    // the grant's user is no longer an AI user by the row, yet it names an approver: a pair this code never writes
    await q('UPDATE users SET user_type = 1 WHERE user = ?', [BOT]);
    expect(await S.openOwnerOf(pool, await snippetRow(id))).toEqual({ ownerId: BOT, ai: null, problem: 'grant_actor_mismatch' });
    expect(await get(id, ROOT)).toEqual(NOT_FOUND);                        // it is then a "person's" snippet, and the approver is not that person
    expect(await get(id, NAMED)).toEqual(NOT_FOUND);
    await q('UPDATE users SET user_type = 2 WHERE user = ?', [BOT]);
    await works();

    // an AI user's grant that names no approver: it opens for nobody
    await q('UPDATE mcp_grants SET approved_by = NULL WHERE id = ?', [GRANT.bot]);
    expect(await S.openOwnerOf(pool, await snippetRow(id))).toEqual({ ownerId: null, ai: null, problem: 'grant_actor_mismatch' });
    for (const who of [ROOT, NAMED, OTHER_SU, WRONG_LIST]) {
      expect([who, await get(id, who)]).toEqual([who, NOT_FOUND]);
      expect([who, await run(id, who)]).toEqual([who, who === ROOT || who === OTHER_SU ? NOT_FOUND : SEALED_REFUSED]);
    }
    await q('UPDATE mcp_grants SET approved_by = ? WHERE id = ?', [ROOT, GRANT.bot]);
    await works();

    // the approver is changed by hand to another superuser: it follows the grant row, read now — nothing was copied
    await q('UPDATE mcp_grants SET approved_by = ? WHERE id = ?', [OTHER_SU, GRANT.bot]);
    expect([(await get(id, OTHER_SU)).status, await get(id, ROOT), await get(id, NAMED)]).toEqual([200, NOT_FOUND, NOT_FOUND]);
    await q('UPDATE mcp_grants SET approved_by = ? WHERE id = ?', [ROOT, GRANT.bot]);

    // the grant is ended: for good
    const sofar = await runs();
    await q("UPDATE mcp_grants SET revoked_at = UTC_TIMESTAMP(), revoked_reason = 'user' WHERE id = ?", [GRANT.bot]);
    await readOnly(ROOT, NOT_LIVE);
    await readOnly(NAMED, NOT_LIVE);
    expect(await review(id, ROOT)).toMatchObject({ status: 200 });         // a review already made is still shown
    expect(await runs()).toBe(sofar);
    expect(sofar).toBeGreaterThan(before);
    // the approver still discards what is left
    expect((await discard(id, ROOT)).status).toBe(200);
  });

  test('a person\'s grant that names an approver (never written by this code): a named person reads it and is refused a run; the named "approver" gains nothing', async () => {
    const id = await filed(ROOT, GRANT.root);
    await reviewed(id);
    expect((await run(id, NAMED)).status).toBe(200);
    await q('UPDATE mcp_grants SET approved_by = ? WHERE id = ?', [OTHER_SU, GRANT.root]);
    expect(await S.openOwnerOf(pool, await snippetRow(id))).toEqual({ ownerId: ROOT, ai: null, problem: 'grant_actor_mismatch' });
    const g = await get(id, NAMED);
    expect([g.status, g.body.snippet.runnable, g.body.snippet.may_run, 'ai' in g.body.snippet]).toEqual([200, false, false, false]);
    expect(await run(id, NAMED)).toEqual(NOT_LIVE);
    expect(await get(id, OTHER_SU)).toEqual(NOT_FOUND);
  });

  test('a person\'s snippet beside it answers as it did: the owner\'s own, a named person\'s, a stranger\'s', async () => {
    const id = await filed(ROOT, GRANT.root);
    const theirs = await filed(PLAIN, GRANT.plain);
    await reviewed(id); await reviewed(theirs);
    const o = await get(id, ROOT);
    expect(o.body.snippet).toMatchObject({ mine: true, may_run: true, runnable: true });
    expect(['owner_name', 'ai', 'may_discard'].map((k) => k in o.body.snippet)).toEqual([false, false, false]);
    const n = await get(id, NAMED);
    expect(n.body.snippet).toMatchObject({ mine: false, owner_name: 'Rae Root', may_run: true });
    expect(['ai', 'may_discard'].map((k) => k in n.body.snippet)).toEqual([false, false]);
    expect(await discard(id, NAMED)).toEqual(NOT_FOUND);
    // PLAIN named WRONG_LIST: reads, and cannot run (the owner is not a superuser)
    const w = await get(theirs, WRONG_LIST);
    expect([w.status, w.body.snippet.owner_name, w.body.snippet.may_run]).toEqual([200, 'Pat Plain', false]);
    expect(await run(theirs, WRONG_LIST)).toEqual(SEALED_REFUSED);
    expect(await get(theirs, ROOT)).toEqual(NOT_FOUND);
    expect([(await S.openFor(pool, id, ROOT)).as, (await S.openFor(pool, id, NAMED)).as, await S.openFor(pool, id, STRANGER)]).toEqual(['owner', 'named', null]);
    expect((await discard(id, ROOT)).status).toBe(200);
  });

  test('Casey\'s read is claimed under the AI user and limited per APPROVER: twenty begun on one approver\'s AI snippets refuse that approver\'s next, and not another approver\'s, nor the approver\'s own', async () => {
    const id = await filed(BOT, GRANT.bot);
    const theirs = await filed(BOT, GRANT.botOther);     // the SAME AI user, on the connection OTHER_SU approved
    const own = await filed(ROOT, GRANT.root);
    await q('INSERT INTO mcp_snippet_openers (owner_user_id, opener_user_id, added_at) VALUES (?, ?, UTC_TIMESTAMP())', [OTHER_SU, STRANGER]);
    // twenty of the snippets ROOT's approved connections filed began a review this hour (on the second of them)
    const one = [BOT, GRANT.bot2, 'Example AI', 't', 'p', 'x', sha('x'), null, null, 'failed', new Date()];
    await q('INSERT INTO mcp_snippets (user_id, grant_id, client_name, title, purpose, code, code_sha256, replaces_id, withdrawn_at, review_status, review_started_at) VALUES ?', [Array.from({ length: S.REVIEW_HOUR_LIMIT }, () => one)]);
    expect([await S.reviewsLastHourForApprover(pool, ROOT), await S.reviewsLastHourForApprover(pool, OTHER_SU), await S.reviewsLastHour(pool, ROOT), await S.reviewsLastHour(pool, BOT)]).toEqual([S.REVIEW_HOUR_LIMIT, 0, 0, S.REVIEW_HOUR_LIMIT]);
    ai.converse.mockReset();
    for (const who of [ROOT, NAMED]) expect((await review(id, who)).body).toMatchObject({ code: 'snippet_review_limit' });
    expect([(await snippetRow(id)).review_status, ai.converse.mock.calls.length]).toEqual([null, 0]);
    // the other approver, and a person that approver named: not limited by ROOT's volume — the read is claimed and attempted
    // (its outcome is the reviewer's own business, tests/codeBoxSnippetReview.test.js: here the side call is a stand-in)
    ai.converse.mockResolvedValue({ ok: true, content: [{ type: 'text', text: JSON.stringify(OK) }], stop_reason: 'end_turn', cost_cents: 1, callId: 3 });
    const b = await review(theirs, STRANGER);
    expect([b.status, b.body.code, (await snippetRow(theirs)).review_started_at != null]).toEqual([200, undefined, true]);
    expect(await S.reviewsLastHourForApprover(pool, OTHER_SU)).toBe(1);
    // …and ROOT's own snippet is counted as a person's always was, apart from what ROOT approved
    const o = await review(own, ROOT);
    expect([o.status, o.body.code, (await snippetRow(own)).review_started_at != null]).toEqual([200, undefined, true]);
    // ROOT's approved volume is still refused, after both
    expect((await review(id, ROOT)).status).toBe(429);
    // with the read off nothing is asked of either reader
    await q("INSERT INTO app_settings (`key`, `value`) VALUES ('casey_snippet_review', '0')");
    for (const who of [ROOT, NAMED]) expect([who, (await run(id, who)).status]).toEqual([who, 200]);
  });

  // ── rows this code never writes: fail closed (the independent review's findings) ──────────────────────────────
  test('an AI user\'s snippet whose grant is missing, or is another user\'s grant: it opens for nobody — not the approver, not a person listed under the AI user\'s id, not the other grant\'s owner or their list', async () => {
    const id = await filed(BOT, GRANT.bot);
    await reviewed(id);
    expect((await get(id, ROOT)).status).toBe(200);
    for (const [what, grantId] of [['missing', 999999], ['a person\'s grant', GRANT.plain], ['the approver\'s own grant', GRANT.root]]) {
      await q('UPDATE mcp_snippets SET grant_id = ? WHERE id = ?', [grantId, id]);
      expect([what, await S.openOwnerOf(pool, await snippetRow(id))]).toEqual([what, { ownerId: null, ai: null, problem: null }]);
      for (const who of [ROOT, NAMED, WRONG_LIST, PLAIN, OTHER_SU, STRANGER]) {
        expect([what, who, await get(id, who)]).toEqual([what, who, NOT_FOUND]);
        expect([what, who, await review(id, who)]).toEqual([what, who, NOT_FOUND]);
        expect([what, who, await discard(id, who)]).toEqual([what, who, NOT_FOUND]);
        expect([what, who, (await run(id, who)).status]).toEqual([what, who, [ROOT, OTHER_SU].includes(who) ? 404 : 403]);
        expect([what, who, await S.openFor(pool, id, who)]).toEqual([what, who, null]);
      }
    }
    expect((await q("SELECT COUNT(*) AS n FROM admin_audit_log WHERE status = 'run'"))[0].n).toBe(0);
    expect((await snippetRow(id)).withdrawn_at).toBeNull();
    // put back, it opens again: the answer is read from the rows each time
    await q('UPDATE mcp_snippets SET grant_id = ? WHERE id = ?', [GRANT.bot, id]);
    expect((await get(id, NAMED)).status).toBe(200);
  });

  test('an approver that is itself an AI user (hand-written): a person listed under that AI user\'s id, or under the filing AI user\'s, gets the one 404', async () => {
    const id = await filed(BOT, GRANT.bot);
    await reviewed(id);
    await q('UPDATE mcp_grants SET approved_by = ? WHERE id = ?', [IDLE_BOT, GRANT.bot]);
    await q('INSERT INTO mcp_snippet_openers (owner_user_id, opener_user_id, added_at) VALUES (?, ?, UTC_TIMESTAMP())', [IDLE_BOT, STRANGER]);
    expect((await q('SELECT COUNT(*) AS n FROM mcp_snippet_openers WHERE owner_user_id IN (?, ?)', [BOT, IDLE_BOT]))[0].n).toBe(2);
    for (const who of [STRANGER, WRONG_LIST, ROOT, NAMED, OTHER_SU]) {
      expect([who, await get(id, who)]).toEqual([who, NOT_FOUND]);
      expect([who, (await run(id, who)).status]).toEqual([who, [ROOT, OTHER_SU].includes(who) ? 404 : 403]);
    }
    expect([await S.isOpener(pool, IDLE_BOT, STRANGER), await S.isOpener(pool, BOT, WRONG_LIST)]).toEqual([false, false]);
    // the same list under a PERSON's id names its person: the statement, not the data, is what refused
    await q('UPDATE mcp_snippet_openers SET owner_user_id = ? WHERE owner_user_id = ?', [OTHER_SU, IDLE_BOT]);
    expect(await S.isOpener(pool, OTHER_SU, STRANGER)).toBe(true);
    // the automations pseudo-user's id (type 0) holds no list either
    await q('UPDATE users SET user_type = 0 WHERE user = ?', [OTHER_SU]);
    expect(await S.isOpener(pool, OTHER_SU, STRANGER)).toBe(false);
  });

  test('a PERSON\'s snippet whose grant is missing: as before this slice — its owner and the people the owner named read it, nobody runs it, a stranger gets the 404', async () => {
    const id = await filed(ROOT, GRANT.root);
    await reviewed(id);
    await q('UPDATE mcp_snippets SET grant_id = 999999 WHERE id = ?', [id]);
    expect(await S.openOwnerOf(pool, await snippetRow(id))).toEqual({ ownerId: ROOT, ai: null, problem: null });
    const [o, n] = [await get(id, ROOT), await get(id, NAMED)];
    expect([o.status, o.body.snippet.mine, o.body.snippet.runnable, o.body.snippet.may_run]).toEqual([200, true, false, false]);
    expect([n.status, n.body.snippet.mine, n.body.snippet.owner_name, n.body.snippet.runnable, n.body.snippet.code]).toEqual([200, false, 'Rae Root', false, CODE]);
    for (const who of [ROOT, NAMED]) expect([who, await run(id, who)]).toEqual([who, NOT_LIVE]);
    expect(await get(id, OTHER_SU)).toEqual(NOT_FOUND);
    expect(await get(id, STRANGER)).toEqual(NOT_FOUND);
  });

  test('`replaces` follows the calling grant\'s own user row, whatever the request claims: an AI user\'s call with no kind, or a person\'s kind, still cannot cross to another approver', async () => {
    const theirs = dataOf(await tool(ctxOf(BOT, GRANT.botOther, 2), 'snippet_save', GOOD)).id;
    for (const claim of [undefined, 1]) {
      const c = ctxOf(BOT, GRANT.bot, claim);
      if (claim === undefined) delete c.auth.user_type;
      const r = await tool(c, 'snippet_save', { ...GOOD, replaces: theirs });
      expect([claim, r.isError, textOf(r)]).toEqual([claim, true, T.NOT_FOUND_REPLACES]);
    }
    expect((await q('SELECT COUNT(*) n FROM mcp_snippets'))[0].n).toBe(1);
    expect([await S.replaceable(pool, theirs, BOT, GRANT.bot), (await S.replaceable(pool, theirs, BOT, GRANT.botOther)).id, await S.replaceable(pool, theirs, BOT, GRANT.root), await S.replaceable(pool, theirs, BOT, 999999)]).toEqual([null, theirs, null, null]);
    const own = await filed(ROOT, GRANT.root);
    expect((await S.replaceable(pool, own, ROOT, GRANT.root)).id).toBe(own);
  });
});
