// tests/mailboxNextSteps.pane.test.js
//
/**
 * What the two dialogs of Admin → Channels (public/mailboxAdmin.html) offer once
 * "Add to YisraCase" or "Create a mailbox" has answered: "Read its mail", "Give people
 * access", "Set up its sender", and "Finish adding it" for a mailbox that was created and
 * not brought in. Booted in jsdom against a mocked shell apiSend, with the real Access
 * screen; every action is dispatched on the rendered control. The answers are shaped as
 * services/mailboxLoginService.js, the PATCH of routes/api.mailboxes.js and its grants
 * route give them. The dialogs themselves: tests/mailboxAdd.pane.test.js and
 * tests/mailboxCreate.pane.test.js. Mutation-checked by exit code.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const HTML = read('public/mailboxAdmin.html').replace(/<!--[\s\S]*?-->/g, '');

const D = 'example-firm.test';
const NEW = `front@${D}`;
const VIEW = `/api/mail-provider/domains/${D}`;
const ADD = `${VIEW}/mailboxes/front/add`;
const CREATE = '/api/mail-provider/mailboxes';
const LIST = '/api/mailboxes';
const BOX = '/api/mailboxes/12';
const SENDERS = '/api/email-credentials';
const NO_SENDER = 'It cannot send from YisraCase yet: no sender is set up for it.';
const EVIL = '<img src=x onerror="window.pwned=1">';
const apiError = (status, message, body = {}) => Object.assign(new Error(message), { status, body: { message, ...body } });
const cancelled = () => apiError(401, 'Elevation required', { code: 'elevation_required' });
const partial = () => apiError(502, 'exists at Migadu now, but was not brought in', { done: ['created'], not_done: ['not here', 'no sender'] });
const added = (over = {}) => ({ status: 'success', mailbox: { id: 12, address: NEW, label: 'Front desk' }, did: ['a login', NO_SENDER], ...over });
const row = (over = {}) => ({ id: 12, address: NEW, display_name: 'Front desk', ingest_folders: {}, ingest_enabled: false, active: true, access: {}, ...over });
const rows = (...list) => ({ mailboxes: list, viewer: { su: true } });
const patched = (on) => ({ status: 'success', mailbox: { ...row(), ingest_enabled: on } });
const view = () => ({
  status: 'success', domain: D, first_on_domain: false, firm_domain: true, checks: null, aliases: [], missing: [],
  mailboxes: [{ address: NEW, local: 'front', name: 'Front desk', active: true, maySend: true, mayReceive: true, mayReadImap: true, forwards: [], logins: [], whole: true, yc: null, sender_id: null, is_contact_email: false }],
});
const deferred = () => { let go; const p = new Promise((r) => { go = r; }); return { p, go }; };

const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => d.window.close()); });

/** `given`: `${method} ${url}`, or the url alone for a GET → an answer, an Error to throw, or a function that gives one. */
async function boot(given = {}) {
  const answers = {
    [LIST]: rows(row()), '/api/users': { users: [{ user: 3, user_name: 'Rina', user_auth: 'authorized' }] }, [SENDERS]: { email_credentials: [] },
    '/api/mail-provider': { status: 'success', provider: 'Migadu', domains: [{ name: D, active: true, canSend: true, canReceive: true, catchAll: [] }] },
    [VIEW]: view, [`${BOX}/grants`]: { grants: [] }, '/api/admin/users': { users: [] },
    [`POST ${ADD}`]: added(), [`POST ${CREATE}`]: added({ did: ['created', 'a sender was made'] }), [`PATCH ${BOX}`]: () => patched(p.sent().slice(-1)[0][2].ingest_enabled), ...given,
  };
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', { url: 'https://app.test/mailboxAdmin.html', runScripts: 'dangerously', pretendToBeVisual: true });
  DOMS.push(dom);
  const { window } = dom; const doc = window.document;
  const gets = []; const writes = []; const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  window.confirm = () => { throw new Error('a native confirm()'); };
  window.apiSend = async (url, method = 'GET', body) => {
    const key = method === 'GET' ? url : `${method} ${url}`;
    if (method === 'GET') gets.push(url); else writes.push([method, url, JSON.parse(JSON.stringify(body))]);
    if (!(key in answers)) throw new Error(`unexpected ${key}`);
    const a = answers[key];
    const v = await (typeof a === 'function' ? a() : a);
    if (v instanceof Error) throw v;
    return v;
  };
  doc.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/.exec(HTML)[1].replace(/<script[\s\S]*?<\/script>/g, '');
  const E = (id) => doc.getElementById(id);
  const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
  const p = {
    window, doc, E, tick, answers, errors, which: 'mpa',
    sent: () => writes, asked: (url) => gets.filter((u) => u === url).length,
    body: () => E(`${p.which}-body`),
    open: () => E(`${p.which}-backdrop`).classList.contains('open'),
    heads: () => [...p.body().querySelectorAll('h4')].map((h) => h.textContent),
    items: () => [...p.body().querySelectorAll('li')].map((li) => li.textContent),
    steps: () => [...p.body().querySelectorAll('.mp-next')],
    reading: () => p.body().querySelector('.mp-next input[type="checkbox"]'),
    said: () => { const n = p.steps()[0].lastChild; return [n.textContent, n.className]; },
    button: (text) => [...p.body().querySelectorAll('button')].find((b) => b.textContent === text) || null,
    key: (key) => doc.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true })),
    show: async () => { E('mp-body').querySelector('.mp-head button').click(); await tick(); },
    /** Add, pressed on the domain's own list. */
    add: async () => { await p.show(); E('mp-body').querySelector('.mp-add').click(); E('mpa-go').click(); await tick(); },
    /** Create, from the section's button. */
    create: async () => {
      p.which = 'mpc';
      E('mp-create').click();
      E('mpc-local').value = 'front';
      E('mpc-local').dispatchEvent(new window.Event('input', { bubbles: true }));
      E('mpc-go').click();
      await tick();
    },
    /** "Finish adding it", after a create that ended half-way. */
    finish: async () => { await p.create(); E('mpc-finish').click(); await tick(); },
  };
  for (const src of [read('public/js/mailboxPassword.js'), read('public/js/channelAccess.js'), /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/.exec(HTML)[1]]) {
    const sc = doc.createElement('script'); sc.textContent = src; doc.body.appendChild(sc);
  }
  await tick(50);
  return p;
}

