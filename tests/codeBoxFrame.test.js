// tests/codeBoxFrame.test.js
//
// The sealed code frame's document (lib/codeBoxFrame.js) as the REAL router
// (routes/api.codeBox.js) serves it over HTTP: the headers that lock it, and
// the policy's script hash recomputed from the served bytes. What the policy
// does in a browser is tests/codeBoxSealed.browser.test.js.

'use strict';

process.env.JWT_SECRET = 'code-box-frame-test-secret';
process.env.JWT_VERSION = '1';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');

const router = require('../routes/api.codeBox');
const frame = require('../lib/codeBoxFrame');

function get(pathname, method = 'GET') {
  const app = express();
  app.use((req, _res, next) => { req.db = { query: async () => { throw new Error('the frame route must not query'); } }; next(); });
  app.use(router);
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: pathname }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => server.close(() => resolve({ status: res.statusCode, headers: res.headers, raw: res.rawHeaders, body: Buffer.concat(chunks) })));
      });
      req.on('error', (e) => server.close(() => reject(e)));
      req.end();
    });
  });
}

describe('GET /code-box/frame', () => {
  test('is served with no login, as HTML, with every locking header, once each', async () => {
    const r = await get('/code-box/frame');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    expect(r.headers['set-cookie']).toBeUndefined();
    const names = r.raw.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase());
    expect(names.filter((n) => n === 'content-security-policy')).toHaveLength(1);
    expect(names).not.toContain('content-security-policy-report-only');
  });

  test('the policy: nothing loads, one script by hash, blob workers, sandboxed, framed by this origin only', async () => {
    const r = await get('/code-box/frame');
    const csp = r.headers['content-security-policy'];
    const directives = csp.split(';').map((d) => d.trim().split(/\s+/));
    expect(directives.map((d) => d[0])).toEqual(['default-src', 'script-src', 'worker-src', 'sandbox', 'frame-ancestors']);
    const by = Object.fromEntries(directives.map((d) => [d[0], d.slice(1)]));
    expect(by['default-src']).toEqual(["'none'"]);
    expect(by['script-src']).toHaveLength(1);
    expect(by['script-src'][0]).toMatch(/^'sha256-[A-Za-z0-9+/]{43}='$/);
    expect(by['worker-src']).toEqual(['blob:']);
    expect(by.sandbox).toEqual(['allow-scripts']);
    expect(by['frame-ancestors']).toEqual(["'self'"]);
    expect(csp).not.toMatch(/unsafe-inline|unsafe-eval|unsafe-hashes|strict-dynamic|wasm-unsafe-eval|\*|https?:|data:/);
  });

  test('the hash in the policy is the SHA-256 of the one inline script, byte for byte as served', async () => {
    const r = await get('/code-box/frame');
    const html = r.body.toString('utf8');
    const open = '<script>', close = '</script>';
    expect(html.split(open)).toHaveLength(2);
    expect(html.toLowerCase().split('<script')).toHaveLength(2);       // no second script element in any spelling
    expect(html.toLowerCase().split('</script')).toHaveLength(2);
    const script = html.slice(html.indexOf(open) + open.length, html.indexOf(close));
    const hash = crypto.createHash('sha256').update(Buffer.from(script, 'utf8')).digest('base64');
    expect(r.headers['content-security-policy']).toContain("script-src 'sha256-" + hash + "';");
    expect(hash).toBe(frame.FRAME.hash);
    expect(r.body.equals(Buffer.from(frame.FRAME.html, 'utf8'))).toBe(true);
    // nothing else in the document can run or load: no handler attribute, no element that fetches
    expect(html.replace(script, '')).toBe('<!doctype html><html><head><meta charset="utf-8"><title>Sealed code</title></head><body><script></script></body></html>');
  });

  test('the served script is the two repo files, and parses', () => {
    const prelude = fs.readFileSync(path.join(__dirname, '..', 'views', 'codeBoxFrame', 'prelude.js'), 'utf8');
    const tpl = fs.readFileSync(path.join(__dirname, '..', 'views', 'codeBoxFrame', 'boot.js'), 'utf8');
    expect(() => new Function(frame.FRAME.boot)).not.toThrow();      // compile only, never called
    expect(() => new Function(prelude)).not.toThrow();
    expect(frame.FRAME.boot).not.toContain('__PRELUDE_JSON__');
    expect(frame.FRAME.boot).not.toContain('__LINES_BEFORE__');
    // the prelude rides as one string literal whose value is the file
    const lit = frame.FRAME.boot.slice(frame.FRAME.boot.indexOf('var PRELUDE = ') + 14, frame.FRAME.boot.indexOf(';\n  var LINES_BEFORE'));
    expect(JSON.parse(lit)).toBe(prelude);
    expect(lit).not.toContain('<');
    expect(tpl.replace('__PRELUDE_JSON__', () => lit).replace('__LINES_BEFORE__', () => String(frame.FRAME.linesBefore))).toBe(frame.FRAME.boot);
    // the line a worker error reports is counted from the snippet's own first line
    const before = prelude + '\n__boxMain(async function(apiSend, ask, console){\n';
    expect(frame.FRAME.linesBefore).toBe(before.split('\n').length - 1);
    expect(frame.FRAME.boot).toContain("'\\n__boxMain(async function(apiSend, ask, console){\\n'");
  });

  test('a build whose bootstrap could end its own script element is refused', () => {
    const real = fs.readFileSync;
    const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((p, ...rest) => {
      const s = real(p, ...rest);
      return String(p).endsWith(path.join('codeBoxFrame', 'boot.js')) ? s + '\n// </script>' : s;
    });
    try { expect(() => frame._build()).toThrow(/would end its own script element/); } finally { spy.mockRestore(); }
    // and a `<` in the prelude cannot: it is written as an escape
    const spy2 = jest.spyOn(fs, 'readFileSync').mockImplementation((p, ...rest) => {
      const s = real(p, ...rest);
      return String(p).endsWith(path.join('codeBoxFrame', 'prelude.js')) ? s + '\n// </script><!--' : s;
    });
    try {
      const b = frame._build();
      expect(b.boot).not.toMatch(/<\/script|<!--/i);
      expect(b.hash).not.toBe(frame.FRAME.hash);
      expect(b.csp).toContain(b.hash);
    } finally { spy2.mockRestore(); }
  });

  test('only GET at that exact path: no POST, no sub-path, no file of the frame as a script', async () => {
    expect((await get('/code-box/frame', 'POST')).status).toBe(404);
    expect((await get('/code-box/frame/boot.js')).status).toBe(404);
    expect((await get('/code-box/prelude.js')).status).toBe(404);
    // views/ is not under the static root
    expect(fs.existsSync(path.join(__dirname, '..', 'public', 'codeBoxFrame'))).toBe(false);
    expect(path.relative(path.join(__dirname, '..', 'public'), path.join(__dirname, '..', 'views', 'codeBoxFrame')).startsWith('..')).toBe(true);
  });

  test('the host names the same path (one constant on each side)', () => {
    const host = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'ycSealedBox.js'), 'utf8');
    expect(frame.FRAME_PATH).toBe('/code-box/frame');
    expect(host.split("'/code-box/frame'")).toHaveLength(2);
    expect(host).toContain("var FRAME_URL = '/code-box/frame';");
  });
});

