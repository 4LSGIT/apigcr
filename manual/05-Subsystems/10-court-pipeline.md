# 10 — The Court Email Pipeline

Court notices arrive as email and mostly handle themselves. This chapter covers
the whole path: what reads them, what happens when the reader isn't sure, the
tuning tool for the prompt behind it, and the v2 extraction layer being built
alongside.

| Part | What it is |
|---|---|
| **Extraction** | An ingest rule hands each court email to an AI extractor |
| **The executor** | Turns an extraction into case / appointment / event writes |
| **The review queue** | Where anything uncertain waits for a person |
| **Court Preview** | Try a prompt or model against real mail, with no writes |
| **Filing downloaded documents** | A sweep that names court PDFs saved to one folder and moves each to its case |
| **Parser v2** | A registry-driven replacement for the extraction half — in progress |

---

## The review queue

### For operators

Court notices arrive as email. An AI reads each one, works out what it means —
a 341 meeting, a hearing, a deadline, a docket number — and either applies it to
the case or **puts it in a queue for a person to look at**.

This is that queue: **More → Automations → Court Review**.

Anything the extractor wasn't confident enough to apply on its own lands here.
One card per message, showing what it proposes to do.

### Your four options

| Action | What it does |
|---|---|
| **Re-run** | Run it again as-is. Use after fixing whatever was wrong on the case |
| **Adopt & re-run** | Attach the docket to a case first, then run. The usual fix for "we couldn't tell which case this is" |
| **Approve / force-apply** | Apply the proposed changes |
| **Dismiss** | Nothing to do here — a duplicate, a notice about a case we don't have |

### Dismiss is terminal

A dismissed message is closed for good: it leaves the queue **and** a later
re-run of the same message short-circuits as already-handled. That is
intentional — dismiss means "this needed no action," and a message shouldn't
quietly come back later. If you dismissed something by mistake, apply it by hand.

### One card per message, always the newest

A dry re-run that stays queued writes a *new* row rather than editing the old
one, so the audit trail keeps every attempt. The queue shows only the newest, so
re-running replays the freshest payload and you see one card per message rather
than a growing stack.

### An empty queue is the normal state

The queue being empty means the extractor is applying things confidently. It's
what you want to see.

---

### Technical reference — the queue

#### Files

```
services/courtExecutor.js   Turns an extraction payload into case/appt/event writes
services/courtRerun.js      Re-run mechanics
routes/courtReview.js       The queue's HTTP surface
lib/courtResolve.js         Docket → case resolution
lib/aiPrompts/courtExtract.js  The extraction prompt
public/automation/courtReview.html  The UI
```

Extraction is driven by an **ingest rule** — the "Court: AI Extract" rule in
[chapter 10](../03-YisraFlow/10-ingest.md) — not by a bespoke inbound route.

#### Dry-run is the default, and it's hard

`executeCourtActions` defaults `dryRun` to **true** unless explicitly false. In
dry-run there are no `apptService` calls and no event or case writes — and
therefore none of the downstream side effects either: no Google Calendar, no
sequences, no confirmations.

**But the audit rows are still written**, with `dry_run=1`. Capturing intended
changes in `court_ai_log` and `ai_change_log` is the entire point of a dry run.

A `message_id` matching `/-test-/` **forces** dry-run. Mangled test ids must
never write real entities or fire side effects.

#### What "open" means — the openness rule

There is no `open` column. A `court_ai_log` row is open (still needs review)
if and only if:

- `outcome = 'queued'`, **and**
- no *later* row (`id >`) for the same `message_id` is a **closing row**, where
  closing means `dry_run = 0 AND outcome IN ('executed','none')`.

The `dry_run = 0` requirement is load-bearing: a *dry* re-run that "executes"
intended-only changes writes a `dry_run=1` row and must **not** close the queued
row.

This composes with `executeCourtActions` STEP 1 (the processed-marker), which
also blocks a live re-run of an already-handled message.

To count the open queue:

```sql
SELECT COUNT(*) FROM court_ai_log a
WHERE a.outcome = 'queued'
  AND NOT EXISTS (
    SELECT 1 FROM court_ai_log b
    WHERE b.message_id = a.message_id
      AND b.id > a.id
      AND b.dry_run = 0
      AND b.outcome IN ('executed','none'));
```

#### Dismiss, with no schema change

