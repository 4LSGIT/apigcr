// tests/quillListHtml.test.js
//
// lib/quillListHtml.js: Quill 2's list markup → real lists for mail (LIST1).
// Pure functions: no db, no network. The markup of tests/fixtures/quillLists.json was made by
// the real Quill 2.0.2 (its "made_with" line); how the result LOOKS without Quill's stylesheet
// is tests/quillListHtml.browser.test.js; who calls it is tests/quillListHtml.sends.test.js.
//
// Run:  npx jest tests/quillListHtml.test.js

'use strict';

const { JSDOM } = require('jsdom');
const { quillListsToHtml, quillListsForText, _scan } = require('../lib/quillListHtml');
const CORPUS = require('./fixtures/quillLists.json').cases;

const UI = '<span class="ql-ui" contenteditable="false"></span>';
const li = (kind, text, indent = 0, more = '') => `<li data-list="${kind}"${indent ? ` class="ql-indent-${indent}"` : ''}${more}>${UI}${text}</li>`;
const ol = (...items) => `<ol>${items.join('')}</ol>`;
const conv = quillListsToHtml;

describe('one kind', () => {
  test('bullets become <ul>, ordered stays <ol>; the marker, data-list go', () => {
    expect(conv(ol(li('bullet', 'a'), li('bullet', 'b')))).toBe('<ul><li>a</li><li>b</li></ul>');
    expect(conv(ol(li('ordered', 'a'), li('ordered', 'b')))).toBe('<ol><li>a</li><li>b</li></ol>');
  });

  test('a checklist: ☑ / ☐ in one <ul> with no bullets', () => {
    expect(conv(ol(li('checked', 'done'), li('unchecked', 'open'))))
      .toBe('<ul style="list-style:none"><li>☑ done</li><li>☐ open</li></ul>');
  });

  test('an empty item, and a span that is not an empty Quill marker, stay', () => {
    expect(conv(ol(li('bullet', '<br>')))).toBe('<ul><li><br></li></ul>');
    expect(conv('<ol><li data-list="bullet"><span class="ql-ui">kept</span><span class="x"></span>a</li></ol>'))
      .toBe('<ul><li><span class="ql-ui">kept</span><span class="x"></span>a</li></ul>');
    for (const inner of ['<span class="ql-ui"><</span>', '<span class="ql-ui"><!--c--></span>', '<span class="ql-ui"><br></span>']) {
      expect(conv(`<ol><li data-list="bullet">${inner}</li></ol>`)).toBe(`<ul><li>${inner}</li></ul>`);
    }
  });
});

describe('mixed kinds', () => {
  test('split in order; numbers go on as in the editor', () => {
    expect(conv(ol(li('ordered', '1'), li('bullet', 'x'), li('bullet', 'y'), li('ordered', '2'), li('checked', 'z'), li('ordered', '3'))))
      .toBe('<ol><li>1</li></ol><ul><li>x</li><li>y</li></ul><ol start="2"><li>2</li></ol><ul style="list-style:none"><li>☑ z</li></ul><ol start="3"><li>3</li></ol>');
  });

  test('a sub-list counts from 1 again under the next item, and goes on past a sub-bullet', () => {
    expect(conv(ol(li('ordered', 'A'), li('ordered', 'a', 1), li('bullet', 'dot', 1), li('ordered', 'b', 1), li('ordered', 'B'), li('ordered', 'c', 1))))
      .toBe('<ol><li>A<ol><li>a</li></ol><ul><li>dot</li></ul><ol start="2"><li>b</li></ol></li><li>B<ol><li>c</li></ol></li></ol>');
  });
});