// The bootstrap itself, the built text (FRAME.boot) run in a bare vm whose Worker,
// Blob, URL and parent are recording stand-ins. The real thing in a real browser
// is tests/codeBoxSealed.browser.test.js; these pin the two guards a browser run
// cannot tell apart from the frame's lock.
describe('the bootstrap: whose message it obeys, and how often', () => {
  const vm = require('vm');
  function frameRealm() {
    const workers = [], posted = [];
    let onMessage = null;
    const parent = { postMessage: (m, o) => { posted.push([m, o]); } };
    function Worker(url) { this.url = url; this.sent = []; this.terminated = false; workers.push(this); }
    Worker.prototype.postMessage = function (m, t) { this.sent.push([m, t]); };
    Worker.prototype.terminate = function () { this.terminated = true; };
    const blobs = [];
    function Blob(parts, opts) { this.text = parts.join(''); this.type = opts && opts.type; blobs.push(this); }
    const ctx = vm.createContext({
      Worker, Blob, parent, URL: { createObjectURL: (b) => 'blob:' + blobs.indexOf(b) },
      addEventListener: (type, fn) => { if (type === 'message') onMessage = fn; },
    });
    vm.runInContext(frame.FRAME.boot, ctx);
    return { workers, posted, blobs, parent, send: (data, source, ports) => onMessage({ data, source, ports }) };
  }
  const RUN = (code = 'return 1;') => ({ t: 'run', code });

  test('it says ready to its parent, and starts nothing by itself', () => {
    const f = frameRealm();
    expect(f.posted).toEqual([[{ t: 'ready' }, '*']]);
    expect(f.workers).toEqual([]);
  });
  test('a run from the parent starts ONE worker holding the code and hands it the port', () => {
    const f = frameRealm();
    const port = { the: 'port' };
    f.send(RUN('return 41 + 1;'), f.parent, [port]);
    expect(f.workers).toHaveLength(1);
    expect(f.blobs).toHaveLength(1);
    expect(f.blobs[0].text).toContain('return 41 + 1;');
    expect(f.blobs[0].type).toBe('text/javascript');
    expect(f.workers[0].sent).toHaveLength(1);
    expect(f.workers[0].sent[0][1][0]).toBe(port);
  });
  test('a run from any other window is not obeyed: a sibling frame, the worker\'s own page, no source at all', () => {
    const f = frameRealm();
    for (const source of [{ postMessage() {} }, null, undefined, {}]) f.send(RUN(), source, [{}]);
    expect(f.workers).toEqual([]);
    expect(f.blobs).toEqual([]);
    // nor is a kill
    f.send({ t: 'kill' }, {}, []);
    expect(f.posted).toEqual([[{ t: 'ready' }, '*']]);
  });
  test('one run per frame: a second run from the parent itself starts nothing', () => {
    const f = frameRealm();
    f.send(RUN('first'), f.parent, [{}]);
    f.send(RUN('second'), f.parent, [{}]);
    f.send(RUN('third'), f.parent, [{}]);
    expect(f.workers).toHaveLength(1);
    expect(f.blobs).toHaveLength(1);
    expect(f.blobs[0].text).toContain('first');
    // not even after its worker was killed
    f.send({ t: 'kill' }, f.parent, []);
    expect(f.workers[0].terminated).toBe(true);
    expect(f.posted[f.posted.length - 1]).toEqual([{ t: 'killed' }, '*']);
    f.send(RUN('fourth'), f.parent, [{}]);
    expect(f.workers).toHaveLength(1);
  });
  test('a run without a port, or whose code is not text, starts nothing and does not use up the frame', () => {
    const f = frameRealm();
    f.send(RUN(), f.parent, []);
    f.send({ t: 'run', code: { toString: () => 'x' } }, f.parent, [{}]);
    expect(f.workers).toEqual([]);
    f.send(RUN(), f.parent, [{}]);
    expect(f.workers).toHaveLength(1);
  });
});

