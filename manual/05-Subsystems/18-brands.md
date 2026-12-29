# Brands — the firm's other public faces

**Where:** More → YisraCase Config → **Brands** tab. A booking view is given its brand in the **Booking Manager**.
**Who:** changing brands needs the *firm settings* permission (admin, IT, SU). Everyone else sees the tab read-only: a banner says so, the New / Save / Retire controls are gone, and a brand still opens so you can look.
**Table:** `brands`; `booking_views.brand_id` and `appts.brand_id` point at it.
**Design:** `ref/BRANDS_DESIGN.md`.

## What a brand is

The firm runs public-facing businesses that are not the law firm — a mediation
practice, a tax-prep practice — through this one YisraCase account. A **brand**
is one of those public faces: its own name, logo, phone number, senders and
links, over the **same** clients, staff and calendars. It is not a separate
account, and a brand's records are not kept apart from the firm's.

A brand is an **override layer** on the firm's identity. Every detail except the
name is optional, and **a blank means "use the firm's"** — so a brand that only
needs its own name and phone line fills in two fields and inherits the rest.

For example: the firm's mediation practice, Virtual Mediation Center, is a
brand. A client who books a mediation on its booking page gets the confirmation
from the mediation center's own phone line, under its name, with links on its
own site — not from the law firm.

## What a brand changes for a client

A brand reaches a client through an **appointment**. A booking view has a brand;
every appointment booked through that view is stamped with it
(`appts.brand_id`), and keeps it when the appointment is rescheduled, when the
client rebooks from the manage page, and when the view is later edited, deleted
or the brand retired. Everything below reads that stamp. **No brand = the firm,
exactly as before brands existed.**

