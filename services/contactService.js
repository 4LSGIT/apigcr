// services/contactService.js
//
/**
 * Contact Service
 * services/contactService.js
 *
 * CRUD for the contacts table. The "get one" function returns the
 * contact plus all related entities (cases, appts, tasks, log, sequences,
 * phones, emails, addresses).
 *
 * Important:
 *   - contact_name, contact_lfm_name, contact_rname are trigger-computed
 *     from fname/mname/lname — never write to them directly
 *   - contact_ssn is an ordinary column: getContact returns it (SELECT *),
 *     listContacts does not (named columns — the bulk-fetch carve-out, a
 *     payload-size choice, not a secrecy one). See AI_CONTEXT on the 2026-09-24
 *     SSN ruling before "hardening" either one.
 *   - The after_contact_update trigger auto-logs changes — don't double-log
 *   - contact_phone is char(10) — normalize input (strip formatting)
 *   - contact_email is lowercased on write — equality is case-insensitive
 *
 * Slice-2 dual-write:
 *   - contact_phone   writes propagate to contact_phones
 *   - contact_email   writes propagate to contact_emails
 *   - contact_address/city/state/zip writes propagate to contact_addresses
 *   - contact_phone2 / contact_email2 are NOT propagated (vestigial; new
 *     code should use the child-table endpoints to add secondary numbers)
 *
 * Slice-3 Stage A: PATCH /api/contacts/:id now accepts nested
 *   `phones` / `emails` / `addresses` arrays alongside scalar fields and
 *   reconciles them transactionally. See _planPhones / _applyPhonePlan
 *   (and the parallel email/address helpers) below. When an aggregate
 *   array is provided for a kind, the legacy single-value propagator for
 *   that kind is SKIPPED — the reconciler is the source of truth.
 *
 * Dual-write asymmetry vs. the new POST /api/contact-{phones,emails,addresses}
 * routes:
 *   - LEGACY propagation (via this service) for phones/emails always behaves
 *     as force=true for global active-uniqueness collisions — the legacy
 *     form has no UI surface to confirm a transfer, so silently transferring
 *     is the only workable default. Addresses have no collision logic in
 *     either path (multiple contacts may share an address).
 *   - NEW direct phone/email API defaults to force=false and returns 409
 *     with a conflict payload; caller opts in via ?force=true. This
 *     asymmetry is intentional and load-bearing.
 *   - AGGREGATE PATCH route (Slice 3 Stage A) defaults to force=false and
 *     surfaces conflicts as a 409 with a structured `conflicts` array so
 *     the UI can offer a transfer-confirmation modal. Same opt-in via
 *     ?force=true; one flag covers all conflicts in the payload.
 *
 * CONSENT (YisraMail P1, ref/YISRAMAIL_DESIGN.md §4.4): sms_optout /
 * email_optout are a CACHE of the destination's consent state
 * (comm_consent_state) for one release. Every write goes through
 * optoutService on the SAME transaction connection, row lock first, then the
 * state (lock order):
 *   - every row these paths create is written, then optoutService.bornRow
 *     sets its flag from the state (a transfer donor's or a corrected row's
 *     flag carries — see bornRow); never an opt-in;
 *   - the aggregate reconciler's flag on a kept row goes through the
 *     three-way compare (decideRowFlag: sent vs the form's `*_optout_base`
 *     vs the current state) — a resent stale value records nothing, a stale
 *     decision is a 409 consent_changed — then applyRowDecision;
 *   - an opt-in needs a signed-in user (updateContact's consentActor).
 *
 * Address propagation shape diverges from phone/email: the legacy form
 * sends partial updates (e.g. {contact_city: 'Detroit'} alone), and
 * addresses are EDITED IN PLACE on the primary-active row rather than
 * ended-and-re-inserted. The "moved vs typo" ambiguity makes this the
 * right default; phone/email get end+insert because their values
 * function as identifiers.
 *
 * Usage:
 *   const contactService = require('../services/contactService');
 *   const { contact, cases, appts, tasks, log } = await contactService.getContact(db, 123);
 */
const {
  recomputePrimaryPhone,
  recomputePrimaryEmail,
  recomputePrimaryAddress,
} = require('../lib/contactMirror');

const phoneSvc = require('./contactPhoneService');
const emailSvc = require('./contactEmailService');
const addrSvc  = require('./contactAddressService');
const logService = require('./logService');
const { retryOnDeadlock } = require('../lib/withTransaction');
const { generateToken } = require('../lib/token');
const { blankDatesToNull } = require('../lib/blankDateToNull');
const { assertNoteLengths } = require('../lib/noteLimits');
const domainEvents = require('../lib/domainEvents'); // Trigger T3
const fieldDefs = require('./fieldDefService'); // custom fields S2 — cf_ write chokepoint
const { escapeLike } = require('../lib/escapeLike');
const { parseName } = require('../lib/parseName');
const { DateTime } = require('luxon');
const { firmTz } = require('../lib/firmTime');

const DEFAULT_LOG_LIMIT = 200;

/**
 * The entity axis (org-contacts slice 1). Orthogonal to contact_type, which
 * is a dirty free-text role label ('person' 950 / 'Client' 74 / '' 26 as of
 * 2026-09-08) and is NOT the kind axis despite one of its values reading
 * like one.
 *
 * contacts.contact_kind is varchar(12) and this session's sql_mode has no
 * STRICT_TRANS_TABLES, so the column will happily store 'orgg'. This set is
 * the only thing standing between a typo and a row whose derived names never
 * compute. Same reason ORG_NAME_MAX is enforced here.
 */
const CONTACT_KINDS = new Set(['person', 'org']);

/** contacts.contact_org_name is varchar(120). m3 widens the three derived
 *  name columns to match, so 120 is now the real ceiling on both sides. */
const ORG_NAME_MAX = 120;

/**
 * Normalize a phone number to 10 digits.
 * Strips +1 prefix, parentheses, dashes, dots, spaces.
 */
function normalizePhone(phone) {
  if (!phone) return '';
  const digits = phone.replace(/\D/g, '');
  return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
}

/**
 * Normalize an email: trim + lowercase. Matches contactEmailService's
 * normalization so the legacy column and the child row stay in sync.
 */
function normalizeEmail(email) {
  if (!email && email !== 0) return '';
  return String(email).trim().toLowerCase();
}

/**
 * One custom-field value → the text that goes in a log row (S4).
 *
 * The log is prose a staff member reads, and `after_contact_update` writes
 * raw column values, so this matches it: a cleared key reads as '' exactly
 * as a cleared core column does. Only the two JSON-native shapes need a
 * decision — an array (multiselect) joins on ', ' rather than rendering as
 * JSON, and a boolean spells itself out. The stored identity is unchanged;
 * this is display text only.
 */
function _customLogText(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.join(', ');
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  return String(v);
}


// ─────────────────────────────────────────────────────────────
// Internal dual-write helpers (Slice 2)
// ─────────────────────────────────────────────────────────────

/**
 * Propagate a contacts.contact_phone change into the contact_phones
 * child table within an open transaction connection.
 *
 * Behavior:
 *   - newPhone === current primary-active phone for this contact → no-op
 *   - newPhone is non-empty:
 *       * DEMOTE the existing primary-active row (is_primary = 0) and
 *         leave it ACTIVE — see "Demote, don't end" below
 *       * if this contact already holds newPhone on an active row, just
 *         PROMOTE that row (uk_phone_active forbids a second active row
 *         for the same value, so a re-adopt must not INSERT)
 *       * if newPhone is active on ANOTHER contact, end that row as
 *         'transferred' and recompute that contact's mirror (force=true
 *         semantics — legacy never asks for confirmation)
 *       * INSERT a new primary-active row with the new value
 *       * recompute this contact's mirror (safety net; should be no-op)
 *   - newPhone is '' (empty string):
 *       * end the existing primary-active row as 'ended'
 *       * recompute mirror (writes '' to contacts.contact_phone, but
 *         the outer UPDATE already did that — no-op)
 *
 * Demote, don't end (2026-09):
 * A scalar contact_phone write means "this is the number to use now" — it
 * does NOT mean the old number is dead. The callers are unattended: the
 * intake upsert (services/intakeService.js, behind intake_contact and
 * POST /api/intake/contact) writes the phone/email a website form or a
 * workflow supplied, matched to an existing contact by ONE of them. Ending
 * the prior number there destroyed a reachable number of record — and with
 * it the inbound-comms match for calls and SMS still arriving on it — on
 * the strength of an anonymous form submission. Demoting keeps every number
 * we have ever been given reachable and attributable, and moves only the
 * "call this one" flag. Explicit removal remains available and explicit:
 * clearing the scalar to '' ends the row as 'ended', and the aggregate
 * `phones` reconciler (the contact editor's authoritative path) still ends
 * and end-replaces rows the user actually removed or edited.
 *
 * Cost, accepted deliberately: fixing a MISTYPED number through the scalar
 * path now leaves the typo active-but-not-primary instead of ended. Ending
 * it is a one-click job in the contact editor, which is the surface that
 * knows the difference between "wrong number" and "new number". The scalar
 * path does not, and guessing wrong in the destructive direction is the
 * worse failure.
 *
 * Constraint note: this propagator relies on the Slice 2 Stage 1
 * revision migration (contact_multivalue_relax_unique.up.sql) having
 * dropped uc_contact_phone. With that migration applied, a contact may
 * have multiple history rows for the same phone value, so "phone
 * returns" (re-adopting a previously-ended number) works correctly.
 *
 * Slice 3 Stage A: this propagator is SKIPPED when the aggregate
 * `phones` array is present in the PATCH payload. The reconciler is
 * authoritative in that case.
 *
 * Cross-contact transfer donor-end rule (Slice 3.5):
 * The donor's end_date is set to yesterday (DATE_SUB(CURDATE(), INTERVAL 1 DAY))
 * to guarantee no same-day ownership overlap with the recipient. This applies
 * ONLY to the cross-contact collision branch below (end_reason = 'transferred').
 * The one same-contact end path left in this function ('ended', for clearing
 * the scalar) keeps CURDATE() — it cannot cause cross-contact overlap. The
 * value-change path no longer ends anything (see "Demote, don't end"), so
 * end_reason 'replaced' is now written only by the aggregate reconciler's
 * end-replace step, never from a scalar write.
 *
 * Edge case: a row created today and transferred today produces end_date = today - 1
 * while start_date = today (i.e., end_date < start_date). This is intentional —
 * the donor never owned the value across any meaningful interval. Reader queries
 * using end_date >= log_created naturally attribute any log written during that
 * zero-duration window to the recipient.
 *
 * No CHECK constraint exists on (end_date >= start_date) and none should be added
 * without first deciding whether to backfill or to remove same-day-transfer artifacts.
 *
 * Cross-contact transfers are gated on `force` (2026-09):
 * This function used to end another contact's active claim UNCONDITIONALLY,
 * despite a comment reading "force=true: …" — updateContact's force flag was
 * never passed down. PATCH /api/contacts/:id therefore transferred a phone
 * off another contact silently, while the aggregate `phones` path on the very
 * same request answered 409 with a conflict payload for the identical
 * situation. The flag now reaches here, and a collision under force=false
 * throws the SAME `.conflicts` shape the aggregate planner throws, so the
 * route's existing 409 branch and the UI's transfer modal cover both paths.
 *
 * @param {object} conn      - transaction connection
 * @param {number} contactId
 * @param {string} newPhone  - already normalized (10 digits) or '' to clear
 * @param {number} updatedBy
 * @param {object} [opts]
 * @param {boolean} [opts.force=false] - true: end another contact's active
 *                  claim on this value (transfer). false: throw with
 *                  `.conflicts` and write nothing.
 * @returns {Promise<void>}
 */
async function _propagatePhone(conn, contactId, newPhone, updatedBy, { force = false, actor = null } = {}) {
  const cid = parseInt(contactId, 10);

  const [[primary]] = await conn.query(
    `SELECT id, phone FROM contact_phones
      WHERE contact_id = ? AND is_primary = 1 AND end_date IS NULL
      LIMIT 1`,
    [cid]
  );

  if (newPhone) {
    if (primary && primary.phone === newPhone) return;

    // Demote the existing primary-active row — do NOT end it. The old
    // number stays reachable and keeps matching inbound calls/SMS; only
    // the "call this one" flag moves. See "Demote, don't end" above.
    if (primary) {
      await conn.query(
        `UPDATE contact_phones
            SET is_primary = 0, updated_by = ?
          WHERE id = ?`,
        [updatedBy, primary.id]
      );
    }

    // Re-adopt: because the demote above leaves prior numbers ACTIVE, this
    // contact may already hold newPhone on an active non-primary row (A → B
    // → A through the scalar path). uk_phone_active is UNIQUE on
    // (phone WHERE end_date IS NULL) table-wide, so INSERTing a second
    // active row for the same value would be rejected — promote the row we
    // already have instead. It cannot be the primary: that case returned at
    // the top of this branch.
    const [[mine]] = await conn.query(
      `SELECT id FROM contact_phones
        WHERE contact_id = ? AND phone = ? AND end_date IS NULL
        LIMIT 1`,
      [cid, newPhone]
    );
    if (mine) {
      await conn.query(
        `UPDATE contact_phones
            SET is_primary = 1, updated_by = ?
          WHERE id = ?`,
        [updatedBy, mine.id]
      );
      await recomputePrimaryPhone(conn, cid);
      return;
    }

    // Another contact's active claim on this value. force=true ends it
    // (transfer); force=false refuses the whole write — see the JSDoc.
    const [[collision]] = await conn.query(
      `SELECT cp.id, cp.contact_id, c.contact_name, cp.sms_optout AS donor_flag
         FROM contact_phones cp
         JOIN contacts c ON c.contact_id = cp.contact_id
        WHERE cp.phone = ? AND cp.end_date IS NULL AND cp.contact_id <> ?`,
      [newPhone, cid]
    );
    if (collision && !force) {
      // Same shape _planPhones throws, so routes/api.contacts.js's `.conflicts`
      // branch answers 409 with the payload the transfer modal already reads.
      const e = new Error(
        'Cross-contact conflict on 1 value(s) — retry with ?force=true to transfer'
      );
      e.conflicts = [{
        kind:              'phone',
        from_contact_id:   collision.contact_id,
        from_contact_name: collision.contact_name,
        phone:             newPhone,
        closed_phone_id:   collision.id,
      }];
      throw e;
    }
    if (collision) {
      // Slice 3.5: cross-contact transfer — donor ends YESTERDAY to
      // guarantee no same-day ownership overlap with the recipient.
      await conn.query(
        `UPDATE contact_phones
            SET end_date = DATE_SUB(CURDATE(), INTERVAL 1 DAY),
                is_primary = 0,
                end_reason = 'transferred', updated_by = ?
          WHERE id = ?`,
        [updatedBy, collision.id]
      );
      await recomputePrimaryPhone(conn, collision.contact_id);
    }

    // start_date resolved by the shared helper: NULL for a never-held
    // number, else last holder's end_date + 1 day (donor just ended
    // yesterday on the collision path above → starts today).
    const startDate = await phoneSvc.resolveStartDate(conn, newPhone);
    let newRowId;
    try {
      const [ins] = await conn.query(
        `INSERT INTO contact_phones
           (contact_id, phone, is_primary, start_date, created_by, updated_by)
         VALUES (?, ?, 1, ?, ?, ?)`,
        [cid, newPhone, startDate, updatedBy, updatedBy]
      );
      newRowId = ins.insertId;
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        throw new Error(
          `Cannot set contact_phone to ${newPhone}: a concurrent update ` +
          `claimed this number. Refresh and retry.`
        );
      }
      throw err;
    }
    // Consent (P1): the new row's flag is the number's state — a re-added
    // number keeps its opt-out, and a transfer's donor flag carries where the
    // number has no state yet. The scalar path never decides consent itself.
    const optout = require('./optoutService');
    await optout.bornRow(conn, {
      channel: 'sms', rowId: newRowId, destination: newPhone,
      carried: collision ? [{ flag: collision.donor_flag, gap_only: true, from_row_id: collision.id, from_destination: newPhone, via: 'transfer' }] : [],
      actor: optout.writerActor(actor, updatedBy), contactId: cid, evidence: { row_id: newRowId, via: 'scalar' },
    });

    await recomputePrimaryPhone(conn, cid);
  } else {
    if (primary) {
      await conn.query(
        `UPDATE contact_phones
            SET end_date = CURDATE(), is_primary = 0,
                end_reason = 'ended', updated_by = ?
          WHERE id = ?`,
        [updatedBy, primary.id]
      );
      await recomputePrimaryPhone(conn, cid);
    }
  }
}

/**
 * Propagate a contacts.contact_email change into the contact_emails
 * child table within an open transaction connection. Direct mirror of
 * _propagatePhone — see that JSDoc for behavior. Differences:
 *   - normalization is trim + lowercase (caller is expected to have
 *     pre-normalized via normalizeEmail; this fn does NOT re-normalize)
 *   - constraint relaxation note applies to uc_contact_email
 *
 * Slice 3 Stage A: this propagator is SKIPPED when the aggregate
 * `emails` array is present in the PATCH payload.
 *
 * Cross-contact transfer donor-end rule (Slice 3.5):
 * The donor's end_date is set to yesterday (DATE_SUB(CURDATE(), INTERVAL 1 DAY))
 * to guarantee no same-day ownership overlap with the recipient. This applies
 * ONLY to the cross-contact collision branch below (end_reason = 'transferred').
 * The one same-contact end path left in this function ('ended', for clearing
 * the scalar) keeps CURDATE() — it cannot cause cross-contact overlap. The
 * value-change path no longer ends anything (see "Demote, don't end"), so
 * end_reason 'replaced' is now written only by the aggregate reconciler's
 * end-replace step, never from a scalar write.
 *
 * Edge case: a row created today and transferred today produces end_date = today - 1
 * while start_date = today (i.e., end_date < start_date). This is intentional —
 * the donor never owned the value across any meaningful interval. Reader queries
 * using end_date >= log_created naturally attribute any log written during that
 * zero-duration window to the recipient.
 *
 * No CHECK constraint exists on (end_date >= start_date) and none should be added
 * without first deciding whether to backfill or to remove same-day-transfer artifacts.
 *
 * Cross-contact transfers are gated on `force` — see _propagatePhone's JSDoc.
 *
 * @param {object} conn
 * @param {number} contactId
 * @param {string} newEmail  - already normalized (trim+lowercased) or '' to clear
 * @param {number} updatedBy
 * @param {object} [opts]
 * @param {boolean} [opts.force=false]
 * @returns {Promise<void>}
 */
