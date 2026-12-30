# CLAUDE.md — YisraCase (apigcr)

Node.js/Express + MySQL legal case management for a small bankruptcy firm
(4LSG). One repo, one Cloud Run service (`svpcac`, project `lsg-api-425223`,
us-east1, node:24-slim). Sole developer: Fred. Small user base, live
production data — correctness beats speed.

## Behavior

- **Top-tier rule — correctness over agreement.** If Fred is mistaken, say so
  plainly and support the objection with concrete evidence. Keep raising the
  unresolved mistake in later plans, reviews, and implementation decisions—even
  repeatedly—until Fred specifically acknowledges it. Fred may have an unstated
  reason and retains the final decision, but silence, reassurance, or proceeding
  as though the concern were resolved is not acceptable. A functioning app is
  more important than making Fred feel agreed with.
- State assumptions; if multiple readings exist, present them — don't pick silently.
- Trust code over documentation. Read the actual file before making a claim.
- Surgical edits only: match existing style, touch nothing outside the task.
- Report structural divergences from spec before proceeding — never code around them.

## How we build

Work runs in **arcs** (a feature/fix effort) cut into **slices** — each slice
independently deployable and scope-bounded. Four execution models; Fred
picks per task:

1. **Direct** — focused, single-context tasks: the session executes itself.
2. **Manager–worker** — a manager session plans, verifies, and writes worker
   prompts; separate worker sessions execute; Fred shuttles prompts/reports
   and makes all final calls. Workers report BEFORE shipping: judgment calls
   within spec latitude flagged explicitly; structural divergences stop work
   pending a ruling. Managers keep arc state in scratch (see Scratch below).
3. **Arc executor + reviewer** — one session (often Fable) executes the whole
   arc end-to-end; an independent session (usually Opus) reviews at
   checkpoints or at the end. The reviewer gets the spec + the actual diff
   and verifies from the code, not from the executor's summary.
4. **Parallel local team** — model 2 without the shuttling: manager and
   workers all run as local Claude Code sessions on this machine, messaging
   each other directly (SendMessage); Fred opts in per arc (it buys
   throughput at the cost of his attention — not the default) and still
   makes all final calls, including every landing. Mechanics, proven
   2026-10-13 (U9b P1–P3, three slices planned→landed→deployed in a day):
   - One git worktree + branch per worker off the agreed base commit
     (`git worktree add ../apigcr-pN -b <slice> <base>`; symlink
     node_modules AND .env from the main checkout, doc-only worktrees
     included — without .env the pre-commit hook degrades quietly, and
     `updateRoutes` reports a FAILURE that reads on a landing as though the
     auto-generated `ref/routes.md` had broken when nothing has drifted,
     2026-10-22). Non-overlapping file lanes,
     fixed in the boot prompt; a worker wanting another lane's file routes
     the finding to its owner via the manager — never a drive-by edit.
   - Workers commit on their branch (`--no-verify` — worktrees lack .env,
     and the three generated files must stay untouched there), never push,
     never merge. Report-before-shipping and divergence-stops-work rules
     are unchanged from model 2.
   - Manager verifies from COMMITTED SHAs in a detached worktree — never
     in a worker's live tree. Bitten same day it was invented: a manager
     spot-mutation `git checkout` in a worker's tree silently reverted the
     worker's in-flight edit; count-asserted anchors caught it.
   - Landing = manager squash-merges the branch onto main (hook regenerates
     the generated files), on Fred's explicit go; workers then
     `git reset --hard origin/main`.
   - The push itself is `bash /Users/FRED/apigcr/local/land.sh "<who: what>"
     [--no-jest] [--dry-run] [--local-suite]`, run from a fresh worktree (node_modules + .env
     symlinked) holding ONE squashed commit — never from Fred's main checkout,
     which another lander may be mid-squash in (it refuses). Inside the
     heavy-gate `land` slot it fetches, rebases (a conflict in the three
     generated files takes origin/main's copy; any other conflict aborts),
     amends so the hook regenerates them over the combined tree (rebase runs
     no hook), then runs the full suite on GitHub Actions, not here: it
     pushes the amended commit to a `land/<slug>-<sha>` branch, waits for the
     `.github/workflows/node.js.yml` run on that exact SHA (`gh run watch`),
     fast-forwards main to it, and deletes the branch (skip the suite only
     for doc-only, `--no-jest`). Ends on one GO / NO-GO naming the run URL;
     on GO it also fast-forwards Fred's main checkout (`pull --ff-only`, only
     when that checkout is on `main` with a clean tree — otherwise it says
     why and leaves the old "Next: pull" step; 2026-11-02).
     A main that moved during the run makes the push fail: rerun, which
     rebases and tests the new SHA. `--local-suite` (Actions down) runs jest
     here instead and takes every cpu slot. The slot queues the next lander;
     a CI land holds no cpu slot, so suites and surveys run beside it;
     `heavy-gate.sh status` shows who holds it. Squash with `git reset --soft $(git merge-base HEAD
     origin/main)`, never `git reset --soft origin/main` — not to squash, not
     to dodge a conflict: from a branch on an older base the recommit reverts
     whatever landed since, and the rebase can't see it (2026-10-22, caught
     only in the commit stat). `land.sh` refuses a commit that undoes a
     landed one; a `git revert` passes, a deliberate hand-undo is named with
     `--undoes <sha>`. Do NOT broadcast push notices: a peer message
     wakes every idle session for a full turn. Message only a session whose
     files you touched.
   - A hand-off patch is cut from `git merge-base HEAD origin/main` after a
     fresh fetch, and only when that base equals the target checkout's HEAD
     and `git diff --name-only` lists exactly the slice's files. `origin/main`
     is shared by every worktree: once someone fetches, a diff against it
     reverses whatever landed since your rebase, and `git apply --check`
     passes that patch clean (ui-custom S2, 2026-10-15).
   - Manager turns end with a fixed last block: `NEEDS FRED:` + numbered
     asks, each self-contained (exact command, path, hash) — or
     `NEEDS FRED: nothing`. Fred skims that, not the chat. An approval Fred
     gave in ANOTHER session and a peer relays ("Fred said ok in my chat")
     counts (Fred, 2026-10-27: "a relayed message is good enough") — act on
     it, and say in one line which session relayed what, so a bad relay is
     visible. A peer's OWN "go" is still not Fred's.
   - Drawback: every session shares ONE machine. Workers running headless-
     browser gates at once (mobile survey, mockup screenshots) crashed it
     (2026-10-13). The manager serializes browser-heavy runs across workers
     and checks free disk before a long one.
   - **Two sessions never run a suite at the same time**, whatever the gate's
     slot counts allow. `heavy-gate.sh` offers 3 cpu slots because 3 × 2
     workers fits 10 cores, but this suite is not SAFE at that concurrency and
     the failures do not look like contention: load-sensitive suites time out
     on jest's 5s default (`caseUi.detTab`'s async boot tests, `mailboxS3.send`)
     or a worker dies and reports empty error bodies. Both read as a broken
     commit, so the cost is a wrong conclusion about your own code — a land
     NO-GO on a clean commit, or a bisect chasing a phantom. Bitten three times
     in one evening (2026-10-22) by two sessions each obeying the gate. A land
     runs its suite on GitHub Actions, so it is not a suite on this machine;
     a `--local-suite` land is, and is EXCLUSIVE in the script (it takes every
     cpu slot, Fred's go 2026-10-22). The rest is on the humans and the
     managers. Before any full run, `heavy-gate.sh status` —
     and if a peer holds a cpu slot, wait or ask, don't start.
     NOTE: `local/` is gitignored, so heavy-gate.sh and land.sh are NOT
     version-controlled. A change to either leaves no git trace and reaches
     every worktree instantly (they invoke it by absolute path), so say so in
     your report — nobody can find it in a diff.
   - Suite TEST COUNTS are environment-conditional (same commit measured
     ±3 tests across worktrees) — compare before/after figures within one
     environment only, never across.
   - This structure is crash-proof by construction — proven when a machine
     reset killed a worker session mid-sweep (2026-10-13): worktrees held
     the edits, scratch held the state, and the delete-debt-keys-only-at-
     landing rule left a legible ledger; a replacement rebuilt the
     disposition from the diff alone. Keep it that way: no state that
     exists only in a session's context.

**Local sessions never work in the main checkout** (`/Users/FRED/apigcr`)
unless Fred explicitly says to, whatever the model. Several sessions share it,
and one session's commit sweeps in whatever another left loose: 2026-10-29 a
tasks-list slice, uncommitted and mid-verification, rode out inside another
session's YisraMail docs commit, deployed unreviewed under a message that never
named it, with main's CI red. Before the FIRST edit, `git fetch` and
`git worktree add ../apigcr-<slug> -b <slug> origin/main` (symlink
node_modules and .env), edit only there, and land with `land.sh`. Reading and
read-only scripts in the main checkout are fine. Edited it by mistake? Back the
files up, move them to a worktree, and restore the main copies at once.

Gates beyond Commands & gates below, every model:
- Verification-first: ground claims about schema, rows, or behavior in the
  live DB and actual source before writing code or prompts.
- Scripted edits are anchored: `assert src.count(old) == 1` before every
  replace. And FAIL CLOSED: the commit/next step must not run when the
  edit step failed — verify the NEW text is on disk before acting on it
  (two silent no-op edits shipped past green runs, 2026-10-14: a mutation
  that never applied and a doc edit whose landing commit claimed it). Complete files (not fragments) for non-trivial edits.
  A write can also be undone by something that runs AFTER it: a `--require`
  preload clearing `process.mainModule` was reverted a moment later by node
  assigning it, so the hardening shipped inert and read fine (2026-10-22).
  Assert the state at the moment it has to hold, not at the moment you set it.
- An assertion that can only run once the thing it guards has already failed
  is not a gate — the sibling of "a harness that PRINTS an anomaly". A probe
  checked `env` only inside `if (escapeReached)`, which is false precisely
  BECAUSE the guard works, so a mutation restoring `env: process.env` passed
  unnoticed (2026-10-22). Assert the property directly; if it cannot be
  observed from where you are standing, assert the value that establishes it.
- **The full suite's real constraint is free MEMORY, not cores**, and
  `local/heavy-gate.sh`'s slots don't model it: 3 cpu + 1 land reads as
  "three concurrent suites are fine", and they are not. Starved of memory,
  load-sensitive suites time out on the 5s default (`caseUi.detTab`'s async
  boots, `mailboxS0`) and jest workers die outright — failing tests with
  EMPTY error bodies, in suites unrelated to your change, that pass alone and
  pass on main. A whole run can take SIGKILL (exit 137). Two diagnostic
  rules, because this cost two sessions four wrong conclusions about their own
  code in one evening (2026-10-22):
  - **Check headroom before a full run, and suspect the desktop first.**
    Measured that evening: Chrome with 4 profiles and ~100 tabs held 11.3 GB
    of the machine's 24. That, not the other session, was the main consumer —
    we spent an hour blaming each other's jest runs. `vm_stat` and
    `ps -eo rss=,comm=` take a second; ask Fred to close windows if it's tight.
  - **Still never run two suites at once across sessions.** A
    `--local-suite` land is exclusive against cpu: hand the machine over
    explicitly and wait for the GO (a normal land tests on GitHub and needs
    nothing from the machine). Concurrency alone was enough to produce the same symptoms once the
    desktop had taken its share.
  - A failing suite that passes alone AND passes on main is evidence about the
    machine, not about the branch. Don't "fix" it; measure memory.
  Mutation loops on a tree holding UNCOMMITTED slice work restore with
  cp-backups and verify each restore (diff against the backup) — never
  `git checkout --`: it cannot restore an untracked file and silently
  reverts a tracked one to HEAD, wiping the slice's own edits (bitten
  2026-10-21: two files reverted mid-arc, rebuilt from authored content).
