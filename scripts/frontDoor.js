#!/usr/bin/env node
// scripts/frontDoor.js
//
/**
 * Hosts-routes S4b2 — putting the front door in front of a host, in short
 * stages that can each be run again (ref/FRONT_DOOR_RUNBOOK.md is the order
 * and the steps that are Fred's own hands; ref/plans.md "Front door" the why).
 *
 *   node scripts/frontDoor.js check                       read-only: where things stand
 *   node scripts/frontDoor.js deploy  --apply             wrangler deploy of cloudflare/front-door
 *   node scripts/frontDoor.js secret  --apply             the shared secret, both sides (makes one only when none is stored)
 *   node scripts/frontDoor.js rotate  --apply             a NEW shared secret, both sides
 *   node scripts/frontDoor.js host    --apply --host H    the hosts row (role app) for H
 *   node scripts/frontDoor.js host    --public --brand N --apply --host H
 *                                                         the hosts row (role public) for H, a host of brand N
 *   node scripts/frontDoor.js host    --portal [--brand N] --apply --host H
 *                                                         the hosts row (role portal) for H: the client portal of brand N,
 *                                                         or the firm's own without --brand
 *   node scripts/frontDoor.js routes  --host H [--apply]  a brand's public host on someone else's site: its path
 *                                                         routes — the missing ones, the ones there, and the whole
 *                                                         Cache Rule expression; --apply creates the MISSING routes
 *                                                         (the API token) and never edits or deletes one
 *   node scripts/frontDoor.js prove   --host H [--tenant S]
 *                                                         read-only: what the origin sees through H; --tenant: the
 *                                                         origin must enter the request as the tenant of that slug.
 *                                                         H's row and app_url are read from the database in the
 *                                                         environment — .env's, the first tenant's. For a host of
 *                                                         ANOTHER tenant set that tenant's schema and an account
 *                                                         that reads its hosts and app_settings tables before the
 *                                                         command (database=<schema>: a variable already set
 *                                                         wins over .env), with YC_SESSION_KEY a session key
 *                                                         minted in that tenant. The account: admin_user when
 *                                                         it is set (as for scripts/tenants.js), else user; its
 *                                                         password exported from a prompt (read -s), never
 *                                                         typed on the command line. RUN THIS WAY, H is that
 *                                                         database's own app_url host: the key is sent with no
 *                                                         keyless check of Cloudflare's lists first, and the
 *                                                         "direct path" is H itself, through the Worker — every
 *                                                         comparison with the direct path proves nothing. What
 *                                                         holds: the mode, the secret, the host, the tenant
 *                                                         entered, host_kind, the stripped secret header,
 *                                                         x-original-host, uploads and cache status
 *   node scripts/frontDoor.js prove   --direct            read-only: what the origin sees with no Worker
 *   node scripts/frontDoor.js platform                    read-only: is the platform zone ready for client hostnames
 *   node scripts/frontDoor.js hostname add    --host H [--brand N] [--apex] [--dcv http|txt] [--apply]
 *                                                         a CLIENT's own hostname: the custom hostname at Cloudflare
 *                                                         and its hosts row, PENDING (role public). --apex: H is a
 *                                                         zone's apex (allowed only when the zone is hosted at
 *                                                         Cloudflare); --dcv txt: the certificate by a TXT record
 *   node scripts/frontDoor.js hostname add --adopt --host H [--apex] [--dcv http|txt] [--apply]
 *                                                         an EXISTING active public or portal row attached as it
 *                                                         stands: the custom hostname, and TWO columns of the row
 *                                                         — its id and the adoption mark
 *   node scripts/frontDoor.js hostname status --host H [--apply]
 *                                                         what Cloudflare says of it; --apply turns the row active
 *                                                         once Cloudflare reports it ready
 *   node scripts/frontDoor.js hostname remove --host H [--apply]
 *                                                         the row off, then the custom hostname deleted — refused
 *                                                         for a row that carries the adoption mark
 *   node scripts/frontDoor.js hostname release --host H [--apply]
 *                                                         the undo of an adoption: the custom hostname deleted and
 *                                                         the id and the mark cleared; the row stays active
 *   node scripts/frontDoor.js zone --export F [--zone Z] [--proxied H,…] [--account other]
 *                                                         read-only: a zone's DNS records at Cloudflare (the API and
 *                                                         its assigned nameservers) against a saved export of the
 *                                                         old DNS host; writes nothing anywhere
 *   (status = check)
 *
 * EVERY STAGE: no prompt; a time limit on every external call; read-only
 * without --apply (it says what --apply would do); asserts the state it
 * expects before it changes anything; a finished stage run again is a GO and
 * writes nothing new; ends on exactly ONE line, `GO — … Next: …` (exit 0) or
 * `NO-GO — …` (exit 1). It never prints a secret, the Cloudflare token, an
 * account id (last 4 characters at most), the origin URL or an email address:
 * every line, the children's output included, goes through one masker.
 *
 * THE TENANT REGISTRY (tenancy T8; lib.js "the tenant registry"). Every stage that inserts a hosts row or changes its
 * status — host, hostname add | status --apply | remove — writes the name's row in <registry>.tenant_hosts IN THE SAME
 * TRANSACTION and refuses a name the registry gives to another tenant; a read-only run refuses the same. The registry
 * is env MASTER_DATABASE, else `yc_master`, on the server of the connection. An account that cannot read it is told
 * "denied" for a missing schema and for a forbidden one alike, so those stages stop there: run them with admin_user /
 * admin_password in front of the command (another ACCOUNT on .env's database). A removal is the one write the registry
 * never holds up. `check` compares every hosts row with its registry row and stops on nothing but a host that is
 * another tenant's there.
 *
 * NOT HERE, on purpose (Fred's hands, from the runbook): the Cloud Run env
 * var FRONT_DOOR_MODE, the Worker route, the zone Cache Rule, anything DNS.
 * The `hostname` stages are the one place this script WRITES to Cloudflare's
 * API itself (a custom hostname created or deleted), and they do it with an
 * API token of their own — never wrangler's login.
 *
 * FOUR KINDS OF HOST. An APP host (the staff app, the whole hostname routed)
 * is what the numbered runbook steps are for. A BRAND'S PUBLIC host whose
 * website lives elsewhere has only some PATHS routed to the Worker (zone
 * routes with path patterns): `host --public --brand N` writes its row,
 * `routes --host` creates the path routes that are missing (the list is lib
 * PUBLIC_ROUTE_PATHS; the Cache Rule stays by hand, its expression printed),
 * `check --host` counts it as routed when every expected route of that
 * hostname names the Worker, and `prove --host` picks its proofs by the ROLE of the host's active
 * row — for a public row it asks only paths that are routed (runbook, "A
 * brand's public host on someone else's site"). A FIRM's public host (a public
 * row with no brand and no custom hostname id) is the app on every path: the
 * WHOLE hostname goes to the Worker by a route `<host>/*` — never a Custom
 * Domain, which would replace the DNS record that is the undo — `check --host`
 * judges it as it judges a portal host and reads the Cloud Run domain mapping
 * the undo rests on (read and gone before the host is routed or proxied: a ✗
 * and a NO-GO — no undo, do not start; afterwards a ✗ that is printed and does
 * not decide; unread: a `!`), and `prove --host` shows the whole hostname, asks the
 * keyless question per address family and the landing boundary without a key,
 * and only then sends the key, to the diagnostic path alone; a row that
 * redirects to its primary (`www`) is asked by POST (runbook, "The firm's own
 * hosts (4lsg.com, www)"). Its row is not written here. A PORTAL host (role portal) is a hostname of ours
 * that serves the client portal and nothing else (routes/pageLanding.js): the
 * WHOLE hostname goes to the Worker, as an app host's does; `host --portal`
 * writes its row, `check --host` counts it as routed only when a Custom Domain
 * or a route `<host>/*` names the Worker, and `prove --host` asks only paths
 * that exist on a portal host — and before any request carries the session
 * key it reads the routes, asks the keyless question a public host is asked,
 * and holds the host to the portal's allowlist (runbook, "A portal host").
 * A portal host whose zone is NOT in our account cannot take a Custom Domain
 * or a route: its ACTIVE row is attached as a custom hostname by `hostname
 * add --adopt` (below), and from then on it is judged and proved as a client
 * hostname is — from the platform zone and the custom hostname record, and
 * with NO request carrying the session key — while the app goes on serving
 * it as a portal host.
 * A CLIENT'S OWN hostname (Cloudflare for SaaS: a custom hostname on the
 * platform zone, whose route `*` + `/*` sends every hostname of that zone to
 * the Worker) is a public row that also carries Cloudflare's id of the custom
 * hostname (`hosts.cf_custom_hostname_id`, scripts/hostsS5bCustomHostname.js).
 * Its zone is NOT in our account: `check --host` judges it from the platform
 * zone and the custom hostname record, never from path routes or a zone
 * looked up by the name's last two labels, and `prove --host` sends NO
 * request carrying the session key to it — the client's own DNS, proxy or
 * Cloudflare zone can stand in front of us (runbook, "A client's own
 * hostname (Cloudflare for SaaS)"). A row is inserted `pending` — a status
 * the app does not load — and turned active only when Cloudflare reports
 * the hostname AND its certificate active.
 * AN ADOPTED HOST (S5e) is the same kind of row reached the other way: a
 * host the app ALREADY serves — the firm's own apex and `www` — attached to
 * the platform as a custom hostname by `hostname add --adopt`, which writes
 * the id and the ADOPTION MARK (`hosts.cf_adopted_at`, UTC) into the ACTIVE
 * row in one statement, and nothing else. The mark is what tells an adopted
 * row from a client hostname that was born pending and turned on, and every
 * decision about the ROW is made from it and from nothing outside the
 * database: a row that carries it is never switched off (`hostname remove`
 * refuses it before anything else is asked; no line names `remove` for it),
 * `hostname release` is its undo (the id and the mark cleared, the row left
 * active), and a custom hostname Cloudflare does not serve yet reads
 * "attached, the tenant's DNS not pointed" — not a fault, and not proven.
 * The name's ROAD OF ITS OWN (a Cloud Run domain mapping of the service) is
 * read (directRoad) only where the question is of this moment: `--adopt` and
 * `release` both leave the row active on that road, so it must stand NOW.
 * A PORTAL row is adopted the same way and carries the same mark, with one
 * difference: it has NO road of its own and none is asked for. Nothing
 * serves its name until the tenant ADDS the DNS record, the undo is the
 * tenant deleting that record and then `hostname release`, and the released
 * row stays active and reached by nothing (switched off by hand: the
 * runbook's portal undo).
 * Until scripts/hostsS5eAdoptedAt.js has run, every stage that reads or
 * writes a client hostname's row is a NO-GO naming it.
 *
 * CONFIG: --config <path>, default <main checkout>/local/front-door.env where
 * the main checkout is the directory holding this worktree's shared .git
 * (`git rev-parse --git-common-dir`) — so a detached verify worktree finds the
 * one gitignored file without a copy. The path used is printed; there is no
 * second place it looks. Keys: CLOUDFLARE_ACCOUNT_ID (the only account the
 * Worker may go to), FRONT_DOOR_OTHER_ACCOUNT_ID (must differ; masked in
 * every line — it proves nothing by itself), WRANGLER_VERSION (exact),
 * FRONT_DOOR_APP_ZONE (the platform domain app hosts live under); for client
 * hostnames FRONT_DOOR_PLATFORM_ZONE (the zone the custom hostnames are
 * created on — a zone of its own, never the app zone), FRONT_DOOR_CNAME_TARGET
 * (default hosts.<platform zone>) and FRONT_DOOR_FALLBACK_ORIGIN (default
 * fallback.<platform zone>). The database comes from .env next to scripts/,
 * as every migration script here. THE API TOKEN of the custom-hostname calls
 * is read from the environment and from nowhere else: FRONT_DOOR_CF_API_TOKEN,
 * else CF_FULL_ACCESS_TOKEN (.env next to scripts/ is loaded for it, as for
 * the database). `zone --account other` reads FRONT_DOOR_CF_ZONE_TOKEN before
 * those two: the zone is then in the firm's own Cloudflare account
 * (FRONT_DOOR_OTHER_ACCOUNT_ID). No token reaches wrangler, any other child,
 * an argument or a line of output.
 *
 * THE WRONG-ACCOUNT GUARD is the zone: FRONT_DOOR_APP_ZONE must be a zone OF
 * the configured account (one GET; Cloudflare names the zone's account).
 * With the two ids swapped in the config file wrangler's login still lists
 * the account, and only this refuses. `check` marks it ✗; `deploy`, `secret`
 * and `rotate` ask before they change anything.
 *
 * THE SECRET (`secret`, `rotate`) — the order ref/plans.md gives: the app's
 * row first, one settings TTL, then the Worker. The wait does NOT mean every
 * instance knows the new value: lib/firmConfig answers from its cache and
 * re-reads only on a request that comes at least 60 s after that instance's
 * own last settings read — and answers that request from the old cache. A
 * first secret with no route loses nothing by that. After a ROTATION, on a
 * firm this small, the Worker's first request to an instance being judged
 * against the old cache (and so taken for a stranger's) is the expected case;
 * the origin re-reading its settings on a mismatch is what makes a rotation
 * seamless (ref/plans.md, before enforce; front-door/lib.js, SETTINGS_WAIT_S).
 * wrangler cannot read a secret back, so nothing here ever asks "does the
 * Worker have it?". Instead:
 *   - `secret` never makes a second secret: with one stored it only sends the
 *     stored one to the Worker again (the same value put twice is harmless).
 *     It is the repair for every half-finished state.
 *   - `rotate` ALWAYS sends the STORED secret to the Worker first — finishing
 *     whatever an earlier run left — and stores a new one (old into
 *     front_door_secret_prev) only when the locked row still holds exactly
 *     the value it has just sent. So what the Worker sends is the current or
 *     the previous slot at every moment, whichever step fails. Between that
 *     put and the rotation it waits 30 s (lib.js WORKER_SPREAD_WAIT_S): a
 *     Cloudflare location still running the Worker's older version may be
 *     sending the value the rotation pushes out of both slots.
 *   - a `rotate` run again within ten minutes of the last new secret makes no
 *     other one: it finishes that one. Young or old is decided once, inside
 *     the write's transaction, from the row it has locked.
 * The value lives in the row and in the Worker and nowhere else; it reaches
 * wrangler on stdin.
 *
 * WHAT WRANGLER IS GIVEN: an environment built from a short allowlist (a
 * shell CLOUDFLARE_API_TOKEN or WRANGLER_* never reaches it), its config by
 * --config (a wrangler.json anywhere above the directory would otherwise
 * outrank wrangler.toml), and a directory whose listing is checked before
 * every call (front-door/lib.js assertWorkerDir). Every --apply stage runs
 * only from a clean checkout of a commit on origin/main.
 *
 * Ctrl-C / SIGTERM / SIGHUP (a closed terminal, a dropped session): the
 * running child's process group is killed, the temp log directory removed,
 * and ONE NO-GO line says what may be half-done.
 *
 * Tests: tests/frontDoorScript.test.js, tests/frontDoorScript.mysql.test.js;
 * the real wrangler against a local stand-in for Cloudflare's API:
 * node scripts/front-door/stubRun.js
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const dns = require('dns');
const L = require('./front-door/lib');
const Z = require('./front-door/zoneExport');

const { go, noGo, Stop } = L;
const ROOT = path.join(__dirname, '..');
const WORKER_DIR = path.join(ROOT, 'cloudflare', 'front-door');
const WORKER = 'yc-front-door';
const SERVICE = { name: 'svpcac', region: 'us-east1', project: 'lsg-api-425223' };
const DIAG = '/api/readonly/front-door';
const CMD = 'node scripts/frontDoor.js';
const PUBLIC_RUNBOOK = 'runbook, "A brand\'s public host on someone else\'s site"';
// the unsubscribe page asked with a token that does not exist [src routes/unsubActions.js: an unknown token is the neutral page, 200;
// routes/pageLanding.js: on a public host a credentialed path carries X-Robots-Tag noindex] — all upper case: no real token is
const PUBLIC_UNSUB_DEAD = '/u/AAAAAAAAAAAAAAAAAAAAAA';
const PUBLIC_UNSUB_MARK = 'Email preferences';   // [src routes/unsubActions.js neutralPage: its title and its heading]
// a routed static file of a public host: asked by prove to catch a MISSING ROUTE (the brand's own answer, or one in
// Cloudflare's cache). It does not show the Cache Rule: behind a route the Worker fetches the app with no-store.
const PUBLIC_ASSET = '/theme.css';
const PORTAL_RUNBOOK = 'runbook, "A portal host"';
// What `prove` asks of a portal host besides the diagnostic route — each is the app's own answer there
// (routes/pageLanding.js portalAllowed / servePortalHost): a page and a script of public/portal, the one
// unauthenticated API read, and paths that are the staff app's everywhere else and a 404 here. The last is
// sent raw: express.static would decode it to the staff shell if the gate let it through.
const PORTAL_PAGE = '/portal/login.html';
const PORTAL_ASSET = '/portal/portal.js';
const PORTAL_BRANDING = '/api/portal/branding';
const PORTAL_404 = Object.freeze(['/login', '/index.html', '/scripts.js', '/api/version', '/api/portal-access-admin/x', '/api/portal/..%2f..%2findex.html']);
const CLIENT_RUNBOOK = 'runbook, "A client\'s own hostname (Cloudflare for SaaS)"';
const FIRM_RUNBOOK = 'runbook, "The firm\'s own hosts (4lsg.com, www)"';
// What `prove` asks of a FIRM's whole public host without a key, before any request carries one. The host is a
// landing host of the app (routes/pageLanding.js): each of FIRM_DEAD_ENDS is a DEAD END there — a 302 to the firm's
// site or a 404, `no-store` — where the staff app would answer 200 (`/` and `/login` are dead ends only while the
// firm has bound no address or page to them: a failure there says so); FIRM_OPEN is served to anybody; FIRM_ASSET is a
// file of the landing allowlist that Cloudflare caches by its extension unless the zone's Cache Rule stops it.
const FIRM_DEAD_ENDS = Object.freeze(['/', '/login', '/index.html', '/scripts.js', '/api/version']);
const FIRM_OPEN = '/api/manage-config';
const FIRM_ASSET = '/theme.css';
// the file whose answer differs by host kind: a dead end on a public host, the staff shell's script on an app host
const CROSS_HOST_PATH = '/scripts.js';
// What `prove` asks of a CLIENT hostname besides the diagnostic route, all without a key. The host is a landing
// host of the app (a public row): every path that is not on the landing allowlist, and no live page's slug, is a
// DEAD END there — a 302 to the brand's or the firm's site, or a 404, each `Cache-Control: no-store`
// [src routes/pageLanding.js deadPage, and step 4 of the host middleware] — where the staff app would answer 200.
// Each of the three carries a dot, so it can be neither a page's slug nor an address of the firm's (services/pageService.js
// SLUG_RE, PATH_RE: letters, digits and hyphens) — `/` and `/login` are NOT asked, because the firm may bind either to a
// page on the host. The first two are files the staff app serves; the third is one a portal host serves.
const CLIENT_DEAD_ENDS = Object.freeze(['/index.html', '/scripts.js', '/portal/login.html']);
// …and one path the landing allowlist serves to anybody, with no key [src routes/pageLanding.js landingAllowed: `/api/manage-config`]
const CLIENT_OPEN = '/api/manage-config';
// The API token of the custom-hostname calls: the first of these the environment holds.
const API_TOKEN_VARS = Object.freeze(['FRONT_DOOR_CF_API_TOKEN', 'CF_FULL_ACCESS_TOKEN']);
// …and the one `zone --account other` reads FIRST: a zone in the firm's own Cloudflare account may need a token of that
// account. Every token variable is masked on sight and kept from every child, whichever a stage uses.
const ZONE_TOKEN_VAR = 'FRONT_DOOR_CF_ZONE_TOKEN';
const ALL_TOKEN_VARS = Object.freeze([ZONE_TOKEN_VAR, ...API_TOKEN_VARS]);
const HOSTNAME_ACTIONS = ['add', 'status', 'remove', 'release'];
const DCV_METHODS = Object.freeze(['http', 'txt']);
const ZONE_ACCOUNTS = Object.freeze(['platform', 'other']);
const STAGES = ['check', 'status', 'deploy', 'secret', 'rotate', 'host', 'routes', 'prove', 'platform', 'hostname', 'zone'];
const UPLOAD_BYTES = 20 * 1024 * 1024;
const LOG_LIMIT = 1000;
// Not application/octet-stream: a pathless express.raw for that type, mounted by
// another route file, may buffer the body (12 MB cap) before the route sees it.
const PROOF_TYPE = 'application/vnd.yisracase.proof';
const T = { wrangler: 120000, deploy: 180000, gcloud: 60000, git: 30000, http: 20000, upload: 120000, dns: 10000 };

// ─────────────────────────────────────────────────────────────────────────────
// Arguments
// ─────────────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const a = { stage: null, action: null, apply: false, host: null, config: null, appUrl: null, allowOtherZone: false, direct: false, allowUnlanded: false, public: false, portal: false, brand: null, export: null, zone: null, proxied: null, adopt: false, apex: false, dcv: null, account: null, tenant: null };
  const rest = [...argv];
  while (rest.length) {
    const x = rest.shift();
    const val = (name) => {
      const v = rest.shift();
      if (v == null || v.startsWith('--')) throw new Stop(`${name} needs a value`);
      return v;
    };
    if (x === '--apply') a.apply = true;
    else if (x === '--direct') a.direct = true;
    else if (x === '--allow-other-zone') a.allowOtherZone = true;
    else if (x === '--allow-unlanded') a.allowUnlanded = true;
    else if (x === '--public') a.public = true;
    else if (x === '--portal') a.portal = true;
    else if (x === '--adopt') a.adopt = true;
    else if (x === '--apex') a.apex = true;
    else if (x === '--dcv') {
      a.dcv = val('--dcv');
      if (!DCV_METHODS.includes(a.dcv)) throw new Stop(`--dcv is how the certificate is validated: ${DCV_METHODS.join(' | ')} (http is the default)`);
    } else if (x === '--account') {
      a.account = val('--account');
      if (!ZONE_ACCOUNTS.includes(a.account)) throw new Stop(`--account is ${ZONE_ACCOUNTS.join(' | ')}: the platform's Cloudflare account (CLOUDFLARE_ACCOUNT_ID, the default) or the firm's own (FRONT_DOOR_OTHER_ACCOUNT_ID)`);
    } else if (x === '--brand') {
      const v = val('--brand');
      if (!/^[1-9]\d{0,8}$/.test(v)) throw new Stop('--brand is a brand id: a positive whole number');
      a.brand = Number(v);
    } else if (x === '--tenant') {
      a.tenant = val('--tenant');
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(a.tenant)) throw new Stop('--tenant is a tenant\'s slug: lower-case letters, digits and hyphens');
    } else if (x === '--host') a.host = val('--host');
    else if (x === '--config') a.config = val('--config');
    else if (x === '--app-url') a.appUrl = val('--app-url');
    else if (x === '--export') a.export = val('--export');
    else if (x === '--zone') a.zone = val('--zone');
    else if (x === '--proxied') a.proxied = val('--proxied').split(',').map((h) => h.trim()).filter(Boolean);
    else if (x.startsWith('--')) throw new Stop(`unknown argument ${x.slice(0, 40)}`);
    else if (a.stage == null) a.stage = x;
    else if (a.stage === 'hostname' && a.action == null) a.action = x;
    else throw new Stop(`one stage at a time — got a second word "${x.slice(0, 40)}"`);
  }
  if (!a.stage) throw new Stop(`name a stage: ${STAGES.join(' | ')}`);
  if (!STAGES.includes(a.stage)) throw new Stop(`unknown stage "${a.stage.slice(0, 40)}" — the stages are ${STAGES.join(' | ')}`);
  if (a.stage === 'status') a.stage = 'check';
  if (a.apply && (a.stage === 'check' || a.stage === 'prove' || a.stage === 'platform' || a.stage === 'zone')) throw new Stop(`${a.stage} is read-only and takes no --apply`);
  // `zone`: a zone's records against a saved export — its own three arguments, and none of the others
  if (a.stage !== 'zone' && (a.export != null || a.zone != null || a.proxied != null)) throw new Stop('--export, --zone and --proxied belong to zone');
  if (a.stage !== 'zone' && a.account != null) throw new Stop('--account belongs to zone');
  if (a.stage === 'zone') {
    if (!a.export) throw new Stop(`zone needs --export <file> — the saved export of the old DNS host's records, as JSON (scripts/front-door/zoneExport.js says how it is written): ${CMD} zone --export <file>`);
    if (a.host != null || a.public || a.portal || a.brand != null || a.allowOtherZone || a.direct || a.appUrl != null) throw new Stop('zone takes --export, --zone and --proxied: it reads a whole zone, not a host');
    if (a.zone != null && (!L.isHostname(a.zone) || !a.zone.includes('.'))) throw new Stop('--zone is not a lower-case DNS zone name');
    for (const h of a.proxied || []) if (!L.isHostname(h)) throw new Stop('--proxied is a comma-separated list of lower-case DNS host names (the records that are meant to be proxied; leave it out when none is)');
  }
  if (a.direct && a.stage !== 'prove') throw new Stop('--direct belongs to prove');
  // `hostname <add | status | remove | release>`: a client's own hostname. --brand names the owner at `add` and nowhere else.
  const adds = a.stage === 'hostname' && a.action === 'add';
  if ((a.adopt || a.apex || a.dcv != null) && !adds) throw new Stop('--adopt, --apex and --dcv belong to hostname add');
  if (a.adopt && a.brand != null) throw new Stop('--adopt takes no --brand: it attaches an existing row as it stands, and the row says whose host it is');
  if (a.stage === 'hostname') {
    if (!HOSTNAME_ACTIONS.includes(a.action)) throw new Stop(`hostname takes one of ${HOSTNAME_ACTIONS.join(' | ')} — as in ${CMD} hostname add --host <the client's hostname>`);
    if (a.public || a.portal || a.allowOtherZone) throw new Stop('hostname takes --host, --apply and (add only) --brand: the row says what the host is — a new client hostname is a public host, and a portal row is made by host --portal and then attached with hostname add --adopt');
    if (a.brand != null && !adds) throw new Stop('--brand goes with hostname add: afterwards the row says whose host it is');
    if (!a.host) throw new Stop('hostname needs --host <hostname>');
  }
  if ((a.public || a.brand != null) && a.stage !== 'host' && !adds) throw new Stop('--public and --brand belong to host');
  if (a.portal && a.stage !== 'host') throw new Stop('--portal belongs to host');
  if (a.portal && a.public) throw new Stop('host takes --portal or --public, not both: a host has one role');
  if (a.public && a.brand == null) throw new Stop('host --public needs --brand <id>: this stage writes a BRAND\'s public host. A firm\'s own public host is not written here — it belongs to the crossover (ref/plans.md, "Front door")');
  if (a.brand != null && !a.public && !a.portal && !adds) throw new Stop('--brand goes with --public (a brand\'s public host) or --portal (a brand\'s client portal); an app host belongs to the firm and takes no brand');
  if (a.host != null && !L.isHostname(a.host)) throw new Stop('--host is not a lower-case DNS host name (no scheme, port, path or capitals)');
  if (a.stage === 'host' && !a.host) throw new Stop('host needs --host <hostname>');
  // `routes`: the path routes of ONE host — a brand's public host on someone else's site; the row says which brand
  if (a.stage === 'routes') {
    if (!a.host) throw new Stop(`routes needs --host <a brand's public host>: ${CMD} routes --host <hostname>`);
    if (a.allowOtherZone || a.appUrl != null) throw new Stop('routes takes --host and --apply: it reads the host\'s row and its zone\'s routes, and writes nothing to the database');
  }
  if (a.stage === 'prove' && !a.host && !a.direct) throw new Stop('prove needs --host <hostname> or --direct');
  if (a.stage === 'prove' && a.host && a.direct) throw new Stop('prove takes --host or --direct, not both');
  if (a.tenant != null && (a.stage !== 'prove' || a.direct)) throw new Stop('--tenant belongs to prove --host: the tenant the origin must enter a request for that host as');
  return a;
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP with a time limit, the path sent as written, no redirect followed
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `body`: a Buffer (sent with content-length) or { stream: Readable } (sent
 * chunked). `rawPath` replaces the URL's path + query verbatim — node's
 * http.request does not normalise it, which fetch would.
 * → { status, headers, body: Buffer }; rejects on a network error or timeout.
 */
function request(url, { method = 'GET', headers = {}, body, family, timeoutMs = T.http, rawPath } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    const h = { 'user-agent': 'yc-front-door-script', ...headers };
    if (Buffer.isBuffer(body)) h['content-length'] = String(body.length);
    const req = mod.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || undefined, method,
      path: rawPath != null ? rawPath : u.pathname + u.search, headers: h, family: family || undefined,
    });
    const timer = setTimeout(() => req.destroy(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
    req.on('response', (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (d) => { size += d.length; if (size <= 4 * 1024 * 1024) chunks.push(d); });
      res.on('error', (e) => { clearTimeout(timer); reject(e); });
      res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }); });
    });
    if (body && body.stream) body.stream.pipe(req);
    else req.end(Buffer.isBuffer(body) ? body : undefined);
  });
}

const json = (r) => { try { return JSON.parse(r.body.toString('utf8')); } catch (_) { return null; } };

/**
 * One DNS question with a time limit: `servers` null = this machine's
 * resolver, else the addresses to ask directly (a zone's own nameservers).
 * → what node:dns `resolve` gives for the type; rejects with the resolver's
 * error (its `code` says which: ENODATA, ENOTFOUND, ETIMEOUT …).
 */
async function dnsAsk(servers, name, type) {
  const r = new dns.promises.Resolver({ timeout: 3000, tries: 2 });
  if (servers) r.setServers(servers);
  let timer;
  try {
    return await Promise.race([
      r.resolve(name, type),
      new Promise((_, reject) => { timer = setTimeout(() => { r.cancel(); reject(Object.assign(new Error(`no answer within ${Math.round(T.dns / 1000)} s`), { code: 'ETIMEOUT' })); }, T.dns); }),
    ]);
  } finally { clearTimeout(timer); }
}
const isLoopbackUrl = (u) => u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname);

/**
 * A rehearsal asks no real resolver: its DNS answers are FRONT_DOOR_STUB_DNS,
 * JSON `{ "<TYPE> <name>": [answers…] }`; any question not in it is "no such
 * record" (ENODATA), as a name with no record of that type answers.
 */
function stubDns(env) {
  return async (_servers, name, type) => {
    let table = {};
    try { table = JSON.parse(env.FRONT_DOOR_STUB_DNS || '{}') || {}; } catch (_) { table = {}; }
    const hit = table[`${type} ${name}`];
    if (!Array.isArray(hit)) throw Object.assign(new Error(`queryNs ENODATA ${name}`), { code: 'ENODATA' });
    return hit;
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// The context every stage runs in
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Everything a stage touches outside this process comes through `deps`, so a
 * test replaces exactly that: { env, write, runChild, request, sleep, connect }.
 */
function makeContext(args, deps = {}) {
  const env = deps.env || process.env;
  const masker = L.makeMasker();
  const rawWrite = deps.write || ((s) => process.stdout.write(s + '\n'));
  // after an interrupt has printed its verdict, nothing more is printed
  const write = (s) => { if (!live.interrupted) rawWrite(s); };
  const out = (s = '') => String(s).split('\n').forEach((l) => write(masker.mask(L.stripAnsi(l))));
  const run = deps.runChild || L.runChild;
  // what git and gcloud are given: this process's environment WITHOUT the API token of the custom-hostname calls —
  // no child needs it (wrangler gets a short list of its own, L.wranglerEnv)
  const childBase = () => { const e = { ...env }; for (const k of ALL_TOKEN_VARS) delete e[k]; return e; };
  const req = deps.request || request;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const stub = env.FRONT_DOOR_STUB === '1';
  const workerDir = deps.workerDir || WORKER_DIR;
  // an API token the environment already holds is masked before any line is written
  const maskApiTokens = (from) => { for (const k of ALL_TOKEN_VARS) if (typeof from[k] === 'string') masker.add(from[k], { label: 'api token' }); };
  maskApiTokens(env);

  // A stand-in for Cloudflare's API and a scratch database belong together
  // and to a rehearsal only; neither may leak into a real run, nor a real
  // database into a rehearsal.
  const base = env.CLOUDFLARE_API_BASE_URL || '';
  if (stub) {
    if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(base)) throw new Stop('FRONT_DOOR_STUB=1 needs CLOUDFLARE_API_BASE_URL on http://127.0.0.1:<port>/');
    if (!env.FRONT_DOOR_TEST_DB_URL) throw new Stop('FRONT_DOOR_STUB=1 needs FRONT_DOOR_TEST_DB_URL — a rehearsal never opens the real database');
    L.assertTestUrl(env.FRONT_DOOR_TEST_DB_URL);
  } else {
    if (base) throw new Stop('CLOUDFLARE_API_BASE_URL is set in the environment — wrangler would talk to something that is not Cloudflare; unset it');
    if (env.FRONT_DOOR_TEST_DB_URL) throw new Stop('FRONT_DOOR_TEST_DB_URL is set without FRONT_DOOR_STUB=1 — unset it');
    if (args.allowUnlanded) throw new Stop('--allow-unlanded is for the rehearsal against the stand-in API only');
  }

  const ctx = {
    args, env, out, masker, run, req, sleep, stub, cfg: null, configPath: null, conn: null, dns: deps.dns || (stub ? stubDns(env) : dnsAsk),
    uploadBytes: deps.uploadBytes || UPLOAD_BYTES, tmpDirs: new Set(), inFlight: null, workerDir,
  };

  ctx.git = async (gitArgs) => {
    const r = await run('git', ['-C', ROOT, ...gitArgs], { env: childBase(), timeoutMs: T.git });
    return { ok: r.code === 0 && !r.timedOut, text: r.stdout.trim(), r };
  };

  ctx.loadConfig = async () => {
    if (ctx.cfg) return ctx.cfg;
    let file = args.config;
    if (!file) {
      const g = await ctx.git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
      if (!g.ok || !g.text) throw new Stop('cannot find the main checkout (git rev-parse --git-common-dir failed) — pass --config <path to front-door.env>');
      file = path.join(path.dirname(g.text), 'local', 'front-door.env');
    }
    ctx.configPath = path.resolve(file);
    let cfg;
    try { cfg = L.loadConfig(ctx.configPath); } catch (e) { throw new Stop(e.message); }
    masker.add(cfg.account, { label: 'account', tail: 4 });
    masker.add(cfg.other, { label: 'other account', tail: 4 });
    ctx.cfg = cfg;
    return cfg;
  };

  /** The pinned wrangler, in the Worker's directory, never interactive. */
  ctx.wrangler = async (wArgs, { input, timeoutMs = T.wrangler, show = false } = {}) => {
    const cfg = await ctx.loadConfig();
    // at the moment it has to hold: the directory wrangler is about to read
    L.assertWorkerDir(workerDir);
    const logDir = fs.mkdtempSync(path.join(env.TMPDIR || os.tmpdir(), 'yc-front-door-wlog-'));
    ctx.tmpDirs.add(logDir);
    const childEnv = L.wranglerEnv(env, { account: cfg.account, logDir, rehearsal: stub });
    const filter = show ? masker.lines((l) => { const t = L.stripAnsi(l).trimEnd(); if (t.trim()) write(masker.mask('    │ ' + t)); }) : null;
    ctx.inFlight = wArgs.join(' ');
    let r;
    try {
      // --config: without it wrangler looks for wrangler.json, then .jsonc, then
      // .toml, each in this directory AND every directory above it
      r = await run('npx', ['--yes', `wrangler@${cfg.version}`, '--config', path.join(workerDir, 'wrangler.toml'), ...wArgs], {
        env: childEnv, cwd: workerDir, input: input == null ? '' : input, timeoutMs,
        onChunk: filter ? (_s, d) => filter.push(d) : undefined,
      });
    } finally {
      ctx.inFlight = null;
      fs.rmSync(logDir, { recursive: true, force: true });
      ctx.tmpDirs.delete(logDir);
    }
    if (filter) filter.end();
    r.text = L.stripAnsi(r.stdout + '\n' + r.stderr);
    r.ok = r.code === 0 && !r.timedOut;
    r.notFound = /\[code: 10007\]|\[code: 10090\]|Worker "[^"]+" not found|does not exist on your account/.test(r.text);
    return r;
  };

  /** Why a child failed, safe to print: its last lines, masked. */
  ctx.why = (r) => {
    if (r.timedOut) return `no answer within ${Math.round(r.ms / 1000)} s (killed)`;
    if (r.error) return `could not start: ${r.error}`;
    const tail = L.stripAnsi(r.stdout + '\n' + r.stderr).split('\n').map((l) => l.trim()).filter((l) => l && !/Logs were written|If you think this is a bug|^[─━]+$/.test(l)).slice(-3).join(' / ');
    return masker.mask(`exit ${r.code}${tail ? `: ${tail.slice(0, 400)}` : ''}`);
  };

  ctx.gcloud = async (gArgs, { timeoutMs = T.gcloud } = {}) => {
    const r = await run('gcloud', gArgs, { env: { ...childBase(), CLOUDSDK_CORE_DISABLE_PROMPTS: '1' }, timeoutMs });
    r.ok = r.code === 0 && !r.timedOut;
    return r;
  };

  /** The Cloud Run service as gcloud describes it (read-only), or { error }. */
  ctx.service = async () => {
    if (ctx._service) return ctx._service;
    if (stub) {
      const url = env.FRONT_DOOR_STUB_ORIGIN_URL || '';
      masker.add(url, { label: 'origin' });
      ctx._service = { stub: true, url, urls: [url], env: {} };
      return ctx._service;
    }
    const r = await ctx.gcloud(['run', 'services', 'describe', SERVICE.name, '--region', SERVICE.region, '--project', SERVICE.project, '--format=json']);
    if (!r.ok) { ctx._service = { error: ctx.why(r) }; return ctx._service; }
    let j;
    try { j = JSON.parse(r.stdout); } catch (_) { ctx._service = { error: 'gcloud did not answer JSON' }; return ctx._service; }
    const url = (j.status && j.status.url) || '';
    let urls = [];
    try { urls = JSON.parse(((j.metadata || {}).annotations || {})['run.googleapis.com/urls'] || '[]'); } catch (_) { /* older services have none */ }
    for (const u of [url, ...urls]) {
      masker.add(u, { label: 'origin' });
      try { masker.add(new URL(u).host, { label: 'origin' }); } catch (_) { /* not a URL */ }
    }
    const c = (((j.spec || {}).template || {}).spec || {}).containers || [];
    const envList = (c[0] && c[0].env) || [];
    ctx._service = { url, urls, env: Object.fromEntries(envList.map((e) => [e.name, e.value == null ? '(from a secret)' : e.value])) };
    return ctx._service;
  };

  /**
   * Is gcloud's `beta` component installed? Domain mappings are read with `gcloud beta run domain-mappings`, and a
   * gcloud asked for a command group it lacks INSTALLS it — by itself when prompts are off, as they are for every
   * child here (CLOUDSDK_CORE_DISABLE_PROMPTS=1, so that no stage ever waits on a question). So the component is
   * looked up first, with a command that is local and installs nothing; `beta` is never run on a guess.
   * → { ok: true } | { missing: true } | { error }
   *   [gcloud info --format=json(installation.components): an object keyed by component id — read on this machine
   *    2026-12-16, Google Cloud SDK 573.0.0: { beta, bq, core, gcloud-crc32c, gsutil }]
   */
  ctx.gcloudBeta = async () => {
    if (ctx._gcloudBeta) return ctx._gcloudBeta;
    const r = await ctx.gcloud(['info', '--format=json(installation.components)']);
    let comps = null;
    if (r.ok) { try { comps = JSON.parse(r.stdout).installation.components; } catch (_) { /* below */ } }
    if (!r.ok) ctx._gcloudBeta = { error: `gcloud: ${ctx.why(r)}` };
    else if (!comps || typeof comps !== 'object' || Array.isArray(comps) || !Object.keys(comps).includes('core')) ctx._gcloudBeta = { error: 'gcloud info did not list its installed components' };
    else ctx._gcloudBeta = Object.keys(comps).includes('beta') ? { ok: true } : { missing: true };
    return ctx._gcloudBeta;
  };

  /**
   * The Cloud Run domain mapping of `host` (read-only): the name's own road to the app — what a firm's public host
   * goes back to when its DNS record is put back, the undo.
   * → { exists: true, ready, cert, route } | { missing: true } | { error } | { skipped }
   *   [gcloud beta run domain-mappings describe: a Knative DomainMapping — spec.routeName (the service),
   *    status.conditions[] { type: Ready | CertificateProvisioned | DomainRoutable, status: 'True' | … }; the live
   *    mappings of the service read so on 2026-12-16, all three True. A mapping that does not exist answers
   *    "NOT_FOUND: Resource '<host>' of kind 'DOMAIN_MAPPING' in region … does not exist" (read the same day)]
   * "Missing" is ONLY that answer, naming this host and that kind: any other failure — a project, a region or a
   * service that was "not found", a login, a timeout — is "unread", never "there is none".
   */
  ctx.domainMapping = async (host) => {
    if (stub) return { skipped: 'a rehearsal asks gcloud nothing' };
    const beta = await ctx.gcloudBeta();
    if (beta.missing) return { error: 'gcloud\'s beta component is not installed — install it once, by hand: gcloud components install beta (this script never installs it, and never runs `gcloud beta` without it)' };
    if (beta.error) return { error: `whether gcloud's beta component is installed was not read, so the mapping was not asked (${beta.error})` };
    const r = await ctx.gcloud(['beta', 'run', 'domain-mappings', 'describe', '--domain', host, '--region', SERVICE.region, '--project', SERVICE.project, '--format=json']);
    if (!r.ok) {
      const text = `${r.stdout}\n${r.stderr}`;
      if (!r.timedOut && !r.error && /NOT_FOUND/.test(text) && text.includes(`Resource '${host}' of kind 'DOMAIN_MAPPING'`) && /does not exist/.test(text)) return { missing: true };
      return { error: `gcloud: ${ctx.why(r)}` };
    }
    let j = null;
    try { j = JSON.parse(r.stdout); } catch (_) { /* below */ }
    const conds = j && j.status && Array.isArray(j.status.conditions) ? j.status.conditions : null;
    if (!conds) return { error: 'gcloud did not answer a domain mapping with status.conditions' };
    const is = (t) => conds.some((c) => c && c.type === t && String(c.status) === 'True');
    return { exists: true, ready: is('Ready'), cert: is('CertificateProvisioned'), route: (j.spec && j.spec.routeName) || null };
  };

  /** Cloudflare's API, GET only, with wrangler's own token. → { status, body } | { error } */
  ctx.cfGet = async (apiPath) => {
    if (!ctx._token) {
      const r = await ctx.wrangler(['auth', 'token', '--json']);
      let tok = null;
      try { tok = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))).token; } catch (_) { /* below */ }
      if (!r.ok || typeof tok !== 'string' || !tok) return { error: 'wrangler gave no token to read with' };
      masker.add(tok, { label: 'token' });
      ctx._token = tok;
    }
    const baseUrl = stub ? base : 'https://api.cloudflare.com/client/v4';
    try {
      const r = await req(baseUrl.replace(/\/$/, '') + apiPath, { headers: { authorization: 'Bearer ' + ctx._token } });
      return { status: r.status, body: json(r) };
    } catch (e) {
      return { error: e.message };
    }
  };

  /**
   * The API token of the custom-hostname calls — the first of API_TOKEN_VARS
   * the environment holds; .env next to scripts/ is loaded for it, as for the
   * database (never in a rehearsal, never under a test's own env). Masked on
   * sight; a stage that needs it and finds none stops, naming both variables.
   */
  ctx.apiToken = (what = 'Cloudflare\'s custom-hostname API', perm = 'a token with "SSL and Certificates: Edit" on the platform zone', { first = null } = {}) => {
    if (ctx._apiToken) return ctx._apiToken;
    if (!stub && !deps.env) { require('dotenv').config({ path: path.join(ROOT, '.env') }); maskApiTokens(env); }
    // `first`: a variable this stage reads before the two every stage knows (zone --account other: ZONE_TOKEN_VAR)
    const vars = first ? [first, ...API_TOKEN_VARS] : API_TOKEN_VARS;
    const name = vars.find((k) => typeof env[k] === 'string' && env[k].trim());
    if (!name) throw new Stop(`this stage calls ${what} and found no API token: set ${vars[0]} in the environment, or ${vars.slice(1).join(', or ')} (the .env next to scripts/ is read for it) — ${perm}. Nothing was sent`);
    // a rehearsal sends everything over plain HTTP to this machine: it takes only a token of the tests' fake shape,
    // so a REAL token exported in the shell is never put on that wire — the one in use, and the zone's own if one is set
    for (const k of [...new Set([name, ZONE_TOKEN_VAR])]) {
      if (stub && typeof env[k] === 'string' && env[k].trim() && !/^stub-[A-Za-z0-9-]{8,80}$/.test(env[k].trim())) throw new Stop(`a rehearsal (FRONT_DOOR_STUB=1) uses a fake API token (stub-…): ${k} holds something else, and a real token is never sent to a stand-in. Nothing was sent`);
    }
    ctx._apiToken = env[name].trim();
    ctx.apiTokenVar = name;
    masker.add(ctx._apiToken, { label: 'api token' });
    return ctx._apiToken;
  };

  /**
   * Cloudflare's API with the API TOKEN — every custom-hostname call, reads
   * and writes; never wrangler's login. One time limit on each call.
   * → { status, body } | { error }
   */
  ctx.cfApi = async (method, apiPath, bodyObj) => {
    const tok = ctx.apiToken();
    const baseUrl = stub ? base : 'https://api.cloudflare.com/client/v4';
    const timeoutMs = stub && Number(env.FRONT_DOOR_STUB_HTTP_MS) > 0 ? Number(env.FRONT_DOOR_STUB_HTTP_MS) : T.http;
    try {
      const r = await req(baseUrl.replace(/\/$/, '') + apiPath, {
        method, timeoutMs, headers: { authorization: 'Bearer ' + tok, ...(bodyObj ? { 'content-type': 'application/json' } : {}) },
        body: bodyObj ? Buffer.from(JSON.stringify(bodyObj)) : undefined,
      });
      return { status: r.status, body: json(r) };
    } catch (e) {
      return { error: e.message };
    }
  };

  ctx.db = async () => {
    if (ctx.conn) return ctx.conn;
    if (deps.connect) { ctx.conn = await deps.connect(); ctx.ownConnection = true; return ctx.conn; }
    const mysql = require('mysql2');
    if (stub) {
      ctx.conn = mysql.createConnection({ uri: env.FRONT_DOOR_TEST_DB_URL, timezone: 'Z', connectTimeout: 15000 }).promise();
      ctx.dbLabel = `the scratch database ${L.TEST_DB}`;
    } else {
      require('dotenv').config({ path: path.join(ROOT, '.env') });
      const { ensureSqlProxy } = require('./ensure-sql-proxy');
      const proxy = await ensureSqlProxy();
      if (proxy.status === 'failed') throw new Stop(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      for (const k of ['host', 'user', 'password', 'database']) {
        if (!process.env[k]) throw new Stop(`missing env var "${k}" (is .env present next to scripts/?)`);
      }
      masker.add(process.env.password, { label: 'db password' });
      maskApiTokens(process.env);          // .env holds the API token too: masked from the moment it is in memory
      // admin_user / admin_password: another ACCOUNT on the same server and database — the one that can read and
      // write the tenant registry, which the app's own account cannot. Host and database are the environment's:
      // .env's, unless a variable was set before the run (dotenv does not replace one) — `database=<schema>` is how
      // prove is pointed at another tenant's hosts table (the usage header).
      const admin = process.env.admin_user ? String(process.env.admin_user) : null;
      if (admin && process.env.admin_password === undefined) throw new Stop('admin_user is set without admin_password — set both, or neither');
      if (!admin && process.env.admin_password !== undefined) throw new Stop('admin_password is set without admin_user — set both, or neither');
      if (admin) masker.add(process.env.admin_password, { label: 'admin db password' });
      ctx.conn = mysql.createConnection({
        host: process.env.host, user: admin || process.env.user, password: admin ? process.env.admin_password : process.env.password,
        database: process.env.database, timezone: 'Z', connectTimeout: 15000,
      }).promise();
      // never the schema's name: these lines are pasted into shared places. Nor "of .env": the environment may have named another
      ctx.dbLabel = admin ? 'the database the environment names (production; .env unless set before the run), as the admin_user account' : 'the database the environment names (production; .env unless set before the run)';
    }
    await ctx.conn.query('SET SESSION max_execution_time = 15000');   // SELECTs only
    await L.sessionSetup(ctx.conn);
    return ctx.conn;
  };

  ctx.close = async () => {
    if (ctx.conn && !deps.connect) await ctx.conn.end().catch(() => {});
    ctx.conn = null;
  };

  /**
   * The app's own URL: the app_url row of the database the script is
   * connected to — the only place it comes from. `--app-url` may repeat it
   * and is refused when it says anything else: `prove` sends a session key
   * there. In a rehearsal it is FRONT_DOOR_STUB_APP_URL, and must be loopback.
   */
  ctx.appUrl = async () => {
    if (ctx._appUrl) return ctx._appUrl;
    const originOf = (u) => { try { return new URL(u); } catch (_) { return null; } };
    let parsed;
    if (stub) {
      parsed = originOf(env.FRONT_DOOR_STUB_APP_URL || '');
      if (!parsed || !isLoopbackUrl(parsed)) throw new Stop('a rehearsal talks to this machine only: FRONT_DOOR_STUB_APP_URL must be http on 127.0.0.1 or localhost');
    } else {
      const conn = await ctx.db();
      const [rows] = await conn.query("SELECT `value` AS v FROM app_settings WHERE `key` = 'app_url'");
      parsed = originOf(rows[0] && rows[0].v ? String(rows[0].v).trim() : '');
      if (!parsed) throw new Stop('the app URL is not known: the app_url row is empty or not a URL');
      if (parsed.protocol !== 'https:') throw new Stop('the app URL (the app_url row) must be https');
    }
    if (args.appUrl) {
      const given = originOf(args.appUrl);
      if (!given || given.origin !== parsed.origin) throw new Stop('--app-url is not the app this database names in its app_url row — nothing was sent there. Leave --app-url out');
    }
    ctx._appUrl = parsed.origin;
    return ctx._appUrl;
  };

  return ctx;
}

// ─────────────────────────────────────────────────────────────────────────────
// Facts several stages read
// ─────────────────────────────────────────────────────────────────────────────

/** wrangler runs, is the pinned version, and its login lists the one account. Throws Stop. */
async function assertWrangler(ctx) {
  const cfg = await ctx.loadConfig();
  const v = await ctx.wrangler(['--version']);
  const got = (/(\d+\.\d+\.\d+)/.exec(v.stdout) || [])[1];
  if (!v.ok || got !== cfg.version) throw new Stop(`wrangler@${cfg.version} did not run as that version (${v.ok ? `it says ${got || 'nothing'}` : ctx.why(v)})`);
  const w = await ctx.wrangler(['whoami', '--json']);
  let who = null;
  try { who = JSON.parse(w.stdout.slice(w.stdout.indexOf('{'))); } catch (_) { /* below */ }
  if (!w.ok || !who || who.loggedIn !== true) throw new Stop(`wrangler is not logged in (${w.ok ? 'whoami says so' : ctx.why(w)}) — run \`npx wrangler@${cfg.version} login\` in a terminal`);
  const ids = (who.accounts || []).map((a) => String(a.id).toLowerCase());
  if (!ids.includes(cfg.account)) throw new Stop(`wrangler's login does not list the configured account (${ctx.masker.mask(cfg.account)}) — it lists ${ids.length} other(s)`);
  const toml = fs.readFileSync(path.join(ctx.workerDir, 'wrangler.toml'), 'utf8');
  if (/^\s*account_id\s*=/m.test(toml)) throw new Stop('cloudflare/front-door/wrangler.toml names an account_id — the account comes from the config file only');
  if (/^\s*(routes?|\[\[routes\]\])\s*=?/m.test(toml)) throw new Stop('cloudflare/front-door/wrangler.toml names a route — routes are added per host by hand; wrangler would REPLACE every route of the Worker with the file\'s');
  if (!/^\s*workers_dev\s*=\s*false\s*$/m.test(toml) || !/^\s*preview_urls\s*=\s*false\s*$/m.test(toml)) throw new Stop('cloudflare/front-door/wrangler.toml must say workers_dev = false and preview_urls = false');
  return { version: got, accounts: ids.length, authType: who.authType || 'unknown' };
}

/**
 * What runs is what landed: a clean checkout of a commit on origin/main.
 * Every --apply stage calls this before it changes anything (the script and
 * the Worker's directory are part of that tree). → the short HEAD. Throws Stop.
 */
async function assertLandedTree(ctx, what) {
  const head = await ctx.git(['rev-parse', '--short', 'HEAD']);
  if (!head.ok) throw new Stop('git rev-parse failed — is this a checkout?');
  if (ctx.stub && ctx.args.allowUnlanded) {
    ctx.out(`  ! ${head.text}: not checked against git (--allow-unlanded, rehearsal only)`);
    return head.text;
  }
  // wrangler leaves a build directory behind (.wrangler/); it is not part of the tree
  const dirty = await ctx.git(['status', '--porcelain', '--', '.', ':(exclude)cloudflare/front-door/.wrangler']);
  if (!dirty.ok) throw new Stop('git status failed');
  if (dirty.text) throw new Stop(`this checkout (${head.text}) has uncommitted changes — ${what} only from a clean checkout of a landed commit; nothing was changed`);
  const f = await ctx.git(['fetch', '--quiet', 'origin', 'main']);
  if (!f.ok) throw new Stop('git fetch origin main failed — cannot tell whether this commit is on main; nothing was changed');
  // the remote-tracking ref by its full name: a local branch or tag named origin/main cannot stand in for it
  const anc = await ctx.git(['merge-base', '--is-ancestor', 'HEAD', 'refs/remotes/origin/main']);
  if (!anc.ok) throw new Stop(`this checkout (${head.text}) is not on origin/main — ${what} only what has landed; nothing was changed`);
  ctx.out(`  ✓ a clean checkout of ${head.text}, which is on origin/main`);
  return head.text;
}

/**
 * The wrong-account guard: FRONT_DOOR_APP_ZONE is a zone OF the configured
 * account. One read-only GET, asked for by name and account, and the answer's
 * own `account.id` compared too. wrangler's login listing the account proves
 * nothing (it lists every account of the login): with the two ids swapped in
 * the config file this is the only thing that differs.
 * → { ok: true } | { ok: false, why }   (why is safe to print)
 */
async function accountZone(ctx) {
  const cfg = await ctx.loadConfig();
  if (!cfg.zone) return { ok: false, why: `FRONT_DOOR_APP_ZONE is not in ${ctx.configPath} — without it nothing shows that the configured account is the right one; add the line FRONT_DOOR_APP_ZONE=<the platform domain app hosts live under>` };
  const z = await ctx.cfGet(`/zones?name=${encodeURIComponent(cfg.zone)}&account.id=${cfg.account}`);
  if (z.error || !z.body || z.body.success !== true || !Array.isArray(z.body.result)) {
    return { ok: false, why: `Cloudflare did not say whether the zone ${cfg.zone} is in the configured account (${z.error || 'HTTP ' + z.status})` };
  }
  const hit = z.body.result.filter((r) => r && r.name === cfg.zone);
  if (!hit.length) return { ok: false, why: `the zone ${cfg.zone} is NOT a zone of the configured account (${cfg.account}) — CLOUDFLARE_ACCOUNT_ID in ${ctx.configPath} names the wrong account` };
  if (String((hit[0].account || {}).id || '').toLowerCase() !== cfg.account) {
    return { ok: false, why: `Cloudflare lists the zone ${cfg.zone} under another account than the configured one (${cfg.account})` };
  }
  return { ok: true };
}

/** The guard as a precondition of a stage that changes something. Throws Stop. */
async function assertAccountZone(ctx) {
  const az = await accountZone(ctx);
  if (!az.ok) throw new Stop(`${az.why} — nothing was changed`);
  ctx.out(`  ✓ the zone ${ctx.cfg.zone} is a zone of the configured account`);
}

/** → { deployed: false } | { deployed: true, secrets: [names], versions: n } ; throws Stop when it cannot tell. */
async function workerState(ctx) {
  const s = await ctx.wrangler(['secret', 'list', '--format', 'json']);
  if (!s.ok) {
    if (s.notFound) return { deployed: false, secrets: [] };
    throw new Stop(`could not ask Cloudflare whether the Worker exists (${ctx.why(s)})`);
  }
  let names;
  try { names = JSON.parse(s.stdout.slice(s.stdout.indexOf('['))).map((x) => x.name); } catch (_) {
    throw new Stop('wrangler secret list did not answer JSON');
  }
  return { deployed: true, secrets: names };
}

/**
 * A list answer whose own `result_info` says there is more than it returned
 * (total_count above the rows, or more than one page): NOT the whole list, so
 * not a list that was read — a route or a Custom Domain on the part not
 * returned would be judged absent. → why (text) | ''
 */
function listCutShort(body) {
  const info = body && body.result_info;
  if (!info || typeof info !== 'object') return '';
  const n = body.result.length;
  if (Number(info.total_count) > n) return `the answer holds ${n} of ${Number(info.total_count)} — a part of a list is not the list`;
  if (Number(info.total_pages) > 1) return `the answer is page 1 of ${Number(info.total_pages)} — a part of a list is not the list`;
  return '';
}

/**
 * Routes of the zone, the Custom Domains of `host` (or of the zone when no
 * host is asked about), and the Worker's workers.dev switch — by API GET.
 * A Custom Domain makes the Worker the origin of the whole hostname; it is the
 * other way a host reaches the Worker, and no zone route lists it.
 */
async function cloudflareTriggers(ctx, host) {
  const cfg = await ctx.loadConfig();
  // zoneNotOurs: true ONLY when Cloudflare answered the account-filtered question with an empty list — never for a
  // zone it returned under another account or under none, and never for a list that was not read
  const res = { zone: null, routes: null, domains: null, subdomain: null, notes: [], zoneNotOurs: false };
  const sub = await ctx.cfGet(`/accounts/${cfg.account}/workers/scripts/${WORKER}/subdomain`);
  if (sub.error || !sub.body) res.notes.push(`workers.dev state unread (${sub.error || 'HTTP ' + sub.status})`);
  else if (sub.body.success) res.subdomain = { enabled: !!sub.body.result.enabled, previews: !!sub.body.result.previews_enabled };
  const zoneName = cfg.zone && host && L.isUnderZone(host, cfg.zone) ? cfg.zone : (host ? host.split('.').slice(-2).join('.') : cfg.zone);
  if (!zoneName) { res.notes.push('no zone to look in (FRONT_DOOR_APP_ZONE unset)'); return res; }
  const z = await ctx.cfGet(`/zones?name=${encodeURIComponent(zoneName)}&account.id=${cfg.account}`);
  if (z.error || !z.body || !z.body.success || !Array.isArray(z.body.result)) { res.notes.push(`zone ${zoneName} unread (${z.error || 'HTTP ' + z.status})`); return res; }
  if (!z.body.result.length) { res.zoneNotOurs = true; res.notes.push(`zone ${zoneName} is not in the configured account`); return res; }
  // [docs 2026-12-10, List Zones: result[].name, result[].status = initializing | pending | active | moved]
  const zr = z.body.result.find((x) => x && x.name === zoneName);
  if (!zr) { res.notes.push(`zone ${zoneName} unread (Cloudflare answered with another zone's name)`); return res; }
  // the answer's own account, as accountZone compares it: the `account.id` filter of the request is not proof
  if (String((zr.account || {}).id || '').toLowerCase() !== cfg.account) { res.notes.push(`zone ${zoneName} is not in the configured account (Cloudflare lists it under another account, or under none)`); return res; }
  if (zr.status !== 'active') { res.notes.push(`zone ${zoneName} is "${String(zr.status).slice(0, 20)}" at Cloudflare, not active — its routes do nothing, so nothing of it counts as read`); return res; }
  res.zone = { name: zoneName, id: zr.id, plan: (zr.plan || {}).name || null };
  // [docs 2026-12-09: GET /accounts/:id/workers/domains, filters hostname / zone_id; result[].hostname / .service]
  const dm = await ctx.cfGet(`/accounts/${cfg.account}/workers/domains?${host ? `hostname=${encodeURIComponent(host)}` : `zone_id=${res.zone.id}`}`);
  if (dm.error || !dm.body || !dm.body.success || !Array.isArray(dm.body.result)) res.notes.push(`custom domains of ${zoneName} unread (${dm.error || 'HTTP ' + dm.status})`);
  else if (listCutShort(dm.body)) res.notes.push(`custom domains of ${zoneName} unread (${listCutShort(dm.body)})`);
  else res.domains = dm.body.result.map((x) => ({ hostname: String(x.hostname || '').toLowerCase(), service: x.service || null }));
  const r = await ctx.cfGet(`/zones/${res.zone.id}/workers/routes`);
  if (r.error || !r.body || !r.body.success || !Array.isArray(r.body.result)) { res.notes.push(`routes of ${zoneName} unread (${r.error || 'HTTP ' + r.status})`); return res; }
  if (listCutShort(r.body)) { res.notes.push(`routes of ${zoneName} unread (${listCutShort(r.body)})`); return res; }
  // failOpen only when the answer carries it as a boolean [docs 2026-12-20, changelog 2025-04-15: a route's result holds
  // request_limit_fail_open]; UNVERIFIED that the LIST carries it — a route without it is "not said", never "closed"
  res.routes = r.body.result.map((x) => ({ pattern: x.pattern, script: x.script || null, ...(x && typeof x.request_limit_fail_open === 'boolean' ? { failOpen: x.request_limit_fail_open } : {}) }));
  return res;
}

/**
 * The primary of a public row's own group, as the app picks it [src lib/publicHosts.js: SELECT … ORDER BY
 * (brand_id IS NULL) DESC, is_primary DESC, id; leader(brand) = the first row of that brand]. `hosts` = L.readHosts.
 * → the hostname, or null when the group has no active public row. Pure.
 */
function groupPrimary(hosts, row) {
  const same = (a, b) => (a == null ? b == null : b != null && Number(a) === Number(b));
  const group = (hosts || []).filter((h) => h.status === 'active' && L.roleOf(h) === 'public' && same(h.brand_id, row.brand_id))
    .sort((a, b) => Number(b.is_primary) - Number(a.is_primary) || Number(a.id) - Number(b.id));
  return group.length ? group[0].hostname : null;
}

/** Does the app answer a GET on this public row's host with a redirect to its primary? [src lib/publicHosts.js redirectsToPrimary] Pure. */
function redirectsToPrimary(hosts, row) {
  if (!row || Number(row.redirect_to_primary) !== 1) return false;
  const p = groupPrimary(hosts, row);
  return p != null && p !== row.hostname;
}

/** The routes whose pattern covers `host` — an exact host or a leading wildcard (lib routeCoversHost). */
const routesFor = (routes, host) => (routes || []).filter((r) => L.routeCoversHost(r.pattern, host));

/**
 * Who answers the WHOLE of an app or a portal host, from Cloudflare's lists. Pure.
 *   whole         routes naming the Worker that take every https request of the host (`<host>/*`, or a wildcard hostname's `/*`)
 *   exact         one of them is the host's own `<host>/*`
 *   part          routes naming the Worker that take only some of the host's paths
 *   wins / loses  routes covering the host, on any path, that name another Worker or none: `loses` are the ones our exact
 *                 `<host>/*` is known to outrank (lib exactRouteOutranks); every other is not known to lose
 *   domain        the host is a Custom Domain of the Worker;  otherDomains  Custom Domains of the host naming anything else
 */
function wholeHostState(routes, domains, host) {
  const mine = host ? routesFor(routes, host) : [];
  const whole = mine.filter((r) => r.script === WORKER && L.routeCoversWholeHost(r.pattern, host));
  // "exact" is our `<host>/*` written with no scheme: one with https:// leaves http to whatever else covers the host.
  const exact = whole.some((r) => { const s = L.routeSplit(r.pattern); return s.scheme === '' && s.host === host; });
  // Somebody else's routes are read with the OVER-matching reader (every doubt is a yes: a port, a trailing dot,
  // a scheme we do not know, a pattern that cannot be read) — routesFor's strict reader would not see those at all.
  const foreign = host ? (routes || []).filter((r) => r.script !== WORKER && L.routeMightTake(r.pattern, host, '/')) : [];
  const loses = exact ? foreign.filter((r) => L.exactRouteOutranks(r.pattern)) : [];
  const dmine = host ? (domains || []).filter((d) => d.hostname === host) : [];
  return {
    whole, exact, loses, wins: foreign.filter((r) => !loses.includes(r)), part: mine.filter((r) => r.script === WORKER && !whole.includes(r)),
    domain: dmine.some((d) => d.service === WORKER), otherDomains: dmine.filter((d) => d.service !== WORKER),
  };
}

/**
 * The routes covering a PUBLIC host, sorted by what they mean there. Pure.
 *   ours       an expected path route (lib PUBLIC_ROUTE_PATHS) naming the Worker
 *   foreign    an expected path route naming another Worker or none — to repoint
 *   extraOurs  any other covering route naming the Worker: `<host>/*`, the root,
 *              a wildcard hostname, a wider path — pages of the brand's own site
 *   overlap    not ours, not expected, but matching URLs an expected route matches
 *   other      everything else: the brand's own business
 *   missing    the expected paths no route of which names the Worker
 */
function publicRouteState(routes, host) {
  const st = { ours: [], foreign: [], extraOurs: [], overlap: [], other: [] };
  for (const r of routesFor(routes, host)) {
    const path = L.expectedPublicRoute(r.pattern, host);
    if (path) (r.script === WORKER ? st.ours : st.foreign).push({ ...r, path });
    else if (r.script === WORKER) st.extraOurs.push(r);
    else (L.PUBLIC_ROUTE_PATHS.some((p) => L.routePathsOverlap(L.routeSplit(r.pattern).path, p)) ? st.overlap : st.other).push(r);
  }
  st.missing = L.PUBLIC_ROUTE_PATHS.filter((p) => !st.ours.some((r) => r.path === p));
  return st;
}

/**
 * What `check` says comes next, from the facts it gathered. Pure.
 * st: { accountProven, host, worker: { deployed }, secretSet, workerReady, mode, hosts, routed, log: { unread, incomplete } }
 */
function nextStep(st) {
  const hostArg = st.host || '<hostname>';
  if (st.accountProven !== true) return noGo('the platform zone was not shown to be a zone of the configured account — no stage runs until it is (the "account guard" line).');
  if (!st.worker || !st.worker.deployed) return go('ready for the deploy stage (the Worker does not exist yet).', `${CMD} deploy --apply`);
  if (!st.secretSet || !st.workerReady) return go('ready for the secret stage.', `${CMD} secret --apply`);
  if (st.mode == null) return go('the Worker and the secret are in place; the mode could not be read (gcloud).', 'log gcloud in and run check again');
  if (st.mode === 'off') {
    // `accept` is decided on what mode off logged; an unread log is not "nothing logged"
    if (st.log && st.log.unread) return noGo(`the Worker and the secret are in place and the app runs mode off, but the off-mode log was not read (${st.log.unread}). Runbook step 4 (accept) waits on that log: put it right and run ${CMD} check again.`);
    if (st.log && st.log.incomplete) return noGo(`the Worker and the secret are in place and the app runs mode off, but the off-mode log is incomplete (${st.log.incomplete}). Runbook step 4 (accept) waits on a complete log: find what sends those headers (the pairs that were logged are above), then run ${CMD} check again.`);
    return go('the Worker and the secret are in place; the app still runs mode off.', `Fred: runbook step 4 (FRONT_DOOR_MODE=accept on the service), then ${CMD} check`);
  }
  const row = (st.hosts || []).find((h) => h.status === 'active' && h.hostname === hostArg);
  const role = row ? L.roleOf(row) : null;
  // a client hostname whose row is still pending: not a host of the app, and not "no row yet"
  if (!row && st.clientPending) return go(`mode ${st.mode}; ${hostArg} is a PENDING client hostname — Cloudflare had not reported it ready when its row was last written, and the app does not serve it.`, `${CMD} hostname status --host ${hostArg}`);
  if (row && !L.HOST_ROLES.includes(role)) return noGo(`the hosts row of ${hostArg} has role '${String(row.role).slice(0, 40)}' — not app, public or portal: the app serves no such host and this script will not guess what it is. Correct the row.`);
  if (!row) return go(`mode ${st.mode}; no hosts row for the host yet.`, `${CMD} host --apply --host ${hostArg} (an app host under the platform domain), or ${CMD} host --public --brand <id> --host ${hostArg} (a brand's public host), or ${CMD} host --portal [--brand <id>] --host ${hostArg} (a client-portal host)`);
  if (role === 'portal' && st.client) {
    // a portal row attached as a custom hostname: its zone is not ours to read — judged as a client hostname is, with
    // no road of its own to ask about
    const what = `${hostArg} is a portal host attached as a custom hostname`;
    if (!st.client.platform) return noGo(`${what} and the platform zone is not in order (the lines above) — ${CMD} platform.`);
    if (st.client.record === 'gone') return noGo(`${what} and Cloudflare no longer has its custom hostname as ours (the ✗ line above) — ${st.client.out || `${CMD} hostname status --host ${hostArg} names the way out`}.`);
    // never a GO: nothing was proven, and a wrapper that reads the first word (or the exit code) must not take it for one
    if (st.client.record === 'attached') return noGo(`nothing proven yet, and nothing wrong: mode ${st.mode}, ${what}, and the tenant's DNS is not pointed at the platform yet — nothing serves the name until it is, and nothing about it is proven through the Worker. Next: ${CMD} hostname status --host ${hostArg} (the certificate, and the record the tenant adds).`);
    if (st.client.record === 'unread') return noGo(`${what} and its custom hostname was not read at Cloudflare (the ! line above) — whether the platform serves the name is not shown. Put the read right, then ${CMD} check --host ${hostArg}.`);
    if (st.client.record !== 'ready') return go(`mode ${st.mode}, ${what}; its custom hostname is not ready at Cloudflare — both statuses must read active (the ! line above).`, `${CMD} hostname status --host ${hostArg}`);
    if (st.client.keyless === false) return go(`mode ${st.mode}, ${what} and Cloudflare reports its custom hostname active, but asked without a key the host does not answer as the app's key gate (the line above): the tenant's DNS record, something of the tenant's in front of us, or a host list an instance has not read yet.`, `look at the tenant's DNS record, wait a minute, then ${CMD} check --host ${hostArg}`);
    return go(`mode ${st.mode}, ${what}: the platform zone is in order and Cloudflare reports its custom hostname active${st.client.keyless === true ? ', and without a key it answers as the app\'s key gate' : ' (this machine got no answer from the host itself — the ! line above)'}.`, `${CMD} prove --host ${hostArg}`);
  }
  if (role === 'portal') {
    // the WHOLE hostname or nothing: the portal keeps its login token in the browser, so whatever answers any path of
    // this origin can read it. st.unread: false only when both the routes and the Custom Domains were read
    if (st.unread !== false && st.zoneNotOurs === true) return go(`mode ${st.mode}, ${hostArg} is a portal host and its zone is not in the platform's Cloudflare account (the ! line above): no Custom Domain and no route of ours can name it.`, `${CMD} hostname add --host ${hostArg} --adopt (${PORTAL_RUNBOOK}, (c), the third way), then ${CMD} hostname status --host ${hostArg}`);
    if (st.unread !== false) return go(`mode ${st.mode}, ${hostArg} is a portal host; its routes or its Custom Domains were not read (the ! line above).`, `put that right, then ${CMD} check --host ${hostArg}`);
    if (st.routed !== true) return go(`mode ${st.mode}, ${hostArg} is a portal host; the whole hostname does not go to the Worker yet (no Custom Domain and no route ${hostArg}/* names it).`, `Fred: ${PORTAL_RUNBOOK} (the Cache Rule, then the Custom Domain or the route ${hostArg}/*), then ${CMD} check --host ${hostArg}`);
    return go(`mode ${st.mode}, ${hostArg} is a portal host and the whole hostname goes to the Worker.`, `${CMD} prove --host ${hostArg}`);
  }
  if (role === 'public' && st.client) {
    // a client's own hostname: judged from the platform zone and its custom hostname record — its zone is not ours to read
    // st.client: { platform: the platform zone is in order, record: 'ready' | 'notready' | 'unread' | 'gone', keyless: true | false | null (no answer) }
    if (!st.client.platform) return noGo(`${hostArg} is a client hostname and the platform zone is not in order (the lines above) — ${CMD} platform.`);
    if (st.client.record === 'gone') return noGo(`${hostArg} is an active client hostname and Cloudflare no longer has its custom hostname as ours (the ✗ line above) — ${st.client.out || `${CMD} hostname status --host ${hostArg} names the way out`}.`);
    // an adopted host before its DNS change: attached, not pointed — a step of the procedure, proven by nothing yet
    // never a GO: nothing was proven, and a wrapper that reads the first word (or the exit code) must not take it for
    // one. The same shape as prove's "nothing to prove yet" — a NO-GO that says nothing is wrong, exit 1
    // …unless the road that should be serving the name meanwhile does not stand, or was not read: that IS something wrong
    if (st.client.record === 'attached' && st.client.road !== 'own') return noGo(`${hostArg} is an ADOPTED host, ATTACHED at Cloudflare as a custom hostname with the tenant's DNS not pointed at the platform yet, and the road of its own that serves it meanwhile ${st.client.road === 'unread' ? 'was not read' : 'does not stand'} (the ! line above). Next: ${CMD} hostname status --host ${hostArg}.`);
    if (st.client.record === 'attached') return noGo(`nothing proven yet, and nothing wrong: mode ${st.mode}, ${hostArg} is an ADOPTED host, ATTACHED at Cloudflare as a custom hostname, and the tenant's DNS is not pointed at the platform yet — nothing about it is proven through the Worker. Next: ${CMD} hostname status --host ${hostArg} (the certificate, and when the tenant's record may change).`);
    if (st.client.adopted && st.client.record === 'unread') return noGo(`${hostArg} is an ADOPTED host and its custom hostname was not read at Cloudflare (the ! line above) — whether the platform serves the name is not shown. Put the read right, then ${CMD} check --host ${hostArg}.`);
    if (st.client.adopted && st.client.road !== 'own') return noGo(`${hostArg} is an ADOPTED host and the road of its own, the undo of its adoption, ${st.client.road === 'unread' ? 'was not read' : 'does not stand'} (the ! line above)${st.client.record === 'ready' ? ' — Cloudflare reports its custom hostname active, so the platform serves the name, and there is no way back by DNS until that is put right' : ''}. ${st.client.road === 'unread' ? 'Put the read right' : `Put the domain mapping right (${FIRM_RUNBOOK})`}, then ${CMD} check --host ${hostArg}.`);
    if (st.client.record !== 'ready') return go(`mode ${st.mode}, ${hostArg} is a client hostname; its custom hostname ${st.client.record === 'unread' ? 'was not read' : 'is not ready at Cloudflare — both statuses must read active'} (the ! line above).`, `${CMD} hostname status --host ${hostArg}`);
    if (st.client.keyless === false) return go(`mode ${st.mode}, ${hostArg} is a client hostname and Cloudflare reports its custom hostname active, but asked without a key the host does not answer as the app's key gate (the line above): the client's DNS record, something of the client's in front of us, or a host list an instance has not read yet.`, `look at the client's DNS record, wait a minute, then ${CMD} check --host ${hostArg}`);
    return go(`mode ${st.mode}, ${hostArg} is a client hostname: the platform zone is in order and Cloudflare reports its custom hostname active${st.client.keyless === true ? ', and without a key it answers as the app\'s key gate' : ' (this machine got no answer from the host itself — the ! line above)'}.`, `${CMD} prove --host ${hostArg}`);
  }
  if (role === 'public' && row.brand_id == null) {
    // a FIRM's public host: the app answers every path of it, so the whole hostname goes to the Worker — by a route
    // `<host>/*`, never a Custom Domain (it would replace the DNS record that is the undo). st.unread: false only when
    // both the routes and the Custom Domains were read; an unread list is never a GO here
    if (st.unread !== false) return noGo(`${hostArg} is a public host of the firm and its routes or its Custom Domains were not read (the lines above) — whether the whole hostname goes to the Worker, and to nothing else, is not shown. Put the read right, then ${CMD} check --host ${hostArg}.`);
    if (st.routed !== true) return go(`mode ${st.mode}, ${hostArg} is a public host of the firm; the whole hostname does not go to the Worker yet (no route ${hostArg}/* names it).`, `Fred: ${FIRM_RUNBOOK} (the zone at Cloudflare and ${CMD} zone first, then the Cache Rule, the route ${hostArg}/* and the record proxied), then ${CMD} check --host ${hostArg}`);
    return go(`mode ${st.mode}, ${hostArg} is a public host of the firm and the whole hostname goes to the Worker.`, `${CMD} prove --host ${hostArg}`);
  }
  if (role === 'public') {
    // only some paths of a public host are routed, each by a route of its own; a Custom Domain would take the brand's whole site
    // st.missing: the expected path routes (lib PUBLIC_ROUTE_PATHS) that do not name the Worker; not a list = the routes were not read
    const all = L.PUBLIC_ROUTE_PATHS.length;
    if (!Array.isArray(st.missing)) return go(`mode ${st.mode}, ${hostArg} is a public host; its routes were not read (the ! line above).`, `put that right, then ${CMD} check --host ${hostArg}`);
    if (st.missing.length === all) return go(`mode ${st.mode}, ${hostArg} is a public host; none of its ${all} expected routes exists.`, `${CMD} routes --host ${hostArg} (it prints the Cache Rule to set first, by hand, and --apply creates the routes: ${PUBLIC_RUNBOOK})`);
    if (st.missing.length) return go(`mode ${st.mode}, ${hostArg} is a public host; ${st.missing.length} of its ${all} expected routes do not exist: ${st.missing.map((p) => hostArg + p).join(', ')}.`, `${CMD} routes --host ${hostArg} (it prints the Cache Rule expression to save first, by hand, and --apply creates the missing routes: ${PUBLIC_RUNBOOK}, steps (b) and (c))`);
    return go(`mode ${st.mode}, ${hostArg} is a public host and all ${all} of its expected routes name the Worker.`, `${CMD} prove --host ${hostArg}`);
  }
  if (st.unread === true) return go(`mode ${st.mode}, ${hostArg} is an app host; its routes or its Custom Domains were not read (the ! line above).`, `put that right, then ${CMD} check --host ${hostArg}`);
  // an app host is the Worker's as a whole or not at all: path routes leave every other path to whatever the DNS record names
  if (!st.routed && st.part) return go(`mode ${st.mode}, ${hostArg} is an app host; only some of its paths are routed to the Worker (the ! line above) — the whole hostname does not go to it yet.`, `Fred: runbook step 7 (a Custom Domain or the route ${hostArg}/*), then ${CMD} check --host ${hostArg}`);
  if (!st.routed) return go(`mode ${st.mode}, ${hostArg} is an app host; the Worker has neither a route nor a Custom Domain for it.`, `Fred: runbook steps 6 and 7 (the Cache Rule, then the route ${hostArg}/*), then ${CMD} check --host ${hostArg}`);
  return go(`mode ${st.mode}, ${hostArg} is routed to the Worker.`, `${CMD} prove --host ${hostArg}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// check
// ─────────────────────────────────────────────────────────────────────────────

async function stageCheck(ctx) {
  const { out, args } = ctx;
  const rows = [];
  // `said`: a ✗ that is printed and does NOT decide the verdict (the line says why) — one use, the undo of a host already routed
  const row = (what, value, mark = ' ', said = false) => { rows.push([mark, what, value, said]); };
  const st = {};
  let cfg;

  // 1. config + wrangler — without these nothing else can be trusted
  cfg = await ctx.loadConfig();
  row('config file', `${ctx.configPath} (account ${ctx.masker.mask(cfg.account)}, wrangler ${cfg.version}, app zone ${cfg.zone || 'NOT SET'})`, cfg.zone ? '✓' : '!');
  const w = await assertWrangler(ctx);
  row('wrangler', `${w.version}, logged in (${w.authType}), lists the configured account among ${w.accounts}`, '✓');
  const az = await accountZone(ctx);
  st.accountProven = az.ok;
  row('account guard', az.ok ? `the zone ${cfg.zone} is a zone of the configured account` : az.why, az.ok ? '✓' : '✗');

  // 2. the live app
  let appUrl = null;
  try { appUrl = await ctx.appUrl(); } catch (e) { row('app URL', e.message, '✗'); }
  if (appUrl) {
    try {
      const v = json(await ctx.req(appUrl + '/api/version'));
      st.commit = v && v.commit ? String(v.commit) : null;
      row('live app', `${new URL(appUrl).host} runs commit ${st.commit ? st.commit.slice(0, 7) : 'unknown'}`, st.commit ? '✓' : '!');
      if (st.commit && !ctx.stub) {
        const anc = await ctx.git(['merge-base', '--is-ancestor', 'e38b21e', st.commit]);
        st.hasOrigin = anc.ok;
        row('origin half (lib/frontDoor + x-yc-client-ip, S4b1)', anc.ok ? 'in the live commit' : 'NOT provable from this checkout (commit unknown here — git fetch) or not live', anc.ok ? '✓' : '!');
      }
      const d = await ctx.req(appUrl + DIAG);
      st.diag = d.status === 401;
      row('diagnostic route ' + DIAG, st.diag ? 'live (answers 401 without a key)' : d.status === 404 ? 'NOT live (404) — prove cannot run yet' : `answers ${d.status} without a key (401 = live, 404 = not deployed) — prove may not run`, st.diag ? '✓' : '!');
    } catch (e) {
      row('live app', `no answer (${e.message})`, '✗');
    }
  }

  // 3. Cloud Run: the mode by env, read-only
  const svc = await ctx.service();
  if (svc.error) {
    row('Cloud Run service', `unread — gcloud: ${svc.error}. Continuing without it`, '!');
  } else if (!svc.stub) {
    const m = svc.env.FRONT_DOOR_MODE;
    st.envMode = m == null ? null : String(m).trim().toLowerCase();
    row('FRONT_DOOR_MODE (env, wins)', m == null ? 'unset' : `"${m}"`, ' ');
    if (svc.env.FRONT_DOOR_SECRET != null) row('FRONT_DOOR_SECRET (env)', 'SET on the service — it is the secret while the row is empty; the row replaces it', '!');
    row('service URL', `gcloud gives ${svc.urls.length || 1} URL(s) for the service (not shown)`, '✓');
  }

  // 4. the database
  const conn = await ctx.db();
  await L.assertSettingsShape(conn);
  const [srows] = await conn.query(
    "SELECT `key` AS k, (`value` IS NOT NULL AND TRIM(`value`) <> '') AS is_set, is_secret AS s, TIMESTAMPDIFF(SECOND, updated_at, NOW()) AS age " +
    "FROM app_settings WHERE `key` IN ('front_door_secret', 'front_door_secret_prev')");
  const slot = (k) => srows.find((r) => r.k === k);
  const cur = slot(L.KEY_CUR);
  const prev = slot(L.KEY_PREV);
  st.secretSet = !!(cur && Number(cur.is_set) === 1);
  row('front_door_secret (row)', st.secretSet ? `set, ${cur.age} s old${Number(cur.s) === 1 ? '' : ' — is_secret is 0!'}` : (cur ? 'row present, EMPTY' : 'no row'), st.secretSet ? '✓' : ' ');
  row('front_door_secret_prev (row)', prev && Number(prev.is_set) === 1 ? 'set' : 'empty');
  const [mrows] = await conn.query("SELECT `value` AS v FROM app_settings WHERE `key` = 'front_door_mode'");
  st.rowMode = mrows[0] && mrows[0].v ? String(mrows[0].v).trim().toLowerCase() : null;
  row('front_door_mode (row)', st.rowMode ? `"${st.rowMode}"` : 'unset');
  const known = (m) => (['off', 'accept', 'enforce'].includes(m) ? m : null);
  st.mode = svc.error ? null : (known(st.envMode) || known(st.rowMode) || 'off');
  row('the mode in effect', st.mode ? st.mode : `unknown (the env var is unread); the row alone would give ${known(st.rowMode) || 'off'}`, st.mode && st.mode !== 'off' ? '✓' : ' ');
  await L.assertHostsShape(conn);
  const hosts = await L.readHosts(conn);
  st.hosts = hosts;
  row('hosts rows', hosts.length ? hosts.map((h) => `${h.hostname} [${h.role}${h.is_primary ? ', primary' : ''}${h.status === 'active' ? '' : ', ' + h.status}]`).join('; ') : 'none');
  // 4b. the tenant registry: every hosts row has its row there, this tenant's — the name is held, and nobody else's.
  // Read-only, and an account that cannot read it is a line, never a verdict: check runs on the app's own account.
  {
    let reg = null; let unread = null;
    try { reg = await registryOf({ ...ctx, out: () => {} }, conn); } catch (e) { if (!(e instanceof L.RegistryStop)) throw e; unread = registryWhy(e); }
    if (unread) row('tenant registry', `NOT COMPARED — ${unread}`, '!');
    else if (reg.on) {
      const theirs = []; const loose = [];
      for (const h of hosts) {
        const r = await L.readRegistryHost(conn, reg, h.hostname);
        if (!r) loose.push(`${h.hostname}: no row there`);
        else if (Number(r.tenant_id) !== reg.tenant.id) theirs.push(`${h.hostname}: tenant ${Number(r.tenant_id)}'s there`);
        else if (String(r.role) !== h.role || String(r.status) !== String(h.status)) loose.push(`${h.hostname}: ${String(r.role).slice(0, 20)}, ${String(r.status).slice(0, 20)} there`);
      }
      const what = `tenant registry ${reg.name}`;
      const me = `this database is tenant ${reg.tenant.id} (${reg.tenant.slug}, ${reg.tenant.status})`;
      if (theirs.length) row(what, `${me}; a hosts row names a host that is ANOTHER tenant's in the registry — ${theirs.join('; ')}. The registry decides whose a name is: the row here is served by nobody, or by the wrong firm on an instance whose host list failed to load. Look at both rows before anything else`, '✗');
      if (loose.length) row(what, `${me}; not what the hosts table says — ${loose.join('; ')}. The stage that writes a row writes its registry row when it is run again with --apply: host for an app, portal or brand row, hostname add for a client hostname, hostname remove for an off one; an adopted host's has no stage (runbook, "The tenant registry")`, '!');
      if (!theirs.length && !loose.length) row(what, `${me}; every hosts row has its row there, this tenant's, same role and status`, '✓');
    }
  }

  // 5. the Worker
  const ws = await workerState(ctx);
  st.worker = ws;
  if (!ws.deployed) row(`Worker ${WORKER}`, 'not deployed');
  else {
    const need = ['FRONT_DOOR_SECRET', 'ORIGIN_URL'];
    const miss = need.filter((n) => !ws.secrets.includes(n));
    row(`Worker ${WORKER}`, `deployed; secrets: ${ws.secrets.join(', ') || 'none'}${miss.length ? ` — MISSING ${miss.join(', ')} (it answers 503 and calls nothing)` : ''}`, miss.length ? '!' : '✓');
    st.workerReady = miss.length === 0;
  }
  const host = args.host || (hosts.find((h) => h.role === 'app' && h.status === 'active') || {}).hostname || null;
  // a public host's own site answers every path that is not routed: its routes are path routes, one by one
  // a CLIENT's own hostname: a public row that carries Cloudflare's id of its custom hostname. Its zone is not in our
  // account, so nothing about it is read from a zone found by its last two labels, nor from path routes.
  const clientIds = await L.clientHostIds(conn);
  const isClientRow = (status) => !!host && clientIds.has(host) && hosts.some((h) => h.hostname === host && h.status === status && h.role === 'public');
  // …and a PORTAL row that carries one: a portal host whose zone is in another account, attached by hostname add --adopt.
  // Judged as a client hostname (the platform zone, the custom hostname record, the keyless ask) — never by the
  // routes or Custom Domains of a zone found by its last two labels
  const hostIsPortalClient = !!host && clientIds.has(host) && hosts.some((h) => h.hostname === host && h.status === 'active' && h.role === 'portal');
  const hostIsClient = isClientRow('active') || hostIsPortalClient;
  st.clientPending = isClientRow('pending');
  const clientAny = hostIsClient || st.clientPending;
  if (clientIds.size) row('client hostnames (rows with a custom hostname id)', [...clientIds].map(([h, c]) => `${h} [${c.status}]`).join('; '));
  const pubRow = !hostIsClient && !!host ? hosts.find((h) => h.hostname === host && h.status === 'active' && h.role === 'public') || null : null;
  // a FIRM's public host (no brand): the app on every path — judged as a whole hostname, like an app or a portal host.
  // A BRAND's keeps the path-route judgement: its website is somebody else's. Until a row can say "handed whole to
  // the app", brand_id decides.
  const hostIsFirm = !!pubRow && pubRow.brand_id == null;
  const hostIsPublic = !!pubRow && !hostIsFirm;
  const firmRedirects = hostIsFirm && redirectsToPrimary(hosts, pubRow);
  // a portal host: the whole hostname is ours, as an app host's — and nothing but the Worker may answer any of it
  const portalRow = !hostIsPortalClient && !!host ? hosts.find((h) => h.hostname === host && h.status === 'active' && h.role === 'portal') || null : null;
  const hostIsPortal = !!portalRow;
  const trig = await cloudflareTriggers(ctx, clientAny ? null : host);
  st.trig = trig;
  // an app host and a portal host: the whole hostname or nothing, and never "routed" on a list that was not read
  if (host && !hostIsPublic && !clientAny) st.unread = !trig.routes || !trig.domains;
  // a plain portal row whose zone the configured account does not hold: no Custom Domain and no route of ours can name
  // it, and the next step is another stage (nextStep) — the fact as cloudflareTriggers established it, not its printed note
  st.zoneNotOurs = hostIsPortal && trig.zoneNotOurs === true;
  if (trig.subdomain) row('workers.dev address', trig.subdomain.enabled || trig.subdomain.previews ? 'ENABLED — the Worker has an address nobody routed' : 'off (and preview URLs off)', trig.subdomain.enabled || trig.subdomain.previews ? '✗' : '✓');
  if (trig.zone) row(`zone ${trig.zone.name}`, `in the configured account, plan ${trig.zone.plan || 'unknown'}`, '✓');
  if (hostIsClient) st.client = await clientHostFacts(ctx, conn, host, clientIds.get(host).cf, row);
  else if (st.clientPending) row(`client hostname ${host}`, `PENDING: its row is not loaded by the app — ${CMD} hostname status --host ${host} says what Cloudflare reports`, '!');
  else if (trig.routes && hostIsPublic) {
    // a public host: exactly the expected path routes go to the Worker — fewer is not routed yet, more is the brand's own site sent to the app
    const show = (list) => list.map((r) => `${r.pattern} → ${r.script || '(no Worker)'}`).join('; ');
    row('Worker routes of the zone', trig.routes.length ? show(trig.routes) : 'none');
    const pr = publicRouteState(trig.routes, host);
    st.missing = pr.missing;
    st.routed = pr.missing.length === 0;
    if (pr.foreign.length) row(`route covering ${host}`, `${show(pr.foreign)} — not ${WORKER}: these expected paths of the public host still go elsewhere. Repoint each one to ${WORKER} in place (${PUBLIC_RUNBOOK}); do not add ${host}/* — the rest of the host is the brand's own site`, '✗');
    if (pr.extraOurs.length) row(`route sending more of ${host} to the Worker`, `${show(pr.extraOurs)} — names ${WORKER} and is not one of the expected path routes: it hands pages of the brand's own site to the app. Delete it (the expected ones: ${L.PUBLIC_ROUTE_PATHS.join(' ')})`, '✗');
    if (pr.overlap.length) row(`route overlapping an expected path of ${host}`, `${show(pr.overlap)} — not ${WORKER} and not an expected pattern, but it matches URLs an expected route matches (an older /m*?). Which one runs is Cloudflare's "most specific pattern": delete it at the cutover unless it is the brand's own site`, '!');
    if (pr.other.length) row(`other routes of ${host}`, `${show(pr.other)} — the brand's own: not ${WORKER}, not an expected path`);
    const absent = pr.missing.filter((p) => !pr.foreign.some((r) => r.path === p));
    if (absent.length) row(`expected routes of ${host} that do not exist`, absent.map((p) => host + p).join('; '), '!');
    else if (!pr.missing.length) row(`expected routes of ${host}`, `all ${L.PUBLIC_ROUTE_PATHS.length} name ${WORKER}`, '✓');
  } else if (trig.routes) {
    const mine = host ? routesFor(trig.routes, host) : [];
    // an app host and a portal host are routed by a route for the WHOLE hostname only: path routes leave the rest to
    // whatever the DNS record names (the judgement prove makes before the key: wholeHostState)
    const ws = wholeHostState(trig.routes, [], host);
    st.routed = ws.whole.length > 0;
    row('Worker routes of the zone', trig.routes.length ? trig.routes.map((r) => `${r.pattern} → ${r.script || '(no Worker)'}`).join('; ') : 'none');
    // "the most specific route pattern wins": with our exact <host>/* in place, a
    // wildcard-hostname /* route loses to it — a thing to read, not a fault.
    // Every other covering route to another Worker (or to none) is not known to lose.
    const ours = ws.exact;
    const { loses, wins } = ws;
    const show = (list) => list.map((r) => `${r.pattern} → ${r.script || '(no Worker)'}`).join('; ');
    if (wins.length) row(`route covering ${host}`, `${show(wins)} — not ${WORKER}${ours ? `, and not known to lose to ${host}/*` : `, and there is no ${host}/* → ${WORKER} route to outrank it`}; look at it in the dashboard`, '✗');
    if (loses.length) row(`less specific route covering ${host}`, `${show(loses)} — not ${WORKER}; ${host}/* → ${WORKER} is the more specific pattern and wins for this host`, '!');
  }
  if (trig.domains && !clientAny) {
    // the filter is Cloudflare's; equality is ours
    const dmine = host ? trig.domains.filter((d) => d.hostname === host) : [];
    const show = (list) => list.map((d) => `${d.hostname} → ${d.service || '(no Worker)'}`).join('; ');
    row(host ? `Custom Domains for ${host}` : 'Custom Domains of the zone', (host ? dmine : trig.domains).length ? show(host ? dmine : trig.domains) : 'none');
    if (hostIsPublic) {
      // a Custom Domain makes its Worker the origin of the WHOLE hostname; another Worker's is the brand's own site
      if (dmine.some((d) => d.service === WORKER)) row(`Custom Domain ${host}`, `${show(dmine.filter((d) => d.service === WORKER))} — the Worker is the origin of the WHOLE hostname: the brand's entire site goes to the app. Remove the Custom Domain; a public host takes path routes only (${PUBLIC_RUNBOOK})`, '✗');
    } else if (hostIsFirm) {
      // a Custom Domain REPLACES the hostname's DNS record with Cloudflare's own: the record that names Cloud Run — the undo — is gone
      if (dmine.length) row(`Custom Domain ${host}`, `${show(dmine)} — a Custom Domain replaces the hostname's DNS record, and that record (the Cloud Run domain mapping behind it) is the way back. Remove the Custom Domain; a firm's public host takes the route ${host}/* and a proxied record (${FIRM_RUNBOOK})`, '✗');
    } else if (dmine.some((d) => d.service === WORKER)) st.routed = true;
    const other = hostIsPublic || hostIsFirm ? [] : dmine.filter((d) => d.service !== WORKER);
    if (other.length) row(`Custom Domain ${host}`, `${show(other)} — not ${WORKER}: the host's origin is another Worker; look at it in the dashboard`, '✗');
  }
  // only a host that HAS an app or a portal row: a hostname with no row yet has no kind to judge its routes by
  const hostIsApp = !!host && hosts.some((h) => h.hostname === host && h.status === 'active' && h.role === 'app');
  if (hostIsFirm && trig.routes) {
    // path routes naming the Worker: with <host>/* in place they change nothing; without it they are not "routed"
    const part = wholeHostState(trig.routes, [], host).part;
    st.part = part.length;
    if (part.length) row(`routes sending only part of ${host} to the Worker`, `${part.map((r) => r.pattern).join('; ')} — ${st.routed ? `${host}/* already takes every path: these are not needed` : `every other path is answered by whatever the hostname's DNS record names. A firm's public host takes the route ${host}/* (${FIRM_RUNBOOK})`}`, '!');
  }
  if ((hostIsApp || hostIsPortal) && trig.routes && !st.routed) {
    const part = wholeHostState(trig.routes, [], host).part;
    st.part = part.length;
    if (part.length && hostIsPortal) row(`routes sending only part of ${host} to the Worker`, `${part.map((r) => r.pattern).join('; ')} — every other path is answered by whatever the hostname's DNS record names, on the origin that holds the client's portal login. A portal host takes a Custom Domain or the route ${host}/* (${PORTAL_RUNBOOK})`, '!');
    else if (part.length) row(`routes sending only part of ${host} to the Worker`, `${part.map((r) => r.pattern).join('; ')} — every other path is answered by whatever the hostname's DNS record names. An app host takes a Custom Domain or the route ${host}/* (runbook step 7)`, '!');
  }
  for (const n of trig.notes) row('Cloudflare (read)', n, '!');
  // a public host: an answer that was not read could hide the whole hostname going to the Worker
  if (hostIsPublic && !trig.routes) row(`Worker routes for ${host}`, 'NOT READ (the ! line above) — on a public host nothing is shown about what goes to the Worker; put the read right and run check again', '✗');
  if (hostIsPublic && !trig.domains) row(`Custom Domains for ${host}`, 'NOT READ (the ! line above) — a Custom Domain would hand the whole hostname, the brand\'s own site, to its Worker, and that is not ruled out; put the read right and run check again', '✗');

  // a firm's public host: an unread list could hide another Worker, or none, holding part of the hostname
  if (hostIsFirm && !trig.routes) row(`Worker routes for ${host}`, 'NOT READ (the ! line above) — that the whole hostname goes to the Worker, and no path of it to another, is not shown; put the read right and run check again', '✗');
  if (hostIsFirm && !trig.domains) row(`Custom Domains for ${host}`, 'NOT READ (the ! line above) — a Custom Domain would have replaced the DNS record that is the undo, and that is not ruled out; put the read right and run check again', '✗');

  // 6. what the host answers now
  // on a public host /api/version is not a routed path; the diagnostic path is
  if (hostIsClient) {
    // a client hostname is a landing host: /api/version is a dead end there; the diagnostic path answers the app's key gate, to the front door only
    // a row that redirects to its primary (an adopted `www`) answers a GET with that redirect first: asked by POST
    const clientRow = hosts.find((h) => h.hostname === host && h.status === 'active' && h.role === 'public');
    const clientRedirects = !!clientRow && redirectsToPrimary(hosts, clientRow);
    try {
      const r = await ctx.req(`https://${host}${DIAG}`, clientRedirects ? postAsk() : {});
      st.hostStatus = r.status;
      const why = notOurKeyGate(r);
      st.client.keyless = !why;
      const notYet = st.client.record !== 'attached' ? ' — the name does not reach the app, through Cloudflare, as a host the app knows'
        : hostIsPortalClient ? ' — as expected while the tenant\'s DNS is not pointed at the platform' : ' — as expected while the tenant\'s DNS is not pointed at the platform: the name\'s own road answered';
      row(`https://${host}${DIAG}${clientRedirects ? ' (POST: the row redirects a GET to its primary)' : ''}`, why ? `${why}${notYet}` : '401 without a key, through Cloudflare — the app\'s key gate: the name reaches the Worker and the app', why ? ' ' : '✓');
    } catch (e) {
      row(`https://${host}`, `no answer (${e.message})`, '!');
    }
  } else if (st.clientPending) row(`https://${host}`, 'not asked: a pending client hostname is not a host of the app');
  else if (hostIsPublic) {
    try {
      const r = await ctx.req(`https://${host}${DIAG}`);
      st.hostStatus = r.status;
      row(`https://${host}${DIAG}`, `${r.status} without a key${r.headers['cf-ray'] ? ', through Cloudflare' : ', NOT through Cloudflare (no cf-ray)'}${r.status === 401 ? ' — the app\'s key gate: this path reaches the app' : r.status === 503 ? ' — the Worker is routed but not configured' : ' — not the app\'s key gate (401): the route for this path is missing or names another Worker, and whatever serves the rest of the host answered'}`, r.status === 401 ? '✓' : ' ');
    } catch (e) {
      row(`https://${host}`, `no answer (${e.message})`, '!');
    }
  } else if (hostIsFirm) {
    // a landing host: /api/version is a dead end there; the diagnostic path answers the app's key gate, to the front door
    // only. A row that redirects to its primary answers a GET with that redirect before anything else: asked by POST
    try {
      const r = await ctx.req(`https://${host}${DIAG}`, firmRedirects ? postAsk() : {});
      st.hostStatus = r.status;
      st.hostViaCf = !!r.headers['cf-ray'];
      const why = notOurKeyGate(r);
      row(`https://${host}${DIAG}${firmRedirects ? ' (POST: the row redirects a GET to its primary)' : ''}`, why ? `${why} — the hostname does not reach the app through the Worker as a public host: its record is not proxied, it is not routed, the Worker lacks a secret, the mode is off, or the app has not read the row yet` : '401 without a key, through Cloudflare — the app\'s key gate: the hostname reaches the app through the Worker', why ? ' ' : '✓');
    } catch (e) {
      row(`https://${host}`, `no answer (${e.message})`, '!');
    }
  } else if (hostIsPortal) {
    // /api/version is a 404 on a portal host; the diagnostic path answers the app's key gate there, and only to the front door
    try {
      const r = await ctx.req(`https://${host}${DIAG}`);
      st.hostStatus = r.status;
      const why = notOurKeyGate(r);
      row(`https://${host}${DIAG}`, why ? `${why} — the hostname does not reach the app as a portal host: it is not routed to the Worker, the Worker lacks a secret, the mode is off, or the app has not read the row yet` : '401 without a key, through Cloudflare — the app\'s key gate: the hostname reaches the app through the Worker', why ? ' ' : '✓');
    } catch (e) {
      row(`https://${host}`, `no answer (${e.message})`, '!');
    }
  } else if (host) {
    try {
      const r = await ctx.req(`https://${host}/api/version`);
      const viaCf = !!r.headers['cf-ray'];
      st.hostStatus = r.status;
      row(`https://${host}/api/version`, `${r.status}${viaCf ? ', through Cloudflare' : ', NOT through Cloudflare (no cf-ray)'}${r.status === 522 ? ' — proxied, nothing behind it (no route yet)' : ''}${r.status === 503 ? ' — the Worker is routed but not configured' : ''}`);
    } catch (e) {
      row(`https://${host}`, `no answer (${e.message})`, '!');
    }
  } else row('host', 'no app host row yet and no --host given: nothing to probe');

  // …and a firm host's undo: its DNS record set back to DNS only returns the host to its Cloud Run domain mapping, for
  // as long as that mapping exists and Google holds a certificate for the name. READ and found gone or not ready:
  // before the host is routed or proxied that is a reason not to start (✗, NO-GO); once it is, stopping changes
  // nothing — the ✗ stays as loud and the verdict is the routing's. Not read at all: a `!` with the reason.
  // an active public row with no custom hostname id, and a custom hostname of that name at Cloudflare all the same:
  // an adoption that stopped half-way. Read-only, and asked only where a platform zone is configured and a token at hand
  if (pubRow || portalRow) {
    const half = await halfAdopted(ctx, host, portalRow ? 'portal' : 'public');
    st.half = (half && half.text) || null;
    if (half && half.unread) row(`custom hostname ${host}`, `Cloudflare was not read (${half.unread}) — whether an adoption of ${host} stopped half-way, leaving a custom hostname of that name, is not shown`, '!');
    if (st.half) row(`custom hostname ${host}`, 'Cloudflare HAS one, and the row holds no id — an adoption that stopped half-way (the last line says how to go on)', '✗');
  }
  if (hostIsFirm) {
    const what = `Cloud Run domain mapping of ${host} (the undo)`;
    const m = await ctx.domainMapping(host);
    const started = !!st.routed || !!st.hostViaCf;
    const tail = started
      ? ` The host is ALREADY ${st.routed ? 'routed to the Worker' : 'answered through Cloudflare'}, so this does not decide the verdict below — but there is NO way back by DNS until the mapping is put right (${FIRM_RUNBOOK})`
      : ` The host is not routed or proxied yet: do NOT start without an undo — put the mapping right first (${FIRM_RUNBOOK})`;
    if (m.skipped) row(what, `not read: ${m.skipped}`, '!');
    else if (m.error) row(what, `UNREAD — ${m.error}. Whether the undo still exists is not known`, '!');
    else if (m.missing) row(what, `NONE — gcloud finds no domain mapping of ${host}: setting the DNS record back to DNS only would lead nowhere. The undo is gone.${tail}`, '✗', started);
    else if (m.route && m.route !== SERVICE.name) row(what, `exists, but maps the name to "${String(m.route).slice(0, 60)}", not ${SERVICE.name}.${tail}`, '✗', started);
    else if (!m.ready || !m.cert) row(what, `exists, but is not ready (Ready ${m.ready ? 'True' : 'not True'}, CertificateProvisioned ${m.cert ? 'True' : 'not True'}) — DNS only would return the host to a mapping without a valid certificate.${tail}`, '✗', started);
    else row(what, 'exists, Ready, its certificate provisioned — the DNS record set back to DNS only returns the host to it', '✓');
  }

  // 7. the evidence for `accept`: what mode off has logged
  st.log = { unread: null, incomplete: null };
  if (!ctx.stub && !svc.error) {
    const g = await ctx.gcloud(['logging', 'read',
      `resource.type="cloud_run_revision" AND resource.labels.service_name="${SERVICE.name}" AND (textPayload:"[frontDoor] client-sent host header" OR textPayload:"client-sent host header pairs not shown")`,
      '--project', SERVICE.project, '--freshness=7d', `--limit=${LOG_LIMIT}`, '--format=json']);
    let entries = null;
    if (g.ok) { try { entries = JSON.parse(g.stdout || '[]'); } catch (_) { /* below */ } }
    if (!g.ok) st.log.unread = `gcloud: ${ctx.why(g)}`;
    else if (!Array.isArray(entries)) st.log.unread = 'gcloud did not answer JSON';
    else if (entries.length >= LOG_LIMIT) st.log.unread = `the answer stopped at its limit of ${LOG_LIMIT} lines — there are more than were read`;
    if (st.log.unread) row('off-mode log (7 d)', `UNREAD — ${st.log.unread}`, '!');
    else {
      const pairs = new Map();
      let pairLines = 0;
      let overflow = 0;
      let notShown = 0;
      for (const e of entries) {
        const text = String(e.textPayload || '');
        // the app logs at most so many pairs an hour and then only counts them
        const more = /\[frontDoor\] (\d+) more client-sent host header pairs not shown/.exec(text);
        if (more) { overflow += 1; notShown += Number(more[1]); continue; }
        const m = /Host=(\S+)\s+(x-original-host|x-forwarded-host)=(\S+)/i.exec(text);
        if (!m) continue;
        pairLines += 1;
        const k = `Host=${m[1]} ${m[2].toLowerCase()}=${m[3]}`;
        pairs.set(k, (pairs.get(k) || 0) + 1);
      }
      st.logPairs = pairs.size;
      if (overflow) st.log.incomplete = `${overflow} line(s) say ${notShown} more pair(s) were sent than the app logged`;
      row('off-mode log (7 d): client-sent host headers', pairLines
        ? `${pairLines} line(s) (one per pair per instance-hour), ${pairs.size} distinct: ${[...pairs].map(([k, n]) => `${k} ×${n}`).join('; ')}`
        : (overflow ? 'no pair line' : 'no line — nothing sends x-original-host / X-Forwarded-Host without the secret'), pairLines || overflow ? '!' : '✓');
      if (overflow) row('off-mode log (7 d): INCOMPLETE', `${st.log.incomplete} — the pairs above are not all of them`, '!');
    }
  }

  out('');
  const wide = Math.max(...rows.map((r) => r[1].length));
  for (const [mark, what, value] of rows) out(`  ${mark} ${what.padEnd(wide)}  ${value}`);
  out('');
  out('  ✓ as it should be   ! read this   ✗ wrong   (blank) a fact');
  out('');
  if (st.half) return noGo(`${st.half}.`);
  // a client hostname on a table that has no adoption mark yet: nothing about its row is judged, and the last line names the migration
  if (st.client && st.client.migration) return noGo(`${host} is ${hostIsPortalClient ? 'a portal host attached as a custom hostname' : 'a client hostname'}, and ${st.client.migration}. Nothing about its row was judged.`);
  // a client hostname Cloudflare no longer has as ours: its ✗ has ONE way out, and the last line names it
  if (st.client && st.client.record === 'gone') return noGo(`${host} is ${hostIsPortalClient ? 'a portal host attached as a custom hostname' : 'an active client hostname'} and Cloudflare no longer has its custom hostname as ours (the ✗ line above) — ${st.client.out || `${CMD} hostname status --host ${host} names the way out`}.`);
  if (rows.some((r) => r[0] === '✗' && !r[3])) return noGo('a line above is marked ✗ — put that right before any stage.');

  st.host = host;
  return nextStep(st);
}

// ─────────────────────────────────────────────────────────────────────────────
// deploy
// ─────────────────────────────────────────────────────────────────────────────

async function stageDeploy(ctx) {
  const { out, args } = ctx;
  await assertWrangler(ctx);
  out('  ✓ wrangler is the pinned version and its login lists the configured account');
  await assertAccountZone(ctx);

  // the tree that is uploaded is a clean checkout of something on main —
  // checked for the dry run too: it bundles the same tree
  const head = { text: await assertLandedTree(ctx, 'deploy') };

  const before = await workerState(ctx);
  out(`  ${before.deployed ? `✓ the Worker exists (secrets: ${before.secrets.join(', ') || 'none'}) — this uploads the code again; secrets and routes are kept` : '· the Worker does not exist yet — this creates it'}`);

  if (!args.apply) {
    const d = await ctx.wrangler(['deploy', '--dry-run'], { timeoutMs: T.deploy, show: true });
    if (!d.ok) return noGo(`the dry run of wrangler deploy failed (${ctx.why(d)}) — nothing was uploaded.`);
    return go(`CHECK passed, nothing uploaded: wrangler bundles ${head.text} without error.`, `${CMD} deploy --apply`);
  }

  out('  → wrangler deploy');
  const d = await ctx.wrangler(['deploy'], { timeoutMs: T.deploy, show: true });
  if (!d.ok) {
    return noGo(`wrangler deploy failed (${ctx.why(d)}). ${before.deployed ? 'The Worker keeps the version it had.' : 'Whether the Worker was created is unknown:'} run ${CMD} check, then this stage again.`);
  }
  if (/workers\.dev/i.test(d.text.replace(/workers_dev/g, '')) && !/No deploy targets|no triggers|No targets/i.test(d.text)) {
    out('  ! wrangler\'s output names workers.dev — checking the switch');
  }
  const after = await workerState(ctx);
  if (!after.deployed) return noGo('wrangler deploy ended without error but Cloudflare does not list the Worker — run check.');
  const trig = await cloudflareTriggers(ctx, null);
  if (!trig.subdomain) return noGo(`the Worker is deployed, but its workers.dev switch could not be read (${trig.notes.join('; ') || 'no answer'}) — run ${CMD} check; it must say "off".`);
  if (trig.subdomain.enabled || trig.subdomain.previews) return noGo('the Worker is deployed and has a workers.dev or preview address — wrangler.toml says it must not; look at Settings → Domains & Routes in the dashboard.');
  out('  ✓ the Worker is listed; workers.dev and preview URLs are off');
  const miss = ['FRONT_DOOR_SECRET', 'ORIGIN_URL'].filter((n) => !after.secrets.includes(n));
  if (miss.length) {
    return go(`${WORKER} is deployed from ${head.text} with no address and no route. Without ${miss.join(' and ')} it answers 503 and calls nothing.`, `${CMD} secret --apply`);
  }
  return go(`${WORKER} is deployed from ${head.text}; its secrets and routes are as they were.`, `${CMD} check`);
}

// ─────────────────────────────────────────────────────────────────────────────
// secret / rotate
// ─────────────────────────────────────────────────────────────────────────────

/** The origin's URL from gcloud, proven to be the app. Never printed. */
async function originUrl(ctx) {
  const svc = await ctx.service();
  if (svc.error) throw new Stop(`the origin URL comes from gcloud, and gcloud did not answer (${svc.error}) — log in (gcloud auth login) and run the stage again; nothing was written`);
  let u;
  try { u = new URL(svc.url); } catch (_) { throw new Stop('gcloud gave no service URL'); }
  const bare = u.pathname === '/' && !u.search && !u.hash && !u.username && !u.password;
  if ((u.protocol !== 'https:' && !ctx.stub) || !bare) throw new Stop('the service URL gcloud gave is not a bare https origin');
  try {
    const r = await ctx.req(u.origin + '/api/version');
    const v = json(r);
    if (r.status !== 200 || !v || !v.commit) throw new Error(`it answers ${r.status} to /api/version`);
  } catch (e) {
    throw new Stop(`the service URL gcloud gave does not answer as the app (${e.message}) — nothing was written`);
  }
  ctx.masker.add(u.origin, { label: 'origin' });
  ctx.masker.add(u.host, { label: 'origin' });
  return u.origin;
}

async function putSecret(ctx, name, value) {
  ctx.out(`  → wrangler secret put ${name}   (the value on stdin)`);
  const r = await ctx.wrangler(['secret', 'put', name], { input: value, show: true });
  if (!r.ok || !/Success! Uploaded secret/.test(r.text)) return { ok: false, why: ctx.why(r) };
  return { ok: true };
}

async function stageSecret(ctx, { rotate }) {
  const { out, args } = ctx;
  const me = rotate ? 'rotate' : 'secret';
  const waitMs = (s) => (ctx.stub && ctx.env.FRONT_DOOR_STUB_WAIT_MS != null ? Math.min(s * 1000, Number(ctx.env.FRONT_DOOR_STUB_WAIT_MS)) : s * 1000);
  await assertWrangler(ctx);
  await assertAccountZone(ctx);

  // The Worker must exist BEFORE anything is written: `wrangler secret put`
  // on a missing Worker creates an empty draft Worker without asking.
  const ws = await workerState(ctx);
  if (!ws.deployed) throw new Stop(`the Worker ${WORKER} is not deployed — run ${CMD} deploy --apply first; nothing was written`);
  out(`  ✓ the Worker exists (secrets: ${ws.secrets.join(', ') || 'none'})`);
  const needOrigin = !ws.secrets.includes('ORIGIN_URL');
  const origin = needOrigin ? await originUrl(ctx) : null;
  out(needOrigin ? '  ✓ ORIGIN_URL is not on the Worker yet; gcloud gave the service URL and it answers as the app' : '  ✓ ORIGIN_URL is on the Worker already (left alone)');

  const conn = await ctx.db();
  await L.assertSettingsShape(conn);
  const st = await L.readSecrets(conn);
  out(`  · ${ctx.dbLabel || 'the database'}: front_door_secret ${st.cur ? `set (${st.curAge} s old)` : 'empty'}, front_door_secret_prev ${st.prev ? 'set' : 'empty'}`);
  if (!st.cur && st.prev) throw new Stop('front_door_secret_prev holds a value while front_door_secret is empty — a state this script never leaves; look at both rows in the SU db console; nothing was written');
  if (rotate && !st.cur) throw new Stop(`there is no secret to rotate — run ${CMD} secret --apply; nothing was written`);
  if (!st.cur) {
    // While the row is empty the service's FRONT_DOOR_SECRET env var IS the
    // secret (lib/firmConfig falls back to it), and a Worker may be sending
    // it. A new row would replace it at once: that Worker's value would be in
    // neither slot. Refused rather than adopted — moving a secret from an env
    // var into a row is a decision, not a repair.
    const svc = await ctx.service();
    if (svc.error) throw new Stop(`a first secret needs gcloud: the service may carry a FRONT_DOOR_SECRET env var, which is the secret while the row is empty, and gcloud did not answer (${svc.error}) — nothing was written`);
    if (svc.env && svc.env.FRONT_DOOR_SECRET != null) throw new Stop('the Cloud Run service carries a FRONT_DOOR_SECRET env var — it is the secret while the row is empty, and a new row would replace it under any Worker that sends it. Remove the env var from the service (or put its value in the row by hand) and run the stage again; nothing was written');
    out('  ✓ the service carries no FRONT_DOOR_SECRET env var for a new row to replace');
  }
  // for the read-only plan only: --apply decides this again, under the lock
  const young = rotate && st.curAge != null && st.curAge < L.ROTATE_MIN_AGE_S;

  if (!args.apply) {
    const plan = [];
    if (needOrigin) plan.push('put ORIGIN_URL on the Worker');
    if (!st.cur) plan.push('store a new secret in front_door_secret', `wait ${L.SETTINGS_WAIT_S} s`, 'put it on the Worker');
    else if (!rotate) plan.push('put the STORED secret on the Worker again (no new secret)');
    else if (young) plan.push(`finish the secret stored ${st.curAge} s ago: put it on the Worker (no new secret — under ${L.ROTATE_MIN_AGE_S} s old; decided again at the moment of the write)`);
    else plan.push('put the stored secret on the Worker (finishing any earlier run)', `wait ${L.WORKER_SPREAD_WAIT_S} s`, 'move it to front_door_secret_prev and store a new one', `wait ${L.SETTINGS_WAIT_S} s`, 'put the new one on the Worker');
    return go(`CHECK passed, nothing written. --apply will: ${plan.join('; ')}.`, `${CMD} ${me} --apply`);
  }

  await assertLandedTree(ctx, me);
  if (!(await L.takeLock(conn))) throw new Stop(`another run of this stage holds the lock (it may be in its ${L.SETTINGS_WAIT_S} s wait) — let it finish, then run ${CMD} check; nothing was written by this run`);
  out('  ✓ this run holds the lock');
  const finishHint = `The row is ahead of the Worker or equal to it, never behind: the Worker's value is the current or the previous slot. Finish with: ${CMD} secret --apply`;

  const holdsLock = async () => {
    const [[lk]] = await conn.query('SELECT IS_USED_LOCK(?) = CONNECTION_ID() AS mine', [L.LOCK_NAME]);
    return Number(lk.mine) === 1;
  };

  /** Wait one settings TTL from the moment the secret was stored, re-read it, send it. → the value sent */
  const push = async (what) => {
    const ready = await L.secretReadiness(conn);
    if (!ready.secret) throw new Stop('front_door_secret is empty where a value was expected — nothing was sent');
    ctx.masker.add(ready.secret, { label: 'secret' });
    if (ready.wait > 0) {
      out(`  … waiting ${ready.wait} s: the secret was stored ${ready.age} s ago, and an instance reads its settings again only on a request at least 60 s after its last read. Sent sooner, the Worker's requests would be strangers to every instance; after the wait, to each one once at most.`);
      await ctx.sleep(waitMs(ready.wait));
    }
    // the moment it has to hold: the row still says what is about to be sent
    const again = await L.readSecrets(conn);
    if (again.cur !== ready.secret) throw new Stop(`front_door_secret changed during the wait — nothing was sent. ${finishHint}`);
    if (!(await holdsLock())) throw new Stop(`this run lost its lock during the wait — nothing was sent. ${finishHint}`);
    const p = await putSecret(ctx, 'FRONT_DOOR_SECRET', ready.secret);
    if (!p.ok) throw new Stop(`the ${what} is stored in the row but wrangler did not take it (${p.why}). ${finishHint}`);
    out(`  ✓ the Worker has the ${what}`);
    return ready.secret;
  };

  if (needOrigin) {
    const p = await putSecret(ctx, 'ORIGIN_URL', origin);
    if (!p.ok) return noGo(`wrangler did not take ORIGIN_URL (${p.why}); the database was not touched. Run the stage again.`);
    out('  ✓ the Worker has ORIGIN_URL');
  }

  let summary;
  if (rotate) {
    // ALWAYS: finish whatever an earlier run left. Only a run that has just
    // put the locked current value on the Worker may rotate — writeSecret
    // refuses anything else, and decides young-or-old from its own locked read.
    const sent = await push('stored secret');
    // The put made a new Worker version, and Cloudflare's locations take it up
    // one after another: one still on the older version may be sending the
    // value a rotation pushes out of both slots. Never skipped — wrangler
    // cannot say whether the put changed anything.
    out(`  … waiting ${L.WORKER_SPREAD_WAIT_S} s before the rotation: the Worker version carrying the stored secret has to reach every Cloudflare location first`);
    await ctx.sleep(waitMs(L.WORKER_SPREAD_WAIT_S));
    // the moment it has to hold: still the lock, still the row that was sent
    if (!(await holdsLock())) throw new Stop(`this run lost its lock during the wait — nothing was rotated. ${finishHint}`);
    if ((await L.readSecrets(conn)).cur !== sent) throw new Stop(`front_door_secret changed during the wait — nothing was rotated. ${finishHint}`);
    const w = await L.writeSecret(conn, { mode: 'rotate', proven: sent });
    ctx.masker.add(w.secret, { label: 'secret' });
    out(`  ✓ row: ${w.reason}`);
    if (w.wrote === 'rotated') {
      await push('new secret');
      summary = 'a new secret is in the row and on the Worker; the one before it is in front_door_secret_prev and still accepted.';
    } else summary = 'the stored secret is on the Worker; no new one was made (it is too young — see above).';
  } else {
    const w = await L.writeSecret(conn, { mode: 'ensure' });
    ctx.masker.add(w.secret, { label: 'secret' });
    out(`  ✓ row: ${w.reason}`);
    await push(w.wrote === 'first' ? 'new secret' : 'stored secret');
    summary = w.wrote === 'first' ? 'a new secret is in the row and on the Worker.' : 'the stored secret is on the Worker (no new one was made).';
  }

  const after = await workerState(ctx);
  const miss = ['FRONT_DOOR_SECRET', 'ORIGIN_URL'].filter((n) => !after.secrets.includes(n));
  if (miss.length) return noGo(`wrangler reported success but the Worker does not list ${miss.join(', ')} — run ${CMD} secret --apply again.`);
  return go(`${summary} The Worker lists FRONT_DOOR_SECRET and ORIGIN_URL.`, `${CMD} check`);
}

// ─────────────────────────────────────────────────────────────────────────────
// host
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The tenant registry as this run's connection sees it (lib readRegistry), read once per run. Every stage that writes
 * a hosts row asks it BEFORE its read-only verdict, so a CHECK stops where --apply would, and hands it to the lib
 * write — tests/frontDoorScript.test.js sweeps this file for a write that does not.
 * A rehearsal and a test's own connection look for lib TEST_REGISTRY, never the real name.
 */
async function registryOf(ctx, conn) {
  if (ctx.reg) return ctx.reg;
  const cfg = await ctx.loadConfig();
  const name = ctx.stub || ctx.ownConnection ? L.TEST_REGISTRY : (String(process.env.MASTER_DATABASE || '').trim() || L.REGISTRY_DEFAULT);
  ctx.reg = await L.readRegistry(conn, name, cfg.zone);
  if (ctx.reg.on) ctx.out(`  · the tenant registry ${ctx.reg.name}: this database is tenant ${ctx.reg.tenant.id} (${ctx.reg.tenant.slug}, ${ctx.reg.tenant.status}) — a host's name is written there in the same transaction as its row`);
  return ctx.reg;
}

/** What --apply would do to the registry row of `host`, as a line of a read-only run; '' with no registry. Refuses (Stop) what --apply refuses. */
async function registryPlanSaid(conn, reg, host, role, status) {
  const p = await L.planRegistryHost(conn, reg, host, role, status);
  if (p.action === 'off') return '';
  if (p.action === 'none') return `  · registry: ${host} is tenant ${reg.tenant.id}'s there already (${role}, ${status})`;
  if (p.action === 'insert') return `  · registry: --apply also writes ${host} as tenant ${reg.tenant.id}'s (${role}, ${p.kind}, ${status}) — the name is free there`;
  return `  · registry: --apply also turns the row of ${host} there from ${p.from} to ${status}`;
}

/** What a write did to the registry row, as a line; '' with no registry. */
function registryDoneSaid(reg, host, action, status) {
  if (!reg || !reg.on || action === 'off' || action == null) return '';
  if (action === 'none') return `  ✓ registry: ${host} is tenant ${reg.tenant.id}'s there already (${status})`;
  if (action === 'insert') return `  ✓ registry: ${host} written as tenant ${reg.tenant.id}'s (${status})`;
  return `  ✓ registry: the row of ${host} is ${status}`;
}

async function stageHost(ctx) {
  const { out, args } = ctx;
  const cfg = await ctx.loadConfig();
  const host = args.host;
  if (!cfg.zone) throw new Stop(`FRONT_DOOR_APP_ZONE is not in ${ctx.configPath} — add the line FRONT_DOOR_APP_ZONE=<the platform domain app hosts live under>; nothing was written`);
  if (!L.isUnderZone(host, cfg.zone)) {
    if (!args.allowOtherZone) throw new Stop(`${host} is not under the platform domain ${cfg.zone} — a firm's own domain takes --allow-other-zone; nothing was written`);
    out(`  ! ${host} is outside ${cfg.zone} (--allow-other-zone)`);
  }
  const conn = await ctx.db();
  await L.assertHostsShape(conn);
  const rows = await L.readHosts(conn);
  out(`  · ${ctx.dbLabel || 'the database'}: hosts holds ${rows.length ? rows.map((h) => `${h.hostname} [${h.role}]`).join(', ') : 'no row'}`);
  const reg = await registryOf(ctx, conn);
  if (args.public) return hostPublic(ctx, conn, host, reg);
  if (args.portal) return hostPortal(ctx, conn, host, reg);
  const have = rows.find((r) => r.hostname === host);
  if (!args.apply) {
    if (!have || (have.role === 'app' && have.status === 'active' && have.brand_id == null)) { const said = await registryPlanSaid(conn, reg, host, 'app', 'active'); if (said) out(said); }
    if (have && have.role === 'app' && have.status === 'active' && have.brand_id == null) return go(`CHECK passed: ${host} is an active app host already (id ${have.id}); nothing left to write.`, `Fred: runbook steps 6 and 7 (the Cache Rule, then the route ${host}/*)`);
    if (have) return noGo(`${host} is already a row (id ${have.id}, role '${have.role}', status '${have.status}'${have.brand_id != null ? `, brand ${have.brand_id}` : ''}) that this stage will not change.`);
    return go(`CHECK passed, nothing written. --apply will insert ${host} as role 'app', active, the firm's, not primary.`, `${CMD} host --apply --host ${host}`);
  }
  await assertLandedTree(ctx, 'host');
  const r = await L.ensureAppHost(conn, host, reg);
  { const said = registryDoneSaid(reg, host, r.registry, 'active'); if (said) out(said); }
  if (!r.wrote) return go(`${host} is an active app host already (id ${r.row.id}); nothing was written.`, `Fred: runbook steps 6 and 7 (the Cache Rule, then the route ${host}/*), then ${CMD} check --host ${host}`);
  out(`  ✓ inserted ${host} as an app host (id ${r.row.id})`);
  return go(`${host} is an app host (id ${r.row.id}). Every instance reads the host list again within 60 s — wait a minute before routing.`, `Fred: runbook steps 6 and 7 (the Cache Rule, then the route ${host}/*), then ${CMD} check --host ${host}`);
}

/**
 * `host --public --brand N`: the row of a brand's public host. The read-only
 * run asks lib's planPublicHost — the same judgement --apply makes inside its
 * transaction — so it refuses what --apply refuses and names what it inserts.
 */
async function hostPublic(ctx, conn, host, reg) {
  const { out, args } = ctx;
  const next = `Fred: ${PUBLIC_RUNBOOK} (the Cache Rule, then the path routes), then ${CMD} check --host ${host}`;
  const primary = (n) => (n ? 'primary (the brand has no other active public host)' : 'not primary (the brand has an active public host already)');
  if (!args.apply) {
    await L.assertBrandsShape(conn);
    const p = await L.planPublicHost(conn, host, args.brand);
    { const said = await registryPlanSaid(conn, reg, host, 'public', 'active'); if (said) out(said); }
    if (p.row) return go(`CHECK passed: ${host} is an active public host of ${L.brandLabel(p.brand)} already (id ${p.row.id}); nothing left to write.`, next);
    return go(`CHECK passed, nothing written. --apply will insert ${host} as role 'public', active, ${L.brandLabel(p.brand)}, ${primary(p.isPrimary)}, no redirect.`,
      `${CMD} host --public --brand ${args.brand} --apply --host ${host}${args.allowOtherZone ? ' --allow-other-zone' : ''}`);
  }
  await assertLandedTree(ctx, 'host');
  const r = await L.ensurePublicHost(conn, host, args.brand, reg);
  { const said = registryDoneSaid(reg, host, r.registry, 'active'); if (said) out(said); }
  if (!r.wrote) return go(`${host} is an active public host of ${L.brandLabel(r.brand)} already (id ${r.row.id}); nothing was written.`, next);
  const isPrimary = Number(r.row.is_primary) === 1;
  out(`  ✓ inserted ${host} as a public host of ${L.brandLabel(r.brand)}, ${primary(isPrimary ? 1 : 0)} (id ${r.row.id})`);
  return go(`${host} is a public host of ${L.brandLabel(r.brand)} (id ${r.row.id})${isPrimary ? ', and its primary: the brand\'s client links are minted on it unless brands.public_url names another base' : ''}. Every instance reads the host list again within 60 s — wait a minute before routing.`, next);
}

/** Why a Workers Routes call is not a success, safe to print: a 401 / 403 names the permission THIS call needs. */
function routeWhy(r) {
  if (r && !r.error && (r.status === 401 || r.status === 403)) return `HTTP ${r.status}: Cloudflare refused the API token — it is not a live token, or it lacks "Workers Routes: Edit" on the brand's zone (the token comes from ${API_TOKEN_VARS.join(', else ')})`;
  return cfWhy(r);
}

/**
 * `routes --host H`: the PATH ROUTES of a brand's public host on someone
 * else's site (lib PUBLIC_ROUTE_PATHS — every path the app's landing
 * allowlist serves, `/favicon.ico` aside).
 *
 * Read-only: the expected routes that name the Worker, the ones that do not
 * exist, and the WHOLE expression of the Cache Rule that goes with them
 * (lib publicCacheRuleExpression — the rule itself stays by hand: this stage
 * neither reads nor writes it).
 *
 * --apply creates the MISSING routes and nothing else: one POST each to
 * `/zones/<zone>/workers/routes` with the API token, `{ pattern, script,
 * request_limit_fail_open: false }` [docs 2026-12-20: Workers "Create Route"
 * takes pattern and script; a route's result carries request_limit_fail_open
 * — UNVERIFIED that the create call accepts the field, so the answer and the
 * list read afterwards are what is believed, and a route Cloudflare reports
 * as failing OPEN is a NO-GO]. It never edits and never deletes a route.
 *
 * REFUSED, before anything is asked of Cloudflare: a name that is not an
 * ACTIVE PUBLIC row of a BRAND — no row, a row that is off, an app host, a
 * portal host, the firm's own public host (the app on every path: one route
 * `<host>/*`), a client's own hostname (its zone is not ours). And, from
 * Cloudflare's lists: a hostname that is a Custom Domain or has a route
 * sending the whole of it (or more of it than the expected paths) to the
 * Worker, and an expected pattern that names another Worker or none — the
 * hands that put those there take them away (check --host says which).
 *
 * Run again it writes nothing: only what the list read at the start lacks is
 * created, and the list is read again after the last write and judged.
 */
async function stageRoutes(ctx) {
  const { out, args } = ctx;
  const host = args.host;
  const tail = 'Nothing was written';
  const all = L.PUBLIC_ROUTE_PATHS.length;
  const conn = await ctx.db();
  await L.assertHostsShape(conn);
  const rows = await L.readHosts(conn);
  const clientIds = await L.clientHostIds(conn);
  if (clientIds.has(host)) throw new Stop(`${host} is a client's own hostname (its row carries a custom hostname id): its zone is not ours and the whole hostname reaches the Worker through the platform zone — it has no path routes (${CMD} hostname status --host ${host}). ${tail}`);
  const any = rows.filter((r) => r.hostname === host);
  const row = any.find((r) => r.status === 'active');
  if (!any.length) throw new Stop(`${host} has no hosts row — path routes are for a brand's public host: ${CMD} host --public --brand <id> --host ${host} --allow-other-zone first (${PUBLIC_RUNBOOK}, step (a)). ${tail}`);
  if (!row) throw new Stop(`the hosts row of ${host} is '${String(any[0].status).slice(0, 20)}', not active — the app does not serve the host, and a routed host without an active row is refused (421). ${tail}`);
  const role = L.roleOf(row);
  if (role !== 'public') throw new Stop(`${host} is ${role === 'app' ? 'an app' : role === 'portal' ? 'a portal' : `a '${String(row.role).slice(0, 40)}'`} host, not a brand's public host: ${role === 'app' || role === 'portal' ? `the WHOLE hostname goes to the Worker (a Custom Domain or the route ${host}/*), never path routes` : 'this stage will not guess what it is'}. ${tail}`);
  if (row.brand_id == null) throw new Stop(`${host} is a public host of the FIRM (its row carries no brand): the app answers every path of it, so it takes the one route ${host}/* (${FIRM_RUNBOOK}), never path routes. ${tail}`);
  out(`  ✓ ${ctx.dbLabel || 'the database'}: ${host} is an active public host of brand ${row.brand_id} (id ${row.id})`);
  if (args.apply) {
    await assertLandedTree(ctx, 'routes');
    await assertAccountZone(ctx);
  }
  const show = (list) => list.map((r) => `${r.pattern} → ${r.script || '(no Worker)'}`).join('; ');
  /** The zone's lists, read and sorted → { trig, ws, pr } | { why } */
  const read = async () => {
    const trig = await cloudflareTriggers(ctx, host);
    if (!trig.zone || !trig.routes || !trig.domains) return { why: trig.notes.join('; ') || 'no answer' };
    return { trig, ws: wholeHostState(trig.routes, trig.domains, host), pr: publicRouteState(trig.routes, host) };
  };
  /**
   * A route of ours for ONE vendored file that is no longer expected: what a version bump leaves behind (the list names
   * each vendored file exactly, and this stage deletes nothing). The stage works beside it — the new name's route must
   * exist before the deploy that serves it, while pages already open still ask for the old one. Every other extra route
   * of ours is refused.
   */
  const stale = (s) => s.pr.extraOurs.filter((r) => { const x = L.routeSplit(r.pattern); return x.scheme === '' && x.host === host && /^\/(?:css|js)\/vendor\/[^*/]+$/.test(x.path); });
  const wide = (s) => s.pr.extraOurs.filter((r) => !stale(s).includes(r));
  /** What this stage will not work beside: each is somebody's hands to undo, and `check --host` marks it ✗. → text | null */
  const refusal = (s) => {
    // only OUR Worker as the hostname's origin is refused. A Custom Domain of ANOTHER Worker is the brand's own site, served
    // by a Worker: a route takes precedence over a Custom Domain on the same hostname (Cloudflare, Workers → Routes), so the
    // expected paths go to ours and every other path stays the site's — the first brand host is built exactly so
    if (s.ws.domain) return `${host} is a Custom Domain of ${WORKER}: the WHOLE hostname has that Worker for its origin — every page of the brand's own site would go to the app. Remove the Custom Domain by hand first (${CMD} check --host ${host})`;
    if (wide(s).length) return `a route sends more of ${host} to ${WORKER} than the expected paths: ${show(wide(s))} — pages of the brand's own site go to the app. Delete it by hand first; this stage deletes nothing (${CMD} check --host ${host})`;
    if (s.pr.foreign.length) return `an expected route of ${host} names another Worker or none: ${show(s.pr.foreign)}. Repoint each to ${WORKER} in place, by hand (${PUBLIC_RUNBOOK}, step (c)); this stage edits no route`;
    return null;
  };
  const s0 = await read();
  if (s0.why) throw new Stop(`the zone of ${host}, its routes or its Custom Domains could not be read (${s0.why}) — the zone must be a zone of the configured account, found by the host's last two labels (${PUBLIC_RUNBOOK}). ${tail}`);
  const no = refusal(s0);
  if (no) throw new Stop(`${no}. ${tail}`);
  const absent = s0.pr.missing.slice();
  out(`  · zone ${s0.trig.zone.name}: in the configured account`);
  if (s0.ws.otherDomains.length) out(`  · ${host} is a Custom Domain of another Worker (${s0.ws.otherDomains.map((d) => `${d.hostname} → ${d.service || '(no Worker)'}`).join('; ')}): the brand's own site. A route runs before a Custom Domain, so only the expected paths leave it; this stage leaves it as it is`);
  out(`  ${s0.pr.ours.length === all ? '✓' : '·'} expected routes of ${host} that name ${WORKER}: ${s0.pr.ours.length} of ${all}${s0.pr.ours.length ? ` — ${s0.pr.ours.map((r) => r.pattern).join('  ')}` : ''}`);
  if (s0.pr.overlap.length) out(`  ! route overlapping an expected path of ${host}: ${show(s0.pr.overlap)} — not ${WORKER}'s and not an expected pattern; this stage leaves it as it is (${CMD} check --host ${host})`);
  if (stale(s0).length) out(`  ! route of ${WORKER} for a vendored file the list no longer names: ${show(stale(s0))} — left as it is (a version bump's old file name). Delete it by hand once the deploy serving the new name is live; until then ${CMD} check --host ${host} marks it ✗`);
  out(`  ${absent.length ? '!' : '✓'} expected routes of ${host} that do not exist: ${absent.length ? absent.map((p) => host + p).join('  ') : 'none'}`);
  out(`  · the Cache Rule of the zone (Bypass cache) is set BY HAND and BEFORE the routes — this stage neither reads nor writes it (${PUBLIC_RUNBOOK}, step (b)). Its whole expression for ${host}:`);
  out(`      ${L.publicCacheRuleExpression(host)}`);
  const openNow = (s) => s.pr.ours.filter((r) => r.failOpen === true);
  const openText = (list) => `${list.length} route(s) of ${host} naming ${WORKER} FAIL OPEN (past the account's daily request limit the brand's own site would answer them): ${list.map((r) => r.pattern).join(', ')} — set each to "Fail closed (block)" by hand (${PUBLIC_RUNBOOK}, step (c)); this stage edits no route`;

  // every expected route of ours whose failure mode nobody stated: the list does not carry it, and no create answer of this run said `false`
  const saidClosed = new Set();
  const darkOf = (s) => s.pr.ours.filter((r) => typeof r.failOpen !== 'boolean' && !saidClosed.has(r.pattern)).map((r) => r.pattern);
  const sayDark = (s) => { const d = darkOf(s); if (d.length) out(`  ! Cloudflare did not state the failure mode of ${d.length} route(s) of ${host} naming ${WORKER}: ${d.join('  ')} — read each once in the dashboard: "Fail closed (block)" (${PUBLIC_RUNBOOK}, step (c))`); return d; };

  if (!args.apply) {
    sayDark(s0);
    if (openNow(s0).length) return noGo(`${openText(openNow(s0))}. ${tail}.`);
    if (!absent.length) return go(`all ${all} expected routes of ${host} name ${WORKER}; nothing to create.`, `${CMD} check --host ${host}`);
    return go(`CHECK passed, nothing written. --apply will create ${absent.length} route(s) to ${WORKER}, fail closed: ${absent.map((p) => host + p).join(', ')}. Save the Cache Rule expression above in the zone FIRST, by hand.`, `${CMD} routes --host ${host} --apply`);
  }

  // --apply: only what the list read above lacks, in the list's order; the first call that is not a success ends the writing
  const made = [];
  let stopped = null;
  let stoppedOnToken = false;   // a 401 / 403: the token, said in the reason itself — not a request the API refuses as such
  if (absent.length) ctx.apiToken('Cloudflare\'s Workers Routes API', 'a token with "Workers Routes: Edit" on the brand\'s zone');
  for (const p of absent) {
    const pattern = host + p;
    out(`  → POST the route ${pattern} → ${WORKER} (fail closed)`);
    const r = await ctx.cfApi('POST', `/zones/${s0.trig.zone.id}/workers/routes`, { pattern, script: WORKER, request_limit_fail_open: false });
    if (!cfOk(r)) { stoppedOnToken = !!r && !r.error && (r.status === 401 || r.status === 403); stopped = `${pattern}: ${routeWhy(r)}`; out(`  ✗ ${stopped}`); break; }
    made.push(pattern);
    const said = r.body.result && typeof r.body.result === 'object' ? r.body.result.request_limit_fail_open : undefined;
    if (said === false) saidClosed.add(pattern);
  }
  if (!absent.length) out('  · nothing to create: no request that changes anything was sent');
  // the end state, read again and judged — never taken from the answers of the calls above
  const s1 = absent.length ? await read() : s0;
  if (s1.why) return noGo(`${made.length} call(s) answered that a route was created${made.length ? ` (${made.join(', ')})` : ''}${stopped ? `, then a call failed (${stopped})` : ''}, and the zone's routes could not be read again (${s1.why}) — what stands now is not shown. Run ${CMD} routes --host ${host} --apply again: it creates only what is missing.`);
  // what this run created is read from the list, not from the answers: a call whose answer was lost may have written
  const created = absent.filter((p) => s1.pr.ours.some((r) => r.path === p)).map((p) => host + p);
  const wrote = created.length ? `${created.length} route(s) were created (${created.join(', ')})` : 'no route was created';
  const dark = sayDark(s1);   // judged on the list read again, over every route of ours — said on the NO-GO paths below too
  const no1 = refusal(s1);
  if (no1) return noGo(`${wrote}; read again, ${no1}.`);
  if (s1.pr.missing.length) return noGo(`${wrote}${stopped ? `, then a call failed (${stopped})` : ''}; ${s1.pr.missing.length} of the ${all} expected routes of ${host} still do not exist: ${s1.pr.missing.map((p) => host + p).join(', ')}. Run ${CMD} routes --host ${host} --apply again: it creates only what is missing.${stopped && !stoppedOnToken ? ` The same reason twice in a row means the API refuses the request itself: create the routes in the dashboard (${PUBLIC_RUNBOOK}, step (c)).` : ''}`);
  if (openNow(s1).length) return noGo(`${wrote}; ${openText(openNow(s1))}.`);
  if (created.length) out(`  ✓ read again: all ${all} expected routes of ${host} name ${WORKER}`);
  return go(`${created.length ? `${created.length} route(s) created; ` : ''}all ${all} expected routes of ${host} name ${WORKER}${created.length ? '' : '; nothing was written'}${dark.length ? ` — the failure mode of ${dark.length} route(s) was not stated by Cloudflare: read it in the dashboard (the ! line above)` : ''}.`, `${CMD} check --host ${host}`);
}

/**
 * `host --portal [--brand N]`: the row of a client-portal host — a brand's, or
 * the firm's own without --brand. As hostPublic: the read-only run asks lib's
 * planPortalHost, the judgement --apply makes inside its transaction.
 */
async function hostPortal(ctx, conn, host, reg) {
  const { out, args } = ctx;
  const brandId = args.brand == null ? null : args.brand;
  const cfg = await ctx.loadConfig();
  const routed = `Fred: ${PORTAL_RUNBOOK} (the Cache Rule, then the Custom Domain or the route ${host}/*), then ${CMD} check --host ${host}`;
  // a host outside the platform domain may be in a zone the platform's account does not hold: then neither a Custom
  // Domain nor a route can name it, and the way is hostname add --adopt. Under the platform domain: the text as it was
  const next = cfg.zone && L.isUnderZone(host, cfg.zone) ? routed
    : `${routed} — or, when the zone of ${host} is not in the platform's Cloudflare account: ${CMD} hostname add --host ${host} --adopt ((c), the third way; no Cache Rule of its own)`;
  // a row that holds a custom hostname id is ATTACHED already (hostname add --adopt): it takes no Cache Rule, Custom
  // Domain or route of its own, and is never sent to them
  const nextOf = async () => ((await L.clientHostIds(conn)).has(host)
    ? `${CMD} hostname status --host ${host} (the row is attached as a custom hostname: no Cache Rule, Custom Domain or route of its own), then ${CMD} check --host ${host}`
    : next);
  const of = (brand) => (brand ? `of ${L.brandLabel(brand)}` : 'of the firm (no brand)');
  if (!args.apply) {
    if (brandId !== null) await L.assertBrandsShape(conn);
    const p = await L.planPortalHost(conn, host, brandId);
    { const said = await registryPlanSaid(conn, reg, host, 'portal', 'active'); if (said) out(said); }
    if (p.row) return go(`CHECK passed: ${host} is an active portal host ${of(p.brand)} already (id ${p.row.id}); nothing left to write.`, await nextOf());
    out(`  ! before the row: a portal host answers 404 to every path that is not the portal's — look at the portal cards' links and the portal logo / favicon / logo-link settings first (${PORTAL_RUNBOOK}, "Before the row")`);
    return go(`CHECK passed, nothing written. --apply will insert ${host} as role 'portal', active, ${L.portalOwner(p.brand)}, not primary, no redirect.`,
      `${CMD} host --portal${brandId !== null ? ` --brand ${brandId}` : ''} --apply --host ${host}${args.allowOtherZone ? ' --allow-other-zone' : ''}`);
  }
  await assertLandedTree(ctx, 'host');
  const r = await L.ensurePortalHost(conn, host, brandId, reg);
  { const said = registryDoneSaid(reg, host, r.registry, 'active'); if (said) out(said); }
  if (!r.wrote) return go(`${host} is an active portal host ${of(r.brand)} already (id ${r.row.id}); nothing was written.`, await nextOf());
  out(`  ✓ inserted ${host} as a portal host ${of(r.brand)} (id ${r.row.id})`);
  return go(`${host} is a portal host ${of(r.brand)} (id ${r.row.id}): the app serves the client portal there and nothing else. Every instance reads the host list again within 60 s — wait a minute before routing.`, next);
}

// ─────────────────────────────────────────────────────────────────────────────
// a client's own hostname: platform / hostname add | status | remove | release
// ─────────────────────────────────────────────────────────────────────────────

/** A custom-hostname API answer that is a success: 2xx and the envelope's `success: true` [docs 2026-12-10: every example]. */
const cfOk = (r) => !!r && !r.error && r.status >= 200 && r.status < 300 && !!r.body && r.body.success === true;

/**
 * Why an API answer is not a success, safe to print. A 401 / 403 is said as
 * what it is — the API token — and the token itself is in no message: only
 * the HTTP status and Cloudflare's own first error are read.
 */
function cfWhy(r) {
  if (!r) return 'no answer';
  if (r.error) return `no answer (${String(r.error).replace(/\s+/g, ' ').slice(0, 120)})`;
  if (r.status === 401 || r.status === 403) return `HTTP ${r.status}: Cloudflare refused the API token — it is not a live token, or it lacks "SSL and Certificates: Edit" on the platform zone (the token comes from ${API_TOKEN_VARS.join(', else ')})`;
  const e = r.body && Array.isArray(r.body.errors) && r.body.errors[0];
  return `HTTP ${r.status}${e ? `: ${String(e.code).slice(0, 12)} ${String(e.message == null ? '' : e.message).replace(/\s+/g, ' ').slice(0, 160)}` : ''}`;
}

const noPlatformZone = (ctx) => `FRONT_DOOR_PLATFORM_ZONE is not in ${ctx.configPath} — add the line FRONT_DOOR_PLATFORM_ZONE=<the zone client hostnames are created on> (${CLIENT_RUNBOOK}); nothing was sent`;

/**
 * The routes of the platform zone, sorted. Pure.
 *   star     `*` + `/*` naming the Worker — the route that takes every hostname of the zone, custom hostnames included
 *            [docs 2026-12-10, Cloudflare for SaaS "Workers as your fallback origin"]. No scheme: one written with
 *            https:// would leave http to nobody.
 *   foreign  EVERY route of the zone that names another Worker or none. Over-matched on purpose, and to the limit:
 *            "a more specific route can override" the star route, and when the client proxies their record "Worker
 *            routes can match that target hostname" — the docs' own example is `*.saasprovider.com/*` → None, where
 *            "requests bypass your Worker". No pattern of this zone can be shown NOT to take a client's request, and
 *            the zone carries nothing else, so each one is a fault.
 *   extra    other routes naming the Worker: harmless, and not needed.
 */
function platformRouteState(routes) {
  const list = routes || [];
  const isStar = (r) => { const p = L.routeSplit(r.pattern); return p.scheme === '' && p.host === '*' && p.path === '/*'; };
  return {
    star: list.filter((r) => r.script === WORKER && isStar(r)),
    foreign: list.filter((r) => r.script !== WORKER),
    extra: list.filter((r) => r.script === WORKER && !isStar(r)),
  };
}

/**
 * The custom hostname named exactly `hostname` on zone `zoneId`, by the list
 * endpoint's `hostname` filter [docs 2026-12-10, List Custom Hostnames:
 * query `hostname` "Fully qualified domain name to match against", `page`,
 * `per_page` (5–1000, default 20), `result_info.total_pages`]. The filter is
 * Cloudflare's; EQUALITY IS OURS — the page does not say the filter is exact,
 * so every page of what it returns is read and compared.
 * → { rec: the record | null } | { error }   (error is safe to print)
 */
async function findCustomHostname(ctx, zoneId, hostname) {
  const PER = 50;
  for (let page = 1; page <= 20; page += 1) {
    const r = await ctx.cfApi('GET', `/zones/${zoneId}/custom_hostnames?hostname=${encodeURIComponent(hostname)}&per_page=${PER}&page=${page}`);
    if (!cfOk(r) || !Array.isArray(r.body.result)) return { error: cfWhy(r) };
    const hit = r.body.result.find((x) => x && typeof x.hostname === 'string' && x.hostname.toLowerCase() === hostname);
    if (hit) return { rec: hit };
    const pages = Number((r.body.result_info || {}).total_pages);
    if (!Number.isFinite(pages)) {
      // no paging information: a short page is the whole answer, a full one may not be
      if (r.body.result.length >= PER) return { error: 'a full page with no result_info — whether there are more was not said' };
      return { rec: null };
    }
    if (pages <= page) return { rec: null };
  }
  return { error: 'more than 20 pages of custom hostnames matched the name' };
}

/**
 * Is the platform zone fit to carry a client's hostname? What `platform`
 * prints and what `hostname add`, `check --host` and `prove --host` hold a
 * client hostname to. The caller has made sure there is an API token.
 *   1. FRONT_DOOR_PLATFORM_ZONE is an ACTIVE zone of the configured account,
 *      by that exact name (the zone list is asked by name and account, and
 *      the answer's own name, account and status are compared);
 *   2. its route `*` + `/*` names the Worker and no route of the zone names
 *      another Worker or none (platformRouteState);
 *   3. its fallback origin is set, is the configured name, and is active
 *      [docs 2026-12-10, Get Fallback Origin: result.origin, result.status ∈ initializing | pending_deployment |
 *       pending_deletion | active | deployment_timed_out | deletion_timed_out, result.errors];
 *   4. the hostname quota [docs, same day, "Quotas and billing": allocated, used, exceeded, hard_cap] — a fact,
 *      a fault only at the API's own threshold;
 *   5. no custom hostname equals the zone's name [docs, getting started: "Do not configure a custom hostname which
 *      matches the zone name"].
 * → { zone: { id, name, plan } | null, rows: [[mark, what, text]], problems: [text], quota: { used, allocated } | null }
 */
async function platformFacts(ctx) {
  const cfg = await ctx.loadConfig();
  const pz = cfg.platformZone;
  const f = { zone: null, rows: [], problems: [], quota: null };
  const bad = (what, text) => { f.rows.push(['✗', what, text]); f.problems.push(`${what}: ${text}`); };
  const good = (what, text) => f.rows.push(['✓', what, text]);
  const note = (what, text) => f.rows.push(['!', what, text]);

  const z = await ctx.cfGet(`/zones?name=${encodeURIComponent(pz)}&account.id=${cfg.account}`);
  if (z.error || !z.body || z.body.success !== true || !Array.isArray(z.body.result)) { bad('platform zone', `Cloudflare did not say whether ${pz} is a zone of the configured account (${z.error || 'HTTP ' + z.status})`); return f; }
  const hit = z.body.result.find((x) => x && x.name === pz);
  if (!hit) { bad('platform zone', `${pz} is NOT a zone of the configured account — add the zone to the account (${CLIENT_RUNBOOK}, the one-time setup), or correct FRONT_DOOR_PLATFORM_ZONE`); return f; }
  if (String((hit.account || {}).id || '').toLowerCase() !== cfg.account) { bad('platform zone', `Cloudflare lists ${pz} under another account than the configured one`); return f; }
  if (hit.status !== 'active') { bad('platform zone', `${pz} is "${String(hit.status).slice(0, 20)}" at Cloudflare, not active — until its nameservers are in place its routes and its custom hostnames do nothing`); return f; }
  f.zone = { id: hit.id, name: pz, plan: (hit.plan || {}).name || null };
  good('platform zone', `${pz}: an active zone of the configured account, plan ${f.zone.plan || 'unknown'}`);

  const show = (list) => list.map((r) => `${r.pattern} → ${r.script || '(no Worker)'}`).join('; ');
  const r = await ctx.cfGet(`/zones/${f.zone.id}/workers/routes`);
  if (r.error || !r.body || !r.body.success || !Array.isArray(r.body.result)) bad('routes of the platform zone', `unread (${r.error || 'HTTP ' + r.status}) — that */* names ${WORKER}, and that nothing else takes a hostname of the zone, was not shown`);
  else {
    const rs = platformRouteState(r.body.result.map((x) => ({ pattern: x.pattern, script: x.script || null })));
    if (rs.star.length) good('route */* of the platform zone', `→ ${WORKER}: every hostname of the zone, custom hostnames included, goes to the Worker`);
    else bad('route */* of the platform zone', `no route */* names ${WORKER} — a client's hostname would reach the fallback origin record, which has nothing behind it. Add the route */* → ${WORKER} on ${pz} (${CLIENT_RUNBOOK})`);
    if (rs.foreign.length) bad('other routes of the platform zone', `${show(rs.foreign)} — not ${WORKER}: a more specific route overrides */*, and when a client proxies their own record the routes are matched against OUR target hostname, so no such route can be shown to leave a client's request alone. The platform zone carries nothing else: delete ${rs.foreign.length === 1 ? 'it' : 'them'}`);
    if (rs.extra.length) note('more routes of the platform zone', `${show(rs.extra)} — they name ${WORKER} too; */* already covers them`);
  }

  const fb = await ctx.cfApi('GET', `/zones/${f.zone.id}/custom_hostnames/fallback_origin`);
  const fo = cfOk(fb) && fb.body.result && typeof fb.body.result === 'object' ? fb.body.result : null;
  if (!fo) bad('fallback origin', `not set, or unread (${cfWhy(fb)}) — ${CLIENT_RUNBOOK}, the one-time setup`);
  else {
    const origin = String(fo.origin || '').toLowerCase();
    const errs = (Array.isArray(fo.errors) ? fo.errors : []).map((e) => String(e).replace(/\s+/g, ' ').slice(0, 160)).join(' / ');
    if (origin !== cfg.fallbackOrigin) bad('fallback origin', `Cloudflare has "${origin.slice(0, 120)}", the config says ${cfg.fallbackOrigin} — correct the one that is wrong`);
    else if (fo.status !== 'active') bad('fallback origin', `${origin} is "${String(fo.status).slice(0, 30)}", not active${errs ? ` (${errs})` : ''}`);
    else good('fallback origin', `${origin}, active`);
  }

  const q = await ctx.cfApi('GET', `/zones/${f.zone.id}/custom_hostnames/quota`);
  const qr = cfOk(q) && q.body.result && typeof q.body.result === 'object' ? q.body.result : null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  if (!qr || num(qr.used) == null || num(qr.allocated) == null) note('hostname quota', `unread (${qr ? 'the answer carries no used / allocated' : cfWhy(q)})`);
  else {
    f.quota = { used: qr.used, allocated: qr.allocated };
    const cap = num(qr.hard_cap);
    const text = `${qr.used} used of ${qr.allocated} included${cap != null ? `; the API refuses a new one at ${cap}` : ''}`;
    if (cap != null && qr.used >= cap) bad('hostname quota', `${text} — reached: Cloudflare will create no more`);
    else if (qr.exceeded === true || qr.used >= qr.allocated) note('hostname quota', `${text} — at or past the included number: each further hostname is billed`);
    else good('hostname quota', text);
  }

  const own = await findCustomHostname(ctx, f.zone.id, pz);
  if (own.error) bad('custom hostname equal to the zone name', `unread (${own.error})`);
  else if (own.rec) bad('custom hostname equal to the zone name', `${pz} itself is a custom hostname of the zone — Cloudflare says never to make one; delete it in the dashboard (SSL/TLS → Custom Hostnames)`);
  else good('custom hostname equal to the zone name', 'none');
  return f;
}

/** platformFacts, as a precondition: every row printed, and a Stop naming the first fault. → the facts */
async function assertPlatform(ctx, tail) {
  const pf = await platformFacts(ctx);
  if (pf.problems.length) {
    for (const [mark, what, text] of pf.rows) if (mark !== '✓') ctx.out(`  ${mark} ${what}: ${text}`);
    throw new Stop(`the platform zone is not in order — ${pf.problems[0]}${pf.problems.length > 1 ? ` (and ${pf.problems.length - 1} more above)` : ''}. Put it right (${CMD} platform shows every line). ${tail}`);
  }
  ctx.out(`  ✓ the platform zone ${pf.zone.name} is in order: active, */* → ${WORKER} and no other route's Worker, the fallback origin active${pf.quota ? `; ${pf.quota.used} of ${pf.quota.allocated} hostnames used` : ''}`);
  return pf;
}

async function stagePlatform(ctx) {
  const { out } = ctx;
  const cfg = await ctx.loadConfig();
  if (!cfg.platformZone) throw new Stop(noPlatformZone(ctx));
  ctx.apiToken();
  const rows = [];
  const row = (what, value, mark = ' ') => { rows.push([mark, what, value]); };
  row('config', `platform zone ${cfg.platformZone}; CNAME target ${cfg.cnameTarget}; fallback origin ${cfg.fallbackOrigin}; the API token comes from ${ctx.apiTokenVar}`);
  const w = await assertWrangler(ctx);
  row('wrangler', `${w.version}, logged in — its token reads the zone and its routes; the API token reads the custom hostnames`, '✓');
  const pf = await platformFacts(ctx);
  for (const [mark, what, text] of pf.rows) row(what, text, mark);

  const conn = await ctx.db();
  await L.assertHostsShape(conn);
  const hosts = await L.readHosts(conn);
  const same = hosts.filter((h) => h.hostname === cfg.platformZone);
  const under = hosts.filter((h) => L.isUnderZone(h.hostname, cfg.platformZone));
  if (same.length) row('hosts row equal to the zone name', `${same.map((h) => `${h.hostname} [${h.role}, ${h.status}] (id ${h.id})`).join('; ')} — the zone's own name is never a host of the app: its */* route answers it, and it is not a custom hostname. Remove the row in the SU db console`, '✗');
  else row('hosts row equal to the zone name', 'none', '✓');
  if (under.length) row('hosts rows under the platform zone', `${under.map((h) => `${h.hostname} [${h.role}, ${h.status}]`).join('; ')} — the platform zone carries the fallback origin and the CNAME target and nothing else; look at these`, '!');
  const mode = await liveMode(ctx, conn);
  const modeNo = modeRefusal(mode);
  row('front-door mode', modeNo || `${mode.mode}: a hostname the app has no active row for is refused (421)`, modeNo ? '✗' : '✓');
  const migrated = await L.hasCustomHostnameColumn(conn);
  const ids = await L.clientHostIds(conn);
  if (!migrated) row('hosts.cf_custom_hostname_id', `the column does not exist — this slice's migration has not run here: ${L.CF_MIGRATION}`, '!');
  else row('client hostnames in the hosts table', ids.size ? [...ids].map(([h, c]) => `${h} [${c.status}${c.adopted ? ', adopted' : ''}]`).join('; ') : 'none', '✓');
  const marked = migrated && await L.hasAdoptedColumn(conn);
  if (migrated && !marked) row(`hosts.${L.CF_ADOPTED_COLUMN}`, `the column does not exist — the migration that marks an adopted host has not run here: ${L.CF_ADOPTED_MIGRATION}. Every hostname stage is a NO-GO until it has`, '!');

  out('');
  const wide = Math.max(...rows.map((x) => x[1].length));
  for (const [mark, what, value] of rows) out(`  ${mark} ${what.padEnd(wide)}  ${value}`);
  out('');
  out('  ✓ as it should be   ! read this   ✗ wrong   (blank) a fact');
  out('');
  if (rows.some((x) => x[0] === '✗')) return noGo(`a line above is marked ✗ — the platform zone is not ready for a client's hostname (${CLIENT_RUNBOOK}, the one-time setup).`);
  const used = pf.quota ? ` ${pf.quota.used} of ${pf.quota.allocated} included hostnames are used.` : '';
  if (!migrated) return go(`the platform zone ${cfg.platformZone} is ready for client hostnames.${used} The hosts table is not: its migration has not run.`, `${L.CF_MIGRATION} (a read-only CHECK), then with --apply`);
  if (!marked) return go(`the platform zone ${cfg.platformZone} is ready for client hostnames.${used} The hosts table is not: the migration that marks an adopted host has not run.`, `${L.CF_ADOPTED_MIGRATION} (a read-only CHECK), then with --apply`);
  return go(`the platform zone ${cfg.platformZone} is ready for client hostnames.${used}`, `${CMD} hostname add --host <the client's hostname> [--brand <id>]`);
}

/**
 * The front-door mode in effect, as the app derives it [src lib/frontDoor.js:
 * the env var FRONT_DOOR_MODE wins when it names a mode, else the row
 * `front_door_mode`, else off]. → { mode: 'off' | 'accept' | 'enforce' } or
 * { mode: null, why } when the service's env could not be read.
 */
async function liveMode(ctx, conn) {
  const svc = await ctx.service();
  if (svc.error) return { mode: null, why: `the Cloud Run service was not read (gcloud: ${svc.error}), so the env var that wins is unknown` };
  const known = (m) => (['off', 'accept', 'enforce'].includes(m) ? m : null);
  const envMode = svc.stub || svc.env.FRONT_DOOR_MODE == null ? null : String(svc.env.FRONT_DOOR_MODE).trim().toLowerCase();
  await L.assertSettingsShape(conn);
  const [rows] = await conn.query("SELECT `value` AS v FROM app_settings WHERE `key` = 'front_door_mode'");
  const rowMode = rows[0] && rows[0].v ? String(rows[0].v).trim().toLowerCase() : null;
  return { mode: known(envMode) || known(rowMode) || 'off' };
}

/** Why a client's hostname may not be created or turned on under this mode — null when it may. */
function modeRefusal(m) {
  if (m.mode === 'accept' || m.mode === 'enforce') return null;
  if (m.mode === null) return `the front-door mode is unknown — ${m.why}. A client's hostname is created and turned on only when the app is known to run accept or enforce`;
  return `the app runs front-door mode ${m.mode}: there it refuses NO host, so a client's hostname whose row is pending or off would be served the staff app the moment its DNS points at us. A client's hostname needs mode accept or enforce (runbook step 4)`;
}

async function assertModeRefusesStrangers(ctx, conn, tail) {
  const m = await liveMode(ctx, conn);
  const no = modeRefusal(m);
  if (no) throw new Stop(`${no}. ${tail}`);
  ctx.out(`  ✓ the app runs front-door mode ${m.mode}: a hostname it has no active row for is refused (421)`);
  return m.mode;
}

// What OUR app answers, through the Worker, to a request for a host it has no
// active row for — a copy; tests/frontDoorScript.test.js reads lib/frontDoor.js
// and fails when it no longer holds these.
//   [src lib/frontDoor.js middleware: res.set(REFUSAL_HEADER, REFUSAL_UNKNOWN_HOST);
//    refuse(res, 421, 'Misdirected Request'); refuse():
//    res.status(status).set('Cache-Control', 'no-store').type('text/plain').send(text)]
// It is reached only by a request that carried the Worker's secret (fromDoor)
// for a host the app does not know: accept and enforce alike.
const APP_UNKNOWN_HOST_STATUS = 421;
const APP_UNKNOWN_HOST_BODY = 'Misdirected Request';
const APP_REFUSAL_HEADER = 'x-yc-refused';          // a name of ours, on this answer and no other
const APP_REFUSAL_UNKNOWN_HOST = 'unknown-host';

/** Why an answer is NOT the app's refusal of an unknown host come through Cloudflare — null when it is. Pure. */
function notOurMisdirect(r) {
  if (!r || r.status !== APP_UNKNOWN_HOST_STATUS) return `answered ${r && r.status}, not the app's ${APP_UNKNOWN_HOST_STATUS} for a host it has no active row for`;
  const h = r.headers || {};
  if (!h['cf-ray']) return `answered ${APP_UNKNOWN_HOST_STATUS} with no cf-ray header — the answer did not come through Cloudflare (is the client's DNS record in place?)`;
  const squeeze = (v) => String(v == null ? '' : v).toLowerCase().replace(/\s+/g, '');
  if (squeeze(h['cache-control']) !== 'no-store') return `answered ${APP_UNKNOWN_HOST_STATUS} with Cache-Control "${String(h['cache-control'] == null ? '' : h['cache-control']).slice(0, 80)}", not the app's "no-store"`;
  if (!/^text\/plain\b/i.test(String(h['content-type'] || ''))) return `answered ${APP_UNKNOWN_HOST_STATUS} with a content type that is not the app's text/plain`;
  const body = Buffer.isBuffer(r.body) ? r.body.toString('utf8') : String(r.body == null ? '' : r.body);
  if (body !== APP_UNKNOWN_HOST_BODY) return `answered ${APP_UNKNOWN_HOST_STATUS} with a body that is not the app's`;
  if (String(h[APP_REFUSAL_HEADER] == null ? '' : h[APP_REFUSAL_HEADER]).trim() !== APP_REFUSAL_UNKNOWN_HOST) return `answered ${APP_UNKNOWN_HOST_STATUS} without the app's own ${APP_REFUSAL_HEADER}: ${APP_REFUSAL_UNKNOWN_HOST} header — another server's 421, or a build of the app older than that header`;
  return null;
}

/** Where a request for `host` is sent: the host itself over https — in a rehearsal, this machine. */
function hostVia(ctx, host) {
  if (!ctx.stub) return `https://${host}`;
  let u = null;
  try { u = new URL(ctx.env.FRONT_DOOR_STUB_HOST_URL || ''); } catch (_) { /* below */ }
  if (!u || !isLoopbackUrl(u)) throw new Stop('a rehearsal talks to this machine only: FRONT_DOOR_STUB_HOST_URL must be http on 127.0.0.1 or localhost');
  return u.origin;
}

/**
 * Before a PENDING client hostname is turned on: does the name, asked
 * WITHOUT a key, reach OUR app through OUR Worker? While its row is pending
 * the app answers a request the Worker sent for it with its refusal of an
 * unknown host (notOurMisdirect) — the one answer the app gives only to a
 * request that carried the Worker's secret for a host it does not know. Per
 * address family, as keylessFamilies: a family with no road is untested; a
 * family that answers anything else, or fails any other way (a certificate
 * that does not verify is one), ends the stage; one must pass. No request
 * carries a key. The answer carries a header of ours (APP_REFUSAL_HEADER),
 * which no other server sends by accident; it is a fixed value, not a
 * secret, so whoever controls the name could imitate it — as the key gate's
 * 401 could be — and would only turn on a name that does not serve. It shows
 * the name is proxied by Cloudflare to something answering as our gate
 * does, over a certificate this machine verified.
 * Throws Stop otherwise. → the families that passed.
 */
async function pendingHostFamilies(ctx, host, tail) {
  const via = hostVia(ctx, host);
  const families = [];
  const unreached = [];
  for (const fam of [4, 6]) {
    let r;
    try { r = await ctx.req(via + DIAG, { family: fam }); } catch (e) {
      if (!NO_ROAD.has(e.code)) throw new Stop(`over IPv${fam}, ${host}${DIAG} asked without a key ended in ${String(e.code || e.message).slice(0, 60)} — not a missing network (a certificate that does not verify ends so): the name is not shown to reach the app. ${tail}`);
      unreached.push(`IPv${fam}: ${e.code || e.message}`); ctx.out(`  · IPv${fam}: ${host} not reachable over it from this machine (${e.code || e.message}) — untested`); continue;
    }
    const why = notOurMisdirect(r);
    if (why) throw new Stop(`over IPv${fam}, ${host}${DIAG} ${why} — while its row is pending, the app answers a request the Worker sends for it with ${APP_UNKNOWN_HOST_STATUS} "${APP_UNKNOWN_HOST_BODY}", no-store; anything else means the name does not reach our app through our Worker (the client's DNS record, a proxy of the client's in front of us, the platform zone's route, the Worker's secret) or an instance has no host list yet (wait a minute). ${tail}`);
    families.push(fam);
  }
  if (!families.length) throw new Stop(`${host} did not answer over either address family (${unreached.join('; ')}) — it is not shown to reach the app. ${tail}`);
  ctx.out(`  ✓ asked without a key over ${families.map((f) => 'IPv' + f).join(' and ')}, ${host} answers as the app does for a host it has no active row for (${APP_UNKNOWN_HOST_STATUS}, through Cloudflare, over a certificate this machine verified): the name reaches our app through our Worker`);
  return families;
}

/**
 * What every `hostname` stage starts with: the platform zone is configured,
 * an API token is there, and the hosts table has the column — in that order,
 * each a NO-GO that names what to do, none having sent anything.
 */
async function hostnameStart(ctx) {
  const cfg = await ctx.loadConfig();
  if (!cfg.platformZone) throw new Stop(noPlatformZone(ctx));
  ctx.apiToken();
  const conn = await ctx.db();
  await L.assertHostsShape(conn);
  await L.assertCustomHostnameColumn(conn);
  return { cfg, conn };
}

/** The platform zone's id for a stage that needs nothing else of it: an active zone of the configured account, by name. Throws Stop. */
async function platformZoneId(ctx, tail) {
  const cfg = await ctx.loadConfig();
  const z = await ctx.cfGet(`/zones?name=${encodeURIComponent(cfg.platformZone)}&account.id=${cfg.account}`);
  if (z.error || !z.body || z.body.success !== true || !Array.isArray(z.body.result)) throw new Stop(`Cloudflare did not say whether ${cfg.platformZone} is a zone of the configured account (${z.error || 'HTTP ' + z.status}). ${tail}`);
  const hit = z.body.result.find((x) => x && x.name === cfg.platformZone);
  if (!hit || String((hit.account || {}).id || '').toLowerCase() !== cfg.account) throw new Stop(`${cfg.platformZone} is not a zone of the configured account — ${CMD} platform. ${tail}`);
  if (hit.status !== 'active') throw new Stop(`the platform zone ${cfg.platformZone} is "${String(hit.status).slice(0, 20)}" at Cloudflare, not active — ${CMD} platform. ${tail}`);
  return hit.id;
}

const ownerOf = (brand) => (brand ? L.brandLabel(brand) : 'the firm (no brand)');
const ownerOfRow = (row) => (row.brand_id == null ? 'the firm (no brand)' : `brand ${row.brand_id}`);
// the ONE record a tenant's DNS gets. At a zone's apex it is a CNAME too — possible only where the DNS host flattens
// it, which `hostname add --apex` has shown (the zone is hosted at Cloudflare). Never proxied by the tenant: DNS only.
const looksApex = (host) => host.split('.').length < 3;
const dnsRecord = (cfg, host, apex = false) => `${host}  CNAME  ${cfg.cnameTarget}${apex ? '   (at the zone\'s apex, "@": DNS only — Cloudflare flattens it)' : ''}`;
/**
 * The record as the stages AFTER `hostname add` name it (status, remove). Only `add` is told --apex; no row stores
 * it, and a label count cannot tell a three-label apex (their-firm.co.uk) from a subdomain. So: a name of two labels
 * IS an apex and is said so; a longer one is named by its full name — right wherever it lives — and `apexNote` adds,
 * on a line of its own, what that record is called where the name is its zone's apex. Nothing is guessed.
 */
const recordSaid = (cfg, host) => dnsRecord(cfg, host, looksApex(host));
const apexNote = (host) => (looksApex(host) ? null : `if ${host} is its zone's apex (a name added with --apex), that record is the "@" of the zone: DNS only, and Cloudflare flattens it. No row stores which it is, and the number of labels does not say`);
const primarySaid = (n) => (n ? 'primary (its owner has no other active public host: the owner\'s client links are minted on it)' : 'not primary (its owner has an active public host already)');

/**
 * `hostname add --apex`: an apex can carry the CNAME only where its DNS host
 * flattens it — a zone hosted at Cloudflare [docs 2026-12-16, CNAME
 * flattening: at the apex, on every plan]. Shown by the name's own public NS
 * records, asked through the DNS seam the `zone` stage uses: every one must
 * end in .ns.cloudflare.com. A name with no NS records is not an apex (or
 * does not resolve); a question that failed any other way is "unread". Each
 * is a Stop: nothing is created on an apex that was not shown to be there.
 */
async function assertApexAtCloudflare(ctx, host, tail) {
  let ns;
  try { ns = await ctx.dns(null, host, 'NS'); } catch (e) {
    const code = String((e && (e.code || e.message)) || 'error').slice(0, 40);
    if (e && DNS_NONE.has(e.code)) throw new Stop(`--apex: ${host} has no NS records of its own (${code}) — it is not the apex of a zone, or the zone does not resolve. --apex is for a zone's apex, and only one hosted at Cloudflare. ${tail}`);
    throw new Stop(`--apex: the public NS records of ${host} were not read (${code}) — that its zone is hosted at Cloudflare is not shown, and an apex is attached only when it is. ${tail}`);
  }
  const names = (Array.isArray(ns) ? ns : []).map((n) => String(n).toLowerCase().replace(/\.$/, '')).filter(Boolean);
  if (!names.length) throw new Stop(`--apex: the public NS answer for ${host} is empty — that its zone is hosted at Cloudflare is not shown. ${tail}`);
  const elsewhere = names.filter((n) => !/^[a-z0-9-]+\.ns\.cloudflare\.com$/.test(n));
  if (elsewhere.length) throw new Stop(`--apex: the zone of ${host} is not hosted at Cloudflare — its public NS records name ${names.slice(0, 6).join(', ')}. An apex can point a CNAME at us only where its DNS host flattens it; move the zone's DNS to Cloudflare first (${FIRM_RUNBOOK}), or use a subdomain. ${tail}`);
  ctx.out(`  ✓ ${host} is the apex of a zone hosted at Cloudflare (public NS: ${names.join(', ')}): a CNAME at the apex is flattened there`);
}

/**
 * Does `host` reach the app on a ROAD OF ITS OWN — a Cloud Run domain mapping
 * of the service — at this moment, whatever Cloudflare for SaaS does? Asked
 * only where that is the question: `hostname add --adopt` and `hostname
 * release` both leave the row ACTIVE on that road, so it must stand now, and
 * `hostname status` / `check --host` say whether an adopted host's undo still
 * stands. It decides nothing about what a row IS: that is the row's adoption
 * mark (lib isAdopted), and `hostname remove` never asks this.
 * → { road, text }   road: 'own' (a mapping of the service, Ready, its certificate provisioned) | 'none' (read, and
 *   there is none) | 'other' (a mapping that is not the service's) | 'notready' | 'unread'. Only 'own' permits
 *   an adoption or a release.
 *   [gcloud beta run domain-mappings describe — ctx.domainMapping, where the answer's shape is recorded]
 * A rehearsal asks gcloud nothing: FRONT_DOOR_STUB_DOMAIN_MAPPINGS lists the names that have one.
 */
async function directRoad(ctx, host) {
  let m;
  if (ctx.stub) {
    const have = String(ctx.env.FRONT_DOOR_STUB_DOMAIN_MAPPINGS || '').split(',').map((h) => h.trim()).filter(Boolean);
    m = have.includes(host) ? { exists: true, ready: true, cert: true, route: SERVICE.name } : { missing: true };
  } else m = await ctx.domainMapping(host);
  if (m.missing) return { road: 'none', text: `gcloud finds no Cloud Run domain mapping of ${host}: the platform is the name's only road to the app` };
  if (!m.exists) return { road: 'unread', text: `whether ${host} has a Cloud Run domain mapping was not read (${String(m.error || m.skipped || 'no answer').slice(0, 200)})` };
  if (m.route !== SERVICE.name) return { road: 'other', text: `the Cloud Run domain mapping of ${host} names ${m.route ? `"${String(m.route).slice(0, 60)}"` : 'no service'}, not ${SERVICE.name}` };
  if (!m.ready || !m.cert) return { road: 'notready', text: `the Cloud Run domain mapping of ${host} exists but is not ready (Ready ${m.ready ? 'True' : 'not True'}, CertificateProvisioned ${m.cert ? 'True' : 'not True'})` };
  return { road: 'own', text: `${host} has a Cloud Run domain mapping of ${SERVICE.name}, Ready, its certificate provisioned` };
}
const releaseCmd = (host) => `${CMD} hostname release --host ${host} --apply`;

/**
 * An ACTIVE public (or, `kind` 'portal', portal) row that holds no custom hostname id: does Cloudflare hold a custom
 * hostname of that name all the same? That is an ADOPTION that stopped half-way — the POST done, the row not written. Read-only (GET), and asked
 * only where the platform zone is configured and an API token is at hand.
 * → null (not asked, or asked and Cloudflare has none: the caller's own judgement of the row stands)
 *   | { text }   the NO-GO text naming both ways on
 *   | { unread } asked and not answered — the caller says Cloudflare was not read, never "a host attached by path routes"
 */
async function halfAdopted(ctx, host, kind = 'public') {
  // not asked at all — no platform zone configured, no token at hand: null, and the caller's own judgement stands
  try {
    const cfg = await ctx.loadConfig();
    if (!cfg.platformZone) return null;
    ctx.apiToken();
  } catch (e) {
    if (e instanceof Stop) return null;
    throw e;
  }
  // asked, and not answered: SAID — an unread Cloudflare is not "no custom hostname of that name"
  let found;
  try {
    const zid = await platformZoneId(ctx, '');
    found = await findCustomHostname(ctx, zid, host);
  } catch (e) {
    if (e instanceof Stop) return { unread: String(e.message).replace(/\s+/g, ' ').trim().slice(0, 200) };
    throw e;
  }
  if (found.error) return { unread: String(found.error).slice(0, 200) };
  if (!found.rec) return null;
  const st = L.customHostnameState(found.rec);
  return { text: `${host} is an active ${kind === 'portal' ? 'portal' : 'public'} row with NO custom hostname id, and Cloudflare HAS a custom hostname of that name (id ${String(st.id).slice(0, 36)}, status "${st.status}") — an adoption that stopped half-way: the hostname was created and the row was not written. ${kind === 'portal' ? 'The row is as it was' : 'The app serves the name as before'}. ${CMD} hostname add --host ${host} --adopt --apply goes on from there (it finds the hostname and writes only the row); ${releaseCmd(host)} deletes the custom hostname and leaves the row as it is. Nothing was written` };
}
/**
 * The way out for a row whose custom hostname no longer serves — chosen from the ROW's adoption mark, never from
 * anything read outside the database: an adopted host is released (its row stays active), any other client hostname
 * is removed (its row goes off). No line this script prints names `remove --apply` for a row that carries the mark:
 * every text that names a removal is chosen from the row (here, `hostname add`'s ways back, lib planClientHost's
 * refusal up front), and a marked row that is not active — a hand state — is told so before any of them (hostname
 * status; lib adoptedNotActive).
 */
function wayOut(host, row) {
  if (L.isAdopted(row)) return `it is an ADOPTED host, so its row stays active: ${releaseCmd(host)} deletes the custom hostname and clears the id and the adoption mark (the undo of the adoption)`;
  return `${CMD} hostname remove --host ${host} --apply`;
}

/** The certificate's TXT validation records, printed whole — public DNS data the tenant creates. → were any shown */
function showTxt(ctx, st) {
  if (st.ssl === 'active' || !st.txt.length) return false;
  ctx.out(`  → the certificate's TXT validation record${st.txt.length === 1 ? '' : 's'}, to create in the tenant's DNS as written (public DNS data; a new certificate order may bring new ones — read them again on the day):`);
  for (const t of st.txt) {
    ctx.masker.allow(t.value);
    ctx.out(`      ${t.name}  TXT  ${t.value}${t.status ? `   [${t.status}]` : ''}`);
  }
  return true;
}
const certSaid = (st) => (st.ssl === 'active' ? 'the certificate is READY (ssl.status "active")' : `the certificate is NOT READY (ssl.status "${st.ssl}")`);

/**
 * `hostname add --adopt` on a PORTAL row: the way for a portal host whose zone
 * is in ANOTHER Cloudflare account. One whose zone is in the platform's
 * account is routed by a Custom Domain or the route `<host>/*` (runbook, "A
 * portal host") and is refused here — as is one the Worker already holds
 * whole. A zone can sit at any depth (`x.co.uk`, a delegated subdomain), so
 * EVERY suffix of the host that has two labels or more — the host itself
 * included — is asked of Cloudflare's zone list, by name and account. Only
 * an EMPTY answer shows a suffix is no zone of ours: an answer that could
 * not be read, one naming another zone, and one that returns the zone with
 * another account's id or with none are all "not shown", and a refusal.
 */
async function assertPortalZoneNotOurs(ctx, host, tail) {
  const cfg = await ctx.loadConfig();
  const labels = host.split('.');
  const suffixes = [];
  for (let i = 0; i + 2 <= labels.length; i += 1) suffixes.push(labels.slice(i).join('.'));
  const notShown = (why) => new Stop(`whether the zone of ${host} is in the platform's own Cloudflare account was not shown (${why}) — a portal host there is routed by a Custom Domain or a route, never attached as a custom hostname. Put the read right and run the stage again. ${tail}`);
  for (const name of suffixes) {
    const z = await ctx.cfGet(`/zones?name=${encodeURIComponent(name)}&account.id=${cfg.account}`);
    if (z.error || !z.body || z.body.success !== true || !Array.isArray(z.body.result)) throw notShown(`zone ${name} unread (${z.error || 'HTTP ' + z.status})`);
    if (!z.body.result.length) continue;
    const zr = z.body.result.find((x) => x && x.name === name);
    if (!zr) throw notShown(`zone ${name} unread (Cloudflare answered with another zone's name)`);
    // the answer's own account, as accountZone compares it: the `account.id` filter of the request is not proof
    if (String((zr.account || {}).id || '').toLowerCase() !== cfg.account) throw notShown(`Cloudflare returned the zone ${name} to a question about the configured account and lists it under another account, or under none`);
    // ours. What the Worker already holds of the host is said when it can be read; unread, the refusal stands without it
    let domains = null;
    let routes = null;
    const dm = await ctx.cfGet(`/accounts/${cfg.account}/workers/domains?hostname=${encodeURIComponent(host)}`);
    if (!dm.error && dm.body && dm.body.success && Array.isArray(dm.body.result)) domains = dm.body.result.map((x) => ({ hostname: String(x.hostname || '').toLowerCase(), service: x.service || null }));
    const rt = await ctx.cfGet(`/zones/${zr.id}/workers/routes`);
    if (!rt.error && rt.body && rt.body.success && Array.isArray(rt.body.result)) routes = rt.body.result.map((x) => ({ pattern: x.pattern, script: x.script || null }));
    const ws = wholeHostState(routes, domains, host);
    const held = ws.domain ? `, and ${host} is a Custom Domain of ${WORKER} already` : ws.whole.length ? `, and a route of ${WORKER} takes the whole host already (${ws.whole.map((r) => r.pattern).join(', ')})` : '';
    throw new Stop(`${host} is under ${name}, a zone of the platform's own Cloudflare account${held} — a portal host there goes to the Worker by a Custom Domain or the route ${host}/* (${PORTAL_RUNBOOK}), not by a custom hostname: that is for a name whose zone is in another account. ${tail}`);
  }
  ctx.out(`  ✓ no zone of the platform's Cloudflare account holds ${host} (asked by name: ${suffixes.join(', ')}): it cannot take a Custom Domain or a route of the Worker, and is attached as a custom hostname`);
}

/**
 * `hostname add`: the custom hostname at Cloudflare, then the row.
 * Read-only it refuses what --apply refuses and names what --apply does.
 * --apply: (a) the custom hostname is found by its exact name, or created
 * (`ssl: { method, type: 'dv' }` — method `http` [docs 2026-12-10, Create
 * Custom Hostname: "'http' recommended if the CNAME is already in place (or
 * will be soon)"], or `txt` with --dcv txt [docs 2026-12-16, "TXT" validation
 * and "Zero-downtime migration": a TXT record in the tenant's DNS lets the
 * certificate be issued before the name points at us]); a POST that does not
 * answer success is followed by one more look by name before the stage gives
 * up — the hostname may exist all the same; (b) the row:
 *   - a NEW hostname is inserted PENDING (lib ensureClientHost);
 *   - with --adopt an EXISTING active public row is attached as it stands:
 *     TWO columns are written in one statement, the id and the adoption
 *     mark (lib adoptClientHost). The row stays active — the app keeps
 *     serving the name on its own road (directRoad, required here) until
 *     the tenant's DNS changes;
 *   - with --adopt an EXISTING active PORTAL row is attached the same way
 *     (the same two columns). It has no road of its own and gcloud is not
 *     asked: nothing serves the name until the tenant ADDS the DNS record.
 *     Refused when the name's zone is in the platform's own account
 *     (assertPortalZoneNotOurs), and with --apex.
 * Run again in any half-done state it goes on from where the last run
 * stopped and writes nothing twice.
 */
async function hostnameAdd(ctx) {
  const { out, args } = ctx;
  const host = args.host;
  const adopt = args.adopt === true;
  const apex = args.apex === true;
  const dcv = args.dcv || 'http';
  const brandId = args.brand == null ? null : args.brand;
  const cfg0 = await ctx.loadConfig();
  if (!cfg0.platformZone) throw new Stop(noPlatformZone(ctx));
  const no = L.clientHostnameRefusal(host, { ...cfg0, apex });
  if (no) throw new Stop(`${no}. Nothing was written`);
  const { cfg, conn } = await hostnameStart(ctx);
  await assertModeRefusesStrangers(ctx, conn, 'Nothing was written.');
  if (apex) await assertApexAtCloudflare(ctx, host, 'Nothing was written.');
  if (brandId !== null) await L.assertBrandsShape(conn);
  let plan;
  let reg;          // the tenant registry: read for a NEW client hostname only — an adoption changes neither a name's owner nor its status
  let portal = false;   // --adopt on a PORTAL row: no road of its own, the tenant ADDS the record
  if (adopt) {
    const p = await L.planAdoption(conn, host);
    plan = { row: p.row, brand: null };
    portal = L.roleOf(p.row) === 'portal';
    out(`  · ${ctx.dbLabel || 'the database'}: ${host} is an active ${portal ? 'portal' : 'public'} row (id ${p.row.id}) of ${ownerOfRow(p.row)}${Number(p.row.is_primary) === 1 ? ', primary' : ''}${Number(p.row.redirect_to_primary) === 1 ? ', redirecting to its primary' : ''}${p.already ? ' — it holds a custom hostname id already' : ''}`);
    if (portal && apex) throw new Stop(`${host} is a portal row, and --apex is for a public host that is its zone's apex: a portal host serves the client portal and nothing else, and a zone's apex is not handed to it. Nothing was written`);
    if (portal && !p.already) {
      await assertPortalZoneNotOurs(ctx, host, 'Nothing was written.');
      // no directRoad: a portal row is not served on a Cloud Run domain mapping, and gcloud is not asked
      out(`  · a portal row has no road of its own, and none is asked for: nothing serves ${host} until the tenant's DNS record points at the platform`);
    } else if (!p.already) {
      // the row stays active through the whole adoption, so the name must have its own road to the app until its DNS changes
      const road = await directRoad(ctx, host);
      if (road.road !== 'own') throw new Stop(`--adopt attaches a host the app serves on a road of its own and keeps that road as the undo, and ${road.text}. ${road.road === 'none' ? 'An active public row without one is a host attached by path routes or a Worker route: adopting it is not built' : 'Put that right and run the stage again'}. Nothing was written`);
      out(`  ✓ ${road.text}: the app goes on serving the name there until the tenant's DNS changes, and it is the undo afterwards`);
    }
  } else {
    plan = await L.planClientHost(conn, host, brandId);
    out(`  · ${ctx.dbLabel || 'the database'}: ${plan.row ? `${host} is a ${plan.row.status} row (id ${plan.row.id})` : `no row for ${host}`}; the owner is ${ownerOf(plan.brand)}`);
    // whose name it is, BEFORE Cloudflare is asked to create anything: a name another tenant holds is refused here
    reg = await registryOf(ctx, conn);
    const said = await registryPlanSaid(conn, reg, host, 'public', plan.row && plan.row.status === 'active' ? 'active' : 'pending');
    if (said) out(said);
  }
  const owner = adopt ? ownerOfRow(plan.row) : ownerOf(plan.brand);
  const pf = await assertPlatform(ctx, 'Nothing was written.');
  const zid = pf.zone.id;
  const found = await findCustomHostname(ctx, zid, host);
  if (found.error) throw new Stop(`Cloudflare did not say whether ${host} is a custom hostname already (${found.error}) — nothing was written`);
  let rec = found.rec;
  const judge = (x) => {
    const s = L.customHostnameState(x);
    if (s.hostname !== host || !L.RE_CUSTOM_HOSTNAME_ID.test(String(s.id))) throw new Stop(`Cloudflare's answer for ${host} is not a custom hostname record of that name with an id — nothing was written to the database`);
    return s;
  };
  let st = rec ? judge(rec) : null;
  const flags = `${adopt ? ' --adopt' : ''}${apex ? ' --apex' : ''}${args.dcv ? ` --dcv ${dcv}` : ''}`;
  // an adopted row is never switched off to get rid of a custom hostname: release is its way back
  const marked = adopt || L.isAdopted(plan.row);
  const backOut = marked ? `${CMD} hostname release --host ${host} --apply` : `${CMD} hostname remove --host ${host} --apply`;
  if (st && st.gone) throw new Stop(`${host} is a custom hostname of the zone already, and Cloudflare reports it "${st.status}" — it does not route to us. Run ${backOut}, then add it again; nothing was written`);
  const rowId = plan.row && plan.row[L.CF_ID_COLUMN] != null ? String(plan.row[L.CF_ID_COLUMN]) : null;
  if (rowId && (!st || st.id !== rowId)) throw new Stop(`the row of ${host} (id ${plan.row.id}) holds a custom hostname id, and Cloudflare ${st ? 'has another custom hostname under that name' : 'has no custom hostname of that name'} — ${backOut} ${marked ? 'clears the id' : 'takes the row out'}; nothing was written`);
  const record = dnsRecord(cfg, host, apex);
  const applyCmd = `${CMD} hostname add --host ${host}${brandId !== null ? ` --brand ${brandId}` : ''}${flags} --apply`;
  const otherMethod = st && st.method && st.method !== dcv ? `Cloudflare's custom hostname validates its certificate by "${st.method}", not by ${dcv} as asked here — this stage does not change it (${marked ? 'release it and adopt it again' : 'remove it and add it again'} for another method)` : null;

  if (!args.apply) {
    if (otherMethod) out(`  ! ${otherMethod}`);
    if (rowId) return go(`CHECK passed: ${host} is ${adopt ? 'attached as a custom hostname' : `a client hostname of ${owner}`} already (row id ${plan.row.id}, ${plan.row.status}; Cloudflare: status "${st.status}", ssl.status "${st.ssl}"); nothing left to write.`, `${CMD} hostname status --host ${host}`);
    const made = dcv === 'txt' ? 'a certificate by TXT validation: hostname status then prints the TXT record the tenant creates' : 'a certificate by HTTP validation';
    const steps = [
      st ? `use the custom hostname Cloudflare already has for the name (status "${st.status}")` : `create the custom hostname at Cloudflare (${made})`,
      portal ? `write Cloudflare's id and the adoption mark into the ACTIVE portal row (id ${plan.row.id}) and nothing else of it — status, is_primary, redirect_to_primary and brand_id stay as they are`
        : adopt ? `write Cloudflare's id and the adoption mark into the ACTIVE row (id ${plan.row.id}) and nothing else of it — status, is_primary, redirect_to_primary and brand_id stay as they are, and the app goes on serving ${host} on its own road`
        : plan.row ? `fill Cloudflare's id into the pending row (id ${plan.row.id})` : `insert ${host} as role 'public', status 'pending', ${owner}, not primary, no redirect`,
    ];
    if (portal) return go(`CHECK passed, nothing written. --apply will: ${steps.join('; ')}. Nothing serves ${host} until the tenant ADDS one DNS record — ${record}, DNS only: a portal row has no road of its own, so there is no present record to replace.`, applyCmd);
    if (adopt) return go(`CHECK passed, nothing written. --apply will: ${steps.join('; ')}. The tenant's DNS is NOT changed yet: the record ${record} replaces the name's present one only once hostname status reads the certificate ready.`, applyCmd);
    return go(`CHECK passed, nothing written. --apply will: ${steps.join('; ')}. The client then adds ONE DNS record: ${record}.`, applyCmd);
  }

  await assertLandedTree(ctx, 'hostname add');
  if (!rec) {
    out(`  → POST the custom hostname ${host} (ssl: method ${dcv}, type dv)`);
    const made = await ctx.cfApi('POST', `/zones/${zid}/custom_hostnames`, { hostname: host, ssl: { method: dcv, type: 'dv' } });
    if (cfOk(made) && made.body.result && typeof made.body.result === 'object') rec = made.body.result;
    else {
      // refused, or the answer was lost: the hostname may exist all the same (this run's POST, or another run's)
      const again = await findCustomHostname(ctx, zid, host);
      if (!again.rec) throw new Stop(`Cloudflare did not create the custom hostname (${cfWhy(made)})${again.error ? `, and did not say whether it exists now (${again.error})` : ' and lists none of that name'} — the database was not touched. Run the stage again`);
      out(`  ! the POST did not answer success (${cfWhy(made)}), and Cloudflare lists the hostname: going on with that one`);
      rec = again.rec;
    }
    st = judge(rec);
    out(`  ✓ the custom hostname exists at Cloudflare (id ${st.id}; status "${st.status}", ssl.status "${st.ssl}")`);
  } else {
    out(`  ✓ Cloudflare has the custom hostname already (id ${st.id}; status "${st.status}", ssl.status "${st.ssl}") — not created again`);
    if (otherMethod) out(`  ! ${otherMethod}`);
  }

  if (adopt) {
    let a;
    try { a = await L.adoptClientHost(conn, host, st.id); } catch (e) {
      const why = e instanceof Stop ? e.message : `the database write failed (${String(e && e.message).replace(/\s+/g, ' ').slice(0, 200)})`;
      throw new Stop(`${why}. The custom hostname ${host} EXISTS at Cloudflare (id ${st.id}) and the row does not hold its id; the row is as it was${portal ? '' : `, and the app serves ${host} as before`}. Run ${applyCmd} again (it finds the hostname and writes only the id and the adoption mark), or ${CMD} hostname release --host ${host} --apply to delete the custom hostname again`);
    }
    out(a.wrote ? `  ✓ wrote Cloudflare's id and the adoption mark into the row of ${host} (id ${a.row.id}) and nothing else: it is ${a.row.status}${Number(a.row.is_primary) === 1 ? ', primary' : ''}${Number(a.row.redirect_to_primary) === 1 ? ', redirecting to its primary' : ''}, of ${ownerOfRow(a.row)} — as before` : `  ✓ the row holds that id and the adoption mark already (id ${a.row.id}, ${a.row.status}); nothing was written to it`);
    if (portal) {
      out(`  · nothing serves ${host} yet. The ONE DNS record the tenant ADDS, at whoever runs their DNS (there is no present record to replace):   ${record}`);
      out(`  · leave that record DNS only (grey cloud). ${dcv === 'txt' ? `${CMD} hostname status --host ${host} prints the TXT record the certificate is validated by: with it in place the certificate is ready before the name resolves` : 'With HTTP validation the certificate is issued only after the record is added: until it is, https on the name fails — nothing is served there today, so nothing is interrupted'}. Deleting the record is the undo.`);
      return go(`${host} is ATTACHED at Cloudflare (custom hostname ${st.id}) and its portal row is what it was but for that id and the adoption mark (row id ${a.row.id}, ${a.row.status}). Nothing serves the name until the tenant's DNS record points at the platform.`, `${CMD} hostname status --host ${host} — the certificate, and the record the tenant adds: ${record}`);
    }
    out(`  · the tenant's DNS is NOT touched yet. Once ${CMD} hostname status --host ${host} reads the certificate READY, the tenant REPLACES the name's present record with:   ${record}`);
    out('  · leave that record DNS only (grey cloud). For a zone hosted at Cloudflare there is no pre-validation of the hostname: the moment the record changes, traffic for the name goes to the platform — that change IS the cutover, and putting the old record back is its undo.');
    return go(`${host} is ATTACHED at Cloudflare (custom hostname ${st.id}) and its row is what it was but for that id and the adoption mark (row id ${a.row.id}, ${a.row.status}). The app serves it on its own road until the tenant's DNS changes.`, `${CMD} hostname status --host ${host} — until the certificate reads READY; only then the tenant's record: ${record}`);
  }

  let r;
  try { r = await L.ensureClientHost(conn, host, brandId, st.id, reg); } catch (e) {
    // the half-done state this stage can leave: the hostname at Cloudflare, no row of ours. Said, with the two ways out.
    const why = e instanceof Stop ? e.message : `the database write failed (${String(e && e.message).replace(/\s+/g, ' ').slice(0, 200)})`;
    // …chosen from the ROW as it stands now, read again: a row adopted since this run's plan is never told to be
    // removed, and a row that cannot be read is told nothing about its way out
    let now = null;
    let read = false;
    try { now = await L.readClientHost(conn, host); read = true; } catch (_) { /* said below */ }
    if (!read) throw new Stop(`${why}. The custom hostname ${host} EXISTS at Cloudflare (id ${st.id}), and the row of ${host} could not be read again: ${CMD} hostname status --host ${host} says where it stands and names the way on`);
    if (L.isAdopted(now)) throw new Stop(`${why}. The custom hostname ${host} EXISTS at Cloudflare (id ${st.id}), and the row of ${host} is an ADOPTED host this stage did not write: ${CMD} hostname status --host ${host} says where it stands`);
    throw new Stop(`${why}. The custom hostname ${host} EXISTS at Cloudflare (id ${st.id}) with no pending row of ours: run ${applyCmd} again (it finds the hostname and writes only the row), or ${CMD} hostname remove --host ${host} --apply to take it back out`);
  }
  { const said = registryDoneSaid(reg, host, r.registry, r.row.status); if (said) out(said); }
  out(r.wrote === 'row' ? `  ✓ inserted ${host} as a PENDING public host of ${ownerOf(r.brand)}, not primary (row id ${r.row.id})` : r.wrote === 'id' ? `  ✓ filled Cloudflare's id into the pending row (id ${r.row.id})` : `  ✓ the row is there already (id ${r.row.id}, ${r.row.status}); nothing was written to it`);
  out(`  → the ONE DNS record the client adds, at whoever runs their DNS:   ${record}`);
  out(`  · ${CMD} hostname status --host ${host} then shows Cloudflare's two statuses: "status" — the hostname, pending until Cloudflare sees the record, then active; and "ssl.status" — the certificate: initializing, pending_validation, then active. Both must read active before the row is turned on.`);
  if (r.row.status === 'active') return go(`${host} is an active client hostname of ${ownerOf(r.brand)} already (row id ${r.row.id}); nothing was written.`, `${CMD} check --host ${host}`);
  return go(`${host} is a PENDING client hostname of ${ownerOf(r.brand)} (row id ${r.row.id}; custom hostname ${st.id}) — not a host of the app, and no link is minted on it, until Cloudflare reports it ready. The client adds ONE DNS record: ${record}.`, `${CMD} hostname status --host ${host} — until both statuses read active, then once more with --apply`);
}

/**
 * `hostname status`: what Cloudflare says of the custom hostname, and — only
 * when `status` AND `ssl.status` both read active — the pending row turned
 * active by --apply (lib activateClientHost: primary iff its owner has no
 * other active public row). A hostname Cloudflare reports moved, deleted or
 * blocked, or no longer has, while the row is pending or active is a NO-GO
 * naming `hostname remove`: the app must not go on serving a name that has
 * left, and "the custom hostname will continue to route to your service"
 * until we delete it [docs 2026-12-10, "Remove custom hostnames"].
 */
async function hostnameStatus(ctx) {
  const { out, args } = ctx;
  const host = args.host;
  const { cfg, conn } = await hostnameStart(ctx);
  const row = await L.readClientHost(conn, host);
  // a row that carries the adoption mark and is NOT active is a hand state: no line below is true of it (its row does
  // not "stay active", release refuses it, and it is never removed) — said as it is, before anything is asked
  if (row && L.isAdopted(row) && row.status !== 'active') throw new Stop(`${L.releaseRefusal(row)}. Nothing was written`);
  // …and the mark with NO id is another (public or portal): not "an add that stopped half-way" — one statement writes
  // the id and the mark together — and nothing fills it. The sentence add --adopt and release say of it
  if (row && L.markWithoutId(row)) throw new Stop(`${L.markWithoutId(row)}. Nothing was written`);
  const notClient = L.clientRowRefusal(row);
  // an ACTIVE public row with no id is a host attached by path routes or a Worker route — or an ADOPTION that stopped
  // between Cloudflare's POST and the row: then a custom hostname of that name exists. Asked, read-only, before refusing
  const isPortal = !!row && L.roleOf(row) === 'portal';
  // …and an ACTIVE portal row with no id and no mark the same: a portal host routed in our own account, or an adoption
  // of it that stopped half-way
  if (notClient && isPortal && row.status === 'active' && row[L.CF_ID_COLUMN] == null && !L.isAdopted(row)) {
    const half = await halfAdopted(ctx, host, 'portal');
    if (half && half.text) return noGo(half.text);
    if (half && half.unread) throw new Stop(`${host} is an active portal row with no custom hostname id (id ${row.id}), and Cloudflare was not read (${half.unread}) — whether it is a portal host routed in the platform's own account or an adoption that stopped half-way, with a custom hostname of that name left at Cloudflare, is not shown. Nothing was written`);
  }
  if (notClient && row && L.roleOf(row) === 'public' && row.status === 'active') {
    const half = await halfAdopted(ctx, host);
    if (half && half.text) return noGo(half.text);
    if (half && half.unread) throw new Stop(`${host} is an active public row with no custom hostname id (id ${row.id}), and Cloudflare was not read (${half.unread}) — whether it is a host attached by path routes or an adoption that stopped half-way, with a custom hostname of that name left at Cloudflare, is not shown. Nothing was written`);
  }
  if (notClient) throw new Stop(`${notClient}. Nothing was written`);
  const zid = await platformZoneId(ctx, 'Nothing was written.');
  const found = await findCustomHostname(ctx, zid, host);
  if (found.error) throw new Stop(`Cloudflare did not say what it holds for ${host} (${found.error}) — nothing was written`);
  const st = found.rec ? L.customHostnameState(found.rec) : null;
  // the way out of a row whose custom hostname does not serve: by the row's adoption mark (release) or without it (remove)
  const removeCmd = wayOut(host, row);
  const record = recordSaid(cfg, host);
  if (!row) {
    if (st) return noGo(`${host} is a custom hostname at Cloudflare (status "${st.status}") with no hosts row — an add that stopped half-way. ${CMD} hostname add --host ${host} [--brand <id>] --apply goes on from there; ${removeCmd} takes it back out.`);
    return noGo(`${host} is not a client hostname: it has no hosts row and Cloudflare has no custom hostname of that name. ${CMD} hostname add --host ${host} [--brand <id>]`);
  }
  const rowId = row[L.CF_ID_COLUMN] == null ? null : String(row[L.CF_ID_COLUMN]);
  out(`  · ${ctx.dbLabel || 'the database'}: ${host} is a ${row.status}${isPortal ? ' portal' : ''} row (id ${row.id}) of ${row.brand_id == null ? 'the firm (no brand)' : `brand ${row.brand_id}`}${Number(row.is_primary) === 1 ? ', primary' : ''}`);
  // what an ACTIVE row is called in a verdict: a portal row is never "a client hostname", and no link is minted on it
  const activeSaid = isPortal ? 'an active portal host attached as a custom hostname' : 'an active client hostname';
  if (row.status === 'off') {
    if (st) return noGo(`${host} was switched off (row id ${row.id}) and Cloudflare still has its custom hostname (status "${st.status}") — the name keeps coming to the Worker, where the app refuses it. ${removeCmd} finishes the removal.`);
    return go(`${host} was removed: its row is off (id ${row.id}) and Cloudflare has no custom hostname of that name. Nothing to do.`, null);
  }
  if (!st) return noGo(`Cloudflare has NO custom hostname ${host} any more, and its row is ${row.status} (id ${row.id})${row.status === 'active' ? ' — the app still counts it as a host' : ''}. ${removeCmd}`);
  out(`  · Cloudflare: status "${st.status}" (the hostname), ssl.status "${st.ssl}" (the certificate${st.method ? `, validated by ${st.method}` : ''}); id ${st.id}`);
  for (const e of st.errors) out(`  ! ${e}`);
  const txtShown = showTxt(ctx, st);
  if (rowId == null) return noGo(`the pending row of ${host} (id ${row.id}) has no custom hostname id yet — an add that stopped half-way: ${CMD} hostname add --host ${host}${row.brand_id == null ? '' : ` --brand ${row.brand_id}`} --apply fills it. Nothing was written.`);
  if (st.id !== rowId) return noGo(`the row of ${host} (id ${row.id}) holds the id of another custom hostname than the one Cloudflare has under that name — an earlier one. ${removeCmd}`);
  if (st.gone) {
    const means = { moved: 'the client\'s DNS no longer points at us, or it never did within Cloudflare\'s validation schedule (deleted after seven days in this state)', deleted: 'Cloudflare deleted it', pending_deletion: 'Cloudflare is deleting it', blocked: 'Cloudflare will not serve the name (flagged; its support is the way)', pending_blocked: 'Cloudflare is blocking the name (flagged; its support is the way)', test_blocked: 'Cloudflare will not serve the name (flagged; its support is the way)' }[st.status];
    return noGo(`Cloudflare reports ${host} "${st.status}" — ${means}. Its row is ${row.status} (id ${row.id})${row.status !== 'active' ? '' : isPortal ? ': the app still counts it as a portal host' : ': the app still counts it as a host, and links are still minted on it if it is a primary'}. ${removeCmd}`);
  }
  if (!st.ready) {
    const say = `status "${st.status}", ssl.status "${st.ssl}"`;
    if (row.status === 'active' && !L.CUSTOM_HOSTNAME_SERVING.includes(st.status)) {
      // Cloudflare holds the hostname and does not serve it. For an ADOPTED row (its mark) that is the state an
      // adoption leaves until the tenant's DNS changes: attached, not pointed — not a fault, and nothing is written.
      // Whether the name's own road still stands is a question of this moment, asked of gcloud: without it nothing
      // is shown to serve the name, and that is said as a NO-GO — whose way out is never `remove`
      // A PORTAL row in that state has no road of its own and none is asked for (gcloud is not run): nothing serves
      // the name until the tenant adds its record — the normal waiting state, a GO that says so
      if (L.isAdopted(row) && isPortal) {
        if (apexNote(host)) out(`  · the tenant's record is ${record} — ${apexNote(host)}`);
        const lead = `${host} is a PORTAL host ATTACHED at Cloudflare, and the tenant's DNS is not pointed at the platform (Cloudflare: status "${st.status}"): nothing serves the name yet — a portal row has no road of its own — and its row is untouched (id ${row.id}, active). ${certSaid(st)}.`;
        const add = `the tenant ADDS the record ${record} — DNS only; there is no present record to replace, the name is served from the moment it resolves, and deleting the record is the undo`;
        if (st.ssl === 'active') return go(`${lead} Now ${add}.`, `after the DNS change: ${CMD} hostname status --host ${host}, then ${CMD} check --host ${host}`);
        if (txtShown) return go(`${lead} The name's own record is NOT added yet.`, `the tenant creates the TXT record${st.txt.length === 1 ? '' : 's'} printed above; then ${CMD} hostname status --host ${host} until the certificate reads READY, and only then ${add}`);
        if (st.method === 'txt') return go(`${lead} The name's own record is NOT added yet. Cloudflare has not answered the TXT validation record yet: it is ready a few seconds after the hostname is created.`, `${CMD} hostname status --host ${host} again`);
        return go(`${lead} With HTTP validation the certificate is issued only AFTER the name points at the platform, and nothing is served on the name today, so nothing is interrupted: ${add}. Until the certificate is issued, https on the name fails; to have it first, release the hostname and adopt it again with --dcv txt.`, `after the DNS change: ${CMD} hostname status --host ${host} until both statuses read active, then ${CMD} check --host ${host}`);
      }
      if (L.isAdopted(row)) {
        const rd = await directRoad(ctx, host);
        if (rd.road !== 'own') return noGo(`${host} is an ADOPTED host, ATTACHED at Cloudflare (status "${st.status}"; ${certSaid(st)}), and ${rd.text} — until the tenant's DNS points at the platform, nothing is shown to serve the name. Its row is untouched (id ${row.id}, active) and this script never switches it off. ${rd.road === 'unread' ? `Put the read right and run ${CMD} hostname status --host ${host} again` : `Put the domain mapping right (${FIRM_RUNBOOK}), or — if the name is to be served by the platform alone — go on to the tenant's DNS change once the certificate reads READY`}.`);
        out(`  ✓ ${rd.text}: the app serves ${host} there, and the row (id ${row.id}) stays as it is`);
        if (apexNote(host)) out(`  · the tenant's record is ${record} — ${apexNote(host)}`);
        const lead = `${host} is ATTACHED at Cloudflare and the tenant's DNS is not pointed at the platform (Cloudflare: status "${st.status}"): the app serves it on its own road, and its row is untouched (id ${row.id}, active${Number(row.is_primary) === 1 ? ', primary' : ''}). ${certSaid(st)}.`;
        if (st.ssl === 'active') return go(`${lead} The tenant may now REPLACE the name's present record with ${record} — DNS only; that change is the cutover, and putting the old record back is its undo.`, `after the DNS change: ${CMD} hostname status --host ${host}, then ${CMD} check --host ${host}`);
        if (txtShown) return go(`${lead} The name's own record is NOT changed yet.`, `the tenant creates the TXT record${st.txt.length === 1 ? '' : 's'} printed above; then ${CMD} hostname status --host ${host} until the certificate reads READY`);
        return go(`${lead} The name's own record is NOT changed yet. ${st.method === 'txt' ? 'Cloudflare has not answered the TXT validation record yet: it is ready a few seconds after the hostname is created' : 'With HTTP validation the certificate is issued only AFTER the name points at the platform — a gap at the cutover; to have it first, release the hostname and adopt it again with --dcv txt'}.`, `${CMD} hostname status --host ${host} again`);
      }
    }
    out(`  → the ONE DNS record the client adds, at whoever runs their DNS:   ${record}`);
    if (apexNote(host)) out(`  · ${apexNote(host)}`);
    if (row.status === 'active') {
      // the hostname itself still reads as serving (active, or active and being redeployed): the certificate is in flux
      if (L.CUSTOM_HOSTNAME_SERVING.includes(st.status)) return go(`${host} is ${activeSaid} (row id ${row.id}); Cloudflare reports ${say} — the hostname is in service and its certificate is not active at this moment, as while one is ${isPortal ? 'issued, renewed' : 'renewed'} or redeployed. The row is left as it is.`, `${CMD} hostname status --host ${host} again; if it stays so, the client's DNS record: ${record}`);
      return noGo(`${host} is an ACTIVE client hostname (row id ${row.id}) and Cloudflare reports ${say} — not a hostname in service: the app serves the name, and mints links on it if it is a primary, while Cloudflare does not report it in service. Nothing was written. Look at it in the dashboard; if it does not come back: ${removeCmd}`);
    }
    if (args.apply) return noGo(`${host} is not ready — Cloudflare reports ${say}, and both must read active. The row stays pending and nothing was written. The client's DNS record: ${record}. Then ${CMD} hostname status --host ${host} until both read active.`);
    return go(`${host} is not ready yet — Cloudflare reports ${say}; the row stays pending and the app does not serve it.`, `the client adds ${record}; then ${CMD} hostname status --host ${host} again`);
  }
  if (row.status === 'active') {
    // both read active: does the name itself ARRIVE through the Worker? Asked without a key, never judged into the
    // verdict — this machine's resolver may hold the name's old record for its TTL
    const hosts = await L.readHosts(conn);
    const full = hosts.find((h) => h.hostname === host) || null;
    for (const line of await arrivalLines(ctx, host, !!full && redirectsToPrimary(hosts, full))) out(line);
    return go(`${host} is ${activeSaid} (row id ${row.id}${Number(row.is_primary) === 1 ? ', primary' : ''}) and Cloudflare reports both statuses active; nothing to write.`, `${CMD} check --host ${host}`);
  }
  const plan = await L.planActivation(conn, host, st.id);
  const reg = await registryOf(ctx, conn);
  { const said = await registryPlanSaid(conn, reg, host, 'public', 'active'); if (said) out(said); }
  // Cloudflare's two statuses say a certificate exists, not that the name reaches US. Before the row is turned on —
  // and the owner's links minted on it, if it becomes a primary — the mode, the whole platform judgement, and the
  // name itself asked without a key. Read-only the same, so a CHECK that passes is an --apply that will.
  const unwritten = `The row stays pending and nothing was written.`;
  await assertModeRefusesStrangers(ctx, conn, unwritten);
  await assertPlatform(ctx, unwritten);
  await pendingHostFamilies(ctx, host, unwritten);
  if (!args.apply) return go(`CHECK passed, nothing written: Cloudflare reports both statuses active for ${host}, and asked without a key the name reaches our app through our Worker. --apply will turn its row active, ${primarySaid(plan.isPrimary)}.`, `${CMD} hostname status --host ${host} --apply`);
  await assertLandedTree(ctx, 'hostname status');
  const r = await L.activateClientHost(conn, host, st.id, reg);
  { const said = registryDoneSaid(reg, host, r.registry, 'active'); if (said) out(said); }
  out(r.wrote ? `  ✓ the row of ${host} is active, ${primarySaid(r.isPrimary)} (id ${r.row.id})` : `  ✓ the row of ${host} is active already (id ${r.row.id}); nothing was written`);
  return go(`${host} is an active public host of ${row.brand_id == null ? 'the firm' : `brand ${row.brand_id}`}, ${primarySaid(r.isPrimary)}. Every instance reads the host list again within 60 s — wait a minute.`, `${CMD} check --host ${host}`);
}

/** After lib removalRefusal's text: the command an ACTIVE adopted row is released by; a marked row in a hand state is given none. */
const removeRefusedTail = (host, row) => (!L.isAdopted(row) ? ' — this stage removes a client\'s hostname and nothing else' : row.status === 'active' ? `: ${releaseCmd(host)}` : '');

/** What stops, and where the owner's new links are minted, once `row` is off — from the rows as they are. */
async function mintingAfterRemoval(conn, row, host) {
  if (!row || row.status === 'off') return '';
  if (row.status === 'pending') return ' The row was pending: no link was ever minted on it.';
  if (row.status !== 'active') return '';
  const owner = row.brand_id == null ? 'the firm' : `brand ${row.brand_id}`;
  let minting = ` Links already minted on https://${host}/ stop working: the app refuses the host once the row is off.`;
  if (Number(row.is_primary) === 1) {
    const next = await L.nextMintingHost(conn, row);
    minting += next ? ` It was the primary of ${owner}: new links are minted on ${next.hostname}${next.is_primary ? '' : ' — the first of the owner\'s remaining public hosts; set is_primary = 1 on it in the SU db console (the reader logs a group with no primary)'}.`
      : row.brand_id == null ? ' It was the firm\'s primary and the firm has no other active public host: new links fall back to whatever lib/firmConfig.publicUrl gives without one.'
        : ` It was the primary of ${owner}, which has no other active public host: its new links are minted on the firm's public host (lib/firmConfig.publicUrlFor) unless brands.public_url names another base.`;
  } else minting += ` It was not the primary of ${owner}: where new links are minted does not change.`;
  return minting;
}

/**
 * `hostname remove`: FIRST the row → off, so the app stops serving the name
 * within the host list's 60 s; THEN the custom hostname deleted at
 * Cloudflare [docs 2026-12-10, Delete Custom Hostname: DELETE
 * /zones/{zone_id}/custom_hostnames/{id} "Permanently deletes a custom
 * hostname and revokes any SSL certificates that were issued for it"].
 * Whether the delete took is read back by name, not from the DELETE's own
 * answer. Any half-done state — the row off and the hostname still there, no
 * row and a hostname, a row and no hostname — is finished by running it again.
 */
async function hostnameRemove(ctx) {
  const { out, args } = ctx;
  const host = args.host;
  if (args.apply) return hostnameRemoveApply(ctx);
  const { conn } = await hostnameStart(ctx);
  const row = await L.readClientHost(conn, host);
  const notClient = L.removalRefusal(row);
  // the adoption mark is read from the row, before anything else is asked of anybody: an adopted row is never switched off
  if (notClient) throw new Stop(`${notClient}${removeRefusedTail(host, row)}. Nothing was written`);
  const zid = await platformZoneId(ctx, 'Nothing was written.');
  const found = await findCustomHostname(ctx, zid, host);
  if (found.error) throw new Stop(`Cloudflare did not say whether it has a custom hostname ${host} (${found.error}) — nothing was written`);
  const rec = found.rec;
  const st = rec ? L.customHostnameState(rec) : null;
  if (rec && !L.RE_CUSTOM_HOSTNAME_ID.test(String(st.id))) throw new Stop(`Cloudflare's record for ${host} carries no id to delete it by — nothing was written`);
  if (!row && !rec) return go(`nothing to remove: ${host} has no hosts row and Cloudflare has no custom hostname of that name.`, null);
  out(`  · ${ctx.dbLabel || 'the database'}: ${row ? `${host} is a ${row.status} row (id ${row.id})${Number(row.is_primary) === 1 ? ', primary' : ''}` : `no row for ${host}`}; Cloudflare: ${st ? `custom hostname ${st.id}, status "${st.status}"` : 'no custom hostname of that name'}`);
  if (row && row.status === 'off' && !rec) return go(`${host} is removed already: its row is off and Cloudflare has no custom hostname of that name.`, null);
  const minting = await mintingAfterRemoval(conn, row, host);
  if (row) {
    const rs = await registryForRemoval(ctx, conn);
    // read-only as --apply: the registry never stops a removal, it is a line
    let said = rs.unread ? `  ! registry: ${rs.unread}` : '';
    if (!rs.unread) {
      try { said = await registryPlanSaid(conn, rs.reg, host, 'public', 'off'); } catch (e) {
        if (!(e instanceof L.RegistryStop)) throw e;
        said = `  ! registry: --apply switches the row off all the same and ends NO-GO, its registry row not written — ${registryWhy(e)}`;
      }
    }
    if (said) out(said);
  }
  const steps = [];
  if (row && row.status !== 'off') steps.push(`switch the row off (id ${row.id}; the app stops serving ${host} within 60 s)`);
  if (rec) steps.push(`delete the custom hostname at Cloudflare (id ${st.id}; its certificate is revoked)`);
  return go(`CHECK passed, nothing written. --apply will: ${steps.join('; then ')}.${minting}`, `${CMD} hostname remove --host ${host} --apply`);
}

/**
 * The registry for a REMOVAL: never a reason to leave a host on. An account that cannot read it still switches the
 * hosts row off; the registry row then stays as it was and the run says so and ends NO-GO. For the first tenant that
 * is the safe side (its names are never served from registry rows). For any other tenant it is NOT: a name active in
 * the registry is still entered as that tenant (lib/frontDoor.js tenantEntry) — so the NO-GO is to be acted on.
 * → { reg } | { reg: undefined, unread: why, retry }
 */
const registryWhy = (e) => String(e.message).replace(/\s*Nothing was (written|committed)\.?$/i, '').replace(/[.\s]+$/, '');
async function registryForRemoval(ctx, conn) {
  try { return { reg: await registryOf(ctx, conn) }; } catch (e) {
    if (!(e instanceof L.RegistryStop)) throw e;
    return { reg: undefined, unread: registryWhy(e), retry: e.retry };
  }
}
/** What a removal says of a registry row it did not write: `retry` = the same command, by an account that can, finishes it. */
const registryLeft = (rs, host) => (rs.retry
  ? `the name's row in the tenant registry was NOT written (${rs.unread}). Run ${CMD} hostname remove --host ${host} --apply again that way`
  : `the name's row in the tenant registry is not this stage's to write, and was left as it is (${rs.unread}). Look at the registry row and the hosts row together; running this again changes nothing`);

async function hostnameRemoveApply(ctx) {
  const rs = { unread: null, retry: false };
  const res = await hostnameRemoveRow(ctx, rs);
  if (!rs.unread || !res || res.ok !== true) return res;
  return noGo(`${String(res.line).replace(/^GO — /, '')} BUT ${registryLeft(rs, ctx.args.host)}.`);
}

/**
 * `hostname remove --apply`. THE ROW FIRST, FROM THE DATABASE ALONE: nothing
 * of Cloudflare — not the API token, not the zone, not a read — stands
 * between this command and an active row that mints links. With the token
 * revoked, the API down or the zone inactive the row still goes off, and the
 * last line says so and that the DELETE is still to do. Then Cloudflare.
 */
async function hostnameRemoveRow(ctx, rs) {
  const { out, args } = ctx;
  const host = args.host;
  const cfg = await ctx.loadConfig();
  const conn = await ctx.db();
  await L.assertHostsShape(conn);
  await L.assertCustomHostnameColumn(conn);
  const row = await L.readClientHost(conn, host);
  const notClient = L.removalRefusal(row);
  // the adoption mark is read from the row, before anything else is asked of anybody: an adopted row is never switched off
  if (notClient) throw new Stop(`${notClient}${removeRefusedTail(host, row)}. Nothing was written`);
  await assertLandedTree(ctx, 'hostname remove');
  out(`  · ${ctx.dbLabel || 'the database'}: ${row ? `${host} is a ${row.status} row (id ${row.id})${Number(row.is_primary) === 1 ? ', primary' : ''}` : `no row for ${host}`}`);
  const minting = await mintingAfterRemoval(conn, row, host);
  const wasOff = !!row && row.status === 'off';
  if (row) {
    // an off row is asked too: its registry row follows it (a run that could not write the registry is finished by this one)
    const got = await registryForRemoval(ctx, conn);
    rs.unread = got.unread || null;
    rs.retry = got.retry === true;
    let r;
    try { r = await L.switchOffClientHost(conn, host, got.reg); } catch (e) {
      // a registry row that is not what this stage writes (another tenant's, another role) refused the transaction:
      // the hosts row goes off all the same, alone, and the registry's refusal is the NO-GO of this run
      if (!(e instanceof L.RegistryStop)) throw e;
      rs.unread = registryWhy(e);
      rs.retry = e.retry;
      r = await L.switchOffClientHost(conn, host, undefined);
    }
    if (!wasOff) out(r.wrote ? `  ✓ the row of ${host} is off (id ${r.row.id}): every instance stops serving the host within 60 s` : `  ✓ the row of ${host} is off already`);
    const said = registryDoneSaid(got.reg, host, r.registry, 'off');
    if (said) out(said);
    if (rs.unread) out(`  ! registry: ${registryLeft(rs, host)}`);
  }
  // from here on the database is done; whatever Cloudflare does or does not answer, the last line says where the row stands
  const again = `${CMD} hostname remove --host ${host} --apply`;
  const rowSaid = row ? `the row of ${host} IS off${wasOff ? ' (it was already)' : ''}: the app refuses the host.` : `${host} has no row.`;
  const pendingDelete = (why) => noGo(`${rowSaid} The custom hostname was NOT deleted — the DELETE at Cloudflare is still to do: ${why}. Until then the name keeps coming to the Worker.${wasOff ? '' : minting} Put that right, then run ${again} again.`);
  let zid; let found;
  try {
    if (!cfg.platformZone) throw new Stop(noPlatformZone(ctx));
    ctx.apiToken();
    zid = await platformZoneId(ctx, '');
    found = await findCustomHostname(ctx, zid, host);
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    return pendingDelete(String(e.message).replace(/[\s.;—-]+$/, '').replace(/ — nothing was sent$/i, '').replace(/\. Nothing was sent$/i, ''));
  }
  if (found.error) return pendingDelete(`Cloudflare did not say whether it has a custom hostname ${host} (${found.error})`);
  const rec = found.rec;
  const st = rec ? L.customHostnameState(rec) : null;
  if (rec && !L.RE_CUSTOM_HOSTNAME_ID.test(String(st.id))) return pendingDelete(`Cloudflare's record for ${host} carries no id to delete it by`);
  if (!rec) {
    if (!row) return go(`nothing to remove: ${host} has no hosts row and Cloudflare has no custom hostname of that name.`, null);
    if (wasOff) return go(`${host} is removed already: its row is off and Cloudflare has no custom hostname of that name.`, null);
  } else {
    out(`  → DELETE the custom hostname ${host} (id ${st.id})`);
    const d = await ctx.cfApi('DELETE', `/zones/${zid}/custom_hostnames/${st.id}`);
    const after = await findCustomHostname(ctx, zid, host);
    const left = after.rec ? L.customHostnameState(after.rec) : null;
    const gone = !after.error && (!left || ['deleted', 'pending_deletion'].includes(left.status));
    if (!gone) {
      return noGo(`${row ? `the row of ${host} is off, so the app refuses the host` : `${host} has no row`}, but the custom hostname is still at Cloudflare (the DELETE: ${cfOk(d) || (d.status === 200 && !d.error) ? 'answered 200' : cfWhy(d)}${after.error ? `; reading it back: ${after.error}` : `; it reads "${left.status}"`}) — the name keeps coming to the Worker. Run ${again} again.`);
    }
    out(`  ✓ Cloudflare ${left ? `reports the custom hostname "${left.status}"` : 'has no custom hostname of that name any more'}`);
  }
  return go(`${host} is removed: ${row ? 'its row is off' : 'it had no row'} and Cloudflare no longer routes the name to us.${wasOff ? '' : minting}`, `the client may delete their DNS record (${recordSaid(cfg, host)}); ${CMD} platform shows the quota`);
}

/**
 * Does `host`, asked without a key, arrive through the Worker — the app's
 * key gate, through Cloudflare (notOurKeyGate)? Per address family; a row
 * that redirects to its primary is asked by POST. Lines to print, never a
 * verdict: `hostname status` reports them for an active row.
 */
async function arrivalLines(ctx, host, post) {
  const via = hostVia(ctx, host);
  const lines = [];
  for (const fam of [4, 6]) {
    let r;
    try { r = await ctx.req(via + DIAG, post ? { family: fam, ...postAsk() } : { family: fam }); } catch (e) {
      lines.push(NO_ROAD.has(e.code) ? `  · IPv${fam}: ${host} not reachable over it from this machine (${e.code}) — untested` : `  ! IPv${fam}: ${host}${DIAG} asked without a key ended in ${String(e.code || e.message).slice(0, 60)}`);
      continue;
    }
    const why = notOurKeyGate(r);
    lines.push(why
      ? `  ! IPv${fam}: ${host}${DIAG} ${why} — from this machine the name does NOT arrive through the Worker${r.headers['cf-ray'] ? '' : ' (no cf-ray: the tenant\'s DNS is not pointed at the platform, or a resolver still holds the old record for its TTL)'}`
      : `  ✓ IPv${fam}: without a key ${host}${DIAG} answers 401${post ? ' to a POST' : ''} — the app's key gate, through Cloudflare: the name ARRIVES through the Worker`);
  }
  return lines;
}

/**
 * Before a custom hostname is deleted under an ACTIVE row: the name must not
 * be arriving through Cloudflare. With the tenant's DNS still pointed at the
 * platform, deleting the custom hostname leaves the name at Cloudflare with
 * nobody to serve it. Asked without a key over each address family: an
 * answer that carries `cf-ray` is a refusal; a family with no road is
 * untested; any other failure, and no family asked at all, is "not shown" —
 * a refusal too. What it does not see: other resolvers, which follow within
 * the old record's TTL — the runbook's wait.
 * `portal`: for a portal row a name that does not RESOLVE over a family (the
 * DNS seam answers ENODATA / ENOTFOUND) is shown not to arrive over it, and
 * a name that resolves over neither arrives nowhere: the stage goes on.
 */
async function assertNotThroughCloudflare(ctx, host, tail, { portal = false } = {}) {
  const via = hostVia(ctx, host);
  const asked = [];
  // a PORTAL row only: its one record is the tenant's CNAME to the platform, so once that is deleted the name does
  // not RESOLVE — and a name with no address arrives nowhere. Asked of DNS first, per family; only "no such name /
  // no such record" counts (DNS_NONE): a question that failed any other way shows nothing, and the family is asked
  // over https as before. A public row is never asked this: it keeps a record of its own
  const unresolved = [];
  for (const fam of [4, 6]) {
    if (portal) {
      const type = fam === 4 ? 'A' : 'AAAA';
      let none = false;
      try { await ctx.dns(null, host, type); } catch (e) { none = !!e && DNS_NONE.has(e.code); }
      if (none) { unresolved.push(fam); ctx.out(`  · IPv${fam}: ${host} has no ${type} answer in DNS — it does not resolve over it, so nothing arrives there`); continue; }
    }
    let r;
    try { r = await ctx.req(via + DIAG, { family: fam }); } catch (e) {
      if (NO_ROAD.has(e.code)) { ctx.out(`  · IPv${fam}: ${host} not reachable over it from this machine (${e.code}) — untested`); continue; }
      throw new Stop(`over IPv${fam}, ${host} asked without a key ended in ${String(e.code || e.message).slice(0, 60)} — that the name no longer arrives through Cloudflare is not shown. ${tail}`);
    }
    if (r.headers['cf-ray']) throw new Stop(`over IPv${fam}, ${host} still answers THROUGH Cloudflare (a cf-ray header, status ${r.status}): the tenant's DNS points at the platform, and deleting the custom hostname now would leave the name with nobody to serve it. ${portal ? "First the tenant DELETES the name's record (a portal host attached this way has no older record to put back) and its TTL passes" : "First the tenant puts the name's old record back (the undo of the cutover) and its TTL passes"}; then run this again. ${tail}`);
    asked.push(fam);
  }
  if (portal && !asked.length && unresolved.length === 2) { ctx.out(`  ✓ ${host} does not resolve over IPv4 or IPv6 (no A and no AAAA answer): the tenant's record is gone, and from here the name arrives nowhere — not through Cloudflare`); return; }
  if (!asked.length) throw new Stop(`${host} was not reachable over either address family from this machine — that the name no longer arrives through Cloudflare is not shown. ${tail}`);
  ctx.out(`  ✓ asked without a key over ${asked.map((f) => 'IPv' + f).join(' and ')}, ${host} does not answer through Cloudflare (no cf-ray)${portal ? '' : ': from here the name is on its own road'}`);
}

/**
 * `hostname release`: the UNDO OF AN ADOPTION. The custom hostname is deleted
 * at Cloudflare and the row's id cleared; the row STAYS ACTIVE, with its
 * primary flag, its redirect and its owner — the app goes on serving the
 * name on its own road. Refused unless that road is read and standing
 * (directRoad 'own': without one, the row would be an active host no request
 * can reach — that is `hostname remove`'s case), and, while a custom
 * hostname exists, unless the name is shown NOT to arrive through Cloudflare
 * any more. Cloudflare first, the row last: a run that stops between the two
 * leaves a row holding the id of a hostname that is gone, which `hostname
 * status` names and this stage finishes. It also finishes an adoption that
 * stopped half-way (a custom hostname, and an active row without its id).
 * A PORTAL row is released the same way with two differences: no road of
 * its own is asked for (it never had one — the released row is active and
 * reached by nothing, and switching it off is the runbook's portal undo, by
 * hand), and a name that no longer RESOLVES is shown not to arrive
 * (assertNotThroughCloudflare, `portal`).
 */
async function hostnameRelease(ctx) {
  const { out, args } = ctx;
  const host = args.host;
  const { conn } = await hostnameStart(ctx);
  const row = await L.readClientHost(conn, host);
  // an active public row with no id and no mark is let through: an adoption that stopped half-way leaves exactly that,
  // with a custom hostname at Cloudflare to delete. Every row that HOLDS an id is judged by releaseRefusal — and one
  // without the adoption mark is refused there: it is `hostname remove`'s
  // …and an active PORTAL row with no id and no mark the same way: its adoption stopped half-way, or it was never attached
  const halfWay = !!row && L.ADOPTABLE_ROLES.includes(L.roleOf(row)) && row.status === 'active' && row[L.CF_ID_COLUMN] == null && !L.isAdopted(row);
  const why = halfWay ? null : L.releaseRefusal(row);
  if (why) throw new Stop(`${why}. Nothing was written`);
  const portal = L.roleOf(row) === 'portal';
  const rowId = row[L.CF_ID_COLUMN] == null ? null : String(row[L.CF_ID_COLUMN]);
  out(`  · ${ctx.dbLabel || 'the database'}: ${host} is an active ${portal ? 'portal' : 'public'} row (id ${row.id}) of ${ownerOfRow(row)}${Number(row.is_primary) === 1 ? ', primary' : ''}${Number(row.redirect_to_primary) === 1 ? ', redirecting to its primary' : ''}; custom hostname id ${rowId || 'none'}`);
  if (portal) {
    // a portal row never had a road of its own: gcloud is not asked, and the released row is active and reached by nothing
    out(`  · a portal row has no road of its own, and release asks for none: once released the row stays ACTIVE and nothing reaches ${host}. Switching the row off is the last step of the portal undo, by hand (${PORTAL_RUNBOOK})`);
  } else {
    const rd = await directRoad(ctx, host);
    if (rd.road !== 'own') throw new Stop(`release leaves ${host} an ACTIVE host of the app without its custom hostname — right only for a name that reaches the app on a road of its own, and ${rd.text}. ${rd.road === 'none' ? `The row is not switched off by this script either: put the domain mapping back first (${FIRM_RUNBOOK}), or leave the hostname attached — the platform is then the name's only road` : 'Put that right and run the stage again'}. Nothing was written`);
    out(`  ✓ ${rd.text}: the row stays a host of the app`);
  }
  const zid = await platformZoneId(ctx, 'Nothing was written.');
  const found = await findCustomHostname(ctx, zid, host);
  if (found.error) throw new Stop(`Cloudflare did not say whether it has a custom hostname ${host} (${found.error}) — nothing was written`);
  const rec = found.rec;
  const st = rec ? L.customHostnameState(rec) : null;
  if (rec && !L.RE_CUSTOM_HOSTNAME_ID.test(String(st.id))) throw new Stop(`Cloudflare's record for ${host} carries no id to delete it by — nothing was written`);
  if (!rec && rowId == null) return go(`nothing to release: ${host} is an active ${portal ? 'portal' : 'public'} row with no custom hostname id, and Cloudflare has no custom hostname of that name.`, `${CMD} check --host ${host}`);
  out(`  · Cloudflare: ${st ? `custom hostname ${st.id}, status "${st.status}", ssl.status "${st.ssl}"${rowId && st.id !== rowId ? ' — NOT the id the row holds' : ''}` : 'no custom hostname of that name (the row holds the id of one that is gone)'}`);
  if (rec) await assertNotThroughCloudflare(ctx, host, 'Nothing was written.', { portal });
  const steps = [];
  if (rec) steps.push(`delete the custom hostname at Cloudflare (id ${st.id}; its certificate is revoked)`);
  if (rowId != null) steps.push(`clear the custom hostname id and the adoption mark of the row (id ${row.id})`);
  const stays = portal
    ? `The row stays ACTIVE — status, is_primary, redirect_to_primary and brand_id are not written — and NOTHING reaches ${host}: a portal row has no road of its own. Switching the row off is the last step of the portal undo, by hand in the SU db console (${PORTAL_RUNBOOK}).`
    : `The row stays ACTIVE — status, is_primary, redirect_to_primary and brand_id are not written — and the app goes on serving ${host} on its own road.`;
  const again = `${CMD} hostname release --host ${host} --apply`;
  if (!args.apply) return go(`CHECK passed, nothing written. --apply will: ${steps.join('; then ')}. ${stays}`, again);

  await assertLandedTree(ctx, 'hostname release');
  if (rec) {
    out(`  → DELETE the custom hostname ${host} (id ${st.id})`);
    const d = await ctx.cfApi('DELETE', `/zones/${zid}/custom_hostnames/${st.id}`);
    const after = await findCustomHostname(ctx, zid, host);
    const left = after.rec ? L.customHostnameState(after.rec) : null;
    const gone = !after.error && (!left || ['deleted', 'pending_deletion'].includes(left.status));
    if (!gone) return noGo(`the custom hostname ${host} is still at Cloudflare (the DELETE: ${cfOk(d) || (d.status === 200 && !d.error) ? 'answered 200' : cfWhy(d)}${after.error ? `; reading it back: ${after.error}` : `; it reads "${left.status}"`}). The row was not written: it is active and holds its id, as before. Run ${again} again.`);
    out(`  ✓ Cloudflare ${left ? `reports the custom hostname "${left.status}"` : 'has no custom hostname of that name any more'}`);
  }
  if (rowId != null) {
    let r;
    try { r = await L.releaseClientHost(conn, host, rowId); } catch (e) {
      const said = e instanceof Stop ? e.message : `the database write failed (${String(e && e.message).replace(/\s+/g, ' ').slice(0, 200)})`;
      throw new Stop(`${said}. The custom hostname is gone at Cloudflare and the row of ${host} still holds its id; the row is active${portal ? '' : ' and the app serves the name as before'}. Run ${again} again: it clears the id`);
    }
    out(r.wrote ? `  ✓ cleared the custom hostname id and the adoption mark of the row (id ${r.row.id}); it is ${r.row.status}${Number(r.row.is_primary) === 1 ? ', primary' : ''}${Number(r.row.redirect_to_primary) === 1 ? ', redirecting to its primary' : ''} — as before` : `  ✓ the row holds no custom hostname id already (id ${r.row.id}, ${r.row.status})`);
  }
  return go(`${host} is released: Cloudflare has no custom hostname of that name and the row holds no id. ${stays}`, portal ? `Fred: switch the row of ${host} off in the SU db console unless the host is to be attached again (${PORTAL_RUNBOOK})` : `${CMD} check --host ${host}`);
}

const stageHostname = (ctx) => ({ add: hostnameAdd, status: hostnameStatus, remove: hostnameRemove, release: hostnameRelease })[ctx.args.action](ctx);

/**
 * `check --host` for a client hostname: the platform zone (platformFacts) and
 * the custom hostname record, as rows. → { platform, record, keyless: null }
 *   record  'ready' (both statuses active, and the row's id) | 'notready' | 'unread' | 'gone' (no record of that
 *           name, another record under it, or moved / deleted / blocked — each a ✗ naming hostname remove)
 */
async function clientHostFacts(ctx, conn, host, cfId, row) {
  const res = { platform: false, record: 'unread', keyless: null, road: null, out: null, adopted: null, migration: null };
  const what = `custom hostname ${host}`;
  // the row with its adoption mark. A table that has no such column yet: a ✗ naming the migration — the way out of
  // every state below is chosen by that mark, and it is never guessed
  const missing = await L.clientColumnsMissing(conn);
  if (missing) { res.migration = missing; row(what, missing, '✗'); return res; }
  const own = await L.readClientHost(conn, host);
  res.adopted = L.isAdopted(own);
  // a PORTAL row attached as a custom hostname (hostname add --adopt): no road of its own, and none is asked about
  const portal = !!own && L.roleOf(own) === 'portal';
  res.portal = portal;
  if (portal && !res.adopted) { row(what, `the row of ${host} is a PORTAL row that holds a custom hostname id and NO adoption mark — a state no stage of this script writes. Look at the row in the SU db console`, '✗'); return res; }
  try { ctx.apiToken(); } catch (e) { row(what, e.message, '✗'); return res; }
  const pf = await platformFacts(ctx);
  for (const [mark, w, text] of pf.rows) row(w, text, mark);
  res.platform = pf.problems.length === 0;
  // an ADOPTED host keeps a road of its own to the app — the undo of its adoption, and what serves it until its DNS
  // points at the platform. Whether that road stands TODAY is asked of gcloud; what the row IS comes from its mark
  if (portal) row(`the road of ${host} (a PORTAL host attached as a custom hostname)`, 'none of its own, and none is asked for: the platform is the name\'s only road, from the moment the tenant\'s DNS record points at it');
  else if (res.adopted) {
    const rd = await directRoad(ctx, host);
    res.road = rd.road;
    row(`the road of its own of ${host} (an ADOPTED host)`, rd.road === 'own' ? `${rd.text} — the app serves the name there whenever its DNS is not pointed at the platform, and ${CMD} hostname release is the undo` : `${rd.text} — the undo of the adoption does not stand${rd.road === 'unread' ? ', or was not read' : ''}: ${CMD} hostname release refuses until it does, and the row is never switched off`, rd.road === 'own' ? '✓' : '!');
  }
  if (!pf.zone) return res;
  const found = await findCustomHostname(ctx, pf.zone.id, host);
  if (found.error) { row(what, `unread (${found.error})`, '!'); return res; }
  const removeCmd = wayOut(host, own);
  res.out = removeCmd;
  if (!found.rec) { res.record = 'gone'; row(what, `Cloudflare has NO custom hostname of that name, and the row is active — the app counts as a host a name Cloudflare does not route to us. ${removeCmd}`, '✗'); return res; }
  const s = L.customHostnameState(found.rec);
  if (s.id !== cfId) { res.record = 'gone'; row(what, `Cloudflare has another custom hostname under that name than the one the row holds — ${removeCmd}`, '✗'); return res; }
  if (s.gone) { res.record = 'gone'; row(what, `Cloudflare reports it "${s.status}" and the row is active — ${removeCmd}`, '✗'); return res; }
  if (!s.ready && !L.CUSTOM_HOSTNAME_SERVING.includes(s.status) && res.adopted) {
    res.record = 'attached';
    row(what, `ATTACHED, the tenant's DNS not yet pointed at the platform: status "${s.status}" (id ${s.id}); ${certSaid(s)}. Not a fault — ${portal ? 'nothing serves a portal host attached this way until the tenant adds its record' : 'an adopted host is served on its own road until its record changes'}`, '!');
    return res;
  }
  res.record = s.ready ? 'ready' : 'notready';
  row(what, s.ready ? `status "active", ssl.status "active" (id ${s.id})` : `status "${s.status}", ssl.status "${s.ssl}" — not both active${s.errors.length ? `: ${s.errors.join(' / ')}` : ''}`, s.ready ? '✓' : '!');
  return res;
}

// ─────────────────────────────────────────────────────────────────────────────
// prove
// ─────────────────────────────────────────────────────────────────────────────

/** Cloudflare's published address ranges (plain text, one CIDR per line). */
async function cloudflareRanges(ctx) {
  if (ctx.stub) return null;
  try {
    const [a, b] = await Promise.all([ctx.req('https://www.cloudflare.com/ips-v4'), ctx.req('https://www.cloudflare.com/ips-v6')]);
    const list = (a.body.toString() + '\n' + b.body.toString()).split(/\s+/).filter((c) => /^[0-9a-f:.]+\/\d+$/i.test(c));
    return list.length >= 10 ? list : null;
  } catch (_) { return null; }
}

/**
 * The ONE place a request is given the session key. `send(url, opts)` is
 * ctx.req with the key header added. For a PUBLIC host (`pub`) it refuses —
 * a Stop, nothing sent — any request whose path, as it goes on the wire
 * (opts.rawPath, else the URL's own), is not exactly the diagnostic path,
 * optionally followed by ?query: every other path of such a host may be
 * answered by the brand's own site, or by a route that is not ours.
 * `pub` is then { origin, families }: a request to that origin (the public
 * host itself) must also NAME an address family, one of `families` — those
 * whose keyless question was answered by our key gate (the gate below). A
 * request that leaves the family to the system could travel a road nobody
 * asked. Requests to any other origin (the app's own host) name what they like.
 * A PORTAL host is held to the same two rules (`pub.what` = 'portal' names it
 * in a refusal): the hostname is ours, but the key has no business on any
 * other path of it — the app answers them 404 — and none over a road that was
 * not asked. An APP host (`pub.what` = 'app') is held to the family rule
 * only: the whole hostname is the app, so any path may carry the key, but
 * never over a road whose keyless question was not answered by our key gate.
 * A CLIENT hostname (`pub.what` = 'client') gets NOTHING: the sender refuses
 * every request, whatever its origin, path or family — that variant of prove
 * (stageProveClient) is keyless by construction and never builds a sender;
 * this refusal is the second lock (tests/frontDoorScript.test.js pins both).
 * Any other `what`, or none, is a public host's: both rules.
 */
const PUBLIC_KEY_PATH = /^\/api\/readonly\/front-door(?:\?[^#]*)?$/;
function keyedSender(ctx, key, pub) {
  return async (url, opts = {}) => {
    // A CLIENT hostname: its zone is not in our account, so the client's own DNS, proxy or Cloudflare zone can stand in
    // front of us. No request of a run that proves one carries the key — to the host, or anywhere else. Outright.
    if (pub && pub.what === 'client') throw new Stop('refused to send the session key in a run that proves a client hostname — the zone of such a host is not in our account, and no request of that run carries the key. Nothing was sent for it');
    let wire = opts.rawPath;
    if (wire == null) { const u = new URL(url); wire = u.pathname + u.search; }
    const what = pub && (pub.what === 'portal' || pub.what === 'app') ? pub.what : 'public';
    if (pub && what !== 'app' && !PUBLIC_KEY_PATH.test(String(wire))) {
      throw new Stop(`refused to send the session key to the path ${String(wire).slice(0, 120)} of a ${what} host — it goes only to ${DIAG}, as written. Nothing was sent for it`);
    }
    // fail closed: a public sender that was not told its origin treats every request as one to the public host
    if (pub && (typeof pub.origin !== 'string' || new URL(url).origin === pub.origin)) {
      const passed = Array.isArray(pub.families) ? pub.families : [];
      if (!passed.includes(opts.family)) {
        throw new Stop(`refused to send the session key to ${what === 'app' ? 'an' : 'a'} ${what} host ${opts.family == null ? 'without naming an address family' : `over IPv${String(opts.family).slice(0, 4)}`} — it goes only over a family whose keyless question the app's key gate answered (${passed.map((f) => 'IPv' + f).join(', ') || 'none'}). Nothing was sent for it`);
      }
    }
    return ctx.req(url, { ...opts, headers: { 'x-readonly-api-key': key, ...(opts.headers || {}) } });
  };
}

async function diag(send, base, opts = {}) {
  const r = await send(base + DIAG, opts);
  const j = json(r);
  return { status: r.status, j: j && j.ok === true && j.seen ? j : null, headers: r.headers };
}

const keyHint = (status) => (status === 401 ? 'YC_SESSION_KEY is not a live session key' : status === 403 ? 'the session key in YC_SESSION_KEY lacks the sql.ro scope the route needs' : 'is YC_SESSION_KEY a live session key holding sql.ro?');

function sessionKey(ctx) {
  const key = String(ctx.env.YC_SESSION_KEY || '').trim();
  if (!key) throw new Stop('prove needs a session key holding the sql.ro scope in the environment variable YC_SESSION_KEY (never as an argument)');
  ctx.masker.add(key, { label: 'session key' });
  return key;
}

function socketLines(ctx, label, j) {
  const s = j.socket || {};
  const xff = Array.isArray(j.seen.x_forwarded_for) ? j.seen.x_forwarded_for : [];
  ctx.out(`  · ${label}: socket ${L.describeIp(s.address)}, loopback=${s.loopback === true}; req_ip ${L.describeIp(j.req_ip)}; client_ip ${L.describeIp(j.client_ip)}; X-Forwarded-For ${xff.length} element(s) [${xff.map(L.describeIp).join(', ')}]`);
}

async function stageProveDirect(ctx) {
  const { out } = ctx;
  const key = sessionKey(ctx);
  const app = await ctx.appUrl();
  let d;
  try { d = await diag(keyedSender(ctx, key, false), app); } catch (e) { return noGo(`${new URL(app).host} did not answer (${e.message}).`); }
  if (d.status === 404) return noGo(`${DIAG} is not live on ${new URL(app).host} (404) — the diagnostic route has not been deployed.`);
  if (!d.j) return noGo(`${DIAG} answered ${d.status} without the expected body — ${keyHint(d.status)}.`);
  const j = d.j;
  out(`  · ${new URL(app).host}, commit ${String(j.commit || '').slice(0, 7)}, mode ${j.mode}, from_front_door=${j.from_front_door}, host_kind=${j.host_kind}`);
  socketLines(ctx, 'direct', j);
  if (d.headers['cf-ray']) out('  ! this answer came through Cloudflare (cf-ray): the app host is proxied, so this is not the bare direct path');
  const sock = L.classifyIp(j.socket && j.socket.address);
  if (j.socket && j.socket.loopback === true) {
    return noGo('MEASURED: an outside request arrives on a LOOPBACK socket. The loopback exemption of enforce would admit every request — enforce must not be turned on until it is replaced (ref/plans.md, before enforce).');
  }
  if (!sock.family) return noGo('the origin reported no socket address — the measurement cannot be judged.');
  return go(`MEASURED: an outside request arrives on a ${sock.kind} IPv${sock.family} socket, not loopback — the loopback exemption does not admit it. req_ip is ${L.describeIp(j.req_ip)}.`, 'record this line in ref/plans.md (before enforce)');
}

/**
 * Where `prove --host` may send the session key: a host this database names —
 * an active hosts row, or the app's own host. A typo, or a look-alike name,
 * gets no request at all. In a rehearsal: FRONT_DOOR_STUB_HOST_URL, loopback
 * only. There is no flag that widens this; a test replaces the database
 * (deps.connect), which the command line cannot.
 *
 * `kind` picks the proofs: 'public' when the host's ACTIVE row has role
 * 'public' (only some of its paths reach the app), 'portal' when it has role
 * 'portal' (the client portal and nothing else; `brand` is then the row's
 * brand id, null = the firm's), 'client' when the public row also carries a
 * custom hostname id (a client's own hostname: no key is ever sent in that
 * run) — and when a PORTAL row carries one with the adoption mark
 * (`portalClient` true: the same keyless run, with the portal's proofs),
 * 'app' for an app row and for the app's own host, which is never
 * looked up.
 */
async function proveTarget(ctx, host) {
  const app = await ctx.appUrl();
  const activeRow = async () => {
    const conn = await ctx.db();
    await L.assertHostsShape(conn);
    const hosts = await L.readHosts(conn);
    const found = hosts.find((r) => r.hostname === host && r.status === 'active') || null;
    const row = found ? { ...found, hosts } : null;
    // a public row that carries a custom hostname id is a CLIENT's own hostname: a zone that is not ours
    const client = (await L.clientHostIds(conn)).get(host);
    if (row && L.roleOf(row) === 'public' && client) return { ...row, client: true };
    // a PORTAL row that carries the id AND the adoption mark is a portal host attached as a custom hostname (hostname
    // add --adopt): a zone that is not ours either — the same keyless run, with the portal's proofs
    if (row && L.roleOf(row) === 'portal' && client && client.adopted === true) return { ...row, client: true, portalClient: true };
    // …a table that has no adoption mark yet: whether the portal row is an adopted one is not known, and never guessed
    if (row && L.roleOf(row) === 'portal' && client && client.adopted == null) throw new Stop(`${(await L.clientColumnsMissing(conn)) || `the adoption mark of the row of ${host} was not read`}. Nothing was sent`);
    // …and an id on any other row is a state no stage writes: nothing is proved, and no key goes to the name
    if (row && client) throw new Stop(`the hosts row of ${host} (id ${row.id}) holds a custom hostname id and its role is '${String(L.roleOf(row)).slice(0, 20)}', ${L.roleOf(row) === 'portal' ? 'with no adoption mark' : 'not public'} — a state no stage of this script writes, and a session key is never sent to a name Cloudflare may hand to another zone's Worker. Correct the row (${CMD} hostname status --host ${host}). Nothing was sent`);
    // …and one whose row is not active is proved by nothing: the app does not serve it, and no key ever goes to such a name
    if (!row && client) throw new Stop(`${host} is a client hostname whose row is ${String(client.status).slice(0, 20)}, not active — the app does not serve it, so there is nothing to prove (${CMD} hostname status --host ${host}). Nothing was sent`);
    return row;
  };
  // the row's role, read as the app reads it (lib hostRole); a role that is none of the three is a Stop, never a guess
  const kindOf = (row) => (row ? (row.client === true ? 'client' : L.hostRole(row)) : 'app');
  const brandOf = (row) => (row && row.brand_id != null ? Number(row.brand_id) : null);
  // a FIRM's public host (a public row with no brand, not a client's): the whole hostname is the app's. `redirect`: the
  // app answers a GET there with a 302 to `primary`; `appHosts`: the active app rows, for the cross-host cache proof
  const firmOf = (row) => {
    // a client hostname whose row redirects to its primary (an adopted `www`): its proofs are asked by POST too
    if (row && row.portalClient === true) return { firm: false, redirect: false, primary: null, portalClient: true };
    if (row && kindOf(row) === 'client') return { firm: false, redirect: redirectsToPrimary(row.hosts, row), primary: groupPrimary(row.hosts, row) };
    if (!row || kindOf(row) !== 'public' || row.brand_id != null) return { firm: false };
    return { firm: true, redirect: redirectsToPrimary(row.hosts, row), primary: groupPrimary(row.hosts, row), appHosts: row.hosts.filter((h) => h.status === 'active' && L.roleOf(h) === 'app').map((h) => h.hostname) };
  };
  if (ctx.stub) {
    let u = null;
    try { u = new URL(ctx.env.FRONT_DOOR_STUB_HOST_URL || ''); } catch (_) { /* below */ }
    if (!u || !isLoopbackUrl(u)) throw new Stop('a rehearsal talks to this machine only: FRONT_DOOR_STUB_HOST_URL must be http on 127.0.0.1 or localhost');
    // the scratch database's row decides the proofs; the target stays this machine
    const stubRow = await activeRow();
    return { app, via: u.origin, kind: kindOf(stubRow), brand: brandOf(stubRow), ...firmOf(stubRow) };
  }
  // the app's OWN host: the same origin as the app_url row, port and all — not merely the same name. Its row is not
  // looked up — UNLESS a row of that name holds a custom hostname id: then the name is a CLIENT hostname whatever
  // app_url says, and the shortcut must not hand it the keyed kind (activeRow decides, and stops where it cannot)
  if (new URL(app).origin === new URL(`https://${host}`).origin && !(await L.clientHostIds(await ctx.db())).has(host)) return { app, via: `https://${host}`, kind: 'app', own: true };
  const row = await activeRow();
  if (!row) {
    throw new Stop(`${host} is not an active row of the hosts table, nor the app's own host — a session key is sent only to a host this database names (a typo?). Nothing was sent`);
  }
  return { app, via: `https://${host}`, kind: kindOf(row), brand: brandOf(row), ...firmOf(row) };
}

// What OUR app answers on the diagnostic path to a request with no key — the
// two values are copies; tests/frontDoorScript.test.js reads the two source
// files and fails when either no longer holds them.
//   [src lib/auth.readonly.js readonlyApiKeyAuth, the missing-header answer: res.status(401).json({ error: … })]
const APP_NO_KEY_ERROR = 'Readonly API key required (X-Readonly-Api-Key header)';
//   [src routes/api.readonly.js frontDoorEchoGuard, mounted ahead of the auth: res.set("Cache-Control", …)]
const APP_DIAG_CACHE_CONTROL = 'no-store, no-transform';

/**
 * Is `r` — the answer to the diagnostic path asked WITHOUT a key — our app's
 * key gate, reached through Cloudflare? → null when it is, else the part that
 * differed. A 401 alone proves nothing: a hostname whose DNS record is not
 * proxied has inert routes, every request goes to the brand's own server, and
 * a site behind a login answers 401 on every path. So ALL of: status 401; a
 * cf-ray header (the answer came through Cloudflare); the Cache-Control the
 * route's guard sets (case and spaces aside); the JSON body the app's key
 * gate gives for a missing key, and nothing else in it. Pure.
 */
function notOurKeyGate(r) {
  if (!r || r.status !== 401) return `answered ${r && r.status} without a key, not the app's 401`;
  const h = r.headers || {};
  if (!h['cf-ray']) return 'answered 401 without a key but with no cf-ray header — the answer did not come through Cloudflare (is the hostname\'s DNS record proxied?)';
  const squeeze = (v) => String(v == null ? '' : v).toLowerCase().replace(/\s+/g, '');
  if (squeeze(h['cache-control']) !== squeeze(APP_DIAG_CACHE_CONTROL)) return `answered 401 without a key but with Cache-Control "${String(h['cache-control'] == null ? '' : h['cache-control']).slice(0, 80)}", not the app's "${APP_DIAG_CACHE_CONTROL}"`;
  const b = json(r);
  const ours = b && typeof b === 'object' && !Array.isArray(b) && Object.keys(b).length === 1 && b.error === APP_NO_KEY_ERROR;
  if (!ours) return 'answered 401 without a key but with a body that is not the app\'s key gate\'s';
  return null;
}

/**
 * A PUBLIC host answers every path that is not routed from somebody else's
 * server. Before any request carries the session key there: (a) the zone's
 * routes, read from Cloudflare, send the diagnostic path of this hostname to
 * the Worker and to no other; (b) asked WITHOUT a key, the path answers as
 * our app's key gate through Cloudflare (notOurKeyGate — the routes alone do
 * not show the hostname is proxied at all) — asked over IPv4 and over IPv6,
 * each named: a family this machine cannot reach the host over is untested;
 * a family that ANSWERS as anything else ends the stage; one must pass.
 * Throws Stop otherwise. → { patterns: the routes that send the path to the
 * Worker, families: the families that passed — the only ones a request with
 * the key may name (keyedSender) }.
 */
async function assertKeyMayGoToPublicHost(ctx, host, via) {
  const unsent = 'No request carrying the session key was sent.';
  const trig = await cloudflareTriggers(ctx, host);
  if (!trig.routes) throw new Stop(`the Worker routes of ${host} could not be read (${trig.notes.join('; ') || 'no answer'}) — on a public host the diagnostic path belongs to the brand's own site unless a route sends it to the Worker, and that was not shown. ${unsent}`);
  // anybody else's route (or a route with no Worker) that MIGHT take a request for the path: over-matched on purpose
  const foreign = trig.routes.filter((r) => r.script !== WORKER && L.routeMightTake(r.pattern, host, DIAG));
  if (foreign.length) throw new Stop(`a route of the zone that does not name ${WORKER} might take requests for ${host}${DIAG}: ${foreign.map((r) => `${r.pattern} → ${r.script || '(no Worker)'}`).join('; ')} — the key could reach whatever is behind it. Repoint or delete it (${PUBLIC_RUNBOOK}, step (c)). ${unsent}`);
  // our own route: under-matched on purpose
  const cover = trig.routes.filter((r) => r.script === WORKER && L.routeCoversUrl(r.pattern, host, DIAG));
  if (!cover.length) throw new Stop(`no route naming ${WORKER} covers ${host}${DIAG} — the brand's own site would answer it. Add the route ${host}${DIAG}* → ${WORKER} (${PUBLIC_RUNBOOK}, step (c)). ${unsent}`);
  const families = await keylessFamilies(ctx, host, via, unsent);
  const over = families.map((f) => 'IPv' + f).join(' and ');
  ctx.out(`  ✓ ${cover.map((x) => x.pattern).join(', ')} → ${WORKER}, and without a key the path answers 401 (the app's key gate, through Cloudflare) over ${over}: the session key may go there, over ${over} only`);
  return { patterns: cover.map((x) => x.pattern), families };
}

/**
 * The diagnostic path asked by POST with an empty body — for a public host
 * whose row redirects to its primary (`www`): the app canonicalizes a GET /
 * HEAD there BEFORE its allowlist and serves a POST in place
 * [src routes/pageLanding.js, the host middleware's step 1], and the route
 * takes GET and POST alike. Typed as the proof type, so no parser ahead of
 * the route takes the (empty) body for its own.
 */
const postAsk = () => ({ method: 'POST', body: Buffer.alloc(0), headers: { 'content-type': PROOF_TYPE } });

/** The errors that mean "this machine has no road to the host over that address family" — nothing else is untested. */
const NO_ROAD = new Set(['ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL', 'ENETDOWN', 'ENOTFOUND']);

/**
 * The keyless question, over IPv4 and over IPv6, each named: does the
 * diagnostic path of `host` answer as our app's key gate through Cloudflare
 * (notOurKeyGate)? Each family is its own road to the host (its own DNS
 * record). → the families that passed; throws Stop when one ANSWERS as
 * anything else, or when none could be asked.
 */
async function keylessFamilies(ctx, host, via, unsent, hint = null, post = false) {
  const families = [];
  const unreached = [];
  for (const fam of [4, 6]) {
    let r;
    // `post`: a host whose row redirects to its primary answers a GET with that redirect before anything else
    try { r = await ctx.req(via + DIAG, post ? { family: fam, ...postAsk() } : { family: fam }); } catch (e) {
      // "untested" is for a family this machine has no road over (no address of that family, no network).
      // Anything else — a reset, a TLS failure, a timeout — is an answer of a kind, from we do not know whom.
      if (!NO_ROAD.has(e.code)) throw new Stop(`over IPv${fam}, ${host}${DIAG} asked without a key ended in ${String(e.code || e.message).slice(0, 60)} — not a missing network, so whatever is there is not shown to be the app. ${unsent}`);
      unreached.push(`IPv${fam}: ${e.code || e.message}`); ctx.out(`  · IPv${fam}: ${host} not reachable over it from this machine (${e.code || e.message}) — untested`); continue; }
    const why = notOurKeyGate(r);
    if (why) throw new Stop(`over IPv${fam}, ${host}${DIAG} ${why}${hint ? hint(r.status) : ''} — whatever answered is not shown to be the app (the hostname's DNS record is not proxied, the route is new and not everywhere yet, the Worker lacks a secret, or the app does not know the host). ${unsent}`);
    families.push(fam);
  }
  if (!families.length) throw new Stop(`${host} did not answer the question asked without a key over either address family (${unreached.join('; ')}). ${unsent}`);
  return families;
}

/**
 * An APP host and a PORTAL host are hostnames of ours, wholly routed to the
 * Worker — when they are. A hosts row says nothing about DNS or routes: the
 * name may point at somebody else's server, only some of its paths may be
 * routed, or another Worker may hold part of it — and a request with the
 * session key would hand the key to whoever answers that path. So, before
 * any such request: (a) Cloudflare's own lists show the WHOLE hostname going
 * to the Worker (wholeHostState: a Custom Domain naming it, or a route
 * `<host>/*`), no route covering the hostname ON ANY PATH that names another
 * Worker, or none, unless our exact `<host>/*` is known to outrank it, and
 * no other Worker holding the hostname as a Custom Domain; routes or Custom
 * Domains that could not be read are a refusal; (b) the keyless question
 * over each address family (keylessFamilies). Throws Stop otherwise.
 * → { patterns, domain, families }.
 */
async function assertKeyMayGoToWholeHost(ctx, host, via, runbook, hint = null, { post = false, routeOnly = false } = {}) {
  const unsent = 'No request carrying the session key was sent.';
  const trig = await cloudflareTriggers(ctx, host);
  const show = (list, f) => list.map((x) => `${x[f[0]]} → ${x[f[1]] || '(no Worker)'}`).join('; ');
  if (!trig.routes) throw new Stop(`the Worker routes of ${host} could not be read (${trig.notes.join('; ') || 'no answer'}) — that the hostname goes to ${WORKER} and to no other Worker was not shown. ${unsent}`);
  if (!trig.domains) throw new Stop(`the Custom Domains of ${host} could not be read (${trig.notes.join('; ') || 'no answer'}) — that no other Worker is the origin of the hostname was not shown. ${unsent}`);
  const ws = wholeHostState(trig.routes, trig.domains, host);
  if (ws.wins.length) throw new Stop(`a route of the zone that does not name ${WORKER} might take requests for ${host}: ${show(ws.wins, ['pattern', 'script'])} — whatever is behind it would answer them, and it is not known to lose to a route of ours. Repoint or delete it (${runbook}). ${unsent}`);
  if (ws.otherDomains.length) throw new Stop(`${host} is a Custom Domain of another Worker: ${show(ws.otherDomains, ['hostname', 'service'])} — the key would go to it. Remove that Custom Domain (${runbook}). ${unsent}`);
  // a FIRM's public host goes to the Worker by its route only: a Custom Domain replaces the DNS record that is the undo
  if (routeOnly && ws.domain) throw new Stop(`${host} is a Custom Domain of ${WORKER} — a Custom Domain replaces the hostname's DNS record, and that record is the way back to Cloud Run. Remove it; the host takes the route ${host}/* and a proxied record (${runbook}). ${unsent}`);
  if (routeOnly && !ws.whole.length) throw new Stop(`the whole hostname ${host} is not shown to go to ${WORKER}: no route ${host}/* names it${ws.part.length ? ` (only ${ws.part.map((r) => r.pattern).join(', ')})` : ''} — whatever the hostname's DNS record names would answer. Add the route (${runbook}). ${unsent}`);
  if (!ws.domain && !ws.whole.length) throw new Stop(`the whole hostname ${host} is not shown to go to ${WORKER}: it has no Custom Domain naming the Worker and no route ${host}/* does${ws.part.length ? ` (only ${ws.part.map((r) => r.pattern).join(', ')})` : ''} — whatever the hostname's DNS record names would answer. Add one (${runbook}). ${unsent}`);
  if (ws.loses.length) ctx.out(`  ! less specific route covering ${host}: ${show(ws.loses, ['pattern', 'script'])} — not ${WORKER}; ${host}/* → ${WORKER} is the more specific pattern and wins for this host`);
  const families = await keylessFamilies(ctx, host, via, unsent, hint, post);
  const over = families.map((f) => 'IPv' + f).join(' and ');
  const by = [...(ws.domain ? [`the Custom Domain ${host}`] : []), ...ws.whole.map((x) => x.pattern)].join(', ');
  ctx.out(`  ✓ ${by} → ${WORKER} (the whole hostname), and without a key ${DIAG} answers 401${post ? ' to a POST' : ''} (the app's key gate, through Cloudflare) over ${over}: the session key may go there, over ${over} only`);
  return { patterns: ws.whole.map((x) => x.pattern), domain: ws.domain, families };
}

/** What the keyless answer of an APP host most likely means, by its status (the hints the keyed answer used to give). */
const APP_KEYLESS_HINT = (status) => (status === 522 ? ' (no Worker route yet)' : status === 503 ? ' (the Worker is routed but lacks a secret)' : status === 404 ? ' (the diagnostic route is not live)' : '');

/**
 * The portal's allowlist, asked through the host WITHOUT a key and before any
 * request carries one: GET / is a 302 to /portal/ (and arrives as one — the
 * Worker follows no redirect); the login page is 200 html; and each path of
 * PORTAL_404 — the staff shell, its script, a staff API, the encoded way
 * round the allowlist, sent raw — is a 404. Anything else means the app does
 * not treat the host as a portal host, or something else answers it: the
 * stage ends there, naming every path that was wrong. Throws Stop.
 */
async function assertPortalGateHolds(ctx, host, via, family) {
  const bad = [];
  const ask = async (p) => { try { return await ctx.req(via + '/', { rawPath: p, family }); } catch (e) { return { error: String(e.code || e.message).slice(0, 60), headers: {} }; } };
  const judge = (p, r, ok, want) => { if (r.error) bad.push(`${p}: no answer (${r.error})`); else if (!ok) bad.push(`${p} answered ${r.status}${r.headers.location ? ` to ${String(r.headers.location).slice(0, 80)}` : ''}, not ${want}`); };
  const root = await ask('/');
  judge('GET /', root, root.status === 302 && root.headers.location === '/portal/', '302 to /portal/');
  const page = await ask(PORTAL_PAGE);
  const isHtml = /^text\/html\b/i.test(String(page.headers['content-type'] || ''));
  judge(`GET ${PORTAL_PAGE}`, page, page.status === 200 && isHtml, page.status === 200 ? '200 with an html body (its Content-Type is not text/html)' : '200 html');
  for (const p of PORTAL_404) { const r = await ask(p); judge(p, r, r.status === 404, '404'); }
  if (bad.length) throw new Stop(`${host} does not answer as a portal host: ${bad.join('; ')}. A portal host serves the client portal and nothing else (routes/pageLanding.js); either the app does not know the host as one (the row is under a minute old, or an instance has not loaded the host list), or something else answers these paths. No request carrying the session key was sent.`);
  ctx.out(`  ✓ GET / is a 302 to /portal/, passed on unfollowed; ${PORTAL_PAGE} is 200 html`);
  ctx.out(`  ✓ 404, as on a portal host they must be: ${PORTAL_404.join('  ')}`);
}

/**
 * The landing boundary of a FIRM's whole public host, asked through the host
 * WITHOUT a key and before any request carries one — as the portal variant
 * asks its allowlist. The app serves such a host as a landing host
 * (routes/pageLanding.js): the staff app is not there.
 *   - each of FIRM_DEAD_ENDS is a dead end: a 302 to a site (an absolute
 *     http(s) Location) or a 404, `Cache-Control: no-store`, never a 200 —
 *     and a 302 that arrives as one was passed on unfollowed;
 *   - FIRM_OPEN answers 200 twice, not from Cloudflare's cache;
 *   - FIRM_ASSET — a file Cloudflare caches by extension — twice: 200, not
 *     from its cache, and byte-for-byte what the app's own host answers.
 * A row that REDIRECTS to its primary answers every GET with a 302 to the
 * same path on that primary, `no-store`, before its allowlist: then each of
 * those paths must be exactly that redirect (and `/` must have come through
 * Cloudflare), FIRM_ASSET twice and not from the cache; what is served is
 * proven on the primary itself.
 * Throws Stop naming every path that was wrong. → { redirected: n }
 */
async function assertLandingBoundary(ctx, host, via, family, { redirect, primary, app }) {
  const bad = [];
  const squeeze = (v) => String(v == null ? '' : v).toLowerCase().replace(/\s+/g, '');
  const ask = async (p) => { try { return await ctx.req(via + '/', { rawPath: p, family }); } catch (e) { return { error: String(e.code || e.message).slice(0, 60), headers: {} }; } };
  const said = (r) => `${r.status}${r.headers.location ? ` to ${String(r.headers.location).slice(0, 80)}` : ''} with Cache-Control "${String(r.headers['cache-control'] == null ? '' : r.headers['cache-control']).slice(0, 60)}"`;
  const cached = (r) => !['ABSENT', 'BYPASS', 'DYNAMIC'].includes(String(r.headers['cf-cache-status'] || 'absent').toUpperCase());
  const unsent = 'No request carrying the session key was sent.';
  if (redirect) {
    // every GET is the redirect to the primary, the allowlisted paths included
    const paths = [...FIRM_DEAD_ENDS, FIRM_OPEN, FIRM_ASSET, FIRM_ASSET];
    for (const [i, p] of paths.entries()) {
      const r = await ask(p);
      const want = `https://${primary}${p}`;
      if (r.error) bad.push(`${p}: no answer (${r.error})`);
      else if (r.status !== 302 || r.headers.location !== want || squeeze(r.headers['cache-control']) !== 'no-store') bad.push(`${p} answered ${said(r)}, not a 302 to ${want} with no-store`);
      else if (p === '/' && !r.headers['cf-ray']) bad.push('/ answered the redirect with no cf-ray header — it did not come through Cloudflare');
      else if (i >= paths.length - 2 && cached(r)) bad.push(`${p} was served from Cloudflare's cache (cf-cache-status ${String(r.headers['cf-cache-status']).slice(0, 20)}) — the Cache Rule for ${host}`);
    }
    if (bad.length) throw new Stop(`${host} does not answer as a public host that redirects to its primary ${primary}: ${bad.join('; ')}. Either the app does not know the row yet (it is under a minute old), the firm bound an address of its own to one of these paths on ${host}, or something else answers them (${FIRM_RUNBOOK}). ${unsent}`);
    ctx.out(`  ✓ every GET is a 302 to the same path on the primary ${primary}, no-store, passed on unfollowed (${[...new Set(paths)].join('  ')}); / came through Cloudflare, and ${FIRM_ASSET} twice was not served from its cache`);
    ctx.out(`  · NOT asked here: what the landing allowlist serves (${FIRM_OPEN}, ${FIRM_ASSET}) — on this host a GET never reaches it. ${CMD} prove --host ${primary} proves it`);
    return { redirected: paths.length };
  }
  let redirected = 0;
  for (const p of FIRM_DEAD_ENDS) {
    const r = await ask(p);
    if (r.error) { bad.push(`${p}: no answer (${r.error})`); continue; }
    const loc = String(r.headers.location || '');
    const dead = r.status === 404 || (r.status === 302 && /^https?:\/\//i.test(loc));
    if (dead && squeeze(r.headers['cache-control']) === 'no-store') { if (r.status === 302) redirected += 1; continue; }
    const hint = r.status !== 200 ? '' : p === '/' || p === '/login' ? ' (a 200: the firm has bound an address or a page to it on this host, or the staff app answers)' : ' (a 200: a file or a route of the staff app — the app does not take the host for a landing host)';
    bad.push(`${p} answered ${said(r)}, not a landing host's dead end (a 302 to a site or a 404, no-store)${hint}`);
  }
  let open = null;
  try { open = await cacheTwice(ctx, via, FIRM_OPEN, { family }); } catch (e) { bad.push(`${FIRM_OPEN}: no answer (${String(e.code || e.message).slice(0, 60)})`); }
  if (open && !open.statuses.every((x) => x === 200)) bad.push(`${FIRM_OPEN} answered ${open.statuses.join(', ')}, not 200 twice`);
  if (open && !open.ok) bad.push(`${FIRM_OPEN} twice: cf-cache-status ${open.seen.join(', ')} — Cloudflare's cache is in the path (the Cache Rule for ${host})`);
  let asset = null;
  try { asset = await cacheTwice(ctx, via, FIRM_ASSET, { family }); } catch (e) { bad.push(`${FIRM_ASSET}: no answer (${String(e.code || e.message).slice(0, 60)})`); }
  if (asset && !asset.statuses.every((x) => x === 200)) bad.push(`${FIRM_ASSET} answered ${asset.statuses.join(', ')}, not 200 twice`);
  if (asset && !asset.ok) bad.push(`${FIRM_ASSET} twice: cf-cache-status ${asset.seen.join(', ')} — Cloudflare's cache is in the path (the Cache Rule for ${host})`);
  if (asset && asset.statuses.every((x) => x === 200)) {
    try {
      const d = await ctx.req(app + FIRM_ASSET);
      const h = (r) => crypto.createHash('sha256').update(r.body).digest('hex');
      if (d.status !== 200 || h(d) !== h(asset.first)) bad.push(`${FIRM_ASSET} through the host is not byte-for-byte the app's own (${asset.first.status} | ${d.status})`);
    } catch (e) { bad.push(`${FIRM_ASSET} on the app's own host: no answer (${String(e.code || e.message).slice(0, 60)})`); }
  }
  if (bad.length) throw new Stop(`${host} does not answer as a public host of the firm: ${bad.join('; ')}. A public host serves the landing allowlist and the firm's own addresses, and is a dead end for everything else (routes/pageLanding.js); either the app does not know the host as one (the row is under a minute old, or an instance has not loaded the host list), or something else answers these paths (${FIRM_RUNBOOK}). ${unsent}`);
  ctx.out(`  ✓ dead ends, as on a landing host (a 302 to a site or a 404, each no-store, never a 200): ${FIRM_DEAD_ENDS.join('  ')}${redirected ? ` — ${redirected} arrived as a 302, passed on unfollowed` : ''}`);
  ctx.out(`  ✓ ${FIRM_OPEN} twice: 200, cf-cache-status ${open.seen.join(', ')} — the landing allowlist serves it, not Cloudflare's cache`);
  ctx.out(`  ✓ ${FIRM_ASSET} twice: 200, cf-cache-status ${asset.seen.join(', ')} — not served from Cloudflare's cache, and byte-for-byte the app's own`);
  return { redirected };
}

/**
 * The cross-host cache proof one routed host cannot make: a cache keyed on
 * the ORIGIN's URL (a Worker's fetch could be) would hand a public host's
 * dead end for CROSS_HOST_PATH to an app host asking for the same path. So:
 * ask it on the public host (its dead end, or its redirect), then on an app
 * host that Cloudflare's lists show wholly routed to the Worker, and require
 * the app host's answer — which came through Cloudflare — to be the 200 the
 * app's own host gives directly, byte for byte. No request here carries a key.
 * → true when the proof was made and passed; false when it failed (reported
 * through `fail`) or could not be made (a `!` line says why).
 */
async function crossHostCacheProof(ctx, { host, via, pin, app, appHosts, pass, fail }) {
  const own = new URL(app).host;
  const why = [];
  let target = null;
  for (const h of appHosts || []) {
    if (h === own) { why.push(`${h} is the app's own host: its answer IS the direct one`); continue; }
    const trig = await cloudflareTriggers(ctx, h);
    if (!trig.routes || !trig.domains) { why.push(`${h}: its routes or Custom Domains were not read`); continue; }
    const ws = wholeHostState(trig.routes, trig.domains, h);
    if ((ws.whole.length || ws.domain) && !ws.wins.length && !ws.otherDomains.length) { target = h; break; }
    why.push(`${h}: not wholly routed to the Worker`);
  }
  let appVia = target ? `https://${target}` : null;
  if (target && ctx.stub) {
    let u = null;
    try { u = new URL(ctx.env.FRONT_DOOR_STUB_APP_HOST_URL || ''); } catch (_) { /* below */ }
    if (!u || !isLoopbackUrl(u)) { why.push('a rehearsal names the routed app host by FRONT_DOOR_STUB_APP_HOST_URL (loopback), and it is not set'); target = null; } else appVia = u.origin;
  }
  if (!target) {
    ctx.out(`  ! NOT proven: that the public host's answer for ${CROSS_HOST_PATH} never reaches an app host asking for the same path — no app host is routed to the Worker to ask (${why.join('; ') || 'no active app row'}). Run prove again when one is.`);
    return false;
  }
  try {
    const p = await ctx.req(via + CROSS_HOST_PATH, pin);
    const a = await ctx.req(appVia + CROSS_HOST_PATH);
    const d = await ctx.req(app + CROSS_HOST_PATH);
    const h = (r) => crypto.createHash('sha256').update(r.body).digest('hex');
    if (p.status === 200) { fail('cross-host cache', `${CROSS_HOST_PATH} answered 200 on the public host ${host} — it is a dead end there`); return false; }
    if (!a.headers['cf-ray']) { fail('cross-host cache', `${target}${CROSS_HOST_PATH} did not come through Cloudflare (no cf-ray) — nothing was shown about its cache`); return false; }
    if (a.status !== 200 || d.status !== 200 || h(a) !== h(d)) { fail('cross-host cache', `after ${host}${CROSS_HOST_PATH} answered ${p.status}, the app host ${target} answered ${a.status} for the same path and the app's own host ${d.status}${a.status === d.status ? ' with other bytes' : ''} — the public host's answer reached the app host: something between Cloudflare and the origin caches by the origin's URL`); return false; }
    pass(`cross-host: ${host}${CROSS_HOST_PATH} answered ${p.status} (its own answer), and the app host ${target} asked next got the 200 the app's own host gives, byte for byte — the public host's answer did not reach it`);
    return true;
  } catch (e) { fail('cross-host cache', e.message); return false; }
}

/** `path` through the host twice: is Cloudflare's cache out of the way? → { seen: [status…], ok, first } */
async function cacheTwice(ctx, via, path, opts) {
  const seen = [];
  const statuses = [];
  const all = [];
  let first = null;
  for (let i = 0; i < 2; i++) {
    const r = await ctx.req(via + path, opts);
    seen.push(String(r.headers['cf-cache-status'] || 'absent').toUpperCase());
    statuses.push(r.status);
    if (i === 0) first = r;
    all.push(r);
  }
  return { seen, statuses, first, all, ok: seen.every((s) => ['ABSENT', 'BYPASS', 'DYNAMIC'].includes(s)) };
}

/**
 * `prove --host` for a PORTAL host attached as a custom hostname (`hostname
 * add --adopt` on a portal row). Its zone is not in our account, exactly as
 * a client hostname's: KEYLESS BY CONSTRUCTION like stageProveClient — no
 * session key is read, no keyed sender is built, every request to the host
 * is ctx.req with no key header (pinned by tests/frontDoorScript.test.js;
 * keyedSender refuses the kind besides).
 * What it proves without a key:
 *   - the platform zone is in order and Cloudflare reports the custom
 *     hostname active with an active certificate, under the id the row holds;
 *   - per address family that answered: the diagnostic path is OUR app's key
 *     gate through Cloudflare (keylessFamilies), and the app serves the host
 *     as a PORTAL host — GET / is the 302 to /portal/ passed on unfollowed,
 *     the login page 200 html, each of PORTAL_404 a 404 (assertPortalGateHolds);
 *     the portal's script twice, not from Cloudflare's cache and byte for
 *     byte the app's own; the branding answer 200 twice, not from the cache,
 *     with the Cache-Control of the row's owner (the brand seam).
 * What it CANNOT prove, and says so in its last line: the mode and the host
 * and kind the app derived, the tenant it entered (--tenant is refused up
 * front: it would be a proof this run cannot make), the stripped secret
 * header and the Worker's headers, the client address, uploads, the path
 * forms — each is in the keyed answer only.
 */
async function stageProvePortalClient(ctx, host, via, { brand = null, app } = {}) {
  const { out, args } = ctx;
  const whose = brand == null ? "the firm's" : `brand ${brand}'s`;
  out(`  · ${host} is a PORTAL host attached as a custom hostname (Cloudflare for SaaS; ${whose} client portal): its zone is not in our account, and the tenant's own DNS, proxy or Cloudflare zone can stand in front of us. NO request of this run carries the session key`);
  // a key that happens to be in the environment is not used — and is masked, like every value this script knows
  ctx.masker.add(String(ctx.env.YC_SESSION_KEY || '').trim(), { label: 'session key' });
  const asked = `Nothing was asked of ${host}.`;
  if (args.tenant != null) throw new Stop(`--tenant asks for a proof this run cannot make: the tenant the origin entered a request as is in the keyed answer only, and no request carrying the session key goes to ${host} — its zone is not in our account. Run ${CMD} prove --host ${host} without --tenant; the tenant is proven with the key on a host whose zone is ours. ${asked}`);
  ctx.apiToken();
  const conn = await ctx.db();
  const row = await L.readClientHost(conn, host);
  const rowId = row && row[L.CF_ID_COLUMN] != null ? String(row[L.CF_ID_COLUMN]) : null;
  const pf = await assertPlatform(ctx, asked);
  const found = await findCustomHostname(ctx, pf.zone.id, host);
  if (found.error) throw new Stop(`Cloudflare did not say what it holds for ${host} (${found.error}). ${asked}`);
  const st = found.rec ? L.customHostnameState(found.rec) : null;
  if (!st || st.id !== rowId || st.gone) throw new Stop(`${!st ? `Cloudflare has no custom hostname ${host}` : st.gone ? `Cloudflare reports the custom hostname ${host} "${st.status}"` : `Cloudflare has another custom hostname under the name ${host} than the one the row holds`}, and the row is active — ${wayOut(host, row)}. ${asked}`);
  // attached, the tenant's record not added yet: nothing arrives anywhere, so there is nothing to prove — and no fault
  if (!st.ready && !L.CUSTOM_HOSTNAME_SERVING.includes(st.status)) throw new Stop(`nothing to prove yet, and nothing wrong: ${host} is a PORTAL host ATTACHED at Cloudflare, and the tenant's DNS is not pointed at the platform (status "${st.status}"; ${certSaid(st)}) — nothing serves the name until the tenant adds its record. After the tenant's DNS change: ${CMD} hostname status --host ${host}, then this stage. ${asked}`);
  if (!st.ready) throw new Stop(`the custom hostname ${host} is not ready at Cloudflare — status "${st.status}", ssl.status "${st.ssl}"; both must read active (${CMD} hostname status --host ${host}). ${asked}`);
  out(`  ✓ Cloudflare reports the custom hostname active with an active certificate (id ${st.id}, the one the row holds)`);

  const families = await keylessFamilies(ctx, host, via, 'Nothing else was asked of it, and no request of this run carries the session key.');
  const over = families.map((f) => 'IPv' + f).join(' and ');
  out(`  ✓ without a key ${DIAG} answers 401 (the app's key gate, through Cloudflare) over ${over}: the name reaches the Worker, the Worker's secret is the app's, and the app knows the host`);
  const fails = [];
  const fail = (name, why) => { fails.push(name); out(`  ✗ ${name}: ${why}`); };
  const pass = (text) => out(`  ✓ ${text}`);
  const sha = (r) => crypto.createHash('sha256').update(r.body).digest('hex');
  const squeeze = (v) => String(v == null ? '' : v).toLowerCase().replace(/\s+/g, '');
  const want = brand == null ? 'public, max-age=300' : 'no-store';
  const whosePortal = brand == null ? "the firm's portal" : `the portal of brand ${brand}`;
  // every proof over EACH family that answered: each is its own road to the host
  for (const fam of families) {
    const pin = { family: fam };
    const on = `IPv${fam}`;
    out(`  · over ${on}:`);
    // the portal's allowlist: a Stop naming every path that was wrong — the app does not serve the host as a portal host
    await assertPortalGateHolds(ctx, host, via, fam);
    try {
      // a .js file is what Cloudflare caches unasked: this pair shows the platform zone's Cache Rule covers the name
      const c = await cacheTwice(ctx, via, PORTAL_ASSET, pin);
      if (c.ok) pass(`${on}: ${PORTAL_ASSET} twice: cf-cache-status ${c.seen.join(', ')} — not served from Cloudflare's cache`);
      else fail('cache', `${on}: ${PORTAL_ASSET} twice: cf-cache-status ${c.seen.join(', ')} — a cache is in the path: the platform zone's Cache Rule (${CLIENT_RUNBOOK}), or one of the tenant's own in front of us`);
      const d = await ctx.req(app + PORTAL_ASSET);
      if (c.statuses.every((x) => x === 200) && d.status === 200 && c.all.every((r) => sha(r) === sha(d))) pass(`${on}: ${PORTAL_ASSET} through the host is byte-for-byte what the app's own host answers, both times`);
      else fail('asset', `${on}: ${PORTAL_ASSET} is not what the app's own host answers (through the host ${c.statuses.join(', ')} | the app's own ${d.status}${c.statuses.every((x) => x === 200) && d.status === 200 ? ', other bytes' : ''})`);
    } catch (e) { fail('asset', `${on}: ${e.message}`); }
    try {
      // the app's own Cache-Control on this answer says whose portal it took the request for (routes/portal.branding.js)
      const c = await cacheTwice(ctx, via, PORTAL_BRANDING, pin);
      const ccs = c.all.map((r) => String(r.headers['cache-control'] == null ? '' : r.headers['cache-control']));
      if (!c.statuses.every((x) => x === 200)) fail('branding', `${on}: ${PORTAL_BRANDING} answered ${c.statuses.join(', ')}, not 200 twice`);
      else if (c.ok) pass(`${on}: ${PORTAL_BRANDING} twice: 200, cf-cache-status ${c.seen.join(', ')} — Cloudflare neither served nor stored it`);
      else fail('cache', `${on}: ${PORTAL_BRANDING} twice: cf-cache-status ${c.seen.join(', ')} — a cache is in the path: the platform zone's Cache Rule (${CLIENT_RUNBOOK}), or one of the tenant's own in front of us`);
      if (ccs.every((cc) => squeeze(cc) === squeeze(want))) pass(`${on}: ${PORTAL_BRANDING} carries Cache-Control "${want}" both times: the app took the request for ${whosePortal}`);
      else fail('branding', `${on}: ${PORTAL_BRANDING} carries Cache-Control ${ccs.map((cc) => `"${cc.slice(0, 60)}"`).join(', ')}, not "${want}" twice — the app did not take the request for ${whosePortal} (the row's brand, or the host list an instance holds)`);
    } catch (e) { fail('branding', `${on}: ${e.message}`); }
  }

  const unproven = 'the mode the origin reports; the host and the kind the app derived; the tenant it entered the request as; the secret header gone before any route; the client address it saw; a 20 MB upload; the path forms';
  out(`  · NOT proven here — each needs the session key, which never goes to a name whose zone is not ours: ${unproven}.`);
  out(`  · The Worker, its secret and the app are the same for every hostname: those proofs are made WITH the key on a host whose zone is in our account — ${CMD} prove --host <an app host>. What differs here is the tenant's DNS, the certificate and whatever the tenant put in front, and that is what was asked above.`);
  out(`  · NOT tested here: the portal in a browser (the logo, a login code) — ${PORTAL_RUNBOOK}, "What prove cannot see".`);
  if (fails.length) return noGo(`${fails.length} proof(s) failed through the portal host ${host}: ${[...new Set(fails)].join(', ')}. No request carried the session key.`);
  return go(`every keyless proof passed through the portal host ${host} (a custom hostname), over ${over}; no request carried the session key. NOT proven, each needing the key: the host and kind the app derived, the tenant it entered, the client address it saw, uploads, the path forms.`, `Fred: open https://${host}${PORTAL_PAGE} by hand — the ${brand == null ? "firm's" : "brand's"} logo, then request a code (${PORTAL_RUNBOOK})`);
}

/**
 * `prove --host` for a CLIENT's own hostname. The hostname's zone is not in
 * our account: its DNS is the client's, and the client's own proxy or
 * Cloudflare zone can stand in front of us and read whatever is sent to the
 * name. So this variant is KEYLESS BY CONSTRUCTION: it reads no session key,
 * builds no keyed sender, and every request it makes to the host is ctx.req
 * with no key header (the source is pinned by tests/frontDoorScript.test.js,
 * and keyedSender refuses the kind besides).
 * What it proves without a key:
 *   - the platform zone is in order and Cloudflare reports the custom
 *     hostname active with an active certificate, under the id the row holds;
 *   - per address family, the diagnostic path asked without a key answers as
 *     OUR app's key gate through Cloudflare (notOurKeyGate): the name reaches
 *     the Worker, the Worker's secret is the app's, and the app knows the
 *     host — on a landing host that path is on the allowlist only for a
 *     request the front door sent [src routes/pageLanding.js landingAllowed];
 *   - the app serves it as a LANDING host: each of CLIENT_DEAD_ENDS is a dead
 *     end (302 to a site, or 404, `no-store`) where the staff app answers
 *     200, and CLIENT_OPEN answers 200 twice, not from Cloudflare's cache.
 * What it CANNOT prove, and says so: the host the app derived and the client
 * address it saw (both are in the keyed answer only), uploads, and that
 * Cloudflare's cache stays out of the way of a file it caches by extension.
 * The Worker, its secret and the app are the same for every hostname, so
 * those proofs are made — with the key — on a host whose zone IS ours.
 */
async function stageProveClient(ctx, host, via, { redirect = false, primary = null } = {}) {
  const { out } = ctx;
  out(`  · ${host} is a CLIENT hostname (Cloudflare for SaaS): its zone is not in our account, and the client's own DNS, proxy or Cloudflare zone can stand in front of us. NO request of this run carries the session key`);
  // a key that happens to be in the environment is not used — and is masked, like every value this script knows
  ctx.masker.add(String(ctx.env.YC_SESSION_KEY || '').trim(), { label: 'session key' });
  ctx.apiToken();
  const conn = await ctx.db();
  const row = await L.readClientHost(conn, host);
  const rowId = row && row[L.CF_ID_COLUMN] != null ? String(row[L.CF_ID_COLUMN]) : null;
  const asked = `Nothing was asked of ${host}.`;
  const pf = await assertPlatform(ctx, asked);
  const found = await findCustomHostname(ctx, pf.zone.id, host);
  if (found.error) throw new Stop(`Cloudflare did not say what it holds for ${host} (${found.error}). ${asked}`);
  const st = found.rec ? L.customHostnameState(found.rec) : null;
  if (!st || st.id !== rowId || st.gone) throw new Stop(`${!st ? `Cloudflare has no custom hostname ${host}` : st.gone ? `Cloudflare reports the custom hostname ${host} "${st.status}"` : `Cloudflare has another custom hostname under the name ${host} than the one the row holds`}, and the row is active — ${wayOut(host, row)}. ${asked}`);
  if (!st.ready && !L.CUSTOM_HOSTNAME_SERVING.includes(st.status)) {
    // an adopted host before its DNS change: nothing arrives through the Worker, so there is nothing to prove — and no fault
    if (L.isAdopted(row)) throw new Stop(`nothing to prove yet, and nothing wrong: ${host} is an ADOPTED host, ATTACHED at Cloudflare, and the tenant's DNS is not pointed at the platform (status "${st.status}"; ${certSaid(st)}) — the app serves the name on its own road, which this stage does not ask. After the tenant's DNS change: ${CMD} hostname status --host ${host}, then this stage. ${asked}`);
  }
  if (!st.ready) throw new Stop(`the custom hostname ${host} is not ready at Cloudflare — status "${st.status}", ssl.status "${st.ssl}"; both must read active (${CMD} hostname status --host ${host}). ${asked}`);
  out(`  ✓ Cloudflare reports the custom hostname active with an active certificate (id ${st.id}, the one the row holds)`);

  if (redirect) out(`  · the row of ${host} REDIRECTS to its primary ${primary}: a GET is answered with that redirect before anything else, so the keyless question is a POST`);
  const families = await keylessFamilies(ctx, host, via, 'Nothing else was asked of it, and no request of this run carries the session key.', null, redirect);
  const over = families.map((f) => 'IPv' + f).join(' and ');
  out(`  ✓ without a key ${DIAG} answers 401${redirect ? ' to a POST' : ''} (the app's key gate, through Cloudflare) over ${over}: the name reaches the Worker, the Worker's secret is the app's, and the app knows the host`);
  const pin = { family: families[0] };
  const fails = [];
  const fail = (name, why) => { fails.push(name); out(`  ✗ ${name}: ${why}`); };
  const pass = (text) => out(`  ✓ ${text}`);
  const squeeze = (v) => String(v == null ? '' : v).toLowerCase().replace(/\s+/g, '');

  if (redirect) {
    // every GET on such a host is the 302 to the same path on its primary, the allowlisted paths included
    const paths = [...CLIENT_DEAD_ENDS, CLIENT_OPEN];
    const sent = [];
    for (const p of paths) {
      let r;
      try { r = await ctx.req(via + '/', { rawPath: p, ...pin }); } catch (e) { fail(`redirect ${p}`, `no answer (${String(e.code || e.message).slice(0, 60)})`); continue; }
      const want = `https://${primary}${p}`;
      if (r.status === 302 && r.headers.location === want && squeeze(r.headers['cache-control']) === 'no-store') { sent.push(p); continue; }
      fail(`redirect ${p}`, `answered ${r.status}${r.headers.location ? ` to ${String(r.headers.location).slice(0, 80)}` : ''} with Cache-Control "${String(r.headers['cache-control'] == null ? '' : r.headers['cache-control']).slice(0, 60)}", not a 302 to ${want} with no-store${r.status === 200 ? ' — a 200: the app does not take the host for a public host that redirects to its primary' : ''}`);
    }
    if (sent.length) pass(`every GET asked is a 302 to the same path on the primary ${primary}, no-store, passed on unfollowed: ${sent.join('  ')}`);
    out(`  · NOT asked here: what the landing allowlist serves and its dead ends — on this host a GET never reaches them. ${CMD} prove --host ${primary} proves them`);
    out('  · NOT proven here — each needs the session key, which never goes to a client hostname: the host the app derived for the request and the kind it gave it; the client address the app saw; a 20 MB upload; the path forms.');
    if (fails.length) return noGo(`${fails.length} proof(s) failed through the client hostname ${host}: ${[...new Set(fails)].join(', ')}. No request carried the session key.`);
    return go(`every keyless proof passed through the client hostname ${host}, a host that redirects to its primary ${primary}; no request carried the session key.`, `${CMD} prove --host ${primary}`);
  }

  // the app serves it as a landing host: dead ends where the staff app (or a portal) would answer otherwise
  const dead = [];
  for (const p of CLIENT_DEAD_ENDS) {
    let r;
    try { r = await ctx.req(via + '/', { rawPath: p, ...pin }); } catch (e) { fail(`dead end ${p}`, `no answer (${String(e.code || e.message).slice(0, 60)})`); continue; }
    const loc = String(r.headers.location || '');
    const is = r.status === 404 || (r.status === 302 && /^https?:\/\//i.test(loc));
    if (is && squeeze(r.headers['cache-control']) === 'no-store') { dead.push(`${p} → ${r.status}`); continue; }
    const hint = r.status !== 200 ? '' : p === '/portal/login.html' ? ' — the client portal\'s login page: the app takes the host for a portal host or an app host' : ' — a file of the staff app: the app does not take the host for a landing host';
    fail(`dead end ${p}`, `answered ${r.status}${loc ? ` to ${loc.slice(0, 80)}` : ''} with Cache-Control "${String(r.headers['cache-control'] == null ? '' : r.headers['cache-control']).slice(0, 60)}", not a landing host's dead end (a 302 to a site or a 404, no-store)${hint}`);
  }
  if (dead.length) pass(`dead ends, as on a landing host: ${dead.join('; ')} (each no-store)`);

  try {
    const c = await cacheTwice(ctx, via, CLIENT_OPEN, pin);
    if (c.statuses.every((x) => x === 200)) pass(`${CLIENT_OPEN} answered 200 both times: the landing allowlist serves it on this host`);
    else fail('manage-config', `${CLIENT_OPEN} answered ${c.statuses.join(', ')}, not 200 twice`);
    if (c.ok) pass(`${CLIENT_OPEN} twice: cf-cache-status ${c.seen.join(', ')} — not served from Cloudflare's cache`);
    else fail('cache', `${CLIENT_OPEN} twice: cf-cache-status ${c.seen.join(', ')} — a cache is in the path: the platform zone's Cache Rule (${CLIENT_RUNBOOK}), or one of the client's own in front of us`);
  } catch (e) { fail('manage-config', e.message); }

  out('  · NOT proven here — each needs the session key, which never goes to a client hostname: the host the app derived for the request and the kind it gave it; the client address the app saw; a 20 MB upload, with a length and streamed; the path forms.');
  out('  · NOT proven here either: that Cloudflare\'s cache stays out of the way of a file it caches by extension (only a JSON answer was asked twice), and a redirect passed on unfollowed.');
  out(`  · The Worker, its secret and the app are the same for every hostname: those proofs are made WITH the key on a host whose zone is in our account — ${CMD} prove --host <an app host>. What differs per client hostname is DNS, the certificate and whatever the client put in front, and that is what was asked above.`);
  if (fails.length) return noGo(`${fails.length} proof(s) failed through the client hostname ${host}: ${[...new Set(fails)].join(', ')}. No request carried the session key.`);
  return go(`every keyless proof passed through the client hostname ${host}; no request carried the session key.`, `Fred: open a booking link and a manage link on ${host} by hand (${CLIENT_RUNBOOK})`);
}

async function stageProve(ctx) {
  const { out, args } = ctx;
  if (args.direct) return stageProveDirect(ctx);
  const host = args.host;
  // the kind of the host comes first: a client hostname's variant needs no session key and never reads one
  const { app, via, kind, brand, own, firm: firmRow, redirect, primary, appHosts, portalClient } = await proveTarget(ctx, host);
  if (kind === 'client' && portalClient === true) return stageProvePortalClient(ctx, host, via, { brand, app });
  if (kind === 'client') return stageProveClient(ctx, host, via, { redirect: redirect === true, primary });
  const key = sessionKey(ctx);
  // a FIRM's public host: the whole hostname is the app's (a landing host on every path) — its own proofs
  const firm = kind === 'public' && firmRow === true;
  if (firm) out(`  · ${host} is a PUBLIC host of the firm (no brand): the app answers every path of it as a landing host — the whole hostname is shown to go to the Worker, then the landing boundary is asked without a key, and the session key goes to ${DIAG} only${redirect ? `. Its row REDIRECTS to the primary ${primary}: a GET is answered with that redirect, so the keyless question and every request with the key are a POST` : ''}`);
  // how the diagnostic path is asked through the host: a row that redirects answers a GET with the redirect
  const viaAsk = firm && redirect ? postAsk() : {};
  // a public host: only the routed paths reach the Worker; every other path is the brand's own site
  const pub = kind === 'public' && !firm;
  if (pub) out(`  · ${host} is a PUBLIC host: only its routed paths reach the Worker and the app — the proofs ask ${DIAG}, /api/manage-config, ${PUBLIC_UNSUB_DEAD} (a token that does not exist) and ${PUBLIC_ASSET}, nothing else`);
  // a portal host: the whole hostname is ours and serves the client portal only — the proofs ask paths that exist there
  const portal = kind === 'portal';
  if (portal) out(`  · ${host} is a PORTAL host (${brand == null ? "the firm's" : `brand ${brand}`}): the app serves the client portal there and nothing else — the proofs ask ${DIAG}, ${PORTAL_PAGE}, ${PORTAL_ASSET}, ${PORTAL_BRANDING} and paths that must be 404`);
  // every target but the app's own host (app_url: the key goes there by design, on the direct path of every run) is
  // judged from Cloudflare's lists and asked WITHOUT the key first — a hosts row does not show where the name's DNS
  // points, nor that every path of the name reaches the Worker
  const gate = pub ? await assertKeyMayGoToPublicHost(ctx, host, via) : portal ? await assertKeyMayGoToWholeHost(ctx, host, via, PORTAL_RUNBOOK)
    : firm ? await assertKeyMayGoToWholeHost(ctx, host, via, FIRM_RUNBOOK, null, { post: !!redirect, routeOnly: true })
      : own ? null : await assertKeyMayGoToWholeHost(ctx, host, via, 'runbook step 7', APP_KEYLESS_HINT);
  if (portal) await assertPortalGateHolds(ctx, host, via, gate.families[0]);
  if (firm) await assertLandingBoundary(ctx, host, via, gate.families[0], { redirect, primary, app });
  const keyRoutes = gate && gate.patterns;
  // every request of this stage that carries the key goes through this one sender; to the target host each one
  // names a family that passed the gate — `pin` is the first of them, for the requests that are not about a family
  const send = keyedSender(ctx, key, gate ? { origin: new URL(via).origin, families: gate.families, what: kind } : false);
  const pin = gate ? { family: gate.families[0] } : {};
  const UP = ctx.uploadBytes;
  const fails = [];
  // a name that does not resolve, or no network to send on: this machine's, not an answer from the host
  let localNet = 0;
  const fail = (name, why) => { fails.push(name); if (/\b(ENOTFOUND|EAI_AGAIN|ENETDOWN|ENETUNREACH)\b/.test(String(why))) localNet += 1; out(`  ✗ ${name}: ${why}`); };
  const pass = (text) => out(`  ✓ ${text}`);

  // 1. the headline facts
  let w;
  try { w = await diag(send, via, { ...pin, ...viaAsk }); } catch (e) { return noGo(`${host} did not answer (${e.message}).`); }
  if (!w.j) {
    const hint = w.status === 522 ? 'no Worker route yet' : w.status === 503 ? 'the Worker is routed but lacks a secret' : w.status === 404 ? 'the diagnostic route is not live' : w.status === 401 || w.status === 403 ? keyHint(w.status) : 'unexpected';
    if (pub && ![401, 403, 503].includes(w.status)) return noGo(`${host}${DIAG} answered ${w.status} without the expected body — on a public host that is the brand's own site answering unless the route ${host}${DIAG}* names the Worker (${PUBLIC_RUNBOOK}); or the app does not know the host as public yet (the row is under a minute old).`);
    if (portal && w.status === 404) return noGo(`${host}${DIAG} answered 404 with the key — on a portal host the route answers only a request the app takes as the front door's: the secrets differ or the mode is off, or the app no longer knows the host as a portal host.`);
    return noGo(`${host}${DIAG} answered ${w.status} (${hint}).`);
  }
  const j = w.j;
  out(`  · through ${host}: commit ${String(j.commit || '').slice(0, 7)}, mode ${j.mode}`);
  if (j.mode === 'accept' || j.mode === 'enforce') pass(`the mode is ${j.mode}`); else fail('mode', `the origin runs mode "${j.mode}" — it believes nothing the Worker sends (runbook step 4)`);
  if (j.from_front_door === true) pass('the origin recognises the Worker (the secrets match)'); else fail('from_front_door', 'the origin does not recognise the Worker — the two secrets differ, or the mode is off');
  if (j.host === host) pass(`the origin's host is ${host}`); else fail('host', `the origin's host is "${String(j.host).slice(0, 80)}"`);
  // whose request the origin took it for (lib/frontDoor.js tenantEntry). The key that asks lives in ONE tenant's
  // database, so an answer at all is that tenant's; --tenant makes the name a proof instead of a line to read
  const entered = j.tenant && typeof j.tenant === 'object' && Number.isSafeInteger(j.tenant.id) && typeof j.tenant.slug === 'string' ? j.tenant : null;
  const enteredSaid = entered ? `tenant ${entered.id} (${entered.slug.slice(0, 63)})` : 'no tenant (the answer names none)';
  if (args.tenant != null) { if (entered && entered.slug === args.tenant) pass(`the origin entered the request as ${enteredSaid}`); else fail('tenant', `the origin entered the request as ${enteredSaid}, not as "${args.tenant}" — the name belongs to another tenant in the registry, or the registry is not what serves it yet`); }
  else out(`  · the origin entered the request as ${enteredSaid} — give --tenant <slug> to make that a proof`);
  if (pub || firm) { if (j.host_kind === 'public') pass(`the host is a public host${firm ? ', and its row carries no brand: the firm\'s own' : ''}`); else fail('host_kind', `the origin calls the host "${j.host_kind}", not "public" (the hosts row is not yet read — wait a minute)`); }
  else if (portal) { if (j.host_kind === 'portal') pass('the host is a portal host'); else fail('host_kind', `the origin calls the host "${j.host_kind}", not "portal" (the hosts row is not yet read — wait a minute)`); }
  else if (j.host_kind === 'app') pass('the host is an app host'); else fail('host_kind', `the origin calls the host "${j.host_kind}" (the hosts row is missing or not yet read — wait a minute)`);
  if (j.seen.secret_header_present === false) pass('the secret header is gone before any route sees it'); else fail('secret_header_present', 'the secret header reached the route');
  if (j.seen.cf_worker) pass(`cf-worker is "${j.seen.cf_worker}"`); else fail('cf_worker', 'the request carried no cf-worker header — it did not come from a Worker');
  if (j.seen.x_original_host === host) pass('x-original-host is the host'); else fail('x_original_host', `x-original-host is "${String(j.seen.x_original_host).slice(0, 80)}"`);
  if (j.seen.host_header && j.seen.host_header !== host) pass('the Host the origin received is its own, not the visitor\'s'); else fail('host_header', 'the origin received the visitor\'s Host');
  socketLines(ctx, 'through the Worker', j);

  // 2. the client address, per family, against the direct path
  const ranges = await cloudflareRanges(ctx);
  if (!ranges && !ctx.stub) out('  ! Cloudflare\'s address ranges could not be fetched — "not a Cloudflare address" is unchecked');
  let families = 0;
  for (const fam of [4, 6]) {
    let dw; let dd;
    if (gate && !gate.families.includes(fam)) continue;          // untested: the gate said so above, and the sender would refuse it
    try { dw = await diag(send, via, { family: fam, ...viaAsk }); } catch (e) { out(`  · IPv${fam}: ${host} not reachable over it from this machine (${e.code || e.message}) — untested`); continue; }
    try { dd = await diag(send, app, { family: fam }); } catch (e) { dd = null; }
    if (!dw.j) { fail(`client_ip IPv${fam}`, `through the Worker the route answered ${dw.status}`); continue; }
    families += 1;
    const ip = dw.j.client_ip;
    const c = L.classifyIp(ip);
    const isCf = ranges ? ranges.some((r) => L.inCidr(ip, r)) : false;
    if (c.kind !== 'public') { fail(`client_ip IPv${fam}`, `the origin's client address is ${L.describeIp(ip)}`); continue; }
    if (isCf) { fail(`client_ip IPv${fam}`, 'the origin\'s client address is one of Cloudflare\'s — the visitor\'s was not passed on'); continue; }
    if (dw.j.seen.x_yc_client_ip !== ip) { fail(`client_ip IPv${fam}`, 'the client address is not the one in x-yc-client-ip'); continue; }
    if (dd && dd.j && L.classifyIp(dd.j.client_ip).family === c.family) {
      if (dd.j.client_ip === ip) pass(`IPv${fam}: the client address through the Worker is this machine's public address, the same one the direct path reports`);
      else fail(`client_ip IPv${fam}`, 'the direct path and the Worker path report DIFFERENT addresses of the same family for this machine');
    } else {
      pass(`IPv${fam}: the client address through the Worker is public, not Cloudflare's, and equals x-yc-client-ip (${dd && dd.j ? `the direct path reported ${L.describeIp(dd.j.client_ip)} — another family, so equality is untestable` : 'the direct path gave nothing to compare over this family'})`);
    }
  }
  if (!families) fail('client_ip', 'no address family reached the host');

  // 3. uploads: 20 MB, once with a length and once streamed
  const bytes = crypto.randomBytes(UP);
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  const { Readable } = require('stream');
  const chunked = () => ({ stream: Readable.from((function* slices() { for (let i = 0; i < bytes.length; i += 65536) yield bytes.subarray(i, i + 65536); })()) });
  for (const [name, body] of [['with content-length', bytes], ['streamed (chunked)', chunked()]]) {
    try {
      const u = await diag(send, via, { ...pin, method: 'POST', body, headers: { 'content-type': PROOF_TYPE }, timeoutMs: T.upload });
      const b = u.j && u.j.body;
      if (!b) { fail(`upload ${name}`, `answered ${u.status} with no body report`); continue; }
      if (b.note) { fail(`upload ${name}`, `the body did not stream to the route: the origin says "${String(b.note).slice(0, 60)}"`); continue; }
      if (b.bytes === UP && b.sha256 === sha) pass(`upload ${name}: ${UP} bytes arrived whole (sha256 equal); the origin saw content-length=${u.j.seen.content_length == null ? 'none' : u.j.seen.content_length}, transfer-encoding=${u.j.seen.transfer_encoding || 'none'}`);
      else fail(`upload ${name}`, `the origin received ${b.bytes} bytes, sha256 ${b.sha256 === sha ? 'equal' : 'DIFFERENT'}`);
    } catch (e) { fail(`upload ${name}`, e.message); }
  }

  // 3b. a REFUSED upload (no key): the route answers 401 at once and closes the
  //     socket about a second later. What the client receives is a report, not a proof.
  for (const [name, base] of [['through the Worker', via], ['direct', app]]) {
    try {
      const r = await ctx.req(base + DIAG, { method: 'POST', body: bytes, headers: { 'content-type': PROOF_TYPE }, timeoutMs: T.upload });
      out(`  · a refused ${UP}-byte POST (no key) ${name}: the client received ${r.status}`);
    } catch (e) {
      out(`  · a refused ${UP}-byte POST (no key) ${name}: the client received no status — ${e.code || e.message}`);
    }
  }

  // 4. what path reaches the origin (a report, except the first row)
  out('  · paths — sent → what the origin saw (through the Worker | direct):');
  const forms = [`${DIAG}?x=%2F`, `/${DIAG}`, `/api/readonly/a/../front-door`, `${DIAG}/%2e%2e/front-door`, `/api/readonly/%66ront-door`, `${DIAG}?a=1&a=2&b=%20x`];
  for (const [i, p] of forms.entries()) {
    const cell = async (base) => {
      try {
        const r = await send(base, { rawPath: p, ...(base === via ? { ...pin, ...viaAsk } : {}) });
        const b = json(r);
        return b && b.seen ? `${r.status} ${b.seen.path}` : `${r.status} (not the route)`;
      } catch (e) { if (e instanceof Stop) throw e; return `error ${e.code || e.message}`; }
    };
    // on a public host the key goes only to the diagnostic path as written (the sender refuses anything else),
    // and only when one of OUR routes covers the form: any other form may be the brand's own site's
    if (pub && !PUBLIC_KEY_PATH.test(p)) {
      out(`      ${p}  →  not sent: on a public host the session key goes only to ${DIAG} as written; this form could be answered by the brand's own site`);
      continue;
    }
    if (firm && !PUBLIC_KEY_PATH.test(p)) {
      out(`      ${p}  →  not sent: on a public host the session key goes only to ${DIAG} as written; the app answers every other path there as a landing host`);
      continue;
    }
    if (portal && !PUBLIC_KEY_PATH.test(p)) {
      out(`      ${p}  →  not sent: on a portal host the session key goes only to ${DIAG} as written; the app answers every other path there 404 or as the portal`);
      continue;
    }
    if (pub && !keyRoutes.some((pattern) => L.routeCoversUrl(pattern, host, p))) {
      out(`      ${p}  →  not sent: no route to the Worker covers it as written, and the brand's own site would receive the session key`);
      if (i === 0) fail('path %2F', `no route to the Worker covers ${p} — a route pattern is matched against the query string too: the diagnostic route must end in *`);
      continue;
    }
    const a = await cell(via);
    const b = await cell(app);
    out(`      ${p}  →  ${a}  |  ${b}${a === b ? '' : '   ← differs'}`);
    if (i === 0 && a !== `200 ${p}`) fail('path %2F', `the origin saw "${a}" for ${p}`);
  }

  // 5. a redirect passes unfollowed — on a public host /p is routed, and what it answers is the brand's own page list: not asked
  if (pub) out('  · NOT tested on a public host: that a redirect passes unfollowed (GET /p) — /p is routed here, and what the app answers for it depends on the brand\'s own pages; no page of the brand is asked.');
  else if (firm) out('  · NOT asked again: that a redirect passes unfollowed — the 302s of the landing boundary above arrived as 302s.');
  else if (portal) {
    // on a portal host /p is not the app host's page list: the app sends it to the public host (or answers 404 when
    // there is none) — its own answer for this host, so there is nothing on the direct path to compare it with
    out('  · NOT applicable on a portal host: GET /p against the direct answer — the app answers /p differently here. That a redirect passes unfollowed is shown above (GET / arrived as the 302 to /portal/) and here:');
    try {
      const rw = await ctx.req(via + '/p', pin);
      const loc = String(rw.headers.location || '');
      if (rw.status === 302 && /^https:\/\/[^/]+\/p$/.test(loc)) pass(`GET /p: 302 to the public host ${loc.slice(8, -2).slice(0, 80)}, passed on unfollowed`);
      else if (rw.status === 404) out('  · GET /p: 404 — there is no public host to send it to; untested');
      else fail('redirect', `GET /p answered ${rw.status} through the Worker — on a portal host it is a 302 to the public host or a 404: the Worker followed it, or the origin answered otherwise`);
    } catch (e) { fail('redirect', e.message); }
  }
  else try {
    const rw = await ctx.req(via + '/p');
    const rd = await ctx.req(app + '/p');
    if (rw.status >= 300 && rw.status < 400 && rw.headers.location) {
      if (rw.status === rd.status && rw.headers.location === rd.headers.location) pass(`GET /p: ${rw.status} with the same Location as the direct path — passed on unfollowed`);
      else pass(`GET /p: ${rw.status} passed on unfollowed (direct: ${rd.status}; the Location differs or the direct path does not redirect — both are the origin's own answer for their host)`);
    } else if (rd.status >= 300 && rd.status < 400) fail('redirect', `GET /p is ${rd.status} direct but ${rw.status} through the Worker — the Worker followed it or the origin answered otherwise`);
    else out(`  · GET /p redirects on neither path (${rw.status} | ${rd.status}) — no public host exists to redirect to; untested`);
  } catch (e) { fail('redirect', e.message); }

  // 6. the cache
  let crossHost = null;
  if (firm) {
    // the two files asked twice are above (the landing boundary); what one routed host could never show is here
    crossHost = await crossHostCacheProof(ctx, { host, via, pin, app, appHosts, pass, fail });
  } else if (pub) {
    // /scripts.js is the staff app's and not routed here; /api/manage-config is a routed GET the app answers without a key
    out('  · NOT tested on a public host: /scripts.js (twice, and against the direct answer) — that path is not routed here; the brand\'s own site would answer it.');
    try {
      const c = await cacheTwice(ctx, via, '/api/manage-config');
      if (c.ok) pass(`/api/manage-config twice: cf-cache-status ${c.seen.join(', ')} — not served from Cloudflare's cache`);
      else fail('cache', `/api/manage-config twice: cf-cache-status ${c.seen.join(', ')} — Cloudflare's cache is in the path (the Cache Rule for ${host}: ${PUBLIC_RUNBOOK})`);
      if (c.statuses.every((s) => s === 200)) pass('/api/manage-config answered 200 both times');
      else fail('manage-config', `/api/manage-config answered ${c.statuses.join(', ')}, not 200 twice — the route ${host}/api/manage-config is missing or names another Worker, or the app did not answer it for this host`);
    } catch (e) { fail('cache', e.message); }
    // the unsubscribe page: its own route, and a page per token — the brand's own site answers this path when the route is
    // missing, and Cloudflare stores that answer unless the Cache Rule names /u/
    try {
      const c = await cacheTwice(ctx, via, PUBLIC_UNSUB_DEAD);
      // each of the two answers by itself: the status, the two headers, and the page's own heading in the body
      const own = (r) => r.status === 200 && /noindex/i.test(String(r.headers['x-robots-tag'] || '')) && /no-store/i.test(String(r.headers['cache-control'] || '')) && String(r.body || '').includes(PUBLIC_UNSUB_MARK);
      const odd = c.all.find((r) => !own(r)) || c.first;
      const robots = String(odd.headers['x-robots-tag'] || '');
      const cc = String(odd.headers['cache-control'] || '');
      if (c.all.every(own)) pass(`${PUBLIC_UNSUB_DEAD} (no such token) twice: 200, X-Robots-Tag noindex, Cache-Control no-store, the page "${PUBLIC_UNSUB_MARK}" — the app's own page: the route ${host}/u/* reaches the app`);
      else fail('unsubscribe', `${PUBLIC_UNSUB_DEAD} (no such token) answered ${c.statuses.join(', ')}, X-Robots-Tag "${robots.slice(0, 40)}", Cache-Control "${cc.slice(0, 40)}", the page "${PUBLIC_UNSUB_MARK}" ${String(odd.body || '').includes(PUBLIC_UNSUB_MARK) ? 'there' : 'not there'} — not the app's page for an unknown token both times (200, noindex, no-store, that heading): the route ${host}/u/* is missing or names another Worker, and the brand's own site answered (${PUBLIC_RUNBOOK})`);
      if (c.ok) pass(`${PUBLIC_UNSUB_DEAD} twice: cf-cache-status ${c.seen.join(', ')} — not served from Cloudflare's cache`);
      else fail('unsubscribe cache', `${PUBLIC_UNSUB_DEAD} twice: cf-cache-status ${c.seen.join(', ')} — Cloudflare's cache is in the path of the unsubscribe page (the Cache Rule for ${host} does not name /u/: ${PUBLIC_RUNBOOK})`);
    } catch (e) { fail('unsubscribe', e.message); }
    // a routed static file: by its type, that a route reaches a stylesheet and not a page of the brand's site; by its
    // cache status, that no answer stored BEFORE the route (the brand's own) is served. NOT a proof of the Cache Rule's
    // static clauses — behind the route the Worker fetches with cache 'no-store' [src cloudflare/front-door/src/handler.js],
    // so the status reads the same with the clause and without — and a brand site with a /theme.css of its own that
    // answers 200 text/css passes with the route missing: `check` is what shows the route.
    try {
      const c = await cacheTwice(ctx, via, PUBLIC_ASSET);
      const css = (r) => r.status === 200 && /^text\/css\b/i.test(String(r.headers['content-type'] || '').trim());
      const odd = c.all.find((r) => !css(r)) || c.first;
      if (c.all.every(css)) pass(`${PUBLIC_ASSET} twice: 200, text/css — the route ${host}${PUBLIC_ASSET} reaches the app's file`);
      else fail('static file', `${PUBLIC_ASSET} answered ${c.statuses.join(', ')}, content-type "${String(odd.headers['content-type'] || '').slice(0, 40)}" — not 200 text/css both times: the route ${host}${PUBLIC_ASSET} is missing or names another Worker, and the brand's own site answered (${CMD} routes --host ${host})`);
      if (c.ok) pass(`${PUBLIC_ASSET} twice: cf-cache-status ${c.seen.join(', ')} — not served from Cloudflare's cache`);
      else fail('static file cache', `${PUBLIC_ASSET} twice: cf-cache-status ${c.seen.join(', ')} — an answer for a routed static file came from Cloudflare's cache: the route ${host}${PUBLIC_ASSET} is missing, or an answer of the brand's own site stored before the route is still served (${CMD} check --host ${host} shows the route; then read the saved Cache Rule against the expression ${CMD} routes --host ${host} prints — ${PUBLIC_RUNBOOK}, step (b))`);
    } catch (e) { fail('static file', e.message); }
  } else if (portal) {
    out('  · NOT applicable on a portal host: /scripts.js (twice, and against the direct answer) — the staff app\'s script is a 404 there (above). The same proof is made on the portal\'s own script.');
    try {
      // a .js file is what Cloudflare caches unasked: this pair is the proof that the Cache Rule for the hostname is in place
      const c = await cacheTwice(ctx, via, PORTAL_ASSET);
      if (c.ok) pass(`${PORTAL_ASSET} twice: cf-cache-status ${c.seen.join(', ')} — not served from Cloudflare's cache`);
      else fail('cache', `${PORTAL_ASSET} twice: cf-cache-status ${c.seen.join(', ')} — Cloudflare's cache is in the path (the Cache Rule for ${host}: ${PORTAL_RUNBOOK})`);
      const d = await ctx.req(app + PORTAL_ASSET);
      const h = (r) => crypto.createHash('sha256').update(r.body).digest('hex');
      if (c.first.status === 200 && d.status === 200 && h(c.first) === h(d)) pass(`${PORTAL_ASSET} through the Worker is byte-for-byte the direct answer`);
      else fail('cache', `${PORTAL_ASSET} differs from the direct answer (${c.first.status} | ${d.status})`);
    } catch (e) { fail('cache', e.message); }
    try {
      // The app's own Cache-Control here is `public, max-age=300` on the firm's portal and `no-store` on a brand's
      // (routes/portal.branding.js). So: cf-cache-status shows that CLOUDFLARE neither served nor stored it — not that
      // nothing may (a browser keeps the firm's answer five minutes by design) — and the header shows whose portal the
      // app took the request for, which is the brand seam (lib/portalBrand.js) seen through the front door.
      const c = await cacheTwice(ctx, via, PORTAL_BRANDING);
      const cc = String(c.first.headers['cache-control'] == null ? '' : c.first.headers['cache-control']);
      const want = brand == null ? 'public, max-age=300' : 'no-store';
      const squeeze = (v) => v.toLowerCase().replace(/\s+/g, '');
      if (!c.statuses.every((x) => x === 200)) fail('branding', `${PORTAL_BRANDING} answered ${c.statuses.join(', ')}, not 200 twice`);
      else if (c.ok) pass(`${PORTAL_BRANDING} twice: 200, cf-cache-status ${c.seen.join(', ')} — Cloudflare neither served nor stored it (the app's own header there is "${cc.slice(0, 60)}"${brand == null ? ': a browser may keep the firm\'s answer five minutes, by design' : ''})`);
      else fail('cache', `${PORTAL_BRANDING} twice: cf-cache-status ${c.seen.join(', ')} — Cloudflare's cache is in the path (the Cache Rule for ${host}: ${PORTAL_RUNBOOK})`);
      if (squeeze(cc) === squeeze(want)) pass(`${PORTAL_BRANDING} carries Cache-Control "${want}": the app took the request for ${brand == null ? "the firm's portal" : `the portal of brand ${brand}`}`);
      else fail('branding', `${PORTAL_BRANDING} carries Cache-Control "${cc.slice(0, 60)}", not "${want}" — the app did not take the request for ${brand == null ? "the firm's portal" : `the portal of brand ${brand}`} (the row's brand, or the host list an instance holds)`);
    } catch (e) { fail('branding', e.message); }
  } else try {
    const seen = [];
    let first = null;
    for (let i = 0; i < 2; i++) {
      const r = await ctx.req(via + '/scripts.js');
      seen.push(String(r.headers['cf-cache-status'] || 'absent').toUpperCase());
      if (i === 0) first = r;
    }
    const okSet = ['ABSENT', 'BYPASS', 'DYNAMIC'];
    if (seen.every((s) => okSet.includes(s))) pass(`/scripts.js twice: cf-cache-status ${seen.join(', ')} — not served from Cloudflare's cache`);
    else fail('cache', `/scripts.js twice: cf-cache-status ${seen.join(', ')} — Cloudflare's cache is in the path (the Cache Rule, runbook step 6)`);
    const d = await ctx.req(app + '/scripts.js');
    const h = (r) => crypto.createHash('sha256').update(r.body).digest('hex');
    if (first.status === d.status && h(first) === h(d)) pass('/scripts.js through the Worker is byte-for-byte the direct answer');
    else fail('cache', `/scripts.js differs from the direct answer (${first.status} | ${d.status})`);
    out('  · NOT testable with one routed host: that a PUBLIC host\'s 404 / 302 for /scripts.js never reaches an app host asking for the same path. Run prove again when a public host is routed.');
  } catch (e) { fail('cache', e.message); }

  // 7. the direct path's socket, for the record
  try {
    const d = await diag(send, app);
    if (d.j) socketLines(ctx, 'direct (no Worker)', d.j);
  } catch (_) { /* reported by prove --direct */ }
  if (firm) out(`  · NOT tested here: a booking page, a form and a manage page in a browser, and an address or a short link of the firm's own on ${host} — open one of each by hand (${FIRM_RUNBOOK}).`);
  else if (pub) {
    // from the list itself: the expected routes none of the four paths asked above falls under
    const asked = [DIAG, '/api/manage-config', PUBLIC_UNSUB_DEAD, PUBLIC_ASSET];
    const unasked = L.PUBLIC_ROUTE_PATHS.filter((p) => !asked.some((a) => L.routeCoversUrl(host + p, host, a)));
    out(`  · Only the paths the zone's routes name reach the app on ${host}; every other path is answered by the brand's own site and was not asked. NOT tested here: ${unasked.length} of the ${L.PUBLIC_ROUTE_PATHS.length} routed kinds are never asked (${unasked.join('  ')}) — check shows those routes exist, not that they work: booking and manage pages, link pages (/c/, /t/, /d/, /r/, /v/), pages and forms (/p, /f/, the form page and its files). Open one of each kind the brand uses on the host by hand.`);
  }
  else if (portal) out(`  · NOT tested here: the portal in a browser (the brand's logo, a login code), a short link or a migrated public path (302 to the public host), and a request that reaches an instance before its first load of the host list — ${PORTAL_RUNBOOK}, "What prove cannot see".`);
  else out('  · NOT tested here: a login through the host (Set-Cookie) — sign in at the host by hand (runbook step 8).');

  const local = !localNet ? ''
    : localNet === fails.length ? ' Every one was THIS MACHINE\'S NETWORK failing (a name not resolved, or no network), not an answer from the host: check the link and run prove again before touching the route.'
      : ` ${localNet} of the failures were this machine's network (a name not resolved, or no network); the others are answers from the host and stand.`;
  if (fails.length) return noGo(`${fails.length} proof(s) failed through ${host}: ${[...new Set(fails)].join(', ')}.${local}`);
  if (portal) return go(`every proof passed through the portal host ${host}.`, `Fred: open https://${host}${PORTAL_PAGE} by hand — the ${brand == null ? "firm's" : "brand's"} logo, then request a code (${PORTAL_RUNBOOK})`);
  if (firm) return go(`every proof passed through the firm's public host ${host}${crossHost ? '' : ' — EXCEPT the cross-host cache proof, which was not made (the ! line above)'}.`, `Fred: open a booking link, a form and a manage link on ${host} by hand (${FIRM_RUNBOOK})`);
  if (pub) return go(`every proof passed through the public host ${host}.`, `Fred: open a booking link, a manage link and one link of each other kind the brand uses on ${host} by hand (${PUBLIC_RUNBOOK})`);
  return go(`every proof passed through ${host}.`, 'Fred: sign in at the host by hand (runbook step 8)');
}

// ─────────────────────────────────────────────────────────────────────────────
// zone: a zone's DNS records at Cloudflare against a saved export of the old DNS host
// ─────────────────────────────────────────────────────────────────────────────

/** Why a zone / DNS-record read is not a success, safe to print (the token is in no message). */
function zoneWhy(r, vars = API_TOKEN_VARS) {
  if (r && !r.error && (r.status === 401 || r.status === 403)) return `HTTP ${r.status}: Cloudflare refused the API token — it is not a live token, or it lacks "Zone: Read" and "DNS: Read" on the zone (the token comes from ${vars.join(', else ')})`;
  return cfWhy(r);
}

/**
 * Every DNS record of the zone, every page [docs: GET /zones/:id/dns_records,
 * query `page`, `per_page`; result[] { type, name, content, proxied, ttl
 * (1 = automatic), priority (MX) }; result_info { total_pages, total_count }.
 * UNVERIFIED against the live API — read defensively: a page without paging
 * information that is full, or a total that is not the number read, is an
 * error, never "that was all"].
 * → { records: [raw] } | { error }
 */
async function zoneRecords(ctx, zoneId) {
  const PER = 100;
  const all = [];
  for (let page = 1; page <= 50; page += 1) {
    const r = await ctx.cfApi('GET', `/zones/${zoneId}/dns_records?per_page=${PER}&page=${page}`);
    if (!cfOk(r) || !Array.isArray(r.body.result)) return { error: zoneWhy(r) };
    all.push(...r.body.result);
    const info = r.body.result_info || {};
    const pages = Number(info.total_pages);
    if (!Number.isFinite(pages)) {
      if (r.body.result.length >= PER) return { error: 'a full page with no result_info — whether there are more records was not said' };
      return { records: all };
    }
    if (pages <= page) {
      const total = Number(info.total_count);
      if (Number.isFinite(total) && total !== all.length) return { error: `Cloudflare counts ${total} record(s) and ${all.length} were read` };
      return { records: all };
    }
  }
  return { error: 'more than 50 pages of DNS records' };
}

/** DNS answers that mean "no such record" — an answer, not a failure. */
const DNS_NONE = new Set(['ENODATA', 'ENOTFOUND']);
/** Types whose value two DNS hosts write differently (a priority inside the content, or beside it): never compared as text. */
const HAND_TYPES = new Set(['SRV', 'CAA']);
/** What a name answers when a wildcard or a registrar's own redirect server stands in for it. */
const STAND_IN_TYPES = Object.freeze(['A', 'AAAA', 'CNAME']);

/** Each nameserver's IPv4 addresses, asked of this machine's resolver. → { servers: [{ ns, addr }], none: [ns] } */
async function nsAddresses(ctx, names) {
  const servers = [];
  const none = [];
  for (const ns of names) {
    let got = [];
    try { got = (await ctx.dns(null, ns, 'A')).map(String); } catch (_) { /* counted as none */ }
    if (!got.length) none.push(ns);
    for (const addr of got) servers.push({ ns, addr });
  }
  return { servers, none };
}

/**
 * Every name-and-type set asked of EACH server by itself: one resolver per
 * address. (One resolver holding every address asks the second only when the
 * first fails, so a server that answers differently from its sibling is never seen.)
 * → [{ type, name, answers: [{ server, got: [normalized] } | { server, error }] }], in `todo`'s order
 */
async function askEach(ctx, servers, todo) {
  const res = [];
  for (let i = 0; i < todo.length; i += 4) {
    res.push(...await Promise.all(todo.slice(i, i + 4).map(async ({ type, name }) => ({
      type,
      name,
      answers: await Promise.all(servers.map(async (server) => {
        try { return { server, got: Z.fromResolver(type, name, await ctx.dns([server.addr], name, type)) }; } catch (e) {
          return DNS_NONE.has(e.code) ? { server, got: [] } : { server, error: String(e.code || e.message).slice(0, 40) };
        }
      })),
    }))));
  }
  return res;
}

/**
 * `zone --export <file> [--zone <name>] [--proxied <host,…>]` — READ-ONLY, and
 * it writes nothing anywhere: no database is opened, the API is only ever
 * asked with GET, and the export file is only read.
 *
 * The export (scripts/front-door/zoneExport.js: the format, and how records
 * are compared) is a HAND-MADE copy of what the old DNS host answers. Three
 * things are held to each other:
 *   (o) the OLD DNS HOST itself, for as long as the world's NS records for
 *       the zone do not name Cloudflare: its nameservers (the public NS
 *       answer, less Cloudflare's) are each asked directly for every record
 *       set of the export — live, dropped and dead alike — for every set
 *       Cloudflare lists, and ALWAYS for the apex MX, TXT, A and AAAA and the
 *       `_dmarc` TXT, whatever the export holds. Any difference is a ✗ in
 *       both directions: a record the export has and the old host does not
 *       answer, and a record the old host answers that the export lacks (a
 *       registrar keeps mail records on a screen of their own). A name of the
 *       export that ends in `<zone>.<zone>` ("dead": the old host appended
 *       the zone to a full name) must be answered at that doubled name and
 *       NOT at the name as typed — either failing is a ✗ that says the
 *       reading is wrong. A name nobody made is asked too: an old host that
 *       answers it has a wildcard, which the export must list. What the old
 *       host answers for the name of one of the export's redirects is its own
 *       redirect server — listed, not a ✗. Once the world asks Cloudflare the
 *       old host is not asked, and a line says so;
 *   (a) what Cloudflare's API lists for the zone — every page, both
 *       directions: a record of the export that is missing or different at
 *       Cloudflare is a ✗, and so is a record at Cloudflare that the export
 *       does not have — with what the old host answered for it, because the
 *       export may be what is wrong (never a flat "delete it");
 *   (b) what each of the zone's ASSIGNED nameservers answers when asked
 *       directly, each address by itself — the same before the registrar's
 *       nameserver change and after it, nobody else's cache in the way.
 * NS records at the zone's apex are compared nowhere: each DNS host manages
 * its own. An SRV or CAA record is never compared as text (the hosts write
 * the value differently): present on both sides in the same number it is a
 * `!` to compare by hand, otherwise a ✗.
 * A record that is PROXIED is a ✗ unless its name was given with --proxied,
 * and a name given with --proxied that is not proxied is a ✗ too: the caller
 * states the whole set (before the crossover: none). A TTL that differs is a
 * `!`. An entry of the export marked `drop` (with its reason) is deliberately
 * not copied: listed as dropped on purpose, and a ✗ if Cloudflare has it. A
 * dead name entered at Cloudflare under its real name is a `!`; neither there
 * nor marked dropped, a ✗ — somebody has to decide; found at Cloudflare under
 * the name as it was typed, a ✗ that says so.
 * WHAT NO QUESTION SHOWS: DNS has no "list everything" — a record of the old
 * host at a name that neither the export, nor Cloudflare's list, nor the
 * always-asked sets name is not found here. The runbook's by-hand look is
 * for that.
 * No TXT value is ever printed: names, types and counts.
 */
async function stageZone(ctx) {
  const { out, args } = ctx;
  if (ctx.stub) throw new Stop('zone is not rehearsed against the stand-in API (it would ask real nameservers): its tests replace the API and the resolver. Nothing was asked');
  const cfg = await ctx.loadConfig();
  const file = path.resolve(args.export);
  let ex;
  try { ex = Z.readExport(JSON.parse(fs.readFileSync(file, 'utf8')), args.zone); } catch (e) {
    // a JSON parse error quotes the text it choked on — a record's value; only our own messages are printed
    throw new Stop(`the export ${file} cannot be used: ${e.code === 'ENOENT' ? 'no such file' : e instanceof SyntaxError ? 'it is not JSON' : e.code ? `it could not be read (${e.code})` : e.message}. Nothing was asked of Cloudflare`);
  }
  const zone = ex.zone;
  const wantProxied = [...new Set(args.proxied || [])];
  for (const h of wantProxied) if (!Z.inZone(h, zone)) throw new Stop(`--proxied names ${h}, which is not in the zone ${zone}. Nothing was asked of Cloudflare`);
  // WHICH ACCOUNT holds the zone. The platform's own (the default), or — `--account other` — the firm's own Cloudflare
  // account, FRONT_DOOR_OTHER_ACCOUNT_ID: a tenant's zone does not live in the platform's account. There the stage
  // reads FRONT_DOOR_CF_ZONE_TOKEN first (a token of THAT account), and a zone of that name in the platform's account
  // is a fault of its own.
  const inOther = args.account === 'other';
  const acct = inOther ? cfg.other : cfg.account;
  const acctSaid = inOther ? 'the firm\'s own account (FRONT_DOOR_OTHER_ACCOUNT_ID)' : 'the configured account';
  const tokenVars = inOther ? [ZONE_TOKEN_VAR, ...API_TOKEN_VARS] : API_TOKEN_VARS;
  ctx.apiToken('Cloudflare\'s zone and DNS-record API (read-only)', `a token with "Zone: Read" and "DNS: Read" on the zone${inOther ? ', in the firm\'s own Cloudflare account' : ''}`, { first: inOther ? ZONE_TOKEN_VAR : null });

  // the lines are written in the order they are read, not the order they are found out: what Cloudflare has
  // that the export lacks is judged with what the old host answered for it
  const sections = { head: [], api: [], old: [], ns: [] };
  let cur = sections.head;
  const row = (what, value, mark = ' ') => { cur.push([mark, what, value]); };
  const wrongIn = (list) => list.filter((r) => r[0] === '✗').length;
  // NS at the zone's apex: each DNS host manages its own — compared nowhere
  const apexNs = (n) => n.type === 'NS' && n.name === zone;
  const exRecs = ex.records.filter((n) => !apexNs(n));
  const dead = Z.deadNames(exRecs, zone);
  // marked `drop` in the export: the old host has it and Cloudflare must not
  const dropped = exRecs.filter((n) => n.drop);
  const live = exRecs.filter((n) => !dead.includes(n) && !n.drop);
  row('export', `${file}: zone ${zone}, ${ex.records.length} record(s)${dead.length ? `, ${dead.length} of them dead at the old host` : ''}${dropped.length ? `, ${dropped.length} marked dropped` : ''}, ${ex.redirects.length} redirect(s) that are not DNS`);

  // 1. the zone, and whose it is — the wrong-account guard, asked with the API token
  // `--account other`: asked by NAME alone, so that a zone of that name in the platform's account shows too — as far
  // as this token can see (a token of the firm's account alone sees nothing of the platform's; the line says so)
  const z = await ctx.cfApi('GET', inOther ? `/zones?name=${encodeURIComponent(zone)}` : `/zones?name=${encodeURIComponent(zone)}&account.id=${cfg.account}`);
  if (!cfOk(z) || !Array.isArray(z.body.result)) throw new Stop(`Cloudflare did not list the zone ${zone} (${zoneWhy(z, tokenVars)}). Nothing was compared`);
  const acctOf = (x) => String((x.account || {}).id || '').toLowerCase();
  const named = z.body.result.filter((x) => x && x.name === zone);
  const zr = inOther ? named.find((x) => acctOf(x) === acct) : named[0];
  const inPlatform = inOther ? named.filter((x) => acctOf(x) === cfg.account) : [];
  if (!zr && inPlatform.length) throw new Stop(`${zone} is a zone of the PLATFORM's Cloudflare account (${cfg.account}), not of the firm's own (${cfg.other}) — the platform's account holds only the platform. Remove the zone there and add it in the firm's account (${FIRM_RUNBOOK}); or run the stage without --account other if the zone is meant to be there. Nothing was compared`);
  if (!zr) throw new Stop(`${zone} is not a zone of ${acctSaid} (${acct}) — add it at Cloudflare first, every record DNS only (${FIRM_RUNBOOK}); or ${inOther ? `FRONT_DOOR_OTHER_ACCOUNT_ID in ${ctx.configPath} names the wrong account, or the API token (${ctx.apiTokenVar}) cannot see that account` : `CLOUDFLARE_ACCOUNT_ID in ${ctx.configPath} names the wrong account`}. Nothing was compared`);
  if (acctOf(zr) !== acct) throw new Stop(`Cloudflare lists the zone ${zone} under another account than ${inOther ? 'the firm\'s own' : 'the configured one'} (${acct}). Nothing was compared`);
  if (inPlatform.length) row(`zone ${zone} in the platform's account`, `Cloudflare ALSO lists ${zone} as a zone of the platform's account (${cfg.account}, status "${String(inPlatform[0].status).slice(0, 20)}") — the platform's account holds only the platform, and one domain serves from one account: remove it there`, '✗');
  else if (inOther) row(`zone ${zone} in the platform's account`, `not listed there — as far as the API token (${ctx.apiTokenVar}) sees: a token of the firm's account alone is shown nothing of the platform's`, '✓');
  // [docs 2026-12-11, Domain status: a PENDING zone's records are answered by its assigned nameservers; it cannot proxy]
  const status = String(zr.status).slice(0, 20);
  row(`zone ${zone} at Cloudflare`, `in ${acctSaid}, status "${status}"${status === 'pending' ? ' — the registrar still names the old nameservers; Cloudflare answers only who asks its own' : ''}`, status === 'active' || status === 'pending' ? '✓' : '✗');
  const assigned = Array.isArray(zr.name_servers) ? zr.name_servers.map(Z.fqdn).filter((n) => L.isHostname(n)) : [];
  if (assigned.length < 2) row('assigned nameservers', 'Cloudflare\'s answer names fewer than two (name_servers) — what they answer cannot be asked', '✗');
  else row('assigned nameservers', assigned.join(', '));

  // 2. Cloudflare's list, read whole before anything is compared
  const listed = await zoneRecords(ctx, zr.id);
  if (listed.error) throw new Stop(`the DNS records of ${zone} could not be read (${listed.error}). Nothing was compared`);
  const odd = listed.records.filter((r) => !r || typeof r.type !== 'string' || typeof r.name !== 'string' || typeof r.content !== 'string');
  if (odd.length) throw new Stop(`${odd.length} of the ${listed.records.length} DNS record(s) Cloudflare listed carry no type, name or content as text — the list cannot be compared. Nothing was compared`);
  // ttl 1 is Cloudflare's "automatic", which a DNS-only record answers as 300 s [docs: ttl "1 for automatic"]
  const haveAll = listed.records.map((r) => ({ ...Z.normalize({ type: r.type, name: r.name, content: r.content, priority: r.priority, ttl: r.ttl === 1 ? 300 : r.ttl }), proxied: r.proxied === true }));
  const have = haveAll.filter((n) => !apexNs(n));
  row(`NS ${zone}`, `not compared anywhere: the zone's own NS records are each DNS host's to manage (${ex.records.length - exRecs.length} in the export, ${haveAll.length - have.length} in Cloudflare's list)`);
  const show = (list) => (list.length && list[0].type === 'TXT' ? `${list.length} value(s), not shown` : list.map((n) => (n.priority == null ? n.content : `${n.priority} ${n.content}`)).join(', '));
  const who = (list) => list.map((s) => `${s.ns} (${s.addr})`).join(', ');
  /** One set's answers from every server → the one answer all of them gave, or null after the ✗ that says why there is none. */
  const settle = (k, answers, whose) => {
    const failed = answers.filter((a) => a.error);
    if (failed.length) {
      row(k, `${whose} gave no answer: ${failed.length} of the ${answers.length} server(s) asked — ${failed.map((a) => `${a.server.ns} (${a.server.addr}): ${a.error}`).join('; ')} — not shown to be the export's`, '✗');
      return null;
    }
    const groups = new Map();
    for (const a of answers) {
      const sig = a.got.map(Z.keyOf).sort().join('\n');
      if (!groups.has(sig)) groups.set(sig, { got: a.got, servers: [] });
      groups.get(sig).servers.push(a.server);
    }
    if (groups.size > 1) {
      row(k, `${whose} DISAGREE with each other: ${[...groups.values()].map((g) => `${who(g.servers)} → ${g.got.length ? show(g.got) : 'no record'}`).join('; ')}`, '✗');
      return null;
    }
    return answers[0].got;
  };
  const bySet = (a, b) => Z.setOf(a).localeCompare(Z.setOf(b));

  // 3. where the world's NS records for the zone point today — and, while that is not Cloudflare, the OLD DNS HOST
  //    asked directly: the export is a hand-made copy, and nothing else here would notice a record it left out
  cur = sections.old;
  let nsIsCf = null;
  let publicNs = null;
  try {
    publicNs = (await ctx.dns(null, zone, 'NS')).map(Z.fqdn).sort();
    nsIsCf = assigned.length >= 2 && publicNs.length === assigned.length && [...assigned].sort().every((n, i) => n === publicNs[i]);
    row(`public NS of ${zone} today`, `${publicNs.join(', ') || 'none'} — ${nsIsCf ? 'Cloudflare\'s assigned nameservers: the world asks Cloudflare' : 'NOT Cloudflare\'s assigned nameservers: the world still asks the old DNS host'}`);
  } catch (e) { row(`public NS of ${zone} today`, `unread (${String(e.code || e.message).slice(0, 60)})`, '!'); }
  /** what the old host answered, per set it gave ONE answer for: `TYPE name` → [normalized] */
  const oldGot = new Map();
  const oldStandIn = new Map();                 // `TYPE name` → 'wildcard' | 'redirect': answered, and not by a record
  let oldShown = false;                         // the old host was asked, and every answer is the export's
  if (nsIsCf === true) row('the old DNS host', 'not asked: the world\'s NS records name Cloudflare, so nothing names the old host any more — the export is no longer held to it, only Cloudflare to the export');
  else if (!publicNs) row('the old DNS host', 'NOT ASKED: the zone\'s public NS records were not read (the line above), so its nameservers are not known — the export is not shown to be what the old host answers', '✗');
  else {
    const oldNames = publicNs.filter((n) => !assigned.includes(n) && L.isHostname(n));
    const { servers, none } = await nsAddresses(ctx, oldNames);
    for (const n of none) row(`old nameserver ${n}`, 'no address was found for it — it was not asked, and what it answers is not known', '✗');
    if (!oldNames.length) row('the old DNS host', 'NOT ASKED: the public NS records name no nameserver but Cloudflare\'s, and not all of Cloudflare\'s — nothing names the old host. The export is not shown to be what it answers', '✗');
    else if (!servers.length) row('the old DNS host', 'NOT ASKED: no address was found for any of its nameservers — the export is not shown to be what it answers', '✗');
    else {
      const before = wrongIn(cur);
      const probe = `yc-zone-probe-${crypto.randomBytes(5).toString('hex')}.${zone}`;
      const sets = new Map();
      const add = (type, name) => { if (!(type === 'NS' && name === zone)) sets.set(`${type} ${name}`, { type, name }); };
      for (const n of exRecs) add(n.type, n.name);                                  // live, dropped and dead (under the doubled name) alike
      for (const [t, n] of [['MX', zone], ['TXT', zone], ['A', zone], ['AAAA', zone], ['TXT', `_dmarc.${zone}`]]) add(t, n);   // whatever the export holds
      for (const n of have) add(n.type, n.name);                                    // what Cloudflare has: is it the old host's?
      for (const d of dead) add(d.type, Z.asWritten(d, zone));                      // a dead record must NOT answer as typed
      const redirNames = ex.redirects.map((r) => Z.fqdn(r.name));
      for (const n of redirNames.filter((x) => !x.startsWith('*.'))) for (const t of STAND_IN_TYPES) add(t, n);
      for (const t of STAND_IN_TYPES) add(t, probe);                                // a name nobody made
      const notAsked = [];
      const todo = [...sets.values()].sort(bySet).filter(({ type, name }) => {
        if (!Z.RESOLVER_TYPES.includes(type)) { notAsked.push(`${type} ${name}`); return false; }
        return true;
      });
      const settled = new Map();
      for (const a of await askEach(ctx, servers, todo)) settled.set(`${a.type} ${a.name}`, settle(`${a.type} ${a.name}`, a.answers, 'the old DNS host\'s nameservers'));
      // a name nobody made, answered: the old host has a wildcard
      const wild = new Map();
      for (const t of STAND_IN_TYPES) { const g = settled.get(`${t} ${probe}`); if (g && g.length) wild.set(t, new Set(g.map((n) => n.content))); }
      if (wild.size) {
        const known = redirNames.includes(`*.${zone}`) || exRecs.some((n) => n.name === `*.${zone}`);
        row('the old DNS host\'s wildcard', `it answers a name nobody made (${[...wild.keys()].join(', ')} ${probe})${known ? ' — the wildcard the export lists; a name below that only this wildcard answers is not taken for a record' : ` and the export lists NO wildcard: add it to the export — a record or a redirect at *.${zone}, with "drop" and a reason if it is not to be copied`}`, known ? ' ' : '✗');
      }
      const viaWild = [];
      const asRedirect = [];
      const referral = [];
      let asked = 0;
      for (const { type, name } of todo) {
        const k = `${type} ${name}`;
        if (name === probe) continue;
        const got = settled.get(k);
        if (!got) continue;                                                           // its ✗ is written
        asked += 1;
        oldGot.set(k, got);
        const want = exRecs.filter((n) => n.type === type && n.name === name);
        // a delegation (NS of a child name) is answered as a referral, which this lookup shows as "no record"
        if (type === 'NS' && want.length && !got.length) { referral.push(name); continue; }
        const c = Z.compare(want, got);
        const deadGone = c.missing.filter((n) => dead.includes(n));
        const missing = c.missing.filter((n) => !dead.includes(n));
        // a record the export calls dead, answered under the name as it was typed: it is live
        const typedLive = dead.filter((d) => d.type === type && Z.asWritten(d, zone) === name && c.extra.some((e) => Z.keyOf(e) === Z.keyOf({ ...d, name })));
        let extra = c.extra.filter((e) => !typedLive.some((d) => Z.keyOf(e) === Z.keyOf({ ...d, name })));
        if (deadGone.length) row(k, `the export calls this record DEAD at the old host — living under this doubled name — and the old DNS host does NOT answer it here: the reading "the old host appended the zone to a full name" is WRONG for it, or the record is gone. Read the registrar's page again and correct the export`, '✗');
        for (const d of typedLive) row(k, `the old DNS host ANSWERS here a record the export calls dead (${d.type} ${d.name}): it is LIVE under the name as it was typed — the reading "the old host appended the zone to a full name" is WRONG for it. Enter it in the export under this name`, '✗');
        if (!want.length && extra.length && extra.every((e) => wild.has(e.type) && wild.get(e.type).has(e.content))) { viaWild.push(k); oldStandIn.set(k, 'wildcard'); extra = []; }
        else if (!want.length && extra.length && STAND_IN_TYPES.includes(type) && redirNames.includes(name)) { asRedirect.push(k); oldStandIn.set(k, 'redirect'); extra = []; }
        if (missing.length && extra.length) row(k, `DIFFERS at the old DNS host: the export has ${show(missing)}; the old DNS host answers ${show(extra)} — the export is not what the old host answers. Correct the export, and Cloudflare with it`, '✗');
        else if (missing.length) row(k, `in the export, NOT at the old DNS host: ${show(missing)} — the old host does not answer it: the export is wrong, or the record was removed since it was made`, '✗');
        else if (extra.length) row(k, `at the old DNS host, NOT in the export: ${show(extra)} — the export is MISSING a record the old host answers (a registrar keeps mail records on a screen of their own). Add it to the export, then at Cloudflare`, '✗');
      }
      if (asRedirect.length) row('redirect names at the old host', `${asRedirect.join(', ')}: answers at the old host as a redirect (not DNS) — its own redirect server, not a record to copy`);
      if (viaWild.length) row('answered only by the old host\'s wildcard', `${viaWild.join(', ')} — not records of the old host`);
      if (referral.length) row('delegations at the old host', `${referral.join(', ')}: a nameserver answers a delegation with a referral, which this lookup cannot read — not compared. Check by hand: dig NS ${referral[0]} @${oldNames[0]}`, '!');
      if (notAsked.length) row('types not asked of the old host', `${notAsked.join(', ')} — this lookup has no reading for them: compare them by hand with the registrar's page`, '!');
      if (wrongIn(cur) === before) {
        oldShown = true;
        row('records at the old DNS host (asked directly)', `${asked} name-and-type set(s), each asked of each of ${servers.length} address(es) of ${oldNames.length} nameserver(s) by itself: every answer is the export's — its live and its dropped records${dead.length ? `, its ${dead.length} dead one(s) under the doubled name and not under the name as typed` : ''}, and nothing else at the apex MX, TXT, A, AAAA or at _dmarc`, '✓');
      }
      row('what no question shows', `DNS has no "list everything": a record of the old host at a name that neither the export nor Cloudflare's list names is not found here — read every screen of the registrar's DNS page once more (${FIRM_RUNBOOK})`);
    }
  }

  // 4. (a) the API's list against the export, both directions
  cur = sections.api;
  /** What the old host said of records Cloudflare has and the export lacks — the export may be what is wrong. */
  const oldSays = (k, extra) => {
    if (nsIsCf === true) return 'The old host is no longer asked (the world asks Cloudflare): decide from the registrar\'s page';
    if (oldStandIn.get(k) === 'wildcard') return 'Answered at the old host: only by its wildcard — Cloudflare\'s scan read the wildcard; the old host has no such record. Remove it at Cloudflare unless somebody added it on purpose';
    if (oldStandIn.get(k) === 'redirect') return 'Answered at the old host: by its redirect server (not DNS) — Cloudflare\'s scan copied that server\'s address; it is not a record to keep (the line "redirect …" is the redirect itself)';
    if (!oldGot.has(k)) return 'Answered at the old host: NOT KNOWN — it was not asked for this, or gave no single answer (the lines below). Do not delete it on this line\'s word';
    const yes = extra.filter((e) => oldGot.get(k).some((g) => Z.keyOf(g) === Z.keyOf(e))).length;
    if (yes === extra.length) return 'Answered at the old host: YES — the export is missing it. Add it to the export; do NOT delete it';
    if (!yes) return 'Answered at the old host: NO — Cloudflare\'s scan invented it, or somebody added it here. Remove it at Cloudflare unless it was added on purpose';
    return `Answered at the old host: ${yes} of these ${extra.length} — the export is missing those (the line below names the set); the rest Cloudflare's scan invented`;
  };
  const diffRows = (c, where, advice) => {
    const sets = [...new Set([...c.missing, ...c.extra].map(Z.setOf))].sort();
    for (const k of sets) {
      const miss = c.missing.filter((n) => Z.setOf(n) === k);
      const extra = c.extra.filter((n) => Z.setOf(n) === k);
      // a dead record typed as written lands one zone name short: on the apex, or on a live name
      const typed = dead.find((d) => extra.some((e) => d.type === e.type && Z.asWritten(d, zone) === e.name && d.content === e.content));
      const hint = typed ? ` — this is a DEAD record of the export entered as written: at the old host it lived at ${typed.name}, where nothing asks for it. Delete it here, or enter it under that real name` : '';
      if (miss.length && extra.length) row(k, `DIFFERS ${where}: the export has ${show(miss)}; ${where} ${show(extra)}${hint}`, '✗');
      else if (miss.length) row(k, `in the export, NOT ${where}: ${show(miss)}`, '✗');
      else row(k, `${where}, NOT in the export: ${show(extra)}${hint || advice(k, extra)}`, '✗');
    }
    return sets.length;
  };
  const sameRec = (a, b) => (HAND_TYPES.has(a.type) ? Z.setOf(a) === Z.setOf(b) : Z.keyOf(a) === Z.keyOf(b));
  const atCf = (d) => have.some((h) => sameRec(h, d));
  // a dead or a dropped record found at Cloudflare under its own name gets its own line below, not "extra"
  const c = Z.compare(live.filter((n) => !HAND_TYPES.has(n.type)), have.filter((h) => !HAND_TYPES.has(h.type) && !dead.some((d) => Z.keyOf(d) === Z.keyOf(h)) && !dropped.some((d) => Z.keyOf(d) === Z.keyOf(h))));
  let apiDiffs = diffRows(c, 'at Cloudflare', (k, extra) => ` — either the export is missing it or Cloudflare's scan invented it. ${oldSays(k, extra)}`);
  // SRV / CAA: the two sides write the value differently — counted, never compared as text
  let byHand = 0;
  for (const k of [...new Set([...live, ...have].filter((n) => HAND_TYPES.has(n.type)).map(Z.setOf))].sort()) {
    const w = live.filter((n) => Z.setOf(n) === k).length;
    const h = have.filter((n) => Z.setOf(n) === k).length;
    if (!w && exRecs.some((n) => Z.setOf(n) === k)) continue;                       // only dead or dropped entries: their own lines
    if (w && h === w) { byHand += w; row(k, `${w} record(s) in the export and ${h} at Cloudflare — a record of this type is never compared as text here (the two DNS hosts write its value differently): compare the values by hand in Cloudflare's dashboard`, '!'); continue; }
    apiDiffs += 1;
    if (!h) row(k, `in the export, NOT at Cloudflare: ${w} record(s) of this type and name`, '✗');
    else if (!w) row(k, `at Cloudflare, NOT in the export: ${h} record(s) of this type and name — either the export is missing it or Cloudflare's scan invented it. This type is not asked of the old host: look at the registrar's page before deleting anything`, '✗');
    else row(k, `${w} record(s) in the export and ${h} at Cloudflare — the numbers differ (the values are not compared as text for this type)`, '✗');
  }
  if (!apiDiffs) row('records at Cloudflare (the API)', `all ${live.length - byHand} live record(s) of the export are listed as written, and nothing else is${byHand ? ` — ${byHand} SRV / CAA record(s) apart, counted only (the ! above)` : ''}`, '✓');
  for (const t of c.ttl) row(`${t.rec.type} ${t.rec.name}`, `the TTL differs: ${t.want} s in the export, ${t.have} s at Cloudflare`, '!');
  for (const d of dropped) {
    const why = String(d.reason).slice(0, 120);
    if (HAND_TYPES.has(d.type) && live.some((n) => Z.setOf(n) === Z.setOf(d))) row(`${d.type} ${d.name}`, `marked "drop" in the export (${why}) beside a live record of the same type and name — a record of this type is not compared as text: check by hand that Cloudflare has the live one only`, '!');
    else if (atCf(d)) row(`${d.type} ${d.name}`, `marked "drop" in the export (${why}) and it IS at Cloudflare — delete it there, or take the mark off`, '✗');
    else row(`${d.type} ${d.name}`, `dropped on purpose (${why}): in the export, not at Cloudflare${dead.includes(d) ? ' — it was dead at the old host' : ''}`);
  }
  for (const d of dead.filter((x) => !x.drop)) {
    const said = 'dead at the old host — the zone was appended to a full name there';
    if (atCf(d)) row(`${d.type} ${d.name}`, `${said}. It is at Cloudflare under this real name: as dead as it was`, '!');
    else row(`${d.type} ${d.name}`, `${said}. It is not at Cloudflare and the export does not mark it dropped: enter it under this real name, or give it "drop": true and a "reason" in the export — never as written (${Z.asWritten(d, zone)})`, '✗');
  }
  for (const r of ex.redirects) {
    if (r.drop) row(`redirect ${r.name}`, `not DNS: the old host redirected this name itself — dropped on purpose (${String(r.reason).slice(0, 120)})`);
    else row(`redirect ${r.name}`, `not DNS: the old host redirected this name itself${r.mode ? ` (${String(r.mode).slice(0, 30)})` : ''} — it needs a Cloudflare equivalent or a decision; nothing here compares it`, '!');
  }

  // 5. proxied: exactly the names the caller gave
  const proxiedNames = [...new Set(have.filter((h) => h.proxied).map((h) => h.name))];
  for (const n of proxiedNames.filter((x) => !wantProxied.includes(x))) row(`proxied ${n}`, `a record of this name is PROXIED at Cloudflare and the name was not given with --proxied — third-party targets (mail senders, link shorteners, storage, Google's hosting) break behind the proxy. Set it to DNS only, or name it`, '✗');
  for (const n of wantProxied.filter((x) => !proxiedNames.includes(x))) row(`proxied ${n}`, 'given with --proxied, and no record of this name is proxied at Cloudflare', '✗');
  if (!cur.some((r) => r[0] === '✗' && r[1].startsWith('proxied '))) row('proxied records', wantProxied.length ? `exactly the names given: ${wantProxied.join(', ')}` : `none — all ${have.length} record(s) are DNS only`, '✓');

  // 6. (b) each assigned nameserver, asked directly and by itself, against the export
  cur = sections.ns;
  if (assigned.length >= 2) {
    const { servers, none } = await nsAddresses(ctx, assigned);
    if (!servers.length) row('assigned nameservers (asked directly)', 'no address was found for any of them — nothing was asked', '✗');
    else {
      const before = wrongIn(cur);
      for (const n of none) row(`assigned nameserver ${n}`, 'no address was found for it — it was not asked, and what it answers is not known', '✗');
      // a dead record entered under its real name is answered like any other; what Cloudflare lists beyond the export is asked too
      const expected = [...live, ...dead.filter((d) => !d.drop && atCf(d))];
      const sets = new Map();
      for (const n of [...expected, ...have]) if (!sets.has(Z.setOf(n))) sets.set(Z.setOf(n), { type: n.type, name: n.name });
      const skipped = [];
      const referral = [];
      const proxiedSkip = [];
      // a DNS-only CNAME at the zone's APEX — a tenant's apex pointed at the platform — is FLATTENED: the nameservers
      // answer its target's addresses, never the CNAME [docs 2026-12-16, CNAME flattening]. Only when the export AND
      // Cloudflare's list both hold it (anything else is a ✗ of the API comparison above)
      const flatApex = expected.some((n) => n.type === 'CNAME' && n.name === zone) && have.some((h) => h.type === 'CNAME' && h.name === zone && !h.proxied);
      const flatSkip = [];
      const todo = [...sets.values()].sort(bySet).filter(({ type, name }) => {
        if (!Z.RESOLVER_TYPES.includes(type)) { skipped.push(`${type} ${name}`); return false; }
        // a proxied name answers Cloudflare's own addresses: that is what proxied means
        if (wantProxied.includes(name) && STAND_IN_TYPES.includes(type)) { proxiedSkip.push(`${type} ${name}`); return false; }
        if (flatApex && name === zone && type === 'CNAME') { flatSkip.push(`${type} ${name}`); return false; }
        return true;
      });
      let asked = 0;
      for (const { type, name, answers } of await askEach(ctx, servers, todo)) {
        const got = settle(`${type} ${name}`, answers, 'the assigned nameservers');
        if (!got) continue;
        asked += 1;
        const want = expected.filter((n) => n.type === type && n.name === name);
        // a delegation (NS of a child name) is answered as a referral, which this lookup shows as "no record"
        if (type === 'NS' && want.length && !got.length) { referral.push(name); continue; }
        diffRows(Z.compare(want, got), 'at the assigned nameservers', () => '');
      }
      if (wrongIn(cur) === before) row('records at the assigned nameservers (asked directly)', `${asked} name-and-type set(s), each asked of each of ${servers.length} address(es) of ${assigned.length} nameserver(s) by itself: every answer is the export's`, '✓');
      if (referral.length) row('delegations', `${referral.join(', ')}: the nameservers answer a delegation with a referral, which this lookup cannot read — compared at the API only. Check by hand: dig NS ${referral[0]} @${assigned[0]}`, '!');
      if (proxiedSkip.length) row('proxied names', `${proxiedSkip.join(', ')}: not compared at the nameservers — a proxied name answers Cloudflare's own addresses`);
      if (flatSkip.length) row('the apex CNAME', `${flatSkip.join(', ')}: DNS only at the zone's apex, so Cloudflare flattens it — the nameservers answer its target's addresses, not the CNAME. Compared at the API only; what the apex resolves to is its target's to say`, '!');
      if (skipped.length) row('types not asked of the nameservers', `${skipped.join(', ')} — this lookup has no reading for them`, '!');
    }
  }

  const rows = [...sections.head, ...sections.api, ...sections.old, ...sections.ns];
  out('');
  const wide = Math.max(...rows.map((r) => r[1].length));
  for (const [mark, what, value] of rows) out(`  ${mark} ${what.padEnd(wide)}  ${value}`);
  out('');
  out('  ✓ as it should be   ! read this   ✗ wrong   (blank) a fact');
  out('');
  const again = `${CMD} zone --export ${args.export}${args.zone ? ` --zone ${args.zone}` : ''}${wantProxied.length ? ` --proxied ${wantProxied.join(',')}` : ''}${inOther ? ' --account other' : ''}`;
  const wrong = wrongIn(rows);
  if (wrong) return noGo(`${wrong} line(s) above are marked ✗ — the old DNS host, the export and the zone ${zone} at Cloudflare are not one and the same. Each line says which of them it found wrong: put that right — a line about the old host means the EXPORT is wrong, and nothing is deleted at Cloudflare on its account — then ${again}. Nothing was written anywhere.`);
  if (nsIsCf === true) return go(`the zone ${zone} at Cloudflare is the export, record for record, at the API and at each of its assigned nameservers; the world's NS records name Cloudflare, so the old DNS host was not asked. Nothing was written anywhere.`, `run it again after every DNS change — ${again}`);
  // the property itself, not the absence of a ✗: before the change, GO means the old host was asked and agreed
  if (!oldShown) return noGo(`the old DNS host was not shown to answer the export (the lines above) — the export is a hand-made copy and nothing else here checks it. ${again}. Nothing was written anywhere.`);
  return go(`the old DNS host, asked at each of its nameservers, answers the export; and the zone ${zone} at Cloudflare is the export, record for record, at the API and at each of its assigned nameservers. The world's NS records do not name Cloudflare yet. Not shown by any question: a record of the old host at a name nobody listed. Nothing was written anywhere.`, `Fred: ${FIRM_RUNBOOK} — the by-hand look at the old host, then the registrar's nameserver change (its undo is slow: read the section first), then ${again}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// main
// ─────────────────────────────────────────────────────────────────────────────

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
/** The stage that is running, for interrupt(). */
const live = { ctx: null, interrupted: false };

/**
 * SIGINT / SIGTERM / SIGHUP (a closed terminal or a dropped session sends
 * the last; node's default for it is to die at once, children left running).
 * The children run in their own process groups, so the terminal's Ctrl-C
 * never reaches them: kill them here, remove wrangler's
 * temp log directories, and end on ONE NO-GO line that does not pretend to
 * know whether a call in flight completed. The database lock and any open
 * transaction end with the connection, i.e. with this process.
 * Synchronous throughout: nothing may run between the line and the exit.
 */
function interrupt(signal, { write = (s) => fs.writeSync(1, s + '\n'), exit = (c) => process.exit(c) } = {}) {
  if (live.interrupted) return;
  live.interrupted = true;
  const ctx = live.ctx;
  const doing = ctx && ctx.inFlight ? `wrangler ${ctx.inFlight}` : null;
  const pids = L.killActive();
  if (ctx) for (const d of ctx.tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* best effort */ } }
  const line = noGo(`interrupted (${signal})${doing ? ` during \`${doing}\`` : ''}; ${pids.length} child process(es) killed; the database lock ends with this process. Whatever was in flight may or may not have completed — a \`wrangler secret put\` included: the row is never behind the Worker, and the repair is ${CMD} secret --apply (it sends the stored secret again and makes no new one). Run ${CMD} check first. A ✓ above is what was done.`).line;
  write('');
  write((ctx ? ctx.masker : L.makeMasker()).mask(line));
  exit(1);
}

/** Run one stage. → { ok, line }; the line is already printed, last. Never throws. */
async function main(argv, deps = {}) {
  const write = deps.write || ((s) => process.stdout.write(s + '\n'));
  let ctx = null;
  let result;
  try {
    const args = parseArgs(argv);
    ctx = makeContext(args, deps);
    live.ctx = ctx;
    live.interrupted = false;
    ctx.out(`front door — ${args.stage}${args.action ? ' ' + args.action : ''}${args.apply ? ' --apply' : ' (read-only)'}${args.host ? ` — ${args.host}` : ''}${ctx.stub ? '   [REHEARSAL: stand-in Cloudflare API, scratch database]' : ''}`);
    const cfg = await ctx.loadConfig();
    ctx.out(`  · config: ${ctx.configPath}; account ${ctx.masker.mask(cfg.account)}`);
    const fn = { check: stageCheck, deploy: stageDeploy, secret: (c) => stageSecret(c, { rotate: false }), rotate: (c) => stageSecret(c, { rotate: true }), host: stageHost, routes: stageRoutes, prove: stageProve, platform: stagePlatform, hostname: stageHostname, zone: stageZone }[args.stage];
    result = await fn(ctx);
  } catch (err) {
    const safe = ctx ? ctx.masker.mask(err && err.message) : L.makeMasker().mask(err && err.message);
    result = err instanceof Stop ? noGo(safe) : noGo(`stopped on an error: ${String(safe).slice(0, 400)}. A ✓ above is what was done; the stage can be run again.`);
  } finally {
    if (ctx) await ctx.close().catch(() => {});
    if (live.ctx === ctx) live.ctx = null;
  }
  // one line, the last one, and nothing in it that the masker would have caught
  const line = (ctx ? ctx.masker.mask(result.line) : L.makeMasker().mask(result.line)).replace(/\s*\n\s*/g, ' ');
  // an interrupt has printed the verdict already: there is only ever one
  if (live.interrupted) return { ok: false, line: 'interrupted' };
  write('');
  write(line);
  return { ok: result.ok, line };
}

module.exports = { main, parseArgs, request, makeContext, interrupt, nextStep, routesFor, wholeHostState, groupPrimary, redirectsToPrimary, dnsAsk, zoneRecords, FIRM_DEAD_ENDS, PUBLIC_UNSUB_DEAD, PUBLIC_ASSET, STAGES, FIRM_OPEN, FIRM_ASSET, CROSS_HOST_PATH, FIRM_RUNBOOK, publicRouteState, platformRouteState, cfWhy, keyedSender, CLIENT_DEAD_ENDS, CLIENT_OPEN, API_TOKEN_VARS, ZONE_TOKEN_VAR, ALL_TOKEN_VARS, DCV_METHODS, directRoad, proveTarget, stubDns, HOSTNAME_ACTIONS, PUBLIC_KEY_PATH, PORTAL_404, PORTAL_PAGE, PORTAL_ASSET, PORTAL_BRANDING, notOurKeyGate, notOurMisdirect, modeRefusal, APP_UNKNOWN_HOST_STATUS, APP_UNKNOWN_HOST_BODY, APP_REFUSAL_HEADER, APP_REFUSAL_UNKNOWN_HOST, APP_NO_KEY_ERROR, APP_DIAG_CACHE_CONTROL, SIGNALS, WORKER, DIAG, STAGES, UPLOAD_BYTES, PROOF_TYPE };

if (require.main === module) {
  for (const sig of SIGNALS) process.on(sig, () => interrupt(sig));
  main(process.argv.slice(2)).then((r) => { process.exit(r.ok ? 0 : 1); }, () => { process.stdout.write('\nNO-GO — the script itself failed.\n'); process.exit(1); });
}
