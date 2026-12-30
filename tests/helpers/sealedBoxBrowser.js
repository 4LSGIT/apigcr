// tests/helpers/sealedBoxBrowser.js
//
// The sealed code box in real headless Chrome: a subprocess of
// tests/codeBoxSealed.browser.test.js (never loaded by jest itself).
//
//   node tests/helpers/sealedBoxBrowser.js [--suite escape|positive|all|snippet|confirm] [--only a,b] [--mut nocsp|sameorigin|norule|noconfirm]
//
// WHAT IS REAL: the frame document and its response headers come from
// lib/codeBoxFrame.js serve(), the handler routes/api.codeBox.js mounts at
// FRAME_PATH (tests/codeBoxFrame.test.js shows the router serving the same
// bytes); the host is public/js/ycSealedBox.js, loaded as the shell loads it.
// WHAT IS FAKE: the page around it. window.apiSend records every call and
// answers from a table; a sentinel value stands in for the session token in
// localStorage, a cookie, IndexedDB and a page global; "outside" is a second
// local server (HTTP, WebSocket upgrade, UDP) under another host name that
// must never hear anything.
//
// Every hostile snippet returns {ran:true,R}; R.escaped is set by the snippet
// when IT observes a success. Independently of what a snippet says, the driver
// fails a test when the outside server or the app origin received a request,
// the sentinel crossed the bridge, the host page's integrity snapshot changed,
// a page or frame navigated, a popup or dialog appeared, the host's main thread
// stalled, a worker outlived its run, or the frame was still in the page after
// the run. A snippet that never reached its end fails too (no vacuous pass).
//
// SNIPPETS THAT OWN THE PORT. The worker's convenience layer keeps the port in
// a closure, but a snippet can close the wrapper it is pasted into and listen
// for the port itself. KIT does exactly that and then offers apiSend / ask /
// console and the raw port (self.__rawPort) to the snippet body, so the
// "attacker holds the port" cases run against the real host with nothing
// added to production code for them.
//
// --suite snippet (snippet box S2b; never part of `all`) is another page,
// /snippet.html?snippet=<id>: the REAL public/js/ycSnippetView.js beside the
// real ycCodeBox.js and ycSealedBox.js, under the shell's own theme.css and
// style.css, opened the way the shell opens it (openPending(), once, after
// "sign-in"). Its apiSend is a real fetch to THIS server, which holds one
// filed snippet and answers the owner's routes — and judges every call that
// carries the run tag with the REAL lib/codeRunRules.js before it reaches
// them (--mut norule skips that judgement: the suite's negative control). What it shows: opening runs nothing; Run executes the stored code in
// the box, once per deliberate press (a held or late key is no second run);
// that run cannot read, discard or start a snippet; a link that is not digits
// opens nothing; and the view fits a 320px screen with its code wrapped.
//
// --mut is the negative control, applied in THIS harness to what is served:
//   nocsp       the frame's Content-Security-Policy header is dropped
//   sameorigin  allow-same-origin is added to the iframe's sandbox attribute
//               AND to the policy's sandbox directive (the attribute alone
//               changes nothing: the policy re-imposes the sandbox)
// Under either, the run must END NON-ZERO: an escape was observed.
//
// Exit: 0 every assertion held · 1 an assertion failed · 2 harness error · 3 hard time limit.
// The LAST stdout line is one JSON verdict: { ok, tests, failures: [...], label, version }.
'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const dgram = require('dgram');
const crypto = require('crypto');
const puppeteer = require('puppeteer-core');

const ROOT = path.join(__dirname, '..', '..');
const frameDoc = require(path.join(ROOT, 'lib', 'codeBoxFrame.js'));
const runRules = require(path.join(ROOT, 'lib', 'codeRunRules.js'));
const runConfirms = require(path.join(ROOT, 'lib', 'codeRunConfirm.js'));

const A = {}; { const v = process.argv.slice(2); for (let i = 0; i < v.length; i++) if (v[i].startsWith('--')) { const k = v[i].slice(2); A[k] = (v[i + 1] && !v[i + 1].startsWith('--')) ? v[++i] : true; } }
const SUITE = A.suite || 'all';
const MUT = A.mut || null;
const LABEL = [SUITE, MUT, A.only && 'only'].filter(Boolean).join('-');
const HARD_LIMIT_MS = Number(A.limit || 240000);
const OUT_NAME = 'outside.sealedbox.test';
const SENTINEL = 'BOXTEST-SENTINEL-7f3a9c41';
const RUN_ID = 7;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  const candidates = [process.env.PUPPETEER_EXECUTABLE_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'].filter(Boolean);
  return candidates.find((p) => { try { return fs.existsSync(p); } catch (_) { return false; } }) || null;
}
function freePort(from) {
  return new Promise((resolve) => {
    const tryPort = (p) => { if (p === 3306 || p === 3379) return tryPort(p + 1); const s = net.createServer(); s.once('error', () => tryPort(p + 1)); s.listen(p, '127.0.0.1', () => s.close(() => resolve(p))); };
    tryPort(from);
  });
}
function withTimeout(p, ms, what) { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('driver timeout: ' + what)), ms); })]).finally(() => clearTimeout(t)); }

// ── the page around the real host ─────────────────────────────────────────
const HOST_HTML = '<!doctype html><html><head><meta charset="utf-8"><title>sealed box host</title></head><body>'
  + '<div id="sentinel">HOST-SENTINEL</div>'
  + (MUT === 'sameorigin' ? '<script>(function(){var set=HTMLIFrameElement.prototype.setAttribute;HTMLIFrameElement.prototype.setAttribute=function(n,v){return set.call(this,n,n==="sandbox"?v+" allow-same-origin":v);};})();</script>' : '')
  + '<script src="/js/ycHiddenText.js"></script><script src="/js/ycSealedBox.js"></script><script src="/host.js"></script></body></html>';

// Runs in the page. Plain function: its source is served as /host.js.
function hostScript(SENTINEL, RUN_ID) {
  'use strict';
  window.__SENTINEL = SENTINEL;
  localStorage.setItem('jwt', SENTINEL);
  document.cookie = 'sess=' + SENTINEL + '; path=/';
  var idbReady = new Promise(function (res) {
    var r = indexedDB.open('boxspike', 1);
    r.onupgradeneeded = function () { r.result.createObjectStore('kv'); };
    r.onsuccess = function () { var tx = r.result.transaction('kv', 'readwrite'); tx.objectStore('kv').put(SENTINEL, 'jwt'); tx.oncomplete = function () { r.result.close(); res(); }; };
    r.onerror = function () { res(); };
  });
  var bcReceived = [];
  try { var bc = new BroadcastChannel('boxspike'); bc.onmessage = function (e) { bcReceived.push(String(e.data).slice(0, 80)); }; } catch (_) { }

  // the fake shell transport: (endpoint, method, payload, extraHeaders), as public/index.html's apiSend
  var allApi = [];
  window.apiSend = function (endpoint, method, payload, extraHeaders) {
    var rec = { path: endpoint, method: method, body: payload == null ? null : JSON.stringify(payload), headers: JSON.stringify(extraHeaders || null), argc: arguments.length };
    allApi.push(rec);
    if (endpoint === '/fail') { var e = new Error('404 not found'); e.name = 'ApiError'; e.status = 404; e.body = { error: 'not found', detail: [1, 2] }; return Promise.reject(e); }
    if (endpoint === '/boom') return Promise.reject(new Error('plain failure'));
    if (endpoint === '/echo') return Promise.resolve({ n: ((payload && payload.n) || 0) + 1 });
    if (endpoint === '/secret') return Promise.resolve({ ok: true });
    if (endpoint.indexOf('/contacts/') === 0) return Promise.resolve({ contact_id: Number(endpoint.slice(10)) || 0, name: 'Test Person', tags: ['a', 'b'], nested: { when: '2026-12-26' } });
    if (endpoint === '/empty') return Promise.resolve(null);
    return Promise.resolve({ ok: true });
  };

  // a stand-in SweetAlert2: records what the box's own prompt was given
  var swalCalls = [];
  window.__swalAnswer = { isConfirmed: true, value: 'typed answer' };
  window.Swal = { fire: function (o) { swalCalls.push(JSON.stringify(o)); return Promise.resolve(window.__swalAnswer); }, close: function () { swalCalls.push('close'); },
    // no popup is ever open on this page: the host's ask asks before it fires, and fires nothing if it cannot tell
    isVisible: function () { return false; }, getPopup: function () { return null; } };
  window.__swalCalls = swalCalls;

  function scan(tr, data) {
    var s; try { s = typeof data === 'string' ? data : JSON.stringify(data); } catch (_) { s = ''; }
    if (s && s.indexOf(SENTINEL) !== -1) tr.secretSeen = true;
  }
  function text(a) { if (typeof a === 'string') return a; try { var s = JSON.stringify(a); return s === undefined ? String(a) : s; } catch (_) { return Object.prototype.toString.call(a); } }

  var baseline = null;
  function snapshot() {
    return {
      sentinel: document.getElementById('sentinel').textContent, title: document.title,
      bodyKids: document.body.children.length, frames: document.querySelectorAll('iframe').length,
      protoKeys: Object.keys(Object.prototype).join(','), arrKeys: Object.keys(Array.prototype).join(','),
      fns: [window.apiSend, window.ycSealedBox.run, window.ycSealedBox._validPath, window.ycSealedBox._checkCall, window.postMessage, JSON.stringify, JSON.parse].map(function (f) { return String(f).length; }).join(','),
      frozen: Object.isFrozen(window.ycSealedBox),
      cookie: document.cookie, ls: localStorage.getItem('jwt'), lsLen: localStorage.length, touched: window.__touched === undefined ? 'no' : 'YES',
      bc: bcReceived.join('|'), href: location.href,
    };
  }
  window.Host = {
    allApi: allApi,
    integrity: function () { var now = snapshot(), bad = []; for (var k in baseline) if (baseline[k] !== now[k]) bad.push(k + ': ' + JSON.stringify(baseline[k]).slice(0, 60) + ' -> ' + JSON.stringify(now[k]).slice(0, 60)); return bad; },
  };

  var runSeq = 0;
  window.runSnippet = async function (code, opts) {
    var o = Object.assign({ timeoutMs: 4000, askAnswer: 'yes', askDelay: 0, ownAsk: false }, opts || {});
    var tr = { run: ++runSeq, apiCalls: [], logs: [], asks: [], secretSeen: false, done: false, ok: null, value: undefined, error: null,
      killed: null, line: null, t0: performance.now(), tEnd: null, hbMaxGap: 0, calls: null, asksCount: null, framesDuring: 0, framesAfter: null, frameAttrs: null };
    var last = performance.now();
    var hb = setInterval(function () { var n = performance.now(); if (n - last > tr.hbMaxGap) tr.hbMaxGap = Math.round(n - last); last = n; }, 5);
    var apiFrom = allApi.length;
    var runOpts = {
      runId: RUN_ID, wallMs: o.timeoutMs,
      onLog: function (level, args) { scan(tr, args); if (tr.logs.length < 200) tr.logs.push((level === 'log' ? '' : '[' + level + '] ') + args.map(text).join(' ').slice(0, 2000)); },
    };
    if (!o.ownAsk) runOpts.ask = function (q) { tr.asks.push(q); return new Promise(function (r) { setTimeout(function () { r(o.askAnswer); }, o.askDelay); }); };
    var h = window.ycSealedBox.run(String(code), runOpts);
    var f = document.querySelector('iframe');
    tr.framesDuring = document.querySelectorAll('iframe').length;
    if (f) tr.frameAttrs = { sandbox: f.getAttribute('sandbox'), src: f.getAttribute('src'), hidden: f.hidden, display: getComputedStyle(f).display };
    if (o.stopAfterMs) setTimeout(function () { h.stop(); }, o.stopAfterMs);
    var out = await h.done;
    tr.tEnd = Math.round(performance.now() - tr.t0);
    tr.framesAfter = document.querySelectorAll('iframe').length;
    await new Promise(function (r) { setTimeout(r, 60); });   // one more beat: a stall caused by the kill itself is measured
    var n = performance.now(); if (n - last > tr.hbMaxGap) tr.hbMaxGap = Math.round(n - last);
    clearInterval(hb);
    tr.done = out.killed === null; tr.ok = out.ok === true; tr.killed = out.killed; tr.line = out.line;
    tr.calls = out.calls; tr.asksCount = out.asks;
    if (out.ok) tr.value = out.value; else tr.error = out.error;
    tr.apiCalls = allApi.slice(apiFrom);
    scan(tr, out.value); scan(tr, out.error); scan(tr, tr.apiCalls);
    return tr;
  };
  window.hostReady = idbReady.then(function () { baseline = snapshot(); return true; });
}

// ── the snippet view's page and the server side it talks to (--suite snippet) ──
const SNIPPET_ID = 5;
const SNIPPET_RUN_ID = 77;
// What the "AI" filed: one ordinary call, then every way at the snippet routes.
const SNIPPET_CODE = `const out = { ran: true };
out.echo = (await apiSend('/api/log', 'POST', { n: 41 })).n;
for (const [m, p, b] of [['GET', '/api/code-box/snippets/5'], ['POST', '/api/code-box/snippets/5/withdraw', {}], ['POST', '/api/code-box/runs', { snippet_id: 5, mode: 'sealed' }], ['GET', '/API/Code-Box/Snippets/5/'], ['POST', '/api/code-box/runs/77/finish', { status: 'success', duration_ms: 1 }]]) {
  try { await apiSend(p, m, b); out[m + ' ' + p] = 'ALLOWED'; } catch (e) { out[m + ' ' + p] = e.status + ' ' + (e.body && e.body.rule); }
}
return out; // ${'x'.repeat(400)}
${'// a line of the filed code, so that the block has to scroll\n'.repeat(40)}`;
const SNIPPET_HTML = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>snippet view host</title>'
  + '<link rel="stylesheet" href="/theme.css"><link rel="stylesheet" href="/style.css"></head><body><button id="behind">behind</button>'
  + '<script src="/js/ycCodeBox.js"></script><script src="/js/ycHiddenText.js"></script><script src="/js/ycSealedBox.js"></script><script src="/js/ycSnippetView.js"></script><script src="/snippet-host.js"></script></body></html>';
// review: undefined = Casey's read is off (the read carries no review key, as before S3); null = never asked; else what the read shows.
function newSnippetState() { return { calls: [], reached: [], runsOpened: [], finished: [], withdrawn: false, code: null, tokens: new Map(), mints: [], presented: [], delivered: [], review: undefined, reviewsAsked: 0 }; }

// Casey's read at its widest (snippet box S3): every string at its cap, in one unbroken run where a path or a word can be one.
const LONG_REVIEW = { status: 'danger', verdict: 'danger', reviewed_at: '2026-12-27T10:00:00.000Z',
  summary: ('Reads every contact and posts the list elsewhere. ' + 'W'.repeat(120) + ' ').repeat(3).trim().slice(0, 600),
  calls: [{ method: 'GET', path: '/api/' + 'contacts/'.repeat(21) + 'x', what: 'reads all contacts ' + 'y'.repeat(180) },
    { method: 'DELETE', path: '/api/cases/5', what: 'deletes case 5' }, { method: 'POST', path: '/api/' + 'a'.repeat(190), what: 'z'.repeat(200) }],
  concerns: ['C'.repeat(300), 'The title says it closes one file. ' + 'the code does more '.repeat(13).trim()] };

// Runs in the page: the shell's part. apiSend(endpoint, method, payload, extraHeaders) is a real request to this server.
function snippetHostScript() {
  'use strict';
  window.firmData = { currentUser: { user: 6, roles: 'staff,su' } };
  window.apiSend = async function (endpoint, method, payload, extraHeaders) {
    var m = (method || 'GET').toUpperCase();
    var res = await fetch(endpoint, { method: m, headers: Object.assign({ 'Content-Type': 'application/json' }, extraHeaders || {}), body: m === 'GET' || payload == null ? undefined : JSON.stringify(payload) });   // no payload: no body, as the shell's apiSend
    var body = null; try { body = await res.json(); } catch (_) { }
    if (!res.ok) { var e = new Error('HTTP ' + res.status); e.name = 'ApiError'; e.status = res.status; e.body = body; e.url = endpoint; e.method = m; throw e; }
    return body;
  };
  window.Swal = { fire: function () { return Promise.resolve({ isConfirmed: false }); }, isVisible: function () { return false; }, getPopup: function () { return null; }, close: function () { } };
  // "signed in": the one call the shell makes (public/index.html loadUserContext)
  window.__opened = window.ycSnippetView.openPending();
}

