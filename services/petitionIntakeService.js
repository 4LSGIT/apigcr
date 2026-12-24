// services/petitionIntakeService.js
//
/**
 * Petition intake (MIEB Voluntary Petition → case stamping)
 * ---------------------------------------------------------------
 * One implementation, two callers: POST /api/intake/petition
 * (routes/api.intake.petition.js) and the intake_petition workflow function
 * (lib/internal_functions/intake.js, run by the "Court: Voluntary Petition"
 * workflow). Returns { httpStatus, body }; only infrastructure failures throw.
 *
 * Consumes a MIEB "Voluntary Petition" court email and either STAMPS the docket
 * onto the client's waiting (pre-filing) case or creates a new filed case, then
 * ensures BOTH debtors (primary + optional joint spouse) are linked to the case.
 *
 * Does NOT reuse /api/intake/case (whose "docket ⇒ always insert" rule would
 * skip the waiting Open case). The Calendly find-or-reuse flow is untouched.
 *
 * ── DEBTOR ROLES (role-preserving) ──
 *   case_name is "Primary" or "Primary and Joint" / "Primary & Joint". The
 *   first-named debtor is the PRIMARY by filing convention. Primary and joint
 *   are resolved INDEPENDENTLY to their own roles — the joint is never promoted
 *   to Primary even if the primary name matches no contact.
 *
 *   Primary debtor → case_relate 'Primary':
 *     1 match  → use it.
 *     0 match  → create contact, alert (filing for an unknown client).
 *     2+ match → the one who already holds this docket; else the ONLY one with a
 *                recent waiting bankruptcy case of a compatible chapter (used,
 *                and flagged for review); else 409 (don't guess which client a
 *                filing belongs to).
 *   A company name (Inc., LLC, …) is one debtor even when it contains "and",
 *   and is created as an org contact.
 *
 *   Joint debtor (only when case_name has "and"/"&") → case_relate 'Secondary':
 *     1 match  → link it.
 *     0 match  → create contact, link it (routine — a new spouse, no alert).
 *     2+ match → alert + link nothing (ambiguity on the spouse must not block
 *                the filing). [answer 2b]
 *
 * ── IDEMPOTENCY ──
 *   Petition emails re-fire (GAS re-runs, workflow retries). All links go through
 *   ensureRelate(), which skips insertion when a (case, client, type) link
 *   already exists. The docket-collision path is no longer a blind no-op: it
 *   BACKFILLS a missing secondary link (catches cases filed before this feature,
 *   or first-fires that crashed after stamping but before linking the spouse).
 *
 * ── STAGE SEMANTICS ──
 *   Match set is 'Open'/'Pending' (pre-filing) only. 'Filed'/'Closed' are
 *   completed matters → a new petition for that client opens a fresh case.
 *
 * ── INPUT (JSON body) ──
 *   case_name    REQUIRED  "Case Name:" cell. Single or "X and Y" / "X & Y".
 *   case_number  REQUIRED* short docket, e.g. "26-12345" (the real number).
 *   chapter      REQUIRED* "7" | "11" | "13".
 *   file_date    optional  "YYYY-MM-DD"; defaults to today ET.
 *   subject      optional  raw subject; fills case_number/chapter if absent.
 *   * required either directly or via a parseable `subject`.
 *
 * ── RESPONSES ──
 *   200 { action: "stamped"|"created"|"already_filed", id, case_id, primary, secondary, ... }
 *   400 { action: "invalid" } bad/missing input
 *   409 { action: "ambiguous_primary" | "docket_collision" }
 *   500 unexpected (the route's catch)
 *   `review`: sentences for a person to act on; [] when nothing needs one.
 *
 * case_type / case_subtype (2026-06 split): case_type stores the CATEGORY
 * ("Bankruptcy"), case_subtype stores the chapter label ("Chapter 7" /
 * "Chapter 13"). The legacy combined format "Bankruptcy - Ch. X" is no longer
 * written here; DB triggers normalize any stragglers and keep case_chapter
 * (the machine field for BK automation) in sync. Pre-filing cases are plain
 * "Bankruptcy" with an empty subtype.
 * case_number_full left NULL here (derived later from a subsequent email).
 */