| What the client gets | Which brand | What the brand changes |
|---|---|---|
| The **booking confirmation** text / email (a view's *confirmation template*) | The view's | Sent from the brand's text line / email address. `{{firm.*}}` in the template is the brand's. |
| The **confirmation staff send** when they create, reschedule or cancel an appointment | The appointment's | The same: the brand's line and address, the brand's `{{firm.*}}`. |
| The **text after the client cancels or reschedules** on the manage page | The appointment's | The brand's own message (else the firm's), from the brand's line. |
| The **booking page** itself | The view's | The logo and where it links, when the view has none of its own: the brand's logo and website. A view's own logo wins. The browser-tab icon, when the brand has one. |
| The **manage page** opened from a link (`/m/<token>`) | The appointment's | The phone number in "call us", the logo and where it links, the fallback button, and the browser-tab icon. A booking view's own logo still wins over the brand's. |
| A **video page** (`/v/…`) | The brand whose address the link is on; else the brand of the case the view is about (the case `?ca=` names, or the one open case of the contact `?ct=` names); else the firm | The logo and where it links, the browser-tab icon, and the address a share preview shows. Only what the brand has: no logo = the brand's name as text; no icon = none. |
| The **"link unavailable" page** of a short link (`/r/…`) | The brand whose address the link is on | The brand's logo, phone and email. Neither phone nor email = no "Questions?" line. |
| The **document-request page** (the upload link sent with a document request) | The case's | The logo and where it links, the page title, the browser-tab icon, and the phone and email in "Questions?". Only what the brand has: no phone and no email = no "Questions?" line. The message that carries the link is still the firm's wording. |
| **Sequence steps** — reminders, follow-ups | The appointment the sequence was started for | Nothing by itself: a step sends from whatever its *From* says. Use the placeholders below to make one template serve every brand. |

Each detail falls back **on its own**: a brand with a phone line but no email
address texts from its line and emails from the firm's address.

### A client got a text from the wrong number, or under the wrong name

Why did a client of the mediation practice get a text from the law firm's
number — or a firm client one from a brand's? Work out which brand the
appointment has, then which sender the message used:

1. **The appointment's brand.** It is whatever the booking view had *when the
   client booked*. If the brand was put on the view afterwards, the appointment
   did not get it and never will: its texts are the firm's. If the wrong brand
   was on the view, the appointment keeps that wrong brand. An appointment staff
   entered by hand has the brand they picked in the **Brand** box when they
   created it — *The firm (no brand)* unless they chose one — and it cannot be
   changed afterwards.
2. **The brand's *Texts come from*.** Blank means the firm's default text line,
   so a brand with no line of its own texts from the firm's number under the
   brand's name. The same for *Email comes from*.
3. **For a reminder or follow-up, the sequence step's *From*.** A fixed number,
   or `{{users.default_phone}}`, ignores the brand; the idiom below does not.
4. **The wording.** A template that has the firm's name or number typed into it
   says the wrong name whatever number it came from — see the placeholders
   below. A brand that did not write its own manage-page texts sends the firm's.

A message already sent cannot be changed; fix the view, the brand or the
template for the next one.

### Appointments staff create

**Schedule Appointment** and the first-appointment box of **New Contact** have
a **Brand** box once the firm has at least one active brand. It starts on *The
firm (no brand)*; pick a brand and the appointment is that brand's from the
first message on — its confirmation leaves from the brand's line, its reminders
follow the brand wherever a step uses the idiom below, and its manage page shows
the brand. The suggested confirmation text then links to
`{{firm.public_url}}/m/…`, which is the brand's public address (the firm's when
the brand has none). A retired brand is not offered. In Schedule Appointment the
box **follows the case**: opened from a case that has an active brand it starts
on that brand, and when you choose a case in the dialog itself (from a contact
page, the Appointments tab or the calendar) it moves to that case's brand, or
back to *The firm (no brand)* for a case without one. Check it, and change it
if this appointment is not the brand's — once you change the box yourself it
stays where you put it, whatever case you choose after. With no case chosen,
and in the new-client dialog, nothing picks the brand for you: a mediation
entered by hand is the firm's unless you choose the brand.

**Cancelling or rescheduling a branded appointment yourself.** The suggested
confirmation follows the appointment's brand. In **Cancel**, the suggestion is
the brand's own *Text after a client cancels*; a brand without one gets the
usual sentence ending on the brand's *Fallback link*; a brand with neither
keeps the firm's sentence, which ends on the firm's own *Manage fallback link*
(Firm settings, Booking) — so give every brand at least a fallback link. A
firm with no fallback link gets the sentence without "To book a new time". In **Reschedule**, the "view or cancel
it" link is on the brand's public address. The suggestion appears a moment
after the dialog opens and never replaces what you have already typed. Read it
before you send, as always.

### A case's brand

A case can carry a brand of its own: on the case page's **Overview** tab, the
**Brand** box under Case Type (shown once the firm has an active brand, or
when the case already has a brand). It
starts on *The firm (no brand)*. A retired brand is not offered, but a case
that already has one keeps it, marked *(retired)*, until you change it. Setting
a case's brand does two things, and only these: Schedule Appointment's Brand
box goes to the brand when that case is the appointment's case, and messages about the case follow it. A sequence message that is about a case
and has no appointment uses the case's brand for `{{firm.*}}` and
`{{brand.*}}`. Write the step's sender as `{{firm.sms_from}}` (or
`{{brand.sms_from|default:…}}`) so the text also leaves from the brand's line —
a sender typed as a number stays that number. A message about an appointment always follows the appointment:
an appointment without a brand is the firm's, even on a branded case. A case's
brand never changes an appointment that already exists.

### A case's staff

On the case page's **Overview** tab, the **Staff** box (under Brand, above
Stage) says who carries the case. It starts on *Nobody set* and offers every
active staff member. It is who a message about the case is from —
`{{staff.name}}`, `{{staff.fname}}` and the rest — when the message has no
appointment of its own; a message about an appointment is from the
appointment's provider. With nobody set, a branded case falls back to its
brand's **Default person**, and then to the firm's **Default staff**. A person
who is later deactivated stays on the case, marked *(inactive)*, but no longer
signs its messages: the next in line does. Setting a case's staff changes
nothing else — not its tasks, its appointments or who may open it.

