/**
 * tests/hookTransforms.additions.test.js — the four transforms AUTO_UI T3 added
 * to services/hookTransforms.js (2026-11-30): add, in, lines, lookup — and the
 * four live code steps they let a `transform` step replace, run through the
 * REAL `transform` function over the REAL mapper with the step's own inputs.
 *
 *   npx jest tests/hookTransforms.additions.test.js
 */
'use strict';

const { transforms, applyChain, listTransforms, parseTransformDescriptor } = require('../services/hookTransforms');
const internalFunctions = require('../lib/internal_functions');
const run = (params) => internalFunctions.transform(params, null);

describe('add', () => {
  test('numeric on both sides adds; anything else passes through untouched', () => {
    expect(transforms.add(2, '3')).toBe(5);
    expect(transforms.add('2', '3')).toBe(5);
    expect(transforms.add(0, '1')).toBe(1);
    expect(transforms.add(-1.5, '0.5')).toBe(-1);
    expect(transforms.add('', '1')).toBe('');
    expect(transforms.add(null, '1')).toBeNull();
    expect(transforms.add('x', '1')).toBe('x');
    expect(transforms.add(2, 'y')).toBe(2);
    expect(transforms.add(' ', '1')).toBe(' ');        // blanks, booleans, arrays are not numbers here
    expect(transforms.add(true, '1')).toBe(true);
    expect(transforms.add([5], '1')).toEqual([5]);
    expect(transforms.add(2, '')).toBe(2);
    // the counter chain: an unset or non-numeric variable counts from 0 (number:0)
    expect(applyChain('', ['number:0', 'add:1'])).toBe(1);
    expect(applyChain('2', ['number:0', 'add:1'])).toBe(3);
    expect(applyChain('garbage', ['number:0', 'add:1'])).toBe(1);
    expect(applyChain(null, ['number:0', 'add:1'])).toBe(1);
  });
});

describe('number[:FALLBACK]', () => {
  test('without an arg: exactly the old behaviour; with one: the fallback for anything non-numeric', () => {
    expect(transforms.number('42')).toBe(42);
    expect(transforms.number('x')).toBe('x');
    expect(transforms.number('')).toBe(0);          // Number('') is 0 — unchanged from before
    expect(transforms.number(null)).toBe(0);        // Number(null) is 0 — unchanged
    expect(transforms.number('x', '0')).toBe(0);
    expect(transforms.number('', '0')).toBe(0);
    expect(transforms.number('  ', '5')).toBe(5);
    expect(transforms.number('7', '0')).toBe(7);
    expect(transforms.number('x', 'y')).toBe('x');  // a non-numeric fallback: pass through
    // with a fallback, null / undefined / booleans / arrays take it too (review r1: Number(null) is 0, which only looked right for a fallback of 0)
    expect(transforms.number(null, '5')).toBe(5);
    expect(transforms.number(undefined, '5')).toBe(5);
    expect(transforms.number(true, '5')).toBe(5);
    expect(transforms.number([], '5')).toBe(5);
    expect(transforms.number(3, '5')).toBe(3);
    expect(transforms.number(' 8 ', '5')).toBe(8);
    // an EMPTY arg ("number:") is no arg — the old behaviour
    expect(applyChain('x', ['number:'])).toBe('x');
    expect(applyChain('', ['number:'])).toBe(0);
  });
});

describe('applyTransform resolves OWN transform names only', () => {
  test('"constructor" and "toString" are unknown transforms, not Object.prototype members that run', () => {
    expect(() => applyChain('x', ['constructor'])).toThrow(/Unknown transform: "constructor"/);
    expect(() => applyChain('x', ['toString'])).toThrow(/Unknown transform: "toString"/);
    expect(() => applyChain('x', ['hasOwnProperty'])).toThrow(/Unknown transform/);
    expect(applyChain(' a ', ['trim'])).toBe('a');
  });
});

describe('in', () => {
  test('the value when it is one of the list (string compare), else empty — then `required` makes a validator', () => {
    expect(transforms.in('Set 341', 'Set 341', 'Update 341')).toBe('Set 341');
    expect(transforms.in('set 341', 'Set 341')).toBe('');
    expect(transforms.in(5, '5', '7')).toBe(5);
    expect(transforms.in(null, '')).toBeNull();          // '' is in the list, so null (read as '') is kept as null
    expect(transforms.in('nope', 'a', 'b')).toBe('');
    expect(() => applyChain('Bogus', ['in:Set 341:Update 341', 'required'])).toThrow(/Required field is missing/);
    expect(applyChain('Update 341', ['in:Set 341:Update 341', 'required'])).toBe('Update 341');
    // args keep their spaces; an escaped colon survives the parser
    expect(parseTransformDescriptor('in:Set filing fee due (initial):a\\:b').args).toEqual(['Set filing fee due (initial)', 'a:b']);
  });
});

