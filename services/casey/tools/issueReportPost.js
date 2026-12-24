// issueReportPost — the ONE POST to the real report route that both Casey-filed
// report kinds make (flag_for_review: kind casey, S4b; message_it: kind
// from_casey, S7). Over loopback AS THE USER — the caller's Authorization
// forwarded, `x-casey-via`, the client IP (api_get's pattern) — so the rate
// limit, the attribution, the IT email and the Support Inbox are the same code
// as the page's Help & Support button (routes/api.issueReports.js). Each tool
// owns its body, its error code and its timeout wording; this file owns the
// request. A 201 with an id is the only success.
// The call says whose it is (tenancy T8c): lib/loopbackTenant.js
// headersFor() with the ctx's tenant; a ctx with no registry tenant sends neither header.
'use strict';

const { ToolError } = require('./index_error');
const loopbackTenant = require('../../../lib/loopbackTenant');

const TIMEOUT_MS = 10000;

/**
 * POST /api/issue-reports with `body` (the route's shape: kind, note, page_url, context).
 * → { id, emailed }. Throws ToolError: TIMEOUT (`timeoutMessage`), FETCH_FAILED, or `failCode` naming the status.
 */
async function postReport(ctx, body, { failCode, timeoutMessage }) {
  const h = ctx.headers || {};
  const headers = {
    authorization: h.authorization, accept: 'application/json', 'content-type': 'application/json', 'accept-encoding': 'identity',
    'user-agent': h['user-agent'] || 'casey', 'x-casey-via': String(ctx.via || 'casey'),
  };
  const xff = h['x-forwarded-for'] || ctx.ip;
  if (xff) headers['x-forwarded-for'] = String(xff);
  Object.assign(headers, loopbackTenant.headersFor(ctx.tenant));   // T8c: whose call this is — nothing when ctx names no registry tenant
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ctx.timeoutMs || TIMEOUT_MS);
  let res, json;
  try {
    try {
      res = await (ctx.fetch || fetch)(`http://127.0.0.1:${ctx.port}/api/issue-reports`, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual', signal: ac.signal });
    } catch (e) {
      throw new ToolError(ac.signal.aborted ? 'TIMEOUT' : 'FETCH_FAILED', ac.signal.aborted ? timeoutMessage : String(e && e.message || e));
    }
    const text = await res.text();
    try { json = JSON.parse(text); } catch (_) { json = null; }
  } finally { clearTimeout(timer); }
  if (res.status !== 201 || !json || !json.id) throw new ToolError(failCode, `the report route answered ${res.status}: ${(json && (json.error || json.message)) || 'no detail'}`, { status: res.status });
  return { id: Number(json.id), emailed: !!json.emailed };
}

/**
 * One filing per turn PER TOOL (`key` is the tool's own holder): `ctx.turn[key]` holds the first call's promise
 * (reserved SYNCHRONOUSLY — a round's tool calls run in parallel); a second call waits
 * on it and gets the first report's id back, filing nothing. → { first: id } when this
 * call is the second one, { settle } when it is the first (resolve / reject it), or null
 * without a turn (the SU test route's dry run is the caller's). The caller settles it in EVERY path once it
 * holds the claim — a check that can throw (NO_AUTH) runs BEFORE claiming, or a parallel sibling waits forever.
 */
async function claimTurn(ctx, key, failCode, failMessage) {
  if (!ctx.turn) return null;
  if (ctx.turn[key]) {
    let first = null;
    try { first = await ctx.turn[key]; } catch (_) { /* the first failed: say so below */ }
    if (first) return { first };
    throw new ToolError(failCode, failMessage);
  }
  let settle; const pending = new Promise((res, rej) => { settle = { res, rej }; });
  ctx.turn[key] = pending; pending.catch(() => {});
  return { settle };
}

module.exports = { postReport, claimTurn, TIMEOUT_MS };