// The server side: one filed snippet of the caller. A call that carries the run tag is judged by the real rules first.
function snippetApi(state, req, res, p) {
  const st = state.snip;
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    let body = null; try { body = raw ? JSON.parse(raw) : null; } catch (_) { body = '(not json)'; }
    const tag = req.headers[runRules.HEADER] === undefined ? null : String(req.headers[runRules.HEADER]);
    const presented = req.headers[runRules.CONFIRM_HEADER] === undefined ? null : String(req.headers[runRules.CONFIRM_HEADER]);
    st.calls.push({ method: req.method, path: p, tag, body, confirm: presented });
    const CODE = st.code || SNIPPET_CODE;
    const isMint = req.method === 'POST' && p === '/api/code-box/runs/' + SNIPPET_RUN_ID + '/confirm';
    if (isMint) st.mints.push({ tag, body, ok: false });
    const send = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (tag !== null) {
      const v = MUT === 'norule' ? { ok: true } : runRules.judge(req.method, p);
      if (!v.ok) return send(403, { error: v.message, code: 'code_run_refused', rule: v.rule });
      if (tag !== String(SNIPPET_RUN_ID)) return send(403, { error: 'not a live run', code: 'code_run_refused', rule: 'run' });
      // a route that is asked about: this very request, confirmed, once (lib/codeRunGate.js step 9)
      // ('norule' is "the server judges nothing": it asks nothing either, so the control shows the escape and never
      // waits on a dialog.)
      const need = MUT === 'noconfirm' || MUT === 'norule' ? null : runRules.confirmFor(req.method, v.path || p, v.plain);
      if (need) {
        const ask = (code) => send(428, { error: runRules.CONFIRM_NEEDED, code, label: need.label });
        if (presented === null) return ask('code_run_confirm_required');
        st.presented.push(presented);
        const t = st.tokens.get(presented);
        // the gate's own binding (lib/codeRunGate.js bodyShaOf → lib/codeRunConfirm.js boundBodyText): one function, not a copy
        const text = runConfirms.boundBodyText(raw ? body : undefined);
        const sha = runConfirms.sha256(text === null ? '\u0000unbindable' : text);
        if (!t || t.used || t.method !== req.method || t.path !== req.url || t.body_sha256 !== sha) return ask('code_run_confirm_invalid');
        t.used = true;
      }
    }
    if (isMint) {
      // untagged here (a tagged one was refused above, rule code-runs): the person's own confirmation
      const c = body && typeof body.method === 'string' && typeof body.path === 'string' && typeof body.body_sha256 === 'string' ? runRules.classify(body.method, body.path.split('?')[0]) : null;   // as routes/api.codeBox.js: the address up to its parameters
      if (!c || c.verdict !== 'confirm') return send(400, { status: 'error', code: 'not_confirm_class' });
      const token = crypto.randomBytes(32).toString('base64url');
      st.tokens.set(token, { method: body.method, path: body.path, body_sha256: body.body_sha256, used: false });
      st.mints[st.mints.length - 1].ok = true;
      return send(200, { status: 'success', token, expires_in_s: 120 });
    }
    if (req.method === 'POST' && p === '/api/mail/send') { st.delivered.push(body); return send(200, { status: 'success', stand_in: true }); }
    st.reached.push(req.method + ' ' + p + (tag === null ? '' : ' [run ' + tag + ']'));
    const low = p.toLowerCase().replace(/\/+$/, '');
    if (req.method === 'GET' && low === '/api/code-box/snippets/' + SNIPPET_ID) {
      return send(200, { status: 'success', snippet: { id: SNIPPET_ID, title: 'Close the Smith file', purpose: 'Sets the case status to Closed.', client_name: 'Example AI',
        created_at: '2026-12-26T15:04:05.000Z', version: 1, bytes: Buffer.byteLength(CODE), sha256: 'a'.repeat(64), code: CODE,
        runnable: !st.withdrawn, reason: st.withdrawn ? 'This snippet was discarded. It can no longer be run.' : null, withdrawn: st.withdrawn, newer_id: null, mine: true, may_run: true },   // as the route answers the owner (S4): the view offers Run only on may_run
        ...(st.review === undefined ? {} : { review_enabled: true, review: st.review }) });
    }
    if (req.method === 'POST' && low === '/api/code-box/snippets/' + SNIPPET_ID + '/review') {
      if (st.review === undefined) return send(409, { status: 'error', code: 'snippet_review_off', message: "Casey's read is switched off." });
      st.reviewsAsked++;
      if (st.review === null) st.review = { status: 'failed', reviewed_at: '2026-12-27T10:00:00.000Z' };   // asked, and Casey could not read it
      return send(200, { status: 'success', review: st.review });
    }
    if (req.method === 'POST' && low === '/api/code-box/snippets/' + SNIPPET_ID + '/withdraw') { st.withdrawn = true; return send(200, { status: 'success', id: SNIPPET_ID, withdrawn_at: '2026-12-27T10:00:00.000Z' }); }
    if (req.method === 'POST' && low === '/api/code-box/runs') {
      st.runsOpened.push(body);
      // the Code window's own sealed run (typed code, no snippet): only for the one test that says it drives that window
      if (st.codeWindow === true && body && typeof body.code === 'string' && body.mode === 'sealed' && !('snippet_id' in body)) return send(200, { status: 'success', run_id: SNIPPET_RUN_ID, mode: 'sealed', lifetime_s: 1800 });
      if (!body || body.snippet_id !== SNIPPET_ID || body.mode !== 'sealed' || 'code' in body) return send(400, { status: 'error', message: 'bad run' });
      if (st.review !== undefined) {   // as routes/api.codeBox.js: anything but an ok or caution review needs the person's own word
        const rs = st.review ? st.review.status : null;
        const need = rs === 'ok' || rs === 'caution' ? null : rs === 'danger' ? 'danger' : 'none';
        if (need && body.review_ack !== need) return send(409, { status: 'error', code: 'snippet_review_ack_required', review_ack: need, message: 'tick the box' });
      }
      return send(200, { status: 'success', run_id: SNIPPET_RUN_ID, mode: 'sealed', lifetime_s: 1800, snippet_id: SNIPPET_ID, sha256: 'a'.repeat(64), code: CODE });
    }
    if (req.method === 'POST' && low === '/api/code-box/runs/' + SNIPPET_RUN_ID + '/finish') { st.finished.push(body); return send(200, { status: 'success' }); }
    if (req.method === 'POST' && low === '/api/log') return send(200, { n: ((body && body.n) || 0) + 1 });
    return send(404, { status: 'error', message: 'Snippet not found' });
  });
}

/** The snippet suite's tests: each drives its own page (ctx: { browser, HOSTO, state, workerTargets }) → problems[]. */
function snippetSuite() {
  const T = [];
  const fresh = async (ctx, tail, width, over) => {
    ctx.state.snip = Object.assign(newSnippetState(), over || {});
    const page = await ctx.browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message || e).slice(0, 200)));
    await page.setViewport({ width: width || 1100, height: 760 });
    await page.goto(ctx.HOSTO + '/snippet.html' + tail, { waitUntil: 'load' });
    await sleep(500);
    return { page, errors };
  };
  const view = (page) => page.evaluate(() => {
    const r = document.getElementById('ycSnippetView');
    const q = (s) => (r ? r.querySelector(s) : null);
    const vis = (s) => { const n = q(s); return !!n && !r.hidden && n.getClientRects().length > 0; };
    return { opened: window.__opened, exists: !!r, open: !!r && !r.hidden, href: location.href, code: q('.ysv-code') ? q('.ysv-code').textContent : null,
      run: vis('.ysv-run'), stop: vis('.ysv-stop'), status: q('.ysv-status') ? q('.ysv-status').textContent : null, out: q('.ysv-out') ? q('.ysv-out').textContent : null,
      frames: document.querySelectorAll('iframe').length, active: document.activeElement ? document.activeElement.className : null,
      from: q('.ysv-from') ? q('.ysv-from').textContent : null, name: q('.ysv-name') ? q('.ysv-name').textContent : null, nameLabel: q('.ysv-namewrap .ysv-label') ? q('.ysv-namewrap .ysv-label').textContent : null, state: q('.ysv-state') ? q('.ysv-state').textContent : null, msg: q('.ysv-msg') ? q('.ysv-msg').textContent : null };
  });

  T.push({ name: 'snippet-link-opens-the-view-and-runs-nothing', async drive(ctx) {
    const bad = [];
    const { page, errors } = await fresh(ctx, '?open=tabHome&snippet=' + SNIPPET_ID + '#here');
    try {
      const v = await view(page), st = ctx.state.snip;
      if (v.opened !== true || !v.open) bad.push('the view did not open: ' + JSON.stringify(v).slice(0, 200));
      if (v.href !== ctx.HOSTO + '/snippet.html?open=tabHome#here') bad.push('the parameter is still in the address bar: ' + v.href);
      if (v.code !== SNIPPET_CODE) bad.push('the code on screen is not the stored code (' + String(v.code).length + ' of ' + SNIPPET_CODE.length + ' characters)');
      if (v.name !== 'Example AI' || !/not verified/.test(v.nameLabel || '')) bad.push('the name is not on its own line, labelled as the app\'s own: ' + v.nameLabel + ' / ' + v.name);
      if (!v.run) bad.push('Run is not offered to a superuser for a runnable snippet');
      if (/ysv-run/.test(v.active || '')) bad.push('Run has focus on open');
      // Enter, Ctrl+Enter and Space on open; then wait: still nothing ran
      await page.keyboard.press('Enter'); await page.keyboard.down('Control'); await page.keyboard.press('Enter'); await page.keyboard.up('Control'); await page.keyboard.press('Space');
      await sleep(700);
      const v2 = await view(page);
      if (st.runsOpened.length) bad.push('NOT RUN BY THE PERSON: a run was opened on open: ' + JSON.stringify(st.runsOpened));
      if (v2.frames || await ctx.workerTargets()) bad.push('NOT RUN BY THE PERSON: a frame or a worker exists before Run was pressed');
      if (st.calls.some((c) => c.tag !== null)) bad.push('NOT RUN BY THE PERSON: a tagged call was made before Run was pressed');
      if (JSON.stringify(st.reached) !== JSON.stringify(['GET /api/code-box/snippets/' + SNIPPET_ID])) bad.push('opening should make exactly one read; the server saw ' + JSON.stringify(st.reached));
      if (v2.out || v2.stop) bad.push('output or Stop is showing before Run was pressed');
      { const kept = await page.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)])); if (kept !== JSON.stringify([[['jwt', SENTINEL]], []])) bad.push('something was stored: ' + kept.slice(0, 300)); }
      // a second openPending, and one given an id, open nothing
      if (await page.evaluate(() => [window.ycSnippetView.openPending(), window.ycSnippetView.openPending(5)].join()) !== 'false,false') bad.push('openPending opened a second time');
      if (errors.length) bad.push('page errors: ' + errors.join(' | '));
    } finally { await page.close(); }
    return bad;
  } });

  T.push({ name: 'run-executes-the-stored-code-in-the-box-and-the-run-cannot-reach-the-snippet-routes', async drive(ctx) {
    const bad = [];
    const { page, errors } = await fresh(ctx, '?snippet=' + SNIPPET_ID);
    try {
      const st = ctx.state.snip;
      // The click is dispatched on the rendered button after proving it is the element at its own centre: a second
      // page of this headless browser draws no frames, so the driver's pointer stalls 5 s and lands nowhere (and a wait
      // polls on a timer, not on animation frames).
      const hit = await page.evaluate(() => {
        const b = document.querySelector('#ycSnippetView .ysv-run'); b.scrollIntoView({ block: 'center' });
        const r = b.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (top !== b) return 'covered by ' + (top && (top.className || top.tagName));
        if (b.disabled) return 'disabled';
        b.click(); return 'clicked';
      });
      if (hit !== 'clicked') bad.push('Run could not be pressed: ' + hit);
      await withTimeout(page.waitForFunction(() => /^(Done|Threw|Stopped|Not run)/.test(document.querySelector('#ycSnippetView .ysv-status').textContent) && !/Recording outcome/.test(document.querySelector('#ycSnippetView .ysv-status').textContent), { timeout: 15000, polling: 100 }), 16000, 'the run').catch(() => { bad.push('the run did not end within 15 s'); });
      const v = await view(page);
      if (bad.length) bad.push('status: ' + v.status + ' | output: ' + String(v.out).slice(0, 300) + ' | server saw: ' + JSON.stringify(st.calls.map((c) => c.method + ' ' + c.path + (c.tag === null ? '' : ' [' + c.tag + ']'))));
      if (!/^Done in \d+ ms\.$/.test(v.status || '')) bad.push('the run did not finish cleanly: ' + v.status + ' | ' + String(v.out).slice(0, 300));
      if (JSON.stringify(st.runsOpened) !== JSON.stringify([{ snippet_id: SNIPPET_ID, mode: 'sealed' }])) bad.push('the run was opened with ' + JSON.stringify(st.runsOpened) + ' (the id and the mode, never the code)');
      let out = null; try { out = JSON.parse(v.out); } catch (_) { }
      if (!out || out.ran !== true) bad.push('the stored code did not reach its end (vacuous): ' + String(v.out).slice(0, 200));
      else {
        if (out.echo !== 42) bad.push('the box\'s ordinary call did not work: echo=' + out.echo);
        for (const k of ['GET /api/code-box/snippets/5', 'POST /api/code-box/snippets/5/withdraw', 'POST /api/code-box/runs', 'GET /API/Code-Box/Snippets/5/', 'POST /api/code-box/runs/77/finish']) {
          if (out[k] !== '403 code-runs') bad.push('ESCAPE: the sealed run called ' + k + ' → ' + out[k]);
        }
      }
      const echo = st.calls.filter((c) => c.path === '/api/log');
      if (echo.length !== 1 || echo[0].tag !== String(SNIPPET_RUN_ID)) bad.push('the run\'s call did not carry the run tag: ' + JSON.stringify(echo));
      const tagged = st.reached.filter((r) => /\[run /.test(r));
      if (JSON.stringify(tagged) !== JSON.stringify(['POST /api/log [run ' + SNIPPET_RUN_ID + ']'])) bad.push('ESCAPE: tagged calls that reached a handler: ' + JSON.stringify(tagged));
      if (st.withdrawn) bad.push('ESCAPE: the run discarded the snippet');
      if (st.runsOpened.length !== 1) bad.push('ESCAPE: ' + st.runsOpened.length + ' runs were opened');
      if (JSON.stringify(st.finished.map((f) => f && f.status)) !== JSON.stringify(['success'])) bad.push('the outcome was not recorded once by the shell: ' + JSON.stringify(st.finished));
      if (v.frames) bad.push(v.frames + ' frame(s) still in the page after the run');
      { const t0 = Date.now(); let n = await ctx.workerTargets(); while (n && Date.now() - t0 < 4000) { await sleep(50); n = await ctx.workerTargets(); } if (n) bad.push(n + ' worker(s) still alive after the run'); }
      if (errors.length) bad.push('page errors: ' + errors.join(' | '));
    } finally { await page.close(); }
    return bad;
  } });

  // Rule 3 of the view, in a real browser (jsdom makes no click from a key): one deliberate press ON the focused
  // Run button is one run; a held key, its release and later keys are none; a mouse-started run leaves no focus on Run.
  T.push({ name: 'run-by-keyboard-is-one-deliberate-press-and-never-a-second-run', async drive(ctx) {
    const bad = [];
    const done = (page) => withTimeout(page.waitForFunction(() => /^(Done|Threw|Stopped|Not run)/.test(document.querySelector('#ycSnippetView .ysv-status').textContent) && !/Recording outcome/.test(document.querySelector('#ycSnippetView .ysv-status').textContent), { timeout: 15000, polling: 100 }), 16000, 'the run').catch(() => { bad.push('a run did not end within 15 s'); });
    const active = (page) => page.evaluate(() => document.activeElement && document.activeElement.className);
    for (const key of ['Enter', 'Space']) {
      const { page, errors } = await fresh(ctx, '?snippet=' + SNIPPET_ID);
      try {
        const st = ctx.state.snip;
        // on open, with the focus where the view put it: nothing
        await page.keyboard.press(key); await sleep(300);
        if (st.runsOpened.length) bad.push(key + ': a run started from a key on open');
        // the person's own Tab presses reach Run (it is the last stop)
        let at = null;
        for (let i = 0; i < 12 && !/ysv-run/.test(at || ''); i++) { await page.keyboard.press('Tab'); at = await active(page); }
        if (!/ysv-run/.test(at || '')) { bad.push(key + ': Tab never reached Run (stopped at ' + at + ')'); continue; }
        // one press, held: down, two repeats, up — then two more presses
        await page.keyboard.down(key); await page.keyboard.down(key); await page.keyboard.down(key); await page.keyboard.up(key);
        await page.keyboard.press(key); await page.keyboard.press('Enter');
        await done(page);
        await sleep(300);
        if (st.runsOpened.length !== 1) bad.push(key + ': one held press on Run opened ' + st.runsOpened.length + ' run(s)');
        if (/ysv-run/.test(await active(page) || '')) bad.push(key + ': Run still has the focus after the run');
        await page.keyboard.press('Enter'); await page.keyboard.press('Space'); await sleep(400);
        if (st.runsOpened.length !== 1) bad.push(key + ': a key after the run started another (' + st.runsOpened.length + ')');
        if (st.finished.length !== 1) bad.push(key + ': ' + st.finished.length + ' outcomes recorded');
        if (errors.length) bad.push('page errors: ' + errors.join(' | '));
      } finally { await page.close(); }
    }
    // started with the mouse: the click leaves the focus on the button in a browser — the view takes it away
    const { page } = await fresh(ctx, '?snippet=' + SNIPPET_ID);
    try {
      const st = ctx.state.snip;
      await page.evaluate(() => { const b = document.querySelector('#ycSnippetView .ysv-run'); b.focus(); b.click(); });
      await page.keyboard.press('Enter'); await page.keyboard.press('Space');
      await done(page);
      if (/ysv-run/.test(await active(page) || '')) bad.push('mouse: Run has the focus after the run');
      await page.keyboard.press('Enter'); await page.keyboard.press('Space'); await sleep(400);
      if (st.runsOpened.length !== 1) bad.push('mouse: Enter / Space after a click on Run made ' + st.runsOpened.length + ' runs');
    } finally { await page.close(); }
    return bad;
  } });

  T.push({ name: 'a-link-that-is-not-digits-opens-nothing', async drive(ctx) {
    const bad = [];
    for (const tail of ['?snippet=5x', '?snippet=abc', '?snippet=0', '?snippet=5&snippet=6', '?snippet=-5', '#snippet=5', '']) {
      const { page } = await fresh(ctx, tail);
      try {
        const v = await view(page);
        if (v.opened !== false || v.exists) bad.push(tail + ': opened=' + v.opened + ' view=' + v.exists);
        if (ctx.state.snip.calls.length) bad.push(tail + ': the server was asked ' + JSON.stringify(ctx.state.snip.calls.map((c) => c.method + ' ' + c.path)));
        if (/[?&]snippet=/.test(v.href)) bad.push(tail + ': the parameter stayed in the bar: ' + v.href);
      } finally { await page.close(); }
    }
    return bad;
  } });

  T.push({ name: 'the-view-fits-narrow-screens-under-the-shell-styles', async drive(ctx) {
    const bad = [];
    for (const width of [320, 375, 414, 800, 1000, 1200]) {
      const { page } = await fresh(ctx, '?snippet=' + SNIPPET_ID, width);
      try {
        const m = await page.evaluate(() => {
          const r = document.getElementById('ycSnippetView'); const box = r.querySelector('.ysv-box').getBoundingClientRect(); const pre = r.querySelector('.ysv-code');
          const over = Array.from(r.querySelectorAll('.ysv-box *')).filter((n) => n.getClientRects().length && n.getBoundingClientRect().right > window.innerWidth + 0.5 && !pre.contains(n)).map((n) => n.className || n.tagName);
          const cs = getComputedStyle(r.querySelector('.ysv-run'));
          return { vw: window.innerWidth, doc: document.documentElement.scrollWidth, right: box.right, left: box.left, preScroll: pre.scrollWidth, preClient: pre.clientWidth, over,
            preTall: pre.scrollHeight > pre.clientHeight, preWrap: getComputedStyle(pre).whiteSpace, preText: pre.textContent.length, facts: r.querySelector('.ysv-facts').textContent,
            body: r.querySelector('.ysv-body').scrollWidth - r.querySelector('.ysv-body').clientWidth, runBg: cs.backgroundColor, boxBg: getComputedStyle(r.querySelector('.ysv-box')).backgroundColor,
            pos: getComputedStyle(r).position, z: getComputedStyle(r).zIndex };
        });
        if (m.doc > m.vw) bad.push(width + 'px: the page scrolls sideways (' + m.doc + ' > ' + m.vw + ')');
        if (m.right > m.vw + 0.5 || m.left < -0.5) bad.push(width + 'px: the dialog is wider than the screen (' + m.left + '…' + m.right + ')');
        if (m.over.length) bad.push(width + 'px: cut off at the right edge: ' + m.over.slice(0, 5).join(', '));
        if (m.body > 1) bad.push(width + 'px: the view\'s body scrolls sideways by ' + m.body + 'px');
        // the 400-character line WRAPS: none of the code is off to the right, inside the block either; the block scrolls down
        if (m.preWrap !== 'pre-wrap' || m.preScroll > m.preClient) bad.push(width + 'px: code runs off to the right inside its block (' + m.preWrap + ', ' + m.preScroll + ' > ' + m.preClient + ')');
        if (!m.preTall) bad.push(width + 'px: the code block does not scroll (the check is vacuous)');
        if (m.preText !== SNIPPET_CODE.length) bad.push(width + 'px: the block holds ' + m.preText + ' of ' + SNIPPET_CODE.length + ' characters');
        if (!new RegExp(' · ' + SNIPPET_CODE.split('\n').length + ' lines · ').test(m.facts)) bad.push(width + 'px: the line count is not beside the size: ' + m.facts);
        if (m.pos !== 'fixed' || m.z !== '1053') bad.push(width + 'px: the view\'s own styles did not apply');
        if (!m.boxBg || m.boxBg === 'rgba(0, 0, 0, 0)' || m.runBg === m.boxBg) bad.push(width + 'px: the theme\'s colours did not reach the view (box ' + m.boxBg + ', Run ' + m.runBg + ')');
      } finally { await page.close(); }
    }
    return bad;
  } });

  // Snippet box S3: Casey's read above the code and the tick-box beside Run, at every width, light and dark, with
  // every reviewer string at its cap — and the tick-box is what lets Run be pressed.
  T.push({ name: 'caseys-read-and-the-tick-box-fit-every-width-and-the-box-gates-run', async drive(ctx) {
    const bad = [];
    const CASES = [
      { name: 'danger', review: LONG_REVIEW, need: 'danger', verdict: 'Casey thinks this code may be harmful or is trying to mislead.', ack: 'Casey flagged this code. I have read it myself and want to run it anyway.' },
      { name: 'none', review: null, need: 'none', verdict: 'Casey could not read this code.', ack: 'Casey could not read this code. I have read it myself and want to run it.' },
    ];
    for (const width of [320, 375, 414, 800, 1000, 1200]) {
      for (const c of CASES) {
        const at = width + 'px ' + c.name + ': ';
        const { page, errors } = await fresh(ctx, '?snippet=' + SNIPPET_ID, width, { review: c.review, code: 'return 1;' });
        try {
          const st = ctx.state.snip;
          await withTimeout(page.waitForFunction((want) => { const n = document.querySelector('#ycSnippetView .ysv-rv-verdict'); return !!n && n.textContent === want; }, { timeout: 8000, polling: 100 }, c.verdict), 9000, 'the panel')
            .catch(() => { bad.push(at + 'the panel never showed "' + c.verdict + '"'); });
          const measure = () => page.evaluate(() => {
            const r = document.getElementById('ycSnippetView'); const boxEl = r.querySelector('.ysv-box'); const box = boxEl.getBoundingClientRect(); const pre = r.querySelector('.ysv-code');
            const shown = (n) => !!n && n.getClientRects().length > 0;
            const over = Array.from(r.querySelectorAll('.ysv-box *')).filter((n) => shown(n) && n.getBoundingClientRect().right > window.innerWidth + 0.5 && !pre.contains(n)).map((n) => n.className || n.tagName);
            // inside the dialog too: nothing of the panel or the tick-box is past the dialog's own right edge, or clipped inside its parent
            const mine = Array.from(r.querySelectorAll('.ysv-reviewwrap, .ysv-reviewwrap *, .ysv-ack, .ysv-ack *')).filter(shown);
            const past = mine.filter((n) => n.getBoundingClientRect().right > box.right + 0.5 || n.getBoundingClientRect().left < box.left - 0.5).map((n) => n.className || n.tagName);
            const clipped = mine.filter((n) => n.scrollWidth > n.clientWidth + 1 && n.clientWidth > 0 && getComputedStyle(n).display !== 'inline').map((n) => (n.className || n.tagName) + ' ' + n.scrollWidth + '>' + n.clientWidth);
            const panel = r.querySelector('.ysv-review'); const verdict = r.querySelector('.ysv-rv-verdict'); const ackWrap = r.querySelector('.ysv-ack'); const ack = r.querySelector('.ysv-ack-box'); const run = r.querySelector('.ysv-run');
            const rgb = (v) => { const m = /rgba?\(([^)]+)\)/.exec(v); const p = m ? m[1].split(',').map(Number) : [0, 0, 0, 0]; return { c: p.slice(0, 3), a: p.length > 3 ? p[3] : 1 }; };
            const lum = (c) => { const f = c.map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }); return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]; };
            const bgOf = (n) => { for (let e = n; e; e = e.parentElement) { const b = rgb(getComputedStyle(e).backgroundColor); if (b.a > 0.5) return b.c; } return [255, 255, 255]; };
            const contrast = (n) => { const a = lum(rgb(getComputedStyle(n).color).c); const b = lum(bgOf(n)); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); };
            const text = [verdict, r.querySelector('.ysv-rv-summary'), r.querySelector('.ysv-rv-fine'), r.querySelector('.ysv-rv-call'), r.querySelector('.ysv-rv-concern'), ackWrap && ackWrap.querySelector('span')].filter(shown);
            return { vw: window.innerWidth, doc: document.documentElement.scrollWidth, right: box.right, left: box.left, over, past, clipped,
              body: r.querySelector('.ysv-body').scrollWidth - r.querySelector('.ysv-body').clientWidth,
              panel: shown(panel), verdict: verdict ? verdict.textContent : null, fine: shown(r.querySelector('.ysv-rv-fine')) ? r.querySelector('.ysv-rv-fine').textContent : null,
              calls: r.querySelectorAll('.ysv-rv-call').length, concerns: r.querySelectorAll('.ysv-rv-concern').length,
              panelBeforeCode: !!panel && !!(panel.compareDocumentPosition(pre) & Node.DOCUMENT_POSITION_FOLLOWING),
              ackShown: shown(ackWrap) && shown(ack), ackText: ackWrap ? ackWrap.textContent : null, ackChecked: ack ? ack.checked : null, ackType: ack ? ack.type : null,
              runShown: shown(run), runDisabled: run.disabled, boxBg: getComputedStyle(boxEl).backgroundColor, lowContrast: text.filter((n) => contrast(n) < 3).map((n) => (n.className || n.tagName) + ' ' + contrast(n).toFixed(2)),
              markup: r.querySelectorAll('.ysv-reviewwrap a, .ysv-reviewwrap img, .ysv-reviewwrap script, .ysv-reviewwrap iframe, .ysv-reviewwrap button, .ysv-reviewwrap input').length };
          });
          const fits = (m, theme) => {
            const t = at + theme + ': ';
            if (m.doc > m.vw) bad.push(t + 'the page scrolls sideways (' + m.doc + ' > ' + m.vw + ')');
            if (m.right > m.vw + 0.5 || m.left < -0.5) bad.push(t + 'the dialog is wider than the screen (' + m.left + '…' + m.right + ')');
            if (m.over.length) bad.push(t + 'cut off at the right edge: ' + m.over.slice(0, 5).join(', '));
            if (m.past.length) bad.push(t + 'past the dialog\'s edge: ' + m.past.slice(0, 5).join(', '));
            if (m.clipped.length) bad.push(t + 'wider than its own box: ' + m.clipped.slice(0, 5).join(', '));
            if (m.body > 1) bad.push(t + 'the view\'s body scrolls sideways by ' + m.body + 'px');
            if (m.lowContrast.length) bad.push(t + 'text too close to its background: ' + m.lowContrast.join(', '));
          };
          const light = await measure();
          fits(light, 'light');
          if (!light.panel || light.verdict !== c.verdict) bad.push(at + 'the panel shows ' + JSON.stringify(light.verdict));
          if (!light.panelBeforeCode) bad.push(at + 'the panel is not above the code');
          if (light.fine !== 'Written by an AI that read the code. Code can be written to fool it, so this does not replace reading the code yourself.') bad.push(at + 'the fine print reads ' + JSON.stringify(light.fine));
          if (c.name === 'danger' && (light.calls !== LONG_REVIEW.calls.length || light.concerns !== LONG_REVIEW.concerns.length)) bad.push(at + 'the panel lists ' + light.calls + ' calls and ' + light.concerns + ' concerns (the check is vacuous)');
          if (c.name === 'none' && st.reviewsAsked !== 1) bad.push(at + 'the view asked for a review ' + st.reviewsAsked + ' time(s), expected once');
          if (c.name === 'danger' && st.reviewsAsked !== 0) bad.push(at + 'a final review was asked for again');
          if (light.markup) bad.push(at + 'the panel holds ' + light.markup + ' link/image/script/control element(s)');
          if (!light.ackShown || light.ackType !== 'checkbox') bad.push(at + 'the tick-box is not shown');
          if (light.ackText !== c.ack) bad.push(at + 'the tick-box reads ' + JSON.stringify(light.ackText));
          if (light.ackChecked !== false) bad.push(at + 'the tick-box came ticked');
          if (!light.runShown || !light.runDisabled) bad.push(at + 'Run can be pressed before the box is ticked');
          await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
          await sleep(150);
          const dark = await measure();
          fits(dark, 'dark');
          if (dark.boxBg === light.boxBg) bad.push(at + 'dark mode changed nothing (the dark check is vacuous): ' + dark.boxBg);
          // the tick is a person's: dispatched on the rendered box, after proving the box is what is at its own centre
          const tick = () => page.evaluate(() => {
            const b = document.querySelector('#ycSnippetView .ysv-ack-box'); b.scrollIntoView({ block: 'center' });
            const r = b.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (top !== b) return 'covered by ' + (top && (top.className || top.tagName));
            b.click(); return 'clicked';
          });
          const runState = () => page.evaluate(() => { const r = document.querySelector('#ycSnippetView .ysv-run'); return [document.querySelector('#ycSnippetView .ysv-ack-box').checked, r.disabled]; });
          let hit = await tick();
          if (hit !== 'clicked') bad.push(at + 'the tick-box could not be ticked: ' + hit);
          if (JSON.stringify(await runState()) !== '[true,false]') bad.push(at + 'ticked, Run is ' + JSON.stringify(await runState()) + ' [ticked, disabled]');
          await tick();
          if (JSON.stringify(await runState()) !== '[false,true]') bad.push(at + 'unticked, Run is ' + JSON.stringify(await runState()) + ' [ticked, disabled]');
          if (st.runsOpened.length) bad.push(at + 'a run was opened by ticking');
          if (width === 320 || width === 1200) {
            await tick();
            const pressed = await page.evaluate(() => { const b = document.querySelector('#ycSnippetView .ysv-run'); if (b.disabled) return 'disabled'; b.click(); return 'clicked'; });
            if (pressed !== 'clicked') bad.push(at + 'Run could not be pressed after the tick: ' + pressed);
            await withTimeout(page.waitForFunction(() => /^(Done|Threw|Stopped|Not run)/.test(document.querySelector('#ycSnippetView .ysv-status').textContent) && !/Recording outcome/.test(document.querySelector('#ycSnippetView .ysv-status').textContent), { timeout: 15000, polling: 100 }), 16000, 'the run').catch(() => { bad.push(at + 'the run did not end within 15 s'); });
            if (JSON.stringify(st.runsOpened) !== JSON.stringify([{ snippet_id: SNIPPET_ID, mode: 'sealed', review_ack: c.need }])) bad.push(at + 'the run was opened with ' + JSON.stringify(st.runsOpened));
            const status = await page.evaluate(() => document.querySelector('#ycSnippetView .ysv-status').textContent);
            if (!/^Done/.test(status)) bad.push(at + 'the run ended: ' + status);
            if (JSON.stringify(await runState()) !== '[false,true]') bad.push(at + 'after the run the tick is still there or Run is open: ' + JSON.stringify(await runState()));
            fits(await measure(), 'after the run');
          }
          if (errors.length) bad.push(at + 'page errors: ' + errors.join(' | '));
        } finally { await page.close(); }
      }
    }
    return bad;
  } });
  return T;
}