- The Bash tool runs zsh: an unquoted `$VAR` holding a list does NOT
  word-split, so `for f in $FILES` runs once and `jest $T` gets one arg.
  Use an array or a literal list, and in a mutation loop assert the
  iteration count and a clean tree after each restore (2026-10-15: a
  worker's loop never backed up or restored, so mutations piled up; a
  manager's `jest $T` ran 3 suites of 7 and looked green).
- **On a dev machine, 127.0.0.1:3306 IS production.** Every app pool off
  Cloud Run connects over TCP to the local Cloud SQL Auth Proxy
  (`lib/dbTarget.js`), and worktrees symlink `.env`. A test that reaches a
  real pool without mocking it (e.g. `reportService.execute` with no pool
  stub) dials production — denied only by luck of the account it picked
  (A16, 2026-10-27). Mock the pool or point the suite at a scratch MySQL on
  another port; never assume jest is isolated because it doesn't load `.env`.
  And a claim about how the SERVER behaves with real pools is proven in a
  process that is not jest's: several `lib/` modules take a jest-only branch
  (`JEST_WORKER_ID`) and refuse or stand in for a real pool there, so a suite
  run in jest's own process tests that branch. `tests/tenantIsolation.mysql.test.js`
  boots the app as a child under plain node for this (S6a, 2026-12-25).
- New test assertions are mutation-checked (break the code, watch the test
  fail); no mocking the module under test; real-engine harnesses preferred —
  and required for a service's SQL predicates and the row types it reads
  (mysql2 returns DATE as a `Date`): mocked queries shipped `user_auth = 1`
  vs `'authorized'` and a Date-vs-string window compare green (Oct 2026).
  A kill is jest's EXIT CODE, never a grepped tail: a `tail -3` missed
  `Tests: N failed` and reported 9 false survivors (2026-10-25), and a harness
  exit (127 — macOS has no `timeout` — or 124) is not a kill either.
  Every wait in a test is bounded: under a mutation, a `while` polling for
  something that no longer happens hangs the run instead of failing it. A
  real-engine schema carries what the bug needs: a twin without the production
  FK cannot show an FK-lock deadlock, so the fix looks unproven or needless
  (both YisraVideo, 2026-11-01).
  Gated real-engine twins (`*.mysql.test.js`) pointed at the same
  `YC_TEST_MYSQL_URL` share its `*_test` DB: a twin builds every table it
  touches, and drops in its before-hook any table a SIBLING creates — ids
  restart on a rebuild and collide with the sibling's leftover keyed rows
  (`commsSummarize.audit` vs `commsSummarize`, 2026-10-25). Prove
  order-independence on a fresh `_test` DB (`--default-time-zone=+00:00`,
  prod sql_mode) with a forced testSequencer over every order.
  Two twin families cannot share one DB in one run: a twin that LOADS the
  whole `ref/database.sql` (`logCommDate.mysql`) breaks after a twin that
  drops and rebuilds its own tables (`log`, `events`, …), and passes alone
  (A7c, 2026-11-02). Give each family its own `*_test` DB.
  A twin that changes a SERVER GLOBAL is run alone on the scratch server:
  `tests/tenantProvisioning.mysql.test.js` sets `partial_revokes` to 1 for its
  second pass and restores it, and while it is 1 every other session's
  database-level grant written with an escaped `_` opens nothing — their runs
  fail for no visible reason. After a KILLED run read
  `SELECT @@GLOBAL.partial_revokes` and put the server's own value back (T8e-2,
  2026-12-25).
  A twin whose tables carry the real `contacts` / `tasks` triggers also needs
  the server's NAMED time zones loaded (`mysql_tzinfo_to_sql /usr/share/zoneinfo
  | mysql mysql`): the `contacts` trigger `CONVERT_TZ`s to a named zone (`America/New_York`), which is NULL
  without them, so `log_date` is NULL and the twin fails on "Column 'log_date'
  cannot be null" (`intakeNameReview.mysql` 5/5, 2026-10-30). Cloud SQL has
  them; a stock MySQL 8 does not.
- A module-scope check that reads ANOTHER module's export at load
  (settingsRegistry's `assertAlsoWrite` reads `firmConfig.REGISTRY`) throws in
  every test that `jest.mock`s that module with a partial factory — red CI on a
  correct change, from suites that never mention it (settings-access step 4
  review, 2026-10-28). Before landing one, grep `jest.mock('../lib/<module>'`
  and give those factories the real export via `jest.requireActual`; never make
  the check pass when the export is missing.
- jest runs a `describe.skip` callback to collect its tests, so a gated twin's
  describe body must not dereference what the gate withheld (`TWIN.config` when
  `!TWIN.ok`): the suite fails to RUN exactly where the URL is unset — CI — and is
  green in every run that sets it (tenancy T8a, caught by the full suite,
  2026-12-22). Run a new twin three ways: URL unset, a refused URL, the scratch one.
  And `jest.isolateModules` does not cover a `require` made lazily AFTER its
  callback returned — the late require resolves in the outer registry; use
  `jest.resetModules()` and require inside the test instead.
- A sweep test that strips comments by regex reads `/*` wherever it stands: `tests/tenantCaches.sweep.test.js` removes from the first `/*` — inside a `//` comment or a string such as `'https://api.x/*'` — to the next `*/`, taking the code between. A file under its walk that gains a block comment after such a line fails a suite nobody opened (automation credential security S1b, 2026-12-24). Use `//` comments there.
- A test that lifts a shell function out BY NAME (`fnSrc(SHELL, 'fn')`, run in a
  bare vm) has to supply whatever the function calls, so a new call breaks a suite
  nobody opened. Sweep tests for every changed function's name, not only the
  constant it reads (launcher-nits L4a, a land NO-GO, 2026-10-28).
- A one-shot data script that reads live code (the registry, `DEFAULT_LAYOUTS`)
  stops running the day a later slice changes that code, and its tests with it.
  The slice that retires what it read freezes a copy in the script, used only when
  the code no longer has it, so the script stays the record of its run
  (`HISTORIC` in `scripts/launcherC3MoreAdminPages.js`).
- Retiring a VALUE (an enum string, a magic constant): inventory by the
  COLUMN/claim name, never the literal — comparison idioms
  (indexOf('SU'), startsWith) don't contain the literal. Two frontend SU
  gates survived an arc-wide literal grep AND a literal-guard test
  (2026-10-14).
- Dropping a COLUMN: a soak cannot reveal hidden readers — they keep
  working while the column exists. The gate is a sweep of the code, of the
  schema's objects (a trigger naming the column lets the DROP succeed, then
  fails every UPDATE on the table) AND of the definitions stored in app
  tables (report SQL, workflow / sequence / trigger configs, tools, saved
  queries). Worked example: `scripts/uiCustomS5e3DropCustomTab.js`.
  And the ORDER: tests that read `ref/database.sql` and name the dropped
  column or table land BEFORE the `--apply`. Every land regenerates the dump
  from the live schema, so from the moment the DROP runs until those tests
  change, every session's land fails CI on them (storage-seam D3d-3,
  2026-12-24: about an hour, and a peer's land NO-GO).
  A DROP leaves any per-column GRANT orphaned in `mysql.columns_priv` (the
  least-privilege `yc_report` account holds them) — harmless until a column
  of the same name is re-added, which the old grant then covers at once.
  Revoke it as root after the drop, or re-provision with `--rotate`
  (`scripts/optoutContactColumnsDrop.js` header, 2026-10-27).
