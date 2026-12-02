/**
 * tests/sendingformBk.firstPaymentDates.test.js
 *
 * public/sendingform-bk.html no longer computes the post-filing agreement's
 * first-payment dates. "THE 14-DAY HACK" (2026-07-31) lived here: a hard-coded
 * `first_payment_dates` key and a filing-date window, so the list existed on
 * this form only and came up EMPTY once the window had passed (Dawn Sims,
 * DZ8G0HYT, 2026-12-01).
 *
 * Since 2026-12-02 the list is declared on the template (an options row's
 * `list` source) and resolved by the server for every sender — the rule and
 * its tests live in services/esignPrefillLists.js /
 * tests/esignPrefillLists.test.js. What THIS file guards is that the form
 * stays a plain consumer: it shows what the server resolved, shows the
 * server's hint, sends staff edits as typed, and knows no contract's keys.
 *
 * Static assertions over the source (the tests/sendingformBk.dbkqLink.test.js
 * idiom): the page needs Quill, SweetAlert and a parent frame to boot.
 *
 *   npx jest tests/sendingformBk.firstPaymentDates.test.js
 */

'use strict';

const fs   = require('fs');
const path = require('path');

const SRC = fs.readFileSync(path.join(__dirname, '../public/sendingform-bk.html'), 'utf8');
/** SRC minus `//` line comments — the comments name the things proven absent. */
const CODE = SRC.split('\n').map((l) => l.replace(/^\s*\/\/.*$/, '')).join('\n');

describe('sendingform-bk — contract fill-ins are the server\'s, not the form\'s', () => {
  test('no contract-specific key or date arithmetic is left in the form', () => {
    expect(CODE).not.toMatch(/first_payment_dates/);
    expect(CODE).not.toMatch(/firstPaymentWindow|fpdHint|fpdFormat|FPD_/);
    expect(CODE).not.toMatch(/case_file_date[^\n]*14/);
  });

  test('values, missing AND hints all come from the prefills endpoint', () => {
    expect(CODE).toMatch(/\/api\/esign\/templates\/\$\{tid\}\/prefills/);
    expect(CODE).toMatch(/values:\s+prefills\.values\s+\|\|\s+\{\}/);
    expect(CODE).toMatch(/hints:\s+prefills\.hints\s+\|\|\s+\{\}/);
  });

  test('the hint is rendered (escaped) under an options box', () => {
    expect(CODE).toMatch(/hints && hints\[f\.key\] \? ' ' \+ escHtml\(hints\[f\.key\]\) : ''/);
  });

  test('staff edits are sent as typed — the form collects the textarea value verbatim', () => {
    const fn = CODE.slice(CODE.indexOf('function collectContractValues'));
    expect(fn.slice(0, 300)).toMatch(/vals\[inp\.dataset\.key\] = inp\.value;/);
  });
});
