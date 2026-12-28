# YisraCase north star

This file states the destination. `ref/plans.md` holds the principles and the
mechanics ("YC 3.0 direction", "YC 3.0 — Tenancy plan"); where a decision is
about *what YisraCase is for*, this file governs. Fred's words, 2026-12-28.

## The idea

YisraCase is a general CRM: it should run an accounting practice or a
contractor as easily as it runs a law firm. It is legal first because 4LSG is
tenant zero, not because the product is legal.

> Your data meets our structure; your agents control the flow.

It is template driven, built on the engines and drivers that already exist. A
new kind of business is a new set of templates, not new code.

## The core every business shares

- **People and businesses** — `contacts`.
- **What you do for them** — `cases`: a matter, an order, a sale, an
  engagement. The table keeps its name; the word a firm sees is a label.
- **When** — appointments, events, deadlines.
- **The work around it** — tasks, phone / text / email, documents.
- **Seeing it** — reports and charts.
- **Getting paid** — billing for items and for time. Not built.

## Engine, template, module

Every piece of YisraCase is one of three things. A slice says which one it is
building.

- **Engine** — generic code every tenant runs: workflows, sequences, trigger
  rules, hooks, forms, reports, booking, mail, and the drivers (phone, email,
  storage, e-sign, calendar). No firm's names, ids or vocabulary in it.
- **Template** — a firm's own configuration, stored as data: its fields,
  pipelines, workflows, forms, email designs, labels. A vertical is a pack of
  templates.
- **Module** — real code that only one kind of business needs. The court and
  trustee code is the legal module. A module is switched on per tenant and is
  absent everywhere else.

Firm-specific behaviour inside engine code fails the test. The fix is to move
it to a template or a module, never to add a second special case.

## The tenant-two milestone

After the tenancy arc's isolation proof (S6), a demo tenant that is **not a law
firm** — an accounting or consulting practice — with its own labels, one
pipeline, a few custom fields, one intake form, one booking page and one
workflow. Hand-seeded is fine.

It is done when a person can log in and nothing on screen says law firm. What
does leak is the work list.

## What still says law firm

Known when this was written; the demo tenant will find the rest.

- Most columns of `cases` are bankruptcy fields. They belong in custom fields
  (`field_defs`).
- The court and trustee code runs for every tenant; nothing switches it off.
- "Case" is the only word. There is no per-tenant label map.
- Templates cannot be exported from one tenant and imported into another, so
  there are no packs.
- Billing does not exist.

## What this is not

- **Not a point-of-sale or inventory system.** The fit is a business built on
  clients and matters; a restaurant's tables and stock are a different product.
- **Not a rewrite.** v2 becomes v3 one subsystem at a time, with 4LSG working
  throughout.
- **Not configurable for its own sake.** Make configurable only what a real
  second tenant needs (`ref/plans.md`, the inner-platform guard).
