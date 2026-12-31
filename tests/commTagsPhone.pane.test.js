/**
 * @jest-environment node
 *
 * tests/commTagsPhone.pane.test.js — Migadu-native T3 in the hub's Phone tab
 * (public/comms.html): the chips on a list row and on the open conversation,
 * the Tags… window over one line's conversation, All numbers (merged tags, and
 * the window only while one line is meant), the list's own Tag… filter, rows
 * never left standing under a question they do not answer, answers that cross,
 * and the bus marker. The window itself (its ticks, failures and New tag…) is
 * tests/commTags.pane.test.js's: here, that the Phone tab uses that one.
 * Everything is dispatched on the rendered controls; the bus is the real
 * public/js/yc-sync.js. JSDOM draws nothing: the fit is the mobile survey's.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { PALETTE } = require('../lib/commTagPalette');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const HTML = read('public/comms.html');
const HELPERS = ['public/js/vendor/purify-3.4.16.min.js', 'public/js/mailRender.js', 'public/js/mailboxColor.js', 'public/js/optoutAck.js', 'public/js/yc-sync.js'].map(read);

const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => { try { d.window.close(); } catch (_) { /* noop */ } }); });
const tick = (w, ms = 40) => new Promise((r) => w.setTimeout(r, ms));
const fresh = (v) => JSON.parse(JSON.stringify(v));

const A = '3135550001'; const B = '3135550002'; const C = '22395';
const LIST = [{ id: 1, name: 'Urgent', colour: 'red' }, { id: 2, name: 'billing', colour: 'blue' }, { id: 3, name: '<b>Plan</b> review', colour: 'teal' }];
const RENA = { id: 2, name: 'Rena R', initials: 'RR' };
const LINES = [
  { id: 1, phone_number: '2485550101', display_name: 'Front', provider: 'quo', active: true, can_read: true, can_send: true, can_manage: false, unread: 0 },
  { id: 6, phone_number: '2485550106', display_name: 'Office', provider: 'quo', active: true, can_read: true, can_send: false, can_manage: false, unread: 0 },
];

/**
 * The Phone tab over a small server: `db.on` = { 'line|number': [tag ids] }, `db.used` = the lines a
 * number has used. It answers as routes/api.phoneComms.js does (tests/commTagsPhone.test.js holds that).
 */
