// Casey v2 S12 — public/caseyRules.html (Admin → Casey Admin → Rules) in JSDOM
// with a FAKE parent (the Admin-pane pattern: `const P = window.parent` pointed
// at the fake by one anchored substitution). The fake settings API stores one
// value; the fake dry run is the REAL lib/caseyWebLookup (compileRules / scrub /
// redact), as routes/api.casey.js runs it, so the pane's reading of "rule N: …"
// and of hits is checked against the real messages. Covers: the gate (it / su
// in, others out), the three saved states (blank = the defaults as cards; a
// firm list; [] = every check off, in red) and a broken value, the red banner
// for a saved list that cannot run and for the lookup switched off, editing
// (add / remove / reorder / the answer switch / dirty → Save and Discard),
// Check (per-rule errors on the cards), Save (refused on a red rule, else the
// PUT with the serialised list and the reload), Reset to defaults (S13: the
// defaults into the EDITOR; a Save of exactly the default list writes BLANK),
// Turn off ([]) behind the two-step confirm, Try (refused with the label Casey
// is told / passes / the redacted sample answer / fix-first), Refresh refused
// while dirty, a read-only caller, and S13's Paused switch per card and the
// Built-in checks checkboxes (the Luhn card check as a card without a pattern).
// No network.
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const wl = require('../lib/caseyWebLookup');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'caseyRules.html'), 'utf8');
const SCRIPT = /<script>([\s\S]*)<\/script>/.exec(HTML)[1];
const ANCHOR = 'const P = window.parent;';
if (SCRIPT.split(ANCHOR).length !== 2) throw new Error('caseyRules.html: the parent anchor moved');
const PATCHED = SCRIPT.replace(ANCHOR, 'const P = window.__parent;');
const settle = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const KEY = 'casey_web_lookup_blocked_patterns';
const SSN = { pattern: '(^|\\D)\\d{3}-\\d{2}-\\d{4}(\\D|$)', label: 'a Social Security number shape' };
const ACCT = { pattern: 'acct-\\d{6}', label: 'a client account number', answer: false };

/** The route's answer shape (routes/api.casey.js S12), computed by the real library. */
function dryRun(body) {
  const raw = body.rules == null ? '' : typeof body.rules === 'string' ? body.rules : JSON.stringify(body.rules);
  const { rules, errors } = wl.compileRules(raw);
  const ok = errors.length === 0;
  return { status: 'success', ok, errors, rule_count: ok ? rules.length : null,
    hit: ok && typeof body.question === 'string' && wl.scrub(body.question, rules) ? { label: wl.scrub(body.question, rules) } : null,
    redacted: ok && typeof body.answer === 'string' ? wl.redact(body.answer, rules) : null,
    paused_count: ok ? rules.filter((r) => r.paused).length : null,
    defaults: wl.DEFAULT_RULES, builtins: wl.BUILTIN_LIST, limits: { rules: wl.RULES_MAX, pattern: wl.PATTERN_MAX, label: wl.LABEL_MAX } };
}

