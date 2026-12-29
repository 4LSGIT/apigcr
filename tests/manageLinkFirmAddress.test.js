// tests/manageLinkFirmAddress.test.js
//
/**
 * The manage link staff and booking pages offer by default names no firm.
 *
 * Two default texts carried 4LSG's address as a literal: the confirmation the
 * New Appointment dialogs fill in when no brand is picked (public/scripts.js,
 * ycBrandPick.manageLink) and the confirmation text a new booking view starts
 * with (public/bookingviewsmanager.html, DEFAULT_CONFIRM_TEMPLATE). Another
 * firm's clients would have been sent to 4LSG's site to manage their
 * appointment. Both now say {{firm.public_url}}, which the send resolves to the
 * appointment's brand's public address, else the firm's own
 * (services/brandService.js; tests/brandsBr2.manage.test.js and
 * tests/brandsBr3b.test.js cover the resolving).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const LINK = '{{firm.public_url}}/m/{{appts.appt_manage_token|default:}}';

describe('public/scripts.js ycBrandPick.manageLink', () => {
  const src = read('scripts.js');
  const start = src.indexOf('const ycBrandPick = {');
  const end = src.indexOf('\n};\n', start);
  const pick = (value) => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const ctx = { E: () => ({ value }) };
    vm.runInNewContext(`${src.slice(start, end + 3)}\nthis.out = ycBrandPick;`, ctx);
    return ctx.out;
  };

  test('the same placeholder link with a brand picked and with none', () => {
    expect(pick('').manageLink('NCApptBrand')).toBe(LINK);
    expect(pick('3').manageLink('NCApptBrand')).toBe(LINK);
  });

  test('both New Appointment dialogs build their confirmation on it', () => {
    expect(src.match(/To view or cancel it: \$\{ycBrandPick\.manageLink\('\w+'\)\}/g).length).toBe(2);
  });
});

describe('public/bookingviewsmanager.html DEFAULT_CONFIRM_TEMPLATE', () => {
  const src = read('bookingviewsmanager.html');

  test('a new booking view\'s confirmation ends on the placeholder link', () => {
    const start = src.indexOf('const DEFAULT_CONFIRM_TEMPLATE =');
    const end = src.indexOf(';\n', start);
    const ctx = {};
    vm.runInNewContext(`${src.slice(start, end + 1).replace('const ', 'this.')}`, ctx);
    expect(ctx.DEFAULT_CONFIRM_TEMPLATE.endsWith(`Manage or cancel: ${LINK}`)).toBe(true);
    expect(ctx.DEFAULT_CONFIRM_TEMPLATE).not.toMatch(/https?:\/\//);
  });
});

test('no file here writes a manage link on a fixed host', () => {
  for (const f of ['scripts.js', 'bookingviewsmanager.html', 'index.html']) {
    expect(read(f)).not.toMatch(/https?:\/\/[a-z0-9.-]+\/m\/\{\{/i);
  }
});