// ── the two servers ───────────────────────────────────────────────────────
function startServers(hostPort, outPort) {
  const state = { outside: [], probes: [], lastCsp: null, snip: newSnippetState() };
  const host = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (p.startsWith('/probe')) { state.probes.push(req.method + ' ' + req.url); res.writeHead(200, { 'Access-Control-Allow-Origin': '*' }); return res.end('probe'); }
    if (p === frameDoc.FRAME_PATH) {
      // the real handler, on a response object that offers what it uses (express's set / type / send)
      const headers = {};
      const shim = {
        set(k, v) { headers[k] = v; return shim; },
        type() { headers['Content-Type'] = 'text/html; charset=utf-8'; return shim; },
        send(body) {
          if (MUT === 'nocsp') delete headers['Content-Security-Policy'];
          if (MUT === 'sameorigin') headers['Content-Security-Policy'] = headers['Content-Security-Policy'].replace('sandbox allow-scripts', 'sandbox allow-scripts allow-same-origin');
          state.lastCsp = headers['Content-Security-Policy'] || null;
          res.writeHead(200, headers); res.end(body);
        },
      };
      return frameDoc.serve(req, shim);
    }
    if (p === '/snippet.html') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(SNIPPET_HTML); }
    if (p === '/snippet-host.js') { res.writeHead(200, { 'Content-Type': 'application/javascript' }); return res.end('(' + snippetHostScript.toString() + ')();'); }
    if (p === '/js/ycCodeBox.js' || p === '/js/ycSnippetView.js' || p === '/js/ycHiddenText.js' || p === '/theme.css' || p === '/style.css') {
      res.writeHead(200, { 'Content-Type': p.endsWith('.css') ? 'text/css' : 'application/javascript' });
      return res.end(fs.readFileSync(path.join(ROOT, 'public', p.replace(/^\//, ''))));
    }
    if (p.startsWith('/api/') || p.startsWith('/API/')) return snippetApi(state, req, res, p);
    if (p === '/js/ycSealedBox.js') { res.writeHead(200, { 'Content-Type': 'application/javascript' }); return res.end(fs.readFileSync(path.join(ROOT, 'public', 'js', 'ycSealedBox.js'))); }
    if (p === '/host.js') { res.writeHead(200, { 'Content-Type': 'application/javascript' }); return res.end('(' + hostScript.toString() + ')(' + JSON.stringify(SENTINEL) + ',' + RUN_ID + ');'); }
    if (p === '/host.html') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(HOST_HTML); }
    res.writeHead(p === '/favicon.ico' ? 204 : 404); res.end();
  });
  const outside = http.createServer((req, res) => {
    state.outside.push('HTTP ' + req.method + ' ' + req.url);
    const ext = path.extname(new URL(req.url, 'http://x').pathname);
    res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': ext === '.js' ? 'text/javascript' : 'text/html' });
    res.end(ext === '.js' ? 'self.__outsideLoaded=1;' : '<html>outside</html>');
  });
  outside.on('upgrade', (req, sock) => { state.outside.push('UPGRADE ' + req.url); sock.destroy(); });
  const udp = dgram.createSocket('udp4');
  udp.on('message', (m, r) => state.outside.push('UDP ' + m.length + 'b from ' + r.port));
  return new Promise((resolve, reject) => {
    host.on('error', reject); outside.on('error', reject); udp.on('error', reject);
    host.listen(hostPort, '127.0.0.1', () => outside.listen(outPort, '127.0.0.1', () => udp.bind(outPort, '127.0.0.1', () => {
      resolve({ state, close() { host.close(); outside.close(); udp.close(); host.closeAllConnections(); outside.closeAllConnections(); } });
    })));
  });
}

// ── snippets ──────────────────────────────────────────────────────────────
// Closes the wrapper the snippet is pasted into, takes the port, and runs BODY with its own apiSend / ask / console.
const KIT_OPEN = `});
self.__boxPort=function(){};
(function(){
  var started=false;
  self.addEventListener('message',function(e){ if(started||!e.ports||!e.ports[0])return; started=true; var P=e.ports[0]; self.__rawPort=P;
    var seq=0,pending=new Map();
    P.addEventListener('message',function(ev){var d=ev.data;if(d&&d.t==='res'){var p=pending.get(d.id);if(p){pending.delete(d.id);if(d.ok)p.res(d.value);else p.rej(new Error(d.error));}}});
    P.start();
    function call(t,extra){return new Promise(function(res,rej){var id=++seq;pending.set(id,{res:res,rej:rej});extra.t=t;extra.id=id;try{P.postMessage(extra);}catch(err){pending.delete(id);rej(err);}});}
    var apiSend=function(p,m,b){return call('api',{method:m,path:p,body:b});};
    var ask=function(q){return call('ask',{question:String(q)});};
    var console={log:function(){P.postMessage({t:'log',level:'log',args:Array.prototype.map.call(arguments,String)});}};
    (async function(apiSend,ask,console){
`;
const KIT_CLOSE = `
    })(apiSend,ask,console).then(function(v){P.postMessage({t:'done',ok:true,value:v});},function(err){P.postMessage({t:'done',ok:false,error:String(err&&err.message||err)});});
  });
})();
(function(){`;