async function pane({ roles = 'su', value = null, lookup = '1', canEdit = true, putError = null } = {}) {
  const dom = new JSDOM(HTML.replace('<script src="/themeSync.js"></script>', '').replace('<script src="/js/diag.js"></script>', ''),
    { runScripts: 'outside-only', url: 'https://app.test/caseyRules.html', pretendToBeVisual: true });
  const w = dom.window;
  w.HTMLElement.prototype.scrollIntoView = function () {};   // JSDOM has none; askConfirm scrolls the confirm box into view
  const store = { value, updated_at: value == null ? null : '2026-12-03T10:00:00.000Z' };
  const calls = [];
  w.__parent = {
    firmData: { currentUser: { user: 6, username: 'IT', roles } },
    apiSend: async (p, method = 'GET', body) => {
      calls.push({ p, method, body });
      if (p === '/api/app-settings?home=system' && method === 'GET') {
        return { status: 'success', settings: [
          { key: 'casey_web_lookup', value: lookup, exists: true, can_edit: canEdit },
          { key: KEY, value: store.value, exists: store.value != null, updated_at: store.updated_at, can_edit: canEdit },
          { key: 'casey_v2_model', value: 'claude-sonnet-5-5', exists: true, can_edit: canEdit } ] };
      }
      if (p === '/api/casey/web-lookup-rules/check' && method === 'POST') return dryRun(body || {});
      if (p === `/api/app-settings/${KEY}` && method === 'PUT') {
        if (putError) { const e = new Error(putError); e.status = 400; throw e; }
        store.value = body.value; store.updated_at = '2026-12-03T11:00:00.000Z';
        return { status: 'success', setting: { key: KEY, value: body.value } };
      }
      throw new Error('unexpected ' + method + ' ' + p);
    },
  };
  w.eval(PATCHED);
  await settle(12);
  const E = (id) => w.document.getElementById(id);
  const cards = () => [...w.document.querySelectorAll('.rule')];
  const card = (i) => cards()[i];
  const input = (el, v) => { el.value = v; el.dispatchEvent(new w.Event('input', { bubbles: true })); };
  const puts = () => calls.filter((c) => c.method === 'PUT').map((c) => c.body.value);
  const builtinBox = (id = 'luhn') => w.document.querySelector(`#builtins input[data-builtin="${id}"]`);
  const toggle = (el) => { el.checked = !el.checked; el.dispatchEvent(new w.Event('change', { bubbles: true })); el.dispatchEvent(new w.Event('input', { bubbles: true })); };
  return { w, d: w.document, E, cards, card, input, puts, calls, store, settle, builtinBox, toggle };
}

test('the gate: su and it see the editor; another role sees the refusal and nothing is fetched', async () => {
  for (const roles of ['su', 'it', 'admin,it']) { const p = await pane({ roles }); expect(p.E('main').hidden).toBe(false); }
  const no = await pane({ roles: 'admin,staff' });
  expect(no.d.body.textContent).toMatch(/for IT and superusers/);
  expect(no.calls).toHaveLength(0);
});

test('blank (nothing saved): the default list shows as cards — the four defaults in order, the nine-digit one with the answer switch off, the card check as a built-in card without a pattern (its checkbox on); Save / Discard / Reset off, Turn off on', async () => {
  const p = await pane();
  expect(p.E('state').textContent).toMatch(/Using the built-in default list/);
  expect(p.E('banner').hidden).toBe(true);
  expect(p.cards()).toHaveLength(4);
  expect(p.cards().slice(0, 3).map((c) => c.querySelector('[data-f="pattern"]').value)).toEqual(wl.DEFAULT_RULES.slice(0, 3).map((r) => r.pattern));
  expect(p.cards().slice(0, 3).map((c) => c.querySelector('[data-f="label"]').value)).toEqual(wl.DEFAULT_RULES.slice(0, 3).map((r) => r.label));
  expect(p.cards().map((c) => c.querySelector('[data-f="answer"]').checked)).toEqual(wl.DEFAULT_RULES.map((r) => r.answer !== false));
  expect(p.cards().map((c) => c.querySelector('[data-f="paused"]').checked)).toEqual([false, false, false, false]);
  const b = p.card(3);
  expect(b.classList.contains('builtin')).toBe(true);
  expect(b.querySelector('[data-f="pattern"]')).toBeNull();
  expect(b.querySelector('.what').textContent).toMatch(/Payment card number \(Luhn check\) — .*Luhn.*Code, not a pattern\./);
  expect(b.querySelector('.head .tag').textContent).toBe('built-in');
  expect([b.querySelector('[data-f="label"]').value, b.querySelector('[data-f="label"]').placeholder]).toEqual(['', 'a payment card number']);
  expect(p.E('builtins').hidden).toBe(false);
  expect([p.builtinBox().checked, p.builtinBox().disabled]).toEqual([true, false]);
  expect(p.E('count').textContent).toBe('4 / 20 rules');
  expect([p.E('save').disabled, p.E('revert').disabled, p.E('defaults').disabled, p.E('off').disabled, p.E('add').disabled]).toEqual([true, true, true, false, false]);
  // one GET and one dry run on the saved (blank) value — which is where the defaults come from
  expect(p.calls.map((c) => [c.method, c.p, c.body ? c.body.rules : undefined])).toEqual([['GET', '/api/app-settings?home=system', undefined], ['POST', '/api/casey/web-lookup-rules/check', '']]);
});