// The worker's convenience layer, run in a bare vm with a stand-in port. The
// real-browser suite (tests/codeBoxSealed.browser.test.js) proves the same
// contract end to end but needs Chromium, which CI does not have; this is the
// part of it CI can hold: the box's apiSend is written like the page's.
describe('the prelude: apiSend(path, method, body) as the page spells it', () => {
  const vm = require('vm');
  const preludeSrc = fs.readFileSync(path.join(__dirname, '..', 'views', 'codeBoxFrame', 'prelude.js'), 'utf8');
  function box(body) {
    const sent = [];
    const port = { postMessage: (m) => sent.push(m), onmessage: null };
    const self = {};
    vm.runInNewContext(preludeSrc, { self, Map, Promise, JSON, Object, Array, String, Error });
    const done = new Promise((resolve) => {
      const push = port.postMessage;
      port.postMessage = (m) => { push(m); if (m && m.t === 'done') resolve(m); };
    });
    self.__boxMain(body);
    self.__boxPort(port);
    const answer = (id, res) => port.onmessage({ data: Object.assign({ t: 'res', id }, res) });
    const tick = () => new Promise((r) => setImmediate(r));
    return { sent, done, answer, tick, calls: () => sent.filter((m) => m.t === 'api') };
  }

  test('path first, method second, body third; the method defaults to GET and is upper-cased', async () => {
    const b = box(async (apiSend) => {
      const p = [apiSend('/api/contacts/1'), apiSend('/api/tasks', 'post', { title: 'x' }), apiSend('/api/x', 'DELETE'), apiSend('/api/y', 'GET', null, {}, {})];
      return Promise.all(p);
    });
    await b.tick();
    expect(b.calls().map((m) => [m.method, m.path, m.body])).toEqual([
      ['GET', '/api/contacts/1', undefined], ['POST', '/api/tasks', { title: 'x' }], ['DELETE', '/api/x', undefined], ['GET', '/api/y', null]]);
    b.calls().forEach((m, i) => b.answer(m.id, { ok: true, value: i }));
    expect(await b.done).toMatchObject({ ok: true, value: [0, 1, 2, 3] });
  });

  test('a method that is not text reaches the host as it was given, for the host to refuse', async () => {
    const b = box(async (apiSend) => { apiSend('/api/x', 5); apiSend('/api/x', ['GET']); apiSend('/api/x', null); return 1; });
    await b.tick();
    expect(b.calls().map((m) => m.method)).toEqual([5, ['GET'], null]);
  });

  test('the refusal of extras is a rejected promise, never a throw at the call', async () => {
    const b = box(async (apiSend) => {
      let p;
      try { p = apiSend('/api/x', 'GET', null, { a: 1 }); } catch (e) { return 'threw at the call'; }
      return p.then(() => 'sent', () => 'rejected');
    });
    expect((await b.done).value).toBe('rejected');
  });

  test('extra headers or options are refused by name and nothing is sent', async () => {
    const b = box(async (apiSend) => {
      const out = [];
      for (const extra of [[{ 'X-A': '1' }], [null, { responseType: 'blob' }], ['text'], [undefined, 1]]) {
        try { await apiSend('/api/x', 'GET', null, ...extra); out.push('sent'); } catch (e) { out.push(e.message); }
      }
      return out;
    });
    const done = await b.done;
    expect(done.value).toEqual(Array(4).fill('apiSend in sealed code takes (path, method, body): extra headers and options are not available'));
    expect(b.calls()).toEqual([]);
  });

  test('a refused call throws an ApiError carrying status, body, url and method, as the page\'s does', async () => {
    const b = box(async (apiSend) => {
      try { await apiSend('/api/fail', 'post', { a: 1 }); return 'no throw'; }
      catch (e) { return { name: e.name, message: e.message, status: e.status, body: e.body, url: e.url, method: e.method, isError: e instanceof Error }; }
    });
    await b.tick();
    b.answer(b.calls()[0].id, { ok: false, error: 'not found', status: 404, body: { error: 'not found' }, method: 'POST', path: '/api/fail' });
    expect((await b.done).value).toEqual({ name: 'ApiError', message: 'not found', status: 404, body: { error: 'not found' }, url: '/api/fail', method: 'POST', isError: true });
  });
});
