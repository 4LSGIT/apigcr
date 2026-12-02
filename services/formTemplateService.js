// services/formTemplateService.js
//
/**
 * formTemplateService.js — Service layer for the YisraForm template system.
 *
 * Backs routes/api.formTemplates.js. Owns:
 *   - CRUD over form_templates (single row per form_key; published `definition`
 *     JSON + working `draft_definition` JSON coexist on the row).
 *   - Publish flow (copy draft → published, bump schema_version on field-set
 *     change, append a form_template_versions row) — contract §6.
 *   - Structural validation of a definition — contract §7.
 *   - getPublishedByKey — what public/forms/render.html consumes.
 *   - Version history reads + restore-to-draft (Slice 4): listVersions /
 *     getVersion / restoreVersion over form_template_versions.
 *
 * Governing contract: ref/FORM_TEMPLATE_SCHEMA_V1.md.
 *
 * Conventions (match services/formService.js + routes/api.forms.js):
 *   - Every function takes the mysql2 pool (req.db) as its first argument.
 *   - Business-rule / validation failures throw an Error carrying `.status`
 *     (400 or 404); the route maps `err.status || 500` to the HTTP code.
 *   - mysql2 returns native JSON columns as PARSED objects. Incoming definition
 *     objects are JSON.stringify()-ed before binding to `?` (key-expansion
 *     hazard). The publish path copies JSON column-to-column in SQL and so
 *     never round-trips a parsed object back through a placeholder.
 */

// ─────────────────────────────────────────────────────────────────────────────
// CONSTANTS
// ─────────────────────────────────────────────────────────────────────────────

const FORM_KEY_RE   = /^[a-z0-9_]{1,50}$/;          // contract §2
const FIELD_NAME_RE = /^[a-zA-Z0-9_]{1,50}$/;       // contract §4.3
const HOOKS_RE      = /^[a-zA-Z0-9_-]{1,50}$/;      // contract §3 / §7 (path-traversal guard)
const LINK_TYPES    = new Set(['case', 'contact', 'appt']);
const SHOWWHEN_OPS  = new Set(['eq', 'neq', 'in', 'notEmpty', 'includes']); // includes: 2.5A, checkgroup targets only

// $load prefill grammar (contract §5, Slice 2.5A):
//   $load ( '.' key | '[' field '=' value ']' )+   — literal filter values only.
const LOAD_PREFILL_RE = /^\$load(\.[A-Za-z0-9_]+|\[[A-Za-z0-9_]+=[^\]]+\])+$/;

// optionsFrom firmData source grammar (contract §4.3, Slice 2.5B B1):
//   firmData.<key>(.<key>)*  — dot path off the relayed window.firmData.
const FIRMDATA_SOURCE_RE = /^firmData(\.[A-Za-z0-9_]+)+$/;

// derive verb set (contract §3, Slice 2.5B B2). Fixed registry — no
// expressions, no eval; the renderer interprets these two verbs only.
const DERIVE_OPS = new Set(['addDays', 'dateFromDatetime']);

// The full type vocabulary (contract §4.3). Slice 1's renderer draws a subset,
// but validation accepts every declared type so drafts using repeaters/showWhen
// (Slice 2 render targets) still create/publish cleanly.
const KNOWN_TYPES = new Set([
  'text', 'textarea', 'number', 'date', 'datetime',
  'select', 'radio', 'checkbox', 'checkgroup', 'tags', 'hidden',
  'embed',   // 2.6 — display-only https iframe, INTERNAL-ONLY (contract §4.3/§9)
  'content', // X-content — display-only image and/or text; EXTERNAL-SAFE by
             // construction (textContent/setAttribute only), NOT in
             // scanExternalRefusals (§Q)
]);

const OPTIONS_TYPES = new Set(['select', 'radio', 'checkgroup']); // options iff these

// External forms (X1, ref/EXTERNAL_FORMS_DESIGN.md §3/§6):
const VISIBILITIES  = new Set(['internal', 'portal', 'public']);
const BADLINK_MODES = new Set(['reject', 'degrade']);

// external.appearance (2026-08-16 — ref/EXTERNAL_CODE_CSS_DECISION.md §Q1):
// the EXTERNAL-SAFE styling channel. Values are strict hex colors ONLY —
// inert by construction (no url(), no selectors, no @import — none of the
// exfil/third-party-fetch channels free-form css opens). The renderer applies
// them as CSS custom property VALUES on the ext backdrop, never as CSS text.
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const APPEARANCE_KEYS = ['bgFrom', 'bgTo'];

// urlParam (X2, Fred-ratified 2026-08-11): staff-declared per-field URL
// prefill param. Reserved names are the params the route/renderer themselves
// consume — the credential and mode switches must never be shadowable by a
// prefill declaration.
const URL_PARAM_RE = /^[a-zA-Z0-9_-]{1,50}$/;
const URL_PARAM_RESERVED = new Set([
  'form_key', 'ext', 'preview', 'template_id', 'link_id',
  'case_id', 'contact_id', 'appt_id',
  'f', 't',                    // consumed by the /p/form host page
  'b',                         // X3.3 postSubmit back-link param — a form can
                               // itself be another form's redirect target
]);


// ─────────────────────────────────────────────────────────────────────────────
// ERROR HELPERS
// ─────────────────────────────────────────────────────────────────────────────

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}
const badRequest = (msg) => httpError(400, msg);
const notFound   = (msg) => httpError(404, msg);

// 403 with a machine-readable marker so routes can audit form_dev rejections
// distinctly (routes/api.formTemplates.js fail()).
function formDevRequired(msg) {
  const err = httpError(403, msg);
  err.code = 'form_dev_required';
  return err;
}


// ─────────────────────────────────────────────────────────────────────────────
// STRUCTURAL VALIDATION — contract §7
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Validate a definition object. Throws a 400 Error naming the offending path on
 * the first failure. Returns silently on success.
 *
 * Name scoping (contract §7, Slice 2.5A A4):
 *   - TOP-LEVEL names (standard-section fields + repeater KEYS — they share the
 *     submission data namespace) are unique form-wide.
 *   - Repeater FIELD names are unique within their own repeater and distinct
 *     from every top-level name — but two repeaters may share a row-field name
 *     (collect()/populate() scope repeater lookups to one .yc-repeater-item;
 *     only form-wide [name=…] queries — conditionals, validate() — need the
 *     top-level guarantee).
 *
 * @param {object} def  parsed definition JSON
 */
