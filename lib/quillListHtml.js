// lib/quillListHtml.js
//
// Quill 2's list markup → real HTML lists, for mail.
//
//   quillListsToHtml(html)     → the HTML that is mailed
//   quillListsForText(html)    → the same body for an HTML → text converter only: each
//                                item starts with its own mark ("- ", "2. ", "☑ ", "☐ "),
//                                two spaces deeper per indent
//
// WHY: Quill 2 (campaign.html, communicate.html) writes every list as <ol> and puts the
// kind on the item (<li data-list="bullet">) and the depth in a class (ql-indent-N). Only
// Quill's own stylesheet turns that into bullets, check marks and sub-lists; mail has no
// such stylesheet, so a reader sees 1. 2. 3. at one level.
//
// WHAT CHANGES, and nothing else: an <ol> whose every child is
// <li data-list="bullet|ordered|checked|unchecked"> becomes <ul> / <ol> lists.
//   - Consecutive items of one kind share a list; a change of kind starts another. Numbers
//     go on across it as they do in the editor (<ol start="3">).
//   - checked / unchecked: a <ul style="list-style:none"> whose items start with ☑ / ☐.
//   - ql-indent-1 … 8: a list inside the item before it. A jump of several levels makes ONE
//     nested list; a first item that is already indented starts a list of its own.
//   - data-list, the ql-indent class and Quill's empty <span class="ql-ui"> go; every other
//     attribute and class, and what an item holds, are copied as written.
// Every byte outside those lists is returned as it came. A body with no such list, or
// anything unexpected in one (an item without a kind, a tag not closed inside its item, a
// list or raw text inside an item), comes back unchanged: never a throw, never lost content.
//
// NOT a parse and serialize of the document (that rewrites entities, attributes and
// whitespace everywhere): a SCAN with offsets makes a candidate, and a PARSE judges it.
//   scan   follows comments, quoted attributes and raw text (<style>, <title>, …) and stops
//          where it cannot be sure how a browser goes on (a comment with "--!>" in it, raw text
//          after an <svg>, <math>, <select> or <frameset>, a <script> with a comment, <noscript>).
//   parse  sameButLists: parse5's trees of the body and of the candidate must be equal, node by
//          node and attribute by attribute, but for the lists themselves; anything else and the
//          body is returned unchanged. It is what makes the scan's idea of HTML safe to be wrong:
//          a list that is really the text of an attribute or a comment would add a tag or an
//          attribute, and is refused. A body emailDesignRules.parseGuarded refuses (a <script>,
//          <svg>, …, 128 elements deep, 256 attributes on a tag) or over the caps below is not
//          converted either.
// quillListsForText skips the parse: its result is only read by a converter that throws every
// tag away, never as HTML.
//
// COST: the body can be written by any staff login or key and is converted per recipient.
// The scan is linear: a list is read at most twice (an attempt ends at the first <ol> inside
// it), and the one regex over the body only lowercases it. The two parses run only when a list
// was found. They are NOT linear (parse5 is quadratic on content misplaced in a table), so what
// bounds them is the caps: MAX_CHARS, MAX_TAGS, MAX_ELEMENTS, and MAX_SEARCH for that quadratic
// part. Timed in tests/quillListHtml.test.js and tests/quillListHtml.guard.test.js.

'use strict';

const { parseGuarded } = require('./emailDesignRules');