- A harness that PRINTS an anomaly instead of asserting it is not a gate.
  UDS S4 (2026-09-23): a 288-check matrix logged leftover other-mode keys as
  a `note:` line. That residue WAS the bug, and it shipped through the gate,
  the checkpoint report and the reviewer packet before a reviewer caught it.
- Console scripts that mutate automation definitions (workflow / sequence
  steps via `apiSend`) assert the base they expect (step count + labels)
  before writing, and assert the resulting draft before publishing — a
  printed draft-diff is not a check. wf27 v6 (2026-09-22): a "PUT 1–31,
  POST-append 32–39" script run against a 39-step base shipped a duplicated
  block → runaway loop, 480 tasks + emails.
  Compare stored config/params key-order-insensitively (sort keys, then
  stringify): MySQL JSON re-orders object keys on write, so `JSON.stringify`
  of what you sent never equals what you read back. wf50 (2026-10-14): a
  correct draft failed its check on key order alone and was discarded. A
  dry-run harness must store JSON the way MySQL does, or it can't catch this.
  And a dry-run STUB's request/response shapes come from the route source,
  never from memory — a stub modelled on the author's own assumption mirrors
  the author's bug and passes what production refuses. Phone-delivery S2
  (2026-10-21): the SU db console takes `{query}`, the readonly endpoint
  `{sql}`; the stub accepted the wrong key, 4/4 dry-runs green, live run 400.

## Living documentation — the standing rule

These docs are LIVING. Every arc is expected to leave them better; **an arc
is not closed until its learnings are filed and its `fred/<arc>_state`
scratch key reflects the close.**

- **At discovery:** doc says X, code does Y → file it, don't work around it:
  `PUT /api/scratch/docs/<YYYYMMDD>_<slug>` with
  `{"v":"{\"file\":…,\"section\":…,\"says\":…,\"actually\":…}"}`. 30 seconds.
  No periodic review drains that queue (Fred, 2026-10-29), so: debt in your
  own arc's docs is your arc's to fix — before the arc closes, fix every key
  it filed and delete each key as its fix lands. Debt OUTSIDE your arc: file
  it AND tell Fred in that turn's report (the file, what it says, what is
  true), so it isn't left to a queue nobody reads.
