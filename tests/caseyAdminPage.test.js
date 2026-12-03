// Casey v2 S12 — public/caseyAdmin.html (Admin → Casey Admin) in JSDOM with a
// FAKE parent (the Admin-pane pattern: `const P = window.parent` pointed at the
// fake by one anchored substitution) and the REAL public/js/ycSubTab.js (its
// leaf side swapped for a fake, since a top-level JSDOM window has no parent
// frame). Covers: the gate (su sees Chats / Notes / Rules; it sees Notes and
// Rules; another role the refusal; no parent → not authenticated), the default
// section per role, the lazy iframes (one load each, never a second), the tab
// strip, the parent bridge handed on (apiSend as a call, firmData as a LIVE
// getter), and the workspace rest both ways: the rest handed down is split into
// section + pane rest (held for that pane's frame, taken once), a disallowed or
// unknown section falls back, the page reports `<section>[~<pane rest>]` and a
// pane's report is passed up only while its section is the open one. No network.
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'caseyAdmin.html'), 'utf8');
const SUBTAB = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'ycSubTab.js'), 'utf8');
const SCRIPT = /<script>([\s\S]*)<\/script>/.exec(HTML)[1];
const ANCHOR = 'const P = window.parent;';
if (SCRIPT.split(ANCHOR).length !== 2) throw new Error('caseyAdmin.html: the parent anchor moved');
const PATCHED = SCRIPT.replace(ANCHOR, 'const P = window.__parent;');
const settle = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

async function page({ roles = 'su', held = null, parent = true } = {}) {
  const dom = new JSDOM(HTML.replace('<script src="/themeSync.js"></script>', '').replace('<script src="/js/ycSubTab.js"></script>', '').replace('<script src="/js/diag.js"></script>', ''),
    { runScripts: 'outside-only', url: 'https://app.test/caseyAdmin.html', pretendToBeVisual: true });
  const w = dom.window;
  const calls = [];
  const reported = [];
  w.eval(SUBTAB);                                   // the real host side (hold / take / noteReport / lastRest)
  w.ycSubTab.leaf = { take: () => held, report: (r) => reported.push(r) };   // the leaf side needs a real parent frame: faked
  w.__parent = parent ? {
    firmData: { currentUser: { user: 6, username: 'IT', roles } },
    apiSend: async (...a) => { calls.push(a); return { status: 'success' }; },
  } : w;
  w.eval(PATCHED);
  await settle();
  const E = (id) => w.document.getElementById(id);
  const frame = (sec) => w.document.querySelector(`.pane[data-sec="${sec}"] > iframe`);
  const open = () => [...w.document.querySelectorAll('.pane')].filter((p) => p.classList.contains('on')).map((p) => p.dataset.sec);
  const active = () => [...w.document.querySelectorAll('.tab.active')].map((b) => b.dataset.sec);
  const loaded = () => ['chats', 'notes', 'rules'].filter((s) => frame(s).getAttribute('src'));
  return { w, d: w.document, E, frame, open, active, loaded, calls, reported, settle };
}

test('the panes are the three existing pages, loaded lazily; the gate: su gets all three tabs, it gets Notes and Rules, another role the refusal, no parent → not authenticated', async () => {
  const su = await page();
  expect(['chats', 'notes', 'rules'].map((s) => su.frame(s).dataset.src)).toEqual(['/caseyReview.html', '/caseyNotes.html', '/caseyRules.html']);
  expect(su.E('main').hidden).toBe(false);
  expect(su.E('tabChats').hidden).toBe(false);
  const it = await page({ roles: 'it' });
  expect(it.E('main').hidden).toBe(false);
  expect(it.E('tabChats').hidden).toBe(true);
  const no = await page({ roles: 'admin,staff' });
  expect(no.d.body.textContent).toMatch(/Casey Admin is for IT and superusers/);
  expect(no.reported).toEqual([]);
  const orphan = await page({ parent: false });
  expect(orphan.d.body.textContent).toMatch(/Not authenticated/);
});

