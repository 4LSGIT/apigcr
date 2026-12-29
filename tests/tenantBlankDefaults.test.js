// tests/tenantBlankDefaults.test.js
//
/**
 * Tenancy T8d-4 — a tenant other than the implicit one is given none of the
 * first firm's wording or folders by a code default.
 *
 *   lib/complianceFooter.js   the debt-relief statement's code default and the
 *                             refusal over a missing attorney name answer the
 *                             implicit tenant only
 *   lib/storageDefaults.js    storageDefault(key): the implicit tenant's
 *                             literal, any other tenant's plain folder
 *   the storage writers       ask storageDefault at the point of use
 *
 * Each behaviour runs for the implicit tenant FIRST (one tenant registered, no
 * ambient — as every older suite runs it — then inside tenant.run), pinned
 * literally: that is the proof nothing changed for the firm. Then a second
 * tenant is registered (it cannot be un-registered: the order is fixed) and
 * the same calls run as tenant 2.
 *
 * No database: settings are a fake rows source handed to lib/firmConfig.
 * The provider default of an appointment is tests/tenantBlankDefaults.appt.test.js.
 *
 * Run: npx jest tests/tenantBlankDefaults.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const footer = require('../lib/complianceFooter');
const storage = require('../lib/storageDefaults');

const A = tenant.implicit();
let B = null;

// All-upper placeholder: the secret-scan reads a mixed-case 22-char token as a real unsubscribe token.
const UNSUB = 'https://mail.example.test/u/FOOTERTEST00000000000A';
const PREFS = `${UNSUB}#prefs`;
const NEWS = { topic_key: 'newsletter', label: 'Newsletter', consent_model: 'opt_out' };
const STATUTE = 'We are a debt relief agency. We help people file for bankruptcy relief under the Bankruptcy Code.';
const LAW = /debt relief|bankruptcy|attorney/i;

const rowsDb = (rows) => ({ query: async () => [Object.entries(rows).map(([key, value]) => ({ key, value }))] });
async function settings(t, rows) {
  firmConfig._test({ db: rowsDb(rows), tenant: t, resetCache: true });
  expect(await firmConfig.ensureLoaded(t)).toBe(true);
}
const build = (extra = {}) => footer.buildComplianceFooter({ unsubscribeUrl: UNSUB, preferencesUrl: PREFS, topic: NEWS, ...extra });

const BASE = { firm_name: 'North Works', firm_address: '["1 Main St.","Springfield, MI 48000"]' };

beforeAll(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterAll(() => jest.restoreAllMocks());

// What the implicit tenant's footer has always been, written out — not computed from the module under test.
const IMPLICIT_TEXT = [
  '--',
  'Advertisement',
  "You're receiving this Newsletter email from North Works.",
  `Unsubscribe: ${UNSUB}`,
  `Manage preferences: ${PREFS}`,
  'North Works · 1 Main St., Springfield, MI 48000',
  'Responsible attorney: Ann Smith',
  STATUTE,
].join('\n');

function implicitFooter(inside) {
  const run = (fn) => (inside ? tenant.run(A, fn) : fn());
  test('the statement falls back to the statutory wording, in firmValues and in the block', async () => {
    await settings(A, { ...BASE, firm_attorney_name: 'Ann Smith' });
    run(() => {
      expect(footer.firmValues().debt_relief_statement).toBe(STATUTE);
      const f = build();
      expect(f.text).toBe(IMPLICIT_TEXT);
      expect(f.html).toContain(`>${STATUTE}</p>`);
      expect(f.html).toContain('>Responsible attorney: Ann Smith</p>');
      // a snapshot (a campaign's send start) with a blank statement falls back the same way
      expect(build({ firm: { name: 'North Works', postal_address: '1 Main St., Springfield, MI 48000', attorney_name: 'Ann Smith', debt_relief_statement: null } }).text).toBe(IMPLICIT_TEXT);
    });
  });
  test('a set statement wins; a missing attorney name is refused', async () => {
    await settings(A, { ...BASE, firm_attorney_name: 'Ann Smith', marketing_debt_relief_statement: 'Our own wording.' });
    run(() => expect(build().text.split('\n').pop()).toBe('Our own wording.'));
    await settings(A, { ...BASE });
    run(() => {
      expect(() => build()).toThrow('complianceFooter: firm_attorney_name is not set — MRPC 7.2(d) requires a responsible attorney');
      expect(() => build({ firm: { name: 'North Works', postal_address: 'x' } })).toThrow(/firm_attorney_name is not set/);
      // only a brand's explicit entry leaves the line out
      expect(build({ omit: ['attorney_name'] }).text).not.toMatch(/Responsible attorney/);
    });
  });
}

const IMPLICIT_STORAGE = {
  dropbox_unsorted_uploads_path: '/  Law Office/   Cases/  Unsorted Client Uploads',
  dropbox_unsorted_forms_path: '/  Law Office/   Cases/  Unsorted Form Submissions',
  dropbox_unsorted_generated_path: '/  Law Office/   Cases/  Unsorted Generated Documents',
  dropbox_unsorted_esign_path: '/  Law Office/   Cases/  Unsorted E-Signed Documents',
  dropbox_unsorted_court_docs_path: '/  Law Office/   Cases/ _Unfiled Court Docs',
};
const emptyDb = () => ({ query: jest.fn(async () => [[]]) });

function implicitStorage(inside) {
  const run = (fn) => (inside ? tenant.run(A, fn) : fn());
  test('storageDefault answers the firm\'s own folders, byte for byte', () => {
    run(() => {
      for (const [k, v] of Object.entries(IMPLICIT_STORAGE)) expect([k, storage.storageDefault(k)]).toEqual([k, v]);
      // the very object the case-folder code always read
      expect(storage.storageDefault('dropbox_case_folder_templates')).toBe(storage.STORAGE_DEFAULTS.dropbox_case_folder_templates);
      expect(storage.storageDefault('dropbox_case_folder_templates').potential.default).toBe('/  Law Office/   Cases/  Potential Cases/  Potential - {{case_type}}/ {{lfm_name}} - {{case_id}} - {{date}}');
    });
  });
  test('a writer with no row files where it always did', async () => {
    expect(await run(() => require('../services/uploadTargetService').unsortedBasePath(emptyDb()))).toBe(IMPLICIT_STORAGE.dropbox_unsorted_uploads_path);
  });
}

describe('one tenant, no ambient — the implicit tenant, as every older suite runs', () => {
  implicitFooter(false);
  implicitStorage(false);
});

describe('one tenant, inside tenant.run — the same', () => {
  implicitFooter(true);
  implicitStorage(true);
});

describe('two tenants', () => {
  beforeAll(() => { B = tenant._test({ add: { id: 2, slug: 'tenant-two' } }); });

  describe('the implicit tenant is as before', () => {
    implicitFooter(true);
    implicitStorage(true);
  });

  describe('tenant 2 — the footer', () => {
    test('no statement and no attorney set: neither line, nothing refused, no law-firm wording anywhere', async () => {
      await settings(B, { ...BASE });
      tenant.run(B, () => {
        expect(footer.firmValues()).toEqual({ name: 'North Works', postal_address: '1 Main St., Springfield, MI 48000', phone: null, attorney_name: null, debt_relief_statement: null, ad_label: 'Advertisement' });
        const f = build();
        expect(f.text).toBe(IMPLICIT_TEXT.split('\n').slice(0, 6).join('\n'));
        expect(f.text + f.html).not.toMatch(LAW);
        expect((f.html.match(/<p /g) || []).length).toBe(3);        // the ad label, the why + links, the sender
        // a send-start snapshot of those values builds the same block
        expect(build({ firm: footer.firmValues() })).toEqual(f);
      });
      // a line this tenant does not have is not a failure: nothing is logged as "failing closed"
      expect(console.warn.mock.calls.filter((c) => /tenantDefaults|failing closed/.test(String(c[0])))).toEqual([]);
    });
    test('its own statement and its own attorney are shown as written', async () => {
      await settings(B, { ...BASE, firm_attorney_name: 'Pat Lee', marketing_debt_relief_statement: 'Licensed in two states.' });
      tenant.run(B, () => {
        expect(build().text.split('\n').slice(-2)).toEqual(['Responsible attorney: Pat Lee', 'Licensed in two states.']);
      });
    });
    test('what every sender owes is still refused: no name, no postal address, a bad unsubscribe link', async () => {
      await settings(B, { firm_address: BASE.firm_address });
      tenant.run(B, () => expect(() => build()).toThrow(/firm_name is not set/));
      await settings(B, { firm_name: 'North Works' });
      tenant.run(B, () => expect(() => build()).toThrow(/firm_address is not set/));
      await settings(B, { ...BASE });
      tenant.run(B, () => expect(() => footer.buildComplianceFooter({ unsubscribeUrl: 'javascript:1', preferencesUrl: PREFS, topic: NEWS })).toThrow(/unsubscribeUrl must be an http/));
    });
  });

  describe('tenant 2 — storage', () => {
    test('storageDefault answers plain folders that name no firm', () => {
      tenant.run(B, () => {
        expect(Object.keys(IMPLICIT_STORAGE).map((k) => storage.storageDefault(k))).toEqual([
          '/Unsorted/Client Uploads', '/Unsorted/Form Submissions', '/Unsorted/Generated Documents', '/Unsorted/E-Signed Documents', '/Unsorted/Court Documents',
        ]);
        const cases = storage.storageDefault('dropbox_case_folder_templates');
        expect(cases).toEqual({
          potential: { default: '/Cases/{{number}} - {{lfm_name}}', subfolders: [] },
          active: { default: '/Cases/{{number}} - {{lfm_name}}', subfolders: [] },
        });
        expect(JSON.stringify([Object.keys(IMPLICIT_STORAGE).map((k) => storage.storageDefault(k)), cases])).not.toMatch(/law office|  /i);
      });
    });
    test('a writer with no row files into the plain folder; a row still wins', async () => {
      const upload = require('../services/uploadTargetService');
      expect(await tenant.run(B, () => upload.unsortedBasePath(emptyDb()))).toBe('/Unsorted/Client Uploads');
      const own = { query: jest.fn(async () => [[{ key: 'dropbox_unsorted_uploads_path', value: '/Ours/Inbox' }]]) };
      expect(await tenant.run(B, () => upload.unsortedBasePath(own))).toBe('/Ours/Inbox');
    });
    test('a key with no default throws, for either tenant', () => {
      for (const t of [A, B]) tenant.run(t, () => expect(() => storage.storageDefault('dropbox_credential_id')).toThrow('storageDefault: "dropbox_credential_id" has no default'));
    });
  });
});

describe('every storage writer asks at the point of use (source)', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const code = (rel) => read(rel).split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  // file → how many times it asks storageDefault(
  const SITES = {
    'services/uploadTargetService.js': 1,
    'services/esignFilingService.js': 1,
    'services/documentGenerateService.js': 1,
    'services/formPdfService.js': 1,
    'services/emailAttachmentFilingService.js': 2,
    'services/caseService.js': 1,
    'routes/freelook.js': 1,
  };
  test.each(Object.entries(SITES))('%s', (rel, n) => {
    const src = code(rel);
    expect((src.match(/require\('\.\.\/lib\/storageDefaults'\)\.storageDefault\(/g) || []).length).toBe(n);
    // the implicit tenant's constant is never the fallback of a write
    expect(src).not.toMatch(/(\|\||\?\?|=|:)\s*(uploadTarget\(\)\.)?DEFAULT_UNSORTED_PATH\s*[;,]/);
    expect(src).not.toMatch(/DEFAULT_CASE_FOLDER_TEMPLATES\[/);
    expect(src).not.toMatch(/FALLBACK_DIR_DEFAULT/);
  });
  test('no other file of lib/, routes/ or services/ reads STORAGE_DEFAULTS for a path', () => {
    const walk = (dir) => fs.readdirSync(path.join(__dirname, '..', dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : e.name.endsWith('.js') ? [`${dir}/${e.name}`] : []));
    const readers = ['lib', 'routes', 'services'].flatMap(walk).filter((rel) => /STORAGE_DEFAULTS/.test(code(rel))).sort();
    // the registry (each key's documented default), the starter (the platform tree), and the five exported constants
    expect(readers).toEqual([
      'lib/settingsRegistry.js', 'lib/storageDefaults.js', 'services/caseService.js', 'services/documentGenerateService.js', 'services/esignFilingService.js',
      'services/formPdfService.js', 'services/platform/tenantStarter.js', 'services/uploadTargetService.js',
    ]);
  });
});
