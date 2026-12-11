# Contacts

A contact is a person. Every individual the firm has any relationship with — a client, a potential client, a co-debtor, a spouse — lives in the contacts table. Contacts are the foundation of the entire system. Cases, appointments, tasks and log entries all ultimately connect back to one or more contacts.

---

## What a Contact Record Contains

| Field | Description |
|---|---|
| Name | First, middle, and last name stored separately. The system automatically maintains a full name (`contact_name`), a last-first-middle format (`contact_lfm_name`), and a short last+remainder format used in some displays. |
| Preferred name | `contact_pname` — what the person actually goes by, when it isn't their first name. |
| Phone | The primary number, used for SMS. A contact may hold **many** — see below. |
| Email | The primary address. Again, a contact may hold many. |
| Address | Street, city, state, zip — likewise. |
| Date of Birth | Used for identity verification and certain legal filings. |
| SSN | An ordinary field since the 2026-09-24 ruling — staff read it, reports can select it, templates can print it. The firm files Form 121; there is no point pretending otherwise. Two places still refuse it, and neither is about staff: the client portal (those values land in a client's browser) and automation event envelopes (they persist after the contact changes). The all-contacts list does not show it, which is a layout choice — that list shows very little. Org contacts keep their EIN in this same field. |
| Tags | Free-form labels on the contact, used to filter the contact list. |
| Notes | Free-text notes about the contact. |
| Type | What kind of contact this is (client, opposing party, and so on). |

Not shown on the form but worth knowing about: `contact_token`, a per-contact
bearer minted at creation that makes booking and video links resolve without a
separate step, and `portal_enabled` / `portal_session_version`, which govern
[client portal](../06-Client-Facing/02-client-portal.md) access.

### More than one phone, email or address

The fields above are the *primary* of each. Behind them sit three child tables —
`contact_phones`, `contact_emails`, `contact_addresses` — and a contact can hold
any number of rows in each. Every row carries:

- a **label** (Mobile / Home / Work / Office / Fax / Other for phones; Personal /
  Work / Other for emails; Home / Work / Mailing / Other for addresses),
- **`is_primary`**, which is the one mirrored onto the contact record,
- **`verified`**,
- **`start_date` / `end_date` / `end_reason`** — so a number the client no longer
  uses is *ended*, not deleted. History is preserved and an old message still
  links to the right person.

Phones additionally carry their own `sms_optout` ("SMS opted out") and
`mms_capable`; emails their own `email_optout` ("No marketing email"). Consent
belongs to the number or address itself, not to the row (YisraMail, Oct 2026):
ticking or clearing the box records a dated, attributed consent change, and a
number that moves to another contact — or comes back after being ended —
keeps its opt-out. What each one stops:

- **SMS opted out** stops every automated text (workflows, sequences,
  campaigns, appointment / booking / manage-page confirmations); a person
  texting it from Comms, the Communications tab, the sending forms or Ask
  YisraCase is asked to confirm first. A client's own STOP / START text sets and
  clears it by itself — see [Text opt-outs](17-text-opt-outs.md).
- **No marketing email** stops marketing email only (newsletters, marketing
  campaigns). Case, appointment and other operational email still goes, with
  no warning — the law that requires the opt-out (CAN-SPAM) covers commercial
  mail only.

Only a box you actually change counts as a consent decision. Saving the
contact for some other edit never touches consent, even if the number opted
out (a STOP, another staff member) after you opened the contact. If you DO
change a box and the number's or address's consent already moved since you
opened the contact, the save is refused with **"Consent changed"** and nothing
is saved: reload the contact, check the box's current state, and make the
change again if it is still needed. Clearing an opt-out is a staff decision —
an API integration can set one but never clear one. Automations
(`update_db` / `insert_db`) cannot write either box at all.

**Consent badges and history.** Under each phone and email row the contact
page shows a small chip for every kind of message that number or address is
opted out of — **SMS: stopped**, **No marketing email**, or a newsletter by
name (**Newsletter: off**) — and a **history** button. A number or address with
no recorded consent shows nothing. **History** lists the latest 50 consent
changes for that number or address, newest first: when (firm time), opted out
or in, for what, how it was recorded (staff, a text keyword, the unsubscribe
page, a bounce, an import …), who, and any note. **Export CSV** in the same
window downloads all of them — what to send when someone asks the firm to
prove an opt-out. Badges and history belong to the number or address, so they include
changes made while it was on another contact.

**A note with your change.** When you tick or untick one of the two boxes on a
saved row (open the row's ⚙), an **Opt-out note (optional)** box appears under
it. What you type — who asked, how ("client called 11/1 and asked to resume
texts") — is saved with that consent change and shows in history. A note
beside a box you didn't change is not saved, and a new row has no note box
(adding a number is never an opt-in).

Search reaches into these tables, so looking up an old number still finds the
contact — including numbers that have been ended.

The name fields are the most important to understand. You always write `fname`, `mname`, and `lname` — the system's database triggers automatically compute and update the derived display formats. You never need to set the formatted name fields manually.

---

## Contacts and Cases

A contact can be linked to any number of cases. The relationship type is recorded for each link:

- **Primary** — the main client on the matter
- **Secondary** — co-debtor, spouse, or other party with a direct role
- **Other** — involved but not a primary party
- **Bystander** — on record for informational purposes

When you open a case, you will see all of its linked contacts and their relationship types. When you open a contact, you will see all of their cases.

---

## Contacts and Each Other

Separately from cases, two contacts can be related **to one another** — a
co-debtor, a spouse, a parent, an employer, whoever referred them. These live in
`contact_relations` and use a registry of typed relationships, each with a
direction:

| Type | Forward | Reverse |
|---|---|---|
| `co_debtor` | Co-debtor with | *(symmetric)* |
| `domestic_partner` | Domestic partner of | *(symmetric)* |
| `sibling`, `sibling_in_law` | Sibling of | *(symmetric)* |
| `business_partner`, `opposing_party`, `other` | … | *(symmetric)* |
| `parent_child` | Parent of | Child of |
| `parent_in_law` | Parent-in-law of | Child-in-law of |
| `employer_employee` | Employer of | Employee of |
| `attorney_client` | Attorney for | Client of |
| `opposing_counsel` | Opposing counsel for | Represented by (opposing) |
| `guarantor` | Guarantor for | Guaranteed by |
| `power_of_attorney` | Power of attorney for | POA held by |
| `emergency_contact` | Emergency contact: | Emergency contact for |
| `referred_by` | Referred by | Referred |

Symmetric types read the same both ways; the rest render the forward label from
one contact and the reverse from the other, so you never have to record the pair
twice. Relations carry `start_date` / `end_date` and an `active` flag, so a
former spouse stays on the record as a former spouse.

The registry is data (`contact_relation_types`), not code — a new relationship
type is a row, and `GET /api/relation-types` serves the live list.

---

## Contacts and Appointments

Appointments always belong to a contact. The contact record shows the full appointment history for that person, regardless of which case (if any) the appointment was tied to. This means you can see at a glance whether someone has attended consultations in the past, no-showed, or been rescheduled.

---

## Finding a Contact

From the Contacts tab, what you type is classified and matched accordingly:

| You type | What it matches |
|---|---|
| Digits, 7 or more | A phone number — the primary, the secondary, **and** any row in `contact_phones`, including ended ones |
| Digits, fewer than 7 | A contact ID |
| Anything containing `@` | An email — primary, secondary, and any row in `contact_emails` |
| Anything else | A name — full-text on `contact_name`, plus partial matches on the full name, first + last, first alone and last alone |

There is also a **Role** filter — checkboxes, so any combination of roles can
be on at once; **No roles** (which clears the other boxes, and they clear it)
lists only the contacts holding no active role; nothing checked means
everyone. **Order By** sorts by last name, first name, ID or date of birth, either direction — or click the **ID**, **Name** (last name) or **Date of Birth** header; contacts with no date of birth sort last either way. The **Birthdays** filter lists only the contacts whose birthday falls in the next 7 days, the next 30 days, this month or next month, soonest first (a Feb 29 birthday counts as Feb 28 in other years) — **Export** in the footer turns that into a greeting list.

**Columns** at the bottom of the table (next to Print and Export) opens a dialog that picks which columns the table shows **and in what order**. Tick or untick a column (at least one always stays); drag a row by its ≡ handle, or use the ↑/↓ buttons on a touch screen, to reorder; **Reset order** restores the default. The choice is saved in your browser per user — each device keeps its own view, and a column added in a later release shows up on every device automatically, at the right-hand end of any custom order. Printing prints the table as shown. **Export** asks which columns to export: **All columns** (the full export set — more than the table shows, including first/middle/last name, city, state, zip and tags) or **As shown on screen** (exactly your visible columns, in their on-screen order; the file name carries `-view`).

Custom fields can join the picker too: a contact field whose definition has **Offer as a list column** ticked (More → YisraCase Config → Fields) appears in the Columns dialog, **off** until you turn it on. These columns show the stored value, sort like any other column (multiselects excepted), and ride along in "As shown on screen" exports.

> **You cannot search by date of birth or SSN.** Neither is a search key
> anywhere in the system. If you only have a birth date, narrow by name first.

---

## Creating and Editing Contacts

When creating a contact, provide first name, last name, and at minimum a phone number or email address. Middle name is optional.

**Already on file?** Before the New Client dialog creates anyone — from the
New Client button, a case's **Add Person → Create new**, or New Case's
**+ New client** — it checks the phone and email against existing contacts.
If either is on file, the matches are listed and nothing is saved until you
choose:

- **Use** — the existing contact is used as-is: attached to the case, or the
  new case and appointment are created on it. Nothing on their record changes.
- **Create a separate new contact** — a new contact is made. A phone or email
  belongs to one contact at a time, so where a match says **same phone** /
  **same email** the new contact **takes it over** and it ends on the contact
  that has it now. For a spouse sharing a phone that is usually wrong: clear
  the phone field first and add it later as needed. A match that says **had
  this phone** is a former or old-style record — nothing moves.

Changing the phone or email at any point before saving asks again. If the
contact is saved but a later step (the case, the appointment) fails, trying
again reuses that contact rather than making a second one.

**Same name on file?** Then the dialog checks the name. Contacts with the same
first and last name (a middle name is ignored; "Mike" does not match
"Michael") are listed under **Same name on file**, each with how many cases
they have, their latest case, and their phone and email. That way a client is
easy to tell apart from an old lead with the same name. This stops the save
**once** per name:

- **Use** — same as above: the existing contact is used as-is. The phone and
  email you typed are **not** added to them. Add those on their file.
- **Add again** (or **Create a separate new contact**) — the new contact is
  made. A shared name is not proof of the same person, so it never blocks.

Changing the name asks again. If the name check itself fails, the save goes
through.

From a case's **Add Person → Create new** the dialog makes the person only —
no Case Type, no **Add & Open Case** and no appointment box, since the person
is being added to the case you're on.

From **Attach phone/email to contact → Create new contact** (an unknown
number or address in the Log, or Comms' add to a client) the dialog opens
with that phone or email filled in. It isn't checked again — the attach
window already listed who matches it — but any other phone or email you type
there is, as above, without **Use** (you are making a new contact for that
number). If someone holds that number right now, the attach window says
**Create new takes it from them**.

**ISSN co-debtor.** Saving the ISSN form with a new co-debtor creates them as a
new contact. A phone or email that someone already holds — usually the
debtor's, shared by the spouse — is **left off** the co-debtor (so it stays
with the debtor), and a notice says which. If the check can't run, the
co-debtor isn't created and a notice says so; save again.

**Website and Calendly leads.** A lead whose phone or email matches one
contact on file goes onto that contact: blank fields are filled in and a new
phone or email is added, but nothing already on file — name, date of birth,
SSN, address — is ever overwritten. If the lead's **name differs** from the
contact's (spelling, case and accents aside), nothing on the contact changes
at all: a **Check contact match** task goes to the *Contact-match review*
person (YisraCase Config → Firm → Routing; blank = the *Default task
assignee*) listing what the lead submitted — never a date of birth or SSN.
Same person: copy what's new onto the contact. A different person (often a
spouse): create them as a new contact. Meanwhile the lead's case and
follow-up carry on under the matched contact.

When editing, fill in only the fields you are changing. The system will not overwrite fields you leave blank on a partial update — only the fields you submit are modified.

> **Important:** Name changes are handled by the database automatically. If you update `fname`, `mname`, or `lname`, all derived name fields update instantly. You do not need to update `contact_name` or `contact_lfm_name` separately.

---

## The Contact Log

Every contact has an activity log. Log entries are created automatically when:

- An appointment is scheduled, attended, marked no-show, or canceled
- A case is opened or its status changes
- An SMS or email is sent through the system
- A task is completed

You can also write manual log entries for phone calls, in-person conversations, or any other interaction worth recording.
