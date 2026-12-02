/**
 * tests/esignPrefillLists.test.js
 *
 * List sources for `options` prefill rows (services/esignPrefillLists.js) and
 * {{setting.KEY}} in scalar expression resolvers — 2026-12-02.
 *
 * WHY: the post-filing fee agreement's first-payment dates were computed in
 * one sending form and nowhere else, and left the box EMPTY once the 14-day
 * window had passed (Dawn Sims, DZ8G0HYT: filed 11/16, sent 12/01). The list
 * is now declared on the template and resolved on the server for every sender.
 *
 *   1. normalizeListSpec      pure validation
 *   2. computeDates           the window rule, incl. the Dawn Sims case
 *   3. splitSettingValue      setting value → list
 *   4. resolveList / resolvePrefills against a fake db (real resolverService,
 *      real settingRefs — nothing under test is mocked)
 *   5. esignTemplateService   save-time acceptance + existence checks
 *
 *   npx jest tests/esignPrefillLists.test.js
 */

'use strict';

const { DateTime } = require('luxon');
const lists           = require('../services/esignPrefillLists');
const prefill         = require('../services/esignPrefillService');
const templateService = require('../services/esignTemplateService');

const day = (y, m, d) => DateTime.utc(y, m, d);
const norm = (o) => lists.normalizeListSpec(o, 'row');
const DATES = { source: 'dates', from: '{{cases.case_file_date}}', count: 14 };

/**
 * A db that answers the three reads these paths make: app_settings (by key),
 * the resolver's single-row SELECT (returns `row`), and everything else empty.
 */