async function _propagateEmail(conn, contactId, newEmail, updatedBy, { force = false, actor = null } = {}) {
  const cid = parseInt(contactId, 10);

  const [[primary]] = await conn.query(
    `SELECT id, email FROM contact_emails
      WHERE contact_id = ? AND is_primary = 1 AND end_date IS NULL
      LIMIT 1`,
    [cid]
  );

  if (newEmail) {
    if (primary && primary.email === newEmail) return;

    // Demote, don't end — see _propagatePhone's JSDoc. The old address
    // stays active so inbound mail still attributes to this contact.
    if (primary) {
      await conn.query(
        `UPDATE contact_emails
            SET is_primary = 0, updated_by = ?
          WHERE id = ?`,
        [updatedBy, primary.id]
      );
    }

    // Re-adopt: uk_email_active is UNIQUE on (email WHERE end_date IS NULL)
    // table-wide, and demoted rows stay active, so promote an address this
    // contact already holds rather than INSERTing a duplicate active row.
    const [[mine]] = await conn.query(
      `SELECT id FROM contact_emails
        WHERE contact_id = ? AND email = ? AND end_date IS NULL
        LIMIT 1`,
      [cid, newEmail]
    );
    if (mine) {
      await conn.query(
        `UPDATE contact_emails
            SET is_primary = 1, updated_by = ?
          WHERE id = ?`,
        [updatedBy, mine.id]
      );
      await recomputePrimaryEmail(conn, cid);
      return;
    }

    const [[collision]] = await conn.query(
      `SELECT ce.id, ce.contact_id, c.contact_name, ce.email_optout AS donor_flag
         FROM contact_emails ce
         JOIN contacts c ON c.contact_id = ce.contact_id
        WHERE ce.email = ? AND ce.end_date IS NULL AND ce.contact_id <> ?`,
      [newEmail, cid]
    );
    if (collision && !force) {
      const e = new Error(
        'Cross-contact conflict on 1 value(s) — retry with ?force=true to transfer'
      );
      e.conflicts = [{
        kind:              'email',
        from_contact_id:   collision.contact_id,
        from_contact_name: collision.contact_name,
        email:             newEmail,
        closed_email_id:   collision.id,
      }];
      throw e;
    }
    if (collision) {
      // Slice 3.5: cross-contact transfer — donor ends YESTERDAY to
      // guarantee no same-day ownership overlap with the recipient.
      await conn.query(
        `UPDATE contact_emails
            SET end_date = DATE_SUB(CURDATE(), INTERVAL 1 DAY),
                is_primary = 0,
                end_reason = 'transferred', updated_by = ?
          WHERE id = ?`,
        [updatedBy, collision.id]
      );
      await recomputePrimaryEmail(conn, collision.contact_id);
    }

    // start_date resolved by the shared helper (see _propagatePhone).
    const startDate = await emailSvc.resolveStartDate(conn, newEmail);
    let newRowId;
    try {
      const [ins] = await conn.query(
        `INSERT INTO contact_emails
           (contact_id, email, is_primary, start_date, created_by, updated_by)
         VALUES (?, ?, 1, ?, ?, ?)`,
        [cid, newEmail, startDate, updatedBy, updatedBy]
      );
      newRowId = ins.insertId;
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        throw new Error(
          `Cannot set contact_email to ${newEmail}: a concurrent update ` +
          `claimed this address. Refresh and retry.`
        );
      }
      throw err;
    }
    // Consent (P1): born from the address's marketing state — see _propagatePhone.
    const optout = require('./optoutService');
    await optout.bornRow(conn, {
      channel: 'email', rowId: newRowId, destination: newEmail,
      carried: collision ? [{ flag: collision.donor_flag, gap_only: true, from_row_id: collision.id, from_destination: newEmail, via: 'transfer' }] : [],
      actor: optout.writerActor(actor, updatedBy), contactId: cid, evidence: { row_id: newRowId, via: 'scalar' },
    });

    await recomputePrimaryEmail(conn, cid);
  } else {
    if (primary) {
      await conn.query(
        `UPDATE contact_emails
            SET end_date = CURDATE(), is_primary = 0,
                end_reason = 'ended', updated_by = ?
          WHERE id = ?`,
        [updatedBy, primary.id]
      );
      await recomputePrimaryEmail(conn, cid);
    }
  }
}

/**
 * Propagate a contacts.contact_address / city / state / zip change into
 * the contact_addresses child table. SHAPE DIVERGES from phone/email:
 * addresses are edited IN PLACE on the existing primary-active row
 * rather than ended-and-re-inserted. Rationale: legacy forms send
 * partial updates (e.g. only contact_city), and "moved vs typo" is
 * genuinely ambiguous.
 *
 * Behavior:
 *   1. Find primary-active row for contactId.
 *   2. Determine the target full state (address1/city/state/zip):
 *        for each, prefer normalized.contact_<field> if present,
 *        else fall back to the existing primary row's value (or ''
 *        if no row).
 *   3. If target is all-empty AND a primary-active row exists:
 *        end that row with end_reason='ended'. Recompute mirror.
 *   4. If target is all-empty AND no primary row: nothing to do.
 *   5. If a primary-active row exists: UPDATE in place with target
 *        values (address1/city/state/zip + updated_by). country is
 *        not touched — the legacy form doesn't write it. Recompute.
 *   6. If no primary row exists: INSERT a new primary-active row
 *        with target values, country='US', start_date=CURDATE(),
 *        created_by=updatedBy. Recompute.
 *
 * No collision check (addresses are not active-unique across contacts).
 * No `transferred` reason (no donor-end ever happens).
 *
 * Slice 3 Stage A: this propagator is SKIPPED when the aggregate
 * `addresses` array is present in the PATCH payload.
 *
 * @param {object} conn
 * @param {number} contactId
 * @param {object} normalized  - the full normalized fields obj from updateContact;
 *                               reads contact_address/city/state/zip keys
 * @param {number} updatedBy
 * @returns {Promise<void>}
 */
async function _propagateAddress(conn, contactId, normalized, updatedBy) {
  const cid = parseInt(contactId, 10);

  // Step 1. Find primary-active row.
  const [[primary]] = await conn.query(
    `SELECT id, address1, city, state, zip
       FROM contact_addresses
      WHERE contact_id = ? AND is_primary = 1 AND end_date IS NULL
      LIMIT 1`,
    [cid]
  );

  // Step 2. Determine target state.
  const target = {
    address1: 'contact_address' in normalized
      ? (normalized.contact_address || '')
      : (primary ? (primary.address1 || '') : ''),
    city: 'contact_city' in normalized
      ? (normalized.contact_city || '')
      : (primary ? (primary.city || '') : ''),
    state: 'contact_state' in normalized
      ? (normalized.contact_state || '')
      : (primary ? (primary.state || '') : ''),
    zip: 'contact_zip' in normalized
      ? (normalized.contact_zip || '')
      : (primary ? (primary.zip || '') : ''),
  };

  const targetAllEmpty = !target.address1 && !target.city
                      && !target.state    && !target.zip;

  // Step 3 / 4. All-empty target.
  if (targetAllEmpty) {
    if (primary) {
      await conn.query(
        `UPDATE contact_addresses
            SET end_date = CURDATE(), is_primary = 0,
                end_reason = 'ended', updated_by = ?
          WHERE id = ?`,
        [updatedBy, primary.id]
      );
      await recomputePrimaryAddress(conn, cid);
    }
    return;
  }

  // Step 5. Primary exists → UPDATE in place.
  if (primary) {
    await conn.query(
      `UPDATE contact_addresses
          SET address1 = ?, city = ?, state = ?, zip = ?, updated_by = ?
        WHERE id = ?`,
      [target.address1, target.city, target.state, target.zip,
       updatedBy, primary.id]
    );
    await recomputePrimaryAddress(conn, cid);
    return;
  }

  // Step 6. No primary → INSERT new one.
  try {
    await conn.query(
      `INSERT INTO contact_addresses
         (contact_id, address1, address2, city, state, zip, country,
          label, is_primary, start_date, created_by, updated_by)
       VALUES (?, ?, '', ?, ?, ?, 'US', 'Other', 1, CURDATE(), ?, ?)`,
      [cid, target.address1, target.city, target.state, target.zip,
       updatedBy, updatedBy]
    );
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      throw new Error(
        'Concurrent promote on this contact — another primary-active ' +
        'address row was created. Refresh and retry.'
      );
    }
    throw err;
  }
  await recomputePrimaryAddress(conn, cid);
}


// ─────────────────────────────────────────────────────────────
// Slice 3 Stage A — Aggregate reconcilers
// ─────────────────────────────────────────────────────────────
//
// Architecture: each kind (phones/emails/addresses) has a plan function
// that validates + classifies incoming rows against current state, and
// an apply function that executes the plan inside an open transaction.
//
// updateContact calls all three plan functions first, aggregates any
// validation errors, then either throws with structured errors/conflicts
// or proceeds to apply all three plans. This lets the route surface
// errors from multiple kinds simultaneously (e.g., bad phone + bad email
// in the same payload).
//
// Plan return shape:
//   {
//     errors:    [{ index, field, message }, ...],   // [] when valid
//     conflicts: [{ kind, from_contact_id, ... }],   // populated when !force
//     plan:      {                                    // null when errors/conflicts
//       donorEnds:        [{ donorContactId, donorPhoneId, donorContactName, phone }, ...],
//       transferredFrom:  [...],                      // pre-built response items
//       existingPrimaryToDemote: <id|null>,           // displaced primary id
//       endIds:           [<id>, ...],                // rows omitted from incoming
//       endReplaces:      [{ index, oldId, current, validated }, ...],
//       inserts:          [{ index, validated }, ...],
//       updates:          [{ index, id, current, validated }, ...],
//       primaryCount:     <number>,
//     }
//   }


/**
 * Compare two date-ish values. Accepts JS Date, 'YYYY-MM-DD' string, or null.
 * Returns true if they represent the same calendar day (or both null).
 * Used by _hasFieldDifferences to detect no-op UPDATEs on date columns.
 */
function _dateEquals(a, b) {
  const an = a == null ? null : a;
  const bn = b == null ? null : b;
  if (an === bn) return true;
  if (an == null || bn == null) return false;
  const fmt = (v) => {
    if (v instanceof Date) {
      return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
    }
    return String(v).slice(0, 10);
  };
  return fmt(an) === fmt(bn);
}

/**
 * Detect whether `validated` (sparse) differs from `current` (full DB row)
 * on any field present in `validated`. Excludes `phone`/`email` because
 * value changes on those columns trigger the end-and-replace path, not
 * the in-place UPDATE path (handled separately in plan classification).
 */
function _hasFieldDifferences(current, validated) {
  for (const k of Object.keys(validated)) {
    if (k === 'phone' || k === 'email') continue;
    if (k === 'start_date' || k === 'end_date') {
      if (!_dateEquals(current[k], validated[k])) return true;
      continue;
    }
    if (current[k] !== validated[k]) return true;
  }
  return false;
}


// ─────────────────────────────────────────────────────────────
// _planPhones — validate + classify incoming phone rows
// ─────────────────────────────────────────────────────────────

/**
 * Plan-phase of the phones aggregate reconciler. Validates each incoming
 * row, classifies it against the contact's current active rows, checks
 * for same-contact duplicates and cross-contact collisions.
 *
 * Side effects: NONE — does not mutate the DB. Reads current state via
 * conn but writes nothing. Safe to call multiple times.
 *
 * @param {object} conn      - transaction connection (so we read consistent state)
 * @param {number} contactId
 * @param {Array<object>} incoming
 * @param {boolean} force    - if true, cross-contact conflicts become donor-ends in plan
 * @returns {Promise<{errors, conflicts, plan}>}
 */
/**
 * The optional note a staff member typed beside an opt-out they changed on the
 * contact form (`sms_optout_note` / `email_optout_note`, YisraMail P4) →
 * trimmed text, null when absent / blank, or false when longer than 1000
 * characters (a row validation error). Evidence only (`evidence.note` on the
 * staff consent event) — it never decides anything.
 */
function _consentNote(v) {
  if (v == null) return null;
  const t = String(v).trim();
  if (!t) return null;
  return t.length > 1000 ? false : t;
}

async function _planPhones(conn, contactId, incoming, force) {
  const errors = [];
  const cid = parseInt(contactId, 10);

  // ── Phase 1: validate each row (shape) ──
  const validRows = []; // { index, id, validated }
  let primaryCount = 0;

  for (let i = 0; i < incoming.length; i++) {
    const row = incoming[i] || {};
    const hasId = row.id != null && row.id !== '';
    let validated;
    try {
      validated = phoneSvc.validatePhoneRow(row, { mode: hasId ? 'update' : 'insert' });
    } catch (e) {
      errors.push({ index: i, field: e.field || null, message: e.message });
      continue;
    }
    if (validated.is_primary === 1) primaryCount++;
    // Consent (fix round MAJOR 2): `sms_optout_base` is the flag the form
    // LOADED for this row. A sent flag equal to it is not a decision (the
    // repeater resends every field of every row) — drop it, so a stale value
    // can't overwrite a newer consent change and the row classifies on its
    // other fields. A changed flag stays and meets the three-way compare in
    // the apply phase.
    const base = hasId ? require('./optoutService').presentFlag(row.sms_optout_base) : undefined;
    if (base !== undefined && validated.sms_optout === base) delete validated.sms_optout;
    const note = _consentNote(row.sms_optout_note);
    if (note === false) {
      errors.push({ index: i, field: 'sms_optout_note', message: 'Opt-out note must be 1000 characters or fewer' });
      continue;
    }
    validRows.push({ index: i, id: hasId ? row.id : null, validated, base, note });
  }

  if (primaryCount > 1) {
    errors.push({
      index: -1,
      field: 'is_primary',
      message: 'Exactly one row may be marked is_primary',
    });
  }

  // Bail early on shape errors — Phase 2+ would just produce noise.
  if (errors.length) {
    return { errors, conflicts: [], plan: null };
  }

  // ── Phase 2: load current active rows ──
  const [currentRows] = await conn.query(
    `SELECT id, phone, label, is_primary, sms_optout, mms_capable,
            verified, start_date, end_date, end_reason, notes
       FROM contact_phones
      WHERE contact_id = ? AND end_date IS NULL`,
    [cid]
  );
  const currentById = new Map();
  for (const r of currentRows) currentById.set(r.id, r);

  // ── Phase 3: classify each valid row ──
  const ops = {
    inserts:     [],
    updates:     [],
    endReplaces: [],
    noOps:       [],
  };
  const matchedIds = new Set();

  for (const vr of validRows) {
    if (vr.id != null) {
      // Coerce id type — incoming may be string from JSON
      const idNum = typeof vr.id === 'number' ? vr.id : parseInt(vr.id, 10);
      const current = currentById.get(idNum);
      if (!current) {
        errors.push({
          index: vr.index,
          field: 'id',
          message: `Phone row ${vr.id} not found on this contact`,
        });
        continue;
      }
      matchedIds.add(idNum);

      // Detect value change → end-and-replace.
      // 'phone' is in validated only if caller explicitly sent it
      // (sparse mode). If absent, no value change.
      const phoneChanged = 'phone' in vr.validated
                        && vr.validated.phone !== current.phone;

      if (phoneChanged) {
        ops.endReplaces.push({
          index: vr.index,
          oldId: idNum,
          current,
          validated: vr.validated,
          base: vr.base,
          note: vr.note,
        });
      } else if (_hasFieldDifferences(current, vr.validated)
              // a flag the user CHANGED (it differs from its base — phase 1
              // dropped an unchanged one) is a consent decision even when it
              // equals the row's cache: with binary flags, a decision against
              // a moved base always does, and it must reach the three-way
              // compare (409 consent_changed) instead of passing as a no-op.
              || (vr.base !== undefined && 'sms_optout' in vr.validated)) {
        ops.updates.push({
          index: vr.index,
          id: idNum,
          current,
          validated: vr.validated,
          base: vr.base,
          note: vr.note,
        });
      } else {
        ops.noOps.push({ index: vr.index, id: idNum, current });
      }
    } else {
      // INSERT — no id supplied
      ops.inserts.push({ index: vr.index, validated: vr.validated });
    }
  }

  // Rows in currentRows whose id wasn't in incoming → ENDs.
  const endIds = [];
  for (const cr of currentRows) {
    if (!matchedIds.has(cr.id)) endIds.push(cr.id);
  }

  if (errors.length) {
    // Stale-id errors surfaced here; abort.
    return { errors, conflicts: [], plan: null };
  }

  // ── Phase 4: cross-contact collision check ──
  // Phone values that will be newly active on this contact:
  //   - inserts' phone
  //   - endReplaces' newRow.phone (will be INSERT'd as fresh row)
  const phonesNeedingClaim = [
    ...ops.inserts.map(o => o.validated.phone),
    ...ops.endReplaces.map(o => o.validated.phone),
  ];

  let conflictsResp = [];
  let donorEnds = [];
  let transferredFrom = [];

  if (phonesNeedingClaim.length) {
    const placeholders = phonesNeedingClaim.map(() => '?').join(',');
    const [conflictRows] = await conn.query(
      `SELECT cp.id AS phone_id, cp.contact_id, cp.phone, c.contact_name, cp.sms_optout AS donor_flag
         FROM contact_phones cp
         JOIN contacts c ON c.contact_id = cp.contact_id
        WHERE cp.phone IN (${placeholders})
          AND cp.end_date IS NULL
          AND cp.contact_id <> ?`,
      [...phonesNeedingClaim, cid]
    );

    if (conflictRows.length) {
      if (!force) {
        conflictsResp = conflictRows.map(c => ({
          kind: 'phone',
          from_contact_id:   c.contact_id,
          from_contact_name: c.contact_name,
          phone:             c.phone,
          closed_phone_id:   c.phone_id,
        }));
        return { errors: [], conflicts: conflictsResp, plan: null };
      }
      // force=true: convert to donor-ends for the apply phase
      donorEnds = conflictRows.map(c => ({
        donorContactId:   c.contact_id,
        donorPhoneId:     c.phone_id,
        donorContactName: c.contact_name,
        phone:            c.phone,
        donorFlag:        c.donor_flag,   // consent: carried where the number has no state yet
      }));
      transferredFrom = conflictRows.map(c => ({
        kind: 'phone',
        from_contact_id:   c.contact_id,
        from_contact_name: c.contact_name,
        phone:             c.phone,
        closed_phone_id:   c.phone_id,
      }));
    }
  }

  // ── Phase 4.5: same-contact final-state phone uniqueness check ──
  // After this op, which phone values will be active on this contact?
  //   - Kept-UPDATE rows: validated.phone if present, else current.phone
  //     (UPDATE never changes phone — that's the endReplace path —
  //      so always current.phone in practice)
  //   - NoOp rows: current.phone
  //   - End-and-replace NEW rows: validated.phone
  //   - INSERT rows: validated.phone
  // We don't worry about user-supplied end_date in the validated row
  // (uncommon; DB will catch any constraint violation as a fallback).
  const finalPhones = new Map(); // phone -> [index, ...]
  const recordPhone = (phone, index) => {
    if (!finalPhones.has(phone)) finalPhones.set(phone, []);
    finalPhones.get(phone).push(index);
  };
  for (const op of ops.updates) {
    const phone = ('phone' in op.validated) ? op.validated.phone : op.current.phone;
    recordPhone(phone, op.index);
  }
  for (const op of ops.noOps) {
    recordPhone(op.current.phone, op.index);
  }
  for (const op of ops.endReplaces) {
    recordPhone(op.validated.phone, op.index);
  }
  for (const op of ops.inserts) {
    recordPhone(op.validated.phone, op.index);
  }
  for (const [phone, indices] of finalPhones) {
    if (indices.length > 1) {
      errors.push({
        index: indices[1],
        field: 'phone',
        message: `Duplicate phone "${phone}" within this save (also at row index ${indices[0]})`,
      });
    }
  }
  if (errors.length) {
    return { errors, conflicts: [], plan: null };
  }

  // ── Determine existing primary that needs displacement ──
  //
  // If primaryCount === 1, find the existing primary (if any) and check
  // whether the new primary is a DIFFERENT row. If so, queue an explicit
  // demote in the apply phase. This avoids the "blanket demote" pitfall
  // where a noOp row that IS the new primary would lose its is_primary
  // bit and never get it back.
  let existingPrimaryToDemote = null;
  if (primaryCount === 1) {
    const existingPrimary = currentRows.find(r => r.is_primary === 1);
    if (existingPrimary) {
      // Locate the new primary among validRows
      const newPrimaryRow = validRows.find(vr => vr.validated.is_primary === 1);
      const newPrimaryId = newPrimaryRow && newPrimaryRow.id != null
        ? (typeof newPrimaryRow.id === 'number' ? newPrimaryRow.id : parseInt(newPrimaryRow.id, 10))
        : null;
      if (newPrimaryId !== existingPrimary.id) {
        // Different row is becoming primary. Need explicit demote of
        // existing primary (unless it's about to be ended/replaced —
        // those paths set is_primary=0 anyway, but a redundant demote
        // is harmless and keeps the logic simple).
        existingPrimaryToDemote = existingPrimary.id;
      }
    }
  }

  return {
    errors: [],
    conflicts: [],
    plan: {
      donorEnds,
      transferredFrom,
      existingPrimaryToDemote,
      endIds,
      endReplaces: ops.endReplaces,
      inserts:     ops.inserts,
      updates:     ops.updates,
      // Surface counts for "X_changed" response (noOps don't count;
      // donor-ends don't count toward THIS contact's changes).
      changedCount: ops.inserts.length + ops.updates.length
                  + ops.endReplaces.length + endIds.length,
    },
  };
}


