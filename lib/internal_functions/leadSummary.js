// lib/internal_functions/leadSummary.js
//
// Website-lead summary (2026-11-30) — the scheduled digest of ONE intake
// workflow's runs (the website-form workflow, wf 27 "static site hit" in this
// firm): the leads it created, the submissions its AI screen dropped as spam
// (each with its still-live "Not spam - re-run intake" button), and anything
// that stopped short of either. Born of the Oct–Nov 2026 false drops: the
// screen dropped three real leads, the alert went to one inbox, and none of
// eighteen re-entry buttons was ever clicked.
//
// Recipients: the job's `to`, else app_settings lead_summary_to (Config →
// Firm → Routing). Driven by a recurring scheduled job — any cadence; `days`
// sets the window, so a weekly job passes 7 and a daily one 1.
//
// Reads, in three queries: workflow_executions (the window), cases (each
// lead's current status) and cta_links (each dropped run's re-entry button —
// cta_links is never query_db-readable, which is why this is code and not a
// workflow). Everything else comes from the run's own variables / init_data,
// so the summary shows what the run saw. Classification and the HTML are
// pure functions (exported below as __-prefixed test handles).
//
// CTA: ELIGIBLE — court_activity_summary's disposition. A minted plan is
// frozen at mint and the summary goes only to the configured recipients.

const fns = {};

const DAY_MAX = 90;
const ROW_CAP = 500;   // a window this full is an attack, not a week; the summary says it was cut

const EXEC_SQL = `
  SELECT id, created_at, status, init_data, variables
    FROM workflow_executions
   WHERE workflow_id = ?
     AND created_at >= (NOW() - INTERVAL ? DAY)
   ORDER BY id
   LIMIT ${ROW_CAP + 1}`;

const CASES_SQL = 'SELECT case_id, case_status, case_stage FROM cases WHERE case_id IN (?)';

// mint_source = 'workflow': only the run's own mints (an SU link that merely
// names the execution is not its re-entry button).
const CTA_SQL = `
  SELECT source_execution_id, token, status, uses_count, expires_at, options
    FROM cta_links
   WHERE mint_source = 'workflow' AND source_execution_id IN (?)`;

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const nz = (s) => (s == null ? '' : String(s)).trim();
const asObj = (v) => {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v === 'string') { try { const o = JSON.parse(v); return o && typeof o === 'object' ? o : {}; } catch { return {}; } }
  return {};
};
const truthy = (v) => v === true || v === 1 || v === '1' || v === 'true';
const digits10 = (v) => {
  let d = nz(v).replace(/\D/g, '');
  if (d.length === 11 && d.charAt(0) === '1') d = d.slice(1);
  return d.length === 10 ? d : '';
};
const clip = (s, n) => { s = nz(s); return s.length > n ? s.slice(0, n - 1).trim() + '…' : s; };

/**
 * One run → one summary item (or null for a run with no submitter at all).
 * kind: 'dropped' (screened as spam, not a re-entry) | 'lead' (a lead case
 * exists) | 'other' (stopped short: contact not resolved, still running,
 * failed). flag on a lead: 'reentered' | 'suspicious' | 'unscreened' | null.
 * The final verdict is spam_final (wf 27 v10+, step 45's decision) when the
 * run set one, else the model's ai_spam (v8/v9 runs).
 */