Dismiss writes a **new** `court_ai_log` row: same `message_id`,
`outcome='none'`, `dry_run=0`, `review_reason='dismissed:<note>'` (sliced to
255), with `classification` and `case_number` copied from the dismissed row and
`raw_response` NULL.

That row is a closing row under the openness rule, so the message leaves the
queue. `outcome='none'` with `dry_run=0` *also* trips the processed-marker, so a
later live re-run short-circuits as `already_processed` — which is what makes
dismiss terminal for live execution.

#### Duplicate deliveries never reach the AI

The inbox often receives one court email under two or more Gmail message ids,
seconds to days apart. Before the AI call, `court_extract` claims the email's
content in `court_email_hashes` (sha256 of the whitespace-normalized subject +
body). The first message id to claim a hash owns it:

- **a different message id with the same content** is a duplicate: no AI call,
  one `court_ai_log` row on the copy's own id — `outcome='none'`,
  `review_reason='duplicate_of:<owner id>'`. No card; the weekly digest lists
  it under Ignored. Live, that row also trips the processed-marker for the copy;
- **the same message id again** is a Re-extract of the original and runs
  normally.

`-test-` replays skip the check entirely. Any dedupe error fails open — the
email is processed as before. No time window: ECF bodies carry the
entered-on timestamp, so identical content means identical input.

#### A cancellation with nothing Scheduled is quiet

`cancel_event` matches against every event on the case (any status). When
nothing matches and the case has **no Scheduled event** — no events at all, or
only Canceled / Completed ones; adversary proceedings are rarely calendared —
there is nothing a reviewer could cancel, so it skips as
`cancel_nothing_tracked` with no review (the skip lists the dead pool's
`event_ids`). A show-cause dissolution still clears `cases.show_cause` first.
When a Scheduled event exists but none match, it still queues as
`cancel_no_match`.

#### A stated due date becomes a deadline

Some notices set no hearing but state a date by which something is due: a
deficiency notice ("Proof of Service Due on 9/29/2026"), a motion served with a
response notice ("Response due by 01/4/2027"), a Notice and Opportunity for
Hearing, an Order Directing the Filing of Official Form(s), a Notice of
Requirement to File Designation. The extractor classifies these
`filing_deadline` and emits one `create_event` per distinct due date:
`event_type` exactly `Deadline`, all-day, the title naming what is due, the
document it relates to and who filed it. Several items due the same day in one
notice share one event; different dates get one event each. A notice that also
sets a hearing keeps its own classification and actions, and its due dates are
added beside them.

The extractor does not decide whose deadline it is. A response date on the
firm's own motion is calendared too: read the title.

Left alone, on purpose, because other parts of the system track them: Notice of
Missing Documents (the schedules and docs deadlines come from the case-opening
workflows), filing-fee installment orders, the Chapter 13 Trustee's Final
Report, the dates inside a 341 notice, and any date by which creditors must
file proofs of claim.

For each `Deadline` the executor also creates a reminder task for the person in
**Deadline reminders to** (`deadline_tasks_to`), due two days before the date,
or today when that is already past. A deadline whose date has passed gets no
task. With the setting unset the deadline is still calendared and the
`event_reminder_no_assignee` alert is raised, as it is for a court workflow's
reminder. Cancelling the event deletes the task. This task is in addition to
the 7-day and 1-day approaching-deadline tasks every `deadline` type gets; a
deficiency is often due in less than a week, so the 7-day one may never fire.

Like every deadline, one still `Scheduled` the day after its date is closed as
missed by the nightly sweep. That includes dates that were never the firm's to
meet (a response date on its own motion): mark the event complete or cancel it
when it does not apply.

An order that moves a deadline (`update_event`) moves the event but not its
reminder task, whose date and title stay as first written (`ref/plans.md`).

Duplicates: a `Deadline` is skipped as `event_exists` only on the exact natural
key: the same docket link, type, date and title. The two slot rules that fold
other event types are not applied, because two different things are often due
the same day and their titles share the related document and the filer. One
exception: when the same message is extracted a second time (Re-extract) and
the change log shows it already created a live `Deadline` on that date, the new
one is skipped as `event_slot_exists` even if the title is worded differently.
A deadline a person entered by hand, or the same notice arriving as a second
message with different text, is not recognized and gets a second entry.

#### Entity defaults

Verified against live data:

