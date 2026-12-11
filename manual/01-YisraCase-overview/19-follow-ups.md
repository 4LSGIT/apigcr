# Follow-ups

**Follow-ups** (sidebar Actions and Home) lists the people waiting on the firm:
everyone who emailed, texted or called and has not had an answer from a person
yet. One row per person, across every channel. The list builds itself: every
ten minutes YisraCase reads the swept mailboxes and the firm's phone lines,
opens a follow-up when someone writes or calls, and closes it when someone at
the firm answers them (an email or text a person sent, or a call that
connected and lasted). An AI triage step reads each new message, says what the
person wants, suggests what to do, picks an owner, and drops what needs no
answer (spam, vendor pitches, newsletters, personal notes).

Who sees it: staff, attorneys and admins (the `followups.view` capability); the
buttons need `followups.manage`, which the same roles hold.

## What a row shows

- **Who** — the contact's name (opens the contact), or the number or address
  when nobody on file matches; the channels they used; how many messages.
- **What** — the category (Client, Lead, Counsel, Court / trustee, …), **High**
  or **Low** priority, what they want and the suggested next step, and when they
  last wrote. A personal item shows no text.
- **Matter** — the case it belongs to (opens the case), its stage, and the
  matter's next scheduled event.
- **State** — Open, or Snoozed until a date; **Flagged** while someone's flag
  is waiting for the reviewer (below); the owner; how many days it has been open
  (firm calendar days).
- **Details** opens the messages behind the row (clipped, text only; a
  restricted recording shows no text) and its history: who did what, when.

## The coloured edge

A row's left edge shows its priority, and the key under the filters says so:

- **Red** — high priority, also marked **High**. High means the AI marked it
  urgent, or the person's matter has a hearing or other scheduled event within
  the next three days (checked each time the list loads).
- **Blue** — normal.
- **No edge** — low priority (marked **Low**), or not sorted by the AI yet
  (marked *Not triaged yet*).

## Groups

The list is grouped: **Waiting** first. **Unknown callers, no message** —
calls from numbers nobody on file has, where nothing they left says who they
are or what they want (no voicemail or text to read, or only a hello, a
hang-up or hold music) — sit folded at the bottom with a count, so they do
not bury the people who said something. They are still open: click the group
to open it. A call is folded only when what was said comes down to a
greeting — a hello, an okay, a phone system's own recording, hold music —
with no number, no name and not one other word, and every recording of the
call was read to the end. So a caller who said anything at all — a first
name, "divorce?" — stays in Waiting. A follow-up whose only recording could
not be read (too short to transcribe, failed, deleted) stays in Waiting too,
and so does a caller who called more than five times (the AI reads the
latest five) or left a voicemail near the call.
A follow-up with nothing else to read and a recording not read yet —
including a voicemail from the same number left near the call — stays in
Waiting until it is read (for a call with no voicemail, the phone system can
take up to a week to say so); a fresh voicemail or recording waiting to be
read also keeps the AI from closing the follow-up. Once someone acts on an
item (reassigns it, flags it, or presses a button in the digest), it comes
back to Waiting at once, and so does a caller who calls again.

The AI never closes an unknown caller who left nothing as "no reply
needed": it folds the follow-up instead, so it closes only after the days
below and the digest says so. (If the AI files such a caller under another
category — a lead, say — the follow-up stays in Waiting until someone
closes it.) A caller who said something can still be
closed that way, but only when the AI was shown everything: a follow-up
with a call and more than five messages, or with a voicemail the AI is not
shown — such as a voicemail left from the same number near the call —
stays in Waiting for a person whatever the AI says.

Once someone at the firm has acted on a follow-up — any follow-up, not only
an unknown caller's — the AI never closes or folds it again until the person
writes or calls again; until then only a person closes it.

An unknown caller who stays folded and does not call again is closed after
seven days in the group (Config → Firm → Follow-ups, *Close silent unknown
callers after (days)*; 0 = never). It goes to the **Dropped** view, marked
"no message, closed", where **Restore** brings it back — and a restored
number is never closed this way again. The digest says how many were closed
since the last one. Nothing is closed this way once someone at the firm has
acted on it, while a recording of it is still waiting to be read, once a
voicemail from the number turns up near its calls — waiting to be read or
already read — or if the number calls again (the new call opens a new
follow-up).

