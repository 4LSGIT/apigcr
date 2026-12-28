// lib/credentialUrlTemplate.js
//
// A request that carries a stored credential, to an address that came from a
// TEMPLATE (a step's url with {{placeholders}}), must have the shape its
// author wrote. A placeholder fills in one piece of data. It does not add or
// remove a path segment, change the origin, or open a query string or a
// fragment.
//
// Why here and not at save: the people who may NAME a credential are judged on
// the address as written (lib/credentialUseGate.js), and the credential's
// allowed URLs say which hosts and path prefixes it may be sent to
// (lib/credentialInjection.js checkUrlScope). Neither sees what a run-time
// value does to the address between those two.
//
// Called where the credentialed request is sent, with the template the
// resolver started from:
//   - lib/webhookExecutor.js     workflow webhook steps, scheduled webhook
//                                jobs, sequence webhook steps
//   - lib/actionDispatchers.js   http targets (hooks, trigger / ingest actions)
// FAIL CLOSED: no template, or one that cannot be compared, is a refusal and
// nothing is sent. A caller whose address is literal passes the address itself
// as its template.
//
// What is compared, on the RAW text first (before any parser folds it) and on
// the parsed result second:
//   - scheme and authority: the template's own text, character for character
//   - path: the same number of segments; a segment the author wrote in full is
//     identical; a segment holding a placeholder keeps the author's text
//     around it, and its filled-in part is not empty and has no / \ ? # ; , no
//     whitespace or control character, and is not a dot-segment — judged on
//     the text as given, on every level of percent-decoding, and on the
//     compatibility-normalised form of each
//   - query: the same pairs in the same order; a key or value the author wrote
//     is identical; a filled-in value has no & and no "]="; a pair whose key
//     holds a placeholder has as many = as were written
//   - fragment: present only when the author wrote one
//   - the boundaries themselves: no # that the author did not write, anywhere;
//     and when the path holds a placeholder, no ? that the author did not write
//
// A template whose scheme or host is itself a placeholder ("{{callback_url}}")
// has no shape to compare. It is left to the credential's allowed URLs —
// EXCEPT for the internal credential and for any address on this app's own
// origin, which are refused: there the allowed scope is a whole application.
//
// Pure string work, each pass linear in the address. No regex is built from
// caller data.
'use strict';

const HOLE = '\u0000';
const MAX_URL_LENGTH = 8192;
const MAX_DECODE_ROUNDS = 4;

// Characters that are path structure to this app or to a server behind it.
// The last group are code points with no compatibility mapping that are still
// read as a slash by some software.
const PATH_STRUCTURE_RE = /[/\\?#;\u2215\u2044\u29f8]/;
// C0 controls, DEL, C1 controls.
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const WHITESPACE_RE = /\s/;

// The template with every top-level {{…}} replaced by one HOLE character.
// Depth-counting, like services/resolverService findPlaceholders, so a nested
// {{a|default:{{b}}}} is one placeholder. A resolver with a narrower grammar
// leaves some of these as text: the text then has to pass as that hole's
// value. A resolver with a wider one changes text this scan kept: the
// comparison fails. Either way nothing is assumed.
function maskTemplate(template) {
  let out = '';
  let holes = 0;
  let i = 0;
  const n = template.length;
  while (i < n) {
    if (template[i] === '{' && template[i + 1] === '{') {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (template[j] === '{' && template[j + 1] === '{') { depth++; j += 2; }
        else if (template[j] === '}' && template[j + 1] === '}') { depth--; j += 2; }
        else j++;
      }
      if (depth === 0) {
        // Adjacent placeholders are one hole.
        if (out[out.length - 1] !== HOLE) out += HOLE;
        holes++;
        i = j;
        continue;
      }
      // Unclosed: the rest is taken as text, in one step (no rescan, so the
      // scan stays linear). A resolver that fills something in there changes
      // text this scan kept, and the comparison fails.
      out += template.slice(i);
      break;
    }
    out += template[i];
    i++;
  }
  return { masked: out, holes };
}

// scheme://authority | path | query | fragment, cut on the raw text the way
// the URL parser cuts an http(s) address: the first # starts the fragment, the
// first ? before it the query, the first / after the authority the path.
function splitUrl(text) {
  const m = /^https?:\/\//i.exec(text);
  if (!m) return null;
  const hashAt = text.indexOf('#');
  const beforeHash = hashAt === -1 ? text : text.slice(0, hashAt);
  const fragment = hashAt === -1 ? null : text.slice(hashAt + 1);
  const qAt = beforeHash.indexOf('?');
  const beforeQuery = qAt === -1 ? beforeHash : beforeHash.slice(0, qAt);
  const query = qAt === -1 ? null : beforeHash.slice(qAt + 1);
  const pathAt = beforeQuery.indexOf('/', m[0].length);
  const origin = pathAt === -1 ? beforeQuery : beforeQuery.slice(0, pathAt);
  const path = pathAt === -1 ? '' : beforeQuery.slice(pathAt);
  return { origin, path, query, fragment };
}

