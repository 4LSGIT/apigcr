# Landing Pages — Overview

Landing Pages lets the firm host its own marketing/intake pages — a Chapter 7
offer page, a "free consultation" sign-up, a docs-upload prompt — on our own
infrastructure, optionally on a custom domain. When someone fills out the form
on the page, the submission flows straight into our automation (a YisraHook),
so a new lead can create a contact, fire a text, or anything else a hook can do.

## What you can do with it

- **Host a page** — paste in the page's HTML and publish it. It goes live at
  `4lsg.com/p/<slug>` — the firm's public site. Copy Link always gives that
  address.
- **Use a custom domain** — pin a page to one of the firm's registered
  public domains (e.g. `4lsg.com/ch7`) so the URL has no `/p/` in it.
- **Capture form submissions** — a form on the page sends its fields into a
  YisraHook, which you wire up to do whatever you need (create the contact, text
  the office, etc.).
- **Send people to a thank-you page** after they submit.

## Where to find it

**More → Landing Pages** in the main navigation. Any logged-in user can use it.

---

## Creating a page

1. Click **New Page**.
2. **Slug** — the end of the URL (e.g. `ch7-offer`). Lowercase letters,
   numbers, and hyphens, at least two characters (one-character addresses
   such as `/m` and `/b` are reserved for the system's own links, so a
   one-character slug is refused). The page will live at `/p/<slug>`.
3. **Status** — **Draft** while you're building it (a draft URL returns "not
   found" to the public), **Live** when it's ready to share.
4. **Thank-you** *(optional)* — where to send visitors after they submit the
   form. Can be a full URL or another page slug.
5. **Hook** — the YisraHook that receives form submissions (see below).
6. **Page HTML** — the full HTML of the page (`<!DOCTYPE html> …`). Use
   **Preview** to see it before saving.
7. Click **Save**. Use **Copy URL** to grab the public link. To put the page
   at an address of its own on one of the firm's domains, see *Addresses*
   below.

## Wiring up the form (the Hook)

A landing page sends its form submissions to a **YisraHook**, which is where you
decide what happens with a new lead.

- The fastest way: on a saved page, click **Create hook for this page**. This
  builds a starter hook (named `lp-<your-slug>`) already pointed at this page,
  with spam filtering on. It has **no actions yet** — open it under
  **Automation → Hooks** and add the targets (create a contact, send a text,
  notify the office, etc.).
- Every form field on your page arrives at the hook by its field name (a
  `name="website"` field arrives as `website`). The system also adds a few
  details automatically: which page it came from, the visitor's IP, the
  referring URL, and their browser.

> Heads up: a landing-page form delivers its fields in a slightly different
> shape than a hook called directly over the web. Don't point a single hook at
> both a landing page **and** direct webhook calls — give each its own.

## Addresses: a page, booking form, form or short link at its own address

Every page already answers at `4lsg.com/p/<slug>` and at `4lsg.com/<slug>`. An
**address** goes further: it binds a domain and a path of your choosing — on
any of the firm's registered public domains — to one of four things:

| It serves | What the visitor gets |
|---|---|
| a **page** | the landing page, with its form working at that address |
| a **booking view** | the booking form (the same one as `/b/<view>`) |
| a **form** | the YisraForm (the same one as `/f/<form key>`) |
| a **short link** | the redirect (the same one as `/r/<slug>`) |

So `www.4lsg.com/booknow` can open a booking view, and a second domain's home
page (`/`) can be a landing page.

Each address is either **served** in place (the visitor stays on that
address) or a **redirect** to the same thing on the firm's main public domain.
Use *served* for anything you embed in another website — an embedded booking
form at a redirecting address stops resizing and stops reporting bookings to
the page around it.

A booking address can carry a default **source tag**: bookings made there are
marked with it unless the visitor's link already carries its own `?src=`.

Rules the system enforces when an address is saved:

- The domain must be one of the firm's registered public domains. It is never
  `app.4lsg.com`, the staff app — that's where everyone's login lives. A new
  domain has to be pointed at us **and** registered by IT first.
- The path is lowercase letters, numbers and hyphens, with `/` between parts
  (`/offers/ch7`); capitals are stored lowercase. Its first part must be at
  least two characters — `/m`, `/b` and the other one-letter addresses belong
  to the system's own links — and it cannot be an address the system already
  answers (`/book/...`, `/api/...`).
