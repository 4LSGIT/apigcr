# yc-front-door — the Cloudflare Worker in front of YisraCase

One Worker forwards every request for a firm host to the single Cloud Run
service and tells the origin what it cannot learn any other way. The origin's
half is `lib/frontDoor.js`; the contract is in `ref/AI_CONTEXT.md` §41 "Front
door" and pinned by `tests/frontDoorWorker.test.js`.

This directory is not part of the app: nothing in the service requires it and
the Docker image leaves it out (`.dockerignore`).

## Status

Built, not deployed. Deploying it, routing a first host and the checks that
follow are `ref/FRONT_DOOR_RUNBOOK.md` (the stages of `scripts/frontDoor.js`)
— nothing here has run on Cloudflare yet. `src/index.mjs`, the module entry,
is executed by no test; the rehearsal `scripts/front-door/stubRun.js` runs the
bundle wrangler uploads, in node.

## The header contract

Sent to the origin on every request:

| Header | Value |
|---|---|
| `x-yc-front-door` | `FRONT_DOOR_SECRET` — the proof the request came through this Worker |
| `x-original-host` | the host of the visitor's URL, lower-case, without a port |
| `x-yc-client-ip` | the visitor's address: the incoming `CF-Connecting-IP`. Not sent when there is none (`wrangler dev`) |

Removed from the visitor's request first, so a visitor's own value never
reaches the origin: `x-yc-front-door`, `x-original-host`, `x-yc-client-ip`,
`x-forwarded-host`, and `x-yc-tenant` / `x-yc-tenant-proof` (the
origin's own loopback self-calls name their tenant with them; the origin
honours them on a loopback socket only, and deletes them from every request). `host` is not copied — the subrequest's Host is the
origin's. Every other header (cookies, `authorization`, `content-type`,
`range`, `x-forwarded-for`, `cf-connecting-ip`, …) goes through untouched.

The visitor's address travels in the Worker's own header because what an
origin sees in `cf-connecting-ip` on a Worker subrequest depends on what kind
of origin it is. The origin believes any of this only with the secret, and
only when its mode is `accept` or `enforce`.

## What it does with a request

- Target: `ORIGIN_URL` + everything after the host in the visitor's URL,
  sliced as a string — the handler adds no rewriting of its own. That holds
  for the string handed to `fetch` only: `fetch` then parses it like any URL.
  In node `/a/../b` goes out as `/b`, `/%2e%2e/x` as `/x`, `/a b` as
  `/a%20b` and `/a\b` as `/a/b`, while `%2F` stays. What the Workers runtime
  sends is unverified (S4b2's live test).
- Same method. A body is handed on as the stream it arrived as — never read,
  never buffered (uploads).
- `redirect: 'manual'`: the origin's redirects go back to the visitor
  unfollowed.
- The origin's response is returned as it is: status, headers, body.
- `cache: 'no-store'` on every subrequest. A Worker's `fetch` otherwise
  reads through its zone's cache, keyed on the subrequest's hostname — the
  origin URL, the same key for every visitor host — so one host's answer for
  a path (a public host's 404 for `/scripts.js`) would be served to another
  (the app host), and a cacheable 200 from behind a login would be served
  without reaching the origin. The option needs a compatibility date on or
  after 2024-11-11 (`cache_option_enabled`; the runtime throws on the field
  before it), which `wrangler.toml` has. A zone Cache Rule that bypasses the
  cache for the routed hosts is the second net (S4b2). The live test must
  show `cf-cache-status` absent, `BYPASS` or `DYNAMIC` on a `.js` path, and
  that a public host's 404 for `/scripts.js` does not reach the app host.
- No header rewriting on the way back, no decision about any path. Every
  access decision is the origin's.
- WebSocket / upgrade requests: the app has none, and the Worker does nothing
  special for them.

Its own answers are fixed plain text with `cache-control: no-store`, and
never contain the secret, the origin URL or an error message:

| Status | When |
|---|---|
| 503 | `ORIGIN_URL` or `FRONT_DOOR_SECRET` missing or blank, or `ORIGIN_URL` is not a bare `https://host[:port]` (no path, query, fragment or credentials). Nothing is called |
| 508 | the request's host IS the origin's host (the Worker would call itself). Nothing is called |
| 400 | the request URL cannot be read. Nothing is called |
| 502 | the call to the origin threw |

## What it needs

Two Worker secrets, set at deploy with `wrangler secret put`:

- `ORIGIN_URL` — the https origin of the Cloud Run service. A Worker secret
  rather than a `[vars]` entry because a secret survives `wrangler deploy`
  and it keeps a project number out of `wrangler.toml` — not because the URL
  is unknown: it is not a secret in fact, and hiding it protects nothing.
  Only the origin's `enforce` mode closes the direct path to the service.
- `FRONT_DOOR_SECRET` — the same value as the app's `front_door_secret`
  setting. Rotation order is in `ref/plans.md` ("Front door").

Routes are not in `wrangler.toml` either; they are added per host by hand.
`workers_dev` and `preview_urls` are off so the Worker has no address nobody
routed. Deploying, and setting both secrets, is `scripts/frontDoor.js` by
`ref/FRONT_DOOR_RUNBOOK.md` — not a bare `wrangler` command.

## Files

- `src/handler.js` — all the logic. Plain CommonJS, so jest requires it.
- `src/index.mjs` — the module-Worker entry: imports the handler, nothing else.
- `wrangler.toml` — name, entry, compatibility date.

## Tests

`npx jest tests/frontDoorWorker.test.js` — the handler against a recording
fetch, and against a real express app running the real `lib/frontDoor`
middleware. Node's `Request` / `fetch` stand in for the Workers runtime; what
only the runtime can show is listed in `ref/plans.md` as S4b2's first live
test.
