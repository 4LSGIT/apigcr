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

> **Stored now, used in a coming update.** Today the Brands tab stores a brand's
> details and a booking view records which brand it books for; every message and
> client page still goes out as the firm. The tab says so in a line at the top.
> When the sends begin reading the brand, that line goes away and this note with
> it.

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
| **Logo URL**, **Website** | Full `http(s)://` addresses. | The firm's logo / website |
| **Postal address** | One line of the address per line, up to 6. | The firm's address |
| **Texts come from** | The phone line a branded text is sent from. Pick one of the firm's active lines; the line must have a credential to send with. | The firm's default text line |
| **Email comes from** | The address a branded email is sent from. Pick one of the firm's sending addresses. | The firm's default sender |
| **Text after a client cancels / reschedules** | The message sent after a client uses the manage page. `{{placeholders}}` work, as in the firm's own messages. Up to 2000 characters. | The firm's message |
| **Fallback link** and its **button text** | Where the manage page sends a client when there is nothing to manage. The button text is optional and is only used with a link. | The firm's fallback link |
| **Public site address** | The address client links are built on, like `https://example.com` — `https`, and no path. | The firm's own site address |
| **Browser-tab icon URL** | The small icon a browser shows on the tab. | The pages' built-in icon |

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
already use it and is no longer offered for new booking views. **Retire this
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

Send `null` (or an empty string) for a field to clear it. Errors are
`{status:"error", message}` with 400 (a refused value), 403, 404 or 409 (a
duplicate slug).
