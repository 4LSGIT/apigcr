# Billing — design

Living document. It describes what is built and what is decided; figures about
any firm's money do not belong here (the repository is public).

**Built so far:** B1a, the schema below, applied on every tenant; B1b part 1,
the writer (`services/billing/ledger.js`) and the merge refusal; B1b part 2,
the `clio_mirror` import, run by hand from two scripts; B1c first cut, a
read-only Billing tab on the case page (below). No route, page or job calls
the writer yet.

## What this is

A tenant charging its own clients: what is owed, what was paid, payment plans,
and the events automations react to. It is not the platform charging tenants.

The centre is **a balance with a payment plan**, not an invoice. An invoice,
a statement and a receipt are documents produced from the ledger.

## The seams

These are decided once, because changing them later means rewriting money
history.

| Seam | Rule |
|---|---|
| Money | An integer count of the currency's minor unit, beside a currency code, on every money row. No floats, no bare decimals. |
| Ledger | `billing_ledger` is append-only. A correction is a new entry that names the entry it reverses; an entry is reversed at most once. |
| Balance | Never stored. Always a sum over the ledger. |
| Who owes | A payer (a contact, person or organization) and optionally a case. The payer is not always the client. |
| Processor | A driver. Engine code never names a vendor. |
| Card data | Never reaches this server or its database. A hosted page or hosted fields only. Stored: the processor's method id, kind, brand, last four, holder name. |
| Where money lands | A fund, named on every payment. There is no default fund. |
| What is sold | A catalog stored as data. No fee name or amount in code. |
| Rules | Stored as the tenant's configuration and run by the filter and automation engines. No practice-area rule in engine code. |
| Idempotency | Every charge attempt has a key of its own, also sent to the processor. An attempt whose result is unknown is looked up at the processor before anything is tried again. |

Engine, template, module (`ref/YISRACASE_VISION.md`): the tables and rules here
are the engine. A firm's fees, funds, late fee, reminder texts and collection
rules are its configuration. Trust accounting and time tracking are optional
modules on the same tables.

## Tables (B1a)

Migration: `ref/migrations/2026-12-29_billing_b1a_ledger.sql`, applied by
`scripts/billingB1aSchema.js` through `scripts/tenants.js migrate`. Column
facts live in the schema COMMENTs and so in `ref/database.sql`; this section
says only how the tables fit together.

- **`billing_funds`** — a destination account as the firm names it: operating,
  trust or other, with the legal owner when that is not the firm.
- **`billing_items`** — the catalog. `attributes` is the tenant's own object;
  the engine gives it no meaning, the tenant's rules read it.
- **`billing_invoices`** — a document that groups charges. It holds no amounts.
  Paid and overdue are derived, never stored. `number` is unique and NULL until
  the document is issued.
- **`billing_charges`** — something owed, or a draft of it, with a `kind`
  (service, expense, fee, adjustment, tax). `posted_at` NULL is a draft: not
  owed, freely editable (an unbilled time entry is a draft charge with hours).
  Posting sets `posted_at` and writes the charge's ledger entry in one
  transaction; from then on every column is fixed except `invoice_id`, so a
  posted charge can still be put on an invoice or moved to another.
- **`billing_payments`** — one row per attempt to take, record or give back
  money. A refund is an attempt of its own (`kind` refund, naming the payment
  it gives back), with its own idempotency key and status. `state` and the
  method facts change; the attempt's kind, payer, fund, amount and currency
  never do. The row is the attempt's status; the money it moved is in the
  ledger.
- **`billing_ledger`** — the only source of balances. Every entry is on one of
  two accounts:
  - `receivable` — what the payer owes the firm. Positive raises it, negative
    lowers it.
  - `held` — money the firm holds that is still the payer's: a trust deposit,
    a payment not yet applied. Positive is money held. A held entry always
    names its fund.

**What a case owes** is the sum of its `receivable` entries. **What is held**
is the sum of `held` entries, per fund. The two are never added together:
money in trust pays no charge until it is applied. Sums are taken per currency.

How the common cases are written:

