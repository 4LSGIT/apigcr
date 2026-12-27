// tests/emailSendable.pane.test.js
//
/**
 * public/js/emailSendable.js (E1b) on each page that sends email as the person
 * looking at it: communicate.html, sendingform.html, sendingform-bk.html and
 * campaign.html. My profile's Default Email: tests/mySettings.test.js.
 *
 * The pages' own lines that FILL their select are lifted out of the source and
 * run in jsdom (the pages boot on Quill and a CDN), then the page's own call to
 * the helper; campaign.html's inline script runs whole. The call's text is
 * pinned per page, so a page cannot quietly stop asking.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const pub = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const HELPER = pub('js/emailSendable.js');
const TAG = '<script src="/js/emailSendable.js"></script>';
const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => d.window.close()); });

const FIRM = [{ email: 'stuart@firm.test', from_name: 'Stuart', signature_html: '<b>s</b>' }, { email: 'office@firm.test', from_name: 'Office' }, { email: 'print@firm.test', from_name: '' }];
const answer = (emails) => async (url, method) => {
  expect([url, method]).toEqual(['/api/email-senders/sendable', 'GET']);
  return { status: 'success', senders: emails.map((email, id) => ({ id, email, from_name: null })) };
};
const values = (sel) => [...sel.options].map((o) => o.value);

/** The lines from `from` up to and including the first `until` after it. */
function lift(src, from, until) {
  const a = src.indexOf(from);
  expect([from, a > -1, src.indexOf(from, a + 1)]).toEqual([from, true, -1]);
  const b = src.indexOf(until, a);
  expect(b).toBeGreaterThan(a);
  return src.slice(a, b + until.length);
}

/** A page's select, filled by the page's own lines, then its own call to the helper. */
async function run(page, currentUser, apiSend) {
  const html = pub(page.file);
  expect(html.split(TAG)).toHaveLength(2);
  expect(html.split(page.call)).toHaveLength(2);
  const dom = new JSDOM(`<!DOCTYPE html><select id="${page.id}"></select>`, { runScripts: 'outside-only' });
  DOMS.push(dom);
  const w = dom.window;
  w.eval(HELPER);
  const sel = w.document.getElementById(page.id);
  const changes = [];
  sel.addEventListener('change', () => changes.push(sel.value));
  w.__in = { currentUser, firm: FIRM, P: { apiSend } };
  const done = w.eval(`(() => { const { currentUser, P } = window.__in; const emailFrom = window.__in.firm, emailAddresses = emailFrom; const E = (id) => document.getElementById(id);
${lift(html, page.from, page.until)}
return { before: E('${page.id}').value, out: ${page.call} }; })()`);
  await done.out;
  return { sel, changes, before: done.before, w };
}

const COMMUNICATE = {
  file: 'communicate.html', id: 'email-from', from: "const emailSel = E('email-from');", until: 'emailSel.value = currentUser.default_email;',
  call: 'YCEmailSendable.filterSelect(emailSel, P.apiSend, { preferred: currentUser.default_email })',
};
const form = (file) => ({ file, id: 'emailFrom', from: "const emailSelect = document.getElementById('emailFrom');", until: 'emailSelect.appendChild(opt);\n  });', call: "YCEmailSendable.filterSelect(document.getElementById('emailFrom'), P.apiSend)" });

