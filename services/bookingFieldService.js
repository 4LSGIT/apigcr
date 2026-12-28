// services/bookingFieldService.js
//
/**
 * An intake question's answer that is ALSO saved to a custom field (leads
 * L2c). A question of a booking view may name one custom field of the contact
 * or of the case (booking_views.questions: field_entity + field_key —
 * lib/bookingQuestions.js judges the shape). This file is everything that
 * needs the field registry or a writer:
 *
 *   checkMappings   a view is SAVED (routes/api.bookingViews.js): the field
 *                   exists, is active, fits the question — or a sentence for staff
 *   fill            a visitor BOOKS (routes/booking.js bookUnderLock): the
 *                   answers go to the fields that hold nothing. Never throws.
 *   review          after the appointment exists: ONE warning alert naming
 *                   the answers staff should compare with the record
 *
 * No custom field is ever created here, and nothing here is sent to the
 * public page or read from its request: the mapping is the view's stored
 * configuration, the answers are the ones readAnswers already proved text.
 *
 * ── WHICH QUESTION FITS WHICH FIELD (FIT, the whole table) ─────────────────
 *   yes_no      → boolean       yes = true, no = false
 *   choice      → select        every option of the question is an ACTIVE
 *                               option of the field (by its stored value, else
 *                               by its label, letter case ignored); the
 *                               option's stored value is what is written
 *               → text          every option passes the field's own rules
 *   short_text  → text          the answer as typed (≤ 200 characters; the
 *                               field's max length / pattern judge each answer)
 *   long_text   → nothing       1000 characters do not fit a field's 255
 *   number, date and multiselect fields take no answer: the public page has
 *   no input that makes a visitor's text one of those (ref/plans.md).
 * A field with a DEFAULT VALUE is refused at save: every new contact or case
 * is created holding that value, so an answer could never be saved to it. (A
 * field that gains a default afterwards keeps working as fill-empty for the
 * records that hold nothing.)
 *
 * ── FILL-EMPTY ONLY ────────────────────────────────────────────────────────
 * An answer is written ONLY to a field that holds no value. The decision is
 * the writers' own, under the record's row lock — contactService.updateContact
 * and caseService.updateCase with { customFillOnly: true }: SELECT … FOR
 * UPDATE, then JSON_INSERT for the keys the locked row lacks. So a staff save
 * racing a booking is never overwritten: it either committed first (the
 * booking reads it and keeps it) or waits on the row and lands after. The
 * same writers staff edits go through: validateValue, the contact's log row,
 * contact.updated / case.updated with their `changes`. Written as user 0 — the
 * system user the booking page already creates its contact and appointment
 * as — and, for a case, source 'booking_page'.
 *
 *   filled        the field held nothing; the answer is there now
 *   same          the field already held this value: nothing to do, nothing said
 *   differs       the field holds ANOTHER value: it is NOT changed; the
 *                 appointment's log entry says so and staff get the review alert
 *   no_answer     an optional question left blank: nothing written
 *   not_written   matched_by_email  the visitor was matched to the contact by
 *                                   EMAIL only — the number typed is not that
 *                                   contact's, so this may be somebody else
 *                                   filling in another person's record. A
 *                                   contact field is not written, nor a field
 *                                   of a lead that existed before (a case this
 *                                   booking itself opened is written). Review alert.
 *                 invalid           the answer does not pass the field's rules
 *                                   (its max length, its pattern). Review alert.
 *                 stale             the field is gone, retired, of another
 *                                   type, lost an option the question offers,
 *                                   or is a case field on a booking with no
 *                                   case. Nothing written, error alert naming
 *                                   the view; the page still books.
 *                 failed            a read or the writer threw. Error alert.
 *
 * ── WHERE IT RUNS, AND WHY ─────────────────────────────────────────────────
 * Inside bookUnderLock, AFTER the slot was re-verified and the view's case
 * found or made, BEFORE createAppt — its own committed writes, not part of
 * the appointment's transaction:
 *   · the outcome is then known when the appointment is written, so the
 *     snapshot (appts.appt_intake) and the creation log entry carry it in the
 *     appointment's ONE transaction. Run after the commit it would need a
 *     second write to the appointment and to a log row already shown.
 *   · inside createAppt's transaction the writers' row locks (and, for a
 *     contact, a second transaction on another connection) would be held
 *     across everything createAppt writes, and a failed fill would roll the
 *     appointment back. Here a failure is caught: the booking goes on, the
 *     answers are in the snapshot whatever happened, IT is told.
 * The cost: when createAppt then fails, a field may hold an answer for an
 * appointment that was not made — like the contact and the case made a
 * moment before it. The visitor's retry meets `same`.
 */

'use strict';

const fieldDefs = require('./fieldDefService');
const bookingQuestions = require('../lib/bookingQuestions');
const { alert } = require('../lib/alerting');