| Event | Ledger entries |
|---|---|
| A charge is posted | `charge`, receivable, positive, with `posts_charge_id` = the charge |
| A negative line is posted (a discount) | `credit`, receivable, negative, with `posts_charge_id` = the charge |
| A charge of zero is posted | No entry: the ledger holds no zero. The charge row is the record |
| A payment pays what is owed | `payment`, receivable, negative, naming the payment and its fund; the charge or invoice when the application named one |
| Money arrives to be held (a trust deposit, an advance) | `payment`, held, positive, naming the payment and the fund |
| Held money is applied to what is owed | `transfer`, held, negative + `transfer`, receivable, negative; both carry one `group_key` |
| A succeeded payment later fails (a bank return) | `reversal` of each of its entries; the payment's `state` moves to failed |
| A refund | The refund attempt's own `refund` entry: receivable, positive, when the money had paid a charge (it is owed again unless a credit follows); held, negative, when held money is given back |
| The bank takes a payment back (a chargeback) | `chargeback`, naming the payment and its fund, with a refund's signs |
| A credit or a write-off | `credit` / `writeoff`, receivable, negative |
| A posted charge was wrong | `reversal` of its entry, then a new charge |

A charge is posted **once**: `posts_charge_id` is unique, so a second posting
entry for one charge is refused. After a reversal the correction is a new
charge row, never a second posting of the old one. Entries written in one
action share a `group_key`, which is also how a bad import batch is found and
reversed entry by entry.

A receivable payment entry with no `charge_id` is applied to the case's
charges by the tenant's allocation order when a per-charge figure is asked
for. An entry that names a charge is an explicit allocation and is never
re-ordered.

**A reversal** mirrors the entry it names: opposite amount, same account,
payer, case, fund, charge, invoice, payment and currency — so a per-charge or
per-invoice sum is undone exactly where it was made. It cannot name another reversal, and an entry
is reversed at most once.

### Imported rows

`source` + `external_id` + `external_rev` make an import repeatable: the same
row imported twice is one row. When an imported row was wrong and has been
reversed, its corrected copy is written with the next `external_rev`; the
importer reads the highest revision as current. External ids, idempotency keys
and group keys are `utf8mb4_bin` (`ref/SCHEMA_CONVENTIONS.md`): a provider's id
is case-sensitive.

### What the database itself refuses

Proven on a real engine by `tests/billingB1aSchema.mysql.test.js`. The
server's sql_mode is relaxed, so every one of these is a CHECK, a key or a
trigger. The words (types, kinds, states, accounts) and the fixed text columns
are compared byte for byte: `Credit` or `credit ` is not `credit`.

- UPDATE or DELETE on `billing_ledger`.
- UPDATE of a posted charge's facts, or its DELETE.
- A change to a payment attempt's kind, payer, fund, amount or currency.
- A change to a fund's kind or currency once a payment or an entry names it.
- An entry of zero; an unknown entry type or account; a payer of 0; a blank
  case; a date before 2000 (the zero date included); a currency that is not
  three capital letters.
- A `charge` entry that is not positive, not receivable, or posts no charge; a
  second posting entry for one charge.
- A `payment` entry without its payment and fund, or with the wrong sign for
  its account; a held entry without a fund.
- A `credit` or `writeoff` that is not receivable and negative; a `refund` or
  `chargeback` without its payment and fund, or with the wrong sign for its
  account.
- A posting, issue, due or received date before 2000 (which is what the mode
  makes of text that is no date).
- A reversal that does not mirror an existing entry; a second reversal of one
  entry; a reversal of a reversal.
- A payment that is not positive, has no existing fund, or is a refund that
  names no payment.
- A second row with one source's external id and revision; a second payment
  with one idempotency key; a second invoice with one number.

What it does not refuse, and who must:

- `TRUNCATE` and `DROP` bypass triggers, and an account with the TRIGGER
  privilege can drop one. Neither is ever run on these tables; the schema
  drift check reports a missing trigger.
- A string longer than its column is cut by the relaxed mode. The writer
  checks lengths (`last4` is four digits, a description fits) before it writes.