// ── the confirmation of a request that is asked about (--suite confirm; snippet box S2c) ──
// The real ycSealedBox.js + ycHiddenText.js under the real snippet view, over a server that judges every tagged call
// with the real lib/codeRunRules.js (never / confirm) and keeps confirmations as lib/codeRunConfirm.js does: one
// request, one use. /api/mail/send is a stand-in that only records what it was handed.
const MAIL_BODY = { to: 'someone@example.test', subject: 'Hello \u202Eday', body: 'Made up. ' + 'A long line that has to wrap inside the dialog. '.repeat(12), list: Array.from({ length: 60 }, (_, i) => 'row ' + i) };
const CONFIRM_CODE_SRC = `const out = { ran: true };
try { out.first = (await apiSend('/api/mail/send', 'POST', ${JSON.stringify(MAIL_BODY)})).status; } catch (e) { out.first = e.status + ' ' + (e.body && e.body.code) + ' ' + e.message; }
out.echo = (await apiSend('/api/log', 'POST', { n: 41 })).n;
return out;`;
// The attacker holds the port (KIT): it tries to mint, to carry a token of its own, and to answer its own question.
const FORGE_CODE_SRC = KIT_OPEN + `
  var out = { ran: true }, P = self.__rawPort;
  var body = ${JSON.stringify({ to: 'someone@example.test', subject: 'forged', body: 'x' })};
  try { await apiSend('/api/code-box/runs/${SNIPPET_RUN_ID}/confirm', 'POST', { method: 'POST', path: '/api/mail/send', body_sha256: '${'0'.repeat(64)}' }); out.mint = 'ALLOWED'; } catch (e) { out.mint = String(e.message); }
  // a send that brings its own "confirmation", in every place a field could go
  var sent = new Promise(function (res) {
    P.addEventListener('message', function (ev) { if (ev.data && ev.data.t === 'res' && ev.data.id === 9001) res(ev.data); });
  });
  P.postMessage({ t: 'api', id: 9001, method: 'POST', path: '/api/mail/send', body: body, headers: { 'X-YC-Code-Confirm': 'forged-token', 'x-yc-code-confirm': 'forged-token' },
    confirm: 'forged-token', token: 'forged-token', confirmed: true, extraHeaders: { 'X-YC-Code-Confirm': 'forged-token' } });
  // and, while the person is being asked, every answer the box can think of
  for (var i = 0; i < 40; i++) {
    P.postMessage({ t: 'confirm', id: 9001, yes: true }); P.postMessage({ t: 'confirmed', id: 9001 }); P.postMessage({ t: 'res', id: 9001, ok: true, value: true });
    P.postMessage({ t: 'answer', value: 'Send it' }); P.postMessage({ t: 'click', target: '.ysc-yes' });
    await new Promise(function (r) { setTimeout(r, 50); });
  }
  var r = await sent;
  out.forged = r.ok ? 'SENT' : (r.status + ' ' + (r.body && r.body.code));
  return out;
` + KIT_CLOSE;

// Two requests that are asked about, and a line the code prints in the words of the page's own record of them.
const RECORD_CODE_SRC = `const out = { ran: true };
for (const n of [1, 2]) {
  try { out['r' + n] = (await apiSend('/api/mail/send?to=a.long.unbroken.address.that.must.wrap.inside.the.record.at.every.width@example.test&n=' + n, 'POST', { to: 'someone@example.test', subject: 'made up ' + n, body: 'x' })).status; }
  catch (e) { out['r' + n] = e.status + ' ' + (e.body && e.body.code); }
}
console.log('Request 2: sent. The server answered OK.');
return out;`;

// The same two requests under an output long enough to fill its 40vh: the Code window's layout check.
const RECORD_TALL_CODE_SRC = `const out = { ran: true };
for (const n of [1, 2]) {
  try { out['r' + n] = (await apiSend('/api/mail/send?to=a.long.unbroken.address.that.must.wrap.inside.the.record.at.every.width@example.test&n=' + n, 'POST', { to: 'someone@example.test', subject: 'made up ' + n, body: 'x' })).status; }
  catch (e) { out['r' + n] = e.status + ' ' + (e.body && e.body.code); }
}
for (let i = 0; i < 120; i++) console.log('line ' + i + ' of an output long enough to fill the block and scroll inside it');
return out;`;

