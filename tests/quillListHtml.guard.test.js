// tests/quillListHtml.guard.test.js
//
// lib/quillListHtml.js must never turn text into markup (LIST1 review, F1): a list that is
// really the value of an attribute, or stands in a comment or raw text, once became live tags.
// Two stages are tested apart: `_scan` (the offset scan's candidate) and quillListsToHtml (the
// candidate judged by a real parser). `flat` below compares two trees with its own walk; it
// shares nothing with the module's judge.
//
// Run:  npx jest tests/quillListHtml.guard.test.js      (LIST1_FUZZ=150000 for the long run)

'use strict';

const parse5 = require('parse5');
const { quillListsToHtml: conv, _scan, _sameButLists: same } = require('../lib/quillListHtml');
const { validateDesign } = require('../lib/emailDesignRules');
const F = require('./helpers/emailDesignFixture');

const kids = (n) => (n.childNodes || []).concat(n.content ? [n.content] : []);
const parse = (html) => parse5.parse(html, { scriptingEnabled: false });
const attr = (n, name) => { const a = (n.attrs || []).find((x) => x.name === name); return a && a.value; };

// Everything but the list containers, in order: texts with the element path and item they are
// in, comments, elements with every attribute, items without data-list and the indent class.
function flat(html) {
  const out = [];
  let items = 0;
  (function walk(n, path, item) {
    for (const c of kids(n)) {
      if (c.nodeName === '#text') {
        const v = c.value.replace(/[☑☐] /g, '');
        if (!v.trim()) continue;
        const last = out[out.length - 1];
        if (last && last[0] === 'T' && last[2] === path && last[3] === item) last[1] += v;
        else out.push(['T', v, path, item]);
      } else if (c.nodeName === '#comment') {
        out.push(['C', c.data, path]);
      } else if (c.tagName === 'ol' || c.tagName === 'ul') {
        walk(c, path, item);
      } else if (c.tagName === 'li') {
        const as = c.attrs.filter((a) => a.name !== 'data-list').map((a) => {
          if (a.name !== 'class') return `${a.name}=${a.value}`;
          const kept = a.value.split(/[\t\n\f\r ]+/).filter((t) => t && !/^ql-indent-[1-8]$/.test(t)).join(' ');
          return kept && `class=${kept}`;
        });
        out.push(['LI', as.filter(Boolean).join('|')]);
        walk(c, path, ++items);
      } else if (!(c.tagName === 'span' && /(^|\s)ql-ui(\s|$)/.test(attr(c, 'class') || '') && !c.childNodes.length)) {
        out.push(['E', c.tagName || c.nodeName, (c.attrs || []).map((a) => `${a.name}=${a.value}`).join('|'), path, item]);
        walk(c, `${path}/${c.tagName}`, item);
      }
    }
  }(parse(html), '', 0));
  return JSON.stringify(out.map((x) => (x[0] === 'T' ? ['T', x[1].replace(/\s+/g, ' ').trim(), x[2], x[3]] : x)));
}

// The images and the event handlers a browser would make of it.
function live(html) {
  let n = 0;
  (function walk(node) {
    for (const c of kids(node)) {
      if (c.tagName === 'img') n++;
      n += (c.attrs || []).filter((a) => a.name.startsWith('on')).length;
      walk(c);
    }
  }(parse(html)));
  return n;
}

const L = '<ol><li data-list=checked>x<img src=x onerror=alert(1)></li></ol>';
const ORDINARY = '<ol><li data-list="bullet">a</li></ol>';

// Each: what the scan alone must also leave alone, because it cannot know where it stands.
const TRAPS = {
  'a comment ended by --!>': `<!-- --!><a title=" -->${L}">t</a>`,
  'style inside svg': `<svg><style><a title="</style>${L}"></a></style></svg>`,
  'title inside math': `<math><title><a title="</title>${L}"></a></title></math>`,
  'style inside select': `<select><style><a title="</style>${L}"></a></style></select>`,
  'style inside frameset': `<frameset><style><a title="</style>${L}"></a></style></frameset>`,
  'a script that opens a script in a comment': `<script><!--<script></script><a title="</script><p title=">${L}">`,
  'noscript, raw text where scripts run': `<noscript><a title="</noscript><p title=">${L}">`,
  'an attribute name that starts with =': '<ol><li data-list="bullet" onclick/="alert(1)">x</li></ol>',
  'a value-less class= on the list': '<ol class=><li data-list="checked">x</li></ol>',
  'a value-less style= on the list': '<ol style=><li data-list="checked">x</li></ol>',
};

