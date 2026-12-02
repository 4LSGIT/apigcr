# Part 13 — The Template System (YisraForm Templates)

Parts 1–12 describe hand-built forms: a standalone HTML file per form with a `YCForm` config block. The template system sits **on top of** that runtime — a form is a JSON `definition` stored in the database, and one generic renderer (`public/forms/render.html`) turns it into a working `YCForm` at load time. No per-form code, no deploy to change a form.

The four hand-built forms (`contact-form`, `issn`, `casedetails`, `casedetails-bk`) keep working exactly as documented in the earlier parts, and hear the sync bus like a template form ([Part 7](07-autosave-and-drafts.md)). The 341 notes form was ported to the `341_notes` template and its hand-built page retired. The ISS form followed on 2026-12-01: `case.html` renders the `issn` template (definition record `ref/migrations/2026-12-02_issn_template_v4.json`, pinned by `tests/issnTemplate.cutover.test.js`); `forms/issn.html` still works and writes the same `form_key`, but nothing links to it — it is kept one release as a fallback. The template system is for **new** forms.

**Governing contract:** `ref/FORM_TEMPLATE_SCHEMA_V1.md` — the authoritative spec for the definition JSON, validation rules, and publish semantics. This chapter is the working-knowledge version.

---

## The Pieces

| Piece | File / table | Purpose |
|-------|--------------|---------|
| Templates table | `form_templates` | One row per `form_key`; holds the published definition AND the working draft |
| Version history | `form_template_versions` | Append-only — one row per publish |
| API | `routes/api.formTemplates.js` + `services/formTemplateService.js` | CRUD, publish, version history, restore |
| Renderer | `public/forms/render.html` | Turns a definition into a live YCForm |
| Builder | `public/formBuilder.html` | Visual editor for definitions — see [14-form-builder.md](14-form-builder.md) |
| Submissions | `form_submissions` (unchanged) | Templated forms save drafts/submissions exactly like hand-built ones |

---

## Template vs Draft vs Published

Each template row carries **two** definition columns:

- **`definition`** — the **published** definition. This is what `render.html` serves to real forms. `NULL` means the template has never been published and no live form exists for it yet.
- **`draft_definition`** — the **working copy** the builder edits. Saving in the builder writes here; nothing users see changes.

Editing is therefore always safe: the live form keeps rendering the published definition until you explicitly **Publish**, which copies draft → published in one step. There is no "half-saved" state visible to users.

`form_key`, `title`, and `link_type` live on the row, not inside the JSON — the row is the single source of truth for identity. `form_key` is renameable only while the template has **never been published and has no submissions**; after that it is permanent (render URLs and submission rows reference it).

---

## Schema Versions

`schema_version` tracks the published definition and exists for one reason: **draft recovery warnings** (Part 7). Every draft and submission records the schema version it was written against; when a recovered draft predates the current schema, the user sees a version warning.

On publish, the server compares the **field set** — the sorted list of `(name, type)` pairs across all fields, including repeater fields — between the draft and the currently published definition:

- Field set changed (field added, removed, renamed, or retyped) → `schema_version` bumps.
- Only labels, layout, options, validation, or behavior changed → version stays.

A rename counts as remove + add, so it correctly bumps. You never set the version by hand; the publish flow decides.

Every publish — bumped or not — appends a row to `form_template_versions`. The builder's History tab labels same-field-set republishes "no schema change" so the list stays honest about which publishes actually moved the schema.

---

## The Definition JSON (working level)

The full grammar is contract §3–§4. The shape:

```json
{
  "dataMode": "live",
  "toggle": true,
  "endpoints": { "load": { "method": "GET", "url": "/api/cases/{linkId}", "path": "case" } },
  "onSubmit": {
    "patch":    { "method": "PATCH", "url": "/api/cases/{linkId}" },
    "workflow": { "id": 7, "initData": { "source": "templated_form" } }
  },
  "hooks": null,
  "sections": [
    { "title": "Details", "rows": [ { "fields": [ { "name": "trustee", "type": "text", "label": "Trustee", "apiColumn": "case_trustee" } ] } ] },
    { "repeater": "vehicles", "title": "Vehicles", "addLabel": "+ Add Vehicle",
      "fields": [ { "name": "veh_desc", "type": "text", "label": "Description" } ] }
  ]
}
```

