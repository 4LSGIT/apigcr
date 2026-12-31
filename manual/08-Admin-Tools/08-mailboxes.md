# Channels (SU): mailboxes, phone lines and outgoing addresses

The email addresses YisraCase reads over IMAP — and, when a send credential is
attached, sends from — plus **who may use each one**. This is the foundation of
the comms hub (design: `ref/MAILBOX_SYSTEM_DESIGN.md`).

**Where:** Admin → **Channels**. The page has three tabs: **Mailboxes**, where it
opens, **Phone lines** ([below](#the-lines--admin--channels--phone-lines)) and
**Senders** ([below](#the-senders--admin--channels--senders)).
Adding and editing is SU only and asks for [elevation](README.md) like the other
SU tools; looking at a list does not.

> **Polling, reading and sending are live (S1–S3).** Every active mailbox with
> **Ingest enabled** is read over IMAP every 2 minutes and stored in
> YisraCase; people with **Read** see it in **Comms**, people with **Send**
> write and reply from it there (both below).

## A mailbox is connection data

Each row holds only what a mail client would: the **address**, an IMAP
**host / port / login**, a **secret**, and optionally a **send credential** (a
[sender](#the-senders--admin--channels--senders)). Nothing about the provider is baked in, so moving a box
from one host to another is just editing the row.

- **Address** is stored lower-cased and must be unique. Its domain is derived
  from it.
- **Host** is the bare host name — no `https://`, no port.
- **Port** is the IMAP port: 993 (or 143). The sending ports (587, 465, 25,
  2525) are refused — with one there, every check, the folder listing and
  the copy to Sent fail.
- **Send credential**: none means the box is **read-only** in YisraCase. It
  must be an SMTP or Google sender — a Pabbly sender cannot send replies or
  Cc/Bcc, so Comms greys the box out. A **Google** sender must be the one
  for the box's own address: Google sends any other address under its own
  name, so Comms refuses that pairing too. The sender's name and signature are
  used only when the sender's own address is the box's; a shared domain
  sender sends as the box's bare address, without a signature. The list says
  how each box stands ([below](#the-sender-on-each-mailbox)).
- **Mailboxes are never deleted** — stored mail references them. Press
  **Retire** on a mailbox's row to stop using it ([below](#retiring-a-mailbox-and-bringing-it-back)).

### Retiring a mailbox, and bringing it back

**Retire**, on a mailbox's row, switches it off in YisraCase. The dialog says what
that would change for this mailbox before you press; nothing happens until you do,
and it asks for your password. The mail provider is not told anything; to stop mail
arriving there too, see [below](#stopping-mail-at-the-provider).

**What changes:**

- YisraCase stops reading its mail.
- Nobody can send from it in Comms. The dialog says how many **scheduled messages**
  wait to go out from it. One whose time comes while it is retired is not sent.
- Its **send-as addresses** that are active are switched off with it. The dialog names them.

**What does not change:**

- The mailbox and its mail at the provider. Mail keeps arriving there.
- People with access still read what YisraCase stored. **Attachments** of that mail
  are fetched from the provider each time one is opened, so they no longer open if
  the mailbox is removed there.
- **Its sender still works** outside Comms, for automations and for staff who have
  **Send**. The dialog lists what sends from the address now: workflows, sequences,
  scheduled jobs, trigger, email and phone rules, hooks, action links, campaigns not finished,
  brands, people's default sender, other mailboxes linked to it, and settings. Change
  those first if the address should no longer be used. Something that works out its
  sender only when it runs (a placeholder, code, a text written for another system), or
  sends from an address built into YisraCase, is not found, so "Nothing was found" is not
  a promise.
- **A marketing sender** with the mailbox's address is listed too, with the campaigns and
  brands that use it. It stays as it is, for campaigns and automations.
- The address still counts as the firm's own.

A retired mailbox stays in the list, struck through and marked **retired**.

**Bring back**, on its row, undoes it. The dialog lists the mailbox's retired send-as
addresses, all ticked; untick one to leave it retired. If **Ingest enabled** is on,
reading goes on from where it stopped: mail that arrived in the meantime is stored
too, and goes through the email rules where a folder has **Emit to rules**. A message
scheduled to go out from it is sent if its time has not passed yet.

A send-as address can be retired and brought back alone, but not brought back while its
mailbox is retired. A retired mailbox takes no new send-as address. If another mailbox reads the same account by now, **Bring back**
is refused and says which: switch **Ingest enabled** off on one of the two first.

### Stopping mail at the provider

A retired mailbox still receives mail at the provider, where nobody reads it. For a mailbox
at **Migadu**, its row offers a second step: **Stop mail arriving at Migadu**. It is optional, and only
a superuser sees it. It asks for your password, like Retire.

- **What changes:** Migadu is told to take no more mail for the address. New mail to it is refused, and
  the sender is told at once that the address is unavailable: Migadu answers the sender's mail server
  `550 5.1.1 mailbox unavailable`, and the sender gets a bounce. If the mailbox forwards its mail at Migadu, that should stop
  too: Migadu forwards what has arrived in the mailbox. The dialog names the forwards it finds. If the domain sends mail for unknown addresses somewhere (a
  catch-all), the mail may end up there instead; the dialog says so, or says that it could not be read. What becomes of mail to
  another address that delivers into this mailbox is not known. If the domain has a catch-all or there is such an address, **send a test message**
  from an outside address to this address and to each such address afterwards.
- **What does not change:** the mailbox and the mail already in it stay at Migadu, and nothing is deleted. Mail that
  YisraCase stored can still be read, and its attachments should still open. Its send-as
  addresses and its sender stay as they are.

YisraCase then asks Migadu what it says now, and tells you if that is not what you asked for. If
Migadu did not answer clearly, the message says that the outcome is not known. Pressing again is safe.

**To undo it**, press **Receive mail again** on the row (after a Refresh, press **Show** on its domain first), or leave **Receive mail at Migadu again** ticked
when you press **Bring back**. Mail refused in the meantime does not come later: the sender has to send it again. If the mailbox
is brought back but Migadu could not be told, the dialog says so, and **Try again** does that half alone.

The row says **not receiving at Migadu** once YisraCase has read it: after a press, or
after **Show** on its domain [at the mail provider](#at-the-mail-provider), where the mailbox's state reads
**cannot receive**. An active mailbox that does not receive is offered **Receive mail again** then too.
YisraCase shows what Migadu says; it does not know who switched it. A mailbox YisraCase reads
that does not receive also opens [an alert](#when-something-goes-wrong-there).

## The sender on each mailbox

The **Sender** column (on a phone, the line under the address) says what the
mailbox sends through:

| The row says | It means |
|---|---|
| **Sends as itself** | Linked to the sender with its own address |
| **Sends through** *address* | Linked to a sender with another address |
| **A sender has this address but is not linked** | The mailbox cannot send from Comms until it is linked: press **Link it** |
| **A Pabbly** (or **marketing**) **sender has this address** | A mailbox cannot send through it, so it is not offered. Choose another with **Edit** |
| **No ordinary sender has this address** | Nothing is linked, and the mailbox cannot send. A marketing sender with the address does not count. Make one on the **Senders** tab, then link it |
| **Linked to** *address*, and why it cannot send | A Pabbly sender, a Google sender for another address, or a marketing sender (**held** when it is). Choose another with **Edit** |
| **Linked to** *address*, **which is not in the list of senders** | The list was read before the sender was made. Press **Refresh** |
| **The sender it was linked to no longer exists** | Choose another with **Edit** |

"When active" is added while the mailbox is retired. If the senders could
not be read, the row says so and names the linked address only; press **Refresh**.

- **Link it** links the mailbox to the sender with its own address, in one press.
  On a mailbox linked to another address while a sender has its own, the button is
  **Link it instead**: pressing it replaces the link, and the message says what it
  replaced. Neither is offered for a sender the mailbox could not send through. It asks for your password; if you
  cancel, nothing changes. If it is refused, the reason stands on the row.
- **Edit sender** opens the linked sender's form on the **Senders** tab. When you
  close the form you are on the list of senders.

## Colour

Each mailbox has a **colour** that tells it apart in Comms — the stripe beside
its messages and the dot on its tag, the same for everyone. A new mailbox
starts on a **random colour no other box uses** (shown in the form before you
save — **Random** picks another, or choose your own). Change it any time:
click the round swatch beside the address in the list, or use the edit form.
Anyone who can **Manage** the box may change it, like its name.

- Any colour works. Where one would be hard to see — pale yellow on the light
  theme, navy on the dark one — Comms draws a deeper or brighter shade of the
  same colour on that theme; the form says so under the picker. Your choice
  itself is kept as picked.

## The secret is write-only

The IMAP password (or identity credential) is encrypted when saved and **never
shown again** — not in the list, not in the edit form, not in the audit log.
The table only says whether one is **set** or **missing**.

- Editing: leave the field **blank to keep** the stored secret; typing a value
  **replaces** it; **Clear the stored secret** removes it.
- **Changing the host or port requires re-entering the secret** in the same
  save. Otherwise an edit could point a stored password at a different server.

### YisraCase's own login

A mailbox can have more than one login. When YisraCase signs in with the
person's own password, changing that password stops YisraCase from reading and
sending. For a mailbox hosted at **Migadu**, a superuser can give YisraCase a
login of its own instead: Admin → Channels → **Edit** → Connection →
**Give YisraCase its own login**. It asks first, then takes up to a minute or
two. (Boxes at other hosts, and send-as addresses, do not show the button.)

What it does, in this order:

1. Makes a new login on the mailbox at Migadu, named `yc-` and the mailbox's
   name (`yc-shoshana@…`), with a long random password that nobody sees.
2. Tests it: reads the mailbox, and signs in to send if sending moves too.
3. Only then saves it here.
4. Waits about 15 seconds, then removes at Migadu the logins **YisraCase made
   earlier** on this mailbox: the one it used before, and any left by a press
   that failed. It knows them by name (`yc-shoshana`, or `yc-shoshana-` and
   four characters like `a1b2`), so do not give a login you make yourself such
   a name.

**A login someone made by hand is never removed**, even when YisraCase was
signing in with it: a phone or another program may be using it too. The line
under the button names it, so that you can remove it at Migadu if nothing else
uses it. A login that another mailbox or sender here still signs in with is
kept as well, and the line says who uses it.

The mailbox's own password does not change, and mail already stored stays as
it is.

**Renew the login** (the same button on a mailbox that already has one) does
the same again: it makes a fresh login, with a few random characters added to
the name when the plain one is taken, and removes the old one after the new
one is saved. The old login keeps working until then. A message being sent in
those same seconds may fail once: send it again. The mailbox's next poll picks
up anything a poll missed.

**If it fails, YisraCase keeps the login it had** and the message says what
went wrong. One exception: if the connection to the database drops at the very
moment of saving, YisraCase may not be able to tell whether the new login was
saved. The message then says so; reload the page and open the mailbox to see
which login it shows. Both logins are left in place at Migadu, and IT gets an
alert. IT is also told when a login that is no longer needed could not be
removed at Migadu; the next successful press tries again.

**Sending** moves to the new login as well when the box's send credential is
its own: an SMTP sender at Migadu, for the same address, not a marketing
sender and not used by another mailbox. Otherwise sending is left as it was
and the line under the button says why. **A sender left alone that signs in
with the mailbox's own password still stops when that password changes**,
until the new one is entered in Admin → Channels → Senders.

**Send-as addresses that share the sender** (the line names them) then send
through the new login too. Whether Migadu lets it send as those addresses has
not been proven: after pressing, **send a test message from each of them**.

Only one press at a time runs on a mailbox; a second one is refused.

**One-time setup:** a Connections credential for Migadu's admin API (type
Basic: the Migadu admin's address and an API key; allowed URL
`https://api.migadu.com/*`), chosen in YisraCase Config → System →
Integrations → **Mail provider credential**. Until then the button says no
credential is chosen, and [the provider's section](#at-the-mail-provider) is
not there.

### Changing a mailbox's password

The password a person types into their phone or mail program can be changed
from YisraCase, for a mailbox hosted at **Migadu** that YisraCase reads with
[its own login](#yisracases-own-login).

- **Superusers:** Admin → Channels → **Edit** → Connection →
  **Change password…**
- **Anyone with Manage on the mailbox** ([Access](#access)): More →
  Settings → Manage access → **Change password…** on the mailbox's card.

Type the new password twice: 8 to 128 characters (12 or more is safer), no space at the start or
the end. YisraCase sets it at Migadu, then signs in with it once to check. The
person's mail apps ask for the new password; reading and sending in YisraCase
go on as before. YisraCase does not keep the password and cannot show it again.

**When it is not offered:** a mailbox at another host, a send-as address, or a
mailbox YisraCase reads with the mailbox's own password. For the last, a
superuser gives YisraCase its own login first.

**When it is offered but refused.** The button checks only how this mailbox is
read. The change itself also looks for a sender or another mailbox here that
signs in with the same password, directly or through an extra login at Migadu,
because that one would stop working. The message says which (a superuser also
sees its address), and the password stays as it was. Give that sender or mailbox a login of its own (senders:
Admin → Channels → Senders), then try again.

Other answers:

- **The mail host refused that password.** Its own rules are not known to
  YisraCase; try a longer or less common one.
- **The password may or may not have changed.** Migadu did not answer, or the
  check did not get in. Sign in with the new password, then the old one, to see
  which works. IT gets an alert; YisraCase itself is not affected.
- **Too many password changes.** Each person gets five tries on a mailbox in
  15 minutes.

Each change is recorded in `admin_audit_log` (tool `mailboxes`) with who and
which mailbox, never the password. That is why neither this nor **Give
YisraCase its own login** works while viewing as someone else: sign in as
yourself.

## At the mail provider

Under the list, a superuser sees what exists at **Migadu** without opening its
own site. The section is there only when a **Mail provider credential** is
chosen (the one-time setup above), and not while viewing as someone else.
Looking changes nothing, here or at Migadu. Two buttons in it do something
(what a retired mailbox [receives](#stopping-mail-at-the-provider) is changed on its row above):
[Add to YisraCase](#add-to-yisracase) and [Create a mailbox](#create-a-mailbox).

Each domain has a line: active or not, whether it cannot send or receive, and
where mail to an address that does not exist goes. **Show** asks Migadu again
every time and opens:

- **DNS checks**: whether Migadu's own checks of the domain's DNS records pass,
  and what it says about one that does not.
- **Mailboxes**: what each may do, how many extra logins it has, and its
  forwards. A forward **waiting for confirmation** has not been accepted yet by
  the person at that address.
- **Aliases**: addresses that only pass mail on, and to where.
- **In YisraCase, not at the provider**: mailboxes here that sign in at Migadu
  but that Migadu does not list, retired ones included. Usually the address was
  renamed or removed there, or typed wrong here. Not shown when there are none.

**In YisraCase** names the mailbox here with the same address. When YisraCase
reads it, the line says whether it signs in with [its own login](#yisracases-own-login)
or with the mailbox's. Otherwise it says **not active here**, or **not read here**
when Ingest enabled is off. **Not in YisraCase** means the address exists at Migadu and no
mailbox here has it: YisraCase does not read it. That is fine for an address
nobody needs in Comms; otherwise press **Add to YisraCase** beside it.

"Could not read from Migadu" says why; the rest of the page is not affected. A person
can look 30 times in five minutes.

### Add to YisraCase

For a mailbox that exists at Migadu and not here. It asks first and says what
will happen; then it takes up to a minute or two. YisraCase makes a separate
login for itself on the mailbox, tests that the login can read and sign in to
send, and adds the mailbox to the list with its sender. The person's own password is
not changed, and you do not need to know it.

**What you get:** a mailbox in the list, active, with **Ingest enabled** off, and a
sender for the address, linked, so the mailbox can send from Comms. The sender signs in
with YisraCase's own login. No mail is read and nobody is given access: a person needs
**Send** on the mailbox to send from it.

**If a sender has the address already**, none is made:

| The sender there | What happens |
|---|---|
| An ordinary one (SMTP or Google) | It is linked to the mailbox and left as it is |
| A Pabbly one | It is not linked, and the mailbox cannot send from Comms until the sender is changed on the Senders tab and linked on the mailbox's row |
| A marketing one | It is not linked and nothing changes for it. The mailbox cannot send from Comms |

With the first two, everyone who sends as that address now needs **Send** on this
mailbox. Until then every staff member could, or, when the sender was linked to another
mailbox, those with **Send** on that one. Give it to them with **Access** right away.
Retiring the mailbox does not undo that. YisraCase does not test a sender that was
there already.

**Two things that retiring the mailbox does not undo.** A mailbox in the list
is never deleted, and these hold from the moment it is added, read or not. The
question names each one when it applies:

- **It is the first mailbox at its domain in YisraCase.** From then on every address
  at that domain counts as firm mail for
  [password recovery](../05-Subsystems/15-firm-and-system-settings.md): a staff
  member's recovery address there is no longer accepted. One already saved keeps
  working, but a superuser needs another one before connecting an AI app.
- **The address is also a contact's email.** YisraCase counts mail from it as the
  firm's own: it is no longer matched to that contact's cases by its address (only when it names a case), the **Client mail** filter in
  Comms leaves it out, and follow-ups ignore it. The contact's log still shows it.

Neither changes anything at a domain the firm's settings already name as its own.

**What to do next** is in the answer itself:

1. **Read its mail** switches reading on, there and then; it is **Ingest enabled** on
   the mailbox's row, and it goes off again the same way. The Inbox starts with
   **Emit to rules** on, like every new mailbox: if its mail should not go through the
   email rules, leave this off, press **Edit** on its row and untick that first.
2. **Give people access** closes the answer and opens **Access** on the mailbox's row.
   Staff with the `attorney` role need none: they see the mailbox as soon as it is
   added, and its mail once reading is on.

Both can be done later from the row. **What was done**, above them, says which sender the
mailbox has, or why it has none.

If it does not work, the message says what was done and what was not. Pressing
again is safe: it starts over, never adds the mailbox twice, and tries to remove a
login that an earlier press left at Migadu (a system alert says so if it cannot).

| It says | What it means | What to do |
|---|---|---|
| **is already in YisraCase, as mailbox #…** | A mailbox or send-as address here has that address, maybe switched off | Use that row; reload the page if the panel still says otherwise |
| **does not list a mailbox … any more**, **does not list the domain … any more** | It was removed or renamed at Migadu since you opened the panel | Press **Refresh** at the top, then **Show** |
| **cannot be added as it is set up at Migadu** | It is not active there, may not be read over IMAP, or may not send. The message says which | Change it at Migadu, then try again |
| **could not be read. Try again** | Migadu answered with an error, or its answer had something left out, so YisraCase did not go on | Try again later |
| **is being added right now** | Somebody pressed it a moment ago | Wait a minute, then reload |
| **The new login could not read mail / sign in to send** | The login was made but failed its test. It was removed again, or the message says it may still be there | Try again; if it goes on, look at the mailbox at Migadu |
| **may or may not have been added** | The answer was lost on the way | Look for it in the list. If it is not there, press again |

Only a superuser can do it, with the password step, as themselves (not while
viewing as someone else), ten times in five minutes at most. Every try that gets
that far is in the admin audit log, refused ones too. One turned away before that
(not a superuser, viewing as someone else, an address that is not one, too many
tries) is not; a missing password step is logged as it is everywhere.

### Create a mailbox

For an address that does not exist yet. **Create a mailbox**, at the top of the
section or in a domain's own part of it, makes the mailbox at Migadu and brings it
into YisraCase in one press. It is there when Migadu lists at least one active
domain.

**It cannot be undone from YisraCase.** A mailbox created here stays at Migadu;
YisraCase never deletes one.

1. Choose the **domain** and type the **name before the @**. The whole address is
   shown as you type. **Mailbox name** is what people see; left empty, the part
   before the @ is used.
2. Leave the **password** alone, or type one:
   - **Left alone**, the mailbox gets a password nobody knows, you included.
     YisraCase does not need it. If someone is to read the mailbox on a phone or in
     a mail program, set one afterwards with
     [Change password…](#changing-a-mailboxs-password), under **Edit** on its row.
   - **Type a password instead** shows one field: 8 to 128 characters (12 or more is
     safer), no space at the start or the end. YisraCase does not keep it and cannot
     show it again, so write it down where you keep passwords. After a press that
     failed, type it again: a field left empty means a password nobody knows.
3. Read **What will happen**, press **Create mailbox** and give your password when
   asked. It can take two or three minutes: Migadu sometimes refuses a new login's
   sign-in to send at first, and then YisraCase tries it again for up to a minute. Closing the page
   does not stop it.

**What you get:** the mailbox at Migadu; a separate login there for YisraCase,
tested; the mailbox in the list, active, with **Ingest enabled** off; and a sender
for the address, linked, so the mailbox can send from Comms. Nobody is given access:
until you use **Access** on its row, only superusers and staff with the `attorney`
role see it.

**If a sender has the address already**, none is made; what happens to it is
the same as for [an added mailbox](#add-to-yisracase).

The [two lasting effects](#add-to-yisracase) of adding a mailbox hold here too. The
dialog names the first mailbox at a domain; it cannot tell whether the address is a
contact's email, so it always says what follows if it is. Look the address up in
Contacts if you are not sure.

**What the answer means**

| It says | What it means | What to do |
|---|---|---|
| **was created and is in YisraCase** | All of it is done. The lines under it say what, a sender that was there already included | **Read its mail** and **Give people access**, [in the answer](#add-to-yisracase) or later on its row |
| **was not created** | Nothing was made. The reason is at the top: the address is a mailbox, an extra login or an alias at Migadu, the domain is not active there, or Migadu refused it without saying why. It also says this when the address is already in YisraCase, or is being added right now | Correct it and press again; an address that is a mailbox there already is brought in with **Add to YisraCase**; one already in YisraCase needs nothing, and one being added right now needs a minute and a reload |
| **was not created, as far as YisraCase can see** | Migadu did not confirm it and does not list it, or something failed before anything was made (Migadu refusing YisraCase's own credential is one such failure) | Press again, unless the reason at the top says what to put right first, such as the credential in Connections |
| **was created, but not added to YisraCase** | It exists at Migadu; a later step failed. **Done** and **Not done** say which | Press **Finish adding it** in the answer. It does what **Add to YisraCase** does and never creates the mailbox again; the sender is made or linked with it. If you closed the answer, press **Add to YisraCase** beside the mailbox in its domain |
| **was created, and may or may not be in YisraCase** | It exists at Migadu; the last step got no answer | Look for it in the list. If it is not there, **Add to YisraCase** |
| **may or may not have been created** | The answer was lost on the way | Look for it in the list, then under its domain. If it is in neither, press again |

"Migadu did not confirm the create, but lists it now" in the answer means YisraCase
took it as the one it asked for. If somebody else made the same address at Migadu in
that moment, the password may be theirs.

Pressing again is always safe: the mailbox is never created twice. A name that starts
with `yc-` is refused, because YisraCase names its own logins that way. Who can do
it, the ten times in five minutes and the audit log are as for **Add to YisraCase**;
the two are counted apart, and the log never has the password.

### When something goes wrong there

Nobody has to open the section to find out. Every 6 hours YisraCase looks at
Migadu by itself and opens a [system alert](04-system-alerts.md) (source
`mail_provider`) when it finds one of these:

| Alert | What it means | What to do |
|---|---|---|
| **DNS checks failing** | Migadu's check of a domain's DNS records does not pass. Mail to or from that domain may be lost or marked as spam | Correct the named records where the domain's DNS is kept |
| **Forward was never confirmed** | The person a mailbox forwards to has not accepted within 3 days, so nothing is passed on to them | Ask them to use the link in Migadu's message, have it sent again at Migadu, or remove the forward |
| **Forward is blocked** | Migadu has stopped a forward | Remove or replace it at Migadu |
| **YisraCase cannot read this mailbox** | A mailbox YisraCase is set to read is no mailbox at Migadu (an alias with its address does not count), is not active there, or may not be read over IMAP there | Put it right at Migadu, or untick **Ingest enabled** here |
| **Takes no mail for this mailbox** | Migadu is set to take no mail for a mailbox YisraCase is set to read, so new mail to it does not arrive. It may have been brought back without receiving mail again | Press **Show** on its domain, then **Receive mail again** on its row; or retire it, or untick **Ingest enabled** |
| **Not checked since…** | YisraCase could not check that domain at Migadu four times in a row (about a day), so trouble there would not be reported. The alert says which part could not be read | Open the domain in this section to see whether it can be read now. If it goes on, tell whoever looks after YisraCase |
| **No longer accepts YisraCase's credential** | The key was withdrawn, or the chosen credential is gone or not allowed for Migadu's address. Nothing at Migadu is watched until it works | Check the credential in Connections |

The first two start as a warning, which sends no email of its own, and become an
error if the next look finds them again. "Not checked since" is a warning and stays
one. The others are errors at once. **An
alert closes by itself** when a later look finds the trouble gone, so it can
stay up to 6 hours after the repair. The "cannot read" and "takes no mail"
alerts also close when YisraCase no longer reads the mailbox.

What Migadu did not say changes nothing: when it cannot be reached, or its
answer for a domain cannot be read or has something left out, that domain's
alerts stay as they are and no new one opens, except "Not checked since" when it
goes on. Two kinds of alert can therefore stay open until someone resolves them
by hand:

- **DNS checks failing**, when Migadu no longer reports the check that failed.
  The alert closes when that check is seen to pass, not when it is gone from
  Migadu's answer.
- The DNS, forward and "Not checked since" alerts of a domain Migadu no longer
  lists. Resolve them once the domain is meant to be gone.

A forward's "never confirmed" alert closes when the forward is confirmed,
switched off or removed. A mailbox whose name Migadu cannot be asked about (one
with a `%` in it, say) is left out; the rest of its domain is checked.

New alerts go out with the digest of the next sweep, about 15 minutes later. An
open error is emailed again only when it gets worse: another DNS check fails, or
a forward that was waiting is now blocked. One you acknowledged stays
acknowledged and is not emailed again, even when it gets worse; its text on the
System Alerts page still says what is wrong now.

How much mail is sent or stored is not watched.

**To switch it off:** YisraCase Config → System → Integrations → **Mail provider
watch** = 0. Without a **Mail provider credential** there is no watch at all.
Either way, alerts already open stay open until someone resolves them.

## Folders

Every folder listed is polled and **stored in full**. **Emit to rules**
additionally feeds that folder's **new** mail into the email-ingest rules
pipeline (court mail, case linking, the log). New mailboxes start with
`INBOX` emitting. Folder names are the server's exact names — Sent differs by
host (SiteGround: `INBOX.Sent`, Gmail: `[Gmail]/Sent Mail`) — normally added
without Emit to rules. A misspelt folder shows up as a polling error (below).
Untick **Ingest enabled** to stop polling a box entirely.

- **The first poll stores history but never emits it.** Mail already in a
  folder when YisraCase first reads it is stored (newest first, a few hundred
  messages per run, after new mail) but never fed to rules — replaying months
  of court or e-sign mail into rules would re-fire every one of them. Emit to
  rules means "mail that arrives from now on".
- **Store history** (ticked by default) decides whether that first poll
  stores the folder's existing mail at all. Untick it for very large folders
  (the firm's Google inbox holds over 60,000 messages — copying them would
  run into Gmail's daily download limit and swell the database): only mail
  arriving after the first read is stored. It is decided at that first read;
  ticking it later does not go back for the old mail.
- **One email reaching YisraCase through two mailboxes is logged once** —
  a forward from one box into another, a To: and a Cc:, a court notice
  delivered to two of the firm's addresses. Every mailbox feeds rules as the
  same source (`mailbox-imap`) and a repeat is recognised by its
  **Message-ID and subject**: the same Message-ID with the same subject
  (spacing and capitals aside) is the same email, so it is logged and fed to
  rules once, and every stored copy links to that one log entry. This holds
  only while the Message-ID survives the path — a forward that re-sends the
  mail as a NEW message (Gmail's Forward button, an Outlook forward) gets a
  new Message-ID and is a second email; a server-side forward or redirect
  keeps it.
- **The same Message-ID with a DIFFERENT subject is a different email.**
  The court's *"Docket Entry #N has been updated"* notice reuses the
  Message-ID of the notice it corrects (one said *PLEASE DISREGARD, ENTERED
  IN ERROR*), so it is stored, logged and fed to rules on its own. A path
  that rewrites subjects (a mailing-list tag, a spam marker) therefore logs
  that email twice — a repeat is never silently dropped.
- **Never tick Emit to rules on a box whose mail also reaches YisraCase
  through another source** (an HTTP ingest adapter, or a mailbox emitting
  under an override — next section). The pipeline only recognises a repeat
  **within one source**, so each message would be logged twice and every rule
  would fire twice. Store-only (Emit unticked) is always safe.
- **Drafts are never copied** — not stored, not fed to rules — in any folder.
  They are unsent, and Gmail saves a new copy of a draft every few seconds
  while you type. The message you finally send is copied normally.
- **Google mailboxes: poll `[Gmail]/All Mail` and nothing else.** Google
  shows each label as its own folder, so the same email sits in several;
  All Mail holds every email once — received, sent, and whatever your filters
  file away under labels. Never list All Mail **together with** other
  folders: every labelled email would be stored twice (the superuser folder
  listing warns about it).

## The Google inbox, and emitting as another source

Every mailbox feeds rules as the `mailbox-imap` source, identified by each
message's Message-ID (above) — the Google inbox (stuart@4lsg.com) too, since
the **dedup-A switch** (a superuser console step, 2026-11-20). Before it, that
box emitted as **`gmail-firm` (provider id)**, keyed by Google's own message
id, to match the Apps Script ingest that fed the same mail until it was
retired on 2026-11-06. Keyed that way it logged a court notice delivered to
two of the firm's addresses twice, and could never recognise a copy arriving
through another mailbox; on `mailbox-imap` it does.

- The switch, its undo and a follow-up check are console snippets a
  superuser pastes into the main YisraCase window — each checks the box's
  state first, refuses if an ingest run is mid-way or a message is still
  being fed to rules, and ends on one **GO** / **NO-GO** line. The undo puts
  the box back on `gmail-firm` (provider id); mail logged in between stays
  where it is, and an email whose copies arrive in the minute of a switch can
  be logged twice. Do **not** turn the `gmail-firm` source off while the box
  might be rolled back onto it.
- **Emitting as another source** stays possible: a box can be set to emit
  under any active `email_ingest_sources` row, keyed by Message-ID or by the
  provider's own id. It is a console step, not a form field, because it is
  only safe after a live check; the mailbox list shows it read-only
  (*emits as gmail-firm (provider id)*). A provider-keyed box stores, but
  never feeds to rules, a message that arrives without a provider id (a
  warning is recorded) — it is never fed under a different id.
- The Google inbox reads **All Mail only**, so its **sent** mail feeds rules
  and the log too (replies to clients land on their timelines); firm-to-firm
  mail is skipped as usual.
- In the **Comms hub**, that mailbox reads like Gmail: its Inbox is what
  Google had in the Inbox when each email arrived, its sent mail is tagged
  **Sent**, and mail Google filed away or archived is tagged **Archived** and
  shows under **All folders** only (Google labels, below).
- Superusers can list a mailbox's folders from the console
  (`GET /api/mailboxes/<id>/folders`): exact folder names, message counts,
  whether each configured folder exists, whether it is All Mail (with a
  warning when All Mail is listed alongside other folders), and whether the
  server hands out Google ids.

## Google labels

All Mail is one folder, so Comms tells a Google mailbox's Inbox, Sent and
archived mail apart by **Google's labels**, which YisraCase records with each
email when it is stored. They are a **snapshot**: archiving or re-labelling an
email in Gmail afterwards does not move it in Comms (a later slice keeps them
in sync). Other mailboxes go by their folders, as before.

Emails stored before labels were recorded (and any time you want them
refreshed) get them from the superuser console — one call per batch of up to
1,000, repeated until it says `done`:

```js
const ID = 2; // the Google mailbox
let after = 0, r = null;
do {
  try {
    r = await apiSend(`/api/mailboxes/${ID}/labels/snapshot`, 'POST', { after_uid: after, limit: 500 });
  } catch (e) {
    if (e.status === 409 && e.body && e.body.retry) { await new Promise((ok) => setTimeout(ok, 30000)); continue; }
    throw e; // anything else: stop and read it
  }
  console.log(r.scanned, 'checked,', r.updated, 'labelled', r.done ? '(done)' : '');
  after = r.next_after_uid;
} while (!r || !r.done);
```

It only reads labels from Google and writes them onto stored emails: nothing
is re-ingested, nothing reaches rules, the sync's bookmarks are untouched.
While the 5-minute sync is running it answers **409** and the loop above waits
and retries; a sync that starts during a call (a few seconds each) skips that
turn and the next one catches up. Only a folder the mailbox currently polls
can be labelled; on a non-Google mailbox it answers `labels_supported: false`
and changes nothing.

## Attachments

Attachments are **not copied** into YisraCase: the message's text and the
list of its attachments are stored, and an attachment is fetched from the
mail server when someone opens it (anyone with **Read** on the box).

- If the message was deleted on the server (webmail, Outlook), its
  attachments are gone from YisraCase too.
- PDFs and images open in the browser; anything else (including HTML and SVG
  attachments) downloads as a file.
- "This mailbox is re-syncing" means the server renumbered the folder (a host
  move does this). The next poll re-matches stored mail by Message-ID; try
  again in a few minutes.

## When polling fails

Each folder keeps its own record (`ingest_state` on the mailbox row): the
last error, how many runs in a row have failed, and since when. The streak
clears itself on the next good run. One alert per streak, naming the box and
folder:

- a folder that **feeds rules** (emit to rules on, under an active source):
  an **error** once it has been failing for **10 minutes** (and at least 3
  runs in a row) — it emails IT, because while it fails its mail reaches no
  rule from YisraCase;
- a **store-only** folder, or the history backfill: a **warning** after
  **20 minutes** (and at least 5 runs) — warnings ride the alert digest and
  do not email on their own.

A short blip — a few failed polls that then recover — alerts no one. Pressing
**Refresh** in Comms during an outage doesn't make the alert come sooner.

A **full connection cap** waits longer: **30 minutes** for either kind of
folder. Mail servers limit how many IMAP connections one account may hold at
once (Gmail about 15, shared by every phone, desktop mail app and service on
that account). When the limit is full the server refuses the login — the
error reads `IMAP CONNECTION_LIMIT: … Too many simultaneous connections`. The
password is fine and YisraCase is not the one holding the connections (it uses
one at a time); it clears by itself as other apps let go, and the next good
poll picks up everything it missed. If it does alert, look at what is signed
in to that account (an Outlook or Apple Mail set up for IMAP opens several).
If the error changes to something else partway through, the normal 10/20
minutes apply again.

Usual causes: a changed password (re-enter the secret, or on a Migadu box give
YisraCase [its own login](#yisracases-own-login)), a misspelt folder, or
the mail server down. An `INCOMPLETE_FETCH` error is usually harmless: the
server answered a message with flag updates instead of its contents (someone
was reading it at that moment), nothing was stored, and the next run fetches
it again.

### Quarantined messages

A failure that belongs to ONE message — the ingest pipeline refusing it, or
the server never sending it — would hold its folder: nothing after it is
stored or emitted. So once the **same message has failed every run for 10
minutes** (and at least 3 runs), YisraCase **quarantines** it: skips it for good and moves on, and records one
**error** alert, *Mailbox ingest skipped a message*, naming the box, the
folder, the message's UID and — when it got that far — its Message-ID. An
outage (the mail server, the network or the database going away) never
quarantines anything: those failures don't belong to a message.

If a **second** message in the same folder fails the same way within a day,
it is **held, not quarantined**: a fault that hits message after message is
YisraCase's, not the mail's, and skipping each in turn would lose mail every
10 minutes. The folder waits, and its failing-folder error alert says *held,
not quarantined*. That needs IT straight away.

A quarantined message's trip through the rules never completed: it may be
missing from the case log, and its automations (court, Clio, the docs@
digest) may not have run. To handle one:

1. Find it in the mailbox. For the Google inbox, search Gmail for
   `rfc822msgid:<the Message-ID from the alert>`. If it was stored before it
   failed it also shows in Comms.
2. Check the case log. If it isn't there, **Link to case** in Comms puts it on
   a case's log (or log it by hand).
3. Do by hand whatever else its rules should have done and didn't (a forward,
   a court or Clio step).
4. Send IT the alert: the failure is a bug (its last error names it), and
   there is no re-emit button yet.

The folder's record keeps its last 20 quarantined messages
(`ingest_state.<folder>.quarantined`).

**Emergency stop for rules:** setting the `mailbox-imap` row in
`email_ingest_sources` to inactive stops every mailbox emitting under it (all
of them, unless one emits under an override) on the next run. Mail is still stored; mail stored while it is off is never emitted
afterwards.

## Access

Click **Access** on a row. Each person gets any mix of:

| Flag | Means |
|---|---|
| **Read** | sees the box's mail in Comms |
| **Send** | can write and reply as the box in Comms, and send from its address everywhere else a person sends email: a contact's **Communicate** tab, the case **Sending Forms**, an operational **campaign**, a live workflow step test, and as the **Default Email** in Settings |
| **Manage** | can grant and revoke access on this box, rename it, change its colour and change its password |

- Ticks **save immediately**. A person's grant keeps at least one tick — use
  **Remove** to take access away entirely.
- Taking away **your own Manage** asks first: you cannot give it back to yourself.
  A superuser is not asked, because they keep access without it.
- **Everyone (all staff)**, above the list of people, opens the box to the whole
  office: every staff member, now and in future, gets what is ticked there. Use it
  for a shared office mailbox, so a new person needs no setting up; leave it
  unticked on a personal one. It has **Read** and **Send** only — Manage is always
  given by name. Untick both to take it away.
  - It adds to what people have by name and never takes from it: someone with only
    Read by name can also send while Everyone has Send. To keep one person out,
    untick Everyone and give the others access by name.
  - A disabled login gets nothing through it.
  - In the mailbox list, **Grants** counts the people; *+ everyone* beside the
    number says the box is open to all staff.
- **Superusers need no grant** — they see every mailbox.
- **Attorneys read every mailbox without a grant** (the `attorney` role in
  Users — Stuart). Read only: sending or managing a box still needs the tick
  — Stuart sends only from the boxes he has **Send** on.
  The role is checked on every request, so removing it takes effect at once.
- **Automations need no grant**: workflow and sequence sends are not checked
  against mailbox access (and the automations user cannot hold one). A campaign is
  checked when a person creates or resumes it, not at each send.
- **An address no mailbox has is open to every staff member**: a sender on
  Admin → Channels → Senders that is neither linked to a mailbox nor has a
  mailbox's address. Once a mailbox has it — even one that is switched off — a
  person needs **Send** on that mailbox. When a mailbox and its send-as addresses
  share a sender, Send on the send-as address does not give the main address.
- A **Manage** holder who is not a superuser may change who has access to that
  box, its display name, its colour and
  [the mailbox's password](#changing-a-mailboxs-password) — nothing else; host,
  login, secret, send credential, folders, Retire and Bring back stay superuser-only. Their
  screen for the grants and the password is **Settings → Manage access** (More → Settings): one card per box
  or line they manage, with the same ticks (Everyone included), **Remove** and an **Add** row
  (active staff not already on it). It needs no elevation — a Manage grant is
  the authority, not a superuser bypass. Once you take away your own
  Manage, the card disappears. The display name and colour have no screen for
  them yet: the server allows the change, but the Mailboxes tile is
  superuser-only.
- Everyone sees what they hold in **Settings → My access**: each mailbox and
  line with Read / Send / Manage, *via role (attorney)* where the attorney
  role — not a grant — gives the read, and *through Everyone* where they have it
  because it is open to all staff.

Every change — mailbox or grant — is recorded in `admin_audit_log` under the
tool `mailboxes`.

## Reading mail — Comms

**Where:** **Comms** in the sidebar (and on Home), with the unread count of
your mailboxes and lines on it. Everyone sees it; with nothing shared, the Email and Phone tabs each say
so and who to ask. It piloted under
Admin → Comms. It shows the mail of every box you can read in one list; the
**Phone** tab shows texts and calls on the firm's phone lines ([Phone lines —
Comms](#phone-lines--comms), below).

- **The list** is the Inbox of every box you can read, newest first, with
  the box shown when you can read more than one. **One row per email:** the
  same email stored in two of your boxes shows once, with a small tag for
  each box it sits in (the box's display name, or the part before the @),
  and the unread counts on the tab and the sidebar count emails the same
  way. Mail arrives with the
  5-minute check; **Refresh** (the circular arrow) re-reads the list and also
  checks the mail servers right away (at most once every 30 seconds for the
  whole office), so new mail shows within moments. The grey line above the
  list says when the servers were last checked ("Checked 3 min ago" — the
  oldest among the boxes shown); a box that has not been checked for a
  while, or whose checks are failing, gets a small warning tag there (IT
  sees the error itself in the tag's tooltip). For the Google mailbox the
  Inbox comes from Google's labels (above); an email that is not in the Inbox
  carries a small tag saying where it is — **Sent**, **Archived**, or the
  folder name. Each mailbox has its own
  colour (the stripe on the left of a message and the dot on its mailbox
  tag), the same for everyone — chosen in Admin → Channels (Colour, above).
  Narrow it with the **mailbox picker** (tick
  any combination of boxes — say shoshana@ and billing@ together — or click a
  box's name to read just that one; click that name again for every box), the
  search (words in the email — subject or body, every word you type as the
  start of a word in it, two-letter words and "the"-type words aside — or
  part of the sender address or subject; type **from:court.gov** in it to
  keep one sender domain), and
  the filter buttons (a pressed button is on): **Inbox** / **Sent** / **All
  folders** (one at a time — **Sent** is the mail the boxes sent: Google's
  Sent label, or a polled Sent folder; **All folders** is everything; a
  message a mailbox sent shows who it went to, "To: …"),
  **Any** / **On a case** / **Not on a case** (one at a time),
  **Unread**, **Client mail**, **Has files**, **Not filed**, **Tag…** (one tag:
  **Tags**, below). On a phone the filters sit
  behind a **Filters** button (it shows how many are on); search and the
  menus stay put.
- **On a wide screen** your saved views and the mailboxes sit in a column
  on the left instead of the two menus: click a view (or **All mail** — every
  box, no filters) to show it; tick mailboxes to combine them, or click a
  box's name to read just that one (its name again brings every box back). Each box shows
  its unread count, and a **read-only** tag when you cannot send as it; each view
  shows how many unread Inbox messages it holds under its own filters (the
  same count appears in the view menu; a view of **Sent** shows none — sent
  mail is never unread). When the screen no longer matches
  the view you picked, **Unsaved changes** offers **Save as view** or
  **Update** that view; **Manage** renames, deletes or sets the default.
  **«** hides the column (the menus come back above the list, and the
  conversation gets the room); the column button next to the menus brings it
  back, and your browser remembers which you chose. The Email tab shows your
  unread total. **×** at the top right of an open conversation closes it (a
  reply you started comes back when you reopen it, while the page stays open); on a phone, **←** goes back to the
  list.
  - **Client mail** keeps mail to or from a client — someone who is Primary or
    Secondary on a case — by its sender or one of its first five recipients
    (To, then Cc). The firm's own addresses never count, even when a staff
    member is set up as a client on a test case, and neither do the firm's
    mailboxes. An attorney or trustee on a case is not a client of it.
  - **Has files** keeps mail with a real attachment — what the paperclip
    counts; a signature logo drawn inside the message is not a file.
  - **Not filed** keeps mail with a real attachment none of which has been
    filed yet — not by docs@ and not with **File attachments** (below), from
    this copy of the email or any other copy in another box. **Client mail** +
    **Not filed**, saved as a view, is the "documents clients sent that nobody
    has filed yet" queue.
  - **Not on a case** is mail not yet on any case's log.
- **Read / unread is shared.** A message somebody has opened is read for
  everyone who can open that mailbox, and any of them can put it back with
  **Mark unread**. An unread message stands out in the
  list: a blue dot, bold sender, subject and date, on a white row (the lighter
  row in the dark theme); read ones are plain, on the page's grey. Opening a
  conversation marks it read. Under a read message's header, **Read by SS** and a
  time says who last marked it read: opening it while it is unread does that,
  opening it once it is read does not (rest on it for the full name; somebody
  whose user was deleted leaves only the time). What a colleague does shows on your page at
  the next refresh of the list, or when you open the conversation. An email that
  came to two mailboxes is one row for somebody who reads both, and opening it
  marks it read in both; somebody who reads one of them leaves the other
  mailbox's copy as it was. In the conversation, messages that were unread when you opened it keep a
  **New** tag (and a blue left edge), so you can still see what arrived since
  you last looked; **Mark unread** / **Mark read** in a message's **⋯** menu
  switches it (the tag then says **Unread**). A Casey card that runs one of
  these routes — and **Mark read**, **Mark unread**, a case link, an **Unlink** or a
  **Mark all read** made on another Comms page or a Comms tab in this browser
  — updates an open Comms page without a reload (a Mark all read made
  elsewhere re-reads the list and the counts; messages open in the
  conversation show their new state when you open it again).
  YisraCase never marks anything read on the mail server, so Outlook and
  webmail are unaffected. **Mark all read** clears exactly what the list
  shows — the ticked boxes and the filters on screen, including pages not
  loaded yet — for everyone who can open those mailboxes, not only you; the
  question it asks first names them, and for a send-as address the mailbox its mail is in (there is no undo).
- **Conversations** gather every message with the same thread across all the
  boxes you can read. The same email in two boxes appears once. A very long
  conversation shows its latest 100 messages. Each message's header is one
  line — who, when, a paperclip count, **Reply** / **Reply all** and the
  **⋯** menu (Mark read / unread, Plain text / Formatted, Taller, **Task**,
  and Always show images where it applies); the small chevron beside them
  opens the full addresses and which of your boxes hold the message.
- **Under the header, one line says where the email stands with the log** —
  and it is where you act on that:
  - *On the log of 26-41823 · Change · Unlink* — it is on that case's log.
    **Change** moves it to another case; **Unlink** takes it off the case
    after a confirm in the line itself (*Take it off 26-41823? The entry stays
    on the firm log.* — Yes, unlink / Keep). The log entry is not deleted: it
    stays on the firm log under the other party and in that person's
    Communications tab; only the case's Comms and Log tabs stop listing it.
    If it was already taken off — by someone else, or an Ask Casey card — the
    line says so instead;
  - *On the firm log, not on a case · Link to case*;
  - *Still syncing; its log entry is on the way* — the 5-minute sync has it
    and the log entry follows;
  - *Not on the log: mail between firm addresses is skipped / a suppression
    rule skipped it / the mail rules failed on it / this mailbox only stores
    mail*, or *Older mail, stored before YisraCase read this mailbox* — each
    with **Link to case** to put it on a case now.
  When a colleague sent the email from YisraCase, the same line says
  **· Sent by <name> via YisraCase** — on a shared box you can finally see
  who replied. A reply sent with a **Case** picked (below) shows *Linking to
  26-41823…* until its copy arrives, and says so if the link failed.
- **Images are hidden** until you click **Show**: a remote image tells
  the sender that you opened the message. Message content is displayed
  boxed off from YisraCase — scripts and forms in an email never run, and
  links open in a new tab. **Always for this sender** remembers that
  sender for you (only you): their mail then opens with images shown, and
  **Stop** on that line hides them again. It trusts the exact address, not
  the whole domain; a fake From line borrowing that address could learn you
  opened it, nothing more.
- **Attachments** show as a paperclip and count on the message in the list
  and on its header in the conversation, and as one row of compact chips
  under it. Clicking the name of a PDF or a picture opens it in a viewer
  (**New tab** there opens a PDF full size; some phones cannot show a PDF
  inside a page, so use New tab or Download); clicking any other file's name
  downloads it. On every chip
  the arrow downloads, and the folder button **files it to a case** — **File
  attachments** (below) with just that file ticked; the viewer's **Save to
  case** does the same. A file already filed carries a green **Filed** tag
  (hover it: which case, and where in Dropbox). Every file comes from the
  mail server when you click it (see Attachments above). Only an image drawn
  inside the message itself (a signature logo) is not listed — it appears
  when you click **Show**.
- **File attachments** puts an email's files into a case's Dropbox folder the
  way docs@ does — `Client Uploads/Emailed YYMMDD` (the email's date), each
  file registered on the case's Documents tab and recorded as filed, so it is
  never filed twice. It works in **every mailbox you can read**: anyone who
  can read the email can file its files. Open it from **File to case…** under
  a message's attachments, from a file's folder button, from **File the
  attachments of its N emails…** at the top of a conversation, or for many
  emails at once from the list: **Select** (☑ Select in the list's top bar,
  beside Filters — just the ☑ on a phone, or when the views and mailboxes
  column is hidden) — a click then
  ticks an email instead of opening it; **All shown** ticks the whole list,
  **Same sender** ticks every shown email from the ticked emails' senders
  (a client who sent ten separate emails: tick one, Same sender, File
  attachments); at most 50 at a time; **Done** (or ☑ again) leaves Select.
  - **The case** is suggested when every email belongs to the same one (the
    docs@ rules: the case the email names, else the sender's open case). Else
    pick one of the suggested cases or **Search cases…**; **Change** picks
    another. When an email's own case is a different one, the email says so
    — check before you file. An email from a stranger — an Adobe Sign notice,
    say — offers the cases of the clients whose first and last name are in
    its subject ("Suggested because the subject names Michele Boren"); it
    never picks one for you, and never offers the firm's own people.
  - **Folder** — **Client Uploads / Emailed** (the email's date) is the
    default, right for what a client sends. For anything else (a signed
    agreement, discovery, a court paper) pick **Another folder in the case
    folder**: the case folder's folders are listed — pick one, or type a new
    one (it is created). The name is used exactly as written — a space at the
    start of a folder name (how the firm sorts its folders) counts. A move
    (below) goes to the same folder. The default uses the case's own folder
    when it has one by that name with different spacing or capitals (a case
    with " Client Uploads" gets its files there, not in a second folder) —
    docs@ does the same.
  - Every case shown — the suggestions, the case search, the chosen case —
    gives its subtype (Chapter 7, Adversary Proceeding…), so one client's
    cases are told apart.
  - **Each file has a tick box.** Documents (PDF, Word, Excel, pictures, text)
    start ticked. Other types — a zip, a forwarded email — start unticked:
    tick them if they belong. Never filed, whatever you tick: the firm's
    blocked types (programs, scripts, installers — Config), signature images
    drawn in the email, and files over about 40 MB (for those, **Upload … to
    the case's folder directly** still copies the file into the case folder,
    but it is not recorded as filed). A file the case already has — same name,
    same size, filed before or earlier in your selection — starts unticked and
    says **Already in this case**. A file already filed says where.
  - **Move** — an email docs@ filed to **Unsorted** (no case could be chosen)
    offers to move those files into the case you picked, ticked; one filed to
    a *different* case is offered too, unticked.
  - **Link each email to the case** (on by default) puts each email on the
    case's log, like **Link to case**.
  - **Send <name> the review notice** (on by default): the reviewer set in
    Config (**Emailed documents review**) gets one email listing what was
    filed, by whom, with links — one email per sender. When you are the
    reviewer, none is sent.
  - Some files ask for a **second confirmation** before they are filed —
    types off the usual document list, and large files (over 15 MB unless
    Config says otherwise). File shows them and asks **Yes, file them**.
  - Filing goes one email at a time, each with its own result line ("Filed 2
    files · linked to the case"); while it runs, the email being filed spins
    and the button counts ("Filing 1 of 3…"); one email failing stops nothing
    else. The
    summary says what landed; to retry a failed email, open File attachments
    again — what landed already shows as filed. Closing the window refreshes
    the list and the conversation.
- **Task** (in the ⋯ menu, and its own button on a wide screen) turns the
  email into a task: the title and description start from the email, the
  task is yours unless you assign it, due today (**+1 business day** moves
  it past a weekend), and **Link** offers the email's case, the
  conversation's client cases and contacts, or none. **Open tasks** on the
  confirmation jumps to the Tasks tab. **Link** also offers **This email**
  (the task then opens this message from the Tasks page); it is the default
  when the email is on no case. **Assign to** lists active staff only.
  Whatever the link is, the task is **shown on the email it was made from**,
  under the line that says where the email stands with the log: its title,
  whose it is, and where it stands (**Open**, **Due today**, **Overdue**, a
  due date, **Done**). Everyone who can open the email sees it, so two people do
  not make the same task; with a copy in another mailbox, it shows there too.
  Click the title to open the task. Three are shown, open ones first; **Show N
  more** lists the rest. A deleted task is not shown. In the list, a small
  checklist icon marks an email with tasks — blue while one is open, grey when
  all are finished. When the email already has an open task, the window says
  **Already has: …** and still lets you make another. A colleague's change to
  a task shows the next time you open the email.
- **Tags** are short coloured labels on a **conversation** ("Urgent",
  "Waiting on client"): a tag put on one message is on all of them, and a
  later reply has it too. They are **shared**: everyone who can read the
  conversation sees its tags and who put each one on, and any of them can add
  one or take one off, whoever added it. Two mailboxes that hold the same
  conversation show the same tags.
  - **Tags…**, above the open conversation, opens the firm's list of tags.
    Tick one to put it on, untick it to take it off; each tick is saved at
    once. Below the list, **Last changes** says who added and removed what.
  - **New tag…**, in the same window, adds a tag to the firm's list: a name
    (up to 30 characters) and one of nine colours. It is for everyone to use,
    so look for an existing one first; two tags cannot differ only in capital
    letters or accents. A name is plain text: letters of any alphabet,
    digits, punctuation and signs such as # & $ % § are fine; emoji and
    picture symbols (also ©, ® and ™) are refused.
    The list holds 300 tags. A tag cannot be renamed, recoloured or deleted
    yet. Typing in **Find a tag** never makes one.
  - In the list, a row shows its first two tags and **+N** for the rest
    (point at it to read their names).
  - **Tag…**, among the filters, narrows the list to one tag, together with
    any other filter; click it again to clear it. A saved view keeps it.
  - A tag another person changes shows when your list next refreshes or you
    open the conversation again.
  - A tag describes a conversation; it is **not approval of any message in
    it**. Mail from outside can join a conversation by its headers, and it is
    then shown under the same tags.
  - Tags are YisraCase's own: they are not Gmail's labels, and nothing is
    written to the mail provider. A conversation of texts and calls takes
    the same tags ([Phone lines — Comms](#phone-lines--comms), below); the
    **Communications** tab of a case or a contact does not show them.
- **In this conversation** (under the subject) starts as one line — the
  first person and their case, with **+N ▸** to open the full strip: every
  contact in the conversation — sender first — with the cases
  they are a client on, open ones first. Click a name to open the contact,
  a case to open the case, and the speech-bubbles icon beside a name
  (**All communications** on the full strip) to open that contact's
  **Communications** tab — every email, text and call with them in one feed.
  The firm's own addresses are never listed, and an
  attorney or trustee shows as a name without their cases.
- **Add to a client** (the dashed names on the same strip) lists the
  addresses in the conversation that no contact has yet — the first three,
  then **+N more**. No-reply and mailer-daemon style senders are left out.
  Clicking one opens the same **Attach email to contact** window as the
  Log's attach button: attach the address to an existing contact (the search
  starts with the name the email carried) or **Create new contact** with it
  (the name is filled in too). The **start date on contact** is filled in
  with the earliest the address was seen — its first email in the boxes you
  can read, or its first log entry, whichever is earlier — so its older mail
  and log entries count as that contact's; change it if you know better.
  Once attached, the name moves up to the contacts on the strip.
- **Link to case** puts the email on a case's log. If the email is already
  on the log (the old Gmail sync logs Stuart's inbox, for instance), that entry
  is linked — never a second copy. If it is not on the log yet (a box that
  does not emit to rules, Sent mail) it is added now, dated when it was sent.
  "Still being processed" means the 5-minute sync has not finished with that
  message; "arrived in the last few minutes" means another sync may still log
  it — both clear within about 10 minutes. **Unlink** (on the log line of an
  email that is on a case) is the reverse: the entry comes off the case and
  stays on the firm log.
- **Saved views** (the bookmark button) keep the ticked mailboxes plus the
  filters under a name; one can be your default. **Update** on a view
  replaces its mailboxes and filters with the ones on screen. A view only
  narrows what you can already read — if every box in it stops being shared
  with you, it shows nothing.

## Sending mail — Comms

**Who:** people with **Send** on a box (Access, above; by name or through
Everyone), and superusers — who
confirm their password first ([elevation](README.md)), as for the other
superuser changes. Comms shows **Compose** and the **Reply** buttons to
anyone who may send from at least one box.

- **Compose** (top of the left column on a wide screen, else in the bar
  above the list) writes a new email. **Reply** and **Reply all** sit on
  every message in a conversation; the reply opens at the end of the
  conversation.
- **From** lists the boxes you can send as, in their colours. A box that
  cannot send right now is greyed out with the reason — no send credential
  (read-only), switched off, a Pabbly sender, or a Google sender for a
  different address. A new email starts from the mailbox the list is
  showing: with one mailbox chosen, that one; with several, the first of
  them you can send from; with every mailbox shown, or none of the chosen
  ones able to send, the first in the list. Pick another under **From** at
  any time. A message you closed without sending keeps the **From** it had.
  A reply starts from the address the email was sent
  to — its **To**, then its **Cc** — when you may send as it (so mail to
  it@4lsg.com is answered from it@4lsg.com, not stuart@), else from the box
  the email sits in; a reply to mail your own box sent starts from the
  address it was sent from.
- **To / Cc / Bcc**: type an address, or part of a contact's name or email —
  matching contacts are offered with their cases — and press Enter, Tab or a
  comma; a pasted list is split for you. **At most 10 recipients** in all:
  Comms is for one-to-one mail, not bulk (that is what campaigns are for).
  **Reply** goes to the sender; **Reply all** also copies everyone else on
  the email except the box you send from. Replying to an email your own box
  sent — anything under **Sent**, automation emails included — goes to that
  email's recipients. Switching between Reply and Reply all keeps what you
  wrote.
- **Opted-out recipients.** Email sent here is never held up by an opt-out:
  an email opt-out ("No marketing email" on the contact) covers marketing mail
  only, and mail from Comms is not marketing (YisraMail, Oct 2026). Texts are
  different — see the Phone section below.
- **Subject** is "Re: …" on a reply. Changing it is allowed; YisraCase still
  keeps the reply in the original conversation (Gmail may show it as a new
  one).
- **Case** (optional) puts what you send on a case's log. A reply starts
  with the email's own case; otherwise it is empty, with one-click
  suggestions — the cases of contacts you pick as recipients, and on a
  reply the conversation's client cases too (a new message belongs to no
  conversation, so it never offers the cases of the email open behind it)
  — plus **Pick a case…** to search. It never picks
  one for you, and **Remove** sends without a link. An unknown case stops
  the send before anything goes out. The sent copy joins the case's log once
  the mail sync stores it (its log-status line shows *Linking to …* until
  then); for a SiteGround box whose Sent folder is not polled, the log entry
  is written at send time instead. If the link cannot be made, IT is
  alerted and the line on the sent copy says it failed — **Link to case**
  still works by hand.
- **The message** is plain text — a blank line starts a new paragraph.
  **Add signature** (ticked when the box has a signature of its own —
  Admin → Channels → Senders) adds it under your text. A reply quotes the
  original under your text; **Original message** → untick **Include it** to
  leave it out.
- **Files** attaches documents the firm already has on file — the Documents
  tab's registered files, not an upload from your computer. **Attach a
  document…** searches them by name; when the message has a **Case**, the
  picker opens on that case's files (untick *Only files of …* to search
  everything). Each attached file is a chip with its size and a **×**. Up to
  10 files, 15 MB each and 15 MB together; a file whose size is not known, or
  that has been deleted from storage, cannot be attached. The file itself is
  read from storage when the email goes out — if it cannot be read, nothing is
  sent and you are told which file. Anyone who may send may attach any
  registered document.
- **Send** sends straight away — there is no undo. While it says
  **Sending…** the window stays open; if the mail server refuses one of
  several recipients you are told which.
  **✕** (or Esc) closes the window and keeps what you wrote until the page
  is reloaded — nothing is saved on the server; **Discard** throws it away;
  leaving the page with unsent text asks first.
- **Send later** opens a date and time (firm time) under the buttons —
  **Schedule** books the email to go out then: at least two minutes from
  now, at most 30 days out. Everything is checked when you schedule
  (recipients, the box, the case, the files) and again when it goes out; the
  daily sending limit counts at send time. The email is sent as you, from the
  box you picked, exactly once — a hiccup on the server never sends it twice.
  Pick a time the firm is [closed](../03-YisraFlow/07-calendar-service.md) and it
  asks: **Send then** keeps that time, **Change the time** books nothing. If the
  day is closed only after you scheduled, the email waits until the firm reopens.
  **Scheduled (n)** — in the left column, and at the foot of the New message
  window — lists your own scheduled emails (nobody sees anyone else's, a
  superuser included): when, to whom, from which box, how many files, and
  for the last seven days what became of each. **Cancel** → **Yes, cancel
  it** stops one before it goes out; one that is going out right now, or
  already went, says so. There is no edit: cancel it and write it again. If a
  scheduled email cannot be sent — Send access on the box taken away, the
  box switched off, a file deleted since, the daily limit reached — it is not
  retried: you get an email about it (to your own address in YisraCase), IT
  gets an alert, and the list shows *Not sent* with the reason; send it again
  by hand once the problem is fixed. *Unknown — check Sent* means the server
  cannot tell whether it went: look in the box's Sent folder before sending
  it again.
- **Where it shows.** A sent email appears after the box's next check —
  about 2 minutes — under **Sent**, already marked read (if you also wrote to one
  of the office's mailboxes, the copy that arrives there is unread); an open
  conversation re-reads itself for a few minutes after you reply.
  - **The Google mailbox**: Google files the email in Sent itself and the
    poll of All Mail picks it up, exactly like mail sent from Gmail —
    including reaching the log the way Gmail's own sent mail does.
  - **Other mailboxes (SiteGround)**: YisraCase also saves a copy in the
    box's Sent folder, so Outlook and webmail show it. It appears in Comms
    only if that Sent folder is one of the box's polled folders (Folders,
    above). If the copy cannot be saved, the email still went out — you are
    told, and IT gets a warning. Like other Sent mail of these boxes it is
    not put on any log by itself — use **Link to case** on it.
- **Ask Casey** sends through this same path: a send card it proposes is
  this route, run by your click under your own send access — the content is
  shown open on the card with a warning, and the 10-recipient limit, the
  opt-out rules and the case-link behaviour above all apply (Ask Casey
  chapter). Email sent from here is never held up by an opt-out (see
  *Opted-out recipients* below); a **text** to an opted-out number — the
  Phone lines section — is named on the card before you approve, asks you
  first exactly as Send does, and the card records your acknowledgement.
- **Daily limit.** Each sending account (one Google account, or one SMTP
  login) may send a set number of emails in any 24 hours — counting
  automation emails through the same account, and attempts the provider
  refused: by default 1,500 for Google and 300 for SMTP, changed with the
  `mail_send_daily_budget` app setting (`{"gmail": n, "smtp": n}`). At the
  limit Comms refuses to send (nothing goes out), says so, and IT is
  emailed (the hourly alert digest; once a day per account). Automations
  are not stopped by it. Separately, more than 30 sends by one person within
  10 minutes are refused for a few minutes.
- Every send, refused send, failed send, scheduled send and cancellation is
  recorded in `admin_audit_log` under the tool `mail_send` — who, which box,
  how many recipients, which document ids; never the text, the addresses or
  the file names.

## Send-as addresses (one Google account, many addresses)

All the firm's 4lsg.com addresses — stuart@, it@, billing@, office@ and the
rest — are one Google account (Stuart's): mail to any of them lands in the
**Stuart — Workspace** box, and Google sends as any of them. To let someone
send as one of those addresses, give that address its **own box** — a
*send-only* box:

1. Admin → Channels → Senders: the address must already be a Google sender
   there (it@4lsg.com, billing@4lsg.com … are).
2. Admin → Channels → **Add** → pick **Send-as address of an existing
   box**: Address = that address (e.g. it@4lsg.com); **Of mailbox** =
   Stuart's box; **Gmail label** = the label the account's Gmail filter puts
   on this address's mail (exact spelling — `IT`, `Rena` …; one of the
   account's own labels — a system label such as `\Inbox` is refused); Send
   credential = that address's sender. The connection is copied from
   Stuart's box automatically; there is no password and no ingest to
   configure (the box never checks mail — it couldn't, two boxes may never
   both check one account).
3. **Access** → give **Send** to whoever may send as it, and **Read** to
   whoever should read its mail — both per address.

What that gives:

- The address appears under **From** for the people with Send on it, with
  its own name and signature from its sender row.
- **Reply** to mail sent to that address starts from it automatically —
  also mail one 4lsg.com address sent another: Stuart's note to it@,
  answered as it@, goes back to Stuart (not to it@ itself). Answered as
  stuart@, it is a follow-up to it@.
- A superuser can send as every box; Comms picks the address from the Send
  ticks they actually hold first.
- **From** lists real mailboxes first, then the send-as addresses, so a new
  email starts from a real mailbox.
- It is never checked for mail — its mail is in Stuart's box. The copy of
  what it sends lands there too (Google files it under Sent), already marked
  read. In Admin → Channels it shows as a **send-as** row
  naming its box and label; its own row carries no password or ingest. To
  point it at a different box, **Edit** it and choose another **Of
  mailbox** (its connection follows; mailboxes are never deleted, so this is
  the only way).
- It counts toward the same Google daily limit as every other 4lsg.com
  address.
- Being created as a send-as address is what makes it send-only — a plain
  box that merely has Ingest off and no password is just a paused box.
- **Reading IS per address**: **Read** on the send-as box shows, in Comms,
  exactly that address's slice of Stuart's box — mail addressed to it (From,
  To or Cc), plus mail the account's Gmail filter filed under its label
  (that is how Bcc'd and mailing-list mail is caught, so keep the filter and
  the box's **Gmail label** in step). The slice appears as its own mailbox
  in Comms — its own colour, its own unread count on the sidebar badge, its
  own **Sent** (mail *from* the address) and **Inbox** (everything else —
  including the firm's own mail *to* it, such as the automations@ digests,
  which Google files as sent mail of the account) — and attachments open
  from it like any other mail. Nothing else of Stuart's box is visible
  through it. Someone with Send but not Read still gets Comms and can write
  as the address, but sees no list.
- Someone who reads Stuart's box as well (an attorney, a superuser) sees the
  send-as address in Comms too, as a narrower view of mail they already
  have: its count shows on its own row, but the sidebar badge and **All
  mail** count Stuart's Inbox once and never add the address's slice on
  top.

### A send-as address on a mailbox that is not Google

The same kind of box works on an ordinary mail host — for example
fred@ as a second address of an office@ mailbox:

- **At the mail host**, make the address able to send and have its mail
  delivered into the mailbox. On Migadu that is an **identity** on the
  mailbox with **its own password** (the mailbox's password is refused for
  it, and the mailbox's login may not send as it).
- **Admin → Channels → Senders**: a sender for the address that signs in
  as the address itself, with that password.
- **Admin → Channels → Add → Send-as address of an existing box**: Of
  mailbox = the real mailbox; **Gmail label** blank; Send credential = the
  new sender.
- **The real mailbox must list its Sent folder under Folders** (Emit to
  rules unticked). YisraCase saves the copy of what the address sends into
  that mailbox's Sent folder, using the mailbox's own login; it shows under
  **Sent** only when the folder is read. A new mailbox reads `INBOX` only.

## The senders — Admin → Channels → Senders

A **sender** is one address YisraCase sends email from: its name, how it signs in
to send (an SMTP login, a Google credential, or Pabbly) and its signature. A
mailbox sends through one; other addresses are senders alone. Superusers. The list
opens without a password; everything pressed on a sender asks for it, and if you
cancel the prompt nothing is changed. Senders are listed in three groups:

| Group | What is in it |
|---|---|
| **Mailbox senders** | A mailbox sends through it, or has its address; the row names the mailbox. Staff need **Send** on the mailbox with the same address; when no mailbox has it, on a mailbox linked to the sender. "Has the same address, but is not linked to this sender": the mailbox itself sends through another sender, or has none and cannot send from Comms. To link them, press **Link it** on the mailbox's row |
| **Other senders** | No mailbox has it. Marked **open to all staff**: any staff member can send from it |
| **Marketing senders** | Marked Bulk: only campaigns send through it ([what Bulk does](../04-Integrations/01-connections.md#marketing-transport-smtp-senders-only)). **Held** says since when and why; while it is held, no marketing email goes out through it ([Transport hold](../01-YisraCase-overview/11-campaign-manager.md#transport-hold)) |

- **+ New sender** and **Edit** open the same form. The stored password is not shown;
  leave the box empty to keep it. **Show** displays it for 30 seconds and is recorded.
- **Owner** is the person who may edit the signature in their own Settings. It gives
  nobody the right to send.
- **Signature (HTML)** may hold text, links, web images, tables and formatting; anything
  else is refused with the reason and nothing is saved
  ([what is allowed](../05-Subsystems/15-firm-and-system-settings.md)).
- **Test** sends a real email from the address (not offered on a marketing sender).
- **Verify aliases** (Google senders) asks Google whether the account may send as the
  address. If it may not, Google sends the mail from the account's own address instead,
  without an error. Saving a Google sender checks this too, and says so only when
  something is wrong.
- **Delete** is refused while a mailbox sends through the sender; the message names the
  mailbox and what to do first. Campaigns, brands, settings and automation steps that
  name the address are not checked: they fail afterwards as an unknown sender.

## Phone lines — Comms

The **Phone** tab of Comms shows the texts and calls the phone system
recorded on each firm phone line you have access to — RingCentral and Quo
lines alike (design: `ref/MAILBOX_SYSTEM_DESIGN.md` §4.4, slice S-PH).

**Where:** Comms → **Phone**. It loads the first time you open it.

- **Lines.** On a wide screen the lines are listed on the left (with your
  access: **R** read · **S** send · **M** manage, and the number of
  unread conversations on the line); on a narrow one pick the
  line in the bar. Your last line is remembered in this browser.
- **Read / unread is shared**, as it is for Email: a conversation somebody
  has opened is read for everyone who can read that line, and any of them
  can put it back with **Mark unread** in the conversation's header. It is
  unread when it has an incoming text, or a missed or unanswered incoming
  call, newer than the last one read — an answered call, or anything the
  firm sent, never makes it unread. Unread rows stand out in the list (a
  blue dot, bold); opening one marks it read. The header of a conversation
  that is read says **Read by SS** and a time: who last marked it read, by
  opening it while it was unread or with Mark all read (rest on it for the full
  name; it shows nothing for what was already there when unread marks arrived
  on 2026-11-16). **Mark all read** (in the status line, when there is
  anything to clear) marks every conversation on the list's lines read, for
  everyone who can read them, the ones a search or the Texts view leaves out
  too — the one line, or every line you can read under **All numbers**; it
  asks first, naming the lines, and cannot be undone. What a colleague does
  shows on your page at the next refresh, or when you open the conversation.
  A Comms page open since before this change still says "for you", but its
  Mark all read already acts for everyone; reload it.
  The **Phone** tab shows the unread total of the lines you can read, each
  line its own, and the sidebar's Comms badge adds it to the unread mail. The
  badge counts numbers, not lines: a number that texted two of your lines is
  one unread conversation, unread until both are read. Somebody who reads
  only one of those lines clears only that one.
- **All numbers** (first in the list when you can read more than one line)
  shows every line at once: one row per number, tagged with the lines it
  used. Opening it shows its texts and calls on all of them together, each
  marked "via" its line; a reply has a **From** picker (it starts on the
  line of their latest text, if you can send from it). **Calls** shows every
  line's calls, each tagged with its line. Texts between two of the firm's
  own lines are left out of this list — open that line to see them.
- **Texts · All · Calls** — the toggle in the bar picks the list. **All**
  (the default) lists the line's conversations — one per number that
  texted or called the line (or was texted or called from it), newest
  activity first, the contact's name when the number belongs to a client on
  file (**Open contact** opens their file; **All communications** opens
  their Communications tab — email, texts and calls together). A row whose latest event was a
  call shows the call instead of a text (**Missed call** in red, "Incoming
  call · 3m 05s", "Outgoing call · no answer"). Opening one shows the texts as
  bubbles — yours on the right, theirs on the left — with the **calls** with
  that number among them as small call boxes (incoming on the left, outgoing
  on the right: direction and length, **Missed call** in red, "no answer"
  when nobody picked up), all in the order they happened; **Load earlier**
  goes back further. Every confirmed text and call ends with its reference
  number (**#12345**, at the right of its time line; a text you just sent
  gets one once the phone system confirms it) — click it to select it, then
  copy, to point someone at exactly that text or call. Typing it into the
  search box (below) finds that text or call again. A text or call the
  phone system logged also ends with **Link to case** — or the case it is
  already on: click to put it on a case's log (the picker offers the
  contact's cases first, then a search), or to move it to another; a text
  or call that was never logged has nothing to link. **Task…** in the
  conversation's header creates a task from it, like the Email tab's: the
  title and description start from the latest texts and calls, **Link**
  offers the cases its items are on (the newest pre-picked) and the contact.
  The tasks made from a conversation are listed under its header, with the
  same icon in the list, as on the Email tab. A conversation is one of our
  numbers with one outside number: under **All numbers** you see the tasks
  made on every number you can read.
- **Tags** on texts and calls are the Email tab's: the same firm list, the
  same **Tags…** window above the open conversation, **New tag…** in it, and
  **Tag…** in the bar to narrow the list to one tag (in **Texts** and **All**;
  the call log has no conversations to narrow, so the button waits there).
  They are shared by everyone who can read the line. A tag belongs to one of
  our numbers with one outside number, whatever case a text is linked to: the
  same person's texts on another line have their own tags.
  Under **All numbers** a row and an open conversation show the tags of every
  line of yours the number used (rest on one to see which line), and the list
  narrowed to a tag shows a number when any of those lines has it. In **Texts**
  the rows and the filter count only the lines that have a text with the
  number; the conversation you open covers every line. A number
  that used several lines is changed on one line at a time: open that line.
  Tags are on the conversation, so a voicemail or a single call has none of
  its own. A call recorded with no other number at all is in no conversation
  and cannot be tagged; some calls with a hidden number are recorded with the
  firm's own line as the other number, and those share one conversation, on
  that line, which can be.
- **×** at the top right of an open conversation closes it (not while a
  text is still sending); on a phone, **←** goes back to the list.
- **Texts** is the same list for texts only: a number that only ever called
  is not in it, and each row shows its latest text. It filters the list, not
  the conversation — opening a number still shows its calls among the texts.
- **A number that is not a contact** shows as the number alone, with **Add
  to contact**: attach it to an existing contact or create a new contact
  with it (the same dialog as the Log's orphan rows). The start date is
  preset to the first text or call with that number on any line you can
  read, or the Log's first row with it if that is older. Short codes are not
  offered.
- **Calls** is the line's call log, newest first — direction, length, and
  **Missed call** for an unanswered incoming call. Clicking a call opens the
  conversation with that number — its calls and texts — even when the
  number only ever called. (Only Quo reports unanswered calls; a RingCentral
  call nobody picked up still shows as answered.)
- **Search** — the box under the toggle finds a conversation by **phone
  number** in any form ("(202) 670-2603", "+1 202 670 2603", "2026702603",
  or just part of it such as "2603"; at least 3 digits), by **contact name**
  (the numbers that contact has now), or by **case number or caption** (the
  numbers of the case's clients, Primary and Secondary). It looks for all
  three at once, so a docket like "24-41234" also finds a number containing
  those digits; a row found through a case says which case. It searches the
  line you are on (or **All numbers**) in whichever list you are in — Texts,
  All or Calls — and stays on when you switch either. Two characters at
  least; clear the box (or press Esc) for the whole list again. When a short
  name matches very many contacts, only the first 200 numbers each are
  searched and the line under the bar says so — type more of the name.
  Only numbers on file as a contact's *current* number are found by name, so
  a number no contact holds is found by its digits.
  A **reference number** finds one text or call: type it with its **#**
  ("#12345") and nothing else is searched — the list shows that item's
  conversation (in **Calls**, that one call). Typed without the # ("12345")
  it is searched as a reference number AND as digits of a phone number, so
  both kinds of row can show; the one found by its reference number says
  "Reference #12345". Open that row — or press **Enter** in the box — and the
  conversation opens at that bubble, scrolled to it and briefly ringed
  (earlier messages load as needed, up to 10 pages; past that a note says to
  use **Load earlier**). It finds only what the list you are in can show: a
  text or call on a line you can read, not one hidden from the phone log; a
  call is not found in **Texts**, and a text not in **Calls**. With a word of 3 or more
  letters or digits (but not a #reference number) it also searches what was SAID on calls — **In call transcripts**,
  under the list ([Comms archive](10-comms-archive.md)).
- **Sending.** With **Send** on an active line, a conversation has a message
  box at the bottom and the bar has **New text** (a US number, up to 1,000
  characters, text only — no pictures here). What you send shows as
  "waiting for the phone system to confirm" until the phone system reports
  it back (seconds, usually); then it is an ordinary bubble. A short code
  (e.g. a 5-digit verification sender) cannot be texted back. Superusers
  confirm their password first ([elevation](README.md)).
- **Texts that didn't arrive.** An outbound text the carrier reported as
  failed carries a red "Not delivered — …" line on its bubble, with the
  reason in plain words — see [The Communications tab → Texts that didn't
  arrive](../01-YisraCase-overview/16-communications-tab.md#texts-that-didnt-arrive).
- **Opted-out recipients.** If a recipient's number is marked
  *SMS opted out* on the contact, Send stops and asks first: the message names who opted out, and **OK**
  sends anyway, **Cancel** sends nothing and keeps what you wrote. Send anyway
  only when they asked for this message — a client who opted out can still get
  a reply they requested. The override is recorded (IT can see who confirmed
  it). Automations never get this choice: they skip an opted-out number
  ([error policies](../03-YisraFlow/08-error-policies.md)). Ask YisraCase's
  text card asks you the same question ([Ask YisraCase](../05-Subsystems/17-ask-yisracase.md)).
- **Recordings, voicemails, pictures and files** come from the comms
  archive: a call has **Listen** (and **Transcript** once transcribed), a
  voicemail shows on the call it was left on, and a text shows its pictures
  inline and other files as chips — see [Comms archive](10-comms-archive.md).
  A text whose file the archive does not hold yet says "archiving, check back
  soon"; one the archive does not hold at all still says **Attachment — not
  shown here yet** (and "Attachment" in the list).
- **Not shown:** texts and calls the spam filters caught (suppressed), and
  numbers on the phone system that are not set up as a line in Admin → Channels →
  Phone lines. To make such a number readable, add it there — leave it
  **inactive** if it should never be texted from (an inactive line can be
  read and granted, never sent from, and stays out of every "From" list).
  For **texts** that alone is not enough: the hooks that receive them carry
  their own list of the firm's numbers (`rc-message-in` for RingCentral,
  `quo-message` for Quo — More Features → Automations → Hooks), so add a new
  line to that hook's list too. Until then its texts file under the wrong
  line: a RingCentral text under the first number it was sent to, a Quo
  group text under its first recipient.

### The lines — Admin → Channels → Phone lines

Superusers. Each line shows its number, name, provider, how many people have been
given access (and "+ everyone"), and two ticks that save at once: **Active** and
**MMS**. **Edit** shows the rest (the provider's ID for the number and the
credential it works through), **+ Add Line** makes a new one, **Test SMS** sends a
text from it. The list opens without a password; Edit, + Add Line, the ticks and
Test SMS ask for it. If you cancel the prompt, nothing is changed. A line is never
deleted: untick **Active**.

### Who can read and send — Admin → Channels → Phone lines → Access

Phone-line access works like mailbox access: click **Access** on a line in
**Admin → Channels → Phone lines** (superusers).

| Flag | Means |
|---|---|
| **Read** | sees the line's texts and calls in Comms → Phone |
| **Send** | can text from the line — in Comms, on a contact's **Communicate** tab, and in the case **Sending Form** |
| **Manage** | can grant and revoke access on this line |

- **Everyone (all staff)**, above the list of people, opens the line to the whole
  office — for a shared office line. Read and Send only, exactly as for a
  [mailbox](#access). Tick **Read** along with Send: a line someone may only send
  from is offered when they text, but does not show in Comms → Phone or in their
  My access.
- Ticks save immediately; a person's grant keeps at least one tick — **Remove** takes
  access away. Every change is recorded in `admin_audit_log` under the tool
  `phone_lines`; texts sent from Comms under `phone_send`.
- **Superusers need no grant.** **Attorneys read every line without one** —
  but sending still needs **Send**.
- **Send is checked everywhere a person texts:** the Communicate tab and the
  Sending Form only list the lines you may send from, and the server refuses
  the others. At launch (2026-10-12) each person got Read + Send on their
  own default line (Stuart → his line, Shoshana → hers, Rena → hers).
- **Automations are never checked**: workflow, sequence, campaign and
  reminder texts go out from any line, as before.
- A non-superuser with **Manage** on a line edits its access in **Settings →
  Manage access**, as for mailboxes — but only for a line they can also
  **Read**: the list behind that screen holds the lines a person reads, so a
  send- or manage-only grant does not show there (no one holds one today).

### Do-not-transcribe — Admin → Channels → Phone lines, or Comms → Phone

**Do-not-transcribe** opens the list of numbers whose calls are archived but
never sent for transcription. It sits in two places, and both open the same
list: on **Admin → Channels → Phone lines**, left of **+ Add Line** (superusers),
and in **Comms → Phone**, at the right end of the Email / Phone / Team tabs —
shown only to archive admins, and only while Phone is selected (on a phone it
is just its icon). What it does, and who it belongs to:
[Comms Transcription](09-comms-transcription.md#what-never-gets-transcribed).