const { parseName } = require("../lib/parseName");
const contactService = require("./contactService");
const caseService = require("./caseService"); // custom-fields S6-B — THE case INSERT
const pipelineService = require("./pipelineService");
const domainEvents = require("../lib/domainEvents"); // Trigger T3
const { firmTz } = require("../lib/firmTime");

// ─────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────

const COMPANY_RE = /(?:^|[\s,])(?:inc|incorporated|llc|l\.l\.c|pllc|corp|corporation|company|co|ltd|lp|llp|p\.c)\.?$/i;
const isCompany = (name) => COMPANY_RE.test(String(name).trim());

function splitDebtors(caseName) {
  if (isCompany(caseName)) return [String(caseName).trim()];
  return String(caseName)
    .split(/\s+(?:and|&)\s+/i)
    .map(s => s.trim())
    .filter(Boolean);
}

function parseSubject(subject) {
  const out = { caseNumber: null, chapter: null };
  if (!subject || typeof subject !== "string") return out;
  const num = subject.match(/\b(\d{2}-\d{5})\b/);
  if (num) out.caseNumber = num[1];
  const ch = subject.match(/\bCh\.?\s*(\d{1,2})\b/i)
          || subject.match(/Chapter\s+(\d{1,2})/i);
  if (ch) out.chapter = ch[1];
  return out;
}

function normalizeChapter(raw) {
  if (raw == null) return null;
  const m = String(raw).match(/(\d{1,2})/);
  return m ? m[1] : null;
}

/**
 * Normalize a filing date to 'YYYY-MM-DD'. Accepts:
 *   - "YYYY-MM-DD"  (already canonical)
 *   - "M/D/YYYY" / "MM/DD/YYYY"  (US format, as the MIEB email gives it, e.g. "5/18/2026")
 * Returns the canonical string, or null if absent/unparseable (caller then
 * falls back to today ET). Validates real calendar ranges to reject garbage.
 */
function normalizeFileDate(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (s === "") return null;

  let y, mo, d;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);      // YYYY-MM-DD
  if (m) {
    y = +m[1]; mo = +m[2]; d = +m[3];
  } else if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/))) {  // M/D/YYYY
    mo = +m[1]; d = +m[2]; y = +m[3];
  } else {
    return null;
  }

  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 1900 || y > 2999) return null;
  const pad = n => String(n).padStart(2, "0");
  return `${y}-${pad(mo)}-${pad(d)}`;
}

/** name-LIKE lookup: contact_name LIKE %first%lnameOnly%. */
async function findContactsByName(db, parsed) {
  const first = (parsed.firstName || "").trim();
  const last = (parsed.lnameOnly || "").trim();
  if (!first || !last) return [];
  const [rows] = await db.query(
    `SELECT contact_id, contact_name
       FROM contacts
      WHERE contact_name LIKE CONCAT('%', ?, '%', ?, '%')`,
    [first, last]
  );
  return rows;
}

/**
 * Fetch full contact rows by id (for get_contacts). Returns a Map id→row.
 * Used only when the caller opts in, so Pabbly et al. don't need a second fetch.
 *
 * `custom` (the custom-fields JSON bag) is STRIPPED: this is external egress —
 * containment surface #5 (ref/CUSTOM_FIELDS_DESIGN.md §9). The bag never
 * travels whole; the named cf_ VIRTUAL columns `SELECT *` returns (S3) are
 * the sanctioned per-field form and do go out.
 *
 * `contact_ssn` is deliberately NOT stripped. Fred's ruling 2026-09-24: this
 * payload feeds Form 121 / petition-prep workproduct, the staff use the SSN
 * ruling opened (design doc §10). It is scoped to THIS payload only and sets
 * no precedent — every other outbound flow stays structurally closed.
 */
