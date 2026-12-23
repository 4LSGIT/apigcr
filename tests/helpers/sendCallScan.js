// tests/helpers/sendCallScan.js
//
/**
 * Finds every CALL of phoneService.sendSms / sendMms and emailService.sendEmail
 * / sendEmailDirect (and anything else named so) in a JS source, with its
 * argument text — for tests/followupsF1bSentByCallers.test.js (Follow-ups F1b).
 *
 * A small tokenizer, not a regex over raw text. scan(src) returns two copies of
 * the source, each the same length with newlines kept:
 *   noc   comments blanked; everything else as written
 *   code  comments blanked AND the contents of string, template and regex
 *         literals blanked (their delimiters and a template's ${…} code kept)
 * so a doc comment quoting `emailService.sendEmail(db, {` is not a call, a
 * ':(' inside a message cannot unbalance an argument list, `'sent_by: 0'`
 * in a string is not a value, and a `//` inside a string or a regex such as
 * /"/g cannot swallow the code after it. Regex literals are told from
 * division by the token before the `/` (an operator, an opening bracket, a
 * keyword such as `return`), after `)` only when the parentheses are an
 * if / while / for / with condition, never after `++` / `--`: the usual
 * heuristic, not a parser. Two nets in the caller test: no scanned file
 * desyncs (every comment line comes out blank), and a naive per-line count of
 * the four names, independent of this tokenizer, equals findCalls' count per
 * file (over-blanking hides a call from the first net, not from the second).
 * Function DEFINITIONS (`function sendEmail(`, `async sendSms(` in an object)
 * are not calls.
 *
 * KNOWN BLIND SPOTS of findCalls — forms that reach a send function without a
 * `name(` call: bracket access (`svc['sendSms'](`), an alias
 * (`const s = svc.sendSms; s(`, or passing `svc.sendSms` as a value), a
 * renamed destructure (`const { sendSms: s } = …`), `.call` / `.apply` /
 * `.bind`, a COMPUTED key on a send module (`phoneService[att ? 'sendMms' :
 * 'sendSms'](`, `emailService[fn](` — also through a local name bound to
 * require('…/phoneService' | '…/emailService')), and an alias inside an
 * export literal (`module.exports = { notify: emailService.sendEmail }`; a
 * shorthand `{ sendSms }` export of a module's own function is not one).
 * blindSpotForms(src) finds those forms so the caller test can fail on them
 * instead of missing the call.
 */
'use strict';

const NAMES = ['sendSms', 'sendMms', 'sendEmail', 'sendEmailDirect'];
const NAME_RE = '(?:sendSms|sendMms|sendEmail|sendEmailDirect)';
const CALL_RE = /(?<![\w$])(sendSms|sendMms|sendEmail|sendEmailDirect)\s*\(/g;

// A `/` after one of these starts a regex literal; after anything else it divides.
const REGEX_PREV = '(,=:[!&|?{};+-*%<>~^';
const REGEX_KEYWORDS = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw',
  'new', 'else', 'do', 'yield', 'await', 'instanceof']);

