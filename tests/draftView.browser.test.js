/**
 * INTEGRATION: the message-draft view (public/js/ycDraftView.js) in real
 * Chrome, one page at 375x667. jsdom has no layout, so tests/draftView.test.js
 * can only show that the view ASKS for its status line to be scrolled into
 * view; this shows where the line then is: after a send that failed, inside
 * the part of the column the person can see. The page, its stand-in apiSend
 * and what is measured are in the header of tests/helpers/draftViewBrowser.js.
 *
 * The negative control proves the check can fail: on a page whose
 * scrollIntoView does nothing, the same run ends non-zero with the line below
 * the fold.
 *
 * ── GATED ON PUPPETEER_EXECUTABLE_PATH — SKIPPED OTHERWISE ──────────────────
 *   PUPPETEER_EXECUTABLE_PATH=/path/to/chrome npx jest --runTestsByPath tests/draftView.browser.test.js
 * The same opt-in and the same clean-subprocess reason as
 * tests/codeBoxSealed.browser.test.js. On a shared machine, run it through the
 * browser slot of local/heavy-gate.sh. Two browser launches, one at a time.
 */

'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const exe = process.env.PUPPETEER_EXECUTABLE_PATH;
const maybe = exe ? describe : describe.skip;
const SCRIPT = path.join(__dirname, 'helpers', 'draftViewBrowser.js');

function drive(args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { env: process.env, encoding: 'utf8', timeout: 150000 });
  const out = String(r.stdout || '');
  if (!out.trim()) throw new Error('draftViewBrowser printed nothing: ' + (r.stderr || (r.error && r.error.message) || 'exit ' + r.status));
  let verdict;
  try { verdict = JSON.parse(out.trim().split('\n').pop()); } catch (_) { throw new Error('no verdict line:\n' + out.slice(-2000)); }
  return { status: r.status, verdict, out };
}

maybe('the message-draft view (real Chrome, subprocess)', () => {
  test('375x667: after a send that failed, the status line is inside the visible part of the column, and the tick-box is on the screen', () => {
    const r = drive([]);
    expect(r.verdict.failures).toEqual([]);
    expect(r.verdict.ok).toBe(true);
    expect(r.status).toBe(0);
    // the column really was taller than its window, and it really moved
    expect(r.verdict.facts.before.scrollTop).toBe(0);
    expect(r.verdict.facts.after.scrollTop).toBeGreaterThan(100);
  }, 180000);

  test('negative control: where scrollIntoView does nothing, the same run FAILS — the line is below the fold', () => {
    const r = drive(['--mut', 'noscroll']);
    expect(r.status).toBe(1);
    expect(r.verdict.ok).toBe(false);
    expect(r.verdict.failures.join('\n')).toMatch(/BELOW THE FOLD: the status line/);
  }, 180000);
});