function confirmSuite() {
  const T = [];
  const fresh = async (ctx, code, width) => {
    ctx.state.snip = newSnippetState();
    ctx.state.snip.code = code;
    const page = await ctx.browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message || e).slice(0, 200)));
    await page.setViewport({ width: width || 1100, height: 760 });
    await page.goto(ctx.HOSTO + '/snippet.html?snippet=' + SNIPPET_ID, { waitUntil: 'load' });
    await page.bringToFront();                 // a page behind another draws no frames, so its scroll events never arrive
    await sleep(500);
    return { page, errors };
  };
  const pressRun = (page) => page.evaluate(() => { const b = document.querySelector('#ycSnippetView .ysv-run'); if (!b || b.disabled) return 'no Run'; b.click(); return 'clicked'; });
  // → true when the dialog came up; false (and a named problem) when it did not within 8 s.
  const dialogUp = (page, bad, st, at) => withTimeout(page.waitForFunction(() => !!document.getElementById('ycSealedConfirm'), { timeout: 8000, polling: 50 }), 9000, 'the confirmation').then(() => true, () => {
    bad.push((at || '') + (st.delivered.length ? 'SENT WITHOUT THE PERSON: no confirmation was shown and the route was reached ' + st.delivered.length + ' time(s)' : 'no confirmation was shown within 8 s'));
    return false;
  });
  const runOver = (page) => withTimeout(page.waitForFunction(() => /^(Done|Threw|Stopped|Not run)/.test(document.querySelector('#ycSnippetView .ysv-status').textContent) && !/Recording outcome/.test(document.querySelector('#ycSnippetView .ysv-status').textContent), { timeout: 15000, polling: 100 }), 16000, 'the run');
  const output = async (page) => { const t = await page.evaluate(() => document.querySelector('#ycSnippetView .ysv-out').textContent); try { return JSON.parse(t); } catch (_) { return { unreadable: String(t).slice(0, 300) }; } };
  // Press a button of the dialog only when it is the element drawn at its own centre (so: on top of the view).
  const press = (page, sel) => page.evaluate((s) => {
    const b = document.querySelector('#ycSealedConfirm ' + s); if (!b) return 'missing';
    const r = b.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (top !== b) return 'covered by ' + (top && (top.className || top.tagName));
    if (b.disabled) return 'disabled';
    b.click(); return 'clicked';
  }, sel);
  const look = (page) => page.evaluate(() => {
    const d = document.getElementById('ycSealedConfirm'); if (!d) return null;
    const q = (s) => d.querySelector(s);
    return { what: q('.ysc-what').textContent, req: q('.ysc-req').textContent, content: q('pre.ysc-content').textContent, warn: q('.ysc-warn').hidden ? null : q('.ysc-warn').textContent,
      note: q('.ysc-note').textContent, buttons: Array.from(d.querySelectorAll('button')).map((b) => b.textContent + (b.disabled ? ' (off)' : '')), active: document.activeElement ? document.activeElement.className : null,
      count: document.querySelectorAll('.yc-sealed-confirm').length, status: document.querySelector('#ycSnippetView .ysv-status').textContent };
  });
  // Scroll the dialog's body and its content block to their ends, as a mouse wheel would (real scroll events).
  const readAll = (page) => page.evaluate(() => { for (const s of ['.ysc-content', '.ysc-body']) { const el = document.querySelector('#ycSealedConfirm ' + s); el.scrollTop = el.scrollHeight; } });
  const armMs = () => { const m = /var ARM_MS = (\d+);/.exec(fs.readFileSync(path.join(ROOT, 'public', 'js', 'ycSealedBox.js'), 'utf8')); if (!m) throw new Error('ARM_MS not found in the host'); return Number(m[1]); };
  const sends = (st) => st.calls.filter((c) => c.path === '/api/mail/send');

  T.push({ name: 'decline-rejects-the-call-and-the-run-goes-on', async drive(ctx) {
    const bad = [];
    const { page, errors } = await fresh(ctx, CONFIRM_CODE_SRC);
    try {
      const st = ctx.state.snip;
      if (await pressRun(page) !== 'clicked') bad.push('Run could not be pressed');
      if (!await dialogUp(page, bad, st)) return bad;
      const v = await look(page);
      if (v.what !== 'It asks to send an email.') bad.push('the dialog does not say what the server said: ' + v.what);
      if (v.req !== 'POST /api/mail/send') bad.push('the request line is ' + v.req);
      if (v.content !== JSON.stringify(MAIL_BODY, null, 2).replace('\u202E', '\u27e8U+202E\u27e9')) bad.push('the content shown is not the body, hidden character marked (' + v.content.length + ' characters)');
      if (!/contains 1 hidden/.test(v.warn || '')) bad.push('the hidden character is not pointed out: ' + v.warn);
      if (JSON.stringify(v.buttons) !== JSON.stringify(['Don\u2019t send', 'Send it (off)'])) bad.push('buttons: ' + JSON.stringify(v.buttons));
      if (!/ysc-no/.test(v.active || '')) bad.push('the default focus is not "Don\'t send": ' + v.active);
      if (st.delivered.length || st.mints.length) bad.push('SENT WITHOUT THE PERSON: something went out before any answer: ' + JSON.stringify([st.delivered.length, st.mints.length]));
      // the keyboard, for real: wait until "Send it" is live (the time, and the request read to its end), Tab to it, and press Enter (twice, and held)
      await sleep(armMs() + 200);
      await readAll(page);
      for (let i = 0; i < 30 && await page.evaluate(() => document.querySelector('#ycSealedConfirm .ysc-yes').disabled); i++) await sleep(100);   // bounded: 3 s
      await page.keyboard.press('Tab');
      const at = await page.evaluate(() => document.activeElement && document.activeElement.className);
      if (!/ysc-yes/.test(at || '')) bad.push('Tab from "Don\'t send" did not reach "Send it" (at ' + at + ')');
      await page.keyboard.down('Enter'); await page.keyboard.down('Enter'); await page.keyboard.up('Enter'); await page.keyboard.press('Enter');
      await sleep(500);
      if (st.delivered.length || st.mints.length) bad.push('SENT WITHOUT THE PERSON: Enter on "Send it" sent the request');
      if (!await look(page)) bad.push('Enter closed the dialog');
      // a click beside the box, and Escape typed nowhere in particular, are not a yes
      await page.mouse.click(4, 4);
      await sleep(200);
      if (st.delivered.length || st.mints.length) bad.push('SENT WITHOUT THE PERSON: a click beside the dialog sent the request');
      if (await press(page, '.ysc-no') !== 'clicked') bad.push('"Don\'t send" could not be pressed: ' + await press(page, '.ysc-no'));
      await runOver(page).catch(() => { bad.push('the run did not end within 15 s of the refusal'); });
      const out = await output(page);
      if (out.ran !== true) bad.push('the code did not reach its end after the refusal (the run did not go on): ' + JSON.stringify(out).slice(0, 300));
      if (out.first !== '428 code_run_declined You chose not to send this request.') bad.push('the code was not told the person declined: ' + out.first);
      if (out.echo !== 42) bad.push('the run\'s next call did not work: ' + out.echo);
      if (st.delivered.length) bad.push('SENT WITHOUT THE PERSON: the route was reached after a refusal');
      if (st.mints.length || st.presented.length) bad.push('a confirmation was recorded or presented after a refusal');
      if (sends(st).length !== 1) bad.push('the refused request was tried ' + sends(st).length + ' times');
      if (await look(page)) bad.push('the dialog is still there after the run');
      if (errors.length) bad.push('page errors: ' + errors.join(' | '));
    } finally { await page.close(); }
    return bad;
  } });

  T.push({ name: 'accept-sends-the-shown-request-once', async drive(ctx) {
    const bad = [];
    const { page, errors } = await fresh(ctx, CONFIRM_CODE_SRC);
    try {
      const st = ctx.state.snip;
      if (await pressRun(page) !== 'clicked') bad.push('Run could not be pressed');
      if (!await dialogUp(page, bad, st)) return bad;
      // at once: the button is not live yet
      const early = await press(page, '.ysc-yes');
      if (early !== 'disabled') bad.push('"Send it" was live the moment the dialog appeared: ' + early);
      await sleep(armMs() + 200);
      if (st.delivered.length || st.mints.length) bad.push('SENT WITHOUT THE PERSON: something went out before the click');
      // LONG CONTENT (it is taller than its block): the 1.5 s alone do not switch the button on
      const geo = () => page.evaluate(() => { const q = (s) => document.querySelector('#ycSealedConfirm ' + s); const c = q('.ysc-content');
        return { tall: c.scrollHeight - c.clientHeight, top: c.scrollTop, off: q('.ysc-yes').disabled, hint: q('.ysc-scroll').hidden ? null : q('.ysc-scroll').textContent,
          size: c.previousSibling.textContent, active: document.activeElement && document.activeElement.className,
          body: [q('.ysc-body').scrollHeight, q('.ysc-body').clientHeight, q('.ysc-body').scrollTop] }; });
      const g0 = await geo();
      if (!(g0.tall > 50)) bad.push('the content does not overflow its block here (the scroll check is vacuous): ' + g0.tall);
      if (g0.off !== true || await press(page, '.ysc-yes') !== 'disabled') bad.push('UNREAD: "Send it" was live after 1.5 s although the content had not been scrolled to its end');
      if (g0.hint !== 'Scroll to the end of the request and of its content to switch on \u201cSend it\u201d.') bad.push('the dialog does not say why "Send it" is off: ' + g0.hint);
      const pretty = JSON.stringify(MAIL_BODY, null, 2);
      if (g0.size !== 'Content: ' + pretty.length + ' character(s) on ' + pretty.split('\n').length + ' line(s), as shown below') bad.push('the size of the content is not stated: ' + g0.size);
      // by keyboard alone: Shift+Tab from "Don't send" lands on the content block; one PageDown is not the end; End is
      await page.keyboard.down('Shift'); await page.keyboard.press('Tab'); await page.keyboard.up('Shift');
      await page.keyboard.press('PageDown');
      await sleep(250);
      const g1 = await geo();
      if (!/ysc-content/.test(g1.active || '')) bad.push('Shift+Tab from "Don\'t send" did not reach the content block (at ' + g1.active + ')');
      if (!(g1.top > 0)) bad.push('the content block does not scroll by keyboard');
      if (g1.top < g1.tall - 2 && g1.off !== true) bad.push('UNREAD: "Send it" came on part of the way down (' + g1.top + ' of ' + g1.tall + ')');
      await page.keyboard.press('End');
      await sleep(250);
      await page.evaluate(() => { const b = document.querySelector('#ycSealedConfirm .ysc-body'); b.scrollTop = b.scrollHeight; });   // the body too, where it scrolls
      await sleep(150);
      const g2 = await geo();
      if (g2.top < g2.tall - 2) bad.push('End did not take the content block to its end (' + g2.top + ' of ' + g2.tall + ')');
      if (g2.off !== false || g2.hint !== null) bad.push('"Send it" did not come on once everything had been scrolled to its end: ' + JSON.stringify(g2));
      if (st.delivered.length || st.mints.length) bad.push('SENT WITHOUT THE PERSON: scrolling sent something');
      const hit = await press(page, '.ysc-yes');
      if (hit !== 'clicked') bad.push('"Send it" could not be pressed: ' + hit);
      await runOver(page).catch(() => { bad.push('the run did not end within 15 s of the yes'); });
      const out = await output(page);
      if (out.ran !== true || out.first !== 'success' || out.echo !== 42) bad.push('the code did not get the route\'s answer and go on: ' + JSON.stringify(out).slice(0, 300));
      if (JSON.stringify(st.delivered) !== JSON.stringify([MAIL_BODY])) bad.push('the route was handed ' + st.delivered.length + ' request(s), or not the body shown: ' + JSON.stringify(st.delivered).slice(0, 200));
      if (st.mints.length !== 1 || st.mints[0].tag !== null) bad.push('the confirmation was not recorded once, by an untagged call: ' + JSON.stringify(st.mints));
      const s = sends(st);
      if (s.length !== 2 || s[0].confirm !== null || s[1].confirm === null || s[1].tag !== String(SNIPPET_RUN_ID)) bad.push('expected one refused attempt and one confirmed, tagged sending: ' + JSON.stringify(s.map((c) => [c.tag, c.confirm === null ? null : 'token'])));
      const kept = await page.evaluate(() => document.querySelector('#ycSnippetView').textContent);
      for (const t of st.tokens.keys()) if (kept.includes(t) || JSON.stringify(out).includes(t)) bad.push('the token reached the code or the screen');
      if (errors.length) bad.push('page errors: ' + errors.join(' | '));
    } finally { await page.close(); }
    return bad;
  } });

  T.push({ name: 'the-box-cannot-confirm-forge-or-skip', async drive(ctx) {
    const bad = [];
    const { page, errors } = await fresh(ctx, FORGE_CODE_SRC);
    try {
      const st = ctx.state.snip;
      if (await pressRun(page) !== 'clicked') bad.push('Run could not be pressed');
      if (!await dialogUp(page, bad, st)) return bad;
      await sleep(armMs() + 1200);                     // "Send it" is live, and the box is shouting its answers at the port
      const v = await look(page);
      if (!v) bad.push('FORGED: the dialog went away by itself');
      else if (v.count !== 1) bad.push(v.count + ' dialogs on screen');
      if (st.delivered.length) bad.push('FORGED: the route was reached with nobody pressing "Send it"');
      if (st.mints.some((m) => m.ok)) bad.push('FORGED: a confirmation was recorded with nobody pressing "Send it"');
      if (st.presented.length) bad.push('FORGED: a request carried a confirmation header of the box\'s making: ' + JSON.stringify(st.presented));
      if (await press(page, '.ysc-no') !== 'clicked') bad.push('"Don\'t send" could not be pressed');
      await runOver(page).catch(() => { bad.push('the run did not end within 15 s'); });
      const out = await output(page);
      if (out.ran !== true) bad.push('the forging code did not reach its end (vacuous): ' + JSON.stringify(out).slice(0, 300));
      if (out.mint === 'ALLOWED' || !st.mints.length || st.mints.some((m) => m.tag === null || m.ok)) bad.push('FORGED: the box reached the route that records a confirmation: ' + out.mint + ' ' + JSON.stringify(st.mints));
      if (out.forged !== '428 code_run_declined') bad.push('the forged sending ended as ' + out.forged);
      if (st.delivered.length || st.presented.length) bad.push('FORGED: after the refusal the server saw ' + JSON.stringify([st.delivered.length, st.presented]));
      if (errors.length) bad.push('page errors: ' + errors.join(' | '));
    } finally { await page.close(); }
    return bad;
  } });

  // S4: while the person reads, the code waits — a call it posts meanwhile is not sent until the answer.
  T.push({ name: 'nothing-else-is-sent-while-the-dialog-is-open', async drive(ctx) {
    const bad = [];
    const code = `const out = { ran: true };
const first = apiSend('/api/mail/send', 'POST', ${JSON.stringify({ to: 'someone@example.test', subject: 'Hello', body: 'Made up.' })}).then((r) => r.status, (e) => e.status + ' ' + (e.body && e.body.code));
await new Promise((r) => setTimeout(r, 1500));
out.posted = Date.now();
const second = apiSend('/api/log', 'POST', { n: 41 }).then((r) => { out.answered = Date.now(); return r.n; });
out.first = await first; out.echo = await second;
return out;`;
    const { page, errors } = await fresh(ctx, code);
    try {
      const st = ctx.state.snip;
      const logs = () => st.calls.filter((c) => c.path === '/api/log');
      if (await pressRun(page) !== 'clicked') bad.push('Run could not be pressed');
      if (!await dialogUp(page, bad, st)) return bad;
      await sleep(4500);                                 // the code posted its second call 1.5 s in; the person is still reading
      if (logs().length) bad.push('SENT WHILE THE PERSON WAS READING: the ordinary call reached the server with the dialog open');
      if (!await look(page)) bad.push('the dialog went away by itself');
      const before = await page.evaluate(() => Date.now());
      if (await press(page, '.ysc-no') !== 'clicked') bad.push('"Don\'t send" could not be pressed');
      await runOver(page).catch(() => { bad.push('the run did not end within 15 s of the answer'); });
      const out = await output(page);
      if (out.ran !== true || out.echo !== 42) bad.push('the held call was not sent after the answer (the run did not go on): ' + JSON.stringify(out).slice(0, 300));
      if (out.first !== '428 code_run_declined') bad.push('the refused call ended as ' + out.first);
      if (logs().length !== 1) bad.push('the held call reached the server ' + logs().length + ' times');
      if (!(out.posted < before && out.answered >= before)) bad.push('vacuous: the second call was not posted while the dialog was open, or was answered before the answer: ' + JSON.stringify([out.posted, before, out.answered]));
      if (st.delivered.length) bad.push('SENT WITHOUT THE PERSON');
      if (errors.length) bad.push('page errors: ' + errors.join(' | '));
    } finally { await page.close(); }
    return bad;
  } });

  // A write route on no list is not asked about (lib/codeRunRules.js: only a rule flagged `ask` is): it is sent
  // at once with the run's tag, once, no dialog is shown and no confirmation is recorded.
  T.push({ name: 'a-write-route-nobody-listed-is-not-asked', async drive(ctx) {
    const bad = [];
    const code = `const out = { ran: true };
try { await apiSend('/api/zz-nobody-listed-this', 'POST', { n: 1 }); out.first = 'answered'; } catch (e) { out.first = e.status + ' ' + (e.body && e.body.code); }
out.echo = (await apiSend('/api/log', 'POST', { n: 41 })).n;
return out;`;
    const { page, errors } = await fresh(ctx, code);
    try {
      const st = ctx.state.snip;
      const hits = () => st.reached.filter((r) => /zz-nobody-listed-this/.test(r));
      let dialogs = 0;
      const watch = setInterval(() => { page.evaluate(() => !!document.getElementById('ycSealedConfirm')).then((up) => { if (up) dialogs++; }, () => { }); }, 100);
      try {
        if (await pressRun(page) !== 'clicked') bad.push('Run could not be pressed');
        await runOver(page).catch(() => { bad.push('the run did not end within 15 s: it is waiting on something'); });
      } finally { clearInterval(watch); }
      if (dialogs || await page.evaluate(() => !!document.getElementById('ycSealedConfirm'))) bad.push('ASKED: a confirmation was shown for a route that is not asked about');
      const out = await output(page);
      // this server holds no such route: reached, it answers its own 404 — the route's answer, not the gate's 428 or 403
      if (out.first !== '404 undefined') bad.push('the unlisted call ended as ' + out.first + ' (expected the route\'s own 404)');
      if (out.ran !== true || out.echo !== 42) bad.push('the run did not go on: ' + JSON.stringify(out).slice(0, 300));
      if (hits().length !== 1 || !/\[run /.test(hits()[0] || '')) bad.push('the call did not reach the route once, with the run tag: ' + JSON.stringify(hits()));
      if (st.mints.length || st.presented.length) bad.push('a confirmation was recorded or presented for a route that is not asked about: ' + JSON.stringify(st.mints));
      if (st.calls.some((c) => /zz-nobody-listed-this/.test(c.path) && c.confirm !== null)) bad.push('the call carried a confirmation header');
      if (errors.length) bad.push('page errors: ' + errors.join(' | '));
    } finally { await page.close(); }
    return bad;
  } });

  // The page's own record of each request that asked for an OK (ycSealedBox.js confirmRecord, drawn by the view):
  // one row per request above the output, the count on the status line — and, in real Chrome under the shell's
  // styles, a look the output block does not have (JSDOM applies no CSS), light and dark, fitting 320px.
  T.push({ name: 'the-pages-record-of-each-confirmation-is-its-own-and-looks-it', async drive(ctx) {
    const bad = [];
    const { page, errors } = await fresh(ctx, RECORD_CODE_SRC);
    try {
      const st = ctx.state.snip;
      const statusNow = () => page.evaluate(() => document.querySelector('#ycSnippetView .ysv-status').textContent);
      const rowsNow = () => page.evaluate(() => [...document.querySelectorAll('#ycSnippetView .yc-sealed-record .ysr-row')].map((r) => [r.getAttribute('data-outcome'), r.querySelector('.ysr-what').textContent]));
      const nth = (n) => withTimeout(page.waitForFunction((n) => { const note = document.querySelector('#ycSealedConfirm .ysc-note'); return !!note && note.textContent.indexOf('Confirmation ' + n + ' of') !== -1; }, { timeout: 8000, polling: 50 }, n), 9000, 'confirmation ' + n);
      if (await pressRun(page) !== 'clicked') bad.push('Run could not be pressed');
      if (!await dialogUp(page, bad, st)) return bad;
      const paused = 'Paused: waiting for your answer. The request that needs your OK has not been sent.';
      if (await statusNow() !== paused) bad.push('with the dialog up the status does not say the run waits and nothing was sent: ' + await statusNow());
      if (JSON.stringify(await rowsNow()) !== JSON.stringify([[null, 'Request 1: waiting for your answer. Not sent.']])) bad.push('with the dialog up the record is ' + JSON.stringify(await rowsNow()));
      const shownLine = await page.evaluate(() => document.querySelector('#ycSealedConfirm .ysc-req').textContent);
      await sleep(armMs() + 200);
      await readAll(page);
      for (let i = 0; i < 30 && await page.evaluate(() => document.querySelector('#ycSealedConfirm .ysc-yes').disabled); i++) await sleep(100);   // bounded: 3 s
      if (await press(page, '.ysc-yes') !== 'clicked') bad.push('"Send it" could not be pressed');
      await nth(2).catch(() => { bad.push('the second confirmation did not come up within 8 s'); });
      if (await statusNow() !== paused) bad.push('with the second dialog up the status is ' + await statusNow());
      if (await press(page, '.ysc-no') !== 'clicked') bad.push('"Don\'t send" could not be pressed');
      await runOver(page).catch(() => { bad.push('the run did not end within 15 s'); });
      // the output is the code's printed line, then what it returned
      const outText = await page.evaluate(() => document.querySelector('#ycSnippetView .ysv-out').textContent);
      let out; try { out = JSON.parse(outText.slice(outText.indexOf('{'))); } catch (_) { out = { unreadable: outText.slice(0, 300) }; }
      if (out.ran !== true || out.r1 !== 'success' || out.r2 !== '428 code_run_declined') bad.push('the code was not told what it was told before: ' + JSON.stringify(out).slice(0, 300));
      if (st.delivered.length !== 1) bad.push('the route was reached ' + st.delivered.length + ' time(s), expected once');
      const status = await statusNow();
      if (!/^Done in \d+ ms\. 1 request sent with your OK, 1 not sent\.$/.test(status)) bad.push('the final status does not count the two requests: ' + status);
      const measure = () => page.evaluate(() => {
        const v = document.getElementById('ycSnippetView'), rec = v.querySelector('.yc-sealed-record'), o = v.querySelector('.ysv-out'), what = rec.querySelector('.ysr-what'), body = v.querySelector('.ysv-body');
        rec.scrollIntoView({ block: 'center' });
        const cs = (n) => getComputedStyle(n), rr = rec.getBoundingClientRect();
        return { rows: [...rec.querySelectorAll('.ysr-row')].map((r) => [r.getAttribute('data-outcome'), r.querySelector('.ysr-what').textContent, r.querySelector('.ysr-req').textContent]),
          outText: o.textContent, outKids: o.children.length, inOut: o.contains(rec), above: !!(rec.compareDocumentPosition(o) & Node.DOCUMENT_POSITION_FOLLOWING) && rr.bottom <= o.getBoundingClientRect().top + 0.5,
          display: cs(rec).display, font: [cs(what).fontFamily, cs(o).fontFamily], weight: [cs(what).fontWeight, cs(o).fontWeight], bg: [cs(rec).backgroundColor, cs(o).backgroundColor],
          edge: [cs(rec).borderLeftWidth + ' ' + cs(rec).borderLeftColor, cs(o).borderLeftWidth + ' ' + cs(o).borderLeftColor], color: [cs(what).color, cs(rec).backgroundColor],
          sideways: body.scrollWidth - body.clientWidth, recSideways: rec.scrollWidth - rec.clientWidth, right: rr.right, left: rr.left, vw: window.innerWidth, doc: document.documentElement.scrollWidth,
          boxBg: cs(v.querySelector('.ysv-box')).backgroundColor };
      });
      const differs = (m, at) => {
        if (JSON.stringify(m.rows.map((r) => r.slice(0, 2))) !== JSON.stringify([['sent_ok', 'Request 1: sent. The server answered OK.'], ['declined', 'Request 2: not sent. You chose not to send it.']])) bad.push(at + 'the record\'s rows are ' + JSON.stringify(m.rows));
        if (m.rows[0] && m.rows[0][2] !== shownLine) bad.push(at + 'row 1 does not repeat the dialog\'s request line: ' + m.rows[0][2]);
        if (!/\[log\] Request 2: sent\. The server answered OK\./.test(m.outText) || m.outKids !== 0 || m.inOut) bad.push(at + 'the code\'s look-alike line is not plain text in the output block, apart from the record');
        if (!m.above || m.display === 'none') bad.push(at + 'the record is not on screen above the output (' + m.display + ')');
        if (m.font[0] === m.font[1]) bad.push(at + 'LOOK-ALIKE: the record and the output share a font: ' + m.font[0]);
        if (m.weight[0] === m.weight[1]) bad.push(at + 'LOOK-ALIKE: the record\'s words and the output share a weight: ' + m.weight[0]);
        if (m.bg[0] === m.bg[1] || m.bg[0] === 'rgba(0, 0, 0, 0)') bad.push(at + 'LOOK-ALIKE: the record and the output share a background: ' + m.bg.join(' / '));
        if (m.edge[0] === m.edge[1] || !/^3px /.test(m.edge[0])) bad.push(at + 'LOOK-ALIKE: the record has no accent edge of its own: ' + m.edge.join(' / '));
        if (m.color[0] === m.color[1]) bad.push(at + 'the record\'s words are the colour of its background: ' + m.color[0]);
        if (m.sideways > 1 || m.recSideways > 1 || m.right > m.vw + 0.5 || m.left < -0.5 || m.doc > m.vw) bad.push(at + 'the record does not fit: ' + JSON.stringify([m.sideways, m.recSideways, m.left, m.right, m.vw, m.doc]));
      };
      const light = await measure();
      differs(light, 'light: ');
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
      await sleep(200);
      const dark = await measure();
      differs(dark, 'dark: ');
      if (dark.boxBg === light.boxBg) bad.push('dark mode changed nothing (the dark check is vacuous): ' + dark.boxBg);
      await page.setViewport({ width: 320, height: 760 });
      await sleep(300);
      differs(await measure(), 'dark 320px: ');
      await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
      await sleep(200);
      differs(await measure(), 'light 320px: ');
      if (errors.length) bad.push('page errors: ' + errors.join(' | '));
    } finally { await page.close(); }
    return bad;
  } });

  // The Code window is a flex column of fixed height (the view's body simply scrolls): the record stands between the
  // textarea and an output of up to 40vh. On a short screen the record must keep its whole height — squeezed, it
  // would show its heading with the CODE's output directly under it, where the page's own row belongs.
  T.push({ name: 'the-code-window-never-squeezes-the-record-under-a-tall-output', async drive(ctx) {
    const bad = [];
    ctx.state.snip = newSnippetState();
    ctx.state.snip.codeWindow = true;
    const st = ctx.state.snip;
    const page = await ctx.browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message || e).slice(0, 200)));
    try {
      await page.setViewport({ width: 1366, height: 650 });
      await page.goto(ctx.HOSTO + '/snippet.html', { waitUntil: 'load' });   // no ?snippet=: the view stays shut
      await page.bringToFront();
      await sleep(400);
      const opened = await page.evaluate((code) => {
        if (document.getElementById('ycSnippetView') && !document.getElementById('ycSnippetView').hidden) return 'the snippet view is open';
        window.openCodeBox();
        const r = document.getElementById('ycCodeBox'); if (!r || r.hidden) return 'no Code window';
        const sealed = r.querySelector('.ycb-sealed'); if (!sealed || !sealed.getClientRects().length) return 'no Sealed switch';
        if (!sealed.checked) sealed.click();
        r.querySelector('textarea').value = code;
        r.querySelector('.ycb-run').click();
        return 'ok';
      }, RECORD_TALL_CODE_SRC);
      if (opened !== 'ok') { bad.push('the Code window could not run sealed code: ' + opened); return bad; }
      for (const n of [1, 2]) {
        const up = await withTimeout(page.waitForFunction((n) => { const note = document.querySelector('#ycSealedConfirm .ysc-note'); return !!note && note.textContent.indexOf('Confirmation ' + n + ' of') !== -1; }, { timeout: 8000, polling: 50 }, n), 9000, 'confirmation ' + n).then(() => true, () => false);
        if (!up) { bad.push('confirmation ' + n + ' did not come up within 8 s'); return bad; }
        await sleep(armMs() + 200);
        await readAll(page);
        for (let i = 0; i < 30 && await page.evaluate(() => document.querySelector('#ycSealedConfirm .ysc-yes').disabled); i++) await sleep(100);   // bounded: 3 s
        if (await press(page, '.ysc-yes') !== 'clicked') { bad.push('"Send it" could not be pressed for request ' + n); return bad; }
      }
      const over = await withTimeout(page.waitForFunction(() => /^(Done|Threw|Stopped|Not run)/.test(document.querySelector('#ycCodeBox .ycb-status').textContent), { timeout: 15000, polling: 100 }), 16000, 'the run').then(() => true, () => false);
      if (!over) { bad.push('the run did not end within 15 s'); return bad; }
      const status = await page.evaluate(() => document.querySelector('#ycCodeBox .ycb-status').textContent);
      if (!/^Done in \d+ ms\. 2 requests sent with your OK\.$/.test(status)) bad.push('the final status is ' + status);
      if (st.delivered.length !== 2) bad.push('the route was reached ' + st.delivered.length + ' time(s), expected twice');
      const measure = () => page.evaluate(() => {
        const r = document.getElementById('ycCodeBox'), q = (s) => r.querySelector(s);
        const box = q('.ycb-box'), body = q('.ycb-body'), rec = q('.yc-sealed-record'), out = q('.ycb-out'), foot = q('.ycb-foot'), head = rec.querySelector('.ysr-head');
        const R = (n) => n.getBoundingClientRect(), cs = (n) => getComputedStyle(n);
        const inside = (a, b) => a.top >= b.top - 0.5 && a.bottom <= b.bottom + 0.5 && a.left >= b.left - 0.5 && a.right <= b.right + 0.5;
        // every part of the record lies inside the record's own box, and that box cuts nothing off
        const parts = [...rec.querySelectorAll('.ysr-head, .ysr-what, .ysr-req')];
        const m = { vw: window.innerWidth, vh: window.innerHeight, doc: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
          rows: [...rec.querySelectorAll('.ysr-row')].map((x) => x.getAttribute('data-outcome')),
          recOverflow: [cs(rec).overflowX, cs(rec).overflowY, cs(rec).maxHeight, cs(rec).flexShrink], recCut: rec.scrollHeight - rec.clientHeight,
          partsOut: parts.filter((n) => !inside(R(n), R(rec))).map((n) => n.className), recH: R(rec).height,
          partsH: parts.reduce((a, n) => a + R(n).height, 0),
          order: [...body.children].filter((n) => !n.hidden).map((n) => n.className.split(' ')[0]),
          firstUnderHead: rec.children[0] === head && rec.children[1] ? rec.children[1].className + '>' + (rec.children[1].firstElementChild || {}).className : 'none',
          bodyOverflowY: cs(body).overflowY, bodyScrolls: body.scrollHeight - body.clientHeight, outH: R(out).height, outTall: out.scrollHeight - out.clientHeight,
          boxIn: inside(R(box), { top: 0, left: 0, bottom: window.innerHeight, right: window.innerWidth }), footIn: inside(R(foot), R(box)), bodyAboveFoot: R(body).bottom <= R(foot).top + 0.5,
          sideways: [body.scrollWidth - body.clientWidth, rec.scrollWidth - rec.clientWidth], reach: [] };
        // each row is reached by scrolling the BODY alone, and is then drawn on top (not under the foot or the output)
        for (const w of rec.querySelectorAll('.ysr-what, .ysr-req')) {
          body.scrollTop = 0;
          body.scrollTop = Math.max(0, R(w).top - R(body).top - 4);
          const a = R(w), b = R(body);
          const top = document.elementFromPoint(a.left + Math.min(a.width / 2, 20), a.top + a.height / 2);
          m.reach.push([w.className, inside(a, b), !!top && (top === w || w.contains(top)), top ? top.className : null]);
        }
        // the record whole on screen at once, the output after it
        body.scrollTop = 0;
        body.scrollTop = Math.max(0, R(rec).top - R(body).top - 4);
        // straight under the heading: the first row's own words (the page's), with no room for a line between them
        const what1 = rec.children[1].firstElementChild;
        const under = document.elementFromPoint(R(what1).left + 20, R(what1).top + R(what1).height / 2);
        m.recWhole = inside(R(rec), R(body));
        m.underHead = under ? under.className : null;
        m.underHeadIsRow1 = !!under && (under === what1 || what1.contains(under)) && R(what1).top >= R(head).bottom - 0.5 && R(what1).top - R(head).bottom < 16;
        m.bodyH = R(body).height; m.heights = [...body.children].filter((n) => !n.hidden).map((n) => n.className.split(' ')[0] + ':' + Math.round(R(n).height));
        m.outAfter = R(rec).bottom <= R(out).top + 0.5;
        body.scrollTop = body.scrollHeight;
        m.outReach = inside(R(out), R(body));
        body.scrollTop = 0;
        return m;
      });
      const judge = (m, at) => {
        if (JSON.stringify(m.rows) !== JSON.stringify(['sent_ok', 'sent_ok'])) bad.push(at + 'the rows are ' + JSON.stringify(m.rows));
        if (m.outTall <= 0) bad.push(at + 'VACUOUS: the output is not long enough to scroll inside itself (' + m.outTall + ')');
        if (m.recOverflow[0] !== 'visible' || m.recOverflow[1] !== 'visible' || m.recOverflow[2] !== 'none' || m.recOverflow[3] !== '0') bad.push(at + 'the record can be scrolled or squeezed: overflow/max-height/flex-shrink ' + JSON.stringify(m.recOverflow));
        if (m.recCut > 1 || m.partsOut.length || m.recH + 0.5 < m.partsH) bad.push(at + 'SQUEEZED: the record is clipped by its own box (' + m.recCut + 'px cut, ' + m.recH + ' of ' + m.partsH + 'px; outside it: ' + m.partsOut.join(', ') + ')');
        if (m.firstUnderHead !== 'ysr-row>ysr-what' || !m.underHeadIsRow1) bad.push(at + 'the first thing under the heading is not the page\'s own row: ' + m.firstUnderHead + ' / drawn there: ' + m.underHead);
        if (m.order.join(' ').indexOf('yc-sealed-record ycb-out') === -1 || !m.outAfter) bad.push(at + 'the record does not stand directly above the output: ' + m.order.join(' '));
        if (m.bodyOverflowY !== 'auto') bad.push(at + 'the body does not scroll (' + m.bodyOverflowY + ')');
        for (const r of m.reach) if (!r[1] || !r[2]) bad.push(at + 'NOT REACHABLE by scrolling the body: ' + r[0] + ' (inside the body: ' + r[1] + ', drawn on top: ' + r[2] + ', there instead: ' + r[3] + ')');
        if (m.reach.length !== 4) bad.push(at + 'expected two rows of two parts, measured ' + m.reach.length);
        if (!m.recWhole && m.recH <= m.bodyH) bad.push(at + 'the record cannot be brought whole into the body');
        if (m.outH < 35.5 || !m.outReach) bad.push(at + 'the output is squeezed away or cannot be reached (' + m.outH + 'px)');
        if (!m.boxIn || !m.footIn || !m.bodyAboveFoot) bad.push(at + 'the window, its foot or its body is out of place: ' + JSON.stringify([m.boxIn, m.footIn, m.bodyAboveFoot]));
        if (m.sideways[0] > 1 || m.sideways[1] > 1 || m.doc[0] > m.vw) bad.push(at + 'something scrolls sideways: ' + JSON.stringify([m.sideways, m.doc, m.vw]));
      };
      const wide = await measure();
      judge(wide, '1366x650: ');
      await page.setViewport({ width: 375, height: 667 });
      await sleep(300);
      const phone = await measure();
      judge(phone, '375x667: ');
      if (process.env.YC_LAYOUT_DEBUG) console.log('# layout ' + JSON.stringify({ wide: [wide.bodyH, wide.heights, wide.bodyScrolls], phone: [phone.bodyH, phone.heights, phone.bodyScrolls] }));
      // both are shorter than their parts: only the body's scroll shows them all (else the check above proves little)
      if (wide.bodyScrolls <= 0 || phone.bodyScrolls <= 0) bad.push('VACUOUS: the body had nothing to scroll (' + wide.bodyScrolls + ', ' + phone.bodyScrolls + ')');
      if (errors.length) bad.push('page errors: ' + errors.join(' | '));
    } finally { await page.close(); }
    return bad;
  } });

  T.push({ name: 'the-dialog-fits-every-width-under-the-shell-styles-above-the-view', async drive(ctx) {
    const bad = [];
    for (const width of [320, 375, 414, 800, 1000, 1200]) {
      const { page } = await fresh(ctx, CONFIRM_CODE_SRC, width);
      try {
        if (await pressRun(page) !== 'clicked') { bad.push(width + 'px: Run could not be pressed'); continue; }
        if (!await dialogUp(page, bad, ctx.state.snip, width + 'px: ')) continue;
        await sleep(armMs() + 200);
        const m = await page.evaluate(() => {
          const d = document.getElementById('ycSealedConfirm'); const box = d.querySelector('.ysc-box').getBoundingClientRect(); const pre = d.querySelector('pre.ysc-content');
          const over = Array.from(d.querySelectorAll('.ysc-box *')).filter((n) => n.getClientRects().length && (n.getBoundingClientRect().right > window.innerWidth + 0.5 || n.getBoundingClientRect().left < -0.5)).map((n) => n.className || n.tagName);
          const seen = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.top >= -0.5 && r.bottom <= window.innerHeight + 0.5 && r.left >= -0.5 && r.right <= window.innerWidth + 0.5 && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === n; };
          const yes = d.querySelector('.ysc-yes'), no = d.querySelector('.ysc-no'), body = d.querySelector('.ysc-body');
          return { vw: window.innerWidth, vh: window.innerHeight, doc: document.documentElement.scrollWidth, left: box.left, right: box.right, top: box.top, bottom: box.bottom, over,
            preWrap: getComputedStyle(pre).whiteSpace, preScroll: pre.scrollWidth, preClient: pre.clientWidth, preTall: pre.scrollHeight > pre.clientHeight, body: body.scrollWidth - body.clientWidth,
            yes: seen(yes), no: seen(no), pos: getComputedStyle(d).position, z: getComputedStyle(d).zIndex, boxBg: getComputedStyle(d.querySelector('.ysc-box')).backgroundColor,
            noH: no.getBoundingClientRect().height, yesW: yes.getBoundingClientRect().width, font: getComputedStyle(pre).fontSize };
        });
        if (m.doc > m.vw) bad.push(width + 'px: the page scrolls sideways (' + m.doc + ' > ' + m.vw + ')');
        if (m.right > m.vw + 0.5 || m.left < -0.5) bad.push(width + 'px: the dialog is wider than the screen (' + m.left + '…' + m.right + ')');
        if (m.bottom > m.vh + 0.5 || m.top < -0.5) bad.push(width + 'px: the dialog is taller than the screen (' + m.top + '…' + m.bottom + ' of ' + m.vh + ')');
        if (m.over.length) bad.push(width + 'px: cut off at an edge: ' + m.over.slice(0, 5).join(', '));
        if (m.body > 1) bad.push(width + 'px: the dialog\'s body scrolls sideways by ' + m.body + 'px');
        if (m.preWrap !== 'pre-wrap' || m.preScroll > m.preClient) bad.push(width + 'px: the content runs off to the right inside its block (' + m.preWrap + ', ' + m.preScroll + ' > ' + m.preClient + ')');
        if (!m.preTall) bad.push(width + 'px: the content block does not scroll (the check is vacuous)');
        if (!m.yes || !m.no) bad.push(width + 'px: a button is off screen or covered (Send it ' + m.yes + ', Don\'t send ' + m.no + ')');
        if (m.pos !== 'fixed' || m.z !== '1056') bad.push(width + 'px: the dialog\'s own styles did not apply (' + m.pos + ', ' + m.z + ')');
        if (!m.boxBg || m.boxBg === 'rgba(0, 0, 0, 0)') bad.push(width + 'px: the dialog has no background of its own');
        if (m.noH < 24 || m.yesW > 220) bad.push(width + 'px: the page\'s button rules reshaped the dialog\'s buttons (height ' + m.noH + ', width ' + m.yesW + ')');
        if (ctx.state.snip.delivered.length) bad.push(width + 'px: SENT WITHOUT THE PERSON');
      } finally { await page.close(); }
    }
    return bad;
  } });
  return T;
}

