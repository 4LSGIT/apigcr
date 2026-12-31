# 14 — AI connections and developer tools (AI connections)

The **AI connections** page lists the AI apps (Claude, for example) that can use YisraCase **as you**, and lets you end any of them. For a superuser it also holds the connector's switch, its two approved lists, the **developer tools** described below, and the connections they approved for an **AI user**.

The page is listed under "More actions" in All and in Ctrl-K ("AI connections"). While the connector is open to superusers only, only superusers see it.

---

## Your connections

Each connection shows:

- where the app sends you back to after you approve it — the address the firm has approved;
- the app's site and the name it gives itself (the name is the app's own claim, marked *unverified*);
- what it may do, when it was connected, when it was last used, and which YisraCase address it was made on.

**End this connection** stops it at once. It takes two clicks, and it cannot be undone: the app has to be connected again from its own side. A connection nobody uses for 30 days stops working by itself, and changing your password ends all of yours.

A superuser can tick **Show everyone's connections** and end anyone's (with the password step-up).

---

## Who else may open code your AI connections file

A superuser sees this card. It lists the active staff, each with a tick-box. The people you tick can open a link to code that one of your AI connections filed (see [Your own launcher](../01-YisraCase-overview/15-your-launcher.md)), read it, and run it as themselves, with their own access. The same list covers code filed by a connection you approved for an AI user (below). They cannot discard it. Casey's read does not stop them: when Casey flags code, or could not read it, they are shown the same warning and tick-box you are, and can tick it and run. So tick only people you would trust to run anything your connections file. It covers all the code your connections file, now and later.

Tick or untick, then **Save**. It asks for your password (again after 15 minutes) and is recorded. At most 20 people; someone who is no longer active staff stops being able to open your code at once, whatever the list says (their tick is kept: if they are made active again they can open your code again, so untick them). A run somebody already started carries on for up to 30 minutes after you untick them. A named person can run code you have never opened yourself, including code Casey flagged, once they tick the box; IT is told when flagged code is run, and by whom. The card is about your own list only: nobody, a superuser included, can set another person's.

---

## What a connection can do

A connection looks things up: cases, contacts, appointments, tasks, the manual. It sees what you can see. It can also do five things, each under your name:

- **Make a task** for you or any active staff member. The task is from you, and whoever gets it is emailed, and texted if they allow texts, as for any task. Its robot chip reads **AI connection**, and each line of its history ends **via AI connection**. The AI app can later change, hand over, complete, reopen or delete the tasks made through your connections — nobody else's, and not the tasks you made yourself in YisraCase. Handing a task to someone emails (and texts) them too. Up to 20 new or handed-over tasks an hour, and 60 other task changes an hour.
- **Alert IT** by email, about a problem or with a suggestion for YisraCase. The email says it is from you, through an AI connection. Up to 5 an hour.
- **Send a plain-text email**, if the firm has set this up. It goes from one address the firm keeps for this, never from your own. It can go only to active staff, to addresses on the firm's own domains, to YisraCase mailboxes, and to addresses a superuser has listed. Anyone else is refused and nothing is sent. Every email begins and ends with a line saying you sent it through an AI connection. Up to 5 recipients an email, and 20 emails or 50 recipients an hour.
- **File a piece of code for you to run**, if the firm has switched this on. When you ask the AI app to change something it cannot change itself, it writes a short piece of code, files it under your name and gives you a link. Filing runs nothing. The link opens the code in YisraCase, for you and for anyone you named on this page (the card above), to read; above it is what Casey says the code does. It runs only if you press **Run** — as you, with your access, in a sealed box that can do nothing but send requests to YisraCase. You are shown the request first, and must press **Send it**, when it sends to an address or number the code itself names, and before a bulk send, the database console, or a change to where a stored login, mailbox or phone line points. No other change asks. If Casey flagged the code or could not read it, you must tick a box before **Run**, and IT is alerted. For now filed code is run by a superuser, or by a person that superuser named; you can discard any of yours. The AI app can list and withdraw what it filed, and is never told whether you opened or ran it, or what it returned. Up to 30 filed an hour and 100 a day, and 500 kept at a time.
- **Prepare a draft of one email or one text for you to send**, if the firm has switched this on. The AI app writes the message, files it under your name and gives you a link. Nothing is sent when it does. The link opens the draft in YisraCase, for you only: who it is from, who it goes to and whether each of them is a contact, and the text, all of which you can change except From. It goes out only if you press **Send**, and then it is your own email or text, sent from your own mailbox or phone line, with everything that applies to any message you send (the warning for someone who has opted out, the question when the firm is closed). You can discard it instead. Up to 20 drafts an hour, and 50 waiting unsent. How the page works is in [Your launcher](../01-YisraCase-overview/15-your-launcher.md), "A message draft from an AI connection".

