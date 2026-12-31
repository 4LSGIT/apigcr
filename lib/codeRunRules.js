// lib/codeRunRules.js
//
// What a SEALED code run may never call (snippet box S1).
//
// A sealed run (public/js/ycSealedBox.js) reaches this server only through the
// shell's apiSend, and every request it makes carries the header named HEADER
// with its run id. lib/codeRunGate.js reads the header before any route runs
// and asks this module two questions about the path Express will dispatch on:
//   normalisePath(raw)  -> the path in one spelling, or a refusal
//   judge(method, raw)  -> may a tagged request go on to the route at all
//
// The list is this module's OWN: shorter than Casey's NEVER_PROPOSABLE
// (lib/caseySensitivity.js) and a different question. What is here:
//   - what would let a run act as somebody else or hold a credential: signing
//     in, the user's own password and profile, the step-up itself, View-as,
//     the AI-app connector, opening or finishing code runs and reading,
//     discarding or starting a snippet an AI connection filed (all of
//     /api/code-box), the message drafts an AI connection filed (all of
//     /api/mcp-drafts: they are opened and sent by the person, in their
//     own view), the list of what a person's AI connections filed for them
//     with that person's own notice and flag (all of /api/ai-inbox), and
//     every route
//     that makes a key, a token or a login secret, or hands one back;
//   - the routes whose REQUEST names an address that is then fetched during
//     that request (rule `outside-call`): the workflow step tester, the API
//     tester, a send that takes an attachment by address, the
//     fetch-this-address helpers, and Casey (her own reads of this app carry
//     no run tag, and she can look things up on the web).
// What is NOT here, so that nobody reads more into the list than it does: a
// run may call every other route its user may call (a few only after its user
// has confirmed the request: the CONFIRM rules flagged `ask`, below). The
// routes that save hooks, workflows, triggers and other definitions, which
// act on their own afterwards and may reach outside then, are called with no
// question. The other step-up tools are also not here: a tagged
// call's step-up is honoured only when the password was confirmed after that
// run was opened (lib/codeRunGate.js), so each run that reaches one makes the
// shell ask its user once.
//
// A SECOND list, CONFIRM (snippet box S2c): what a request IS. Each rule gives
// a route a KIND and a plain-words label: a message sent, an automation
// started, a link or access handed out, something kept at an outside
// service changed there, something people outside see changed, or where
// later messages go changed (a contact's address, a sender, a stored login's
// host, a firm setting). Two more kinds come from lib/codeRunOrdinary.js:
// `definition` (a route that saves an automation, template, rule or report)
// and `unlisted` (a route that is not a GET and is in no rule and on neither
// list there). kindOf() answers with the kind.
//
// WHO IS ASKED: only a request whose rule carries `ask: true` (Fred,
// 2026-12-27: ask only before "an outside call to an endpoint that the
// script determines"). That is a request which itself sends or delivers to
// an address, a number or a host that the REQUEST names: an email, a text,
// an action link, a signature request, a calendar invitation, a scheduled
// job. Three more are asked by the owner's ruling as stated exceptions,
// although the request names no destination: a bulk send started or
// resumed, the database console, and a stored login, mailbox or phone line
// re-pointed (rare, and the damage is large). A fourth is asked without being one of the owner's three (tenancy E1, the
// stricter default until the owner rules): one system alert's text sent to the platform operator — a firm's own records
// leave the firm. Such a request goes on only with a single-use token the shell minted
// for exactly that request after its user said yes (lib/codeRunGate.js,
// lib/codeRunConfirm.js). Every other request goes on with no question,
// as a route of the read list does — among them cancelling a client's
// appointment, starting an automation,
// making a public link or page, changing a file at Dropbox, a firm setting,
// or a contact's address. What
// bounds those is the runner's own permissions and password step-ups, the
// never list above, the run's limits, the audit row of every call and
// Casey's read of the code (ref/MCP_OAUTH_DESIGN.md §13.4). The kinds are
// kept, and tested, so the record of what each route is stays; adding or
// removing a question is the flag on one rule.
//
// So classify() puts a staff route in one of three classes — never, confirm
// (asked), ordinary (not asked; it carries the kind when the route has one)
// — and tests/codeRunConfirm.inventory.test.js sweeps the live route catalog:
// it pins every listed route's kind and the exact list of asked routes, and
// fails on a route classified twice. A new write route is `unlisted` and not
// asked about, and FAILS that test (its literal list of the unlisted routes)
// until someone who has read its handler gives it a rule here, a line in
// lib/codeRunOrdinary.js, or its line in that list. GET
// routes have no kind unless a rule names them.
// The order is never, then CONFIRM, then the definitions list, then the read
// list: a CONFIRM rule wins over a line of either. And the read list is
// consulted only for a path sent with no percent-escape in it (judge() says
// so: `plain`): Express matches a route on the path as sent, the list is
// matched on the decoded one, so `/api/x/%61ll/read` would be read here as
// the literal line `/api/x/all/read` while Express dispatched it to
// `/api/x/:id/read`. Such a request is kind `unlisted`. RULES and CONFIRM stay
// on the decoded path: reading more spellings as a refused or asked-about
// route errs the safe way.
//
// A path that cannot be put in one spelling is refused, never guessed at.
// Rules are matched on the decoded, lower-cased path with trailing slashes
// removed: Express matches route literals case-blind with an optional trailing
// slash, so every spelling it would dispatch to a listed route reads the same
// here. Pinned by the table in tests/codeRunRules.test.js.

