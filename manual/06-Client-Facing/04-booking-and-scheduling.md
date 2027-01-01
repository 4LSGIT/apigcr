# 4 — Booking & Scheduling

## For operators

A **booking page** is a public URL a client can open to pick a time and book it
themselves. No login, no back-and-forth.

```
4lsg.com/book/<slug>      the full URL
4lsg.com/b/<slug>         a permanent short alias — same page, not a redirect
```

Both work forever; neither is deprecated. The short one exists because an SMS
tap shouldn't pay for an extra round trip, and because the address bar keeps the
short link the client was actually sent.

Three things combine to decide what a visitor sees:

| Piece | Managed at | Answers |
|---|---|---|
| **Booking view** | More → Booking Manager | What is being booked — length, type, who can host, how the page looks |
| **Working hours** | More → Availability Manager | When each staff member normally takes appointments |
| **Blocks** | Availability Manager → Each person | One-off unavailability of one person |
| **Closed days** | Availability Manager → The firm | Days nobody can be booked; [the same list](../03-YisraFlow/07-calendar-service.md) automated messages follow. Quiet days stay bookable |

Free time is then computed from *five* sources at once: working hours, personal
blocks, the firm's closed days, existing appointments, and events. Anything on any of
them removes the slot.

### Setting up a booking page

1. **Availability Manager** — give each host their weekly working hours. Without
   these, nothing is ever bookable.
2. **Booking Manager → new view** — pick the slug, the appointment type and
   length, and who can host.
3. Choose a **provider mode**:
   - `fixed_one` — one named person.
   - `client_choice` — the visitor picks from a list.
   - `any_auto` — we pick for them.
4. Set the **guard rails**: `min_notice_min` (how soon is too soon),
   `horizon_days` (how far ahead), `granularity_min` (slot spacing),
   `buffer_min` (padding around existing appointments).
   **Times shown per day** (optional) makes the page show only that many of each
   day's open times, spread across the day; blank shows them all. It is a
   display limit, not a cap on bookings: when a shown time is booked, another
   open one takes its place. Reloading the page shows the same times. Where the
   visitor picks the host, the number is per host. A client rescheduling from
   their manage link, and staff, still see every open time.
5. Brand it — title, subtitle, accent colour, logo, thank-you HTML, footer.
   Thank-you HTML and the footer go onto the page as written, so on Save the
   manager checks them for a tag that is never closed, a closing tag missing
   its `<`, or a `mailto:` link with no `@`, and asks before saving one.
6. Decide what happens after: confirmation SMS and/or email, an optional
   YisraHook, and a `source_tag` that lands on the appointment.
7. If the page belongs to one of the firm's other public faces, pick its
   **Brand**. *The firm (no brand)* is the default. The picker offers the active
   brands; a retired brand appears only on a view that already has it, marked
   *(retired)*. Brands are set up in YisraCase Config → Brands — see
   [Brands](../05-Subsystems/18-brands.md). The views list shows a view's brand
   beside its title.

   **Addresses** lists the friendlier addresses that open this view (for
   example `4lsg.com/book`) besides its own `/b/<slug>` link. It is read-only
   here: addresses are set up under More → Landing Pages → Addresses — see
   [Landing pages](06-landing-pages.md).

   If the brands cannot be loaded when the manager opens, the picker shows the
   firm only, says so, and is locked: saving the view then leaves its brand as
   it was. Reload the page to change it.

   A view's brand decides how its bookings reach the client: the confirmation
   goes out from the brand's text line and email address (the firm's where the
   brand has none), `{{firm.name}}`, `{{firm.phone}}` and `{{firm.public_url}}`
   in the confirmation template are the brand's, and the appointment keeps the
   brand for its reminders and its manage page. Write the template with those
   placeholders instead of a typed name, number or link and it is right for
   any brand. Changing a view's brand affects bookings made from then on.

8. Decide whether a booking **creates a case** (*Create a case when someone
   books*). *No* is the default: the appointment is linked to the contact only.
   *Yes — <case type>* gives every booking on the view a case — see the next
   section. Pick it for any view whose reminders, intake link or other
   automation need a case.

9. Optionally add **Questions** — up to five things the page asks after the
   contact details. See "Questions on a booking page" below.

The Booking Manager's **Link**, **Embed** and **Mint** buttons always copy the
public short form, `4lsg.com/b/<slug>`, even though you are working in
`app.4lsg.com`.

### After booking: thank-you, then an optional thank-you page

The visitor always sees the view's **thank-you message** first, centred under
the view's logo (its own, else its brand's). Then:

- **On the booking page itself** (a link to `4lsg.com/b/<slug>`) — if the view
  has a **Redirect after booking** (Thank-you section of the editor, `https://`
  only), the visitor goes there after a short pause; otherwise they stay on the
  thank-you message. One exception: a visitor who is being told that text
  messages to their number are turned off (below) gets a **Continue** link to
  that page in place of the automatic move.
- **Embedded on a website** — the website's embed code (from **Embed help**)
  sends the visitor to the page in its `THANK_YOU` line. Left empty, the view's
  **Redirect after booking** applies. A website without the embed code's script
  keeps the visitor on the thank-you message.

A link cannot name its own thank-you page. That would let a scammer send a
genuine `4lsg.com` booking link that ends on a fake "pay your deposit" page. For
a different thank-you page, make a generic thank-you page in Landing Pages and
point the view at it, or make a separate booking view for each site.

### What the visitor is offered besides the time

- **Add to calendar.** The thank-you message is followed by two links:
  **Add to calendar** downloads a calendar file (`appointment.ics`) that Apple
  Calendar, Outlook and most others open, and **Google Calendar** opens Google's
  own "new event" form, filled in. The entry says what the page says: the
  appointment type, the brand's name (the firm's without a brand), the time and
  how the meeting is held (by phone, by Zoom, in person). It carries no name,
  number or address of the client. The same two links are on the appointment's
  [manage page](03-self-service-links.md) for as long as it is scheduled.
- **Their own time zone.** Every time on the page is the firm's clock, and the
  page says so ("Times shown in Eastern Time"). A visitor whose device is on a
  different clock is also told that on the time step, and once they pick a
  time they see it on their own clock beside it — "2:30 PM Eastern Time —
  11:30 AM your time (Pacific Time)" — on the details step and again under the
  thank-you. A visitor on the firm's clock sees nothing extra. The appointment
  booked is the same either way: the second time is shown, never sent.

### Questions on a booking page

A view can ask the visitor up to five questions of its own, after the contact
details and before the Book button — "Are your wages being garnished?", "How
did you hear about us?". Set them up in the Booking Manager, under
**Questions (optional)** in the view's editor:

- **+ Add question** adds a row: the question as the visitor reads it, the kind
  of answer, and whether it is **Required**.
- Four kinds of answer: **Short text** (one line, up to 200 characters),
  **Long text** (up to 1,000), **Yes / No**, and **One choice from a list** —
  for that one, type the options one per line (2 to 12 of them).
- The arrows change the order; **×** removes a question. Five is the most.
- A view with no questions asks nothing, as before.

The visitor must answer a required question to book; the page says which one
is missing. Every other question may be left blank.

**Where the answers are.** They stay with the appointment:

- on the **appointment's form**, in a block called **Intake answers** — every
  question as it was worded when the visitor saw it, with the answer (a blank
  one reads "(no answer)");
- in the appointment's **log entry** ("Created"), one line per question —
  *Intake 1: Are your wages being garnished?* with the answer *Yes*;
- in the view's **YisraHook**, when it has one, as `answers`.

They are not put in the appointment's note, and — unless you say so for a
question (next heading) — not on the contact or the case. They are a record of
that booking: changing or removing a question
later does not change what an appointment already holds. An appointment that
is rescheduled gets a new row, and the answers stay on the original one (and
in its log entry).

Changing a question's wording keeps it the same question; removing it and
adding a new one makes a new question. Either way, earlier appointments keep
what they were asked.

**A different phone number.** When a visitor types an email address the firm
already has and a phone number it does not, the booking goes to the contact
with that address and the contact's phone number is left alone. The number
they typed is shown with the answers — "Phone typed on the booking page … the
contact's number was not changed" — and in the log entry, so staff can decide
whether to add it to the contact.

**Also saving an answer to a custom field.** Each question row has a picker,
**Also save the answer to**. Left at *nowhere else*, the answer stays with the
appointment only. Pick a custom field and the answer is also written to that
field of the contact — or of the case the booking opens or joins:

