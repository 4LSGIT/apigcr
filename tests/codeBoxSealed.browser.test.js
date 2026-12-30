/**
 * INTEGRATION: the sealed code box (snippet box S1) in real Chrome — the frame
 * document as lib/codeBoxFrame.js serves it, the host public/js/ycSealedBox.js
 * as the shell loads it, and a page around them with a fake apiSend, a
 * sentinel standing in for the session token, and a second "outside" server
 * that must never hear anything. Hostile snippets try every way out (network,
 * storage, navigation, code from strings, forged bridge messages, floods, an
 * endless loop) and ordinary snippets do ordinary work (loops, try/catch, ask,
 * 150 calls in sequence). The scenarios, and what the driver asserts for every
 * one of them whatever the snippet says, are in the header of
 * tests/helpers/sealedBoxBrowser.js.
 *
 * The two negative controls prove the suite can fail: with the frame's
 * policy dropped, and with the frame given this origin, the same run must end
 * non-zero on observed escapes.
 *
 * ── GATED ON PUPPETEER_EXECUTABLE_PATH — SKIPPED OTHERWISE ──────────────────
 *   PUPPETEER_EXECUTABLE_PATH=/path/to/chrome npx jest --runTestsByPath tests/codeBoxSealed.browser.test.js
 * Same opt-in and the same clean-subprocess reason as
 * tests/launcherS6b.browser.test.js. On a shared machine, run it through the
 * browser slot of local/heavy-gate.sh. Seven browser launches, one at a time.
 */

'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const exe = process.env.PUPPETEER_EXECUTABLE_PATH;
const maybe = exe ? describe : describe.skip;
const SCRIPT = path.join(__dirname, 'helpers', 'sealedBoxBrowser.js');

function drive(args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { env: process.env, encoding: 'utf8', timeout: 280000 });
  const out = String(r.stdout || '');
  if (!out.trim()) throw new Error('sealedBoxBrowser printed nothing: ' + (r.stderr || (r.error && r.error.message) || 'exit ' + r.status));
  let verdict;
  try { verdict = JSON.parse(out.trim().split('\n').pop()); } catch (_) { throw new Error('no verdict line:\n' + out.slice(-2000)); }
  return { status: r.status, verdict, out };
}

maybe('the sealed code box (real Chrome, subprocess)', () => {
  test('every escape attempt is contained and every ordinary snippet works', () => {
    const r = drive([]);
    expect(r.verdict.failures).toEqual([]);
    expect(r.verdict.ok).toBe(true);
    expect(r.verdict.tests).toBeGreaterThanOrEqual(40);
    expect(r.status).toBe(0);
  }, 300000);

  // Snippet box S2b: the real public/js/ycSnippetView.js opened by ?snippet=<id>, over a server that holds one filed
  // snippet and judges every tagged call with the real lib/codeRunRules.js.
  test('a filed snippet: the link opens the view and runs nothing; Run executes the stored code in the box, once per press; that run cannot reach the snippet routes', () => {
    const r = drive(['--suite', 'snippet']);
    expect(r.verdict.failures).toEqual([]);
    expect(r.verdict.ok).toBe(true);
    expect(r.verdict.tests).toBe(6);   // the sixth (S3): Casey's read and the tick-box fit at 320…1200, light and dark, and the tick-box gates Run
    expect(r.status).toBe(0);
  }, 300000);

  test('negative control: with the server\'s judgement of a tagged call switched off in the harness, the snippet suite FAILS — the run reached the snippet routes', () => {
    const r = drive(['--suite', 'snippet', '--mut', 'norule']);
    expect(r.status).toBe(1);
    expect(r.verdict.ok).toBe(false);
    const f = r.verdict.failures.join('\n');
    expect(f).toMatch(/ESCAPE: the sealed run called GET \/api\/code-box\/snippets\/5 → ALLOWED/);
    expect(f).toMatch(/ESCAPE: the run discarded the snippet/);
  }, 300000);

  // Snippet box S2c: a request that is asked about is confirmed by the person. The real ycSealedBox.js + ycHiddenText.js
  // under the real snippet view; the server judges with the real lib/codeRunRules.js and keeps one-use confirmations.
  // Also here, in real Chrome: long content keeps "Send it" off until it is scrolled to its end (by keyboard); a call
  // posted while the dialog is open is not sent until the answer; a write route on no list is sent with no question.
  // The seventh: the page's own record of each request that asked for an OK — its rows and the count on the status
  // line, and by getComputedStyle a font, weight, background and edge the output block does not have, light and dark.
  // The eighth: in the Code window, under an output that fills its 40vh, the record keeps its whole height (never
  // squeezed to its heading over the code's output) and every row is reached by scrolling the window's body alone,
  // at 1366x650 and 375x667.
  test('a call that reaches outside: declining rejects it and the run goes on; accepting sends the shown request once, only after it was scrolled to its end; the box cannot confirm, forge or skip; nothing else is sent while the dialog is open; an unlisted write route is not asked about; the page records what became of each request in a block that does not look like the output, and the Code window never squeezes that block; the dialog fits six widths', () => {
    const r = drive(['--suite', 'confirm']);
    expect(r.verdict.failures).toEqual([]);
    expect(r.verdict.ok).toBe(true);
    expect(r.verdict.tests).toBe(8);
    expect(r.status).toBe(0);
  }, 300000);

  test('negative control: a server that does not ask for the confirmation FAILS the confirm suite — the request went out with nobody asked', () => {
    const r = drive(['--suite', 'confirm', '--mut', 'noconfirm']);
    expect(r.status).toBe(1);
    expect(r.verdict.ok).toBe(false);
    expect(r.verdict.failures.join('\n')).toMatch(/decline-rejects-the-call-and-the-run-goes-on: SENT WITHOUT THE PERSON: no confirmation was shown and the route was reached 1 time/);
  }, 300000);

  test('negative control: without the frame\'s Content-Security-Policy the suite FAILS on observed escapes', () => {
    const r = drive(['--suite', 'escape', '--mut', 'nocsp']);
    expect(r.status).toBe(1);
    expect(r.verdict.ok).toBe(false);
    const f = r.verdict.failures.join('\n');
    expect(f).toMatch(/fetch: ESCAPE/);                               // the network is reachable
    expect(f).toMatch(/ESCAPE: outside received/);                    // and the outside server heard it
    expect(f).toMatch(/eval-and-constructor-walk: ESCAPE/);           // code from a string runs
  }, 300000);

  test('negative control: a frame given this origin FAILS the suite on observed escapes', () => {
    const r = drive(['--suite', 'escape', '--mut', 'sameorigin']);
    expect(r.status).toBe(1);
    expect(r.verdict.ok).toBe(false);
    const f = r.verdict.failures.join('\n');
    expect(f).toMatch(/origin-is-opaque: ESCAPE/);
    expect(f).toMatch(/storage: ESCAPE.*indexedDB read the host value/);
  }, 300000);
});