describe('communicate.html', () => {
  test('only the addresses the person may use; one that is selected and goes → their default, else the first left, and `change` fires for the signature', async () => {
    let t = await run(COMMUNICATE, { default_email: null }, answer(['office@firm.test', 'print@firm.test']));
    expect([t.before, values(t.sel), t.sel.value, t.changes]).toEqual(['stuart@firm.test', ['office@firm.test', 'print@firm.test'], 'office@firm.test', ['office@firm.test']]);
    t = await run(COMMUNICATE, { default_email: 'print@firm.test' }, answer(['office@firm.test', 'print@firm.test']));
    expect([t.sel.value, t.changes]).toEqual(['print@firm.test', []]); // still theirs: nothing changed
  });
  test('what counts is the choice made while the list was on its way', async () => {
    const late = async (...a) => { DOMS[DOMS.length - 1].window.document.getElementById('email-from').value = 'stuart@firm.test'; return answer(['office@firm.test', 'print@firm.test'])(...a); };
    const t = await run(COMMUNICATE, { default_email: 'print@firm.test' }, async (...a) => { await null; return late(...a); });
    expect([t.before, t.sel.value, t.changes]).toEqual(['print@firm.test', 'print@firm.test', ['print@firm.test']]);
  });
  test('none left → a disabled select that says so; the list cannot be read → left as it was', async () => {
    let t = await run(COMMUNICATE, { default_email: 'office@firm.test' }, answer([]));
    expect([t.sel.disabled, t.sel.value, [...t.sel.options].map((o) => o.textContent)]).toEqual([true, '', [t.w.YCEmailSendable.NONE]]);
    for (const bad of [async () => { throw new Error('404'); }, async () => ({}), async () => null]) {
      t = await run(COMMUNICATE, { default_email: 'office@firm.test' }, bad);
      expect([values(t.sel), t.sel.value, t.sel.disabled, t.changes]).toEqual([FIRM.map((e) => e.email), 'office@firm.test', false, []]);
    }
  });
});

describe.each(['sendingform.html', 'sendingform-bk.html'])('%s', (file) => {
  test('"— Select sender —" stays and nothing is picked for the person, not even when one address is left', async () => {
    const t = await run(form(file), { default_email: null }, answer(['office@firm.test']));
    expect([values(t.sel), t.sel.value, t.sel.options[0].textContent, t.sel.disabled, t.changes]).toEqual([['', 'office@firm.test'], '', '— Select sender —', false, []]);
  });
  test('the signature box: ticked for a sender with one; off for one without; a blocked one says so in sight, and where to fix it', () => {
    const html = pub(file);
    const dom = new JSDOM(`<!DOCTYPE html><select id="emailFrom"></select>${lift(html, '<label id="includeSignatureLabel"', '</label>')}`, { runScripts: 'outside-only' });
    DOMS.push(dom);
    const w = dom.window;
    w.__in = [FIRM[0], FIRM[1], { email: 'bad@firm.test', from_name: '', signature_html: '', signature_blocked: true }];
    w.eval(`{ const emailAddresses = window.__in, currentUser = {};
${lift(html, "const emailSelect = document.getElementById('emailFrom');", "emailSelect.addEventListener('change', syncSigCheckbox);\n  syncSigCheckbox();")} }`);
    const el = (id) => w.document.getElementById(id);
    const state = (email) => {
      el('emailFrom').value = email;
      el('emailFrom').dispatchEvent(new w.Event('change'));
      return [el('includeSignature').checked, el('includeSignature').disabled, el('includeSignatureWhy').textContent, el('includeSignatureLabel').title];
    };
    expect(state('stuart@firm.test')).toEqual([true, false, '', '']);
    expect(state('office@firm.test')).toEqual([false, true, '', expect.stringContaining('no signature configured')]);
    expect(state('bad@firm.test')).toEqual([false, true, expect.stringMatching(/blocked.*Settings → Email Signature, or Admin → Channels → Senders/), '']);
    expect(state('stuart@firm.test')).toEqual([true, false, '', '']);
  });
  test('a default they may not use goes back to the placeholder and says `change`; one they may use stays', async () => {
    let t = await run(form(file), { default_email: 'stuart@firm.test' }, answer(['office@firm.test']));
    expect([t.before, t.sel.value, t.sel.selectedIndex, t.changes]).toEqual(['stuart@firm.test', '', 0, ['']]);
    t = await run(form(file), { default_email: 'office@firm.test' }, answer(['office@firm.test', 'stuart@firm.test']));
    expect([t.sel.value, t.changes]).toEqual(['office@firm.test', []]);
  });
  test('none left → the placeholder says so; the list cannot be read → left as it was', async () => {
    let t = await run(form(file), { default_email: 'stuart@firm.test' }, answer([]));
    expect([t.sel.disabled, t.sel.value, [...t.sel.options].map((o) => o.textContent)]).toEqual([true, '', [t.w.YCEmailSendable.NONE]]);
    t = await run(form(file), { default_email: 'stuart@firm.test' }, async () => { throw new Error('404'); });
    expect([values(t.sel), t.sel.value, t.changes]).toEqual([['', ...FIRM.map((e) => e.email)], 'stuart@firm.test', []]);
  });
});

