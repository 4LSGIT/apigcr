// tests/sendingFormSinks.pane.test.js
//
/**
 * What the sending forms, the video picker and the campaign page's dialogs draw when a
 * stored name, email, title or address holds markup (SIG3), and that an ordinary one looks
 * and is sent as before. tests/sendingFormSinks.sweep.test.js holds the source to the rule.
 *
 * Each page's whole inline script runs in jsdom with the real js/videoInsert.js. Quill comes
 * from a CDN and is not in node_modules: the stand-in's paste writes to a node in the page,
 * as 1.3.7 does (the version these forms load). SweetAlert's stand-in renders title and html
 * as markup, as it does. That the payloads ran before, and do not now, was proved in
 * Chromium with the real libraries (2026-12-27).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => d.window.close()); });

const RUN = 'window.pwned=1';
const TAG = `<img src=x onerror="${RUN}">`;
const ATTR = `x" autofocus onfocus="${RUN}" y="@a.test`;
const FORMS = ['sendingform.html', 'sendingform-bk.html'];

function boot(file, { api = {}, firmData = {}, expose = '' } = {}) {
  const html = read(file);
  const dom = new JSDOM(html, { url: `https://app.example/${file}?case_id=C1`, runScripts: 'outside-only' });
  DOMS.push(dom);
  const w = dom.window, d = w.document;
  ['error', 'warn'].forEach((m) => jest.spyOn(w.console, m).mockImplementation(() => {}));
  const t = { w, d, sent: [], dialogs: [], pasted: [], popup: null };
  let close = null;
  const Swal = {
    mixin: () => ({ fire: (o) => Swal.fire(o) }),
    fire(o, text) {
      if (close) close();
      const opts = typeof o === 'string' ? { title: o, html: text } : o;
      const p = d.createElement('div');
      p.innerHTML = `<h2>${opts.title || ''}</h2><div class="html">${opts.html || ''}</div>`;
      d.body.appendChild(p);
      t.popup = p; t.dialogs.push(p);
      return new Promise((resolve) => {
        close = () => { close = null; resolve({ isConfirmed: true, value: 'v' }); };
        if (opts.didOpen) opts.didOpen(p);
        if (!p.querySelector('.yvi-row, .yvi-variant-btn')) close();   // only the picker waits for a click
      });
    },
    getPopup: () => t.popup, showLoading() {}, close: () => close && close(), showValidationMessage() {},
  };
  const Quill = function () {
    const root = d.createElement('div');
    d.body.appendChild(root);
    return { root, on() {}, getSelection: () => null, getLength: () => 0, getText: () => '', clipboard: { dangerouslyPasteHTML: (_i, h) => { t.pasted.push(h); root.innerHTML = h; } } };
  };
  Quill.import = () => class { static create() { return d.createElement('img'); } };
  Quill.register = () => {};
  const P = {
    firmData: { publicUrl: 'https://4lsg.com', phoneLines: [{ phone_number: '2485550000', display_name: 'Main', mms_capable: 1 }], emailFrom: [{ email: 'ops@firm.test', from_name: 'Ops' }], currentUser: { default_email: 'ops@firm.test' }, settings: { payment_options_text: 'Pay here:\n  - Card: https://pay.firm.test/x\n\nThank you' }, ...firmData },
    apiSend: async (url, method, body) => {
      if (/^\/internal\//.test(url)) t.sent.push({ url, body });
      const hit = Object.keys(api).find((k) => url.startsWith(k));
      const r = hit ? api[hit] : {};
      if (r instanceof Error) throw r;
      return r;
    },
    Swal,
  };
  Object.defineProperty(w, 'parent', { configurable: true, value: P });
  Object.assign(w, { Swal, Quill, populateCaseTypeFilter() {} });
  w.eval(read('js/videoInsert.js'));
  w.eval(read('js/optoutAck.js'));
  w.eval(read('js/paymentOptions.js'));
  w.eval(`${html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1]}\n;${expose}`);
  t.$ = (id) => d.getElementById(id);
  t.flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
  return t;
}
/** Nothing in it can run, and no element is there that the page did not write. */
function inert(root, tags) {
  const els = [...root.querySelectorAll('*')];
  expect(els.flatMap((e) => e.getAttributeNames()).filter((n) => /^on/i.test(n) || n === 'srcdoc' || n === 'autofocus')).toEqual([]);
  expect(els.map((e) => e.localName).filter((n) => !tags.includes(n))).toEqual([]);
}
const person = (o) => ({ relate_type: 'Primary', contact_id: 11, contact_fname: 'Pat', contact_name: 'Pat Roe', contact_phone: '2485551111', contact_email: 'p@a.test', ...o });
const forms = (clients, api = {}, o = {}) => ({ api: { '/api/cases/': { case: { case_id: 'C1' }, clients }, ...api }, ...o });