- **341 appointment** — `appt_type` literally `'341 Meeting'`, `appt_length=10`,
  `appt_with=1`, platform defaults to `Zoom` when the payload omits it.
  `appt_date` is the firm-**local** string `${date} ${time}:00`;
  `apptService.createAppt` does the UTC conversion itself and owns
  `cases.case_341_current` / `341_appt_id` — the executor never writes those.
- **Event** — `event_link_type='case_number'`, `event_link_id` = the resolved
  docket string.

#### API

| Route | Method | Purpose |
|---|---|---|
| `/api/court-review/queue` | GET | Open items, deduped to the newest per message |
| `/api/court-review/item/:id` | GET | One item with its payload |
| `/api/court-review/rerun` | POST | Re-run as-is |
| `/api/court-review/reextract` | POST | Re-run extraction |
| `/api/court-review/adopt-rerun` | POST | Attach the docket to a case, then re-run |
| `/api/court-review/approve` | POST | Apply |
| `/api/court-review/force-apply` | POST | Apply past a guard |
| `/api/court-review/dismiss` | POST | Close it — terminal |

Normal `jwtOrApiKey` auth. Default page size 200, max 1000.

#### Related functions and jobs

`court_review_retry` and `court_activity_summary` both run nightly at 13:00 UTC
— see [the recurring-jobs roster](../03-YisraFlow/05-internal-functions.md).
`validate_case_trustee` checks a case's trustee against the docket.

---

## Filing downloaded court documents

The notices above are email. The documents themselves are PDFs somebody
downloads from the court and saves into one folder. A sweep reads that folder,
works out which docket entry or proof of claim each PDF is, gives it the firm's
file name and moves it into the case folder's Docket subfolder.

### For operators

Four settings, all under **Firm settings → Storage**:

| Setting | What it does |
|---|---|
| **Court documents to-sort folder** | The folder people save downloads into. Blank: the sweep does nothing. Only PDFs directly in it are read, not its subfolders. |
| **File court documents automatically** | Off: the sweep only reports what it would do. On: it moves files. |
| **Court documents reviewer** | The person who gets the daily review email (below). Unset: no email. |
| **Court documents: AI names unstamped files** | Off: no AI is used. On: a file with no court stamp is read by AI once and a name is proposed for a person to review (the file is not renamed or moved). The same read can supply the creditor on a stamped proof of claim, and that claim is then filed under that name. See "Files with no court stamp" below. |

What happens to a file:

| Outcome | When | Where the file ends up |
|---|---|---|
| Filed | It carries a court stamp, the case is in YisraCase, and the case has a folder | `<case folder>/<Docket folder>/<case no> - <doc no> - <title>.pdf` |
| Filed (proof of claim) | It carries the claims register's stamp, the case and its folder exist, and the creditor is known | `<case folder>/<Docket folder>/<case no> - Cl<claim no> - Proof of Claim - <creditor>.pdf`; an attachment is `Cl<claim no>-<part>` |
| Duplicate | The same bytes were already filed for that docket entry | `<to-sort folder>/Already filed/` |
| Left for a person | Anything else | Stays where it is; the reason is recorded |

Reasons a file is left: `no_stamp` (a scan, a state-court paper),
`named_unfiled` (no stamp, but the AI read named it — see below), `empty_file`
(a download that saved nothing — download it again), `no_case` (no case with
that number yet), `no_case_folder` (the case has no folder on record),
`no_notice` (the court's notice email for that entry is not in yet, or gives
this document no title), `no_creditor` (a proof of claim whose creditor could
not be read), `docket_folder_ambiguous` (more than one Docket folder
could be the one),
`name_taken`, `key_taken` (a different file is already filed as that entry),
`mixed` (several documents in one PDF, a district-court copy, or a docket stamp
and a claim stamp that cannot be told apart), `too_large`,
`parse_failed`, `storage_error`. A file waiting on `no_case`, `no_case_folder`,
`no_notice`, `no_creditor`, `parse_failed` or `storage_error` is tried again
after six hours, up to twelve times; the others wait for a person.

The sweep never deletes anything, never replaces a file that is already there,
and never creates a case folder — only the Docket subfolder inside one. An
adversary proceeding is filed once its case is linked to its own folder.

The title comes from the court's notice email for that entry. A file is never
filed under a made-up title: with no notice it waits (`no_notice`). The clerk's
initials the court puts at the end of a title — `(qrs)`, `(ADI xyz)` — are
left out of the file name.