function validateDefinition(def) {
  if (!def || typeof def !== 'object' || Array.isArray(def)) {
    throw badRequest('definition must be an object');
  }

  // Containers (2.6, contract §4.5): exactly one of sections | tabs. The
  // sticky keys are legal only alongside tabs. Every container's sections run
  // through the SAME per-section validation below — one code path — and the
  // name-scoping / condition-target / derive-target / save-column machinery
  // treats all containers as one pool (the second passes already work off
  // shared collections, so feeding them per-container is sufficient).
  const hasSections = def.sections !== undefined && def.sections !== null;
  const hasTabs     = def.tabs     !== undefined && def.tabs     !== null;
  if (hasSections && hasTabs) {
    throw badRequest('definition must have exactly one of "sections" or "tabs", not both');
  }
  if (!hasSections && !hasTabs) {
    throw badRequest('definition.sections must be a non-empty array (or use "tabs")');
  }
  if (hasSections && (!Array.isArray(def.sections) || def.sections.length === 0)) {
    throw badRequest('definition.sections must be a non-empty array');
  }
  if (!hasTabs) {
    for (const k of ['stickyTop', 'stickyBottom']) {
      if (def[k] !== undefined && def[k] !== null) {
        throw badRequest(`${k} is only allowed together with "tabs"`);
      }
    }
  }

  // layout (X6, amendments §R): root-level presentation mode. The ONLY legal
  // value is 'card' — anything else is REJECTED rather than ignored, because
  // an ignored typo'd layout is a silent no-op the author can't see (the tabs
  // unknown-key precedent). Card and tabs are mutually exclusive (charter's
  // binding addition): a form is carded or tabbed, never both. Card therefore
  // implies sections mode, which is why the sticky-keys-without-tabs rule
  // above already makes card+sticky unrepresentable — no extra rule needed.
  // Presentation only: layout never enters fieldSignature (it walks section
  // lists), so toggling it can never bump schema_version.
  if (def.layout !== undefined && def.layout !== null) {
    if (def.layout !== 'card') {
      throw badRequest(`layout "${def.layout}" is not supported — the only layout mode is "card" (omit the key for the default flat form)`);
    }
    if (hasTabs) {
      throw badRequest('layout "card" and tabs are mutually exclusive — a form is carded or tabbed, not both');
    }
  }

  const topLevel      = new Set();  // standard-section field names + repeater keys (shared data namespace)
  const topLevelTypes = {};         // top-level field name -> type (for includes-op target checks)
  const repFieldRefs  = [];         // { name, path } — cross-checked vs topLevel in a second pass
  const condRefs      = [];         // { path, field, op, key } collected for the second pass
  let hasSaveColumn   = false;      // any field with a SAVE-direction apiColumn (string, or {save}) — 2.5B B3
  const urlParamNames = new Set();  // X2: urlParam values, unique form-wide (last-write-wins is a footgun)

  // One normalized condition { field, op, value }. `key` names the carrying
  // property ("showWhen" / "requiredWhen") for error messages.
  const noteCondition = (cond, path, key) => {
    if (typeof cond !== 'object' || cond == null || Array.isArray(cond)) {
      throw badRequest(`${path}.${key} conditions must be objects`);
    }
    if (!SHOWWHEN_OPS.has(cond.op)) {
      throw badRequest(`${path}.${key}.op "${cond.op}" is not one of eq, neq, in, notEmpty, includes`);
    }
    if (typeof cond.field !== 'string' || !cond.field) {
      throw badRequest(`${path}.${key}.field is required`);
    }
    condRefs.push({ path, field: cond.field, op: cond.op, key });
  };

  // A condition slot: a single condition object, or an array = AND (2.5A).
  const noteConditionSlot = (sw, path, key) => {
    if (sw == null) return;
    if (Array.isArray(sw)) {
      if (sw.length === 0) throw badRequest(`${path}.${key} must not be an empty array`);
      sw.forEach((c, i) => noteCondition(c, `${path}`, `${key}[${i}]`));
      return;
    }
    noteCondition(sw, path, key);
  };
  const noteShowWhen = (sw, path) => noteConditionSlot(sw, path, 'showWhen');

  // showWhenAny (§4.4 amendment, Fred-ratified 2026-09-04): the OR list.
  // ALWAYS an array — unlike showWhen, a bare object is REJECTED rather than
  // treated as a one-element list, because "OR" written as a single object is
  // almost certainly a showWhen the author mistyped, and silently accepting it
  // would hide the mistake behind identical behavior until a second condition
  // arrives. Entries are the same normalized conditions showWhen takes, and
  // they go through the same condRefs second pass (field existence, embed and
  // content targets, the includes→checkgroup rule).
  const noteShowWhenAny = (swa, path) => {
    if (swa === undefined || swa === null) return;
    if (!Array.isArray(swa)) {
      throw badRequest(`${path}.showWhenAny must be an ARRAY of conditions (it is an OR list; a single condition belongs in showWhen)`);
    }
    if (swa.length === 0) {
      throw badRequest(`${path}.showWhenAny must not be an empty array`);
    }
    swa.forEach((c, i) => noteCondition(c, path, `showWhenAny[${i}]`));
  };

  const validateField = (field, path, { topLevelField, repScope }) => {
    if (!field || typeof field !== 'object' || Array.isArray(field)) {
      throw badRequest(`${path} must be an object`);
    }
    if (typeof field.name !== 'string' || !FIELD_NAME_RE.test(field.name)) {
      throw badRequest(`${path}.name "${field.name}" is invalid (must match ^[a-zA-Z0-9_]{1,50}$)`);
    }
    if (!KNOWN_TYPES.has(field.type)) {
      throw badRequest(`${path}.type "${field.type}" is not a known field type`);
    }

    if (topLevelField) {
      if (topLevel.has(field.name)) {
        throw badRequest(`duplicate field name "${field.name}" (${path}); top-level names must be unique form-wide`);
      }
      topLevel.add(field.name);
      topLevelTypes[field.name] = field.type;
    } else {
      if (repScope.has(field.name)) {
        throw badRequest(`duplicate field name "${field.name}" (${path}); names must be unique within a repeater`);
      }
      repScope.add(field.name);
      repFieldRefs.push({ name: field.name, path });   // vs topLevel: second pass (order-independent)
    }

    // embed (2.6, contract §4.3/§7 — INTERNAL-ONLY, display-only): an https
    // iframe, not an input. src is required and must PARSE as an https URL
    // (new URL in try/catch — no regex heuristics); height is an optional
    // positive integer. Everything input-shaped is rejected: an embed has no
    // value, so validation/apiColumn/prefill/options are meaningless and a
    // silent accept would just hide authoring mistakes. showWhen IS allowed
    // (the wrapper hides like any field). Repeaters reject it above the type
    // gate the renderer applies (server-side, unlike the other repeater
    // subset rules, because a cloned iframe per row is never right).
    if (field.type === 'embed') {
      if (!topLevelField) {
        throw badRequest(`${path}: type "embed" is not allowed inside repeaters`);
      }
      if (typeof field.src !== 'string' || !field.src) {
        throw badRequest(`${path}.src is required for type "embed"`);
      }
      if (field.src.length > 2000) {
        throw badRequest(`${path}.src must be at most 2000 characters`);
      }
      let embedUrl = null;
      try { embedUrl = new URL(field.src); }
      catch (e) { throw badRequest(`${path}.src is not a valid URL`); }
      if (embedUrl.protocol !== 'https:') {
        throw badRequest(`${path}.src must be an https URL`);
      }
      if (field.height !== undefined && field.height !== null) {
        if (!Number.isInteger(field.height) || field.height <= 0) {
          throw badRequest(`${path}.height must be a positive integer (pixels)`);
        }
      }
      for (const bad of ['required', 'apiColumn', 'prefill', 'mask', 'options',
                         'optionsFrom', 'readonly', 'requiredWhen', 'urlParam']) {
        const v = field[bad];
        if (v !== undefined && v !== null && v !== false && v !== '') {
          throw badRequest(`${path}.${bad} is not allowed on type "embed" (display-only field)`);
        }
      }
    }

    // content (X-content, charter 2026-08-13, Fred-ratified 2026-08-14): a
    // display-only image and/or text block — a logo or illustration placed in
    // a row, with an optional caption. EXTERNAL-SAFE by construction: every
    // value reaches the DOM via textContent/setAttribute (render.html has no
    // innerHTML path), so unlike embed it is deliberately NOT added to
    // scanExternalRefusals. At least one of src (https image URL) / text
    // (caption or display copy) is required. Everything input-shaped is
    // rejected exactly as on embed, plus the embed-only `height`. Repeaters
    // reject it server-side (a cloned image per row is never right — the
    // embed rule's rationale applies unchanged).
    if (field.type === 'content') {
      if (!topLevelField) {
        throw badRequest(`${path}: type "content" is not allowed inside repeaters`);
      }
      const cHasSrc  = typeof field.src === 'string' && field.src !== '';
      const cHasText = typeof field.text === 'string' && field.text !== '';
      if (!cHasSrc && !cHasText) {
        throw badRequest(`${path}: type "content" requires at least one of src (image URL), text`);
      }
      if (field.src !== undefined && field.src !== null && field.src !== '') {
        if (typeof field.src !== 'string') {
          throw badRequest(`${path}.src must be a string`);
        }
        if (field.src.length > 2000) {
          throw badRequest(`${path}.src must be at most 2000 characters`);
        }
        let cSrcUrl = null;
        try { cSrcUrl = new URL(field.src); }
        catch (e) { throw badRequest(`${path}.src is not a valid URL`); }
        if (cSrcUrl.protocol !== 'https:') {
          throw badRequest(`${path}.src must be an https URL`);
        }
      }
      if (field.text !== undefined && field.text !== null && field.text !== '') {
        if (typeof field.text !== 'string') {
          throw badRequest(`${path}.text must be a string`);
        }
        if (field.text.length > 2000) {
          throw badRequest(`${path}.text must be at most 2000 characters`);
        }
      }
      if (field.alt !== undefined && field.alt !== null && typeof field.alt !== 'string') {
        throw badRequest(`${path}.alt must be a string`);
      }
      if (field.href !== undefined && field.href !== null && field.href !== '') {
        if (typeof field.href !== 'string') {
          throw badRequest(`${path}.href must be a string`);
        }
        if (field.href.length > 2000) {
          throw badRequest(`${path}.href must be at most 2000 characters`);
        }
        let cHrefUrl = null;
        try { cHrefUrl = new URL(field.href); }
        catch (e) { throw badRequest(`${path}.href is not a valid URL`); }
        if (cHrefUrl.protocol !== 'https:') {
          throw badRequest(`${path}.href must be an https URL`);
        }
      }
      if (field.maxWidth !== undefined && field.maxWidth !== null) {
        if (!Number.isInteger(field.maxWidth) || field.maxWidth <= 0) {
          throw badRequest(`${path}.maxWidth must be a positive integer (pixels)`);
        }
      }
      if (field.align !== undefined && field.align !== null && field.align !== '') {
        if (field.align !== 'left' && field.align !== 'center' && field.align !== 'right') {
          throw badRequest(`${path}.align must be one of left, center, right`);
        }
      }
      for (const bad of ['required', 'apiColumn', 'prefill', 'mask', 'options',
                         'optionsFrom', 'readonly', 'requiredWhen', 'urlParam',
                         'height']) {
        const v = field[bad];
        if (v !== undefined && v !== null && v !== false && v !== '') {
          throw badRequest(`${path}.${bad} is not allowed on type "content" (display-only field)`);
        }
      }
    }

    // urlParam (X2): staff-declared URL prefill param. Top-level value-carrying
    // fields only (repeater rows cannot be addressed by one param; embeds have
    // no value — rejected in the embed block above). Unique form-wide, safe
    // token shape, and never one of the reserved route/renderer params.
    if (field.urlParam !== undefined && field.urlParam !== null && field.urlParam !== '') {
      if (!topLevelField) {
        throw badRequest(`${path}.urlParam is not supported inside repeaters`);
      }
      if (typeof field.urlParam !== 'string' || !URL_PARAM_RE.test(field.urlParam)) {
        throw badRequest(`${path}.urlParam must match ^[a-zA-Z0-9_-]{1,50}$`);
      }
      if (URL_PARAM_RESERVED.has(field.urlParam)) {
        throw badRequest(`${path}.urlParam "${field.urlParam}" is reserved (route/renderer parameter)`);
      }
      if (urlParamNames.has(field.urlParam)) {
        throw badRequest(`${path}.urlParam "${field.urlParam}" is declared on more than one field`);
      }
      urlParamNames.add(field.urlParam);
    }

    // options present iff type is select/radio/checkgroup
    const wantsOptions = OPTIONS_TYPES.has(field.type);
    const hasOptions   = field.options !== undefined && field.options !== null;
    if (wantsOptions) {
      if (!Array.isArray(field.options) || field.options.length === 0) {
        throw badRequest(`${path}.options must be a non-empty array for type "${field.type}"`);
      }
    } else if (hasOptions) {
      throw badRequest(`${path}.options is not allowed for type "${field.type}"`);
    }

    // choice-grid columns (2.5A A5; radio added later): integer 1–3, on
    // checkgroup and radio only. Both render a choice list; radio opts into
    // the same grid via the .yc-radio-grid modifier.
    if (field.columns !== undefined && field.columns !== null) {
      if (field.type !== 'checkgroup' && field.type !== 'radio') {
        throw badRequest(`${path}.columns is only allowed on type "checkgroup" or "radio"`);
      }
      if (!Number.isInteger(field.columns) || field.columns < 1 || field.columns > 3) {
        throw badRequest(`${path}.columns must be an integer between 1 and 3`);
      }
    }

    // display (2026-12-02, the feedback survey's 1–5 rating): "stars" draws a
    // radio as one row of stars — one per option, filled up to the choice.
    // Presentation only: the same radio inputs, so collect(), validation,
    // conditions, auto-advance, the review page and the PDF see a plain
    // radio (option labels still print). Never part of fieldSignature.
    // "stars" is the only value — anything else is refused, not ignored (the
    // layout-typo rule). One row, so `columns` is refused beside it; and a
    // star row past 10 stops reading as a rating.
    if (field.display !== undefined && field.display !== null) {
      if (field.type !== 'radio') {
        throw badRequest(`${path}.display is only allowed on type "radio"`);
      }
      if (field.display !== 'stars') {
        throw badRequest(`${path}.display "${field.display}" is not supported — the only display is "stars" (omit the key for the default radio list)`);
      }
      if (field.columns !== undefined && field.columns !== null) {
        throw badRequest(`${path}: display "stars" draws a single row — remove columns`);
      }
      if (Array.isArray(field.options) && field.options.length > 10) {
        throw badRequest(`${path}: display "stars" takes at most 10 options`);
      }
    }

    // prefix / suffix (D4 A1): display-only input adornments ("$", "%",
    // "/mo"). number and text only — the renderer styles exactly those two,
    // and an accepted-but-unrendered key would be the silent no-op this
    // validator rejects on principle (the layout-typo precedent). Short cap:
    // an adornment longer than a unit string is a label wearing the wrong
    // hat. Never part of fieldSignature (name+type only) — publishing one
    // cannot bump schema_version, which is load-bearing while live drafts
    // exist.
    for (const adornKey of ['prefix', 'suffix']) {
      const av = field[adornKey];
      if (av !== undefined && av !== null && av !== '') {
        if (field.type !== 'number' && field.type !== 'text') {
          throw badRequest(`${path}.${adornKey} is only allowed on type "number" or "text"`);
        }
        if (typeof av !== 'string') {
          throw badRequest(`${path}.${adornKey} must be a string`);
        }
        if (av.length > 12) {
          throw badRequest(`${path}.${adornKey} must be at most 12 characters`);
        }
      }
    }

    // min / max (D4 A3): numeric bounds, number fields only, min <= max.
    // Tightened from silently-carried to validated: the renderer now
    // ENFORCES these (native attribute + blur/gate `number` rule), so a
    // typo'd bound must fail at publish, not misvalidate live. Verified
    // against every stored definition AND draft_definition (2026-09-06):
    // no non-number field carries either key, so nothing republishable
    // breaks.
    for (const boundKey of ['min', 'max']) {
      const bv = field[boundKey];
      if (bv !== undefined && bv !== null) {
        if (field.type !== 'number') {
          throw badRequest(`${path}.${boundKey} is only allowed on type "number"`);
        }
        if (typeof bv !== 'number' || !Number.isFinite(bv)) {
          throw badRequest(`${path}.${boundKey} must be a finite number`);
        }
      }
    }
    if (field.min != null && field.max != null && field.min > field.max) {
      throw badRequest(`${path}.min must be <= ${path}.max`);
    }

    // pattern, if present, must compile
    if (field.pattern !== undefined && field.pattern !== null && field.pattern !== '') {
      if (typeof field.pattern !== 'string') {
        throw badRequest(`${path}.pattern must be a string`);
      }
      try { new RegExp(field.pattern); }
      catch (e) { throw badRequest(`${path}.pattern is not a valid regular expression: ${e.message}`); }
    }

    // $load prefill (2.5A A1): grammar-checked here; non-$load prefill stays a
    // free-form resolver expression (unchanged).
    if (typeof field.prefill === 'string' && field.prefill.startsWith('$load')) {
      if (!LOAD_PREFILL_RE.test(field.prefill)) {
        throw badRequest(`${path}.prefill "${field.prefill}" is not a valid $load expression `
          + `(grammar: $load ( '.' key | '[' field '=' value ']' )+ — literal filter values only)`);
      }
    }

    // requiredMessage, if present, must be a string (rendered as the error text).
    if (field.requiredMessage !== undefined && field.requiredMessage !== null
        && typeof field.requiredMessage !== 'string') {
      throw badRequest(`${path}.requiredMessage must be a string`);
    }

    // apiColumn (2.5B B3): a plain non-empty string (both directions,
    // unchanged), or { load?, save? } — each a non-empty string, at least one
    // present. One column per direction; multi-column writes and value
    // transforms stay hooks.
    if (field.apiColumn !== undefined && field.apiColumn !== null) {
      const ac = field.apiColumn;
      if (typeof ac === 'string') {
        if (!ac) throw badRequest(`${path}.apiColumn must not be an empty string`);
        hasSaveColumn = true;
      } else if (typeof ac === 'object' && !Array.isArray(ac)) {
        const hasLoad = ac.load !== undefined && ac.load !== null;
        const hasSave = ac.save !== undefined && ac.save !== null;
        if (!hasLoad && !hasSave) {
          throw badRequest(`${path}.apiColumn object must have at least one of "load", "save"`);
        }
        if (hasLoad && (typeof ac.load !== 'string' || !ac.load)) {
          throw badRequest(`${path}.apiColumn.load must be a non-empty string`);
        }
        if (hasSave && (typeof ac.save !== 'string' || !ac.save)) {
          throw badRequest(`${path}.apiColumn.save must be a non-empty string`);
        }
        if (hasSave) hasSaveColumn = true;
      } else {
        throw badRequest(`${path}.apiColumn must be a string or a { load, save } object`);
      }
    }

    // optionsFrom (2.5B B1): dynamic select options. select only; source is a
    // whitelisted prefix (firmData.* dot path, or a $load expression sharing
    // the §5.1 grammar); "value" names the item key holding the option value;
    // optional "label" / "groupBy" name item keys; optional "groupLabels"
    // maps raw groupBy values to display text. Static `options` remain
    // REQUIRED (rule above) — they are the guaranteed fallback when the
    // source is unreachable at render time.
    if (field.optionsFrom !== undefined && field.optionsFrom !== null) {
      const of = field.optionsFrom;
      if (field.type !== 'select') {
        throw badRequest(`${path}.optionsFrom is only allowed on type "select"`);
      }
      if (typeof of !== 'object' || Array.isArray(of)) {
        throw badRequest(`${path}.optionsFrom must be an object`);
      }
      if (typeof of.source !== 'string'
          || !(FIRMDATA_SOURCE_RE.test(of.source) || LOAD_PREFILL_RE.test(of.source))) {
        throw badRequest(`${path}.optionsFrom.source "${of.source}" must be a firmData.* dot path or a $load expression`);
      }
      if (typeof of.value !== 'string' || !of.value) {
        throw badRequest(`${path}.optionsFrom.value is required (the item key holding the option value)`);
      }
      if (of.label !== undefined && of.label !== null && (typeof of.label !== 'string' || !of.label)) {
        throw badRequest(`${path}.optionsFrom.label must be a non-empty string when present`);
      }
      if (of.groupBy !== undefined && of.groupBy !== null && (typeof of.groupBy !== 'string' || !of.groupBy)) {
        throw badRequest(`${path}.optionsFrom.groupBy must be a non-empty string when present`);
      }
      if (of.groupLabels !== undefined && of.groupLabels !== null) {
        if (typeof of.groupLabels !== 'object' || Array.isArray(of.groupLabels)) {
          throw badRequest(`${path}.optionsFrom.groupLabels must be an object mapping group values to labels`);
        }
        for (const k of Object.keys(of.groupLabels)) {
          if (typeof of.groupLabels[k] !== 'string') {
            throw badRequest(`${path}.optionsFrom.groupLabels["${k}"] must be a string`);
          }
        }
      }
    }

    noteShowWhen(field.showWhen, path);
    noteShowWhenAny(field.showWhenAny, path);
    // requiredWhen (2.5A A2): same normalized-condition shape; array = AND.
    // Deliberately NOT extended with an "any" form in this amendment —
    // conditional-required OR has no caller yet and every unused key is a
    // future migration.
    noteConditionSlot(field.requiredWhen, path, 'requiredWhen');
  };

  // One section's validation — shared verbatim by sections mode and every
  // 2.6 container (tab panels, sticky regions). sPath carries the container
  // prefix so rejections still name the offending path exactly.
  const validateSection = (section, sPath) => {
    if (!section || typeof section !== 'object' || Array.isArray(section)) {
      throw badRequest(`${sPath} must be an object`);
    }

    const isRepeater = Object.prototype.hasOwnProperty.call(section, 'repeater');
    const hasRows    = Object.prototype.hasOwnProperty.call(section, 'rows');

    // XOR: a section is standard (rows) or a repeater (repeater + fields), never both/neither.
    if (isRepeater && hasRows) {
      throw badRequest(`${sPath} has both "repeater" and "rows"; a section must be one or the other`);
    }
    if (!isRepeater && !hasRows) {
      throw badRequest(`${sPath} must have "rows" (standard) or "repeater" + "fields"`);
    }

    if (isRepeater) {
      if (typeof section.repeater !== 'string' || !FIELD_NAME_RE.test(section.repeater)) {
        throw badRequest(`${sPath}.repeater "${section.repeater}" is invalid (must match ^[a-zA-Z0-9_]{1,50}$)`);
      }
      // Repeater keys live in the top-level data namespace (collect() writes
      // data[repeater] beside data[fieldName]) — enforce uniqueness there too.
      if (topLevel.has(section.repeater)) {
        throw badRequest(`${sPath}.repeater "${section.repeater}" collides with a top-level field or repeater name`);
      }
      topLevel.add(section.repeater);
      if (!Array.isArray(section.fields) || section.fields.length === 0) {
        throw badRequest(`${sPath} (repeater) requires a non-empty "fields" array`);
      }
      const repScope = new Set();
      section.fields.forEach((f, k) => {
        validateField(f, `${sPath}.fields[${k}]`, { topLevelField: false, repScope });
      });
    } else {
      if (!Array.isArray(section.rows)) {
        throw badRequest(`${sPath}.rows must be an array`);
      }
      section.rows.forEach((row, j) => {
        const rPath = `${sPath}.rows[${j}]`;
        if (!row || typeof row !== 'object' || Array.isArray(row) || !Array.isArray(row.fields)) {
          throw badRequest(`${rPath} must be an object with a "fields" array`);
        }
        noteShowWhen(row.showWhen, rPath);
        noteShowWhenAny(row.showWhenAny, rPath);
        row.fields.forEach((f, k) => {
          validateField(f, `${rPath}.fields[${k}]`, { topLevelField: true });
        });
      });
    }

    noteShowWhen(section.showWhen, sPath);
    noteShowWhenAny(section.showWhenAny, sPath);

    // X6b chapters: presentation-only grouping for card layout. Sticky-down —
    // a declaration starts a chapter that runs until the next one. Type-gated
    // here so a typo fails at publish, not silently at render; NEVER part of
    // fieldSignature (a chapter edit must not bump schema_version and warn
    // every in-flight draft). Old renderers ignore the key; projectDefinition
    // (extFormService) forwards it externally.
    if (section.chapter !== undefined &&
        (typeof section.chapter !== 'string' || !section.chapter.trim())) {
      throw badRequest(`${sPath}.chapter must be a non-empty string when present`);
    }
  };

  if (hasTabs) {
    // tabs (2.6, contract §4.5): non-empty array; each tab is EXACTLY
    // { label, sections } — unknown keys rejected (a typo'd "showWhen" on a
    // tab must fail loudly, not silently do nothing); label non-empty ≤ 60;
    // sections non-empty. Sticky regions: optional section arrays (empty
    // tolerated — the builder never serializes empties, but a hand-written
    // empty array is harmless).
    if (!Array.isArray(def.tabs) || def.tabs.length === 0) {
      throw badRequest('tabs must be a non-empty array');
    }
    def.tabs.forEach((tab, i) => {
      const tPath = `tabs[${i}]`;
      if (!tab || typeof tab !== 'object' || Array.isArray(tab)) {
        throw badRequest(`${tPath} must be an object`);
      }
      for (const k of Object.keys(tab)) {
        if (k !== 'label' && k !== 'sections') {
          throw badRequest(`${tPath} has unknown key "${k}" (a tab is exactly { label, sections })`);
        }
      }
      if (typeof tab.label !== 'string' || !tab.label) {
        throw badRequest(`${tPath}.label must be a non-empty string`);
      }
      if (tab.label.length > 60) {
        throw badRequest(`${tPath}.label must be at most 60 characters`);
      }
      if (!Array.isArray(tab.sections) || tab.sections.length === 0) {
        throw badRequest(`${tPath}.sections must be a non-empty array`);
      }
      tab.sections.forEach((s, j) => validateSection(s, `${tPath}.sections[${j}]`));
    });
    for (const k of ['stickyTop', 'stickyBottom']) {
      if (def[k] === undefined || def[k] === null) continue;
      if (!Array.isArray(def[k])) {
        throw badRequest(`${k} must be an array of sections`);
      }
      def[k].forEach((s, i) => validateSection(s, `${k}[${i}]`));
    }
  } else {
    def.sections.forEach((section, i) => validateSection(section, `sections[${i}]`));
  }

  // Second pass A: repeater field names must be distinct from every top-level
  // name (incl. repeater keys) — deferred so section order doesn't matter.
  for (const ref of repFieldRefs) {
    if (topLevel.has(ref.name)) {
      throw badRequest(`repeater field name "${ref.name}" (${ref.path}) collides with a top-level field or repeater name`);
    }
  }

  // external.postSubmit.redirectWhen (2026-12-02, the feedback-survey port):
  // the conditional redirect's condition joins pass B below, so it gets the
  // SAME target rules as every showWhen — an existing top-level field, never
  // an embed or content block, includes → checkgroup. Noted here because the
  // external block (shape, exact keys, the redirect pairing) is validated
  // further down, after pass B has run; guard only enough not to trip on a
  // malformed external/postSubmit, which that block then rejects properly.
  {
    const ext = def.external;
    const ps  = (ext && typeof ext === 'object' && !Array.isArray(ext)) ? ext.postSubmit : null;
    if (ps && typeof ps === 'object' && !Array.isArray(ps)) {
      noteConditionSlot(ps.redirectWhen, 'external.postSubmit', 'redirectWhen');
    }
  }

  // Second pass B: every condition's field must reference an existing TOP-LEVEL
  // field; the includes op additionally requires a checkgroup target.
  for (const ref of condRefs) {
    if (!topLevel.has(ref.field) || !(ref.field in topLevelTypes)) {
      throw badRequest(`${ref.path}.${ref.key}.field "${ref.field}" does not reference an existing top-level field`);
    }
    if (topLevelTypes[ref.field] === 'embed') {
      throw badRequest(`${ref.path}.${ref.key}.field "${ref.field}" targets an embed — embeds have no value and cannot be condition targets`);
    }
    if (topLevelTypes[ref.field] === 'content') {
      throw badRequest(`${ref.path}.${ref.key}.field "${ref.field}" targets a content field — content fields have no value and cannot be condition targets`);
    }
    if (ref.op === 'includes' && topLevelTypes[ref.field] !== 'checkgroup') {
      throw badRequest(`${ref.path}.${ref.key}: op "includes" requires the target field "${ref.field}" to be a checkgroup`);
    }
  }

  // onSubmit.patch requires at least one field with a SAVE-direction apiColumn
  // (a plain string, or an object carrying "save" — 2.5B B3): a load-only
  // column contributes nothing to the PATCH whitelist.
  if (def.onSubmit && def.onSubmit.patch && !hasSaveColumn) {
    throw badRequest('onSubmit.patch is set but no field declares a save-direction apiColumn');
  }

  // onSubmit.pdf (X5.1) — "archive this submission as a PDF". A BOOLEAN, not
  // a config object: the flag only travels to the dispatched workflows as
  // `make_pdf`, and every decision about the PDF (what it contains, where it
  // files, what it is called) belongs to render_submission_pdf's step config,
  // where a workflow author can see and change it. Putting placement or
  // filename options here would split that config across two editors.
  // Dispatchers inject `make_pdf` unconditionally (true OR false) so a gate
  // step reads a defined variable rather than distinguishing "off" from
  // "workflow started some other way".
  if (def.onSubmit && def.onSubmit.pdf !== undefined && def.onSubmit.pdf !== null
      && typeof def.onSubmit.pdf !== 'boolean') {
    throw badRequest('onSubmit.pdf must be true or false');
  }

  // onSubmit.workflow / onSubmit.workflows (X3.4, Fred-ratified 2026-08-13):
  // multiple workflows per submission — the shared notify workflow (wf 40)
  // stays a per-form ENTRY (its notify_to/labels/title_field config rides
  // that entry's initData; the workflow itself has no defaults), and a
  // form-specific workflow rides beside it. `workflows` is the list form
  // (1–3 entries); the legacy singular `workflow` stays valid so every
  // stored definition round-trips byte-identically; carrying both is
  // rejected (which fires first would be invisible config). Dispatchers —
  // yc-forms save() step 5 internally, api.ext.forms submit externally —
  // fire every entry with the same assembly: field values as base, that
  // ENTRY's initData overriding, system fields (and `_values` externally)
  // always winning. This block also (first-time) validates the legacy
  // shape: both live definitions carry integer ids, and a stored id of 0 —
  // the builder's transient default — was always dead config; failing it at
  // save with a message beats dispatching /workflows/0/start into a log.
  const wfEntryShape = (w, path) => {
    if (!w || typeof w !== 'object' || Array.isArray(w)) {
      throw badRequest(`${path} must be an object`);
    }
    const idn = Number(w.id);
    if (!Number.isInteger(idn) || idn <= 0) {
      throw badRequest(`${path}.id must be a positive integer workflow id`);
    }
    if (w.initData !== undefined && w.initData !== null &&
        (typeof w.initData !== 'object' || Array.isArray(w.initData))) {
      throw badRequest(`${path}.initData must be a JSON object`);
    }
  };
  if (def.onSubmit && def.onSubmit.workflow !== undefined && def.onSubmit.workflow !== null) {
    wfEntryShape(def.onSubmit.workflow, 'onSubmit.workflow');
  }
  if (def.onSubmit && def.onSubmit.workflows !== undefined && def.onSubmit.workflows !== null) {
    if (def.onSubmit.workflow) {
      throw badRequest('onSubmit.workflow and onSubmit.workflows are mutually exclusive — use the workflows list');
    }
    if (!Array.isArray(def.onSubmit.workflows) || def.onSubmit.workflows.length === 0) {
      throw badRequest('onSubmit.workflows must be a non-empty array');
    }
    if (def.onSubmit.workflows.length > 3) {
      throw badRequest('onSubmit.workflows allows at most 3 workflows');
    }
    def.onSubmit.workflows.forEach((w, i) => wfEntryShape(w, `onSubmit.workflows[${i}]`));
  }

  // derive (2.5B B2): top-level array of { target, from, op, n? } rules.
  // Fixed verb set; target/from reference existing TOP-LEVEL fields; one rule
  // per target (deterministic — last-write-wins is a footgun, reject it).
  if (def.derive !== undefined && def.derive !== null) {
    if (!Array.isArray(def.derive) || def.derive.length === 0) {
      throw badRequest('derive must be a non-empty array of rules');
    }
    const deriveTargets = new Set();
    def.derive.forEach((r, i) => {
      const dPath = `derive[${i}]`;
      if (!r || typeof r !== 'object' || Array.isArray(r)) {
        throw badRequest(`${dPath} must be an object`);
      }
      if (!DERIVE_OPS.has(r.op)) {
        throw badRequest(`${dPath}.op "${r.op}" is not one of addDays, dateFromDatetime`);
      }
      if (typeof r.target !== 'string' || !(r.target in topLevelTypes)) {
        throw badRequest(`${dPath}.target "${r.target}" does not reference an existing top-level field`);
      }
      if (typeof r.from !== 'string' || !(r.from in topLevelTypes)) {
        throw badRequest(`${dPath}.from "${r.from}" does not reference an existing top-level field`);
      }
      if (r.target === r.from) {
        throw badRequest(`${dPath}: target and from must be different fields`);
      }
      if (topLevelTypes[r.target] === 'embed' || topLevelTypes[r.from] === 'embed') {
        throw badRequest(`${dPath}: derive cannot reference an embed field (embeds have no value)`);
      }
      if (topLevelTypes[r.target] === 'content' || topLevelTypes[r.from] === 'content') {
        throw badRequest(`${dPath}: derive cannot reference a content field (content fields have no value)`);
      }
      if (deriveTargets.has(r.target)) {
        throw badRequest(`${dPath}: duplicate derive target "${r.target}"`);
      }
      deriveTargets.add(r.target);
      // n: required integer for addDays (an offset of 0 is legal but must be
      // explicit); optional integer for dateFromDatetime (absent = pure
      // date-part extraction).
      if (r.op === 'addDays') {
        if (!Number.isInteger(r.n)) throw badRequest(`${dPath}.n must be an integer (days offset) for addDays`);
      } else if (r.n !== undefined && r.n !== null && !Number.isInteger(r.n)) {
        throw badRequest(`${dPath}.n must be an integer when present`);
      }
    });
  }

  // css (2.5B B4): free-form string, injected via textContent only.
  // INTERNAL-ONLY pending the portal security review (contract §9).
  if (def.css !== undefined && def.css !== null && typeof def.css !== 'string') {
    throw badRequest('css must be a string');
  }

  // hooks, if set, must be a safe file-name token. Since 2.6 the repo-hook
  // boundary is SHARED code; per-form logic defaults to `code` below.
  if (def.hooks !== undefined && def.hooks !== null) {
    if (typeof def.hooks !== 'string' || !HOOKS_RE.test(def.hooks)) {
      throw badRequest('hooks must match ^[a-zA-Z0-9_-]{1,50}$');
    }
  }

  // code (2.6 addendum): per-form JavaScript stored in the definition,
  // executed by the renderer on INTERNAL surfaces only (contract §8
  // reformulated invariant; never in preview; the future external route must
  // REFUSE templates carrying it). Syntax-checked by PARSING — new Function
  // compiles the body without ever calling it — so a typo fails at save with
  // the parse message instead of dying silently in a colleague's browser.
  if (def.code !== undefined && def.code !== null) {
    if (typeof def.code !== 'string') {
      throw badRequest('code must be a string');
    }
    if (def.code.length > 32768) {
      throw badRequest('code must be at most 32768 characters');
    }
    try { new Function(def.code); }
    catch (e) { throw badRequest(`code has a syntax error: ${e.message}`); }
  }
  if (def.code && def.hooks) {
    throw badRequest('code and hooks are mutually exclusive — a form uses DB-stored code OR a repo hook file, not both');
  }

  // external (X1, EXTERNAL_FORMS_DESIGN §6): per-template badLink mode for the
  // external render/submit routes. Exact-key enforced (the tabs precedent — a
  // typo'd "badlink" silently falling back to the reject default would be
  // invisible until a client hits it). Validated whenever present, regardless
  // of the row's visibility: the definition is content and must be well-formed
  // either way (validateDefinition never sees the row).
  if (def.external !== undefined && def.external !== null) {
    if (typeof def.external !== 'object' || Array.isArray(def.external)) {
      throw badRequest('external must be an object');
    }
    for (const k of Object.keys(def.external)) {
      if (k !== 'badLink' && k !== 'postSubmit' && k !== 'appearance' && k !== 'serverDrafts') {
        throw badRequest(`external has unknown key "${k}" (allowed: badLink, postSubmit, appearance, serverDrafts)`);
      }
    }
    if (def.external.badLink !== undefined && !BADLINK_MODES.has(def.external.badLink)) {
      throw badRequest('external.badLink must be "reject" or "degrade"');
    }
    // serverDrafts (D1, Fred-ratified 2026-09-04): opt in to SERVER-SIDE
    // draft persistence on the external surface. Absent/false keeps today's
    // localStorage-only behavior (EXTERNAL_FORMS_DESIGN §5.3 item 8), so no
    // existing template changes — `intake` in particular is untouched and
    // test-locked that way. Strictly boolean: a truthy string here would be a
    // silent opt-in to persisting a client's typed answers server-side, which
    // is a decision that must be made deliberately per form. Server drafts
    // are LINKED-ONLY (a resolved case_id is the draft identity); the routes
    // enforce that, not this validator. Never part of fieldSignature —
    // flipping it does not bump schema_version.
    if (def.external.serverDrafts !== undefined && typeof def.external.serverDrafts !== 'boolean') {
      throw badRequest('external.serverDrafts must be a boolean');
    }
    // postSubmit (X3, Fred-ratified 2026-08-12): the external renderer's
    // terminal state after a successful submit — a thank-you panel replacing
    // the "toast + form stays editable" default, which is right for staff
    // iteration and wrong for a one-shot public intake. Exact-key enforced
    // like badLink. `message` is rendered via textContent only (renderer);
    // `edit` shows a button returning to the filled form; `new` shows a
    // button reloading the page (same URL → same credential/urlParam
    // prefill). Absent = today's behavior, so every existing template is
    // untouched. Internal rendering ignores the whole `external` object.
    //
    // redirect / redirectBack (X3.3, Fred-ratified 2026-08-13): navigate
    // after submit instead of showing the panel — the landing-pages system
    // (/p/:slug) is the intended target, composition over chrome-in-forms.
    // When `redirect` is set, message/edit/new are IGNORED by the renderer.
    // Shape: a same-origin path ("/p/thanks") or an absolute https:// URL.
    // The template is SU-published content, so the URL itself is trusted
    // authorship — but `redirectBack` appends the submitter's current form
    // URL as ?b=… and that URL CARRIES THE CASE CREDENTIAL, so redirectBack
    // is refused unless the redirect is a same-origin path: the bearer link
    // must never ride to an off-origin target's logs/analytics. (`b` is
    // reserved in URL_PARAM_RESERVED for the same reason a form can itself
    // be a redirect target.) Enforced here AND re-guarded in the renderer.
    //
    // redirectWhen (2026-12-02, the feedback-survey port — Jotform's
    // "redirect to Google only when the client says yes"): a condition, or an
    // array = AND, in exactly the showWhen shape, evaluated by the renderer
    // over the submitted values (collect()). Match → redirect; no match → the
    // panel, so message/edit/new DO apply when redirectWhen is set (they are
    // the non-matching branch). Requires `redirect` — it only ever decides
    // WHEN the redirect fires. Condition targets are checked in pass B above.
    if (def.external.postSubmit !== undefined && def.external.postSubmit !== null) {
      const ps = def.external.postSubmit;
      if (typeof ps !== 'object' || Array.isArray(ps)) {
        throw badRequest('external.postSubmit must be an object');
      }
      for (const k of Object.keys(ps)) {
        if (k !== 'message' && k !== 'edit' && k !== 'new' && k !== 'redirect' && k !== 'redirectBack'
            && k !== 'redirectWhen') {
          throw badRequest(`external.postSubmit has unknown key "${k}" (allowed: message, edit, new, redirect, redirectBack, redirectWhen)`);
        }
      }
      if (ps.message !== undefined && (typeof ps.message !== 'string' || ps.message.length > 2000)) {
        throw badRequest('external.postSubmit.message must be a string of at most 2000 characters');
      }
      if (ps.edit !== undefined && typeof ps.edit !== 'boolean') {
        throw badRequest('external.postSubmit.edit must be a boolean');
      }
      if (ps.new !== undefined && typeof ps.new !== 'boolean') {
        throw badRequest('external.postSubmit.new must be a boolean');
      }
      if (ps.redirect !== undefined) {
        if (typeof ps.redirect !== 'string' || !ps.redirect || ps.redirect.length > 2000) {
          throw badRequest('external.postSubmit.redirect must be a non-empty string of at most 2000 characters');
        }
        const r = ps.redirect;
        // Same-origin path: leading "/", not scheme-relative ("//evil"), no
        // backslash (browsers fold "\" into "/" in special schemes — a
        // "/\evil.test" path would escape the origin).
        const isPath = r.charAt(0) === '/' && r.charAt(1) !== '/' && !r.includes('\\');
        let isHttps = false;
        if (!isPath) {
          try { isHttps = new URL(r).protocol === 'https:'; } catch (_) { isHttps = false; }
        }
        if (!isPath && !isHttps) {
          throw badRequest('external.postSubmit.redirect must be a same-origin path ("/…") or an absolute https:// URL');
        }
      }
      if (ps.redirectBack !== undefined && typeof ps.redirectBack !== 'boolean') {
        throw badRequest('external.postSubmit.redirectBack must be a boolean');
      }
      if (ps.redirectWhen !== undefined && ps.redirectWhen !== null
          && (typeof ps.redirect !== 'string' || !ps.redirect)) {
        throw badRequest('external.postSubmit.redirectWhen requires redirect — it only decides WHEN the redirect fires');
      }
      if (ps.redirectBack === true) {
        const r = ps.redirect;
        if (typeof r !== 'string' || r.charAt(0) !== '/' || r.charAt(1) === '/' || r.includes('\\')) {
          throw badRequest('external.postSubmit.redirectBack requires redirect to be a same-origin path — the appended back-link carries the case credential and must never leave this origin');
        }
      }
    }

    // appearance (2026-08-16 — ref/EXTERNAL_CODE_CSS_DECISION.md §Q1): the
    // EXTERNAL-SAFE per-form styling channel — scoped CSS custom property
    // VALUES, never CSS text. Free-form `css` stays refused externally (§4);
    // this is the sanctioned alternative. Exact-key enforced like badLink /
    // postSubmit; every value must be a strict hex color (HEX_COLOR_RE) —
    // hex is inert: no url() beacons, no selectors, no @import, nothing that
    // can make a visitor's browser talk to a third party. The renderer
    // re-guards with the same regex before setProperty (belt and
    // suspenders, the content-src precedent). NOT in scanExternalRefusals —
    // being servable externally is its entire point. Ignored by internal
    // rendering; never part of fieldSignature (publishing a color change
    // never bumps schema_version). Authoring is NOT form_dev-gated — safe
    // styling for all staff is the payoff of the design.
    if (def.external.appearance !== undefined && def.external.appearance !== null) {
      const ap = def.external.appearance;
      if (typeof ap !== 'object' || Array.isArray(ap)) {
        throw badRequest('external.appearance must be an object');
      }
      for (const k of Object.keys(ap)) {
        if (!APPEARANCE_KEYS.includes(k)) {
          throw badRequest(`external.appearance has unknown key "${k}" (allowed: ${APPEARANCE_KEYS.join(', ')})`);
        }
        if (typeof ap[k] !== 'string' || !HEX_COLOR_RE.test(ap[k])) {
          throw badRequest(`external.appearance.${k} must be a hex color (#rgb, #rgba, #rrggbb, or #rrggbbaa)`);
        }
      }
    }
  }
}


