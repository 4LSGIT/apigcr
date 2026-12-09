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
| a session key holding `sql.ro` | for `prove` only, in the environment: `export YC_SESSION_KEY=…` — never an argument. `prove` sends it only to a host the database names: an active `hosts` row or the app's own host. |
| the Cloud SQL proxy | started by the script itself, as every migration script here. |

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

A new revision takes the traffic; nothing is refused in `accept`. From the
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
primary. Refuses a name that is not lower-case DNS syntax, that is already a
row of another role, off, or carrying a brand, or that is not under
`FRONT_DOOR_APP_ZONE` (a firm's own domain takes `--allow-other-zone`).

- GO. Wait a minute before step 7: each instance reads the host list every
  60 s.
- Undo: SU db console, `UPDATE hosts SET status = 'off' WHERE hostname = '<host>'`.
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
apply to your traffic" — deploy the rule anyway. A firm's own domain (Cloudflare
for SaaS, a later slice) cannot be a Custom Domain: those take a route.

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

Read-only. Through the host it asks the app's diagnostic route what the origin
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
  never reaches an app host asking for the same path. Run it again when a
  public host is routed.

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
passes only for an app host: it requires the origin to call the host `app`
(`host_kind`) and `/scripts.js` through the Worker to equal the app's own,
byte for byte. A PUBLIC host fails both by design.

Putting a PUBLIC host (a firm's website name) behind the Worker is not this
runbook: it is the crossover, with its own order and its own proof
(`ref/plans.md`, "Front door"). The `host` stage writes app rows only, and
`prove` is not taught the public case.

Whatever the kind, route only hosts that are a public row, an app row or the
`app_url` host — in `accept` the app serves the staff app for any other host
the Worker sends.

### Taking a host back out

Delete the route or the Custom Domain (step 7's undo). That alone takes the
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
  - what Cloudflare itself would refuse — the stand-in accepts any secret
    name and any size;
  - the two waits at their length (75 s, 30 s): the rehearsal cuts both to a
    fraction of a second;
  - a Worker last changed in the dashboard: the stand-in always says the last
    deploy was wrangler's, so wrangler's "the remote configuration differs"
    warning, and whatever it then does without a terminal, has never run
    here. Do not edit the Worker's settings in the dashboard; if someone did,
    read `deploy`'s output line by line;
  - the login: the rehearsal gives wrangler a token, so the OAuth refresh and
    an expired login never run there (the read-only `check` is what shows the
    real login works);
  - the git check of `--apply` (the rehearsal skips it with a flag the script
    accepts in a rehearsal only).
