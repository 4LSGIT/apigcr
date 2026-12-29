// tests/aiUserB2.tools.test.js
//
// AI user B2 — a connection that acts as an AI user files code
// (ref/MCP_OAUTH_DESIGN.md §14.12): the real services/mcp/grantTools.js and
// snippetTools.js over the real services/mcpSnippets.js, on a scripted
// database that answers the statements they send (an unscripted one throws).
//
//   - the three snippet tools are in its list under the same switch, and
//     email_send still is not;
//   - snippet_save files the row as the AI user on its own grant, answers
//     with the AI note, and looks `replaces` up with the statement that holds
//     it to connections the same person approved; a person's connection sends
//     the statement it always sent and gets the note it always got;
//   - snippet_list and snippet_withdraw bind the calling grant AND its user;
//   - what it is told when it connects: who opens what it files.
// The statements on an engine, and the scoping across real rows, are
// tests/aiUserB2.mysql.test.js. Hosts are example.test.
// Only `//` comments in this file.
'use strict';

const G = require('../services/mcp/grantTools');
const T = require('../services/mcp/snippetTools');
const A = require('../services/mcp/actTools');

const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const BOT = 9; const DANA = 7;
const OWNED = 'SELECT id, user_id, grant_id, replaces_id, withdrawn_at FROM mcp_snippets WHERE id = ? AND user_id = ? LIMIT 1';
const KIND = 'SELECT u.user_type FROM mcp_grants g JOIN users u ON u.user = g.user_id WHERE g.id = ? AND g.user_id = ? LIMIT 1';
const OWNED_AI = 'SELECT s.id FROM mcp_snippets s JOIN mcp_grants g ON g.id = s.grant_id AND g.user_id = s.user_id WHERE s.id = ? AND s.user_id = ? AND g.approved_by = (SELECT g2.approved_by FROM mcp_grants g2 WHERE g2.id = ? AND g2.user_id = ?) LIMIT 1';