const HALF = { [`POST ${CREATE}`]: partial };
const WAYS = [['Add', 'add', {}], ['Create', 'create', {}], ['Create, then "Finish adding it"', 'finish', HALF]];

describe.each(WAYS)('after %s', (_, way, given) => {
  const at = async (more = {}) => { const p = await boot({ ...given, ...more }); await p[way](); return p; };
  const reads = (p) => [p.asked(LIST), p.asked(VIEW)];

  test('the steps stand under "What to do next", as controls; nothing is sent until one is used', async () => {
    const p = await at();
    expect(p.heads()).toEqual(['What was done', 'What to do next']);
    expect(p.steps().slice(0, 2).map((s) => s.firstChild.textContent)).toEqual(['Read its mail', 'Give people access']);
    expect([p.reading().checked, p.reading().disabled, p.said()]).toEqual([false, false, ['', '']]);
    expect(p.steps()[0].querySelector('.yc-hint').textContent).toBe('YisraCase then looks for mail every few minutes, and first stores what its Inbox holds already. New mail in the Inbox also goes through the email rules: to change that first, press Edit on its row.');
    expect(p.body().textContent).not.toMatch(/find #|tick "Ingest/);
    expect(p.sent().filter(([m]) => m !== 'POST')).toEqual([]);
    expect(p.errors).toEqual([]);
  });
  test('"Read its mail" sends that one field, once, and says what is stored; the list and the domain are read again', async () => {
    const d = deferred();
    const p = await at({ [`PATCH ${BOX}`]: () => d.p });
    if (way === 'create') await p.show();
    const before = reads(p);
    const posts = p.sent().length;
    p.reading().click();
    p.reading().click();
    p.button('Give people access').click();
    p.key('Escape');
    p.E(`${p.which}-backdrop`).click();
    p.E(`${p.which}-close`).click();
    expect([p.open(), p.E(`${p.which}-close`).disabled, p.reading().disabled, p.button('Give people access').disabled, p.said()]).toEqual([true, true, true, true, ['Switching reading on…', '']]);
    expect(p.E('access-host').children).toHaveLength(0);
    d.go(patched(true));
    await p.tick();
    expect(p.sent().slice(posts)).toEqual([['PATCH', BOX, { ingest_enabled: true }]]);
    expect([p.reading().checked, p.reading().disabled, p.said(), p.doc.activeElement === p.reading()]).toEqual([true, false, ['Reading is on.', ''], true]);
    expect(reads(p)).toEqual(before.map((n) => n + 1));
    expect([p.E(`${p.which}-close`).disabled, p.button('Give people access').disabled]).toEqual([false, false]);
    p.E(`${p.which}-close`).click();
    expect(p.open()).toBe(false);
  });
  test('it goes off again the same way', async () => {
    const p = await at();
    p.reading().click(); await p.tick();
    p.reading().click(); await p.tick();
    expect(p.sent().slice(-2).map((s) => s[2])).toEqual([{ ingest_enabled: true }, { ingest_enabled: false }]);
    expect([p.reading().checked, p.said()]).toEqual([false, ['Reading is off: no mail is read.', '']]);
  });
  test('refused: why, as text, and the switch where it was', async () => {
    const p = await at({ [`PATCH ${BOX}`]: apiError(409, EVIL) });
    p.reading().click(); await p.tick();
    expect([p.reading().checked, p.reading().disabled, p.said()]).toEqual([false, false, [`Reading was not switched on: ${EVIL}`, 't-bad']]);
    expect(p.body().querySelector('img')).toBeNull();
    p.answers[`PATCH ${BOX}`] = patched(true);
    p.reading().click(); await p.tick();
    expect(p.said()).toEqual(['Reading is on.', '']);
  });
  test('the server stored something else: that is what is shown', async () => {
    const p = await at({ [`PATCH ${BOX}`]: patched(false) });
    p.reading().click(); await p.tick();
    expect([p.reading().checked, p.said()]).toEqual([false, ['Reading was not switched on.', 't-bad']]);
  });
  test('the answer was lost: the list says what is stored; not readable either, nothing is claimed', async () => {
    const p = await at();
    p.answers[`PATCH ${BOX}`] = () => { p.answers[LIST] = rows(row({ ingest_enabled: true })); return new Error('Failed to fetch'); };
    p.reading().click(); await p.tick();
    expect([p.reading().checked, p.said()]).toEqual([true, ['Reading is on.', '']]);
    p.answers[LIST] = apiError(500, 'down');
    p.answers[`PATCH ${BOX}`] = apiError(502, 'upstream');
    p.reading().click(); await p.tick();
    expect([p.reading().checked, p.said()]).toEqual([true, ["YisraCase did not say whether reading was switched off. Look at the mailbox's row in the list.", 't-bad']]);
    p.answers[`PATCH ${BOX}`] = apiError(403, 'no');         // a refusal is known to have changed nothing
    p.reading().click(); await p.tick();
    expect(p.said()).toEqual(['Reading was not switched off: no', 't-bad']);
  });
  test.each([['on', true, ['Reading is on.', '']], ['off', false, ['Reading was not switched on: Failed to fetch', 't-bad']], ['not readable', null, ["YisraCase did not say whether reading was switched on. Look at the mailbox's row in the list.", 't-bad']]])('the answer was lost, and another reading of the list overtakes the one that looks: the newer one is believed (%s)', async (_, stored, said) => {
    const old = deferred(); const newer = deferred();
    const p = await at({ [`PATCH ${BOX}`]: new Error('Failed to fetch') });
    p.answers[LIST] = () => old.p;
    p.reading().click(); await p.tick();
    p.answers[LIST] = () => newer.p;
    p.window.ycBecameVisible(); await p.tick();
    old.go(stored === false ? apiError(500, 'late') : rows(row({ ingest_enabled: stored !== true })));      // not what is stored: it is not to be believed
    await p.tick();
    expect(p.said()).toEqual(['Switching reading on…', '']);     // nothing is said before the newer one is in
    newer.go(stored === null ? apiError(500, 'down') : rows(row({ ingest_enabled: stored })));
    await p.tick();
    expect([p.reading().checked, p.said()]).toEqual([stored === true, said]);
  });
  test('the password prompt cancelled: as it was, and nothing said or read again', async () => {
    const p = await at({ [`PATCH ${BOX}`]: cancelled() });
    const before = reads(p);
    p.reading().click(); await p.tick();
    expect([p.reading().checked, p.reading().disabled, p.said(), reads(p), p.open()]).toEqual([false, false, ['', ''], before, true]);
  });
  test('a late answer takes no focus from a dialog opened over this one', async () => {
    const d = deferred();
    const p = await at({ [`PATCH ${BOX}`]: () => d.p });
    p.reading().click();
    p.E('tab-senders').click(); p.E('email-new').click(); await p.tick();
    d.go(patched(true)); await p.tick();
    expect([p.doc.activeElement.id, p.said()[0]]).toEqual(['email-from-name', 'Reading is on.']);
  });
  test('"Give people access" closes this and opens that mailbox\'s Access, on its own tab', async () => {
    const p = await at();
    p.E('tab-senders').click();
    p.button('Give people access').click();
    expect([p.open(), p.E('sec-mailboxes').hidden]).toEqual([false, false]);
    const screens = () => [...p.E('access-host').querySelectorAll('.yc-acc')].map((s) => [s.dataset.channel, s.querySelector('.yc-acc-title').textContent]);
    expect(screens()).toEqual([['mailbox:12', `Access — ${NEW}`]]);
    expect(p.doc.activeElement.dataset.acc).toBe('close');
    await p.tick();
    expect(p.asked(`${BOX}/grants`)).toBe(1);
    expect(screens()).toHaveLength(1);
    expect(p.E('mb-tbody').querySelector('tr.selected').dataset.id).toBe('12');
    expect(p.errors).toEqual([]);
  });
  test('the list does not have it (it could not be read again): Access opens all the same', async () => {
    const p = await at({ [LIST]: rows() });
    p.button('Give people access').click(); await p.tick();
    expect(p.E('access-host').querySelector('.yc-acc-title').textContent).toBe(`Access — ${NEW}`);
  });
  test('saved, but with no number: words, and no control', async () => {
    const none = { ...added(), mailbox: { id: null, address: NEW, label: EVIL } };
    const p = await at({ [way === 'create' ? `POST ${CREATE}` : `POST ${ADD}`]: none });
    expect(p.items().slice(-2)).toEqual([`To read its mail: find ${EVIL} in the list of mailboxes, press Edit and tick "Ingest enabled".`, 'To give people access: press Access on the same row.']);
    expect([p.steps(), p.body().querySelector('input, button, img')]).toEqual([[], null]);
  });
  test('markup in the address and the label is text wherever it goes', async () => {
    const evil = { ...added(), mailbox: { id: 12, address: EVIL, label: EVIL } };
    const p = await at({ [way === 'create' ? `POST ${CREATE}` : `POST ${ADD}`]: evil, [LIST]: rows(row({ address: EVIL, display_name: EVIL })) });
    p.button('Give people access').click(); await p.tick();
    expect(p.E('access-host').querySelector('.yc-acc-title').textContent).toBe(`Access — ${EVIL}`);
    expect([p.doc.querySelector('img'), p.window.pwned]).toEqual([null, undefined]);
  });
});

describe('"Set up its sender"', () => {
  test('the words it goes by are the server\'s own', () => {
    expect(read('services/mailboxLoginService.js')).toContain(`'${NO_SENDER}'`);
    expect(read('public/mailboxAdmin.html')).toContain(`noSender: '${NO_SENDER}'`);
  });
  test.each([['Add', 'add', {}], ['"Finish adding it"', 'finish', HALF]])('after %s with none: the new sender\'s form on the Senders tab, the address filled in; nothing is sent', async (_, way, given) => {
    const p = await boot(given);
    await p[way]();
    const posts = p.sent().length;
    p.button('Set up its sender').click();
    expect(p.open()).toBe(false);
    await p.tick();
    expect([p.E('sec-senders').hidden, p.E('sd-backdrop').classList.contains('open'), p.E('sd-title').textContent]).toEqual([false, true, 'New sender']);
    expect([p.E('email-email').value, p.E('email-from-name').value, p.doc.activeElement.id]).toEqual([NEW, '', 'email-from-name']);
    expect(p.sent()).toHaveLength(posts);
    p.E('email-cancel').click();
    p.E('email-new').click(); await p.tick();
    expect(p.E('email-email').value).toBe('');          // the next one starts empty
    expect(p.errors).toEqual([]);
  });
  test('not when the server said something else, nor when a marketing sender has the address', async () => {
    for (const given of [{ [`POST ${ADD}`]: added({ did: ['a login', 'The mailbox is not linked to a sender, so it cannot send from Comms.'] }) },
      { [SENDERS]: { email_credentials: [{ id: 9, email: ' Front@Example-Firm.test', provider: 'smtp', bulk_ok: 1, mailboxes: [] }] } }]) {
      const p = await boot(given);
      await p.add();
      expect([p.steps().length, p.button('Set up its sender')]).toEqual([2, null]);
    }
    const p = await boot({ [SENDERS]: { email_credentials: [{ id: 9, email: `x@${D}`, provider: 'smtp', bulk_ok: 1, mailboxes: [] }] } });
    await p.add();
    expect(p.button('Set up its sender')).not.toBeNull();
  });
  test('the password prompt cancelled: the mailboxes, and no form', async () => {
    const p = await boot({ '/api/admin/users': cancelled() });
    await p.add();
    p.button('Set up its sender').click(); await p.tick();
    expect([p.open(), p.E('sec-mailboxes').hidden, p.E('sd-backdrop').classList.contains('open')]).toEqual([false, false, false]);
  });
  test('it cannot be pressed while the switch is on its way', async () => {
    const d = deferred();
    const p = await boot({ [`PATCH ${BOX}`]: () => d.p });
    await p.add();
    p.reading().click();
    expect(p.button('Set up its sender').disabled).toBe(true);
    d.go(patched(true)); await p.tick();
    expect(p.button('Set up its sender').disabled).toBe(false);
  });
});

describe('"Finish adding it"', () => {
  const face = (p) => ({ title: p.E('mpc-title').textContent, msg: p.E('mpc-msg').classList.contains('show') ? p.E('mpc-msg').textContent : '', form: !p.E('mpc-form').hidden, go: !p.E('mpc-go').hidden, finish: !p.E('mpc-finish').hidden, busy: p.E('mpc-finish').disabled && p.E('mpc-close').disabled });
  const HALFWAY = { title: `${NEW} was created, but not added to YisraCase`, msg: 'exists at Migadu now, but was not brought in', form: false, go: false, finish: true, busy: false };
  const last = (p) => p.body().lastChild.textContent;

  test('offered when it was created and not brought in, and in no other outcome', async () => {
    const p = await boot(HALF);
    p.E('mp-create').click();
    expect(p.E('mpc-finish').hidden).toBe(true);
    p.E('mpc-close').click();
    await p.create();
    expect(face(p)).toEqual(HALFWAY);
    expect(last(p)).toBe('Press Finish adding it to do that part again. It does not create the mailbox a second time.');
    for (const answer of [added(), apiError(409, 'x', { done: [], not_done: ['x'] }), apiError(502, 'x', { done: ['created'], not_done: [] }), apiError(502, 'x', { done: [], not_done: [] }), apiError(429, 'x'), new Error('Failed to fetch')]) {
      const q = await boot({ [`POST ${CREATE}`]: answer });
      await q.create();
      expect([answer.message, q.E('mpc-finish').hidden]).toEqual([answer.message, true]);
      expect(q.body().textContent).not.toContain('Finish adding it');
    }
  });
  const FACT = `${NEW} exists at Migadu now, but was not brought into YisraCase.`;
  const WAY = ' Bring it into YisraCase with "Add to YisraCase", beside it under "At the mail provider" in Admin → Channels. Then make its sender on the Senders tab there.';
  test('one way on: the server\'s message ends where it says that the mailbox exists there', async () => {
    for (const [message, want] of [
      [`The new login could not sign in to send at Migadu. ${EVIL} ${FACT}${WAY}`, `The new login could not sign in to send at Migadu. ${EVIL} ${FACT}`],
      [`${NEW} is already in YisraCase. ${'x'.repeat(200)}`, `${NEW} is already in YisraCase. ${'x'.repeat(200)}`],       // no such sentence: all of it
    ]) {
      const p = await boot({ [`POST ${CREATE}`]: apiError(502, message, { done: ['created'], not_done: ['x'] }) });
      await p.create();
      expect([face(p).msg, face(p).finish, p.E('mpc-msg').querySelector('img')]).toEqual([want, true, null]);
      expect(p.E('mpc-backdrop').querySelector('.modal').textContent).not.toMatch(/Senders tab there|under "At the mail provider" in/);
    }
    const p = await boot({ [`POST ${CREATE}`]: apiError(502, FACT + WAY, { done: ['created'], not_done: [] }) });     // unknown: no button, so the way stays
    await p.create();
    expect([face(p).msg, face(p).finish]).toEqual([FACT + WAY, false]);
  });
  test('that sentence is the server\'s own', () => {
    expect(read('services/mailboxLoginService.js')).toContain('${address} exists at ${label} now, but was not brought into YisraCase. ${ADD_IT}');
    expect(read('public/mailboxAdmin.html')).toContain('${address} exists at ${providerName()} now, but was not brought into YisraCase.`');
  });
  test('one press of Add for that address, the create never again; while it runs nothing can be pressed or closed', async () => {
    const d = deferred();
    const p = await boot({ ...HALF, [`POST ${ADD}`]: () => d.p });
    await p.create();
    p.E('mpc-finish').click();
    p.E('mpc-finish').click();
    p.window.eval('finishCreate()');
    p.E('mpc-form').requestSubmit();
    p.key('Escape'); p.E('mpc-backdrop').click(); p.E('mpc-close').click();
    expect(p.open()).toBe(true);
    expect(face(p)).toEqual({ title: `Adding ${NEW}`, msg: '', form: false, go: false, finish: true, busy: true });
    expect(p.body().textContent).toBe('Making the login at Migadu and testing it. This can take a minute or two…');
    expect(p.doc.activeElement).toBe(p.body());
    d.go(added());
    await p.tick();
    expect(p.sent()).toEqual([['POST', CREATE, { domain: D, local: 'front' }], ['POST', ADD, {}]]);
    expect(face(p)).toEqual({ title: `${NEW} was added to YisraCase`, msg: '', form: false, go: false, finish: false, busy: false });
    expect(p.items()).toEqual(added().did);
    p.window.eval('finishCreate()');
    p.E('mpc-form').requestSubmit();
    await p.tick();
    expect(p.sent()).toHaveLength(2);
    p.key('Escape');
    expect(p.open()).toBe(false);
  });
  test('done: the lists and the domain are read again, and a filter that would hide the row goes', async () => {
    const p = await boot(HALF);
    await p.create();
    p.E('f-q').value = 'nobody';
    const before = [LIST, SENDERS, VIEW].map(p.asked);
    p.E('mpc-finish').click(); await p.tick();
    expect([LIST, SENDERS, VIEW].map(p.asked)).toEqual(before.map((n) => n + 1));
    expect([p.E('f-q').value, p.doc.activeElement]).toEqual(['', p.body()]);
    expect(p.E('mb-tbody').querySelector('tr[data-id="12"]')).not.toBeNull();
    const q = await boot(HALF);
    await q.create();
    q.E('f-q').value = 'Front desk';                     // its name: the row shows
    q.E('mpc-finish').click(); await q.tick();
    expect(q.E('f-q').value).toBe('Front desk');
  });
  test('it fails: why, both lists, and the button again', async () => {
    const p = await boot({ ...HALF, [`POST ${ADD}`]: apiError(502, EVIL, { done: [], not_done: [EVIL] }) });
    await p.finish();
    p.E('f-q').value = 'nobody';
    expect(face(p)).toEqual({ ...HALFWAY, title: `${NEW} was not added`, msg: EVIL });
    expect([p.items(), last(p), p.doc.activeElement.id]).toEqual([['Nothing.', EVIL], 'Pressing Finish adding it again is safe: it starts over and never adds the mailbox twice.', 'mpc-msg']);
    expect(p.E('mpc-backdrop').querySelector('img')).toBeNull();
    p.E('mpc-finish').click(); await p.tick();
    expect(p.E('f-q').value).toBe('nobody');             // it is not in the list: nothing to look for
    p.answers[`POST ${ADD}`] = added();
    p.E('mpc-finish').click(); await p.tick();
    expect(p.E('mpc-title').textContent).toBe(`${NEW} was added to YisraCase`);
    expect(p.sent().map((s) => s[1])).toEqual([CREATE, ADD, ADD, ADD]);
  });
  test('no answer: may or may not, and the filter goes, since it says to look in the list', async () => {
    const p = await boot({ ...HALF, [`POST ${ADD}`]: new Error('Failed to fetch') });
    await p.create();
    p.E('f-q').value = 'nobody';
    p.E('mpc-finish').click(); await p.tick();
    expect(face(p)).toMatchObject({ title: `${NEW} may or may not have been added`, finish: true, busy: false });
    expect(p.E('f-q').value).toBe('');
  });
  test('the password prompt cancelled: the dialog as it was; nothing read again', async () => {
    const p = await boot({ ...HALF, [`POST ${ADD}`]: cancelled() });
    await p.create();
    const was = [face(p), p.items(), p.asked(LIST), p.asked(VIEW)];
    p.E('mpc-finish').click(); await p.tick();
    expect([face(p), p.items(), p.asked(LIST), p.asked(VIEW)]).toEqual(was);
    expect(p.doc.activeElement.id).toBe('mpc-finish');
  });
  test('late, under a dialog opened over it: it takes no focus', async () => {
    const d = deferred();
    const p = await boot({ ...HALF, [`POST ${ADD}`]: () => d.p });
    await p.create();
    p.E('mpc-finish').click();
    p.E('tab-senders').click(); p.E('email-new').click(); await p.tick();
    d.go(added()); await p.tick();
    expect([p.doc.activeElement.id, p.E('mpc-title').textContent]).toEqual(['email-from-name', `${NEW} was added to YisraCase`]);
  });
});

test('Create with an outcome nobody knows: a filter that would hide the row goes too, one that shows it stays', async () => {
  for (const [q, left] of [['nobody', ''], ['front@', 'front@']]) {
    const p = await boot({ [`POST ${CREATE}`]: new Error('Failed to fetch') });
    p.E('f-q').value = q;
    await p.create();
    expect(p.E('f-q').value).toBe(left);
  }
  const p = await boot({ [`POST ${CREATE}`]: apiError(409, 'no', { done: [], not_done: ['x'] }) });
  p.E('f-q').value = 'nobody';
  await p.create();
  expect(p.E('f-q').value).toBe('nobody');
});
