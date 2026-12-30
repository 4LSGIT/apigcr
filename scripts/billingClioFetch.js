#!/usr/bin/env node
/**
 * scripts/billingClioFetch.js — step 1 of the clio_mirror import: read Clio's
 * bills, line items and allocations and save them as three JSON files.
 *
 * It reads Clio through the RUNNING app (the key-gated Clio proxy,
 * routes/api.temp.clio.js), never with the stored Clio login itself: a local
 * process that refreshed that login's token would race the server's own
 * refresh. It writes nothing but the files.
 *
 *   YC_SESSION_KEY=… node scripts/billingClioFetch.js --app https://<app host> --out <dir>
 *
 * THE FILES HOLD CLIENT RECORDS. --out must be a folder git ignores (local/…):
 * the script refuses one that is not.
 *
 *   <dir>/bills.json        every bill, whatever its state
 *   <dir>/line_items.json   every line item
 *   <dir>/allocations.json  every allocation of a payment or a credit memo
 *   <dir>/fetched.json      when, and how many of each
 *
 * One GO / NO-GO line; every call has a time limit; Clio's rate limit (50 a
 * minute) is waited out, a bounded number of times.
 * Step 2: node scripts/billingClioImport.js --from <dir> …
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const LISTS = [
  { file: 'bills.json', path: '/api/v4/bills', fields: 'id,number,state,issued_at,due_at,total,due,paid,matters{id},client{id}' },
  { file: 'line_items.json', path: '/api/v4/line_items', fields: 'id,type,kind,date,total,quantity,price,description,bill{id},matter{id}' },
  { file: 'allocations.json', path: '/api/v4/allocations', fields: 'id,date,amount,voided_at,description,bill{id},matter{id},contact{id},parent{id,type}' },
];
const PAGE = 200;
const MAX_PAGES = 500;
const MAX_WAITS = 20;

function parseArgs(argv) {
  const out = { app: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    if ((argv[i] === '--app' || argv[i] === '--out') && argv[i + 1] !== undefined && out[argv[i].slice(2)] === null) out[argv[i].slice(2)] = argv[++i];
    else return { error: `unknown or repeated argument "${argv[i]}"` };
  }
  if (!out.app || !/^https:\/\/[a-z0-9.-]+$/i.test(out.app)) return { error: '--app https://<host> is required (no path)' };
  if (!out.out) return { error: '--out <dir> is required' };
  return out;
}

/** True when git ignores the folder (so the client records in it cannot be committed). */
function ignored(dir) {
  // asked from the nearest folder that exists: the folder itself may not yet
  let cwd = path.resolve(dir);
  while (!fs.existsSync(cwd) && path.dirname(cwd) !== cwd) cwd = path.dirname(cwd);
  try { execFileSync('git', ['check-ignore', '-q', path.resolve(dir)], { cwd, stdio: 'ignore' }); return true; } catch (_) { return false; }
}

/**
 * Every row of one Clio list, page by page.
 * @param {(body: object) => Promise<object>} call  the proxy: body in, its JSON answer out
 */
async function list(call, spec, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} } = {}) {
  const rows = [];
  let body = { method: 'GET', path: spec.path, query: { limit: PAGE, fields: spec.fields, order: 'id(asc)' } };
  let waits = 0;
  for (let page = 1; ; page++) {
    if (page > MAX_PAGES) throw new Error(`${spec.path}: more than ${MAX_PAGES} pages`);
    const r = await call(body);
    if (r.status === 429) {
      if (++waits > MAX_WAITS) throw new Error(`${spec.path}: rate-limited ${MAX_WAITS} times`);
      const after = Math.min(Math.max(Number((r.rate_limit || {})['retry-after']) || 15, 1), 90);
      log(`  rate limit — waiting ${after}s`);
      await sleep(after * 1000);
      page--;
      continue;
    }
    const data = r.body_json && r.body_json.data;
    if (r.status !== 200 || !Array.isArray(data)) throw new Error(`${spec.path}: Clio answered ${r.status}${r.error ? ` (${r.error})` : ''}`);
    rows.push(...data);
    const next = r.body_json.meta && r.body_json.meta.paging && r.body_json.meta.paging.next;
    if (!next) {
      const total = r.body_json.meta && r.body_json.meta.records;
      if (typeof total === 'number' && total !== rows.length) throw new Error(`${spec.path}: Clio counts ${total} records, ${rows.length} were read`);
      return rows;
    }
    body = { method: 'GET', url: next };
  }
}

async function run({ app, out, key, fetchImpl = fetch, log = console.log, sleep }) {
  // checked here, where no message can carry it: a key with a line break in it is echoed by the HTTP client's own error
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{8,200}$/.test(key)) throw new Error('env YC_SESSION_KEY does not look like a session key (letters, digits, _ and - only)');
  fs.mkdirSync(out, { recursive: true });
  if (!ignored(out)) throw new Error(`${out} is not ignored by git: the files hold client records — use a folder under local/`);
  const call = async (body) => {
    const res = await fetchImpl(`${app}/api/temp/clio/request`, {
      redirect: 'error',
      method: 'POST', headers: { 'X-Readonly-Api-Key': key, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, timeout_ms: 60000 }), signal: AbortSignal.timeout(90000),
    });
    if (!res.ok) throw new Error(`the app answered ${res.status} to the Clio proxy call`);
    return res.json();
  };
  // the count file is the mark of a whole fetch: taken away first, written last, and the import asks for it
  fs.rmSync(path.join(out, 'fetched.json'), { force: true });
  const counts = {};
  for (const spec of LISTS) {
    const rows = await list(call, spec, { log, sleep });
    fs.writeFileSync(path.join(out, spec.file), JSON.stringify(rows));
    counts[spec.file] = rows.length;
    log(`  ✓ ${spec.file}: ${rows.length}`);
  }
  fs.writeFileSync(path.join(out, 'fetched.json'), JSON.stringify({ fetched_at: new Date().toISOString(), counts }));
  return counts;
}

module.exports = { parseArgs, ignored, list, run, LISTS };

if (require.main === module) {
  (async () => {
    const args = parseArgs(process.argv.slice(2));
    try {
      if (args.error) throw new Error(args.error);
      const key = process.env.YC_SESSION_KEY;
      if (!key) throw new Error('env YC_SESSION_KEY (a session key holding the Clio proxy scope) is required');
      const out = path.resolve(args.out);
      console.log(`billing Clio fetch — ${args.app} → ${out}`);
      const counts = await run({ app: args.app, out, key });
      console.log(`\nGO — fetched ${Object.entries(counts).map(([f, n]) => `${n} ${f.replace('.json', '')}`).join(', ')}. Next: node scripts/billingClioImport.js --from ${args.out} --matter-field <key> --client-field <key>`);
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — nothing was imported; the files in --out may be incomplete. Run it again.`);
      process.exitCode = 1;
    }
  })();
}
