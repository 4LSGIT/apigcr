// lib/signatureHtml.js
//
/**
 * What a stored email signature (email_credentials.signature_html) may hold.
 *
 *   checkSignatureHtml(html)          → null, or { status 400, code 'signature_rejected', message }
 *   signatureBlocked(html)            → true when a STORED signature fails that check
 *   guardSignatureRow(row, { raw })   → the row as a browser may have it
 *
 * WHY: a signature is typed by its owner and is put into other people's pages
 * (Communicate and Campaigns, by way of firm-data), where apiSend lives. Three
 * layers, each enough on its own to stop code in it from running:
 *   1. SAVE  every writer refuses what fails the check (routes/api.mySignatures.js,
 *            routes/api.emailCredentials.js). REJECT, never strip: what is stored is
 *            what was typed, byte for byte.
 *   2. READ  a stored row that fails it (a restore, a hand edit, an older row) is
 *            served as signature_html '' + signature_blocked true, and is left off
 *            outgoing mail (emailService, mailboxSendService). Only the two editor
 *            reads also carry signature_html_raw, so the text can be fixed.
 *   3. PAGE  public/js/signatureBlock.js puts it in the page through DOMPurify; the
 *            editors' previews are sandboxed frames. tests/signatureSinks.sweep.test.js.
 *
 * AN ALLOWLIST OVER THE SOURCE'S TOKENS, not over the parsed tree: a tree leaves
 * things out (a stray <body onload>, a <td> outside a table, a tag cut off by the
 * end of the text), and the same text is parsed again elsewhere: inside a message,
 * by a mail program. Every tag the source holds has to be allowed. The tokenizer
 * runs in its plain "data" state throughout, which is exact here: the tags that
 * switch it (style, script, title, textarea, …) are all refused on sight.
 *
 * NOT allowed though they look harmless:
 *   id, class  mail has no stylesheet for them, but our pages do: a class could
 *              borrow one of ours that covers the screen, and an id could answer for
 *              one of the page's own fields (the signature block stands above some).
 *   position   other than static / relative: it could lay a link over the page.
 *   user-modify, interactivity  (CSS) switch editing off inside the block, and there a link does
 *              nothing BECAUSE it is being edited: with them, one click follows the link.
 *              `all` too: Chromium does not count user-modify in it, another may.
 *   target     other than _blank: it could send the shell, or one of its frames, elsewhere.
 *   rel=opener it hands the page a link opens a hold on ours.
 *   data:, cid: images  many mail programs do not show the first; nothing attaches
 *              the second.
 *   <, > in an attribute's value  text that turns into markup when it is parsed again.
 *
 * LINEAR: parse5's guards are lib/emailDesignRules.js's own (the attribute count
 * before the tokenizer, the depth cap in the parse, and the cap on the elements the
 * parse makes: 65,000 characters can make two million); no regex here has a nested or
 * overlapping quantifier. tests/signatureHtml.test.js times the worst cases.
 */

'use strict';

const { Tokenizer } = require('parse5');
const { maxTagAttributes, parseGuarded, cssProblem, cssNormalize, DesignRejected, HTML_MAX_ATTRS, HTML_MAX_DEPTH } = require('./emailDesignRules');
const { SIGNATURE_MAX } = require('./signatureValidation');

/** Elements one signature may make, the parser's own copies included. The live ones make about 40. */
const MAX_ELEMENTS = 2000;

const set = (s) => new Set(s.split(' '));
/** On every allowed tag. */
const ANY_TAG = set('style title dir lang role');
const CELL = 'align valign width height bgcolor colspan rowspan';
const ROW = 'align valign height bgcolor';
/** tag → the attributes it may carry besides ANY_TAG. */
const TAGS = new Map(Object.entries({
  a: 'href target rel',
  img: 'src alt width height border align',
  table: 'width height align border cellpadding cellspacing bgcolor',
  thead: ROW, tbody: ROW, tfoot: ROW, tr: ROW, td: CELL, th: CELL,
  font: 'color face size',
  hr: 'width size color align',
  div: 'align', p: 'align', h1: 'align', h2: 'align', h3: 'align', h4: 'align', h5: 'align', h6: 'align',
  b: '', strong: '', i: '', em: '', u: '', s: '', span: '', br: '', ul: '', ol: '', li: '',
  blockquote: '', center: '', small: '', sub: '', sup: '',
}).map(([tag, attrs]) => [tag, attrs ? set(attrs) : new Set()]));