describe.each(FORMS)('%s', (file) => {
  test('a name, email or phone that holds markup is drawn as text, for both contacts', async () => {
    const bad = { contact_name: TAG, contact_email: ATTR, contact_phone: ATTR };
    const t = boot(file, forms([person(bad), person({ ...bad, relate_type: 'Secondary', contact_id: 22 })]));
    await t.flush();
    inert(t.$('contactCards'), ['div', 'h4', 'span', 'input']);
    expect([...t.d.querySelectorAll('.sf-name')].map((n) => n.textContent)).toEqual([TAG, TAG]);
    expect(['pcEmail', 'scEmail', 'pcPhone', 'scPhone'].map((id) => t.$(id).value)).toEqual([ATTR, ATTR, ATTR, ATTR]);
  });

  test('ordinary names and addresses look, and are sent, as they are stored', async () => {
    const t = boot(file, forms([
      person({ contact_name: "Seán O'Brien", contact_fname: 'Seán', contact_email: "sean.o'brien@a.test" }),
      person({ contact_name: 'Smith & Sons "José"', relate_type: 'Secondary', contact_id: 22, contact_email: 'a&b@a.test', contact_phone: '5551' }),
    ], {}, { expose: 'window.__send = send;' }));
    await t.flush();
    expect([...t.d.querySelectorAll('.sf-name')].map((n) => n.textContent)).toEqual(["Seán O'Brien", 'Smith & Sons "José"']);
    expect(['pcEmail', 'scEmail', 'pcPhone', 'scPhone'].map((id) => t.$(id).value)).toEqual(["sean.o'brien@a.test", 'a&b@a.test', '(248) 555-1111', '5551']);
    t.$('sendToSecondary').checked = true;
    t.$('chkPaymentOptions').checked = true;
    await t.w.__send();
    expect(t.sent.map((s) => s.body.to).filter((x) => x.includes('@'))).toEqual(["sean.o'brien@a.test", 'a&b@a.test']);
    expect(t.popup.textContent).toContain('Payment Options Email → Smith & Sons "José"');
    expect(t.popup.querySelectorAll('br').length).toBeGreaterThan(0);
  });

  test('a contact with none of them gets empty boxes', async () => {
    const t = boot(file, forms([person({ contact_name: null, contact_email: null, contact_phone: null })]));
    await t.flush();
    expect([t.d.querySelector('.sf-name').textContent, t.$('pcEmail').value, t.$('pcPhone').value]).toEqual(['', '', '']);
  });

  test('the result dialogs show the names and the errors as text', async () => {
    const send = { expose: 'window.__send = send;' };
    const ok = boot(file, forms([person({ contact_name: TAG })], {}, send));
    await ok.flush();
    ok.$('chkPaymentOptions').checked = true;
    await ok.w.__send();
    inert(ok.popup, ['h2', 'div', 'br']);
    expect(ok.popup.textContent).toContain(`Payment Options Email → ${TAG}`);
    const no = boot(file, forms([person({ contact_name: TAG })], { '/internal/email': new Error(`refused ${TAG}`) }, send));
    await no.flush();
    no.$('chkPaymentOptions').checked = true;
    await no.w.__send();
    inert(no.popup, ['h2', 'div', 'br']);
    expect(no.popup.textContent).toContain(`SMS → ${TAG}`);
    expect(no.popup.textContent).toContain(`payment_options: refused ${TAG}`);
  });

  test('a case that does not load says why, as text', async () => {
    const t = boot(file, { api: { '/api/cases/': new Error(TAG) } });
    await t.flush();
    inert(t.$('sendingForm'), ['p']);
    expect(t.$('sendingForm').textContent).toBe(`Failed to load: ${TAG}`);
  });

  test('a video whose title and addresses hold markup: the list, the choice and the paste', async () => {
    const title = `T" onerror="${RUN}" x="${TAG}`;
    const t = boot(file, forms([person()], { '/api/videos': { videos: [{ id: 1, slug: 's', title, gcs_poster_url: 'https://a.test/p.png?a=1&b="2', is_published: 1 }] } }, { expose: 'window.__video = otherInsertVideoEmail;' }));
    await t.flush();
    const done = t.w.__video();
    await t.flush();
    inert(t.popup, ['h2', 'div', 'input', 'img']);
    expect(t.popup.querySelector('img').getAttribute('src')).toBe('https://a.test/p.png?a=1&b="2');
    t.popup.querySelector('.yvi-row').click();
    await t.flush();
    inert(t.popup, ['h2', 'div', 'strong', 'button']);
    expect(t.popup.querySelector('strong').textContent).toBe(title);
    t.popup.querySelector('[data-key="email-poster"]').click();
    await done;
    const box = t.d.createElement('div');
    expect(t.pasted).toHaveLength(1);
    box.innerHTML = t.pasted[0];
    inert(box, ['a', 'img']);
    expect(box.querySelector('img').getAttribute('alt')).toBe(title);
    expect(box.querySelector('a').getAttribute('href')).toMatch(/^https:\/\/4lsg\.com\/v\/s\?ct=/);
  });
});