function countOf(text, ch) {
  let n = 0;
  for (let i = text.indexOf(ch); i !== -1; i = text.indexOf(ch, i + 1)) n++;
  return n;
}

// Does `actual` fit `pattern` (text with HOLE characters)? Returns null when
// it does not; else { filled } — the part of `actual` between the pattern's
// leading and trailing text (null when the pattern has no hole).
function fit(pattern, actual) {
  if (!pattern.includes(HOLE)) return pattern === actual ? { filled: null } : null;
  const lits = pattern.split(HOLE);
  const first = lits[0];
  const last = lits[lits.length - 1];
  if (actual.length < first.length + last.length) return null;
  if (!actual.startsWith(first) || !actual.endsWith(last)) return null;
  const filled = actual.slice(first.length, actual.length - last.length);
  let cursor = 0;
  for (let i = 1; i < lits.length - 1; i++) {
    const at = filled.indexOf(lits[i], cursor);
    if (at === -1) return null;
    cursor = at + lits[i].length;
  }
  return { filled };
}

// `text` and each percent-decoding of it until it stops changing. null when a
// level will not decode or it is still changing after MAX_DECODE_ROUNDS.
function decodeLevels(text) {
  const levels = [text];
  let current = text;
  for (let round = 0; round <= MAX_DECODE_ROUNDS; round++) {
    if (!current.includes('%')) return levels;
    let next;
    try { next = decodeURIComponent(current); } catch { return null; }
    if (next === current) return levels;
    if (round === MAX_DECODE_ROUNDS) return null;
    levels.push(next);
    current = next;
  }
  return levels;
}

function isDotSegment(seg) {
  return seg === '.' || seg === '..';
}

// One path segment that holds a placeholder: `segment` is the whole resolved
// segment, `filled` the part the placeholder(s) supplied.
function pathSegmentProblem(segment, filled) {
  // Nothing filled in: the segment is shorter than the one written (or gone,
  // for a server that merges slashes).
  if (!segment.length || !filled.length) return 'is empty';
  if (WHITESPACE_RE.test(filled)) return 'contains whitespace';
  // Decoded from the text as given AND from its normalised form: a
  // compatibility percent sign becomes a real one there.
  for (const start of [filled, filled.normalize('NFKC')]) {
    const levels = decodeLevels(start);
    if (!levels) return 'has percent-encoding that cannot be read';
    for (const level of levels) {
      for (const form of [level, level.normalize('NFKC')]) {
        if (PATH_STRUCTURE_RE.test(form)) return 'contains a path, query or fragment separator';
        if (CONTROL_RE.test(form)) return 'contains a control character';
      }
    }
  }
  for (const start of [segment, segment.normalize('NFKC')]) {
    const levels = decodeLevels(start);
    if (!levels) return 'has percent-encoding that cannot be read';
    for (const level of levels) {
      if (isDotSegment(level) || isDotSegment(level.normalize('NFKC'))) return 'is a dot-segment';
    }
  }
  return null;
}

function comparePath(tPath, uPath) {
  const tSegs = tPath.split('/');
  const uSegs = uPath.split('/');
  if (tSegs.length !== uSegs.length) return 'the path has a different number of segments';
  for (let i = 0; i < tSegs.length; i++) {
    const f = fit(tSegs[i], uSegs[i]);
    if (!f) return `path segment ${i} differs from the one written`;
    if (f.filled === null) continue;
    const problem = pathSegmentProblem(uSegs[i], f.filled);
    if (problem) return `path segment ${i} ${problem}`;
  }
  return null;
}

function compareQuery(tQuery, uQuery) {
  if ((tQuery === null) !== (uQuery === null)) return 'a query string was added or removed';
  if (tQuery === null) return null;
  const tPairs = tQuery.split('&');
  const uPairs = uQuery.split('&');
  if (tPairs.length !== uPairs.length) return 'the query string has a different number of parameters';
  for (let i = 0; i < tPairs.length; i++) {
    const tEq = tPairs[i].indexOf('=');
    const uEq = uPairs[i].indexOf('=');
    if ((tEq === -1) !== (uEq === -1)) return `query parameter ${i + 1} gained or lost its =`;
    if (tEq === -1) {
      if (!fit(tPairs[i], uPairs[i])) return `query parameter ${i + 1} differs from the one written`;
      continue;
    }
    if (!fit(tPairs[i].slice(0, tEq), uPairs[i].slice(0, uEq))) return `query parameter ${i + 1} has a different name`;
    // A name that holds a placeholder: the pair is cut at its first =, so that
    // = must be the author's — as many as were written.
    if (tPairs[i].slice(0, tEq).includes(HOLE) && countOf(uPairs[i], '=') !== countOf(tPairs[i], '=')) {
      return `query parameter ${i + 1} has an = in a filled-in name or value`;
    }
    const value = fit(tPairs[i].slice(tEq + 1), uPairs[i].slice(uEq + 1));
    if (!value) return `query parameter ${i + 1} has a different value from the one written`;
    // "]=" is where some servers cut a bracketed name from its value.
    if (value.filled !== null && value.filled.includes(']=')) return `query parameter ${i + 1} has a filled-in value that would rename it`;
  }
  return null;
}

