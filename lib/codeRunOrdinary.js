// lib/codeRunOrdinary.js
//
// The staff write routes a sealed code run may call WITHOUT asking its user
// first (snippet box S2c), as `METHOD /path/as/registered`, ONE ROUTE PER
// LINE so a change reads as one line in a diff.
//
// WHAT A LINE HERE CLAIMS. Someone read the route's handler and the service
// function it calls, and found that answering the request does none of:
//   (a) send a message (an email, a text, a notice, a task that notifies);
//       ONE EXCEPTION, by Fred's ruling 2026-12-27: the five staff task routes
//       (`/api/tasks` create, change, complete, reopen, transfer) are listed
//       although a task notifies its person, and POST returns the task's own
//       complete-or-cancel link. For a run, routes/api.tasks.js refuses a
//       request naming anyone who is not active staff (the service alone
//       takes any users row, a disabled one included);
//   (b) start, enrol, resume, replay or queue an automation;
//   (c) call an outside host, or make a link, page or file someone outside
//       can open;
//   (d) publish or change what people outside see (the portal, a public
//       page, a booking page, a form, the documents-needed page);
//   (e) change who or where later messages go (a contact's email, phone or
//       case link, a sender, a mailbox, a phone line, a stored login's host);
//   (f) change a firm setting.
// The whole list was read against that on 2026-12-27; a route read and found
// to do one of them, and every route the reader was not sure of, was taken
// out (it asks). The groups below say in a line why their routes stay.
//
// WHAT A LINE DOES NOT CLAIM — one thing stays on the list knowingly:
//   - a write that records a domain event (a case, contact, document or form
//     changed). The firm's own trigger rules may answer the event with an
//     automation; whom that reaches is the rule's choice.
// SAVING A DEFINITION (a workflow, sequence, trigger rule, hook, ingest rule,
// template, email design, e-sign template, report or shared value) is NOT on
// the list: those routes are the second list below, DEFINITIONS, and a run
// asks before each.
// ref/MCP_OAUTH_DESIGN.md §13.4 ("What stays ordinary") says the same.
//
// tests/codeRunConfirm.inventory.test.js sweeps the live route catalog
// against this list: it fails on a line here that names no live route or
// names one a rule already covers, and prints the routes that ask by default.
//
// THE DEFAULT IS TO ASK. lib/codeRunRules.js confirmFor reads listed() for
// every tagged request that is not a GET: a write route that is NOT on this
// list (and is in no rule) is confirm-class, kind `unlisted` — the person is
// shown the request and asked. So a new route needs no entry to be safe; it
// gets one, from someone who has read its handler against (a)–(f), to stop
// asking. Taking a line out makes that route ask. A request whose path holds
// a percent-escape is never matched to a line (confirmFor): Express matches
// routes on the path as sent, this list on the decoded one.
//
// No module state beyond the frozen list and the patterns compiled from it.

'use strict';

