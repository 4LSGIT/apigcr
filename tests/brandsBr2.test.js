/**
 * tests/brandsBr2.test.js
 *
 * Brands BR2 — the sends read the brand (ref/BRANDS_DESIGN.md).
 *
 * The regression gate of the slice is NO BRAND = WHAT IT WAS. The tests named
 * "REGRESSION" pin an unbranded send against LITERALS written from the code
 * before brands — the sender, the text, and the exact statements issued — not
 * against the new helpers. They were run green against origin/main's copies of
 * the four changed sources (with sendApptConfirmation's one new lookup the
 * single, named difference).
 *
 *   - brandService: getCached hands out copies and never re-caches a row read
 *     across a write; mergeTemplateIdentity / sendersFor merge brand over firm, field by
 *     field; null / unknown brand = the firm; a retired brand still applies;
 *     the three unbrandable values stay the firm's.
 *   - resolver: {{firm.*}} merged, {{brand.*}} raw; where the brand comes from
 *     (refs.brand_id, else one appts lookup — only when the text asks);
 *     refs.firm snapshot wins untouched with no lookup; refs.brand cannot
 *     inject; query counts.
 *   - the sequence path: a step's `from` reaches the executor resolved through
 *     the REAL executeStep with refs.appts —
 *     {{brand.sms_from|default:{{users.default_phone}}}} both ways.
 *   - two of the three send sites: the booking confirmation (fireSideEffects)
 *     and the staff confirmation (sendApptConfirmation). The manage page's
 *     texts and API are in tests/brandsBr2.manage.test.js; the real-engine
 *     twin is tests/brandsBr2.mysql.test.js.
 *   - the whitelist validators still refuse brand.*.
 *
 * HARNESS: the real brandService, resolverService, settingsService,
 * sequenceEngine, apptService and routes/booking over a scripted db that
 * throws on any statement it does not know (tests/helpers/brandsBr2World.js).
 * Mocked: only the outbound edges (phoneService, emailService, the opt-out
 * lookup, alerting, the job executor and the Cloud Tasks doorbell).
 *
 *   npx jest tests/brandsBr2.test.js
 */

'use strict';

jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({})) }));
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({})) }));
jest.mock('../services/optoutService', () => ({
  ...jest.requireActual('../services/optoutService'),
  findOptedOut: jest.fn(async () => []),
}));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));
jest.mock('../lib/job_executor', () => ({ executeJob: jest.fn(async () => ({ sent: true })) }));
jest.mock('../lib/taskQueue', () => ({
  ...jest.requireActual('../lib/taskQueue'),
  enqueueJobDispatch: jest.fn(async () => true),
}));

const { SETTINGS, FIRM_CONFIG, BRAND, brandWithout, makeDb, primeFirm, resetFirm, settle,
  BRAND_LOOKUP, BRAND_ROW, SETTINGS_READ } = require('./helpers/brandsBr2World');

const brandService = require('../services/brandService');
const { resolve, scanExpressionRefs, PSEUDO_TABLES } = require('../services/resolverService');
const phoneService = require('../services/phoneService');
const { alert } = require('../lib/alerting');
const emailService = require('../services/emailService');
const { executeJob } = require('../lib/job_executor');

const CONTACTS = { 55: { contact_id: 55, contact_fname: 'Dana', contact_phone: '3135550155', contact_email: 'dana@example.com' } };
const USERS = { 9: { user: 9, default_phone: '2485550909' } };
// appt 700 is the brand's, 701 the firm's own (brand_id NULL).
const APPTS = { 700: { appt_id: 700, appt_type: 'Mediation', brand_id: 3 }, 701: { appt_id: 701, appt_type: 'Consult', brand_id: null } };
const world = (o = {}) => makeDb({ contacts: CONTACTS, users: USERS, appts: APPTS, brands: { 3: BRAND }, ...o });

beforeEach(async () => {
  jest.clearAllMocks();
  brandService.invalidate();
  await primeFirm();
});
afterAll(() => resetFirm());