/**
 * Every section list a definition carries, in canonical order. Sections mode:
 * [def.sections]. Tabs mode (2.6): stickyTop, each tab's sections, then
 * stickyBottom. Order is irrelevant to the sorted signature but canonical
 * anyway for any future consumer.
 */
function allSectionLists(def) {
  if (!def) return [];
  if (Array.isArray(def.tabs)) {
    const lists = [];
    if (Array.isArray(def.stickyTop)) lists.push(def.stickyTop);
    for (const t of def.tabs) if (t && Array.isArray(t.sections)) lists.push(t.sections);
    if (Array.isArray(def.stickyBottom)) lists.push(def.stickyBottom);
    return lists;
  }
  return Array.isArray(def.sections) ? [def.sections] : [];
}

/**
 * Field-set signature: sorted list of (name, type) across all fields including
 * repeater fields, across ALL containers (2.6: tabs + sticky regions too —
 * without this a tabbed definition would hash to the empty signature and the
 * publish bump decision would break). Used by publish to decide whether
 * schema_version bumps. A rename shows up as remove+add and therefore changes
 * the signature. (§6)
 *
 * embed fields are EXCLUDED (2.6): they carry no data, so adding or removing
 * one is a layout change like a label edit — bumping schema_version for it
 * would raise spurious draft-recovery version warnings. content fields are
 * excluded for the same reason (§Q — same display-only class).
 */