// A first name can come from outside a staff login, and it opens the mail.
const NAMES = [['markup', '<a href=//evil.co>Go'], ['a comment', '<!--'], ['quotes', `x" y='z'`], ['an apostrophe', "O'Brien"], ['an ampersand', 'AT&T'], ['an entity as typed', 'A&amp;B'], ['an accent', 'José']];
describe.each([
  ['sendingform-bk.html', 'chkIrsIdme', (n) => `Hi ${n},`, 'p:3,a:1,img:1'],
  ['sendingform-bk.html', 'chkFeedback', (n) => `Hi ${n}!`, 'p:4,a:1'],
  ['sendingform.html', 'chkFeedback', (n) => `Hi ${n}!`, 'p:4,a:1'],
])('%s, what %s mails', (file, id, greeting, shape) => {
  test.each(NAMES)('a first name with %s reads as it is stored, and changes nothing else', async (_, fname) => {
    const t = boot(file, forms([person({ contact_fname: fname })], { '/api/contacts/': { token: 'tok' } }, { expose: 'window.__send = send;' }));
    await t.flush();
    t.$(id).checked = true;
    await t.w.__send();
    const mail = t.sent.filter((s) => s.url === '/internal/email/send').map((s) => s.body);
    expect(mail).toHaveLength(1);
    const box = new t.w.DOMParser().parseFromString(mail[0].html, 'text/html').body;
    expect(box.querySelector('p').textContent).toBe(greeting(fname));
    const count = {};
    box.querySelectorAll('*').forEach((e) => { count[e.localName] = (count[e.localName] || 0) + 1; });
    expect(Object.entries(count).map((c) => c.join(':')).join()).toBe(shape);
    expect(mail[0].text.startsWith(greeting(fname))).toBe(true);
    if (id === 'chkIrsIdme') {
      expect(mail[0].html).toContain('?ct=tok&amp;ca=C1"');
      expect(box.querySelector('a').getAttribute('href')).toBe('https://4lsg.com/v/get-irs-transcripts?ct=tok&ca=C1');
    }
  });
});

