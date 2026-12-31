# YisraCase — Introduction

YisraCase is a legal case management system built for a small law firm. It tracks every person the firm works with, the legal matters those people are involved in, every appointment that has been scheduled, and the billing that flows from that work. On top of that foundation sits a full automation engine that sends SMS messages, emails, creates calendar events, assigns tasks, and runs multi-step workflows — all without leaving the system.

This documentation is the authoritative reference for everyone who uses or administers YisraCase. It is organized into parts. This part covers the core concepts: what the system is, how its main building blocks fit together, and the basic mechanics of each.

---

## The Core Building Blocks

Everything in YisraCase revolves around a small set of interconnected record types. Understanding how they connect is the most important thing to grasp first.

**Contacts** are people. A contact record holds a person's name, phone, email, address, date of birth, and other identifying information. Every other record in the system ultimately traces back to one or more contacts.

**Matters** (called *cases* internally) are the legal engagements the firm takes on. A case always has at least one contact attached to it as the primary client. It can have additional contacts as well — spouse, co-debtor, or others. Cases track the type of matter, its stage in the legal process, court filing information, and a full history of activity.

> **Leads** are prospective matters that have not yet been formally opened. They are ordinary case records — there is no separate "Lead" stage — but they have their own dedicated tab in the interface, separate from the main Cases tab.

**Appointments** are scheduled meetings — consultations, strategy sessions, 341 meetings, and so on. An appointment always belongs to a contact. It usually also belongs to a case, but it does not have to (for example, an initial consultation before a case has been opened). The appointment record tracks the date, time, type, platform, attending staff member, and outcome status.

**Bills** will track what clients owe and what they have paid. The billing tab exists in the interface but the full feature is not yet implemented. See the Bills section for the current stub and planned scope.

---

## How the Records Connect

```
Contact ──────────────── Case (or Lead)
   │         (one contact can be on many cases;
   │          one case can have many contacts)
   │
   └── Appointment ─────── Case (optional)
          (an appt always has a contact;
           it may also be tied to a specific case)

Contact / Case / Appt / Bill
   └── Tasks  (linked to any of the above)
   └── Log    (activity history, linked to any of the above)
```

The relationship between contacts and cases is managed through a linking table. A person can be the primary client on one case, a secondary client on another, and a bystander on a third — the system models complex family and co-debtor situations accurately.

Appointments sit at the intersection of contacts and cases. When you pull up a contact, you see all their appointments. When you pull up a case, you see all the appointments tied to that case. The appointment is always anchored to the contact — the case link is supplementary context.

Tasks and log entries can be linked to a contact, a case, an appointment, or a bill. They appear on the relevant record's detail view regardless of which direction you navigate to them.

---

## Navigation Basics

YisraCase is organized into tabs down the left sidebar, in this order.
**Home** stays at the top of the sidebar while you scroll the rest of it.

| Tab | What it is |
|---|---|
| **Home** | Landing screen with the global search box |
| **Cases** | Active and historical matters — searchable and filterable by type, stage, and status. Leads live here too; they are cases at an early stage, not a separate tab |
| **Contacts** | Search, browse, and open contact records |
| **Appointments** | All scheduled meetings; filterable by date range, type, and status |
| **Calendar** | Appointments *and* events in one list over a date window — see [Calendar tab](../05-Subsystems/12-calendar-tab.md) |
| **Events** | Dated obligations and milestones, distinct from appointments — see [Events](08-events.md) |
| **Tasks** | Your personal task queue |
| **Comms** | The firm's email and phone lines in one place — every mailbox and line shared with you, with the unread count on the tab. Nothing shared yet? Comms says so and who to ask — see [Mailboxes and Comms](../08-Admin-Tools/08-mailboxes.md) |
| **Log** | The activity log across records — see [Activity log](06-activity-log.md) |
| **Bills** | Billing records *(placeholder; full feature in progress)* |
| **Pipeline Board** | Where every case sits by stage and lane — see [Pipelines](13-pipelines.md) |
| **Leads** | Everyone who reached the firm lately — website submissions (the ones screened out as spam included), bookings, and cases opened by hand — see [Leads](18-leads.md) |
| **Admin** | Firm administration. Hidden unless your account has the authorization for it |
| **More Features** | Everything else, including **Settings** (your own account, password, signature, and who can reach which mailbox and phone line — also one click on "Hi, *your name*!" at the top) — see below |
| **All** | Every feature you have, in one searchable list — see *Finding any feature* below |

Most list columns sort with a click on their header (↑ ascending, ↓ descending); on Appointments, Events and the Calendar list the date header also has **upcoming first** (⇅) — today, then the future, then the past — and that is where those lists start. The list tabs — Cases, Contacts, Appointments, Events, Tasks and Log — share one footer: page numbers, rows per page, **Print** (the page on screen) and **Export**, which downloads the whole filtered list, or a range of its rows, as a CSV. The Calendar list has Print and Export in its footer too. Need columns a list doesn't show (every phone and email on a contact, say)? A [report](../05-Subsystems/04-reports.md) exports any query.

Opening any record takes you to a detail page that shows everything connected to it: related contacts or cases, appointments, tasks, and the full activity log.

### The More menu

