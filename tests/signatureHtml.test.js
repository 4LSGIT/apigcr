// tests/signatureHtml.test.js
//
/**
 * lib/signatureHtml.js — what a stored email signature may hold.
 *
 * The shapes the firm uses pass (scripts/gen_signatures.js's own output, and every tag,
 * attribute, style property and scheme found in the stored ones on 2026-12-27); every way
 * known to make HTML run code, or cover the page, is refused, with a sentence that names
 * the tag or attribute and never repeats a value; and the worst inputs stay cheap: any
 * staff login can send one, and firm-data checks every stored signature on every read.
 */
'use strict';

const { Tokenizer } = require('parse5');
const { checkSignatureHtml, signatureBlocked, guardSignatureRow, MAX_ELEMENTS } = require('../lib/signatureHtml');
const { SIGNATURE_MAX } = require('../lib/signatureValidation');
const { PEOPLE, buildHtml } = require('../scripts/gen_signatures');

const MAX = SIGNATURE_MAX.signature_html;
const refusal = (html) => { const r = checkSignatureHtml(html); return r && r.message; };

// As the live ones are made; the names and numbers are made up.
const LIVE_SHAPE = `<table role="presentation" border="0" cellpadding="0" cellspacing="0" style="border-collapse:collapse;color:#333333;font-family:Calibri,Arial,sans-serif;font-size:11pt;line-height:1.35;">
  <tr>
    <td valign="top" style="padding:0 7px 0 0;border-right:3px solid #1fabf7;">
      <img src="https://www.example.test/logo.png" width="200" height="100" alt="A &amp; B" style="display:block;border:0;width:200px;height:100px;">
    </td>
    <td valign="top" width="18" colspan="2"><div style="font-weight:bold;">Firm</div>One<br>Two
      <a href="tel:+12485550100" style="color:#333333;text-decoration:none;">248</a>
      <a href="mailto:a@example.test">a@example.test</a> <a href="https://example.test/?a=1&amp;b=2">site</a></td>
  </tr>
</table>`;

describe('allowed', () => {
  test.each([
    ['the live shape', LIVE_SHAPE],
    ...Object.entries(PEOPLE).map(([id, p]) => [`gen_signatures ${id}`, buildHtml(p)]),
    ['plain text', 'Jane & Co. 5 < 6'],
    ['upper case tags and attributes', '<TABLE BORDER=0><TR><TD ALIGN=center>x</TD></TR></TABLE>'],
    ['the other tags', '<h1>a</h1><h6 align="left">b</h6><p>c <b>d</b><strong>e</strong><i>f</i><em>g</em><u>h</u><s>i</s><small>j</small><sub>k</sub><sup>l</sup><span lang="he" dir="rtl" title="t">m</span></p><ul><li>n</ul><ol><li>o</ol><blockquote>q</blockquote><center><font color="#333" face="Arial" size="2">r</font></center><hr width="50%" size="1">'],
    ['table parts', '<table width="100%" bgcolor="#fff"><thead><tr><th rowspan="2">a</th></tr></thead><tbody><tr height="4"><td nowrap-free></td></tr></tbody><tfoot></tfoot></table>'.replace(' nowrap-free', '')],
    ['a link that opens a tab', '<a href="http://example.test" target="_blank" rel="noopener">x</a>'],
    ['the same, as mail programs write it', '<a href="https://example.test" target="_BLANK" rel="noopener noreferrer">x</a>'],
    ['web images in a row', '<a href="https://a.test/"><img src="https://a.test/1.png" width="16" height="16" alt="in" style="display:inline;vertical-align:middle"></a> <img src="http://a.test/2.png">'],
    ['background images, each way of writing one', `<td style='background:url( "https://a.test/a(1).png" ), url(http://a.test/b.png), URL(&#39;HTTPS://a.test/c.png&#39;)'>x</td>`],
    ['words that only look like all: or opener', '<a href="https://a.test/" rel="x-opener" style="x-all:1;overflow:visible">x</a>'],
    ['space around an address', '<a href=" \n https://example.test ">x</a>'],
    ['a background image', '<td style="background:url(\'https://example.test/a.png\') no-repeat;background-position:center">x</td>'],
    ['position that stays in its place', '<div style="position: relative !important; top:2px"></div><div style="POSITION:static">x</div>'],
    ['an unclosed element', '<div><p>one<p>two'],
    ['blank', ''], ['white space', ' \n '], ['null', null], ['absent', undefined],
  ])('%s', (_, html) => { expect(checkSignatureHtml(html)).toBeNull(); });
  test('up to the size cap, not past it', () => {
    expect(refusal('x'.repeat(MAX))).toBeNull();
    expect(refusal('x'.repeat(MAX + 1))).toContain(`longer than ${MAX} characters`);
  });
});