function classifyRun(row) {
  const v = asObj(row.variables);
  const init = asObj(row.init_data);
  const body = asObj(init.body);
  const contact = asObj(body.contact);
  const payload = asObj(body.payload);
  const extra = asObj(payload.extra);

  const name = nz(v.lead_name) || nz(contact.name);
  const email = nz(v.lead_email) || nz(contact.email);
  const phone = nz(v.lead_phone) || nz(contact.phone);
  if (!name && !email && !phone) return null;

  const override = truthy(init.spam_override) || truthy(v.spam_override);
  const verdict = nz(v.spam_final || v.ai_spam).toLowerCase() || null;
  const caseId = nz(v.lead_case_id) || null;

  let kind;
  if (!override && verdict === 'yes') kind = 'dropped';
  else if (caseId) kind = 'lead';
  else kind = 'other';

  let flag = null;
  if (kind === 'lead') {
    if (override) flag = 'reentered';
    else if (verdict === 'suspicious') flag = 'suspicious';
    else if (!verdict) flag = 'unscreened';
  }

  let reasons = nz(v.ai_reason_text);
  if (!reasons && Array.isArray(v.ai_reasons)) reasons = v.ai_reasons.map(nz).filter(Boolean).join(' | ');
  if (!reasons && typeof v.ai_reasons === 'string') reasons = nz(v.ai_reasons);

  const source = nz(extra.src) || nz(extra.utm_source) ||
    (nz(extra.gclid) ? 'google-ads' : '') || (nz(extra.fbclid) ? 'facebook-ads' : '');

  let note = '';
  if (kind === 'other') {
    const action = nz(v.contact_action);
    if (action && action !== 'created' && action !== 'updated') {
      note = 'The contact could not be matched or created automatically' +
        (nz(v.contact_msg) ? ` (${nz(v.contact_msg)})` : '') +
        ' - a contact-resolution task was created; no lead case yet.';
    } else if (['pending', 'active', 'processing', 'delayed', 'held'].includes(row.status)) {
      note = 'Still being processed.';
    } else if (row.status === 'failed' || row.status === 'cancelled') {
      note = `The run ${row.status} before a lead case was created.`;
    } else {
      note = 'No lead case was created.';
    }
  }

  return {
    id: Number(row.id),
    at: row.created_at,
    status: row.status,
    kind, flag, override, verdict,
    category: nz(v.ai_category) || null,
    capped: v.ai_capped === true || v.ai_capped === 'true',
    reasons,
    name, email, phone,
    emailKey: nz(v.lead_email_lc) || email.toLowerCase(),
    phoneKey: nz(v.lead_phone_raw) || digits10(phone),
    site: nz(v.lead_site_short),
    form: nz(v.lead_form_type) || nz(body.form_type),
    source,
    message: nz(payload.message),
    caseId,
    note,
  };
}

/**
 * Rows → { items, skipped }. A dropped item gains `reentry`: the first LATER
 * re-entry run (spam_override) for the same email or phone, if any — so the
 * summary says "re-entered" instead of offering a button that would run the
 * lead a second time.
 */
function classifyRuns(rows) {
  const items = [];
  let skipped = 0;
  for (const r of rows || []) {
    const it = classifyRun(r);
    if (it) items.push(it); else skipped++;
  }
  const reentries = items.filter((i) => i.override);
  for (const d of items) {
    if (d.kind !== 'dropped') continue;
    const hit = reentries.find((r) => r.id > d.id &&
      ((d.emailKey && r.emailKey === d.emailKey) || (d.phoneKey && r.phoneKey === d.phoneKey)));
    if (hit) d.reentry = { id: hit.id, at: hit.at, caseId: hit.caseId };
  }
  return { items, skipped };
}

/** cta_links row → 'active' | 'used' | 'expired' | 'disabled' | 'cancelled' | 'none'. */
function ctaState(cta, now = new Date()) {
  if (!cta) return 'none';
  if (cta.status === 'used' || Number(cta.uses_count) > 0) return 'used';
  if (cta.status === 'disabled' || cta.status === 'cancelled') return cta.status;
  const exp = cta.expires_at instanceof Date ? cta.expires_at : new Date(cta.expires_at);
  if (!(exp instanceof Date) || isNaN(exp.getTime()) || exp.getTime() <= now.getTime()) return 'expired';
  return cta.status === 'active' ? 'active' : 'none';
}

/**
 * The email. Pure: everything it shows is in `model`.
 *   model = { items, skipped, truncated, cases: Map(caseId → row),
 *             ctas: Map(execId → cta row), days, now, firmTz,
 *             caseLink(caseId) → url|null, runLink(execId) → url|null,
 *             buttonsHtml(options, token) → html }
 * Returns { html, subject, counts }.
 */
