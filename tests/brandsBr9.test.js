/**
 * Brands BR9 — a brand's own marketing footer, in memory.
 *
 *   F  brandService.cleanField('marketing_footer'): what is stored for each choice
 *      (the firm's = no key, none, the brand's own text) and what is refused.
 *   V  brandService.marketingValues: the firm's six values with the brand's name,
 *      phone, address and footer choices laid over them; no brand = the firm's.
 *   B  lib/complianceFooter.buildComplianceFooter({ omit }): a line is left out
 *      only when named; the sender, the address and the links never; without
 *      omit the footer is byte-for-byte what it was.
 *
 * The send itself (snapshot, preview, test send) is on the real engine:
 * tests/campaignC2.mysql.test.js "B: a marketing campaign sent as a brand".
 * The editor: tests/configBrandsTab.test.js. The Send as box: tests/brandsBr7.test.js.
 */
'use strict';

jest.mock('../lib/firmConfig', () => ({
  cfg: jest.fn(() => null),
  cfgJson: jest.fn((key, fallback = null) => {
    const raw = require('../lib/firmConfig').cfg(key);
    if (raw == null || String(raw).trim() === '') return fallback;
    try { return JSON.parse(raw); } catch { return fallback; }
  }),
  publicUrl: jest.fn(() => 'https://firm.test'),
  publicUrlFor: jest.fn(() => 'https://firm.test'),
}));

const { cfg } = require('../lib/firmConfig');
const brandService = require('../services/brandService');
const complianceFooter = require('../lib/complianceFooter');

const FIRM = { firm_name: 'Firm LLP', 'fe-firm_phone': '2485550100', firm_attorney_name: 'Ann Attorney',
  firm_address: JSON.stringify(['1 Firm St', 'Detroit, MI 48201']), marketing_ad_label: 'Attorney Advertising' };
const FIRM_VALUES = { name: 'Firm LLP', postal_address: '1 Firm St, Detroit, MI 48201', phone: '2485550100', attorney_name: 'Ann Attorney',
  debt_relief_statement: complianceFooter.DEFAULTS.debt_relief_statement, ad_label: 'Attorney Advertising' };
beforeEach(() => cfg.mockImplementation((k) => (k in FIRM ? FIRM[k] : null)));

