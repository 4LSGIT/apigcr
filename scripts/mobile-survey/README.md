# mobile-survey

Phone-width layout check for the staff shell. It boots the real
`public/index.html` against a mock API and opens every surface the shell
hosts, at the widths you pass:

| Group     | What it opens |
|-----------|---------------|
| `tabs`    | every sidebar tab, plus the Calendar tab's List (rows + quick actions) and Grid modes, and All's "Customize my launcher" layout editor (open on Home, its shortcut picker, the Sidebar tab and its section-label box, its Firm pages, Keyboard shortcuts and My buttons tabs). The loop opens each tab bare, so a list tab draws no rows: Cases (`tab:tabCases:rows:*`, every Caption mode, `fixtures/api/cases.json`), Contacts (`tab:tabContacts:rows`, `fixtures/api/contacts.json`) and Appts (`tab:tabAppts:rows`, `fixtures/api/appts.json`) each have their own rows pass; Events is still measured on its headers only |
| `panels`  | every More Features / Admin panel (each `[data-target]` tile — new tiles are picked up automatically), plus sub-surfaces for some (below) |
| `files`   | a case file and a contact file, and every tab inside each (Refresh is skipped: it opens a reload confirm) |
| `dialogs` | New Client (blank, and with its already-on-file box), New Case, New Appointment, New Event, Reschedule, Show Appointment, the staff document link's dialog (`dialog:document-link`), the two deadline quick actions (complete, cancel), the two Log adopt dialogs (case docket, phone/email), the Code dialog (opened from the launcher, a long result run in it; then `dialog:code-box:confirms` — a Sealed run in the same window whose two requests each ask for the person's OK, the first answered "Send it" and the second "Don't send", so the page's record of them, two rows with a long unbroken address above the output, and the count on the status line are on screen; the mock serves the real frame document and one address that is asked about, `server.js`), the same run from the view of a filed snippet (`dialog:snippet-confirms`, `code-box/snippets/9003`, a page load of its own, made after the two AI-user snippet views below; the step fails when the run does not end with one request sent and one not sent), the view of a message draft an AI connection filed (`dialog:draft:email`, `:reply`, `:text`, `:sent`, `:started`, and `:started:rows`, the started state again with the column scrolled to the recipient rows — `mcp-drafts/9101` to `9105`: an email with one recipient who is a contact and one who is not, a long app name, a long sender, a long unbroken address and a long subject; a reply with the message it answers and a Cc; a text; a draft already sent, which shows one sentence and neither Send nor Discard; a reply from which a send was started before, which shows the warning, the tick-box with Send off, the notice that the reply does not go to the sender, an address flagged for a letter that is not a plain English one and a long contact name in its box; each is a page load of its own at `/?draft=<id>`, the view's one way in, so they come at the end of the walk, before the sign-in box's load, and a step fails when the fixture was not drawn or Send is offered where the fixture means none), the view of a filed snippet for code an AI user's connection filed (`dialog:snippet-ai:approver`, `:named` — `code-box/snippets/9001` and `9002`: the longest AI user name the rule allows, a long hyphenated approver name, a long app name with an unbroken address, a long title, an unbroken identifier in the code and Casey's panel; each is a page load of its own at `/?snippet=<id>`, the view's one way in, so they come at the end of the walk, before the `dialog:snippet-confirms` load, and the step fails when the first line, Discard or Run is not as the fixture says), the Columns modals on Cases and Contacts (the four tabs share the component; each opens with its fixture custom column turned ON, so the modal's long-label row and the grown table header both face the width check), the Follow-ups page's folded Unknown callers group opened plus its Details, Snooze, Reassign and Make task dialogs (`dialog:followups-*`), and the sign-in box on a page somebody holds (`dialog:relogin-locked`: a page load of its own whose token carries a 40-character unbroken username, the box then opened the way an ended session opens it — the fixed name, the hint and the "Not <name>? Sign out" button; the last step of the walk, and it fails when the box is not the fixed one), and From your AI (`dialog:ai-inbox:*`: the one-time notice in the reload pill's stack, the list with its five kinds of row — a new snippet, a new email draft, a snippet whose connection is gone, a text draft, a flagged item its reader cannot remove — the list's far end, the Flag dialog, the row after a flag whose alert was not stored, and the empty list; the notice, the list and the Flag dialog in dark as well; a notice, a list or a dialog that is not drawn is a failure) |

For each surface it records **horizontal overflow**: the shell document, the
pane document, any visible nested frame (e.g. `tasks.html` inside a case tab),
and an open SweetAlert dialog, where it flags a card that is off-screen,
content poking out of the card, or a content box that scrolls sideways. In
each document it also flags a visible element **cut off at the right edge
while the document itself fits** — `position:fixed` chrome such as the shell
header never widens the document, so a document-width check alone is blind to
it (the header clipped Log Out at 769–1150 px for a long time while every
surface said ok). It also takes a screenshot and collects page errors: puppeteer's
`pageerror` (uncaught exceptions) **and** a window `error` / `unhandledrejection`
listener in every frame, which is the only place "ResizeObserver loop completed
with undelivered notifications" shows up. An exception reaches both; it is
counted once.

In the launcher editor (both the personal and the firm mode) it also flags a
**tab whose label is wider than the tab**: the strip fits, so no overflow
check sees it, but the label draws over its neighbour (`box #ycLayoutEditor
.yle-tab (each holds its content)`, naming each cramped tab). Five tabs drew
over each other at 320 px that way until launcher-nits L1 let the strip wrap.

It exits **1 if anything overflows**, so it can gate a UI change. It does not
judge looks — read the screenshots for that.

**Manuals** (`panel:manualsDiv:*`): the index, the `03-YisraFlow` section, four
real chapters (`03-YisraFlow/05-internal-functions`, `03-YisraFlow/15-triggers`,
`05-Subsystems/13-custom-fields` — wide tables, long inline code —
and `02-YisraForms/11-api-reference` — API paths in headings), search results
for `workflow` (the capped 50-row list, highlighted snippets) and the chapter
its first result lands on (`search-hit`, terms highlighted), and the phone
contents drawer (with the search box). `manuals.html` scrolls its whole body inside `#content`, so a
too-wide table or an unbroken word pushes `#content` sideways while the
document stays the viewport's width. These surfaces therefore ALSO fail when
`#content` scrolls sideways (`box #content scrollW/clientW`, naming the
outermost element — or `text in <tag>` for an unbreakable run — past its
content edge). The check is per-surface (`m.boxes` in `survey.js`), not
applied to every pane.

## Run

```sh
node scripts/mobile-survey/survey.js --widths 320,375,414
```

Phone widths are the default gate, but mid widths matter too: tablet and
narrow-desktop layouts (769–1200 px) are where the header and the wide tables
broke unseen. For a change to the shell, a header, a table or anything with a
desktop breakpoint, also run `--widths 800,1000,1200`.

| Option | Default | |
|---|---|---|
| `--widths` | `375` | comma-separated viewport widths (phones: 320 small Android / old SE, 375 iPhone, 414 large iPhone) |
| `--only` | all | any of `tabs,panels,files,dialogs` |
| `--out` | `$TMPDIR/yc-mobile-survey` | screenshots + `report.json` |
| `--fail-on-errors` | off | page errors also fail the run |

A width whose walk dies on puppeteer's "Attempted to use detached Frame" or a
closed connection / target / session (Chromium going away under the walk —
the harness, not the page) is walked once more from a fresh page, its partial
rows discarded; the log says `RETRY`, and `RELAUNCH` when the browser itself
had gone and a new Chromium is started for the attempt. A second death, or
any other error, ends the run with exit 2.

Chrome comes from `PUPPETEER_EXECUTABLE_PATH`, else the standard macOS and
Linux install paths (`puppeteer-core` is already a dependency; nothing is
downloaded). A full run at three widths is ~250 surfaces and takes a few
minutes.

Output looks like:

```
375  ok        case:Overview
320  OVERFLOW  case:Sending Form
          nested /sendingform-bk.html?case_id=TESTCASE1 322/308 div.sf-contact-card (296px)
```

`docW/clientW` is the document's scroll width against its visible width; the
named elements are the **outermost** ones past the right edge — the thing to
fix, not its descendants. When the document fits (`docW` equals `clientW`), the
line reads `cut off at the edge:` and names the visible elements past the edge
with their right edge in px, e.g.
`shell 320/320 cut off at the edge: div#hdrUserArea.hdr-right (139px, right 362)`.

What counts as visible: rendered (`checkVisibility` — not `display:none`, not
`visibility:hidden`, not `opacity:0`, on it or an ancestor), not zero-size, not
inside an ancestor that scrolls or clips sideways, and not **parked** — an
element that is positioned (`absolute`/`fixed`) or transformed and lies wholly
past the right edge, the way an off-canvas drawer or a hidden toast waits. No
selector allowlist. (A document that scrolls sideways still lists every
element past the edge, visible or not, as it always did.)

## Manual heading ordinals

```sh
node scripts/mobile-survey/manualOrdinals.js
```

Manual search (`GET /manual/search`) names a hit's heading by its ordinal
among the chapter's h1..h6, counted by the server's parser in
`routes/manuals.js`; the viewer resolves it against the h1..h6 that marked
rendered in the browser. This walks every chapter on the same mock origin and
checks the two heading lists agree (text and order), then opens three hits
per chapter through the real router and checks each lands on its heading.
One `GO` / `NO-GO` line; exit 1 on any mismatch or page error. No
screenshots. **Run it after bumping the marked pin in `manuals.html`, or
after changing the heading parser in `routes/manuals.js`.**

## Browsing by hand

```sh
node scripts/mobile-survey/server.js        # http://127.0.0.1:8765
```

Open it in a browser with device emulation at phone width. Any username and
password log in (the mock `/login` hands back an unsigned token; nothing
verifies it).

## The mock

`server.js` serves `public/` through `express.static`, as `server.js` at the
repo root does — the `text/html; charset=UTF-8` header matters, because
`case.html` and `contact.html` have no `<meta charset>`. API answers:

- `POST /login`: a fake unsigned token.
- `GET /api/firm-data`: `fixtures/firm-data.json`.
- `/checklists[/…]` and `/checkitems[/…]` (the Notes & Lists ROOT routes, no `/api`): `fixtures/api/checklists.json` is the board — three cards: a case checklist with a long item, a note, a complete personal list. Before 2026-11-14 the mock answered them as static 404s and the board (`checklistsDiv`) was never surveyed past its error banner.
- any `/api/<path>` or `/admin/<path>`: `fixtures/api/<path>.json` if it
  exists (exact path, no prefix fallback), else an empty-success envelope
  that covers the list shapes the panes read (`data`, `rows`, `entries`,
  `documents`, …), so an un-fixtured pane renders its empty state.
- `GET /manual`, `/manual/:section`, `/manual/:section/:file`: the REAL
  `routes/manuals.js`, reading the repo's `manual/` from disk (no DB, no
  fixture). Only its auth middleware is stubbed: `lib/auth.jwtOrApiKey` is
  pre-seeded in `require.cache` with a pass-through while the router loads,
  then the cache is restored. The Manuals panel therefore surveys real
  chapters — a manual edit can fail the gate.