What an AI app filed for you and is still waiting, code and drafts alike, is listed in **From your AI** (Ctrl+K, *from your ai*), where you can open, dismiss or flag each item, and a small notice tells you once when something new arrives: [Your launcher](../01-YisraCase-overview/15-your-launcher.md), "From your AI".

The AI app is told to do these only when you ask it to. That is an instruction to the AI, not something YisraCase can enforce: YisraCase cannot see what you asked. What it does enforce is everything else above — who may be written to, the hourly limits, your name on each one — and it logs every call under your name.

Unless you let it change records (next section), a connection changes no record directly: no case, contact or appointment. And it cannot email a client or anyone else outside the firm unless a superuser has listed that address for it. A draft it prepares goes nowhere unless you send it yourself. What it does do is recorded like anything else. A task it makes is an ordinary task. An email it sends is in the sent-mail log; and one sent to a firm address that YisraCase reads is logged like any firm email, can be filed to a case its subject names, and is handled by the inbound email rules like any other message.

**Setting up the email (superusers).** Two settings, changed in the DB console: `mcp_email_from` is the sending address, which must already be one of the firm's sending addresses (Email credentials) and not a bulk one; `mcp_email_extra_recipients` is a comma-separated list of further addresses a connection may write to. While `mcp_email_from` is empty, no connection can send email.

**Switching on message drafts (superusers).** The setting `mcp_drafts_enabled`, changed in the DB console: an AI app can file a draft, and a draft's link opens, only while it is exactly `1`. Switching it off stops both at once: no draft can be filed, opened, sent from its page or discarded until it is on again, and the drafts already filed are kept. While it is on, the approval page says under **Look things up** that the app can prepare drafts. A connection that acts as an AI user cannot file one.

**Switching on filed code (superusers).** The setting `mcp_snippets_enabled`, changed in the DB console: filing and the link's page work only while it is exactly `1`. `casey_snippet_review` (Config → System, the Casey section) turns Casey's reading of filed code off when set to `0`.

---

## Letting an app change records

By default an AI app only looks things up and does the things listed above. If the firm has switched it on, you can also let an app **change records** inside YisraCase.

### What it can change, and what it cannot

With **Change records** on, the AI app can make ordinary changes on a fixed list of records, directly, as you:

- notes in the log, and tasks;
- a contact's addresses, relations and roles; a case's docket; marking an appointment attended or a calendar event done;
- linking a document to a case or a contact, and filling in a form;
- your own lists and marks — saved mail views, follow-ups, votes;
- marking mail read, and texts and calls read — one conversation, a whole phone line, or every line you can read. This is for everyone who can open that mailbox or read that line, not only you (it cannot mark either unread);
- putting a tag from the firm's list on a mail conversation or a conversation of texts and calls, which everyone who can read it sees (it cannot take one off or add a new tag to the list).

Tasks it makes are from you, and it can give a task only to active staff. It can complete or reopen a task and hand one to someone else, but not delete one or change who it is from, and it cannot change a task that is from or for someone who is no longer active staff.

It **cannot** delete anything, send a message to anyone, start, stop, test or save an automation, run a report, or change a setting, a user, a key or a stored login. It also cannot change anything that needs an admin (calendar types, role types), a contact's or a case's main details, a document's own details, or an appointment's time. For any of those, the AI app writes a short piece of code for you to read and run yourself, as described above.

Three things to know before you tick it:

- **Nobody in YisraCase is asked before each change.** The AI app's own "allow" button is the only check, and some AI modes do not show one. The AI is told to change something only when you ask it to, but YisraCase cannot see what you asked.
- **It acts as you.** It can change what you can change and no more, and every change is recorded under your name, as if you had made it. Anything that normally follows a change — the email to whoever is handed a task, for example — follows this one too.
- **Anyone who uses that AI account can do the same.**

