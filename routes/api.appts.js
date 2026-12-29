// routes/api.appts.js
//
/**
 * Appointments API
 * routes/api.appts.js
 *
 * GET    /api/appts              list with filters
 *                                contact_id, case_id, status, from, to, appt_with,
 *                                type / exclude_type       (appt_type label — legacy)
 *                                type_key / exclude_type_key (registry identity — preferred)
 *                                unmapped=1                ("Other": type_key IS NULL, or
 *                                                           keyed outside the active meeting types)
 *                                q                         free text — contact name, docket,
 *                                                           appt_type label, or an exact appt id
 * GET    /api/appts/:id          single appointment (with contact, case, user)
 * PATCH  /api/appts/:id          update fields (note, case_id, etc.)
 * POST   /api/appts              create
 * POST   /api/appts/:id/attended mark attended
 * POST   /api/appts/:id/no-show  mark no show
 * POST   /api/appts/cancel       cancel
 * POST   /api/appts/reschedule   reschedule (now or later)
 */

const express      = require('express');
const { checkNoteLengths } = require('../lib/noteLimits');
const router       = express.Router();
const jwtOrApiKey  = require('../lib/auth.jwtOrApiKey');
const apptService  = require('../services/apptService');
const brandService = require('../services/brandService');           // BR3a — brand_id on POST
const calendarTypeService = require('../services/calendarTypeService');   // U2 — type_key on PATCH
const { escapeLike } = require('../lib/escapeLike');
const { DateTime } = require('luxon');
const { firmTz } = require('../lib/firmTime');
const { idempotentRequest, sendIdempotencyError } = require('../lib/requestIdempotency');

