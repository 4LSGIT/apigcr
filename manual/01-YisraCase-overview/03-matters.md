# Matters (Cases)

A matter — called a *case* in the system — is a legal engagement. It represents a specific piece of work the firm is doing for a client: a bankruptcy filing, a debt negotiation, a consultation that may develop into a full engagement. Every case has at least one contact attached to it as the primary client.

---

## Case Identifiers

Each case is assigned a short unique ID when it is created. This is the internal identifier used throughout the system. IDs created from August 2026 onward are 8 uppercase characters drawn from an alphabet with the letters I, L, O, and U removed (e.g. `7XK4MQ2R`) — so there is no 1-vs-I or 0-vs-O ambiguity when an ID is read aloud, handwritten, or typed. Older IDs (e.g. `uT7EU36v`) remain valid and are not renamed. Separately, once a case is filed with the court, it receives a court-assigned case number, which is stored alongside the internal ID.

---

## Case Type

The case type describes the kind of legal matter. Examples include:

- Bankruptcy - Ch. 7
- Bankruptcy - Ch. 13
- Debt Settlement
- Consultation

Case type drives several behaviors in the system — which workflow templates apply, which appointment types are relevant, and how the case is displayed and filtered.

---

## Case Stage vs. Case Status

These are two distinct fields that work together to describe where a matter stands.

**Case Stage** is a fixed set of values that tracks the matter's position in the legal lifecycle:

| Stage | Meaning |
|---|---|
| **Open** | Active engagement; work is in progress — the default for a newly created matter, including a prospective one |
| **Pending** | Awaiting something before proceeding — documents, payment, a court action, client response |
| **Filed** | Petition or filing has been submitted to the court |
| **Concluded** | The legal process has reached its end (e.g., discharge granted, settlement reached) but the file is not yet closed |
| **Closed** | The firm's engagement is fully concluded and the matter is archived |

**Case Status** is a free-text field for the current operational state within a stage — more specific notes like "Waiting on docs," "Contract sent," or "341 rescheduled." Status is set and updated manually and does not have a fixed list of values.

Think of Stage as the milestone and Status as the current note on that milestone.

> **With pipelines enabled, both are set by the pipeline.** Each pipeline stage maps to one of the five Stage values and carries a status label; advancing a case writes both. Status stays editable, but the next advance replaces it. See [Pipelines](13-pipelines.md).

---

## Leads

Leads are prospective matters. There is no separate "Lead" stage and **no
separate Leads tab** — a lead is an ordinary case that has not progressed yet,
carrying the normal `Open` default, and it lives in the Cases tab with
everything else. The Cases list labels its id column *Lead ID* for historical
reasons; it is `case_id`, the same identifier every case has.

What actually distinguishes a lead is `pipeline_phase`, which is `intake` until
the case is retained and `case` afterwards. That is the field
[pipelines](13-pipelines.md) advance, and the intake→matter hand-off is a
pipeline transition, not a stage change.

A few things to know about Leads:

- Leads are created automatically through the intake process when a new prospective client is entered
- Leads that do not convert should be set to Closed

> **The Stage filter cannot list leads.** It offers the five `case_stage`
> values, and a lead sits in **Open** beside retained matters that have not been
> filed yet. Use a [view](../05-Subsystems/05-YisraView.md) on `pipeline_phase`
> to list leads.

---

## Case Captions

A caption is the court's name for a case, so a case has one only once it has a docket number. Leads and unfiled matters are blank, and the client's name stands in for them.

| Case | Caption | Where it comes from |
|---|---|---|
| Bankruptcy (Chapter 7, 11, 13), either side | `In re` + the debtors as the court names them: *In re Dennis Gardin and Alicia Gardin* | First court email |
| Adversary proceeding | The court's name, unchanged: *Schneyer v. Childs* | First court email |
| Other federal case on ECF | The court's name, unchanged | First court email |
| State court, or any docketed case with no ECF email | *Plaintiff v. Defendant* | Typed in Case Details |
| Not a court matter | Blank | |

The first court email to name a case fills an empty caption. After that nothing overwrites it, so when the court renames a case, or staff have typed a fuller version, the existing caption stays. Staff can correct a caption in Case Details at any time.

## The Court Field

Every case can carry a **Court** — a pick from the firm's court list (short
names like MIEB or 36D; the full names show in the picker). It lives in Case
Details with the other custom fields, and new courts are added in Config →
Custom Fields.

Like the caption, the court fills itself where the record proves it: a court
email on a docketed case stamps the sending court, and a stamp never
overwrites a court already set — by hand or by an earlier email. State-court
cases have no court email, so staff pick their court by hand.

---

## Contacts on a Case

Every case has at least one contact linked as **Primary**. Additional contacts can be added with the following relationship types:

- **Primary** — the main client
- **Secondary** — co-debtor, spouse, or other party with a substantive role
- **Other** — involved party
- **Bystander** — on record for reference

