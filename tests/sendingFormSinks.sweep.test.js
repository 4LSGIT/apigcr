// tests/sendingFormSinks.sweep.test.js
//
/**
 * On the two sending forms, in the video picker they share, and in the dialogs of
 * public/campaign.html, nothing but this code's own text reaches markup unescaped (SIG3).
 *
 * THE RULE, read from the syntax tree. A SINK is a value written to innerHTML / outerHTML /
 * srcdoc, given to insertAdjacentHTML / dangerouslyPasteHTML / document.write, the `html`
 * of a message that is sent (an object with both `to` and `html`), a dialog's
 * `title`, `html` or `footer` (SweetAlert renders all three as markup, and the first two
 * arguments of fire('…', '…') too), or the `html` of a `{ kind: 'html' }` result, which a
 * host page pastes into its editor. What a sink is given must be made only of:
 *   - text written in the code, and numbers worked out by it;
 *   - the page's escape helper called on a value;
 *   - a name or a function of the file whose every value is made of the same.
 * Anything else fails, unless ALLOWED names it and says why.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { parse } = require('@babel/parser');

const PUBLIC = path.join(__dirname, '..', 'public');
const read = (f) => fs.readFileSync(path.join(PUBLIC, f), 'utf8');

// `dialogs`: only the title and the positional arguments of a dialog are looked at.
const PAGES = [
  { file: 'sendingform.html', helper: 'escHtml' },
  { file: 'sendingform-bk.html', helper: 'escHtml' },
  { file: 'js/videoInsert.js', helper: 'esc' },
  { file: 'campaign.html', helper: 'esc', dialogs: true },
];
const ALLOWED = [
  { file: 'sendingform.html', text: 'result.html', why: 'the picker built it (js/videoInsert.js, held to this rule)' },
  { file: 'sendingform-bk.html', text: 'result.html', why: 'the picker built it (js/videoInsert.js, held to this rule)' },
  { file: 'sendingform-bk.html', text: 't.id', why: 'a table’s own row number' },
  { file: 'sendingform-bk.html', text: 'tid', why: 'the same number, from the box’s handler' },
  { file: 'sendingform-bk.html', text: 'new Date().getFullYear()', why: 'a number' },
  ...['sendingform.html', 'sendingform-bk.html'].flatMap((file) => [
    { file, text: 'esc(fname)', why: 'feedbackHtml’s own escaper; tests/sendingform.feedback.test.js runs that function alone' },
    { file, text: 'esc(feedbackLink())', why: 'the same' },
    { file, text: 'await fillFor(action.email_html)', why: 'the message staff wrote in the editor' },
    { file, text: 'ycPaymentOptions.html(payText)', why: 'public/js/paymentOptions.js builds it from the firm’s text and escapes every character (tests/paymentOptions.test.js)' },
  ]),
  { file: 'sendingform-bk.html', text: "encodeURIComponent(caseId || '')", why: 'percent-encoding leaves no quote or bracket for the href in double quotes' },
  { file: 'sendingform-bk.html', text: 'composed.email_html', why: 'routes/api.sending.js built it and escapes there (tests/sendingDocsEmail.test.js)' },
  { file: 'campaign.html', text: 'res.campaignId', why: 'a table’s own row number' },
  { file: 'campaign.html', text: 'res.status', why: 'a status word the server picks' },
  { file: 'campaign.html', text: 'res.jobsRemoved', why: 'a count' },
  { file: 'campaign.html', text: 'designer.id', why: 'a table’s own row number' },
  { file: 'campaign.html', text: 'campaign.campaign_id', why: 'a table’s own row number' },
  { file: 'campaign.html', text: 'campaign.design_id', why: 'a table’s own row number' },
  { file: 'campaign.html', text: 'id', why: 'a table’s own row number' },
];

const code = (f, src) => (f.endsWith('.js') ? src : [...src.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n;\n'));
const isFn = (n) => /Function|ObjectMethod/.test(n.type);
const nameOf = (k) => (k ? k.name || k.value : undefined);

function sweep({ file, helper, dialogs }, src = read(file)) {
  const js = code(file, src);
  const root = parse(js, { sourceType: 'script', allowReturnOutsideFunction: true }).program;
  const up = new Map(), all = [];
  (function walk(n, parent) {
    up.set(n, parent); all.push(n);
    for (const k of Object.keys(n)) {
      if (k === 'loc' || /Comments$/.test(k)) continue;
      for (const c of [].concat(n[k])) if (c && typeof c.type === 'string') walk(c, n);
    }
  })(root, null);
  const text = (n) => js.slice(n.start, n.end);
  const scopes = (n) => { const out = []; for (let p = n; p; p = up.get(p)) if (isFn(p) || p === root) out.push(p); return out; };
  const home = (n) => scopes(n)[0];
  // Names taken out of something else (`{ title } = v`, `for (const v of …)`, `catch (err)`), by place.
  const taken = new Map();
  const take = (at, pattern) => {
    const names = all.filter((i) => i.type === 'Identifier' && i.start >= pattern.start && i.end <= pattern.end).map((i) => i.name);
    taken.set(at, new Set([...(taken.get(at) || []), ...names]));
  };
  for (const n of all) {
    if (n.type === 'VariableDeclarator' && (/Pattern$/.test(n.id.type) || /^For(?:Of|In)Statement$/.test(up.get(up.get(n)).type))) take(home(n), n.id);
    if (n.type === 'CatchClause' && n.param) take(home(n), n.param);
    if (isFn(n)) n.params.filter((p) => /Pattern$|^RestElement$/.test(p.type)).forEach((p) => take(n, p));
  }

  // What the name `n` can hold: the parameter it is, or every value written to it.
  function held(n) {
    for (const s of scopes(n)) {
      if (taken.has(s) && taken.get(s).has(n.name)) return {};
      if (isFn(s) && s.params.some((p) => p.type === 'Identifier' && p.name === n.name)) return { param: s };
      const decl = all.filter((d) => ((d.type === 'VariableDeclarator' && d.id.name === n.name) || (d.type === 'FunctionDeclaration' && d.id.name === n.name)) && home(up.get(d)) === s);
      if (!decl.length) continue;
      const inside = (a) => scopes(a).includes(s);
      const writes = all.filter((a) => a.type === 'AssignmentExpression' && a.left.name === n.name && inside(a)).map((a) => a.right);
      const pushed = all.filter((c) => c.type === 'CallExpression' && c.callee.type === 'MemberExpression' && nameOf(c.callee.property) === 'push' && c.callee.object.name === n.name && inside(c)).flatMap((c) => c.arguments);
      return { values: [...decl.filter((d) => d.init).map((d) => d.init), ...writes, ...pushed], fns: decl.filter(isFn) };
    }
    return {};
  }
  const returns = (fn) => (fn.body.type !== 'BlockStatement' ? [fn.body] : all.filter((r) => r.type === 'ReturnStatement' && r.argument && home(r) === fn).map((r) => r.argument));

  function bad(n, seen = new Set()) {
    if (!n || seen.has(n)) return [];
    seen = new Set(seen).add(n);
    const go = (...xs) => xs.flatMap((x) => bad(x, seen));
    if (ALLOWED.some((a) => a.file === file && a.text === text(n))) return [];
    switch (n.type) {
      case 'StringLiteral': case 'NumericLiteral': case 'NullLiteral': case 'BooleanLiteral': case 'UnaryExpression': case 'UpdateExpression': return [];
      case 'TemplateLiteral': return go(...n.expressions);
      case 'BinaryExpression': return n.operator === '+' ? go(n.left, n.right) : [];
      case 'LogicalExpression': return go(n.left, n.right);
      case 'ConditionalExpression': return go(n.consequent, n.alternate);
      case 'AssignmentExpression': return go(n.right);
      case 'ParenthesizedExpression': return go(n.expression);
      case 'ArrayExpression': return go(...n.elements);
      case 'Identifier': {
        const h = held(n);
        if (h.values && h.values.length) return go(...h.values);
        // `LIST.map(y => …)`: y is whatever LIST holds.
        const call = h.param && up.get(h.param);
        if (call && call.type === 'CallExpression' && call.callee.type === 'MemberExpression' && ['map', 'forEach'].includes(nameOf(call.callee.property)) && h.param.params[0].name === n.name) return go(call.callee.object);
        return [text(n)];
      }
      case 'CallExpression': {
        const c = n.callee;
        if (c.name === helper || text(c).startsWith('Math.') || c.name === 'Number') return [];
        if (c.type === 'MemberExpression' && nameOf(c.property) === 'join') return go(c.object);
        if (c.type === 'MemberExpression' && nameOf(c.property) === 'map' && n.arguments[0] && isFn(n.arguments[0])) return go(...returns(n.arguments[0]));
        const f = c.type === 'Identifier' && held(c).fns;
        if (c.type === 'MemberExpression' && nameOf(c.property) === 'map' && n.arguments[0].type === 'Identifier') {
          const g = held(n.arguments[0]);
          return go(...(g.values || []).filter(isFn).flatMap(returns));
        }
        return f && f.length ? go(...f.flatMap(returns)) : [text(n)];
      }
      default: return [text(n)];
    }
  }

  const sinks = [];
  const sink = (what, n) => sinks.push({ what, n });
  for (const n of all) {
    if (n.type === 'AssignmentExpression' && !dialogs && n.left.type === 'MemberExpression' && /^(?:innerHTML|outerHTML|srcdoc)$/.test(nameOf(n.left.property))) sink(nameOf(n.left.property), n.right);
    if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression') {
      const m = nameOf(n.callee.property);
      if (!dialogs && /^(?:insertAdjacentHTML|dangerouslyPasteHTML|write|writeln|createContextualFragment|parseFromString)$/.test(m)) sink(m, n.arguments[n.arguments.length - 1]);
      if (m === 'fire' || m === 'mixin') {
        if (n.arguments[0] && n.arguments[0].type !== 'ObjectExpression') n.arguments.slice(0, 2).forEach((a) => sink('dialog', a));
        else for (const p of n.arguments[0].properties) if (p.type === 'SpreadElement' || (dialogs ? /^title$/ : /^(?:title|html|footer)$/).test(nameOf(p.key))) sink('dialog', p.type === 'SpreadElement' ? p.argument : p.value);
      }
    }
    if (n.type === 'ObjectExpression' && n.properties.some((p) => nameOf(p.key) === 'kind' && p.value.value === 'html')) sink('result', n.properties.find((p) => nameOf(p.key) === 'html').value);
    if (n.type === 'ObjectExpression' && !dialogs && ['to', 'html'].every((k) => n.properties.some((p) => nameOf(p.key) === k))) sink('mail', n.properties.find((p) => nameOf(p.key) === 'html').value);
  }
  return { sinks, found: sinks.flatMap(({ what, n }) => bad(n).map((b) => `${file} ${what}: ${b}`)), js, all };
}

test.each(PAGES.map((p) => [p.file, p]))('%s: nothing reaches markup unescaped', (_, page) => {
  expect(sweep(page).found).toEqual([]);
});

test('it looks at the sinks there are', () => {
  const seen = Object.fromEntries(PAGES.map((p) => [p.file, sweep(p).sinks.map((s) => s.what)]));
  for (const f of ['sendingform.html', 'sendingform-bk.html']) expect(new Set(seen[f])).toEqual(new Set(['innerHTML', 'dialog', 'dangerouslyPasteHTML', 'mail']));
  expect(new Set(seen['js/videoInsert.js'])).toEqual(new Set(['innerHTML', 'dialog', 'result']));
  expect(seen['js/videoInsert.js'].filter((w) => w === 'result')).toHaveLength(3);
  expect(seen['campaign.html'].length).toBeGreaterThan(60);
});

test('every ALLOWED entry is still needed', () => {
  for (const a of [...ALLOWED]) {
    ALLOWED.splice(ALLOWED.indexOf(a), 1);
    try { expect([a.file, a.text, sweep(PAGES.find((p) => p.file === a.file)).found.length > 0]).toEqual([a.file, a.text, true]); } finally { ALLOWED.push(a); }
  }
});

// A second function of the same name silently wins over the first: that is how the
// bankruptcy form came to put values in attributes through a helper that kept quotes.
test.each(PAGES.map((p) => [p.file, p]))('%s has one escape helper, and it escapes all five', (_, page) => {
  const { js, all } = sweep(page);
  const defs = all.filter((n) => /^(?:FunctionDeclaration|VariableDeclarator)$/.test(n.type) && n.id && n.id.name === page.helper && !/feedbackHtml/.test(js.slice(Math.max(0, n.start - 60), n.start)));
  expect(defs).toHaveLength(1);
  const { JSDOM } = require('jsdom');
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  const def = js.slice(defs[0].start, defs[0].end);
  const out = window.eval(`${defs[0].type === 'VariableDeclarator' ? `const ${def}` : def}; [${page.helper}('&<>"\\'é'), ${page.helper}(null), ${page.helper}(undefined)]`);
  window.close();
  expect([...out]).toEqual(['&amp;&lt;&gt;&quot;&#39;é', '', '']);
});

describe('the rule finds what it is for', () => {
  const page = { file: 'new.html', helper: 'escHtml' };
  const HELPER = 'function escHtml(s) { return s; }\n';
  const run = (js, p = page) => sweep(p, `<script>${HELPER}${js}</script>`).found.length;
  // The lines as they stood at 89f90b1.
  test.each([
    ['the contact card', "let pc = P.a;\nlet html = '';\nhtml += `<div>${pc.contact_name || ''}</div>`;\nbox.innerHTML = html;"],
    ['an error text', 'try { x(); } catch (err) { box.innerHTML = `<p>${err.message}</p>`; }'],
    ['the result dialog', "const ok = [];\nok.push(`SMS → ${r.name}`);\nSwal.fire({ title: 'Sent!', html: ok.map(s => `✅ ${s}`).join('<br>') });"],
    ['a segment’s name in a title', 'Swal.fire({ title: `Archive "${picked.name}"?` });'],
    ['the second argument', "Swal.fire('Error', err.message, 'error');"],
    ['a function that builds a row', "const row = (v) => '<img src=\"' + v.poster + '\">';\nbox.innerHTML = list.map(row).join('');"],
    ['a result for the editor', "function snip(t) { return '<a>' + t + '</a>'; }\nconst r = { kind: 'html', html: snip(v.title) };"],
    ['a name taken out of something, over a constant of the same name', "const title = 'x';\nfunction f(v) { const { title } = v; box.innerHTML = title; }"],
    ['the same in a loop', "const t = 'x';\nfunction f(all) { for (const t of all) box.innerHTML = t; }"],
    ['the same as a parameter', "const t = 'x';\nconst f = ({ t }) => { box.innerHTML = t; };"],
    ['the same in a catch', "const e = 'x';\nfunction f() { try { g(); } catch (e) { box.innerHTML = e; } }"],
    ['a message that is sent', 'const r = P.r;\nsend(url, withSig({ from: f, to: r.email, html: `<p>Hi ${r.fname},</p>` }));'],
    ['a paste', 'quill.clipboard.dangerouslyPasteHTML(0, v.title);'],
  ])('%s', (_, js) => { expect(run(js)).toBe(1); });
  test('and leaves the escaped forms, constants and `text:` alone', () => {
    expect(run("const YEARS = [];\nfor (let y = 5; y > 1; y--) YEARS.push(y);\nbox.innerHTML = YEARS.map(y => `<i>${y}</i>`).join('');\nbox.innerHTML = `<p>${escHtml(err.message)}</p>`;\nSwal.fire({ title: 'x', text: err.message });")).toBe(0);
  });
  test('a dialog-only page is held to its dialogs', () => {
    expect(run('box.innerHTML = v.x;', { ...page, dialogs: true })).toBe(0);
    expect(run('Swal.fire({ title: v.x });', { ...page, dialogs: true })).toBe(1);
  });
});
