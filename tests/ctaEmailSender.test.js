// tests/ctaEmailSender.test.js
//
/**
 * The default CTA email says who it is from (lib/ctaLinks.js senderName): the
 * firm's name (firm_name) in its header line and its footer, escaped; with no
 * firm name, or settings that cannot be read, the product's name, as before.
 * The real module and firmConfig; the settings db scripted.
 *
 * Run:  npx jest tests/ctaEmailSender.test.js
 */
'use strict';

const firmConfig = require('../lib/firmConfig');
const ctaLinks = require('../lib/ctaLinks');

const STATE = { settings: {}, fail: false };
const settingsDb = { query: async () => { if (STATE.fail) throw new Error('down'); return [Object.entries(STATE.settings).map(([key, value]) => ({ key, value }))]; } };
const set = async (settings) => {
  STATE.settings = settings;
  firmConfig._test({ db: settingsDb, resetCache: true });
  await firmConfig.prime();
};
const email = () => ctaLinks.defaultCtaEmailHtml({
  prompt: 'Is this lead spam?', token: 'AAAAAAAAAAAAAAAAAAAAAA', expiresAt: new Date('2027-01-05T15:00:00Z'),
  options: [{ value: 'spam', label: 'Mark as spam' }, { value: 'keep', label: 'Keep' }],
});
const lines = (html) => [/>([^<]*) — Action Requested<\/span>/.exec(html)[1], />Sent from ([^<]*)\.<\/p>/.exec(html)[1]];

beforeAll(() => { jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterAll(() => { firmConfig._test({ db: null, resetCache: true }); });
beforeEach(() => { STATE.fail = false; });

test('the firm\'s name heads the email and signs it', async () => {
  await set({ firm_name: ' Legal Solutions Group ' });
  const html = email();
  expect(lines(html)).toEqual(['Legal Solutions Group', 'Legal Solutions Group']);
  expect(html).not.toContain('YisraCase');
});

test('the name is escaped', async () => {
  await set({ firm_name: 'Smith & <b>Jones</b>' });
  const html = email();
  expect(lines(html)).toEqual(['Smith &amp; &lt;b&gt;Jones&lt;/b&gt;', 'Smith &amp; &lt;b&gt;Jones&lt;/b&gt;']);
  expect(html).not.toContain('<b>Jones');
});

test('no firm name, a blank one, or unreadable settings: the product\'s name, the email it was', async () => {
  for (const settings of [{}, { firm_name: '' }, { firm_name: '   ' }]) {
    await set(settings);
    expect([settings, lines(email())]).toEqual([settings, ['YisraCase', 'YisraCase']]);
  }
  STATE.fail = true;
  firmConfig._test({ db: settingsDb, resetCache: true });
  await firmConfig.prime();
  expect(lines(email())).toEqual(['YisraCase', 'YisraCase']);
});

test('the rest of the email does not depend on the name', async () => {
  await set({});
  const plain = email();
  await set({ firm_name: 'Acme Law' });
  expect(email()).toBe(plain.split('YisraCase').join('Acme Law'));
  expect(plain.split('YisraCase')).toHaveLength(3);   // the two lines, nowhere else
});

// ── the default decision email (lib/internal_functions/decisions.js) ──────────
describe('the default decision email', () => {
  const fns = require('../lib/internal_functions');
  const decision = (extra = {}) => fns.__defaultDecisionEmailHtml({
    question: 'Approve the fee waiver?', token: 'BBBBBBBBBBBBBBBBBBBBBB', expiresFmt: 'Jan 5, 2027 10:00 AM',
    options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }], ...extra,
  });
  const dLines = (html) => [/>([^<]*) — Decision Needed<\/span>/.exec(html)[1], />Sent automatically by ([^<]*)\.<\/p>/.exec(html)[1]];

  test('is headed and signed with the firm\'s name, escaped', async () => {
    await set({ firm_name: 'Smith & Jones' });
    const html = decision();
    expect(dLines(html)).toEqual(['Smith &amp; Jones', 'Smith &amp; Jones']);
    expect(html).not.toContain('YisraCase');
  });

  test('no firm name: the product\'s; the staff line still names the product', async () => {
    await set({});
    expect(dLines(decision())).toEqual(['YisraCase', 'a YisraCase workflow']);   // the email it was
    await set({ firm_name: 'Smith & Jones' });
    expect(decision({ staffRunUrl: 'https://app.4lsg.com/?x=1' })).toContain('</a> in YisraCase.');
  });
});

test('a throw while reading the firm\'s values still sends the email, under the product\'s name', async () => {
  await set({ firm_name: 'Smith & Jones' });
  const spy = jest.spyOn(require('../lib/complianceFooter'), 'firmValues').mockImplementation(() => { throw new Error('boom'); });
  try {
    expect(ctaLinks.senderName()).toBe('YisraCase');
    expect(lines(email())).toEqual(['YisraCase', 'YisraCase']);
  } finally { spy.mockRestore(); }
  expect(ctaLinks.senderName()).toBe('Smith & Jones');
});

// ── primeSender: a cold settings cache must not send the product's name ───────
describe('primeSender', () => {
  const cold = (settings) => { STATE.settings = settings; firmConfig._test({ db: settingsDb, resetCache: true }); };

  test('a cold cache reads no name; after primeSender the firm\'s', async () => {
    cold({ firm_name: 'Smith & Jones' });
    expect(ctaLinks.senderName()).toBe('YisraCase');
    await ctaLinks.primeSender();
    expect(ctaLinks.senderName()).toBe('Smith & Jones');
  });

  test('a name already held costs no load; unreadable settings do not throw', async () => {
    await set({ firm_name: 'Smith & Jones' });
    const spy = jest.spyOn(firmConfig, 'prime');
    try {
      await ctaLinks.primeSender();
      expect(spy).not.toHaveBeenCalled();
      spy.mockImplementation(async () => { throw new Error('down'); });
      cold({});
      await expect(ctaLinks.primeSender()).resolves.toBeUndefined();
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
  });

  test('each place that sends the default email primes first', () => {
    const fs = require('fs'), path = require('path');
    const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    expect(src('lib/internal_functions/cta.js')).toMatch(/await ctaLinks\.primeSender\(\);[^\n]*\n\s*const bundle = ctaLinks\.linkBundle\(/);
    expect(src('routes/api.cta.js')).toMatch(/await ctaLinks\.primeSender\(\);[^\n]*\n\s*msg = ctaLinks\.composeSend\(/);
    expect(src('lib/internal_functions/decisions.js')).toMatch(/await require\('\.\.\/ctaLinks'\)\.primeSender\(\);[^\n]*\n\s*const html = params\.email_html/);
  });
});
