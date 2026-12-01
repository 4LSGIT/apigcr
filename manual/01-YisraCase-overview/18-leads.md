# Leads

**Leads** (sidebar and Home) lists everyone who reached the firm in a rolling
window — the last 7, 30 or 90 days — one row per person, whether or not they
became a case. It is the live version of the weekly lead-summary email, plus
the people that email never sees.

## Who is on the list

Two sources, merged:

| Source | What it brings |
|---|---|
| **Lead workflows** | Every submission that ran through one of the firm's lead workflows (the website form): the leads it created, the submissions its spam screen dropped, and runs that stopped before a case existed |
| **The intake pipeline** | Every case that entered the intake pipeline for the first time inside the window — a booking, a phone call, a case opened by hand |

A website lead and its case are one row. Several submissions for the same case
fold into it (the first message is the one shown). A dropped submission that
somebody already re-entered is not listed twice — the lead it became is.

## What a row shows

- **When** they first reached the firm (firm time).
- **Who** — name, email, phone. The name opens the contact.
- **Channel** — *Web form*, *Booking* (they booked through a booking page) or
  *Other*, with the site and form where known, and the message they wrote. A
  long message or screening reason opens with **more**.
- **Status**, the pipeline stage and how many days the case has sat there, and
  the case number (opens the case).
- **Appointments** — the next one scheduled and the last one past. A past
  appointment still marked *Scheduled* reads *no outcome recorded*.

| Status | Meaning |
|---|---|
| **Needs a look** | A submission stopped before a case was created (usually: the contact could not be matched automatically). The row says why |
| **Dropped as spam** | The spam screen dropped it. No contact, no case. Read the message and the screen's reasons |
| **New** | A lead with nothing booked |
| **Booked** | An appointment is scheduled ahead |
| **Off-ramp** | On a side-branch stage (no-show, not interested, …) |
| **Converted** | The case left intake for a matter pipeline |
| **Closed** | The case is closed, or on a terminal stage |

A lead the screen let through with doubts carries a **Screen: suspicious**
tag and the reasons; one that came back from a spam drop reads **Re-entered
after a spam drop**.

## Filters

The status chips (each with its count), **Channel** and the search box (name,
email, phone, message, case number, stage) narrow the list instantly. Only
**Window** reloads it.

## Actions

| Button | On | What it does |
|---|---|---|
| **Not spam** | A dropped row | Runs the submission through intake as a real lead: contact, lead case and follow-up, as for any website lead. It is the same single-use button the spam alert email carries — using it here retires the emailed one, and the reverse. When that link has expired, the page starts the workflow again itself |
| **Move…** | Any row with a case | Moves the case to another stage of the pipeline it is on, with an optional note — the same move as dragging its card on the [Pipeline Board](13-pipelines.md) |

A row reading *Re-entry link disabled* (or *cancelled*) was switched off on
purpose in Admin → Action links; re-enable it there.

## Setting it up

- **Lead workflows** — YisraCase Config → Firm → Notifications & routing: the
  ids of the workflows whose runs are leads, comma-separated. Left blank, the
  page shows pipeline entrants only and says so.
- The **intake pipeline** is the active template with the intake role
  ([Pipelines](13-pipelines.md)).

A workflow qualifies as a lead workflow by setting the variables the page and
the lead-summary email read: `lead_name` / `lead_email` / `lead_phone`,
`lead_case_id` once it has a case, the screen's verdict in `spam_final` (or
`ai_spam`), and `spam_override` on a re-entry run.

## For developers

`GET /api/leads?days=N`, `POST /api/leads/reenter` — `routes/api.leads.js`,
`services/leadsService.js` (the two sources, the merge and the statuses are
documented at the top), `public/leads.html`. Classification is
`lib/internal_functions/leadSummary.js`'s own, so the page and the email
cannot disagree. Tests: `tests/leadsService.test.js`,
`tests/leadsService.mysql.test.js`, `tests/leadsUi.test.js`.
