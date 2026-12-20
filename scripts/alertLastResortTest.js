#!/usr/bin/env node
// scripts/alertLastResortTest.js
//
/**
 * Deliberate test fire of the last-resort alert webhook (lib/alertLastResort.js)
 * — for an operator, after ALERT_LAST_RESORT_URL is set or its receiving flow
 * changes. Sends the fixed body with reason 'test' / test:true; a test fire
 * bypasses the per-process rate limit and does not start it. Reads no database.
 *
 * USAGE (from a checkout whose .env holds ALERT_LAST_RESORT_URL):
 *
 *   node scripts/alertLastResortTest.js --dry-run   # print the JSON body, send nothing
 *   node scripts/alertLastResortTest.js             # send ONE test request
 *
 * Ends on ONE line: `GO — last-resort webhook answered <status>` or
 * `NO-GO — <code>`. Never prints the URL or any part of it. A GO means the
 * receiver answered 2xx; check that its flow notified by a channel that is not
 * our mailbox and not RingCentral.
 */

'use strict';

const path = require('path');

async function run({ dryRun, log = console.log, deps } = {}) {
  const lr = require('../lib/alertLastResort');
  if (dryRun) {
    log(JSON.stringify(lr.buildBody('test', Date.now()), null, 2));
    const state = lr.configState();
    if (state !== 'ok') {
      log(`NO-GO — ${state} (dry run: sent nothing)`);
      return { ok: false, dryRun: true, code: state };
    }
    log('GO — dry run: ALERT_LAST_RESORT_URL is an https URL; printed the body above, sent nothing');
    return { ok: true, dryRun: true };
  }
  const out = await lr.fire({ reason: 'test' }, deps);
  if (out.sent) {
    log(`GO — last-resort webhook answered ${out.status}`);
    return { ok: true, status: out.status };
  }
  const code = out.skipped || out.code || (out.status ? `status_${out.status}` : 'not_sent');
  log(`NO-GO — ${code}`);
  return { ok: false, code };
}

module.exports = { run };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  const dryRun = process.argv.includes('--dry-run');
  run({ dryRun })
    .then((r) => { process.exitCode = r.ok ? 0 : 1; })
    .catch(() => { console.log('NO-GO — internal'); process.exitCode = 1; });
}