async function fetchContacts(db, ids) {
  const clean = [...new Set(ids.filter(id => Number.isInteger(id)))];
  if (clean.length === 0) return new Map();
  const placeholders = clean.map(() => "?").join(",");
  const [rows] = await db.query(
    `SELECT * FROM contacts WHERE contact_id IN (${placeholders})`,
    clean
  );
  return new Map(rows.map(({ custom, ...r }) => [r.contact_id, r]));
}

/**
 * Idempotent case_relate link. Inserts (case, client, type) only if absent.
 * Returns { created: bool, case_relate_id? }.
 */
async function ensureRelate(db, caseId, clientId, type) {
  const [exists] = await db.query(
    `SELECT case_relate_id FROM case_relate
      WHERE case_relate_case_id = ? AND case_relate_client_id = ? AND case_relate_type = ?
      LIMIT 1`,
    [caseId, clientId, type]
  );
  if (exists.length) return { created: false, case_relate_id: exists[0].case_relate_id };
  const [r] = await db.query(
    `INSERT INTO case_relate (case_relate_case_id, case_relate_client_id, case_relate_type)
     VALUES (?, ?, ?)`,
    [caseId, clientId, type]
  );
  return { created: true, case_relate_id: r.insertId };
}

/**
 * Resolve the JOINT/secondary debtor against an already-resolved case, applying
 * answer 2b (ambiguous → alert + link nothing). Creates the contact if absent.
 * Skips if the joint resolves to the same contact as the primary, or its name
 * doesn't parse to usable parts. Returns a summary object for the response.
 */
async function resolveAndLinkSecondary(db, jointParsed, caseId, primaryContactId, ctx) {
  const result = { present: true, status: null, contact_id: null, linked: false, name: ctx.rawName };

  if (!jointParsed || !jointParsed.firstName || !jointParsed.lnameOnly) {
    result.status = "unparseable";
    console.log(`[petition] joint debtor "${ctx.rawName}" did not parse to usable name parts (docket ${ctx.docket}) — skipped`);
    return result;
  }

  const matches = await findContactsByName(db, jointParsed);

  if (matches.length >= 2) {
    // 2b: alert, link nothing, do not block.
    result.status = "ambiguous";
    console.log(
      `[petition] AMBIGUOUS joint debtor "${ctx.rawName}" (docket ${ctx.docket}): ` +
      `${matches.length} matches [${matches.map(m => m.contact_id).join(", ")}] — linked nothing; needs human review`
    );
    result.candidates = matches.map(m => ({ contact_id: m.contact_id, contact_name: m.contact_name }));
    return result;
  }

  let secondaryId;
  if (matches.length === 1) {
    secondaryId = matches[0].contact_id;
    result.status = "matched";
  } else {
    const created = await contactService.createContact(db, {
      fname: jointParsed.firstName,
      mname: jointParsed.middleName,
      lname: jointParsed.lastName,
      phone: "",
      email: "",
      type: "Client",
    });
    secondaryId = created.contact_id;
    result.status = "created";
  }

  if (secondaryId === primaryContactId) {
    // Same person parsed as both — don't link the same contact twice.
    result.status = "same_as_primary";
    result.contact_id = secondaryId;
    console.log(`[petition] joint debtor resolved to the primary contact ${secondaryId} (docket ${ctx.docket}) — secondary link skipped`);
    return result;
  }

  const link = await ensureRelate(db, caseId, secondaryId, "Secondary");
  result.contact_id = secondaryId;
  result.linked = link.created;            // false if it already existed (backfill no-op)
  result.already_linked = !link.created;
  return result;
}

/**
 * Two or more contacts share the debtor's name. Pick one only on evidence:
 *   docket — exactly one is Primary on the case that already carries this docket
 *            (a repeat delivery);
 *   open_case — exactly one is Primary on a pre-filing bankruptcy case opened in
 *            the last year whose chapter is blank or this one. The year matters:
 *            old imports left hundreds of stale 'Open' cases.
 * Returns { contactId, by } or null.
 */