// ─── LIST ───
router.get('/api/appts', jwtOrApiKey, async (req, res) => {
  const db = req.db;
  const {
    contact_id, case_id, status, type, exclude_type, from, to, appt_with,
    type_key, exclude_type_key, unmapped, q,
    sort_by, sort_dir,
    limit = 50, offset = 0
  } = req.query;

  const conditions = [];
  const params = [];

  if (contact_id) { conditions.push('appts.appt_client_id = ?'); params.push(contact_id); }
  if (case_id) {
    // U6b (A3a): the case filter also matches docket-anchored rows whose
    // docket is one of this case's forms — same fan-out the read layer does.
    // Dockets resolved here (one PK read) so both the rows query and the
    // count query below reuse one whereSql/params pair, index-friendly.
    let dockets = [];
    try {
      const [[c]] = await db.query(
        'SELECT case_number, case_number_full FROM cases WHERE case_id = ? LIMIT 1',
        [case_id]
      );
      if (c) {
        dockets = [...new Set([c.case_number, c.case_number_full]
          .map(v => (v == null ? '' : String(v).trim()))
          .filter(Boolean))];
      }
    } catch (e) { /* filter degrades to the case-id branch alone */ }
    if (dockets.length) {
      conditions.push(
        `(appts.appt_case_id = ? OR (appts.appt_link_type = 'case_number' AND appts.appt_link_id IN (${dockets.map(() => '?').join(',')})))`
      );
      params.push(case_id, ...dockets);
    } else {
      conditions.push('appts.appt_case_id = ?');
      params.push(case_id);
    }
  }
  if (status) {
    // F2: CSV/array = IN (the tab's multi filter); one value keeps `= ?`,
    // byte-identical to before. appt_status is enum-ish — no commas.
    const statusList = Array.isArray(status) ? status.map((s) => String(s).trim()).filter(Boolean)
      : String(status).includes(',') ? String(status).split(',').map((s) => s.trim()).filter(Boolean)
      : null;
    if (statusList && statusList.length) {
      conditions.push(`appts.appt_status IN (${statusList.map(() => '?').join(',')})`);
      params.push(...statusList);
    } else if (!statusList) {
      conditions.push('appts.appt_status = ?');
      params.push(status);
    }
  }
  if (from)       { conditions.push('appts.appt_date >= ?');     params.push(`${from} 00:00:00`); }
  if (to)         { conditions.push('appts.appt_date < DATE_ADD(?, INTERVAL 1 DAY)'); params.push(to);} 
  if (type)         { conditions.push('appts.appt_type = ?');  params.push(type); }
  if (exclude_type) { conditions.push('appts.appt_type != ?'); params.push(exclude_type); }
  // U2b — registry-keyed type filters. Prefer these over the label pair above:
  // appt_type drifts (calendar_item_types.ingest_aliases is the evidence — real
  // rows read 'Follow Up', 'Pre-filing (30 min)', 'Intial Strategy Session'),
  // while type_key is the resolved identity U2 backfilled. The label params stay
  // for any caller still sending them.
  if (type_key)     { conditions.push('appts.type_key = ?'); params.push(type_key); }
  // NULL-safe on purpose: an unmapped row is not the excluded type, so it has to
  // survive the exclusion. (`type_key != ?` alone would swallow it, which is the
  // bug the label-based exclude_type still has above.)
  if (exclude_type_key) {
    conditions.push('(appts.type_key IS NULL OR appts.type_key != ?)');
    params.push(exclude_type_key);
  }
  // The tab's "Other" — the COMPLEMENT of the types the picker lists, not just
  // the unmapped ones. The dropdown offers active kind='meeting' types, so an
  // appt keyed to a hearing, a deactivated type, or a key the registry dropped
  // would otherwise be reachable from no filter value at all. Ruling (Fred,
  // 2026-09-02): nothing may fall between the options.
  //
  // The complement is computed HERE, from the registry, so it can never drift
  // from the list the dropdown built from that same registry — add a meeting
  // type in Case Config and "Other" stops claiming it on the next cache turn.
  if (unmapped === '1' || unmapped === 'true') {
    let listed = [];
    try {
      listed = (await calendarTypeService.listTypes(db, { kind: 'meeting', active: 1 }))
        .map((t) => t.type_key);
    } catch (e) {
      // Registry unreachable: fall back to the narrow reading (unmapped only)
      // rather than returning every appointment as "Other".
      listed = [];
    }
    conditions.push(listed.length
      ? `(appts.type_key IS NULL OR appts.type_key NOT IN (${listed.map(() => '?').join(',')}))`
      : 'appts.type_key IS NULL');
    params.push(...listed);
  }
  if (appt_with) { conditions.push('appts.appt_with = ?'); params.push(appt_with); }
  // FREE-TEXT SEARCH — the one filter on this route that is not an exact match.
  // Added for apptform2.html's picker (the screen shown when the dialog opens
  // with no appointment id), where a human types a name rather than a key.
  //
  // The columns are the four a person would actually type: the contact's name,
  // either docket spelling, and the appt_type LABEL — the drifted free text,
  // deliberately, not type_key, because the label is what the picker RENDERS.
  // A purely numeric term ALSO matches appt_id exactly, so pasting an id in the
  // search box finds that one row; the id clause is omitted for non-numeric
  // terms rather than left to MySQL's string→number coercion, which would make
  // `appt_id = 'bob'` a silent `appt_id = 0`.
  //
  // No new joins: contacts and cases are already LEFT JOINed by BOTH the rows
  // query and the count query below, which share this whereSql/params pair.
  // users is NOT in the count query, which is why user_name is not searchable —
  // widening to it means adding that join in two places, not one condition.
  const qTerm = q == null ? '' : String(q).trim();
  if (qTerm) {
    const like = `%${escapeLike(qTerm)}%`;
    const numeric = /^\d+$/.test(qTerm);
    conditions.push(
      '(contacts.contact_name LIKE ? OR cases.case_number LIKE ?' +
      ' OR cases.case_number_full LIKE ? OR appts.appt_type LIKE ?' +
      (numeric ? ' OR appts.appt_id = ?' : '') + ')'
    );
    params.push(like, like, like, like);
    if (numeric) params.push(parseInt(qTerm, 10));
  }

  const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  // ORDER. No sort_by = newest first, what every caller but the shell's
  // Appts tab has always had. 'upcoming' is the agenda: today and later
  // soonest first, then the past newest first — "today" is the FIRM-local day
  // (appt_date is firm-local naive). A column sort puts blanks last and
  // breaks ties by date, then id, so a page boundary never repeats a row.
  const APPT_SORTS = {
    date: 'appts.appt_date', client: 'contacts.contact_name', case: 'cases.case_number',
    type: 'appts.appt_type', status: 'appts.appt_status', with: 'users.user_name',
  };
  const dir = String(sort_dir).toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
  let orderSql = 'ORDER BY appts.appt_date DESC';
  const orderParams = [];
  if (sort_by === 'upcoming') {
    const todayStart = DateTime.now().setZone(firmTz()).toFormat('yyyy-MM-dd 00:00:00');
    orderSql = `ORDER BY appts.appt_date < ?,
                CASE WHEN appts.appt_date >= ? THEN appts.appt_date END ASC,
                appts.appt_date DESC, appts.appt_id DESC`;
    orderParams.push(todayStart, todayStart);
  } else if (sort_by === 'date') {
    orderSql = `ORDER BY appts.appt_date ${dir}, appts.appt_id ${dir}`;
  } else if (APPT_SORTS[sort_by]) {
    const col = APPT_SORTS[sort_by];
    orderSql = `ORDER BY ${col} IS NULL OR ${col} = '', ${col} ${dir}, appts.appt_date DESC, appts.appt_id DESC`;
  }

  try {
    const [rows] = await db.query(
      `SELECT
         appts.appt_id        AS id,
         appts.appt_client_id,
         appts.appt_case_id,
         appts.appt_type,
         appts.appt_length,
         appts.appt_platform,
         appts.appt_status    AS status,
         appts.appt_date,
         appts.appt_end,
         appts.appt_with,
         appts.appt_note,
         appts.appt_gcal,
         DATE_FORMAT(appts.appt_date, '%b. %e, %Y') AS format_date,
         DATE_FORMAT(appts.appt_date, '%h:%i %p')   AS time,
         contacts.contact_name,
         contacts.contact_id,
         users.user_name,
         cases.case_number,
         DATE_FORMAT(appts.appt_date, '%Y-%m-%dT%H:%i') AS appt_datetime_local
       FROM appts
       LEFT JOIN contacts ON appts.appt_client_id = contacts.contact_id
       LEFT JOIN users    ON users.user = appts.appt_with
       LEFT JOIN cases    ON appts.appt_case_id = cases.case_id
       ${whereSql}
       ${orderSql}
       LIMIT ? OFFSET ?`,
      [...params, ...orderParams, parseInt(limit), parseInt(offset)]
    );

    const [[{ counter }]] = await db.query(
      `SELECT COUNT(*) AS counter
       FROM appts
       LEFT JOIN contacts ON appts.appt_client_id = contacts.contact_id
       LEFT JOIN cases    ON appts.appt_case_id = cases.case_id
       ${whereSql}`,
      params
    );

    res.json({ appts: rows, counter: counter || 0 });

  } catch (err) {
    console.error('GET /api/appts error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to fetch appointments' });
  }
});