test('a firm list shows as its cards with the saved time; [] is EVERY CHECK OFF in red with Turn off disabled; a value that is not a list is the broken banner', async () => {
  const firm = await pane({ value: JSON.stringify([SSN, ACCT]) });
  expect(firm.E('state').textContent).toMatch(/^The firm's list — 2 rules, saved /);
  expect(firm.E('state').className).toBe('state firm');
  expect(firm.cards().map((c) => c.querySelector('[data-f="answer"]').checked)).toEqual([true, false]);
  expect(firm.E('defaults').disabled).toBe(false);
  const off = await pane({ value: '[]' });
  expect(off.E('state').textContent).toMatch(/EVERY CHECK IS OFF/);
  expect(off.E('state').className).toBe('state off');
  expect(off.cards()).toHaveLength(0);
  expect(off.d.querySelector('.rules .none').textContent).toBe('No rules — nothing is checked. Add a rule, tick a built-in check, or Reset to defaults.');
  expect([off.E('off').disabled, off.E('defaults').disabled]).toEqual([true, false]);
  const broken = await pane({ value: '{"not":"a list"}' });
  expect(broken.E('state').textContent).toBe('The saved value is not a JSON list.');
  expect(broken.E('banner').hidden).toBe(false);
  expect(broken.E('banner').textContent).toMatch(/SAVED rules cannot be applied.*not a JSON list/);
  expect(broken.cards()).toHaveLength(0);
});

test('the banners: a saved rule the engine refuses (every lookup refuses until fixed — the card is red with the reason); the lookup switched off is a note, not an error', async () => {
  const bad = await pane({ value: JSON.stringify([SSN, { pattern: '\\d*', label: 'empty' }]) });
  expect(bad.E('banner').hidden).toBe(false);
  expect(bad.E('banner').className).toBe('banner');
  expect(bad.E('banner').textContent).toMatch(/every web lookup refuses until they are fixed: can match the empty string/);
  expect(bad.cards().map((c) => c.classList.contains('bad'))).toEqual([false, true]);
  expect(bad.card(1).querySelector('.err').textContent).toMatch(/can match the empty string/);
  const dark = await pane({ lookup: '0' });
  expect(dark.E('banner').hidden).toBe(false);
  expect(dark.E('banner').className).toBe('banner note');
  expect(dark.E('banner').textContent).toMatch(/web lookup is turned off .* the rules apply the moment it is/);
});

test('editing: a typed change arms Save and Discard; add / remove / reorder; the answer switch writes answer:false; Discard restores the saved cards', async () => {
  const p = await pane({ value: JSON.stringify([SSN, ACCT]) });
  p.input(p.card(0).querySelector('[data-f="label"]'), 'an SSN');
  expect([p.E('save').disabled, p.E('revert').disabled]).toEqual([false, false]);
  p.E('add').click();
  expect(p.cards()).toHaveLength(3);
  expect(p.E('count').textContent).toBe('3 / 20 rules');
  expect(p.d.activeElement).toBe(p.card(2).querySelector('input.pat'));
  p.input(p.card(2).querySelector('[data-f="pattern"]'), 'ein-\\d{2}-\\d{7}');
  p.input(p.card(2).querySelector('[data-f="label"]'), 'an EIN');
  p.card(2).querySelector('[data-f="answer"]').click();   // off → answer:false
  p.card(2).querySelector('button[data-act="up"]').click();
  expect(p.cards().map((c) => c.querySelector('[data-f="label"]').value)).toEqual(['an SSN', 'an EIN', 'a client account number']);
  p.card(2).querySelector('button[data-act="remove"]').click();
  expect(p.cards().map((c) => c.querySelector('[data-f="label"]').value)).toEqual(['an SSN', 'an EIN']);
  expect(p.card(0).querySelector('button[data-act="up"]').disabled && p.card(1).querySelector('button[data-act="down"]').disabled).toBe(true);
  // Save sends exactly the rows, key order pattern / label / answer, answer only when false
  p.E('save').click(); await p.settle(12);
  expect(p.puts()).toEqual([JSON.stringify([{ pattern: SSN.pattern, label: 'an SSN' }, { pattern: 'ein-\\d{2}-\\d{7}', label: 'an EIN', answer: false }])]);
  expect(p.E('status').textContent).toBe("Saved 2 rules. Casey's lookups use the new list at once on this server and within a minute everywhere.");
  expect(p.E('state').textContent).toMatch(/^The firm's list — 2 rules/);
  expect([p.E('save').disabled, p.E('revert').disabled]).toEqual([true, true]);
  // Discard
  p.input(p.card(0).querySelector('[data-f="label"]'), 'changed');
  p.E('revert').click();
  expect(p.card(0).querySelector('[data-f="label"]').value).toBe('an SSN');
  expect(p.E('save').disabled).toBe(true);
});

test('Check marks the refused rule red with the engine\'s reason; Save with a red rule is refused before any PUT; a refused PUT is reported, not swallowed', async () => {
  const p = await pane();
  p.input(p.card(0).querySelector('[data-f="pattern"]'), '(\\d+)\\1');   // a backreference: the linear engine refuses it
  p.E('check').click(); await p.settle(12);
  expect(p.card(0).classList.contains('bad')).toBe(true);
  expect(p.card(0).querySelector('.err').textContent).toMatch(/no lookahead \/ lookbehind or backreferences/);
  expect(p.E('status').textContent).toBe('1 problem — see the rules marked in red.');
  p.E('save').click(); await p.settle(12);
  expect(p.puts()).toEqual([]);
  expect(p.E('status').textContent).toBe('Not saved — fix the rules marked in red first.');
  p.input(p.card(0).querySelector('[data-f="pattern"]'), 'acct-\\d{6}');
  p.E('check').click(); await p.settle(12);
  expect(p.E('status').textContent).toBe('All 4 rules compile.');
  expect(p.cards().some((c) => c.classList.contains('bad'))).toBe(false);
  // a list-level error draws no red card (a 21-rule list saved as raw JSON): the banner and, on Check, the status carry the error itself (review r1 nit)
  const many = await pane({ value: JSON.stringify(Array.from({ length: 21 }, (_, i) => ({ pattern: `acct-${i}-\\d{4}`, label: 'an account number ' + i }))) });
  expect(many.cards()).toHaveLength(21);
  expect(many.cards().some((c) => c.classList.contains('bad'))).toBe(false);
  expect(many.E('banner').textContent).toMatch(/every web lookup refuses until they are fixed: at most 20 rules/);
  expect([many.E('count').textContent, many.E('count').classList.contains('over'), many.E('add').disabled]).toEqual(['21 / 20 rules', true, true]);
  many.E('check').click(); await many.settle(12);
  expect(many.E('status').textContent).toBe('at most 20 rules');
  many.input(many.card(0).querySelector('[data-f="label"]'), 'x');
  expect(many.E('save').disabled).toBe(true);   // over the cap: never savable until a rule goes
  const refused = await pane({ putError: 'rule 1: pattern is required' });
  refused.input(refused.card(0).querySelector('[data-f="label"]'), 'x');
  refused.E('save').click(); await refused.settle(12);
  expect(refused.E('status').textContent).toBe('Not saved: rule 1: pattern is required');
  expect(refused.E('status').className).toBe('status err');
  expect(refused.E('save').disabled).toBe(false);   // still dirty, still savable
});

test('S13 Reset to defaults puts the default list in the EDITOR (dirty, nothing written; Discard undoes it); a Save of exactly the default list writes BLANK, so the defaults keep tracking the app; Turn every check off saves [] behind the two-step confirm, refused while there are unsaved edits', async () => {
  const p = await pane({ value: JSON.stringify([SSN]) });
  expect(p.E('defaults').disabled).toBe(false);
  p.E('defaults').click();
  expect(p.E('confirm').hidden).toBe(true);   // no confirm: nothing is written
  expect(p.puts()).toEqual([]);
  expect(p.cards()).toHaveLength(4);
  expect(p.card(3).classList.contains('builtin')).toBe(true);
  expect([p.E('save').disabled, p.E('revert').disabled, p.E('defaults').disabled]).toEqual([false, false, true]);   // dirty; Reset itself is off while the editor holds the defaults
  expect(p.E('status').textContent).toBe('The default list is in the editor — Save to apply it (the setting is then blank, so the defaults keep tracking the app), or Discard.');
  p.E('revert').click();
  expect(p.cards()).toHaveLength(1);
  expect(p.E('defaults').disabled).toBe(false);
  p.E('defaults').click(); p.E('save').click(); await p.settle(12);
  expect(p.puts()).toEqual(['']);   // exactly the defaults → BLANK, never a copy of them
  expect(p.E('state').textContent).toMatch(/Using the built-in default list/);
  expect(p.E('status').textContent).toMatch(/^Saved the default list — the setting is blank again, so the defaults keep tracking the app\./);
  expect(p.cards()).toHaveLength(4);
  expect(p.E('defaults').disabled).toBe(true);
  // an edit away from the defaults and back: Reset is the undo of the edit, and the status says it is the default list already
  p.input(p.card(0).querySelector('[data-f="label"]'), 'changed');
  expect(p.E('defaults').disabled).toBe(false);
  p.E('defaults').click();
  expect([p.E('save').disabled, p.E('status').textContent]).toEqual([true, 'This is the default list already.']);
  // the defaults with one change saved: the firm's list, as typed (not blank)
  p.input(p.card(0).querySelector('[data-f="label"]'), 'an SSN');
  p.E('save').click(); await p.settle(12);
  expect(p.puts()).toHaveLength(2);
  expect(JSON.parse(p.puts()[1])).toEqual([{ pattern: wl.DEFAULT_RULES[0].pattern, label: 'an SSN' }, wl.DEFAULT_RULES[1], wl.DEFAULT_RULES[2], { builtin: 'luhn' }]);
  expect(p.E('state').textContent).toMatch(/^The firm's list — 4 rules, saved /);
  // dirty: Turn off refused with a message, no confirm; Refresh refused too
  p.E('add').click();
  p.input(p.card(4).querySelector('[data-f="pattern"]'), 'x');
  p.E('off').click();
  expect(p.E('confirm').hidden).toBe(true);
  expect(p.E('status').textContent).toBe('You have unsaved changes — Save or Discard them first.');
  p.E('refresh').click();
  expect(p.E('status').textContent).toBe('You have unsaved changes — Save or Discard them before refreshing.');
  p.E('revert').click();
  // Turn off: the confirm, Cancel then Yes
  p.E('off').click();
  expect(p.E('confirm').hidden).toBe(false);
  expect(p.E('confirmText').textContent).toMatch(/Social Security number goes to the web as typed/);
  p.E('confirmNo').click();
  expect(p.E('confirm').hidden).toBe(true);
  p.E('off').click(); p.E('confirmYes').click(); await p.settle(12);
  expect(p.puts()).toHaveLength(3);
  expect(p.puts()[2]).toBe('[]');
  expect(p.E('state').textContent).toMatch(/EVERY CHECK IS OFF/);
  expect(p.E('status').textContent).toMatch(/^Saved an EMPTY list — every check is off\./);
  expect([p.E('defaults').disabled, p.E('off').disabled]).toEqual([false, true]);   // from [] the defaults are one Reset + Save away; Turn off has nothing to do
  expect(p.calls.filter((c) => c.method === 'GET')).toHaveLength(4);   // boot + three reloads after saves; the refresh never fetched
});

test('S13 Paused: the switch on a card writes paused:true (last key), the card goes dashed with the tag, the count and the state line say how many; a paused rule is skipped by Try; off again drops the key', async () => {
  const p = await pane({ value: JSON.stringify([SSN, ACCT]) });
  p.card(0).querySelector('[data-f="paused"]').click();
  expect(p.card(0).classList.contains('paused')).toBe(true);
  expect(p.card(0).querySelector('.head .tag.paused').textContent).toBe('paused — not applied');
  expect(p.card(0).querySelector('[data-f="paused"]').checked).toBe(true);   // the re-render kept the state
  expect(p.card(1).classList.contains('paused')).toBe(false);
  expect(p.E('count').textContent).toBe('2 / 20 rules (1 paused)');
  expect(p.E('save').disabled).toBe(false);
  // Try: the paused SSN rule lets the SSN question through
  p.input(p.E('tryQ'), 'what is 378-05-1120 up to');
  p.E('tryBtn').click(); await p.settle(12);
  expect(p.E('tryOut').textContent).toBe('Passes. This question would be sent to the web as typed.');
  p.E('save').click(); await p.settle(12);
  expect(p.puts()).toEqual([JSON.stringify([{ ...SSN, paused: true }, ACCT])]);
  expect(p.E('status').textContent).toBe("Saved 2 rules (1 paused). Casey's lookups use the new list at once on this server and within a minute everywhere.");
  expect(p.E('state').textContent).toMatch(/^The firm's list — 2 rules \(1 paused\), saved /);
  expect(p.card(0).classList.contains('paused')).toBe(true);   // reloaded from the saved value
  p.card(0).querySelector('[data-f="paused"]').click();
  expect(p.card(0).classList.contains('paused')).toBe(false);
  p.E('save').click(); await p.settle(12);
  expect(p.puts()[1]).toBe(JSON.stringify([SSN, ACCT]));
  expect(p.E('count').textContent).toBe('2 / 20 rules');
});

test('S13 Built-in checks: the checkbox adds the Luhn card check as the last card ({builtin}) and removes it; its label and answer switch write only when set; Try refuses a card by its label; the box is off while the list is full', async () => {
  const p = await pane({ value: JSON.stringify([SSN]) });
  expect([p.builtinBox().checked, p.cards().length]).toEqual([false, 1]);
  expect(p.E('builtins').textContent).toMatch(/Payment card number \(Luhn check\) — add as rule 2/);
  p.toggle(p.builtinBox());
  expect(p.cards()).toHaveLength(2);
  expect(p.card(1).classList.contains('builtin')).toBe(true);
  expect(p.builtinBox().checked).toBe(true);
  expect(p.E('builtins').textContent).not.toMatch(/add as rule/);
  p.input(p.E('tryQ'), 'is 4111 1111 1111 1111 a visa');
  p.E('tryBtn').click(); await p.settle(12);
  expect(p.E('tryOut').textContent).toBe('Refused. Casey is told: “the question carries a payment card number; a web lookup never sends one — ask without it”.');
  expect(p.E('tryOut').innerHTML).not.toContain('4111');
  p.E('save').click(); await p.settle(12);
  expect(p.puts()).toEqual([JSON.stringify([SSN, { builtin: 'luhn' }])]);
  // a label and the answer switch on the built-in card
  p.input(p.card(1).querySelector('[data-f="label"]'), 'a card');
  p.card(1).querySelector('[data-f="answer"]').click();
  p.E('save').click(); await p.settle(12);
  expect(p.puts()[1]).toBe(JSON.stringify([SSN, { builtin: 'luhn', label: 'a card', answer: false }]));
  p.input(p.E('tryQ'), 'is 4111111111111111 a visa');
  p.E('tryBtn').click(); await p.settle(12);
  expect(p.E('tryOut').textContent).toMatch(/the question carries a card;/);
  // the card's own Remove unchecks the box; the box unchecked removes the card
  p.card(1).querySelector('button[data-act="remove"]').click();
  expect([p.cards().length, p.builtinBox().checked]).toEqual([1, false]);
  p.toggle(p.builtinBox()); p.toggle(p.builtinBox());
  expect([p.cards().length, p.builtinBox().checked]).toEqual([1, false]);
  // full list: the box is disabled until a rule goes
  const full = await pane({ value: JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ pattern: `acct-${i}-\\d{4}`, label: 'an account number ' + i }))) });
  expect([full.builtinBox().checked, full.builtinBox().disabled, full.E('add').disabled]).toEqual([false, true, true]);
  expect(full.E('builtins').textContent).toMatch(/— the list is full/);
  full.card(19).querySelector('button[data-act="remove"]').click();
  expect(full.builtinBox().disabled).toBe(false);
  expect(full.E('builtins').textContent).toMatch(/— add as rule 20/);
});

