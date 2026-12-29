// tests/mailboxRetire.pane.test.js
//
/**
 * Retire and Bring back on Admin → Channels (public/mailboxAdmin.html): the button of
 * a row, the dialog filled from the read, the press, and what was switched; and what
 * arrives at the provider (Stop mail arriving / Receive mail again). Booted in
 * jsdom against a mocked shell apiSend; every action is dispatched on the rendered
 * control. The answers are shaped as services/mailboxRetireService.js gives them.
 * Mutation-checked by exit code.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const HTML = read('public/mailboxAdmin.html').replace(/<!--[\s\S]*?-->/g, '');

const D = 'example-firm.test';
const BOX = `front@${D}`;
const LIST = '/api/mailboxes';
const ASK = '/api/mailboxes/12/retire';
const RETIRE = `POST ${ASK}`;
const BACK = 'POST /api/mailboxes/12/bring-back';
const EVIL = '<img src=x onerror="window.pwned=1">';
const apiError = (status, message, body = {}) => Object.assign(new Error(message), { status, body: { message, ...body } });
const row = (over = {}) => ({
  id: 12, address: BOX, display_name: 'Front desk', imap_host: 'imap.migadu.com', imap_port: 993, imap_user: 'yc-front', has_secret: true,
  ingest_folders: { INBOX: { emit_to_rules: true } }, ingest_enabled: true, active: true, access: {}, provider_login: { provider: 'Migadu', own_login: true }, ...over,
});
const aliasRow = (over = {}) => row({ id: 13, address: `info@${D}`, display_name: '', alias_of: 12, alias_of_address: BOX, ingest_folders: null, ingest_enabled: false, provider_login: null, ...over });
const rows = (list, su = true) => ({ mailboxes: list, viewer: { su } });
const asked = (over = {}, box = {}) => ({ status: 'success', mailbox: { id: 12, address: BOX, active: true, alias: false, reading: true, ...box }, aliases: [], scheduled: 0, senders: [], ...over });
const gone = (over = {}, box = {}) => ({ status: 'success', mailbox: { id: 12, address: BOX, active: false, alias: false, reading: true, ...box }, aliases: [], parent: null, ...over });
const sender = (over = {}) => ({ sender_id: 4, address: BOX, marketing: false, uses: [], more: [], ...over });
const deferred = () => { let go; const p = new Promise((r) => { go = r; }); return { p, go }; };

const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => d.window.close()); });

async function boot(given = {}, { su = true } = {}) {
  const answers = {
    [LIST]: rows([row()], su), '/api/users': { users: [] }, '/api/email-credentials': { email_credentials: [] }, '/api/mail-provider': { status: 'success', provider: null },
    [ASK]: asked(), [RETIRE]: { status: 'success', mailbox: { id: 12, address: BOX }, switched: [{ id: 12, address: BOX }] },
    [BACK]: { status: 'success', mailbox: { id: 12, address: BOX }, switched: [{ id: 12, address: BOX }], reading: true }, ...given,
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
    if (method === 'GET') gets.push(url); else writes.push([key, JSON.parse(JSON.stringify(body))]);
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
    window, doc, E, tick, answers, errors, writes, asked: (url) => gets.filter((u) => u === url).length,
    tr: (id = 12) => E('mb-tbody').querySelector(`tr[data-id="${id}"]`),
    btn: (id = 12) => p.tr(id) && p.tr(id).querySelector('[data-act="retire"]'),
    press: async (id = 12) => { p.btn(id).click(); await tick(); },
    go: async () => { E('mbr-go').click(); await tick(); },
    isOpen: () => E('mbr-backdrop').classList.contains('open'),
    title: () => E('mbr-title').textContent, body: () => E('mbr-body'),
    error: () => (E('mbr-msg').classList.contains('show') ? E('mbr-msg').textContent : ''),
    /** The lines under one heading, each as its own text without a nested list's, then that list's. */
    under: (head) => {
      const h = [...p.body().querySelectorAll('h4')].find((n) => n.textContent === head);
      return h ? [...h.nextElementSibling.children].map((li) => {
        const inner = [...li.querySelectorAll('li')].map((n) => n.textContent);
        const own = [...li.childNodes].filter((n) => n.nodeName !== 'UL').map((n) => n.textContent).join('');
        return inner.length ? [own, inner] : own;
      }) : null;
    },
    ticks: () => [...p.body().querySelectorAll('input[type="checkbox"]')],
    key: (key) => doc.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true })),
  };
  for (const src of [read('public/js/mailboxPassword.js'), read('public/js/channelAccess.js'), /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/.exec(HTML)[1]]) {
    const sc = doc.createElement('script'); sc.textContent = src; doc.body.appendChild(sc);
  }
  await tick(50);
  return p;
}

const STAYS = [
  'The mailbox and its mail at Migadu are untouched, and mail keeps arriving there.',
  'People with access can still read what YisraCase stored.',
  'Attachments of that mail are fetched from Migadu each time one is opened. If the mailbox is removed there, they no longer open.',
];
const OWN = "The address still counts as the firm's own.";
const LIMIT = 'YisraCase finds only what names the address. Something that works out its sender only when it runs (a placeholder, code, text made for another system), or sends from an address built into YisraCase, is not found.';