// ─── GET ONE ───
router.get('/api/appts/:id', jwtOrApiKey, async (req, res) => {
  const apptId = parseInt(req.params.id);
  if (!apptId) return res.status(400).json({ status: 'error', message: 'Invalid appointment ID' });

  try {
    const [[appt]] = await req.db.query(
      `SELECT
         appts.*,
         contacts.contact_name,
         contacts.contact_fname,
         contacts.contact_lname,
         contacts.contact_phone,
         contacts.contact_email,
         cases.case_id,
         cases.case_type,
         cases.case_status,
         cases.case_stage,
         cases.case_number,
         COALESCE(cases.case_number_full, cases.case_number) AS case_number_display,
         users.user_name,
         DATE_FORMAT(appts.appt_date, '%Y-%m-%dT%H:%i') AS appt_date_local,
         DATE_FORMAT(appts.appt_end,  '%Y-%m-%dT%H:%i') AS appt_end_local
       FROM appts
       LEFT JOIN contacts ON appts.appt_client_id = contacts.contact_id
       LEFT JOIN cases    ON appts.appt_case_id   = cases.case_id
       LEFT JOIN users    ON users.user = appts.appt_with
       WHERE appts.appt_id = ?`,
      [apptId]
    );

    if (!appt) return res.status(404).json({ status: 'error', message: 'Appointment not found' });
    res.json({ data: appt });

  } catch (err) {
    console.error('GET /api/appts/:id error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to fetch appointment' });
  }
});

