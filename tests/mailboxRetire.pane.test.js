// tests/mailboxRetire.pane.test.js
//
/**
 * Retire and Bring back on Admin → Channels (public/mailboxAdmin.html): the button of
 * a row, the dialog filled from the read, the press, and what was switched. Booted in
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