describe('the list', () => {
  test('an active row offers Retire, a retired one Bring back and says so, an alias too', async () => {
    const p = await boot({ [LIST]: rows([row(), aliasRow({ active: false })]) });
    expect([12, 13].map((id) => [p.btn(id).textContent, p.btn(id).getAttribute('aria-label'), p.tr(id).className, p.tr(id).querySelector('td:nth-child(7)').textContent])).toEqual([
      ['Retire', `Retire ${BOX}`, '', 'active'], ['Bring back', `Bring back info@${D}`, 'retired', 'retired'],
    ]);
  });
  test('an address that would close the attribute stays inside it', async () => {
    const address = 'x" onmouseover="window.pwned=1" data-y="@firm.test';
    for (const active of [true, false]) {
      const p = await boot({ [LIST]: rows([row({ address, active })]) });
      expect([p.btn().getAttribute('aria-label'), p.btn().getAttributeNames().sort()]).toEqual([`${active ? 'Retire' : 'Bring back'} ${address}`, ['aria-label', 'class', 'data-act', 'type']]);
    }
  });
  test('a send-as address is offered no retired mailbox, but keeps the one it has', async () => {
    const other = (over) => row({ id: 20, address: `old@${D}`, active: false, ...over });
    const offered = async (list, open) => {
      const p = await boot({ [LIST]: rows(list), 'PATCH /api/mailboxes/13': { mailbox: {} } });
      open(p); await p.tick();
      return [p, [...p.E('mb-parent').options].map((o) => o.textContent), p.E('mb-parent').value];
    };
    const edit = (p) => p.tr(13).querySelector('[data-act="edit"]').click();
    expect((await offered([row(), other()], (p) => p.E('new-btn').click())).slice(1)).toEqual([['— choose a box —', BOX], '']);
    expect((await offered([row(), other(), aliasRow()], edit)).slice(1)).toEqual([['— choose a box —', BOX], '12']);
    const [p, ...kept] = await offered([row(), other(), other({ id: 21, address: `older@${D}` }), aliasRow({ alias_of: 20, alias_of_address: `old@${D}`, active: false })], edit);
    expect(kept).toEqual([['— choose a box —', BOX, `old@${D} (retired)`], '20']);
    p.E('mb-display').value = 'New name';
    p.E('mb-save').click(); await p.tick();
    expect([p.writes, p.errors]).toEqual([[['PATCH /api/mailboxes/13', { display_name: 'New name' }]], []]);
  });
  test('a retired row is struck through, and nothing hides its badge on a phone', () => {
    expect(HTML).toMatch(/tr\.retired \.name-cell \.addr \{[^}]*text-decoration: line-through/);
    const status = /<td>\$\{status\}<\/td>/.exec(HTML);
    expect(status).not.toBeNull();                               // no col-wide on the cell
  });
  test('someone who only manages the mailbox is offered neither', async () => {
    const p = await boot({ [LIST]: rows([row({ access: { can_manage: true } })], false) });
    expect(p.tr().querySelector('[data-act="grants"]')).not.toBeNull();
    expect(p.btn()).toBeNull();
  });
  test('the Access of a retired row still marks it selected as well', async () => {
    const p = await boot({ [LIST]: rows([row({ active: false })]), '/api/mailboxes/12/grants': { grants: [] }, '/api/admin/users': { users: [] } });
    p.tr().querySelector('[data-act="grants"]').click();
    await p.tick();
    expect([...p.tr().classList].sort()).toEqual(['retired', 'selected']);
  });
  test('Edit has no Active box, and an edit never sends one', async () => {
    for (const r of [row({ active: false }), aliasRow({ id: 12, active: false })]) {
      const p = await boot({ [LIST]: rows([r]), 'PATCH /api/mailboxes/12': { mailbox: r } });
      p.tr().querySelector('[data-act="edit"]').click();
      await p.tick();
      expect(p.E('mb-backdrop').classList.contains('open')).toBe(true);
      expect(p.E('mb-active')).toBeNull();
      p.E('mb-display').value = 'New name';
      p.E('mb-save').click();
      await p.tick();
      expect(p.writes).toEqual([['PATCH /api/mailboxes/12', { display_name: 'New name' }]]);
      expect(p.errors).toEqual([]);
    }
  });
});

