// routes/api.healthz.js
//
// GET /api/healthz — is this instance able to reach its database?
//
//   200 {"status":"ok"}     the database answered SELECT 1 (lib/healthProbe.js)
//   503 {"status":"down"}   it did not, within 3 s
//
// WHOSE DATABASE: the one this request is served from (req.db). For the
// implicit tenant — every host today — that is the platform's pool, asked as
// it always was. On another tenant's own host it is THAT tenant's database and
// no other: the answer never says anything about a different firm's.
//
// Nothing else is ever in the body — no error text, host, revision, tenant or
// timing — so a reader may go by the status code alone or by a substring
// match on "status":"ok". Readers: the Cloud Monitoring uptime check
// (ref/INFRA_GCP.md, "Uptime check") and a status light that polls it.
// GET /api/version is not a health check: it answers 200 with the database
// down.
//
// Deliberately UNAUTHENTICATED, like /api/version: a yes/no about our own
// database is not sensitive, and the uptime check holds no credential. The
// answer is cached for 15 s per process and database with one probe in flight, so polling
// is never database load (lib/healthProbe.js).
//
// Where it answers: the app host only. On a landing host the path is not on
// pageLanding's allowlist (a dead end), on a portal host it is a 404, and a
// brand host on someone else's site never routes it to us (it is not in
// scripts/front-door/lib.js PUBLIC_ROUTE_PATHS). During MAINTENANCE_MODE it
// still answers its own truthful 200/503 (lib/maintenance.js lets it
// through): a write freeze is not an outage.
//
// A 503 here IS the answer, not an application fault: it sets
// res.locals.healthzDown so lib/responseObserver.js records no route_500
// alert — writing one would need the database that is down.

const express = require("express");
const router = express.Router();
const healthProbe = require("../lib/healthProbe");

router.get("/api/healthz", async (req, res) => {
  let ok = false;
  try {
    ok = (await healthProbe.check(req.db)) === true;
  } catch (_) {
    ok = false; // check() never rejects; belt and braces
  }
  res.set("Cache-Control", "no-store");
  if (!ok) res.locals.healthzDown = true;
  res.status(ok ? 200 : 503).json({ status: ok ? "ok" : "down" });
});

module.exports = router;