- One address, one thing: the same domain and path cannot be saved twice.
- The page, view, form or short link must exist. If it is later renamed or
  deleted, the address stops working until it is pointed at something again.

A page shown at an address on a domain other than the firm's main public
domain is hidden from search engines unless the address is marked as that
domain's own site — the same page indexed under several domains reads to a
search engine as a doorway page.

### Setting one up

Addresses live in **More → Landing Pages**, on the **Addresses** view (the
second of the two buttons at the top, next to **Pages**).

Above the list, **Public hosts** names the firm's public domains and what
each one does: the one links are made on, and any that send visitors on to
it. A brand with a domain of its own has its own such pair. The line is for
reference — a domain is added or changed by IT.

1. Click **+ New Address** — or, on the **Pages** view, **Address…** on a
   page's row, which opens the same form already pointing at that page.
2. **Host** — one of the firm's public domains.
3. **Path** — what follows the domain, e.g. `/offer`. Leave it blank for the
   domain's front page.
4. **Points at** and **Which one** — a landing page, a booking view, a form or
   a short link, then the one you mean. A draft page can be chosen; its
   address starts working when the page goes live.
5. **When someone opens it** — show it at this address, or send the visitor
   to its own link on the main domain.
6. For a booking view, an optional **Source tag**. For a page, **Let search
   engines list this page here**.
7. **On** — untick to switch the address off without deleting it.
8. **Save**. If a rule above is broken, the form says which one and stays open.

The list shows every address, what it points at, how it opens and whether it
is on. A page address whose page is a draft or has been deleted is flagged.
**Copy URL** copies the address; **Delete** removes the address only — the
page, view, form or link it pointed at is untouched. The **Pages** view shows
each page's addresses in its own column, and a booking view's addresses are
listed (read-only) in its editor in the Booking Manager.

A new or changed address can take up to a minute to reach every server.

## Hosting a YisraForm on a page

A landing page is also how a **public YisraForm** gets the firm's branding. The
form itself lives at `4lsg.com/f/<form_key>`, which renders it on a bare
page — no logo, no phone number. The host page (slug `form`) wraps it in the LSG
header and footer:

```
4lsg.com/p/form?f=intake&case_id=ABC12345&src=facebook
```

One page record handles every public form: `f` picks which one, and everything
else on the link is passed straight through to it. This page uses the form's own
submission path, **not** the hook wiring described above — don't attach a hook
to it.

Two caveats: the form must be set to **public** visibility in the Form Builder
first (otherwise the link 404s), and **Preview will show a broken form** because
the preview sandbox blocks the form's data calls — use the live URL to test.

See **YisraForms → Part 15, External Forms** for the full picture.

---

## A few things to know

### Drafts return "not found"

A page that isn't **Live** returns a 404 to the public, even though it's in the
manager. Flip it to Live before sharing.

### Every live page counts its visits

A live page is sent out with one small script of ours added at its very top.
You do not put it in the page and it is not in the HTML you edit; the manager's
preview does not run it. It does two things.

**It reports one visit each time the page is opened** — at `/p/<slug>`, at the
page's own root address, or at any address you gave it, on whichever of the
firm's names (or a client's own domain) served it. What is kept is what is kept
for a booking page: which page, the host name it was opened on, the time, and —
only when the page's own address carries them — the `?src=` tag, `utm_source`,
`utm_medium`, `utm_campaign`, whether the visitor came from a Google or a
Facebook ad (the address carried a `gclid` or an `fbclid`), and the host name of
the site they came from. Never the visitor's IP address or browser, never a full
address, never the ad's click id, never anything that says who the visitor is.
A link preview or a robot that runs no script is not counted. The numbers are
in the page list ("Reading a page's visits", below).

**It carries the page's source into a booking.** When a visitor arrives with a
tag or utm values (an ad link such as `…/offer?src=fb-jan&utm_source=facebook`)
the script adds those same values to the page's links and frames that lead to a
booking page on the same site — `/book/<name>` and `/b/<name>`. So a visitor who
clicks through books with that source, and the appointment's "Came from" shows
it. An ad click travels as the word `ad=google` or `ad=facebook`, never the
click id. A value the link already has is kept, a personal link's `c` is never
touched, and a link to another site is left alone.

