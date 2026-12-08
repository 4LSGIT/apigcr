// tests/helpers/publicHostsSeed.js
//
// Seeds lib/publicHosts.js for a suite, in memory — what a suite used to do
// by setting the `landing_hosts` setting. seedPublicHosts('a.com,www.a.com')
// loads the rows scripts/hostsS3aMigrate.js seeds for that list: the first
// host is the primary, every further host redirects GET / HEAD to it.
// seedPublicHosts('') = a finished load that found no public host (feature
// off). Pass row objects instead of a string for any other shape.
'use strict';

const publicHosts = require('../../lib/publicHosts');

function rowsOf(csv) {
  return String(csv || '').split(',').map((s) => s.trim()).filter(Boolean).map((hostname, i) => ({
    id: i + 1, hostname, is_primary: i === 0 ? 1 : 0, redirect_to_primary: i === 0 ? 0 : 1,
  }));
}

function seedPublicHosts(hosts) {
  publicHosts._test({ db: null, resetCache: true });
  publicHosts._test({ rows: Array.isArray(hosts) ? hosts : rowsOf(hosts) });
}

/** Back to the cold state: no rows, no load attempted. */
function resetPublicHosts() {
  publicHosts._test({ db: null, resetCache: true });
}

module.exports = { seedPublicHosts, resetPublicHosts, rowsOf };