describe('text is never made markup', () => {
  test.each(Object.keys(TRAPS))('%s: returned as written, by the scan alone and with the judge', (name) => {
    const src = TRAPS[name];
    expect(_scan(src)).toBe(src);
    expect(conv(src)).toBe(src);
  });

  test('attributes stand as written: a list is never joined to what is beside it', () => {
    expect(conv('<ol class="a"id=1><li data-list="ordered">x</li><li data-list="checked">y</li></ol>'))
      .toBe('<ol class="a"id=1><li>x</li></ol><ul class="a" style="list-style:none"><li>☑ y</li></ul>');
    expect(conv('<ol><li title=q data-list="bullet"id=1>x</li></ol>')).toBe('<ul><li title=q id=1>x</li></ul>');
    const styled = (a, b) => `<ol style="c:d" id="i"><li data-list="${a}">x</li><li data-list="${b}">y</li></ol>`;
    expect(conv(styled('checked', 'bullet'))).toBe('<ul style="c:d;list-style:none" id="i"><li>☑ x</li></ul><ul style="c:d"><li>y</li></ul>');
    expect(conv(styled('bullet', 'checked'))).toBe('<ul style="c:d" id="i"><li>x</li></ul><ul style="c:d;list-style:none"><li>☑ y</li></ul>');
  });
});

