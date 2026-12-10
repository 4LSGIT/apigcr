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
  when it is urgent (a matter event within three days raises it), what they
  want and the suggested next step, and when they last wrote. A personal item
  shows no text.
- **Matter** — the case it belongs to (opens the case), its stage, and the
  matter's next scheduled event.
- **State** — Open, or Snoozed until a date; the owner; how many days it has
  been open (firm calendar days).
- **Details** opens the messages behind the row (clipped, text only; a
  restricted recording shows no text) and its history: who did what, when.

## Groups

The list is grouped: **Waiting** first. **Unknown callers, no message** —
calls from numbers nobody on file has, with no voicemail or text to read —
sit folded at the bottom with a count, so they do not bury the people who
said something. They are still open: click the group to open it.

## Filters

- **Owner** — mine and unowned (the default), mine, unowned, everyone.
- **Category** — any one category, or *Not triaged yet*.
- **View** — Waiting (open and snoozed, with the counts), Open, Snoozed,
  Closed, Dropped, All. Closed and Dropped show what closed within the
  **Closed within** window (7 / 14 / 30 / 90 days).

## The buttons

On a wide screen a row shows **Done** and **Snooze…**; **More** opens **Not
needed**, **Reassign…** and **Make task…** for that row. On a narrow screen
every button is shown.

| Button | What it does |
|---|---|
| **Done** | You handled it. The follow-up closes. |
| **Snooze…** | Hide it until a day you pick (after today, within a year). On that day it is back on the list as Open. A new message brings it back sooner. |
| **Not needed** | No answer is needed. It closes. |
| **Reassign…** | Give it to another staff member, or to nobody. It stays theirs: triage does not move it back. |
| **Make task…** | Creates a task (title, who it is for — the owner by default, else you — and an optional due date) linked to the matter, else the contact, and closes the follow-up. The task's description carries what they want and the item number. |
| **Restore** | On a dropped row: it was dropped by mistake. It opens again, and triage never drops this person again. If the person already has another open follow-up, the dropped one stays closed and the restore is remembered on the open one. |

Every button records who pressed it (under View-as, the person you are viewing
as). If the person wrote in again after your list loaded, the button refuses
and the list reloads with the new message, so you never close something you
have not seen. Pressing a button twice, or after someone else already did,
changes nothing and says so. If the list is being updated at that very moment,
the button says so and asks you to try again; nothing was changed.

A follow-up you close stays closed. The next message from that person opens a
new one.

## Live

Another open Follow-ups tab repaints when anyone presses a button. New
messages arrive every ten minutes; a list left open longer than two minutes
reloads when you come back to it.

A link of the form `?open=tabFollowups~item-<id>` opens that follow-up's
details.