describe('indents', () => {
  test('a sub-list sits inside the item before it, each with its own kind', () => {
    expect(conv(ol(li('ordered', 'a'), li('bullet', 'b', 1), li('ordered', 'c'))))
      .toBe('<ol><li>a<ul><li>b</li></ul></li><li>c</li></ol>');
  });

  test('levels 1 to 8 nest eight deep', () => {
    const src = ol(li('bullet', 'l0'), ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => li('bullet', `l${n}`, n)));
    expect(conv(src)).toBe(`${[0, 1, 2, 3, 4, 5, 6, 7, 8].map((n) => `<ul><li>l${n}`).join('')}${'</li></ul>'.repeat(9)}`);
  });

  test('a jump makes one nested list; coming back part of the way keeps every item', () => {
    expect(conv(ol(li('bullet', 'a'), li('bullet', 'deep', 3), li('bullet', 'mid', 2), li('bullet', 'b'))))
      .toBe('<ul><li>a<ul><li>deep</li></ul><ul><li>mid</li></ul></li><li>b</li></ul>');
    expect(conv(ol(li('bullet', 'deep first', 4), li('bullet', 'flat'))))
      .toBe('<ul><li>deep first</li></ul><ul><li>flat</li></ul>');
  });

  test('only Quill\'s own indent classes count: 0, 9 and 12 are kept as written', () => {
    for (const n of ['0', '9', '-', '12', '1x']) {
      expect(conv(`<ol><li data-list="bullet" class="ql-indent-${n}">a</li></ol>`)).toBe(`<ul><li class="ql-indent-${n}">a</li></ul>`);
    }
  });
});

describe('attributes', () => {
  test('of an item: other classes, style and the rest stay as written', () => {
    expect(conv(`<ol><li style='color:"x"' class="ql-align-center ql-indent-1 k" data-list="bullet" title=t hidden>a</li></ol>`))
      .toBe(`<ul><li style='color:"x"' class="ql-align-center k" title=t hidden>a</li></ul>`);
    // no space where one is needed, or a slash: every other byte is as it was
    expect(conv('<ol ><li title="q"data-list="bullet"id=1 >a</li><li id=2 data-list="bullet"/>b</li></ol >'))
      .toBe('<ul ><li title="q"id=1 >a</li><li id=2 />b</li></ul>');
    expect(conv('<ol><li data-list=bullet class=\'ql-align-right\'>a</li></ol>')).toBe('<ul><li class=\'ql-align-right\'>a</li></ul>');
  });

  test('a quote inside a rewritten class or style cannot end the attribute', () => {
    expect(conv(`<ol style='font:"A"'><li data-list="checked" class='a"b ql-indent-1'>x</li></ol>`))
      .toBe(`<ul style='font:"A";list-style:none'><li class='a"b'>☑ x</li></ul>`);
  });

  test('of the <ol>: its look goes on every list made from it, an id only on the first', () => {
    expect(conv(`<ol id="i" style="color:red" class="c">${li('bullet', 'a')}${li('ordered', 'b')}</ol>`))
      .toBe('<ul id="i" style="color:red" class="c"><li>a</li></ul><ol style="color:red" class="c"><li>b</li></ol>');
    // a list inside an item takes its look from there, and does not count as the first
    expect(conv(`<ol id="i" style="color:red">${li('bullet', 'a')}${li('bullet', 'b', 1)}</ol>`))
      .toBe('<ul id="i" style="color:red"><li>a<ul><li>b</li></ul></li></ul>');
  });
});

