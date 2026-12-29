// tests/aiUserB1.tools.test.js
//
// AI user B1 — what a connection that acts as an AI user is offered and what
// it does (services/mcp/grantTools.js, actTools.js, snippetTools.js;
// lib/auth.mcp.js; ref/MCP_OAUTH_DESIGN.md §14.11), with no database.
//
//   - the /mcp gate: the identity it sets is the AI user's own (id, name,
//     kind, roles), with who approved it beside the connection;
//   - the tools: filing code (the three snippet tools) and sending email are
//     not in its list and a call by name is refused in words, logged as
//     refused, before anything else is read; everything else is as for a
//     person, and a person's list is untouched;
//   - a task made through it is from the AI user (taskService stood in: the
//     row itself is tests/aiUserB1.mysql.test.js);
//   - what it is told about itself: the instructions and whoami.
//
// Only `//` comments in this file.
'use strict';

jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({ ok: true })) }));

const emailService = require('../services/emailService');
const G = require('../services/mcp/grantTools');
const A = require('../services/mcp/actTools');
const S = require('../services/mcp/snippetTools');

const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const FROM = 'assistant@example.test';
const CLOSED = ['email_send', 'snippet_save', 'snippet_list', 'snippet_withdraw'];

// A scripted database: email is set up and filing is switched on, so every tool that can be offered is.
function makeDb() {
  const d = {
    settings: { mcp_email_from: FROM, mcp_snippets_enabled: '1' }, calls: [], seen: [],
    async query(sql, params = []) {
      const f = flat(sql);
      d.seen.push(f);
      if (f.startsWith('INSERT INTO mcp_call_log')) { d.calls.push({ userId: params[1], tool: params[3], outcome: params[9], error: params[10] }); return [{ insertId: d.calls.length }, []]; }
      if (f.startsWith('UPDATE mcp_call_log SET outcome = ?')) { Object.assign(d.calls[params[4] - 1], { outcome: params[0], error: params[2] }); return [{}, []]; }
      if (f === 'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1') return [params[0] in d.settings ? [{ value: d.settings[params[0]] }] : [], []];
      if (f === 'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)') return [params[0].filter((k) => k in d.settings).map((k) => ({ key: k, value: d.settings[k] })), []];
      if (f === 'SELECT email, bulk_ok FROM email_credentials WHERE email = ? LIMIT 2') return [[{ email: FROM, bulk_ok: 0 }], []];
      if (f === 'SELECT user_name FROM users WHERE user = ? LIMIT 1') return [[{ user_name: params[0] === 9 ? 'Helper Bot' : 'Dana' }], []];
      if (/^SELECT GET_LOCK\(/.test(f)) return [[{ got: 1 }], []];
      if (/^SELECT RELEASE_LOCK\(/.test(f)) return [[{ r: 1 }], []];
      if (f.startsWith('SELECT id, tool, args FROM mcp_call_log')) return [[], []];
      throw new Error('unexpected SQL: ' + f.slice(0, 120));
    },
    getConnection: async () => ({ query: (s, p) => d.query(s, p), release() {}, destroy() {} }),
  };
  return d;
}
const AI_AUTH = (levels = ['read']) => ({ type: 'jwt', userId: 9, username: 'ai-1', user_type: 2, user_auth: 'authorized', roles: ['staff'], mcpGrant: { id: 41, clientId: 3, levels } });
const PERSON_AUTH = (levels = ['read']) => ({ type: 'jwt', userId: 7, username: 'dana', user_type: 1, user_auth: 'authorized', roles: ['staff'], mcpGrant: { id: 42, clientId: 3, levels } });
const ctxOf = (db, auth, connection = {}) => ({ db, auth, ip: '198.51.100.9', userAgent: 'jest', headers: {}, connection });
const AI_CONN = { clientName: 'Example AI', clientUrl: 'https://ai.example.test/c.json', withoutSuperuser: false, aiUser: true, approvedBy: 6 };
const textOf = (r) => r.content[0].text;
const namesFor = async (ctx) => G.definitionsFor(ctx.auth, await G.readyFor(ctx)).map((t) => t.name);

beforeEach(() => {
  emailService.sendEmail.mockClear();
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('the /mcp gate (lib/auth.mcp.js)', () => {
  const SETTINGS = "SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)";
  async function through(found, mode = '1') {
    jest.resetModules();
    const tokens = require('../services/mcpOauthTokens');
    const resolve = jest.spyOn(tokens, 'resolveAccess').mockResolvedValue(found);
    require('../lib/publicHosts')._test({ db: null, resetCache: true });
    require('../lib/publicHosts')._test({ rows: [{ id: 3, hostname: 'app.example.test', role: 'app' }] });
    const gate = require('../lib/auth.mcp');
    const req = {
      method: 'POST', headers: { authorization: 'Bearer ycoa_' + 'K'.repeat(22), 'x-original-host': 'app.example.test', host: 'app.example.test' }, hostname: 'app.example.test', get(h) { return this.headers[h.toLowerCase()]; },
      socket: { remoteAddress: '127.0.0.1' }, connection: { remoteAddress: '127.0.0.1' }, ip: '127.0.0.1',
      db: { query: async (sql, params = []) => (flat(sql) === SETTINGS ? [params[0].includes('mcp_oauth_enabled') ? [{ key: 'mcp_oauth_enabled', value: mode }] : [], []] : [[], []]) },
    };
    const res = { headers: {}, set(k, v) { this.headers[k] = v; return this; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, end() { return this; } };
    let passed = false;
    await (typeof gate === 'function' ? gate : gate.gate || gate.mcpAuth)(req, res, () => { passed = true; });
    return { req, res, passed, resolve };
  }
  const FOUND = {
    ok: true,
    grant: { id: 41, clientId: 3, clientUrl: 'https://ai.example.test/c.json', clientName: 'Example AI', levels: ['read'], approvedBy: 6 },
    user: { id: 9, username: 'ai-1', user_type: 2, user_auth: 'authorized', roles: ['staff'], su: false, ai: true },
  };

  test('an AI user\'s connection: the request runs as the AI user — its id, name, kind and roles — and the connection says who approved it', async () => {
    const { req, passed } = await through(FOUND);
    expect(passed).toBe(true);
    expect(req.auth).toEqual({ type: 'jwt', userId: 9, username: 'ai-1', user_type: 2, user_auth: 'authorized', roles: ['staff'], mcpGrant: { id: 41, clientId: 3, levels: ['read'] } });
    expect(req.mcpConnection).toEqual({ clientUrl: 'https://ai.example.test/c.json', clientName: 'Example AI', withoutSuperuser: false, aiUser: true, approvedBy: 6 });
    expect(Object.isFrozen(req.mcpConnection)).toBe(true);
    expect(require('../lib/userKind').isAi(req.auth)).toBe(true);
    expect(JSON.stringify(req.auth)).not.toMatch(/"6"|approved/);
  });

  test('a person\'s connection: as before, with aiUser false and no approver', async () => {
    const { req, passed } = await through({ ok: true, grant: { ...FOUND.grant, id: 42, approvedBy: null }, user: { id: 7, username: 'dana', user_type: 1, user_auth: 'authorized', roles: ['staff', 'su'], su: true, ai: false } });
    expect(passed).toBe(true);
    expect([req.auth.userId, req.auth.roles]).toEqual([7, ['staff']]);
    expect(req.mcpConnection).toEqual({ clientUrl: 'https://ai.example.test/c.json', clientName: 'Example AI', withoutSuperuser: true, aiUser: false, approvedBy: null });
  });

  test('a refusal about who the connection acts as is a 401 like any other, and nothing is set', async () => {
    for (const reason of ['approver_not_superuser', 'grant_actor_mismatch']) {
      const { req, res, passed } = await through({ ok: false, reason, grantId: 41, revoked: false });
      expect([reason, passed, res.code, req.auth, req.mcpConnection]).toEqual([reason, false, 401, undefined, undefined]);
    }
  });
});

describe('the tools of a connection that acts as an AI user', () => {
  test('which tools say they are closed to it: the three snippet tools and email_send, each with its own sentence', () => {
    expect(G.TOOLS.filter((t) => 'notForAi' in t).map((t) => t.name).sort()).toEqual([...CLOSED].sort());
    for (const t of G.TOOLS.filter((x) => CLOSED.includes(x.name))) {
      expect([t.name, t.notForAi]).toEqual([t.name, t.name === 'email_send' ? A.NOT_FOR_AI_EMAIL : S.NOT_FOR_AI]);
      expect(t.notForAi).toMatch(/^NOT_AVAILABLE: .* is not available for an AI user's connection yet\. Nothing was (saved or changed|sent)\./);
    }
    expect(S.NOT_FOR_AI).toBe("NOT_AVAILABLE: filing code is not available for an AI user's connection yet. Nothing was saved or changed. Say so; a person can connect the app as themselves to file code.");
  });

  test('closedToAi: only a tool that says so, only for an AI user', () => {
    const save = G.TOOLS.find((t) => t.name === 'snippet_save'); const task = G.TOOLS.find((t) => t.name === 'task_create');
    expect([G.closedToAi(save, AI_AUTH()), G.closedToAi(save, PERSON_AUTH()), G.closedToAi(task, AI_AUTH()), G.closedToAi(save, null), G.closedToAi(save, { ...AI_AUTH(), user_type: 0 })]).toEqual([true, false, false, false, false]);
    expect([G.closedToAi({ notForAi: '' }, AI_AUTH()), G.closedToAi({ notForAi: true }, AI_AUTH()), G.closedToAi({}, AI_AUTH())]).toEqual([false, false, false]);
  });

  test('its list is a person\'s list without those four; a person\'s list still holds them', async () => {
    const db = makeDb();
    for (const levels of [['read'], ['read', 'write']]) {
      const person = await namesFor(ctxOf(db, PERSON_AUTH(levels)));
      const ai = await namesFor(ctxOf(db, AI_AUTH(levels), AI_CONN));
      expect(CLOSED.filter((n) => person.includes(n))).toEqual(CLOSED);
      expect(ai).toEqual(person.filter((n) => !CLOSED.includes(n)));
      expect(ai).toEqual(expect.arrayContaining(['whoami', 'task_create', 'task_list', 'alert_it', 'api_get']));
    }
    // the list itself leaves them out, were they ever handed to it as ready (readyFor is not the only guard)
    const forced = new Set(CLOSED);
    expect(G.definitionsFor(AI_AUTH(), forced).map((t) => t.name).filter((n) => CLOSED.includes(n))).toEqual([]);
    expect(G.definitionsFor(PERSON_AUTH(), forced).map((t) => t.name).filter((n) => CLOSED.includes(n)).sort()).toEqual([...CLOSED].sort());
    // readyFor does not even ask whether a closed tool is set up
    const asked = makeDb();
    const ready = await G.readyFor(ctxOf(asked, AI_AUTH(), AI_CONN));
    expect([...ready]).toEqual([]);
    expect(asked.seen).toEqual([]);
  });

  test('a call by name: refused with the tool\'s own sentence, logged as refused under the AI user, and nothing else is read or sent', async () => {
    for (const [name, args, say] of [['snippet_save', { title: 'x', code: 'return 1;' }, S.NOT_FOR_AI], ['snippet_list', {}, S.NOT_FOR_AI], ['snippet_withdraw', { id: 1 }, S.NOT_FOR_AI], ['email_send', { to: ['dana@example.test'], subject: 's', text: 't' }, A.NOT_FOR_AI_EMAIL]]) {
      const db = makeDb();
      const c = ctxOf(db, AI_AUTH(), AI_CONN);
      const r = await G.callFor(c.auth, c, name, args);
      expect([name, r.isError, textOf(r)]).toEqual([name, true, say]);
      expect(db.calls).toEqual([{ userId: 9, tool: name, outcome: 'refused', error: `${name} refused: the connection acts as an AI user` }]);
      expect(db.seen.filter((s) => !/mcp_call_log/.test(s))).toEqual([]);
    }
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  test('the tools refuse on their own too, were the list ever to let one through', async () => {
    const db = makeDb();
    const c = { ...ctxOf(db, AI_AUTH(), AI_CONN), callId: 1 };
    const save = await S.SNIPPET_TOOLS.find((t) => t.name === 'snippet_save').run(c, { title: 'x', code: 'return 1;' });
    expect([save.status, save.result.isError, textOf(save.result)]).toEqual([403, true, S.NOT_FOR_AI]);
    const mail = await A.ACT_TOOLS.find((t) => t.name === 'email_send').run(c, { to: ['dana@example.test'], subject: 's', text: 't' });
    expect([mail.status, mail.result.isError, textOf(mail.result)]).toEqual([403, true, A.NOT_FOR_AI_EMAIL]);
    expect(db.seen).toEqual([]);
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  test('a person\'s call of the same tools is not refused for that: the control', async () => {
    const db = makeDb();
    const c = ctxOf(db, PERSON_AUTH());
    const r = await G.callFor(c.auth, c, 'snippet_list', {});
    expect(textOf(r)).not.toMatch(/AI user/);
    expect(db.calls[0].error || '').not.toMatch(/acts as an AI user/);
  });

  test('a task made through it is from the AI user and on its connection: createTask is handed the AI user as `from` and as actor', async () => {
    const T = require('../services/taskService');
    const create = jest.spyOn(T, 'createTask').mockImplementation(async () => ({ task_id: 5 }));
    jest.spyOn(T, 'findAssignableStaff').mockImplementation(async (_db, id) => (id === 7 ? { user: 7, user_name: 'Dana' } : null));
    jest.spyOn(T, 'getTask').mockImplementation(async () => ({ id: 5, title: 'Call the trustee', desc: '', status: 'Pending', to: { id: 7, name: 'Dana' }, from: { id: 9, name: 'Helper Bot' } }));
    const db = makeDb();
    const c = ctxOf(db, AI_AUTH(), AI_CONN);
    const r = await G.callFor(c.auth, c, 'task_create', { to: 7, title: 'Call the trustee' });
    expect([r.isError === true, db.calls.map((x) => [x.userId, x.tool, x.outcome])]).toEqual([false, [[9, 'task_create', 'ok']]]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][1]).toEqual(expect.objectContaining({ from: 9, actor: 9, to: 7, title: 'Call the trustee', source: 'mcp_grant:41', mcp_grant_id: 41 }));
    expect(JSON.stringify(create.mock.calls[0][1])).not.toMatch(/"(from|actor)":6/);
  });
});

describe('what it is told about itself', () => {
  test('the instructions: it acts as the AI user, by name, a name of its own and not a person; a person\'s first sentence is unchanged', () => {
    expect(G.instructionsFor(AI_AUTH())).toContain("This connection acts as the AI user ai-1 (user 9), a name of its own in YisraCase and not a person: every call runs with that AI user's own access and is logged under its name.");
    expect(G.instructionsFor(PERSON_AUTH())).toContain("This connection acts as dana (user 7): every call runs with that person's access and is logged under that name.");
    expect(G.instructionsFor(PERSON_AUTH())).not.toMatch(/AI user/);
  });

  test('whoami: the AI user\'s own identity, marked, with its approver\'s number; a person\'s answer has neither key', async () => {
    const tools = require('../services/casey/tools');
    const run = jest.spyOn(tools, 'runTool');
    const db = makeDb();
    run.mockResolvedValue({ ok: true, data: { user_id: 9, username: 'ai-1', roles: ['staff'], capabilities: ['firm.lists'] } });
    const aiCtx = ctxOf(db, AI_AUTH(), AI_CONN);
    const ai = await G.callFor(aiCtx.auth, aiCtx, 'whoami', {});
    const aiData = JSON.parse(textOf(ai).slice(textOf(ai).indexOf('{')));
    expect([aiData.identity, aiData.user_id, aiData.ai_user, aiData.approved_by_user_id]).toEqual(['connection', 9, true, 6]);
    expect(aiData.note).toMatch(/^A connected AI app acting as this AI user: a name of its own in YisraCase, not a person, connected by a superuser\./);
    expect(aiData.note).toContain("The capabilities are the AI user's own, never those of whoever approved it");
    expect(aiData.tools.filter((n) => CLOSED.includes(n))).toEqual([]);
    run.mockResolvedValue({ ok: true, data: { user_id: 7, username: 'dana', roles: ['staff'], capabilities: ['firm.lists'] } });
    const pCtx = ctxOf(db, PERSON_AUTH(), { clientName: 'Example AI', withoutSuperuser: false, aiUser: false, approvedBy: null });
    const person = await G.callFor(pCtx.auth, pCtx, 'whoami', {});
    const pData = JSON.parse(textOf(person).slice(textOf(person).indexOf('{')));
    expect(['ai_user' in pData, 'approved_by_user_id' in pData]).toEqual([false, false]);
    expect(pData.note).toMatch(/^A connected AI app acting as this person\. The capabilities are the person's;/);
  });
});