describe('lines', () => {
  test('a string becomes its non-empty trimmed lines; an array passes through; anything else is []', () => {
    expect(transforms.lines('Pay stubs\n  Tax return  \n\n\nID\r\n')).toEqual(['Pay stubs', 'Tax return', 'ID']);
    expect(transforms.lines('')).toEqual([]);
    expect(transforms.lines(['a', 'b'])).toEqual(['a', 'b']);
    expect(transforms.lines(null)).toEqual([]);
    expect(transforms.lines(42)).toEqual([]);
    expect(applyChain('a\nb\nc', ['lines', 'length'])).toBe(3);
    expect(applyChain('', ['lines', 'length'])).toBe(0);
  });
});

describe('lookup', () => {
  test('the value whose key matches, split at the FIRST =, else empty; default: chains after it', () => {
    expect(applyChain('5', ['lookup:5=Chapter 13:7=Chapter 7'])).toBe('Chapter 13');
    expect(applyChain(7, ['lookup:5=Chapter 13:7=Chapter 7'])).toBe('Chapter 7');
    expect(applyChain('9', ['lookup:5=Chapter 13:7=Chapter 7'])).toBe('');
    expect(applyChain('9', ['lookup:5=13:7=7', 'default:none'])).toBe('none');
    expect(applyChain('k', ['lookup:k=a=b'])).toBe('a=b');          // a value may hold '='
    expect(applyChain('a:b', ['lookup:a\\:b=yes'])).toBe('yes');    // an escaped colon in a key
    expect(transforms.lookup(null, '=empty-key')).toBe('empty-key');
    expect(transforms.lookup('x', 'malformed-no-equals')).toBe('');
  });
});