async function pickByCase(db, ids, caseNumber, chapter) {
  const [held] = await db.query(
    `SELECT DISTINCT cr.case_relate_client_id AS client_id
       FROM case_relate cr
       JOIN cases c ON c.case_id = cr.case_relate_case_id
      WHERE cr.case_relate_type = 'Primary'
        AND cr.case_relate_client_id IN (?)
        AND (c.case_number = ? OR c.case_number_full = ?)`,
    [ids, caseNumber, caseNumber]
  );
  if (held.length === 1) return { contactId: held[0].client_id, by: "docket" };
  if (held.length) return null;

  const [waiting] = await db.query(
    `SELECT DISTINCT cr.case_relate_client_id AS client_id
       FROM case_relate cr
       JOIN cases c ON c.case_id = cr.case_relate_case_id
      WHERE cr.case_relate_type = 'Primary'
        AND cr.case_relate_client_id IN (?)
        AND c.case_stage IN ('Open', 'Pending')
        AND c.case_type = 'Bankruptcy'
        AND c.case_open_date >= DATE_SUB(CURDATE(), INTERVAL 1 YEAR)
        AND (c.case_subtype IS NULL OR c.case_subtype = '' OR c.case_subtype = ?)`,
    [ids, `Chapter ${chapter}`]
  );
  return waiting.length === 1 ? { contactId: waiting[0].client_id, by: "open_case" } : null;
}

/** What a person must finish about the joint debtor, as 0 or 1 sentences. */
function secondaryReview(secondary) {
  if (secondary.status === "ambiguous") {
    return [`More than one contact is named "${secondary.name}" (contacts ${secondary.candidates.map(m => m.contact_id).join(", ")}). The joint debtor was not linked to the case.`];
  }
  if (secondary.status === "unparseable") {
    return [`The joint debtor's name "${secondary.name}" could not be read. The joint debtor was not linked to the case.`];
  }
  return [];
}

// ─────────────────────────────────────────
// processPetition
// ─────────────────────────────────────────
/**
 * @param {object} db
 * @param {object} input  the INPUT fields above, plus get_contacts
 * @returns {Promise<{ httpStatus: number, body: object }>}
 */