// The same question asked of the PARSER — the one fetch() uses — so that
// anything it reads differently from the raw cut above is a refusal, not a
// difference nobody looked at.
function compareParsed(masked, url) {
  let t, u;
  try { t = new URL(masked.split(HOLE).join('x')); } catch { return 'the address template does not parse'; }
  try { u = new URL(url); } catch { return 'the address does not parse'; }
  if (u.username || u.password) return 'the address carries a username or password';
  if (t.origin !== u.origin) return 'the origin differs from the one written';
  const tSegs = t.pathname.split('/');
  const uSegs = u.pathname.split('/');
  if (tSegs.length !== uSegs.length) return 'the path has a different number of segments';
  const mSegs = (splitUrl(masked) || { path: '' }).path.split('/');
  // Segment by segment only when the parser kept the template's own count
  // (it folds a dot-segment the author wrote; then the counts above are the check).
  if (mSegs.length === tSegs.length) {
    for (let i = 0; i < tSegs.length; i++) {
      if (!mSegs[i].includes(HOLE) && tSegs[i] !== uSegs[i]) return `path segment ${i} differs from the one written`;
    }
  }
  if (t.search.split('&').length !== u.search.split('&').length) return 'the query string has a different number of parameters';
  return null;
}

/**
 * Compare a resolved address with the template it came from.
 *
 * @param {string} template — the address as written, placeholders in place
 * @param {string} url      — the address after resolution
 * @returns {{ok:true, literalOrigin:boolean} | {ok:false, reason:string}}
 *   literalOrigin false: the template's scheme or host is a placeholder, so
 *   there was nothing to compare — the caller decides (checkCredentialedUrl).
 */
function compareUrlToTemplate(template, url) {
  if (typeof template !== 'string' || !template.length) return { ok: false, reason: 'the step has no address template to compare with' };
  if (typeof url !== 'string' || !url.length) return { ok: false, reason: 'no address' };
  if (template.length > MAX_URL_LENGTH || url.length > MAX_URL_LENGTH) return { ok: false, reason: 'the address is too long to compare' };
  if (template.includes(HOLE)) return { ok: false, reason: 'the address template contains a control character' };

  const { masked, holes } = maskTemplate(template);
  // Nothing was filled in: what is sent is what was written.
  if (!holes) {
    return template === url
      ? { ok: true, literalOrigin: true }
      : { ok: false, reason: 'the address differs from the one written' };
  }

  const t = splitUrl(masked);
  if (!t || !t.origin.length || t.origin.includes(HOLE) || /^https?:\/\/$/i.test(t.origin)) {
    return { ok: true, literalOrigin: false };
  }

  const u = splitUrl(url);
  if (!u) return { ok: false, reason: 'the address does not start with the scheme written' };
  if (u.origin !== t.origin) return { ok: false, reason: 'the scheme or host differs from the one written' };
  // The address is cut at its FIRST # and its first ?, so each of those must be
  // the one the author wrote. A # is never data: as many as were written. A ?
  // may be data in a query value, but with a placeholder in the path the two
  // cannot be told apart from the text, so there too: as many as were written.
  if (countOf(url, '#') !== countOf(masked, '#')) return { ok: false, reason: 'a filled-in value contains a #' };
  if (t.path.includes(HOLE) && countOf(url, '?') !== countOf(masked, '?')) {
    return { ok: false, reason: 'a filled-in value contains a ? (not allowed beside a placeholder in the path)' };
  }

  const reason = comparePath(t.path, u.path) || compareQuery(t.query, u.query) || compareParsed(masked, url);
  return reason ? { ok: false, reason } : { ok: true, literalOrigin: true };
}

/**
 * The gate for a request about to be sent with `credential`'s headers.
 *
 * @param {object} credential — credentials row (type is read)
 * @param {*}      template   — the address as written; anything but a
 *                              non-empty string is a refusal
 * @param {string} url        — the address about to be requested
 * @returns {{ok:true} | {ok:false, reason:string}}
 */
function checkCredentialedUrl(credential, template, url) {
  const r = compareUrlToTemplate(template, url);
  if (!r.ok) return r;
  if (r.literalOrigin) return { ok: true };
  // No shape to compare: the allowed URLs are the only bound. That is a bound
  // for a credential scoped to somebody else's API, not for one that opens
  // this application.
  if (!credential || credential.type === 'internal') {
    return { ok: false, reason: 'with this credential the scheme and host of the address must be written out, not filled in by a placeholder' };
  }
  if (require('./credentialInjection').targetMatchesAppUrl(url)) {
    return { ok: false, reason: 'an address on this application must have its scheme and host written out, not filled in by a placeholder' };
  }
  return { ok: true };
}

module.exports = {
  compareUrlToTemplate,
  checkCredentialedUrl,
  maskTemplate,
  compareParsed,   // tests only: the second, parser-side reading
};
