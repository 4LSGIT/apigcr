# Front door runbook — putting a host behind the Worker

For the person at the keyboard. Each step says what it does, the exact
command or dashboard path, what GO looks like, what to do on NO-GO, and how
to undo it. Why any of this exists: `ref/plans.md` "Front door, hosts and
routes"; the contract: `ref/AI_CONTEXT.md` §0 "Front door" and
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
| `local/front-door.env` in the main checkout (gitignored, mode 600) | `CLOUDFLARE_ACCOUNT_ID` (the IT account — the only one the Worker may go to), `FRONT_DOOR_OTHER_ACCOUNT_ID` (the other account wrangler is logged in to — it must differ from the first and is masked in every line; by itself it stops nothing), `WRANGLER_VERSION` (exact), and **`FRONT_DOOR_APP_ZONE`** — the platform domain app hosts live under. That zone is the guard against the wrong account: `check` marks it ✗, and `deploy`, `secret` and `rotate` refuse, unless Cloudflare lists the zone as a zone of `CLOUDFLARE_ACCOUNT_ID`. With the two ids swapped in the file everything else would pass — wrangler's login lists both accounts. |
| wrangler logged in | `npx wrangler@<WRANGLER_VERSION> login` once, in a terminal. The script never logs in. If a stage says the login has expired, log in again and repeat the stage. A `CLOUDFLARE_API_TOKEN` in the shell is ignored on purpose: wrangler is given a short list of environment variables (`PATH`, `HOME`, `TMPDIR`, the locale, the proxy variables, `XDG_CONFIG_HOME`) and nothing else, so only the login counts. |
| the network, the first time | `npx` fetches the pinned wrangler from the npm registry when it is not in the cache yet (the version is pinned; nothing checks the package's integrity). Step 1 warms the cache. A registry outage is a NO-GO that changes nothing. |
| gcloud logged in | `gcloud auth login`. Needed by `check` (the mode, the log) and by `secret` the first time (it reads the service URL from gcloud so nobody types it, and checks the service holds no `FRONT_DOOR_SECRET` env var). |
| a session key holding `sql.ro` | for `prove` only, in the environment: `export YC_SESSION_KEY=…` — never an argument. `prove` sends it only to a host the database names: an active `hosts` row or the app's own host — and on a public host only to a URL that a `yc-front-door` route covers, after the routes were read and the path answered `401` without a key. |
| the Cloud SQL proxy | started by the script itself, as every migration script here. |
| for a client's own hostname only | `FRONT_DOOR_PLATFORM_ZONE` in the same file (optional there: `FRONT_DOOR_CNAME_TARGET`, default `hosts.<zone>`, and `FRONT_DOOR_FALLBACK_ORIGIN`, default `fallback.<zone>`), and a Cloudflare API token in the environment — `FRONT_DOOR_CF_API_TOKEN`, else `CF_FULL_ACCESS_TOKEN` (`.env` is read for it). See "A client's own hostname (Cloudflare for SaaS)". |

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
```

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
  routed paths, so the Worker never sees that request.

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

### Another host

Steps 5 → 6 → 7 → 8 with the new `<host>` — for another APP host. `prove`
picks its proofs by the role of the host's active `hosts` row. For an app row
(and for the app's own host) it requires the origin to call the host `app`
(`host_kind`) and `/scripts.js` through the Worker to equal the app's own,
byte for byte.

A BRAND's public host whose website is hosted somewhere else, with only some
of its paths routed to the Worker, is the next section. A PORTAL host — a
hostname that serves the client portal and nothing else — is the one after
it; `prove` requires the origin to call such a host `portal`.

Putting a FIRM's public host (the firm's website name, the whole hostname)
behind the Worker is not this runbook: it is the crossover, with its own
order and its own proof (`ref/plans.md`, "Front door"). The `host` stage
writes app rows, a brand's public rows and portal rows, never a firm's
public row (`--public` without `--brand` is refused). `prove` on a firm's public row
runs the public proofs of the next section, which ask two paths and say
nothing about a whole hostname: the crossover is not covered by them.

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

The eight routes — the script holds the same list (`PUBLIC_ROUTE_PATHS` in
`scripts/front-door/lib.js`), and `check` requires every one of them:

| Route pattern | What it carries |
|---|---|
| `<host>/b/*` | booking pages |
| `<host>/book/*` | booking pages |
| `<host>/api/book/*` | the booking pages' own calls |
| `<host>/m` | the manage page with no token |
| `<host>/m/*` | manage pages |
| `<host>/api/m/*` | the manage pages' own calls |
| `<host>/api/manage-config` | the booking and manage pages' configuration |
| `<host>/api/readonly/front-door*` | the diagnostic route — for `prove` |

How Cloudflare reads a pattern (its Routes page, read 2026-12-09): the only
operator is `*`, at the start of the hostname or the end of the path; the
path is case sensitive; and a pattern is matched against the WHOLE URL, the
query string included. So `<host>/m` and `<host>/api/manage-config` cover
those exact URLs only — the same path with a `?query` is the brand's own
site's (the pages do not ask them that way) — and the diagnostic route ends
in `*` because `prove` asks it with a query string.

Never `<host>/m*`: it takes every path that begins with `/m` — `/media…`,
`/mediation…` — away from the brand's own site.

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

In the BRAND's zone: Caching → **Cache Rules** → **Create rule**, rule name
`front door: bypass`, **Edit expression**, and this expression (written by
intent; UNVERIFIED in the dashboard):

```
(http.host eq "<host>" and (starts_with(http.request.uri.path, "/b/") or starts_with(http.request.uri.path, "/book/") or starts_with(http.request.uri.path, "/api/book/") or http.request.uri.path eq "/m" or starts_with(http.request.uri.path, "/m/") or starts_with(http.request.uri.path, "/api/m/") or http.request.uri.path eq "/api/manage-config" or starts_with(http.request.uri.path, "/api/readonly/front-door")))
```

then Cache eligibility → **Bypass cache** → **Deploy**. The hostname AND the
routed paths, not the hostname alone as in step 6: a hostname-wide rule
would switch Cloudflare's cache off for the brand's own pages too, which are
not ours to slow down. `prove` judges the rule on `/api/manage-config` only.

- Undo: delete the rule.

**(c) (by hand) The routes**

Cloudflare dashboard → **Workers & Pages** → `yc-front-door` → **Settings** →
**Domains & Routes** → **Add** → **Route** → zone: the brand's zone; one
route for each of the eight patterns above, Worker `yc-front-door`, failure
mode fail closed (the dashboard's wording for the choice is UNVERIFIED).

Why fail closed, and what the script cannot see: Cloudflare's Workers limits
page (read 2026-12-09) gives a Free-plan account "a daily request limit of
100,000 requests, resetting at midnight UTC", and two things a route can do
past it — fail open, "Bypasses the Worker. Requests behave as if no Worker
is configured.", or fail closed, "Returns a Cloudflare `1027` error page.
Use this for security-critical Workers." — set per route ("You can configure
the fail mode by toggling the corresponding route"). The page does not say
which one a new route gets. On a public host "as if no Worker is configured"
means the brand's own site answers the path. `check` and `prove` cannot
read a route's failure mode: with a fail-open diagnostic route and the
account past its limit, `prove`'s requests carrying the session key would
go to the brand's site. Do not run `prove` on a day the account is near its
daily limit.

Routes, never a Custom Domain, and never `<host>/*`: either hands the whole
hostname — the brand's own site — to the Worker and so to the app. `check`
marks both ✗, and any other route of the hostname that names `yc-front-door`
and is not one of the eight.

When an older Worker already holds routes for these paths:

- a route whose pattern is one of the eight: do not delete and re-add — edit
  it in place (the zone → Workers Routes → the route → Edit; wording by
  intent) and change its Worker to `yc-front-door`;
- an older `<host>/m*` is not one of the eight: DELETE it and add
  `<host>/m` and `<host>/m/*`. Until it is deleted `check` shows it as a
  `!` "route overlapping an expected path";
- add what the older Worker never had (the diagnostic route).

Between the first and the last edit `check --host <host>` ends NO-GO with a
✗ "route covering `<host>`" line that lists the expected routes still naming
the older Worker; that is expected, and it clears when the last one is
repointed. Routes of the hostname that are neither `yc-front-door`'s nor one
of the eight are the brand's own and are listed without a mark.

- Undo: for each route, change its Worker back to the older one in the same
  dialog (and put its `/m*` back in place of `/m` and `/m/*`) — or delete
  the route, after which the brand's own site answers that path.

**(d) `check --host <host>`**

```
node scripts/frontDoor.js check --host <host>
```

For a public row `check` says itself whether the routes are right:

- ✓ "expected routes of `<host>`: all 8 name yc-front-door", and GO
  "all 8 of its expected routes name the Worker" → (e).
- GO "N of its 8 expected routes do not exist: …" names exactly the missing
  ones → (c), then `check` again. It never points at `prove` while one is
  missing.
- NO-GO with a ✗: expected routes still naming another Worker (repoint);
  a route or a Custom Domain that sends more of the hostname to
  `yc-front-door` than the eight (delete it); the routes or the Custom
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
path; the redirect check (`/p`) and the `/scripts.js` checks are not run —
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
  (a)). `cache`: (b). `manage-config`: that route. `from_front_door`: step
  3. `path %2F` "must end in *": the diagnostic route lacks its `*`. On
  any NO-GO that is not this machine's network, put the routes back ((c)'s
  undo) before finding out why.

What `prove` does not test there: the six routes it never asks (`/b/*`,
`/book/*`, `/api/book/*`, `/m`, `/m/*`, `/api/m/*` — `check` shows they
exist, not that they work); a booking or a manage page as a browser shows
it; a redirect; anything of the brand's own site.

**(f) (by hand) A booking link and a manage link**

Open one booking link and one manage link of the brand on `https://<host>`
in a browser, and book or change nothing that is not a test. That is the
proof of the six routes `prove` does not ask.

The diagnostic route stays: it is one of the eight `check` requires. What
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
repeated here. The zone of `<host>` must be a zone of
`CLOUDFLARE_ACCOUNT_ID`; the script takes it to be the host's last two
labels, as in the section above, and reads the zone's route list as one page
(UNVERIFIED whether Cloudflare pages it).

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

- Verify: `prove` reads `cf-cache-status` on `/portal/portal.js` — a `.js`
  file is what Cloudflare caches unasked.
- Undo: delete the rule.

**(c) (by hand) The Custom Domain, or the route `<host>/*`**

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
- NO-GO with a ✗: another Worker's route covers the hostname and is not
  known to lose to ours, or the hostname is a Custom Domain of another
  Worker.

It asks the host for the diagnostic path without a key, not `/api/version`
(a 404 on a portal host): "401 without a key, through Cloudflare — the app's
key gate" is the ✓. Anything else is printed as a fact with its reason — the
hostname not routed yet, the Worker without its secret, the mode off, or the
row under a minute old.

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
- That route precedence between a Custom Domain and a zone route is as the
  script assumes is UNVERIFIED: with both on one hostname, `prove` refuses
  whenever either names another Worker.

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
hostname to `check`, `prove` and `hostname remove`. Below, `<host>` is the
client's hostname and `<pz>` the platform zone.

Built and rehearsed against a stand-in API only: no stage of this section
has run against the real account, and the platform zone is not in the
account yet. Every Cloudflare fact below was read in Cloudflare's
documentation on 2026-12-10 unless it is marked UNVERIFIED.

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
- **The row is born `pending`.** `lib/publicHosts.js` loads `active` rows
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
1. (by hand) Add `<pz>` to the IT account as a zone and wait until it is
   active. It is a zone of its own: the script refuses a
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
5. (by hand) The Cache Rule of step 6 on `<pz>` (the zone the request
   enters by is the one whose rules apply — UNVERIFIED for a custom
   hostname; `prove` asks one JSON answer twice and fails on a cache hit).
6. (by hand) Workers Routes of `<pz>`: `*/*` → `yc-front-door`, and NO
   other route. Cloudflare: "a more specific route can override it", and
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
9. `node scripts/frontDoor.js platform` — read-only. GO when the zone is an
   active zone of the account, `*/*` names the Worker and nothing else is
   routed, the fallback origin is the configured one and active, the quota
   is not at the API's cap, no custom hostname equals the zone's name, no
   `hosts` row does either, and the app runs mode `accept` or `enforce`. It
   prints the quota in use.

**Per hostname**

1. `node scripts/frontDoor.js hostname add --host <host> [--brand <id>]` —
   read-only: what `--apply` will do. No `--brand` = a host of the firm.
   With `--apply` (a clean checkout of a landed commit): ONE
   `POST …/custom_hostnames` `{hostname, ssl: {method: "http", type: "dv"}}`,
   then the row — `public`, `pending`, not primary, no redirect, the id.
   It prints the ONE record the client adds, at whoever runs their DNS:

   ```
   <host>  CNAME  hosts.<pz>
   ```

   Refused, nothing written: the app in mode `off` (or a mode that could
   not be read); a name under the platform zone or the app zone; a brand that
   is missing or retired; a row of that name with another role, another
   owner, no id while active (a path-routed host), or status `off` (a
   removed hostname is not added again over its old row). Run again it
   creates nothing twice: a hostname Cloudflare already has is used, a POST
   whose answer was lost is found by name. If the row cannot be written
   after the POST, the NO-GO says the hostname exists with no row and gives
   both ways out.
   An apex (`their-firm.com`) cannot carry a CNAME, and Cloudflare's own apex
   proxying is an Enterprise add-on: the stage refuses a name of fewer than
   three labels. A three-label apex (`their-firm.co.uk`) passes that check
   and fails at the client's DNS — use a subdomain.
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

**Taking it back out**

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

**When Cloudflare's view changes under an active row.** `hostname status`
and `check --host` are a NO-GO naming `hostname remove` when the hostname is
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
- that the app's `421` reaches the caller unchanged through Cloudflare for
  a custom hostname (the keyless question before activation expects the
  app's status, `Cache-Control`, content type and body as sent);
- whether the list endpoint's `hostname` filter is exact (the script reads
  every page it returns and compares by equality itself);
- the body of a `401` / `403` (only the HTTP status is read);
- the error code of a POST for a hostname that exists (the script lists by
  name before it posts, and again after a POST that did not answer success);
- the answer for a fallback origin that was never set, and the envelope of
  the quota and DELETE answers beyond the documented `result`;
- the dashboard wording of steps 2 to 6 beyond what is quoted;
- that the zone's Cache Rule applies to a custom hostname's requests.

### Taking a host back out

A client's own hostname: `hostname remove`, in its section above. Any other
host: delete the route or the Custom Domain (step 7's undo). That alone takes the
host off the Worker. The rule, the row, the Worker and the secrets can stay:
none does anything without one of the two.

### Everything back to before

1. Delete every route and every Custom Domain of the Worker.
2. `gcloud run services update svpcac --region us-east1 --project lsg-api-425223 --remove-env-vars FRONT_DOOR_MODE`
3. Optional: the Cache Rule, the `hosts` row (`status = 'off'`), the two
   secret rows, the Worker.

### `enforce`

Not this runbook. What it still needs is the "Before `enforce`" list in
`ref/plans.md`; the first item is what `prove --direct` measures.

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
    accepts in a rehearsal only).
