// tests/channelEveryone.pane.test.js
//
/**
 * "Everyone (all staff)" on the two admin Access screens (E1a): a mailbox's in
 * public/mailboxAdmin.html (Channels), a phone line's on its Phone lines tab —
 * the real page in jsdom over a stateful stand-in for the grant routes (answers
 * shaped as mailboxService.shapeGrant shapes them), driven by clicking the
 * rendered boxes. My access / Manage access in settings: tests/mySettings.test.js,
 * against the real routers.
 *
 *   - one entry above the people: Read and Send, no Manage of any kind, a hint;
 *   - the first tick POSTs {everyone:true, …}, later ones PATCH that one flag,
 *     unticking the last DELETEs; the boxes show what is stored;
 *   - it is not a row among the people, and "no grants" is not said beside it;
 *   - refused, or the answer lost → the stored access is read again and shown,
 *     with the server's words (a person's boxes, Add and Remove too), and the
 *     keyboard's place kept; not loaded → off limits, and not "no grants";
 *   - the mailbox list: a number of people, and "+ everyone" apart from it.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const pub = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => d.window.close()); });
const settle = (w) => new Promise((r) => w.setTimeout(r, 40));

const RENA = { id: 50, user: 22, username: 'RENA', user_name: 'Rena', user_auth: 'authorized', can_read: true, can_send: true, can_manage: false, granted_by: 6, granted_by_username: 'IT' };
const ALL = (over = {}) => ({ id: 60, everyone: true, user: null, username: null, user_name: 'Everyone (all staff)', user_auth: null, can_read: true, can_send: false, can_manage: false, granted_by: 6, granted_by_username: 'IT', ...over });
const box = (id, over = {}) => ({
  id, address: `box${id}@firm.test`, domain: 'firm.test', display_name: null, color: null, imap_host: 'h', imap_port: 993, imap_user: 'u', has_secret: true,
  send_credential_id: null, send_credential_email: null, ingest_enabled: true, ingest_folders: {}, ingest_state: null, active: true,
  grant_count: 0, grant_everyone: false, access: { can_read: true, can_send: true, can_manage: true, su: true }, ...over,
});
// GET /api/phone-lines/readable, as mailboxService.listLinesFor answers a superuser
const LINE = { id: 3, phone_number: '2489655355', display_name: 'Rena', provider: 'quo', active: true, mms_capable: false, can_read: true, can_send: true, can_manage: true, grant_count: 0, grant_everyone: false, unread: 0 };

// The one Access screen (public/js/channelAccess.js), as both pages draw it.
const SCREEN = {
  entry: '.yc-acc-all', read: '[data-acc-all="can_read"]', send: '[data-acc-all="can_send"]', people: '[data-acc-people]',
  msg: '[data-acc-msg]', picker: '[data-acc-user]', add: '[data-acc-act="add"]', remove: 'tr[data-grant="50"] [data-acc-act="remove"]',
};
const PAGES = {
  'a mailbox (mailboxAdmin.html)': {
    html: pub('mailboxAdmin.html'), libs: [pub('js/mailboxColor.js'), pub('js/channelAccess.js')], grants: '/api/mailboxes/3/grants',
    open: '#mb-tbody tr[data-id="3"] [data-act="grants"]',
    empty: 'No grants — only superusers can use this mailbox.',
    title: 'Access — box3@firm.test', question: "Remove Rena's access to box3@firm.test?",
  },
  'a phone line (mailboxAdmin.html)': {
    html: pub('mailboxAdmin.html'), libs: [pub('js/mailboxColor.js'), pub('js/channelAccess.js')], grants: '/api/phone-lines/3/grants',
    tab: '#tab-phones', open: '#phone-list tr[data-id="3"] button[data-action="access"]',
    empty: 'No grants — only superusers (and, read-only, attorneys) can use this line.',
    title: 'Access — Rena (248) 965-5355', question: "Remove Rena's access to the Rena line?",
  },
};

for (const P of Object.values(PAGES)) Object.assign(P, SCREEN);

async function boot(P, { grants = [], fail = {}, mailboxes = [box(3), box(4)], me = 6, su = true, usersFail = '' } = {}) {
  // S.grants is what is stored: a test edits it to be someone else. S.lose: the next write lands, its answer does not.
  // S.hold: writes wait for it. S.holdRead: reads of this channel's access do.
  // S.late: when an array, each write lands and its answer waits for the { go } it adds there.
  const S = { grants: grants.map((g) => ({ ...g })), fail, lose: false, hold: null, answer: true, listFail: '', late: null, usersFail };
  const asked = [];
  const refuse = (status, message) => { throw Object.assign(new Error(message), { name: 'ApiError', status }); };
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', { url: 'https://app.example/pane.html', runScripts: 'dangerously', pretendToBeVisual: true });
  DOMS.push(dom);
  const { window } = dom; const doc = window.document;
  window.Element.prototype.scrollIntoView = function () {};
  window.confirm = (q) => { asked.push(q); return S.answer; };
  window.firmData = { currentUser: { user: me, user_auth: 'authorized', roles: su ? 'su' : '' } };
  const writes = []; const errors = [];
  window.apiSend = async (url, method = 'GET', body = null) => {
    if (url.startsWith(P.grants)) {
      if (method !== 'GET') writes.push([method, url.slice(P.grants.length), body == null ? null : JSON.parse(JSON.stringify(body))]);
      if (method === 'GET' && S.holdRead) await S.holdRead;
      if (S.fail[method]) refuse(403, S.fail[method]);
      if (method !== 'GET' && S.hold) await S.hold;
      const lost = method !== 'GET' && S.lose;
      if (lost) S.lose = false;
      const answer = async (x) => { if (S.late) await new Promise((go) => S.late.push({ go })); if (lost) throw new TypeError('Failed to fetch'); return x; };
      const id = Number(url.slice(P.grants.length + 1));
      if (method === 'GET') return { grants: S.grants.map((g) => ({ ...g })) };
      if (method === 'POST') {
        const { everyone, ...flags } = body;
        if (!everyone && S.grants.some((g) => g.user === body.user)) refuse(409, 'That user already has a grant here');
        if (everyone && S.grants.some((g) => g.everyone)) refuse(409, 'Everyone (all staff) already has a grant here — edit it instead');
        S.grants.push(everyone ? ALL({ can_read: false, ...flags }) : { ...RENA, id: 51, user: body.user, ...flags });
        return answer({ grant: {} });
      }
      const g = S.grants.find((x) => x.id === id);
      if (!g) refuse(404, 'Grant not found here');
      if (method === 'PATCH') { Object.assign(g, body); return answer({ grant: { ...g } }); }
      S.grants = S.grants.filter((x) => x.id !== id);
      return answer({ status: 'success' });
    }
    if (url === P.grants.replace('/3/', '/4/')) return { grants: [] }; // the other channel: nobody
    if (S.listFail && ['/api/mailboxes', '/api/email-credentials', '/api/phone-lines/readable'].includes(url)) refuse(500, S.listFail);
    if (url === '/api/mailboxes') return { mailboxes, viewer: { su } };
    if (url === '/api/phone-lines/readable') return { viewer: { su }, lines: [{ ...LINE, ...S.line }, { ...LINE, id: 4, phone_number: '2489655356', display_name: 'Spare' }], unread_total: 0, managed_lines: [] };
    if (url === '/api/users' && S.usersFail) refuse(500, S.usersFail);
    if (url === '/api/users') return { users: [{ user: 8, user_name: 'Gone', user_auth: 'disabled' }, { user: 0, username: 'automations' }, { user: 22, user_name: 'Rena', user_auth: 'authorized' }, { user: 9, user_name: 'Nobody', user_auth: 'authorized' }] };
    if (/^\/api\/credentials/.test(url)) return { credentials: [] };
    if (url === '/api/email-credentials') return { email_credentials: [] };
    throw new Error(`not modelled: ${method} ${url}`);
  };
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  const html = P.html.replace(/<!--[\s\S]*?-->/g, '');
  doc.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/.exec(html)[1].replace(/<script[\s\S]*?<\/script>/g, '');
  const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  expect(inline).toHaveLength(1); // a second inline block means this harness is stale
  for (const src of [...P.libs, inline[0]]) { const s = doc.createElement('script'); s.textContent = src; doc.body.appendChild(s); }
  await settle(window);
  const E = (sel) => doc.querySelector(sel);
  if (P.tab) { await settle(window); E(P.tab).click(); await settle(window); }
  return {
    window, doc, E, S, writes, errors, asked,
    open: async (id = 3) => { doc.querySelector(P.open.replace('"3"', `"${id}"`)).click(); await settle(window); },
    msg: () => E(P.msg).textContent.replace(/\s+/g, ' ').trim(),
    person: () => [...E(P.people).querySelectorAll('tr[data-grant="50"] [data-acc-flag]')],
    pressPerson: async (flag) => { E(P.people).querySelector(`tr[data-grant="50"] [data-acc-flag="${flag}"]`).click(); await settle(window); },
    ticks: () => [E(P.read).checked, E(P.send).checked],
    press: async (id) => { E(id).click(); await settle(window); },
    text: (el) => el.textContent.replace(/\s+/g, ' ').trim(),
  };
}

describe.each(Object.entries(PAGES))('Access on %s', (_name, P) => {
  test('the page loads the one screen, has none of its own, and names the channel its own way', async () => {
    expect(P.html.split('<script src="/js/channelAccess.js"></script>')).toHaveLength(2);
    expect(/What is shown now|granted by|data-grant/i.test(P.html)).toBe(false);
    const t = await boot(P, { grants: [RENA] });
    await t.open();
    expect(t.text(t.E('.yc-acc-title'))).toBe(P.title);
    t.S.answer = false;
    await t.press(P.remove);
    expect(t.asked).toEqual([P.question]);
    expect(t.writes).toEqual([]);
    await t.press('[data-acc-act="close"]');
    expect(t.E('.yc-acc')).toBe(null);
    expect(t.errors).toEqual([]);
  });

  test('one entry above the people: Read and Send, no Manage, one hint, by the shared classes', async () => {
    const t = await boot(P, { grants: [RENA, ALL({ can_send: true })] });
    await t.open();
    const entry = t.E(P.entry);
    expect(t.text(entry)).toBe('Everyone (all staff) Read Send Every staff member, now and in future, gets what is ticked here; untick both to take it away. Manage is always given by name.');
    expect(entry.querySelector('.yc-flabel').textContent).toBe('Everyone (all staff)');
    expect(entry.querySelectorAll('.yc-hint')).toHaveLength(1);
    expect([...entry.querySelectorAll('input, select, button')].map((x) => [x.type, x.dataset.accAll, x.disabled])).toEqual([['checkbox', 'can_read', false], ['checkbox', 'can_send', false]]);
    expect(t.ticks()).toEqual([true, true]);
    // eslint-disable-next-line no-bitwise
    expect(entry.compareDocumentPosition(t.E(P.people)) & t.window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // the people are the people: no row for Everyone, and the Add list is not touched by it
    expect([...t.E(P.people).querySelectorAll('tr')].map((tr) => tr.cells[0].textContent.includes('Rena'))).toEqual([true]);
    expect(t.doc.body.innerHTML).not.toMatch(/user (null|-1)/);
    expect([...t.E(P.picker).options].map((o) => o.value).filter(Boolean)).toEqual(['9']);
    expect(t.errors).toEqual([]);
  });

  test('first tick POSTs, the next PATCH one flag, unticking the last DELETEs; the boxes show what is stored', async () => {
    const t = await boot(P);
    await t.open();
    expect(t.ticks()).toEqual([false, false]);
    expect(t.text(t.E(P.people))).toBe(P.empty);
    await t.press(P.read);
    expect(t.ticks()).toEqual([true, false]);
    expect(t.text(t.E(P.people))).toBe('No one has access by name.');
    await t.press(P.send);
    await t.press(P.read);
    expect(t.ticks()).toEqual([false, true]);
    await t.press(P.send);
    expect(t.writes).toEqual([
      ['POST', '', { everyone: true, can_read: true, can_send: false }],
      ['PATCH', '/60', { can_send: true }],
      ['PATCH', '/60', { can_read: false }],
      ['DELETE', '/60', null],
    ]);
    expect([t.ticks(), t.S.grants, t.E(P.read).disabled]).toEqual([[false, false], [], false]);
    expect(t.text(t.E(P.people))).toBe(P.empty);
  });

  test.each([['POST', []], ['PATCH', [ALL()]]])('a refused %s: the server\'s words, the stored access read again, nothing changed', async (method, grants) => {
    const t = await boot(P, { grants, fail: { [method]: 'Manage permission required <b>here</b>' } });
    await t.open();
    const before = t.ticks();
    await t.press(P.send);
    expect(t.writes.map((w) => w[0])).toEqual([method]);
    expect(t.ticks()).toEqual(before);
    expect(t.E(P.send).disabled).toBe(false);
    expect(t.msg()).toBe('Manage permission required <b>here</b>. What is shown now is what is stored.');
  });

  test('someone else opened it to Everyone meanwhile: the first tick is a 409, the page shows theirs, the next tick is a PATCH', async () => {
    const t = await boot(P);
    await t.open();
    t.S.grants.push(ALL({ id: 61, can_send: true }));
    await t.press(P.read);
    expect([t.ticks(), t.E(P.read).disabled, t.E(P.send).disabled]).toEqual([[true, true], false, false]);
    expect(t.msg()).toBe('Someone else changed this meanwhile. Everyone (all staff) already has a grant here — edit it instead. What is shown now is what is stored.');
    await t.press(P.read);
    expect(t.writes).toEqual([['POST', '', { everyone: true, can_read: true, can_send: false }], ['PATCH', '/61', { can_read: false }]]);
    expect([t.ticks(), t.msg()]).toEqual([[false, true], '']);
  });

  test('someone else took it away meanwhile: the untick is a 404, the page shows it gone, the next tick is a POST', async () => {
    const t = await boot(P, { grants: [ALL()] });
    await t.open();
    t.S.grants = [];
    await t.press(P.read);
    expect([t.ticks(), t.E(P.read).disabled, t.text(t.E(P.people))]).toEqual([[false, false], false, P.empty]);
    expect(t.msg()).toBe('Someone else changed this meanwhile. Grant not found here. What is shown now is what is stored.');
    await t.press(P.send);
    expect(t.writes).toEqual([['DELETE', '/60', null], ['POST', '', { everyone: true, can_read: false, can_send: true }]]);
    expect([t.ticks(), t.msg()]).toEqual([[false, true], '']);
  });

  test('a write that landed but whose answer was lost: the page shows it landed, the next tick is the right one', async () => {
    const t = await boot(P);
    await t.open();
    t.S.lose = true;
    await t.press(P.read);
    expect([t.ticks(), t.msg()]).toEqual([[true, false], 'Failed to fetch. What is shown now is what is stored.']);
    t.S.lose = true;
    await t.press(P.read);
    expect([t.ticks(), t.msg()]).toEqual([[false, false], 'Failed to fetch. What is shown now is what is stored.']);
    await t.press(P.send);
    expect(t.writes.map((w) => w.slice(0, 2))).toEqual([['POST', ''], ['DELETE', '/60'], ['POST', '']]);
  });

  test.each([['Everyone', (t) => t.press(P.send)], ['a person', (t) => t.pressPerson('can_manage')]])('%s: refused, and what is stored cannot be read either: both said, nothing to tick', async (_who, press) => {
    const t = await boot(P, { grants: [RENA, ALL()] });
    await t.open();
    t.S.fail = { PATCH: 'Manage permission required', GET: 'no access' };
    await press(t);
    expect(t.msg()).toBe("Manage permission required. Couldn't load access: no access");
    expect([t.E(P.read).disabled, t.E(P.send).disabled, t.ticks(), t.person()]).toEqual([true, true, [false, false], []]);
  });

  test('a person\'s boxes: refused, gone meanwhile, or the answer lost — the row shows what is stored', async () => {
    const t = await boot(P, { grants: [{ ...RENA }] });
    await t.open();
    const flags = () => t.person().map((i) => i.checked);
    t.S.grants[0].can_send = false; // someone else, meanwhile
    t.S.fail = { PATCH: 'No.' }; // the server's own full stop is not doubled
    await t.pressPerson('can_manage');
    expect([flags(), t.msg()]).toEqual([[true, false, false], 'No. What is shown now is what is stored.']);
    t.S.fail = {};
    t.S.lose = true;
    await t.pressPerson('can_manage');
    expect([flags(), t.msg()]).toEqual([[true, false, true], 'Failed to fetch. What is shown now is what is stored.']);
    t.S.grants = [];
    await t.pressPerson('can_send');
    expect([t.person(), t.text(t.E(P.people))]).toEqual([[], P.empty]);
    expect(t.msg()).toBe('Someone else changed this meanwhile. Grant not found here. What is shown now is what is stored.');
    expect([...t.E(P.picker).options].map((o) => o.value)).toEqual(['22', '9']); // and can be added again
  });

  test('a person\'s tick still on its way when the list is redrawn: it shows once it has landed', async () => {
    const t = await boot(P, { grants: [{ ...RENA }] });
    await t.open();
    let go; t.S.hold = new Promise((r) => { go = r; });
    await t.pressPerson('can_manage');
    t.S.hold = null;
    await t.press(P.read); // Everyone: redraws the people, before the first write is stored
    expect(t.person().map((i) => i.checked)).toEqual([true, true, false]);
    go();
    await settle(t.window);
    expect(t.person().map((i) => i.checked)).toEqual([true, true, true]);
  });

  test.each([['Everyone', (t) => t.press(P.send)], ['a person', (t) => t.pressPerson('can_manage')]])('%s: refused after another one was opened: that one is left alone', async (_who, press) => {
    const t = await boot(P, { grants: [RENA] });
    await t.open();
    let go; t.S.hold = new Promise((r) => { go = r; });
    await press(t);
    await t.open(4);
    t.S.grants = []; t.S.lose = true;
    go();
    await settle(t.window);
    expect([t.msg(), t.ticks(), t.text(t.E(P.people))]).toEqual(['', [false, false], P.empty]);
  });

  const flagsOf = (g) => [g.can_read, g.can_send, g.can_manage];
  test.each([
    ['two ticks of a person', {}, ['can_send', 'can_manage'], [true, true, true]],
    ['two unticks of a person', { can_send: true, can_manage: true }, ['can_send', 'can_manage'], [true, false, false]],
    ['Everyone, then a person', {}, ['all', 'can_manage'], [true, false, true]],
    ['a person, then Everyone', {}, ['can_manage', 'all'], [true, false, true]],
  ])('%s, the later one answered first: what is shown is what is stored', async (_n, flags, press, left) => {
    const t = await boot(P, { grants: [{ ...RENA, can_send: false, ...flags }, ALL()] });
    await t.open();
    const late = t.S.late = [];
    for (const x of press) await (x === 'all' ? t.press(P.send) : t.pressPerson(x));
    expect(late).toHaveLength(2);
    t.S.late = null;
    for (const x of late.reverse()) { x.go(); await settle(t.window); }
    expect([flagsOf(t.S.grants[0]), t.person().map((i) => i.checked), t.person().map((i) => i.disabled)]).toEqual([left, left, [false, false, false]]);
    expect(t.ticks()).toEqual([t.S.grants[1].can_read, t.S.grants[1].can_send]);
    expect(t.errors).toEqual([]);
  });

  test('the later tick answered while the earlier one is still on its way: that box stays pressed and held', async () => {
    const t = await boot(P, { grants: [{ ...RENA, can_send: false }] });
    await t.open();
    let go; t.S.hold = new Promise((r) => { go = r; });
    await t.pressPerson('can_send');
    t.S.hold = null;
    await t.pressPerson('can_manage');
    expect([flagsOf(t.S.grants[0]), t.person().map((i) => i.checked), t.person().map((i) => i.disabled)]).toEqual([[true, false, true], [true, true, true], [false, true, false]]);
    go(); await settle(t.window);
    expect([flagsOf(t.S.grants[0]), t.person().map((i) => i.checked)]).toEqual([[true, true, true], [true, true, true]]);
  });

  test('the Add list: no disabled user; the users could not be read → said, and nobody offered', async () => {
    const t = await boot(P);
    await t.open();
    expect([...t.E(P.picker).options].map((o) => o.textContent)).toEqual(['Rena', 'Nobody']);
    const f = await boot(P, { usersFail: 'no users today' });
    await f.open();
    expect([f.msg(), f.text(f.E(P.picker)), f.E(P.add).disabled]).toEqual(["Couldn't load users: no users today", '—', true]);
    f.S.usersFail = '';
    await f.press(P.read); // the next read asks again
    expect([f.msg(), [...f.E(P.picker).options].map((o) => o.textContent)]).toEqual(['', ['Rena', 'Nobody']]);
  });

  test('access that could not be read: both boxes off limits, a press sends nothing', async () => {
    const t = await boot(P, { grants: [ALL()], fail: { GET: 'down' } });
    await t.open();
    expect([t.E(P.read).disabled, t.E(P.send).disabled, t.ticks()]).toEqual([true, true, [false, false]]);
    expect([t.text(t.E(P.people)), t.msg()]).toEqual(['—', "Couldn't load access: down"]); // unknown is not "no grants"
    await t.press(P.read);
    expect(t.writes).toEqual([]);
  });

  test('Add: refused → the stored access is read again under the server\'s words, and the form works again', async () => {
    const t = await boot(P);
    await t.open();
    t.S.grants.push({ ...RENA }); // someone else added her meanwhile
    t.E(P.picker).value = '22';
    await t.press(P.add);
    expect(t.writes.map((w) => w[0])).toEqual(['POST']);
    expect(t.person().map((i) => i.checked)).toEqual([true, true, false]);
    expect(t.msg()).toBe('Someone else changed this meanwhile. That user already has a grant here. What is shown now is what is stored.');
    expect([[...t.E(P.picker).options].map((o) => o.value).filter(Boolean), t.E(P.add).disabled]).toEqual([['9'], false]);
  });

  test('Add: refused, and what is stored cannot be read either → both said, and Add can be pressed again', async () => {
    const t = await boot(P);
    await t.open();
    t.S.fail = { POST: 'No.', GET: 'down' };
    await t.press(P.add);
    expect([t.msg(), t.E(P.add).disabled]).toEqual(["No. Couldn't load access: down", false]);
    t.S.fail = {};
    await t.press(P.add);
    expect([t.writes.map((w) => w[0]), t.msg()]).toEqual([['POST', 'POST'], '']);
  });

  test.each([['the people are read again', {}], ['they cannot be read', { GET: 'down' }]])('Add on its way while another change is refused (%s): not offered again until its own answer', async (_n, fail) => {
    const t = await boot(P, { grants: [{ ...RENA }] });
    await t.open();
    let go; t.S.hold = new Promise((r) => { go = r; });
    await t.press(P.add);
    t.S.hold = null;
    t.S.fail = { PATCH: 'No.', ...fail };
    await t.pressPerson('can_manage');
    expect(t.E(P.add).disabled).toBe(true);
    await t.press(P.add);
    expect(t.writes.map((w) => w[0])).toEqual(['POST', 'PATCH']);
    await t.open(4); // another mailbox has an Add of its own
    expect(t.E(P.add).disabled).toBe(false);
    await t.open(3);
    expect(t.E(P.add).disabled).toBe(true);
    t.S.fail = {};
    t.S.grants = []; // so that someone is left to add
    go();
    await settle(t.window);
    expect([[...t.E(P.picker).options].map((o) => o.value), t.E(P.add).disabled]).toEqual([['22'], false]);
  });

  test('Remove: refused → the row is gone if it is gone, and stands if it stands, under the server\'s words', async () => {
    const t = await boot(P, { grants: [{ ...RENA }] });
    await t.open();
    const remove = async () => { t.E(P.people).querySelector(P.remove).click(); await settle(t.window); };
    t.S.grants[0].can_send = false;
    t.S.fail = { DELETE: 'No.' };
    await remove();
    expect([t.person().map((i) => i.checked), t.msg()]).toEqual([[true, false, false], 'No. What is shown now is what is stored.']);
    t.S.fail = {}; t.S.grants = [];
    await remove();
    expect([t.person(), t.text(t.E(P.people))]).toEqual([[], P.empty]);
    expect(t.msg()).toBe('Someone else changed this meanwhile. Grant not found here. What is shown now is what is stored.');
  });

  const PERSON = 'tr[data-grant="50"] [data-acc-flag="can_manage"]';
  test.each([['Everyone', (p) => p.send], ['a person', () => PERSON]])('%s: the keyboard stays on the box after a refusal redrew it — unless the person has gone elsewhere', async (_who, at) => {
    const t = await boot(P, { grants: [RENA, ALL()], fail: { PATCH: 'No' } });
    await t.open();
    const el = () => t.doc.querySelector(at(P));
    el().focus();
    expect(t.doc.activeElement).toBe(el());
    el().click();
    await settle(t.window);
    expect(t.msg()).toMatch(/^No\./);
    expect([t.doc.activeElement === el(), el().disabled]).toEqual([true, false]);
    let go; t.S.hold = new Promise((r) => { go = r; }); t.S.fail = {}; t.S.lose = true; // refused later: they have moved on
    el().click();
    await settle(t.window);
    const elsewhere = t.doc.createElement('button');
    t.doc.body.appendChild(elsewhere);
    elsewhere.focus();
    go();
    await settle(t.window);
    expect([t.msg().slice(0, 15), t.doc.activeElement === elsewhere]).toEqual(['Failed to fetch', true]);
  });

  test.each([['read', {}], ['refused', { GET: 'no access' }]])('another one opened while a refusal is being read again (%s): that one is left alone', async (_how, then) => {
    const t = await boot(P, { grants: [RENA] });
    await t.open();
    let go; t.S.holdRead = new Promise((r) => { go = r; });
    t.S.fail = { POST: 'No', ...then };
    await t.press(P.send);
    await t.open(4);
    go();
    await settle(t.window);
    expect([t.msg(), t.ticks(), t.E(P.read).disabled, t.text(t.E(P.people))]).toEqual(['', [false, false], false, P.empty]);
  });
});

test('the mailbox list: the number is people; "+ everyone" stands beside it, wide and on a phone', async () => {
  const t = await boot(PAGES['a mailbox (mailboxAdmin.html)'], { mailboxes: [box(1, { grant_count: 2, grant_everyone: true }), box(2, { grant_count: 1 }), box(3, { grant_everyone: true })] });
  const rows = [...t.doc.querySelectorAll('#mb-tbody tr')];
  expect(rows.map((r) => r.querySelector('td.num').textContent)).toEqual(['2 + everyone', '1', '0 + everyone']);
  expect(rows.map((r) => (/\d+ grants?( \+ everyone)?/.exec(r.cells[0].textContent) || [])[0])).toEqual(['2 grants + everyone', '1 grant', '0 grants + everyone']);
});

test('the mailbox list too is read again after a refusal', async () => {
  const mailboxes = [box(3)];
  const P = PAGES['a mailbox (mailboxAdmin.html)'];
  const t = await boot(P, { mailboxes });
  await t.open();
  t.S.grants.push(ALL());
  mailboxes[0] = box(3, { grant_everyone: true });
  await t.press(P.read);
  expect(t.doc.querySelector('#mb-tbody tr[data-id="3"] td.num').textContent).toBe('0 + everyone');
  expect(t.msg()).toMatch(/^Someone else changed this meanwhile/);
});

describe('mailboxAdmin.html', () => {
  const P = PAGES['a mailbox (mailboxAdmin.html)'];
  const MINE = { ...RENA, id: 70, user: 5, user_name: 'Shoshana', can_manage: true };
  const mine = (access) => box(3, { access: { can_read: true, can_send: true, can_manage: true, ...access } });

  test('a manager who is no superuser: giving up their own Manage asks first; then the list is read again and the screen goes', async () => {
    const mailboxes = [mine()];
    const t = await boot(P, { mailboxes, me: 5, su: false, grants: [MINE] });
    await t.open();
    const manage = 'tr[data-grant="70"] [data-acc-flag="can_manage"]';
    t.S.answer = false;
    await t.press(manage);
    expect([t.asked, t.writes, t.E(manage).checked]).toEqual([["Stop managing box3@firm.test? You can't give Manage back to yourself — a superuser or another manager would have to."], [], true]);
    t.S.answer = true;
    mailboxes[0] = mine({ can_manage: false }); // still theirs to read
    await t.press(manage);
    expect([t.writes, t.E('.yc-acc'), t.E('[data-act="grants"]')]).toEqual([[['PATCH', '/70', { can_manage: false }]], null, null]);
  });

  test('the pane shown again: the list and the open Access are read again; a box taken away meanwhile closes it', async () => {
    const mailboxes = [box(3), box(4)];
    const t = await boot(P, { mailboxes, grants: [RENA] });
    await t.open();
    t.S.grants[0].can_send = false;
    mailboxes[0] = box(3, { address: 'renamed@firm.test' });
    t.window.ycBecameVisible();
    await settle(t.window);
    expect([t.person().map((i) => i.checked), t.text(t.E('.yc-acc-title'))]).toEqual([[true, false, false], 'Access — renamed@firm.test']);
    mailboxes.splice(0, 1);
    t.window.ycBecameVisible();
    await settle(t.window);
    expect([t.E('.yc-acc'), t.errors]).toEqual([null, []]);
  });

  test('a superuser is not asked about their own', async () => {
    const t = await boot(P, { me: 5, grants: [MINE] });
    await t.open();
    await t.press('tr[data-grant="70"] [data-acc-flag="can_manage"]');
    expect([t.asked, t.writes.length]).toEqual([[], 1]);
  });

  test('the list could not be read again: "—", and typing in the filter does not bring the old rows back; the next good read does', async () => {
    const t = await boot(P);
    const list = () => t.text(t.E('#mb-tbody'));
    const type = (v) => { t.E('#f-q').value = v; t.E('#f-q').dispatchEvent(new t.window.Event('input', { bubbles: true })); };
    expect(list()).toMatch(/box3@firm\.test/);
    t.S.listFail = 'down';
    await t.press('#refresh-btn');
    expect([list(), t.text(t.E('#list-error')), t.E('#status').textContent]).toEqual(['—', "Couldn't load mailboxes: down", '']);
    type('box');
    expect(list()).toBe('—');
    t.S.listFail = '';
    await t.press('#refresh-btn');
    expect([list(), t.text(t.E('#list-error')), t.E('#status').textContent]).toEqual([expect.stringMatching(/box3@firm\.test.*box4@firm\.test/), '', '2 of 2 mailboxes']);
  });

  test('a good read that finds no mailbox, after a failed one, says there is none — not "—"', async () => {
    const t = await boot(P, { mailboxes: [] });
    t.S.listFail = 'down';
    await t.press('#refresh-btn');
    expect(t.text(t.E('#mb-tbody'))).toBe('—');
    t.S.listFail = '';
    await t.press('#refresh-btn');
    expect(t.text(t.E('#mb-tbody'))).toBe('No mailboxes yet — add one.');
  });
});

describe('the Phone lines tab of mailboxAdmin.html', () => {
  const P = PAGES['a phone line (mailboxAdmin.html)'];

  test('Access is not drawn again with the list of lines: the keyboard, and the person chosen to add, stay', async () => {
    const t = await boot(P, { grants: [RENA] });
    await t.open();
    const screen = t.E('.yc-acc'); const row = t.E('#phone-list tr[data-id="3"]');
    t.E(P.send).focus();
    await t.press('#phone-refresh');
    expect([t.E('#phone-list tr[data-id="3"]') === row, t.E('.yc-acc') === screen, t.doc.activeElement === t.E(P.send)]).toEqual([false, true, true]);
    t.S.line = { display_name: 'Front desk', active: false }; // renamed and switched off, by someone else
    await t.press('#phone-refresh');
    expect(t.text(t.E('.yc-acc-title'))).toBe('Access — Front desk (248) 965-5355 inactive');
    t.S.listFail = 'down';
    await t.press('#phone-refresh');
    expect(t.E('.yc-acc')).toBe(screen);
  });

  test('who has access changed: the list says so — people, and "+ everyone" beside them, wide and on a phone', async () => {
    const t = await boot(P, { grants: [RENA] });
    const said = () => { const tr = t.E('#phone-list tr[data-id="3"]'); return [tr.querySelector('td.num').textContent, t.text(tr.querySelector('.sub-phone'))]; };
    t.S.line = { grant_count: 1 };
    await t.press('#phone-refresh');
    expect(said()).toEqual(['1', 'quo · 1 grant']);
    await t.open();
    t.S.line = { grant_count: 1, grant_everyone: true };
    await t.press(P.read);
    expect([t.writes.length, said()]).toEqual([1, ['1 + everyone', 'quo · 1 grant + everyone']]);
  });
});

describe('connections.html', () => {
  const P = { html: pub('connections.html'), libs: [], grants: '/api/phone-lines/3/grants' };

  test('Email Senders: a failed read\'s words go with the next good one, but not the editor\'s own', async () => {
    const t = await boot(P);
    const said = () => { const e = t.E('#panel-email .inline-error'); return e && e.textContent; };
    t.S.listFail = 'down';
    await t.window.eval('loadEmails()');
    expect(said()).toBe('down');
    t.S.listFail = '';
    await t.window.eval('loadEmails()');
    expect(said()).toBe(null);
    await t.press('#email-new');
    await t.press('#email-save');
    expect(said()).toBe('From name is required.');
    await t.window.eval('loadEmails()'); // the refresh button, over the editor
    await t.window.eval('renderEmail()');
    expect(said()).toBe('From name is required.');
  });
});
