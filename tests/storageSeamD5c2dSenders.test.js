// tests/storageSeamD5c2dSenders.test.js
//
// storage-seam D5c-2d — the browser's side of a client upload.
//
// 1. THREE SENDERS, ONE RULE. The staff pages send through
//    public/js/yc-upload.js. The two client pages cannot load it — a brand's
//    own host and a portal host serve only the paths on their lists
//    (routes/pageLanding.js) — so public/docReq.html (uploadWithProgress) and
//    public/portal/docs.html (postToDropbox) each carry the rule inline. This
//    suite runs the three over one table of answers and statuses and fails
//    when one of them sends, accepts or refuses differently from the others.
//    Each function is lifted out BY NAME and run with a recording
//    XMLHttpRequest: all three call nothing else.
//
// 2. THE TWO PAGES ON STORAGE THAT HANDS OUT A KEY, driven in jsdom (the
//    harness of tests/clientUploadPages.landed.test.js, with a transport that
//    records the method and the headers): the file goes with the answer's
//    method and exactly its headers, its ticket rides the landed call — which
//    is waited for before the next file starts — and the final call carries
//    every sent file's ticket. A file is shown as uploaded only once the
//    server ACCEPTED its landed call: one that is not accepted is sent once
//    more, and a file still not accepted is the page's "Failed" row and is not
//    in the final call's list. On a Dropbox answer the requests are the ones
//    tests/clientUploadPages.landed.test.js pins, with no new key in any body,
//    and the landed call's answer is not read.
//
// jsdom runs the pages' inline scripts with runScripts:'outside-only'.
//
//   npx jest tests/storageSeamD5c2dSenders.test.js

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const YCUPLOAD = read('public/js/yc-upload.js');
const DOCREQ = read('public/docReq.html');
const PORTAL = read('public/portal/docs.html');
const PORTALJS = read('public/portal/portal.js');

function inlineScript(html) {
  const noComments = html.replace(/<!--[\s\S]*?-->/g, '');
  const inline = [...noComments.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  expect(inline).toHaveLength(1);
  return inline[0];
}

/** `function <name>(…) { … }` out of a script, by brace depth (the functions hold no brace in a string). */
function fnSrc(src, name) {
  const at = src.indexOf(`function ${name}(`);
  if (at < 0 || src.indexOf(`function ${name}(`, at + 1) >= 0) throw new Error(`${name}: expected exactly one definition`);
  let i = src.indexOf('{', src.indexOf(')', at));
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1);
  }
  throw new Error(`${name}: unbalanced`);
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. the three senders
// ─────────────────────────────────────────────────────────────────────────────

/** A sender in a bare context with a recording XMLHttpRequest that answers `status` (or fails the network). */
function harness(build) {
  const seen = [];
  let answer = { status: 200 };
  class XHR {
    constructor() { this.upload = {}; this.status = 0; this.responseText = ''; this.rec = { headers: [] }; seen.push(this.rec); }
    open(method, url) { this.rec.method = method; this.rec.url = url; }
    setRequestHeader(k, v) { this.rec.headers.push([k, v]); }
    send(body) {
      this.rec.body = body;
      setTimeout(() => {
        if (this.upload.onprogress) this.upload.onprogress({ lengthComputable: true, loaded: 1, total: 2 });
        if (answer.network) return this.onerror();
        this.status = answer.status;
        this.responseText = answer.text || '';
        this.onload();
      }, 0);
    }
  }
  const ctx = vm.createContext({ XMLHttpRequest: XHR, Promise, Error, Object, String, Number, Math, JSON, setTimeout });
  const send = build(ctx);
  return {
    seen,
    async run(issued, file, how) {
      seen.length = 0;
      answer = how;
      const progress = [];
      let out;
      try { out = { ok: true, keyed: (await send(issued, file, (p) => progress.push(p))).keyed }; } catch (e) { out = { ok: false }; }
      return { ...out, progress, requests: seen.map((r) => ({ ...r })) };
    },
  };
}

