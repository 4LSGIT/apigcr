// services/caseService.js
//
/**
 * Case Service
 * services/caseService.js
 *
 * CRUD for the cases table plus case_relate (contact-case linking).
 * The "get one" function follows the existing pattern: case + clients + appts,
 * extended with tasks and log.
 *
 * Important:
 *   - case_id is varchar(20), 8 opaque chars — new ids uppercase Base32,
 *     legacy ids mixed-case base64url; minted only by lib/caseId.js
 *   - case_judge / case_trustee are name strings, NOT FK IDs
 *     Join: cases.case_judge = judges.judge_name
 *     Join: cases.case_trustee = trustees.trustee_full_name
 *   - case_stage enum: 'Open','Pending','Filed','Concluded','Closed'
 *   - case_relate has a uniqueness trigger — catch SQLSTATE 45000
 *   - No DELETE for cases (legal records). SANCTIONED EXCEPTION: mergeCases
 *     deletes the absorbed case AFTER snapshotting its full row into the
 *     survivor's log (log_extra) — the record survives, attached to the case
 *     that absorbed it.
 *
 * Slice 1 (log reader semantic unification):
 *   - getCase's log block now delegates to logService._buildCaseLogWhere,
 *     which produces the same WHERE fragment used by
 *     /api/log?link_type=case&link_id=... The case log view includes
 *     case-typed rows (matched on case_id/case_number/case_number_full),
 *     legacy NULL-typed rows, and every related contact's contact-view
 *     fragment (contact-typed + NULL-typed + date-windowed phone/email),
 *     gated by `relateFilter`.
 *
 * Usage:
 *   const caseService = require('../services/caseService');
 *   const result = await caseService.getCase(db, 'uT7EU36v');
 */

const crypto = require('crypto');
const logService = require('./logService');
const { blankDatesToNull } = require('../lib/blankDateToNull');
const { assertNoteLengths } = require('../lib/noteLimits');
const domainEvents = require('../lib/domainEvents'); // Trigger T3
const fieldDefs = require('./fieldDefService'); // custom fields S2 — cf_ write chokepoint
const { withTransaction } = require('../lib/withTransaction'); // leads L2c — updateCase customFillOnly
// Merge consolidation recomputes the survivor's docs-checklist status. Shared
// with routes/api.checklists.js — one copy of the rule, see the lib.
const { computeAndSaveStatus } = require('../lib/checklistStatus');
const { generateCaseId } = require('../lib/caseId'); // custom-fields S6-B — createCase mints the id
const { escapeLike } = require('../lib/escapeLike');
const { captionAddsInfo } = require('../lib/caseCaption');
const { firmTz } = require('../lib/firmTime');


// ─────────────────────────────────────────────────────────────
// listCases
// ─────────────────────────────────────────────────────────────

/**
 * List cases with search, filters, and pagination.
 *
 * Search matches against: contact_name, case_id, case_number,
 * case_number_full, case_notes.
 *
 * @param {object} db
 * @param {object} opts
 * @param {string}  [opts.query]       - text search
 * @param {string}  [opts.type]        - case_type filter (use '%' for all)
 * @param {string}  [opts.subtype]     - case_subtype filter (EXACT match;
 *                                       only applied when non-empty — there is
 *                                       deliberately no '%'-means-all here)
 * @param {string|string[]} [opts.stage] - case_stage filter: '%' = all, one
 *                                        value = LIKE (legacy), CSV/array = IN
 * @param {Array<string[]>} [opts.types] - case type multi filter (F3): tuples,
 *                                        [type] = the whole type, [type, subtype]
 *                                        = that exact pair; the WHERE is an OR
 *                                        across tuples. Both values are opaque
 *                                        free text (may carry ',' and '%'), so
 *                                        this is an ARRAY, never CSV. Empty or
 *                                        absent adds nothing; `type`/`subtype`
 *                                        above still apply independently (the
 *                                        tab sends one shape or the other).
 * @param {string[]} [opts.typesNot]   - "Other (unlisted)" (F3b): the type
 *                                        list the client displayed; matches
 *                                        its complement — any case_type NOT
 *                                        in it, '' included. OR'd into the
 *                                        same group as `types`. [] = every
 *                                        case. null/absent adds nothing.
 * @param {string}  [opts.status]      - case_status filter (use '%' for all)
 * @param {string[]} [opts.cf]         - custom-field columns (S4): cf keys to
 *                                        SELECT as columns. Honored only where
 *                                        the ACTIVE case def carries
 *                                        list_column; unknown keys drop
 *                                        silently. A scalar key here may also
 *                                        be the sort_by. ER 1054 (the stale-
 *                                        cache window after a def drop) busts
 *                                        the cache and retries once.
 * @param {number}  [opts.limit=50]
 * @param {number}  [opts.offset=0]
 * @returns {{ cases: object[], total: number }}
 */
// The case's brand's name, NULL for the firm's own case. A scalar subquery,
// not a join: the list groups by case, and its count query must not change.
const BRAND_NAME_SQL = '(SELECT b.name FROM brands b WHERE b.id = c.brand_id)';