async function processPetition(db, input) {
  const invalid = (message) => ({ httpStatus: 400, body: { status: "error", action: "invalid", message, review: [message] } });
  const review = [];

  // ── Input reconciliation ──
  const caseName = (typeof input.case_name === "string") ? input.case_name.trim() : "";
  const fromSubject = parseSubject(input.subject);

  let caseNumber = (typeof input.case_number === "string") ? input.case_number.trim() : "";
  if (!caseNumber && fromSubject.caseNumber) caseNumber = fromSubject.caseNumber;

  let chapter = normalizeChapter(input.chapter) || normalizeChapter(fromSubject.chapter);

  // file_date: accept M/D/YYYY or YYYY-MM-DD; null → fall back to today ET.
  const fileDate = normalizeFileDate(input.file_date);
  if (input.file_date != null && String(input.file_date).trim() !== "" && fileDate === null) {
    return invalid("file_date must be YYYY-MM-DD or M/D/YYYY");
  }

  if (!caseName)   return invalid("case_name is required");
  if (!caseNumber) return invalid("case_number is required (or supply a parseable subject)");
  if (caseNumber.length > 20) return invalid("case_number exceeds 20 chars");
  if (!chapter)    return invalid("chapter is required (or supply a parseable subject)");

  // 2026-06 split: category in case_type, chapter label in case_subtype.
  // case_chapter (set separately below) remains the machine field.
  const caseType    = "Bankruptcy";
  const caseSubtype = `Chapter ${chapter}`;
  const fileDateSql = fileDate ? "?" : "CONVERT_TZ(NOW(), 'UTC', ?)";
  const fileDateParam = fileDate ? [fileDate] : [firmTz()];

  // Opt-in: return full contact row(s) so the caller needn't re-fetch.
  // Accepts get_contacts (preferred) or getContacts; truthy "true"/1/true.
  const gcRaw = input.get_contacts != null ? input.get_contacts : input.getContacts;
  const getContacts = gcRaw === true || gcRaw === 1 || gcRaw === "true" || gcRaw === "1";

  // ── Parse debtors ──
  const debtors = splitDebtors(caseName);
  const primaryParsed = parseName(debtors[0] || "");
  const jointRaw = debtors[1] || null;
  const jointParsed = jointRaw ? parseName(jointRaw) : null;

  // ─────────────────────────────────────
  // STEP 1 — Resolve PRIMARY contact (role: Primary)
  // ─────────────────────────────────────
  let contactId = null;
  let primaryStatus = null;   // 'matched' | 'matched_by_docket' | 'matched_by_open_case' | 'created'
  const primaryMatches = await findContactsByName(db, primaryParsed);

  const picked = primaryMatches.length >= 2
    ? await pickByCase(db, primaryMatches.map(m => m.contact_id), caseNumber, chapter)
    : null;

  if (primaryMatches.length >= 2 && !picked) {
    console.log(
      `[petition] AMBIGUOUS primary contact for "${debtors[0]}" (docket ${caseNumber}): ` +
      `${primaryMatches.length} matches [${primaryMatches.map(m => m.contact_id).join(", ")}] — needs human review`
    );
    return { httpStatus: 409, body: {
      status: "error",
      action: "ambiguous_primary",
      message: `multiple contacts match primary debtor "${debtors[0]}" — needs human review`,
      candidates: primaryMatches.map(m => ({ contact_id: m.contact_id, contact_name: m.contact_name })),
      docket: caseNumber,
      review: [`More than one contact is named "${debtors[0]}" (contacts ${primaryMatches.map(m => m.contact_id).join(", ")}), so no case was updated.`],
    } };
  }

  if (picked) {
    contactId = picked.contactId;
    primaryStatus = `matched_by_${picked.by}`;
    if (picked.by === "open_case") {
      review.push(`More than one contact is named "${debtors[0]}" (contacts ${primaryMatches.map(m => m.contact_id).join(", ")}). ` +
        `Contact ${contactId} was used: the only one with a recent open bankruptcy case.`);
    }
  } else if (primaryMatches.length === 1) {
    contactId = primaryMatches[0].contact_id;
    primaryStatus = "matched";
  } else {
    console.log(
      `[petition] NO primary contact match for "${debtors[0]}" (docket ${caseNumber}) — ` +
      `creating new contact; needs human review`
    );
    const created = await contactService.createContact(db, isCompany(debtors[0]) ? {
      kind: "org", org_name: debtors[0], phone: "", email: "", type: "Client",
    } : {
      fname: primaryParsed.firstName,
      mname: primaryParsed.middleName,
      lname: primaryParsed.lastName,
      phone: "",
      email: "",
      type: "Client",
    });
    contactId = created.contact_id;
    primaryStatus = "created";
    review.push(`No contact was named "${debtors[0]}", so a new contact (${contactId}) was created with no phone or email.`);
  }

  // ─────────────────────────────────────
  // STEP 2 — Docket collision check
  // ─────────────────────────────────────
  const [clash] = await db.query(
    `SELECT c.case_id, cr.case_relate_client_id AS client_id
       FROM cases c
       LEFT JOIN case_relate cr
              ON cr.case_relate_case_id = c.case_id
             AND cr.case_relate_type = 'Primary'
      WHERE (c.case_number      IS NOT NULL AND c.case_number      <> '' AND c.case_number      = ?)
         OR (c.case_number_full IS NOT NULL AND c.case_number_full <> '' AND c.case_number_full = ?)
      LIMIT 1`,
    [caseNumber, caseNumber]
  );

  if (clash.length) {
    const c = clash[0];
    if (c.client_id != null && c.client_id === contactId) {
      // Already filed under this client → idempotent, but BACKFILL secondary.
      await ensureRelate(db, c.case_id, contactId, "Primary"); // safety; normally present
      let secondary = { present: !!jointParsed };
      if (jointParsed) {
        secondary = await resolveAndLinkSecondary(
          db, jointParsed, c.case_id, contactId,
          { rawName: jointRaw, docket: caseNumber }
        );
      }
      let contactsBlock = {};
      if (getContacts) {
        const map = await fetchContacts(db, [contactId, secondary.contact_id]);
        contactsBlock = {
          primary_contact: map.get(contactId) || null,
          secondary_contact: secondary.contact_id ? (map.get(secondary.contact_id) || null) : null,
        };
      }
      return { httpStatus: 200, body: {
        status: "success",
        message: `case ${c.case_id} already filed under docket ${caseNumber}` +
          (secondary.linked ? "; backfilled secondary link" : ""),
        action: "already_filed",
        id: c.case_id,
        case_id: c.case_id,
        contact_id: contactId,
        docket: caseNumber,
        primary: { contact_id: contactId, status: primaryStatus },
        secondary,
        review: review.concat(secondaryReview(secondary)),
        ...contactsBlock,
      } };
    }
    console.log(
      `[petition] DOCKET COLLISION: ${caseNumber} already on case ${c.case_id} ` +
      `(client ${c.client_id}) but petition resolved to client ${contactId} — needs human review`
    );
    return { httpStatus: 409, body: {
      status: "error",
      action: "docket_collision",
      message: `docket ${caseNumber} already in use by case ${c.case_id} for a different client — needs human review`,
      conflict: { case_id: c.case_id, client_id: c.client_id },
      resolved_contact_id: contactId,
      review: review.concat(`Docket ${caseNumber} is already on case ${c.case_id}, whose client is not contact ${contactId} ("${debtors[0]}"). Nothing was changed.`),
    } };
  }

  // ─────────────────────────────────────
  // STEP 3 — Find the waiting (pre-filing) case
  // ─────────────────────────────────────
  // case_type match is plain equality. The former
  // `OR c.case_type LIKE 'Bankruptcy - Ch%'` branch matched the legacy
  // combined format, removed after the 2026-06 case_type/case_subtype split
  // (backfill + normalize triggers guarantee the plain category).
  const [existing] = await db.query(
    `SELECT c.case_id, c.case_type
       FROM cases c
       LEFT JOIN case_relate cr ON c.case_id = cr.case_relate_case_id
      WHERE cr.case_relate_client_id = ?
        AND cr.case_relate_type = 'Primary'
        AND c.case_stage IN ('Open', 'Pending')
        AND c.case_type = 'Bankruptcy'
      ORDER BY c.case_open_date DESC
      LIMIT 1`,
    [contactId]
  );

  let caseId;
  let action;

  if (existing.length) {
    // ── STAMP the waiting case ──
    caseId = existing[0].case_id;
    action = "stamped";
    await db.query(
      `UPDATE cases
          SET case_number  = ?,
              case_type    = ?,
              case_subtype = ?,
              case_chapter = ?,
              case_stage   = 'Filed',
              case_status  = 'Filed',
              case_file_date = ${fileDateSql}
        WHERE case_id = ?`,
      [caseNumber, caseType, caseSubtype, chapter, ...fileDateParam, caseId]
    );
    // Primary link already exists (case was found via it); ensure for safety.
    await ensureRelate(db, caseId, contactId, "Primary");
  } else {
    // ── CREATE a new Filed case ──
    //
    // caseService.createCase is THE case INSERT (S6-B): it mints the id,
    // retries on collision, gates the columns, and stamps the S6
    // custom-field defaults. Deliberately not reached from the "STAMP the
    // waiting case" branch above — that UPDATEs a case that already exists,
    // and a default applies at birth only.
    action = "created";
    review.push("No open bankruptcy case was waiting for this client, so a new filed case was created. Check that it is not a duplicate.");
    const created = await caseService.createCase(db, {
      case_open_date: caseService.NOW_FIRM,
      case_file_date: fileDate || caseService.NOW_FIRM,
      case_type:      caseType,
      case_subtype:   caseSubtype,
      case_chapter:   chapter,
      case_stage:     "Filed",
      case_status:    "Filed",
      case_number:    caseNumber,
    });
    caseId = created.case_id;
    await ensureRelate(db, caseId, contactId, "Primary");

    // Trigger: case.created (fire-and-forget). The 'filed' stage advance
    // below separately emits case.stage_advanced.
    domainEvents.emit(db, 'case.created', {
      case_id: caseId,
      contact_id: parseInt(contactId, 10) || null,
      source: 'petition',
      data: {
        case_id:      caseId,
        case_type:    caseType,
        case_subtype: caseSubtype ?? null,
        case_chapter: chapter ?? null,
        case_number:  caseNumber ?? null,
        // Stamped defaults (S6-B), in the COLUMN's shape — so this envelope
        // and contact.created agree for every type. Additive only.
        ...created.custom_fields,
      },
    });
  }

  // ─────────────────────────────────────
  // STEP 3b — Pipeline: advance to the 'filed' stage
  // ─────────────────────────────────────
  // Runs once for BOTH branches, after case_subtype is written (resolveTemplate
  // is a pure function of case_type/case_subtype, so it must read the new value).
  // Non-fatal by design: untemplated subtypes (e.g. Chapter 11) resolve to the
  // intake template, which has no 'filed' stage — advanceStage throws 400 and the
  // legacy case_stage/case_status stamps above stand as the fallback.
  // On success advanceStage overwrites case_status with the stage internal_label
  // ('Filed'), sets case_rec from the stage default_rec, and appends a
  // case_stage_log row; repeat deliveries no-op via its idempotency guard.
  try {
    await pipelineService.advanceStage(db, caseId, "filed", {
      userId: null,
      note: "Petition filed (auto)",
      source: "system",
    });
  } catch (err) {
    console.error("petition advance_stage failed (non-fatal):", err.message);
  }

  // ─────────────────────────────────────
  // STEP 4 — Resolve + link SECONDARY debtor (role: Secondary)
  // ─────────────────────────────────────
  let secondary = { present: !!jointParsed };
  if (jointParsed) {
    secondary = await resolveAndLinkSecondary(
      db, jointParsed, caseId, contactId,
      { rawName: jointRaw, docket: caseNumber }
    );
  }

  // ─────────────────────────────────────
  // STEP 5 — Log
  // ─────────────────────────────────────
  await db.query(
    `INSERT INTO log (log_type, log_date, log_link, log_by, log_data)
     VALUES ('update', CONVERT_TZ(NOW(), 'UTC', ?), ?, 0, ?)`,
    [
      firmTz(),
      caseId,
      JSON.stringify({
        action: action === "stamped" ? "petition_stamped" : "petition_case_created",
        case_number: caseNumber,
        case_type: caseType,
        case_subtype: caseSubtype,
        chapter,
        primary: { contact_id: contactId, status: primaryStatus },
        secondary: jointParsed
          ? { status: secondary.status, contact_id: secondary.contact_id, linked: secondary.linked }
          : null,
      }),
    ]
  );

  let contactsBlock = {};
  if (getContacts) {
    const map = await fetchContacts(db, [contactId, secondary.contact_id]);
    contactsBlock = {
      primary_contact: map.get(contactId) || null,
      secondary_contact: secondary.contact_id ? (map.get(secondary.contact_id) || null) : null,
    };
  }

  return { httpStatus: 200, body: {
    status: "success",
    message:
      action === "stamped"
        ? `docket ${caseNumber} stamped onto case ${caseId}; stage → Filed`
        : `no waiting case found; created filed case ${caseId} under docket ${caseNumber}`,
    action,
    id: caseId,
    case_id: caseId,
    contact_id: contactId,
    case_type: caseType,
    case_subtype: caseSubtype,
    chapter,
    primary: { contact_id: contactId, status: primaryStatus },
    secondary,
    review: review.concat(secondaryReview(secondary)),
    ...contactsBlock,
  } };
}

module.exports = { processPetition };