describe('Retire', () => {
  test('the plain case: asked by a read, nothing sent; what changes and what does not', async () => {
    const p = await boot();
    await p.press();
    expect([p.isOpen(), p.title(), p.asked(ASK), p.writes]).toEqual([true, `Retire ${BOX}?`, 1, []]);
    expect(p.under('What changes')).toEqual(['YisraCase stops reading its mail.', 'Nobody can send from it in Comms.']);
    expect(p.under('What does not change')).toEqual([...STAYS, OWN]);
    expect([...p.body().querySelectorAll('p')].map((n) => n.textContent)).toEqual(['Bring back, on its row, undoes this.']);
    expect([p.E('mbr-go').textContent, p.E('mbr-go').hidden, p.E('mbr-close').textContent, p.doc.activeElement.id]).toEqual(['Retire', false, 'Cancel', 'mbr-close']);
    expect(p.errors).toEqual([]);
  });
  test('its aliases by name, how many scheduled messages, and what sends from each sender', async () => {
    const p = await boot({ [ASK]: asked({
      aliases: [{ id: 13, address: `info@${D}` }, { id: 14, address: `help@${D}` }], scheduled: 3,
      senders: [sender({ uses: [{ kind: 'workflow', label: 'Workflow 27 (Welcome), step 3' }, { kind: 'setting', label: 'Setting: Default email from' }], more: [{ kind: 'workflow', n: 4 }, { kind: 'brand', n: 1 }] }), sender({ sender_id: 5, address: `info@${D}` })],
    }) });
    await p.press();
    expect(p.under('What changes')).toEqual([
      'YisraCase stops reading its mail.', 'Nobody can send from it in Comms.',
      ['These send-as addresses of it are switched off too:', [`info@${D}`, `help@${D}`]],
      '3 scheduled messages will not be sent, unless you bring it back before their time.',
    ]);
    expect(p.under('What does not change')).toEqual([...STAYS,
      [`The sender ${BOX} still works outside Comms, for automations and for staff who have Send. What sends from it now:`, ['Workflow 27 (Welcome), step 3', 'Setting: Default email from', 'and 4 more workflow steps', 'and 1 more brand']],
      `The sender info@${D} still works outside Comms, for automations and for staff who have Send. Nothing was found that names it.`,
      OWN]);
    expect(p.body().querySelector('p').textContent).toBe(LIMIT);
  });
  test('a sender nothing was found for: the limit is said all the same', async () => {
    const p = await boot({ [ASK]: asked({ senders: [sender()] }) });
    await p.press();
    expect(p.under('What does not change')[3]).toMatch(/Nothing was found that names it\.$/);
    expect(p.body().querySelector('p').textContent).toBe(LIMIT);
  });
  test('a marketing sender is named as one, with no word of staff', async () => {
    const p = await boot({ [ASK]: asked({ senders: [sender({ marketing: true, uses: [{ kind: 'campaign', label: 'Campaign 7 (News), draft' }] })] }) });
    await p.press();
    expect(p.under('What does not change')[3]).toEqual([`The marketing sender ${BOX} stays as it is outside Comms, for campaigns and automations. What sends from it now:`, ['Campaign 7 (News), draft']]);
  });
  test('one of each is said in the singular', async () => {
    const p = await boot({ [ASK]: asked({ aliases: [{ id: 13, address: `info@${D}` }], scheduled: 1 }) });
    await p.press();
    expect(p.under('What changes').slice(2)).toEqual([['This send-as address of it is switched off too:', [`info@${D}`]], '1 scheduled message will not be sent, unless you bring it back before its time.']);
  });
  test('every kind of use the server knows has a word for the ones left out', async () => {
    const { SOURCES } = require('../services/senderUsageService');
    const p = await boot({ [ASK]: asked({ senders: [sender({ uses: [{ kind: 'x', label: 'one' }], more: SOURCES.map((s) => ({ kind: s.kind, n: 2 })) })] }) });
    await p.press();
    const left = p.under('What does not change')[3][1].slice(1);
    expect(left).toHaveLength(SOURCES.length);
    for (const t of left) { expect(t).toMatch(/^and 2 more \S/); expect(t).not.toMatch(/of this kind/); }
  });
  test('what uses the sender could not be read: said, with the limit, and Retire stays', async () => {
    const p = await boot({ [ASK]: asked({ senders: null }) });
    await p.press();
    expect(p.under('What does not change')[3]).toBe('Its sender still works. What sends from it could not be read just now, so it is not listed here.');
    expect(p.body().querySelector('p').textContent).toBe(LIMIT);
    expect(p.E('mbr-go').hidden).toBe(false);
  });
  test('reading was off already; no provider YisraCase knows', async () => {
    const p = await boot({ [LIST]: rows([row({ provider_login: null })]), [ASK]: asked({}, { reading: false }) });
    await p.press();
    expect(p.under('What changes')[0]).toBe('YisraCase does not read its mail now, and cannot while it is retired.');
    expect(p.under('What does not change')[0]).toBe('The mailbox and its mail at the mail provider are untouched, and mail keeps arriving there.');
  });
  test('an alias alone: nothing about reading or attachments, its mail still arrives', async () => {
    const p = await boot({ [LIST]: rows([row(), aliasRow()]), '/api/mailboxes/13/retire': asked({}, { id: 13, address: `info@${D}`, alias: true, reading: false }) });
    await p.press(13);
    expect(p.under('What changes')).toEqual(['Nobody can send from it in Comms.']);
    expect(p.under('What does not change')).toEqual([`Mail to it still arrives in ${BOX}, and is read there as before.`, 'People with access can still read what YisraCase stored.', OWN]);
  });
  test('the press sends one empty body, once; then what was switched off, and the list is read again', async () => {
    const d = deferred();
    const p = await boot({ [RETIRE]: () => d.p });
    await p.press();
    const before = p.asked(LIST);
    await p.go(); await p.go();
    p.key('Escape'); p.E('mbr-close').click(); p.E('mbr-backdrop').click();
    expect([p.writes, p.isOpen(), p.E('mbr-go').disabled, p.E('mbr-close').disabled, p.E('mbr-go').textContent, p.doc.activeElement.id]).toEqual([[[RETIRE, {}]], true, true, true, 'Retiring…', 'mbr-body']);
    p.answers[LIST] = rows([row({ active: false })]);
    d.go({ status: 'success', mailbox: { id: 12, address: BOX }, switched: [{ id: 12, address: BOX }, { id: 13, address: `info@${D}` }] });
    await p.tick();
    expect([p.title(), p.under('Switched off'), p.E('mbr-go').hidden, p.E('mbr-close').textContent, p.E('mbr-close').disabled]).toEqual([`${BOX} is retired`, [BOX, `info@${D}`], true, 'Close', false]);
    expect(p.asked(LIST)).toBe(before + 1);
    p.E('mbr-close').click();
    expect([p.isOpen(), p.btn().textContent, p.doc.activeElement === p.btn()]).toEqual([false, 'Bring back', true]);
    expect(p.errors).toEqual([]);
  });
  test('a refusal: in its own words over the question, which can be pressed again', async () => {
    const p = await boot({ [RETIRE]: apiError(409, `${BOX} is already retired.`) });
    await p.press();
    const question = p.body().textContent;
    await p.go();
    expect([p.error(), p.body().textContent, p.E('mbr-go').textContent, p.E('mbr-go').disabled]).toEqual([`${BOX} is already retired.`, question, 'Retire', false]);
    const d = deferred();
    p.answers[RETIRE] = () => d.p;
    await p.go();
    expect(p.error()).toBe('');                                   // gone while it is asked again
    d.go({ switched: [{ id: 12, address: BOX }] });
    await p.tick();
    expect([p.error(), p.title()]).toEqual(['', `${BOX} is retired`]);
  });
  test('no answer: said to be unknown, and the list is read', async () => {
    const p = await boot({ [RETIRE]: new Error('Failed to fetch') });
    await p.press();
    const before = p.asked(LIST);
    await p.go();
    expect(p.error()).toBe(`YisraCase did not say whether ${BOX} was retired. Its row in the list shows it; pressing the button again is safe.`);
    expect(p.asked(LIST)).toBe(before + 1);
  });
  test('the password prompt cancelled: the question as it was, no error', async () => {
    const p = await boot({ [RETIRE]: apiError(401, 'Elevation required', { code: 'elevation_required' }) });
    await p.press();
    const before = p.asked(LIST);
    await p.go();
    expect([p.error(), p.title(), p.E('mbr-go').textContent, p.E('mbr-go').disabled, p.asked(LIST)]).toEqual(['', `Retire ${BOX}?`, 'Retire', false, before]);
  });
});

