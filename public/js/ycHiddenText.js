/* public/js/ycHiddenText.js — characters a reader cannot see, SHOWN.
 *
 *   window.ycHiddenText.scan(text, keep?)        → { text, n }
 *   window.ycHiddenText.visible(text, keep?)     → the text with each hidden character written as ⟨U+XXXX⟩
 *   window.ycHiddenText.hiddenCount(text, keep?) → how many there were
 *   window.ycHiddenText.hasOtherLetters(text)    → does it hold a letter outside A–Z
 *
 * ONE definition for every place that shows a person text they are asked to judge and did not write: a filed
 * snippet (the snippet view) and the request a sealed run asks to send outside (public/js/ycSealedBox.js). Two copies would drift, and the gap between them is where a character hides.
 *
 * What is SHOWN rather than drawn, by code point (the `u` flag: one match is one character, astral ones
 * included): C0 and C1 controls and DEL; no-break and other unusual spaces (U+00A0, U+1680, U+2000–200A,
 * U+202F, U+205F, U+3000); soft hyphen; the combining grapheme joiner; the bidirectional controls (U+061C,
 * U+200E/F, U+202A–202E, U+2066–2069); zero-width and invisible characters (U+200B–200D, U+2060–206F, U+FEFF);
 * line and paragraph separators; the Hangul and Khmer fillers; Mongolian and Unicode variation selectors;
 * interlinear annotation and musical controls; the tag characters; and a surrogate with no partner.
 *
 * An aid to the reader. It is not a check that text is harmless, and nothing here says so. Pure: no DOM, no state.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined') return;

  var HIDDEN = /[\u0000-\u001f\u007f-\u00a0\u00ad\u034f\u061c\u115f\u1160\u1680\u17b4\u17b5\u180b-\u180f\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\u3164\ud800-\udfff\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\u{1d173}-\u{1d17a}\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;
  // A letter that is not A–Z or a–z.
  var OTHER_LETTER = /[^\P{L}A-Za-z]/u;
  function mark(ch) { return '\u27e8U+' + ('0000' + ch.codePointAt(0).toString(16).toUpperCase()).slice(-6).replace(/^0{1,2}(?=[0-9A-F]{4})/, '') + '\u27e9'; }
  /**
   * → { text, n }: `v` with every hidden character shown, and how many there were. `keep` = the characters let
   * through as they are; a carriage return in `keep` is let through ONLY as the first half of \r\n.
   */
  function scan(v, keep) {
    var n = 0;
    var text = String(v == null ? '' : v).replace(HIDDEN, function (ch, at, all) {
      if (keep && keep.indexOf(ch) !== -1 && (ch !== '\r' || all.charAt(at + 1) === '\n')) return ch;
      n++;
      return mark(ch);
    });
    return { text: text, n: n };
  }
  function visible(v, keep) { return scan(v, keep).text; }
  function hiddenCount(v, keep) { return scan(v, keep).n; }
  function hasOtherLetters(v) { return OTHER_LETTER.test(String(v == null ? '' : v)); }

  window.ycHiddenText = Object.freeze({ scan: scan, visible: visible, hiddenCount: hiddenCount, hasOtherLetters: hasOtherLetters });
})();
