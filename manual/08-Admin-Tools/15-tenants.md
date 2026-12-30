# 15 — Tenants (the platform operator's page)

One installation of YisraCase can serve more than one firm. Each firm — a **tenant** — has its own database, its own addresses and its own staff, and sees nothing of another's. The **Tenants** page is the platform operator's view of all of them: which firms exist, and whether each one is in working order.

The page only shows. It changes nothing: a firm is created, suspended, given an address or migrated from the command line (`ref/TENANCY_RUNBOOK.md`).

---

## Who can open it

A **superuser of the platform tenant**, signed in at the platform tenant's own address, after the password step-up — the same step every superuser tool asks for. The platform tenant is the operator's own tenant on the list (its short name is `platform`); it is not a law firm, and its superusers are the people who run the installation.

There, the page is listed as **Tenants (SU)** under "More actions" in All and in Ctrl-K ("Tenants"). A superuser can also have it as a tile in Admin (see *The Admin tile* below).

On **every other firm** the page does not exist. It is not in All, not in Ctrl-K, not among the shortcuts, not in the lists of YisraCase Config → Firm, and a link to it opens nothing — for that firm's superusers as for everyone else. The list is not served at that firm's address either, to anyone. Should the page be reached all the same, it shows one sentence: *This page is for the platform operator.*

**Two firms have a special place on the list, and they are not the same one.** The *platform tenant* is where this page lives. The *wired* tenant is the firm the service itself was set up for: it uses the service's own database logins, every change to the database's structure is made there first, and so it is what every other firm is compared with. On an installation with a single firm the two are one and the same.

---

## The list

At the top, one line about the **registry** — the platform's own list of firms, which the service re-reads about once a minute: when it was last read, and whether recent reads failed. If reads are failing, the service keeps running on the last list it read; a firm added or suspended since then has not taken effect yet.

Then one row per firm:

| Column | What it shows |
|---|---|
| **Tenant** | The firm's short name (its slug). The wired tenant is marked *(wired)*. |
| **Status** | `active`, `suspended`, or a status from before it was turned on. |
| **Hosts** | The addresses that lead to this firm. |
| **Schema** | The name of its database. |
| **Document bucket** | Where its documents are kept, if it has a bucket of its own. |
| **Job runner** | How long ago this firm's background jobs last reported in. Over five minutes reads as *stale*. A suspended firm reads *suspended*: its jobs do not run, and its database is not asked. |
| **Migrations** | What the platform's record of migration runs says — not what the database holds. *N not recorded here* — N database changes are recorded as applied on another firm and have no recorded run on this one (a change applied before the record existed, or outside it, reads this way although it is there); *all recorded* — none are; *not recorded* — nothing is recorded for this firm (or the platform keeps no record yet). |
| **Schema check** | Whether the firm's database has the same structure as the wired tenant's: *N behind, N ahead* — see *The schema check* below; *in step*; *not checked* — nobody has opened this firm in the last ten minutes; *could not check* with a short code. The wired tenant reads *the reference*. A firm that is not active shows a dash. |
| **Provisioning** | The last step of its setup, and how it ended. |

**No answer**, with a short code, means the service could not read that firm's database within two seconds. Only that row is affected; the others are read separately.

**Refresh** reads everything again. Nothing on the page updates by itself.

---

## One firm

Press a row to open the firm:

- **About** — its number, the name of its database, its document bucket (if it has one), when it was created, and when its alert sweep last ran.
- **Hosts** — every address with its role, kind and status, and when it was verified.
- **Stored database credentials** — *which* logins are stored for this firm (shown as `app, ro, report`). Never a password, and never an account name: the page is not given either. The wired tenant stores none; it uses the accounts of the service itself.
- **Provisioning** — every recorded step of its setup, with when it ran and what it left behind (counts and names; anything that looks like a secret is removed before it reaches the page).
- **Migrations** — the scripts recorded as applied on another firm and not on this one, and its last twenty recorded runs with their outcome and last line of output. That line is whatever the script printed last, shown as it was printed — which is why a migration script must never print a secret.
- **Schema check** — for an active firm, how its database compares with the wired tenant's, and the differences one by one (see below). The platform tenant is checked like any other firm.