- **Contact fields** are always offered. **Case fields** are offered only while
  the view has a case type under *Create a case when someone books*; a view
  that creates no case cannot save to a case field, and the save says so.
- Only fields the answer fits are offered: a **Yes / No** question saves to a
  *yes/no* field; **One choice from a list** to a *select* field whose active
  options include every option of the question (or to a *text* field);
  **Short text** to a *text* field. **Long text** is saved nowhere else, and
  number, date and multi-select fields take no answer.
- A field with a **default value** is not offered: every new contact or case
  already holds that value, so an answer could never be saved to it.
- Two questions cannot save to the same field.
- The fields are the ones under Config → Custom fields. A booking page never
  creates a field.

**An answer only ever fills an empty field.** It never replaces a value:

- the field holds nothing → the answer is saved. On the appointment, the
  answer reads *Saved to Court (case field)*;
- the field already holds the same value → nothing happens (*Already on file
  in …*);
- the field holds **another** value → the field is **not changed**. The
  appointment's Intake answers and its log entry say *Differs from the value on
  file in …; the field was not changed*, and IT gets one warning alert for the
  booking naming the fields (never the answers), so somebody compares the two;
- a question left blank writes nothing.

One more case is held back: a visitor matched to a contact **by email only**
(they typed a phone number the firm does not have for that contact). That may
be somebody else using a known address, so nothing is written to the contact
or to a lead that already existed — a case that this booking opened is still
filled. The appointment says *Not saved to …: the visitor was matched to the
contact by email only*, with the same alert.

If the field is retired, changes type, or loses an option the question offers,
the page keeps booking and writes nothing to that field; IT gets an alert
naming the view, and the question's picker shows the field as *no longer
available* until you pick again. The visitor never sees any of this: the page
looks and answers the same whether or not a question saves anywhere.

### Text message consent on a booking page

A view can show the visitor the firm's wording about text messages, directly
above the Book button. Set it in the Booking Manager, under **Text message
consent (optional)** in the view's editor:

- **Off** — nothing is shown. This is every view until someone changes it.
- **Show a notice** — the wording is shown; there is no box to tick.
- **Require a checkbox** — the wording is shown beside a checkbox, and the
  visitor cannot book until it is ticked. The page tells them so.

**Consent wording** is the text the visitor reads: up to 600 characters, plain
text (a new line is kept; nothing in it becomes a link or formatting). It is
required for a notice or a checkbox. The firm's attorney approves the wording;
YisraCase supplies none. There is no "optional" checkbox: the wording either
informs, or must be agreed to.

**What is kept.** Every booking on a view with a notice or a checkbox keeps
the wording exactly as it was shown, with the tick, the time, the web address
the page was served from, and the visitor's network address and browser:

- on the **appointment's form**, in **Intake answers** — "Text message
  consent — the visitor ticked the checkbox under this wording", then the
  wording;
- in the appointment's **log entry** ("Created"), one line, *Text consent*;
- in the **consent record** of the phone number, as an opt-in whose source is
  the booking page (on the contact's page, the number's **history**).

Changing the wording later does not change what an earlier appointment holds.

The consent record gains its entry only for **the contact's own number**. A
visitor matched to a contact by email who typed a different number (above)
gets no entry for either number; the wording shown is still kept on the
appointment.

**A number that has opted out stays opted out.** If the number has stopped
text messages — the person texted STOP, or staff ticked its opt-out — a
booking does not turn them back on, whatever the page showed or the visitor
ticked. Only the person, by texting START, or staff can. What happens instead:

- the appointment is booked as usual;
- the booked screen tells the visitor that text messages to their number are
  turned off and that texting START to the firm's (or the brand's) text number
  turns reminders back on; the confirmation email, when the view sends one,
  says the same. On a page with a **Redirect after booking** the visitor is
  shown a **Continue** link in place of being moved on, so the line can be
  read;
- staff get one alert naming the contact — no confirmation or reminder text
  will reach that number, so reach them another way.

That line is shown for any view, with or without consent wording, and only
after an appointment was really booked. Nothing on the page before that —
the form, the times offered, an error — differs for an opted-out number.

### A booking that creates a case

A view set to *Yes — <case type>* attaches every booking to a case, so that
the appointment's reminders and the automations that read the case have one.

- **An open lead of the view's case type is joined.** If the person already
  has a lead of that type in the intake pipeline that is still open, the
  appointment goes on that case. Open means the case's latest pipeline stage
  is any intake stage except *Dead lead* — Lead, Reached out, Contact made,
  Consult booked, Intake complete, Consult held, Contract sent, No show, Not
  eligible yet, Not interested — and the case is not Closed or Concluded. A
  lead of another type, or one with no type yet, is left alone: a person with
  an open Bankruptcy lead who books on a Mediation view gets a second,
  Mediation case. Two leads that turn out to be one matter are merged by
  staff.
- **Otherwise a new case is opened**, of the view's case type, with the person
  as its Primary contact. It is a new case even when the person has an older
  case of the same type: a retained client, a dead lead and a case the
  pipeline never touched are all left alone. The new case starts as a Lead and
  moves to Consult booked the way any intake case with a consultation does.
- The case is made only for a real booking: after the time has been checked
  and found free. A visitor who loses the slot, and a request the page drops
  as abuse, create nothing.
- **If the case cannot be made, the booking is refused.** The visitor sees the
  page's ordinary error message and can try again; no appointment
  is written, and IT gets an alert naming the view. The usual cause is a view
  that names a case type the firm has since removed from YisraCase Config →
  Types & Subtypes. The Booking Manager shows such a view's type as *(not a
  current case type)* and says bookings on it are refused until another is
  picked; saving the view without touching the setting keeps it as it is.
- **A new case takes the view's brand.** A view that belongs to a brand
  stamps that brand on the case it opens, as it does on the appointment, so a
  contract, a document request or the portal for that case speak for the
  brand the person booked with. A lead that is joined keeps the brand it has,
  set or not; staff change it on the case. If the view's brand has been
  retired, the booking still goes through: the case is opened with no brand
  and IT gets a warning naming the view.

The picker lists the firm's case types. A view can only be saved with one of
them (or with *No*).

### How a booking link looks when it is shared

Pasted into a text message, an email or a social post, a booking link shows a
small preview. It is made from the view: its **title**, its **subtitle** as the
description (without one, "Book an appointment with" and the brand's or firm's
name) and a picture. The picture is the view's **Share image URL**; without
one, its brand's share image (YisraCase Config → Brands); without either, the
**logo** (the view's own, else its brand's). A share image is shown large,
a logo small. Use a PNG or JPG of 1200 × 630 at an `https://` address. An SVG
is never used — apps do not show one in a preview — so a view whose only
picture is an SVG logo has a preview with no picture until it or its brand is
given a share image. The browser
tab carries the same title and, when the view's brand has an icon, that icon.
Apps keep a preview for days once they have read it, so a changed title or
logo shows on new links at once and on already-shared ones when the app next
looks. A view that is switched off has no preview of its own.

### Putting a booking page on another website

**Embed help** (next to **+ New View**) opens a popup for one view with three
things to copy:

- **Embed code** — the booking box plus a short script. Paste both where the
  form should appear and fill in `THANK_YOU` (a relative address such as
  `/thank-you.html` is fine). The script listens only to its own booking box,
  so it names no domain and works on any website. One embed per view per page.
  The box **follows the form's height**: the `height:700px` in the code is
  only the size before the form has loaded; after that the script grows and
  shrinks the box with each step, so the list of times never scrolls inside a
  fixed frame, and when a step changes while the top of the box has scrolled
  off the screen (a long list of times, then the short details form) it
  scrolls the box back into view. An older embed without this script keeps
  its fixed box and still books.
- **Link instead** — the booking page's address; after booking it follows the
  view's **Redirect after booking**.
- **Instructions for an AI assistant** — both, as plain instructions, for when
  an AI builds the page.

### Telling websites apart: `?src=<tag>`

One view can sit on several websites. To know which site a booking came from,
add `?src=<tag>` to the box's address (or to a link):
`https://4lsg.com/b/bk-consult?src=ditchurdebt`. The booking then lands with
`appts.appt_source` = `<the view's source tag, or its slug>:<tag>` — here
`bk-consult:ditchurdebt`; a view with the source tag `test-consult` would give
`test-consult:ditchurdebt`. Without a tag, `appt_source` is the view's source
tag, or empty, exactly as before.