/**
 * Apply a phones plan. Mutates DB inside the open transaction conn.
 *
 * Step order:
 *   A. Donor-ends (cross-contact transfers, force=true). Each followed
 *      by an immediate donor-contact mirror recompute.
 *   B. Demote existing primary if displaced by a different incoming row.
 *   C. ENDs (rows omitted from incoming) → end_reason='ended'.
 *   D. End-and-replace OLD parts → end_reason='replaced'.
 *   E. End-and-replace NEW parts → INSERT, inheriting from old + override.
 *   F. New inserts → INSERT.
 *   G. Updates of kept rows.
 *   H. Mirror recompute for THIS contact.
 *
 * Why E inserts come before G updates: in the primary-swap case where
 * the new primary is an INSERT/endReplace and the old primary is being
 * UPDATEd to is_primary=0, executing E first creates the new primary
 * row with is_primary=1; the existing primary was already demoted in
 * step B, so no uk_one_active_primary conflict.
 *
 * Cross-contact transfer donor-end rule (Slice 3.5):
 * In Step A only, the donor's end_date is set to yesterday
 * (DATE_SUB(CURDATE(), INTERVAL 1 DAY)) to guarantee no same-day ownership
 * overlap with the recipient. Steps C and D (same-contact ENDs / replaces)
 * keep CURDATE() — they cannot cause cross-contact overlap.
 *
 * Edge case: a row created today and transferred today produces
 * end_date = today - 1 while start_date = today (i.e., end_date < start_date).
 * This is intentional — the donor never owned the value across any
 * meaningful interval. Reader queries using end_date >= log_created
 * naturally attribute any log written during that zero-duration window
 * to the recipient.
 *
 * No CHECK constraint exists on (end_date >= start_date) and none should be added
 * without first deciding whether to backfill or to remove same-day-transfer artifacts.
 */
async function _applyPhonePlan(conn, contactId, plan, userId, actor = null) {
  const cid = parseInt(contactId, 10);
  const optout = require('./optoutService'); // lazy (convention): optoutService loads the row services
  const consentActor = optout.writerActor(actor, userId);
  // Transfer donors by number: a donor's flag carries to the new row where
  // the number has no consent state yet (fix round, minor 5).
  const donorByPhone = new Map(plan.donorEnds.map(de => [de.phone, de]));
  const donorCarry = (phone) => {
    const de = donorByPhone.get(phone);
    return de ? [{ flag: de.donorFlag, gap_only: true, from_row_id: de.donorPhoneId, from_destination: phone, via: 'transfer' }] : [];
  };

  // ── Step A: donor-ends ──
  // Slice 3.5: cross-contact transfer — donor ends YESTERDAY to guarantee
  // no same-day ownership overlap with the recipient (see function JSDoc).
  for (const de of plan.donorEnds) {
    await conn.query(
      `UPDATE contact_phones
          SET end_date = DATE_SUB(CURDATE(), INTERVAL 1 DAY),
              is_primary = 0,
              end_reason = 'transferred', updated_by = ?
        WHERE id = ?`,
      [userId, de.donorPhoneId]
    );
    await recomputePrimaryPhone(conn, de.donorContactId);
  }

  // ── Step B: demote displaced existing primary ──
  if (plan.existingPrimaryToDemote != null) {
    await conn.query(
      `UPDATE contact_phones
          SET is_primary = 0, updated_by = ?
        WHERE id = ?`,
      [userId, plan.existingPrimaryToDemote]
    );
  }

  // ── Step C: ENDs ──
  for (const id of plan.endIds) {
    await conn.query(
      `UPDATE contact_phones
          SET end_date = CURDATE(), is_primary = 0,
              end_reason = 'ended', updated_by = ?
        WHERE id = ?`,
      [userId, id]
    );
  }

  // ── Step D: end-and-replace OLD parts ──
  for (const er of plan.endReplaces) {
    await conn.query(
      `UPDATE contact_phones
          SET end_date = CURDATE(), is_primary = 0,
              end_reason = 'replaced', updated_by = ?
        WHERE id = ?`,
      [userId, er.oldId]
    );
  }

  // ── Step E: end-and-replace NEW parts (INSERT inheriting from old) ──
  // For the new row, inherit each field from the old row UNLESS the
  // incoming row specified it (in validated). is_primary preserved
  // from old when not specified — keeps the primary phone the primary
  // after a value correction, per principle of least surprise.
  for (const er of plan.endReplaces) {
    const old = er.current;
    const inc = er.validated;
    // is_primary inheritance has an extra guard: if THIS endReplace's old
    // row is the displaced primary (existingPrimaryToDemote === oldId)
    // AND the caller didn't explicitly set is_primary, force 0 — the
    // user has moved primary status to a different row this save, so the
    // replacement shouldn't reclaim it via stale-snapshot inheritance.
    let rowIsPrimary;
    if ('is_primary' in inc) {
      rowIsPrimary = inc.is_primary;
    } else if (plan.existingPrimaryToDemote === er.oldId) {
      rowIsPrimary = 0;
    } else {
      rowIsPrimary = old.is_primary;
    }
    const newPhoneValue = 'phone' in inc ? inc.phone : old.phone;
    // Consent (P1 + fix round). The old row is ended and locked (Step D);
    // read its number's CURRENT consent (state, else its flag). A correction
    // carries that opt-out to the new number (row_replace). A flag the user
    // changed in this save is their decision for the new number — refused
    // (409) when the old number's consent moved since the form loaded; a 0
    // carries nothing and never opts anything in. The old number keeps its own.
    const oldC = await optout.rowConsent(conn, { channel: 'sms', rowId: er.oldId });
    const carryOld = { flag: oldC.current, from_row_id: er.oldId, from_destination: old.phone, via: 'replace' };
    let smsIntent = 0;
    let smsCarried = [];
    if (!('sms_optout' in inc)) {
      smsCarried = [carryOld];                       // omitted, or resent unchanged (plan dropped it)
    } else if (er.base !== undefined) {
      if (er.base !== oldC.current) throw optout.consentChanged('sms', old.phone);
      smsIntent = inc.sms_optout;
    } else if (inc.sms_optout === 1 && oldC.current === 1) {
      smsCarried = [carryOld];                       // a base-less caller echoing the old opt-out
    } else {
      smsIntent = inc.sms_optout;
    }
    smsCarried.push(...donorCarry(newPhoneValue));
    const row = {
      phone:       newPhoneValue,
      label:       'label'       in inc ? inc.label       : old.label,
      is_primary:  rowIsPrimary,
      sms_optout:  smsIntent,                        // bornRow below sets the consent-implied flag
      mms_capable: 'mms_capable' in inc ? inc.mms_capable : old.mms_capable,
      verified:    'verified'    in inc ? inc.verified    : old.verified,
      // Fresh window for the new value: NULL for a never-held number,
      // else last holder's end_date + 1 day; a caller-supplied
      // start_date is overlap-validated. end_date null, end_reason null.
      start_date:  await phoneSvc.resolveStartDate(
                     conn, newPhoneValue,
                     inc.start_date != null ? inc.start_date : null),
      notes:       'notes'       in inc ? inc.notes       : old.notes,
    };
    let newRowId;
    try {
      const [ins] = await conn.query(
        `INSERT INTO contact_phones
           (contact_id, phone, label, is_primary,
            sms_optout, mms_capable, verified,
            start_date, notes, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [cid, row.phone, row.label, row.is_primary,
         row.sms_optout, row.mms_capable, row.verified,
         row.start_date, row.notes, userId, userId]
      );
      newRowId = ins.insertId;
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        throw new Error(
          `Cannot replace phone row ${er.oldId} → "${row.phone}": ` +
          `concurrent update claimed this number. Refresh and retry.`
        );
      }
      throw err;
    }
    // Row written and locked, then the new number's state: born with
    // max(intent, carried, state) — 'row_replace' when only the carry opted
    // it out, 'staff' when the user did.
    await optout.bornRow(conn, {
      channel: 'sms', rowId: newRowId, destination: newPhoneValue, intent: smsIntent, carried: smsCarried,
      // The P4 note rides only on the user's own decision (intent → a 'staff'
      // event), never on a carried 'row_replace'.
      actor: consentActor, contactId: cid, evidence: { row_id: newRowId, via: 'aggregate', ...(smsIntent && er.note ? { note: er.note } : {}) },
    });
  }

  // ── Step F: new inserts ──
  for (const ins of plan.inserts) {
    const v = ins.validated;
    // is_primary defaults to 0 when validator left it undefined
    // (aggregate API does NOT auto-promote — that's only the dedicated
    // create route's behavior).
    const isPrimary = v.is_primary === undefined ? 0 : v.is_primary;
    const startDate = await phoneSvc.resolveStartDate(conn, v.phone, v.start_date);
    let newRowId;
    try {
      const [ins] = await conn.query(
        `INSERT INTO contact_phones
           (contact_id, phone, label, is_primary,
            sms_optout, mms_capable, verified,
            start_date, notes, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [cid, v.phone, v.label, isPrimary,
         v.sms_optout, v.mms_capable, v.verified,    // bornRow sets the consent-implied flag
         startDate, v.notes, userId, userId]
      );
      newRowId = ins.insertId;
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        throw new Error(
          `Cannot insert phone "${v.phone}": concurrent update ` +
          `claimed this number. Refresh and retry.`
        );
      }
      throw err;
    }
    // Consent (P1): born from the state (and a transfer donor's flag where
    // there is none yet); a ticked flag is one opt_out; never an opt-in.
    await optout.bornRow(conn, {
      channel: 'sms', rowId: newRowId, destination: v.phone, intent: v.sms_optout, carried: donorCarry(v.phone),
      actor: consentActor, contactId: cid, evidence: { row_id: newRowId, via: 'aggregate' },
    });
  }

  // ── Step G: updates of kept rows ──
  for (const upd of plan.updates) {
    const updateKeys = Object.keys(upd.validated).filter(k => k !== 'phone');
    if (updateKeys.length === 0) continue; // safety; classifier shouldn't emit empty UPDATEs

    // Mirror the dedicated PATCH route's "primary-ending also clears is_primary" guard.
    const v = { ...upd.validated };
    const beingEnded = 'end_date' in v && v.end_date !== null
                    && upd.current.end_date === null;
    if (beingEnded && upd.current.is_primary === 1) {
      v.is_primary = 0;
    }

    // start_date guard (window integrity) — mirrors the dedicated PATCH.
    if ('start_date' in v) {
      const ns     = phoneSvc.ymd(v.start_date);
      const effEnd = phoneSvc.ymd('end_date' in v ? v.end_date : upd.current.end_date);
      if (ns != null && effEnd != null && ns > effEnd) {
        throw new Error(`Cannot update phone row ${upd.id}: start_date must be on or before end_date`);
      }
      await phoneSvc.assertNoOwnershipOverlap(conn, upd.current.phone, ns, effEnd, { excludeId: upd.id });
      v.start_date = ns;
    }

    // Consent (fix round MAJOR 2): the flag is the three-way decision (sent
    // vs the form's base vs the current state) — row locked, then state; the
    // row's cache takes the decided value. A stale decision throws 409.
    let smsDecision = null;
    if ('sms_optout' in v) {
      smsDecision = await optout.decideRowFlag(conn, { channel: 'sms', rowId: upd.id, sent: v.sms_optout, base: upd.base, actor: consentActor });
      v.sms_optout = smsDecision.flag;
    }

    const setKeys = Object.keys(v).filter(k => k !== 'phone');
    setKeys.push('updated_by');
    const setSQL  = setKeys.map(k => `\`${k}\` = ?`).join(', ');
    const setVals = setKeys.map(k => k === 'updated_by' ? userId : v[k]);

    try {
      await conn.query(
        `UPDATE contact_phones SET ${setSQL} WHERE id = ?`,
        [...setVals, upd.id]
      );
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        throw new Error(
          `Cannot update phone row ${upd.id}: ` +
          `uniqueness constraint (likely uk_one_active_primary). ` +
          `Refresh and retry.`
        );
      }
      throw err;
    }
    if (smsDecision && smsDecision.action) {
      await optout.applyRowDecision(conn, { channel: 'sms', rowId: upd.id, destination: upd.current.phone, action: smsDecision.action,
        actor: consentActor, contactId: cid, evidence: { row_id: upd.id, via: 'aggregate', ...(upd.note ? { note: upd.note } : {}) } });
    }
  }

  // ── Step H: mirror recompute for this contact ──
  await recomputePrimaryPhone(conn, cid);

  return {
    phones_changed:   plan.changedCount,
    transferred_from: plan.transferredFrom,
  };
}


// ─────────────────────────────────────────────────────────────
// _planEmails / _applyEmailPlan — parallel to phones
// ─────────────────────────────────────────────────────────────