// ─── PATCH (update fields) ───
router.patch('/api/appts/:id', jwtOrApiKey, async (req, res) => {
  const apptId = parseInt(req.params.id);
  if (!apptId) return res.status(400).json({ status: 'error', message: 'Invalid appointment ID' });

  const fields = req.body;
  if (!fields || !Object.keys(fields).length) {
    return res.status(400).json({ status: 'error', message: 'No fields to update' });
  }

  // Whitelist — matches update_appointment internal function
  // (lib/internal_functions/appointments.js). tests/apptTypeKey.patch.test.js
  // asserts the two sets are equal — change both or neither.
  const ALLOWED = new Set([
    'appt_client_id', 'appt_case_id', 'appt_type', 'appt_length',
    'appt_form', 'appt_status', 'appt_date', 'appt_gcal',
    'appt_ref_id', 'appt_note', 'appt_platform', 'appt_with',
    'appt_gcal_user', 'type_key'
  ]);

  const rawKeys = Object.keys(fields);
  const blocked = rawKeys.filter(k => !ALLOWED.has(k));
  if (blocked.length) {
    return res.status(400).json({ status: 'error', message: `Blocked columns: ${blocked.join(', ')}` });
  }

  // Notes length. appt_note is TEXT and truncates SILENTLY under this
  // session's non-strict sql_mode — four rows were already clipped at the old
  // varchar(1000) ceiling before anyone noticed. See lib/noteLimits.js.
  // apptService's CONCAT append sites are deliberately exempt.
  const tooLong = checkNoteLengths(fields);
  if (tooLong) return res.status(400).json({ status: 'error', message: tooLong });

  try {
    // U2 — type_key. A patch that carries appt_type but not type_key gets the
    // key resolved from the label (registry: label / alias / key, ci) and
    // ADDED to the SET; a given type_key must exist in the registry (unknown →
    // 400 via err.status). Shared helper so this route and update_appointment
    // resolve identically. Runs on the pool before the UPDATE.
    const resolved = await calendarTypeService.applyApptTypePatch(req.db, fields, {
      errorPrefix: 'PATCH /api/appts',
    });
    // U6b — the anchor pair is DERIVED, never patched directly (the allowlist
    // above rejects the raw columns). A patched appt_case_id / appt_client_id
    // rewrites appt_link_type/appt_link_id per the A3a rules; shared helper so
    // this route and update_appointment derive identically.
    const withLinks = await apptService.applyApptLinkPatch(req.db, apptId, resolved);
    const keys = Object.keys(withLinks);

    const setClauses = keys.map(k => `\`${k}\` = ?`).join(', ');
    const values = [...keys.map(k => withLinks[k]), apptId];

    const [result] = await req.db.query(
      `UPDATE appts SET ${setClauses} WHERE appt_id = ?`,
      values
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ status: 'error', message: 'Appointment not found' });
    }

    res.json({ status: 'success', message: 'Appointment updated', updated_fields: keys });
  } catch (err) {
    // Service-shaped errors carry a numeric status (400 for an unknown
    // type_key); anything else is a 500 with the generic message as before.
    if (typeof err.status === 'number' && err.status < 500) {
      return res.status(err.status).json({ status: 'error', message: err.message });
    }
    console.error('PATCH /api/appts/:id error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to update appointment' });
  }
});