A tag is letters, digits, `-` and `_`, up to 30 characters, starting with a
letter or digit; case and surrounding spaces are ignored (`DitchUrDebt` →
`ditchurdebt`). Anything else is **ignored**: the booking goes through,
untagged, and nothing is shown to the visitor. The value is cut to the
column's 60 characters from the view's end, never the tag's. A tag changes
nothing but that one column: not the thank-you, not the redirect, not the
branding, and it is never a redirect itself. Automations that read
`{{appts.appt_source}}` see the tagged value.

### Counting bookings per page

Every appointment booked through a view records which view it came from
(`appts.appt_view_id`), whatever the slug is later renamed to. That is the
column to count by. `appts.appt_source` holds the view's **source tag** (empty
when the view has none), with `:<tag>` appended when the embed or link carried
a `?src=<tag>` — the one way to tell which website the visitor was on. Page
visits are counted separately (next section). A client's own reschedule or rebook through the manage
link creates a new appointment that carries both the view (`appt_view_id`) and
`appt_source`, so the count follows the booking (successors created before
2026-11-25 have no `appt_source`; `rescheduled_from_appt_id` links them back to
the original row).

### Counting visits to a booking page

Every time a booking page is opened and shows its calendar, the page reports
one visit. The firm can then see how many people reached a page and how many
of them booked, and where they came from.

**What is recorded for a visit:** which booking page, the host name it was
opened on, the time, and — only when the page's own address carries them —
the `?src=` tag, `utm_source`, `utm_medium` and `utm_campaign`, whether the
visitor arrived from a Google or a Facebook ad (the address carried a `gclid`
or an `fbclid`, or the `ad=google` / `ad=facebook` a landing page's link
carries), and the host name of the site the visitor came from (for a
page built into another website: that website).

**What is never recorded:** the visitor's IP address, their browser, the full
address of the page or of the site they came from, the ad's click id, and
anything that says who the visitor is — a personal booking link (`?c=`) is
counted like any other visit, with nothing of the link kept. To count how many
different visitors came in a day, a visit carries a short code worked out from
the address and the browser with a random key that is replaced every day (UTC)
and deleted after its second day: the same visitor reads the same within one
day, and nothing connects one day to the next.

**What is not counted:**

- A link preview in a messages app, and most robots: they fetch the page and
  run none of it, so they report nothing.
- A page that shows "This booking link is no longer available".
- A visitor whose browser blocks the report. The page books all the same.

Reloading the page is a new visit. The page never waits for the report, shows
nothing about it, and stores nothing in the visitor's browser.

The count is collected from the day this was installed; nothing before that
day can be recovered.

### Reading the numbers

**Booking Manager** shows the count in its list, one cell per booking page:
**Visits → booked**, for the last 7, 30 or 90 days (the selector above the
list; 30 to begin with). The days are the firm's own: "the last 7 days" is
today and the six days before it, from midnight in the firm's time zone.

| What you see | What it is |
|---|---|
| **Visits** | How many times the page was opened and reported it (the section above). Reloading counts again. |
| **Booked** | Appointments made on that page in those days, counted by the day each was **made**, not the day it is for. A canceled or missed appointment still counts: the booking happened. An appointment the client later moved counts once, on the day it was first made. |
| The percentage | Booked ÷ visits. |
| **Sources** | Opens a list for that page: the same two numbers for each `?src=` tag, then the visits by `utm_source`, `utm_medium`, `utm_campaign`, by the site the visitor came from, by ad click (Google or Facebook), and **by host** — the domain the page was opened on. Each list shows its ten biggest values and puts the rest on one line. |

**What the numbers are not:**

- **The percentage is not exact, and it can be over 100%.** Visits and bookings
  are counted separately and are not matched one to one. A booking counts even
  when its visit did not: it was made before visits were counted, the
  visitor's browser blocked the report, the visitor opened the page on an
  earlier day than the window covers, or booked twice from one open page.
  Read it as a comparison between pages and between sources, not as a
  measurement.
- **Visitor-days are not people.** The Sources list says, for example, "120
  visits on 95 visitor-days". The same visitor on the same day is one
  visitor-day however often they open the page; the same visitor on two days
  is two, because nothing connects one day to the next. "Day" here is the UTC
  day, not the firm's. A visit with no address to tell it apart by is counted
  as its own visitor-day.
- **A source with bookings and no visits** is a tag that was booked with but
  whose visits were not counted (the same reasons as above). A dash in place
  of a visit number means the page had more tags than are read (50) and this
  one's visits are inside "Other tags".
- **Tags and utm values are whatever the visitor's address said.** Anyone can
  open a booking page with an invented tag. Sources with bookings are listed
  first for that reason: a booking cannot be invented by the thousand.
- **By host is where one page on two domains comes apart.** A booking page
  opened on the firm's own name and the same page opened on another domain
  attached to the firm (a brand's, a client's own) are two lines there. The
  host is what the visitor's browser asked for; "(none)" is a visit whose
  request named no host that reads as one.
- **Only booking pages are shown here.** A landing page's visits are in
  **Landing Pages** (chapter 6, "Reading a page's visits").

If the counts cannot be loaded, the cells show a dash and the rest of Booking
Manager works as usual.

### Where one appointment came from

An appointment booked on a booking page keeps a copy of the visit it was
booked on. Open the appointment: a **Came from** line shows, as far as the
visit had them, the `?src=` tag, the three utm values (a dash for one that was
missing), the site the visitor came from, whether it was a Google or Facebook
ad click, and the host the booking page was served on. A visit with none of
these reads "a direct visit". The line is read-only.

There is no line when the appointment has no visit: it was made by staff, by
an automation or on the client's manage link; the visitor's browser blocked
the visit report; the page had been open for more than a day; or it was booked
before this was installed.

- **One visit, one appointment.** A visitor who books twice from one open page
  gets the line on the first appointment only.
- **An appointment the client moved** keeps its line on the first appointment;
  the new one has none (its **Source** is carried as before).
- The values are whatever the visitor's address said, as in the Sources list.
- Booking Manager's percentage is still a comparison, not an exact share: it
  does not use this link yet (`ref/plans.md`, "From the leads arc — L3").

### Two ways a visitor is identified

- **`public`** — anyone can book; the page collects name and contact details.
- **`prefill`** — the link carries a per-contact token (`?c=…`) so we already
  know who they are and the form comes pre-filled. Mint one from a contact with
  **Booking link**.

### Duplicating a view

**Duplicate**, on a view's row, opens the new-view form filled in with
everything that view has. Only the slug is blank: type one and Save. Nothing is
created until then, and the original is not touched. The copy has its own link,
so friendlier addresses and existing embeds still open the original.

### Deleting a view doesn't delete it

Booking views **soft-delete** (`active = 0`), unlike pages and redirects which
hard-delete. Views get embedded as iframes on third-party sites, so a hard
delete would break somebody else's page with no way to notice. Deactivating
takes the page out of service and leaves the row.

### Why a slot you expected isn't offered

Work down this list — it's ordered by how often each one is the answer:

1. **The host has no working hours** for that weekday.
2. **`min_notice_min`** rules it out as too soon.
3. **`horizon_days`** puts it beyond the bookable window.
4. **`buffer_min`** — an existing appointment pads outwards on both sides.
5. A **block** (personal or firm-wide) covers it.
6. An **event** — not just appointments — occupies it.
7. The slot doesn't land on a **`granularity_min`** boundary.
8. The page has **Times shown per day** set, and this open time isn't one of
   those picked.

### Anti-abuse, and the one symptom it causes

The public endpoint is defended against bots, and one of those defences will
occasionally confuse a real person:

- **Rate limits** — 5 posts / 10 min / IP; 30 config-or-slot reads / min.
- **Honeypot** — a hidden field a human never fills.
- **Minimum fill time** — the page is stamped when it loads; a submission
  arriving in under 3 seconds is treated as a bot.

Bot-flagged submissions get a **silent fake success**: the normal thank-you
page, nothing booked. A bot can't tell the difference — but neither can a
person, so *"they say they booked and there's no appointment"* has this as one
possible cause.

The recoverable case is different and does say so: a page left open **more than
two hours** returns `stale_form`, and refreshing fixes it.

### Double-booking

Can't happen. Booking takes a per-host lock, re-derives the slot inside it, and
only then writes. If the slot went while the visitor was typing they get a clear
"that time was just taken" (409) rather than a second appointment.

---

## Technical reference

### Files

