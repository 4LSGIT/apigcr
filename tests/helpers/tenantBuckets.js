// tests/helpers/tenantBuckets.js
//
// For suites that reach the real bucket readers (services/storageService.js,
// services/commsArchiveService.js). Those ask lib/tenantDb.js
// uploadsBucketFor / archiveBucketFor: the platform registry's name for the
// tenant the code works for, asked STRICTLY — no ambient tenant is NO_TENANT,
// even in a process that holds one tenant. Production code always has one (a
// request enters it in server.js, a tick in lib/tickFanOut.js); a suite that
// calls a service from where the test stands has none, and env
// COMMS_ARCHIVE_BUCKET / GCS_BUCKET set after lib/tenant.js loaded is not read.
// So a suite gives the tenant its name through the registry's own test seam,
// and runs its code inside the tenant, with these.
'use strict';

const tenant = require('../../lib/tenant');

/** Put one bucket name (field: 'uploadsBucket' | 'archiveBucket' | 'docBucket') on a tenant's record; null = it has none. */
function setBucket(field, name, t = tenant.implicit()) {
  const rec = tenant.record(t) || {};
  tenant._test({ setRecord: [t, { ...rec, [field]: name }] });
}

/** jest's `test`, every body run inside tenant `t` (default: the implicit one). */
function testsIn(t = tenant.implicit(), base = global.test) {
  const wrap = (fn) => (typeof fn !== 'function' ? fn : function wrapped(...args) { return tenant.run(t, () => fn.apply(this, args)); });
  const out = (name, fn, ms) => base(name, wrap(fn), ms);
  out.each = (...table) => (name, fn, ms) => base.each(...table)(name, wrap(fn), ms);
  out.only = (name, fn, ms) => base.only(name, wrap(fn), ms);
  out.skip = base.skip;
  return out;
}

/** Express middleware: the rest of the request runs inside tenant `t`, as server.js's resolve does. */
function requestIn(t = tenant.implicit()) {
  return (_req, _res, next) => tenant.run(t, next);
}

/** A module's functions, each called inside tenant `t`. Everything else is the module's own. */
function moduleIn(mod, t = tenant.implicit()) {
  return new Proxy(mod, {
    get(target, key) {
      const v = target[key];
      return typeof v === 'function' ? (...args) => tenant.run(t, () => v.apply(target, args)) : v;
    },
  });
}

module.exports = { setBucket, testsIn, requestIn, moduleIn };