async function _planEmails(conn, contactId, incoming, force) {
  const errors = [];
  const cid = parseInt(contactId, 10);

  const validRows = [];
  let primaryCount = 0;
  for (let i = 0; i < incoming.length; i++) {
    const row = incoming[i] || {};
    const hasId = row.id != null && row.id !== '';
    let validated;
    try {
      validated = emailSvc.validateEmailRow(row, { mode: hasId ? 'update' : 'insert' });
    } catch (e) {
      errors.push({ index: i, field: e.field || null, message: e.message });
      continue;
    }
    if (validated.is_primary === 1) primaryCount++;
    // Consent (fix round MAJOR 2) — see _planPhones: a flag resent equal to
    // the `email_optout_base` the form loaded is not a decision.
    const base = hasId ? require('./optoutService').presentFlag(row.email_optout_base) : undefined;
    if (base !== undefined && validated.email_optout === base) delete validated.email_optout;
    const note = _consentNote(row.email_optout_note);
    if (note === false) {
      errors.push({ index: i, field: 'email_optout_note', message: 'Opt-out note must be 1000 characters or fewer' });
      continue;
    }
    validRows.push({ index: i, id: hasId ? row.id : null, validated, base, note });
  }
  if (primaryCount > 1) {
    errors.push({
      index: -1,
      field: 'is_primary',
      message: 'Exactly one row may be marked is_primary',
    });
  }
  if (errors.length) return { errors, conflicts: [], plan: null };

  const [currentRows] = await conn.query(
    `SELECT id, email, label, is_primary, email_optout, verified,
            start_date, end_date, end_reason, notes
       FROM contact_emails
      WHERE contact_id = ? AND end_date IS NULL`,
    [cid]
  );
  const currentById = new Map();
  for (const r of currentRows) currentById.set(r.id, r);

  const ops = { inserts: [], updates: [], endReplaces: [], noOps: [] };
  const matchedIds = new Set();

  for (const vr of validRows) {
    if (vr.id != null) {
      const idNum = typeof vr.id === 'number' ? vr.id : parseInt(vr.id, 10);
      const current = currentById.get(idNum);
      if (!current) {
        errors.push({
          index: vr.index,
          field: 'id',
          message: `Email row ${vr.id} not found on this contact`,
        });
        continue;
      }
      matchedIds.add(idNum);

      const emailChanged = 'email' in vr.validated
                        && vr.validated.email !== current.email;

      if (emailChanged) {
        ops.endReplaces.push({
          index: vr.index, oldId: idNum, current, validated: vr.validated, base: vr.base, note: vr.note,
        });
      } else if (_hasFieldDifferences(current, vr.validated)
              || (vr.base !== undefined && 'email_optout' in vr.validated)) {   // a changed flag — see _planPhones
        ops.updates.push({
          index: vr.index, id: idNum, current, validated: vr.validated, base: vr.base, note: vr.note,
        });
      } else {
        ops.noOps.push({ index: vr.index, id: idNum, current });
      }
    } else {
      ops.inserts.push({ index: vr.index, validated: vr.validated });
    }
  }

  const endIds = [];
  for (const cr of currentRows) {
    if (!matchedIds.has(cr.id)) endIds.push(cr.id);
  }

  if (errors.length) return { errors, conflicts: [], plan: null };

  // Cross-contact collision check
  const emailsNeedingClaim = [
    ...ops.inserts.map(o => o.validated.email),
    ...ops.endReplaces.map(o => o.validated.email),
  ];

  let donorEnds = [];
  let transferredFrom = [];

  if (emailsNeedingClaim.length) {
    const placeholders = emailsNeedingClaim.map(() => '?').join(',');
    const [conflictRows] = await conn.query(
      `SELECT ce.id AS email_id, ce.contact_id, ce.email, c.contact_name, ce.email_optout AS donor_flag
         FROM contact_emails ce
         JOIN contacts c ON c.contact_id = ce.contact_id
        WHERE ce.email IN (${placeholders})
          AND ce.end_date IS NULL
          AND ce.contact_id <> ?`,
      [...emailsNeedingClaim, cid]
    );
    if (conflictRows.length) {
      if (!force) {
        const conflictsResp = conflictRows.map(c => ({
          kind: 'email',
          from_contact_id:   c.contact_id,
          from_contact_name: c.contact_name,
          email:             c.email,
          closed_email_id:   c.email_id,
        }));
        return { errors: [], conflicts: conflictsResp, plan: null };
      }
      donorEnds = conflictRows.map(c => ({
        donorContactId:   c.contact_id,
        donorEmailId:     c.email_id,
        donorContactName: c.contact_name,
        email:            c.email,
        donorFlag:        c.donor_flag,   // consent: carried where the address has no state yet
      }));
      transferredFrom = conflictRows.map(c => ({
        kind: 'email',
        from_contact_id:   c.contact_id,
        from_contact_name: c.contact_name,
        email:             c.email,
        closed_email_id:   c.email_id,
      }));
    }
  }

  // Same-contact duplicate check
  const finalEmails = new Map();
  const recordEmail = (email, index) => {
    if (!finalEmails.has(email)) finalEmails.set(email, []);
    finalEmails.get(email).push(index);
  };
  for (const op of ops.updates) {
    const email = ('email' in op.validated) ? op.validated.email : op.current.email;
    recordEmail(email, op.index);
  }
  for (const op of ops.noOps) {
    recordEmail(op.current.email, op.index);
  }
  for (const op of ops.endReplaces) {
    recordEmail(op.validated.email, op.index);
  }
  for (const op of ops.inserts) {
    recordEmail(op.validated.email, op.index);
  }
  for (const [email, indices] of finalEmails) {
    if (indices.length > 1) {
      errors.push({
        index: indices[1],
        field: 'email',
        message: `Duplicate email "${email}" within this save (also at row index ${indices[0]})`,
      });
    }
  }
  if (errors.length) return { errors, conflicts: [], plan: null };

  let existingPrimaryToDemote = null;
  if (primaryCount === 1) {
    const existingPrimary = currentRows.find(r => r.is_primary === 1);
    if (existingPrimary) {
      const newPrimaryRow = validRows.find(vr => vr.validated.is_primary === 1);
      const newPrimaryId = newPrimaryRow && newPrimaryRow.id != null
        ? (typeof newPrimaryRow.id === 'number' ? newPrimaryRow.id : parseInt(newPrimaryRow.id, 10))
        : null;
      if (newPrimaryId !== existingPrimary.id) {
        existingPrimaryToDemote = existingPrimary.id;
      }
    }
  }

  return {
    errors: [],
    conflicts: [],
    plan: {
      donorEnds,
      transferredFrom,
      existingPrimaryToDemote,
      endIds,
      endReplaces: ops.endReplaces,
      inserts:     ops.inserts,
      updates:     ops.updates,
      changedCount: ops.inserts.length + ops.updates.length
                  + ops.endReplaces.length + endIds.length,
    },
  };
}


/**
 * Apply an emails plan. Mirror of _applyPhonePlan — see that JSDoc for
 * the step ordering and rationale.
 *
 * Cross-contact transfer donor-end rule (Slice 3.5):
 * In Step A only, the donor's end_date is set to yesterday
 * (DATE_SUB(CURDATE(), INTERVAL 1 DAY)) to guarantee no same-day ownership
 * overlap with the recipient. Steps C and D (same-contact ENDs / replaces)
 * keep CURDATE() — they cannot cause cross-contact overlap.
 *
 * Edge case: a row created today and transferred today produces
 * end_date = today - 1 while start_date = today (i.e., end_date < start_date).
 * This is intentional — the donor never owned the value across any
 * meaningful interval. Reader queries using end_date >= log_created
 * naturally attribute any log written during that zero-duration window
 * to the recipient.
 *
 * No CHECK constraint exists on (end_date >= start_date) and none should be added
 * without first deciding whether to backfill or to remove same-day-transfer artifacts.
 */
async function _applyEmailPlan(conn, contactId, plan, userId, actor = null) {
  const cid = parseInt(contactId, 10);
  const optout = require('./optoutService'); // lazy (convention): optoutService loads the row services
  const consentActor = optout.writerActor(actor, userId);
  // Transfer donors by address — see _applyPhonePlan.
  const donorByEmail = new Map(plan.donorEnds.map(de => [de.email, de]));
  const donorCarry = (email) => {
    const de = donorByEmail.get(email);
    return de ? [{ flag: de.donorFlag, gap_only: true, from_row_id: de.donorEmailId, from_destination: email, via: 'transfer' }] : [];
  };

  // A: donor-ends
  // Slice 3.5: cross-contact transfer — donor ends YESTERDAY to guarantee
  // no same-day ownership overlap with the recipient (see function JSDoc).
  for (const de of plan.donorEnds) {
    await conn.query(
      `UPDATE contact_emails
          SET end_date = DATE_SUB(CURDATE(), INTERVAL 1 DAY),
              is_primary = 0,
              end_reason = 'transferred', updated_by = ?
        WHERE id = ?`,
      [userId, de.donorEmailId]
    );
    await recomputePrimaryEmail(conn, de.donorContactId);
  }

  // B: demote displaced primary
  if (plan.existingPrimaryToDemote != null) {
    await conn.query(
      `UPDATE contact_emails
          SET is_primary = 0, updated_by = ?
        WHERE id = ?`,
      [userId, plan.existingPrimaryToDemote]
    );
  }

  // C: ENDs
  for (const id of plan.endIds) {
    await conn.query(
      `UPDATE contact_emails
          SET end_date = CURDATE(), is_primary = 0,
              end_reason = 'ended', updated_by = ?
        WHERE id = ?`,
      [userId, id]
    );
  }

  // D: end-and-replace OLDs
  for (const er of plan.endReplaces) {
    await conn.query(
      `UPDATE contact_emails
          SET end_date = CURDATE(), is_primary = 0,
              end_reason = 'replaced', updated_by = ?
        WHERE id = ?`,
      [userId, er.oldId]
    );
  }

  // E: end-and-replace NEWs (INSERT inheriting from old)
  for (const er of plan.endReplaces) {
    const old = er.current;
    const inc = er.validated;
    // is_primary inheritance has an extra guard: if THIS endReplace's old
    // row is the displaced primary (existingPrimaryToDemote === oldId)
    // AND the caller didn't explicitly set is_primary, force 0 — the
    // user has moved primary status to a different row this save, so the
    // replacement shouldn't reclaim it via stale-snapshot inheritance.
    let rowIsPrimary;
    if ('is_primary' in inc) {
      rowIsPrimary = inc.is_primary;
    } else if (plan.existingPrimaryToDemote === er.oldId) {
      rowIsPrimary = 0;
    } else {
      rowIsPrimary = old.is_primary;
    }
    const newEmailValue = 'email' in inc ? inc.email : old.email;
    // Consent (P1 + fix round) — see the phone step E note.
    const oldC = await optout.rowConsent(conn, { channel: 'email', rowId: er.oldId });
    const carryOld = { flag: oldC.current, from_row_id: er.oldId, from_destination: old.email, via: 'replace' };
    let emailIntent = 0;
    let emailCarried = [];
    if (!('email_optout' in inc)) {
      emailCarried = [carryOld];
    } else if (er.base !== undefined) {
      if (er.base !== oldC.current) throw optout.consentChanged('email', old.email);
      emailIntent = inc.email_optout;
    } else if (inc.email_optout === 1 && oldC.current === 1) {
      emailCarried = [carryOld];
    } else {
      emailIntent = inc.email_optout;
    }
    emailCarried.push(...donorCarry(newEmailValue));
    const row = {
      email:        newEmailValue,
      label:        'label'        in inc ? inc.label        : old.label,
      is_primary:   rowIsPrimary,
      email_optout: emailIntent,                     // bornRow below sets the consent-implied flag
      verified:     'verified'     in inc ? inc.verified     : old.verified,
      // Fresh window for the new value (see phone step E note).
      start_date:   await emailSvc.resolveStartDate(
                      conn, newEmailValue,
                      inc.start_date != null ? inc.start_date : null),
      notes:        'notes'        in inc ? inc.notes        : old.notes,
    };
    let newRowId;
    try {
      const [ins] = await conn.query(
        `INSERT INTO contact_emails
           (contact_id, email, label, is_primary,
            email_optout, verified,
            start_date, notes, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [cid, row.email, row.label, row.is_primary,
         row.email_optout, row.verified,
         row.start_date, row.notes, userId, userId]
      );
      newRowId = ins.insertId;
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        throw new Error(
          `Cannot replace email row ${er.oldId} → "${row.email}": ` +
          `concurrent update claimed this address. Refresh and retry.`
        );
      }
      throw err;
    }
    await optout.bornRow(conn, {
      channel: 'email', rowId: newRowId, destination: newEmailValue, intent: emailIntent, carried: emailCarried,
      actor: consentActor, contactId: cid, evidence: { row_id: newRowId, via: 'aggregate', ...(emailIntent && er.note ? { note: er.note } : {}) },
    });
  }

  // F: inserts
  for (const ins of plan.inserts) {
    const v = ins.validated;
    const isPrimary = v.is_primary === undefined ? 0 : v.is_primary;
    const startDate = await emailSvc.resolveStartDate(conn, v.email, v.start_date);
    let newRowId;
    try {
      const [ins] = await conn.query(
        `INSERT INTO contact_emails
           (contact_id, email, label, is_primary,
            email_optout, verified,
            start_date, notes, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [cid, v.email, v.label, isPrimary,
         v.email_optout, v.verified,                 // bornRow sets the consent-implied flag
         startDate, v.notes, userId, userId]
      );
      newRowId = ins.insertId;
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        throw new Error(
          `Cannot insert email "${v.email}": concurrent update ` +
          `claimed this address. Refresh and retry.`
        );
      }
      throw err;
    }
    await optout.bornRow(conn, {
      channel: 'email', rowId: newRowId, destination: v.email, intent: v.email_optout, carried: donorCarry(v.email),
      actor: consentActor, contactId: cid, evidence: { row_id: newRowId, via: 'aggregate' },
    });
  }

  // G: updates
  for (const upd of plan.updates) {
    const updateKeys = Object.keys(upd.validated).filter(k => k !== 'email');
    if (updateKeys.length === 0) continue;

    const v = { ...upd.validated };
    const beingEnded = 'end_date' in v && v.end_date !== null
                    && upd.current.end_date === null;
    if (beingEnded && upd.current.is_primary === 1) {
      v.is_primary = 0;
    }

    // start_date guard (window integrity) — mirrors the dedicated PATCH.
    if ('start_date' in v) {
      const ns     = emailSvc.ymd(v.start_date);
      const effEnd = emailSvc.ymd('end_date' in v ? v.end_date : upd.current.end_date);
      if (ns != null && effEnd != null && ns > effEnd) {
        throw new Error(`Cannot update email row ${upd.id}: start_date must be on or before end_date`);
      }
      await emailSvc.assertNoOwnershipOverlap(conn, upd.current.email, ns, effEnd, { excludeId: upd.id });
      v.start_date = ns;
    }

    // Consent (fix round MAJOR 2) — see _applyPhonePlan step G.
    let emailDecision = null;
    if ('email_optout' in v) {
      emailDecision = await optout.decideRowFlag(conn, { channel: 'email', rowId: upd.id, sent: v.email_optout, base: upd.base, actor: consentActor });
      v.email_optout = emailDecision.flag;
    }

    const setKeys = Object.keys(v).filter(k => k !== 'email');
    setKeys.push('updated_by');
    const setSQL  = setKeys.map(k => `\`${k}\` = ?`).join(', ');
    const setVals = setKeys.map(k => k === 'updated_by' ? userId : v[k]);

    try {
      await conn.query(
        `UPDATE contact_emails SET ${setSQL} WHERE id = ?`,
        [...setVals, upd.id]
      );
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        throw new Error(
          `Cannot update email row ${upd.id}: ` +
          `uniqueness constraint (likely uk_one_active_primary). ` +
          `Refresh and retry.`
        );
      }
      throw err;
    }
    if (emailDecision && emailDecision.action) {
      await optout.applyRowDecision(conn, { channel: 'email', rowId: upd.id, destination: upd.current.email, action: emailDecision.action,
        actor: consentActor, contactId: cid, evidence: { row_id: upd.id, via: 'aggregate', ...(upd.note ? { note: upd.note } : {}) } });
    }
  }

  // H: mirror recompute for this contact
  await recomputePrimaryEmail(conn, cid);

  return {
    emails_changed:   plan.changedCount,
    transferred_from: plan.transferredFrom,
  };
}


// ─────────────────────────────────────────────────────────────
// _planAddresses / _applyAddressPlan — no cross-contact collision,
// no end-and-replace category (addresses are UPDATE-in-place mutable).
// ─────────────────────────────────────────────────────────────

async function _planAddresses(conn, contactId, incoming) {
  const errors = [];
  const cid = parseInt(contactId, 10);

  const validRows = [];
  let primaryCount = 0;
  for (let i = 0; i < incoming.length; i++) {
    const row = incoming[i] || {};
    const hasId = row.id != null && row.id !== '';
    let validated;
    try {
      validated = addrSvc.validateAddressRow(row, { mode: hasId ? 'update' : 'insert' });
    } catch (e) {
      errors.push({ index: i, field: e.field || null, message: e.message });
      continue;
    }
    if (validated.is_primary === 1) primaryCount++;
    validRows.push({ index: i, id: hasId ? row.id : null, validated });
  }
  if (primaryCount > 1) {
    errors.push({
      index: -1,
      field: 'is_primary',
      message: 'Exactly one row may be marked is_primary',
    });
  }
  if (errors.length) return { errors, conflicts: [], plan: null };

  const [currentRows] = await conn.query(
    `SELECT id, address1, address2, city, state, zip, country,
            label, is_primary, verified,
            start_date, end_date, end_reason, notes
       FROM contact_addresses
      WHERE contact_id = ? AND end_date IS NULL`,
    [cid]
  );
  const currentById = new Map();
  for (const r of currentRows) currentById.set(r.id, r);

  // Addresses have no endReplace category — value changes are UPDATE-in-place.
  const ops = { inserts: [], updates: [], noOps: [] };
  const matchedIds = new Set();

  for (const vr of validRows) {
    if (vr.id != null) {
      const idNum = typeof vr.id === 'number' ? vr.id : parseInt(vr.id, 10);
      const current = currentById.get(idNum);
      if (!current) {
        errors.push({
          index: vr.index,
          field: 'id',
          message: `Address row ${vr.id} not found on this contact`,
        });
        continue;
      }
      matchedIds.add(idNum);

      if (_hasFieldDifferences(current, vr.validated)) {
        ops.updates.push({
          index: vr.index, id: idNum, current, validated: vr.validated,
        });
      } else {
        ops.noOps.push({ index: vr.index, id: idNum, current });
      }
    } else {
      ops.inserts.push({ index: vr.index, validated: vr.validated });
    }
  }

  const endIds = [];
  for (const cr of currentRows) {
    if (!matchedIds.has(cr.id)) endIds.push(cr.id);
  }

  if (errors.length) return { errors, conflicts: [], plan: null };

  let existingPrimaryToDemote = null;
  if (primaryCount === 1) {
    const existingPrimary = currentRows.find(r => r.is_primary === 1);
    if (existingPrimary) {
      const newPrimaryRow = validRows.find(vr => vr.validated.is_primary === 1);
      const newPrimaryId = newPrimaryRow && newPrimaryRow.id != null
        ? (typeof newPrimaryRow.id === 'number' ? newPrimaryRow.id : parseInt(newPrimaryRow.id, 10))
        : null;
      if (newPrimaryId !== existingPrimary.id) {
        existingPrimaryToDemote = existingPrimary.id;
      }
    }
  }

  return {
    errors: [],
    conflicts: [],
    plan: {
      existingPrimaryToDemote,
      endIds,
      inserts: ops.inserts,
      updates: ops.updates,
      changedCount: ops.inserts.length + ops.updates.length + endIds.length,
    },
  };
}