describe('listed for the editor', () => {
  test('the four names', () => {
    for (const n of ['add', 'in', 'lines', 'lookup']) expect(listTransforms()).toContain(n);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The four live code steps, as the transform steps that replace them. Each
// case is the step's real input shape and the code's own result, so the
// replacement is proven equivalent here before the migration snippet proves
// it again against production through test-step. THE CODE, verbatim from the
// published versions (readonly SQL, 2026-11-30), so the expectations below
// can be checked against it:
//
//  wf 27 s9 (input: "{{ss_rounds}}"):
//   var n = Number(input); if (!isFinite(n)) n = 0;
//   ({ set_vars: { ss_rounds: n + 1 } });
//
//  wf 38 s1 (input: { matter: "{{body.Clio Matter}}", command: "{{body.Command}}" }; set_vars: { matter_id: "{{this.matter}}" }):
//   (() => { const VALID = ['Set 341','Update 341','Set 341 Chapter 13','Set filing fee due (initial)','Set Show Cause Date','Set Fees Paid','Set DEC']; const cmd = input.command; const matter = String(input.matter == null ? '' : input.matter).trim(); if (VALID.indexOf(cmd) === -1) throw new Error('clio-command: unknown Command ' + JSON.stringify(cmd)); if (!matter || !/^[0-9]+$/.test(matter)) throw new Error('clio-command: missing/invalid Clio Matter for ' + cmd + ' (got ' + JSON.stringify(input.matter) + ')'); return { ok: true, matter: matter, command: cmd }; })()
//
//  wf 39 s2 (input: { raw: "{{docs_missing_raw}}" }; set_vars: docList / docCount from this):
//   const raw = String(input.raw == null ? '' : input.raw); const list = raw.split('\n').map(s => s.trim()).filter(Boolean); ({ docList: list, docCount: list.length });
//
//  wf 42 s2 (input: { template_id: "{{template_id}}" }; set_vars: ok / chapter / subtype from this):
//   var m = {'5':['Chapter 13','13'],'7':['Chapter 7','7']}; var k = String(input.template_id == null ? '' : input.template_id).trim(); var h = m[k]; var out = h ? {ok:'1', subtype:h[0], chapter:h[1]} : {ok:'', subtype:'', chapter:''}; out;
describe('the code steps these replace', () => {
  test('wf 27 s9 — rounds++ : ss_rounds + 1, an unset counter counts from 0', async () => {
    const rules = [{ to: 'ss_rounds', from: 'n', transforms: ['number:0', 'add:1'] }];
    expect((await run({ input: { n: '' }, rules })).set_vars).toEqual({ ss_rounds: 1 });
    expect((await run({ input: { n: '2' }, rules })).set_vars).toEqual({ ss_rounds: 3 });
    expect((await run({ input: { n: 2 }, rules })).set_vars).toEqual({ ss_rounds: 3 });
    expect((await run({ input: { n: 'garbage' }, rules })).set_vars).toEqual({ ss_rounds: 1 });   // Number('garbage') → NaN → the code's 0, + 1
    expect((await run({ input: { n: '2.5' }, rules })).set_vars).toEqual({ ss_rounds: 3.5 });     // Number, not parseInt: 2.5 + 1
    expect((await run({ input: { n: '3abc' }, rules })).set_vars).toEqual({ ss_rounds: 1 });      // Number('3abc') is NaN → 0 + 1
  });

  test('wf 38 s1 — Clio command validator: matter_id from a digits-only matter, the step FAILS on an unknown command or a bad matter', async () => {
    const VALID = 'in:Set 341:Update 341:Set 341 Chapter 13:Set filing fee due (initial):Set Show Cause Date:Set Fees Paid:Set DEC';
    const rules = [
      { to: 'command',   from: 'command', transforms: [VALID, 'required'] },
      { to: 'matter_id', from: 'matter',  transforms: ['trim', 'regex:^([0-9]+)$', 'required'] },
    ];
    const ok = await run({ input: { command: 'Set 341', matter: ' 12345 ' }, rules });
    expect(ok.set_vars).toEqual({ command: 'Set 341', matter_id: '12345' });
    await expect(run({ input: { command: 'Set 342', matter: '12345' }, rules })).rejects.toThrow(/→ command.*Required field is missing/);
    await expect(run({ input: { command: ' Set 341', matter: '12345' }, rules })).rejects.toThrow(/→ command/);   // the code's indexOf: no trim, no case folding
    await expect(run({ input: { command: 'set 341', matter: '12345' }, rules })).rejects.toThrow(/→ command/);
    await expect(run({ input: { command: 'Set 341', matter: '12a' }, rules })).rejects.toThrow(/→ matter_id.*Required field is missing/);
    await expect(run({ input: { command: 'Set 341', matter: '' }, rules })).rejects.toThrow(/→ matter_id/);
  });

  test('wf 39 s2 — docs_missing (a newline-separated TEXT column) → docList + docCount', async () => {
    const rules = [
      { to: 'docList',  from: 'raw', transforms: ['lines'] },
      { to: 'docCount', from: 'raw', transforms: ['lines', 'length'] },
    ];
    expect((await run({ input: { raw: 'Pay stubs\n Tax return \n\nID' }, rules })).set_vars).toEqual({ docList: ['Pay stubs', 'Tax return', 'ID'], docCount: 3 });
    expect((await run({ input: { raw: '' }, rules })).set_vars).toEqual({ docList: [], docCount: 0 });
    expect((await run({ input: { raw: null }, rules })).set_vars).toEqual({ docList: [], docCount: 0 });
  });

  test('wf 42 s2 — template id → ok / subtype / chapter, exactly the code\'s strings (ok is "1" or "")', async () => {
    const rules = [
      { to: 'ok',      from: 'template_id', transforms: ['trim', 'lookup:5=1:7=1'] },
      { to: 'subtype', from: 'template_id', transforms: ['trim', 'lookup:5=Chapter 13:7=Chapter 7'] },
      { to: 'chapter', from: 'template_id', transforms: ['trim', 'lookup:5=13:7=7'] },
    ];
    expect((await run({ input: { template_id: '5' }, rules })).set_vars).toEqual({ ok: '1', subtype: 'Chapter 13', chapter: '13' });
    expect((await run({ input: { template_id: 7 }, rules })).set_vars).toEqual({ ok: '1', subtype: 'Chapter 7', chapter: '7' });
    expect((await run({ input: { template_id: '9' }, rules })).set_vars).toEqual({ ok: '', subtype: '', chapter: '' });
    expect((await run({ input: { template_id: '' }, rules })).set_vars).toEqual({ ok: '', subtype: '', chapter: '' });
  });
});