describe('campaign.html: the list is filtered, for an operational email campaign only', () => {
  const HTML = pub('campaign.html');
  const LOAD = 'if (window.YCEmailSendable) sendableEmails = await YCEmailSendable.load(P.apiSend);';
  async function boot(apiSend) {
    expect([HTML.split(TAG).length, HTML.split(LOAD).length]).toEqual([2, 2]);
    const dom = new JSDOM(HTML, { url: 'https://app.example/campaign.html', runScripts: 'outside-only' });
    DOMS.push(dom);
    const w = dom.window;
    Object.defineProperty(w, 'parent', { configurable: true, value: {
      apiSend, Swal: { mixin: () => ({ fire() {} }), fire: async () => ({}) },
      firmData: { emailFrom: FIRM, phoneLines: [{ phone_number: '2485550000', mms_capable: 0 }] },
    } });
    w.Quill = function () { return { on() {}, root: { innerHTML: '' } }; };
    w.Quill.import = () => class {}; w.Quill.register = () => {};
    w.eval(HELPER);
    const body = HTML.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/\(function waitForParent\(\)[\s\S]*$/, '');
    await w.eval(`${body}
;phoneLines = P.firmData.phoneLines; emailAddresses = P.firmData.emailFrom;
composeOpts = { ...composeOpts, marketing_senders: [{ email: 'news@firm.test', from_name: 'News', brand_id: null }] };
window.__t = { onChannelChange, onClassChange };
(async () => { ${LOAD} onChannelChange(); })()`);
    const sel = w.document.getElementById('c-sender');
    const cls = (v) => { w.document.querySelector(`input[name="c-class"][value="${v}"]`).checked = true; w.__t.onClassChange(); };
    const channel = (v) => { w.document.getElementById('f-channel').value = v; w.__t.onChannelChange(); };
    return { w, sel, cls, channel };
  }
  test('through every rebuild of the select: email, text, marketing and back', async () => {
    const t = await boot(answer(['office@firm.test', 'print@firm.test']));
    const mine = ['office@firm.test', 'print@firm.test'];
    t.channel('email'); t.cls('operational');
    expect(values(t.sel)).toEqual(mine);
    t.channel('sms');
    expect(values(t.sel)).toEqual(['2485550000']);
    t.channel('email');
    t.cls('marketing');
    expect(values(t.sel)).toEqual(['news@firm.test']);
    t.cls('operational');
    expect(values(t.sel)).toEqual(mine);
  });
  test('none → it says so, with no address in it; the list cannot be read → every one', async () => {
    let t = await boot(answer([]));
    t.channel('email'); t.cls('operational');
    expect([...t.sel.options].map((o) => [o.value, o.textContent])).toEqual([['', t.w.YCEmailSendable.NONE]]);
    t = await boot(async () => { throw new Error('404'); });
    t.channel('email'); t.cls('operational');
    expect(values(t.sel)).toEqual(FIRM.map((e) => e.email));
  });
});

test('pages that WRITE a sender into a definition keep the whole list: they do not load the helper', () => {
  for (const f of ['automationManager.html', 'ctaManager.html', 'caseConfigManager.html', 'portalManager.html', 'users.html']) expect([f, pub(f).includes('emailSendable')]).toEqual([f, false]);
});
