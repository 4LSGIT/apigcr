// services/bookingConsentService.js
//
/**
 * What a public booking does about text-message consent AFTER the
 * appointment exists (leads L2b). One function, afterBooking, called by
 * routes/booking.js once createAppt has committed. It NEVER throws and never
 * fails a booking: the appointment is made, and the wording shown is already
 * stored with it (appts.appt_intake `consent`, written in the appointment's
 * own transaction) — the ledger event is a second record of the same fact.
 *
 * WHY AFTER THE COMMIT, NOT INSIDE createAppt's TRANSACTION. recordConsent
 * locks the number's contact_phones row and its consent state. Inside the
 * appointment's transaction those locks would be held across the log entry
 * and everything else createAppt writes, in an order no other consent writer
 * uses, and any failure of the consent write — a deadlock with a contact
 * save, a refused argument — would roll the appointment back: the visitor
 * would lose a booking over a ledger row. Here it is its own short pure-DB
 * transaction (lib/withTransaction retries:1, one more try on a deadlock —
 * the pattern of phoneConsentService and the consent import); a failure is
 * caught, staff are alerted, and the booking stands.
 *
 * THE LEDGER WRITE — one opt-in through optoutService.recordConsent (the one
 * writer), and only when ALL of these hold:
 *   1. the view has a consent mode (the booking's snapshot carries `consent`);
 *   2. the number consented for is the CONTACT'S OWN number:
 *        matched by phone / contact just made   the ten digits typed
 *        a saved-details link (token)           the contact's contacts.contact_phone
 *        matched by EMAIL                       none — the number typed is not
 *                                               the contact's (L2a keeps it as
 *                                               typed_phone); nothing is written
 *      and, read under the row lock, that number's ACTIVE contact_phones row
 *      belongs to this contact;
 *   3. the number is NOT opted out — the consent state 'opted_out' for SMS
 *      scope 'all', or the row's sms_optout flag (the dual read sends use),
 *      read under the same lock. A PUBLIC FORM NEVER UNDOES AN OPT-OUT: only
 *      the person, texting START, or signed-in staff may.
 * What is written: channel 'sms', scope 'all', action 'opt_in', source
 * 'web_form', provider_event_id 'booking:appt:<appt id>' (the ledger's unique
 * key with the source: a re-run for the same appointment records nothing),
 * occurred_at = the time the wording was shown to the server (the evidence's
 * `at`), the contact, the row held, and the evidence.
 *
 * WHY scope 'all'. SMS has two kinds of scope: 'all' and a marketing topic
 * (comm_topics). No SMS topic exists, a topic is marketing by definition
 * (optoutService: "a topic applies to marketing sends only"), and
 * appointment texts are operational — what gates them is 'all'. An
 * 'opted_in' row for 'all' is what a START keyword leaves, so it is a state
 * every reader already knows. It grants nothing a send did not already have
 * (operational texts go to any number not opted out): it is evidence, plus a
 * recorded decision that a stale history flag no longer overrides.
 *
 * TEXTS TURNED OFF. For ANY view, mode or not: when the number the
 * appointment's texts go to (contacts.contact_phone) — or the number
 * consented for — is opted out, the result says so (textsOff), the route
 * tells the booker on the booked screen and in the confirmation email, and
 * ONE warning alert names the contact. Nothing is written to the ledger.
 */

'use strict';

const optout = require('./optoutService');
const { withTransaction } = require('../lib/withTransaction');
const { alert } = require('../lib/alerting');
const bookingConsent = require('../lib/bookingConsent');

const SOURCE = 'web_form';

// The number's ACTIVE contact row, locked — the lock order's first step (row,
// then state; services/optoutService.js "LOCK ORDER"). The statement
// recordConsent itself would run, plus the two columns this caller decides on.
const ACTIVE_ROW_LOCK_SQL = 'SELECT id, contact_id, sms_optout FROM contact_phones WHERE phone_active_uniq = ? FOR UPDATE';
const CONTACT_PHONE_SQL = 'SELECT contact_phone FROM contacts WHERE contact_id = ? LIMIT 1';

