# 5 — Dropbox

## For operators

YisraCase talks to the firm's Dropbox directly (no Pabbly in the middle). Three things matter day-to-day:

1. **Every case gets one Dropbox folder, and the system finds it by its shared link** — the link is stored on the case (the Dropbox embed on the case page). Staff can freely **move or rename** case folders in Dropbox; the link keeps working and the system keeps finding the folder. Do not delete the shared link in Dropbox.
2. **Folders are created automatically** when a case is created at intake. If a case is missing its folder (the case page shows a **Create Dropbox Folder** button instead of the embed), press the button — it creates the folder in the right place for the case's stage:
   - No bankruptcy case number yet → under **Potential Cases**, with a `Client Uploads` subfolder.
   - Case number present (filed) → under **Active Cases**, with the four staff subfolders (Docket / Drafts / Client Docs / Correspondence).
3. **Leading spaces in folder names are deliberate** — they control sort order in Dropbox. The system preserves them exactly. Don't "fix" them, and when editing naming conventions (below), count the spaces carefully: one wrong space creates a parallel folder tree.

Folder naming conventions are editable without a deploy in **YisraCase Config → Firm → Document storage** (the **Folder templates** editor, setting `storage_folders`; admin, IT or SU): one card per case stage, and a **Contact folders** card with an on/off switch — off for this firm (`contact: null`), which is why contact-linked files go to the unsorted folder. Switched on, every contact gets a folder from its own template on first need, and a case template may nest under it with `{{contact_folder}}`. (`dropbox_case_folder_templates`, the key this editor wrote until 2026-11-18, is retired; its row was copied into `storage_folders.case` and deleted.) A per-case-type key (`"Bankruptcy:Chapter 7"`) shows there read-only and is changed from the SU console. A save is refused, naming the folder and where it is, when a folder name could not exist in the firm's storage: a name over 255 characters, or a name that is nothing but spaces and periods (that level would vanish from the path). A placeholder such as `{{lfm_name}}` is not judged, since its value is unknown until a folder is made. A name may end in a space or a period: the stored template keeps it, and it is removed when the folder is created. Characters Windows cannot show (`: * ? " |`) are allowed, because Dropbox stores them.

---

## Technical reference

### Files

```
services/dropboxService.js        Native Dropbox API v2 client (Connections-based)
routes/api.dropbox.js             REST wrappers (jwtOrApiKey)
routes/internal/dropbox.js        Case-page "Create Dropbox Folder" button → ensure
services/caseService.js           ensureCaseDropboxFolder + folder-template machinery
routes/api.intake.js              Calls ensure post-response on case creation
routes/api.checklists.js          /api/public/get-upload-link (docReq client-direct upload)
lib/internal_functions/storage.js storage_* action functions (provider-neutral; the dropbox_* names were retired 2026-11-17)
```

Retired: `routes/dropbox.js` + `services/dropboxServiceLegacy.js` (env-var auth, zero traffic per legacy_route_log), and the Pabbly `create_dropbox_folder` workflows; the `dropbox_*` internal functions became `storage_*` (2026-11-17, storage-seam D1f — live workflows migrated by `scripts/storageSeamD1fStorageFunctions.js`).

### Auth model

Standard Connections oauth2 credential — **credential 8 "DropBox"** by default, overridable globally via `app_settings.dropbox_credential_id` (the per-call `credential_id` override left with the `dropbox_*` functions). Headers come from `buildHeadersForCredential` (the async builder; the sync one returns `{}` for oauth2). Token refresh, the 2-strike alert, and `refresh_failed` handling are all oauthService's job.

The credential's `allowed_urls` must cover **both** API hosts or every call fails with a "no Authorization header" error:

```
https://api.dropboxapi.com/*       RPC endpoints
https://content.dropboxapi.com/*   upload/download
```

### Path semantics — spaces are data

The firm uses leading spaces in folder/file names as a manual sort mechanism (`/  Law Office/   Cases/ ...`). `normalizePath` / `joinPath` in dropboxService normalize **slashes only** (ensure leading, collapse doubles, strip trailing) and never touch whitespace. This is a hard invariant — any helper added to the service must preserve it. Dropbox paths are case-insensitive; `path_lower` from metadata is a valid handle and keeps its spaces.

### Shared-link-as-handle

