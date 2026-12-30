#!/usr/bin/env node
// tests/helpers/draftViewBrowser.js
//
// The message-draft view (public/js/ycDraftView.js) in real headless Chrome,
// ONE page at a phone's size (375x667): a subprocess of
// tests/draftView.browser.test.js. jsdom has no layout, so one claim is proven
// here and nowhere else: after a send that failed, the status line — the last
// thing in a column far taller than the screen — is INSIDE the part of the
// column the person can see, not below it.
//
// The page: the shell's own theme.css and style.css, the real ycHiddenText.js,
// optoutAck.js and ycDraftView.js, opened the way the shell opens it
// (?draft=5, openPending(), once). apiSend is a stand-in on the page: GET
// answers one long made-up email draft, the mark route answers as the route
// does, and the send route answers 502. Nothing leaves this machine.
//
//   node tests/helpers/draftViewBrowser.js                 the check
//   node tests/helpers/draftViewBrowser.js --mut noscroll  NEGATIVE CONTROL: scrollIntoView does nothing on this
//                                                          page, so the line stays below the fold and the run FAILS
//
// The last line printed is the verdict: {"ok":…,"tests":…,"failures":[…],…}. Exit 0 only when ok.
'use strict';

const fs = require('fs');
const net = require('net');
const http = require('http');
const path = require('path');
const puppeteer = require('puppeteer-core');

const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const MUT = (() => { const i = process.argv.indexOf('--mut'); return i > 0 ? process.argv[i + 1] : null; })();
const WANT = 'The server reported a failure: The mail server did not confirm. YisraCase cannot be sure nothing went out. Look in the mailbox or the conversation before you send it again.';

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

const DRAFT = {
  id: 5, channel: 'email', state: 'waiting', created_at: '2026-12-29T15:04:05.000Z', sent_at: null, discarded_at: null, send_started_at: null, send_starts: 0, client_name: 'Example AI',
  from: { id: 3, address: 'office@example.test', name: 'Office', can_send: true, why: null, why_text: null, signature: true },
  recipients: { to: ['client@example.test', 'stranger@example.test'], cc: ['partner@example.test'] },
  who: [{ value: 'client@example.test', contacts: [{ contact_id: 41, name: 'Jane Client' }] }, { value: 'stranger@example.test', contacts: null }, { value: 'partner@example.test', contacts: null }],
  subject: 'Your hearing', body: Array.from({ length: 60 }, (_, i) => 'Line ' + (i + 1) + ' of a made-up message about a hearing on Monday at 9.').join('\n'),
  in_reply_to_message_fk: null, reply: null, limits: { recipients_max: 5, subject_max: 500, body_max: 200000 },
};
const PAGE = '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
  + '<link rel="stylesheet" href="/theme.css"><link rel="stylesheet" href="/style.css"></head><body><button id="behind">behind</button>'
  + '<script>'
  + (MUT === 'noscroll' ? 'Element.prototype.scrollIntoView = function () {};' : '')
  + 'window.calls = []; window.apiSend = function (u, method) {'
  + '  window.calls.push(method + " " + u);'
  + '  if (u === "/api/mcp-drafts/5" && method === "GET") return Promise.resolve({ status: "success", draft: ' + JSON.stringify(DRAFT) + ' });'
  + '  if (u === "/api/mcp-drafts/5/sending") return Promise.resolve({ status: "success", id: 5, state: "waiting", send_started_at: "2026-12-30T09:58:00.000Z", send_starts: 1 });'
  + '  if (u === "/api/mail/send") return Promise.reject(Object.assign(new Error("HTTP 502"), { status: 502, body: { status: "error", message: "The mail server did not confirm." } }));'
  + '  return Promise.reject(Object.assign(new Error("HTTP 404"), { status: 404, body: {} }));'
  + '};</script>'
  + '<script src="/js/ycHiddenText.js"></script><script src="/js/optoutAck.js"></script><script src="/js/ycDraftView.js"></script>'
  + '<script>window.ycDraftView.openPending();</script></body></html>';

