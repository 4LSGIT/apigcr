/**
 * Brands BR4a — a brand without its own public address uses its primary public host.
 *
 * {{firm.public_url}} for a branded send is, in order: brands.public_url, the
 * brand's primary public host (a `hosts` row naming the brand —
 * firmConfig.publicUrlFor, hosts-routes S3c), the firm's own.
 * {{brand.public_url}} stays the brand's OWN stored value, nothing inherited.
 *
 * In-memory worlds: the brand rows and settings of tests/helpers/brandsBr2World,
 * the hosts seeded straight into lib/publicHosts (no query is involved in the
 * fallback — it is a cache read). No module under test is mocked.
 */
'use strict';

const { BRAND, brandWithout, makeDb, primeFirm, resetFirm } = require('./helpers/brandsBr2World');
const brandService = require('../services/brandService');
const firmConfig = require('../lib/firmConfig');
const publicHosts = require('../lib/publicHosts');
const { resolve } = require('../services/resolverService');

const FIRM_HOST = { id: 1, hostname: 'pub.firm.example', is_primary: 1, redirect_to_primary: 0, brand_id: null };
const BRAND_HOSTS = [
  { id: 2, hostname: 'www.brandhost.example', is_primary: 0, redirect_to_primary: 1, brand_id: 3 },
  { id: 3, hostname: 'brandhost.example', is_primary: 1, redirect_to_primary: 0, brand_id: 3 },
];
const OTHER_BRAND_HOST = { id: 4, hostname: 'other.example', is_primary: 1, redirect_to_primary: 0, brand_id: 8 };

const hosts = (rows) => publicHosts._test({ db: null, resetCache: true, rows });
const APPTS = { 700: { appt_id: 700, brand_id: 3 }, 701: { appt_id: 701, brand_id: null } };
const world = (brand) => makeDb({ appts: APPTS, brands: { 3: brand } });
const NO_URL = brandWithout('public_url');
const TEXT = '{{firm.public_url}}|{{brand.public_url|default:NONE}}';

beforeEach(async () => {
  brandService.invalidate();
  await primeFirm();
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => resetFirm());

describe('mergeTemplateIdentity: public_url', () => {
  test('no public_url of its own → the brand\'s primary host, not its secondary and not the firm\'s', () => {
    hosts([FIRM_HOST, ...BRAND_HOSTS, OTHER_BRAND_HOST]);
    expect(brandService.mergeTemplateIdentity(NO_URL).public_url).toBe('https://brandhost.example');
  });

  test('the brand\'s own public_url wins over its host', () => {
    hosts([FIRM_HOST, ...BRAND_HOSTS]);
    expect(BRAND.public_url).toBe('https://vmc.example');
    expect(brandService.mergeTemplateIdentity(BRAND).public_url).toBe('https://vmc.example');
  });

  test('no public_url and no host of its own → the firm\'s (another brand\'s host is not its)', () => {
    hosts([FIRM_HOST, OTHER_BRAND_HOST]);
    expect(brandService.mergeTemplateIdentity(NO_URL).public_url).toBe('https://pub.firm.example');
  });

  test('a RETIRED brand\'s host still answers for it', () => {
    hosts([FIRM_HOST, ...BRAND_HOSTS]);
    expect(NO_URL.active).toBe(0);
    expect(brandService.mergeTemplateIdentity(NO_URL).public_url).toBe('https://brandhost.example');
  });

  test('no brand → the firm\'s, whatever hosts the brands have', () => {
    hosts([FIRM_HOST, ...BRAND_HOSTS]);
    expect(brandService.mergeTemplateIdentity(null).public_url).toBe('https://pub.firm.example');
  });

  test('the host is looked up by the BRAND\'s id, once, and only when public_url is asked for', () => {
    hosts([FIRM_HOST, ...BRAND_HOSTS]);
    const spy = jest.spyOn(firmConfig, 'publicUrlFor');
    const named = brandService.mergeTemplateIdentity(NO_URL, new Set(['name', 'phone']));
    expect('public_url' in named).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    brandService.mergeTemplateIdentity(BRAND);                 // has its own: no lookup
    expect(spy).not.toHaveBeenCalled();
    brandService.mergeTemplateIdentity(NO_URL, new Set(['public_url']));
    expect(spy.mock.calls).toEqual([[3]]);
  });

  test('the other overrides are untouched by the host fallback', () => {
    hosts([FIRM_HOST, ...BRAND_HOSTS]);
    const withUrl = brandService.mergeTemplateIdentity(BRAND);
    const without = brandService.mergeTemplateIdentity(NO_URL);
    expect({ ...without, public_url: null }).toEqual({ ...withUrl, public_url: null });
  });
});

describe('the resolver: {{firm.public_url}} of a branded send', () => {
  test('by refs.brand_id: the brand\'s host; {{brand.public_url}} stays the brand\'s own (none)', async () => {
    hosts([FIRM_HOST, ...BRAND_HOSTS]);
    const r = await resolve({ db: world(NO_URL), text: TEXT, refs: { brand_id: 3 } });
    expect(r.text).toBe('https://brandhost.example|NONE');
  });

  test('by the appointment\'s stamped brand; an appointment without one gets the firm\'s', async () => {
    hosts([FIRM_HOST, ...BRAND_HOSTS]);
    const branded = await resolve({ db: world(NO_URL), text: TEXT, refs: { appts: { appt_id: 700 } } });
    expect(branded.text).toBe('https://brandhost.example|NONE');
    const firms = await resolve({ db: world(NO_URL), text: TEXT, refs: { appts: { appt_id: 701 } } });
    expect(firms.text).toBe('https://pub.firm.example|NONE');
  });

  test('a brand with its own public_url: unchanged by a host that names it', async () => {
    hosts([FIRM_HOST, ...BRAND_HOSTS]);
    const r = await resolve({ db: world(BRAND), text: TEXT, refs: { brand_id: 3 } });
    expect(r.text).toBe('https://vmc.example|https://vmc.example');
  });

  test('no host for the brand: the firm\'s, as before this slice', async () => {
    hosts([FIRM_HOST]);
    const r = await resolve({ db: world(NO_URL), text: TEXT, refs: { brand_id: 3 } });
    expect(r.text).toBe('https://pub.firm.example|NONE');
  });
});