Reports and Casey can read both boxes: a case's `brand_id` (empty = the firm)
and its `staff_user` (empty = nobody set), so "open cases by brand" or "cases
Fred carries" is a question you can ask.

### A campaign sent as a brand

In the Campaign Manager's Compose tab, a campaign has a
**Send as** box once the firm has an active brand: *The firm (no brand)*, then
every active brand. Pick a brand and the message's `{{firm.X}}` fields — name,
phone, address, links — are that brand's, `{{brand.X}}` is filled in, and
`{{staff.X}}` is the brand's default person (the firm's when the brand has none). Leave it on the firm and the
campaign is what it always was.

- **An operational campaign's sender is still yours to pick.** Send as changes
  what the message says, not the number or address it comes from: choose the
  brand's own line or mailbox in **Sender** if the brand has one.
- **A marketing campaign's sender follows Send as.** The Sender box lists only
  that brand's marketing sender — or only the firm's when Send as is the firm
  ("A brand's marketing emails" below).
- **Preview** shows the message as that brand; the confirm box names it; the
  campaign's stats show **Brand**.
- **A marketing campaign sent as a brand** carries the brand in its footer —
  "A brand's marketing emails" below. **Send a test to me** is composed as the
  brand too.
- **Duplicate** keeps the brand. If it has been retired since, the copy is set
  to the firm and a notice says so.
- A campaign already scheduled keeps its brand if the brand is retired before
  it goes out.

### A brand's marketing emails

