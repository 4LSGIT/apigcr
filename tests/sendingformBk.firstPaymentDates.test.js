/**
 * tests/sendingformBk.firstPaymentDates.test.js
 *
 * Guards THE 14-DAY HACK in public/sendingform-bk.html — the pre-filled list
 * behind the post-filing fee agreement's "Date of first payment" dropdown
 * (prefill key `first_payment_dates`, template 6).
 *
 * WHY THIS FILE EXISTS (2026-12-02): Dawn Sims (DZ8G0HYT) filed 11/16 and was
 * sent the agreement 12/01. The window rule then was "today through filing +
 * 14" — already closed — so the box came up EMPTY with no word on what to
 * type. The rule is now: the filing window while any of it is ahead,
 * otherwise the next 14 days from today; the hint under the box says the
 * format and where the list came from. Staff edits go out as typed — Zoho
 * treats dropdown options as free text (request 53 sent '12/33/44' and
 * '199D-x@' without complaint).
 *
 * APPROACH: the same as tests/sendingformBk.dbkqLink.test.js — the page is
 * 1700 lines with Quill/SweetAlert/parent-frame dependencies, so the shipped
 * helper block (FPD_KEY … fpdHint) is EXTRACTED and evaluated in a vm, i.e.
 * the real code really runs, and the wiring is asserted statically.
 *
 *   npx jest tests/sendingformBk.firstPaymentDates.test.js
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const vm   = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '../public/sendingform-bk.html'), 'utf8');

/** Evaluate the shipped helper block and hand back its functions. */
function loadHelpers() {
  const start = SRC.indexOf("const FPD_KEY = 'first_payment_dates';");
  const fnHint = SRC.indexOf('function fpdHint(', start);
  const end = SRC.indexOf('\n}\n', fnHint) + 3;
  expect(start).toBeGreaterThan(-1);
  expect(fnHint).toBeGreaterThan(start);
  const code = SRC.slice(start, end) +
    '\n;({ FPD_KEY, fpdFormat, firstPaymentWindow, fpdHint });';
  return vm.runInNewContext(code, { Date, Math, String });
}

const H = loadHelpers();

/** A local-clock Date for the given calendar day — what the staff browser sees. */
const localDay = (y, m, d, hh = 18) => new Date(y, m - 1, d, hh, 7);

describe('firstPaymentWindow — which 14 days', () => {
  test('Dawn Sims: filed 11/16, sent 12/01 → window closed, next 14 days from today', () => {
    const w = H.firstPaymentWindow('2026-11-16T00:00:00.000Z', localDay(2026, 12, 1));
    expect(w.source).toBe('window_closed');
    expect(w.dates).toHaveLength(15);                 // today .. today+14 inclusive
    expect(w.dates[0]).toBe('12/01/2026');
    expect(w.dates[14]).toBe('12/15/2026');
  });

  test('window still open → today through filing + 14, nothing before today', () => {
    const w = H.firstPaymentWindow('2026-11-25', localDay(2026, 12, 1));
    expect(w.source).toBe('filed');
    expect(w.dates[0]).toBe('12/01/2026');
    expect(w.dates[w.dates.length - 1]).toBe('12/09/2026');
    expect(w.dates).toHaveLength(9);
  });

  test('last day of the window is still the filing window (inclusive edge)', () => {
    const w = H.firstPaymentWindow('2026-11-17', localDay(2026, 12, 1));
    expect(w.source).toBe('filed');
    expect(w.dates).toEqual(['12/01/2026']);
  });

  test('sent the day of filing → the full 15-day filing window', () => {
    const w = H.firstPaymentWindow('2026-12-01', localDay(2026, 12, 1, 9));
    expect(w.source).toBe('filed');
    expect(w.dates).toHaveLength(15);
  });

  test('no file date → next 14 days from today', () => {
    const w = H.firstPaymentWindow(null, localDay(2026, 12, 1));
    expect(w.source).toBe('no_file_date');
    expect(w.dates).toHaveLength(15);
    expect(w.fileMs).toBeNull();
  });

  test('crosses a month and a DST change without skipping or repeating a day', () => {
    const w = H.firstPaymentWindow(null, localDay(2026, 10, 25));
    expect(w.dates[0]).toBe('10/25/2026');
    expect(w.dates[14]).toBe('11/08/2026');
    expect(new Set(w.dates).size).toBe(15);
  });
});

describe('fpdHint — says the format and where the list came from', () => {
  test('every source names the format', () => {
    const now = localDay(2026, 12, 1);
    for (const fd of ['2026-11-16', '2026-11-25', null]) {
      expect(H.fpdHint(H.firstPaymentWindow(fd, now))).toContain('e.g. 12/16/2026');
    }
    expect(H.fpdHint(null)).toContain('e.g. 12/16/2026');
  });

  test('closed window says so, with the filing date', () => {
    const hint = H.fpdHint(H.firstPaymentWindow('2026-11-16', localDay(2026, 12, 1)));
    expect(hint).toContain('(11/16/2026)');
    expect(hint).toContain('closed 11/30/2026');
    expect(hint).toContain('from today');
  });

  test('open window names its end date', () => {
    const hint = H.fpdHint(H.firstPaymentWindow('2026-11-25', localDay(2026, 12, 1)));
    expect(hint).toContain('Pre-filled through 12/09/2026');
  });
});

describe('wiring (static)', () => {
  test('the first_payment_dates box shows the hint', () => {
    expect(SRC).toContain('fpdHint(fpdWindow)');
  });

  test('the closed-window case no longer leaves the box empty', () => {
    expect(SRC).toMatch(/cp\.values\[f\.key\] = cp\.fpdWindow\.dates;/);
    expect(SRC).not.toMatch(/if \(win\.length\) cp\.values/);
  });

  test('staff edits are sent as typed — no rewriting or refusing of date lines', () => {
    expect(SRC).not.toMatch(/fpdNormalize|fpdParse|fpdBadLines/);
  });
});
