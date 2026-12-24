/**
 * Brands BR8 — documents take the case's brand.
 *
 *   P  e-sign prefills: on a case that belongs to a brand the firm.* resolvers serve the
 *      brand's own value where it has one and the firm's otherwise; attorney.name is never
 *      a brand's; an unbranded case, a contact link and no link read exactly the firm's.
 *   N  the cancelled-request notice names the brand of the request's case; a failed
 *      lookup, a contact link and an unbranded case name the firm.
 *   L  the form PDF's logo is the brand's (through the submission's case or appointment),
 *      the firm's otherwise; each URL is fetched once.
 *
 * In memory: a scripted db (an unscripted statement throws), firmConfig / settings /
 * email mocked at the module boundary, fetch stubbed. No test reaches a database or a host.
 */

jest.mock('../lib/firmConfig', () => ({
  cfg: jest.fn(() => null),
  rowState: () => ({ value: null, loaded: true, implicit: true, tenantId: 1 }),   // lib/firmTime.js reads the zone's row: none here, so the implicit tenant's default
  cfgJson: jest.fn((key, fallback = null) => {
    const raw = require('../lib/firmConfig').cfg(key);
    if (raw == null || String(raw).trim() === '') return fallback;
    try { return JSON.parse(raw); } catch { return fallback; }
  }),
}));
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({ ok: true })) }));
// The notice's audit-trail append is not what this file reads.
jest.mock('../services/esignService', () => ({ ...jest.requireActual('../services/esignService'), appendEvent: jest.fn(async () => {}) }));
jest.mock('../services/formService', () => ({ ...jest.requireActual('../services/formService'), getSubmissionForRender: jest.fn() }));
jest.mock('../services/pdfRenderService', () => ({ renderHtmlToPdf: jest.fn(async () => Buffer.from('%PDF')) }));
jest.mock('../services/settingsService', () => ({
  ...jest.requireActual('../services/settingsService'),
  getSetting: jest.fn(async () => 'https://firm.test/logo.png'),
}));

const { cfg } = require('../lib/firmConfig');
const emailService = require('../services/emailService');
const { getSetting } = require('../services/settingsService');
const brandService = require('../services/brandService');
const prefill = require('../services/esignPrefillService');
const esignSend = require('../services/esignSendService');
const formPdf = require('../services/formPdfService');

const FIRM = {
  firm_name: 'Firm LLP', 'fe-firm_phone': '2485550100', firm_email: 'office@firm.test',
  'fe-firm_site_url': 'https://firm.test', firm_attorney_name: 'Ann Attorney',
  firm_address: JSON.stringify(['1 Firm St', 'Detroit, MI 48201']),
  email_automations: 'auto@firm.test',
};
const VMC = {
  id: 3, slug: 'vmc', name: 'Virtual Mediation Center', active: 1, phone: '3135550199', email: 'hello@vmc.test',
  site_url: 'https://vmc.test', logo_url: 'https://vmc.test/logo.png', postal_address: ['9 Brand Ave', 'Suite 2', 'Novi, MI 48375'],
};
const BARE = { id: 4, slug: 'bare', name: 'Bare Brand', active: 1, phone: null, email: '', site_url: null, logo_url: null, postal_address: null };

/** cases: { case_id → brand_id }, appts: { appt_id → brand_id }; `fail` = a regex of statements that throw. */
function makeDb({ cases = {}, appts = {}, brands = [VMC, BARE], fail = null } = {}) {
  const calls = [];
  const query = jest.fn(async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    calls.push(q);
    if (fail && fail.test(q)) throw new Error('db down');
    if (/^SELECT \* FROM cases WHERE case_id = \?/.test(q)) {
      return [[params[0] in cases ? { case_id: params[0], brand_id: cases[params[0]], case_trustee: null } : undefined]];
    }
    if (/^SELECT brand_id FROM cases WHERE case_id = \?/.test(q)) return [[params[0] in cases ? { brand_id: cases[params[0]] } : undefined]];
    if (/^SELECT brand_id FROM appts WHERE appt_id = \?/.test(q)) return [[params[0] in appts ? { brand_id: appts[params[0]] } : undefined]];
    if (/^SELECT \* FROM brands WHERE id = \?/.test(q)) return [[brands.find((b) => b.id === Number(params[0]))]];
    if (/FROM case_relate cr/.test(q)) return [[undefined]];
    if (/^SELECT \* FROM contacts WHERE contact_id = \?/.test(q)) return [[{ contact_id: Number(params[0]) }]];
    throw new Error(`unscripted: ${q}`);
  });
  return { query, calls };
}

