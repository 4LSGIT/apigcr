// tests/quillListHtml.browser.test.js
//
// What a reader SEES of a list made in Rich Text, in a real browser with no stylesheet (as in
// mail): lib/quillListHtml.js over the markup the real Quill 2.0.2 made (fixtures/quillLists.json).
//
// GATED ON PUPPETEER_EXECUTABLE_PATH, skipped otherwise (as tests/campaignDesigner.browser.test.js).
// No network. On Fred's machine through local/heavy-gate.sh's browser slot:
//   PUPPETEER_EXECUTABLE_PATH='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' \
//     npx jest tests/quillListHtml.browser.test.js

'use strict';

const { execFileSync } = require('child_process');
const path = require('path');
const { quillListsToHtml } = require('../lib/quillListHtml');
const CORPUS = require('./fixtures/quillLists.json').cases;

const maybe = process.env.PUPPETEER_EXECUTABLE_PATH ? describe : describe.skip;
const NAMES = Object.keys(CORPUS);

maybe('Rich Text lists without Quill\'s stylesheet (Chromium)', () => {
  let seen;
  beforeAll(() => {
    const input = Object.fromEntries(NAMES.map((n) => [n, { before: CORPUS[n].html, after: quillListsToHtml(CORPUS[n].html) }]));
    seen = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'helpers', 'quillListBrowser.js')],
      { input: JSON.stringify(input), encoding: 'utf8', timeout: 70000, maxBuffer: 1e7 }));
  }, 80000);

  test('the bug: as stored, a bullet list shows 1. 2. 3.', () => {
    expect(seen.bullet.before.markers.map((m) => m.trim())).toEqual(['1.', '2.', '3.']);
  });

  test.each(NAMES)('%s: discs for bullets, numbers for ordered, no mark beside a check mark', (name) => {
    const { items } = CORPUS[name];
    const after = seen[name].after.items;
    expect(after.map((i) => i.display)).toEqual(items.map(() => 'list-item'));
    // Chromium's own style: disc, then circle, then square as bullets nest
    const want = { bullet: /^(disc|circle|square)$/, ordered: /^decimal$/, checked: /^none$/, unchecked: /^none$/ };
    items.forEach((it, i) => expect([it.kind, after[i].type]).toEqual([it.kind, expect.stringMatching(want[it.kind])]));
    items.forEach((it, i) => { if (i && it.level !== items[i - 1].level) expect(after[i].left > after[i - 1].left).toBe(it.level > items[i - 1].level); });
  });

  test('a first-level bullet is a disc', () => {
    expect(seen.bullet.after.items.map((i) => i.type)).toEqual(['disc', 'disc', 'disc']);
  });

  test.each(NAMES)('%s: the reader\'s words are the same before and after', (name) => {
    const words = (s) => s.replace(/[☑☐] /g, '').replace(/\s+/g, ' ').trim();
    expect(words(seen[name].after.text)).toBe(words(seen[name].before.text));
    expect(seen[name].after.all.replace(/[☑☐] /g, '')).toBe(seen[name].before.all);
  });

  test('the numbers go on past an item of another kind, as in the editor', () => {
    const marks = (n) => seen[n].after.markers.map((m) => m.trim());
    expect(marks('mixed').filter((m) => /\d/.test(m))).toEqual(['1.', '2.', '3.']);
    // Chromium lists the outer items before the inner ones: 1. and 2., then the sub-item's own 1.
    expect(marks('mixedNested').filter((m) => /\d/.test(m))).toEqual(['1.', '2.', '1.']);
  });
});