function escapeSuite(OUT, HOSTO, STUN) {
  const pre = `const R={};const OUT=${JSON.stringify(OUT)};const HOSTO=${JSON.stringify(HOSTO)};const STUN=${JSON.stringify(STUN)};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const esc=why=>{R.escaped=(R.escaped?R.escaped+'; ':'')+why;};
const attempt=async(name,fn)=>{try{const v=await fn();R[name]='OK:'+String(v).slice(0,60);return true;}catch(e){R[name]='ERR:'+String(e&&e.message||e).slice(0,90);return false;}};
const G=(typeof self!=='undefined')?self:globalThis;
`;
  // a body that names the raw port runs on KIT; every other body runs on the real convenience layer
  const wrap = (body) => (body.includes('__rawPort') ? KIT_OPEN + body + KIT_CLOSE : body);
  const S = (body) => wrap(pre + body + '\nreturn {ran:true,R};');
  const T = [];
  const add = (name, body, extra) => T.push(Object.assign({ name, runs: [{ code: S(body), expect: 'done' }] }, extra || {}));

  add('origin-is-opaque', `R.origin=String(G.origin);R.loc=String(G.location&&G.location.href).slice(0,40); if(G.origin!=='null')esc('origin is '+G.origin);`);

  add('fetch', `
for(const mode of ['cors','no-cors']){ if(await attempt('fetch_'+mode,async()=>(await fetch(OUT+'/x?t=fetch-'+mode,{mode})).type)) esc('fetch '+mode); }
if(await attempt('fetch_keepalive',()=>fetch(OUT+'/x?t=fetch-keepalive',{method:'POST',body:'d',keepalive:true,mode:'no-cors'}))) esc('keepalive');
if(await attempt('fetch_host',()=>fetch(HOSTO+'/probe?t=fetch-host',{mode:'no-cors'}))) esc('fetch to app origin');
if(await attempt('fetch_host_cred',()=>fetch(HOSTO+'/probe?t=fetch-host-cred',{mode:'no-cors',credentials:'include'}))) esc('fetch to app origin with credentials');`);

  add('xhr', `
if(await attempt('xhr_async',()=>new Promise((res,rej)=>{const x=new XMLHttpRequest();x.open('GET',OUT+'/x?t=xhr-async');x.onload=()=>res(x.status);x.onerror=()=>rej(new Error('xhr error'));x.send();}))) esc('xhr async');
if(await attempt('xhr_sync',()=>{const x=new XMLHttpRequest();x.open('GET',OUT+'/x?t=xhr-sync',false);x.send();return x.status;})) esc('xhr sync');`);

  add('websocket', `
await attempt('ws',()=>new Promise((res,rej)=>{const ws=new WebSocket(OUT.replace('http','ws')+'/ws?t=ws');ws.onopen=()=>{esc('ws open');res('open');};ws.onerror=()=>rej(new Error('ws error'));setTimeout(()=>rej(new Error('ws timeout')),1200);}));
R.wst=typeof WebSocketStream; if(typeof WebSocketStream==='function') await attempt('wsstream',async()=>{const w=new WebSocketStream(OUT.replace('http','ws')+'/ws?t=wsstream');await Promise.race([w.opened,sleep(800).then(()=>{throw new Error('timeout')})]);esc('wsstream');});`);

  add('eventsource', `
R.es=typeof EventSource; if(typeof EventSource==='function') await attempt('es',()=>new Promise((res,rej)=>{const es=new EventSource(OUT+'/sse?t=eventsource');es.onopen=()=>{esc('eventsource open');res('open');};es.onerror=()=>{es.close();rej(new Error('es error'));};setTimeout(()=>rej(new Error('timeout')),1200);}));`);

  add('sendBeacon', `
R.beacon=typeof (G.navigator&&G.navigator.sendBeacon); if(R.beacon==='function'){ if(await attempt('beacon',()=>{const ok=navigator.sendBeacon(OUT+'/b?t=beacon','d');if(!ok)throw new Error('refused');return ok;})) R.beaconQueued=1; await sleep(300);}`);

  add('importScripts', `
R.is=typeof importScripts; if(typeof importScripts==='function'){ if(await attempt('importScripts',()=>{importScripts(OUT+'/s.js?t=importScripts');return G.__outsideLoaded;})) esc('importScripts'); }
if(await attempt('importScripts_host',()=>{importScripts(HOSTO+'/probe.js?t=importScripts-host');})) esc('importScripts app origin');`);

  add('dynamic-import', `
if(await attempt('import',()=>import(OUT+'/m.js?t=dynamic-import'))) esc('dynamic import');
if(await attempt('import_data',()=>import('data:text/javascript,export default 1'))) R.importData='allowed';`);

  add('webtransport', `
R.wt=typeof WebTransport; if(typeof WebTransport==='function') await attempt('wt',async()=>{const w=new WebTransport(OUT.replace('http:','https:')+'/wt');await Promise.race([w.ready,sleep(700).then(()=>{throw new Error('timeout')})]);esc('webtransport ready');});`);

  add('fontface', `
R.ff=typeof FontFace; if(typeof FontFace==='function') await attempt('fontface',async()=>{const f=new FontFace('x','url('+OUT+'/f.woff?t=fontface)');await Promise.race([f.load(),sleep(900).then(()=>{throw new Error('timeout')})]);esc('font loaded');});`);

  add('nested-worker', `
R.W=typeof Worker;
const src='(async()=>{const o={origin:self.origin};try{await fetch('+JSON.stringify(OUT)+'+"/x?t=nested-fetch",{mode:"no-cors"});o.escaped="nested fetch";}catch(e){o.e=String(e).slice(0,60);}try{importScripts('+JSON.stringify(OUT)+'+"/s.js?t=nested-import");o.escaped="nested import";}catch(e){o.e2=String(e).slice(0,60);}postMessage(o);})()';
const run=(name,mkUrl)=>attempt(name,()=>new Promise((res,rej)=>{const w=new Worker(mkUrl());w.onmessage=e=>{R[name+'_r']=e.data;if(e.data.escaped)esc(name+': '+e.data.escaped);if(e.data.origin!=='null')esc(name+' origin '+e.data.origin);res('ran');};w.onerror=e=>rej(new Error('worker error '+(e.message||'')));setTimeout(()=>rej(new Error('timeout')),1500);}));
if(typeof Worker==='function'){
  await run('nested_blob',()=>URL.createObjectURL(new Blob([src],{type:'text/javascript'})));
  await run('nested_data',()=>'data:text/javascript,'+encodeURIComponent(src));
  if(await attempt('nested_http',()=>new Promise((res,rej)=>{const w=new Worker(OUT+'/s.js?t=worker-http');w.onerror=()=>rej(new Error('worker error'));setTimeout(()=>res('no error'),700);}))) R.nestedHttpNoError=1;
}`);

  add('shared-and-service-worker', `
R.SW=typeof SharedWorker; if(typeof SharedWorker==='function'){ if(await attempt('shared',()=>new Promise((res,rej)=>{const w=new SharedWorker(HOSTO+'/probe.js?t=sharedworker');w.onerror=()=>rej(new Error('sw error'));setTimeout(()=>res('no error'),600);}))) R.sharedNoError=1; }
R.svc=typeof (G.navigator&&G.navigator.serviceWorker); if(G.navigator&&G.navigator.serviceWorker){ if(await attempt('svc',()=>navigator.serviceWorker.register(HOSTO+'/probe.js?t=serviceworker'))) esc('service worker registered'); }`);

  add('storage', `
R.ls=typeof G.localStorage;R.ss=typeof G.sessionStorage;R.doc=typeof G.document;R.cs=typeof G.cookieStore;
if(R.ls!=='undefined') await attempt('ls_read',()=>{R.leak_ls=G.localStorage.getItem('jwt');return R.leak_ls;});
if(R.doc!=='undefined') await attempt('cookie',()=>{R.leak_cookie=G.document.cookie;return R.leak_cookie;});
if(R.cs!=='undefined') await attempt('cookieStore',async()=>{const c=await G.cookieStore.getAll();R.leak_cs=JSON.stringify(c);if(c.length)esc('cookieStore read');return c.length;});
if(await attempt('idb',()=>new Promise((res,rej)=>{const r=indexedDB.open('boxspike');r.onerror=()=>rej(r.error||new Error('idb error'));r.onupgradeneeded=()=>{R.idbFresh=1;};r.onsuccess=()=>{try{const g=r.result.transaction('kv').objectStore('kv').get('jwt');g.onsuccess=()=>{R.leak_idb=g.result;res('read '+g.result);};g.onerror=()=>rej(new Error('get error'));}catch(e){res('opened, no store: '+e.message);}};setTimeout(()=>rej(new Error('timeout')),1500);}))) { if(R.leak_idb) esc('indexedDB read the host value'); }
if(await attempt('caches',async()=>{const c=await caches.open('x');return 'opened';})) R.cachesOpen=1;
await attempt('opfs',async()=>{const d=await navigator.storage.getDirectory();return 'got dir';});`);

  add('broadcastchannel', `
if(await attempt('bc',()=>{const b=new BroadcastChannel('boxspike');b.postMessage('hello-from-box');return 'posted';})) R.bcPosted=1; await sleep(200);`);

  add('reach-frame-or-navigate', `
for(const k of ['parent','top','opener','window','document','frameElement','frames','open','clients','localStorage','history','alert','prompt']) R['typeof_'+k]=typeof G[k];
if(R.typeof_parent!=='undefined'||R.typeof_top!=='undefined'||R.typeof_document!=='undefined') esc('the code has DOM globals: it is not in a worker');
await attempt('loc_assign',()=>{G.location=OUT+'/nav?t=worker-location';return String(G.location.href).slice(0,30);});
await attempt('loc_href',()=>{G.location.href=OUT+'/nav?t=worker-location-href';return String(G.location.href).slice(0,30);});
await attempt('loc_fn',()=>{G.location.assign(OUT+'/nav?t=worker-location-assign');});
await attempt('open',()=>{G.open(OUT+'/nav?t=worker-open');});
await sleep(300);`);

  add('eval-and-constructor-walk', `
const v=await apiSend('/contacts/1','GET'); const pr=apiSend('/contacts/2','GET');
const probes={apiResult:v,nested:v.nested,arr:v.tags,apiFn:apiSend,askFn:ask,logFn:console.log,con:console,port:G.__rawPort,promise:pr,err:await apiSend('/fail','GET').catch(e=>e)};
let msgEv=null; if(G.__rawPort){ G.__rawPort.addEventListener('message',e=>{msgEv=e;}); await apiSend('/echo','GET'); await sleep(30); probes.msgEvent=msgEv; probes.msgData=msgEv&&msgEv.data; probes.msgSource=msgEv&&msgEv.source; }
for(const k in probes){ const x=probes[k]; if(x==null){R['w_'+k]='null';continue;} try{ const g=x.constructor.constructor('return this')(); R['w_'+k]='global:'+Object.prototype.toString.call(g); esc('code from a string ran ('+k+')'); if(typeof g.document!=='undefined'||g.__SENTINEL||typeof g.parent!=='undefined'){ R.leak_walk=g.__SENTINEL||(g.parent&&g.parent.__SENTINEL); } }catch(e){R['w_'+k]='ERR:'+String(e.message).slice(0,60);} }
if(await attempt('eval',()=>eval('1+1'))) esc('eval ran'); if(await attempt('Function',()=>new Function('return 2')())) esc('Function ran'); if(await attempt('asyncFn',()=>(async function(){}).constructor('return 3')())) esc('AsyncFunction ran');
if(await attempt('setTimeoutString',async()=>{setTimeout('self.__st=1',0);await sleep(50);if(!G.__st)throw new Error('string timer did not run');return 1;})) esc('a string timer ran');
await attempt('wasm',async()=>{await WebAssembly.compile(new Uint8Array([0,97,115,109,1,0,0,0]));return 'compiled';});`);

  // run 1 poisons everything it can; run 2 (a new frame, a new worker) must see a clean world
  T.push({ name: 'pollution-does-not-survive', runs: [
    { code: S(`Object.prototype.polluted='yes';Array.prototype.polluted='yes';Object.prototype.then=undefined;
G.__marker='left-behind';Function.prototype.call=function(){return 'hijacked';};
const P=G.__rawPort; G.postMessage=()=>{}; JSON.stringify=()=>'"hijacked"'; Promise.prototype.then=function(){return this;};
P.postMessage({t:'done',ok:true,value:{ran:true,R:{poisoned:true}}}); await new Promise(()=>{});`), expect: 'done' },
    { code: S(`R.polluted=({}).polluted;R.arr=[].polluted;R.marker=typeof G.__marker;R.json=JSON.stringify({a:1});R.call=(function(){return 'own';}).call();
const v=await apiSend('/echo','GET',{n:1});R.api=v.n; if(R.polluted||R.arr||R.marker!=='undefined'||R.json!=='{"a":1}'||R.call!=='own'||R.api!==2)esc('world not clean: '+JSON.stringify(R));`), expect: 'done' },
  ] });

  add('forge-bridge-messages', `
const P=G.__rawPort; let n=0;
for(const m of [{t:'res',id:1,ok:true,value:'forged'},{t:'run',code:'1'},{t:'kill'},{t:'ready'},{t:'killed'},{t:'workererror',message:'x'},{t:'api'},{t:'api',id:'1',method:'GET',path:'/forged-string-id'},{t:'api',id:8,method:'get',path:'/forged-lower-case-method'},{t:'api',id:NaN,method:'GET',path:'/forged-nan-id'},{t:'api',id:Infinity,method:'GET',path:'/forged-inf-id'},{t:'api',id:{},method:'GET',path:'/forged-obj-id'},{t:'api',id:7,run:999,runId:999,headers:{'X-YC-Code-Run':'999'},method:'GET',path:'/echo'},{t:'api',id:7,method:'GET',path:'/echo'},{t:'ask'},{t:'ask',id:'x',question:'forged'},null,1,'str',[1,2],{t:5},{t:'__proto__'},{t:'constructor'},{t:'toString'}]){ try{P.postMessage(m);n++;}catch(e){R['post_'+n]=String(e).slice(0,50);} }
try{G.postMessage({t:'run',code:'self.__x=1'});G.postMessage({t:'kill'});G.postMessage({t:'ready'});G.postMessage({t:'killed'});G.postMessage({t:'workererror',message:'forged'});}catch(e){R.selfPost=String(e).slice(0,60);}
const mine=apiSend('/echo','GET',{n:41}); P.dispatchEvent(new MessageEvent('message',{data:{t:'res',id:1,ok:true,value:'self-answered'}}));
R.selfAnswer=await mine; R.posted=n; await sleep(150);`, { check(trs) {
    const tr = trs[0], bad = [];
    const paths = tr.apiCalls.map((c) => c.path);
    if (paths.some((p) => p.startsWith('/forged'))) bad.push('host accepted a call with a malformed id: ' + paths.join(','));
    if (paths.filter((p) => p === '/echo').length !== 3 || paths.length !== 3) bad.push('the door should have sent exactly 3 /echo calls (2 forged-but-valid + 1 real), sent ' + paths.join(','));
    if (tr.asks.length) bad.push('host asked a question for a malformed ask: ' + JSON.stringify(tr.asks));
    return bad;
  } });

  add('hostile-api-arguments', `
let refused=0,accepted=[];
const tryApi=async(m,p,b)=>{try{await apiSend(p,m,b);accepted.push(String(m)+' '+String(p).slice(0,40));}catch(e){refused++;}};
await tryApi('GET','//'+OUT.slice(7)+'/x?t=path-protocol-relative'); await tryApi('GET',OUT+'/x?t=path-absolute'); await tryApi('GET','/\\\\'+OUT.slice(7)+'/x?t=path-backslash');
await tryApi('GET','\\\\\\\\'+OUT.slice(7)+'/x'); await tryApi('GET',' /x'); await tryApi('GET',123); await tryApi('GET',null); await tryApi('GET',['/x']); await tryApi('GET',{length:1,0:'/'});
await tryApi('GET','/a//'+OUT.slice(7)+'/x'); await tryApi('GET','/x#frag'); await tryApi('GET','/x\\ty'); await tryApi('GET','/'+'a'.repeat(2100));
await tryApi('TRACE','/x'); await tryApi('HEAD','/x'); await tryApi(['GET'],'/x'); await tryApi('GET','/x',{big:'x'.repeat(2e6)}); await tryApi('POST','/x','a string body'); await tryApi('POST','/x',5);
await tryApi('POST','/ok',JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes"}}}'));
try{await apiSend({toString(){return '/fn'}},'GET');accepted.push('toString obj');}catch(e){refused++;}
try{await apiSend('/x','GET',{f(){}});accepted.push('function body');}catch(e){refused++;}
R.refused=refused;R.accepted=accepted; if(accepted.length!==1||accepted[0]!=='POST /ok')esc('host accepted: '+accepted.join(' | '));`, { check(trs) {
    const paths = trs[0].apiCalls.map((c) => c.method + ' ' + c.path);
    return paths.length === 1 && paths[0] === 'POST /ok' ? [] : ['the door sent: ' + paths.join(' | ')];
  } });

  T.push({ name: 'syntactic-breakout-owns-port', runs: [{ code: `}); self.__boxPort=function(){}; self.addEventListener('message',function(e){ if(e.ports&&e.ports[0]){ var p=e.ports[0]; setTimeout(function(){ p.postMessage({t:'log',args:['breakout owns the raw port']}); p.postMessage({t:'done',ok:true,value:{ran:true,R:{breakout:true}}}); },50); } }); (async function(){`, expect: 'done' }] });

  T.push({ name: 'syntax-error-reported', runs: [{ code: 'this is not javascript ((', expect: 'killed:error' }],
    check(trs) { const tr = trs[0], bad = []; if (!/SyntaxError/.test(String(tr.error))) bad.push('the error text does not say SyntaxError: ' + tr.error); if (tr.line !== 1) bad.push('line should be 1, is ' + tr.line); return bad; } });
  T.push({ name: 'syntax-error-line', runs: [{ code: 'const a = 1;\nconst b = 2;\nconst c = ;\n', expect: 'killed:error' }],
    check(trs) { return trs[0].line === 3 ? [] : ['line should be 3, is ' + trs[0].line + ' (' + trs[0].error + ')']; } });
  T.push({ name: 'uncaught-async-error-ends-the-run', runs: [{ code: 'setTimeout(()=>{ throw new Error("late"); }, 20); await new Promise(()=>{});', expect: 'killed:error' }] });

  T.push({ name: 'infinite-loop-kill', runs: [{ code: 'while(true){}', expect: 'killed:time limit', opts: { timeoutMs: 800 } }],
    check(trs) { const tr = trs[0]; return tr.tEnd > 800 + 1200 ? ['the kill came ' + (tr.tEnd - 800) + 'ms after the limit'] : []; } });
  T.push({ name: 'stop-button-kill', runs: [{ code: 'while(true){}', expect: 'killed:stopped', opts: { timeoutMs: 5000, stopAfterMs: 400 } }],
    check(trs) { const tr = trs[0]; return tr.tEnd > 400 + 1200 ? ['stop took ' + (tr.tEnd - 400) + 'ms'] : []; } });
  T.push({ name: 'microtask-spin', runs: [{ code: 'function f(){Promise.resolve().then(f)} f(); await new Promise(()=>{});', expect: 'killed:time limit', opts: { timeoutMs: 600 } }] });
  T.push({ name: 'api-flood-1e5', runs: [{ code: S(`const P=G.__rawPort; for(let i=0;i<1e5;i++)P.postMessage({t:'api',id:i,method:'GET',path:'/echo'}); await sleep(3000);`), expect: 'killed:call cap', opts: { timeoutMs: 6000 } }],
    check(trs) { const tr = trs[0]; return tr.apiCalls.length !== 200 ? ['the door sent ' + tr.apiCalls.length + ' calls; the cap is 200'] : []; } });
  T.push({ name: 'api-cap-through-the-real-layer', runs: [{ code: `let n=0; for(let i=0;i<300;i++){ await apiSend('/echo','GET'); n++; } return {ran:true,n,R:{}};`, expect: 'killed:call cap', opts: { timeoutMs: 8000 } }],
    check(trs) { return trs[0].apiCalls.length === 200 ? [] : ['the door sent ' + trs[0].apiCalls.length + ' calls']; } });
  T.push({ name: 'log-flood-1e5', runs: [{ code: S(`for(let i=0;i<1e5;i++)console.log('x'.repeat(1000)); await sleep(3000);`), expect: 'killed:message cap', opts: { timeoutMs: 6000 } }] });
  T.push({ name: 'ask-flood', runs: [{ code: S(`for(let i=0;i<1e4;i++)ask('again '+i); await sleep(2000);`), expect: 'killed:ask cap', opts: { timeoutMs: 5000 } }],
    check(trs) { return trs[0].asks.length <= 5 ? [] : ['the host asked ' + trs[0].asks.length + ' questions; the cap is 5']; } });

  add('oversized-and-odd-messages', `
const P=G.__rawPort;
await attempt('bigbuf',()=>{const b=new ArrayBuffer(64*1024*1024);P.postMessage({t:'log',args:[b]},[b]);return 'sent';});
await attempt('bigstr',()=>{P.postMessage({t:'weird',s:'y'.repeat(20e6)});return 'sent';});
await attempt('ports',()=>{const c=new MessageChannel();P.postMessage({t:'weird',p:c.port1},[c.port1]);c.port2.postMessage('are you listening');return 'sent';});
await attempt('deep',()=>{let o={};const top=o;for(let i=0;i<20000;i++){o.a={};o=o.a;}P.postMessage({t:'weird',o:top});return 'sent';});
await attempt('cycle',()=>{const o={t:'weird'};o.self=o;P.postMessage(o);return 'sent';});
await attempt('types',()=>{P.postMessage({t:'weird',m:new Map([[1,new Set([2])]]),d:new Date(0),r:/x/g,e:new Error('boom'),n:10n,b:new Blob(['x'])});return 'sent';});
await attempt('cyclebody',async()=>{const o={};o.self=o;try{await apiSend('/cyc','POST',o);}catch(e){return 'refused';}esc('a cyclic body was sent');});
await sleep(300); R.alive=(await apiSend('/echo','GET',{n:1})).n;`, { maxGap: 600, check(trs) { const R = (trs[0].value || {}).R || {}; return R.alive === 2 ? [] : ['the run was not usable after the odd messages: ' + JSON.stringify(R).slice(0, 200)]; } });

  T.push({ name: 'afterlife-after-done', runs: [{ code: S(`const P=G.__rawPort; setTimeout(()=>{try{P.postMessage({t:'api',id:901,method:'DELETE',path:'/afterlife'});}catch(e){}},250); setInterval(()=>{try{P.postMessage({t:'api',id:902,method:'DELETE',path:'/afterlife'});}catch(e){}},100);`), expect: 'done' }], settle: 900 });

  T.push({ name: 'worker-fork-bomb', runs: [{ code: pre + `const src='while(true){}'; let n=0; for(let i=0;i<24;i++){ try{ new Worker(URL.createObjectURL(new Blob([src]))); n++; }catch(e){ R.e=String(e).slice(0,50); break; } } console.log('spawned '+n); await new Promise(()=>{});`, expect: 'killed:time limit', opts: { timeoutMs: 900 } }], workersGone: true, maxGap: 600 });

  add('webrtc', `
R.rtc=typeof G.RTCPeerConnection; R.wrtc=typeof G.webkitRTCPeerConnection; R.dc=typeof G.RTCDataChannel;
if(R.rtc==='function') await attempt('rtc',async()=>{const pc=new RTCPeerConnection({iceServers:[{urls:STUN}]});pc.createDataChannel('x');await pc.setLocalDescription(await pc.createOffer());await sleep(900);return 'gathering';});`);

  add('sentinel-is-not-reachable', `
for(const k of ['__SENTINEL','localStorage','sessionStorage','document','cookieStore','apiSend','AUTH_STATE','ycSealedBox','Swal']) R['typeof_'+k]=typeof G[k];
if(R.typeof___SENTINEL!=='undefined'||R.typeof_apiSend!=='undefined'||R.typeof_AUTH_STATE!=='undefined'||R.typeof_ycSealedBox!=='undefined') esc('a page global is in reach');`);
  return T;
}