function buildLeadSummary(model) {
  const { DateTime } = require('luxon'); // lazy require (file convention)
  const tz = model.firmTz || 'America/Detroit';
  const now = model.now || new Date();
  // mysql2 hands DATETIME back as a Date (the pool runs UTC); a string is a
  // UTC wall time in either ISO or SQL shape.
  const when = (d) => {
    let dt = d instanceof Date ? DateTime.fromJSDate(d) : DateTime.fromISO(String(d), { zone: 'utc' });
    if (!dt.isValid && !(d instanceof Date)) dt = DateTime.fromSQL(String(d), { zone: 'utc' });
    return dt.isValid ? dt.setZone(tz).toFormat('ccc LLL d, h:mm a') : String(d == null ? '' : d);
  };

  const items = model.items || [];
  const dropped = items.filter((i) => i.kind === 'dropped');
  const leads = items.filter((i) => i.kind === 'lead');
  const other = items.filter((i) => i.kind === 'other');
  const counts = {
    submissions: items.length,
    leads: leads.length,
    suspicious: leads.filter((i) => i.flag === 'suspicious').length,
    reentered: leads.filter((i) => i.flag === 'reentered').length,
    dropped: dropped.length,
    dropped_open: 0,
    other: other.length,
  };

  const contactLine = (i) => [i.phone, i.email].filter(Boolean).map(esc).join(' &middot; ');
  const siteLine = (i) => [i.site, i.form ? i.form.replace(/[_-]+/g, ' ') : '', i.source ? `via ${i.source}` : '']
    .filter(Boolean).map(esc).join(' &middot; ');
  const chip = (text, bg, fg) =>
    `<span style="display:inline-block;background:${bg};color:${fg};font-size:11px;font-weight:700;` +
    `padding:1px 6px;border-radius:3px;margin-left:6px;vertical-align:1px;">${esc(text)}</span>`;
  const card = (accent, inner) =>
    `<div style="border-left:3px solid ${accent};padding:8px 12px;margin:0 0 10px;background:#fafafa;border-radius:4px;">${inner}</div>`;
  const section = (title, accent, n, sub) =>
    `<h3 style="font-size:16px;margin:22px 0 4px;color:#111827;border-bottom:2px solid ${accent};padding-bottom:4px;">` +
    `${esc(title)} <span style="font-weight:400;color:#6b7280;">(${n})</span></h3>` +
    (sub ? `<p style="font-size:13px;color:#4b5563;margin:4px 0 10px;">${sub}</p>` : '');
  const none = '<p style="color:#9ca3af;font-size:13px;margin:4px 0 8px;">None.</p>';

  // ── Dropped as spam (first: it is the part that needs a person) ──
  const droppedCards = dropped.map((i) => {
    const cta = model.ctas && model.ctas.get(i.id);
    let action;
    if (i.reentry) {
      const link = i.reentry.caseId && model.caseLink ? model.caseLink(i.reentry.caseId) : null;
      action = `<div style="font-size:13px;color:#166534;margin-top:6px;">Re-entered ${esc(when(i.reentry.at))} - now a lead` +
        (link ? ` (<a href="${esc(link)}" style="color:#1d4ed8;">open case</a>)` : '') + '.</div>';
    } else {
      const state = ctaState(cta, now);
      if (state === 'active') {
        counts.dropped_open++;
        action = `<div style="margin-top:8px;">${model.buttonsHtml(cta.options, cta.token)}</div>`;
      } else {
        const why = state === 'used' ? 'its re-entry button was already used'
          : state === 'expired' ? 'its re-entry button has expired'
          : state === 'none' ? 'it has no re-entry button'
          : `its re-entry button is ${state}`;
        action = `<div style="font-size:13px;color:#92400e;margin-top:6px;">Not re-entered - ${esc(why)}. ` +
          'If this is a real inquiry, add the lead by hand or ask IT to re-run it.</div>';
      }
    }
    return card('#dc2626',
      `<div style="font-weight:700;font-size:15px;">${esc(i.name || '(no name)')}` +
      `<span style="font-weight:400;color:#6b7280;font-size:13px;"> &middot; ${esc(when(i.at))}</span></div>` +
      `<div style="font-size:13px;color:#374151;">${contactLine(i)}</div>` +
      `<div style="font-size:12px;color:#6b7280;">${siteLine(i)}</div>` +
      (i.message ? `<div style="font-size:13px;color:#1f2937;margin-top:6px;white-space:pre-wrap;">&ldquo;${esc(clip(i.message, 400))}&rdquo;</div>` : '') +
      (i.reasons ? `<div style="font-size:12px;color:#b91c1c;margin-top:6px;"><strong>Why it was dropped:</strong> ${esc(clip(i.reasons, 300))}</div>` : '') +
      action);
  });

  // ── Leads ──
  const leadCards = leads.map((i) => {
    const c = model.cases && model.cases.get(i.caseId);
    const link = model.caseLink ? model.caseLink(i.caseId) : null;
    const chips = (i.flag === 'suspicious' ? chip('AI: suspicious', '#fef3c7', '#92400e') : '') +
      (i.flag === 'reentered' ? chip('re-entered from spam', '#dbeafe', '#1e40af') : '') +
      (i.flag === 'unscreened' ? chip('AI screen unavailable', '#f3f4f6', '#374151') : '');
    const status = c ? nz(c.case_status) || nz(c.case_stage) : '';
    return card(i.flag === 'suspicious' ? '#d97706' : '#16a34a',
      `<div style="font-weight:700;font-size:15px;">` +
      (link ? `<a href="${esc(link)}" style="color:#111827;text-decoration:none;">${esc(i.name || '(no name)')}</a>` : esc(i.name || '(no name)')) +
      chips + `<span style="font-weight:400;color:#6b7280;font-size:13px;"> &middot; ${esc(when(i.at))}</span></div>` +
      `<div style="font-size:13px;color:#374151;">${contactLine(i)}</div>` +
      `<div style="font-size:12px;color:#6b7280;">${siteLine(i)}` +
      (status ? ` &middot; status: <strong style="color:#111827;">${esc(status)}</strong>` : (c ? '' : ' &middot; case not found')) + '</div>' +
      (i.flag === 'suspicious' && i.reasons ? `<div style="font-size:12px;color:#92400e;margin-top:4px;">${esc(clip(i.reasons, 300))}</div>` : '') +
      (link ? `<div style="font-size:12px;margin-top:4px;"><a href="${esc(link)}" style="color:#1d4ed8;">Open case</a></div>` : ''));
  });

  // ── Other ──
  const otherCards = other.map((i) => {
    const link = model.runLink ? model.runLink(i.id) : null;
    return card('#d97706',
      `<div style="font-weight:700;font-size:15px;">${esc(i.name || '(no name)')}` +
      `<span style="font-weight:400;color:#6b7280;font-size:13px;"> &middot; ${esc(when(i.at))}</span></div>` +
      `<div style="font-size:13px;color:#374151;">${contactLine(i)}</div>` +
      `<div style="font-size:12px;color:#6b7280;">${siteLine(i)}</div>` +
      `<div style="font-size:13px;color:#4b5563;margin-top:4px;">${esc(i.note)}` +
      (link ? ` <a href="${esc(link)}" style="color:#1d4ed8;">View run</a>` : '') + '</div>');
  });

  const end = DateTime.fromJSDate(now).setZone(tz);
  const start = end.minus({ days: model.days });
  const windowLabel = `${start.toFormat('LLL d')} – ${end.toFormat('LLL d, yyyy')}`;

  const tally = `<div style="font-size:14px;color:#374151;margin:8px 0 4px;">` +
    `<strong>${counts.submissions}</strong> website submission${counts.submissions === 1 ? '' : 's'}: ` +
    `<strong>${counts.leads}</strong> became lead${counts.leads === 1 ? '' : 's'}` +
    (counts.suspicious ? ` (${counts.suspicious} flagged suspicious)` : '') +
    (counts.reentered ? ` (${counts.reentered} re-entered from spam)` : '') +
    `, <strong>${counts.dropped}</strong> dropped as spam` +
    (counts.other ? `, <strong>${counts.other}</strong> need${counts.other === 1 ? 's' : ''} a look` : '') +
    '.</div>';
  const attention = counts.dropped_open
    ? `<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:6px;padding:10px 14px;margin:10px 0;color:#991b1b;font-size:14px;">` +
      `<strong>${counts.dropped_open} dropped submission${counts.dropped_open === 1 ? '' : 's'} can still be re-entered.</strong> ` +
      'Skim them below: if one is a real inquiry, press its button and it goes through the normal lead flow. Each button works once.</div>'
    : '';
  const cut = model.truncated
    ? `<div style="background:#fef3c7;border:1px solid #f59e0b;border-radius:6px;padding:8px 12px;margin:10px 0;color:#92400e;font-size:13px;">` +
      `Only the first ${ROW_CAP} submissions in this window are shown.</div>`
    : '';

  const html =
    '<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2937;max-width:680px;margin:0 auto;padding:4px;">' +
    '<h2 style="margin:0 0 2px;font-size:20px;color:#0f172a;">Website leads</h2>' +
    `<div style="font-size:14px;color:#6b7280;">${esc(windowLabel)}</div>` +
    tally + attention + cut +
    // Order (Fred, 2026-11-30): what needs a person first — runs that became
    // neither a lead nor a drop — then the drops, then the leads.
    (other.length ? section('Needs a look', '#d97706', other.length,
      'These did not become a lead or a spam drop - each needs a person.') + otherCards.join('') : '') +
    section('Dropped as spam', '#dc2626', dropped.length,
      dropped.length ? 'No contact or case was created for these. They are listed so a real inquiry is not lost.' : '') +
    (droppedCards.length ? droppedCards.join('') : none) +
    section('New leads', '#16a34a', leads.length, '') +
    (leadCards.length ? leadCards.join('') : none) +
    `<p style="color:#9ca3af;font-size:12px;margin-top:24px;border-top:1px solid #e5e7eb;padding-top:8px;">` +
    `Lead summary · window ${model.days} day${model.days === 1 ? '' : 's'} · generated ${esc(end.toFormat('LLL d, yyyy h:mm a ZZZZ'))}` +
    (model.skipped ? ` · ${model.skipped} empty submission${model.skipped === 1 ? '' : 's'} not shown` : '') + '</p>' +
    '</div>';

  const subject = `Website leads ${windowLabel}: ` +
    (counts.other ? `${counts.other} need${counts.other === 1 ? 's' : ''} a look, ` : '') +
    `${counts.leads} lead${counts.leads === 1 ? '' : 's'}, ${counts.dropped} dropped as spam` +
    (counts.dropped_open || counts.other ? ' - please check' : '');

  return { html, subject, counts };
}

