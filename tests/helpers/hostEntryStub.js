// tests/helpers/hostEntryStub.js
//
/**
 * lib/frontDoor.js with the request ENTRY replaced, for the chain suites that
 * are about what FOLLOWS the entry — the ambient through the body parsers, a
 * tenant's tokens, keys, ticks, health — and need a request to arrive as a
 * second registry tenant that has no database, no registry row and no host.
 *
 * Until T8c those suites mocked lib/tenant's resolveHost to answer the second
 * tenant for ONE made-up host. There is no resolveHost any more: which tenant
 * a request is entered as is lib/frontDoor.js's tenantVerdict, and a jest
 * request can reach a non-implicit tenant only through the door (a mode, the
 * secret, a tenant_hosts row) or as a proven loopback call. The entry itself
 * is proven on the REAL code in tests/tenantEntry.test.js and
 * tests/tenantEntry.stack.test.js. Here it is a stub with the old line's
 * rule, so these suites keep saying what they said:
 *
 *   tenantEntry()   enter(second tenant) when lib/frontDoor.hostOf(req) is
 *                   `secondHost`, else enter(the implicit tenant)
 *   middleware()    the REAL gate, told no request is loopback — every jest
 *                   request arrives over loopback, and with two tenant
 *                   objects the real gate refuses a loopback call that names
 *                   no tenant (the self-call rule)
 *
 * Use (the factory is hoisted; require inside it):
 *   jest.mock('../lib/frontDoor', () => require('./helpers/hostEntryStub')());
 */
'use strict';

module.exports = function frontDoorWithHostEntry({ secondHost = 'tenant-two.test', secondId = 2, onResolve } = {}) {
  const real = jest.requireActual('../../lib/frontDoor');
  return {
    ...real,
    middleware: (opts = {}) => real.middleware({ loopback: () => false, ...opts }),
    tenantEntry: () => function stubbedEntry(req, res, enter) {
      const tenant = require('../../lib/tenant');
      const host = real.hostOf(req);
      if (onResolve) onResolve(host);
      enter(host === secondHost ? tenant.byId(secondId) : tenant.implicit());
    },
  };
};