/** question type → the field types its answer may be saved to. THE table. */
const FIT = Object.freeze({
  yes_no:     Object.freeze(['boolean']),
  choice:     Object.freeze(['select', 'text']),
  short_text: Object.freeze(['text']),
  long_text:  Object.freeze([]),
});
const TYPE_WORDS = Object.freeze({ yes_no: 'yes / no', choice: 'choice', short_text: 'short text', long_text: 'long text' });
const SOURCE = 'booking_page';
/** How the visitor was identified (routes/booking.js resolveBookingContact) such that the record is theirs. */
const TRUSTED = Object.freeze(['token', 'phone', 'created']);

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const fieldName = (def, key, entity) => `${def && typeof def.label === 'string' && def.label ? def.label : key} (${entity} field)`;

/**
 * The ACTIVE option of a select field a question's option stands for, or
 * null: its stored value exactly, else its value with letter case ignored,
 * else the ONE active option labelled so.
 */
function optionFor(def, text) {
  if (typeof text !== 'string') return null;
  const want = text.trim();
  if (!want) return null;
  const active = (Array.isArray(def && def.options) ? def.options : []).filter((o) => o && o.active !== false && typeof o.value === 'string');
  const lower = want.toLowerCase();
  const byValue = active.find((o) => o.value === want) || active.find((o) => o.value.toLowerCase() === lower);
  if (byValue) return byValue;
  const byLabel = active.filter((o) => typeof o.label === 'string' && o.label.trim().toLowerCase() === lower);
  return byLabel.length === 1 ? byLabel[0] : null;
}

/**
 * Does `question` fit `def` (a field_defs row, or null)?
 *   → { ok: true } | { ok: false, reason }   reason: a clause for staff, no full stop
 * `atBooking`: the default-value rule is a SAVE rule only (see the header).
 */
function fit(question, def, { atBooking = false } = {}) {
  const q = question || {};
  if (!def) return { ok: false, reason: 'the field its answer is saved to does not exist' };
  const name = JSON.stringify(String(def.label == null ? def.field_key : def.label));
  if (!def.active) return { ok: false, reason: `the field ${name} is retired` };
  const allowed = FIT[q.type] || [];
  if (!allowed.includes(def.field_type)) {
    return {
      ok: false,
      reason: `a ${TYPE_WORDS[q.type] || 'this'} answer cannot be saved to the ${def.field_type} field ${name}`
        + (allowed.length ? ` (it can be saved to a ${allowed.join(' or ')} field)` : ''),
    };
  }
  if (!atBooking && def.default_value !== null && def.default_value !== undefined) {
    return { ok: false, reason: `the field ${name} has a default value, so every new record already holds one and an answer could never be saved to it` };
  }
  if (q.type === 'choice') {
    const options = Array.isArray(q.options) ? q.options : [];
    for (const o of options) {
      if (def.field_type === 'select') {
        if (!optionFor(def, o)) return { ok: false, reason: `the option ${JSON.stringify(o)} is not one of the active options of the field ${name}` };
      } else {
        const r = fieldDefs.validateValue(def, o);
        if (!r.ok || r.value === null) return { ok: false, reason: `the option ${JSON.stringify(o)} does not pass the rules of the field ${name}` };
      }
    }
  }
  return { ok: true };
}

/** An answer (text, proven by readAnswers) as the value handed to validateValue for `def`. */
function valueFor(question, def, answer) {
  if (question.type === 'yes_no') return answer === 'yes' ? true : answer === 'no' ? false : undefined;
  if (question.type === 'choice' && def.field_type === 'select') {
    const o = optionFor(def, answer);
    return o ? o.value : undefined;
  }
  return answer;
}

/** The stored question a given one repeats unchanged in everything its mapping depends on, or null. */
function storedTwin(q, storedList) {
  return storedList.find((s) => s.id === q.id && s.type === q.type
    && s.field_entity === q.field_entity && s.field_key === q.field_key
    && same(s.options || null, q.options || null)) || null;
}

/**
 * A view is saved. `questions` is normalizeQuestions' value (or null).
 *   createCaseType  the view's create_case_type AS IT WILL BE STORED (null = no case)
 *   stored          the row's questions before this save (PATCH), or null
 * → { ok: true } | { ok: false, reason }   a sentence for staff
 *
 * A mapping the row ALREADY holds, on a question unchanged in id, type and
 * options, is kept without asking the registry: a field retired afterwards
 * must not make the view unsaveable for an unrelated edit (the brand and
 * case-type rule). Such a mapping writes nothing at booking and alerts. The
 * case rule is the view's own two settings and is checked every time.
 * Reads the registry FRESH (listAll): the cache of another instance may not
 * know a field made a moment ago.
 */
