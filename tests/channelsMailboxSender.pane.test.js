// tests/channelsMailboxSender.pane.test.js
//
/**
 * public/mailboxAdmin.html (Channels), the Mailboxes tab: what a mailbox's row
 * says of its sender, "Link it" and "Edit sender". The real page in jsdom over a
 * stand-in for the shell's apiSend, driven by pressing what is drawn.
 * Mailboxes are shaped as routes/api.mailboxes.js answers a superuser (`sender` is
 * mailboxService.takeSender's), senders as routes/api.emailCredentials.js lists them.
 *
 *   - every state of a mailbox's sender has its own words, and none claims what is not known;
 *   - the tab opens on lists alone: no request that asks for the password;
 *   - the two reads arrive in either order, and either may fail;
 *   - "Link it" sends send_credential_id and nothing else, once;
 *   - "Edit sender" opens the Senders tab's own editor, and nothing opens over another tab.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const pub = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => d.window.close()); });
const settle = (w) => new Promise((r) => w.setTimeout(r, 30));
const fresh = (v) => JSON.parse(JSON.stringify(v));

const SENDERS = '/api/email-credentials';
const SLIST = `GET ${SENDERS}`;
const MLIST = 'GET /api/mailboxes';
const EVIL = '<img src=x onerror="window.pwned=1">';

// ── Shapes ──
const boxOf = (id, address, how, same = how === 'same_address') => ({ id, address, how, same_address: same });
const cred = (id, email, over = {}) => ({
  id, email, from_name: 'N', smtp_host: 'h', smtp_port: 465, smtp_user: 'u', smtp_secure: 1, provider: 'smtp', credential_id: null,
  owner_user: null, bulk_ok: 0, events_driver: null, credential_name: null, kind: 'mailbox', mailboxes: [], ...over,
});
/** GET /:id: every column but smtp_pass; whose it is is not said there. */
const stored = ({ credential_name, kind, mailboxes, held_at, held_reason, ...row }) => ({ ...row, signature_html: null, signature_text: null, driver_config: null }); // eslint-disable-line no-unused-vars
/** takeSender's answer: `s` = the sender it names, own = the candidate's id. */
const says = (state, s = null, own = null) => ({ state, id: s && s.id, email: s && s.email, from_name: s && s.from_name, provider: s && s.provider, candidate_id: own });
const box = (id, address, sender, over = {}) => ({
  id, address, domain: 'firm.test', display_name: null, color: null, imap_host: 'h', imap_port: 993, imap_user: 'u', has_secret: true,
  send_credential_id: sender.state.startsWith('linked') ? sender.id : null, send_credential_email: null, sender,
  alias_of: null, alias_label: null, alias_of_address: null, ingest_enabled: false, ingest_folders: { INBOX: { emit_to_rules: true } }, active: true, grant_count: 0, grant_everyone: false,
  provider_login: null, provider_password: false, access: { can_read: true, can_send: true, can_manage: true, su: true }, ...over,
});
const own = cred(1, 'own@firm.test', { mailboxes: [boxOf(11, 'own@firm.test', 'linked', true)] });
const relay = cred(2, 'relay@firm.test', { mailboxes: [boxOf(12, 'other@firm.test', 'linked')] });
const free = cred(3, 'free@firm.test', { mailboxes: [boxOf(13, 'free@firm.test', 'same_address')] });
const google = cred(4, 'google@firm.test', { provider: 'gmail', credential_id: 9, credential_name: 'Google' });
const pabbly = cred(5, 'pabbly@firm.test', { provider: 'pabbly' });
const news = cred(6, 'news@firm.test', { bulk_ok: 1, kind: 'marketing' });
const held = cred(7, 'held@firm.test', { bulk_ok: 1, kind: 'marketing', held_at: '2026-12-20T10:00:00.000Z', held_reason: 'complaints' });
const gone = cred(8, 'new@firm.test');
const ROWS = [own, relay, free, google, pabbly, news, held];

const refusal = (status, message, body = {}) => Object.assign(new Error(message), { name: 'ApiError', status, body });
const cancelled = () => refusal(401, 'Elevation required — confirm your password to use superuser tools.', { code: 'elevation_required' });