describe('sendingform-bk.html, its own boxes', () => {
  const KEY = `k"${RUN}`;
  const api = (over = {}) => ({
    '/api/esign/templates/5/prefills': { values: { [KEY]: ATTR, zero: 0, list: [TAG, "it's"] }, hints: { list: TAG } },
    '/api/esign/templates/5': { template: { prefill_schema: [{ key: KEY, label: TAG }, { key: 'zero' }, { key: 'list', type: 'options' }] } },
    '/api/esign/templates': { templates: [{ id: 5, active: 1, kind: 'contract', name: TAG }] },
    ...over,
  });
  const expose = 'window.__load = loadContractTemplates; window.__toggle = toggleContract; window.__vals = collectContractValues; window.__send = send;';
  test('a contract’s name, labels, keys and values are text, and come back as they were', async () => {
    const t = boot('sendingform-bk.html', forms([person()], api(), { expose }));
    await t.flush();
    await t.w.__load();
    const boxEl = t.d.querySelector('#contractsList input');
    expect(boxEl.getAttribute('onchange')).toBe('toggleContract(5, this.checked)');
    boxEl.removeAttribute('onchange');
    inert(t.$('contractsList'), ['div', 'input']);
    await t.w.__toggle(5, true);
    inert(t.$('contractVals-5'), ['div', 'label', 'input', 'textarea']);
    expect(t.$('contractVals-5').querySelector('label').textContent).toBe(TAG);
    expect(t.$('contractVals-5').textContent).toContain(`picks from. ${TAG}`);
    expect({ ...t.w.__vals(5) }).toEqual({ [KEY]: ATTR, zero: '0', list: `${TAG}\nit's` });
  });
  test('what fails to load, and a warning, is text', async () => {
    const down = new Error(TAG);
    const t = boot('sendingform-bk.html', forms([person()], api({ '/api/esign/templates/5': down, '/api/compose-docs-message': { warnings: [TAG], checklist_items: [], email_html: '', sms_text: '' } }), { expose }));
    await t.flush();
    await t.w.__load();
    await t.w.__toggle(5, true);
    inert(t.$('contractVals-5'), ['span']);
    expect(t.$('contractVals-5').textContent).toBe(`Failed to load values: ${TAG}`);
    t.$('chkDocsNeeded').checked = true;
    await t.w.__send();
    const warned = t.dialogs.find((p) => p.textContent.includes('Incomplete selections'));
    inert(warned, ['h2', 'div', 'br']);
    expect(warned.textContent).toContain(TAG);
    const u = boot('sendingform-bk.html', forms([person()], { '/api/esign/templates': down }, { expose }));
    await u.flush();
    await u.w.__load();
    inert(u.$('contractsList'), ['span']);
  });
});

describe('js/videoInsert.js', () => {
  function insert() {
    const dom = new JSDOM('', { runScripts: 'outside-only' });
    DOMS.push(dom);
    dom.window.firmData = { publicUrl: 'https://4lsg.com' };
    dom.window.eval(read('js/videoInsert.js'));
    const old = (s) => { const d = dom.window.document.createElement('div'); d.textContent = String(s == null ? '' : s); return d.innerHTML; };
    return { w: dom.window, old, pick: (key, v) => dom.window.YisraVideoInsert.finishPick(key, { slug: 's', ...v }, null) };
  }
  const LINK = 'https://4lsg.com/v/s?ct={{contacts.contact_token|default:}}';
  const IMG = 'https://storage.googleapis.com/b/p.png?x=1&y=2';
  const oldImage = (e, title, img) => `<a href="${e(LINK)}"><img src="${e(img)}" alt="${e(title)}" width="600" style="display:block; max-width:100%; height:auto; border:0; outline:none;"></a>`;

  // The snippet as the picker wrote it before SIG3, byte for byte.
  test.each(['Chapter 7 basics', 'Smith & Sons', 'José, Zoë and Łukasz', 'What to bring (part 2) – 100% free!', '1 < 2 > 0', 'two\u00a0words', 'שלום', '🎬 Watch', '{{contacts.contact_fname}}'])('an ordinary title gives the snippet it always gave: %s', async (title) => {
    const t = insert();
    const v = { title, gcs_poster_url: IMG, gcs_gif_url: `${IMG}#g` };
    expect((await t.pick('email-poster', v)).html).toBe(oldImage(t.old, title, IMG));
    expect((await t.pick('email-gif', v)).html).toBe(oldImage(t.old, title, `${IMG}#g`));
    expect((await t.pick('email-text', v)).html).toBe(`<p><a href="${t.old(LINK)}">▶ ${t.old(title)}</a></p>`);
    expect(await t.pick('mms-poster', v)).toEqual({ kind: 'mms', text: LINK, attachmentUrl: IMG, mediaKind: 'poster' });
    expect(await t.pick('mms-gif', v)).toEqual({ kind: 'mms', text: LINK, attachmentUrl: `${IMG}#g`, mediaKind: 'gif' });
  });

  test('a title with quotes spells them out, and reads as it was typed', async () => {
    const t = insert();
    const title = `What's "Chapter 7"?`;
    const box = t.w.document.createElement('div');
    box.innerHTML = (await t.pick('email-poster', { title, gcs_poster_url: IMG })).html + (await t.pick('email-text', { title })).html;
    expect(box.innerHTML).toContain('alt="What\'s &quot;Chapter 7&quot;?"');
    expect([box.querySelector('img').getAttribute('alt'), box.querySelector('p').textContent]).toEqual([title, `▶ ${title}`]);
  });

  test.each(['javascript:alert(1)', 'javascript:x//https://a.test', 'data:text/html,https://a.test/p.png', 'javascript:x\nhttps://a.test', 'data:image/svg+xml,x', 'x" onerror="1', '//evil.test/p.png', '/p.png', '', null, 5])('a poster address that is not a web address counts as none: %s', async (url) => {
    const t = insert();
    const v = { title: 'T', gcs_poster_url: url, gcs_gif_url: url };
    for (const k of ['email-poster', 'email-gif']) expect((await t.pick(k, v)).html).toBe(`<p><a href="${LINK}">▶ T</a></p>`);
    for (const k of ['mms-poster', 'mms-gif']) expect(await t.pick(k, v)).toEqual({ kind: 'sms-text', text: LINK });
  });

  test('one is kept as stored, whatever its case or a space before it', async () => {
    for (const url of ['HTTP://a.test/p.png', ' https://a.test/p.png']) expect((await insert().pick('mms-poster', { gcs_poster_url: url })).attachmentUrl).toBe(url);
  });

  test('a video without a usable poster or GIF has no picture and is not offered one', async () => {
    const t = boot('sendingform.html', forms([person()], { '/api/videos': { videos: [{ id: 1, slug: 's', title: 'T', gcs_poster_url: 'javascript:1', gcs_gif_url: 'data:x', is_published: 1 }] } }, { expose: 'window.__video = otherInsertVideoEmail;' }));
    await t.flush();
    const done = t.w.__video();
    await t.flush();
    expect(t.popup.querySelector('img')).toBeNull();
    t.popup.querySelector('.yvi-row').click();
    await done;   // one way left, so nothing to choose
    expect(t.pasted).toEqual([`<p><a href="${LINK}&amp;ca=C1">▶ T</a></p>`]);
  });
});