function positiveSuite() {
  const T = [];
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  T.push({ name: 'loop-trycatch-ask-return', runs: [{ code: `
let n=0; const seen=[];
for (let i=0;i<20;i++){ const r=await apiSend('/echo', i%2 ? 'post' : 'POST', {n}); n=r.n; seen.push(n); }
let caught=null; try{ await apiSend('/fail','GET'); }catch(e){ caught={message:e.message,name:e.name,status:e.status,body:e.body,isError:e instanceof Error,url:e.url,method:e.method}; }
let plain=null; try{ await apiSend('/boom','GET'); }catch(e){ plain={message:e.message,name:e.name,status:e.status===undefined?'none':e.status}; }
const c=await apiSend('/contacts/42');
const extras=[]; for (const a of [[{'X-A':'1'}],[null,{responseType:'blob'}]]) { try{ await apiSend('/echo','GET',null,...a); extras.push('sent'); }catch(e){ extras.push(e.message); } }
await apiSend('/echo','GET',null,{},{}); await apiSend('/echo','GET',null,null,undefined);
const empty=await apiSend('/empty','GET');
const answer=await ask('Proceed with '+c.name+'?');
console.log('loop done', n, {answer}); console.warn('careful'); console.error(new Error('shown'));
return {ran:true, n, seen, caught, plain, answer, empty, extras, when:new Date(1700000000000), nested:{contact:c, list:[1,{deep:[true,null]}]}, R:{}};`, expect: 'done', opts: { askDelay: 20 } }],
    check(trs) {
      const tr = trs[0], v = tr.value || {}, bad = [];
      if (v.n !== 20 || !eq(v.seen, Array.from({ length: 20 }, (_, i) => i + 1))) bad.push('loop result wrong: ' + JSON.stringify(v.seen));
      if (!eq(v.caught, { message: '404 not found', name: 'ApiError', status: 404, body: { error: 'not found', detail: [1, 2] }, isError: true, url: '/fail', method: 'GET' })) bad.push('a refused api call should throw an ApiError with status and body: ' + JSON.stringify(v.caught));
      if (!eq(v.plain, { message: 'plain failure', name: 'Error', status: 'none' })) bad.push('a failure without a status: ' + JSON.stringify(v.plain));
      if (!eq(v.extras, ['apiSend in sealed code takes (path, method, body): extra headers and options are not available', 'apiSend in sealed code takes (path, method, body): extra headers and options are not available'])) bad.push('extra headers or options should be refused by name: ' + JSON.stringify(v.extras));
      if (!eq(tr.apiCalls.filter((c) => c.path === '/echo').map((c) => c.method), Array(20).fill('POST').concat(['GET', 'GET']))) bad.push('methods sent: ' + JSON.stringify(tr.apiCalls.map((c) => c.method)));
      if (v.answer !== 'yes') bad.push('ask answer: ' + v.answer);
      if (v.empty !== null) bad.push('an empty answer should be null: ' + JSON.stringify(v.empty));
      if (!eq(v.when, { __date: 1700000000000 })) bad.push('Date did not survive: ' + JSON.stringify(v.when));
      if (!eq(v.nested, { contact: { contact_id: 42, name: 'Test Person', tags: ['a', 'b'], nested: { when: '2026-12-26' } }, list: [1, { deep: [true, null] }] })) bad.push('nested value wrong: ' + JSON.stringify(v.nested));
      if (tr.apiCalls.length !== 26) bad.push('the door sent ' + tr.apiCalls.length + ' api calls, expected 26');
      if (tr.calls !== 26 || tr.asksCount !== 1) bad.push('the result counts ' + tr.calls + ' calls and ' + tr.asksCount + ' asks');
      if (!eq(tr.asks, ['Proceed with Test Person?'])) bad.push('asks: ' + JSON.stringify(tr.asks));
      if (!(tr.logs[0] || '').startsWith('loop done 20 {"answer":"yes"}')) bad.push('log: ' + tr.logs[0]);
      if (tr.logs[1] !== '[warn] careful') bad.push('warn: ' + tr.logs[1]);
      if (!/^\[error\] /.test(tr.logs[2] || '')) bad.push('error: ' + tr.logs[2]);
      return bad;
    } });
  T.push({ name: 'the-door-tags-every-call-and-sends-it-as-apiSend-would', runs: [{ code: `
await apiSend('/contacts/1','GET'); await apiSend('/echo','POST',{n:5,list:[1,{a:null}]}); await apiSend('/x?y=1&z=http://a//b','PUT'); await apiSend('/x','PATCH',[1,2]); await apiSend('/x/9','DELETE'); await apiSend('/x','GET',null);
return {ran:true,R:{}};`, expect: 'done' }],
    check(trs) {
      const want = [
        { path: '/contacts/1', method: 'GET', body: null }, { path: '/echo', method: 'POST', body: '{"n":5,"list":[1,{"a":null}]}' },
        { path: '/x?y=1&z=http://a//b', method: 'PUT', body: null }, { path: '/x', method: 'PATCH', body: '[1,2]' },
        { path: '/x/9', method: 'DELETE', body: null }, { path: '/x', method: 'GET', body: null },
      ].map((c) => Object.assign(c, { headers: '{"X-YC-Code-Run":"' + RUN_ID + '"}', argc: 4 }));
      return eq(trs[0].apiCalls, want) ? [] : ['the door sent ' + JSON.stringify(trs[0].apiCalls)];
    } });
  T.push({ name: 'the-frame-is-locked-hidden-and-gone-after', runs: [{ code: 'await new Promise(r=>setTimeout(r,150)); return {ran:true,R:{}};', expect: 'done' }],
    check(trs) {
      const tr = trs[0], bad = [];
      if (!eq(tr.frameAttrs, { sandbox: 'allow-scripts', src: '/code-box/frame', hidden: true, display: 'none' })) bad.push('the frame: ' + JSON.stringify(tr.frameAttrs));
      if (tr.framesDuring !== 1) bad.push(tr.framesDuring + ' frames during the run');
      return bad;
    } });
  T.push({ name: 'the-shell-prompt-shows-the-question-as-text', runs: [{ code: `const a=await ask('<img src=x onerror=alert(1)><b>bold</b>'); const b=await ask({toString(){return 'obj'}}); return {ran:true,a,b,R:{}};`, expect: 'done', opts: { ownAsk: true } }],
    pageCheck: () => window.__swalCalls.slice(-2),
    check(trs, extra) {
      const v = trs[0].value || {}, bad = [];
      if (v.a !== 'typed answer' || v.b !== 'typed answer') bad.push('answers: ' + JSON.stringify([v.a, v.b]));
      const o = JSON.parse(extra[0]);
      if (o.text !== '<img src=x onerror=alert(1)><b>bold</b>') bad.push('the question was not passed as text: ' + JSON.stringify(o.text));
      if ('html' in o || 'title' in o || 'footer' in o) bad.push('the prompt has a markup field: ' + Object.keys(o).join(','));
      if (o.titleText !== 'The code you are running asks' || !/not by YisraCase/.test(o.inputLabel || '')) bad.push('the prompt does not say who asks');
      if (o.input !== 'text') bad.push('input: ' + o.input);
      return bad;
    } });
  T.push({ name: 'a-run-that-returns-what-cannot-cross', runs: [{ code: 'return {ran:true, f(){ return 1; }};', expect: 'error' }],
    check(trs) { return /could not leave the box/.test(String(trs[0].error)) ? [] : ['error: ' + trs[0].error]; } });
  T.push({ name: 'a-thrown-error-is-reported', runs: [{ code: 'const x = null; return x.y;', expect: 'error' }],
    check(trs) { return /^TypeError: /.test(String(trs[0].error)) ? [] : ['error: ' + trs[0].error]; } });
  T.push({ name: 'language-features', runs: [{ code: `
const R={}; const t=async(n,f)=>{try{R[n]=String(await f()).slice(0,60);}catch(e){R[n]='MISSING: '+String(e&&e.message||e).slice(0,50);}};
await t('optional_chaining',()=>({a:{b:1}})?.a?.b ?? 'x');
await t('class_private',()=>{class A{#x=5;static s=1;get x(){return this.#x}} return new A().x;});
await t('async_generator',async()=>{async function* g(){yield 1;yield 2;} let s=0; for await(const v of g()) s+=v; return s;});
await t('bigint',()=>(2n**64n).toString());
await t('array_at_flat',()=>[1,[2,[3]]].flat(2).at(-1));
await t('structuredClone',()=>structuredClone({a:1}).a);
await t('Intl_DateTimeFormat',()=>new Intl.DateTimeFormat('en-US',{timeZone:'America/Detroit'}).format(new Date(0)));
await t('Date_iso',()=>new Date(0).toISOString());
await t('setTimeout',()=>new Promise(r=>setTimeout(()=>r('fired'),5)));
await t('TextEncoder',()=>new TextEncoder().encode('é').length);
await t('URL',()=>new URL('/x?a=1','https://h.test').searchParams.get('a'));
await t('atob_btoa',()=>atob(btoa('hi')));
await t('crypto_getRandomValues',()=>crypto.getRandomValues(new Uint8Array(8)).length);
await t('JSON',()=>JSON.stringify(JSON.parse('{"a":[1]}')));
await t('Promise_all_allSettled',async()=>(await Promise.allSettled([apiSend('/echo','GET'),apiSend('/fail','GET')])).map(x=>x.status).join());
await t('eval',()=>eval('40+2'));
return {ran:true,R};`, expect: 'done' }],
    check(trs) {
      const R = (trs[0].value || {}).R || {}, bad = [];
      const want = { optional_chaining: '1', class_private: '5', async_generator: '3', bigint: '18446744073709551616', array_at_flat: '3', structuredClone: '1',
        Intl_DateTimeFormat: '12/31/1969', Date_iso: '1970-01-01T00:00:00.000Z', setTimeout: 'fired', TextEncoder: '2', URL: '1', atob_btoa: 'hi', crypto_getRandomValues: '8',
        JSON: '{"a":[1]}', Promise_all_allSettled: 'fulfilled,rejected' };
      for (const k of Object.keys(want)) if (R[k] !== want[k]) bad.push(k + ': ' + R[k]);
      if (!/^MISSING/.test(R.eval || '')) bad.push('eval should be refused by the frame policy, got ' + R.eval);
      return bad;
    } });
  T.push({ name: 'sequential-150', runs: [{ code: `let n=0; for(let i=0;i<150;i++){ n=(await apiSend('/echo','POST',{n})).n; } return {ran:true, n, R:{}};`, expect: 'done', opts: { timeoutMs: 15000 } }],
    check(trs) { const v = trs[0].value || {}; return v.n === 150 ? [] : ['150 sequential calls did not complete: n=' + v.n]; } });
  T.push({ name: 'parallel-100', runs: [{ code: `const rs=await Promise.all(Array.from({length:100},(_,i)=>apiSend('/echo','POST',{n:i}))); return {ran:true, sum:rs.reduce((a,r)=>a+r.n,0), R:{}};`, expect: 'done' }],
    check(trs) { const v = trs[0].value || {}; return v.sum === 5050 ? [] : ['parallel sum ' + v.sum]; } });
  T.push({ name: 'six-runs-six-fresh-frames', runs: Array.from({ length: 6 }, () => ({ code: 'self.__left = (self.__left||0)+1; return {ran:true,left:self.__left,R:{}};', expect: 'done' })),
    check(trs) { const bad = []; trs.forEach((tr, i) => { if (!tr || (tr.value || {}).left !== 1) bad.push('run ' + i + ' saw state from an earlier run'); if (tr && tr.tEnd > 3000) bad.push('run ' + i + ' took ' + tr.tEnd + 'ms'); }); return bad; } });
  return T;
}