describe('the read', () => {
  test('while it is on its way there is nothing to press; closed meanwhile, a late answer draws nothing', async () => {
    const d = deferred();
    const p = await boot({ [ASK]: () => d.p });
    await p.press();
    expect([p.isOpen(), p.E('mbr-go').hidden, p.body().textContent]).toEqual([true, true, 'Loading…']);
    p.key('Escape');
    expect(p.isOpen()).toBe(false);
    d.go(asked());
    await p.tick();
    expect([p.isOpen(), p.body().textContent, p.errors]).toEqual([false, 'Loading…', []]);
  });
  test('it fails: said, nothing to press but Try again, which reads it again', async () => {
    const p = await boot({ [ASK]: new Error('no such luck') });
    await p.press();
    expect([p.error(), p.E('mbr-go').hidden]).toEqual(['Could not read what this would change: no such luck', true]);
    p.answers[ASK] = asked();
    p.body().querySelector('button').click();
    await p.tick();
    expect([p.error(), p.E('mbr-go').hidden, p.asked(ASK)]).toEqual(['', false, 2]);
  });
  test.each([[true, gone(), `${BOX} is already retired`], [false, asked(), `${BOX} is not retired`]])('it was changed since the list was read (active in the list: %s): said, nothing to press, the list read again', async (active, answer, title) => {
    const p = await boot({ [LIST]: rows([row({ active })]), [ASK]: answer });
    const before = p.asked(LIST);
    await p.press();
    expect([p.title(), p.E('mbr-go').hidden, p.asked(LIST)]).toEqual([title, true, before + 1]);
  });
  test('it does not open over another dialog', async () => {
    const p = await boot();
    p.tr().querySelector('[data-act="edit"]').click();
    await p.tick();
    p.btn().click();
    await p.tick();
    expect([p.isOpen(), p.asked(ASK)]).toEqual([false, 0]);
  });
  test('markup in an address or a name is text', async () => {
    const p = await boot({ [LIST]: rows([row({ address: EVIL, provider_login: { provider: EVIL } })]), [ASK]: asked({ aliases: [{ id: 13, address: EVIL }], senders: [sender({ address: EVIL, uses: [{ kind: 'x', label: EVIL }] })] }), [RETIRE]: { switched: [{ id: 12, address: EVIL }] } });
    await p.press();
    expect([p.doc.querySelectorAll('img').length, p.body().textContent.split(EVIL).length - 1]).toEqual([0, 5]);
    await p.go();
    expect([p.title(), p.doc.querySelectorAll('img').length, p.window.pwned]).toEqual([`${EVIL} is retired`, 0, undefined]);
  });
});

describe('Bring back', () => {
  const off = (more = {}) => ({ [LIST]: rows([row({ active: false })]), [ASK]: gone({ aliases: [{ id: 13, address: `info@${D}` }, { id: 14, address: `help@${D}` }] }), ...more });
  const ON = 'YisraCase reads its mail again. What arrived in the meantime is stored too, and goes through the email rules where a folder is set to.';
  test('its retired aliases, all ticked; the ones left ticked are sent, by number', async () => {
    const p = await boot(off({ [BACK]: { switched: [{ id: 12, address: BOX }, { id: 14, address: `help@${D}` }], reading: true } }));
    await p.press();
    expect([p.title(), p.E('mbr-go').textContent]).toEqual([`Bring back ${BOX}?`, 'Bring back']);
    expect(p.under('What changes')).toEqual([ON, 'Sending from it in Comms works again as it did before.', 'A message scheduled to go out from it is sent if its time has not passed yet.']);
    expect(p.ticks().map((t) => [t.checked, t.parentNode.textContent])).toEqual([[true, `info@${D}`], [true, `help@${D}`]]);
    p.ticks()[0].click();
    await p.go();
    expect(p.writes).toEqual([[BACK, { alias_ids: [14] }]]);
    expect([p.title(), p.under('Switched on')]).toEqual([`${BOX} is back`, [BOX, `help@${D}`]]);
    expect(p.body().textContent).not.toMatch(/undoes/);
  });
  test('no aliases: no ticks, and none sent; reading is off on it', async () => {
    const p = await boot(off({ [ASK]: gone({}, { reading: false }) }));
    await p.press();
    expect([p.ticks(), p.under('Bring back with it'), p.under('What changes')[0]]).toEqual([[], null, 'Reading is switched off on it, so no mail is read until you press Edit and tick "Ingest enabled".']);
    await p.go();
    expect(p.writes).toEqual([[BACK, { alias_ids: [] }]]);
  });
  test('markup in an alias is text', async () => {
    const p = await boot(off({ [ASK]: gone({ aliases: [{ id: 13, address: EVIL }] }) }));
    await p.press();
    expect([p.doc.querySelectorAll('img').length, p.ticks()[0].parentNode.textContent]).toEqual([0, EVIL]);
  });
  test('refused: the words of the server, and the ticks as they were left', async () => {
    const d = deferred();
    const p = await boot(off({ [BACK]: () => d.p }));
    await p.press();
    p.ticks()[1].click();
    await p.go();
    expect([p.ticks().map((t) => t.disabled), p.E('mbr-go').textContent]).toEqual([[true, true], 'Bringing back…']);
    d.go(apiError(409, `${BOX} was not brought back: x already reads the same account`));
    await p.tick();
    expect([p.error(), p.ticks().map((t) => [t.checked, t.disabled])]).toEqual([`${BOX} was not brought back: x already reads the same account`, [[true, false], [false, false]]]);
  });
  test('an alias whose mailbox is retired too: which to bring back first, nothing to press', async () => {
    const p = await boot({ [LIST]: rows([row({ active: false }), aliasRow({ active: false })]), '/api/mailboxes/13/retire': gone({ parent: { id: 12, address: BOX } }, { id: 13, address: `info@${D}`, alias: true, reading: false }) });
    await p.press(13);
    expect([p.error(), p.E('mbr-go').hidden]).toEqual([`Bring back ${BOX} first.`, true]);
  });
  test('an alias alone, its mailbox active: nothing about reading', async () => {
    const p = await boot({ [LIST]: rows([row(), aliasRow({ active: false })]), '/api/mailboxes/13/retire': gone({}, { id: 13, address: `info@${D}`, alias: true, reading: false }) });
    await p.press(13);
    expect(p.under('What changes')).toEqual(['Sending from it in Comms works again as it did before.', 'A message scheduled to go out from it is sent if its time has not passed yet.']);
    expect(p.E('mbr-go').hidden).toBe(false);
  });
});