'use strict';

const ordinary = require('./codeRunOrdinary');

const HEADER = 'x-yc-code-run';
const CONFIRM_HEADER = 'x-yc-code-confirm';
const PATH_MAX = 2048;
const METHODS = Object.freeze(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

// name: what the 403 names. re: tested against `METHOD /normalised/path`.
const RULES = Object.freeze([
  { name: 'sign-in', re: /^\S+ \/auth(\/|$)/ },                 // login links, password reset, token validate, the OAuth callback
  { name: 'sign-in', re: /^\S+ \/login$/ },
  { name: 'own-account', re: /^\S+ \/api\/auth(\/|$)/ },        // own password, profile, recovery address
  { name: 'step-up', re: /^\S+ \/admin\/elevate$/ },            // the password prompt is the user's, never the run's
  { name: 'view-as', re: /^\S+ \/api\/impersonation(\/|$)/ },
  { name: 'ai-connector', re: /^\S+ \/oauth(\/|$)/ },
  { name: 'ai-connector', re: /^\S+ \/api\/mcp-oauth(\/|$)/ },
  { name: 'ai-connector', re: /^\S+ \/\.well-known(\/|$)/ },
  { name: 'code-runs', re: /^\S+ \/api\/code-box(\/|$)/ },      // a run cannot open or finish runs, nor read, discard or start a filed snippet
  { name: 'code-runs', re: /^\S+ \/code-box(\/|$)/ },
  { name: 'message-drafts', re: /^\S+ \/api\/mcp-drafts(\/|$)/ },  // a run cannot read, discard or mark as sent a message draft an AI connection filed
  { name: 'ai-inbox', re: /^\S+ \/api\/ai-inbox(\/|$)/ },          // a run cannot list what AI connections filed for its person, nor mark an item noticed or flag one for them
  { name: 'keys', re: /^\S+ \/api\/readonly-keys(\/|$)/ },      // session keys: mint, renew, approve
  { name: 'keys', re: /^\S+ \/api\/api-keys(\/|$)/ },           // machine keys: mint, rotate
  { name: 'logins', re: /^\S+ \/api\/admin\/users(\/|$)/ },     // makes a login, sets another person's password, grants roles
  { name: 'secrets', re: /^\S+ \/api\/(email-)?credentials\/[^/]+\/(reveal|authorize|refresh)$/ }, // a stored secret in the clear; a provider token minted
  { name: 'secrets', re: /^\S+ \/api\/mailboxes\/[^/]+\/provider-(login|password)$/ },             // a mailbox login made or its password set
  { name: 'mail-host', re: /^\S+ \/api\/mailboxes\/[^/]+\/provider-(stop-receiving|receive)$/ }, // what arrives at the mail host: stopped, client mail is lost
  { name: 'secrets', re: /^\S+ \/api\/mail-provider\/domains\/[^/]+\/mailboxes\/[^/]+\/add$/ }, // a login made at the mail host
  { name: 'secrets', re: /^\S+ \/api\/mail-provider\/mailboxes$/ },                          // a mailbox made there, its password in the body
  { name: 'secrets', re: /^\S+ \/clio-code$/ },                 // a live second-factor code
  { name: 'links', re: /^POST \/api\/cta$/ },                   // mints an action link token
  // The request itself names an address that is fetched while it is answered.
  { name: 'outside-call', re: /^\S+ \/workflows\/test-step$/ },  // runs a step given in the body
  { name: 'outside-call', re: /^\S+ \/admin\/api-tester(\/|$)/ },
  { name: 'outside-call', re: /^\S+ \/internal\/(mms|email|email-test)\/send$/ },   // an attachment taken by address
  { name: 'outside-call', re: /^\S+ \/api\/campaigns\/test-send$/ },                // the same
  { name: 'outside-call', re: /^\S+ \/api\/pdf\/parse$/ },
  { name: 'outside-call', re: /^\S+ \/api\/esign\/inline-images$/ },
  { name: 'outside-call', re: /^\S+ \/api\/dropbox\/save-url$/ },                   // fetched by the storage provider
  { name: 'outside-call', re: /^\S+ \/api\/ai\/file$/ },                            // fetched by the AI provider
  { name: 'outside-call', re: /^\S+ \/api\/court\/free-look$/ },                     // fetches the court address given (and spends a one-time look)
  { name: 'outside-call', re: /^\S+ \/api\/casey(\/|$)/ },                           // Casey reads this app on her own, untagged, and can look things up on the web
]);

// What a tagged request is, route by route. kind: the group. ask: true on the
// rules whose request is called only with the user's confirmation of that
// very request (the note under the list says which). label: completes the sentence "It asks to …" in the shell's dialog
// when the rule is asked about — plain words, ours, never built from the request. re: as RULES, tested against `METHOD /normalised/path`
// (lower-cased; one path segment is [^/]+; every pattern is anchored and has
// no nested repeat). Judged only AFTER no RULES entry matched.
const L = Object.freeze({
  email: 'send an email',
  text: 'send a text message',
  notify: 'send a message to IT or the people who run YisraCase',
  alertOut: 'send the text of one of this firm\'s system alerts to the people who run YisraCase',
  task: 'make a task or a flag from a follow up item, or send the follow up report, which can email or text staff',
  appt: 'book, cancel, move or change an appointment, which can notify the client',
  event: 'create or change a calendar event, which can notify the people it names',
  court: 'apply a court notice, which can book an appointment and notify people',
  start: 'start an automation, which can send messages',
  job: 'create or change a scheduled job, which can send to an address or number it names',
  jobOn: 'switch a scheduled job on or off',
  cta: 'send an action link by email or text',
  invite: 'create or change a calendar event, which can invite the people it names',
  runner: 'run the queued jobs now, which can send messages',
  campaign: 'start or resume a bulk send',
  campaignNew: 'start a bulk send, which can fetch an attachment from an address it names',
  sql: 'run SQL in the database console',
  esign: 'send a document for signature, or message its signer',
  link: 'create a link to a file or folder that works for anyone who has it',
  outside: 'add, change, move or delete something kept at an outside service such as Dropbox or Google',
  fileOut: 'file a document in an outside folder such as Dropbox, which can make a folder link that works for anyone who has it',
  intakeCase: 'open a case from an intake, which makes its outside folder and a link to it that works for anyone who has it',
  portal: 'give a client access to the portal',
  publish: 'publish or change something people outside can see, such as a page, form, video, link or card',
  recipient: "change a contact's email, phone or case link, which changes who later messages go to",
  sender: 'change where a stored login, mailbox or phone line points, which can send its password or its messages somewhere else',
  settings: 'change a firm setting, which can change where messages go',
  definition: 'save, change or publish an automation, template, rule or report, which can send messages or act later on its own',
  unlisted: 'make a change that nobody has yet marked as staying inside YisraCase',
});
const CONFIRM = Object.freeze([
  // (a) a message leaves
  { kind: 'send', label: L.email, ask: true, re: /^POST \/api\/mail\/send(\/schedule)?$/ },          // To, Cc and Bcc are addresses in the body
  { kind: 'send', label: L.email, re: /^POST \/api\/mail\/attachments\/notice$/ },                    // to the stored reviewer: not asked
  { kind: 'send', label: L.email, ask: true, re: /^POST \/api\/email-credentials\/[^/]+\/test$/ },    // body.to
  { kind: 'send', label: L.cta, ask: true, re: /^POST \/api\/cta\/[^/]+\/send$/ },                    // body.to: an address or a number
  { kind: 'send', label: L.text, ask: true, re: /^POST \/api\/phone-lines\/[^/]+\/sms$/ },            // body.to
  { kind: 'send', label: L.text, ask: true, re: /^POST \/api\/phone-lines\/admin\/[^/]+\/test-sms$/ },   // body.to
  { kind: 'send', label: L.text, ask: true, re: /^POST \/internal\/sms\/send$/ },                      // body.to
  { kind: 'notify', label: L.notify, re: /^POST \/api\/feature-requests$/ },
  { kind: 'notify', label: L.notify, re: /^PATCH \/api\/feature-requests\/[^/]+$/ },         // emails the person who asked
  { kind: 'notify', label: L.notify, re: /^POST \/api\/feature-requests\/[^/]+\/comments$/ },
  { kind: 'notify', label: L.notify, re: /^POST \/api\/issue-reports$/ },
  { kind: 'notify', label: L.notify, re: /^POST \/api\/issue-reports\/[^/]+\/respond$/ },
  { kind: 'notify', label: L.alertOut, ask: true, re: /^POST \/admin\/system-alerts\/[^/]+\/send-to-operator$/ },   // one alert's text leaves the firm for the platform operator: asked although the request names no destination (tenancy E1)
  // (e) a task whose making or hand-over emails or texts its person
  // A staff task itself (POST /api/tasks, its PATCHes) is on the read list of lib/codeRunOrdinary.js (Fred, 2026-12-27): a
  // read-level connection makes one with no question, and for a run routes/api.tasks.js lets it name active staff only.
  { kind: 'task', label: L.task, re: /^POST \/api\/followups\/[^/]+\/(task|flag)$/ },
  { kind: 'task', label: L.task, re: /^POST \/api\/followups\/report$/ },
  // an appointment or event: the confirmation, the reminder sequence, the invitation
  { kind: 'appointment', label: L.appt, re: /^POST \/api\/appts$/ },
  { kind: 'appointment', label: L.appt, re: /^POST \/api\/appts\/(cancel|reschedule)$/ },
  { kind: 'appointment', label: L.appt, re: /^POST \/api\/appts\/[^/]+\/no-show$/ },
  { kind: 'appointment', label: L.appt, re: /^PATCH \/api\/appts\/[^/]+$/ },                         // its time, client and status by another door
  { kind: 'event', label: L.event, re: /^POST \/api\/events(\/batch)?$/ },
  { kind: 'event', label: L.event, re: /^PATCH \/api\/events\/[^/]+$/ },
  { kind: 'event', label: L.invite, ask: true, re: /^POST \/api\/gcal\/events$/ },                     // body.attendees with sendUpdates: the calendar host invites them
  { kind: 'event', label: L.invite, ask: true, re: /^PATCH \/api\/gcal\/events\/[^/]+$/ },            // the same
  { kind: 'event', label: L.event, re: /^DELETE \/api\/gcal\/events\/[^/]+$/ },                       // names nobody: the event's stored guests
  { kind: 'event', label: L.event, re: /^PATCH \/api\/events\/[^/]+\/cancel$/ },                  // takes it off the outside calendar too
  { kind: 'court', label: L.court, re: /^POST \/api\/court-review\/(approve|force-apply|rerun|reextract|adopt-rerun)$/ },
  { kind: 'court', label: L.court, re: /^POST \/api\/court-preview\/run$/ },
  // (b) an automation is started, enrolled, replayed or queued
  { kind: 'start', label: L.start, re: /^POST \/workflows\/[^/]+\/start$/ },
  { kind: 'start', label: L.start, re: /^POST \/executions\/[^/]+\/resume$/ },
  { kind: 'start', label: L.start, re: /^POST \/sequences\/enroll$/ },
  { kind: 'start', label: L.start, re: /^POST \/sequences\/enrollments\/[^/]+\/(fire-next|recover)$/ },
  { kind: 'start', label: L.start, re: /^POST \/internal\/sequence\/enroll$/ },
  { kind: 'start', label: L.start, re: /^POST \/internal\/hook-replay$/ },
  { kind: 'start', label: L.start, re: /^POST \/api\/hooks\/[^/]+\/live-test$/ },
  { kind: 'start', label: L.start, re: /^POST \/api\/triggers\/replay$/ },
  { kind: 'start', label: L.start, re: /^POST \/api\/leads\/reenter$/ },
  { kind: 'start', label: L.start, re: /^POST \/api\/esign\/[^/]+\/satisfied-external$/ },   // fires the request's completion automation
  { kind: 'start', label: L.start, re: /^POST \/api\/forms\/submissions\/submit-draft$/ },    // starts the form's on-submit workflows
  { kind: 'job', label: L.job, ask: true, re: /^POST \/scheduled-jobs$/ },                              // its data names a webhook address or a send's recipient; one due now is handed to the runner here
  { kind: 'job', label: L.job, ask: true, re: /^PATCH \/scheduled-jobs\/[^/]+$/ },                     // the same data, changed
  { kind: 'job', label: L.jobOn, re: /^PATCH \/scheduled-jobs\/[^/]+\/active$/ },                     // names nothing: the stored job
  { kind: 'runner', label: L.runner, re: /^\S+ \/process-jobs$/ },                              // router.all: a GET runs them too
  { kind: 'runner', label: L.runner, re: /^POST \/process-(job|domain-event|hook-execution)\/[^/]+$/ },
  { kind: 'runner', label: L.runner, re: /^\S+ \/mailbox-ingest$/ },                            // router.all: reads the mailboxes and runs their rules
  { kind: 'campaign', label: L.campaignNew, ask: true, re: /^POST \/api\/campaigns$/ },             // body.attachmentUrl: an address its send jobs fetch (or hand to the phone provider), rung at once when due
  { kind: 'campaign', label: L.campaign, ask: true, re: /^PATCH \/api\/campaigns\/[^/]+$/ },
  { kind: 'campaign', label: L.campaign, ask: true, re: /^POST \/api\/campaigns\/transports\/[^/]+\/release$/ },
  { kind: 'sql', label: L.sql, ask: true, re: /^POST \/admin\/db\/(query|batch)$/ },                       // a statement can queue a job, or read what a link is made of
  // (d) e-signature
  { kind: 'esign', label: L.esign, ask: true, re: /^POST \/api\/esign\/send(-from-template)?$/ },      // body.recipients: each signer's email
  { kind: 'esign', label: L.esign, ask: true, re: /^POST \/api\/esign\/[^/]+\/resend$/ },             // body.recipients again
  { kind: 'esign', label: L.esign, re: /^POST \/api\/esign\/[^/]+\/(remind|recall)$/ },               // the stored signer
  // (c) a link or access for someone outside
  { kind: 'link', label: L.link, re: /^POST \/api\/documents\/[^/]+\/share$/ },
  { kind: 'link', label: L.link, re: /^POST \/api\/documents\/upload-link$/ },
  { kind: 'link', label: L.link, re: /^POST \/api\/dropbox\/(shared-link|upload-link|create-folder)$/ },   // create-folder: with its share option
  { kind: 'link', label: L.link, re: /^POST \/internal\/dropbox\/create-folder$/ },           // a case folder, always with its link
  { kind: 'link', label: L.link, re: /^POST \/api\/documents\/relink$/ },
  { kind: 'link', label: L.intakeCase, re: /^POST \/api\/intake\/case$/ },                      // a new case's folder is made with its link, not awaited; above the recipient rule on purpose
  // something the firm keeps at an outside service is added, changed, moved or deleted THERE while the request is answered
  { kind: 'outside', label: L.outside, re: /^POST \/api\/dropbox\/(move|rename|delete|upload)$/ },
  { kind: 'outside', label: L.fileOut, re: /^POST \/api\/documents\/generate$/ },                  // files the new document in the case's folder, making the folder and its link when the case has none
  { kind: 'outside', label: L.fileOut, re: /^POST \/api\/forms\/submissions\/[^/]+\/pdf\/file$/ },   // the same, a submission's PDF
  { kind: 'outside', label: L.fileOut, re: /^POST \/api\/mail\/messages\/[^/]+\/attachments\/file$/ },   // files or re-files a message's attachments there, and always asks the host for the folder's link
  { kind: 'outside', label: L.outside, re: /^POST \/api\/gcontacts\/(push\/[^/]+|sync-pending|ensure-group)$/ },   // writes contacts, or a contact group, to Google
  { kind: 'outside', label: L.outside, re: /^POST \/api\/comms-archive\/media\/[^/]+\/purge$/ },    // deletes the recording in the bucket and at the transcription vendor
  { kind: 'portal', label: L.portal, re: /^PUT \/api\/portal-access-admin\/contacts\/[^/]+$/ },
  { kind: 'publish', label: L.publish, re: /^POST \/api\/redirects$/ },
  { kind: 'publish', label: L.publish, re: /^PUT \/api\/redirects\/[^/]+$/ },
  { kind: 'publish', label: L.publish, re: /^POST \/api\/pages$/ },
  { kind: 'publish', label: L.publish, re: /^PATCH \/api\/pages\/[^/]+$/ },
  { kind: 'publish', label: L.publish, re: /^POST \/api\/portal-cards-admin\/cards$/ },
  { kind: 'publish', label: L.publish, re: /^PUT \/api\/portal-cards-admin\/cards\/[^/]+$/ },
  { kind: 'publish', label: L.publish, re: /^POST \/api\/booking-views$/ },                          // a public booking page
  { kind: 'publish', label: L.publish, re: /^PATCH \/api\/booking-views\/[^/]+$/ },
  { kind: 'publish', label: L.publish, re: /^POST \/api\/form-templates\/[^/]+\/(publish|visibility)$/ },   // a form the portal or the public can open
  { kind: 'publish', label: L.publish, re: /^POST \/api\/videos$/ },                                 // a public video page
  { kind: 'publish', label: L.publish, re: /^PATCH \/api\/videos\/[^/]+$/ },
  { kind: 'publish', label: L.publish, re: /^POST \/api\/host-routes$/ },                            // an address on one of the firm's public hosts
  { kind: 'publish', label: L.publish, re: /^PATCH \/api\/host-routes\/[^/]+$/ },
  { kind: 'publish', label: L.publish, re: /^POST \/api\/brands$/ },                                 // a public face: its name, address, phone and sender
  { kind: 'publish', label: L.publish, re: /^PATCH \/api\/brands\/[^/]+$/ },
  { kind: 'publish', label: L.publish, re: /^PATCH \/api\/cta\/[^/]+$/ },                            // an action link's expiry, uses and status
  { kind: 'publish', label: L.publish, re: /^POST \/api\/assets$/ },                                 // a file at a public address
  { kind: 'publish', label: L.publish, re: /^POST \/api\/videos\/upload-asset$/ },                   // the same
  { kind: 'publish', label: L.publish, re: /^DELETE \/api\/(booking-views|host-routes|pages|redirects|videos)\/[^/]+$/ },   // takes it away
  { kind: 'publish', label: L.publish, re: /^DELETE \/api\/portal-cards-admin\/cards\/[^/]+$/ },
  { kind: 'publish', label: L.publish, re: /^POST \/api\/pages\/[^/]+\/create-hook$/ },              // re-points a live page's form
  { kind: 'publish', label: L.publish, re: /^PUT \/api\/form-templates\/[^/]+$/ },                   // the title of a published form
  { kind: 'publish', label: L.publish, re: /^POST \/api\/tools$/ },                                  // a live tool is a page anyone can open
  { kind: 'publish', label: L.publish, re: /^(PATCH|DELETE) \/api\/tools\/[^/]+$/ },
  { kind: 'publish', label: L.publish, re: /^POST \/api\/tools\/[^/]+\/restore\/[^/]+$/ },
  // the hours a public booking page offers
  { kind: 'publish', label: L.publish, re: /^POST \/api\/(availability-blocks|user-availability)$/ },
  { kind: 'publish', label: L.publish, re: /^(PATCH|DELETE) \/api\/(availability-blocks|user-availability)\/[^/]+$/ },
  { kind: 'publish', label: L.publish, re: /^PATCH \/api\/users\/[^/]+\/freebusy-calendars$/ },
  // the stages and to-do items a client's portal lists
  { kind: 'publish', label: L.publish, re: /^(POST|PUT|DELETE) \/api\/pipeline-admin\/(templates|stages|requirements)(\/|$)/ },
  // a case's documents-needed list is shown on a public page and in the portal
  { kind: 'publish', label: L.publish, re: /^(POST|PUT|PATCH|DELETE) \/checklists(\/|$)/ },
  { kind: 'publish', label: L.publish, re: /^(PATCH|DELETE) \/checkitems\/[^/]+$/ },
  // where the firm's later messages go: a changed destination is a redirected message
  { kind: 'recipient', label: L.recipient, re: /^PATCH \/api\/contacts\/[^/]+$/ },
  { kind: 'recipient', label: L.recipient, re: /^POST \/api\/contact-(emails|phones)$/ },
  { kind: 'recipient', label: L.recipient, re: /^PATCH \/api\/contact-(emails|phones)\/[^/]+$/ },
  { kind: 'recipient', label: L.recipient, re: /^POST \/api\/cases\/[^/]+\/contacts$/ },
  { kind: 'recipient', label: L.recipient, re: /^PATCH \/api\/cases\/[^/]+\/contacts\/[^/]+$/ },
  { kind: 'recipient', label: L.recipient, re: /^DELETE \/api\/contact-(emails|phones)\/[^/]+$/ },   // the contact's main address can become none
  { kind: 'recipient', label: L.recipient, re: /^DELETE \/api\/cases\/[^/]+\/contacts\/[^/]+$/ },
  { kind: 'recipient', label: L.recipient, re: /^POST \/api\/cases\/[^/]+\/merge$/ },               // moves case links and running sequences
  { kind: 'recipient', label: L.recipient, re: /^POST \/api\/contacts$/ },                           // can take an address off another contact
  { kind: 'recipient', label: L.recipient, re: /^POST \/api\/intake\/(contact|petition)$/ },   // a matched contact's address; a case link (intake/case is a link rule, above)
  // a sender, or a stored login: where it points while its secret stays
  { kind: 'sender', label: L.sender, ask: true, re: /^POST \/api\/(email-)?credentials$/ },
  { kind: 'sender', label: L.sender, ask: true, re: /^PUT \/api\/(email-)?credentials\/[^/]+$/ },
  { kind: 'sender', label: L.sender, ask: true, re: /^POST \/api\/credentials\/[^/]+\/revoke$/ },             // posts the stored token to the login's revoke address
  { kind: 'sender', label: L.sender, ask: true, re: /^POST \/api\/mailboxes$/ },
  { kind: 'sender', label: L.sender, ask: true, re: /^PATCH \/api\/mailboxes\/[^/]+$/ },
  { kind: 'sender', label: L.sender, ask: true, re: /^POST \/api\/mailboxes\/[^/]+\/(retire|bring-back)$/ }, // the PATCH's `active`, aliases with it
  { kind: 'sender', label: L.sender, ask: true, re: /^POST \/api\/phone-lines\/admin$/ },
  { kind: 'sender', label: L.sender, ask: true, re: /^PUT \/api\/phone-lines\/admin\/[^/]+$/ },
  { kind: 'settings', label: L.settings, re: /^POST \/api\/app-settings$/ },
  { kind: 'settings', label: L.settings, re: /^PUT \/api\/app-settings\/[^/]+$/ },
  { kind: 'settings', label: L.settings, re: /^POST \/api\/app-settings\/[^/]+\/restore$/ },
  { kind: 'settings', label: L.settings, re: /^PUT \/api\/closed-days$/ },                           // the closed-day settings, and their job
]);

// WHICH REQUESTS ARE ASKED ABOUT: a rule above that carries `ask: true`, and no other. The owner's rule (Fred,
// 2026-12-27): ask only before "an outside call to an endpoint that the script determines". A rule carries the
// flag when answering the request ITSELF sends or delivers something to a destination THE REQUEST NAMES as a
// literal value — an email address, a phone number, an address or host in its body, query or path — or starts at
// once a job that does (a one-time scheduled job due now; a new bulk send's jobs, which fetch the attachment address
// its body may name). The id of a stored contact, case, user, template,
// automation, login, mailbox or line is not a named destination: the firm stored that destination.
// NOT flagged, each read against that: a send to a stored recipient (an appointment's client, a stored signer, a
// bulk send's audience, an automation's steps, a notice to staff or IT); something made public and sent nowhere (a
// link, a page, a form, portal access); a write at the firm's own Dropbox or Google account; and a value saved now
// that a LATER request or rule sends to (a setting, a contact's address, a definition).
// THREE STATED EXCEPTIONS, asked about by the owner's ruling (Fred, 2026-12-27) although the request names no
// destination: every rule of kind `campaign` (starting or resuming a bulk send), kind `sql` (the database console)
// and kind `sender` (a stored login, sending account, mailbox or phone line created or re-pointed: the stored
// secret or its messages later go where the request says). They do not meet the test above. They are asked because
// they are rare and the damage is large.
// A FOURTH, not one of the owner's three (tenancy E1; the arc manager's stricter default, 2026-12-31, until the owner
// rules): POST /admin/system-alerts/:id/send-to-operator, of kind `notify`. It does not meet the test either — the
// destination is the platform operator's stored mailbox — and is asked because the text of a firm's own alert, which
// may quote its records, leaves the firm. The other `notify` routes send what the caller wrote and are not asked.
// One line adds or removes a question, and tests/codeRunConfirm.inventory.test.js pins the asked routes as a list.

const FIXED = 'A sealed code run may not call this route.';
const CONFIRM_NEEDED = 'This call needs your confirmation. It is sent only after you confirm it.';

// %2f, %5c, %2e and %25 would each make a second spelling of a path; a control
// character has no business in one.
const ENCODED_TROUBLE = /%(2f|5c|2e|25|00)/i;
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * normalisePath(raw) -> { ok: true, path } | { ok: false, reason }
 * `raw` is the pathname Express dispatches on (no query string).
 */
function normalisePath(raw) {
  const no = (reason) => ({ ok: false, reason });
  if (typeof raw !== 'string') return no('not text');
  if (raw.length === 0 || raw.length > PATH_MAX) return no('length');
  if (raw[0] !== '/') return no('not root-relative');
  if (raw.includes('?') || raw.includes('#')) return no('not a bare path');
  if (raw.includes('\\') || CONTROL.test(raw)) return no('backslash or control character');
  if (raw.includes('//')) return no('doubled slash');
  if (ENCODED_TROUBLE.test(raw)) return no('encoded separator');
  let decoded;
  try { decoded = decodeURIComponent(raw); } catch (_) { return no('bad percent-encoding'); }
  if (decoded.includes('\\') || CONTROL.test(decoded) || decoded.includes('%')) return no('encoded separator');
  if (decoded.split('/').length !== raw.split('/').length) return no('encoded separator');
  for (const seg of decoded.split('/')) {
    if (seg === '.' || seg === '..') return no('dot segment');
  }
  let path = decoded.toLowerCase();
  while (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  if (path.includes('//')) return no('doubled slash');
  return { ok: true, path };
}

/**
 * judge(method, rawPath) ->
 *   { ok: true, path, plain }               no rule names it; `plain`: the path was sent with no percent-escape
 *   { ok: false, rule, message }            refused; `rule` is what the 403 names
 */
function judge(method, rawPath) {
  const m = typeof method === 'string' ? method.toUpperCase() : '';
  if (!METHODS.includes(m)) return { ok: false, rule: 'method', message: FIXED };
  const n = normalisePath(rawPath);
  if (!n.ok) return { ok: false, rule: 'path', message: FIXED };
  const key = `${m} ${n.path}`;
  for (const r of RULES) {
    if (r.re.test(key)) return { ok: false, rule: r.name, message: FIXED };
  }
  return { ok: true, path: n.path, plain: !rawPath.includes('%') };
}

/**
 * kindOf(method, path, plain) -> { kind, label } | null — what a request IS, whether or not it is asked about.
 * `path` and `plain` are judge()'s own answer (the normalised path; was it sent with no percent-escape). For a
 * request no rule refused. CONFIRM first: a rule wins over the ordinary list. A route that is not a GET and is
 * neither in CONFIRM nor on the ordinary list is kind `unlisted` — and the list is read only when `plain` is
 * exactly true, so a caller that does not say, and a path with an escape in it, are `unlisted`. null: a GET no
 * rule names, or a line of the ordinary list.
 */
function kindOf(method, path, plain) {
  const m = typeof method === 'string' ? method.toUpperCase() : '';
  if (!METHODS.includes(m) || typeof path !== 'string') return null;
  const key = `${m} ${path}`;
  for (const r of CONFIRM) {
    if (r.re.test(key)) return { kind: r.kind, label: r.label };
  }
  if (m === 'GET') return null;
  // A route that saves a definition: its own kind and label. Before the read list, so a route on both is a
  // definition; matched on the decoded path whatever `plain` says.
  if (ordinary.definition(m, path)) return { kind: 'definition', label: L.definition };
  if (plain === true && ordinary.listed(m, path)) return null;
  return { kind: 'unlisted', label: L.unlisted };
}

/** The first CONFIRM rule that matches, or null. The first match decides both the kind and whether to ask. */
function ruleFor(method, path) {
  const m = typeof method === 'string' ? method.toUpperCase() : '';
  if (!METHODS.includes(m) || typeof path !== 'string') return null;
  const key = `${m} ${path}`;
  for (const r of CONFIRM) {
    if (r.re.test(key)) return r;
  }
  return null;
}

/**
 * confirmFor(method, path) -> { kind, label } | null — is the person asked before this request is sent?
 * The FIRST matching CONFIRM rule decides: its kind and label when it carries `ask: true`, else null.
 */
function confirmFor(method, path) {
  const r = ruleFor(method, path);
  return r && r.ask === true ? { kind: r.kind, label: r.label } : null;
}

/**
 * classify(method, rawPath) -> the one class a staff route is in for a sealed run:
 *   { verdict: 'never', rule } | { verdict: 'confirm', kind, label, path } | { verdict: 'ordinary', path[, kind] }
 * `confirm`: the person is asked (the matched CONFIRM rule carries `ask: true`). `ordinary`: the request goes on with no question. An
 * ordinary answer carries `kind` when kindOf() has one for the route — a kind that is not asked about — so the
 * inventory test can still pin what every route is. The verdict alone says whether to ask; `kind` never does.
 */
function classify(method, rawPath) {
  const v = judge(method, rawPath);
  if (!v.ok) return { verdict: 'never', rule: v.rule };
  const asked = confirmFor(method, v.path);
  if (asked) return { verdict: 'confirm', kind: asked.kind, label: asked.label, path: v.path };
  const k = kindOf(method, v.path, v.plain);
  return k ? { verdict: 'ordinary', path: v.path, kind: k.kind } : { verdict: 'ordinary', path: v.path };
}

module.exports = { HEADER, CONFIRM_HEADER, METHODS, RULES, CONFIRM, FIXED, CONFIRM_NEEDED, PATH_MAX, normalisePath, judge, kindOf, confirmFor, classify };