describe('the judge refuses a candidate it cannot prove', () => {
  // The scan converts every one of these: it is the parse that says no.
  test.each([
    ['an entity in style that the added text would change', '<ol style="a:b&amp"><li data-list="checked">x</li></ol>'],
    ['an indent class spelled with an entity', '<ol><li data-list="bullet" class="ql-indent-1&#32;k ql-indent-2">x</li></ol>'],
    ['a marker spelled as one but not one to the scan', '<ol><li data-list="bullet"><span class="ql-ui&#32;"></span>x</li></ol>'],
    ['an <svg> anywhere', `<svg></svg>${ORDINARY}`],
    ['a <script> anywhere', `${ORDINARY}<script>1</script>`],
    ['129 elements deep', `${'<div>'.repeat(129)}${ORDINARY}`],
    ['257 attributes on a tag', `<p ${Array.from({ length: 257 }, (_, i) => `a${i}`).join(' ')}>x</p>${ORDINARY}`],
    ['more elements than one parse may make: few written, 22,000 made', `<p>${Array.from({ length: 110 }, (_, i) => `<b a="${i}">`).join('')}${'<p>x'.repeat(200)}</p>${ORDINARY}`],
    ['the same, elements misplaced', `${ORDINARY}${'<!---->'.repeat(6000)}<table>${'<br>'.repeat(5000)}`],
    ['the same, elements moved out of a crossed tag', `${ORDINARY}<b><p>${'<!---->'.repeat(7000)}</b></p>`],
    ['more misplaced text than one parse may look for', `${ORDINARY}${'<!---->'.repeat(3000)}<table>${'x '.repeat(5000)}`],
  ])('%s', (name, src) => {
    expect(_scan(src)).not.toBe(src);
    expect(conv(src)).toBe(src);
  });

  // Pairs written by hand: a body, and what a wrong scan might have made of it.
  const Q = (items) => `<ol id="i" class="c">${items}</ol>`;
  const TWO = '<li data-list="bullet" title="t">a<b class="k">b</b></li><li data-list="ordered" class="ql-indent-1 z">c</li>';
  const RIGHT = '<ul id="i" class="c"><li title="t">a<b class="k">b</b><ol><li class="z">c</li></ol></li></ul>';
  test('the right one is accepted, and so is a number', () => {
    expect(same(Q(TWO), RIGHT)).toBe(true);
    expect(same(Q(TWO), RIGHT.replace('<ol>', '<ol start="2">'))).toBe(true);
    expect(same(Q('<li data-list="checked">a</li>'), '<ul id="i" class="c" style="list-style:none"><li>☑ a</li></ul>')).toBe(true);
  });
  test.each([
    ['a text in an item', 'a<b', 'A<b'],
    ['a tag in an item', '<b class="k">b</b>', '<i class="k">b</i>'],
    ['an attribute in an item', '<b class="k">', '<b class="k" onclick="1">'],
    ['an attribute value in an item', '"k"', '"kk"'],
    ['an element more in an item', '</b>', '</b><img src=x>'],
    ['an element less in an item', '<b class="k">b</b>', 'b'],
    ['an attribute more on an item', 'title="t"', 'title="t" onclick="1"'],
    ['an attribute less on an item', ' title="t"', ''],
    ['the text of a nested item', 'c</li>', 'd</li>'],
    ['the wrong kind of list', '<ol><li class="z">c</li></ol>', '<ul><li class="z">c</li></ul>'],
    ['an attribute on a nested list', '<ol>', '<ol onclick="1">'],
    ['a start that is not a number', '<ol>', '<ol start="2;x">'],
    ['an attribute more on the list', 'id="i"', 'id="i" onclick="1"'],
    ['an attribute less on the list', ' id="i"', ''],
    ['an item more', '</ol>', '<li>d</li></ol>'],
    ['an item less', '<ol><li class="z">c</li></ol>', ''],
    ['an empty list more', '</ol>', '</ol><ul></ul>'],
    ['something between items', '<ol><li', '<ol><!--c--><li'],
    ['an element after the list', '</ul>', '</ul><img src=x>'],
  ])('refused: %s', (name, a, b) => {
    const wrong = RIGHT.replace(a, () => b);
    expect(wrong).not.toBe(RIGHT);
    expect(same(Q(TWO), wrong)).toBe(false);
  });
  test.each([
    ['a comment', '<!-- a -->', '<!-- b -->'],
    ['a text', '<p>a</p>', '<p>b</p>'],
    ['what a template holds', '<template><p>a</p></template>', '<template><p>b</p></template>'],
    ['a doctype', '<!DOCTYPE html>', '<!DOCTYPE other>'],
    ['an element less', '<p>a</p><i></i>', '<p>a</p>'],
    ['an item that keeps its mark in another place', '<ol><li data-list="bullet">a</li></ol>', '<ol><li data-list="ordered">a</li></ol>'],
    ['a comment between items', '<ol><li data-list="bullet">a</li><!--c--></ol>', '<ul><li>a</li><!--d--></ul>'],
  ])('refused outside a list: %s', (name, a, b) => {
    expect(same(a, a)).toBe(true);
    expect(same(a, b)).toBe(false);
  });

  test('a body of 1 MB is converted, one character more is mailed as stored', () => {
    const pad = 1024 * 1024 - ORDINARY.length;
    expect(conv('x'.repeat(pad) + ORDINARY)).toBe(`${'x'.repeat(pad)}<ul><li>a</li></ul>`);
    const over = 'x'.repeat(pad + 1) + ORDINARY;
    expect(conv(over)).toBe(over);
  });

  test('40,000 "<" are parsed, one more is mailed as stored', () => {
    const src = (n) => '< '.repeat(n - 4) + ORDINARY;
    expect(conv(src(40000))).toBe(`${'< '.repeat(39996)}<ul><li>a</li></ul>`);
    expect(conv(src(40001))).toBe(src(40001));
  });

  test('ordinary bodies pass: a template, a table, a doctype, items of every depth', () => {
    const body = (l) => `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd"><html><head><title>t</title><style>a{}</style></head><body><template><p>x</p>${l}</template><table><tr><td>${l}</td></tr></table>${l}</body></html>`;
    expect(conv(body(ORDINARY))).toBe(body('<ul><li>a</li></ul>'));
  });
});