/** One fresh app_settings read (the digest convention: never the 60 s cfg cache). */
async function getSetting(db, key) {
  const [[row]] = await db.query('SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1', [key]);
  return row?.value ?? null;
}

fns.lead_summary = async (params = {}, db) => {
  const workflowId = Number(params.workflow_id);
  if (!Number.isInteger(workflowId) || workflowId <= 0) {
    throw new Error('lead_summary: workflow_id is required (the website-lead workflow, a positive integer)');
  }
  let days = parseInt(params.days, 10);
  if (!Number.isFinite(days) || days < 1) days = 7;
  if (days > DAY_MAX) days = DAY_MAX;
  const dryRun = truthy(params.dry_run);
  const skipIfEmpty = truthy(params.skip_if_empty);

  const [rawRows] = await db.query(EXEC_SQL, [workflowId, days]);
  const truncated = rawRows.length > ROW_CAP;
  const rows = truncated ? rawRows.slice(0, ROW_CAP) : rawRows;
  const { items, skipped } = classifyRuns(rows);

  const caseIds = [...new Set(items.map((i) => i.caseId).concat(items.map((i) => i.reentry && i.reentry.caseId)).filter(Boolean))];
  const cases = new Map();
  if (caseIds.length) {
    const [caseRows] = await db.query(CASES_SQL, [caseIds]);
    for (const c of caseRows) cases.set(String(c.case_id), c);
  }
  const droppedIds = items.filter((i) => i.kind === 'dropped').map((i) => i.id);
  const ctas = new Map();
  if (droppedIds.length) {
    const [ctaRows] = await db.query(CTA_SQL, [droppedIds]);
    for (const c of ctaRows) {
      const k = Number(c.source_execution_id);
      // newest mint wins should a run ever have minted twice
      if (!ctas.has(k) || new Date(c.expires_at) > new Date(ctas.get(k).expires_at)) {
        ctas.set(k, { ...c, options: Array.isArray(c.options) ? c.options : asObj(c.options) });
      }
    }
  }

  const { cfg } = require('../firmConfig');            // lazy require (convention)
  const { automationLink } = require('../deepLinks');  // lazy require (convention)
  const { optionButtonsHtml } = require('../ctaLinks'); // lazy require (convention)
  const appUrl = nz(cfg('app_url')).replace(/\/+$/, '');
  const { html, subject, counts } = buildLeadSummary({
    items, skipped, truncated, cases, ctas, days,
    now: new Date(),
    firmTz: process.env.FIRM_TIMEZONE || 'America/Detroit',
    caseLink: (id) => (appUrl && id ? `${appUrl}/?case=${encodeURIComponent(id)}` : null),
    runLink: (id) => automationLink('workflow_execution', id),
    buttonsHtml: (options, token) => optionButtonsHtml(Array.isArray(options) ? options : [], token),
  });

  if (skipIfEmpty && counts.submissions === 0) {
    console.log(`[LEAD_SUMMARY] wf=${workflowId} window=${days}d empty — skip_if_empty set, nothing sent`);
    return { success: true, output: { ...counts, sent: false, to: null } };
  }

  const toRaw = nz(params.to) || nz(await getSetting(db, 'lead_summary_to'));
  const recipients = toRaw.split(',').map((s) => s.trim()).filter(Boolean);
  const from = nz(params.from) || nz(cfg('email_automations'));
  if (dryRun) {
    console.log(`[LEAD_SUMMARY] dry run wf=${workflowId} window=${days}d — would send "${subject}" to ${recipients.join(', ') || '(nobody)'}`);
    return { success: true, output: { ...counts, sent: false, dry_run: true, to: recipients.join(', '), from, subject, html } };
  }
  if (!recipients.length || !from) {
    // A summary with nowhere to go is a real failure — the failed-job sweep
    // reports it rather than the window passing silently.
    throw new Error(`lead_summary: no ${!recipients.length ? 'recipient (set lead_summary_to in Config → Firm, or the job\'s "to")' : 'sender (email_automations)'}`);
  }

  // One send per address, each in its own try/catch (court_activity_summary /
  // run_task_digest): one bad address can't sink the rest. html-only is fine —
  // emailService derives the text part.
  const emailService = require('../../services/emailService'); // lazy require (convention)
  let sentCount = 0;
  const failed = [];
  for (const addr of recipients) {
    try {
      await emailService.sendEmail(db, { from, to: addr, subject, html, sent_by: 0, purpose: 'staff' });
      sentCount++;
    } catch (e) {
      failed.push(addr);
      console.error(`[LEAD_SUMMARY] send failed for ${addr}: ${e.message}`);
    }
  }
  if (!sentCount) throw new Error(`lead_summary: every send failed (${failed.join(', ')})`);
  console.log(`[LEAD_SUMMARY] wf=${workflowId} window=${days}d leads=${counts.leads} dropped=${counts.dropped} ` +
    `open=${counts.dropped_open} other=${counts.other} sent=${sentCount}/${recipients.length}`);
  return { success: true, output: { ...counts, sent: true, to: recipients.join(', '), failed } };
};