// ── What arrives at the provider ──
const STOP = 'POST /api/mailboxes/12/provider-stop-receiving';
const RECEIVE = 'POST /api/mailboxes/12/provider-receive';
const at = (receiving, over = {}) => ({ label: 'Migadu', receiving, forwards: [], catch_all: receiving ? [] : null, why: null, ...over });
const done = (receiving, more = {}) => ({ status: 'success', mailbox: { id: 12, address: BOX }, provider: 'Migadu', receiving, ...more });
const retired = (receiving, more = {}) => ({ [LIST]: rows([row({ active: false })]), [ASK]: gone({ provider: at(receiving) }), ...more });
const there = (mayReceive, over = {}) => ({
  '/api/mail-provider': { status: 'success', provider: 'Migadu', domains: [{ name: D, active: true, canSend: true, canReceive: true, catchAll: [], ...over }] },
  [`/api/mail-provider/domains/${D}`]: { domain: D, checks: null, aliases: [], missing: [], first_on_domain: false, firm_domain: true, mailboxes: [{
    address: BOX, local: 'front', name: '', active: true, maySend: true, mayReceive, mayReadImap: true, forwards: [], logins: [], whole: true, yc: { id: 12, label: BOX, own_login: true, active: true, reads: true }, sender_id: null, is_contact_email: null,
  }] },
});
const PANEL = `/api/mail-provider/domains/${D}`;
const show = async (p) => { p.doc.querySelector('#mp-body .mp-domain button').click(); await p.tick(); };
const rbtn = (p, id = 12) => p.tr(id).querySelector('[data-act="receiving"]');
const badge = (p) => p.tr().querySelector('td:nth-child(7)').textContent;
const ask = async (p) => { rbtn(p).click(); await p.tick(); };
const paras = (p) => [...p.body().querySelectorAll('p')].map((n) => n.textContent);
const TEST_IT = 'If the domain has a catch-all, or another address delivers into this mailbox, send a test message from an outside address to this address and to each such address afterwards. YisraCase cannot see where that mail goes.';
const TEST_NOW = TEST_IT.replace(' afterwards', '');
const REFUSED = `Migadu is told to take no more mail for ${BOX}. New mail to it is refused: it does not arrive in this mailbox, and the sender is told at once that the address is unavailable (a bounce).`;
const MAY_FORWARD = 'If this mailbox forwards its mail at Migadu, that should stop too.';
const AGAIN = '"Receive mail again", on its row after you press Show on its domain under "At the mail provider",';

describe('what arrives at the provider: the row', () => {
  test('only a retired mailbox at a provider is offered the stop: not an active one, an alias, one with no provider, or to a manager', async () => {
    const p = await boot({ [LIST]: rows([row({ active: false }), aliasRow({ active: false, provider_login: { provider: 'Migadu' } }), row({ id: 14 }), row({ id: 15, active: false, provider_login: null })]) });
    expect([rbtn(p).textContent, rbtn(p).getAttribute('aria-label')]).toEqual(['Stop mail arriving at Migadu', `Stop mail arriving at Migadu: ${BOX}`]);
    expect([13, 14, 15].map((id) => rbtn(p, id))).toEqual([null, null, null]);
    const m = await boot({ [LIST]: rows([row({ active: false, access: { can_manage: true } })], false) });
    expect([m.tr().querySelector('[data-act="grants"]') !== null, rbtn(m)]).toEqual([true, null]);
  });
  test('an address or a provider that would close the attribute stays inside it', async () => {
    const evil = 'x" onmouseover="window.pwned=1" data-y="';
    const p = await boot({ [LIST]: rows([row({ address: evil, active: false, provider_login: { provider: EVIL } })]) });
    expect([rbtn(p).getAttribute('aria-label'), rbtn(p).getAttributeNames().sort(), rbtn(p).textContent, p.doc.querySelectorAll('img').length]).toEqual([`Stop mail arriving at ${EVIL}: ${evil}`, ['aria-label', 'class', 'data-act', 'type'], `Stop mail arriving at ${EVIL}`, 0]);
  });
  test.each([[true], [false]])('the domain shown says it does not receive: the row says so and offers it again, active or not (%s)', async (active) => {
    const p = await boot({ [LIST]: rows([row({ active })]), ...there(false) });
    const was = active ? 'active' : 'retired';
    expect([badge(p), p.asked(PANEL)]).toEqual([was, 0]);                       // nothing is claimed, or asked, before
    await show(p);
    expect([badge(p), rbtn(p).textContent, rbtn(p).getAttribute('aria-label')]).toEqual([`${was}not receiving at Migadu`, 'Receive mail again', `Receive mail again: ${BOX}`]);
    expect(p.E('mp-body').textContent).toContain('Active · cannot receive');
    p.E('refresh-btn').click(); await p.tick();
    expect(badge(p)).toBe(was);                                                 // Refresh forgets what was read
  });
  test('the domain shown says nothing about receiving: not known, in the panel, and nothing on the row', async () => {
    const p = await boot({ [LIST]: rows([row()]), ...there(false) });
    await show(p);
    expect(badge(p)).toBe('activenot receiving at Migadu');
    Object.assign(p.answers, there(null));
    await show(p); await show(p);                                               // Hide, Show
    expect([badge(p), rbtn(p)]).toEqual(['active', null]);
    expect(p.E('mp-body').textContent).toContain('Active · whether it receives is not known');
    expect(p.E('mp-body').textContent).not.toContain('cannot receive');
  });
  test('a provider\'s name is text in that line too', async () => {
    const p = await boot({ [LIST]: rows([row({ provider_login: { provider: EVIL } })]), ...there(false) });
    await show(p);
    expect([badge(p), p.doc.querySelectorAll('img').length]).toEqual([`activenot receiving at ${EVIL}`, 0]);
  });
  test('two looks at a domain at once: only the last one is written on the row', async () => {
    const slow = deferred();
    const p = await boot({ [LIST]: rows([row()]), ...there(true) });
    const now = p.answers[PANEL];
    p.answers[PANEL] = () => slow.p;
    await show(p);
    p.answers[PANEL] = now;
    await show(p); await show(p);                                               // Hide, Show: read again
    slow.go(there(false)[PANEL]); await p.tick();
    expect([badge(p), p.asked(PANEL)]).toEqual(['active', 2]);
  });
  test('an address in capitals here is the same address there', async () => {
    const p = await boot({ [LIST]: rows([row({ address: BOX.toUpperCase() })]), ...there(false) });
    await show(p);
    expect(badge(p)).toBe('activenot receiving at Migadu');
  });
  test('Retire on one known not to receive does not say that mail keeps arriving', async () => {
    const p = await boot({ [LIST]: rows([row()]), ...there(false) });
    await show(p); await p.press();
    expect(p.under('What does not change')[0]).toBe('The mailbox and its mail at Migadu are untouched, and mail still does not arrive there.');
  });
  test('the domain shown says it receives: nothing on the row', async () => {
    const p = await boot({ [LIST]: rows([row()]), ...there(true) });
    await show(p);
    expect([badge(p), rbtn(p)]).toEqual(['active', null]);
  });
});

