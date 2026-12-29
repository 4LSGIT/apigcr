// public/js/paymentOptions.js
//
// The "Send Payment Options" message of the two sending forms
// (public/sendingform.html, public/sendingform-bk.html).
//
// The wording is the firm's own: the "Payment options text" setting
// (fe-payment_options_text, Firm tab), which reaches a pane as
// firmData.settings.payment_options_text. It used to be one firm's payment
// details written into both forms, so every firm's staff would have sent them.
// A firm that has not written its text has no payment message: the forms hide
// the section and send nothing.
//
//   ycPaymentOptions.text(settings)  the stored text, trimmed, '' when unset
//   ycPaymentOptions.html(text)      the same message for an email body
//
// html() is built from the text and nothing else, so the email and the SMS
// always say the same thing. Everything is written as text (escaped). Blank
// lines separate paragraphs; a run of lines starting with "-", "*" or "•" is a
// bullet list; an http(s) address becomes a link to itself.

(function (root) {
  'use strict';

  function text(settings) {
    var v = settings && settings.payment_options_text;
    return typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim() : '';
  }

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // One line of text → escaped HTML, each http(s) address a link. A full stop,
  // comma or closing bracket that ends the address belongs to the sentence.
  function line(s) {
    var out = '', rest = String(s), m;
    var URL = /https?:\/\/[^\s<>"']+/i;
    while ((m = URL.exec(rest))) {
      var url = m[0].replace(/[.,;:!?)\]]+$/, '');
      out += esc(rest.slice(0, m.index)) + '<a href="' + esc(url) + '">' + esc(url) + '</a>';
      rest = rest.slice(m.index + url.length);
    }
    return out + esc(rest);
  }

  var BULLET = /^\s*[-*\u2022]\s+/;

  function html(t) {
    var lines = String(t == null ? '' : t).replace(/\r\n?/g, '\n').split('\n');
    var out = [], para = [], list = [];
    function flush() {
      if (para.length) { out.push('<p>' + para.map(line).join('<br>') + '</p>'); para = []; }
      if (list.length) { out.push('<ul>' + list.map(function (l) { return '<li>' + line(l) + '</li>'; }).join('') + '</ul>'); list = []; }
    }
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i];
      if (!l.trim()) { flush(); continue; }
      if (BULLET.test(l)) {
        if (para.length) flush();
        list.push(l.replace(BULLET, '').trim());
      } else {
        if (list.length) flush();
        para.push(l.trim());
      }
    }
    flush();
    return out.join('\n');
  }

  root.ycPaymentOptions = { text: text, html: html };
})(typeof window !== 'undefined' ? window : globalThis);