- **Your own slice falsifies a doc claim → fix the doc in the same slice,**
  not the debt queue. This includes design docs (`ref/*_DESIGN*.md` and
  kin): they are living documents, not frozen records — edit the stale
  claim in place, present tense, committed with the code change that
  falsified it. No dated strike-throughs or "superseded" notes: git history
  carries the dating. Change ONLY now-false claims; dated verification
  records that are still accurate stay; if the doc has a "verified against
  <date>" header, adjust it so it doesn't vouch for newer content. Filed
  debt whose edit you ship: delete the scratch key when the fix lands (not
  before — until then it's still honest debt).
- **At arc close**, route each earned learning to its ONE home:

| Learning | Home |
|---|---|
| Cross-cutting invariant, method, pitfall | this file (keep it lean) |
| Column/table fact or landmine | schema COMMENT via migration → flows into `ref/database.sql` |
| Subsystem contract/invariant | its `ref/AI_CONTEXT.md` section (register density: what + invariants + pointers) |
| Operator-facing behavior | its `manual/` chapter (update the section README TOC) |
| Deferred idea / known cleanup | `ref/plans.md` |
| Applied migration / definition payload | `ref/migrations/` (dated) — only what outlives `ref/database.sql` |
| Dead working doc | `ref/archive/` |

- Never duplicate: AI_CONTEXT points at the manual and the generated files;
  the fastest-rotting doc is the one that restates another.
- `ref/DOCS_REVIEW.md` is the full review procedure (drain the queue, fold
  deltas, audit scratch, report); it runs only when Fred asks for it. Told the
  docs are wrong? They probably are — fix or file, never shrug.

## Scratch — fast-moving state

Committed docs hold what's DURABLE; scratch holds what's IN MOTION.
Mechanics: AI_CONTEXT §22 (`v` is string-only — stringify JSON yourself).

- `fred/<arc>_state` — the arc's working state, written for a cold reader:
  goal, current slice, decisions made, open questions, next step. **This is
  how a fresh manager self-boots on a long arc** — update at session end and
  after every major decision, not just at arc close. A PUT is last-write-wins
  (no version check), so a shared key has ONE owner, named in a parallel-team
  boot prompt, or every write re-reads and merges just before it — never
  appends to a copy read minutes ago (12 of Fred's rulings lost, 2026-10-22).
- `docs/*` — the doc-debt queue (above) + `review_<date>` run records.
- Session-scoped keys die with their arc (the arc deletes them at close);
  durable conclusions graduate OUT of scratch via the table above.

## Map

- `server.js` → `routes/` → `services/` (business logic) → MySQL. `lib/` shared helpers, `lib/internal_functions/` = workflow-engine function registry. `routes/mcp.js` + `services/mcp/tools.js` = the MCP server for session keys (AI session data access below); `services/casey/` = Casey v2 (the loop, cards, notes, the tool layer).
- `public/` — frontend. `public/index.html` is the only top-level shell; the other top-level HTML files are panes it loads in iframes, and some of those (`case.html`, `contact.html`) host nested iframes of their own. Shell-level edits go in `index.html` only. Iframes wait for parent `apiSend` via the `waitForParent` poll pattern.
- `manual/` — product docs, served in-app. Section READMEs are load-bearing (`routes/manuals.js` harvests their TOC tables at request time; `tests/manualReadmeCoverage.test.js` guards them). Update the README when adding/moving a chapter.
- `ref/` — **read `ref/README.md` first**; it defines the three tiers and is the authority on what belongs where. Living reference at root, plus `migrations/` (applied SQL + definition payloads; historical, several unsafe to copy — see `manual/03-YisraFlow/16-versioning.md`), `archive/` (dead working docs), and `manual/`, `pages/`, `templates/`. `ref/database.sql` and `ref/routes.md` are auto-generated — never hand-edit; regenerate with `node scripts/dump-schema.js` and `node scripts/updateRoutes.js`. `ref/SCHEMA_CONVENTIONS.md` for schema style. What lands at `ref/` root is decided by KIND, not by who reads it: an applied migration goes to `migrations/` even when a test loads it. The dated dbkq files at root are the one dated set that is neither a migration nor a fixture — `grep -rn "ref/<name>" tests/ scripts/` before moving one.
- `TRACKED_FILES.txt` — canonical file list, regenerated by the pre-commit hook (never edit; see Commands & gates).
- Deep context: `ref/AI_CONTEXT.md` — read its CURRENCY header first; §0 holds the newest deltas and overrides the body sections where they conflict. Code comments and manual chapters cite it by section ("AI_CONTEXT §21" is the outbound-auth trap below).
- `ref/DOCS_REVIEW.md` — the full docs review that keeps AI_CONTEXT and `manual/` honest, run when Fred asks. Its primary input is the doc-debt queue in scratch `ns=docs`: **file debt there the moment you hit doc↔code drift**, rather than fixing prose mid-task; who fixes it is in Living documentation above.

## Commands & gates

- **Run the full suite here before a land**, whatever the sweep says (`heavy-gate.sh status` and free memory first, Two sessions rule above). CI is the gate, but a NO-GO costs a land, and a sweep only finds what it knew to look for: launcher-nits C4 skipped it because a peer held cpu and failed on three suites outside the sweep (2026-10-29). Doc-only slices are exempt.
- `npm test` — jest; the whole suite takes ~2 min (100–120 s measured Oct 2026, 265 s at `--maxWorkers=2` on 2026-11-01; a `--local-suite` land runs it here as `npx jest --maxWorkers=2 --workerIdleMemoryLimit=1G` — the limit restarts a worker that reaches 1 GB between test files, where one used to grow until it died, a NO-GO on a clean commit). Run before and after any change. GitHub Actions runs the same suite (`.github/workflows/node.js.yml`: Ubuntu, UTC, node 24.x, `--maxWorkers=2 --workerIdleMemoryLimit=1G`, the local-suite caps, no `.env`; the mysql / Chromium / Dovecot lanes skip exactly as locally) on every `land/**` branch, PRs to main, and by hand (`gh workflow run node.js.yml --ref main`) — in THREE `shard` jobs (`jest --shard=i/3`, a partition by test file) under one aggregating `test` job, the check name branch protection requires (sharded 2026-11-17: one runner took 8–11 min per run; the push to `main` no longer runs it — the land/ run tested that exact SHA already). It is the land gate's test run. A red run emails the pushing account.
  Behavioural suites that animate (the mascot's) must fast-forward their own clock rather than wait in wall
  clock — one such file put the whole run at 70s before it did. See the header of `tests/mascotSkins.test.js`.
- `node --check <file>` on every modified JS file, including inline `<script>` blocks extracted from HTML.
- `npm run db:ref:check` — schema-drift check against the live DB.
- Local DB access goes through the Cloud SQL Auth Proxy. `npm run dev`, `npm run db:ref[:check]` and the pre-commit hook start it on demand (`scripts/ensure-sql-proxy.js`; opt-in via `DEV_SQL_PROXY_INSTANCE` in `.env`, inert everywhere else); `npm run db:proxy` / `db:proxy:stop` by hand. New-machine setup and troubleshooting: `ref/INFRA_GCP.md` §10.
- UI changes: the mobile survey at `320,375,414,800,1000,1200` — one gated call per width (loop in `local/heavy-gate.sh`'s header) — boots the real shell on a mock API and fails on any horizontal overflow (every tab, panel, case/contact tab, dialog), on visible elements cut off at the right edge even when the page fits (fixed chrome), and on window errors; screenshots for the eye check. The mid widths are not optional: between the phone rules and a full desktop the header clipped Log Out and five tables pushed the page sideways for months, unseen by a phone-only run (Oct 2026). `scripts/mobile-survey/README.md`. A before/after pixel diff of the shell hides `#hdrClock` (visibility, layout kept): its minutes tick between the shots and read as a layout change (S6c-5).
  WHEN (Fred, 2026-10-27): one full six-width survey per landing BUNDLE that touches UI — not one per slice. A slice whose UI change cannot affect layout (a script tag, JS logic behind an existing control, a comment) relies on its targeted UI tests until its bundle's survey; any CSS, markup or new-element change is surveyed in the bundle it lands in, never skipped. So is new TEXT reaching a surface, with no CSS in the diff: launcher-nits L3 fed the firm's own names into the palette's group column, skipped the survey, and the palette overflowed at 320 until the next bundle's survey caught it (2026-11-01). The survey runs on the bundle's final squashed tree, before the land.
- Pre-commit hook (`.githooks/pre-commit`, enable once via `git config core.hooksPath .githooks`) regenerates and stages THREE files on every commit: `ref/database.sql` (from the live schema; skipped with a warning, commit still goes through, when the DB or the proxy is unreachable), `ref/routes.md` (from `routes/*.js`, no DB) and `TRACKED_FILES.txt` (`git ls-files`). `SCHEMA_DUMP_ASYNC=1` backgrounds the schema step for one commit; `SKIP_SCHEMA_DUMP=1` / `SKIP_ROUTES_DUMP=1` skip a step.
- **Never edit those three files — not by hand, not by script, not in a patch or diff you hand Fred.** Their contents carry timestamps and totals that drift between your checkout and his, so a hunk on them makes the whole patch fail to apply (`patch failed: ref/routes.md:1`). Leave them out; the commit regenerates them. A new table only reaches `ref/database.sql` once its migration has run on the live DB — that's expected, not a gap to fill by hand.

## Deploy

- Order is absolute: **SQL migration → backend deploy → frontend deploy.** Never reverse.
- Push to `main` triggers Cloud Build. Commits not touching `package*.json` reuse the npm layer cache. The deploy runs no tests and does not wait for CI: main is gated by `land.sh` waiting for a green run on the same SHA, so a bare `git push` to main deploys untested. Fred's `git go` runs `local/go.sh` (gitignored, 2026-11-10): commit, push `land/fred-<sha>`, wait for the green run, then push main. Branch protection on main ENFORCES it since 2026-11-10: GitHub refuses any push without a green `test` check on that SHA, admins included, so an untested deploy is impossible — and an Actions outage blocks every deploy (a `land.sh --local-suite` green is invisible to GitHub) until `local/break-glass.sh lift` (then land, then `restore` the same hour; `status` shows the rule).
  **Is a landing live?** `curl -s https://app.4lsg.com/api/version` → `commit` is the full git SHA the live image was built from (the Dockerfile bakes Cloud Build's `$COMMIT_SHA` into `APP_COMMIT`, `lib/appBuild.js`); the sidebar shows its first 7 as `build ba5b2c8` and MCP `whoami` returns it as `build.commit`. `build` / `K_REVISION` stays the deploy identity — a re-deploy of the same commit is a new revision. Before 2026-12-01 only `mtime` (the image's newest file time) existed, which two scripts compare to the commit's time; `commit` is exact.
- **Hand-run production operations** (anything Fred types into Cloud Shell: a data move, a freeze, an infra rebuild) ship as ONE uploaded script with short, re-runnable stage commands — never pasted blocks, no prompts, a time limit on every external call, one unmistakable GO / NO-GO line per stage that names the next command — and every command is dry-run with its exact text against the real app on a local harness before Fred sees it. A stand-in `gcloud` only knows what was modelled, and a parse check stops before gcloud's own client-side checks, which run after it has read the live resource: run every command that CHANGES something through the real gcloud CLI against a stub API too (it refused `--clear-vpc-connector` on production 2026-10-13, after the stand-in and the parse check had both passed it). Worked example and the reasons: `ref/archive/DB_MIGRATION_2026-10.md`. Write freeze: `ref/INFRA_GCP.md` §9.
- **A migration that needs a session** — `lock_wait_timeout`, a particular `sql_mode`, `LOCK TABLES`, a smoke test in a rolled-back transaction — ships as a node script on ONE connection from `.env` (read-only CHECK by default; `--apply` asserts the live state, writes, verifies the end state, and resumes from wherever a failed run stopped; one GO / NO-GO line), never as SU-console statements: `/admin/db/batch` runs each statement on whichever pooled connection is free, so no session setting reaches the statement it is for. Any ALTER or LOCK TABLES on a live table sets `lock_wait_timeout` low first — the global default is a year, and a metadata lock queued behind a long transaction stalls every query on the table. Worked example: `scripts/customFieldsS5bDrop.js` (+ `ref/migrations/2026-10-13_custom_fields_s5b_drop_clio_columns.sql`). With more than one tenant, a migration is run on every tenant through `node scripts/tenants.js migrate scripts/<x>.js [--apply]` (root through the Auth Proxy; canary order, the environment-wired tenant first — tenant 3 today; it stops at the first NO-GO): `ref/TENANCY_RUNBOOK.md` P4. Which tenant that is comes from env `IMPLICIT_TENANT_ID`, so code never compares a tenant id with a literal 1: it asks `tenant.implicit()` / `tenant.platform()` (`tests/tenantLiteralOne.sweep.test.js`).
  When the migration must run BEFORE its slice lands (SQL → backend), run the script from the COMMITTED SHA, not a worker's live tree: `git worktree add --detach ../apigcr-verify-<slice> <sha>`, symlink `node_modules` and `.env` from the main checkout (the script loads `.env` from its own `scripts/..`), hand Fred `cd ../apigcr-verify-<slice> && node scripts/<x>.js [--apply]`. The manager may run the read-only CHECK itself first, so Fred's `--apply` follows a known GO. Before landing, verify the end state live (RO SQL on information_schema), then squash-merge. Proven on access D1 (2026-10-15). Even with Fred's standing word to run it, a session in auto mode may find `--apply` REFUSED by the permission classifier (comms-polish-2, 2026-11-16: one CREATE TABLE went through, the next two ALTERs did not — nothing distinguishes them but the classifier's mood). Run the CHECK, keep building the slice, and hand Fred the exact `--apply` line in the turn's NEEDS FRED block; the slice waits for it.
- **An action that needs Fred's own browser session** — a smoke test of a new staff route (a session key cannot hold a staff JWT), a one-statement data change through the SU console that needs no session setting — ships as ONE self-checking `apiSend` snippet he pastes into the main YisraCase window's DevTools console (Fred, 2026-10-28). Read the route for the body first (the SU console is `POST /admin/db/query {query, allowWrite}`; `apiSend` handles the SU step-up 401 itself). The snippet checks its preconditions and refuses on a mismatch, acts, re-reads to prove the end state, cleans up whatever a smoke test created, and ends on ONE `GO — …` / `NO-GO — paste this to Claude` line. It never prints a secret or any part of one — a check on a secret returns yes/no columns. A change that needs a session setting, or more than one statement in order, is still a node script (above). Worked examples: the shared-values smoke test and the Calendly row delete (settings-access arc, 2026-10-28).

## Load-bearing invariants (silent-breakage list)

These five are the ones that have actually bitten:

- **Outbound auth:** use async `buildHeadersForCredential(db, id, url)` everywhere — it handles all 5 credential types. Sync `buildAuthHeaders(cred, url)` returns `{}` for OAuth2: a silent break.
- **Post-commit side effects** (GCal sync, SMS, sequence enrollment) are fire-and-forget with `.catch()` — the UI reports success even when they fail. Verify outcomes via DB queries, not UI behavior.
- **Trigger rules:** the UI DELETE+REINSERTs action rows on every save — SQL patches keyed on action `id` silently no-op. Fix trigger actions through the UI.
- **Transactions:** everything goes through `withTransaction(fn, opts)`. `retries:1` only for pure-DB spans; any external side effect (SMS, email, webhook, GCal) in-span requires `retries:0` — or move it post-commit. Verify where commit actually lands before asserting retry semantics. The pool re-runs a dead-socket statement once ONLY when it was never sent (a closed connection, a connect-phase failure) or the statement is a read (`lib/dbTransientRetry.js`); a write after a coded socket error is handed back, and `withIdempotency` then KEEPS the claim (`releaseUnlessAmbiguous`) — never re-run a write that may have been applied (S6d-3, 2026-11-30).
- **SQL mode is relaxed** — no `STRICT_TRANS_TABLES`, `ONLY_FULL_GROUP_BY`, or `NO_BACKSLASH_ESCAPES`. It is an explicit Cloud SQL database flag, not a server default (`ref/INFRA_GCP.md` §7). Never enable strict mode: `cases` has NOT-NULL columns without defaults and `listCases` relies on relaxed GROUP BY. Escape LIKE wildcards (`%`, `_`, `\`) in user search input. Enum-ish varchar columns are app-validated, not DB-enforced.

The rest, in no particular order:

- **`custom_code` workflow steps run in a forked child, never in this process** (`lib/customCodeRunner.js` + `lib/customCodeHarden.js`). `vm` is not a security boundary: a sandbox holding any host object is walked back with `input.constructor.constructor('return process')()`, and in-process that reached `process.env` and the DB credentials for anyone who could save or test a step. The child gets `env:{}`, no reachable host object in the context (input arrives as JSON parsed inside it), no `mainModule` to require through (cleared on `setImmediate` — a `--require` preload runs BEFORE node assigns it, so clearing it synchronously is undone), and refused sockets. Never move execution back in-process, and never put a host object in that sandbox. It is blast-radius reduction, NOT containment — the child keeps outbound network, so Cloud Run's metadata server is still reachable; an isolate or egress restriction is the real fix (`ref/plans.md`). A step's return value crosses by a tagged round trip that preserves Dates and non-finite numbers, because `{{this.x}}` resolves against it. SAFE MODE (config `code_mode:'safe'`) runs the body in a QuickJS/WASM guest engine instead (`lib/safeCodeRunner.js` — same child, same contract, no `Intl`): a real boundary, which is what makes a safe step authorable by Casey. Dispatch fails closed at the one executeJob choke point — safe ignores the child flag, an unknown mode throws, no fallback to `vm`; for standard steps only an explicit `custom_code_child_process` = `'0'` selects the legacy in-process path (an absent row runs the child, since 2026-10-26) — and the row read is the OPERATOR's (the wired tenant's, `firmConfig.platformCfg`), never the step's own tenant's: a tenant superuser writes any row of its own `app_settings`, so a switch over the shared process is never an ambient `cfg()` (it joins `PLATFORM_ONLY_KEYS`; `hook_async_ack` is the other one, 2026-12-30). The operator's `'0'` reaches the wired tenant's steps only: any other tenant's standard step runs in the child whatever it says. Never add a fallback, and never widen what the guest can see. Safe steps are open to all staff; STANDARD needs `automations.manage`, enforced on every code writer — the workflow step routes, test-step, the scheduled-jobs POST/PATCH (found ungated 2026-10-22), and hooks (gated since B5). The email/phone ingest rule + suppression create/update and `test-match`/`test-transform` carrying `code` mode (`lib/ingestCodeGate.js`) and trigger rule POST/PUT and `test-draft` carrying a `code` match or transform (`lib/triggerCodeGate.js`) take the body from any staff JWT — it runs in the guest (next bullet) — and refuse it from an API key without `automations.manage`. A new code-accepting writer joins one of these gates in the same slice.
- **Every other code BODY runs in the QuickJS guest, in the sandbox child — never in this process** (`lib/guestCode.js`, since 2026-10-26). Trigger match + transform (`triggerService._runCode`, was `node:vm`), email/phone ingest rule match + transform, both log-suppression services, hook filter + hook/target transform (all were `new Function('input', code)` in this process, with `process.env` one expression away and no time limit), and the rule previews / native test endpoints (same engine as production — a preview on another engine is a lie). The in-process `vm` / `new Function` class is GONE from these sites: the only `new Function` left in `services/` is compile-only (the test-match syntax pre-check, never called; `formTemplateService`'s save-time parse). Contract kept: the body is a function body over `input` using `return` (guestCode wraps it), a thrown value's `.message` crosses verbatim, the value crosses with the `__cc` tags, matches reduce to a boolean IN the guest. Every call is ASYNC and every caller awaits — an un-awaited promise is truthy, i.e. a match that always matches; the matches compare `=== true` so a dropped await fails closed, and `tests/codeBodySites.guest.test.js` pins the await at every orchestrator. No fallback: an engine failure is the site's failure (match/suppression → non-match; a hook filter whose body ran and threw/timed out → non-match, but one that got no slot (`GUEST_CODE_BUSY` — no decision was made) → the execution `failed`, `filter_passed` NULL (Fred, 2026-10-27); transform — trigger, ingest, hook and hook-target alike → failed, nothing delivered: a hook execution reads `failed` with no target run, a failed hook target is skipped and retried ONCE; a BUSY hook filter/transform is re-queued by `lib/hookDrain` and run again a tick later, up to 3 attempts — no sender is asked to redeliver). The hook receiver answers 200 at receipt, before any body runs (below); 503 only when the maintenance spool cannot store an event. Limits: 15 s wall (`TRIGGER_CODE_TIMEOUT_MS` / `GUEST_CODE_TIMEOUT_MS`), 64 MB guest heap, ≤ 4 children at once (`GUEST_CODE_MAX_CHILDREN` — each is ~85 MB on a 1 GiB instance). The 4 are split into LANES: `events` (triggers, ingest rules, suppressions — 2 reserved), `hooks` (1 reserved), `preview` (editor tests, dry runs, Casey previews — none reserved, the DEFAULT, so a site that forgets its lane can never take a production slot); a waiter past its lane's queue budget (`GUEST_CODE_QUEUE_WAIT_MS_<LANE>`) or past the queue cap fails closed as `GUEST_CODE_BUSY`, the site's own failure. A new code site names its lane in the same slice and adds its row to `tests/guestCodeLanes.test.js`'s site table. No `Intl`, and the guest's locale `Date` methods ignore `timeZone` silently — firm-local dates are computed from UTC (worked example: email rule 24's docs@ digest transform, kept at `ref/migrations/2026-10-26_docs_digest_transform.json`). Trigger and ingest bodies are open to all staff since Fred's 2026-11-15 ruling; the hooks gate above stays UNCHANGED — relaxing it is Fred's decision (`ref/plans.md`). The `custom_code` STANDARD path is untouched by this.
- Dockets: `case_number` / `case_number_full` are opaque free text server-side. Docket-shape parsing is BK-specific and lives client-side ONLY. The server stores opaque strings and collision-checks by equality — never parse or validate docket shape server-side.
- Collation: `documents.external_id` and `entity_folders.external_id` are `utf8mb4_bin` (case-sensitive Dropbox IDs — load-bearing). `court_ai_log.message_id` and `email_log.message_id` are both `utf8mb4_general_ci` (verified live 2026-10-05); the explicit `COLLATE` clauses on the court-side joins are no-ops kept as insurance against re-divergence.
- Timezone: the firm zone is asked for per call — `firmTz()` / `firmTzFor(t)` in `lib/firmTime.js` — never read from env and never captured at module scope: 4LSG's is `America/Detroit` (setting `firm_timezone`, else env `FIRM_TIMEZONE`, else that literal — the implicit tenant only); another tenant has its setting or the call throws (`FIRM_TZ_UNSET` / `FIRM_TZ_NOT_LOADED`), never a default. SQL takes the zone as a bound `?`, never spelled in the statement. `tests/firmZone.sweep.test.js` fails on a new zone literal or env read in `lib/ routes/ services/ startup/`. The DB pool runs UTC; `appt_date` is firm-local naive. Use `CONVERT_TZ`/`DATE_FORMAT`; Luxon server-side.
- Contact phone/email `start_date` NULL means "since forever". Never `COALESCE(?, CURDATE())` on insert.
- Contacts: `contact_kind` ('person'|'org') is the entity axis; `contact_type` is a dirty free-text role label — never overload it. Org EIN lives in `contact_ssn` (inherits SSN handling by design). Since the 2026-09-24 ruling `contact_ssn` is an ordinary column to staff and automation — `{{contacts.contact_ssn}}` resolves in templates (Form 121); only the portal card engine, domain-event envelopes, public prefill and Casey's `sql_read` still refuse it (AI_CONTEXT §2, §33). Casey's `api_get` does NOT: `GET /api/contacts/:id` hands her `contact_ssn` and `contact_dob` with the rest of the contact, and only her prompt tells her not to print them (found 2026-12-24; closing it is a Casey slice, `ref/plans.md`).
- **Booking and manage links are not secrets** (Fred, 2026-12-21). A booking page's address (`/book/<slug>`), a contact's booking link (`?c=…`, `contacts.contact_token`, once `booking_token`) and an appointment's manage link (`/m/<token>`, `appts.appt_manage_token`) go to clients in plain email and text, and holding one allows no more than a phone call to the office does: book, cancel or reschedule that appointment. A session reads them, prints them, puts them in a report to Fred and shares them with staff; Casey may share them with staff. Never refuse, mask or withhold one as though it were a credential. Two limits. This repo is public, so a real client's token is still replaced before it is committed in a fixture (Two one-way doors). Casey follows it: `lib/caseyRedact.js` exempts exactly these two keys (`CLIENT_LINK_KEYS`) from its `*_token` redaction and the prompt tells Casey they may be given to staff, never put in a web lookup. The rest of the code is stricter than this ruling today — the report manifest leaves both columns out as "tokens that grant access if leaked", `lib/domainEvents.js` strips `contact_token` from event envelopes — relaxing any of those is a slice with its owner, not a reading of this line.
- Portal visibility requires `case_relate_type IN ('Primary','Secondary')` — never demote a portal user to 'Other'.
- Deliberately separate: `caseService.searchCases` (picker-shaped) vs `listCases` (display-shaped). Do not converge them.
- **Naming a stored credential needs `automations.manage`** (`lib/credentialUseGate.js`, 2026-12-25). Allowed URLs say where a credential goes, not who sends it: the internal credential reaches every route of this app as the machine, so a staff login that could save or live-test a webhook step naming it held every capability. A caller without the capability keeps a use already stored in the same definition (credential + method + URL as written) and adds or changes none. A new writer that stores a step, action or job — or a route that takes a `credential_id` — calls the gate in the same slice and joins the writer table of `tests/credentialUseGate.routes.test.js`. Detection fails closed: outside a webhook / http config, any `credential_id` key at any depth is a use. A gate that reads the STORED config holds only while no engine can rewrite that config at run time: the sequence engine resolved placeholders over the JSON text, so `"{{x|default:credential_id}}": 1` saved clean and ran as credential 1 (caught in review; it now resolves string values only, `resolveConfigValues`). Test a gate against what the engine runs, not only against what the route stores. A credential marked `system_only` is refused by the loader itself unless the caller passes `{ system: true }` — written in the integration's own code, never taken from a request, a step config or a setting; `SELECT`ing that column means the `credentials` migration runs before the code on every tenant schema. The credential LIST is by capability too (`GET /api/credentials`: id, name and type without `automations.manage`; system-only rows only with `?system=1`), so a picker's list may lack the credential a step holds: every picker keeps the stored id as its own option, or the next save stores none and the step runs with no authentication. Eight pages did that; the eighth was found only in review, because the test listed the pickers its author knew. A new reader of the list joins the inventory in `tests/credentialListVisibility.test.js` and the picker test — when a rule covers "every X", test an inventory found by sweep, not a list from memory. **A sealed code run is judged more strictly than a caller without the capability** (2026-12-28): every gate call passes `callerOf(req)`, never `req.auth`, and for a run a kept use must be a wholly unchanged step, action, job or hook target — so running code adds no stored login to an automation, changes no configuration of a step that holds one, and copies no definition that holds one (`refuseRunCopy` on the five duplicate routes; a person copies as before). It can still start an automation that already holds one. A new writer or duplicate route joins `tests/credentialUseGate.codeRun.test.js`'s sweep in the same slice. And a credentialed request whose address came from a template must keep the template's SHAPE at send time (`lib/credentialUrlTemplate.js`): a placeholder fills one piece, never a path part, a query boundary or the host; fail closed, nothing sent. The engine or route always sets `url_template` from the address as written, after any spread — never from a stored config or a request — and a new caller of `executeJob` / `executeWebhook` joins `tests/credentialUrlTemplate.sweep.test.js`. The save-time gate alone was not enough: the value arrives at run time, from whoever starts the automation.
- Cloud Tasks delivers at-least-once — every handler needs a dedup key / idempotency.
- **The hook receiver acks first and works after** (`routes/api.hooks.js` → `lib/hookDrain.js`, 2026-10-27): `POST /hooks/:slug` writes the `hook_executions` row (queued: `received`, `claimed_at` NULL), AWAITS the Cloud Tasks doorbell, answers `{status:'received'}`, and nothing of ours runs in that request — RingCentral blacklists a subscription after ~10 min of answers slower than 3 s. The row is the scheduling authority (the drain claims it with one conditional UPDATE; the 60 s cron drains unrung rows); the task is a doorbell. Four rules: (1) never put work back in the receiver's request — the kill switch `hook_async_ack`=`'0'` is a rollback, not a mode (that path asks the sandbox for a 1 s per-call wait, `REQUEST_BOUND_QUEUE_WAIT_MS`, because the hooks lane's own 10 s budget assumes nobody is waiting); (2) a NEW synchronous caller of `executeHook` (anything that runs a hook outside the drain) inserts its row CLAIMED (`recordExecution` `claimed:true` — executeHook does this when no `executionId` is given) or the drain will run the event a second time; (3) a row stuck in `processing` is never re-run automatically — targets may have fired; (4) dedup on the provider's event id (`hooks.dedup_path` → `hook_executions.dedup_key`, UNIQUE with `hook_id`) happens ONLY in the receiver's `recordExecution({dedup:true})` — a synchronous run stores NULL, because an operator's replay is deliberate, and NULL keys never collide. The doorbell must be awaited inside the request: a detached enqueue starves under Cloud Run's post-response CPU throttle (37% vs 97% landing within 2 s, measured 2026-10-27).
- Sync bus: handlers triggered by a bus message must never emit on the same bus. Dirty-fence echo stamps go at fetch START, not completion. A new write endpoint on a bus-watched entity (cases, contacts, their children) is SILENT to every other open frame until it is registered in `public/js/yc-sync.js` MATCHERS and its response carries the field diff (`changes`) — the writing page repaints itself from the response, so the gap is invisible in the page you test from. Bitten by `/pipeline/move` (Oct 2026): moves wrote the DB and the case page, and no open board heard it. Adding a write route = add the matcher + its ycSync test in the same slice.
- Alert severity convention: transient (timeout / socket / 429 / 5xx) AND first occurrence for its subject → `warning`; repeated or non-transient → `error`. Warnings still record to `system_alerts` but never email on their own (`alert_email_min_severity` = 'error'). Born of alerts 152–154 (Sept 2026): three error-severity IT pages for self-healing blips, zero action needed. Sites: `documentSyncService.syncAll` ("repeat" = `root.last_error` still set when the tick claimed the root), `fieldDefReconciler` boot connect-fail. Its boot lock-busy only logs, no alert (a boot backstop losing GET_LOCK to a sibling running the same idempotent diff is a no-op); a MUTATION or manual trigger losing it still pages — no periodic reconcile sweeps up after it. New alert sites follow this.
- **A request value is TEXT before it is a SQL parameter.** mysql2 writes an array parameter as a bare list, so a JSON body's `{"token":[0]}` reaches `WHERE token_col = ?` as `= 0`, and MySQL compares a string column to a number numerically — every value not starting with a digit 1–9 equals 0. `POST /auth/reset-password` checked only `!token`, so an outsider could set a password with no email read (found in review 2026-12-23; `tests/authResetHardening.mysql.test.js` shows the engine doing it). The same array slips past a JS `=== 'word'` gate and then stringifies to the word (`taskService`'s link type). A route that compares a body value to a string column — above all a secret — checks `typeof v === 'string'` (and the value's shape) first; `req.params` are always strings, a JSON body never is. A mocked database cannot show this.
- A SQL boolean expression (`(x LIKE 'y%') AS flag`) reaches JS from mysql2 as 1/0, not true/false — map it with `!!` before a client checks `=== false` / `!== false`, or a 0 slips through (`0 !== false` is true). Caught in review (access D3, firmData `active`, 2026-10-15).
- A table or column added to `lib/reportSchema/manifest.js` (the curated read set for reports and Casey's `sql.read`) is unreadable in production until `scripts/reportGrantUserProvision.js --apply --rotate` (root through the Auth Proxy; `REPORT_DB_PASSWORD` = the password Cloud Run already holds, or the live report pool loses its login) has re-generated the per-column grants of the least-privilege `yc_report` account — `SELECT command denied` otherwise. On tenant 1's schema `--apply` is a NO-GO unless `REPORT_DB_USER` is the account in env `user_report` (run the CHECK first). With more than one tenant the regrant runs per tenant, with `--database <schema>` and that tenant's report account. It is the SQL step of that slice's deploy order: run BEFORE the backend deploys (A11, 2026-11-02; the script's CHECK mode is read-only and prints the plan).
- A new app_settings key = an entry in `lib/settingsRegistry.js` in the same slice (its kind, ONE editor home, type): the home decides who may read and write it, and `tests/settingsInventory.test.js` fails on a key the code reads that the registry lacks. A registered key's label / type / category come from code — the DB row holds only the value (AI_CONTEXT §32).
- Module resolution: `require('./internal_functions')` resolves to its `index.js` — adding function files needs no consumer updates.
- Internal functions require services LAZILY (inside the function — the `// lazy require (convention)` lines). Modules the services themselves load pull the registry in mid-load (aiService → aiPrompts → assistantAnswer → internal_functions), so a module-scope `require` of a service can capture its half-built exports and fails only in a process that loaded the service first — production, not a test that loads the registry first. query_ai was dead 2026-10-23→26 that way, as a warning nobody was emailed (`tests/queryAiLoadOrder.test.js` loads aiService first).
- New internal function = a CTA exposure decision: any registry function with `__meta` (not controlFlow/`__`-prefixed) becomes eligible for SU-minted `/c/` link plans unless added to `CTA_FN_DENYLIST`; the explicit eligible-set test fails on every addition so the choice is deliberate. Low risk — mints are SU-gated + audited, plans frozen at mint, runtime guard on timing returns — so this is a 30-second review, not a security crisis. Deny plumbing and anything needing engine context. ref/CTA_DESIGN.md §4. Same deal for opening a param to clicker input (`__meta.ctaInputParams`, snapshot in tests/ctaInputs.test.js — §12); and the Dockerfile `CMD`'s `--enable-experimental-regexp-engine` is load-bearing for input patterns (boot log `[CTA] linear regexp engine`).
- Client JWT rides exactly two transports — the shell's `apiSend` / `uploadWithProgress` (frozen bindings, root-relative-only, `redirect:'error'`); panes never read the token (liveHost.html is the one standalone exception). Authored bytes never serve executable on the app origin — new byte-serving routes copy the documents-raw allowlist+nosniff pattern. Details: AI_CONTEXT §3.
- `case.html` and `contact.html` render in quirks mode (no doctype): tables there don't inherit `font-size` — declare it on the table (`.logTable` does). Expect other quirks (box model) until the doctype slice in `ref/plans.md` lands.
- `scripts.js` injects its dialog CSS from `<head>`, BEFORE `style.css`'s `<link>` — an injected rule that only TIES a style.css rule loses. The usual winner is style.css's global `input:not([type=radio]):not([type=checkbox])` (0,2,1, 200px wide). Win on specificity (scope through `.swal2-html-container` or the dialog's container), never by load order. Bit four dialogs in the Oct 2026 mobile arc.
- On a page loading `style.css`, dark mode's global `button` rule (0,10,2) outranks any class rule: a selected state (`.active`, `.on`) keeps its class and paints nothing, in dark only. Nine controls shipped that way, the new-appointment slot picker the last one found (2026-11-01). A new button with a selected state joins that rule's exclusion and `tests/darkButtonStates.test.js`; a page's own theme test proves nothing unless it runs with `style.css` loaded.
- jsdom applies no `text-transform` / `letter-spacing`, and `textContent` never
  shows them: a `<code>` hint inside workflows.html's upper-casing `.field label`
  read `contact_id` in every jest test and CONTACT_ID in Chrome (AUTO_UI U1 review,
  2026-11-30). A claim about inherited or overridden CSS is pinned on source in
  jest AND proven once in headless Chromium with `getComputedStyle` (puppeteer-core
  with the `findChrome()` of `scripts/mobile-survey/manualOrdinals.js`; the pane's
  `<style>` blocks over one element on a `file://` page suffice).
- Form labels and hints have one look each, set by CLASS, never inline font/colour: labels `.input-label` / `.yc-flabel` / the dialog label rules, hints `.sub-label` / `.yc-hint`. Where each is defined: AI_CONTEXT §12.
- A `type="password"` input OUTSIDE a `<form>` hands the page to Chrome's
  password manager, which ignores `autocomplete="off"`: with no form it reads
  the whole document as one login form, pairs the password with the nearest
  VISIBLE text input before it and fills the saved USERNAME there — a search
  box, a profile field — dropdown and all, even when the password itself is
  hidden in a modal nobody opened (comms.html's purge dialog put 'IT' in the
  Phone search box, 2026-11-05). Every password field is contained: inside a
  real `<form>` holding its own hidden `autocomplete="username"` input (the
  SU elevate dialog is the oldest example), or — for a field that is not the
  signed-in user's own password, like a stored credential secret —
  `autocomplete="new-password"`. Swept by `tests/passwordAutofill.test.js`.
- An inline handler (`onclick="…"`) resolves names against the element, its form and `document` BEFORE `window`: a page function named `write`, `open`, `close`, `clear`… is shadowed by the document member. The Theme page's Advanced tab called `write(…)` → `document.write` and blanked the page for seven weeks (fixed ui-custom S5d, 2026-10-16). Name handler functions so no document/element member can shadow them; a test that calls the function directly cannot catch this — dispatch on the rendered control.
- Validator regexes run on request bodies any staff JWT can send: keep them linear. An optional separator between repeated groups (`(?:\s*[,/]?\s*ARG){2,3}`) backtracks super-linearly — one 52 KB theme body blocked the event loop ~5 s (ui-custom S5d review, caught before landing). Make separators mandatory, bound every repeat, and pin the worst case with a timing test.
- `overflow: hidden|auto` on a direct child of a flex column drops that child's min-height floor: once the column is taller than its box, the child is squashed and clipped. Bit the Comms tab and the sidebar section labels (b10fedb). Pair it with `flex: 0 0 auto`, or don't put overflow on the flex child.
- **List tabs re-render from a row cache** (`appts`, `events`, …) so the Columns picker can repaint without a fetch. The invariant: EVERY fetch outcome — success, empty, error — reassigns the cache AND re-renders, and the colsRender functions render rows unconditionally. A fetch path that skips the assignment on empty (an early-return counter check) leaves the previous page in the cache, and the next picker toggle resurrects dead rows under live action buttons (stale-status Update on a canceled appt — caught in S3b review, custom_table_view arc, 2026-11-04). A new fetch branch or early return on a list tab keeps the assignment above it.

## AI session data access

- **MCP is the preferred surface for a dev session** (Casey v2 S5a, 2026-11-23): `claude mcp add --transport http yisracase https://app.4lsg.com/mcp --header "X-Readonly-Api-Key: ycro_…"` gives the session key's tools — `whoami`, `readonly_sql`, `settings_read`, `scratch_get` / `scratch_put` / `scratch_delete`, `alert_it`, `lookup_routes`, `read_source`, `search_docs`, and `casey_review_list` / `casey_review_chat` with the `casey.review` scope (SU-minted, 24 h-capped like `sql.ro.sensitive`) — judged per tool from the key's scopes; a tool with a route calls it over loopback with the key's own header, so the curl rules below are the tool's too. Add it at the default local or the user scope, never `--scope project` (it writes the key into the repo's `.mcp.json`). The curl surface stays for sessions without MCP.
- The `ycro_` session key is scope-governed (access B1): legacy NULL-scope keys keep the historical surface (readonly SQL, scratch writes, IT alerts, the `temp.clio` Clio proxy); NEW mints default to `sql.ro`+`scratch`+`alert` — `temp.clio` and every wider scope is an explicit grant. The dropbox and zohosign `temp.*` proxies are gone (deleted 2026-12-24; the names are retired and inert in a stored row). A 403 names the missing scope; `GET /api/readonly/whoami` (any live key, no scope needed) returns what the key holds and when it really expires, so call it rather than reading the key string, whose suffix is only a hint. `GET|POST /api/readonly/front-door` (`sql.ro`) answers what the origin saw of the caller's own request — front-door mode, whether the secret was accepted, the host and client IP the app derived, the socket address, the forwarding headers; a POST with `Content-Type: application/vnd.yisracase.proof` also returns the body's byte count and SHA-256. An EXPIRED root key asks its creator for a renewal with `POST /api/readonly/renewal-request` `{reason (10–200 chars), ttlMinutes?}` (same key; the expired 401 names the route) and polls `GET` until `approved` — the secret is unchanged, so retry with the same key. Vocabulary: lib/capabilities.js KEY_SCOPES; a `keys.mint` (SU-minted manager) key mints its own child keys at `/api/readonly-keys/children` — `sql.ro`/`scratch`/`alert` ∩ the parent's only, ≤24h and ≤ the parent's expiry, dead with it, sharing its alert budget; the manager may also renew its own children (`POST …/children/:id/renew`). A `tasks.own` key (SU-granted; never a child) may create tasks for any active staff member and manage only the tasks it created, via `/api/key-tasks`. A slice scope saying "no live-DB writes" means app tables; it never covers scratch: filing `ns=docs` debt at discovery is expected from every session, workers mid-slice included.
- Readonly SQL: `POST https://app.4lsg.com/api/readonly/sql` `{sql, params?}`, header `X-Readonly-Api-Key` (session key from Fred — never commit one). SELECT/SHOW/DESCRIBE/EXPLAIN; CTEs blocked — use subqueries. Table tiers (lib/sqlGuard, access SEC-3): `app_settings` + `app_settings_versions` + `email_ingest_sources` + `user_secrets` (live credentials; the second is the values settings held before, the last staff password hashes and reset links) and `mcp_tokens` + `mcp_auth_requests` (the OAuth connector's token and request hashes) are denied to EVERY key (SU db console only); settings without their secrets: `GET /api/readonly/settings` (`sql.ro`). The SENSITIVE content tables (`jwt_api_audit_log`, `ai_calls`, `comms_transcripts`, `comms_no_transcribe`, `comms_summary_guides`, `admin_audit_log`, `readonly_query_log`, `casey_chats`, `casey_messages`, `casey_cards`, `casey_card_steps`, `comm_consent_events`, `followup_items`, `followup_events`, `cta_links`, `cta_executions`, `mcp_grants`, `mcp_grant_levels`, `mcp_call_log`, `mcp_snippets`, `code_run_confirms`, `mcp_snippet_openers`, `mcp_drafts`, `mcp_item_notices`, `page_visit_salts`, plus v1's dropped `assistant_chats` / `assistant_chat_messages`, kept listed so a restore is born covered) need a key holding `sql.ro.sensitive` (SU-minted, 4h default / 24h max; legacy NULL-scope keys do NOT hold it). Spend/meta questions about AI calls: query the `ai_spend` view. Targeted queries over table dumps.
- Scratch (cross-session notes): `PUT/DELETE /api/scratch/:ns/:k` `{v, meta?}`; read from `rw_scratch` via the SQL endpoint. Manager state lives in `ns=fred`.
- IT alert (push a finding to Fred without a human round-trip): `POST /api/alert/it` `{subject, message, severity?}`, same `X-Readonly-Api-Key` header. Delivery is DERIVED from severity — `info`/`warn` email IT, `critical` also SMS; a `channel` key is a 400. Message is plain text (escaped, no sanitizer). Synchronous: a send that throws is a 502 — but `sent.email:true` only means the SMTP relay took the handoff, so confirm real delivery via `email_log.delivery_info` (the relay's queue id) rather than the response. 10/hour per root key — fold overflow into one digest. Use it for things that are actually burning, not status updates.
- Remote agents that only need to READ code or docs need no clone: with a session key, the MCP tools `read_source` (any file of the deployed tree), `search_docs` (the manual) and `lookup_routes` (the live route catalog) answer from production — the deployed tree, not a checkout that may lag. For a grep across the whole tree, or to edit, clone: `add_repo(owner="4LSGIT", repo="apigcr", access="read")` then `GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/4LSGIT/apigcr` (generous timeout; don't interrupt index-pack). codeload.github.com tarballs are DEAD through the agent proxy — 403 with a JSON body that curl happily saves as a .tar.gz, failing later with a misleading "not in gzip format". raw.githubusercontent.com works for a quick single current file.

## Two one-way doors

- Never commit API keys (`yci_`/`ycro_`/`yck_` prefixes — the only three key prefixes that exist; the MCP OAuth connector's codes and tokens are `ycoc_`/`ycoa_`/`ycor_`; portal tokens are unprefixed JWTs) or secrets — including unprefixed ones (ingest keys, hook keys, webhook URLs). Enforced since access B4 by a pre-commit scan (`scripts/secret-scan.js`, step 0 of the hook): staged ADDED lines, key prefixes (both body shapes: legacy 64-hex and the B3 22-char base62) + common secret shapes; a deliberate fake in a test rides with a `secret-scan: allow` line marker; `SKIP_SECRET_SCAN=1` skips with a warning. A refusal names file:line and never prints the whole secret.
  **Captured PRODUCTION data (SES events, hook bodies, logs) is SCRUBBED before
  it becomes a fixture** — unsubscribe tokens, CTA/booking tokens, client IPs —
  and the sanitization is named in the test header. Most captured secrets have
  no prefix, so the scrub is the gate and the scan only the net: the scanner
  knows real-shaped `/u/` unsubscribe tokens since C6c (22 base62 chars mixing
  LOWER and UPPER case; keep fixture placeholders all-upper — the convention
  that passes), but a live List-Unsubscribe token still got within one
  reviewer of this public repo (2026-11-05). Reference copies of code deployed elsewhere (`ref/gas.js`) read secrets from that host's secret store (Apps Script Script Properties), never a CONFIG literal, so repo == deployed stays safe to round-trip. The gmail-firm ingest key sat in `ref/gas.js` in this public repo from 2026-06-03 to its 2026-10 rotation.
- Never reverse the SQL → backend → frontend deploy order. It is the only mistake here that takes production down rather than merely breaking a build.