const KINDS = new Set(['bullet', 'ordered', 'checked', 'unchecked']);
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
// Their content is text to an HTML parser: skipped whole between lists, refused inside an item.
const RAW = new Set(['script', 'style', 'title', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes']);
// Refused inside an item: lists (Quill never nests one) and what changes the parser's rules.
const SHIFTS = new Set(['svg', 'math', 'select', 'frameset']);           // inside these the RAW tags are not raw text
const NOT_IN_ITEM = new Set([...RAW, ...SHIFTS, 'ol', 'ul', 'li', 'plaintext', 'noscript', 'template']);
const MAX_OL_TAG = 300;                            // Quill writes a bare <ol>; what a longer tag holds would be copied per list made
const MAX_CHARS = 1024 * 1024;                     // a longer body is mailed as stored: the parses cost too much per recipient
const MAX_ELEMENTS = 20000;                        // elements one parse may make
const MAX_TAGS = 2 * MAX_ELEMENTS;                 // '<' in the body: more is refused before any parse
const MAX_SEARCH = 2e7;                            // siblings one parse may read: see parseGuarded
const MAX_INDENT = 8;                              // Quill's own whitelist: ql-indent-1 … 8
const EVERY_LIST = new Set(['class', 'style', 'dir', 'lang', 'align']);   // of the <ol>'s attributes; the others go on its first list only

const isSpace = (c) => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
const isLetter = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);

// The tag at src[at] === '<' → { name, nameEnd, closing, attrs, end }, or null when it is not
// finished. The caller has seen a letter after '<' or '</'. An attribute is { name, value, from,
// to, valueFrom, valueTo, odd }: offsets, so that it can be copied as written. odd = "name=" with
// no value, or a name that starts with '=': what stands beside one decides how it is read.
function readTag(src, at) {
  const n = src.length;
  let i = at + 1;
  const closing = src.charCodeAt(i) === 47;
  if (closing) i++;
  let s = i;
  let c = src.charCodeAt(i);
  while (i < n && !isSpace(c) && c !== 47 && c !== 62) c = src.charCodeAt(++i);
  const name = src.slice(s, i).toLowerCase();
  const nameEnd = i;
  const attrs = [];
  for (;;) {
    while (i < n && (isSpace(src.charCodeAt(i)) || src.charCodeAt(i) === 47)) i++;
    if (i >= n) return null;
    if (src.charCodeAt(i) === 62) return { name, nameEnd, closing, attrs, end: i + 1 };
    s = i++;                                       // an attribute name may start with '='
    c = src.charCodeAt(i);
    while (i < n && !isSpace(c) && c !== 47 && c !== 62 && c !== 61) c = src.charCodeAt(++i);
    const attr = { name: src.slice(s, i).toLowerCase(), value: '', from: s, to: i, valueFrom: i, valueTo: i, odd: src[s] === '=' };
    while (i < n && isSpace(src.charCodeAt(i))) i++;
    if (src.charCodeAt(i) === 61) {
      i++;
      while (i < n && isSpace(src.charCodeAt(i))) i++;
      const q = src[i];
      if (q === '"' || q === "'") {
        const close = src.indexOf(q, i + 1);
        if (close === -1) return null;
        attr.valueFrom = i + 1;
        attr.valueTo = close;
        i = close + 1;
      } else {
        const v = i;
        c = src.charCodeAt(i);
        while (i < n && !isSpace(c) && c !== 62) c = src.charCodeAt(++i);
        attr.valueFrom = v;
        attr.valueTo = i;
        if (v === i) attr.odd = true;
      }
      attr.value = src.slice(attr.valueFrom, attr.valueTo);
      attr.to = i;
    }
    attrs.push(attr);
  }
}

// What starts at src[at] === '<': { text, end } (not markup), { skip, end } (a comment, a
// doctype), a tag, or null when it never ends.
function readMarkup(src, at) {
  const c = src.charCodeAt(at + 1);
  if (isLetter(c) || (c === 47 && isLetter(src.charCodeAt(at + 2)))) return readTag(src, at);
  if (c !== 33 && c !== 63 && c !== 47) return { text: true, end: at + 1 };
  const comment = src.startsWith('<!--', at);
  if (src.startsWith('<![', at) && src.slice(at + 3, at + 9).toLowerCase() === 'cdata[') return null;
  const e = comment ? src.indexOf('-->', at + 2) : src.indexOf('>', at + 1);   // + 2: '<!-->' is a whole comment
  if (comment && e !== -1 && src.slice(at + 4, e).includes('--!>')) return null;   // a browser ends it there
  return e === -1 ? null : { skip: true, end: e + (comment ? 3 : 1) };
}

// attrs → { byName } for the three this file reads, or null: one is given twice or without a
// value, or any attribute is odd.
function own(attrs) {
  const out = {};
  for (const a of attrs) {
    if (a.odd) return null;
    if (a.name !== 'data-list' && a.name !== 'class' && a.name !== 'style') continue;
    if (out[a.name] || a.valueFrom === a.from + a.name.length) return null;
    out[a.name] = a;
  }
  return out;
}

const words = (v) => v.split(/[\t\n\f\r ]+/).filter(Boolean);

function indentOf(token) {
  if (!token.startsWith('ql-indent-') || token.length !== 11) return 0;
  const d = token.charCodeAt(10) - 48;
  return d >= 1 && d <= MAX_INDENT ? d : 0;
}

// class value → { level, kept }: the depth it gives, and the value without it.
function readClass(value) {
  let level = 0;
  const kept = words(value).filter((t) => { const d = indentOf(t); if (d) level = d; return !d; });
  return { level, kept: level ? kept.join(' ') : value };
}

// One <li …> tag → { kind, level, tag } (tag: as written, less data-list and the indent), or null.
function readItemTag(src, at, t) {
  const mine = own(t.attrs);
  if (!mine || !mine['data-list'] || !KINDS.has(mine['data-list'].value)) return null;
  const cls = mine.class ? readClass(mine.class.value) : { level: 0 };
  let tag = '';
  let copied = at;
  t.attrs.forEach((a, i) => {
    if (a === mine['data-list'] || (a === mine.class && cls.level && !cls.kept)) {
      const c = src.charCodeAt(a.to);              // the space before it goes too, unless what follows needs it
      tag += src.slice(copied, isSpace(c) || c === 62 ? (i ? t.attrs[i - 1].to : t.nameEnd) : a.from);
      copied = a.to;
    } else if (a === mine.class && cls.level) {
      tag += src.slice(copied, a.valueFrom) + cls.kept;
      copied = a.valueTo;
    }
  });
  return { kind: mine['data-list'].value, level: cls.level, tag: tag + src.slice(copied, t.end) };
}

// The list whose <ol …> tag is `ol` → { items: [{ kind, level, tag, gap, body }], tail, end },
// or null: not a Quill list, or not one this file is sure of.
function readList(src, ol) {
  const items = [];
  let i = ol.end;
  for (;;) {
    const from = i;                                // between two items: white space and comments only
    let tag;
    for (;;) {
      while (i < src.length && isSpace(src.charCodeAt(i))) i++;
      if (src[i] !== '<') return null;
      tag = readMarkup(src, i);
      if (!tag || tag.text) return null;
      if (!tag.skip) break;
      i = tag.end;
    }
    const gap = src.slice(from, i);
    if (tag.closing) return tag.name === 'ol' && items.length ? { items, tail: gap, end: tag.end } : null;
    if (tag.name !== 'li') return null;
    const item = readItemTag(src, i, tag);
    if (!item) return null;

    const body = [];
    const open = [];
    let copied = tag.end;
    let marker = -1;                               // where an empty ql-ui span may have started
    i = tag.end;
    for (;;) {
      const lt = src.indexOf('<', i);
      if (lt === -1) return null;
      const t = readMarkup(src, lt);
      if (!t) return null;
      if (t.text || t.skip) { i = t.end; marker = -1; continue; }
      if (t.closing && t.name === 'li') {
        if (open.length) return null;
        body.push(src.slice(copied, lt));
        i = t.end;
        break;
      }
      if (NOT_IN_ITEM.has(t.name)) return null;
      if (t.closing) {
        if (open.pop() !== t.name) return null;
        if (marker !== -1 && lt === i) {
          body.push(src.slice(copied, marker));
          copied = t.end;
        }
        marker = -1;
      } else if (!VOID.has(t.name)) {
        open.push(t.name);
        marker = t.name === 'span' && t.attrs.some((a) => a.name === 'class' && words(a.value).includes('ql-ui')) ? lt : -1;
      } else {
        marker = -1;
      }
      i = t.end;
    }
    items.push({ ...item, gap, body: body.join('') });
  }
}

// The number each ordered item shows, as Quill's stylesheet counts: per level, going on past
// items of another kind, from 1 again after an item of a lower level.
function numberItems(items) {
  const count = new Array(MAX_INDENT + 1).fill(0);
  for (const it of items) {
    count.fill(0, it.level + 1);
    if (it.kind === 'ordered') it.number = ++count[it.level];
  }
}

const MARK = { checked: '☑ ', unchecked: '☐ ' };

const NO_BULLET = 'list-style:none';

// The tag of one list: the <ol>'s own attributes as written (all of them on the first list made
// from it, its look on the others, none on a list inside an item), plus start or NO_BULLET.
function listTag(src, ol, kind, number, place) {
  const name = kind === 'ol' ? '<ol' : '<ul';
  const start = kind === 'ol' && number > 1 ? ` start="${number}"` : '';
  const bare = start || (kind === 'check' ? ` style="${NO_BULLET}"` : '');
  if (place === 'nested') return `${name}${bare}>`;
  const style = kind === 'check' ? ol.attrs.find((a) => a.name === 'style') : null;
  const upTo = (from, a) => (a === style ? `${src.slice(from, a.valueTo)};${NO_BULLET}${src.slice(a.valueTo, a.to)}` : src.slice(from, a.to));
  if (place === 'first') {
    if (style) return name + upTo(ol.nameEnd, style) + src.slice(style.to, ol.end);
    return `${name}${src.slice(ol.nameEnd, ol.end - 1)}${bare}>`;
  }
  return `${name}${ol.attrs.filter((a) => EVERY_LIST.has(a.name)).map((a) => ` ${upTo(a.from, a)}`).join('')}${style ? '' : bare}>`;
}

function writeHtml(list, src, ol) {
  const out = [];
  const open = [];                                 // the lists open now: { level, kind }
  const close = () => { out.push('</li>', open.pop().kind === 'ol' ? '</ol>' : '</ul>'); };
  let roots = 0;
  for (const it of list.items) {
    const kind = it.kind === 'ordered' ? 'ol' : it.kind === 'bullet' ? 'ul' : 'check';
    while (open.length && open[open.length - 1].level > it.level) close();
    let top = open[open.length - 1];
    if (top && top.level === it.level && top.kind !== kind) { close(); top = open[open.length - 1]; }
    if (top && top.level === it.level) {
      out.push('</li>');
    } else {
      out.push(listTag(src, ol, kind, it.number, open.length ? 'nested' : roots++ ? 'later' : 'first'));
      open.push({ level: it.level, kind });
    }
    out.push(it.gap, it.tag, MARK[it.kind] || '', it.body);
  }
  while (open.length > 1) close();
  out.push('</li>', list.tail, open[0].kind === 'ol' ? '</ol>' : '</ul>');
  return out.join('');
}

function writeForText(list, indent) {
  // <br>: the text converters break no line after a heading, and fold three line ends into two.
  return `<br><ol>${list.items.map((it) =>
    `<li>${indent.repeat(it.level)}${it.kind === 'ordered' ? `${it.number}. ` : MARK[it.kind] || '- '}${it.body}</li>`).join('')}</ol>`;
}

// ── the judge ───────────────────────────────────────────────────────────────

const isEl = (n, ...names) => !!n && names.includes(n.tagName) && n.namespaceURI === 'http://www.w3.org/1999/xhtml';
const attrOf = (n, name) => { const a = n.attrs.find((x) => x.name === name); return a && a.value; };
const sameAttrs = (a, b) => a.length === b.length
  && a.every((x, i) => x.name === b[i].name && x.value === b[i].value && x.prefix === b[i].prefix);
const isMarker = (n) => isEl(n, 'span') && !n.childNodes.length && words(attrOf(n, 'class') || '').includes('ql-ui');

// Child nodes inside an item of the body as stored: without Quill's markers, whose two
// neighbours are then one text.
function withoutMarkers(nodes) {
  const out = [];
  for (const n of nodes) {
    if (isMarker(n)) continue;
    const last = out[out.length - 1];
    if (n.nodeName === '#text' && last && last.nodeName === '#text') out[out.length - 1] = { nodeName: '#text', value: last.value + n.value };
    else out.push(n);
  }
  return out;
}

function sameNode(a, b, inItem) {
  if (a.nodeName !== b.nodeName || a.namespaceURI !== b.namespaceURI) return false;
  if (a.value !== b.value || a.data !== b.data) return false;                   // a text; a comment
  if (a.name !== b.name || a.publicId !== b.publicId || a.systemId !== b.systemId) return false;   // a doctype
  if (a.attrs && !sameAttrs(a.attrs, b.attrs)) return false;
  if (a.content && !sameNodes(a.content.childNodes, b.content.childNodes, inItem)) return false;   // <template>
  return !a.childNodes || sameNodes(a.childNodes, b.childNodes, inItem);
}

function sameNodes(as, bs, inItem = false) {
  if (inItem) as = withoutMarkers(as);
  let j = 0;
  for (const a of as) {
    const b = bs[j];
    if (!b) return false;
    const quill = isEl(a, 'ol') && a.childNodes.some((n) => isEl(n, 'li') && attrOf(n, 'data-list') !== undefined);
    // Still marked: this one was left as written.
    if (quill && isEl(b, 'ol', 'ul') && !b.childNodes.some((n) => isEl(n, 'li') && attrOf(n, 'data-list') !== undefined)) {
      j = sameList(a, bs, j);
      if (j === -1) return false;
    } else {
      if (!sameNode(a, b, inItem)) return false;
      j++;
    }
  }
  return j === bs.length;
}

// The stored list `a` against the lists it became, bs[j]… → the index after them, or -1. Both
// are read as one run of items (and of what stands between items) in the order of the text.
function sameList(a, bs, j) {
  const want = a.childNodes;
  let k = 0;
  const run = (list, first, nested) => {
    for (const n of list.childNodes) {
      const w = want[k++];
      if (!w) return false;
      if (!isEl(n, 'li')) { if (!sameNode(w, n)) return false; continue; }
      if (!isEl(w, 'li') || !sameItem(w, n, list)) return false;
    }
    return list.childNodes.length > 0 && sameListAttrs(a, list, first, nested);
  };
  const sameItem = (w, n, list) => {
    const kind = attrOf(w, 'data-list');
    if (!KINDS.has(kind) || list.tagName !== (kind === 'ordered' ? 'ol' : 'ul')) return false;
    const attrs = w.attrs.filter((x) => x.name !== 'data-list')
      .map((x) => (x.name === 'class' ? { ...x, value: readClass(x.value).kept, cut: !readClass(x.value).kept && x.value } : x))
      .filter((x) => !x.cut);
    if (!sameAttrs(attrs, n.attrs)) return false;
    let end = n.childNodes.length;                 // the lists at its end are the items below it
    while (end && isEl(n.childNodes[end - 1], 'ol', 'ul')) end--;
    const had = [...w.childNodes];
    if (MARK[kind]) had.unshift({ nodeName: '#text', value: MARK[kind] });
    if (!sameNodes(had, n.childNodes.slice(0, end), true)) return false;
    return n.childNodes.slice(end).every((l) => run(l, false, true));
  };
  for (let first = true; k < want.length; first = false, j++) {
    if (!isEl(bs[j], 'ol', 'ul') || !run(bs[j], first, false)) return -1;
  }
  return j;
}

function sameListAttrs(a, list, first, nested) {
  const from = nested ? [] : first ? a.attrs : a.attrs.filter((x) => EVERY_LIST.has(x.name));
  if (sameAttrs(from, list.attrs)) return true;
  if (list.tagName === 'ol') {
    const last = list.attrs[list.attrs.length - 1];
    return !!last && last.name === 'start' && /^\d{1,9}$/.test(last.value) && sameAttrs(from, list.attrs.slice(0, -1));
  }
  const styled = from.some((x) => x.name === 'style')
    ? from.map((x) => (x.name === 'style' ? { ...x, value: `${x.value};${NO_BULLET}` } : x)) : [...from, { name: 'style', value: NO_BULLET }];
  return sameAttrs(styled, list.attrs);
}

// Is `after` the body `before` with nothing changed but its Quill lists? Any doubt is a no.
function sameButLists(before, after) {
  try {
    const [a, b] = [before, after].map((x) => parseGuarded(x, false, { maxElements: MAX_ELEMENTS, maxSearch: MAX_SEARCH }));
    return sameNodes(a.childNodes, b.childNodes);
  } catch (_) {
    return false;                                  // refused by the parser's own guards
  }
}

function rewrite(html, write) {
  if (typeof html !== 'string' || !html.includes('data-list')) return html;
  try {
    const out = [];
    let copied = 0;
    let lower = null;
    let shifted = false;
    for (let i = html.indexOf('<'); i !== -1; i = html.indexOf('<', i)) {
      const t = readMarkup(html, i);
      if (!t) break;                               // cut off: the rest is not markup we can read
      const at = i;
      i = t.end;
      if (t.text || t.skip || t.closing) continue;
      if (t.name === 'plaintext' || t.name === 'noscript') break;
      if (SHIFTS.has(t.name)) shifted = true;
      if (RAW.has(t.name)) {
        if (shifted) break;
        if (lower === null) lower = html.replace(/[A-Z]+/g, (m) => m.toLowerCase());   // ASCII only: same length
        const end = `</${t.name}`;
        let e = lower.indexOf(end, i);
        while (e !== -1) {
          const c = lower.charCodeAt(e + end.length);
          if (isSpace(c) || c === 47 || c === 62) break;
          e = lower.indexOf(end, e + 1);
        }
        if (e === -1 || (t.name === 'script' && html.slice(i, e).includes('<!--'))) break;   // its end may be a later one
        i = e;
        continue;
      }
      if (t.name !== 'ol' || t.end - at > MAX_OL_TAG || !own(t.attrs)) continue;
      const list = readList(html, t);
      if (!list) continue;
      numberItems(list.items);
      out.push(html.slice(copied, at), write(list, html, t));
      copied = i = list.end;
    }
    if (!copied) return html;
    out.push(html.slice(copied));
    return out.join('');
  } catch (err) {
    console.warn(`[quill-lists] a body was left as written: ${err && err.message}`);
    return html;
  }
}

function quillListsToHtml(html) {
  if (typeof html !== 'string' || html.length > MAX_CHARS || !html.includes('data-list')) return html;
  let tags = 0;
  for (let i = html.indexOf('<'); i !== -1; i = html.indexOf('<', i + 1)) if (++tags > MAX_TAGS) return html;
  const out = rewrite(html, writeHtml);
  return out === html || sameButLists(html, out) ? out : html;
}
// indent: what one level is written as. A converter that folds spaces needs another kind.
function quillListsForText(html, indent = '  ') { return rewrite(html, (list) => writeForText(list, indent)); }

module.exports = {
  quillListsToHtml, quillListsForText,
  _scan: (html) => rewrite(html, writeHtml), _sameButLists: sameButLists,        // the two stages, for tests
};
