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
//     /api/code-box), and every route
//     that makes a key, a token or a login secret, or hands one back;
//   - the routes whose REQUEST names an address that is then fetched during
//     that request (rule `outside-call`): the workflow step tester, the API
//     tester, a send that takes an attachment by address, the
//     fetch-this-address helpers, and Casey (her own reads of this app carry
//     no run tag, and she can look things up on the web).
// What is NOT here, so that nobody reads more into the list than it does: a
// run may call every other route its user may call. That includes the routes
// that send mail and texts, and the routes that create or change hooks,
// workflows, triggers, scheduled jobs and tools, which act later and may reach
// outside. The superuser database console and the other step-up tools are
// also not here: a tagged call's step-up is honoured only when the password
// was confirmed after that run was opened (lib/codeRunGate.js), so each run
// that reaches one makes the shell ask its user once.
//
// A path that cannot be put in one spelling is refused, never guessed at.
// Rules are matched on the decoded, lower-cased path with trailing slashes
// removed: Express matches route literals case-blind with an optional trailing
// slash, so every spelling it would dispatch to a listed route reads the same
// here. Pinned by the table in tests/codeRunRules.test.js.

'use strict';

const HEADER = 'x-yc-code-run';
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
  { name: 'keys', re: /^\S+ \/api\/readonly-keys(\/|$)/ },      // session keys: mint, renew, approve
  { name: 'keys', re: /^\S+ \/api\/api-keys(\/|$)/ },           // machine keys: mint, rotate
  { name: 'logins', re: /^\S+ \/api\/admin\/users(\/|$)/ },     // makes a login, sets another person's password, grants roles
  { name: 'secrets', re: /^\S+ \/api\/(email-)?credentials\/[^/]+\/(reveal|authorize|refresh)$/ }, // a stored secret in the clear; a provider token minted
  { name: 'secrets', re: /^\S+ \/api\/mailboxes\/[^/]+\/provider-(login|password)$/ },             // a mailbox login made or its password set
  { name: 'secrets', re: /^\S+ \/api\/mail-provider\/domains\/[^/]+\/mailboxes\/[^/]+\/add$/ }, // a login made at the mail host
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

const FIXED = 'A sealed code run may not call this route.';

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
 *   { ok: true, path }                      no rule names it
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
  return { ok: true, path: n.path };
}

module.exports = { HEADER, METHODS, RULES, FIXED, PATH_MAX, normalisePath, judge };
