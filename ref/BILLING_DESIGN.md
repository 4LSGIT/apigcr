# Billing — design

Living document. It describes what is built and what is decided; figures about
any firm's money do not belong here (the repository is public).

**Built so far:** B1a, the schema below, applied on every tenant. Nothing reads
or writes it yet.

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
  That a payment with no ledger entry is voided, not deleted. The one writer
  module (B1b onward) is where these hold; nothing else writes these tables.
- `cases` and `contacts` are referenced by convention, without a foreign key,
  as elsewhere in the schema. So **a case or contact that has ledger entries
  is not merged into another, and not deleted**: the ledger cannot be
  re-pointed (it is append-only), and a merge that left it behind would strand
  the balance. The merge and delete paths refuse such a record from B1b, the
  first slice that writes entries.

The triggers are created by the account that runs the migration (root, through
the tenant runner), which is their definer. The app account needs no extra
privilege for them to fire.

## Drivers

A driver takes or records money and declares what it can do (stored methods,
bank debit, a hosted page, separate accounts per fund). The screens offer only
what the driver declares.

- `manual` — cash, check, a transfer app, a payment taken elsewhere. Needs no vendor.
- `clio_mirror` — a read-only import of another system's bills and payments,
  for a firm's transition. Removed when the transition ends.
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

## Slices

| Slice | What ships |
|---|---|
| B1a | This schema |
| B1b | The one writer module; the `clio_mirror` import, which flags any invoice where the derived figure and the source system's disagree; the merge and delete refusal for a case or contact with ledger entries |
| B1c | A Billing tab on the case page: balance, charges, payments, failures |
| B2 | Events from mirrored data; reader functions and template placeholders |
| B3 | Catalog and funds pages; add, waive and write off a charge; manual payments; statements and receipts |
| B4 | The first processor driver; hosted method capture; a pay page |
| B5 | Plans, the charge job, retries, holds, the collection guard |
| B6 | Time entries, rates, the approval run, invoice numbering |
| B7 | The trust module |
| B8 | Reports, accounting export, the mirror removed |
