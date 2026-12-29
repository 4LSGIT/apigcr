# Front door runbook — putting a host behind the Worker

For the person at the keyboard. Each step says what it does, the exact
command or dashboard path, what GO looks like, what to do on NO-GO, and how
to undo it. Why any of this exists: `ref/plans.md` "Front door, hosts and
routes"; the contract: `ref/AI_CONTEXT.md` §41 "Front door" and
`cloudflare/front-door/README.md`.

The script is `scripts/frontDoor.js`. Every stage is read-only without
`--apply`, asks nothing, puts a time limit on every call it makes, can be run
again, and ends on ONE line: `GO — … Next: …` or `NO-GO — …`. It prints no
secret, token, account id (last 4 characters at most), origin URL or email
address. Three things are deliberately NOT in it and are done by hand below:
the Cloud Run env var, the Worker route, the zone Cache Rule.

What has run so far, and what has not, is in `ref/plans.md`. This file is the
procedure, not the log.

## What you need first

| | |
|---|---|
| `local/front-door.env` in the main checkout (gitignored, mode 600) | `CLOUDFLARE_ACCOUNT_ID` (the PLATFORM's account — the only one the Worker may go to; it holds the Worker and the platform zones, and no tenant's zone), `FRONT_DOOR_OTHER_ACCOUNT_ID` (the other account wrangler is logged in to: the firm's own, where the firm's zone lives as a tenant's — it must differ from the first and is masked in every line; only `zone --account other` reads anything in it), `WRANGLER_VERSION` (exact), and **`FRONT_DOOR_APP_ZONE`** — the platform domain app hosts live under. That zone is the guard against the wrong account: `check` marks it ✗, and `deploy`, `secret` and `rotate` refuse, unless Cloudflare lists the zone as a zone of `CLOUDFLARE_ACCOUNT_ID`. With the two ids swapped in the file everything else would pass — wrangler's login lists both accounts. |
| wrangler logged in | `npx wrangler@<WRANGLER_VERSION> login` once, in a terminal. The script never logs in. If a stage says the login has expired, log in again and repeat the stage. A `CLOUDFLARE_API_TOKEN` in the shell is ignored on purpose: wrangler is given a short list of environment variables (`PATH`, `HOME`, `TMPDIR`, the locale, the proxy variables, `XDG_CONFIG_HOME`) and nothing else, so only the login counts. |
| the network, the first time | `npx` fetches the pinned wrangler from the npm registry when it is not in the cache yet (the version is pinned; nothing checks the package's integrity). Step 1 warms the cache. A registry outage is a NO-GO that changes nothing. |
| gcloud logged in | `gcloud auth login`. Needed by `check` (the mode, the log) and by `secret` the first time (it reads the service URL from gcloud so nobody types it, and checks the service holds no `FRONT_DOOR_SECRET` env var). |
| gcloud's `beta` component, for a firm host or an adopted one | `gcloud components install beta`, once, by hand (`gcloud components list` shows it). Cloud Run domain mappings are read with `gcloud beta run domain-mappings describe` — by `check --host` of a firm's public host, `hostname add --adopt`, `hostname release`, and `hostname status` / `check --host` of an adopted host — of a PUBLIC row in each case: a portal row attached as a custom hostname has no mapping and gcloud is not asked about one. The script never installs it: every gcloud child runs with prompts off, and a gcloud asked for a command group it lacks would install it by itself, so the script first reads `gcloud info --format=json(installation.components)` and runs `gcloud beta` only when `beta` is listed. Missing, the mapping reads "was not read" with a line naming the install command — a `!` in `check`, a NO-GO in `add --adopt` and `release`. |
| a session key holding `sql.ro` | for `prove` only, in the environment: `export YC_SESSION_KEY=…` — never an argument. `prove` sends it only to a host the database names: an active `hosts` row or the app's own host — and on a public host only to a URL that a `yc-front-door` route covers, after the routes were read and the path answered `401` without a key. |
| the Cloud SQL proxy | started by the script itself, as every migration script here. |
| a database account that can write the tenant registry | for the stages that write a `hosts` row (`host`, `hostname add`, `hostname status`, `hostname remove`), read-only runs included: `admin_user=<account> admin_password=<its password>` in front of the command (another account on the server and database `.env` names). The app's own account in `.env` cannot tell whether the registry schema (`yc_master`) exists, and without the two variables those stages stop before they write — `hostname remove` aside, which does its work and ends NO-GO. `scripts/frontDoorAccountProvision.js` makes an account for exactly this, `yc_hosts`. See "The tenant registry". |
| for a client's own hostname only | `FRONT_DOOR_PLATFORM_ZONE` in the same file (optional there: `FRONT_DOOR_CNAME_TARGET`, default `hosts.<zone>`, and `FRONT_DOOR_FALLBACK_ORIGIN`, default `fallback.<zone>`), and a Cloudflare API token in the environment — `FRONT_DOOR_CF_API_TOKEN`, else `CF_FULL_ACCESS_TOKEN` (`.env` is read for it). See "A client's own hostname (Cloudflare for SaaS)". |
| for the firm's zone only | `FRONT_DOOR_CF_ZONE_TOKEN` in the environment — a read-only token ("Zone: Read", "DNS: Read") of the firm's own Cloudflare account, read first by `zone --account other`. See "The firm's own hosts (4lsg.com, www)". |

Run every stage from a detached worktree at the LANDED commit, never from a
working tree (CLAUDE.md, "run the script from the COMMITTED SHA"):

```
cd /Users/FRED/apigcr && git fetch origin
git worktree add --detach ../apigcr-verify-frontdoor origin/main
ln -s /Users/FRED/apigcr/node_modules ../apigcr-verify-frontdoor/node_modules
ln -s /Users/FRED/apigcr/.env ../apigcr-verify-frontdoor/.env
cd ../apigcr-verify-frontdoor
```

The script finds `local/front-door.env` in the main checkout by itself (the
directory that holds this worktree's shared `.git`) and prints the path it
used. It looks nowhere else; `--config <path>` names another file.

Every `--apply` refuses unless that worktree is a clean checkout of a commit
on `origin/main`. Before every wrangler call the script lists
`cloudflare/front-door/` and refuses anything the repository did not put
there — a stray `.env` above all: wrangler reads `.env` files from that
directory, and git does not show one.

**Ctrl-C**, a kill, or a closed terminal / dropped session (SIGINT, SIGTERM,
SIGHUP) stops a stage cleanly: the running wrangler / gcloud is killed with it
and the last line is a NO-GO — which nobody sees when the terminal is gone, so
after a dropped session run `check`. If it came while a
`wrangler secret put` was running, that put may or may not have reached
Cloudflare; the row is never behind the Worker, and
`node scripts/frontDoor.js secret --apply` puts the two back in step. Run
`check` first.

Below, `<host>` is the host being put behind the Worker — the first one is
the firm's app host under the platform domain.

## The steps

### 1. Where things stand — `check`

```
node scripts/frontDoor.js check --host <host>
```

Read-only. Prints one table: wrangler's version and login, the live commit and
whether the diagnostic route is deployed, the mode (the Cloud Run env var and
the row), whether the secret rows are set (yes / no), the `hosts` rows, the
Worker and the NAMES of its secrets, its workers.dev switch, the zone's Worker
routes and the host's Custom Domains, what the host answers now, and what mode `off` has logged about
client-sent host headers in the last 7 days.

- GO names the next step. Run it again after every step below; it is also
  `status`.
- NO-GO: a line is marked ✗ or wrangler is not the pinned version / not
  logged in to the configured account. Put that right first. The ✗ lines:
  - **account guard** — Cloudflare does not list `FRONT_DOOR_APP_ZONE` as a
    zone of `CLOUDFLARE_ACCOUNT_ID` (or did not answer, or the line is missing
    from the config). The config names the wrong account, or the ids are
    swapped. No stage runs until this is ✓.
  - a workers.dev address on the Worker.
  - **route covering `<host>`** that names another Worker or none and is not
    known to lose: any such route while `<host>/* → yc-front-door` does not
    exist yet; with it in place, another route of the same host, or a wildcard
    host with a path longer than `/*`. (With our exact route in place a plain
    wildcard such as `*.<zone>/*` is only a `!` naming it: Cloudflare's rule
    is that the most specific pattern wins.)
- NO-GO "the off-mode log was not read": everything is ready for step 4
  except its evidence — gcloud could not read the log, or the answer stopped
  at its limit of 1000 lines. Step 4 waits on that log; fix gcloud and run
  `check` again.
- NO-GO "the off-mode log is incomplete": the app logs at most a fixed number
  of pairs an hour and then writes one line counting the rest
  (`N more client-sent host header pairs not shown`). Such a line in the last
  7 days means the pairs listed are not all of them. Find the sender from the
  pairs that were logged; the NO-GO clears when the line is older than 7 days.
- NO-GO "the hosts row of `<host>` has role '…' — not app, public or
  portal": the script reads a row's role as the app does (letter case and
  trailing spaces aside) and judges nothing about a row whose role is none
  of the three. Correct the row in the SU db console.
- GO "only some of its paths are routed to the Worker": an app host has
  path routes naming the Worker and no route for the whole hostname — the
  `!` line "routes sending only part of `<host>` to the Worker" names them.
  Every other path is answered by whatever the hostname's DNS record names:
  step 7. `check` counts an app host routed only by a Custom Domain or the
  route `<host>/*`.
- GO "its routes or its Custom Domains were not read": the `!` line above
  says which — the wrangler login, the zone not in the account, or a zone
  Cloudflare does not list as `active` (a pending zone's routes do nothing,
  so they are not counted as read). `check` never points at `prove` for an
  app host while either list is unread.
- A `!` is something to read, not a stop. Two matter before step 4: the
  **off-mode log** line (below) and a diagnostic route that is not live
  (`prove` cannot run until it is).

### 2. The Worker — `deploy`

```
node scripts/frontDoor.js deploy            # dry run: wrangler bundles, nothing is uploaded
node scripts/frontDoor.js deploy --apply
```

Uploads `cloudflare/front-door` with `wrangler deploy`. It refuses unless the
worktree is a clean checkout of a commit that is on `origin/main` — the dry
run too.

- GO: the Worker exists, with no workers.dev address, no preview URLs and no
  route. Without its two secrets it answers 503 and calls nothing — it is
  inert, and no host points at it.
- NO-GO: wrangler's last lines are in the message. Run `check`, then the stage
  again; an upload is safe to repeat.
- Run again later (new handler code): same command. wrangler uploads a new
  version; secrets are kept, and routes added by hand are not touched — with no
  route in `wrangler.toml` wrangler makes no route call at all.
- Undo: nothing needs undoing while no route exists. To remove the Worker:
  dashboard → Workers & Pages → `yc-front-door` → Settings → delete (UNVERIFIED
  wording; by intent: delete the Worker).

### 3. The shared secret — `secret`

```
node scripts/frontDoor.js secret            # says what --apply would do
node scripts/frontDoor.js secret --apply
```

Makes the secret (32 random bytes) when none is stored, and puts it on both
sides, the app first: the row `front_door_secret`, then a real wait of 75 s
(one 60 s settings cache plus margin), then the Worker (`wrangler secret put`,
the value on stdin). The first time it also sets the Worker's `ORIGIN_URL`,
read from gcloud.

What the wait buys, and what it does not: an instance answers from its
settings cache and re-reads only on a request that arrives at least 60 s
after its own last read — and it answers that request from the old cache. So
the wait does not mean every instance knows the new value, not even every
instance that served requests during it. Here, with no route yet, nothing
carries the secret, so that costs nothing. It matters after a rotation (see
"A new secret").

- GO: the Worker lists `FRONT_DOOR_SECRET` and `ORIGIN_URL`.
- NO-GO "the Cloud Run service carries a FRONT_DOOR_SECRET env var": while the
  row is empty that env var is the secret, and a new row would replace it
  under any Worker that sends it. Remove the env var (nothing uses it today)
  and run the stage again.
- NO-GO after "row:" was printed: the row is ahead of the Worker. Nothing is
  broken — with no route nothing uses it, and with a route the Worker's value
  is still the current or the previous slot. Run the same command again: it
  **never makes a second secret**; with one stored it only sends the stored
  one again.
- NO-GO "another run holds the lock": a run is in one of its waits (75 s; a
  `rotate` also 30 s). Let it finish.
- This command is also the repair for any doubt about the pair (someone ran
  `wrangler secret put` by hand, a Worker rollback): it makes the Worker's
  secret equal the row's.
- Undo: not needed. In mode `off` the rows change nothing. To remove them:
  SU db console, `DELETE FROM app_settings WHERE \`key\` IN ('front_door_secret','front_door_secret_prev')`
  — safe ONLY while the mode is `off` or no route exists. With a route and
  `accept`, deleting the rows makes every request through the Worker a
  stranger's (the raw Host, Cloudflare's address): delete the route first.

### 4. (by hand) The mode — `FRONT_DOOR_MODE=accept` on Cloud Run

**First, measure the direct path and keep the line** — it is what `enforce`
will be decided on (`ref/plans.md`, "Before `enforce`"):

```
export YC_SESSION_KEY=…          # a session key holding sql.ro
node scripts/frontDoor.js prove --direct
```

GO reads `MEASURED: an outside request arrives on a … socket, not loopback`.
A NO-GO naming a LOOPBACK socket does not stop `accept`; it stops `enforce`.

**Then read the off-mode log line of `check`.** Each pair listed there is a
caller that sends `x-original-host` or `X-Forwarded-Host` WITHOUT the secret
and is believed today. From `accept` on it is not: the app takes that
request's host from the raw `Host` instead. Decide for each pair whether that
is fine before turning the mode on.

```
gcloud run services update svpcac --region us-east1 --project lsg-api-425223 \
  --update-env-vars FRONT_DOOR_MODE=accept
```

A new revision takes the traffic. In `accept` a request that does not come
through the front door is never refused; one that does is refused (421) only
when its host is not a public row, an app row, a portal row or the `app_url`
host, and not even then by an instance that could not load the host list. From the
front door the app now believes `x-original-host` and `x-yc-client-ip`; from
anyone else it reads neither. The env var is kept by every later deploy
(Cloud Build updates the image only). Set it by env, not by the row: the env
var is there before the first settings load.

- Verify: `node scripts/frontDoor.js check` → "the mode in effect: accept".
- Undo: `gcloud run services update svpcac --region us-east1 --project lsg-api-425223 --remove-env-vars FRONT_DOOR_MODE`
  (back to the row, which is unset = `off`).
- Do this BEFORE the route (step 7): in `off` behind the Worker every rate
  limiter would key on Cloudflare's address — one bucket for all visitors.

### 5. The host row — `host`

```
node scripts/frontDoor.js host --host <host>
node scripts/frontDoor.js host --apply --host <host>
```

Inserts `<host>` into `hosts` as `role = 'app'`, active, the firm's, not
primary. (A brand's public host is another variant of this stage:
"A brand's public host on someone else's site", below.) Refuses a name that is not lower-case DNS syntax, that is already a
row of another role, off, or carrying a brand, or that is not under
`FRONT_DOOR_APP_ZONE` (a firm's own domain takes `--allow-other-zone`).

- GO. Wait a minute before step 7: each instance reads the host list every
  60 s.
- Undo — once the hostname is routed (step 7), only AFTER step 7's undo: a
  routed host without an active row is refused, 421, within 60 s. SU db
  console, `UPDATE hosts SET status = 'off' WHERE hostname = '<host>'`.
  After that the `host` stage REFUSES the name (it will not turn a row back
  on by itself). To bring the host back, set the row active the same way —
  `UPDATE hosts SET status = 'active' WHERE hostname = '<host>' AND role = 'app'`
  — and run `host --host <host>`: it must answer "is an active app host
  already". Do not delete the row to get a fresh insert.

### 6. (by hand) The Cache Rule — before the route

Cloudflare dashboard → the zone → Caching → **Cache Rules** → **Create rule**:
Rule name `front door: bypass`; "When incoming requests match" → Custom
filter expression → Field **Hostname**, Operator **equals**, value `<host>`;
"Then" → Cache eligibility → **Bypass cache**; **Deploy**. (The wording of the
rule form is Cloudflare's own, read 2026-12-08; the menu path to the page is
by intent.) wrangler's login cannot do this: its token has no ruleset scope.

The Worker already asks for `cache: 'no-store'` on every call; this rule is
the second net. It comes before the route so that no request for the host
ever passes without it.

- Verify: `prove` (step 8) reads `cf-cache-status`.
- Undo: delete the rule on the same page.

### 7. (by hand) The route

Cloudflare dashboard → **Workers & Pages** → `yc-front-door` → **Settings** →
**Domains & Routes** → **Add** → **Route** → zone: the platform domain,
route: `<host>/*` → **Add route**. (Cloudflare's wording, read 2026-12-08.)
The host needs a proxied DNS record.

The same page also offers **Add** → **Custom Domain**: the Worker becomes the
origin of the whole hostname, and Cloudflare makes the DNS record and the
certificate itself. `check` and `prove` treat it as a route of the host. The
first host, `4lsg.yisracase.com`, is attached that way (2026-12-08); with no
DNS record of the host before it, step 6's dialog warns that the rule "may not
apply to your traffic" — deploy the rule anyway. A client's own domain is
neither: its zone is not ours, and it is created as a custom hostname on the
platform zone ("A client's own hostname (Cloudflare for SaaS)", below).

From this moment requests for the host go through the Worker to the app.

- Verify: `node scripts/frontDoor.js check --host <host>` lists
  `<host>/* → yc-front-door` under the routes, or `<host> → yc-front-door`
  under the Custom Domains, and the host no longer answers 522.
- Undo: the same page → the route or the Custom Domain → delete (wording by
  intent). After a route the host answers 522 again, as before; after a Custom
  Domain its name no longer resolves (Cloudflare removes the DNS record it
  made).
- A later `deploy` touches neither: with no route in `wrangler.toml` the
  pinned wrangler makes no route call and no Custom Domain call (wrangler's
  source, and the rehearsal's second deploy).

### 8. Prove it — `prove`

```
export YC_SESSION_KEY=…          # a session key holding sql.ro
node scripts/frontDoor.js prove --host <host>
node scripts/frontDoor.js prove --host <host> --tenant <slug>
```

`prove` prints the tenant the origin entered the request as. With
`--tenant <slug>` that is a proof: another tenant, or none, is a ✗ and a
NO-GO. Use it for every host of a tenant other than the first.

The script reads the host's row and `app_url` from the database named in its
environment, which is the first tenant's unless told otherwise. For a host of
another tenant, give it that tenant's schema and an account that can read its
`hosts` and `app_settings` tables, and a session key minted in that tenant
(a variable already set wins over `.env`):

```
export YC_SESSION_KEY=…          # minted in THAT tenant, holding sql.ro
read -s admin_password && export admin_password admin_user=root
database=<the tenant's schema> \
  node scripts/frontDoor.js prove --host <the tenant's app host> --tenant <slug>
```

The account is `admin_user` when that is set in the shell (as it is for
`scripts/tenants.js`), else `user` — the connection is made as
`admin_user || user` — and its password is exported from a prompt (`read -s`),
never typed on the command line.

Without the schema the stage stops at "not an active row of the hosts table"
and sends nothing. The origin answers `host_kind` for the tenant it entered
the request as, from that tenant's own `hosts` rows and `app_url`.

**What this run proves, and what it does not.** With the tenant's schema in
the environment the script's "app" is that tenant's own `app_url`, so the
host being proved IS the app host it compares with. Two consequences:

- the session key is sent with no keyless check of Cloudflare's lists first
  (that gate is skipped for the database's own app host);
- the "direct path" is the same Worker-fronted host, so every comparison
  with it compares the Worker with itself and proves nothing: "the same
  address as the direct path reports", "byte-for-byte the direct answer",
  the redirect compared with the direct one, and the `direct` socket line
  (the `!` line about `cf-ray` on the direct answer says so when it prints).

What holds: the mode, that the origin recognises the Worker's secret, the
host the origin derived, the tenant it entered (`--tenant`), `host_kind`,
the secret header gone before any route, `cf-worker`, `x-original-host`,
the Host the origin received, the client address being public, not
Cloudflare's and equal to `x-yc-client-ip`, uploads through the Worker and
the cache status. A direct path that is the platform's own (the service URL,
or the first tenant's `app_url`), with the gate not skipped, is not built
(`ref/plans.md`, the tenancy plan).

Read-only; it needs the wrangler login, as `check` does, for every host but
the app's own (`app_url`), where it reads no list. A `hosts` row says
nothing about where the name's DNS points, nor that every path of the name
reaches the Worker, so before ANY request goes to `<host>`, with a key or
without:

1. it reads the zone's routes and the Custom Domains from Cloudflare and
   requires the WHOLE hostname to go to `yc-front-door` — a Custom Domain
   naming it, or a route `<host>/*`; path routes alone are a refusal. No
   route covering the hostname on any path may name another Worker, or
   none — the one exception is a wildcard-hostname `/*` route (such as
   `*.<zone>/*`) while our exact `<host>/*` exists, which Cloudflare's "most
   specific pattern wins" makes ours (a `!` line names it). No Custom Domain
   of the hostname may name another Worker. A list that could not be read —
   or a zone Cloudflare does not list as `active` — is a refusal;
2. it asks the diagnostic route WITHOUT a key, once over IPv4 and once over
   IPv6, and requires the answer to be the app's key gate reached through
   Cloudflare — status `401`, a `cf-ray` header, `Cache-Control`
   `no-store, no-transform`, and the app's own JSON body for a missing key.
   A family this machine has no road to the host over is "untested" and
   left out; any other failure, or any other answer, over either family is
   a refusal; at least one family must pass.

Either failing ends it NO-GO with "No request carrying the session key was
sent." After them every request with the key to `<host>` names a family that
passed — the one function that sends the key refuses any other. The row's
role is read as the app reads it (letter case and trailing spaces aside); a
role that is not app, public or portal is a NO-GO naming the row, with
nothing sent. The app's own host — the origin of the `app_url` row, port
included — is not judged or asked: the key goes there on every run, on the
direct path the proofs compare with, and that URL is the `app_url` row of
the database and nothing else (`--app-url` may only repeat it).

What the two steps do not show: the keyless answer shows our app answered,
not that nothing else sits in the path in front of it.

Then, through the host, it asks the app's diagnostic route what the origin
saw, and requires: the origin recognises the Worker; the host is `<host>` and
an app host; the mode is accept or enforce; the secret header is gone before
any route sees it; `cf-worker` is present; the `Host` the origin received is
its own; the client address is public, not one of Cloudflare's, equals
`x-yc-client-ip`, and — over each address family this machine has — is the
same address the direct path reports; a 20 MB upload arrives whole twice
(once with a length, once streamed), reporting the `content-length` /
`transfer-encoding` the origin saw; `?x=%2F` reaches the origin as written; a
302 passes unfollowed; `/scripts.js` twice shows `cf-cache-status` absent,
`BYPASS` or `DYNAMIC` and is byte-for-byte the direct answer. It also prints,
without judging: what path reaches the origin for `//`, `/a/../b`, `%2e%2e`
and `%66`; what a client receives for a refused 20 MB upload on each path; the
socket the origin sees on each path.

- GO, then **sign in at `https://<host>` by hand** — a login (its
  `Set-Cookie`) is the one thing the script cannot do.
- NO-GO "No request carrying the session key was sent", before the host
  was asked anything: Cloudflare's lists — "the whole hostname … is not
  shown to go to yc-front-door" (no Custom Domain and no `<host>/*`; path
  routes are named in brackets): step 7; "a route of the zone that does not
  name yc-front-door might take requests for `<host>`": repoint or delete
  that route; "is a Custom Domain of another Worker": remove it; "could not
  be read": the wrangler login, or the zone.
- NO-GO "No request carrying the session key was sent" after that: the
  keyless answer was not the app's key gate through Cloudflare, and the line
  says how —
  "answered 522 … (no Worker route yet)": step 7; "answered 503 … (the Worker
  is routed but lacks a secret)": step 3; "answered 404 … (the diagnostic
  route is not live)": the app's deploy; "no cf-ray header": the hostname's
  DNS record is not proxied, or names another server; "ended in ETIMEDOUT" or
  another error that is not a missing network: something is there and is not
  shown to be the app. Nothing was disclosed; put it right and run it again.
- NO-GO whose lines read `ENOTFOUND`, `EPIPE`, `ETIMEDOUT` or "no answer
  within" on the uploads and on everything after them: **look at this
  machine's link before the route.** `prove` sends 20 MB four times; on a weak
  Wi-Fi link the uploads stall and name lookups fail for every host, the app's
  own included (2026-12-08: two such runs, 73% packet loss to the router, a GO
  on the third). `ping` the router, then run it again. The verdict says so
  itself when every failure was a name not resolved or no network; when only
  some were, the rest stand and the next line applies.
- Any other NO-GO: **delete the route first (step 7's undo), then find out why.** The
  host is live through the Worker in a state that failed a proof; without the
  route it is back to what it was before step 7. The line names each failed
  proof. `from_front_door`: the two secrets differ — step 3 again.
  `host_kind`: the row is missing or under a minute old. `cache`: step 6.
  `mode`: step 4. Add the route again only after the cause is put right, and
  run `prove` again.
- NO-GO "is not an active row of the hosts table": the name is a typo, or
  step 5 has not run. No request was sent — the session key goes only to a
  host the database names.
- It cannot test with one routed host that a PUBLIC host's answer for a path
  never reaches an app host asking for the same path. That needs a public
  host whose WHOLE hostname is routed (the crossover). A brand's host with
  path routes (below) does not settle it: `/scripts.js` is not one of its
  routed paths, so the Worker never sees that request. `prove --host` of a
  firm's public host makes that proof itself ("The firm's own hosts").

The socket measurement alone, with no Worker involved (the measurement
`enforce` waits for):

```
node scripts/frontDoor.js prove --direct
```

## Later

### A new secret — `rotate`

```
node scripts/frontDoor.js rotate            # says which of the two it would do
node scripts/frontDoor.js rotate --apply
```

Always sends the STORED secret to the Worker first (finishing anything an
earlier run left) and then waits 30 s, every time: that put made a new Worker
version, and Cloudflare's locations take a version up one after another
("locations can use different versions", its Versions & Deployments page —
which gives no duration, so the 30 s is our margin, not Cloudflare's number).
Then, only if it still holds the lock and the row still holds exactly that
value, it moves it to `front_door_secret_prev`, stores a new one, waits 75 s
and sends that. Whichever step fails, what the Worker sends is the current or the
previous slot. On NO-GO the line names the finish:
`node scripts/frontDoor.js secret --apply`. Running `rotate` again instead is
also safe: within ten minutes of the last new secret it makes no other and
finishes that one. The secret before the previous one stops working at the
rotation.

What a rotation costs — expect it: an instance re-reads its settings only on
a request at least 60 s after its own last read, and answers that request
from the old cache. On a firm this small, the Worker's first request to an
instance after a rotation is usually judged against the old cache, which
holds neither the new secret nor a slot for it: "not from the front door". In
`accept` that request is served with the raw `Host` and Cloudflare's address
instead of the visitor's; in `enforce` it would be a 403. Requests after the
re-read has landed are right again. No wait in the script and no hour of the
day removes this; what makes a rotation seamless is in the app
(`ref/plans.md`, "Before `enforce`": one awaited re-read on a mismatch).

### The tenant registry

`yc_master.tenant_hosts` says which tenant a host name belongs to; its
primary key is the name. A tenant's own `hosts` table says what the app
serves for that tenant. The two are written together: every stage that
inserts a `hosts` row or changes its status writes the name's registry row
in the same transaction, on the same connection, and refuses a name the
registry gives to another tenant.

| Stage | `hosts` | registry row |
|---|---|---|
| `host`, `host --public`, `host --portal` | inserted, active | inserted, active |
| `hostname add` | inserted, pending | inserted, pending |
| `hostname status --apply` | pending → active | pending → active |
| `hostname remove --apply` | → off | → off |
| `hostname add --adopt`, `hostname release` | the id and the mark only | not read, not written |

- **The account.** The stages read the registry for the database they are
  connected to (`tenants.db_name`). An account that cannot read the schema is
  told "denied" by MySQL whether the schema exists or not, so the script
  never takes "denied" for "no registry": it stops, NO-GO, nothing written,
  and names the two variables. Run those stages as
  `admin_user=<account> admin_password=<its password> node scripts/frontDoor.js …`.
  The database is still the one `.env` names. On a server with no such
  schema, asked by an account that could see one, the stages write the
  `hosts` row alone, as before.
- **Which account.** Root works. `scripts/frontDoorAccountProvision.js`
  makes a narrower one, `yc_hosts`, which holds what the host stages use:
  read, insert and update on the tenant's `hosts`; read on `app_settings`;
  read on `brands` plus update of its one column `updated_by` (the stages
  write nothing there — they read a brand's row `FOR UPDATE`, which MySQL
  refuses without a write privilege on the table); read on the registry's
  `tenants`; read, insert and update on its `tenant_hosts`. No delete, no
  other table, no `tenant_credentials`. Run it as root, CHECK first:
  `admin_user=root admin_password=<root pw> node scripts/frontDoorAccountProvision.js`,
  then the same with `HOSTS_DB_PASSWORD=<a new password>` in front and
  `--apply` behind. It ends GO only when `SHOW GRANTS` reads back as that
  list and no line more. An account that exists is not touched without
  `--rotate`, which sets a new password and revokes every grant line it
  finds, the grant option included, before granting the list again; an
  account holding a role, or the same name at another host, is refused
  untouched. The password is the operator's to keep; the service never
  holds it. The account reads `app_settings` whole, as the app's own
  account does, and cannot write it: the `secret` stage is run as the
  `.env` account, without the two variables.
- **A read-only run refuses what `--apply` refuses**, and says what
  `--apply` will write to the registry (`· registry: …`).
- **A name another tenant holds** is a NO-GO in every status of that
  tenant's row — active, pending or off. `hostname add` refuses it before
  Cloudflare is asked to create the custom hostname.
- **A row written before the registry existed**: run the stage that writes
  such a row again with `--apply` — `host` for an app, portal or brand row,
  `hostname add` for a client hostname, `hostname remove` for an off one. The
  `hosts` row is left as it is and its registry row is made. `hostname status`
  does not do it for a row that is already active, and an adopted host has no
  stage that does: its registry row is written by hand. (A portal row
  attached as a custom hostname has its registry row from `host --portal`,
  the stage that made the row.)
- **A removal is never held up by the registry.** `hostname remove --apply`
  switches the `hosts` row off and deletes the custom hostname even when the
  registry cannot be read or written, or holds a row this stage does not
  write. The run then ends NO-GO and says which: an account that could not
  write it — run the same command again as one that can, and it finishes with
  a GO; or a registry row that is another tenant's or another role's — a
  second run changes nothing, look at both rows. The read-only run says the
  same in a `!` line and is not stopped by it.
  Do run it again: until then the registry still holds the name active.
  The app does not serve it meanwhile — a name that is active in the registry
  and off (or absent) in that tenant's own `hosts` table is refused, 421
  (`lib/frontDoor.js` `tenantEntry`, reason `host_not_in_tenant_list`), and
  the first tenant is not served from registry rows at all — but `check`
  shows the two tables differing and the name cannot go to another tenant.
- **An off row keeps its registry row**, `off`: the name stays that tenant's.
  No stage frees a name. To give a name to another tenant, delete its
  registry row by hand, as root, after its `hosts` row is off or gone.
- **A status changed in the SU db console** (step 5's undo, the firm hosts'
  procedures) does not reach the registry. `check` shows the difference.
- **`check`** compares every `hosts` row with its registry row: a ✓ line when
  all agree; a `!` line naming the rows that have none or differ; a ✗ and a
  NO-GO when a `hosts` row names a host that is another tenant's there. An
  account that cannot read the registry gets a `!` line saying it was not
  compared, and the verdict it would have had.
- **Mode `off` is a rollback for the first tenant only.** With
  `FRONT_DOOR_MODE` removed the app serves no other tenant by name: every
  request for another tenant's host is refused. Once a second tenant is
  live, "Everything back to before" takes that tenant down.

### Another host

Steps 5 → 6 → 7 → 8 with the new `<host>` — for another APP host. A name one
label under the app zone (`<label>.<app zone>`) skips 6 and 7: "The app zone's
wildcard", below, already covers it. `prove`
picks its proofs by the role of the host's active `hosts` row. For an app row
(and for the app's own host) it requires the origin to call the host `app`
(`host_kind`) and `/scripts.js` through the Worker to equal the app's own,
byte for byte.

A BRAND's public host whose website is hosted somewhere else, with only some
of its paths routed to the Worker, is the next section. A PORTAL host — a
hostname that serves the client portal and nothing else — is the one after
it; `prove` requires the origin to call such a host `portal`.

Putting a FIRM's public host (the whole hostname) behind the Worker is the
crossover: "The firm's own hosts (4lsg.com, www)", below, with its own
order. The `host` stage
writes app rows, a brand's public rows and portal rows, never a firm's
public row (`--public` without `--brand` is refused). `check` and `prove`
tell a firm's public row (no brand, no custom hostname id) from a brand's by
that row and judge it as a whole hostname; a brand's row keeps the path-route
proofs of the next section.

### The app zone's wildcard

The zone that holds the first app host (`4lsg.yisracase.com`) sends every name
one label under it to the Worker, so an app host there needs no Cloudflare
step of its own: once the origin knows the name it is served, and until then
it is refused. Set up by hand in the dashboard, 2026-12-24. What is on the
zone:

- **A proxied wildcard DNS record** (`*`). It was there already, as a Custom
  Domain record of the Worker that serves the product's own site on the apex
  and `www`. A Custom Domain answers its exact hostname only, so that record
  resolves every name and serves none: before the routes below, any other
  name answered 522.
- **Route `www.<app zone>/*` → the product site's Worker**, fail closed —
  created FIRST. A route runs before a Custom Domain of the same hostname, so
  without it the wildcard route would take `www` away from the product site.
  The most specific pattern wins.
- **Route `*.<app zone>/*` → `yc-front-door`**, fail closed. The apex is not
  matched by it.
- **The Cache Rule `front door: bypass`**, widened from "Hostname equals the
  first app host" to the expression
  `(ends_with(http.host, ".<app zone>") and http.host ne "www.<app zone>")`,
  Bypass cache. The product site (apex and `www`) stays cached.

Measured after (2026-12-24): `www` and the apex still serve the product site
(`cf-cache-status: HIT`); a name nobody registered answers the origin's 421
with `x-yc-refused: unknown-host`, `DYNAMIC`; `check` and `prove` read GO on
`4lsg.yisracase.com`, whose own Custom Domain is untouched, and `check` lists
both routes; a name TWO labels under the zone fails the TLS handshake —
Universal SSL covers the apex and one level, so an app host there is one
label deep, never deeper.

What follows from it:

- The origin's host list is the only gate for these names. A name the origin
  does not know is a 421 in every mode, as long as the host list is readable:
  in `accept` the gate fails open while the list has not loaded, and that now
  applies to any name under the zone.
- A label with its own DNS record goes where that record points, not to the
  Worker: `www`, the mail names, anything added later. Such a label must
  never be handed out as an app host.
- Every request for any name under the zone now runs the Worker and reaches
  the origin, where a 522 used to stop it at Cloudflare. They count against
  the plan's daily Worker requests, and the routes fail closed.
- `check --host <host>` lists both routes under the zone's Worker routes. The
  script counts a wildcard hostname's `/*` route naming the Worker as taking
  the whole host; no host covered by the wildcard ALONE exists yet, so its
  `check` and `prove` verdicts have not been seen on a real one.

- Undo: Workers Routes of the zone → delete `*.<app zone>/*`, then
  `www.<app zone>/*`, in that order; set the Cache Rule's expression back to
  Hostname equals `4lsg.yisracase.com`. Names other than the first app host
  answer 522 again.

### A brand's public host on someone else's site (path routes)

When it applies: the host belongs to a brand (`brands` row, active), the
brand's own website is served on that hostname by something else, and only
the paths the app answers are routed to the Worker — Worker ROUTES with path
patterns in the brand's zone. Every other path of the hostname never reaches
the Worker or the app. Below, `<host>` is that hostname and `<id>` the
brand's id. The zone must be a zone of `CLOUDFLARE_ACCOUNT_ID`: a route can
only name a Worker of the zone's own account, and `check` says "is not in the
configured account" when it is not. The script takes the zone to be the
host's last two labels (`www.brand.com` → `brand.com`); a host under a
three-label registrable domain (`brand.co.uk`) is looked for in the wrong
zone and `check` ends NO-GO on it. It reads the zone's route list as ONE page
of Cloudflare's answer — UNVERIFIED whether Cloudflare pages that list; a
route on a page that was not read is not seen by `check` or by `prove`'s
gate, and the keyless `401` in (e) is the backstop for it. Steps 1 to 4 (the
Worker, the secret, the mode) are done once and are not repeated here.

Before the row and before the routes, in Admin → Brands, the brand's row:

- **Browser-tab icon URL** (`favicon_url`) is set. The booking and manage
  pages take their tab icon from the brand; an older Worker in front of these
  paths may have swapped the icon in, and `yc-front-door` rewrites nothing.
- **Website** (`site_url`) is the brand's real site. The dead ends of these
  paths on the host send the visitor there.

And in the brand's zone (DNS → Records): the hostname's record is PROXIED
(the orange cloud). On a DNS-only record, or a hostname whose DNS is held
elsewhere, every Worker route is inert and all requests go straight to the
brand's own server. `check` and `prove` cannot read the record; `prove`
only infers it from the `cf-ray` header of an answer.

The routes — the script holds the same list (`PUBLIC_ROUTE_PATHS` in
`scripts/front-door/lib.js`), `check` requires every one of them, and
`routes --host <host>` creates the ones that are missing ((c)). The list is
every path the app serves on a public host (`landingAllowed` in
`routes/pageLanding.js`) except `/favicon.ico`, which stays the brand's own
site's; a test holds the two together, so a path added to the app without a
route here fails the suite.

| Route pattern | What it carries |
|---|---|
| `<host>/b/*` | booking pages |
| `<host>/book/*` | booking pages |
| `<host>/api/book/*` | the booking pages' own calls |
| `<host>/m` | the manage page with no token |
| `<host>/m/*` | manage pages |
| `<host>/api/m/*` | the manage pages' own calls |
| `<host>/api/manage-config` | the booking and manage pages' configuration |
| `<host>/u/*` | the email unsubscribe page, the one-click unsubscribe POST of a mail client and the page's own form POST |
| `<host>/c/*` | action links (CTA) and their answers |
| `<host>/t/*` | task links, their status badge and their two POSTs |
| `<host>/d/*` | decision links and their answers |
| `<host>/r/*` | short links |
| `<host>/v/*` | video pages |
| `<host>/api/v/*` | the video pages' own two calls |
| `<host>/p` | the page address with no slug |
| `<host>/p/*` | pages |
| `<host>/f/*` | form links (each answers with a redirect to the form page) |
| `<host>/forms/render.html*` | the form page — always asked with a query string |
| `<host>/forms/hooks/*` | the form page's per-form scripts |
| `<host>/api/ext/*` | the form page's own calls |
| `<host>/docReq*` | the document-request page — always asked with a query string |
| `<host>/api/public/docs/*` | the document-request page's list of what is needed |
| `<host>/api/public/get-upload-link` | the document-request page asks where to send a file (the file itself goes straight to storage, never through the host) |
| `<host>/api/public/upload-landed` | the document-request page reports one file sent |
| `<host>/api/public/upload-complete` | the document-request page reports the upload done |
| `<host>/theme.css` | the pages' stylesheet |
| `<host>/css/yc-forms.css` | the form page's stylesheet |
| `<host>/js/yc-forms.js` | the form page's script |
| `<host>/css/vendor/bootstrap-5.3.3.min.css` | the form page's vendored stylesheet — this one file, by its full name |
| `<host>/js/vendor/sweetalert2-11.26.25.all.min.js` | the form page's vendored script — this one file, by its full name |
| `<host>/api/readonly/front-door*` | the diagnostic route — for `prove` |

How Cloudflare reads a pattern (its Routes page, read 2026-12-09): the only
operator is `*`, at the start of the hostname or the end of the path; the
path is case sensitive; and a pattern is matched against the WHOLE URL, the
query string included. So an exact pattern — `<host>/m`, `<host>/p`,
`<host>/api/manage-config`, `<host>/theme.css`, `<host>/css/yc-forms.css`,
`<host>/js/yc-forms.js`, the two vendored files — covers that exact URL only; the same path with a
`?query` is the brand's own site's (the pages do not ask them that way: no
page of the app names one of those files with a query string). The form page
is the opposite case: `/f/<key>` redirects to `/forms/render.html?form_key=…`,
never to the bare path, so its route ends in `*`; and the diagnostic route
ends in `*` because `prove` asks it with a query string. The two vendored
files are routed each by its FULL NAME, never as a folder: `<host>/js/vendor/*`
would hand every file a tenant's own site keeps under `/js/vendor/` to the
app, which answers them with a redirect, the moment the route is saved.

**When a vendored file gets a new version (a new file name)** the list
changes, and the order matters: the new name's route and Cache Rule clause
must exist on EVERY brand host BEFORE the deploy that serves the new name,
or the forms on brand hosts lose that file.

1. The slice that renames the file adds the new exact route to
   `PUBLIC_ROUTE_PATHS` (the test that holds the list to the allowlist fails
   until it does, and says this).
2. Before that slice deploys, for each brand host on path routes: save the
   zone's new Cache Rule expression (b), then
   `node scripts/frontDoor.js routes --host <host> --apply`. The stage works
   beside the old name's route (a `!` line "for a vendored file the list no
   longer names") and creates the new one.
3. Deploy. Pages already open still ask for the old name; its route is
   still there.
4. Afterwards delete the old name's route by hand (dashboard, the zone →
   Workers Routes) and take its clause out of the Cache Rule by saving the
   printed expression. Between 2 and 4 `check --host <host>` ends NO-GO with
   a ✗ "route sending more of `<host>` to the Worker … hands pages of the
   brand's own site to the app. Delete it" naming the old route: expected,
   and it clears with the delete. `prove` does not read that line.

Never a bare letter with a `*`: `<host>/m*` takes every path that begins with
`/m` — `/media…`, `/mediation…` — away from the brand's own site, `<host>/p*`
takes `/pricing…`, `<host>/c*` takes `/contact`. Every prefix in the list is
a folder (`/m/`, `/p/`, `/c/` …).

**What this takes from the brand's own site, and what cannot work there**

- Routed means TAKEN: on `<host>` the brand's own site no longer answers
  anything under `/b/`, `/book/`, `/m/`, `/u/`, `/c/`, `/t/`, `/d/`, `/r/`,
  `/v/`, `/p/`, `/f/`, `/forms/hooks/`,
  `/api/book/`, `/api/m/`, `/api/v/`, `/api/ext/`, `/api/public/docs/`, nor the exact paths `/m`,
  `/p`, `/api/manage-config`, `/api/public/get-upload-link`,
  `/api/public/upload-landed`, `/api/public/upload-complete`, `/theme.css`, `/css/yc-forms.css`,
  `/js/yc-forms.js`, `/css/vendor/bootstrap-5.3.3.min.css`,
  `/js/vendor/sweetalert2-11.26.25.all.min.js`, nor anything that begins with `/forms/render.html`, `/docReq` or
  `/api/readonly/front-door`. A site that has a page or a file of its own at
  one of those addresses (a WordPress theme at `/theme.css`, a section named
  `/p/…` or `/c/…`) loses it the moment the route is saved. Look at the
  brand's site for each before (c), not after.
- A page at the ROOT of the hostname cannot work. A page of the app with a
  root slug (`<host>/<slug>`) and an address bound in Host routes
  (`host_routes`) are answered by the app only where the app has the whole
  hostname. On a path-routed host those addresses belong to the brand's own
  site and never reach the app; such a page is reachable as `<host>/p/<slug>`.
- The alternative for a tenant whose site we do not control, or whose site
  already uses one of the addresses above: a hostname of its own for the
  links (`links.<the brand's domain>`, `go.<the brand's domain>`), handed WHOLE to the app — "The
  firm's own hosts" shape (one route `<host>/*`) or "A client's own hostname
  (Cloudflare for SaaS)" when the zone is not in our account. Nothing of the
  brand's site is taken, and root slugs and Host routes work there.

**(a) The row — `host --public --brand`**

```
node scripts/frontDoor.js host --public --brand <id> --host <host> --allow-other-zone
node scripts/frontDoor.js host --public --brand <id> --apply --host <host> --allow-other-zone
```

The read-only run says exactly what `--apply` inserts — role `public`,
active, the brand by id and name, primary or not, no redirect — and refuses
what `--apply` refuses: a brand that does not exist or is not active; a name
that is already an app row, the firm's public row, another brand's row, or
this brand's row switched off. A name that is already this brand's active
public row is a GO that writes nothing. `--allow-other-zone` is needed
because a brand's own domain is not under `FRONT_DOOR_APP_ZONE`.

The row is the brand's PRIMARY when the brand has no other active public
row, and not primary otherwise. Primary matters at once: within 60 s the
brand's client links are minted on `https://<host>` unless
`brands.public_url` names another base. Insert the row only when links on
that host already work (an older Worker serves these paths) or just before
(c).

- GO. Wait a minute before (c): each instance reads the host list every 60 s.
- NO-GO "was being inserted by another run at the same moment": two runs
  met. Nothing was written by this one; run it again.
- Undo — once the routes name `yc-front-door` (c), only AFTER (c)'s undo: a
  routed host without an active row is refused, 421, within 60 s, and the
  booking and manage links on it with it. SU db console,
  `UPDATE hosts SET status = 'off' WHERE hostname = '<host>' AND role = 'public'`.
  Within 60 s the brand's links are minted where they were without the row:
  `brands.public_url`, else another active public host of the brand, else
  the firm's public URL. After that the stage REFUSES the name; to bring it
  back set the row active the same way and run the read-only command — it
  must answer "is an active public host … already".

**(b) (by hand) The Cache Rule — before the routes**

In the BRAND's zone: Caching → **Cache Rules** → **Create rule** (or the
existing rule → **Edit**), rule name `front door: bypass`, **Edit
expression**, and this expression. It is generated from the route list —
`node scripts/frontDoor.js routes --host <host>` prints it with the hostname
filled in, on a line of its own, and a test holds this copy to it:

```
(http.host eq "<host>" and (starts_with(http.request.uri.path, "/b/") or starts_with(http.request.uri.path, "/book/") or starts_with(http.request.uri.path, "/api/book/") or http.request.uri.path eq "/m" or starts_with(http.request.uri.path, "/m/") or starts_with(http.request.uri.path, "/api/m/") or http.request.uri.path eq "/api/manage-config" or starts_with(http.request.uri.path, "/u/") or starts_with(http.request.uri.path, "/c/") or starts_with(http.request.uri.path, "/t/") or starts_with(http.request.uri.path, "/d/") or starts_with(http.request.uri.path, "/r/") or starts_with(http.request.uri.path, "/v/") or starts_with(http.request.uri.path, "/api/v/") or http.request.uri.path eq "/p" or starts_with(http.request.uri.path, "/p/") or starts_with(http.request.uri.path, "/f/") or starts_with(http.request.uri.path, "/forms/render.html") or starts_with(http.request.uri.path, "/forms/hooks/") or starts_with(http.request.uri.path, "/api/ext/") or starts_with(http.request.uri.path, "/docReq") or starts_with(http.request.uri.path, "/api/public/docs/") or http.request.uri.path eq "/api/public/get-upload-link" or http.request.uri.path eq "/api/public/upload-landed" or http.request.uri.path eq "/api/public/upload-complete" or http.request.uri.path eq "/theme.css" or http.request.uri.path eq "/css/yc-forms.css" or http.request.uri.path eq "/js/yc-forms.js" or http.request.uri.path eq "/css/vendor/bootstrap-5.3.3.min.css" or http.request.uri.path eq "/js/vendor/sweetalert2-11.26.25.all.min.js" or starts_with(http.request.uri.path, "/api/readonly/front-door")))
```

then Cache eligibility → **Bypass cache** → **Deploy** (**Save** on an
existing rule). The WHOLE expression replaces the old one: a rule saved from
an earlier, shorter list leaves the newer paths to Cloudflare's cache. The
hostname AND the routed paths, not the hostname alone as in step 6: a
hostname-wide rule would switch Cloudflare's cache off for the brand's own
pages too, which are not ours to slow down. The clause of an exact route
(`eq`) is on the path without its query string, so it is a little wider than
the route, never narrower.

What `prove` shows of the rule: very little. It asks `/api/manage-config`
twice, `/theme.css` twice and the unsubscribe page of a token that does not
exist twice, and a `cf-cache-status` of `HIT` on any of them is a NO-GO —
but that catches a MISSING ROUTE with the brand's own answer in Cloudflare's
cache, not a missing clause. `prove` does NOT show that the saved rule holds
the static-file clauses or the `/u/` clause: once a route exists the Worker
fetches the app with `cache: 'no-store'` (`cloudflare/front-door/src/handler.js`),
so `cf-cache-status` reads the same with the clause and without it. The only
proof of the rule is the saved expression: read it back in the dashboard
against the block above (`routes --host <host>` prints the one to compare
with), every clause. No clause is optional:
without its route the brand's own site answers the path and Cloudflare stores
that answer (seen on a brand's host 2026-12-19 for `/u/<token>`: `404`,
`cf-cache-status: HIT`), so a rule that leaves a path out can serve a stored
page in place of the app's.

- Undo: delete the rule (or save the earlier expression back).

**(c) The routes — `routes --host`**

```
node scripts/frontDoor.js routes --host <host>
node scripts/frontDoor.js routes --host <host> --apply
```

The read-only run needs the wrangler login and the database, as `check`
does. It prints the expected routes that already name `yc-front-door`, the
ones that do not exist, and the whole Cache Rule expression of (b); it sends
nothing that changes anything. `--apply` needs the API token besides
(`FRONT_DOOR_CF_API_TOKEN`, else `CF_FULL_ACCESS_TOKEN`; "Workers Routes:
Edit" on the brand's zone) and a clean checkout of a landed commit. It
creates the MISSING routes, one call each, each to `yc-front-door` and asked
for fail closed, reads the zone's routes again and judges what it reads. It
never edits a route and never deletes one, and it does not touch the Cache
Rule — save (b) first.

It refuses, before anything is asked of Cloudflare, a name that is not an
active public row of a brand: no row, a row that is off, an app host, a
portal host, the firm's own public host (one route `<host>/*`), a client's
own hostname. And from Cloudflare's lists: a zone that is not in the
configured account (the answer's own account id is compared, not the
request's filter), a list of routes or of Custom Domains that says it holds
more than it returned (a part of a list is not read as the list — `check`
and `prove` treat it the same way), a hostname that is a Custom Domain of
`yc-front-door`, a
route that sends more of the hostname to `yc-front-door` than the list, and
an expected pattern that names another Worker or none — each is put right by
hand first (`check --host <host>` marks them ✗). One extra route of ours is
worked beside, with a `!` line: the exact route of a vendored file's old
name ("When a vendored file gets a new version", above).

- GO "CHECK passed, nothing written. --apply will create N route(s) …" →
  save the Cache Rule expression, then the `--apply` line it names.
- GO "N route(s) created; all … expected routes of `<host>` name
  yc-front-door" → (d).
- A `!` line "Cloudflare did not state the failure mode of N route(s) …", on
  any run and above a GO or a NO-GO alike: for those routes of ours the list
  read last carries no failure mode, and no create answer of this run said
  `fail closed` — routes of an earlier run and one whose answer was lost
  included. Open each once in the dashboard (below) and read it.
- GO "… nothing to create" / "nothing was written": every route is there.
  Run again at any time; it writes only what is missing.
- NO-GO "… of the … expected routes of `<host>` still do not exist … Run …
  again": a call failed part-way (the line says which and why). What was
  created stays; the same command creates the rest. The same reason twice in
  a row means the API refuses the request itself, not a passing fault: stop
  and create the routes in the dashboard (below).
- NO-GO "… FAIL OPEN": Cloudflare reports a route of ours as failing open.
  Set it to "Fail closed (block)" in the dashboard; the stage edits no route.
- NO-GO "Cloudflare refused the API token": the token is not live or lacks
  "Workers Routes: Edit" on the zone. Nothing of the token is printed.

The route list reports the failure mode, and every route the stage created
on its first real run (the first brand host, 2026-12-20) read back fail
closed. UNVERIFIED still: whether that is the create call honouring the
field in its body or Cloudflare's own default for a new route — the read
back cannot tell the two apart. The call
and its answer are documented (developers.cloudflare.com, changelog
"Fixed and documented Workers Routes and Secrets API", 2025-04-15, read
2026-12-20: a route's result carries `request_limit_fail_open`); whether the
field can be SET there is not said. That is why the stage believes only what
it reads back, and says so with the `!` line when Cloudflare does not tell.

By hand, when the stage cannot be used (no API token, a zone the token does
not hold): Cloudflare dashboard → **Workers & Pages** → `yc-front-door` →
**Settings** → **Domains & Routes** → **Add** → **Route** → zone: the
brand's zone; one route for each pattern of the table above, Worker
`yc-front-door`, failure mode fail closed. The same dialog is on the zone's
own **Workers Routes** page (**Add route**): Route, Worker, and a folded
**Request limit failure mode** with "Fail closed (block)" and "Fail open
(proceed)" — "Fail closed (block)" was the one already chosen when a route
was added by hand (2026-12-19); unfold it and read it before **Save**.

Why fail closed, and what `check` and `prove` cannot see: Cloudflare's
Workers limits page (read 2026-12-09) gives a Free-plan account "a daily
request limit of 100,000 requests, resetting at midnight UTC", and two things
a route can do past it — fail open, "Bypasses the Worker. Requests behave as
if no Worker is configured.", or fail closed, "Returns a Cloudflare `1027`
error page. Use this for security-critical Workers." — set per route ("You
can configure the fail mode by toggling the corresponding route"). The page
does not say which one a new route gets. On a public host "as if no Worker is
configured" means the brand's own site answers the path. `check` and `prove`
do not read a route's failure mode: with a fail-open diagnostic route and the
account past its limit, `prove`'s requests carrying the session key would go
to the brand's site. Do not run `prove` on a day the account is near its
daily limit.

Routes, never a Custom Domain of `yc-front-door`, and never `<host>/*`:
either hands the whole
hostname — the brand's own site — to the Worker and so to the app. `check`
marks both ✗, and any other route of the hostname that names `yc-front-door`
and is not in the list; `routes` refuses to work beside them (a vendored
file's old exact route aside). A Custom Domain of ANOTHER Worker is not
one of them: it is the brand's own site, served by a Worker (the first
brand host is built so). A route takes precedence over a Custom Domain on
the same hostname (Cloudflare's Workers → Routes page says so, and the
first brand host has run that way since its first route), so the listed
paths go to `yc-front-door` and every other path stays the site's; `check`
prints it without a mark and `routes` names it on a `·` line and works
beside it.

When an older Worker already holds routes for these paths (these edits are
by hand; `routes` refuses while an EXPECTED pattern names the older Worker,
and only then — an older `<host>/m*` gets a `!` line and the stage goes on):

- a route whose pattern is in the list: do not delete and re-add — edit
  it in place (the zone → Workers Routes → the route → Edit; wording by
  intent) and change its Worker to `yc-front-door`;
- an older `<host>/m*` is not in the list: DELETE it; `routes --apply` then
  adds `<host>/m` and `<host>/m/*`. Until it is deleted `check` shows it as a
  `!` "route overlapping an expected path";
- everything the older Worker never had is created by `routes --apply`.

Between the first and the last edit `check --host <host>` ends NO-GO with a
✗ "route covering `<host>`" line that lists the expected routes still naming
the older Worker; that is expected, and it clears when the last one is
repointed. Routes of the hostname that are neither `yc-front-door`'s nor in
the list are the brand's own and are listed without a mark.

- Undo: by hand, in the dashboard — the stage deletes nothing. For each
  route, change its Worker back to the older one in the same dialog (and put
  its `/m*` back in place of `/m` and `/m/*`) — or delete the route, after
  which the brand's own site answers that path.
  DELETING A ROUTE KILLS EVERY LINK OF THAT KIND ALREADY SENT ON THE HOST:
  the link in a client's mailbox or text message still names `<host>`, and
  from then on the brand's own site answers it — a 404 at best. The links
  are not minted again.
  `<host>/u/*` above all: while the brand's "Unsubscribe links" switch is on
  (Config → Brands; `brands.unsub_own_host`), the brand's marketing
  unsubscribe links are minted on its own host (since BR14b), so deleting
  that route kills every unsubscribe link in the brand's sent mail. Switch
  it OFF FIRST — new mail then carries the firm's host — and only then
  touch the route. The switch is also the immediate remedy whenever `/u/`
  on the host stops reaching the app for any reason: it stops new dead
  links at once; the ones already sent stay dead until the route is back.

**(d) `check --host <host>`**

```
node scripts/frontDoor.js check --host <host>
```

For a public row `check` says itself whether the routes are right (N is the
length of the list above):

- ✓ "expected routes of `<host>`: all N name yc-front-door", and GO
  "all N of its expected routes name the Worker" → (e).
- GO "K of its N expected routes do not exist: …" names exactly the missing
  ones and `routes --host <host>` as the next command → (c), then `check`
  again. It never points at `prove` while one is missing.
- NO-GO with a ✗: expected routes still naming another Worker (repoint);
  a route or a Custom Domain that sends more of the hostname to
  `yc-front-door` than the list (delete it); the routes or the Custom
  Domains "NOT READ" — for a public host an answer that was not read could
  hide the whole hostname going to a Worker, so it is a NO-GO, not a `!`.

It asks the host for the diagnostic path without a key instead of
`/api/version` (which is the brand's own site here): `401` is the app's key
gate, so the path reaches the app.

**(e) `prove --host <host>`**

```
export YC_SESSION_KEY=…          # a session key holding sql.ro
node scripts/frontDoor.js prove --host <host>
```

On a public host a path that is not routed is answered by somebody else's
server, so before ANY request carries the session key `prove` (it needs the
wrangler login for this, as `check` does) reads the zone's routes from
Cloudflare and requires a route of the hostname that covers the diagnostic
path and names `yc-front-door`, and NO route that names anything else, or
nothing, and might take a request for that path — judged widely on purpose:
any scheme, a wildcard hostname, the bare host, a prefix of the path
(`<host>/*`, `<host>/api/*`) and anything that begins with it
(`<host>/api/readonly/front-door/*`). Then it asks the path WITHOUT a key,
once over IPv4 and once over IPv6, and requires the answer to be OUR app's key gate reached through
Cloudflare — all four of: status `401`; a `cf-ray` header; `Cache-Control`
`no-store, no-transform` (what the route sets on every answer; case and
spaces aside); and the app's own JSON body for a missing key, nothing more
in it. A `401` alone proves nothing: the routes do not show the hostname is
proxied, and a site behind a login answers `401` on every path. If either
step fails it ends NO-GO, naming the part that differed, "No request
carrying the session key was sent."

The two address families are two roads to the host, each with its own DNS
record, so the keyless question is asked over each by name before anything
carries the key. A family this machine has no road to the host over (no
network or address of that family, no name) is "untested" and is left out;
any other failure — a timeout, a reset, a TLS error — is NO-GO, like a
wrong answer. A family that ANSWERS as anything but the app's
key gate ends the stage at once, NO-GO, whatever the other one said. At
least one must pass. After that every request with the key to the public
host names a family that passed — the first of them for the headline, the
uploads and the query forms; its own for each family's client-address proof
— and the one function that sends the key refuses a request to the host
that names no family, or one that did not pass. What this does not see:
each request resolves the name again, so a DNS record changed DURING a run
is not noticed; and the keyless answer shows our app answered, not that
nothing else sits in the path in front of it. After that, through a public host the
key goes only to `/api/readonly/front-door` exactly as written, with or
without a query string — one function in the script sends every request
that carries the key and refuses any other path.

A brand whose own site is itself a Worker on `<host>/*` (or on a wildcard
hostname) is refused by that rule: `prove` cannot be run on such a host
while that route stands.

Then it requires what step 8 requires of an app host, with these
differences: the origin must call the host `public`; the cache is judged on
`/api/manage-config` asked twice (`cf-cache-status` absent, `BYPASS` or
`DYNAMIC`, and `200` both times), with no comparison against the direct
path; the unsubscribe page is asked twice without a key for a token that
does not exist (`/u/` and 22 letters `A`) and must be the app's own page
both times — `200`, `X-Robots-Tag` with `noindex`, `Cache-Control` with
`no-store`, the page's own heading "Email preferences" — and not from
Cloudflare's cache; `/theme.css` is asked twice without a key and must be
`200` with `Content-Type` `text/css` both times, and not from Cloudflare's
cache (it is not compared byte for byte with the app's own copy); the
redirect check (`/p`) and the `/scripts.js` checks are not run —
one "NOT tested" line each says so; of the path forms it prints, the four
that are not the diagnostic path as written (`//…`, `/a/../`, `/%2e%2e/`,
`%66`) are "not sent".

- GO → (f).
- NO-GO "No request carrying the session key was sent": the line says which
  — the routes were not read, no `yc-front-door` route covers the
  diagnostic path, a route that is not `yc-front-door`'s might take it, or
  the keyless answer was not the app's key gate through Cloudflare (no
  `cf-ray`: the DNS record is not proxied)
  (a route seconds old, the Worker without its secret, a row under a minute
  old). Put that right; nothing was disclosed.
- NO-GO `host_kind`: the app does not know the host as public yet (the row,
  (a)). `cache`: (b). `manage-config`: that route. `unsubscribe`: the route
  `<host>/u/*` (the brand's own site answered). `unsubscribe cache`: an answer for `/u/` came
  from Cloudflare's cache — (b), the `/u/` clause, and the route. `static file`:
  `/theme.css` was not `200` `text/css` twice — the route `<host>/theme.css`
  is missing and the brand's own site answered ((c)). `static file cache`: an
  answer for `/theme.css` came from Cloudflare's cache — the route is
  missing, or an answer of the brand's own site stored before the route is
  still served: `check --host <host>` for the route, then the saved rule
  against the expression of (b). `from_front_door`: step
  3. `path %2F` "must end in *": the diagnostic route lacks its `*`. On
  any NO-GO that is not this machine's network, put the routes back ((c)'s
  undo) before finding out why.

The `/theme.css` proof is weaker than it looks, twice over. A brand's site
that has a `/theme.css` of its own answering `200` `text/css` passes it with
the route MISSING — `check --host <host>`, which reads the routes, is what
shows the route. And it says nothing of the Cache Rule's static-file clauses
((b), "What `prove` shows of the rule").

What `prove` does not test there: it asks four paths — the diagnostic
route, `/api/manage-config`, `/u/<a token that does not exist>` and
`/theme.css` — and every other route of the list is never asked; its last
"NOT tested here" line names them, from the list. `check` shows those routes
exist, not that they work: booking and manage pages and their calls, the
link pages (`/c/`, `/t/`, `/d/`, `/r/`, `/v/` and `/api/v/`), pages and
forms (`/p`, `/f/`, the form page, its scripts and `/api/ext/`), and the
other static files. Also untested: a POST to `/u/<token>` — whether the
brand's zone (its WAF, Bot Fight Mode) passes a mail client's one-click
unsubscribe POST untouched: send one POST to a token that does not exist
and require the app's empty `200`, not a challenge page, before any
unsubscribe link is minted on the host (done by hand on the first routed
brand host, 2026-12-19, from one machine: `200`, empty, the app's headers;
a mail provider's own servers were not the sender) — and the same question
for every other POST the pages make (a form's submit to `/api/ext/`, a
booking, a `/c/` or `/d/` answer); a page as a browser shows it; a
redirect; anything of the brand's own site.

**(f) (by hand) One link of each kind**

Open one booking link and one manage link of the brand on `https://<host>`
in a browser, and one link of each other kind the brand sends — a form
(`/f/<key>`: the page must be styled, which shows the five static routes),
a page (`/p/<slug>`), a short link, an action or decision link, a video
page — and book, submit or change nothing that is not a test. That is the
proof of the routes `prove` does not ask.

The diagnostic route stays: it is in the list `check` requires. What
it exposes: any request the front door passes on for that path gets the app's key gate — `401`
without a key; a session key holding `sql.ro` unlocks the answer. If it is deleted, `check --host <host>` reports it missing
and `prove --host <host>` refuses before the session key is sent anywhere.

### A portal host

When it applies: a hostname of ours is to serve the CLIENT PORTAL and
nothing else — a brand's portal (`brands` row, active) or the firm's own.
The portal keeps the client's login token in the browser, and whatever
answers ANY path of that origin can read it, so the WHOLE hostname goes to
the Worker and the app answers only the portal there
(`routes/pageLanding.js`): `/portal`, `/portal/`, one file of `/portal/`,
`/api/portal/…`, `/favicon.ico`; `/` is a 302 to `/portal/`; a short link
(`/r/…`) or a migrated public path is a 302 to the brand's public host, else
the firm's; everything else is a 404. Below, `<host>` is the hostname and
`<id>` the brand's id. The portal goes on answering on the app host as
before; a login belongs to the origin it was made on.

The order is the point: the ROW, then the Cache Rule, then the Custom Domain
or the route. In `accept` the app refuses (421) any host the Worker sends
that it does not know — and an instance that could not load its host list
serves the STAFF app instead — so a hostname routed before its row is
known answers 421, or as the staff app on the origin meant for clients. For the same
reason the undo runs the other way: routing off first, the row after.

Steps 1 to 4 (the Worker, the secret, the mode) are done once and are not
repeated here. For a Custom Domain or a route the zone of `<host>` must be a
zone of `CLOUDFLARE_ACCOUNT_ID`; the script takes it to be the host's last two
labels, as in the section above, and reads the zone's route list as one page
(UNVERIFIED whether Cloudflare pages it). A hostname whose zone is NOT in
that account — a firm's own domain, `portal.their-firm.com` — can take
neither: it is attached as a custom hostname, the third way of (c), and for
it (b) is skipped and (d) and (e) read differently (each says how, below).

**Before the row**

A portal host answers 404 to every site-relative URL that is not the
portal's. Three places hold URLs the portal shows a client; look at each
before the row exists, and fix what is found there — nothing here is checked
by the script:

- The portal cards' links (with a session key):

  ```
  SELECT id, card_key, link_url FROM portal_cards
   WHERE active = 1 AND link_url LIKE '/%' AND link_url NOT LIKE '/portal/%'
  ```

  Of what comes back, a short link (`/r/<slug>`) and a migrated public path
  (`/p…`, `/f/…`, `/b/…`, `/book/…`, `/m…`, `/v/…`, `/t/…`, `/d/…`, `/c/…`,
  `/u/…`, `/forms/render.html?ext=1`) work: the portal host sends them to
  the public host. Any other row is a dead link on a portal host — make it
  an absolute `https://` URL.
- The portal's branding settings — `portal_logo_url`, `portal_favicon_url`,
  `portal_logo_href`, and `fe-firm_logo_url`, which the first two fall back
  to (`GET /api/readonly/settings` with a session key). A
  logo or favicon that is site-relative and not under `/portal/` is a broken
  image there; a site-relative logo link is a 404, or a redirect to the
  public host when it is a short link or a migrated path.
- For a brand's portal, the brand's own logo and browser-tab icon
  (`logo_url`, `favicon_url`; Admin → Brands): the same rule.

And for a route (not for a Custom Domain, which makes its own record): the
hostname's DNS record in the zone is PROXIED. `check` and `prove` cannot
read the record; `prove` infers it from the `cf-ray` header of an answer.

**(a) The row — `host --portal`**

```
node scripts/frontDoor.js host --portal --brand <id> --host <host>            # a brand's portal
node scripts/frontDoor.js host --portal --host <host>                         # the firm's own
node scripts/frontDoor.js host --portal [--brand <id>] --apply --host <host>
```

Add `--allow-other-zone` when `<host>` is not under `FRONT_DOOR_APP_ZONE`
(a brand's own domain). The read-only run says exactly what `--apply`
inserts — role `portal`, active, the brand by id and name or "the firm's (no
brand)", not primary, no redirect — and refuses what `--apply` refuses: a
brand that does not exist or is not active; a name that is already a row of
another role (a host has one role); a portal row of another owner (a brand's
asked for the firm, the firm's asked for a brand, another brand's); a portal
row switched off; that owner's active portal row with `is_primary` or
`redirect_to_primary` set — a row made by hand, not the row this stage
writes. A name that is already that owner's active portal row, with both
at 0, is a GO that writes nothing. `--portal` with `--public` is refused.

Until the hostname is routed the row changes nothing a client sees.

- GO. Wait a minute before (c): each instance reads the host list every 60 s.
  The GO's `Next:` names the Cache Rule and the Custom Domain or route. For
  a hostname outside the platform domain it goes on `— or, when the zone of
  <host> is not in the platform's Cloudflare account: … hostname add --host
  <host> --adopt`: the third way of (c), for which (b) is skipped. Run again
  on a row that is attached already (it holds a custom hostname id), the
  `Next:` is `hostname status --host <host>` and names no Cache Rule, Custom
  Domain or route.
- NO-GO "was being inserted by another run at the same moment": two runs
  met. Nothing was written by this one; run it again.
- Undo — only AFTER (c)'s undo: SU db console,
  `UPDATE hosts SET status = 'off' WHERE hostname = '<host>' AND role = 'portal'`.
  After that the stage REFUSES the name; to bring it back set the row active
  the same way and run the read-only command — it must answer "is an active
  portal host … already".

**(b) (by hand) The Cache Rule — before (c)**

Step 6 as written, in the zone of `<host>`, with the hostname `<host>`: the
whole hostname is ours, so the rule is hostname-wide.

While the hostname has no DNS record yet (a Custom Domain makes it in (c))
the dashboard answers **Deploy** with a dialog, "This rule may not apply to
your traffic": choose **Ignore and deploy rule anyway** there. Leaving the
dialog any other way saves nothing — read the rule back in the list, Active,
before (c) (first run, 2026-12-19).

- Verify: `prove` reads `cf-cache-status` on `/portal/portal.js` — a `.js`
  file is what Cloudflare caches unasked.
- Undo: delete the rule.

NOT for a hostname attached as a custom hostname (the third way of (c)):
no rule is made in the tenant's zone, and nobody of ours can make one there.
The tenant's record is DNS only, so the request enters Cloudflare on the
PLATFORM zone and that zone's settings apply. The rule that covers it is the
platform zone's own, made once — **All incoming requests** → **Bypass
cache** ("A client's own hostname (Cloudflare for SaaS)", "Once: the
platform zone", step 5). `prove` asks `/portal/portal.js` twice through the
host there too, and a `cache` NO-GO names that rule. That a zone's Cache
Rule applies to a custom hostname's requests is UNVERIFIED for a file
Cloudflare caches by extension: the JSON answer read on the firm's names
(`DYNAMIC`, 2026-12-19) is not cached unasked, a `.js` file is — the first
`prove` of such a portal host is what shows it.

**(c) (by hand) The Custom Domain, or the route `<host>/*` — or, for a zone that is not ours, a custom hostname**

Step 7 as written: either **Add** → **Custom Domain** → `<host>` (Cloudflare
makes the DNS record and the certificate), or **Add** → **Route** →
`<host>/*` with a proxied DNS record of the hostname. One of the two, for
the whole hostname:

- never path routes (`<host>/portal/*`, `<host>/api/*`): every path they
  leave out is answered by whatever the DNS record names, on the origin that
  holds the client's login. `check` lists them with a `!` and does not count
  the host as routed; `prove` refuses;
- a route is set to fail closed, as in the section above (the dashboard's
  wording for the choice is UNVERIFIED): failing open "as if no Worker is
  configured" hands the origin to whatever the record names once the
  account is past its daily limit. What a Custom Domain does past that limit
  is UNVERIFIED.

- Undo: the same page → the Custom Domain or the route → delete. Do this
  BEFORE switching the row off.

The Custom Domain as the dashboard had it on the first run (2026-12-19):
**Add** → **Custom Domain** opens a dialog that takes the whole hostname in
one field and closes without a message when Cloudflare accepts it. Do not
look the name up (`dig`, `curl`, `check`) BEFORE the Custom Domain exists: a
resolver that was told "no such name" keeps that answer for the zone's
negative TTL (30 minutes on a Cloudflare zone), and for that long `check`
prints a `!` "no answer" and `prove` ends NO-GO "did not answer … ENOTFOUND",
sending nothing with the key, from that machine only. `dig @1.1.1.1 <host>`
shows whether the name exists; `prove` runs once this machine's own resolver
answers it.

**(c), the third way: the hostname's zone is not in the platform's account — attach it as a custom hostname**

When it applies: `<host>` is under a domain whose zone is in another
Cloudflare account, or at another DNS host altogether — a firm's own domain
(`portal.their-firm.com`). No Custom Domain and no route of ours can name
it. The name is then a **custom hostname on the platform zone**, as a
client's own hostname is ("A client's own hostname (Cloudflare for SaaS)"):
that section's "Once: the platform zone" must be done (`node
scripts/frontDoor.js platform` reads GO), and the stages below use its API
token (`FRONT_DOOR_CF_API_TOKEN`). Rehearsed against the stand-in API
(`stubRun.js`, step 15b), and run against the real accounts on the firm's
own portal host (2026-12-30): attached, the certificate issued by HTTP
validation about a minute after the record was added, `check` and the
keyless `prove` GO over IPv4 and IPv6. `hostname release` of a portal row
has not been run for real.

The row is the portal row of (a), made with `--allow-other-zone`. It is
ATTACHED as it stands — the same two columns an adopted public host gets,
the custom hostname id and the adoption mark (`cf_custom_hostname_id`,
`cf_adopted_at`); role, status, brand and every other column are not
written. There is no second kind of portal row and no flag for it: the row
says what the host is. What differs from adopting a public host: a portal
row has NO road of its own (no Cloud Run domain mapping), so gcloud is not
asked for one and nothing serves the name until the tenant's record exists.

1. Attach it:

   ```
   node scripts/frontDoor.js hostname add --host <host> --adopt [--dcv txt]            # read-only
   node scripts/frontDoor.js hostname add --host <host> --adopt [--dcv txt] --apply
   ```

   - Read-only GO: `CHECK passed, nothing written. --apply will: create the
     custom hostname at Cloudflare …; write Cloudflare's id and the adoption
     mark into the ACTIVE portal row (id N) and nothing else of it … Nothing
     serves <host> until the tenant ADDS one DNS record …`.
   - `--apply` GO: `<host> is ATTACHED at Cloudflare (custom hostname …) and
     its portal row is what it was but for that id and the adoption mark …
     Nothing serves the name until the tenant's DNS record points at the
     platform.` ONE `POST …/custom_hostnames`, then one statement on the row.
     Run again it posts nothing twice and writes nothing.
   - NO-GO `has no hosts row — --adopt attaches a row that EXISTS`: (a) first.
   - NO-GO `is a portal row with status '…', not active`: the row was
     switched off; set it active by hand ((a)'s undo, reversed) first.
   - The stage asks Cloudflare, by name and for the configured account,
     about EVERY suffix of the name that has two labels or more, the name
     itself first (`portal.their-firm.com`, then `their-firm.com`): a zone
     may be three labels deep. The ✓ line names the suffixes it asked.
   - NO-GO `is under <zone>, a zone of the platform's own Cloudflare
     account`: one of those suffixes IS a zone of ours, whatever its status
     — use the Custom Domain or the route above. The line also says when
     the name already is a Custom Domain or has a whole-host route of the
     Worker.
   - NO-GO `whether the zone of <host> is in the platform's own Cloudflare
     account was not shown`: one of those questions was not answered (the
     wrangler login, the zone list), or Cloudflare RETURNED the zone without
     saying it is this account's — another account's id in the answer, or
     none. Only an empty answer to every question counts as "not ours". Put
     the read right and run it again.
   - NO-GO `is a portal row, and --apex is for a public host`: a portal host
     is never a zone's apex here.
   - A plain `hostname add` (no `--adopt`) of a portal row is refused and
     names `--adopt`: without it the stage writes a PUBLIC row, born pending.
   - The refusals of every client hostname hold too: the app in mode `off`,
     the platform zone not in order, a name under the platform zone or the
     app zone, the API token.

2. (the tenant, at whoever runs their DNS) ONE record, ADDED — there is no
   present record to replace:

   ```
   <host>  CNAME  hosts.<pz>        DNS only, where the tenant's DNS is at Cloudflare
   ```

   `<pz>` is the platform zone; `hostname add` and `hostname status` print
   the line whole. DNS only (grey) at Cloudflare: proxied, the tenant's own
   zone settings would run first. With HTTP validation (the default) the
   certificate is issued only AFTER the record exists, so `https://<host>`
   fails for the minutes in between — nothing is interrupted, because
   nothing was served on the name before. With `--dcv txt` in step 1,
   `hostname status` prints the `_acme-challenge.<host>  TXT` records first;
   the tenant creates those, the certificate is issued, and the CNAME is
   added after, so the certificate is there when the name first resolves
   (issued by TXT ahead of the record on three public names, 2026-12-17 and
   2026-12-19; not yet tried for a portal host).

3. Read it, as often as wanted:

   ```
   node scripts/frontDoor.js hostname status --host <host>
   ```

   - GO `<host> is a PORTAL host ATTACHED at Cloudflare, and the tenant's
     DNS is not pointed at the platform …`: the normal waiting state. It
     gives the certificate's state, the TXT records while they are wanted,
     and the record the tenant adds. Nothing is wrong and nothing is asked of
     gcloud.
   - GO `<host> is an active portal host attached as a custom hostname (row
     id N) and Cloudflare reports both statuses active; nothing to write` →
     (d). Before it, the stage says per address family whether the name,
     asked without a key, ARRIVES through the Worker. `--apply` writes
     nothing for this row: its status is never changed and it is never a
     primary.
   - GO `… the hostname is in service and its certificate is not active at
     this moment`: wait, and run it again.
   - NO-GO naming `hostname release`: Cloudflare no longer has the hostname
     as ours (gone, another record of the name, `moved`, blocked). The row
     is still active; release, then attach again or switch the row off.
   - NO-GO `is an active portal row with NO custom hostname id, and
     Cloudflare HAS a custom hostname of that name … an adoption that
     stopped half-way`: run step 1's `--apply` again (it finds the hostname
     and writes only the row), or `hostname release --apply`.
   - Two states only a hand can have made, each said in one sentence by
     step 1, this stage and `hostname release`, and written by none of them.
     NO-GO `carries the adoption mark (cf_adopted_at) and no custom hostname
     id — not a state this script writes`: the id and the mark are written
     and cleared together, so this is not an add that stopped half-way and
     no `--apply` fills it. NO-GO `is an active portal row that holds a
     custom hostname id and no adoption mark`: a portal row is never born
     pending, so nothing here reads it as a custom hostname. For both: look
     at the row in the SU db console and put it right there.

Then (d) and (e), which read this host as a portal host attached as a custom
hostname.

- Undo, in this order:
  1. (the tenant) deletes the `CNAME` (and the `TXT` records); wait out its
     TTL. The name then resolves nowhere.
  2. `node scripts/frontDoor.js hostname release --host <host>` (read-only),
     then `--apply`: the custom hostname is deleted at Cloudflare FIRST,
     then the id and the mark are cleared in one statement. It refuses
     (`still answers THROUGH Cloudflare … First the tenant DELETES the
     name's record`) while the name still arrives through Cloudflare from
     this machine; a name that no longer RESOLVES (no `A` and no `AAAA`
     answer) is shown not to arrive, and one family that resolves is asked
     over https as for any adopted host. gcloud is not asked.
     The refusal is by the `cf-ray` header of the answer, whoever's
     Cloudflare gave it. Where the tenant's own zone is hosted at Cloudflare
     and a PROXIED record of theirs still covers the name — a proxied
     wildcard (`*.their-firm.com`) — the name goes on answering with a
     `cf-ray` after the `CNAME` is deleted, and release goes on refusing.
     The tenant then makes that record DNS only (grey) or removes it, its
     TTL passes, and release is run again.
  3. The row is still ACTIVE and nothing reaches it — the GO says so. Switch
     it off in the SU db console, (a)'s undo:
     `UPDATE hosts SET status = 'off' WHERE hostname = '<host>' AND role = 'portal'`
     — unless the host is to be attached again.

  `hostname remove` refuses such a row (it carries the adoption mark) and
  names `hostname release`: the script never switches an attached portal row
  off.

**(d) `check --host <host>`**

```
node scripts/frontDoor.js check --host <host>
```

- GO "is a portal host and the whole hostname goes to the Worker" → (e).
- GO "the whole hostname does not go to the Worker yet" → (c). A `!` line
  "routes sending only part of `<host>` to the Worker" names path routes
  that must be replaced by one of the two.
- GO "its routes or its Custom Domains were not read" → put the `!` line
  above it right (the wrangler login, the zone) and run it again. `check`
  never points at `prove` for a portal host while either list is unread.
- GO "is a portal host and its zone is not in the platform's Cloudflare
  account" → the third way of (c): the `Next:` is `hostname add --host
  <host> --adopt`. It is said only when Cloudflare answered the question
  about the zone (the name's last two labels) with an empty list; a zone
  returned under another account or none, or a list not read, is the line
  above.

For a portal row that holds no custom hostname id, `check --host` and
`hostname status` each make ONE more read, where the platform zone is
configured and an API token is at hand: the platform zone's custom hostnames,
asked for this name (a GET; nothing is written). Cloudflare holding one is
an adoption that stopped half-way, and both say so as a NO-GO. When that
read fails, `check` prints `! custom hostname <host>  Cloudflare was not
read (…) — whether an adoption of <host> stopped half-way, leaving a custom
hostname of that name, is not shown` and judges the row as before;
`hostname status` is a NO-GO `is an active portal row with no custom
hostname id (id N), and Cloudflare was not read (…) — whether it is a portal
host routed in the platform's own account or an adoption that stopped
half-way … is not shown`. Without a platform zone or a token the read is
not made and neither line appears.
- NO-GO with a ✗: another Worker's route covers the hostname and is not
  known to lose to ours, or the hostname is a Custom Domain of another
  Worker.

It asks the host for the diagnostic path without a key, not `/api/version`
(a 404 on a portal host): "401 without a key, through Cloudflare — the app's
key gate" is the ✓. Anything else is printed as a fact with its reason — the
hostname not routed yet, the Worker without its secret, the mode off, or the
row under a minute old.

A portal host attached as a custom hostname ((c), the third way) is judged
from the platform zone and its custom hostname record — never from the
routes or Custom Domains of a zone its name's last two labels say, which is
not ours — and gcloud is not asked about a road of its own (the line `the
road of <host> (a PORTAL host attached as a custom hostname)  none of its
own, and none is asked for` says so):

- GO `is a portal host attached as a custom hostname: the platform zone is
  in order and Cloudflare reports its custom hostname active, and without a
  key it answers as the app's key gate` → (e).
- NO-GO `nothing proven yet, and nothing wrong: … the tenant's DNS is not
  pointed at the platform yet` (exit 1): attached, the tenant's record not
  added. Not a fault; `hostname status` says what is awaited.
- GO `its custom hostname is not ready at Cloudflare` → `hostname status`.
- GO `asked without a key the host does not answer as the app's key gate` →
  the tenant's DNS record, something of the tenant's in front of us, or a
  host list an instance has not read yet; never to `prove`.
- NO-GO `Cloudflare no longer has its custom hostname as ours` → `hostname
  release`. NO-GO `its custom hostname was not read at Cloudflare` → the API
  token or Cloudflare; run it again.
- A portal row that holds the id and NO adoption mark is a ✗: no stage
  writes that state. Look at the row in the SU db console.

**(e) `prove --host <host>`**

```
export YC_SESSION_KEY=…          # a session key holding sql.ro
node scripts/frontDoor.js prove --host <host>
```

A `hosts` row says nothing about where the hostname's DNS points, so before
ANY request carries the session key `prove` (it needs the wrangler login, as
`check` does):

1. reads the zone's routes and the Custom Domains from Cloudflare and
   requires the whole hostname to go to `yc-front-door` (a Custom Domain
   naming it, or a route `<host>/*`), no route covering the hostname ON ANY
   PATH that names anything else, or nothing — one page of the portal
   routed elsewhere is enough to read the client's login; the one exception
   is a wildcard-hostname `/*` route while our exact `<host>/*` exists,
   which loses to it (a `!` line names it) — and no Custom Domain of the
   hostname naming another Worker. A list that could not be read, or a zone
   Cloudflare does not list as `active`, is a refusal. It is the judgement
   step 8 makes for an app host;
2. asks the diagnostic path WITHOUT a key over IPv4 and over IPv6 and
   requires the app's key gate through Cloudflare, by the four marks of the
   section above;
3. asks, still without a key, over the first family that passed: `/` (must
   be a 302 to `/portal/`, arriving unfollowed), `/portal/login.html` (200,
   html), and six paths that must be 404 — `/login`, `/index.html`,
   `/scripts.js`, `/api/version`, `/api/portal-access-admin/x` and
   `/api/portal/..%2f..%2findex.html` (sent as written).

Any of the three failing ends it NO-GO with "No request carrying the session
key was sent." After them the key goes only to `/api/readonly/front-door` as
written, over a family that passed — the one function that sends the key
refuses anything else on a portal host.

Then it requires what step 8 requires of an app host, with these
differences: the origin must call the host `portal`; the cache is judged on
`/portal/portal.js` asked twice and compared, byte for byte, with the app's
own; `/api/portal/branding` is asked twice (200 both times, not from
Cloudflare's cache) and its `Cache-Control` must be the one the app sets for
the row's owner — `no-store` for a brand's portal, `public, max-age=300` for
the firm's — which shows the app took the request for that owner's portal;
`/p` must arrive as the 302 to the public host (a 404, when there is no
public host, is "untested"); `/scripts.js` and the direct comparison of `/p`
are "NOT applicable"; of the path forms, the four that are not the
diagnostic path as written are "not sent".

- GO → (f).
- NO-GO "No request carrying the session key was sent": the line says which
  of the three, and what to put right; nothing was disclosed. "does not
  answer as a portal host: … answered 421, not 404" means the app does not
  know the hostname — the row is under a minute old, or is not the row the
  app reads; "answered 200" means the app is serving the staff app on it (an
  instance that could not load its host list). If either is still so after
  two minutes, take the routing off ((c)'s undo) before finding out why.
- NO-GO `host_kind`: the app does not know the host as a portal host.
  `cache`: (b). `branding`: the row's brand is not the one the app answers
  for. `redirect`: `/p` did not arrive as the app's own answer.
  `from_front_door`: step 3. On any NO-GO that is not this machine's
  network, take the routing off before finding out why.

For a portal host attached as a custom hostname ((c), the third way) `prove`
is KEYLESS: the name's zone is not ours, the tenant's own DNS, proxy or
Cloudflare zone can stand in front of us, and NO request of the run carries
the session key — none is needed, one in the environment is not used, and
`--tenant` is refused (the tenant is in the keyed answer only). It refuses
before asking the host anything unless the platform zone is in order and
Cloudflare reports the hostname and its certificate active under the id the
row holds (attached and not yet pointed is `NO-GO — nothing to prove yet,
and nothing wrong`). Then, over EACH address family that has a road:

- the diagnostic path answers the app's `401` through Cloudflare (the four
  marks of the section above);
- `/` is a 302 to `/portal/`, `/portal/login.html` is 200 html, and the six
  paths of step 3 above are 404 — a failure is a NO-GO naming the path;
- `/portal/portal.js` twice, not from Cloudflare's cache, and byte for byte
  the app's own host's file (`cache`, `asset`);
- `/api/portal/branding` twice: 200, not from Cloudflare's cache, with the
  `Cache-Control` the app sets for the row's owner — `no-store` for a
  brand's portal, `public, max-age=300` for the firm's (`branding`).

The GO line and the report name what was NOT proven, each needing the key:
the mode the origin reports, the host and the kind the app derived, the
tenant it entered the request as, the secret header gone before any route,
the client address it saw, the 20 MB upload, the path forms. Not asked
either: `/p` arriving as the 302 to the public host. The Worker, its secret and the app
are the same for every hostname: those are proven with the key by `node
scripts/frontDoor.js prove --host <an app host>`. On a `cache` NO-GO read
(b); on `branding`, the row's brand; on any NO-GO that is not this
machine's network, have the tenant delete the record ((c)'s undo, step 1)
before finding out why.

**(f) (by hand) The portal in a browser**

Open `https://<host>/portal/login.html`. The logo is the brand's (the
firm's on the firm's own portal). Request a login code for a test client:
it arrives naming the brand, from the brand's line or address. Sign in, and
see that client's cases of this portal only.

**What `prove` cannot see**

- The portal as a browser shows it: the logo, the favicon, a card's link,
  a login code arriving — (f).
- A request that reaches an instance BEFORE its first load of the host list
  (a cold start that outlasts the bounded wait, or a first load that
  failed). The portal host is not known to that instance yet: in modes `off`
  and `accept` the request is answered as an unknown host — the whole app,
  the staff shell included — and in `enforce` it is a 421. `prove` asks an
  instance that is already up.
- The other instances. `prove`'s requests land on whichever instances
  answer them; one that has not re-read the host list (up to 60 s after the
  row) still answers as before the row.
- A short link, and the migrated paths other than `/p`.
- A route's failure mode ((c)), and a DNS record changed during the run.
- Anything in the path in front of the app: the keyless answer shows our
  app answered, not that nothing else sits in front of it.
- How Cloudflare passes `/api/portal/..%2f..%2findex.html` on is UNVERIFIED:
  the rehearsal's stand-in hands the path on as written. If Cloudflare
  itself refuses or rewrites it, `prove` ends NO-GO naming that path with
  the status it got — that answer is Cloudflare's, not a leak, and the
  proof is to be changed, not the host.
- Route precedence between a Custom Domain and a zone route: the route
  runs first (Cloudflare's Workers → Routes page; seen on the first brand
  host, whose own site is a Worker's Custom Domain). On a portal or app
  host `prove` still refuses whenever either names another Worker — the
  whole hostname must be ours there.

Whatever the kind, route only hosts that are a public row, an app row, a
portal row or the `app_url` host — in `accept` the app refuses any other
host the Worker sends (421), and an instance that could not load its host
list serves the staff app there.

### A client's own hostname (Cloudflare for SaaS)

When it applies: a CLIENT's own domain (`book.their-firm.com`) is to serve
our client-facing pages. Their zone is not in our account, so there is no
route to add on it: the name is created as a **custom hostname** on OUR
platform zone, the client points ONE DNS record at us, Cloudflare issues the
certificate, and the platform zone's route `*/*` sends the request to the
Worker. In the database it is a `hosts` row of role `public` that also
carries Cloudflare's id of the custom hostname
(`hosts.cf_custom_hostname_id`) — that id is what makes it a client
hostname to `check`, `prove`, `hostname remove` and `hostname release`.
One other kind of row carries the id: a PORTAL row whose hostname is under
a tenant's own domain, attached as it stands by `hostname add --adopt` ("A
portal host", (c), the third way). It is a portal host attached as a custom
hostname, not a public one: this section's platform zone, API token and
no-key rule hold for it, and the stages read its role from the row.
Below, `<host>` is the client's hostname and `<pz>` the platform zone.
"Client" and "tenant" mean the same here; the firm itself is the first one
("The firm's own hosts (4lsg.com, www)").

Rehearsed against a stand-in API, then run against the real accounts: the
platform zone is set up, an apex (`michtax.net`) was added, proven and
removed on 2026-12-17, and the firm's own two hosts were adopted on
2026-12-19 ("The firm's own hosts (4lsg.com, www)"). Not run against the
real accounts: `hostname release`, the fallback, and a portal row attached
as a custom hostname. Every Cloudflare fact below was read in
Cloudflare's documentation on 2026-12-10 — the apex, TXT validation and
what applies to a client whose own zone is at Cloudflare on 2026-12-16 —
unless it is marked UNVERIFIED.

What differs from every other kind of host:

- **The API token.** The custom-hostname calls are not wrangler's: they use
  an API token read from the environment, `FRONT_DOOR_CF_API_TOKEN`, else
  `CF_FULL_ACCESS_TOKEN` (`.env` next to `scripts/` is loaded for it, as for
  the database). A stage that needs it and finds neither is a NO-GO naming
  both. It is never an argument, never reaches wrangler, and is masked in
  every line. It needs "SSL and Certificates: Edit" on the platform zone; a
  `401` / `403` from Cloudflare is reported as "the API token".
- **No request to a client hostname carries the session key — ever.** The
  client's own DNS, proxy or Cloudflare zone can stand in front of us, and
  nothing we can read shows that it does not. `prove --host <host>` asks only
  keyless questions (below) and says what it did not prove.
- **The row is born `pending`** — except a host the app serves already,
  which is ADOPTED as it stands ("Adopting a host the app serves already",
  below). `lib/publicHosts.js` loads `active` rows
  only, so a pending hostname is no host of the app and no link is minted on
  it. It is turned active by `hostname status --apply`, and only when
  Cloudflare reports the hostname AND its certificate active and the name
  itself is shown to reach our app (per hostname, step 3). Until then, and
  again once the row is `off`, a request for the name that reaches the app
  through the front door is refused `421` (modes `accept` and `enforce`: a
  hostname with no active `hosts` row is no host of ours).
- **The app must run mode `accept` or `enforce`.** In mode `off` the app
  refuses no host: a client's hostname whose row is pending or off would be
  served the staff app the moment its DNS points at us. `platform`,
  `hostname add` and `hostname status --apply` are a NO-GO unless the live
  mode — the Cloud Run env var, else the `front_door_mode` row — is `accept`
  or `enforce`; a mode that cannot be read (gcloud not logged in) counts as
  not known, and is a NO-GO too.

**Once: the platform zone**

0. The app runs front-door mode `accept` or `enforce` (step 4 of the main
   list; `node scripts/frontDoor.js check` shows it). Nothing below is
   started in mode `off`.
1. (by hand) Add `<pz>` to the platform's account (`CLOUDFLARE_ACCOUNT_ID`)
   as a zone and wait until it is active. It is a zone of its own: the script refuses a
   `FRONT_DOOR_PLATFORM_ZONE` that equals `FRONT_DOOR_APP_ZONE` or lies
   under or over it. It carries the two records below and nothing else.
2. (by hand) Dashboard → the zone → **SSL/TLS** → **Custom Hostnames** →
   **Enable** (a non-Enterprise zone is asked for payment information; 100
   hostnames are included, $0.10 a month each beyond, 50,000 at most).
3. (by hand) DNS of `<pz>`: the fallback origin, a proxied record with
   nothing behind it — `fallback  AAAA  100::` — and the CNAME target, a
   proxied `hosts  CNAME  fallback.<pz>`. Other names: set
   `FRONT_DOOR_FALLBACK_ORIGIN` / `FRONT_DOOR_CNAME_TARGET` in the config.
4. (by hand) **Custom Hostnames** → **Fallback Origin**: `fallback.<pz>` →
   **Add Fallback Origin**; wait for **Active**.
5. (by hand) The Cache Rule of step 6 on `<pz>`, with one difference: no
   hostname filter. The names it must cover are the clients', not the
   zone's, so "When incoming requests match" is **All incoming requests**:
   Caching → **Cache Rules** → **Create rule**, "Then" → Cache eligibility
   → **Bypass cache**, **Deploy**. `prove` asks one JSON answer twice
   through a client hostname and fails on a cache hit; both read `DYNAMIC`
   on the firm's names (2026-12-19).
6. (by hand) Workers Routes of `<pz>`: `*/*` → `yc-front-door`, and NO
   other route ON THIS ZONE (routes the Worker has on other zones are not
   this zone's and are left alone). Cloudflare: "a more specific route can override it", and
   when a client proxies their own record the routes are matched against
   our target hostname — so the script counts ANY route of the zone that
   names another Worker or none as a fault.
7. `local/front-door.env`: add `FRONT_DOOR_PLATFORM_ZONE=<pz>`.
8. The migration, before any `hostname` stage (every one is a NO-GO naming
   it until then):

   ```
   node scripts/hostsS5bCustomHostname.js            # CHECK, read-only
   node scripts/hostsS5bCustomHostname.js --apply
   ```

   It adds `hosts.cf_custom_hostname_id` (nullable) and rewrites the
   comment of `hosts.status` to name `pending` — both `ALGORITHM=INSTANT`
   under `lock_wait_timeout` 5, so a statement that would rebuild the table
   is refused by MySQL instead of run. The comment's MODIFY restates the
   column, so the script first compares the live `status` column with what
   it restates — type, nullability, default, character set and collation —
   and refuses on any difference instead of changing it. Either order
   against the backend: no deployed code reads the column.

   Then the second one — the mark of an adopted host:

   ```
   node scripts/hostsS5eAdoptedAt.js                 # CHECK, read-only
   node scripts/hostsS5eAdoptedAt.js --apply
   ```

   It adds `hosts.cf_adopted_at` (`datetime`, nullable, UTC; NULL on every
   row) after `cf_custom_hostname_id`, `ALGORITHM=INSTANT` under
   `lock_wait_timeout` 5, and refuses a table that has no
   `cf_custom_hostname_id` yet. The app does not read it: `lib/publicHosts.js`
   selects its columns by name. Until it has run, every `hostname` stage and
   `check` / `prove` of a client hostname is a NO-GO naming this command —
   whether a row is an adopted host is never guessed — and `platform` is a
   GO whose `Next:` is the migration. `check` and `prove` of every other
   host run as before. Run both from the detached worktree at the landed
   commit ("What you need first"); the CHECK may be run by anyone, `--apply`
   is Fred's.
9. `node scripts/frontDoor.js platform` — read-only. GO when the zone is an
   active zone of the account, `*/*` names the Worker and nothing else is
   routed, the fallback origin is the configured one and active, the quota
   is not at the API's cap, no custom hostname equals the zone's name, no
   `hosts` row does either, and the app runs mode `accept` or `enforce`. It
   prints the quota in use.

**Per hostname**

1. `node scripts/frontDoor.js hostname add --host <host> [--brand <id>]
   [--dcv http|txt] [--apex]` — read-only: what `--apply` will do. No
   `--brand` = a host of the firm. With `--apply` (a clean checkout of a
   landed commit): ONE `POST …/custom_hostnames` `{hostname, ssl: {method:
   "http", type: "dv"}}` (`method` is `--dcv`'s value; `http` when the flag
   is left out), then the row — `public`, `pending`, not primary, no
   redirect, the id. It prints the ONE record the client adds, at whoever
   runs their DNS:

   ```
   <host>  CNAME  hosts.<pz>        DNS only, where the client's DNS is at Cloudflare
   ```

   The target is the same for a subdomain and for an apex. A client whose
   own zone is at Cloudflare keeps the record **DNS only** (grey): proxied,
   it is Orange-to-Orange across two accounts — their zone's settings run
   first — which nothing here was built or rehearsed for.

   Refused, nothing written: the app in mode `off` (or a mode that could
   not be read); a name under the platform zone or the app zone; a brand that
   is missing or retired; a row of that name with another role, another
   owner, no id while active (a path-routed host), or status `off` (a
   removed hostname is not added again over its old row). Run again it
   creates nothing twice: a hostname Cloudflare already has is used, a POST
   whose answer was lost is found by name. If the row cannot be written
   after the POST, the NO-GO says the hostname exists with no row and gives
   both ways out.
   An apex (`their-firm.com`): Cloudflare's own apex proxying is an
   Enterprise add-on and an apex cannot ordinarily carry a CNAME, so the
   stage refuses a name of fewer than three labels and names `--apex` and
   its condition. With `--apex` it goes on only when the name's public `NS`
   records were READ and every one ends in `.ns.cloudflare.com`: a zone
   hosted at Cloudflare flattens a `CNAME` at its apex, on every plan. NS
   records that could not be read, an empty answer, or one nameserver
   elsewhere is a NO-GO before anything is asked of Cloudflare. The client
   then creates `@  CNAME  hosts.<pz>`, DNS only, in place of the apex `A` /
   `AAAA` records. A flattened apex `CNAME` does activate a custom
   hostname: seen on a test domain and on the firm's apex (2026-12-17,
   2026-12-19). A three-label apex
   (`their-firm.co.uk`) passes the label check without the flag and fails
   at the client's DNS unless that DNS flattens — use a subdomain, or
   `--apex`.
   `--dcv txt` asks for the certificate to be validated by a `TXT` record
   instead of over HTTP: `hostname status` then prints the record to
   create — `_acme-challenge.<host>  TXT  <value>`, whole (it is public DNS
   data; the API token is never printed) — and reads `the certificate is
   NOT READY` until `ssl.status` is `active`. The value "can change between
   certificate orders": read it on the day. Cloudflare does not support
   pre-validating the HOSTNAME for a name whose zone is already on
   Cloudflare, but the CERTIFICATE is issued by TXT before such a name
   points at us — one to three minutes after the records exist, on three
   names (2026-12-17, 2026-12-19). Cloudflare asks for TWO `TXT` records
   of the one name; create both.
2. `node scripts/frontDoor.js hostname status --host <host>` — read-only,
   as often as wanted. Two statuses: `status` (the hostname: `pending`
   until Cloudflare sees the record, then `active`) and `ssl.status` (the
   certificate: `initializing`, `pending_validation`, then `active`);
   Cloudflare's own validation errors are printed. Not ready is a GO that
   says so. HTTP validation needs the client's record to be in place and,
   if they are on Cloudflare themselves, proxying on it does not stop it
   (UNVERIFIED how long issuance takes; Cloudflare retries on a backoff
   schedule over days).
3. `node scripts/frontDoor.js hostname status --host <host> --apply` — when
   both read active, the stage PROVES three things before it writes, and
   any failure is a NO-GO with the row still pending:
   - the app runs mode `accept` or `enforce`;
   - the whole platform judgement of `platform` holds (the zone active,
     `*/*` → the Worker and no other route's Worker, the fallback origin);
   - the name itself, asked WITHOUT a key over each address family that has
     a road (`https://<host>/api/readonly/front-door`), answers as our app
     does for a host it has no active row for: `421`, a `cf-ray` header,
     `Cache-Control: no-store`, `text/plain`, the body `Misdirected Request`
     and the app's own header `x-yc-refused: unknown-host` (on that answer
     and no other; a build of the app older than the header is a NO-GO),
     over a certificate this machine verified. That answer is given only to
     a request that carried the Worker's secret, so it shows Cloudflare
     sends the name to our Worker and our Worker to our app. A `401` there
     (the app serves the name already), a `200`, a `404`, an answer with no
     `cf-ray`, or a certificate error means it does not. If every instance
     was just started, wait a minute: an instance with no host list yet does
     not refuse.

   The same three are asked by the read-only run once both statuses read
   active. What the keyless answer does NOT show: the header is a fixed
   value, not a secret, and a proxy of the client's could imitate the
   answer; no key is ever sent to find out more.
   Then the row becomes `active`, and PRIMARY only when its owner (the
   brand, or the firm) has no other active public host — then the owner's
   client links are minted on it. Activations run one at a time (a named
   lock of the database server, a 5 s wait, then a NO-GO that says to run
   it again), so two hostnames of one owner turned on at the same moment
   cannot both become primary. Not ready under `--apply` is a NO-GO and the
   row stays pending. Wait a minute: every instance reads the host list
   again within 60 s.
4. `node scripts/frontDoor.js check --host <host>` — judged from the
   platform zone and the custom hostname record, never from path routes or
   a zone looked up by the name's last two labels.
5. `node scripts/frontDoor.js prove --host <host>` — no session key is
   needed, and one in the environment is not used. It refuses before asking
   the host anything unless the platform zone is in order and Cloudflare
   reports the hostname and its certificate active under the id the row
   holds. Then, without a key: the diagnostic route answers the app's `401`
   over each address family that has a road (the name reaches the Worker,
   the Worker's secret is the app's, the app knows the host);
   `/index.html`, `/scripts.js` and `/portal/login.html` are a landing
   host's dead ends (a 302 to a site or a 404, `no-store`);
   `/api/manage-config` answers 200 twice and not from Cloudflare's cache.
   NOT proven on a client hostname, because each needs the key: the host
   and kind the app derived, the client address it saw, the 20 MB upload,
   the path forms — and a cached-by-extension file and an unfollowed
   redirect. The Worker, its secret and the app are the same for every
   hostname: those are proven with the key by
   `node scripts/frontDoor.js prove --host <an app host>`.
6. (by hand) Open a booking link and a manage link on `<host>`.

**Adopting a host the app serves already**

A name with an ACTIVE public row and a road of its own to the app — a Cloud
Run domain mapping of the service, Ready, its certificate provisioned — is
attached without ever leaving service. (An ACTIVE PORTAL row is attached by
the same command and gets the same two columns, with no road of its own
asked for: "A portal host", (c), the third way, has its steps, its verdicts
and its undo. The points below are written for a public row; where a portal
row differs, that section says so.)

```
node scripts/frontDoor.js hostname add --host <host> --adopt [--dcv txt] [--apex]
```

With `--apply`: the ONE `POST`, then ONE statement on the existing row that
writes two columns — `cf_custom_hostname_id`, and `cf_adopted_at` =
`UTC_TIMESTAMP()`, the MARK of an adopted host (the statement names no
other column, matches only an active row that holds neither, and the row is
read back and compared before the commit). The mark is what tells an
adopted host from a client hostname that was born pending and turned on —
two active public rows that both hold an id. It is read from the row; what
gcloud says of a domain mapping decides nothing about what a row IS.

- **While the mark is set, the script never switches the row off.**
  `hostname remove` refuses it — read-only and `--apply`, before gcloud or
  Cloudflare is asked anything — and names `hostname release`, and this
  section's last point for the case where release refuses too. No line the
  script prints names `remove --apply` for such a row: a plain `hostname
  add` (no `--adopt`) on it is refused from the row — `… is an ADOPTED
  host …: there is nothing to add` — before Cloudflare is asked what it
  holds, and names `hostname status` and `hostname release`.
- The mark on a row that is NOT active (pending, off) is a state no stage
  writes and none undoes — a hand edit. `hostname status`, `release` and
  `remove` say exactly that (`… carries the adoption mark … not active`)
  and name no command: look at the row in the SU db console. The two
  statements that write a pending row (`hostname add` filling its id,
  `hostname status --apply` turning it on) also restate `cf_adopted_at IS
  NULL`, so a marked row is written by neither.
- Refused, nothing written: no row, or a row that is not an active public
  or portal row without an id (a plain `hostname add` over an active row
  names `--adopt`; an active row that holds an id without the mark is a
  client hostname already and is not marked afterwards — for a portal row
  that state is one no stage writes); `--brand` naming another owner than
  the row's; for a public row, a name with no domain mapping (an active
  public row without one is attached by path routes or a Worker route —
  adopting it is not built), a mapping of another service, one that is not
  ready, or one gcloud could not read. gcloud is asked there because
  adoption of a public host keeps the name's own road as its undo: the
  question is whether that road stands today. A portal row is not asked
  that question; it is refused when its zone is in the platform's own
  account, and with `--apex`.
- `hostname status` never changes an adopted row's status or primary.
  Until the tenant's DNS changes it ends `GO — <host> is ATTACHED at
  Cloudflare and the tenant's DNS is not pointed at the platform …` (exit
  0), with the TXT record while one is wanted and, once the certificate is
  active, `The tenant may now REPLACE the name's present record with …`.
  `check --host` reads the same state as `NO-GO — nothing proven yet, and
  nothing wrong: …` and `prove --host` as `NO-GO — nothing to prove yet,
  and nothing wrong: …` — both exit 1: nothing is wrong, and nothing was
  proven, so neither starts with the word a wrapper would take for a proof.
- An adopted host that is attached while its own road does NOT stand (the
  mapping deleted, another service's, not ready) or was not read:
  `hostname status` and `check --host` are a NO-GO about the road — nothing
  is shown to serve the name until the tenant's DNS points at the platform
  — and neither names `remove`. `check --host` stays a NO-GO about the road
  after the DNS change as well (Cloudflare serves the name, and there is no
  way back by DNS until the mapping is put right), and is a NO-GO when the
  adopted host's custom hostname could not be read at Cloudflare.
- An adoption that stopped half-way — the `POST` done, the row not written —
  leaves an active public row with no id and a custom hostname of its name
  at Cloudflare. `hostname status` and `check --host` look the name up (one
  `GET`) and say so in a NO-GO that names both ways on: `hostname add
  --host <host> --adopt --apply` (it finds the hostname and writes only the
  row) or `hostname release --host <host> --apply` (it deletes the custom
  hostname and leaves the row as it is). When Cloudflare does not answer
  that look-up, `hostname status` is a NO-GO that says Cloudflare was not
  read — not that the row is a path-routed host — and `check` prints a `!`
  line saying the same.
- After the DNS change the name is a client hostname like any other:
  `hostname status` says per address family whether the name, asked
  without a key, ARRIVES through the Worker; `check` and `prove` are the
  client-row runs above — a row that redirects to its primary is asked by
  `POST`, and no session key is sent.
- The way out is `hostname release --host <host>` (read-only, then
  `--apply`): the custom hostname is deleted at Cloudflare FIRST, then one
  statement clears the id and the mark; the row stays ACTIVE, every other
  column untouched. It refuses while the name, asked without a key from
  this machine, still answers with a `cf-ray` (put the old DNS record back
  and wait out its TTL), when the name could not be asked at all, for a row
  that holds an id without the mark (a client hostname: `remove` is its way
  out), and for a public row's name without a ready mapping of its own —
  release would leave an active host that nothing serves. (A released
  portal row IS left active and unreached, said in the verdict; its row is
  switched off by hand as the last step of the portal undo.) Rerun after a failure it
  finishes what is left: a hostname Cloudflare no longer has, an id still
  in the row.
- **An adopted host whose domain mapping is gone has no scripted way off
  the platform.** `release` refuses (above) and `remove` never switches the
  row off. Either put the mapping back (then `release`), or leave the
  hostname attached — the platform is then the name's only road, as for any
  tenant. Switching such a row off is a decision made by hand, on the row.

**Taking it back out**

A client hostname whose only road is the platform:
`node scripts/frontDoor.js hostname remove --host <host>` (read-only: both
steps and what happens to links), then `--apply`: the row is switched `off`
FIRST, from the database alone — the app refuses the host within 60 s —
and only then is Cloudflare asked anything: the custom hostname is deleted
by its id (its certificate goes with it). So a host can be taken off while
Cloudflare is down, the API token is missing or refused, or the platform
zone is not active: the stage is then a NO-GO whose line says the row IS
off and the DELETE at Cloudflare is still to do — put that right and run
the same command again. The read-only run still needs Cloudflare to answer,
and writes nothing. Links already minted on
the host stop working. The row keeps its id and its primary flag; if it was
its owner's primary and another active public host remains, the verdict
names the host new links are minted on and says to set `is_primary` there.
A DELETE that Cloudflare answers while keeping the hostname is a NO-GO that
says the row is off and the hostname still there: run it again. The stage
also finishes half-done states (a hostname with no row; a row with no
hostname) and refuses any row that is not a client hostname. The client
may then delete their record.

`remove` asks gcloud nothing, for any row: whether a row may be switched off
is read from the row alone. A row that carries the adoption mark
(`cf_adopted_at`) is refused — see "Adopting a host the app serves already"
— and the decision is made again on the locked row inside the transaction:
the `UPDATE` that switches a row off matches only a row whose mark is NULL,
and its row count is asserted. So the row-first removal above still needs
nothing but the database.

**When Cloudflare's view changes under an active row.** `hostname status`
and `check --host` are a NO-GO naming the way out — `hostname remove`, or
`hostname release` for a row that carries the adoption mark — when the hostname is
gone, replaced by another record of the same name, or reported `moved`
(the client's DNS no longer points at us; Cloudflare deletes such a
hostname after 7 days), `pending_deletion`, `deleted`, `pending_blocked`,
`blocked` or `test_blocked`. Nothing switches the row off by itself: until
`remove`, the app still counts the name as a host. An active row is left
alone, with a GO, only while the hostname reads `active` or
`active_redeploying` and it is the certificate that is not active at this
moment (one being renewed). Under any other `status` — Cloudflare's
documentation lists `pending`, `pending_migration`, `pending_provisioned`,
`provisioned`, `test_pending`, `test_active`, `test_active_apex`,
`test_failed` beside the ones above, and a value not on the list is treated
the same — `hostname status` is a NO-GO for an active row: look at the
hostname in the dashboard, and remove it if it does not come back.

UNVERIFIED — the documentation read does not say, and the stand-in's
answers there are invented and marked so in
`scripts/front-door/stubCloudflareApi.js`:

- what each `status` value means for traffic: the documentation lists the
  values and explains few of them, so the script reads only `active` and
  `active_redeploying` as "in service" and treats `active_redeploying` as
  such on its name alone;
- whether the list endpoint's `hostname` filter is exact (the script reads
  every page it returns and compares by equality itself);
- the body of a `401` / `403` (only the HTTP status is read);
- the error code of a POST for a hostname that exists (the script lists by
  name before it posts, and again after a POST that did not answer success);
- the answer for a fallback origin that was never set, and the envelope of
  the quota and DELETE answers beyond the documented `result`;
- the dashboard wording of steps 2 to 6 beyond what is quoted;
- `hostname release` of a PORTAL row attached as a custom hostname, beyond
  the rehearsal. (That the platform zone's Cache Rule applies to a custom
  hostname's requests is shown: `prove` read `/portal/portal.js` uncached
  through such a host.)

### The firm's own hosts (4lsg.com, www)

When it applies: the firm's own public hosts — the `hosts` rows `4lsg.com`
(public, primary) and `www.4lsg.com` (public), no brand — go behind the
Worker. This is the crossover of the public side. `app.4lsg.com` is not part
of it: its DNS record is not changed in any step below, it stays a direct
Cloud Run domain mapping, and staff notice nothing.

**The firm is the platform's first tenant (Fred, 2026-12-16).** The
platform's Cloudflare account (`CLOUDFLARE_ACCOUNT_ID`) holds only the
platform: the Worker and the platform zone. The firm's zone `4lsg.com` moves
to Cloudflare in the firm's OWN account (`FRONT_DOOR_OTHER_ACCOUNT_ID`), and
its apex and `www` are attached to the platform as CLIENT HOSTNAMES — custom
hostnames on the platform zone, exactly as any tenant's
("A client's own hostname (Cloudflare for SaaS)") — by ADOPTION: the rows
are active already, stay active, and only gain Cloudflare's id and the
adoption mark (`cf_adopted_at`). The earlier
design, a Worker route on the firm's zone, is the FALLBACK at the end of
this section.

**Where this stands.** Done for both names (2026-12-17 to 2026-12-19): the
zone is at Cloudflare in the firm's account and the registrar names
Cloudflare's nameservers; `www.4lsg.com` and `4lsg.com` are adopted client
hostnames of the platform, their records point at the platform's target,
DNS only; `hostname status`, `check --host` and `prove --host` read GO for
both, and a booking was made, opened by its manage link and cancelled on
`4lsg.com` by hand. Both Cloud Run domain mappings stand: they are the undo.
NOT run against the real accounts: `hostname release`, and the fallback.
The steps below stay as the record of the order and as the way to do it
again; the rehearsal is `node scripts/front-door/stubRun.js` (step 15:
adopt, status, the DNS change, check, prove, release; step 14 is the
fallback's `check` and `prove`).

Read in Cloudflare's documentation on 2026-12-16:

- Proxying an apex as a custom hostname is an Enterprise feature; but a zone
  hosted at Cloudflare can carry a `CNAME` at its apex — it is flattened, on
  every plan. So the apex is attached with `hostname add --apex`, which goes
  on only when the name's public `NS` records all end in
  `.ns.cloudflare.com`.
- A custom hostname whose own zone is already on Cloudflare cannot be
  pre-validated with a `TXT` or HTTP token: for these two names **the DNS
  change IS the cutover**. (The certificate is a separate matter — below.)
- When the tenant's record is DNS only (grey), the settings that apply are
  the platform zone's. A PROXIED tenant record across two accounts is
  "Orange-to-Orange" (O2O): the tenant zone's settings run first and the
  request carries `cf-connecting-o2o: 1`. **O2O is not wanted here**: both
  records stay DNS only, and nothing in this section was built or rehearsed
  for a proxied one.
- "Do not configure a custom hostname which matches the zone name" is about
  the SaaS (platform) zone's own name — `platform` checks it. The tenant's
  apex is another zone's name.
- Creating a custom hostname needs "SSL and Certificates: Write"; the body
  is `{hostname, ssl: {…}}`. With `ssl.method` `txt` a later read carries
  `ssl.validation_records[]` with `txt_name` (`_acme-challenge.<host>`) and
  `txt_value`, which "can change between certificate orders".

**What the first real runs showed** (a test domain of the firm's,
2026-12-17; `www.4lsg.com` and `4lsg.com`, 2026-12-19):

1. a flattened, DNS-only apex `CNAME` to the platform's target ACTIVATES
   the custom hostname (the hostname's `status` turning `active`);
2. the certificate IS issued before the cutover by TXT validation
   (`--dcv txt`) for a name whose zone is already on Cloudflare: one to
   three minutes after the two `TXT` records exist. No name had a gap of
   certificate errors;
3. a hostname Cloudflare holds but the app has no ACTIVE row for answers
   the app's `421` with `x-yc-refused: unknown-host`, over IPv4 and IPv6
   (the test domain, while its row was pending). It does not arise in the
   procedure — an adopted row is active throughout — but it is what a
   released name answers if its DNS still points at the platform;
4. the cutover has a gap of Cloudflare's own `403`, and it differs by name:
   `www` showed none in five minutes of samples; the test domain's apex and
   the firm's apex each answered `403` for one and a half to two minutes
   after the record changed, then the app. Plan for two minutes on a name;
5. a PROXIED record in the tenant's zone does not take a name back. With
   the custom hostname in place, the test domain's restored proxied `A`
   record went on reaching the platform until `hostname remove` deleted
   the custom hostname. An undo by DNS works at once only when the
   restored record is DNS only — as the firm's Google targets are.

**The trade-off.** As client hostnames, the firm's two names depend on the
platform zone like every tenant's: its `*/*` route to the Worker, its
fallback origin, its Cache Rule. A fault there takes the firm's public
links down together with every tenant's, and nothing in the firm's own zone
can route around it — the way back is the firm's own DNS record (the undo of
each step below). In return the platform's account holds no firm data, the
firm's zone needs no Worker, route or rule of its own, and the firm is
onboarded by the procedure every later tenant uses.

**What answers on these names today** (from the repository —
`ref/archive/ORIGIN_SEPARATION_ROLLOUT.md` — from public DNS, asked with
`dig` on 2026-12-11, and from the registrar's record list, read the same
day and kept out of this repository):

- Both names are Cloud Run domain mappings of the service, like
  `app.4lsg.com`. Verified 2026-12-11: the apex answers four `A` records,
  `216.239.32.21`, `.34.21`, `.36.21` and `.38.21` (Google's front end);
  `www` is a `CNAME` to `ghs.googlehosted.com`, and so is `app`.
- The zone is NOT at Cloudflare: its nameservers are
  `dns1.registrar-servers.com` and `dns2.registrar-servers.com` — the
  registrar's own (Namecheap), verified the same day.
- DNSSEC is off: the zone has no `DS` record (2026-12-11). Re-check on the
  day, before the nameserver change: `dig +short DS 4lsg.com` must print
  nothing. With a `DS` record in place a nameserver change makes the whole
  domain fail to resolve, mail included — turn DNSSEC off at the registrar
  and wait a day first ("Wait at least 24 hours", Cloudflare's own words).
- The mail of `@4lsg.com` is Google Workspace; a bulk-email sender and a
  transactional sender have records in the zone too (DKIM `CNAME`s, a
  bounce name, their own `_dmarc`).
- So the APP answers every path of both names; nothing else does. The firm's
  website is another domain: `/` and every path the app does not serve there
  is a 302 to the `fe-firm_site_url` setting
  (`routes/pageLanding.js`, "Dead end").
- What the app serves on a public host is the allowlist of
  `routes/pageLanding.js` (`landingAllowed`): landing pages (`/p/…`, a page's
  slug at the root, an address of `host_routes`), external forms (`/f/…`,
  `/forms/render.html`, `/api/ext/…`), short links (`/r/…`), booking (`/b/…`,
  `/book/…`, `/api/book/…`), manage (`/m`, `/m/…`, `/api/m/…`,
  `/api/manage-config`), video pages (`/v/…`, `/api/v/…`), the action links
  (`/t/…`, `/d/…`, `/c/…`), unsubscribe (`/u/…`), a few static files
  (`/theme.css`, `/css/yc-forms.css`, `/js/yc-forms.js`, two vendored files,
  `/favicon.ico`) and — for a request the front door sent — the diagnostic
  route.
- `4lsg.com` is the firm's PRIMARY public host: every client link is minted
  on it (`lib/firmConfig.js` `publicUrl`), and with `landing_redirect` = `1`
  the app host sends the migrated `GET`s there. While these names are down,
  every booking, manage, form, unsubscribe and button link the firm ever
  sent is down. That is what each step's undo is for.
- `www.4lsg.com` was seeded with `redirect_to_primary` = 1 (UNVERIFIED on the
  live row; `prove --host www.4lsg.com` says which it found): there every
  `GET` and `HEAD` is a 302 to the same URL on `4lsg.com`, BEFORE the
  allowlist is acted on; a `POST` is answered in place.

**Decided (Fred, 2026-12-11; the accounts and the tenant route, 2026-12-16)**

- The zone moves to Cloudflare, into the firm's OWN account — carefully, in
  the order below. The platform's account never holds it.
- The Cloud Run domain mappings of both names stay, indefinitely: they are
  the undo.
- The platform's account goes to Workers Paid before the first name is
  pointed at the platform, whatever the request count.
- The apex is switched between 10 and 11 AM Israel time (3 to 4 AM US
  Eastern).
- The zone's records are described here by ROLE, never by name: this
  repository is public, and a zone's names list every service the firm
  uses. The real names are in the local export file (`local/`, gitignored).
- What the old DNS host did that is not DNS:
  - the `*` wildcard URL redirect is DROPPED. From the nameserver change on,
    a subdomain nobody created simply does not resolve. A redirect rule is
    added later only if something turns out to depend on it;
  - an unused masked URL redirect on one subdomain: DROPPED, not recreated;
  - the 301 on the bulk-mail sender's subdomain to the apex over https is
    KEPT — it belongs to that sender's setup — and is recreated as a
    Cloudflare redirect rule. A rule acts only on a PROXIED name, so that
    subdomain becomes the ONE name of the zone that ends up proxied, in a
    step of its own AFTER the nameserver change has settled
    ("Later: the bulk-mail subdomain's redirect"). Until that step the
    subdomain itself stops redirecting — accepted, and visible. The records
    UNDER it (the sender's DKIM, bounce, link and DMARC children) are DNS:
    copied like any record, DNS only.
- Two records are dead at the old host and are DROPPED, not copied: a `TXT`
  whose host was typed as the zone's own name, and a DMARC `TXT` whose host
  was typed with the zone's name already in it ("The export", below, says
  why they are dead). The export marks both `"drop": true`.
- Copied unchanged, odd as they are: a `TXT` at a host named like DMARC
  without the underscore, a `TXT` on the bulk-mail subdomain whose value
  starts with a stray character, and an `A` record of unknown purpose,
  copied as it is, DNS only.

**What must be true first**

| What | What shows it |
|---|---|
| The Worker exists with both secrets, no workers.dev address | `node scripts/frontDoor.js check` — the `Worker yc-front-door` line ✓ and "workers.dev address: off" |
| The app runs mode `accept` (not `off`: there the app refuses no host, and behind the Worker every limiter would key on Cloudflare's address) | `check` — "the mode in effect: accept" |
| The app's secret and the Worker's are the same | `node scripts/frontDoor.js prove --host 4lsg.yisracase.com` GO (its `from_front_door` proof) — run it the same day |
| Both rows are active public rows of the firm; `4lsg.com` is the primary | `check` — the `hosts rows` line. Nothing is inserted in this section: `hostname add --adopt` refuses a name with no active public row |
| The platform zone is in order | `node scripts/frontDoor.js platform` GO — (v) below |
| Both migrations have run: `hosts` has `cf_custom_hostname_id` and `cf_adopted_at` | `node scripts/hostsS5bCustomHostname.js` and `node scripts/hostsS5eAdoptedAt.js` (each a read-only CHECK) end `GO — … nothing to do.`; `platform` prints no `!` for either column. Not run yet: "A client's own hostname (Cloudflare for SaaS)", step 8 — the CHECK, then `--apply` (Fred), from the detached worktree at the landed commit. Until then every `hostname` stage is a NO-GO naming the command |
| gcloud has its `beta` component | `gcloud components list` — "What you need first" |
| The Cloud Run domain mappings of both names exist, Ready, their certificates provisioned — the app serves the names there until the DNS changes, and they are the undo afterwards | BEFORE the nameserver change ((iii)), for both names: `node scripts/frontDoor.js check --host 4lsg.com` and `check --host www.4lsg.com` — read the LINE `✓ Cloud Run domain mapping of <host> (the undo)`, which `check` prints for a firm's public row that holds no custom hostname id. Read that line, not the run's last one: the verdict judges the routing of the fallback and may be a NO-GO for reasons that have nothing to do with the mapping. (The read-only `hostname add --host <host> --adopt` reads the same mapping, but for the apex it stops earlier — at `--apex`, whose condition is the zone's nameservers being Cloudflare's — so it shows nothing for `4lsg.com` until (iii) is done.) AFTER (iii), the read-only `hostname add --host <host> --adopt [--apex]` — "✓ <host> has a Cloud Run domain mapping of svpcac, Ready, its certificate provisioned". Missing, not ready, another service's or unread: a `!` / `✗` in `check`, a NO-GO in `add --adopt`, and nothing is created |
| The platform's account is on Workers Paid | dashboard → Workers & Pages → Plans. (Free allows 100,000 requests a day for the whole account.) No stage reads it |
| `dig +short DS 4lsg.com` prints nothing | by hand, on the day |

**The export** — what the old DNS host answers, as a file the `zone` stage
reads. It lives OUTSIDE the repository (`local/` is gitignored): a zone's
records name every service the firm uses.

```
{
  "zone": "firm.test",
  "records": [
    { "type": "A",   "name": "firm.test",        "content": "192.0.2.10" },
    { "type": "MX",  "name": "firm.test",        "content": "mx.mail.test", "priority": 10, "ttl": 300 },
    { "type": "TXT", "name": "_dmarc.firm.test", "content": "v=DMARC1; p=none" },
    { "type": "TXT", "name": "firm.test.firm.test", "content": "…", "drop": true, "reason": "dead at the old host" }
  ],
  "redirects": [ { "name": "*.firm.test", "to": "http://elsewhere.test", "mode": "Unmasked", "drop": true, "reason": "nothing depends on it" } ]
}
```

`type` is one of `A AAAA CNAME MX NS TXT SRV CAA PTR`; `name` is the FULL
name in lower case; a `TXT`'s `content` is the text itself, unquoted, in one
piece; `priority` is an `MX` record's and required there; `ttl` is seconds,
left out for the old host's "automatic". `"drop": true` with a `"reason"`
marks an entry that is deliberately NOT copied. `redirects` holds what the
old host served that is not DNS at all (a registrar's URL forwarding).
Anything else in the file is refused, naming the place and never a value
(`scripts/front-door/zoneExport.js` has the whole format).

A record list copied by hand into Markdown tables (`| Type | Host | Value |
TTL |`, for `MX` a `Priority` column, `| Host | Destination | Mode |` for
the redirects, `see below` for a long value given in a fenced block under a
line "`` `<host>` `` TYPE value:") is converted with

```
node scripts/front-door/zoneExport.js local/<the list>.md local/<the export>.json
```

which prints counts and names — never a value — and refuses to overwrite.
It is strict, because a row it skipped would be a record nobody copies: it
refuses, naming the line, a table whose first row is not one of the two
headers (a row after a blank or a note line has lost its header), a header
without its rule line or without a row, a line outside a table that looks
like a row, a row with another number of cells than its header, a host that
ends in a dot (absolute or relative?), an unknown type, an empty value,
`see below` without its block, a value block no row uses, a fenced block
nothing introduces, and a value on several lines unless the join cannot be
wrong (one unbroken base64 run, or a run of quoted strings). It prints a
COUNT PER TYPE: count each type on the registrar's own page — every screen
of it; mail records often have one of their own — and compare.

**The registrar appends the zone to every host.** A host typed there as
`www` lives at `www.<zone>` — and a host typed as a FULL name
(`<zone>`, or `_dmarc.<zone>`) lives at `<zone>.<zone>` and
`_dmarc.<zone>.<zone>`, where nothing ever asks for it: the record is DEAD.
The converter appends the zone the same way, always, so such a record comes
out under its real, dead name, and both the converter and `zone` name it.
The trap is at Cloudflare, which does NOT append: typed there as written, a
dead record lands on the APEX (or on the live name) and starts answering —
a second SPF or DMARC record where one is allowed. So a dead record is
either entered under its real `<zone>.<zone>` name (as dead as it was) or
marked `"drop": true` in the export and not entered at all — never typed as
written. `zone` refuses all three mistakes: a dead record that is neither
there nor marked dropped, one marked dropped that is there, and one that
sits where it was typed.

**The `zone` stage** — read-only: it opens no database, asks Cloudflare's
API with `GET` only, asks DNS questions, and writes nothing anywhere. The
one child it can start is the `git rev-parse` every stage uses to find the
main checkout's `front-door.env` when `--config` is not given (with an
environment that does not hold the API token); with `--config` it starts
none.

```
node scripts/frontDoor.js zone --export local/<the export>.json [--account other] [--zone 4lsg.com] [--proxied <host>,<host>]
```

`--account other` is how this section runs it: the zone must be a zone of
the firm's own account (`FRONT_DOOR_OTHER_ACCOUNT_ID` in `front-door.env`)
and must NOT be one of the platform's (`CLOUDFLARE_ACCOUNT_ID`) — a zone of
that name the token sees in the platform's account is a ✗. Without the flag
the zone is looked for in the platform's account (the fallback's case). The
✓ line for "not in the platform's account" is worth what the token sees: a
token of the firm's account alone is shown nothing of the platform's, and
the line says so.

It needs an API token with "Zone: Read" and "DNS: Read" on the zone in the
environment. With `--account other` it reads `FRONT_DOOR_CF_ZONE_TOKEN`
first — a read-only token of the firm's account, so the platform's token
need not reach into it — and only then `FRONT_DOOR_CF_API_TOKEN`, else
`CF_FULL_ACCESS_TOKEN`, as the `hostname` stages. Like those two it is
masked in every line, kept from every child process, and refused in a
rehearsal unless it is a fake (`stub-…`). (UNVERIFIED that the token in use
holds those two permissions — a 403 says so in words — and that a zone
list asked by name alone shows the zones of every account the token can
see.)

The export is a hand-made copy, so three things are held to each other:

- **The old DNS host itself**, for as long as the world's `NS` records for
  the zone do not name Cloudflare. Its nameservers are taken from the public
  `NS` answer (less Cloudflare's own) and each is asked directly for every
  record set of the export — live, dropped and dead alike — for every set
  Cloudflare lists, and ALWAYS for the apex `MX`, `TXT`, `A` and `AAAA` and
  the `_dmarc` `TXT`, whatever the export holds. Any difference is a ✗, in
  both directions: a record the export has that the old host does not
  answer, and a record the old host answers that the export lacks — the
  record on the registrar's separate mail screen that nobody copied. A dead
  record (below) must be answered at its doubled name and NOT at the name
  as typed: either failing is a ✗ that says the reading "the registrar
  appends the zone" is wrong for that record. A name nobody made is asked
  too: an old host that answers it has a wildcard, which the export must
  list (as a record or a redirect at `*`), and a name answered only by that
  wildcard is not taken for a record. What the old host answers for the
  name of one of the export's redirects is its own redirect server: listed
  as "answers at the old host as a redirect (not DNS)", not a ✗. If the
  public `NS` records cannot be read, or name no nameserver that is not
  Cloudflare's, or a nameserver has no address, that is a ✗ — never a GO on
  the export's word. Once the world asks Cloudflare the old host is not
  asked, and a line says so.
- **What Cloudflare's API lists** for the zone, every page, in BOTH
  directions: a record of the export that is missing or different at
  Cloudflare is a ✗, and so is a record at Cloudflare the export does not
  have. That line never says "delete it" on its own word — Cloudflare's
  import scan proposes records that never existed, but the export may be
  what is wrong — it says what the old host answered for it: YES (the
  export is missing it: add it, do NOT delete it), NO (the scan invented
  it), only by its wildcard, by its redirect server, or NOT KNOWN.
- **What each of the zone's ASSIGNED nameservers answers** when asked
  directly — the same before the registrar's nameserver change (a pending
  zone is already answered by its assigned nameservers; Cloudflare's "Domain
  status" page, read 2026-12-11) and after it, with nobody's cache in the
  way.

Every nameserver question, the old host's and Cloudflare's alike, is put to
EACH address of each nameserver by itself (one resolver given several
addresses asks the second only when the first fails): servers that answer
differently from each other are a ✗ naming them, a server that does not
answer is a ✗ naming it, and so is a nameserver with no address. The ✓ line
says how many sets were asked of how many addresses of how many
nameservers. `A`, `AAAA`, `CNAME`, `MX`, `NS` and `TXT` sets are asked; a
delegated child zone's `NS` set usually comes back as a referral this
lookup cannot read — a `!` line gives the `dig` to run by hand.

`NS` records at the zone's apex are compared nowhere — each DNS host
manages its own — and one line says so. An `SRV` or `CAA` record is never
compared as text (one DNS host writes an `SRV`'s priority inside the value,
another beside it): present on both sides in the same number it is a `!` to
compare by hand, on one side only or in another number a ✗; it is not asked
of any nameserver.

Names are compared without case or a trailing dot, a `TXT` as the text its
quoted strings join to, an `MX` by priority and target, an IPv6 address in
its canonical form. A TTL is never part of a record's identity: a TTL that
differs is a `!`. No `TXT` value is printed — types, names and counts.

`--proxied` is the WHOLE set of names that are meant to be proxied: a
proxied record whose name is not in it is a ✗, and so is a name in it that
is not proxied. On the tenant route the flag is left out through every
step — the apex and `www` stay DNS only — until the bulk-mail subdomain's
step, which names that one subdomain. (On the fallback it is `--proxied
www.4lsg.com`, then `--proxied 4lsg.com,www.4lsg.com`.) A proxied name's `A` / `AAAA` / `CNAME` is not compared at the
nameservers (it answers Cloudflare's own addresses); its other record types
still are.

A `CNAME` at the zone's APEX, DNS only, in both the export and Cloudflare's
list — the apex after (vii) — is flattened: the nameservers answer its
target's addresses, not the `CNAME`. It is compared at the API only and
marked `!`; the apex `MX` and `TXT` are still asked of every nameserver.
(Seen on the firm's zone, 2026-12-19.)

The stage prints where the world's `NS` records for the zone point today,
and its GO line says which it is: before the change, "the old DNS host,
asked at each of its nameservers, answers the export; and the zone … is the
export, record for record, at the API and at each of its assigned
nameservers. The world's NS records do not name Cloudflare yet"; after it,
"the world's NS records name Cloudflare, so the old DNS host was not
asked". A redirect of the export is a `!` until it is marked dropped.

**What no question shows.** DNS has no "list everything". A record of the
old host at a name that is in neither the export, nor Cloudflare's list,
nor the always-asked sets is found by nothing here, and the stage says so
in a line and in its GO. That gap is closed by eye: every screen of the
registrar's DNS page read once more against the converter's count per type
((i) step 1), and the by-hand look of (ii).

**(i) to (iv): the zone, into the firm's own account** — the order is the
safety. (i) and (ii) change no answer of any name; (iii) is the one with a
slow undo.

On a Free zone Cloudflare has one way to take a domain: all of its DNS (a
"full setup" — the nameservers change at the registrar). The setup that
leaves DNS where it is (CNAME / partial) is "only available to customers on
a Business or Enterprise plan" (its page, read 2026-12-11). So this moves
EVERY record of `4lsg.com`, the mail's and the app host's included, and
that is the dangerous part of the whole section.

**(i) (by hand) The export, and the zone added as an exact DNS-only copy**

1. The export. From the registrar's record list — EVERY screen of it; mail
   records often sit on one of their own — the Markdown tables, the
   converter, and its count per type compared with what each screen shows.
   Then in the JSON mark the two dead records and the two dropped redirects
   `"drop": true` with a reason ("Decided"). Note anything else the old
   host does that is not a record — email forwarding, parking.
2. Cloudflare dashboard, **the firm's own account** (the one
   `FRONT_DOOR_OTHER_ACCOUNT_ID` names — NOT the platform's) → add the
   domain `4lsg.com`. If it turns out to sit, pending, in the platform's
   account, remove it there first: one domain is added to one account, and
   `zone --account other` marks a zone it finds in the platform's account
   ✗. Cloudflare scans for records and proposes a list. Make the list equal
   the export — the scan finds what it guesses at, not what exists — and
   set EVERY `A`, `AAAA` and `CNAME` record to **DNS only** (the grey
   cloud). Cloudflare: "With a new domain, make sure all of your DNS
   records have a proxy status of DNS-only."
   - the app host's `CNAME` to Google — **DNS only, and it stays so through
     every step of this section.** Proxied, it is the staff app, every
     webhook sender and the Gmail ingest going through Cloudflare
     unplanned;
   - the apex `A` and `AAAA` records and `www` — as the old host has them,
     DNS only. They are REPLACED in (vi) and (vii), and stay DNS only then
     too;
   - mail (Google Workspace): every `MX` on the apex, the SPF `TXT`, the
     DKIM record under its selector at `_domainkey`, the `_dmarc` `TXT`.
     These four must be at Cloudflare BEFORE (iii) — a zone that goes live
     without them bounces or junks the firm's mail from the first minute;
   - every third-party `CNAME` — the senders' DKIM and bounce names, the
     uploads bucket (served over plain HTTP by Google), the old short-link
     name, verification records — **DNS only and not flattened**: proxied,
     it answers Cloudflare's addresses and the provider's check, or the
     service itself, breaks (Cloudflare's "Verify a domain with CNAME"
     page);
   - a delegated child zone (four `NS` records): copy every `NS` record of
     it; whatever lives under that name is held elsewhere and is not in the
     export;
   - the records "Decided" lists as copied unchanged, unchanged;
   - nothing for the two dead records, the unused masked redirect or the
     `*` wildcard.
3. A token for the stage: in the firm's account, an API token with "Zone:
   Read" and "DNS: Read" on this zone, exported in the shell as
   `FRONT_DOOR_CF_ZONE_TOKEN` (never in a file of the repository). It needs
   nothing of the platform's account and can write nothing.

- Proof: (ii). Undo: delete the zone in the firm's account — nobody asked
  it.

**(ii) `zone --account other` — until it is a GO**

```
node scripts/frontDoor.js zone --account other --export local/<the export>.json
```

until it ends `GO — the old DNS host, asked at each of its nameservers,
answers the export; and the zone 4lsg.com at Cloudflare is the export,
record for record, at the API and at each of its assigned nameservers. The
world's NS records do not name Cloudflare yet.` Each ✗ says which of the
three it found wrong. A ✗ "at the old DNS host" means the EXPORT is wrong:
correct the export first, then Cloudflare — and delete nothing at
Cloudflare on the word of a line that says the old host answers it. This GO
is what makes (iii) safe: the old host was ASKED, at each of its
nameservers, and answers the export — every record of it, the apex mail
records and `_dmarc` whether the export had them or not — and the
nameservers the world is about to be sent to answer the same export. What
it cannot show is a record at a name nobody listed ("What no question
shows"); so, a second look by hand, against one of the old nameservers the
stage's `public NS` line names:

```
dig +noall +answer @<old-ns> 4lsg.com MX
dig +noall +answer @<old-ns> 4lsg.com TXT
dig +noall +answer @<old-ns> _dmarc.4lsg.com TXT
dig +noall +answer @<old-ns> 4lsg.com A
dig +noall +answer @<old-ns> 4lsg.com AAAA
dig +noall +answer @<old-ns> 4lsg.com CAA
dig +noall +answer @<old-ns> <each DKIM selector>._domainkey.4lsg.com TXT
dig +noall +answer @<old-ns> <each name of the export> <its type>
```

and the same lines with `@<an assigned nameserver>`: the two outputs are
the same records (TTLs aside). Every `SRV` / `CAA` line and every
delegation the stage marked `!` is compared here. The DKIM selectors and
the names are in the local export file. And `dig +short DS 4lsg.com` prints
nothing.

- GO: the stage's GO line and the two `dig` outputs alike. Undo: nothing to
  undo — the stage is read-only.

**(iii) (by hand) The nameservers, at the registrar**

ONLY THEN: replace the nameservers with the two Cloudflare assigned (the
`assigned nameservers` line of (ii)).

- **Its undo is slow**: putting the old nameservers back takes effect only
  as the registry's `NS` records expire from resolvers — up to two days —
  and for that time some of the world asks one set and some the other. That
  is harmless exactly as long as both sets answer the same, which is what
  (ii) proved; it is why (ii) must be exact and why nothing at the old host
  is touched for a week. UNVERIFIED whether the old DNS host still holds
  its records after the change; the export is the copy.
- Proof and GO: (iv).

**(iv) `zone` again, once the zone is Active**

Wait until the zone reads **Active** (Cloudflare says up to 24 hours at
some registrars), then the command of (ii) again — now ending "the world's
NS records name Cloudflare, so the old DNS host was not asked" — and by
hand, from a network that is not the office's: `app.4lsg.com` loads and a
login works; `https://4lsg.com/` is still the 302 to the firm's site and
carries NO `cf-ray` header (`curl -sI`); **a test mail each way** — to an
`@4lsg.com` address from outside, and from one to an outside mailbox, whose
headers show SPF, DKIM and DMARC pass.

- GO: all of that, with every record DNS only. Nothing a visitor or a mail
  server sees has changed but two things, both decided: a subdomain nobody
  created no longer redirects (the `*` wildcard), and the bulk-mail
  subdomain and the one with the unused masked redirect no longer redirect.
- Undo: at the registrar, the old nameservers back — slow, as (iii) says.
- From here on, DNS changes for `4lsg.com` are made in the firm's
  Cloudflare account, each followed by `zone --account other` (with the
  export edited in the same sitting). A record added at the old host is
  seen by nobody.
- The zone's SSL/TLS mode and its Universal certificate do not matter on
  this route: no record of the zone is proxied, so Cloudflare terminates
  nothing for it here — the certificate visitors see is the custom
  hostname's, on the platform zone.

**(v) Once: the platform** — nothing of the firm's changes here.

"Once: the platform zone" in "A client's own hostname (Cloudflare for
SaaS)", steps 0 to 9, if not done yet: the platform zone is a zone of the
PLATFORM's account, with its fallback origin, its `*/*` route to
`yc-front-door`, its Cache Rule, and the `hosts.cf_custom_hostname_id`
migration applied.

- Proof and GO: `node scripts/frontDoor.js platform` ends `GO`.
- Undo: nothing to undo — no name points at the platform zone yet.

**(vi) `www` first** — it carries almost nothing: every `GET` on it is a
redirect to the apex.

1. Attach it, as it stands. Read-only first, then `--apply`:

   ```
   node scripts/frontDoor.js hostname add --host www.4lsg.com --adopt --dcv txt
   node scripts/frontDoor.js hostname add --host www.4lsg.com --adopt --dcv txt --apply
   ```

   ONE `POST …/custom_hostnames` `{hostname, ssl: {method: "txt", type:
   "dv"}}`, then ONE statement on the row: Cloudflare's id and the adoption
   mark (`cf_adopted_at`). `status`, `is_primary`, `redirect_to_primary` and
   `brand_id` are not in the statement, and the row is read back and
   compared before the commit. Expected: `GO — www.4lsg.com is ATTACHED at
   Cloudflare (custom hostname …) and its row is what it was but for that id
   and the adoption mark … The app serves it on its own road until the
   tenant's DNS changes.` Nothing a visitor sees has changed: the name's DNS
   still names Google.
2. The certificate, BEFORE the name is pointed:

   ```
   node scripts/frontDoor.js hostname status --host www.4lsg.com
   ```

   prints the certificate's TXT validation record whole (name
   `_acme-challenge.www.4lsg.com` and a value — public DNS data, never the
   API token) and reads `the certificate is NOT READY`. (by hand) Create
   that `TXT` record in the firm's zone, and add it to the export file in
   the same sitting. Run `hostname status` again until the verdict reads
   `the certificate is READY (ssl.status "active"). The tenant may now
   REPLACE the name's present record with www.4lsg.com  CNAME  hosts.<pz> —
   DNS only`. A new certificate order may bring a new record: read it on the
   day, never from a note. **If it never reads READY** (it did within three minutes on each real run):
   stop and decide — go on with a gap at the cutover, or release
   (`hostname release`, below) and take the fallback.
3. (by hand) The cutover: in the firm's zone, REPLACE the `www` record with

   ```
   www  CNAME  hosts.<pz>        DNS only (grey cloud)
   ```

   and edit the export to say the same. From this moment requests for
   `www.4lsg.com` go Cloudflare → the platform zone → the Worker → the app.
4. Verify at once:

   ```
   node scripts/frontDoor.js hostname status --host www.4lsg.com
   node scripts/frontDoor.js check --host www.4lsg.com
   node scripts/frontDoor.js prove --host www.4lsg.com
   node scripts/frontDoor.js zone --account other --export local/<the export>.json
   ```

   `hostname status`: `GO — www.4lsg.com is an active client hostname … and
   Cloudflare reports both statuses active; nothing to write`, with a line
   per address family `✓ … answers 401 to a POST — the app's key gate,
   through Cloudflare: the name ARRIVES through the Worker` (a `!` there
   with "no cf-ray" is this machine's resolver still holding the old
   record: wait out its TTL). It never changes the row's status or primary.
   `check`: the host's line reads `… (POST: the row redirects a GET to its
   primary)  401 without a key, through Cloudflare`, and the verdict names
   `prove`. `prove`: client-row proofs, all WITHOUT a key — the keyless
   question by `POST`, then every `GET` asked is the 302 to the same path on
   `4lsg.com`, `no-store`. Expected: `GO — every keyless proof passed
   through the client hostname www.4lsg.com, a host that redirects to its
   primary 4lsg.com; no request carried the session key.` **No session key
   is sent to these names in any stage, now or later**: once adopted they
   are client hostnames to the script.

- Before step 3, `check --host www.4lsg.com` ends `NO-GO — nothing proven
  yet, and nothing wrong: mode accept, www.4lsg.com is an ADOPTED host,
  ATTACHED at Cloudflare as a custom hostname, and the tenant's DNS is not
  pointed at the platform yet …` and `prove` ends `NO-GO — nothing to prove
  yet, and nothing wrong: …` — both exit 1. Neither is a fault, and neither
  is a proof: they are NO-GO so that nothing reading the first word or the
  exit code takes "attached" for "proven". `hostname status` of the same
  state is the stage that says what to do next, and it is a GO (exit 0).
- Do not leave a name attached and unpointed for days: Cloudflare gives up
  on a custom hostname whose DNS never reaches it (the `moved` status,
  deleted after seven days in it — and how long before that, the
  documentation read does not say). `hostname status` is then a NO-GO
  naming `hostname release`; release, and adopt again on the day.
- GO: the four commands of step 4. Leave it an hour (a day is better)
  before (vii), and read the Worker's request and error counts.
- Undo: the old `www` record back (`CNAME` to the Google target the export
  held before step 3), DNS only. Resolvers follow within the record's TTL;
  the name is then served as before, by its Cloud Run domain mapping. The
  custom hostname may stay attached. To detach it too — only after the TTL
  has passed: `node scripts/frontDoor.js hostname release --host
  www.4lsg.com`, then `--apply` (it refuses while the name still answers
  with a `cf-ray`): the custom hostname is deleted, the id and the adoption mark cleared, the row
  left ACTIVE.

**(vii) The apex** — between 10 and 11 AM Israel time (3 to 4 AM US
Eastern), and only after (vi) has settled.

The same four steps with `--apex`:

```
node scripts/frontDoor.js hostname add --host 4lsg.com --adopt --apex --dcv txt
node scripts/frontDoor.js hostname add --host 4lsg.com --adopt --apex --dcv txt --apply
node scripts/frontDoor.js hostname status --host 4lsg.com
```

- `--apex` is what lets a name of two labels through, and it goes on only
  when the name's public `NS` records were read and every one ends in
  `.ns.cloudflare.com` — so it is a NO-GO before (iv) has settled. Without
  the flag the stage refuses an apex and names the flag.
- The certificate first, as in (vi) step 2: the `TXT` record at
  `_acme-challenge.4lsg.com`, then `READY`.
- (by hand) The cutover: delete every `A` and `AAAA` record of the apex and
  add

  ```
  @  CNAME  hosts.<pz>        DNS only (grey cloud)
  ```

  in one sitting; Cloudflare flattens it. The `MX` and
  `TXT` records of the apex are not touched — mail does not pass through
  any of this. Edit the export the same way.
- Verify at once:

  ```
  node scripts/frontDoor.js hostname status --host 4lsg.com
  node scripts/frontDoor.js check --host 4lsg.com
  node scripts/frontDoor.js prove --host 4lsg.com
  node scripts/frontDoor.js zone --account other --export local/<the export>.json
  curl -s -o /dev/null -w '%{http_code}\n' https://app.4lsg.com/api/version     # 200, and curl -sI shows NO cf-ray
  ```

  `prove`, without a key: the diagnostic route answers the app's `401`
  through Cloudflare over each address family; `/index.html`, `/scripts.js`
  and `/portal/login.html` are dead ends (a 302 to a site or a 404,
  `no-store`, never a 200); `/api/manage-config` answers 200 twice and not
  from Cloudflare's cache. Expected: `GO — every keyless proof passed
  through the client hostname 4lsg.com; no request carried the session
  key.` **If a dead end answers 200, undo NOW** — the staff app is showing
  on the public name. `zone` marks the apex `CNAME` with a `!` — flattened,
  so compared at the API only — and still asks the apex `MX` and `TXT` at
  each nameserver.
- GO: the commands above, then "In a browser".
- Undo: delete the apex `CNAME` and put the `A` / `AAAA` records back as the
  export held them before the cutover (keep that copy of the export) — DNS
  only. This is the undo for any doubt, at any later hour: it needs no
  script, no deploy and no login but the firm's Cloudflare account. Then,
  after the TTL, `hostname release --host 4lsg.com` if the hostname is to
  be detached as well.

**(viii) The Cloud Run domain mappings stay — they are the undo**

Both names keep their Cloud Run domain mapping, indefinitely (decided); do
not delete one as tidying-up. What the script does with these rows does not
depend on the mappings — the rows carry the adoption mark, and that is read
from the database:

- `hostname remove` REFUSES both rows, always, mapping or no mapping, and
  names `hostname release`: a row with the mark is never switched off by
  the script (the name would go on arriving with no active row; every link
  sent on it would be dead);
- `hostname release` deletes the custom hostname and clears the id and the
  mark, and leaves the row active. This is the one stage that needs the
  mapping: it refuses a name whose mapping is gone, another service's, not
  ready or unread, because the row it leaves behind would be an active host
  nothing serves;
- so with a mapping DELETED the name has no scripted way off the platform:
  put the mapping back, or leave the hostname attached. And while the name
  is attached but not yet pointed ((vi) steps 1–2), a deleted mapping means
  nothing serves it: `hostname status` and `check --host` say so as a
  NO-GO;
- `check --host` prints the line `the road of its own of <host> (an ADOPTED
  host)` — ✓ for a mapping of the service that is Ready with its
  certificate provisioned, `!` when it could not be read, is not ready, is
  another service's or is gone. Run `check --host 4lsg.com` monthly and
  read that line.

The mapping is read with `gcloud beta run domain-mappings describe --domain
<host> … --format=json`. Read against the live service on 2026-12-16: a
mapping answers `spec.routeName` (the service) and `status.conditions` with
`Ready`, `CertificateProvisioned` and `DomainRoutable`, all `True`; a name
with no mapping answers `NOT_FOUND: Resource '<host>' of kind
'DOMAIN_MAPPING' in region … does not exist`. Only that answer — naming the
host and that kind — reads as "there is none"; any other failure, a "not
found" about something else included, reads "was not read".

UNVERIFIED whether Google renews a domain mapping's certificate while the
name's DNS points elsewhere. If it does not, that line turns `!` ("exists
but is not ready") when the certificate lapses; from then the undo by DNS
leads to a certificate error, `release` refuses, and the only road is the
platform.

**(by hand) In a browser** — after (vii)

On `https://4lsg.com`: a landing page and its form (submit a test lead and
find it in the hook's executions), an external form link with a real
`case_id`, a booking link, a manage link, a short link, an unsubscribe link
from a test mail, a button (`/c/…`) link. On `https://app.4lsg.com`: sign
in; open a form from a case (the app host's redirect to `4lsg.com`). Then
`email_log` / the provider: a test mail to and from the domain.

**Later: the bulk-mail subdomain's redirect** — a step of its own, only
after (vii) has settled. Until it runs, that subdomain does not redirect. Its
real name is in the local export file (the redirect the export marks
dropped "a rule replaces it later"); `<sub>` stands for it here.

1. (by hand) The firm's account → the zone → DNS → Records → add a record for `<sub>` that
   exists only to be proxied (Cloudflare's own suggestion for a name with
   no origin is an `AAAA` to `100::`; UNVERIFIED here) → **Proxied**. The
   records under `<sub>` are not touched and stay DNS only.
2. (by hand) Rules → Redirect Rules → hostname equals `<sub>.4lsg.com` →
   301 to `https://4lsg.com` (by intent; the dashboard wording is
   UNVERIFIED).
3. Add that one record to the export file — it is now part of what the zone
   is meant to hold — and run `zone --account other --export … --proxied
   <sub>.4lsg.com`. `curl -sI http://<sub>.4lsg.com/`
   is the 301.

- Nothing of the platform is involved: `<sub>` is no custom hostname and no
  Worker sees it; the redirect rule answers before any origin is asked.
  This is the one place the firm's zone's own SSL/TLS settings and
  Universal certificate matter (an https request for `<sub>`).
- Undo: delete the rule and the record (and the export's line). `<sub>` is
  then as it was after the nameserver change: not redirecting.

**Rollback, step by step**

| After | Undo | What it costs |
|---|---|---|
| (i), (ii) | delete the zone in the firm's Cloudflare account | nothing: nobody asked it |
| (iii) the nameserver change | the old nameservers back at the registrar | SLOW — up to two days of the world asking either set; harmless only while both hold the same records, which `zone` showed |
| (v) | nothing to undo | — |
| (vi) step 1, (vii) attached | `hostname release --host <host> --apply` | nothing: the name never pointed at the platform |
| (vi) step 3, (vii) the cutover | the name's old record back, DNS only | up to the record's TTL of resolvers still on the platform |
| the bulk-mail subdomain's redirect | delete the rule and the record | the subdomain stops redirecting again |
| any time, Cloudflare itself failing | the same DNS undo — if the firm's dashboard answers. If it does not: the nameservers back at the registrar (hours to days) | the reason to keep the old DNS host's records for a while |

Order of an undo: the DNS record FIRST, its TTL, then `release` — never the
release while the name still points at the platform (the stage refuses on a
`cf-ray`; what it cannot see is another resolver's cache — hence the TTL).
The rows are never switched off: they were active before this section and
the app needs them on the direct road too.

**What the stages show, and what they do not**

`hostname add --adopt`: the row is an active public row, the name has a
road of its own, the platform zone is in order, (with `--apex`) the zone is
hosted at Cloudflare — and that the id and the adoption mark were written,
and nothing else. `hostname status`:
Cloudflare's two statuses, the TXT record while one is wanted, and — once
both are active — whether the name, asked without a key from this machine,
arrives through the Worker. `check --host`: the platform zone, the custom
hostname record, the name's own road, the keyless answer. `prove --host`:
the keyless proofs of a client hostname, and nothing that needs a key.
`zone --account other`: the records — the old host against the export, the
export against Cloudflare's list and against each assigned nameserver —
that the zone is in the firm's account and not in the platform's (as far as
the token sees), and not a record at a name nobody listed.

Never shown by any stage: a page, a form submission, a booking or a mail —
"In a browser"; the host the app derived, the visitor's address and the
uploads on THESE names (each needs the key; they are proven with it on an
app host); the Workers plan; the platform zone's Cache Rule itself (only
its effect on one path); a redirect rule; what the allowlist serves beyond
`/api/manage-config`; an instance that has not loaded its host list (in
`accept` it serves a request for a public host UNGATED — the staff app on
`4lsg.com` — exactly as it does today on the direct path; `enforce` answers
421 there); whether the firm's record is proxied (O2O) — `zone` marks a
proxied record ✗ unless it was named with `--proxied`.

**The order relative to `enforce`**

This section does not make `enforce` possible by itself: `app.4lsg.com` —
the `app_url` host, where every webhook sender, the Gmail ingest and the
OAuth redirects arrive — is still a direct domain mapping after it, and
under `enforce` every request to it would be a 403. The order is: this
section → the app host behind the Worker (its own section, not written) →
the list below → `enforce`, by the env var.

The "Before `enforce`" list of `ref/plans.md`, each item as the code stands
at the commit this section was written on:

| Item | Status |
|---|---|
| The loopback exemption, measured on every path | DONE for the two ways in that exist: the direct `app.4lsg.com` domain mapping and the service's own `run.app` URL as the Worker calls it both measured link-local, not loopback (2026-12-08, `ref/plans.md`). `prove --direct` asks the `app_url` host only; no stage asks the `run.app` URL from a caller that is not Cloudflare, and `prove` prints the Worker path's socket on every run. Measure again after the app host goes behind the Worker |
| A cold `enforce` instance must not hold a request for the `app_url` host 3 s | MISSING. `lib/frontDoor.js` `middleware` waits for the host list (`READY_WAIT_MS`) on every front-door request of an instance that has none, whatever the host |
| Rotation order: the row, the wait, then the Worker | DONE — the `rotate` stage |
| A rotation without a refused request: one awaited re-read on a mismatch | MISSING. `secretMatches` compares against the cached settings and never re-reads |
| The Scheduler job URLs exact | DONE in code (`DIRECT_PATHS` is exact and anchored); the two jobs' URLs live in their own config and are not checked by anything |
| Direct callers not known from the repository | OPEN — an inventory in other consoles (each webhook sender's host, uptime checks). No code can close it. Known: `CLOUD_TASKS_TARGET_URL` is not set on the service (read 2026-12-19), so Cloud Tasks call the `app_url` host |
| `enforce` off by gcloud, rehearsed once | NOT DONE (no record of a rehearsal). The command is in `ref/plans.md` |
| A health path | NOTHING TO DO while the startup probe is TCP; a configured HTTP probe needs a `DIRECT_PATHS` entry first |
| The global body parsers ahead of the key gate on the diagnostic route | LEFT — a server-wide cleanup, not this arc's |
| Whether limiter keys group an IPv6 /64, and whether log rows record the visitor's address ("decide before the crossover") | UNDECIDED. Both matter more from (vii) on: every public request then carries the visitor's address in `x-yc-client-ip` while `req.ip` names Cloudflare |
| The firm's public hosts proven by `prove` | RUN 2026-12-19: `prove --host` GO for `www.4lsg.com` and `4lsg.com`, keyless — on the tenant route they are client hostnames (S5e) — and a booking made, opened by its manage link and cancelled on `4lsg.com` by hand; what needs the key (the host the app derived, the visitor's address, the uploads, the cross-host cache proof) is proven on an app host. The whole-host proofs with the key (S5d) are the fallback's |

UNVERIFIED in this section, beyond what is marked where it stands. `zone`
read GO against the real accounts before and after the nameserver change
(2026-12-17, 2026-12-19): that shows the common path of the first three
items and none of their edge cases:

- Cloudflare's DNS-record API as `zone` reads it: the list's paging
  (`page`, `per_page`, `result_info.total_pages` / `total_count`), the
  `proxied` flag, a `TXT`'s content as quoted strings, `ttl` 1 meaning
  automatic and answered as 300 s, the content form of `SRV` and `CAA`
  records, and `name_servers` on the zone. Each is read defensively: a page
  that is full without paging information, a total that is not the number
  read, or a record without type, name and content as text is a NO-GO,
  never "that was all";
- what node's resolver returns from an authoritative nameserver for a
  delegated name (taken to be "no record": a `!`), for a wildcard name
  asked literally, and for an `A` question at a name that is a `CNAME` to
  another name of the same zone (if the server adds the target's address,
  the stage reads an `A` record there);
- the OLD DNS host as `zone` asks it: that the registrar's nameservers
  answer a direct question from this machine at all, that both answer the
  same, that a name nobody made is answered only where there is a wildcard,
  and that a URL redirect shows as an address or a `CNAME` of the
  registrar's redirect server at that name. Only IPv4 addresses of a
  nameserver are asked;
- `gcloud info --format=json(installation.components)` — how the script
  learns whether gcloud's `beta` component is installed — was read on one
  machine only (Google Cloud SDK 573.0.0: an object keyed by component id).
  An answer of another shape reads "was not read", and `gcloud beta` is not
  run;
- what a custom hostname's `ssl.validation_records` hold beyond what was
  seen — two records of one `txt_name`, each with a `txt_value` and a
  `status` (the stand-in gives one);
- whether Google keeps a domain mapping's certificate renewed while the
  name's DNS points elsewhere ((viii));
- that `www`'s live row redirects to the primary;
- (fallback only) that a request Cloudflare proxies to Google's front end
  for these names (a route failing open, or a route deleted under a proxied
  record) is served at all, and what the zone's own features do to an
  answer that came from a Worker route;
- a proxied placeholder record and a redirect rule for the bulk-mail
  subdomain;
- the dashboard wording of every step that is not quoted.

#### FALLBACK — a Worker route on the firm's zone

Not the procedure. It is kept for one case: the tenant route cannot be made
to work for these names. It worked (2026-12-19), so this was not needed.
**It contradicts the 2026-12-16 ruling** — a route can only name a
Worker of the zone's OWN account, so the zone `4lsg.com` would have to be a
zone of the account that holds `yc-front-door` — and taking it is Fred's
decision, not a step anybody falls into. Built and rehearsed against the
stand-in only (step 14 of the rehearsal); no step has run.

What it is: the two names go behind the Worker as WHOLE hostnames, each by
ONE route — `4lsg.com/*` and `www.4lsg.com/*` — while their DNS records
keep naming Google and are switched to **Proxied**.

- Whole-hostname routes, not the path routes of a brand's host: the
  app answers every path of these names, and a path left unrouted would
  reach the app without the secret.
- A ROUTE, not a Custom Domain: a route runs in front of the record that is
  already there, so the undo is one switch on that record. A Custom Domain
  replaces the record, and Cloudflare refuses one "on a hostname with an
  existing CNAME DNS record" (read 2026-12-11). `check` marks one ✗ and
  `prove` refuses it.
- Fail closed. No route for `app.4lsg.com` and no wildcard route.
- The rows must NOT hold a custom hostname id (`hostname release` first):
  with one, `check` and `prove` judge the name as a client hostname.

Before it, beyond "What must be true first": the zone is an ACTIVE zone of
`CLOUDFLARE_ACCOUNT_ID` (`check --host 4lsg.com` — "zone 4lsg.com: in the
configured account"; `zone` WITHOUT `--account other`); SSL/TLS → Overview
reads **Full (strict)** (by intent; the wording is UNVERIFIED), with Rocket
Loader, Email Address Obfuscation and Bot Fight Mode off; the Universal
certificate reads **Active** (SSL/TLS → Edge Certificates) — until it does,
a proxied record of the zone answers a certificate error; and `check --host
<host>` prints `Cloud Run domain mapping of … (the undo)` ✓.

1. **(a) (by hand) The Cache Rule**, in the zone `4lsg.com`: step 6 of the
   main list for both hostnames (one rule, expression `(http.host in
   {"4lsg.com" "www.4lsg.com"})` — by intent, UNVERIFIED in the dashboard).
   Never a rule for the zone as a whole: `app` is in it. Undo: delete it.
2. **(b) (by hand) The routes, while both records are DNS only**: Workers &
   Pages → `yc-front-door` → Settings → Domains & Routes → Add → Route →
   zone `4lsg.com`: `www.4lsg.com/*`, then `4lsg.com/*`, fail closed, no
   scheme in the pattern. On a DNS-only record a route does nothing.
   Verify: `check --host <host>` ends `GO — mode accept, <host> is a public
   host of the firm and the whole hostname goes to the Worker. Next: node
   scripts/frontDoor.js prove --host <host>`. Undo: delete the routes —
   only while both records are DNS only.
3. **(c) `www`: its record to Proxied.** Verify at once:

   ```
   node scripts/frontDoor.js check --host www.4lsg.com
   export YC_SESSION_KEY=…          # a session key holding sql.ro
   node scripts/frontDoor.js prove --host www.4lsg.com
   node scripts/frontDoor.js zone --export local/<the export>.json --proxied www.4lsg.com
   ```

   `prove` asks the keyless question by `POST`, requires every `GET` of the
   boundary's paths to be the 302 to the same path on `4lsg.com`, and only
   then sends the key, by `POST`, to the diagnostic path alone. Expected:
   `GO — every proof passed through the firm's public host www.4lsg.com.`
   (with `— EXCEPT the cross-host cache proof …` while no other app row is
   wholly routed). Undo: the record back to **DNS only** — one toggle.
4. **(d) The apex: every `A` and `AAAA` record to Proxied**, in one
   sitting, in the quiet window. Verify: `check --host 4lsg.com`, `prove
   --host 4lsg.com`, `zone … --proxied 4lsg.com,www.4lsg.com`, and
   `app.4lsg.com/api/version` still 200 with no `cf-ray`. `prove`, before
   the key: `/`, `/login`, `/index.html`, `/scripts.js` and `/api/version`
   each a dead end, `/api/manage-config` 200 twice and not cached,
   `/theme.css` twice, not cached and byte-for-byte the app's own; with the
   key: `host_kind` public on a row with no brand, the visitor's address
   per family, the two uploads, the cross-host cache proof. Expected: `GO —
   every proof passed through the firm's public host 4lsg.com.` **A dead
   end answering 200: undo NOW.** Undo: the records back to DNS only.

Order of an undo here: the RECORD first, the route after, the Cache Rule
last — never the route while the record is proxied (the requests would
reach the app without the secret).

### Taking a host back out

A client's own hostname: `hostname remove`, in its section above. The firm's
own hosts: the name's old DNS record back, then `hostname release`, in
their section above. Any other
host: delete the route or the Custom Domain (step 7's undo). That alone takes the
host off the Worker. The rule, the row, the Worker and the secrets can stay:
none does anything without one of the two.

### Everything back to before

1. Delete every route and every Custom Domain of the Worker.
2. `gcloud run services update svpcac --region us-east1 --project lsg-api-425223 --remove-env-vars FRONT_DOOR_MODE`
   — for the first tenant only: in mode `off` the app refuses every other
   tenant's hosts ("The tenant registry").
3. Optional: the Cache Rule, the `hosts` row (`status = 'off'`), the two
   secret rows, the Worker.

### `enforce`

Not this runbook. What it still needs is the "Before `enforce`" list in
`ref/plans.md`; the first item is what `prove --direct` measures. Where each
item stands, and what comes between the firm's public hosts and `enforce`:
"The firm's own hosts (4lsg.com, www)", "The order relative to `enforce`".

## Facts worth knowing

- **Uploads.** Cloud Run's quota page gives 32 MiB as the largest HTTP/1
  request ("Limit applies if using HTTP/1 server", read 2026-12-08), with or
  without the Worker; Cloudflare's own cap on the zone's Free plan is 100 MB.
  If that page is right, an asset or video upload above 32 MiB through the
  app is refused by Cloud Run TODAY, whatever the code allows (500 MB) —
  nobody has tried one, so this is UNVERIFIED in practice, and it is outside
  this arc. Client documents do not pass through the app at all (the browser
  sends them to Dropbox on a temporary upload link); the uploads that do are
  assets and videos (`routes/api.assets.js`, `routes/api.videos.js`), e-sign
  PDFs (25 MB) and AI / PDF tool files (20 / 25 MB). `prove` uploads 20 MB.
- **`wrangler secret put` deploys a new Worker version at once**, and on a
  Worker that does not exist it creates an empty one without asking. The
  script checks the Worker exists before it writes anything.
- **wrangler writes a debug log** for every command; the script points it at a
  temporary directory and removes it.
- **wrangler's config is named to it** (`--config …/wrangler.toml`). Left to
  look for itself it takes a `wrangler.json` or `wrangler.jsonc` before the
  `.toml`, from this directory or any directory above it.
- **The rehearsal.** `node scripts/front-door/stubRun.js` runs these same
  stages, as the same commands, with the real pinned wrangler against a local
  stand-in for Cloudflare's API and a scratch database, and asserts what
  wrangler sent. It shows what the script and wrangler DO. What it does NOT
  rehearse:
  - a real API token: under `FRONT_DOOR_STUB=1` the script refuses any
    `FRONT_DOOR_CF_API_TOKEN` / `CF_FULL_ACCESS_TOKEN` that is not a fake
    (`stub-…`), so a token exported in the shell is never sent to a
    stand-in over plain HTTP;
  - what Cloudflare itself would refuse — the stand-in accepts any secret
    name and any size;
  - the two waits at their length (75 s, 30 s): the rehearsal cuts both to a
    fraction of a second;
  - a Worker last changed in the dashboard: the stand-in always says the last
    deploy was wrangler's, so wrangler's "the remote configuration differs"
    warning, and whatever it then does without a terminal, has never run
    here. Do not edit the Worker's settings in the dashboard; if someone did,
    read `deploy`'s output line by line;
  - a Worker in front of `prove`: for an app host, a brand's public host and
    a portal host the stand-in answers as the app does for a request the front door
    sent — for a portal host from a copy of the app's allowlist, which
    `tests/frontDoorScript.test.js` holds to `routes/pageLanding.js` line by
    line. That shows which proofs the script asks and what it concludes, not
    that a Worker forwards anything, nor what Cloudflare does to a path on
    the way;
  - the login: the rehearsal gives wrangler a token, so the OAuth refresh and
    an expired login never run there (the read-only `check` is what shows the
    real login works);
  - the git check of `--apply` (the rehearsal skips it with a flag the script
    accepts in a rehearsal only);
  - a portal host attached as a custom hostname (step 15b): the stand-in
    turns the hostname and its certificate active when the rehearsal says
    the tenant's record exists, answers the name from the same copy of the
    portal allowlist, and "the name does not resolve" is a table the
    rehearsal hands the script. It shows what the stages send, write and
    conclude — not that Cloudflare validates over HTTP once a tenant's
    `CNAME` exists, that the platform zone's Cache Rule keeps a `.js` file
    of a custom hostname out of the cache, or what a resolver answers.
