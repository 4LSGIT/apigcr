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
- **Channel** — how they reached the firm (see *Channel* below), with the site
  and form where known, and the message they wrote. A long message or
  screening reason opens with **more**.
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

## Channel

The channel is read from the case's **channel field** when the firm has one —
a custom field on the case (a select such as *Intake channel*: Web form,
Booking, Phone, Walk-in, Referral…), named in *Lead channel field* under
YisraCase Config → Firm → Notifications & routing. Lead workflows fill it
when they create the case; for a phone call or a walk-in, set it on the
case's Overview tab. A value on the case always wins.

A case with no value (and every row when no field is configured) shows a
derived channel: **Web form** if a lead workflow brought them, **Booking** if
an appointment on the case came through a booking page (or that page's own
name when the field has an option for it — *Calendly*), otherwise
**Staff-entered** — somebody opened the case in YisraCase (New Client, New
Case, the appointment form). *Staff-entered* says how the record was made,
not how the person reached the firm: it is the prompt to set the channel.

**Setting it as you enter the lead.** When a channel field is configured,
the **New Client** and **New Case** dialogs show it as a select under the
case type. Pick Phone call, Walk-in, Referral… and the case is created with
it. Left at *Not set*, nothing is recorded. The dialog only fills: if it
lands on a case that already has a channel, that channel stays.

Because the field is an ordinary custom field it can also be a column and a
filter on the Cases tab, and it is available to reports — the Leads page only
looks back 90 days.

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

## Automated acknowledgement

A website submission that passes the spam screen gets one automated message
right after its contact is created or matched: an email, and a text when the
text is switched on. Both say they are automated, promise a response time
and give the firm's phone number. No message goes to:

- a submission the screen dropped, or one it marked suspicious;
- a submission re-entered with **Not spam** (the person was not answered the
  first time; staff call instead);
- a site not in *Website acknowledgement: sites* (yisracase.com is not);
- the text, when the form says the person prefers email, or the phone number
  is not 10 digits.

The wording, the switches, the sites and the senders are in YisraCase Config →
Firm → Automated acknowledgements ([Firm and System
settings](../05-Subsystems/15-firm-and-system-settings.md)). The greeting uses
the first word of the name the person typed when it is a plain name (letters,
apostrophes or hyphens, up to 30 characters); with no name, or anything else
there — a web address, digits — it reads "Hello,". If a text uses a value
that is empty (the promised response time, the firm's name or phone), that
message is not sent. Each submission is acknowledged, so someone who sends
the form twice gets two acknowledgements.
The messages appear on the lead's Log tab like any other email or text sent
to them. A send that fails is noted in the run's history and intake goes on.

## Setting it up

- **Lead workflows** — YisraCase Config → Firm → Notifications & routing: the
  ids of the workflows whose runs are leads, comma-separated. Left blank, the
  page shows pipeline entrants only and says so.
- **Lead channel field** — same section: the key of the case custom field
  that holds the channel (for example `cf_intake_channel`). Optional.
- The **intake pipeline** is the active template with the intake role
  ([Pipelines](13-pipelines.md)).

A workflow fills the channel with `intake_case`'s `stamp` parameter
(`{"cf_intake_channel": "web_form"}`) or an `update_case` step naming the
field in `only_if_empty` — both fill, neither overwrites.

A workflow qualifies as a lead workflow by setting the variables the page and
the lead-summary email read: `lead_name` / `lead_email` / `lead_phone`,
`lead_case_id` once it has a case, the screen's verdict in `spam_final` (or
`ai_spam`), and `spam_override` on a re-entry run.

## For developers

`GET /api/leads?days=N`, `POST /api/leads/reenter`,
`GET /api/leads/channel-field`, `POST /api/leads/channel` (fill-only; the
entry dialogs' select, `ycLeadChannel` in `public/scripts.js`) — `routes/api.leads.js`,
`services/leadsService.js` (the two sources, the merge and the statuses are
documented at the top), `public/leads.html`. Classification is
`lib/internal_functions/leadSummary.js`'s own, so the page and the email
cannot disagree. Tests: `tests/leadsService.test.js`,
`tests/leadsService.mysql.test.js`, `tests/leadsUi.test.js`,
`tests/leadChannelDialogs.test.js`.
