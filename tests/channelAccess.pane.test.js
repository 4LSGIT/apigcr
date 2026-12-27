// tests/channelAccess.pane.test.js
//
/**
 * public/js/channelAccess.js — the one Access screen (who may Read / Send /
 * Manage a mailbox or a phone line), alone in a bare page over a stand-in for
 * the grant routes that a test can hold, refuse, or lose the answer of. Driven
 * by pressing the rendered controls. The pages that mount it:
 * tests/channelEveryone.pane.test.js (mailboxAdmin.html, both kinds),
 * tests/mySettings.test.js (settings.html, against the real routers).
 *
 * jsdom applies no layout: that a row stacks on a phone and nothing runs off a
 * 320 px page was measured in Chromium, not here.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public/js/channelAccess.js'), 'utf8');
const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => d.window.close()); });

const ME = 6;
const g = (id, user, name, flags = 'R', over = {}) => ({
  id, user, user_name: name, username: String(name).toUpperCase(), user_auth: 'authorized',
  can_read: flags.includes('R'), can_send: flags.includes('S'), can_manage: flags.includes('M'), granted_by: 6, granted_by_username: 'IT', ...over,
});
const ALL = (flags = 'R', over = {}) => g(60, null, 'Everyone (all staff)', flags, { everyone: true, username: null, ...over });
const RENA = (flags = 'RS') => g(50, 22, 'Rena', flags);
const MINE = (flags = 'RSM') => g(51, ME, 'Fred', flags);
const USERS = [{ user: 22, user_name: 'Rena' }, { user: 9, user_name: 'Nobody' }, { user: ME, user_name: 'Fred' }, { user: 31, username: 'temp' }];
const fail = (status, message) => Object.assign(new Error(message), status ? { status } : {});
const deferred = () => { let go; const p = new Promise((r) => { go = r; }); return { p, go }; };

const KINDS = {
  mailbox: { base: '/api/mailboxes', empty: 'No grants — only superusers can use this mailbox.', hint: /^Changes save as you tick\. A grant keeps at least one box ticked/ },
  phone_line: { base: '/api/phone-lines', empty: 'No grants — only superusers (and, read-only, attorneys) can use this line.', hint: /^Read = this line's texts and calls in Comms/ },
};

function page(kind) {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body><div id="a"></div><div id="b"></div><button id="elsewhere"></button></body></html>', { runScripts: 'dangerously', pretendToBeVisual: true });
  DOMS.push(dom);
  const { window: w } = dom; const d = w.document;
  const { base } = KINDS[kind];
  const t = {
    w, d, stored: {}, calls: [], errors: [], confirms: [], answer: true, toasts: [], changed: [], closed: 0,
    // before[METHOD](url): awaited before the store is touched; after[METHOD]: before the answer goes back. Either may throw.
    before: {}, after: {},
  };
  w.addEventListener('error', (e) => t.errors.push(String(e.error || e.message)));
  w.addEventListener('unhandledrejection', (e) => t.errors.push(String(e.reason)));
  w.confirm = (q) => { t.confirms.push(q); return t.answer; };
  let next = 100;
  t.apiSend = async (url, method, body) => {
    t.calls.push([method, url, body == null ? null : JSON.parse(JSON.stringify(body))]);
    if (t.before[method]) await t.before[method](url);
    const m = new RegExp(`^${base}/(\\d+)/grants(?:/(\\d+))?$`).exec(url);
    if (!m) throw new Error(`not modelled: ${method} ${url}`);
    const list = t.stored[m[1]] || (t.stored[m[1]] = []);
    const at = list.findIndex((x) => String(x.id) === m[2]);
    let out;
    if (method === 'GET') out = { [kind === 'mailbox' ? 'mailbox_id' : 'line_id']: Number(m[1]), grants: list.map((x) => ({ ...x })) };
    else if (method === 'POST') {
      const { everyone, user, ...flags } = body;
      const row = everyone ? { ...ALL(''), ...flags } : { ...g(++next, user, USERS.find((u) => u.user === user).user_name, ''), ...flags };
      list.push(row);
      out = { grant: { ...row } };
    } else {
      if (at < 0) throw fail(404, 'Grant not found here');
      if (method === 'PATCH') { Object.assign(list[at], body); out = { grant: { ...list[at] } }; } else { list.splice(at, 1); out = { status: 'success' }; }
    }
    if (t.after[method]) await t.after[method](url);
    return out;
  };
  const s = d.createElement('script'); s.textContent = SRC; d.body.appendChild(s);
  t.settle = () => new Promise((r) => w.setTimeout(r, 15));
  t.mount = async (opts = {}, host = 'a') => {
    const h = w.YCChannelAccess.mount(d.getElementById(host), {
      apiSend: t.apiSend, kind, channelId: 3, title: 'Box three', users: () => USERS, viewer: { userId: ME, su: true },
      toast: (x) => t.toasts.push(x), onChanged: (c) => t.changed.push(c), onClosed: () => { t.closed++; }, ...opts,
    });
    await t.settle();
    return h;
  };
  t.q = (sel, host = 'a') => d.getElementById(host).querySelector(sel);
  t.all = (f, host) => t.q(`[data-acc-all="${f}"]`, host);
  t.box = (id, f, host) => t.q(`tr[data-grant="${id}"] [data-acc-flag="${f}"]`, host);
  t.rm = (id, host) => t.q(`tr[data-grant="${id}"] [data-acc-act="remove"]`, host);
  t.add = (host) => t.q('[data-acc-act="add"]', host);
  t.pick = (host) => t.q('[data-acc-user]', host);
  t.text = (sel, host) => { const n = sel === '' ? d.getElementById(host || 'a') : t.q(sel, host); return n ? n.textContent.replace(/\s+/g, ' ').trim() : null; };
  t.msg = (host) => t.text('[data-acc-msg]', host);
  t.people = (host) => t.text('[data-acc-people]', host);
  t.flags = (id) => ['can_read', 'can_send', 'can_manage'].map((f) => t.box(id, f).checked);
  t.ticks = (host) => ['can_read', 'can_send'].map((f) => t.all(f, host).checked);
  t.press = async (n) => { n.click(); await t.settle(); };
  /** A press that no `disabled` stops: what a second event reaching the page would do. */
  t.force = async (n) => {
    n.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
    if (n.type === 'checkbox') n.dispatchEvent(new w.Event('change', { bubbles: true }));
    await t.settle();
  };
  t.writes = () => t.calls.filter((c) => c[0] !== 'GET').map((c) => [c[0], c[1].slice(base.length), c[2]]);
  t.reads = () => t.calls.filter((c) => c[0] === 'GET').length;
  return t;
}