**Proofs of claim.** A proof of claim carries the claims register's stamp
(`Case 99-50408-abc Claim 26 … Page 1 of 3`), not a docket stamp. It is filed
in the same Docket folder as `99-50408 - Cl026 - Proof of Claim - <creditor>.pdf`;
an attachment keeps the court's own Part number (`Cl026-2`). No notice email is
needed. The creditor is read from the claim form's "Who is the current
creditor?" line; an attachment swept together with its claim takes the claim's
creditor; failing both, the AI read supplies it when that setting is on, and
the claim is then filed under the creditor the AI read — the case, the claim
number and the folder still come from the stamp. Otherwise the file waits as
`no_creditor`. A claim stamp is believed only when its "Page 1 of N" is the
file's own page count: a paper that merely has a claim attached to it is
`mixed` and waits for a person.

**Files with no court stamp.** With **Court documents: AI names unstamped
files** off, these are `no_stamp` and wait for a person. With it on, each is
read by AI once:

| The read finds | The file becomes |
|---|---|
| A file already named `<case no> - <YYMMDD> - <title>.pdf` (a person or an earlier run named it) | `named_unfiled` with its own name as the proposal. **It is not read** — a second read words the same paper differently. |
| A state-court paper (district, circuit, Court of Appeals) with its case number, date and title plainly printed | `named_unfiled`: a proposed name, `<case no> - <YYMMDD> - <title>.pdf` with the date of the document. **The file is not renamed and not moved** — state cases have no filing destination yet. The proposal is in the review email. |
| Anything else — a federal paper with no stamp, not a court paper, or a read it is not sure of | `no_stamp`, with a line saying what the read saw ("looks like: …", "not a court document: …") |
| Nothing (the read failed) | `no_stamp`, and the line says the read failed |

One state case is given one spelling within a sweep: `2099-012345-CH`,
`99-012345-CH` and `99-12345-CH` all become `99-012345-CH`; a two-letter case
type that is plainly printed is never changed. The AI never supplies a case, a
docket number or a claim number, and never decides where a file goes — those
come only from the court's stamp. An unstamped file is never renamed or moved
on an AI read. The one thing an AI read can complete is the name of a stamped
proof of claim (its creditor, above), and that claim is filed. A scan of more
than 30 pages is not sent to the AI at all. Once filing is on, a file is read
once: a `no_stamp` or `named_unfiled` file is not read again, even when the
read failed. While filing is off nothing is recorded, so every report-only
sweep — the daily email's included — reads each unstamped file again.

### The daily review email

One email a day to one person — the **Court documents reviewer** setting —
listing what the sweep did and what is waiting for somebody. It goes to the
address on that person's user record. It is sent only when a recurring job runs
the internal function `court_docs_digest`; with no such job there is no email.

What it reports depends on **File court documents automatically**:

| Filing is | The email says | Where it reads from |
|---|---|---|
| Off | "Nothing has been moved. This is what the filing sweep would do." The subject ends "(report only)". | A report-only sweep of the folder, run for the email. Nothing is moved or recorded. |
| On | "N documents were filed in the last 24 hours." | The filing log: what was filed in the 24 hours before the email, plus everything still waiting, however old. |

The sections, in order. One with nothing in it is left out:

| Section | What is in it | What to do |
|---|---|---|
| **Needs a person — no case or no case folder** | `no_case`, `no_case_folder` | Create the case, or link the case to its folder. Neither is ever created automatically; once it exists the sweep files the document by itself. |
| **Needs a person — other** | Everything else that is waiting, grouped by reason with a line saying what the reason means. A move that was started and not confirmed is listed here. | Depends on the reason. `no_notice`, `parse_failed`, `storage_error` and an unconfirmed move are retried without anybody doing anything. |
| **Empty downloads** | `empty_file` | Download these again. |
| **Named, not filed — no destination yet** | `named_unfiled` — the file's name, the name proposed for it, and the court and parties | Check the proposed name; rename and file by hand. Nothing was renamed or moved. |
| **No court stamp** | `no_stamp` — a count and the file names, each with what the AI read saw when that setting is on | File these by hand; the sweep cannot tell what they are. |
| **Filed** (or **Would be filed**) | Each document's new name and the folder it went to (the folder and the one above it). Copies of something already filed are listed under it. | Nothing — this is the record. |

