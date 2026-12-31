// tests/commTags.test.js
//
/**
 * Migadu-native T2 — tags on an email conversation (services/commTagService.js,
 * routes/api.commTags.js, routes/api.mail.js).
 *   who     put on / take off / see: whoever can READ a message of the
 *           conversation, and anyone's tag; no read = one 404, whether the
 *           message exists or not; an API key 403; a read-only View-as 403;
 *           adding to the shared list: any signed-in person, 20 in 10 minutes;
 *           a connected AI app and a sealed code run as the tables below say;
 *   values  ids and names are judged before any SQL: an array or an object is a 400;
 *   what    on the conversation, not the message; no key = the message alone;
 *           a repeat changes nothing and writes no history;
 *   reads   the list and the reader carry the tags; a failed lookup leaves the
 *           mail; the filter narrows inside what the person can read.
 * The REAL routers and services over tests/helpers/mailboxS2World.js; the
 * statements run on MySQL in tests/commTags.mysql.test.js (gated).
 * Run: npx jest tests/commTags.test.js
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'comm-tags-test-secret';
process.env.INTERNAL_API_KEY = 'yci_comm_tags_internal';
process.env.EMAIL_DOMAINS = 'firm.test';

const express = require('express');
const jwt = require('jsonwebtoken');
const { makeWorld } = require('./helpers/mailboxS2World');
const { PALETTE, TAGS_MAX } = require('../services/commTagService');

const SS = 1; const READER = 5; const OTHER = 6; const NOBODY = 9;   // SS an attorney: reads every box

let W;
const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.db = W.db; next(); });
const listRoutes = require('../routes/api.commTags');
app.use(listRoutes);
app.use(require('../routes/api.mail'));
let server; let base;
beforeAll(async () => { await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); }); base = `http://127.0.0.1:${server.address().port}`; });
afterAll(async () => { await new Promise((r) => server.close(r)); });
beforeEach(() => {
  for (const m of ['log', 'error', 'warn']) jest.spyOn(console, m).mockImplementation(() => {});
  listRoutes._resetCreateLimit();
  W = makeWorld();
  W.user(SS, { roles: 'staff,attorney' }); W.user(READER, { roles: 'staff' }); W.user(OTHER, { roles: 'staff' }); W.user(NOBODY, { roles: 'staff' });
  W.mailbox(1); W.mailbox(2);
  W.grant(READER, 1, { read: 1 }); W.grant(OTHER, 2, { read: 1 });
  W.message(101, { thread_key: 'root@x.test', message_id: 'root@x.test' });
  W.message(102, { thread_key: 'root@x.test', message_id: 'reply@x.test' });
  W.message(103);
  W.message(104, { thread_key: null, message_id: null });
  W.message(105, { thread_key: null, message_id: null });
  W.message(201, { mailbox_id: 2, thread_key: 'Root@x.test', message_id: 'other@x.test' });   // the same conversation in a box READER cannot open
  W.message(202, { mailbox_id: 2 });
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
const put = (user, id, tag_id = 1) => call('POST', `/api/mail/messages/${id}/tags`, user, { tag_id });
const take = (user, id, tag = 1) => call('DELETE', `/api/mail/messages/${id}/tags/${tag}`, user);
const names = (r) => r.json.tags.map((t) => t.name);
const listed = async (user, qs = '') => Object.fromEntries((await call('GET', `/api/mail/messages${qs}`, user)).json.messages.map((m) => [m.id, m.tags && m.tags.map((t) => t.name)]));

describe('a conversation\'s tags: who', () => {
  test('a reader puts one on, another reader of the conversation sees it, with who, and takes it off', async () => {
    const r = await put(READER, 101);
    expect([r.status, r.json]).toEqual([200, {
      status: 'success', id: 101, thread_key: 'root@x.test', changed: true,
      tags: [{ id: 1, name: 'Urgent', colour: 'red', by: { id: READER, name: 'User 5', initials: 'U5' }, at: expect.any(String) }],
      history: [{ action: 'set', tag: 'Urgent', by: { id: READER, name: 'User 5', initials: 'U5' }, at: expect.any(String) }],
    }]);
    // OTHER reads the same conversation through box 2 only
    expect(names(await call('GET', '/api/mail/messages/201/tags', OTHER))).toEqual(['Urgent']);
    const off = await take(OTHER, 201);
    expect([off.status, off.json.changed, off.json.tags]).toEqual([200, true, []]);
    expect(off.json.history.map((e) => [e.action, e.by.id])).toEqual([['removed', OTHER], ['set', READER]]);
    expect(W.T.comm_tag_links).toEqual([]);
  });

  test('no read, or no such message: the same 404 on all three routes, and nothing is written; an API key 403; not signed in 401', async () => {
    await put(SS, 202);
    const before = JSON.stringify([W.T.comm_tag_links, W.T.comm_tag_events]);
    for (const [method, tail, body] of [['GET', '/tags'], ['POST', '/tags', { tag_id: 2 }], ['DELETE', '/tags/1']]) {
      const at = (id, who) => call(method, `/api/mail/messages/${id}${tail}`, who, body);
      const hidden = await at(202, READER);
      expect([method, hidden]).toEqual([method, { status: 404, json: { status: 'error', message: 'Message not found' } }]);
      expect(await at(999, READER)).toEqual(hidden);
      expect(await at(101, NOBODY)).toEqual(hidden);
      expect((await at(101, 'key')).status).toBe(403);
      expect((await at(101, null)).status).toBe(401);
    }
    expect(JSON.stringify([W.T.comm_tag_links, W.T.comm_tag_events])).toBe(before);
  });

  test('a read-only View-as sees the tags and changes none; a live one acts as the person', async () => {
    const act = { view_as: true, act: { sub: '7', username: 'root' } };
    expect((await call('GET', '/api/mail/messages/101/tags', READER, undefined, act)).status).toBe(200);
    for (const [m, url, body] of [['POST', '/api/mail/messages/101/tags', { tag_id: 1 }], ['DELETE', '/api/mail/messages/101/tags/1'], ['POST', '/api/comm-tags', { name: 'x', colour: 'red' }]]) {
      expect([m, url, (await call(m, url, READER, body, act)).status]).toEqual([m, url, 403]);
    }
    expect([W.T.comm_tag_links, W.T.comm_tags.length]).toEqual([[], 2]);
    expect((await call('POST', '/api/mail/messages/101/tags', READER, { tag_id: 1 }, { ...act, view_as_mode: 'live' })).status).toBe(200);
    expect(W.T.comm_tag_links[0].set_by).toBe(READER);
  });

  test('the message id is judged before any SQL about it', async () => {
    for (const id of ['abc', '0', '1.5', '101,102']) expect([id, (await put(READER, id)).status]).toEqual([id, 400]);
  });
});

describe('a conversation\'s tags: what', () => {
  test('on the conversation: every message of it, whatever the letter case of the key; no other', async () => {
    await put(READER, 102);
    expect(names(await call('GET', '/api/mail/messages/101/tags', READER))).toEqual(['Urgent']);
    expect(names(await call('GET', '/api/mail/messages/103/tags', READER))).toEqual([]);
    expect(W.T.comm_tag_links).toMatchObject([{ kind: 'email', conv_key: 'root@x.test' }]);
    const thread = await call('GET', '/api/mail/threads/root%40x.test', READER);
    expect(thread.json.tags).toEqual([{ id: 1, name: 'Urgent', colour: 'red', by: { id: READER, name: 'User 5', initials: 'U5' }, at: expect.any(String) }]);
  });

  test('a message with no thread key is a conversation of its own', async () => {
    const r = await put(READER, 104);
    expect(r.json.thread_key).toBeNull();
    expect(W.T.comm_tag_links).toMatchObject([{ kind: 'message', conv_key: '104' }]);
    expect(await listed(READER)).toEqual({ 101: [], 102: [], 103: [], 104: ['Urgent'], 105: [] });
    expect(names(await call('GET', '/api/mail/messages/104', READER))).toEqual(['Urgent']);
    expect((await call('GET', '/api/mail/messages/105', READER)).json.tags).toEqual([]);
    W.message(107, { thread_key: '' }); W.message(108, { thread_key: '' });       // blank is no key: never one conversation of all of them
    await put(READER, 107);
    expect(await listed(READER)).toMatchObject({ 107: ['Urgent'], 108: [] });
  });

  test('a message whose thread key is the digits of another\'s id is not that conversation', async () => {
    W.message(106, { thread_key: '104' });
    await put(READER, 106);
    expect(await listed(READER)).toMatchObject({ 104: [], 106: ['Urgent'] });
  });

  test('again changes nothing: 200, the first person stays, no history; so does taking off one that is not there', async () => {
    await put(READER, 101);
    const again = await put(OTHER, 201);
    expect([again.status, again.json.changed, again.json.tags[0].by.id, again.json.history.length]).toEqual([200, false, READER, 1]);
    const none = await take(READER, 101, 2);
    expect([none.status, none.json.changed, none.json.history.length]).toEqual([200, false, 1]);
    expect(W.T.comm_tag_events).toHaveLength(1);
  });

  test('typed before any SQL about a tag: a list, an object, a fraction, nothing; a tag that is not there is a 404', async () => {
    for (const v of [[1], { a: 1 }, 1.5, '1 OR 1', '', 0, -1, true, null]) {
      W.statements.length = 0;
      expect([v, (await put(READER, 101, v)).status]).toEqual([v, 400]);
      expect(W.statements.filter((s) => /comm_tag/.test(JSON.stringify(s)))).toEqual([]);
    }
    for (const body of [[1], {}]) expect((await call('POST', '/api/mail/messages/101/tags', READER, body)).status).toBe(400);
    expect((await take(READER, 101, 'x')).status).toBe(400);
    expect(await put(READER, 101, 99)).toEqual({ status: 404, json: { status: 'error', message: 'There is no such tag' } });
    expect((await take(READER, 101, 99)).status).toBe(404);
    expect(W.T.comm_tag_links).toEqual([]);
  });

  test('a write that fails is an error the person sees, and leaves nothing behind', async () => {
    const real = W.db.getConnection;
    W.db.getConnection = async () => { const c = await real(); return { ...c, query: async (sql, p) => { if (/comm_tag_events/.test(sql)) throw Object.assign(new Error('no such table'), { code: 'ER_NO_SUCH_TABLE' }); return c.query(sql, p); } }; };
    expect(await put(READER, 101)).toEqual({ status: 500, json: { status: 'error', message: 'Mail request failed' } });
    expect(W.T.comm_tag_links).toEqual([]);
  });

  test('a deadlock victim is run again once', async () => {
    const real = W.db.getConnection; let hit = 0;
    W.db.getConnection = async () => { const c = await real(); return { ...c, query: async (sql, p) => { if (/FOR UPDATE/.test(sql) && hit++ === 0) throw Object.assign(new Error('Deadlock'), { code: 'ER_LOCK_DEADLOCK' }); return c.query(sql, p); } }; };
    expect((await put(READER, 101)).json.changed).toBe(true);
    expect(W.T.comm_tag_events).toHaveLength(1);
  });
});

describe('the list and its filter', () => {
  const tagOnly = (id) => `?tag_id=${id}`;
  test('each row carries its conversation\'s tags by name; one statement for the page', async () => {
    await put(READER, 101); await put(READER, 101, 2); await put(READER, 104);
    W.statements.length = 0;
    expect(await listed(READER)).toEqual({ 101: ['Billing', 'Urgent'], 102: ['Billing', 'Urgent'], 103: [], 104: ['Urgent'], 105: [] });
    expect(W.statements.filter((s) => /comm_tag/.test(JSON.stringify(s)))).toHaveLength(1);
    const row = (await call('GET', '/api/mail/messages', READER)).json.messages.find((m) => m.id === 104);
    expect(row.tags).toEqual([{ id: 1, name: 'Urgent', colour: 'red' }]);
  });

  test('tag = X: only its conversations, only those the person can read; with another filter; none for an unknown tag', async () => {
    await put(SS, 101); await put(SS, 202); await put(SS, 104); await put(SS, 103, 2);
    expect(Object.keys(await listed(READER, tagOnly(1)))).toEqual(['101', '102', '104']);
    expect(Object.keys(await listed(OTHER, tagOnly(1)))).toEqual(['201', '202']);
    expect(await listed(NOBODY, tagOnly(1))).toEqual({});
    expect(Object.keys(await listed(READER, `${tagOnly(1)}&q=Subject 102`))).toEqual(['102']);
    expect(Object.keys(await listed(READER, tagOnly(2)))).toEqual(['103']);
    expect(await listed(READER, tagOnly(99))).toEqual({});
    expect(Object.keys(await listed(READER, '?tag_id='))).toHaveLength(5);
    // a mailbox named in the request that is not theirs only narrows
    expect(await listed(READER, `${tagOnly(1)}&mailbox_ids=2`)).toEqual({});
  });

  test('tag = X pages like the list: no row lost or shown twice', async () => {
    for (let id = 300; id < 307; id++) { W.message(id); if (id % 2) await put(SS, id); }
    const seen = []; let cursor = '';
    for (let page = 0; page < 10; page++) {
      const r = (await call('GET', `/api/mail/messages?tag_id=1&limit=2${cursor && `&cursor=${encodeURIComponent(cursor)}`}`, READER)).json;
      seen.push(...r.messages.map((m) => m.id)); cursor = r.next_cursor;
      if (!cursor) break;
    }
    expect(seen).toEqual([305, 303, 301]);
  });

  test('a filter value that is not one id is a 400, in the query and in a saved view; Mark all read keeps to it', async () => {
    for (const qs of ['?tag_id=1&tag_id=2', '?tag_id[a]=1', '?tag_id=x', '?tag_id=1.5']) expect([qs, (await call('GET', `/api/mail/messages${qs}`, READER)).status]).toEqual([qs, 400]);
    expect((await call('POST', '/api/mail/views', READER, { name: 'v', filters: { tag_id: [1] } })).status).toBe(400);
    const v = await call('POST', '/api/mail/views', READER, { name: 'Urgent ones', filters: { tag_id: '1', unread_only: true } });
    expect([v.status, v.json.view.filters]).toEqual([201, { tag_id: 1, unread_only: true }]);
    await put(READER, 103);
    expect(Object.keys(await listed(READER, `?view=${v.json.view.id}`))).toEqual(['103']);
    expect((await call('GET', '/api/mail/views/counts', READER)).json.counts).toEqual({ [v.json.view.id]: 1 });
    expect((await call('POST', '/api/mail/read', READER, { all: true, filters: { tag_id: 1 } })).json.marked).toBe(1);
  });

  test('a failed lookup leaves the mail as it was, and says so in the log; the filter then fails out loud', async () => {
    const real = W.db.query;
    W.db.query = async (sql, p) => { if (/comm_tag/.test(sql)) throw Object.assign(new Error('gone'), { code: 'ER_NO_SUCH_TABLE' }); return real(sql, p); };
    expect(await listed(READER)).toEqual({ 101: undefined, 102: undefined, 103: undefined, 104: undefined, 105: undefined });
    for (const url of ['/api/mail/threads/root%40x.test', '/api/mail/messages/104']) {
      const r = await call('GET', url, READER);
      expect([url, r.status, r.json.messages.length > 0, r.json.tags]).toEqual([url, 200, true, undefined]);
    }
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('[commTags]'), 'ER_NO_SUCH_TABLE', 'gone');
    expect((await call('GET', '/api/mail/messages?tag_id=1', READER)).status).toBe(500);
    expect((await call('GET', '/api/comm-tags', READER)).status).toBe(500);
  });
});

describe('the shared list', () => {
  const add = (body, user = NOBODY, claims) => call('POST', '/api/comm-tags', user, body, claims);
  test('anyone signed in reads it and adds to it; an API key neither', async () => {
    expect((await call('GET', '/api/comm-tags', NOBODY)).json).toEqual({ status: 'success', tags: [{ id: 2, name: 'Billing', colour: 'blue' }, { id: 1, name: 'Urgent', colour: 'red' }], colours: [...PALETTE] });
    expect(await add({ name: '  Call   back ', colour: 'teal' })).toEqual({ status: 201, json: { status: 'success', tag: { id: 3, name: 'Call back', colour: 'teal' } } });
    expect(W.T.comm_tags[2].created_by).toBe(NOBODY);
    expect((await add({ name: 'Cafe\u0301', colour: 'pink' })).json.tag.name).toBe('Caf\u00e9');   // one spelling of an accent
    for (const [m, body] of [['GET'], ['POST', { name: 'x', colour: 'red' }]]) expect((await call(m, '/api/comm-tags', 'key', body)).status).toBe(403);
    expect(W.T.comm_tags).toHaveLength(4);
  });

  test.each([
    ['the variation selector alone', '\ufe0f'], ['a Hangul filler', '\u3164'], ['a halfwidth filler', '\uffa0'], ['the blank braille pattern', '\u2800'], ['a grapheme joiner', '\u034f'], ['a lone combining accent', '\u0301'],
    ['Urgent + a grapheme joiner', 'Urgent\u034f'], ['Urgent + a variation selector', 'Urgent\ufe0f'], ['Urgent + a blank braille pattern', 'Urgent\u2800'], ['a soft hyphen', 'Ur\u00adgent'],
    ['a line separator', 'a\u2028b'], ['a paragraph separator', 'a\u2029b'], ['a tab', 'a\tb'],
  ])('a name with something hidden in it, or nothing to see, is refused: %s', async (_n, name) => {
    const r = await add({ name, colour: 'red' });
    expect([r.status, r.json.message]).toEqual([400, expect.stringMatching(/hidden characters$|one line of plain text|can be seen/)]);
    expect(W.T.comm_tags).toHaveLength(2);
  });
  test.each([
    ['a letter above U+FFFF', '\u{1D400}'], ['a rare Han character', '\u{20000}'], ['the null notehead', '\u{1D159}'], ['an emoji', '\u{1F525} Hot'], ['a flag', '\u{1F1FA}\u{1F1F8}'], ['a skin tone', '\u{1F44D}\u{1F3FD} ok'],
    ['a joined emoji', '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}'], ['a sun', 'Vacation \u2600'], ['a red heart', '\u2764 VIP'], ['a red heart with its selector', '\u2764\ufe0f VIP'],
    ['a keycap', '1\ufe0f\u20e3'], ['a keycap without its selector', '1\u20e3'], ['a trademark sign', 'Acme\u2122'],
  ])('a name is plain text, refused: %s', async (_n, name) => {
    expect(await add({ name, colour: 'red' })).toEqual({ status: 400, json: { status: 'error', message: 'Tag names are plain text: no emoji, picture symbols or rare characters.' } });
    expect(W.T.comm_tags).toHaveLength(2);
  });
  test('a line separator is told what a name is; signs and other alphabets are names', async () => {
    expect((await add({ name: 'a\u2028b', colour: 'red' })).json.message).toBe('a tag name is one line of plain text');
    expect((await add({ name: '\u0301', colour: 'red' })).json.message).toBe('a tag name needs a character that can be seen');
    for (const name of ['#1 & $5 + 10%', '20\u00b0 \u00a7 7 \u20ac', '*', '\u05d3\u05d7\u05d5\u05e3', '\u0421\u0440\u043e\u0447\u043d\u043e', '!!', '\u2713']) expect([name, (await add({ name, colour: 'red' })).status]).toEqual([name, 201]);
  });

  test('another create that holds the list for too long: 409 with words, nothing written', async () => {
    W.tagLockAnswer = 0;
    expect(await add({ name: 'late', colour: 'red' })).toEqual({ status: 409, json: { status: 'error', message: 'Other tags are being added right now. Try again.' } });
    expect(W.T.comm_tags).toHaveLength(2);
  });

  test('a connection that may still hold the list is dropped, never handed to the next request', async () => {
    const seen = [];
    const real = W.db.getConnection;
    W.db.getConnection = async () => ({ ...(await real()), release: () => seen.push('release'), destroy: () => seen.push('destroy') });
    expect((await add({ name: 'one', colour: 'red' })).status).toBe(201);
    W.tagReleaseAnswer = 0;
    expect((await add({ name: 'two', colour: 'red' })).status).toBe(201);       // it was made; only the lock is in doubt
    W.tagLockAnswer = new Error('lost');
    expect((await add({ name: 'three', colour: 'red' })).status).toBe(500);
    expect(seen).toEqual(['release', 'destroy', 'destroy']);
  });

  test('a name already there, in any letter case, is refused by name: one tag', async () => {
    expect(await add({ name: 'uRGENT', colour: 'blue' })).toEqual({ status: 409, json: { status: 'error', message: 'There is already a tag "Urgent". Pick it from the list.' } });
    expect(W.T.comm_tags).toHaveLength(2);
  });

  test.each([
    ['no name', { colour: 'red' }], ['a blank one', { name: '   ', colour: 'red' }], ['a list', { name: ['a'], colour: 'red' }], ['an object', { name: {}, colour: 'red' }], ['a number', { name: 7, colour: 'red' }],
    ['31 characters', { name: 'x'.repeat(31), colour: 'red' }], ['two lines', { name: 'a\nb', colour: 'red' }], ['a right-to-left override', { name: 'a\u202eb', colour: 'red' }], ['a zero-width space', { name: 'Urgent\u200b', colour: 'red' }],
    ['no colour', { name: 'a' }], ['CSS for a colour', { name: 'a', colour: 'red;background:url(x)' }], ['a colour in a list', { name: 'a', colour: ['red'] }], ['a list for a body', [1]],
  ])('refused, nothing written: %s', async (_n, body) => {
    expect((await add(body)).status).toBe(400);
    expect(W.T.comm_tags).toHaveLength(2);
  });

  test('30 characters fit, an accented letter counted once', async () => {
    expect((await add({ name: 'x'.repeat(29) + 'e\u0301', colour: 'red' })).status).toBe(201);
  });

  test('20 in ten minutes for one person, and not for another; and a list that is full takes no more', async () => {
    for (let i = 0; i < 20; i++) expect((await add({ name: `t${i}`, colour: 'red' })).status).toBe(201);
    expect((await add({ name: 'one more', colour: 'red' })).status).toBe(429);
    expect((await add({ name: 'one more', colour: 'red' }, READER)).status).toBe(201);
    while (W.T.comm_tags.length < TAGS_MAX) W.T.comm_tags.push({ id: 1000 + W.T.comm_tags.length, name: `f${W.T.comm_tags.length}`, colour: 'red' });
    expect((await add({ name: 'over', colour: 'red' }, READER)).status).toBe(409);
    expect(W.T.comm_tags).toHaveLength(TAGS_MAX);
  });
});

describe('the callers that are not a person at the keyboard', () => {
  const rule = require('../lib/mcpGrantRule');
  const rules = require('../lib/codeRunRules');
  const cat = require('../lib/routeCatalog').catalogFor(app);
  const row = (method, path) => cat.rows.find((r) => r.method === method && r.path === path);
  // route, on the wire: Casey { tier, proposable } or autoGet · a connection holding read / read+write · a sealed code run
  test.each([
    ['GET', '/api/comm-tags', '/api/comm-tags', { autoGet: true }, [true, true], null],
    ['POST', '/api/comm-tags', '/api/comm-tags', { tier: 1, proposable: true }, [false, false], 'ordinary'],
    ['GET', '/api/mail/messages/:id/tags', '/api/mail/messages/1/tags', { autoGet: true }, [true, true], null],
    ['POST', '/api/mail/messages/:id/tags', '/api/mail/messages/1/tags', { tier: 1, proposable: true }, [false, true], 'ordinary'],
    ['DELETE', '/api/mail/messages/:id/tags/:tagId', '/api/mail/messages/1/tags/2', { tier: 2, proposable: true }, [false, false], 'ordinary'],
  ])('%s %s', (method, path, url, casey, [read, write], run) => {
    expect(row(method, path)).toMatchObject({ authClass: 'staff', ...casey });
    expect([rule.grantMayCall(['read'], method, url, cat).ok, rule.grantMayCall(['read', 'write'], method, url, cat).ok]).toEqual([read, write]);
    if (run) expect([rules.classify(method, url), require('../lib/codeRunOrdinary').listed(method, url)]).toEqual([{ verdict: run, path: url }, true]);
  });
  test('the tables are readable by a session key like the read marks, and outside Casey\'s and the reports\' read set', () => {
    const { SENSITIVE_TABLES } = require('../lib/sqlGuard');
    const manifest = JSON.stringify(require('../lib/reportSchema/manifest'));
    for (const t of ['comm_tags', 'comm_tag_links', 'comm_tag_events']) {
      expect([t, [...SENSITIVE_TABLES].includes(t), manifest.includes(`"${t}"`)]).toEqual([t, false, false]);
    }
    expect([...SENSITIVE_TABLES].includes('mail_read_state')).toBe(false);
  });
});