A marketing email sent as a brand closes with the brand's name, postal address
and phone (each the firm's where the brand has none), and says "You're
receiving this … email from" the brand. Its unsubscribe and preferences links
are always there.

Three more footer lines are set per brand, under **Marketing email footer** on
the brand (Config → Brands): the **responsible attorney**, the **debt-relief
statement** and the **Advertisement label**. Each is one of:

- **The firm's** — the firm's own line, as on the firm's emails. Every brand
  starts here.
- **None — leave this line out** — the brand's marketing emails do not carry
  the line.
- **This brand's own** — the text you write.

Which lines a brand that is not the law firm must carry is the attorney's call,
not the program's: it sends what the brand is set to.

- A message body that uses `{{firm.attorney_name}}`,
  `{{firm.debt_relief_statement}}` or `{{firm.ad_label}}` gets the brand's
  line. If the brand leaves that line out, the field has no value and the
  message is not sent — the preview shows it as unresolved. The same holds
  for `{{firm.ad_label}}` when the firm itself leaves the advertisement label
  out (Config → Firm → Marketing email & consent) and the brand is on "the
  firm's" for that line.
- What a campaign says is fixed when its first email goes out. Change the
  brand's footer mid-send and the rest of that campaign still goes out as it
  started; the next campaign reads the new footer.

#### The brand's own marketing sender

A brand's marketing email goes out from the brand's own marketing sender, and
from no other. Set it on the brand (Config → Brands, **Marketing email
sender**):

- **Marketing sender** — the address of a sender marked **Bulk** in
  [Admin → Channels → Senders](../08-Admin-Tools/08-mailboxes.md#the-senders--admin--channels--senders). One brand per sender:
  an address another brand already has is refused, and so is an address that
  is not marked Bulk.
- **Replies go to** — where a reply to the brand's marketing email lands.
  Blank = the brand's email; if that is blank too, replies go to the marketing
  sender. A brand's replies never go to the firm's marketing reply address.

What follows from it:

- **A brand with no marketing sender sends no marketing email.** Creating the
  campaign, and **Send a test to me**, are refused with "… has no marketing
  transport". It is never sent from the firm's sender instead.
- **The firm cannot send from a brand's sender**, and a brand cannot send from
  the firm's or another brand's. The Compose tab offers only the right one;
  the server refuses the rest.
- The check runs again when a campaign's first email goes out. If the brand's
  sender was changed or removed in between, nothing is sent and each recipient
  is recorded as failed (the reason shown is *footer_missing*, followed by
  what was wrong with the sender).
- **An automation's promotional email** (the workflow step) is sent as the
  brand when its `marketing_sender` names the brand's marketing sender: the
  brand's name, address, footer lines and reply address. With
  `marketing_sender` blank it goes out as the firm, from the firm's only
  marketing sender — a brand's sender is never picked by default.
- **A retired brand keeps its marketing sender**, and nothing is sent from it:
  not as the brand (a promotional step naming it is refused), not as the firm.
  To give the sender back to the firm or to another brand, clear the retired
  brand's **Marketing sender**.
- A larger-than-the-cap operational campaign sent from a marketing sender is
  checked at every email: if a brand takes that sender while it runs, the
  remaining recipients are recorded as failed (*transport_refused*).
- **Unsubscribe links** — where the unsubscribe link in the brand's marketing
  email points. *On the firm's site* (the default) or *On this brand's own
  site address*. The unsubscribe page names the brand either way — its name,
  address and phone. Choose the brand's own address only once that site sends
  `/u/` links to YisraCase; on a site that does not, every unsubscribe link in
  the brand's email is dead. A campaign keeps the address it started with;
  switching back to the firm's site moves the rest of a running campaign
  there within a minute.
  Unsubscribing is firm-wide whichever page it happens on — see
  [Email unsubscribe](../06-Client-Facing/07-email-unsubscribe.md).

### Documents for a brand's case

A document made for a case that belongs to a brand carries the brand:

- **E-sign.** A template's firm fields — firm name, phone, email, website and
  address — are filled with the brand's own value where the brand has one, and
  the firm's where it does not. The address is the brand's whole address or the
  firm's whole address, never lines of both. The attorney's name is always the
  law firm's. A request sent for a contact, or for a case with no brand, reads
  the firm, as before.
- **The "signature request cancelled" email** says the request was from the
  brand the case has when the request is cancelled.
- **Form PDFs.** The logo at the top is the brand's when the form was submitted
  for a brand's case or appointment and the brand has a logo; the firm's
  otherwise. A brand logo that will not load leaves the PDF without a logo.

Nothing is chosen per document: change the case's brand and the next document
follows it. A document already sent keeps what it said.

### What a brand does not change

- **Who may cancel or reschedule, the cutoff and the booking horizon** on the
  manage page — firm-wide settings, the same for every brand.
- **Opt-outs.** A STOP to any line stops automated texts from every brand's
  line and the firm's: consent belongs to the client's number, not to the line.
- **Notices to staff** — the office and provider texts about an appointment.
- **An existing appointment's brand.** It is chosen once, when the appointment
  is made, and there is no control to change it. Reschedule a branded
  appointment and the new one keeps the brand. Booked under the wrong one?
  Cancel it and create it again under the right one.
- **The manage page without a valid link** (`/m/` with a bad or missing token)
  has no appointment to read a brand from. Opened on a brand's own web address
  it shows that brand; anywhere else it shows the firm.
- **The fields a marketing campaign's body has.** Six `{{firm.X}}` fields
  only: `name`, `postal_address`, `phone`, `attorney_name`,
  `debt_relief_statement`, `ad_label` — the brand's when the campaign is sent
  as one ("A brand's marketing emails" above); the other `firm` fields in the
  table below do not exist in it, and it has no `{{brand.X}}`. A message whose
  body uses a field it does not have is not sent, and the preview shows the
  field as unresolved.
- The **client portal** — the firm's identity, today. The portal is built to
  show a brand when it is opened on that brand's own portal address (its
  logo and browser-tab icon on every portal page, and a login code named
  and sent as the brand), but no brand has a portal address yet,
  so every client sees the firm's portal. **Cards:** each portal has its
  own — a card is made for the firm's portal or for one brand's (Portal
  Manager → Cards, the Portal picker), and a brand's portal starts with none.
  **Which cases they see:** each portal shows its own —
  the firm's portal shows only cases with no brand, a brand's portal only
  that brand's. So a case you give a brand disappears from the client's
  portal until that brand has a portal address of its own; a client with
  cases under the firm and under a brand signs in to each. `{{brand.*}}` is
  refused in portal cards, and in e-sign fields (an e-sign template's firm fields follow the
  case's brand by themselves — "Documents for a brand's case" above).
- **Workflow steps** in a run that is tied to no appointment and no case. A workflow
  step can use `{{firm.*}}`, `{{brand.*}}` and `{{staff.*}}`, but the brand
  and the person come from the run's own appointment or case — set on the
  workflow under *Edit Workflow → What a run is about*
  ([Workflows](../03-YisraFlow/02-workflows.md#what-a-run-is-about--its-contact-case-and-appointment)).
  A run tied to neither is the firm's. No `|default:` or `|phone` there. One
  near miss: a `send_email` step that uses a *design* fills the design's merge
  tags for the contact only, so `{{firm.*}}` inside the design is always the
  firm's.
- **The responsible attorney, the debt-relief statement and the "Advertisement"
  label outside a marketing email.** In every other message —
  appointment texts, sequence and workflow steps, operational campaigns —
  `{{firm.attorney_name}}`, `{{firm.debt_relief_statement}}` and
  `{{firm.ad_label}}` are the law firm's, whatever the brand's marketing footer
  says. Do not use them in such a message for a brand that is not the law firm.
- **The browser-tab icon of a dead link.** A booking link whose view is gone
  and a manage link with a bad token show the icon of the brand whose web
  address they were opened on, else the firm's.

## Placeholders: `{{firm.*}}` and `{{brand.*}}`

Two families, usable wherever a message is filled in for an appointment — a
view's confirmation template, the staff confirmation, the manage-page texts and
sequence steps (see [Variables & templating](../03-YisraFlow/06-variables-templating.md)).

- **`{{firm.X}}` is merged**: the appointment's brand's value when the brand has
  one, else the firm's. It always has an answer where the firm does. Write
  templates with this one.
- **`{{brand.X}}` is the brand's own value only**: empty when the appointment
  has no brand, or the brand leaves that field blank. Use it with `|default:`
  when the fallback should be something other than the firm's setting.

| Field | `{{firm.X}}` — brand, else firm | `{{brand.X}}` — brand only |
|---|---|---|
| `name` | the brand's name, else the firm's | the brand's name |
| `phone` | the brand's phone, else the firm's (add `\|phone` to format it) | the brand's phone |
| `email` | the brand's contact email, else the firm's | the brand's contact email |
| `postal_address` | the address on one line | the brand's address on one line |
| `logo_url`, `site_url` | logo and website addresses | the brand's |
| `public_url` | the address client links are built on, e.g. `{{firm.public_url}}/m/{{appts.appt_manage_token}}` — this one and not `site_url`, which is stored with a closing `/` and would give `//m/…`. The brand's public site address; with none, the brand's main public host (Addresses), else the firm's | the brand's |
| `sms_from` | the brand's text line, else the firm's default text line | the brand's text line |
| `email_from` | the brand's sending address, else the firm's default sender | the brand's sending address |
| `slug`, `favicon_url`, `accent_color` | — | the brand's |
| `attorney_name`, `debt_relief_statement`, `ad_label` | the firm's — except in a marketing campaign sent as a brand, where each is what the brand's **Marketing email footer** sets | — |

**The idiom for a sender.** A reminder that should come from the brand's line
for a branded appointment and from the provider's own line otherwise:

```
From:  {{brand.sms_from|default:{{users.default_phone}}}}
```

`{{firm.sms_from}}` would instead fall back to the firm's default text line.
The same shape works for any field: `{{brand.name|default:our office}}`.

**`{{staff.X}}` is the person the message is from**: the appointment's provider,
else the case's staff, else the brand's default person, else the firm's
**Default staff** — the first of them who is an active user. `{{staff.name}}`,
`{{staff.fname}}`, `{{staff.email}}`, `{{staff.phone}}`; the full list is in
[Variables & templating](../03-YisraFlow/06-variables-templating.md). A case's
staff is the **Staff** box on the case page (below).

An unknown field, or a `{{brand.X}}` with no brand and no default, is left in
the text as written — test a template with one branded and one unbranded
appointment before relying on it.

## Set up a new brand

1. **Decide the senders first.** A text line must be one of the firm's active
   phone lines with a credential, enabled for
   texting at the carrier and registered for it. An email address must be one of
   the firm's sending addresses (it needs sending credentials, and its domain
   needs SPF / DKIM / DMARC). Neither is required: a blank inherits the firm's.
2. **Create the brand** — More → YisraCase Config → Brands → **New brand**.
   Name and slug are required. Fill in what differs from the firm: phone, email,
   logo, website, address, the two senders, and the **public site address** if
   client links should be on the brand's own site.
3. **Write its manage-page texts and fallback link**, or leave them blank to
   use the firm's. Read the firm's first (Settings → Booking): if they name the
   firm or link to the firm's booking page, a blank here sends that to the
   brand's clients. A brand with no fallback link of its own shows the firm's.
4. **Point its booking views at it** — Booking Manager → the view → **Brand** →
   Save. Appointments booked from then on carry the brand; earlier ones do not
   change.
5. **Check each view's confirmation template.** Replace a typed firm name,
   number or link with `{{firm.name}}`, `{{firm.phone|phone}}` and
   `{{firm.public_url}}/…`, so the one template is right for any brand.
6. **Check the sequences those appointments start** (reminders): the wording,
   and each client step's *From* — use the sender idiom above.
7. **Test with one booking.** Book through the view with your own number and
   address, then check: the confirmation's sender and wording; the manage link
   opens with the brand's logo, phone and fallback button; cancel it and read
   the text that follows; and in Reports (or ask Casey) that the appointment's
   `brand_id` is the brand's. A reply to the brand's line lands in YisraCase
   like any other line's — decide who watches it.

To take a brand off a view, set the view back to *The firm (no brand)*.
Appointments already booked keep the brand they were booked under.

## The list

Active brands first, then retired ones, marked **Retired**. Click a brand to
open it below the list. **New brand** (in the list's header, and in the top bar)
opens a blank one.

## A brand's fields

| Field | What it is | Blank means |
|---|---|---|
| **Name** | The brand's public name. Required. | — |
| **Slug** | A short key for staff and reports: lower-case letters, numbers and hyphens. Never shown to a client. Required, and unique. | — |
| **Phone** | The number a client is told to call. A 10-digit US number. | The firm's phone |
| **Email** | The contact address shown to clients. | The firm's email |
| **Documents email** | Where this brand's clients are told to email documents, in the document-request message of the sending form. | This brand's email; if that is blank too, the message names no address — only the upload link. Never the firm's. |
| **Logo URL**, **Website** | Full `http(s)://` addresses. | The firm's logo / website |
| **Postal address** | One line of the address per line, up to 6. | The firm's address |
| **Texts come from** | The phone line a branded text is sent from. Pick one of the firm's active lines; the line must have a credential to send with. | The firm's default text line |
| **Email comes from** | The address a branded email is sent from. Pick one of the firm's sending addresses. | The firm's default sender |
| **Default person** | The staff member a branded message is from — `{{staff.name}}` and its kin — when it has no appointment (or the appointment's provider is no longer active) and its case names nobody. A booked appointment always has a provider, so this is for messages about a case. Pick an active staff member; a person who has since been deactivated stays, marked *(inactive)*, until you change it. | The firm's **Default staff** setting |
| **Text after a client cancels / reschedules** | The message sent after a client uses the manage page, from the brand's text line. `{{placeholders}}` work, as in the firm's own messages. Up to 2000 characters. | The firm's message |
| **Fallback link** and its **button text** | Where the manage page sends a client when there is nothing to manage. The button text is optional and is only used with a link. | The firm's fallback link; with none there either, the brand's website |
| **Address for client links** | What `{{firm.public_url}}` gives a template for this brand's appointments, like `https://example.com` — `https`, and no path. It must be one of the firm's own addresses — a public or app address on the Addresses screen, or the firm's app address — because client links are written on it; any other site is refused when you save. An address a brand already holds is kept until you change it. | The brand's main public host, when the Addresses screen lists one for it; otherwise the firm's own site address |
| **Browser-tab icon URL** | The small icon a browser shows on the tab of the brand's booking pages and of the manage page of its appointments. One image file serves every size, so use a square PNG of 180 pixels or more (a phone's home-screen icon ignores an `.ico` or SVG), at an `https://` address — the pages are served over https and a browser will not load an `http://` icon on them. | The pages' built-in icon (the firm's) |
| **Share image URL** | The picture shown when a link to one of the brand's booking pages is pasted into a text message, a chat or a social post. A PNG or JPG of 1200 × 630 at an `https://` address. An SVG is refused: apps do not show one in a link preview. A booking view may set its own share image, which wins. | The logo — unless the logo is an SVG: then the preview has no picture |
| **Colour** | The brand's colour on its public pages: the headings, button and progress bars of its document-request page, the heading of its short links' "link unavailable" page, and a booking page — and the manage page of its appointments — whose view sets no colour of its own (a view's own colour wins). Buttons in that colour carry white text, so pick one dark enough to read white on. A `#` and six hex digits, like `#8c52ff`. Blank = each page keeps its usual colour. |
| **Marketing email footer** — responsible attorney, debt-relief statement, Advertisement label | What a marketing email sent as this brand says in each of the three closing lines: the firm's, none, or the brand's own text (up to 150, 500 and 60 characters). See "A brand's marketing emails". | These are not blanks: each line is the firm's until you choose otherwise |

Under each field the tab shows what a blank inherits — *Blank = the firm's:
(248) 555-0100* — when it can read the firm's current value. Where it cannot
(the value is not set, or you may not read that setting), it says *Blank = use
the firm's.*

**Saving.** **Save** is on the brand itself, not in the top bar. A new brand
sends every field; an edit sends only what you changed. The server checks each
value, and its message is shown as written — "Text-from number … has no
credential to send with", "A brand with this slug already exists". Your edits
stay in the form until they are saved or you press **Cancel**. Opening another
brand, or Refresh, asks before discarding unsaved changes.

**Clearing a field** is how you go back to the firm's value: empty it and save.

## Retiring a brand

There is **no delete**. Booking views and appointments point at their brand, so
a brand that is no longer wanted is **retired**: it stays on the records that
already use it — their texts, emails and manage page keep the brand's name,
senders and links — and is no longer offered for new booking views. **Retire this
brand** asks first; a retired brand shows **Restore this brand**, which puts it
back. Save or cancel any unsaved edits first — the button waits for that.

## Giving a booking view its brand

In the **Booking Manager**, a view's editor has a **Brand** picker: *The firm
(no brand)*, then every active brand. Appointments booked through the view are
stamped with that brand, and keep it if the view is later edited — see
[Booking & Scheduling](../06-Client-Facing/04-booking-and-scheduling.md).

## API

| Route | Methods | Notes |
|---|---|---|
| `/api/brands` | GET, POST | Every brand, active first / create. Any staff member reads; writes need *firm settings*. |
| `/api/brands/:id` | GET, PATCH | One brand / partial update. Retire is `PATCH {"active": false}`. There is no DELETE. |
| `/api/appts` | POST | `brand_id` in the body stamps the new appointment: `null` or absent is the firm; an active brand's id; a retired or unknown brand is a 400. |

Send `null` (or an empty string) for a field to clear it. Errors are
`{status:"error", message}` with 400 (a refused value), 403, 404 or 409 (a
duplicate slug).
