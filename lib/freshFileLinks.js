// lib/freshFileLinks.js
//
/**
 * A step that files a document hands out a temporary download link
 * (`temp_link`, ~4 hours at Dropbox), and a later send_email attaches it. When
 * the run waits in between (a delay, the firm closed, the night) the link is
 * dead by then and the mailer refuses the whole email: a questionnaire held
 * over Shabbos, 2026-12-25. So a link older than FRESH_S is replaced, as the
 * email goes, with a new one to the same file.
 *
 * Which file is taken only from the recorded output of this execution's own
 * filing steps (FILERS, and the app's file-a-submission route), never from its
 * variables: those also hold what an outsider typed in a form, and a made-up
 * { temp_link, path } there would fetch any file the firm has.
 */
'use strict';

const FRESH_S = 3 * 3600;
const DEAD_S = 4 * 3600;
const FILERS = new Set(['document_generate_from_template', 'render_submission_pdf']);
const FILE_ROUTE = /^\/api\/forms\/submissions\/\d+\/pdf\/file$/;

const parse = (v) => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };

function isFiler(type, config) {
  if (type === 'internal_function') return FILERS.has(config && config.function_name);
  if (type !== 'webhook') return false;
  try {
    const { cfg, publicUrl } = require('./firmConfig');   // lazy require (convention)
    const url = new URL(config.url);
    return FILE_ROUTE.test(url.pathname) && [cfg('app_url'), publicUrl()].filter(Boolean).some((u) => new URL(u).origin === url.origin);
  } catch { return false; }
}

async function newLink(db, file) {
  const sources = require('../services/documentSourceService');   // lazy require (convention)
  const opts = file.credential_id != null ? { credentialId: file.credential_id } : {};
  if (file.document_id != null) {   // by its id: staff may have moved or renamed it meanwhile
    const [[doc]] = await db.query('SELECT source, external_id FROM documents WHERE id = ?', [file.document_id]);
    if (doc) return (await sources.get(doc.source).tempViewUrl(db, doc.external_id, opts)).url;
  }
  return (await sources.get(sources.configured()).tempViewUrl(db, file.path, opts)).url;
}

/**
 * @param {*} attachments  a resolved attachment_urls (string | object | array)
 * @returns {Promise<*>}   the same shape, its stale links replaced
 * @throws when a dead link cannot be replaced (the step's error policy decides)
 */
async function refresh(db, executionId, attachments) {
  const list = Array.isArray(attachments) ? attachments : [attachments];
  const urlOf = (a) => (a && typeof a === 'object' ? a.url : a);
  if (executionId == null || !list.some((a) => /^https?:/i.test(String(urlOf(a) || '')))) return attachments;

  const [rows] = await db.query(
    `SELECT h.output_data, h.resolved_config, s.type, TIMESTAMPDIFF(SECOND, h.executed_at, NOW()) AS age
       FROM workflow_execution_steps h
       JOIN workflow_steps s ON s.id = h.step_id
      WHERE h.workflow_execution_id = ? AND h.status = 'success'
        AND h.executed_at <= NOW() - INTERVAL ? SECOND
        AND h.output_data LIKE '%temp_link%'`,
    [executionId, FRESH_S]);

  const files = new Map();
  for (const row of rows) {
    if (!isFiler(row.type, parse(row.resolved_config))) continue;
    const out = parse(row.output_data);
    const file = out && (out.temp_link ? out : out.output);
    if (file && file.temp_link && (file.document_id != null || file.path)) files.set(file.temp_link, { ...file, age: Number(row.age) });
  }

  const fresh = [];
  for (const a of list) {
    const file = files.get(urlOf(a));
    if (!file) { fresh.push(a); continue; }
    try {
      const url = await newLink(db, file);
      console.log(`[freshFileLinks] execution ${executionId}: a new link for "${file.file_name || file.path}" (the old one was ${Math.round(file.age / 3600)} h old)`);
      fresh.push(a && typeof a === 'object' ? { ...a, url } : url);
    } catch (err) {
      if (file.age >= DEAD_S) {
        // The code says no email left, whatever the words ("timed out"): a held call may try again.
        throw Object.assign(new Error(`the attachment "${file.file_name || file.path}" could not be fetched again: ${err.message}`), { code: 'attachment_link_dead' });
      }
      fresh.push(a);   // the old link still works for a while
    }
  }
  return Array.isArray(attachments) ? fresh : fresh[0];
}

module.exports = { refresh, FRESH_S, DEAD_S };
