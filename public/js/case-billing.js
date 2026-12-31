// public/js/case-billing.js — the case page's Billing tab (billing arc, B1c).
//
// Read-only: what GET /api/cases/:id/billing says about this case. Loaded by
// case.html; uses its P (the shell window), E, escText and caseID. Every key of
// the answer may be missing (an empty answer draws an empty tab, not an error).
//
// Amounts arrive in minor units with their currency. Entries on a void invoice
// are not in "owed": the server leaves them out and marks the invoice.

(function () {
  'use strict';

  var loading = false;

  function esc(s) { return escText(s == null ? '' : String(s)); }

  // 12345, 'USD' → $123.45. The currency's own number of decimals; a code Intl
  // does not know is shown as the code and the number.
  function blMoney(minor, currency) {
    var n = Number(minor) || 0;
    try {
      var f = new Intl.NumberFormat('en-US', { style: 'currency', currency: currency || 'USD' });
      return f.format(n / Math.pow(10, f.resolvedOptions().maximumFractionDigits));
    } catch (_) {
      return (currency || '') + ' ' + (n / 100).toFixed(2);
    }
  }

  // 'YYYY-MM-DD' → M/D/YYYY, by string: no Date, so no zone can move the day.
  function blDay(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || '');
    return m ? Number(m[2]) + '/' + Number(m[3]) + '/' + m[1] : '';
  }

  // a moment with no ledger day (an attempt that moved no money): the viewer's own day
  function blLocalDay(iso) {
    var d = iso ? new Date(iso) : null;
    return d && !isNaN(d) ? (d.getMonth() + 1) + '/' + d.getDate() + '/' + d.getFullYear() : '';
  }

  function cells(list) {
    return '<tr' + (list.cls ? ' class="' + list.cls + '"' : '') + '>' + list.map(function (c) {
      return '<td' + (c && c.num ? ' class="bl-num"' : '') + '>' + (c && c.html != null ? c.html : esc(c)) + '</td>';
    }).join('') + '</tr>';
  }
  function num(html) { return { num: true, html: html }; }
  function row(cls, list) { list.cls = cls; return cells(list); }
  function empty(cols, text) { return '<tr><td colspan="' + cols + '" class="bl-none">' + esc(text) + '</td></tr>'; }

  // a body's first row is its headings (case.html says why they sit in the body): keep it
  function fill(id, rowsHtml) {
    var body = E(id), head = body.rows[0] && body.rows[0].querySelector('th') ? body.rows[0].outerHTML : '';
    body.innerHTML = head + rowsHtml;
  }

  function blRender(b) {
    b = b || {};
    var totals = b.totals || [], invoices = b.invoices || [], charges = b.charges || [], payments = b.payments || [];

    var note = '';
    if (b.imported) {
      var at = b.imported.newest_row_at ? new Date(b.imported.newest_row_at) : null;
      var when = at && !isNaN(at) ? at.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : null;
      note = 'Copied from Clio by an import that is run by hand' + (when ? '; the newest row it copied, on any case, was written ' + esc(when) : '') +
        '. Clio is still the record: anything entered there since the last import is not here. Nothing on this tab can be changed.';
    }
    E('blNote').innerHTML = note;
    E('blNote').hidden = !note;

    E('blTotals').innerHTML = totals.length ? totals.map(function (t) {
      var parts = '<span class="bl-total"><span class="bl-total-label">Owed</span> <strong>' + esc(blMoney(t.owed_minor, t.currency)) + '</strong></span>';
      if (t.held_minor) parts += '<span class="bl-total"><span class="bl-total-label">Held</span> <strong>' + esc(blMoney(t.held_minor, t.currency)) + '</strong></span>';
      if (t.not_counted_minor) parts += '<span class="bl-total bl-muted"><span class="bl-total-label">On void invoices, not counted</span> ' + esc(blMoney(t.not_counted_minor, t.currency)) + '</span>';
      return '<div class="bl-total-row">' + parts + '</div>';
    }).join('') : '<div class="ct-msg">No billing on this case.</div>';

    fill('blInvoiceRows', invoices.length ? invoices.map(function (i) {
      var dead = i.counted === false;
      return row(dead ? 'bl-void' : '', [
        i.number || (i.other_number ? i.other_number + ' (void)' : '—'),
        blDay(i.issued_date), blDay(i.due_date), i.state,
        (i.payer && i.payer.name) || '',
        num(esc(blMoney(i.charged_minor, i.currency))),
        num(esc(blMoney(i.paid_minor, i.currency))),
        num(esc(blMoney(i.balance_minor, i.currency)) + (dead && (i.balance_minor || i.entries) ? ' <span class="bl-flag">not counted</span>' : '')),
      ]);
    }).join('') : empty(8, 'No invoices.'));

    fill('blPaymentRows', payments.length ? payments.map(function (p) {
      var dead = p.counted === false;
      // a payment may be spread over cases: say how much of it is on this one
      var part = p.state === 'succeeded' && p.applied_minor != null && (Number(p.applied_minor) || 0) + (Number(p.held_minor) || 0) !== Number(p.amount_minor);
      return row(p.state === 'succeeded' && !dead ? '' : 'bl-void', [
        blDay(p.received_date) || blLocalDay(p.received_at), p.kind === 'payment' ? '' : p.kind, p.state + (p.failure_category ? ' (' + p.failure_category + ')' : ''),
        (p.applied_to || []).join(', ') + (dead ? ' (void)' : ''), [p.method, p.note].filter(Boolean).join(' — '),
        num(esc(blMoney(p.amount_minor, p.currency)) + (dead ? ' <span class="bl-flag">not counted</span>' : '') +
          (part ? ' <span class="bl-flag">' + esc(blMoney((Number(p.applied_minor) || 0) + (Number(p.held_minor) || 0), p.currency)) + ' on this case</span>' : '')),
      ]);
    }).join('') : empty(6, 'No payments.'));

    fill('blChargeRows', charges.length ? charges.map(function (c) {
      return row(c.counted === false ? 'bl-void' : '', [
        blDay(c.charge_date), c.invoice_number || '', c.kind + (c.posted === false ? ' (draft)' : c.reversed ? ' (reversed)' : ''), c.description || '',
        num(esc(c.quantity != null && Number(c.quantity) !== 1 ? String(c.quantity) : '')),
        num(esc(blMoney(c.amount_minor, c.currency))),
      ]);
    }).join('') : empty(6, 'No charges.'));

    E('blBody').hidden = false;
  }

  async function blLoad() {
    if (loading) return;
    loading = true;
    E('blMsg').innerHTML = '<div class="ct-msg">Loading…</div>';
    try {
      var data = await P.apiSend('/api/cases/' + encodeURIComponent(caseID) + '/billing', 'GET');
      E('blMsg').innerHTML = '';
      blRender((data && data.billing) || {});
    } catch (err) {
      console.error('[billing] load failed:', err && err.message);
      E('blBody').hidden = true;
      E('blNote').hidden = true;
      // never leave the last case's or the last load's rows under an error
      ['blInvoiceRows', 'blPaymentRows', 'blChargeRows'].forEach(function (id) { fill(id, ''); });
      E('blMsg').innerHTML = '<div class="ct-err">Billing unavailable: ' + esc(err && err.message) + '</div>';
    } finally {
      loading = false;
    }
  }

  // every entry reloads: the tab is small and an import may have run since
  window.blEnter = blLoad;
  window.blLoad = blLoad;
  window.blRender = blRender;
  window.blMoney = blMoney;
  window.blDay = blDay;
})();