(async () => {
  const failures = [];
  const facts = {};
  let browser; let server;
  try {
    const exe = findChrome();
    if (!exe) throw new Error('no Chrome found (set PUPPETEER_EXECUTABLE_PATH)');
    const FILES = { '/theme.css': ['public/theme.css', 'text/css'], '/style.css': ['public/style.css', 'text/css'], '/js/ycHiddenText.js': ['public/js/ycHiddenText.js', 'text/javascript'],
      '/js/optoutAck.js': ['public/js/optoutAck.js', 'text/javascript'], '/js/ycDraftView.js': ['public/js/ycDraftView.js', 'text/javascript'] };
    server = http.createServer((req, res) => {
      const p = String(req.url).split('?')[0];
      if (p === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(PAGE); return; }
      if (FILES[p]) { res.writeHead(200, { 'Content-Type': FILES[p][1] + '; charset=utf-8' }); res.end(read(FILES[p][0])); return; }
      res.writeHead(404); res.end();
    });
    const port = await freePort(8930);
    await new Promise((r) => server.listen(port, '127.0.0.1', r));
    browser = await withTimeout(puppeteer.launch({ executablePath: exe, headless: true, args: ['--no-sandbox', '--disable-smooth-scrolling'] }), 60000, 'launching Chrome');
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e && e.message)));
    await page.setViewport({ width: 375, height: 667 });
    await withTimeout(page.goto('http://127.0.0.1:' + port + '/?draft=5', { waitUntil: 'load' }), 30000, 'loading the page');
    await withTimeout(page.waitForFunction(() => { const v = document.getElementById('ycDraftView'); const s = v && !v.hidden && v.querySelector('.ydv-send'); return !!s && !s.hidden && !s.disabled; }, { timeout: 15000 }), 20000, 'the draft being drawn');

    // Where things are: the status line against the part of the column the person can see, and against the screen.
    const where = () => page.evaluate(() => {
      const v = document.getElementById('ycDraftView');
      const body = v.querySelector('.ydv-body').getBoundingClientRect(); const st = v.querySelector('.ydv-status').getBoundingClientRect();
      const r = (x) => ({ top: Math.round(x.top), bottom: Math.round(x.bottom), height: Math.round(x.height) });
      const b = v.querySelector('.ydv-body');
      return { body: r(body), status: r(st), text: v.querySelector('.ydv-status').textContent, scrollTop: Math.round(b.scrollTop), scrollHeight: b.scrollHeight, clientHeight: b.clientHeight, vh: window.innerHeight };
    });
    const before = await where();
    facts.before = before;
    // The premise: the column is taller than its window, and it starts at its top — so its end is out of sight.
    if (!(before.scrollHeight > before.clientHeight + 200)) failures.push('the premise does not hold: the column is not much taller than its window (' + before.scrollHeight + ' vs ' + before.clientHeight + ')');
    if (before.scrollTop !== 0) failures.push('the premise does not hold: the column did not open at its top (scrollTop ' + before.scrollTop + ')');

    // The person's own press, on the button itself.
    await page.evaluate(() => document.querySelector('#ycDraftView .ydv-send').click());
    await withTimeout(page.waitForFunction((want) => document.querySelector('#ycDraftView .ydv-status').textContent === want, { timeout: 15000 }, WANT), 20000, 'the outcome of the send')
      .catch(async () => { failures.push('the status never read the 502 sentence; it reads: ' + JSON.stringify((await where()).text)); });
    await new Promise((r) => setTimeout(r, 300));
    const after = await where();
    facts.after = after;
    facts.calls = await page.evaluate(() => window.calls);
    if (after.status.height < 10) failures.push('the status line has no height (' + after.status.height + ')');
    if (!(after.status.top >= after.body.top - 1 && after.status.bottom <= after.body.bottom + 1)) {
      failures.push('BELOW THE FOLD: the status line (' + after.status.top + '…' + after.status.bottom + ') is not inside the visible part of the column (' + after.body.top + '…' + after.body.bottom + ')');
    }
    if (!(after.status.top >= 0 && after.status.bottom <= after.vh)) failures.push('the status line (' + after.status.top + '…' + after.status.bottom + ') is not on the screen (0…' + after.vh + ')');
    if (JSON.stringify(facts.calls) !== JSON.stringify(['GET /api/mcp-drafts/5', 'GET /api/mcp-drafts/5', 'POST /api/mcp-drafts/5/sending', 'POST /api/mail/send'])) failures.push('unexpected calls: ' + JSON.stringify(facts.calls));
    // and the tick-box the outcome asks for is on the screen too (it is in the foot, which never scrolls)
    const ack = await page.evaluate(() => { const a = document.querySelector('#ycDraftView .ydv-ack'); const r = a.getBoundingClientRect(); return { hidden: a.hidden, top: Math.round(r.top), bottom: Math.round(r.bottom), vh: window.innerHeight }; });
    facts.ack = ack;
    if (ack.hidden || !(ack.top >= 0 && ack.bottom <= ack.vh)) failures.push('the tick-box is not on the screen: ' + JSON.stringify(ack));
    if (errors.length) failures.push('page errors: ' + errors.join(' | '));
  } catch (e) {
    failures.push('driver: ' + (e && e.message));
  } finally {
    if (browser) await withTimeout(browser.close(), 15000, 'closing Chrome').catch(() => {});
    if (server) await new Promise((r) => server.close(r));
  }
  const ok = failures.length === 0;
  console.log(JSON.stringify({ ok, tests: 1, failures, facts }));
  process.exit(ok ? 0 : 1);
})();