async function boot({ db = {}, over = {} } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', { url: 'https://app.4lsg.com/comms.html', runScripts: 'dangerously', pretendToBeVisual: true });
  DOMS.push(dom);
  const { window } = dom;
  window.Element.prototype.scrollIntoView = function () {};
  window.BroadcastChannel = class { postMessage() {} close() {} };
  window.firmData = { firmTimezone: 'America/Detroit', currentUser: { user: 2, user_name: 'Rena R' }, users: [{ user: 2, user_name: 'Rena R' }] };
  Object.assign(db, { on: { [`1|${A}`]: [1], [`1|${B}`]: [1, 2, 3], [`6|${A}`]: [2] }, used: { [A]: [1, 6], [B]: [1], [C]: [1] }, list: fresh(LIST), history: [], ...db });
  const calls = [];
  const tagOf = (id) => db.list.find((t) => t.id === id);
  const merged = (party, lines) => {
    const out = new Map();
    for (const l of lines) for (const id of db.on[`${l}|${party}`] || []) { if (!out.has(id)) out.set(id, { ...tagOf(id), line_ids: [] }); out.get(id).line_ids.push(l); }
    return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
  };
  const linesOf = (scope, party) => (scope === 'all' ? db.used[party] || [] : (db.used[party] || []).filter((l) => l === Number(scope)));
  const who = (t) => ({ ...t, by: RENA, at: '2026-10-08T15:00:00.000Z' });
  const answer = (line, party, changed) => ({ status: 'success', ...(changed === undefined ? {} : { line_id: line, other_party: party, changed }), tags: merged(party, [line]).map(({ line_ids, ...t }) => who(t)), history: fresh(db.history) });
  const listOf = (scope, p) => ({
    status: 'success', next_cursor: (db.next || null),
    conversations: [A, B, C].map((party) => ({ party, lines: linesOf(scope, party) })).filter((x) => x.lines.length)
      .map(({ party, lines }) => ({ other_party: party, count: 1, last_id: 5, unread: false, last: { id: 5, kind: 'sms', direction: 'incoming', snippet: 'hi', at: '2026-10-08T14:00:00.000Z' }, contact: null, tags: merged(party, lines), ...(scope === 'all' ? { line_ids: lines } : {}) }))
      .filter((c) => !(p && p.tag_id) || c.tags.some((t) => t.id === p.tag_id)),
  });
  window.apiSend = async (url, method = 'GET', payload = null) => {
    calls.push({ url, method, payload: payload == null ? null : fresh(payload) });
    const special = over[`${method} ${url}`];
    if (special) { const v = await special(payload, db, { answer, listOf }); if (v !== undefined) return v; }
    if (url === '/api/mail/mailboxes') return { mailboxes: [], viewer: { su: false, role: null, can_send: false } };
    if (url === '/api/mail/views') return { views: [] };
    if (url === '/api/mail/views/counts') return { counts: {} };
    if (url === '/api/mail/messages') return { messages: [], next_cursor: null };
    if (url === '/api/phone-lines/readable') return { viewer: { su: false }, lines: fresh(LINES), unread_total: 0 };
    if (url === '/api/comm-tags' && method === 'GET') return { status: 'success', tags: fresh(db.list), colours: PALETTE };
    if (url === '/api/comm-tags' && method === 'POST') { const tag = { id: 50, name: payload.name.trim(), colour: payload.colour }; db.list.push(tag); return { status: 'success', tag: fresh(tag) }; }
    let m = url.match(/^\/api\/phone-lines\/(\w+)\/conversations$/);
    if (m) return listOf(m[1], payload);
    m = url.match(/^\/api\/phone-lines\/(\w+)\/calls$/);
    if (m) return { calls: [{ id: 7, direction: 'incoming', other_party: A, at: '2026-10-08T14:00:00.000Z', duration_s: 5, status: 'completed', unanswered: false, missed: false, line_id: 1, contact: null }], next_cursor: null };
    m = url.match(/^\/api\/phone-lines\/(\w+)\/conversations\/(\d+)$/);
    if (m) {
      const lines = linesOf(m[1], m[2]); const old = payload && payload.cursor;
      return { status: 'success', other_party: m[2], contact: null, ...(m[1] === 'all' ? { line_ids: lines } : {}), next_cursor: old ? null : (db.older ? 'c.1' : null),
        messages: lines.length ? [{ id: old ? 2 : 5, kind: 'sms', direction: 'incoming', body: 'hi', at: '2026-10-08T14:00:00.000Z', line_id: lines[0] }] : [],
        ...(old ? {} : { tags: merged(m[2], lines).map(who) }) };
    }
    m = url.match(/^\/api\/phone-lines\/(\d+)\/conversations\/(\d+)\/tags(?:\/(\d+))?$/);
    if (m) {
      const line = Number(m[1]); const key = `${line}|${m[2]}`;
      if (method === 'GET') return answer(line, m[2]);
      const id = method === 'POST' ? payload.tag_id : Number(m[3]);
      const had = db.on[key] || [];
      db.on[key] = method === 'POST' ? [...had.filter((x) => x !== id), id] : had.filter((x) => x !== id);
      db.history.unshift({ action: method === 'POST' ? 'set' : 'removed', tag: tagOf(id).name, by: RENA, at: '2026-10-09T15:00:00.000Z' });
      const out = answer(line, m[2], true);
      window.YC._sniff(method, url, out);     // as the shell's own apiSend does
      return out;
    }
    return {};
  };
  const page = HTML.replace(/<!--[\s\S]*?-->/g, '');
  window.document.body.innerHTML = page.match(/<body[^>]*>([\s\S]*)<\/body>/)[1].replace(/<script[\s\S]*?<\/script>/g, '');
  const inline = [...page.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  expect(inline.length).toBe(1);
  const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  for (const src of [...HELPERS, inline[0]]) { const s = window.document.createElement('script'); s.textContent = src; window.document.body.appendChild(s); }
  await tick(window, 80);
  const doc = window.document;
  const E = (id) => doc.getElementById(id);
  const row = (party) => doc.querySelector(`#ph-list .msg[data-party="${party}"]`);
  const rows = () => [...doc.querySelectorAll('#ph-list .msg')].map((li) => li.dataset.party || `call ${li.dataset.call}`);
  const rowChips = (party) => [...row(party).querySelectorAll('.chip.tag, .chip.tag-n')].map((c) => c.textContent);
  const strip = () => [...E('ph-tags').querySelectorAll('.chip.tag')].map((c) => c.textContent);
  const box = (id) => doc.querySelector(`#tags-list input[data-row="${id}"]`);
  const boxes = () => [...doc.querySelectorAll('#tags-list input')].map((b) => [Number(b.dataset.row), b.checked]);
  const tags = (method) => calls.filter((c) => /\/tags(\/\d+)?$/.test(c.url) && (!method || c.method === method));
  const lists = () => calls.filter((c) => /^\/api\/phone-lines\/\w+\/(conversations|calls)$/.test(c.url));
  const line = async (id) => { doc.querySelector(`#ph-rail-lines [data-line="${id}"]`).click(); await tick(window, 60); };
  const open = async (party = A) => { row(party).click(); await tick(window, 60); };
  const openTags = async () => { E('ph-tags-btn').click(); await tick(window, 50); };
  const pick = async (id) => { E('ph-f-tag').click(); await tick(window, 40); doc.querySelector(`#tags-list button[data-row="${id}"]`).click(); await tick(window, 60); };
  const mark = (l, party) => window.YC.emit(`phone:${l}:${party}`, { tags_changed: 1, line_id: l, other_party: party }, 'test');
  E('tab-phone').click();
  await tick(window, 60);
  return { window, doc, E, calls, errors, db, row, rows, rowChips, strip, box, boxes, tags, lists, line, open, openTags, pick, mark };
}
const isOpen = (p) => p.E('tags-backdrop').classList.contains('open');
const slow = () => { const waits = []; return { waits, take: () => new Promise((r) => { waits.push(r); }) }; };

describe('one line', () => {
  test('a row: two tags and "+N"; names are text; the open conversation: all of them with who and when; no tag is read apart from the lists', async () => {
    const p = await boot();
    expect([p.rowChips(A), p.rowChips(B), p.rowChips(C)]).toEqual([['Urgent'], ['<b>Plan</b> review', 'billing', '+1'], []]);
    expect(p.row(C).querySelector('.chips')).toBeNull();
    expect([p.E('ph-tags').hidden, p.E('ph-list').querySelector('b')]).toEqual([true, null]);
    await p.open(B);
    expect(p.strip()).toEqual(['<b>Plan</b> review', 'billing', 'Urgent']);
    expect(p.E('ph-tags').querySelector('.chip.tag').title).toMatch(/^<b>Plan<\/b> review — added by Rena R on [^(]+$/);
    expect(p.E('ph-tags').querySelector('b')).toBeNull();
    expect(p.tags()).toEqual([]);
    p.E('ph-close').click();
    expect([p.E('ph-tags').hidden, p.strip()]).toEqual([true, []]);
    expect(p.errors).toEqual([]);
  });

  test('the shared window, over this line and number: a tick is saved at once, shown in the row and the strip with no re-read; mail is not touched', async () => {
    const p = await boot();
    await p.open();
    await p.openTags();
    expect([isOpen(p), p.boxes(), p.E('tag-new-btn').hidden]).toEqual([true, [[1, true], [2, false], [3, false]], false]);
    const lists = p.lists().length;
    p.box(2).click(); await tick(p.window, 350);
    expect(p.tags('POST').map((c) => [c.url, c.payload])).toEqual([[`/api/phone-lines/1/conversations/${A}/tags`, { tag_id: 2 }]]);
    expect([p.strip(), p.rowChips(A), p.rowChips(B)]).toEqual([['billing', 'Urgent'], ['billing', 'Urgent'], ['<b>Plan</b> review', 'billing', '+1']]);
    expect([...p.row(A).children].map((x) => x.className)).toEqual(['r1', 'snippet', 'chips']);
    p.box(1).click(); await tick(p.window, 60); p.box(2).click(); await tick(p.window, 350);
    expect(p.tags('DELETE').map((c) => c.url)).toEqual([1, 2].map((id) => `/api/phone-lines/1/conversations/${A}/tags/${id}`));
    expect([p.strip(), p.row(A).querySelector('.chips'), p.E('ph-tags').hidden]).toEqual([[], null, false]);
    expect(p.E('tags-hist').textContent).toMatch(/Rena R removed “billing”/);
    // its own markers are not read back, and no list is
    expect([p.tags('GET').map((c) => c.url), p.lists().length]).toEqual([[`/api/phone-lines/1/conversations/${A}/tags`], lists]);
    expect(p.calls.filter((c) => /^\/api\/mail\/messages\/\d+\/tags/.test(c.url))).toEqual([]);
    expect(p.errors).toEqual([]);
  });

  test('New tag… from here: made, and on this conversation; a save that fails says so and changes no chip', async () => {
    const p = await boot({ over: { [`DELETE /api/phone-lines/1/conversations/${A}/tags/1`]: () => { throw new Error('No connection'); } } });
    await p.open();
    await p.openTags();
    p.E('tag-new-btn').click();
    p.E('tag-name').value = 'Call back';
    p.E('tag-create').click(); await tick(p.window, 80);
    expect([p.strip(), p.box(50).checked, p.tags('POST').map((c) => c.payload)]).toEqual([['Call back', 'Urgent'], true, [{ tag_id: 50 }]]);
    p.box(1).click(); await tick(p.window, 60);
    expect([p.box(1).checked, p.E('tags-msg').textContent, p.rowChips(A)]).toEqual([true, "Couldn't remove “Urgent”: No connection", ['Call back', 'Urgent']]);
  });

  test('a number with nothing recorded yet has no Tags…; an earlier page keeps the tags; a conversation still loading shows none of the last one\'s', async () => {
    const hold = slow();
    const p = await boot({ db: { older: true }, over: { [`GET /api/phone-lines/1/conversations/${B}`]: () => hold.take().then(() => undefined) } });
    await p.open();
    p.E('ph-older').click(); await tick(p.window, 60);
    expect([p.doc.querySelectorAll('#ph-body .bub').length, p.strip()]).toEqual([2, ['Urgent']]);
    p.row(B).click(); await tick(p.window, 30);
    expect([p.E('ph-tags').hidden, p.strip()]).toEqual([true, []]);
    hold.waits[0](); await tick(p.window, 60);
    expect(p.strip()).toHaveLength(3);
    p.window.eval("openConversation('7345550000', null)"); await tick(p.window, 60);
    expect([p.E('ph-tags').hidden, p.E('ph-tags-btn')]).toEqual([true, null]);
  });

  test('a server that could not read the tags: the rows and the conversation still draw, and can still be tagged', async () => {
    const bare = (r) => ({ ...r, tags: undefined, conversations: r.conversations && r.conversations.map((c) => ({ ...c, tags: undefined })) });
    const p = await boot({ over: { 'GET /api/phone-lines/1/conversations': (q, db, s) => bare(s.listOf('1', q)), [`GET /api/phone-lines/1/conversations/${A}`]: () => ({ other_party: A, contact: null, next_cursor: null, messages: [{ id: 5, kind: 'sms', direction: 'incoming', body: 'hi', at: '2026-10-08T14:00:00.000Z' }] }) } });
    await p.open();
    expect([p.rows(), p.rowChips(B), p.strip(), !!p.E('ph-tags-btn')]).toEqual([[A, B, C], [], [], true]);
    await p.openTags(); p.box(2).click(); await tick(p.window, 60);
    expect(p.strip()).toEqual(['billing', 'Urgent']);
    expect(p.errors).toEqual([]);
  });
});

describe('All numbers', () => {
  test('a row and a conversation of several lines show the tags of each, once, with the lines; no Tags… there, and a word on why', async () => {
    const p = await boot();
    await p.line('all');
    expect([p.rowChips(A), p.rowChips(B)]).toEqual([['billing', 'Urgent'], ['<b>Plan</b> review', 'billing', '+1']]);
    await p.open(A);
    expect([p.strip(), p.E('ph-tags-btn'), p.E('ph-tags-lines').textContent]).toEqual([['billing', 'Urgent'], null, 'On several lines: open one line to change its tags.']);
    expect([...p.E('ph-tags').querySelectorAll('.chip.tag')].map((c) => c.title.replace(/^.*\(/, '('))).toEqual(['(Office)', '(Front)']);
    expect(p.errors).toEqual([]);
  });

  test('a number on one line only: Tags… is there, and writes to THAT line', async () => {
    const p = await boot({ db: { used: { [A]: [1, 6], [B]: [6] }, on: { [`6|${B}`]: [1] } } });
    await p.line('all');
    await p.open(B);
    expect(p.E('ph-tags-lines')).toBeNull();
    expect(p.E('ph-tags').querySelector('.chip.tag').title).not.toMatch(/\(/);
    await p.openTags();
    p.box(3).click(); await tick(p.window, 60);
    expect(p.tags('POST').map((c) => c.url)).toEqual([`/api/phone-lines/6/conversations/${B}/tags`]);
    expect([p.strip(), p.rowChips(B)]).toEqual([['<b>Plan</b> review', 'Urgent'], ['<b>Plan</b> review', 'Urgent']]);
  });

  test('one line\'s tags changed in another frame: that line\'s are replaced in the merged row and conversation, the other line\'s stay', async () => {
    const p = await boot({ db: { on: { [`1|${A}`]: [1, 2], [`6|${A}`]: [2] } } });
    await p.line('all');
    await p.open(A);
    const n = p.lists().length;
    p.db.on[`1|${A}`] = [3];
    p.mark(1, A); await tick(p.window, 60);
    expect(p.tags('GET').map((c) => c.url)).toEqual([`/api/phone-lines/1/conversations/${A}/tags`]);
    expect([p.strip(), p.rowChips(A)]).toEqual([['<b>Plan</b> review', 'billing'], ['<b>Plan</b> review', 'billing']]);
    expect([...p.E('ph-tags').querySelectorAll('.chip.tag')].map((c) => c.title.replace(/^.*\(/, '('))).toEqual(['(Front)', '(Office)']);
    p.db.on[`1|${A}`] = [2, 3];
    p.mark(1, A); await tick(p.window, 60);
    expect(p.E('ph-tags').querySelectorAll('.chip.tag')[1].title).toMatch(/\(Office, Front\)$/);
    expect(p.lists()).toHaveLength(n);
  });
});

describe('the filter', () => {
  test('pick a tag: the list asks for it and says it; it holds over a line, a search and Texts; the call log neither asks nor shows it; click again clears', async () => {
    const p = await boot();
    p.E('ph-f-tag').click(); await tick(p.window, 40);
    expect([isOpen(p), p.boxes(), p.E('tag-new-btn').hidden, p.tags()]).toEqual([true, [], true, []]);
    p.doc.querySelector('#tags-list button[data-row="2"]').click(); await tick(p.window, 60);
    expect([isOpen(p), p.E('ph-f-tag').getAttribute('aria-pressed'), p.E('ph-f-tag-n').textContent, p.rows()]).toEqual([false, 'true', 'billing', [B]]);
    expect(p.E('ph-status').textContent).toBe('1 conversation tagged “billing”');
    expect(p.lists().pop().payload).toEqual({ tag_id: 2 });
    expect([p.E('f-tag').getAttribute('aria-pressed'), p.E('f-tag-n').textContent]).toEqual(['false', 'Tag…']);     // the Email tab's own is another
    await p.line(6);
    expect([p.lists().pop(), p.rows()]).toEqual([{ url: '/api/phone-lines/6/conversations', method: 'GET', payload: { tag_id: 2 } }, [A]]);
    p.E('ph-q').value = '3135'; p.E('ph-q').dispatchEvent(new p.window.Event('input', { bubbles: true })); await tick(p.window, 330);
    p.E('ph-v-sms').click(); await tick(p.window, 40);
    expect(p.lists().pop().payload).toEqual({ kind: 'sms', tag_id: 2, q: '3135' });
    p.E('ph-v-calls').click(); await tick(p.window, 40);
    expect([p.lists().pop(), p.E('ph-f-tag').hidden, p.rows()]).toEqual([{ url: '/api/phone-lines/6/calls', method: 'GET', payload: { q: '3135' } }, true, ['call 7']]);
    expect(p.E('ph-status').textContent).not.toMatch(/tagged/);
    p.E('ph-v-all').click(); await tick(p.window, 40);
    expect([p.lists().pop().payload, p.E('ph-f-tag').hidden]).toEqual([{ tag_id: 2, q: '3135' }, false]);
    p.E('ph-f-tag').click(); await tick(p.window, 40);
    expect([isOpen(p), p.E('ph-f-tag').getAttribute('aria-pressed'), p.E('ph-f-tag-n').textContent, p.lists().pop().payload]).toEqual([false, 'false', 'Tag…', { q: '3135' }]);
    expect(p.errors).toEqual([]);
  });

  test('nothing has the tag: the list is emptied and says so; Texts, All numbers and a search too', async () => {
    const p = await boot({ db: { on: {} } });
    await p.pick(3);
    expect([p.rows(), p.E('ph-list').textContent, p.E('ph-status').textContent, p.E('ph-list').querySelector('b')]).toEqual([[], 'No texts or calls on this line have the tag “<b>Plan</b> review”.', '', null]);
    p.E('ph-v-sms').click(); await p.line('all');
    expect(p.E('ph-list').textContent).toBe('No texts on your lines have the tag “<b>Plan</b> review”.');
    p.window.eval("phSetQuery('Dana')"); await tick(p.window, 40);
    expect(p.E('ph-list').textContent).toBe('No texts on your lines match “Dana” and have the tag “<b>Plan</b> review”.');
  });

  test('a tag taken off under the filter: the list is read again, once, and the conversation leaves it', async () => {
    const p = await boot();
    await p.pick(1);
    await p.open(A);
    await p.openTags();
    const n = p.lists().length;
    p.box(1).click(); p.box(2).click(); await tick(p.window, 450);
    expect([p.lists().length, p.rows(), p.strip()]).toEqual([n + 1, [B], ['billing']]);
  });

  test('a list that cannot be read never leaves the last one\'s rows under the new question; the same list asked again keeps them', async () => {
    let down = false;
    const list = (q, db, s) => { if (down) throw new Error('No connection'); return { ...s.listOf('1', q), search: { q: 'hi', ref: null, capped: [] } }; };
    const p = await boot({ over: { 'GET /api/phone-lines/1/conversations': list } });
    expect(p.window.eval('ph.search.q')).toBe('hi');
    down = true;
    p.E('ph-refresh').click(); await tick(p.window, 60);
    expect([p.rows(), p.E('ph-error').textContent]).toEqual([[A, B, C], "Couldn't load conversations: No connection"]);
    await p.pick(2);
    expect([p.rows(), p.window.eval('[ph.rows.length, ph.next, ph.search]'), p.E('ph-status').textContent, p.E('ph-list').textContent]).toEqual([[], [0, null, null], '', '']);
    down = false;
    p.E('ph-refresh').click(); await tick(p.window, 60);
    expect([p.rows(), p.E('ph-error').textContent]).toEqual([[B], '']);
    down = true;                                               // and a quiet read that overtook the one asked for says no more
    p.E('ph-f-tag').click(); p.window.eval('phoneLoad({ silent: true })'); await tick(p.window, 60);
    expect(p.rows()).toEqual([]);
  });

  test('Load more, pressed while a list for a tag is on its way, adds nothing to the old rows', async () => {
    const hold = slow(); let held = false;
    const p = await boot({ db: { next: '4' }, over: { 'GET /api/phone-lines/1/conversations': () => (held ? hold.take().then(() => undefined) : undefined) } });
    held = true;
    await p.pick(2);
    p.E('ph-more').click(); await tick(p.window, 20);
    expect(p.lists().pop().payload).toEqual({ tag_id: 2 });     // no cursor of the other list
    for (const go of hold.waits) go();
    await tick(p.window, 60);
    expect(p.rows()).toEqual([B]);
  });
});

describe('what is on its way when something else happens', () => {
  test('a list and a conversation asked for before a tick was saved do not paint the old tags back; asked for after, the server\'s word', async () => {
    const list = slow(); const thread = slow(); let hold = false;
    const p = await boot({ over: {
      'GET /api/phone-lines/1/conversations': (q, db, s) => { if (!hold) return undefined; const was = fresh(s.listOf('1', q)); return list.take().then(() => was); },
      [`GET /api/phone-lines/1/conversations/${A}`]: () => { if (!hold) return undefined; return thread.take().then(() => ({ other_party: A, contact: null, next_cursor: null, tags: [{ ...LIST[0], by: RENA, at: null, line_ids: [1] }], messages: [{ id: 5, kind: 'sms', direction: 'incoming', body: 'hi', at: '2026-10-08T14:00:00.000Z' }] })); },
    } });
    await p.open();
    await p.openTags();
    hold = true;
    p.window.eval('phoneRefresh()'); await tick(p.window, 20);
    p.box(2).click(); await tick(p.window, 60);
    list.waits[0](); thread.waits[0](); await tick(p.window, 60);
    expect([p.rowChips(A), p.strip(), p.rowChips(B)]).toEqual([['billing', 'Urgent'], ['billing', 'Urgent'], ['<b>Plan</b> review', 'billing', '+1']]);
    hold = false;
    p.db.on[`1|${A}`] = [3];
    p.window.eval('phoneRefresh()'); await tick(p.window, 60);
    expect([p.rowChips(A), p.strip()]).toEqual([['<b>Plan</b> review'], ['<b>Plan</b> review']]);
    expect(p.errors).toEqual([]);
  });

  test('a tick answered after the line was changed does not land on the other line\'s row of the same number', async () => {
    const save = slow();
    const p = await boot({ over: { [`POST /api/phone-lines/1/conversations/${A}/tags`]: () => save.take().then(() => undefined) } });
    await p.open();
    await p.openTags();
    p.box(3).click(); await tick(p.window, 20);
    p.E('tags-close').click();
    await p.line(6);
    await p.open(A);
    save.waits[0](); await tick(p.window, 60);
    expect([p.rowChips(A), p.strip()]).toEqual([['billing'], ['billing']]);
  });

  test('a tick answered while the other line\'s list and conversation are on their way does not reach them', async () => {
    const save = slow(); const list = slow(); let hold = false;
    const p = await boot({ over: {
      [`POST /api/phone-lines/1/conversations/${A}/tags`]: () => save.take().then(() => undefined),
      'GET /api/phone-lines/6/conversations': (q, db, s) => (hold ? list.take().then(() => fresh(s.listOf('6', q))) : undefined),
    } });
    await p.open();
    await p.openTags();
    p.box(3).click(); await tick(p.window, 20);
    p.E('tags-close').click();
    hold = true;
    await p.line(6);
    expect(list.waits).toHaveLength(1);
    save.waits[0](); await tick(p.window, 60);
    list.waits[0](); await tick(p.window, 60);
    expect(p.rowChips(A)).toEqual(['billing']);
  });

  test('a marker while this pane is saving: another number, and the same number on another line, are read at once; the same conversation after the save', async () => {
    const save = slow();
    const p = await boot({ over: { [`POST /api/phone-lines/1/conversations/${A}/tags`]: () => save.take().then(() => undefined) } });
    await p.line('all');
    await p.open(B);
    p.window.eval(`openTagDialog({ mode: 'thread', conv: phoneConv(1, '${A}') })`); await tick(p.window, 50);
    const reads = () => p.tags('GET').map((c) => c.url.replace('/api/phone-lines/', '').replace('/conversations/', '|').replace('/tags', ''));
    expect(reads()).toEqual([`1|${A}`]);
    p.box(3).click(); await tick(p.window, 20);
    p.mark(1, B); p.mark(6, A); p.mark(1, A); await tick(p.window, 40);
    expect(reads()).toEqual([`1|${A}`, `1|${B}`, `6|${A}`]);
    save.waits[0](); await tick(p.window, 60);
    expect(reads()).toEqual([`1|${A}`, `1|${B}`, `6|${A}`, `1|${A}`]);
    p.box(3).click(); await tick(p.window, 60);                 // its own marker only: not read back
    expect(reads()).toHaveLength(4);
  });
});

describe('a tag changed in another frame', () => {
  test('its row and strip are painted in place; a conversation not shown, a line not theirs, and a marker that names none are not read', async () => {
    const p = await boot();
    await p.open();
    const n = p.lists().length;
    p.db.on[`1|${A}`] = [2];
    p.mark(1, A); await tick(p.window, 350);
    expect([p.strip(), p.rowChips(A), p.lists().length, p.tags('GET').length]).toEqual([['billing'], ['billing'], n, 1]);
    p.mark(1, '7345550000'); p.mark(99, A);
    p.window.YC.emit(`phone:1:${A}`, { tags_changed: 1, line_id: 1, other_party: '../readable' }, 'test');
    p.window.YC.emit(`phone:1:${A}`, { something_else: 1, line_id: 1, other_party: A }, 'test');
    await tick(p.window, 60);
    expect(p.tags('GET')).toHaveLength(1);
    p.mark(6, A); await tick(p.window, 60);                     // the same number on a line this view does not show
    expect([p.strip(), p.rowChips(A)]).toEqual([['billing'], ['billing']]);
    expect(p.errors).toEqual([]);
  });

  test('under the filter, a conversation it does not show: the list is read again; two markers quickly, the older answer that comes last is dropped', async () => {
    const hold = slow();
    const p = await boot({ over: { [`GET /api/phone-lines/1/conversations/${A}/tags`]: hold.take } });
    await p.pick(2);
    const n = p.lists().length;
    p.db.on[`1|${C}`] = [2];
    p.mark(1, C); await tick(p.window, 350);
    expect([p.lists().length, p.rows(), p.tags('GET')]).toEqual([n + 1, [B, C], []]);
    p.window.YC.emit(`phone:1:${C}`, { tags_changed: 1, line_id: 1, other_party: '../readable' }, 'test'); await tick(p.window, 350);
    expect(p.lists()).toHaveLength(n + 1);
    p.E('ph-f-tag').click(); await tick(p.window, 60);
    p.mark(1, A); p.mark(1, A); await tick(p.window, 20);
    hold.waits[1]({ tags: [LIST[1]] }); await tick(p.window, 20);
    hold.waits[0]({ tags: [LIST[2]] }); await tick(p.window, 20);
    expect(p.rowChips(A)).toEqual(['billing']);
  });

  test('before the Phone tab was opened there is nothing to repaint: no read', async () => {
    const p = await boot();
    p.window.eval('ph.booted = false; ph.tagFilter = { id: 1, name: "Urgent" }');
    const n = p.calls.length;
    p.mark(1, A); await tick(p.window, 350);
    expect(p.calls).toHaveLength(n);
  });
});