```
routes/booking.js                    Public: GET /book/:slug, /b/:slug, config, slots, POST, calendar.ics, visit
lib/shellMeta.js                     The link preview and title written into book.html / manage.html
lib/apptIcs.js                       The calendar file (.ics) and the Google Calendar link
routes/api.bookingViews.js           Staff CRUD for booking_views
routes/api.availability.js           GET /api/availability — the internal slots face
routes/availabilityAdmin.js          user_availability, availability_blocks CRUD; firm_blocks read
routes/api.closedDays.js             The firm's closed days, hours and holiday calendars
services/availabilityService.js      getSlots() — the definition of "free"
lib/bookingQuestions.js              The questions' rules, and the snapshot kept on the appointment
lib/bookingConsent.js                The text-consent rules: modes, wording, the evidence block
services/bookingConsentService.js    After a booking: the consent ledger write, the texts-off answer
services/bookingFieldService.js      An answer also saved to a custom field: the save check, the fill
lib/pageVisit.js                     What a page may report about a visit: six values, their shapes
services/pageVisitService.js         The visit row and the per-day visitor code
public/book.html                     The widget
public/bookingviewsmanager.html      Booking Manager
public/availabilitymanager.html      Availability Manager
```

### `getSlots()` is the definition of "free"

Both the public widget and the internal availability API call the same function,
so there is exactly one answer to "is this time open."

**Everything is firm-local wall time.** All five sources store firm-local, so no
UTC conversion happens anywhere in the module, and datetimes are fetched as
formatted strings so mysql2's `timezone:'Z'` fake-UTC wrapping never enters the
picture.

| Source | Storage | Note |
|---|---|---|
| `user_availability` | weekday + TIME | Inherently firm-local |
| `availability_blocks` | naive DATETIME | Per-person one-offs |
| `firm_blocks` | naive DATETIME | Firm-wide; written as FIRM_TZ wall time from the firm's closed days (`services/closedDaysService.js`) |
| `events` | DATE + TIME | Timezone suffixes are rejected on write |
| `appts.appt_date` | naive DATETIME | **Firm-local, not UTC.** `appt_date_utc` is the UTC twin but is NULL on legacy rows — never read it here |

**Buffer semantics (binding).** `buffer_min` pads each busy *appointment*
interval on both sides. A slot fits if `[start, start + appt_length)` lies fully
inside a free window. Buffer is **not** added to the fit test — that would
double-count — and it pads appointments only, not events, not blocks, not the
edges of the working window. The visible consequence: a slot may end exactly
where an appointment's front pad begins.

### Server-authoritative config

Everything that matters — length, buffer, granularity, min notice, horizon,
provider set — is re-derived from the `booking_views` row on **every** request.
The client never sends scheduling parameters. Provider is the single
client-influenced knob, and only in `client_choice` mode.

The config endpoint deliberately never exposes `buffer_min`, `min_notice_min`,
`source_tag`, `hook_id`, `confirm_template`, or (outside `client_choice`)
`provider_ids`. Of a view's questions it sends `id`, `label`, `type`,
`required` and `options` — the keys `lib/bookingQuestions.js` `forPage` names —
so a key added to a stored question later does not reach the public page by
itself.

### Anti-abuse mechanics

`GET /api/book/:slug/config` hands out `{ ts, sig }` where
`sig = HMAC-SHA256(JWT_SECRET, "tn=<firm id>;" + String(ts))` — the signature
covers the firm (tenant) whose booking page handed it out, so a pair from one
firm's page is refused on another's. The POST requires a valid pair with
`3s ≤ now − ts ≤ 2h`:

| Condition | Response |
|---|---|
| Faster than 3s | Silent fake success |
| Bad signature | `400 invalid_request` (tampered) |
| Older than 2h | `400 stale_form` (recoverable — refresh) |
| Honeypot `website` non-empty | Silent fake success |
| POST rate limit exceeded | Silent fake success |
| Read rate limit exceeded | Real `429` |
| Visit report rate limit exceeded (30 / min) | The visit route's one answer, nothing stored |

Client IP is the **last** `X-Forwarded-For` element (the GFE-appended peer), not
`cf-connecting-ip` — a request that reaches Cloud Run directly can set that header
itself, and keying on it gave every request its own bucket. `cf-connecting-ip` is
read only from a request that carries the front-door secret, and only once
`front_door_mode` is `accept` or `enforce` (`lib/frontDoor.js`; unset today).

### Concurrency

A per-provider MySQL named lock `book:<provider>` — per database, so the name
the server sees is `book:<provider>:<database>` (`lib/dbLock.js`) — held on a **dedicated pool
connection** — `GET_LOCK`, critical section and `RELEASE_LOCK` all on the same
session. Named locks are session-scoped, so a pool-level `db.query()` can
acquire on one session and "release" on another, leaking the lock. Inside the
lock the requested slot is re-derived through `getSlots` and only then does
`createAppt` run. Slot gone → `409 slot_taken`.

### Identity resolution on POST

In priority order: the `c` contact token (10–40 characters, `lib/token.js`
`PUBLIC_TOKEN_RE`) resolves the contact; an
invalid token falls through to the public path if public-identity fields were
also sent. The token lives in `contacts.contact_token` — renamed from
`booking_token` in 2026-08-17 because the same per-contact token now also
identifies contacts on video landing pages. The route path
(`POST /api/contacts/:id/booking-link`) is unchanged.

### Questions and answers

`lib/bookingQuestions.js` is the one place the shape is judged: the views API
uses it on save (a list it refuses is a 400 with the reason, never cut), the
booking route on read and on the POST.

A stored question is `{ id, label, type, required, options? }`: `id` matches
`[a-z0-9_]{1,24}`, is unique in the view, is made once by the editor and never
changes — an answer is keyed by it; `label` is 1–200 characters; `type` is
`short_text`, `long_text`, `yes_no` or `choice`; `options` (a choice only) is
2–12 different strings of 1–80 characters. Any other key is dropped on save.

The POST carries `answers: { "<id>": "<text>" }`. Order of the checks:

1. The drops that answer a fake success (rate limit, honeypot, too fast) come
   first, as before — a dropped request's answers are never read.
2. The answers are judged **before the contact is looked up or created**, so a
   refused answer creates nothing. Every value is proven to be a string before
   anything else is asked of it (a JSON body can hold an array or a number);
   the object may have at most five keys and only ids the view asks; text past
   its limit is refused, not cut; a Yes / No is `yes` or `no`; a choice is one
   of the view's options. `400 invalid_answers` for any of those,
   `400 missing_answer` for a required question left blank. The response is the
   code and nothing else: nothing a visitor typed is echoed.
3. Identity, the slot, the case, then `createAppt` with the snapshot.

`createAppt` (the `intake` argument; the booking route is its one caller)
does three things with the snapshot, the first two inside the appointment's
own transaction:

