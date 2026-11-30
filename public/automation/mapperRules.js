// public/automation/mapperRules.js
//
// ─────────────────────────────────────────────────────────────
// Shared mapper rule builder (AUTO_UI T2, 2026-11-30).
//
// The declarative mapper (services/hookMapper.js) is one engine with three
// editors: hooks.html's Transform tab had a rule builder of its own
// (renderMapperRules / collectMapperRules / syncMapperRulesFromDom /
// addMapperRule / removeMapperRule / ruleTypeChanged); emailIngest.html and
// phoneIngest.html carry a third copy (`.mr-*`, not lifted here — plans.md).
// T1 added the `transform` workflow step, whose `rules` param is the same
// rule array — a fourth editor would have been a fourth copy. This module is
// the ONE builder: hooks.html uses it in place of its own functions, and
// workflows.html mounts it under the `rules` field of a `transform` step.
// Loaded the fnPicker.js way: a plain <script src> on the non-module panes,
// API on window.
//
//   const inst = ycMapperRules.create({
//     container:    'mapper-rules',          // id of the div the cards render into
//     transforms:   () => NAMES | null,      // transform names for the picker (null → free text only)
//     templateHint: '{{path|transform} text', // the Template source placeholder
//     toHint:       'contact_name',          // the destination placeholder (default 'variable_name')
//     textarea:     'e-pf-rules',            // OPTIONAL: a JSON textarea kept in two-way sync
//     onChange:     (rules) => {},            // OPTIONAL
//   });
//   inst.render(rules)   paint from an array (the loaded config)
//   inst.collect()       harvest the live DOM → the rules array (what Save stores)
//   inst.sync()          harvest WITHOUT re-rendering (before any mutate-then-render:
//                        a row's in-progress edits live only in the DOM)
//   inst.add() / inst.remove(i) / inst.setType(i, 'from'|'template'|'value')
//   inst.isRendered()    the container has cards or the placeholder
//
// Inline handlers resolve through `ycMapperRules.at('<container id>')`: a name
// no element or document member can shadow (the inline-handler scope trap,
// CLAUDE.md); one instance per container id.
//
// The rule schema is the mapper's: { to, from | template | value, transforms?,
// default? }. `transforms` is ONE DESCRIPTOR PER LINE in its textarea — the
// delimiter is the newline, never a comma (a comma split `regex:(\d{4,8})`
// into two broken halves). `default` is carried: hooks.html's own collect
// DROPPED it on every save (it harvested from / template / value / to /
// transforms only), which is why the hooks manual documented a fallback no
// saved rule ever had. A `template` placeholder is the caller's: hooks
// templates read `{{path|transform}}` against the event; a transform step's
// are WORKFLOW placeholders the engine fills first (variables.js transform).
//
// VALUES KEEP THEIR TYPE. A Static rule's `value` and a Path rule's `default`
// may be a number, a boolean, null or an object in the stored JSON; the card
// shows them as text, and collect() hands the ORIGINAL back as long as the
// text still reads the same (the original is kept on the card) — only an
// edited field becomes a string. Otherwise a keystroke anywhere on a card
// would silently retype a transform step's hand-written `{"value": 5}`.
// An EMPTY rule list mirrors '' into the textarea, not "[]": the page's
// gather then deletes the required `rules` and Save refuses, as it did
// before the builder (a saved `[]` would only fail at run time).
//
// Rule SHAPE is checked while editing — a missing `to`, an empty Path /
// Template source, a duplicate `to`, a transform name the picker does not
// know — as an inline note under the card. The server checks rules only when
// the step or the delivery runs (the registry validates param TYPES), so this
// is the author's first notice. Notes never block collect(): what is on the
// screen is what Save stores.
// ─────────────────────────────────────────────────────────────