test('the default section follows the role (su: Chats; it: Notes); only the open pane\'s frame is loaded, and a tab switch loads the next one once', async () => {
  const su = await page();
  expect([su.open(), su.active(), su.loaded()]).toEqual([['chats'], ['chats'], ['chats']]);
  expect(su.frame('chats').getAttribute('src')).toBe('/caseyReview.html');
  expect(su.reported).toEqual(['chats']);
  su.E('tabRules').click();
  expect([su.open(), su.active(), su.loaded()]).toEqual([['rules'], ['rules'], ['chats', 'rules']]);
  expect(su.reported).toEqual(['chats', 'rules']);
  su.E('tabChats').click();
  expect(su.loaded()).toEqual(['chats', 'rules']);     // loaded once: the Chats frame keeps its document
  expect(su.frame('chats').getAttribute('src')).toBe('/caseyReview.html');
  const it = await page({ roles: 'it' });
  expect([it.open(), it.loaded(), it.reported]).toEqual([['notes'], ['notes'], ['notes']]);
});

test('the parent bridge handed on: apiSend reaches the shell with the same arguments; firmData is a LIVE getter, not a copy', async () => {
  const p = await page();
  await p.w.apiSend('/api/x', 'PUT', { a: 1 }, { h: 1 }, { quiet: true });
  expect(p.calls).toEqual([['/api/x', 'PUT', { a: 1 }, { h: 1 }, { quiet: true }]]);
  expect(p.w.firmData).toBe(p.w.__parent.firmData);
  p.w.__parent.firmData = { currentUser: { user: 7, roles: 'su' }, later: true };   // the shell refills it after login
  expect(p.w.firmData.later).toBe(true);
});

test('the rest handed down: section + the pane\'s rest, held for THAT frame and taken once; the page reports section~rest until the pane reports otherwise', async () => {
  const p = await page({ held: 'chats~c23~s5' });
  expect(p.open()).toEqual(['chats']);
  expect(p.reported).toEqual(['chats~c23~s5']);          // held = the pane's report, for now (ycSubTab.host.hold)
  expect(p.w.ycTakeSubTab(p.frame('notes'))).toBeNull();  // nothing held for another pane
  expect(p.w.ycTakeSubTab(p.frame('chats'))).toBe('c23~s5');
  expect(p.w.ycTakeSubTab(p.frame('chats'))).toBeNull();  // once
  p.w.ycReportSubTab(p.frame('chats'), '');               // the pane opened the chat and dropped the deep link (caseyReview.html does this)
  expect(p.reported.slice(-1)).toEqual(['chats']);
  const n = p.reported.length;
  p.w.ycReportSubTab(p.frame('notes'), 'tasks');          // a pane that is not the open section: noted, not passed up — not even as a repeat
  expect([p.reported.slice(-1), p.reported.length]).toEqual([['chats'], n]);
  p.E('tabNotes').click();                                // … until its section opens: then its last report rides along
  expect(p.reported.slice(-1)).toEqual(['notes~tasks']);
  p.w.ycReportSubTab(p.frame('notes'), 'global');
  expect(p.reported.slice(-1)).toEqual(['notes~global']);
});

test('a section this user may not open, or an unknown one, falls back to the default and holds nothing; a bare section opens with no pane rest', async () => {
  const it = await page({ roles: 'it', held: 'chats~c23' });   // Chats is su only
  expect([it.open(), it.reported]).toEqual([['notes'], ['notes']]);
  it.E('tabChats').click();                                     // the hidden tab, clicked by script: nothing happens
  expect([it.open(), it.loaded(), it.reported]).toEqual([['notes'], ['notes'], ['notes']]);
  expect(it.w.ycTakeSubTab(it.frame('chats'))).toBeNull();
  expect(it.w.ycTakeSubTab(it.frame('notes'))).toBeNull();
  const bogus = await page({ held: 'bogus~1' });
  expect([bogus.open(), bogus.reported]).toEqual([['chats'], ['chats']]);
  const rules = await page({ roles: 'it', held: 'rules' });
  expect([rules.open(), rules.reported, rules.loaded()]).toEqual([['rules'], ['rules'], ['rules']]);
  expect(rules.w.ycTakeSubTab(rules.frame('rules'))).toBeNull();
});