function fieldSignature(def) {
  const parts = [];
  for (const sections of allSectionLists(def)) {
    for (const section of sections) {
      if (section && Object.prototype.hasOwnProperty.call(section, 'repeater')) {
        for (const f of section.fields || []) parts.push(`${f.name}\u0000${f.type}`);
      } else if (section) {
        for (const row of section.rows || []) {
          for (const f of (row && row.fields) || []) {
            if (f && (f.type === 'embed' || f.type === 'content')) continue;   // display-only (2.6 / §Q)
            parts.push(`${f.name}\u0000${f.type}`);
          }
        }
      }
    }
  }
  return parts.sort().join('|');
}

/**
 * ADVISORY scanner (2026-08-16 reversal — ref/EXTERNAL_CODE_CSS_DECISION.md;
 * historically the §4 refusal scan, name kept to limit churn): lists the
 * keys that EXECUTE OR EMBED in clients' browsers when this definition is
 * served externally — `code`, `css`, `hooks` (present as non-empty strings)
 * and any `type:"embed"` field in any container (sections | tabs + sticky
 * regions, standard rows and repeaters alike). Returns the list of reasons
 * (empty array = nothing executes). null/undefined definitions scan clean.
 *
 * NOTHING REFUSES ON THIS SCAN ANY MORE. Consumers are informational only:
 * publishTemplate's external_executes notice and the builder's standing
 * badge / expose-confirm warning (client-side mirror). The authoring gate
 * (form_dev, this file) and the exposure warnings are the controls now.
 */
