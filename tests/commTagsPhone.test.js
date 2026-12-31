// tests/commTagsPhone.test.js
//
/**
 * Migadu-native T3 — tags on a phone conversation (services/commTagService.js,
 * services/phoneCommsService.js, routes/api.phoneComms.js).
 *   which   one firm line and one outside number; the same number on another
 *           line is another conversation;
 *   who     put on / take off / see: whoever can READ the line, and anyone's
 *           tag. The line is judged first, so a line that is not theirs answers
 *           the same whatever the number; a number the line has nothing with is
 *           a 404; an API key 403; a read-only View-as sees and changes none; a
 *           connected AI app and a sealed code run as the table below says;
 *   reads   both lists and both threads carry the tags; All numbers merges
 *           those of the lines the CALLER reads; ?tag_id= narrows both lists
 *           with the search, Texts and the cursor; a failed lookup leaves the
 *           texts.
 * The REAL routers and services over tests/helpers/phoneSPHWorld.js; the
 * statements run on MySQL in tests/commTagsPhone.mysql.test.js (gated).
 * Run: npx jest tests/commTagsPhone.test.js
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'comm-tags-phone-test-secret';
process.env.INTERNAL_API_KEY = 'yci_comm_tags_phone_internal';

const express = require('express');
const jwt = require('jsonwebtoken');
const { makeWorld, SPH_SEED } = require('./helpers/phoneSPHWorld');

const SS = 1; const SB = 5; const SU = 6; const RENA = 22; const NOBODY = 9; const SENDER = 7;   // SS an attorney: reads every line

let W; let S;
const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.db = W.db; next(); });
app.use(require('../routes/api.phoneComms'));
let server; let base;
beforeAll(async () => { await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); }); base = `http://127.0.0.1:${server.address().port}`; });
afterAll(async () => { await new Promise((r) => server.close(r)); });
beforeEach(() => {
  for (const m of ['log', 'error', 'warn']) jest.spyOn(console, m).mockImplementation(() => {});
  W = makeWorld();
  S = SPH_SEED(W);
  W.grant(SB, 1, { can_read: 1 }); W.grant(RENA, 6, { can_read: 1 }); W.grant(SENDER, 1, { can_send: 1 });
  W.T.comm_tags.push({ id: 1, name: 'Urgent', colour: 'red' }, { id: 2, name: 'Billing', colour: 'blue' });
});
afterEach(() => jest.restoreAllMocks());

async function call(method, url, user, body, claims = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (user === 'key') headers['x-api-key'] = process.env.INTERNAL_API_KEY;
  else if (user) headers.Authorization = `Bearer ${jwt.sign({ sub: String(user), username: `u${user}`, user_auth: 'authorized', roles: [], aud: 'staff', ...claims }, process.env.JWT_SECRET)}`;
  const r = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
}
const at = (line, party, tail = '') => `/api/phone-lines/${line}/conversations/${party}/tags${tail}`;
const put = (user, line, party, tag_id = 1) => call('POST', at(line, party), user, { tag_id });
const take = (user, line, party, tag = 1) => call('DELETE', at(line, party, `/${tag}`), user);
const names = (r) => (r.json.tags || []).map((t) => t.name);
const listed = async (user, line, qs = '') => Object.fromEntries((await call('GET', `/api/phone-lines/${line}/conversations${qs}`, user)).json.conversations.map((c) => [c.other_party, c.tags && c.tags.map((t) => t.name)]));
const tagSql = () => W.statements.filter((s) => /comm_tag/.test(s.sql));

describe('who, and which conversation', () => {
  test('a reader puts one on, another reader of the line sees it, with who, and takes it off; the same number on another line is another conversation', async () => {
    const r = await put(SB, 1, S.P1);
    expect([r.status, r.json]).toEqual([200, {
      status: 'success', line_id: 1, other_party: S.P1, changed: true,
      tags: [{ id: 1, name: 'Urgent', colour: 'red', by: { id: SB, name: 'Shoshana', initials: null }, at: expect.any(String) }],
      history: [{ action: 'set', tag: 'Urgent', by: { id: SB, name: 'Shoshana', initials: null }, at: expect.any(String) }],
    }]);
    expect(W.T.comm_tag_links).toMatchObject([{ kind: 'phone', conv_key: `${S.L1}|${S.P1}`, tag_id: 1, set_by: SB }]);
    expect(names(await call('GET', at(1, S.P1), SS))).toEqual(['Urgent']);
    expect(names(await call('GET', at(6, S.P1), SS))).toEqual([]);
    expect(names(await call('GET', at(1, S.P2), SS))).toEqual([]);
    const other = await take(SS, 6, S.P1);
    expect([other.status, other.json.changed, W.T.comm_tag_links.length]).toEqual([200, false, 1]);
    const off = await take(SS, 1, S.P1);
    expect([off.status, off.json.changed, off.json.tags, off.json.history.map((e) => [e.action, e.by.id])]).toEqual([200, true, [], [['removed', SS], ['set', SB]]]);
    expect(W.T.comm_tag_links).toEqual([]);
    await put(SS, 1, S.P1);                                    // the one who took it off is the caller, whoever that is
    expect((await take(SB, 1, S.P1)).json.history[0]).toEqual({ action: 'removed', tag: 'Urgent', by: { id: SB, name: 'Shoshana', initials: null }, at: expect.any(String) });
  });

  test('a line that is not theirs: one answer whatever the number, on all three routes; send without read 403; an API key 403; not signed in 401; nothing written', async () => {
    await put(SS, 6, S.P1);
    const before = JSON.stringify([W.T.comm_tag_links, W.T.comm_tag_events]);
    W.statements.length = 0;
    for (const [method, tail, body] of [['GET', ''], ['POST', '', { tag_id: 2 }], ['DELETE', '/1']]) {
      const by = (who, line, party) => call(method, at(line, party, tail), who, body);
      const hidden = await by(SB, 6, S.P1);                    // a conversation that is there, and tagged
      expect([method, hidden]).toEqual([method, { status: 404, json: { status: 'error', message: 'Phone line not found' } }]);
      for (const [who, line, party] of [[SB, 6, '3135559999'], [SB, 6, 'nonsense'], [SB, 99, S.P1], [NOBODY, 1, S.P1], [SU, 99, S.P1]]) {
        expect([method, who, line, party, await by(who, line, party)]).toEqual([method, who, line, party, hidden]);
      }
      const sender = await by(SENDER, 1, S.P1);
      expect([method, sender.status, sender]).toEqual([method, 403, await by(SENDER, 1, '3135559999')]);
      expect((await by('key', 1, S.P1)).status).toBe(403);
      expect((await by(null, 1, S.P1)).status).toBe(401);
    }
    expect(tagSql()).toEqual([]);
    expect(JSON.stringify([W.T.comm_tag_links, W.T.comm_tag_events])).toBe(before);
  });

  test('a read-only View-as sees the tags and changes none; a live one acts as the person', async () => {
    const act = { view_as: true, act: { sub: '6', username: 'root' } };
    expect((await call('GET', at(1, S.P1), SB, undefined, act)).status).toBe(200);
    expect((await call('POST', at(1, S.P1), SB, { tag_id: 1 }, act)).status).toBe(403);
    expect((await call('DELETE', at(1, S.P1, '/1'), SB, undefined, act)).status).toBe(403);
    expect(W.T.comm_tag_links).toEqual([]);
    expect((await call('POST', at(1, S.P1), SB, { tag_id: 1 }, { ...act, view_as_mode: 'live' })).status).toBe(200);
    expect(W.T.comm_tag_links[0].set_by).toBe(SB);
  });

  test('only a conversation the line has: nothing with that number, or only what the filters caught, is a 404 with no word about tags', async () => {
    for (const party of ['3135559999', S.P3]) {                // P3: one suppressed text
      W.statements.length = 0;
      for (const r of [await call('GET', at(1, party), SS), await put(SS, 1, party), await take(SS, 1, party)]) {
        expect([party, r]).toEqual([party, { status: 404, json: { status: 'error', message: 'Conversation not found' } }]);
      }
      expect(tagSql()).toEqual([]);
    }
    expect((await put(SS, 1, '22395')).status).toBe(200);      // a short code is a number like another
    expect((await put(SS, 1, S.L3)).status).toBe(200);         // and so is the firm's own other line
  });

  test('"all" is not a line: there is no tag route on All numbers', async () => {
    for (const r of [await call('GET', at('all', S.P1), SS), await put(SS, 'all', S.P1), await take(SS, 'all', S.P1)]) expect(r.status).toBe(400);
    expect(W.T.comm_tag_links).toEqual([]);
  });

  test('the key is two numbers in digits, so the bar is never part of either', () => {
    const { conversationOfPhone } = require('../services/commTagService');
    expect(conversationOfPhone({ line_number: '2485551000', other_party: '3135550001' })).toEqual({ kind: 'phone', key: '2485551000|3135550001' });
    for (const [line_number, other_party] of [['248|5551000', '3135550001'], ['2485551000', '313|5550001'], [null, '3135550001'], ['2485551000', null], ['2485551000', '']]) {
      expect(() => conversationOfPhone({ line_number, other_party })).toThrow('two numbers in digits');
    }
  });

  test('typed before any SQL about it: the line, the number, the tag', async () => {
    for (const line of ['abc', '0', '1.5', '1,6']) expect([line, (await put(SS, line, S.P1)).status]).toEqual([line, 400]);
    for (const party of ['12', '+13135550001', '3135550001%7C', '3135550001%20', 'x'.repeat(8)]) expect([party, (await put(SS, 1, party)).status]).toEqual([party, 400]);
    for (const v of [[1], { a: 1 }, 1.5, '1 OR 1', '', 0, true, null]) {
      W.statements.length = 0;
      expect([v, (await put(SS, 1, S.P1, v)).status, tagSql()]).toEqual([v, 400, []]);
    }
    for (const body of [[1], {}]) expect((await call('POST', at(1, S.P1), SS, body)).status).toBe(400);
    expect((await take(SS, 1, S.P1, 'x')).status).toBe(400);
    expect(await put(SS, 1, S.P1, 99)).toEqual({ status: 404, json: { status: 'error', message: 'There is no such tag' } });
    expect(W.T.comm_tag_links).toEqual([]);
  });

  test('again changes nothing: 200, the first person stays, no history; a write that fails leaves nothing behind', async () => {
    await put(SB, 1, S.P1);
    const again = await put(SS, 1, S.P1);
    expect([again.status, again.json.changed, again.json.tags[0].by.id, again.json.history.length]).toEqual([200, false, SB, 1]);
    expect((await take(SB, 1, S.P1, 2)).json.changed).toBe(false);
    const real = W.db.getConnection;
    W.db.getConnection = async () => { const c = await real(); return { ...c, query: async (sql, p) => { if (/comm_tag_events/.test(sql)) throw Object.assign(new Error('no such table'), { code: 'ER_NO_SUCH_TABLE' }); return c.query(sql, p); } }; };
    expect((await put(SB, 1, S.P2)).status).toBe(500);
    expect(W.T.comm_tag_links).toHaveLength(1);
  });
});

describe('the lists', () => {
  test('a line\'s own list: each row its conversation\'s tags by name, one statement for the page; the call log has none', async () => {
    await put(SS, 1, S.P1); await put(SS, 1, S.P1, 2); await put(SS, 6, S.P2);
    W.statements.length = 0;
    expect(await listed(SB, 1)).toEqual({ [S.P1]: ['Billing', 'Urgent'], 22395: [], [S.L3]: [], [S.P2]: [] });
    expect(tagSql()).toHaveLength(1);
    const row = (await call('GET', '/api/phone-lines/1/conversations', SB)).json.conversations.find((c) => c.other_party === S.P1);
    expect(row.tags).toEqual([{ id: 2, name: 'Billing', colour: 'blue', line_ids: [1] }, { id: 1, name: 'Urgent', colour: 'red', line_ids: [1] }]);
    W.statements.length = 0;
    for (const line of [1, 'all']) expect((await call('GET', `/api/phone-lines/${line}/calls`, SS)).json.calls.some((c) => 'tags' in c)).toBe(false);
    expect(tagSql()).toEqual([]);
  });

  test('All numbers: the tags of every line the CALLER reads, each once with its lines; another line\'s tag is never shown', async () => {
    await put(SS, 1, S.P1); await put(SS, 6, S.P1); await put(SS, 6, S.P1, 2); await put(SS, 6, S.P4, 2);
    W.statements.length = 0;
    const all = (await call('GET', '/api/phone-lines/all/conversations', SS)).json.conversations;
    expect(tagSql()).toHaveLength(1);
    expect(all.find((c) => c.other_party === S.P1).tags).toEqual([{ id: 2, name: 'Billing', colour: 'blue', line_ids: [6] }, { id: 1, name: 'Urgent', colour: 'red', line_ids: [1, 6] }]);
    expect(await listed(SB, 'all')).toEqual({ [S.P1]: ['Urgent'], 22395: [], [S.P2]: [] });
    expect(await listed(RENA, 'all')).toEqual({ [S.P1]: ['Billing', 'Urgent'], [S.P2]: [], [S.P4]: ['Billing'] });
    // Texts: the lines the row merges are those it has a text on
    expect(await listed(SS, 'all', '?kind=sms')).toEqual({ [S.P1]: ['Urgent'], 22395: [], [S.P2]: [] });
  });

  test('tag = X on a line: only its conversations; with a search, Texts and an unknown tag', async () => {
    await put(SS, 1, S.P1); await put(SS, 1, S.P2); await put(SS, 1, '22395', 2); await put(SS, 6, S.P4);
    expect(Object.keys(await listed(SB, 1, '?tag_id=1')).sort()).toEqual([S.P1, S.P2]);
    expect(Object.keys(await listed(SB, 1, '?tag_id=2'))).toEqual(['22395']);
    expect(Object.keys(await listed(SB, 1, '?tag_id=1&q=Pat%20One'))).toEqual([S.P1]);
    expect(Object.keys(await listed(SB, 1, `?tag_id=1&q=${S.P2}`))).toEqual([S.P2]);
    expect(Object.keys(await listed(RENA, 6, '?tag_id=1&kind=sms'))).toEqual([]);      // tagged, but only calls
    expect(Object.keys(await listed(RENA, 6, '?tag_id=1'))).toEqual([S.P4]);
    expect(await listed(SB, 1, '?tag_id=99')).toEqual({});
    expect(Object.keys(await listed(SB, 1, '?tag_id='))).toHaveLength(4);
    const full = (await call('GET', '/api/phone-lines/1/conversations', SB)).json.conversations.find((c) => c.other_party === S.P1);
    const narrowed = (await call('GET', '/api/phone-lines/1/conversations?tag_id=1', SB)).json.conversations.find((c) => c.other_party === S.P1);
    expect(narrowed).toEqual(full);                                                    // the same row: count, last, lines
  });

  test('tag = X on All numbers: a number shows when ANY line the caller reads has it, whole; a tag on a line they cannot read brings nothing', async () => {
    await put(SS, 6, S.P1);
    expect(await listed(SB, 'all', '?tag_id=1')).toEqual({});
    const mine = (await call('GET', '/api/phone-lines/all/conversations?tag_id=1', SS)).json.conversations;
    expect(mine.map((c) => [c.other_party, c.line_ids, c.count])).toEqual([[S.P1, [1, 6], 4]]);
    expect(await listed(NOBODY, 'all', '?tag_id=1')).toEqual({});
    expect((await call('GET', '/api/phone-lines/6/conversations?tag_id=1', SB)).status).toBe(404);
  });

  test('tag = X pages like the list, on a line and on All numbers: no row lost or shown twice', async () => {
    const tagged = [];
    for (let i = 0; i < 9; i++) { const n = `734555010${i}`; W.sms(S.L1, n); if (i % 2) { await put(SS, 1, n); tagged.unshift(n); } }
    for (const line of [1, 'all']) {
      const seen = []; let cursor = '';
      for (let page = 0; page < 10; page++) {
        const r = (await call('GET', `/api/phone-lines/${line}/conversations?tag_id=1&limit=2${cursor && `&cursor=${encodeURIComponent(cursor)}`}`, SS)).json;
        seen.push(...r.conversations.map((c) => c.other_party)); cursor = r.next_cursor;
        if (!cursor) break;
      }
      expect([line, seen]).toEqual([line, tagged]);
    }
  });

  test('a filter value that is not one id is a 400 before any read of the texts', async () => {
    for (const line of [1, 'all']) for (const qs of ['?tag_id=1&tag_id=2', '?tag_id[a]=1', '?tag_id=x', '?tag_id=1.5']) {
      W.statements.length = 0;
      expect([line, qs, (await call('GET', `/api/phone-lines/${line}/conversations${qs}`, SS)).status]).toEqual([line, qs, 400]);
      expect(W.statements.filter((s) => /phone_event_log/.test(s.sql))).toEqual([]);
    }
  });
});

describe('an open conversation', () => {
  test('its newest page carries the tags, with who, when and the lines; an older page none; a number with nothing yet none', async () => {
    await put(SB, 1, S.P1); await put(SS, 6, S.P1); await put(SS, 6, S.P1, 2);
    const one = (await call('GET', `/api/phone-lines/1/conversations/${S.P1}`, SB)).json;
    expect(one.tags).toEqual([{ id: 1, name: 'Urgent', colour: 'red', by: { id: SB, name: 'Shoshana', initials: null }, at: expect.any(String), line_ids: [1] }]);
    const all = (await call('GET', `/api/phone-lines/all/conversations/${S.P1}`, SS)).json;
    expect(all.tags.map((t) => [t.name, t.by.id, t.line_ids])).toEqual([['Billing', SS, [6]], ['Urgent', SB, [1, 6]]]);
    expect((await call('GET', `/api/phone-lines/all/conversations/${S.P1}`, SB)).json.tags.map((t) => [t.name, t.line_ids])).toEqual([['Urgent', [1]]]);
    for (const line of [1, 'all']) {
      const page = (await call('GET', `/api/phone-lines/${line}/conversations/${S.P1}?limit=1`, SS)).json;
      const older = (await call('GET', `/api/phone-lines/${line}/conversations/${S.P1}?limit=1&cursor=${encodeURIComponent(page.next_cursor)}`, SS)).json;
      expect([line, page.tags.length > 0, 'tags' in older]).toEqual([line, true, false]);
      expect((await call('GET', `/api/phone-lines/${line}/conversations/3135559999`, SS)).json).toMatchObject({ messages: [], tags: [] });
    }
  });

  test('only the lines the number still has something on: a tag left on a pair whose events were all caught by the filters is not shown', async () => {
    await put(SS, 1, S.P1); await put(SS, 6, S.P1); await put(SS, 6, S.P1, 2);
    const hide = (line) => W.T.phone_event_log.filter((e) => e.other_party === S.P1 && [e.from_number, e.to_number].includes(line)).forEach((e) => { e.suppressed = 1; });
    const lineOf = (id) => W.T.phone_lines.find((l) => l.id === id).phone_number;
    const open = async (line) => (await call('GET', `/api/phone-lines/${line}/conversations/${S.P1}`, SS)).json;
    hide(lineOf(6));
    expect(W.T.comm_tag_links).toHaveLength(3);
    expect(await open(6)).toMatchObject({ messages: [], tags: [] });
    const all = await open('all');
    expect([all.messages.length > 0, all.line_ids, all.tags.map((x) => [x.name, x.line_ids])]).toEqual([true, [1], [['Urgent', [1]]]]);
    hide(lineOf(1));
    expect(await open(1)).toMatchObject({ messages: [], tags: [] });
    expect(await open('all')).toMatchObject({ messages: [], tags: [] });
  });

  test('a failed lookup leaves the texts as they were, and says so in the log; the filter then fails out loud', async () => {
    const real = W.db.query;
    W.db.query = async (sql, p) => { if (/comm_tag/.test(sql)) throw Object.assign(new Error('gone'), { code: 'ER_NO_SUCH_TABLE' }); return real(sql, p); };
    for (const line of [1, 'all']) {
      const list = await call('GET', `/api/phone-lines/${line}/conversations`, SS);
      expect([line, list.status, list.json.conversations.length > 0, list.json.conversations[0].tags]).toEqual([line, 200, true, undefined]);
      const thread = await call('GET', `/api/phone-lines/${line}/conversations/${S.P1}`, SS);
      expect([line, thread.status, thread.json.messages.length > 0, thread.json.tags]).toEqual([line, 200, true, undefined]);
      expect((await call('GET', `/api/phone-lines/${line}/conversations?tag_id=1`, SS)).status).toBe(500);
    }
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('[commTags]'), 'ER_NO_SUCH_TABLE', 'gone');
  });
});

describe('the callers that are not a person at the keyboard', () => {
  const rule = require('../lib/mcpGrantRule');
  const rules = require('../lib/codeRunRules');
  const cat = require('../lib/routeCatalog').catalogFor(app);
  const row = (method, path) => cat.rows.find((r) => r.method === method && r.path === path);
  // route, on the wire: Casey { tier, proposable } or autoGet · a connection holding read / read+write · a sealed code run
  test.each([
    ['GET', '/api/phone-lines/:id/conversations/:party/tags', '/api/phone-lines/1/conversations/3135550001/tags', { autoGet: true }, [true, true], null],
    ['POST', '/api/phone-lines/:id/conversations/:party/tags', '/api/phone-lines/1/conversations/3135550001/tags', { tier: 1, proposable: true }, [false, true], 'ordinary'],
    ['DELETE', '/api/phone-lines/:id/conversations/:party/tags/:tagId', '/api/phone-lines/1/conversations/3135550001/tags/2', { tier: 2, proposable: true }, [false, false], 'ordinary'],
  ])('%s %s', (method, path, url, casey, [read, write], run) => {
    expect(row(method, path)).toMatchObject({ authClass: 'staff', ...casey });
    expect([rule.grantMayCall(['read'], method, url, cat).ok, rule.grantMayCall(['read', 'write'], method, url, cat).ok]).toEqual([read, write]);
    if (run) expect([rules.classify(method, url), require('../lib/codeRunOrdinary').listed(method, url)]).toEqual([{ verdict: run, path: url }, true]);
  });
});
