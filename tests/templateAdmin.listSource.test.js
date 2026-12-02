/**
 * tests/templateAdmin.listSource.test.js
 *
 * The list-source config under an options row in public/esign/templateAdmin
 * .html (2026-12-02): what the author sets is exactly what is saved, a row
 * that never touches it serializes as it always did, and removing a row takes
 * its companion row with it.
 *
 * The page's schema-table functions are EXTRACTED from the shipped file and
 * run in jsdom (the real code, really executed); the rest of the page — pdf.js,
 * the placement editor, the API — is stubbed out.
 *
 *   npx jest tests/templateAdmin.listSource.test.js
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const vm   = require('vm');
const { JSDOM } = require('jsdom');

const SRC = fs.readFileSync(path.join(__dirname, '../public/esign/templateAdmin.html'), 'utf8');
const lists = require('../services/esignPrefillLists');

function sandbox() {
  const start = SRC.indexOf('function addSchemaRow(entry)');
  const end   = SRC.indexOf('/** Inline mirrors');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);

  const dom = new JSDOM('<!DOCTYPE html><body><table><tbody id="ta-schema-rows"></tbody></table></body>');
  const ctx = vm.createContext({
    window: dom.window, document: dom.window.document, Array, Number, String, console,
  });
  vm.runInContext(`
    var meta = { resolvers: ['case.docket'], types: ['text','number','date','money','options'],
                 date_steps: ['day','week','month'] };
    function E(id) { return document.getElementById(id); }
    function esignEsc(s) { return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
    var calls = { scan: 0, validate: 0, dirty: 0 };
    function scanBody() { calls.scan++; }
    function validateSchemaInline() { calls.validate++; }
    function isDirty() { return true; }
    function setDirty() { calls.dirty++; }
  `, ctx);
  vm.runInContext(SRC.slice(start, end), ctx);
  const run = (code) => vm.runInContext(code, ctx);
  const doc = dom.window.document;
  const fire = (el, type) => el.dispatchEvent(new dom.window.Event(type, { bubbles: true }));
  return { run, doc, fire, add: (e) => run(`addSchemaRow(${JSON.stringify(e)})`),
           gather: () => JSON.parse(run('JSON.stringify(gatherSchemaRows())')) };
}

const ROW = { key: 'first_payment_dates', label: 'First Payment Date', type: 'options',
              resolver: null, default: null, required: true };

describe('templateAdmin — list source on options rows', () => {
  test.each([
    ['dates from a field', { source: 'dates', from: '{{cases.case_file_date}}', count: 14, step: 'day',
                             weekdays_only: false, if_past: 'today', format: 'MM/DD/YYYY' }],
    ['dates from today',   { source: 'dates', from: 'today', count: 6, step: 'month',
                             weekdays_only: false, if_past: 'today', format: 'MMMM YYYY' }],
    ['weekdays, leave empty', { source: 'dates', from: '{{cases.case_open_date}}', count: 10, step: 'day',
                             weekdays_only: true, if_past: 'empty', format: 'ddd, MMM D, YYYY' }],
    ['setting',            { source: 'setting', key: 'payment_methods' }],
    ['static',             { source: 'static', options: ['Weekly - $97 (24 payments)', 'Monthly - $388 (6 payments)'] }],
  ])('round-trip: %s loads into the editor and gathers back identical — and is a spec the server accepts', (_l, list) => {
    const s = sandbox();
    s.add({ ...ROW, list });
    expect(s.gather()).toEqual([{ ...ROW, list }]);
    expect(lists.normalizeListSpec(list)).toEqual(list);
  });

  test('an options row left on "typed when sending" has NO list key (serializes as before)', () => {
    const s = sandbox();
    s.add(ROW);
    expect(s.gather()).toEqual([ROW]);
    expect(Object.keys(s.gather()[0])).not.toContain('list');
  });

  test('the config shows only on options rows, and only the chosen source\'s inputs', () => {
    const s = sandbox();
    s.add({ ...ROW, type: 'text', required: false });
    const cfg = s.doc.querySelector('.ta-list-cfg');
    expect(cfg.style.display).toBe('none');

    const type = s.doc.querySelector('.ta-s-type');
    type.value = 'options'; s.fire(type, 'change');
    expect(cfg.style.display).toBe('block');
    expect(cfg.querySelector('.ta-l-dates').style.display).toBe('none');

    const src = cfg.querySelector('.ta-l-source');
    src.value = 'dates'; s.fire(src, 'change');
    expect(cfg.querySelector('.ta-l-dates').style.display).toBe('');
    expect(cfg.querySelector('.ta-l-setting').style.display).toBe('none');
    // from "today": no field input, no if-passed choice (today never passes)
    expect(cfg.querySelector('.ta-l-from').style.display).toBe('none');
    expect(cfg.querySelector('.ta-l-ifpast-wrap').style.display).toBe('none');
    expect(s.gather()[0].list).toEqual({ source: 'dates', from: 'today', count: 14, step: 'day',
      weekdays_only: false, if_past: 'today', format: 'MM/DD/YYYY' });

    // switching the row back to text drops the list from what is saved
    type.value = 'text'; s.fire(type, 'change');
    expect(Object.keys(s.gather()[0])).not.toContain('list');
  });

  test('weekdays-only is offered for day steps only, and never saved for others', () => {
    const s = sandbox();
    s.add({ ...ROW, list: { source: 'dates', from: 'today', count: 5, step: 'day', weekdays_only: true,
                            if_past: 'today', format: 'MM/DD/YYYY' } });
    const cfg = s.doc.querySelector('.ta-list-cfg');
    const step = cfg.querySelector('.ta-l-step');
    step.value = 'week'; s.fire(step, 'change');
    expect(cfg.querySelector('.ta-l-weekdays-wrap').style.display).toBe('none');
    expect(s.gather()[0].list.weekdays_only).toBe(false);
  });

  test('editing the config re-validates the row (the companion row is wired too)', () => {
    const s = sandbox();
    s.add({ ...ROW, list: { source: 'setting', key: 'a' } });
    const before = s.run('calls.validate');
    const key = s.doc.querySelector('.ta-l-key');
    key.value = 'payment_methods'; s.fire(key, 'input');
    expect(s.run('calls.validate')).toBe(before + 1);
    expect(s.gather()[0].list.key).toBe('payment_methods');
  });

  test('removing a row removes its companion row as well', () => {
    const s = sandbox();
    s.add({ ...ROW, key: 'a' }); s.add({ ...ROW, key: 'b' });
    expect(s.doc.querySelectorAll('#ta-schema-rows tr')).toHaveLength(4);
    s.run(`taRemoveSchemaRow(document.querySelector('.ta-schema-row'))`);
    expect(s.doc.querySelectorAll('#ta-schema-rows tr')).toHaveLength(2);
    expect(s.doc.querySelectorAll('.ta-row-err')).toHaveLength(1);
    expect(s.gather().map((r) => r.key)).toEqual(['b']);
  });

  test('option text with markup is escaped into the textarea, not injected', () => {
    const s = sandbox();
    s.add({ ...ROW, list: { source: 'static', options: ['</textarea><img src=x onerror=1>', 'B & C'] } });
    expect(s.doc.querySelector('img')).toBeNull();
    expect(s.gather()[0].list.options).toEqual(['</textarea><img src=x onerror=1>', 'B & C']);
  });
});