- **A booking form at its own address** (say `/booknow`) cannot be told from any
  other link, so mark it: `<a href="/booknow" data-yc-carry>Book now</a>`. The
  same attribute works on an `<iframe>`.
- **Write booking links without the host** (`/book/consult`, not
  `https://4lsg.com/book/consult`), so the page works on every name it is
  served on. A link that names another host is another site to the script.
- **A page that is not counted:** one whose opening lines are malformed (a
  comment or an `<html>` / `<head>` tag that never closes) is sent exactly as
  stored, with no script. A page that sets its own
  `Content-Security-Policy` in a `<meta>` tag and forbids inline scripts stops
  the script in the browser: such a page is not counted and carries nothing.

### Reading a page's visits

The **Pages** list has a column **Visits · visitor-days**, one cell per page,
for the last 7, 30 or 90 days (the selector above the list; 30 to begin with).
The days are the firm's own: "the last 7 days" is today and the six days before
it, from midnight in the firm's time zone.

| What you see | What it is |
|---|---|
| The first number | **Visits**: how many times the page was opened and reported it. Reloading counts again. |
| The second number | **Visitor-days**: the same visitor on the same day is one, however often they open the page; the same visitor on two days is two, because nothing connects one day to the next. Not people. "Day" here is the UTC day. A visit with no address to tell it apart by is its own visitor-day. |
| **Sources** | Opens a list for that page: its visits by `?src=` tag, by `utm_source`, `utm_medium`, `utm_campaign`, by the site the visitor came from, by ad click (Google or Facebook), and **by host**. Each list shows its ten biggest values, puts the rest on one line ("Other …") and the visits with no value on another. |

- **By host is where one page on two domains comes apart.** A page opened on
  the firm's own name and the same page opened at an address on another domain
  (a brand's, a client's own) are two lines there, each with its visits.
- **A draft is listed too**, with whatever it was visited while it was live. A
  page made after the counts were read shows 0 until you change the window or
  open Landing Pages again.
- **The values are whatever the visitor's address said.** Anyone can open a
  page with an invented tag or utm value.
- **These are visits, not leads.** A form submission is the page's hook
  (Automations → Hooks shows its runs); a booking made after a click through
  to a booking page is in Booking Manager, under the source the page carried
  there. Nothing counts "visits to this page that booked".
- If the counts cannot be loaded, every cell shows a dash — not a zero — and
  the rest of Landing Pages works as usual. Choosing a window tries again.
- The hint under the list says since which day visits are counted: a page's
  visits from before that day were never recorded.

For whoever maintains it: `GET /api/pages/stats?days=7|30|90` (staff sign-in
or API key, the gate of the page list; absent → 30, anything else → `400`) →
`services/bookingStatsService.js` `pageStats` — the booking page's own
statements with the kind `page` bound, so every definition is the one in
chapter 4, "The counts". One entry per page: `id`, `slug`, `visits`,
`visitor_days`, and `src`, `utm_source`, `utm_medium`, `utm_campaign`,
`ref_host`, `ad`, `host`, each `{ none, top (at most 10), other }`.

### Built-in spam protection

Each page has a hidden honeypot field and a per-visitor rate limit. Obvious bot
submissions are dropped silently — the bot still sees a normal "thanks" so it
doesn't know it was caught. Real submissions go through to your hook.

### Submitting always lands on the thank-you page

After someone submits the form, they're always sent to your thank-you target —
they never see an error page, even if something downstream hiccups.

Before the visitor is redirected, the submission is saved in the hook's
**Logs** as *received* and handed to the same queue that runs incoming
webhooks. The hook's filter, transform and targets run a moment later, in the
background. If the automation is briefly too busy to run a code filter or
transform, the submission is retried automatically (up to three tries), so a
lead isn't lost to a busy moment.

If the page's hook has been deleted or switched off, the submission goes to
the firm's **catch-all hook** (`_catchall`, under **Automation → Hooks**)
instead, the same place unmatched webhooks land, and shows up in that hook's
**Logs**. Open the entry: its raw input names the page (`_page`) and carries
`_unmatched: true`. A landing submission has a different shape from a webhook
(no `body` or `meta`), so if the catch-all's filter or alerts read those
fields, the submission is stored but may not alert anyone — check the Logs.
Only if there is no active catch-all hook either is the submission lost.
Either way, fix or re-enable the page's hook.

always immediate.