- stores it in `appts.appt_intake` with one `UPDATE` after the `INSERT` (the
  `INSERT`'s bound values are read by position elsewhere and are unchanged):
  `{ v: 1, view_id, view_slug, questions: [{ id, label, type, required,
  options?, answer }], typed_phone?, consent? }`. The questions are the ones
  shown at that moment. `answer` is text or `null`. A view that asks questions
  stores a snapshot even when every answer is blank, and so does a view with a
  consent mode (`consent`, next section); a booking with nothing to record
  (the view asks nothing and shows no consent wording, no typed number to
  keep) stores none, and the column stays NULL;
- adds its lines to the creation log entry (`Intake N: <label>` → the answer,
  `Phone typed`, `Text consent`), numbered so two questions with one wording
  stay two lines;
- hands the view hook `answers: [{ id, label, type, answer }]` on `created`,
  only when something was asked.

`appt.created` publishes the re-read row as `data`, so `data.appt_intake`
carries the snapshot to trigger rules.

All of it is a visitor's text. Every page that shows it writes it as text: the
booking page builds each question with `textContent`, the appointment form's
**Intake answers** block does the same, and the log table escapes each key and
value. Anything new that shows `appt_intake` does likewise — never `innerHTML`.

A stored list that no longer passes the rules (edited by hand in the database)
is ignored — the page books without asking — and raises a
`booking_view_questions_invalid` alert; the view stays up.

`typed_phone` is set only when the visitor was matched to a contact by email
(no contact had the typed number): the ten digits typed, which are stored
nowhere else. The contact's own number is not changed.

Not done: a reschedule or rebook successor carries no `appt_intake` (the
answers stay on the predecessor row); the two columns are not in the report
manifest (`lib/reportSchema/manifest.js`), so reports and Casey's `sql.read`
do not see them yet — see `ref/plans.md`, "From the leads arc — L2".

Migration: `scripts/leadsL2aMigrate.js` adds the two nullable `json` columns
(`ALGORITHM=INSTANT`, metadata only). It runs **before** the backend deploys:
a booking on a view that asks questions writes `appt_intake`, and the views
API writes `questions` by name.

### An answer saved to a custom field

A stored question may also carry `field_entity` (`contact` | `case`) and
`field_key` (a `cf_` key) — both or neither, inside `booking_views.questions`;
no migration. `lib/bookingQuestions.js` judges the shape (and refuses two
questions naming one field, and a `long_text` naming any);
`services/bookingFieldService.js` is everything that needs the registry or a
writer.

**The mapping is the view's configuration, not the page's.** `forPage` names
the keys `GET /api/book/:slug/config` sends, and the two are not among them;
the POST reads answers only. Nothing in a config, a refusal or a success body
differs with a mapping, a fill, or a value on file (`tests/leadsL2c.booking.test.js`
pins all three).

**On save** (`checkMappings`, from `validateView`), read fresh from
`field_defs`: the field exists and is active; a case field needs
`create_case_type` as it will be stored; the type fits —

| Question | Field type | Written |
|---|---|---|
| `yes_no` | `boolean` | `true` / `false` |
| `choice` | `select` | the active option's stored value (matched by value, else by label, letter case ignored); every option of the question must match one |
| `choice` | `text` | the option as written; every option must pass the field's rules |
| `short_text` | `text` | the answer; the field's max length and pattern judge each answer |
| `long_text` | — | never |

— and the field has no `default_value`. A mapping the row already holds, on a
question unchanged in id, type and options, is kept without asking the registry
(a field retired afterwards must not make the view unsaveable). A refusal is a
400 with a sentence naming the question.

**At booking** (`fill`, in `bookUnderLock` after the slot is re-verified and
the case found or made, before `createAppt`): each mapped answer goes through
`fieldDefService.validateValue` and then the ordinary writers with
`{ customFillOnly: true }` — `contactService.updateContact` and
`caseService.updateCase`, as user 0 (the system user the booking page creates
its contact and appointment as), `source: 'booking_page'` on `case.updated`.
In that mode a writer takes the record's row with `SELECT … FOR UPDATE`, sets
aside every key the locked row holds (`kept`), and writes the rest with
`JSON_INSERT`, which never replaces a held key; it returns `filled` and `kept`.
So a staff save racing the booking either committed first (read under the lock
and kept) or waits on the row and lands after — it is never overwritten. The
contact's log row, `contact.updated` / `case.updated` and their `changes` name
only what was filled; a fill that writes nothing leaves no trace on the record.

`fill` never throws and runs outside the appointment's transaction, so a
failure cannot roll a booking back. It runs before `createAppt` so that the
outcome is known when the appointment is written: the snapshot question gains
`field: { entity, key, label, outcome, reason? }` and the creation log entry an
`Intake N field` line, in the appointment's one transaction — no second write
to race the first. `outcome` is `filled`, `same`, `differs`, `no_answer` or
`not_written` (`reason`: `matched_by_email`, `invalid`, `stale`, `failed`). The
value on file is never copied into the snapshot. The cost of running first: if
`createAppt` then fails, a field can hold an answer for an appointment that was
not made, like the contact and the case made a moment earlier.

Alerts, all `source: 'app'`: `booking_field_review` (warning, one per booking,
after the appointment exists: `differs`, `matched_by_email`, `invalid` —
fields named, answers never); `booking_view_field_stale` (error: the view
needs fixing); `booking_field_write_failed` (error: a registry read or a
writer threw; the answers are on the appointment).

The appointment form's **Intake answers** block and the log line show the
outcome as text; the field's label is staff's own text and is still written
with `textContent`.

Not done (`ref/plans.md`, "From the leads arc — L2"): a review step where staff
accept a differing answer; number, date and long-text targets; the column
comments of `questions` and `appt_intake`.

### Text message consent

`lib/bookingConsent.js` is the one place the pair is judged
(`booking_views.sms_consent_mode`: NULL, `notice`, `required`;
`sms_consent_text`: plain text, at most 600 characters, required with a mode,
kept when the mode is NULL). The views API uses it on save (a refused pair is
a 400 with the reason; the wording is never cut). `loadView` uses it on read
(`view._consent`): a stored pair that fails shows nothing and raises a
`booking_view_consent_invalid` alert; the view stays up.

`GET /api/book/:slug/config` sends `sms_consent`: `null`, or `{ mode, text }`
and nothing else. The page builds it with `textContent` in `#sms-consent`,
directly above `#book-btn`; for `required` it is a real checkbox
(`#f-sms-consent`) inside the label that carries the wording.

The POST carries `sms_consent: true` when the view requires the tick. It is
judged after the fake-success drops and the answers, **before the contact is
looked up or created**: a value that is sent and is not a boolean is `400
invalid_consent` in every mode; `required` without the literal `true` is `400
consent_required`. A code only.

The evidence is the snapshot's `consent` block, stored with the appointment in
its own transaction: `{ mode, text, ticked? (required only), view_id, host,
ip, user_agent, at }` — the wording as shown, the host the page was served on
(`frontDoor.hostOf`), the client address (`getClientIp`), the browser's
`User-Agent` cut to 300 characters, the server's time in ISO. The log line
(`Text consent`) says how it was shown and never carries the address.

After `createAppt` has committed, `bookingConsentService.afterBooking` runs —
awaited, and it never throws:

- **The ledger write.** One opt-in through `optoutService.recordConsent`:
  channel `sms`, scope `all`, source `web_form`, `provider_event_id`
  `booking:appt:<appt id>` (the ledger's unique key, so a second run for the
  same appointment writes nothing), `occurred_at` = the evidence's `at`, the
  contact, the locked row, and the evidence (the wording included). Scope
  `all` because SMS has no topic and a topic is marketing by definition;
  appointment texts are operational, and `all` is the scope they are gated
  on — an `opted_in` row there is what a START leaves. It is written only
  when the number consented for is the contact's own — the typed number when
  the visitor was matched by phone or just created, `contacts.contact_phone`
  for a saved-details link, **none when matched by email** — and that
  number's ACTIVE `contact_phones` row, locked first (`phone_active_uniq …
  FOR UPDATE`, the consent lock order), belongs to this contact.
- **Never over an opt-out.** Under that lock the state (`scopeState`, a plain
  read) and the row's `sms_optout` are read; either one opted out → nothing is
  written. A public form never undoes a STOP.
- **After the commit, in its own transaction** (`withTransaction` retries 1,
  one more try on a deadlock — the pattern of `phoneConsentService`). Inside
  the appointment's transaction the consent locks would be held across
  everything `createAppt` writes, and a failed ledger write would roll the
  booking back. Here a failure is caught: the appointment stands, its
  `appt_intake` holds the wording, and a `booking_consent_ledger_failed`
  alert (error) says the ledger event is missing.
- **Texts turned off.** For any view: when the contact's number (or the
  number consented for) is opted out (`findOptedOut`, the read sends make),
  the result is `textsOff` with a sentence naming the brand's or the firm's
  text number (`brandService.sendersFor`; "our office number" when none
  resolves). The route adds `texts_off: true` and `texts_off_line` to the
  success body, appends the sentence to the confirmation email's text, and
  one `booking_texts_off` alert (warning, `group_key`
  `booking_texts_off:<contact id>`) is raised.

**No opt-out oracle.** `texts_off` exists only in the response to a booking
that was really made. The config, the slots, every validation error and the
fake-success body (`successBody`, used by the honeypot, too-fast and
rate-limit drops) are built without reading consent state, so nothing before
a completed booking differs for an opted-out number.
`tests/leadsL2b.booking.test.js` compares them.

Staff's Consent history shows the event through `redactEvidence`'s allow-list,
which does not pass the `wording` key: the wording is read on the appointment
(`ref/plans.md`).

Migration: `scripts/leadsL2bMigrate.js` adds the two nullable columns and
restates the comment of `appts.appt_intake` (three statements,
`ALGORITHM=INSTANT`). It runs **before** the backend deploys: the views API
writes both columns by name, so any save of a view answers 500 without them.
The public page reads the row whole and books as before.

### `booking_views`

| Column | Purpose |
|---|---|
| `slug`, `active` | URL and the soft-delete flag |
| `provider_mode`, `provider_ids` | `fixed_one` / `client_choice` / `any_auto` |
| `appt_type`, `type_key`, `appt_length`, `platform` | What gets booked — `type_key` comes from the [calendar type registry](../05-Subsystems/11-calendar-types.md) |
| `buffer_min`, `min_notice_min`, `horizon_days`, `granularity_min` | The guard rails |
| `slots_per_day` | How many of a day's open times the page shows; NULL = all. Applied only to the public slots answer (`lib/bookingSlotPick.js`, a fixed order per page and date); the booking itself accepts any open time |
| `identity_mode` | `public` or `prefill` |
| `page_windows` | Optional per-page bookable windows; validated on read, alerting on bad config |
| `source_tag` | Written to `appts.appt_source` — alone, or as `<source_tag or slug>:<tag>` when the booking carried a valid `?src=<tag>` (below) |
| `hook_id` | Fires a YisraHook on booking |
| `confirm_sms`, `confirm_email`, `confirm_template` | Confirmations. Sent from the view's brand's senders, else `sms_default_from` / `email_default_from`; the template resolves `{{firm.*}}` / `{{brand.*}}` against the view's brand |
| `title`, `subtitle`, `accent_color`, `logo_url`, `logo_link_url`, `thankyou_html`, `footer_html` | Branding |
| `share_image_url` | The link preview's picture (below). An `https://` address, not an SVG (`lib/shareImageUrl.js`, checked on save); NULL = the brand's, else the logo |
| `create_case_type` | NULL = no case. A case type name = every booking belongs to a case (below). Checked on save against the `fe-case_types` setting (`lib/caseTypeVocab.js`) and stored in the firm's spelling; a value already on the row is kept when the firm has since removed the type |
| `brand_id` | The [brand](../05-Subsystems/18-brands.md) this page books for; NULL = the firm. Stamped onto `appts.brand_id` at booking and carried to a reschedule successor, so editing the view later does not re-brand a booking |
| `questions` | NULL, or up to five questions the page asks (above). `json`; app-validated, not DB-enforced |
| `sms_consent_mode`, `sms_consent_text` | Text message consent on the page (above): NULL / `notice` / `required`, and the wording (plain text, 600). App-validated (`lib/bookingConsent.js`), not DB-enforced |
| `redirect_url` | Optional `https://` page after the thank-you: the booking page's own target, and an embed's when its `THANK_YOU` is empty (NULL = stay) |

Appointments booked through a view carry `appt_view_id`, which is how you tell
self-booked appointments from staff-entered ones, and how bookings are counted
per view.

### Redirect after booking

`POST /api/book/:slug` answers every success, real or the anti-abuse fake,
through one function, `successBody` in `routes/booking.js`:
`{ success, thankyou_html, redirect_url, calendar }` (`calendar`: Add to
calendar, below). `redirect_url` is the view's
default, https-validated on save (`routes/api.bookingViews.js`, refused past
500 characters, never truncated) and again here, so a hand-edited row cannot
hand the widget an `http:` or `javascript:` target.

`public/book.html` `afterBooked` runs once the thank-you is on screen:

- **Framed:** posts `{ type: 'yc-booking', event: 'booked', slug, redirect_url }`
  to `window.parent` (target `'*'`, no personal data) and does nothing else.
  The widget never navigates the host page; the host decides.
- **Top level:** `location.assign(redirect_url)` after `REDIRECT_BEAT_MS`,
  when the view has one. Nothing in the URL can choose the target: a `?ty=`
  parameter makes a `4lsg.com/b/…` link an open redirect, and a "came from"
  (referrer) rule still lets a redirector such as X's `t.co` through, because
  the redirector becomes the referrer (review + Fred, 2026-11-19).

The host-page half is the script the Booking Manager's Embed help hands out
(`embedListenerScript`): wrapped in its own function, it accepts a message only
when `e.source` is its own iframe's `contentWindow` (the iframe carries
`id="yc-booking-<slug>"`), then goes to its `THANK_YOU`, else to an `https://`
`redirect_url`. It also requires `e.origin` to equal the origin of the
iframe's own `src`: a link inside the box can navigate it to another site, and
`contentWindow` survives that navigation. Both are read from the iframe at run
time, so the script names no domain and works on any vanity domain. One embed
per view per page (the id is per slug). An iframe whose `src` redirects never
matches (its messages come from the address it ended on): an embed code copied
before a change of the firm's primary public host (the `hosts` table) stops redirecting,
and its visitors stay on the thank-you message until the code is re-copied.

