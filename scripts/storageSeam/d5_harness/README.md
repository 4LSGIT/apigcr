# d5_harness — dry run for `scripts/storageSeam/d5_bucket.sh`

```
bash scripts/storageSeam/d5_harness/run.sh          # every suite; exits non-zero on any failed check
bash scripts/storageSeam/d5_harness/run.sh stages   # one suite: readonly | stages | names | interrupts
bash scripts/storageSeam/d5_harness/mutate.sh       # mutation check: every mutant must be killed
```

`d5_bucket.sh` provisions ONE tenant's document-storage bucket in Cloud Shell (runbook:
`ref/INFRA_GCP.md` §6 step 10b). This harness runs every one of its commands, with its exact
text, through the **real gcloud CLI against a stub API** before Fred types it.

It is the comms-archive harness, reused as it stands: `h.sh` sources
`scripts/commsArchive/s0_harness/lib.sh` (isolated `CLOUDSDK_CONFIG`, dummy token, the stub
on `*.localhost`, a dead proxy for everything else) and `t.sh` (the assertions), and runs
that harness's `stub.py`, `ptyrun.py` and `bin/timeout`. Read
`scripts/commsArchive/s0_harness/README.md` for how those work, what they need (`gcloud`,
`jq`, `curl`, `python3`, `openssl`, and **bash 5** first on `PATH`: `run.sh` refuses 3.2)
and what a stub cannot prove. The same options apply: `S0_PATH_PREPEND`, `S0_ONLY=<regex>`,
`S0_FAILDIR=<dir>`, `S0_PORT` (default here 18610), `S0_GATE=<script>` for `mutate.sh`.

```
S0_PATH_PREPEND=/path/to/bash5/bin:/path/to/google-cloud-sdk/bin bash scripts/storageSeam/d5_harness/run.sh
```

What this directory adds: `h.sh` (the script under test, its `D5_*` seams, its `~/d5_*.log`
files, the bucket argument, `refused`), the four suites, `run.sh`, `mutate.sh`. The stub
gained four things for it, none of which the comms-archive suites reach: a bucket PATCH
accepts `cors` (`--cors-file` sends the rules, `--clear-cors` sends `[]`), the public
storage host answers a browser's CORS preflight (`OPTIONS`) from the bucket's rules, and
`flags.cors_public` makes that host misbehave (`off`, `any`, `first`, `lax`). Its call log
also notes under each `OPTIONS` line what the preflight asked for. `ptyrun.py`
gained `PTY_TRIGGER_FILE`: with it the interrupt is triggered by a line of the stub's call
log, so it arrives while that request is in flight.

## Suites

- `suite_readonly.sh`: `precheck` and `status` are read-only by effect (stub state identical
  before and after, no mutating request in the call log), name every problem, and name the
  next command with the bucket in it.
- `suite_stages.sh`: `bucket`, `iam`, `cors`, `verify`, `rollback`. The happy path, a rerun
  of each stage (it must change nothing), and a fault at each failure point (fails / lands
  but the reply is lost / hangs past the time limit), each ending in a NO-GO line that
  names the rerun, and a rerun that recovers. Production as it is today (the service account
  already signs as itself, the IAM Credentials API already on): `iam` writes the bucket
  policy and nothing else. Another tenant's finished bucket is in the stub for one scenario
  per stage: it must come out byte-identical, with no request naming it. Rollback order is
  asserted on the call log, and its refusal on a bucket holding a file is asserted for all
  three parts. Outcomes are asserted on the stub's state, independently of the script's own
  read-back.
- `suite_names.sh`: every refused shape of a bucket name and a rollback part, and any word
  after the bucket on `cors` (it takes no origin), on every stage: exit 2, one NO-GO line, **not one request reached the stub** and its state is
  identical. The stub holds buckets named `lsg-yc-comms-archive`, `lsg-yc-migration` and
  `uploads.4lsg.com`, empty, so a check that stopped refusing would delete them.
- `suite_interrupts.sh`: the whole sequence on a pseudo-terminal with the real waits and
  time limits, then Ctrl-C and a lost terminal in the middle of each stage, each followed
  by a rerun that finishes. The interrupt is sent when the stub has received the request
  named in the scenario (a trigger on the stage's printed step fires while gcloud is still
  starting, before anything is sent), so "it lands" and "it does not land" are both real,
  and each is asserted on the stub's state before the rerun.
- `mutate.sh`: breaks one guard of the script at a time and reruns the scenarios that
  should catch it. Killed means `run.sh` exited non-zero on a failed scenario check; a run
  in which no scenario ran, or the harness itself failed, counts as BROKEN, never as a kill.

The CORS rule itself is tied to the app outside this harness: `tests/storageD5BucketCors.test.js`
(jest) asks the real `services/gcsDocumentProvider.js` `directUpload` for an upload and fails
when its method or any header it returns is missing from the script's `CORS_METHODS`,
`CORS_HEADERS` or the preflight's `UPLOAD_HEADERS`, or when `CORS_ORIGIN` is not `*`. Here,
V13e to V13g cover a rule that lacks one of those headers, a storage answer that lacks one,
and a rule spelled in another case.

