/**
 * /forms/hooks/vehicle_value.js — Vehicle value wizard for a vehicles repeater.
 * Shared hook file, not tied to one form: the caller says which fields to use.
 *
 *   window.ycVehicleValue.wire(form, container, opts)
 *
 * Per row, a "Look up" button beside the value field opens a one-question-per-
 * screen popup: plate/VIN -> vehicle -> mileage -> ZIP -> condition -> the
 * valuation site (open + copy chips) -> values, then writes the row.
 *
 * opts (all optional; every group merges over the defaults below):
 *   fields:  row input names — { id, year, makeModel, mileage, value, basis }.
 *            A name with no input in the row is skipped.
 *   context: form-level input names used only to prefill —
 *            { zip, state } (the owner's ZIP and 2-letter state).
 *   defaultState: 2-letter plate state used when neither the row's saved basis
 *            nor context.state gives one. Default: none — the user picks.
 *   site:    the valuation site the user reads the number from —
 *            { name, url, linkText, conditionHint }. `name` labels the steps
 *            and prefixes the basis line. Default: Kelley Blue Book.
 *
 * Callers: the `issn` template's `code` (loadHook, then wire with its
 * VEHICLE_VALUE config) and the hand-built forms/issn.html (script tag).
 *
 * Free by design: VINs decode through NHTSA vPIC (Access-Control-Allow-Origin
 * *); plates are carried to the site as typed. No value is fetched here — the
 * user reads it off the site and types it in.
 *
 * The popup lives on document.body, OUTSIDE form.el, so its inputs are
 * invisible to collect()/isDirty(). Row writes fire bubbling input+change so
 * dirty marking and autosave see them. Row inputs must each sit in a .yc-field.
 */