describe('campaign.html', () => {
  // A name and an email are what a visitor can write without a login (public booking).
  test('the contact search table draws every field as text', async () => {
    const row = { contact_id: 11, contact_name: TAG, contact_phone: `${TAG}1`, contact_email: `${TAG}2`, contact_tags: `${TAG}3` };
    const t = boot('campaign.html', { expose: 'window.__show = renderContacts;' });
    t.w.__show({ contacts: [row, { contact_id: 12, contact_name: "Seán O'Brien & Co" }], total: 2, excluded: 0 });
    const cells = [...t.$('contact-tbody').querySelectorAll('tr')].map((tr) => [...tr.cells].slice(2).map((c) => c.textContent));
    expect(cells).toEqual([[TAG, `${TAG}1`, `${TAG}2`, `${TAG}3`], ["Seán O'Brien & Co", '-', '-', '-']]);
    expect(t.$('contact-tbody').querySelector('img')).toBeNull();
  });
  test('the stats list draws a name and an error as text', async () => {
    const t = boot('campaign.html', { expose: 'window.__stats = viewStats;', api: {
      '/api/campaigns/7/results': [{ contact_id: 11, contact_name: TAG, status: 'failed', error: `550 ${TAG}` }],
      '/api/campaigns/7': { type: 'email', results: { sent: 0, failed: 1, skipped: 0, pending: 0 } },
    } });
    await t.w.__stats(7);
    const cells = [...t.popup.querySelectorAll('td')].map((c) => c.textContent);
    expect([cells[0], cells[2]]).toEqual([TAG, `550 ${TAG}`]);
    expect(t.popup.querySelector('img')).toBeNull();
  });
  test('the full report draws a name and an email as text', () => {
    const t = boot('campaign.html', { expose: 'window.__rows = ycRepRowsHtml;' });
    const box = t.d.createElement('table');
    box.innerHTML = t.w.__rows([{ contact_id: 11, contact_name: TAG, contact_email: `${TAG}2`, status: 'sent' }]);
    expect([...box.querySelectorAll('td')].slice(0, 2).map((c) => c.textContent)).toEqual([TAG, `${TAG}2`]);
    expect(box.querySelector('img')).toBeNull();
  });
  const expose = `window.__pick = (s) => { ycSegPicked = () => s; }; window.__archive = ycSegArchive;`;
  const page = (api) => boot('campaign.html', { api: { '/api/campaigns/segments': { segments: [], id: 1 }, ...api }, expose });
  test('a segment’s name in the Archive question is text', async () => {
    const t = page();
    t.w.__pick({ id: 1, name: TAG });
    await t.w.__archive();
    const asked = t.dialogs.find((p) => p.textContent.includes('Archive "'));
    inert(asked, ['h2', 'div']);
    expect(asked.querySelector('h2').textContent).toBe(`Archive "${TAG}"?`);
  });
  test('an ordinary name reads as it is stored', async () => {
    const t = page();
    t.w.__pick({ id: 1, name: `O'Brien & "Sons"` });
    await t.w.__archive();
    expect(t.dialogs.map((p) => p.querySelector('h2').textContent)).toContain(`Archive "O'Brien & "Sons""?`);
  });
  test('an error text in a toast is text', async () => {
    const t = page({ '/api/campaigns/segments': new Error(TAG) });
    t.w.__pick({ id: 1, name: 'x' });
    await t.w.__archive();
    inert(t.popup, ['h2', 'div']);
    expect(t.popup.querySelector('h2').textContent).toBe(TAG);
  });
});

