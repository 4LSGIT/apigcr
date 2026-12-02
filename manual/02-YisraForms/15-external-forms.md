# Part 15 — External Forms

Everything in Parts 1–14 assumes a form runs *inside* the app: an iframe in
`case.html`, a parent relaying `apiSend`, a logged-in staff member. External
forms are the other half — the same template, the same renderer, served to a
member of the public over an unauthenticated link.

Design contract: `ref/EXTERNAL_FORMS_DESIGN.md`. This chapter is the operational
version of it.

---

## Visibility — the three tiers

Whether a template may be served externally lives in a **column**
(`form_templates.visibility`), not in the definition. Policy is policy;
the definition is content.

| Value | External routes serve it? | Use |
|-------|---------------------------|-----|
| `internal` *(default)* | No — nothing at all | Staff forms |
| `portal` | Portal credential only | Client portal (see [Client Portal](../06-Client-Facing/)) |
| `public` | Anyone with the link | Intake, lead capture |

Set it in the **Form Builder** — the small select beside the version badge in
the editor header (the list view shows a coloured badge on any template that
isn't `internal`). It calls `POST /api/form-templates/:id/visibility`.

Two rules worth internalising:

- **Visibility is a separate act from publishing.** Flipping a template to
  `public` does not publish it, and publishing does not change visibility. The
  external routes serve the **published** definition only — so a template can
  sit at `public` with `definition IS NULL` and serve nothing until you publish.
- **Flipping *off* `internal` takes a form developer** — the `form_dev` role,
  `it`, or a superuser (`lib/auth.formDev.js`); anyone else gets a 403 naming
  the role. Flipping *back* to `internal` is always allowed, by anyone.

## Code, CSS, hooks and embeds on external forms

**They serve, and they run in the client's browser.** Until 2026-08-16 a
published definition carrying `code`, `css`, `hooks` or an `embed` field was
refused externally (the old "refusal invariant"). That was reversed — the
decision and its reasoning are in `ref/EXTERNAL_CODE_CSS_DECISION.md` — and the
controls are now **who may author** and **warnings at the moment of exposure**:

| Control | What it does |
|---------|--------------|
| Authoring gate | Introducing, changing or removing top-level `code`, `css` or `hooks` (create, update, version restore) takes a form developer. The check compares against what is stored, so other staff can still edit the fields of a form that carries code |
| Exposure gate | Setting visibility to `portal` or `public` takes a form developer |
| Warnings | The visibility select and the publish confirm restate the rule, and the builder shows a standing "⚠ runs in clients' browsers" badge on an exposed template that carries any of them: **no third-party scripts, fonts, pixels or tracker iframes** — any outside resource tells its host that the visitor is on a bankruptcy firm's form |
| Publish notice | Publishing such a definition onto a non-internal template returns `external_executes` (the keys that will run), shown in the builder's error bar. Informational — nothing is blocked |
| Separate origin | `/p`, `/f`, the external renderer and `/api/ext` serve from the landing host (`4lsg.com`); `app.4lsg.com` 302s the page paths there. Form code therefore runs where no staff login lives — it cannot read the staff JWT |

`scanExternalRefusals` (`services/formTemplateService.js`) keeps its old name
but refuses nothing: it lists the executing keys for the notice and the badge.
An embed's `src` is still re-checked as https-only before it renders.

`type: "content"` fields (§Q — display-only image/text) were never part of
this: every value reaches the DOM via `textContent`/`setAttribute` with no
markup path. The image carries `referrerpolicy="no-referrer"` and any link
`rel="noopener noreferrer"`, so the case credential in the form URL never
rides a referrer. Presentation keys — `layout: "card"` (X6, §R), a radio's
`display: "stars"`, `prefix`/`suffix`, `columns` — are plain content too and
ride the projection like any display key.

**For styling, prefer `external.appearance`** (backdrop gradient, strict hex
colours): no form developer needed, nothing can execute. Reach for `css` only
when appearance and the built-in field options cannot do it.

**A template the routes will not serve is indistinguishable from one that
does not exist.** Missing, unpublished and wrong visibility all return the same
generic 404 with the same body — the external surface is not an oracle for
which form keys exist.

---

## The public link — `GET /f/:form_key`

The SMS-friendly entry point. It redirects to the renderer and nothing else:

```
GET /f/intake?case_id=ABC12345&src=facebook
  → 302 /forms/render.html?form_key=intake&ext=1&case_id=ABC12345&src=facebook
```

- **form_key is shape-gated** against `^[a-z0-9_]{1,50}$` before it is embedded
  anywhere. A bad shape gets the generic 404 **without touching the database** —
  the route stays oracle-free by never querying at all. Existence and
  visibility are the API's call one hop later.
- **Every query param is forwarded** except the four the route and renderer own:
  `form_key`, `ext`, `preview`, `template_id`. `case_id` rides through, and so
  does any staff-declared `urlParam`.
- **Repeated params are forwarded in order.** The renderer's rule is last-wins.
- **Nested query shapes (`a[b]=c`) are dropped** — nothing consumes them.

`preview` and `template_id` are stripped because forwarding them let a public
URL flip the renderer into the authed preview boot, which then died on "must run
inside the app". No data leak, but a confusing dead end reachable from outside.

---

## `case_id` — the credential

External forms are unauthenticated by design. The credential is the `case_id`
bearer param in the URL — the same pattern document requests and intake links
have always used.

**What happens when it's absent, malformed, or unknown** depends on
`external.badLink` in the definition:

| `badLink` | Behaviour |
|-----------|-----------|
| `"reject"` *(default)* | 404 with `badLink: true`; renderer shows the standing Unauthorized-Link copy |
| `"degrade"` | Form renders anonymously; prefill is `null`, submission is unlinked |

Absent and malformed land identically — the response never confirms which.

**When it resolves**, the payload carries a hard three-field projection of the
case's Primary contact:

```
contact_name · contact_phone · contact_email
```

That is the whole read. Not a subset of a wider query — a deliberate ceiling.
If the case has no Primary, prefill is `null` and the form still renders. Any
broader `contacts.*` read reaching this path is a defect: `contact_ssn` is on
that table.

> **Pick `degrade` deliberately.** It is right for an ad landing page where
> most visitors have no case yet. It also means a *mistyped* `case_id` produces
> a silently unlinked submission rather than an error — the client fills in the
> whole form and it lands unattached.

---

## Prefilling from the URL — `urlParam`

Any top-level field can declare a URL parameter that prefills it:

```json
{ "name": "src", "type": "hidden", "urlParam": "src" }
```

Then `?src=facebook` fills it. Rules, all enforced at publish:

| Rule | Detail |
|------|--------|
| Shape | `^[a-zA-Z0-9_-]{1,50}$` |
| Unique | One field per param name, form-wide |
| Top-level only | Not inside repeaters — one param can't address N rows |
| Not on `embed` | Embeds carry no value |
| Not reserved | See below |

**Reserved names** (`URL_PARAM_RESERVED`, `services/formTemplateService.js`):
`form_key`, `ext`, `preview`, `template_id`, `link_id`, `case_id`,
`contact_id`, `appt_id`, plus `f` and `t` (the branded host page's own) and
`b` (the redirect back-link).

**Ordering.** URL prefill is applied *after* server, `$load`, and resolver
prefill. Under the default `prefillMode: "ifEmpty"` the server data wins and the
param only fills gaps. Declare `prefillMode: "always"` for param-wins.

**Edge behaviour.** Duplicate params: the **last** wins (not the first —
`URLSearchParams.get()` returns the first, which is why the renderer uses
`getAll().pop()`). Empty values are ignored. A value that matches no option on a
select or radio silently doesn't stick.

This is what replaced per-channel form keys: one `intake` form with `?src=`
rather than `intake_fb`, `intake_google`, `intake_radio`.

---

## After submit — `external.postSubmit`

Without it, an external submit behaves like an internal one: a toast, form stays
editable. That's right for staff and wrong for a member of the public, who needs
a terminal state.

```json
"external": {
  "badLink": "degrade",
  "postSubmit": {
    "message": "Thank you! We look forward to speaking with you.",
    "edit": true,
    "new": false
  }
}
```

| Key | Type | Effect |
|-----|------|--------|
| `message` | string ≤ 2000 | Thank-you copy. Rendered via `textContent` — no markup |
| `edit` | boolean | Show a button returning to the filled form |
| `new` | boolean | Show a button reloading for a fresh submission |
| `redirect` | string ≤ 2000 | **(X3.3)** Navigate here after submit instead of showing the panel — `message`/`edit`/`new` are ignored when set. A same-origin path (`/p/thank-you`) or an absolute `https://` URL. Landing pages are the intended target |
| `redirectBack` | boolean | **(X3.3)** Append the submitted form's URL as `?b=…` so the landing page can render its own "Edit your response" link. **Same-origin-path redirects only** — the back URL carries the case credential and is never sent off-origin (publish rejects the combination) |
| `redirectWhen` | condition or condition[] | **(2026-12-02)** Redirect only when the submitted answers match — same shape as `showWhen` (an array means AND; same operators, same field-target rules). No match → the thank-you panel, so `message`/`edit`/`new` are the non-matching branch. Requires `redirect` |

```json
"postSubmit": {
  "redirect": "/p/intake-thanks",
  "redirectBack": true
}
```

**Conditional redirect.** The Client Feedback Survey sends a client to the
firm's Google review page only when they rated 4–5 and said yes to a review;
everyone else gets the thank-you panel:

```json
"postSubmit": {
  "message": "Thank you for your feedback!",
  "redirect": "https://g.page/r/…/review",
  "redirectWhen": [
    { "field": "google_review", "op": "eq", "value": "YES" },
    { "field": "rating", "op": "in", "value": ["4", "5"] }
  ]
}
```

The renderer evaluates the condition over the submitted values with the same
evaluator `requiredWhen` uses. A submission still carries an answer that a
later change hid — a "YES" given before the rating was lowered — so a
condition must carry the guard that hides its target (here the rating). It is
editable in the builder under **Redirect only when**, shown once a redirect is
set; renaming or deleting a field it names cascades into it like any
`showWhen`.

The back URL is the **top frame's** URL when the frame chain is same-origin —
a visitor who filled the form inside the branded `/p/form` host gets the branded
URL back, not the bare renderer URL. The navigation itself targets the top frame
when same-origin (the host page leaves with the form) and stays in-frame under a
cross-origin embed. All template-declared `urlParam` prefills survive the round
trip because `b` preserves the full query string; `b` itself is a reserved
`urlParam` name.

`badLink` is server-only and never reaches the wire. `postSubmit` is the one
`external.*` key the renderer receives, hoisted to the response top level so the
`external` block itself stays off the public definition.

All of `external.*` is editable in the builder under **Form settings → External
rendering** (X3.3 — previously JSON-only).

---

## The branded host page

`/f/intake` renders the form on a bare page — correct, but unbranded, and with
no logo, phone number, or firm context. The **host page** wraps it: a landing
page that carries the LSG chrome and iframes the form.

```
https://4lsg.com/p/form?f=intake&case_id=ABC12345&src=facebook
```

One page record hosts **every** public form. Params it owns — consumed, never
forwarded:

| Param | Required | Purpose |
|-------|----------|---------|
| `f` | yes | The `form_key` to host |
| `t` | no | Heading override — needed only on a vanity domain, where the frame's title can't be read cross-origin |

Everything else on the querystring passes through verbatim to `/f/:form_key`,
which then applies its own reserved-param filter. So `case_id`, `src`, and any
declared `urlParam` all survive both hops.

`f` and `t` are in `URL_PARAM_RESERVED`, so no form can declare a `urlParam`
the host page would swallow — publish refuses it. Renaming either means
changing the two consts (`P_FORM`, `P_TITLE`) at the top of the page's script
and that list together.

**Behaviour.**

- **Height.** When the frame is same-origin with the page — the live page
  frames the relative `/f/<key>`, so both are served from the landing host —
  the iframe auto-grows to its content and the page scrolls. A copy that frames
  the form from another host falls back to a viewport-filling iframe that
  scrolls internally. Both work; no change to `render.html` is needed.
- **Title.** `render.html` sets `document.title` but renders no visible heading,
  so the host page lifts the title out of the frame and displays it. Cross-origin
  that isn't readable — pass `t` instead. The heading stays hidden rather than
  showing a placeholder.
- **Post-submit.** When `.ycr-post-submit` appears, the host scrolls to top so
  the thank-you isn't below the fold.
- **Missing or malformed `f`** renders an explanatory panel with the firm's
  phone number, rather than iframing a 404.
- `noindex, nofollow` and `referrer: no-referrer` — the URL carries a bearer
  credential and must not reach a search index or a third-party `Referer`.

**Installing it.** Either home works:

| | Landing-page record | Static file |
|---|---|---|
| Where | pageManager → New Page, slug `form`, status **live** | a file in `public/` |
| URL | `/p/form?f=…` | `/<file>?f=…` |
| Deploy needed | no | yes |
| Vanity domain | yes (Host/Path fields) | no |

**In use today: the landing-page record** — `pages.slug = 'form'`, live. There
is no static copy in `public/`; the reference HTML is kept at
`ref/pages/form.html` (and its companion `ref/pages/submitted.html`).

> **The pageManager Preview will show a broken form.** The preview iframe is
> `sandbox="allow-scripts"` with no `allow-same-origin`, so the nested frame
> gets an opaque origin and its `/api/ext` fetch fails CORS (see below). Test on
> the live URL.

---

## Limits and hardening

**No CORS.** `router.use('/api/ext', noCors)` strips the ambient
`Access-Control-Allow-Origin` that `server.js` applies globally. Cross-origin
JavaScript cannot read these responses at all. This is load-bearing, not
tidiness: the wildcard grant turned a 40-bit bearer credential from
unguessable-per-IP into enumerable-by-botnet. **Do not re-add a permissive ACAO
to `/api/ext/*`** without redoing the arithmetic in the entropy note at the top
of `services/extFormService.js`.

**Rate limits** (`lib/rateLimiter`, keyed on `getClientIp` — *not* `req.ip`,
which collapses all external traffic into one bucket behind Cloud Run's proxy
chain):

| Route | Budget |
|-------|--------|
| `GET /api/ext/forms/:form_key` | 30 / 15 min / IP |
| `POST /api/ext/forms/:form_key/submit` | 10 / 15 min / IP |
| `POST …/submit` | 5 / hour / `case_id` |

Per-instance and in-memory — best-effort by design, not a hard guarantee across
Cloud Run instances.

**The submit body is `{ case_id?, values }` and nothing else.** `link_type`,
`link_id`, and workflow ids in the body are exactly the inputs this surface must
never accept. Linkage is resolved from the credential server-side, values are
re-validated server-side against the published definition, and
the `onSubmit` workflow(s) are dispatched server-side from that same
definition. **(X3.4)** `onSubmit.workflows` fires up to 3 workflows per
submission — the shared "Form Submission Notify" workflow rides as one entry
(its `notify_to` / `labels` / `title_field` in that entry's `initData`) and a
form-specific workflow beside it. Each fires independently; one failing never
blocks the others or the submission.

---

## The Form Inbox (X4)

Anonymous submissions (degrade-mode, expired or missing links) land with
`link_type=''` — the **Form Inbox** (index → More → Form Inbox) is the staff
workspace for them. The wf 40 task to RG is the *notification*; the Inbox is
where the work happens:

- **List** — every unlinked submitted row, with a name / phone / email
  preview pulled from the answers. The scope selector switches between
  **Needs linking** (the default), **Linked**, and **All submissions**;
  linked rows show their target and an **Open** button instead of
  **Link…**, and the badge always counts what still needs linking. A second
  selector filters by **class** — the template's `visibility` (internal /
  portal / public), plus *External* for portal+public together and *No
  template* for legacy form keys that have no template row. Class is a live
  property of the template, so reclassifying a form moves its old submissions
  between buckets. Both selectors default to showing everything, and any row
  they hide is announced above the list — a work queue should never drop work
  quietly.
- **View** — the full answers, rendered read-only by the *same renderer* the
  submitter used (`render.html?view_submission=<id>`), under the definition
  version the submission was made against. A form with no published layout
  (the hand-built pages) shows its saved answers as a plain list under their
  field names, and says so. Nothing on the view can write.
- **Link…** — adopt the submission onto its entity. The picker follows the
  template's `link_type` (the intake is a case-form, so you pick a case).
  Case-forms with a usable name + phone/email also offer **Create contact +
  case…**, which runs the standard New Client dialog (with its already-on-file
  check — [Contacts](../01-YisraCase-overview/02-contacts.md#creating-and-editing-contacts))
  and links to the case it makes.

- **PDF** — download an archival PDF of the submission (shift-click opens it
  in a tab for printing). Renders fresh and saves nothing, so it is safe to
  press repeatedly. Also on each case's **Form Submissions** tab.
- **File** — render *and* save the PDF to Dropbox on the ladder below, and
  report where it landed. Unlike **PDF**, this writes: each press files
  another copy (Dropbox autorenames), so it is a deliberate action, not a
  refresh.

Linking an **intake** onto a case also stamps `case_intake_form`
(`yf:<submission_id>`) when it's still empty — the same stamp wf 40 writes on
a linked submission — so the strategy-session SMS reminders stop. The adopt
itself is recorded as a `form` log entry on the target, and the submission
row keeps `linked_by` / `linked_at` forever.

Adoption is one-way: a linked submission cannot be unlinked or moved, and it
leaves the default **Needs linking** scope for good (the **Linked** and **All
submissions** scopes still list it). Each case's **Form Submissions** tab lists
everything linked to it (adopted rows carry an `adopted` badge).

The Inbox and a case's **Form Submissions** tab refresh themselves when a
submission is linked or submitted elsewhere in the same browser (another tab,
a Casey card) — a form submitted before it ever saved a draft included. A
submission made in another browser — another staff member's, or a client's
through a public form link — shows on the next reload.

---

## Archiving submissions as PDFs (X5 / X5.1)

Set **`onSubmit.pdf: true`** (builder → *Save → PDF*) and every submission of
that form gets archived as a PDF: filed to Dropbox and attached to the
notification email.

**The flag does not render anything by itself.** It travels to the form's
`onSubmit` workflow(s) as the variable **`make_pdf`**, and the *workflow* does
the work — wf 40 gates a `render_submission_pdf` step on it. A form with the
flag but no workflow gets no PDF. That split is deliberate:

- the render is heavyweight (chromium, serialized), and workflow dispatch is
  already fire-and-forget, so the submitter never waits on it;
- a PDF failure can't cost the office its notification — the render step runs
  with `error_policy: ignore`, and the email simply sends without the
  attachment (an unresolved `{{pdf.temp_link}}` becomes `''`, and the mail
  adapters drop a url-less attachment silently);
- everything *about* the PDF stays in one place — the workflow step config —
  rather than being split across the form builder and the workflow editor.

`make_pdf` is injected by **both** dispatchers (the external submit route and
`yc-forms` `save()`), always defined, always from the **published definition**
— never from the request body, so a submitter can't drive server-side
rendering by sending a field called `make_pdf`.

**What the PDF contains:** what the submitter saw. The definition is
version-matched to the submission, `showWhen` is evaluated server-side with
the renderer's exact semantics, `select`/`radio`/`checkgroup` print option
labels, masked fields print their display format, checkboxes print Yes/No,
visible-but-blank prints `—`, and `hidden` / `embed` fields are omitted.

**Where it files (the ladder):**

| Submission | Destination |
|---|---|
| case-linked, folder linked | `<case folder>/Forms/` |
| case-linked, no folder | folder auto-created and linked, **plus a staff task**, then as above |
| case-linked, folder unreachable | unsorted form-submissions bin, in a per-case subfolder, **plus a move-task** |
| contact / appt / unlinked | unsorted form-submissions bin, loose, identity-prefixed filename, **no task** (the Inbox already surfaces these) |

The unsorted bin is its own setting — `app_settings.dropbox_unsorted_forms_path`,
default `/  Law Office/   Cases/  Unsorted Form Submissions`. Separate from the
client-uploads bin on purpose: a client upload is a document the firm asked for
and must chase, a form PDF is a machine-generated archive of something already
recorded in the app, and mixing them makes the uploads bin a work queue nobody
can trust to be empty.

Filenames are `{YYYY-MM-DD} {form title} (#{id}).pdf`, dated by the
submission's **`created_at`** in firm time (`updated_at` moves when staff adopt
a row, so it stops meaning "submitted").

Staff can always produce a PDF on demand from the Inbox or a case's Form
Submissions tab, whether or not the form carries the flag.

---

## Publishing checklist

1. Build and **publish** the template as normal (Part 14).
2. If the definition carries `code`, `css`, `hooks` or an `embed` field, check
   it loads nothing from a third party — it will run in clients' browsers.
3. Set **visibility** to `public` (a form developer's act).
4. Choose `external.badLink` — `reject` for links that always carry a real
   `case_id`, `degrade` for anything a stranger might open.
5. Add `external.postSubmit.message` so submitters get a terminal thank-you
   (and `redirect` / `redirectWhen` if some or all should land elsewhere).
6. Declare a `urlParam` on a hidden field for any attribution you want
   (`src` is the convention).
7. Test the bare link: `/f/<form_key>?case_id=…`.
8. Test the branded link: `/p/form?f=<form_key>&case_id=…`.
9. Test the **no-`case_id`** case — it behaves differently per `badLink` and is
   the one people forget.

---

## See also

- **Part 13** — publish/versioning, `apiColumn`, prefill, hooks routing
- **Part 14** — the Form Builder, including the visibility control
- **Subsystems → Landing Pages** — hosting the branded wrapper
- `ref/EXTERNAL_FORMS_DESIGN.md` — the design contract this implements