async function _applyAddressPlan(conn, contactId, plan, userId) {
  const cid = parseInt(contactId, 10);

  // B: demote displaced primary
  if (plan.existingPrimaryToDemote != null) {
    await conn.query(
      `UPDATE contact_addresses
          SET is_primary = 0, updated_by = ?
        WHERE id = ?`,
      [userId, plan.existingPrimaryToDemote]
    );
  }

  // C: ENDs
  for (const id of plan.endIds) {
    await conn.query(
      `UPDATE contact_addresses
          SET end_date = CURDATE(), is_primary = 0,
              end_reason = 'ended', updated_by = ?
        WHERE id = ?`,
      [userId, id]
    );
  }

  // F: inserts
  for (const ins of plan.inserts) {
    const v = ins.validated;
    const isPrimary = v.is_primary === undefined ? 0 : v.is_primary;
    try {
      await conn.query(
        `INSERT INTO contact_addresses
           (contact_id, address1, address2, city, state, zip, country,
            label, is_primary, verified,
            start_date, notes, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURDATE()), ?, ?, ?)`,
        [cid, v.address1, v.address2, v.city, v.state, v.zip, v.country,
         v.label, isPrimary, v.verified,
         v.start_date, v.notes, userId, userId]
      );
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        throw new Error(
          'Concurrent promote on this contact — another primary-active ' +
          'address row was created. Refresh and retry.'
        );
      }
      throw err;
    }
  }

  // G: updates (in-place address-value mutability is what makes addresses
  //    different from phones/emails — no endReplace category here).
  for (const upd of plan.updates) {
    const v = { ...upd.validated };
    const beingEnded = 'end_date' in v && v.end_date !== null
                    && upd.current.end_date === null;
    if (beingEnded && upd.current.is_primary === 1) {
      v.is_primary = 0;
    }

    const setKeys = Object.keys(v);
    setKeys.push('updated_by');
    const setSQL  = setKeys.map(k => `\`${k}\` = ?`).join(', ');
    const setVals = setKeys.map(k => k === 'updated_by' ? userId : v[k]);

    try {
      await conn.query(
        `UPDATE contact_addresses SET ${setSQL} WHERE id = ?`,
        [...setVals, upd.id]
      );
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        throw new Error(
          `Cannot update address row ${upd.id}: ` +
          `uniqueness constraint (likely uk_one_active_primary). ` +
          `Refresh and retry.`
        );
      }
      throw err;
    }
  }

  // H: mirror recompute
  await recomputePrimaryAddress(conn, cid);

  return {
    addresses_changed: plan.changedCount,
  };
}


// ─────────────────────────────────────────────────────────────
// listContacts
// ─────────────────────────────────────────────────────────────

/**
 * Sentinel `role` value meaning "holds no active role at all" — the one
 * option in the Contacts role filter that is not a role_code. Exported so
 * callers and tests name it instead of re-typing the literal.
 */
const ROLE_NONE = '-none';

/* ── BIRTHDAYS (SS's request, 2026-10-27) ────────────────────────────────────
   Self-contained so it can be pulled out whole: this block, the `birthdays`
   option and its two uses in listContacts (the WHERE and the ORDER BY), the
   route's pass-through + 400 in routes/api.contacts.js, and the Contacts
   tab's Birthdays select (index.html, tabContactsBirthdays).

   A window is a run of FIRM-LOCAL calendar days; the result is the month-day
   ('MMDD') of each, in order, so a contact matches on DATE_FORMAT(dob,'%m%d')
   and sorts by FIELD() position — upcoming first, wrapping past Dec 31 with
   no year arithmetic in SQL. A Feb 29 birthday rides Feb 28 in a non-leap
   year (placed right after it). */
const BIRTHDAY_WINDOWS = ['next7', 'next30', 'this_month', 'next_month'];

function birthdayDays(windowKey, todayISO) {
  if (!BIRTHDAY_WINDOWS.includes(windowKey)) return null;
  const today = todayISO
    ? DateTime.fromISO(todayISO, { zone: firmTz() })
    : DateTime.now().setZone(firmTz());
  let start = today.startOf('day');
  let end;
  if (windowKey === 'next7')        end = start.plus({ days: 6 });
  else if (windowKey === 'next30')  end = start.plus({ days: 29 });
  else if (windowKey === 'this_month') { start = start.startOf('month'); end = start.endOf('month').startOf('day'); }
  else { start = start.plus({ months: 1 }).startOf('month'); end = start.endOf('month').startOf('day'); }
  const days = [];
  for (let d = start; d <= end; d = d.plus({ days: 1 })) {
    days.push(d.toFormat('MMdd'));
    if (d.month === 2 && d.day === 28 && !d.isInLeapYear) days.push('0229');
  }
  return days;
}


/**
 * List contacts with search, filters, and pagination.
 *
 * Search uses FULLTEXT on contact_name for text queries,
 * with LIKE fallback for phone/email patterns.
 */
