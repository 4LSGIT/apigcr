# 16 — Users (Admin → Users)

The **Users** page lists everyone the firm has in YisraCase and is where a superuser adds, edits, disables and re-enables them. A row is never deleted: tasks, logs, appointments and campaigns point at it. Someone who leaves is **disabled**.

Every action on this page asks for your password (again after 15 minutes) and is recorded.

---

## People

**+ Add user** opens the form for a person: username, names, initials, access, roles, email, phone, the default sender and line, and an optional first password. **Edit** changes the same fields; **Set PW** sets a new password; **Disable** clears the password and blocks new sign-ins at once (a session already open can last up to 24 hours), and ends the person's [AI connections](14-ai-connections.md), including any they approved for an AI user; **Enable** lets them sign in again once a password is set.

**User type** on a person's form has two choices: **Person**, and **Automations (not a person)** for an account that should not be offered where staff are picked. A row that holds an older number keeps it, shown as "Person (type n)".

---

## AI users

An AI user is a **name**, kept apart from the people, so that work done by an AI job can be recorded under its own name and not under a person's. It can hold tasks when it is shown as staff, and a superuser can connect an AI app that works under its name (see [AI connections](14-ai-connections.md), "Connecting an app as an AI user"). **Nothing signs in as an AI user.** It has no password, no email, no phone, no calendar and no appointments, and it can never be a superuser or hold the IT, admin, attorney or form-developer role.

In the list an AI user's row is marked **AI user**, and says **shown as staff** or **not shown as staff**.

### Adding one

**+ Add AI user** asks for two things:

- **Name** — up to 20 characters. For now a name is limited to plain English letters and digits, single spaces and `. ' & ( ) _ -`, starting with a letter or a digit, so that it cannot be made to look like a colleague's name with look-alike or invisible characters. It cannot be a name an active user already goes by — their display name, their real name, or their first and last name. Capitals, accents, spacing and punctuation do not make a name different: "Sam-Stone", "Sam.Stone" and "SamStone" are all refused while a colleague is called Sam Stone, and "O'Neil" is the same name whichever apostrophe it is typed with. Letters that merely look alike in some typefaces — a capital I and a small l, a zero and a capital O — are different letters and are not caught, so read a new name once before you save it.
- **Show as staff** — when ticked, the AI user is offered wherever staff are picked (a task's holder, a reminder, a setting that names a user), so it can be given tasks. When not ticked it is offered nowhere, and a task cannot be given to it.

YisraCase fills in everything else itself (its username is `ai-1`, `ai-2`, …). A firm can have at most **10** AI users that are not disabled; disable one to add another.

### Changing one

**Edit** on an AI user's row offers the same two things: its name and **Show as staff**.

When you turn **Show as staff** off, tasks it already holds stay with it, and the page tells you how many are still open so that someone can move them. From then on a task that names it is not created. If that happens where nobody would see it — an event's reminder, or a task whose holder comes from a setting — YisraCase raises an error under [System Alerts](04-system-alerts.md), once a day for each place, AI user and role it was named in (holder or sender). A person who names it on a task of their own is told on the spot instead. Turn **Show as staff** back on, or change the setting or reminder that names it.

**Disable** and **Enable** work as for a person, without the password: a disabled AI user is treated like a disabled person, and does not count toward the 10. Disabling an AI user ends every AI app connection that acts as it; enabling it does not bring them back.

An active AI user never shares a name with another active user. While an AI user is disabled its name is free, so someone else may take it; **Enable** then refuses until one of the two is renamed. The same holds the other way round: a person cannot be added, enabled or renamed to a name an active AI user goes by — rename or disable the AI user first. That includes the name a person gives themselves under **My Settings**: they are told that an AI user is using the name and to ask an admin, because only an admin can rename or disable it.

If two people change the users list in the same moment, one of them may be told "Another change to the users list is in progress. Try again in a moment." Nothing was saved; saving again is enough.

An AI user's roles, username and initials are set by YisraCase and are not edited.