Each section lists at most 300 files and then says how many more there are, so in ordinary use every file is listed.
While filing is off, the email reads the folder 100 files at a time, up to 500,
and starts no further hundred once it has been reading for eight minutes;
with more than that waiting it says "There are more files in the folder than
this email covers", and the counts in the subject are of the files it read. If
nothing is filed and nothing is waiting, no email is sent that day. If no
reviewer is set, the reviewer is not an active user with an email address, or
no to-sort folder is set, no email is sent and the job's run shows as failed.

### Technical reference — the sweep

`services/courtDocFilingService.js` `sweep(db, { dryRun, limit, skip })`, run by
the internal function `court_docs_sweep`. Identity and names are
`lib/courtDocName.js`: the docket key is `<case no>#<doc no>[-<attachment>]`,
read from the footer stamp whose "Page 1 of N" equals the PDF's own page count
(a re-filed document carries older stamps too). The same key is built from a
notice email (`parseNef`), which is how a file finds its notice. A proof of
claim's key is `<case no>#Cl<claim no>[-<part>]`, from the claims-register
stamp by the same page-count rule; it lives in the same `docket_key` columns
and can never equal a docket key. Its `court_docket_entries` row has `doc_no`
0 and `att_no` = the Part. When a file carries both kinds of stamp
(`pickStamp`), the one that counts the file's pages wins, then the one filed
later; the same day is `mixed`.

A sweep evaluates at most `limit` files (100 at most) and returns `more: true`
when it stopped with files left. A report-only sweep records nothing, so the
next page is asked for with `skip` — the `externalId`s already reported. A
caller with a time budget passes `deadlineMs`: no file is started at or after
it and the sweep ends with `more: true` (the review email does, 8 minutes
from its start).

The AI read is `services/courtDocNamingService.js` `nameFromText()` (prompt
`court_doc_name`, `lib/aiPrompts/courtDocName.js`), reached only when
`court_docs_ai_naming` is exactly `1`. It sends the first 9,000 characters of
the PDF's text — or, for a scan with almost no text, the PDF itself up to
15 MB and 30 pages (a longer scan: no call) — logs no content, and validates the answer strictly: anything off is no
answer. The answer carries a kind, court, case number, date, description,
creditor, parties and confidence; any other field is dropped. A
`named_unfiled` row keeps its proposed name in `court_doc_files.filed_name`,
with `to_path` empty.

Tables: `court_docket_entries` (one row per docket key, `file_id` = the filed
copy) and `court_doc_files` (one row per file seen, keyed on the storage
handle: `status`, `reason`, `from_path`, `to_path`, `filed_name`, and the
reviewer columns). To undo a move, move the file back from `to_path`.

A file's row is written `moving`, with its destination, before the move; a run
that dies in between is settled by the next one from where storage says the
file is. A move that fails is settled the same way at once: the file is where
storage says it is, whatever the error said (`move_unconfirmed` when storage
cannot say yet). One sweep runs at a time (`lib/dbLock`, `court_docs_sweep`).

The review email is `services/courtDocDigestService.js` `build()` / `send()`
(internal function `court_docs_digest`). In report mode it calls `sweep()` with
`dryRun: true` — up to 5 times, each call skipping what the ones before
reported — so it takes the sweep's lock: a digest that meets a running
sweep sends nothing and its run fails (`sweep_busy`). In live mode it reads
`court_doc_files` and runs no sweep. Every value is HTML-escaped before it
reaches the email.

---

## Court Preview

**More → Court Preview.** Pick a real court email, adjust the prompt or switch
the model, and see exactly what the extractor *would* do — without touching
anything.

This is how you tune extraction. Nothing it does is written: no `court_ai_log`
row, no `ai_change_log` row, no case, appointment or event. (The `ai_calls` row
*is* written, because cost tracking should count a preview run like any other.)

### Using it

1. **Pick an email.** The picker lists recent court mail, newest first. Search
   by subject, or paste an `email_log` id to jump straight to one.
2. **Check the prompt.** It arrives prefilled with the live `court_extract`
   prompt, so you start from what production is actually using.
3. **Pick a model** — Sonnet or Haiku.
4. **Run it.** You get the extraction *and* the plan the executor would carry
   out from it.

The value is in step 4: an extraction that looks right can still produce a wrong
plan, and this shows both.

### API

