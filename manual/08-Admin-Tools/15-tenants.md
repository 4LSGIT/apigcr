# 15 — Tenants (the platform operator's page)

One installation of YisraCase can serve more than one firm. Each firm — a **tenant** — has its own database, its own addresses and its own staff, and sees nothing of another's. The **Tenants** page is the platform operator's view of all of them: which firms exist, and whether each one is in working order.

The page only shows. It changes nothing: a firm is created, suspended, given an address or migrated from the command line (`ref/TENANCY_RUNBOOK.md`).

---

## Who can open it

A **superuser of the platform's own firm**, after the password step-up — the same step every superuser tool asks for.

The page is listed as **Tenants (SU)** under "More actions" in All and in Ctrl-K ("Tenants"). A superuser can also have it as a tile in Admin (see *The Admin tile* below).

On **any other firm** the page has nothing behind it. The list is not served at that firm's address — not to a visitor, not to staff, not to that firm's superusers — and the page shows one sentence: *This page is for the platform operator.*

---

## The list

At the top, one line about the **registry** — the platform's own list of firms, which the service re-reads about once a minute: when it was last read, and whether recent reads failed. If reads are failing, the service keeps running on the last list it read; a firm added or suspended since then has not taken effect yet.

Then one row per firm:

| Column | What it shows |
|---|---|
| **Tenant** | The firm's short name (its slug). The platform's own firm is marked *(this firm)*. |
| **Status** | `active`, `suspended`, or a status from before it was turned on. |
| **Hosts** | The addresses that lead to this firm. |
| **Schema** | The name of its database. |
| **Document bucket** | Where its documents are kept, if it has a bucket of its own. |
| **Job runner** | How long ago this firm's background jobs last reported in. Over five minutes reads as *stale*. A suspended firm reads *suspended*: its jobs do not run, and its database is not asked. |
| **Migrations** | *N behind* — N database changes are recorded as applied on another firm and not on this one; *up to date* — none are; *not recorded* — nothing is recorded for this firm (or the platform keeps no record yet). |
| **Provisioning** | The last step of its setup, and how it ended. |

**No answer**, with a short code, means the service could not read that firm's database within two seconds. Only that row is affected; the others are read separately.

**Refresh** reads everything again. Nothing on the page updates by itself.

---

## One firm

Press a row to open the firm:

- **About** — its number, the name of its database, its document bucket (if it has one), when it was created, and when its alert sweep last ran.
- **Hosts** — every address with its role, kind and status, and when it was verified.
- **Stored database credentials** — *which* logins are stored for this firm (shown as `app, ro, report`). Never a password, and never an account name: the page is not given either. The platform's own firm stores none; it uses the accounts of the service itself.
- **Provisioning** — every recorded step of its setup, with when it ran and what it left behind (counts and names; anything that looks like a secret is removed before it reaches the page).
- **Migrations** — the scripts it is behind on, and its last twenty recorded runs with their outcome and last line of output. That line is whatever the script printed last, shown as it was printed — which is why a migration script must never print a secret.

**Close** returns to the list.

---

## The Admin tile

The page is always reachable from "More actions" and Ctrl-K. To put a tile in Admin as well, a superuser of the platform's firm pastes `scripts/platformTenantsAdminTile.snippet.js` into the browser console of the main YisraCase window. It checks that this is the platform's firm, adds the tile at the end of Admin, confirms it, and prints one `GO` or `NO-GO` line. Running it twice adds nothing.

---

## What the page cannot do

- Create, suspend or activate a firm; add or remove an address; set a document bucket.
- Run a migration.
- Sign in to another firm.

Each of these is a command in `ref/TENANCY_RUNBOOK.md`.

---

## When something looks wrong

| You see | What it means |
|---|---|
| *This page is for the platform operator.* | You are signed in to a firm that is not the platform's own. |
| *The tenant registry is switched off on this deployment…* | This installation serves one firm; there is no list. |
| *The tenant registry could not be read just now.* | The platform's database did not answer. The firms themselves may be fine — press Refresh. |
| A row says **no answer** | That firm's database could not be read from here. Check the firm itself; the code names the kind of failure. |
| A row is **stale** and the firm is active | Its background jobs have not reported for over five minutes. |
| A firm is **behind** | A database change reached another firm and not this one. Run it through `tenants.js migrate` (runbook, "A migration on every tenant"). |