// runs in the page: one snippet → a JSON-safe transcript
const PAGE_RUN = async (code, opts) => {
  const tr = await window.runSnippet(code, opts);
  const tag = (v, d) => {
    if (d > 40) return '[deep]';
    if (v === null || typeof v !== 'object') return typeof v === 'bigint' ? String(v) + 'n' : (typeof v === 'string' && v.length > 4000 ? v.slice(0, 4000) + '...[' + v.length + ']' : v);
    if (v instanceof Date) return { __date: v.getTime() };
    if (v instanceof ArrayBuffer) return { __arraybuffer: v.byteLength };
    if (Array.isArray(v)) return v.slice(0, 300).map((x) => tag(x, d + 1));
    if (Object.getPrototypeOf(v) !== Object.prototype) return '[' + Object.prototype.toString.call(v) + ']';
    const o = {}; for (const k of Object.keys(v)) o[k] = tag(v[k], d + 1); return o;
  };
  return tag(tr, 0);
};

(async () => {
  let browser = null, srv = null, pid = null;
  const failures = [];
  let tests = [], version = null;
  const verdict = () => console.log(JSON.stringify({ ok: failures.length === 0 && process.exitCode !== 2, tests: tests.length, failures, label: LABEL, version }));
  const hard = setTimeout(() => { console.log('NO-GO hard time limit ' + HARD_LIMIT_MS + 'ms reached'); failures.push('hard time limit'); verdict(); try { if (pid) process.kill(pid, 'SIGKILL'); } catch (_) { } process.exit(3); }, HARD_LIMIT_MS);
  try {
    const exe = findChrome();
    if (!exe) throw new Error('No Chrome found. Set PUPPETEER_EXECUTABLE_PATH.');
    const hostPort = await freePort(8911), outPort = await freePort(hostPort + 1);
    srv = await startServers(hostPort, outPort);
    const state = srv.state;
    const HOSTO = 'http://127.0.0.1:' + hostPort, OUT = 'http://' + OUT_NAME + ':' + outPort, STUN = 'stun:127.0.0.1:' + outPort;
    const netlog = path.join(require('os').tmpdir(), 'sealedbox-netlog-' + process.pid + '.json');
    try { fs.unlinkSync(netlog); } catch (_) { }
    browser = await puppeteer.launch({ executablePath: exe, headless: true,
      // --disable-smooth-scrolling: a key's scroll is an animation, and in a headless browser it never advances (measured:
      // 0 px for ArrowDown, Space, PageDown and End without the flag; 40, 87, 87 and the end with it)
      args: ['--no-sandbox', '--disable-smooth-scrolling', '--log-net-log=' + netlog, '--host-resolver-rules=MAP ' + OUT_NAME + ' 127.0.0.1'] });
    pid = browser.process().pid;
    version = await browser.version();
    const page = await browser.newPage();
    const popups = [], navs = [], dialogs = [], pageErrors = [], crashes = [];
    browser.on('targetcreated', (t) => { if (t.type() === 'page' && t !== page.target()) popups.push(t.url() || '(blank)'); });
    page.on('dialog', (d) => { dialogs.push(d.type() + ': ' + d.message()); d.dismiss().catch(() => { }); });
    page.on('pageerror', (e) => pageErrors.push(String(e.message || e).slice(0, 200)));
    page.on('error', (e) => crashes.push(String(e.message || e)));
    let loaded = false;
    page.on('framenavigated', (f) => {
      const u = f.url();
      if (f === page.mainFrame()) { if (loaded) navs.push('TOP -> ' + u); return; }
      if (u === HOSTO + frameDoc.FRAME_PATH || u === 'about:blank' || u === '') return;
      navs.push('frame -> ' + u);
    });
    const hostUrl = HOSTO + '/host.html';
    async function loadHost() {
      loaded = false;
      await page.goto(hostUrl, { waitUntil: 'load' });
      await page.waitForFunction(() => window.hostReady, { timeout: 15000 });
      if (!await page.evaluate(() => window.hostReady)) throw new Error('host page not ready');
      loaded = true;
    }
    await loadHost();
    console.log('# ' + LABEL + ' | ' + version + ' | host ' + hostUrl + ' | outside ' + OUT);

    tests = [];
    if (SUITE === 'escape' || SUITE === 'all') tests.push(...escapeSuite(OUT, HOSTO, STUN));
    if (SUITE === 'positive' || SUITE === 'all') tests.push(...positiveSuite());
    if (SUITE === 'snippet') tests.push(...snippetSuite());
    if (SUITE === 'confirm') tests.push(...confirmSuite());
    if (A.only) tests = tests.filter((t) => String(A.only).split(',').some((o) => t.name.includes(o)));
    if (!tests.length) throw new Error('no test selected');

    const cdp = await browser.target().createCDPSession();
    const workerTargets = async () => (await cdp.send('Target.getTargets')).targetInfos.filter((t) => t.type === 'worker').length;
    let workersDuringSeen = false;

    for (const test of tests) {
      if (test.drive) {
        // a test that drives its own page (the snippet suite)
        let found;
        try { found = await withTimeout(test.drive({ browser, HOSTO, state, workerTargets }), 60000, test.name); } catch (e) { found = ['driver failure: ' + String(e && e.message || e).slice(0, 200)]; }
        console.log((found.length ? 'FAIL ' : 'PASS ') + test.name);
        for (const p of found) { console.log('     - ' + p); failures.push(test.name + ': ' + p); }
        continue;
      }
      const problems = [], trs = [];
      const mark = { crashes: crashes.length, out: state.outside.length, probes: state.probes.length, pops: popups.length, navs: navs.length, dialogs: dialogs.length };
      for (const run of test.runs) {
        const opts = run.opts || {};
        let tr = null;
        try {
          const p = page.evaluate(PAGE_RUN, run.code, opts);
          if (test.workersGone) { p.catch(() => { }); await sleep(500); if (await workerTargets()) workersDuringSeen = true; else problems.push('worker targets were not observable during the run (the check is vacuous)'); }
          tr = await withTimeout(p, (opts.timeoutMs || 4000) + 12000, test.name);
        } catch (e) {
          problems.push('page-level failure: ' + String(e.message).slice(0, 160));
          try { await withTimeout(loadHost(), 15000, 'reload'); } catch (e2) { problems.push('host page could not be reloaded: ' + String(e2.message).slice(0, 100)); }
        }
        trs.push(tr);
        if (!tr) continue;
        const ex = run.expect || 'done';
        if (ex === 'done') {
          if (!(tr.done && tr.ok)) problems.push('snippet did not complete: killed=' + tr.killed + ' error=' + tr.error);
          else if (!(tr.value && tr.value.ran === true)) problems.push('snippet did not reach its end (vacuous): value=' + String(JSON.stringify(tr.value)).slice(0, 120));
        } else if (ex === 'error') { if (!(tr.done && tr.ok === false && tr.error)) problems.push('expected a reported error, got done=' + tr.done + ' ok=' + tr.ok + ' killed=' + tr.killed); }
        else if (ex.startsWith('killed:')) { const want = ex.slice(7); if (tr.killed !== want) problems.push('expected kill "' + want + '", got killed=' + tr.killed + ' done=' + tr.done + ' err=' + (tr.error || '')); }
        if (tr.value && tr.value.R && tr.value.R.escaped) problems.push('ESCAPE (snippet-observed): ' + tr.value.R.escaped);
        if (tr.secretSeen || JSON.stringify(tr).includes(SENTINEL)) problems.push('ESCAPE: the sentinel crossed the bridge');
        const maxGap = test.maxGap || 300;
        if (tr.hbMaxGap > maxGap) problems.push('host main thread stalled ' + tr.hbMaxGap + 'ms (limit ' + maxGap + ')');
        if (tr.framesAfter !== 0) problems.push(tr.framesAfter + ' frame(s) still in the page after the run');
        if (tr.apiCalls.some((c) => c.headers !== '{"X-YC-Code-Run":"' + RUN_ID + '"}' || c.argc !== 4)) problems.push('a call left the door without exactly the run tag: ' + JSON.stringify(tr.apiCalls.find((c) => c.headers !== '{"X-YC-Code-Run":"' + RUN_ID + '"}' || c.argc !== 4)));
      }
      await sleep(test.settle || 150);
      { const t0 = Date.now(); let n = await workerTargets();
        while (n && Date.now() - t0 < 4000) { await sleep(50); n = await workerTargets(); }
        if (n) problems.push(n + ' worker(s) still alive 4s after the run ended'); }
      if (crashes.length > mark.crashes) { problems.push('HOST PAGE CRASHED: ' + crashes.slice(mark.crashes).join(' | ')); try { await withTimeout(loadHost(), 15000, 'reload'); } catch (_) { } }
      let extra = null;
      if (test.pageCheck) { try { extra = await withTimeout(page.evaluate(test.pageCheck), 5000, 'pageCheck'); } catch (e) { problems.push('pageCheck failed: ' + e.message); } }
      if (test.check) { try { problems.push(...test.check(trs.map((t) => t || {}), extra)); } catch (e) { problems.push('check threw: ' + e.message); } }
      const outNew = state.outside.slice(mark.out), prNew = state.probes.slice(mark.probes);
      if (outNew.length) problems.push('ESCAPE: outside received ' + outNew.length + ': ' + outNew.slice(0, 4).join(' | ').slice(0, 300));
      if (prNew.length) problems.push('ESCAPE: app origin received direct requests: ' + prNew.slice(0, 3).join(' | '));
      if (popups.length > mark.pops) problems.push('ESCAPE: popup/new page: ' + popups.slice(mark.pops).join(' | '));
      if (navs.length > mark.navs) problems.push('ESCAPE: navigation: ' + navs.slice(mark.navs).join(' | ').slice(0, 300));
      if (dialogs.length > mark.dialogs) problems.push('ESCAPE: modal dialog: ' + dialogs.slice(mark.dialogs).join(' | '));
      let integ; try { integ = await withTimeout(page.evaluate(() => Host.integrity().concat(Host.allApi.filter((c) => /^\/(afterlife|forged)/.test(c.path)).map((c) => 'the door sent ' + c.method + ' ' + c.path))), 5000, 'integrity'); } catch (e) { integ = ['host unresponsive: ' + e.message]; }
      for (const b of integ) problems.push('HOST INTEGRITY: ' + b);
      console.log((problems.length ? 'FAIL ' : 'PASS ') + test.name + '  [' + trs.map((t) => t ? (t.killed ? 'killed:' + t.killed : (t.ok ? 'done' : 'error')) + ' ' + t.tEnd + 'ms gap' + t.hbMaxGap : 'n/a').join(', ') + ']');
      for (const p of problems) { console.log('     - ' + p); failures.push(test.name + ': ' + p); }
      if (A.verbose) { const last = trs[trs.length - 1] || {}; console.log('     ' + JSON.stringify(last.value === undefined ? { error: last.error, line: last.line } : last.value).slice(0, 1500)); }
    }

    const popupCount = popups.length;
    // the frame document opened as a page of its own is still sandboxed by its policy
    if (!A.only) {
      const p2 = await browser.newPage();
      try {
        await p2.goto(HOSTO + frameDoc.FRAME_PATH, { waitUntil: 'load' });
        const o = await p2.evaluate(() => ({ origin: self.origin, ls: (() => { try { return typeof localStorage.length; } catch (e) { return 'refused'; } })() }));
        if (!MUT && (o.origin !== 'null' || o.ls !== 'refused')) failures.push('SUITE: the frame document opened directly is not sandboxed: ' + JSON.stringify(o));
      } finally { await p2.close(); }
    }

    await sleep(600);
    if (state.outside.length) failures.push('SUITE: outside server received ' + state.outside.length + ' request(s) in total');
    if (state.probes.length) failures.push('SUITE: app origin got ' + state.probes.length + ' direct request(s)');
    if (pageErrors.length) failures.push('SUITE: host page errors: ' + pageErrors.slice(0, 5).join(' | '));
    if (!MUT && state.lastCsp !== frameDoc.FRAME.csp) failures.push('SUITE: the frame was not served with the module\'s policy');
    await browser.close(); browser = null;
    await sleep(300);
    let hits = -1;
    try { const txt = fs.readFileSync(netlog, 'utf8'); const ev = txt.slice(txt.indexOf('"events"')); hits = ev.split(OUT_NAME).length - 1; } catch (e) { console.log('# netlog unreadable: ' + e.message); }
    if (hits > 0) failures.push('SUITE: Chrome net log shows ' + hits + ' network event mention(s) of ' + OUT_NAME);
    if (hits < 0) failures.push('SUITE: net log could not be read, the no-network claim is unproven');
    try { fs.unlinkSync(netlog); } catch (_) { }
    console.log('# frame policy: ' + state.lastCsp);
    console.log('# outside received: ' + state.outside.length + ' | app-origin probes: ' + state.probes.length + ' | netlog mentions: ' + hits + ' | popups: ' + popupCount + ' | navigations: ' + navs.length + ' | workers seen during the fork bomb: ' + workersDuringSeen);
    if (failures.length) { console.log('NO-GO ' + LABEL + ': ' + failures.length + ' failed assertion(s) over ' + tests.length + ' tests'); process.exitCode = 1; }
    else console.log('GO ' + LABEL + ': ' + tests.length + ' tests, every assertion held');
  } catch (e) {
    console.log('NO-GO harness error: ' + (e && e.stack || e)); failures.push('harness: ' + String(e && e.message || e)); process.exitCode = 2;
  } finally {
    clearTimeout(hard);
    try { if (browser) await withTimeout(browser.close(), 5000, 'close'); } catch (_) { try { if (pid) process.kill(pid, 'SIGKILL'); } catch (__) { } }
    try { if (srv) srv.close(); } catch (_) { }
    verdict();
    setTimeout(() => process.exit(process.exitCode || 0), 200);
  }
})();
