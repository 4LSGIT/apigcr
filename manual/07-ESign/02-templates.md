# 2 — Templates

## For operators

A **contract template** is the reusable half of a signature request: the
document, where each person signs, and which blanks get filled from the case.
Build it once, send it a hundred times.

**More → Signatures → Templates.**

A template carries:

| | |
|---|---|
| **Name and kind** | What it is and how it's categorized |
| **The document** | The PDF itself |
| **Placements** | Boxes on the page — signature, initials, date, text |
| **Prefill schema** | Which blanks fill from the case, and from what |
| **Filing subfolder** | Where the signed copy lands in Dropbox |
| **Expiration** | How long the client has |
| **Reminders** | Optional nudges — or off |

### Two kinds of box, and the difference matters

- **Signer fields** — signature, initials, date, and the interactive ones
  (free text, checkbox, dropdown, radio). These go to the provider, which draws
  them on the signing page for the client to act on.
- **Text fields** — filled in by *us*, before the document leaves the building.
  The provider never sees them. This is how a case number or a debtor's address
  gets onto the page.

The practical rule: **if the client should touch it, it's a signer field; if it
should already be filled in when they open it, it's a text field.**

### Errors surface when you save, not when you send

Every rule that can be checked without a case is checked at **save** time — an
unknown resolver, a placeholder you declared but never used, a malformed
placement. The person who can fix a template error is the person authoring it,
and they're looking at the editor right now. Not the staff member sending a
retainer three weeks later.

### Templates are never deleted

There's a **Deactivate** button and no delete. Signed requests point back at the
template they came from; deleting one would orphan the record of what was
actually signed. Deactivating takes it out of the picker and leaves the history
intact.

---

## Technical reference

### Placement schema

Neutral — no vendor coordinates. `services/esign/placements.js` is the
validator and *only* the validator; the Zoho coordinate transform stays in the
vendor file.

```js
{ coord_space: 'pdf_user_space',   // optional; the only accepted value
  fields: [ {
    page:   number,   // 1-BASED
    x:      number,   // points from the page's LEFT edge
    y:      number,   // points from the page's BOTTOM edge
    w:      number,
    h:      number,
    type:   'signature' | 'initial' | 'date' | 'text' |
            'input_text' | 'checkbox' | 'dropdown' | 'radio',
    signer: number,   // signer fields: matches Recipient.order (1-based)
    label:  string,   // signer fields except radio: what the SIGNER sees
    key:    string,   // TEXT fields: which prefill key fills this box
    font_size: number // TEXT fields, optional
  } ] }
```

Per-type extras, all signer-class: `max_length` (input_text, 1–2048),
`default` (input_text prefill the signer can edit; dropdown pre-selection, must
be one of `options`), `checked` (checkbox/radio), `options` (dropdown,
required), `group` + `value` (radio, both required; `value` unique in group).

> **Set `label` on signer fields.** Zoho renders the field name in the box, so
> without one the client sees `Signature_4`.

**The schema is validated twice, deliberately.** `esignSendService` validates
*before* `createRequest` so a bad placement never mints an orphan draft row;
`zohoSignProvider` validates again before the network call so a bad placement
never costs an API call or a credit.

### Text fields never leave the building

`services/esign/pdfFill.js` draws the resolved value into the box with `pdf-lib`
before the document is transmitted, and `neutralToZohoFields` skips text fields
entirely. A text field carries `key` (which prefill value fills it) where a
signer field carries `signer` (who acts on it).

### Prefill resolvers

A template's `prefill_schema` declares keys; each key may name a **resolver**.

**The whitelist is literal.** `RESOLVERS` is an explicit map from resolver
string to function. There is no dot-path evaluation and no dynamic property
walk — `debtor1.name` is an opaque *name* that happens to contain a dot, not a
path into anything. A resolver that isn't a key of that map does not exist, and
the template service rejects it at save time with `ESIGN_BAD_RESOLVER`.

| Group | Resolvers |
|---|---|
| `case` | `case_name`, `case_number`, `case_number_full`, `debtor_names`, `docket`, `chapter`, `open_date`, `file_date`, `judge`, `trustee` |
| `debtor1` / `debtor2` | `name`, `email`, `phone`, `address_street`, `address_csz`, `ssn_last4`, `ssn_masked` |
| `trustee` | `name`, `address_street`, `address_csz`, `phone`, `email` |
| `firm` | `name`, `phone`, `email`, `website`, `address`, `address_line1`, `address_line2` |
| `attorney` | `name` |