function makeDb({ on = '1', replaceable = true, kinds = { 41: [BOT, 2], 42: [DANA, 1] } } = {}) {
  const d = {
    calls: [], seen: [], bound: [], filed: [],
    async query(sql, params = []) {
      const f = flat(sql);
      d.seen.push(f); d.bound.push([f, params]);
      if (f.startsWith('INSERT INTO mcp_call_log')) { d.calls.push({ userId: params[1], tool: params[3], outcome: params[9], error: params[10] }); return [{ insertId: d.calls.length }, []]; }
      if (f.startsWith('UPDATE mcp_call_log SET outcome = ?')) { Object.assign(d.calls[params[4] - 1], { outcome: params[0], error: params[2] }); return [{}, []]; }
      if (f === 'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1') return [params[0] === 'mcp_snippets_enabled' && on !== null ? [{ value: on }] : [], []];
      if (f === 'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)') return [[], []];
      if (f === 'SELECT host FROM mcp_grants WHERE id = ? AND user_id = ? LIMIT 1') return [[{ host: 'app.example.test' }], []];
      if (/^SELECT GET_LOCK\(/.test(f)) return [[{ got: 1 }], []];
      if (/^SELECT RELEASE_LOCK\(/.test(f)) return [[{ r: 1 }], []];
      if (f.startsWith('SELECT id, tool, args FROM mcp_call_log')) return [[], []];
      if (f.startsWith('SELECT COUNT(*) AS n FROM mcp_snippets')) return [[{ n: 0 }], []];
      // the calling grant's own user, by the row: [user, user_type] per grant id
      if (f === KIND) { const k = kinds[params[0]]; return [k && k[0] === params[1] ? [{ user_type: k[1] }] : [], []]; }
      if (f === OWNED || f === OWNED_AI) return [replaceable ? [{ id: params[0] }] : [], []];
      if (f.startsWith('INSERT INTO mcp_snippets (user_id, grant_id, client_name, title, purpose, code, code_sha256, replaces_id)')) { d.filed.push(params); return [{ insertId: 31 }, []]; }
      if (f === 'SELECT id, replaces_id FROM mcp_snippets WHERE user_id = ?') return [[{ id: 31, replaces_id: null }], []];
      if (f === 'SELECT id, title, replaces_id, created_at, withdrawn_at, OCTET_LENGTH(code) AS bytes, code_sha256 FROM mcp_snippets WHERE grant_id = ? AND user_id = ? ORDER BY id DESC LIMIT ?') return [[], []];
      if (f === 'UPDATE mcp_snippets SET withdrawn_at = UTC_TIMESTAMP() WHERE id = ? AND grant_id = ? AND user_id = ? AND withdrawn_at IS NULL') return [{ affectedRows: 0 }, []];
      if (f === 'SELECT id, withdrawn_at FROM mcp_snippets WHERE id = ? AND grant_id = ? AND user_id = ? LIMIT 1') return [[], []];
      throw new Error('unexpected SQL: ' + f.slice(0, 160));
    },
    getConnection: async () => ({ query: (s, p) => d.query(s, p), release() {}, destroy() {} }),
  };
  return d;
}
const AI_AUTH = (levels = ['read']) => ({ type: 'jwt', userId: BOT, username: 'ai-1', user_type: 2, user_auth: 'authorized', roles: ['staff'], mcpGrant: { id: 41, clientId: 3, levels } });
const PERSON_AUTH = (levels = ['read']) => ({ type: 'jwt', userId: DANA, username: 'dana', user_type: 1, user_auth: 'authorized', roles: ['staff'], mcpGrant: { id: 42, clientId: 3, levels } });
const ctxOf = (db, auth) => ({ db, auth, ip: '198.51.100.9', userAgent: 'jest', headers: {}, connection: { clientName: 'Example AI' } });
const textOf = (r) => r.content[0].text;
const dataOf = (r) => { const t = textOf(r); return JSON.parse(t.slice(t.indexOf('{'))); };
const SNIPPETS = ['snippet_save', 'snippet_list', 'snippet_withdraw'];
const GOOD = { title: 'Close the Smith file', purpose: 'Sets the case status to Closed.', code: 'return 1;' };
const paramsOf = (db, stmt) => db.bound.filter((b) => b[0] === stmt).map((b) => b[1]);

beforeEach(() => { for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

describe('the list of a connection that acts as an AI user', () => {
  test('the three snippet tools are in it while the switch is exactly 1, as for a person; email_send is not', async () => {
    for (const [on, there] of [['1', true], ['0', false], ['true', false], [null, false]]) {
      const db = makeDb({ on });
      const c = ctxOf(db, AI_AUTH());
      const names = G.definitionsFor(c.auth, await G.readyFor(c)).map((t) => t.name);
      expect([on, SNIPPETS.map((n) => names.includes(n))]).toEqual([on, [there, there, there]]);
      expect(names).not.toContain('email_send');
      const p = ctxOf(makeDb({ on }), PERSON_AUTH());
      const pNames = G.definitionsFor(p.auth, await G.readyFor(p)).map((t) => t.name);
      expect(SNIPPETS.map((n) => pNames.includes(n))).toEqual([there, there, there]);
    }
    expect(SNIPPETS.map((n) => 'notForAi' in G.TOOLS.find((t) => t.name === n))).toEqual([false, false, false]);
    expect(G.TOOLS.find((t) => t.name === 'email_send').notForAi).toBe(A.NOT_FOR_AI_EMAIL);
  });

  test('switched off, a call by name is refused in the words a person\'s connection gets', async () => {
    for (const auth of [AI_AUTH(), PERSON_AUTH()]) {
      const c = ctxOf(makeDb({ on: '0' }), auth);
      const r = await G.callFor(c.auth, c, 'snippet_save', GOOD);
      expect([r.isError, textOf(r)]).toEqual([true, T.NOT_ENABLED]);
    }
  });
});

describe('snippet_save, snippet_list, snippet_withdraw through an AI user\'s connection', () => {
  test('files the row as the AI user on its own grant; the answer carries the AI note — a person\'s carries the note it always did', async () => {
    const db = makeDb();
    const c = ctxOf(db, AI_AUTH());
    const r = await G.callFor(c.auth, c, 'snippet_save', GOOD);
    expect(r.isError).toBeFalsy();
    expect(dataOf(r)).toEqual({ id: 31, version: 1, link: 'https://app.example.test/?snippet=31', note: T.SAVED_NOTE_AI });
    expect(db.filed.map((p) => p.slice(0, 5))).toEqual([[BOT, 41, 'Example AI', GOOD.title, GOOD.purpose]]);
    expect(db.calls).toEqual([{ userId: BOT, tool: 'snippet_save', outcome: 'ok', error: null }]);
    expect(paramsOf(db, 'SELECT host FROM mcp_grants WHERE id = ? AND user_id = ? LIMIT 1')).toEqual([[41, BOT]]);

    const pdb = makeDb();
    const p = ctxOf(pdb, PERSON_AUTH());
    expect(dataOf(await G.callFor(p.auth, p, 'snippet_save', GOOD)).note).toBe(T.SAVED_NOTE);
    expect(pdb.filed.map((x) => x.slice(0, 2))).toEqual([[DANA, 42]]);
    // the two notes: what each says of who opens the link
    expect(T.SAVED_NOTE_AI).toBe('Filed. NOTHING HAS RUN. This connection acts as an AI user, which cannot open the link: it opens in YisraCase for the superuser who approved this connection, and for people that superuser has named. Give the link to whoever asked for the code and say in plain words what it will do. It runs only if one of those people opens the link, reads it and presses Run themselves — as that person, with their own access, in the sealed box. You are not told whether it ran.');
    expect(T.SAVED_NOTE).toMatch(/^Filed\. NOTHING HAS RUN\. Give the person this link/);
    expect(T.SAVED_NOTE).not.toMatch(/AI user/);
  });

  test('`replaces`: an AI user\'s connection asks only for a snippet filed on a connection the same person approved; a person\'s asks what it always asked', async () => {
    const db = makeDb();
    const c = ctxOf(db, AI_AUTH());
    expect(dataOf(await G.callFor(c.auth, c, 'snippet_save', { ...GOOD, replaces: 12 })).id).toBe(31);
    expect([paramsOf(db, OWNED_AI), paramsOf(db, OWNED)]).toEqual([[[12, BOT, 41, BOT]], []]);
    expect(db.filed[0][7]).toBe(12);

    const no = makeDb({ replaceable: false });
    const cn = ctxOf(no, AI_AUTH());
    const refused = await G.callFor(cn.auth, cn, 'snippet_save', { ...GOOD, replaces: 12 });
    expect([refused.isError, textOf(refused), no.filed]).toEqual([true, T.NOT_FOUND_REPLACES, []]);

    const pdb = makeDb();
    const p = ctxOf(pdb, PERSON_AUTH());
    await G.callFor(p.auth, p, 'snippet_save', { ...GOOD, replaces: 12 });
    expect([paramsOf(pdb, OWNED), paramsOf(pdb, OWNED_AI)]).toEqual([[[12, DANA]], []]);
    // without `replaces` neither is sent, and the kind is not asked
    const plain = makeDb();
    const cp = ctxOf(plain, AI_AUTH());
    await G.callFor(cp.auth, cp, 'snippet_save', GOOD);
    expect([paramsOf(plain, OWNED), paramsOf(plain, OWNED_AI), paramsOf(plain, KIND)]).toEqual([[], [], []]);
  });

  test('which `replaces` rule applies is read from the grant\'s own user, never from the request: a call whose user_type is absent, or says person, still gets the AI rule', async () => {
    for (const claim of [undefined, null, 1, '1', 0]) {
      const db = makeDb();
      const auth = AI_AUTH();
      if (claim === undefined) delete auth.user_type; else auth.user_type = claim;
      const c = ctxOf(db, auth);
      const r = await G.callFor(c.auth, c, 'snippet_save', { ...GOOD, replaces: 12 });
      expect([claim, r.isError === true, db.filed.length]).toEqual([claim, false, 1]);
      expect([claim, paramsOf(db, KIND), paramsOf(db, OWNED_AI), paramsOf(db, OWNED)]).toEqual([claim, [[41, BOT]], [[12, BOT, 41, BOT]], []]);
    }
    // and the reverse: a person's grant is asked the person's rule whatever the request claims
    const pdb = makeDb();
    const p = ctxOf(pdb, { ...PERSON_AUTH(), user_type: 2 });
    await G.callFor(PERSON_AUTH(), p, 'snippet_save', { ...GOOD, replaces: 12 });
    expect([paramsOf(pdb, OWNED), paramsOf(pdb, OWNED_AI)]).toEqual([[[12, DANA]], []]);
  });

  test('a kind that cannot be read names nothing: no grant row of this user, or a NULL kind → refused, neither rule is asked, nothing is filed', async () => {
    for (const kinds of [{}, { 41: [DANA, 2] }, { 41: [BOT, null] }]) {
      const db = makeDb({ kinds });
      const c = ctxOf(db, AI_AUTH());
      const r = await G.callFor(c.auth, c, 'snippet_save', { ...GOOD, replaces: 12 });
      expect([JSON.stringify(kinds), r.isError, textOf(r), db.filed, paramsOf(db, OWNED), paramsOf(db, OWNED_AI)]).toEqual([JSON.stringify(kinds), true, T.NOT_FOUND_REPLACES, [], [], []]);
    }
    const S = require('../services/mcpSnippets');
    const db = makeDb();
    for (const bad of [['12', BOT, 41], [12, '9', 41], [12, BOT, [41]], [0, BOT, 41]]) expect([bad, await S.replaceable(db, ...bad)]).toEqual([bad, null]);
    expect(db.seen).toEqual([]);
  });

  test('list and withdraw bind the calling grant AND its user: what THIS connection filed, for an AI user as for a person', async () => {
    for (const [auth, user, grant] of [[AI_AUTH(), BOT, 41], [PERSON_AUTH(), DANA, 42]]) {
      const db = makeDb();
      const c = ctxOf(db, auth);
      expect(dataOf(await G.callFor(c.auth, c, 'snippet_list', {})).data).toEqual([]);
      const w = await G.callFor(c.auth, c, 'snippet_withdraw', { id: 5 });
      expect([w.isError, textOf(w)]).toEqual([true, T.NOT_FOUND]);
      expect(paramsOf(db, 'SELECT id, title, replaces_id, created_at, withdrawn_at, OCTET_LENGTH(code) AS bytes, code_sha256 FROM mcp_snippets WHERE grant_id = ? AND user_id = ? ORDER BY id DESC LIMIT ?')).toEqual([[grant, user, T.LIST_DEFAULT]]);
      expect(paramsOf(db, 'UPDATE mcp_snippets SET withdrawn_at = UTC_TIMESTAMP() WHERE id = ? AND grant_id = ? AND user_id = ? AND withdrawn_at IS NULL')).toEqual([[5, grant, user]]);
      expect(db.calls.map((x) => x.userId)).toEqual([user, user]);
    }
  });
});

describe('what it is told when it connects', () => {
  test('while it can file: who opens what it files — the approver and the people the approver named — in place of the owner sentence; a person\'s note is byte for byte what it was', () => {
    const ai = G.instructionsFor(AI_AUTH(), { filing: true });
    expect(ai).toContain(G.FILED_RUNS_AI);
    expect(ai).not.toContain(G.FILED_RUNS);
    expect(G.FILED_RUNS_AI).toBe('This connection acts as an AI user, which opens no link: a snippet it files opens in YisraCase for the superuser who approved this connection and for people that superuser has named, and one of them runs it as themselves. ');
    expect(ai).toContain(G.FILED_NOTE.replace(G.FILED_RUNS, G.FILED_RUNS_AI));
    const person = G.instructionsFor(PERSON_AUTH(), { filing: true });
    expect(person).toContain(G.FILED_NOTE);
    expect(G.FILED_NOTE).toContain('For now a filed snippet is run by a superuser, or by a person that superuser has named in YisraCase; its owner can always read it there. ');
    expect(G.FILED_NOTE.split(G.FILED_RUNS)).toHaveLength(2);
    expect(person).not.toMatch(/acts as an AI user/);
  });

  test('while it cannot file, the hand-off note is the one everyone gets', () => {
    for (const opts of [undefined, {}, { filing: false }, { filing: 'true' }]) {
      const ai = G.instructionsFor(AI_AUTH(), opts);
      expect(ai).toContain(G.HANDOFF_NOTE);
      expect(ai).not.toContain(G.FILED_RUNS_AI);
    }
  });
});
