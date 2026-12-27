// tests/signatureSinks.sweep.test.js
//
/**
 * No page writes a stored signature as markup outside a guard.
 *
 * THE RULE. In each file under public/ (vendor/ aside), comments dropped, a statement
 * ends at `;` or at a line break after which a new one starts. `signature_html` is
 * tainted; so is whatever is assigned from something tainted (`const x = …`, `x = …`,
 * `E('box').value = …`; not `!…`, which is a yes or no) or taken out of an object under
 * another name (`const { signature_html: x } = …`, in a parameter too), over and over until nothing
 * is added: a declared name in its own top-level function, anything else in the whole
 * file. A statement that holds
 * something tainted and a markup sink has to be in GUARDED, whose check looks at the
 * page and says the guard is really there.
 *
 * ITS LIMITS. A value handed over as a function's argument, through an object's field under
 * another name, or to another file is not followed. js/signatureBlock.js is the one
 * place a page may hand it to, and it has a test of its own.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const PUBLIC = path.join(__dirname, '..', 'public');
const SINK = /\.(?:innerHTML|outerHTML|srcdoc)\s*\+?=(?!=)|\[\s*['"`](?:innerHTML|outerHTML|srcdoc)['"`]\s*\]\s*\+?=(?!=)|setAttribute\s*\(\s*['"`]srcdoc|insertAdjacentHTML|setHTML(?:Unsafe)?\s*\(|document\.write(?:ln)?\s*\(|dangerouslyPasteHTML|createContextualFragment|parseFromString|\.html\s*\(|\bhtml\s*:/;

/** The opening tag of the element with this id has an empty sandbox: no script, no origin. */
const emptySandbox = (id) => (src) => {
  const tag = new RegExp(`<iframe\\b[^>]*\\bid="${id}"[^>]*>`).exec(src.replace(/<!--[\s\S]*?-->/g, ''));
  return !!tag && / sandbox=""/.test(tag[0]);
};
const GUARDED = [
  { file: 'settings.html', sink: "E('sigPreview').srcdoc", why: 'a sandboxed frame', guard: emptySandbox('sigPreview') },
  { file: 'mailboxAdmin.html', sink: "E('email-sig-preview').srcdoc", why: 'a sandboxed frame', guard: emptySandbox('email-sig-preview') },
];

// { … signature_html: name … } on the receiving side: before `=`, `of`, or as a parameter.
const TAKEN_OUT = /\{[^{}]*\bsignature_html\w*\s*:\s*([\w$]+)[^{}]*\}\s*(?:=(?!=)|of\b|\)\s*(?:=>|\{))/;

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const holds = (text, name) => new RegExp(`(?<![\\w$.])${esc(name)}(?![\\w$])`).test(text);