| Route | Method | Purpose |
|---|---|---|
| `/api/court-preview/prompt` | GET | The live prompt, model and token cap, plus the model list |
| `/api/court-preview/emails` | GET | Picker source — recent court mail; `q` matches a subject or an `email_log` id |
| `/api/court-preview/run` | POST | Extraction + preview plan, no writes |

Normal `jwtOrApiKey` auth. Meant to be mounted inside the shell, so
`window.top.apiSend` exists.

> The source file still opens with a "TEMPORARY — commit-and-delete-later"
> header from when it was written. It is staying; treat the header as stale.

---

## Parser v2 — the extraction layer being rebuilt

> **In progress.** Stages 2–4 are built (`services/aiMatchService.js`); the
> registry is seeded but not yet wired, so **the live pipeline still runs v1**.
> Documented here because the design decides how the registry is filled in.

### What changes

v1 asks a model to read a court email and describe what happened, in prose-ish
JSON that the executor interprets. v2 inverts that: the model is given a
**closed list** of known item types and asked only *which of these match, what
are their declared fields, and where in the text does each value come from.*

**The model recognises; the system decides.** The only string the model emits
that matters is a `type_key`, and that is validated against the registry on the
way out — so casing and wording cannot drift.

### The registry

Two tables, and **adding a type is an INSERT plus a version bump, never a
deploy**:

| Table | Holds |
|---|---|
| `ai_match_sets` | A named set — label, description, prompt preamble, version |
| `ai_match_types` | The types in that set |

Each type carries a `type_key`, a `label`, a `disposition`
(`act` / `ignore` / `out_of_scope`), an `item_type` and `verb`
(`scheduled` / `rescheduled` / `cancelled` / `occurred` / `status_changed`),
`recognition_hints`, a `fields` spec, `collapse_same_date`, and an optional
`workflow_id`.

**Today the registry holds 42 types and every one is `disposition: 'ignore'`** —
`reply_motions`, `certificate_of_service`, `proof_of_claim_activity`,
`bnc_certificate_of_mailing` and the rest. That is the noise catalog: the docket
traffic that means nothing to us. Naming it explicitly is what lets the
actionable set stay small and legible. `ai_match_sets` is still empty, which is
why nothing loads yet.

### Per-field citations

Every extracted value must come with a **verbatim span from the source text**
proving where it came from. The verification is deterministic and ours, not the
model's:

| Situation | Result |
|---|---|
| Field marked `citable: false` (composed labels, constants) | Exempt |
| Field value null or blank | Nothing to verify |
| Citation fails on an **optional** field | That field is dropped, processing continues (recorded in `dropped_fields`) |
| Citation fails or is absent on a **required** field | The whole match is flagged |

The matcher is `lib/courtCitation`'s `citationMatches` — elision-aware,
emphasis-stripping, whitespace-normalized. Nothing in it is court-specific, and
it is **imported rather than copied**, so the v1 executor path and the v2 path
can never disagree about what counts as a faithful quote.

### Flag codes

Computed, never asked of the model:

| Code | Means |
|---|---|
| `shape_invalid` | Output didn't parse into the contract |
| `unknown_key` | A match named a `type_key` not in the registry |
| `missing_required` | A required field absent or blank |
| `citation_fail_required` | A required field's citation was absent or fabricated |

`case_unresolved`, `prior_not_found`, `prior_ambiguous` and `date_in_past` are
stage-5/6 codes and live downstream.

### The seven stages, and what exists

| Stage | What | State |
|---|---|---|
| 1 | Intake — the court email arrives | ingest rule (v1, shared) |
| 2 | Prompt generation from the registry | **built** |
| 3 | Output shape validation | **built** |
| 4 | Per-field citation verification | **built** |
| 5 | Case resolution | `lib/courtResolve.js`, unchanged from v1 |
| 6 | Prior-item reconciliation | designed, not built |
| 7 | Routing and dispatch | the workflow layer's job — `foreach` over matches plus `evaluate_condition` / `start_workflow` |

**`ai_match` never dispatches.** Stage 7 is deliberately left to workflows, so
what happens to a match is configuration rather than code.

### Prompt safety

The generated system prompt carries **only trusted material** — the registry and
our own `source_ref`. All foreign text rides in `userInput`, which `aiService`
wraps in `<untrusted_user_input>`, and the prompt tells the model explicitly
that everything inside it — including any `SUBJECT:` / `FROM:` lines — is data
and never instructions.

Court Preview v2 is expected to land alongside this, so the same tuning loop
works against the registry.