async function listContacts(db, {
  query  = '',
  type   = null,
  tags   = null,
  role   = null,
  cf     = null,      // custom_table_view C1: cf_ keys wanted as columns
  birthdays = null,
  today  = null,      // tests: the firm-local date the birthday window counts from
  sort_by  = 'c.contact_lname',
  sort_dir = 'ASC',
  limit  = 50,
  offset = 0
} = {}) {
  const where = [];
  const params = [];

  // BIRTHDAYS — see birthdayDays. Unknown window → the route already 400'd.
  const bdays = birthdays ? birthdayDays(birthdays, today) : null;
  if (bdays) {
    where.push(`DATE_FORMAT(c.contact_dob, '%m%d') IN (${bdays.map(() => '?').join(',')})`);
    params.push(...bdays);
  }

  if (query) {
    if (/^\d+$/.test(query)) {
      const digits = query.replace(/\D/g, '');
      if (digits.length >= 7) {
        // Slice 3 Stage B.1: EXISTS subquery reaches into contact_phones.
        // Ended rows included by design (orphan-log auto-link case).
        // Leading-wildcard LIKE can't use idx_phone; full scan inside subquery
        // is <10ms at current scale (~975 active phones). Revisit at 10x growth.
        where.push(`(
          c.contact_phone     LIKE ?
          OR c.contact_phone2 LIKE ?
          OR EXISTS (
            SELECT 1 FROM contact_phones cp
             WHERE cp.contact_id = c.contact_id
               AND cp.phone LIKE ?
          )
        )`);
        params.push(`%${digits}%`, `%${digits}%`, `%${digits}%`);
      } else {
        where.push(`c.contact_id = ?`);
        params.push(parseInt(query, 10));
      }
    } else if (query.includes('@')) {
      // Slice 3 Stage B.1: EXISTS subquery reaches into contact_emails.
      // Ended rows included by design (orphan-log auto-link case).
      // Leading-wildcard LIKE can't use idx_email; full scan inside subquery
      // is <10ms at current scale (~968 active emails). Revisit at 10x growth.
      where.push(`(
        c.contact_email     LIKE ?
        OR c.contact_email2 LIKE ?
        OR EXISTS (
          SELECT 1 FROM contact_emails ce
           WHERE ce.contact_id = c.contact_id
             AND ce.email LIKE ?
        )
      )`);
      const q = `%${escapeLike(query)}%`;
      params.push(q, q, q);
    } else {
      where.push(`(
        MATCH(c.contact_name) AGAINST(? IN BOOLEAN MODE)
        OR c.contact_name LIKE ?
        OR CONCAT(c.contact_fname, ' ', c.contact_lname) LIKE ?
        OR c.contact_fname LIKE ?
        OR c.contact_lname LIKE ?
      )`);
      const q = `%${escapeLike(query)}%`;
      params.push(`${query}*`, q,q, q, q);
    }
  }

  if (type) {
    where.push('c.contact_type = ?');
    params.push(type);
  }

  if (tags) {
    where.push('c.contact_tags LIKE ?');
    params.push(`%${escapeLike(tags)}%`);
  }

  // Role-forms slice: filter to contacts holding an ACTIVE contact_roles row
  // for one role code. EXISTS (not a JOIN) so the case_relate GROUP BY row
  // set is untouched; alias crl because `cr` is already case_relate here.
  // idx_role_active (role, active) covers the subquery's WHERE; the
  // contact_id probe rides uk_contact_role. Omitted/blank role → clause
  // absent → SQL byte-identical to pre-slice (pinned in
  // tests/contactRoles.roleForms.test.js).
  //
  // ROLE_NONE is the negation of the same axis: contacts holding NO active
  // role row at all — today's "everyone who isn't a judge or a trustee",
  // and automatically correct for whatever role types get added later. It
  // rides the same `role` param (one <select>, one query key) rather than a
  // second boolean, and its sentinel is unspellable as a real code:
  // contactRoleService's SLUG_RE is /^[a-z0-9_]{1,40}$/, so no role_code can
  // ever contain a '-' and collide with it.
  const roleCode = role == null ? '' : String(role).trim();
  // F2: several codes ride as CSV or array → ONE EXISTS over role IN (…).
  // Entries are held to contactRoleService's SLUG_RE shape, which silently
  // drops '-none' (unspellable as a code) and empties from a list; a list
  // that filters to nothing adds no clause. The lone-value paths below stay
  // byte-identical to the role-forms slice (pinned test).
  const roleParts = Array.isArray(role) ? role.map((s) => String(s).trim())
    : roleCode.includes(',') ? roleCode.split(',').map((s) => s.trim())
    : null;
  const roleList = roleParts && roleParts.filter((s) => /^[a-z0-9_]{1,40}$/.test(s));
  if (roleList && roleList.length) {
    where.push(`EXISTS (
      SELECT 1 FROM contact_roles crl
       WHERE crl.contact_id = c.contact_id
         AND crl.role IN (${roleList.map(() => '?').join(',')})
         AND crl.active = 1
    )`);
    params.push(...roleList);
  } else if (roleList) {
    // a list was given but nothing in it is a code — no clause (All)
  } else if (roleCode === ROLE_NONE) {
    where.push(`NOT EXISTS (
      SELECT 1 FROM contact_roles crl
       WHERE crl.contact_id = c.contact_id
         AND crl.active = 1
    )`);
  } else if (roleCode) {
    where.push(`EXISTS (
      SELECT 1 FROM contact_roles crl
       WHERE crl.contact_id = c.contact_id
         AND crl.role = ?
         AND crl.active = 1
    )`);
    params.push(roleCode);
  }

  const whereSQL = where.length ? `WHERE ${where.join(" AND ")}` : "";

  // Every order ends on contact_id so a page boundary never repeats or skips
  // a row among equal names. DOB: the ~80% with none sort LAST either way.
  const SORT_WHITELIST = {
    "contact_lname ASC": "c.contact_lname ASC, c.contact_fname ASC",
    "contact_lname DESC": "c.contact_lname DESC, c.contact_fname DESC",
    "contact_fname ASC": "c.contact_fname ASC, c.contact_lname ASC",
    "contact_fname DESC": "c.contact_fname DESC, c.contact_lname DESC",
    "contact_id ASC": "c.contact_id ASC",
    "contact_id DESC": "c.contact_id DESC",
    "contact_dob ASC": "c.contact_dob IS NULL, c.contact_dob ASC",
    "contact_dob DESC": "c.contact_dob IS NULL, c.contact_dob DESC",
  };
  const orderParams = [];
  if (bdays) orderParams.push(...bdays);

  // ── Custom-field columns (custom_table_view C1) ──
  // Composition (requested ∩ active+flagged contact defs) and the ER 1054
  // retry are fieldDefs.composeListCf / queryListWithCf, shared with
  // listCases — the registry, never the client, supplies every identifier
  // that reaches SQL. The ORDER BY depends on the composition (a scalar
  // requested cf may be the sort; a multiselect never), so it is built per
  // attempt inside selectSql; orderParams are bdays-only and fixed across
  // the retry. With no cf the SQL is byte-identical to the pre-C1 text
  // (pinned in tests/contactRoles.roleForms.test.js).
  const selectSql = (cfDefs) => {
    let orderClause =
      SORT_WHITELIST[`${sort_by} ${sort_dir}`] ||
      SORT_WHITELIST[sort_by];
    if (!orderClause) {
      const d = cfDefs.find((x) => x.field_key === sort_by && x.field_type !== 'multiselect');
      orderClause = d
        ? `c.\`${d.field_key}\` ${sort_dir === 'DESC' ? 'DESC' : 'ASC'}`
        : SORT_WHITELIST["contact_lname ASC"];
    }
    if (bdays) {
      // BIRTHDAYS — upcoming first, whatever the sort controls say.
      orderClause = `FIELD(DATE_FORMAT(c.contact_dob, '%m%d'), ${bdays.map(() => '?').join(',')}), `
        + SORT_WHITELIST["contact_lname ASC"];
    }
    orderClause += ", c.contact_id ASC";
    return `SELECT
     c.contact_id, c.contact_type, c.contact_name,
     c.contact_fname, c.contact_mname, c.contact_lname,
     c.contact_phone, c.contact_email,
     c.contact_address, c.contact_city, c.contact_state, c.contact_zip,
     c.contact_tags,
     IFNULL(DATE_FORMAT(c.contact_dob, '%M %e, %Y'), '') AS dob,
     JSON_ARRAYAGG(
       JSON_OBJECT(
         'case_number', COALESCE(ca.case_number_full, ca.case_number, ca.case_id),
         'case_id',      ca.case_id,
         'case_type',    ca.case_type,
         'case_subtype', ca.case_subtype
       )
     ) AS cases${cfDefs.map((d) => `,
     c.\`${d.field_key}\``).join('')}
   FROM contacts c
   LEFT JOIN case_relate cr ON c.contact_id = cr.case_relate_client_id
   LEFT JOIN cases ca ON cr.case_relate_case_id = ca.case_id
   ${whereSQL}
   GROUP BY c.contact_id
   ORDER BY ${orderClause}
   LIMIT ? OFFSET ?`;
  };

  const contacts = await fieldDefs.queryListWithCf(db, {
    entity: 'contact', cf, buildSql: selectSql,
    params: [...params, ...orderParams, parseInt(limit), parseInt(offset)],
    caller: 'listContacts',
  });

  const [[{ total }]] = await db.query(
    `SELECT COUNT(DISTINCT c.contact_id) AS total
   FROM contacts c
   LEFT JOIN case_relate cr ON c.contact_id = cr.case_relate_client_id
   LEFT JOIN cases ca ON cr.case_relate_case_id = ca.case_id
   ${whereSQL}`,
    params,
  );

  return { contacts, total };
}


// ─────────────────────────────────────────────────────────────
// getContact — respects `include` parameter
// ─────────────────────────────────────────────────────────────

/**
 * Fetch a single contact, optionally with related entities.
 *
 * @param {object} db
 * @param {number} contactId
 * @param {string} [include] — comma-separated:
 *   'cases,appts,tasks,log,sequences,phones,emails,addresses'
 * @returns {object|null} null if contact not found
 */
async function getContact(db, contactId, include = '', { logLimit = DEFAULT_LOG_LIMIT } = {}) {
  const [[raw]] = await db.query(
    'SELECT * FROM contacts WHERE contact_id = ?',
    [contactId]
  );
  if (!raw) return null;
  const contact = { ...raw };

  const result = { contact };

  const parts = include
    ? include.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
    : [];

  if (parts.includes('cases')) {
    const [cases] = await db.query(
      `SELECT
       ca.case_id, ca.case_number, ca.case_number_full,
       ca.case_type, ca.case_subtype, ca.case_stage, ca.case_status,
       ca.brand_id,
       cr.case_relate_type AS relate_type,
       IFNULL(DATE_FORMAT(ca.case_open_date,  '%b. %e, %Y'), '') AS open,
       IFNULL(DATE_FORMAT(ca.case_file_date,  '%b. %e, %Y'), '') AS file,
       IFNULL(DATE_FORMAT(ca.case_close_date, '%b. %e, %Y'), '') AS close
      FROM case_relate cr
      JOIN cases ca ON cr.case_relate_case_id = ca.case_id
      WHERE cr.case_relate_client_id = ?
      ORDER BY ca.case_open_date DESC`,
      [contactId],
    );
    result.cases = cases;
  }

  if (parts.includes('appts')) {
    const [appts] = await db.query(
      `SELECT
         a.appt_id, a.appt_type, a.appt_status, a.appt_date, a.appt_end,
         a.appt_length, a.appt_platform, a.appt_case_id, a.appt_note,
         a.appt_with,
         DATE_FORMAT(a.appt_date, '%Y-%m-%dT%H:%i') AS appt_datetime_local,
         DATE_FORMAT(a.appt_date, '%b. %e, %Y') AS format_date,
         DATE_FORMAT(a.appt_date, '%h:%i %p')   AS time,
         u.user_name AS with_name
       FROM appts a
       LEFT JOIN users u ON a.appt_with = u.user
       WHERE a.appt_client_id = ?
       ORDER BY a.appt_date DESC`,
      [contactId],
    );
    result.appts = appts;
  }

  if (parts.includes('tasks')) {
    const [tasks] = await db.query(
      `SELECT
         t.task_id, t.task_status, t.task_title, t.task_desc,
         t.task_due, t.task_date,
         uf.user_name AS from_name,
         ut.user_name AS to_name
       FROM tasks t
       LEFT JOIN users uf ON t.task_from = uf.user
       LEFT JOIN users ut ON t.task_to   = ut.user
       WHERE (t.task_link_type = 'contact' AND t.task_link_id = ?)
          OR (t.task_link_type IS NULL AND t.task_link = ?)
       ORDER BY t.task_date DESC`,
      [String(contactId), String(contactId)]
    );
    result.tasks = tasks;
  }

  if (parts.includes('log')) {
    // Slice 1: delegated to logService._buildContactLogWhere so this
    // matches /api/log?link_type=contact&link_id=... 1:1.
    //
    // The four-source semantic (contact-typed + NULL-typed + date-
    // windowed phone + date-windowed email) lives in the helper; the
    // SELECT shape below mirrors listLog's enriched shape.
    //
    // Slice 4 (entity hydration): SELECT + JOIN tree brought up to
    // listLog parity so phone/email-typed rows surfaced via the
    // EXISTS filter also arrive hydrated with contact_id/contact_name
    // (and, where applicable, case_id/case_number). Renderers consuming
    // this payload (currently dormant — entity-view log tabs hit
    // /api/log directly) get the same fields the global feed gets.
    //
    // Pre-existing dup-case-number caveat: the triple-OR cases JOIN
    // can multiply rows whose log_link matches case_number or
    // case_number_full shared by multiple cases. Acknowledged data
    // debt; see logService listLog comment.
    const { whereFragment, params: logWhereParams } =
      logService._buildContactLogWhere(contactId);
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

  if (parts.includes('sequences')) {
    const [sequences] = await db.query(
      `SELECT
         se.id, se.status, se.current_step, se.total_steps,
         se.cancel_reason, se.enrolled_at, se.completed_at,
         st.name AS template_name, st.type AS template_type
       FROM sequence_enrollments se
       JOIN sequence_templates st ON se.template_id = st.id
       WHERE se.contact_id = ?
       ORDER BY se.enrolled_at DESC`,
      [contactId]
    );
    result.sequences = sequences;
  }

  // Slice 3 Stage A: child-table includes via the per-service listers
  // (which already filter to active rows by default and include the
  // created_by_name / updated_by_name joins).
  if (parts.includes('phones')) {
    const r = await phoneSvc.listContactPhones(db, contactId);
    result.phones = r ? r.phones : [];
  }
  if (parts.includes('emails')) {
    const r = await emailSvc.listContactEmails(db, contactId);
    result.emails = r ? r.emails : [];
  }
  if (parts.includes('addresses')) {
    const r = await addrSvc.listContactAddresses(db, contactId);
    result.addresses = r ? r.addresses : [];
  }

  return result;
}


// ─────────────────────────────────────────────────────────────
// createContact — wrapped in transaction; dual-write to all three children
// ─────────────────────────────────────────────────────────────

/**
 * Create a new contact. Simple insert — no find-or-create logic.
 * (Use the intake routes for find-or-create.)
 *
 * DB triggers auto-compute contact_name, contact_lfm_name, contact_rname.
 *
 * KIND (org-contacts slice 1). `kind` is the entity axis and is orthogonal to
 * `type` (contact_type), which is a dirty free-text role label and is left
 * alone. Two shapes:
 *
 *   kind 'person' — fname required; lname may be blank (single-name
 *                   contacts, 2026-11-30 — the name triggers trim cleanly).
 *   kind 'org'    — org_name required; fname/mname/lname are FORCED blank so
 *                   the trigger's org branch is the only writer of the derived
 *                   names. pname is NOT forced: it is Preferred Name for a
 *                   person and DBA for an org, one column serving both, and
 *                   the contact form's org mode writes into it. dob is left
 *                   alone too — the form relabels it "Date formed".
 *
 * contact_kind is a plain varchar, and this session's sql_mode has no
 * STRICT_TRANS_TABLES, so nothing DB-side rejects a garbage kind. The
 * validation below is the only gate.
 *
 * Mints contacts.contact_token (22-char base62 via lib/token; legacy rows
 * 32-hex) at creation so booking links ({{contacts.contact_token}}) resolve
 * without a separate mint step.
 *
 * SLICE 2 DUAL-WRITE: after the contacts INSERT, propagate the primary
 * phone/email/address into the corresponding child tables as primary-
 * active rows. force=true semantics for phone/email on cross-contact
 * collisions (silently transfer). Addresses have no collision check.
 *
 * The whole operation runs in a transaction so that if a child INSERT
 * fails non-recoverably, the contacts INSERT is rolled back too —
 * avoiding a drifted-state contact with no child rows.
 *
 * `phone2` / `email2` write to the legacy columns only; they are NOT
 * propagated to child tables (vestigial).
 *
 * CUSTOM FIELDS (S6, ref/CUSTOM_FIELDS_DESIGN.md §3 "Defaults"): every active
 * contact def carrying a `default_value` is stamped into `custom` by the
 * INSERT itself — one write, never a follow-up UPDATE, and never retroactive
 * for contacts that already exist. An explicit cf_ key in the payload is a
 * 400, not a silent drop: values belong to PATCH (the create-then-patch fence).
 *
 * @param {object} db
 * @param {object} opts
 * @param {object} [opts2]
 * @param {number} [opts2.userId=0]
 * @returns {{ contact_id: number, contact_name: string }}
 */
async function createContact(db, {
  kind     = 'person',
  org_name = '',
  fname,
  mname  = '',
  lname,
  phone  = '',
  email  = '',
  type   = 'Client',
  pname  = '',
  address = '',
  city   = '',
  state  = '',
  zip    = '',
  dob    = null,
  marital_status = null,
  phone2 = '',
  email2 = '',
  tags   = '',
  notes  = '',
  // Phase 1 (dialog rationalization): optional start_date overrides for the
  // primary phone/email child rows. 'YYYY-MM-DD' or null. Both go through
  // contactPhoneService/contactEmailService.resolveStartDate: null requested
  // → NULL ("since forever") when the value was never held before, else
  // MAX(end_date)+1 — never a CURDATE() fallback. Used by the orphan-adopt
  // create-new branch to backdate ownership to the value's earliest-seen log
  // date. Validated upstream in the intake route.
  phone_start_date = null,
  email_start_date = null,
  // Everything the list above doesn't name. Collected ONLY so the S6 block
  // below can refuse a cf_ key loudly instead of dropping it silently; no
  // other key in here is read, and none ever reaches the INSERT.
  ...extraAtCreate
}, { userId = 0, consentActor = null } = {}) {
  // ── kind gate ────────────────────────────────────────────────
  const normalizedKind = String(kind || 'person').trim().toLowerCase();
  if (!CONTACT_KINDS.has(normalizedKind)) {
    throw new Error(
      `createContact: kind must be one of ${[...CONTACT_KINDS].join(', ')} (got "${kind}")`
    );
  }

  let orgName = String(org_name == null ? '' : org_name).trim();

  if (normalizedKind === 'org') {
    if (!orgName) throw new Error('createContact requires org_name when kind is org');
    if (orgName.length > ORG_NAME_MAX) {
      throw new Error(`createContact: org_name exceeds ${ORG_NAME_MAX} characters`);
    }
    // The trigger's org branch is the sole writer of the derived names, and
    // a stray name part would be invisible in the UI but visible in exports.
    fname = '';
    mname = '';
    lname = '';
    // pname is deliberately NOT blanked — DBA lives there on an org.
    // marital_status / dob need no special handling here: both already
    // default to null in the signature, so an org that does not pass them
    // stores NULL. `dob` is NOT forced blank when supplied — the form
    // relabels it "Date formed" and an org legitimately has one.
  } else {
    if (!fname) throw new Error('createContact requires fname');
    // lname may be blank (single-name contacts, 2026-11-30) — but never NULL:
    // contact_lname is NOT NULL and a single-row INSERT of NULL errors even
    // under this non-strict sql_mode.
    if (lname == null) lname = '';
    orgName = '';
  }

  const normalizedPhone   = normalizePhone(phone);
  const normalizedPhone2  = normalizePhone(phone2);
  const normalizedEmail   = normalizeEmail(email);
  const normalizedEmail2  = normalizeEmail(email2);

  // ── Custom fields at create (S6) ─────────────────────────────────────────
  // This function is the ONLY `INSERT INTO contacts` in the codebase, so
  // stamping here covers every entrance: POST /api/contacts, both intake
  // routes, the petition's two debtors, and booking's find-or-create.
  //
  // EXPLICIT cf_ KEYS ARE REFUSED, and that is the point of this block.
  // POST /api/contacts hands `req.body` to this function wholesale, and this
  // signature destructures a fixed parameter list — so before S6 a cf_ key in
  // that body was silently DROPPED. With defaults arriving, silence would get
  // worse than nothing: the caller would receive the DEFAULT where they asked
  // for their own value. So say so instead. Values go through the update
  // chokepoint, which is the create-then-patch fence S2 put up on purpose
  // (design doc §7 "Kept-small fences") and which S6 does not open.
  fieldDefs.assertNoCustomAtCreate(extraAtCreate, 'createContact', 'PATCH /api/contacts/:id');
  const customAtCreate = fieldDefs.customCreateValue(
    await fieldDefs.defaultsObject(db, 'contact'));

  // P1-fix (design §4.4): a pure-DB span — re-run once on ER_LOCK_DEADLOCK (the
  // comm_consent_state gap cycle). Everything external runs after it returns.
  const out = await retryOnDeadlock(() => db.withTransaction(async (conn) => {

    // Booking token minted at birth — same mint as the mint-or-return
    // endpoint in routes/booking.js (lib/token base62, PUBLIC_TOKEN_RE-
    // compatible). Lets templates use {{contacts.contact_token}} without a
    // mint step.
    const bookingToken = generateToken();

    // 1. Insert the contacts row
    //
    // `custom` (S6) is named ONLY when there is something to stamp; otherwise
    // the column's own `NOT NULL DEFAULT (JSON_OBJECT())` supplies `{}` and
    // this statement is byte-identical to the pre-S6 one. One write, no
    // follow-up UPDATE (design doc §3) — the row is born with its defaults, so
    // the post-commit `SELECT *` that builds the contact.created envelope
    // picks up the cf_ virtual columns with no extra work.
    const [result] = await conn.query(
      `INSERT INTO contacts
         (contact_kind, contact_org_name,
          contact_fname, contact_mname, contact_lname, contact_pname,
          contact_phone, contact_email, contact_type,
          contact_address, contact_city, contact_state, contact_zip,
          contact_dob, contact_marital_status,
          contact_phone2, contact_email2,
          contact_tags, contact_notes, contact_token, contact_created
          ${customAtCreate ? ', `custom`' : ''})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW()
          ${customAtCreate ? ', ?' : ''})`,
      [
        normalizedKind, orgName,
        fname, mname, lname, pname,
        normalizedPhone, normalizedEmail, type,
        address, city, state, zip,
        dob, marital_status,
        normalizedPhone2, normalizedEmail2,
        tags, notes, bookingToken,
        ...(customAtCreate ? [customAtCreate] : [])
      ]
    );

    const newId = result.insertId;
    const optout = require('./optoutService'); // lazy (convention): optoutService loads the row services

    // 2. Propagate phone (force=true semantics on cross-contact collision)
    if (normalizedPhone) {
      const [[collision]] = await conn.query(
        `SELECT id, contact_id, sms_optout AS donor_flag FROM contact_phones
          WHERE phone = ? AND end_date IS NULL`,
        [normalizedPhone]
      );
      if (collision) {
        // Slice 3.5: cross-contact transfer — donor ends YESTERDAY to
        // guarantee no same-day ownership overlap with the recipient.
        // Same rule as _propagatePhone's collision branch; see that
        // function's JSDoc for the edge-case note.
        await conn.query(
          `UPDATE contact_phones
              SET end_date = DATE_SUB(CURDATE(), INTERVAL 1 DAY),
                  is_primary = 0,
                  end_reason = 'transferred', updated_by = ?
            WHERE id = ?`,
          [userId, collision.id]
        );
        await recomputePrimaryPhone(conn, collision.contact_id);
      }

      // start_date: caller-supplied (orphan-adopt "create new" prefill,
      // overlap-validated) or auto-resolved (NULL for a never-held
      // number, else last holder's end + 1 day).
      const phoneStart = await phoneSvc.resolveStartDate(conn, normalizedPhone, phone_start_date);
      const [phoneIns] = await conn.query(
        `INSERT INTO contact_phones
           (contact_id, phone, is_primary, start_date, created_by, updated_by)
         VALUES (?, ?, 1, ?, ?, ?)`,
        [newId, normalizedPhone, phoneStart, userId, userId]
      );
      // Consent (P1): row written, then born from the number's state — an
      // intake transfer keeps the opt-out (the donor's flag carries where the
      // number has no state yet). Never an opt-in.
      await optout.bornRow(conn, {
        channel: 'sms', rowId: phoneIns.insertId, destination: normalizedPhone,
        carried: collision ? [{ flag: collision.donor_flag, gap_only: true, from_row_id: collision.id, from_destination: normalizedPhone, via: 'transfer' }] : [],
        actor: optout.writerActor(consentActor, userId), contactId: newId, evidence: { row_id: phoneIns.insertId, via: 'contact_create' },
      });
      await recomputePrimaryPhone(conn, newId);
    }

    // 3. Propagate email (parallel to phone)
    if (normalizedEmail) {
      const [[collision]] = await conn.query(
        `SELECT id, contact_id, email_optout AS donor_flag FROM contact_emails
          WHERE email = ? AND end_date IS NULL`,
        [normalizedEmail]
      );
      if (collision) {
        // Slice 3.5: cross-contact transfer — donor ends YESTERDAY to
        // guarantee no same-day ownership overlap with the recipient.
        // Same rule as _propagateEmail's collision branch.
        await conn.query(
          `UPDATE contact_emails
              SET end_date = DATE_SUB(CURDATE(), INTERVAL 1 DAY),
                  is_primary = 0,
                  end_reason = 'transferred', updated_by = ?
            WHERE id = ?`,
          [userId, collision.id]
        );
        await recomputePrimaryEmail(conn, collision.contact_id);
      }

      // start_date: see the phone block above.
      const emailStart = await emailSvc.resolveStartDate(conn, normalizedEmail, email_start_date);
      const [emailIns] = await conn.query(
        `INSERT INTO contact_emails
           (contact_id, email, is_primary, start_date, created_by, updated_by)
         VALUES (?, ?, 1, ?, ?, ?)`,
        [newId, normalizedEmail, emailStart, userId, userId]
      );
      // Consent (P1): born from the address's marketing state — see the phone block.
      await optout.bornRow(conn, {
        channel: 'email', rowId: emailIns.insertId, destination: normalizedEmail,
        carried: collision ? [{ flag: collision.donor_flag, gap_only: true, from_row_id: collision.id, from_destination: normalizedEmail, via: 'transfer' }] : [],
        actor: optout.writerActor(consentActor, userId), contactId: newId, evidence: { row_id: emailIns.insertId, via: 'contact_create' },
      });
      await recomputePrimaryEmail(conn, newId);
    }

    // 4. Propagate address (no collision check)
    if (address || city || state || zip) {
      await conn.query(
        `INSERT INTO contact_addresses
           (contact_id, address1, address2, city, state, zip, country,
            label, is_primary, start_date, created_by, updated_by)
         VALUES (?, ?, '', ?, ?, ?, 'US', 'Other', 1, CURDATE(), ?, ?)`,
        [newId, address || '', city || '', state || '', zip || '',
         userId, userId]
      );
      await recomputePrimaryAddress(conn, newId);
    }

    // 5. Re-fetch to get trigger-computed name fields
    const [[created]] = await conn.query(
      'SELECT contact_id, contact_name FROM contacts WHERE contact_id = ?',
      [newId]
    );

    return { contact_id: newId, contact_name: created.contact_name };
  }));

  // One-way Google Contacts sync (fire-and-forget; never blocks the response).
  // Post-commit (it already ran after commit); kept outside the transaction body
  // so the withTransaction auto-retry can never re-fire it.
  try { require('./gContactsService').pushContact(db, out.contact_id).catch(e => console.warn('[GCONTACTS] push on create:', e.message)); } catch (_) {}

  // Trigger: contact.created (fire-and-forget, post-commit). Re-fetch for the
  // full-row envelope (the transaction only returns id + name). SSN is
  // stripped by the envelope builder.
  (async () => {
    const [[row]] = await db.query('SELECT * FROM contacts WHERE contact_id = ?', [out.contact_id]);
    if (row) {
      domainEvents.emit(db, 'contact.created', {
        contact_id: out.contact_id,
        actor: { user_id: userId },
        data: row,
      });
    }
  })().catch(err => console.error('[CONTACT SERVICE] contact.created emit failed:', err.message));

  return out;
}


// ─────────────────────────────────────────────────────────────
// updateContact — Slice 3 Stage A — scalar + aggregate reconcile
// ─────────────────────────────────────────────────────────────

/**
 * Update one or more fields on a contact.
 *
 * Whitelist enforced — blocks the PK and trigger-computed fields (contact_ssn
 * is an ordinary writable column since the 2026-09-24 ruling).
 * DB trigger handles: recomputing name fields + logging changes on the
 * contacts row.
 *
 * KIND (org-contacts slice 1): contact_kind and contact_org_name are on the
 * whitelist. A kind switch is validated against the RESULTING row shape —
 * → 'org' needs a non-empty contact_org_name (in this patch or already
 * stored), → 'person' needs fname + lname. Without that guard the trigger
 * would branch on the new kind, find nothing to compute from, and write
 * blank derived names with no error (the columns are NOT NULL, and '' is
 * legal under this session's non-strict sql_mode).
 *
 * SLICE 2 DUAL-WRITE: when contact_phone / contact_email /
 * contact_address|city|state|zip appear in `fields` (and no aggregate
 * array is also supplied for that kind), the legacy single-value
 * propagator updates the primary-active child row.
 *
 * SLICE 3 STAGE A: when `phones` / `emails` / `addresses` arrays are
 * supplied in `fields`, the aggregate reconciler is the source of truth
 * for that kind. Legacy propagation for the same kind is skipped.
 *
 *   - Validation errors across all three kinds are collected and thrown
 *     together (Error with .errors = { phones: [...], emails: [...],
 *     addresses: [...], contact: [...] }).
 *   - Cross-contact collisions are thrown as Error with .conflicts =
 *     [{ kind, from_contact_id, ... }, ...] when !force; force=true
 *     converts collisions into silent donor-ends in the same
 *     transaction.
 *
 * `contact_phone2` / `contact_email2` write to the legacy columns only;
 * they are NOT propagated to child tables (vestigial).
 *
 * CUSTOM FIELDS (S2, ref/CUSTOM_FIELDS_DESIGN.md §3): cf_ keys never meet the
 * ALLOWED list — fieldDefs.splitCustomFields takes them out first (each must
 * name an ACTIVE contact def and carry a valid value — 400 otherwise) and
 * they are written as ONE `custom = JSON_REMOVE(JSON_SET(custom, …), …)`
 * clause inside the same scalar UPDATE (which now runs for a cf_-only patch
 * too). `custom` itself is never a writable key. updated_fields / changes
 * name the cf_ keys individually; the old values come from adding `custom`
 * to the in-transaction diff pre-read.
 *
 * The whole operation runs in a transaction so the contacts UPDATE,
 * legacy propagation (where applicable), and aggregate reconcilers land
 * atomically.
 *
 * @param {object} db
 * @param {number} contactId
 * @param {object} fields - column: value pairs (+ optional phones/emails/addresses arrays)
 * @param {object} [opts]
 * @param {number} [opts.userId=0]
 * @param {boolean} [opts.force=false]   - silent transfer on cross-contact phone/email collision
 * @param {boolean} [opts.customFillOnly=false] - leads L2c: a caller that may
 *   only FILL custom fields holding nothing (the public booking page). The
 *   payload is cf_ values only (400 otherwise); each is validated as ever and
 *   written ONLY where the contact holds no value for the key. Race-safe
 *   against a staff save: in this mode the transaction's pre-read takes the
 *   row lock (FOR UPDATE), the keys the row already holds are set aside, and
 *   the rest go in with JSON_INSERT (which never replaces a held key) — a
 *   concurrent save either committed first and is kept, or waits on the row
 *   and lands after. The return gains `filled` (keys written) and `kept`
 *   ({ key: the value the contact holds, untouched }); updated_fields,
 *   changes, the log row and contact.updated name the filled keys only, and
 *   when nothing was filled no statement writes (contact_updated is not
 *   bumped). Off by default: every other caller is exactly as before.
 * @returns {{ contact_id: number, updated_fields: string[], phones_changed?, emails_changed?, addresses_changed?, transferred_from? }}
 */
async function updateContact(db, contactId, fields, { userId = 0, force = false, consentActor = null, customFillOnly = false } = {}) {
  if (!fields || !Object.keys(fields).length) {
    throw new Error('updateContact requires at least one field');
  }

  // Custom fields (S2): cf_ keys leave here, validated; the rest of this
  // function sees only coreFields.
  const { coreFields, customSets: customSetsGiven, customRemoves, customKeys: customKeysGiven } =
    await fieldDefs.splitCustomFields(db, 'contact', fields);
  if (customFillOnly) fieldDefs.assertFillOnlyPayload('updateContact', coreFields, customSetsGiven, customRemoves);
  const customSqlGiven = fieldDefs.customAssignment(customSetsGiven, customRemoves);

  // Detect aggregate arrays. Use hasOwnProperty so `phones: []` (empty
  // array, "end all current") is distinguishable from `phones` absent.
  const hasPhones    = Object.prototype.hasOwnProperty.call(coreFields, 'phones');
  const hasEmails    = Object.prototype.hasOwnProperty.call(coreFields, 'emails');
  const hasAddresses = Object.prototype.hasOwnProperty.call(coreFields, 'addresses');

  const phones    = hasPhones    ? coreFields.phones    : undefined;
  const emails    = hasEmails    ? coreFields.emails    : undefined;
  const addresses = hasAddresses ? coreFields.addresses : undefined;

  if (hasPhones    && !Array.isArray(phones))    throw new Error('phones must be an array');
  if (hasEmails    && !Array.isArray(emails))    throw new Error('emails must be an array');
  if (hasAddresses && !Array.isArray(addresses)) throw new Error('addresses must be an array');

  // Strip nested keys + (when aggregate supplied) the corresponding
  // mirror scalars — the reconciler is authoritative and the scalar
  // would be silently overridden by the mirror recompute anyway. Keep
  // contact_phone2 / contact_email2 (vestigial; not governed by aggregates).
  const scalarFields = { ...coreFields };
  delete scalarFields.phones;
  delete scalarFields.emails;
  delete scalarFields.addresses;
  if (hasPhones)    delete scalarFields.contact_phone;
  if (hasEmails)    delete scalarFields.contact_email;
  if (hasAddresses) {
    delete scalarFields.contact_address;
    delete scalarFields.contact_city;
    delete scalarFields.contact_state;
    delete scalarFields.contact_zip;
  }

  const ALLOWED = new Set([
    'contact_kind', 'contact_org_name',
    'contact_type', 'contact_fname', 'contact_mname', 'contact_lname',
    'contact_pname', 'contact_phone', 'contact_email',
    'contact_address', 'contact_city', 'contact_state', 'contact_zip',
    'contact_dob', 'contact_marital_status', 'contact_ssn',
    'contact_tags', 'contact_notes',
    'contact_phone2', 'contact_email2'
  ]);

  const keys = Object.keys(scalarFields);
  const blocked = keys.filter(k => !ALLOWED.has(k));
  if (blocked.length) {
    throw new Error(`updateContact: blocked columns: ${blocked.join(', ')}`);
  }

  // ── kind validation ──────────────────────────────────────────────
  // contact_kind is a varchar under a non-strict sql_mode: the column accepts
  // anything, and the name triggers branch on an exact 'org' match. A typo
  // therefore silently lands the row in the person branch. Reject it here.
  if ('contact_kind' in scalarFields) {
    const k = String(scalarFields.contact_kind || '').trim().toLowerCase();
    if (!CONTACT_KINDS.has(k)) {
      throw new Error(
        `updateContact: contact_kind must be one of ${[...CONTACT_KINDS].join(', ')} ` +
        `(got "${scalarFields.contact_kind}")`
      );
    }
    scalarFields.contact_kind = k;
  }
  if ('contact_org_name' in scalarFields) {
    const n = String(scalarFields.contact_org_name == null ? '' : scalarFields.contact_org_name).trim();
    if (n.length > ORG_NAME_MAX) {
      throw new Error(`updateContact: contact_org_name exceeds ${ORG_NAME_MAX} characters`);
    }
    scalarFields.contact_org_name = n;
  }

  // Notes length — contact_notes is TEXT and truncates silently under this
  // session's non-strict sql_mode. Throws with status 400. See lib/noteLimits.js.
  assertNoteLengths(scalarFields);

  // Normalize phone + email fields if present.
  // blankDatesToNull also does the shallow copy: contact_dob = '' would
  // otherwise land as '0000-00-00' under non-strict sql_mode and become
  // indistinguishable from a real 1899-11-30 birthday. Two rows already had
  // this. See lib/blankDateToNull.js.
  const normalized = blankDatesToNull('contacts', scalarFields);
  if (normalized.contact_phone)  normalized.contact_phone  = normalizePhone(normalized.contact_phone);
  if (normalized.contact_phone2) normalized.contact_phone2 = normalizePhone(normalized.contact_phone2);
  if (normalized.contact_email)  normalized.contact_email  = normalizeEmail(normalized.contact_email);
  if (normalized.contact_email2) normalized.contact_email2 = normalizeEmail(normalized.contact_email2);

  // ── KIND-SWITCH RESOLUTION (org-contacts slice 1) ─────────────────
  //
  // The name triggers compute the three derived columns from a DIFFERENT
  // source per kind: fname/mname/lname for a person, contact_org_name for an
  // org. A patch that moves the kind without supplying the incoming kind's
  // source column therefore writes BLANK names — silently, because those
  // columns are NOT NULL and '' is legal under this session's non-strict
  // sql_mode. Two jobs here:
  //
  //   1. VALIDATE the RESULTING row, not the patch. `contact_kind:'org'`
  //      alone is fine when contact_org_name is already stored.
  //   2. BLANK the outgoing kind's source columns, so an org never keeps a
  //      stale contact_fname that no screen shows but every export does.
  //      contact_pname is deliberately NOT blanked — it is Preferred Name
  //      for a person and DBA for an org, one column serving both.
  //
  // Read is outside the transaction. The failure mode of a stale read here is
  // rejecting a patch that raced a concurrent kind change, or blanking name
  // parts that were about to be blanked anyway — both safe, and the write
  // itself is still transactional.
  if ('contact_kind' in normalized || 'contact_org_name' in normalized) {
    const [[shapeRow]] = await db.query(
      `SELECT contact_kind, contact_org_name, contact_fname, contact_lname
         FROM contacts WHERE contact_id = ?`,
      [contactId]
    );
    if (!shapeRow) throw new Error(`Contact ${contactId} not found`);

    const pick = (key, fallback) => (key in normalized
      ? String(normalized[key] == null ? '' : normalized[key]).trim()
      : String(fallback == null ? '' : fallback).trim());

    const nextKind = 'contact_kind' in normalized
      ? normalized.contact_kind
      : String(shapeRow.contact_kind || 'person');
    const nextOrg = pick('contact_org_name', shapeRow.contact_org_name);
    const nextF   = pick('contact_fname',    shapeRow.contact_fname);

    if (nextKind === 'org') {
      if (!nextOrg) {
        throw new Error(
          'updateContact: contact_org_name is required for an org contact ' +
          '(supply it in the same patch, or it must already be set on the row)'
        );
      }
      normalized.contact_fname = '';
      normalized.contact_mname = '';
      normalized.contact_lname = '';
    } else {
      if (!nextF) {
        throw new Error(
          'updateContact: contact_fname is required for a person contact ' +
          '(supply it in the same patch, or it must already be set on the row)'
        );
      }
      normalized.contact_org_name = '';
    }
  }

  const finalKeys = Object.keys(normalized);

  // P1-fix (design §4.4): a pure-DB span — re-run once on ER_LOCK_DEADLOCK (the
  // comm_consent_state gap cycle). Everything external runs after it returns.
  const out = await retryOnDeadlock(() => db.withTransaction(async (conn) => {

    // What this attempt writes of the cf_ keys: everything given — or, for
    // customFillOnly, only the keys the LOCKED row does not hold (below).
    let customSets = customSetsGiven;
    let customKeys = customKeysGiven;
    let customSql = customSqlGiven;
    let keptCustom = null;

    // (Trigger T3) Pre-read the columns being written for the change diff.
    // `custom` joins it when cf_ keys are written (S2) — for the per-key
    // `changes` old values only; it never reaches the response.
    // customFillOnly (leads L2c): the same read takes the row lock, so what it
    // shows of `custom` is what the UPDATE below meets.
    let priorRow = null;
    const priorCols = [...finalKeys.map(k => `\`${k}\``), ...(customSqlGiven ? ['`custom`'] : [])];
    if (priorCols.length > 0) {
      const [[p]] = await conn.query(
        `SELECT ${priorCols.join(', ')} FROM contacts WHERE contact_id = ?${customFillOnly ? ' FOR UPDATE' : ''}`,
        [contactId]
      );
      priorRow = p || null;
    }
    if (customFillOnly) {
      if (!priorRow) throw new Error(`Contact ${contactId} not found`);
      const split = fieldDefs.splitFillOnly(priorRow.custom, customSetsGiven);
      customSets = split.fill;
      customKeys = Object.keys(split.fill);
      customSql = fieldDefs.customAssignment(split.fill, [], { insertOnly: true, nullKeys: split.nulls });
      keptCustom = split.kept;
    }

    // 1. Scalar UPDATE on contacts (if any scalar fields — or cf_ keys — remain).
    //    ONE statement: core columns, then the custom assignment.
    if (finalKeys.length > 0 || customSql) {
      const setClauses = finalKeys.map(k => `\`${k}\` = ?`);
      const values = finalKeys.map(k => normalized[k]);
      if (customSql) {
        setClauses.push(customSql.sql);
        values.push(...customSql.params);
      }
      const [result] = await conn.query(
        `UPDATE contacts SET ${setClauses.join(', ')}, contact_updated = NOW() WHERE contact_id = ?`,
        [...values, contactId]
      );
      if (result.affectedRows === 0) {
        throw new Error(`Contact ${contactId} not found`);
      }
    } else {
      // No scalar updates; verify the contact exists so the reconcilers
      // operate on a real row.
      const [[existsRow]] = await conn.query(
        `SELECT contact_id FROM contacts WHERE contact_id = ?`,
        [contactId]
      );
      if (!existsRow) {
        throw new Error(`Contact ${contactId} not found`);
      }
    }

    // 2. Legacy propagation — SKIP each kind when its aggregate counterpart is supplied
    if ('contact_phone' in normalized && !hasPhones) {
      await _propagatePhone(conn, contactId, normalized.contact_phone || '', userId, { force, actor: consentActor });
    }
    if ('contact_email' in normalized && !hasEmails) {
      await _propagateEmail(conn, contactId, normalized.contact_email || '', userId, { force, actor: consentActor });
    }
    const addrKeys = ['contact_address', 'contact_city', 'contact_state', 'contact_zip'];
    if (addrKeys.some(k => k in normalized) && !hasAddresses) {
      await _propagateAddress(conn, contactId, normalized, userId);
    }

    // 3. PLAN all aggregate kinds first — accumulate errors/conflicts
    //    across all three so the route can surface them together.
    const phonePlanRes = hasPhones    ? await _planPhones(conn, contactId, phones, force) : null;
    const emailPlanRes = hasEmails    ? await _planEmails(conn, contactId, emails, force) : null;
    const addrPlanRes  = hasAddresses ? await _planAddresses(conn, contactId, addresses)   : null;

    const errorMap = {};
    if (phonePlanRes && phonePlanRes.errors.length) errorMap.phones    = phonePlanRes.errors;
    if (emailPlanRes && emailPlanRes.errors.length) errorMap.emails    = emailPlanRes.errors;
    if (addrPlanRes  && addrPlanRes.errors.length)  errorMap.addresses = addrPlanRes.errors;
    if (Object.keys(errorMap).length) {
      const totalErrs = Object.values(errorMap).reduce((n, a) => n + a.length, 0);
      const e = new Error(`Validation failed on ${totalErrs} row(s)`);
      e.errors = errorMap;
      throw e;
    }

    // Conflicts (force=false case) — collected across kinds
    const allConflicts = [];
    if (phonePlanRes && phonePlanRes.conflicts.length) allConflicts.push(...phonePlanRes.conflicts);
    if (emailPlanRes && emailPlanRes.conflicts.length) allConflicts.push(...emailPlanRes.conflicts);
    if (allConflicts.length) {
      const e = new Error(
        `Cross-contact conflict on ${allConflicts.length} value(s) — retry with ?force=true to transfer`
      );
      e.conflicts = allConflicts;
      throw e;
    }

    // 4. APPLY each plan in the order phones → emails → addresses.
    let phoneResult = null, emailResult = null, addrResult = null;
    if (phonePlanRes) phoneResult = await _applyPhonePlan(conn, contactId, phonePlanRes.plan, userId, consentActor);
    if (emailPlanRes) emailResult = await _applyEmailPlan(conn, contactId, emailPlanRes.plan, userId, consentActor);
    if (addrPlanRes)  addrResult  = await _applyAddressPlan(conn, contactId, addrPlanRes.plan, userId);

    // 5. Build response
    const transferredFrom = [
      ...((phoneResult && phoneResult.transferred_from) || []),
      ...((emailResult && emailResult.transferred_from) || []),
    ];

    const customChanges =
      fieldDefs.buildCustomChanges(priorRow && priorRow.custom, customSets, customRemoves);

    // 5b. CUSTOM-FIELD LOG ROW (S4, ref/CUSTOM_FIELDS_DESIGN.md §9 —
    // "contact log view coverage for custom edits", closed here).
    //
    // The `after_contact_update` DB trigger is what puts a core-column edit
    // in the contact's log, and it compares 17 NAMED columns — `custom` is
    // not one of them (verified in ref/database.sql). So a cf_-only save
    // bumps contact_updated, fires the trigger, and the trigger finds
    // nothing changed: `IF JSON_LENGTH(log_data) > 1` is false and it writes
    // no row. That is the gap; this is its app-side complement, and the two
    // CANNOT double-log — they read disjoint sets of columns.
    //
    // Shape deliberately mirrors the trigger's so the log view renders a
    // custom edit exactly like a core one with no renderer change: ONE row
    // per save, log_data carrying `previous_<key>` / `new_<key>` per changed
    // key (logService folds it into the generic one-row-per-key render).
    // `by` is the real actor, not the trigger's hard-coded 1.
    //
    // Inside the transaction on `conn`: the row must appear if and only if
    // the write committed, which is the trigger's own semantics. A pure-DB
    // insert, so the withTransaction retry is safe — a retried attempt was
    // rolled back with everything else.
    //
    // Cases have NO counterpart: updateCase writes no log row for core
    // columns either (there is no after_case_update trigger), so custom
    // fields are exactly as logged as core columns there — ruled 2026-09-25.
    // The case-side log gap is its own job; see ref/plans.md.
    const changedCustomKeys = Object.keys(customChanges);
    if (changedCustomKeys.length) {
      const logData = {};
      for (const k of changedCustomKeys) {
        logData[`previous_${k}`] = _customLogText(customChanges[k].from);
        logData[`new_${k}`]      = _customLogText(customChanges[k].to);
      }
      await logService.createLogEntry(conn, {
        type: 'update',
        link_type: 'contact',
        link_id: String(contactId),
        by: userId,
        data: logData,
      });
    }

    const resp = {
      contact_id: parseInt(contactId, 10),
      updated_fields: [...finalKeys, ...customKeys],
      // (Trigger T3) per-scalar-field {from,to} diff — additive key. cf_ keys
      // diff per key too (S2); never a `custom` entry.
      changes: {
        ...domainEvents.buildChanges(priorRow, normalized, finalKeys),
        ...customChanges,
      },
    };
    if (hasPhones)    resp.phones_changed    = phoneResult.phones_changed;
    if (hasEmails)    resp.emails_changed    = emailResult.emails_changed;
    if (hasAddresses) resp.addresses_changed = addrResult.addresses_changed;
    if (transferredFrom.length) resp.transferred_from = transferredFrom;
    if (customFillOnly) { resp.filled = customKeys; resp.kept = keptCustom; }
    return resp;
  }));

  // customFillOnly that filled nothing wrote nothing: there is nothing to push.
  if (customFillOnly && !out.filled.length) return out;

  // One-way Google Contacts sync (fire-and-forget; never blocks the response).
  // Post-commit (it already ran after commit); kept outside the transaction body
  // so the withTransaction auto-retry can never re-fire it.
  try { require('./gContactsService').pushContact(db, contactId).catch(e => console.warn('[GCONTACTS] push on update:', e.message)); } catch (_) {}

  // Trigger: contact.updated (fire-and-forget, post-commit) — only when
  // something actually changed (scalar diff non-empty, or any aggregate
  // reconcile reported changes). Full-row re-fetch for the envelope snapshot;
  // SSN stripped by the envelope builder.
  const _scalarChanged = Object.keys(out.changes || {}).length > 0;
  const _aggChanged = (out.phones_changed || 0) || (out.emails_changed || 0) || (out.addresses_changed || 0);
  if (_scalarChanged || _aggChanged) {
    (async () => {
      const [[row]] = await db.query('SELECT * FROM contacts WHERE contact_id = ?', [contactId]);
      if (row) {
        domainEvents.emit(db, 'contact.updated', {
          contact_id: parseInt(contactId, 10),
          actor: { user_id: userId },
          data: row,
          changes: out.changes || {},
          extra: {
            updated_fields:    out.updated_fields,
            phones_changed:    out.phones_changed    ?? null,
            emails_changed:    out.emails_changed    ?? null,
            addresses_changed: out.addresses_changed ?? null,
          },
        });
      }
    })().catch(err => console.error('[CONTACT SERVICE] contact.updated emit failed:', err.message));
  }

  return out;
}

