// lib/bookingQuestions.js
//
// Intake questions on a booking view (leads L2a) — the ONE place their shape
// is judged. A view may ask a visitor up to five questions
// (booking_views.questions); what was asked and answered is kept on the
// appointment (appts.appt_intake), written into the appointment's log entry
// and handed to the view's hook.
//
// Pure: no database, no request. Used by
//   routes/api.bookingViews.js   normalizeQuestions — a save is refused with the reason
//   routes/booking.js            normalizeQuestions (a stored value that no longer
//                                passes asks nothing), forPage (the public config),
//                                readAnswers (the public POST), snapshot
//   services/apptService.js      logFields, hookAnswers
//   services/bookingFieldService.js  fieldOf, withFieldOutcomes (leads L2c)
//
// The snapshot also carries the view's text-message consent as shown (leads
// L2b): `consent`, built by lib/bookingConsent.js evidence and stored here
// untouched. Its log line is that module's too.
//
// EVERYTHING A VISITOR SENT IS TEXT, AND IS PROVEN TEXT FIRST. A JSON body
// value may be an array, a number or an object: `typeof v === 'string'` comes
// before any length, trim or comparison, so ["yes"] is never read as "yes".
// Nothing a visitor typed is ever echoed in a response — refusals are a code.
//
// A question as stored:
//   { id, label, type, required, options?, field_entity?, field_key? }
//     id        [a-z0-9_]{1,24}, unique in the view, made by the editor and
//               never changed afterwards: an answer is keyed by it
//     label     1–200 characters, shown to the visitor as text
//     type      short_text (answer ≤ 200) | long_text (≤ 1000) | yes_no | choice
//     required  true / false
//     options   choice only: 2–12 different strings of 1–80 characters
//     field_entity + field_key   (leads L2c) both or neither: the custom field
//               the answer also FILLS — 'contact' | 'case', and a field_defs
//               key. Only the SHAPE is judged here (and that a long answer is
//               never mapped, and that no two questions of a view name one
//               field); whether the field exists, is active and fits the
//               question's type is services/bookingFieldService.js's, at save
//               and again at booking. STAFF CONFIGURATION, NEVER THE PUBLIC
//               PAGE'S: forPage does not send it, and readAnswers reads
//               answers by question id and nothing else.
// Any other key is dropped, never stored — and forPage names the keys it
// sends, so a key added to a stored question later does not reach the public
// page by itself.

'use strict';

const MAX_QUESTIONS = 5;
const LABEL_MAX = 200;
const OPTION_MAX = 80;
const OPTIONS_MIN = 2;
const OPTIONS_MAX = 12;
const ANSWER_MAX = Object.freeze({ short_text: 200, long_text: 1000 });
const TYPES = Object.freeze(['short_text', 'long_text', 'yes_no', 'choice']);
const ID_RE = /^[a-z0-9_]{1,24}$/;
const SNAPSHOT_VERSION = 1;
// leads L2c — where an answer may also be saved. The key shape is field_defs'
// own (services/fieldDefService.js KEY_RE; tests/leadsL2c.questions pins the two equal).
const FIELD_ENTITIES = Object.freeze(['contact', 'case']);
const FIELD_KEY_RE = /^cf_[a-z][a-z0-9_]{1,56}$/;
// What became of a mapped answer at booking (services/bookingFieldService.js
// fill), kept per question in the snapshot as field.outcome.
const FIELD_OUTCOMES = Object.freeze(['filled', 'same', 'differs', 'no_answer', 'not_written']);
const FIELD_REASONS = Object.freeze(['matched_by_email', 'invalid', 'stale', 'failed']);

const bookingConsent = require('./bookingConsent');

// One character class, one pass each: linear on any input.
const CONTROL_RE = /[\u0000-\u001f\u007f]+/g;                    // every control character, new lines included
const CONTROL_KEEP_LINES_RE = /[\u0000-\u0008\u000b-\u001f\u007f]+/g;   // the same, but tab and new line stay

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const oneLine = (s) => s.replace(CONTROL_RE, ' ').trim();

/**
 * booking_views.questions, from a request or from the row (mysql2 hands a
 * json column over parsed; a string is tolerated).
 *   null | undefined | '' | []  → { ok: true, value: null }      no questions
 *   a valid list                → { ok: true, value: [question…] } normalized
 *   anything else               → { ok: false, reason }           a sentence for staff
 */
