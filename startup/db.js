// startup/db.js
//
// Tenant 1's main pool: the env account on the env database, built ONCE at
// load by lib/dbPoolFactory.js's buildMain — the option set, the idle policy
// (and the long note on why), the transient-retry wrapper and the bound
// withTransaction all live there, the same for every tenant's main pool.
// What this file passes is pinned by tests/dbPools.capture.test.js.
const { buildMain, roleTarget } = require("../lib/dbPoolFactory");

const target = roleTarget("main");
if (target.warning) console.error(`[db] ${target.warning}`);

const promisePool = buildMain({
  target,
  user: process.env.user,
  password: process.env.password,
  database: process.env.database,
});

if (process.env.ENVIRONMENT === "development") {
  promisePool.query("SELECT 1")
    .then(() => console.log(`[db] connected to ${process.env.database}@${target.label} as ${process.env.user}`))
    .catch((err) => console.error(`[db] connection failed: ${err.code || err.name} — ${err.message}`));
}

module.exports = promisePool;