// ─────────────────────────────────────────────────────────────
// resolveContactsByValue — find contacts by phone/email value
// ─────────────────────────────────────────────────────────────

/**
 * Find contact(s) matching a phone and/or email value.
 *
 * Pure read function with no side effects. Backs:
 *   - GET /api/contact-lookup           (routes/api.contactLookup.js)
 *   - find_contact internal function    (lib/internal_functions.js)
 *
 * Resolution rules:
 *   - Inputs normalized via the same normalizePhone / normalizeEmail
 *     used by the multi-value services, so value→row matching matches
 *     the storage form.
 *   - Phone search hits up to four sources:
 *       child_active     — contact_phones.phone, end_date IS NULL
 *       child_ended      — contact_phones.phone, end_date IS NOT NULL
 *                          (include_ended=true; orphan-log re-adopt case)
 *       legacy_primary   — contacts.contact_phone
 *       legacy_secondary — contacts.contact_phone2
 *                          (include_legacy_secondary=true)
 *     Email search has the parallel structure against contact_emails /
 *     contacts.contact_email / contact_email2.
 *   - When a single contact matches via multiple sources of the SAME kind
 *     (mirror-discipline case — child_active AND legacy_primary), the
 *     strongest source wins, in this priority order:
 *       child_active > child_ended > legacy_primary > legacy_secondary
 *
 * Fail-soft on invalid input:
 *   - normalizePhone returning != 10 digits → phone search skipped,
 *     summary.phone_normalized = null
 *   - normalizeEmail returning a string without '@' (or <=2 chars) →
 *     email search skipped, summary.email_normalized = null
 *   - Both invalid → returns {matches:[], summary:{...}} (caller decides
 *     whether absence is an error; the route still returns HTTP 200).
 *
 * Multi-contact result:
 *   - Returns ALL matches; does NOT pick a winner among multiple
 *     contacts. If phone matches contact A and email matches contact B
 *     (the divergence case), the response contains two MatchEntries.
 *     Callers (upsert in Track B.2, workflow steps) decide what to do.
 *
 * Performance notes (revisit at 10x scale):
 *   - contact_phones.phone / contact_emails.email are indexed → fast.
 *   - contacts.contact_phone, contact_email, *_2 are NOT indexed
 *     (Slice 3 B.1 finding); full scan on ~1500 contacts is <10ms.
 *   - One UNION-ALL query per kind keeps round trips to <=2 (one for
 *     phone, one for email) + 1 hydration query for contact_name.
 *
 * @param {object} db
 * @param {object} args
 * @param {string|null} [args.phone]
 * @param {string|null} [args.email]
 * @param {object} [opts]
 * @param {boolean} [opts.include_ended=true]
 * @param {boolean} [opts.include_legacy_secondary=true]
 * @returns {Promise<{status:'success', matches:object[], summary:object}>}
 *
 * MatchEntry shape:
 *   {
 *     contact_id:       <int>,
 *     contact_name:     <string|null>,
 *     matched_by_phone: { source: '<src>' } | null,
 *     matched_by_email: { source: '<src>' } | null
 *   }
 */