/** → { code, noc } — see the header. */
function scan(src) {
  const n = src.length;
  const code = src.split('');
  const noc = src.split('');
  const blank = (arr, a, b) => { for (let k = a; k < b; k++) if (src[k] !== '\n') arr[k] = ' '; };

  function regexAllowed(i) {
    let j = i - 1;
    while (j >= 0 && /\s/.test(code[j])) j--;
    if (j < 0) return true;
    const c = code[j];
    if (/[\w$]/.test(c)) {
      let k = j;
      while (k >= 0 && /[\w$]/.test(code[k])) k--;
      return REGEX_KEYWORDS.has(code.slice(k + 1, j + 1).join('')) && code[k] !== '.';
    }
    if (c === ')') {
      // After `)` a `/` divides — unless the parentheses are the condition of if / while / for / with.
      let depth = 0; let k = j;
      for (; k >= 0; k--) { if (code[k] === ')') depth++; else if (code[k] === '(' && --depth === 0) break; }
      let w = k - 1;
      while (w >= 0 && /\s/.test(code[w])) w--;
      let s = w;
      while (s >= 0 && /[\w$]/.test(code[s])) s--;
      return ['if', 'while', 'for', 'with'].includes(code.slice(s + 1, w + 1).join(''));
    }
    if ((c === '+' || c === '-') && code[j - 1] === c) return false;   // `i++ / 2` divides
    return REGEX_PREV.includes(c);
  }

  /** Code from i; with stopAtBrace, returns just past the `}` closing a template's ${. */
  function codeFrom(i, stopAtBrace) {
    let depth = 0;
    while (i < n) {
      const c = src[i]; const d = src[i + 1];
      if (c === '/' && d === '/') {
        const s = i; while (i < n && src[i] !== '\n') i++;
        blank(code, s, i); blank(noc, s, i); continue;
      }
      if (c === '/' && d === '*') {
        const s = i; i += 2;
        while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
        i = Math.min(n, i + 2);
        blank(code, s, i); blank(noc, s, i); continue;
      }
      if (c === "'" || c === '"') {
        const s = i; i++;
        while (i < n && src[i] !== c && src[i] !== '\n') { if (src[i] === '\\') i++; i++; }
        blank(code, s + 1, Math.min(i, n)); i++; continue;
      }
      if (c === '`') { i = template(i + 1); continue; }
      if (c === '/' && regexAllowed(i)) {
        const s = i; i++;
        let cls = false;
        while (i < n && src[i] !== '\n') {
          const r = src[i];
          if (r === '\\') { i += 2; continue; }
          if (cls) { if (r === ']') cls = false; } else if (r === '[') cls = true; else if (r === '/') break;
          i++;
        }
        blank(code, s + 1, Math.min(i, n)); i++;
        while (i < n && /[a-z]/i.test(src[i])) i++;
        continue;
      }
      if (stopAtBrace) {
        if (c === '{') depth++;
        else if (c === '}') { if (depth === 0) return i + 1; depth--; }
      }
      i++;
    }
    return n;
  }

  function template(i) {
    let s = i;
    while (i < n) {
      const c = src[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '`') { blank(code, s, i); return i + 1; }
      if (c === '$' && src[i + 1] === '{') { blank(code, s, i); i = codeFrom(i + 2, true); s = i; continue; }
      i++;
    }
    blank(code, s, n);
    return n;
  }

  codeFrom(0, false);
  return { code: code.join(''), noc: noc.join('') };
}

/** Source with every comment replaced by spaces (newlines kept), strings untouched. */
function blankComments(src) { return scan(src).noc; }

/** Index just past the ')' closing the '(' at `open` in masked code (no literal content left). */
function closeParen(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) return i + 1; }
  }
  throw new Error(`unbalanced argument list at offset ${open}`);
}

/** Top-level pieces of an argument list (or an object literal's body), split at depth-0 commas. */
function splitArgs(text) {
  const out = [];
  let depth = 0; let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) { out.push(text.slice(start, i)); start = i + 1; }
  }
  out.push(text.slice(start));
  const trimmed = out.map((s) => s.trim());
  if (trimmed.length && trimmed[trimmed.length - 1] === '') trimmed.pop();   // a trailing comma
  return trimmed;
}

/**
 * True when an object literal states the sender (`sent_by` / `sentBy`) and a
 * spread FOLLOWS it in the same literal: `{ sent_by: 0, ...opts }` lets opts
 * override the value the inventory saw.
 */
function spreadAfterSender(arg) {
  const t = arg.trim();
  if (!t.startsWith('{') || !t.endsWith('}')) return false;
  const entries = splitArgs(t.slice(1, -1));
  const at = entries.findIndex((e) => /^(?:sent_by|sentBy)\b/.test(e));
  return at >= 0 && entries.slice(at + 1).some((e) => e.startsWith('...'));
}