const ORDINARY = Object.freeze([
  // A person's own lists and marks, and staff-only bookkeeping: rows of our own tables, read by staff only.
  // Nothing is sent, started or shown outside.
  'POST /admin/db/saved-queries',
  'DELETE /admin/db/saved-queries/:id',
  'PUT /admin/db/saved-queries/:id',
  'POST /admin/db/schema/save-to-ref',
  'POST /admin/system-alerts/ack',
  'POST /admin/system-alerts/reopen',
  'POST /admin/system-alerts/resolve',
  'DELETE /api/admin/scratch/:ns/:k',
  'POST /api/comms-archive/media/:id/restrict',
  'POST /api/comms-archive/no-transcribe',
  'POST /api/comms-archive/search',
  'PUT /api/comms-eval/items/:id/review/:stage',
  'POST /api/entitlements',
  'DELETE /api/entitlements/:id',
  'POST /api/feature-requests/:id/vote',
  'POST /api/followups/:id(\\d+)/done',
  'POST /api/followups/:id(\\d+)/not-needed',
  'POST /api/followups/:id(\\d+)/restore',
  'POST /api/followups/:id(\\d+)/snooze',
  'POST /api/issue-reports/resolve',
  'POST /api/log',
  'PUT /api/log/:id/about',
  'POST /api/mail/image-senders',
  'DELETE /api/mail/image-senders/:address',
  'DELETE /api/mail/messages/:id/case-link',
  'POST /api/mail/messages/:id/case-link',
  'DELETE /api/mail/messages/:id/read',
  'POST /api/mail/messages/:id/read',
  'POST /api/mail/read',
  'DELETE /api/mail/send/scheduled/:id',
  'POST /api/mail/views',
  'DELETE /api/mail/views/:id',
  'PATCH /api/mail/views/:id',
  'DELETE /api/phone-lines/:id/conversations/:party/read',
  'POST /api/phone-lines/:id/conversations/:party/read',
  'POST /api/phone-lines/:id/read',
  'PATCH /api/phone-lines/admin/:id/mms-capable',
  'DELETE /api/phone-lines/all/conversations/:party/read',
  'POST /api/phone-lines/all/conversations/:party/read',
  'POST /api/phone-lines/all/read',
  'POST /api/videos/:id/reset-analytics',
  'POST /api/videos/views/:viewId/exclude',
  'POST /api/videos/views/:viewId/restore',

  // Case, contact, calendar and document records that no message is addressed by and no outside page shows.
  // Some record a domain event (see the header). The cancels only stop something.
  'POST /api/appts/:id/attended',
  'DELETE /api/assets/:id',
  'PATCH /api/assets/:id',
  'POST /api/calendar-types-admin',
  'DELETE /api/calendar-types-admin/:type_key',
  'PUT /api/calendar-types-admin/:type_key',
  'POST /api/calendar-types-admin/:type_key/adopt-unmapped',
  'POST /api/calendar-types-admin/:type_key/options',
  'DELETE /api/calendar-types-admin/options/:id',
  'PUT /api/calendar-types-admin/options/:id',
  'PATCH /api/cases/:id/docket',
  'DELETE /api/cases/:id/pipeline/requirements/:key/override',
  'POST /api/cases/:id/pipeline/requirements/:key/override',
  'POST /api/contact-addresses',
  'DELETE /api/contact-addresses/:id',
  'PATCH /api/contact-addresses/:id',
  'POST /api/contact-relations',
  'DELETE /api/contact-relations/:id',
  'PATCH /api/contact-relations/:id',
  'POST /api/contact-role-types',
  'PUT /api/contact-role-types/:code',
  'POST /api/contacts/:id/booking-link',
  'POST /api/contacts/:id/roles',
  'DELETE /api/contacts/:id/roles/:roleRowId',
  'PATCH /api/contacts/:id/roles/:roleRowId',
  'POST /api/court-review/dismiss',
  'PATCH /api/documents/:id',
  'DELETE /api/documents/:id/links',
  'POST /api/documents/:id/links',
  'POST /api/documents/relink/dismiss',
  'PATCH /api/events/:id(\\d+)/complete',
  'DELETE /api/forms/draft',
  'POST /api/forms/draft',
  'PATCH /api/forms/submissions/:id/link',
  'POST /api/forms/submit',
  'POST /api/leads/channel',
  // a staff task (Fred, 2026-12-27; the header's one exception): for a run the route lets it name active staff only
  'POST /api/tasks',
  'PATCH /api/tasks/:id(\\d+)',
  'PATCH /api/tasks/:id(\\d+)/complete',
  'PATCH /api/tasks/:id(\\d+)/delete',
  'PATCH /api/tasks/:id(\\d+)/reopen',
  'PATCH /api/tasks/:id(\\d+)/transfer',
  'POST /executions/:id/cancel',
  'DELETE /scheduled-jobs/:id',
  'POST /sequences/cancel',
  'POST /sequences/enrollments/:id/cancel',

  // Reads, renders and dry runs sent as a POST: text or rows come back to the caller; nothing is written beyond
  // a staff audit row, nothing is delivered, no outside host is called.
  'POST /api/campaigns/preview',
  'POST /api/compose-docs-message',
  'POST /api/consent/preview',
  'POST /api/documents/sync-diagnostics',
  'POST /api/email-ingest/rules/test-match',
  'POST /api/email-ingest/rules/test-transform',
  'POST /api/esign/resolve-prefills',
  'POST /api/esign/templates/:id/prefills',
  'POST /api/esign/templates/:id/preview',
  'POST /api/hooks/:id/test',
  'POST /api/hooks/test-transform',
  'POST /api/mail/attachments/preview',
  'POST /api/phone-ingest/rules/test-match',
  'POST /api/phone-ingest/rules/test-transform',
  'POST /api/portal-cards-admin/preview',
  'POST /api/reports/:id(\\d+)/run',
  'POST /api/reports/preview',
  'POST /api/triggers/test',
  'POST /api/triggers/test-draft',
  'POST /resolve',
]);

