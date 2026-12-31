# Bills

> **This section is a placeholder. Billing functionality is planned for a future release.**

---

## Overview

Bills will track what clients owe and what they have paid. Each bill will be linked to a contact and optionally to a case.

---

## Planned Features

- Invoice creation linked to a contact and/or case
- Payment recording (partial and full)
- Outstanding balance tracking
- Payment plan support
- Integration with tasks and the activity log (e.g., automatic task creation when a payment is overdue)
- Bill status tracking (Unpaid, Partial, Paid, Overdue, Waived)

---

## Current State

The `task_link_type` field already supports `'bill'` as a valid link target, and the data model is designed to accommodate billing records. The billing module itself is being built. Its first visible part is the **Billing** tab on a case: a read-only list of the case's invoices, payments and charges with what is owed, copied from Clio by an import that is run by hand. Clio remains the record; anything entered there since the last import is not on the tab, and nothing on the tab can be changed. Amounts on an invoice that was voided are shown but marked "not counted" and are left out of what is owed.

There is also a temporary page, **Who owes (temporary)** (find it under All, or with Ctrl/Cmd+K): every case with a balance, the client billed, the matter's and the client's Clio ids, what was charged, paid and is owed, the last payment and the oldest unpaid due date, with a CSV download. It exists for the bookkeeper while billing is still done in Clio and will be replaced by the real billing pages.

When billing is implemented, this section will be updated with full documentation covering how to create invoices, record payments, run reports, and configure automated payment reminders.

---

*Last updated: initial stub — no billing features are live.*
