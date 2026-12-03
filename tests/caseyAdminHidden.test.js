/**
 * tests/caseyAdminHidden.test.js — Casey v2 S13b: the four Casey Admin pages
 * (public/caseyAdmin.html, caseyRules.html, caseyNotes.html, caseyReview.html)
 * carry `[hidden] { display:none !important; }` in their own <style>, ABOVE every
 * display rule. Why: each page's `.main` is `display:flex`, and caseyRules.html's
 * `.confirm` and `.builtins` too; an author display rule beats the `hidden`
 * attribute's UA rule, so the Turn-off confirm box (Yes / Cancel, no text) sat
 * open under every list from S12 to S13 (Fred, 2026-12-03). jsdom applies no
 * cascade here, so this pins the SOURCE; the real-browser proof is the mobile
 * survey's `panel:caseyAdminDiv:rules-try` step, which asserts the box's computed
 * display is none before Turn off is pressed and flex after (CLAUDE.md: a CSS
 * claim is pinned in jest and proven in Chromium).
 */
'use strict';
const fs = require('fs');
const path = require('path');

const PAGES = ['caseyAdmin.html', 'caseyRules.html', 'caseyNotes.html', 'caseyReview.html'];

test.each(PAGES)('%s: the [hidden] override comes before any display rule in the page\'s own style, and every element born hidden relies on it', (file) => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
  const style = /<style>([\s\S]*?)<\/style>/.exec(html);
  expect(style).not.toBeNull();
  const css = style[1];
  const at = css.indexOf('[hidden] { display:none !important; }');
  expect(at).toBeGreaterThan(-1);
  const firstDisplay = css.search(/\bdisplay\s*:/);
  expect(firstDisplay).toBeGreaterThan(-1);
  expect(at).toBeLessThan(firstDisplay);   // the override is the first display rule: nothing above it to lose to
  expect((html.match(/ hidden[>\s]/g) || []).length).toBeGreaterThan(0);   // the page does use the attribute
});

test('caseyRules.html: the three hidden-born flex boxes are the ones the override protects', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'caseyRules.html'), 'utf8');
  for (const id of ['main', 'builtins', 'confirm']) expect(html).toMatch(new RegExp(`<div class="${id}" id="${id}" hidden>`));
  for (const cls of ['.main', '.builtins', '.confirm']) expect(html).toMatch(new RegExp(cls.replace('.', '\\.') + ' \\{[^}]*display:flex'));
});