// SAVING A DEFINITION: asked about, under its own label (lib/codeRunRules.js confirmFor, kind `definition`).
// The save itself sends nothing, but what is saved acts later, on real events, and may reach outside then, so a
// run asks its user before each one (owner's ruling, 2026-12-27). Publishing a workflow or a sequence is here
// too: its option to move runs already in flight onto the new version changes what those runs do.
const DEFINITIONS = Object.freeze([
  'POST /api/campaigns/segments',
  'PATCH /api/campaigns/segments/:id',
  'PUT /api/campaigns/segments/:id',
  'POST /api/email-designs',
  'PATCH /api/email-designs/:id',
  'PUT /api/email-designs/:id',
  'DELETE /api/email-ingest/rule-actions/:id',
  'PUT /api/email-ingest/rule-actions/:id',
  'POST /api/email-ingest/rules',
  'DELETE /api/email-ingest/rules/:id',
  'PUT /api/email-ingest/rules/:id',
  'POST /api/email-ingest/rules/:id/actions',
  'POST /api/email-ingest/rules/:id/duplicate',
  'POST /api/email-ingest/suppressions',
  'DELETE /api/email-ingest/suppressions/:id',
  'PUT /api/email-ingest/suppressions/:id',
  'POST /api/esign/templates',
  'PUT /api/esign/templates/:id',
  'POST /api/esign/templates/:id/deactivate',
  'POST /api/esign/templates/:id/pdf',
  'POST /api/form-templates',
  'DELETE /api/form-templates/:id',
  'POST /api/form-templates/:id/versions/:versionId/restore',
  'POST /api/hooks',
  'POST /api/hooks/:hookId/targets',
  'DELETE /api/hooks/:id',
  'PUT /api/hooks/:id',
  'POST /api/hooks/:id/capture/start',
  'POST /api/hooks/:id/capture/stop',
  'POST /api/hooks/:id/duplicate',
  'DELETE /api/hooks/targets/:id',
  'PUT /api/hooks/targets/:id',
  'DELETE /api/phone-ingest/rule-actions/:id',
  'PUT /api/phone-ingest/rule-actions/:id',
  'POST /api/phone-ingest/rules',
  'DELETE /api/phone-ingest/rules/:id',
  'PUT /api/phone-ingest/rules/:id',
  'POST /api/phone-ingest/rules/:id/actions',
  'POST /api/phone-ingest/rules/:id/duplicate',
  'POST /api/phone-ingest/suppressions',
  'DELETE /api/phone-ingest/suppressions/:id',
  'PUT /api/phone-ingest/suppressions/:id',
  'POST /api/reports',
  'DELETE /api/reports/:id(\\d+)',
  'PUT /api/reports/:id(\\d+)',
  'POST /api/reports/:id(\\d+)/lock',
  'POST /api/reports/:id(\\d+)/versions/:v(\\d+)/restore',
  'POST /api/sequence-types',
  'DELETE /api/sequence-types/:type',
  'PUT /api/sequence-types/:type',
  'POST /api/shared',
  'DELETE /api/shared/:ns',
  'PATCH /api/shared/:ns',
  'DELETE /api/shared/:ns/:k',
  'PUT /api/shared/:ns/:k',
  'DELETE /api/tools/:id/versions/:vid',
  'POST /api/triggers/rules',
  'DELETE /api/triggers/rules/:id',
  'PUT /api/triggers/rules/:id',
  'POST /sequences/templates',
  'DELETE /sequences/templates/:id',
  'PUT /sequences/templates/:id',
  'POST /sequences/templates/:id/capture/start',
  'POST /sequences/templates/:id/capture/stop',
  'POST /sequences/templates/:id/discard-draft',
  'POST /sequences/templates/:id/duplicate',
  'POST /sequences/templates/:id/steps',
  'DELETE /sequences/templates/:id/steps/:stepNumber',
  'PATCH /sequences/templates/:id/steps/:stepNumber',
  'PUT /sequences/templates/:id/steps/:stepNumber',
  'PATCH /sequences/templates/:id/steps/reorder',
  'POST /workflows',
  'DELETE /workflows/:id',
  'PUT /workflows/:id',
  'POST /workflows/:id/capture/start',
  'POST /workflows/:id/capture/stop',
  'POST /workflows/:id/discard-draft',
  'POST /workflows/:id/duplicate',
  'POST /workflows/:id/steps',
  'DELETE /workflows/:id/steps/:stepNumber',
  'PATCH /workflows/:id/steps/:stepNumber',
  'PUT /workflows/:id/steps/:stepNumber',
  'PATCH /workflows/:id/steps/reorder',
  'POST /workflows/bulk',
  'POST /sequences/templates/:id/publish',
  'POST /workflows/:id/publish',
]);


// `METHOD /a/:id(\d+)/b` -> /^METHOD \/a\/[^/]+\/b$/ over the lower-cased, normalised path
// (lib/codeRunRules.js normalisePath). Anchored, one segment per parameter, no nested repeat.
function patternOf(route) {
  const at = route.indexOf(' ');
  const method = route.slice(0, at);
  const segs = route.slice(at + 1).replace(/\([^)]*\)/g, '').split('/').map((s) => (
    s.startsWith(':') ? '[^/]+' : s.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  ));
  return new RegExp(`^${method} ${segs.join('\\/')}$`);
}
const PATTERNS = Object.freeze(ORDINARY.map(patternOf));
const DEFINITION_PATTERNS = Object.freeze(DEFINITIONS.map(patternOf));

/** listed('POST', '/normalised/path') -> is this a route on the list above. */
function listed(method, path) {
  if (typeof method !== 'string' || typeof path !== 'string') return false;
  const key = `${method.toUpperCase()} ${path}`;
  return PATTERNS.some((re) => re.test(key));
}

/** definition('PUT', '/normalised/path') -> is this a route that saves a definition (asked about, with its own label). */
function definition(method, path) {
  if (typeof method !== 'string' || typeof path !== 'string') return false;
  const key = `${method.toUpperCase()} ${path}`;
  return DEFINITION_PATTERNS.some((re) => re.test(key));
}

module.exports = { ORDINARY, DEFINITIONS, listed, definition };