/** S.on['METHOD url'](body): answers instead, or throws. */
async function boot({ boxes = [], senders = ROWS, su = true, on = {} } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', { url: 'https://app.example/pane.html', runScripts: 'dangerously', pretendToBeVisual: true });
  DOMS.push(dom);
  const { window } = dom; const doc = window.document;
  window.firmData = { currentUser: { user: 6, roles: 'su', email: 'fred@firm.test' } };
  const S = { boxes, senders, on };
  const calls = []; const errors = []; const asked = [];
  window.confirm = (q) => { asked.push(q); return true; };
  window.apiSend = async (url, method = 'GET', body = null) => {
    calls.push([method, url, body]);
    if (S.on[`${method} ${url}`]) return S.on[`${method} ${url}`](body);
    if (url === '/api/mailboxes') return fresh({ status: 'success', viewer: { su }, mailboxes: S.boxes });
    if (url === '/api/mail-provider') return { provider: null };
    if (url === '/api/users' || url === '/api/admin/users') return { users: [] };
    if (url === '/api/credentials') return { credentials: [] };
    if (url === '/api/phone-lines/readable') return { viewer: { su }, lines: [], managed_lines: [] };
    if (url === SENDERS) return fresh({ status: 'success', email_credentials: S.senders });
    const one = /^\/api\/email-credentials\/(\d+)$/.exec(url);
    if (one && method === 'GET') return fresh({ status: 'success', email_credential: stored(S.senders.find((r) => r.id === Number(one[1]))) });
    throw new Error(`not modelled: ${method} ${url}`);
  };
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  const page = pub('mailboxAdmin.html').replace(/<!--[\s\S]*?-->/g, '');
  doc.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/.exec(page)[1].replace(/<script[\s\S]*?<\/script>/g, '');
  const inline = [...page.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((x) => x[1]);
  expect(inline).toHaveLength(1);
  for (const src of [pub('js/mailboxColor.js'), pub('js/channelAccess.js'), inline[0]]) { const s = doc.createElement('script'); s.textContent = src; doc.body.appendChild(s); }
  await settle(window);
  const E = (sel) => { const n = doc.querySelector(sel); if (!n) throw new Error(`not there: ${sel}`); return n; };
  const row = (id, sel = '') => `#mb-tbody tr[data-id="${id}"] ${sel}`;
  const text = (n) => n.textContent.replace(/\s+/g, ' ').trim();
  const t = {
    window, doc, E, S, calls, errors, asked, row,
    settle: () => settle(window),
    press: async (sel) => { E(sel).click(); await settle(window); },
    /** The sender line; the wide column and the phone's line under the address say the same. */
    line: (id) => {
      const wide = E(row(id, 'td:nth-child(4)'));
      expect(E(row(id, 'td.name-cell div.sub-phone')).innerHTML).toBe(wide.innerHTML);
      return [...wide.children].filter((n) => !n.classList.contains('sender-acts')).map(text);
    },
    acts: (id) => [...doc.querySelectorAll(row(id, 'td:nth-child(4) button'))].map((b) => b.textContent + (b.disabled ? ' (off)' : '')),
    asks: (from = 0) => calls.slice(from).map(([m, u]) => `${m} ${u}`),
    tab: () => E('#tabs .active').dataset.sec,
    toast: () => (E('#toast').classList.contains('show') ? text(E('#toast')) : ''),
    editor: () => (E('#sd-backdrop').classList.contains('open') ? [text(E('#sd-title')), E('#email-email').value] : null),
    list: () => text(E('#list-error')),
    /** on[key] waits; → what answers it, or fails it. */
    hold: (key) => { const h = { n: 0, all: [] }; S.on[key] = () => { h.n += 1; return new Promise((ok, no) => { h.ok = ok; h.no = no; h.all.push({ ok, no }); }); }; return h; },
  };
  return t;
}
const LINK = '[data-act="link"]';
const EDIT = '[data-act="sender"]';
const FREE = () => box(13, 'free@firm.test', says('unlinked_same_address', free, 3));
const LINKED = () => box(13, 'free@firm.test', says('linked', free));
const PATCH = 'PATCH /api/mailboxes/13';
/** The server after a link: the row answered, both lists as they are now. */
const linksIt = (t) => { t.S.on[PATCH] = () => { t.S.boxes = [LINKED()]; return fresh({ status: 'success', mailbox: LINKED() }); }; };

// ── What the row says ──
const cannot = 'this mailbox cannot send from Comms';
const STATES = {
  'linked, its own address': [says('linked', own), 'Sends as itself', ['Edit sender']],
  'linked, its own address, switched off': [says('linked', own), 'Sends as itself when active', ['Edit sender'], { active: false }],
  'linked, another address': [says('linked_other_address', relay), 'Sends through relay@firm.test', ['Edit sender']],
  'linked, another address, switched off': [says('linked_other_address', relay), 'Sends through relay@firm.test when active', ['Edit sender'], { active: false }],
  'linked elsewhere, a sender of its own exists': [says('linked_other_address', relay, 3), 'Sends through relay@firm.test. The sender with its own address is not linked', ['Link it instead', 'Edit sender']],
  'linked elsewhere, its own is a Google one': [says('linked_other_address', relay, 4), 'Sends through relay@firm.test. The sender with its own address is not linked', ['Link it instead', 'Edit sender']],
  'linked elsewhere, its own is a Pabbly one': [says('linked_other_address', relay, 5), 'Sends through relay@firm.test. A Pabbly sender has its own address: a mailbox cannot send through it', ['Edit sender']],
  'linked elsewhere, its own is a marketing one by now': [says('linked_other_address', relay, 6), 'Sends through relay@firm.test. A marketing sender has its own address: a mailbox cannot send through it', ['Edit sender']],
  'linked elsewhere, its own is not in the list': [says('linked_other_address', relay, 88), 'Sends through relay@firm.test. The sender with its own address is not in the list of senders', ['Edit sender']],
  'not linked, a Pabbly sender has its address': [says('unlinked_same_address', pabbly, 5), 'A Pabbly sender has this address: a mailbox cannot send through it', []],
  'not linked, a marketing sender by now has its address': [says('unlinked_same_address', news, 6), 'A marketing sender has this address: a mailbox cannot send through it', []],
  'the linked sender is gone, its own is a Pabbly one': [says('missing', null, 5), `The sender it was linked to no longer exists: ${cannot}. A Pabbly sender has its own address: a mailbox cannot send through it`, []],
  'not linked, a sender has its address': [says('unlinked_same_address', free, 3), `A sender has this address but is not linked: ${cannot}`, ['Link it']],
  'no sender': [says('none'), 'No ordinary sender has this address: this mailbox cannot send', []],
  'the linked sender is gone': [says('missing'), `The sender it was linked to no longer exists: ${cannot}`, []],
  'the linked sender is gone, one of its own exists': [says('missing', null, 3), `The sender it was linked to no longer exists: ${cannot}. The sender with its own address is not linked`, ['Link it']],
  'Google, its own address': [says('linked', google), 'Sends as itself', ['Edit sender']],
  'Google, another address': [says('linked_other_address', google), `Linked to google@firm.test, a Google sender for another address: ${cannot}`, ['Edit sender']],
  'Pabbly': [says('linked', pabbly), `Linked to pabbly@firm.test, a Pabbly sender: ${cannot}`, ['Edit sender']],
  'a marketing sender': [says('linked', news), `Linked to news@firm.test, a marketing sender: ${cannot}`, ['Edit sender']],
  'a marketing sender, held': [says('linked_other_address', held), `Linked to held@firm.test, a marketing sender (held): ${cannot}`, ['Edit sender']],
  'a sender the list does not have': [says('linked', gone), 'Linked to new@firm.test, which is not in the list of senders', ['Edit sender']],
  'a state this page does not know': [says('paused', own), 'What it sends through is not known', []],
};

describe('what the row says', () => {
  test.each(Object.entries(STATES))('%s', async (_n, [sender, words, acts, over]) => {
    const t = await boot({ boxes: [box(20, 'x@firm.test', sender, over)] });
    expect([t.line(20), t.acts(20), t.errors]).toEqual([[words], acts, []]);
  });

  test('opening the tab reads lists alone, none of which asks for the password', async () => {
    const t = await boot({ boxes: Object.values(STATES).map(([s], i) => box(20 + i, `x${i}@firm.test`, s)) });
    expect(t.asks().sort()).toEqual([SLIST, 'GET /api/mail-provider', MLIST, 'GET /api/users'].sort());
    expect(t.doc.querySelectorAll('#mb-tbody tr[data-id]')).toHaveLength(Object.keys(STATES).length);
  });

  test('several senders have its address: none is guessed, the editor is named', async () => {
    const two = [free, cred(30, 'Free@firm.test', { mailboxes: [boxOf(13, 'free@firm.test', 'same_address')] })];
    const t = await boot({ boxes: [FREE()], senders: two });
    expect([t.line(13), t.acts(13)]).toEqual([[`Several senders have this address and none is linked: ${cannot}. Press Edit to choose one`], []]);
    const elsewhere = await boot({ boxes: [box(13, 'free@firm.test', says('linked_other_address', relay, 3))], senders: [relay, ...two] });
    expect([elsewhere.line(13), elsewhere.acts(13)]).toEqual([['Sends through relay@firm.test. Several senders have its own address: press Edit to choose one'], ['Edit sender']]);
    // a marketing one is no candidate, and another mailbox's senders are not this one's
    const one = await boot({ boxes: [FREE()], senders: [free, { ...two[1], bulk_ok: 1 }, { ...two[1], id: 31, mailboxes: [boxOf(99, 'free@firm.test', 'same_address')] }] });
    expect(one.acts(13)).toEqual(['Link it']);
    // the sender it is linked to lists it too, without having its address: that is not a second one
    const list = [{ ...relay, mailboxes: [boxOf(13, 'free@firm.test', 'linked')] }, free];
    const linked = await boot({ boxes: [box(13, 'free@firm.test', says('linked_other_address', relay, 3))], senders: list });
    expect([linked.line(13), linked.acts(13)]).toEqual([['Sends through relay@firm.test. The sender with its own address is not linked'], ['Link it instead', 'Edit sender']]);
  });

  test('a manager who is no superuser reads the state and is offered nothing; a row that does not say has "—"', async () => {
    const t = await boot({ su: false, boxes: [FREE(), box(11, 'own@firm.test', says('linked', own)), { ...FREE(), id: 14, sender: undefined }] });
    expect([t.line(13), t.acts(13), t.line(11), t.acts(11)]).toEqual([[`A sender has this address but is not linked: ${cannot}`], [], ['Linked to own@firm.test'], []]);
    expect([t.E(t.row(14, 'td:nth-child(4)')).textContent, t.doc.querySelector(t.row(14, 'div.sub-phone'))]).toEqual(['—', null]);
    expect(t.asks()).not.toContain(SLIST);
  });

  test('whatever the server says is text', async () => {
    const evil = (over) => ({ ...own, email: EVIL, ...over });
    const t = await boot({
      senders: [evil(), free],
      boxes: [box(1, EVIL, says('linked_other_address', evil(), 3)), box(2, 'b', says('linked', evil({ provider: EVIL })))],
      on: { 'PATCH /api/mailboxes/1': () => { throw refusal(400, EVIL); }, [`GET ${SENDERS}/1`]: () => { throw refusal(500, EVIL); } },
    });
    await t.press(t.row(1, LINK));
    expect(t.line(1)).toEqual([`Sends through ${EVIL}. The sender with its own address is not linked`, `Couldn't link it: ${EVIL}`]);
    await t.press(t.row(2, EDIT));
    expect(t.line(2)).toEqual([`Linked to ${EVIL}, a ${EVIL} sender: ${cannot}`, `Couldn't open the sender: ${EVIL}`]);
    expect(t.E(t.row(1, LINK)).getAttribute('aria-label')).toBe(`Link it instead: ${EVIL}`);
    t.S.on['PATCH /api/mailboxes/1'] = () => fresh({ mailbox: box(1, EVIL, says('linked', free)) });
    await t.press(t.row(1, LINK));
    expect(t.toast()).toBe(`Now sends as itself; it was sending through ${EVIL}`);
    expect([t.doc.querySelector('img'), t.window.pwned]).toEqual([null, undefined]);
  });
});

// ── Two reads ──
describe('the two reads', () => {
  const BOXES = () => [box(11, 'own@firm.test', says('linked', own)), box(21, 'n@firm.test', says('linked', news)), FREE()];
  const FULL = [['Sends as itself'], [`Linked to news@firm.test, a marketing sender: ${cannot}`], [`A sender has this address but is not linked: ${cannot}`]];
  const LINKS = [['Linked to own@firm.test'], ['Linked to news@firm.test'], FULL[2]];
  const lines = (t) => [11, 21, 13].map(t.line);

  test('the mailboxes first: the link alone is claimed until the senders are there', async () => {
    let answer;
    const t = await boot({ boxes: BOXES(), on: { [SLIST]: () => new Promise((r) => { answer = r; }) } });
    expect([lines(t), t.acts(13)]).toEqual([LINKS, ['Link it']]);
    answer({ email_credentials: ROWS }); await t.settle();
    expect(lines(t)).toEqual(FULL);
  });

  test('the senders first (their own tab, opened before the mailboxes are there): nothing is said of mailboxes until they are', async () => {
    let answer;
    const t = await boot({ on: { [MLIST]: () => new Promise((r) => { answer = r; }) } });
    await t.press('#tab-senders');
    expect([t.asks().includes(SLIST), t.E('#mb-tbody').textContent.trim()]).toEqual([true, 'Loading…']);
    answer({ viewer: { su: true }, mailboxes: BOXES() }); await t.settle();
    expect(lines(t)).toEqual(FULL);
  });

  test('the senders fail: said, never "Sends as itself"; Refresh reads both again', async () => {
    const t = await boot({ boxes: BOXES(), on: { [SLIST]: () => { throw refusal(500, 'down'); } } });
    const unknown = '. The senders could not be read, so whether it can send is not known';
    expect([lines(t), t.acts(13)]).toEqual([[[LINKS[0][0] + unknown], [LINKS[1][0] + unknown], FULL[2]], ['Link it']]);
    delete t.S.on[SLIST];
    await t.press('#refresh-btn');
    expect(lines(t)).toEqual(FULL);
    // and what was known is not kept over a later failure
    t.S.on[SLIST] = () => { throw refusal(500, 'down'); };
    await t.press('#refresh-btn');
    expect(t.line(11)).toEqual([LINKS[0][0] + unknown]);
    expect(t.errors).toEqual([]);
  });

  test('a link that would be replaced: nothing is offered until the senders are read, nor when they could not be', async () => {
    let answer;
    const boxes = [box(12, 'free@firm.test', says('linked_other_address', relay, 3)), box(14, 'free@firm.test', says('missing', null, 3)), box(15, 'p@firm.test', says('unlinked_same_address', pabbly, 5))];
    const t = await boot({ boxes, on: { [SLIST]: () => new Promise((ok, no) => { answer = { ok, no }; }) } });
    const gone1 = `The sender it was linked to no longer exists: ${cannot}`;
    const pab = 'A Pabbly sender has this address: a mailbox cannot send through it';
    const seen = () => [12, 14, 15].map((id) => [...t.line(id), ...t.acts(id)]);
    expect(seen()).toEqual([['Linked to relay@firm.test', 'Edit sender'], [gone1], [pab]]);
    answer.no(refusal(500, 'down')); await t.settle();
    expect(seen()).toEqual([['Linked to relay@firm.test. The senders could not be read, so whether it can send is not known', 'Edit sender'], [`${gone1}. The senders could not be read`], [pab]]);
    delete t.S.on[SLIST];
    await t.press('#refresh-btn');
    expect([t.acts(12), t.acts(14), t.acts(15)]).toEqual([['Link it instead', 'Edit sender'], ['Link it'], []]);
  });

  test('the mailboxes fail: no row, whichever way the senders go; and a senders\' answer brings none back', async () => {
    const t = await boot({ boxes: BOXES() });
    t.S.on[MLIST] = () => { throw refusal(500, 'down'); };
    await t.press('#refresh-btn');
    await t.press('#tab-senders');
    expect([t.E('#mb-tbody').textContent.trim(), t.list()]).toEqual(['—', "Couldn't load mailboxes: down"]);
  });

  test.each([['answers', (h) => h.ok({ viewer: { su: true }, mailboxes: [box(11, 'own@firm.test', says('none'))] })], ['fails', (h) => h.no(refusal(500, 'late'))]])('an older read of the mailboxes that %s last changes nothing', async (_n, late) => {
    const t = await boot({ boxes: BOXES() });
    const h = t.hold(MLIST);
    await t.press('#refresh-btn'); await t.press('#refresh-btn');
    expect(h.n).toBe(2);
    h.all[1].ok({ viewer: { su: true }, mailboxes: BOXES() }); await t.settle();
    late(h.all[0]); await t.settle();
    expect([lines(t), t.list()]).toEqual([FULL, '']);
  });

  test.each([['answers', (h) => h.ok({ email_credentials: [{ ...own, bulk_ok: 1 }] })], ['fails', (h) => h.no(refusal(500, 'late'))]])('an older read of the senders that %s last changes nothing', async (_n, late) => {
    const t = await boot({ boxes: BOXES() });
    const h = t.hold(SLIST);
    await t.press('#refresh-btn'); await t.press('#refresh-btn');
    expect(h.n).toBe(2);
    h.all[1].ok({ email_credentials: ROWS }); await t.settle();
    late(h.all[0]); await t.settle();
    expect(lines(t)).toEqual(FULL);
  });

  test('a quiet read overtaking the first one: the mail provider is still asked, once', async () => {
    const waits = [];
    const t = await boot({ on: { [MLIST]: () => new Promise((r) => { waits.push(r); }) } });
    t.window.ycBecameVisible(); await t.settle();
    waits[1]({ viewer: { su: true }, mailboxes: BOXES() }); await t.settle();
    waits[0]({ viewer: { su: true }, mailboxes: [] }); await t.settle();
    expect([t.asks().filter((a) => a === 'GET /api/mail-provider').length, t.line(11)]).toEqual([1, ['Sends as itself']]);
  });

  test('the page shown again reads the senders with the mailboxes', async () => {
    const t = await boot({ boxes: BOXES() });
    t.S.senders = ROWS.map((r) => (r.id === 1 ? { ...r, bulk_ok: 1 } : r));
    t.window.ycBecameVisible(); await t.settle();
    expect(t.line(11)).toEqual([`Linked to own@firm.test, a marketing sender: ${cannot}`]);
  });
});

// ── Link it ──
describe('Link it', () => {
  test('one press: that one key, the row says so, both lists are read again', async () => {
    const t = await boot({ boxes: [FREE()] });
    linksIt(t);
    const from = t.calls.length;
    await t.press(t.row(13, LINK));
    expect(t.calls[from]).toEqual(['PATCH', '/api/mailboxes/13', { send_credential_id: 3 }]);
    expect(t.asks(from + 1).sort()).toEqual([SLIST, MLIST]);
    expect([t.line(13), t.acts(13), t.toast(), t.asked, t.errors]).toEqual([['Sends as itself'], ['Edit sender'], 'Sender linked', [], []]);
  });

  test('the row is drawn from the answer itself, before anything is read again', async () => {
    const t = await boot({ boxes: [FREE(), box(11, 'own@firm.test', says('linked', own))] });
    linksIt(t);
    t.hold(MLIST); t.hold(SLIST);
    await t.press(t.row(13, LINK));
    expect([t.line(13), t.acts(13), t.line(11)]).toEqual([['Sends as itself'], ['Edit sender'], ['Sends as itself']]);
  });

  test('what the Senders tab knows is what was read after the link', async () => {
    const t = await boot({ boxes: [FREE()] });
    linksIt(t);
    t.S.senders = [{ ...free, mailboxes: [boxOf(13, 'free@firm.test', 'linked', true)] }];
    await t.press(t.row(13, LINK));
    expect(t.window.eval('state.senders.rows.map((r) => r.mailboxes[0].how)')).toEqual(['linked']);
    expect(t.E('#sender-list').textContent).not.toContain('is not linked to this sender');
  });

  test('a cancelled password prompt: the row as it was, and it can be pressed again', async () => {
    const t = await boot({ boxes: [FREE()] });
    const before = t.E('#mb-tbody').innerHTML;
    t.S.on[PATCH] = () => { throw cancelled(); };
    const from = t.calls.length;
    await t.press(t.row(13, LINK));
    expect([t.E('#mb-tbody').innerHTML === before, t.asks(from), t.toast(), t.list(), t.tab()]).toEqual([true, [PATCH], '', '', 'mailboxes']);
    linksIt(t);
    await t.press(t.row(13, LINK));
    expect(t.line(13)).toEqual(['Sends as itself']);
  });

  test('pressed twice, and drawn again meanwhile: one request, the button off until it is answered', async () => {
    const t = await boot({ boxes: [FREE()] });
    const h = t.hold(PATCH);
    await t.press(t.row(13, LINK));
    expect(t.acts(13)).toEqual(['Link it (off)']);
    await t.press(t.row(13, LINK));
    t.window.eval('renderList()');
    expect(t.acts(13)).toEqual(['Link it (off)']);
    t.window.eval('linkSender(state.rows[0])'); // past the button
    expect(h.n).toBe(1);
    h.no(cancelled()); await t.settle();
    expect(t.acts(13)).toEqual(['Link it']);
  });

  test('refused: the server\'s sentence on the row, the button still there; it goes with the next good press, or a Refresh', async () => {
    const t = await boot({ boxes: [FREE()] });
    const refuse = () => { throw refusal(400, 'send_credential_id 3 is not an email_credentials row'); };
    t.S.on[PATCH] = refuse;
    const from = t.calls.length;
    await t.press(t.row(13, LINK));
    const said = [`A sender has this address but is not linked: ${cannot}`, "Couldn't link it: send_credential_id 3 is not an email_credentials row"];
    expect([t.line(13), t.acts(13), t.toast(), t.asks(from)]).toEqual([said, ['Link it'], '', [PATCH]]);
    t.window.ycBecameVisible(); await t.settle();
    expect(t.line(13)).toEqual(said); // a quiet read does not take it away unread
    await t.press('#refresh-btn');
    expect(t.line(13)).toEqual([said[0]]);
    await t.press(t.row(13, LINK));
    linksIt(t);
    await t.press(t.row(13, LINK));
    expect(t.line(13)).toEqual(['Sends as itself']);
  });
});

describe('Link it instead: the message names what was replaced', () => {
  const answer = (over) => box(13, 'free@firm.test', says('linked', free), over);
  test.each([
    ['one it sent through', relay, {}, answer(), 'Now sends as itself; it was sending through relay@firm.test'],
    ['one it could not send through', google, {}, answer(), 'Now sends as itself; it was linked to google@firm.test'],
    ['one, the mailbox switched off', relay, { active: false }, answer({ active: false }), 'Now sends as itself when active; it was sending through relay@firm.test'],
    ['one, but the answer is not "as itself"', relay, {}, box(13, 'free@firm.test', says('linked_other_address', free)), 'Sender linked'],
  ])('%s', async (_n, from, over, mailbox, words) => {
    const t = await boot({ boxes: [box(13, 'free@firm.test', says('linked_other_address', from, 3), over)], on: { [PATCH]: () => fresh({ mailbox }) } });
    const at = t.calls.length;
    await t.press(t.row(13, LINK));
    expect([t.toast(), t.calls[at], t.asked]).toEqual([words, ['PATCH', '/api/mailboxes/13', { send_credential_id: 3 }], []]);
  });
});

// ── A failure said on the row ──
describe('what a failed press said goes when it no longer fits', () => {
  const failed = async () => {
    const t = await boot({ boxes: [FREE()], on: { [PATCH]: () => { throw refusal(500, 'no'); } } });
    await t.press(t.row(13, LINK));
    expect(t.line(13)).toHaveLength(2);
    return t;
  };
  test('the mailbox was saved in its editor, linked or not', async () => {
    const t = await failed();
    t.S.on[PATCH] = () => fresh({ mailbox: FREE() });
    await t.press(t.row(13, '[data-act="edit"]'));
    t.E('#mb-display').value = 'Named'; await t.press('#mb-save');
    expect([t.calls.filter(([m]) => m === 'PATCH')[1][2], t.line(13)]).toEqual([{ display_name: 'Named' }, [`A sender has this address but is not linked: ${cannot}`]]);
  });
  test('a read finds its sender changed; and it does not come back', async () => {
    const t = await failed();
    t.S.boxes = [LINKED()];
    t.window.ycBecameVisible(); await t.settle();
    expect(t.line(13)).toEqual(['Sends as itself']);
    t.S.boxes = [FREE()];
    t.window.ycBecameVisible(); await t.settle();
    expect(t.line(13)).toHaveLength(1);
  });
});

// ── The mailbox editor, while the senders are read ──
describe('the mailbox editor', () => {
  const OPEN = '[data-act="edit"]';
  const shown = (t) => (t.E('#mb-backdrop').classList.contains('open') ? t.E('#mb-title').textContent : null);
  const two = () => [FREE(), box(11, 'own@firm.test', says('linked', own))];

  test('after coming back to the page it opens at once, the senders still being read', async () => {
    const t = await boot({ boxes: two() });
    const h = t.hold(SLIST);
    t.window.ycBecameVisible(); await t.settle();
    expect(h.n).toBe(1);
    t.E(t.row(13, OPEN)).click();
    expect(shown(t)).toBe('Edit free@firm.test');
    t.E('#mb-display').value = 'Typed';
    t.E(t.row(13, OPEN)).click(); t.E(t.row(11, OPEN)).click();
    h.ok({ email_credentials: ROWS }); await t.settle();
    expect([shown(t), t.E('#mb-display').value]).toEqual(['Edit free@firm.test', 'Typed']);
  });

  test('nothing known yet, pressed twice: it opens once, and what is typed stays', async () => {
    const t = await boot({ boxes: two(), on: { [SLIST]: () => { throw refusal(500, 'down'); } } });
    const h = t.hold(SLIST);
    await t.press(t.row(13, OPEN)); await t.press(t.row(13, OPEN)); await t.press(t.row(11, OPEN));
    expect([h.n, shown(t)]).toEqual([1, null]);
    h.ok({ email_credentials: ROWS }); await t.settle();
    expect([shown(t), [...t.E('#mb-cred').options].map((o) => o.value)]).toEqual(['Edit free@firm.test', ['', '1', '2', '3', '4', '5']]);
    t.E('#mb-display').value = 'Typed'; await t.settle();
    t.E(t.row(11, OPEN)).click(); await t.settle();
    expect([shown(t), t.E('#mb-display').value]).toEqual(['Edit free@firm.test', 'Typed']);
    await t.press('#mb-cancel'); await t.press(t.row(11, OPEN)); // and it can be opened again
    expect(shown(t)).toBe('Edit own@firm.test');
  });

  test.each([
    ['another tab', (t) => t.press('#tab-phones')],
    ['a dialog', async (t) => { t.E('#mpa-backdrop').classList.add('open'); }],
  ])('left for %s meanwhile: it does not open over it', async (_n, leave) => {
    const t = await boot({ boxes: two(), on: { [SLIST]: () => { throw refusal(500, 'down'); } } });
    const h = t.hold(SLIST);
    await t.press(t.row(13, OPEN));
    await leave(t);
    h.ok({ email_credentials: ROWS }); await t.settle();
    expect(shown(t)).toBe(null);
  });

  test('the mailbox was read again meanwhile: the editor has it as it is now', async () => {
    const t = await boot({ boxes: two(), on: { [SLIST]: () => { throw refusal(500, 'down'); } } });
    const h = t.hold(SLIST);
    await t.press(t.row(13, OPEN));
    t.S.boxes = [{ ...FREE(), display_name: 'Renamed' }];
    await t.press('#refresh-btn');
    h.all.forEach((x) => x.ok({ email_credentials: ROWS })); await t.settle();
    expect(t.E('#mb-display').value).toBe('Renamed');
  });

  test('a senders\' read that failed on coming back: the editor asks again', async () => {
    const t = await boot({ boxes: two() });
    t.S.on[SLIST] = () => { throw refusal(500, 'down'); };
    t.window.ycBecameVisible(); await t.settle();
    delete t.S.on[SLIST];
    const from = t.calls.length;
    await t.press(t.row(13, OPEN));
    expect([t.asks(from).includes(SLIST), shown(t)]).toEqual([true, 'Edit free@firm.test']);
  });
});

// ── Edit sender ──
describe('Edit sender', () => {
  const start = (over) => boot({ boxes: [box(11, 'own@firm.test', says('linked', own)), box(12, 'other@firm.test', says('linked_other_address', relay)), FREE()], ...over });
  const GET = `GET ${SENDERS}/2`;

  test('opens the Senders tab\'s editor on that sender; leaving it leaves the Senders list', async () => {
    const t = await start();
    const from = t.calls.length;
    await t.press(t.row(12, EDIT));
    expect([t.tab(), t.E('#sec-senders').hidden, t.editor()]).toEqual(['senders', false, ['Edit sender #2', 'relay@firm.test']]);
    expect(t.asks(from).filter((a) => a.startsWith(`GET ${SENDERS}/`))).toEqual([GET]);
    await t.press('#email-cancel');
    expect([t.editor(), t.tab(), t.doc.querySelectorAll('#sender-list tr[data-id]').length, t.errors]).toEqual([null, 'senders', ROWS.length, []]);
  });

  test('a cancelled password prompt: the Mailboxes tab, as it was', async () => {
    const t = await start({ on: { [GET]: () => { throw cancelled(); } } });
    const before = t.E('#mb-tbody').innerHTML;
    await t.press(t.row(12, EDIT));
    expect([t.tab(), t.editor(), t.E('#mb-tbody').innerHTML === before, t.toast(), t.E('#sender-error').textContent]).toEqual(['mailboxes', null, true, '', '']);
    delete t.S.on[GET];
    await t.press(t.row(12, EDIT));
    expect(t.editor()).toEqual(['Edit sender #2', 'relay@firm.test']);
  });

  test('pressed twice, or on two rows: one is read, one is opened', async () => {
    const t = await start();
    const h = t.hold(GET);
    const from = t.calls.length;
    await t.press(t.row(12, EDIT)); await t.press(t.row(12, EDIT)); await t.press(t.row(11, EDIT));
    expect([h.n, t.asks(from), t.tab()]).toEqual([1, [GET], 'mailboxes']);
    h.ok({ email_credential: stored(relay) }); await t.settle();
    expect(t.editor()).toEqual(['Edit sender #2', 'relay@firm.test']);
  });

  test.each([
    ['another tab', '#tab-phones', 'phones'],
    ['the Senders tab', '#tab-senders', 'senders'],
    ['a mailbox opened to edit', '#mb-tbody tr[data-id="11"] [data-act="edit"]', 'mailboxes'],
  ])('answered after the user moved on to %s: nothing opens over it', async (_n, sel, tab) => {
    const t = await start();
    const h = t.hold(GET);
    await t.press(t.row(12, EDIT));
    await t.press(sel);
    h.ok({ email_credential: stored(relay) }); await t.settle();
    expect([t.editor(), t.tab()]).toEqual([null, tab]);
    expect(t.E('#mb-backdrop').classList.contains('open')).toBe(tab === 'mailboxes');
  });

  test('it could not be read: said on that row, the tab stays; the next good press takes it away', async () => {
    const t = await start({ on: { [GET]: () => { throw refusal(404, 'Email credential not found'); } } });
    await t.press(t.row(12, EDIT));
    expect([t.line(12), t.line(11), t.tab(), t.editor()]).toEqual([['Sends through relay@firm.test', "Couldn't open the sender: Email credential not found"], ['Sends as itself'], 'mailboxes', null]);
    delete t.S.on[GET];
    await t.press(t.row(12, EDIT)); await t.press('#email-cancel'); await t.press('#tab-mailboxes');
    expect(t.line(12)).toEqual(['Sends through relay@firm.test']);
  });

  test('a Google sender whose credential is not in the list keeps its name, opened from here too', async () => {
    const t = await start({ boxes: [box(15, 'google@firm.test', says('linked', google))] });
    await t.press(t.row(15, EDIT));
    expect(t.E('#email-credential-id').options[0].textContent).toBe('Google (#9) — not in the list');
  });
});