// ─── CREATE ───
router.post('/api/appts', jwtOrApiKey, async (req, res) => {
  try {
    // Optional `Idempotency-Key` header — see lib/requestIdempotency.js. The
    // claim is committed before createAppt opens its own transaction, so a
    // second tab's submission is refused rather than booked twice (this create
    // also syncs Google Calendar and can enrol a sequence post-commit).
    // Brands BR3a — the appointment's brand, picked by staff: null (the firm)
    // or an ACTIVE brand, checked here because createAppt stores what it is
    // handed, unchecked. Refused before the idempotency claim: a 400 holds no key.
    const brandId = await brandService.stampable(req.db, req.body && req.body.brand_id);
    const { value: result, replayed } = await idempotentRequest(req, 'appts.create', () =>
      apptService.createAppt(req.db, {
        ...req.body,
        actingUserId: req.auth?.userId || 0,
        source:       'staff',  // after spread — staff shell, body can't override
        brand_id:     brandId,  // after spread — the checked value, never the body's
        // Leads L2a — after spread: the intake snapshot (what a booking page
        // asked, the answers and the consent wording shown, kept as evidence)
        // is written by the public booking page alone; a body's `intake`
        // would store answers and a consent record nobody gave.
        intake:       null,
        // Leads L3c — after spread: only the public booking page's own visit
        // is an attribution (routes/booking.js). A body's `attribution` would
        // claim any page_visits row and store what the body said about it.
        attribution:  null
      })
    );
    res.json({
      status: 'success',
      title:  'Appointment Created!',
      message: `Appointment #${result.appt_id} created`,
      data:   result,
      ...(replayed ? { replayed: true } : {})
    });
  } catch (err) {
    if (sendIdempotencyError(res, err)) return;
    console.error('POST /api/appts error:', err);
    res.status(400).json({ status: 'error', title: 'Error', message: err.message });
  }
});

// ─── ATTENDED ───
router.post('/api/appts/:id/attended', jwtOrApiKey, async (req, res) => {
  const apptId = parseInt(req.params.id);
  if (!apptId) return res.status(400).json({ status: 'error', title: 'Error', message: 'Invalid appointment ID' });

  try {
    await apptService.markAttended(req.db, {
      appt_id:      apptId,
      note:         (req.body.note || '').trim(),
      actingUserId: req.auth?.userId || 0,
      source:       'staff'
    });
    res.json({ status: 'success', title: 'Success!', message: 'Appointment marked Attended!' });
  } catch (err) {
    console.error('POST /attended error:', err);
    const status = err.message.includes('not found') ? 404 : 500;
    res.status(status).json({ status: 'error', title: 'Error', message: err.message });
  }
});

// ─── NO SHOW ───
router.post('/api/appts/:id/no-show', jwtOrApiKey, async (req, res) => {
  const apptId = parseInt(req.params.id);
  if (!apptId) return res.status(400).json({ status: 'error', title: 'Error', message: 'Invalid appointment ID' });

  try {
    const result = await apptService.markNoShow(req.db, {
      appt_id:      apptId,
      note:         (req.body.note || '').trim(),
      enroll:       req.body.enroll === true,
      actingUserId: req.auth?.userId || 0,
      source:       'staff'
    });

    const message =
    req.body.enroll && !result.enrolled
      ? (result.skipReason === 'no_phone'
        ? 'Marked No Show — sequence not triggered (contact has no phone number)'
        : 'Marked No Show — sequence not triggered (contact has prior no-shows)')
      : `Marked No Show${result.enrolled ? ' and enrolled in sequence' : ''}`;

    res.json({ status: 'success', title: 'Success!', message });
  } catch (err) {
    console.error('POST /no-show error:', err);
    const status = err.message.includes('not found') ? 404 : 500;
    res.status(status).json({ status: 'error', title: 'Error', message: err.message });
  }
});