async function checkMappings(db, questions, { createCaseType = null, stored = null } = {}) {
  const list = Array.isArray(questions) ? questions : [];
  const mapped = list.map((q, i) => ({ q, n: i + 1 })).filter(({ q }) => typeof q.field_key === 'string');
  if (!mapped.length) return { ok: true };
  const hasCase = typeof createCaseType === 'string' && createCaseType.trim() !== '';
  const was = bookingQuestions.normalizeQuestions(stored);
  const storedList = was.ok && Array.isArray(was.value) ? was.value : [];
  const defs = {};
  for (const { q, n } of mapped) {
    if (q.field_entity === 'case' && !hasCase) {
      return { ok: false, reason: `Question ${n} saves its answer to a case field, but this view creates no case. Pick a case type under "Create a case when someone books", or save the answer to a contact field.` };
    }
    if (storedTwin(q, storedList)) continue;
    if (!defs[q.field_entity]) defs[q.field_entity] = await fieldDefs.listAll(db, q.field_entity);
    const def = defs[q.field_entity].find((d) => d.field_key === q.field_key) || null;
    const r = fit(q, def);
    if (!r.ok) return { ok: false, reason: `Question ${n}: ${r.reason}.` };
  }
  return { ok: true };
}

/** True when a snapshot has a mapped question: fill has something to decide. */
function wanted(intake) {
  return !!intake && typeof intake === 'object' && Array.isArray(intake.questions)
    && intake.questions.some((q) => bookingQuestions.fieldOf(q));
}

function ctx(view, contactId, caseId) {
  return { view_id: view && view.id, slug: view && view.slug != null ? String(view.slug) : '', contact_id: contactId, case_id: caseId || null };
}

/**
 * A visitor books. Never throws.
 *   view       the booking view row
 *   intake     the snapshot the route built (its questions carry `field` and `answer`)
 *   contactId  the contact the booking resolved to
 *   caseRef    bookingCase's { case_id, created }, or null for a view with no case
 *   matchedBy  resolveBookingContact's: 'token' | 'phone' | 'email' | 'created'
 * → { intake, outcomes }
 *   intake    a snapshot whose mapped questions carry what happened — hand THIS to createAppt
 *   outcomes  [{ id, n, entity, key, label, outcome, reason }], one per mapped question
 */
