# Email Unsubscribe — the `/u/` Page and the One-Click Button

Every **marketing** email the firm sends (the newsletter and other marketing
topics) carries a private unsubscribe link:

```
https://4lsg.com/u/<22-character token>
```

and the two headers that make Gmail, Outlook and Apple Mail show their own
**Unsubscribe** button next to the sender. No login; the token *is* the
authorization, and it only ever covers one email address's **marketing**
email.

> Status: the page is live and the marketing send path (campaigns, slice C2)
> mints one link per marketing email — but marketing campaigns stay switched
> off until the compliance checklist passes, so for now the page is reached
> only by test links. (A campaign **test send** carries a placeholder link that
> opens the page saying "This link isn't valid" and changes nothing.)

**Case and appointment email is never affected.** An unsubscribe here stops
marketing email to that address — nothing else. Reminders, document
requests, payment notices and every other email about a client's case keep
going. The page says so to the client.

---

## What the client sees

Opening the link shows **Email preferences** for their address (shown
partly hidden, e.g. `p******@example.com`):

1. **Unsubscribe from <topic>** — one button for the list the email came
   from (e.g. *Newsletter*). One click and it is done.
2. **Manage preferences** — one checkbox per marketing topic (ticked = they
   get it), a **Stop all marketing email** button, an optional **Anything
   else?** box, and **Save**.
3. The sender's name, mailing address and phone — the firm's, or the
   [brand](../05-Subsystems/18-brands.md)'s when the email was sent as a
   brand — and the line that case and appointment email is not affected.

After any button the same page comes back with a confirmation line
("You're unsubscribed from Newsletter.", "Your preferences are saved."). A
client who is already unsubscribed sees that instead of the button. Someone
who stopped all marketing email can come back, tick a topic and save to
start receiving it again — that is their own choice at their own address.

**Opening the page changes nothing.** Mail scanners open every link in an
email automatically; only a button press records anything.

**A broken or unknown link** shows the same page without any controls —
"This link isn't valid" with the firm's contact details (a brand's, when the
link was opened on that brand's own site address). The page never says
whether a link once existed.

**Links never expire.** A link from a year-old newsletter still works, and it
keeps working after it has been used.

## The mail client's own Unsubscribe button

Gmail and the others show an **Unsubscribe** button beside the sender for
messages that carry the right headers. Pressing it sends a request straight
to YisraCase (no page opens) and unsubscribes the address from **the topic
the email came from** — the same as the page's first button. It is answered
instantly and never asks the client anything.

## An email sent as a brand

The page a brand's marketing email links to names **the brand**, not the
firm: its name, mailing address and phone, exactly as the email's own footer
states them (a detail the brand leaves blank is the firm's), and shows the
brand's logo and browser-tab icon when the brand has them. The link
remembers which brand the email was sent as, so this holds whichever site
address the link is on. A note left in **Anything else?** becomes a task
that says which brand the email was sent as.

Two things are **not** per brand:

- **Unsubscribing is firm-wide.** Someone who unsubscribes from a topic, or
  stops all marketing email, on a brand's page stops that email from the firm
  and from every brand.
- **The topic list is the firm's.** The page offers every active marketing
  topic, whichever brand sent the email.

The link itself is on the firm's site (`4lsg.com/u/…`) unless the brand's
**Unsubscribe links** setting (Config → Brands, Marketing email sender) is
*On this brand's own site address*. Choose that only after the brand's site
sends `/u/` links to YisraCase — on a site that does not, every unsubscribe
link in the brand's email is dead. A campaign keeps the address it started
with — except that switching back to *On the firm's site* moves the rest of a
running campaign to the firm's site within a minute, so dead links stop at
once. Emails already sent keep the link they carry. A retired brand's emails
still open that brand's page.

## What each control records

Every change lands in the consent ledger with its proof (who, when, the
link used, the browser):

| Control | Records | Source shown in the ledger |
|---|---|---|
| The mail client's Unsubscribe button | opted out of that email's topic | one-click |
| **Unsubscribe from <topic>** | opted out of that topic | unsubscribe page |
| **Stop all marketing email** | opted out of all marketing email | unsubscribe page |
| A checkbox changed + **Save** | opted out of / back in to that topic | preference page |

Pressing a button that changes nothing (already unsubscribed) records
nothing. If a topic has since been deleted, the one-click button stops all
marketing email instead, so the client's request is never lost.

## The "Anything else?" box

Anything the client types there (up to 1,000 characters) becomes **one task**
for the staff member set as **Consent follow-up assignee** (More → YisraCase
Config → Firm → *Marketing email & consent*). The task names the address,
the email it came from, what the client changed, and links to the contact
when one is known. The note is also kept with the consent record.

If no assignee is set (or the setting names someone who is no longer active),
no task is created: IT gets one warning per day, and the notes stay in the
consent ledger until someone looks.

## Where staff see the result

- **The contact's email row** — a marketing opt-out of *all* marketing
  email shows on the row's "No marketing email" flag and as a **No marketing
  email** chip; a topic-level choice shows as its own chip (**Newsletter:
  off**). The row's **history** button lists every change, how it was made
  (unsubscribe page, one-click, preference page …) and any note (see
  [Contacts](../01-YisraCase-overview/02-contacts.md)).
- **Tasks** — notes from the "Anything else?" box.
- An address that is not on any contact (an imported list) is still
  unsubscribed: consent belongs to the address, not to a contact.

## Settings

| Setting (Config → Firm → Marketing email & consent) | What it does |
|---|---|
| Consent follow-up assignee | Who gets the task for an unsubscribe-page note, and the text opt-out tasks ([Text opt-outs](../01-YisraCase-overview/17-text-opt-outs.md)). |
| Advertisement label | The first line of the marketing footer when the topic has no affirmative consent. Blank = "Advertisement". |
| Leave out the advertisement label | Ticked, marketing email carries no such first line. Marketing email sent without affirmative consent normally identifies itself as an advertisement. A campaign keeps the choice it started sending with. A brand set to "the firm's" for the line follows it; a brand's own text is shown either way. A message that names `{{firm.ad_label}}` in its body is then not sent (the field is empty), as with a brand's "None". |
| Debt-relief agency statement | The bankruptcy-law statement every marketing footer carries. Blank = none, unless the firm has built-in statutory wording. The firm's attorney confirms it before the first send. |

The footer also uses the firm's name, mailing address, phone and signing
attorney from **Firm identity** — a marketing email will not go out while
any of name, address or attorney is blank.

## For IT

Routes: `GET /u/:token`, `POST /u/:token` (one-click), `POST
/u/:token/prefs` (the form) — `routes/unsubActions.js`, served on the
landing host only (`routes/pageLanding.js`). Substrate:
`services/unsubService.js`; table `comm_unsub_tokens` (`brand_id` = the brand
the send spoke for, stamped at mint); design
`ref/YISRAMAIL_DESIGN.md` §4.5. The one-click POST has no rate limit on
purpose (mail providers send from a few addresses); the page allows 30
views and 10 saves per minute per address.