async function listCases(db, {
  query  = '',
  type   = '%',
  subtype = '',
  types  = null,
  typesNot = null,
  stage  = '%',
  status = '%',
  cf     = null,
  sort_by  = 'c.case_open_date',
  sort_dir = 'DESC',
  limit  = 50,
  offset = 0
} = {}) {
  const where = [];
  const params = [];

  if (query) {
    // EXISTS, not co.contact_name: a WHERE on the joined contact would drop
    // the case's other contacts from the row, and the count below would have
    // to join every relate type to agree with it.
    where.push(`(
      EXISTS (
        SELECT 1
          FROM case_relate qcr
          JOIN contacts qco ON qco.contact_id = qcr.case_relate_client_id
         WHERE qcr.case_relate_case_id = c.case_id
           AND qco.contact_name LIKE ?
      )
      OR c.case_id LIKE ?
      OR c.case_number LIKE ?
      OR c.case_number_full LIKE ?
      OR c.case_caption LIKE ?
      OR c.case_notes LIKE ?
    )`);
    const q = `%${escapeLike(query)}%`;
    params.push(q, q, q, q, q, q);
  }

  // Type/stage/status use LIKE so '%' means "all"
  where.push('c.case_type LIKE ?');
  params.push(type);
  // Subtype (2026-06 type/subtype split) is EXACT match, applied only when
  // present — values are opaque free text and may legitimately contain '%'.
  if (subtype != null && subtype !== '') {
    where.push('c.case_subtype = ?');
    params.push(subtype);
  }
  // Case type multi (F3, Fred-ruled 2026-11-02): ONE OR group of whole-type
  // matches, (type, subtype) pairs, and — F3b, Fred-ruled 2026-11-03 — the
  // "Other (unlisted)" complement. All EXACT (`=` / `NOT IN`, never LIKE —
  // free-text values may contain '%'). Tuples only; a malformed entry throws
  // rather than silently widening or narrowing the filter (the route 400s
  // before this on bad JSON).
  const typeOrs = [];
  if (Array.isArray(types) && types.length) {
    for (const t of types) {
      if (!Array.isArray(t) || t.length < 1 || t.length > 2
          || typeof t[0] !== 'string' || t[0] === ''
          || (t.length === 2 && (typeof t[1] !== 'string' || t[1] === ''))) {
        throw new TypeError('listCases: types entries must be [type] or [type, subtype] of non-empty strings');
      }
      if (t.length === 2) {
        params.push(t[0], t[1]);
        typeOrs.push('(c.case_type = ? AND c.case_subtype = ?)');
      } else {
        params.push(t[0]);
        typeOrs.push('c.case_type = ?');
      }
    }
  }
  // "Other (unlisted)": typesNot is the type list the CLIENT DISPLAYED, and
  // the match is its complement — any type not on it, including no type at
  // all. NOT IN alone covers the blanks: case_type is NOT NULL (so '' is the
  // only blank shape, never NULL-excluded), and entries are validated
  // non-empty, so '' always falls outside the list. The client sends the
  // basis so the filter means exactly "none of the boxes I saw"; the server
  // never reads the registry here, so there is no skew window. An EMPTY list
  // is meaningful: nothing listed, so every case is "other".
  if (Array.isArray(typesNot)) {
    if (!typesNot.every((t) => typeof t === 'string' && t !== '')) {
      throw new TypeError('listCases: typesNot entries must be non-empty strings');
    }
    if (typesNot.length) {
      typeOrs.push(`c.case_type NOT IN (${typesNot.map(() => '?').join(',')})`);
      params.push(...typesNot);
    } else {
      typeOrs.push('1=1');
    }
  }
  if (typeOrs.length) where.push(`(${typeOrs.join(' OR ')})`);
  // Stage: '%' or a single value keeps the legacy LIKE (patterns work);
  // a CSV or array — the tab's multi filter (F1) — becomes IN. Stage values
  // are a fixed enum and carry no commas, so the CSV split is safe.
  const stageList = Array.isArray(stage) ? stage.map((s) => String(s).trim()).filter(Boolean)
    : String(stage).includes(',') ? String(stage).split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  if (stageList && stageList.length) {
    where.push(`c.case_stage IN (${stageList.map(() => '?').join(',')})`);
    params.push(...stageList);
  } else {
    where.push('c.case_stage LIKE ?');
    params.push(stage);
  }
  where.push('c.case_status LIKE ?');
  params.push(status);

  const whereSQL = where.length ? `WHERE ${where.join(" AND ")}` : "";

  // The client sorts read the PRIMARY client (any client when a case has no
  // Primary). A bare co.contact_lname under GROUP BY c.case_id sorted each
  // multi-client case by whichever joined row MySQL picked (relaxed
  // ONLY_FULL_GROUP_BY). MIN() keeps it deterministic.
  const SORT_WHITELIST = {
    "c.case_id": "c.case_id",
    "co.contact_lname": "COALESCE(MIN(CASE WHEN cr.case_relate_type = 'Primary' THEN co.contact_lname END), MIN(co.contact_lname))",
    "co.contact_name": "COALESCE(MIN(CASE WHEN cr.case_relate_type = 'Primary' THEN co.contact_name END), MIN(co.contact_name))",
    "c.case_number": "c.case_number",
    // Blanks last both ways: most cases have no docket, so no caption.
    "c.case_caption": "(NULLIF(c.case_caption, '') IS NULL), c.case_caption",
    "c.case_open_date": "c.case_open_date",
    "c.case_file_date": "c.case_file_date",
    "c.case_close_date": "c.case_close_date",
    "c.case_type": "c.case_type",
    "c.case_stage": "c.case_stage",
    "c.case_status": "c.case_status",
    // The optional Judge / Trustee columns: blanks last both ways, as caption.
    "c.case_judge": "(NULLIF(c.case_judge, '') IS NULL), c.case_judge",
    "c.case_trustee": "(NULLIF(c.case_trustee, '') IS NULL), c.case_trustee",
    // The optional Brand column: by the brand's name; a case with no name to
    // show - the firm's own, or a brand_id that names no brand - last both ways.
    "brand_name": `(${BRAND_NAME_SQL} IS NULL), ${BRAND_NAME_SQL}`,
  };
  const orderDir = sort_dir === "ASC" ? "ASC" : "DESC";

  // ── Custom-field columns (custom_table_view S4, Fred-ruled 2026-11-05) ──
  // Composition (requested ∩ active+flagged registry defs) and the ER 1054
  // retry live in fieldDefs.composeListCf / queryListWithCf, shared with
  // listContacts since C1 — the registry, never the client, supplies every
  // identifier that reaches SQL.
  // cf sort: scalar types only (a multiselect has no single value to order
  // by), and only a key this request also selects — again the registry's own
  // string, never the client's, reaches the ORDER BY.
  const selectSql = (cfDefs) => {
    const orderBy = SORT_WHITELIST[sort_by]
      || (() => {
        const d = cfDefs.find((x) => x.field_key === sort_by && x.field_type !== 'multiselect');
        return d ? `c.\`${d.field_key}\`` : 'c.case_open_date';
      })();
    return `SELECT
     c.case_id,
     COALESCE(NULLIF(c.case_number_full, ''), NULLIF(c.case_number, ''), c.case_id) AS case_number,
     c.case_caption,
     c.case_type, c.case_subtype, c.case_stage, c.case_status,
     c.case_judge, c.case_trustee, c.case_chapter,
     ${BRAND_NAME_SQL} AS brand_name,
     IFNULL(DATE_FORMAT(c.case_open_date,  '%b. %e, %Y'), '') AS open,
     IFNULL(DATE_FORMAT(c.case_file_date,  '%b. %e, %Y'), '') AS file,
     IFNULL(DATE_FORMAT(c.case_close_date, '%b. %e, %Y'), '') AS close,
     JSON_ARRAYAGG(JSON_OBJECT(
       'contact_name',    co.contact_name,
       'contact_id',      co.contact_id,
       'contact_relate',  cr.case_relate_type
     )) AS contacts${cfDefs.map((d) => `,
     c.\`${d.field_key}\``).join('')}
   FROM cases c
   LEFT JOIN case_relate cr ON c.case_id = cr.case_relate_case_id
   LEFT JOIN contacts co ON cr.case_relate_client_id = co.contact_id
   ${whereSQL}
   GROUP BY c.case_id
   ORDER BY ${orderBy} ${orderDir}, c.case_id ${orderDir}
   LIMIT ? OFFSET ?`;
  };

  const cases = await fieldDefs.queryListWithCf(db, {
    entity: 'case', cf, buildSql: selectSql,
    params: [...params, parseInt(limit), parseInt(offset)], caller: 'listCases',
  });

  for (const c of cases) {
    const contacts = typeof c.contacts === 'string' ? JSON.parse(c.contacts) : c.contacts;
    const primary = (contacts || []).find((x) => x.contact_relate === 'Primary');
    c.caption_adds_info = captionAddsInfo(c.case_caption, primary && primary.contact_name);
  }

  const [[{ total }]] = await db.query(
    `SELECT COUNT(*) AS total
     FROM cases c
     ${whereSQL}`,
    params,
  );

  return { cases, total };
}


// ─────────────────────────────────────────────────────────────
// getCase
// ─────────────────────────────────────────────────────────────

const DEFAULT_LOG_LIMIT = 200;

/**
 * Fetch a single case, optionally with related entities.
 *
 * @param {object} db
 * @param {string} caseId
 * @param {string} [include] — comma-separated: 'contacts,appts,tasks,log'
 *                              If omitted/empty → returns ONLY the case row
 * @param {object} [opts]
 * @param {number} [opts.logLimit] — max log rows to return (default: DEFAULT_LOG_LIMIT)
 * @param {string} [opts.relateFilter='default']
 *   Controls which related contacts merge into the case log view.
 *   'default' = Primary/Secondary/Other; 'all' = include Bystander;
 *   'none' = case-scope only (no related-contact merge).
 *   Only meaningful when `include` contains 'log'.
 * @returns {object|null} null if case not found
 */
async function getCase(db, caseId, include = '', {
  logLimit = DEFAULT_LOG_LIMIT,
  relateFilter = 'default'
} = {}) {
  // 1) Case record (always fetched)
  const [[caseRow]] = await db.query(
    'SELECT * FROM cases WHERE case_id = ?',
    [caseId]
  );
  if (!caseRow) return null;
  // D3d-2: `case_dropbox` on the payload is the case folder's link — an API
  // alias of the entity_folders binding (the column it was named for is
  // retired; the pages, yc-sync and Casey keep the field name).
  caseRow.case_dropbox = await _folderLink(db, caseId);

  const result = { case: caseRow };

  // Parse include param
  const parts = include
    ? include.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
    : [];

  // 2) Clients via case_relate
  //    Also fetched silently when tasks are requested (need clientIds for task lookup)
  const needClients = parts.includes('contacts') || parts.includes('clients');
  const needTasks   = parts.includes('tasks');

  let clients = [];
  if (needClients || needTasks) {
    const [clientsRaw] = await db.query(
      `SELECT
         co.*,
         IFNULL(DATE_FORMAT(co.contact_dob, '%b. %e, %Y'), '') AS dob,
         cr.case_relate_id AS relate_id, cr.case_relate_type AS relate_type
       FROM contacts co
       JOIN case_relate cr ON co.contact_id = cr.case_relate_client_id
       WHERE cr.case_relate_case_id = ?`,
      [caseId]
    );
    clients = clientsRaw;
    // Only include in response if explicitly requested
    if (needClients) {
      result.clients = clients;
    }
  }

  // 3) Appointments
  if (parts.includes('appts')) {
    const [appts] = await db.query(
      `SELECT
         a.*,
         DATE_FORMAT(a.appt_date, '%Y-%m-%dT%H:%i') AS appt_datetime_local,
         DATE_FORMAT(a.appt_date, '%b. %e, %Y') AS format_date,
         DATE_FORMAT(a.appt_date, '%l:%i %p')    AS time,
         co.contact_name,
         co.contact_id
       FROM appts a
       LEFT JOIN contacts co ON a.appt_client_id = co.contact_id
       WHERE a.appt_case_id = ?
       ORDER BY a.appt_date DESC`,
      [caseId]
    );
    result.appts = appts;
  }

  // 4) Tasks linked to this case OR to any of its clients
  if (needTasks) {
    const clientIds = clients.map(c => c.contact_id);

    if (clientIds.length) {
      const [taskRows] = await db.query(
        `SELECT
           t.task_id, t.task_status, t.task_title, t.task_desc,
           t.task_due, t.task_date,
           uf.user_name AS from_name,
           ut.user_name AS to_name
         FROM tasks t
         LEFT JOIN users uf ON t.task_from = uf.user
         LEFT JOIN users ut ON t.task_to   = ut.user
         WHERE
           (t.task_link_type = 'case' AND t.task_link_id = ?)
           OR (t.task_link_type = 'contact' AND t.task_link_id IN (?))
           OR (t.task_link_type IS NULL AND (
             t.task_link = ?
             OR t.task_link IN (?)
           ))
         ORDER BY t.task_date DESC`,
        [caseId, clientIds, caseId, clientIds]
      );
      result.tasks = taskRows;
    } else {
      const [taskRows] = await db.query(
        `SELECT
           t.task_id, t.task_status, t.task_title, t.task_desc,
           t.task_due, t.task_date,
           uf.user_name AS from_name,
           ut.user_name AS to_name
         FROM tasks t
         LEFT JOIN users uf ON t.task_from = uf.user
         LEFT JOIN users ut ON t.task_to   = ut.user
         WHERE (t.task_link_type = 'case' AND t.task_link_id = ?)
            OR (t.task_link_type IS NULL AND t.task_link = ?)
         ORDER BY t.task_date DESC`,
        [caseId, caseId]
      );
      result.tasks = taskRows;
    }
  }

  // 5) Log entries — Slice 1: delegated to logService._buildCaseLogWhere
  //    so case view = case-scope + each related contact's contact view,
  //    consistent with /api/log?link_type=case.
  //
  //    Slice 4 (entity hydration): SELECT + JOIN tree brought up to
  //    listLog parity. Related-contact rows merged into the case view
  //    (especially phone/email-typed ones) now arrive with
  //    contact_id/contact_name populated. Renderers consuming this
  //    payload (currently dormant — entity-view log tabs hit /api/log
  //    directly) get the same fields the global feed gets.
  //
  //    Pre-existing dup-case-number caveat: the triple-OR cases JOIN
  //    can multiply rows when two cases share case_number_full (data
  //    debt — e.g., cM8YEx2y / oGr6rJN9 share '24-48600-tjt'). This
  //    JOIN existed in listLog already; bringing it into getCase makes
  //    the latent drift visible if a renderer consumes data.log. Today
  //    nothing does, so the drift is dormant. Surfacing for awareness.
  if (parts.includes('log')) {
    const { whereFragment, params: logWhereParams } =
      await logService._buildCaseLogWhere(db, caseId, { relateFilter });
    const [log] = await db.query(
      `SELECT
         l.log_id, l.log_type, l.log_date, l.log_link, l.log_extra,
         l.log_link_type, l.log_link_id, l.log_about_type, l.log_about_id,
         l.log_by, l.log_data,
         l.log_from, l.log_to, l.log_subject, l.log_direction,
         u.user_name AS by_name,
         DATE_FORMAT(l.log_date, '%M %e, %Y at %h:%i %p') AS formatted_date,
         COALESCE(c.contact_name, c_phone.contact_name, c_email.contact_name) AS contact_name,
         COALESCE(c.contact_id,   c_phone.contact_id,   c_email.contact_id)   AS contact_id,
         ca.case_id,
         COALESCE(ca.case_number_full, ca.case_number) AS case_number,
         ab_ca.case_id AS about_case_id,
         COALESCE(ab_ca.case_number_full, ab_ca.case_number) AS about_case_number,
         ab_ct.contact_id AS about_contact_id,
         ab_ct.contact_name AS about_contact_name
       FROM log l
       LEFT JOIN users    u  ON l.log_by = u.user
       LEFT JOIN contacts c  ON l.log_link = c.contact_id
                            AND (l.log_link_type = 'contact' OR l.log_link_type IS NULL)
       LEFT JOIN cases    ca ON (l.log_link = ca.case_id
                                 OR l.log_link = ca.case_number
                                 OR l.log_link = ca.case_number_full)
                             AND l.log_link != ''
                             AND (l.log_link_type = 'case' OR l.log_link_type IS NULL)
       LEFT JOIN contact_phones cp ON l.log_link_type = 'phone'
                                  AND cp.phone        = l.log_link_id
                                  AND (cp.start_date IS NULL OR cp.start_date <= DATE(l.log_date))
                                  AND (cp.end_date   IS NULL OR cp.end_date   >= DATE(l.log_date))
       LEFT JOIN contacts c_phone  ON c_phone.contact_id = cp.contact_id
       LEFT JOIN contact_emails ce ON l.log_link_type = 'email'
                                  AND ce.email        = l.log_link_id
                                  AND (ce.start_date IS NULL OR ce.start_date <= DATE(l.log_date))
                                  AND (ce.end_date   IS NULL OR ce.end_date   >= DATE(l.log_date))
       LEFT JOIN contacts c_email  ON c_email.contact_id = ce.contact_id
       /* About-link S3.2 (N-d): hydration mirror of listLog/getLogEntry —
          log_about_type-gated in the ON clause, PK-only probes, proven
          eq_ref. Added so this payload never again carries the raw about
          columns without their labels. */
       LEFT JOIN cases    ab_ca ON l.log_about_type = 'case'
                               AND ab_ca.case_id    = l.log_about_id
       LEFT JOIN contacts ab_ct ON l.log_about_type = 'contact'
                               AND ab_ct.contact_id = l.log_about_id
       WHERE ${whereFragment}
       ORDER BY l.log_date DESC, l.log_id DESC
       LIMIT ?`,
      [...logWhereParams, logLimit]
    );
    result.log = log;
  }

  return result;
}



// ─────────────────────────────────────────────────────────────
// The case folder link — `case_dropbox` as an API FIELD (storage-seam D3d-2)
// ─────────────────────────────────────────────────────────────
//
// `case_dropbox` is the name the case payload, PATCH /api/cases/:id, the
// case.updated envelope, yc-sync's relink payload and Casey's cards use for
// the case folder's link. It WAS a column; since D3d-2 it is an alias of the
// entity_folders binding (entityFolderService.caseFolderLink / setHumanLink),
// and D3d-3 drops the column. Renaming the field is D5's dropbox_* rename.
// Lower-cased match: MySQL column names were case-insensitive, so a client
// sending `Case_Dropbox` reached the column — it reaches the binding too.

const FOLDER_LINK_FIELD = 'case_dropbox';

/** Remove the folder-link key from `fields` (any casing) and return its value; undefined when absent. */
function _takeFolderLink(fields) {
  let out;
  for (const k of Object.keys(fields)) {
    if (k.toLowerCase() === FOLDER_LINK_FIELD) { out = fields[k]; delete fields[k]; }
  }
  return out;
}

/** The binding's link for the payload / the diff (null when unbound). */
async function _folderLink(db, caseId) {
  return (await require('./entityFolderService').caseFolderLink(db, caseId)).link;   // deferred require (convention)
}

// ─────────────────────────────────────────────────────────────
// createCase — THE case INSERT (custom-fields S6-B, 2026-09-25)
// ─────────────────────────────────────────────────────────────

/**
 * A column value meaning "now, firm-local" — the one SQL expression both case
 * create sites needed, so it is a sentinel rather than a raw-SQL escape hatch.
 * `createCase` emits `CONVERT_TZ(NOW(), 'UTC', ?)` in its place and binds the
 * firm's zone (lib/firmTime.js) for it; no caller ever hands this function SQL text.
 */
const NOW_FIRM = Object.freeze({ __firmNow: true });

/**
 * Create a case row. **The only `INSERT INTO cases` in the codebase.**
 *
 * WHY IT EXISTS (S6-B). Until 2026-09-25 there was no case-creation chokepoint:
 * `intakeService.intakeCase` and the petition route's create branch each minted
 * an id, retried on collision and composed their own INSERT, so anything that
 * had to happen at case birth had to be written twice. Custom-field defaults
 * (S6) were the first such thing and the second copy was already drifting, so
 * the duplication was extracted here. Contacts have had this shape all along
 * (`contactService.createContact`).
 *
 * WHAT IT OWNS: the id (minted here — `case_id` in `fields` is a 400), the
 * collision retry, the column gate, the write safeties `updateCase` already
 * applies (note lengths, blank-date → NULL), the S6 default stamp, and the
 * post-insert cf_ read-back the envelope needs.
 *
 * WHAT IT DELIBERATELY DOES NOT OWN — the two callers differ, and folding them
 * would change behavior S6-B has no mandate for:
 *   · **Linking.** intake INSERTs `case_relate` directly; the petition route
 *     calls its idempotent `ensureRelate`.
 *   · **The log row.** intake writes one; the petition route writes none.
 *   · **`case.created`.** Both callers emit it themselves, AFTER their linking,
 *     each with its own `source`, its own hand-built `data` subset and (intake
 *     only) `extra.case_relate_id` — which is knowable only after the link.
 *     Moving the emit in here would fire it earlier and drop that key from a
 *     live envelope. Callers spread the returned `custom_fields` into `data`.
 *   · **A transaction.** This is one statement; the gap worth closing is that
 *     `cases` + `case_relate` + `log` are not atomic, and that spans the
 *     caller's work, not this function's. Still open — `ref/plans.md`.
 *
 * @param {object} db
 * @param {object} fields  column → value. `undefined` OMITS a column; `null`
 *   writes NULL explicitly; `NOW_FIRM` writes the firm-local now.
 *   OMITTING IS NOT THE SAME AS NULL, and the difference is sharper than the
 *   usual non-strict handwave: `cases` is mostly NOT NULL with no DB default,
 *   and a single-row INSERT of an explicit NULL into such a column is
 *   ER_BAD_NULL_ERROR **even under this session's permissive sql_mode**
 *   (measured on 8.4.11 under prod's exact mode, 2026-09-25 — non-strict
 *   coerces truncating and out-of-range values, it does not swallow a NULL).
 *   Omitting is the only way to get the implicit default, which is why
 *   `intakeCase` spreads its optional columns in rather than passing
 *   nulls.
 * @param {object} [opts]
 * @param {number} [opts.attempts=10]  id-collision retries.
 * @returns {{ case_id: string, custom_fields: object }} — `custom_fields` is
 *   the stamped cf_ values AS THE COLUMNS READ THEM BACK (S4's envelope shape
 *   rule: `'42.5000'`, `1`/`0`, a DATE — not the JSON forms), `{}` when nothing
 *   was stamped. Spread it into the caller's `case.created` `data`.
 */
/**
 * The one key of a write that names cases.brand_id, in whatever letter case
 * the caller used (MySQL column names are case-insensitive), or undefined.
 * Two spellings in one write are a 400: each would be its own SET clause, the
 * last one wins in MySQL, and only one of them would have been checked.
 */
function brandIdKey(keys, name = 'brand_id') {
  const hits = keys.filter(k => k.toLowerCase() === name);
  if (hits.length > 1) {
    const e = new Error(`${name} is named more than once.`);
    e.status = 400;
    throw e;
  }
  return hits[0];
}

async function createCase(db, fields = {}, { attempts = 10 } = {}) {
  const given = { ...(fields || {}) };
  for (const k of Object.keys(given)) if (given[k] === undefined) delete given[k];

  // Same fence as createContact: a cf_ value belongs to the update chokepoint,
  // and silently dropping one would now hand the caller the DEFAULT instead.
  fieldDefs.assertNoCustomAtCreate(given, 'createCase', 'PATCH /api/cases/:id');

  if (Object.keys(given).some(k => k.toLowerCase() === 'case_id')) {
    const e = new Error('createCase: case_id is minted here and cannot be supplied');
    e.status = 400;
    throw e;
  }

  // D3d-2: the folder link is not a column — it is written to the binding
  // after the INSERT (below). Split off before the column gate.
  const folderLink = _takeFolderLink(given);
  const folderLinkGiven = folderLink !== undefined && folderLink != null && String(folderLink).trim() !== '';
  // D5c-2b: storage without folder links refuses one HERE, before the case is
  // made — setHumanLink would refuse it after the INSERT, leaving a case behind.
  if (folderLinkGiven) require('./entityFolderService').assertLinkWritable({ humanLink: folderLink });   // deferred require (convention)

  // The `updateCase` gate, for the same reason: an unknown key would otherwise
  // reach MySQL as ER_BAD_FIELD_ERROR — a 500 carrying SQL text.
  const keys = Object.keys(given);
  if (keys.length) {
    const columns = await fieldDefs.writableColumns(db, 'case');
    const unknown = keys.filter(k => !columns.has(k.toLowerCase()));
    if (unknown.length) {
      const e = new Error(`createCase: unknown column(s): ${unknown.join(', ')}`);
      e.status = 400;
      throw e;
    }
  }

  // The case's brand: NULL (the firm) or an ACTIVE brand — a malformed id, an
  // unknown brand and a retired one are a 400 (brandService.stampable).
  const brandKey = brandIdKey(keys);
  if (brandKey) given[brandKey] = await require('./brandService').stampable(db, given[brandKey]);   // lazy require (convention)
  // The case's staff: NULL (nobody set) or an ACTIVE user (lib/staffRef.assignable).
  const staffKey = brandIdKey(keys, 'staff_user');
  if (staffKey) given[staffKey] = await require('../lib/staffRef').assignable(db, given[staffKey]);

  // The firm-local-now sentinel leaves the bound set; everything else gets the
  // write safeties updateCase applies. blankDatesToNull would not recognise a
  // sentinel object anyway, but separating first keeps that a fact, not a hope.
  const sqlCols = keys.filter(k => given[k] === NOW_FIRM);
  const bound = {};
  for (const k of keys) if (given[k] !== NOW_FIRM) bound[k] = given[k];
  assertNoteLengths(bound);
  const safe = blankDatesToNull('cases', bound);

  // Custom-field defaults (S6). Composed ONCE, outside the retry loop — a pure
  // function of the registry. null when nothing is defaulted, and then `custom`
  // is not named at all and the column's own DEFAULT (JSON_OBJECT()) gives {}.
  const customAtCreate = fieldDefs.customCreateValue(
    await fieldDefs.defaultsObject(db, 'case'));

  const boundKeys = Object.keys(safe);
  const cols = ['`case_id`',
                ...sqlCols.map(k => `\`${k}\``),
                ...boundKeys.map(k => `\`${k}\``),
                ...(customAtCreate ? ['`custom`'] : [])];
  const vals = ['?',
                ...sqlCols.map(() => "CONVERT_TZ(NOW(), 'UTC', ?)"),
                ...boundKeys.map(() => '?'),
                ...(customAtCreate ? ['?'] : [])];
  // one zone parameter per firm-local-now column, in the columns' order: after
  // the case id, before the bound values. Read once — a retry reuses it.
  const zone = sqlCols.length ? firmTz() : null;
  const tail = [...sqlCols.map(() => zone), ...boundKeys.map(k => safe[k]), ...(customAtCreate ? [customAtCreate] : [])];
  const sql = `INSERT INTO cases (${cols.join(', ')}) VALUES (${vals.join(', ')})`;

  let caseId = null;
  for (let attempt = 0; attempt < attempts && caseId === null; attempt++) {
    const candidate = generateCaseId();
    try {
      await db.query(sql, [candidate, ...tail]);
      caseId = candidate;
    } catch (err) {
      if (err.code !== 'ER_DUP_ENTRY') throw err;   // collision only — retry
    }
  }
  if (caseId === null) {
    throw new Error(`Failed to generate unique case ID after ${attempts} attempts`);
  }

  // A folder link given at create time binds the case (the binding is the
  // record — D3d-2; see updateCase).
  if (folderLinkGiven) {
    await require('./entityFolderService').setHumanLink(db, { kind: 'case', id: caseId, humanLink: folderLink });   // deferred require (convention)
  }

  // The stamped values in the COLUMN's shape, for the caller's envelope — so
  // `case.created.data.cf_x` and `contact.created.data.cf_x` agree for every
  // type (S4's rule; the contact side gets this free from its `SELECT *`).
  // Never fatal: a def deactivated between the stamp and here may already have
  // lost its column, and a committed case must not fail over its envelope.
  let customFields = {};
  const stamped = customAtCreate ? Object.keys(JSON.parse(customAtCreate)) : [];
  if (stamped.length) {
    try {
      const cf = stamped.filter(k => fieldDefs.KEY_RE.test(k));
      if (cf.length) {
        const [[post]] = await db.query(
          `SELECT ${cf.map(k => `\`${k}\``).join(', ')} FROM cases WHERE case_id = ?`, [caseId]
        );
        if (post) customFields = { ...post };
      }
    } catch (err) {
      console.warn(`[CASE SERVICE] cf_ post-read for the create envelope failed: ${err.message}`);
    }
  }

  return { case_id: caseId, custom_fields: customFields };
}


// ─────────────────────────────────────────────────────────────
// updateCase
// ─────────────────────────────────────────────────────────────

/**
 * updateCase's customFillOnly path (leads L2c): write each validated cf_ value
 * ONLY where the case holds none.
 *
 * RACE-SAFE AGAINST A STAFF SAVE. One short pure-DB transaction: the row is
 * read `FOR UPDATE`, the keys it already holds are set aside (`kept`), and the
 * rest go in with JSON_INSERT — which itself never replaces a key the bag
 * holds. A concurrent updateCase is one autocommit UPDATE: it either committed
 * before the lock (its value is read here and kept) or waits on the row and
 * lands after this commit (the staff value stands). In neither order does
 * this path replace a value somebody put on the case.
 *
 * The event is updateCase's own (case.updated, same envelope: the pre-row
 * overlaid with the cf_ columns READ BACK — see the overlay note below), fired
 * after the commit and only when a key was really filled.
 */
async function _fillCaseCustom(db, caseId, customSets, { userId = null, source = null } = {}) {
  const { priorRow, fill, kept } = await withTransaction(db, async (conn) => {
    const [[row]] = await conn.query('SELECT * FROM cases WHERE case_id = ? FOR UPDATE', [caseId]);
    if (!row) throw new Error(`Case ${caseId} not found`);
    const split = fieldDefs.splitFillOnly(row.custom, customSets);
    const customSql = fieldDefs.customAssignment(split.fill, [], { insertOnly: true, nullKeys: split.nulls });
    if (customSql) {
      await conn.query(`UPDATE cases SET ${customSql.sql} WHERE case_id = ?`, [...customSql.params, caseId]);
    }
    return { priorRow: row, fill: split.fill, kept: split.kept };
  }, { retries: 1 });

  const filled = Object.keys(fill);
  const changes = fieldDefs.buildCustomChanges(priorRow.custom, fill, []);
  if (Object.keys(changes).length) {
    // Committed: nothing below may fail the write (the envelope is fire-and-forget).
    let customPost = { ...fill };
    try {
      priorRow.case_dropbox = await _folderLink(db, caseId);
      const [[post]] = await db.query(
        `SELECT ${filled.map(k => `\`${k}\``).join(', ')} FROM cases WHERE case_id = ?`, [caseId]
      );
      if (post) customPost = { ...customPost, ...post };
    } catch (err) {
      console.warn(`[CASE SERVICE] cf_ post-read for the envelope failed: ${err.message}`);
    }
    domainEvents.emit(db, 'case.updated', {
      case_id: String(caseId),
      ...(userId != null ? { actor: { user_id: userId } } : {}),
      ...(source != null ? { source } : {}),
      data: { ...priorRow, ...customPost },
      changes,
      extra: { updated_fields: filled },
    });
  }
  return { case_id: caseId, updated_fields: filled, changes, filled, kept };
}

/**
 * Update one or more fields on a case.
 *
 * The cases table has many BK-specific columns — every REAL column except the
 * PK is writable. A key that is neither a real column nor a cf_ key is
 * rejected up front (400) instead of reaching MySQL as an unknown column.
 *
 * CUSTOM FIELDS (S2, ref/CUSTOM_FIELDS_DESIGN.md §3): cf_ keys are split off
 * by fieldDefs.splitCustomFields (each must name an ACTIVE case def and carry
 * a valid value — 400 otherwise) and written as ONE `custom = JSON_REMOVE(
 * JSON_SET(custom, …), …)` clause inside the same UPDATE as the core columns.
 * `custom` itself is never a writable key. updated_fields / changes name the
 * cf_ keys individually; the string `custom` appears in neither.
 *
 * @param {object} db
 * @param {string} caseId
 * @param {object} fields
 * @param {object} [opts]
 * @param {number|null} [opts.userId]  acting user for the case.updated event's
 *   actor (R4/S5). ADDITIVE + defaulted: callers that don't pass it behave
 *   exactly as before, with actor null rather than a fabricated user 0.
 * @param {string|null} [opts.source]  'automation' | 'court_review' | … —
 *   free-text provenance for the same event.
 * @param {boolean} [opts.customFillOnly=false]  leads L2c — a caller that may
 *   only FILL custom fields holding nothing (the public booking page). The
 *   payload is cf_ values only (400 otherwise); each is validated as ever,
 *   then written ONLY where the case holds no value for the key, decided
 *   under the row's lock (_fillCaseCustom). The return gains `filled`
 *   (keys written) and `kept` ({ key: the value the case holds, untouched });
 *   updated_fields / changes / the case.updated event name the filled keys only.
 *   Off by default: every other caller is exactly as before.
 * @returns {{ case_id: string, updated_fields: string[] }}
 */
async function updateCase(db, caseId, fields, { userId = null, source = null, customFillOnly = false } = {}) {
  if (!fields || !Object.keys(fields).length) {
    throw new Error('updateCase requires at least one field');
  }

  // Custom fields (S2): cf_ keys leave the column path here, validated.
  const { coreFields, customSets, customRemoves, customKeys } =
    await fieldDefs.splitCustomFields(db, 'case', fields);

  if (customFillOnly) {
    fieldDefs.assertFillOnlyPayload('updateCase', coreFields, customSets, customRemoves);
    return _fillCaseCustom(db, caseId, customSets, { userId, source });
  }

  // D3d-2: `case_dropbox` is the case folder's link — a VIRTUAL key written to
  // the entity_folders binding (setHumanLink), never a column in the UPDATE.
  // Split off before the column gate (information_schema stops listing the
  // column once D3d-3 drops it). `changes` / `data` / updated_fields keep the
  // field name: the pages, yc-sync and rule authors read `case_dropbox`.
  const folderLink = _takeFolderLink(coreFields);
  const folderLinkGiven = folderLink !== undefined;
  // D5c-2b: storage without folder links refuses one HERE, before the UPDATE
  // (a 400 with nothing written); a blank one is accepted and changes nothing.
  if (folderLinkGiven) require('./entityFolderService').assertLinkWritable({ humanLink: folderLink });   // deferred require (convention)

  // Block only the PK among real columns. Lower-cased: MySQL column names are
  // case-insensitive, so `CASE_ID` names the PK too.
  const BLOCKED = new Set(['case_id']);

  const keys = Object.keys(coreFields);
  const blocked = keys.filter(k => BLOCKED.has(k.toLowerCase()));
  if (blocked.length) {
    throw new Error(`updateCase: blocked columns: ${blocked.join(', ')}`);
  }

  // Validate all keys are actual column names (basic safety)
  for (const k of keys) {
    if (!/^[\w]+$/.test(k)) {
      throw new Error(`updateCase: invalid column name "${k}"`);
    }
  }

  // Unknown keys (S2): neither a real column nor a cf_ key. Before S2 these
  // reached MySQL and failed there as ER_BAD_FIELD_ERROR (a 500 carrying SQL
  // text); now they are a 400 naming every offender.
  if (keys.length) {
    const columns = await fieldDefs.writableColumns(db, 'case');
    const unknown = keys.filter(k => !columns.has(k.toLowerCase()));
    if (unknown.length) {
      const e = new Error(`updateCase: unknown column(s): ${unknown.join(', ')}`);
      e.status = 400;
      throw e;
    }
  }

  // Notes length. case_notes and 341_notes are TEXT, and this session's
  // sql_mode has no STRICT_TRANS_TABLES — an oversized value would be
  // truncated silently and reported as a success. Throws with status 400.
  // The merge concat further down is deliberately exempt; see lib/noteLimits.js.
  assertNoteLengths(coreFields);

  // Blank date -> NULL. This UPDATE writes caller values verbatim, and the
  // session sql_mode has no STRICT_TRANS_TABLES, so '' on a DATE column would
  // silently become '0000-00-00' — which reads back as 1899-11-30 and is then
  // indistinguishable from a real date. See lib/blankDateToNull.js.
  const safeFields = blankDatesToNull('cases', coreFields);

  // (Trigger T3) Pre-read the full row for the change diff + envelope
  // snapshot. One PK read — cheap; also upgrades the not-found detection.
  const [[priorRow]] = await db.query(
    `SELECT * FROM cases WHERE case_id = ?`, [caseId]
  );
  if (!priorRow) {
    throw new Error(`Case ${caseId} not found`);
  }
  // The folder link's prior value is the binding's (the diff and the envelope
  // read `case_dropbox` from priorRow like any field).
  priorRow.case_dropbox = await _folderLink(db, caseId);

  // The case's brand (cases.brand_id): NULL / '' = the firm, else an ACTIVE
  // brand, checked fresh (brandService.stampable — 400 on a malformed id, an
  // unknown brand, a retired one). The value the case already holds is kept
  // as it is, so a form that sends every field back still saves on a case
  // whose brand has since been retired.
  {
    const brandKey = brandIdKey(keys);
    if (brandKey) {
      const v = safeFields[brandKey];
      const isId = typeof v === 'number' || (typeof v === 'string' && /^\d{1,10}$/.test(v));
      const unchanged = isId && priorRow.brand_id != null && Number(v) === Number(priorRow.brand_id);
      safeFields[brandKey] = unchanged
        ? Number(priorRow.brand_id)
        : await require('./brandService').stampable(db, v);   // lazy require (convention)
    }
    // The case's staff (cases.staff_user): NULL / '' = nobody set, else an
    // ACTIVE user; the user the case already holds is kept, active or not.
    const staffKey = brandIdKey(keys, 'staff_user');
    if (staffKey) {
      safeFields[staffKey] = await require('../lib/staffRef').assignableKeeping(db, safeFields[staffKey], priorRow.staff_user);
    }
  }

  // ── contact-role twins (slice 6) ────────────────────────────────────────
  // When a write touches case_judge / case_number_full / case_trustee, the
  // resolved twin (case_judge_contact_id / case_trustee_contact_id) is
  // derived alongside from the POST-state (priorRow overlaid with this
  // patch) via lib/caseRoleResolver — one shared implementation with
  // courtExecutor and the backfill. Rules:
  //   - a caller that writes the twin EXPLICITLY is respected (no auto-
  //     resolve for that twin);
  //   - resolution failure is NEVER an error: the resolver logs at debug and
  //     the twin is written NULL — a filing must not bounce on a name that
  //     didn't match;
  //   - clearing a source field re-resolves from what remains (an emptied
  //     case_judge with a live docket suffix still resolves — the suffix IS
  //     the primary key);
  //   - a docket write onto a case with NO judge also fills the judge NAME
  //     from the suffix (judgeFillFromDocket) — the text the twin then
  //     resolves from. A set judge is never changed, and an explicit clear
  //     of a set judge is respected.
  // case_chapter alone does NOT retrigger trustee resolution here (spec: the
  // three named fields); courtExecutor's conversion path handles the real-
  // world chapter-flip case, and chapter+trustee arrive together anyway.
  {
    const touched = f => Object.prototype.hasOwnProperty.call(safeFields, f);
    // Judge NAME fill (2026-11-16): a docket write onto a case with no judge
    // fills case_judge from the full docket's suffix — see
    // judgeFillFromDocket. Runs BEFORE the twin so the twin resolves from the
    // filled post-state (same contact: the suffix is its primary key).
    const judgeFill = await judgeFillFromDocket(db, priorRow, safeFields);
    if (judgeFill) {
      if (!touched('case_judge')) keys.push('case_judge');
      safeFields.case_judge = judgeFill.name;
    }
    const wantJudge   = (touched('case_judge') || touched('case_number_full'))
                        && !touched('case_judge_contact_id');
    const wantTrustee = touched('case_trustee') && !touched('case_trustee_contact_id');
    if (wantJudge || wantTrustee) {
      const roleResolver = require('../lib/caseRoleResolver'); // lazy (convention)
      const effective = { ...priorRow, ...safeFields };
      if (wantJudge) {
        safeFields.case_judge_contact_id = await roleResolver.resolveJudge(db, {
          case_number_full: effective.case_number_full,
          case_judge:       effective.case_judge,
        });
        keys.push('case_judge_contact_id');
      }
      if (wantTrustee) {
        safeFields.case_trustee_contact_id = await roleResolver.resolveTrustee(db, {
          case_trustee: effective.case_trustee,
          case_chapter: effective.case_chapter,
        });
        keys.push('case_trustee_contact_id');
      }
    }
  }

  // ONE statement: core columns first (bound in `keys` order — callers index
  // params by updated_fields position), then the custom assignment.
  const setClauses = keys.map(k => `\`${k}\` = ?`);
  const values = keys.map(k => safeFields[k]);
  const customSql = fieldDefs.customAssignment(customSets, customRemoves);
  if (customSql) {
    setClauses.push(customSql.sql);
    values.push(...customSql.params);
  }

  // A write carrying only the folder link runs no UPDATE on cases (the pre-read
  // above is the not-found check); anything else is one statement as before.
  if (setClauses.length) {
    const [result] = await db.query(
      `UPDATE cases SET ${setClauses.join(', ')} WHERE case_id = ?`,
      [...values, caseId]
    );
    if (result.affectedRows === 0) {
      throw new Error(`Case ${caseId} not found`);
    }
  }

  // The folder link (PATCH /api/cases/:id, the relink flow's step 4): the
  // binding IS the record (D3d-2) — a failure here is the write's failure. A
  // blank link removes the binding (setHumanLink's contract; on storage
  // without folder links it changes nothing — the binding there is a path).
  if (folderLinkGiven) {
    await require('./entityFolderService').setHumanLink(db, { kind: 'case', id: caseId, humanLink: folderLink });   // deferred require (convention)
    safeFields.case_dropbox = folderLink == null ? null : (String(folderLink).trim() || null);
    keys.push('case_dropbox');
  }

  // Trigger: case.updated (fire-and-forget) — only when something actually
  // changed after normalization. data = post-state approximation
  // (pre-row overlaid with the written values).
  //
  // actor/source are OMITTED (not nulled) when the caller passed nothing, so
  // an un-threaded caller leaves actor absent rather than claiming user 0 —
  // "system did it" and "we don't know who did it" must stay distinguishable
  // to a rule author. userId 0 IS meaningful when passed explicitly (the
  // automation convention).
  //
  // cf_ changes are per key from the pre-read's `custom` (never the bag —
  // domainEvents strips `custom` from `data`).
  //
  // The cf_ OVERLAY (S4, 2026-09-25). `data` is a post-state approximation
  // built as priorRow-overlaid-with-what-we-wrote, and S3's virtual cf_
  // columns ride priorRow's `SELECT *` — so without this, `data.cf_x` carried
  // the value from BEFORE the write while every core column carried the value
  // after it. A rule author reading `data.cf_x` on a case would have matched
  // the old value, silently. (`changes.cf_x.to` was correct throughout.)
  //
  // READ BACK, never composed in JS. The obvious fix — overlay `customSets` —
  // is wrong in a way that is easy to miss: it puts the JSON-shaped value in
  // `data` (a JS number, `true`, 'YYYY-MM-DD'), while `contact.updated`
  // re-fetches with SELECT * and therefore carries the DRIVER-COERCED column
  // ('1234.5000' for DECIMAL, 1 for TINYINT, a Date for DATE). Measured on
  // 8.4.11. Trigger conditions compare with String(), so `data.cf_rush eq 1`
  // would then match on contacts and not on cases. Reading the generated
  // columns back makes the two entities byte-identical, and keeps the type
  // map in ONE place — the reconciler's expression, evaluated by the engine.
  //
  // Core columns are deliberately NOT re-read: that would change `data` for
  // every existing rule (from "what we wrote" to "what the row holds"), which
  // is a semantics change S4 has no mandate for.
  //
  // Never fatal. A def deactivated between the split and here means the
  // reconciler may already have dropped the column; the envelope is
  // fire-and-forget and must not take the committed write down with it.
  let customPost = {};
  if (customKeys.length) {
    for (const [k, v] of Object.entries(customSets)) customPost[k] = v;
    for (const k of customRemoves) customPost[k] = null;
    try {
      const safe = customKeys.filter(k => fieldDefs.KEY_RE.test(k));
      if (safe.length) {
        const [[post]] = await db.query(
          `SELECT ${safe.map(k => `\`${k}\``).join(', ')} FROM cases WHERE case_id = ?`, [caseId]
        );
        if (post) customPost = { ...customPost, ...post };
      }
    } catch (err) {
      console.warn(`[CASE SERVICE] cf_ post-read for the envelope failed: ${err.message}`);
    }
  }

  const changes = {
    ...domainEvents.buildChanges(priorRow, safeFields, keys),
    ...fieldDefs.buildCustomChanges(priorRow.custom, customSets, customRemoves),
  };
  const updatedFields = [...keys, ...customKeys];
  if (Object.keys(changes).length) {
    domainEvents.emit(db, 'case.updated', {
      case_id: String(caseId),
      ...(userId != null ? { actor: { user_id: userId } } : {}),
      ...(source != null ? { source } : {}),
      data: { ...priorRow, ...safeFields, ...customPost },
      changes,
      extra: { updated_fields: updatedFields },
    });
  }

  return { case_id: caseId, updated_fields: updatedFields, changes };
}


// ─────────────────────────────────────────────────────────────
// Case-Contact Relations (case_relate)
// ─────────────────────────────────────────────────────────────

/**
 * Add a contact to a case.
 *
 * The case_relate table has a uniqueness trigger that throws
 * SQLSTATE 45000 on duplicate (case_id + client_id + type).
 *
 * @param {object} db
 * @param {string} caseId
 * @param {number} contactId
 * @param {string} relateType - 'Primary','Secondary','Other','Bystander'
 * @param {object} [opts]
 * @param {number|null} [opts.userId] acting user for the case.contact_linked
 *   actor (R4/S5). Additive + defaulted — existing callers are unaffected.
 * @returns {{ case_relate_id: number }}
 */
async function addCaseContact(db, caseId, contactId, relateType = 'Primary', { userId = null } = {}) {
  const validTypes = ['Primary', 'Secondary', 'Other', 'Bystander'];
  if (!validTypes.includes(relateType)) {
    throw new Error(`addCaseContact: invalid type "${relateType}". Must be one of: ${validTypes.join(', ')}`);
  }

  try {
    const [result] = await db.query(
      `INSERT INTO case_relate (case_relate_case_id, case_relate_client_id, case_relate_type)
       VALUES (?, ?, ?)`,
      [caseId, contactId, relateType]
    );

    // Trigger: case.contact_linked (fire-and-forget). The intake/petition
    // routes' direct case_relate INSERTs at creation do NOT fire this —
    // case.created covers those.
    domainEvents.emit(db, 'case.contact_linked', {
      case_id: String(caseId),
      contact_id: parseInt(contactId, 10) || null,
      ...(userId != null ? { actor: { user_id: userId } } : {}),
      data: { relate_type: relateType, case_relate_id: result.insertId },
    });

    return { case_relate_id: result.insertId };
  } catch (err) {
    // The uniqueness trigger throws SQLSTATE 45000
    if (err.sqlState === '45000' || err.message.includes('Duplicate entry')) {
      throw new Error(`Contact ${contactId} is already linked to case ${caseId} as ${relateType}`);
    }
    throw err;
  }
}

/**
 * Remove a contact from a case.
 *
 * @param {object} db
 * @param {string} caseId
 * @param {number} contactId
 * @param {object} [opts]
 * @param {number|null} [opts.userId] acting user for the
 *   case.contact_unlinked actor (R4/S5). Additive + defaulted.
 * @returns {{ removed: boolean }}
 */
async function removeCaseContact(db, caseId, contactId, { userId = null } = {}) {
  const [result] = await db.query(
    `DELETE FROM case_relate
     WHERE case_relate_case_id = ? AND case_relate_client_id = ?`,
    [caseId, contactId]
  );

  // Trigger: case.contact_unlinked (fire-and-forget) — only when a row
  // was actually removed.
  if (result.affectedRows > 0) {
    domainEvents.emit(db, 'case.contact_unlinked', {
      case_id: String(caseId),
      contact_id: parseInt(contactId, 10) || null,
      ...(userId != null ? { actor: { user_id: userId } } : {}),
      data: { removed_rows: result.affectedRows },
    });
  }

  return { removed: result.affectedRows > 0 };
}

/**
 * Fetch the contacts related to a case (via case_relate), in a minimal shape
 * suitable for pickers/selects. Mirrors getCase's "clients" include but as a
 * standalone, lightweight query — does NOT load the case row or other
 * sub-entities.
 *
 * Returns rows ordered Primary → Secondary → Other → Bystander, then by name,
 * so a "default to Primary" caller can just take the first row.
 *
 * `portal_used` (0/1) says whether the contact has ANY portal_access_log row
 * — a PIN request or a login counts, i.e. the contact has used or tried to use
 * the client portal. Ask Casey's case-contact cards read it to refuse a
 * demotion / removal that would hide this case from a portal user (A8). One
 * EXISTS per row on idx_pal_contact; additive, so callers that do not read it
 * are unaffected.
 *
 * @param {object} db
 * @param {string} caseId
 * @returns {Promise<Array<{contact_id, contact_name, contact_phone, contact_email, relate_type, relate_id, portal_used}>>}
 */
async function getCaseContacts(db, caseId) {
  const [rows] = await db.query(
    `SELECT
       co.contact_id,
       co.contact_name,
       co.contact_phone,
       co.contact_email,
       cr.case_relate_type AS relate_type,
       cr.case_relate_id   AS relate_id,
       EXISTS (SELECT 1 FROM portal_access_log pal WHERE pal.contact_id = co.contact_id) AS portal_used
     FROM case_relate cr
     JOIN contacts co ON co.contact_id = cr.case_relate_client_id
     WHERE cr.case_relate_case_id = ?
     ORDER BY FIELD(cr.case_relate_type, 'Primary','Secondary','Other','Bystander'),
              co.contact_name`,
    [caseId]
  );
  return rows;
}


// ─────────────────────────────────────────────────────────────
// checkCaseNumberCollision  (Phase 4.1 — adopt-existing)
// ─────────────────────────────────────────────────────────────

/**
 * Collision check for the docket-adopt flow.
 *
 * SHAPE-AGNOSTIC. case_number / case_number_full are opaque free-text
 * varchar(20). This function never parses docket shape — it checks string
 * EQUALITY only. The ##-#####-@@@ docket shape is bankruptcy-specific domain
 * knowledge that lives client-side (splitDocket); the server treats both
 * columns as opaque strings.
 *
 * For each non-empty submitted value, looks for ANY OTHER case
 * (case_id <> :caseId) that already holds that value in EITHER the
 * case_number OR the case_number_full column. Returns the first conflicting
 * row, or null when the docket is free to adopt.
 *
 * NOTE: this is a separate, caller-facing guard — it is deliberately NOT folded
 * into updateCase (a generic column setter used by many callers). Its callers
 * run it first and write via updateCase only on a clean check: PATCH
 * /api/cases/:id/docket, court review's adopt-rerun and, since 2026-11-09,
 * docketWriteRefusal below (PATCH /api/cases/:id and the automation
 * `update_case` function, whenever the write carries a docket column).
 *
 * @param {object} db
 * @param {string} caseId            - the target case (excluded from the search)
 * @param {object} vals
 * @param {?string} vals.case_number
 * @param {?string} vals.case_number_full
 * @returns {Promise<?object>} conflicting row
 *   { case_id, case_number, case_number_full, case_type } or null
 */
async function checkCaseNumberCollision(db, caseId, { case_number = null, case_number_full = null } = {}) {
  // Normalize: trim, treat empty as absent. No shape parsing.
  const submitted = [case_number, case_number_full]
    .map(v => (v == null ? '' : String(v).trim()))
    .filter(v => v !== '');

  // De-dupe (full === short would otherwise produce 2 identical placeholders)
  const uniq = [...new Set(submitted)];
  if (!uniq.length) return null;

  const placeholders = uniq.map(() => '?').join(', ');

  const [rows] = await db.query(
    `SELECT case_id, case_number, case_number_full, case_type
       FROM cases
      WHERE case_id <> ?
        AND ( (case_number      IS NOT NULL AND case_number      <> '' AND case_number      IN (${placeholders}))
           OR (case_number_full IS NOT NULL AND case_number_full <> '' AND case_number_full IN (${placeholders})) )
      LIMIT 1`,
    [caseId, ...uniq, ...uniq]
  );

  return rows.length ? rows[0] : null;
}


// ─────────────────────────────────────────────────────────────
// docketWriteRefusal  (2026-11-09 — the docket guard on generic writers)
// ─────────────────────────────────────────────────────────────

// cases.case_number / case_number_full are varchar(20) (ref/database.sql);
// the session sql_mode is relaxed, so a longer value is stored CUT to 20 and
// the write answers success — while a collision check compares the uncut
// text. Refuse the width first.
const DOCKET_MAX_CHARS = 20;
const DOCKET_FIELDS = ['case_number', 'case_number_full'];
const docketTooLongMessage = (tooLong) =>
  `${tooLong.map(([k, v]) => `${k} is ${[...v].length} characters`).join(', ')} — the column keeps ${DOCKET_MAX_CHARS}`;
const docketConflictMessage = (conflict) =>
  `That docket already belongs to case ${conflict.case_id} (${conflict.case_number_full || conflict.case_number || conflict.case_id}).`;

/**
 * The judge NAME fill updateCase applies alongside a docket write
 * (2026-11-16). Court notices never name the judge — only the full docket's
 * suffix ('26-52466-lsg') does — so a case whose full number arrives with no
 * judge gets the judge from the suffix (lib/caseRoleResolver.judgeFromDocket:
 * exactly one ACTIVE judge role carrying attrs.judge_3, else nothing).
 * courtExecutor fills the court path the same way through its raw writes.
 *
 * Fires only when ALL hold:
 *   - the write carries case_number_full;
 *   - the case's judge text is blank BEFORE the write (a set judge is never
 *     changed — a suffix change on a set judge re-resolves only the link);
 *   - the write leaves it blank (case_judge absent, or sent blank over blank —
 *     a hand clear of a SET judge fails the first rule, so it is respected).
 *
 * Exported so the Ask Casey cards that predict updateCase (docket adopt, case
 * fields, form submit) run the same rule, not a copy. Never throws.
 *
 * @param {object} db
 * @param {object} priorRow  the case row before the write (case_judge read)
 * @param {object} fields    the write (blank dates already normalized)
 * @returns {Promise<{contact_id:number, name:string}|null>}
 */
async function judgeFillFromDocket(db, priorRow, fields) {
  const has = (f) => !!fields && Object.prototype.hasOwnProperty.call(fields, f);
  const blank = (v) => String(v == null ? '' : v).trim() === '';
  if (!has('case_number_full')) return null;
  if (!blank(priorRow && priorRow.case_judge)) return null;
  if (has('case_judge') && !blank(fields.case_judge)) return null;
  // Via the module object (not destructured) so tests can spy on it.
  return require('../lib/caseRoleResolver').judgeFromDocket(db, fields.case_number_full);
}

/**
 * The docket guard for a generic column write (PATCH /api/cases/:id, the
 * automation update_case function). Looks only at the docket columns the
 * write carries: a null / '' (a clear) is checked by nothing; a value over
 * DOCKET_MAX_CHARS code points → { status: 400, message }; a value another
 * case holds in either column (checkCaseNumberCollision — whole-text equality,
 * general_ci + PAD SPACE, no shape parse) → { status: 409, message, conflict }.
 * null when the write may proceed. Nothing is written here, and `fields` is
 * not changed (the caller writes what it was given). The adopt-only guard
 * (refusing to REPLACE a number the case has) is /docket's alone.
 */
async function docketWriteRefusal(db, caseId, fields) {
  if (!fields || typeof fields !== 'object') return null;
  const vals = {};
  for (const k of DOCKET_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(fields, k)) continue;
    const s = fields[k] == null ? '' : String(fields[k]).trim();
    vals[k] = s === '' ? null : s;
  }
  const entries = Object.entries(vals).filter(([, v]) => v != null);
  if (!entries.length) return null;
  const tooLong = entries.filter(([, v]) => [...v].length > DOCKET_MAX_CHARS);
  if (tooLong.length) return { status: 400, message: docketTooLongMessage(tooLong) };
  const conflict = await checkCaseNumberCollision(db, caseId, vals);
  if (conflict) return { status: 409, message: docketConflictMessage(conflict), conflict };
  return null;
}


// ─────────────────────────────────────────────────────────────
// searchCases
// ─────────────────────────────────────────────────────────────

/**
 * Typeahead case search for the CasePicker primitive (Phase 3).
 *
 * Deliberately SEPARATE from listCases — do not converge them later.
 * listCases is display-oriented: it coalesces case_number_full/case_number/
 * case_id into a single `case_number` alias and aggregates ALL related
 * contacts via JSON_ARRAYAGG. The picker needs neither — it needs the raw
 * case_number and case_number_full as distinct fields plus a single Primary
 * contact. Two different consumers, two different shapes.
 *
 * Search targets (combined with OR):
 *   - case_id           exact match on the typed query
 *   - case_number       LIKE %q%
 *   - case_number_full  LIKE %q%
 *   - case_caption      LIKE %q%
 *   - Primary contact name LIKE %q% (EXISTS subquery)
 *
 * Primary contact is resolved via a pre-aggregated subquery picking
 * MIN(case_relate_client_id) among 'Primary' relations. This is
 * deterministic (lowest contact_id), stable across calls, and
 * ONLY_FULL_GROUP_BY-clean: every selected column is either a base column of
 * `cases` (functionally dependent on its PK), or comes from the pre-grouped
 * subquery `p`, or from `contacts pc` keyed on its PK via p.primary_contact_id.
 * No outer GROUP BY is needed because no join in the SELECT can multiply rows:
 *   - `p` is grouped by case_relate_case_id (one row per case)
 *   - `pc` joins on its PK (one row)
 * The name-match lives in an EXISTS subquery in the WHERE clause, so it never
 * contributes rows to the result set.
 *
 * Note on multiple Primaries: case_relate's UNIQUE KEY is
 * (case_id, contact_id, type), so a single contact can't be Primary twice on a
 * case — but two DIFFERENT contacts can both be Primary. MIN(contact_id) picks
 * deterministically among them. If the firm later needs "the actual lead
 * debtor" semantics, that's a data-model change (e.g. a case_relate.is_lead
 * flag), not a search-query change.
 *
 * @param {object} db
 * @param {object} opts
 * @param {string} [opts.q]       - search term; empty/blank → no fetch
 * @param {number} [opts.limit=20] - capped at 50
 * @returns {{ cases: object[], total: number }}
 */
async function searchCases(db, { q = '', limit = 20 } = {}) {
  q = (q == null ? '' : String(q)).trim();
  if (!q) return { cases: [], total: 0 };

  let lim = parseInt(limit, 10);
  if (!Number.isInteger(lim) || lim <= 0) lim = 20;
  if (lim > 50) lim = 50;

  const like = `%${escapeLike(q)}%`;

  const [cases] = await db.query(
    `SELECT
       c.case_id,
       c.case_number,
       c.case_number_full,
       c.case_caption,
       c.case_type,
       c.case_subtype,
       c.case_chapter,
       c.case_stage,
       c.brand_id,
       pc.contact_id   AS primary_contact_id,
       pc.contact_name AS primary_contact_name
     FROM cases c
     LEFT JOIN (
       SELECT case_relate_case_id, MIN(case_relate_client_id) AS primary_contact_id
         FROM case_relate
        WHERE case_relate_type = 'Primary'
        GROUP BY case_relate_case_id
     ) p ON p.case_relate_case_id = c.case_id
     LEFT JOIN contacts pc ON pc.contact_id = p.primary_contact_id
     WHERE c.case_id = ?
        OR c.case_number      LIKE ?
        OR c.case_number_full LIKE ?
        OR c.case_caption     LIKE ?
        OR EXISTS (
             SELECT 1
               FROM case_relate cr2
               JOIN contacts co2 ON co2.contact_id = cr2.case_relate_client_id
              WHERE cr2.case_relate_case_id = c.case_id
                AND cr2.case_relate_type = 'Primary'
                AND co2.contact_name LIKE ?
           )
     ORDER BY (c.case_stage = 'Open') DESC, c.case_open_date DESC, c.case_id DESC
     LIMIT ?`,
    [q, like, like, like, like, lim]
  );

  for (const c of cases) {
    c.caption_adds_info = captionAddsInfo(c.case_caption, c.primary_contact_name);
  }

  return { cases, total: cases.length };
}


// ─────────────────────────────────────────────────────────────
// Dropbox case-folder convention + ensure
// ─────────────────────────────────────────────────────────────
//
// One operation — ensureCaseDropboxFolder — guarantees a case has a Dropbox
// folder and a shared link saved on the entity_folders binding. Called from:
//   - routes/api.intake.js        (post-response, after case creation)
//   - routes/internal/dropbox.js  (the case-page "Create Dropbox Folder"
//                                  repair button — shown when the folder link
//                                  is empty)
//   - internal function storage_ensure_case_folder (workflows; e.g. the
//     Voluntary Petition pipeline for filed cases that never got a folder)
//
// STAGE-AWARE: a case with a docket number (case_number or case_number_full,
// per filing convention short form lands first) is 'active' and gets the
// Active-tree convention + the four staff subfolders; otherwise 'potential'.
// This replaces the old Pabbly behavior of always creating in Potential-BK.
//
// Templates live in app_settings 'storage_folders' (its `case` block) — a JSON
// map keyed by stage, each stage holding per-case_type templates, a
// "default", and a "subfolders" array:
//   {
//     "potential": { "default": "...", "Bankruptcy": "...", "subfolders": [...] },
//     "active":    { "default": "...", "subfolders": [...] }
//   }
// Resolution per stage, most-specific first:
//   map[stage]["Type:Subtype"] ?? map[stage]["Type"] ?? map[stage].default ??
//   hardcoded default; subfolders: map[stage].subfolders ?? hardcoded.
// Composite keys use a colon, e.g. "Bankruptcy:Chapter 7". Note that within
// one template {{case_subtype}} already varies per case — composite keys are
// only needed when the path STRUCTURE differs by subtype.
// No settings row → the constants below. Convention changes are a settings
// edit, not a deploy.
//
// LEADING SPACES IN TEMPLATES ARE SIGNIFICANT (the firm's manual-sort
// convention, e.g. "/  Law Office/   Cases/") — never trim or "clean" them,
// in templates or in substituted values.
//
// Placeholders: {{case_id}} {{case_type}} {{case_subtype}} {{case_number}}
// {{case_number_full}} {{number}} (full ‖ short ‖ case_id) {{lfm_name}}
// {{contact_name}} {{date}} (firm-local YYYY-MM-DD). Unknown placeholders
// pass through literally (visible in the folder name — easy to spot).

/** The storage provider the firm's documents live in (D2 makes this a per-tenant setting). */
const STORAGE_SOURCE = () => require('./documentSourceService').configured();   // D3e: the configured provider (app_settings storage_provider); deferred require (convention)

const DEFAULT_CASE_FOLDER_TEMPLATES = require('../lib/storageDefaults').STORAGE_DEFAULTS.dropbox_case_folder_templates;   // D2: the literals live in ONE place

/**
 * A path SEGMENT may not end in '.' or ' ' — Windows drops both on create, so
 * the Dropbox desktop client and the web app end up disagreeing about the
 * folder's name. Substituted values reach here raw (a contact name, a case
 * subtype), and since org contacts arrived one of them is a legal entity name
 * with a deliberate trailing period: the active subfolder templates end with
 * "{{contact_name}}", which for 'Legacy Signature Properties, Inc.' produces
 * exactly that. Trim per segment, not per path — interior dots are fine.
 */
function _trimPathSegments(path) {
  return String(path)
    .split('/')
    .map(seg => seg.replace(/[. ]+$/, ''))
    .join('/');
}

function _substituteTemplate(template, values) {
  return _trimPathSegments(
    String(template).replace(/\{\{(\w+)\}\}/g, (m, key) => (key in values ? values[key] : m))
  );
}

/**
 * {{case_type_full}} (Fred, 2026-11-17): "Bankruptcy: Ch 12" when both type and
 * subtype are set, the type alone without a subtype, "unknown" without a type.
 * The raw columns — not the "Other" the path template substitutes for a blank
 * case_type — so a template author sees the honest word.
 */
function caseTypeFull(caseType, caseSubtype) {
  const t = caseType == null ? '' : String(caseType).trim();
  const s = caseSubtype == null ? '' : String(caseSubtype).trim();
  if (!t) return 'unknown';
  return s ? `${t}: ${s}` : t;
}

/** The v3 folder tree — app_settings storage_folders parsed to an object, or null (absent / invalid). */
async function _loadFolderTree(db) {
  try {
    const [[sf]] = await db.query(
      "SELECT `value` FROM app_settings WHERE `key` = 'storage_folders' LIMIT 1"
    );
    if (sf?.value) {
      const tree = JSON.parse(sf.value);
      if (tree && typeof tree === 'object' && !Array.isArray(tree)) return tree;
    }
  } catch (err) {
    console.warn(`[CASE_DROPBOX] storage_folders lookup failed: ${err.message}`);
  }
  return null;
}

/**
 * Contact-folder templates (D3c-2): storage_folders.contact = { default, subfolders }
 * when the firm keeps contact folders, else null. `null` in the row, a row
 * without the block, and NO row all mean none: the platform default (the
 * nested contact → case tree, lib/storageDefaults.js) reaches a tenant through
 * the row provisioning writes, never through this code — 4LSG's row says
 * contact: null, and a test world with no rows behaves as 4LSG does.
 */
async function contactFolderTemplates(db) {
  const tree = await _loadFolderTree(db);
  const c = tree ? tree.contact : null;
  return c && typeof c === 'object' && !Array.isArray(c) && typeof c.default === 'string' && c.default.trim() ? c : null;
}

/**
 * Ensure a contact has a provider folder + human link, bound in entity_folders
 * (kind 'contact') — the contact half of the v3 tree (design §6). Lazy: called
 * on first need (a contact-linked file, a case template naming
 * {{contact_folder}}). Idempotent: a bound contact returns its binding. Same
 * adopt-before-create probe as the case folder. Returns { enabled:false } when
 * the firm keeps no contact folders. On storage without human links (D5c-2b)
 * the binding is the PATH: no probe, no link — shared_link is null, see
 * ensureCaseDropboxFolder.
 * @returns {Promise<{enabled:boolean, existed?:boolean, path?:string|null, shared_link?:string|null, folder_existed?:boolean, subfolders_created?:Array}>}
 */
async function ensureContactFolder(db, contactId, { force = false } = {}) {
  const templates = await contactFolderTemplates(db);
  if (!templates) return { enabled: false };
  const storage = require('./documentSourceService').get(STORAGE_SOURCE());   // deferred require (convention)
  const entityFolders = require('./entityFolderService');                   // deferred require (convention)
  const { nowLocal } = require('./timezoneService');

  const bound = await entityFolders.contactFolder(db, contactId);
  if (bound.bound && !force) {
    const path = bound.pathDisplay || bound.pathLower
      || await storage.resolveHumanLink(db, bound.link, { expectFolder: true }, await storage.context(db));
    return { enabled: true, existed: true, path, shared_link: bound.link };
  }

  const [[contact]] = await db.query(
    'SELECT contact_id, contact_name, contact_lfm_name FROM contacts WHERE contact_id = ? LIMIT 1',
    [contactId]
  );
  if (!contact) throw new Error(`ensureContactFolder: contact ${contactId} not found`);

  const values = {
    contact_id:   String(contact.contact_id),
    lfm_name:     contact.contact_lfm_name || 'Unknown',
    contact_name: contact.contact_name || 'Unknown',
    date:         nowLocal().toFormat('yyyy-LL-dd'),
  };
  const path       = _substituteTemplate(templates.default, values);
  const subfolders = (Array.isArray(templates.subfolders) ? templates.subfolders : []).map((t) => _substituteTemplate(t, values));

  const pathBound = entityFolders.noHumanLink();   // D5c-2b: storage without human links — the binding is the path
  // adopt before create (the case folder's rule, same reasons)
  let existingLink = null;
  let existingMeta = null;
  if (!pathBound) {
    try {
      const meta = await storage.stat(db, path);
      if (meta && (meta['.tag'] === 'folder' || meta.folderish || meta.id)) {
        existingMeta = meta;
        existingLink = await storage.ensureSharedLink(db, path);
        console.log(`[CONTACT_FOLDER] adopted pre-existing folder for contact ${contactId}: ${path}`);
      }
    } catch (err) {
      if (!storage.isNotFound(err)) {
        console.warn(`[CONTACT_FOLDER] pre-existing folder probe failed for ${contactId}, creating: ${err.message}`);
      }
    }
  }
  const result = existingLink
    ? { path, existed: true, subfolders_created: [], shared_link: existingLink, external_id: existingMeta && existingMeta.id ? String(existingMeta.id) : null }
    : await (async () => {
        const made = await storage.ensureFolder(db, { path }, pathBound ? { subfolders } : { subfolders, humanLink: true });
        return { path: made.path, existed: made.existed, subfolders_created: made.subfolders, shared_link: pathBound ? null : made.humanLink, external_id: made.externalId || null };
      })();
  if (!pathBound && !result.shared_link) {
    throw new Error(`ensureContactFolder: folder created at "${result.path}" but no shared link returned`);
  }
  if (pathBound && !result.path) {
    throw new Error('ensureContactFolder: the storage provider returned no folder path');
  }
  await entityFolders.setResolved(db, {
    kind: 'contact', id: String(contactId), externalId: result.external_id || null,
    pathLower: result.path ? String(result.path).toLowerCase() : null, pathDisplay: result.path || null,
    humanLink: result.shared_link,
  });
  console.log(`[CONTACT_FOLDER] folder ensured for contact ${contactId}: ${result.path}${result.existed ? ' (folder pre-existed)' : ''}`);
  return { enabled: true, existed: false, path: result.path, shared_link: result.shared_link, folder_existed: result.existed, subfolders_created: result.subfolders_created };
}

async function _loadCaseFolderTemplates(db) {
  // D3c-3 (contract): the case block of the v3 tree — storage_folders =
  // { case: { <stage>: { default, subfolders, "Type:Subtype"… } }, contact: … }
  // (design §6; the firm page's "Folder templates" editor writes it). The
  // legacy key dropbox_case_folder_templates is gone (its row was copied here
  // and deleted by scripts/storageSeamD3c3Contract.js). {} when the row or its
  // case block is absent, so each stage falls to the code default below.
  const tree = await _loadFolderTree(db);
  if (tree && tree.case && typeof tree.case === 'object' && !Array.isArray(tree.case)) return tree.case;
  return {};
}

/**
 * Ensure a case has a Dropbox folder + shared link on its entity_folders binding.
 * Stage-aware (potential vs active by docket-number presence). Idempotent:
 * if the case is already bound to a folder, returns its link without touching Dropbox
 * (pass force: true to create anyway and overwrite the saved link).
 *
 * On storage without human links (capabilities.humanLink === false, D5c-2b)
 * the binding is the folder's PATH: no adopt probe and no shared link are
 * asked for (nobody but the app writes there, so no folder exists unbound),
 * the row is stored with the path and no link, `shared_link` is null and
 * `path` is the folder's path — also in the already-bound return.
 *
 * Names come from the case's PRIMARY contact (case_relate_type 'Primary',
 * falling back to the lowest contact id — the petition-intake convention).
 *
 * @param {object} db
 * @param {string} caseId
 * @param {object} [opts] — { force?: boolean }
 * @returns {Promise<{existed:boolean, stage:string|null, path:string|null,
 *                    shared_link:string|null, folder_existed?:boolean,
 *                    subfolders_created?:Array}>}
 * @throws on unknown case, Dropbox failure, or missing shared link
 */
async function ensureCaseDropboxFolder(db, caseId, { force = false } = {}) {
  const storage = require('./documentSourceService').get(STORAGE_SOURCE());   // deferred require (convention)
  const { nowLocal } = require('./timezoneService');

  const [[caseRow]] = await db.query(
    `SELECT case_id, case_type, case_subtype, case_number, case_number_full
       FROM cases WHERE case_id = ?`,
    [caseId]
  );
  if (!caseRow) throw new Error(`ensureCaseDropboxFolder: case ${caseId} not found`);

  // "Already has a folder" is the binding's word (entity_folders — the record).
  const entityFolders = require('./entityFolderService');   // deferred require (convention)
  const bound = await entityFolders.caseFolderLink(db, caseId);
  if (bound.bound && !force) {
    return { existed: true, stage: null, path: bound.link ? null : bound.path, shared_link: bound.link };
  }
  const pathBound = entityFolders.noHumanLink();   // D5c-2b: storage without human links — the binding is the path

  const [[contact]] = await db.query(
    `SELECT c.contact_id, c.contact_name, c.contact_lfm_name
       FROM case_relate cr
       JOIN contacts c ON c.contact_id = cr.case_relate_client_id
      WHERE cr.case_relate_case_id = ?
      ORDER BY (cr.case_relate_type = 'Primary') DESC, cr.case_relate_client_id ASC
      LIMIT 1`,
    [caseId]
  );

  const shortNum = caseRow.case_number || '';
  const fullNum  = caseRow.case_number_full || '';
  const stage    = (shortNum || fullNum) ? 'active' : 'potential';

  const values = {
    case_id:          caseRow.case_id,
    case_type:        caseRow.case_type || 'Other',
    case_subtype:     caseRow.case_subtype || '',
    case_number:      shortNum,
    case_number_full: fullNum,
    number:           fullNum || shortNum || caseRow.case_id,
    case_type_full:   caseTypeFull(caseRow.case_type, caseRow.case_subtype),
    lfm_name:         contact?.contact_lfm_name || 'Unknown',
    contact_name:     contact?.contact_name || 'Unknown',
    date:             nowLocal().toFormat('yyyy-LL-dd'),
  };

  const settingsMap = await _loadCaseFolderTemplates(db);
  const stageMap    = settingsMap[stage] || {};
  // the code default, per tenant, at the point of use (DEFAULT_CASE_FOLDER_TEMPLATES is the implicit tenant's)
  const codeTemplates = require('../lib/storageDefaults').storageDefault('dropbox_case_folder_templates');
  const template    = stageMap[`${values.case_type}:${values.case_subtype}`]
                   ?? stageMap[values.case_type]
                   ?? stageMap.default
                   ?? codeTemplates[stage].default;
  const subTemplates = Array.isArray(stageMap.subfolders)
    ? stageMap.subfolders
    : codeTemplates[stage].subfolders;

  // D3c-2: {{contact_folder}} = the primary contact's bound folder PATH (the
  // nested contact → case tree; created on demand), resolved only when a
  // template names it — a firm whose templates never do (4LSG) makes no
  // contact-folder call here.
  if (/\{\{contact_folder\}\}/.test([template, ...subTemplates].join('\n'))) {
    if (!contact || contact.contact_id == null) {
      throw new Error(`ensureCaseDropboxFolder: the folder template names {{contact_folder}} but case ${caseId} has no related contact`);
    }
    const cf = await ensureContactFolder(db, contact.contact_id);
    if (!cf.enabled) {
      throw new Error('ensureCaseDropboxFolder: the folder template names {{contact_folder}} but storage_folders.contact is null (the firm keeps no contact folders)');
    }
    values.contact_folder = cf.path;
  }

  const path       = _substituteTemplate(template, values);
  const subfolders = subTemplates.map((t) => _substituteTemplate(t, values));

  // ADOPT AN EXISTING FOLDER BEFORE CREATING ONE.
  //
  // The guard at the top of this function tests the binding — the DB
  // row — not Dropbox. A case whose folder was made by hand under the firm's
  // older naming convention therefore looks folderless, and we would build a
  // second folder beside a full one. That happened on 2026-07-15 to 16 cases
  // whose legacy folders held 114-340 documents apiece.
  //
  // getMetadata on the templated path is one cheap call and closes the common
  // case: the folder is already there (created by an earlier run of this
  // function that died before persisting, or by staff). Adopt it and take its
  // link rather than autorename a duplicate. This does NOT catch a legacy
  // folder under a DIFFERENT name — nothing here can, since the old convention
  // is not derivable from the case row — but it does stop this function from
  // being the thing that creates the duplicate.
  //
  // Storage without human links has no such folder to find: the app is its
  // only writer and a folder there is its binding, so the probe is skipped.
  let existingLink = null;
  let existingMeta = null;
  if (!pathBound) {
    try {
      const meta = await storage.stat(db, path);
      if (meta && (meta['.tag'] === 'folder' || meta.folderish || meta.id)) {
        existingMeta = meta;
        existingLink = await storage.ensureSharedLink(db, path);
        console.log(`[CASE_DROPBOX] adopted pre-existing folder for case ${caseId}: ${path}`);
      }
    } catch (err) {
      if (!storage.isNotFound(err)) {
        console.warn(`[CASE_DROPBOX] pre-existing folder probe failed for ${caseId}, creating: ${err.message}`);
      }
    }
  }

  const result = existingLink
    ? { path, existed: true, subfolders_created: [], shared_link: existingLink, external_id: existingMeta && existingMeta.id ? String(existingMeta.id) : null }
    : await (async () => {
        const made = await storage.ensureFolder(db, { path }, pathBound ? { subfolders } : { subfolders, humanLink: true });
        return { path: made.path, existed: made.existed, subfolders_created: made.subfolders, shared_link: pathBound ? null : made.humanLink, external_id: made.externalId || null };
      })();
  if (!pathBound && !result.shared_link) {
    throw new Error(`ensureCaseDropboxFolder: folder created at "${result.path}" but no shared link returned`);
  }
  if (pathBound && !result.path) {
    throw new Error('ensureCaseDropboxFolder: the storage provider returned no folder path');
  }

  // The binding row IS the record (ref/DOCUMENTS_V3_DESIGN.md §3; D3d-2). The
  // handle comes free from the create reply or the adopt probe; the path is the
  // one the folder was made at.
  await entityFolders.setResolved(db, {
    kind: 'case', id: caseId, externalId: result.external_id || null,
    pathLower: result.path ? String(result.path).toLowerCase() : null, pathDisplay: result.path || null,
    humanLink: result.shared_link,
  });

  console.log(`[CASE_DROPBOX] ${stage} folder ensured for case ${caseId}: ${result.path}${result.existed ? ' (folder pre-existed)' : ''}`);
  return {
    existed: false,
    stage,
    path: result.path,
    shared_link: result.shared_link,
    folder_existed: result.existed,
    subfolders_created: result.subfolders_created,
  };
}



// ─────────────────────────────────────────────────────────────
// listCaseSequences / listCaseWorkflows
// ─────────────────────────────────────────────────────────────
//
// Case-scoped automation lists. Neither sequence_enrollments nor
// workflow_executions carries a case_id — both are contact-scoped — so
// "the case's automations" is defined as the union of automations for the
// case's related contacts, resolved via case_relate. Same aggregation
// convention as the case log view (logService._buildCaseLogWhere, default
// relateFilter) and the tasks include in getCase step 4: relate types
// Primary/Secondary/Other, Bystander excluded.
//
// Row shapes mirror contactService.listContactSequences /
// listContactWorkflows exactly, plus contact_id + contact_name (a case can
// have several related contacts, so each row must say whose automation it
// is). Consumed by public/automation/automationsWidget.html in case mode;
// the contact-scoped twins in contactService stay untouched and serve the
// same widget in contact mode.

const CASE_AUTOMATION_RELATE_TYPES = ['Primary', 'Secondary', 'Other'];

/**
 * Resolve the contact ids whose automations count as "this case's".
 * @returns {number[]|null} null if the case doesn't exist (route 404s);
 *   [] if the case has no qualifying related contacts.
 */
async function _caseAutomationContactIds(db, caseId) {
  const [[caseRow]] = await db.query(
    'SELECT case_id FROM cases WHERE case_id = ?',
    [caseId]
  );
  if (!caseRow) return null;

  const [rels] = await db.query(
    `SELECT case_relate_client_id
       FROM case_relate
      WHERE case_relate_case_id = ?
        AND case_relate_type IN (?)`,
    [caseId, CASE_AUTOMATION_RELATE_TYPES]
  );
  return rels.map(r => r.case_relate_client_id);
}

/**
 * Sequence enrollments across the case's related contacts.
 * Params + envelope mirror contactService.listContactSequences:
 *   { sequences, total, active_total } — rows add contact_id, contact_name.
 */
async function listCaseSequences(db, caseId, {
  limit  = 50,
  offset = 0,
  status = null,
  scope  = 'active',
} = {}) {
  const clientIds = await _caseAutomationContactIds(db, caseId);
  if (clientIds === null) return null;
  if (!clientIds.length)  return { sequences: [], total: 0, active_total: 0 };

  const effectiveStatus = status || (scope === 'active' ? 'active' : null);

  const whereParts  = ['se.contact_id IN (?)'];
  const whereParams = [clientIds];
  if (effectiveStatus) {
    whereParts.push('se.status = ?');
    whereParams.push(effectiveStatus);
  }
  const whereSQL = whereParts.join(' AND ');

  const [sequences] = await db.query(
    `SELECT
       se.id           AS enrollment_id,
       se.template_id,
       se.contact_id,
       co.contact_name,
       se.status,
       se.current_step,
       se.total_steps,
       se.cancel_reason,
       se.enrolled_at,
       se.completed_at,
       se.updated_at,
       st.name         AS template_name,
       st.type         AS template_type,
       (SELECT MIN(sj.scheduled_time)
          FROM scheduled_jobs sj
         WHERE sj.sequence_enrollment_id = se.id
           AND sj.status = 'pending') AS next_step_at
     FROM sequence_enrollments se
     JOIN sequence_templates st ON st.id = se.template_id
     LEFT JOIN contacts co      ON co.contact_id = se.contact_id
     WHERE ${whereSQL}
     ORDER BY se.enrolled_at DESC
     LIMIT ? OFFSET ?`,
    [...whereParams, parseInt(limit, 10), parseInt(offset, 10)]
  );

  const [[{ total }]] = await db.query(
    `SELECT COUNT(*) AS total FROM sequence_enrollments se WHERE ${whereSQL}`,
    whereParams
  );

  const [[{ active_total }]] = await db.query(
    `SELECT COUNT(*) AS active_total
       FROM sequence_enrollments
      WHERE contact_id IN (?) AND status = 'active'`,
    [clientIds]
  );

  return { sequences, total, active_total };
}

/**
 * Workflow executions across the case's related contacts.
 * Params + envelope mirror contactService.listContactWorkflows:
 *   { workflows, total, active_total } — rows add contact_id, contact_name.
 * …and the runs that are about THIS case (workflow_executions.case_id, stamped
 * at creation — lib/workflow_engine.js resolveExecutionLinks), whether or not
 * they name a contact; such a row's contact_id / contact_name may be null.
 * A run tied to neither a related contact nor the case does not appear.
 */
async function listCaseWorkflows(db, caseId, {
  limit  = 50,
  offset = 0,
  status = null,
  scope  = 'active',
} = {}) {
  const clientIds = await _caseAutomationContactIds(db, caseId);
  if (clientIds === null) return null;

  // 'held' (intercept-parked, capture slice) is excluded on purpose — it's an
  // operator diagnostic state, not client automation in flight.
  const NON_TERMINAL = ['active', 'processing', 'delayed'];

  // The case's own runs, plus its related contacts' (none related → the case's alone).
  const scopeSQL    = clientIds.length ? '(we.case_id = ? OR we.contact_id IN (?))' : 'we.case_id = ?';
  const scopeParams = clientIds.length ? [caseId, clientIds] : [caseId];
  const whereParts  = [scopeSQL];
  const whereParams = [...scopeParams];
  if (status) {
    whereParts.push('we.status = ?');
    whereParams.push(status);
  } else if (scope === 'active') {
    whereParts.push('we.status IN (?)');
    whereParams.push(NON_TERMINAL);
  }
  const whereSQL = whereParts.join(' AND ');

  const [workflows] = await db.query(
    `SELECT
       we.id                     AS execution_id,
       we.workflow_id,
       we.contact_id,
       co.contact_name,
       we.case_id,
       we.appt_id,
       we.status,
       we.current_step_number,
       we.steps_executed_count,
       we.cancel_reason,
       we.created_at,
       we.updated_at,
       we.completed_at,
       w.name                    AS workflow_name
     FROM workflow_executions we
     LEFT JOIN workflows w  ON w.id = we.workflow_id
     LEFT JOIN contacts  co ON co.contact_id = we.contact_id
     WHERE ${whereSQL}
     ORDER BY we.created_at DESC
     LIMIT ? OFFSET ?`,
    [...whereParams, parseInt(limit, 10), parseInt(offset, 10)]
  );

  const [[{ total }]] = await db.query(
    `SELECT COUNT(*) AS total FROM workflow_executions we WHERE ${whereSQL}`,
    whereParams
  );

  const [[{ active_total }]] = await db.query(
    `SELECT COUNT(*) AS active_total
       FROM workflow_executions we
      WHERE ${scopeSQL} AND we.status IN (?)`,
    [...scopeParams, NON_TERMINAL]
  );

  return { workflows, total, active_total };
}

// ─────────────────────────────────────────────────────────────
// mergeCases  (2026-08 — case merge)
// ─────────────────────────────────────────────────────────────

/**
 * Merge (absorb) case `loserId` into case `survivorId`.
 *
 * WHY THIS EXISTS: the recurring data shape is a docketless "lead" case
 * (intake info, dropbox, Clio matter id) sitting beside the docketed case it
 * became. Merge repoints every child record, additively fills the survivor's
 * empty columns from the loser, snapshots the loser row into the survivor's
 * log, and deletes the loser.
 *
 * SURVIVOR RULE (docket identity is dual): app children link by case_id, but
 * log rows and 'case_number'-typed events resolve by DOCKET STRING at read
 * time — they cannot be repointed to a different case_id. Therefore:
 *   - If both cases carry a non-empty value in the SAME docket column
 *     (case_number or case_number_full) and the values differ → 409 refuse.
 *     Different dockets = different court cases. Never merged.
 *   - If the loser holds docket values the survivor lacks, they are adopted
 *     onto the survivor (collision-checked against all OTHER cases —
 *     excluding both participants). Docket-form log rows and case_number
 *     events then follow the string automatically.
 *
 * FIELD MERGE IS ADDITIVE (same principle as CaseAdoptDialog): fill
 * survivor's empty columns from loser; never overwrite non-empty.
 *   - Empty = NULL, '', or 0 for numeric columns.
 *   - Conflicts (both non-empty, different) BLOCK the merge (409 with the
 *     conflict list) unless `force` — force means survivor-wins, and the
 *     losing values are still preserved in the snapshot.
 *   - EXCEPT lifecycle columns case_stage / case_status / case_open_date:
 *     these differ on virtually every real merge pair (Open lead vs Filed
 *     case), so they are survivor-wins BY DESIGN — reported, never blocking.
 *   - case_notes / case_alerts: concatenated with a provenance separator.
 *   - case_dropbox (the folder link — the entity_folders binding, D3d-2):
 *     folders can't be merged server-side. Survivor keeps its own; an
 *     UNBOUND survivor adopts the loser's link; a differing loser link is
 *     appended to case_notes so it is never lost.
 *
 * CHILD REPOINTS (loser case_id → survivor case_id), all in one InnoDB
 * transaction:
 *   case_relate      — uniqueness trigger (SQLSTATE 45000) blocks dupes, so
 *                      loser rows whose (client, type) already exist on the
 *                      survivor are DELETEd first, the rest UPDATEd.
 *   appts            — appt_case_id
 *   tasks            — task_link_id  WHERE task_link_type='case'
 *   checklists       — link          WHERE link_type='case'
 *   events           — event_link_id WHERE event_link_type='case'
 *                      ('case_number' rows follow the docket — no touch)
 *   log              — log_link_id + log_link WHERE log_link_type='case'
 *                      AND log_link_id = loser case_id
 *                      (docket-form rows follow the docket — no touch)
 *   log_about        — log_about_id WHERE log_about_type='case' AND
 *                      log_about_id = loser case_id (About-link S2). Same
 *                      docket rule as the primary link above: an about-link
 *                      written against a docket STRING follows the adopted
 *                      docket automatically, so only the case_id form needs
 *                      repointing. Without this the row keeps pointing at a
 *                      deleted case and silently vanishes from BOTH case
 *                      views — the loser is gone and the survivor's
 *                      identifier IN-list never contained the loser's id.
 *   form_submissions — link_id       WHERE link_type='case'
 *   signing_requests — linkable_id   WHERE linkable_type='case'
 *   sequences        — seq_case
 *   court_ai_log     — resolved_case_id
 *   video_views      — case_id
 *   ai_change_log    — entity_id     WHERE entity_type='case'
 *
 * (M1, 2026-08-28) — added after a live audit of every case-keyed column in
 * the schema found six tables three later arcs had introduced without ever
 * being added here. None of them carries a foreign key, so the loser's DELETE
 * would have stranded their rows silently rather than erroring:
 *   case_stage_log             — case_id. Append-only; no unique involves
 *                                case_id, so the loser's stage history joins
 *                                the survivor's and interleaves by entered_at.
 *                                That interleave is NOT inert: the newest row
 *                                of the merged set is the case's POSITION, not
 *                                just its history. See PIPELINE POSITION
 *                                (M1.2) below.
 *   case_requirement_overrides — case_id, SURVIVOR-WINS. UNIQUE (case_id,
 *                                requirement_key): colliding loser rows are
 *                                DELETEd first, the rest UPDATEd. Counts are
 *                                reported as moved + `_dropped`.
 *   case_stage_aged_emitted    — case_id only. Its UNIQUE is (stage_log_id,
 *                                threshold_days), which the case_stage_log
 *                                repoint leaves intact (row ids don't change),
 *                                so no collision is possible. Deleting these
 *                                instead would re-arm already-emitted aged
 *                                thresholds.
 *   entity_folders             — DELETE-ONLY, never repointed. The PK is the
 *                                entity, and it binds a folder the survivor's
 *                                own (survivor-wins) would contradict.
 *   portal_access_log          — case_id. Client-access audit follows the
 *                                surviving case.
 *   workflow_executions        — the case_id COLUMN ONLY (BR6d); init_data and
 *                                variables keep what the starter sent.
 *   trigger_executions         — the case_id COLUMN ONLY. The stored event
 *                                envelope JSON is an immutable historical
 *                                record and is left byte-untouched.
 *
 * With these in place the repoint set covers every case-keyed table in the
 * schema, so the loser's children are preserved BY TRANSFER, not merely by
 * the snapshot below. (documents/document_links are deliberately excluded —
 * they link via document_links.link_type='case' AND link_id, but their
 * path-relation rows are machine-derived from the case's Dropbox folder and
 * would be retracted again by documentService.reconcileCaseFolderLinks on the
 * next sync. Flagged for a decision of its own, not merged in here.)
 *
 * LOSER DISPOSITION: full row JSON + move counts snapshotted via
 * logService.createLogEntry (type 'update', link_type 'case', link_id =
 * survivor; snapshot in log_extra) — THEN hard-deleted. This is the sanctioned
 * exception to the "no DELETE for cases" rule: the legal record survives in
 * the snapshot, attached to the case that absorbed it.
 *
 * The snapshot is the loser ROW's recovery record — it always was, and it
 * never claimed to cover the children. As of M1 the children do not need
 * covering: every case-keyed table is repointed (or, for the one cache table,
 * deliberately dropped), so they are preserved by TRANSFER onto the survivor.
 * What the snapshot's `children` block now records is therefore an account of
 * where each child WENT, per table, including the rows a survivor-wins
 * collision discarded (`<table>_dropped`).
 *
 * ── PIPELINE POSITION (M1.2, 2026-08-29) ──────────────────────────────────
 *
 * INVARIANT: after a merge, the survivor's LATEST case_stage_log row must not
 * contradict the position this merge just settled on the `cases` row
 * (case_stage / case_status / pipeline_phase).
 *
 * case_stage_log is history AND the current-position ORACLE.
 * pipelineService.getPipeline's `current` is the LAST row of
 * `ORDER BY entered_at ASC, id ASC`; advanceStage's `latest` is the FIRST of
 * the same order reversed. `latest` feeds onlyFrom, onlyFromRole,
 * _resolveTarget, the idempotency check and forwardOnly — and the stage it
 * names decides the pipeline_phase advanceStage writes back onto `cases`.
 *
 * So the M1 repoint above moves more than history. The canonical merge pair is
 * a stale docketless LEAD absorbed into the RETAINED case it became, and the
 * lead is the side touched most recently: live (2026-08-29), 72 of the 74
 * phase='case' cases carrying stage history have a newest row OLDER than the
 * newest lead row. Post-repoint those intake rows become the survivor's
 * `latest`, so an automation guarded onlyFromRole:['intake'] — which correctly
 * SKIPPED this case a minute earlier — now MATCHES, advances into an intake
 * stage, and demotes a retained case back into the funnel. That is the T8
 * failure exactly, re-entered through merge.
 *
 * THE FIX: the repoint loop is bracketed by two LIMIT-1 reads of the
 * survivor's latest row (step 1c and step 2b). When the loser's rows end up
 * leading — a newer entered_at, OR an equal one that won the `id` tiebreak —
 * ONE row is appended restoring the survivor's own stage as latest. That row:
 *   · is a DIRECT INSERT on the transaction connection, NEVER a call into
 *     advanceStage (which would take a named lock inside this transaction,
 *     re-run guards, and rewrite `cases`);
 *   · emits NO domain event — case.stage_advanced firing on a bookkeeping row
 *     would start rule cascades over a position that never actually changed;
 *   · touches NO `cases` column. The field rules above already settled
 *     case_stage / case_status / pipeline_phase; this row exists to make the
 *     LOG agree with them, not the reverse.
 *
 * `source` is 'system': case_stage_log.source is
 * enum('manual','system','import') and has no 'merge' member (verified live,
 * 2026-08-29), and this slice adds no SQL. The note carries the identity —
 * `[merge <loserId>] position re-asserted` — so the row is unambiguous
 * without one. Extending the enum is a candidate follow-up migration.
 * The schema carries NO from_* columns (id, case_id, template_id, stage_id,
 * stage_key, case_stage, status_label, entered_at, entered_by, source, note),
 * so there is nothing "from" to copy off the superseded row.
 *
 * RESIDUAL — no position to restore: when the survivor has NO stage history
 * of its own and the loser does, the loser's rows legitimately become the
 * merged case's only position and there is nothing to re-assert. Nothing is
 * written; the plan and merge note carry
 *   case_stage_log_position:
 *     'intake-history-now-leads; no survivor position to re-assert'
 * so the condition is visible rather than silent.
 *
 * ACCEPTED SIDE-EFFECT — the aged clock restarts: the re-assert row is a NEW
 * log row, so days_in_stage (pipelineAdminService.listBoard,
 * lib/internal_functions/system.js emit_stage_aged) is measured from merge
 * time, and case_stage_aged_emitted — keyed on stage_log_id — holds no claims
 * against it, so every aged threshold re-arms from merge time. Accepted: a
 * merge IS activity on the case, and the alternative is leaving an intake row
 * standing as a retained case's position, which is the bug this prevents.
 *
 * RESIDUAL — no pipeline lock: advanceStage serializes per case on the named
 * lock `pipeline_case_<id>`; this path deliberately does not take it (holding
 * it across the whole merge transaction is a much larger surface than the race
 * it closes, and the merge is already racing every other writer of both
 * cases). Merges are rare and operator-initiated; a concurrent advance on the
 * survivor mid-merge is out of scope here.
 *
 * @param {object} db          mysql2 promise pool
 * @param {string} survivorId  case that remains
 * @param {string} loserId     case that is absorbed and deleted
 * @param {object} [opts]
 * @param {boolean} [opts.dryRun=false]  compute the full plan, write nothing
 * @param {boolean} [opts.force=false]   proceed despite blocking conflicts
 *                                       (survivor-wins on those columns)
 * @param {number}  [opts.by=0]          user id for the snapshot log entry
 * @returns {object} {
 *   dry_run, survivor_id, loser_id,
 *   docket:   { adopted: {col: value} },
 *   fields:   { filled: [col…], survivor_wins: [{column,survivor,loser}…],
 *               conflicts: [{column,survivor,loser}…] },   // blocking set
 *             // custom-fields keys appear as 'custom.<key>' in filled and
 *             // conflicts (S3); generated columns never appear at all
 *   notes_appended, alerts_appended, dropbox_noted,
 *   children: { table: rowCount, … , '<table>_dropped': rowCount,
 *               case_relate_deduped, checklists_consolidated,
 *               // M1.2 — the pipeline-position decision. STRINGS, in a map
 *               // whose other values are counts: the confirm dialog's
 *               // `.filter(([, n]) => n > 0)` (public/case.html) drops them,
 *               // which is why the audit trail for this is the merge NOTE and
 *               // log_extra, both of which carry every key verbatim.
 *               case_stage_log_reassert:        'row' | 'warn' | 'none',
 *               case_stage_log_reassert_stage?: stage_key,   // 'row' only
 *               case_stage_log_position?:       warning       // 'warn' only
 *             }
 * }
 * Throws err with .code:
 *   'MERGE_NOT_FOUND'  — either case missing
 *   'MERGE_SELF'       — survivor === loser
 *   'MERGE_DOCKET'     — both hold differing non-empty values in the same
 *                        docket column, OR adopt collision with a third case
 *   'MERGE_BILLING'    — the loser has billing rows; force does not override
 *   'MERGE_CONFLICT'   — blocking field conflicts and !force
 *                        (err.conflicts carries the list)
 */
async function mergeCases(db, survivorId, loserId, { dryRun = false, force = false, by = 0 } = {}) {
  if (!survivorId || !loserId) throw new Error('mergeCases requires survivorId and loserId');
  if (survivorId === loserId) {
    const e = new Error('Cannot merge a case into itself');
    e.code = 'MERGE_SELF';
    throw e;
  }

  const [rows] = await db.query(
    'SELECT * FROM cases WHERE case_id IN (?, ?)',
    [survivorId, loserId]
  );
  const survivor = rows.find(r => r.case_id === survivorId);
  const loser    = rows.find(r => r.case_id === loserId);
  if (!survivor || !loser) {
    const e = new Error(`Case not found: ${!survivor ? survivorId : loserId}`);
    e.code = 'MERGE_NOT_FOUND';
    throw e;
  }
  // Billing: the ledger is append-only and a posted charge keeps its case, so
  // the absorbed case's billing cannot follow it to the survivor — and deleting
  // the case would strand what is owed on it. Refused in the preview too, and
  // not something `force` overrides (ref/BILLING_DESIGN.md).
  const billingRefusal = () => {
    const e = new Error(
      `Case ${loserId} has billing (charges, payments or a balance) and cannot be merged into another case. ` +
      `If the other case has no billing, merge the other way round, so that this case is the one that is kept. ` +
      `When both cases have billing they stay two cases.`
    );
    e.code = 'MERGE_BILLING';
    return e;
  };
  if (await require('./billing/ledger').caseHasBilling(db, loserId)) throw billingRefusal();
  // D3d-2: the folder link rides the rows under its API name, from the binding
  // (the loser's snapshot in the merge log keeps it; the plan below reads it).
  survivor.case_dropbox = await _folderLink(db, survivorId);
  loser.case_dropbox    = await _folderLink(db, loserId);

  // Generated columns (custom-fields S3's cf_ VIRTUAL columns, and any future
  // one) ride along in `SELECT *` but cannot be written — `UPDATE` on one is
  // ERROR 3105. Read FRESH on every merge, never cached: a set that predates
  // a reconcile would miss the column it just added, which is exactly that
  // 3105. GENERATION_EXPRESSION, not EXTRA LIKE '%GENERATED%' — the latter
  // also matches DEFAULT_GENERATED (`custom` itself, every CURRENT_TIMESTAMP
  // default). Merges are rare manual actions; one read is nothing.
  const [genRows] = await db.query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'cases' AND GENERATION_EXPRESSION <> ''`
  );
  const GENERATED = new Set((genRows || []).map(r => String(r.COLUMN_NAME).toLowerCase()));

  // ── helpers ──
  const isEmpty = (v) => v === null || v === undefined || v === '' || v === 0;
  // Normalize for equality comparison. Date objects (mysql2 DATE/DATETIME)
  // compare by ISO string; everything else by String().
  const norm = (v) => {
    if (v instanceof Date) return v.toISOString();
    return String(v);
  };
  const same = (a, b) => norm(a) === norm(b);

  // ── docket guard + adopt plan ──
  // Column-wise, shape-agnostic: for each docket column, both non-empty and
  // different → refuse. Exactly one side non-empty (loser) → adopt.
  const DOCKET_COLS = ['case_number', 'case_number_full'];
  const adopt = {};   // {col: value} to copy loser → survivor
  for (const col of DOCKET_COLS) {
    const sv = isEmpty(survivor[col]) ? null : survivor[col];
    const lv = isEmpty(loser[col])    ? null : loser[col];
    if (sv !== null && lv !== null && !same(sv, lv)) {
      const e = new Error(
        `Docket mismatch on ${col}: survivor='${sv}' vs loser='${lv}'. ` +
        `Different dockets are different court cases — refusing to merge.`
      );
      e.code = 'MERGE_DOCKET';
      throw e;
    }
    if (sv === null && lv !== null) adopt[col] = lv;
  }

  // Adopt collision check against all OTHER cases. Mirrors
  // checkCaseNumberCollision but excludes BOTH participants (the loser
  // legitimately holds these values right now).
  const adoptVals = [...new Set(Object.values(adopt))];
  if (adoptVals.length) {
    const ph = adoptVals.map(() => '?').join(', ');
    const [clash] = await db.query(
      `SELECT case_id, case_number, case_number_full
         FROM cases
        WHERE case_id NOT IN (?, ?)
          AND ( (case_number      IS NOT NULL AND case_number      <> '' AND case_number      IN (${ph}))
             OR (case_number_full IS NOT NULL AND case_number_full <> '' AND case_number_full IN (${ph})) )
        LIMIT 1`,
      [survivorId, loserId, ...adoptVals, ...adoptVals]
    );
    if (clash.length) {
      const e = new Error(
        `Docket adopt collision: case ${clash[0].case_id} already holds one of ` +
        `[${adoptVals.join(', ')}].`
      );
      e.code = 'MERGE_DOCKET';
      throw e;
    }
  }

  // ── field merge plan (additive) ──
  // Special-cased out of the generic pass:
  //   case_id (PK), docket cols (above), notes/alerts (concat),
  //   dropbox (keep + note), generated columns (above — unwritable),
  //   custom (the custom-fields bag — merged per key below; String() of two
  //   objects is '[object Object]' both sides, so the generic pass would call
  //   every pair equal and silently drop the loser's values).
  //   pipeline_phase (T8): system-managed lifecycle column, NOT NULL on both
  //   sides, so a cross-phase merge (the canonical one: a duplicate lead
  //   absorbed into a retained case) would otherwise land in `conflicts` and
  //   409 on a column the user cannot see or reason about. Resolved below.
  const SKIP = new Set(['case_id', ...DOCKET_COLS, 'case_notes', 'case_alerts', 'case_dropbox',
    'pipeline_phase', 'custom']);
  // Survivor-wins BY DESIGN — differ on ~every real pair; never blocking.
  const SILENT_SURVIVOR_WINS = new Set(['case_stage', 'case_status', 'case_open_date']);

  const filled        = {};   // col → loser value to write onto survivor
  const survivorWins  = [];   // reported, non-blocking
  const conflicts     = [];   // blocking (unless force)
  for (const col of Object.keys(loser)) {
    if (SKIP.has(col) || GENERATED.has(col.toLowerCase())) continue;
    const sv = survivor[col];
    const lv = loser[col];
    if (isEmpty(lv)) continue;
    if (isEmpty(sv)) { filled[col] = lv; continue; }
    if (same(sv, lv)) continue;
    const rec = { column: col, survivor: sv, loser: lv };
    if (SILENT_SURVIVOR_WINS.has(col)) survivorWins.push(rec);
    else conflicts.push(rec);
  }

  // ── pipeline_phase (T8) ──
  // Lifecycle is MONOTONIC across a merge: once either participant has
  // retained, the merged case has retained. Survivor-wins would be wrong —
  // absorbing a retained case into a lead would silently demote it back into
  // the intake funnel.
  if (norm(loser.pipeline_phase) === 'case' && norm(survivor.pipeline_phase) !== 'case') {
    filled.pipeline_phase = 'case';
  }

  // ── custom-fields bag (S3; design doc §9 ruling) ──
  // Per key, the generic pass's semantics exactly: absent on the survivor →
  // fill; equal → skip; different → a CONFLICT (column 'custom.<key>'), so a
  // cf_ key blocks like any unlisted core column and `force` keeps the
  // survivor's value. No survivor-wins set and no JSON_MERGE_PATCH (that is
  // silent survivor-wins by construction). "Absent" is the missing key — JSON
  // null is never stored (§3), and 0 / false / '' are values here, unlike the
  // generic isEmpty. Values compare as JSON text (multiselect arrays are
  // stored in option order, so equal sets are equal text). Fills are written
  // with fieldDefs.customAssignment in the SAME UPDATE as the core fills;
  // retired defs' keys merge too (values persist in JSON by design). A key
  // that fails KEY_RE can't have come through the chokepoint and can't go
  // back through it — reported as a conflict rather than a 500.
  const bagOf = (v) => {
    let o = v;
    if (typeof o === 'string') { try { o = JSON.parse(o); } catch { o = null; } }
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  };
  const sBag = bagOf(survivor.custom);
  const lBag = bagOf(loser.custom);
  const customFills = {};
  for (const key of Object.keys(lBag)) {
    const lv = lBag[key];
    if (lv === null || lv === undefined) continue;
    const sv = Object.prototype.hasOwnProperty.call(sBag, key) && sBag[key] !== null ? sBag[key] : null;
    if (!fieldDefs.KEY_RE.test(key)) { conflicts.push({ column: `custom.${key}`, survivor: sv, loser: lv }); continue; }
    if (sv === null) { customFills[key] = lv; continue; }
    if (JSON.stringify(sv) === JSON.stringify(lv)) continue;
    conflicts.push({ column: `custom.${key}`, survivor: sv, loser: lv });
  }

  // ── notes / alerts / dropbox plan ──
  const stamp = new Date().toISOString().slice(0, 10);
  const sep = (what) => `\n\n--- merged from case ${loserId} on ${stamp} (${what}) ---\n`;
  let notesAppend  = '';
  let alertsAppend = '';
  if (!isEmpty(loser.case_notes))  notesAppend  += sep('notes')  + loser.case_notes;
  if (!isEmpty(loser.case_alerts)) alertsAppend += sep('alerts') + loser.case_alerts;

  // The folder link is survivor-wins: an unbound survivor takes the loser's LINK
  // (the binding, link only — the sweep re-resolves it, exactly what copying the
  // column did); a bound survivor keeps its own and the loser's link goes into
  // the notes. Written to entity_folders in step 3, never to a cases column.
  let dropboxNoted = false;
  let folderLinkFill = null;
  if (!isEmpty(loser.case_dropbox)) {
    if (isEmpty(survivor.case_dropbox)) {
      folderLinkFill = loser.case_dropbox;
    } else if (!same(survivor.case_dropbox, loser.case_dropbox)) {
      notesAppend += sep('dropbox folder') + loser.case_dropbox;
      dropboxNoted = true;
    }
  }

  // ── survivor-wins pre-delete: case_requirement_overrides (M1) ──
  // Declared ahead of CHILDREN because the array literal references them
  // (the DEDUPE_* pair below is declared after, and can be — it is read at
  // execution time, not at construction).
  //
  // Same JOIN idiom as DEDUPE_*_SQL, one clause shorter: the collision key is
  // (case_id, requirement_key) — verified live as UNIQUE `uq_case_reqkey` —
  // so a loser row collides exactly when the survivor already holds an
  // override on the same requirement_key. Both bound [survivorId, loserId].
  const OVERRIDE_COLLIDE_COUNT_SQL =
    `SELECT COUNT(*) AS c
       FROM case_requirement_overrides lo
       JOIN case_requirement_overrides so
         ON so.case_id = ? AND so.requirement_key = lo.requirement_key
      WHERE lo.case_id = ?`;
  const OVERRIDE_COLLIDE_DELETE_SQL =
    `DELETE lo
       FROM case_requirement_overrides lo
       JOIN case_requirement_overrides so
         ON so.case_id = ? AND so.requirement_key = lo.requirement_key
      WHERE lo.case_id = ?`;

  // ── M1.2 — survivor pipeline position re-assert (2026-08-29) ────────────
  // Full rationale in the PIPELINE POSITION section of the docblock. Short
  // version: case_stage_log is the current-position oracle, the repoint below
  // hands the survivor the loser's (usually NEWER) intake rows, and that
  // silently moves the case's position backwards into the funnel.
  //
  // Column list is a copy of what advanceStage's INSERT writes, minus the
  // columns a re-assert must NOT inherit (entered_at, entered_by, source,
  // note — this row is stamped at merge time, by the merging user, as system,
  // with its own note). entered_at comes back pre-formatted as a STRING so it
  // can be bound straight into GREATEST() without a Date round-trip through
  // the driver's timezone handling; the format is fixed-width, so the string
  // comparison GREATEST performs is chronologically correct.
  const LATEST_STAGE_LOG_COLS =
    `id, template_id, stage_id, stage_key, case_stage, status_label, ` +
    `DATE_FORMAT(entered_at, '%Y-%m-%d %H:%i:%s') AS entered_at_str`;

  // Survivor only. The ORDER BY is byte-identical to advanceStage's `latest`
  // read on purpose — if that ordering ever changes, this must change with it
  // or the two disagree about which row is current, which is the entire bug.
  const SURVIVOR_LATEST_SQL =
    `SELECT ${LATEST_STAGE_LOG_COLS}
       FROM case_stage_log
      WHERE case_id = ?
      ORDER BY entered_at DESC, id DESC
      LIMIT 1`;

  // DRY-RUN ONLY: simulates the post-repoint state. The repoint rewrites
  // case_id and nothing else — row ids are untouched — so the union of both
  // cases' rows orders EXACTLY as the merged case's rows will.
  const MERGED_LATEST_SQL =
    `SELECT ${LATEST_STAGE_LOG_COLS}
       FROM case_stage_log
      WHERE case_id IN (?, ?)
      ORDER BY entered_at DESC, id DESC
      LIMIT 1`;

  /**
   * 'row'  — the loser's rows now lead AND the survivor had a position of its
   *          own → append one re-assert row.
   * 'warn' — the loser's rows now lead but the survivor had NO history, so
   *          there is no position to restore. Documented residual; reported.
   * 'none' — the survivor's own row still leads, or neither case has history.
   *
   * Compared by ROW ID, not by timestamp: that covers a newer entered_at and
   * an equal entered_at broken by `id DESC` in the same test, which a
   * timestamp comparison would miss.
   */
  const decideReassert = (pre, post) => {
    if (!post) return 'none';
    if (pre && Number(post.id) === Number(pre.id)) return 'none';
    return pre ? 'row' : 'warn';
  };
  const REASSERT_WARN =
    'intake-history-now-leads; no survivor position to re-assert';

  // ── child repoint spec ──
  // [label, countSql, moveSql, pre?]
  //   countSql — always [loserId].
  //   moveSql  — always [survivorId, loserId] (the 'log' label is the one
  //              special case: it binds three, see the repoint loop). NULL
  //              means "this table is never repointed" — the pre-statement is
  //              the whole operation (M1: entity_folders).
  //   pre      — OPTIONAL { countSql, sql }, both bound [survivorId, loserId].
  //              A DELETE run FIRST, inside the transaction, immediately
  //              before this entry's move. It exists for loser rows that
  //              CANNOT move: rows that would violate a UNIQUE key the
  //              survivor already occupies (survivor-wins), or rows in a table
  //              that is never repointed at all. affectedRows lands in
  //              plan.children[`${label}_dropped`], so the merge note reports
  //              kept AND dropped for every such table.
  //
  // WHY A DECLARATIVE 4th SLOT rather than more `label === '…'` branches (M1,
  // 2026-08-28): the 'log' special case already proves a label branch is
  // acceptable, but the two tables added below need branches in BOTH loops
  // (dry-run counts and the real repoint), which is four branches for two
  // tables — and the next UNIQUE-keyed case table would add two more. The
  // optional slot is the smaller diff today and the only one that does not
  // grow. Existing entries are untouched 3-tuples and keep binding exactly as
  // they always have.
  //
  // NOT folded in: step 1's case_relate dedupe-delete, which is the same
  // survivor-wins idea written out ad hoc. It runs before step 1b's checklist
  // consolidation for reasons of its own, and moving it would change ordering
  // that is pinned elsewhere. Left alone deliberately.
  const CHILDREN = [
    ['case_relate',
      `SELECT COUNT(*) AS c FROM case_relate WHERE case_relate_case_id = ?`,
      `UPDATE case_relate SET case_relate_case_id = ? WHERE case_relate_case_id = ?`],
    ['appts',
      `SELECT COUNT(*) AS c FROM appts WHERE appt_case_id = ?`,
      `UPDATE appts SET appt_case_id = ? WHERE appt_case_id = ?`],
    ['tasks',
      `SELECT COUNT(*) AS c FROM tasks WHERE task_link_type = 'case' AND task_link_id = ?`,
      `UPDATE tasks SET task_link_id = ? WHERE task_link_type = 'case' AND task_link_id = ?`],
    ['checklists',
      `SELECT COUNT(*) AS c FROM checklists WHERE link_type = 'case' AND link = ?`,
      `UPDATE checklists SET link = ? WHERE link_type = 'case' AND link = ?`],
    ['events',
      `SELECT COUNT(*) AS c FROM events WHERE event_link_type = 'case' AND event_link_id = ?`,
      `UPDATE events SET event_link_id = ? WHERE event_link_type = 'case' AND event_link_id = ?`],
    ['log',
      `SELECT COUNT(*) AS c FROM log WHERE log_link_type = 'case' AND log_link_id = ?`,
      `UPDATE log SET log_link_id = ?, log_link = ? WHERE log_link_type = 'case' AND log_link_id = ?`],
    // About-link S2. Label is deliberately NOT 'log' — the repoint loop
    // special-cases that label to bind three params (log_link_id + log_link).
    // This entry takes the standard two, [survivorId, loserId].
    ['log_about',
      `SELECT COUNT(*) AS c FROM log WHERE log_about_type = 'case' AND log_about_id = ?`,
      `UPDATE log SET log_about_id = ? WHERE log_about_type = 'case' AND log_about_id = ?`],
    ['form_submissions',
      `SELECT COUNT(*) AS c FROM form_submissions WHERE link_type = 'case' AND link_id = ?`,
      `UPDATE form_submissions SET link_id = ? WHERE link_type = 'case' AND link_id = ?`],
    ['signing_requests',
      `SELECT COUNT(*) AS c FROM signing_requests WHERE linkable_type = 'case' AND linkable_id = ?`,
      `UPDATE signing_requests SET linkable_id = ? WHERE linkable_type = 'case' AND linkable_id = ?`],
    ['sequences',
      `SELECT COUNT(*) AS c FROM sequences WHERE seq_case = ?`,
      `UPDATE sequences SET seq_case = ? WHERE seq_case = ?`],
    ['court_ai_log',
      `SELECT COUNT(*) AS c FROM court_ai_log WHERE resolved_case_id = ?`,
      `UPDATE court_ai_log SET resolved_case_id = ? WHERE resolved_case_id = ?`],
    ['video_views',
      `SELECT COUNT(*) AS c FROM video_views WHERE case_id = ?`,
      `UPDATE video_views SET case_id = ? WHERE case_id = ?`],
    ['ai_change_log',
      `SELECT COUNT(*) AS c FROM ai_change_log WHERE entity_type = 'case' AND entity_id = ?`,
      `UPDATE ai_change_log SET entity_id = ? WHERE entity_type = 'case' AND entity_id = ?`],

    // ── M1 (2026-08-28) — the tables three later arcs added ────────────────
    // This list predates the pipeline engine, the trigger engine, the client
    // portal and the documents sync. A live audit of every case-keyed column
    // in the schema found the six below missing from it. Orphan count is 0
    // TODAY only because no merge loser has yet held a row in any of them —
    // there are no foreign keys on any of these tables, so the loser's DELETE
    // in step 5 would simply have stranded them, silently. The risk grows
    // with pipeline and portal adoption, which is why they are here now.

    // Append-only stage history. No unique key involves case_id (verified:
    // PK id, idx_case_time non-unique), so the loser's history joins the
    // survivor's and interleaves by entered_at — which is the truthful merged
    // account of where the absorbed case had been.
    ['case_stage_log',
      `SELECT COUNT(*) AS c FROM case_stage_log WHERE case_id = ?`,
      `UPDATE case_stage_log SET case_id = ? WHERE case_id = ?`],

    // SURVIVOR-WINS. UNIQUE (case_id, requirement_key): a loser override on a
    // key the survivor has already ruled on cannot move, and the survivor's
    // ruling is the one about the case that continues to exist. Dropped
    // first, the rest repointed. The count above deliberately counts ALL
    // loser rows (the case_relate precedent) — `_dropped` carries the split.
    ['case_requirement_overrides',
      `SELECT COUNT(*) AS c FROM case_requirement_overrides WHERE case_id = ?`,
      `UPDATE case_requirement_overrides SET case_id = ? WHERE case_id = ?`,
      { countSql: OVERRIDE_COLLIDE_COUNT_SQL, sql: OVERRIDE_COLLIDE_DELETE_SQL }],

    // The aged-emission claim table. Its UNIQUE is (stage_log_id,
    // threshold_days) — NOT case_id — and the case_stage_log repoint above
    // changes no row ids, so those claims stay valid and no collision is
    // possible here. Repointing case_id keeps each claim consistent with the
    // (now survivor-owned) log row it claims. DELETING them instead would
    // re-arm every already-emitted threshold and replay the aged events.
    ['case_stage_aged_emitted',
      `SELECT COUNT(*) AS c FROM case_stage_aged_emitted WHERE case_id = ?`,
      `UPDATE case_stage_aged_emitted SET case_id = ? WHERE case_id = ?`],

    // DELETE-ONLY, never repointed. The PK is (kind, id, source), so a repoint
    // collides outright whenever the survivor has a row — but the deeper
    // reason is that this is the case's FOLDER, and the folder link is
    // survivor-wins (the loser's link is adopted only by an UNBOUND survivor —
    // link only, via setHumanLink in step 3 — else preserved into case_notes
    // above). Moving the loser's row would hand the survivor a resolved folder
    // its own link contradicts. `entity_id <> ?` is a structural guard that
    // the survivor's row can never be the one deleted.
    ['entity_folders',
      `SELECT COUNT(*) AS c FROM entity_folders WHERE entity_kind = 'case' AND entity_id = ?`,
      null,
      { countSql: `SELECT COUNT(*) AS c FROM entity_folders WHERE entity_kind = 'case' AND entity_id <> ? AND entity_id = ?`,
        sql:      `DELETE FROM entity_folders WHERE entity_kind = 'case' AND entity_id <> ? AND entity_id = ?` }],

    // Client-access audit trail (plain id PK, no unique on case_id) — it
    // stays attached to the case that survives, or it stops being an audit
    // trail of anything.
    ['portal_access_log',
      `SELECT COUNT(*) AS c FROM portal_access_log WHERE case_id = ?`,
      `UPDATE portal_access_log SET case_id = ? WHERE case_id = ?`],

    // The case_id COLUMN ONLY — deliberately. trigger_executions also stores
    // the firing event's envelope as JSON, and that envelope contains ids
    // too; it is an immutable record of what the engine was handed at the
    // time and is left BYTE-UNTOUCHED. Do not "fix" it to match: rewriting
    // history to say a trigger fired for a case that did not exist yet would
    // make the execution log lie about the past. The indexed column is what
    // the case view queries; that is what moves.
    ['trigger_executions',
      `SELECT COUNT(*) AS c FROM trigger_executions WHERE case_id = ?`,
      `UPDATE trigger_executions SET case_id = ? WHERE case_id = ?`],
    // workflow_executions.case_id (Brands BR6d) — the same rule: the indexed
    // column the case page lists by moves; init_data / variables, which may
    // also hold the loser's id as the starter sent it, are left byte-untouched.
    ['workflow_executions',
      `SELECT COUNT(*) AS c FROM workflow_executions WHERE case_id = ?`,
      `UPDATE workflow_executions SET case_id = ? WHERE case_id = ?`],
  ];

  // ── tagged-checklist consolidation ──
  // checklists.link used to carry a UNIQUE index, which made the repoint below
  // throw ER_DUP_ENTRY and roll the whole merge back whenever both cases had a
  // checklist. That index is gone. The repoint now SUCCEEDS — and leaves the
  // survivor holding two tag='docs_needed' lists, which silently breaks the
  // one-docs-checklist-per-case invariant that api.checklists upsert-items
  // (ORDER BY … LIMIT 1) and portalDocsService both assume.
  //
  // So: for every tag present on BOTH sides, fold the loser's items into the
  // survivor's same-tag list and drop the emptied loser list. UNTAGGED lists
  // are deliberately left alone — they're staff working lists and the survivor
  // legitimately ends up with both.
  //
  // s.kind = l.kind (S1) is load-bearing, not symmetry. uq_link_kind_tag now
  // keys on kind too, so a loser NOTE tagged 'docs_needed' repointing onto a
  // survivor that holds a same-tagged CHECKLIST no longer violates anything —
  // there is nothing to consolidate. Without this clause the join would still
  // match, fold zero items across (a note has none), and DELETE the note. A
  // silent loss of its body, with no error and no count to notice.
  //
  // It does NOT save a note↔NOTE pair, though (S2). Two notes sharing a tag
  // still match on kind, and the item fold below is a no-op on both sides — so
  // the loser would be deleted and its body lost exactly the same way.
  // Excluding notes from consolidation is not available: this runs at step 1b,
  // deliberately AHEAD of the step-2 repoint, and skipping it would carry a
  // same-(link_type, link, kind, tag) note onto the survivor, violate
  // uq_link_kind_tag, and roll the entire merge back. So the loop FOLDS THE
  // BODY instead — the same treatment case_notes already gets above. `l.kind`
  // rides along on the SELECT for that branch.
  const CONSOLIDATE_FIND_SQL =
    `SELECT l.id AS loser_list, s.id AS survivor_list, l.tag, l.kind
       FROM checklists l
       JOIN checklists s
         ON s.link_type = 'case' AND s.link = ? AND s.tag = l.tag
        AND s.kind = l.kind
      WHERE l.link_type = 'case' AND l.link = ? AND l.tag IS NOT NULL`;

  // case_relate dedupe count (rows that would violate the uniqueness trigger
  // and are therefore deleted, not moved).
  const DEDUPE_COUNT_SQL =
    `SELECT COUNT(*) AS c
       FROM case_relate lr
       JOIN case_relate sr
         ON sr.case_relate_case_id  = ?
        AND sr.case_relate_client_id = lr.case_relate_client_id
        AND sr.case_relate_type      = lr.case_relate_type
      WHERE lr.case_relate_case_id = ?`;
  const DEDUPE_DELETE_SQL =
    `DELETE lr
       FROM case_relate lr
       JOIN case_relate sr
         ON sr.case_relate_case_id  = ?
        AND sr.case_relate_client_id = lr.case_relate_client_id
        AND sr.case_relate_type      = lr.case_relate_type
      WHERE lr.case_relate_case_id = ?`;

  // Every fill decided (core + dropbox + custom keys) — built here, after the
  // dropbox plan above can still add to `filled`.
  const filledList = [...Object.keys(filled), ...(folderLinkFill ? [FOLDER_LINK_FIELD] : []), ...Object.keys(customFills).map(k => `custom.${k}`)];

  const plan = {
    dry_run: dryRun,
    survivor_id: survivorId,
    loser_id: loserId,
    docket: { adopted: adopt },
    fields: {
      filled: filledList,
      survivor_wins: survivorWins,
      conflicts,
    },
    notes_appended:  notesAppend  !== '',
    alerts_appended: alertsAppend !== '',
    dropbox_noted:   dropboxNoted,
    children: {},
  };

  // ── conflicts gate ──
  if (conflicts.length && !force && !dryRun) {
    const e = new Error(
      `Merge blocked: ${conflicts.length} field conflict(s) ` +
      `(${conflicts.map(c => c.column).join(', ')}). Retry with force to keep survivor values.`
    );
    e.code = 'MERGE_CONFLICT';
    e.conflicts = conflicts;
    throw e;
  }

  // ── dry run: counts only, no writes ──
  if (dryRun) {
    for (const [label, countSql, moveSql, pre] of CHILDREN) {
      const [[{ c }]] = await db.query(countSql, [loserId]);
      // A never-repointed table moves nothing, and the preview must say so
      // rather than promise a repoint the real merge will not perform. Its
      // rows are reported under `_dropped` below instead.
      plan.children[label] = moveSql ? c : 0;
      if (pre) {
        const [[{ c: dropped }]] = await db.query(pre.countSql, [survivorId, loserId]);
        plan.children[`${label}_dropped`] = dropped;
      }
    }
    const [[{ c: dedupeC }]] = await db.query(DEDUPE_COUNT_SQL, [survivorId, loserId]);
    plan.children.case_relate_deduped = dedupeC;
    const [dupTags] = await db.query(CONSOLIDATE_FIND_SQL, [survivorId, loserId]);
    plan.children.checklists_consolidated = dupTags.length;

    // M1.2 — preview the pipeline-position decision. Two reads, no writes:
    // the survivor's position today, and the position the merged set WOULD
    // have. Same decision function the real path runs, so the preview cannot
    // drift from the behaviour it describes.
    const [[preDry]]  = await db.query(SURVIVOR_LATEST_SQL, [survivorId]);
    const [[postDry]] = await db.query(MERGED_LATEST_SQL, [survivorId, loserId]);
    const decisionDry = decideReassert(preDry, postDry);
    plan.children.case_stage_log_reassert = decisionDry;
    if (decisionDry === 'row') {
      plan.children.case_stage_log_reassert_stage = preDry.stage_key;
    } else if (decisionDry === 'warn') {
      plan.children.case_stage_log_position = REASSERT_WARN;
    }
    return plan;
  }

  // ── execute (single InnoDB transaction) ──
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();

    // 0. Billing, asked again where it holds. The check above read before this
    //    transaction began; a billing write made since would be stranded by the
    //    DELETE below. The billing writer holds the case row FOR SHARE until it
    //    commits, so FOR UPDATE here waits for a write in flight, and the
    //    locking read then sees it; a write that starts later waits for this
    //    transaction and finds no case.
    await conn.query('SELECT case_id FROM cases WHERE case_id = ? FOR UPDATE', [loserId]);
    if (await require('./billing/ledger').caseHasBilling(conn, loserId, { lock: true })) throw billingRefusal();

    // 1. case_relate dedupe-delete (trigger would 45000 on the UPDATE otherwise)
    const [dedupeRes] = await conn.query(DEDUPE_DELETE_SQL, [survivorId, loserId]);
    plan.children.case_relate_deduped = dedupeRes.affectedRows;

    // 1b. tagged-checklist consolidation — MUST run before the repoint in step
    //     2, which would otherwise carry the loser's tagged list across intact.
    //     See CONSOLIDATE_FIND_SQL above for why.
    const [dupTags] = await conn.query(CONSOLIDATE_FIND_SQL, [survivorId, loserId]);
    for (const d of dupTags) {
      // NOTES: no items to fold — the payload is the body. Concatenated onto
      // the survivor's with the same visible separator case_notes uses, so a
      // merged note reads as two dated sections rather than one run-on blob.
      // The loser's `status` is dropped on purpose: a note's status is MANUAL
      // (S1) and the survivor's was set by a human about the survivor's text.
      if (d.kind === 'note') {
        const [[loserNote]] = await conn.query(
          'SELECT body FROM checklists WHERE id = ?', [d.loser_list]
        );
        // An empty-string body is a legitimate title-only note — nothing to
        // carry across, and appending a bare separator would be noise.
        if (loserNote && loserNote.body != null && loserNote.body !== '') {
          await conn.query(
            `UPDATE checklists SET body = CONCAT(IFNULL(body, ''), ?) WHERE id = ?`,
            [sep(`note "${d.tag}"`) + loserNote.body, d.survivor_list]
          );
        }
        await conn.query('DELETE FROM checklists WHERE id = ?', [d.loser_list]);
        // No computeAndSaveStatus: S1's lib guard makes it a no-op on a note,
        // and calling it anyway would imply this status is derived.
        continue;
      }

      // Append after the survivor's existing items. COALESCE because
      // checkitems.position is nullable, and NULL + n is NULL — which would
      // sort the folded-in items to the TOP under `ORDER BY position ASC`.
      const [[{ maxPos }]] = await conn.query(
        'SELECT COALESCE(MAX(position), 0) AS maxPos FROM checkitems WHERE checklist_id = ?',
        [d.survivor_list]
      );
      await conn.query(
        `UPDATE checkitems
            SET checklist_id = ?, position = COALESCE(position, 0) + ?
          WHERE checklist_id = ?`,
        [d.survivor_list, maxPos, d.loser_list]
      );
      // Emptied by the UPDATE above; the FK is ON DELETE CASCADE but there is
      // nothing left to cascade.
      await conn.query('DELETE FROM checklists WHERE id = ?', [d.loser_list]);
      // Folding items in can flip the survivor list incomplete — recompute on
      // `conn` so it rolls back with the rest of the merge.
      await computeAndSaveStatus(conn, d.survivor_list);
    }
    plan.children.checklists_consolidated = dupTags.length;

    // 1c. M1.2 — the survivor's OWN pipeline position, read BEFORE step 2
    //     hands it the loser's stage history. This is the only moment the
    //     survivor's latest row is still identifiable; after the repoint the
    //     two histories are one set.
    const [[preLatest]] = await conn.query(SURVIVOR_LATEST_SQL, [survivorId]);

    // 2. child repoints
    for (const [label, , moveSql, pre] of CHILDREN) {
      // Pre-statement first: drop the loser rows that CANNOT move, so the
      // repoint that follows cannot collide on them. Reported separately —
      // "8 moved, 1 dropped" is the audit trail; "8 moved" alone would hide
      // the row that was discarded.
      if (pre) {
        const [d] = await conn.query(pre.sql, [survivorId, loserId]);
        plan.children[`${label}_dropped`] = d.affectedRows;
      }
      // Never-repointed table (entity_folders): the pre-statement above
      // WAS the operation. Still reported at 0 so the label appears in the
      // merge note like every other child table.
      if (!moveSql) { plan.children[label] = 0; continue; }
      const params = (label === 'log')
        ? [survivorId, survivorId, loserId]     // SET log_link_id=?, log_link=?
        : [survivorId, loserId];
      const [r] = await conn.query(moveSql, params);
      plan.children[label] = r.affectedRows;
    }

    // 2b. M1.2 — re-assert the survivor's position when the loser's rows now
    //     lead. See PIPELINE POSITION in the docblock for why this is not
    //     cosmetic: `latest` is what advanceStage's guards read and what
    //     decides pipeline_phase on the next advance.
    //
    //     Runs AFTER the loop (so it sees the merged set) and BEFORE step 3's
    //     field UPDATE and step 4's snapshot — the snapshot must report the
    //     decision, and step 3 must not be read as the thing this row agrees
    //     with (it is the other way round: the field rules already decided,
    //     this row stops the log from contradicting them).
    const [[postLatest]] = await conn.query(SURVIVOR_LATEST_SQL, [survivorId]);
    const reassert = decideReassert(preLatest, postLatest);
    plan.children.case_stage_log_reassert = reassert;
    if (reassert === 'warn') {
      // Nothing to restore — the survivor never had a position. Reported so
      // the residual is legible in the merge note rather than inferred later.
      plan.children.case_stage_log_position = REASSERT_WARN;
    } else if (reassert === 'row') {
      plan.children.case_stage_log_reassert_stage = preLatest.stage_key;
      // DIRECT INSERT, deliberately. Not advanceStage: that would take a named
      // lock inside this transaction, re-run its guards against history this
      // merge just rewrote, emit case.stage_advanced (rule cascades over a
      // position that never changed), and rewrite `cases` columns step 3 owns.
      //
      // entered_at: merge time, EXCEPT when the row this supersedes is
      // somehow stamped later — then match it and win on the `id` tiebreak
      // (this row's auto-increment id is the highest in the table). No live
      // writer produces a future entered_at today (advanceStage is the only
      // case_stage_log writer and takes the CURRENT_TIMESTAMP default), so
      // GREATEST is belt-and-braces — but a plain NOW() would leave the
      // invariant conditional on that staying true, and the whole point of
      // this row is that the invariant holds unconditionally. COALESCE keeps
      // it NULL-safe: without STRICT_TRANS_TABLES a NULL here would land a
      // zero-date on a NOT NULL column and sort the row to the BOTTOM.
      await conn.query(
        `INSERT INTO case_stage_log
           (case_id, template_id, stage_id, stage_key, case_stage,
            status_label, entered_at, entered_by, source, note)
         VALUES (?, ?, ?, ?, ?, ?, GREATEST(NOW(), COALESCE(?, NOW())), ?, ?, ?)`,
        [
          survivorId,
          preLatest.template_id,
          preLatest.stage_id,
          preLatest.stage_key,
          preLatest.case_stage,
          preLatest.status_label == null ? '' : preLatest.status_label,
          postLatest.entered_at_str,
          by || null,                 // 0 (unauthenticated/system) → NULL,
                                      // advanceStage's entered_by convention
          // source is enum('manual','system','import') — no 'merge' member.
          // The note carries the identity instead. Enum extension is a
          // candidate follow-up migration; this slice adds no SQL.
          'system',
          `[merge ${loserId}] position re-asserted`.slice(0, 255),
        ]
      );
    }

    // 3. survivor field updates (adopted dockets + additive fills + concats)
    const setParts = [];
    const setVals  = [];
    for (const [col, val] of Object.entries({ ...adopt, ...filled })) {
      setParts.push(`\`${col}\` = ?`);
      setVals.push(val);
    }
    if (notesAppend)  { setParts.push('`case_notes` = CONCAT(IFNULL(`case_notes`, \'\'), ?)');   setVals.push(notesAppend); }
    if (alertsAppend) { setParts.push('`case_alerts` = CONCAT(IFNULL(`case_alerts`, \'\'), ?)'); setVals.push(alertsAppend); }
    const customSql = fieldDefs.customAssignment(customFills, []);
    if (customSql) { setParts.push(customSql.sql); setVals.push(...customSql.params); }
    if (setParts.length) {
      await conn.query(
        `UPDATE cases SET ${setParts.join(', ')} WHERE case_id = ?`,
        [...setVals, survivorId]
      );
    }
    // 3b. the folder link an unbound survivor adopts from the loser — the
    //     binding row, link only (D3d-2). The loser's own row was deleted in
    //     step 2 (entity_folders is DELETE-only there), so this never collides.
    if (folderLinkFill) {
      await require('./entityFolderService').setHumanLink(conn, { kind: 'case', id: survivorId, humanLink: folderLinkFill });   // deferred require (convention)
    }

    // 4. snapshot the loser onto the survivor's log (full row in log_extra —
    //    this is the recovery record that sanctions the DELETE below).
    await logService.createLogEntry(conn, {
      type: 'update',
      link_type: 'case',
      link_id: survivorId,
      by,
      subject: `Case merged: ${loserId} absorbed into ${survivorId}`,
      message:
        `Merged case ${loserId}` +
        `${loser.case_number_full || loser.case_number ? ` (${loser.case_number_full || loser.case_number})` : ''}` +
        ` into ${survivorId}. ` +
        `Moved: ${Object.entries(plan.children).map(([t, n]) => `${t}=${n}`).join(', ')}. ` +
        `Filled: ${filledList.join(', ') || 'none'}.` +
        (conflicts.length ? ` Forced past conflicts on: ${conflicts.map(c => c.column).join(', ')}.` : ''),
      extra: {
        merge: {
          loser_snapshot: loser,        // full row — Date objects serialize as ISO
          adopted: adopt,
          filled: filledList,
          survivor_wins: survivorWins,
          forced_conflicts: conflicts,
          children: plan.children,
        },
      },
    });

    // 5. delete the loser (+ any residual case_relate rows — there should be
    //    none after step 1+2, but belt-and-braces).
    await conn.query('DELETE FROM case_relate WHERE case_relate_case_id = ?', [loserId]);
    await conn.query('DELETE FROM cases WHERE case_id = ?', [loserId]);

    await conn.commit();
  } catch (err) {
    try { await conn.rollback(); } catch { /* ignore */ }
    throw err;
  } finally {
    conn.release();
  }

  return plan;
}


module.exports = {
  listCases,
  getCase,
  createCase,
  NOW_FIRM,
  updateCase,
  addCaseContact,
  removeCaseContact,
  getCaseContacts,
  searchCases,
  checkCaseNumberCollision,
  judgeFillFromDocket,
  docketWriteRefusal,
  DOCKET_MAX_CHARS,
  docketTooLongMessage,
  docketConflictMessage,
  ensureCaseDropboxFolder,
  // the code defaults behind app_settings storage_folders.case —
  // read by scripts/storageConfigDump.js so the dump never retypes a path
  DEFAULT_CASE_FOLDER_TEMPLATES,
  caseTypeFull,
  _loadCaseFolderTemplates,
  contactFolderTemplates,
  ensureContactFolder,
  listCaseSequences,
  listCaseWorkflows,
  mergeCases
};