function normalizeQuestions(raw) {
  let list = raw;
  if (list === undefined || list === null) return { ok: true, value: null };
  if (typeof list === 'string') {
    if (!list.trim()) return { ok: true, value: null };
    try { list = JSON.parse(list); } catch { return { ok: false, reason: 'Questions are not valid JSON.' }; }
    if (list === null) return { ok: true, value: null };
  }
  if (!Array.isArray(list)) return { ok: false, reason: 'Questions must be a list.' };
  if (list.length === 0) return { ok: true, value: null };
  if (list.length > MAX_QUESTIONS) return { ok: false, reason: `A booking view may ask at most ${MAX_QUESTIONS} questions.` };

  const out = [];
  const seen = new Set();
  const fields = new Set();
  for (let i = 0; i < list.length; i++) {
    const q = list[i];
    const n = i + 1;
    if (!isPlainObject(q)) return { ok: false, reason: `Question ${n} is not a question.` };

    if (typeof q.id !== 'string' || !ID_RE.test(q.id)) {
      return { ok: false, reason: `Question ${n} has no usable id (lower-case letters, digits and _, at most 24).` };
    }
    if (seen.has(q.id)) return { ok: false, reason: `Question ${n} repeats the id of an earlier question.` };
    seen.add(q.id);

    if (typeof q.label !== 'string') return { ok: false, reason: `Question ${n} needs its wording.` };
    const label = oneLine(q.label);
    if (!label) return { ok: false, reason: `Question ${n} needs its wording.` };
    if (label.length > LABEL_MAX) return { ok: false, reason: `Question ${n}: the wording is longer than ${LABEL_MAX} characters.` };

    if (typeof q.type !== 'string' || !TYPES.includes(q.type)) {
      return { ok: false, reason: `Question ${n}: the type must be one of ${TYPES.join(', ')}.` };
    }
    if (q.required !== undefined && q.required !== null && typeof q.required !== 'boolean' && q.required !== 0 && q.required !== 1) {
      return { ok: false, reason: `Question ${n}: "required" must be yes or no.` };
    }
    const norm = { id: q.id, label, type: q.type, required: q.required === true || q.required === 1 };

    if (q.type === 'choice') {
      if (!Array.isArray(q.options)) return { ok: false, reason: `Question ${n}: a choice needs its list of options.` };
      if (q.options.length < OPTIONS_MIN || q.options.length > OPTIONS_MAX) {
        return { ok: false, reason: `Question ${n}: a choice needs ${OPTIONS_MIN} to ${OPTIONS_MAX} options.` };
      }
      const options = [];
      for (const o of q.options) {
        if (typeof o !== 'string') return { ok: false, reason: `Question ${n}: every option must be text.` };
        const text = oneLine(o);
        if (!text) return { ok: false, reason: `Question ${n}: an option is blank.` };
        if (text.length > OPTION_MAX) return { ok: false, reason: `Question ${n}: an option is longer than ${OPTION_MAX} characters.` };
        if (options.includes(text)) return { ok: false, reason: `Question ${n}: the option ${JSON.stringify(text)} is listed twice.` };
        options.push(text);
      }
      norm.options = options;
    }

    // leads L2c — the custom field the answer also fills. Both keys or neither.
    const blank = (v) => v === undefined || v === null || v === '';
    if (!blank(q.field_entity) || !blank(q.field_key)) {
      if (typeof q.field_entity !== 'string' || !FIELD_ENTITIES.includes(q.field_entity)
          || typeof q.field_key !== 'string' || !FIELD_KEY_RE.test(q.field_key)) {
        return { ok: false, reason: `Question ${n}: the field its answer is saved to is not a custom field of a contact or a case.` };
      }
      if (q.type === 'long_text') {
        return { ok: false, reason: `Question ${n}: a long text answer cannot be saved to a custom field (a field holds at most 255 characters). Make it short text, or keep the answer on the appointment only.` };
      }
      const slot = `${q.field_entity}:${q.field_key}`;
      if (fields.has(slot)) return { ok: false, reason: `Question ${n} saves its answer to the same field as an earlier question.` };
      fields.add(slot);
      norm.field_entity = q.field_entity;
      norm.field_key = q.field_key;
    }
    out.push(norm);
  }
  return { ok: true, value: out };
}

/**
 * What GET /api/book/:slug/config sends: the keys NAMED here and no other.
 * Always a list (empty = the view asks nothing). The field an answer is saved
 * to (field_entity, field_key) is never one of them.
 */
function forPage(questions) {
  if (!Array.isArray(questions)) return [];
  return questions.map((q) => {
    const p = { id: q.id, label: q.label, type: q.type, required: !!q.required };
    if (q.type === 'choice') p.options = q.options.slice();
    return p;
  });
}

/**
 * The `answers` of a booking POST, judged against the view's questions.
 *   → { ok: true, answers: { <id>: string | null } }   one entry per question, in the view's order
 *   → { ok: false, code: 'invalid_answers' | 'missing_answer' }
 * invalid_answers: not an object, more keys than a view can ask, an id the
 * view does not ask, a value that is not text, text past its limit, a yes/no
 * that is neither, a choice not on the list. missing_answer: a required
 * question left blank. A question left blank that is not required answers null.
 */