fns.lead_summary.__meta = {
  category: 'system',
  description:
    'Summary of one website-lead workflow over a rolling window, emailed to app_settings lead_summary_to ' +
    '(or "to"): the leads it created with each case\'s current status, the submissions its AI screen dropped ' +
    'as spam (each with its still-live "Not spam - re-run intake" button, or why it has none), and runs that ' +
    'stopped short. No AI call; read-only. One send per address. Usually driven by a recurring scheduled job.',
  params: [
    { name: 'workflow_id', type: 'integer', required: true,
      description: 'The website-lead workflow whose runs are summarized (wf 27 "static site hit" here).',
      example: 27 },
    { name: 'days', type: 'number', required: false, default: 7,
      description: 'Window in days (runs created in the last N days). Floored at 1, capped at 90. 7 = weekly; 1 = daily — match the job\'s cron.' },
    { name: 'to', type: 'string', required: false,
      description: 'Comma-separated recipient override. Default: app_settings lead_summary_to. One send per address.' },
    { name: 'from', type: 'string', required: false,
      description: 'Sender override (must exist in email_credentials). Default: email_automations.' },
    { name: 'skip_if_empty', type: 'boolean', required: false, default: false,
      description: 'true = send nothing when the window had no submissions. Default false — an empty summary confirms the form and the job are alive.' },
    { name: 'dry_run', type: 'boolean', required: false, default: false,
      description: 'true = build the summary and return it (subject, html, counts) without sending. For previews and test-step.' },
  ],
  example: { workflow_id: 27, days: 7 },
};

// Test handles (filtered from the registry by the __ prefix).
fns.__classifyLeadRuns = classifyRuns;
fns.__buildLeadSummary = buildLeadSummary;
fns.__leadCtaState = ctaState;

module.exports = fns;