describe('what surrounds a list is untouched', () => {
  const A = ol(li('bullet', 'a'));
  const OUT = '<ul><li>a</li></ul>';

  test('several lists, a table cell, a blockquote, odd bytes around them', () => {
    const odd = '<P Class = x  >&nbsp;&amp &lt;b> 1 < 2\r\n\t<br/><img src=x alt="<ol><li data-list=\'bullet\'>q</li></ol>">é\u0000😀</P>';
    const body = (l) => `${odd}${l}<table><tr><td>${l}</td></tr></table>${odd}<blockquote>${l}</blockquote>\n${odd}`;
    expect(conv(body(A))).toBe(body(OUT));
  });

  test('a whole Designer document: every byte outside the list is the same', () => {
    const doc = (l) => `<!doctype html>\n<html xmlns="http://www.w3.org/1999/xhtml"><head><title><ol></title><!--[if mso]><ol><li data-list="bullet">x</li></ol><![endif]-->
<style type="text/css">li[data-list="bullet"]>a{color:red} /* <ol><li data-list="bullet">x</li></ol> */</style></head>
<body style="margin:0;"><!-- yc:footer-slot --><div style='font-family:"Arial"'>${l}</div></body></html>\n`;
    expect(conv(doc(A))).toBe(doc(OUT));
  });

  test('a list written inside a comment, raw text or an attribute is left alone', () => {
    for (const wrap of [['<!-- ', ' -->'], ['<style>', '</style >'], ['<TextArea>', '</TEXTAREA>'], ['<title>', '</title>'], ['<title>', ''], ['<style></stylex>', '</style>'], ['<p title="', '">'], ['<plaintext>', ''], ['<svg><![CDATA[ > ', ']]></svg>']]) {
      const src = `${wrap[0]}${A.replace(/"/g, "'")}${wrap[1]}`;
      expect(conv(src)).toBe(src);
    }
    // and one after each is still found
    expect(conv(`<style>a</STYLE>${A}`)).toBe(`<style>a</STYLE>${OUT}`);
    expect(conv(`<!--><style>a</styles></style><title></title>${A}`)).toBe(`<!--><style>a</styles></style><title></title>${OUT}`);
  });

  test('a pretty-printed list keeps its white space and comments', () => {
    expect(conv('<ol>\n  <li data-list="bullet">a</li>\n  <!-- c --><li data-list="bullet">b</li>\n</ol>'))
      .toBe('<ul>\n  <li>a</li>\n  <!-- c --><li>b</li>\n</ul>');
  });
});

describe('what an item holds is copied as written', () => {
  test.each([
    ['a placeholder', 'Hi {{contacts.contact_fname|default:"a"}}, {{x}}'],
    ['a bare < and entities', 'a < b &lt;i&gt; &amp;&nbsp;&#9786; 1<2 </> x'],
    ['an image and a link', '<a href="https://a.test/?a=1&amp;b=>" target="_blank"><img src="https://a.test/i.png" width="200"></a>'],
    ['formats, a comment, breaks', '<strong>b <em>i</em></strong><!-- </li> --><br>two<br/>'],
    ['a placeholder that brought markup', '<div><p>x</p><table><tr><td>y</td></tr></table></div>'],
  ])('%s', (name, inner) => {
    expect(conv(ol(li('bullet', inner), li('ordered', inner)))).toBe(`<ul><li>${inner}</li></ul><ol><li>${inner}</li></ol>`);
  });
});