/** withTransaction(retries:1) + one retry on a deadlock (pure DB: the victim's span rolled back whole). */
async function consentTx(db, fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await withTransaction(db, fn, { retries: 1 });
    } catch (err) {
      if (err && err.code === 'ER_LOCK_DEADLOCK' && attempt === 0) continue;
      throw err;
    }
  }
}

/** The ledger's unique key for one appointment's consent. */
function eventKey(apptId) {
  return `booking:appt:${apptId}`;
}

/**
 * The number a booking's consent is FOR, or '' when there is none.
 * matchedBy is routes/booking.js resolveBookingContact's.
 */
function consentNumber(matchedBy, phoneTyped, contactPhone) {
  if (matchedBy === 'phone' || matchedBy === 'created') return optout.normalizeDestination('sms', typeof phoneTyped === 'string' ? phoneTyped : '');
  if (matchedBy === 'token') return optout.normalizeDestination('sms', contactPhone == null ? '' : String(contactPhone));
  return '';   // 'email' and anything unknown: not the contact's number
}

/**
 * The ledger write. → { recorded, reason, optedOut }
 *   recorded true            one web_form opt-in was written
 *   reason  'opted_out'      the number is opted out — nothing written
 *           'not_contacts_number'  no ACTIVE row of this contact holds it
 *           'duplicate'      this appointment's event is already there
 */
async function recordOptIn(db, { number, contactId, apptId, consent, view }) {
  return consentTx(db, async (conn) => {
    const [[row]] = await conn.query(ACTIVE_ROW_LOCK_SQL, [number]);
    if (!row || Number(row.contact_id) !== Number(contactId)) {
      return { recorded: false, reason: 'not_contacts_number', optedOut: false };
    }
    // A PLAIN read, the transaction's first after the row lock (see
    // optoutService.scopeState): every writer for this number waits on the row.
    const st = await optout.scopeState(conn, 'sms', number, 'all');
    if (st.state === 'opted_out' || Number(row.sms_optout) === 1) {
      return { recorded: false, reason: 'opted_out', optedOut: true };
    }
    const res = await optout.recordConsent(conn, {
      channel: 'sms', destination: number, scope: 'all', action: 'opt_in', source: SOURCE,
      providerEventId: eventKey(apptId), occurredAt: new Date(consent.at),
      contactId, rowId: row.id,
      evidence: {
        via: 'booking_page',
        appt_id: Number(apptId),
        view_id: view && view.id != null ? Number(view.id) : null,
        view_slug: view && view.slug != null ? String(view.slug) : null,
        mode: consent.mode,
        wording: consent.text,
        ...(consent.mode === 'required' ? { ticked: consent.ticked === true } : {}),
        host: consent.host, ip: consent.ip, user_agent: consent.user_agent,
      },
    });
    return { recorded: !res.duplicate, reason: res.duplicate ? 'duplicate' : null, optedOut: false };
  });
}

/**
 * After a booking committed. Never throws.
 *   view        the booking view row
 *   intake      the snapshot handed to createAppt (its `consent` is read), or null
 *   apptId, contactId
 *   matchedBy, phoneTyped   resolveBookingContact's
 * → { textsOff, line, recorded, reason }
 *   textsOff  true when the booker must be told texts are turned off
 *   line      the sentence to tell them (text), or null
 *   recorded  true when the ledger gained this booking's opt-in
 *   reason    why not, when it did not (null when recorded, or no mode)
 */