describe('Stop mail arriving', () => {
  test('asked by the read, nothing sent; what changes, what does not, and what is not known', async () => {
    const p = await boot(retired(true));
    await ask(p);
    expect([p.isOpen(), p.title(), p.asked(ASK), p.writes, p.E('mbr-go').textContent, p.E('mbr-go').hidden, p.E('mbr-close').textContent, p.doc.activeElement.id]).toEqual([true, `Stop mail arriving for ${BOX}?`, 1, [], 'Stop mail arriving', false, 'Cancel', 'mbr-close']);
    expect(p.under('What changes')).toEqual([REFUSED, MAY_FORWARD]);
    expect(p.under('What does not change')).toEqual([
      'The mailbox and the mail already in it stay at Migadu. Nothing is deleted.',
      'Mail that YisraCase stored can still be read. Its attachments should still open: reading the mailbox is a separate setting, which is not touched.',
      'Its send-as addresses and its sender stay as they are.',
    ]);
    expect(paras(p)).toEqual([TEST_IT, `${AGAIN} undoes this, and Bring back offers it too. Mail refused in the meantime does not come later: the sender has to send it again.`]);
  });
  test('a domain with a catch-all: the mail may end up there; one that could not be read is said, not taken for none', async () => {
    const p = await boot(retired(true, { [ASK]: gone({ provider: at(true, { catch_all: [`info@${D}`, EVIL] }) }) }));
    await ask(p);
    expect(p.under('What changes')).toEqual([REFUSED, MAY_FORWARD, `Mail to unknown addresses at ${D} goes to info@${D}, ${EVIL}. Mail to this address may end up there instead of being refused.`]);
    expect(p.doc.querySelectorAll('img').length).toBe(0);
    p.key('Escape');
    p.answers[ASK] = gone({ provider: at(true, { catch_all: null }) });
    await ask(p);
    expect(p.under('What changes')[2]).toBe(`Whether mail to unknown addresses at ${D} goes to some mailbox (a catch-all) could not be read. If it does, mail to this address may end up there instead of being refused.`);
  });
  test('its forwards by name, at most ten, what each is worth, as text; not known is not "none"', async () => {
    const f = (address, state = 'confirmed') => ({ address, state });
    const p = await boot(retired(true));
    const says = async (forwards) => { p.answers[ASK] = gone({ provider: at(true, { forwards }) }); await ask(p); const l = p.under('What changes')[1]; p.key('Escape'); return l; };
    expect(await says([f('a@x.test'), f(EVIL, 'blocked'), f('', 'waiting')])).toBe(`This mailbox forwards its mail at Migadu to a@x.test, ${EVIL} (blocked), (no address sent) (waiting for confirmation). That should stop too.`);
    expect(p.doc.querySelectorAll('img').length).toBe(0);
    const many = (n) => Array.from({ length: n }, (_, i) => f(`p${i}@x.test`));
    expect(await says(many(12))).toMatch(/p9@x\.test and 2 more\. That/);
    expect(await says(many(10))).toMatch(/p9@x\.test\. That/);
    expect(await says(null)).toBe(MAY_FORWARD);
  });
  test('one empty body, once, not closable meanwhile; then the provider\'s word, on the row and in the panel too', async () => {
    const d = deferred();
    const p = await boot(retired(true, { ...there(true), [STOP]: () => d.p }));
    await show(p);
    await ask(p);
    const before = p.asked(LIST);
    await p.go(); await p.go();
    p.key('Escape'); p.E('mbr-close').click();
    expect([p.writes, p.isOpen(), p.E('mbr-go').disabled, p.E('mbr-close').disabled, p.E('mbr-go').textContent, p.doc.activeElement.id]).toEqual([[[STOP, {}]], true, true, true, 'Stopping…', 'mbr-body']);
    Object.assign(p.answers, there(false));
    d.go(done(false));
    await p.tick();
    expect([p.title(), paras(p), p.error(), p.E('mbr-go').hidden, p.E('mbr-close').disabled]).toEqual([`Migadu says that ${BOX} receives no mail now`, [
      TEST_NOW, `${AGAIN} undoes this.`], '', true, false]);
    expect([p.asked(PANEL), p.asked(LIST), badge(p)]).toEqual([2, before + 1, 'retirednot receiving at Migadu']);
    p.E('mbr-close').click();
    expect([p.isOpen(), p.doc.activeElement === rbtn(p), rbtn(p).textContent, p.errors]).toEqual([false, true, 'Receive mail again', []]);
  });
  test('brought back meanwhile: the server\'s note is shown', async () => {
    const p = await boot(retired(true, { [STOP]: done(false, { note: `${EVIL} was brought back meanwhile` }) }));
    await ask(p); await p.go();
    expect([paras(p)[1], p.doc.querySelectorAll('img').length]).toEqual([`${EVIL} was brought back meanwhile`, 0]);
  });
  test('a failure: in the server\'s words over the question, which can be pressed again; the row claims nothing', async () => {
    const p = await boot(retired(true, { [STOP]: apiError(502, 'Migadu took the change, but still says otherwise.') }));
    await ask(p); await p.go();
    expect([p.error(), p.under('What changes'), p.E('mbr-go').textContent, p.E('mbr-go').disabled, badge(p)]).toEqual(['Migadu took the change, but still says otherwise.', [REFUSED, MAY_FORWARD], 'Stop mail arriving', false, 'retired']);
    p.answers[STOP] = done(false);
    await p.go();
    expect([p.error(), p.title(), p.writes.length]).toEqual(['', `Migadu says that ${BOX} receives no mail now`, 2]);
  });
  test('no answer at all is not called a failure', async () => {
    const p = await boot(retired(true, { [STOP]: new Error('Failed to fetch') }));
    await ask(p); await p.go();
    expect(p.error()).toBe('YisraCase did not answer. Pressing again is safe.');
  });
  test('the password prompt cancelled: the question as it was, no error, the provider not read again', async () => {
    const p = await boot(retired(true, { ...there(true), [STOP]: apiError(401, 'Elevation required', { code: 'elevation_required' }) }));
    await show(p); await ask(p); await p.go();
    expect([p.error(), p.title(), p.E('mbr-go').textContent, p.asked(PANEL)]).toEqual(['', `Stop mail arriving for ${BOX}?`, 'Stop mail arriving', 1]);
  });
  test('it has stopped already: said, and the other way is offered', async () => {
    const p = await boot(retired(false, { [RECEIVE]: done(true) }));
    await ask(p);
    expect([p.title(), paras(p), p.E('mbr-go').textContent, badge(p)]).toEqual([`Receive mail for ${BOX} again?`, ['Mail is not arriving at Migadu for this address.'], 'Receive mail again', 'retirednot receiving at Migadu']);
    expect(p.under('What changes')).toEqual([`Migadu is told to take mail for ${BOX} again. Mail refused until now does not come later: the sender has to send it again.`, 'The mailbox stays retired: YisraCase does not read what arrives until you bring it back.']);
    await p.go();
    expect([p.writes, p.title(), paras(p), badge(p), rbtn(p).textContent]).toEqual([[[RECEIVE, {}]], `${BOX} receives mail again`, ['Migadu says that it receives mail again.'], 'retired', 'Stop mail arriving at Migadu']);
  });
  test('it could not be read: nothing to press but Try again', async () => {
    const p = await boot(retired(null));
    await ask(p);
    expect([p.error(), p.E('mbr-go').hidden]).toEqual(['Whether mail arrives at Migadu for this address could not be read just now.', true]);
    p.answers[ASK] = new Error('no such luck');
    p.body().querySelector('button').click(); await p.tick();
    expect([p.error(), p.E('mbr-go').hidden]).toEqual(['Could not read whether mail arrives for this address: no such luck', true]);
    p.answers[ASK] = gone({ provider: at(true) });
    p.body().querySelector('button').click(); await p.tick();
    expect([p.error(), p.title(), p.asked(ASK)]).toEqual(['', `Stop mail arriving for ${BOX}?`, 3]);
  });
  test('a cause that trying again does not change: named, and no Try again', async () => {
    const p = await boot(retired(null, { [ASK]: gone({ provider: at(null, { why: 'No Migadu credential is chosen yet.' }) }) }));
    await ask(p);
    expect([p.error(), p.E('mbr-go').hidden, p.body().querySelector('button')]).toEqual(['No Migadu credential is chosen yet.', true, null]);
  });
  test('viewing as someone else: the server\'s words, nothing to press', async () => {
    const p = await boot(retired(true, { [ASK]: gone({ provider: null, provider_withheld: 'Sign in as yourself.' }) }));
    await ask(p);
    expect([paras(p), p.E('mbr-go').hidden]).toEqual([['Sign in as yourself.'], true]);
    p.key('Escape');
    await p.press();
    expect([paras(p), p.ticks(), p.E('mbr-go').hidden]).toEqual([['Sign in as yourself.'], [], false]);
  });
  test('no provider holds it after all, or it is in use again: nothing to press', async () => {
    const p = await boot(retired(true, { [ASK]: gone({ provider: null }) }));
    await ask(p);
    expect([paras(p), p.E('mbr-go').hidden]).toEqual([['YisraCase cannot change what arrives at the mail host of this address. Change it there.'], true]);
    p.E('mbr-close').click();
    p.answers[ASK] = asked();
    const before = p.asked(LIST);
    await ask(p);
    expect([p.title(), p.E('mbr-go').hidden, p.asked(LIST)]).toEqual([`${BOX} is not retired`, true, before + 1]);
  });
  test('closed while it is read: a late answer draws nothing', async () => {
    const d = deferred();
    const p = await boot(retired(true, { [ASK]: () => d.p }));
    await ask(p);
    expect([p.E('mbr-go').hidden, p.body().textContent]).toEqual([true, 'Loading…']);
    p.key('Escape');
    d.go(gone({ provider: at(true) })); await p.tick();
    expect([p.isOpen(), p.body().textContent, p.errors]).toEqual([false, 'Loading…', []]);
  });
  test('closed, and another row\'s dialog opened, while it is read: the late answer does not draw over that one', async () => {
    const d = deferred();
    const p = await boot(retired(true, { [LIST]: rows([row({ active: false }), row({ id: 20, address: `old@${D}` })]), [ASK]: () => d.p, '/api/mailboxes/20/retire': asked({}, { id: 20, address: `old@${D}` }) }));
    await ask(p);
    p.key('Escape');
    await p.press(20);
    d.go(gone({ provider: at(true) })); await p.tick();
    expect([p.title(), p.E('mbr-go').textContent, p.errors]).toEqual([`Retire old@${D}?`, 'Retire', []]);
  });
  test('it does not open over another dialog', async () => {
    const p = await boot(retired(true));
    p.tr().querySelector('[data-act="edit"]').click(); await p.tick();
    await ask(p);
    expect([p.isOpen(), p.asked(ASK)]).toEqual([false, 0]);
  });
});