A contact can appear on multiple cases in different roles. The same person might be Primary on their own bankruptcy and Secondary on a spouse's filing.

A database trigger blocks the exact same combination of case, contact **and** role from being added twice. Note what that permits: the same contact *can* be linked to one case under two different roles, because the guard keys on all three columns.

---

## What a Case Record Contains

Beyond the type, stage, and linked contacts, a case record holds:

- **Dates** — open date, file date, close date
- **Court information** — case number (short `25-12345` and full `2:25-bk-12345` forms), judge and trustee (both stored by name, not ID). Two cases cannot share a case number: a save that would give a case a number another case already holds, in either form, is refused and names that case — if they are the same matter, merge the cases. A number longer than 20 characters is refused too.
- **Bankruptcy-specific fields** — pre-petition garnishments, vehicle disposition elections (reaffirmation, redemption, replacement), pre-petition and post-petition course completion, 341 meeting date, and more
- **Notes** — free-text notes visible on the case record
- **Appointments** — all meetings tied to this case
- **Tasks** — tasks linked to this case or to any of its clients
- **Log** — full activity history

---

## Case Records Are Permanent

Cases are legal records and are not deleted from the system. If a matter is no longer active, set its stage to Closed. The full history — appointments, tasks, log entries, communications — remains accessible indefinitely.

---

## Opening a New Case

Cases can be created from a contact's record or through the intake flow. When creating a case:

1. Select the case type
2. The system generates a unique case ID automatically, retrying if a collision occurs
3. At least one contact must be linked as Primary
4. After creation, a Dropbox folder is created for the client's documents

The open date is set to the creation date automatically.

**New Case on the Cases tab** asks you to find the primary contact. If the
client isn't on file yet, click **+ New client**: it opens the New Client
dialog with your search text and the chosen case type already filled in, and
**Add & Open Case** there creates the contact and the case together.
The button refuses while a docket number is typed (the New Client dialog has
nowhere to carry it) — clear it and add it on the case afterwards.

**The Dropbox folder is stage-aware.** A case that already carries a docket
number is treated as *active* and gets the Active-tree naming convention plus
the four staff subfolders; anything else is *potential*. The naming templates
live in the `storage_folders` setting (its `case` block) rather than in code, so
changing the convention is a settings edit, not a deploy. If a case ends up
without a folder, the case page shows a **Create Dropbox Folder** repair button
that runs the same operation. See
[Dropbox](../04-Integrations/05-dropbox.md).

---

## Finding a Case

From the Cases tab, you can filter by:

- **Type** — a dropdown of checkboxes, one per configured case type with its
  subtypes indented under it. Checking a type takes the whole type (its
  subtype boxes grey out — they are included); checking individual subtypes
  takes exactly those type + subtype combinations. **Other (unlisted)** at the
  bottom catches every case whose type is not on the list — hand-typed types
  and cases with no type at all. Nothing checked means all types.
- **Stage** — checkboxes; check any combination of stages. Nothing checked
  means all stages.
- **Status** — text search on the status field.
- Search text (matches case ID, court case number, caption, notes, or the name of any contact on the case)

The **Caption** control in the filter bar sets how the table shows captions: **Column** gives them their own column, **In name** adds a line under the client only when the caption says something the client's name does not, and **Off** leaves them out. The choice is saved in your browser, so each device keeps its own.

**Columns** at the bottom of the table (next to Print and Export) opens a dialog that picks which columns the table shows **and in what order**. Tick or untick a column (at least one always stays); drag a row by its ≡ handle, or use the ↑/↓ buttons on a touch screen, to reorder; **Reset order** restores the default. The choice is saved in your browser per user — each device keeps its own view, and a column added in a later release shows up on every device automatically, at the right-hand end of any custom order. Printing prints the table as shown. Caption and Columns are independent: Caption decides how captions are presented, Columns decides whether the Caption column exists at all — hide it and captions appear only in **In name** mode (which itself needs the Client Name column visible).

**Judge** and **Trustee** are in the dialog as well, **off** until you turn them on (unlike a column a release adds, they don't appear on their own). They show the case's judge and trustee as written on the case and sort alphabetically, with blank ones at the bottom in either direction.

**Brand** is there too, off until you turn it on: the name of the case's brand, blank for the firm's own cases. It sorts by the brand's name, with the cases that have no brand at the bottom in either direction, and it is in the CSV export.

Custom fields can join the picker too: a case field whose definition has **Offer as a list column** ticked (More → YisraCase Config → Fields) appears in the Columns dialog, **off** until you turn it on — the firm's **Court** field ships that way. These columns show the stored value, sort like any other column (multiselects excepted), and ride along in "As shown on screen" exports.

**Export** in the footer asks which columns to export: **All columns** (the full export set — more than the table shows, including subtype, chapter, judge, trustee and brand) or **As shown on screen** (exactly your visible columns, in their on-screen order; the file name carries `-view`).

Results sort by open date descending by default.
