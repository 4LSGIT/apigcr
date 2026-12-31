/**
 * @jest-environment node
 *
 * tests/commTags.pane.test.js — Migadu-native T2 in the hub (public/comms.html):
 * the chips on a list row and on the open conversation, the Tags… dialog (tick,
 * untick, a failure put back, one save at a time), New tag… as a step of its
 * own, the filter, and the bus marker from another frame. Everything is
 * dispatched on the rendered controls; the bus is the real public/js/yc-sync.js.
 * JSDOM draws nothing: the colours and the 320px fit are the mobile survey's.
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

const LIST = [{ id: 1, name: 'Urgent', colour: 'red' }, { id: 2, name: 'billing', colour: 'blue' }, { id: 3, name: '<b>Plan</b> review with counsel', colour: 'teal' }, { id: 4, name: 'Zed', colour: 'mauve' }];
const RENA = { id: 2, name: 'Rena R', initials: 'RR' };
const on = (t, by = RENA) => ({ ...t, by, at: '2026-10-08T15:00:00.000Z' });
const ROW = (id, key, tags, over = {}) => ({
  id, mailbox_id: 1, mailbox_address: 'billing@firm.test', folder: 'INBOX', in_inbox: true, sent: false, place: null,
  message_id: `m${id}@x.test`, thread_key: key, from_addr: 'Jane Doe <jane@client.test>', to_addrs: 'billing@firm.test', cc_addrs: null,
  subject: `Subject ${id}`, date: '2026-10-08T14:00:00.000Z', snippet: 'snip', unread: false, attachment_count: 0, log_id: null,
  log_status: { state: 'store_only' }, case: null, tags,
  copies: [{ id, mailbox_id: 1, mailbox_address: 'billing@firm.test', folder: 'INBOX', place: null, unread: false }], ...over,
});
const ROWS = () => [ROW(11, 'root@x.test', LIST.slice(0, 1)), ROW(12, 'ROOT@x.test', LIST.slice(0, 1)), ROW(13, 'other@x.test', LIST), ROW(14, null, [])];

/** The hub over a small server of its own: `db.tags` is what conversation root@x.test carries. */
async function boot({ rows = ROWS(), db = {}, over = {} } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', { url: 'https://app.4lsg.com/comms.html', runScripts: 'dangerously', pretendToBeVisual: true });
  DOMS.push(dom);
  const { window } = dom;
  window.Element.prototype.scrollIntoView = function () {};
  window.BroadcastChannel = class { postMessage() {} close() {} };
  window.firmData = { firmTimezone: 'America/Detroit', currentUser: { user: 2, user_name: 'Rena R' }, users: [{ user: 2, user_name: 'Rena R' }] };
  Object.assign(db, { list: fresh(LIST), tags: [on(LIST[0], { id: 6, name: 'Ola O', initials: 'OO' })], history: [], ...db });
  const calls = [];
  const answer = (id, changed) => ({ status: 'success', id, thread_key: id === 14 ? null : 'root@x.test', ...(changed === undefined ? {} : { changed }), tags: fresh(db.tags), history: fresh(db.history) });
  window.apiSend = async (url, method = 'GET', payload = null) => {
    calls.push({ url, method, payload: payload == null ? null : fresh(payload) });
    const special = over[`${method} ${url}`];
    if (special) { const v = await special(payload, db, answer); if (v !== undefined) return v; }
    if (url === '/api/mail/mailboxes') return { mailboxes: [{ id: 1, address: 'billing@firm.test', display_name: 'Billing', color: null, active: true, can_send: true, can_manage: false, inbox_total: 3, inbox_unread: 0, sync: { checked_at: new Date().toISOString(), stale: false, failing: false } }], viewer: { su: false, role: null, can_send: true }, inbox_unread_distinct: 0 };
    if (url === '/api/mail/views') return { views: [] };
    if (url === '/api/mail/views/counts') return { counts: {} };
    if (url === '/api/mail/messages' && method === 'GET') return { messages: fresh(rows), next_cursor: null };
    if (url === '/api/mail/threads/root%40x.test') return { thread_key: 'root@x.test', subject: 'Plan objection', truncated: false, messages: [{ ...ROW(11, 'root@x.test'), body_text: 'b', body_html: null, attachments: [], from_email: 'jane@client.test', images_trusted: false }], tags: fresh(db.tags) };
    if (url === '/api/mail/messages/14') return { message: { ...ROW(14, null), body_text: 'b', body_html: null, attachments: [], from_email: 'jane@client.test', images_trusted: false }, tags: [] };
    if (url === '/api/comm-tags' && method === 'GET') return { status: 'success', tags: fresh(db.list), colours: PALETTE };
    if (url === '/api/comm-tags' && method === 'POST') { const tag = { id: 50, name: payload.name.trim(), colour: payload.colour }; db.list.push(tag); return { status: 'success', tag: fresh(tag) }; }
    const m = url.match(/^\/api\/mail\/messages\/(\d+)\/tags(?:\/(\d+))?$/);
    if (m) {
      if (method === 'GET') return answer(Number(m[1]));
      const id = method === 'POST' ? payload.tag_id : Number(m[2]);
      if (method === 'POST') db.tags.push(on(db.list.find((t) => t.id === id))); else db.tags = db.tags.filter((t) => t.id !== id);
      db.history.unshift({ action: method === 'POST' ? 'set' : 'removed', tag: db.list.find((t) => t.id === id).name, by: RENA, at: '2026-10-09T15:00:00.000Z' });
      const out = answer(Number(m[1]), true);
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
  const rowChips = (id) => [...doc.querySelectorAll(`#msg-list .msg[data-id="${id}"] .chip.tag, #msg-list .msg[data-id="${id}"] .chip.tag-n`)].map((c) => c.textContent);
  const strip = () => [...E('thread-tags').querySelectorAll('.chip.tag')].map((c) => c.textContent);
  const box = (id) => doc.querySelector(`#tags-list input[data-row="${id}"]`);
  const boxes = () => [...doc.querySelectorAll('#tags-list input')].map((b) => [Number(b.dataset.row), b.checked]);
  const names = () => [...doc.querySelectorAll('#tags-list .chip.tag')].map((c) => c.textContent);
  const tags = (method) => calls.filter((c) => /\/tags(\/\d+)?$/.test(c.url) && (!method || c.method === method));
  const lists = () => calls.filter((c) => c.url === '/api/mail/messages');
  const openRow = async (id = 11) => { doc.querySelector(`#msg-list .msg[data-id="${id}"]`).click(); await tick(window, 90); };
  const openTags = async () => { E('tags-btn').click(); await tick(window, 50); };
  const type = (id, v) => { E(id).value = v; E(id).dispatchEvent(new window.Event('input', { bubbles: true })); };
  return { window, doc, E, calls, errors, db, rowChips, strip, box, boxes, names, tags, lists, openRow, openTags, type };
}
const isOpen = (p) => p.E('tags-backdrop').classList.contains('open');

describe('what is drawn', () => {
  test('one class per palette key, and no other tg- class', () => {
    expect([...HTML.matchAll(/\.tg-([a-z]+) \{ --tg:/g)].map((m) => m[1]).sort()).toEqual([...PALETTE].sort());
  });

  test('a row: two tags and "+N" with the rest named; names are text; an unknown colour is gray; nothing is read at boot', async () => {
    const p = await boot();
    expect([p.rowChips(11), p.rowChips(13), p.rowChips(14)]).toEqual([['Urgent'], ['Urgent', 'billing', '+2'], []]);
    expect(p.doc.querySelector('.msg[data-id="13"] .tag-n').title).toBe('<b>Plan</b> review with counsel, Zed');
    expect(p.doc.querySelector('.msg[data-id="11"] .chip.tag').className).toBe('chip tag tg-red');
    expect(p.calls.filter((c) => /tags/.test(c.url))).toEqual([]);
    expect(p.E('thread-tags').hidden).toBe(true);
    expect(p.errors).toEqual([]);
  });

  test('a server without the tables answers no tags: rows and the conversation still draw', async () => {
    const p = await boot({ rows: [ROW(11, 'root@x.test')], over: { 'GET /api/mail/threads/root%40x.test': () => ({ thread_key: 'root@x.test', subject: 's', truncated: false, messages: [{ ...ROW(11, 'root@x.test'), attachments: [], body_text: 'b' }] }) } });
    await p.openRow();
    expect([p.rowChips(11), p.strip(), p.doc.querySelectorAll('.mcard').length]).toEqual([[], [], 1]);
    expect(p.errors).toEqual([]);
  });

  test('the open conversation: all its tags with who and when; the strip leaves with it and never shows the last one\'s', async () => {
    let release;
    const p = await boot({ db: { tags: LIST.map((t) => on(t)) }, over: { 'GET /api/mail/messages/14': () => new Promise((r) => { release = r; }).then(() => undefined) } });
    await p.openRow();
    expect(p.strip()).toEqual(['Urgent', 'billing', '<b>Plan</b> review with counsel', 'Zed']);
    expect(p.E('thread-tags').querySelector('b')).toBeNull();
    expect(p.E('thread-tags').querySelector('.chip.tag').title).toMatch(/^Urgent — added by Rena R on /);
    expect(p.E('thread-tags').querySelectorAll('.chip.tag')[3].className).toBe('chip tag tg-mauve');
    await p.openRow(14);
    expect(p.E('thread-tags').hidden).toBe(true);
    release(); await tick(p.window, 60);
    expect([p.E('thread-tags').hidden, p.strip()]).toEqual([false, []]);
  });
});

describe('the Tags dialog', () => {
  test('it shows the shared list with who put each on; ticking saves at once, everywhere the conversation is shown, with no re-read', async () => {
    const p = await boot();
    await p.openRow();
    await p.openTags();
    expect([isOpen(p), p.boxes()]).toEqual([true, [[1, true], [2, false], [3, false], [4, false]]]);
    expect(p.doc.querySelector('#tags-list li').textContent).toMatch(/^Urgent.*Ola O, /);
    expect(p.E('tags-list').querySelector('b')).toBeNull();
    expect(p.E('tags-q').hidden).toBe(true);
    const lists = p.lists().length;
    p.box(2).click();
    await tick(p.window, 350);
    expect(p.tags('POST').map((c) => [c.url, c.payload])).toEqual([['/api/mail/messages/11/tags', { tag_id: 2 }]]);
    expect([p.strip(), p.rowChips(11), p.rowChips(12), p.rowChips(13)]).toEqual([['Urgent', 'billing'], ['Urgent', 'billing'], ['Urgent', 'billing'], ['Urgent', 'billing', '+2']]);
    expect(p.E('tags-hist').textContent).toMatch(/Rena R added “billing”/);
    // somebody else's tag comes off too
    p.box(1).click();
    await tick(p.window, 350);
    expect(p.tags('DELETE').map((c) => c.url)).toEqual(['/api/mail/messages/11/tags/1']);
    expect([p.strip(), p.rowChips(12), p.boxes()[0]]).toEqual([['billing'], ['billing'], [1, false]]);
    expect(p.E('tags-hist').textContent).toMatch(/Rena R removed “Urgent”/);
    // its own bus markers are not read back; the list is not re-read
    expect([p.tags('GET').length, p.lists().length]).toEqual([1, lists]);
    expect(p.errors).toEqual([]);
  });

  test('the last tag off takes the chips line with it; a message with no key changes that row only', async () => {
    const p = await boot();
    await p.openRow();
    await p.openTags();
    p.box(1).click();
    await tick(p.window, 60);
    expect(p.doc.querySelector('.msg[data-id="11"] .chips')).toBeNull();
    p.E('tags-close').click();
    await p.openRow(14);
    p.db.tags = [];
    await p.openTags();
    p.box(3).click();
    await tick(p.window, 60);
    expect(p.tags('POST')[0].url).toBe('/api/mail/messages/14/tags');
    expect([p.rowChips(14), p.rowChips(11), p.rowChips(13)]).toEqual([['<b>Plan</b> review with counsel'], [], ['Urgent', 'billing', '+2']]);
  });

  test('a save that fails: the message is shown and the box goes back; the chips never changed', async () => {
    const p = await boot({ over: { 'POST /api/mail/messages/11/tags': () => { throw new Error('No connection'); } } });
    await p.openRow();
    await p.openTags();
    p.box(2).click();
    expect(p.box(2).checked).toBe(true);
    await tick(p.window, 60);
    expect([p.box(2).checked, p.E('tags-msg').textContent, p.E('tags-msg').classList.contains('show')]).toEqual([false, 'Couldn\'t add “billing”: No connection', true]);
    expect([p.strip(), p.rowChips(11)]).toEqual([['Urgent'], ['Urgent']]);
    expect(p.errors).toEqual([]);
  });

  test('two ticks quickly: saved one after the other, both stand; a box still saving cannot be ticked twice', async () => {
    const waits = [];
    const p = await boot({ over: { 'POST /api/mail/messages/11/tags': () => new Promise((r) => { waits.push(r); }).then(() => undefined) } });
    await p.openRow();
    await p.openTags();
    p.box(2).click(); p.box(3).click();
    await tick(p.window, 20);
    expect(p.tags('POST')).toHaveLength(1);
    p.box(2).click();                                    // still saving: asked for "on" stays
    await tick(p.window, 20);
    expect([p.box(2).checked, p.tags('DELETE').length]).toEqual([true, 0]);
    waits[0](); await tick(p.window, 40);
    expect([p.tags('POST').length, p.box(3).checked]).toEqual([2, true]);
    waits[1](); await tick(p.window, 40);
    expect([p.strip(), p.boxes().map((b) => b[1])]).toEqual([['Urgent', 'billing', '<b>Plan</b> review with counsel'], [true, true, true, false]]);
  });

  test('a tick answered after another conversation was opened lands on its own conversation only', async () => {
    let release;
    const p = await boot({ over: { 'POST /api/mail/messages/11/tags': () => new Promise((r) => { release = r; }).then(() => undefined) } });
    await p.openRow();
    await p.openTags();
    p.box(2).click();
    await tick(p.window, 20);
    p.E('tags-close').click();
    await p.openRow(14);
    release(); await tick(p.window, 60);
    expect([p.strip(), p.rowChips(14), p.rowChips(11)]).toEqual([[], [], ['Urgent', 'billing']]);
  });

  test('the list cannot be read: the reason, no boxes, no New tag; Escape closes only the dialog', async () => {
    const p = await boot({ over: { 'GET /api/comm-tags': () => { throw new Error('Try again later'); } } });
    await p.openRow();
    await p.openTags();
    expect([p.E('tags-msg').textContent, p.boxes(), p.E('tag-new-btn').hidden]).toEqual(['Couldn\'t load the tags: Try again later', [], true]);
    p.doc.dispatchEvent(new p.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect([isOpen(p), p.E('thread-tags').hidden]).toEqual([false, false]);
    expect(p.errors).toEqual([]);
  });
});

describe('what is on its way when something else happens', () => {
  const slow = () => { const waits = []; return { waits, take: () => new Promise((r) => { waits.push(r); }) }; };

  test('a dialog closed and opened again: the first one\'s late answer, or its failure, does not touch the second', async () => {
    for (const how of ['answers', 'fails']) {
      const waits = [];
      const p = await boot({ over: { 'GET /api/mail/messages/11/tags': () => new Promise((yes, no) => { waits.push([yes, no]); }) } });
      await p.openRow();
      p.E('tags-btn').click();
      await tick(p.window, 20);
      p.E('tags-close').click();
      p.E('f-tag').click();
      await tick(p.window, 40);
      if (how === 'answers') waits[0][0]({ tags: [on(LIST[1])], history: [] }); else waits[0][1](new Error('late'));
      await tick(p.window, 40);
      expect([how, p.E('tag-new-btn').hidden, p.names().length, p.E('tags-msg').textContent, p.strip()]).toEqual([how, true, 4, '', ['Urgent']]);
      expect(p.errors).toEqual([]);
    }
  });

  test('the tab shown again behind an open dialog reads nothing; with it closed, it does', async () => {
    const p = await boot();
    await p.openRow();
    await p.openTags();
    const n = p.lists().length;
    p.window.ycBecameVisible(); await tick(p.window, 40);
    expect(p.lists()).toHaveLength(n);
    p.E('tags-close').click();
    p.window.ycBecameVisible(); await tick(p.window, 40);
    expect(p.lists()).toHaveLength(n + 1);
  });

  test('a colour that is not one plain word is gray, never a class of its own', async () => {
    const p = await boot({ rows: [ROW(11, 'root@x.test', [{ id: 7, name: 'Odd', colour: 'red hidden' }, { id: 8, name: 'Odder', colour: 'RED' }])] });
    expect([...p.doc.querySelectorAll('.msg .chip.tag')].map((c) => c.className)).toEqual(['chip tag tg-gray', 'chip tag tg-gray']);
  });

  test('a list and a conversation asked for before a tick was saved do not paint the old tags back', async () => {
    const list = slow(); const thread = slow(); let hold = false;
    const p = await boot({ over: { 'GET /api/mail/messages': () => (hold ? list.take() : undefined), 'GET /api/mail/threads/ROOT%40x.test': thread.take } });
    await p.openRow();
    await p.openTags();
    hold = true;
    p.window.eval('loadList({ silent: true })');
    p.window.eval('openMessage(state.messages[1])');
    await tick(p.window, 20);
    p.box(2).click(); await tick(p.window, 60);
    expect(p.rowChips(11)).toEqual(['Urgent', 'billing']);
    list.waits[0]({ messages: fresh(ROWS()), next_cursor: null });
    thread.waits[0]({ thread_key: 'ROOT@x.test', subject: 's', truncated: false, messages: [{ ...ROW(11, 'root@x.test'), attachments: [], body_text: 'b' }], tags: [on(LIST[0])] });
    await tick(p.window, 60);
    expect([p.rowChips(11), p.rowChips(12), p.rowChips(13), p.strip()]).toEqual([['Urgent', 'billing'], ['Urgent', 'billing'], ['Urgent', 'billing', '+2'], ['Urgent', 'billing']]);
    // what is asked for afterwards is the server's word again
    hold = false;
    p.window.eval('loadList({ silent: true })'); await tick(p.window, 60);
    expect(p.rowChips(11)).toEqual(['Urgent']);
    expect(p.errors).toEqual([]);
  });

  test('a marker while this pane is saving: another conversation is read at once; the same one is read again after the save; its own never', async () => {
    const save = slow();
    const p = await boot({ over: { 'POST /api/mail/messages/11/tags': () => save.take().then(() => undefined), 'GET /api/mail/messages/13/tags': () => ({ tags: [LIST[3]] }) } });
    const reads = () => p.tags('GET').map((c) => c.url);
    await p.openRow();
    await p.openTags();
    const own = ['/api/mail/messages/11/tags'];
    expect(reads()).toEqual(own);
    p.box(2).click(); await tick(p.window, 20);
    p.window.YC.emit('mail:13', { tags_changed: 1, thread_key: 'other@x.test' }, 'test'); await tick(p.window, 40);
    expect([reads(), p.rowChips(13)]).toEqual([[...own, '/api/mail/messages/13/tags'], ['Zed']]);
    p.window.YC.emit('mail:12', { tags_changed: 1, thread_key: 'ROOT@x.test' }, 'test'); await tick(p.window, 40);
    expect(reads()).toHaveLength(2);
    save.waits[0](); await tick(p.window, 60);
    expect(reads()).toEqual([...own, '/api/mail/messages/13/tags', '/api/mail/messages/11/tags']);
    p.box(3).click(); await tick(p.window, 20); save.waits[1](); await tick(p.window, 60);
    expect(reads()).toHaveLength(3);
  });
});

describe('a new tag is a step of its own', () => {
  test('the window closed while it is made: it is put on that conversation all the same, and a toast says so; so does a failure', async () => {
    for (const [post, puts, said] of [
      [() => undefined, 1, '“New one” is on the shared list and on that conversation'],
      [() => { throw new Error('No connection'); }, 0, "Couldn't create the tag: No connection"],
    ]) {
      let go;
      const p = await boot({ over: { 'POST /api/comm-tags': () => new Promise((r) => { go = r; }).then(post) } });
      await p.openRow();
      await p.openTags();
      p.E('tag-new-btn').click();
      p.E('tag-name').value = 'New one';
      p.E('tag-create').click(); await tick(p.window, 20);
      p.E('tags-close').click();
      go(); await tick(p.window, 80);
      expect([p.tags('POST').length, p.E('toast').textContent, isOpen(p), p.rowChips(11)]).toEqual([puts, said, false, puts ? ['Urgent', 'New one'] : ['Urgent']]);
      expect(p.errors).toEqual([]);
    }
  });

  test('the search box narrows and never makes one', async () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ id: 10 + i, name: `Tag ${i}`, colour: 'gray' }));
    const p = await boot({ db: { list: [...LIST, ...many] } });
    await p.openRow();
    await p.openTags();
    expect(p.E('tags-q').hidden).toBe(false);
    p.type('tags-q', 'URG');
    expect(p.names()).toEqual(['Urgent']);
    p.type('tags-q', 'Urgnt');
    expect([p.names(), p.E('tags-list').textContent]).toEqual([[], 'No tag has that in its name.']);
    p.E('tags-q').dispatchEvent(new p.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await tick(p.window, 40);
    expect([p.calls.filter((c) => c.url === '/api/comm-tags' && c.method === 'POST'), p.tags('POST'), p.E('tag-new').hidden]).toEqual([[], [], true]);
  });

  test('New tag…: a name and one of the palette\'s colours; made, ticked and in the list; the step says it is for everybody', async () => {
    const p = await boot();
    await p.openRow();
    await p.openTags();
    expect([p.E('tag-new').hidden, p.E('tag-new-btn').hidden]).toEqual([true, false]);
    p.E('tag-new-btn').click();
    expect([p.E('tag-new').hidden, p.E('tag-new-btn').getAttribute('aria-expanded')]).toEqual([false, 'true']);
    expect(p.E('tag-new').textContent).toMatch(/shared list: everyone sees it/);
    expect([...p.doc.querySelectorAll('#tag-colours input')].map((r) => [r.value, r.checked])).toEqual(PALETTE.map((c, i) => [c, i === 0]));
    p.E('tag-name').value = 'Chapter 13';
    p.doc.querySelector('#tag-colours input[value="green"]').click();
    p.E('tag-create').click();
    await tick(p.window, 80);
    expect(p.calls.filter((c) => c.method === 'POST' && /tags/.test(c.url)).map((c) => [c.url, c.payload])).toEqual([['/api/comm-tags', { name: 'Chapter 13', colour: 'green' }], ['/api/mail/messages/11/tags', { tag_id: 50 }]]);
    expect([p.strip(), p.box(50).checked, p.names(), p.E('tag-new').hidden]).toEqual([['Urgent', 'Chapter 13'], true, ['<b>Plan</b> review with counsel', 'billing', 'Chapter 13', 'Urgent', 'Zed'], true]);
    expect(p.errors).toEqual([]);
  });

  test('refused: the server\'s reason, the step stays with what was typed; made but not put on: it says so', async () => {
    const p = await boot({ over: { 'POST /api/comm-tags': (b) => { if (b.name === 'urgent') throw new Error('There is already a tag "Urgent". Pick it from the list.'); }, 'POST /api/mail/messages/11/tags': () => { throw new Error('down'); } } });
    await p.openRow();
    await p.openTags();
    p.E('tag-new-btn').click();
    p.E('tag-name').value = 'urgent';
    p.E('tag-create').click();
    await tick(p.window, 40);
    expect([p.E('tags-msg').textContent, p.E('tag-new').hidden, p.E('tag-name').value, p.E('tag-create').disabled, p.tags('POST').length]).toEqual(['Couldn\'t create the tag: There is already a tag "Urgent". Pick it from the list.', false, 'urgent', false, 0]);
    p.E('tag-name').value = 'New one';
    p.E('tag-create').click();
    await tick(p.window, 60);
    expect([p.E('tags-msg').textContent, p.box(50).checked]).toEqual(['“New one” is on the shared list now, but it could not be put on this conversation. Tick it to try again.', false]);
  });
});

describe('the filter', () => {
  test('pick a tag: the list asks for it, the chip names it, it counts as a filter; click again clears; nothing can be ticked or made there', async () => {
    const p = await boot();
    p.E('f-tag').click();
    await tick(p.window, 40);
    expect([isOpen(p), p.boxes(), p.E('tag-new-btn').hidden, p.names().length, p.tags().length]).toEqual([true, [], true, 4, 0]);
    p.doc.querySelector('#tags-list button[data-row="2"]').click();
    await tick(p.window, 40);
    expect([isOpen(p), p.E('f-tag').getAttribute('aria-pressed'), p.E('f-tag-n').textContent]).toEqual([false, 'true', 'billing']);
    expect(p.lists().pop().payload).toMatchObject({ tag_id: 2 });
    expect(p.E('fbar-btn').textContent).toMatch(/\(1\)/);
    p.E('f-unread').click();                              // with another filter
    await tick(p.window, 40);
    expect(p.lists().pop().payload).toMatchObject({ tag_id: 2, unread_only: 1 });
    p.E('f-tag').click();
    await tick(p.window, 40);
    expect([p.E('f-tag').getAttribute('aria-pressed'), p.E('f-tag-n').textContent, 'tag_id' in p.lists().pop().payload]).toEqual(['false', 'Tag…', false]);
    expect(p.errors).toEqual([]);
  });

  test('an empty answer empties the list; a tag taken off under the filter re-reads it', async () => {
    let rows = ROWS();
    const p = await boot({ over: { 'GET /api/mail/messages': () => ({ messages: fresh(rows), next_cursor: null }) } });
    await p.openRow();
    p.E('f-tag').click(); await tick(p.window, 40);
    p.doc.querySelector('#tags-list button[data-row="1"]').click(); await tick(p.window, 40);
    const n = p.lists().length;
    await p.openTags();
    rows = [];
    p.box(1).click();
    await tick(p.window, 400);
    expect([p.lists().length, p.doc.querySelectorAll('#msg-list .msg').length]).toEqual([n + 1, 0]);
  });

  test('a saved view with a tag: applied by id, named once the list is read', async () => {
    const p = await boot({ over: { 'GET /api/mail/views': () => ({ views: [{ id: 7, name: 'Hot', filters: { tag_id: 1 }, shared: false, mine: true }] }) } });
    [...p.doc.querySelectorAll('button')].find((b) => b.textContent.trim().startsWith('Hot')).click();
    expect(p.E('f-tag-n').textContent).toBe('One tag');
    await tick(p.window, 60);
    expect([p.lists().pop().payload.tag_id, p.E('f-tag-n').textContent, p.calls.filter((c) => c.url === '/api/comm-tags').length]).toEqual([1, 'Urgent', 1]);
    p.window.eval('openViews()');
    expect(p.E('views-backdrop').textContent).toContain('tagged “Urgent”');
  });
});

describe('a tag changed in another frame', () => {
  test('its conversation is read once and painted in place, rows and strip; one not shown is not read', async () => {
    const p = await boot();
    await p.openRow();
    const lists = p.lists().length;
    p.db.tags = [on(LIST[1])];
    p.window.YC.emit('mail:12', { tags_changed: 1, thread_key: 'ROOT@x.test' }, 'test');
    await tick(p.window, 350);
    expect([p.tags('GET').map((c) => c.url), p.strip(), p.rowChips(11), p.rowChips(12), p.lists().length]).toEqual([['/api/mail/messages/12/tags'], ['billing'], ['billing'], ['billing'], lists]);
    p.window.YC.emit('mail:900', { tags_changed: 1, thread_key: 'elsewhere@x.test' }, 'test');
    p.window.YC.emit('mail:901', { tags_changed: 1, thread_key: null }, 'test');
    await tick(p.window, 60);
    expect(p.tags('GET')).toHaveLength(1);
    expect(p.errors).toEqual([]);
  });

  test('two markers quickly: an older answer that comes last is dropped', async () => {
    const waits = [];
    const p = await boot({ over: { 'GET /api/mail/messages/11/tags': () => new Promise((r) => { waits.push(r); }) } });
    const mark = () => p.window.YC.emit('mail:11', { tags_changed: 1, thread_key: 'root@x.test' }, 'test');
    mark(); mark();
    await tick(p.window, 20);
    waits[1]({ tags: [LIST[1]] }); await tick(p.window, 20);
    waits[0]({ tags: [LIST[3]] }); await tick(p.window, 20);
    expect(p.rowChips(11)).toEqual(['billing']);
  });
});