// ─────────────────────────────────────────────────────────────────────────────
describe('brandService.getCached', () => {
  test('every caller gets its own copy: editing one does not reach the next', async () => {
    const db = world();
    const a = await brandService.getCached(db, 3);
    a.name = 'EDITED';
    a.postal_address.push('EDITED');
    a.manage_fallback_url.url = 'https://edited.example';
    const b = await brandService.getCached(db, 3);
    expect(b.name).toBe('Mediation Center');
    expect(b.postal_address).toEqual(['1 Mediation Way', 'Troy, MI 48084']);
    expect(b.manage_fallback_url.url).toBe('https://vmc.example/book');
    // …and a copy served FROM the cache is its own too
    b.name = 'EDITED AGAIN';
    b.postal_address.length = 0;
    const c = await brandService.getCached(db, 3);
    expect(c.name).toBe('Mediation Center');
    expect(c.postal_address).toEqual(['1 Mediation Way', 'Troy, MI 48084']);
    expect(db.count(BRAND_ROW)).toBe(1);          // the second and third came from the cache
  });

  test('a read in flight across a write returns what it read but is not cached', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    let name = 'Old name';
    const db = { query: async () => { const row = { ...BRAND, name }; await gate; return [[row]]; } };
    const inFlight = brandService.getCached(db, 3);
    name = 'New name';
    brandService.invalidate();                    // what create() / update() do
    release();
    expect((await inFlight).name).toBe('Old name');
    // The stale row was NOT cached: the next read asks again and sees the write.
    const db2 = world({ brands: { 3: { ...BRAND, name: 'New name' } } });
    expect((await brandService.getCached(db2, 3)).name).toBe('New name');
    expect(db2.count(BRAND_ROW)).toBe(1);
  });

  test('a thrown read is not cached: the next call asks again and gets the row', async () => {
    let fail = true;
    const db = world({ extra: [[BRAND_ROW, () => { if (fail) throw new Error('connection lost'); return [[structuredClone(BRAND)]]; }]] });
    await expect(brandService.getCached(db, 3)).rejects.toThrow('connection lost');
    fail = false;
    expect((await brandService.getCached(db, 3)).name).toBe('Mediation Center');
    expect(db.count(BRAND_ROW)).toBe(2);
    await brandService.getCached(db, 3);
    expect(db.count(BRAND_ROW)).toBe(2);          // and the good read IS cached
  });

  test('a read with no write across it IS cached for the TTL, and not past it', async () => {
    const db = world();
    await brandService.getCached(db, 3, 1000);
    await brandService.getCached(db, 3, 1000 + brandService.TTL_MS - 1);
    expect(db.count(BRAND_ROW)).toBe(1);
    await brandService.getCached(db, 3, 1000 + brandService.TTL_MS);
    expect(db.count(BRAND_ROW)).toBe(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('brandService.mergeTemplateIdentity / sendersFor', () => {
  // The merged identity as its consumers assemble it: the template identity
  // (the resolver's {{firm.*}}) and the senders of a send.
  const identity = async (db, id) => ({
    ...brandService.mergeTemplateIdentity(await brandService.getCached(db, id)),
    ...(await brandService.sendersFor(db, { brandId: id })),
  });
  const FIRM_IDENTITY = {
    name: 'Firm LLP', postal_address: '100 Main St, Springfield, MI 48000', phone: '2485550100',
    attorney_name: 'Ann Smith',
    debt_relief_statement: 'We are a debt relief agency. We help people file for bankruptcy relief under the Bankruptcy Code.',
    ad_label: 'Advertisement',
    email: 'office@firm.example', logo_url: 'https://firm.example/logo.png', site_url: 'https://firm.example',
    public_url: 'https://pub.firm.example',
    sms_from: '2485550001', email_from: 'firm-sender@firm.example',
  };

  test.each([['null', null], ['undefined', undefined], ['an id naming no row', 999], ['a non-id', 'abc'], ['zero', 0]])(
    'brandId %s → the firm, exactly', async (_n, id) => {
      expect(await identity(world(), id)).toEqual(FIRM_IDENTITY);
    });

  test('a brand overrides every brandable field — and a RETIRED brand still does', async () => {
    expect(BRAND.active).toBe(0);
    expect(await identity(world(), 3)).toEqual({
      name: 'Mediation Center', postal_address: '1 Mediation Way, Troy, MI 48084', phone: '2487832000',
      email: 'hello@vmc.example', logo_url: 'https://vmc.example/logo.png', site_url: 'https://vmc.example/',
      public_url: 'https://vmc.example',
      sms_from: '2487832000', email_from: 'send@vmc.example',
      // never brandable (ruling 7): the firm's, whatever the brand
      attorney_name: FIRM_IDENTITY.attorney_name,
      debt_relief_statement: FIRM_IDENTITY.debt_relief_statement,
      ad_label: FIRM_IDENTITY.ad_label,
    });
  });

  // (the manage texts and fallback link fall back in tests/brandsBr2.manage.test.js)
  const FIELDS = ['name', 'phone', 'email', 'logo_url', 'site_url', 'postal_address', 'sms_from', 'email_from', 'public_url'];
  test.each(FIELDS)('%s falls back to the firm ALONE when the brand leaves it blank', async (field) => {
    const full = await identity(world(), 3);
    brandService.invalidate();
    const got = await identity(world({ brands: { 3: brandWithout(field) } }), 3);
    expect(got).toEqual({ ...full, [field]: FIRM_IDENTITY[field] });
  });

  test('a brand row cannot carry the unbrandable three even if a column of that name appeared', async () => {
    const sneaky = { ...BRAND, attorney_name: 'Not A Lawyer', debt_relief_statement: 'x', ad_label: 'y' };
    const got = await identity(world({ brands: { 3: sneaky } }), 3);
    expect([got.attorney_name, got.debt_relief_statement, got.ad_label])
      .toEqual([FIRM_IDENTITY.attorney_name, FIRM_IDENTITY.debt_relief_statement, FIRM_IDENTITY.ad_label]);
  });

  test('sendersFor: no brand = the settings read the send sites always made; a brand = its own', async () => {
    const db = world();
    expect(await brandService.sendersFor(db, { brandId: null })).toEqual({ sms_from: '2485550001', email_from: 'firm-sender@firm.example' });
    expect(db.settingsAsked).toEqual([['sms_default_from', 'email_default_from']]);
    expect(db.count(BRAND_ROW)).toBe(0);
    expect(await brandService.sendersFor(db, { brandId: null, email: false })).toEqual({ sms_from: '2485550001' });
    expect(db.settingsAsked[1]).toEqual(['sms_default_from']);

    const db2 = world();
    expect(await brandService.sendersFor(db2, { brandId: 3 })).toEqual({ sms_from: '2487832000', email_from: 'send@vmc.example' });
    expect(db2.settingsAsked).toEqual([]);         // nothing left to ask the firm for
    // the brand row is read through the cache: a second send and a resolver read add no query
    await brandService.sendersFor(db2, { brandId: 3 });
    await resolve({ db: db2, text: '{{firm.name}}', refs: { brand_id: 3 } });
    expect(db2.count(BRAND_ROW)).toBe(1);
  });

  test('sendersFor: each sender falls back alone', async () => {
    const db = world({ brands: { 3: brandWithout('sms_from') } });
    expect(await brandService.sendersFor(db, { brandId: 3 })).toEqual({ sms_from: '2485550001', email_from: 'send@vmc.example' });
    expect(db.settingsAsked).toEqual([['sms_default_from']]);
    brandService.invalidate();
    const db2 = world({ brands: { 3: brandWithout('email_from') } });
    expect(await brandService.sendersFor(db2, { brandId: 3 })).toEqual({ sms_from: '2487832000', email_from: 'firm-sender@firm.example' });
  });

  test('sendersFor: an unset firm sender stays unset (null), as the sites read it', async () => {
    const db = world({ settings: { ...SETTINGS, sms_default_from: null } });
    expect(await brandService.sendersFor(db, {})).toEqual({ sms_from: null, email_from: 'firm-sender@firm.example' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('resolver: {{firm.*}} is merged, {{brand.*}} is raw', () => {
  const ALL_FIRM = '{{firm.name}}|{{firm.phone}}|{{firm.email}}|{{firm.postal_address}}|{{firm.logo_url}}|{{firm.site_url}}|{{firm.public_url}}|{{firm.sms_from}}|{{firm.email_from}}|{{firm.attorney_name}}|{{firm.ad_label}}';
  const FIRM_OUT = 'Firm LLP|2485550100|office@firm.example|100 Main St, Springfield, MI 48000|https://firm.example/logo.png|https://firm.example|https://pub.firm.example|2485550001|firm-sender@firm.example|Ann Smith|Advertisement';
  const BRAND_OUT = 'Mediation Center|2487832000|hello@vmc.example|1 Mediation Way, Troy, MI 48084|https://vmc.example/logo.png|https://vmc.example/|https://vmc.example|2487832000|send@vmc.example|Ann Smith|Advertisement';

  test('the pseudo-table set', () => {
    expect(PSEUDO_TABLES).toEqual(['trigger_data', 'send', 'firm', 'setting', 'brand', 'staff']);
  });

  test('no brand anywhere → the firm\'s values', async () => {
    const r = await resolve({ db: world(), text: ALL_FIRM, refs: {} });
    expect(r).toEqual({ status: 'success', text: FIRM_OUT, unresolved: [] });
  });

  test('refs.appts on a branded appointment → the brand\'s; on the firm\'s own → the firm\'s', async () => {
    expect((await resolve({ db: world(), text: ALL_FIRM, refs: { appts: { appt_id: 700 } } })).text).toBe(BRAND_OUT);
    expect((await resolve({ db: world(), text: ALL_FIRM, refs: { appts: { appt_id: 701 } } })).text).toBe(FIRM_OUT);
  });

  test('refs.brand_id names the brand with no appts lookup; null means the firm, also with none', async () => {
    const db = world();
    expect((await resolve({ db, text: ALL_FIRM, refs: { brand_id: 3 } })).text).toBe(BRAND_OUT);
    expect(db.count(BRAND_LOOKUP)).toBe(0);
    // brand_id wins over the appointment's own stamp, in both directions
    const db2 = world();
    expect((await resolve({ db: db2, text: ALL_FIRM, refs: { brand_id: null, appts: { appt_id: 700 } } })).text).toBe(FIRM_OUT);
    expect((await resolve({ db: db2, text: ALL_FIRM, refs: { brand_id: 3, appts: { appt_id: 701 } } })).text).toBe(BRAND_OUT);
    expect(db2.count(BRAND_LOOKUP)).toBe(0);
  });

  test('a brand_id naming no row, and an appointment that does not exist → the firm', async () => {
    expect((await resolve({ db: world(), text: ALL_FIRM, refs: { brand_id: 999 } })).text).toBe(FIRM_OUT);
    expect((await resolve({ db: world(), text: ALL_FIRM, refs: { appts: { appt_id: 4040 } } })).text).toBe(FIRM_OUT);
  });

  test.each([
    ['name', 'Firm LLP'], ['phone', '2485550100'], ['email', 'office@firm.example'],
    ['postal_address', '100 Main St, Springfield, MI 48000'], ['logo_url', 'https://firm.example/logo.png'],
    ['site_url', 'https://firm.example'], ['public_url', 'https://pub.firm.example'],
    ['sms_from', '2485550001'], ['email_from', 'firm-sender@firm.example'],
  ])('firm.%s falls back alone when the brand leaves it blank; brand.%s is then unresolved', async (field, firmValue) => {
    const db = world({ brands: { 3: brandWithout(field) } });
    const r = await resolve({ db, text: `{{firm.${field}}}|{{firm.name}}|{{brand.${field}|default:NONE}}`, refs: { brand_id: 3 } });
    expect(r.text).toBe(`${firmValue}|${field === 'name' ? 'Firm LLP' : 'Mediation Center'}|NONE`);
  });

  test('brand.* serves the brand\'s own stored values, and only the listed fields', async () => {
    const text = '{{brand.name}}|{{brand.slug}}|{{brand.phone}}|{{brand.email}}|{{brand.logo_url}}|{{brand.site_url}}|{{brand.postal_address}}|{{brand.sms_from}}|{{brand.email_from}}|{{brand.public_url}}|{{brand.favicon_url}}|{{brand.accent_color}}';
    const r = await resolve({ db: world(), text, refs: { appts: { appt_id: 700 } } });
    expect(r.text).toBe('Mediation Center|vmc|2487832000|hello@vmc.example|https://vmc.example/logo.png|https://vmc.example/|1 Mediation Way, Troy, MI 48084|2487832000|send@vmc.example|https://vmc.example|https://vmc.example/favicon.ico|#8c52ff');
    // not a field of the namespace: the row's other columns never resolve
    const no = await resolve({ db: world(), text: '{{brand.manage_cancel_template}}{{brand.manage_fallback_url.url}}{{brand.id}}{{brand.active}}{{brand.attorney_name}}', refs: { brand_id: 3 } });
    expect(no.unresolved).toHaveLength(5);
  });

  test('no brand → every brand.* is unresolved, and |default: takes over', async () => {
    const r = await resolve({ db: world(), text: '{{brand.name}} / {{brand.sms_from|default:fallback}}', refs: { appts: { appt_id: 701 } } });
    expect(r.status).toBe('partial_success');
    expect(r.text).toBe('{{brand.name}} / fallback');
    expect(r.unresolved).toEqual(['{{brand.name}}']);
  });

  test('a caller-supplied refs.brand object cannot inject values, with or without a real brand', async () => {
    const evil = { name: 'INJECTED', sms_from: '9999999999' };
    const a = await resolve({ db: world(), text: '{{brand.name|default:none}}/{{brand.sms_from|default:none}}', refs: { brand: evil } });
    expect(a.text).toBe('none/none');
    const b = await resolve({ db: world(), text: '{{brand.name}}/{{brand.sms_from}}/{{firm.name}}', refs: { brand: evil, brand_id: 3 } });
    expect(b.text).toBe('Mediation Center/2487832000/Mediation Center');
  });

  test('escape modes apply to brand values like any other', async () => {
    const db = world({ brands: { 3: { ...BRAND, name: 'A & B "Mediation" <Co>' } } });
    const html = await resolve({ db, text: '{{firm.name}}', refs: { brand_id: 3 }, escape: 'html' });
    expect(html.text).toBe('A &amp; B &quot;Mediation&quot; &lt;Co&gt;');
    const json = await resolve({ db, text: JSON.stringify({ m: '{{brand.name}}' }), refs: { brand_id: 3 }, escape: 'json' });
    expect(JSON.parse(json.text).m).toBe('A & B "Mediation" <Co>');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('resolver: what a brand costs in queries', () => {
  test('no firm.* / brand.* placeholder → no brand lookup at all, whatever the refs', async () => {
    const db = world();
    const r = await resolve({ db, text: 'Hi {{contacts.contact_fname}} {{appts.appt_type}} {{trigger_data.x|default:-}}',
      refs: { contacts: { contact_id: 55 }, appts: { appt_id: 700 }, trigger_data: {} } });
    expect(r.text).toBe('Hi Dana Mediation -');
    expect(db.sql).toHaveLength(1);               // the resolver's own JOIN, nothing else
    expect(db.count(BRAND_LOOKUP) + db.count(BRAND_ROW) + db.count(SETTINGS_READ)).toBe(0);
  });

  test('a placeholder + refs.appts → exactly ONE appts lookup; unbranded stops there', async () => {
    const db = world();
    await resolve({ db, text: '{{firm.name}} {{brand.name|default:-}} {{firm.phone}}', refs: { appts: { appt_id: 701 } } });
    expect(db.sql).toEqual(['SELECT brand_id FROM appts WHERE appt_id = ? LIMIT 1']);
  });

  test('a branded appointment adds the brand row once, then serves it from the cache', async () => {
    const db = world();
    await resolve({ db, text: '{{firm.name}}', refs: { appts: { appt_id: 700 } } });
    expect(db.sql).toEqual(['SELECT brand_id FROM appts WHERE appt_id = ? LIMIT 1', 'SELECT * FROM brands WHERE id = ? LIMIT 1']);
    await resolve({ db, text: '{{firm.name}}', refs: { appts: { appt_id: 700 } } });
    expect(db.count(BRAND_LOOKUP)).toBe(2);
    expect(db.count(BRAND_ROW)).toBe(1);
  });

  test('no refs.appts and no refs.brand_id → no lookup: the firm, from memory, zero queries', async () => {
    const db = world();
    const r = await resolve({ db, text: '{{firm.name}} {{firm.logo_url}} {{firm.public_url}} {{brand.name|default:-}}', refs: { contacts: { contact_id: 55 } } });
    expect(r.text).toBe('Firm LLP https://firm.example/logo.png https://pub.firm.example -');
    expect(db.sql).toEqual([]);
  });

  test('refs.appts anchored on something other than appt_id is not an appointment id: no lookup', async () => {
    const db = world();
    await resolve({ db, text: '{{firm.name}}', refs: { appts: { appt_manage_token: 'x' } } });
    expect(db.sql).toEqual([]);
  });

  describe('the firm senders are the one settings read, made only when needed (D1)', () => {
    test('other firm.* fields, unbranded → 0 settings reads', async () => {
      const db = world();
      await resolve({ db, text: '{{firm.name}}{{firm.phone}}{{firm.email}}{{firm.site_url}}', refs: { brand_id: null } });
      expect(db.count(SETTINGS_READ)).toBe(0);
    });
    test('firm.sms_from with a brand that supplies it → 0 settings reads', async () => {
      const db = world();
      const r = await resolve({ db, text: '{{firm.sms_from}}', refs: { brand_id: 3 } });
      expect(r.text).toBe('2487832000');
      expect(db.count(SETTINGS_READ)).toBe(0);
    });
    test('firm.sms_from with no brand → 1 settings read, of that one key', async () => {
      const db = world();
      const r = await resolve({ db, text: '{{firm.sms_from}} {{firm.sms_from}}', refs: { brand_id: null } });
      expect(r.text).toBe('2485550001 2485550001');
      expect(db.settingsAsked).toEqual([['sms_default_from']]);
    });
    test('firm.sms_from with a brand that leaves it blank → 1 read; both senders named → still 1', async () => {
      const db = world({ brands: { 3: brandWithout('sms_from', 'email_from') } });
      await resolve({ db, text: '{{firm.sms_from}}{{firm.email_from}}', refs: { brand_id: 3 } });
      expect(db.settingsAsked).toEqual([['sms_default_from', 'email_default_from']]);
    });
    test('brand.sms_from alone never reads the firm setting', async () => {
      const db = world();
      await resolve({ db, text: '{{brand.sms_from|default:x}}', refs: { brand_id: null } });
      expect(db.count(SETTINGS_READ)).toBe(0);
    });
    test('{{firm.sms_from}} / {{firm.email_from}} equal the senders the send sites use, for every brand shape', async () => {
      for (const brands of [{}, { 3: BRAND }, { 3: brandWithout('sms_from') }, { 3: brandWithout('email_from') }, { 3: brandWithout('sms_from', 'email_from') }]) {
        for (const settings of [SETTINGS, { ...SETTINGS, sms_default_from: '2485557777', email_default_from: 'other@firm.example' }]) {
          brandService.invalidate();
          const db = world({ brands, settings });
          const site = await brandService.sendersFor(db, { brandId: 3 });
          const r = await resolve({ db, text: '{{firm.sms_from}}|{{firm.email_from}}', refs: { brand_id: 3 } });
          expect(r.text).toBe(`${site.sms_from}|${site.email_from}`);
        }
      }
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('REGRESSION resolver: a refs.firm snapshot wins untouched (campaigns)', () => {
  // The snapshot is firmValues()-shaped — what campaigns.send_snapshot holds.
  const snapshot = () => ({ ...require('../lib/complianceFooter').firmValues(), name: 'Snapshot & Co' });

  test('firm.* is the snapshot, byte for byte, and NOTHING is queried — even beside refs.appts and refs.brand_id', async () => {
    const db = world();
    const text = '<p>{{firm.name}} · {{firm.postal_address}} · {{firm.phone}} · {{firm.attorney_name}} · {{firm.ad_label}}</p>';
    const r = await resolve({ db, text, refs: { firm: snapshot(), appts: { appt_id: 700 }, brand_id: 3 }, strict: true, escape: 'html' });
    expect(r).toEqual({ status: 'success', unresolved: [],
      text: '<p>Snapshot &amp; Co · 100 Main St, Springfield, MI 48000 · 2485550100 · Ann Smith · Advertisement</p>' });
    expect(db.sql).toEqual([]);
  });

  test('the snapshot is not widened: a field it lacks is unresolved, not filled from the firm or a brand', async () => {
    const db = world();
    const r = await resolve({ db, text: '{{firm.sms_from}}{{firm.public_url}}{{firm.email}}', refs: { firm: snapshot(), brand_id: 3 } });
    expect(r.unresolved).toEqual(['{{firm.sms_from}}', '{{firm.public_url}}', '{{firm.email}}']);
    expect(db.sql).toEqual([]);
  });

  test('brand.* is unresolved on the snapshot path, with no lookup, whatever else the refs hold', async () => {
    const db = world();
    const r = await resolve({ db, text: '{{brand.name|default:none}} {{firm.name}}', refs: { firm: snapshot(), appts: { appt_id: 700 }, brand_id: 3 } });
    expect(r.text).toBe('none Snapshot & Co');
    expect(db.sql).toEqual([]);
  });

  test('the snapshot object is not written to', async () => {
    const snap = Object.freeze(snapshot());
    await resolve({ db: world(), text: '{{firm.name}}{{brand.name|default:-}}', refs: { firm: snap, brand_id: 3 } });
    expect(Object.keys(snap).sort()).toEqual(['ad_label', 'attorney_name', 'debt_relief_statement', 'name', 'phone', 'postal_address']);
  });
});

describe('REGRESSION resolver: an existing {{firm.*}} text reads only what it read before', () => {
  test('lib/complianceFooter.firmValues() is unchanged — the campaign snapshot shape', () => {
    expect(require('../lib/complianceFooter').firmValues()).toEqual({
      name: 'Firm LLP', postal_address: '100 Main St, Springfield, MI 48000', phone: '2485550100', attorney_name: 'Ann Smith',
      debt_relief_statement: 'We are a debt relief agency. We help people file for bankruptcy relief under the Bankruptcy Code.',
      ad_label: 'Advertisement',
    });
  });

  test('the six original fields, no refs: same text, no query, and no read of a setting they never read', async () => {
    const firmConfig = require('../lib/firmConfig');
    const asked = [];
    const cfg = jest.spyOn(firmConfig, 'cfg').mockImplementation((k) => { asked.push(k); return FIRM_CONFIG[k] ?? null; });
    const cfgList = jest.spyOn(firmConfig, 'cfgList');
    const db = world();
    const r = await resolve({ db, text: '{{firm.name}}|{{firm.postal_address}}|{{firm.phone}}|{{firm.attorney_name}}|{{firm.debt_relief_statement}}|{{firm.ad_label}}', refs: {} });
    cfg.mockRestore();
    expect(r.text).toBe('Firm LLP|100 Main St, Springfield, MI 48000|2485550100|Ann Smith|We are a debt relief agency. We help people file for bankruptcy relief under the Bankruptcy Code.|Advertisement');
    expect(db.sql).toEqual([]);
    expect(asked).not.toEqual(expect.arrayContaining(['firm_email']));
    expect(asked).not.toEqual(expect.arrayContaining(['fe-firm_logo_url']));
    expect(asked).not.toEqual(expect.arrayContaining(['fe-firm_site_url']));
    expect(cfgList).not.toHaveBeenCalled();        // publicUrl() was not computed
    cfgList.mockRestore();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('whitelist validators still refuse brand.* (and scanExpressionRefs reports it)', () => {
  test('scanExpressionRefs reports brand.* as a table ref, nested default included', () => {
    expect(scanExpressionRefs('{{brand.sms_from|default:{{users.default_phone}}}} {{firm.name}}').refs).toEqual([
      { table: 'brand', column: 'sms_from' }, { table: 'users', column: 'default_phone' }, { table: 'firm', column: 'name' },
    ]);
  });

  test('esign: an expression resolver naming brand.* (or firm.*) is refused at save', () => {
    const { validateExpressionResolver } = require('../services/esignPrefillService');
    const { ALLOWED_TABLES } = require('../services/resolverService');
    expect(ALLOWED_TABLES).not.toContain('brand');
    expect(() => validateExpressionResolver('{{brand.name}}')).toThrow(/table "brand", which is not resolvable/);
    expect(() => validateExpressionResolver('{{contacts.contact_fname|default:{{brand.name}}}}')).toThrow(/table "brand"/);
    expect(() => validateExpressionResolver('{{firm.name}}')).toThrow(/table "firm"/);
    expect(validateExpressionResolver('{{contacts.contact_fname}}')).toEqual([{ table: 'contacts', column: 'contact_fname' }]);
  });

  test('portal cards: brand.* (and firm.*) are outside PORTAL_FIELD_WHITELIST', () => {
    const engine = require('../lib/portalCardEngine');
    for (const key of engine.PORTAL_FIELD_WHITELIST) expect(key.startsWith('brand.') || key.startsWith('firm.')).toBe(false);
    expect(engine._scanTemplateViolations('Hi {{contacts.contact_fname}} from {{brand.name}} / {{firm.name|default:{{brand.phone}}}}'))
      .toEqual(['brand.name', 'firm.name', 'brand.phone']);
    expect(engine._scanTemplateViolations('Hi {{contacts.contact_fname}}')).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('the sequence path: a step\'s `from` is resolved by executeStep with refs.appts', () => {
  const { executeStep } = require('../lib/sequenceEngine');
  const NESTED = '{{brand.sms_from|default:{{users.default_phone}}}}';

  // The engine statements, as tests/sequenceEngine.dispatchAndEscape.test.js
  // interprets them; everything else falls through to the world (which throws
  // on a statement it does not know).
  function engineWorld({ triggerData, stepConfig, brands = { 3: BRAND } }) {
    const enrollment = { id: 7, template_id: 30, template_version: 3, status: 'active', contact_id: 55, current_step: 1, total_steps: 1,
      trigger_data: JSON.stringify(triggerData), template_condition: null, _tv_version: 3, template_name: 'Reminders', template_type: 'pre_appt' };
    const step = { id: 1000, template_id: 30, version: 3, step_number: 1, action_type: 'sms', timing: JSON.stringify({ type: 'immediate' }),
      action_config: JSON.stringify(stepConfig), condition: null, fire_guard: null, error_policy: null };
    const logs = [];
    const extra = [
      [/^SELECT e\.\*, tv\.template_condition AS template_condition, tv\.version AS _tv_version, t\.name AS template_name, t\.type AS template_type FROM sequence_enrollments e JOIN sequence_templates t ON t\.id = e\.template_id LEFT JOIN sequence_template_versions tv ON tv\.template_id = e\.template_id AND tv\.version = e\.template_version WHERE e\.id = \?$/,
        () => [[{ ...enrollment }]]],
      [/^SELECT \* FROM sequence_steps WHERE template_id = \? AND version = \? AND step_number = \?$/,
        ([, , n]) => [n === 1 ? [{ ...step }] : []]],
      [/^SELECT scheduled_time FROM scheduled_jobs WHERE sequence_enrollment_id = \? AND JSON_UNQUOTE\(JSON_EXTRACT\(data, '\$\.stepNumber'\)\) = \? ORDER BY id DESC LIMIT 1$/,
        () => [[]]],
      [/^INSERT INTO sequence_step_log \(/, (p) => { logs.push(p); return [{ insertId: 100 + logs.length }]; }],
      [/^UPDATE sequence_enrollments SET /, () => [{ affectedRows: 1 }]],
    ];
    const db = world({ extra, brands });
    db.logs = logs;
    return db;
  }

  const stepConfig = { from: NESTED, to: '{{contacts.contact_phone}}', message: 'Hi {{contacts.contact_fname}} — {{firm.name}}' };
  const sent = () => {
    expect(executeJob).toHaveBeenCalledTimes(1);
    return executeJob.mock.calls[0][0].data;
  };

  test('branded appointment → the brand\'s line, and {{firm.name}} is the brand\'s', async () => {
    const db = engineWorld({ triggerData: { appt_id: 700, appt_with: 9 }, stepConfig });
    const out = await executeStep(db, 7, 1000, 1);
    expect(out.status).toBe('sent');
    expect(sent()).toMatchObject({ from: '2487832000', to: '3135550155', message: 'Hi Dana — Mediation Center' });
    expect(db.count(BRAND_LOOKUP)).toBe(1);        // refs.appts came from trigger_data.appt_id
  });

  test('unbranded appointment → the provider\'s line (the default branch), firm name', async () => {
    const db = engineWorld({ triggerData: { appt_id: 701, appt_with: 9 }, stepConfig });
    await executeStep(db, 7, 1000, 1);
    expect(sent()).toMatchObject({ from: '2485550909', to: '3135550155', message: 'Hi Dana — Firm LLP' });
  });

  test('a brand with no line of its own → the provider\'s line too', async () => {
    const db = engineWorld({ triggerData: { appt_id: 700, appt_with: 9 }, stepConfig, brands: { 3: brandWithout('sms_from') } });
    await executeStep(db, 7, 1000, 1);
    expect(sent()).toMatchObject({ from: '2485550909', message: 'Hi Dana — Mediation Center' });
  });

  test('an enrollment with no appointment → no lookup; the default branch', async () => {
    const db = engineWorld({ triggerData: { user: 9 }, stepConfig });
    await executeStep(db, 7, 1000, 1);
    expect(sent()).toMatchObject({ from: '2485550909', message: 'Hi Dana — Firm LLP' });
    expect(db.count(BRAND_LOOKUP)).toBe(0);
  });

  test('REGRESSION a step with no firm.* / brand.* placeholder issues no brand statement', async () => {
    const db = engineWorld({ triggerData: { appt_id: 700, appt_with: 9 },
      stepConfig: { from: '{{users.default_phone}}', to: '{{contacts.contact_phone}}', message: 'Hi {{contacts.contact_fname}}' } });
    await executeStep(db, 7, 1000, 1);
    expect(sent()).toMatchObject({ from: '2485550909', to: '3135550155', message: 'Hi Dana' });
    expect(db.count(BRAND_LOOKUP) + db.count(BRAND_ROW) + db.count(SETTINGS_READ)).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('send site: the booking confirmation (routes/booking.js fireSideEffects)', () => {
  const { fireSideEffects } = require('../routes/booking')._test;
  const view = (o = {}) => ({ slug: 'consult', title: 'Free consult', confirm_sms: 1, confirm_email: 1, brand_id: null,
    confirm_template: 'Hi {{contacts.contact_fname}}, your {{appts.appt_type}} is booked.', ...o });
  const fire = async (db, v, apptId) => {
    fireSideEffects(db, v, { apptId, contactId: 55, providerId: 9, start: '2027-03-01 10:00' });
    await settle(() => emailService.sendEmail.mock.calls.length > 0);
  };

  test('REGRESSION no brand: the firm senders, the same text, the same three statements', async () => {
    const db = world();
    await fire(db, view(), 701);
    expect(phoneService.sendSms.mock.calls).toEqual([[db, '2485550001', '3135550155', 'Hi Dana, your Consult is booked.', { sentBy: 0, purpose: 'reply' }]]);
    expect(emailService.sendEmail.mock.calls).toEqual([[db, {
      from: 'firm-sender@firm.example', to: 'dana@example.com', subject: 'Free consult', text: 'Hi Dana, your Consult is booked.', sent_by: 0, purpose: 'reply' }]]);
    expect(db.sql).toEqual([
      'SELECT `contacts`.`contact_id` AS `contacts__contact_id`, `contacts`.`contact_fname` AS `contacts__contact_fname`, `appts`.`appt_id` AS `appts__appt_id`, `appts`.`appt_type` AS `appts__appt_type` FROM `contacts` LEFT JOIN `appts` ON `appts`.`appt_id` = ? WHERE `contacts`.`contact_id` = ? LIMIT 1',
      'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)',
      'SELECT contact_phone, contact_email FROM contacts WHERE contact_id = ?',
    ]);
    expect(db.settingsAsked).toEqual([['sms_default_from', 'email_default_from']]);
  });

  test('REGRESSION a view row with no brand_id key at all (a pre-BR1 shape) behaves the same', async () => {
    const db = world();
    const v = view(); delete v.brand_id;
    await fire(db, v, 701);
    expect(phoneService.sendSms.mock.calls[0][1]).toBe('2485550001');
    expect(emailService.sendEmail.mock.calls[0][1].from).toBe('firm-sender@firm.example');
  });

  test('the view\'s brand: its senders, and the template sees it', async () => {
    const db = world();
    await fire(db, view({ brand_id: 3, confirm_template: '{{firm.name}}: hi {{contacts.contact_fname}} — manage at {{firm.public_url}}/m/x, call {{firm.phone|phone}} ({{brand.slug}})' }), 700);
    const text = 'Mediation Center: hi Dana — manage at https://vmc.example/m/x, call (248) 783-2000 (vmc)';
    expect(phoneService.sendSms.mock.calls).toEqual([[db, '2487832000', '3135550155', text, { sentBy: 0, purpose: 'reply' }]]);
    expect(emailService.sendEmail.mock.calls[0][1]).toMatchObject({ from: 'send@vmc.example', text });
    expect(db.count(BRAND_LOOKUP)).toBe(0);        // the view names the brand; no appts lookup
  });

  test('the brand comes from the VIEW, not from a lookup of the appointment', async () => {
    // appt 700 is stamped with brand 3 in the fixture; an unbranded view must not pick that up.
    const db = world();
    await fire(db, view({ confirm_template: '{{firm.name}}' }), 700);
    expect(phoneService.sendSms.mock.calls[0].slice(1)).toEqual(['2485550001', '3135550155', 'Firm LLP', { sentBy: 0, purpose: 'reply' }]);
  });

  test.each([
    ['a template that names the brand', '{{firm.name}}: hi {{contacts.contact_fname}}'],
    ['a template with no firm / brand placeholder', 'Hi {{contacts.contact_fname}}, you are booked.'],
  ])('the brand row cannot be read (%s): an alert, and NOTHING goes out from the firm\'s line', async (_n, confirm_template) => {
    const db = world({ extra: [[BRAND_ROW, () => { throw new Error('connection lost'); }]] });
    fireSideEffects(db, view({ brand_id: 3, confirm_template }), { apptId: 700, contactId: 55, providerId: 9, start: '2027-03-01 10:00' });
    await settle(() => alert.mock.calls.length > 0);
    expect(alert.mock.calls).toEqual([[db, expect.objectContaining({
      kind: 'booking_confirm_failed', severity: 'error', group_key: 'booking_confirm:consult',
      message: 'view=consult appt=700 contact=55: connection lost' })]]);
    await settle(() => false, 20);                 // give a stray send every chance to happen
    expect(phoneService.sendSms).not.toHaveBeenCalled();
    expect(emailService.sendEmail).not.toHaveBeenCalled();
    expect(db.settingsAsked).toEqual([]);          // the firm senders were never even read
  });

  test.each([['sms_from', '2485550001', 'send@vmc.example'], ['email_from', '2487832000', 'firm-sender@firm.example']])(
    'a brand without %s: that sender alone is the firm\'s', async (field, smsFrom, emailFrom) => {
      const db = world({ brands: { 3: brandWithout(field) } });
      await fire(db, view({ brand_id: 3 }), 700);
      expect(phoneService.sendSms.mock.calls[0][1]).toBe(smsFrom);
      expect(emailService.sendEmail.mock.calls[0][1].from).toBe(emailFrom);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('send site: the staff confirmation (services/apptService.js sendApptConfirmation)', () => {
  const apptService = require('../services/apptService');
  const send = async (db, apptId, message, extra = {}) => {
    await apptService._sendApptConfirmation(db, { contactId: 55, apptId, sms: true, email: true, message, ...extra });
    await settle(() => emailService.sendEmail.mock.calls.length > 0, 20);
  };

  test('REGRESSION no brand: the firm senders, the same text; the ONE new statement is the brand lookup', async () => {
    const db = world();
    await send(db, 701, 'Hi {{contacts.contact_fname}}, see you for your {{appts.appt_type}}.', { subject: 'Your visit' });
    expect(phoneService.sendSms.mock.calls).toEqual([[db, '2485550001', '3135550155', 'Hi Dana, see you for your Consult.', { sentBy: 0, purpose: 'reply' }]]);
    expect(emailService.sendEmail.mock.calls).toEqual([[db, {
      from: 'firm-sender@firm.example', to: 'dana@example.com', subject: 'Your visit', text: 'Hi Dana, see you for your Consult.', sent_by: 0, purpose: 'reply' }]]);
    // Before brands: the resolver's JOIN, the settings read, the contact read.
    expect(db.sql.filter((s) => !BRAND_LOOKUP.test(s))).toEqual([
      'SELECT `contacts`.`contact_id` AS `contacts__contact_id`, `contacts`.`contact_fname` AS `contacts__contact_fname`, `appts`.`appt_id` AS `appts__appt_id`, `appts`.`appt_type` AS `appts__appt_type` FROM `contacts` LEFT JOIN `appts` ON `appts`.`appt_id` = ? WHERE `contacts`.`contact_id` = ? LIMIT 1',
      'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)',
      'SELECT contact_phone, contact_email FROM contacts WHERE contact_id = ?',
    ]);
    expect(db.settingsAsked).toEqual([['sms_default_from', 'email_default_from']]);
  });

  test('exactly one brand lookup per confirmation — the template never adds a second', async () => {
    const db = world();
    await send(db, 700, '{{firm.name}} {{brand.name}} {{firm.sms_from}}');
    expect(db.count(BRAND_LOOKUP)).toBe(1);
  });

  test('the appointment\'s brand: its senders, and the message sees it', async () => {
    const db = world();
    await send(db, 700, 'From {{firm.name}}: hi {{contacts.contact_fname}}. Reply to {{firm.sms_from|phone}}.');
    const text = 'From Mediation Center: hi Dana. Reply to (248) 783-2000.';
    expect(phoneService.sendSms.mock.calls).toEqual([[db, '2487832000', '3135550155', text, { sentBy: 0, purpose: 'reply' }]]);
    expect(emailService.sendEmail.mock.calls[0][1]).toMatchObject({ from: 'send@vmc.example', subject: 'Appointment Confirmation', text });
  });

  test.each([['sms_from', '2485550001', 'send@vmc.example'], ['email_from', '2487832000', 'firm-sender@firm.example']])(
    'a brand without %s: that sender alone is the firm\'s', async (field, smsFrom, emailFrom) => {
      const db = world({ brands: { 3: brandWithout(field) } });
      await send(db, 700, 'hello');
      expect(phoneService.sendSms.mock.calls[0][1]).toBe(smsFrom);
      expect(emailService.sendEmail.mock.calls[0][1].from).toBe(emailFrom);
    });

  test('an appointment that does not exist → the firm (as before brands)', async () => {
    const db = world();
    await send(db, 4040, 'hello');
    expect(phoneService.sendSms.mock.calls[0][1]).toBe('2485550001');
  });

  test('a failed brand lookup sends NOTHING — never a branded client\'s message from the firm line', async () => {
    const boom = [[BRAND_LOOKUP, () => { throw new Error('connection lost'); }]];
    const db = world({ extra: boom });
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    await send(db, 700, 'hello');
    expect(phoneService.sendSms).not.toHaveBeenCalled();
    expect(emailService.sendEmail).not.toHaveBeenCalled();
    expect(err.mock.calls[0].join(' ')).toMatch(/Confirmation settings\/contact lookup failed: connection lost/);
    err.mockRestore();
    expect(alert.mock.calls).toEqual([[db, {
      source: 'app', kind: 'appt_confirm_failed', severity: 'error', group_key: 'appt_confirm_failed',
      title: 'Appointment confirmation was not sent',
      message: 'appt=700 contact=55: connection lost\nNo text or email went out. Send the confirmation by hand.' }]]);
  });

  test('the brand ROW cannot be read: the same — an alert, nothing from the firm line', async () => {
    const db = world({ extra: [[BRAND_ROW, () => { throw new Error('connection lost'); }]] });
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    await send(db, 700, 'hello');
    err.mockRestore();
    expect(phoneService.sendSms).not.toHaveBeenCalled();
    expect(emailService.sendEmail).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][1]).toMatchObject({ kind: 'appt_confirm_failed', severity: 'error' });
    expect(db.settingsAsked).toEqual([]);
  });

  test('a confirmation that goes out raises no alert', async () => {
    const db = world();
    await send(db, 700, 'hello');
    expect(phoneService.sendSms).toHaveBeenCalledTimes(1);
    expect(alert).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('the sequence editor\'s placeholder reference lists both families', () => {
  test('one row each for {{firm.X}} and {{brand.X}}, with the sender idiom', () => {
    const html = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'automation', 'sequences.html'), 'utf8');
    expect(html.match(/<tr><td><code>\{\{firm\.X\}\}<\/code><\/td>/g)).toHaveLength(1);
    expect(html.match(/<tr><td><code>\{\{brand\.X\}\}<\/code><\/td>/g)).toHaveLength(1);
    expect(html).toContain('<code>{{brand.sms_from|default:{{users.default_phone}}}}</code>');
    // every field the panel names for firm.* is one the resolver serves
    const row = /<tr><td><code>\{\{firm\.X\}\}<\/code>[\s\S]*?<\/tr>/.exec(html)[0];
    const named = [...row.matchAll(/<code>([a-z_]+)<\/code>/g)].map((m) => m[1]);
    expect(named).toEqual(['name', 'phone', 'email', 'postal_address', 'logo_url', 'site_url', 'public_url', 'sms_from', 'email_from']);
    const merged = brandService.mergeTemplateIdentity(null);
    for (const f of named.filter((n) => !/_from$/.test(n))) expect(merged).toHaveProperty(f);
  });
});