const ZW = '\u200b';
/** [what, html, what the sentence must say] */
const ATTACKS = [
  ['script', '<script>alert(1)</script>', '<script>'],
  ['script, upper case, after text', 'x<SCRIPT SRC=https://evil.test/x.js></SCRIPT>', '<script>'],
  ['a stray </script>', 'x</script>', '<script>'],
  ['img onerror', '<img src=x onerror=alert(1)>', '(src)'],
  ['img onerror, a good src', '<img src="https://a.test/x.png" onerror="alert(1)">', '"onerror"'],
  ['mixed case', '<img src="https://a.test" oNeRrOr=alert(1)>', '"onerror"'],
  ['slashes for spaces', '<img/src="https://a.test"/onerror=alert(1)>', '"onerror"'],
  ['newlines and tabs', '<img\n\tsrc="https://a.test"\n\tonerror\n=\nalert(1)>', '"onerror"'],
  ['a quote straight before it', '<div title="a"onclick=alert(1)>x</div>', '"onclick"'],
  ['any on… name', '<div onfuturething=1>x</div>', '"onfuturething"'],
  ['a closing tag with one', '<div>x</div onclick=alert(1)>', '</div>'],
  ['image, the alias of img', '<image src=x onerror=alert(1)>', '<image>'],
  ['svg', '<svg onload=alert(1)>', '<svg>'],
  ['svg style', '<svg><style><img src=x onerror=alert(1)></style></svg>', '<svg>'],
  ['math', '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">', '<math>'],
  ['noscript', '<noscript><p title="</noscript><img src=x onerror=alert(1)>">', '<noscript>'],
  ['the same text with noscript left out', '<p title="</noscript><img src=x onerror=alert(1)>">', '"title"'],
  ['… written as entities', '<p title="&lt;/noscript&gt;&lt;img src=x onerror=alert(1)&gt;">', '"title"'],
  ['iframe srcdoc', '<iframe srcdoc="<script>alert(1)</script>"></iframe>', '<iframe>'],
  ['srcdoc on something allowed', '<div srcdoc="x"></div>', '"srcdoc"'],
  ['object', '<object data="https://a.test"></object>', '<object>'],
  ['embed', '<embed src="https://a.test">', '<embed>'],
  ['base', '<base href="https://evil.test/">', '<base>'],
  ['meta refresh', '<meta http-equiv="refresh" content="0;url=https://evil.test">', '<meta>'],
  ['link', '<link rel=stylesheet href="https://evil.test/x.css">', '<link>'],
  ['style', '<style>body{display:none}</style>', '<style>'],
  ['form', '<form action="https://evil.test"><input name=p></form>', '<form>'],
  ['input', '<input autofocus onfocus=alert(1)>', '<input>'],
  ['button', '<button formaction="javascript:alert(1)">x</button>', '<button>'],
  ['select', '<select><option>x</select>', '<select>'],
  ['textarea', '<textarea></textarea><img src=x onerror=alert(1)>', '<textarea>'],
  ['title', '<title><img src=x></title>', '<title>'],
  ['template', '<template><img src=x onerror=alert(1)></template>', '<template>'],
  ['video', '<video><source onerror=alert(1)></video>', '<video>'],
  ['details', '<details open ontoggle=alert(1)>', '<details>'],
  ['plaintext', '<plaintext>', '<plaintext>'],
  ['a body tag no fragment would keep', '<body onload=alert(1)>x', '<body>'],
  ['an html tag', '<html onclick=alert(1)>x', '<html>'],
  ['a cell with no table, which a parser drops', '<div><td onclick=alert(1)>x</td></div>', '"onclick"'],
  ['a tag of its own', '<x-y>a</x-y>', '<x-y>'],
  ['a comment', 'a<!-- b -->', 'comment'],
  ['an Outlook comment', '<!--[if mso]><img src=x onerror=alert(1)><![endif]-->', 'comment'],
  ['a doctype', '<!DOCTYPE html>x', 'doctype'],
  ['a processing instruction', '<?xml version="1.0"?>', 'comment'],
  ['a tag cut off', 'x<img src="https://a.test" onerror=alert(1) ', 'middle of a tag'],
  ['a tag cut off in its value', 'x<a href="https://a.test', 'middle of a tag'],
  ['a tag barely begun', 'x<', 'middle of a tag'],
  ['the same attribute twice', '<a href="https://a.test" href="javascript:alert(1)">x</a>', 'twice'],
  ['id', '<div id="email-to">x</div>', '"id"'],
  ['class', '<div class="swal2-container">x</div>', '"class"'],
  ['data-*', '<div data-x="1">x</div>', '"data-x"'],
  ['contenteditable', '<a href="https://a.test" contenteditable="false">x</a>', '"contenteditable"'],
  ['a link that takes the shell', '<a href="https://evil.test/login" target="_top" style="-webkit-user-modify:read-only;display:block;height:300px;background:#c00">Session expired. Sign in</a>', 'target="_blank"'],
  ...['_top', '_parent', '_self', 'someFrame', '', ' _blank', '_blank ', '_blan&#107;x'].map((t) => [`target ${JSON.stringify(t)}`, `<a href="https://a.test" target="${t}">x</a>`, 'target="_blank"']),
  ...['opener', 'OPENER', 'noreferrer\topener', 'opener noopener'].map((r) => [`rel ${JSON.stringify(r)}`, `<a href="https://a.test" target="_blank" rel="${r}">x</a>`, 'may not hold opener']),
  ['srcset', '<img srcset="javascript:alert(1)">', '"srcset"'],
  ['background', '<table background="https://a.test/x.png"></table>', '"background"'],
  ['href where it does not belong', '<div href="https://a.test">x</div>', '"href"'],
  ['xlink:href', '<a xlink:href="javascript:alert(1)">x</a>', '"xlink:href"'],
  ...[
    'javascript:alert(1)', 'jAvAsCrIpT:alert(1)', ' javascript:alert(1)', '\u0001javascript:alert(1)', 'java\tscript:alert(1)', 'java\nscript:alert(1)',
    'javascript&colon;alert(1)', '&#106;avascript:alert(1)', '&#x6A;avascript&#58;alert(1)', 'java&#0000009;script:alert(1)', 'java&Tab;script:alert(1)',
    `java${ZW}script:alert(1)`, 'javascript://https://a.test/%0aalert(1)', 'vbscript:msgbox(1)', 'data:text/html,<script>alert(1)</script>'.replace(/[<>]/g, ''),
    'data:text/html;base64,PHNjcmlwdD4=', 'blob:https://a.test/1', 'file:///etc/passwd', '//evil.test', '/api/x', 'x.html', '#top', '', 'https:/api/x', 'https:x', `ht${ZW}tps://a.test`,
  ].map((u) => [`href ${JSON.stringify(u)}`, `<a href="${u}">x</a>`, 'A link (href)']),
  ...['javascript:alert(1)', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:image/png;base64,iVBO', 'cid:logo', 'mailto:a@a.test', 'x', ''].map((u) => [`src ${JSON.stringify(u)}`, `<img src="${u}">`, 'An image address (src)']),
  ...[
    'width:expression(alert(1))', 'width:exp/**/ression(alert(1))', 'width:e\\78 pression(alert(1))', 'background:url(javascript:alert(1))', "background:url( 'JaVaScRiPt:alert(1)' )",
    'background:u\\72l(data:text/html,x)', 'background:url(//evil.test/x)', 'background:url(&quot;data:image/svg+xml,x&quot;)', '@import url(https://evil.test)', 'behavior:url(https://evil.test/x.htc)', '-ms-behavior: none',
    '-moz-binding:none', 'background:image-set("https://a.test/x" 1x)', 'position:fixed;inset:0', 'POSITION : Absolute', 'color:red;position:sticky', 'position:var(--x)', 'pos\\69tion:fixed', 'position:relative;position:fixed', '}position:fixed',
    '-webkit-user-modify:read-only', '-WEBKIT-USER-MODIFY : read-only', 'user-modify:read-only', '-moz-user-modify:read-only', '-webkit-user-modify:read-write-plaintext-only', '-webkit-user-mod\\69 fy:read-only',
    'interactivity:inert', 'color:red;INTERACTIVITY : auto', 'interact\\69vity:inert',
    'all:initial', 'color:red; ALL : unset', '\\61ll:initial', 'all:inherit',
    'background:url(https:/api/x)', 'background:url("https:/api/x")', 'background:url(https:x)', 'background:url("https://a.test)', "background:url('https://a.test/x)", 'background:url(https://a.test', 'background:url("ht tps://a.test/x")',
    `background:url("ht${ZW}tps://a.test/x")`, 'background:url(https://a.test/1),url(http:/api/x)', 'background:u\\72l(https://a.test/x)',
    'color:red/* note */', "font-family:'/*';position:fixed;x:'*/'",
  ].map((css) => [`style ${css}`, `<div style="${css.replace(/"/g, '&quot;')}">x</div>`, 'The style on <div>']),
];
describe('refused', () => {
  test.each(ATTACKS)('%s', (_, html, says) => {
    const r = checkSignatureHtml(html);
    expect(r).toMatchObject({ status: 400, code: 'signature_rejected' });
    expect(r.message).toContain(says);
    expect(r.message).not.toMatch(/alert|evil/);
    // hidden inside something allowed, it is still the first thing found
    expect(refusal(`<table><tr><td>${html}`)).toBe(r.message);
  });
  test('a name that is no name is not repeated', () => {
    expect(refusal('<img"onerror=alert(1)>')).toBe('Signature (HTML) not saved. It has a tag that cannot be read.');
    expect(refusal('<div "alert(1)">')).toBe('Signature (HTML) not saved. <div> has an attribute that cannot be read.');
    expect(refusal(`<${'a'.repeat(5000)}>`).length).toBeLessThan(100);
  });
  test('not text', () => { for (const v of [{}, ['<b>'], 5, true, Buffer.from('x')]) expect(refusal(v)).toContain('It is not text.'); });
  test('nested too deep; too many attributes', () => {
    expect(refusal('<div>'.repeat(100))).toBeNull();
    expect(refusal('<div>'.repeat(200))).toContain('nested more than 128 deep');
    expect(refusal(`<div ${Array.from({ length: 300 }, (_, i) => `a${i}`).join(' ')}>`)).toContain('too many attributes');
  });
});

describe('fails closed', () => {
  test('a parser that throws is a refusal, and says nothing of why', () => {
    const said = jest.spyOn(console, 'error').mockImplementation(() => {});
    const write = jest.spyOn(Tokenizer.prototype, 'write').mockImplementation(() => { throw new TypeError('broken inside'); });
    try {
      expect(checkSignatureHtml(LIVE_SHAPE)).toEqual({ status: 400, code: 'signature_rejected', message: 'Signature (HTML) not saved. It cannot be read.' });
      expect(guardSignatureRow({ signature_html: LIVE_SHAPE })).toEqual({ signature_html: '', signature_blocked: true });
      expect(said).toHaveBeenCalledTimes(2);
    } finally { write.mockRestore(); said.mockRestore(); }
    expect(checkSignatureHtml(LIVE_SHAPE)).toBeNull();
  });
});

describe('a stored row', () => {
  const row = { id: 1, signature_html: LIVE_SHAPE, signature_text: 't' };
  test('that passes, or has none, is served as it is', () => {
    expect(guardSignatureRow(row)).toBe(row);
    expect(guardSignatureRow({ id: 2, signature_html: null }, { raw: true })).toEqual({ id: 2, signature_html: null });
  });
  test('that fails is blank and marked; its text only for an editor', () => {
    const bad = { ...row, signature_html: '<b onclick=x>' };
    expect(signatureBlocked(bad.signature_html)).toBe(true);
    expect(guardSignatureRow(bad)).toEqual({ id: 1, signature_html: '', signature_text: 't', signature_blocked: true });
    expect(guardSignatureRow(bad, { raw: true })).toEqual({ id: 1, signature_html: '', signature_text: 't', signature_blocked: true, signature_html_raw: '<b onclick=x>' });
    expect(bad.signature_html).toBe('<b onclick=x>');
  });
});

describe('cheap at the size cap', () => {
  const BOUND_MS = 400;
  const fill = (unit, before = '', after = '') => before + unit.repeat(Math.floor((MAX - before.length - after.length) / unit.length)) + after;
  const names = (n) => Array.from({ length: n }, (_, i) => `a${i.toString(36)}`).join(' ');
  const distinct = (n) => Array.from({ length: n }, (_, i) => `<b lang=${i}>`).join('');
  test.each([
    ['one tag, 13k attributes', `<div ${names(13000)}>`, false],
    ['many tags at the attribute cap', fill(`<div ${names(250)}></div>`), false],
    ['nested divs', fill('<div>'), false],
    ['divs side by side', fill('<b></b>'), false],
    ['li in a deep list', fill('<li>x', `<ul>${'<div>'.repeat(100)}`), false],
    ['p in deep divs', fill('<p>x', '<div>'.repeat(100)), false],
    ['formatting reopened by every p', fill('<p><b><i><u>'), false],
    ['text thrown out of a table', fill('x<b>y</b>', '<table>'), false],
    ['as many elements as it may make, thrown out of a table', `<table>${'x<b>y</b>'.repeat(1900)}`, true],
    ['as many as it may make, reopened', `<p>${distinct(120)}${'<p>x'.repeat(14)}`, true],
    ['unclosed comment', fill('x', '<!--'), false],
    ['comments', fill('<!---->'), false],
    ['a value that never ends', fill('<', '<div title="'), false],
    ['tag openings', fill('<a'), false],
    ['less-than signs', fill('< '), true],
    ['entities', fill('&amp;', '<div title="', '">'), true],
    ['white space before a scheme', fill(' ', '<a href="', 'x">'), false],
    ['style: url( in url(', fill('url(', '<div style="background:url(https:', ')">'), false],
    ['style: good addresses', fill('url(https://a),', '<div style="background:', '">'), true],
    ['style: quotes that never close', fill('url("https://a', "<div style='background:", "'>"), false],
    ['style: alls', fill('-all:', '<div style="', '">'), true],
    ['style: escapes', fill('\\41 ', '<div style="', '">'), true],
    ['style: positions with no end', fill('position:', '<div style="', '">'), false],
    ['style: good positions', fill('position:static;', '<div style="', '">'), true],
    ['style: near misses', fill('-position:', '<div style="', '">'), true],
  ])('%s', (_, html, ok) => {
    expect(html.length).toBeLessThanOrEqual(MAX);
    const t = process.hrtime.bigint();
    const passed = checkSignatureHtml(html) === null;
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    if (process.env.SIG_TIMES) process.stdout.write(`${ms.toFixed(1)} ms  ${_}\n`);
    expect(passed).toBe(ok);
    expect(ms).toBeLessThan(BOUND_MS);
  });
  // Every <p> opens the 120 <b> before it again. Finished, the first makes 1.9 million
  // elements in 65,535 characters; it has to be stopped, not only refused.
  test.each([
    ['at the size cap', fill('<p>x', `<p>${distinct(120)}`)],
    ['500 times, 3 KB', `<p>${distinct(120)}${'<p>x'.repeat(500)}`],
    // 3,003 made, of which 1,801 are pushed on the parser's stack: the rest are copies made while closing.
    ['copies made while closing', '<b><i><u><s><p>x</b></i></u></s></p>'.repeat(200)],
  ])('elements the parser makes itself: %s', (_, html) => {
    expect(refusal(html)).toContain('too many tags');
    checkSignatureHtml(html);
    const heap = process.memoryUsage().heapUsed;
    const t = process.hrtime.bigint();
    checkSignatureHtml(html);
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    const mb = (process.memoryUsage().heapUsed - heap) / 1048576;
    if (process.env.SIG_TIMES) process.stdout.write(`${ms.toFixed(1)} ms ${mb.toFixed(1)} MB  ${_}\n`);
    expect(ms).toBeLessThan(150);
    expect(mb).toBeLessThan(30);
  });
  test('the cap: that many elements, and not one more', () => {
    expect(refusal('<br>'.repeat(MAX_ELEMENTS - 10))).toBeNull();
    expect(refusal('<br>'.repeat(MAX_ELEMENTS + 1))).toContain('too many tags');
  });
  test('a firm-data read: 23 senders as large as the live ones', () => {
    const t = process.hrtime.bigint();
    for (let i = 0; i < 23; i++) guardSignatureRow({ signature_html: LIVE_SHAPE + LIVE_SHAPE });
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    if (process.env.SIG_TIMES) process.stdout.write(`${ms.toFixed(1)} ms  firm-data, 23 rows of ${2 * LIVE_SHAPE.length} characters\n`);
    expect(ms).toBeLessThan(BOUND_MS);
  });
});