There is a limit of 60 changes an hour and 300 a day for each person, across all of that person's connections.

### Turning it on

1. Start connecting the AI app from the app's own side, as usual. YisraCase shows the approval screen.
2. Tick **Change records**. The box is there only if the firm has switched this on, and it is never ticked for you. **Look things up** must stay ticked too.
3. Type your YisraCase password in the box that appears, and click **Approve**.

You and IT are emailed, as for any new connection; the email says the app may change records.

A connection you already have cannot be given this afterwards. Connect the app again and tick the box then. (You can end the old connection on this page.)

### Seeing it and turning it off

On the AI connections page, a connection that may change records lists **Change records** beside what it may do. On your own connection the page also says one of:

- **Changing records: on** — it works.
- **Changing records: ticked, but switched off for the firm** — the firm's switch is off, so the app changes nothing for now. If the firm switches it on again, it works again without your doing anything. If you do not want that, take it off.

**Stop it changing records** takes it off at once — no password, no second click. The rest of the connection goes on working.

### If it says no

| You see | What it means |
|---|---|
| No **Change records** box on the approval screen | The firm has not switched it on. A superuser can (below). |
| Changing records through an AI app is not switched on for this firm | It was switched off while you were on the approval screen. Untick the box, or ask a superuser. |
| An app that may change records must also be allowed to look things up | Tick **Look things up** as well. |
| Enter your current password to let this app change records | The password box was empty. |
| That is not your current password | Type it again. After ten tries in fifteen minutes the page says **Too many tries**: wait fifteen minutes. The same count covers developer tools and changing your password, staff email and recovery address. |
| The AI app says a change "is not open to a connection" | That record is not on the list above. Ask the app to write the change as code for you to run. |

**Switching it on for the firm (superusers).** The setting `mcp_write_enabled`, changed in the DB console: apps can change records only while it is exactly `1`. Setting it to anything else stops every connection changing records at once, whoever ticked the box; it ends no connection. The AI connections page has no control for it.

---

## Developer tools

Developer tools are an extra that can be added to a connection you already have. They are for the people who maintain YisraCase, not for everyday work.

### What they open

With developer tools on, the AI app can:

- run **read-only SQL over the whole database** — audit logs, AI call records and **everyone's Casey chats** included;
- read the system settings;
- read, **write and delete scratch notes in any namespace** — the working notes that AI sessions keep, other sessions' included.

Nothing in the developer tools writes anything but scratch notes. Every statement it runs is logged under your name.

### Who can add them

Only a person allowed to hold them — today, a superuser. Everyone else sees no developer-tools control on the page at all. The check is made again on every call the AI app makes: if you stop being a superuser, the developer tools stop on the next call, though the connection itself goes on.

Your forgotten-password link must go to an address outside the firm's own mail. If it does not, the page tells you to add a recovery address under **My Settings → Password recovery** first.

### Adding them

1. Connect the AI app as usual. (The approval screen has no box for developer tools. If the app asked for them and you may hold them, it tells you to add them here afterwards.)
2. Open **AI connections** and find the connection.
3. Click **Add developer tools**. The page shows what they open, and asks for your YisraCase password.
4. Type your password and click **Yes, turn them on**. The password is typed each time, even if you confirmed it for something else a moment ago; the browser is asked not to fill it in for you.

You and IT are emailed each time developer tools are turned on or renewed. Nothing has to be done on the AI app's side.

### The 30 days

Developer tools last **30 days** from the moment you turn them on. The connection shows the date they end.

- **Renew for 30 days** starts the 30 days over, from today. It asks for your password the same way.
- About **a week before** they end, you get one email naming the connection and the date. If you renew, you will get one again before the new date.
- If you do nothing, only the developer tools stop on that date. The connection and its other tools go on working. The page then shows **ran out**, and **Renew for 30 days** turns them back on.

### Removing them

**Remove developer tools** takes them off at once — no password, no second click. The rest of the connection is untouched. To get them back, add them again.

Ending the whole connection removes them too.

### If it says no

