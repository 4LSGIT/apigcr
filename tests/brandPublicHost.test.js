/**
 * A brand's Public URL must be on a host this firm's pages are served on
 * (general-CRM, client-facing defects 3): client links are written on it
 * ({{firm.public_url}}/m/…), and another site cannot answer them. Runs
 * brandService.create / update with the real lib/publicHosts (seeded in
 * memory) over a database stub that keeps one brands row.
 */
process.env.APP_URL = 'https://app.firm.example';

const brandService = require('../services/brandService');
const publicHosts = require('../lib/publicHosts');
const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');

const HOSTS = [
  { id: 1, hostname: 'firm.example', is_primary: 1, redirect_to_primary: 0 },
  { id: 2, hostname: 'www.firm.example', is_primary: 0, redirect_to_primary: 1 },
  { id: 3, hostname: 'brand.example', is_primary: 1, redirect_to_primary: 0, brand_id: 7 },
  { id: 4, hostname: 'firm.yisracase.example', role: 'app' },
  { id: 5, hostname: 'portal.firm.example', role: 'portal' },
];

function db(stored = {}) {
  const row = { id: 7, slug: 'b', name: 'B', active: 1, staff_user: null, public_url: null, ...stored };
  const writes = [];
  return {
    writes, row,
    query: async (sql, params) => {
      if (/^INSERT INTO brands/.test(sql)) { writes.push(sql); return [{ insertId: 7 }]; }
      if (/^UPDATE brands SET/.test(sql)) { writes.push(sql); return [{ affectedRows: 1 }]; }
      if (/SELECT public_url FROM brands WHERE id = \?/.test(sql)) return [[{ public_url: row.public_url }]];
      if (/FROM brands/.test(sql)) return [[row]];
      return [[]];
    },
  };
}
const refusal = { status: 400, message: expect.stringMatching(/^Address for client links must be one of this firm's own addresses/) };

beforeEach(() => seedPublicHosts(HOSTS));
afterAll(() => resetPublicHosts());

describe('create', () => {
  test.each([
    ['the firm\'s primary public host', 'https://firm.example'], ['a secondary one', 'https://www.firm.example/'],
    ['the brand\'s own host', 'https://brand.example'], ['an app host', 'https://firm.yisracase.example'],
    ['the firm\'s app address', 'https://app.firm.example'], ['a host in capitals', 'https://FIRM.example'],
    ['blank', ''], ['null', null],
  ])('%s is accepted', async (_, public_url) => {
    const d = db();
    await brandService.create(d, { slug: 'b', name: 'B', public_url }, 6);
    expect(d.writes).toHaveLength(1);
  });

  test.each([
    ['another site', 'https://elsewhere.example'], ['a look-alike', 'https://firm.example.evil.test'],
    ['a subdomain nobody added', 'https://shop.firm.example'], ['a portal host', 'https://portal.firm.example'],
    ['the firm\'s host on another port', 'https://firm.example:8443'],
  ])('%s is refused, and nothing is written', async (_, public_url) => {
    const d = db();
    await expect(brandService.create(d, { slug: 'b', name: 'B', public_url }, 6)).rejects.toMatchObject(refusal);
    expect(d.writes).toEqual([]);
  });

  test('the refusal names the addresses that would be accepted', async () => {
    await expect(brandService.create(db(), { slug: 'b', name: 'B', public_url: 'https://elsewhere.example' }, 6)).rejects.toMatchObject({
      message: 'Address for client links must be one of this firm\'s own addresses (https://firm.example, https://www.firm.example, https://brand.example, https://firm.yisracase.example, https://app.firm.example), or blank. Booking, manage and video links are written on it, and another site cannot answer them. The brand\'s own website goes in Website.',
    });
  });

  test('the host list is waited for: a cold list that loads is not read as empty', async () => {
    resetPublicHosts();
    let asked = 0;
    publicHosts._test({ db: { query: async () => { asked++; await new Promise((r) => setTimeout(r, 30)); return [HOSTS.map((h) => ({ role: 'public', status: 'active', brand_id: null, ...h }))]; } } });
    const d = db();
    await brandService.create(d, { slug: 'b', name: 'B', public_url: 'https://www.firm.example' }, 6);
    expect(asked).toBe(1);
    expect(d.writes).toHaveLength(1);
  });

  test('a firm with no host rows: only its app address, and the refusal says so', async () => {
    seedPublicHosts('');
    const d = db();
    await brandService.create(d, { slug: 'b', name: 'B', public_url: 'https://app.firm.example' }, 6);
    expect(d.writes).toHaveLength(1);
    await expect(brandService.create(db(), { slug: 'b', name: 'B', public_url: 'https://firm.example' }, 6)).rejects.toMatchObject({
      message: expect.stringContaining('(https://app.firm.example), or blank.'),
    });
  });
});

test('the check itself: no address is no question, whatever the brand held, and no host list is read', async () => {
  resetPublicHosts();
  publicHosts._test({ db: { query: async () => { throw new Error('the host list was read'); } } });
  await expect(brandService._test.assertPublicHost({ public_url: null }, 'https://old-site.example')).resolves.toBeUndefined();
  await expect(brandService._test.assertPublicHost({}, 'https://old-site.example')).resolves.toBeUndefined();
});

describe('update', () => {
  test('a new outside address is refused; an accepted one is written', async () => {
    const d = db();
    await expect(brandService.update(d, 7, { public_url: 'https://elsewhere.example' }, 6)).rejects.toMatchObject(refusal);
    expect(d.writes).toEqual([]);
    await brandService.update(d, 7, { public_url: 'https://brand.example' }, 6);
    expect(d.writes).toHaveLength(1);
  });

  test('the address the brand already holds is kept as it is, with the rest of the form', async () => {
    const d = db({ public_url: 'https://old-site.example' });
    await brandService.update(d, 7, { name: 'B2', public_url: 'https://old-site.example/' }, 6);
    expect(d.writes).toHaveLength(1);
    await expect(brandService.update(d, 7, { public_url: 'https://other-site.example' }, 6)).rejects.toMatchObject(refusal);
    expect(d.writes).toHaveLength(1);
  });

  test('clearing it, and an update that does not name it, read no host list', async () => {
    resetPublicHosts();
    publicHosts._test({ db: { query: async () => { throw new Error('the host list was read'); } } });
    const d = db({ public_url: 'https://old-site.example' });
    await brandService.update(d, 7, { public_url: '' }, 6);
    await brandService.update(d, 7, { name: 'B3' }, 6);
    expect(d.writes).toHaveLength(2);
  });
});
