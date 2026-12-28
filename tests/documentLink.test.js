/**
 * A staff link to ONE document: lib/shellLinks.documentLink builds
 * `/?document=<id>`, and the shell (public/index.html) opens it with
 * showDocument — which asks for the file's address at that moment and offers
 * it as a link to click. showDocument is the SHIPPED function, cut out of the
 * page by name and run against a recording apiSend and Swal; the boot check
 * that calls it is pinned on the page's own text.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const shellLinks = require('../lib/shellLinks');

const { document } = new JSDOM('<!doctype html><body></body>').window;

const SHELL = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const APP = 'https://app.firm.example';

/** `async function name(…) { … }` as shipped, by brace count. */
function fnSrc(src, name) {
  const at = src.indexOf(`async function ${name}(`);
  if (at < 0 || src.indexOf(`async function ${name}(`, at + 1) >= 0) throw new Error(`${name}: expected exactly one definition`);
  let depth = 0;
  for (let i = src.indexOf('{', at); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1);
  }
  throw new Error(`${name}: unbalanced`);
}

describe('shellLinks.documentLink', () => {
  test('a document id gives /?document=<id>, whatever the base ends with', () => {
    expect(shellLinks.documentLink(APP, 5123)).toBe(`${APP}/?document=5123`);
    expect(shellLinks.documentLink(`${APP}/`, '5123')).toBe(`${APP}/?document=5123`);
    expect(shellLinks.documentLink(APP, '999999999999999')).toBe(`${APP}/?document=999999999999999`);
  });
  test('anything that is not a plain id gives the bare shell, never a broken or a crafted link', () => {
    for (const bad of [null, undefined, '', 0, '0', '05', -1, 5.5, '5&case=1', '5#x', '/Cases/a.pdf', [5], { id: 5 }, true, '1e3', 1e21, '123456789012345678901', '1234567890123456']) {
      expect([String(bad), shellLinks.documentLink(APP, bad)]).toEqual([String(bad), `${APP}/`]);
    }
  });
  test('the shell checks the same shape before it opens anything', () => {
    const shape = '/^[1-9]\\d{0,14}$/';
    expect(SHELL).toContain(`if (params.document && ${shape}.test(params.document)) {\n        showDocument(params.document);`);
    expect(fnSrc(SHELL, 'showDocument')).toContain(`if (!${shape}.test(String(documentID))) {`);
    expect(fs.readFileSync(path.join(__dirname, '..', 'lib', 'shellLinks.js'), 'utf8')).toContain(`const DOCUMENT_ID = ${shape};`);
  });
});

describe('the shell opens a document link (showDocument, as shipped)', () => {
  let calls, fired, answers, showDocument;
  beforeEach(() => {
    calls = []; fired = [];
    answers = {
      '/api/documents/5123': { status: 'success', document: { id: 5123, name: 'Notice <b>of</b> Filing.pdf', path: '/Cases/Doe, <i>Jane</i>/Docket/Notice.pdf' } },
      '/api/documents/5123/view': { status: 'success', url: 'https://dl.storage.example/x?sig=1' },
    };
    const apiSend = async (p, m) => { calls.push(`${m || 'GET'} ${p}`); const a = answers[p]; if (a instanceof Error) throw a; return a; };
    const Swal = { fire: (o) => { fired.push(o); } };
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    showDocument = new Function('apiSend', 'Swal', 'document', 'console', `${fnSrc(SHELL, 'showDocument')}; return showDocument;`)(apiSend, Swal, document, console);
  });

  test('it asks for the file now, by id, and offers a link to click — name and path as text, never as markup', async () => {
    await showDocument('5123');
    expect(calls).toEqual(['GET /api/documents/5123', 'GET /api/documents/5123/view']);
    expect(fired).toHaveLength(1);
    const box = fired[0].html;
    const a = box.querySelector('a.doc-link-open');
    expect([a.getAttribute('href'), a.target, a.rel, a.textContent]).toEqual(['https://dl.storage.example/x?sig=1', '_blank', 'noopener', 'Open document']);
    expect(box.querySelector('.doc-link-name').textContent).toBe('Notice <b>of</b> Filing.pdf');
    expect(box.querySelector('b')).toBeNull();
    expect(box.querySelector('.doc-link-path').textContent).toBe('/Cases/Doe, <i>Jane</i>/Docket/Notice.pdf');
    expect(box.querySelector('i')).toBeNull();
    expect(fired[0].icon).toBeUndefined();
  });

  test('anything that is not a document id is refused before any request', async () => {
    for (const bad of ['', '0', '05', '5/view', '../users', '5?x=1', 'abc', '123456789012345678901', '1234567890123456']) await showDocument(bad);
    expect(calls).toEqual([]);
    expect(fired).toEqual([]);
  });

  test('an address that is not https is never put in the link', async () => {
    for (const url of ['javascript:alert(1)', 'http://dl.storage.example/x', '', null, undefined, { href: 'https://x' }]) {
      fired.length = 0;
      answers['/api/documents/5123/view'] = { status: 'success', url };
      await showDocument(5123);
      expect([String(url), fired[0].icon, typeof fired[0].html]).toEqual([String(url), 'error', 'undefined']);
    }
  });

  test('a document that is gone says so; another failure shows its message as text', async () => {
    for (const status of [404, 410]) {
      fired.length = 0;
      answers['/api/documents/5123'] = Object.assign(new Error('Document not found'), { status });
      await showDocument(5123);
      expect(fired[0]).toMatchObject({ icon: 'error', titleText: 'This document is no longer available' });
    }
    // A removed file keeps its row and the route answers 200: the row's own status says it is gone,
    // and no link is asked for.
    for (const status of ['deleted', 'missing']) {
      fired.length = 0; calls.length = 0;
      answers['/api/documents/5123'] = { status: 'success', document: { name: 'a.pdf', status } };
      await showDocument(5123);
      expect(calls).toEqual(['GET /api/documents/5123']);
      expect(fired[0]).toMatchObject({ icon: 'error', titleText: 'This document is no longer available' });
      expect(fired[0].html).toBeUndefined();
    }
    fired.length = 0;
    answers['/api/documents/5123'] = { status: 'success', document: { name: 'a.pdf', status: 'active' } };
    answers['/api/documents/5123/view'] = Object.assign(new Error('storage: <i>timed out</i>'), { status: 502 });
    await showDocument(5123);
    expect(fired[0]).toMatchObject({ icon: 'error', titleText: 'The document could not be opened', text: 'storage: <i>timed out</i>' });
    expect(fired[0].html).toBeUndefined();
  });

  test('no name on record: the dialog still names the document', async () => {
    answers['/api/documents/5123'] = { status: 'success', document: {} };
    await showDocument(5123);
    expect(fired[0].html.querySelector('.doc-link-name').textContent).toBe('Document 5123');
    expect(fired[0].html.querySelector('.doc-link-path')).toBeNull();
  });
});