**Close** returns to the list.

---

## The schema check

Every change to the database's structure is made on the wired tenant first, then on every other firm. The schema check compares a firm's database with the wired tenant's — tables, columns, indexes, foreign keys, CHECK rules, triggers and views — and says where they differ. It reads the two databases as they are now; it does not rely on what was recorded.

- **Behind** — the wired tenant has something this firm lacks, or the two have it in different forms. Usually a migration that did not reach this firm. A foreign key, a CHECK rule, a trigger or a view that exists only on this firm is counted here too (its line says *only on this tenant*), and like anything behind it raises the daily alert.
- **Ahead** — this firm has a table, a column or an index the wired tenant does not.
- **Unaccounted** — a custom-field column, or an index on one, that no custom field of that firm explains. A firm's own custom fields are never a difference: each firm has its own.
- **Comments differ** — only the descriptive text on a table or column differs. The firm still counts as *in step*.

Opening a firm compares it, which takes a moment; the list does not compare anything, it shows the result of the last comparison made in the past ten minutes. **Check now** compares again at once. When there are more than 200 differences the page shows the first 200 and says how many there are; the command line prints all of them (`node scripts/tenants.js drift`, runbook, "Is a tenant behind?").

A view or a trigger that differs is shown as two short codes, one per side, not as its text.

Once a day the service makes the same comparison for every active firm by itself. A firm that is behind raises an alert on the wired tenant, where the operator's alerts are kept: a warning the first day, an error — which is emailed — from the second day on. A firm that is only ahead raises none; the page shows it. If a firm's database — or the wired tenant's — cannot be read for the comparison, that is an alert as well: an error at once when the cause will not pass by itself (a login that cannot see the triggers and views, a database that is not there), otherwise a warning the first day and an error from the second.

The check does not see everything: not the storage options of a table, not the order of two triggers on one event, not whether a custom-field column has the type its field asks for. The full list is in the runbook.

---

## The Admin tile

On the platform tenant the page is always reachable from "More actions" and Ctrl-K. To put a tile in Admin as well, a superuser of the platform tenant pastes `scripts/platformTenantsAdminTile.snippet.js` into the browser console of the main YisraCase window. It checks that this is the platform tenant, adds the tile at the end of Admin, confirms it, and prints one `GO` or `NO-GO` line. Running it twice adds nothing.

---

## What the page cannot do

- Create, suspend or activate a firm; add or remove an address; set a document bucket.
- Run a migration, or repair a difference the schema check found.
- Sign in to another firm.

Each of these is a command in `ref/TENANCY_RUNBOOK.md`.

---

## When something looks wrong

| You see | What it means |
|---|---|
| *This page is for the platform operator.* | You are signed in to a firm that is not the platform tenant. Sign in at the platform tenant's address. |
| *The tenant registry is switched off on this deployment…* | This installation serves one firm; there is no list. |
| *The tenant registry could not be read just now.* | The platform's database did not answer. The firms themselves may be fine — press Refresh. |
| A row says **no answer** | That firm's database could not be read from here. Check the firm itself; the code names the kind of failure. |
| A row is **stale** and the firm is active | Its background jobs have not reported for over five minutes. |
| Migrations says **N not recorded here** | N changes have a recorded run on another firm and none on this one. That is about the record: look at **Schema check** to see whether the database really lacks anything. If it does, run the script through `tenants.js migrate` (runbook, "A migration on every tenant"). |
| Schema check says **N behind** | This firm's database lacks something the wired tenant's has. Open the firm for the list; runbook, "Is a tenant behind?". |
| Schema check says **could not check** | One of the two databases did not answer in time, or the firm's login cannot be shown to see its own triggers and views (`DRIFT_BLIND`). Press Check now; if it stays, use the command line. |
| Schema check says **N unaccounted** | Custom-field columns no custom field of that firm explains. On a firm set up before 2026-12-29 they were copied from the wired tenant at setup; they are removed the first time the firm's custom fields are reconciled (at the next start of the service). |
