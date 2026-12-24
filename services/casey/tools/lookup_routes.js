// lookup_routes — search the route catalog, judged for THIS user (Casey v2 S1,
// design §4.2–4.3). Reads lib/routeCatalog in-process: the catalog of the app
// serving this request. Key, portal and public rows are omitted — a staff
// JWT cannot call them at all (§8.1). S4a: the result carries `family_notes`
// — the firm's note for each family among the RETURNED rows (services/casey/
// notes.js, ctx.notes — read once per turn by the loop) — once at the top
// level, never per row: a 2,000-character note on 22 rows would be 44 KB
// (review S3). The key is absent when no returned family has a note.
'use strict';

const catalog = require('../../../lib/routeCatalog');
const { CAPABILITIES, can, routeAllowed } = require('../../../lib/capabilities');
const { isSuperuser } = require('../../../lib/auth.superuser');
const { isSendPath } = require('../../../lib/caseySensitivity');

const MAX = 40;
const CASEY_CLASSES = new Set(['staff', 'staff:can', 'su']);

// S15: how the words of `q` meet a path. Every word must match (a path has no spaces, so "send sms" used to find
// nothing). A word matches as a substring of the path; three words the paths do not spell are read for what they mean:
// "send" is also every outbound send (lib/caseySensitivity SEND_PATHS — POST /api/phone-lines/:id/sms has no "send" in
// it, and Casey told a user it could not text), "email" is also /mail, "text" is also sms / mms.
const MEANS = Object.freeze({
  send: (r) => isSendPath(r.path),
  email: (r) => /\/mail(\/|$)/.test(r.path),
  text: (r) => /\/(sms|mms)(\/|$)/.test(r.path),
});
function matches(row, words) {
  const p = row.path.toLowerCase();
  return words.every((w) => p.includes(w) || (Object.prototype.hasOwnProperty.call(MEANS, w) && MEANS[w](row)));
}

/** { allowed: true|false|null, reason } — may this identity call this row? null = depends on the request. */
function judge(row, auth) {
  if (!auth) return { allowed: false, reason: 'not signed in' };
  const key = auth.type === 'api_key';
  if (row.flags.includes('jwtOnly') && key) return { allowed: false, reason: 'needs a signed-in person, not a machine key' };
  // A SCOPED key reaches only the paths its route:/ scopes cover (jwtOrApiKey,
  // lib/capabilities.routeAllowed) — judged on the route pattern's prefix.
  if (key && auth.scopes != null && row.authClass !== 'staff:can' && !routeAllowed(auth, row.path)) return { allowed: false, reason: 'outside this key\'s route scopes' };
  if (row.authClass === 'su') {
    if (key) return { allowed: false, reason: 'superuser only; a machine key is never a superuser' };
    return isSuperuser(auth)
      ? { allowed: true, reason: row.elevation ? 'superuser; a live elevation (password prompt) is required at call time' : 'superuser (no elevation step on this route)' }
      : { allowed: false, reason: 'superuser only' };
  }
  if (row.authClass === 'staff:can') {
    if (row.can === 'dynamic') return { allowed: null, reason: 'the capability is chosen per request (the settings key or body scope)' };
    const held = Object.prototype.hasOwnProperty.call(CAPABILITIES, row.can) && can(auth, row.can);
    return held ? { allowed: true, reason: `holds ${row.can}` } : { allowed: false, reason: `needs ${row.can}` };
  }
  if (row.authClass === 'staff') return { allowed: true, reason: 'any staff identity' };
  return { allowed: false, reason: `${row.authClass} route — not reachable with a staff identity` };
}

module.exports = {
  name: 'lookup_routes',
  description: `Search the app's route catalog (every API route, its auth class, capability, sensitivity tier, whether it may be called/proposed) and learn whether the CURRENT user may call each one. Filters: q (words matched in the path, all of them; "send" also finds every route that sends a message), family (e.g. /api/cases), method. Returns up to ${MAX} rows; only staff-reachable routes (staff, staff:can, su). \`family_notes\` (when present) maps a returned route family to the firm's own guidance for it — follow it. Read the handler with read_source to learn its body and response.`,
  input_schema: {
    type: 'object',
    properties: {
      q: { type: 'string', maxLength: 120, description: 'Case-insensitive part of the path, e.g. "appt" or "/api/tasks"; several words must all match, e.g. "send sms".' },
      family: { type: 'string', maxLength: 120, description: 'Exact route family, e.g. "/api/contacts".' },
      method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], description: 'Only this method.' },
      limit: { type: 'integer', minimum: 1, maximum: MAX, description: `Max rows (default ${MAX}).` },
    },
    required: [],
  },
  untrusted: false,
  async run(ctx, input) {
    const cat = catalog.catalogFor(ctx.app);
    const words = String(input.q || '').toLowerCase().split(/\s+/).filter(Boolean);
    const limit = input.limit || MAX;
    const all = cat.rows.filter((r) => CASEY_CLASSES.has(r.authClass)
      && matches(r, words)
      && (!input.family || r.family === input.family)
      && (!input.method || r.method === input.method));
    const rows = all.slice(0, limit).map((r) => ({
      method: r.method, path: r.path, family: r.family,
      auth: r.authClass, capability: r.can, superuser_tool: r.suTool,
      tier: `T${r.tier}`, proposable: r.proposable, auto_get: r.autoGet,
      idempotent: !!r.idempotent, multipart: r.multipart,
      you: judge(r, ctx.auth),
    }));
    const fam = (ctx.notes && ctx.notes.families) || {};
    const familyNotes = {};
    for (const r of rows) if (fam[r.family] && !familyNotes[r.family]) familyNotes[r.family] = fam[r.family];
    return { count: all.length, returned: rows.length, truncated: all.length > rows.length, rows, ...(Object.keys(familyNotes).length ? { family_notes: familyNotes } : {}) };
  },
  judge,   // shared with api_write (S3b): the same verdict decides whether a step may go on a card for this user
};
