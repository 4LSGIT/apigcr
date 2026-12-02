# Client Feedback Survey

A short survey a client fills in on their phone after their case work is done:
how we did, whether they would recommend us, and — for a client who rates us
4 or 5 — a nudge to leave a Google review. Everyone who leaves contact details
is entered into the Amazon gift-card drawing.

It is the YisraForm `feedback` (public, card layout), the port of the Jotform
"Customer Feedback Survey" the office used to text by hand. The form and its
logic are the same; the differences are listed at the end.

---

## Sending it

From the case's **Sending Form** (both the bankruptcy and the general one):
tick **Client Feedback Survey**, pick the recipients and SMS/email as usual,
**Preview**, **Send**. Each recipient gets:

> Hi Monika! Can we ask you to please fill out the following feedback form so
> we can improve our services? As a thank you, you will be entered into a
> raffle for an Amazon gift card.
> 4lsg.com/p/form?f=feedback&case_id=…
> Thanks!

The link carries the case, so the answers land on that case and the drawing
contact fields open already filled from the case's Primary contact (the client
can change them). Nothing is scheduled: the survey is sent when staff send it.
Automatic sending (for example when a bill is paid in full) is not set up —
the attorney decides when that happens.

The old short link `app.4lsg.com/feedback` — what the office used to text by
hand — forwards to the same form (`public/feedback.html`; any `case_id` on it
rides along). Without a case, as from that link or the bare
`/p/form?f=feedback`, a submission is **unlinked** — it appears in
**More → Form Inbox** to be attached to a case, and the office email says so.
The Jotform itself is no longer linked from anywhere.

## What the client sees

One question per screen, Back/Next, and a review page before Submit:

1. Intro — how we did, and the gift-card drawing.
2. What type of service did we perform? (required; Other lets them type one)
3. Any suggestions to improve? → if **yes**, a box to write them.
4. Would you recommend our firm? (required)
   - **Yes** → do you know anyone who needs legal help now? → if **yes**, their
     name, phone and email.
   - **No** → is there anything we can do to change your mind? → if **yes**,
     how could we improve?
5. Rate our service — a row of five stars, 1 (Terrible) to 5 (Outstanding). (required)
   - **1–3** → would you like us to call you to discuss it?
   - **4–5** → would you be willing to give us a positive review on Google?
6. Their name, phone and email for the drawing (all optional). The note above
   the fields follows their answers: a client who asked for a call is told
   that is why we want their details (and that they are in the drawing too);
   everyone else is invited into the drawing; a client headed to Google is
   told they will be sent there on submit.

**After Submit:** a client who rated 4–5 **and** said yes to a Google review is
taken straight to the firm's Google review page. Everyone else sees a thank-you
message. (The form's `external.postSubmit.redirectWhen` —
[External forms](../02-YisraForms/15-external-forms.md#after-submit--externalpostsubmit).)

## What the office gets

Every submission emails the staff named in the **`feedback_notify_to`** setting
(Config → Firm → routing, "Client feedback notices to"; SB at setup). The email
leads with what matters:

- the rating, and whether they said yes to a Google review and were sent to the
  review page — we cannot see whether they actually posted one;
- a call-back request, and a referral (someone who needs legal help);
- for a linked submission, the case number, the Primary client on file, and
  links that open the case and the client;
- then every answer the client could see (an answer they gave and then hid by
  changing an earlier one is left out).

A linked submission is also logged on the case (type *form*), and it is listed
on the case's **Form Submissions** tab. To change who gets the email, change
the setting — no automation needs editing. The work is done by the workflow
**Client Feedback Survey — notify** (the form's `onSubmit` workflow).

## Differences from the Jotform

- A **review page** before Submit (every card-layout form has one).
- The follow-up screens appear only on an explicit **yes**: skipping "do you
  know anyone?" no longer opens an empty referral screen, and skipping "anything
  to change your mind?" no longer asks how to improve.
- The referral screen is headed "Who should we reach out to?", so the client
  knows the name and phone are the other person's.
- The drawing contact is prefilled from the case when the link carries one.
- The rating is a row of stars (radio display `stars`) instead of a 1–5 scale.
- The call-back note says why we are asking for their details.
- The Google redirect also checks the rating, so a client who said yes and then
  lowered their rating to 1–3 is not sent to Google.
- The office email goes to a setting (SB) instead of the Jotform's fixed
  stuart@4lsg.com notification, and includes the case and client.