const FIRM_KEYS = ['firm.name', 'firm.phone', 'firm.email', 'firm.website', 'firm.address', 'firm.address_line1', 'firm.address_line2', 'attorney.name'];
const values = (ctx) => Object.fromEntries(FIRM_KEYS.map((k) => [k, prefill.RESOLVERS[k](ctx)]));
const FIRM_VALUES = {
  'firm.name': 'Firm LLP', 'firm.phone': prefill.formatPhone('2485550100'), 'firm.email': 'office@firm.test', 'firm.website': 'https://firm.test',
  'firm.address': '1 Firm St, Detroit, MI 48201', 'firm.address_line1': '1 Firm St', 'firm.address_line2': 'Detroit, MI 48201',
  'attorney.name': 'Ann Attorney',
};

beforeEach(() => {
  jest.clearAllMocks();
  cfg.mockImplementation((k) => (k in FIRM ? FIRM[k] : null));
  getSetting.mockImplementation(async () => 'https://firm.test/logo.png');
  brandService.invalidate();
  formPdf._resetLogoCacheForTest();
});

describe('P: e-sign prefills', () => {
  test('a case with a brand: the brand\'s name, phone, email, website and whole address; the attorney stays the firm\'s', async () => {
    const ctx = await prefill.buildContext(makeDb({ cases: { C1: 3 } }), { linkableType: 'case', linkableId: 'C1' });
    expect(values(ctx)).toEqual({
      'firm.name': 'Virtual Mediation Center', 'firm.phone': prefill.formatPhone('3135550199'), 'firm.email': 'hello@vmc.test',
      'firm.website': 'https://vmc.test', 'firm.address': '9 Brand Ave, Suite 2, Novi, MI 48375',
      'firm.address_line1': '9 Brand Ave', 'firm.address_line2': 'Suite 2, Novi, MI 48375', 'attorney.name': 'Ann Attorney',
    });
    // The stash is not enumerable, like the trustee roster.
    expect(Object.getOwnPropertyDescriptor(ctx, prefill._BRAND).enumerable).toBe(false);
  });

  test('a brand with only a name: the name is the brand\'s, every other value the firm\'s', async () => {
    const ctx = await prefill.buildContext(makeDb({ cases: { C2: 4 } }), { linkableType: 'case', linkableId: 'C2' });
    expect(values(ctx)).toEqual({ ...FIRM_VALUES, 'firm.name': 'Bare Brand' });
  });

  test('no brand — an unbranded case, a contact link, no link, a brand id with no row: the firm\'s, and no brands read where none is named', async () => {
    const db = makeDb({ cases: { C3: null } });
    expect(values(await prefill.buildContext(db, { linkableType: 'case', linkableId: 'C3' }))).toEqual(FIRM_VALUES);
    expect(values(await prefill.buildContext(db, { linkableType: 'contact', linkableId: '7' }))).toEqual(FIRM_VALUES);
    expect(values(await prefill.buildContext(db, {}))).toEqual(FIRM_VALUES);
    expect(values({ caseRow: null, debtor1: null, debtor2: null })).toEqual(FIRM_VALUES);
    expect(db.calls.some((q) => /FROM brands/.test(q))).toBe(false);
    const gone = makeDb({ cases: { C4: 99 } });
    expect(values(await prefill.buildContext(gone, { linkableType: 'case', linkableId: 'C4' }))).toEqual(FIRM_VALUES);
  });

  test('a brand that cannot be read fails the build — never a document in the firm\'s name by accident', async () => {
    const db = makeDb({ cases: { C1: 3 }, fail: /FROM brands/ });
    await expect(prefill.buildContext(db, { linkableType: 'case', linkableId: 'C1' })).rejects.toThrow('db down');
  });

  test('resolvePrefills: a template\'s firm.name on a brand\'s case is the brand\'s', async () => {
    const template = { prefill_schema: [{ key: 'firm_name', resolver: 'firm.name' }, { key: 'atty', resolver: 'attorney.name' }] };
    const r = await prefill.resolvePrefills(makeDb({ cases: { C1: 3 } }), template, { linkableType: 'case', linkableId: 'C1' });
    expect(r.values).toMatchObject({ firm_name: 'Virtual Mediation Center', atty: 'Ann Attorney' });
  });
});