describe('returned as it came', () => {
  test('no data-list: the same string', () => {
    for (const s of ['', '<p>x</p>', '<ol><li>a</li></ol>', '<ul><li class="ql-indent-1">a</li></ul>']) {
      expect(conv(s)).toBe(s);
      expect(quillListsForText(s)).toBe(s);
    }
    for (const v of [null, undefined, 7]) expect(conv(v)).toBe(v);
  });

  test.each([
    ['an item without a kind', `<ol>${li('bullet', 'a')}<li>b</li></ol>`],
    ['an unknown kind', '<ol><li data-list="star">a</li></ol>'],
    ['the kind given twice', '<ol><li data-list="bullet" data-list="ordered">a</li></ol>'],
    ['the class given twice', '<ol><li data-list="bullet" class="ql-indent-1" class="k">a</li></ol>'],
    ['a class with no value', '<ol><li data-list="bullet" class>a</li></ol>'],
    ['a style with no value', `<ol style>${li('checked', 'a')}</ol>`],
    ['a style twice on the list', `<ol style="a:b" style="c:d">${li('checked', 'a')}</ol>`],
    ['text between items', `<ol>${li('bullet', 'a')}loose${li('bullet', 'b')}</ol>`],
    ['another tag between items', `<ol>${li('bullet', 'a')}<p>loose</p></ol>`],
    ['a paragraph that names a kind', '<ol><p data-list="bullet">a</li></ol>'],
    ['a tag left open in an item', `<ol>${li('bullet', '<b>a')}</ol>`],
    ['a tag closed that was not opened', `<ol>${li('bullet', 'a</b>')}</ol>`],
    ['crossed tags', `<ol>${li('bullet', '<b><i>a</b></i>')}</ol>`],
    ['a list closed by the wrong tag', `<ol>${li('bullet', 'a')}</ul>`],
    ['an item never closed', '<ol><li data-list="bullet">a'],
    ['a list never closed', `<ol>${li('bullet', 'a')}`],
    ['a tag cut off', `<ol>${li('bullet', 'a')}<li data-list="bullet`],
    ['a comment that never ends', `<ol>${li('bullet', 'a')}<!-- ${li('bullet', 'b')}</ol>`],
    ['a real list inside an item', `<ol>${li('bullet', '<ul><li>x</li></ul>')}</ol>`],
    ['an empty real list inside an item', `<ol>${li('bullet', 'a<ul></ul>')}</ol>`],
    ['raw text inside an item', `<ol>${li('bullet', '<style>a</style>')}</ol>`],
    ['svg inside an item', `<ol>${li('bullet', '<svg><g></g></svg>')}</ol>`],
    ['data-list on something else', '<ul><li data-list="bullet">a</li></ul><p data-list="bullet">b</p>'],
    ['a longer <ol> tag than any list needs', `<ol style="${'a:b;'.repeat(80)}">${li('bullet', 'a')}</ol>`],
  ])('%s', (name, src) => {
    expect(conv(src)).toBe(src);
    expect(quillListsForText(src)).toBe(src);
    expect(_scan(src)).toBe(src);
  });

  test('one bad list does not stop the good ones around it, nor one inside it', () => {
    const good = ol(li('bullet', 'g'));
    const bad = `<ol>${li('bullet', '<b>x')}</ol>`;
    expect(conv(good + bad + good)).toBe(`<ul><li>g</li></ul>${bad}<ul><li>g</li></ul>`);
    expect(conv(`<ol><li>plain ${good}</li></ol>`)).toBe('<ol><li>plain <ul><li>g</li></ul></li></ol>');
  });

  test('converting twice is converting once', () => {
    for (const c of Object.values(CORPUS)) expect(conv(conv(c.html))).toBe(conv(c.html));
  });
});

describe('for the text part', () => {
  test('each item has its own mark, two spaces deeper per indent', () => {
    expect(quillListsForText(`<p>x</p>${ol(li('ordered', 'a'), li('bullet', 'b', 1), li('ordered', 'c'), li('checked', 'd'), li('unchecked', 'e', 2))}<p>y</p>`))
      .toBe('<p>x</p><br><ol><li>1. a</li><li>  - b</li><li>2. c</li><li>☑ d</li><li>    ☐ e</li></ol><p>y</p>');
  });
});