Top-level keys mirror the YCForm config options from Part 3 (`dataMode`, `autosave`, `toggle`, `warningText`, `saveLabel`). Sections contain rows of fields, or are repeaters (contract §4.2 — repeater fields are limited to `text`, `number`, `date`, `select`, `checkbox`, with no masks/validation/conditions inside). `showWhen` conditions on sections, rows, and fields compile to the same `data-yc-show-*` attributes Part 9 documents.

Everything is validated server-side on save and publish (contract §7) — a structurally broken definition never reaches the renderer.

### Tabs and sticky regions (Slice 2.6)

Instead of top-level `sections`, a definition may carry `tabs` — **exactly one of the two, never both** (contract §4.5):

```json
{
  "stickyTop":    [ { "rows": [ ... ] } ],
  "tabs": [
    { "label": "Client Info", "sections": [ ... ] },
    { "label": "Taxes",       "sections": [ ... ] }
  ],
  "stickyBottom": [ { "rows": [ ... ] } ]
}
```

- Each tab is exactly `{ label, sections }` — label ≤ 60 chars, sections non-empty. No tab-level `showWhen`, no nesting.
- `stickyTop` / `stickyBottom` are optional section arrays rendered above/below **every** tab (case header, running notes) — only legal alongside `tabs`.
- Field names are scoped **form-wide** across every container; `showWhen` conditions reach across tabs freely.
- The renderer emits the same `.yc-tab-bar` / `.yc-tab-panel` / `.yc-tab-sticky` markup hand-built tabbed forms use and wires `setupTabs` after init — zero yc-forms.js changes. On a failed save with the first error on an inactive tab, that tab is activated and the field scrolled into view (sticky errors are always visible, so no switch).
- Versioning ignores layout: the field signature is order-independent across containers, so moving sections between tabs never bumps the schema version.

### Card layout (X6, §R)

A **root-level** `"layout": "card"` renders each top-level section as a card shown one at a time — Back/Next buttons, a dot progress bar with an "N of M" counter, per-card validation, and a generated **Review and Submit** page before the real submit. It is built for external/public phone intake: a submitter sees a short form N times instead of a wall once.

```json
{ "layout": "card", "sections": [ ... ] }
```