// The scheme has to be there as written: nothing is skipped or decoded on the way to
// it (parse5 has decoded the entities), so no disguise of another scheme can match.
const HREF_RE = /^[ \t\r\n\f]*(?:https?:\/\/|mailto:|tel:)/i;
const SRC_RE = /^[ \t\r\n\f]*https?:\/\//i;
// A url() as written: the same scheme rule, and a quote that is closed. Without the two
// slashes an https: address is relative to our own.
const CSS_URL_RE = /url\([ \t\r\n\f]*(?:"https?:\/\/[^"\\\r\n\f]*"|'https?:\/\/[^'\\\r\n\f]*'|https?:\/\/[^"'()\\\s]*)[ \t\r\n\f]*\)/gi;

class Refused extends Error {}
const refuse = (what) => { throw new Refused(what); };
/** A tag or attribute name fit to be shown; anything else in its place is not repeated. */
const shown = (name) => (/^[a-z][a-z0-9:-]{0,29}$/.test(name) ? name : null);

/** → what in a style attribute is not allowed, or null. */
function styleProblem(value) {
  // A comment inside a quoted string is not one to a browser, but cssNormalize would
  // cut the rest of the text at it: none is allowed, so there is none to misread.
  if (value.includes('/*')) return 'a comment';
  if (cssProblem(value, true)) return 'expression(), @import, or url() with anything but an http(s) address';
  const css = cssNormalize(value);
  // Every url( a browser would see has to be one of the good ones, undisguised.
  if (css.split('url(').length - 1 !== (value.match(CSS_URL_RE) || []).length) return 'url() with anything but a whole http(s):// address';
  if (css.includes('user-modify')) return 'user-modify';
  if (css.includes('interactivity:')) return 'interactivity';
  if (/(?:^|[^a-z-])all:/.test(css)) return 'all';
  if (css.includes('-moz-binding') || /(?:^|[^a-z-]|-ms-)behavior:/.test(css)) return 'behavior or -moz-binding';
  if (css.includes('image-set(')) return 'image-set()';
  const property = /(?:^|[^a-z-])position:/g;
  while (property.exec(css)) {
    const end = css.indexOf(';', property.lastIndex);
    const v = css.slice(property.lastIndex, end === -1 ? css.length : end);
    if (!/^(?:static|relative)(?:!important)?$/.test(v)) return 'position, other than static or relative';
  }
  return null;
}

function checkTag(tag) {
  const allowed = TAGS.get(tag.tagName);
  if (!allowed) refuse(shown(tag.tagName) ? `<${tag.tagName}> is not allowed in a signature.` : 'It has a tag that cannot be read.');
  for (const { name, value } of tag.attrs) {
    if (!allowed.has(name) && !ANY_TAG.has(name)) refuse(shown(name) ? `The attribute "${name}" on <${tag.tagName}> is not allowed in a signature.` : `<${tag.tagName}> has an attribute that cannot be read.`);
    if (/[<>]/.test(value)) refuse(`The attribute "${name}" on <${tag.tagName}> may not hold < or >.`);
    if (name === 'href' && !HREF_RE.test(value)) refuse('A link (href) must start with https://, http://, mailto: or tel:.');
    if (name === 'src' && !SRC_RE.test(value)) refuse('An image address (src) must start with https:// or http://.');
    if (name === 'target' && !/^_blank$/i.test(value)) refuse('A link may open in a new tab only: target="_blank".');
    if (name === 'rel' && /(?:^|\s)opener(?:\s|$)/i.test(value)) refuse('The rel of a link may not hold opener.');
    const css = name === 'style' ? styleProblem(value) : null;
    if (css) refuse(`The style on <${tag.tagName}> holds something a signature may not: ${css}.`);
  }
}

const ignore = () => {};
const HANDLER = {
  onStartTag: checkTag,
  onEndTag(tag) {
    if (!TAGS.has(tag.tagName)) refuse(shown(tag.tagName) ? `<${tag.tagName}> is not allowed in a signature.` : 'It has a tag that cannot be read.');
    if (tag.attrs.length) refuse(`The closing </${tag.tagName}> may not carry attributes.`);
  },
  onComment() { refuse('An HTML comment (<!-- … -->) is not allowed in a signature.'); },
  onDoctype() { refuse('<!doctype> is not allowed in a signature.'); },
  onParseError(err) {
    // Cut off, a tag is no tag here, and becomes one with whatever text comes after it.
    if (err.code === 'eof-in-tag' || err.code === 'eof-before-tag-name') refuse('It ends in the middle of a tag.');
    if (err.code === 'duplicate-attribute') refuse('A tag has the same attribute twice.');
  },
  onCharacter: ignore, onNullCharacter: ignore, onWhitespaceCharacter: ignore, onEof: ignore,
};

function check(html) {
  if (typeof html !== 'string') refuse('It is not text.');
  if (html.length > SIGNATURE_MAX.signature_html) refuse(`It is longer than ${SIGNATURE_MAX.signature_html} characters.`);
  const attrs = maxTagAttributes(html);
  if (attrs === Infinity) refuse('<script> is not allowed in a signature.');   // the count cannot follow a script
  if (attrs > HTML_MAX_ATTRS) refuse('A tag has too many attributes.');
  new Tokenizer({ sourceCodeLocationInfo: false }, HANDLER).write(html, true);
  parseGuarded(html, true, { maxElements: MAX_ELEMENTS });
}

/** null when it may be stored and shown (blank included), else the refusal to answer with. */
function checkSignatureHtml(html) {
  if (html === undefined || html === null || html === '') return null;
  let message;
  try {
    check(html);
    return null;
  } catch (err) {
    if (err instanceof Refused) message = err.message;
    // The tags and the attribute count have passed: what is left for it is the depth and the number.
    else if (err instanceof DesignRejected) message = /more than \d+ elements/.test(err.detail) ? 'It has too many tags.' : `Its tags are nested more than ${HTML_MAX_DEPTH} deep.`;
    else {
      // Fails closed: firm-data boots the whole shell and must not fall over a signature.
      console.error('[signature] check failed:', err.message);
      message = 'It cannot be read.';
    }
  }
  return { status: 400, code: 'signature_rejected', message: `Signature (HTML) not saved. ${message}` };
}

const signatureBlocked = (html) => checkSignatureHtml(html) !== null;

/** A stored row for a browser. `raw`: for the page where the signature is edited, as text. */
function guardSignatureRow(row, { raw = false } = {}) {
  if (!signatureBlocked(row.signature_html)) return row;
  return { ...row, signature_html: '', signature_blocked: true, ...(raw && { signature_html_raw: String(row.signature_html) }) };
}

module.exports = { checkSignatureHtml, signatureBlocked, guardSignatureRow, TAGS, ANY_TAG, MAX_ELEMENTS };
