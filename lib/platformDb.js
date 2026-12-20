// lib/platformDb.js
//
/**
 * The platform sink (tenancy P0, slice T2): the database that faults of the
 * APPLICATION are written to — a 5xx, an unhandled rejection, an uncaught
 * exception, a saturated guest-code lane. Those are the platform's to hear
 * about, whichever tenant's request tripped them, and two of them happen with
 * no request and no tenant ambient at all.
 *
 *   platformDb()   the handle to pass to lib/alerting's alert(db, …)
 *
 * UNTIL `yc_master` EXISTS (T8) that is the implicit tenant's main pool:
 * tenantDb.getDb(tenant.implicit()) — for 4LSG, exactly where these alerts
 * land today. It is resolved at CALL time, never at load: requiring this file
 * opens no pool. T8 revisits it (a platform database of its own); callers do
 * not change.
 *
 * NOT for a tenant's own data, and not a way around lib/tenantDb: a route or
 * a service that wants "the database" asks tenantDb for its tenant's. The
 * callers are an exact list (tests/tenantSpine.sweep.test.js): server.js's two
 * process guards, startup/init.js (for lib/guestCode's alerts),
 * lib/responseObserver.js and lib/errorMiddleware.js — which add the
 * request's tenant to the alert's context so a platform reader can tell whose
 * request it was — lib/appBuild.js (min_client_build is a platform value),
 * and since T7 lib/doorbellTenant.js (a task refused on the wrong tenant's
 * host) and lib/tickFanOut.js (a tick that could not fan out, a tenant whose
 * pass failed). Those two write a tenant's ID here and never its data: the
 * text of a tenant's failure goes to that tenant's own database.
 */
'use strict';

const tenant = require('./tenant');
const tenantDb = require('./tenantDb');

function platformDb() {
  return tenantDb.getDb(tenant.implicit());
}

module.exports = Object.freeze({ platformDb });
