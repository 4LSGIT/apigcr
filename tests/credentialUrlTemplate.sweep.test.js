/**
 * Every place that runs a job or sends a webhook, counted.
 *
 * A request sent with a stored credential is compared with the address its
 * author wrote (lib/credentialUrlTemplate.js), and the executor refuses a
 * credentialed webhook that arrives without that address. So each caller
 * below either passes job data that already carries `url_template`, or sets it
 * itself. This test fails when a call site appears, moves or goes.
 *
 * A NEW CALLER that builds job data sets `url_template` from the url AS
 * WRITTEN (the stored step, or the request's own config), AFTER any spread of
 * a resolved config, so that a `url_template` key in that config never stands
 * in for it; then it joins this list and tests/credentialUrlTemplate.engines.test.js.
 *
 *   npx jest tests/credentialUrlTemplate.sweep.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIRS = ['lib', 'routes', 'services'];

// file → [calls of executeJob(, calls of executeWebhook(] — calls only, not the
// two definitions, not comments.
const PINNED = {
  // the webhook branch hands url_template through; the other call re-runs an internal function (no url)
  'lib/job_executor.js': [1, 1],
  // executeWebhookAction passes the stored action_config.url; executeJob runs the non-webhook actions
  'lib/sequenceEngine.js': [1, 1],
  // executeStep sets url_template from step.config.url, after the spread
  'lib/workflow_engine.js': [1, 0],
  // job data from settingRefs.resolveJobData, which stamps url_template on every webhook job
  'routes/process_jobs.js': [1, 0],
  // test-step sets url_template from the request's step config, after the spread
  'routes/workflows.js': [1, 0],
};

function jsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) jsFiles(rel, out);
    else if (entry.name.endsWith('.js')) out.push(rel);
  }
  return out;
}

function callCounts(rel) {
  let jobs = 0;
  let hooks = 0;
  for (const raw of fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n')) {
    const line = raw.trim();
    if (line.startsWith('//') || line.startsWith('*') || line.startsWith('/*')) continue;
    if (/^(async\s+)?function\s+(executeJob|executeWebhook)\(/.test(line)) continue;
    jobs += (line.match(/\bexecuteJob\(/g) || []).length;
    hooks += (line.match(/\bexecuteWebhook\(/g) || []).length;
  }
  return [jobs, hooks];
}

test('the callers of executeJob and executeWebhook are the pinned ones', () => {
  const found = {};
  const files = DIRS.flatMap((d) => jsFiles(d));
  expect(files.length).toBeGreaterThan(200);   // the walk saw the tree
  for (const rel of files) {
    const counts = callCounts(rel);
    if (counts[0] || counts[1]) found[rel] = counts;
  }
  expect(found).toEqual(PINNED);
});

test('each caller that builds webhook job data sets the address as written after its spread', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const after = (src, first, then) => { const a = src.indexOf(first); return a !== -1 && src.indexOf(then, a) > a; };
  const engine = read('lib/workflow_engine.js');
  expect(after(engine, '    ...resolvedConfig,\n    type: step.type\n  };', "jobData.url_template = (step.config && typeof step.config === 'object') ? step.config.url : undefined;")).toBe(true);
  const route = read('routes/workflows.js');
  expect(after(route, 'const jobData = { ...resolvedConfig, type: step.type };', 'if (step.type === "webhook") jobData.url_template = config.url;')).toBe(true);
  expect(read('lib/settingRefs.js')).toContain('return { ...jobData, ...substitute(scope, map), ...written };');
  expect(read('lib/job_executor.js')).toContain('url, url_template, method, headers, body, credential_id, timeout_ms,\n    });');
});