- `GET /api/email-senders/sendable` (E1b): `fixtures/api/email-senders/sendable.json` — one of the two senders in
  `firm-data.json`'s `emailFrom`, so the From lists of Communicate, both sending forms, Campaign and My profile draw
  narrowed.
- `GET /api/app-settings` (settings arc): `fixtures/api/app-settings.json` —
  generated from `lib/settingsRegistry.js` with synthetic values: every home
  and section, overlong values, whitespace-padded Dropbox paths, rows with no
  value, two automation variables — filtered by `?home=` the way the route
  does; `…/:key/history` per key (`app-settings/firm_name/history.json`);
  PUT and restore echo. `credentials.json` feeds the System tab's credential
  pickers (and the API Tester's).
- `/api/closed-days[/preview]` (Availability Manager → The firm): made by the real `closedDaysService.view()` over a
  synthetic list, `today` fixed at 2026-12-24; surveyed bare, with a day's popup, the day dialog and Each person.
- `GET /api/followups` (Follow-ups F4): `fixtures/api/followups.json` — every group at once (the mock ignores
  the query): a long contact name, an overlong address, a long want holding an unbroken URL, four channel badges, a
  snoozed lead, two unknown callers, a closed and a dropped row; `followups/1.json` is the Details dialog (a long
  subject, an unbroken text, a withheld recording). The tab pass measures the rows (`tab:tabFollowups`).
- `GET /api/brands`, `/api/booking-views`, `/api/booking-views/providers` (brands arc BR1c): `fixtures/api/brands.json`
  — a brand with an overlong name, slug, email and links and a sender that is no longer offered, a plain one, a retired
  one — and three booking views, one on each kind of brand. They feed Config → Brands (`panel:caseConfigDiv:brands`,
  its editor open on the long brand as the holder, `…:brands-editor` and `…:brands-editor:bottom`, and read-only as the
  staff persona, `…:readonly:brands-editor`) and the Booking Manager's view editor (`panel:bookingDiv:editor`, open on
  the branded view with its picker in view). An editor that does not open, a Save shown read-only, or a picker that
  does not hold the view's brand is a failure.