function scanExternalRefusals(def) {
  const refused = [];
  if (!def || typeof def !== 'object') return refused;
  for (const k of ['code', 'css', 'hooks']) {
    const v = def[k];
    if (v != null && v !== '') refused.push(k);   // `hooks: null` (the §3 example) scans clean
  }
  for (const sections of allSectionLists(def)) {
    for (const section of sections || []) {
      if (!section || typeof section !== 'object') continue;
      const fieldLists = Object.prototype.hasOwnProperty.call(section, 'repeater')
        ? [section.fields || []]
        : (section.rows || []).map((r) => (r && r.fields) || []);
      for (const fields of fieldLists) {
        for (const f of fields) {
          if (f && f.type === 'embed') refused.push(`embed field "${f.name}"`);
        }
      }
    }
  }
  return refused;
}

// ─────────────────────────────────────────────────────────────────────────────
// FORM-DEV AUTHORING GATE (2026-08-16 — ref/EXTERNAL_CODE_CSS_DECISION.md §Q5)
// ─────────────────────────────────────────────────────────────────────────────
//
// Top-level `code` / `hooks` / `css` are AUTHORED EXECUTABLE CONTENT: the
// internal renderer runs `code` via new Function, loads `hooks` files, and
// injects `css` into every staff browser that opens the form. Introducing,
// changing, OR removing any of them requires form-developer authorization
// (routes compute { formDev } via lib/auth.formDev.js and pass it here;
// absent authz fails CLOSED). The gate is a DIFF, not a presence check —
// field-only edits on a template that already carries code (e.g. templates
// case_details / 341_notes) stay open to all staff because the builder
// round-trips the existing code byte-identically.
//
// This gate is independent of surface policy: since the 2026-08-16 reversal
// code/css/hooks SERVE externally (the §4 refusal is retired; the builder's
// expose-confirm warns instead) — authorship trust and surface policy are
// independent controls.

