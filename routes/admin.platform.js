// routes/admin.platform.js
//
// The platform operator's read-only view of the tenant registry (tenancy PC2).
//
//   GET /api/admin/platform/tenants          every tenant: hosts, which
//                                            credentials are stored, where
//                                            provisioning and migrations
//                                            stand, whether its database answers
//   GET /api/admin/platform/tenants/:slug    one tenant, with its provisioning
//                                            ledger, its last migrations and,
//                                            for an active tenant other than
//                                            the wired one, how its schema differs
//                                            from the wired tenant's (PC2.5). `?fresh=1`
//                                            compares again; without it a result
//                                            kept for up to ten minutes is
//                                            answered. The list answers only what
//                                            is kept (`drift` null = not checked).
//
// WHO: a superuser of THE PLATFORM TENANT (lib/tenant.js platform(): the
// tenant with id 1, the operator's control tenant) with the password step-up,
// through superuserOnlyFor('platform') (a staff login only: an API key is
// never a superuser). Nothing is added to that guard. The superuser is the
// platform tenant's own: its users table, its tokens, its audit log (req.db).
//
// THE PLATFORM TENANT AND THE WIRED TENANT are two notions (lib/tenant.js,
// IMPLICIT AND PLATFORM). Where the service's environment is wired to tenant
// 1 they are one tenant and this page is on it, as it always was. Where the
// environment is wired to another tenant, this page is on the registry's
// tenant 1 and NOT on the wired tenant, whose superusers are a customer's.
// With no live tenant 1 (no such row, not loaded yet, being provisioned, set
// aside) there is no platform tenant and NOBODY is served: never the wired
// tenant by default. The registry is then read from the command line
// (scripts/tenants.js).
//
// WHAT THE HANDLERS READ does not depend on which tenant asked: the registry
// through the control-plane handle, each tenant's own database by the id of
// its registry row, and the schema reference by name — the WIRED tenant
// (tenant.implicit()), whose schema the environment and every landing's dump
// describe. Nothing here reads the ambient tenant's pool but the guard.
//
// ANY OTHER TENANT IS SERVED NOTHING HERE. The first layer of this router
// sends a request that was not entered as the platform tenant on to the rest
// of the app, which knows no such path: the answer is the app's own "no such
// route", the same bytes an unknown address gets, and it is decided BEFORE
// any authentication — a signed-out stranger on another tenant's host, its
// staff and its superusers all get that one answer, and no data. A request
// with no tenant is treated the same way.
// That the route EXISTS is not a secret and this does not make it one: the
// route catalog is one per process (lookup_routes, and lib/codeRunGate.js's
// route-class check, tell a catalogued path from an unknown one on any
// tenant), and this repository is public. What is kept from another tenant is
// the registry's data.
//
// WHAT IT NEVER RETURNS: a credential's value in any form, or its account
// name (services/platform/tenantOverview.js reads tenant id and role only);
// an error's text (codes only). It DOES return every tenant's schema name and
// host names: the caller is the operator, and the registry is theirs.
//
// The registry switch unset (lib/tenantRegistry.js health().enabled false):
// 200 { registry: { enabled: false }, tenants: [] } — there is one tenant and
// no registry to read. A registry that cannot be read: 503 with a code and no
// partial data. GET only; nothing here writes.
'use strict';

const express = require('express');
const router = express.Router();

const tenant = require('../lib/tenant');
const tenantDb = require('../lib/tenantDb');
const { superuserOnlyFor } = require('../lib/auth.superuser');
const overviewService = require('../services/platform/tenantOverview');

const TOOL = 'platform';
const guard = superuserOnlyFor(TOOL);

// The platform tenant only, decided before anything else of this router runs. See the header.
function platformOnly(req, res, next) {
  if (tenant.isPlatform(req.tenant)) return next();
  return next('router');
}
router.use('/api/admin/platform', platformOnly);

// The pool of one registry tenant, by the id of its registry row: the live tenant of this process, or a coded throw.
function tenantPoolFor(row) {
  const t = tenant.byId(row.id);
  if (!t) throw Object.assign(new Error('not a live tenant of this process'), { code: 'TENANT_NOT_LOADED' });
  return tenantDb.getDb(t);
}

// lazy require: the loader takes lib/tenant.js's write side when it is first loaded — server.js's business, not a router's
const registry = () => require('../lib/tenantRegistry');

function service() {
  return overviewService.create({
    masterPool: registry().masterDb(),
    tenantPoolFor,
    registryHealth: registry().health,
    implicitId: tenant.implicit().id,          // the schema reference, by name: the wired tenant, whoever asks
  });
}

function unreadable(res, err) {
  const cause = overviewService.codeOf(err);
  console.error(`[platform] the tenant registry could not be read (${cause})`);
  return res.status(503).json({ error: 'The tenant registry could not be read.', code: 'registry_unreadable', cause });
}

router.get('/api/admin/platform/tenants', ...guard, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    if (!registry().health().enabled) return res.json({ registry: { enabled: false }, tenants: [] });
    return res.json(await service().overview());
  } catch (err) {
    return unreadable(res, err);
  }
});

router.get('/api/admin/platform/tenants/:slug', ...guard, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const slug = req.params.slug;
  if (!overviewService.isSlug(slug)) return res.status(400).json({ error: 'Not a tenant slug.', code: 'bad_slug' });
  try {
    const out = registry().health().enabled ? await service().detail(slug, { fresh: req.query.fresh === '1' }) : null;
    if (out === null) return res.status(404).json({ error: 'No tenant with that slug is on the registry.', code: 'tenant_not_found' });
    return res.json(out);
  } catch (err) {
    return unreadable(res, err);
  }
});

module.exports = router;