The case's folder binding (`entity_folders.human_link`; the case payload's `case_dropbox` field) stores a public shared link created when the folder is born. Because shared links survive moves and renames, every location-taking operation accepts **either** `path` **or** `shared_link` (resolved via `sharing/get_shared_link_metadata` → `path_lower`, one extra API call). Workflows should prefer `{{cases.case_dropbox}}` over hardcoded paths.

### Stage-aware case folders — `caseService.ensureCaseDropboxFolder(db, caseId, {force})`

The single operation behind intake, the case-page button, and the `storage_ensure_case_folder` internal function:

1. No-op if the case is already bound to a folder (returns the binding's link; `force: true` recreates and overwrites).
2. Stage: `case_number` or `case_number_full` non-empty → **active**, else **potential**.
3. Names from the **Primary** contact (`case_relate_type = 'Primary'`, falling back to lowest contact id).
4. Path + subfolders from the template map; folder created with a shared link; the handle, path and link written to the case's `entity_folders` binding (the one record — the old `cases.case_dropbox` column and `case_folder_cache` table are retired).

Template resolution per stage, most-specific first: `map[stage]["Type:Subtype"]` → `map[stage]["Type"]` → `map[stage].default` → hardcoded default in caseService. Composite keys use a colon (`"Bankruptcy:Chapter 13"`) and are only needed when the path *structure* differs by subtype — within one template `{{case_subtype}}` already varies per case. Subfolders: `map[stage].subfolders` → hardcoded (stage-level only, not per-key).

**Placeholders:** `{{case_id}}` `{{case_type}}` (empty → `Other`) `{{case_subtype}}` `{{case_number}}` `{{case_number_full}}` `{{number}}` (full ‖ short ‖ case_id) `{{lfm_name}}` `{{contact_name}}` `{{date}}` (firm-local `YYYY-MM-DD`). Unknown placeholders pass through literally — a typo shows up as `{{...}}` in the folder name rather than failing.

Default conventions (hardcoded mirror of the seed below):

```
potential: /  Law Office/   Cases/  Potential Cases/  Potential - {{case_type}}/ {{lfm_name}} - {{case_id}} - {{date}}
           + subfolder: Client Uploads
active:    /  Law Office/   Cases/  Active Cases/  Active - {{case_type}}/ {{case_id}} - {{lfm_name}} - {{number}} - {{case_subtype}}
           + subfolders: Docket - {{contact_name}} - {{case_subtype}} - {{case_number}},
                         Drafts/Client Docs/Correspondence - {{contact_name}}
```

### Service API — `services/dropboxService.js`

All functions are `(db, opts)`, throw on failure (errors carry `.status` and `.errorSummary`), and accept `credentialId`:

| Function | Notes |
|---|---|
| `createFolder({path})` | Idempotent: pre-existing **folder** = success (`existed:true`); conflicting **file** throws |
| `createFolderWithOptions({path, subfolders?, shareLink?})` | One-call bootstrap; returns `shared_link` when requested |
| `getOrCreateSharedLink({path})` | Handles the create-race (409 `shared_link_already_exists`) |
| `getSharedLinkMetadata({url})` | Link → metadata (`path_lower`, `.tag`, `name`) |
| `resolveLocation(db, credId, {path\|sharedLink, expectFolder?})` | The handle resolver other ops use |
| `listFolder({path\|sharedLink, recursive?, maxEntries?})` | Auto-paginates `list_folder/continue`; default cap 2000, `truncated` flag |
| `movePath({fromPath\|fromSharedLink, toPath, autorename?})` | |
| `renamePath({path\|sharedLink, newName})` | Same-parent move; `newName` may carry leading spaces; no `/` |
| `deletePath({path\|sharedLink})` | Refuses root |
| `getTemporaryUploadLink({path\|sharedLink, filename, subfolder?, duration?})` | Browser PUTs bytes straight to Dropbox (Cloud Run friendly). No hardcoded subfolder — callers pass `'Client Uploads'` |
| `saveUrl({url, path\|sharedLink+filename, subfolder?, wait?})` | `files/save_url` — transfer runs on Dropbox's side, bytes never transit our instance. Polls ~25s by default; returns `{status:'in_progress', async_job_id}` if still running |
| `checkSaveUrlJob({asyncJobId})` | |
| `uploadFile({path\|sharedLink+filename, content, mode?, autorename?})` | Single-shot in-memory (≤150MB API cap); for URLs/large files use `saveUrl` |
| `downloadFile({path\|sharedLink})` | → `{buffer, metadata}` |

Cloud Run notes: no module-level token state (multi-instance safe); URL transfers via `saveUrl` never load file bytes into the instance.

### REST API — `routes/api.dropbox.js`

All POST with JSON bodies (deliberately RPC-style: space-laden paths stay out of query strings), jwtOrApiKey, optional `credential_id` everywhere; location ops take `path` OR `shared_link`:

| Endpoint | Body |
|---|---|
| `/api/dropbox/create-folder` | `path`, `subfolders[]?`, `share_link?` |
| `/api/dropbox/shared-link` | `path` |
| `/api/dropbox/shared-link-metadata` | `url` |
| `/api/dropbox/list` | `path?`\|`shared_link?`, `recursive?`, `max_entries?` |
| `/api/dropbox/move` | `from_path?`\|`from_shared_link?`, `to_path`, `autorename?` |
| `/api/dropbox/rename` | `path?`\|`shared_link?`, `new_name` |
| `/api/dropbox/delete` | `path?`\|`shared_link?` |
| `/api/dropbox/upload-link` | `path?`\|`shared_link?`, `filename`, `subfolder?`, `duration?` (60–14400s) |
| `/api/dropbox/save-url` | `url`, `path?`\|(`shared_link`+`filename`), `subfolder?`, `wait?` |
| `/api/dropbox/save-url-status` | `async_job_id` |
| `/api/dropbox/upload` | `content_base64` + destination as above (≈7MB practical cap — express body limit) |
| `/api/dropbox/download` | `path?`\|`shared_link?` → raw bytes, metadata in `X-Dropbox-Metadata` |

Plus `POST /internal/dropbox/create-folder` `{case_id}` — the case-page button; extra legacy fields are ignored, everything derives from the case row.

### Internal functions (automations)

All in `lib/internal_functions/storage.js`, category `storage`, chainable via `{{this.output.*}}`. They are provider-neutral: a "human link" is a URL a person opens (today a Dropbox shared link), and the provider is the firm's. Output keys are unchanged from the `dropbox_*` functions they replaced (2026-11-17), so `set_vars` written against `shared_link`, `metadata.path_display` or `entries` keep working.

**A file by its document number.** Six of them — `storage_move`, `storage_rename`, `storage_delete`, `storage_human_link`, and `parse_pdf` and `query_ai` for the file they read — also take `document_id`: the number of the file's row in the document registry (`documents.id`; a `query_db` step reads it, and on storage that keeps files by number `storage_list` and `storage_import_url` return it). Give the number or a path / link, never both. A number that names no document, or a document that is deleted, missing or waiting out a delete, fails the step with a code (`DOCUMENT_NOT_FOUND`, `DOCUMENT_NOT_AVAILABLE`); a value that is not a whole number is `DOCUMENT_ID_INVALID`. On Dropbox the number is only another way to name the file: the step does exactly what it does for the file's path, and the sync keeps the registry in step as before.

**Storage that keeps each file under its number** (no folders of its own, no links a person opens — none is offered to a firm today): a path or a link names no one file there, so `storage_move`, `storage_rename`, `storage_delete`, `parse_pdf` and `query_ai` take ONLY `document_id` and refuse a path or link with `STORAGE_NEEDS_DOCUMENT_ID`. A file's name there must be one the storage can hold and no longer than 512 characters, or the step fails with `STORAGE_BAD_NAME` before anything is moved, renamed or fetched. A folder cannot be moved, renamed or deleted by these functions there. What each function does there is said under it below.

#### `storage_ensure_case_folder`
`{ case_id, force? }` → `{ existed, stage, path, shared_link, ... }`. The workflow-facing wrapper over `ensureCaseDropboxFolder`. Use at the top of filing pipelines to guarantee a folder exists; capture `{{this.output.shared_link}}`.

#### `storage_ensure_folder`
`{ path, subfolders?, with_link? }` → `{ path, existed, subfolders_created, shared_link }`. Raw folder creation for non-case-convention needs; `with_link: true` mints the human link. On storage without human links the step still succeeds: `shared_link` is null and the output carries `link_unavailable`, a sentence saying why.

#### `storage_human_link`
`{ path | document_id }` → `{ shared_link }` (with `document_id` when asked by number). On storage without human links a path fails the step (`STORAGE_NO_HUMAN_LINK`); a `document_id` answers the file's link inside YisraCase, which only signed-in staff can open, with `in_app: true` — do not send that one to a client.

#### `storage_list`
`{ path | human_link, subfolder?, recursive?, max_entries? }` → `{ entries, count, truncated }`. Branch on `{{this.output.count}}` for "did the client upload anything" checks (e.g. `human_link: {{cases.case_dropbox}}, subfolder: Client Uploads`). On storage that cannot list a folder the answer comes from the document registry in the same shape, each file with its `document_id`; `recursive` and `max_entries` are honoured, folders are the ones files pass through (an empty folder does not exist there), and a `human_link` fails the step — list by `path`.

#### `storage_move`
`{ from_path | from_human_link | document_id, to_path, autorename? }`. The filed-case relocation: `from_human_link: {{case_folder_link}}` (the case folder's link, read by the step before it with `query_db`'s virtual column `cases.case_folder_link` — the binding's link; the retiring `cases.case_dropbox` column is no longer named by any workflow), `to_path` = the Active-tree convention written with resolver placeholders in the workflow config. Or `document_id` for one file. Where files are kept by number, a taken name at `to_path` fails the step (`STORAGE_NAME_TAKEN`) unless `autorename: true`, which files it as `name (1).ext`; the file's registry row moves with it, and the machine's link to a case whose folder it left is taken back (no link to the new folder's case is added).

#### `storage_rename`
`{ path | human_link | document_id, new_name }`. Same parent; `new_name` keeps leading spaces, no `/`. A name already taken in that folder fails the step on every storage (`STORAGE_NAME_TAKEN` where files are kept by number).

#### `storage_delete`
`{ path | human_link | document_id }`. Refuses root. Where files are kept by number the registry row is marked deleted first and the stored file removed second: if the second half fails the step fails with `STORAGE_DELETE_INCOMPLETE` and running it again finishes the job (a file already gone counts as done).

#### `storage_import_url`
`{ url, path | human_link + filename, subfolder?, wait?, timeout_ms?, case_id?, contact_id? }` → `{ status, path, metadata?, async_job_id? }`. Pull email attachments / generated documents into the case folder by URL (the transfer runs on the provider's side); registers the file, linked to the case or contact when given. On storage that cannot fetch an address itself the app downloads the file (public addresses only, 40 MB at most, 60 seconds unless `timeout_ms` says otherwise, 5 minutes at most), files it under a free name and registers it in one step — `status` is always `complete`, the output carries `document_id`, `wait` means nothing, an empty answer fails the step (`STORAGE_IMPORT_EMPTY`), and a file that could not be registered is removed and fails the step (if it cannot be removed either, IT gets an alert naming it). A `human_link` cannot name the folder there: give `path`, or `case_id` + `filename` (+ `subfolder`) to file into the case's folder.

### Setup

1. Connections: credential 8 `oauth_status = connected`, `allowed_urls` covering both hosts (above). Token type `offline` so refresh works.
2. `app_settings.dropbox_credential_id` = `8` (seeded; there is NO code default — every storage operation refuses until the row exists).
3. Optional convention seed — **verify leading spaces against the live tree first** (`/api/dropbox/shared-link-metadata` on an existing case folder link → `metadata.path_display`):

```sql
REPLACE INTO app_settings (`key`, `value`) VALUES (
  'storage_folders',
  '{
  "case": {
    "potential": {
      "default": "/  Law Office/   Cases/  Potential Cases/  Potential - {{case_type}}/ {{lfm_name}} - {{case_id}} - {{date}}",
      "subfolders": ["Client Uploads"]
    },
    "active": {
      "default": "/  Law Office/   Cases/  Active Cases/  Active - {{case_type}}/ {{case_id}} - {{lfm_name}} - {{number}} - {{case_subtype}}",
      "subfolders": [
        "Docket - {{contact_name}} - {{case_subtype}} - {{case_number}}",
        "Drafts - {{contact_name}}",
        "Client Docs - {{contact_name}}",
        "Correspondence - {{contact_name}}"
      ]
    }
  },
  "contact": null
}'
);
```

The key is deliberately **not** `fe-` prefixed — backend-only, not shipped to the shells.

### Lifecycle summary

```
intake creates case ──► ensureCaseDropboxFolder ──► Potential folder + Client Uploads + link saved
                                                          │
case page (no link) ──► Create Dropbox Folder button ─────┤  (stage-aware repair)
                                                          │
petition filed (wf-28) ──► storage_move (from_human_link) to Active tree
                           + storage_ensure_folder (4 staff subfolders)
                           — or storage_ensure_case_folder if no folder existed
                                                          │
docReq.html client upload ──► /api/public/get-upload-link ─► browser PUTs into Client Uploads
```