| The page says | What to do |
|---|---|
| Enter your password | The password box was empty. Type it and click again. |
| That is not your current password | Type it again. After ten wrong or right tries in fifteen minutes the page says **Too many tries**: wait fifteen minutes. The same count covers changing your password, your staff email and your recovery address. |
| Your account may not use developer tools | You are not allowed to hold them. Ask a superuser. |
| Your forgotten-password link is emailed to an address YisraCase itself reads | Add a recovery address under My Settings → Password recovery, then try again. |
| This connection has ended | Connect the AI app again, then add developer tools. |
| This connection no longer works | The app has not used it for too long. Connect the AI app again, then add developer tools. |
| This connection was made on another YisraCase address | Open YisraCase at the address shown on the connection, and add them there. |
| Your password has changed since you signed in | Sign out, sign in again, then try again. |
| You are viewing as someone else | Leave View-as and sign in as yourself. |
| The AI connector is turned off | A superuser turns it on, lower on the same page. |
| Too many tries | Wait the time the page says (a minute, or fifteen after too many password tries). |

---

## Connecting an app as an AI user (superusers)

A superuser can connect an AI app so that it works under an [AI user](16-users.md)'s name and not under their own. When the firm has at least one active AI user, the page that asks you to approve an app has a choice, **Who it acts as**:

- **Act as me** — ticked to begin with. Everything is as described above.
- **Act as an AI user** — pick the AI user. The app then sees only what that AI user is allowed to see, never what you can see, and what it does is recorded under the AI user's name. You are recorded as the person who approved it.

The choice is made once. A connection never changes from one kind to the other: to change it, end it and connect the app again.

What such a connection can do:

- **Look things up**, make tasks for staff and alert IT. A task it makes is from the AI user.
- **Change records**, when you tick it (it asks for your password) and the firm's switch is on.
- **File a piece of code**, if the firm has switched filed code on. An AI user cannot sign in, so the link opens for **you**, the superuser who approved the connection, and for the people you ticked on the card **Who else may open code your AI connections file** — nobody else, not even another superuser. The page that opens says first that the AI user's connection filed the code and who approved it; it is never shown as your own. Whoever presses **Run** runs it as themselves, with their own access, never the AI user's. You can discard it; a person you ticked cannot. While the connection does not work (see the table below) the code can still be read and cannot be run.
  While filed code is switched on, the approval page says this under **Look things up** once you pick **Act as an AI user**: that the app can file code, and that such code opens for you and for everyone on your list, to run under their own login.
- It cannot be given developer tools and it cannot send email. Not yet: ask the AI app and it will say so.

One AI user can have several connections.

**Where you see it.** On your own list a connection you approved for an AI user is marked **AI user**. It names the AI user, says **Approved by: you**, and says that it does not act as you. With **Show everyone's connections** ticked, a superuser sees every such connection and who approved it.

**Ending one.** The person who approved it ends it like one of their own. Any other superuser ends it from everyone's list, with the password step-up.

**When it stops by itself:**

| What happened | The connection |
|---|---|
| The AI user is disabled | Ends. Connect the app again after enabling the AI user. |
| The person who approved it changes their password in YisraCase (under My Settings, by a reset link, or a superuser sets it on the Users page) | Ends, with their own connections. |
| The person who approved it is disabled on the Users page | Ends, with their own connections. Enabling them again does not bring it back: connect the app again. |
| The person who approved it is no longer a superuser | Does not work while that is so, and the page says why. It works again if they are a superuser again. End it if they will not be. |
| Nobody uses it for 30 days | Stops working, as any connection does. |

**If it says no.** "This app cannot be connected as that AI user": reload the page and choose again — the AI user may have been disabled or renamed, or you are no longer a superuser. "Connecting an app as an AI user is not set up on this system yet": a database update is owed; nothing was connected, and IT can finish the setup.

---

## The connector (superusers)

Lower on the page, a superuser sets:

- **Who may connect an AI app** — superusers only, or off. Off means no AI app can sign anyone in; it does not end the connections already made.
- **Approved return addresses** — where a person may be sent back to after approving, one per line, exactly as the AI app gives it. An app is connected only if its address is on this list.
- **Approved app hosts** — the sites an AI app's own description may be fetched from.

Each change asks for your password (again after 15 minutes) and is recorded.