// parse5 looks for a misplaced node among its siblings: seconds per recipient without the caps.
// Each took 4 s or more; the bound is wide for a slow runner.
describe('content misplaced in a table costs no more than any other', () => {
  const LIST = '<ol><li data-list="bullet">x</li></ol>';
  test.each([
    ['495 KB of text and breaks', `${LIST}<table>${'x<br>'.repeat(99000)}`],
    ['200,000 text and breaks', `${LIST}<table>${'x<br>'.repeat(200000)}`],
    ['no element but the table: words beside 39,000 comments', `${LIST}${'<!---->'.repeat(39000)}<table>${'x '.repeat(380000)}`],
  ])('%s', (name, src) => {
    const t0 = process.hrtime.bigint();
    const out = conv(src);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    expect(out).toBe(src);
    expect(ms).toBeLessThan(2000);
  });
});

test('a design that passes the save rules passes them as mailed', () => {
  const verdict = (html) => { try { validateDesign({ design_json: F.design(), html }); return 'ok'; } catch (e) { return e.message; } };
  let accepted = 0;
  for (const part of [ORDINARY, L.replace(' onerror=alert(1)', ''), ...Object.values(TRAPS)]) {
    const html = F.html().replace('</body>', () => `${part}</body>`);
    if (verdict(html) !== 'ok') continue;
    accepted++;
    expect(verdict(conv(html))).toBe('ok');
  }
  expect(accepted).toBeGreaterThan(0);
});

describe('hostile strings', () => {
  const T = ['<ol>', '<ol>', '</ol>', '<li data-list="bullet">', '<li data-list=checked>', '<li data-list="ordered" class="ql-indent-1">', '</li>', '</li>', '</li>', '</li></ol>',
    '<!--', '-->', '--!>', '<svg>', '</svg>', '<math>', '<select>', '</select>', '<style>', '</style>', '<title>', '</title>', '<script>', '</script>', '<script><!--<script>',
    '<span title="', '<span title=\'', '"', '\'', '>', '<img src=x>', 'onclick/="1"', '<li data-list="bullet" a/="1">', '<ol b/="2">', '<span class="ql-ui"></span>', '</span>',
    '<textarea>', '</textarea>', '<ol class=>', 'x', ' '];
  // What parseGuarded lets through, so that the judge's comparison decides and not its refusals.
  const PLAIN = [...T.filter((t) => !/svg|math|select|script/.test(t)), '<p>', '</p>', '<a href=1>', '</a>', '<b>', '</b>', '<table>', '<td>', '</table>', '<template>', '</template>',
    '<noscript>', '</noscript>', '<ol style="a&amp">', '<ol style=>', '<ol style="x">', '<li class="ql-indent-2&#32;k" data-list=ordered>', '<!-->', '<![CDATA[', ']]>', '</p/>', '<button>', '\u0000', '&lt'];
  const WHOLE = '<ol><li data-list=checked>x<img src=x></li></ol>';
  const random = (s) => () => {
    s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const N = Number(process.env.LIST1_FUZZ) || 15000;

  test.each([['the reviewer\'s tokens', T, 21], ['without what the parser guard refuses', PLAIN, 22]])('%s: nothing but lists changes, nothing comes alive', (name, tokens, seed) => {
    const r = random(seed);
    const n = { converted: 0, changed: 0, gained: 0, twice: 0, scanned: 0, scanChanged: 0, scanGained: 0 };
    for (let i = 0; i < N; i++) {
      let s = '';
      const k = 2 + r() * 14;
      for (let j = 0; j < k; j++) s += r() < 0.12 ? WHOLE : tokens[Math.floor(r() * tokens.length)];
      const was = flat(s);
      const cand = _scan(s);
      if (cand !== s) {
        n.scanned++;
        if (flat(cand) !== was) { n.scanChanged++; if (live(cand) > live(s)) n.scanGained++; }
      }
      const out = conv(s);
      if (out === s) continue;
      n.converted++;
      if (conv(out) !== out) n.twice++;
      if (flat(out) !== was) { n.changed++; if (live(out) > live(s)) n.gained++; }
    }
    if (process.env.LIST1_FUZZ) process.stderr.write(`${name}: ${N} strings ${JSON.stringify(n)}\n`);
    expect(n.converted).toBeGreaterThan(N / 100);
    expect(n).toMatchObject({ changed: 0, gained: 0, twice: 0 });
  }, 600000);
});
