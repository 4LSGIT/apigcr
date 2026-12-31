# Firm and System settings — where every firm-wide setting lives

**Where:** More → YisraCase Config → the **Firm** tab (the firm's own
settings) and the **System** tab (IT's). A few settings live with the tool
they belong to — Portal Manager → Settings, CTA Links → Link defaults — and
the vocabularies have their own Config tabs.
**Who:** the Firm tab needs the *firm settings* permission (admin, IT, SU);
the System tab needs the *system settings* permission (IT and SU — not
admin). Without it a tab does not show, and the server refuses the save
anyway.
**Stored as:** one row per setting in `app_settings` (the value), described
by the settings registry in code (`lib/settingsRegistry.js`), with every
change kept in `app_settings_versions`.

> **Automations read these settings directly.** A workflow, sequence, rule, hook
> or scheduled job names a person or an address by setting key, with the setting
> placeholder (setting.KEY, plus .id, .email, .phone or .name for a staff
> setting). Changing who a routing setting names here changes every automation
> that uses it; nothing has to be edited in the automation. A secret setting can
> never be read that way. See
> [Settings and staff in automations](../03-YisraFlow/17-settings-and-staff-in-automations.md).

## One editor per setting

Every setting has exactly one place where it is changed:

| Where | What |
|---|---|
| Config → **Firm** | Firm identity, senders, notifications & routing, client self-service & booking, document storage, E-Sign, marketing email & consent, automated acknowledgements, follow-ups, and the firm's automation variables |
| Portal Manager → **Settings** | The client portal's switch, branding, senders and assignees — see [the client portal](../06-Client-Facing/02-client-portal.md) |
| Config → **Lists** | The lead sources offered on a case, and the legacy event-type list |
| Config → **Types & Subtypes** | Case types (with usage checks and pipeline repointing) |
| CTA Links → **Link defaults** | How long a CTA link lasts when minted without an expiry — see [CTA links](../08-Admin-Tools/07-cta-links.md) |
| Config → **System** | Platform wiring, kill switches, alert thresholds, integration credentials, the comms engine's knobs, and read-only runtime state |
| SU db console only | Secrets (API keys, webhook secrets), the interim comms access lists, retired settings |

**My Settings** (More → Settings) holds only your own things — your account,
password, signature, your follow-ups digest (below) and who can reach which mailbox and line.

**Email Signature** (in My Settings) is the signature of each address you are the
owner of (a superuser sets the owner in Admin → Channels → Senders). It has an HTML
version, with a preview, and a plain-text one. The HTML may hold:

- text, line breaks, headings, bold / italic / underline, fonts and colors, lists, lines
  and tables;
- links that start with `https://`, `http://`, `mailto:` or `tel:` (the only `target` allowed
  is `_blank`);
- images with a web address (`https://…`). An image pasted into the HTML itself is
  refused, because many mail programs do not show one;
- `style="…"` on any of these, except what moves it over the page, stops it being edited
  (`user-modify`, `interactivity`, `all`), or loads something that is not a full web address.

Everything else is refused when you save: scripts, forms, embedded pages, comments
(`<!-- … -->`), `<style>` blocks, and the attributes `class`, `id` and anything starting
with `on`. **Nothing is saved then**, and the message names the first thing that has to go,
for example *The attribute "class" on <div> is not allowed in a signature*. Take it out and
save again; there may be another. A signature copied out of Outlook or Gmail usually
carries several of these.

If the page says a signature you already have holds HTML that is not allowed, your mail
goes out without it until you change it and save.

**Password recovery** (in My Settings) is where a forgotten-password link is
emailed. Until you add a recovery address the link goes to your staff address,
which is usually firm mail — so getting back in depends on the firm's mail
working and on nobody else reading it. Add a personal address the firm does
not host; saving it needs your current password. A new address does not count
until you confirm it: YisraCase emails a 12-character code to it, and you type
that code into the same section within an hour (five tries). Until then
nothing changes — a reset still goes where it went before — so a mistyped
address cannot send your reset link to a stranger. Changing your password
cancels an address that is still waiting for its code. Removing an address needs
no code. A change that takes effect ends any reset link
already sent. The address is used only for the reset link, the code that
confirms it, and to tell you if it is later changed or removed. Your staff address, IT, and the address the link
went to before are told whenever it changes. A superuser whose staff address
is firm mail needs one before connecting an AI app. (YisraCase keeps a copy
of every email it sends, the reset link included, in its own log.)

**Changing your own email address** (My Account) asks for your current
password, because until you have a recovery address that is where your reset
link goes. Your old address and IT are told, and any reset link already sent
stops working. Changing your password, your email address or your recovery
address each count against one limit: ten tries at your current password in
fifteen minutes, then a wait.

**Making someone a superuser** (Admin → Users) is refused while their
forgotten-password link would be mailed to an address YisraCase itself reads —
firm mail, or a mailbox the firm hosts. They add a recovery address in their
own My Settings first; then give them the role. For a new person: create them
as staff, let them add the address, then make them a superuser. The same
check runs when a superuser's email address is changed, and when a disabled
superuser is re-enabled — they cannot sign in to add an address while
disabled, so take the superuser role off, enable them and set them a password, let them add it, then
give the role back. Changing anyone's email address here also cancels a reset
link already sent to the old one.

## The Firm tab

The Firm tab is a page of sections: the firm's settings first, then the
launcher's (see [Firm launcher](14-firm-launcher.md)). Each setting is a row
with its name, what it does, and a control that suits it — an on/off switch,
a staff picker, a list you can add to, a box for text. **Save** at the top
saves every section you changed; leaving the tab with unsaved changes asks
first.

| Section | What is in it |
|---|---|
| **Firm identity** | Name, logo, phone, website, office email, mailing address, signing attorney — on generated documents and client-facing pages |
| **Senders** | The automations address, the default sender, the firm's email domains, the default and staff text lines |
| **Notifications & routing** | Where IT and system alerts go, whether the text of the firm's error alerts is also sent to YisraCase support automatically (*Send error alerts to YisraCase support automatically* — off unless the firm turns it on; a switch only a superuser can press, signed in as themselves, saved as soon as it is switched and read-only for everyone else; see [System Alerts](../08-Admin-Tools/04-system-alerts.md#sending-error-alerts-to-the-operator-automatically)), the catch-all inbox, and who gets office alerts, billing tasks, appointment follow-ups, the events digest, the website-lead summary (*Lead summary recipients*), which workflows' runs the [Leads](../01-YisraCase-overview/18-leads.md) page lists (*Lead workflows*) and which case field holds a lead's channel (*Lead channel field*), and the review notice for documents filed from Comms (*Emailed documents review*); the payment-failure drip cooldown |
| **Client self-service & booking** | What a client may do from their manage link (cancel, reschedule, rebook), the cutoff and horizon, and the texts sent. The firm's hours, closed days and minutes around sunset are shown here and changed in [Availability Manager](../03-YisraFlow/07-calendar-service.md#changing-the-days) |
| **Document storage** | Where the firm's documents live (*Documents live in* — Dropbox today; the credential it connects with is under System → Integrations); the folder templates (a case folder per stage; optionally a folder per contact) and the "unsorted" folders for uploads, forms, generated and signed documents and unfiled court documents; what Comms' File attachments may file (below) |
| **E-Sign** | Test mode, the default reminder sequence, and the credit balance and its low-credit alert |
| **Marketing email & consent** | Who gets consent follow-up tasks (unsubscribe-page notes, clients who opted out of texts, possible text opt-outs), the marketing footer's advertisement label and debt-relief-agency statement, the marketing reply-to address, and the campaign cap and paced rate — see [Email unsubscribe](../06-Client-Facing/07-email-unsubscribe.md) and [Text opt-outs](../01-YisraCase-overview/17-text-opt-outs.md) |
| **Automated acknowledgements** | The automated email and text a website lead gets after the form: each one's on/off switch, which sites send one, the promised response time, the subject and texts, and each one's sender — see [Leads](../01-YisraCase-overview/18-leads.md#automated-acknowledgement) |
| **Follow-ups** | What the follow-ups list reads: the mailboxes swept, the firm lines left out, the mail labels and sender patterns that never open a follow-up, and how long an outgoing call must last to count as an answer; how the AI sorts the list (firm context, model, limits, the categories it may close) and who owns each kind of question; the daily digest's subject and its default days and time. The list itself is being built; until its page ships, these settings only shape what the sweep records (below) |
| **Automation variables** | Settings the firm made for its own workflows (below) |

**Marketing email & consent** holds seven settings: *Consent follow-up
assignee* (a staff picker — unset, or a user who is no longer active, means
no task is created and IT is warned once a day), *Advertisement label*
(blank = "Advertisement"), *Leave out the advertisement label* (ticked =
marketing email carries no such line), *Marketing
reply-to address* (where replies to
marketing email go; blank = the firm email; a campaign keeps the value it
started with), *Debt-relief agency statement* (blank = none, unless the
firm has built-in statutory wording; the firm's attorney confirms it before the first
marketing send), *Operational campaign recipient cap* and *Paced send rate*
([Campaign Manager](../01-YisraCase-overview/11-campaign-manager.md)). The
marketing footer also reads the firm's name, mailing address, phone and
signing attorney from **Firm identity**.

**Automated acknowledgements** holds nine settings: *Website
acknowledgement: email* and *Website acknowledgement: text* (on/off),
*Website acknowledgement: sites* (the short site names the lead workflow
gives the website forms, comma-separated — `LSG,MDBL`; a site not listed, or
a blank list, sends nothing), *Promised response time* (the words that fill
`{{response_time}}`, e.g. "one business day"), *Acknowledgement email:
subject* and *: text*, *Acknowledgement text message*, and the two senders
(blank = the automations sender and the default texting line from
**Senders**). The subject
and texts may use four placeholders and no others — `{{first_name}}`,
`{{firm.name}}`, `{{firm.phone}}`, `{{response_time}}`; saving a text with any
other is refused.

**Follow-ups** holds twenty-two settings. *Mailboxes swept* (mailbox ids,
comma-separated; a send-as alias has no mail of its own, so list its parent;
blank = no mail is read). *Lines not swept* (10-digit firm lines whose texts
and calls are ignored; blank = every line counts, including a line added
later). *Mail labels dropped* and *Senders dropped* (lists; mail with a listed
Gmail label, or a label nested under one, or from a matching address such as
`*noreply*@*`, never opens a follow-up). *Reply call minimum (s)* (blank =
60). A reply closes a follow-up when a person sent it — from Gmail, a phone,
the RingCentral or Quo app, or from YisraCase by a signed-in staff member. A
text or email an automation sent (a workflow, a sequence, a campaign, an
acknowledgement), or one sent from YisraCase before it recorded who sent each
message (December 2026), leaves the follow-up open until someone marks it done. A value the sweep cannot read stops it and emails IT
once a day. The sweep's on/off switch is under System → Switches.

The other eleven are for **triage**, the AI that sorts each new or changed
follow-up every 10 minutes: what kind of party it is, whether someone still
owes an answer, what they want, and who should answer. *Triage firm context*
(facts about the firm the AI reads: which mail matters and which does not;
at most 4,000 characters; staff names come from the users list). *Triage
model*. *Triage calls per tick* (blank = 8), *Triage time per tick (s)*
(blank = 30; other scheduled jobs wait behind the tick) and *Triage calls per
day* (blank = 600; at the cap sorting waits until tomorrow and IT gets one
warning; 0 = no sorting). *Categories dropped*: a follow-up the AI puts in
one of these categories (spam, personal, sales pitches, automated notices,
as seeded) closes as dismissed. One it judges to need no reply ("ok",
"thanks") closes too; the AI is told which of the office's messages a person
sent, and an automated reminder never counts as answering an earlier
question. Neither happens to a party someone restored, or to a call with no
recording summary or a message with no text (an attachment alone) — the AI
cannot know what was wanted.
The five *Owner* settings say who answers attorney questions, case
questions, new inquiries, billing, and everything else (blank = the
everything-else owner). A value triage cannot read stops triage (not the
sweep) and emails IT once a day. Its switch, *Follow-ups triage*, is under
System → Switches. *Reviewer of flags* is who gets a flagged follow-up
([Follow-ups → The buttons](../01-YisraCase-overview/19-follow-ups.md#the-buttons)).

*Close silent unknown callers after (days)* (blank = 7; 0 = never; at most
90): a call from an unknown number that left no message sits folded under
*Unknown callers, no message*; once it has sat there this many days without
calling again, and nobody at the firm has touched it, it closes into the
Dropped view, where **Restore** brings it back. The digest says how many
closed (next section). A value it cannot read stops these closes (nothing
closes) until it is fixed, and emails IT a warning once a day.

The last four are for the **digest** (next section): *Digest: subject* (the
office date is added; one line), *Digest: default days* and *Digest: default
time* (for a person who left their own blank; Sunday–Thursday, 6 PM as
seeded), and *Digest: Still open in full (days)* (blank = 3; 0 = list every
one — see the next section).

### The follow-ups digest

A daily email to each person who turned it on in **My Settings** (Follow-ups
Digest: On; everyone starts Off). Under the greeting, a short note says what
the email is, as of what time, and links to the Follow-ups page (and, when
older ones are folded into one line, where they are counted). It lists the
people waiting on the office:
your own follow-ups and the ones nobody owns, in three groups — **Due soon**
(marked urgent — by hand, or because the matter has an event within three days),
**New since your last digest** (on your first one, the last 24 hours), and
**Still open** with how many days each has waited. Courts and trustees come
first, then counsel, clients and leads. Still open lists a follow-up in full
only when it has waited three days or less (*Digest: Still open in full
(days)*), or it is from a client, a lead, a court or trustee, or counsel,
whatever its age, or the AI has not sorted it yet; the older ones (staff,
vendors, sales pitches, automated notices, spam, unknown) are one line at the
end of the section, "N older follow-ups are still open", with
a link to the Follow-ups page, and have no buttons. Calls from unknown numbers that left
no message are one line with a count. So are the ones that closed since your
last digest after sitting there without calling again (*Close silent unknown
callers after (days)*): "N unknown callers who left no message were closed
after 7 days without calling again — they are in the Dropped view of the
Follow-ups page". That line alone is still a digest: the email goes out to
say so. A known contact's name opens their
contact file and the case number opens the case; every item also has an
**Open in Follow-ups** link to it on the Follow-ups page (for a number or an
address, the line itself goes there too). Under each item are **Done**, **Snooze 2
days** and **Not needed** buttons
([Follow-ups → Buttons in the digest email](../01-YisraCase-overview/19-follow-ups.md#buttons-in-the-digest-email)). A follow-up marked personal
never appears, nor one that is snoozed. Nothing waiting and nothing closed = no email that day.

It comes once a day at most, on your days, at or soon after your time (the
check runs every 5 minutes, so a time is on the 5-minute grid, at the latest
11:50 PM), from the automations sender, to the email on your user record.
Only an authorized login whose role can open the Follow-ups page (staff,
attorney, admin, IT) gets it, never the automations account: a disabled
login, or one with no such role, gets nothing, whatever its setting. Nothing is sent while the firm is closed — the whole of a
[closed day](../03-YisraFlow/07-calendar-service.md), and the evening before
one from the time the firm closes (40 minutes before sunset for Shabbos and
Yom Tov) — not even late: a 5 PM digest on a short winter Friday does not go
that day. So Sunday's "new since your last digest" covers Friday through
Sunday. A send that fails before it reaches the mail service (a sender or
login problem) is tried again, up to three times that day. Once the mail
service may have the message — a timeout after the hand-over, an error
answer — it gets that one attempt only, because the email may have gone; the
same holds if the server stopped in the middle of a send. Every digest that
does not go for one of these reasons alerts IT, once.

Its switch, *Follow-ups digest*, is under System → Switches, off until the
follow-ups list goes live. *Follow-ups digest buttons*, beside it, is on: turned
off, the digest goes out without the buttons (the Open in Follow-ups link
stays), and buttons already sent keep working until they expire.

**Email attachments** (Document storage) — what a person may file with Comms'
**File attachments** ([Mailboxes → Reading mail](../08-Admin-Tools/08-mailboxes.md#reading-mail--comms)):
*Email attachments: never filed* — file types (extensions, like `exe, bat`)
no one can file; blank means the built-in list of programs, scripts,
installers, disk images and shortcuts, never "nothing". *Email attachments:
confirm these types* — types that need a second confirmation; blank means
every type that is not a usual document (PDF, Word, Excel, pictures, text).
*Email attachments: confirm over (MB)* — files larger than this need a second
confirmation; blank = 15, 0 = never. The server enforces all three, not just
the window.

**Spaces are kept exactly.** Dropbox folder names carry leading spaces on
purpose (they set the sort order), so nothing here trims what you type.

**A setting with no value** shows *Not set — the code's default applies*.
Saving it creates it.

**A blank value** means "unset" for most settings. A few refuse blank because
blank would break them — the portal's PIN-email sender and its callback
assignee.

## History and restore

Every change made here is recorded — who, when, the value before and after.
A setting's **History** lists them, newest first; **Restore this value** puts
back the value from before that change (and is itself recorded). Secrets are
never in the history.

## Settings only a superuser can switch

A few settings are a superuser's alone even though they sit on a page other
people can edit — today one: **Send error alerts to YisraCase support
automatically** (Firm → Notifications & routing). For a superuser signed in
as themselves it is a switch that **saves as soon as it is switched**,
outside the page's Save; YisraCase may ask for their password first.
Switching it on asks once before anything is saved; switching it off asks
nothing; a save that is refused or fails puts the switch back. The switch
stores `1` or `0` and nothing else (the SU database console stores whatever
is typed). Everyone else sees the value read-only with
"Only a superuser can change this, signed in as themselves." Its History
lists every change, without **Restore this value**. A superuser can still
change it from the SU database console, but a change made there is not in
the History.

## Automation variables

A workflow can read any setting that is not a secret with **get_setting** /
**get_settings**. To give a workflow a value of its own — a cooldown, a
threshold — add an **automation variable** in this section: a key, a type, a
label and a value. A key is refused when it differs from one of the firm's
settings only in capitals (`Firm_Name`): the database treats the two as the
same key. Workflows name a setting exactly as it is spelled — `get_setting`
of `FIRM_NAME` says there is no such setting. Workflows may write automation variables with
**set_setting**; they may not write the firm's real settings (only the Clio
login code, which a phone rule stores, is allowed). See
[internal functions](../03-YisraFlow/05-internal-functions.md).

## The Lists tab

Two simple lists. **Lead sources** can be changed by any staff member (anyone
with the *staff* role — every user created from the Users pane has it); **Event
types** only by the *firm settings* holders (everyone else sees that list
read-only):

- **Lead sources** — the suggestions offered in a case's Lead Source box. They
  are only suggestions: the box still accepts anything typed. Every staff
  member may add, remove and reorder them; each change keeps its history.
- **Event types (legacy list)** — the list the new-event dialog and the Events
  tab's filter offer, and the event form's fallback when Calendar Types cannot
  be read (Calendar Types is the event form's real vocabulary). Add, rename,
  reorder and remove entries; removing one asks first, and saving after a
  rename asks too. An empty name, or one that repeats another (in any
  capitals), is refused before anything is saved. Renaming or removing a type
  does **not** change events that already have it.

Case types are not here: they live in **Types & Subtypes**, which checks where
a type is used before it changes.

## The System tab (IT)

| Section | What is in it |
|---|---|
| **Platform** | The app's URL and buckets (read-only — changed from the SU console), the force-reload date, the Cloud Tasks accelerator, the mail send budget, the landing hosts (read-only) |
| **Switches** | The documents sync, court ingest and trustee validation kill switches; the follow-ups sweep (off until the follow-ups list goes live; turning it off is always safe, it picks up where it stopped) and the follow-ups triage (off until then too; turning it off leaves items open, unsorted); the follow-ups digest (off until then too; turning it off stops the next send, nothing else) and its buttons (on; turning them off leaves them out of the next digests); the RingCentral text opt-out reconcile (read-only — changed from the SU console) |
| **Alert thresholds** | Which severity emails, and the repeat cooldown; how many hours without an inbound text before a phone provider is reported silent |
| **Integrations** | Which Connections credential Dropbox, e-sign, Google and the mail provider (Migadu) use, and the firm calendar |
| **Ask Casey** | The Casey model menu (which models, in what order, a note on each) and its preselected model, plus the monthly AI spend cap (read-only — changed from the SU console). The previous Casey's per-family switches are retired keys (2026-11-24) |
| **Comms archive & AI** | The comms archive's modes and limits, shown here until the comms tools get a settings page of their own; most are changed from the SU console |
| **Runtime state** | Watermarks, heartbeats and counters the system keeps — read-only text, for diagnosis (JSON shown laid out) |

## Vocabularies: read-only for everyone else

Everyone can open YisraCase Config's vocabulary tabs — Types & Subtypes,
Pipelines, Custom Fields, Contact Roles, Calendar Types, Lists — but only the
*firm settings* holders can change them. Others see a banner, *Read-only —
changing YisraCase Config needs the admin permission*, the editing controls
are gone, and detail dialogs open to view. The one exception is the Lead
sources list on the Lists tab, which every staff member may change (no
banner there; Event types beside it stays read-only).

## For IT: the registry

`lib/settingsRegistry.js` lists every setting the code reads: its kind, its
one home, its type and who may change it. A new setting is an entry there in
the same change (a test fails otherwise). The database row holds only the
value. Detail: `ref/AI_CONTEXT.md` §32.