Most of this manual's smaller systems don't have a sidebar tab of their own —
they live behind **More Features**, and the section READMEs refer to that as
"the **More** menu." What you'll find there:

- **Settings** — your own: account, booking calendars, password, email
  signature, **My access** (which mailboxes and phone lines you can read, send
  from or manage; *through Everyone* = it is open to all staff) and, if you manage one, **Manage access** (who else may use it,
  and for some mailboxes the password; Settings had its own sidebar tab until
  Comms took that place). Firm-wide settings live in
  **YisraCase Config** — see
  [Firm and system settings](../05-Subsystems/15-firm-and-system-settings.md).
- **Staff tools** — Reports, Views, Documents, Video Manager, Redirects Manager,
  Asset Manager, Form Builder, Form Inbox, Campaigns, YisraCase Config, Court
  Preview, Feature Requests, Support Inbox, Signatures, Automations, Manuals
  (this manual). Covered in [05-Subsystems](../05-Subsystems/),
  [02-YisraForms](../02-YisraForms/), [03-YisraFlow](../03-YisraFlow/) and
  [07-ESign](../07-ESign/).
- **Client-facing managers** — Portal Manager, Booking Manager, Availability
  Manager, Landing Pages. Covered in [06-Client-Facing](../06-Client-Facing/).
- **Super-user tools**, marked **(SU)** and invisible to everyone else — DB
  Console, Session Keys, API Tester, API Keys, System Alerts, Connections,
  Users. Covered in [08-Admin-Tools](../08-Admin-Tools/) and
  [04-Integrations](../04-Integrations/).

There is also a **Help & Support** button near the bottom of the sidebar — one
textarea that files a report with the technical state attached automatically.

### Finding any feature

**All** — the last item in the sidebar, and the small grid icon under the
Home tiles — lists every feature your account has, grouped the way your firm sets out the
sidebar and its pages (More Features, Admin…), with a search box on top. Type part of a name (or its initials:
"fb" finds Form Builder) and press **Enter** to open the top match.

The same search opens from anywhere with **Ctrl+K** (**⌘K** on a Mac), even
while you are typing in a field: arrow keys to choose, **Enter** to open,
**Esc** to close and carry on where you were. It does not open over a dialog,
and in an email editor Ctrl+K keeps its usual job there: inserting a link.

A feature your firm has switched off for you is not in the sidebar, on Home,
in the More menu, under All, or in the search.

All and the search also list **More actions**: **My Tasks** and **Log out**,
which do what the buttons at the top of the screen do, **Code**, for
running a line of JavaScript someone at the firm gave you (see
[Code](15-your-launcher.md#code-running-javascript)), and **From your AI**,
the list of what your connected AI apps filed for you (see
[From your AI](15-your-launcher.md#from-your-ai-what-your-ai-apps-filed-for-you)).
You can put them on your Home or sidebar as shortcuts (see below).

**Customize my launcher**, under the search box on All, arranges your own Home
tiles and sidebar: move items, hide the ones you don't use, and add shortcuts to
anything else. Its **Keyboard shortcuts** tab gives any feature a key
combination of your own, such as **⌃⌘T** (**Ctrl+Alt+T** on Windows) for
Tasks; the Ctrl+K search shows each feature's combination beside its name. Its
**My buttons** tab makes buttons of your own: a saved view, a tool, a link to
another website, a list that opens a small menu of several, or a page of tiles
like More Features, listed under **Mine** in All and the search. See
[Your own launcher](15-your-launcher.md).

### When your session ends

After a while YisraCase asks for your password again. On a page you were
already working in, your name is filled in and cannot be changed: type your
password and carry on where you were, with your open tabs as you left them.
If you are someone else, press **Not *name*? Sign out**. That signs the last
person out and loads the page afresh without their open files, so you sign in
on a clean page. If the browser asks whether to leave the page, choose
**Leave**.

### On a phone

YisraCase works at phone width; a few things look different:

- The sidebar folds away behind the **☰** button at the top left.
- The Cases, Contacts, Appointments, Events, Calendar, Tasks and Log tabs
  (and the Log inside a case or contact) show a **Filters** button instead of
  the full filter bar. The number on it is how many filters are in use; tap
  it to open the bar.
- Wide tables scroll sideways inside their own box — swipe the table, not the
  page.
- Forms and dialogs put each label above its field.
- The calendar grid (Calendar → **Grid**, or Appointments → **Calendar**)
  opens on the week agenda the first time; the Month / Week / Day / List
  buttons still switch, and the view you last used is remembered.
- The builders and editors under **More Features** (workflows, sequences,
  forms and the like) are laid out for a desktop screen. They open on a phone,
  but expect a lot of scrolling.

---

## A Note on Terminology

The system uses some shorthand internally that differs from what appears on screen:

| Screen label | Internal name | Notes |
|---|---|---|
| Matter / Lead | `case` / `cases` table | All legal engagements, at every stage |
| Contact | `contact` / `contacts` table | All people the firm works with |
| Appointment | `appt` / `appts` table | All scheduled meetings |
| Staff / Attorney | `user` / `users` table | Firm employees with system logins |

Throughout this documentation, "matter" and "case" are used interchangeably. A Lead is simply a case that has not been worked yet.
