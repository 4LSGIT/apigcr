// Run by tests/tenant.test.js in a plain node child (no jest): the tally of
// no-ambient reads names a call site from a stack, and jest's source maps
// rename stack frames — so the names are proven where production runs them.
// Prints one JSON object: the log lines and the tally.
// argv[2] 'off' = a process that never turns the tally on (any script);
// otherwise the tally is turned on as server.js does, with the public call.
const path = require('path');
const lines = [];
const realLog = console.log;
console.log = (...a) => { lines.push(a.join(' ')); };

// NO REAL POOL: on a dev machine the pool module dials production. It is
// replaced in the module cache BEFORE anything can require it, and the test
// asserts this stand-in is what answered.
const poolPath = require.resolve(path.join(__dirname, '..', '..', 'startup', 'db'));
let poolQueries = 0;
const fakePool = { query: (sql, cb) => { poolQueries += 1; const e = new Error('fixture: no database'); if (typeof cb === 'function') return cb(e); return Promise.reject(e); } };
fakePool.promise = () => ({ query: () => { poolQueries += 1; return Promise.reject(new Error('fixture: no database')); } });
require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: fakePool, children: [], paths: [] };

const tenant = require(path.join(__dirname, '..', '..', 'lib', 'tenant'));
const firmConfig = require(path.join(__dirname, '..', '..', 'lib', 'firmConfig'));
const out = { hasTestSeam: typeof tenant._test === 'function' };
if (process.argv[2] !== 'off') tenant.countNoAmbient(true);

function readerOne() { return tenant.currentOrOnly('cfg:a'); }
function readerTwo() { return tenant.currentOrOnly('cfg:b'); }
for (let i = 0; i < 40; i += 1) readerOne();
for (let i = 0; i < 3; i += 1) readerTwo();
readerOne();

// a second site behind an already-busy hint: found by the sampling
function first() { return tenant.currentOrOnly('cfg:shared'); }
function latecomer() { return tenant.currentOrOnly('cfg:shared'); }
for (let i = 0; i < 20; i += 1) first();
for (let i = 0; i < 600; i += 1) latecomer();

// through a config cache: the site is the cache's CALLER
function whoAsksForTheItEmail() {
  try { return firmConfig.cfg('email_it'); } catch (err) { out.cfgThrew = err.message; return undefined; }
}
whoAsksForTheItEmail();

// T7's entry, ambientOrSoleOrNull: called directly, and through the two
// modules that are its only callers — the site is THEIR caller. Both read
// the tenant synchronously, before anything awaits; what they do next (no
// config: no task) does not matter here.
function ringsWithoutATenant() { return tenant.ambientOrSoleOrNull('taskQueue:job'); }
ringsWithoutATenant();
const taskQueue = require(path.join(__dirname, '..', '..', 'lib', 'taskQueue'));
const hookSpool = require(path.join(__dirname, '..', '..', 'lib', 'hookSpool'));
const realWarn = console.warn;
console.warn = () => {};
function whoEnqueuesADomainEvent() { return taskQueue.enqueueDomainEventDispatch(41).then((ok) => { out.enqueued = ok; }, (e) => { out.enqueueRejected = e.message; }); }
const spoolId = hookSpool.newSpoolId();
function whoSpoolsAnEvent() { return hookSpool.put({ slug: 'x', input: { meta: { spool_id: spoolId } }, spoolId }).then(() => { out.spooled = true; }, () => { out.spooled = false; }); }
const settled = Promise.all([whoEnqueuesADomainEvent(), whoSpoolsAnEvent()]);

// T4's helper, lib/tenantDb.tenantFor: a handle nobody can name a tenant for.
// Called directly the site is the caller; through a cache that was handed a
// db, the site is the CACHE's function (tenantDb's own frames are skipped).
const tenantDb = require(path.join(__dirname, '..', '..', 'lib', 'tenantDb'));
const hookHeaders = require(path.join(__dirname, '..', '..', 'lib', 'hookCredentialHeaders'));
const unknownDb = { query: () => Promise.resolve([[{ header: 'x-fixture' }]]) };
function whoHoldsOnlyAHandle() { return tenantDb.tenantFor(unknownDb, 'fixture'); }
out.helperTenant = whoHoldsOnlyAHandle() === tenant.implicit();
function whoStripsHookHeaders() { return hookHeaders.configuredHeaderNames(unknownDb).then((names) => { out.headerNames = [...names]; }); }
const helped = whoStripsHookHeaders();

// T4b: two caches whose tenantFor call sits in a private helper under several
// public functions — they pass their FILE (`from`), and the site is the first
// frame outside it: the caller by NAME, also when the cache was entered after
// an await, and when the cache itself awaits before it asks.
const fieldDefs = require(path.join(__dirname, '..', '..', 'services', 'fieldDefService'));
const calTypes = require(path.join(__dirname, '..', '..', 'services', 'calendarTypeService'));
const emptyDb = { query: () => Promise.resolve([[]]) };
function whoListsFieldDefs() { return fieldDefs.listActive(emptyDb, 'case'); }
async function whoReadsADefAfterAnAwait() { await null; return fieldDefs.getByKey(emptyDb, 'contact', 'cf_fixture'); }
function whoReadsWritableColumns() { return fieldDefs.writableColumns(emptyDb, 'case').catch(() => null); }
function whoResolvesACalendarType() { return calTypes.getType(emptyDb, 'consult'); }
function whoListsCalendarOptions() { return calTypes.listOptions(emptyDb, { surface: calTypes.SURFACES[0] }); }
// listOptions asks twice: before its first await (the caller is on the stack)
// and again after it. The second read finds its caller only through V8's
// async frames — there when the caller AWAITED the cache, (unknown) when it
// just returned the promise.
async function whoAwaitsCalendarOptions() { calTypes.invalidate(); return await calTypes.listOptions(emptyDb, { surface: calTypes.SURFACES[0] }); }
const cached = Promise.all([whoListsFieldDefs(), whoReadsADefAfterAnAwait(), whoReadsWritableColumns(), whoResolvesACalendarType(), whoListsCalendarOptions()])
  .then(() => whoAwaitsCalendarOptions());

Promise.all([settled, helped, cached]).then(() => {
  console.warn = realWarn;
  out.poolIsFake = require(poolPath) === fakePool;
  out.poolQueries = poolQueries;
  out.lines = lines.filter((l) => l.startsWith('[tenant] no ambient'));
  out.tally = tenant.noAmbientSites();
  realLog(JSON.stringify(out));
  process.exit(0);
});