(function (w) {
  'use strict';
  if (w.ycVehicleValue) return;

  var VV = {
    STATES: 'AL AK AZ AR CA CO CT DC DE FL GA HI IA ID IL IN KS KY LA MA MD ME MI MN MO MS MT NC ND NE NH NJ NM NV NY OH OK OR PA RI SC SD TN TX UT VA VT WA WI WV WY'.split(' '),
    CONDS: ['Excellent', 'Very Good', 'Good', 'Fair'],
    VPIC: 'https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValues/',
    isVin: function (v) { return /^[A-HJ-NPR-Z0-9]{17}$/i.test(String(v || '')); },
    digits: function (v) { return String(v == null ? '' : v).replace(/\D/g, ''); },
    num: function (d) { return Number(d).toLocaleString('en-US'); },
    money: function (d) { return '$' + Number(d).toLocaleString('en-US'); },
    make: function (m) {   // "MERCEDES-BENZ" -> "Mercedes-Benz"; BMW/GMC/RAM stay
      return String(m).split(/([\s-])/).map(function (w) {
        return w.length > 3 ? w.charAt(0) + w.slice(1).toLowerCase() : w;
      }).join('');
    },
    today: function () {
      var d = new Date(), p = function (n) { return (n < 10 ? '0' : '') + n; };
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
    },
    copy: function (t) {
      t = String(t);
      var fb = function () {
        var a = vvEl('textarea', { value: t, style: 'position:fixed;top:0;opacity:0' });
        document.body.appendChild(a); a.select();
        try { document.execCommand('copy'); } catch (e) { /* nothing else to try */ }
        a.remove();
      };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t).catch(fb);
      else fb();
    },
    store: function (k, v) {
      try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); }
      catch (e) { return null; }
    },
  };

  var DEFAULTS = {
    fields:  { id: 'vin_plate', year: 'vehicle_year', makeModel: 'make_model', mileage: 'mileage', value: 'value_kbb', basis: 'value_basis' },
    context: { zip: 'client_zip', state: 'client_state' },
    defaultState: '',
    site: {
      name: 'KBB',
      url: 'https://www.kbb.com/whats-my-car-worth/',
      linkText: 'Open KBB — What’s My Car Worth? ↗',
      conditionHint: 'KBB says most cars are in Good condition.',
    },
  };
  // Shallow-merge each option group over its defaults; unknown keys are ignored.
  function vvOpts(o) {
    o = o || {};
    var out = { defaultState: String(o.defaultState || DEFAULTS.defaultState).toUpperCase() };
    ['fields', 'context', 'site'].forEach(function (g) {
      out[g] = {};
      Object.keys(DEFAULTS[g]).forEach(function (k) {
        var v = o[g] && o[g][k];
        out[g][k] = (typeof v === 'string' && v) ? v : DEFAULTS[g][k];
      });
    });
    // A custom site without its own link text / hint must not inherit KBB's.
    if (o.site && o.site.name && o.site.name !== DEFAULTS.site.name) {
      if (!o.site.linkText) out.site.linkText = 'Open ' + out.site.name + ' ↗';
      if (!o.site.conditionHint) out.site.conditionHint = '';
    }
    if (VV.STATES.indexOf(out.defaultState) < 0) out.defaultState = '';
    return out;
  }

  // Tiny DOM builder. Text always goes through textContent — never innerHTML.
  function vvEl(tag, a, kids) {
    var e = document.createElement(tag);
    Object.keys(a || {}).forEach(function (k) {
      var v = a[k];
      if (v == null || v === false) return;
      if (k === 'text') e.textContent = v;
      else if (k === 'value') e.value = v;
      else if (k === 'on') Object.keys(v).forEach(function (ev) { e.addEventListener(ev, v[ev]); });
      else e.setAttribute(k, v);
    });
    (kids || []).forEach(function (c) {
      if (c != null) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return e;
  }

  function vvCss() {
    if (document.getElementById('vvCss')) return;
    var A = 'var(--accent,#0d6efd)', B = 'var(--border-strong,#bbb)', M = 'var(--text-muted,#666)';
    document.head.appendChild(vvEl('style', { id: 'vvCss', text: [
      '.vv-btn{display:block;margin-top:4px;padding:2px 8px;font-size:.78rem;border:1px solid ' + A + ';background:transparent;color:' + A + ';border-radius:4px;cursor:pointer}',
      '.vv-btn:hover{background:' + A + ';color:#fff}',
      '.vv-ov{position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:10000;display:flex;align-items:flex-start;justify-content:center;padding-top:8vh}',
      '.vv-card{background:var(--surface,#fff);color:var(--text,#222);width:min(460px,94vw);border-radius:8px;box-shadow:0 10px 30px rgba(0,0,0,.25);font-size:.9rem}',
      '.vv-hd{display:flex;justify-content:space-between;align-items:center;padding:10px 14px;border-bottom:1px solid var(--border,#ddd);color:' + M + ';font-size:.8rem}',
      '.vv-x{border:0;background:none;font-size:1.3rem;line-height:1;cursor:pointer;color:inherit}',
      '.vv-bd{padding:16px 14px 6px;min-height:150px}',
      '.vv-q{font-size:1.1rem;font-weight:600;margin-bottom:10px}',
      '.vv-in{width:100%;box-sizing:border-box;padding:7px 9px;border:1px solid ' + B + ';border-radius:4px;font-size:1rem;background:var(--surface,#fff);color:inherit;margin-bottom:8px}',
      '.vv-line{display:flex;gap:8px}.vv-line .vv-sm{flex:none;width:96px}',
      '.vv-note{font-size:.8rem;color:' + M + ';margin:2px 0 6px}',
      '.vv-warn{font-size:.82rem;color:var(--warn,#b26a00);margin-bottom:8px}',
      '.vv-err{min-height:1.2em;padding:0 14px;color:var(--danger,#c00);font-size:.82rem}',
      '.vv-ft{display:flex;justify-content:space-between;padding:10px 14px;border-top:1px solid var(--border,#ddd)}',
      '.vv-b1,.vv-b2{padding:7px 16px;border-radius:4px;cursor:pointer;font-size:.9rem}',
      '.vv-b1{background:' + A + ';color:#fff;border:1px solid ' + A + '}.vv-b1:disabled{opacity:.6;cursor:default}',
      '.vv-b2{background:transparent;color:inherit;border:1px solid ' + B + '}',
      'a.vv-b1{display:inline-block;text-decoration:none;margin-bottom:8px}',
      '.vv-seg{display:flex;gap:6px;margin-bottom:10px}.vv-seg.vv-col{flex-direction:column}',
      '.vv-seg button{flex:1;padding:8px;border:1px solid ' + B + ';background:transparent;color:inherit;border-radius:4px;cursor:pointer;font-size:.95rem}',
      '.vv-seg button.on{background:' + A + ';border-color:' + A + ';color:#fff}',
      '.vv-chips{display:flex;flex-wrap:wrap;gap:6px}',
      '.vv-chip{display:flex;flex-direction:column;align-items:flex-start;padding:5px 9px;border:1px solid ' + B + ';border-radius:4px;background:var(--surface-2,#f6f6f6);color:inherit;cursor:pointer;font-size:.9rem}',
      '.vv-chip small{font-size:.7rem;color:' + M + '}',
      '.vv-chip.ok{border-color:var(--ok,#198754);background:var(--ok-fill,#d1e7dd)}',
      '.vv-val{display:grid;grid-template-columns:auto 150px 1fr;align-items:center;gap:8px;margin-bottom:6px}.vv-val .vv-in{margin:0}',
    ].join('') }));
  }

  function vvAddBtn(form, item, opts) {
    if (item.querySelector('.vv-btn')) return;
    var val = item.querySelector('[name="' + opts.fields.value + '"]');
    var wrap = val && val.closest('.yc-field');
    if (!wrap) return;
    var b = vvEl('button', { type: 'button', class: 'vv-btn', title: 'Step-by-step ' + opts.site.name + ' lookup', text: 'Look up' });
    b.addEventListener('click', function () { vvOpen(form, item, opts); });
    wrap.insertBefore(b, wrap.querySelector('.yc-error'));
  }

  function vvOpen(form, item, opts) {
    if (document.querySelector('.vv-ov')) return;
    if (!opts || !opts.fields || !opts.site || !opts.context) opts = vvOpts(opts);
    var F = opts.fields, SITE = opts.site.name;
    vvCss();
    var rowVal = function (n) { var e = n && item.querySelector('[name="' + n + '"]'); return e ? String(e.value || '').trim() : ''; };
    var formVal = function (n) { var e = n && form.el.querySelector('[name="' + n + '"]'); return e ? String(e.value || '').trim() : ''; };

    // ── state, prefilled from the row / client / last basis ──
    var id = rowVal(F.id).toUpperCase().replace(/\s+/g, '');
    var mm = rowVal(F.makeModel), yr = rowVal(F.year);
    var ym = /^((?:19|20)\d{2})\s+(.+)$/.exec(mm);       // legacy "2024 chevy malibu"
    if (ym) { if (!yr) yr = ym[1]; mm = ym[2]; }
    var basis = rowVal(F.basis);
    var bCond = /\b(Excellent|Very Good|Good|Fair)\b/.exec(basis);
    var bSt = /\bplate \S+ ([A-Z]{2})\b/.exec(basis);
    var cs = formVal(opts.context.state).toUpperCase();
    var s = {
      mode: VV.isVin(id) ? 'vin' : 'plate', id: id,
      st: bSt ? bSt[1] : (VV.STATES.indexOf(cs) >= 0 ? cs : opts.defaultState),
      year: yr, mm: mm, trim: '',
      miles: VV.digits(rowVal(F.mileage)),
      zip: VV.digits(formVal(opts.context.zip)).slice(0, 5),
      cond: bCond ? bCond[1] : 'Good',
      pp: '', ti: '', use: VV.store('vvUse') === 'ti' ? 'ti' : 'pp',
      decoded: '', warn: '',
    };

    // ── shell ──
    var steps = [stepId, stepVehicle, stepMiles, stepZip, stepCond, stepKbb, stepValues];
    var i = 0, check = null, busy = false;
    var hd = vvEl('div', { class: 'vv-hd' });
    var bd = vvEl('div', { class: 'vv-bd' });
    var msg = vvEl('div', { class: 'vv-err' });
    var back = vvEl('button', { type: 'button', class: 'vv-b2', text: 'Back' });
    var next = vvEl('button', { type: 'button', class: 'vv-b1', text: 'Next' });
    var ov = vvEl('div', { class: 'vv-ov' }, [
      vvEl('div', { class: 'vv-card', role: 'dialog', 'aria-modal': 'true' },
        [hd, bd, msg, vvEl('div', { class: 'vv-ft' }, [back, next])]),
    ]);
    back.addEventListener('click', function () { if (i > 0 && !busy) { i--; show(); } });
    next.addEventListener('click', go);
    document.addEventListener('keydown', onKey);
    document.body.appendChild(ov);
    show();

    function onKey(e) {
      if (e.key === 'Escape') close();
      else if (e.key === 'Enter' && e.target.tagName !== 'BUTTON' && e.target.tagName !== 'A') { e.preventDefault(); go(); }
    }
    function close() { document.removeEventListener('keydown', onKey); ov.remove(); }
    function err(t) { msg.textContent = t; return false; }
    function q(t) { bd.appendChild(vvEl('div', { class: 'vv-q', text: t })); }
    function note(t, cls) { bd.appendChild(vvEl('div', { class: cls || 'vv-note', text: t })); }

    function show() {
      hd.textContent = '';
      hd.appendChild(vvEl('span', { text: 'Vehicle value · step ' + (i + 1) + ' of ' + steps.length }));
      hd.appendChild(vvEl('button', { type: 'button', class: 'vv-x', title: 'Close', text: '×', on: { click: close } }));
      bd.textContent = ''; msg.textContent = '';
      check = steps[i]();
      back.style.visibility = i ? '' : 'hidden';
      next.textContent = i === steps.length - 1 ? 'Save to vehicle row' : 'Next';
      var f = bd.querySelector('input,select');
      if (f) f.focus();
    }
    async function go() {
      if (busy) return;
      busy = true; next.disabled = true;
      try {
        if (check && (await check()) === false) return;
        if (i === steps.length - 1) { save(); close(); return; }
        i++; show();
      } finally { busy = false; next.disabled = false; }
    }

    // ── steps: each renders into bd and returns its validator (or null) ──
    function stepId() {
      var inp = vvEl('input', { class: 'vv-in', value: s.id, autocomplete: 'off' });
      var sel = vvEl('select', { class: 'vv-in vv-sm', title: 'Plate state' },
        [vvEl('option', { value: '', text: 'State' })].concat(VV.STATES.map(function (c) { return vvEl('option', { value: c, text: c }); })));
      sel.value = s.st;
      var seg = vvEl('div', { class: 'vv-seg' });
      var paint = function () {
        seg.textContent = '';
        [['plate', 'License plate'], ['vin', 'VIN']].forEach(function (o) {
          seg.appendChild(vvEl('button', { type: 'button', class: s.mode === o[0] ? 'on' : null, text: o[1],
            on: { click: function () { s.mode = o[0]; paint(); inp.focus(); } } }));
        });
        sel.style.display = s.mode === 'plate' ? '' : 'none';
        inp.placeholder = s.mode === 'plate' ? 'Plate number' : '17-character VIN';
      };
      paint();
      q('Plate or VIN?');
      bd.appendChild(seg);
      bd.appendChild(vvEl('div', { class: 'vv-line' }, [inp, sel]));
      note('Leave blank to look it up on ' + SITE + ' by year / make / model.');
      return async function () {
        s.id = inp.value.toUpperCase().replace(/\s+/g, ''); s.st = sel.value; s.warn = '';
        if (s.mode === 'plate' && s.id && !s.st) return err('Pick the plate’s state.');
        if (s.mode !== 'vin' || !s.id) return true;
        if (!VV.isVin(s.id)) return err('A VIN is 17 letters and digits (never I, O or Q).');
        if (s.decoded === s.id) return true;
        msg.textContent = 'Decoding VIN…';
        try {
          var r = await fetch(VV.VPIC + encodeURIComponent(s.id) + '?format=json');
          var d = ((await r.json()).Results || [])[0] || {};
          if (!d.ModelYear || !d.Make || !d.Model) {
            s.warn = 'NHTSA could not decode this VIN — enter the vehicle by hand.';
            return true;
          }
          s.year = d.ModelYear; s.mm = VV.make(d.Make) + ' ' + d.Model; s.trim = d.Trim || d.Series || '';
          s.decoded = s.id;
          if (String(d.ErrorCode || '0').split(',')[0] !== '0') {
            s.warn = 'Decoded, but NHTSA flags this VIN (' + String(d.ErrorText || '').split(';')[0] + '). Double-check it.';
          }
        } catch (e) {
          s.warn = 'VIN decoder unavailable — enter the vehicle by hand.';
        }
        return true;
      };
    }

    function stepVehicle() {
      var y = vvEl('input', { class: 'vv-in vv-sm', value: s.year, placeholder: 'Year', inputmode: 'numeric', maxlength: '4' });
      var m = vvEl('input', { class: 'vv-in', value: s.mm, placeholder: 'Make and model, e.g. Chevy Malibu' });
      var t = vvEl('input', { class: 'vv-in', value: s.trim, placeholder: 'Trim / style (optional)' });
      q('What vehicle is it?');
      if (s.warn) note(s.warn, 'vv-warn');
      else if (s.mode === 'vin' && s.id && s.decoded === s.id) note('Decoded from the VIN — confirm.');
      bd.appendChild(vvEl('div', { class: 'vv-line' }, [y, m]));
      bd.appendChild(t);
      return function () {
        s.year = VV.digits(y.value).slice(0, 4); s.mm = m.value.trim(); s.trim = t.value.trim();
        if (s.year && !/^(19|20)\d{2}$/.test(s.year)) return err('That year looks wrong.');
        if (!s.id && (!s.year || !s.mm)) return err('Without a plate or VIN, ' + SITE + ' needs the year and make / model.');
        return true;
      };
    }

    function stepMiles() {
      var x = vvEl('input', { class: 'vv-in', value: s.miles ? VV.num(s.miles) : '', inputmode: 'numeric', placeholder: 'e.g. 85,000' });
      q('Mileage?');
      bd.appendChild(x);
      note('A close estimate is fine.');
      return function () { s.miles = VV.digits(x.value); return s.miles ? true : err(SITE + ' needs the mileage.'); };
    }

    function stepZip() {
      var x = vvEl('input', { class: 'vv-in vv-sm', value: s.zip, inputmode: 'numeric', maxlength: '5' });
      q('ZIP code where the car is kept?');
      bd.appendChild(x);
      note('Defaults to the client’s ZIP.');
      return function () { s.zip = VV.digits(x.value); return /^\d{5}$/.test(s.zip) ? true : err('Enter a 5-digit ZIP.'); };
    }

    function stepCond() {
      q('Condition?');
      var seg = vvEl('div', { class: 'vv-seg vv-col' });
      VV.CONDS.forEach(function (c) {
        seg.appendChild(vvEl('button', { type: 'button', class: s.cond === c ? 'on' : null, text: c,
          on: { click: function () { s.cond = c; go(); } } }));
      });
      bd.appendChild(seg);
      note((opts.site.conditionHint ? opts.site.conditionHint + ' ' : '') + 'Pick the same one on ' + SITE + '.');
      return null;
    }

    function stepKbb() {
      q('Look it up on ' + SITE);
      bd.appendChild(vvEl('a', { class: 'vv-b1', href: opts.site.url, target: '_blank', rel: 'noopener noreferrer',
        text: opts.site.linkText }));
      note('Click a box to copy it, then paste it on ' + SITE + '.');
      var chips = vvEl('div', { class: 'vv-chips' });
      [[s.mode === 'vin' ? 'VIN' : 'Plate', s.id],
       ['State', s.mode === 'plate' && s.id ? s.st : ''],
       ['Vehicle', [s.year, s.mm, s.trim].filter(Boolean).join(' ')],
       ['Mileage', s.miles], ['ZIP', s.zip], ['Condition', s.cond]].forEach(function (p) {
        if (!p[1]) return;
        var c = vvEl('button', { type: 'button', class: 'vv-chip' }, [vvEl('small', { text: p[0] }), String(p[1])]);
        c.addEventListener('click', function () {
          VV.copy(p[1]); c.classList.add('ok');
          setTimeout(function () { c.classList.remove('ok'); }, 900);
        });
        chips.appendChild(c);
      });
      bd.appendChild(chips);
      return null;
    }

    function stepValues() {
      q('What does ' + SITE + ' show?');
      var line = function (label, key) {
        var inp = vvEl('input', { class: 'vv-in', value: s[key] ? VV.num(s[key]) : '', inputmode: 'numeric', placeholder: '$' });
        var r = vvEl('input', { type: 'radio', name: 'vv_use_radio', value: key });
        r.checked = s.use === key;
        r.addEventListener('change', function () { s.use = key; s.picked = true; });
        inp.addEventListener('input', function () { s[key] = VV.digits(inp.value); });
        bd.appendChild(vvEl('label', { class: 'vv-val' }, [r, vvEl('span', { text: label }), inp]));
      };
      line('Private Party Value', 'pp');
      line('Trade-In Value', 'ti');
      note('The selected one goes in the value field. Both are kept in the value basis.');
      return function () {
        if (!s.pp && !s.ti) return err('Enter at least one value from ' + SITE + '.');
        if (!s[s.use]) s.use = s.pp ? 'pp' : 'ti';
        return true;
      };
    }

    // ── write the row ──
    function save() {
      var lbl = { pp: 'private party', ti: 'trade-in' };
      var other = s.use === 'pp' ? 'ti' : 'pp';
      var basis = SITE + ' ' + lbl[s.use] + ' ' + VV.money(s[s.use])
        + (s[other] ? ' (' + lbl[other] + ' ' + VV.money(s[other]) + ')' : '')
        + ' · ' + s.cond + ' · ' + VV.num(s.miles) + ' mi · ZIP ' + s.zip
        + (s.id ? ' · ' + (s.mode === 'vin' ? 'VIN ' + s.id : 'plate ' + s.id + ' ' + s.st) : '')
        + ' · ' + VV.today();
      var put = function (name, v) {
        var e = name && item.querySelector('[name="' + name + '"]');
        if (!e || e.value === v) return;
        e.value = v;
        e.dispatchEvent(new Event('input', { bubbles: true }));
        e.dispatchEvent(new Event('change', { bubbles: true }));
      };
      put(F.id, s.id);
      put(F.year, s.year);
      if (s.mm) {
        var hasTrim = s.trim && s.mm.toLowerCase().indexOf(s.trim.toLowerCase()) !== -1;
        // No year field in this row → the year stays in front of the make / model.
        var yearEl = F.year && item.querySelector('[name="' + F.year + '"]');
        put(F.makeModel, (s.year && !yearEl ? s.year + ' ' : '') + s.mm + (s.trim && !hasTrim ? ' ' + s.trim : ''));
      }
      put(F.mileage, s.miles);
      put(F.value, s[s.use]);
      put(F.basis, basis);
      if (s.picked) VV.store('vvUse', s.use);   // remember explicit picks only
      if (form._toast) form._toast('success', 'Vehicle value filled in — Save the form to keep it');
    }
  }

  /**
   * Add a "Look up" button to every vehicle row in `container`, now and as rows
   * are added (Add button, populate() on refresh, draft restore). Idempotent:
   * the first call's opts stand. See the file header for opts.
   */
  function wire(form, container, opts) {
    if (!form || !form.el || !container || container.__vvWired) return;
    container.__vvWired = true;
    var o = vvOpts(opts);
    vvCss();   // the row button is styled from the start, not only once a popup has opened
    container.querySelectorAll('.yc-repeater-item').forEach(function (it) { vvAddBtn(form, it, o); });
    new MutationObserver(function (muts) {
      muts.forEach(function (m) {
        Array.prototype.forEach.call(m.addedNodes, function (n) {
          if (n.nodeType === 1 && n.classList.contains('yc-repeater-item')) vvAddBtn(form, n, o);
        });
      });
    }).observe(container, { childList: true });
  }

  w.ycVehicleValue = { wire: wire, open: vvOpen };
})(window);