async function resolveContactsByValue(db, { phone, email } = {}, opts = {}) {
  const include_ended            = opts.include_ended            !== false;
  const include_legacy_secondary = opts.include_legacy_secondary !== false;

  // ── Normalize + validate inputs (fail-soft) ──
  let phoneNorm = null;
  if (phone != null && phone !== '') {
    const n = normalizePhone(String(phone));
    if (n.length === 10) phoneNorm = n;
  }
  let emailNorm = null;
  if (email != null && email !== '') {
    const n = normalizeEmail(String(email));
    if (n.length > 2 && n.includes('@')) emailNorm = n;
  }

  // ── Per-contact match aggregation ──
  // Same rank table for both kinds; ordering is shared by design.
  const SOURCE_RANK = {
    child_active: 0, child_ended: 1, legacy_primary: 2, legacy_secondary: 3,
  };
  const byContact = new Map(); // contact_id => MatchEntry

  function record(contactId, kind, source) {
    const cid = parseInt(contactId, 10);
    if (!Number.isInteger(cid)) return;
    let entry = byContact.get(cid);
    if (!entry) {
      entry = {
        contact_id:       cid,
        contact_name:     null,
        matched_by_phone: null,
        matched_by_email: null,
      };
      byContact.set(cid, entry);
    }
    const slot = kind === 'phone' ? 'matched_by_phone' : 'matched_by_email';
    const existing = entry[slot];
    if (!existing || SOURCE_RANK[source] < SOURCE_RANK[existing.source]) {
      entry[slot] = { source };
    }
  }

  // ── Run searches ──
  if (phoneNorm) {
    const rows = await _resolveValueMatches(db, 'phone', phoneNorm, {
      include_ended, include_legacy_secondary,
    });
    for (const r of rows) record(r.contact_id, 'phone', r.source);
  }
  if (emailNorm) {
    const rows = await _resolveValueMatches(db, 'email', emailNorm, {
      include_ended, include_legacy_secondary,
    });
    for (const r of rows) record(r.contact_id, 'email', r.source);
  }

  // ── Hydrate contact_name in one IN-list query ──
  const ids = [...byContact.keys()];
  if (ids.length) {
    const placeholders = ids.map(() => '?').join(',');
    const [nameRows] = await db.query(
      `SELECT contact_id, contact_name
         FROM contacts
        WHERE contact_id IN (${placeholders})`,
      ids
    );
    for (const r of nameRows) {
      const entry = byContact.get(r.contact_id);
      if (entry) entry.contact_name = r.contact_name;
    }
  }

  const matches = [...byContact.values()]
    .sort((a, b) => a.contact_id - b.contact_id);

  return {
    status:  'success',
    matches,
    summary: {
      phone_normalized: phoneNorm,
      email_normalized: emailNorm,
      total_matches:    matches.length,
    },
  };
}

// ─────────────────────────────────────────────────────────────
// findContactsByName — same-name contacts, as a HINT
// ─────────────────────────────────────────────────────────────

// The case relations that make a contact a party to the case (the same two
// the e-sign intake's name matching counts). 'Other' / 'Bystander' don't.
const NAME_HINT_CASE_RELATIONS = ['Primary', 'Secondary'];

/**
 * Person contacts whose first + last name equal the given full name, or whose
 * whole contact_name does. Backs GET /api/contact-lookup/by-name — the New
 * Client dialog's "same name on file" hint.
 *
 * A HINT, never identity: names collide (two unrelated Michael Walkers are
 * normal), so callers list these for a person to judge and never pick one.
 * That is also why this is a separate call from resolveContactsByValue, whose
 * phone/email matches ARE identity evidence.
 *
 * Matching: lib/parseName's first and last name, so "Michael J Walker" finds
 * Michael / Walker. A suffix is tried both ways ("Smith Jr" or "Smith").
 * Equality, not prefix — "Mike" does not find "Michael". The columns are
 * utf8mb4_general_ci, so the comparison is case-insensitive.
 *
 * Each match carries its case count and its latest case (by relation), so the
 * person can tell a lead-list namesake from a client at a glance. Ordered
 * contacts-with-cases first, then newest.
 *
 * @param {object} db
 * @param {string} name   full name as typed
 * @param {object} [opts]
 * @param {number} [opts.limit=10]  1–25
 * @returns {Promise<object[]>} [{ contact_id, contact_name, contact_type,
 *   contact_phone, contact_email, case_count,
 *   latest_case: { case_id, case_type, case_subtype, case_status, case_open_date } | null }]
 */
async function findContactsByName(db, name, { limit = 10 } = {}) {
  const full = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
  const { firstName, lastName, suffix } = parseName(full);
  if (!firstName || !lastName) return [];
  const lastBare = suffix ? lastName.slice(0, lastName.length - suffix.length).trim() : lastName;
  const lasts = [...new Set([lastName, lastBare].filter(Boolean))];
  const lim = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 25);

  const relPh = NAME_HINT_CASE_RELATIONS.map(() => '?').join(',');
  const lastPh = lasts.map(() => '?').join(',');
  const [rows] = await db.query(
    `SELECT c.contact_id, c.contact_name, c.contact_type, c.contact_phone, c.contact_email,
            (SELECT COUNT(*) FROM case_relate cr
              WHERE cr.case_relate_client_id = c.contact_id
                AND cr.case_relate_type IN (${relPh})) AS case_count
       FROM contacts c
      WHERE c.contact_kind = 'person'
        AND ((c.contact_fname = ? AND c.contact_lname IN (${lastPh})) OR c.contact_name = ?)
      ORDER BY (case_count > 0) DESC, c.contact_id DESC
      LIMIT ${lim}`,
    [...NAME_HINT_CASE_RELATIONS, firstName, ...lasts, full]
  );
  if (!rows.length) return [];

  const ids = rows.map((r) => r.contact_id);
  const [caseRows] = await db.query(
    `SELECT cr.case_relate_client_id AS contact_id, cs.case_id, cs.case_type, cs.case_subtype,
            cs.case_status, cs.case_open_date
       FROM case_relate cr
       JOIN cases cs ON cs.case_id = cr.case_relate_case_id
      WHERE cr.case_relate_client_id IN (${ids.map(() => '?').join(',')})
        AND cr.case_relate_type IN (${relPh})
      ORDER BY cr.case_relate_id DESC`,
    [...ids, ...NAME_HINT_CASE_RELATIONS]
  );
  const latest = new Map();
  for (const k of caseRows) {
    if (latest.has(k.contact_id)) continue;
    const opened = k.case_open_date instanceof Date
      ? k.case_open_date.toISOString().slice(0, 10)
      : (k.case_open_date ? String(k.case_open_date).slice(0, 10) : null);
    latest.set(k.contact_id, {
      case_id:      k.case_id,
      case_type:    k.case_type || null,
      case_subtype: k.case_subtype || null,
      case_status:  k.case_status || null,
      case_open_date: opened,
    });
  }

  return rows.map((r) => ({
    contact_id:    r.contact_id,
    contact_name:  r.contact_name,
    contact_type:  r.contact_type || null,
    contact_phone: r.contact_phone || null,
    contact_email: r.contact_email || null,
    case_count:    Number(r.case_count) || 0,
    latest_case:   latest.get(r.contact_id) || null,
  }));
}

/**
 * Private worker: run the UNION-ALL multi-source query for ONE kind.
 * Returns rows shaped `[{contact_id, source}, ...]` — application-side
 * dedup in resolveContactsByValue keeps the strongest source per contact.
 *
 * UNION ALL (not UNION) is intentional: dedup is cheap in JS and the
 * source label needs to survive distinct-collapse for the rank logic
 * to work.
 */
async function _resolveValueMatches(db, kind, value, opts) {
  const { include_ended, include_legacy_secondary } = opts;

  const childTable = kind === 'phone' ? 'contact_phones' : 'contact_emails';
  const childCol   = kind === 'phone' ? 'phone'           : 'email';
  const legacyCol1 = kind === 'phone' ? 'contact_phone'   : 'contact_email';
  const legacyCol2 = kind === 'phone' ? 'contact_phone2'  : 'contact_email2';

  const parts  = [];
  const params = [];

  parts.push(
    `SELECT contact_id, 'child_active' AS source
       FROM ${childTable}
      WHERE ${childCol} = ? AND end_date IS NULL`
  );
  params.push(value);

  if (include_ended) {
    parts.push(
      `SELECT contact_id, 'child_ended' AS source
         FROM ${childTable}
        WHERE ${childCol} = ? AND end_date IS NOT NULL`
    );
    params.push(value);
  }

  parts.push(
    `SELECT contact_id, 'legacy_primary' AS source
       FROM contacts
      WHERE ${legacyCol1} = ?`
  );
  params.push(value);

  if (include_legacy_secondary) {
    parts.push(
      `SELECT contact_id, 'legacy_secondary' AS source
         FROM contacts
        WHERE ${legacyCol2} = ?`
    );
    params.push(value);
  }

  const [rows] = await db.query(parts.join('\n      UNION ALL\n'), params);
  return rows;
}

/**
 * List sequence enrollments for a contact with pagination, status filter,
 * and active/all scope.
 */
async function listContactSequences(db, contactId, {
  limit  = 50,
  offset = 0,
  status = null,
  scope  = 'active',
} = {}) {
  const [[row]] = await db.query(
    `SELECT contact_id FROM contacts WHERE contact_id = ?`,
    [contactId]
  );
  if (!row) return null;

  const effectiveStatus = status || (scope === 'active' ? 'active' : null);

  const whereParts  = ['se.contact_id = ?'];
  const whereParams = [contactId];
  if (effectiveStatus) {
    whereParts.push('se.status = ?');
    whereParams.push(effectiveStatus);
  }
  const whereSQL = whereParts.join(' AND ');

  const [sequences] = await db.query(
    `SELECT
       se.id           AS enrollment_id,
       se.template_id,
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
      WHERE contact_id = ? AND status = 'active'`,
    [contactId]
  );

  return { sequences, total, active_total };
}

/**
 * List workflow executions tied to a contact.
 */
async function listContactWorkflows(db, contactId, {
  limit  = 50,
  offset = 0,
  status = null,
  scope  = 'active',
} = {}) {
  const [[row]] = await db.query(
    `SELECT contact_id FROM contacts WHERE contact_id = ?`,
    [contactId]
  );
  if (!row) return null;

  // 'held' (intercept-parked, capture slice) is excluded on purpose — it's an
  // operator diagnostic state, not client automation in flight.
  const NON_TERMINAL = ['active', 'processing', 'delayed'];

  const whereParts  = ['we.contact_id = ?'];
  const whereParams = [contactId];
  if (status) {
    whereParts.push('we.status = ?');
    whereParams.push(status);
  } else if (scope === 'active') {
    whereParts.push(`we.status IN (${NON_TERMINAL.map(() => '?').join(',')})`);
    whereParams.push(...NON_TERMINAL);
  }
  const whereSQL = whereParts.join(' AND ');

  const [workflows] = await db.query(
    `SELECT
       we.id                     AS execution_id,
       we.workflow_id,
       we.status,
       we.current_step_number,
       we.steps_executed_count,
       we.cancel_reason,
       we.created_at,
       we.updated_at,
       we.completed_at,
       w.name                    AS workflow_name
     FROM workflow_executions we
     LEFT JOIN workflows w ON w.id = we.workflow_id
     WHERE ${whereSQL}
     ORDER BY we.created_at DESC
     LIMIT ? OFFSET ?`,
    [...whereParams, parseInt(limit, 10), parseInt(offset, 10)]
  );

  const [[{ total }]] = await db.query(
    `SELECT COUNT(*) AS total FROM workflow_executions we WHERE ${whereSQL}`,
    whereParams
  );

  const placeholders = NON_TERMINAL.map(() => '?').join(',');
  const [[{ active_total }]] = await db.query(
    `SELECT COUNT(*) AS active_total
       FROM workflow_executions
      WHERE contact_id = ? AND status IN (${placeholders})`,
    [contactId, ...NON_TERMINAL]
  );

  return { workflows, total, active_total };
}

module.exports = {
  ROLE_NONE,
  BIRTHDAY_WINDOWS,
  birthdayDays,
  listContacts,
  getContact,
  createContact,
  updateContact,
  normalizePhone,
  normalizeEmail,
  listContactSequences,
  listContactWorkflows,
  resolveContactsByValue,
  findContactsByName,
};