- A number given as text that is no number is stored as 0 by the relaxed
  mode. A charge of zero is legitimate, so no CHECK can tell the two apart:
  the writer passes numbers.
- That a ledger entry agrees with the charge or payment it names: payer,
  case, currency, the amount of a posting entry, and that the charge it posts
  is posted in the same transaction. That a refund is no larger than what its
  payment still holds, in the same currency, and is not a refund of a refund.
  That a payment with no ledger entry is voided, not deleted. The writer
  (below) is where these hold; nothing else writes these tables.
- `cases` and `contacts` are referenced by convention, without a foreign key,
  as elsewhere in the schema. So **a case or contact that has ledger entries
  is not merged into another, and not deleted**: the ledger cannot be
  re-pointed (it is append-only), and a merge that left it behind would strand
  the balance. `mergeCases` refuses to absorb a case that any billing row names
  (`MERGE_BILLING`, in the preview too; `force` does not override it) — merge
  the other way round when the other case has none; two cases that both have
  billing stay two cases. The refusal holds against a billing write made at
  the same moment: inside its transaction the merge locks the case row
  `FOR UPDATE` (the writer holds it `FOR SHARE`) and asks again with a locking
  read; a write that begins later finds no case. Nothing else deletes a case, and nothing merges or
  deletes a contact; a path that ever does asks `caseHasBilling` or its contact
  twin first.

The triggers are created by the account that runs the migration (root, through
the tenant runner), which is their definer. The app account needs no extra
privilege for them to fire.

## The writer

`services/billing/ledger.js` is the only code that INSERTs or UPDATEs the
invoice, charge, payment and ledger tables. Its functions take a connection
that is inside the caller's `withTransaction`, make no call outside the
database, and refuse (`err.code` `BILLING_*`) before they write. Every one,
the four setters included, is one fact or nothing: it runs inside a
SAVEPOINT, so a caller that catches a refusal and goes on (an import, row by
row) commits no half of it. It refuses outside a transaction
(`BILLING_NO_TX`) and while another call runs on the same connection
(`BILLING_BUSY`). A caller opens its transaction with
`ledger.transaction(db, fn)` (below, deadlocks):

| Function | What it writes |
|---|---|
| `createInvoice`, `setInvoiceState`, `setInvoiceDetails` | A document; its state; its number and dates, the three written together (null clears one), and its `attributes` when the caller gives them |
| `createDraftCharge`, `postCharge`, `addCharge` | A draft; its posting entry; both at once |
| `setChargeInvoice` | The one change a posted charge allows |
| `recordPayment` | An attempt and, when it succeeded, its applications and the money held |
| `setPaymentState` | An attempt's status. It moves no money |
| `adjust` | A credit or a write-off |
| `applyHeld` | Held money onto what is owed: two entries, one group key |
| `reverseEntry` | The mirror of one entry |