describe('the real editor\'s markup (fixture)', () => {
  const dom = (html) => new JSDOM(`<body>${html}</body>`).window.document;
  const MARK = { checked: '☑ ', unchecked: '☐ ' };

  test('the fixture covers every kind and every indent', () => {
    const all = Object.values(CORPUS).flatMap((c) => c.items);
    expect([...new Set(all.map((i) => i.kind))].sort()).toEqual(['bullet', 'checked', 'ordered', 'unchecked']);
    expect([...new Set(all.map((i) => i.level))].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test.each(Object.keys(CORPUS))('%s: same items in the same order, the right list around each, no Quill list markup left', (name) => {
    const { html, items } = CORPUS[name];
    const out = conv(html);
    expect(out).not.toMatch(/data-list|ql-ui|ql-indent/);
    const d = dom(out);
    const lis = [...d.querySelectorAll('li')];
    // an item's own text: what it holds, less the lists nested in it
    const text = lis.map((l) => { const c = l.cloneNode(true); c.querySelectorAll('ul,ol').forEach((x) => x.remove()); return c.textContent; });
    expect(text).toEqual(items.map((i) => (MARK[i.kind] || '') + i.text));
    expect(lis.map((l) => l.parentNode.tagName)).toEqual(items.map((i) => (i.kind === 'ordered' ? 'OL' : 'UL')));
    // deeper in the editor than the item before it ⇔ inside that item here
    items.forEach((it, i) => { if (i) expect(lis[i - 1].contains(lis[i])).toBe(it.level > items[i - 1].level); });
    // outside its lists: the same bytes
    const outside = (h, tag) => h.replace(new RegExp(`<${tag}[ >][^]*</${tag}>`), '');
    if (name === 'bullet') expect(outside(out, 'ul')).toBe(outside(html, 'ol'));
  });
});

describe('where HTML has its own idea of space', () => {
  test('a vertical tab does not end a tag name, and U+00A0 does not part two classes', () => {
    const src = '<ol><li\vdata-list="bullet">a</li></ol>';
    expect(_scan(src)).toBe(src);
    expect(conv('<ol><li data-list="bullet" class="ql-indent-1\u00a0k">a</li></ol>')).toBe('<ul><li class="ql-indent-1\u00a0k">a</li></ul>');
  });

  test('</style/> ends a style', () => {
    expect(conv(`<style>a</style/>${ol(li('bullet', 'a'))}`)).toBe('<style>a</style/><ul><li>a</li></ul>');
  });
});

describe('linear on hostile input', () => {
  const N = 65000;
  const CASES = {
    'opened lists and items': '<ol><li data-list=bullet>'.repeat(N),
    'opened lists': `${'<ol>'.repeat(N)}data-list`,
    'one list, one-letter items, alternating kinds': `<ol>${'<li data-list=bullet>a</li><li data-list=ordered>b</li>'.repeat(N / 2)}</ol>`,
    'indents up and down': `<ol>${[0, 8, 3, 7, 1].map((n) => li('checked', 'a', n)).join('').repeat(N / 5)}</ol>`,
    'alternating kinds under a styled list': `<ol style="${'a:b;'.repeat(60)}">${'<li data-list=bullet>a</li><li data-list=ordered>b</li>'.repeat(N / 2)}</ol>`,
    'open tags inside an item': `<ol><li data-list=bullet>${'<b>'.repeat(N)}`,
    'lists cut off inside a tag': `${'<ol><li data-list=bullet><a "'.repeat(N)}`,
    'attribute with no end': `${'<ol><li data-list="'.repeat(N)}`,
    'comments that never end': `${'<ol><!--'.repeat(N)}data-list`,
    'raw text that never ends': `${'<title></titl'.repeat(N)}data-list`,
    'raw text ended by a longer name': `<style>${'</stylex>'.repeat(N)}data-list`,
    'attributes on one item': `<ol><li data-list=bullet ${'a '.repeat(N)}>x</li></ol>`,
    'classes on one item': `<ol><li data-list=bullet class="${'ql-indent-1 k '.repeat(N)}">x</li></ol>`,
    'markers in one item': `<ol><li data-list=bullet>${UI.repeat(N)}</li></ol>`,
    'bare <': `<ol><li data-list=bullet>${'<'.repeat(N * 4)}</li></ol>`,
  };
  test.each(Object.keys(CASES))('%s', (name) => {
    const src = CASES[name];
    const t0 = process.hrtime.bigint();
    const out = conv(src);
    const cand = _scan(src);
    quillListsForText(src);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    if (process.env.LIST1_TIMES) process.stderr.write(`${name}: ${src.length} chars, ${ms.toFixed(0)} ms\n`);
    expect(ms).toBeLessThan(2500);
    expect(cand.length).toBeLessThan(src.length * 12 + 100);
    expect([src, cand]).toContain(out);
  });
});