(function () {
  'use strict';

  const CSS_ID = 'yc-mapper-rules-css';
  const CSS = `
    .mrb-card { border: 1px solid var(--border); border-radius: 6px; padding: 10px; margin-bottom: 8px; background: var(--surface-2); }
    .mrb-row { display: flex; gap: 8px; align-items: flex-start; flex-wrap: wrap; }
    .mrb-row input, .mrb-row select { padding: 6px 8px; font-size: 12px; border: 1px solid var(--border); border-radius: 4px; background: var(--surface); color: var(--text); width: auto; }
    .mrb-row .mrb-type { width: 100px; flex: 0 0 auto; }
    .mrb-row .mrb-source { flex: 2 1 120px; min-width: 120px; }
    .mrb-row .mrb-to { flex: 2 1 120px; min-width: 120px; }
    .mrb-row .mrb-arrow { color: var(--text-muted); font-size: 16px; padding: 4px; flex: 0 0 auto; }
    .mrb-remove { background: none; border: none; color: var(--text-muted); cursor: pointer; padding: 6px; font-size: 13px; flex: 0 0 auto; }
    .mrb-remove:hover { color: var(--danger); }
    .mrb-extra { display: flex; gap: 8px; align-items: flex-start; flex-wrap: wrap; margin-top: 6px; }
    .mrb-extra > div { flex: 1 1 160px; min-width: 0; }
    .mrb-extra label { display: block; font-size: 10px; text-transform: uppercase; letter-spacing: .04em; color: var(--text-muted); margin-bottom: 3px; }
    /* ONE DESCRIPTOR PER LINE: wrap=off + white-space:pre keeps one visual line == one descriptor */
    .mrb-transforms { display: block; width: 100%; padding: 6px 8px; font-size: 12px; border: 1px solid var(--border); border-radius: 4px; background: var(--surface); color: var(--text); line-height: 1.5; min-height: 44px; resize: vertical; white-space: pre; overflow-x: auto; font-family: 'SF Mono','Fira Code',ui-monospace,monospace; }
    .mrb-transforms:focus, .mrb-row input:focus, .mrb-row select:focus, .mrb-default:focus { outline: none; border-color: var(--info); }
    .mrb-default { display: block; width: 100%; padding: 6px 8px; font-size: 12px; border: 1px solid var(--border); border-radius: 4px; background: var(--surface); color: var(--text); }
    .mrb-pick { margin-top: 4px; font-size: 11px; padding: 3px 6px; border: 1px solid var(--border); border-radius: 4px; background: var(--surface); color: var(--text-muted); max-width: 100%; }
    .mrb-hint { font-size: 11px; color: var(--text-muted); margin-top: 4px; line-height: 1.4; }
    .mrb-hint code { font-size: 10px; }
    .mrb-note { font-size: 11px; color: var(--warn); margin-top: 6px; line-height: 1.4; }
    .mrb-empty { font-size: 12px; color: var(--text-muted); text-align: center; padding: 12px; }
  `;

  function injectCss() {
    if (document.getElementById(CSS_ID)) return;
    const el = document.createElement('style');
    el.id = CSS_ID;
    el.textContent = CSS;
    document.head.appendChild(el);
  }

  // Local esc — this module loads before the page script and must not depend
  // on it. Byte-identical to the panes' esc().
  function esc(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  const instances = new Map();

  function typeOf(r) {
    if (!r || typeof r !== 'object') return 'from';
    if (r.template !== undefined) return 'template';
    if (r.from !== undefined) return 'from';
    if (r.value !== undefined) return 'value';
    return 'from';
  }

  function display(v) {
    return v === undefined || v === null ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
  }

  function sourceOf(r) {
    const t = typeOf(r);
    if (t === 'template') return String(r.template ?? '');
    if (t === 'value') return display(r.value);
    return String(r.from ?? '');
  }

  // The stored typed value (kept on the card as JSON), when the field still
  // reads as its display text; the field's text otherwise.
  function typedOrText(card, attr, text) {
    if (!(attr in card.dataset)) return text;
    try {
      const orig = JSON.parse(card.dataset[attr]);
      return display(orig) === text ? orig : text;
    } catch (_) { return text; }
  }

  function create(opts) {
    if (!opts || !opts.container) throw new Error('ycMapperRules.create: container id required');
    const id = String(opts.container);
    // The id rides inside double-quoted inline handlers, single-quoted — so it
    // is vocabulary only (a quote in it would end the attribute).
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`ycMapperRules.create: container id "${id}" must be [A-Za-z0-9_-]+`);
    injectCss();
    const names = typeof opts.transforms === 'function' ? opts.transforms : () => (Array.isArray(opts.transforms) ? opts.transforms : null);
    const templateHint = opts.templateHint || '{{path|transform}} text';
    const toHint = opts.toHint || 'variable_name';
    const textareaId = opts.textarea || null;
    const onChange = typeof opts.onChange === 'function' ? opts.onChange : null;
    let syncing = false;      // guards the textarea ↔ cards loop

    const el = () => document.getElementById(id);
    const ta = () => (textareaId ? document.getElementById(textareaId) : null);
    const ref = `ycMapperRules.at('${id}')`;

    function knownNames() {
      const n = names();
      return Array.isArray(n) && n.length ? n : null;
    }

    // ── notes: the shape check ──
    function notesFor(rule, idx, all) {
      const notes = [];
      const t = typeOf(rule);
      if (!String(rule.to ?? '').trim()) notes.push('Needs a variable name (→).');
      else if (all.some((o, j) => j !== idx && String(o.to ?? '').trim() === String(rule.to).trim())) notes.push(`Another rule also writes "${rule.to}" — the later one wins.`);
      if ((t === 'from' || t === 'template') && !sourceOf(rule).trim()) notes.push(t === 'from' ? 'Needs a path to read.' : 'Needs template text.');
      const known = knownNames();
      if (known && Array.isArray(rule.transforms)) {
        const unknown = rule.transforms.map((d) => String(d).split(':')[0].trim()).filter((n) => n && !known.includes(n));
        if (unknown.length) notes.push(`Unknown transform${unknown.length > 1 ? 's' : ''}: ${[...new Set(unknown)].join(', ')}.`);
      }
      return notes;
    }

    function cardHtml(r, i, all) {
      const t = typeOf(r);
      const placeholder = t === 'template' ? templateHint : t === 'value' ? 'static value' : 'body.payload.name';
      const known = knownNames();
      const pick = known ? `<select class="mrb-pick" onchange="${ref}.pickTransform(${i}, this.value)">
              <option value="">add a transform…</option>${known.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('')}</select>` : '';
      const extra = t === 'from' ? `
        <div class="mrb-extra">
          <div style="flex:3 1 220px">
            <label>Transforms — one per line</label>
            <textarea class="mrb-transforms" rows="3" wrap="off" spellcheck="false"
                      placeholder="trim&#10;regex:(\\d{4,8})&#10;date_add:14"
                      oninput="${ref}.changed()">${esc((r.transforms || []).join('\n'))}</textarea>
            ${pick}
            <div class="mrb-hint">With <code>regex:</code> always use a capture group — <code>regex:(\\d{6})</code>.</div>
          </div>
          <div>
            <label>Default — if the path is empty</label>
            <input class="mrb-default" value="${esc(display(r.default))}" placeholder="(none)" oninput="${ref}.changed()">
          </div>
        </div>` : '';
      const notes = notesFor(r, i, all);
      // the originals, so collect() can hand a number / boolean / null / object back untouched
      const orig = (t === 'value' && r.value !== undefined ? ` data-orig-value="${esc(JSON.stringify(r.value))}"` : '')
        + (t === 'from' && r.default !== undefined ? ` data-orig-default="${esc(JSON.stringify(r.default))}"` : '');
      return `
      <div class="mrb-card" data-idx="${i}"${orig}>
        <div class="mrb-row">
          <select class="mrb-type" onchange="${ref}.setType(${i}, this.value)">
            <option value="from" ${t === 'from' ? 'selected' : ''}>Path</option>
            <option value="template" ${t === 'template' ? 'selected' : ''}>Template</option>
            <option value="value" ${t === 'value' ? 'selected' : ''}>Static</option>
          </select>
          <input class="mrb-source" placeholder="${esc(placeholder)}" value="${esc(sourceOf(r))}" data-field="${t}" oninput="${ref}.changed()">
          <span class="mrb-arrow">→</span>
          <input class="mrb-to" placeholder="${esc(toHint)}" value="${esc(r.to || '')}" oninput="${ref}.changed()">
          <button type="button" class="mrb-remove" onclick="${ref}.remove(${i})" title="Remove"><i class="fa-solid fa-times"></i></button>
        </div>${extra}
        ${notes.length ? `<div class="mrb-note">${notes.map(esc).join(' ')}</div>` : ''}
      </div>`;
    }

    function render(rules) {
      const c = el();
      if (!c) return;
      const list = Array.isArray(rules) ? rules : [];
      c.innerHTML = list.length
        ? list.map((r, i) => cardHtml(r || {}, i, list)).join('')
        : '<div class="mrb-empty">No mapping rules. Add one below.</div>';
      wireTextarea();
    }

    function isRendered() {
      const c = el();
      return !!(c && c.firstElementChild);
    }

    // Harvest the live DOM → rules. Same shapes the mapper reads.
    function collect() {
      const c = el();
      if (!c) return [];
      return Array.from(c.querySelectorAll('.mrb-card')).map((card) => {
        const type = card.querySelector('.mrb-type').value;
        const source = card.querySelector('.mrb-source').value;
        const to = card.querySelector('.mrb-to').value;
        const rule = { to };
        if (type === 'from') {
          rule.from = source;
          const tf = card.querySelector('.mrb-transforms');
          if (tf && tf.value.trim()) rule.transforms = tf.value.split('\n').map((s) => s.trim()).filter(Boolean);
          const def = card.querySelector('.mrb-default');
          if (def && def.value !== '') rule.default = typedOrText(card, 'origDefault', def.value);
        } else if (type === 'template') {
          rule.template = source;
        } else {
          rule.value = typedOrText(card, 'origValue', source);
        }
        return rule;
      });
    }

    function sync() { return isRendered() ? collect() : null; }

    // After a structural change: paint, then mirror what collect() reads back —
    // the normalized shape (no empty transforms key), the same bytes Save stores.
    function refresh(rules) {
      render(rules);
      const now = collect();
      pushToTextarea(now);
      if (onChange) onChange(now);
    }

    function add() { refresh((sync() || []).concat([{ from: '', to: '', transforms: [] }])); }

    function remove(i) { const r = sync() || []; r.splice(i, 1); refresh(r); }

    // Switching type clears the source; only `to` carries across (the hooks
    // builder's rule, kept).
    function setType(i, type) {
      const r = sync() || [];
      if (!r[i]) return;
      const to = r[i].to;
      if (type === 'from') r[i] = { from: '', to, transforms: [] };
      else if (type === 'template') r[i] = { template: '', to };
      else r[i] = { value: '', to };
      refresh(r);
    }

    function pickTransform(i, name) {
      if (!name) return;
      const r = sync() || [];
      if (!r[i]) return;
      r[i].transforms = (r[i].transforms || []).concat([name]);
      refresh(r);
    }

    // Any keystroke: re-check the notes in place (no re-render — the caret
    // would move) and mirror to the textarea.
    function changed() {
      const rules = collect();
      const c = el();
      if (c) {
        Array.from(c.querySelectorAll('.mrb-card')).forEach((card, i) => {
          const notes = notesFor(rules[i], i, rules);
          let n = card.querySelector('.mrb-note');
          if (notes.length) {
            if (!n) { n = document.createElement('div'); n.className = 'mrb-note'; card.appendChild(n); }
            n.textContent = notes.join(' ');
          } else if (n) n.remove();
        });
      }
      pushToTextarea(rules);
      if (onChange) onChange(rules);
    }

    // ── the optional JSON textarea: the page's gathered source of truth ──
    function pushToTextarea(rules) {
      const t = ta();
      if (!t) return;
      syncing = true;
      t.value = rules.length ? JSON.stringify(rules, null, 2) : '';   // '' → the gather drops the required param, Save refuses
      t.dispatchEvent(new Event('input', { bubbles: true }));
      syncing = false;
    }

    function pullFromTextarea() {
      if (syncing) return;
      const t = ta();
      if (!t) return;
      const raw = t.value.trim();
      if (!raw) { render([]); return; }
      try {
        const v = JSON.parse(raw);
        if (Array.isArray(v)) render(v);       // half-typed JSON: leave the cards as they are
      } catch (_) { /* not JSON yet */ }
    }

    // Wired per ELEMENT, not per instance: the editor re-renders its form
    // (another step, JSON mode and back, another function) and the textarea
    // is a NEW node each time — a once-per-instance flag left the listener
    // on the first one and the JSON box silently stopped driving the cards
    // (review r1, 2026-11-30).
    function wireTextarea() {
      const t = ta();
      if (!t || t.dataset.mrbWired) return;
      t.dataset.mrbWired = '1';
      t.addEventListener('input', pullFromTextarea);
    }

    const inst = { id, render, collect, sync, add, remove, setType, pickTransform, changed, isRendered, pullFromTextarea };
    instances.set(id, inst);
    return inst;
  }

  function at(id) {
    const inst = instances.get(String(id));
    if (!inst) throw new Error(`ycMapperRules: no builder for "${id}"`);
    return inst;
  }

  window.ycMapperRules = { create, at, _typeOf: typeOf };
})();