const AUTHORED_KEYS = ['code', 'hooks', 'css'];

// Normalize an authored key for comparison: absent / null / '' are all "not
// set" (scanExternalRefusals uses the same presence semantics).
function authoredKeyValue(def, key) {
  const v = def && typeof def === 'object' ? def[key] : undefined;
  return v == null ? '' : String(v);
}

// Which authored keys differ between the incoming and existing definitions?
// (existing = null for create.) Empty array = nothing gated about this write.
function authoredKeyChanges(nextDef, prevDef) {
  return AUTHORED_KEYS.filter(
    (k) => authoredKeyValue(nextDef, k) !== authoredKeyValue(prevDef, k)
  );
}

// Throw the legible 403 unless the caller is a form developer. `action` is a
// short phrase naming what was attempted ("changing", "restoring a version
// that changes", …); `keys` names exactly which authored keys tripped.
function assertFormDev(authz, action, keys) {
  if (authz && authz.formDev === true) return;
  throw formDevRequired(
    `${action} ${keys.join(', ')} requires form-developer authorization ` +
    '(the form_dev role, or IT/superuser). Ask IT to grant it, or have a ' +
    'form developer make this change.'
  );
}


// ─────────────────────────────────────────────────────────────────────────────
// INTERNAL HELPERS
// ─────────────────────────────────────────────────────────────────────────────