function readAnswers(questions, raw) {
  const list = Array.isArray(questions) ? questions : [];
  const bad = { ok: false, code: 'invalid_answers' };
  let given = raw;
  if (given === undefined || given === null) given = {};
  if (!isPlainObject(given)) return bad;
  const keys = Object.keys(given);
  if (keys.length > MAX_QUESTIONS) return bad;              // counted before anything is read
  const known = new Set(list.map((q) => q.id));
  for (const k of keys) if (!known.has(k)) return bad;

  const answers = {};
  let missing = false;
  for (const q of list) {
    const v = Object.prototype.hasOwnProperty.call(given, q.id) ? given[q.id] : null;
    let text = null;
    if (v !== null && v !== undefined) {
      if (typeof v !== 'string') return bad;                // TEXT first: an array is not an answer
      if (q.type === 'short_text' || q.type === 'long_text') {
        if (v.length > ANSWER_MAX[q.type]) return bad;      // refused, never cut
        text = q.type === 'short_text'
          ? oneLine(v)
          : v.replace(/\r\n?/g, '\n').replace(CONTROL_KEEP_LINES_RE, ' ').trim();
      } else if (q.type === 'yes_no') {
        if (v !== '' && v !== 'yes' && v !== 'no') return bad;
        text = v;
      } else {
        if (v !== '' && !q.options.includes(v)) return bad;
        text = v;
      }
      if (text === '') text = null;
    }
    if (text === null && q.required) missing = true;
    answers[q.id] = text;
  }
  if (missing) return { ok: false, code: 'missing_answer' };
  return { ok: true, answers };
}

/**
 * What a booking stores in appts.appt_intake: every question AS SHOWN, with
 * its answer. `typedPhone` is set only when the visitor was matched to an
 * existing contact by EMAIL: the ten digits they typed, which are not that
 * contact's number and are stored nowhere else. It carries no time of its
 * own: the appointment's appt_create_date is when it was booked.
 *
 * `consent` (leads L2b) is the view's text-message consent AS SHOWN
 * (lib/bookingConsent.js evidence: mode, the wording verbatim, the tick, the
 * view, the host, address and browser of the request, the time) — an object
 * for a view with a consent mode, null otherwise.
 *
 * A question that saves its answer to a custom field (leads L2c) carries
 * `field: { entity, key }` — the mapping as configured when it was booked.
 * withFieldOutcomes adds what became of it (label, outcome, reason) BEFORE the
 * snapshot is stored, so the appointment's one write holds it.
 *
 * NULL when there is nothing to record — the view asks nothing, no number
 * was typed and the view has no consent mode: such a booking stores no
 * snapshot, and createAppt then never names the column. A view that asks
 * questions gives a snapshot even when every answer is blank, and a view with
 * a consent mode ALWAYS gives one: the wording shown is the evidence.
 */
function snapshot(view, questions, answers, { typedPhone = null, consent = null } = {}) {
  const list = Array.isArray(questions) ? questions : [];
  const typed = typeof typedPhone === 'string' && typedPhone ? typedPhone : null;
  const shown = isPlainObject(consent) ? consent : null;
  if (!list.length && typed === null && shown === null) return null;
  const snap = {
    v: SNAPSHOT_VERSION,
    view_id: view && view.id != null ? Number(view.id) : null,
    view_slug: view && view.slug != null ? String(view.slug) : null,
    questions: list.map((q) => {
      const e = { id: q.id, label: q.label, type: q.type, required: !!q.required };
      if (q.type === 'choice') e.options = q.options.slice();
      e.answer = answers && typeof answers[q.id] === 'string' ? answers[q.id] : null;
      if (typeof q.field_entity === 'string' && typeof q.field_key === 'string') {
        e.field = { entity: q.field_entity, key: q.field_key };
      }
      return e;
    }),
  };
  if (typed !== null) snap.typed_phone = typed;
  if (shown !== null) snap.consent = shown;
  return snap;
}

/** A snapshot question's mapping, or null: { entity, key } both text and of the known shape. */
function fieldOf(q) {
  const f = isPlainObject(q) ? q.field : null;
  if (!isPlainObject(f) || typeof f.entity !== 'string' || !FIELD_ENTITIES.includes(f.entity)
      || typeof f.key !== 'string' || !FIELD_KEY_RE.test(f.key)) return null;
  return f;
}

/**
 * A NEW snapshot whose mapped questions carry what became of their answer
 * (leads L2c): `outcomes` is services/bookingFieldService.js fill's list,
 * [{ id, entity, key, label, outcome, reason }]. A mapped question with no
 * entry is left as it was. The snapshot handed in is not changed.
 *   field: { entity, key, label (the field's own, or null), outcome, reason? }
 */
