// tests/campaignBody.pane.test.js
//
/**
 * A stored campaign body on public/campaign.html (SIG2). Any staff login or API key can
 * store one and the server keeps it as written, so the page is where it must not run:
 * Dup, and HTML Code → Rich Text, hand it to Quill's own reader (setRichText), never to
 * innerHTML of a node in the page.
 *
 * The page's whole inline script runs in jsdom. Quill comes from a CDN and is not in
 * node_modules, so a stand-in plays the four things the page asks of it, after 2.0.2's
 * source: convert parses with DOMParser and hands over the formats it knows, without the
 * last line break; setContents makes nodes from those, a style's declarations and class
 * names in another order than they came; a change event follows unless the editor was empty
 * and still is; a formula without KaTeX throws. Its root is a real node in the page and a
 * write to root.innerHTML is counted. jsdom runs
 * no onerror: that the payloads ran before, and do not now, was proved in Chromium with
 * the real Quill 2.0.2 (2026-12-27).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const PUBLIC = path.join(__dirname, '..', 'public');
const HTML = fs.readFileSync(path.join(PUBLIC, 'campaign.html'), 'utf8');
const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => d.window.close()); });

function fakeQuill(w, seen) {
  const { document } = w;
  const Quill = function () {
    const q = { handlers: [], update: () => q.handlers.forEach((h) => h()) };
    q.on = (ev, fn) => { if (ev === 'text-change') q.handlers.push(fn); };
    q.root = document.createElement('div');
    document.getElementById('quill-editor').appendChild(q.root);
    const native = Object.getOwnPropertyDescriptor(w.Element.prototype, 'innerHTML');
    Object.defineProperty(q.root, 'innerHTML', { get() { return native.get.call(this); }, set(v) { seen.rootWrites.push(v); native.set.call(this, v); } });
    const LINES = 'address article blockquote div dl dt dd footer h1 h2 h3 header li ol p pre section table td tr ul'.split(' ');
    const isLine = (n) => !!n && LINES.includes(n.localName);
    const ends = (ops) => ops.length > 0 && String(ops[ops.length - 1].insert).endsWith('\n');
    q.clipboard = { convert({ html }) {
      const text = (n) => {
        if (!n.data.trim() && n.data.includes('\n')) return [];
        let v = n.data.replace(/\n/g, ' ').replace(/\s\s+/g, ' ');
        if (n.previousSibling ? isLine(n.previousSibling) : isLine(n.parentNode)) v = v.replace(/^\s+/, '');
        if (n.nextSibling ? isLine(n.nextSibling) : isLine(n.parentNode)) v = v.replace(/\s+$/, '');
        return v ? [{ insert: v, attributes: {} }] : [];
      };
      const read = (n) => {
        if (n.nodeType === 3) return newline(n, text(n));
        if (n.nodeType !== 1 || n.localName === 'style') return [];
        if (n.localName === 'img') return [{ insert: { image: seen.Image.value(n) } }];
        if (n.matches('iframe.ql-video')) return [{ insert: { video: n.getAttribute('src') } }];
        if (n.matches('span.ql-formula')) return [{ insert: { formula: n.getAttribute('data-value') } }];
        if (n.localName === 'br') return [{ insert: '\n', attributes: {} }];
        const inner = newline(n, [...n.childNodes].flatMap(read));
        const own = {};
        if (n.localName === 'a') own.link = n.getAttribute('href');
        if (/^(?:strong|b)$/.test(n.localName)) own.bold = true;
        const look = Array.from(n.style || []).filter((p) => /^(?:background-)?color$/.test(p)).reverse().map((p) => `${p}: ${n.style.getPropertyValue(p)};`).join(' ');
        if (look) own.look = look;
        const cls = (n.getAttribute('class') || '').split(' ').filter((c) => /^ql-(?:align|indent)-/.test(c)).reverse().join(' ');
        if (cls) own.cls = cls;
        if (n.localName === 'blockquote') own.line = 'blockquote';
        if (/^h[1-3]$/.test(n.localName)) own.line = n.localName;
        if (n.localName === 'li') own.line = 'li';
        if (/^[ou]l$/.test(n.localName)) own.list = n.localName === 'ol' ? 'ordered' : 'bullet';
        if (n.localName === 'li' && n.dataset.list) own.list = n.dataset.list;
        return inner.map((op) => ({ insert: op.insert, attributes: { ...own, ...op.attributes } }));
      };
      const newline = (n, ops) => {
        if (ends(ops)) return ops;
        const add = [...ops, { insert: '\n', attributes: {} }];
        if (isLine(n) && (n.childNodes.length || n.localName === 'p')) return add;
        return ops.length && isLine(n.nextSibling) ? add : ops;
      };
      const ops = html ? [...new w.DOMParser().parseFromString(html, 'text/html').body.childNodes].flatMap(read) : [];
      const last = ops[ops.length - 1];
      if (last && last.insert === '\n' && !Object.keys(last.attributes).length) ops.pop();
      return { ops };
    } };
    const blank = () => q.root.innerHTML === '<p><br></p>';
    q.root.appendChild(document.createElement('p')).appendChild(document.createElement('br'));
    q.setContents = (delta) => {
      const was = blank();
      q.root.replaceChildren();
      let line = [];
      const flush = ({ line: kind = 'p', list, cls } = {}) => {
        const el = document.createElement(kind);
        if (cls) el.setAttribute('class', cls);
        if (kind === 'li') {
          el.setAttribute('data-list', list);
          line.unshift(Object.assign(document.createElement('span'), { className: 'ql-ui' }));
          line[0].setAttribute('contenteditable', 'false');
        }
        el.append(...(line.length ? line : [document.createElement('br')]));
        line = [];
        if (kind !== 'li') { q.root.appendChild(el); return; }
        if (!q.root.lastChild || q.root.lastChild.localName !== 'ol') q.root.appendChild(document.createElement('ol'));
        q.root.lastChild.appendChild(el);
      };
      for (const { insert, attributes = {} } of delta.ops || delta) {
        if (insert.formula) throw new Error('Formula module requires KaTeX.');
        for (const piece of typeof insert === 'string' ? insert.split(/(\n)/).filter(Boolean) : [insert]) {
          if (piece === '\n') { flush(attributes); continue; }
          let node = typeof piece === 'string' ? document.createTextNode(piece) : piece.image ? seen.Image.create(piece.image) : document.createElement('iframe');
          for (const [on, tag] of [[attributes.look, attributes.bold ? 'strong' : 'span'], [attributes.bold && !attributes.look, 'strong'], [attributes.link, 'a']]) {
            if (!on) continue;
            const el = document.createElement(tag);
            if (tag === 'a') el.setAttribute('href', /^(?:https?|mailto|tel|sms):/i.test(on) ? on : 'about:blank');
            if (on === attributes.look) el.setAttribute('style', on);
            el.appendChild(node);
            node = el;
          }
          line.push(node);
        }
      }
      if (line.length || !q.root.childNodes.length) flush();
      if (!(was && blank())) q.update();
    };
    return q;
  };
  Quill.import = () => class { static create(src) { const n = document.createElement('img'); if (typeof src === 'string') n.setAttribute('src', src); return n; } };
  Quill.register = (cls) => { seen.Image = cls; };
  return Quill;
}

async function boot(campaign = {}, { testSend } = {}) {
  const dom = new JSDOM(HTML, { url: 'https://app.example/campaign.html', runScripts: 'outside-only' });
  DOMS.push(dom);
  const w = dom.window;
  jest.spyOn(w.console, 'warn').mockImplementation(() => {});
  const t = { stored: campaign };
  const seen = { rootWrites: [], toasts: [], dialogs: [], Image: null };
  Object.defineProperty(w, 'parent', { configurable: true, value: {
    apiSend: async (url) => {
      if (url === '/api/campaigns/7') return { campaign_id: 7, type: 'email', class: 'operational', sender: 'ops@firm.test', subject: 'S', ...t.stored };
      if (url === '/api/campaigns/test-send') throw testSend;
      if (url === '/api/campaigns/preview') throw testSend;
      return {};
    },
    Swal: { mixin: () => ({ fire(o) { seen.toasts.push(o.title); } }), fire: async (o) => { seen.dialogs.push(o.title); return { isConfirmed: true }; } },
    firmData: { emailFrom: [{ email: 'ops@firm.test', from_name: 'Ops' }], phoneLines: [] },
  } });
  w.Quill = fakeQuill(w, seen);
  const script = HTML.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/\(function waitForParent\(\)[\s\S]*$/, '');
  w.eval(`${script}\n;window.__init = init; window.__q = () => quill; window.__set = setRichText; window.__dup = duplicateCampaign; window.__toggle = toggleEditorMode; window.__body = getBody;
window.__test = () => { campaignClass = () => 'marketing'; campaignTopic = () => 'n'; selectedContacts = [{ contact_id: 1 }]; return sendMarketingTest().then(previewCampaign); };`);
  await w.__init();
  const $ = (id) => w.document.getElementById(id);
  const mode = (v) => { $('c-editor-mode').value = v; w.__toggle(); };
  const flush = () => new Promise((r) => w.setTimeout(r, 0));
  const shown = () => [$('c-editor-mode').value, $('quill-wrap').style.display !== 'none', $('html-editor').style.display !== 'none' && $('html-editor').style.display !== ''];
  return { w, seen, $, body: () => w.__body(), quill: w.__q(), root: w.__q().root, ta: $('html-editor'), shown,
    dup: (body) => { if (body != null) t.stored = { body }; return w.__dup(7); },
    toRich: async (body) => { mode('html'); if (body != null) $('html-editor').value = body; mode('richtext'); await flush(); } };
}
const RICH = ['richtext', true, false];
const CODE = ['html', false, true];

const RUN = 'window.pwned=1';
const HOSTILE = [
  ['an image that fails to load', `<p>Hello</p><img src=x onerror="${RUN}">`],
  ['a script', `<p>Hello</p><script>${RUN}</script>`],
  ['handlers on ordinary elements', `<p onclick="${RUN}" tabindex=0 autofocus onfocus="${RUN}">Hello</p><svg onload="${RUN}"></svg><input autofocus onfocus="${RUN}">`],
  ['links that are code', `<p>Hello <a href="javascript:${RUN}">x</a><a href="&#106;ava&Tab;script:${RUN}">y</a></p>`],
  ['a frame with its own page', `<p>Hello</p><iframe srcdoc="<script>parent.${RUN}</script>"></iframe>`],
  ['markup that changes on the second parse', `<p>Hello</p><math><mtext><mglyph><svg><mtext><textarea><path id="</textarea><img src=x onerror='${RUN}'>">`],
];
function nothingRuns(t, text = 'Hello') {
  const all = [...t.root.querySelectorAll('*')];
  expect(all.flatMap((e) => e.getAttributeNames()).filter((n) => /^on|srcdoc/i.test(n))).toEqual([]);
  expect(all.map((e) => e.localName).filter((n) => !['p', 'a', 'img', 'strong', 'br'].includes(n))).toEqual([]);
  expect(all.map((e) => e.getAttribute('href')).filter((h) => h && !/^(?:https?:|about:blank$)/.test(h))).toEqual([]);
  expect(t.seen.rootWrites).toEqual([]);   // not even for a moment
  expect(t.w.pwned).toBeUndefined();
  expect(t.root.textContent).toContain(text);
  if (t.root.querySelector('img') === null) expect(t.root.textContent).not.toContain('pwned');
}

describe.each(HOSTILE)('%s', (_, body) => {
  test('Dup leaves nothing that can run', async () => {
    const t = await boot({ body });
    await t.dup();
    nothingRuns(t, '');   // it would lose its handler, so it is text in HTML Code
    expect([t.shown(), t.ta.value]).toEqual([CODE, body]);
  });
  test('what Rich Text does take in of it cannot run', async () => {
    const t = await boot();
    expect(t.w.__set(body)).toBe(true);
    nothingRuns(t);
    expect(t.ta.value).toBe(t.root.innerHTML);
  });
  test('nor does the switch from HTML Code', async () => {
    const t = await boot();
    await t.toRich(body);
    nothingRuns(t);
    expect(t.shown()).toEqual(RICH);
  });
  test('nor a Dup that opened in HTML Code, switched over', async () => {
    const stored = `<table><tr><td>${body}</td></tr></table>`;
    const t = await boot({ body: stored });
    await t.dup();
    expect([t.shown(), t.ta.value, t.root.textContent]).toEqual([CODE, stored, '']);
    expect(t.seen.toasts).toEqual(['Campaign duplicated — select contacts and send']);
    await t.toRich();
    nothingRuns(t);
    expect(t.shown()).toEqual(RICH);
  });
});

test('an ordinary body comes up as it was, an image with its own look or none', async () => {
  const body = '<p> Hi  {{contacts.contact_fname}} <strong>there</strong> <a href="https://a.test/">x</a> </p>'
    + '<p><img src="https://a.test/a.png" width="600" alt="A" style="border:0"></p><p>a<img src="https://a.test/b.png">b</p>';
  for (const open of [(t) => t.dup(), (t) => t.toRich(body)]) {
    const t = await boot({ body });
    await open(t);
    expect([t.shown(), t.root.innerHTML, t.ta.value]).toEqual([RICH, body, body]);
  }
});
test('space between and around the source’s own lines is not text', async () => {
  const t = await boot({ body: '<p>\n  Hello\n</p> <p>b</p>\n' });
  await t.dup();
  expect([t.shown(), t.ta.value]).toEqual([RICH, '<p>Hello</p><p>b</p>']);
});

// Dup first a body that opens in HTML Code, then this one: the box must not keep the first.
const OTHER = '<table><tr><td>OTHER CAMPAIGN</td></tr></table>';
describe('nothing of the campaign before is left to send', () => {
  test.each([
    ['', RICH, '<p><br></p>'], ['   ', RICH, '<p><br></p>'], ['\n', RICH, '<p><br></p>'], ['<p><br></p>', RICH, '<p><br></p>'],
    ['<hr>', CODE], ['<!-- x -->', CODE], ['<p></p>', CODE], ['<template>x</template>', CODE], ['<p>Hello</p>', RICH],
  ])('%j', async (body, where, sent = body) => {
    const t = await boot({ body: OTHER });
    await t.dup();
    expect(await t.body()).toBe(OTHER);
    await t.dup(body);
    expect([t.shown(), await t.body()]).toEqual([where, sent]);
    expect(t.seen.toasts.pop()).toMatch(where === CODE ? /cannot hold/ : /select contacts and send/);
  });
  test('nor by the switch, which leaves in HTML Code a body nothing would show of', async () => {
    const t = await boot();
    for (const [body, where, sent] of [['<hr>', CODE, '<hr>'], ['  ', RICH, '<p><br></p>']]) {
      await t.toRich(body);
      expect([t.shown(), await t.body()]).toEqual([where, sent]);
    }
  });
});

describe('Dup opens in Rich Text what Rich Text wrote', () => {
  test.each([
    ['text colour and highlight', '<p><span style="color: rgb(230, 0, 0); background-color: rgb(255, 255, 0);">Hello</span></p>', '<p><span style="background-color: rgb(255, 255, 0); color: rgb(230, 0, 0);">Hello</span></p>'],
    ['two of its class names', '<p class="ql-align-center ql-indent-1">Hello</p>', '<p class="ql-indent-1 ql-align-center">Hello</p>'],
    ['a list', '<ol><li data-list="bullet"><span class="ql-ui" contenteditable="false"></span>a</li><li data-list="ordered"><span class="ql-ui" contenteditable="false"></span>b</li></ol>'],
    ['blank lines, the last ones too', '<p>a</p><p><br></p><p>b</p><p><br></p><p><br></p>'],
    ['a blank line after a heading', '<h1>a</h1><p><br></p>'],
    ['tabs', '<p>a\tb\t\tc</p>'],
    ['space at the ends of a line, next to bold', '<p> <strong>a</strong> </p><p>  b  </p>'],
  ])('%s', async (_, body, after = body) => {
    const t = await boot({ body });
    await t.dup();
    expect([t.shown(), t.ta.value, t.root.innerHTML]).toEqual([RICH, after, after]);
  });
  test('the same colour spelled another way, the older names for bold, and a bare span', async () => {
    const t = await boot({ body: '<p><span style="color:#e60000">a</span><b>b</b><span>c</span></p>' });
    await t.dup();
    expect([t.shown()[0], t.root.textContent]).toEqual(['richtext', 'abc']);
  });
});

describe('Dup keeps in HTML Code, byte for byte, what Rich Text would drop or rewrite', () => {
  test.each([
    ['a rule', '<p>a</p><hr><p>b</p>'], ['a comment', '<p>a</p><!-- b -->'], ['Outlook’s own markup', '<p>a</p><!--[if mso]><p>b</p><![endif]-->'], ['a comment before it all', '<!-- b --><p>a</p>'],
    ['small print', '<p><small>a</small></p>'], ['a mark', '<p><mark>a</mark></p>'], ['struck out', '<p><del>a</del><ins>b</ins></p>'], ['a button', '<p>a</p><button>b</button>'],
    ['a hand-written list', '<ul><li>a</li></ul>'], ['a line break', '<p>a<br>b</p>'], ['one of two alike', '<p class="ql-align-center">a</p><ol><li><p class="ql-align-center">b</p></li></ol>'],
    ['a declaration Rich Text has no format for', '<p><span style="color: red; line-height: 3">a</span></p>'], ['one no browser knows', '<p><span style="color: red; mso-x: 3">a</span></p>'],
    ['a class name', '<p class="ql-align-center mine">a</p>'], ['a private character', '<p>a&#xE000;b</p>'],
  ])('%s', async (_, body) => {
    const t = await boot({ body });
    await t.dup();
    expect([t.shown(), t.ta.value, t.root.textContent]).toEqual([CODE, body, '']);
    expect(t.seen.toasts).toEqual(['Campaign duplicated — Rich Text cannot hold all of its body, so it is in HTML Code']);
  });
});

test.each([
  ['a list', '<ul> <li>one</li> <li>two</li> </ul>', 2], ['a numbered list', '<ol>\t<li>one</li> <li>two</li> </ol>', 2], ['a quote', '<blockquote> <p>one</p> <p>two</p> </blockquote>', 2],
  ['a section', '<section> <p>one</p> <p>two</p> </section>', 2], ['a div', '<div> <p>one</p> <p>two</p> </div>', 2], ['a list item', '<ul><li> <p>one</p> </li> <li><p>two</p></li></ul>', 2],
  ['an article in a header', '<header> <article> <p>one</p> </article> </header> <footer> <p>two</p> </footer>', 2], ['an aside, which Quill has no name for', '<aside> <p>one</p> <p>two</p> </aside>', 2], ['cells', '<table> <tbody> <tr> <td> <p>one</p> </td> </tr> <tr><td>two</td></tr> </tbody> </table>', 2],
])('space between the blocks of %s makes no lines of its own', async (_, body, lines) => {
  const t = await boot();
  await t.toRich(body);
  expect(t.shown()).toEqual(RICH);
  const all = [...t.root.querySelectorAll('p, li, blockquote')];
  expect([all.map((n) => n.textContent), all.length]).toEqual([['one', 'two'], lines]);
});
test('space between words stays, whatever is around it', async () => {
  const t = await boot();
  await t.toRich('<p><strong>a</strong> <strong>b</strong></p><strong>c</strong> <strong>d</strong><p> </p>');
  expect([...t.root.children].map((n) => n.textContent)).toEqual(['a b', 'c d', ' ']);
});

test('a body Quill would read as a Word document stays out of it, however it is spelled', async () => {
  const word = '<html xmlns:w="urn:schemas-microsoft-com:office:word"><p style="mso-list:l0 level1">a</p>';
  const body = `<form><math><mtext></form><form><mglyph><style></math>\n${word}</style></mglyph></form>`;   // is one on the second reading only
  const t = await boot({ body });
  const convert = jest.spyOn(t.quill.clipboard, 'convert');
  await t.toRich(body);
  expect([t.shown(), t.ta.value, convert.mock.calls.length]).toEqual([CODE, body, 0]);
  await t.toRich(word.replace('<p', '<body><p'));   // read once, the mark is gone before Quill sees it
  expect([t.shown(), convert.mock.calls.length]).toEqual([RICH, 1]);
});

test('a whole document opens in HTML Code as it is, which is no surprise to speak of', async () => {
  const body = '<html><body><p>a</p></body></html>';
  const t = await boot({ body });
  await t.dup();
  expect([t.shown(), t.ta.value, t.seen.toasts]).toEqual([CODE, body, ['Campaign duplicated — select contacts and send']]);
});
test('Dup keeps a hand-written look Rich Text has no format for; the switch, which warns, drops it', async () => {
  const body = '<p style="margin:0 0 16px">Hello</p>';
  let t = await boot({ body });
  await t.dup();
  expect([t.shown(), t.ta.value, t.root.textContent]).toEqual([CODE, body, '']);
  t = await boot();
  await t.toRich(body);
  expect([t.shown(), t.ta.value, t.seen.dialogs]).toEqual([RICH, '<p>Hello</p>', ['Switch to Rich Text?']]);
});
test('an image put in without a look still gets the one that is safe in email', async () => {
  const t = await boot();
  expect(t.seen.Image.create({ src: 'https://a.test/a.png' }).getAttribute('style')).toContain('max-width:100%');
  expect(t.seen.Image.create({ src: 'https://a.test/a.png', style: null }).getAttribute('style')).toContain('max-width:100%');
});

describe('when Rich Text cannot take the body in, it is in HTML Code, whole, and the page says so', () => {
  const PLAIN = '<p>Hello</p><img src=x onerror="window.pwned=1">';
  test.each([
    ['Quill has no reader', PLAIN, (q) => { delete q.clipboard; }],
    ['the reader throws', PLAIN, (q) => { q.clipboard.convert = () => { throw new Error('no'); }; }],
    ['the editor throws', PLAIN, (q) => { const real = q.setContents; q.setContents = (d) => { real(d); if (d.ops) throw new Error('no'); }; }],
    ['a formula', '<p>Hello <span class="ql-formula" data-value="x">x</span></p>', () => {}],
    ['a frame Quill would open', '<p>Hello</p><iframe class="ql-video" src="https://evil.test/"></iframe>', () => {}],
  ])('%s', async (_, body, spoil) => {
    for (const how of ['dup', 'switch']) {
      const t = await boot({ body });
      spoil(t.quill);
      if (how === 'dup') await t.dup(); else await t.toRich(body);
      expect([how, t.shown(), t.ta.value]).toEqual([how, CODE, body]);
      expect(t.seen.toasts.join('|')).toMatch(/Rich Text (?:could not open|cannot hold)/);
      expect(t.seen.rootWrites).toEqual([]);
      expect(t.root.querySelectorAll('img, iframe, script').length).toBe(0);
      expect(t.root.textContent).toBe('');   // no half of it left behind
    }
  });
});

test('a refused test send, or preview, names the body’s own placeholder as text', async () => {
  const t = await boot({}, { testSend: new Error('Unresolved placeholders: {{x <img src=x onerror=1>}}') });
  t.$('c-sender').value = 'ops@firm.test';
  t.$('c-subject').value = 'S';
  t.ta.value = '<p>x</p>';
  await t.w.__test();
  expect(t.seen.toasts).toEqual(Array(2).fill('Unresolved placeholders: {{x &lt;img src=x onerror=1&gt;}}'));
});

// ─── No page writes markup into an editor's own node ─────────────────────────
// On `….root`, on a name given to it, on `quill.container`, or on the node looked up by `.ql-editor`
// or `quill-editor`: innerHTML / outerHTML set in any way of assigning, with a dot or in brackets,
// insertAdjacentHTML and setHTML. Not seen: a node or fragment built elsewhere and put in, a name
// passed on through a function or a second name, a computed property name. js/vendor is not ours.
const MARKUP = String.raw`(?:\s*(?:\?\.|\.)\s*|\s*\[\s*['"\x60])(?:(?:innerHTML|outerHTML)(?:['"\x60]\s*\])?\s*(?:\+|\|\||&&|\?\?)?=(?!=)|(?:insertAdjacentHTML|setHTML(?:Unsafe)?)(?:['"\x60]\s*\])?\s*\()`;
const ROOT = String.raw`(?:(?:\.|\?\.)\s*root|\[\s*['"\x60]root['"\x60]\s*\])`;
const CONTAINER = String.raw`\b\w*(?:[qQ]uill|[eE]ditor)\w*\s*\??\.\s*container\b`;
const LOOKED_UP = String.raw`\(\s*['"\x60][^'"\x60]*(?:\.ql-editor|quill-editor)\b[^'"\x60]*['"\x60]\s*\)`;
function rootSinks(src) {
  const code = src.replace(/<!--[\s\S]*?-->/g, '').replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, '');
  const names = [...code.matchAll(new RegExp(String.raw`([\w$]+)\s*=(?![=>])\s*[\w$.]*${ROOT}\s*(?:[;,\n)]|$)`, 'g'))].map((m) => m[1].replace(/\$/g, '\\$&'));
  const taken = /\{[^{}=]*\broot\b(?:\s*:\s*([\w$]+))?[^{}=]*\}\s*=\s*\w*(?:quill|editor)\w*/gi;
  for (const m of code.matchAll(taken)) names.push((m[1] || 'root').replace(/\$/g, '\\$&'));
  const target = [ROOT, CONTAINER, LOOKED_UP, ...names.map((n) => String.raw`(?<![\w$.])${n}`)].join('|');
  return [...code.matchAll(new RegExp(`(?:${target})${MARKUP}`, 'g'))].map((m) => m[0]);
}
function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'vendor' ? [] : walk(p);
    return /\.(?:html|js)$/.test(e.name) ? [p] : [];
  });
}
describe('no page writes markup into an editor’s own node', () => {
  test('in public/', () => {
    const files = walk(PUBLIC);
    expect(files.length).toBeGreaterThan(100);
    expect(files.flatMap((f) => rootSinks(fs.readFileSync(f, 'utf8')).map((s) => `${path.relative(PUBLIC, f)}: ${s}`))).toEqual([]);
  });
  test.each([
    ['as Dup had it', "if (!asHtml) quill.root.innerHTML = campaign.body || '';"], ['as the switch had it', 'quill.root.innerHTML = htmlEditor.value;'],
    ['added to', 'quillEditor.root.innerHTML += x;'], ['in brackets', "quill.root['innerHTML'] = x;"], ['both in brackets', 'quill["root"]["innerHTML"] = x;'],
    ['outerHTML', 'quill.root.outerHTML = x;'], ['beside it', "quill.root.insertAdjacentHTML('beforeend', x);"], ['maybe', 'quill?.root?.insertAdjacentHTML("beforeend", x);'],
    ['the new setter', 'quill.root.setHTMLUnsafe(x);'], ['under a name', 'const r = quill.root;\nr.innerHTML = x;'], ['taken out', 'const { root } = quill;\nroot.innerHTML = x;'],
    ['if there is none', 'quill.root.innerHTML ||= x;'], ['if it is null', 'quill.root.innerHTML ??= x;'], ['if there is one', 'quill.root.innerHTML &&= x;'],
    ['by its class', "document.querySelector('.ql-editor').innerHTML = x;"], ['by where it was put', "document.getElementById('quill-editor').innerHTML = x;"], ['through the container', 'quill.container.innerHTML = x;'],
    ['taken out under a name', 'const { root: el } = quill;\nel.innerHTML = x;'],
  ])('finds it %s', (_, src) => { expect(rootSinks(src)).toHaveLength(1); });
  test('reading it, comparing it and somebody else’s root are left alone', () => {
    expect(rootSinks("const h = quill.root.innerHTML;\nif (quill.root.innerHTML === h) go();\nroot.innerHTML = '';\nquill.root.replaceChildren();\n// quill.root.innerHTML = x;")).toEqual([]);
  });
});