`book.html` sets `<meta name="referrer" content="strict-origin">`: a prefill
link's URL carries the contact's token (`?c=`), and a redirect to a
`4lsg.com` page would otherwise send that full URL as the Referer.

### The case of a booking

`routes/booking.js` `bookingCase(db, view, contactId)` runs inside
`bookUnderLock`, after the slot re-check and before `createAppt`, only when
`create_case_type` holds a non-blank string (`wantsCase`). The case has to
exist first: `createAppt` enrols the reminder sequences after its commit and
freezes `trigger_data.case_id` from its argument.

1. The type is looked up in the firm's case types as they are now
   (`caseTypeVocab.canonical`, letter case ignored). Unknown, or the setting
   unreadable → throws `BOOKING_CASE_TYPE_UNKNOWN`.
2. `intakeService.findIntakeCase(db, contactId, { caseType })` — the lead
   flow's reuse rule narrowed to the view's type: the contact's most recent
   Primary case whose LATEST `case_stage_log` row is a non-terminal stage of a
   `role = 'intake'` template, with `cases.case_stage` not Closed or
   Concluded, and `cases.case_type` equal to the type (a bound parameter;
   the column's collation ignores letter case). A hit is returned as
   `{ case_id, created: false }`. A stage's `active` flag is not part of the
   rule, so the retired `retained` intake stage still counts. The type is in
   the statement, not a filter on its answer: the lookup returns one row, and
   an older lead of the type can sit behind a newer lead of another. Called
   with no `caseType` — the `intake_case` internal function — the lookup is
   cross-type, as it was.
3. Otherwise `intakeService.intakeCase` with `duplicate: 'duplicate'` — always
   a new case. Its own same-type find is not used: booking identity can be a
   phone number alone, too weak to attach a stranger's appointment to a
   retained client's case. `{ case_id, created: true }`; `case.created` fires
   with source `intake` as for any intake case. The view's brand goes in as
   the option `{ brandId }` and `caseService.createCase` writes it to
   `cases.brand_id`; `intakeCase` reads no brand from its `body`, which on
   `POST /api/intake/case` is the request body. Before the call
   `brandService.stampable` judges the view's brand: a status-400 answer
   (retired, unknown, malformed) means the case is made with no brand and a
   `booking_case_brand` alert, severity `warning`, names the view and the
   brand id; any other error is the refusal below.

Any throw refuses the booking: no appointment, the route's ordinary 500, and a
`system_alerts` row of kind `booking_case_failed`, severity `error`, grouped
per view (`booking_case:<slug>`), naming the view and the contact id. When
`createAppt` itself fails after a case was MADE, the case stays and a second
alert, `booking_case_orphan`, names it. The lookup and the insert are not one
transaction: two bookings by one contact at the same moment under different
providers' locks can each open a case.

`tests/leadsL1b.mysql.test.js` pins the stage set on the engine;
`tests/leadsL1c.mysql.test.js` the type rule and the brand.

### Link preview: the shell's `<head>`

`GET /book/:slug` and `/b/:slug` (and a pinned address that opens a view,
`routes/pageLanding.js`) send `public/book.html` with its head rewritten by
`lib/shellMeta.js` `book`, because a link-preview crawler runs no script and
reads only the first response. Written: `<title>` (the view's title),
`description` / `og:description` (the subtitle, else "Book an appointment with
<brand or firm name>."), `og:title`, `og:type`, `og:image` (`previewImage`: the view's `share_image_url`, else its brand's,
else the view's `logo_url`, else its brand's — a stored share image that
would not pass `lib/shareImageUrl.js` is passed over, and a logo that is an
SVG yields no `og:image` at all), `twitter:card` (`summary_large_image` with a
share image, `summary` otherwise), and the brand's favicon in place of the file's three icon
links. Every value is attribute-escaped. `og:url` and `canonical` are the
address the page was asked for, and only when the host is one of the firm's own
(`lib/frontDoor` `hostOf` + `kindOfHostFor`, asked for the request's tenant, = `public` or `app`): with the front
door off the host comes from a header a client can set, so an unknown one is
never written back. No appointment or contact detail, and no token, goes into
the head: the query string (`?c=`, `?src=`) is not part of `og:url`.

It is one light read of `booking_views` (`slug` + `active = 1`) per page
load. An unknown or inactive slug, a failed read, or a `book.html` whose title
and icon lines are not where the rewrite expects them, sends the file exactly
as before. The file is read per request, not cached in the module. A rewritten
page goes out `Cache-Control: no-cache`.

### Add to calendar

`successBody`'s `calendar` is `{ ics_url, google_url }` or absent, from
`bookedCalendar`; `book.html` `bookedExtras` draws the two links under the
thank-you, and only when `ics_url` is this page's own
`/api/book/<slug>/calendar.ics?start=…` and `google_url` starts
`https://calendar.google.com/`.

`GET /api/book/:slug/calendar.ics?start=YYYY-MM-DD HH:mm` builds the file from
the VIEW and the start alone (`bookedEvent`): type, the brand's or firm's
name, the view's length and platform. It reads no appointment, so it is not
signed: anyone can already see those facts on the page, and it answers only
for an active view and a start inside the view's horizon (`start` must be a
string of that shape; 400 / 404 otherwise; rate-limited with the other reads).

The booking response deliberately does NOT carry the appointment's manage
token, which would have let the page ask for the appointment's own file. The
public form attaches a booking to whichever contact owns the phone number
typed, and `GET /api/m/:token` shows that contact's first name and their other
appointments, each with its own manage link — so a token in the response
would hand those to anyone who types someone else's number. The anti-abuse
fake success returns the same `calendar` as a real one, so the two stay
indistinguishable.

The manage page's file is the appointment's own:
`GET /api/m/:token/calendar.ics` (`routes/manage.js` `calendarEvent`), 404
unless the appointment is `Scheduled`; it adds "With <provider's working
name>" and, on a known host, the manage link. `GET /api/m/:token` carries the
same `calendar` pair for a Scheduled appointment, `null` otherwise.

`lib/apptIcs.js` is the one builder. `appt_date` is firm-local naive: the
zone is `firmTz()` per call and the file carries UTC `DTSTART` / `DTEND`
(Luxon), so no `VTIMEZONE` is needed and a clock change is the calendar app's
to show. `UID` is a hash of view id + start (a manage-token hash for an
appointment with no view), so the thank-you's file and the manage page's are
ONE entry in the client's calendar rather than two; a rescheduled appointment
is a new entry, and the old one stays until the client removes it. Text is
escaped per RFC 5545, lines end CRLF and fold at 75 octets. Both files are
sent `text/calendar`, `attachment`, `nosniff`, `no-store`. The Google link
never carries the manage link.

### The visitor's time zone

`book.html` only. `localEquivalent(slot)` turns the firm-local slot into an
instant (`firmInstant`, from `firm_tz` in the config) and reads it on the
browser's clock; it returns nothing when the two clocks show the same date
and time for that instant — so Detroit and New York are "the same", and the
comparison is made for the day booked, not today. The lines are
`#tz-local-note` (step 2), `#sum3-local` (step 3) and `.local-time` under the
thank-you. The POST body is untouched: `start` stays the firm-local string.

### Attribution: `?src=<tag>`

A query parameter, never a path segment (`book.html` takes the slug as the
last path segment, and the `/b/` matcher would break on a path tag). The
widget reads `src` from its own query string and sends it as `src` in the
`POST /api/book/:slug` body, beside a prefill `c`; an old widget sends none,
and an old server ignores the unknown field (the POST reads its body fields by
name). `lib/bookingSrc.js` `normalizeSrcTag` trims and lower-cases it and
requires `^[a-z0-9][a-z0-9_-]{0,29}$`; anything else — including a non-string
— is ignored and the booking proceeds untagged (attribution never 400s).
`composeApptSource` then writes `appt_source`: untagged → exactly
`view.source_tag || null`; tagged → `<base>:<tag>`, `base = view.source_tag ||
view.slug`, the base cut so the whole value fits `varchar(60)` (`SLUG_RE`
allows 100 characters and the relaxed `sql_mode` would truncate silently; the
real-engine twin `tests/bookingSrcTag.mysql.test.js` shows the cut). The tag
reaches nothing else: not `successBody`, the redirect, the branding or the
`fakeSuccess` paths. The view hook's payload keeps its `source` field, now the
row's `appt_source` when the caller has it and the view's `source_tag` when it
does not (a successor created before 2026-11-25, or a row whose channel was
cleared by staff), so a tagged booking's hook reports the tag. A reschedule or
rebook successor carries the original's `appt_source`.
Readers of the column: `services/triggerService.js` offers `data.appt_source`
as a condition path on `appt.created`; sequence template 20's step
(`sequence_steps` 120 / 200) posts `{{appts.appt_source|default:YisraCase}}`
to Clio Grow as the lead's `from_source`, so a tagged booking's lead reads
`bk-consult:ditchurdebt` there; workflow 33 writes `calendly`.

### Visits: `POST /api/book/:slug/visit`

`book.html` calls `reportVisit()` once per page load, after `/config`
answered and the shell rendered: a `fetch` with `keepalive`, whose promise
nothing waits on and whose every failure is swallowed. `visitValues()` builds
the body from a fixed list of names — `src` (the tag the page already
resolved: `?src=`, else `<meta name="yc-book-src">`), `utm_source`,
`utm_medium`, `utm_campaign`, `ad` (`google` when the query has `gclid`, else
`facebook` when it has `fbclid`, else the query's own `ad` when it is one of
those two words — what a landing page's link carries, `lib/pageBeacon.js`) and `ref` (`new URL(document.referrer)
.hostname`). It reads no other parameter, so `c`, the click ids and the
address itself cannot be sent. The answer's `v` is kept in the variable
`visitToken` and used by nothing yet (a later slice sends it with the booking
to tie the two together). No cookie, no `localStorage`, no `sessionStorage`.

The route (`routes/booking.js`) has **one answer**: `200 { "v": "<22
characters>" }`, `Cache-Control: no-store`. A counted visit, an unknown,
inactive or misconfigured view, a slug of another shape, a body announced as
larger than 2 KB, a caller over the limit (30 a minute per client address, a
bucket of its own) and a failed write all answer it; only the first stores a
row, and its `v` is that row's token — every other `v` is a fresh token that
names nothing. The view is found by `loadView`, the same reader `/config`
uses, so "exists" means the same on both.

`lib/pageVisit.js` `cleanVisit` judges the body: each of the six keys must be
`typeof 'string'` and at most 300 characters before it is trimmed or matched,
then

| Key | Kept when | Stored as |
|---|---|---|
| `src` | `lib/bookingSrc.js` `normalizeSrcTag` accepts it | `src` |
| `utm_source`, `utm_medium`, `utm_campaign` | trimmed and lower-cased it matches `^[a-z0-9][a-z0-9 _.+-]{0,63}$` | the same names |
| `ref` | it is a bare host name with a dot (no scheme, path, query, port or bracket) | `ref_host` |
| `ad` | it is exactly `google` or `facebook` | `ad` |

A value that fails is dropped (NULL) and the visit is still stored; nothing is
a `400`. The kind (`booking`), the view (`target_id` = `booking_views.id`), the
host (`lib/frontDoor.js` `hostOf`, kept only when it reads as a host name) and
the time (`UTC_TIMESTAMP()`) are the server's; a body key of those names is
not read.

`services/pageVisitService.js` `visitorDayHash` is the whole rule of
`visitor_day_hash`: the first 16 hex characters of `HMAC-SHA256(key, "<client
address>\n<user agent, first 512 characters>")`, the key being today's row of
`page_visit_salts` (32 random bytes per **UTC** day — `UTC_DATE()`, so the
key's lifetime does not follow the firm's zone or the session's). The day's
first visit makes the key with `INSERT IGNORE` and then reads it, so two first
visits at once both use the row that won; making a key also deletes every key
before yesterday. No copy of the key is held in the process. A request with no
client address stores NULL and reads no key. The address and the user agent
are parameters of no statement.

A write that fails (the tables are absent because the code deployed before
`scripts/leadsL3aMigrate.js` ran, or the database is down) answers the one
answer and raises `page_visit_write_failed` — a warning, `dedup_key`
`page_visit_write_failed:<UTC day>`, so one row a day however many visits fail.

`page_visits` is readable by a session key like any ordinary table; it holds
nothing of a person. `page_visit_salts` is in the sensitive tier
(`lib/sqlGuard.js`): with a day's key, a known address and browser could be
tested against that day's visits. `page_visits.appt_id` is written by a booking
(next).

**The visit a booking was made on (leads L3c).** `book.html` sends the token
of its visit report with the booking POST as `visit`, only when it holds a
non-empty string. `routes/booking.js` hands it to
`pageVisitService.findBookingVisit`, which proves `typeof === 'string'` and
the token's shape (`/^[0-9A-Za-z]{22}$/`) before it binds anything, then reads
the row on the pool: `token = ?` (`utf8mb4_bin`, so case counts), `kind =
'booking'`, `target_id` = the view being booked, `appt_id IS NULL`,
`visited_at` within 24 hours (`ATTRIBUTION_MAX_HOURS`; the form's own
two-hour signature is refreshed without a reload, so a page left open can be
older than that). Anything else — no key, a value that is not a token, an
unknown token, another view's, a stale or taken one, a failed read — is no
attribution; the booking's answer is byte for byte the same either way, so the
key tells a caller nothing about which tokens exist.

`apptService.createAppt({ attribution })` then, inside the appointment's
transaction and under a savepoint, (1) claims the visit with a conditional
`UPDATE page_visits SET appt_id = ? WHERE id = ? AND appt_id IS NULL` and (2)
only when that changed one row, stores the copy:
`appts.appt_attribution` = `{ v: 1, visit_id, visited_at, host, src,
utm_source, utm_medium, utm_campaign, ref_host, ad }` — the values of the
STORED row, never of the request; never the token or `visitor_day_hash`. Two
bookings naming one visit: the second waits on the row lock; when the first
commits it finds the visit taken and books with `appt_attribution` NULL, when
the first rolls back it takes the visit. If either statement throws (a tenant
schema that has not run `scripts/leadsL3cMigrate.js`), the savepoint is rolled
back, the appointment is made with none, and one warning a UTC day is raised
(`booking_attribution_failed`). Only `routes/booking.js` passes `attribution`;
the staff route pins it to null after spreading the body. A reschedule
successor and a manage-link rebook carry none.

`appt_source` is unchanged. `appt.created` publishes the re-read row, so
`data.appt_attribution` is the object or null; the view hook's `created`
payload gains `attribution` (the same object, or null). The appointment
form's **Came from** line writes it with `textContent`.

**The counts.** `GET /api/booking-views/stats?days=7|30|90` (staff sign-in or
API key, the gate of the views list; absent → 30, anything else → `400`,
judged as text first) → `services/bookingStatsService.js`. One entry per
booking view:

| Field | Definition |
|---|---|
| `visits` | `page_visits` rows, `kind = 'booking'`, `target_id` = the view, `visited_at >= since` |
| `visitor_days` | `COUNT(DISTINCT visitor_day_hash)` + one for each row whose hash is NULL |
| `bookings` | `appts` rows with `appt_view_id` = the view, `rescheduled_from_appt_id IS NULL`, `appt_create_date >= since`; every `appt_status` |
| `sources` | `none` (no tag), `rows` (at most 10 tags: `src`, `visits`, `bookings`; ordered by bookings, then visits, then name), `other` — so `none + rows + other` is the view's total. `visits` is `null` for a booked tag outside the 50 tags read |
| `utm_source`, `utm_medium`, `utm_campaign`, `ref_host`, `ad`, `host` | `none` (NULL), `top` (at most 10 `{ value, visits }`), `other`. `host` is `page_visits.host`, the host name the page was served on |

`since` is the UTC instant of the firm's midnight `days − 1` days ago, worked
out by the database in one statement from its own clock:
`CONVERT_TZ(TIMESTAMP(DATE(CONVERT_TZ(<now>, '+00:00', ?)) - INTERVAL ? DAY), ?, '+00:00')`,
the zone bound from `firmTz()`. Both columns it is compared with are UTC
(`visited_at` is `UTC_TIMESTAMP()`; `appt_create_date` is `NOW()` on a session
whose zone is UTC). It needs the server's named time zones; where they are
missing the answer is NULL and the route answers `500`
(`BOOKING_STATS_NO_WINDOW`) rather than counting nothing. The response also
carries `since`, `first_day` (the firm's first day of the window) and
`counting_since` (the firm's day of the first booking-page visit ever stored,
or null). A landing page's counts are the same statements with the kind
`page` bound: `GET /api/pages/stats` (chapter 6, "Reading a page's visits").

A booking's tag is read out of `appts.appt_source` by `lib/bookingSrc.js`
`apptSourceTag`, the inverse of `composeApptSource`: what follows the last `:`
when it is a tag in normal form, unless the whole text is the view's own
`source_tag` (which may itself hold a `:`). It never checks the base, so a
view renamed since keeps its bookings' tags. Two cases the stored text cannot
settle are in that function's header.

Every list is cut by the database (`ROW_NUMBER()` per view), never by reading
all of a visitor-typed value: 50 tags and 10 of each other value per view,
2000 (view, `appt_source`) groups in all. No index was added: `appts` is read
whole for the window (a few thousand rows; EXPLAIN on a real engine is a full
scan with a filter), `page_visits` through `idx_page_visits_target`.

The page (`public/bookingviewsmanager.html`) reads the counts apart from the
list and writes every value of the answer with `textContent`.

On a public host the path is allowed by `routes/pageLanding.js`
`API_BOOK_VISIT_RE` (POST only), and on a brand's host on someone else's site
it is carried by the existing `/api/book/*` route — which is why it sits under
that prefix and needed no new route there.

### Auto-resize

Framed (`window.parent !== window`), `book.html` posts
`{ type: 'yc-booking', event: 'resize', slug, height, step }` to its parent
(`'*'`, no personal data): on boot, on every step change, on the thank-you
and whenever the content wrapper changes size (a `ResizeObserver` on `.wrap`,
coalesced on one animation frame, changes under 2 px skipped, no timers).
`height` is the CONTENT's height — `.wrap`'s bottom edge plus `scrollY`,
rounded up — never `documentElement.scrollHeight`, which inside an iframe is
at least the frame's own height and could never let the frame shrink. `step`
is `1 | 2 | 3 | 'done'`. The embed script (`embedListenerScript`) applies the
same two guards as `booked`, then sets the iframe's height to the rounded value
clamped to 300–4000 px (non-finite or ≤ 0 ignored) and, when `step` differs
from the previous message's (never on the first) while the frame's top is above
the viewport, calls `scrollIntoView({ block: 'start' })`. The snippet's
`height:700px` is the size until the first message. The `booked` message and
`afterBooked` are unchanged. ditchurdebt.com's `script.js` v1.1 is a host
implementation of the same contract.

### API

**Public** (no auth):

| Route | Method | Purpose |
|---|---|---|
| `/book/:slug`, `/b/:slug` | GET | The widget shell |
| `/api/book/:slug/config` | GET | Public config + the `{ts, sig}` pair |
| `/api/book/:slug/slots` | GET | Open slots |
| `/api/book/:slug/contact` | GET | Prefill lookup by contact token |
| `/api/book/:slug` | POST | Book it (`answers` when the view asks questions, `sms_consent: true` when it requires the tick) |
| `/api/book/:slug/calendar.ics` | GET | The calendar file for `?start=` on this view |
| `/api/book/:slug/visit` | POST | The page's report of one visit; always `200 { v }` |

**Staff** (`jwtOrApiKey`, not admin-gated):

| Route | Method | Purpose |
|---|---|---|
| `/api/booking-views` | GET, POST | List (incl. inactive) / create |
| `/api/booking-views/:id` | GET, PATCH, DELETE | DELETE is a soft delete |
| `/api/booking-views/providers` | GET | Users with `does_appts=1` |
| `/api/user-availability` | GET, POST, PATCH, DELETE | Weekly working hours |
| `/api/availability-blocks` | GET, POST, PATCH, DELETE | Per-person blocks |
| `/api/firm-blocks` | GET | Firm-wide closures, as made from the closed days |
| `/api/closed-days` | GET, PUT | The firm's closed and quiet days, hours, holiday calendars; PUT needs `firm.settings` |
| `/api/closed-days/preview` | POST | What a changed list would do; stores nothing |
| `/api/availability` | GET | Internal slots face — same `getSlots()` |
| `/api/contacts/:id/booking-link` | POST | Mint or return `contact_token` |

---

## Related

- **[Client self-service](03-self-service-links.md)** — the manage link that
  lets a client move an appointment they already have. A cancellation can offer
  a booking page as its fallback URL.
- **[Calendar types](../05-Subsystems/11-calendar-types.md)** — where `type_key`
  and its lengths come from.
- **[Appointments](../01-YisraCase-overview/04-appointments.md)** — what the
  firm sees once a booking lands.