function fakeDb({ settings = {}, row = null } = {}) {
  const calls = [];
  return {
    calls,
    query: async (sql, params) => {
      calls.push(sql);
      if (/FROM app_settings/i.test(sql)) {
        const keys = (params && params[0]) || [];
        return [Object.entries(settings)
          .filter(([k]) => keys.map((x) => String(x).toLowerCase()).includes(k.toLowerCase()))
          .map(([k, v]) => (v && typeof v === 'object'
            ? { key: k, value: v.value, is_secret: v.is_secret ? 1 : 0 }
            : { key: k, value: v, is_secret: 0 }))];
      }
      if (row && /case_file_date/.test(sql) && /SELECT/i.test(sql) && !/information_schema/.test(sql)) {
        return [[row]];
      }
      return [[]];
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
describe('normalizeListSpec', () => {
  test('null → null (a plain typed-at-send row)', () => {
    expect(norm(null)).toBeNull();
    expect(norm(undefined)).toBeNull();
  });

  test('dates: defaults filled in', () => {
    expect(norm(DATES)).toEqual({
      source: 'dates', from: '{{cases.case_file_date}}', count: 14, step: 'day',
      weekdays_only: false, if_past: 'today', format: 'MM/DD/YYYY',
    });
    expect(norm({ source: 'dates', count: 3 }).from).toBe('today');
  });

  test.each([
    ['unknown source',           { source: 'sql' }],
    ['from with a modifier',     { ...DATES, from: '{{cases.case_file_date|date:MM/DD/YYYY}}' }],
    ['from with two fields',     { ...DATES, from: '{{cases.a}} {{cases.b}}' }],
    ['from as bare text',        { ...DATES, from: 'case_file_date' }],
    ['count 0',                  { ...DATES, count: 0 }],
    ['count 50 (51 options)',    { ...DATES, count: 50 }],
    ['count 1.5',                { ...DATES, count: 1.5 }],
    ['bad step',                 { ...DATES, step: 'year' }],
    ['bad if_past',              { ...DATES, if_past: 'yesterday' }],
    ['format with no date token', { ...DATES, format: 'hello' }],
    ['weekdays_only on weeks',   { ...DATES, step: 'week', weekdays_only: true }],
    ['setting without a key',    { source: 'setting' }],
    ['setting with a bad key',   { source: 'setting', key: 'a b' }],
    ['static with no options',   { source: 'static', options: [] }],
    ['static with 51 options',   { source: 'static', options: Array.from({ length: 51 }, (_, i) => `o${i}`) }],
    ['static option too long',   { source: 'static', options: ['x'.repeat(101)] }],
    ['an array',                 []],
  ])('rejects %s', (_l, spec) => {
    expect(() => norm(spec)).toThrow(expect.objectContaining({ code: 'ESIGN_BAD_PREFILL_SCHEMA' }));
  });

  test('static: trimmed, blanks and duplicates dropped', () => {
    expect(norm({ source: 'static', options: [' A ', '', 'B', 'A'] }))
      .toEqual({ source: 'static', options: ['A', 'B'] });
  });

  test('setting: KEY and KEY.field accepted', () => {
    expect(norm({ source: 'setting', key: 'payment_methods' })).toEqual({ source: 'setting', key: 'payment_methods' });
    expect(norm({ source: 'setting', key: 'docs_reviewers.name' }).key).toBe('docs_reviewers.name');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('computeDates — the window rule', () => {
  const spec = norm(DATES);

  test('Dawn Sims: filed 11/16, sent 12/01 → window passed, next 14 days from today', () => {
    const out = lists.computeDates(spec, day(2026, 11, 16), day(2026, 12, 1));
    expect(out.options).toHaveLength(15);
    expect(out.options[0]).toBe('12/01/2026');
    expect(out.options[14]).toBe('12/15/2026');
    expect(out.hint).toContain('have passed');
    expect(out.hint).toContain('(11/16/2026)');
    expect(out.hint).toContain('from today instead');
  });

  test('if_past empty → [] and the hint says to enter them', () => {
    const out = lists.computeDates(norm({ ...DATES, if_past: 'empty' }), day(2026, 11, 16), day(2026, 12, 1));
    expect(out.options).toEqual([]);
    expect(out.hint).toContain('enter the allowed dates');
  });

  test('window still open → today through from + 14, nothing before today', () => {
    const out = lists.computeDates(spec, day(2026, 11, 25), day(2026, 12, 1));
    expect(out.options[0]).toBe('12/01/2026');
    expect(out.options.at(-1)).toBe('12/09/2026');
    expect(out.options).toHaveLength(9);
    expect(out.hint).toContain('Through 12/09/2026');
  });

  test('last day of the window still counts (inclusive edge)', () => {
    expect(lists.computeDates(spec, day(2026, 11, 17), day(2026, 12, 1)).options).toEqual(['12/01/2026']);
  });

  test('no date on record → today window, and the hint names the field', () => {
    const out = lists.computeDates(spec, null, day(2026, 12, 1));
    expect(out.options).toHaveLength(15);
    expect(out.hint).toContain('No date on record for cases.case_file_date');
  });

  test('from today: count is inclusive of today', () => {
    const out = lists.computeDates(norm({ source: 'dates', count: 2 }), null, day(2026, 12, 30));
    expect(out.options).toEqual(['12/30/2026', '12/31/2026', '01/01/2027']);
  });

  test('weekdays_only drops Saturday and Sunday', () => {
    // 2026-12-04 is a Friday.
    const out = lists.computeDates(norm({ source: 'dates', count: 4, weekdays_only: true, format: 'ddd MM/DD' }),
      null, day(2026, 12, 4));
    expect(out.options).toEqual(['Fri 12/04', 'Mon 12/07', 'Tues 12/08']);
  });

  test('step week / month, and formats in the |date: token language', () => {
    expect(lists.computeDates(norm({ source: 'dates', count: 2, step: 'week', format: 'ddd, MMM D, YYYY' }),
      null, day(2026, 12, 2)).options)
      .toEqual(['Wed, Dec 2, 2026', 'Wed, Dec 9, 2026', 'Wed, Dec 16, 2026']);
    expect(lists.computeDates(norm({ source: 'dates', count: 2, step: 'month', format: 'MMMM YYYY' }),
      null, day(2026, 12, 2)).options)
      .toEqual(['December 2026', 'January 2027', 'February 2027']);
  });

  test('a format coarser than the step collapses duplicates (dropdowns reject them)', () => {
    const out = lists.computeDates(norm({ source: 'dates', count: 40, format: 'MMMM YYYY' }), null, day(2026, 12, 20));
    expect(out.options).toEqual(['December 2026', 'January 2027']);
  });

  test('no skipped or repeated day across a DST change', () => {
    const out = lists.computeDates(norm({ source: 'dates', count: 14 }), null, day(2026, 10, 25));
    expect(out.options[14]).toBe('11/08/2026');
    expect(new Set(out.options).size).toBe(15);
  });
});

describe('firmToday — the FIRM\'s calendar date, not the server\'s', () => {
  test('03:30 UTC on Dec 2 is still Dec 1 in Detroit', () => {
    expect(lists.firmToday(new Date('2026-12-02T03:30:00Z')).toFormat('yyyy-MM-dd')).toBe('2026-12-01');
  });
  test('05:30 UTC on Dec 2 is Dec 2 in Detroit', () => {
    expect(lists.firmToday(new Date('2026-12-02T05:30:00Z')).toFormat('yyyy-MM-dd')).toBe('2026-12-02');
  });
});

describe('parseDateText — the calendar date of a DATE column, whatever TZ the process runs in', () => {
  const ymd = (t) => { const d = lists.parseDateText(t); return d && d.toFormat('yyyy-MM-dd'); };
  test.each([
    ['Mon Nov 16 2026 00:00:00 GMT+0000 (Coordinated Universal Time)'],
    ['Sun Nov 15 2026 19:00:00 GMT-0500 (Eastern Standard Time)'],   // same instant, printed in Detroit
    ['Mon Nov 16 2026 02:00:00 GMT+0200 (Israel Standard Time)'],
    ['2026-11-16'], ['2026-11-16 00:00:00'], ['2026-11-16T00:00:00.000Z'], ['11/16/2026'],
  ])('%s → 2026-11-16', (t) => { expect(ymd(t)).toBe('2026-11-16'); });
  test.each([[''], ['soon'], [null], ['13/45/2026']])('%s → null', (t) => { expect(lists.parseDateText(t)).toBeNull(); });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('splitSettingValue', () => {
  test.each([
    ['a JSON array',      '["Cash App","Zelle","Debit Card"]', ['Cash App', 'Zelle', 'Debit Card']],
    ['one per line',      'Weekly - $97\nMonthly - $388\n',     ['Weekly - $97', 'Monthly - $388']],
    ['lines keep commas', '$2,490 now\n$500 down',              ['$2,490 now', '$500 down']],
    ['single line, commas', 'Cash App, Zelle,Debit Card',       ['Cash App', 'Zelle', 'Debit Card']],
    ['duplicates/blanks', 'a,,b, a',                            ['a', 'b']],
    ['broken JSON falls back to text', '[a, b',                 ['[a', 'b']],
    ['JSON objects are skipped', '[{"x":1},"ok",3]',            ['ok', '3']],
    ['empty',             '   ',                                []],
  ])('%s', (_l, value, out) => {
    expect(lists.splitSettingValue(value)).toEqual(out);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('resolveList / resolvePrefills (fake db; real resolver + settingRefs)', () => {
  const NOW = new Date('2026-12-01T23:07:00Z');   // 18:07 Detroit, Dec 1 — Dawn's send
  const tpl = (list, extra = {}) => ({
    prefill_schema: [{ key: 'first_payment_dates', label: 'First payment date', type: 'options',
                       resolver: null, default: null, required: true, list, ...extra }],
  });

  test('dates from a case column: the window passed → today\'s window + hint', async () => {
    const db = fakeDb({ row: { cases__case_file_date: new Date('2026-11-16T00:00:00Z') } });
    const out = await prefill.resolvePrefills(db, tpl(DATES),
      { linkableType: 'case', linkableId: 'DZ8G0HYT' }, { now: NOW });
    expect(out.values.first_payment_dates[0]).toBe('12/01/2026');
    expect(out.values.first_payment_dates).toHaveLength(15);
    expect(out.hints.first_payment_dates).toContain('have passed');
    expect(out.missing).toEqual([]);
  });

  test('dates from a case column: window open → ends on from + 14', async () => {
    const db = fakeDb({ row: { cases__case_file_date: new Date('2026-11-25T00:00:00Z') } });
    const out = await prefill.resolvePrefills(db, tpl(DATES),
      { linkableType: 'case', linkableId: 'X' }, { now: NOW });
    expect(out.values.first_payment_dates.at(-1)).toBe('12/09/2026');
    expect(out.hints.first_payment_dates).toContain('Through 12/09/2026');
  });

  test('no linkable (authoring preview) → from has no record → if_past rule', async () => {
    const out = await prefill.resolvePrefills(fakeDb(), tpl(DATES), null, { now: NOW });
    expect(out.values.first_payment_dates).toHaveLength(15);
    expect(out.hints.first_payment_dates).toContain('No date on record');
  });

  test('empty list on a required row is reported missing', async () => {
    const out = await prefill.resolvePrefills(fakeDb(), tpl({ ...DATES, if_past: 'empty' }), null, { now: NOW });
    expect(out.values.first_payment_dates).toEqual([]);
    expect(out.missing).toEqual(['first_payment_dates']);
  });

  test('setting list', async () => {
    const db = fakeDb({ settings: { payment_methods: 'Cash App, Zelle, Debit Card' } });
    const out = await prefill.resolvePrefills(db, tpl({ source: 'setting', key: 'payment_methods' }), null);
    expect(out.values.first_payment_dates).toEqual(['Cash App', 'Zelle', 'Debit Card']);
    expect(out.hints.first_payment_dates).toBe('From the setting "payment_methods".');
  });

  test('a missing or SECRET setting resolves to [] with the reason — never the value', async () => {
    const db = fakeDb({ settings: { api_token: { value: 'hunter2,hunter3', is_secret: true } } });
    const secret = await lists.resolveList(db, { source: 'setting', key: 'api_token' });
    expect(secret.options).toEqual([]);
    expect(secret.hint).toMatch(/secret/);
    expect(secret.hint).not.toMatch(/hunter/);
    const gone = await lists.resolveList(db, { source: 'setting', key: 'nope' });
    expect(gone.options).toEqual([]);
    expect(gone.hint).toMatch(/no setting named "nope"/);
  });

  test('static list', async () => {
    const out = await prefill.resolvePrefills(fakeDb(), tpl({ source: 'static', options: ['Weekly', 'Monthly'] }), null);
    expect(out.values.first_payment_dates).toEqual(['Weekly', 'Monthly']);
  });

  test('a row WITHOUT list is untouched: [] and missing, no hint', async () => {
    const out = await prefill.resolvePrefills(fakeDb(), tpl(undefined), null);
    expect(out.values.first_payment_dates).toEqual([]);
    expect(out.hints).toEqual({});
  });

  test('a caller-supplied bad spec (resolve-prefills takes unsaved schemas) is refused', async () => {
    await expect(prefill.resolvePrefills(fakeDb(), tpl({ source: 'dates', count: 500 }), null))
      .rejects.toMatchObject({ code: 'ESIGN_BAD_PREFILL_SCHEMA' });
  });

  test('the caller\'s list still wins over the generated one (resolveTemplateValues)', async () => {
    const { resolveTemplateValues } = require('../services/templateRenderService');
    const r = await resolveTemplateValues(fakeDb(), tpl({ source: 'static', options: ['A', 'B'] }),
      { values: { first_payment_dates: '12/16/2026\n' } });
    expect(r.merged.first_payment_dates).toEqual(['12/16/2026']);
    const r2 = await resolveTemplateValues(fakeDb(), tpl({ source: 'static', options: ['A', 'B'] }), {});
    expect(r2.merged.first_payment_dates).toEqual(['A', 'B']);   // e.g. Casey sending with no values
    expect(r2.missingRequired).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('{{setting.KEY}} in scalar expression resolvers', () => {
  test('validateExpressionResolver accepts setting refs and reports them', () => {
    expect(prefill.validateExpressionResolver('{{setting.fee_ch7}}'))
      .toEqual([{ table: 'setting', column: 'fee_ch7' }]);
    expect(() => prefill.validateExpressionResolver('{{setting.bad key}}')).toThrow();
  });

  test('resolves through the real resolver: value, fallback inside |default:, and empty', async () => {
    const db = fakeDb({ settings: { fee_ch7: '1990' } });
    const schema = (resolver) => ({ prefill_schema: [
      { key: 'fee', label: 'Fee', type: 'money', resolver, default: null, required: false }] });
    const link = { linkableType: 'case', linkableId: 'X' };
    expect((await prefill.resolvePrefills(db, schema('{{setting.fee_ch7}}'), link)).values.fee).toBe('$1,990.00');
    expect((await prefill.resolvePrefills(db, schema('{{setting.nope}}'), link)).values.fee).toBe('');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('esignTemplateService — save-time', () => {
  const { RESOLVER_NAMES } = prefill;
  const input = (schemaRow) => ({
    name: 'List test', kind: 'contract', body: '', templateType: 'pdf', staticBody: true,
    placementJson: { coord_space: 'pdf_user_space', fields: [
      { page: 1, x: 10, y: 10, w: 80, h: 20, type: 'signature', signer: 1 },
      { page: 1, x: 10, y: 40, w: 80, h: 14, type: 'dropdown', signer: 1, label: 'Pick', options_key: 'opts' },
    ] },
    prefillSchema: [{ key: 'opts', label: 'Options', type: 'options', resolver: null, default: null, required: true, ...schemaRow }],
  });
  const validate = (row) => templateService.validateTemplateInput(input(row), RESOLVER_NAMES).clean;

  test('a list spec is accepted, normalized and KEPT on the saved row', () => {
    const v = validate({ list: { source: 'dates', from: '{{cases.case_file_date}}', count: 14 } });
    expect(v.prefillSchema[0].list).toEqual({
      source: 'dates', from: '{{cases.case_file_date}}', count: 14, step: 'day',
      weekdays_only: false, if_past: 'today', format: 'MM/DD/YYYY',
    });
  });

  test('a row without list has NO list key (pre-existing rows round-trip unchanged)', () => {
    expect(Object.keys(validate({}).prefillSchema[0]).sort())
      .toEqual(['default', 'key', 'label', 'required', 'resolver', 'type']);
  });

  test('list on a non-options row is refused, pointing at {{setting.KEY}}', () => {
    expect(() => templateService.validateTemplateInput({
      ...input({}),
      placementJson: { coord_space: 'pdf_user_space', fields: [
        { page: 1, x: 10, y: 10, w: 80, h: 20, type: 'signature', signer: 1 },
        { page: 1, x: 10, y: 40, w: 80, h: 14, type: 'text', key: 'opts' }] },
      prefillSchema: [{ key: 'opts', label: 'X', type: 'text', resolver: null, default: null, required: false,
                        list: { source: 'static', options: ['a'] } }],
    }, RESOLVER_NAMES)).toThrow(/list sources feed options rows only/);
  });

  test('from-column policy is the expression resolvers\' (blocked table refused)', () => {
    expect(() => validate({ list: { source: 'dates', from: '{{app_settings.value}}', count: 3 } }))
      .toThrow(expect.objectContaining({ code: 'ESIGN_BAD_RESOLVER' }));
  });

  test('options rows still take no resolver and no default', () => {
    expect(() => validate({ resolver: '{{cases.case_number}}' })).toThrow();
    expect(() => validate({ default: 'x' })).toThrow();
  });

  describe('assertPrefillRefsExist', () => {
    const row = (over) => ({ key: 'k', label: 'K', type: 'options', resolver: null, default: null, required: false, ...over });

    test('list.from column is existence-checked', async () => {
      const db = { query: jest.fn(async () => [[]]) };
      await expect(templateService.assertPrefillRefsExist(db, [
        row({ list: { source: 'dates', from: '{{cases.case_filed_dt}}', count: 3 } }),
      ])).rejects.toMatchObject({ code: 'ESIGN_BAD_RESOLVER', message: expect.stringContaining('cases.case_filed_dt') });
    });

    test('a list setting that does not exist stops the save', async () => {
      await expect(templateService.assertPrefillRefsExist(fakeDb(), [
        row({ list: { source: 'setting', key: 'payment_methodz' } }),
      ])).rejects.toMatchObject({ code: 'ESIGN_BAD_RESOLVER', message: expect.stringContaining('payment_methodz') });
    });

    test('a SECRET setting stops the save — as a list and as {{setting.…}}', async () => {
      const db = fakeDb({ settings: { tok: { value: 'x', is_secret: true } } });
      await expect(templateService.assertPrefillRefsExist(db, [row({ list: { source: 'setting', key: 'tok' } })]))
        .rejects.toMatchObject({ message: expect.stringContaining('secret') });
      await expect(templateService.assertPrefillRefsExist(db, [row({ type: 'text', resolver: '{{setting.tok}}' })]))
        .rejects.toMatchObject({ message: expect.stringContaining('secret') });
    });

    test('existing settings pass, and a setting ref is not looked up as a column', async () => {
      const db = fakeDb({ settings: { fee_ch7: '1990', payment_methods: 'a,b' } });
      await templateService.assertPrefillRefsExist(db, [
        row({ list: { source: 'setting', key: 'payment_methods' } }),
        row({ key: 'f', type: 'money', resolver: '{{setting.fee_ch7}}' }),
      ]);
      expect(db.calls.some((sql) => /information_schema/.test(sql))).toBe(false);
    });
  });
});
