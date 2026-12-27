# 14 — AI connections and developer tools (AI connections)

The **AI connections** page lists the AI apps (Claude, for example) that can use YisraCase **as you**, and lets you end any of them. For a superuser it also holds the connector's switch, its two approved lists, and the **developer tools** described below.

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

A superuser sees this card. It lists the active staff, each with a tick-box. The people you tick can open a link to code that one of your AI connections filed (see [Your own launcher](../01-YisraCase-overview/15-your-launcher.md)), read it, and run it as themselves, with their own access. They cannot discard it. Casey's read does not stop them: when Casey flags code, or could not read it, they are shown the same warning and tick-box you are, and can tick it and run. So tick only people you would trust to run anything your connections file. It covers all the code your connections file, now and later.

Tick or untick, then **Save**. It asks for your password (again after 15 minutes) and is recorded. At most 20 people; someone who is no longer active staff stops being able to open your code at once, whatever the list says (their tick is kept: if they are made active again they can open your code again, so untick them). A run somebody already started carries on for up to 30 minutes after you untick them. A named person can run code you have never opened yourself, including code Casey flagged, once they tick the box; IT is told when flagged code is run, and by whom. The card is about your own list only: nobody, a superuser included, can set another person's.

---

## What a connection can do

A connection looks things up: cases, contacts, appointments, tasks, the manual. It sees what you can see. It can also do four things, each under your name:

- **Make a task** for you or any active staff member. The task is from you, and whoever gets it is emailed, and texted if they allow texts, as for any task. Its robot chip reads **AI connection**, and each line of its history ends **via AI connection**. The AI app can later change, hand over, complete, reopen or delete the tasks made through your connections — nobody else's, and not the tasks you made yourself in YisraCase. Handing a task to someone emails (and texts) them too. Up to 20 new or handed-over tasks an hour, and 60 other task changes an hour.
- **Alert IT** by email. The email says it is from you, through an AI connection. Up to 5 an hour.
- **Send a plain-text email**, if the firm has set this up. It goes from one address the firm keeps for this, never from your own. It can go only to active staff, to addresses on the firm's own domains, to YisraCase mailboxes, and to addresses a superuser has listed. Anyone else is refused and nothing is sent. Every email begins and ends with a line saying you sent it through an AI connection. Up to 5 recipients an email, and 20 emails or 50 recipients an hour.
- **File a piece of code for you to run**, if the firm has switched this on. When you ask the AI app to change something it cannot change itself, it writes a short piece of code, files it under your name and gives you a link. Filing runs nothing. The link opens the code in YisraCase, for you and for anyone you named on this page (the card above), to read; above it is what Casey says the code does. It runs only if you press **Run** — as you, with your access, in a sealed box that can do nothing but send requests to YisraCase. You are shown the request first, and must press **Send it**, when it sends to an address or number the code itself names, and before a bulk send, the database console, or a change to where a stored login, mailbox or phone line points. No other change asks. If Casey flagged the code or could not read it, you must tick a box before **Run**, and IT is alerted. For now filed code is run by a superuser, or by a person that superuser named; you can discard any of yours. The AI app can list and withdraw what it filed, and is never told whether you opened or ran it, or what it returned. Up to 30 filed an hour and 100 a day, and 500 kept at a time.

The AI app is told to do these only when you ask it to. That is an instruction to the AI, not something YisraCase can enforce: YisraCase cannot see what you asked. What it does enforce is everything else above — who may be written to, the hourly limits, your name on each one — and it logs every call under your name.

A connection changes no record directly: no case, contact or appointment, and it cannot email a client or anyone else outside the firm unless a superuser has listed that address for it. What it does do is recorded like anything else. A task it makes is an ordinary task. An email it sends is in the sent-mail log; and one sent to a firm address that YisraCase reads is logged like any firm email, can be filed to a case its subject names, and is handled by the inbound email rules like any other message.

**Setting up the email (superusers).** Two settings, changed in the DB console: `mcp_email_from` is the sending address, which must already be one of the firm's sending addresses (Email credentials) and not a bulk one; `mcp_email_extra_recipients` is a comma-separated list of further addresses a connection may write to. While `mcp_email_from` is empty, no connection can send email.

**Switching on filed code (superusers).** The setting `mcp_snippets_enabled`, changed in the DB console: filing and the link's page work only while it is exactly `1`. `casey_snippet_review` (Config → System, the Casey section) turns Casey's reading of filed code off when set to `0`.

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

## The connector (superusers)

Lower on the page, a superuser sets:

- **Who may connect an AI app** — superusers only, or off. Off means no AI app can sign anyone in; it does not end the connections already made.
- **Approved return addresses** — where a person may be sent back to after approving, one per line, exactly as the AI app gives it. An app is connected only if its address is on this list.
- **Approved app hosts** — the sites an AI app's own description may be fetched from.

Each change asks for your password (again after 15 minutes) and is recorded.