async function afterBooking(db, { view, intake = null, apptId, contactId, matchedBy = null, phoneTyped = null } = {}) {
  const out = { textsOff: false, line: null, recorded: false, reason: null };
  const consent = bookingConsent.blockOf(intake);
  const slug = view && view.slug != null ? String(view.slug) : '';
  try {
    const [[contact]] = await db.query(CONTACT_PHONE_SQL, [contactId]);
    const contactPhone = contact && contact.contact_phone != null ? String(contact.contact_phone) : '';
    const textsTo = optout.normalizeDestination('sms', contactPhone);
    const number = consentNumber(matchedBy, phoneTyped, contactPhone);

    if (consent) {
      if (consent.mode === 'required' && consent.ticked !== true) out.reason = 'not_ticked';
      else if (!number) out.reason = matchedBy === 'email' ? 'matched_by_email' : 'no_number';
      else {
        try {
          const r = await recordOptIn(db, { number, contactId, apptId, consent, view });
          out.recorded = r.recorded;
          out.reason = r.reason;
          if (r.optedOut) out.textsOff = true;
        } catch (err) {
          // The appointment stands and holds the wording; the ledger lacks the event.
          out.reason = 'failed';
          console.error(`[booking] consent ledger write failed (view=${slug} appt=${apptId} contact=${contactId}):`, err && err.message);
          alert(db, {
            source: 'app', kind: 'booking_consent_ledger_failed', severity: 'error',
            group_key: `booking_consent:${slug}`,
            title: `Booking: the text consent was not written to the consent ledger (view ${slug})`,
            message: `view=${slug} appt=${apptId} contact=${contactId}: ${err && err.message}. The appointment was booked and the wording shown is kept with it (appts.appt_intake, "consent"); only the ledger event is missing.`,
            context: { view_id: view && view.id, slug, appt_id: apptId, contact_id: contactId },
          });
        }
      }
    }

    // The dual read every send makes, for the number the texts go to and the
    // number consented for (they differ when the typed number is a second one).
    if (!out.textsOff) {
      const check = [...new Set([textsTo, number].filter(Boolean))];
      if (check.length && (await optout.findOptedOut(db, 'sms', check)).length) out.textsOff = true;
    }
  } catch (err) {
    console.error(`[booking] texts-off check failed (view=${slug} appt=${apptId} contact=${contactId}):`, err && err.message);
    alert(db, {
      source: 'app', kind: 'booking_consent_check_failed', severity: 'warning',
      group_key: `booking_consent:${slug}`,
      title: `Booking: could not read whether text messages are turned off (view ${slug})`,
      message: `view=${slug} appt=${apptId} contact=${contactId}: ${err && err.message}. The appointment was booked; the booker was not told anything about text messages.`,
      context: { view_id: view && view.id, slug, appt_id: apptId, contact_id: contactId },
    });
    return out;
  }

  if (out.textsOff) {
    let smsFrom = null;
    try {
      const senders = await require('./brandService').sendersFor(db, { brandId: view && view.brand_id != null ? view.brand_id : null, email: false });   // lazy require (convention)
      smsFrom = senders && senders.sms_from;
    } catch (err) {
      console.warn('[booking] texts-off line: the firm\'s text number could not be read:', err && err.message);
    }
    out.line = bookingConsent.textsOffLine(smsFrom);
    alert(db, {
      source: 'app', kind: 'booking_texts_off', severity: 'warning',
      group_key: `booking_texts_off:${contactId}`,
      title: `Booked online, but text messages to this contact are turned off (contact ${contactId})`,
      message: `view=${slug} appt=${apptId} contact=${contactId}: the contact's number is opted out of text messages, so no confirmation or reminder text will be sent. `
        + 'The booker was told on the booked screen (and in the confirmation email, when the view sends one) that texting START turns them back on. '
        + (consent ? 'The page showed text consent wording; it is kept with the appointment, and NO opt-in was written: a public form never undoes an opt-out.' : 'Reach them by phone or email.'),
      context: { view_id: view && view.id, slug, appt_id: apptId, contact_id: contactId },
    });
  }
  return out;
}

module.exports = { afterBooking, recordOptIn, consentNumber, eventKey, SOURCE, ACTIVE_ROW_LOCK_SQL, CONTACT_PHONE_SQL };