describe('N: the cancelled-request notice', () => {
  const row = (over = {}) => ({ id: 42, document_name: 'Agreement', recipients: [{ email: 'a@x.test' }], linkable_type: 'case', linkable_id: 'C1', ...over });
  const sent = () => emailService.sendEmail.mock.calls.map((c) => c[1]);

  test('a request on a brand\'s case is from the brand, in text and html', async () => {
    await esignSend._tryNotifyRecall(makeDb({ cases: { C1: 3 } }), row(), 'Wrong version');
    expect(sent()).toHaveLength(1);
    expect(sent()[0].text).toContain("from Virtual Mediation Center has been cancelled");
    expect(sent()[0].html).toContain('Virtual Mediation Center has been cancelled');
    expect(sent()[0].text).not.toContain('Firm LLP');
  });

  test('an unbranded case, a contact link, an unknown case and a failed lookup name the firm — and the notice still goes', async () => {
    const cases = [
      [makeDb({ cases: { C1: null } }), row()],
      // A contact whose id is also a branded case's id: the link type decides.
      [makeDb({ cases: { 7: 3 } }), row({ linkable_type: 'contact', linkable_id: '7' })],
      [makeDb(), row({ linkable_id: 'NOPE' })],
      [makeDb({ cases: { C1: 3 }, fail: /brand_id FROM cases/ }), row()],
      [makeDb({ cases: { C1: 3 }, fail: /FROM brands/ }), row()],
    ];
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const [db, r] of cases) {
        emailService.sendEmail.mockClear();
        await esignSend._tryNotifyRecall(db, r, 'Wrong version');
        expect(sent()).toHaveLength(1);
        expect(sent()[0].text).toContain('from Firm LLP has been cancelled');
      }
    } finally { warn.mockRestore(); }
  });
});

describe('L: the form PDF logo', () => {
  let fetched;
  const realFetch = global.fetch;
  beforeEach(() => {
    fetched = [];
    global.fetch = jest.fn(async (url) => {
      fetched.push(String(url));
      if (/127\.0\.0\.1|localhost/.test(String(url))) throw new Error('a test must not reach a host');
      return { ok: true, headers: { get: () => 'image/png' }, arrayBuffer: async () => Buffer.from(`png:${url}`) };
    });
  });
  afterEach(() => { global.fetch = realFetch; });
  const uriOf = (url) => `data:image/png;base64,${Buffer.from(`png:${url}`).toString('base64')}`;

  test('a submission on a brand\'s case or appointment carries the brand\'s logo; the firm\'s otherwise', async () => {
    const db = makeDb({ cases: { C1: 3, C2: 4, C3: null }, appts: { 55: 3, 56: null } });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await formPdf._logoDataUri(db, { link_type: 'case', link_id: 'C1' })).toBe(uriOf('https://vmc.test/logo.png'));
      expect(await formPdf._logoDataUri(db, { link_type: 'appt', link_id: 55 })).toBe(uriOf('https://vmc.test/logo.png'));
      const FIRM_URI = uriOf('https://firm.test/logo.png');
      for (const sub of [
        { link_type: 'case', link_id: 'C2' },       // a brand without a logo
        { link_type: 'case', link_id: 'C3' },       // no brand
        { link_type: 'case', link_id: 'NOPE' },     // no such case
        { link_type: 'appt', link_id: 56 },
        { link_type: 'contact', link_id: 7 },
        { link_type: null, link_id: null },
        null,
      ]) expect(await formPdf._logoDataUri(db, sub)).toBe(FIRM_URI);
      expect(await formPdf._logoDataUri(db)).toBe(FIRM_URI);
      // One fetch per URL, however many PDFs — and the two never replace each other.
      expect(fetched).toEqual(['https://vmc.test/logo.png', 'https://firm.test/logo.png']);
      expect(await formPdf._logoDataUri(db, { link_type: 'case', link_id: 'C1' })).toBe(uriOf('https://vmc.test/logo.png'));
      expect(fetched).toHaveLength(2);
    } finally { warn.mockRestore(); }
  });

  test('renderSubmissionPdf hands the submission to the logo: the rendered page carries the brand\'s', async () => {
    const formService = require('../services/formService');
    const pdfRender = require('../services/pdfRenderService');
    formService.getSubmissionForRender.mockResolvedValue({
      submission: { id: 5, status: 'submitted', link_type: 'appt', link_id: 55, created_at: new Date('2026-12-01T15:00:00Z'), data: {} },
      form: { name: 'Intake' }, fields: [],
    });
    await formPdf.renderSubmissionPdf(makeDb({ appts: { 55: 3 } }), { submissionId: 5 });
    const html = pdfRender.renderHtmlToPdf.mock.calls[0][0];
    expect(html).toContain(uriOf('https://vmc.test/logo.png'));
    expect(html).not.toContain(uriOf('https://firm.test/logo.png'));
  });

  test('a brand lookup that fails falls back to the firm\'s logo — a letterhead never sinks a filing', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const fail of [/brand_id FROM cases/, /FROM brands/]) {
        brandService.invalidate();
        const db = makeDb({ cases: { C1: 3 }, fail });
        expect(await formPdf._logoDataUri(db, { link_type: 'case', link_id: 'C1' })).toBe(uriOf('https://firm.test/logo.png'));
      }
    } finally { warn.mockRestore(); }
  });
});