`ssn_last4` and `ssn_masked` are the short forms most documents want. They
are no longer the only path: since the 2026-09-24 ruling an expression
resolver can reach the column directly with `{{contacts.contact_ssn}}` and
get all nine digits — which is what Form 121 needs. Both render the masked
form identically (`xxx-xx-6789`), so the same number never looks different
on two documents.

Formatting helpers (`formatPhone`, `formatDate`, `formatMoney`, `formatNumber`)
normalize output so two templates don't render the same value differently.

### Settings as prefill values

An expression resolver can read an app setting: `{{setting.KEY}}`, or
`{{setting.KEY.name}}` / `.email` / `.phone` on a user-type setting. Use it for
firm-wide values that several templates share — a standard fee, a payment
address — so changing the setting changes every template at once:

| Want | Resolver |
|---|---|
| The setting, always | `{{setting.fee_ch7}}` |
| The case's value, else the setting | `{{cases.case_fee\|default:{{setting.fee_ch7}}}}` |

The read goes through `lib/settingRefs`, the same gate `get_setting` uses: the
key must exist spelled exactly, and a secret never resolves. Both are checked
when the template is **saved**, so a typo stops the save instead of printing a
blank line weeks later.

### List sources (options rows)

An `options` row feeds a dropdown (the placement names it with `options_key`).
Its list can be typed when sending, or pre-filled from a **list source** set on
the row in the template editor. The server resolves it
(`services/esignPrefillLists.js`), so every way of sending — the BK sending
form, Send for Signature, the generate form, Casey and the API — offers the
same list. It is a default, never a lock: the person sending can edit the list,
and what they send wins.

| Source | Spec | Produces |
|---|---|---|
| Dates | `{source:'dates', from, count, step, weekdays_only, if_past, format}` | A run of dates |
| Setting | `{source:'setting', key}` | The setting's value as a list |
| Default list | `{source:'static', options:[…]}` | The list stored on the template |

**Dates.** `from` is `today` or one date field written `{{table.column}}`
(any column an expression resolver can reach — which is where a custom date
field lives). `count` steps of `step` (`day`, `week`, `month`) are listed
**inclusively**: 14 days is the start date and the 14 after it. Dates before
today are never listed. When every date has passed, or the record has no
`from` date, `if_past` decides: `today` restarts the same window from today,
`empty` leaves the list for staff to type. "Today" is the firm's calendar date.
`format` uses the same tokens as the `|date:` modifier (`MM/DD/YYYY`,
`ddd, MMM D, YYYY`, `MMMM YYYY`). A dropdown holds 50 options, so `count` tops
out at 49.

The post-filing fee agreement's rule — first payment within 14 days of filing,
or the next 14 days if that has passed — is:

```json
{ "source": "dates", "from": "{{cases.case_file_date}}", "count": 14, "if_past": "today" }
```

**Setting.** The value becomes a list by the first rule that fits: a JSON
array; else one choice per line; else a single comma-separated line. Choices
that contain commas need one of the first two forms. `KEY.name` on a user
setting lists those users' names.

Each source also returns a one-line **hint** ("Through 12/09/2026 — 14 days
from cases.case_file_date (11/25/2026)") that the sending forms print under the
box, so a restarted or empty list explains itself. The prefill endpoints return
it as `hints`, beside `values` and `missing`.

### `contract_templates`

| Column | Purpose |
|---|---|
| `name`, `kind`, `template_type`, `purpose` | Identity and categorization |
| `body` | The document |
| `prefill_schema` | Declared keys → resolvers |
| `placement_json` | The placement schema above |
| `file_subfolder` | Where the signed copy is filed |
| `completion_targets` | What to do on completion |
| `reminder_seq_id`, `reminders_off` | Reminder sequence, or explicitly none |
| `expiration_days` | Client's window |
| `active` | The soft-delete flag — there is no hard delete |

`esignTemplateService` is the **only writer**; readers are
`esignSendService.sendFromTemplate` and the template routes.

### Kinds are free vocabulary

Templates may declare kinds beyond the four built-ins (≤64 chars, non-empty).
The send-time legal set is the union, computed by
`esignSendService.legalKinds()` consulting `listActiveTemplateKinds()`.
Dependency direction is one-way: send requires template, never the reverse.