- A number is a JS whole number; a date is `YYYY-MM-DD` text and a time
  `YYYY-MM-DD HH:MM:SS` UTC text. Anything else is `BILLING_INVALID`, and so is
  a value larger or longer than its column (the relaxed mode would store the
  column's largest number, or cut the text). A charge's `external_id` is at
  most 184 characters: its posting entry's is `charge:` + that.
- The case and the payer a write names must exist (`BILLING_NOT_FOUND`), and
  the writer holds both rows `FOR SHARE` until the caller's transaction ends.
  The case id is stored as the case table spells it.
- An entry that names a charge or an invoice has that row's payer, currency
  and case (an invoice with no case takes any case of its payer). Nothing is
  applied to a draft charge or to a void invoice (`BILLING_VOID`).
- A fund not in use takes no payment (`BILLING_FUND_INACTIVE`). Money paid
  into a trust fund is held, never applied directly (`BILLING_TRUST`);
  `applyHeld` applies it.
- A payment's applications and held money never exceed the payment. What is
  left over is simply not applied; the writer invents no application.
- `applyHeld` reads what is held with a locking read, so two applications at
  once cannot both spend the same money. A plain read answers from the
  transaction's snapshot and let both through — the real-engine test holds it.
  It is native only (no `source`), and its group key names the one
  application: a key already in the ledger is refused (`BILLING_DUPLICATE`),
  so a repeated call does not apply the money twice.
- What is held is counted per payer and fund. The case on a held entry is a
  note of what the money was paid for, and `applyHeld` may apply it to another
  case of the same payer.
- `reverseEntry` does not reverse a reversal, an entry already reversed, or one
  leg of a transfer alone (`BILLING_TRANSFER`: held again and still off the
  debt would be money made). Reversing a deposit that was already applied
  leaves what is held below zero — the true state after a bank return, and
  for the firm to settle.
- A write that carries `source` + `external_id` (at one `external_rev`) is
  repeatable: when that row exists AND says the same thing, nothing changes and
  it is returned with `existing: true`; when it says something else the write
  is refused (`BILLING_DIFFERS`, naming what differs), so a different fact is
  never hidden behind an id seen before. Every ledger entry shares one id
  space per source — an import prefixes its ids by kind (`charge:` is the
  writer's own). What is compared:

  | Row | Compared | Not compared |
  |---|---|---|
  | Invoice | payer, case, currency | state (returned as stored; `setInvoiceState` moves it), number, dates, attributes |
  | Charge | payer, case, currency, amount, kind, date, description; the invoice while it is a draft | a posted charge's invoice (`setChargeInvoice` moves it), quantity, unit amount, staff, minutes, attributes |
  | Payment | payer, case, fund, amount, currency, and where the money went: every entry's account, case, charge, invoice, amount, id and date | state (returned as stored; `setPaymentState` moves it), method, received time, attributes |
  | Credit, write-off | type, payer, case, currency, amount, charge, invoice, date | memo, group key |
  | Reversal | the entry it reverses | date, memo, group key |

  `addCharge` posts a matching charge that is stored as a draft. A payment
  imported while pending holds no entries, so the same id cannot later carry
  its applications: the import writes the succeeded payment at the next
  `external_rev` and voids the pending row.
- The row an id names is looked up with a plain read, then read again under a
  lock when it is there. A locking read of a row that is not there would lock
  the gap, and two imports of different new rows then deadlock on their
  inserts. A row committed by another transaction after this one began is met
  by the INSERT as a duplicate key, read under a lock and compared as above.
- Errors that come from the database (a duplicate `idempotency_key`, invoice
  `number` or application id; an `item_id` that does not exist; a lock wait
  that timed out; the reversal trigger) leave that call unwritten and the
  transaction usable. A **deadlock** is different: the server has rolled the
  whole transaction back, earlier rows included. The writer then closes the
  connection, so every later call on it is refused (`BILLING_TX_LOST`) and
  the caller's commit fails. `ledger.transaction(db, fn)` is `withTransaction`
  that runs the whole callback again once after a deadlock — also when the
  callback caught the error and went on, which a bare `retryOnDeadlock` does
  not see. `fn` therefore does nothing outside the database. Known sources:
  `applyHeld` on two funds at once (its group-key check locks a gap), the
  same new id imported by several transactions at once, and a billing write
  on the kept case while another case is merged into it. Nothing is left
  half-written by any of them.
- `reverseEntry` asks whether an entry is already reversed with a plain read
  (a locking read of a reversal that is not there locks the gap, and
  reversals of different entries then deadlocked); the unique key on
  `reverses_entry_id` holds the rule, and the writer answers it as
  `BILLING_ALREADY_REVERSED`.
- The writer holds the case and payer rows `FOR SHARE` until the caller
  commits, and a staff edit of that case waits for it: a caller keeps its
  transaction short — one bill, never one import.
- Not held by the writer: that an application's charge is on the invoice the
  same application names, and the order of an invoice's states.
- An invoice's number and dates are not compared on a repeated import: the
  importer writes what the other system now says with `setInvoiceDetails`.
- Not written yet, and the slice that first needs each adds it here: a refund
  (B3), applying the unapplied rest of a payment (B3), plans (B5).

Readers: `owedOnCase` (receivable only, per currency), `caseHasBilling`.

## The Clio import (`clio_mirror`)

A firm that bills in Clio Manage sees those bills and payments here before it
bills here. The import reads Clio and writes through the writer (the one row
it writes itself is its fund, for which the writer has no function); it
changes nothing in Clio and sends nothing to anyone.

Two scripts, run by hand, both ending on one GO / NO-GO line:

1. `scripts/billingClioFetch.js --app https://<host> --out <dir>` reads three
   Clio lists (bills, line items, allocations) through the running app's Clio
   proxy with a session key (`YC_SESSION_KEY`), every page, and checks Clio's
   record count when Clio sends one. The files hold client records: it refuses
   a folder git does not ignore. `fetched.json`, the counts, is removed first
   and written last, and the import refuses a folder without it or with other
   counts — a fetch that died part-way is not imported.
2. `scripts/billingClioImport.js --from <dir> --matter-field <key>
   --client-field <key> [--apply]` connects with `.env`. Without `--apply` it
   reads only and prints what it would do. It writes `import_report.json`
   beside the files.

`services/billing/clioMirror.js` holds the rules (`plan` is pure; `importBill`
is one bill inside one `ledger.transaction`):

| In Clio | Here |
|---|---|
| A bill `awaiting_payment` or `paid` | An `issued` invoice, `bill:<id>`, with Clio's number and dates |
| A bill `void` or `deleted` | A `void` invoice with no number (Clio's is kept in `attributes`); its lines and allocations are not written |
| A bill in any other state (a draft, awaiting approval) | Left out until Clio issues it |
| A line item of type `ActivityLineItem` | A posted charge on the invoice, `line:<id>`; kind `service`, `expense`, or `fee` for anything else |
| An allocation whose parent is a `Payment` | A `succeeded` payment `payment:<payment id>:<allocation id>`, driver `clio_mirror`, with one application to the invoice, `allocation:<id>`. One row per allocation: a Clio payment split over two bills, or voided and allocated again, is two rows, each naming Clio's payment in `attributes.clio_payment_id` |
| An allocation whose parent is a `CreditMemo` | A credit on the invoice, `allocation:<id>` |
| An allocation with `voided_at` | The reversal of its entry, `allocation_void:<id>`, dated the day it was voided; a payment's status becomes `voided` |

- A matter is a case and a client is a contact only through the ids the
  tenant stored in two custom fields, named on the command line and read from
  the `custom` JSON. A bill whose matter or client is on no row, or on more
  than one, is **listed and left out** — never guessed.
- **It lists, it does not fix.** A stored bill that Clio now tells
  differently (`BILLING_DIFFERS`: an edited line, an allocation moved) is
  listed and left as stored, whole — nothing new on that bill is written
  either. A bill whose derived balance is not Clio's `due` is imported and
  listed with both figures. A stored bill that still stands here and that the
  run does not cover — gone from the export, back to a draft in Clio, its
  matter or client link lost — is listed as stored. Rows of an
  imported bill that are not written (a void bill's lines and money, lines
  that are not activities) are counted, and a void bill that has money
  allocated in Clio is named. None of these makes the run a NO-GO; a bill
  that was refused and is not stored does.
- **A bill voided in Clio after it was imported becomes `void` here and keeps
  its ledger entries**: its charges still count in `ledger.owedOnCase`, so a
  bill voided and issued again counts twice there until a function that voids
  a charge exists (`ref/plans.md`); money applied to it stays applied too. Every
  run lists each void invoice of the import that has ledger entries, with
  what they add up to — whether or not the bill is still in the export. The
  Billing tab leaves those entries out of what it shows as owed (below); any
  other reader of a balance from mirrored rows must do the same until that
  function is built.
- Repeatable: a second run writes only what Clio gained (a payment, a void, a
  number, a due date). For a bill that is imported, the invoice's state,
  number, dates and `attributes` (`clio_state`, `clio_number`) follow Clio on
  every run.
- One import writes at a time (a named lock per database through `lib/dbLock`, held on its own
  connection, so the pool needs two; a second run ends NO-GO at once). A bill
  refused for a number another invoice holds is tried again at the end of the
  run, for as long as a pass frees a number; two bills that swapped numbers
  are both refused.
- One fund, code `clio`, kind `other`, made by the first payment: Clio's API
  does not say which bank account an allocation was paid into (an allocation
  names no bank transaction, and a bank transaction no allocation), so the
  mirror does not claim one.
- Amounts are Clio's decimals as whole cents; a total, a balance or an
  allocation finer than a cent, a missing date, or an allocation of an unknown
  parent type stops the run before anything is written (a line's unit price,
  which is not money owed, is rounded). A blank bill number is no number. Currency is USD: a second currency is a new slice. A
  description is cut at 500 characters. A date is the calendar day Clio
  writes, in the office's own offset.
- Not imported: trust balances, payment plans (Clio's API does not return
  them), interest, and anything on no bill.

Proof: `tests/billingClioImport.mysql.test.js` (invented rows; the real
engine, gated on `YC_BILLING_CLIO_MYSQL_URL`).

## Drivers

A driver takes or records money and declares what it can do (stored methods,
bank debit, a hosted page, separate accounts per fund). The screens offer only
what the driver declares.

- `manual` — cash, check, a transfer app, a payment taken elsewhere. Needs no vendor.
- `clio_mirror` — a read-only import of another system's bills and payments,
  for a firm's transition (above). Removed when the transition ends.
- `test` — moves no money; lets plans and events be built and tested.
- A processor driver per vendor. At least one legal-vertical processor is
  required: a general processor may refuse a practice area outright.

## Planned, not built

- **Plans and installments.** A plan covers a payer's balance on one or more
  cases. Installments are stored rows with a due date, which is what tells a
  *failed* payment (an attempt was refused) from a *missed* one (nothing
  arrived by the due date plus grace) — and makes a client who pays by
  themselves a first-class case. Schedules: every N weeks on a weekday, one or
  more days of the month, the Nth weekday of the month; plus a single dated
  make-up installment on an existing plan.
- **Stored methods and authorizations.** No scheduled charge without the
  client's recorded consent.
- **Collection guard.** Before any charge attempt the tenant's stored rules are
  evaluated; a rule can refuse.
- **Events** through `lib/domainEvents.js`, one prefix per entity:
  `charge.posted`, `charge.voided`, `invoice.issued`, `invoice.overdue`,
  `payment.succeeded`, `payment.failed`, `payment.refunded`, `payment.disputed`,
  `payplan.created`, `payplan.changed`, `payplan.held`, `payplan.resumed`,
  `payplan.completed`, `payplan.defaulted`, `installment.upcoming`,
  `installment.missed`, `paymethod.added`, `paymethod.removed`,
  `paymethod.expiring`, `balance.paid_in_full`, `balance.credit`. An event is
  emitted only by the request that won the status change.
- **A safe default for messages:** no automated message reaches a client unless
  staff put that client on a plan here. Importing old balances sends nothing.
- **Modules:** trust accounting (no client's trust balance below zero, no fee
  or chargeback debited from trust, a transfer to operating only against a
  posted charge, three-way reconciliation); time tracking (timers, rates, an
  approval run that posts draft charges).

Left out until a tenant asks, and why the schema does not block each: sales
tax (one more charge kind), other currencies (the code is on every row), UTBMS
codes and LEDES export (item attributes), one invoice split between payers
(entries already name the payer).

## The Billing tab (read-only)

`GET /api/cases/:id/billing` (`routes/api.billing.js`, any staff sign-in or API
key, as every sibling case read; an unknown case is 404) answers
`services/billing/reader.js` `caseBilling`: totals per currency, invoices with
their own sums, charges, payments, and `imported` (when the case holds rows
copied from another system: the source and when the import last wrote).
`public/js/case-billing.js` draws it in `#tabBilling` of `public/case.html`;
nothing on the tab writes.

- **One read of the entries.** The reader takes every ledger entry of the
  case once and makes each figure from those rows, so the totals, the invoice
  sums and the payment rows cannot disagree.
- **The invoice an entry counts on** is its charge's invoice as it is NOW (a
  charge can be put on an invoice or moved after posting, and an application
  may name a charge alone), else the invoice the entry names. A reversal
  counts where the entry it reverses counts.
- **Owed leaves out void invoices.** `totals[].owed_minor` is the sum of the
  case's `receivable` entries EXCEPT those counting on a void invoice; that
  sum is `not_counted_minor`, and the invoice carries `counted: false`. So the
  tab's figure can be lower than `ledger.owedOnCase`, which counts every
  entry. The reason is the import: a bill voided in Clio after it was imported
  keeps its entries. Money applied to a void invoice is left out with it; a
  payment whose applications on the case are all on void invoices carries
  `counted: false`.
- **Per invoice:** `charged_minor` is what its charges posted less the
  postings taken back, `balance_minor` the sum of its entries, `paid_minor`
  the difference (payments, credits and write-offs, less their reversals).
  An invoice with no case of its own is listed on the case whose entries
  count on it.
- **Charges** carry `posted`, `reversed` (its posting was reversed) and
  `counted`.
- **Payments** are those of the case and those with an entry on the case
  (a payment may hold no case, or another's). `applied_minor` and
  `held_minor` are its part on THIS case. Its day is the earliest effective
  date of its entries here; a payment row holds a moment only when the writer
  was given one (`received_at`), so a payment with nothing on the case has
  no day.
- **Held is the held entries naming the case.** The writer keeps held money
  per payer and fund and treats the case as a note, so money deposited on one
  case and used on another reads as held on the first and negative on the
  second. No import writes held money today.
- **`imported.newest_row_at`** is the newest ledger row copied from Clio in
  the whole tenant, not the time of the last run: a run that finds nothing
  new, or changes only an invoice's state, number or dates, writes no ledger
  row. The tab says so.
- Amounts are drawn with the browser's number of decimals for the currency
  (`Intl`), which is not ISO 4217's for a few currencies (HUF, IQD, LBP).
  Only USD is written today.
- The route is readable through Casey's `api_get` and the MCP `api_get`, as
  the other case reads are.

## The temporary "Who owes" page

TEMPORARY, built 2026-12-31 for the firm's bookkeeper while billing is still
done in Clio; the real billing pages (B3) replace it. Do not grow it.

`GET /api/billing/receivables?case_field=&contact_field=` (`jwtOrApiKey`) →
`reader.receivables`: one row per case, payer and currency with charged, paid
or credited, owed, what is on void invoices, the last payment day, the number
of unpaid invoices and the oldest due date among them; totals per currency
(owed and overpaid are not netted); `imported` as on the tab. It reads the
entries by the same rules as the tab (`reading()` in the reader), so a case's
rows add up to the tab's figure. Held money is not on it. The two parameters
name a custom field of cases and of contacts whose value is shown beside each
row; the reader takes the `custom` object whole and picks the key in JS.

`public/billingTemp.html` + `public/js/billing-temp.js` (panel
`#billingTempDiv`, registry item `moreBillingTemp`, "Who owes (temporary)",
open to all staff, in no default layout) draws it: a filter for rows that owe,
a find box, CSV of the rows shown, a link to each case's Billing tab. It is
the one firm-specific piece: it names the custom fields `cf_clio_matter` and
`cf_clio_id` and links their values to Clio.

## Slices

| Slice | What ships |
|---|---|
| B1a | This schema |
| B1b | The one writer module and the merge refusal for a case with billing; the `clio_mirror` import, which lists any invoice where the derived figure and the source system's disagree (both built) |
| B1c | A Billing tab on the case page: balance, charges, payments, failures (first cut built, read-only; to come: voiding a posted charge, the manual chapter) |
| B2 | Events from mirrored data; reader functions and template placeholders |
| B3 | Catalog and funds pages; add, waive and write off a charge; manual payments; statements and receipts |
| B4 | The first processor driver; hosted method capture; a pay page |
| B5 | Plans, the charge job, retries, holds, the collection guard |
| B6 | Time entries, rates, the approval run, invoice numbering |
| B7 | The trust module |
| B8 | Reports, accounting export, the mirror removed |