async function submissionCount(db, formKey) {
  const [[row]] = await db.query(
    'SELECT COUNT(*) AS c FROM form_submissions WHERE form_key = ?',
    [formKey]
  );
  return Number(row.c);
}

/**
 * Normalize a JSON column read. On MySQL 8 native `json`, mysql2 already returns
 * a parsed object (this is a no-op). Kept as a guard so the service is correct
 * regardless of how the driver/engine surfaces the column (e.g. a MariaDB
 * `longtext`-backed JSON returns a string). null/undefined pass through.
 */
function parseJsonCol(v) {
  return typeof v === 'string' ? JSON.parse(v) : v;
}

async function fetchRow(db, id) {
  const [[row]] = await db.query(
    `SELECT id, form_key, title, link_type, schema_version, visibility,
            definition, draft_definition, published_at, updated_by,
            created_at, updated_at
     FROM form_templates WHERE id = ? LIMIT 1`,
    [id]
  );
  if (!row) return null;
  row.definition = row.definition == null ? null : parseJsonCol(row.definition);
  row.draft_definition = parseJsonCol(row.draft_definition);
  return row;
}


// ─────────────────────────────────────────────────────────────────────────────
// LIST
// ─────────────────────────────────────────────────────────────────────────────

/**
 * List all templates (summary columns only — no definition bodies).
 * @returns {Array<object>}
 */
async function listTemplates(db) {
  const [rows] = await db.query(
    `SELECT id, form_key, title, link_type, schema_version, visibility, published_at, updated_at
     FROM form_templates
     ORDER BY updated_at DESC`
  );
  return rows;
}


// ─────────────────────────────────────────────────────────────────────────────
// GET (full row)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Full row including both definitions. Throws 404 if not found.
 * definition / draft_definition are returned as parsed objects (mysql2).
 */
async function getTemplate(db, id) {
  const row = await fetchRow(db, id);
  if (!row) throw notFound(`Template ${id} not found`);
  return row;
}


// ─────────────────────────────────────────────────────────────────────────────
// CREATE
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Create a template. Validates form_key/link_type/title and structurally
 * validates draft_definition (§7). schema_version starts at 1, definition NULL
 * (never published).
 *
 * @param {object} body  { form_key, title, link_type, draft_definition }
 * @param {number|null} userId
 * @returns {object} the created full row
 */
async function createTemplate(db, body, userId, authz) {
  const { form_key, title, link_type, draft_definition } = body || {};

  if (typeof form_key !== 'string' || !FORM_KEY_RE.test(form_key)) {
    throw badRequest('form_key is required and must match ^[a-z0-9_]{1,50}$');
  }
  if (typeof title !== 'string' || !title.trim()) {
    throw badRequest('title is required');
  }
  if (!LINK_TYPES.has(link_type)) {
    throw badRequest(`link_type must be one of: ${[...LINK_TYPES].join(', ')}`);
  }
  validateDefinition(draft_definition);

  // Form-dev gate: creating a template whose definition already carries
  // authored executable content (fail-closed when authz is absent).
  const authored = authoredKeyChanges(draft_definition, null);
  if (authored.length) assertFormDev(authz, 'creating a template with', authored);

  // Unique form_key (also guarded by the DB unique index; check first for a clean 400).
  const [[existing]] = await db.query(
    'SELECT id FROM form_templates WHERE form_key = ? LIMIT 1',
    [form_key]
  );
  if (existing) throw badRequest(`form_key "${form_key}" already exists`);

  const [result] = await db.query(
    `INSERT INTO form_templates
       (form_key, title, link_type, schema_version, definition, draft_definition, updated_by)
     VALUES (?, ?, ?, 1, NULL, ?, ?)`,
    [form_key, title.trim(), link_type, JSON.stringify(draft_definition), userId]
  );

  return fetchRow(db, result.insertId);
}


