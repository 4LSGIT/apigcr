// tests/signatureBlock.pane.test.js
//
/**
 * The signature block of Communicate and Campaigns, with a signature the server's guard
 * did not stop: the page's own layer (public/js/signatureBlock.js over the vendored
 * DOMPurify) alone has to leave nothing that can run. And with an allowed one: the
 * block, which is what gets SENT, holds exactly what innerHTML used to make of it.
 *
 * The pages' own lines run in jsdom (Communicate's lifted out, as in
 * emailSendable.pane.test.js; Campaigns' inline script whole). That nothing executes in
 * a real browser was proved once in Chromium (SIG1, 2026-12-27). The editors:
 * tests/mySettings.test.js, tests/channelsSenders.pane.test.js.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { TAGS, ANY_TAG, MAX_ELEMENTS } = require('../lib/signatureHtml');
const { PEOPLE, buildHtml } = require('../scripts/gen_signatures');

const pub = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const PURIFY = pub('js/vendor/purify-3.4.16.min.js');
const BLOCK = pub('js/signatureBlock.js');
const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => d.window.close()); });

const HOSTILE = '<p aria-label="x" data-x="y" contenteditable="false">Jane</p><img src=x onerror="pwned=1"><img src="https://a.test/l.png" onload="pwned=1"><script>pwned=1</script>'
  + '<svg onload="pwned=1"><style><img src=x onerror="pwned=1"></style></svg><math><mtext><img src=x onerror="pwned=1"></math>'
  + '<iframe srcdoc="<script>parent.pwned=1</script>"></iframe><a href="javascript:pwned=1">x</a><a href="&#106;ava&Tab;script:pwned=1">y</a><a href="/api/x">z</a>'
  + '<form action="https://evil.test"><input id="email-to" name="body" autofocus onfocus="pwned=1"><button formaction="javascript:pwned=1">b</button></form>'
  + '<div id="c-send-now" class="swal2-container" style="position:fixed;inset:0;color:red">over</div><img src="data:image/svg+xml,x"><base href="https://evil.test/"><meta http-equiv="refresh" content="0"><style>*{display:none}</style>';
const SENDERS = [
  { email: 'good@firm.test', from_name: 'Good', signature_html: buildHtml(PEOPLE[1]) },
  { email: 'evil@firm.test', from_name: 'Evil', signature_html: HOSTILE },
  { email: 'none@firm.test', from_name: 'None', signature_html: null },
  { email: 'blocked@firm.test', from_name: 'Blocked', signature_html: '', signature_blocked: true },
];

const distinct = (n) => Array.from({ length: n }, (_, i) => `<b lang=${i}>`).join('');

function lift(src, from, until) {
  const a = src.indexOf(from);
  expect([from, a > -1, src.indexOf(from, a + 1)]).toEqual([from, true, -1]);
  const b = src.indexOf(until, a);
  expect(b).toBeGreaterThan(a);
  return src.slice(a, b + until.length);
}

function communicate({ libs = [PURIFY, BLOCK] } = {}) {
  const html = pub('communicate.html');
  const dom = new JSDOM(`<!DOCTYPE html><select id="email-from">${SENDERS.map((s) => `<option>${s.email}</option>`).join('')}</select>
    ${lift(html, '<div id="email-sig-section"', '</div>\n    </div>')}`, { url: 'https://app.example/', runScripts: 'outside-only' });
  DOMS.push(dom);
  const w = dom.window;
  jest.spyOn(w.console, 'error').mockImplementation(() => {});
  libs.forEach((l) => w.eval(l));
  w.__in = SENDERS;
  w.eval(`{ const E = (id) => document.getElementById(id); const emailFrom = window.__in, emailSel = E('email-from');
    ${lift(html, "const sigChk = E('email-include-sig');", "emailSel.addEventListener('change', syncSigBlock);\n  syncSigBlock();")}
    window.__sent = () => { const htmlBody = '<p>Body</p>';
      ${lift(html, "const sigChkS = E('email-include-sig');", "sigBlockS.innerHTML : htmlBody;")}
      return finalHtml; }; }`);
  const el = (id) => w.document.getElementById(id);
  return { w, block: el('email-sig-block'), chk: el('email-include-sig'), note: () => el('email-sig-note').textContent, sent: () => w.__sent(),
    pick: (email) => { el('email-from').value = email; el('email-from').dispatchEvent(new w.Event('change')); } };
}

function campaign({ libs = [PURIFY, BLOCK] } = {}) {
  const html = pub('campaign.html');
  const dom = new JSDOM(html, { url: 'https://app.example/campaign.html', runScripts: 'outside-only' });
  DOMS.push(dom);
  const w = dom.window;
  jest.spyOn(w.console, 'error').mockImplementation(() => {});
  const posted = [];
  Object.defineProperty(w, 'parent', { configurable: true, value: {
    apiSend: async (url, method, body) => { posted.push([method, url, body]); return { campaignId: 1, status: 'sending' }; },
    Swal: { mixin: () => ({ fire() {} }), fire: async () => ({ isConfirmed: true }) }, firmData: { emailFrom: SENDERS, phoneLines: [] },
  } });
  w.Quill = function () { return { on() {}, root: { innerHTML: '' } }; };
  w.Quill.import = () => class {}; w.Quill.register = () => {};
  libs.forEach((l) => w.eval(l));
  const body = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/\(function waitForParent\(\)[\s\S]*$/, '');
  w.eval(`${body}
;emailAddresses = P.firmData.emailFrom; editorMode = () => 'html'; getBody = async () => '<p>Body</p>';
window.__sync = syncCampaignSig;
window.__create = async () => { selectedContacts = [{ contact_id: 5 }]; showTab = () => {}; await createCampaign(); };`);
  const el = (id) => w.document.getElementById(id);
  el('f-channel').value = 'email';
  el('c-sender').innerHTML = SENDERS.map((s) => `<option>${s.email}</option>`).join('');
  const pick = (email) => { el('c-sender').value = email; w.__sync(); };
  pick('good@firm.test');
  return { w, block: el('c-sig-block'), chk: el('c-include-sig'), note: () => el('c-sig-note').textContent, pick,
    sent: async () => { el('c-subject').value = 'S'; el('c-send-now').checked = true; await w.__create(); return posted.filter((p) => p[1] === '/api/campaigns')[0][2].body; } };
}

test('the page’s lists are the server’s', () => {
  const t = communicate();
  expect(t.w.YCSignature.MAX_ELEMENTS).toBe(MAX_ELEMENTS);
  const names = [...TAGS.keys()];
  expect([...t.w.YCSignature.TAGS].sort()).toEqual([...names].sort());
  expect([...t.w.YCSignature.ATTRS].sort()).toEqual([...new Set([...ANY_TAG, ...names.flatMap((n) => [...TAGS.get(n)])])].sort());
});

describe.each([['communicate.html', communicate], ['campaign.html', campaign]])('%s', (_, boot) => {
  test('a hostile signature leaves nothing that can run, lead off, or cover the page', () => {
    const t = boot();
    t.pick('evil@firm.test');
    const all = [...t.block.querySelectorAll('*')];
    expect([...new Set(all.map((e) => e.localName))].sort()).toEqual(['a', 'div', 'img', 'p']);
    expect([...new Set(all.flatMap((e) => e.getAttributeNames()))].sort()).toEqual(['src', 'style']);
    expect([...t.block.querySelectorAll('[src]')].map((e) => e.getAttribute('src'))).toEqual(['https://a.test/l.png']);
    expect(t.block.querySelector('div').getAttribute('style')).not.toMatch(/position/);
    expect(t.block.textContent).toContain('Jane');
    expect(t.w.pwned).toBeUndefined();
  });
  test('a link in it stays a thing to edit: what would make it work is taken off, and the block stops the click', () => {
    const t = boot();
    t.w.YCSignature.paint(t.block, '<a href="https://evil.test/" target="_top" rel="noreferrer opener" style="-webkit-user-modify:read-only;color:red">a</a>'
      + '<a href="https://evil.test/" target="someFrame" style="all:initial;color:red"><b>b</b></a><a href="https://a.test/" target="_blank" rel="noopener noreferrer">c</a>');
    const [a, b, c] = t.block.querySelectorAll('a');
    expect([a, b, c].map((e) => [e.getAttribute('target'), e.getAttribute('rel')])).toEqual([[null, null], [null, null], ['_blank', 'noopener noreferrer']]);
    expect([a, b].map((e) => [e.style.getPropertyValue('-webkit-user-modify'), e.style.getPropertyValue('all'), e.style.color])).toEqual([['', '', 'red'], ['', '', 'red']]);
    // Nothing in the block can keep the click from it.
    b.firstChild.addEventListener('click', (e) => e.stopPropagation());
    b.firstChild.addEventListener('auxclick', (e) => e.stopImmediatePropagation());
    for (const type of ['click', 'auxclick']) {
      const went = [a, b.firstChild, c].map((e) => e.dispatchEvent(new t.w.MouseEvent(type, { bubbles: true, cancelable: true })));
      expect([type, went]).toEqual([type, [false, false, false]]);
    }
    expect(t.block.dispatchEvent(new t.w.MouseEvent('click', { bubbles: true, cancelable: true }))).toBe(true);
  });
  test('one that would make too many elements, or is too long, is not shown, and never reaches the cleaner', () => {
    const t = boot();
    const seen = [];
    const real = t.w.DOMPurify;
    t.w.DOMPurify = (...a) => { seen.push(1); return real(...a); };
    for (const html of [`<p>${distinct(120)}${'<p>x'.repeat(500)}`, 'x'.repeat(65536)]) {
      expect(t.w.YCSignature.paint(t.block, html)).toBe(false);
      expect(t.w.YCSignature.tooBig).toBe(true);
      expect(t.block.childNodes.length).toBe(0);
    }
    expect(seen).toEqual([]);
    // What would make very many is not even parsed. Each is short enough that the length is not what refuses it.
    const parse = jest.spyOn(t.w.DOMParser.prototype, 'parseFromString').mockImplementation(() => { throw new Error('parsed'); });
    const tail = '<p>x'.repeat(3000);
    const many = `<p>${distinct(120)}${tail}`;
    const each = (tag) => `<p>${Array.from({ length: 120 }, (_, i) => tag(i)).join('')}${tail}`;
    const closed = (k) => `${'<b>'.repeat(k)}${Array.from({ length: 190 }, (_, i) => `<i lang=${i}>`).join('')}${'</b>x'.repeat(k)}`;
    const bits = (i) => [...'abcdefgh'].map((c, k) => ((i >> k) & 1 ? c.toUpperCase() : c)).join('');
    for (const [name, html] of [
      ['to the cap', `<p>${distinct(120)}${'<p>x'.repeat(16000)}`],
      ['upper case', many.toUpperCase()],
      ['a slash after the name', many.replace(/<b /g, '<b/')],
      ['a line break after the name', many.replace(/<b /g, '<b\n')],
      ['a tag the server refuses', many.replace(/<b/g, '<nobr')],
      // These fooled a check that followed the tags as the parser would.
      ['many alike, closed one at a time', closed(1000)],
      ['many alike, to the cap', closed(7800)],
      ['many alike, few', closed(100)],
      ['a no-break space in the end tag', each((i) => `<b lang=${i}></b\u00a0>`)],
      ['a vertical tab in the end tag', each((i) => `<b lang=${i}></b\v>`)],
      ['a quote in an attribute name', each((i) => `<b lang=${i} "="></b>">`)],
      ['a quote in a bare value', each((i) => `<b lang=${i} a=b='x c="'></b>">`)],
      ['values that differ in case only', each((i) => `<b title=${bits(i)}>`)],
    ]) {
      expect([name, html.length <= 65535, t.w.YCSignature.paint(t.block, html), t.w.YCSignature.tooBig]).toEqual([name, true, false, true]);
      expect(t.block.childNodes.length).toBe(0);
    }
    expect(parse).not.toHaveBeenCalled();
    // One that failed some other way is not called too big because the last one was.
    expect([t.w.YCSignature.paint(t.block, '<p>x</p>'), t.w.YCSignature.tooBig]).toEqual([false, false]);
    parse.mockRestore();
    expect(t.w.YCSignature.paint(t.block, '<br>'.repeat(MAX_ELEMENTS))).toBe(true);
    expect(t.w.YCSignature.paint(t.block, '<a href="https://a.test/">x</a> '.repeat(220))).toBe(true);
    expect(t.w.YCSignature.tooBig).toBe(false);
  });
  test('one too complex to show: the note says so and where to simplify it, not to reload', () => {
    const t = boot();
    SENDERS.push({ email: 'big@firm.test', from_name: 'Big', signature_html: `<p>${distinct(120)}${'<p>x'.repeat(500)}` });
    try {
      const u = boot();
      u.pick('big@firm.test');
      expect([u.chk.disabled, u.chk.checked, u.block.childNodes.length]).toEqual([true, false, 0]);
      expect(u.note()).toMatch(/too complex to show here.*Settings → Email Signature, or Admin → Channels → Senders/);
      expect(u.note()).not.toContain('Reload');
      u.pick('good@firm.test');
      expect(u.note()).toBe('');
    } finally { SENDERS.pop(); }
    expect(t.w.YCSignature.tooBig).toBe(false);
  });
  test('interactivity is taken off (jsdom has no such property: its style object is made to)', () => {
    const t = boot();
    const style = Object.getPrototypeOf(t.block.style);
    const real = style.getPropertyValue;
    const get = jest.spyOn(style, 'getPropertyValue').mockImplementation(function (p) { return p === 'interactivity' ? 'inert' : real.call(this, p); });
    const off = jest.spyOn(style, 'removeProperty');
    try {
      expect(t.w.YCSignature.paint(t.block, '<div style="interactivity:inert">x</div>')).toBe(true);
      expect(off).toHaveBeenCalledWith('interactivity');
    } finally { get.mockRestore(); off.mockRestore(); }
  });
  test('a cleaner that says it cannot work here is not used', () => {
    const t = boot();
    t.w.eval(`window.DOMPurify = () => ({ isSupported: false, addHook() {}, sanitize(h) { const f = document.createDocumentFragment(); f.append(h); return f; } });`);
    expect(t.w.YCSignature.paint(t.block, 'x')).toBe(false);
    expect(t.block.childNodes.length).toBe(0);
  });
  test('an allowed one is in the block, and goes out, exactly as innerHTML made it', async () => {
    const shapes = [...Object.values(PEOPLE).map(buildHtml),
      '\n  Jane &amp; Co. <a href="mailto:a@a.test" target="_blank" rel=noopener>m</a>',
      '<TABLE WIDTH=100% bgcolor=#fff><tr><th colspan=2 valign=top>a<td>b</table><ul dir=rtl><li>c<li lang=he title="t">d</ul><p align=center><font color=red face=Arial size=2>e<hr size=1><h3>f</h3>',
      '<div style="position:relative;background:url(https://a.test/b.png);mso-line-height-rule:exactly">g</div>tail '];
    const { checkSignatureHtml } = require('../lib/signatureHtml');
    let t = boot();
    for (const html of shapes) {
      expect(checkSignatureHtml(html)).toBeNull();
      const was = t.w.document.createElement('div');
      was.innerHTML = html;
      expect(t.w.YCSignature.paint(t.block, html)).toBe(true);
      expect(t.block.innerHTML).toBe(was.innerHTML);
    }
    t = boot();
    t.chk.checked = true;
    const was = t.w.document.createElement('div');
    was.innerHTML = SENDERS[0].signature_html;
    expect(await t.sent()).toBe(`<p>Body</p><br><br>${was.innerHTML}`);
  });
  test('changing the sender replaces it; none, and a blocked one, say so and add nothing', () => {
    const t = boot();
    expect([t.chk.disabled, t.note(), t.block.querySelectorAll('table').length]).toEqual([false, '', 2]);
    t.pick('none@firm.test');
    expect([t.chk.disabled, t.chk.checked, t.block.childNodes.length, t.block.style.display]).toEqual([true, false, 0, 'none']);
    expect(t.note()).toContain('No signature configured');
    t.pick('blocked@firm.test');
    expect([t.chk.disabled, t.chk.checked, t.block.childNodes.length]).toEqual([true, false, 0]);
    expect(t.note()).toContain('holds HTML that is not allowed');
    t.pick('good@firm.test');
    expect([t.chk.disabled, t.note(), t.block.querySelectorAll('table').length]).toEqual([false, '', 2]);
  });
  test.each([['the cleaner', [BLOCK]], ['the helper', [PURIFY]], ['either', []]])('without %s nothing is shown, and it says so', (__, libs) => {
    const t = boot({ libs });
    for (const s of ['good@firm.test', 'evil@firm.test']) {
      t.pick(s);
      expect([t.chk.disabled, t.chk.checked, t.block.childNodes.length]).toEqual([true, false, 0]);
      expect(t.note()).toContain('could not be shown');
    }
    if (!libs.includes(BLOCK)) return;
    // The helper empties the block itself, whatever its caller does with the answer.
    expect(t.w.YCSignature.paint(t.block, HOSTILE)).toBe(false);
    expect(t.block.childNodes.length).toBe(0);
  });
});
