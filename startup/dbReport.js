// startup/dbReport.js
//
// Dedicated mysql2 pool for the validator-gated report/assistant surface
// (services/reportService.js: /api/reports/* and the assistant's sql.read).
// It uses the least-privilege MySQL account provisioned by
// scripts/reportGrantUserProvision.js — per-column SELECT on exactly the
// report manifest's tables, secrets withheld — so even a validator bypass
// reads nothing outside the curated set (arc review 2026-10-21 P0#1; the
// regex validator is defence, this account is the boundary).
//
// The ycro readonly endpoint (routes/api.readonly.js) deliberately STAYS on
// startup/dbReadonly's broader account: its keys are SU-minted and
// sqlGuard-tiered, and they legitimately read tables outside the report
// manifest (rw_scratch, information_schema, …). Do not point it here.
//
// Env vars:
//   user_report / password_report — the least-privilege account. UNSET =
//   fall back to startup/dbReadonly's pool, with a loud boot line: reports
//   must not break on the deploy that ships this module, before the Cloud
//   Run env vars exist. Once the vars are live, the fallback line must be
//   absent from boot logs (verification step in ref/plans.md).
//   host_report / database_report / port_report → the _ro / main-pool values.
//   INSTANCE_CONNECTION_NAME_REPORT → _RO → the main instance (Unix socket).
//
// Built ONCE at load by lib/dbPoolFactory.js's buildReport (the option set
// lives there, the same for every tenant's report pool); what this file
// passes is pinned by tests/dbPools.capture.test.js. The fallback below is
// tenant 1's alone: another tenant without a report account has no report pool.

const rpUser = process.env.user_report;
const rpPass = process.env.password_report;

if (!rpUser || !rpPass) {
  console.warn(
    "[dbReport] user_report / password_report not set — reports+assistant are RUNNING ON THE BROAD dbReadonly POOL (fallback). Set the env vars to finish the least-privilege switch."
  );
  module.exports = require("./dbReadonly");
} else {
  const { buildReport, roleTarget } = require("../lib/dbPoolFactory");
  const target = roleTarget("report");
  if (target.warning) console.error(`[dbReport] ${target.warning}`);

  const promisePool = buildReport({
    target,
    user: rpUser,
    password: rpPass,
    database: process.env.database_report || process.env.database_ro || process.env.database,
  });

  console.log(`[dbReport] reports+assistant pool on least-privilege account ${rpUser}`);
  module.exports = promisePool;
}