const SENDERS = {
  'public/js/yc-upload.js': () => harness((ctx) => { ctx.window = ctx; vm.runInContext(YCUPLOAD, ctx); return ctx.YCUpload.send; }),
  'public/docReq.html uploadWithProgress': () => harness((ctx) => { vm.runInContext(`${fnSrc(inlineScript(DOCREQ), 'uploadWithProgress')}; this.__send = uploadWithProgress;`, ctx); return ctx.__send; }),
  'public/portal/docs.html postToDropbox': () => harness((ctx) => { vm.runInContext(`${fnSrc(inlineScript(PORTAL), 'postToDropbox')}; this.__send = postToDropbox;`, ctx); return ctx.__send; }),
};

const FILE = { name: 'statement.pdf', size: 1000 };
const DBX = { link: 'https://content.dropboxapi.com/apitul/1/xyz' };
const HEADERS = { 'Content-Type': 'application/pdf', 'x-goog-meta-yc-name': 'statement.pdf', 'x-goog-if-generation-match': '0', 'x-goog-content-length-range': '0,52428800' };
const SIGNED = { link: 'https://bucket.example/doc/k1?X-Goog-Signature=abc', method: 'PUT', headers: HEADERS, max_bytes: 52428800, ticket: 't.s' };

const CASES = [];
for (const status of [199, 200, 201, 204, 299, 300, 403, 412, 500]) {
  CASES.push([`a signed answer, storage says ${status}`, SIGNED, FILE, { status }]);
  CASES.push([`a Dropbox link, Dropbox says ${status}`, DBX, FILE, { status, text: '{"id":"id:X"}' }]);
}
CASES.push(['a signed answer, the network fails', SIGNED, FILE, { network: true }]);
CASES.push(['a Dropbox link, the network fails', DBX, FILE, { network: true }]);
CASES.push(['a signed answer with another method', { ...SIGNED, method: 'POST' }, FILE, { status: 200 }]);
CASES.push(['a signed answer with no headers', { ...SIGNED, headers: undefined }, FILE, { status: 200 }]);
CASES.push(['a signed answer whose headers are text', { ...SIGNED, headers: 'Content-Type: x' }, FILE, { status: 200 }]);
CASES.push(['a file one byte over max_bytes', { ...SIGNED, max_bytes: 999 }, FILE, { status: 200 }]);
CASES.push(['a file of exactly max_bytes', { ...SIGNED, max_bytes: 1000 }, FILE, { status: 200 }]);
CASES.push(['no max_bytes in a signed answer', { ...SIGNED, max_bytes: undefined }, FILE, { status: 200 }]);
CASES.push(['a Dropbox link with a stray max_bytes', { ...DBX, max_bytes: 1 }, FILE, { status: 200 }]);
CASES.push(['a header value that is a number', { ...SIGNED, headers: { 'x-goog-if-generation-match': 0 } }, FILE, { status: 200 }]);