/** → [{ fn, line, args }] for every call in `src`, in source order. `args` is masked code. */
function findCalls(src) {
  const { code } = scan(src);
  const calls = [];
  let m;
  CALL_RE.lastIndex = 0;
  while ((m = CALL_RE.exec(code))) {
    const before = code.slice(Math.max(0, m.index - 40), m.index);
    if (/\bfunction\s*$/.test(before)) continue;                       // function sendX(
    const open = m.index + m[0].length - 1;
    const end = closeParen(code, open);
    if (/(?:^|[\n;{},])\s*(?:async\s+)?$/.test(before) && /^\s*\{/.test(code.slice(end, end + 10))) continue; // async sendX(db, {..}) { … } in an object
    calls.push({ fn: m[1], line: code.slice(0, m.index).split('\n').length, args: code.slice(open + 1, end - 1), raw: src.slice(open + 1, end - 1) });
  }
  return calls;
}

/** Index just past the bracket closing the one at `open` (`(`/`[`/`{` alike), in masked code. */
function closeBracket(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if ((c === ')' || c === ']' || c === '}') && --depth === 0) return i + 1;
  }
  return code.length;
}

/**
 * Start indexes of the SHORTHAND entries (`{ sendSms, … }`) of every
 * `module.exports = { … }` literal — a module exporting its own function by
 * name. Any other entry naming a send function (`notify: emailService.sendEmail`)
 * is an alias.
 */
function shorthandExports(code) {
  const at = new Set();
  const re = /module\.exports\s*=\s*\{/g;
  let m;
  while ((m = re.exec(code))) {
    const open = m.index + m[0].length - 1;
    const close = closeBracket(code, open) - 1;
    let depth = 0; let start = open + 1;
    for (let i = open + 1; i <= close; i++) {
      const c = code[i];
      if (c === '(' || c === '[' || c === '{') depth++;
      else if ((c === ')' || c === ']' || c === '}') && depth > 0) depth--;
      else if ((c === ',' && depth === 0) || i === close) {
        const piece = code.slice(start, i);
        if (/^\s*[\w$]+\s*$/.test(piece)) at.add(start + piece.search(/\S/));
        start = i + 1;
      }
    }
  }
  return at;
}

/** → [{ form, line, text }]: the known blind-spot forms present in `src` (see the header). */
function blindSpotForms(src) {
  const { code, noc } = scan(src);
  const hits = [];
  const lineOf = (s, i) => s.slice(0, i).split('\n').length;
  const push = (form, s, i) => hits.push({ form, line: lineOf(s, i), text: noc.split('\n')[lineOf(s, i) - 1].trim().slice(0, 120) });
  const forms = [
    ['bracket access', noc, new RegExp(`\\[\\s*(['"\`])${NAME_RE}\\1\\s*\\]`, 'g')],
    ['.call / .apply / .bind', code, new RegExp(`(?<![\\w$])${NAME_RE}\\s*\\.\\s*(?:call|apply|bind)\\b`, 'g')],
    ['renamed destructure', code, new RegExp(`(?<![\\w$])${NAME_RE}\\s*:\\s*[A-Za-z_$][\\w$]*\\s*[,}]`, 'g')],
  ];
  for (const [form, s, re] of forms) { let m; while ((m = re.exec(s))) push(form, s, m.index); }
  // An alias or a passed reference: the name not called, not defined, not a key, not a shorthand export,
  // not followed by `.` (`.call` / `.apply` / `.bind` is its own form above).
  const shorthand = shorthandExports(code);
  const ref = new RegExp(`(?<![\\w$])${NAME_RE}(?![\\w$])(?!\\s*[(:.])`, 'g');
  let m;
  while ((m = ref.exec(code))) {
    if (shorthand.has(m.index)) continue;
    push('alias / reference', code, m.index);
  }
  // A computed key on a send module (or a local name bound to one): the scan cannot tell what it calls.
  const modules = new Set(['phoneService', 'emailService']);
  for (const b of noc.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*(['"])[^'"]*\/(?:phoneService|emailService)\2\s*\)/g)) modules.add(b[1]);
  for (const name of modules) {
    const re = new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}\\s*\\[`, 'g');
    while ((m = re.exec(code))) {
      const open = m.index + m[0].length - 1;
      const key = noc.slice(open + 1, closeBracket(code, open) - 1);
      if (!/^\s*(['"`])[\w$]+\1\s*$/.test(key)) push('computed bracket key', code, m.index);
    }
  }
  return hits;
}

module.exports = { NAMES, scan, blankComments, findCalls, splitArgs, spreadAfterSender, blindSpotForms };
