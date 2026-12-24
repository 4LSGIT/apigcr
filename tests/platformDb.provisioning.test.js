// tests/platformDb.provisioning.test.js
//
/**
 * Tenancy T8d-3 lane C — lib/platformDb.js about(): "no tenant is known" may
 * be told to the sink in full only while this process has made exactly ONE
 * tenant object — the count lib/tenant.js currentOrOnly() uses — not while
 * one tenant is LIVE. A second row that is still 'provisioning' is not in
 * tenant.all(), and every other no-ambient reader already refuses to guess.
 *
 * Its own file: a registry cannot forget a tenant, and tests/platformDb.test.js
 * needs its first tenant-2 to be a live one.
 * Mutation-checked by jest exit code (T8d-3 lane C report).
 *
 * Run: npx jest tests/platformDb.provisioning.test.js
 */
'use strict';

jest.mock('../startup/db', () => ({ __pool: 'main' }));
jest.mock('../lib/alerting', () => ({ alert: jest.fn() }));

const tenant = require('../lib/tenant');
const platform = require('../lib/platformDb');
const { alert } = require('../lib/alerting');

test('a second tenant that is only provisioning: nobody\'s fault is a code on the sink, as currentOrOnly already refuses', () => {
  expect(platform.about(null)).toEqual({ full: true, tenantId: null });
  const two = tenant._test({ add: { id: 2, slug: 'second-firm', record: { status: 'provisioning' } } });
  expect(tenant.all().map((t) => t.id)).toEqual([1]);            // not live…
  expect(tenant.soleOrNull()).toBeNull();                        // …but there is something to choose between
  expect(() => tenant.currentOrOnly('test')).toThrow(/No tenant in context/);
  expect(platform.about(null)).toEqual({ full: false, tenantId: null });
  expect(platform.about(undefined)).toEqual({ full: false, tenantId: null });
  expect(platform.about(tenant.implicit())).toEqual({ full: true, tenantId: 1 });
  expect(platform.about(two)).toEqual({ full: false, tenantId: 2 });

  const err = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const sink = { __pool: 'sink' };
    platform.raise(null, { kind: 'k', title: 'text' }, { kind: 'k', title: 'code' }, { platformDb: () => sink, getDb: jest.fn() });
    expect(alert.mock.calls).toEqual([[sink, { kind: 'k', title: 'code' }]]);
  } finally { err.mockRestore(); }
});