function statements(src) {
  const code = src.replace(/<!--[\s\S]*?-->/g, '').replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, '');
  // A line that goes on (starts with an operator, or follows an open one) belongs to the one before.
  return code.replace(/([=(,?:&|+])[ \t]*\r?\n\s*/g, '$1 ').replace(/\r?\n\s*(?=[?:.+&|)])/g, ' ').split(/;|\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function findings(src) {
  if (!src.includes('signature_html')) return [];
  // Each top-level function (a `function` at the start of a line) is a place of its own.
  const all = src.split(/^(?=(?:async )?function\b)/m).flatMap((part, at) => statements(part).map((text) => ({ text, at })));
  const tainted = new Map();   // name → where it means that: one place, or everywhere (-1)
  const dirty = (text, at) => text.includes('signature_html') || [...tainted.values()].some((t) => (t.at === -1 || t.at === at) && holds(text, t.name));
  for (let before = -1; before !== tainted.size;) {
    before = tainted.size;
    for (const { text, at } of all) {
      const m = /(?:^|[{(]\s*)((?:const|let|var)\s+)?([\w$]+(?:\('[^']*'\))?(?:\.[\w$]+)*)\s*\+?=(?![=>]|\s*!)([\s\S]*)$/.exec(text);
      const where = m && m[1] ? at : -1;
      if (m && dirty(m[3], at) && !/\.(?:innerHTML|srcdoc|textContent)$/.test(m[2])) tainted.set(`${where} ${m[2]}`, { name: m[2], at: where });
      const out = TAKEN_OUT.exec(text);
      if (out) tainted.set(`${at} ${out[1]}`, { name: out[1], at });
    }
  }
  return all.filter(({ text, at }) => SINK.test(text) && dirty(text, at)).map(({ text }) => text);
}

/** What is wrong in one page: an unlisted sink, or a listed one whose guard is gone. */
function problems(file, src) {
  return findings(src).filter((s) => !GUARDED.some((g) => g.file === file && s.includes(g.sink) && g.guard(src)));
}

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'vendor' ? [] : walk(p);
    return /\.(?:html|js)$/.test(e.name) ? [p] : [];
  });
}
const FILES = walk(PUBLIC).map((p) => [path.relative(PUBLIC, p), fs.readFileSync(p, 'utf8')]);

test('every sink a signature reaches is a guarded one', () => {
  expect(FILES.length).toBeGreaterThan(100);
  expect(FILES.flatMap(([f, src]) => problems(f, src).map((s) => `${f}: ${s.slice(0, 160)}`))).toEqual([]);
});

test('the list has nothing on it that is not there any more', () => {
  for (const g of GUARDED) {
    const src = new Map(FILES).get(g.file);
    expect([g.file, findings(src).some((s) => s.includes(g.sink))]).toEqual([g.file, true]);
  }
});

test('the pages that show it in place hand it to js/signatureBlock.js, loaded after its cleaner', () => {
  for (const [f, call] of [['communicate.html', 'YCSignature.paint(sigBlock, em.signature_html)'], ['campaign.html', 'YCSignature.paint(block, em.signature_html)']]) {
    const src = new Map(FILES).get(f);
    const at = ['<script src="/js/vendor/purify-3.4.16.min.js"></script>', '<script src="/js/signatureBlock.js"></script>', call].map((x) => src.indexOf(x));
    expect([f, at[0] > 0 && at[0] < at[1] && at[1] < at[2]]).toEqual([f, true]);
  }
});

describe('the rule finds what it is for', () => {
  // The three sinks as they stood before the guards (commit 0b9b958).
  test.each([
    ['communicate.html', "const senderSig = () => 1;\n    sigBlock.innerHTML = em.signature_html;\n"],
    ['campaign.html', "  block.innerHTML = em.signature_html;\n"],
    ['settings.html', `<iframe id="sigPreview" title="Signature preview"\n style="width:100%"></iframe>
function _sigPaint() {
  const body = E('sigHtml').value.trim();
  E('sigPreview').srcdoc = body
    ? '<!doctype html><body>' + body + '</body>'
    : 'none';
}
function _sigShowRow(r) {
  E('sigHtml').value = r.signature_html || '';
}`],
  ])('%s as it was', (file, src) => { expect(problems(file, src)).toHaveLength(1); });
  test.each([
    ['through a variable', 'const a = x.signature_html;\nlet b = a + "x";\nel.insertAdjacentHTML("beforeend", b);'],
    ['taken out of the object under another name', 'const { email, signature_html: sh } = em;\nel.innerHTML = sh;'],
    ['the same, with a default', "const { signature_html: sh = '' } = em;\nel.innerHTML = sh;"],
    ['the same, as a parameter', 'const show = ({ signature_html: sh }) => {\n  el.innerHTML = sh;\n};'],
    ['the same, as a function’s parameter', 'function show({ signature_html: sh }) {\n  el.innerHTML = sh;\n}'],
    ['the same, in a loop', 'for (const { signature_html: sh } of all) {\n  el.innerHTML = sh;\n}'],
    ['a property named in brackets', "el['innerHTML'] = em.signature_html;"],
    ['srcdoc in brackets', 'el["srcdoc"] = em.signature_html;'],
    ['srcdoc as an attribute', "el.setAttribute('srcdoc', em.signature_html);"],
    ['into Quill', 'quill.clipboard.dangerouslyPasteHTML(0, em.signature_html);'],
    ['into Quill’s root', 'quill.root.innerHTML += em.signature_html;'],
    ['into a dialog', 'const sig = em.signature_html;\nSwal.fire({ title: "x", html: sig });'],
    ['written out', 'document.write(em.signature_html);'],
    ['on the next line', 'el.innerHTML =\n  em.signature_html;'],
  ])('%s', (_, src) => { expect(problems('new.html', src)).toHaveLength(1); });
  test('a frame that may run scripts is no guard', () => {
    const src = new Map(FILES).get('settings.html');
    expect(problems('settings.html', src)).toEqual([]);
    const open = src.replace('title="Signature preview" sandbox=""', 'title="Signature preview" sandbox="allow-scripts"');
    expect(open).not.toBe(src);
    expect(problems('settings.html', open)).toHaveLength(1);
  });
  test('reading it, asking whether it is there, and other markup are left alone', () => {
    expect(problems('x.html', "const has = !!em.signature_html_x;\nlist.innerHTML = '';\nopt.dataset.s = em.signature_html ? '1' : '0';\nconst out = sig.innerHTML;\nconst body = { signature_html: v };\nlist.innerHTML = v2 + v;\nel.setAttribute('title', em.signature_html);")).toEqual([]);
  });
});