## Filters

- **Owner** — mine and unowned (the default), mine, unowned, everyone.
- **Category** — any one category, or *Not triaged yet*.
- **View** — Waiting (open and snoozed, with the counts), Open, Snoozed,
  Closed, Dropped, All. Closed and Dropped show what closed within the
  **Closed within** window (7 / 14 / 30 / 90 days).

## The buttons

Every button is shown on the row, on any screen. An open or snoozed row has
Done, Snooze…, Not needed, Reassign… and Make task…; a dropped row has Restore;
every row has Flag….

| Button | What it does |
|---|---|
| **Done** | You handled it. The follow-up closes. |
| **Snooze…** | Hide it until a day you pick (after today, within a year). On that day it is back on the list as Open. A new message brings it back sooner. |
| **Not needed** | No answer is needed. It closes. |
| **Reassign…** | Give it to another staff member, or to nobody. It stays theirs: triage does not move it back. |
| **Make task…** | Creates a task (title, who it is for — the owner by default, else you — and an optional due date) linked to the matter, else the contact, and closes the follow-up. The task's description carries what they want and the item number. |
| **Restore** | On a dropped row: it was dropped by mistake. It opens again, and triage never drops this person again. If the person already has another open follow-up, the dropped one stays closed and the restore is remembered on the open one. |
| **Flag…** | Something is wrong with this one — a mistake, a wrong category, a suggestion. Write a note and pick who should look at it (the reviewer by default). They get a task with your note and a link to the follow-up. The follow-up itself does not change, so you can flag a closed or dropped one too. It shows **Flagged** until the reviewer completes, cancels or deletes the task. |

**Report a problem…** (next to Refresh) is the same dialog with no row: for a
follow-up that is missing from the list, or a suggestion about the page. The
reviewer gets a task with your note.

The reviewer is set in Config → Firm → Follow-ups (**Reviewer of flags**); when
it is blank, the owner of everything else; when that is blank too, you pick.
A flag on a dropped follow-up keeps it closed even if the firm re-runs the AI
sorting: the reviewer decides, and **Restore** is still there.

Every button records who pressed it (under View-as, the person you are viewing
as). If the person wrote in again after your list loaded, the button refuses
and the list reloads with the new message, so you never close something you
have not seen. Pressing a button twice, or after someone else already did,
changes nothing and says so. If the list is being updated at that very moment,
the button says so and asks you to try again; nothing was changed.

A follow-up you close stays closed. The next message from that person opens a
new one.

## Buttons in the digest email

Each item in the daily digest email
([the follow-ups digest](../05-Subsystems/15-firm-and-system-settings.md#the-follow-ups-digest))
has three buttons: **Done**, **Snooze 2 days** and **Not needed**. A button
opens a page that shows the follow-up as the email line shows it — who, how
they reached the office, how long it has waited, what they want, the case —
and asks you to confirm ("Mark this follow-up done?"); nothing happens until
you press the button on that page. Then the page says what
happened: *Marked done.*, *Closed: no reply needed.*, or *Snoozed until* a day
two calendar days from now (the follow-up is back on the list that morning).
They do what the same buttons on the page do, recorded in the history as you,
"(email button)".

- **One button per follow-up.** After you press one, that follow-up's other
  buttons say *This link has already been used.*
- **They last four days**, then say the link has expired. Use the page.
- **If anything changed** since the email was made, the page says *Nothing
  changed:* and why — it was already closed, the person wrote again (open
  the page to read the new message first), someone else was changing it at
  that moment, or it no longer exists. Nothing was changed.
- **A forwarded email carries working buttons.** Whoever has it can press
  them, for four days, and it is recorded as you. The pages they reach show
  that follow-up's line from the email — nothing the email does not already
  show them. Once a button has been used, its page shows only the date of the
  digest. Forward the digest only to someone you would let press them.
- **More than about ten in a minute**: the office shares one internet
  address, and the button pages accept about ten presses a minute from it;
  past that they say *Too many requests*. Wait a minute, or use the page.

## Live

Another open Follow-ups tab repaints when anyone presses a button (a flag
included). New
messages arrive every ten minutes; a list left open longer than two minutes
reloads when you come back to it.

A link of the form `?open=tabFollowups~item-<id>` opens that follow-up's
details.
