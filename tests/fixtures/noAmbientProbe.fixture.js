// Run by tests/noAmbientProbe.test.js in a plain node child (no jest): the
// tally names a call site from a stack, and jest's source maps rename stack
// frames — so the name the probe is listed under is proven where production
// runs it. Loads lib/tenant.js alone (no pool module). Prints one JSON object.
const path = require('path');
const lines = [];
console.log = (...a) => { lines.push(a.join(' ')); };
const tenant = require(path.join(__dirname, '..', '..', 'lib', 'tenant'));
tenant.countNoAmbient(true);

// the route's handler has this name (routes/api.readonly.js)
function noAmbientProbe() { return tenant.probeNoAmbient(); }

const first = tenant.run(tenant.implicit(), () => noAmbientProbe());      // from INSIDE an ambient, as the route runs
const second = noAmbientProbe();
const ambientAfter = tenant.run(tenant.implicit(), () => { noAmbientProbe(); return tenant.current().id; });
process.stdout.write(JSON.stringify({ hasTestSeam: typeof tenant._test === 'function', first, second, ambientAfter, lines, tally: tenant.noAmbientSites() }));