The rule allows any origin, and `cors` takes none. The rule the script wrote before that
(right in everything, with a list of exact https origins) is "the old rule" (`old_rule` in
`h.sh`): `precheck` and `status` note it and name `cors` as the next command (GO, since
uploads from the listed pages still work), `cors` replaces it and its GO line says which
origins it replaced (C2, with one, two and five origins), `verify` counts it as a problem
(V11). Any other rule that is not the script's own is a problem everywhere and is replaced
whole by `cors` (P9b, P9e to P9g, C7 to C7d). `verify` sends ONE preflight, from
`https://any-origin.example`, an origin nobody ever named, and accepts an answer that names
that origin (the stub's, V1) or `*` (V1b, the stub's `first` mode on a wildcard rule); an
answer naming another origin, none, or a status that is not 200 / 204 is NO-GO (V11b, V12,
V12b).

Every run of the script inside a suite also asserts the house rule: the last line is one
GO or NO-GO line that agrees with the exit code, and the stage's log file under `~` ends on
that same line.

## What it found in the script

- `"$change· …"`: under a C locale bash reads the first byte of the `·` as part of the
  variable's name, and `set -u` stops the stage on `change\302: unbound variable` after the
  CORS write had landed. The name is braced now; no variable in the script is followed
  directly by a non-ASCII character.
- A timed-out `gcloud storage buckets update` leaves worker processes holding the log
  pipe, as the comms-archive harness found for other commands: with gcloud's output on the
  pipe the stage prints NO-GO and never returns (mutant `m_g1`, scenario C6).
- Those workers also keep working. `gcloud storage` runs a write in worker processes, the
  time limit stops only gcloud itself, and a worker left behind retries the request for as
  long as it would have: a bucket delete that failed for the whole time limit landed two
  seconds into the rerun, the rerun's own delete met 404, gcloud reported a failure, and
  `rollback` said NO-GO over a bucket that was gone. `rollback` now judges each write by
  reading the result back, never by gcloud's exit code, as the other stages did already
  (scenarios R4c, R4d, R4e; mutants `m_r9`, `m_r10`, `m_r11`). The harness stops the workers
  a run left behind when that run ends (`reap` in `h.sh`, by its own process group), or
  they would write into the next scenario's fresh state. `s0_infra.sh` calls gcloud the
  same way.
- `gcloud storage sign-url` signs the bucket-as-host form
  (`https://<bucket>.storage.googleapis.com/<object>`); the preflight check uses the
  path form (`https://storage.googleapis.com/<bucket>/<object>`). Both are the XML API.

## Not modelled (only provable on real Google)

Everything the comms-archive README lists (IAM evaluation and propagation, real V4
signature verification, Google's error texts), and for this script:

- **How Cloud Storage answers a preflight.** The stub answers 200 with
  `Access-Control-Allow-Origin` / `-Methods` / `-Headers` when a rule matches the origin
  (a rule whose origin is `*` matches every origin), the method and every requested header,
  and 200 with none of them otherwise. For a `*` rule the stub names the asking origin in
  `Access-Control-Allow-Origin`; whether Google names the origin or answers `*` there was
  not observed, so `verify` accepts both. Google's
  <https://docs.cloud.google.com/storage/docs/cors-configurations> says a `*` origin
  "allows requests from any origin" and that such requests fail when the client sets
  `credentials: include`: the upload must go on sending no credentials (no page here does). That is
  Google's documented behaviour, not an observed one: the first `verify` on a real bucket
  is the first observation. `verify` sends the preflight a browser sends for the app's
  upload (`Access-Control-Request-Method: PUT`, `Access-Control-Request-Headers` = the
  upload's header names, lowercase, comma-separated) and reads the status, the
  allow-origin, whether PUT is among the allow-methods and whether EVERY asked header is
  among the allow-headers, compared without case; order does not matter.
  <https://docs.cloud.google.com/storage/docs/cross-origin> says that on the XML API
  Cloud Storage checks the browser's headers against the bucket's configuration, returns
  the rule's `responseHeader` value in `Access-Control-Allow-Headers` on a successful
  preflight, and answers 200 without CORS headers when nothing matches. It does **not**
  say whether a requested header name is matched against `responseHeader` with or without
  case: that could not be established. The stub matches without case (HTTP header names
  have none; scenario V13g). If Google matched with case, the rule's `Content-Type` would
  not cover a browser's `content-type`, and the first real `verify` would say so: NO-GO
  naming the allow-headers that came back.
- **A late write after a time limit.** `gcloud storage` workers outlive the time limit
  (above). `rollback` reads back, so a late delete is harmless. A late `cors` write is the
  same rule every time, so a second `cors` run loses nothing to it; what is left as it is:
  a `rollback <bucket> cors` that hit its time limit, followed quickly by `cors`, can have
  that GO undone by the rollback's late write (and the other way round). The `cors`
  stage's GO line says to run `status` a minute later in that case.
- **How long a CORS change takes to reach the public host.** `verify` waits up to 60 s
  when the bucket's rule is the any-origin rule and the preflight is not allowed yet (no
  wait when the rule itself is wrong); the stub applies a rule at once.
- **`gcloud storage cat`.** SDK 573.0.0 crashes client-side on it here (`TypeError:
  endswith first arg must be bytes`), so the script does not use it: the probe is read
  back by its MD5 (`objects describe`) and, byte for byte, through the signed URL.