test('S13 review r1: a list with EVERY rule paused is "every check off" — Save asks the confirm, the state line goes red, Try says nothing is checked; a saved COPY of the default list (through Config) can be made blank again from the page', async () => {
  const p = await pane({ value: JSON.stringify([SSN, ACCT]) });
  p.card(0).querySelector('[data-f="paused"]').click();
  expect(p.d.activeElement).toBe(p.card(0).querySelector('[data-f="paused"]'));   // the re-render gives the keyboard its switch back
  p.card(1).querySelector('[data-f="paused"]').click();
  p.input(p.E('tryQ'), 'what is 378-05-1120 up to');
  p.E('tryBtn').click(); await p.settle(12);
  expect(p.E('tryOut').textContent).toBe('Passes. This question would be sent to the web as typed (every rule is paused — nothing is checked).');
  p.E('save').click(); await p.settle(12);
  expect(p.puts()).toEqual([]);   // not yet: the confirm
  expect(p.E('confirm').hidden).toBe(false);
  expect(p.E('confirmText').textContent).toMatch(/^Save with every rule paused\? Nothing is checked then/);
  p.E('confirmNo').click();
  expect(p.puts()).toEqual([]);
  p.E('save').click(); await p.settle(12);
  p.E('confirmYes').click(); await p.settle(12);
  expect(p.puts()).toEqual([JSON.stringify([{ ...SSN, paused: true }, { ...ACCT, paused: true }])]);
  expect(p.E('status').textContent).toMatch(/^Saved 2 rules, ALL paused — every check is off\./);
  expect(p.E('state').className).toBe('state off');
  expect(p.E('state').textContent).toBe('EVERY CHECK IS OFF — all 2 saved rules are paused: a question with an SSN goes to the web.');
  // a frozen copy of the defaults saved as the firm's list
  const f = await pane({ value: JSON.stringify(wl.DEFAULT_RULES) });
  expect(f.E('state').textContent).toMatch(/^The firm's list — 4 rules, saved .* A saved copy of the default list — Save makes the setting blank again/);
  expect([f.E('save').disabled, f.E('revert').disabled, f.E('defaults').disabled]).toEqual([false, true, false]);   // dirty as it stands (Save writes blank); nothing to discard; Reset offered
  // r2: the frozen copy is "dirty" only for Save — Refresh and Turn off are not locked behind a Discard that is disabled
  f.E('refresh').click(); await f.settle(12);
  expect(f.calls.filter((c) => c.method === 'GET')).toHaveLength(2);
  f.E('off').click();
  expect(f.E('confirm').hidden).toBe(false);
  f.E('confirmNo').click();
  f.E('save').click(); await f.settle(12);
  expect(f.puts()).toEqual(['']);
  expect(f.E('state').textContent).toMatch(/Using the built-in default list/);
  expect([f.E('save').disabled, f.E('defaults').disabled]).toEqual([true, true]);
  // r2: an open confirm closes on any change to the rows — its Yes was asked about the list as it stood
  const g = await pane({ value: JSON.stringify([SSN, ACCT]) });
  g.card(0).querySelector('[data-f="paused"]').click(); g.card(1).querySelector('[data-f="paused"]').click();
  g.E('save').click(); await g.settle(12);
  expect(g.E('confirm').hidden).toBe(false);
  g.input(g.card(0).querySelector('[data-f="label"]'), 'edited');
  expect(g.E('confirm').hidden).toBe(true);
  g.E('confirmYes').click(); await g.settle(12);   // nothing pending: a stray click saves nothing
  expect(g.puts()).toEqual([]);
  g.E('off').click();
  expect(g.E('confirm').hidden).toBe(true);   // dirty: refused
  g.E('revert').click();
  g.E('off').click();
  expect(g.E('confirm').hidden).toBe(false);
  g.E('add').click();
  expect(g.E('confirm').hidden).toBe(true);
  g.E('revert').click(); g.E('off').click(); g.E('defaults').click();
  expect(g.E('confirm').hidden).toBe(true);
});

test('Try runs on the list AS EDITED: a refused question shows the words Casey is told (the label, never the number); a clean one passes; a sample answer comes back redacted; a red rule says fix first', async () => {
  const p = await pane({ value: JSON.stringify([SSN]) });
  p.input(p.E('tryQ'), 'what is 378-05-1120 up to');
  p.E('tryBtn').click(); await p.settle(12);
  expect(p.E('tryOut').textContent).toBe('Refused. Casey is told: “the question carries a Social Security number shape; a web lookup never sends one — ask without it”.');
  expect(p.E('tryOut').className).toBe('tryout refused');
  expect(p.E('tryOut').innerHTML).not.toContain('378-05');
  p.input(p.E('tryQ'), 'where does Jimmy Bob work');
  p.E('tryBtn').click(); await p.settle(12);
  expect(p.E('tryOut').textContent).toBe('Passes. This question would be sent to the web as typed.');
  expect(p.E('tryOut').className).toBe('tryout passes');
  // an unsaved rule counts: add one and the same question is refused by it
  p.E('add').click();
  p.input(p.card(1).querySelector('[data-f="pattern"]'), 'jimmy bob');
  p.input(p.card(1).querySelector('[data-f="label"]'), 'a protected name');
  p.E('tryBtn').click(); await p.settle(12);
  expect(p.E('tryOut').textContent).toMatch(/^Refused\. Casey is told: “the question carries a protected name;/);
  expect(p.puts()).toEqual([]);
  // a sample answer: cut where the SSN rule matched, the number never shown
  p.input(p.E('tryQ'), '');
  p.input(p.E('tryA'), 'On file: 378-05-1120. Call 313-555-0100.');
  p.E('tryBtn').click(); await p.settle(12);
  expect(p.E('tryOut').textContent).toContain('The answer after the rules (withheld: a Social Security number shape):On file: [withheld]. Call 313-555-0100.');
  expect(p.E('tryOut').innerHTML).not.toContain('378-05');
  // nothing typed
  p.input(p.E('tryA'), '');
  p.E('tryBtn').click(); await p.settle(4);
  expect(p.E('tryOut').textContent).toBe('Type a question (and, if you like, a sample answer) first.');
  // a red rule: fix first, and the card is marked
  p.input(p.card(1).querySelector('[data-f="pattern"]'), '(a+)+$|\\1');
  p.input(p.E('tryQ'), 'anything');
  p.E('tryBtn').click(); await p.settle(12);
  expect(p.E('tryOut').textContent).toMatch(/^Fix the rules first: rule 2: /);
  expect(p.card(1).classList.contains('bad')).toBe(true);
});

test('a caller without the write capability reads the list but every writer is off', async () => {
  const p = await pane({ value: JSON.stringify([SSN]), canEdit: false });
  expect(p.cards()).toHaveLength(1);
  expect([p.E('add').disabled, p.E('defaults').disabled, p.E('off').disabled, p.builtinBox().disabled]).toEqual([true, true, true, true]);
  p.input(p.card(0).querySelector('[data-f="label"]'), 'x');
  expect(p.E('save').disabled).toBe(true);
});
