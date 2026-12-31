// public/js/billing-temp.js — TEMPORARY, with public/billingTemp.html (read its
// header). Draws GET /api/billing/receivables. Uses scripts.js's P (the shell
// window), E, escText, escAttr and fileLinkHtml, and csvSafe.js's ycCsvSafe.

(function () {
  'use strict';

  // The custom fields in which this firm keeps Clio's ids, and where Clio shows
  // each. This is the page's one piece of firm knowledge, and why it is temporary.
  var CASE_FIELD = 'cf_clio_matter';
  var CONTACT_FIELD = 'cf_clio_id';
  var CLIO = 'https://app.clio.com/nc/#/';

  var all = [];       // the answer's rows
  var shown = [];     // what the filters leave
  var loading = false;
  var known = false;  // false until a load answered: a failed load draws no rows and no "No billing yet."

  function esc(s) { return escText(s == null ? '' : String(s)); }

  function btMoney(minor, currency) {
    var n = Number(minor) || 0;
    try {
      var f = new Intl.NumberFormat('en-US', { style: 'currency', currency: currency || 'USD' });
      return f.format(n / Math.pow(10, f.resolvedOptions().maximumFractionDigits));
    } catch (_) {
      return (currency || '') + ' ' + (n / 100).toFixed(2);
    }
  }
  // 'YYYY-MM-DD' → M/D/YYYY, by string: no Date, so no zone can move the day.
  function btDay(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || '');
    return m ? Number(m[2]) + '/' + Number(m[3]) + '/' + m[1] : '';
  }
  function today() {
    var d = new Date(), p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  // a Clio id is digits; anything else is shown as text and never made a link
  function clioLink(kind, id) {
    if (id == null || id === '') return '';
    if (!/^\d{1,20}$/.test(String(id))) return esc(id);
    return '<a href="' + escAttr(CLIO + kind + '/' + id) + '" target="_blank" rel="noopener noreferrer">' + esc(id) + '</a>';
  }

  function matches(r, needle) {
    if (!needle) return true;
    var c = r.case || {}, p = r.payer || {};
    return [r.case_id, c.case_number, c.case_type, c.case_stage, c.case_status, c.other_id, p.name, p.other_id]
      .some(function (v) { return v != null && String(v).toLowerCase().indexOf(needle) !== -1; });
  }

  function btDraw() {
    var owing = E('btOwing').checked, needle = E('btFind').value.trim().toLowerCase(), now = today();
    shown = all.filter(function (r) { return (!owing || Number(r.owed_minor) > 0) && matches(r, needle); });
    E('btCsv').disabled = !shown.length;
    E('btRows').innerHTML = !known ? '' : shown.length ? shown.map(function (r) {
      var c = r.case || {}, p = r.payer || {};
      var caseText = r.case_id == null ? '' : (c.case_number ? c.case_number + ' (' + r.case_id + ')' : String(r.case_id));
      var late = r.oldest_due_date && r.oldest_due_date < now;
      return '<tr>' +
        '<td>' + (r.case_id == null ? '<span class="bt-muted">no case</span>' : fileLinkHtml(caseText, 'case', r.case_id + '&tab=billing', caseText, 'Open the case on its Billing tab')) + '</td>' +
        '<td>' + (r.payer_contact_id == null ? '' : fileLinkHtml(p.name || ('Contact ' + r.payer_contact_id), 'client', String(r.payer_contact_id), p.name || ('Contact ' + r.payer_contact_id))) + '</td>' +
        '<td>' + esc([c.case_stage, c.case_status].filter(Boolean).join(' · ')) + '</td>' +
        '<td>' + clioLink('matters', c.other_id) + '</td>' +
        '<td>' + clioLink('contacts', p.other_id) + '</td>' +
        '<td class="bt-num">' + esc(btMoney(r.charged_minor, r.currency)) + '</td>' +
        '<td class="bt-num">' + esc(btMoney(r.paid_minor, r.currency)) + '</td>' +
        '<td class="bt-num bt-owed">' + esc(btMoney(r.owed_minor, r.currency)) + '</td>' +
        '<td>' + esc(btDay(r.last_payment_date) || '—') + '</td>' +
        '<td class="bt-num">' + esc(r.open_invoices == null ? '' : r.open_invoices) + '</td>' +
        '<td' + (late ? ' class="bt-late"' : '') + '>' + esc(btDay(r.oldest_due_date)) + (late ? ' (past due)' : '') + '</td>' +
        '</tr>';
    }).join('') : '<tr><td colspan="11" class="bt-muted">' + (all.length ? 'No row matches.' : 'No billing yet.') + '</td></tr>';
  }

  function btRender(data) {
    data = data || {};
    known = true;
    all = data.rows || [];
    var at = data.imported && data.imported.newest_row_at ? new Date(data.imported.newest_row_at) : null;
    E('btWhen').textContent = at && !isNaN(at) ? '; the newest row it copied was written ' + at.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
    E('btTotals').innerHTML = (data.totals || []).map(function (t) {
      return '<span><span class="bt-label">Owed</span> <strong>' + esc(btMoney(t.owed_minor, t.currency)) + '</strong> <span class="bt-muted">on ' + esc(t.owing_rows) + ' row' + (Number(t.owing_rows) === 1 ? '' : 's') + '</span></span>' +
        (Number(t.credit_minor) ? '<span class="bt-muted"><span class="bt-label">Overpaid, not netted</span> ' + esc(btMoney(t.credit_minor, t.currency)) + '</span>' : '');
    }).join('');
    btDraw();
  }

  async function btLoad() {
    if (loading) return;
    loading = true;
    E('btMsg').innerHTML = '<div class="bt-msg">Loading…</div>';
    try {
      var data = await P.apiSend('/api/billing/receivables', 'GET', { case_field: CASE_FIELD, contact_field: CONTACT_FIELD });
      E('btMsg').innerHTML = '';
      btRender(data);
    } catch (err) {
      console.error('[billing-temp] load failed:', err && err.message);
      // nothing is known: no rows, no totals, and no sentence saying there is no billing
      all = []; known = false;
      E('btTotals').innerHTML = '';
      btDraw();
      E('btMsg').innerHTML = '<div class="bt-err">Billing unavailable: ' + esc(err && err.message) + '</div>';
    } finally {
      loading = false;
    }
  }

  // The rows on screen, as a spreadsheet reads them: amounts as plain numbers.
  function btCsvText() {
    var head = ['Case', 'Case number', 'Client billed', 'Stage', 'Status', 'Clio matter', 'Clio contact', 'Currency', 'Charged', 'Paid or credited', 'Owed', 'Not counted (void bills)', 'Last payment', 'Unpaid bills', 'Oldest due'];
    var amount = function (minor, currency) {
      var d = 2;
      try { d = new Intl.NumberFormat('en-US', { style: 'currency', currency: currency || 'USD' }).resolvedOptions().maximumFractionDigits; } catch (_) { /* two */ }
      return ((Number(minor) || 0) / Math.pow(10, d)).toFixed(d);
    };
    return [ycCsvSafe.line(head)].concat(shown.map(function (r) {
      var c = r.case || {}, p = r.payer || {};
      return ycCsvSafe.line([r.case_id, c.case_number, p.name, c.case_stage, c.case_status, c.other_id, p.other_id, r.currency,
        amount(r.charged_minor, r.currency), amount(r.paid_minor, r.currency), amount(r.owed_minor, r.currency), amount(r.not_counted_minor, r.currency),
        r.last_payment_date, r.open_invoices, r.oldest_due_date].map(function (v) { return v == null ? '' : v; }));
    })).join('\n');
  }
  function btDownload() {
    if (!shown.length) return;
    var a = document.createElement('a');
    // the mark at the start lets a spreadsheet read accented names as UTF-8
    a.href = URL.createObjectURL(new Blob(['\uFEFF' + btCsvText()], { type: 'text/csv;charset=utf-8;' }));
    a.download = 'who-owes_' + today() + '.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  }

  window.btLoad = btLoad;
  window.btRender = btRender;
  window.btCsvText = btCsvText;

  E('btOwing').addEventListener('change', btDraw);
  E('btFind').addEventListener('input', btDraw);
  E('btCsv').addEventListener('click', btDownload);
  E('btReload').addEventListener('click', btLoad);

  (function waitForParent() {
    if (P && P.apiSend) return btLoad();
    setTimeout(waitForParent, 100);
  })();
})();