- `GET /api/cases/TESTCASE1/billing` and `GET /api/billing/receivables` (billing B1c): `fixtures/api/cases/TESTCASE1/billing.json`
  — the case page's Billing tab with an issued and a void invoice, a long charge description and a voided payment — and
  `fixtures/api/billing/receivables.json` — the temporary "Who owes" page (`panel:billingTempDiv`, placed on More Features
  in `firm-data.json`): a nine-figure amount, a long hyphenated name, an unbroken one, a long status, a Clio id that is not
  one, a row with nothing owed (hidden until the box is unticked).
- `GET /api/appts/7000` (leads L3c): `fixtures/api/appts/7000.json` — the appointment the `show-appt` dialog
  step opens, with intake answers and an attribution of the longest values the columns hold
  (64-character utm values, a 253-character host and referring host), so the form's read-only **Came from** line is
  in the shot at every width. Before this the route answered the empty default and the dialog drew no appointment.
- `GET /api/booking-views/stats` (leads L3b): `fixtures/api/booking-views/stats.json` — the counts of the three
  booking views (the mock ignores `?days=`): one with ten source tags (one of 30 characters, one whose visits are
  not known apart), ten utm_source values, 64-character utm values, a 253-character referring host and a By host list
  (leads L3d-2: the firm's names, another domain, a 253-character host); one with more
  bookings than visits (a share over 100%); one with nothing. They feed the Booking Manager's count cells (in the
  panel's own shot) and its Sources dialog (`panel:bookingDiv:sources`, open on the first view). A dialog that does not
  open, or that does not draw the host, is a failure.
- `GET /api/pages/stats` (leads L3d-2): `fixtures/api/pages/stats.json` — the counts of the one page of
  `fixtures/api/pages.json` (the mock ignores `?days=`): ten source tags (one of 30 characters), ten utm_source values
  (one of 100 characters, longer than the column holds), 64-character utm values, a 253-character referring host and,
  under By host, the firm's names, another domain and a 255-character host (the column's width), each one unbroken
  run. They feed the Landing Pages count cell (in the panel's own shot) and its Sources dialog
  (`panel:landingPagesDiv:sources`, opened on the Pages view after the address steps). A dialog that does not open, or
  whose longest value is not the 255-character host, is a failure.
- `POST /__mock/ai-inbox { list, notice }` — From your AI: `list` is `items` (the default,
  `fixtures/api/ai-inbox.json`) or `empty`; `notice: true` makes `GET /api/ai-inbox/new` answer
  `fixtures/api/ai-inbox/new.json` (it answers nothing otherwise, so no other step of the walk meets the
  notice). `POST /api/ai-inbox/flag` answers `alerted: false` for snippet 9001 and takes `dismissed` from the
  fixture row's `may_discard`. The mock's default token carries `sub: 1`: the list and the notice ask the
  shell who is signed in. The survey puts both toggles back.
- `POST /__mock/persona { persona }` — who the mock answers as: `su` (the
  default, the fixture user) or `staff`, a staff-only user: `GET
  /api/ui-config` says neither gate, the settings API serves no system /
  comms rows and nothing editable, and a fixture with a `.staff` twin
  (`fixtures/api/<path>.staff.json` — `mailboxes`, `phone-lines/readable`)
  answers from the twin. The survey flips it around the steps that need it
  and puts it back.

**Settings surfaces (settings arc).** Settings' My access and Manage access
as the staff persona (`tab:tabSettings:my-access` / `:manage-access` — a
Manage grant, an attorney *via role* row, an inactive box, the card's grants
from `mailboxes/1/grants.json`; the card's Access without a person, the Everyone
entry or the Add row is a failure) and the mailbox password dialog opened from the
card (`:mailbox-password`; its twin in Admin → Channels is
`panel:mailboxesDiv:password-<i>` — no button is a failure); the sender line of each
mailbox on that page (`panel:mailboxesDiv:sender-lines`, from `mailboxes` and `email-credentials`
— one row per thing the line can say; one that does not show is a failure); a mailbox's Access on
that page, open to Everyone and with a long-named person (`panel:mailboxesDiv:access`,
from `mailboxes/1/grants.json` — the Everyone entry, its hint or that person not
showing is a failure); Retire and Bring back on that page (`panel:mailboxesDiv:retire`, from
`mailboxes/3/retire.json` — a long address, two aliases, a sender with things that send from it; `:retire-refused`,
a refusal over it; `:bring-back`, from `mailboxes/2/retire.json`, two aliases' ticks and "Receive mail
again"'s; `:bring-back-partial`, back while the provider's half failed — a button, a line, a tick
or the retired row's badge not showing is a failure, nothing sent); what arrives at the provider, for that same
retired mailbox (`:not-receiving`, its row once the read said so; `:receive-again` and `:stop-receiving`, the two questions, the second
with forwards and a catch-all; `:stop-button`, the row's longest button — a line or a button not showing is a failure, nothing sent); the mail provider's
section of that page with one domain shown (`panel:mailboxesDiv:provider`, from
`mail-provider.json` and `mail-provider/domains/example-firm.test.json` — a section, DNS line,
table or "not at the provider" row that is not showing is a failure) and the "Add to
YisraCase" question opened from its row there in its longest form (the fixture says `first_on_domain`
though it has mailboxes there, on purpose) (`:provider-add`, and `:provider-add-failed` with a
refusal's done / not done, and `:provider-added` with the controls of a success and a Pabbly sender's sentence, drawn by the page, nothing sent) and "Create a mailbox" from the section's
button (`:provider-create`, a long name on the longest domain; `:provider-create-password`, its password field
shown and an address a sender has already; `:provider-create-failed`, a refusal over the form; `:provider-create-partial`, created and not added, with
"Finish adding it"; a field or
line that is not showing is a failure, nothing sent); that page's Phone lines
tab (`panel:mailboxesDiv:phone-lines`, from `phone-lines/readable` — an overlong name, an
inactive line, a line open to Everyone; `:phone-access`, from `phone-lines/1/grants` and `users`;
`:phone-editor`, from `phone-lines/admin` and `credentials`; `:phone-no-transcribe`, from
`comms-archive/no-transcribe` — a long note, an unbroken one), and its Senders tab
(`panel:mailboxesDiv:senders`, from `email-credentials` — at least one sender in each of the three groups, an
overlong name and address, a mailbox that only has the address beside a linked one with another, a held
marketing sender;
`:sender-editor`, the SMTP form, its longest, from `email-credentials/1` and `admin/users`;
`:sender-test`, nothing sent; `:sender-aliases`, from `email-credentials/2/verify-aliases`), each a
failure when it did not draw;
the Firm tab's setting History
(`panel:caseConfigDiv:firm-setting-history`); every other Config sub-tab as
the holder (`panel:caseConfigDiv:<id>` — Contact Roles, Lists, System and the
vocabulary tabs; a tab that does not open is a failure); the vocabulary tabs
read-only as staff (`panel:caseConfigDiv:readonly:<id>` — a missing banner is
a failure); Portal Manager → Cards with a brand's card open (`cards-editor`:
the list's portal note and the Portal picker — a picker missing or not on the
card's brand is a failure) and → Settings; CTA Links → Link defaults; Tools (SU) →
the editor on a restricted tool, which also fails if its role row isn't showing.

Fixtures cover one case (`TESTCASE1`) with two contacts, appointments, log
rows, an alert, a custom-field value and a pipeline (`cases/TESTCASE1/pipeline`),
one contact (`9001`), the case and contact Communications feeds
(`cases/TESTCASE1/communications`, `contacts/9001/communications` — a
source email with an unbroken subject and overlong address, a Logged-only court
notice with an unbroken URL, a text, a call, a Logged-only email, Load older on),
tasks, documents, a one-field registry
(`field-defs`) and a CTA list covering every link state (`cta`, plus
`cta/2/executions` and — for clicker inputs, declarations and submitted
values — `cta/10/executions` for browsing a detail by hand), twelve mailboxes
(`mailboxes` — one with an overlong address and display name, one per state of a mailbox's sender), and the comms
hub (`mail/mailboxes`, `mail/messages`, `mail/views`, plus one conversation at
`mail/threads/t1%40example-firm.test` — the list's first row, one attachment
filed (its card, scrolled to the attachments, is `dialog:comms-thread-files`) and four
tasks made from it, overlong and unbroken titles among them (their lines are on
`dialog:comms-thread-files`, "Already has" in `tab:tabComms:email-task`, the list markers on every list;
the message that was read, with its "Read by" line, is `dialog:comms-read-by`;
four tags on it, one a 30-character unbroken name, with the firm's list of ten in
`comm-tags`: the Tags window is `dialog:comms-tags`, its New tag… step
`dialog:comms-tag-new`, the list narrowed to one tag `dialog:comms-tag-filter`)
— and `mail/attachments/preview` behind the File attachments dialog,
surveyed as `dialog:comms-file-attachments` with the list's select mode as
`dialog:comms-select`; the composers are `dialog:comms-compose` /
`dialog:comms-reply-all`), the comms Phone tab
(`phone-lines/readable`, `phone-lines/1/conversations`, `phone-lines/1/calls`,
one conversation at `phone-lines/1/conversations/5555550199` — overlong names,
an unbroken URL, a short code, a "Read by" line in its header, two tasks made from it, four tags on it, one a
30-character unbroken name (its Tags window `tab:tabComms:phone-tags`, that window's New tag… step
`tab:tabComms:phone-tag-new`, the list narrowed to one tag `tab:tabComms:phone-tag-filter`) — and one with a number no contact holds at
`…/conversations/5555550198` (Add to contact, an attachment-only text, a
call), and All numbers at `phone-lines/all/{conversations,calls}` +
`…/all/conversations/5555550199` (line tags, tags set on two lines, "via" bubbles, the From pickers)
— surveyed as `tab:tabComms:phone-*`, with the tabs row's admin-tools slot
showing (`comms-archive/admin` says archive admin) and its Do-not-transcribe
dialog opened from Comms (`tab:tabComms:phone-no-transcribe`); the 5555550199 thread also carries the
comms archive's fields — a summary, Listen / Transcript, a voicemail, MMS
thumbnails / chips / a purge tombstone, admin ⋯ buttons, a call with no
transcript and its status line, a six-digit `#` reference number — with
`comms-archive/media/<id>/{url,transcript}` behind the transcript viewer, the
archive file viewer, the Purge dialog and the Re-summarise dialog (a noted
Sonnet summary, a pending voicemail summary), `tab:tabComms:phone-archive-*`; and
the In call transcripts group from `comms-archive/search`,
`tab:tabComms:phone-search-transcripts`), the
System Alerts pane's Comms archive section (`comms-archive/health`,
`panel:systemAlertsDiv:comms-archive`), YisraVideo's editor and Views tab
(`videos`, `videos/1`, `videos/1/analytics`, `videos/views`;
`panel:videoManagerDiv:editor`, `panel:videoManagerDiv:views`), the Support Inbox
(`issue-reports`, `issue-reports/14` — a long unbroken note, a long reply
address, a reply-failed row; report 14 expanded, `panel:issueReportsDiv:detail`,
then its Respond dialog on the problem kind's five outcomes,
`panel:issueReportsDiv:respond`), the Casey Admin page (Casey v2 S12: `casey/review`
for its Chats section — a 110-character title; `casey/notes`, `casey/notes/versions`
for Notes — a 190-character edit note, `panel:caseyAdminDiv:notes`; `app-settings.json`'s
`casey_web_lookup_blocked_patterns` — a 90-character pattern, a paused rule and
the built-in Luhn card rule — and the dry run `casey/web-lookup-rules/check`
answering two rule errors, so the red banner, two red rule cards, the dashed
paused card, the built-in card with its checked box, the Try line's refusal and
the two-step confirm box all draw,
`panel:caseyAdminDiv:rules`, `panel:caseyAdminDiv:rules-try`), the Calendar tab's list
(`calendar-range` — one row per action-cell shape, surveyed as
`tab:tabCalendar:list`; Grid is `tab:tabCalendar:grid`, against an empty
`calendar-feed`), the
Connections → Email Senders and Phone Lines pointers to Channels
(`panel:connectionsDiv:email-pointer`, `:phone-pointer`), the
Scratch Browser list (`admin/scratch` — an unbroken overlong key, a stale and
an oversized row; plus `admin/scratch/fred/demo_state` for opening a value by
hand), the platform operator's Tenants page (`admin/platform/tenants` — four
tenants: a 63-character slug, long unbroken host names, two migrations not recorded,
a database that gives no answer, one being provisioned, a failed registry read,
a schema check with three-digit counts on one tenant and none on the others;
and `admin/platform/tenants/<that slug>` for its detail, whose schema check lists
twelve differences of 231, one of each kind, with unbroken 65-character table and
column names and a 90-character default; in no layout, opened by
its deep link — `panel:platformTenantsDiv:list`, `:detail`), the two AI
connection pages, in no layout and opened by their deep links: the consent pane
(`mcp-oauth/request/SurveyRequestId0000001` — a long return address and app
name, both warnings, and a choice of two AI users to act as;
`panel:mcpConnectDiv:request`, `:write`, and `:aiuser` with an AI user chosen)
and the connections page (`mcp-oauth/connections` — six connections, two of
which act as an AI user; `panel:mcpConnectionsDiv:list`, `:devask`,
`:confirm`), the Shared values list (`shared` — a 64-character name, an unbroken
180-character description, a long sentence;
`panel:sharedValuesDiv`), the Firm tab of YisraCase Config (`ui-config`, `ui-config/pickers`,
`ui-config/versions`, and for its Who sees what section `firm-data.json`'s
`ui` `visible_to` — one item with every role ticked — plus `entitlements`:
per-user hides, one item hidden from three people, one of them not in the user
list; `panel:caseConfigDiv:firm` — the step fails if the tab does not open — then its "Arrange pages
and defaults…" opens the layout editor in firm mode over the firm's layout below:
`panel:caseConfigDiv:firm-editor:home` / `:sidebar` / `:pages` / `:more-picker` (More Features' tiles on the Firm pages tab), which fail when it does not
open or its scrolling body goes wider than itself, and `panel:caseConfigDiv:firm-history-layout`, History
switched to "Pages and defaults" with a version's View open) and the firm's items (`firm-data.json`'s `ui`: a
compact tool, a 40-character label, a 40-character unbroken one, a link and a
38-character link with a long href, plus a long rename of Reports; surveyed in
`page:firm:more` and `tab:tabAll`) placed by the firm's default **layout**
(`ui.firm.layout`: More Features and Admin are firm PAGES, `firm:more` /
`firm:admin`, as production's since launcher-nits C3 — the fixture's are what
`scripts/launcherC3MoreAdminPages.js` made of its old More / Admin
arrangement: a full More Features page with Get Clio Code in row 5, the four
long-labelled firm items as a row of their own — the 40-character UNBROKEN
label first: a desktop `.big-button` has no `overflow-wrap`, so that word runs
~100px past its 200px tile, and in the right-hand column at 800 that passes
the viewport (a real finding, filed) — an Admin panel item (Users) on More
Features, My Tasks beside Casey's paw in its small buttons, Scratch taken off
the Admin page; `visible_to['firm:admin']` restricts the Admin page to it /
admin like the live firm, which wsurl.js's non-SU "staff" runs rely on; and,
like the live document, it still carries the hubs' old `more` / `moreIcons` /
`admin` lists, which the shell, the editor and the server ignore). `GET /api/ui-config` answers the SAME layers —
server.js builds it from `firm-data.json`'s `ui`, with only `can_edit_firm`
and `firm_versions` from `ui-config.json` — because in production both come from one read and the
layout editor refreshes the shell when they differ), and a user's own Home and
sidebar layout (`ui.user.layout`, ui-custom S4a: both surfaces re-ordered, a
More panel and the two long-labelled firm items pinned to Home and the
sidebar, user breaks, a 39-character section label, per-surface removals (one
of them firm-locked), and `custom` — the custom tab ui-custom S5e retired — on
both, a stale id the resolver drops — on screen on every surface, the phone drawer included,
and in the layout editor (ui-custom S4b; `tab:tabAll:layout-editor`,
`…:picker`, `…:label` — these also fail when the editor's scrolling body goes
sideways, `m.boxes`) and keyboard shortcuts (`ui.user.shortcuts`, ui-custom
S4c: the longest combo the editor can draw, the two long-labelled firm items,
one binding to an item that doesn't exist so it lists as unavailable — in the
Ctrl-K palette rows (`tab:tabAll:palette`) and the editor's Keyboard shortcuts tab,
`tab:tabAll:layout-editor:shortcuts`, `…:shortcuts-add` (the picker open) and
`…:shortcuts-capture` (a long refusal message under the keys box)) and the
user's own buttons (`ui.user.items`, ui-custom S5a: a long name, an unbroken
one, a link with a long address and a retired id; one pinned to Home, one to
the sidebar and bound to a shortcut — so they are on the Home, sidebar, All
and palette surfaces too — and in the editor's My buttons tab,
`tab:tabAll:layout-editor:buttons` (its titles from `ui-config/pickers.json`),
`…:buttons-form` (a tool with the longest title picked), the icon picker
opened from that form's Choose… (ui-custom S6a: `…:icon-picker`, the whole
catalog; `…:icon-picker-search`, Brands with a 60-character query that matches
nothing — both also fail when the picker's card or its grid goes sideways,
`m.boxes`),
`…:buttons-form-error` (a refused link's message) and `…:buttons-drawer`
(a list's — a drawer's — contents with its picker open)) and a drawer (ui-custom S5b; "List" in the UI since S6c-5: one
of those buttons is a drawer with a 39-character name holding the long user
and firm labels, a role-restricted firm item (listed: the fixture user is su) and
an unknown id (dropped), pinned to Home and
the sidebar — its menu opened from the Home tile, `tab:tabHome:drawer`, and from
the sidebar row, `tab:tabHome:drawer-sidebar`, a sheet at phone width; both also
fail when the menu's list goes sideways, `m.boxes`) and a button that opens as a
tab (ui-custom S5c-b: a saved view with a 39-character name, opened through
`ycLauncher.exec` — `tab:tabUserItem`, the button tab, which also fails when its
heading goes sideways, `m.boxes`), and two PAGES (ui-custom S6c-5): the firm's
`firm:ops` (a firm item of kind page, `visible_to` it / admin — the fixture
user is su; a tile for it on More Features' last row; its tiles in
`ui.firm.layout.pages`: three panels incl. Users and YisraCase Config, a
break, three firm items among them the 40-character unbroken label; icons My
Tasks + Casey) and the user's `user:my-desk` (in `ui.user.items`, on Home and
the sidebar; its tiles in `ui.user.layout.pages`: Manuals (open to every
role: what a staff run drills), two panels from different hub pages (More Features, Admin), the tab button, the list, the link, the long tool, the firm page, a su
tool for the gate; icons Casey, All, My Tasks) — surveyed by ITEM id as
`page:<id>` (the page's grid; its tab id is per session, so the tabs pass skips
page tabs) and `page:<id>:drilled` (its first panel open on the page itself);
`wsurl.js` (p1–p6) proves the URL never names a user's page but names a firm page (`?open=firm:ops~<panel>`, reload restores it), the in-place panel, the
same Automations iframe from More and the page, and the staff view) —
enough to fill the tables
that tend to overflow and to put every conditional Overview / Case Details box
on screen. The mock ignores
query strings, so `field-defs` answers for contacts too (a case def on the
contact form): fine for layout, not a behaviour fixture. **They are synthetic and must stay that way** (the repo
is treated as public): no real staff, client names, phones or emails. To
survey a surface with real-shaped data, add a fixture at the endpoint's path.

## Limits

- Layout only. No API behaviour is exercised; saves go nowhere.
- Right edge only. Nothing checks the left edge, or vertical clipping (a
  fixed bar or sheet cut off at the bottom).
- Content clipped INSIDE a box (`overflow:hidden`/`auto` on an ancestor) is
  skipped by design — the box is the fix, or it scrolls. That also skips a
  fixed element under such an ancestor, even though a fixed element escapes
  the clip.
- The parked rule trusts positioning: a positioned or transformed element
  pushed WHOLLY past the edge by a layout bug reads as parked. An in-flow
  element pushed wholly off (a flex item past a fixed header's end) does count.
- Page errors are uncaught exceptions, unhandled rejections and window
  `error` events. `console.error` calls and failed requests are not counted,
  and errors fail the run only with `--fail-on-errors`.
- The current user is a superuser, so Admin panels open. Role-gated
  rendering is not covered.
- Only the staff shell is opened. The client-facing pages — the client
  portal (`public/portal/`), the unsubscribe page (`/u/`), booking and manage
  pages — are not surveyed.
- The builder editors under YisraCase Config and Portal Manager are opened
  and surveyed for overflow, but they are desktop editors by decision; their
  screenshots on a phone are expected to be cramped.
- Automations is surveyed as its manager page on the default sub-page
  (Workflows) only. No workflow, sequence, trigger, scheduled-job, hook or
  ingest editor is opened, so a change inside one of those is not covered:
  probe it by hand at the six widths.
- Text that runs past its own box without widening the document (one
  unbreakable word, such as a long address, in a paragraph) is caught only on
  the manual surfaces, where `#content` is measured. On every other pane it
  shows in the screenshot and nowhere in the result.