- `card` is the **only** legal value — anything else is rejected at save, not ignored (a typo'd layout must fail loudly, the tabs unknown-key rule). **Mutually exclusive with `tabs`.** Card therefore implies sections mode, so sticky regions are unrepresentable with it.
- **Presentation only.** The registered fields, validation map, `collect()` shapes, submit body, workflow dispatch, storage and PDF are byte-identical to the flat form. `layout` never enters the field signature, so toggling it never bumps `schema_version`. Absent the key, the renderer emits zero card artifacts.
- **Granularity is authoring.** One card = one section. For the one-question-per-card feel, make one section per question (the field's label styles as the card heading when the section has no title and exactly one *base* question). A question carrying `showWhen` counts as a **follow-up**, not a second question — so a list plus its own conditional "please specify" box keeps the single-question heading. Multi-field sections give grouped cards.
- **Navigation.** Next validates the current card only (the real `validate()` run under a narrowed rule set — same messages, same masks, same `requiredWhen` semantics, and conditions may reference fields on other cards). Back never validates. Dots: current = ring, visited-valid = green, visited-with-errors = red (hover shows the card title, or the question's label on an untitled card); visited dots are clickable, unvisited are not. Leaving a card by any route silently records its state for the dot color.
- **Auto-advance.** A card with exactly one *visible* question advances ~300 ms after a **terminal gesture** on it — one interaction that completes the answer — provided the card's validation passes. That means `radio`, `select`, and `checkbox` (on the transition to checked only; clearing a select or unchecking is un-answering and never advances). Deliberately excluded: `text`/`textarea`/`number`/`tags`, whose `change` fires on **blur** — including the blur caused by clicking Next; `date`/`datetime`, where a mistyped year commits a perfectly valid `change` and the submitter is a card away before noticing; and `checkgroup`, which is multi-select by definition. If the selection reveals a follow-up field on the *same* card, the advance is cancelled rather than skipping past it. On the last card an auto-advance enters the review page.
- **Conditional cards.** A section-level `showWhen` collapses the whole card out of the sequence — the dot disappears and Next skips it. A card whose questions are *all* condition-hidden is skipped the same way, so promoting a field-level `showWhen` onto its own card behaves correctly either way (a `content`-only card, having no questions, is never swept up by this). Row/field `showWhen` works inside a card as everywhere.
- **Review page.** The last card's Next reads "Review and Submit" and runs the **full, unscoped** validation — a required field on any card (visited or not) blocks entry with that card revealed and scrolled, mirroring tab-reveal. The review lists every visible answer, numbered 1..N across the whole form (option **labels**, checkbox Yes/No, blank = —, `hidden` and display-only fields skipped, repeater items enumerated), each row carrying its own Edit link back to its card, and titled cards keeping their heading; Submit is the standard `#saveBtn`, revealed only here, and a failed Submit likewise reveals the offending card.
- **Modes.** Preview shows the cards with **free navigation** (Next never blocks, dots all clickable, no errors painted) so an author can page through layout; the submission **view** (`?view_submission`) ignores `layout` and renders flat — a stepper on a read-only submission is N clicks to read answers, the same reasoning that flattens the PDF.

### Star ratings — radio `display: "stars"` (2026-12-02)

```json
{ "name": "rating", "type": "radio", "display": "stars", "required": true,
  "options": [{ "value": "1", "label": "1 — Terrible" }, "2", "3", "4", { "value": "5", "label": "5 — Outstanding" }] }
```

Draws a radio as one row of stars, one per option (lowest first), filled up to
the choice; a mouse previews on hover. In the builder: select the radio field →
**Display → Stars**. It is presentation only — the inputs underneath are the
same radios, so validation, conditions, card auto-advance, the review page and
the PDF behave exactly as for a plain radio and show the option's **label**
("5 — Outstanding"), which is also what screen readers read. One row, so
`columns` is refused beside it, and at most 10 options. Works on external forms.
The Client Feedback Survey's rating uses it.

### `embed` fields

`{ "name": "ash_auto", "type": "embed", "src": "https://calendly.com/…", "height": 600 }` renders an `<iframe>` (https-only, ≤ 2000 chars, positive-int height, default 600). Display-only: never collected, validated, or saved; excluded from the schema signature; not allowed inside repeaters; can't be a condition or derive target; `showWhen` works. The iframe carries `data-yc-embed="{name}"` for code to target. Embeds also serve on external forms (since 2026-08-16 — see [External forms](15-external-forms.md#code-css-hooks-and-embeds-on-external-forms)): a third-party iframe on a public form tells its host the visitor is on a bankruptcy firm's form, so frame only what the form needs.

### `content` fields (external-safe, §Q)

`{ "name": "firm_logo", "type": "content", "src": "https://…/logo.png", "alt": "…", "maxWidth": 400, "align": "center", "href": "https://…", "text": "Optional caption" }` renders an image and/or a text block inside a row — a logo, an illustration, or standalone display copy. At least one of `src` / `text` is required; `src` and `href` must be https (≤ 2000 chars each); `maxWidth` is a positive-int pixel cap (the image is always additionally capped at 100% of its column); `align` is `left` (default) / `center` / `right`; `text` (≤ 2000 chars) prints as a caption under the image, or as the block's only content when there is no image. Real newlines in `text` render as line and paragraph breaks (the caption is styled `white-space: pre-wrap`) — that is the *only* formatting available and deliberately so: display copy reaches the DOM through `textContent` with no markup path, which is the entire reason `content` is safe on public forms. There is no bold, no links inside the text, and no HTML or markdown; a rich-text type would have to either be refused externally — useless for the public intake that motivates it — or ship a sanitizer on an unauthenticated endpoint, which is its own security review, not an addition to this field.

Same display-only class as `embed`: never collected, validated, or saved; excluded from the schema signature; not allowed inside repeaters; can't be a condition or derive target; `showWhen` works; no `.yc-error` element. The wrapper carries `data-yc-content="{name}"`. The image renders with `loading="lazy"` and `referrerpolicy="no-referrer"`, and an `href` wraps it in a new-tab link with `rel="noopener noreferrer"` — the external form URL carries the case credential in its query string, and none of it may ride a referrer.

**Unlike embed, `content` is allowed on external/public forms.** Every value reaches the DOM via `textContent`/`setAttribute` — there is no markup path — so it is external-safe by construction and is deliberately *not* in the external refusal scan. The submission PDF **omits** content fields entirely (image *and* caption): chromium renders with the network blocked, so an external image URL in the print HTML would fail the whole render.

---

## apiColumn — the dual role

`apiColumn` on a field names a database column on the linked entity (`cases`, `contacts`, `appts`) and does two jobs at once:

1. **Load** (live mode): the field populates from that column of the loaded entity (`apiMap`).
2. **Save**: the entity PATCH payload is an explicit whitelist — **changed fields that declare `apiColumn`**, excluding `readonly` fields. A field without `apiColumn` never touches the entity; its value lives only in the submission JSON.

In snapshot mode the load half doesn't apply (values load from the latest submission), but the save half still does. This whitelist is deliberately narrower than the default `_buildPatchPayload` — the renderer overrides it.

---

## Prefill

For data **outside** the loaded entity (joins, lookups), a field can carry a `prefill` resolver expression, e.g. `{{cases.case_trustee}}` or `{{cases.case_number_full|default:no docket on file}}`. The renderer batches every prefill expression into one `POST /resolve` call on load and writes the results honoring `prefillMode`:

- `ifEmpty` (default) — fill only when the field is empty.
- `always` — overwrite on every load.

Data that lives on the entity itself should use `apiColumn`, not prefill. Prefill (and hooks) never run in the builder's Preview.

---

## Custom Logic — where it goes

The routing rule (Slice 2.6 reformulation — the old "executable code never in the DB" rule is superseded; since 2026-08-16 who may *author* it is gated instead — see below):

| Need | Mechanism |
|------|-----------|
| Do something server-side after save | `onSubmit.workflow(s)` → YisraFlow workflow (custom_code steps run server-side, in a sandboxed child process) |
| Compute/fetch values on load | `apiColumn` / `$load` / `prefill` resolver expressions |
| **Per-form** client-side behavior | Definition `code` key — JavaScript stored in the definition, edited in the builder's Form settings, versioned with the form |
| **Shared** client-side behavior (several forms) | Repo hook file — `hooks: "myform"` names `/forms/hooks/myform.js` |

`code` and `hooks` are **mutually exclusive** on one template (server-enforced). Both may define `window.ycHooks = { onLoad(form, data), onSave(form, result, ctx) }` — `ctx.diff` is `{ field: [before, after] }` for exactly the fields that save changed, so a hook that writes to another record can send only those — both run before `init()` with try/catch isolation, and **neither runs in preview**. `code` is ≤ 32 KB and syntax-checked at save (`new Function` parse); hooks names are validated against `^[a-zA-Z0-9_-]{1,50}$` (no paths). Introducing, changing or removing `code`, `css` or `hooks` takes a form developer (the `form_dev` role, `it`, or a superuser); other staff can still edit the fields of a template that carries them. They run on external forms too — [External forms](15-external-forms.md#code-css-hooks-and-embeds-on-external-forms) has the rules and the warnings. See `public/forms/hooks/readme.md`.

---

## Template API

All `jwtOrApiKey`, envelope `{ status: 'success', ... }`. Service errors carry `.status` and map to real 400/404 responses.

```
GET    /api/form-templates                    — list (summary columns)
GET    /api/form-templates/:id                — full row (draft + published definitions)
POST   /api/form-templates                    — create { form_key, title, link_type, draft_definition }
PUT    /api/form-templates/:id                — update { title?, draft_definition?, form_key? }
POST   /api/form-templates/:id/publish        — publish; returns { schema_version, bumped }
DELETE /api/form-templates/:id                — never-published AND no-submissions only
GET    /api/form-templates/render/:form_key   — published projection render.html consumes (404 if unpublished)

GET    /api/form-templates/:id/versions             — publish history; each row carries a computed
                                                      schema_changed flag (vs the previous publish).
                                                      No definition bodies in the list.
GET    /api/form-templates/:id/versions/:versionId  — one version row incl. definition
POST   /api/form-templates/:id/versions/:versionId/restore
                                                    — copy that version's definition into
                                                      draft_definition (published untouched)
```

**Restore** is draft-only: the published form keeps serving whatever is published until you re-publish the restored draft. The restored definition is not re-validated on restore — it passed validation when originally published, and save/publish re-validate anyway.

Submissions browsing (`GET /api/forms/submissions[...]`) is in [11-api-reference.md](11-api-reference.md).

---

## Rendering a Templated Form

A published template renders at:

```
/forms/render.html?form_key=my_form&case_id=rIxpyvYG
```

The id param name follows the template's `link_type` (`case_id` / `contact_id` / `appt_id`). Host it in an iframe exactly like a hand-built form (Part 10) — the renderer uses the same `waitForParent`/`P.apiSend` boot pattern and the same parent-as-data-source flow. For a standalone browser tab, `/forms/liveHost.html?form_key=...&case_id=...` supplies the parent frame the renderer needs.

External/portal (unauthenticated) rendering is **deferred to the client-portal build** — every template route requires auth today.