describe.each(Object.entries(KINDS))('%s', (kind, K) => {
  const make = (stored) => { const t = page(kind); Object.assign(t.stored, stored); return t; };

  // ── What it shows ──
  test('Loading, then the Everyone entry, the people, the Add row and the hints; one read of its own route', async () => {
    const t = make({ 3: [RENA('RS'), MINE(), g(52, 40, 'Gone', 'R', { user_auth: 'disabled', granted_by_username: null, granted_by: 8 }), ALL('S')] });
    const hold = deferred(); t.before.GET = () => hold.p;
    await t.mount({ sub: 'three@firm.test', inactive: true });
    expect([t.people(), t.all('can_read').disabled, t.all('can_send').disabled, t.add().disabled]).toEqual(['Loading…', true, true, true]);
    hold.go(); await t.settle();
    expect(t.calls).toEqual([['GET', `${K.base}/3/grants`, null]]);
    expect(t.text('.yc-acc-title')).toBe('Access — Box three three@firm.test inactive');
    expect(t.text('.yc-acc-all')).toBe('Everyone (all staff) Read Send Every staff member, now and in future, gets what is ticked here; untick both to take it away. Manage is always given by name.');
    expect(t.ticks()).toEqual([false, true]);
    expect([...t.d.querySelectorAll('th')].map((x) => x.textContent)).toEqual(['User', 'Read', 'Send', 'Manage', '']);
    expect([...t.d.querySelectorAll('.yc-acc-name')].map((x) => x.textContent)).toEqual(['Rena granted by IT', 'Fred you granted by IT', 'Gone disabled granted by user 8']);
    expect([t.flags(50), t.flags(51), t.flags(52)]).toEqual([[true, true, false], [true, true, true], [true, false, false]]);
    expect([...t.pick().options].map((o) => [o.value, o.textContent])).toEqual([['9', 'Nobody'], ['31', 'temp']]);
    expect([...t.d.querySelectorAll('[data-acc-new]')].map((x) => x.checked)).toEqual([true, false, false]);
    const hints = [...t.d.querySelectorAll('.yc-hint')];
    expect(hints).toHaveLength(2);
    expect(hints[1].textContent).toMatch(K.hint);
    expect(t.d.querySelector('.yc-flabel').textContent).toBe('Everyone (all staff)');
    expect([t.msg(), t.toasts, t.changed, t.errors]).toEqual(['', [], [], []]);
  });

  test('each control names what it is for; the phone layout has its labels; no inline style, one style sheet for all', async () => {
    const t = make({ 3: [RENA()], 4: [] });
    await t.mount(); await t.mount({ channelId: 4 }, 'b');
    expect(t.box(50, 'can_send').getAttribute('aria-label')).toBe('Send for Rena');
    expect(t.all('can_read').getAttribute('aria-label')).toBe('Read for Everyone (all staff)');
    expect(t.pick().getAttribute('aria-label')).toBe('Person to give access to Box three');
    expect(t.d.getElementById(t.q('.yc-acc-all', 'b').getAttribute('aria-labelledby'))).toBe(t.q('.yc-flabel', 'b'));
    expect(['can_read', 'can_send', 'can_manage'].map((f) => t.box(50, f).closest('td').dataset.label)).toEqual(['Read', 'Send', 'Manage']);
    expect(t.d.querySelectorAll('[style]')).toHaveLength(0);
    expect(t.d.querySelectorAll('style')).toHaveLength(1);
  });

  test('nobody by name: said by kind, by the host\'s words, or "by name" when it is open to Everyone', async () => {
    const t = make({ 3: [] });
    await t.mount();
    expect(t.people()).toBe(K.empty);
    await t.press(t.all('can_read'));
    expect(t.people()).toBe('No one has access by name.');
    await t.mount({ channelId: 4, empty: 'Nobody here.', person: 'Person', hint: '', onClosed: undefined }, 'b');
    expect([t.people('b'), t.text('th', 'b'), t.d.querySelectorAll('#b .yc-hint').length, t.q('.yc-acc-title', 'b'), t.q('[data-acc-act="close"]', 'b')]).toEqual(['Nobody here.', 'Person', 1, null, null]);
  });

  test('what comes from the server is text: names, granted-by, a refusal, the title', async () => {
    const evil = '<img src=x onerror="window.__xss=1">';
    const t = make({ 3: [g(50, 22, evil, 'RS', { granted_by_username: evil })] });
    await t.mount({ title: evil, sub: evil, users: () => [{ user: 9, user_name: evil }] });
    t.before.PATCH = () => { throw fail(400, evil); };
    await t.press(t.box(50, 'can_manage'));
    expect(t.d.querySelector('#a img')).toBe(null);
    expect([t.msg(), t.text('.yc-acc-name'), t.pick().options[0].textContent]).toEqual([`${evil}. What is shown now is what is stored.`, `${evil} granted by ${evil}`, evil]);
    expect(SRC).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);
  });

  // ── Changes ──
  test('Everyone: the first tick POSTs, the next PATCHes that flag, the last untick DELETEs; each read back', async () => {
    const t = make({ 3: [] });
    await t.mount();
    await t.press(t.all('can_read')); await t.press(t.all('can_send')); await t.press(t.all('can_read'));
    expect(t.ticks()).toEqual([false, true]);
    await t.press(t.all('can_send'));
    expect(t.writes()).toEqual([
      ['POST', '/3/grants', { everyone: true, can_read: true, can_send: false }], ['PATCH', '/3/grants/60', { can_send: true }],
      ['PATCH', '/3/grants/60', { can_read: false }], ['DELETE', '/3/grants/60', null]]);
    expect([t.ticks(), t.reads(), t.toasts]).toEqual([[false, false], 5, Array(4).fill('Access updated')]);
    expect(t.changed).toEqual(Array(4).fill({ refused: false, read: true, everyone: true, self: false }));
  });

  test('a person\'s tick PATCHes the one flag; the row shows the server\'s answer, whatever else changed in it, without another read', async () => {
    const t = make({ 3: [RENA('RS')] });
    await t.mount();
    t.stored[3][0].can_send = false; // someone else, meanwhile
    const row = t.q('tr[data-grant="50"]');
    await t.press(t.box(50, 'can_manage'));
    expect(t.writes()).toEqual([['PATCH', '/3/grants/50', { can_manage: true }]]);
    expect([t.flags(50), t.q('tr[data-grant="50"]') === row, t.reads(), t.box(50, 'can_manage').disabled]).toEqual([[true, false, true], true, 1, false]);
    expect([t.toasts, t.changed]).toEqual([['Access updated'], [{ refused: false, read: true, everyone: false, self: false }]]);
  });

  test('Add POSTs the person and the ticks, then starts afresh: they are off the list, only Read is ticked', async () => {
    const t = make({ 3: [] });
    await t.mount();
    t.pick().value = '9';
    t.q('[data-acc-new="can_read"]').click(); t.q('[data-acc-new="can_manage"]').click();
    await t.press(t.add());
    expect(t.writes()).toEqual([['POST', '/3/grants', { user: 9, can_read: false, can_send: false, can_manage: true }]]);
    expect(t.flags(101)).toEqual([false, false, true]);
    expect([...t.pick().options].map((o) => o.value)).toEqual(['22', '6', '31']);
    expect([[...t.d.querySelectorAll('[data-acc-new]')].map((x) => x.checked), t.toasts, t.add().disabled]).toEqual([[true, false, false], ['Access granted'], false]);
  });

  test('Remove asks by the name the host gives the channel; no: nothing; yes: DELETE, read back; the Add list has them again', async () => {
    const t = make({ 3: [RENA()] });
    await t.mount({ named: 'the third one', users: () => USERS.slice(0, 1) });
    expect([t.text('[data-acc-user]'), t.add().disabled]).toEqual(['No one left to add', true]);
    t.answer = false;
    await t.press(t.rm(50));
    expect([t.confirms, t.writes()]).toEqual([["Remove Rena's access to the third one?"], []]);
    t.answer = true;
    await t.press(t.rm(50));
    expect([t.writes(), t.people(), t.toasts]).toEqual([[['DELETE', '/3/grants/50', null]], K.empty, ['Access removed']]);
    expect([t.pick().value, t.add().disabled]).toEqual(['22', false]);
  });

  test('the last tick of a person cannot go, and Add needs one: said here, nothing sent', async () => {
    const t = make({ 3: [RENA('R')] });
    await t.mount();
    await t.press(t.box(50, 'can_read'));
    expect([t.box(50, 'can_read').checked, t.msg()]).toEqual([true, 'A grant keeps at least one box ticked — use Remove to take access away.']);
    t.q('[data-acc-new="can_read"]').click();
    await t.press(t.add());
    expect([t.msg(), t.writes()]).toEqual(['Tick at least one of Read, Send, Manage.', []]);
    await t.press(t.box(50, 'can_send'));
    expect(t.msg()).toBe(''); // the next change takes the words away
  });

  test('a host without a toast: the screen says it went through, and stops saying it', async () => {
    const t = make({ 3: [RENA()] });
    await t.mount({ toast: undefined });
    const later = []; const real = t.w.setTimeout.bind(t.w);
    t.w.setTimeout = (f, ms) => (ms === 3000 ? later.push(f) : real(f, ms));
    await t.press(t.box(50, 'can_manage'));
    expect([t.msg(), t.q('[data-acc-msg]').classList.contains('yc-acc-ok')]).toEqual(['Access updated', true]);
    await t.press(t.rm(50));
    expect(t.msg()).toBe('Access removed');
    later[0](); // the first message's time is up: not the second's
    expect(t.msg()).toBe('Access removed');
    later[1]();
    expect(t.msg()).toBe('');
  });

  // ── Refused ──
  const CHANGES = [
    ['Everyone', 'PATCH', (t) => t.all('can_send')], ['a person', 'PATCH', (t) => t.box(50, 'can_manage')],
    ['Add', 'POST', (t) => t.add()], ['Remove', 'DELETE', (t) => t.rm(50)],
  ];
  test.each(CHANGES)('%s refused (%s): what is stored is read again and shown, under the server\'s words', async (_n, method, at) => {
    const t = make({ 3: [RENA('RS'), ALL('R')] });
    await t.mount();
    for (const [status, said] of [[403, 'No.'], [409, 'Someone else changed this meanwhile. No.'], [404, 'Someone else changed this meanwhile. No.'], [0, 'No.']]) {
      t.stored[3][0].can_send = !t.stored[3][0].can_send;
      t.before[method] = () => { throw fail(status, 'No.'); }; // its own full stop is not doubled
      const n = t.reads();
      await t.press(at(t));
      expect([t.msg(), t.reads() - n]).toEqual([`${said} What is shown now is what is stored.`, 1]);
      expect([t.flags(50), t.ticks(), at(t).disabled]).toEqual([[true, t.stored[3][0].can_send, false], [true, false], false]);
    }
    expect([t.toasts, t.changed[0]]).toEqual([[], { refused: true, read: true, everyone: _n === 'Everyone', self: false }]);
    delete t.before[method];
    t.answer = true;
    await t.press(at(t));
    expect(t.msg()).toBe('');
  });

  test.each(CHANGES)('%s refused, and what is stored cannot be read: both said, "—", nothing left to tick; a later read brings it back', async (_n, method, at) => {
    const t = make({ 3: [RENA(), ALL('R')] });
    const h = await t.mount();
    t.before[method] = () => { throw fail(403, 'Manage permission required'); };
    t.before.GET = () => { throw fail(500, 'down'); };
    await t.press(at(t));
    expect([t.msg(), t.people(), t.ticks()]).toEqual(["Manage permission required. Couldn't load access: down", '—', [false, false]]);
    expect([t.all('can_read').disabled, t.all('can_send').disabled, t.q('[data-acc-flag]')]).toEqual([true, true, null]);
    const n = t.writes().length;
    await t.force(t.all('can_read'));
    expect([t.writes().length, t.changed]).toEqual([n, [expect.objectContaining({ refused: true, read: false })]]);
    t.before = {};
    await h.reload();
    expect([t.msg(), t.flags(50), t.ticks()]).toEqual(['Manage permission required. What is shown now is what is stored.', [true, true, false], [true, false]]);
  });

  test('a first read that fails says so, and a good one takes the words away', async () => {
    const t = make({ 3: [] });
    t.before.GET = () => { throw fail(500, 'down'); };
    const h = await t.mount();
    expect([t.msg(), t.people(), t.all('can_read').disabled]).toEqual(["Couldn't load access: down", '—', true]);
    t.before = {};
    await h.reload();
    expect([t.msg(), t.people(), t.all('can_read').disabled]).toEqual(['', K.empty, false]);
  });

  test('the users cannot be read: said, nobody offered; asked again at the next read', async () => {
    const t = make({ 3: [RENA()] });
    let up = false;
    const h = await t.mount({ users: async () => { if (!up) throw new Error('nope'); return USERS; } });
    expect([t.msg(), t.text('[data-acc-user]'), t.add().disabled, t.flags(50)]).toEqual(["Couldn't load users: nope", '—', true, [true, true, false]]);
    up = true;
    await h.reload(); await t.settle();
    expect([t.msg(), t.pick().options.length, t.add().disabled]).toEqual(['', 3, false]);
  });

  test('the users known, then not readable once: said, and they stay on offer; the person chosen stays chosen through it and through the next good read', async () => {
    const t = make({ 3: [RENA()] });
    let read = () => USERS;
    const h = await t.mount({ users: async () => read() });
    t.pick().value = '31';
    const now = () => [t.msg(), [...t.pick().options].map((o) => o.value), t.pick().value, t.add().disabled];
    const offered = ['9', String(ME), '31'];
    read = () => { throw new Error('nope'); };
    await h.reload(); await t.settle();
    expect(now()).toEqual(["Couldn't load users: nope", offered, '31', false]);
    read = () => USERS;
    await h.reload(); await t.settle();
    expect(now()).toEqual(['', offered, '31', false]);
    read = () => USERS.slice(0, 3); // the person chosen is gone
    await h.reload(); await t.settle();
    expect(now()).toEqual(['', ['9', String(ME)], '9', false]);
  });

  // ── On its way ──
  test.each(CHANGES)('%s on its way (%s) cannot be sent twice: not by a second press, not after another change redrew the screen, not after leaving and coming back', async (name, method, at) => {
    const t = make({ 3: [RENA('RS'), g(53, 41, 'Other', 'RS'), ALL('R')], 4: [RENA('R'), ALL('R')] });
    let h = await t.mount();
    expect(h.isBusy()).toBe(false);
    const hold = deferred(); let first = true;
    t.before[method] = () => { if (first) { first = false; return hold.p; } return null; };
    await t.press(at(t));
    expect([at(t).disabled, h.isBusy(), t.writes().length]).toEqual([true, true, 1]);
    await t.force(at(t));
    // another control of the same channel stays free, and its refusal draws the whole screen again
    const other = () => (name === 'a person' || name === 'Remove' ? t.all('can_send') : t.box(53, 'can_manage'));
    expect(other().disabled).toBe(false);
    t.stored[3].find((x) => x.id === 53).can_send = false;
    const n = t.reads();
    t.before.PATCH = () => { throw fail(400, 'No'); }; // the one on its way is past this
    await t.press(other());
    expect([t.reads(), t.box(53, 'can_send').checked]).toEqual([n + 1, false]);
    expect(at(t).disabled).toBe(true);
    await t.force(at(t));
    // another channel in this host: free
    h = await t.mount({ channelId: 4 });
    expect([at(t).disabled, h.isBusy()]).toEqual([false, false]);
    h = await t.mount();
    expect([at(t).disabled, h.isBusy()]).toEqual([true, true]);
    await t.force(at(t));
    expect(t.writes().filter((x) => x[1].startsWith('/3/'))).toHaveLength(2); // its own, and the refused one
    delete t.before.PATCH;
    hold.go(); await t.settle();
    // …answered: the screen there is now shows what it left
    expect(h.isBusy()).toBe(false);
    if (name === 'Everyone') expect([t.ticks(), t.all('can_send').disabled]).toEqual([[true, true], false]);
    if (name === 'a person') expect([t.flags(50), t.box(50, 'can_manage').disabled]).toEqual([[true, true, true], false]);
    if (name === 'Add') expect([t.flags(101), t.add().disabled]).toEqual([[true, false, false], false]);
    if (name === 'Remove') expect(t.q('tr[data-grant="50"]')).toBe(null);
    expect(t.errors).toEqual([]);
  });

  test('a person\'s tick on its way: the row\'s Remove waits for it; a Remove on its way holds the ticks', async () => {
    const t = make({ 3: [RENA('RS')] });
    await t.mount();
    let hold = deferred(); t.before.PATCH = () => hold.p;
    await t.press(t.box(50, 'can_manage'));
    expect([t.rm(50).disabled, t.box(50, 'can_read').disabled, t.box(50, 'can_manage').checked]).toEqual([true, false, true]);
    hold.go(); await t.settle();
    expect(t.rm(50).disabled).toBe(false);
    hold = deferred(); t.before.DELETE = () => hold.p;
    await t.press(t.rm(50));
    expect(['can_read', 'can_send', 'can_manage'].map((f) => t.box(50, f).disabled)).toEqual([true, true, true]);
    hold.go(); await t.settle();
  });

  test('refused after leaving and coming back: said on the screen there is now', async () => {
    const t = make({ 3: [RENA()], 4: [] });
    await t.mount();
    const hold = deferred(); t.before.PATCH = () => hold.p.then(() => { throw fail(403, 'No'); });
    await t.press(t.box(50, 'can_manage'));
    await t.mount({ channelId: 4 }); await t.mount();
    hold.go(); await t.settle();
    expect([t.msg(), t.flags(50)]).toEqual(['No. What is shown now is what is stored.', [true, true, false]]);
  });

  // ── Answers out of order ──
  // Each write is stored when it is sent; its answer waits for its turn.
  const queue = (t) => {
    const held = [];
    const wait = () => { const h = deferred(); held.push(h); return h.p; };
    for (const m of ['POST', 'PATCH', 'DELETE']) t.after[m] = wait;
    return held;
  };
  const stored = (t, id) => { const x = t.stored[3].find((r) => r.id === id); return [x.can_read, x.can_send, x.can_manage]; };
  const PAIRS = [
    ['two ticks of a person', 'R', (t) => [t.box(50, 'can_send'), t.box(50, 'can_manage')], [true, true, true]],
    ['two unticks of a person', 'RSM', (t) => [t.box(50, 'can_send'), t.box(50, 'can_manage')], [true, false, false]],
    ['Everyone, then a person', 'R', (t) => [t.all('can_send'), t.box(50, 'can_manage')], [true, false, true]],
    ['a person, then Everyone', 'R', (t) => [t.box(50, 'can_manage'), t.all('can_send')], [true, false, true]],
  ];
  describe.each(PAIRS)('%s, one after the other', (_n, flags, at, left) => {
    test.each([['in order', [0, 1]], ['the later first', [1, 0]]])('answered %s: what is shown is what is stored', async (_o, order) => {
      const t = make({ 3: [RENA(flags), ALL('R')] });
      const h = await t.mount();
      const held = queue(t);
      for (const i of [0, 1]) await t.press(at(t)[i]);
      expect(held).toHaveLength(2);
      for (const i of order) { held[i].go(); await t.settle(); }
      expect([stored(t, 50), t.flags(50)]).toEqual([left, left]);
      expect(t.ticks()).toEqual(['can_read', 'can_send'].map((f) => t.stored[3][1][f]));
      expect([h.isBusy(), t.d.querySelectorAll(':disabled').length, t.changed.length, t.errors]).toEqual([false, 0, 2, []]);
    });
  });

  test('the later tick answered while the earlier one is still on its way to the server: that box stays pressed and held', async () => {
    const t = make({ 3: [RENA('R')] });
    await t.mount();
    const hold = deferred(); let first = true;
    t.before.PATCH = () => { if (!first) return null; first = false; return hold.p; };
    await t.press(t.box(50, 'can_send')); await t.press(t.box(50, 'can_manage'));
    expect(stored(t, 50)).toEqual([true, false, true]);
    expect([t.flags(50), t.box(50, 'can_send').disabled, t.box(50, 'can_manage').disabled]).toEqual([[true, true, true], true, false]);
    hold.go(); await t.settle();
    expect([stored(t, 50), t.flags(50), t.box(50, 'can_send').disabled]).toEqual([[true, true, true], [true, true, true], false]);
  });

  test('the host reads again while a tick is on its way: the box shows what is stored, held, and the tick once it has landed', async () => {
    const t = make({ 3: [RENA('R')] });
    const h = await t.mount();
    const hold = deferred(); t.before.PATCH = () => hold.p;
    await t.press(t.box(50, 'can_send'));
    await h.reload();
    expect([t.flags(50), t.box(50, 'can_send').disabled]).toEqual([[true, false, false], true]);
    hold.go(); await t.settle();
    expect([stored(t, 50), t.flags(50), t.box(50, 'can_send').disabled]).toEqual([[true, true, false], [true, true, false], false]);
  });

  test('your own Manage given up while the read after an Add is on its way: Add is released and the host told of both', async () => {
    const t = make({ 3: [MINE()] });
    const h = await t.mount({ viewer: { userId: ME, su: false } });
    const unhandled = []; const onUnhandled = (e) => unhandled.push(String(e));
    process.on('unhandledRejection', onUnhandled);
    try {
      const slow = deferred(); t.after.GET = () => slow.p;
      await t.press(t.add());
      expect(t.changed).toEqual([]);
      await t.press(t.box(51, 'can_manage'));
      slow.go(); await t.settle();
      await new Promise((r) => setTimeout(r, 30)); // node reports a rejection after its microtasks
    } finally { process.off('unhandledRejection', onUnhandled); }
    expect([unhandled, t.errors, h.isBusy()]).toEqual([[], [], false]);
    expect(t.changed).toEqual([{ refused: false, read: false, everyone: false, self: true }, { refused: false, read: false, everyone: false, self: false }]);
    expect(t.people()).toBe('—');
    t.after = {};
    await t.mount();
    expect(t.add().disabled).toBe(false);
  });

  // ── The people Add offers ──
  test('the people are asked for again at every read: an empty answer is not the last word, a changed list is offered', async () => {
    const t = make({ 3: [RENA()] });
    let list = [];
    const h = await t.mount({ users: () => list });
    const offered = () => [...t.pick().options].map((o) => o.textContent);
    expect([offered(), t.add().disabled]).toEqual([['No one left to add'], true]);
    list = USERS.slice(1, 2);
    await h.reload();
    expect([offered(), t.add().disabled]).toEqual([['Nobody'], false]);
    list = USERS.slice(1, 3);
    await t.press(t.all('can_read')); // a change that is read back
    expect(offered()).toEqual(['Nobody', 'Fred']);
    list = USERS.slice(1);
    t.before.PATCH = () => { throw fail(400, 'No'); };
    await t.press(t.box(50, 'can_manage')); // a refusal
    expect(offered()).toEqual(['Nobody', 'Fred', 'temp']);
  });

  test('two answers about the people out of order: the newest stands; one that comes late does not undo a tick on its way', async () => {
    const t = make({ 3: [RENA('R')] });
    const asked = [];
    const h = await t.mount({ users: () => { const x = deferred(); asked.push(x); return x.p; } });
    h.reload(); await t.settle();
    const hold = deferred(); t.before.PATCH = () => hold.p;
    await t.press(t.box(50, 'can_send'));
    asked[1].go(USERS.slice(1, 2)); await t.settle();
    asked[0].go(USERS); await t.settle();
    expect([[...t.pick().options].map((o) => o.value), t.flags(50)]).toEqual([['9'], [true, true, false]]);
    hold.go(); await t.settle();
  });

  // ── Late answers ──
  test.each([
    ['refused', (t) => { t.before.PATCH = (() => { const b = t.before.PATCH; return async () => { await b(); throw fail(403, 'No'); }; })(); }, true],
    ['gone through', () => {}, false],
  ])('a change %s after its screen was left: the other channel\'s screen is not touched, the host is still told', async (_n, arrange, refused) => {
    const t = make({ 3: [RENA()], 4: [g(70, 9, 'Nobody', 'R')] });
    await t.mount();
    const hold = deferred(); t.before.PATCH = () => hold.p;
    arrange(t);
    await t.press(t.box(50, 'can_manage'));
    await t.mount({ channelId: 4, title: 'Box four' });
    const before = t.d.getElementById('a').innerHTML; const n = t.reads();
    hold.go(); await t.settle();
    expect([t.d.getElementById('a').innerHTML === before, t.reads() - n, t.errors]).toEqual([true, 0, []]);
    expect(t.changed).toEqual([{ refused, read: false, everyone: false, self: false }]);
  });

  test('a read that answers after its screen was left, or closed, draws nothing', async () => {
    const t = make({ 3: [RENA()], 4: [] });
    const hold = deferred(); t.after.GET = (url) => (/\/3\//.test(url) ? hold.p : null);
    await t.mount();
    await t.mount({ channelId: 4 });
    hold.go(); await t.settle();
    expect([t.people(), t.d.querySelectorAll('#a .yc-acc').length]).toEqual([K.empty, 1]);
    const again = deferred(); t.after.GET = () => again.p;
    const h = await t.mount();
    h.close();
    again.go(); await t.settle();
    expect([t.d.getElementById('a').innerHTML, t.errors, t.closed]).toEqual(['', [], 0]); // close() by the host is not reported back to it
  });

  test('closed while a refusal is being read again: the host is told it was not read', async () => {
    const t = make({ 3: [RENA()] });
    const h = await t.mount();
    const hold = deferred(); t.after.GET = () => hold.p;
    t.before.PATCH = () => { throw fail(400, 'No'); };
    await t.press(t.box(50, 'can_manage'));
    h.close();
    hold.go(); await t.settle();
    expect([t.changed, t.errors]).toEqual([[{ refused: true, read: false, everyone: false, self: false }], []]);
  });

  test('a read overtaken by a newer one is not drawn', async () => {
    const t = make({ 3: [RENA('R')] });
    const h = await t.mount();
    const slow = deferred(); let n = 0;
    t.after.GET = () => (n++ ? null : slow.p);
    h.reload();
    await t.settle();
    t.stored[3] = [RENA('RSM')];
    await h.reload();
    expect(t.flags(50)).toEqual([true, true, true]);
    slow.go(); await t.settle();
    expect(t.flags(50)).toEqual([true, true, true]);
  });

  test('a change that lands while a read from before it is on its way: read again, so the older answer cannot undo it', async () => {
    const t = make({ 3: [RENA('R')] });
    const h = await t.mount();
    const slow = deferred(); let n = 0;
    t.after.GET = () => (n++ ? null : slow.p);
    h.reload(); // answered with what was stored before the tick
    await t.settle();
    await t.press(t.box(50, 'can_send'));
    slow.go(); await t.settle();
    expect([t.flags(50), t.stored[3][0].can_send]).toEqual([[true, true, false], true]);
  });

  test.each([['before', true], ['after', false]])('a refusal whose own read is overtaken by a newer one that answers %s it: the server\'s words are still said', async (_n, slowFirst) => {
    const t = make({ 3: [RENA()] });
    const h = await t.mount();
    const held = [deferred(), deferred()]; let n = 0;
    t.before.PATCH = () => { throw fail(400, 'No'); };
    t.after.GET = () => held[n++].p;
    await t.press(t.box(50, 'can_manage'));
    h.reload();
    await t.settle();
    for (const i of slowFirst ? [0, 1] : [1, 0]) { held[i].go(); await t.settle(); }
    expect([t.msg(), t.box(50, 'can_manage').disabled]).toEqual(['No. What is shown now is what is stored.', false]);
  });

  // ── The keyboard ──
  test('a redraw another change caused: the box the keyboard is on is still under it (person and flag)', async () => {
    const t = make({ 3: [RENA(), g(53, 41, 'Other', 'RS')] });
    await t.mount();
    t.all('can_read').click(); // Everyone: its answer draws the people again
    const old = t.box(53, 'can_send');
    old.focus();
    await t.settle();
    expect(old.isConnected).toBe(false);
    expect(t.d.activeElement).toBe(t.box(53, 'can_send'));
  });

  test.each(CHANGES.slice(0, 3))('%s: the keyboard is back on it once it can be used again — a browser takes it off a disabled control', async (_n, method, at) => {
    const t = make({ 3: [RENA(), ALL('R')] });
    await t.mount();
    for (const refuse of [false, true]) {
      const hold = deferred(); t.before[method] = () => hold.p.then(() => { if (refuse) throw fail(400, 'No'); });
      at(t).focus();
      await t.press(at(t));
      t.d.activeElement.blur(); // what Chrome does; jsdom does not
      hold.go(); await t.settle();
      expect([t.d.activeElement === at(t), at(t).disabled]).toEqual([true, false]);
    }
    const hold = deferred(); t.before[method] = () => hold.p.then(() => { throw fail(400, 'No'); });
    await t.press(at(t));
    const elsewhere = t.d.getElementById('elsewhere');
    elsewhere.focus();
    hold.go(); await t.settle();
    expect(t.d.activeElement).toBe(elsewhere); // they have gone: it is not taken back
  });

  test('the person chosen in the Add row is still chosen after a redraw', async () => {
    const t = make({ 3: [RENA()] });
    await t.mount();
    t.pick().value = '31';
    await t.press(t.all('can_read'));
    expect(t.pick().value).toBe('31');
  });

  // ── Your own ──
  const STOP = "Stop managing Box three? You can't give Manage back to yourself — a superuser or another manager would have to.";
  test('unticking your own Manage asks first: no: nothing sent; yes: PATCH, nothing left to press, no read that would be refused', async () => {
    const t = make({ 3: [MINE(), RENA()] });
    await t.mount({ viewer: { userId: ME, su: false } });
    t.answer = false;
    await t.press(t.box(51, 'can_manage'));
    expect([t.confirms, t.writes(), t.box(51, 'can_manage').checked]).toEqual([[STOP], [], true]);
    t.answer = true;
    const n = t.reads();
    await t.press(t.box(51, 'can_manage'));
    expect([t.writes(), t.reads() - n]).toEqual([[['PATCH', '/3/grants/51', { can_manage: false }]], 0]);
    expect([t.people(), t.msg(), t.all('can_read').disabled, t.add().disabled]).toEqual(['—', '', true, true]);
    expect(t.changed).toEqual([{ refused: false, read: false, everyone: false, self: true }]);
  });

  test('your own access removed: the question says what else goes; refused: the screen stays', async () => {
    const t = make({ 3: [MINE(), RENA()] });
    await t.mount({ viewer: { userId: ME, su: false } });
    t.before.DELETE = () => { throw fail(403, 'No'); };
    await t.press(t.rm(51));
    expect([t.confirms, t.flags(51)]).toEqual([['Remove your own access to Box three? You lose Manage on it too.'], [true, true, true]]);
    t.before = {};
    await t.press(t.rm(51));
    expect([t.people(), t.changed.map((c) => [c.refused, c.self])]).toEqual(['—', [[true, true], [false, true]]]);
  });

  test('not asked: a superuser\'s own Manage, someone else\'s, your own other ticks', async () => {
    const t = make({ 3: [MINE(), g(50, 22, 'Rena', 'RSM')] });
    await t.mount();
    await t.press(t.box(51, 'can_manage'));
    await t.press(t.rm(51));
    expect(t.confirms).toEqual(["Remove Fred's access to Box three?"]);
    t.stored[3] = [MINE(), g(50, 22, 'Rena', 'RSM')];
    await t.mount({ viewer: { userId: ME, su: false } });
    t.confirms.length = 0;
    await t.press(t.box(50, 'can_manage')); await t.press(t.box(51, 'can_send'));
    expect([t.confirms, t.flags(50), t.flags(51)]).toEqual([[], [true, true, false], [true, false, true]]);
  });

  // ── The host ──
  test('Close: the screen goes and the host is told; rename changes the heading and the questions; a second mount in a host takes the first one\'s place', async () => {
    const t = make({ 3: [RENA()], 4: [] });
    const h = await t.mount();
    h.rename({ title: 'New name', named: 'the new one' });
    expect([t.text('.yc-acc-title'), t.pick().getAttribute('aria-label')]).toEqual(['Access — New name', 'Person to give access to New name']);
    t.answer = false;
    await t.press(t.rm(50));
    expect(t.confirms).toEqual(["Remove Rena's access to the new one?"]);
    await t.mount({ channelId: 4 });
    expect([...t.d.querySelectorAll('.yc-acc')].map((x) => x.dataset.channel)).toEqual([`${kind}:4`]);
    await t.press(t.q('[data-acc-act="close"]'));
    expect([t.d.getElementById('a').innerHTML, t.closed]).toEqual(['', 1]);
  });
});