describe('F: cleanField(marketing_footer)', () => {
  const clean = (v) => brandService.cleanField('marketing_footer', v);

  test('the firm\'s for everything is NULL — however it is said', () => {
    for (const v of [null, undefined, '', {}, '{}', { attorney_name: { mode: 'firm' } }, { attorney_name: null, ad_label: { mode: 'firm', text: 'ignored' } }]) {
      expect(clean(v)).toBeNull();
    }
  });

  test('none and own are stored; own text is trimmed; a JSON string is read; extra keys of an entry are dropped', () => {
    expect(clean({ attorney_name: { mode: 'none', text: 'x' }, debt_relief_statement: { mode: 'own', text: '  Ours.  ', junk: 1 }, ad_label: { mode: 'firm' } }))
      .toEqual({ attorney_name: { mode: 'none' }, debt_relief_statement: { mode: 'own', text: 'Ours.' } });
    expect(clean('{"ad_label":{"mode":"own","text":"Sponsored"}}')).toEqual({ ad_label: { mode: 'own', text: 'Sponsored' } });
    expect(clean({ attorney_name: { mode: 'own', text: 'a'.repeat(150) } }).attorney_name.text).toHaveLength(150);
  });

  test('refused with a 400 that names the line: an unknown line, an unknown mode, own with no text, a text too long, a non-object', () => {
    const cases = [
      [{ signature: { mode: 'none' } }, /no line "signature"/],
      [{ constructor: { mode: 'own', text: 'x'.repeat(5000) } }, /no line "constructor"/],
      [{ toString: { mode: 'none' } }, /no line "toString"/],
      [{ ad_label: { mode: 'own', text: { a: 1 } } }, /^Advertisement label: the brand's own text must be text/],
      [{ ad_label: { mode: 'own', text: 5 } }, /^Advertisement label: the brand's own text must be text/],
      [{ attorney_name: { mode: 'hide' } }, /^Responsible attorney: choose/],
      [{ attorney_name: 'none' }, /^Responsible attorney: choose/],
      [{ ad_label: { mode: 'own', text: '   ' } }, /^Advertisement label: the brand's own text is empty/],
      [{ ad_label: { mode: 'own' } }, /^Advertisement label: the brand's own text is empty/],
      [{ attorney_name: { mode: 'own', text: 'a'.repeat(151) } }, /^Responsible attorney may be up to 150/],
      [{ debt_relief_statement: { mode: 'own', text: 'a'.repeat(501) } }, /^Debt-relief statement may be up to 500/],
      [{ ad_label: { mode: 'own', text: 'a'.repeat(61) } }, /^Advertisement label may be up to 60/],
      [['none'], /must be an object/],
      ['not json', /./],
    ];
    for (const [v, re] of cases) {
      let err = null;
      try { clean(v); } catch (e) { err = e; }
      expect([JSON.stringify(v), err && err.status, err && re.test(err.message)]).toEqual([JSON.stringify(v), 400, true]);
    }
  });

  test('it is one of the fields a brand write takes, and is stored as JSON', () => {
    expect(brandService.FOOTER_FIELDS).toEqual({ attorney_name: 150, debt_relief_statement: 500, ad_label: 60 });
    expect(Object.keys(brandService.FOOTER_FIELDS)).toEqual(complianceFooter.OMITTABLE);
  });
});

describe('V: marketingValues', () => {
  test('no brand: exactly the firm\'s values, nothing omitted', () => {
    expect(brandService.marketingValues(null)).toEqual({ firm: FIRM_VALUES, omit: [] });
    expect(brandService.marketingValues(undefined)).toEqual({ firm: complianceFooter.firmValues(), omit: [] });
  });

  test('a brand\'s name, phone and whole address replace the firm\'s; blank ones do not; the three lines stay the firm\'s without a footer', () => {
    expect(brandService.marketingValues({ id: 3, name: 'VMC', phone: '3135550199', postal_address: ['9 Brand Ave', 'Novi, MI'], marketing_footer: null }))
      .toEqual({ firm: { ...FIRM_VALUES, name: 'VMC', phone: '3135550199', postal_address: '9 Brand Ave, Novi, MI' }, omit: [] });
    expect(brandService.marketingValues({ id: 3, name: 'VMC', phone: '', postal_address: [], marketing_footer: {} }))
      .toEqual({ firm: { ...FIRM_VALUES, name: 'VMC' }, omit: [] });
  });

  test('own text replaces a line; none empties it and names it in omit; a malformed entry is the firm\'s', () => {
    const r = brandService.marketingValues({ id: 3, name: 'VMC', marketing_footer: {
      attorney_name: { mode: 'none' }, debt_relief_statement: { mode: 'own', text: 'Ours.' }, ad_label: { mode: 'own', text: '' } } });
    expect(r).toEqual({ firm: { ...FIRM_VALUES, name: 'VMC', attorney_name: null, debt_relief_statement: 'Ours.' }, omit: ['attorney_name'] });
    expect(brandService.marketingValues({ id: 3, name: 'VMC', marketing_footer: { attorney_name: 'none', ad_label: { mode: 'weird' } } }).omit).toEqual([]);
    // the firm's own object is never the one handed out
    r.firm.name = 'changed';
    expect(complianceFooter.firmValues().name).toBe('Firm LLP');
  });
});

describe('B: buildComplianceFooter({ omit })', () => {
  const base = { unsubscribeUrl: 'https://firm.test/u/AAAAAAAAAAAAAAAAAAAAAA', preferencesUrl: 'https://firm.test/u/AAAAAAAAAAAAAAAAAAAAAA#prefs',
    topic: { topic_key: 'newsletter', label: 'Newsletter', consent_model: 'opt_out' } };

  test('no omit, an empty omit and no firm object give the same footer as before', () => {
    const was = complianceFooter.buildComplianceFooter(base);
    expect(complianceFooter.buildComplianceFooter({ ...base, omit: [] })).toEqual(was);
    expect(complianceFooter.buildComplianceFooter({ ...base, firm: FIRM_VALUES, omit: undefined })).toEqual(was);
    expect(was.text.split('\n')).toEqual(['--', 'Attorney Advertising', "You're receiving this Newsletter email from Firm LLP.",
      `Unsubscribe: ${base.unsubscribeUrl}`, `Manage preferences: ${base.preferencesUrl}`,
      'Firm LLP · 1 Firm St, Detroit, MI 48201 · (248) 555-0100', 'Responsible attorney: Ann Attorney', complianceFooter.DEFAULTS.debt_relief_statement]);
  });

  test('each line leaves alone, in html and text; the rest stays', () => {
    const lines = { attorney_name: 'Responsible attorney: Ann Attorney', debt_relief_statement: complianceFooter.DEFAULTS.debt_relief_statement, ad_label: 'Attorney Advertising' };
    for (const gone of Object.keys(lines)) {
      const f = complianceFooter.buildComplianceFooter({ ...base, firm: { ...FIRM_VALUES, [gone]: null }, omit: [gone] });
      for (const [key, line] of Object.entries(lines)) {
        expect([gone, key, f.text.includes(line), f.html.includes(line)]).toEqual([gone, key, key !== gone, key !== gone]);
      }
      expect(f.html).not.toMatch(/<p[^>]*><\/p>|null|undefined/);
      expect(f.text).not.toMatch(/null|undefined|\n\n/);
      expect(f.text).toContain(base.unsubscribeUrl);
    }
    const none = complianceFooter.buildComplianceFooter({ ...base, firm: FIRM_VALUES, omit: [...complianceFooter.OMITTABLE] });
    expect(none.text.split('\n')).toEqual(['--', "You're receiving this Newsletter email from Firm LLP.", `Unsubscribe: ${base.unsubscribeUrl}`,
      `Manage preferences: ${base.preferencesUrl}`, 'Firm LLP · 1 Firm St, Detroit, MI 48201 · (248) 555-0100']);
  });

  test('only an explicit omit drops a line: a missing attorney name still throws; the name and the address can never be omitted', () => {
    const noAtty = { ...FIRM_VALUES, attorney_name: null };
    expect(() => complianceFooter.buildComplianceFooter({ ...base, firm: noAtty })).toThrow(/firm_attorney_name is not set/);
    expect(() => complianceFooter.buildComplianceFooter({ ...base, firm: noAtty, omit: ['debt_relief_statement'] })).toThrow(/firm_attorney_name is not set/);
    expect(() => complianceFooter.buildComplianceFooter({ ...base, firm: noAtty, omit: ['attorney_name'] })).not.toThrow();
    for (const bad of [['name'], ['postal_address'], ['unsubscribe'], 'attorney_name', [null]]) {
      expect(() => complianceFooter.buildComplianceFooter({ ...base, firm: FIRM_VALUES, omit: bad })).toThrow(/omit may only name/);
    }
    expect(() => complianceFooter.buildComplianceFooter({ ...base, firm: { ...FIRM_VALUES, postal_address: null }, omit: [...complianceFooter.OMITTABLE] })).toThrow(/postal address/);
  });

  test('an opt_in topic never carried the label; omitting it changes nothing there', () => {
    const topic = { ...base.topic, consent_model: 'opt_in' };
    expect(complianceFooter.buildComplianceFooter({ ...base, topic, firm: FIRM_VALUES, omit: ['ad_label'] }))
      .toEqual(complianceFooter.buildComplianceFooter({ ...base, topic, firm: FIRM_VALUES }));
  });
});
