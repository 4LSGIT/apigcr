/* public/js/signatureBlock.js — a sender's stored signature, put into a page.
 *
 * Loaded by communicate.html and campaign.html AFTER
 * /js/vendor/purify-3.4.16.min.js. Exposes window.YCSignature.
 *
 * A signature is HTML somebody else typed. The server refuses to store or serve one
 * that could run code (lib/signatureHtml.js); this is the page's own guard, for one
 * that got past it. No page gives a signature to innerHTML itself
 * (tests/signatureSinks.sweep.test.js).
 *
 * NOT js/mailRender.js, though both use DOMPurify: that one makes a frame to READ a
 * stranger's mail (remote images off, links rewritten, a whole document). This block
 * is edited in place and its innerHTML IS what gets sent, so nothing is added to an
 * allowed signature: a link is not given a target, which would go out in the mail. The
 * live ones, and what scripts/gen_signatures.js makes, come out exactly as innerHTML
 * made them. Some other allowed input is tidied in ways nobody sees: space around an
 * attribute's value goes, and so does the empty <p> a stray </p> makes.
 *
 * A link in the block is there to be edited, so a click never follows it. A browser
 * sees to that while the link IS editable, which CSS can undo (user-modify, interactivity;
 * `all` goes with them, though Chromium leaves user-modify out of `all`), so those go, and the block
 * also stops the click itself.
 *
 * The lists are lib/signatureHtml.js's (tests/signatureBlock.pane.test.js holds them equal).
 */
(function (root) {
  'use strict';

  var TAGS = ['a', 'b', 'strong', 'i', 'em', 'u', 's', 'span', 'div', 'p', 'br', 'hr', 'img', 'table', 'thead', 'tbody',
    'tfoot', 'tr', 'td', 'th', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'font', 'center',
    'small', 'sub', 'sup'];
  var ATTRS = ['style', 'title', 'dir', 'lang', 'role', 'href', 'target', 'rel', 'src', 'alt', 'width', 'height', 'border',
    'align', 'valign', 'cellpadding', 'cellspacing', 'bgcolor', 'colspan', 'rowspan', 'color', 'face', 'size'];
  var HREF = /^\s*(?:https?:\/\/|mailto:|tel:)/i;
  var SRC = /^\s*https?:\/\//i;
  var MAX_LENGTH = 65535, MAX_ELEMENTS = 2000;   // the server's
  var MAX_COPIES = 100000;   // 220 links would be under it; the live signatures have two or three

  function checkNode(node) {
    if (!node.getAttribute) return;
    if (node.hasAttribute('href') && !HREF.test(node.getAttribute('href'))) node.removeAttribute('href');
    if (node.hasAttribute('src') && !SRC.test(node.getAttribute('src'))) node.removeAttribute('src');
    if (node.hasAttribute('target') && !/^_blank$/i.test(node.getAttribute('target'))) node.removeAttribute('target');
    if (node.hasAttribute('rel') && /(?:^|\s)opener(?:\s|$)/i.test(node.getAttribute('rel'))) node.removeAttribute('rel');
    // Nothing in it may stop being editable (a link would work), or be laid over the page.
    if (node.style) ['all', 'interactivity', 'user-modify', '-webkit-user-modify', '-moz-user-modify'].forEach(function (p) {
      if (node.style.getPropertyValue(p)) node.style.removeProperty(p);
    });
    if (node.style && !/^(?:static|relative|)$/.test(node.style.position)) node.style.removeProperty('position');
  }

  function stopLink(e) {
    if (e.target.closest && e.target.closest('a')) e.preventDefault();
  }

  /**
   * A short text can make millions of elements: a new tag opens the formatting elements
   * before it again. Tags times formatting tags is refused first, because past that even
   * the browser's own parse takes seconds; what is left is parsed (inert) and counted.
   * The product is crude on purpose, and refuses dense markup that would make no copies
   * (a table of 30 rows with six formatting tags in each, 230 links). To tell the two
   * apart takes the parser's own rules, and a model of those was fooled four ways in review.
   */
  function tooBig(html) {
    var count = function (re) { return (html.match(re) || []).length; };
    return html.length > MAX_LENGTH
      || count(/</g) * count(/<(?:a|b|big|code|em|font|i|nobr|s|small|strike|strong|tt|u)\b/gi) > MAX_COPIES
      || new root.DOMParser().parseFromString(html, 'text/html').getElementsByTagName('*').length > MAX_ELEMENTS + 3;   // html, head, body
  }

  /**
   * Fill `block` with the signature. → false, and an empty block, when it could not
   * be cleaned (DOMPurify did not load, or it is too big): never the HTML as it came.
   * YCSignature.tooBig then says which of the two it was.
   */
  function paint(block, html) {
    block.replaceChildren();
    api.tooBig = false;
    // The same function each time, so a block has it once.
    // On the way down (true), so that nothing inside can keep the click from it.
    block.addEventListener('click', stopLink, true);
    block.addEventListener('auxclick', stopLink, true);
    try {
      api.tooBig = tooBig(String(html));
      if (api.tooBig) return false;
      var purify = root.DOMPurify(root);   // an instance of our own: the hook stays here
      if (!purify.isSupported) return false;
      purify.addHook('afterSanitizeAttributes', checkNode);
      var clean = purify.sanitize(String(html), {
        ALLOWED_TAGS: TAGS, ALLOWED_ATTR: ATTRS, ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false, RETURN_DOM_FRAGMENT: true,
      });
      block.appendChild(block.ownerDocument.importNode(clean, true));
      return true;
    } catch (err) {
      block.replaceChildren();
      console.error('[signature] not shown:', err);
      return false;
    }
  }

  var api = { paint: paint, tooBig: false, TAGS: TAGS, ATTRS: ATTRS, MAX_ELEMENTS: MAX_ELEMENTS };
  root.YCSignature = api;
})(window);