// ─────────────────────────────────────────────────────────────────────────────
// UPDATE
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Update title and/or draft_definition (and optionally form_key). A form_key
 * change is rejected unless the template has never been published (definition
 * IS NULL AND published_at IS NULL) and has no submissions (contract §2,
 * tightened: a published template's key is permanent). draft_definition is
 * structurally validated (§7).
 *
 * @param {object} body  { title?, draft_definition?, form_key? }
 * @returns {object} the updated full row
 */
async function updateTemplate(db, id, body, userId, authz) {
  const row = await fetchRow(db, id);
  if (!row) throw notFound(`Template ${id} not found`);

  const sets = [];
  const vals = [];
  const b = body || {};

  if (b.title !== undefined) {
    if (typeof b.title !== 'string' || !b.title.trim()) throw badRequest('title must be a non-empty string');
    sets.push('title = ?');
    vals.push(b.title.trim());
  }

  if (b.draft_definition !== undefined) {
    validateDefinition(b.draft_definition);

    // Form-dev gate: any DIFFERENCE in top-level code/hooks/css vs the
    // current draft (introduce, change, or remove) is a gated act. A save
    // that round-trips them byte-identically — the builder's field-only
    // edit on a code-carrying template — passes for all staff.
    const authored = authoredKeyChanges(b.draft_definition, row.draft_definition);
    if (authored.length) assertFormDev(authz, 'changing', authored);

    sets.push('draft_definition = ?');
    vals.push(JSON.stringify(b.draft_definition));
  }

  if (b.form_key !== undefined && b.form_key !== row.form_key) {
    if (typeof b.form_key !== 'string' || !FORM_KEY_RE.test(b.form_key)) {
      throw badRequest('form_key must match ^[a-z0-9_]{1,50}$');
    }
    // form_key may change ONLY while the template has never been published AND
    // has no submissions. Renaming a published template would silently 404 every
    // render URL (and any Slice-4 external link) that references the old key.
    if (row.definition != null || row.published_at != null) {
      throw badRequest('form_key is immutable once the template has been published');
    }
    if (await submissionCount(db, row.form_key) > 0) {
      throw badRequest(`form_key is immutable: submissions already exist for "${row.form_key}"`);
    }
    const [[clash]] = await db.query(
      'SELECT id FROM form_templates WHERE form_key = ? AND id <> ? LIMIT 1',
      [b.form_key, id]
    );
    if (clash) throw badRequest(`form_key "${b.form_key}" already exists`);
    sets.push('form_key = ?');
    vals.push(b.form_key);
  }

  if (sets.length === 0) {
    throw badRequest('no updatable fields provided (title, draft_definition, form_key)');
  }

  sets.push('updated_by = ?');
  vals.push(userId);
  vals.push(id);

  await db.query(`UPDATE form_templates SET ${sets.join(', ')} WHERE id = ?`, vals);
  return fetchRow(db, id);
}


// ─────────────────────────────────────────────────────────────────────────────
// PUBLISH — contract §6
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Publish: structurally validate the draft, copy draft → published, bump
 * schema_version iff the field-set signature changed, append a version row.
 *
 * JSON is copied column-to-column in SQL (definition = draft_definition) so no
 * parsed object is re-bound to a placeholder.
 *
 * @returns {{ schema_version: number, bumped: boolean }}
 */
async function publishTemplate(db, id, userId) {
  const row = await fetchRow(db, id);
  if (!row) throw notFound(`Template ${id} not found`);

  const draft = row.draft_definition; // parsed object (mysql2)
  validateDefinition(draft);

  // First publish (no published definition yet) is v1 — never a bump.
  const bumped = row.definition != null &&
                 fieldSignature(draft) !== fieldSignature(row.definition);
  const newVersion = bumped ? row.schema_version + 1 : row.schema_version;

  await db.query(
    `UPDATE form_templates
        SET definition = draft_definition,
            schema_version = ?,
            published_at = NOW(),
            updated_by = ?
      WHERE id = ?`,
    [newVersion, userId, id]
  );

  // draft_definition is untouched by the update above, so it still holds the
  // just-published content — copy it into the append-only version row.
  await db.query(
    `INSERT INTO form_template_versions (template_id, schema_version, definition, published_by)
     SELECT id, ?, draft_definition, ? FROM form_templates WHERE id = ?`,
    [newVersion, userId, id]
  );

  // Informational notice (2026-08-16 reversal — was the X1 "refusals"
  // advisory): publishing code/css/hooks/embed onto an externally visible
  // template no longer darkens it — it EXECUTES in clients' browsers. The
  // builder surfaces this with the no-third-party-resources warning so the
  // exposure is always witting. Publish semantics unchanged (publish and
  // visibility stay independent, §3).
  const externalExecutes =
    row.visibility && row.visibility !== 'internal' ? scanExternalRefusals(draft) : [];

  return {
    schema_version: newVersion,
    bumped,
    ...(externalExecutes.length ? { external_executes: externalExecutes } : {}),
  };
}


// ─────────────────────────────────────────────────────────────────────────────
// VISIBILITY — X1 (EXTERNAL_FORMS_DESIGN §3)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Set a template's visibility ('internal' | 'portal' | 'public'). An explicit
 * builder act, separate from publish — policy lives in the COLUMN, the
 * definition is content. Flipping OFF 'internal' is form_dev-gated (who may
 * expose); flipping back to 'internal' is always allowed. The old §4 content
 * refusal is retired (2026-08-16 reversal) — the builder's expose-confirm
 * carries the no-third-party-resources warning instead.
 *
 * A never-published template (definition NULL) may hold any visibility: the
 * external routes serve the published definition only, so it serves nothing
 * until publish — and the X2 per-request scan re-checks at serve time
 * regardless (publish can change the definition after the flip).
 *
 * This is the AUTHED builder surface — the refusal message names the
 * offending keys. The no-oracle rule governs the external routes, not this
 * one.
 *
 * @returns {{ visibility: string }}
 */
async function setVisibility(db, id, visibility, userId, authz) {
  if (!VISIBILITIES.has(visibility)) {
    throw badRequest('visibility must be one of internal, portal, public');
  }
  const row = await fetchRow(db, id);
  if (!row) throw notFound(`Template ${id} not found`);

  if (visibility !== 'internal') {
    // Form-dev gate: who may expose. Flipping BACK to internal is always
    // allowed for all staff: it is the safe direction.
    //
    // 2026-08-16 reversal (ref/EXTERNAL_CODE_CSS_DECISION.md): the §4
    // content refusal that used to follow this gate is GONE — templates
    // carrying code/css/hooks/embed now serve externally. The builder's
    // expose-confirm carries the no-third-party-resources warning instead.
    if (!(authz && authz.formDev === true)) {
      throw formDevRequired(
        `setting visibility "${visibility}" (exposing this form externally) ` +
        'requires form-developer authorization (the form_dev role, or ' +
        'IT/superuser). Ask IT to grant it. Flipping back to "internal" ' +
        'never requires it.'
      );
    }
  }

  await db.query(
    'UPDATE form_templates SET visibility = ?, updated_by = ? WHERE id = ?',
    [visibility, userId, id]
  );
  return { visibility };
}


// ─────────────────────────────────────────────────────────────────────────────
// DELETE
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Delete a template — only if it was NEVER published AND has no submissions.
 * @returns {{ deleted: boolean }}
 */
async function deleteTemplate(db, id) {
  const row = await fetchRow(db, id);
  if (!row) throw notFound(`Template ${id} not found`);

  if (row.definition != null || row.published_at != null) {
    throw badRequest('cannot delete a template that has been published');
  }
  if (await submissionCount(db, row.form_key) > 0) {
    throw badRequest(`cannot delete: submissions exist for "${row.form_key}"`);
  }

  // No version rows exist for a never-published template; clear defensively anyway.
  await db.query('DELETE FROM form_template_versions WHERE template_id = ?', [id]);
  await db.query('DELETE FROM form_templates WHERE id = ?', [id]);

  return { deleted: true };
}


// ─────────────────────────────────────────────────────────────────────────────
// GET PUBLISHED BY KEY — what render.html consumes
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Published projection for a form_key. Returns null when the key is unknown or
 * unpublished (route → 404). definition is a parsed object.
 * @returns {{ title, link_type, schema_version, definition }|null}
 */
async function getPublishedByKey(db, formKey) {
  const [[row]] = await db.query(
    `SELECT title, link_type, schema_version, definition
     FROM form_templates
     WHERE form_key = ? AND definition IS NOT NULL
     LIMIT 1`,
    [formKey]
  );
  if (!row) return null;
  row.definition = parseJsonCol(row.definition);
  return row;
}


// ─────────────────────────────────────────────────────────────────────────────
// VERSION HISTORY (Slice 4) — reads over form_template_versions + restore
// ─────────────────────────────────────────────────────────────────────────────

// Cheap existence check (no definition bodies). 404 if the template is unknown.
async function assertTemplateExists(db, id) {
  const [[row]] = await db.query(
    'SELECT id FROM form_templates WHERE id = ? LIMIT 1', [id]
  );
  if (!row) throw notFound(`Template ${id} not found`);
}

/**
 * List the publish history of a template, newest first. Each entry carries a
 * computed `schema_changed` boolean: whether that publish's field-set
 * signature (fieldSignature, §6) differs from the CHRONOLOGICALLY previous
 * version row. The first-ever publish is `schema_changed: true` (it
 * established the schema). Rows where the signature did not change are the
 * "no schema change" republishes the builder labels.
 *
 * Definitions are read internally for the signature computation but are NOT
 * included in the payload — fetch one via getVersion.
 *
 * @returns {Array<{ id, schema_version, published_by, user_name, published_at, schema_changed }>}
 */
async function listVersions(db, id) {
  await assertTemplateExists(db, id);
  const [rows] = await db.query(
    `SELECT v.id, v.schema_version, v.definition, v.published_by, v.published_at,
            u.user_name AS user_name
     FROM form_template_versions v
     LEFT JOIN users u ON u.user = v.published_by
     WHERE v.template_id = ?
     ORDER BY v.id ASC`,
    [id]
  );
  let prevSig = null;
  const out = rows.map((r) => {
    const sig = fieldSignature(parseJsonCol(r.definition));
    const schema_changed = prevSig === null ? true : sig !== prevSig;
    prevSig = sig;
    return {
      id: r.id,
      schema_version: r.schema_version,
      published_by: r.published_by,
      user_name: r.user_name,
      published_at: r.published_at,
      schema_changed,
    };
  });
  return out.reverse();   // newest first for the history view
}

/**
 * One version row including its definition (parsed). 404 when the version id
 * does not exist OR does not belong to the given template.
 */
async function getVersion(db, id, versionId) {
  await assertTemplateExists(db, id);
  const [[row]] = await db.query(
    `SELECT v.id, v.template_id, v.schema_version, v.definition, v.published_by,
            v.published_at, u.user_name AS user_name
     FROM form_template_versions v
     LEFT JOIN users u ON u.user = v.published_by
     WHERE v.id = ? AND v.template_id = ?
     LIMIT 1`,
    [versionId, id]
  );
  if (!row) throw notFound(`Version ${versionId} not found for template ${id}`);
  row.definition = parseJsonCol(row.definition);
  return row;
}

/**
 * Restore: copy a historical version's definition into draft_definition. The
 * PUBLISHED definition is untouched — the normal save/publish flow applies
 * from the restored draft. JSON is copied column-to-column in SQL (same
 * convention as publish) so no parsed object is re-bound to a placeholder.
 *
 * No structural re-validation here: the definition passed §7 when it was
 * published, and the draft column tolerates anything — PUT/publish remain the
 * validation gates.
 *
 * @returns {{ template: object, restored: { version_id, schema_version } }}
 */
async function restoreVersion(db, id, versionId, userId, authz) {
  // Full row (not just existence): the form-dev gate below diffs the
  // version's authored keys against the CURRENT draft.
  const row = await fetchRow(db, id);
  if (!row) throw notFound(`Template ${id} not found`);
  const [[v]] = await db.query(
    `SELECT id, schema_version, definition FROM form_template_versions
     WHERE id = ? AND template_id = ? LIMIT 1`,
    [versionId, id]
  );
  if (!v) throw notFound(`Version ${versionId} not found for template ${id}`);

  // Form-dev gate: restoring is an update of draft_definition — if the
  // restored version's top-level code/hooks/css differ from the current
  // draft's, the restore changes authored executable content and is gated
  // exactly like updateTemplate. (The definition read here is for the DIFF
  // only — the write below stays a SQL column-to-column copy.)
  const vDef = parseJsonCol(v.definition);
  const authored = authoredKeyChanges(vDef, row.draft_definition);
  if (authored.length) assertFormDev(authz, 'restoring a version that changes', authored);

  await db.query(
    `UPDATE form_templates ft
       JOIN form_template_versions v ON v.id = ? AND v.template_id = ft.id
        SET ft.draft_definition = v.definition,
            ft.updated_by = ?
      WHERE ft.id = ?`,
    [versionId, userId, id]
  );

  const template = await fetchRow(db, id);
  return { template, restored: { version_id: v.id, schema_version: v.schema_version } };
}


// ─────────────────────────────────────────────────────────────────────────────
// EXPORTS
// ─────────────────────────────────────────────────────────────────────────────

module.exports = {
  listTemplates,
  getTemplate,
  createTemplate,
  updateTemplate,
  publishTemplate,
  deleteTemplate,
  setVisibility,
  getPublishedByKey,
  listVersions,
  getVersion,
  restoreVersion,
  // exported for tests / reuse:
  validateDefinition,
  fieldSignature,
  scanExternalRefusals,   // X1 — shared with the X2 external routes (per-request scan)
  authoredKeyChanges,     // form-dev gate diff (2026-08-16) — exported for tests
};