test('Receive mail again on an active mailbox: asked at once, with no read; nothing about being retired', async () => {
  const p = await boot({ [LIST]: rows([row()]), ...there(false), [RECEIVE]: done(true) });
  await show(p); await ask(p);
  expect([p.title(), p.asked(ASK), p.under('What changes'), p.doc.activeElement.id]).toEqual([`Receive mail for ${BOX} again?`, 0, [`Migadu is told to take mail for ${BOX} again. Mail refused until now does not come later: the sender has to send it again.`], 'mbr-close']);
  Object.assign(p.answers, there(true));
  await p.go();
  expect([p.writes, badge(p), rbtn(p)]).toEqual([[[RECEIVE, {}]], 'active', null]);
});

describe('Bring back, when mail is not arriving', () => {
  const on = { [BACK]: { switched: [{ id: 12, address: BOX }], reading: true }, [RECEIVE]: done(true) };
  const LINE = 'Mail is not arriving at Migadu for this address.';
  test('a tick, already on; the bring back first, then the provider, each with its own body', async () => {
    const back = deferred(); const receive = deferred();
    const p = await boot(retired(false, { [BACK]: () => back.p, [RECEIVE]: () => receive.p }));
    await p.press();
    expect([paras(p), p.ticks().map((t) => [t.checked, t.parentNode.textContent])]).toEqual([[LINE], [[true, 'Receive mail at Migadu again']]]);
    await p.go();
    expect([p.writes, p.ticks()[0].disabled]).toEqual([[[BACK, { alias_ids: [] }]], true]);
    back.go(on[BACK]); await p.tick();
    p.key('Escape');
    expect([p.writes.slice(1), p.isOpen(), p.E('mbr-close').disabled, p.E('mbr-go').textContent]).toEqual([[[RECEIVE, {}]], true, true, 'Receiving mail again…']);
    p.answers[LIST] = rows([row()]);
    receive.go(done(true)); await p.tick();
    expect([p.title(), p.under('Switched on'), paras(p), p.error(), p.E('mbr-go').hidden, badge(p), p.errors]).toEqual([`${BOX} is back`, [BOX], ['Migadu says that it receives mail again.'], '', true, 'active', []]);
  });
  test('unticked: the provider is told nothing, and the answer says that mail still does not arrive', async () => {
    const p = await boot(retired(false, on));
    await p.press();
    p.ticks()[0].click();
    await p.go();
    expect([p.writes, p.title(), paras(p)]).toEqual([[[BACK, { alias_ids: [] }]], `${BOX} is back`, [`Mail is still not arriving at Migadu for it. ${AGAIN} changes that.`]]);
  });
  test('the bring back refused: the provider is told nothing', async () => {
    const p = await boot(retired(false, { ...on, [BACK]: apiError(409, 'not brought back') }));
    await p.press(); await p.go();
    expect([p.writes.length, p.error(), p.ticks()[0].disabled]).toEqual([1, 'not brought back', false]);
  });
  test.each([
    ['refused', apiError(502, 'Migadu could not do this now.'), `${BOX} is back, but mail is still not arriving at Migadu for it. Migadu could not do this now.`],
    ['the prompt cancelled', apiError(401, 'Elevation required', { code: 'elevation_required' }), `${BOX} is back, but mail is still not arriving at Migadu for it. Your password was not confirmed.`],
    ['unknown', apiError(502, 'Migadu did not confirm the change.', { unknown: true }), `${BOX} is back, but YisraCase does not know whether mail arrives at Migadu for it. Migadu did not confirm the change.`],
    ['no answer', new Error('Failed to fetch'), `${BOX} is back, but YisraCase does not know whether mail arrives at Migadu for it. YisraCase did not answer. Pressing again is safe.`],
  ])('the provider half fails (%s): it is back, mail is not arriving; Try again sends that half alone', async (_, failure, message) => {
    const p = await boot(retired(false, { ...on, [RECEIVE]: failure }));
    await p.press();
    p.answers[LIST] = rows([row()]);
    await p.go();
    expect([p.title(), p.error(), p.under('Switched on'), p.E('mbr-go').hidden]).toEqual([`${BOX} is back`, message, [BOX], true]);
    expect([badge(p), rbtn(p).textContent]).toEqual(['activenot receiving at Migadu', 'Receive mail again']);
    const again = p.body().querySelector('button');
    p.answers[RECEIVE] = done(true);
    again.click(); again.click(); await p.tick();
    expect([p.writes.map(([k]) => k), p.error(), paras(p), badge(p)]).toEqual([[BACK, RECEIVE, RECEIVE], '', ['Migadu says that it receives mail again.'], 'active']);
  });
  test('it could not be read: said, no tick, and the bring back goes on without it', async () => {
    const p = await boot(retired(null, on));
    await p.press();
    expect([p.ticks(), paras(p), p.E('mbr-go').hidden]).toEqual([[], ['Whether mail arrives at Migadu for this address could not be read just now. You can bring it back all the same, then press Show on its domain under "At the mail provider" to see it.'], false]);
    await p.go();
    expect([p.writes, p.title()]).toEqual([[[BACK, { alias_ids: [] }]], `${BOX} is back`]);
  });
  test('it is not known, for a cause: the cause, and the bring back all the same', async () => {
    const p = await boot(retired(null, { ...on, [ASK]: gone({ provider: at(null, { why: 'No Migadu credential is chosen yet.' }) }) }));
    await p.press();
    expect([p.ticks(), paras(p), p.E('mbr-go').hidden]).toEqual([[], ['Whether mail arrives at Migadu for this address is not known. No Migadu credential is chosen yet. You can bring it back all the same.'], false]);
  });
  test('the ways to Receive mail again are true after a Refresh: the hint and the failed half name Show too', async () => {
    const p = await boot(retired(false, { ...on, [RECEIVE]: apiError(502, 'no') }));
    await p.press();
    expect(p.body().querySelector('.yc-hint').textContent).toBe(`Untick it and the mailbox comes back without new mail. ${AGAIN} does it later.`);
    await p.go();
    expect(paras(p)).toEqual([`${AGAIN} does the same later.`]);
  });
  test('mail arrives, or no provider holds it: nothing about it', async () => {
    for (const provider of [at(true), null]) {
      const p = await boot(retired(true, { ...on, [ASK]: gone({ provider }) }));
      await p.press();
      expect([p.ticks(), p.body().textContent]).toEqual([[], expect.not.stringMatching(/Migadu|arriv.* at/)]);
      await p.go();
      expect(p.writes).toHaveLength(1);
    }
  });
  test('its aliases beside it: their ticks are ids, this one is not', async () => {
    const p = await boot(retired(false, { ...on, [ASK]: gone({ provider: at(false), aliases: [{ id: 13, address: `info@${D}` }] }) }));
    await p.press();
    expect(p.ticks()).toHaveLength(2);
    await p.go();
    expect(p.writes).toEqual([[BACK, { alias_ids: [13] }], [RECEIVE, {}]]);
  });
});