// ─── CANCEL ───
router.post('/api/appts/cancel', jwtOrApiKey, async (req, res) => {
  const {
    appt: apptId,
    note          = '',
    sms           = false,
    email         = false,
    confirm_message = '',
    cancel_gcal   = true,
    create_task   = false
  } = req.body;

  if (!apptId) return res.status(400).json({ status: 'error', title: 'Error', message: 'Missing appointment ID' });
  if ((sms || email) && !confirm_message.trim()) {
    return res.status(400).json({ status: 'error', title: 'Error', message: 'Confirmation message required when sending SMS or email' });
  }

  try {
    const result = await apptService.cancelAppt(req.db, {
      appt_id:         apptId,
      note,
      sms,
      email,
      confirm_message,
      cancel_gcal,
      create_task,
      actingUserId: req.auth?.userId || 0,
      source:       'staff'
    });

    // Non-blocking side effects (SMS, email, GCal) already fired inside service.
    // Response is immediate.
    //
    // `appt_id` is additive and exists for ONE reason: the sync bus. This is a
    // collection-path POST — the appointment is named in the REQUEST body, and
    // the bus sniff (public/js/yc-sync.js, hooked into the shell's apiSend)
    // only ever sees the RESPONSE. Without this key a cancel is unaddressable
    // and every open appt list in every frame silently misses it. Taken from
    // the service's return rather than from req.body so it is the canonical
    // id the service actually acted on. See ref/YISRACASE_STORE_AND_BUS_DESIGN_V2.md.
    res.json({
      status:  'success',
      title:   'Appointment Canceled',
      message: result.taskId ? `Canceled — follow-up task #${result.taskId} created` : 'Canceled',
      appt_id: result.appt_id
    });

  } catch (err) {
    console.error('POST /api/appts/cancel error:', err);
    if (!res.headersSent) {
      const status = err.message.includes('not found') ? 404 : 500;
      res.status(status).json({ status: 'error', title: 'Error', message: err.message });
    }
  }
});

// ─── RESCHEDULE ───
router.post('/api/appts/reschedule', jwtOrApiKey, async (req, res) => {
  const {
    appt: apptId,
    newDate,
    note            = '',
    sms             = false,
    email           = false,
    msg             = '',
    rescheduleLater = false,
    createTask      = false
  } = req.body;

  if (!apptId) return res.status(400).json({ status: 'error', title: 'Error', message: 'Missing appointment ID' });

  try {
    if (!rescheduleLater) {
      // RESCHEDULE NOW
      if (!newDate) return res.status(400).json({ status: 'error', title: 'Error', message: 'Missing new date' });

      const result = await apptService.rescheduleAppt(req.db, {
        appt_id:         apptId,
        newDate,
        note,
        sms,
        email,
        confirm_message: msg,
        actingUserId:    req.auth?.userId || 0,
        source:          'staff'
      });

      // `appt_id` / `new_appt_id` are additive, for the sync bus — see the
      // cancel route above. A reschedule touches TWO appointments (the old one
      // becomes 'Rescheduled', a successor is created), and both are named
      // only in the request body / the service return, never in the URL.
      res.json({
        status:      'success',
        title:       'Success!',
        message:     `Rescheduled — new appointment #${result.new_appt_id}`,
        appt_id:     result.old_appt_id,
        new_appt_id: result.new_appt_id
      });

    } else {
      // RESCHEDULE LATER
      const result = await apptService.rescheduleLater(req.db, {
        appt_id:      apptId,
        note,
        create_task:  createTask,
        actingUserId: req.auth?.userId || 0,
        source:       'staff'
      });

      const message = result.taskId
        ? `Marked Rescheduled — task #${result.taskId} created to follow up`
        : 'Marked Rescheduled — no follow-up task created';

      // `appt_id` additive, for the sync bus — see the cancel route above.
      res.json({ status: 'success', title: 'Success!', message, appt_id: result.appt_id });
    }
  } catch (err) {
    console.error('POST /api/appts/reschedule error:', err);
    const status = err.message.includes('not found') ? 404 : 500;
    res.status(status).json({ status: 'error', title: 'Error', message: err.message });
  }
});

module.exports = router;