describe('the three senders hold one rule', () => {
  const built = Object.fromEntries(Object.entries(SENDERS).map(([k, make]) => [k, make()]));
  const NAMES = Object.keys(built);

  test('there are three', () => { expect(NAMES).toHaveLength(3); });

  test.each(CASES)('%s', async (_, issued, file, how) => {
    const outs = [];
    for (const n of NAMES) outs.push(await built[n].run(issued, file, how));
    expect(outs[1]).toEqual(outs[0]);
    expect(outs[2]).toEqual(outs[0]);
  });

  // The table above only says the three agree. What they agree ON:
  describe.each(NAMES)('%s', (name) => {
    const s = built[name];
    test('a signed answer: its method, its link, EXACTLY its headers in its order, the file as the body; any 2xx is sent', async () => {
      const r = await s.run(SIGNED, FILE, { status: 201 });
      expect(r).toEqual({ ok: true, keyed: true, progress: [50], requests: [{ method: 'PUT', url: SIGNED.link, headers: Object.entries(HEADERS), body: FILE }] });
      expect((await s.run(SIGNED, FILE, { status: 300 })).ok).toBe(false);
      expect((await s.run(SIGNED, FILE, { status: 199 })).ok).toBe(false);
    });
    test('a Dropbox link: POST, octet-stream and nothing else; 200 only', async () => {
      const r = await s.run(DBX, FILE, { status: 200, text: '{"id":"id:X"}' });
      expect(r).toEqual({ ok: true, keyed: false, progress: [50], requests: [{ method: 'POST', url: DBX.link, headers: [['Content-Type', 'application/octet-stream']], body: FILE }] });
      expect((await s.run(DBX, FILE, { status: 201 })).ok).toBe(false);
    });
    test('a file over max_bytes, or an answer that does not say how to send, opens no request', async () => {
      expect(await s.run({ ...SIGNED, max_bytes: 999 }, FILE, { status: 200 })).toEqual({ ok: false, progress: [], requests: [] });
      expect(await s.run({ ...SIGNED, headers: undefined }, FILE, { status: 200 })).toEqual({ ok: false, progress: [], requests: [] });
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. the pages
// ─────────────────────────────────────────────────────────────────────────────

const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => { try { d.window.close(); } catch (_) { /* noop */ } }); });
const tick = (w, ms) => new Promise((r) => w.setTimeout(r, ms));

/** The storage's side, as the pages drive it. `status(name)` answers each file. */
function installXhr(window, log, status = () => 200) {
  window.XMLHttpRequest = class {
    constructor() { this.upload = {}; this.status = 0; this.h = []; }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(k, v) { this.h.push([k, v]); }
    send(file) {
      log.push({ kind: 'send', method: this.method, url: this.url, headers: this.h, name: file.name });
      window.setTimeout(() => { this.status = status(file.name); this.onload(); }, 1);
    }
  };
}
function installFetch(window, log, routes) {
  window.fetch = async (url, opts = {}) => {
    const u = String(url);
    const entry = { kind: 'fetch', url: u, method: opts.method || 'GET', keepalive: opts.keepalive === true, raw: opts.body || null, body: opts.body ? JSON.parse(opts.body) : null };
    log.push(entry);
    const out = await routes(u, entry);
    return { ok: (out.status || 200) < 400, status: out.status || 200, json: async () => out.json };
  };
}
const file = (window, name, bytes = 'abc') => new window.File([bytes], name, { type: 'application/pdf' });
function setFiles(input, files) { Object.defineProperty(input, 'files', { configurable: true, value: files }); }
async function until(window, pred, ms = 3000) {
  for (let t = 0; t < ms; t += 5) { if (pred()) return; await tick(window, 5); }
  throw new Error('timed out waiting for the page');
}
/** A keyed link answer for the n-th file, or a Dropbox one. */
const answer = (keyed, n, over = {}) => (keyed
  ? { link: `https://bucket.example/doc/k${n}?sig=1`, method: 'PUT', headers: { ...HEADERS }, max_bytes: 52428800, ticket: `ticket-${n}.sig`, ...over }
  : { link: `https://content.dropboxapi.com/up/${n}` });

// `landedStatus(i, name)`: what the server answers the i-th landed call (from 0) of the run.
async function bootDocReq({ keyed = true, status, landedDelay = 0, landedFails = false, landedStatus = () => 200, over = {} } = {}) {
  const dom = new JSDOM(DOCREQ, { url: 'https://app.4lsg.com/docReq.html?case=PVXC1RMM', runScripts: 'outside-only', virtualConsole: new VirtualConsole() });
  DOMS.push(dom);
  const { window } = dom;
  const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  let finals = 0;
  window.Swal = {
    fire(opts) {
      window.__lastSwal = opts;
      if (opts && opts.didOpen) {
        const host = window.document.createElement('div');
        host.innerHTML = opts.html || '';
        window.document.body.appendChild(host);
        window.setTimeout(() => opts.didOpen(), 0);
        return Promise.resolve({ isConfirmed: false });
      }
      if (opts && opts.confirmButtonText === 'Upload More Documents') finals++;
      return Promise.resolve({ isConfirmed: false });
    },
  };
  const log = [];
  installXhr(window, log, status);
  let n = 0;
  let landedSeq = 0;
  installFetch(window, log, async (u, c) => {
    if (u.startsWith('/api/public/docs/')) return { json: { name: 'Jane', items: ['W2'] } };
    if (u === '/api/public/get-upload-link') return { json: answer(keyed, ++n, over) };
    if (u === '/api/public/upload-landed') {
      const st = landedStatus(landedSeq++, c.body.file.name);
      if (landedDelay) await tick(window, landedDelay);
      log.push({ kind: 'landed-answered' });
      if (landedFails) throw new TypeError('Failed to fetch');
      return st === 200 ? { json: { status: 'success' } } : { status: st, json: { status: 'error', message: 'The upload could not be recorded' } };
    }
    if (u === '/api/public/upload-complete') return { json: { status: 'success' } };
    return { status: 404, json: {} };
  });
  window.eval(inlineScript(DOCREQ));
  await tick(window, 20);
  log.length = 0;
  return {
    window, log, errors,
    async run(names, comment = '') {
      setFiles(window.document.getElementById('files'), names.map((x) => file(window, x)));
      window.document.getElementById('client-comment').value = comment;
      const before = finals;
      window.document.getElementById('upload-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
      await until(window, () => finals > before);
    },
  };
}

const CASE_ID = 'AbCdEf12';
const BASE = `/api/portal/cases/${CASE_ID}/docs`;
async function bootPortal({ keyed = true, status, landedDelay = 0, landedFails = false, landedStatus = () => 200 } = {}) {
  const dom = new JSDOM(PORTAL, { url: `https://app.4lsg.com/portal/docs.html?id=${CASE_ID}`, runScripts: 'outside-only', virtualConsole: new VirtualConsole() });
  DOMS.push(dom);
  const { window } = dom;
  window.localStorage.setItem('portal_token', 'test-token');
  window.Element.prototype.scrollIntoView = function () {};
  const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  const log = [];
  installXhr(window, log, status);
  let n = 0;
  let landedSeq = 0;
  installFetch(window, log, async (u, c) => {
    if (u === '/api/portal/branding') return { json: {} };
    if (u === BASE && c.method === 'GET') return { json: { status: 'success', case_id: CASE_ID, has_upload: true, items: [{ id: 7, name: 'Bank statements', status: 'needed' }] } };
    if (u === `${BASE}/upload-link`) return { json: { status: 'success', ...answer(keyed, ++n) } };
    if (u === `${BASE}/upload-landed`) {
      const st = landedStatus(landedSeq++, c.body.file.name);
      if (landedDelay) await tick(window, landedDelay);
      log.push({ kind: 'landed-answered' });
      if (landedFails) throw new TypeError('Failed to fetch');
      return st === 200 ? { json: { status: 'success' } } : { status: st, json: { status: 'error', message: 'The upload could not be recorded' } };
    }
    if (u === `${BASE}/upload-complete`) return { json: { status: 'success' } };
    return { status: 404, json: {} };
  });
  window.eval(PORTALJS);
  window.eval(inlineScript(PORTAL));
  await tick(window, 30);
  log.length = 0;
  return {
    window, log, errors,
    async run(names) {
      window.document.querySelector('button.up[data-item="7"]').click();
      const input = window.document.getElementById('file-input');
      setFiles(input, names.map((x) => file(window, x)));
      const gets = log.filter((c) => c.url === BASE).length;
      input.dispatchEvent(new window.Event('change'));
      await until(window, () => log.filter((c) => c.url === BASE).length > gets);
    },
  };
}

// `rows(window)`: what each file's row shows, in order — [name, 'ok' | 'failed'] (the pages' own existing states).
const PAGES = [
  ['public/docReq.html', bootDocReq, {
    link: '/api/public/get-upload-link', landed: '/api/public/upload-landed', complete: '/api/public/upload-complete',
    rows: (w) => [...w.document.querySelectorAll('[id^="name-"]')].map((el) => [el.textContent.slice(2), el.textContent.startsWith('✓') ? 'ok' : el.textContent.startsWith('✗') && w.document.getElementById(el.id.replace('name-', 'percent-')).textContent === 'Failed' ? 'failed' : '?']),
    names: (body) => body.files,
    said: (w) => w.__lastSwal.html,
  }],
  ['public/portal/docs.html', bootPortal, {
    link: `${BASE}/upload-link`, landed: `${BASE}/upload-landed`, complete: `${BASE}/upload-complete`,
    rows: (w) => [...w.document.querySelectorAll('#progress-list .prog')].map((el) => [el.querySelector('.fname').textContent, el.classList.contains('ok') ? 'ok' : el.classList.contains('err') && el.querySelector('.pct').textContent === 'Failed' ? 'failed' : '?']),
    names: (body) => body.files.map((f) => f.name),
    said: (w) => w.document.getElementById('progress-summary').textContent,
  }],
];
const short = (log, urls) => log.map((c) => {
  if (c.kind === 'send') return `send ${c.name}`;
  if (c.kind === 'landed-answered') return 'landed answered';
  if (c.url === urls.link) return 'link';
  if (c.url === urls.landed) return 'landed';
  if (c.url === urls.complete) return 'complete';
  return null;
}).filter(Boolean);

describe.each(PAGES)('%s on storage that hands out a key', (_, boot, urls) => {
  test('each file goes with the answer\'s method and exactly its headers; its ticket rides the landed call; the final call carries every ticket', async () => {
    const env = await boot();
    await env.run(['a.pdf', 'b.pdf']);
    expect(env.errors).toEqual([]);
    const sends = env.log.filter((c) => c.kind === 'send');
    expect(sends).toEqual([
      { kind: 'send', method: 'PUT', url: 'https://bucket.example/doc/k1?sig=1', headers: Object.entries(HEADERS), name: 'a.pdf' },
      { kind: 'send', method: 'PUT', url: 'https://bucket.example/doc/k2?sig=1', headers: Object.entries(HEADERS), name: 'b.pdf' },
    ]);
    const landed = env.log.filter((c) => c.url === urls.landed);
    expect(landed.map((c) => [c.body.file.name, c.body.ticket, c.keepalive])).toEqual([['a.pdf', 'ticket-1.sig', true], ['b.pdf', 'ticket-2.sig', true]]);
    const complete = env.log.filter((c) => c.url === urls.complete);
    expect(complete).toHaveLength(1);
    expect(complete[0].body.tickets).toEqual(['ticket-1.sig', 'ticket-2.sig']);
    expect(complete[0].body.batch).toBe(landed[0].body.batch);
  });

  test('the landed call is WAITED FOR before the next file\'s link is asked', async () => {
    const env = await boot({ landedDelay: 60 });
    await env.run(['a.pdf', 'a.pdf']);
    expect(short(env.log, urls)).toEqual(['link', 'send a.pdf', 'landed', 'landed answered', 'link', 'send a.pdf', 'landed', 'landed answered', 'complete']);
  });

  test('a file the storage refuses reports nothing and its ticket is not sent; the others are', async () => {
    const env = await boot({ status: (name) => (name === 'bad.pdf' ? 412 : 200) });
    await env.run(['a.pdf', 'bad.pdf', 'b.pdf']);
    expect(env.log.filter((c) => c.url === urls.landed).map((c) => c.body.ticket)).toEqual(['ticket-1.sig', 'ticket-3.sig']);
    expect(env.log.find((c) => c.url === urls.complete).body.tickets).toEqual(['ticket-1.sig', 'ticket-3.sig']);
  });

  test('any 2xx from the storage is a sent file', async () => {
    const env = await boot({ status: () => 201 });
    await env.run(['a.pdf']);
    expect(env.log.find((c) => c.url === urls.complete).body.tickets).toEqual(['ticket-1.sig']);
  });
});

describe.each(PAGES)('%s on storage that hands out a key — "uploaded" is the SERVER\'s word', (_, boot, urls) => {
  const landedOf = (env) => env.log.filter((c) => c.url === urls.landed).map((c) => c.body.file.name);

  test('a landed call the server does not accept is sent ONCE more; still not accepted, the file\'s row is Failed and it is not in the final call\'s list — its ticket still is', async () => {
    const env = await boot({ landedStatus: (i, name) => (name === 'a.pdf' ? 503 : 200) });
    await env.run(['a.pdf', 'b.pdf']);
    expect(env.errors).toEqual([]);
    expect(landedOf(env)).toEqual(['a.pdf', 'a.pdf', 'b.pdf']);                    // exactly two tries, then the next file
    expect(urls.rows(env.window)).toEqual([['a.pdf', 'failed'], ['b.pdf', 'ok']]);
    const complete = env.log.filter((c) => c.url === urls.complete);
    expect(complete).toHaveLength(1);
    expect(urls.names(complete[0].body)).toEqual(['b.pdf']);
    expect(complete[0].body.tickets).toEqual(['ticket-1.sig', 'ticket-2.sig']);
    expect(urls.said(env.window)).toMatch(/1 of 2 files uploaded/);
    // both tries carry the same ticket and the same batch
    const tries = env.log.filter((c) => c.url === urls.landed).slice(0, 2);
    expect(tries.map((c) => [c.body.ticket, c.body.batch])).toEqual([['ticket-1.sig', complete[0].body.batch], ['ticket-1.sig', complete[0].body.batch]]);
  });

  test('not accepted the first time and accepted the second: the file is uploaded', async () => {
    const env = await boot({ landedStatus: (i) => (i === 0 ? 503 : 200) });
    await env.run(['a.pdf', 'b.pdf']);
    expect(landedOf(env)).toEqual(['a.pdf', 'a.pdf', 'b.pdf']);
    expect(urls.rows(env.window)).toEqual([['a.pdf', 'ok'], ['b.pdf', 'ok']]);
    expect(urls.names(env.log.find((c) => c.url === urls.complete).body)).toEqual(['a.pdf', 'b.pdf']);
  });

  test('the second try is waited for before the next file starts', async () => {
    const env = await boot({ landedDelay: 40, landedStatus: (i) => (i === 0 ? 500 : 200) });
    await env.run(['a.pdf', 'b.pdf']);
    expect(short(env.log, urls)).toEqual(['link', 'send a.pdf', 'landed', 'landed answered', 'landed', 'landed answered', 'link', 'send b.pdf', 'landed', 'landed answered', 'complete']);
  });

  test.each([['answers 503', { landedStatus: () => 503 }], ['answers 400', { landedStatus: () => 400 }], ['cannot be reached', { landedFails: true }]])('no file accepted (the server %s): every row Failed, two tries each, and NO final call', async (_n, how) => {
    const env = await boot(how);
    await env.run(['a.pdf', 'b.pdf']);
    expect(env.errors).toEqual([]);
    expect(landedOf(env)).toEqual(['a.pdf', 'a.pdf', 'b.pdf', 'b.pdf']);
    expect(urls.rows(env.window)).toEqual([['a.pdf', 'failed'], ['b.pdf', 'failed']]);
    expect(env.log.filter((c) => c.url === urls.complete)).toEqual([]);
    expect(urls.said(env.window)).toMatch(/0 of 2 files uploaded/);
  });
});

describe.each(PAGES)('%s — accepted() and recorded()', (name) => {
  const src = inlineScript(name.includes('portal') ? PORTAL : DOCREQ);
  const build = (ms = 15000) => {
    const ctx = vm.createContext({ setTimeout, clearTimeout, Promise, LANDED_WAIT_MS: ms });
    expect(src).toMatch(/async function recorded\(report\) \{/);               // fnSrc lifts from `function`
    vm.runInContext(`${fnSrc(src, 'accepted')}; async ${fnSrc(src, 'recorded')}; this.accepted = accepted; this.recorded = recorded;`, ctx);
    return ctx;
  };

  test('one report is waited for LANDED_WAIT_MS (15 s)', () => {
    expect(src).toMatch(/(const|var) LANDED_WAIT_MS = 15000;/);
    expect(fnSrc(src, 'recorded')).toMatch(/accepted\(report\(\), LANDED_WAIT_MS\)/);
  });

  test('accepted: true only for an answer that is ok, in time; never rejects', async () => {
    const { accepted } = build();
    const t0 = Date.now();
    expect(await accepted(Promise.resolve({ ok: true, status: 200 }), 5000)).toBe(true);
    expect(await accepted(Promise.resolve({ ok: false, status: 503 }), 5000)).toBe(false);
    expect(await accepted(Promise.resolve(undefined), 5000)).toBe(false);          // reportLanded's own catch answered nothing
    expect(await accepted(undefined, 5000)).toBe(false);
    expect(await accepted(Promise.reject(new Error('x')), 5000)).toBe(false);
    expect(await accepted(new Promise(() => {}), 30)).toBe(false);                 // never answers: the clock ends it
    expect(await accepted(new Promise((r) => setTimeout(() => r({ ok: true }), 80)), 20)).toBe(false);   // too late is not accepted
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  test('recorded: the report is made at most twice, and not again once it was accepted', async () => {
    const { recorded } = build(30);
    const answers = (list) => { let i = 0; return jest.fn(() => list[i++]); };   // by index: the page's answers in order, not a scripted DB
    let r = answers([Promise.resolve({ ok: true })]);
    expect(await recorded(r)).toBe(true);
    expect(r).toHaveBeenCalledTimes(1);
    r = answers([Promise.resolve({ ok: false }), Promise.resolve({ ok: true })]);
    expect(await recorded(r)).toBe(true);
    expect(r).toHaveBeenCalledTimes(2);
    r = answers([Promise.resolve({ ok: false }), new Promise(() => {}), Promise.resolve({ ok: true })]);
    expect(await recorded(r)).toBe(false);
    expect(r).toHaveBeenCalledTimes(2);
  });
});

describe.each(PAGES)('%s on a Dropbox answer: the requests it always made', (_, boot, urls) => {
  test('POST octet-stream; no ticket in the landed body and no tickets in the final one — not even as a key; the landed call is not waited for', async () => {
    const env = await boot({ keyed: false, landedDelay: 60 });
    await env.run(['a.pdf', 'b.pdf']);
    expect(env.errors).toEqual([]);
    expect(env.log.filter((c) => c.kind === 'send').map((c) => [c.method, c.url, c.headers])).toEqual([
      ['POST', 'https://content.dropboxapi.com/up/1', [['Content-Type', 'application/octet-stream']]],
      ['POST', 'https://content.dropboxapi.com/up/2', [['Content-Type', 'application/octet-stream']]],
    ]);
    for (const c of env.log.filter((x) => x.url === urls.landed)) {
      expect(c.raw).not.toMatch(/ticket/);
      expect(Object.keys(c.body).sort()).toEqual(urls.landed.startsWith('/api/public') ? ['batch', 'case_id', 'comment', 'file'] : ['batch', 'comment', 'file']);
    }
    const complete = env.log.find((c) => c.url === urls.complete);
    expect(complete.raw).not.toMatch(/ticket/);
    // the second link is asked while the first landed call is still out
    const seq = short(env.log, urls);
    expect(seq.slice(0, seq.lastIndexOf('link') + 1)).toEqual(['link', 'send a.pdf', 'landed', 'link']);
  });

  test.each([['answers 503', { landedStatus: () => 503 }], ['cannot be reached', { landedFails: true }]])('the landed call\'s answer is not read: when the server %s the file is uploaded all the same, reported once, and the final call names it', async (_n, how) => {
    const env = await boot({ keyed: false, ...how });
    await env.run(['a.pdf', 'b.pdf']);
    expect(env.errors).toEqual([]);
    expect(env.log.filter((c) => c.url === urls.landed).map((c) => c.body.file.name)).toEqual(['a.pdf', 'b.pdf']);
    expect(urls.rows(env.window)).toEqual([['a.pdf', 'ok'], ['b.pdf', 'ok']]);
    expect(urls.names(env.log.find((c) => c.url === urls.complete).body)).toEqual(['a.pdf', 'b.pdf']);
  });
});

describe('public/docReq.html — the edges', () => {
  test('a file over the answer\'s max_bytes is not sent and is reported as failed', async () => {
    const env = await bootDocReq({ over: { max_bytes: 2 } });
    setFiles(env.window.document.getElementById('files'), [file(env.window, 'big.pdf', 'abcdef')]);
    env.window.document.getElementById('upload-form').dispatchEvent(new env.window.Event('submit', { cancelable: true }));
    await tick(env.window, 80);
    expect(env.log.filter((c) => c.kind === 'send')).toEqual([]);
    expect(env.log.filter((c) => c.url === '/api/public/upload-landed' || c.url === '/api/public/upload-complete')).toEqual([]);
  });
});

describe('where the senders live', () => {
  test('neither client page loads /js/yc-upload.js (its host would not serve it)', () => {
    expect(DOCREQ).not.toMatch(/<script[^>]+yc-upload\.js/);
    expect(PORTAL).not.toMatch(/<script[^>]+yc-upload\.js/);
  });
});
