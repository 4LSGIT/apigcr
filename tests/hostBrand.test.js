// tests/hostBrand.test.js
//
/**
 * lib/hostBrand.js — whose host a request came for (hosts-routes S4d): the
 * brand of an active PUBLIC or PORTAL row, else null; never a throw. The
 * real lib/publicHosts.js (seeded) and the real lib/frontDoor.js (mode off:
 * x-original-host, else the request's hostname).
 *
 * Mutation-checked (S4d-1 report).
 */
'use strict';

const firmConfig = require('../lib/firmConfig');
const frontDoor = require('../lib/frontDoor');
const publicHosts = require('../lib/publicHosts');
const { hostBrand } = require('../lib/hostBrand');
const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');

const HOSTS = [
  { id: 1, hostname: 'firm.example', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: null },
  { id: 2, hostname: 'vmc.example', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: 3 },
  { id: 3, hostname: 'portal.vmc.example', role: 'portal', is_primary: 0, redirect_to_primary: 0, brand_id: 3 },
  { id: 4, hostname: 'portal.firm.example', role: 'portal', is_primary: 0, redirect_to_primary: 0, brand_id: null },
  { id: 5, hostname: 'portal.other.example', role: 'portal', is_primary: 0, redirect_to_primary: 0, brand_id: '9' },
  { id: 6, hostname: 'staff.vmc.example', role: 'app', is_primary: 0, redirect_to_primary: 0, brand_id: 3 },
  { id: 7, hostname: 'api.vmc.example', role: 'api', is_primary: 0, redirect_to_primary: 0, brand_id: 3 },
];
const settingsDb = { query: async () => [[]] };
const reqFor = (host, headers = {}) => ({ headers: { host, ...headers }, hostname: String(host || '').replace(/:\d+$/, '') });

beforeAll(async () => {
  delete process.env.FRONT_DOOR_MODE;
  firmConfig._test({ db: settingsDb, resetCache: true });
  await firmConfig.prime();
});
afterAll(() => { firmConfig._test({ db: null, resetCache: true }); resetPublicHosts(); });
beforeEach(() => { seedPublicHosts(HOSTS); frontDoor._test({ reset: true }); });
afterEach(() => jest.restoreAllMocks());

test('the module exports the one function', () => {
  expect(Object.keys(require('../lib/hostBrand'))).toEqual(['hostBrand']);
});

test.each([
  ['a brand\'s public host', 'vmc.example', { brand_id: 3 }],
  ['a brand\'s public host, upper case with a port', 'VMC.example:443', { brand_id: 3 }],
  ['a brand\'s portal host', 'portal.vmc.example', { brand_id: 3 }],
  ['another brand\'s portal host (no public host of its own)', 'portal.other.example', { brand_id: 9 }],
  ['the firm\'s public host', 'firm.example', null],
  ['the firm\'s own portal host', 'portal.firm.example', null],
  ['an app row, even one that carries a brand', 'staff.vmc.example', null],
  ['a row of another role', 'api.vmc.example', null],
  ['a host that is no row', 'nobody.example', null],
  ['a name that only ends like a brand\'s', 'evil-vmc.example', null],
  ['no host at all', '', null],
])('%s', (_n, host, want) => {
  expect(hostBrand(reqFor(host))).toEqual(want);
});

test('the host is the one lib/frontDoor reads: x-original-host first in mode off', () => {
  expect(hostBrand(reqFor('app.example', { 'x-original-host': 'portal.vmc.example' }))).toEqual({ brand_id: 3 });
  expect(hostBrand(reqFor('portal.vmc.example', { 'x-original-host': 'firm.example' }))).toBeNull();
  const spy = jest.spyOn(frontDoor, 'hostOf').mockReturnValue('vmc.example');
  expect(hostBrand(reqFor('nobody.example'))).toEqual({ brand_id: 3 });
  expect(spy).toHaveBeenCalledTimes(1);
});

test('no host list yet: null', () => {
  resetPublicHosts();
  expect(hostBrand(reqFor('vmc.example'))).toBeNull();
});

test.each([
  ['the host list throws', () => jest.spyOn(publicHosts, 'brandOfHost').mockImplementation(() => { throw new Error('hosts-boom'); })],
  ['the front door throws', () => jest.spyOn(frontDoor, 'hostOf').mockImplementation(() => { throw new Error('door-boom'); })],
])('%s: null, never a throw', (_n, arm) => {
  arm();
  expect(hostBrand(reqFor('vmc.example'))).toBeNull();
});

test('a request that is not one: null, never a throw', () => {
  for (const bad of [undefined, null, {}, { headers: null }]) expect(hostBrand(bad)).toBeNull();
});

test('routes/manage.js uses this one, not a copy of its own', () => {
  const src = require('fs').readFileSync(require.resolve('../routes/manage'), 'utf8');
  expect(src).toMatch(/const \{ hostBrand \} = require\('\.\.\/lib\/hostBrand'\);/);
  expect(src).not.toMatch(/function hostBrand\(/);
  expect(src).not.toMatch(/\.brandOf\(/);
});
