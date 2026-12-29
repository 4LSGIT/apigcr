#!/usr/bin/env node
// scripts/front-door/stubRun.js
//
/**
 * The rehearsal: scripts/frontDoor.js run as Fred would run it — the same
 * process, the same command text, the REAL pinned wrangler — against a local
 * stand-in for Cloudflare's API (stubCloudflareApi.js) and the scratch
 * database yc_frontdoor_test. It asserts from the stand-in's record what
 * wrangler actually sent, and from the database what the stages left.
 *
 *   node scripts/front-door/stubRun.js
 *   (FRONT_DOOR_TEST_DB_URL=mysql://root@127.0.0.1:<port>/yc_frontdoor_test
 *    to use another scratch server; default port 3379)
 *
 * Needs: the scratch MySQL and network for `npx wrangler@<version>` the first
 * time. Every --apply stage is run with --allow-unlanded (a flag the script
 * accepts in a rehearsal only): the tree is not asked of git, so the
 * rehearsal can run before a commit exists.
 * It never touches Cloudflare, gcloud or the real database: the script is
 * started with FRONT_DOOR_STUB=1, which refuses anything else. Ends on one
 * line: REHEARSAL GO / REHEARSAL NO-GO, exit 0 / 1.
 *
 * WHAT IT DOES NOT REHEARSE:
 *   - what Cloudflare itself would refuse (see the stand-in's header); the
 *     stand-in accepts any secret name and any size;
 *   - the OAuth login: wrangler is given CLOUDFLARE_API_TOKEN here, so the
 *     login's refresh and expiry never run (the read-only `check` against the
 *     real API is what shows the login works with the script's environment);
 *   - a Worker last changed in the dashboard: the stand-in always answers
 *     last_deployed_from 'wrangler', so wrangler's "the dashboard version
 *     differs" branch never runs;
 *   - the git tree check (--allow-unlanded) — tests/frontDoorScript.test.js;
 *   - the two waits at their real length (75 s after a new secret, 30 s
 *     before a rotation): FRONT_DOOR_STUB_WAIT_MS cuts both to 0.3 s;
 *   - the `routes` stage's write (step 10): the stand-in's POST of a zone
 *     route is modelled on a changelog page read 2026-12-20
 *     (stubCloudflareApi.js routePost names what that page does not say). It
 *     shows which routes the script creates, with which token and body, and
 *     that it reads the list again — not that Cloudflare accepts the body or
 *     honours `request_limit_fail_open` in it;
 *   - `prove` against a Worker: in step 10 the stand-in answers as the APP
 *     would for a request the front door sent (the shape is the route's own,
 *     routes/api.readonly.js). It shows which proofs the script asks of a
 *     public host and what it concludes — not that a Worker forwards anything.
 *     The same in step 11 for a PORTAL host: the stand-in answers as
 *     routes/pageLanding.js does there (stubCloudflareApi.js portalHostAnswer,
 *     a copy of that allowlist) — not the app itself, and not a Worker.
 *   - Cloudflare for SaaS itself (step 13): the stand-in's custom hostnames,
 *     fallback origin and quota are modelled on the documentation read
 *     2026-12-10 (stubCloudflareApi.js saasHandle names what those pages do
 *     not say). It shows what the script SENDS and what it concludes from
 *     each answer — not that Cloudflare accepts the request, issues a
 *     certificate, or routes a client's hostname to the Worker. On a client
 *     hostname the stand-in answers as the app's landing-host dead end does
 *     (landingHostAnswer, a copy) — not the app itself.
 *   - the crossover itself (step 14): the firm's whole public host and its
 *     redirecting `www` are answered by the same copy (landingHostAnswer,
 *     with its `canonical`), and the routed app host of the cross-host cache
 *     proof is the stand-in's second address. It shows what `check` and
 *     `prove` ask, in which order and by which method, and what they conclude
 *     — not DNS, not the proxy, not a Worker, and not the Cloud Run domain
 *     mapping (gcloud is never asked in a rehearsal: `check` says so with a !).
 *     The `zone` stage is not rehearsed at all (it refuses under
 *     FRONT_DOOR_STUB=1): tests/frontDoorScript.test.js replaces its API and
 *     its resolver.
 *   - a PORTAL host on a tenant's own domain (step 15b): a portal row made by
 *     `host --portal --allow-other-zone`, attached with `hostname add
 *     --adopt`, read, checked, proven without a key, and released. The
 *     stand-in answers the name as a portal host (portalHostAnswer, the copy
 *     of step 11) once the test says the tenant's record is in place, and
 *     "the name does not resolve" is a table in FRONT_DOOR_STUB_DNS (no
 *     resolver is asked). It shows what the script sends, writes and
 *     concludes — not that Cloudflare validates the hostname over HTTP once
 *     the tenant's CNAME exists, nor that it routes the name to the Worker.
 *   - ADOPTION (step 15): the firm's `www` and apex, active rows already,
 *     attached with `hostname add --adopt`, read with `hostname status`,
 *     pointed, proven without a key, and released. The name's own road is a
 *     list in FRONT_DOOR_STUB_DOMAIN_MAPPINGS (gcloud is not asked) and the
 *     apex's NS records a table in FRONT_DOOR_STUB_DNS (no resolver is). The
 *     stand-in's TXT validation is modelled as the ruling HOPES Cloudflare
 *     behaves — a certificate issued while the hostname is still pending
 *     (stubCloudflareApi.js txtRecords / txtIssue say what is invented). It
 *     shows what the script sends, writes and concludes — not that a
 *     flattened apex CNAME activates a custom hostname, nor that a
 *     certificate can be had before the cutover for a zone already at
 *     Cloudflare: the first real run settles both.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createStub, parseMultipart } = require('./stubCloudflareApi');
const testDb = require('./testDb');
const L = require('./lib');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'frontDoor.js');
const ACCOUNT = 'a1'.repeat(16);
const OTHER = 'b2'.repeat(16);
const ZONE = 'example-platform.test';
const HOST = 'firm.' + ZONE;
// a brand's own domain, another zone of the account: only some of its paths are routed
const PUB = 'brand-site.test';
// a brand's client portal on a hostname of its own, in the brand's zone; and the firm's own, under the platform domain
const PORTAL = 'portal.' + PUB;
const FIRM_PORTAL = 'portal.' + ZONE;
const SESSION_KEY = 'stub-session-key-' + 'K'.repeat(24);
// Cloudflare for SaaS: the zone the custom hostnames are created on, a client's own hostname, and the API token of
// those calls (the stand-in's own; never wrangler's)
const PZ = 'client-hosts.test';
const CLIENT = 'book.client-firm.test';
// a tenant's client portal on a name of the tenant's own domain: the zone is not in the platform's account (step 15b)
const CLIENT_PORTAL = 'portal.client-firm.test';
const API_TOKEN = 'stub-api-token-' + 'Q'.repeat(30);
const MIGRATION = path.join(ROOT, 'scripts', 'hostsS5bCustomHostname.js');
// …and the one after it: the mark of an adopted host (S5e). Both run in step 13, each a CHECK and then --apply
const MIGRATION_ADOPTED = path.join(ROOT, 'scripts', 'hostsS5eAdoptedAt.js');
// the firm's own public hosts — the crossover: a zone of the account whose apex is the app on every path, and its
// `www`, whose row redirects every GET to that apex
const FIRM_PUB = 'firm-site.test';
const FIRM_WWW = 'www.' + FIRM_PUB;
const DB_URL = process.env.FRONT_DOOR_TEST_DB_URL || 'mysql://root@127.0.0.1:3379/yc_frontdoor_test';

let failed = 0;
let checks = 0;
const say = (s) => process.stdout.write(s + '\n');
function check(name, cond, detail) {
  checks += 1;
  if (cond) say(`    ok   ${name}`);
  else { failed += 1; say(`    FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

function runStage(args, env, script = SCRIPT) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 300000);
    child.on('close', (code) => {
      clearTimeout(timer);
      const lines = out.trim().split('\n');
      resolve({ code, out, last: lines[lines.length - 1] || '', verdicts: lines.filter((l) => /^(GO|NO-GO) — /.test(l)) });
    });
  });
}

(async () => {
  const stub = createStub({ accountId: ACCOUNT, otherAccountId: OTHER, zoneName: ZONE });
  const port = await stub.listen();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-front-door-rehearsal-'));
  const cfgFile = path.join(tmp, 'front-door.env');
  const version = process.env.WRANGLER_VERSION || '4.168.0';
  fs.writeFileSync(cfgFile, `CLOUDFLARE_ACCOUNT_ID=${ACCOUNT}\nFRONT_DOOR_OTHER_ACCOUNT_ID=${OTHER}\nWRANGLER_VERSION=${version}\nFRONT_DOOR_APP_ZONE=${ZONE}\n`);
  const origin = `http://127.0.0.1:${port}`;
  const TOKEN = 'stub-token-' + 'Z'.repeat(30);
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR || os.tmpdir(),
    FRONT_DOOR_STUB: '1', FRONT_DOOR_TEST_DB_URL: DB_URL, FRONT_DOOR_STUB_WAIT_MS: '300',
    FRONT_DOOR_STUB_ORIGIN_URL: origin, FRONT_DOOR_STUB_APP_URL: `http://localhost:${port}`,   // two names for one stand-in, so the ORIGIN's can be looked for in the output
    CLOUDFLARE_API_BASE_URL: `${origin}/client/v4`, CLOUDFLARE_API_TOKEN: TOKEN,
    // variables a shell might hold; none may reach wrangler
    WRANGLER_OUTPUT_FILE_PATH: path.join(tmp, 'wrangler-output.json'), WRANGLER_LOG: 'debug', WRANGLER_LOG_SANITIZE: 'false',
    CLOUDFLARE_ACCOUNT_ID: OTHER,
  };
  const conn = await testDb.connect(DB_URL);
  await testDb.rebuild(conn);
  await testDb.dropRegistry(conn);          // steps 1–15 run on a server with no tenant registry; step 16 makes one
  // the hosts table as it stands before this slice's migration, whatever the dump of the day holds (step 13 runs it)
  await testDb.withoutCustomHostnameColumn(conn);
  const slot = async (k) => { const [r] = await conn.query('SELECT `value` AS v, is_secret AS s FROM app_settings WHERE `key` = ?', [k]); return r[0] ? r[0] : null; };
  const age = () => conn.query("UPDATE app_settings SET updated_at = NOW() - INTERVAL 1 HOUR WHERE `key` = 'front_door_secret'");
  const worker = () => stub.scripts.get('yc-front-door');
  const cfg = ['--config', cfgFile];
  const transcript = [];
  const stage = async (title, args, expectOk, cfgArgs = cfg, runEnv = env) => {
    const mark = stub.requests.length;
    say(`\n── ${title}\n   $ node scripts/frontDoor.js ${args.filter((a) => a !== cfgFile && a !== '--config').join(' ')}`);
    const r = await runStage([...args, ...cfgArgs], runEnv);
    say(r.out.trim().split('\n').map((l) => '   | ' + l).join('\n'));
    transcript.push(r.out);
    check('exactly one GO / NO-GO line, and it is the last', r.verdicts.length === 1 && r.last === r.verdicts[0], `${r.verdicts.length} verdict line(s)`);
    check(expectOk ? 'GO, exit 0' : 'NO-GO, exit 1', expectOk ? (r.code === 0 && r.last.startsWith('GO — ')) : (r.code === 1 && r.last.startsWith('NO-GO — ')), `exit ${r.code}: ${r.last.slice(0, 160)}`);
    return { ...r, reqs: stub.requests.slice(mark), mark };
  };
  const mutating = (reqs) => reqs.filter((q) => q.method !== 'GET' && q.url.startsWith('/client/v4'));

  try {
    // ── 1. check on nothing ──────────────────────────────────────────────────
    let r = await stage('check: nothing exists yet', ['check'], true);
    check('says the Worker is not deployed and names deploy next', /not deployed/.test(r.out) && /Next: node scripts\/frontDoor\.js deploy --apply/.test(r.last));
    check('check sent no changing request', mutating(r.reqs).length === 0);

    // ── 2. secret before deploy is refused, and writes nothing ─────────────────
    r = await stage('secret --apply before the Worker exists', ['secret', '--apply', '--allow-unlanded'], false);
    check('refused: the Worker is not deployed', /not deployed/.test(r.last));
    check('no draft Worker was created (wrangler would create one unasked)', !worker() && mutating(r.reqs).length === 0);
    check('no row was written', (await slot('front_door_secret')) === null);

    // ── 3. deploy: dry run, then the real one ─────────────────────────────────
    r = await stage('deploy (read-only): wrangler bundles', ['deploy', '--allow-unlanded'], true);
    check('the dry run uploaded nothing', mutating(r.reqs).length === 0 && !worker());

    r = await stage('deploy --apply: the first deploy', ['deploy', '--apply', '--allow-unlanded'], true);
    const up = worker() && worker().uploads[0];
    check('the Worker was created by ONE upload', !!up && worker().uploads.length === 1 && up.via === 'PUT script');
    const put = r.reqs.find((q) => q.method === 'PUT' && /\/workers\/scripts\/yc-front-door\?/.test(q.url));
    check('the upload went to the configured account', !!put && put.url.includes(`/accounts/${ACCOUNT}/`));
    const sub = r.reqs.filter((q) => q.method === 'POST' && q.url.endsWith('/subdomain'));
    check('workers.dev and preview URLs were switched OFF, never on', sub.length >= 1 && sub.every((q) => { const b = JSON.parse(q.body.toString()); return b.enabled === false && b.previews_enabled === false; }), sub.map((q) => q.body.toString()).join(' '));
    check('no route was written', !r.reqs.some((q) => /\/routes/.test(q.url) && q.method !== 'GET') && !r.reqs.some((q) => /\/domains/.test(q.url) && (q.method !== 'GET' || /\/domains\/records/.test(q.url))));
    check('GO names the secret stage and the 503', /answers 503 and calls nothing/.test(r.last) && /secret --apply/.test(r.last));

    // the bundle wrangler uploaded
    const parts = up ? parseMultipart(up.body, up.contentType) : [];
    const meta = parts.find((p) => p.name === 'metadata');
    const metaJson = meta ? JSON.parse(meta.data.toString('utf8')) : {};
    const mod = parts.find((p) => p.name === metaJson.main_module);
    const code = mod ? mod.data.toString('utf8') : '';
    check('the upload is a module Worker whose main module is index.js', metaJson.main_module === 'index.js' && !!mod && /javascript\+module/.test(mod.type || ''), `main_module=${metaJson.main_module} type=${mod && mod.type}`);
    check('the bundle holds the handler (its three headers)', ['x-yc-front-door', 'x-original-host', 'x-yc-client-ip'].every((h) => code.includes(h)));
    check('metadata: compatibility date from wrangler.toml, no binding, no var', metaJson.compatibility_date === '2026-11-01' && Array.isArray(metaJson.bindings) && metaJson.bindings.length === 0, JSON.stringify({ d: metaJson.compatibility_date, b: metaJson.bindings }));
    const interop = /__toESM\(/.test(code) ? '__toESM(require_handler()) — esbuild\'s CommonJS interop: the default import is module.exports' : /__commonJS/.test(code) ? '__commonJS wrapper' : 'unknown';
    say(`    note the default import of handler.js was compiled as: ${interop}`);
    // run the uploaded bundle: does its default export forward a request?
    const bundleFile = path.join(tmp, 'uploaded-index.mjs');
    fs.writeFileSync(bundleFile, code);
    const bundle = await import(bundleFile);
    const realFetch = global.fetch;
    let sent = null;
    global.fetch = async (u, init) => { sent = { url: String(u), init }; return new Response('from-origin', { status: 200 }); };
    let ans;
    try {
      ans = await bundle.default.fetch(new Request('https://firm.example-platform.test/a/b?c=1', { headers: { 'cf-connecting-ip': '203.0.113.9', 'x-original-host': 'evil.test' } }), { ORIGIN_URL: 'https://origin.example.test', FRONT_DOOR_SECRET: 'S'.repeat(43) });
    } finally { global.fetch = realFetch; }
    const h = sent && new Headers(sent.init.headers);
    check('the uploaded bundle runs (node): its default export forwards with the three headers', !!sent && ans.status === 200 && sent.url === 'https://origin.example.test/a/b?c=1' && h.get('x-yc-front-door') === 'S'.repeat(43) && h.get('x-original-host') === 'firm.example-platform.test' && h.get('x-yc-client-ip') === '203.0.113.9', sent ? sent.url : 'no call');
    const unconf = await bundle.default.fetch(new Request('https://firm.example-platform.test/'), {});
    check('the uploaded bundle answers 503 without its secrets', unconf.status === 503);

    // ── 4. secret ─────────────────────────────────────────────────────────────
    r = await stage('secret (read-only): the plan', ['secret'], true);
    check('nothing written, nothing sent', mutating(r.reqs).length === 0 && (await slot('front_door_secret')) === null);

    r = await stage('secret --apply: the first secret', ['secret', '--apply', '--allow-unlanded'], true);
    const s1 = await slot('front_door_secret');
    const puts1 = r.reqs.filter((q) => q.method === 'PUT' && q.url.endsWith('/secrets'));
    check('row: a 43-character secret, is_secret = 1; the previous slot untouched', !!s1 && /^[A-Za-z0-9_-]{43}$/.test(s1.v) && Number(s1.s) === 1 && (await slot('front_door_secret_prev')) === null);
    check('wrangler sent ORIGIN_URL then FRONT_DOOR_SECRET, each as { name, text, type: secret_text } in the BODY', puts1.length === 2 && JSON.parse(puts1[0].body).name === 'ORIGIN_URL' && JSON.parse(puts1[1].body).name === 'FRONT_DOOR_SECRET' && JSON.parse(puts1[1].body).type === 'secret_text');
    check('the Worker\'s secret is the row\'s, byte for byte (no newline added)', worker().secrets.get('FRONT_DOOR_SECRET') === s1.v);
    check('the Worker\'s ORIGIN_URL is the service URL', worker().secrets.get('ORIGIN_URL') === origin);
    check('every secret request went to the configured account', puts1.every((q) => q.url.includes(`/accounts/${ACCOUNT}/`)));

    r = await stage('secret --apply again: no second secret', ['secret', '--apply', '--allow-unlanded'], true);
    const puts2 = r.reqs.filter((q) => q.method === 'PUT' && q.url.endsWith('/secrets'));
    check('the row is unchanged', (await slot('front_door_secret')).v === s1.v && (await slot('front_door_secret_prev')) === null);
    check('the same value was put once more; ORIGIN_URL was left alone', puts2.length === 1 && JSON.parse(puts2[0].body).text === s1.v);

    // ── 5. rotate ─────────────────────────────────────────────────────────────
    r = await stage('rotate --apply straight after: finishes, makes no other', ['rotate', '--apply', '--allow-unlanded'], true);
    check('the row is unchanged (the secret is too young)', (await slot('front_door_secret')).v === s1.v && (await slot('front_door_secret_prev')) === null);

    await age();
    r = await stage('rotate --apply (the secret is an hour old)', ['rotate', '--apply', '--allow-unlanded'], true);
    const s2 = await slot('front_door_secret');
    const p2 = await slot('front_door_secret_prev');
    const puts3 = r.reqs.filter((q) => q.method === 'PUT' && q.url.endsWith('/secrets')).map((q) => JSON.parse(q.body).text);
    check('row: a new current secret, the old one in the previous slot', s2.v !== s1.v && /^[A-Za-z0-9_-]{43}$/.test(s2.v) && p2 && p2.v === s1.v && Number(p2.s) === 1);
    check('the Worker was sent the old one first (finish), then the new one', puts3.length === 2 && puts3[0] === s1.v && puts3[1] === s2.v, `${puts3.length} put(s)`);
    check('the Worker holds the new one', worker().secrets.get('FRONT_DOOR_SECRET') === s2.v);

    // ── 6. the failure at the heart of it: the row written, wrangler refused ──
    await age();
    // let the first put (the finish) through and refuse the second (the new secret)
    stub.fail.secretPutSkip = 1;
    stub.fail.secretPut = 5;
    r = await stage('rotate --apply, and Cloudflare refuses the NEW secret', ['rotate', '--apply', '--allow-unlanded'], false);
    stub.fail.secretPut = 0;
    stub.fail.secretPutSkip = 0;
    const s3 = await slot('front_door_secret');
    const p3 = await slot('front_door_secret_prev');
    const onWorker = worker().secrets.get('FRONT_DOOR_SECRET');
    check('row: a third secret is current, the second in the previous slot', s3.v !== s2.v && p3.v === s2.v);
    check('the Worker still sends the second — which the origin accepts (previous slot)', onWorker === s2.v && [s3.v, p3.v].includes(onWorker));
    check('NO-GO names the command that finishes it', /secret --apply/.test(r.last));

    r = await stage('rotate --apply run again by mistake: no fourth secret', ['rotate', '--apply', '--allow-unlanded'], true);
    check('the row did not change', (await slot('front_door_secret')).v === s3.v && (await slot('front_door_secret_prev')).v === s2.v);
    check('the Worker now holds the current secret', worker().secrets.get('FRONT_DOOR_SECRET') === s3.v);

    stub.scripts.get('yc-front-door').secrets.set('FRONT_DOOR_SECRET', 'something-else-entirely');
    r = await stage('secret --apply: the repair when the Worker holds anything else', ['secret', '--apply', '--allow-unlanded'], true);
    check('the Worker holds the current secret again; the row did not change', worker().secrets.get('FRONT_DOOR_SECRET') === s3.v && (await slot('front_door_secret')).v === s3.v);

    // ── 6b. a stray .env in the Worker's directory: wrangler would load it ────
    const strayEnv = path.join(ROOT, 'cloudflare', 'front-door', '.env');
    const hadEnv = fs.existsSync(strayEnv);
    check('(setup) the Worker directory holds no .env of its own', !hadEnv);
    if (!hadEnv) {
      fs.writeFileSync(strayEnv, 'CLOUDFLARE_API_BASE_URL=http://127.0.0.1:1/elsewhere\n');
      try {
        r = await stage('secret --apply with a stray .env in cloudflare/front-door', ['secret', '--apply', '--allow-unlanded'], false);
        check('refused, naming the file; wrangler was never started (no request at all)', /\.env/.test(r.last) && /did not put there/.test(r.last) && r.reqs.length === 0, `${r.reqs.length} request(s)`);
      } finally { fs.rmSync(strayEnv, { force: true }); }
    }

    // ── 6c. the two account ids swapped in the config file ────────────────────
    // wrangler's login lists both accounts; the zone belongs to one of them
    const swappedFile = path.join(tmp, 'front-door-swapped.env');
    fs.writeFileSync(swappedFile, `CLOUDFLARE_ACCOUNT_ID=${OTHER}\nFRONT_DOOR_OTHER_ACCOUNT_ID=${ACCOUNT}\nWRANGLER_VERSION=${version}\nFRONT_DOOR_APP_ZONE=${ZONE}\n`);
    for (const st of ['deploy', 'secret', 'rotate']) {
      const uploads = worker().uploads.length;
      const held = worker().secrets.get('FRONT_DOOR_SECRET');
      r = await stage(`${st} --apply with the account ids SWAPPED in the config`, [st, '--apply', '--allow-unlanded'], false, ['--config', swappedFile]);
      check('refused: the zone is not a zone of that account', /is NOT a zone of the configured account/.test(r.last) && /nothing was changed$/.test(r.last));
      check('no changing request, none under /accounts/ of the other account; the Worker and the row are as they were',
        mutating(r.reqs).length === 0 && !r.reqs.some((q) => q.url.includes(`/accounts/${OTHER}/`)) && worker().uploads.length === uploads && worker().secrets.get('FRONT_DOOR_SECRET') === held && (await slot('front_door_secret')).v === s3.v,
        r.reqs.map((q) => q.method + ' ' + q.url.replace(/\?.*/, '')).join(', '));
      // these GETs name the other account by design (the question asked); kept out of the whole-run sweep below
      stub.requests.splice(r.mark);
    }

    // ── 7. a second deploy keeps secrets and writes no route ──────────────────
    stub.routes.push({ id: 'd'.repeat(32), pattern: `${HOST}/*`, script: 'yc-front-door' });
    // a Custom Domain made in the dashboard (how the first real host was attached, 2026-12-08)
    stub.domains.push({ id: 'c'.repeat(32), hostname: `domain-${HOST}`, service: 'yc-front-door', zone_id: stub.zoneId, zone_name: stub.zoneName });
    r = await stage('deploy --apply again (the Worker exists, a route was added by hand)', ['deploy', '--apply', '--allow-unlanded'], true);
    check('uploaded as a new version, through the versions API', worker().uploads.length === 2 && worker().uploads[1].via === 'POST versions');
    check('no route request of any kind; the hand-made route is still there', !r.reqs.some((q) => /\/routes/.test(q.url) && q.method !== 'GET') && stub.routes.length === 1);
    check('no Custom Domain request of any kind; the hand-made one is still there', !r.reqs.some((q) => /\/domains/.test(q.url) && (q.method !== 'GET' || /\/domains\/records/.test(q.url))) && stub.domains.length === 1,
      r.reqs.filter((q) => /\/domains/.test(q.url)).map((q) => q.method + ' ' + q.url.replace(/^.*\/workers/, '')).join(', '));
    check('the secrets are still on the Worker', worker().secrets.get('FRONT_DOOR_SECRET') === s3.v && worker().secrets.has('ORIGIN_URL'));
    const sub2 = r.reqs.filter((q) => q.method === 'POST' && q.url.endsWith('/subdomain'));
    check('workers.dev stays off', sub2.every((q) => JSON.parse(q.body.toString()).enabled === false) && worker().subdomain.enabled === false);

    // ── 8. host ───────────────────────────────────────────────────────────────
    r = await stage('host (read-only)', ['host', '--host', HOST], true);
    const [h0] = await conn.query('SELECT COUNT(*) AS n FROM hosts');
    check('nothing written', Number(h0[0].n) === 0);
    r = await stage('host --apply', ['host', '--apply', '--allow-unlanded', '--host', HOST], true);
    const [h1] = await conn.query('SELECT hostname, role, is_primary, redirect_to_primary, brand_id, status FROM hosts');
    check('one row: app, active, the firm\'s, not primary', h1.length === 1 && h1[0].hostname === HOST && h1[0].role === 'app' && h1[0].status === 'active' && h1[0].brand_id === null && Number(h1[0].is_primary) === 0 && Number(h1[0].redirect_to_primary) === 0);
    r = await stage('host --apply again', ['host', '--apply', '--allow-unlanded', '--host', HOST], true);
    const [h2] = await conn.query('SELECT COUNT(*) AS n FROM hosts');
    check('still one row', Number(h2[0].n) === 1);
    r = await stage('host --apply for a name outside the platform domain', ['host', '--apply', '--allow-unlanded', '--host', 'app.elsewhere.test'], false);
    check('refused, nothing written', /not under the platform domain/.test(r.last) && Number((await conn.query('SELECT COUNT(*) AS n FROM hosts'))[0][0].n) === 1);

    // ── 9. check at the end ───────────────────────────────────────────────────
    r = await stage('check: everything in place', ['check', '--host', HOST], true);
    check('lists both secrets, workers.dev off, the route', /FRONT_DOOR_SECRET/.test(r.out) && /off \(and preview URLs off\)/.test(r.out) && r.out.includes(`${HOST}/* → yc-front-door`));

    // ── 10. a brand's public host: the row, the path routes, the proofs ────────
    await conn.query("INSERT INTO brands (id, slug, name, active) VALUES (7, 'seven', 'Brand Seven', 1), (8, 'eight', 'Brand Eight', 0)");
    await conn.query("INSERT INTO app_settings (`key`, `value`, is_secret) VALUES ('front_door_mode', 'accept', 0)");
    const pubRows = async () => (await conn.query('SELECT hostname, role, is_primary, redirect_to_primary, brand_id, status FROM hosts WHERE hostname = ?', [PUB]))[0];
    const hostCount = async () => Number((await conn.query('SELECT COUNT(*) AS n FROM hosts'))[0][0].n);
    const before = await hostCount();

    r = await stage('host --public: a brand\'s own domain without --allow-other-zone', ['host', '--public', '--brand', '7', '--host', PUB], false);
    check('refused: not under the platform domain; nothing written', /not under the platform domain/.test(r.last) && (await hostCount()) === before);
    r = await stage('host --public without a brand', ['host', '--public', '--host', PUB, '--allow-other-zone'], false);
    check('refused: a firm\'s public host belongs to the crossover; nothing written', /needs --brand/.test(r.last) && /crossover/.test(r.last) && (await hostCount()) === before);
    r = await stage('host --public (read-only)', ['host', '--public', '--brand', '7', '--host', PUB, '--allow-other-zone'], true);
    check('says what --apply would insert: public, the brand by name, primary; nothing written', /will insert brand-site\.test as role 'public', active, brand 7 \(Brand Seven\), primary /.test(r.last) && (await hostCount()) === before, r.last.slice(0, 200));
    check('names the --apply command with the same arguments', r.last.endsWith(`Next: node scripts/frontDoor.js host --public --brand 7 --apply --host ${PUB} --allow-other-zone`));
    for (const [title, brand, re] of [['a retired brand', '8', /brand 8 \(Brand Eight\) is not active/], ['a brand that does not exist', '99', /there is no brand 99/]]) {
      for (const apply of [[], ['--apply', '--allow-unlanded']]) {
        r = await stage(`host --public ${apply[0] || '(read-only)'} for ${title}`, ['host', '--public', '--brand', brand, ...apply, '--host', PUB, '--allow-other-zone'], false);
        check('refused, nothing written', re.test(r.last) && (await hostCount()) === before, r.last.slice(0, 160));
      }
    }
    r = await stage('host --public --apply', ['host', '--public', '--brand', '7', '--apply', '--allow-unlanded', '--host', PUB, '--allow-other-zone'], true);
    let pr = await pubRows();
    check('one row: public, active, brand 7, primary, no redirect', pr.length === 1 && pr[0].role === 'public' && pr[0].status === 'active' && Number(pr[0].brand_id) === 7 && Number(pr[0].is_primary) === 1 && Number(pr[0].redirect_to_primary) === 0 && (await hostCount()) === before + 1, JSON.stringify(pr));
    check('GO points at the runbook section, not at the app host\'s steps 6 and 7', /A brand's public host on someone else's site/.test(r.last) && !/steps 6 and 7/.test(r.last));
    r = await stage('host --public --apply again', ['host', '--public', '--brand', '7', '--apply', '--allow-unlanded', '--host', PUB, '--allow-other-zone'], true);
    check('nothing was written; still one row', /nothing was written/.test(r.last) && (await hostCount()) === before + 1);
    r = await stage('host --apply (the APP variant) for the same name', ['host', '--apply', '--allow-unlanded', '--host', PUB, '--allow-other-zone'], false);
    pr = await pubRows();
    check('refused: the name is a public row; the row is as it was', /role 'public'/.test(r.last) && pr.length === 1 && pr[0].role === 'public' && Number(pr[0].brand_id) === 7);
    r = await stage('host --public for the app host\'s name', ['host', '--public', '--brand', '7', '--apply', '--allow-unlanded', '--host', HOST], false);
    check('refused: the name is an app row; still the same rows', /role 'app'/.test(r.last) && (await hostCount()) === before + 1);

    // the path routes, in the brand's own zone: first as an older Worker holds them — with its /m*, which the cutover deletes
    const zone = stub.addZone(PUB);
    let rid = 0;
    const route = (path, script) => ({ id: (++rid).toString(16).padStart(32, '0'), pattern: PUB + path, script });
    const OLD_PATHS = ['/b/*', '/book/*', '/api/book/*', '/m*', '/api/m/*', '/api/manage-config'];
    OLD_PATHS.forEach((p) => zone.routes.push(route(p, 'older-worker')));
    r = await stage('check --host <public host>: an older Worker still holds its routes', ['check', '--host', PUB], false);
    check('the expected routes naming another Worker are a ✗ with the repoint; its /m* is a ! (not an expected pattern); NO-GO',
      /✗ route covering brand-site\.test\s+.*→ older-worker.*Repoint each one to yc-front-door in place/.test(r.out) && (r.out.split('\n').find((l) => /✗ route covering/.test(l)).match(/→ older-worker/g) || []).length === 5
      && /! route overlapping an expected path of brand-site\.test\s+brand-site\.test\/m\* → older-worker/.test(r.out) && /marked ✗/.test(r.last));
    // the `routes` stage beside an older Worker's routes: it edits none of them, so it refuses and writes nothing
    const N = L.PUBLIC_ROUTE_PATHS.length;
    zone.routePost = { token: API_TOKEN };
    const envRoutes = { ...env, FRONT_DOOR_CF_API_TOKEN: API_TOKEN };
    const routesStage = (title, more, expectOk, runEnv = envRoutes, h = PUB) => stage(title, ['routes', '--host', h, ...more], expectOk, cfg, runEnv);
    const APPLY = ['--apply', '--allow-unlanded'];
    const routePosts = (reqs) => reqs.filter((q) => q.method === 'POST' && q.url.endsWith(`/zones/${zone.id}/workers/routes`));
    const snapshot = () => JSON.stringify(zone.routes);
    // the routes repointed by hand above carry no failure mode in the list, and no create answer of any run named them: the
    // stage says so on every run after them, whoever created the rest
    const unstated = () => zone.routes.filter((x) => x.script === 'yc-front-door' && typeof x.request_limit_fail_open !== 'boolean').map((x) => x.pattern);
    const darkTail = () => (unstated().length ? ` — the failure mode of ${unstated().length} route(s) was not stated by Cloudflare: read it in the dashboard (the ! line above)` : '');
    let was = snapshot();
    r = await routesStage('routes --apply: an older Worker still holds expected routes', APPLY, false);
    check('refused: an expected route names another Worker, to repoint by hand; nothing was sent or changed', /an expected route of brand-site\.test names another Worker or none: .*→ older-worker.*this stage edits no route\. Nothing was written$/.test(r.last) && mutating(r.reqs).length === 0 && snapshot() === was, r.last);
    // the cutover, by hand: repoint five, delete /m*
    zone.routes.forEach((x) => { if (x.pattern !== `${PUB}/m*`) x.script = 'yc-front-door'; });
    const lacking = L.PUBLIC_ROUTE_PATHS.filter((p) => !OLD_PATHS.includes(p));
    r = await stage('check --host <public host>: five repointed; every other expected route not there yet', ['check', '--host', PUB], true);
    check('GO naming exactly the lacking routes, and the routes stage — not prove', r.last.includes(`${lacking.length} of its ${N} expected routes do not exist: ${lacking.map((p) => PUB + p).join(', ')}.`) && r.last.includes(`Next: node scripts/frontDoor.js routes --host ${PUB} `) && !/prove --host/.test(r.last), r.last);
    zone.routes.splice(zone.routes.findIndex((x) => x.pattern === `${PUB}/m*`), 1);
    const held = zone.routes.map((x) => ({ ...x }));

    // routes, read-only: what is there, what is missing, and the whole Cache Rule expression — nothing sent that changes anything
    was = snapshot();
    r = await routesStage('routes (read-only)', [], true);
    check('names the routes there and exactly the lacking ones', r.out.includes(`expected routes of ${PUB} that name yc-front-door: ${held.length} of ${N}`) && r.out.includes(`! expected routes of ${PUB} that do not exist: ${lacking.map((p) => PUB + p).join('  ')}`), r.out.slice(0, 400));
    check('prints the whole Cache Rule expression of the same list, on a line of its own', r.out.split('\n').some((l) => l.trim() === L.publicCacheRuleExpression(PUB)) && L.PUBLIC_ROUTE_PATHS.every((p) => L.publicCacheRuleExpression(PUB).includes(`"${p.replace(/\*$/, '')}"`)));
    check('GO naming --apply, and the Cache Rule first; no changing request; no route changed', r.last.includes(`--apply will create ${lacking.length} route(s) to yc-front-door, fail closed`) && /Save the Cache Rule expression above in the zone FIRST, by hand\. Next: node scripts\/frontDoor\.js routes --host brand-site\.test --apply$/.test(r.last) && mutating(r.reqs).length === 0 && snapshot() === was, r.last);
    check('the read-only run needs no API token and reads none', !JSON.stringify(r.reqs.map((q) => q.headers)).includes(API_TOKEN));

    // --apply without the API token: wrangler's login is never used to write
    r = await routesStage('routes --apply with no API token', APPLY, false, env);
    check('refused naming both variables; nothing was sent that changes anything', /FRONT_DOOR_CF_API_TOKEN/.test(r.last) && /CF_FULL_ACCESS_TOKEN/.test(r.last) && /Workers Routes: Edit/.test(r.last) && mutating(r.reqs).length === 0 && snapshot() === was, r.last);
    // …and a token Cloudflare refuses
    r = await routesStage('routes --apply with a token Cloudflare does not know', APPLY, false, { ...env, FRONT_DOOR_CF_API_TOKEN: 'stub-api-token-' + 'X'.repeat(30) });
    check('NO-GO: says the API token and its permission, prints no part of it; one POST, no route made', /Cloudflare refused the API token/.test(r.out) && /Workers Routes: Edit/.test(r.out) && !r.out.includes('X'.repeat(30)) && routePosts(r.reqs).length === 1 && snapshot() === was && r.last.includes(`${lacking.length} of the ${N} expected routes of ${PUB} still do not exist`), r.last);

    // --apply, and Cloudflare fails the third call: two are made, the rest named, "run again"
    zone.routePost.n = 0;
    zone.routePost.refuse = 3;
    r = await routesStage('routes --apply: Cloudflare fails the third route', APPLY, false);
    check('NO-GO: two created, the writing stopped at the failure, the rest named, run again', routePosts(r.reqs).length === 3 && zone.routes.length === held.length + 2 && r.last.includes('2 route(s) were created') && r.last.includes(`${lacking.length - 2} of the ${N} expected routes of ${PUB} still do not exist: ${lacking.slice(2).map((p) => PUB + p).join(', ')}.`) && /routes --host brand-site\.test --apply again: it creates only what is missing\. The same reason twice in a row means the API refuses the request itself: create the routes in the dashboard \(.*step \(c\)\)\.$/.test(r.last), r.last);
    // the same command again, and the first answer is LOST: the route was made all the same — the list says so, not the answer
    zone.routePost.n = 0;
    zone.routePost.refuse = null;
    zone.routePost.lost = 1;
    r = await routesStage('routes --apply again: the first answer is lost', APPLY, false);
    check('NO-GO: one POST, and the route it made is counted from the list read again', routePosts(r.reqs).length === 1 && zone.routes.length === held.length + 3 && r.last.includes(`1 route(s) were created (${PUB}${lacking[2]}), then a call failed`) && r.last.includes(`${lacking.length - 3} of the ${N} expected routes of ${PUB} still do not exist`), r.last);
    // …and again: only what is still missing
    zone.routePost.n = 0;
    zone.routePost.lost = null;
    r = await routesStage('routes --apply a third time', APPLY, true);
    const rPosts = routePosts(r.reqs);
    const rBodies = rPosts.map((q) => JSON.parse(q.body.toString()));
    check('one POST for each route still missing, in the list\'s order — and for no other', JSON.stringify(rBodies.map((x) => x.pattern)) === JSON.stringify(lacking.slice(3).map((p) => PUB + p)), rBodies.map((x) => x.pattern).join(' '));
    check('each names the Worker and asks for fail closed', rBodies.every((x) => x.script === 'yc-front-door' && x.request_limit_fail_open === false && Object.keys(x).sort().join() === 'pattern,request_limit_fail_open,script'));
    check('each carried the API token — never wrangler\'s login token', rPosts.every((q) => q.headers.authorization === `Bearer ${API_TOKEN}`) && !rPosts.some((q) => q.headers.authorization.includes(TOKEN)));
    check('nothing but POSTs to the zone\'s routes changed anything: no PUT, PATCH or DELETE anywhere', mutating(r.reqs).length === rPosts.length);
    check('the routes that were there are as they were (ids, patterns, Workers)', held.every((h) => zone.routes.some((x) => JSON.stringify(x) === JSON.stringify(h))));
    check(`GO: all ${N} name the Worker, read again; next is check`, r.last === `GO — ${rPosts.length} route(s) created; all ${N} expected routes of ${PUB} name yc-front-door${darkTail()}. Next: node scripts/frontDoor.js check --host ${PUB}` && unstated().length > 0 && r.out.includes(`! Cloudflare did not state the failure mode of ${unstated().length} route(s) of ${PUB} naming yc-front-door: ${unstated().join('  ')} — read each once in the dashboard`) && r.out.includes(`✓ read again: all ${N} expected routes of ${PUB} name yc-front-door`) && zone.routes.length === N && zone.routes.every((x) => x.script === 'yc-front-door'), r.last);
    check('neither the API token, a route id nor the zone id is in the output', !r.out.includes(API_TOKEN) && !r.out.includes(zone.id) && !zone.routes.some((x) => r.out.includes(x.id)));
    // a third time: nothing to do, nothing sent
    was = snapshot();
    r = await routesStage('routes --apply once more', APPLY, true);
    check('GO, nothing written: no changing request, the routes unchanged', r.last === `GO — all ${N} expected routes of ${PUB} name yc-front-door; nothing was written${darkTail()}. Next: node scripts/frontDoor.js check --host ${PUB}` && mutating(r.reqs).length === 0 && snapshot() === was, r.last);
    // a route Cloudflare reports as failing OPEN is a NO-GO — read from the list, whatever was sent
    const fo = zone.routes.find((x) => x.pattern === `${PUB}/c/*`);
    fo.request_limit_fail_open = true;
    r = await routesStage('routes (read-only): Cloudflare reports one of ours as failing open', [], false);
    check('NO-GO naming the route and the dashboard; nothing sent', r.last.includes(`1 route(s) of ${PUB} naming yc-front-door FAIL OPEN`) && r.last.includes(`${PUB}/c/*`) && mutating(r.reqs).length === 0, r.last);
    fo.request_limit_fail_open = false;
    // a route list whose own result_info says there is more than it returned is NOT the list: nothing is judged on a part
    zone.routesCut = 3;
    r = await routesStage('routes --apply: the route list says it holds more than it returned', APPLY, false);
    check('NO-GO: the routes were not read, nothing sent', /could not be read \(routes of brand-site\.test unread \(the answer holds \d+ of \d+ — a part of a list is not the list\)\)/.test(r.last) && mutating(r.reqs).length === 0 && snapshot() === was, r.last);
    r = await stage('check --host <public host>: the same cut list', ['check', '--host', PUB], false);
    check('check marks the routes NOT READ (✗), does not call the host routed, and does not point at prove', /routes of brand-site\.test unread \(the answer holds/.test(r.out) && /✗ Worker routes for brand-site\.test\s+NOT READ/.test(r.out) && !/all \d+ name yc-front-door/.test(r.out) && !/prove --host/.test(r.last), r.last);
    zone.routesCut = 0;
    // what the stage is not for: an app host, the firm's own names, a name with no row
    for (const [what, h, re] of [['an app host', HOST, /is an app host, not a brand's public host: the WHOLE hostname/], ['a name with no row', 'nobody.' + PUB, /has no hosts row/]]) {
      r = await routesStage(`routes --apply for ${what}`, APPLY, false, envRoutes, h);
      check('refused before anything was asked of Cloudflare; nothing written', re.test(r.last) && /Nothing was written$/.test(r.last) && r.reqs.filter((q) => q.url.startsWith('/client/v4')).length === 0, r.last);
    }
    // more of the hostname than the expected paths: refused, and nothing deleted
    zone.routes.push(route('/*', 'yc-front-door'));
    was = snapshot();
    r = await routesStage('routes --apply: someone added <host>/* → yc-front-door', APPLY, false);
    check('refused: this stage deletes nothing; no changing request', /a route sends more of brand-site\.test to yc-front-door than the expected paths: brand-site\.test\/\* → yc-front-door.*this stage deletes nothing/.test(r.last) && mutating(r.reqs).length === 0 && snapshot() === was, r.last);
    zone.routes.pop();
    r = await stage('check --host <public host>: every expected route names yc-front-door', ['check', '--host', PUB], true);
    check('routed; next is prove', r.last.endsWith(`${PUB} is a public host and all ${N} of its expected routes name the Worker. Next: node scripts/frontDoor.js prove --host ${PUB}`), r.last);
    check('every expected route is listed, and the ✓ row says so', L.PUBLIC_ROUTE_PATHS.every((p) => r.out.includes(`${PUB}${p} → yc-front-door`)) && new RegExp(`✓ expected routes of brand-site\\.test\\s+all ${N} name yc-front-door`).test(r.out));
    check('check sent no changing request, and asked for the routes of the brand\'s zone', mutating(r.reqs).length === 0 && r.reqs.some((q) => q.method === 'GET' && q.url.endsWith(`/zones/${zone.id}/workers/routes`)));

    // the whole hostname must never go to the Worker
    zone.routes.push(route('/*', 'yc-front-door'));
    r = await stage('check --host <public host>: someone added <host>/* → yc-front-door', ['check', '--host', PUB], false);
    check('a ✗: the brand\'s own site would go to the app; NO-GO', /✗ route sending more of brand-site\.test to the Worker\s+brand-site\.test\/\* → yc-front-door/.test(r.out) && /marked ✗/.test(r.last));
    zone.routes.pop();
    stub.domains.push({ id: 'e'.repeat(32), hostname: PUB, service: 'yc-front-door', zone_id: zone.id, zone_name: PUB });
    r = await stage('check --host <public host>: someone made the host a Custom Domain of the Worker', ['check', '--host', PUB], false);
    check('a ✗: the Worker would be the origin of the whole hostname; NO-GO', /✗ Custom Domain brand-site\.test\s+.*the WHOLE hostname/.test(r.out) && /marked ✗/.test(r.last));
    stub.domains.pop();
    zone.routes.push(route('/blog/*', 'brand-site'));
    r = await stage('check --host <public host>: the brand\'s own route beside ours', ['check', '--host', PUB], true);
    check('a fact, no ✗, still routed', /other routes of brand-site\.test\s+brand-site\.test\/blog\/\* → brand-site — the brand's own/.test(r.out) && /prove --host/.test(r.last));
    zone.routes.pop();
    const keep = zone.routes.splice(0);
    r = await stage('check --host <public host>: no route at all', ['check', '--host', PUB], true);
    check('next is the routes stage, which prints the Cache Rule to set first', r.last.includes(`is a public host; none of its ${N} expected routes exists. Next: node scripts/frontDoor.js routes --host ${PUB} (it prints the Cache Rule to set first, by hand`) && /runbook, "A brand's public host on someone else's site"/.test(r.last), r.last);
    zone.routes.push(...keep);

    // prove: the stand-in answers as the app does for a request the front door sent to a public host
    const proveEnv = { ...env, YC_SESSION_KEY: SESSION_KEY, FRONT_DOOR_STUB_HOST_URL: origin };
    const proveStage = (title, expectOk) => stage(title, ['prove', '--host', PUB], expectOk, cfg, proveEnv);
    const keyed = (reqs) => reqs.filter((q) => JSON.stringify(q.headers).includes(SESSION_KEY) || q.url.includes(SESSION_KEY) || q.body.includes(SESSION_KEY));
    stub.app.on = { key: SESSION_KEY, host: PUB, kind: 'public', mode: 'accept', throughHost: `127.0.0.1:${port}`, cache: null };
    // before the key goes anywhere: the diagnostic route must be there and name the Worker
    const diagRoute = zone.routes.find((x) => x.pattern === `${PUB}/api/readonly/front-door*`);
    zone.routes.splice(zone.routes.indexOf(diagRoute), 1);
    r = await proveStage('prove --host <public host>: the diagnostic route was deleted', false);
    check('refused: no route covers the path; NO request carried the session key', /no route naming yc-front-door covers brand-site\.test\/api\/readonly\/front-door/.test(r.last) && /No request carrying the session key was sent\.$/.test(r.last) && keyed(r.reqs).length === 0, `${keyed(r.reqs).length} keyed request(s)`);
    diagRoute.script = 'older-worker';
    zone.routes.push(diagRoute);
    r = await proveStage('prove --host <public host>: the diagnostic route names another Worker', false);
    check('refused; NO request carried the session key', /that does not name yc-front-door might take requests for/.test(r.last) && /No request carrying the session key was sent\.$/.test(r.last) && keyed(r.reqs).length === 0);
    diagRoute.script = 'yc-front-door';
    // ours is in place, and a MORE SPECIFIC route that is not ours would take the forms beginning with the path
    for (const [what, script] of [['no Worker', null], ['the older Worker', 'older-worker']]) {
      zone.routes.push({ ...route('/api/readonly/front-door/*', script), script });
      r = await stage(`check --host <public host>: a more specific route under the diagnostic path names ${what}`, ['check', '--host', PUB], true);
      check('check reads it as an overlap (a !), every expected route still ours', /! route overlapping an expected path of brand-site\.test\s+brand-site\.test\/api\/readonly\/front-door\/\* → /.test(r.out) && r.last.includes(`all ${N} of its expected routes name the Worker`), r.last);
      r = await proveStage(`prove --host <public host>: a more specific route under the diagnostic path names ${what}`, false);
      check('refused, naming the route; NO request carried the session key', /that does not name yc-front-door might take requests for brand-site\.test\/api\/readonly\/front-door: brand-site\.test\/api\/readonly\/front-door\/\* → /.test(r.last) && /No request carrying the session key was sent\.$/.test(r.last) && keyed(r.reqs).length === 0, `${keyed(r.reqs).length} keyed request(s)`);
      check('and nothing at all was asked of the host', !r.reqs.some((q) => new URL(q.url, 'http://x').pathname.startsWith('/api/readonly/front-door')));
      zone.routes.pop();
    }
    stub.app.on.keyless = 404;
    r = await proveStage('prove --host <public host>: without a key the path does not answer the app\'s 401', false);
    check('refused; NO request carried the session key', /answered 404 without a key, not the app's 401/.test(r.last) && keyed(r.reqs).length === 0);
    // a 401 is not enough: a site behind a login answers 401 everywhere, and a DNS-only record makes every route inert
    stub.app.on.keyless = 'bare401';
    r = await proveStage('prove --host <public host>: the host answers a bare 401 (a site behind a login; the record is not proxied)', false);
    check('refused: no cf-ray; NO request carried the session key', /answered 401 without a key but with no cf-ray header/.test(r.last) && /No request carrying the session key was sent\.$/.test(r.last) && keyed(r.reqs).length === 0, `${keyed(r.reqs).length} keyed request(s)`);
    stub.app.on.keyless = 'nocf';
    r = await proveStage('prove --host <public host>: the app\'s own answer, but not through Cloudflare', false);
    check('refused: no cf-ray; NO request carried the session key', /with no cf-ray header — the answer did not come through Cloudflare/.test(r.last) && keyed(r.reqs).length === 0);
    stub.app.on.keyless = null;
    r = await proveStage('prove --host <public host>', true);
    check('the keyless question was asked before the key went out, and per family', /without a key the path answers 401 \(the app's key gate, through Cloudflare\) over IPv4( and IPv6)?: the session key may go there, over IPv4( and IPv6)? only/.test(r.out) && r.reqs.filter((q) => q.headers.host === `127.0.0.1:${port}` && q.url === '/api/readonly/front-door' && q.method === 'GET' && !q.headers['x-readonly-api-key']).length >= 2, r.last);
    check('the key went only to the diagnostic path as written (with or without a query); the four other forms were not sent', keyed(r.reqs).length > 0 && keyed(r.reqs).every((q) => /^\/api\/readonly\/front-door(\?.*)?$/.test(q.url)) && (r.out.match(/→ {2}not sent: on a public host the session key goes only to \/api\/readonly\/front-door as written/g) || []).length === 4, [...new Set(keyed(r.reqs).map((q) => q.url))].join(' '));
    const asked = (reqs, p) => reqs.filter((q) => q.headers.host === `127.0.0.1:${port}` && new URL(q.url, 'http://x').pathname === p);
    check('GO for a public host, and what is left by hand: a link of each kind', /every proof passed through the public host brand-site\.test\. Next: Fred: open a booking link, a manage link and one link of each other kind the brand uses on brand-site\.test by hand/.test(r.last), r.last);
    check('the routed static file was asked through the host exactly twice, without the key: 200 text/css, not from the cache', asked(r.reqs, '/theme.css').length === 2 && asked(r.reqs, '/theme.css').every((q) => !q.headers['x-readonly-api-key']) && /✓ \/theme\.css twice: 200, text\/css — the route brand-site\.test\/theme\.css reaches the app's file/.test(r.out) && /✓ \/theme\.css twice: cf-cache-status ABSENT, ABSENT/.test(r.out));
    check('the "NOT tested" line names the routed kinds prove never asks, from the list', L.PUBLIC_ROUTE_PATHS.filter((p) => !['/api/manage-config', '/u/*', '/theme.css', '/api/readonly/front-door*'].includes(p)).every((p) => r.out.split('\n').find((l) => /NOT tested here: \d+ of the \d+ routed kinds are never asked/.test(l)).includes(p)) && r.out.includes(`NOT tested here: ${N - 4} of the ${N} routed kinds are never asked`));
    check('the public proofs passed: host_kind public, both uploads whole, /api/manage-config twice, the unsubscribe page twice', (r.out.match(/✓ \/u\/A+ /g) || []).length === 2 && /✓ the host is a public host/.test(r.out) && (r.out.match(/✓ upload /g) || []).length === 2 && /✓ \/api\/manage-config twice: cf-cache-status ABSENT, ABSENT/.test(r.out) && /✓ \/api\/manage-config answered 200 both times/.test(r.out));
    check('/api/manage-config was asked through the host exactly twice; /p and /scripts.js were asked of nobody', asked(r.reqs, '/api/manage-config').length === 2 && !r.reqs.some((q) => ['/p', '/scripts.js'].includes(new URL(q.url, 'http://x').pathname)));
    check('one "NOT tested" line each for the redirect and /scripts.js', (r.out.match(/NOT tested on a public host: that a redirect passes unfollowed/g) || []).length === 1 && (r.out.match(/NOT tested on a public host: \/scripts\.js/g) || []).length === 1);
    check('the session key was sent, and is nowhere in the output', r.reqs.some((q) => q.headers['x-readonly-api-key'] === SESSION_KEY) && !r.out.includes(SESSION_KEY));
    stub.app.on.unsub = 'site';
    r = await proveStage('prove --host <public host>: the brand\'s own site answers the unsubscribe path', false);
    check('NO-GO naming the unsubscribe proof, the route and the Cache Rule', /2 proof\(s\) failed through brand-site\.test: unsubscribe, unsubscribe cache\./.test(r.last) && /✗ unsubscribe: \/u\/A+ \(no such token\) answered 404, 404, .*the route brand-site\.test\/u\/\* is missing/.test(r.out) && /✗ unsubscribe cache: \/u\/A+ twice: cf-cache-status HIT, HIT .*does not name \/u\//.test(r.out), r.last);
    stub.app.on.unsub = null;
    stub.app.on.asset = 'site';
    r = await proveStage('prove --host <public host>: the brand\'s own site answers /theme.css', false);
    check('NO-GO naming the static file proof and its cache proof, and the routes stage', /2 proof\(s\) failed through brand-site\.test: static file, static file cache\./.test(r.last) && /✗ static file: \/theme\.css answered 404, 404, content-type "text\/html.*the route brand-site\.test\/theme\.css is missing/.test(r.out) && /✗ static file cache: \/theme\.css twice: cf-cache-status HIT, HIT .*the route brand-site\.test\/theme\.css is missing, or an answer of the brand's own site stored before the route is still served .*routes --host brand-site\.test prints/.test(r.out), r.last);
    stub.app.on.asset = 'MISS';
    r = await proveStage('prove --host <public host>: the Cache Rule does not name the static file (MISS)', false);
    check('NO-GO naming the static file cache proof alone', /1 proof\(s\) failed through brand-site\.test: static file cache\./.test(r.last), r.last);
    stub.app.on.asset = null;
    stub.app.on.cache = 'HIT';
    r = await proveStage('prove --host <public host>: Cloudflare\'s cache answers /api/manage-config', false);
    check('NO-GO naming the cache proof and the Cache Rule', /1 proof\(s\) failed through brand-site\.test: cache\./.test(r.last) && /✗ cache: \/api\/manage-config twice: cf-cache-status HIT, HIT .*Cache Rule/.test(r.out), r.last);
    stub.app.on.cache = null;
    stub.app.on.kind = 'app';
    r = await proveStage('prove --host <public host>: the app does not call the host public', false);
    check('NO-GO naming host_kind', /failed through brand-site\.test: host_kind\./.test(r.last), r.last);
    stub.app.on = null;

    // ── 11. a portal host: the row, the whole hostname, the proofs ──────────────
    const rowsOf = async (h) => (await conn.query('SELECT hostname, role, is_primary, redirect_to_primary, brand_id, status FROM hosts WHERE hostname = ?', [h]))[0];
    const before11 = await hostCount();
    r = await stage('host --portal: a brand\'s own domain without --allow-other-zone', ['host', '--portal', '--brand', '7', '--host', PORTAL], false);
    check('refused: not under the platform domain; nothing written', /not under the platform domain/.test(r.last) && (await hostCount()) === before11);
    r = await stage('host --portal --public: two roles at once', ['host', '--portal', '--public', '--brand', '7', '--host', PORTAL, '--allow-other-zone'], false);
    check('refused as a usage error; nothing written', /--portal or --public, not both/.test(r.last) && (await hostCount()) === before11);
    r = await stage('host --portal (read-only)', ['host', '--portal', '--brand', '7', '--host', PORTAL, '--allow-other-zone'], true);
    check('says what --apply would insert: portal, the brand by name, not primary, no redirect; nothing written', r.last.startsWith(`GO — CHECK passed, nothing written. --apply will insert ${PORTAL} as role 'portal', active, brand 7 (Brand Seven), not primary, no redirect.`) && (await hostCount()) === before11, r.last.slice(0, 200));
    check('names the --apply command with the same arguments, and what to look at before the row', r.last.endsWith(`Next: node scripts/frontDoor.js host --portal --brand 7 --apply --host ${PORTAL} --allow-other-zone`) && /! before the row: .*portal cards' links/.test(r.out));
    for (const [title, brand, re] of [['a retired brand', '8', /brand 8 \(Brand Eight\) is not active/], ['a brand that does not exist', '99', /there is no brand 99/]]) {
      for (const apply of [[], ['--apply', '--allow-unlanded']]) {
        r = await stage(`host --portal ${apply[0] || '(read-only)'} for ${title}`, ['host', '--portal', '--brand', brand, ...apply, '--host', PORTAL, '--allow-other-zone'], false);
        check('refused, nothing written', re.test(r.last) && (await hostCount()) === before11, r.last.slice(0, 160));
      }
    }
    r = await stage('host --portal --apply', ['host', '--portal', '--brand', '7', '--apply', '--allow-unlanded', '--host', PORTAL, '--allow-other-zone'], true);
    let por = await rowsOf(PORTAL);
    check('one row: portal, active, brand 7, never primary, no redirect', por.length === 1 && por[0].role === 'portal' && por[0].status === 'active' && Number(por[0].brand_id) === 7 && Number(por[0].is_primary) === 0 && Number(por[0].redirect_to_primary) === 0 && (await hostCount()) === before11 + 1, JSON.stringify(por));
    check('GO points at the runbook section "A portal host"', /runbook, "A portal host" \(the Cache Rule, then the Custom Domain or the route /.test(r.last) && !/steps 6 and 7|someone else's site/.test(r.last));
    r = await stage('host --portal --apply again', ['host', '--portal', '--brand', '7', '--apply', '--allow-unlanded', '--host', PORTAL, '--allow-other-zone'], true);
    check('nothing was written; still one row', /nothing was written/.test(r.last) && (await hostCount()) === before11 + 1);
    for (const [title, args, re] of [
      ['host --portal with no brand for the brand\'s portal host', ['host', '--portal', '--apply', '--allow-unlanded', '--host', PORTAL, '--allow-other-zone'], /is a portal row of brand 7 .*not of the firm/],
      ['host --portal for the brand\'s PUBLIC host', ['host', '--portal', '--brand', '7', '--apply', '--allow-unlanded', '--host', PUB, '--allow-other-zone'], /role 'public'/],
      ['host --portal for the APP host', ['host', '--portal', '--apply', '--allow-unlanded', '--host', HOST], /role 'app'/],
      ['host --apply (the APP variant) for the portal host', ['host', '--apply', '--allow-unlanded', '--host', PORTAL, '--allow-other-zone'], /role 'portal'/],
      ['host --public for the portal host', ['host', '--public', '--brand', '7', '--apply', '--allow-unlanded', '--host', PORTAL, '--allow-other-zone'], /role 'portal'/],
    ]) {
      r = await stage(title, args, false);
      por = await rowsOf(PORTAL);
      check('refused; the rows are as they were', re.test(r.last) && (await hostCount()) === before11 + 1 && por.length === 1 && por[0].role === 'portal' && Number(por[0].brand_id) === 7, r.last.slice(0, 200));
    }

    // check: the WHOLE hostname goes to the Worker, or the host is not routed
    const portalRoute = (path, script) => ({ id: (++rid).toString(16).padStart(32, '0'), pattern: PORTAL + path, script });
    r = await stage('check --host <portal host>: nothing routed', ['check', '--host', PORTAL], true);
    check('next is the runbook section, not prove', /is a portal host; the whole hostname does not go to the Worker yet .*Next: Fred: runbook, "A portal host"/.test(r.last) && !/prove --host/.test(r.last), r.last);
    zone.routes.push(portalRoute('/api/*', 'yc-front-door'));
    r = await stage('check --host <portal host>: only /api/* goes to the Worker', ['check', '--host', PORTAL], true);
    check('a path route is not "routed": a ! naming it, and still the runbook section', /! routes sending only part of portal\.brand-site\.test to the Worker\s+portal\.brand-site\.test\/api\/\* — /.test(r.out) && /the whole hostname does not go to the Worker yet/.test(r.last) && !/prove --host/.test(r.last), r.last);
    zone.routes.pop();
    zone.routes.push(portalRoute('/*', 'older-worker'));
    r = await stage('check --host <portal host>: another Worker holds the hostname', ['check', '--host', PORTAL], false);
    check('a ✗; NO-GO', /✗ route covering portal\.brand-site\.test\s+portal\.brand-site\.test\/\* → older-worker/.test(r.out) && /marked ✗/.test(r.last));
    zone.routes.pop();
    zone.routes.push(portalRoute('/*', 'yc-front-door'));
    r = await stage('check --host <portal host>: <host>/* names yc-front-door', ['check', '--host', PORTAL], true);
    check('routed; next is prove', r.last === `GO — mode accept, ${PORTAL} is a portal host and the whole hostname goes to the Worker. Next: node scripts/frontDoor.js prove --host ${PORTAL}`, r.last);
    check('check sent no changing request', mutating(r.reqs).length === 0);

    // prove: the stand-in answers as the app does on a portal host (the allowlist of routes/pageLanding.js)
    const provePortal = (title, expectOk, host = PORTAL) => stage(title, ['prove', '--host', host], expectOk, cfg, proveEnv);
    const pathsThrough = (reqs) => reqs.filter((q) => q.headers.host === `127.0.0.1:${port}` && !q.url.startsWith('/client/v4')).map((q) => q.url);
    const noKey = (x) => /No request carrying the session key was sent\.$/.test(x.last) && keyed(x.reqs).length === 0;
    stub.app.on = { key: SESSION_KEY, host: PORTAL, kind: 'portal', portal: true, brand: 7, mode: 'accept', throughHost: `127.0.0.1:${port}`, cache: null, publicHost: PUB };
    const wholeRoute = zone.routes.pop();
    r = await provePortal('prove --host <portal host>: the hostname is not routed to the Worker', false);
    check('refused: the whole hostname is not shown to go to the Worker; NO request carried the session key, and the host was asked nothing', /the whole hostname portal\.brand-site\.test is not shown to go to yc-front-door/.test(r.last) && noKey(r) && pathsThrough(r.reqs).length === 0, `${keyed(r.reqs).length} keyed request(s)`);
    zone.routes.push(portalRoute('/api/readonly/front-door*', 'yc-front-door'));
    r = await provePortal('prove --host <portal host>: only the diagnostic path is routed to the Worker', false);
    check('refused all the same — a portal host is the whole hostname; NO request carried the session key', /the whole hostname portal\.brand-site\.test is not shown to go to yc-front-door/.test(r.last) && noKey(r));
    zone.routes.pop();
    zone.routes.push({ ...wholeRoute, script: 'older-worker' });
    r = await provePortal('prove --host <portal host>: the hostname goes to another Worker', false);
    check('refused; NO request carried the session key', /that does not name yc-front-door might take requests for portal\.brand-site\.test: portal\.brand-site\.test\/\* → older-worker/.test(r.last) && noKey(r));
    zone.routes.pop();
    zone.routes.push(wholeRoute);
    // the whole hostname is ours — and ONE page of the portal is routed elsewhere, or to no Worker: not the diagnostic path, and a refusal all the same
    for (const [script, shown] of [['brand-site', 'brand-site'], [null, '(no Worker)']]) {
      zone.routes.push(portalRoute('/portal/home.html*', script));
      r = await provePortal(`prove --host <portal host>: <host>/* is ours, and /portal/home.html* names ${shown}`, false);
      check('refused naming the route; NO request carried the session key, and the host was asked nothing', r.last.includes(`might take requests for ${PORTAL}: ${PORTAL}/portal/home.html* → ${shown} — `) && noKey(r) && pathsThrough(r.reqs).length === 0, r.last.slice(0, 220));
      zone.routes.pop();
    }
    // the zone itself is not active at Cloudflare: its routes do nothing, so they count as not read
    zone.status = 'pending';
    r = await provePortal('prove --host <portal host>: the zone is pending at Cloudflare', false);
    check('refused: the routes were not read; NO request carried the session key; no route list was fetched', /the Worker routes of portal\.brand-site\.test could not be read \(zone brand-site\.test is "pending" at Cloudflare, not active/.test(r.last) && noKey(r) && pathsThrough(r.reqs).length === 0 && !r.reqs.some((q) => /\/workers\/routes/.test(q.url)), r.last.slice(0, 220));
    zone.status = 'active';
    stub.domains.push({ id: 'f'.repeat(32), hostname: PORTAL, service: 'older-worker', zone_id: zone.id, zone_name: PUB });
    r = await provePortal('prove --host <portal host>: the hostname is a Custom Domain of another Worker', false);
    check('refused; NO request carried the session key', /is a Custom Domain of another Worker: portal\.brand-site\.test → older-worker/.test(r.last) && noKey(r));
    stub.domains.pop();
    for (const [keyless, what, re] of [[404, 'a 404', /answered 404 without a key, not the app's 401/], ['bare401', 'a bare 401 (the DNS record is not proxied)', /answered 401 without a key but with no cf-ray header/], ['nocf', 'the app\'s own answer, not through Cloudflare', /with no cf-ray header/]]) {
      stub.app.on.keyless = keyless;
      r = await provePortal(`prove --host <portal host>: without a key the diagnostic path answers ${what}`, false);
      check('refused: not our key gate; NO request carried the session key', re.test(r.last) && noKey(r), `${keyed(r.reqs).length} keyed request(s)`);
    }
    stub.app.on.keyless = null;
    for (const open of ['/index.html', '/api/portal/..%2f..%2findex.html']) {
      stub.app.on.open = open;
      r = await provePortal(`prove --host <portal host>: ${open} answers 200 (the gate leaks)`, false);
      check('NO-GO naming the path; NO request carried the session key', r.last.includes(`does not answer as a portal host: ${open} answered 200, not 404.`) && noKey(r), r.last.slice(0, 220));
    }
    stub.app.on.open = null;
    stub.app.on.portal = false;
    r = await provePortal('prove --host <portal host>: the app answers the host as the staff app (it does not know the row)', false);
    check('NO-GO naming GET / and the 404 paths that were not 404; NO request carried the session key', /does not answer as a portal host: GET \/ answered \d+, not 302 to \/portal\/; .*\/api\/version answered 200, not 404/.test(r.last) && noKey(r), r.last.slice(0, 260));
    stub.app.on.portal = true;

    r = await provePortal('prove --host <portal host>', true);
    const asked11 = pathsThrough(r.reqs);
    check('GO for a portal host, and what is left by hand', r.last === `GO — every proof passed through the portal host ${PORTAL}. Next: Fred: open https://${PORTAL}/portal/login.html by hand — the brand's logo, then request a code (runbook, "A portal host")`, r.last);
    check('before the key: the keyless question, then /, the login page and the six must-be-404 paths — the last one raw', (() => {
      const firstKey = r.reqs.findIndex((q) => q.headers['x-readonly-api-key']);
      const pre = r.reqs.slice(0, firstKey).filter((q) => q.headers.host === `127.0.0.1:${port}` && !q.url.startsWith('/client/v4')).map((q) => q.url);
      return firstKey > 0 && pre[0] === '/api/readonly/front-door' && ['/', '/portal/login.html', '/login', '/index.html', '/scripts.js', '/api/version', '/api/portal-access-admin/x', '/api/portal/..%2f..%2findex.html'].every((p) => pre.includes(p));
    })(), asked11.join(' '));
    check('the key went only to the diagnostic path as written (with or without a query); the four other forms were not sent', keyed(r.reqs).length > 0 && keyed(r.reqs).every((q) => /^\/api\/readonly\/front-door(\?.*)?$/.test(q.url)) && (r.out.match(/→ {2}not sent: on a portal host the session key goes only to \/api\/readonly\/front-door as written/g) || []).length === 4, [...new Set(keyed(r.reqs).map((q) => q.url))].join(' '));
    check('the portal proofs passed: host_kind portal, both uploads whole, the portal\'s script twice and byte-for-byte, the branding route as the brand\'s', /✓ the host is a portal host/.test(r.out) && (r.out.match(/✓ upload /g) || []).length === 2 && /✓ \/portal\/portal\.js twice: cf-cache-status ABSENT, ABSENT/.test(r.out) && /✓ \/portal\/portal\.js through the Worker is byte-for-byte the direct answer/.test(r.out) && /✓ \/api\/portal\/branding carries Cache-Control "no-store": the app took the request for the portal of brand 7/.test(r.out) && /✓ GET \/p: 302 to the public host brand-site\.test, passed on unfollowed/.test(r.out));
    check('/scripts.js was asked once (a 404), never for its bytes; what does not apply is named', asked11.filter((u) => u === '/scripts.js').length === 1 && /NOT applicable on a portal host: \/scripts\.js/.test(r.out) && /NOT applicable on a portal host: GET \/p against the direct answer/.test(r.out));
    check('the session key was sent, and is nowhere in the output', r.reqs.some((q) => q.headers['x-readonly-api-key'] === SESSION_KEY) && !r.out.includes(SESSION_KEY));
    stub.app.on.cache = 'HIT';
    r = await provePortal('prove --host <portal host>: Cloudflare\'s cache answers the portal\'s files', false);
    check('NO-GO naming the cache proof and the Cache Rule', /proof\(s\) failed through portal\.brand-site\.test: cache\./.test(r.last) && /✗ cache: \/portal\/portal\.js twice: cf-cache-status HIT, HIT .*Cache Rule/.test(r.out), r.last);
    stub.app.on.cache = null;
    stub.app.on.brand = null;
    r = await provePortal('prove --host <portal host>: the app answers the branding route as the FIRM\'s (it does not see the brand)', false);
    check('NO-GO naming the branding proof', /1 proof\(s\) failed through portal\.brand-site\.test: branding\./.test(r.last), r.last);
    stub.app.on.brand = 7;
    stub.app.on.kind = 'app';
    r = await provePortal('prove --host <portal host>: the app does not call the host a portal host', false);
    check('NO-GO naming host_kind', /failed through portal\.brand-site\.test: host_kind\./.test(r.last), r.last);

    // the firm's own portal, under the platform domain, attached as a Custom Domain
    r = await stage('host --portal --apply with no brand: the firm\'s own portal', ['host', '--portal', '--apply', '--allow-unlanded', '--host', FIRM_PORTAL], true);
    por = await rowsOf(FIRM_PORTAL);
    check('one row: portal, active, no brand, not primary', por.length === 1 && por[0].role === 'portal' && por[0].brand_id === null && Number(por[0].is_primary) === 0 && /is a portal host of the firm \(no brand\)/.test(r.last), r.last.slice(0, 160));
    stub.domains.push({ id: '9'.repeat(32), hostname: FIRM_PORTAL, service: 'yc-front-door', zone_id: stub.zoneId, zone_name: stub.zoneName });
    r = await stage('check --host <the firm\'s portal host>: a Custom Domain of yc-front-door', ['check', '--host', FIRM_PORTAL], true);
    check('routed by the Custom Domain; next is prove', /is a portal host and the whole hostname goes to the Worker\. Next: node scripts\/frontDoor\.js prove --host portal\.example-platform\.test$/.test(r.last), r.last);
    stub.app.on = { key: SESSION_KEY, host: FIRM_PORTAL, kind: 'portal', portal: true, brand: null, mode: 'accept', throughHost: `127.0.0.1:${port}`, cache: null, publicHost: null };
    r = await provePortal('prove --host <the firm\'s portal host>', true, FIRM_PORTAL);
    check('GO; the branding route is the firm\'s; /p has no public host to go to (untested)', /every proof passed through the portal host portal\.example-platform\.test/.test(r.last) && /✓ \/api\/portal\/branding carries Cache-Control "public, max-age=300": the app took the request for the firm's portal/.test(r.out) && /· GET \/p: 404 — there is no public host to send it to; untested/.test(r.out) && /✓ the Custom Domain portal\.example-platform\.test → yc-front-door \(the whole hostname\)/.test(r.out), r.last);
    stub.domains.pop();
    stub.app.on = null;

    // ── 12. an APP host: asked without the key before anything carries it ─────
    say('\n── 12. prove on an app host: the whole hostname by Cloudflare\'s lists, then the keyless question, then the key');
    const proveApp = (title, expectOk) => stage(title, ['prove', '--host', HOST], expectOk, cfg, proveEnv);
    stub.app.on = { key: SESSION_KEY, host: HOST, kind: 'app', mode: 'accept', throughHost: `127.0.0.1:${port}`, cache: null };
    for (const [keyless, what, re] of [[404, 'a 404', /answered 404 without a key, not the app's 401 \(the diagnostic route is not live\)/], [200, 'a 200 (somebody\'s site)', /answered 200 without a key, not the app's 401 — /], ['bare401', 'a bare 401 (the DNS record names another server)', /answered 401 without a key but with no cf-ray header/], ['nocf', 'the app\'s own answer, not through Cloudflare', /with no cf-ray header — the answer did not come through Cloudflare/]]) {
      stub.app.on.keyless = keyless;
      r = await proveApp(`prove --host <app host>: without a key the host answers ${what}`, false);
      check('refused; NO request carried the session key, to the host or to the app\'s own URL', re.test(r.last) && /No request carrying the session key was sent\.$/.test(r.last) && keyed(r.reqs).length === 0, `${keyed(r.reqs).length} keyed request(s); ${r.last.slice(0, 160)}`);
      check('and nothing but the keyless question was asked of the host', r.reqs.filter((q) => !q.url.startsWith('/client/v4')).every((q) => q.url === '/api/readonly/front-door' && q.method === 'GET'), [...new Set(r.reqs.map((q) => q.url))].join(' '));
    }
    stub.app.on.keyless = null;
    // a PARTIALLY routed app host: path routes only — every other path is whatever the DNS record names
    const hostAsked = (x) => x.reqs.filter((q) => !q.url.startsWith('/client/v4'));
    const appWhole = stub.routes.splice(0);
    const appRoute = (path, script) => ({ id: (++rid).toString(16).padStart(32, '0'), pattern: HOST + path, script });
    stub.routes.push(appRoute('/api/readonly/front-door*', 'yc-front-door'), appRoute('/api/*', 'yc-front-door'));
    r = await stage('check --host <app host>: only path routes go to the Worker', ['check', '--host', HOST], true);
    check('not "routed": a ! naming the routes, and never prove', /! routes sending only part of firm\.example-platform\.test to the Worker\s+firm\.example-platform\.test\/api\/readonly\/front-door\*; firm\.example-platform\.test\/api\/\* — /.test(r.out) && /is an app host; only some of its paths are routed to the Worker/.test(r.last) && !/prove --host/.test(r.last), r.last);
    r = await proveApp('prove --host <app host>: only path routes go to the Worker', false);
    check('refused: the whole hostname is not shown to go to the Worker; NO request carried the session key anywhere, and the host was asked NOTHING — not the keyless question, none of the path forms', /the whole hostname firm\.example-platform\.test is not shown to go to yc-front-door: .*\(only firm\.example-platform\.test\/api\/readonly\/front-door\*, firm\.example-platform\.test\/api\/\*\)/.test(r.last) && /No request carrying the session key was sent\.$/.test(r.last) && keyed(r.reqs).length === 0 && hostAsked(r).length === 0, `${keyed(r.reqs).length} keyed, ${hostAsked(r).length} to the host; ${r.last.slice(0, 200)}`);
    stub.routes.splice(0);
    stub.routes.push(...appWhole);
    // the whole hostname is ours, and one path of it is another Worker's
    stub.routes.push(appRoute('/assets/*', 'older-worker'));
    r = await proveApp('prove --host <app host>: <host>/* is ours, and /assets/* names another Worker', false);
    check('refused naming the route; NO request carried the session key, and the host was asked nothing', r.last.includes(`might take requests for ${HOST}: ${HOST}/assets/* → older-worker — `) && keyed(r.reqs).length === 0 && hostAsked(r).length === 0, r.last.slice(0, 220));
    stub.routes.pop();
    stub.zoneState.status = 'pending';
    r = await proveApp('prove --host <app host>: the platform zone is pending at Cloudflare', false);
    check('refused: the routes were not read; NO request carried the session key, and the host was asked nothing', /the Worker routes of firm\.example-platform\.test could not be read \(zone example-platform\.test is "pending" at Cloudflare, not active/.test(r.last) && keyed(r.reqs).length === 0 && hostAsked(r).length === 0, r.last.slice(0, 220));
    stub.zoneState.status = 'active';
    r = await proveApp('prove --host <app host>', true);
    check('GO; the whole hostname was shown and the keyless question asked first, and the app proofs passed', /every proof passed through firm\.example-platform\.test/.test(r.last) && /✓ firm\.example-platform\.test\/\* → yc-front-door \(the whole hostname\), and without a key \/api\/readonly\/front-door answers 401 \(the app's key gate, through Cloudflare\) over IPv4( and IPv6)?: the session key may go there, over IPv4( and IPv6)? only/.test(r.out) && /✓ the host is an app host/.test(r.out), r.last);
    check('Cloudflare\'s route list and Custom Domain list were read before the first request to the host; that request carried no key; later ones did', (() => {
      const first = r.reqs.findIndex((q) => !q.url.startsWith('/client/v4'));
      const pre = r.reqs.slice(0, first);
      const mine = hostAsked(r);
      return first > 0 && pre.some((q) => /\/workers\/routes$/.test(q.url)) && pre.some((q) => /\/workers\/domains\?/.test(q.url)) && mine.length > 3 && mine[0].url === '/api/readonly/front-door' && keyed([mine[0]]).length === 0 && keyed(mine).length > 0;
    })(), r.reqs.slice(0, 8).map((q) => q.url.replace(/\?.*/, '')).join(' '));
    check('the session key is nowhere in the output', !r.out.includes(SESSION_KEY) && !/refused to send the session key/.test(r.out));
    stub.app.on = null;

    // ── 13. a client's own hostname (Cloudflare for SaaS) ─────────────────────
    say('\n── 13. a client\'s own hostname: the platform zone, the custom hostname, the row, the keyless proofs');
    const mark13 = stub.requests.length;
    const saasCfg = path.join(tmp, 'front-door-saas.env');
    fs.writeFileSync(saasCfg, `CLOUDFLARE_ACCOUNT_ID=${ACCOUNT}\nFRONT_DOOR_OTHER_ACCOUNT_ID=${OTHER}\nWRANGLER_VERSION=${version}\nFRONT_DOOR_APP_ZONE=${ZONE}\nFRONT_DOOR_PLATFORM_ZONE=${PZ}\n`);
    const saas = ['--config', saasCfg];
    const envApi = { ...env, FRONT_DOOR_CF_API_TOKEN: API_TOKEN };
    const st13 = (title, args, expectOk, runEnv = envApi) => stage(title, args, expectOk, saas, runEnv);
    const chReqs = (reqs) => reqs.filter((q) => /\/custom_hostnames/.test(q.url));
    const clientRow = async () => (await conn.query('SELECT id, hostname, role, is_primary, redirect_to_primary, brand_id, status, cf_custom_hostname_id AS cf FROM hosts WHERE hostname = ?', [CLIENT]).catch(() => [[]]))[0];

    r = await stage('platform: the config names no platform zone', ['platform'], false, cfg, envApi);
    check('NO-GO naming the config key; nothing was sent', /FRONT_DOOR_PLATFORM_ZONE is not in /.test(r.last) && r.reqs.length === 0);
    r = await st13('platform: no API token in the environment', ['platform'], false, env);
    check('NO-GO naming BOTH variable names; no custom-hostname request', /FRONT_DOOR_CF_API_TOKEN/.test(r.last) && /CF_FULL_ACCESS_TOKEN/.test(r.last) && chReqs(r.reqs).length === 0, r.last.slice(0, 200));
    r = await st13('platform: the platform zone is not in the account yet', ['platform'], false);
    check('a ✗: not a zone of the configured account; NO-GO; no custom-hostname request', /✗ platform zone\s+client-hosts\.test is NOT a zone of the configured account/.test(r.out) && /marked ✗/.test(r.last) && chReqs(r.reqs).length === 0, r.last);

    const pz = stub.addSaasZone(PZ, { token: API_TOKEN });
    const pzRoute = (pattern, script) => ({ id: (++rid).toString(16).padStart(32, '0'), pattern, script });
    pz.status = 'pending';
    r = await st13('platform: the platform zone is pending at Cloudflare', ['platform'], false);
    check('a ✗ naming the status; NO-GO; nothing else was read of the zone', /✗ platform zone\s+client-hosts\.test is "pending" at Cloudflare, not active/.test(r.out) && /marked ✗/.test(r.last) && chReqs(r.reqs).length === 0 && !r.reqs.some((q) => q.url.includes(`/zones/${pz.id}/`)), r.last);
    pz.status = 'active';
    r = await st13('platform: no route on the platform zone', ['platform'], false);
    check('a ✗: no route */* names the Worker; NO-GO', /✗ route \*\/\* of the platform zone\s+no route \*\/\* names yc-front-door/.test(r.out) && /marked ✗/.test(r.last));
    pz.routes.push(pzRoute('*/*', 'older-worker'));
    r = await st13('platform: */* names ANOTHER Worker', ['platform'], false);
    check('two ✗: no */* of ours, and the route that is not ours; NO-GO', /✗ route \*\/\* of the platform zone/.test(r.out) && /✗ other routes of the platform zone\s+\*\/\* → older-worker/.test(r.out) && /marked ✗/.test(r.last));
    pz.routes[0].script = 'yc-front-door';
    pz.routes.push(pzRoute(`*.${PZ}/*`, null));
    r = await st13('platform: */* is ours, and a more specific route names no Worker', ['platform'], false);
    check('a ✗ naming it (a more specific route overrides */*); NO-GO', /✓ route \*\/\* of the platform zone/.test(r.out) && /✗ other routes of the platform zone\s+\*\.client-hosts\.test\/\* → \(no Worker\)/.test(r.out) && /marked ✗/.test(r.last));
    pz.routes.pop();
    pz.saas.fallback.status = 'pending_deployment';
    r = await st13('platform: the fallback origin is not active', ['platform'], false);
    check('a ✗ naming its status; NO-GO', /✗ fallback origin\s+fallback\.client-hosts\.test is "pending_deployment", not active/.test(r.out) && /marked ✗/.test(r.last));
    pz.saas.fallback.status = 'active';
    pz.saas.auth = 403;
    r = await st13('platform: Cloudflare refuses the API token', ['platform'], false);
    check('says "the API token", names where it comes from, and prints no part of it', /Cloudflare refused the API token/.test(r.out) && /FRONT_DOOR_CF_API_TOKEN, else CF_FULL_ACCESS_TOKEN/.test(r.out) && !r.out.includes(API_TOKEN) && !r.out.includes('QQQQ') && /marked ✗/.test(r.last));
    pz.saas.auth = null;

    r = await st13('platform: in order — and the hosts table has not been migrated', ['platform'], true);
    check('GO; the quota is read; next is the migration', /✓ hostname quota\s+0 used of 100 included; the API refuses a new one at 50000/.test(r.out) && r.last.endsWith('Next: node scripts/hostsS5bCustomHostname.js (a read-only CHECK), then with --apply'), r.last);
    check('platform sent no changing request, and every custom-hostname read carried the API token — never wrangler\'s', mutating(r.reqs).length === 0 && chReqs(r.reqs).length >= 3 && chReqs(r.reqs).every((q) => q.headers.authorization === 'Bearer ' + API_TOKEN));
    for (const [what, args] of [['add', ['hostname', 'add', '--host', CLIENT, '--brand', '7', '--apply', '--allow-unlanded']], ['status', ['hostname', 'status', '--host', CLIENT]], ['remove', ['hostname', 'remove', '--host', CLIENT, '--apply', '--allow-unlanded']]]) {
      r = await st13(`hostname ${what}: the migration has not run`, args, false);
      check('NO-GO naming the migration; nothing was asked of Cloudflare', /node scripts\/hostsS5bCustomHostname\.js/.test(r.last) && r.reqs.length === 0, r.last.slice(0, 200));
    }
    for (const args of [[], ['--apply']]) {
      say(`\n── the migration ${args[0] || '(CHECK)'}\n   $ node scripts/hostsS5bCustomHostname.js ${args.join(' ')}`);
      const m = await runStage(args, { PATH: process.env.PATH, HOME: process.env.HOME, HOSTS_S5B_TEST_DB_URL: DB_URL }, MIGRATION);
      say(m.out.trim().split('\n').map((l) => '   | ' + l).join('\n'));
      check('GO, exit 0', m.code === 0 && m.last.startsWith('GO — '), m.last);
    }
    // the id column is there; the mark of an adopted host is not: still no hostname stage runs, and each names THAT migration
    r = await st13('platform: in order — and the hosts table has the id column but not the adoption mark', ['platform'], true);
    check('GO; a ! for the missing column; next is the second migration', /! hosts\.cf_adopted_at\s+the column does not exist/.test(r.out) && r.last.endsWith('The hosts table is not: the migration that marks an adopted host has not run. Next: node scripts/hostsS5eAdoptedAt.js (a read-only CHECK), then with --apply'), r.last);
    for (const [what, args] of [['add', ['hostname', 'add', '--host', CLIENT, '--brand', '7', '--apply', '--allow-unlanded']], ['add --adopt', ['hostname', 'add', '--host', CLIENT, '--adopt', '--apply', '--allow-unlanded']], ['status', ['hostname', 'status', '--host', CLIENT]], ['remove', ['hostname', 'remove', '--host', CLIENT, '--apply', '--allow-unlanded']], ['release', ['hostname', 'release', '--host', CLIENT, '--apply', '--allow-unlanded']]]) {
      r = await st13(`hostname ${what}: the adoption-mark migration has not run`, args, false);
      check('NO-GO naming that migration as a command — not the engine\'s "Unknown column"; nothing was asked of Cloudflare', /hosts has no column `cf_adopted_at`/.test(r.last) && /node scripts\/hostsS5eAdoptedAt\.js \(a read-only CHECK\), then node scripts\/hostsS5eAdoptedAt\.js --apply/.test(r.last) && !/Unknown column/.test(r.out) && r.reqs.length === 0, r.last.slice(0, 240));
    }
    for (const args of [[], ['--apply'], []]) {
      say(`\n── the adoption-mark migration ${args[0] || '(CHECK)'}\n   $ node scripts/hostsS5eAdoptedAt.js ${args.join(' ')}`);
      const m = await runStage(args, { PATH: process.env.PATH, HOME: process.env.HOME, HOSTS_S5E_TEST_DB_URL: DB_URL }, MIGRATION_ADOPTED);
      say(m.out.trim().split('\n').map((l) => '   | ' + l).join('\n'));
      check('GO, exit 0', m.code === 0 && m.last.startsWith('GO — '), m.last);
    }
    {
      const [[c]] = await conn.query("SELECT COLUMN_TYPE AS t, IS_NULLABLE AS n, ORDINAL_POSITION AS pos, (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts') AS total, (SELECT COUNT(*) FROM hosts WHERE cf_adopted_at IS NOT NULL) AS marked FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' AND COLUMN_NAME = 'cf_adopted_at'");
      check('hosts.cf_adopted_at exists: datetime, nullable, the last column, NULL on every row', !!c && c.t === 'datetime' && c.n === 'YES' && Number(c.pos) === Number(c.total) && Number(c.marked) === 0, JSON.stringify(c));
      // the first migration, run again on the table as it now stands, still has nothing to do
      const m = await runStage([], { PATH: process.env.PATH, HOME: process.env.HOME, HOSTS_S5B_TEST_DB_URL: DB_URL }, MIGRATION);
      check('the first migration, run again after the second: nothing to do, exit 0', m.code === 0 && /nothing to do\.$/.test(m.last), m.last);
    }
    r = await st13('platform: everything in order, with CF_FULL_ACCESS_TOKEN as the only token variable', ['platform'], true, { ...env, CF_FULL_ACCESS_TOKEN: API_TOKEN });
    check('GO; next is hostname add; the token came from the second variable', /the API token comes from CF_FULL_ACCESS_TOKEN/.test(r.out) && r.last === `GO — the platform zone ${PZ} is ready for client hostnames. 0 of 100 included hostnames are used. Next: node scripts/frontDoor.js hostname add --host <the client's hostname> [--brand <id>]`, r.last);

    // add: the refusals, the plan, the custom hostname, the row
    for (const [title, h, re] of [['an apex', 'client-firm.test', /apex/], ['a name under the platform zone', 'x.' + PZ, /platform zone/], ['a name under the app\'s zone', 'x.' + ZONE, /example-platform\.test/]]) {
      r = await st13(`hostname add --apply for ${title}`, ['hostname', 'add', '--host', h, '--brand', '7', '--apply', '--allow-unlanded'], false);
      check('refused before anything was asked or written', re.test(r.last) && r.reqs.length === 0 && pz.saas.posts.length === 0, r.last.slice(0, 200));
    }
    r = await st13('hostname add (read-only)', ['hostname', 'add', '--host', CLIENT, '--brand', '7'], true);
    check('says what --apply does and the ONE DNS record; nothing sent that changes, nothing written', r.last === `GO — CHECK passed, nothing written. --apply will: create the custom hostname at Cloudflare (a certificate by HTTP validation); insert ${CLIENT} as role 'public', status 'pending', brand 7 (Brand Seven), not primary, no redirect. The client then adds ONE DNS record: ${CLIENT}  CNAME  hosts.${PZ}. Next: node scripts/frontDoor.js hostname add --host ${CLIENT} --brand 7 --apply` && mutating(r.reqs).length === 0 && (await clientRow()).length === 0, r.last);
    r = await st13('hostname add --apply with a token Cloudflare does not know', ['hostname', 'add', '--host', CLIENT, '--brand', '7', '--apply', '--allow-unlanded'], false, { ...env, FRONT_DOOR_CF_API_TOKEN: 'stub-wrong-token-' + 'W'.repeat(30) });
    check('NO-GO that says "the API token" and prints none of it; no POST; no row', /Cloudflare refused the API token/.test(r.out) && !r.out.includes('WWWW') && pz.saas.posts.length === 0 && (await clientRow()).length === 0, r.last.slice(0, 220));
    pz.saas.postRefuse = 1;
    r = await st13('hostname add --apply, and Cloudflare refuses the POST', ['hostname', 'add', '--host', CLIENT, '--brand', '7', '--apply', '--allow-unlanded'], false);
    check('NO-GO: not created, the database not touched', /Cloudflare did not create the custom hostname/.test(r.last) && /the database was not touched/.test(r.last) && pz.saas.hostnames.length === 0 && (await clientRow()).length === 0, r.last.slice(0, 220));
    pz.saas.postLost = 1;
    r = await st13('hostname add --apply, and the POST\'s answer is lost (the hostname was created)', ['hostname', 'add', '--host', CLIENT, '--brand', '7', '--apply', '--allow-unlanded'], true);
    let cr = await clientRow();
    const rec = pz.saas.hostnames[0];
    check('the hostname was looked up again by name and used: ONE custom hostname, ONE pending row carrying its id', pz.saas.hostnames.length === 1 && cr.length === 1 && cr[0].cf === rec.id && /the POST did not answer success .*going on with that one/.test(r.out), JSON.stringify(cr));
    check('the POST body is exactly { hostname, ssl: { method: http, type: dv } }', JSON.stringify(pz.saas.posts[pz.saas.posts.length - 1]) === JSON.stringify({ hostname: CLIENT, ssl: { method: 'http', type: 'dv' } }), JSON.stringify(pz.saas.posts));
    check('the row: public, PENDING, brand 7, not primary, no redirect', cr[0].role === 'public' && cr[0].status === 'pending' && Number(cr[0].brand_id) === 7 && Number(cr[0].is_primary) === 0 && Number(cr[0].redirect_to_primary) === 0);
    check('the output gives the ONE DNS record and explains the two statuses', r.out.includes(`${CLIENT}  CNAME  hosts.${PZ}`) && /"status" — the hostname/.test(r.out) && /"ssl\.status" — the certificate/.test(r.out) && r.last.includes(`Next: node scripts/frontDoor.js hostname status --host ${CLIENT}`));
    const posts = pz.saas.posts.length;
    r = await st13('hostname add --apply again', ['hostname', 'add', '--host', CLIENT, '--brand', '7', '--apply', '--allow-unlanded'], true);
    check('no second POST, still one hostname and one row', pz.saas.posts.length === posts && pz.saas.hostnames.length === 1 && (await clientRow()).length === 1);
    r = await st13('hostname add --apply for the same name under ANOTHER owner (the firm)', ['hostname', 'add', '--host', CLIENT, '--apply', '--allow-unlanded'], false);
    check('refused; the row is as it was', Number((await clientRow())[0].brand_id) === 7 && pz.saas.posts.length === posts, r.last.slice(0, 200));

    // pending: the app does not know the host; check points at status
    r = await st13('check --host <client hostname>: its row is pending', ['check', '--host', CLIENT], true);
    check('GO naming hostname status; the client\'s zone was never looked up, nor path routes or Custom Domains for it', r.last.endsWith(`Next: node scripts/frontDoor.js hostname status --host ${CLIENT}`) && !r.reqs.some((q) => /name=client-firm\.test/.test(q.url) || /workers\/domains\?hostname=/.test(q.url)), r.last);
    r = await st13('prove --host <client hostname>: its row is pending', ['prove', '--host', CLIENT], false, { ...envApi, YC_SESSION_KEY: SESSION_KEY, FRONT_DOOR_STUB_HOST_URL: origin });
    check('NO-GO: nothing proves a host the app does not serve; no keyed request', keyed(r.reqs).length === 0, r.last.slice(0, 200));
    r = await st13('hostname status: just created', ['hostname', 'status', '--host', CLIENT], true);
    check('GO, not ready: both statuses shown, the row stays pending', /status "pending", ssl\.status "initializing"/.test(r.last) && (await clientRow())[0].status === 'pending', r.last);
    stub.walk(rec);
    r = await st13('hostname status --apply while Cloudflare still validates', ['hostname', 'status', '--host', CLIENT, '--apply', '--allow-unlanded'], false);
    check('NO-GO: not ready, nothing written; Cloudflare\'s own errors are shown', /is not ready — Cloudflare reports status "pending", ssl\.status "pending_validation"/.test(r.last) && /! .*stand-in: the hostname does not point at the zone yet/.test(r.out) && (await clientRow())[0].status === 'pending', r.last);
    stub.walk(rec);
    r = await st13('hostname status --apply: the hostname is active, the certificate is not', ['hostname', 'status', '--host', CLIENT, '--apply', '--allow-unlanded'], false);
    check('NO-GO: both must read active; the row stays pending', /status "active", ssl\.status "pending_validation", and both must read active/.test(r.last) && (await clientRow())[0].status === 'pending', r.last);
    stub.walk(rec);
    // both active at Cloudflare is not enough: before the row is turned on the name itself is asked, without a key,
    // and must answer as OUR app does for a host it has no active row for (421 through Cloudflare)
    const envHost = { ...envApi, YC_SESSION_KEY: SESSION_KEY, FRONT_DOOR_STUB_HOST_URL: origin };
    const pendingHost = (bend) => ({ key: SESSION_KEY, host: CLIENT, kind: 'public', mode: 'accept', throughHost: `127.0.0.1:${port}`, cache: null, unknownHost: bend || true });
    const viaHost = (reqs) => reqs.filter((q) => q.headers.host === `127.0.0.1:${port}` && !q.url.startsWith('/client/v4'));
    for (const [title, on, re] of [
      ['the name answers 200 (it is not our app refusing it)', pendingHost({ status: 200 }), /answered 200, not the app's 421/],
      ['the 421 did not come through Cloudflare', pendingHost({ noCf: true }), /with no cf-ray header/],
      ['the 421 has a body that is not the app\'s', pendingHost({ text: 'misdirected' }), /a body that is not the app's/],
      ['the name answers as the key gate does (the app serves it already)', { key: SESSION_KEY, host: CLIENT, kind: 'app', mode: 'accept', throughHost: `127.0.0.1:${port}`, cache: null }, /answered 401, not the app's 421/],
    ]) {
      stub.app.on = on;
      r = await st13(`hostname status --apply: both active, but ${title}`, ['hostname', 'status', '--host', CLIENT, '--apply', '--allow-unlanded'], false, envHost);
      check('NO-GO: the row stays pending, nothing written, no request carried a key', re.test(r.last) && /The row stays pending and nothing was written\.$/.test(r.last) && (await clientRow())[0].status === 'pending' && keyed(r.reqs).length === 0 && viaHost(r.reqs).length >= 1, r.last.slice(0, 260));
    }
    stub.app.on = pendingHost();
    pz.routes[0].script = 'older-worker';
    r = await st13('hostname status --apply: both active, but the platform zone\'s */* names ANOTHER Worker', ['hostname', 'status', '--host', CLIENT, '--apply', '--allow-unlanded'], false, envHost);
    check('NO-GO naming platform; the name was asked nothing; the row stays pending', /the platform zone is not in order/.test(r.last) && viaHost(r.reqs).length === 0 && (await clientRow())[0].status === 'pending', r.last.slice(0, 260));
    pz.routes[0].script = 'yc-front-door';
    await conn.query("UPDATE app_settings SET `value` = 'off' WHERE `key` = 'front_door_mode'");
    r = await st13('hostname status --apply: both active, but the app runs front-door mode off', ['hostname', 'status', '--host', CLIENT, '--apply', '--allow-unlanded'], false, envHost);
    check('NO-GO: mode off would serve the staff app to the name; nothing asked of it; the row stays pending', /front-door mode/.test(r.last) && viaHost(r.reqs).length === 0 && (await clientRow())[0].status === 'pending', r.last.slice(0, 260));
    r = await st13('hostname add (read-only) for another name in mode off', ['hostname', 'add', '--host', 'other.client-firm.test', '--brand', '7'], false);
    check('NO-GO: no hostname is added while the app runs mode off; no POST', /front-door mode/.test(r.last) && pz.saas.posts.length === posts, r.last.slice(0, 260));
    await conn.query("UPDATE app_settings SET `value` = 'accept' WHERE `key` = 'front_door_mode'");
    r = await st13('hostname status (read-only): both active', ['hostname', 'status', '--host', CLIENT], true, envHost);
    check('says what --apply will do; the name was asked without a key; the row is still pending', /CHECK passed, nothing written: Cloudflare reports both statuses active/.test(r.last) && /asked without a key the name reaches our app through our Worker/.test(r.last) && /not primary/.test(r.last) && (await clientRow())[0].status === 'pending' && keyed(r.reqs).length === 0 && viaHost(r.reqs).length >= 1, r.last);
    r = await st13('hostname status --apply: both active', ['hostname', 'status', '--host', CLIENT, '--apply', '--allow-unlanded'], true, envHost);
    check('before the row was turned on: the mode, the platform judgement and the keyless question, and no request carried a key', /✓ the app runs front-door mode accept/.test(r.out) && /answers as the app does for a host it has no active row for/.test(r.out) && keyed(r.reqs).length === 0 && !r.out.includes(SESSION_KEY), r.out.slice(-600));
    stub.app.on = null;
    cr = await clientRow();
    check('the row is active; brand 7 has a primary public host already, so this one is not primary; the 60 s wait is named', cr[0].status === 'active' && Number(cr[0].is_primary) === 0 && cr[0].cf === rec.id && /within 60 s/.test(r.last) && r.last.endsWith(`Next: node scripts/frontDoor.js check --host ${CLIENT}`), r.last);
    check('the brand\'s other public host is still its primary', Number((await pubRows())[0].is_primary) === 1);
    r = await st13('hostname status --apply again', ['hostname', 'status', '--host', CLIENT, '--apply', '--allow-unlanded'], true, envHost);
    check('nothing to write', /nothing to write/.test(r.last));

    // check: judged from the platform zone and the custom hostname record
    r = await st13('check --host <client hostname>: active', ['check', '--host', CLIENT], true);
    check('GO naming prove; judged from the platform zone and the record', /is a client hostname: the platform zone is in order and Cloudflare reports its custom hostname active/.test(r.last) && r.last.endsWith(`Next: node scripts/frontDoor.js prove --host ${CLIENT}`) && /✓ custom hostname book\.client-firm\.test\s+status "active", ssl\.status "active"/.test(r.out), r.last);
    check('the client\'s zone was never looked up (no zone by the name\'s last two labels), nor Custom Domains for the name; no changing request', !r.reqs.some((q) => /name=client-firm\.test/.test(q.url) || /workers\/domains\?hostname=/.test(q.url)) && mutating(r.reqs).length === 0, r.reqs.filter((q) => /zones\?name/.test(q.url)).map((q) => q.url).join(' '));

    // prove: no request of the run carries the session key
    const proveClient = (title, expectOk) => st13(title, ['prove', '--host', CLIENT], expectOk, { ...envApi, YC_SESSION_KEY: SESSION_KEY, FRONT_DOOR_STUB_HOST_URL: origin });
    const through = (reqs) => reqs.filter((q) => q.headers.host === `127.0.0.1:${port}` && !q.url.startsWith('/client/v4'));
    const landing = () => ({ key: SESSION_KEY, host: CLIENT, kind: 'public', landing: true, mode: 'accept', throughHost: `127.0.0.1:${port}`, cache: null, deadUrl: `https://${PUB}/` });
    stub.app.on = landing();
    r = await proveClient('prove --host <client hostname>', true);
    check('GO; NO request carried the session key, and the verdict says so', r.last === `GO — every keyless proof passed through the client hostname ${CLIENT}; no request carried the session key. Next: Fred: open a booking link and a manage link on ${CLIENT} by hand (runbook, "A client's own hostname (Cloudflare for SaaS)")` && keyed(r.reqs).length === 0, `${keyed(r.reqs).length} keyed; ${r.last}`);
    check('asked of the host, all without a key: the diagnostic path, the three dead ends, /api/manage-config twice', (() => { const u = through(r.reqs).map((q) => q.url); return u.filter((x) => x === '/api/readonly/front-door').length >= 1 && ['/index.html', '/scripts.js', '/portal/login.html'].every((x) => u.includes(x)) && u.filter((x) => x === '/api/manage-config').length === 2 && through(r.reqs).every((q) => !q.headers['x-readonly-api-key']); })(), through(r.reqs).map((q) => q.url).join(' '));
    check('names what is NOT proven without a key, and where it is proven', (r.out.match(/NOT proven here/g) || []).length === 2 && /the host the app derived/.test(r.out) && /the client address the app saw/.test(r.out) && /a 20 MB upload/.test(r.out) && /prove --host <an app host>/.test(r.out));
    check('the session key in the environment is nowhere in the output', !r.out.includes(SESSION_KEY));
    for (const [title, bend, re] of [
      ['without a key the diagnostic path answers a 404', (a) => { a.keyless = 404; }, /answered 404 without a key, not the app's 401/],
      ['the answer did not come through Cloudflare', (a) => { a.keyless = 'nocf'; }, /with no cf-ray header/],
      ['/index.html answers 200 (the app takes the host for an app host)', (a) => { a.open = '/index.html'; }, /1 proof\(s\) failed through the client hostname book\.client-firm\.test: dead end \/index\.html\. No request carried the session key\.$/],
      ['a dead end is cacheable', (a) => { a.deadCache = 'public, max-age=60'; }, /3 proof\(s\) failed through the client hostname/],
      ['Cloudflare\'s cache answers /api/manage-config', (a) => { a.cache = 'HIT'; }, /1 proof\(s\) failed through the client hostname book\.client-firm\.test: cache\./],
    ]) {
      stub.app.on = landing();
      bend(stub.app.on);
      r = await proveClient(`prove --host <client hostname>: ${title}`, false);
      check('NO-GO; NO request carried the session key', re.test(r.last) && keyed(r.reqs).length === 0, `${keyed(r.reqs).length} keyed; ${r.last.slice(0, 220)}`);
    }
    stub.app.on = landing();
    pz.routes[0].script = 'older-worker';
    r = await proveClient('prove --host <client hostname>: the platform zone\'s */* names ANOTHER Worker', false);
    check('NO-GO naming platform; the host was asked nothing; no keyed request', /the platform zone is not in order/.test(r.last) && /Nothing was asked of book\.client-firm\.test\.$/.test(r.last) && through(r.reqs).length === 0 && keyed(r.reqs).length === 0, r.last.slice(0, 220));
    r = await st13('check --host <client hostname>: the platform zone\'s */* names ANOTHER Worker', ['check', '--host', CLIENT], false);
    check('NO-GO', /marked ✗|the platform zone is not in order/.test(r.last), r.last.slice(0, 200));
    pz.routes[0].script = 'yc-front-door';

    // the hostname is gone at Cloudflare while the row is active
    for (const [title, bend, undo, re] of [
      ['Cloudflare reports it moved', () => { rec.status = 'moved'; }, () => { rec.status = 'active'; }, /"moved"/],
      ['Cloudflare no longer has it', () => { pz.saas.hostnames.splice(0); }, () => { pz.saas.hostnames.push(rec); }, /(has no custom hostname|has NO custom hostname)/],
    ]) {
      bend();
      r = await st13(`hostname status: the row is active and ${title}`, ['hostname', 'status', '--host', CLIENT], false);
      check('NO-GO naming hostname remove', re.test(r.last) && r.last.includes(`hostname remove --host ${CLIENT} --apply`), r.last.slice(0, 240));
      r = await st13(`check --host <client hostname>: the row is active and ${title}`, ['check', '--host', CLIENT], false);
      check('NO-GO naming hostname remove', r.last.includes(`hostname remove --host ${CLIENT} --apply`) && /✗ custom hostname/.test(r.out), r.last.slice(0, 240));
      r = await proveClient(`prove --host <client hostname>: the row is active and ${title}`, false);
      check('NO-GO naming hostname remove; the host was asked nothing; no keyed request', r.last.includes(`hostname remove --host ${CLIENT} --apply`) && through(r.reqs).length === 0 && keyed(r.reqs).length === 0, r.last.slice(0, 240));
      undo();
    }
    stub.app.on = null;

    // a time limit on every API call
    pz.saas.delayMs = 4000;
    r = await st13('hostname status: Cloudflare does not answer', ['hostname', 'status', '--host', CLIENT], false, { ...envApi, FRONT_DOOR_STUB_HTTP_MS: '500' });
    check('NO-GO: no answer within the limit; nothing written', /no answer/.test(r.last) && /nothing was written/i.test(r.last) && (await clientRow())[0].status === 'active', r.last.slice(0, 220));
    pz.saas.delayMs = 0;

    // remove: the row off first, then the custom hostname
    r = await st13('hostname remove (read-only)', ['hostname', 'remove', '--host', CLIENT], true);
    check('says both steps in order and what happens to links; nothing changed', /--apply will: switch the row off .*; then delete the custom hostname at Cloudflare/.test(r.last) && /Links already minted on https:\/\/book\.client-firm\.test\/ stop working/.test(r.last) && /not the primary of brand 7/.test(r.last) && (await clientRow())[0].status === 'active' && pz.saas.hostnames.length === 1 && mutating(r.reqs).length === 0, r.last);
    pz.saas.auth = 403;
    r = await st13('hostname remove --apply while Cloudflare refuses the API token', ['hostname', 'remove', '--host', CLIENT, '--apply', '--allow-unlanded'], false);
    cr = await clientRow();
    check('NO-GO: the row IS off all the same — Cloudflare down does not keep a host on — and the DELETE is named as still to do', cr[0].status === 'off' && pz.saas.hostnames.length === 1 && pz.saas.deletes.length === 0 && /^NO-GO — the row of book\.client-firm\.test IS off: the app refuses the host\. The custom hostname was NOT deleted — the DELETE at Cloudflare is still to do: /.test(r.last) && /--apply again\.$/.test(r.last), r.last.slice(0, 300));
    pz.saas.auth = null;
    pz.saas.deleteKeeps = 1;
    r = await st13('hostname remove --apply, and Cloudflare keeps the hostname', ['hostname', 'remove', '--host', CLIENT, '--apply', '--allow-unlanded'], false);
    cr = await clientRow();
    check('NO-GO: the row is OFF (the app refuses the host), the hostname is still there, run it again', cr[0].status === 'off' && pz.saas.hostnames.length === 1 && /the custom hostname is still at Cloudflare/.test(r.last) && /again\.$/.test(r.last), r.last.slice(0, 240));
    r = await st13('hostname remove --apply again', ['hostname', 'remove', '--host', CLIENT, '--apply', '--allow-unlanded'], true);
    cr = await clientRow();
    check('the custom hostname is deleted by its id; the row is off and keeps its id', pz.saas.hostnames.length === 0 && pz.saas.deletes.length === 2 && pz.saas.deletes.every((d) => d === rec.id) && cr[0].status === 'off' && cr[0].cf === rec.id, JSON.stringify(cr));
    r = await st13('hostname remove --apply a third time', ['hostname', 'remove', '--host', CLIENT, '--apply', '--allow-unlanded'], true);
    check('nothing to do: no DELETE, the row as it was', pz.saas.deletes.length === 2 && /removed already/.test(r.last), r.last);
    r = await st13('hostname remove for a host that is not a client hostname (the brand\'s public host)', ['hostname', 'remove', '--host', PUB, '--apply', '--allow-unlanded'], false);
    check('refused; that row is as it was', (await pubRows())[0].status === 'active' && pz.saas.deletes.length === 2, r.last.slice(0, 200));
    r = await st13('platform: at the end', ['platform'], true);
    check('GO; the removed row is listed as off', /book\.client-firm\.test \[off\]/.test(r.out));

    const all13 = stub.requests.slice(mark13);
    check('step 13: NO request carried the session key', keyed(all13).length === 0, `${keyed(all13).length}`);
    check('step 13: the API token went only to custom-hostname paths, in the Authorization header', all13.filter((q) => JSON.stringify(q.headers).includes(API_TOKEN) || q.url.includes(API_TOKEN) || q.body.includes(API_TOKEN)).every((q) => /^\/client\/v4\/zones\/[0-9a-f]{32}\/custom_hostnames/.test(q.url) && q.headers.authorization === 'Bearer ' + API_TOKEN && !q.url.includes(API_TOKEN) && !q.body.includes(API_TOKEN)));
    check('step 13: wrangler\'s login token never went to a custom-hostname path', chReqs(all13).every((q) => !JSON.stringify(q.headers).includes(TOKEN)));
    check('step 13: the changing requests were only POST …/custom_hostnames and DELETE …/custom_hostnames/<id>, on the platform zone', mutating(all13).every((q) => (q.method === 'POST' && q.url === `/client/v4/zones/${pz.id}/custom_hostnames`) || (q.method === 'DELETE' && q.url === `/client/v4/zones/${pz.id}/custom_hostnames/${rec.id}`)), [...new Set(mutating(all13).map((q) => q.method + ' ' + q.url))].join(' ; '));

    // ── 14. the firm's own public hosts (the crossover): the whole hostname, the landing boundary, a redirecting www ──
    say('\n── 14. a FIRM\'s whole public host: check, then prove — the whole hostname, the keyless question, the landing boundary, and only then the key');
    const mark14 = stub.requests.length;
    const port2 = await stub.listenAlso();
    const THROUGH = `127.0.0.1:${port}`;
    const APP_THROUGH = `127.0.0.1:${port2}`;
    await conn.query("INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, brand_id, status) VALUES (?, 'public', 1, 0, NULL, 'active'), (?, 'public', 0, 1, NULL, 'active')", [FIRM_PUB, FIRM_WWW]);
    const fz = stub.addZone(FIRM_PUB);
    const fRoute = (host, p, script) => ({ id: (++rid).toString(16).padStart(32, '0'), pattern: host + p, script });
    const env14 = { ...env, YC_SESSION_KEY: SESSION_KEY, FRONT_DOOR_STUB_HOST_URL: origin, FRONT_DOOR_STUB_APP_HOST_URL: `http://${APP_THROUGH}` };
    const st14 = (title, args, expectOk) => stage(title, args, expectOk, cfg, env14);
    const asked14 = (x, hostHeader) => x.reqs.filter((q) => !q.url.startsWith('/client/v4') && q.headers.host === hostHeader);
    const DIAG_PATH = '/api/readonly/front-door';

    r = await st14('check --host <firm public host>: nothing routed', ['check', '--host', FIRM_PUB], true);
    check('next is the runbook section "The firm\'s own hosts", not prove, and not the brand section\'s path routes', /is a public host of the firm; the whole hostname does not go to the Worker yet .*Next: Fred: runbook, "The firm's own hosts \(4lsg\.com, www\)"/.test(r.last) && !/prove --host|someone else's site|expected routes/.test(r.last), r.last);
    check('the undo is a line of its own: in a rehearsal gcloud is not asked, and the line says so with a !', /! Cloud Run domain mapping of firm-site\.test \(the undo\)\s+not read: a rehearsal asks gcloud nothing/.test(r.out));
    fz.routes.push(...['/b/*', '/api/book/*', '/api/readonly/front-door*'].map((p) => fRoute(FIRM_PUB, p, 'yc-front-door')));
    r = await st14('check --host <firm public host>: only path routes go to the Worker', ['check', '--host', FIRM_PUB], true);
    check('not "routed": a ! naming them, and never prove', /! routes sending only part of firm-site\.test to the Worker\s+firm-site\.test\/b\/\*; /.test(r.out) && /the whole hostname does not go to the Worker yet/.test(r.last) && !/prove --host/.test(r.last), r.last);
    fz.routes.splice(0);
    fz.routes.push(fRoute(FIRM_PUB, '/*', 'yc-front-door'), fRoute(FIRM_WWW, '/*', 'yc-front-door'));
    r = await st14('check --host <firm public host>: <host>/* names the Worker', ['check', '--host', FIRM_PUB], true);
    check('GO to prove — and no ✗ calling <host>/* "more of the host than expected" (what a brand\'s host would get)', r.last.endsWith(`is a public host of the firm and the whole hostname goes to the Worker. Next: node scripts/frontDoor.js prove --host ${FIRM_PUB}`) && !/route sending more of|expected routes of/.test(r.out), r.last);
    stub.domains.push({ id: 'd14', hostname: FIRM_PUB, service: 'yc-front-door', zone_id: fz.id, zone_name: FIRM_PUB });
    r = await st14('check --host <firm public host>: the host is a Custom Domain of the Worker', ['check', '--host', FIRM_PUB], false);
    check('a ✗: a Custom Domain replaces the DNS record that is the undo', /✗ Custom Domain firm-site\.test\s+firm-site\.test → yc-front-door — a Custom Domain replaces the hostname's DNS record/.test(r.out) && /marked ✗/.test(r.last), r.last);
    r = await st14('prove --host <firm public host>: the host is a Custom Domain of the Worker', ['prove', '--host', FIRM_PUB], false);
    check('refused before anything was asked of the host; no key sent', /is a Custom Domain of yc-front-door — a Custom Domain replaces/.test(r.last) && keyed(r.reqs).length === 0 && asked14(r, THROUGH).length === 0, r.last.slice(0, 200));
    stub.domains.pop();

    const firmOn = (over = {}) => ({ key: SESSION_KEY, host: FIRM_PUB, kind: 'public', mode: 'accept', throughHost: THROUGH, appThroughHost: APP_THROUGH, firm: true, deadUrl: 'https://firm-main.test/', cache: null, ...over });
    stub.app.on = firmOn({ keyless: 'bare401' });
    r = await st14('prove --host <firm public host>: without a key the host answers a bare 401', ['prove', '--host', FIRM_PUB], false);
    check('refused; NO request carried the session key, and nothing but the keyless question was asked of the host', /answered 401 without a key but with no cf-ray header/.test(r.last) && keyed(r.reqs).length === 0 && asked14(r, THROUGH).every((q) => q.url === DIAG_PATH && q.method === 'GET'), r.last.slice(0, 200));
    for (const [over, what, re] of [
      [{ open: '/index.html' }, 'the staff shell answers /index.html', /does not answer as a public host of the firm: \/index\.html answered 200 .*a file or a route of the staff app/],
      [{ deadCache: 'public, max-age=60' }, 'a dead end without no-store', /\/ answered 302 to https:\/\/firm-main\.test\/ with Cache-Control "public, max-age=60", not a landing host's dead end/],
      [{ cache: 'HIT' }, 'Cloudflare\'s cache serves the allowlisted files', /\/api\/manage-config twice: cf-cache-status HIT, HIT — Cloudflare's cache is in the path/],
      [{ poison: true }, '/theme.css is not the app\'s own bytes', /\/theme\.css through the host is not byte-for-byte the app's own/],
    ]) {
      stub.app.on = firmOn(over);
      r = await st14(`prove --host <firm public host>: ${what}`, ['prove', '--host', FIRM_PUB], false);
      check('the landing boundary fails BEFORE any request carries the session key', re.test(r.last) && /No request carrying the session key was sent\.$/.test(r.last) && keyed(r.reqs).length === 0, `${keyed(r.reqs).length} keyed; ${r.last.slice(0, 220)}`);
    }
    stub.app.on = firmOn();
    r = await st14('prove --host <firm public host>', ['prove', '--host', FIRM_PUB], true);
    check('GO naming what is left by hand', r.last === `GO — every proof passed through the firm's public host ${FIRM_PUB}. Next: Fred: open a booking link, a form and a manage link on ${FIRM_PUB} by hand (runbook, "The firm's own hosts (4lsg.com, www)")`, r.last);
    check('the order: Cloudflare\'s lists, the keyless question, every path of the landing boundary without a key — and only then the first request with the key', (() => {
      const mine = asked14(r, THROUGH);
      const first = mine.findIndex((q) => keyed([q]).length);
      const pre = mine.slice(0, first);
      const firstHost = r.reqs.findIndex((q) => !q.url.startsWith('/client/v4'));
      return first > 0 && keyed(pre).length === 0 && pre[0].url === DIAG_PATH
        && ['/', '/login', '/index.html', '/scripts.js', '/api/version', '/api/manage-config', '/theme.css'].every((p) => pre.some((q) => q.url === p && q.method === 'GET'))
        && pre.filter((q) => q.url === '/theme.css').length === 2 && pre.filter((q) => q.url === '/api/manage-config').length === 2
        && r.reqs.slice(0, firstHost).some((q) => /\/workers\/routes$/.test(q.url)) && r.reqs.slice(0, firstHost).some((q) => /\/workers\/domains\?/.test(q.url));
    })());
    check('the session key went to the diagnostic path only — through the host and on the app\'s own — and never to the routed app host', keyed(r.reqs).length > 3 && keyed(r.reqs).every((q) => q.url.replace(/\?.*/, '') === DIAG_PATH) && keyed(asked14(r, APP_THROUGH)).length === 0);
    check('the cross-host cache proof was made: /scripts.js on the public host, then on the routed app host, then on the app\'s own', /✓ cross-host: firm-site\.test\/scripts\.js answered 302 \(its own answer\), and the app host firm\.example-platform\.test asked next got the 200/.test(r.out) && asked14(r, APP_THROUGH).length === 1 && asked14(r, APP_THROUGH)[0].url === '/scripts.js');
    check('the proofs say whose host it is, and the output holds no key', /✓ the host is a public host, and its row carries no brand: the firm's own/.test(r.out) && !r.out.includes(SESSION_KEY) && !/refused to send the session key/.test(r.out));
    stub.app.on = firmOn({ crossPoison: true });
    r = await st14('prove --host <firm public host>: the app host is handed the public host\'s dead end for /scripts.js', ['prove', '--host', FIRM_PUB], false);
    check('NO-GO: the cross-host cache proof failed, by name', /1 proof\(s\) failed through firm-site\.test: cross-host cache\./.test(r.last) && /✗ cross-host cache: after firm-site\.test\/scripts\.js answered 302, the app host firm\.example-platform\.test answered 302 /.test(r.out), r.last);
    stub.app.on = firmOn();
    r = await stage('prove --host <firm public host>: no routed app host is named to the rehearsal', ['prove', '--host', FIRM_PUB], true, cfg, { ...env14, FRONT_DOOR_STUB_APP_HOST_URL: '' });
    check('GO, and the verdict says the cross-host cache proof was NOT made', /EXCEPT the cross-host cache proof, which was not made/.test(r.last) && /! NOT proven: that the public host's answer for \/scripts\.js never reaches an app host/.test(r.out), r.last);

    // www: its row redirects every GET to the primary — the keyless question and every keyed request are a POST
    stub.app.on = firmOn({ host: FIRM_WWW, canonical: FIRM_PUB });
    r = await st14('check --host <the firm\'s www>', ['check', '--host', FIRM_WWW], true);
    check('GO to prove: www is judged as a whole hostname too', r.last.endsWith(`Next: node scripts/frontDoor.js prove --host ${FIRM_WWW}`), r.last);
    r = await st14('prove --host <the firm\'s www> (redirect_to_primary = 1)', ['prove', '--host', FIRM_WWW], true);
    check('GO', r.last.startsWith(`GO — every proof passed through the firm's public host ${FIRM_WWW}.`), r.last);
    check('through the host the diagnostic path was only ever asked by POST — the keyless question first — and every other path by GET', (() => {
      const mine = asked14(r, THROUGH);
      const diag = mine.filter((q) => q.url.replace(/\?.*/, '') === DIAG_PATH);
      return diag.length > 3 && diag.every((q) => q.method === 'POST') && keyed([diag[0]]).length === 0 && mine.filter((q) => q.url.replace(/\?.*/, '') !== DIAG_PATH).every((q) => q.method === 'GET') && keyed(mine).every((q) => q.method === 'POST');
    })());
    check('every GET was shown to be the redirect to the same path on the primary', /✓ every GET is a 302 to the same path on the primary firm-site\.test, no-store, passed on unfollowed/.test(r.out) && /Its row REDIRECTS to the primary firm-site\.test/.test(r.out));
    stub.app.on = firmOn({ host: FIRM_WWW });          // the app does NOT redirect: it serves www in place
    r = await st14('prove --host <the firm\'s www>: the app serves www in place instead of redirecting', ['prove', '--host', FIRM_WWW], false);
    check('refused before the key: not the redirect to the primary', /does not answer as a public host that redirects to its primary firm-site\.test: \/ answered 302 to https:\/\/firm-main\.test\/ .*not a 302 to https:\/\/firm-site\.test\//.test(r.last) && keyed(r.reqs).length === 0, r.last.slice(0, 240));
    r = await st14('zone: not rehearsed', ['zone', '--export', path.join(tmp, 'no-such-export.json')], false);
    check('refused under FRONT_DOOR_STUB=1, nothing asked', /zone is not rehearsed against the stand-in API/.test(r.last) && r.reqs.length === 0, r.last);
    stub.app.on = null;
    const all14 = stub.requests.slice(mark14);
    check('step 14: nothing was changed anywhere — every API request was a GET', mutating(all14).length === 0);
    check('step 14: the session key went only to the diagnostic path', keyed(all14).every((q) => q.url.replace(/\?.*/, '') === DIAG_PATH));

    // ── 15. the firm as the first tenant: adopt → status → the DNS change → status → the DNS back → release ──
    say('\n── 15. ADOPTION: the firm\'s own www and apex, served already, attached as they stand — then released');
    const mark15 = stub.requests.length;
    const CF_NS = ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'];
    const env15 = {
      ...envApi, YC_SESSION_KEY: SESSION_KEY, FRONT_DOOR_STUB_HOST_URL: origin,
      // the stand-ins for gcloud's domain mappings and for the public resolver: a rehearsal asks neither
      FRONT_DOOR_STUB_DOMAIN_MAPPINGS: `${FIRM_PUB},${FIRM_WWW}`, FRONT_DOOR_STUB_DNS: JSON.stringify({ [`NS ${FIRM_PUB}`]: CF_NS }),
    };
    const st15 = (title, args, expectOk, runEnv = env15) => stage(title, args, expectOk, saas, runEnv);
    const whole = async (h) => (await conn.query('SELECT * FROM hosts WHERE hostname = ?', [h]))[0][0] || null;
    const butId = (row) => { const { cf_custom_hostname_id: _cf, cf_adopted_at: _a, updated_at: _u, ...rest } = row; return JSON.stringify(rest); };
    const viaName = (reqs) => reqs.filter((q) => q.headers.host === THROUGH && !q.url.startsWith('/client/v4'));
    const cfRec = (h) => pz.saas.hostnames.find((x) => x.hostname === h) || null;
    // the name before its DNS change: the app answers it on its own road (no cf-ray); after it: through Cloudflare
    const ownRoad = (h) => ({ key: SESSION_KEY, host: h, kind: 'public', mode: 'accept', throughHost: THROUGH, cache: null, direct: true, canonical: h === FIRM_WWW ? FIRM_PUB : null });
    const pointed = (h) => ({ key: SESSION_KEY, host: h, kind: 'public', landing: true, mode: 'accept', throughHost: THROUGH, cache: null, canonical: h === FIRM_WWW ? FIRM_PUB : null });
    const wwwStart = await whole(FIRM_WWW);
    const apexStart = await whole(FIRM_PUB);
    const posts15 = pz.saas.posts.length;
    const deletes15 = pz.saas.deletes.length;
    check('the two rows as step 14 left them: active public rows of the firm with no custom hostname id — the apex primary, www redirecting', wwwStart.status === 'active' && Number(wwwStart.redirect_to_primary) === 1 && wwwStart.cf_custom_hostname_id == null && wwwStart.cf_adopted_at === null && apexStart.status === 'active' && Number(apexStart.is_primary) === 1 && apexStart.cf_custom_hostname_id == null && apexStart.cf_adopted_at === null);

    stub.app.on = ownRoad(FIRM_WWW);
    r = await st15('hostname add (no --adopt) for a host the app already serves', ['hostname', 'add', '--host', FIRM_WWW, '--apply', '--allow-unlanded'], false);
    check('NO-GO naming --adopt; no POST', /attached AS IT STANDS by hostname add --adopt, which writes the id and the adoption mark and nothing else/.test(r.last) && pz.saas.posts.length === posts15, r.last.slice(0, 260));
    r = await st15('hostname add --adopt for a name with NO road of its own', ['hostname', 'add', '--host', FIRM_WWW, '--adopt', '--apply', '--allow-unlanded'], false, { ...env15, FRONT_DOOR_STUB_DOMAIN_MAPPINGS: '' });
    check('NO-GO: adoption keeps the name\'s own road as the undo, and there is none; no POST, the row as it was', /--adopt attaches a host the app serves on a road of its own/.test(r.last) && pz.saas.posts.length === posts15 && JSON.stringify(await whole(FIRM_WWW)) === JSON.stringify(wwwStart), r.last.slice(0, 260));
    r = await st15('hostname add --adopt --dcv txt (read-only)', ['hostname', 'add', '--host', FIRM_WWW, '--adopt', '--dcv', 'txt'], true);
    check('says the TWO columns --apply writes — the id and the adoption mark — and that the tenant\'s DNS is not changed yet; no POST', /write Cloudflare's id and the adoption mark into the ACTIVE row \(id \d+\) and nothing else of it/.test(r.last) && /a certificate by TXT validation/.test(r.last) && /The tenant's DNS is NOT changed yet/.test(r.last) && r.last.endsWith(`hostname add --host ${FIRM_WWW} --adopt --dcv txt --apply`) && mutating(r.reqs).length === 0, r.last);
    r = await st15('hostname add --adopt --dcv txt --apply', ['hostname', 'add', '--host', FIRM_WWW, '--adopt', '--dcv', 'txt', '--apply', '--allow-unlanded'], true);
    const wwwRec = cfRec(FIRM_WWW);
    let w = await whole(FIRM_WWW);
    check('ONE POST { hostname, ssl: { method: txt, type: dv } }', pz.saas.posts.length === posts15 + 1 && JSON.stringify(pz.saas.posts[posts15]) === JSON.stringify({ hostname: FIRM_WWW, ssl: { method: 'txt', type: 'dv' } }), JSON.stringify(pz.saas.posts.slice(posts15)));
    check('the id AND the adoption mark were written, and nothing else: the whole row is what it was but for those two — still active, still redirecting, still the firm\'s', !!wwwRec && w.cf_custom_hostname_id === wwwRec.id && w.cf_adopted_at instanceof Date && butId(w) === butId(wwwStart) && w.status === 'active', JSON.stringify(w));
    check('GO: ATTACHED, the app serves it on its own road; the name itself was asked nothing', /is ATTACHED at Cloudflare \(custom hostname [0-9a-f-]{36}\) and its row is what it was but for that id and the adoption mark/.test(r.last) && viaName(r.reqs).length === 0, r.last);
    r = await st15('hostname add --adopt --dcv txt --apply again', ['hostname', 'add', '--host', FIRM_WWW, '--adopt', '--dcv', 'txt', '--apply', '--allow-unlanded'], true);
    check('no second POST; nothing written to the row', pz.saas.posts.length === posts15 + 1 && /the row holds that id and the adoption mark already/.test(r.out) && JSON.stringify(await whole(FIRM_WWW)) === JSON.stringify(w));

    r = await st15('hostname status: just attached', ['hostname', 'status', '--host', FIRM_WWW], true);
    check('GO: ATTACHED, the certificate NOT READY, the record not to be changed yet; the row untouched', /is ATTACHED at Cloudflare and the tenant's DNS is not pointed at the platform/.test(r.last) && /the certificate is NOT READY \(ssl\.status "initializing"\)/.test(r.last) && /The name's own record is NOT changed yet/.test(r.last) && JSON.stringify(await whole(FIRM_WWW)) === JSON.stringify(w), r.last);
    stub.walk(wwwRec);
    const txtRec = wwwRec.ssl.validation_records[0];
    r = await st15('hostname status: Cloudflare answers the TXT validation record', ['hostname', 'status', '--host', FIRM_WWW], true);
    check('the TXT record is printed WHOLE — name and value, the value 32 hex characters and not masked — and the verdict still reads NOT READY', r.out.includes(`${txtRec.txt_name}  TXT  ${txtRec.txt_value}`) && /^[0-9a-f]{32}$/.test(txtRec.txt_value) && txtRec.txt_name === `_acme-challenge.${FIRM_WWW}` && /the certificate is NOT READY \(ssl\.status "pending_validation"\)/.test(r.last) && /the tenant creates the TXT record printed above/.test(r.last) && !/may now REPLACE/.test(r.last), r.last);
    check('…and the API token is nowhere in it', !r.out.includes(API_TOKEN) && !r.out.includes('QQQQ'));
    r = await st15('check --host <the adopted www> before its DNS change', ['check', '--host', FIRM_WWW], false);
    check('NO-GO that says "nothing proven yet, and nothing wrong" — exit 1, never the word GO first: attached, the tenant\'s DNS not yet pointed — not a fault (no ✗ for the hostname), and never prove', /^NO-GO — nothing proven yet, and nothing wrong: mode accept, \S+ is an ADOPTED host, ATTACHED at Cloudflare as a custom hostname, and the tenant's DNS is not pointed at the platform yet/.test(r.last) && r.code === 1 && !/prove --host/.test(r.last) && /! custom hostname www\.firm-site\.test\s+ATTACHED/.test(r.out) && !/✗ custom hostname/.test(r.out) && keyed(r.reqs).length === 0, r.last);
    r = await st15('prove --host <the adopted www> before its DNS change', ['prove', '--host', FIRM_WWW], false);
    check('NO-GO that says nothing is wrong and nothing can be proven yet; the name was asked nothing; no keyed request', /^NO-GO — nothing to prove yet, and nothing wrong: /.test(r.last) && viaName(r.reqs).length === 0 && keyed(r.reqs).length === 0, r.last.slice(0, 260));
    stub.txtIssue(wwwRec);
    r = await st15('hostname status --apply: the tenant created the TXT record and the certificate was issued', ['hostname', 'status', '--host', FIRM_WWW, '--apply', '--allow-unlanded'], true);
    check('GO: the certificate READY, the tenant may now replace the record — DNS only; --apply wrote nothing to the row', /the certificate is READY \(ssl\.status "active"\)\. The tenant may now REPLACE the name's present record with www\.firm-site\.test {2}CNAME {2}hosts\.client-hosts\.test — DNS only/.test(r.last) && JSON.stringify(await whole(FIRM_WWW)) === JSON.stringify(w) && mutating(r.reqs).length === 0, r.last);
    // a PLAIN add (no --adopt) of the adopted row is refused from its mark — and no line of it names a removal
    for (const args of [['hostname', 'add', '--host', FIRM_WWW], ['hostname', 'add', '--host', FIRM_WWW, '--apply', '--allow-unlanded']]) {
      r = await st15(`${args.slice(0, 2).join(' ')}${args.includes('--apply') ? ' --apply' : ''} (no --adopt) of the adopted row`, args, false);
      check('NO-GO: an adopted host, nothing to add — names hostname status and release, never remove; the row untouched, nothing changed at Cloudflare', /is an ADOPTED host \(id \d+, status 'active': cf_adopted_at is set\)/.test(r.last) && /its way off the platform is hostname release; nothing was written$/.test(r.last) && !/remove/.test(r.out.split('\n').slice(1).join('\n')) && JSON.stringify(await whole(FIRM_WWW)) === JSON.stringify(w) && mutating(r.reqs).length === 0, r.last.slice(0, 300));
    }
    r = await st15('hostname remove --apply of the adopted row', ['hostname', 'remove', '--host', FIRM_WWW, '--apply', '--allow-unlanded'], false);
    check('NO-GO naming hostname release: an adopted row is NEVER switched off — by its mark; no DELETE, nothing asked of Cloudflare', /is an ADOPTED host \(id \d+: cf_adopted_at is set\)/.test(r.last) && /Its row is NEVER switched off by this script/.test(r.last) && r.last.includes(`hostname release --host ${FIRM_WWW} --apply`) && JSON.stringify(await whole(FIRM_WWW)) === JSON.stringify(w) && pz.saas.deletes.length === deletes15 && r.reqs.length === 0, r.last.slice(0, 300));
    // the state the review found: the adopted host's Cloud Run domain mapping is DELETED afterwards. Nothing about the row changes: it is still never switched off
    const noMapping = { ...env15, FRONT_DOOR_STUB_DOMAIN_MAPPINGS: '' };
    for (const args of [['hostname', 'remove', '--host', FIRM_WWW], ['hostname', 'remove', '--host', FIRM_WWW, '--apply', '--allow-unlanded']]) {
      r = await st15(`${args.slice(0, 2).join(' ')}${args.includes('--apply') ? ' --apply' : ''} of the adopted row once its domain mapping is GONE`, args, false, noMapping);
      check('the same NO-GO naming release — the row active and untouched, no DELETE, and no line names remove as the way on', /is an ADOPTED host \(id \d+: cf_adopted_at is set\)/.test(r.last) && r.last.includes(`hostname release --host ${FIRM_WWW} --apply`) && !/remove/.test(r.last) && JSON.stringify(await whole(FIRM_WWW)) === JSON.stringify(w) && (await whole(FIRM_WWW)).status === 'active' && pz.saas.deletes.length === deletes15 && r.reqs.length === 0, r.last.slice(0, 300));
    }
    r = await st15('hostname status of the adopted row once its domain mapping is GONE', ['hostname', 'status', '--host', FIRM_WWW], false, noMapping);
    check('NO-GO about the road — it never names remove; the row untouched', /is an ADOPTED host, ATTACHED at Cloudflare .* nothing is shown to serve the name\. Its row is untouched \(id \d+, active\) and this script never switches it off/.test(r.last) && !/hostname remove/.test(r.out) && JSON.stringify(await whole(FIRM_WWW)) === JSON.stringify(w), r.last.slice(0, 300));
    r = await st15('hostname release of the adopted row once its domain mapping is GONE', ['hostname', 'release', '--host', FIRM_WWW, '--apply', '--allow-unlanded'], false, noMapping);
    check('NO-GO: release would leave an active host nothing serves — put the mapping back, or leave the hostname attached; no DELETE, never remove', /release leaves \S+ an ACTIVE host of the app without its custom hostname/.test(r.last) && /put the domain mapping back first/.test(r.last) && !/hostname remove/.test(r.out) && pz.saas.deletes.length === deletes15 && JSON.stringify(await whole(FIRM_WWW)) === JSON.stringify(w), r.last.slice(0, 300));

    // the tenant's DNS change: the name now arrives through Cloudflare and the Worker
    wwwRec.status = 'active';
    stub.app.on = pointed(FIRM_WWW);
    r = await st15('hostname status --apply after the DNS change', ['hostname', 'status', '--host', FIRM_WWW, '--apply', '--allow-unlanded'], true);
    check('GO: both statuses active; status and primary NOT changed; the name is reported arriving through the Worker, asked by POST without a key', /is an active client hostname \(row id \d+\) and Cloudflare reports both statuses active; nothing to write/.test(r.last) && /answers 401 to a POST — the app's key gate, through Cloudflare: the name ARRIVES through the Worker/.test(r.out) && JSON.stringify(await whole(FIRM_WWW)) === JSON.stringify(w) && viaName(r.reqs).length >= 1 && viaName(r.reqs).every((q) => q.method === 'POST') && keyed(r.reqs).length === 0, r.last);
    r = await st15('check --host <the adopted www> after its DNS change', ['check', '--host', FIRM_WWW], true);
    // check asks the name itself, which a rehearsal cannot reach (as in step 13): judged from the platform zone, the record and the name's own road
    check('GO naming prove; the row reads as an ADOPTED host with its own road; no keyed request', r.last.endsWith(`prove --host ${FIRM_WWW}`) && /the road of its own of \S+ \(an ADOPTED host\)\s+\S+ has a Cloud Run domain mapping of \S+, Ready, its certificate provisioned/.test(r.out) && keyed(r.reqs).length === 0, r.last);
    r = await st15('prove --host <the adopted www> after its DNS change', ['prove', '--host', FIRM_WWW], true);
    check('GO: client-row proofs — a POST without a key, every GET the 302 to the primary — and NOT ONE keyed request', r.last === `GO — every keyless proof passed through the client hostname ${FIRM_WWW}, a host that redirects to its primary ${FIRM_PUB}; no request carried the session key. Next: node scripts/frontDoor.js prove --host ${FIRM_PUB}` && keyed(r.reqs).length === 0 && viaName(r.reqs).filter((q) => q.method === 'POST').length >= 1 && viaName(r.reqs).filter((q) => q.method === 'GET').length === 4 && !r.out.includes(SESSION_KEY), `${keyed(r.reqs).length} keyed; ${r.last}`);
    r = await st15('hostname release --apply while the name still arrives through Cloudflare', ['hostname', 'release', '--host', FIRM_WWW, '--apply', '--allow-unlanded'], false);
    check('NO-GO: the tenant\'s DNS still points at the platform; no DELETE, the row keeps its id', /still answers THROUGH Cloudflare \(a cf-ray header/.test(r.last) && pz.saas.deletes.length === deletes15 && JSON.stringify(await whole(FIRM_WWW)) === JSON.stringify(w), r.last.slice(0, 260));

    // the undo: the tenant puts the old record back, then the release
    stub.app.on = ownRoad(FIRM_WWW);
    r = await st15('hostname release (read-only), the DNS put back', ['hostname', 'release', '--host', FIRM_WWW], true);
    check('says both steps in order and that the row stays ACTIVE; nothing changed', /--apply will: delete the custom hostname at Cloudflare \(id [0-9a-f-]{36}; its certificate is revoked\); then clear the custom hostname id and the adoption mark of the row/.test(r.last) && /The row stays ACTIVE/.test(r.last) && mutating(r.reqs).length === 0 && JSON.stringify(await whole(FIRM_WWW)) === JSON.stringify(w), r.last);
    r = await st15('hostname release --apply', ['hostname', 'release', '--host', FIRM_WWW, '--apply', '--allow-unlanded'], true);
    w = await whole(FIRM_WWW);
    check('ONE DELETE by the id; the row is ACTIVE, holds no id and no adoption mark, and is otherwise the row step 14 left', pz.saas.deletes.length === deletes15 + 1 && pz.saas.deletes[deletes15] === wwwRec.id && cfRec(FIRM_WWW) === null && w.status === 'active' && w.cf_custom_hostname_id == null && w.cf_adopted_at === null && butId(w) === butId(wwwStart), JSON.stringify(w));
    r = await st15('hostname release --apply again', ['hostname', 'release', '--host', FIRM_WWW, '--apply', '--allow-unlanded'], true);
    check('nothing to release; no second DELETE', /nothing to release/.test(r.last) && pz.saas.deletes.length === deletes15 + 1);

    // the apex: only with --apex, and only when its public NS records are all Cloudflare's
    stub.app.on = ownRoad(FIRM_PUB);
    r = await st15('hostname add --adopt for the APEX without --apex', ['hostname', 'add', '--host', FIRM_PUB, '--adopt'], false);
    check('NO-GO naming --apex and its condition; nothing sent to Cloudflare', /fewer than three labels/.test(r.last) && /add --apex, and the stage goes on only when the name's public NS records all end in \.ns\.cloudflare\.com/.test(r.last) && r.reqs.length === 0, r.last.slice(0, 300));
    r = await st15('hostname add --adopt --apex, the zone\'s NS elsewhere', ['hostname', 'add', '--host', FIRM_PUB, '--adopt', '--apex', '--apply', '--allow-unlanded'], false, { ...env15, FRONT_DOOR_STUB_DNS: JSON.stringify({ [`NS ${FIRM_PUB}`]: ['ada.ns.cloudflare.com', 'ns1.registrar.test'] }) });
    check('NO-GO: not hosted at Cloudflare; no POST', /--apex: the zone of firm-site\.test is not hosted at Cloudflare/.test(r.last) && pz.saas.posts.length === posts15 + 1, r.last.slice(0, 260));
    r = await st15('hostname add --adopt --apex, the NS not read', ['hostname', 'add', '--host', FIRM_PUB, '--adopt', '--apex', '--apply', '--allow-unlanded'], false, { ...env15, FRONT_DOOR_STUB_DNS: '{}' });
    check('NO-GO: no NS records shown; no POST', /--apex: firm-site\.test has no NS records of its own/.test(r.last) && pz.saas.posts.length === posts15 + 1, r.last.slice(0, 260));
    r = await st15('hostname add --adopt --apex --dcv txt --apply', ['hostname', 'add', '--host', FIRM_PUB, '--adopt', '--apex', '--dcv', 'txt', '--apply', '--allow-unlanded'], true);
    let a = await whole(FIRM_PUB);
    const apexRec = cfRec(FIRM_PUB);
    check('the NS records were shown to be Cloudflare\'s; ONE POST; the row differs in the id alone — still the firm\'s primary; the record is the apex CNAME, DNS only', /is the apex of a zone hosted at Cloudflare \(public NS: ada\.ns\.cloudflare\.com, bob\.ns\.cloudflare\.com\)/.test(r.out) && pz.saas.posts.length === posts15 + 2 && !!apexRec && a.cf_custom_hostname_id === apexRec.id && a.cf_adopted_at instanceof Date && butId(a) === butId(apexStart) && /firm-site\.test {2}CNAME {2}hosts\.client-hosts\.test {3}\(at the zone's apex, "@": DNS only — Cloudflare flattens it\)/.test(r.last), r.last);
    r = await st15('hostname release --apply of the apex', ['hostname', 'release', '--host', FIRM_PUB, '--apply', '--allow-unlanded'], true);
    a = await whole(FIRM_PUB);
    check('released: ONE more DELETE; the apex row is active, primary, without an id', pz.saas.deletes.length === deletes15 + 2 && a.status === 'active' && Number(a.is_primary) === 1 && a.cf_custom_hostname_id == null && a.cf_adopted_at === null && butId(a) === butId(apexStart), JSON.stringify(a));
    stub.app.on = null;

    const all15 = stub.requests.slice(mark15);
    check('step 15: NO request carried the session key', keyed(all15).length === 0, `${keyed(all15).length}`);
    check('step 15: the API token went only to custom-hostname paths, in the Authorization header — never to a name', all15.filter((q) => JSON.stringify(q.headers).includes(API_TOKEN) || q.url.includes(API_TOKEN) || q.body.includes(API_TOKEN)).every((q) => /^\/client\/v4\/zones\/[0-9a-f]{32}\/custom_hostnames/.test(q.url) && q.headers.authorization === 'Bearer ' + API_TOKEN));
    check('step 15: the changing requests were exactly two POSTs and two DELETEs of custom hostnames on the platform zone', mutating(all15).map((q) => q.method).sort().join(' ') === 'DELETE DELETE POST POST' && mutating(all15).every((q) => new RegExp(`^/client/v4/zones/${pz.id}/custom_hostnames(/[0-9a-f-]{36})?$`).test(q.url)), mutating(all15).map((q) => q.method + ' ' + q.url).join(' ; '));
    check('step 15: both rows ended as they began in every column but updated_at', butId(await whole(FIRM_WWW)) === butId(wwwStart) && (await whole(FIRM_WWW)).cf_custom_hostname_id == null && butId(await whole(FIRM_PUB)) === butId(apexStart) && (await whole(FIRM_PUB)).cf_custom_hostname_id == null);

    // ── 15b. a PORTAL host on a tenant's own domain: the row, then attached as a custom hostname — and released ──
    say('\n── 15b. a PORTAL host whose zone is NOT in the platform\'s account: host --portal → hostname add --adopt → status → check → prove → release');
    {
      const mark15b = stub.requests.length;
      // no stand-in for a domain mapping (gcloud is not asked about a portal row), and the name has no record in the
      // stand-in's DNS until the tenant "adds" one
      const env15b = { ...envApi, YC_SESSION_KEY: SESSION_KEY, FRONT_DOOR_STUB_HOST_URL: origin, FRONT_DOOR_STUB_DOMAIN_MAPPINGS: '', FRONT_DOOR_STUB_DNS: '{}' };
      const st = (title, args, expectOk, runEnv = env15b) => stage(title, args, expectOk, saas, runEnv);
      const posts0 = pz.saas.posts.length;
      const deletes0 = pz.saas.deletes.length;
      const hosts0 = await hostCount();
      const asPortal = { key: SESSION_KEY, host: CLIENT_PORTAL, kind: 'portal', portal: true, brand: 7, mode: 'accept', throughHost: THROUGH, cache: null };
      stub.app.on = null;

      r = await st('hostname add --adopt before the row exists', ['hostname', 'add', '--host', CLIENT_PORTAL, '--adopt'], false);
      check('NO-GO: --adopt attaches a row that EXISTS, and names host --portal; nothing sent that changes anything', /--adopt attaches a row that EXISTS: an active public row \(a host the app already serves\) or an active portal row \(made by host --portal\)/.test(r.last) && mutating(r.reqs).length === 0 && pz.saas.posts.length === posts0, r.last.slice(0, 300));
      r = await st('host --portal --allow-other-zone --apply (the row first, as for any portal host)', ['host', '--portal', '--brand', '7', '--apply', '--allow-unlanded', '--host', CLIENT_PORTAL, '--allow-other-zone'], true);
      check('the GO\'s Next names the Cache Rule and the Custom Domain or route, and — the host being outside the platform domain — the third way: hostname add --adopt', new RegExp(`Next: Fred: runbook, "A portal host" \\(the Cache Rule, then the Custom Domain or the route .* — or, when the zone of ${CLIENT_PORTAL.replace(/\./g, '\\.')} is not in the platform's Cloudflare account: .* hostname add --host ${CLIENT_PORTAL.replace(/\./g, '\\.')} --adopt \\(\\(c\\), the third way; no Cache Rule of its own\\)$`).test(r.last), r.last.slice(-320));
      const rowStart = await whole(CLIENT_PORTAL);
      check('one new row: portal, active, brand 7, no custom hostname id, no adoption mark', !!rowStart && rowStart.role === 'portal' && rowStart.status === 'active' && Number(rowStart.brand_id) === 7 && rowStart.cf_custom_hostname_id == null && rowStart.cf_adopted_at === null && (await hostCount()) === hosts0 + 1, JSON.stringify(rowStart));

      for (const args of [['hostname', 'add', '--host', CLIENT_PORTAL], ['hostname', 'add', '--host', CLIENT_PORTAL, '--apply', '--allow-unlanded']]) {
        r = await st(`hostname add${args.includes('--apply') ? ' --apply' : ''} (no --adopt) of the portal row`, args, false);
        check('NO-GO naming --adopt: a plain add writes a PUBLIC client hostname; no POST, the row as it was', /is an active portal row \(id \d+\) — plain hostname add writes a PUBLIC client hostname, born pending, and a host has one role\. A portal row is attached AS IT STANDS by hostname add --adopt/.test(r.last) && pz.saas.posts.length === posts0 && JSON.stringify(await whole(CLIENT_PORTAL)) === JSON.stringify(rowStart), r.last.slice(0, 300));
      }
      r = await st('hostname add --adopt --apex of the portal row, its NS records Cloudflare\'s', ['hostname', 'add', '--host', CLIENT_PORTAL, '--adopt', '--apex'], false, { ...env15b, FRONT_DOOR_STUB_DNS: JSON.stringify({ [`NS ${CLIENT_PORTAL}`]: ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'] }) });
      check('NO-GO: --apex is for a public host that is its zone\'s apex; no POST, the row as it was', /is a portal row, and --apex is for a public host that is its zone's apex/.test(r.last) && pz.saas.posts.length === posts0 && JSON.stringify(await whole(CLIENT_PORTAL)) === JSON.stringify(rowStart), r.last.slice(0, 300));
      r = await st('hostname add --adopt (read-only)', ['hostname', 'add', '--host', CLIENT_PORTAL, '--adopt'], true);
      check('GO: says what --apply writes — the id and the adoption mark, nothing else of the row — that nothing serves the name until the tenant ADDS its record, and names --apply; gcloud\'s stand-in lists no mapping and that is no refusal; nothing changed', /write Cloudflare's id and the adoption mark into the ACTIVE portal row \(id \d+\) and nothing else of it/.test(r.last) && /Nothing serves \S+ until the tenant ADDS one DNS record/.test(r.last) && /✓ no zone of the platform's Cloudflare account holds portal\.client-firm\.test \(asked by name: portal\.client-firm\.test, client-firm\.test\)/.test(r.out) && !/Cloud Run domain mapping|put the domain mapping/.test(r.out) && r.last.endsWith(`hostname add --host ${CLIENT_PORTAL} --adopt --apply`) && mutating(r.reqs).length === 0 && pz.saas.posts.length === posts0 && JSON.stringify(await whole(CLIENT_PORTAL)) === JSON.stringify(rowStart), r.last);
      r = await st('hostname add --adopt --apply', ['hostname', 'add', '--host', CLIENT_PORTAL, '--adopt', '--apply', '--allow-unlanded'], true);
      const rec = cfRec(CLIENT_PORTAL);
      let p = await whole(CLIENT_PORTAL);
      check('ONE POST { hostname, ssl: { method: http, type: dv } }', pz.saas.posts.length === posts0 + 1 && JSON.stringify(pz.saas.posts[posts0]) === JSON.stringify({ hostname: CLIENT_PORTAL, ssl: { method: 'http', type: 'dv' } }), JSON.stringify(pz.saas.posts.slice(posts0)));
      check('the id AND the adoption mark were written and nothing else: still a portal row, active, brand 7', !!rec && p.cf_custom_hostname_id === rec.id && p.cf_adopted_at instanceof Date && butId(p) === butId(rowStart) && p.role === 'portal' && p.status === 'active', JSON.stringify(p));
      check('GO names the record the tenant ADDS — DNS only — and hostname status; the name itself was asked nothing', r.out.includes(`${CLIENT_PORTAL}  CNAME  hosts.${PZ}`) && /DNS only/.test(r.out) && /hostname status --host portal\.client-firm\.test/.test(r.last) && !/REPLACE/.test(r.out) && viaName(r.reqs).length === 0, r.last);
      r = await st('hostname add --adopt --apply again', ['hostname', 'add', '--host', CLIENT_PORTAL, '--adopt', '--apply', '--allow-unlanded'], true);
      check('no second POST; nothing written to the row', pz.saas.posts.length === posts0 + 1 && JSON.stringify(await whole(CLIENT_PORTAL)) === JSON.stringify(p));

      r = await st('host --portal again (read-only), the row now attached', ['host', '--portal', '--brand', '7', '--host', CLIENT_PORTAL, '--allow-other-zone'], true);
      check('GO "already", and the Next is hostname status — an attached row is not sent to a Cache Rule, a Custom Domain or a route; nothing written', /is an active portal host of brand 7 \(Brand Seven\) already/.test(r.last) && r.last.endsWith(`hostname status --host ${CLIENT_PORTAL} (the row is attached as a custom hostname: no Cache Rule, Custom Domain or route of its own), then node scripts/frontDoor.js check --host ${CLIENT_PORTAL}`) && !/the Cache Rule, then/.test(r.last) && mutating(r.reqs).length === 0 && JSON.stringify(await whole(CLIENT_PORTAL)) === JSON.stringify(p), r.last.slice(-320));

      r = await st('hostname status: attached, the tenant\'s record not added', ['hostname', 'status', '--host', CLIENT_PORTAL], true);
      check('GO — the normal waiting state, with no road: attached, nothing serves the name, the record the tenant adds; never "primary" or "minted"; the row untouched', /is a PORTAL host ATTACHED at Cloudflare, and the tenant's DNS is not pointed at the platform/.test(r.last) && /nothing serves the name yet/.test(r.last) && /the tenant ADDS the record/.test(r.last) && r.last.includes(`${CLIENT_PORTAL}  CNAME  hosts.${PZ}`) && !/Cloud Run domain mapping|primary|minted|REPLACE/.test(r.last) && JSON.stringify(await whole(CLIENT_PORTAL)) === JSON.stringify(p) && mutating(r.reqs).length === 0, r.last);
      r = await st('check --host <the portal host> before the tenant\'s record', ['check', '--host', CLIENT_PORTAL], false);
      check('NO-GO "nothing proven yet, and nothing wrong": a portal host attached as a custom hostname — judged as a client hostname, never by a zone its name says; no ✗, no keyed request', r.last.startsWith(`NO-GO — nothing proven yet, and nothing wrong: mode accept, ${CLIENT_PORTAL} is a portal host attached as a custom hostname, and the tenant's DNS is not pointed at the platform yet`) && !/✗ custom hostname/.test(r.out) && !/prove --host/.test(r.last) && !r.reqs.some((q) => /zones\?name=client-firm\.test/.test(q.url)) && keyed(r.reqs).length === 0, r.last.slice(0, 300));
      r = await st('prove --host <the portal host> before the tenant\'s record', ['prove', '--host', CLIENT_PORTAL], false);
      check('NO-GO: nothing to prove yet, and nothing wrong; the name was asked nothing; no keyed request', /^NO-GO — nothing to prove yet, and nothing wrong: \S+ is a PORTAL host ATTACHED at Cloudflare/.test(r.last) && viaName(r.reqs).length === 0 && keyed(r.reqs).length === 0, r.last.slice(0, 300));

      // the tenant adds its CNAME: Cloudflare validates over HTTP, the hostname goes active, the name arrives through the Worker
      rec.status = 'active';
      rec.ssl.status = 'active';
      stub.app.on = asPortal;
      const pointedDns = { ...env15b, FRONT_DOOR_STUB_DNS: JSON.stringify({ [`A ${CLIENT_PORTAL}`]: ['192.0.2.10'] }) };
      r = await st('hostname status --apply after the tenant\'s record', ['hostname', 'status', '--host', CLIENT_PORTAL, '--apply', '--allow-unlanded'], true, pointedDns);
      check('GO: both statuses active, nothing to write — status and the mark as they were; no "minted" wording; no keyed request', /Cloudflare reports both statuses active/.test(r.last) && !/minted|primary/.test(r.last) && JSON.stringify(await whole(CLIENT_PORTAL)) === JSON.stringify(p) && mutating(r.reqs).length === 0 && keyed(r.reqs).length === 0, r.last);
      r = await st('check --host <the portal host> after the tenant\'s record', ['check', '--host', CLIENT_PORTAL], true, pointedDns);
      check('GO naming prove, with no road condition: "the road … none of its own, and none is asked for"; no keyed request', r.last.endsWith(`prove --host ${CLIENT_PORTAL}`) && /is a portal host attached as a custom hostname: the platform zone is in order and Cloudflare reports its custom hostname active/.test(r.last) && /\(a PORTAL host attached as a custom hostname\)\s+none of its own, and none is asked for/.test(r.out) && !/road of its own of/.test(r.out) && keyed(r.reqs).length === 0, r.last);
      r = await st('prove --host <the portal host> after the tenant\'s record', ['prove', '--host', CLIENT_PORTAL], true, pointedDns);
      const got = viaName(r.reqs);
      check('GO: every keyless proof, and what the key alone could prove named NOT proven in the line', r.last.startsWith(`GO — every keyless proof passed through the portal host ${CLIENT_PORTAL} (a custom hostname), over IPv4 and IPv6; no request carried the session key. NOT proven, each needing the key: `), r.last);
      check('…the proofs: the key gate, / → /portal/, the login page, the refused paths, /portal/portal.js twice uncached and byte-identical, /api/portal/branding twice with the brand\'s no-store', /✓ without a key \/api\/readonly\/front-door answers 401/.test(r.out) && /✓ GET \/ is a 302 to \/portal\/, passed on unfollowed; \/portal\/login\.html is 200 html/.test(r.out) && /✓ 404, as on a portal host they must be: /.test(r.out) && /· over IPv6:/.test(r.out) && /✓ IPv4: \/portal\/portal\.js twice: cf-cache-status ABSENT, ABSENT/.test(r.out) && /✓ IPv4: \/portal\/portal\.js through the host is byte-for-byte what the app's own host answers, both times/.test(r.out) && /✓ IPv4: \/api\/portal\/branding carries Cache-Control "no-store" both times: the app took the request for the portal of brand 7/.test(r.out));
      check('…NOT ONE keyed request, every request to the name a GET or HEAD — each pair asked over both address families — and the key is not printed', keyed(r.reqs).length === 0 && got.length > 6 && got.every((q) => q.method === 'GET' || q.method === 'HEAD') && got.filter((q) => q.url === '/portal/portal.js').length === 4 && got.filter((q) => q.url === '/api/portal/branding').length === 4 && !r.out.includes(SESSION_KEY), `${keyed(r.reqs).length} keyed; ${got.map((q) => q.method + ' ' + q.url).join(' ')}`);
      r = await st('prove --host <the portal host> --tenant', ['prove', '--host', CLIENT_PORTAL, '--tenant', 'firm-one'], false, pointedDns);
      check('NO-GO: the tenant is in the keyed answer only; nothing asked of the name', /^NO-GO — --tenant asks for a proof this run cannot make/.test(r.last) && viaName(r.reqs).length === 0 && keyed(r.reqs).length === 0, r.last.slice(0, 260));
      stub.app.on = { ...asPortal, cache: 'HIT' };
      r = await st('prove --host <the portal host>, a cache in the path', ['prove', '--host', CLIENT_PORTAL], false, pointedDns);
      check('NO-GO naming the cache; still no keyed request', /proof\(s\) failed through the portal host \S+: cache\. No request carried the session key\.$/.test(r.last) && keyed(r.reqs).length === 0, r.last);
      stub.app.on = asPortal;

      r = await st('hostname remove --apply of the attached portal row', ['hostname', 'remove', '--host', CLIENT_PORTAL, '--apply', '--allow-unlanded'], false, pointedDns);
      check('NO-GO by the mark, naming hostname release; no DELETE, the row untouched', /is an ADOPTED portal host \(id \d+: cf_adopted_at is set\)/.test(r.last) && r.last.includes('hostname release') && pz.saas.deletes.length === deletes0 && JSON.stringify(await whole(CLIENT_PORTAL)) === JSON.stringify(p), r.last.slice(0, 300));
      r = await st('hostname release --apply while the tenant\'s record still points at the platform', ['hostname', 'release', '--host', CLIENT_PORTAL, '--apply', '--allow-unlanded'], false, pointedDns);
      check('NO-GO: the name still answers through Cloudflare — first the tenant DELETES its record; no DELETE at Cloudflare, the row keeps its id', /still answers THROUGH Cloudflare \(a cf-ray header/.test(r.last) && /First the tenant DELETES the name's record/.test(r.last) && pz.saas.deletes.length === deletes0 && JSON.stringify(await whole(CLIENT_PORTAL)) === JSON.stringify(p), r.last.slice(0, 260));

      // the undo: the tenant deletes its record — the name no longer resolves — then the release
      stub.app.on = null;
      r = await st('hostname release (read-only), the tenant\'s record deleted', ['hostname', 'release', '--host', CLIENT_PORTAL], true);
      check('GO: the name does not resolve, so nothing arrives; says the row stays ACTIVE and reached by nothing; gcloud\'s stand-in lists no mapping and that is no refusal; nothing changed', /does not resolve over IPv4 or IPv6/.test(r.out) && /ACTIVE/.test(r.last) && !/put the domain mapping back/.test(r.out) && mutating(r.reqs).length === 0 && viaName(r.reqs).length === 0 && JSON.stringify(await whole(CLIENT_PORTAL)) === JSON.stringify(p), r.last);
      r = await st('hostname release --apply', ['hostname', 'release', '--host', CLIENT_PORTAL, '--apply', '--allow-unlanded'], true);
      p = await whole(CLIENT_PORTAL);
      check('ONE DELETE by the id; the row is still an ACTIVE portal row, holds no id and no adoption mark, and is otherwise the row host --portal made', pz.saas.deletes.length === deletes0 + 1 && pz.saas.deletes[deletes0] === rec.id && cfRec(CLIENT_PORTAL) === null && p.status === 'active' && p.role === 'portal' && p.cf_custom_hostname_id == null && p.cf_adopted_at === null && butId(p) === butId(rowStart), JSON.stringify(p));
      check('the GO says the row is active and reached by nothing, and names the last step: the row off in the SU db console (runbook, "A portal host")', /SU db console/.test(r.last) && /runbook, "A portal host"/.test(r.last), r.last);
      r = await st('hostname release --apply again', ['hostname', 'release', '--host', CLIENT_PORTAL, '--apply', '--allow-unlanded'], true);
      check('nothing to release; no second DELETE', /nothing to release/.test(r.last) && pz.saas.deletes.length === deletes0 + 1);

      const all15b = stub.requests.slice(mark15b);
      check('step 15b: NO request carried the session key', keyed(all15b).length === 0, `${keyed(all15b).length}`);
      check('step 15b: the API token went only to custom-hostname paths, in the Authorization header — never to a name', all15b.filter((q) => JSON.stringify(q.headers).includes(API_TOKEN) || q.url.includes(API_TOKEN) || q.body.includes(API_TOKEN)).every((q) => /^\/client\/v4\/zones\/[0-9a-f]{32}\/custom_hostnames/.test(q.url) && q.headers.authorization === 'Bearer ' + API_TOKEN));
      check('step 15b: the changing requests were exactly one POST and one DELETE of a custom hostname on the platform zone', mutating(all15b).map((q) => q.method).sort().join(' ') === 'DELETE POST' && mutating(all15b).every((q) => new RegExp(`^/client/v4/zones/${pz.id}/custom_hostnames(/[0-9a-f-]{36})?$`).test(q.url)), mutating(all15b).map((q) => q.method + ' ' + q.url).join(' ; '));
      // the runbook's last step of the undo is Fred's, in the SU db console; here it keeps step 16 on the hosts it knew
      await conn.query('DELETE FROM hosts WHERE hostname = ?', [CLIENT_PORTAL]);
    }

    // ── 16. the tenant registry: a hosts row and the name's registry row, one transaction ──
    {
      const REG = L.TEST_REGISTRY;
      const mark16 = stub.requests.length;
      const NEW_APP = `second.${ZONE}`;
      const TAKEN = `taken.${ZONE}`;
      await testDb.rebuildRegistry(conn, [{ id: 1, slug: 'firm-one', dbName: L.TEST_DB }, { id: 2, slug: 'firm-two', dbName: 'firm_two_db' }]);
      await conn.query(`INSERT INTO \`${REG}\`.tenant_hosts (hostname, tenant_id, role, kind, status) VALUES (?, 2, 'app', 'platform', 'active')`, [TAKEN]);
      const regOf = async (h) => (await conn.query(`SELECT tenant_id, role, kind, status FROM \`${REG}\`.tenant_hosts WHERE hostname = ?`, [h]))[0][0] || null;
      const hostRow = async (h) => (await conn.query('SELECT role, status FROM hosts WHERE hostname = ?', [h]))[0][0] || null;
      r = await stage('host (read-only), a registry on the server', ['host', '--host', NEW_APP], true);
      check('the run names the tenant this database is and what --apply writes to the registry; nothing written', /the tenant registry yc_frontdoor_test_registry: this database is tenant 1 \(firm-one, active\)/.test(r.out) && r.out.includes(`registry: --apply also writes ${NEW_APP} as tenant 1's (app, platform, active)`) && (await hostRow(NEW_APP)) === null && (await regOf(NEW_APP)) === null);
      r = await stage('host --apply, a registry on the server', ['host', '--apply', '--allow-unlanded', '--host', NEW_APP], true);
      const made16 = await regOf(NEW_APP);
      check('both rows written: the hosts row, and the name as tenant 1\'s in the registry', (await hostRow(NEW_APP)) !== null && !!made16 && Number(made16.tenant_id) === 1 && made16.role === 'app' && made16.kind === 'platform' && made16.status === 'active' && r.out.includes(`✓ registry: ${NEW_APP} written as tenant 1's (active)`));
      r = await stage('host (read-only) of a name ANOTHER tenant holds', ['host', '--host', TAKEN], false);
      check('refused read-only, naming the other tenant', /belongs to ANOTHER tenant in the tenant registry .*tenant 2/.test(r.last) && (await hostRow(TAKEN)) === null);
      r = await stage('host --apply of a name ANOTHER tenant holds', ['host', '--apply', '--allow-unlanded', '--host', TAKEN], false);
      const still16 = await regOf(TAKEN);
      check('refused with --apply: no hosts row, and the registry row is still the other tenant\'s', /belongs to ANOTHER tenant in the tenant registry .*tenant 2/.test(r.last) && (await hostRow(TAKEN)) === null && Number(still16.tenant_id) === 2);
      check('step 16 sent nothing that changes anything', mutating(stub.requests.slice(mark16)).length === 0);
      await testDb.dropRegistry(conn);
    }

    // ── across the whole run ──────────────────────────────────────────────────
    say('\n── across the whole run');
    const all = stub.requests;
    const everSecret = [s1.v, s2.v, s3.v];
    const out = transcript.join('\n');
    check('every /accounts/ URL names the configured account; none names the other', all.filter((q) => q.url.includes('/accounts/')).every((q) => q.url.includes(`/accounts/${ACCOUNT}`)) && !all.some((q) => q.url.includes(OTHER)));
    check('no secret ever appeared in a URL', !all.some((q) => everSecret.some((s) => q.url.includes(s))));
    check('no secret ever appeared in a header', !all.some((q) => everSecret.some((s) => JSON.stringify(q.headers).includes(s))));
    check('a secret appeared in a request body only on PUT …/secrets', all.filter((q) => everSecret.some((s) => q.body.includes(s))).every((q) => q.method === 'PUT' && q.url.endsWith('/secrets')));
    check('the script printed no secret', !everSecret.some((s) => out.includes(s)));
    check('the script printed no session key', !out.includes(SESSION_KEY));
    check('the script printed no account id, token or origin URL', !out.includes(ACCOUNT) && !out.includes(OTHER) && !out.includes(TOKEN) && !out.includes(origin) && !out.includes(`127.0.0.1:${port}`));
    check('the script printed no API token, nor a part of one', !out.includes(API_TOKEN) && !out.includes('QQQQ') && !out.includes('WWWW'));
    check('the changing requests were only: script upload, version upload, deployment, script-settings, subdomain, secrets — in step 10 a zone route created (POST only) — and, in steps 13, 15 and 15b, a custom hostname created or deleted', mutating(all).every((q) => /\/workers\/scripts\/yc-front-door(\?|\/versions\?|\/deployments|\/script-settings|\/subdomain|\/secrets)/.test(q.url) || (q.method === 'POST' && /^\/client\/v4\/zones\/[0-9a-f]{32}\/workers\/routes$/.test(q.url)) || /^\/client\/v4\/zones\/[0-9a-f]{32}\/custom_hostnames(\/[0-9a-f-]{36})?$/.test(q.url)), [...new Set(mutating(all).map((q) => q.method + ' ' + q.url.replace(/\?.*/, '')))].join(' ; '));
    check('a shell WRANGLER_OUTPUT_FILE_PATH never reached wrangler (it wrote no such file)', !fs.existsSync(path.join(tmp, 'wrangler-output.json')));
    check('the stand-in knew every request wrangler made', stub.unmodelled.length === 0, [...new Set(stub.unmodelled)].join(' ; '));
    say('    requests by kind: ' + Object.entries(all.reduce((a, q) => { const k = q.method + ' ' + q.url.replace('/client/v4', '').replace(ACCOUNT, ':account').replace(stub.zoneId, ':zone').replace(/\?.*/, '').replace(/versions\/[0-9a-f-]{36}/, 'versions/:id'); a[k] = (a[k] || 0) + 1; return a; }, {})).map(([k, n]) => `${k} ×${n}`).join('; '));
  } catch (e) {
    failed += 1;
    say(`\n    FAIL the rehearsal itself threw: ${e.stack || e.message}`);
  } finally {
    await conn.end().catch(() => {});
    await stub.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  say(`\n${failed ? 'REHEARSAL NO-GO' : 'REHEARSAL GO'} — ${checks - failed}/${checks} assertions held against the real wrangler ${version} and a stand-in API.`);
  process.exit(failed ? 1 : 0);
})();