async function fill(db, { view, intake = null, contactId, caseRef = null, matchedBy = null } = {}) {
  if (!wanted(intake)) return { intake, outcomes: [] };
  const slug = view && view.slug != null ? String(view.slug) : '';
  const caseId = caseRef && caseRef.case_id ? String(caseRef.case_id) : null;
  const outcomes = [];
  const settle = (o, outcome, reason = null) => { o.outcome = outcome; o.reason = reason; };
  const failed = (entity, err) => {
    console.error(`[booking] saving answers to ${entity} fields failed (view=${slug} contact=${contactId} case=${caseId}):`, err && err.message);
    alert(db, {
      source: 'app', kind: 'booking_field_write_failed', severity: 'error',
      group_key: `booking_field:${slug}`,
      title: `Booking: an answer was not saved to its ${entity} field (view ${slug})`,
      message: `view=${slug} contact=${contactId} case=${caseId}: ${err && err.message}. The booking went on; the answers are kept with the appointment (its "Intake answers"), where the unsaved ones are marked. Copy them to the record by hand.`,
      context: ctx(view, contactId, caseId),
    });
  };

  try {
    const plan = { contact: [], case: [] };
    let unread = null;   // the first registry read that failed: ONE alert for the booking
    // Every mapped question has its entry before anything can fail, so an
    // error below still leaves each of them an outcome ("failed").
    const todo = [];
    intake.questions.forEach((q, i) => {
      const f = bookingQuestions.fieldOf(q);
      if (!f) return;
      const o = { id: q.id, n: i + 1, entity: f.entity, key: f.key, label: null, outcome: null, reason: null };
      outcomes.push(o);
      todo.push({ q, f, o });
    });
    for (const { q, f, o } of todo) {
      let def = null;
      try {
        def = await fieldDefs.getByKey(db, f.entity, f.key, { includeInactive: true });
      } catch (err) {
        settle(o, 'not_written', 'failed');
        unread = unread || { entity: f.entity, err };
        continue;
      }
      if (def && typeof def.label === 'string') o.label = def.label;
      // Stale first, whatever was answered: the view's configuration is wrong
      // and the first booking says so.
      if (!fit(q, def, { atBooking: true }).ok || (f.entity === 'case' && !caseId)) { settle(o, 'not_written', 'stale'); continue; }
      const answer = typeof q.answer === 'string' && q.answer !== '' ? q.answer : null;   // TEXT, or nothing
      if (answer === null) { settle(o, 'no_answer'); continue; }
      // Whose record is it? Matched by email only: not provably the visitor's.
      const theirs = TRUSTED.includes(matchedBy) || (f.entity === 'case' && !!(caseRef && caseRef.created === true));
      if (!theirs) { settle(o, 'not_written', matchedBy === 'email' ? 'matched_by_email' : 'failed'); continue; }
      const v = fieldDefs.validateValue(def, valueFor(q, def, answer));
      if (!v.ok || v.value === null) { settle(o, 'not_written', 'invalid'); continue; }
      plan[f.entity].push({ o, value: v.value });
    }
    if (unread) failed(unread.entity, unread.err);

    for (const entity of ['contact', 'case']) {
      const items = plan[entity];
      if (!items.length) continue;
      const payload = {};
      for (const it of items) payload[it.o.key] = it.value;
      try {
        // The real writers (lazy require, the services' convention), fill-empty
        // only, as the system user the booking page acts as.
        const res = entity === 'contact'
          ? await require('./contactService').updateContact(db, contactId, payload, { userId: 0, customFillOnly: true })
          : await require('./caseService').updateCase(db, caseId, payload, { userId: 0, source: SOURCE, customFillOnly: true });
        const filled = Array.isArray(res && res.filled) ? res.filled : [];
        const kept = res && res.kept && typeof res.kept === 'object' ? res.kept : {};
        for (const it of items) {
          if (filled.includes(it.o.key)) settle(it.o, 'filled');
          else if (Object.prototype.hasOwnProperty.call(kept, it.o.key)) settle(it.o, same(kept[it.o.key], it.value) ? 'same' : 'differs');
          else throw new Error(`the writer reported neither a write nor a held value for ${it.o.key}`);
        }
      } catch (err) {
        for (const it of items) settle(it.o, 'not_written', 'failed');
        failed(entity, err);
      }
    }
  } catch (err) {
    for (const o of outcomes) if (o.outcome === null) settle(o, 'not_written', 'failed');
    failed('custom', err);
  }

  const stale = outcomes.filter((o) => o.reason === 'stale');
  if (stale.length) {
    alert(db, {
      source: 'app', kind: 'booking_view_field_stale', severity: 'error',
      group_key: `booking_view_field:${slug}`,
      title: `Booking view "${slug}" saves an answer to a field that is no longer available`,
      message: `booking_views.id=${view && view.id}: ${stale.map((o) => `question ${o.n} → ${o.key} (${o.entity} field)`).join('; ')}. `
        + 'The field was retired, removed, changed type or lost an option the question offers — or it is a case field and the booking had no case. '
        + 'NOTHING is written to it; the page still books and the answers are kept with each appointment. Fix: Booking Manager → the view → Questions → pick a field again.',
      context: ctx(view, contactId, caseId),
    });
  }
  return { intake: bookingQuestions.withFieldOutcomes(intake, outcomes), outcomes };
}

/** The outcomes staff should look at: an answer that differs from the record, or that was held back. */
function needsReview(outcomes) {
  return (Array.isArray(outcomes) ? outcomes : []).filter((o) => o && (o.outcome === 'differs'
    || (o.outcome === 'not_written' && (o.reason === 'matched_by_email' || o.reason === 'invalid'))));
}

/**
 * After the appointment exists: ONE warning alert for the booking, naming the
 * fields — never an answer (a visitor's words stay on the appointment).
 * Returns the outcomes it named ([] = no alert).
 */
function review(db, { view, apptId, contactId, caseId = null, outcomes = [] } = {}) {
  const list = needsReview(outcomes);
  if (!list.length) return list;
  const slug = view && view.slug != null ? String(view.slug) : '';
  const why = (o) => (o.outcome === 'differs' ? 'differs from the value on file (the field was not changed)'
    : o.reason === 'matched_by_email' ? 'not saved — the visitor was matched to the contact by email only'
      : 'not saved — the answer does not pass the field\'s rules');
  alert(db, {
    source: 'app', kind: 'booking_field_review', severity: 'warning',
    group_key: `booking_field_review:${slug}`,
    title: `Booked online: ${list.length === 1 ? 'an answer needs' : `${list.length} answers need`} a look against the record (view ${slug})`,
    message: `view=${slug} appt=${apptId} contact=${contactId} case=${caseId || 'none'}: `
      + list.map((o) => `question ${o.n} → ${fieldName({ label: o.label }, o.key, o.entity)}: ${why(o)}`).join('; ')
      + '. Open the appointment: its "Intake answers" show what the visitor answered. Nothing on the record was changed.',
    context: { ...ctx(view, contactId, caseId), appt_id: apptId },
  });
  return list;
}

module.exports = { FIT, TYPE_WORDS, SOURCE, TRUSTED, optionFor, fit, valueFor, checkMappings, wanted, fill, needsReview, review };