function withFieldOutcomes(snap, outcomes) {
  if (!isPlainObject(snap) || !Array.isArray(snap.questions)) return snap;
  const byId = new Map((Array.isArray(outcomes) ? outcomes : []).filter(isPlainObject).map((o) => [o.id, o]));
  return {
    ...snap,
    questions: snap.questions.map((q) => {
      const f = fieldOf(q);
      const o = f ? byId.get(q.id) : null;
      if (!o || !FIELD_OUTCOMES.includes(o.outcome)) return q;
      const field = { entity: f.entity, key: f.key, label: typeof o.label === 'string' && o.label ? o.label : null, outcome: o.outcome };
      if (o.outcome === 'not_written') field.reason = FIELD_REASONS.includes(o.reason) ? o.reason : 'failed';
      return { ...q, field };
    }),
  };
}

/**
 * What staff read about a mapped answer, or null when there is nothing to say
 * (no mapping, no outcome recorded, a blank answer, or the field already held
 * the same value). Text: the field's label is the firm's own, written as text.
 * The log entry and public/apptform2.html say the same thing (the page mirrors
 * these sentences; tests/leadsL2c.pages pins them equal).
 */
function fieldWords(q) {
  const f = fieldOf(q);
  if (!f || typeof f.outcome !== 'string') return null;
  const name = `${typeof f.label === 'string' && f.label ? f.label : f.key} (${f.entity} field)`;
  if (f.outcome === 'filled') return `Saved to ${name}`;
  if (f.outcome === 'differs') return `Differs from the value on file in ${name}; the field was not changed`;
  if (f.outcome !== 'not_written') return null;
  if (f.reason === 'matched_by_email') return `Not saved to ${name}: the visitor was matched to this contact by email only, so the answer is kept here for review`;
  if (f.reason === 'invalid') return `Not saved to ${name}: the answer does not pass the field’s rules`;
  if (f.reason === 'stale') return `Not saved to ${name}: the field is no longer available for this question`;
  return `Not saved to ${name}: the write failed, and IT was told`;
}

/** An answer as staff read it. Text; the caller writes it as text. */
function answerText(q) {
  if (!q || typeof q.answer !== 'string' || q.answer === '') return '(no answer)';
  if (q.type === 'yes_no') return q.answer === 'yes' ? 'Yes' : 'No';
  return q.answer;
}

function phoneWords(ten) {
  const d = String(ten || '');
  return /^\d{10}$/.test(d) ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : d;
}

/**
 * The lines a snapshot adds to the appointment's log entry: { key: text }.
 * Keys are numbered ("Intake 1: <question>"), so two questions with one
 * wording — or one worded "Note" — never fold into another line (the log
 * table keeps the first of two keys that differ only in letter case).
 */
function logFields(snap) {
  const out = {};
  if (!isPlainObject(snap)) return out;
  const list = Array.isArray(snap.questions) ? snap.questions : [];
  list.forEach((q, i) => {
    if (!isPlainObject(q)) return;
    out[`Intake ${i + 1}: ${String(q.label == null ? '' : q.label)}`] = answerText(q);
  });
  // leads L2c — what became of an answer that is also saved to a custom field.
  // A line of its own, AFTER every answer line and keyed by the number alone
  // ("Intake 2 field"): the system's words never share a value with the
  // visitor's, and a question worded "field" cannot take the key first.
  list.forEach((q, i) => {
    const words = fieldWords(q);
    if (words) out[`Intake ${i + 1} field`] = words;
  });
  if (typeof snap.typed_phone === 'string' && snap.typed_phone) {
    out['Phone typed'] = `${phoneWords(snap.typed_phone)} — differs from the number on file; the contact's number was not changed`;
  }
  // The view's text-message consent (leads L2b): one line, how it was shown.
  Object.assign(out, bookingConsent.logLine(snap));
  return out;
}

/** The `answers` of the view hook's payload: [{ id, label, type, answer }], or null when nothing was asked. */
function hookAnswers(snap) {
  if (!isPlainObject(snap) || !Array.isArray(snap.questions) || !snap.questions.length) return null;
  return snap.questions.filter(isPlainObject).map((q) => ({
    id: q.id, label: q.label, type: q.type, answer: typeof q.answer === 'string' ? q.answer : null,
  }));
}

module.exports = {
  MAX_QUESTIONS, LABEL_MAX, OPTION_MAX, OPTIONS_MIN, OPTIONS_MAX, ANSWER_MAX, TYPES, ID_RE, SNAPSHOT_VERSION,
  FIELD_ENTITIES, FIELD_KEY_RE, FIELD_OUTCOMES, FIELD_REASONS,
  normalizeQuestions, forPage, readAnswers, snapshot, answerText, logFields, hookAnswers,
  fieldOf, withFieldOutcomes, fieldWords,
};