// The payment message is the firm's own text (the "Payment options text" setting,
// public/js/paymentOptions.js; the helper alone is in tests/paymentOptions.test.js).
describe.each(FORMS)('%s, Send Payment Options', (file) => {
  const send = { expose: 'window.__send = send;' };
  const pay = (t) => t.sent.filter((s) => s.body.message !== undefined || s.body.subject === 'Payment Options');

  test('the firm\'s text goes out as written by text, and as the same words by email', async () => {
    const TEXT = 'Pay Acme:\n  - Card: https://pay.acme.test/x\n  - Cheque to Acme & Co\n\nThanks';
    const t = boot(file, forms([person()], {}, { ...send, firmData: { settings: { payment_options_text: `\n${TEXT}\n\n` } } }));
    await t.flush();
    expect(t.$('secPaymentOptions').style.display).toBe('');
    t.$('chkPaymentOptions').checked = true;
    await t.w.__send();
    const [sms, mail] = pay(t);
    expect(pay(t).length).toBe(2);
    expect(sms.body.message).toBe(TEXT);
    expect(mail.body.text).toBe(TEXT);
    expect(mail.body.html).toContain('<p>Pay Acme:</p>\n<ul><li>Card: <a href="https://pay.acme.test/x">https://pay.acme.test/x</a></li><li>Cheque to Acme &amp; Co</li></ul>\n<p>Thanks</p>');
  });

  test('a text holding markup reaches the email as text', async () => {
    const t = boot(file, forms([person()], {}, { ...send, firmData: { settings: { payment_options_text: `Pay ${TAG}\n- ${TAG}` } } }));
    await t.flush();
    t.$('chkPaymentOptions').checked = true;
    await t.w.__send();
    const mail = pay(t).find((s) => s.body.html);
    const box = t.d.createElement('div');
    box.innerHTML = mail.body.html;
    expect(box.querySelector('img, script')).toBeNull();
    expect(box.textContent).toContain(`Pay ${TAG}`);
    expect(t.w.pwned).toBeUndefined();
  });

  test.each([
    ['no settings at all', {}],
    ['the setting left blank', { settings: { payment_options_text: '  \n ' } }],
    ['a setting that is not text', { settings: { payment_options_text: 7 } }],
  ])('a firm with %s is offered no payment message and sends none', async (_, firmData) => {
    const t = boot(file, forms([person()], {}, { ...send, firmData: { settings: undefined, ...firmData } }));
    await t.flush();
    expect(t.$('secPaymentOptions').style.display).toBe('none');
    t.$('chkPaymentOptions').checked = true;   // a ticked box that was hidden must still send nothing
    await t.w.__send();
    expect(pay(t)).toEqual([]);
  });

  test('a text cleared while the form is open: the ticked box sends nothing', async () => {
    const t = boot(file, forms([person()], {}, { ...send, firmData: { settings: { payment_options_text: 'Pay here' } } }));
    await t.flush();
    t.$('chkPaymentOptions').checked = true;
    t.w.parent.firmData.settings.payment_options_text = '';
    await t.w.__send();
    expect(pay(t)).toEqual([]);
  });
});
