const E = (id) => document.getElementById(id);
const V = (id) => document.getElementById(id).value;
const S = (id) => document.getElementById(id).style;
const D = (id) => document.getElementById(id).style.display;
const U = (str) => encodeURIComponent( str.replace(/(["'`\\])/g, "\\\\$1").replace(/\n/g, "\\\\n"));
const X = (str) => str.replace(/(["'`\\])/g, "\\$1").replace(/\n/g, "\\n");
const P = window.parent;

/* localStorage-backed per-tab preference helpers.
   Composed storage key: `yc.${tab}.${key}` (e.g. yc.log.limit, yc.log.expand).
   Returns string or default; setTabPref coerces to String. Wrapped in
   try/catch because localStorage can throw under privacy mode / quota /
   disabled storage — silent degrade is fine for prefs. */
function getTabPref(tab, key, dflt) {
  try {
    const v = localStorage.getItem(`yc.${tab}.${key}`);
    return v == null ? dflt : v;
  } catch { return dflt; }
}
function setTabPref(tab, key, value) {
  try { localStorage.setItem(`yc.${tab}.${key}`, String(value)); }
  catch { /* storage disabled or full — degrade silently */ }
}

enc=o=>btoa(JSON.stringify(o)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,''),
dec=s=>{try{return JSON.parse(atob(s.replace(/-/g,'+').replace(/_/g,'/')))}catch{return{}}}
/*
utility for making the url params stand out less
usage:
const url = `?v=${enc({ name: "bob" })}`;
const p = dec(new URLSearchParams(location.search).get('v'));
*/

/* ──────────────────────────────────────────────────────────────────────────
   applyFeSetting — keep the LIVE firm-data settings map current.

   The shell fetches /api/firm-data once at boot; every frame then reads
   firmData.settings for its dropdown vocabularies (case types, event types,
   lead sources, trustees). Editing one of those rows in settings.html used to
   leave every already-open frame reading a stale map until reload. The sync
   bus now announces `setting:<key>` with the raw stored string (see
   public/js/yc-sync.js), and this is the ONE function that turns that string
   back into what /api/firm-data would have shipped.

   It mirrors routes/api.firmData.js EXACTLY — same prefix strip, same
   JSON.parse-with-raw-string-fallback, same "only fe-* rows are frontend
   settings" rule. If that route's semantics ever change, change both.

   WHY EVERY FRAME CALLS THIS, not just the shell: BroadcastChannel delivery
   order across browsing contexts is unspecified, so in a SECOND browser tab
   case.html's handler may run before that tab's shell handler. Every handler
   doing the same idempotent write from the same payload makes ordering
   irrelevant. (In the writing tab the shell's local dispatch inside emit() is
   synchronous and runs first anyway.) In a frame that aliases the shell's
   object — case.html does `window.firmData = P.firmData` — the two writes
   land on the same object, so "idempotent" is structural, not just careful.

   §3.6: this MUTATES STATE AND RETURNS. It must never emit.

   @param   {string} key    the full app_settings key, e.g. 'fe-case_types'
   @param   {*}      value  the raw stored value (a string in practice)
   @returns {boolean} true if the live map was written, false otherwise
   ────────────────────────────────────────────────────────────────────────── */
function applyFeSetting(key, value) {
  if (typeof key !== 'string' || key.indexOf('fe-') !== 0) return false;
  const k = key.slice(3);                       // drop 'fe-' — same as the route

  let parsed = value;
  if (typeof parsed === 'string') {
    // A row can ship an array/object/number/bool; plain scalars aren't quoted,
    // so a parse failure is normal and means "it was already a string".
    try { parsed = JSON.parse(parsed); } catch { /* keep raw string */ }
  }

  let firm = (typeof window !== 'undefined' && window.firmData) ? window.firmData : null;
  if (!firm) {
    // Frames that never aliased it (pipelineBoard, tasks, the widgets) read
    // through to the shell. Guarded: window.top throws cross-origin.
    try { firm = (window.top && window.top.firmData) || null; } catch { firm = null; }
  }
  if (!firm || !firm.settings) return false;

  firm.settings[k] = parsed;
  return true;
}

/* ──────────────────────────────────────────────────────────────────────────
   Event types — the labels the new-event dialog offers.

   Source: the item-type registry (GET /api/calendar-types →
   calendar_item_types), the same rows eventform's picker reads (U2): active
   hearing / deadline / conference / other types, grouped in that kind order,
   labels only — the dialog sends event_type = the label and the server
   resolves it to its type_key. loadEventTypeOptions() fetches ONCE per page
   (newEventDialog awaits it); getEventTypeOptions() is the sync read: the
   loaded labels, or the built-in default below when the registry has not
   loaded or is unreachable, so a picker never renders empty.

   The app_settings list 'fe-event_types' is RETIRED (U9b-P4, 2026-11-12):
   its two readers — the Events tab filter and this dialog — are gone / on the
   registry, and the Config → Lists editor went with them.
   ────────────────────────────────────────────────────────────────────────── */
const EVENT_TYPE_OPTIONS_DEFAULT = [
  'Confirmation Hearing', 'Docs Deadline', 'Deadline',
  'Court Date', 'Hearing', 'Internal',
];
const EVENT_TYPE_KINDS = ['hearing', 'deadline', 'conference', 'other'];
let eventTypeOptionsCache = null;      // registry labels once loaded
let eventTypeOptionsLoading = null;    // the in-flight load, shared
function getEventTypeOptions() {
  return eventTypeOptionsCache ? eventTypeOptionsCache.slice() : EVENT_TYPE_OPTIONS_DEFAULT.slice();
}
function loadEventTypeOptions() {
  if (eventTypeOptionsCache) return Promise.resolve(eventTypeOptionsCache.slice());
  if (eventTypeOptionsLoading) return eventTypeOptionsLoading;
  const send = (typeof P !== 'undefined' && P && typeof P.apiSend === 'function') ? P.apiSend
    : (typeof window !== 'undefined' && typeof window.apiSend === 'function' ? window.apiSend : null);
  if (!send) return Promise.resolve(getEventTypeOptions());
  eventTypeOptionsLoading = Promise.resolve()
    .then(() => send('/api/calendar-types?kind=' + EVENT_TYPE_KINDS.join(',') + '&active=1', 'GET'))
    .then((res) => {
      const rows = res && Array.isArray(res.data) ? res.data : [];
      const labels = [];
      for (const k of EVENT_TYPE_KINDS) {
        for (const r of rows) {
          const label = String((r && r.label) || '').trim();
          if (String(r && r.kind) === k && label && !labels.includes(label)) labels.push(label);
        }
      }
      if (labels.length) eventTypeOptionsCache = labels;
      return getEventTypeOptions();
    })
    .catch((err) => {
      console.warn('[event types] /api/calendar-types failed — using the built-in list:', err && err.message);
      return getEventTypeOptions();
    })
    .finally(() => { eventTypeOptionsLoading = null; });
  return eventTypeOptionsLoading;
}

/* ──────────────────────────────────────────────────────────────────────────
   Case types — single source of truth (2026-06 type/subtype split).

   cases.case_type is a CATEGORY ("Bankruptcy", "Appeal", …) and
   cases.case_subtype the refinement ("Chapter 7", …). The valid combinations
   live in the app_settings row 'fe-case_types' and ship down like every
   fe-* row: /api/firm-data JSON-parses each into firmData.settings, so the map is at firmData.settings.case_types — a plain
   object of type → array-of-subtypes. Missing/malformed → the default below.

   Values stay OPAQUE free text: nothing here validates shape, and stored
   values absent from the map must still render (and appear as a
   selected-but-unlisted option when editing).
   ────────────────────────────────────────────────────────────────────────── */
const CASE_TYPE_MAP_DEFAULT = {
  'Bankruptcy': ['Chapter 7', 'Chapter 13'],
  'Adversary Proceeding': ['Bankruptcy', 'Criminal'],
  'Appeal': ['Bankruptcy', 'Litigation'],
  'Litigation': [],
  'Other': [],
};
function getCaseTypeMap() {
  const firm = (typeof window !== 'undefined' && window.firmData)
    ? window.firmData
    : ((typeof P !== 'undefined' && P && P.firmData) || {});
  const raw = firm && firm.settings && firm.settings.case_types;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const map = {};
    let any = false;
    for (const [t, subs] of Object.entries(raw)) {
      const key = String(t).trim();
      if (!key) continue;
      map[key] = Array.isArray(subs)
        ? subs.map(s => String(s).trim()).filter(Boolean)
        : [];
      any = true;
    }
    if (any) return map;
  }
  // Deep-ish copy so callers can't mutate the default
  const copy = {};
  for (const [t, subs] of Object.entries(CASE_TYPE_MAP_DEFAULT)) copy[t] = subs.slice();
  return copy;
}

/* Display convention: "Type: Subtype" when both present, plain type when
   subtype empty. Takes a case-shaped row ({case_type, case_subtype}). */
function fmtCaseType(c) {
  if (!c) return '';
  const t = c.case_type || '';
  const s = c.case_subtype || '';
  return s ? `${t}: ${s}` : t;
}

/* Populate a case-type FILTER <select> from the map. Static options in the
   markup (e.g. value="%" All) are preserved, dynamic options are tagged data-dyn and replaced on
   re-populate, and the current value is restored so a re-populate never
   clobbers a user's choice.

   Option encoding (types/subtypes are opaque — no delimiter parsing):
     option.value          = visible label (unique, restore-by-value safe)
     option.dataset.type    = case_type to filter on
     option.dataset.subtype = case_subtype to filter on ('' / absent = all)
   A type WITH subtypes yields "Type (all)" + one "Type: Sub" per subtype;
   a type WITHOUT subtypes yields a plain "Type" option.

   Readers should use the selected option's dataset, falling back to value
   for the static options:
     const opt = sel.selectedOptions[0];
     const type = opt ? (opt.dataset.type ?? opt.value) : '%';
     const subtype = (opt && opt.dataset.subtype) || '';

   extraTypes (optional): a second {Type: [Subtype, ...]} map merged OVER the
   registry, same shape as fe-case_types. It exists because the registry is a
   WRITER vocabulary — what staff may create — while a filter needs a READER
   vocabulary: what actually exists. The three create dialogs all offer an
   'Other' free-text escape, so cases carry types the registry never listed
   ('potato hunting' is live today), and a registry-only filter simply cannot
   see them. Callers that pass nothing behave exactly as before.

   Merge rule: union of types, registry order first; within a shared type,
   union of subtypes, registry subtypes first. Types stay opaque — nothing
   here validates shape. */
function populateCaseTypeFilter(sel, extraTypes) {
  if (!sel) return;
  const prev = sel.value;
  sel.querySelectorAll('option[data-dyn="1"]').forEach(o => o.remove());
  const map = getCaseTypeMap();
  if (extraTypes && typeof extraTypes === 'object' && !Array.isArray(extraTypes)) {
    for (const [t, subs] of Object.entries(extraTypes)) {
      const key = String(t).trim();
      if (!key) continue;                       // '' is "no type set", not a type
      if (!map[key]) map[key] = [];
      if (!Array.isArray(subs)) continue;
      for (const s of subs) {
        const sub = String(s).trim();
        if (sub && !map[key].includes(sub)) map[key].push(sub);
      }
    }
  }
  for (const [type, subs] of Object.entries(map)) {
    const add = (label, subtype) => {
      const opt = document.createElement('option');
      opt.value = label;
      opt.textContent = label;
      opt.setAttribute('data-dyn', '1');
      opt.dataset.type = type;
      if (subtype) opt.dataset.subtype = subtype;
      sel.appendChild(opt);
    };
    if (subs.length) {
      add(`${type} (all)`, '');
      subs.forEach(s => add(`${type}: ${s}`, s));
    } else {
      add(type, '');
    }
  }
  if (prev) sel.value = prev;
  if (!sel.value) sel.selectedIndex = 0; // prev label no longer exists
}

/* ── autoGrow — a textarea that fits its content ─────────────────────────────
   const g = autoGrow(el, { max: 300 });   // → { fit }, or null without an el

   · Fits on every input, and again whenever the box's WIDTH changes — which
     includes going from hidden (0 wide) to shown, and a reflow that changes
     where lines wrap. That is what the old one-shot resizeTextarea() could
     not do (removed 2026-10-06, once its last caller moved here): measured
     while its tab or its iframe is display:none, scrollHeight is 0, the box
     drops to its CSS min-height, and nothing ever measures it again. The
     case Overview's notes box did exactly that on EVERY load — updateHeader()
     filled and "fitted" it before openTab() showed the tab.
   · fit() skips a hidden box rather than writing a zero; the width watch
     fits it when it appears. Call fit() yourself after setting .value from
     code (no input event fires for that).
   · `max` caps the AUTOMATIC height only. Give the textarea CSS
     `resize: vertical` and NO max-height (that would cap the drag too):
     a drag becomes a floor every later fit respects, so typing never snaps
     the box back from where the user put it. A drag shorter than the text
     lasts until the next fit.
   · Idempotent per element (the handle is cached on el._autoGrow; a second
     call returns it and ignores its opts — pass the same `max` everywhere).
   · Users: case.html #overviewCaseNotes (draggable), checklistView.html note
     bodies (resize:none — render() rebuilds them, so a drag could not last).
   · Without ResizeObserver (old engines, jsdom) it still fits on input; it
     just can't notice the box being shown or dragged.
   · The observer's work is deferred a frame: writing the height of the very
     element being observed, inside its own callback, is what raises
     "ResizeObserver loop completed with undelivered notifications". */
function autoGrow(el, opts) {
  if (!el) return null;
  if (el._autoGrow) return el._autoGrow;
  const max = (opts && opts.max) || 300;
  let lastSet = null;   // rendered height (px) after our last write
  let floor = 0;        // a height the user dragged to
  let lastWidth = -1;

  function fit() {
    if (!el.getClientRects().length) return;           // hidden: nothing to measure
    const cs = getComputedStyle(el);
    const px = (v) => parseFloat(v) || 0;
    // scrollHeight is content + padding. border-box heights add the borders;
    // content-box heights take the padding back off.
    const extra = cs.boxSizing === "border-box"
      ? px(cs.borderTopWidth) + px(cs.borderBottomWidth)
      : -(px(cs.paddingTop) + px(cs.paddingBottom));
    el.style.height = "auto";
    const want = Math.max(Math.min(el.scrollHeight + extra, max), floor);
    el.style.height = want + "px";
    lastSet = el.offsetHeight;                         // after min-height has its say
  }

  el.addEventListener("input", fit);
  if (typeof ResizeObserver !== "undefined") {
    const raf = window.requestAnimationFrame || ((f) => setTimeout(f, 16));
    new ResizeObserver(() => raf(() => {
      const w = el.offsetWidth;
      if (w !== lastWidth) { lastWidth = w; fit(); return; }   // shown, or re-wrapped
      const h = el.offsetHeight;
      if (lastSet !== null && h !== lastSet) { floor = h; lastSet = h; }  // a drag
    })).observe(el);
  }
  return (el._autoGrow = { fit });
}

/* ── The firm's time zone: the ONE place a page reads it ─────────────────────
   The server sends it with the firm data (GET /api/firm-data `firmTimezone`),
   or null when the firm has none set; the shell keeps it on window.firmData and
   a pane reads its parent's. No page names a zone of its own — a fallback zone
   is another firm's time shown as this one's (tests/publicZone.sweep.test.js).
     firmZone()        the zone, or null when it is not set (or not loaded yet)
     firmZoneOpts(o)   Intl options to SHOW an instant: in the firm's zone, or —
                       with none — in UTC with the zone's name in the text, so
                       the reader is told and nothing passes for firm time
     firmWallParts(d)  an instant as firm wall-clock parts, or null with no zone:
                       a caller that needs firm "now" or "today" has to say it
                       cannot, never work one out in some other zone
   Panes that do not load this file (communicate.html, videoManager.html) read
   P.firmData.firmTimezone with the same null. */
const FIRM_ZONE_UNSET = "This firm's time zone is not set";
function firmZone() {
  let fd = null;
  try { fd = window.firmData || (typeof P !== 'undefined' && P && P.firmData) || null; } catch (_) { /* a cross-origin parent */ }
  const z = fd && fd.firmTimezone;
  return typeof z === 'string' && z ? z : null;
}
function firmZoneOpts(o) {
  const z = firmZone();
  return z ? { ...o, timeZone: z } : { ...o, timeZone: 'UTC', timeZoneName: 'short' };
}
function firmWallParts(d) {
  const z = firmZone();
  if (!z) return null;
  return Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: z, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(d).filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
}

// A firm-local date-time (an appointment's) against the firm's "now":
// "future" | "past", or "unknown" when the firm has no time zone set.
function whenDate(date) {
  const zone = firmZone();
  if (!zone) return "unknown";
  const now = new Date(
    new Date().toLocaleString("en-US", { timeZone: zone })
  );
  date = new Date(date);
  if (now < date) {
    return "future";
  } else {
    return "past";
  }
}

window.Toast = Swal.mixin({
  customClass: { popup: 'yc-popup' },
  toast: true,
  position: "top",
  showConfirmButton: true,
  timer: 3000,
  timerProgressBar: true,
  didOpen: (toast) => {
    toast.onmouseenter = Swal.stopTimer;
    toast.onmouseleave = Swal.resumeTimer;
  },
});

function copy(text) {
  navigator.clipboard.writeText(text);
  Toast.fire({ icon: "success", title: `"${text}" copied to clipboard!` });
}

function showProcessingSwal() {
  Swal.fire({
    customClass: { popup: 'yc-popup' },
    title: "Processing...",
    html: '<div style="display: flex; align-items: center; justify-content: center; height: 150px; overflow: hidden; display: block"><i class="fa-solid fa-spinner fa-spin-pulse fa-6x"></i><br><p><div>please wait</p>',
    showConfirmButton: false,
    width: "250px",
  });
}

function dateParts(dateString) {
  return dateString && !dateString.startsWith("0000-00-00")
    ? dateString.split("T")[0].split("-")
    : ["", "", ""];
}

function dateTimeParts(dateString) {
  dateString =
    dateString && !dateString.startsWith("0000-00-00")
      ? [
          ...dateString.split("T")[0].split("-"),
          ...dateString.split("T")[1].split(":").slice(0, 2),
        ]
      : ["", "", "", "", "", "", ""];
  dateString[5] = dateString[3] >= 12 ? "PM" : "AM";
  dateString[3] = dateString[3] > 12 ? dateString[3] - 12 : dateString[3];
  return dateString;
}

/* sort() / sortSelect() find their sort controls by scope, not by DOM
   distance. Both used to count parentNode hops (th→tr→tbody→table→tab, and
   select→bar→tab); the .yc-filters bar wraps each control in a unit, which
   adds a hop. closest('.tab-main') is the tab either way; a page outside the
   shell's tabs marks its own scope with data-sort-scope (tasks.html — a
   .tab-main there would hide it); the old hop chain stays as the fallback.
   Only the sort headers (th[onclick^="sort("]) are repainted: rewriting a
   header's innerText destroys anything in it, like tasks.html's select-all
   checkbox.

   A date header carrying data-sort-upcoming="<sortBy value>" cycles three
   ways: upcoming first (today, then later, then the past) → oldest first →
   newest first → upcoming. Any other header toggles ↑ / ↓. The header's
   mark: ↑ ascending, ↓ descending, ⇅ upcoming. */
const sortMarkStrip = (t) => t.replace(/\s*[↑↓⇅]\s*$/, '');
function sort(header, sort) {
  const parentDiv = header.closest('.tab-main, [data-sort-scope]') || header.parentNode.parentNode.parentNode.parentNode;
  const sortBy = parentDiv.querySelector('select[data-type="sortBy"]');
  const sortDi = parentDiv.querySelector('select[data-type="sortDi"]');
  const go = parentDiv.querySelector('button[data-type="goButton"]');
  const headers = parentDiv.querySelectorAll('th[onclick^="sort("]');
  sort = sort || sortMarkStrip(header.innerText);
  const upcoming = header.dataset.sortUpcoming;
  if (upcoming) {
    if (sortBy.value === sort && sortDi.value === "ASC") sortDi.value = "DESC";
    else if (sortBy.value === upcoming) { sortBy.value = sort; sortDi.value = "ASC"; }
    else sortBy.value = upcoming;
  } else if (sortBy.value !== sort) {
    sortBy.value = sort;
  } else {
    sortDi.value = sortDi.value === "ASC" ? "DESC" : "ASC";
  }
  headers.forEach((h) => (h.innerText = sortMarkStrip(h.innerText)));
  header.innerText += upcoming && sortBy.value === upcoming ? " ⇅"
    : sortDi.value === "ASC" ? " ↑" : " ↓";
  go.click();
}

/* Width for a dialog that hosts a whole page in an iframe (appointment and
   event forms, the calendar, Etch). Those ask for a share of the window —
   "75%" — which on a phone left the page inside ~200px. Full width there. */
function swalWide(pct) {
  return window.matchMedia && window.matchMedia('(max-width: 768px)').matches ? '100%' : pct;
}

/* Repaints every sortable header's mark from the two selects — the paint
   half of sortSelect, callable on its own after a header REBUILD: the
   Contacts column picker re-renders the <th>s (which clears the marks) and
   must not refetch. `bar` scopes the selects, `table` the headers. */
function sortMarksSync(bar, table) {
  const sortBy = bar && bar.querySelector('select[data-type="sortBy"]');
  const sortDi = bar && bar.querySelector('select[data-type="sortDi"]');
  if (!sortBy || !sortDi || !table) return;
  table.querySelectorAll('th[onclick^="sort("]').forEach((head) => {
    const header = head.getAttribute("onclick").split("'")[1];
    const text = sortMarkStrip(head.innerText);
    if (head.dataset.sortUpcoming && sortBy.value === head.dataset.sortUpcoming) {
      head.innerText = `${text} ⇅`;
    } else if (sortBy.value === header) {
      head.innerText = `${text} ${sortDi.value === "ASC" ? "↑" : "↓"}`;
    } else {
      head.innerText = text;
    }
  });
}
function sortSelect(element) {
  const tab = element.closest('.tab-main, [data-sort-scope]');
  const bar = tab || element.parentNode;
  const go = bar.querySelector('button[data-type="goButton"]');
  sortMarksSync(bar, (tab || element.parentNode.parentNode).querySelector("table"));
  go.click();
}

/* ── List filter bar (.yc-filters) — mobile collapse + active-filter count ──
   Markup + CSS contract: the ".yc-filters" block in style.css. The Filters
   toggle only renders at <=768px; on desktop nothing here is visible and the
   listeners below just keep a hidden count current.

   The count is "units in the bar's .yc-f-panel off their default".
   Per UNIT, not per control: Time=Between plus two dates is one filter.
   Default = the markup's own default (defaultSelected / defaultChecked /
   defaultValue; a select with no selected attribute defaults to option 0),
   so a tab whose markup pre-selects a status (Appointments: Scheduled) is
   not counted as filtered. A control its tab has hidden inline
   (style.display = 'none' — the date boxes when Time=All, the log direction
   select) is off and does not count, even if it still holds a stale value.
   Disabled controls never count. */
function ycFiltersActive(bar) {
  let n = 0;
  bar.querySelectorAll('.yc-f-panel > .yc-f:not([data-nocount])').forEach((unit) => {
    const changed = [...unit.querySelectorAll('select, input')].some((c) => {
      if (c.disabled || c.style.display === 'none') return false;
      if (c.type === 'checkbox' || c.type === 'radio') return c.checked !== c.defaultChecked;
      if (c.tagName === 'SELECT') {
        const d = [...c.options].findIndex((o) => o.defaultSelected);
        return c.selectedIndex !== (d < 0 ? 0 : d);
      }
      return c.value !== c.defaultValue;
    });
    if (changed) n++;
  });
  return n;
}

function ycFiltersSync(bar) {
  const out = bar && bar.querySelector('.yc-f-count');
  if (!out) return;
  const n = ycFiltersActive(bar);
  out.textContent = n ? String(n) : '';
}

function ycFiltersToggle(btn) {
  const bar = btn.closest('.yc-filters');
  if (!bar) return;
  const open = bar.classList.toggle('open');
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  ycFiltersSync(bar);
}

/* details.yc-multi filter dropdowns close when a click lands outside them.
   Delegated for the same reason as the filter-count listeners below. */
document.addEventListener('click', (e) => {
  document.querySelectorAll('details.yc-multi[open]').forEach((d) => {
    if (!d.contains(e.target)) d.removeAttribute('open');
  });
});

/* Delegated, so bars rendered after this file loads need no wiring. 'click'
   is in the list for the values a tab sets in code (no change event fires
   for those): the next tap anywhere in the bar — Search included — re-reads
   them. */
['change', 'input', 'click'].forEach((type) => {
  document.addEventListener(type, (e) => {
    const bar = e.target && e.target.closest && e.target.closest('.yc-filters');
    if (bar) ycFiltersSync(bar);
  });
});

/* ──────────────────────────────────────────────────────────────────────────
   Log tab shared helpers (Slice B.3 + B.4)
   Used by index.html, contact.html, case.html.

   Calling contract — each caller defines:
     • tabLogGet(offset)     — refreshes the log table at the given offset
     • getLogFilterParams()  — returns the *current* filter param object,
                               WITHOUT limit/offset (those are added per call)
     • global `limit`        — current page size

   Iframe pages use P.apiSend (parent's auth wrapper). Top-level pages have
   P === window, so P.apiSend === window.apiSend.

   renderLogFooter renders through the shared pager, so every page that calls
   it must load /js/ycPager.js BEFORE this file (index.html, case.html,
   contact.html and tasks.html all carry the tag). The dependency is call-time
   only — a page that loads scripts.js for its other helpers and never renders
   a log footer owes nothing.
   ────────────────────────────────────────────────────────────────────────── */

/* Inject styles once per document (top-level + each iframe gets its own copy). */
(function injectLogHelpersStyles() {
  if (typeof document === 'undefined') return;
  if (document.getElementById('log-helpers-styles')) return;
  const style = document.createElement('style');
  style.id = 'log-helpers-styles';
  style.textContent = `
    .logTable .log-data-cell {
      max-width: 40em;
      min-width: 15em;
      /* Per-cell expand affordance. No chevron on purpose: this renders on up
         to 500 rows and a permanent glyph is noise the pointer already covers. */
      cursor: pointer;
      border-radius: 3px;
      transition: background-color 0.12s;
    }
    /* --accent-soft is translucent, so it COMPOSITES over whatever the row is
       already painted (nth-child striping, tr:hover). An opaque token would be
       invisible under .logTable tr:hover, which fires on the same gesture. */
    .logTable .log-data-cell:hover {
      background-color: var(--accent-soft);
    }
    .logTable .log-data-cell .log-data-row {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .logTable.log-data-expanded .log-data-cell .log-data-row {
      white-space: normal;
      overflow: visible;
      text-overflow: clip;
    }
    /* Per-cell override, tri-state. ORDER-SENSITIVE: .is-expanded scores
       0-4-0, exactly the same as the .log-data-expanded rule above, so it wins
       on source order alone and MUST stay after it. The .is-collapsed rule is
       0-5-0 and wins outright. The toggle only ever tags a class when the cell
       diverges from the switch, so a cell returned to the default follows the
       switch again, and flipping the switch clears every override. */
    .logTable .log-data-cell.is-expanded .log-data-row {
      white-space: normal;
      overflow: visible;
      text-overflow: clip;
    }
    .logTable.log-data-expanded .log-data-cell.is-collapsed .log-data-row {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    /* Footer chrome (pager buttons, size select, expand switch, Print/Export)
       lives in /js/ycPager.js now — the .yc-pager* classes it injects replaced
       the #logTableFoot-scoped rules that used to sit here. Scoping to the id
       is also why tasks.html once carried a rescoped copy; the class does not
       have that problem. */
    #logTableFoot { padding: 0.6em 0; }

    /* Date/Time header order toggle (toggleLogDateSort): reads as header text.
       0-2-0 beats style.css's 0-0-1 control rule whatever the load order. */
    .logTable .log-sort {
      font: inherit;
      color: inherit;
      background: none;
      border: 0;
      padding: 0;
      cursor: pointer;
      text-align: left;
    }

    /* Scoped reset for the export dialog — neutralises style.css's global
       \`input { width: 200px; ... }\` rule, which would otherwise stretch the
       radio buttons and number inputs. That rule is not a bare \`input\`: it
       is input:not([type=radio]):not([type=checkbox]), 0,2,1 — a tie with
       \`.export-csv-dialog input[type="number"]\`, and this <style> is
       injected BEFORE style.css's link, so the tie went to 200px and "to"
       wrapped under the first box. The number rule is scoped through
       .swal2-html-container (0,3,1) to win; the radio rule needs nothing,
       since the global rule excludes radios. */
    .export-csv-dialog input[type="radio"] {
      width: auto;
      height: auto;
      padding: 0;
      margin: 0;
      flex: 0 0 auto;
      vertical-align: middle;
    }
    .swal2-html-container .export-csv-dialog input[type="number"] {
      width: 6em;
      height: auto;
      padding: 0.2em 0.4em;
      margin: 0;
      flex: 0 0 auto;
    }
    .export-csv-dialog label {
      cursor: pointer;
    }
  `;
  document.head.appendChild(style);

  /* ── Per-cell expand, delegated once per document ───────────────────────
     Scoped to .log-data-cell, NOT to the <tr>. The row's other cells carry
     the entity link (P.addFile), the about badge, the extras inspector icon
     and — on the global feed — the orphan/docket adopt icons; a row-level
     handler would have to stopPropagation past every one of those, and past
     every affordance anyone adds later. The data cell itself is emitted by
     buildLogDataCell and contains only <div> and <b>, so there is nothing
     inside it to compete with.

     State is deliberately ephemeral and unpersisted: rows are rebuilt on
     every tabLogGet, so overrides evaporate on paginate/filter change, which
     is right — they are keyed to nothing stable.

     This IIFE early-returns when #log-helpers-styles already exists, so the
     listeners bind exactly once per document — top-level page AND each
     iframe, which gets its own copy of this file. */
  let logCellDownX = 0, logCellDownY = 0;
  document.addEventListener('mousedown', (ev) => {
    logCellDownX = ev.clientX;
    logCellDownY = ev.clientY;
  }, true);

  document.addEventListener('click', (ev) => {
    const t = ev.target;
    if (!t || !t.closest) return;
    const cell = t.closest('.log-data-cell');
    if (!cell) return;
    // Defensive only — nothing in the cell is interactive today, but do not
    // swallow a click if buildLogDataCell ever starts emitting links.
    if (t.closest('a, button, input, select, textarea, label')) return;
    // Drag-to-select guard: people copy values out of these cells, and the
    // mouseup that ends a selection still fires a click. Movement threshold
    // plus a live-selection check, because either alone has a hole.
    if (Math.abs(ev.clientX - logCellDownX) > 4 ||
        Math.abs(ev.clientY - logCellDownY) > 4) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().length) return;

    const table = cell.closest('.logTable');
    if (!table) return;

    const globalExpanded = table.classList.contains('log-data-expanded');
    const isExpanded = cell.classList.contains('is-expanded') ||
      (globalExpanded && !cell.classList.contains('is-collapsed'));
    const next = !isExpanded;

    cell.classList.remove('is-expanded', 'is-collapsed');
    // Tag a class ONLY when the cell diverges from the switch, so toggling a
    // cell back to the default hands it to the switch again rather than
    // pinning it at a value that merely happens to match right now.
    if (next !== globalExpanded) {
      cell.classList.add(next ? 'is-expanded' : 'is-collapsed');
    }
  });
})();

/* Log link-type → icon mapping. NULL/unknown → no icon (alignment preserved). */
const LOG_LINK_TYPE_ICONS = {
  contact: ['fa-user',                 'Contact'],
  case:    ['fa-folder',               'Case'],
  phone:   ['fa-phone',                'Phone'],
  email:   ['fa-envelope',             'Email'],
  appt:    ['fa-calendar',             'Appointment'],
  bill:    ['fa-file-invoice-dollar',  'Bill'],
  task:    ['fa-square-check',         'Task'],
};

function logLinkTypeIcon(linkType) {
  const m = LOG_LINK_TYPE_ICONS[linkType];
  return m
    ? `<i class="fa-solid ${m[0]}" title="${m[1]}" style="color:var(--text-muted);margin-right:4px;font-size:0.85em"></i>`
    : '';
}

/* Pick the icon for a log row's Link cell.
   The literal log_link_type carries information the resolved entity does not
   (e.g. a phone-typed row that resolved to a contact still tells us the row
   arrived via phone-number matching, which is useful for debugging). So we
   honor the literal type whenever it exists.

   The fallback only kicks in for legacy NULL-typed rows (~161 rows currently)
   that predate the typed-enrichment migration. For those, there is no stored
   type, so we infer from the resolved entity (case_id / contact_id, hydrated
   server-side via JOIN on the legacy log_link column). */
function logEntryIcon(entry) {
  if (entry.log_link_type) {
    return logLinkTypeIcon(entry.log_link_type);
  }
  // NULL-typed legacy row — derive from resolved entity, mirroring the
  // link-rendering priority in tabLogGet.
  if (entry.case_id && isNaN(entry.log_link)) {
    return logLinkTypeIcon('case');
  }
  if (entry.contact_id) {
    return logLinkTypeIcon('contact');
  }
  return '';
}

/* Whether a log_extra payload has anything worth inspecting.
   mysql2 returns JSON columns as parsed objects; pre-Slice4 rows may be strings. */
function logHasExtras(extra) {
  if (extra == null) return false;
  if (typeof extra === 'object') return Object.keys(extra).length > 0;
  const s = String(extra).trim();
  return s !== '' && s !== '{}';
}

/* ── Log date order (log-comm-date) ────────────────────────────────────────
   The Date/Time header of every log table (index, case, contact) toggles
   newest-first <-> oldest-first. log_date is when the communication happened,
   so this is "sort by communication date". Each page's getLogFilterParams
   merges logSortParams(), so the CSV export follows the on-screen order.
   State is per document: scripts.js loads once per frame. */
let logSortDir = 'desc';

function logSortParams() {
  return logSortDir === 'asc' ? { sort: 'asc' } : {};
}

function toggleLogDateSort(btn) {
  logSortDir = logSortDir === 'asc' ? 'desc' : 'asc';
  const asc = logSortDir === 'asc';
  btn.title = asc ? 'Oldest first. Click for newest first' : 'Newest first. Click for oldest first';
  const icon = btn.querySelector('i');
  if (icon) icon.className = asc ? 'fa-solid fa-sort-up' : 'fa-solid fa-sort-down';
  tabLogGet(0);
}

/* Firm-local "now" as a datetime-local value (YYYY-MM-DDTHH:MM). The firm
   zone, not the browser's: POST /api/log reads a naive date as firm time.
   communicate.html keeps its own copy (it does not load this file). */
function firmNowLocalInput() {
  const parts = firmWallParts(new Date());
  if (!parts) return '';   // no zone: no firm "now" — AddLogDialog offers no When
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

/* Add Log — the case and contact Log tabs' manual note. A note may be logged
   after the fact: When defaults to now; left as offered, no date is sent and
   the server stamps the row, a changed time goes as `date` (firm-local; the
   server refuses a future one and keeps the typing time in log_extra.logged_at).
   A firm with no time zone set gets no When: the note is logged as of now. */
function AddLogDialog(linkType, linkId, onDone) {
  const now = firmNowLocalInput();
  return Swal.fire({
    title: 'Add Log:',
    customClass: { htmlContainer: 'alg-html' },
    html: `<textarea id="addLogText" class="alg-text"></textarea>` + (now
      ? `
           <div class="alg-when"><label for="addLogWhen" class="yc-flabel">When</label>
           <input type="datetime-local" id="addLogWhen" value="${now}" max="${now}"></div>`
      : `<div class="alg-when"><span class="yc-hint" id="addLogNoZone">${FIRM_ZONE_UNSET}, so this note is logged as of now.</span></div>`),
    showCancelButton: true,
    confirmButtonText: 'Log',
    showLoaderOnConfirm: true,
    preConfirm: async () => {
      const text = E('addLogText').value;
      const when = now ? E('addLogWhen').value : now;
      if (!text) { Swal.showValidationMessage('Please add a log message'); return false; }
      if (now && !when) { Swal.showValidationMessage('Pick when this happened'); return false; }
      if (now && when > firmNowLocalInput()) { Swal.showValidationMessage('That is in the future'); return false; }
      try {
        await P.apiSend('/api/log', 'POST', {
          type: 'note', link_type: linkType, link_id: linkId, data: text,
          ...(when !== now ? { date: when } : {})
        });
        Toast.fire({ icon: 'success', title: 'Logged!' });
        if (onDone) onDone();
      } catch (err) {
        Toast.fire({ icon: 'error', title: 'Error', text: err.message });
      }
    }
  });
}

/* When a backdated log row was really typed: log_extra.logged_at (an ISO
   instant), written only when staff gave the entry a time by hand (POST
   /api/log `date`). A Date, or null for every other row. */
function logEnteredAt(entry) {
  let x = entry && entry.log_extra;
  if (typeof x === 'string') { try { x = JSON.parse(x); } catch { return null; } }
  if (!x || typeof x !== 'object' || !x.logged_at) return null;
  const d = new Date(x.logged_at);
  return Number.isNaN(d.getTime()) ? null : d;
}

/* An instant as firm-local parts (the log's dates are firm wall clock); with
   no firm zone, UTC parts carrying `utc: true` for the caller to say so. */
function firmParts(d) {
  const o = firmZoneOpts({ year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const utc = !firmZone();
  if (utc) delete o.timeZoneName;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', o).formatToParts(d).map(p => [p.type, p.value]));
  if (utc) parts.utc = true;
  return parts;
}

/* The Date/Time cell of every log table. A backdated row gets a second,
   muted line saying when it was really typed — the date above it is the time
   staff gave it, so without this a backdated row reads as recorded on time. */
function logDateHtml(entry) {
  const date = escText(entry.formatted_date);
  const at = logEnteredAt(entry);
  if (!at) return date;
  const shown = new Intl.DateTimeFormat('en-US', firmZoneOpts({ year: 'numeric', month: 'short',
    day: 'numeric', hour: 'numeric', minute: '2-digit'
  })).format(at);
  return `${date}<span class="yc-hint log-entered" title="Its time was set by hand; this is when it was typed into the log">entered ${escText(shown)}</span>`;
}

/* CSV: the Entered column, firm-local YYYY-MM-DD HH:MM; empty unless backdated. */
function logEnteredCsv(entry) {
  const at = logEnteredAt(entry);
  if (!at) return '';
  const p = firmParts(at);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}${p.utc ? ' UTC' : ''}`;
}

function logExtrasIcon(entry) {
  if (!logHasExtras(entry.log_extra)) return '';
  return ` <i class="fa-solid fa-circle-info" title="View details"
              style="color:var(--text-muted);cursor:pointer;font-size:0.85em"
              onclick="showLogDetails(${entry.log_id});return false"></i>`;
}

/* ── About-link badge (About-link S3) ─────────────────────────────────────
   Renders in the entity cell of every log feed row, AFTER the primary link.
   Two states:
     · about set  → second line: link icon + hydrated label (about_case_number
                    / about_contact_name from listLog's PK-gated joins;
                    falls back to the raw type:id for unhydrated values, e.g.
                    docket-form about values or appt/bill/task/event types).
                    Click opens LogAboutDialog (change / remove).
     · no about   → a single muted link icon, click opens LogAboutDialog to
                    set one. Mirrors the OrphanAdoptDialog user-plus icon
                    precedent on the global feed: per-row fix-up affordance.

   refreshExpr is a JS EXPRESSION STRING embedded verbatim in the onclick
   (e.g. "() => tabLogGet(0)"); it must contain no quote characters —
   enforced below by failing loudly (empty badge + console.error) rather
   than silently emitting a broken attribute. Only entry.log_id (coerced to
   Number) is interpolated from row data into the handler — every displayed
   string goes through escText/escAttr, same rule as buildLogDataCell
   (about labels are attacker-reachable via the API).

   hasPrimaryLink: whether the cell already rendered a primary entity link.
   When false (exactly the orphan rows this feature exists for), the set-
   state badge renders inline after the type icon instead of opening with a
   dangling <br>. */
function logAboutBadge(entry, refreshExpr, hasPrimaryLink = true) {
  const rid = Number(entry.log_id);
  if (!Number.isInteger(rid) || rid <= 0) return '';
  if (/["']/.test(String(refreshExpr))) {
    console.error('logAboutBadge: refreshExpr must not contain quotes:', refreshExpr);
    return '';
  }
  const open = `LogAboutDialog(${rid}, ${refreshExpr});return false`;

  if (entry.log_about_type) {
    let label;
    if (entry.log_about_type === 'case') {
      label = entry.about_case_number || entry.log_about_id;
    } else if (entry.log_about_type === 'contact') {
      label = entry.about_contact_name || ('Contact ' + entry.log_about_id);
    } else {
      label = entry.log_about_type + ': ' + entry.log_about_id;
    }
    const lead = hasPrimaryLink ? '<br>' : ' ';
    return `${lead}<a href="#" class="log-about-badge" onclick="${open}"
       title="About: ${escAttr(label)} \u2014 click to change or remove"><i class="fa-solid fa-link"></i> ${escText(label)}</a>`;
  }
  return ` <a href="#" class="log-about-add" onclick="${open}"
       title="Link to a case or contact\u2026"><i class="fa-solid fa-link"></i></a>`;
}

/* Once-per-document styles for the badge + LogAboutDialog. Same guarded-IIFE
   pattern as injectContactPickerStyles. */
(function injectLogAboutStyles() {
  if (typeof document === 'undefined') return;
  if (document.getElementById('log-about-styles')) return;
  const style = document.createElement('style');
  style.id = 'log-about-styles';
  style.textContent = `
    .log-about-badge { font-size: 0.85em; color: var(--accent-2, #4a7); text-decoration: none; }
    .log-about-badge:hover { text-decoration: underline; }
    .log-about-badge .fa-link { font-size: 0.9em; }
    .log-about-add { color: var(--text-muted, #888); opacity: 0.55; text-decoration: none; }
    .log-about-add:hover { opacity: 1; }
    .log-about-add .fa-link { font-size: 0.8em; }
    /* Dialog: same dropdown-spill fix as cad/oad/na — let the embedded
       Case/Contact picker escape SWAL's overflow:auto html container. */
    .swal2-html-container.lab-html { overflow: visible; }
    .lab-html .cp-dropdown { max-height: 12em; }
    .lab-current { text-align: left; font-size: 0.92em; margin: 0 0 0.6em; }
    .lab-current:empty { display: none; }
    .lab-kind-row { display: flex; gap: 1.2em; text-align: left; margin: 0 0 0.5em; font-size: 0.95em; }
    .lab-chosen { font-size: 0.85em; color: var(--text-2, #555); margin-top: 0.35em; text-align: left; }
    .lab-chosen:empty { display: none; }
    /* logDateHtml's "entered …" line under a hand-set date. */
    .logTable .log-entered { display: block; font-style: italic; }
    /* AddLogDialog. The input rule goes through .swal2-html-container (0-3-1)
       to beat style.css's 0-2-1 width:200px control rule, which loads after. */
    .alg-text { display: block; width: 100%; box-sizing: border-box; height: 5em; resize: vertical; }
    .alg-when { display: flex; align-items: center; gap: 0.5em; margin-top: 0.6em; text-align: left; }
    .alg-when .yc-flabel { margin-right: 0; }
    .swal2-html-container.alg-html input[type="datetime-local"] { flex: 1; min-width: 0; width: auto; }
  `;
  document.head.appendChild(style);
})();

/* Escape a string for safe insertion inside an HTML attribute value
   (quoted with double quotes). Also escapes < to avoid breaking out of
   attribute context if the browser tolerates malformed input. */
function escAttr(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;');
}

/* Escape a string for insertion as TEXT between tags (innerHTML sinks).
   & and < are the two that actually matter in text context; > " ' are
   escaped too so this is safe to reuse in either context without thinking.
   Entities render back to the literal characters, so there is no visual
   change to the escaped output.

   & MUST be replaced first or the entities we insert get double-escaped. */
function escText(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* Build the Data cell HTML — each key gets its own .log-data-row line,
   with a title attribute carrying the full value for hover-reveal.

   EVERYTHING here is attacker-reachable and lands in innerHTML: log_data is
   written by the email/phone ingest pipelines, by court-email parsing, and
   (since the task cancel/complete note) by an UNAUTHENTICATED endpoint. Keys
   AND values AND the raw non-JSON fallback all go through escText. Do not
   interpolate anything from `entry` here without escaping it. */
function buildLogDataCell(entry) {
  let inner;
  try {
    const raw = (entry.log_data || '').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
    const jsonData = JSON.parse(raw);
    // Case-insensitive de-dupe: some legacy/ingest rows carry both a cased
    // and lowercase twin of the same field (e.g. From + from), which would
    // otherwise render as two identical rows. Keep the first occurrence of
    // each case-folded key; the canonical (usually cased) key wins because
    // writers emit it first.
    const seen = new Set();
    const keys = Object.keys(jsonData).filter(k => {
      const lc = k.toLowerCase();
      if (seen.has(lc)) return false;
      seen.add(lc);
      return true;
    });
    inner = keys.map(key => {
      let v = jsonData[key];
      try { v = decodeURIComponent(String(v)); } catch { /* leave as-is */ }
      const titleSafe = escAttr(v);
      return `<div class="log-data-row" title="${titleSafe}"><b>${escText(key)}:</b> ${escText(v)}</div>`;
    }).join('');
  } catch {
    const raw = entry.log_data || '';
    inner = `<div class="log-data-row" title="${escAttr(raw)}">${escText(raw)}</div>`;
  }
  return `<div class="log-data-cell">${inner}</div>`;
}

/* SWAL inspector — fetches full row via GET /api/log/:id and renders a
   pretty-printed payload. Tolerates missing fields (e.g. if the GET-one
   SELECT is thinner than expected) by showing null for anything absent. */
async function showLogDetails(logId) {
  try {
    const r = await P.apiSend('/api/log/' + encodeURIComponent(logId), 'GET');
    const e = (r && (r.entry || r.data)) || r || {};

    let decodedData;
    try {
      const raw = (e.log_data || '').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
      const parsed = JSON.parse(raw);
      // Case-insensitive de-dupe to match buildLogDataCell — drop lowercase
      // twins of cased keys so the inspector mirrors what the cell shows.
      const seen = new Set();
      decodedData = Object.fromEntries(
        Object.entries(parsed)
          .filter(([k]) => {
            const lc = k.toLowerCase();
            if (seen.has(lc)) return false;
            seen.add(lc);
            return true;
          })
          .map(([k, v]) => {
            try { return [k, decodeURIComponent(String(v))]; }
            catch { return [k, v]; }
          })
      );
    } catch {
      decodedData = e.log_data || null;
    }

    const payload = {
      id:        e.log_id,
      type:      e.log_type,
      date:      e.log_date || e.formatted_date || null,
      direction: e.log_direction || null,
      from:      e.log_from || null,
      to:        e.log_to || null,
      subject:   e.log_subject || null,
      by:        e.by_name || e.log_by || null,
      link: {
        type:   e.log_link_type || null,
        id:     e.log_link_id || null,
        legacy: e.log_link || null,
      },
      // About-link S3.1: secondary attribution, hydrated by getLogEntry's
      // PK-gated joins. Mirrors the badge so the inspector never omits a
      // field the row shows. null (not an empty block) when unset.
      about: e.log_about_type ? {
        type:  e.log_about_type,
        id:    e.log_about_id,
        label: e.about_case_number || e.about_contact_name || null,
      } : null,
      message: e.log_message || null,
      data:    decodedData,
      extra:   e.log_extra || null,
    };

    const escaped = JSON.stringify(payload, null, 2)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

    Swal.fire({
      customClass: { popup: 'yc-popup' },
      title: `Log #${e.log_id || logId}`,
      html: `<pre style="text-align:left;max-height:60vh;overflow:auto;
                          font-size:0.85em;white-space:pre-wrap;
                          word-break:break-word;margin:0">${escaped}</pre>`,
      width: 800,
      confirmButtonText: 'Close',
    });
  } catch (err) {
    Toast.fire({
      icon: 'error',
      title: 'Failed to load log details',
      text: err && err.message ? err.message : String(err),
    });
  }
}

/* renderLogPagination used to live here — the ellipsis-windowed pager that
   emailIngest/phoneIngest each ported a copy of. The engine is now
   YcPager.renderPages (/js/ycPager.js), which renderLogFooter below calls
   through YcPager.renderFooter; the old "no « » arrows (per spec)" rule is
   deliberately retired with it — the shared pager has arrows everywhere. */

/* Toggle the data-column collapse class on the log table and persist
   to yc.log.expand. Wired by renderLogFooter to the checkbox it injects. */
function toggleLogDataExpand() {
  const t = E('logTable');
  const cb = E('logExpandData');
  if (!t || !cb) return;
  t.classList.toggle('log-data-expanded', cb.checked);
  // The switch is the master reset: drop every per-cell override so the whole
  // table follows it again. Without this, a cell expanded while the switch was
  // off would stay pinned open after the switch is turned off a second time.
  t.querySelectorAll('.log-data-cell.is-expanded, .log-data-cell.is-collapsed')
    .forEach(c => c.classList.remove('is-expanded', 'is-collapsed'));
  setTabPref('log', 'expand', cb.checked ? 'true' : 'false');
}

/* Render the full log-table footer: pagination | range | limit | toggle | print + export.
   `exportFn` is optional — omit to hide the Export button. jumpFn(pageNum) is
   1-based, as it always was; the shared pager hands back 0-based indexes and
   the +1 lives here so no caller changes.

   The 'log' page size stays on its original pref (yc.log.limit via
   setTabPref) rather than the module's per-surface map: every consumer of
   this footer — index Logs, case.html, contact.html — already reads that
   pref at boot, and the three ARE one surface on purpose (the same lever
   everywhere a log table appears). */
function renderLogFooter(containerEl, data, curLimit, offset, jumpFn, exportFn) {
  const total = data.total || 0;

  // Expand pref — read on every render and reflected onto the table class so
  // the source of truth is the pref, not the in-DOM class. The switch's
  // change handler (toggleLogDataExpand) writes back and clears per-cell
  // overrides; the module only draws the control.
  const tbl = E('logTable');
  const isExpanded = getTabPref('log', 'expand', 'false') === 'true';
  if (tbl) tbl.classList.toggle('log-data-expanded', isExpanded);

  YcPager.renderFooter(containerEl, {
    total, limit: Number(curLimit), offset,
    shown: (data.entries && data.entries.length) || 0,
    onPage: (p) => jumpFn(p + 1),
    onLimit: (n) => {
      setTabPref('log', 'limit', n);
      // Bare on purpose: resolves to the CALLING PAGE's global `limit` (the
      // shared lever this footer's inline handler always wrote); the renamed
      // parameter above is what keeps it from being shadowed here.
      limit = n;
      tabLogGet(0);
    },
    expand: {
      label: 'Expand rows', title: 'Expand data rows in the log table',
      checked: isExpanded, inputId: 'logExpandData',
      onChange: toggleLogDataExpand,
    },
    onPrint: true,
    onExport: exportFn || null,
  });
}

/* renderEventsFooter is gone: its two callers (the shell's Events tab,
   tasks.html) call YcPager.renderFooter directly — the wrapper only existed
   to share renderLogPagination, which lives in the module now. */

/* CSV export — three-step flow:
     1. Probe (limit=1) to learn the total under current filters.
     2. Ask the user via Swal: export a from–to range, or export all (with a
        soft warning when total > MAX_EXPORT_ROWS).
     3. Fetch the chosen range and download.
   `getFilterParams()` returns the current filter set WITHOUT limit/offset.
   One flow for every paged list: LIST_CSV (below) names each list's endpoint,
   where its rows and total sit in the response, and its columns. The log is
   one caller; the shell's Cases / Contacts / Appts / Events tabs and
   tasks.html pass the params of the fetch that drew their footer, so Export
   writes the list on screen. None of these routes caps `limit`, which is what
   lets "export all" be one request. `send` defaults to the shell's apiSend
   (tasks.html passes its own: it can sit two frames deep). */
const MAX_EXPORT_ROWS = 10000;

async function exportLogCsv(getFilterParams, filenamePrefix) {
  return exportListCsv('log', getFilterParams, { filenamePrefix });
}

async function exportListCsv(kind, getFilterParams, opts) {
  const spec = LIST_CSV[kind];
  if (!spec) throw new Error(`exportListCsv: unknown list "${kind}"`);
  opts = opts || {};
  const filenamePrefix = opts.filenamePrefix || spec.prefix;
  const send = opts.send || ((...a) => P.apiSend(...a));

  // ── Step 1: probe for total
  showProcessingSwal();
  let total;
  try {
    const probe = await send(spec.endpoint, 'GET',
      { ...getFilterParams(), limit: 1, offset: 0 });
    total = (probe && probe[spec.total]) || 0;
    Swal.close();
  } catch (err) {
    Swal.close();
    Toast.fire({
      icon: 'error',
      title: 'Export check failed',
      text: err && err.message ? err.message : String(err),
    });
    return;
  }

  if (total === 0) {
    Toast.fire({ icon: 'info', title: 'No rows match the current filters' });
    return;
  }

  // "As shown on screen" columns (D7, S3c) — computed NOW, from the live
  // visible set, so the export matches the table the user is looking at.
  // Tabs without a column model pass no viewColumns and see no choice.
  const viewCols = opts.viewColumns ? ycViewCsvColumns(opts.viewColumns(), spec.columns) : null;

  // ── Step 2: ask user — range vs all, and (model tabs) which columns
  const defaultTo = Math.min(total, MAX_EXPORT_ROWS);
  const showLargeWarning = total > MAX_EXPORT_ROWS;
  const totalStr = total.toLocaleString();

  const result = await Swal.fire({
    customClass: { popup: 'yc-popup' },
    title: 'Export to CSV',
    html: `
      <div class="export-csv-dialog" style="text-align:left;font-size:0.95em">
        <p style="margin:0 0 0.3em">Found <b>${totalStr}</b> matching rows.</p>
        <p class="yc-hint" style="margin:0 0 1em">Recommended max per export: ${MAX_EXPORT_ROWS.toLocaleString()} rows.</p>
        <label style="display:flex;align-items:center;flex-wrap:wrap;gap:0.4em;margin-bottom:0.7em">
          <input type="radio" name="exp_mode" value="range" checked>
          <span>Export rows</span>
          <input type="number" id="exp_from" min="1" max="${total}" value="1"
                 onfocus="this.parentNode.querySelector('input[value=&quot;range&quot;]').checked=true;this.select()">
          <span>to</span>
          <input type="number" id="exp_to" min="1" max="${total}" value="${defaultTo}"
                 onfocus="this.parentNode.querySelector('input[value=&quot;range&quot;]').checked=true;this.select()">
          <span class="yc-hint">(of ${totalStr})</span>
        </label>
        <label style="display:flex;align-items:center;gap:0.5em">
          <input type="radio" name="exp_mode" value="all">
          <span>Export all ${totalStr} rows${
            showLargeWarning
              ? '<span style="color:var(--danger);font-size:0.88em;margin-left:0.4em">— large, may be slow or fail</span>'
              : ''
          }</span>
        </label>
        ${viewCols ? `
        <div style="margin-top:0.9em">
          <label style="display:flex;align-items:center;gap:0.5em;margin-bottom:0.4em">
            <input type="radio" name="exp_cols" value="all" checked>
            <span>All columns (${spec.columns.length})</span>
          </label>
          <label style="display:flex;align-items:center;gap:0.5em">
            <input type="radio" name="exp_cols" value="view">
            <span>As shown on screen (${viewCols.length})</span>
          </label>
        </div>` : ''}
      </div>
    `,
    showCancelButton: true,
    confirmButtonText: 'Export',
    cancelButtonText: 'Cancel',
    focusConfirm: false,
    preConfirm: () => {
      const modeEl = document.querySelector('input[name="exp_cols"]:checked');
      const view = !!(modeEl && modeEl.value === 'view');   // absent radios = full
      const rangeEl = document.querySelector('input[name="exp_mode"]:checked');
      if (!rangeEl) { Swal.showValidationMessage('Choose an option'); return false; }
      if (rangeEl.value === 'all') return { from: 1, to: total, view };
      const from = parseInt(document.getElementById('exp_from').value, 10);
      const to   = parseInt(document.getElementById('exp_to').value, 10);
      if (isNaN(from) || isNaN(to)) {
        Swal.showValidationMessage('Enter numbers for both From and To');
        return false;
      }
      if (from < 1) {
        Swal.showValidationMessage('From must be at least 1');
        return false;
      }
      if (to > total) {
        Swal.showValidationMessage(`To must be at most ${total}`);
        return false;
      }
      if (from > to) {
        Swal.showValidationMessage('From must be ≤ To');
        return false;
      }
      return { from, to, view };
    },
  });

  if (!result.isConfirmed) return;
  const { from, to, view } = result.value;
  const limit  = to - from + 1;
  const offset = from - 1;

  // ── Step 3: fetch range and download
  showProcessingSwal();
  try {
    const data = await send(spec.endpoint, 'GET',
      { ...getFilterParams(), limit, offset });
    Swal.close();

    const entries = (data && data[spec.rows]) || [];
    if (entries.length === 0) {
      Toast.fire({ icon: 'info', title: 'No rows returned' });
      return;
    }

    const asView = !!(viewCols && view);
    const csv = buildCsv(asView ? viewCols : spec.columns, entries);
    const ts = new Date().toISOString().slice(0, 10);
    const viewSuffix = asView ? '-view' : '';
    const rangeSuffix = (from === 1 && to === total) ? '' : `-${from}-${to}`;
    downloadFile(csv, `${filenamePrefix}${viewSuffix}${rangeSuffix}-${ts}.csv`, 'text/csv;charset=utf-8;');
    Toast.fire({ icon: 'success', title: `Exported ${entries.length} rows` });
  } catch (err) {
    Swal.close();
    Toast.fire({
      icon: 'error',
      title: 'Export failed',
      text: err && err.message ? err.message : String(err),
    });
  }
}

/* Columns exported. Adjust this list if you want different defaults. */
const LOG_CSV_COLUMNS = [
  { key: 'log_id',         label: 'Log ID' },
  { key: 'formatted_date', label: 'Date/Time' },
  { key: 'log_date',       label: 'Date (ISO)' },
  { key: 'entered',        label: 'Entered (if backdated)', get: logEnteredCsv },
  { key: 'log_type',       label: 'Type' },
  { key: 'log_direction',  label: 'Direction' },
  { key: 'log_link_type',  label: 'Link Type' },
  { key: 'log_link_id',    label: 'Link ID' },
  { key: 'log_link',       label: 'Link (legacy)' },
  { key: 'contact_id',     label: 'Contact ID' },
  { key: 'contact_name',   label: 'Contact Name' },
  { key: 'case_id',        label: 'Case ID' },
  { key: 'case_number',    label: 'Case Number' },
  { key: 'log_from',       label: 'From' },
  { key: 'log_to',         label: 'To' },
  { key: 'log_subject',    label: 'Subject' },
  { key: 'log_message',    label: 'Message' },
  { key: 'log_data',       label: 'Data' },
  { key: 'log_extra',      label: 'Extra' },
  { key: 'by_name',        label: 'By' },
];

// Every cell and header goes through the shared formula-injection neutraliser
// (public/js/csvSafe.js — = + - @ tab CR → leading ', plain numbers kept):
// log subjects, messages and data are SMS / email text clients wrote. Each
// page that calls exportLogCsv loads /js/csvSafe.js (case, contact, index —
// pinned by tests/csvSafe.test.js); a page without it fails the export loudly
// rather than writing raw cells.
function buildLogCsv(rows) {
  return buildCsv(LOG_CSV_COLUMNS, rows);
}

function buildCsv(columns, rows) {
  const header = ycCsvSafe.line(columns.map(c => c.label));
  const lines = rows.map(r =>
    ycCsvSafe.line(columns.map(c => (c.get ? c.get(r) : r[c.key])))
  );
  return '\ufeff' + header + '\r\n' + lines.join('\r\n');
}

/* Column getters shared by the list exports. A DATE column crosses the wire
   as UTC-midnight ISO, so the calendar date is its first ten characters \u2014
   never new Date(), which would shift it west of UTC. The aggregated
   contacts/cases columns arrive as JSON text or an array, and a case with no
   contact aggregates to one all-null entry. */
const csvDate = (v) => (v ? String(v).slice(0, 10) : '');
const csvList = (v) => (typeof v === 'string' ? JSON.parse(v) : v) || [];
function csvUserName(id) {
  const users = (window.firmData && window.firmData.users) || [];
  const u = users.find(x => Number(x.user) === Number(id));
  return u ? u.user_name : `#${id}`;
}

const CASE_CSV_COLUMNS = [
  { key: 'case_id',      label: 'Case ID' },
  { key: 'case_number',  label: 'Case Number' },
  { key: 'case_caption', label: 'Caption' },
  { key: 'case_type',    label: 'Type' },
  { key: 'case_subtype', label: 'Subtype' },
  { key: 'case_chapter', label: 'Chapter' },
  { key: 'case_stage',   label: 'Stage' },
  { key: 'case_status',  label: 'Status' },
  { key: 'case_judge',   label: 'Judge' },
  { key: 'case_trustee', label: 'Trustee' },
  { key: 'brand_name',   label: 'Brand' },
  { key: 'open',         label: 'Opened' },
  { key: 'file',         label: 'Filed' },
  { key: 'close',        label: 'Closed' },
  { key: 'contacts',     label: 'Contacts', get: (r) => csvList(r.contacts)
      .filter(c => c.contact_id)
      .map(c => c.contact_name + (c.contact_relate ? ` (${c.contact_relate})` : ''))
      .join('; ') },
];

/* ── List-tab column model (custom_table_view S1) ───────────────────────────
   One declarative definition per list tab: [{key, label, render?, sort?,
   default_on, min_width?}]. render(row) returns the CELL's innerHTML and
   OWNS ITS ESCAPING (escText / fileLinkHtml), reproducing what the tab's
   old positional template produced byte for byte; a column without render
   shows escText(row[key]). `sort` is the tab's existing sort-whitelist key
   (nothing from the model ever reaches SQL except through those
   whitelists); absent = unsortable header. `cls` (optional) is a CSS class
   stamped on the column's <th> AND every <td> — how the Cases Caption
   column keeps the `col-caption` class the caption-mode CSS selects on.
   `th_extra` (optional) is a raw attribute string appended to the <th>
   after onclick — how the Appts/Events Date columns keep their
   data-sort-upcoming + title attributes (their labels carry the static
   "⇅", a boot no-op for sortMarksSync because those tabs default to the
   upcoming sort). `csv` (optional) is the column's export-view text
   producer, or false to exclude it from exports — see ycViewCsvColumns
   below. Model fields are STATIC CODE LITERALS only — `sort`,
   `label`, `cls` and `th_extra` are interpolated into header/cell markup,
   so no model value may ever come from settings or user data — with ONE
   carve-out (custom_table_view S4): a custom-field column built from the
   field_defs registry may join a model at runtime when its key has passed
   KEY_RE (^cf_[a-z][a-z0-9_]{1,56}$ — the safe charset is what lets it
   ride as `sort` inside the onclick), its label flows through escText like
   every label, and it sets no `cls`/`th_extra`. default_on decides which
   half of the picker's storage governs a column: a default_on column shows
   unless its key is in the stored HIDDEN set (cols_off — so a later-added
   default column shows for everyone), a default_on:false column (the cf
   columns) shows only when its key is in the stored TURNED-ON set
   (cols_on, the S4 Cases extension). min_width is still unread.
   Definitions live next to their tabs in index.html (CONTACT_COLUMNS is
   the first); these renderers are the whole mechanism. The header carries
   the same inline onclick="sort(this, …)" as the old static markup, which
   sort()/sortSelect() select on (th[onclick^="sort("]). */
function ycColsHeadRender(table, cols) {
  if (!table) return;
  const html = cols.map((c) =>
    `<th${c.cls ? ` class="${c.cls}"` : ''}${c.sort ? ` onclick="sort(this, '${c.sort}')"` : ''}${c.th_extra || ''}>${escText(c.label)}</th>`).join('');
  if (table.rows.length) table.rows[0].innerHTML = html;
  else table.insertRow().innerHTML = html;
}
function ycColsRowHtml(cols, row) {
  return cols.map((c) =>
    `<td${c.cls ? ` class="${c.cls}"` : ''}>${c.render ? c.render(row) : escText(row[c.key] ?? '')}</td>`).join('');
}
/* A custom-field cell's display text per field type (custom_table_view S4 /
   design memo D4): text as-is; number with DECIMAL(18,4)'s trailing zeros
   trimmed ("1234.5000" shows as "1234.5"); select shows the stored VALUE
   (labels are picker vocabulary); boolean Yes / blank; multiselect comma-
   joined (the live column is JSON, so mysql2 hands over a real ARRAY —
   handled first — while a string shape still parses); date in the lists'
   house format ('%b. %e, %Y' — 'Nov. 20, 2026', and yes 'May.' with the
   dot, matching the SQL-formatted date columns), computed from the 10-char
   prefix, never through new Date() (a UTC shift would move the calendar
   date). Used by the cf column renders AND their export-view csv
   producers, so the file always matches the cell. */
function ycCfCellText(type, v) {
  if (v == null || v === '') return '';
  if (type === 'boolean') return (v === true || v === 1 || v === '1' || v === 'true') ? 'Yes' : '';
  if (type === 'date') {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v));
    if (!m) return String(v);
    const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return `${MON[+m[2] - 1]}. ${+m[3]}, ${m[1]}`;
  }
  if (type === 'multiselect') {
    if (Array.isArray(v)) return v.join(', ');
    try { const a = JSON.parse(v); if (Array.isArray(a)) return a.join(', '); } catch (_) { /* raw */ }
  }
  if (type === 'number') {
    // Lossless trim (no Number() — DECIMAL(18,4) can exceed double precision).
    return String(v).replace(/^(-?\d+)\.(\d*?)0+$/, (_, a, b) => (b ? `${a}.${b}` : a));
  }
  return String(v);
}

/* "As shown on screen" CSV columns (custom_table_view S3c): the visible
   model columns, in screen order, as buildCsv column specs. Each model
   column may carry `csv` — a plain-TEXT producer for its export value
   (needed where the cell is a composite the per-key CSV constants split or
   lack), or `false` to keep it out of exports (action/button columns).
   Without `csv`, the tab's *_CSV_COLUMNS twin with the same key supplies
   the value; without a twin, the raw row field. Labels come from the model
   (the screen), sort glyphs stripped. */
function ycViewCsvColumns(modelCols, csvCols) {
  return modelCols
    .filter((c) => c.csv !== false)
    .map((c) => {
      const twin = csvCols.find((x) => x.key === c.key);
      return { key: c.key, label: sortMarkStrip(c.label), get: c.csv || (twin && twin.get) };
    });
}

/* ── Column order + the Columns modal (custom_table_view R1) ────────────────
   Fred-ruled 2026-11-05: the four list tabs' filter-bar Columns dropdowns
   move to ONE modal, opened from a Columns button in the table footer
   (ycPager renderFooter's onColumns), and gain reordering. Storage adds a
   third per-tab key, yc.<tab>.cols_order.<uid> — a CSV of model keys in the
   user's chosen DISPLAY order. cols_off / cols_on keep their exact S4
   semantics; order composes with them, it never decides visibility. */

/* Reorder a copy of `cols` by a stored CSV of keys. Keys the model lacks
   drop out (a retired column); model columns the CSV lacks APPEND AT THE
   END, in model order — a column a later slice adds, or a cf column the
   defs fetch appends after the order was saved, shows up at the right edge
   until the user places it. (An anchor-insert rule — "after its model
   predecessor" — was tried first and scrambles the saved order whenever
   several trailing columns chain off a predecessor the user moved.) An
   empty or all-unknown CSV returns the model order. */
function ycColsOrder(cols, csv) {
  const byKey = new Map(cols.map((c) => [c.key, c]));
  const placed = String(csv || '').split(',').filter((k) => byKey.has(k));
  if (!placed.length) return cols.slice();
  const have = new Set(placed);
  return placed.map((k) => byKey.get(k)).concat(cols.filter((c) => !have.has(c.key)));
}

/* The shared Columns modal. `cols` arrive in DISPLAY order (the caller runs
   ycColsOrder first); `defaultKeys` is the model's natural order (Reset);
   `visibleKeys` seeds the checkboxes. Rows reorder by drag (desktop) or the
   ↑/↓ buttons (touch — HTML5 DnD does not fire there). Save hands the
   caller { orderedKeys, checkedKeys }; at least one box must stay checked.
   Labels are free text once cf columns exist, so every label is built with
   textContent, never interpolated markup. Styling is inline on the rows —
   scripts.js's injected CSS loses specificity ties to style.css (CLAUDE.md),
   and inline styles sidestep that class of bug entirely. */
async function ycColsDialog({ title, cols, defaultKeys, visibleKeys, onSave }) {
  const visible = new Set(visibleKeys);
  const result = await Swal.fire({
    customClass: { popup: 'yc-popup' },
    title: title || 'Columns',
    html: `<div id="ycColsList" style="text-align:left;max-height:55vh;overflow-y:auto"></div>
      <div style="text-align:left;margin-top:0.6em">
        <a href="#" id="ycColsReset" style="font-size:0.85em">Reset order</a>
      </div>`,
    showCancelButton: true,
    confirmButtonText: 'Apply',
    cancelButtonText: 'Cancel',
    focusConfirm: false,
    didOpen: (popup) => {
      const list = popup.querySelector('#ycColsList');
      const rowOf = (c) => {
        const row = document.createElement('div');
        row.className = 'yc-cols-row';
        row.dataset.key = c.key;
        row.draggable = true;
        row.style.cssText = 'display:flex;align-items:center;gap:0.5em;padding:0.25em 0.2em;border-bottom:1px solid rgba(128,128,128,0.25)';
        const grip = document.createElement('span');
        grip.textContent = '≡';
        grip.style.cssText = 'cursor:grab;opacity:0.6;user-select:none';
        const lab = document.createElement('label');
        lab.style.cssText = 'display:flex;align-items:center;gap:0.5em;flex:1 1 auto;min-width:0;margin:0';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = visible.has(c.key);
        box.style.cssText = 'width:auto;flex:0 0 auto';
        const txt = document.createElement('span');
        txt.textContent = sortMarkStrip(c.label);         // free text — never markup
        txt.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
        lab.appendChild(box);
        lab.appendChild(txt);
        const nav = document.createElement('span');
        nav.style.cssText = 'display:flex;gap:0.2em;flex:0 0 auto';
        [['↑', -1], ['↓', 1]].forEach(([glyph, dir]) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = glyph;
          b.title = dir < 0 ? 'Move up' : 'Move down';
          b.style.cssText = 'width:2em;padding:0.1em 0;line-height:1.2';
          b.onclick = () => {
            const sib = dir < 0 ? row.previousElementSibling : row.nextElementSibling;
            if (!sib) return;
            list.insertBefore(row, dir < 0 ? sib : sib.nextElementSibling);
          };
          nav.appendChild(b);
        });
        row.appendChild(grip);
        row.appendChild(lab);
        row.appendChild(nav);
        return row;
      };
      cols.forEach((c) => list.appendChild(rowOf(c)));
      // Drag reorder: drop the dragged row before/after the row under the
      // cursor by its vertical midpoint. Touch never fires these — the
      // arrows are the touch path.
      let dragging = null;
      list.addEventListener('dragstart', (e) => {
        dragging = e.target.closest('.yc-cols-row');
        if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
      });
      list.addEventListener('dragover', (e) => {
        e.preventDefault();
        const over = e.target.closest('.yc-cols-row');
        if (!dragging || !over || over === dragging) return;
        const r = over.getBoundingClientRect();
        list.insertBefore(dragging, e.clientY < r.top + r.height / 2 ? over : over.nextElementSibling);
      });
      list.addEventListener('drop', (e) => e.preventDefault());
      list.addEventListener('dragend', () => { dragging = null; });
      popup.querySelector('#ycColsReset').onclick = (e) => {
        e.preventDefault();
        defaultKeys.forEach((k) => {
          const row = list.querySelector(`.yc-cols-row[data-key="${k}"]`);
          if (row) list.appendChild(row);
        });
      };
    },
    preConfirm: () => {
      const popup = Swal.getPopup();
      const rows = [...popup.querySelectorAll('.yc-cols-row')];
      const orderedKeys = rows.map((r) => r.dataset.key);
      const checkedKeys = rows.filter((r) => r.querySelector('input').checked).map((r) => r.dataset.key);
      if (!checkedKeys.length) {
        Swal.showValidationMessage('Keep at least one column');
        return false;
      }
      return { orderedKeys, checkedKeys };
    },
  });
  if (result && result.isConfirmed && result.value) onSave(result.value);
}

// Every column the list query returns. Only the PRIMARY phone and email \u2014
// a contact's other numbers and addresses are not in the list query (a
// backend change; ref/plans.md). Reports exports those today.
const CONTACT_CSV_COLUMNS = [
  { key: 'contact_id',      label: 'Contact ID' },
  { key: 'contact_name',    label: 'Name' },
  { key: 'contact_fname',   label: 'First' },
  { key: 'contact_mname',   label: 'Middle' },
  { key: 'contact_lname',   label: 'Last' },
  { key: 'contact_type',    label: 'Type' },
  { key: 'contact_phone',   label: 'Phone', get: (r) =>
      (r.contact_phone || '').replace(/(\d{3})(\d{3})(\d{4})/, '$1-$2-$3') },
  { key: 'contact_email',   label: 'Email' },
  { key: 'contact_address', label: 'Address' },
  { key: 'contact_city',    label: 'City' },
  { key: 'contact_state',   label: 'State' },
  { key: 'contact_zip',     label: 'Zip' },
  { key: 'dob',             label: 'DOB' },
  { key: 'contact_tags',    label: 'Tags' },
  { key: 'cases',           label: 'Cases', get: (r) => csvList(r.cases)
      .filter(c => c.case_id)
      .map(c => c.case_number || c.case_id)
      .join('; ') },
];

const APPT_CSV_COLUMNS = [
  { key: 'id',             label: 'Appt ID' },
  { key: 'format_date',    label: 'Date' },
  { key: 'time',           label: 'Time' },
  { key: 'contact_name',   label: 'Client' },
  { key: 'appt_client_id', label: 'Client ID' },
  { key: 'case_number',    label: 'Case Number' },
  { key: 'appt_case_id',   label: 'Case ID' },
  { key: 'appt_type',      label: 'Type' },
  { key: 'appt_length',    label: 'Length (min)' },
  { key: 'appt_platform',  label: 'Platform' },
  { key: 'status',         label: 'Status' },
  { key: 'user_name',      label: 'With' },
  { key: 'appt_note',      label: 'Note' },
];

// taskService.shapeRow's shape, not the table's column names.
const TASK_CSV_COLUMNS = [
  { key: 'id',      label: 'Task ID' },
  { key: 'status',  label: 'Status' },
  { key: 'title',   label: 'Title' },
  { key: 'desc',    label: 'Description' },
  { key: 'due',     label: 'Due',   get: (r) => csvDate(r.due) },
  { key: 'start',   label: 'Start', get: (r) => csvDate(r.start) },
  { key: 'to',      label: 'Assigned To', get: (r) => (r.to && r.to.name) || '' },
  { key: 'from',    label: 'Assigned By', get: (r) => (r.from && r.from.name) || '' },
  { key: 'link',    label: 'Linked Type', get: (r) => (r.link && r.link.type) || '' },
  { key: 'link_to', label: 'Linked To',   get: (r) => (r.link && (r.link.title || r.link.id)) || '' },
  { key: 'created', label: 'Created', get: (r) => r.created
      ? new Date(r.created).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
      : '' },
  { key: 'source',  label: 'Source' },
];

// The Calendar tab's list rows (caseEventService's read shape). starts_at /
// ends_at are firm-local naive text and go out verbatim.
const CALENDAR_CSV_COLUMNS = [
  { key: 'starts_at', label: 'Starts' },
  { key: 'ends_at',   label: 'Ends' },
  { key: 'all_day',   label: 'All Day', get: (r) => (r.all_day ? 'Yes' : '') },
  { key: 'kind_key',  label: 'Kind' },
  { key: 'title',     label: 'Title' },
  { key: 'type_key',  label: 'Type Key' },
  { key: 'source',    label: 'Source' },
  { key: 'source_id', label: 'Source ID' },
  { key: 'attached',  label: 'Attached To', get: (r) => {
      const d = r.display || {};
      return r.link_type === 'contact' ? (d.contact_name || `Contact #${r.link_id}`)
        : (d.case_label || r.docket || r.case_id || '');
    } },
  // Every client (display.contacts: own contact, then the case's debtors —
  // a joint case lists both), '; '-joined; older payloads: contact_name.
  { key: 'contact',   label: 'Contact', get: (r) => {
      const d = r.display || {};
      if (Array.isArray(d.contacts) && d.contacts.length) return d.contacts.map((c) => c.name || '').filter(Boolean).join('; ');
      return d.contact_name || '';
    } },
  { key: 'case_id',   label: 'Case ID' },
  { key: 'with',      label: 'With', get: (r) => {
      const a = (r.attendees || [])[0];
      if (!a) return '';
      return a.party === 'firm' ? 'Everyone' : a.party === 'user' ? csvUserName(a.id) : '';
    } },
  { key: 'state',      label: 'State' },
  { key: 'resolution', label: 'Resolution' },
];

/* The paged lists exportListCsv serves: endpoint, the response keys holding
   the rows and the total (appts names its total `counter`), the columns, and
   the default file prefix. */
const LIST_CSV = {
  log:      { endpoint: '/api/log',      rows: 'entries',  total: 'total',   columns: LOG_CSV_COLUMNS,     prefix: 'yisracase-log' },
  cases:    { endpoint: '/api/cases',    rows: 'cases',    total: 'total',   columns: CASE_CSV_COLUMNS,    prefix: 'yisracase-cases' },
  contacts: { endpoint: '/api/contacts', rows: 'contacts', total: 'total',   columns: CONTACT_CSV_COLUMNS, prefix: 'yisracase-contacts' },
  appts:    { endpoint: '/api/appts',    rows: 'appts',    total: 'counter', columns: APPT_CSV_COLUMNS,    prefix: 'yisracase-appts' },
  tasks:    { endpoint: '/api/tasks',    rows: 'data',     total: 'total',   columns: TASK_CSV_COLUMNS,    prefix: 'yisracase-tasks' },
};

/** A fetch's params as an export filter: the same query, without its page. */
function csvFilterOf(params) {
  const { limit, offset, ...filters } = params || {};
  return filters;
}

/** Export rows already in hand (the Calendar list: one capped fetch, no
 *  paging) \u2014 no probe, no range dialog. */
function exportRowsCsv(columns, rows, filenamePrefix) {
  if (!rows || !rows.length) {
    Toast.fire({ icon: 'info', title: 'Nothing to export' });
    return;
  }
  const ts = new Date().toISOString().slice(0, 10);
  downloadFile(buildCsv(columns, rows), `${filenamePrefix}-${ts}.csv`, 'text/csv;charset=utf-8;');
  Toast.fire({ icon: 'success', title: `Exported ${rows.length} rows` });
}

function downloadFile(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType || 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ──────────────────────────────────────────────────────────────────────────
   Phase 1 — Dialog rationalization primitives
   (ContactPicker, newContact, OrphanAdoptDialog) + shared helpers.

   These live here (not in a shell) so they're usable from the shell
   (index.html) and, in the future, from iframes. All network calls
   go through P.apiSend: in the shell P === window so P.apiSend ===
   window.apiSend; in an iframe P === parent and P.apiSend is the parent's
   auth wrapper (iframes also alias window.apiSend = P.apiSend).

   newContact opens the new contact/case file via the shell-global addFile
   on success. addFile is resolved defensively (shell global, else P.addFile)
   so a future iframe caller degrades to a toast rather than throwing.
   ────────────────────────────────────────────────────────────────────────── */

/* Format a 10-digit string as (###) ###-####. Non-10-digit input is
   returned as-is (after digit-stripping for display). Shared by the
   picker, the orphan dialog, and newContact's prefill. */
function fmtPhone(v) {
  const p = String(v == null ? '' : v).replace(/\D/g, '');
  return p.length === 10
    ? `(${p.slice(0, 3)}) ${p.slice(3, 6)}-${p.slice(6)}`
    : String(v == null ? '' : v);
}

/* Resolve the shell's addFile regardless of shell/iframe context.
   Returns a callable or null. */
function _resolveAddFile() {
  if (typeof addFile === 'function') return addFile;
  if (P && typeof P.addFile === 'function') return P.addFile;
  return null;
}

/* A link that opens a workspace file, as HTML for an innerHTML render:
     fileLinkHtml(text, kind, id, label[, title])
   → <a href="#" class="yc-file-link" data-file-kind data-file-id
        data-file-label [title]>text</a>
   The click is the delegated listener below: it calls
   addFile(label, kind, id) with the attribute values, which are the raw
   strings passed in here. Use this instead of building
   onclick="addFile('${name}',…)" source: names and dockets are free text,
   and a ' " or \ in one broke out of that string, or out of the attribute,
   in the shell's own document (wsurl S0b). */
function fileLinkHtml(text, kind, id, label, title) {
  return '<a href="#" class="yc-file-link"'
    + (title != null ? ' title="' + escAttr(title) + '"' : '')
    + ' data-file-kind="' + escAttr(kind) + '"'
    + ' data-file-id="' + escAttr(id) + '"'
    + ' data-file-label="' + escAttr(label) + '">'
    + escText(text) + '</a>';
}

/* One listener per document for every fileLinkHtml link. Capture phase so
   it runs before any row-level click handler, where the inline onclick it
   replaces used to run, and so a handler that stops propagation can't
   swallow it. */
if (!document.__ycFileLinks) {
  document.__ycFileLinks = true;
  document.addEventListener('click', function (e) {
    const a = e.target && e.target.closest ? e.target.closest('a.yc-file-link') : null;
    if (!a) return;
    e.preventDefault();
    const open = _resolveAddFile();
    if (open) open(a.dataset.fileLabel, a.dataset.fileKind, a.dataset.fileId);
  }, true);
}

/* Inject styles for the ContactPicker dropdown once per document.
   Mirrors the injectLogHelpersStyles IIFE pattern above (guarded by id). */
(function injectContactPickerStyles() {
  if (typeof document === 'undefined') return;
  if (document.getElementById('contact-picker-styles')) return;
  const style = document.createElement('style');
  style.id = 'contact-picker-styles';
  style.textContent = `
    .cp-wrap { position: relative; }
    .cp-input { width: 100%; box-sizing: border-box; }
    /* In-flow dropdown (no absolute/fixed positioning). Rendering it in the
       normal document flow inside the SWAL popup guarantees result rows are
       clickable — absolute/fixed/body-mounted variants fought SWAL's overflow
       clipping and pointer trap. The dialog simply grows taller; the popup
       scrolls if needed. */
    .cp-dropdown {
      background: var(--surface);
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-top: none;
      border-radius: 0 0 4px 4px;
      max-height: 16em;
      overflow-y: auto;
      box-shadow: 0 4px 10px rgba(0,0,0,0.12);
      text-align: left;
    }
    .cp-dropdown:empty { display: none; }
    .cp-row {
      padding: 0.4em 0.6em;
      cursor: pointer;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
    }
    .cp-row:last-child { border-bottom: none; }
    .cp-row:hover, .cp-row.cp-active { background: var(--hover); }
    .cp-row .cp-name { font-weight: bold; }
    /* --text-2, not --text-muted: on the hovered/active row (--hover) muted
       measures 4.43 in dark. --text-2 is 4.55 light / 6.97 dark there, and
       "secondary text" is the role this line actually is. */
    .cp-row .cp-sub { font-size: 0.85em; color: var(--text-2); }
    .cp-empty { padding: 0.4em 0.6em; color: var(--text-muted); font-size: 0.9em; background: var(--surface); }

    /* ── Header / value ── */
    .oad-header { margin-bottom: 0.4em; }
    .oad-value { font-size: 1.15em; font-weight: bold; }

    /* ── De-emphasized top half (the start-date is rarely touched) ──
       Muted, smaller, set apart by a hairline below it so the eye drops
       past it to the search/create area, which is the primary action. */
    .oad-startdate-row {
      margin: 0.3em 0 0.7em;
      padding-bottom: 0.7em;
      border-bottom: 1px solid var(--border);
      text-align: center;
      color: var(--text-muted);
      font-size: 0.85em;
    }
    .oad-startdate-row input[type="date"] {
      font-size: 0.85em;
      padding: 0.15em 0.3em;
      color: var(--text-2);
    }

    /* ── Primary area: matches, create, search ── */
    .oad-section-label { font-weight: 700; font-size: var(--fs-sm); color: var(--text); margin: 0.6em 0 0.2em; text-align: left; }
    .oad-match {
      display: flex; align-items: center; justify-content: space-between;
      gap: 0.5em; padding: 0.4em 0.5em; border: 1px solid var(--border);
      border-radius: 4px; margin-bottom: 0.3em; text-align: left;
    }
    .oad-match.oad-selected { border-color: var(--accent); background: var(--accent-soft); }
    .oad-match .oad-match-name { font-weight: bold; }
    .oad-match .oad-match-src { font-size: 0.8em; color: var(--text-2); }

    /* Create-new button — bolder than a plain SWAL secondary so it reads as
       a real alternative to attaching. Outlined accent style. */
    .oad-create-btn {
      font-weight: bold;
      font-size: 0.95em;
      padding: 0.45em 1.1em;
      /* Outlined accent button: the LABEL is --accent-2 (--accent as text is
         2.55), the border is --accent, and the filled hover flips to
         --accent + --accent-text. #2563eb was a fourth blue. */
      color: var(--accent-2);
      background: var(--surface);
      border: 2px solid var(--accent);
      border-radius: 5px;
      cursor: pointer;
      transition: background 0.12s, color 0.12s;
    }
    .oad-create-btn:hover { background: var(--accent); color: var(--accent-text); }

    /* Let the ContactPicker dropdown spill out of SWAL's html container
       instead of being clipped by its overflow:auto / max-height. The
       dropdown is position:absolute within .cp-wrap, so the ancestor must
       not clip. SWAL sets overflow:auto inline via its stylesheet, hence
       the override. */
    .swal2-html-container.oad-html { overflow: visible; }
    .oad-html .cp-dropdown { max-height: 12em; }
    /* ── CasePicker rows (Phase 3) ── */
    .cp-case-row .cp-case-num { font-weight: bold; font-size: 1.05em; }
    .cp-case-row .cp-sub { font-size: 0.85em; color: var(--text-2); }

    /* ── CaseAdoptDialog (Phase 4.1) ── */
    /* Same dropdown-spill fix as oad-html: let the CasePicker dropdown escape
       SWAL's overflow:auto html container instead of being clipped. */
    .swal2-html-container.cad-html { overflow: visible; }
    .cad-html .cp-dropdown { max-height: 12em; }
    .cad-fields { display: flex; gap: 0.6em; margin: 0.3em 0 0.6em; text-align: left; }
    /* min-width:0 — same as .ncf-docket-row: two side-by-side inputs ran past a
       phone-width dialog ("Case number (full)" was cut off). */
    .cad-field { flex: 1; min-width: 0; }
    .cad-field label { display: block; font-size: var(--fs-sm); font-weight: 700; color: var(--text); margin-bottom: 0.25em; }
    .cad-field input { width: 100%; box-sizing: border-box; }
    .cad-hint { font-size: 0.82em; color: var(--warn); margin: 0 0 0.5em; text-align: left; }
    .cad-section-label { font-weight: 700; font-size: var(--fs-sm); color: var(--text); margin: 0.6em 0 0.2em; text-align: left; }
    .cad-preview {
      margin-top: 0.6em; padding: 0.45em 0.6em; text-align: left;
      font-size: 0.88em; color: var(--text-2); background: var(--surface-2);
      border: 1px solid var(--border); border-radius: 4px; min-height: 1.2em;
    }
    .cad-preview:empty { display: none; }
    .cad-preview .cad-count { font-weight: bold; color: var(--text); }

    /* ── NewCaseForm (Phase 4.2) ── */
    /* Same dropdown-spill fix as oad-html / cad-html: let the embedded
       ContactPicker dropdown escape SWAL's overflow:auto html container. */
    .swal2-html-container.ncf-html { overflow: visible; }
    .ncf-html .cp-dropdown { max-height: 12em; }
    .ncf-field { margin: 0 0 0.6em; text-align: left; }
    /* Field labels — the app's one label look (style.css .input-label has the
       note): bold, --text, --fs-sm. Same values below for .na-field,
       .na-section-label, .na-slot-row, .ne-row and .yc-flabel, and above
       for the adopt dialogs (.cad-field label, .cad-/.oad-section-label). */
    .ncf-field label { display: block; font-size: var(--fs-sm); font-weight: 700; color: var(--text); margin-bottom: 0.25em; }
    .ncf-field input, .ncf-field select { width: 100%; box-sizing: border-box; }
    .ncf-docket-row { display: flex; gap: 0.6em; }
    /* min-width:0 — a flex item's floor is its input's intrinsic width; two of
       them overran a phone-width dialog (the full number was cut off). */
    .ncf-docket-row .ncf-field { flex: 1; min-width: 0; }
    /* Group heading (one step above a field label; same as .ne-section). */
    .ncf-section-label { font-weight: 700; font-size: var(--fs); color: var(--text); text-align: left;
      margin: 0.8em 0 0.4em; border-top: 1px solid var(--border); padding-top: 0.6em; }
    /* Mirror cad's create button so the adopt dialog's two buttons match. */
    .cad-create-btn {
      font-weight: bold;
      font-size: 0.95em;
      padding: 0.45em 1.1em;
      color: var(--accent-2);
      background: var(--surface);
      border: 2px solid var(--accent);
      border-radius: 5px;
      cursor: pointer;
      transition: background 0.12s, color 0.12s;
    }
    .cad-create-btn:hover { background: var(--accent); color: var(--accent-text); }
    .cad-create-row { margin: 0.6em 0 0.2em; text-align: left; }

    /* ── newApptDialog (shared appt creator) ── */
    /* Same dropdown-spill fix: let embedded Contact/Case pickers escape SWAL's
       overflow:auto html container instead of being clipped. */
    .swal2-html-container.na-html { overflow: visible; }
    .na-html .cp-dropdown { max-height: 12em; }
    .na-field { margin: 0 0 0.5em; text-align: left; }
    .na-field > label { display: block; font-size: var(--fs-sm); font-weight: 700; color: var(--text); margin-bottom: 0.25em; }
    .na-fixed { text-align: left; margin: 0 0 0.5em; font-size: 0.95em; }
    .na-section-label { font-weight: 700; font-size: var(--fs-sm); color: var(--text); margin: 0.6em 0 0.25em; text-align: left; }
    .na-chosen { font-size: 0.85em; color: var(--text-2); margin-top: 0.25em; text-align: left; }
    .na-chosen:empty { display: none; }
    .na-change { font-size: 0.82em; margin-left: 0.5em; color: var(--accent-2); }
    /* slot picker (scheduler slice 4) */
    .na-slot-row { display: flex; align-items: center; gap: 0.5em; margin: 0.5em 0 0.2em; text-align: left; }
    .na-slot-row > label { font-size: var(--fs-sm); font-weight: 700; color: var(--text); }
    /* An inline field label — before radios/checkboxes on the same line
       ("Method", "Confirmation") or a one-off control (merge "Direction"). */
    .yc-flabel { font-size: var(--fs-sm); font-weight: 700; color: var(--text); margin-right: 0.3em; }
    /* Hint / help text — the app's one hint look (style.css .sub-label has the
       note): --fs-xs, --text-muted, normal weight. Look only; the caller
       places it. Here rather than style.css because these dialogs also open
       on pages that don't load that sheet (calendar.html, eventform.html). */
    .yc-hint { font-size: var(--fs-xs); font-weight: 400; color: var(--text-muted); }
    /* Phones: the date input goes full width (.yc-stack), and as a flex item
       it then starved the "Date:" label down to "Dat / e:". */
    @media (max-width: 768px) { .yc-stack .na-slot-row > label { flex: none; } }
    .na-slots { display: flex; flex-wrap: wrap; gap: 0.35em; margin: 0.4em 0 0.2em;
      text-align: left; max-height: 9.5em; overflow-y: auto; }
    .na-slot { font-size: 0.85em; padding: 0.3em 0.6em; border: 1px solid var(--accent);
      border-radius: 4px; background: var(--surface); color: var(--accent-2); cursor: pointer;
      transition: background 0.12s, color 0.12s; }
    .na-slot:hover { background: var(--accent-soft); }
    .na-slot.na-slot-sel { background: var(--accent); color: var(--accent-text); }
    .na-slot-msg { text-align: left; margin: 0.3em 0; }   /* + .yc-hint */
    .na-slot-msg:empty { display: none; }
    .na-manual-toggle { font-size: 0.82em; color: var(--accent-2); display: inline-block; margin: 0.2em 0 0.4em; }

    /* ── newEventDialog (shared event creator/editor) ── */
    .ne-form { text-align: left; max-width: 460px; margin: 0 auto; }
    /* minmax(0,1fr), not 1fr: a bare 1fr keeps the date/time inputs' intrinsic
       width as its floor, and on a phone the two columns ran ~90px past the
       dialog (Date, Length and Link were cut off). */
    .ne-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 0.5em 0.8em; }
    .ne-row  { display: flex; flex-direction: column; }
    .ne-row.ne-full { grid-column: 1 / -1; }
    .ne-row > label { font-size: var(--fs-sm); font-weight: 700; color: var(--text); margin: 0 0 0.25em; }
    .ne-form input:not([type=checkbox]),
    .ne-form select,
    .ne-form textarea {
      width: 100%; box-sizing: border-box; margin: 0;
      font-size: 0.95em; padding: 0.4em 0.5em;
    }
    .ne-form textarea { height: 56px; resize: vertical; }
    .ne-allday { flex-direction: row; align-items: center; gap: 0.4em; }
    .ne-allday > label { font-size: 0.9em; font-weight: 500; color: var(--text);
      text-transform: none; letter-spacing: 0; display: flex; align-items: center; gap: 0.4em; margin: 0; }
    .ne-allday input[type=checkbox] { width: auto; }
    .ne-section { grid-column: 1 / -1; font-weight: 700; font-size: var(--fs); color: var(--text);
      margin: 0.5em 0 -0.1em; border-top: 1px solid var(--border); padding-top: 0.6em; }
    .ne-form .na-fixed { font-size: 0.92em; margin: 0; }
    /* Phones: these dialogs' inputs mean width:100%, but this <style> is
       injected while scripts.js runs in <head> — BEFORE style.css's link —
       so style.css's global input rule (200px, 0,2,1) wins the tie. Two
       200px inputs side by side overran a phone-width dialog. Restated at
       0,3,1 for phones only; desktop keeps the 200px it has always had. */
    @media (max-width: 768px) {
      .ne-form input:not([type=checkbox]):not([type=radio]),
      .ncf-field input:not([type=checkbox]):not([type=radio]),
      .cad-field input:not([type=checkbox]):not([type=radio]) { width: 100%; }
    }
    .na-html.ne-html .cp-dropdown { max-height: 11em; }

    /* ── The dialogs' own card ──────────────────────────────────────────
       Everything above is tokenised, and SweetAlert2 paints .swal2-popup
       white with #545454 text in BOTH modes. Of the twenty pages that load
       this file, exactly two override that (index.html for the shell,
       videoManager.html for itself), so without this the picker rows, the
       adopt dialog and the name-slot widget would be themed content sitting
       on an unthemed white card — near-white --text on white in dark.

       Scoped through customClass to the dialogs THIS file fires, not to
       .swal2-popup globally: making every SweetAlert on all twenty pages
       follow the theme is the right end state and is a much bigger change
       than a literal conversion. Reported with slice 10.

       The three rules are the same ones index.html:428-442 already ships. */
    .yc-popup { background: var(--surface); color: var(--text); }
    .yc-popup .swal2-title,
    .yc-popup .swal2-html-container { color: var(--text); }
    .yc-popup input:not([type=radio]):not([type=checkbox]),
    .yc-popup select,
    .yc-popup textarea {
      background: var(--surface); color: var(--text); border: 1px solid var(--border);
    }
  `;
  document.head.appendChild(style);
})();


/* ──────────────────────────────────────────────────────────────────────────
   ContactPicker(hostEl, options)

   Mounts a typeahead <input> + results dropdown into hostEl.
   options = {
     onSelect(contactId, contactRow),   // called on row click
     placeholder = 'Search contacts…',
     initialQuery = ''
   }
   Returns { destroy(), getSelected() } where getSelected() returns the
   last-clicked { contact_id, contact } or null.

   Debounce 250ms. Cap 20. Empty input → empty dropdown (no fetch).
   Does NOT mutate the input value on select (caller owns focus/state).
   ────────────────────────────────────────────────────────────────────────── */
function ContactPicker(hostEl, options = {}) {
  const onSelect     = typeof options.onSelect === 'function' ? options.onSelect : () => {};
  const placeholder  = options.placeholder || 'Search contacts…';
  const initialQuery = options.initialQuery || '';

  hostEl.classList.add('cp-wrap');
  hostEl.innerHTML = '';

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'cp-input';
  input.placeholder = placeholder;
  input.autocomplete = 'off';
  input.value = initialQuery;

  // In-flow dropdown appended directly under the input inside hostEl. No
  // absolute/fixed positioning and no body/popup re-mounting: those variants
  // fought SWAL's overflow clipping and pointer trap, which broke row clicks.
  // An in-flow block inside the popup is always clickable; the dialog grows.
  const dropdown = document.createElement('div');
  dropdown.className = 'cp-dropdown';

  hostEl.appendChild(input);
  hostEl.appendChild(dropdown);

  let selected = null;   // { contact_id, contact }
  let timer = null;
  let seq = 0;           // request sequence guard against out-of-order responses
  let destroyed = false;

  function clearDropdown() { dropdown.innerHTML = ''; }

  function renderRows(rows) {
    clearDropdown();
    if (!rows || !rows.length) {
      const empty = document.createElement('div');
      empty.className = 'cp-empty';
      empty.textContent = 'No matches';
      dropdown.appendChild(empty);
      return;
    }
    rows.forEach((r) => {
      const row = document.createElement('div');
      row.className = 'cp-row';

      const name = document.createElement('div');
      name.className = 'cp-name';
      name.textContent = r.contact_name || `Contact ${r.contact_id}`;
      row.appendChild(name);

      const phone = r.contact_phone ? fmtPhone(r.contact_phone) : '';
      const email = r.contact_email || '';
      if (phone || email) {
        const sub = document.createElement('div');
        sub.className = 'cp-sub';
        sub.textContent = phone && email ? `${phone} · ${email}` : (phone || email);
        row.appendChild(sub);
      }

      row.addEventListener('click', () => {
        selected = { contact_id: r.contact_id, contact: r };
        // Visual confirmation that the click registered: mark this row,
        // write the chosen name into the input, and collapse the list.
        dropdown.querySelectorAll('.cp-row').forEach((el) => el.classList.remove('cp-active'));
        row.classList.add('cp-active');
        input.value = r.contact_name || `Contact ${r.contact_id}`;
        clearDropdown();
        onSelect(r.contact_id, r);
      });
      dropdown.appendChild(row);
    });
  }

  async function runSearch(q) {
    const mySeq = ++seq;
    try {
      const data = await P.apiSend('/api/contacts', 'GET', { q, limit: 20 });
      if (destroyed || mySeq !== seq) return; // stale response
      renderRows((data && data.contacts) || []);
    } catch (err) {
      if (destroyed || mySeq !== seq) return;
      clearDropdown();
      const e = document.createElement('div');
      e.className = 'cp-empty';
      e.textContent = 'Search error';
      dropdown.appendChild(e);
    }
  }

  function onInput() {
    const q = input.value.trim();
    if (timer) clearTimeout(timer);
    if (!q) { seq++; clearDropdown(); return; }   // empty → no fetch, bump seq to void in-flight
    timer = setTimeout(() => runSearch(q), 250);
  }

  input.addEventListener('input', onInput);

  if (initialQuery.trim()) runSearch(initialQuery.trim());

  return {
    destroy() {
      destroyed = true;
      if (timer) clearTimeout(timer);
      input.removeEventListener('input', onInput);
      hostEl.innerHTML = '';   // dropdown is a child of hostEl — cleared here
    },
    getSelected() { return selected; },
    getQuery() { return input.value.trim(); },
    focus() { input.focus(); },
  };
}

/* ──────────────────────────────────────────────────────────────────────────
   CasePicker(hostEl, options)

   Typeahead <input> + results dropdown for CASES. Sibling to ContactPicker
   (Phase 3). Deliberately a structural copy, NOT a shared abstraction — a
   _pickerBase earns itself at the third picker, not the second.

   options = {
     onSelect(caseId, caseRow),   // called on row click
     placeholder = 'Search cases…',
     initialQuery = ''
   }
   Returns { destroy(), getSelected(), getQuery(), focus() } where
   getSelected() returns the last-clicked { case_id, case } or null and
   getQuery() returns the trimmed current input value.

   Hits GET /api/cases/search?q=&limit=20 (the picker-shaped endpoint).
   Debounce 250ms. Cap 20. Empty input → empty dropdown (no fetch).
   Does NOT mutate the input value on select (caller owns focus/state).

   Row layout (3 lines, top-to-bottom):
     L1 (prominent): case_number_full || case_number || '(no case#)'
     L2 (muted):     case_id · case_type · case_stage
     L3 (muted):     [case_caption — ] primary_contact_name || '(no primary contact)'
                     (the caption only when it says more than the client's name)

   All text rendered via textContent (no innerHTML) → no escaping needed.
   ────────────────────────────────────────────────────────────────────────── */
function CasePicker(hostEl, options = {}) {
  const onSelect     = typeof options.onSelect === 'function' ? options.onSelect : () => {};
  const placeholder  = options.placeholder || 'Search cases…';
  const initialQuery = options.initialQuery || '';

  hostEl.classList.add('cp-wrap');
  hostEl.innerHTML = '';

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'cp-input';
  input.placeholder = placeholder;
  input.autocomplete = 'off';
  input.value = initialQuery;

  // In-flow dropdown (same rationale as ContactPicker — absolute/fixed/body
  // variants fight SWAL overflow clipping and break row clicks).
  const dropdown = document.createElement('div');
  dropdown.className = 'cp-dropdown';

  hostEl.appendChild(input);
  hostEl.appendChild(dropdown);

  let selected = null;   // { case_id, case }
  let timer = null;
  let seq = 0;           // request sequence guard against out-of-order responses
  let destroyed = false;

  function clearDropdown() { dropdown.innerHTML = ''; }

  function renderRows(rows) {
    clearDropdown();
    if (!rows || !rows.length) {
      const empty = document.createElement('div');
      empty.className = 'cp-empty';
      empty.textContent = 'No matches';
      dropdown.appendChild(empty);
      return;
    }
    rows.forEach((r) => {
      const row = document.createElement('div');
      row.className = 'cp-row cp-case-row';

      // L1 — case number, prominent. Treat a case_number that merely echoes
      // the case_id as "no real number" (defensive; searchCases returns raw
      // columns so this normally won't happen, but the fallback chain stays
      // honest).
      const numRaw = r.case_number_full || r.case_number || '';
      const num = (numRaw && numRaw !== r.case_id) ? numRaw : '(no case#)';
      const line1 = document.createElement('div');
      line1.className = 'cp-case-num';
      line1.textContent = num;
      row.appendChild(line1);

      // L2 — case_id · case_type[: case_subtype] · case_stage
      const meta = [r.case_id, fmtCaseType(r), r.case_stage].filter(Boolean).join('  ·  ');
      const line2 = document.createElement('div');
      line2.className = 'cp-sub';
      line2.textContent = meta;
      row.appendChild(line2);

      // L3 — caption (when it adds something) + primary contact
      const line3 = document.createElement('div');
      line3.className = 'cp-sub';
      const cpWho = r.primary_contact_name || '(no primary contact)';
      line3.textContent = r.caption_adds_info ? `${r.case_caption} \u2014 ${cpWho}` : cpWho;
      row.appendChild(line3);

      row.addEventListener('click', () => {
        selected = { case_id: r.case_id, case: r };
        dropdown.querySelectorAll('.cp-row').forEach((el) => el.classList.remove('cp-active'));
        row.classList.add('cp-active');
        // Do NOT mutate input.value — caller owns input state for cases.
        clearDropdown();
        onSelect(r.case_id, r);
      });
      dropdown.appendChild(row);
    });
  }

  async function runSearch(q) {
    const mySeq = ++seq;
    try {
      const data = await P.apiSend('/api/cases/search', 'GET', { q, limit: 20 });
      if (destroyed || mySeq !== seq) return; // stale response
      renderRows((data && data.cases) || []);
    } catch (err) {
      if (destroyed || mySeq !== seq) return;
      clearDropdown();
      const e = document.createElement('div');
      e.className = 'cp-empty';
      e.textContent = 'Search error';
      dropdown.appendChild(e);
    }
  }

  function onInput() {
    const q = input.value.trim();
    if (timer) clearTimeout(timer);
    if (!q) { seq++; clearDropdown(); return; }   // empty → no fetch, void in-flight
    timer = setTimeout(() => runSearch(q), 250);
  }

  input.addEventListener('input', onInput);

  if (initialQuery.trim()) runSearch(initialQuery.trim());

  return {
    destroy() {
      destroyed = true;
      if (timer) clearTimeout(timer);
      input.removeEventListener('input', onInput);
      hostEl.innerHTML = '';   // dropdown is a child of hostEl — cleared here
    },
    getSelected() { return selected; },
    getQuery() { return input.value.trim(); },
    focus() { input.focus(); },
  };
}




/* ──────────────────────────────────────────────────────────────────────────
   Brand picker of the two appointment dialogs   (Brands BR3a)

   An appointment carries the brand it was made under (appts.brand_id): its
   confirmation and reminders come from that brand's line and its manage page
   shows that brand. A booking page stamps its own; here staff pick it. The
   row stays hidden until GET /api/brands returns at least one ACTIVE brand —
   a firm with no brand, and a failed load, show nothing and send no brand_id
   (the firm). fill(id) lists the active brands and leaves the box on the
   firm; in newApptDialog the box then follows the case chosen in the dialog
   (cases.brand_id — followCaseBrand there) until staff change it.
   ycBrandPick.manageLink() is the link the confirmation auto-fill uses: the firm's literal address with no brand picked (the text
   it always had), {{firm.public_url}} with one (the resolver fills in the
   brand's public address, else the firm's).
   ────────────────────────────────────────────────────────────────────────── */
const ycBrandPick = {
  html(id, width) {
    return `<span id="${id}Row" style="display:none"><label class="yc-flabel" for="${id}">Brand</label>
      <select id="${id}" style="width:${width}px"><option value="">The firm (no brand)</option></select><br></span>`;
  },
  async fill(id) {
    let brands = [];
    try {
      const r = await P.apiSend('/api/brands', 'GET');
      brands = (r && Array.isArray(r.brands) ? r.brands : []).filter(b => b && b.active);
    } catch (_) { brands = []; }
    const sel = E(id), row = E(id + 'Row');
    // sel.options.length > 1: a dialog closed and reopened before the first
    // load returned gets two fills on the one new select — fill it once.
    if (!sel || !row || !brands.length || sel.options.length > 1) return;
    for (const b of brands) {
      const o = document.createElement('option');
      o.value = String(b.id);
      o.textContent = b.name;
      sel.appendChild(o);
    }
    row.style.display = '';
  },
  value(id) {
    const v = E(id) ? E(id).value : '';
    return v ? Number(v) : null;
  },
  manageLink(id) {
    return (ycBrandPick.value(id) ? '{{firm.public_url}}' : 'https://4lsg.com') + '/m/{{appts.appt_manage_token|default:}}';
  },
};

/* ──────────────────────────────────────────────────────────────────────────
   Appointment-type picker source   (Unified Events U2b)

   The two appointment dialogs below (newContact's inline first-appt box and
   the shared newApptDialog) used to carry hardcoded <option> lists. Which
   types a picker OFFERS is policy, and policy is data: it now lives in
   calendar_item_types.surfaces (Case Config → Calendar Types). Each dialog
   asks the registry for its own surface:

     GET /api/calendar-types/options?surface=<new_client|follow_up>[&case_type=…]

   Options are calendar_type_options rows — one per (type, length) — so a
   type can be offered at two lengths as two first-class entries (Fred's
   ruling, 2026-09-02). The picker renders `text (N min)` with value =
   type_key, carrying data-label (the TYPE label) / data-len. On submit the
   dialog sends BOTH type_key and appt_type (= the type label), so the
   sequence cascade (matches type_key since U5) and the label column stay
   right. "Other" stays: free text, no key → the server's unmapped rule
   (type_key NULL).

   CASE TYPE. When the dialog knows the case's type it passes case_type, and
   the server hides options whose TYPE is scoped to other case types
   (calendar_item_types.case_types). No case / unknown type → no filter.
   The picker re-fetches when the case side changes.

   FALLBACK — a registry outage must never blank a dialog. If the fetch
   fails or returns no rows, the picker renders YC_APPT_TYPE_FALLBACK, which
   is the pre-U2b hardcoded list for that surface, byte for byte. Touch it
   only if a type is RENAMED in the registry; scoping changes belong in the
   registry, not here.

   LENGTH. After any pick the length input is shown, prefilled from the
   option and still editable — an ad-hoc 25-minute booking needs no option
   row.

   CACHE. Per (surface, case_type), 60s — the same TTL as the server-side
   registry cache, which the Case Config admin invalidates on every write.
   ────────────────────────────────────────────────────────────────────────── */
const YC_APPT_TYPE_FALLBACK = Object.freeze({
  // #NCApptTypeSel as it stood before U2b (new-client dialog).
  new_client: Object.freeze([
    { type_key: 'iss',               label: 'Initial Strategy Session',     default_length: 15 },
    { type_key: 'ss',                label: 'Strategy Session',             default_length: 15 },
    { type_key: 'ss_follow_up',      label: 'Strategy Session Follow Up',   default_length: 15 },
    { type_key: 'ss_follow_up',      label: 'Strategy Session Follow Up',   default_length: 30 },
    { type_key: 'pre_filing',        label: 'Pre-filing Meeting',           default_length: 30 },
    { type_key: 'schedules_meeting', label: 'Schedules Completion Meeting', default_length: 45 },
    { type_key: 'docs_meeting',      label: 'Documents Completion Meeting', default_length: 30 },
    { type_key: 'matrix_meeting',    label: 'Matrix Completion Meeting',    default_length: 15 },
  ]),
  // newApptDialog()'s #naTypeSelect as it stood before U2b (follow-up surfaces).
  follow_up: Object.freeze([
    { type_key: 'ss',                label: 'Strategy Session',             default_length: 15 },
    { type_key: 'ss_follow_up',      label: 'Strategy Session Follow Up',   default_length: 15 },
    { type_key: 'ss_follow_up',      label: 'Strategy Session Follow Up',   default_length: 30 },
    { type_key: 'pre_filing',        label: 'Pre-filing Meeting',           default_length: 30 },
    { type_key: 'schedules_meeting', label: 'Schedules Completion Meeting', default_length: 45 },
    { type_key: 'docs_meeting',      label: 'Documents Completion Meeting', default_length: 30 },
    { type_key: 'matrix_meeting',    label: 'Matrix Completion Meeting',    default_length: 15 },
    { type_key: 'schedules_meeting', label: 'Schedules Completion Meeting', default_length: 20 },
  ]),
});
const YC_APPT_TYPE_TTL_MS = 60 * 1000;
const _ycApptTypeCache = {};   // `${surface}|${case_type}` → { at, rows }

/**
 * Picker rows for a surface (or the fallback list). Never rejects.
 * Row shape: { type_key, label (TYPE label → appt_type), text (picker text),
 *              default_length }.
 */
async function ycApptTypeOptions(surface, caseType) {
  const ct = String(caseType || '').trim();
  const ck = surface + '|' + ct.toLowerCase();
  const c = _ycApptTypeCache[ck];
  if (c && Date.now() - c.at < YC_APPT_TYPE_TTL_MS) return c.rows;
  const send = (typeof window !== 'undefined' && typeof window.apiSend === 'function')
    ? window.apiSend
    : (P && P.apiSend);
  try {
    if (typeof send !== 'function') throw new Error('apiSend unavailable');
    const url = '/api/calendar-types/options?surface=' + encodeURIComponent(surface)
              + (ct ? '&case_type=' + encodeURIComponent(ct) : '');
    const res  = await send(url, 'GET');
    const rows = res && Array.isArray(res.data) ? res.data : [];
    if (!rows.length) throw new Error('registry returned no options');
    const out = rows.map(r => ({
      type_key: r.type_key, label: r.type_label || r.label, text: r.label, default_length: r.length,
    }));
    _ycApptTypeCache[ck] = { at: Date.now(), rows: out };
    return out;
  } catch (err) {
    console.warn('[ycApptTypeOptions] ' + surface + ': ' + ((err && err.message) || err) + ' — using the hardcoded fallback');
    return YC_APPT_TYPE_FALLBACK[surface] || [];
  }
}

/**
 * Fill a picker <select>: keeps its first (placeholder) option, then the rows,
 * then "Other". A current registry pick survives a re-render when the same
 * (key, length) is still offered; otherwise the placeholder is reselected and
 * the caller's hidden fields are NOT touched (the user keeps what they had
 * until they pick again).
 */
function ycRenderApptTypeSelect(sel, rows) {
  if (!sel) return;
  const prev = sel.selectedOptions && sel.selectedOptions[0];
  const prevKey = prev && prev.dataset ? prev.dataset.key : '';
  const prevLen = prev && prev.dataset ? prev.dataset.len : '';
  const wasOther = prev && prev.value === '' && !prev.disabled;
  const placeholder = sel.options[0] ? sel.options[0].cloneNode(true) : null;
  sel.innerHTML = '';
  if (placeholder) sel.appendChild(placeholder);
  let reselect = null;
  (rows || []).forEach(r => {
    const o = document.createElement('option');
    o.value = r.type_key;
    o.dataset.key   = r.type_key;
    o.dataset.label = r.label;
    o.dataset.len   = r.default_length == null ? '' : String(r.default_length);
    const text = r.text || r.label;
    o.textContent   = r.default_length == null ? text : text + ' (' + r.default_length + ' min)';
    if (prevKey && o.dataset.key === prevKey && o.dataset.len === prevLen) reselect = o;
    sel.appendChild(o);
  });
  const other = document.createElement('option');
  other.value = '';
  other.textContent = 'Other';
  sel.appendChild(other);
  if (reselect) reselect.selected = true;
  else if (wasOther) other.selected = true;
}

/**
 * onchange for a picker <select>. ids: { type, len, key, otherSpan }.
 * A registry pick writes label → #type (hidden), length → #len (shown,
 * editable), key → #key. "Other" clears all three and shows #type for free text.
 */
function ycApptTypePick(sel, ids) {
  const opt   = sel.selectedOptions && sel.selectedOptions[0];
  const type  = E(ids.type), len = E(ids.len), key = E(ids.key), span = E(ids.otherSpan);
  const other = !opt || opt.value === '';
  if (type) { type.value = other ? '' : (opt.dataset.label || ''); type.style.display = other ? '' : 'none'; }
  if (len)  { len.value  = other ? '' : (opt.dataset.len || ''); }
  if (key)  { key.value  = other ? '' : (opt.dataset.key || ''); }
  if (span) { span.style.display = ''; }
  if (other && type) type.focus();
}

/* ──────────────────────────────────────────────────────────────────────────
   newContact(prefill = {}, onSuccess = null)

   The new-client intake dialog. Creates a contact and, optionally, a case
   ("Add & Open Case" or any Case Type chosen on the client path) and an
   optional first appointment — all in one flow, no hand-off.

   Appointment block: revealed by the "Schedule first appointment" checkbox.
   Fields: With (does_appts users, default = lowest-id, i.e. Stuart, resolved
   live), Type, Method, datetime, Notes, and confirmation SMS/Email with an
   auto-filled message. The appt is attached to the case the intake created,
   when there is one.

   prefill (all optional):
     name / phone / email      — pre-fill the fields.
     phone_start_date /
     email_start_date          — show + send the corresponding start-date input.
     checked: { phone?, email? } — values the caller already looked up (the
                                 orphan-adopt create-new): the existing-contact
                                 check (below) skips them and still checks any
                                 other phone/email typed here. The box then
                                 offers no "Use" — the caller wants a NEW
                                 contact holding its value.
     case_type / case_other_type /
     case_subtype              — pre-select the Case Type ('Other' + its free
                                 text) and subtype (NewCaseForm's hand-off).
     contactOnly               — a contact and nothing else: no Case Type rows,
                                 no "Add & Open Case", no appointment box (case.html's
                                 Add Person — its onSuccess attaches a CONTACT to
                                 the case it's on; an appt here had no case).
     suppressOpen              — don't open the new contact/case file after create
                                 (used by the orphan-adopt "create new" flows).
   onSuccess(data)             — fires after a successful submit; data is the
                                 contact result (client path) or case result
                                 (case path). Callers read data.status/id/name.
                                 After "Use" the contact result is the existing
                                 contact, action 'existing' — nothing created.

   Existing-contact check: before creating, the phone/email (less any
   prefill.checked value) go through GET /api/contact-lookup. Matches are listed in #NCMatch;
   the user either USES one (no contact write at all — the case/appt attach
   to it) or creates a separate contact. Never intake's find-and-update: on a
   single match that path overwrote the matched contact's NAME, so a spouse
   on a shared phone got renamed. Creating always sends duplicate=duplicate.
   A separate contact takes over a phone/email another contact ACTIVELY holds
   (createContact ends it there) — the box says so only for such a match
   (source child_active); a former/legacy match is listed as "had". The answer
   is tied to the values the lookup ran on (ncMatchKey), and once a contact
   exists the dialog holds it as "Use", so a retry after a failed case/appt
   step never creates a second contact.

   Same-name hint: after that check, unless an existing contact is being
   used, the name goes through GET /api/contact-lookup/by-name. Contacts with
   the same first + last name (less any already listed by phone/email) are
   listed under "Same name on file", each with its case count, latest case,
   phone and email, and the submit stops ONCE for that name: Use one, or click
   Add again to create the new contact. A name is a hint, not identity (two
   Michael Walkers are normal), so it never blocks: a failed lookup lets the
   add through, and editing the name asks again. Use on a name match uses the
   contact as-is — the phone/email typed here are NOT added to it, and the box
   says so.
   ────────────────────────────────────────────────────────────────────────── */
/* ── Lead channel on the entry dialogs (New Client, New Case) ──────────────
   How the lead reached the firm, picked as staff enter them. Only when the
   firm has a channel field configured (app_settings lead_channel_field —
   GET /api/leads/channel-field answers { field: null } otherwise, and the row
   stays hidden). The value is saved AFTER the case exists, through
   POST /api/leads/channel, which FILLS: a "case found" keeps the channel it
   already has. A failed save never fails the dialog — the case is made, and
   the channel can be set on the case's Overview.
     ycLeadChannel.fill(rowEl, selectEl)   populate + reveal the dialog's row
     ycLeadChannel.save(caseId, selectEl)  no-op without a case or a choice  */
const ycLeadChannel = {
  _p: null,
  load() {
    if (!this._p) {
      this._p = P.apiSend('/api/leads/channel-field', 'GET')
        .then((d) => (d && d.field) || null)
        .catch(() => { this._p = null; return null; });   // not cached: the next dialog asks again
    }
    return this._p;
  },
  async fill(row, sel) {
    const f = await this.load();
    if (!f || !row || !sel || !row.isConnected) return;
    sel.innerHTML = '<option value="">Not set</option>' + (f.options || []).map((o) =>
      '<option value="' + escAttr(o.value) + '">' + escText(o.label) + '</option>').join('');
    const lab = row.querySelector('label');
    if (lab) lab.textContent = f.label || 'Channel';
    row.style.display = '';
  },
  async save(caseId, sel) {
    const v = sel ? sel.value : '';
    if (caseId == null || !v) return null;
    try { return await P.apiSend('/api/leads/channel', 'POST', { case_id: caseId, value: v }); }
    catch (err) { console.warn('[lead channel] not saved:', err.message); return null; }
  },
};

function newContact(prefill = {}, onSuccess = null) {
  const hasPhoneStart = Object.prototype.hasOwnProperty.call(prefill, 'phone_start_date')
                        && prefill.phone_start_date != null;
  const hasEmailStart = Object.prototype.hasOwnProperty.call(prefill, 'email_start_date')
                        && prefill.email_start_date != null;
  // prefill.checked, normalised the way the submit reads the fields.
  const ck = (prefill.checked && typeof prefill.checked === 'object') ? prefill.checked : {};
  const checkedPhone = ck.phone ? String(ck.phone).replace(/\D/g, "") : "";
  const checkedEmail = ck.email ? String(ck.email).trim().toLowerCase() : "";
  const canUse = !checkedPhone && !checkedEmail;
  const contactOnly = prefill.contactOnly === true;
  // The user's answer to the existing-contact check (see header), tied to the
  // phone|email it was given for: { key, useId?, useName?, separate? }.
  let ncChoice = null;
  let ncMatches = [];
  let ncMatchKey = null;   // the phone|email ncMatches was looked up for
  let ncNameMatches = [];  // same-name hint (see header)
  let ncNameKey = null;    // the name ncNameMatches was looked up for = shown once

  const phoneStartHtml = hasPhoneStart
    ? `<label class="input-label">Phone start date</label>
       <input style="width:200px;" type="date" id="NCPhoneStart"><br>`
    : '';
  const emailStartHtml = hasEmailStart
    ? `<label class="input-label">Email start date</label>
       <input style="width:200px;" type="date" id="NCEmailStart"><br>`
    : '';

  // Case type — map-driven from the fe-case_types registry (getCaseTypeMap),
  // the SAME single source as NewCaseForm, case.html's cascading selects and
  // the shells' Cases-tab filter. Was a hardcoded Bankruptcy/Other pair.
  // 'Other' is appended only if the registry doesn't already define it, and
  // keeps its free-text override so an unlisted type can still be typed in.
  // Subtype cascades off the chosen type and hides when the type has none.
  const ncTypeMap  = getCaseTypeMap();
  const ncTypeKeys = Object.keys(ncTypeMap);
  if (!ncTypeKeys.includes('Other')) ncTypeKeys.push('Other');
  const ncTypeOptions = ncTypeKeys
    .map(t => `<option value="${escAttr(t)}">${escAttr(t)}</option>`)
    .join('');

  // appt_with options (lowest-id does_appts user default)
  const firm = (typeof window !== 'undefined' && window.firmData)
    ? window.firmData
    : ((P && P.firmData) || {});
  const apptUsers = (firm.users || [])
    .filter(u => u.does_appts && u.active !== false && !u.ai)   // active providers only (firmData `active`; create-only, nothing to keep); never an AI user
    .sort((a, b) => a.user - b.user);
  const defaultWith = apptUsers.length ? String(apptUsers[0].user) : '';
  const withOptions = apptUsers
    .map(u => `<option value="${u.user}"${String(u.user) === defaultWith ? ' selected' : ''}>with ${escAttr(u.user_name)}</option>`)
    .join('');

  // Minimal inline appt block — hidden until the checkbox is ticked.
  const apptBlockHtml = `
    <label class="input-label">Appointment</label>
    <label class="input-check">
      <input type="checkbox" id="NCApptOn" style="width:auto;"> Schedule first appointment
    </label><br>
    <!-- The controls in this box are one 320px stack. It was 280px until
         style.css got a 320px min-width floor on datetime-local inside a
         swal2 popup (the type's UA shadow content clips below that); the
         floor would have pushed #NCApptDate 40px wider than everything
         around it, so the stack moved with it. #NCApptType is 240 rather
         than 320 because it shares its row with #NCApptLen (60px) and a
         collapsed whitespace gap -- the pair lands ~16px short of the
         stack, exactly as it did at 200+60 against 280. The box is inside a
         32em popup with ~442px of content width, so 320 clears it. -->
    <div id="NCApptBox" style="display:none; border:1px solid var(--border); border-radius:5px; padding:8px; margin:4px 0;">
      <form onchange="newContact._recompute && newContact._recompute()">
      <select id="NCApptWith" style="width:320px;">${withOptions}</select><br>
      ${ycBrandPick.html('NCApptBrand', 320)}
      <!-- U2b: options come from the registry, surface=new_client (see
           ycApptTypeOptions above; filled in didOpen). Which types appear
           here — and that "Initial Strategy Session" appears ONLY here, being
           the first-contact type and the cascade key for the ISS pre_appt
           sequence — is now calendar_item_types.surfaces, edited in Case
           Config → Calendar Types. The old "keep the string byte-identical"
           warning is obsolete: the cascade matches type_key (U5), which this
           dialog now sends alongside the label. -->
      <select id="NCApptTypeSel" style="width:320px; margin-top:6px;"
        onchange="ycApptTypePick(this,{type:'NCApptType',len:'NCApptLen',key:'NCApptKey',otherSpan:'NCApptOtherSpan'})">
        <option disabled selected>Appointment Type:</option>
        <option value="">Other</option>
      </select><br>
      <input type="hidden" id="NCApptKey">
      <span id="NCApptOtherSpan" style="display:none;">
        <input id="NCApptType" style="width:240px;" placeholder="Other type">
        <input id="NCApptLen" style="width:60px;" maxlength="3" oninput="this.value=isNaN(this.value)?'':this.value" placeholder="min">
      </span><br>
      <span style="font-size:0.85em;"><span class="yc-flabel">Method</span>
        <span style="white-space:nowrap"><input type="radio" name="NCApptPlatform" id="NCApptTel" value="telephone" style="width:auto;" checked><label for="NCApptTel">Tel</label></span>
        <span style="white-space:nowrap"><input type="radio" name="NCApptPlatform" id="NCApptZoom" value="Zoom" style="width:auto;"><label for="NCApptZoom">Zoom</label></span>
        <span style="white-space:nowrap"><input type="radio" name="NCApptPlatform" id="NCApptIP" value="in-person" style="width:auto;"><label for="NCApptIP">In-person</label></span>
      </span><br>
      <input type="datetime-local" id="NCApptDate" style="width:320px; margin-top:6px;"><br>
      <textarea id="NCApptNote" placeholder="Appointment notes (optional)" style="width:320px; height:48px; margin-top:6px;"></textarea><br>
      <span style="font-size:0.85em;"><span class="yc-flabel">Confirmation</span>
        <span style="white-space:nowrap"><input type="checkbox" id="NCApptSMS" style="width:auto;"><label for="NCApptSMS">SMS</label></span>
        <span style="white-space:nowrap"><input type="checkbox" id="NCApptEmail" style="width:auto;"><label for="NCApptEmail">Email</label></span>
      </span><br>
      </form>
      <textarea id="NCApptConfirmMsg" style="display:none; width:320px; height:54px; margin-top:4px; resize:none;"></textarea>
    </div>`;

  // Hidden mirror inputs (NCApptType/NCApptLen live in the Other span; the
  // type-select writes into them even while hidden — same trick as newAppt).
  // We DON'T add duplicate IDs here: NCApptType/NCApptLen exist once, inside
  // the Other span. The preset options set their .value via the select.

  Swal.fire({
    customClass: { popup: 'yc-popup' },
    title: "Add New Client:",
    // .yc-stack: on phones each label sits above its control (style.css).
    html: `<div class="yc-stack"><label class="input-label">Name</label>
         <input style="width:200px;" type="text" id="NCName" placeholder="Full Name"><br>
         <label class="input-label">Phone</label>
         <input style="width:200px;" id="NCPhone" type="text" placeholder="(###) ###-####" title="Enter a valid phone number"><br>
         ${phoneStartHtml}
         <label class="input-label">Email</label>
         <input style="width:200px;" id="NCEmail" type="text" placeholder="Email Address"><br>
         ${emailStartHtml}
         <div id="NCMatch" style="display:none;margin:8px 0;padding:8px;border:1px solid var(--warn);background:var(--warn-soft);color:var(--text);border-radius:6px;text-align:left;font-size:0.88em"></div>
         ${contactOnly ? '' : `<label class="input-label">Case Type</label>
         <select id="NCType" style="width:200px;">
          <option selected value="">Select a case type</option>
          ${ncTypeOptions}
         </select>
         <input style="width:200px; display:none;" type="text" id="NCOtherType" placeholder="Enter case type"><br>
         <span id="NCSubtypeRow" style="display:none;">
           <label class="input-label">Subtype</label>
           <select id="NCSubtype" style="width:200px;"></select><br>
         </span>
         <label class="input-label"></label>
         <span class="sub-label">Optional, select type to open a case.</span><br>
         <span id="NCChannelRow" style="display:none;">
           <label class="input-label" for="NCChannel">Channel</label>
           <select id="NCChannel" style="width:200px;"></select><br>
         </span>`}
         ${contactOnly ? '' : apptBlockHtml}</div>
         `,
    showCancelButton: true,
    showConfirmButton: true,
    cancelButtonText: "Cancel",
    confirmButtonText: "Add & Open Client",
    showCloseButton: true,
    showDenyButton: !contactOnly,
    denyButtonText: "Add & Open Case",
    // The app's third blue (charter section 7 maps #26abe2 -> --accent).
    denyButtonColor: "var(--accent)",
    showLoaderOnConfirm: true,
    showLoaderOnDeny: true,

    didOpen: () => {
      if (prefill.name) E("NCName").value = prefill.name;
      if (prefill.phone) {
        const p = String(prefill.phone).replace(/\D/g, "");
        E("NCPhone").value = p.length === 10
          ? `(${p.slice(0,3)}) ${p.slice(3,6)}-${p.slice(6)}`
          : prefill.phone;
      }
      if (prefill.email) E("NCEmail").value = prefill.email;
      if (hasPhoneStart && E("NCPhoneStart")) E("NCPhoneStart").value = prefill.phone_start_date;
      if (hasEmailStart && E("NCEmailStart")) E("NCEmailStart").value = prefill.email_start_date;
      if (defaultWith && E("NCApptWith")) E("NCApptWith").value = defaultWith;
      ycBrandPick.fill('NCApptBrand');
      // U2b — registry-fed type picker (fallback list on failure), scoped by
      // the chosen case type; re-fetched when that changes.
      // Cascading subtype + the 'Other' free-text override. The subtype select
      // is rebuilt blank-first on every type change, so a stale subtype can
      // never leak across types; the whole row hides for types with none.
      // (Replaces the inline onchange the hardcoded select carried.)
      const syncNCType = () => {
        const t    = E("NCType") ? E("NCType").value : '';
        const subs = ncTypeMap[t] || [];
        const sel  = E("NCSubtype");
        if (sel) {
          sel.innerHTML = `<option value="" selected>— subtype —</option>`
            + subs.map(s => `<option value="${escAttr(s)}">${escAttr(s)}</option>`).join('');
        }
        if (E("NCSubtypeRow")) E("NCSubtypeRow").style.display = subs.length ? '' : 'none';
        if (E("NCOtherType"))  E("NCOtherType").style.display  = (t === 'Other') ? '' : 'none';
      };
      if (prefill.case_type && E("NCType")) E("NCType").value = prefill.case_type;
      if (prefill.case_other_type && E("NCOtherType")) E("NCOtherType").value = prefill.case_other_type;
      syncNCType();
      if (prefill.case_subtype && E("NCSubtype")) E("NCSubtype").value = prefill.case_subtype;
      if (E("NCType")) E("NCType").addEventListener('change', syncNCType);
      ycLeadChannel.fill(E("NCChannelRow"), E("NCChannel"));

      // The case_type the registry scopes the appt-type picker by. Resolves
      // 'Other' EXACTLY as _ncInlineSubmit does — non-empty override wins,
      // empty falls back to the literal 'Other' — so the picker is scoped by
      // the same string the case is about to be created with.
      const ncCaseType = () => {
        const raw   = E("NCType") ? E("NCType").value : '';
        const other = ((E("NCOtherType") && E("NCOtherType").value) || '').trim();
        return (raw === 'Other' && other) ? other : raw;
      };
      const ncLoadTypes = () => ycApptTypeOptions('new_client', ncCaseType())
        .then(rows => ycRenderApptTypeSelect(E("NCApptTypeSel"), rows));
      ncLoadTypes();
      if (E("NCType"))      E("NCType").addEventListener('change', ncLoadTypes);
      if (E("NCOtherType")) E("NCOtherType").addEventListener('change', ncLoadTypes);
      // Existing-contact box: "Use" / "Create separately" record the choice;
      // the next Add & Open click acts on it.
      E("NCMatch").addEventListener("click", (ev) => {
        const b = ev.target.closest("button[data-nc]");
        if (!b) return;
        // The list is for the values it was looked up with: edited since →
        // drop it and look again, never answer for values nobody checked.
        // A same-name row answers for the NAME it was looked up with.
        const byName = b.dataset.src === "name";
        if (byName && _ncNameKey() !== ncNameKey) {
          ncNameMatches = []; ncNameKey = null; _ncRenderMatch();
          Swal.showValidationMessage("The name changed — click Add again to re-check.");
          return;
        }
        if (ncMatches.length && _ncKey() !== ncMatchKey) {
          ncChoice = null; ncMatches = []; _ncRenderMatch();
          Swal.showValidationMessage("The phone or email changed — click Add again to re-check.");
          return;
        }
        // The phone|email this answer stands for: what was looked up — or,
        // with nothing to look up (all values prefill.checked), what the
        // submit had. Never the current fields: a phone edited after the
        // lookup must still be checked at the next submit.
        const key = ncMatchKey != null ? ncMatchKey : (ncChoice ? ncChoice.key : _ncKey());
        if (b.dataset.nc === "use") {
          const m = (byName ? ncNameMatches : ncMatches).find(x => String(x.contact_id) === b.dataset.id);
          if (!m) return;
          ncChoice = { key, useId: m.contact_id, useName: m.contact_name || `Contact ${m.contact_id}`,
                       ...(byName ? { viaName: true, nameKey: ncNameKey } : {}) };
        } else {
          ncChoice = { key, separate: true };
        }
        _ncRenderMatch();
        Swal.resetValidationMessage();
      });
      const on = E("NCApptOn");
      if (on) on.addEventListener("change", () => {
        E("NCApptBox").style.display = on.checked ? "" : "none";
      });
      // Confirmation-message auto-fill (parallels newApptDialog.recompute).
      newContact._recompute = function () {
        const dt = E("NCApptDate") ? E("NCApptDate").value : '';
        const date = dt
          ? new Date(dt).toLocaleString('en-US', { month:'short', day:'numeric', hour:'numeric', minute:'2-digit' }).replace(',', ' at')
          : '';
        const hasCom = (E("NCApptSMS") && E("NCApptSMS").checked) || (E("NCApptEmail") && E("NCApptEmail").checked);
        const box = E("NCApptConfirmMsg");
        if (!box) return;
        box.style.display = hasCom ? '' : 'none';
        if (hasCom && dt) {
          const len  = E("NCApptLen") ? E("NCApptLen").value : '';
          const plat = (document.querySelector('input[name="NCApptPlatform"]:checked') || {}).value || '';
          const type = E("NCApptType") ? E("NCApptType").value : '';
          box.value = `This is to confirm that I scheduled you for a ${len} minute ${plat} ${type} on ${date}.  To view or cancel it: ${ycBrandPick.manageLink('NCApptBrand')}`;
        }
      };
    },

    willClose: () => { delete newContact._recompute; },

    // Shared validation + create. mode: 'client' | 'case'
    preConfirm:  () => _ncInlineSubmit('client'),
    preDeny:     () => _ncInlineSubmit('case'),
    allowOutsideClick: () => !Swal.isLoading()

  }).then((result) => {
    if (!result.isConfirmed && !result.isDenied) return;
    if (!result.value) return;
    const { type, data, apptResult } = result.value;

    Toast.fire({
      icon: data.status || "success",
      title: data.status === "success" ? "Success" : "Error",
      text: data.message
    });
    if (apptResult) {
      Toast.fire({
        icon: apptResult.status || 'success',
        title: apptResult.title || 'Appointment',
        text: apptResult.message
      });
    }

    if (data.status === "success") {
      if (!prefill.suppressOpen) {
        const openFile = _resolveAddFile();
        if (type === "client") {
          if (openFile) openFile(data.name, "client", data.id);
        } else if (type === "case") {
          if (openFile) openFile(data.id, "case", data.id);
        }
      }
      if (typeof onSuccess === "function") onSuccess(data);
    }
  });

  // ── shared submit for both buttons ──
  async function _ncInlineSubmit(mode) {
    const name = E("NCName").value.trim();
    const phone = E("NCPhone").value.replace(/\D/g, "");
    const email = E("NCEmail").value.trim();
    // contactOnly renders no #NCType, so this is '' and no case is made.
    const caseTypeRaw = E("NCType") ? E("NCType").value : '';
    // 'Other' + non-empty free text = a custom opaque type; empty free text
    // falls back to the LITERAL 'Other', which is a real registry category
    // now. Same rule as NewCaseForm and apptform2's createCase() — one
    // registry, one meaning. (This used to hard-error instead.)
    const otherTxt = ((E("NCOtherType") && E("NCOtherType").value) || '').trim();
    const caseType = (caseTypeRaw === "Other" && otherTxt) ? otherTxt : caseTypeRaw;
    // Only carries a value when the chosen type has subtypes — the select is
    // rebuilt blank-first on every type change (syncNCType), so nothing stale
    // can leak across types.
    const caseSubtype = ((E("NCSubtype") && E("NCSubtype").value) || '').trim();

    // ── Contact validation (shared) ──
    if (!name || (!E("NCPhone").value && !email)) {
      Swal.showValidationMessage("Name plus at least a phone or email is required");
      return false;
    }
    if (name.split(" ").length < 2) {
      Swal.showValidationMessage("Please fill in a valid full name");
      return false;
    }
    if (E("NCPhone").value && phone.length !== 10) {
      Swal.showValidationMessage("Please fill in a valid phone number");
      return false;
    }
    if (email && !/^\S+@\S+\.\S+$/.test(email)) {
      Swal.showValidationMessage("Please fill in a valid email address");
      return false;
    }
    // ── Case-type rules differ by button ──
    if (mode === 'case' && !caseType) {
      Swal.showValidationMessage("Please select a case type");
      return false;
    }
    // No "Other requires free text" guard: 'Other' always resolves to a
    // non-empty type now (see caseType above), so the check was dead code.

    // ── Appt validation (only if scheduling) ──
    const apptOn = E("NCApptOn") && E("NCApptOn").checked;
    let apptType, apptLen, apptDate, apptWith, apptPlatform;
    if (apptOn) {
      apptType = E("NCApptType") ? E("NCApptType").value : '';
      apptLen  = E("NCApptLen")  ? E("NCApptLen").value  : '';
      apptWith = E("NCApptWith") ? E("NCApptWith").value : '';
      apptPlatform = (document.querySelector('input[name="NCApptPlatform"]:checked') || {}).value || '';
      const dtRaw = E("NCApptDate") ? E("NCApptDate").value : '';
      if (!apptType || !apptLen || !dtRaw) {
        Swal.showValidationMessage("Complete the appointment type, length, and date — or untick 'Schedule first appointment'.");
        return false;
      }
      if (!apptWith) {
        Swal.showValidationMessage("Pick who the appointment is with.");
        return false;
      }
      apptDate = dtRaw.replace("T", " ") + ":00";
      const apptWhen = whenDate(apptDate);
      if (apptWhen !== "future") {
        Swal.showValidationMessage(apptWhen === "past" ? "Please choose a future appointment date." : `${FIRM_ZONE_UNSET}, so an appointment time cannot be checked`);
        return false;
      }
    }

    // ── Existing-contact check (see header). An answer given for other
    //    values doesn't carry: editing the phone/email asks again. ──
    if (ncChoice && (ncChoice.key !== _ncKey() || (ncChoice.viaName && ncChoice.nameKey !== _ncNameKey()))) {
      // A "Use" picked from the same-name list goes with its name hint: show it again.
      if (ncChoice.viaName) { ncNameMatches = []; ncNameKey = null; }
      ncChoice = null; ncMatches = []; _ncRenderMatch();
    }
    const q = {};
    if (phone && phone !== checkedPhone) q.phone = phone;
    if (email && email.toLowerCase() !== checkedEmail) q.email = email;
    if (!ncChoice && !Object.keys(q).length) ncChoice = { key: _ncKey(), separate: true };   // the caller checked them all
    if (!ncChoice) {
      let found;
      try {
        found = await P.apiSend("/api/contact-lookup", "GET", q);
      } catch (err) {
        Swal.showValidationMessage("Couldn't check for an existing contact — try again.");
        return false;
      }
      ncMatches = (found && found.matches) || [];
      ncMatchKey = _ncKey();
      if (ncMatches.length) {
        _ncRenderMatch();
        Swal.showValidationMessage("This phone or email is already on file — choose below.");
        return false;
      }
      ncChoice = { key: _ncKey(), separate: true };   // nothing on file
    }

    // ── Same-name hint (see header): once per name, never when an existing
    //    contact is being used, and never a blocker — Add again goes through.
    if (!(ncChoice && ncChoice.useId != null) && _ncNameKey() !== ncNameKey) {
      const nk = _ncNameKey();
      let named = [];
      try {
        const r = await P.apiSend("/api/contact-lookup/by-name", "GET", { name });
        named = (r && Array.isArray(r.matches)) ? r.matches : [];
      } catch (err) {
        console.warn("[newContact] same-name check failed:", err && err.message);
      }
      ncNameKey = nk;
      const listed = new Set(ncMatches.map(m => String(m.contact_id)));
      ncNameMatches = named.filter(m => !listed.has(String(m.contact_id)));
      if (ncNameMatches.length) {
        _ncRenderMatch();
        Swal.showValidationMessage("Someone with this name is already on file — Use them below, or click Add again to create a new contact.");
        return false;
      }
      _ncRenderMatch();
    }

    try {
      // 1) contact — an existing one as-is, or a new one (never intake's
      //    find-and-update, which renamed the matched contact)
      let contactResult;
      if (ncChoice && ncChoice.useId != null) {
        contactResult = {
          status: "success", action: "existing",
          id: ncChoice.useId, contact_id: ncChoice.useId, name: ncChoice.useName,
          message: `Using existing client ${ncChoice.useName}`,
        };
      } else {
        const body = { name, phone, email, duplicate: "duplicate" };
        if (hasPhoneStart && E("NCPhoneStart") && E("NCPhoneStart").value) body.phone_start_date = E("NCPhoneStart").value;
        if (hasEmailStart && E("NCEmailStart") && E("NCEmailStart").value) body.email_start_date = E("NCEmailStart").value;
        contactResult = await P.apiSend("/api/intake/contact", "POST", body);
        // Created: from here on the dialog holds it as "Use", so a retry
        // after a failed case/appt step reuses it instead of making another.
        ncChoice = { key: _ncKey(), useId: contactResult.id, useName: contactResult.name || name };
      }

      // 2) case (always for 'case' mode; for 'client' mode only if type chosen)
      let caseResult = null;
      if (mode === 'case' || caseType) {
        const caseBody = { contact_id: contactResult.id, case_type: caseType };
        if (caseSubtype) caseBody.case_subtype = caseSubtype;
        caseResult = await P.apiSend("/api/intake/case", "POST", caseBody);
        // The channel applies to the case (a contact alone has none).
        await ycLeadChannel.save(caseResult && caseResult.id, E("NCChannel"));
      }

      // 3) appt (optional) — attach the created case if there is one
      let apptResult = null;
      if (apptOn) {
        const apptKey = E("NCApptKey") ? E("NCApptKey").value : '';
        const apptBody = {
          contact_id:    contactResult.id,
          appt_type:     apptType,
          ...(apptKey ? { type_key: apptKey } : {}),   // U2b: registry pick → key travels with the label
          appt_length:   apptLen,
          appt_platform: apptPlatform,
          appt_date:     apptDate,
          appt_with:     apptWith,
          note:            E("NCApptNote") ? E("NCApptNote").value : '',
          confirm_sms:     E("NCApptSMS")   ? E("NCApptSMS").checked   : false,
          confirm_email:   E("NCApptEmail") ? E("NCApptEmail").checked : false,
          confirm_message: E("NCApptConfirmMsg") ? E("NCApptConfirmMsg").value : '',
        };
        const apptBrand = ycBrandPick.value('NCApptBrand');
        if (apptBrand) apptBody.brand_id = apptBrand;
        if (caseResult && caseResult.id != null) apptBody.case_id = caseResult.id;
        apptResult = await P.apiSend("/api/appts", "POST", apptBody);
      }

      const data = (mode === 'case') ? caseResult : contactResult;
      return { type: mode, data, contactData: contactResult, caseData: caseResult, apptResult };
    } catch (err) {
      Swal.showValidationMessage(err.message || "Failed to create");
      return false;
    }
  }

  function _ncKey() {
    return `${E("NCPhone").value.replace(/\D/g, "")}|${E("NCEmail").value.trim().toLowerCase()}`;
  }

  function _ncNameKey() {
    return E("NCName").value.replace(/\s+/g, " ").trim().toLowerCase();
  }

  function _ncRenderMatch() {
    const box = E("NCMatch");
    if (!box) return;
    if (!ncMatches.length && !ncNameMatches.length) { box.style.display = "none"; box.innerHTML = ""; return; }
    const tick = (on) => on ? "&#10003; " : "";
    const rows = ncMatches.map(m => {
      // "same" = the contact holds it now (it would move); "had" = an ended
      // or legacy-column match (nothing moves).
      const kind = (mb, what) => mb ? `${mb.source === "child_active" ? "same" : "had this"} ${what}` : "";
      const by = [kind(m.matched_by_phone, "phone"), kind(m.matched_by_email, "email")].filter(Boolean).join(" + ");
      const nm = escAttr(m.contact_name || `Contact ${m.contact_id}`);
      return `<div style="margin:6px 0">${tick(ncChoice && ncChoice.useId === m.contact_id)}<b>${nm}</b>
        <span class="yc-hint">#${escAttr(m.contact_id)} · ${by}</span>
        ${canUse ? `<button type="button" class="cad-create-btn" data-nc="use" data-id="${escAttr(m.contact_id)}">Use</button>` : ""}</div>`;
    }).join("");
    // Same name only — a hint (see header): each row says what would tell
    // the person apart — cases, latest case, phone, email.
    const nameRows = ncNameMatches.map(m => {
      const n = Number(m.case_count) || 0;
      const lc = m.latest_case;
      const cases = n
        ? `${n} case${n === 1 ? "" : "s"}` + (lc ? ` · latest ${[lc.case_subtype || lc.case_type, lc.case_status, lc.case_open_date ? `opened ${lc.case_open_date}` : ""].filter(Boolean).join(", ")}` : "")
        : "no cases";
      const reach = [m.contact_phone ? fmtPhone(m.contact_phone) : "", m.contact_email || ""].filter(Boolean).join(" · ");
      const nm = escAttr(m.contact_name || `Contact ${m.contact_id}`);
      return `<div style="margin:6px 0">${tick(ncChoice && ncChoice.useId === m.contact_id)}<b>${nm}</b>
        <span class="yc-hint">#${escAttr(m.contact_id)} · ${escAttr(cases)}${reach ? ` · ${escAttr(reach)}` : ""}</span>
        ${canUse ? `<button type="button" class="cad-create-btn" data-nc="use" data-src="name" data-id="${escAttr(m.contact_id)}">Use</button>` : ""}</div>`;
    }).join("");
    const status = (ncChoice && ncChoice.useId != null)
      ? `<div style="margin-top:6px">Using <b>${escAttr(ncChoice.useName)}</b> as-is — nothing on their record changes${ncChoice.viaName ? ": the phone/email typed here are <b>not</b> added to them (add them on their file)" : ""}. Click Add &amp; Open to continue.</div>`
      : (ncChoice && ncChoice.separate)
        ? `<div style="margin-top:6px">A separate new contact will be created. Click Add &amp; Open to continue.</div>`
        : "";
    const active = ncMatches.some(m => [m.matched_by_phone, m.matched_by_email].some(mb => mb && mb.source === "child_active"));
    box.innerHTML = `${ncMatches.length ? `<b>Already on file:</b>${rows}` : ""}
      ${ncNameMatches.length ? `<div${ncMatches.length ? ' style="margin-top:8px"' : ""}><b>Same name on file:</b> <span class="yc-hint">name only — may be someone else</span></div>${nameRows}` : ""}
      <div style="margin-top:6px"><button type="button" class="cad-create-btn" data-nc="separate">${tick(ncChoice && ncChoice.separate)}Create a separate new contact</button>
      ${active ? `<div class="yc-hint">The new contact takes over a phone/email marked "same" — it ends on the contact that has it now. To leave it there, clear that field instead.</div>` : ""}</div>
      ${status}`;
    box.style.display = "";
  }
}


/* ──────────────────────────────────────────────────────────────────────────
   newApptDialog(opts)   (shared appointment creator)

   One dialog for the standalone appt surfaces (a/b shell appts tab, case,
   contact). Sends appt_with explicitly (the per-file SWALs it replaced never
   did, so every booked appt defaulted server-side to user 1 / Stuart).

   The dialog has two SIDES — contact and case — that cross-constrain:

     CONTACT side (a client is always required):
       contactFixed: { id, label }   — locked, shown as a line.
       contactList:  [ {contact_id, contact_name, relate_type}, … ]  — <select>.
         contactDefaultPrimary: true (default) → preselect the 'Primary' row.
       contactPick:  true            — typeahead ContactPicker.
       (legacy: contactId/contactLabel ⇒ contactFixed; caseContacts ⇒ list.)

     CASE side (optional):
       caseFixed: { id, label }      — locked, shown as a line. Its optional
                                       brand_id is the case's brand.
       caseList:  [ {case_id, case_number, case_number_full, case_type, brand_id}, … ]
         caseRequired: true → no '— none —' option (default false = optional).
       casePick:  true               — typeahead CasePicker.
       (omit all three ⇒ no case attach. legacy: caseId/caseLabel ⇒ caseFixed;
        allowCasePick ⇒ casePick.)

     BRAND: the Brand box follows the case — it shows the brand of the case
     now chosen (cases.brand_id, carried by caseFixed, the list rows and the
     picker's rows), the firm for no case, an unbranded case, a retired brand
     or a row without brand_id. Once staff change the box themselves it stays
     where they put it, whatever case is chosen after.

     CROSS-CONSTRAIN (shell two-sided): when a side is a picker and the OTHER
     side resolves, this side is fetched and collapsed into a <select>:
       pick a contact → GET /api/contacts/:id/cases  → case side becomes an
                        optional <select> of that contact's cases.
       pick a case    → GET /api/cases/:id/contacts  → contact side becomes a
                        required <select> defaulting to Primary.
     A 'change' link reverts a cross-populated side back to its picker.

     defaultDate  'YYYY-MM-DDTHH:mm' — pre-fill the datetime.
     onCreated    fn(data) — fired after a successful create; the caller
                  refreshes its own surface (the dialog stays surface-agnostic).

   appt_with: seeded from firmData.users where does_appts, sorted by user id,
   lowest-id user preselected (Stuart today — resolved live, never hardcoded).
   ────────────────────────────────────────────────────────────────────────── */
function newApptDialog(opts = {}) {
  // ── Normalize the two "sides" (contact, case) from caller opts. ──────────
  // Each side ends up in one of three modes:
  //   'fixed'  — locked id, just shown as a line.
  //   'list'   — a preloaded array → <select>.
  //   'pick'   — a typeahead picker (ContactPicker / CasePicker).
  // On the shell, a side starts as 'pick'; resolving the OTHER side fetches
  // this side's candidates and swaps it to 'list' (cross-constrain). A
  // "change" link reverts a cross-populated side back to 'pick'.
  //
  // Back-compat shims for the prior flat opts (caseId/contactId/caseContacts/
  // allowCasePick) so existing call sites keep working while we migrate them.
  const contactSide = {
    mode:   null,
    fixedId: null, fixedLabel: '',
    list:   null,            // [{contact_id, contact_name, relate_type}]
    required: true,          // a contact is always required to book
    defaultPrimary: false,
    selectedId: null,
    pickerHostId: 'naContactHost',
    crossPopulated: false,   // was this side filled by resolving the case side?
    drove: false,            // did the user pick this side (vs. caller-fixed)?
  };
  const caseSide = {
    mode:   null,
    fixedId: null, fixedLabel: '',
    caseType: null,          // U2b: case_type of the selected case when known (scopes the type picker)
    brandId: null,           // cases.brand_id of the selected case when known (the Brand box follows it)
    list:   null,            // [{case_id, case_number, case_number_full, ...}]
    allowEmpty: true,        // a case is optional
    selectedId: null,
    pickerHostId: 'naCaseHost',
    drove: false,            // did the user pick this side (vs. caller-fixed)?
    crossPopulated: false,
  };

  // U2b — type picker source (registry options, fallback list). Re-run
  // whenever the case side changes so case_type scoping follows the case.
  // Safe before the dialog exists: ycRenderApptTypeSelect ignores a null select.
  function naLoadTypes() {
    ycApptTypeOptions('follow_up', caseSide.caseType)
      .then(rows => ycRenderApptTypeSelect(E('naTypeSelect'), rows));
  }

  // The Brand box follows the case: it is put on the selected case's brand
  // (the firm when there is none, or when that brand is not offered) until
  // staff change it by hand — that 'change' listener is added in didOpen; this
  // function sets the value without an event, so only a person trips it.
  // A no-op until ycBrandPick.fill has listed the brands (one option = the
  // row is hidden); didOpen calls it again when the list arrives. A dialog
  // that has closed does nothing: its brand list may arrive after the next
  // dialog opened, and #naBrand is then that dialog's box.
  let brandTouched = false;
  let dialogClosed = false;
  function followCaseBrand() {
    const sel = E('naBrand');
    if (dialogClosed || !sel || brandTouched || sel.options.length < 2) return;
    const want = caseSide.brandId == null ? '' : String(caseSide.brandId);
    const next = Array.from(sel.options).some(o => o.value === want) ? want : '';
    if (sel.value === next) return;
    sel.value = next;
    recompute();             // the confirmation's link depends on the brand
  }
  function setCaseBrand(brandId) {
    caseSide.brandId = brandId == null || brandId === '' ? null : brandId;
    followCaseBrand();
  }

  // Contact side from opts
  if (opts.contactFixed && opts.contactFixed.id != null) {
    contactSide.mode = 'fixed';
    contactSide.fixedId = opts.contactFixed.id;
    contactSide.fixedLabel = opts.contactFixed.label || ('Contact ' + opts.contactFixed.id);
    contactSide.selectedId = opts.contactFixed.id;
  } else if (opts.contactId != null) {                       // legacy flat
    contactSide.mode = 'fixed';
    contactSide.fixedId = opts.contactId;
    contactSide.fixedLabel = opts.contactLabel || ('Contact ' + opts.contactId);
    contactSide.selectedId = opts.contactId;
  } else if (Array.isArray(opts.contactList)) {
    contactSide.mode = 'list';
    contactSide.list = opts.contactList;
    contactSide.defaultPrimary = opts.contactDefaultPrimary !== false;
  } else if (Array.isArray(opts.caseContacts)) {             // legacy flat (case)
    contactSide.mode = 'list';
    contactSide.list = opts.caseContacts;
    contactSide.defaultPrimary = true;
  } else {
    contactSide.mode = 'pick';
  }

  // Case side from opts
  if (opts.caseFixed && opts.caseFixed.id != null) {
    caseSide.mode = 'fixed';
    caseSide.fixedId = opts.caseFixed.id;
    caseSide.fixedLabel = opts.caseFixed.label || ('Case ' + opts.caseFixed.id);
    caseSide.selectedId = opts.caseFixed.id;
    caseSide.caseType = opts.caseFixed.case_type || null;
    caseSide.brandId = opts.caseFixed.brand_id == null ? null : opts.caseFixed.brand_id;
  } else if (opts.caseId != null) {                          // legacy flat fixed
    caseSide.mode = 'fixed';
    caseSide.fixedId = opts.caseId;
    caseSide.fixedLabel = opts.caseLabel || ('Case ' + opts.caseId);
    caseSide.selectedId = opts.caseId;
  } else if (Array.isArray(opts.caseList)) {
    caseSide.mode = 'list';
    caseSide.list = opts.caseList;
    caseSide.allowEmpty = opts.caseRequired !== true;
  } else if (opts.casePick || opts.allowCasePick) {          // pick (shell) / legacy
    caseSide.mode = 'pick';
  } else {
    caseSide.mode = 'none';                                  // no case attach at all
  }

  // ── firmData / appt_with select (lowest-id does_appts user is default) ──
  const firm = (typeof window !== 'undefined' && window.firmData)
    ? window.firmData
    : ((P && P.firmData) || {});
  const apptUsers = (firm.users || [])
    .filter(u => u.does_appts && u.active !== false && !u.ai)   // active providers only (firmData `active`; create-only, nothing to keep); never an AI user
    .sort((a, b) => a.user - b.user);
  const defaultWith = apptUsers.length ? String(apptUsers[0].user) : '';
  const withOptions = apptUsers
    .map(u => `<option value="${u.user}"${String(u.user) === defaultWith ? ' selected' : ''}>with ${escAttr(u.user_name)}</option>`)
    .join('');

  // ── Render helpers for each side (into its host div) ─────────────────────
  function caseLabelOf(row) {
    const numRaw = (row && (row.case_number_full || row.case_number)) || '';
    return (numRaw && numRaw !== row.case_id) ? numRaw : ('Case ' + (row.case_id ?? ''));
  }

  // Active picker handles (so we can destroy on close / on side-swap)
  let contactPicker = null;
  let casePicker = null;

  function destroyContactPicker() { if (contactPicker) { contactPicker.destroy(); contactPicker = null; } }
  function destroyCasePicker()    { if (casePicker)    { casePicker.destroy();    casePicker = null; } }

  // Render the CONTACT side into its host according to contactSide.mode.
  function renderContactSide() {
    const host = E(contactSide.pickerHostId);
    if (!host) return;
    destroyContactPicker();
    host.innerHTML = '';

    if (contactSide.mode === 'fixed') {
      const chgLink = contactSide.drove
        ? ` <a href="#" id="naContactChange" class="na-change">change</a>` : '';
      host.innerHTML = `<div class="na-fixed"><b>Client:</b> ${escAttr(contactSide.fixedLabel)}${chgLink}</div>`;
      const chg = E('naContactChange');
      if (chg) chg.addEventListener('click', (e) => { e.preventDefault(); revertToPickers(); });
      return;
    }
    if (contactSide.mode === 'list') {
      const list = contactSide.list || [];
      const primary = contactSide.defaultPrimary
        ? list.find(c => (c.relate_type || c.case_relate_type) === 'Primary')
        : null;
      const single = list.length === 1;
      const lockNote = contactSide.crossPopulated
        ? ` <a href="#" id="naContactChange" class="na-change">change</a>` : '';
      let sel = `<select id="naContactSel" style="width:300px;">`;
      if (!single && !primary) sel += `<option disabled selected value="">Select a client</option>`;
      list.forEach(c => {
        const rel = c.relate_type || c.case_relate_type || '';
        const label = rel
          ? `${escText(c.contact_id)} - ${escText(c.contact_name || '')} (${escText(rel)})`
          : `${escText(c.contact_id)} - ${escText(c.contact_name || '')}`;
        const isDefault = primary && c.contact_id === primary.contact_id;
        sel += `<option value="${escAttr(c.contact_id)}"${isDefault ? ' selected' : ''}>${label}</option>`;
      });
      sel += `</select>`;
      host.innerHTML = `<label>Client${contactSide.required ? '' : ' (optional)'}</label>${sel}${lockNote}`;
      // Establish selectedId from the rendered select (default/primary/single).
      const selEl = E('naContactSel');
      contactSide.selectedId = selEl ? (selEl.value || null) : null;
      if (selEl) selEl.addEventListener('change', () => {
        contactSide.selectedId = selEl.value || null;
        // Changing the contact (when it's the driving side) re-narrows cases.
        maybeCrossPopulateCasesFromContact();
      });
      const chg = E('naContactChange');
      if (chg) chg.addEventListener('click', (e) => { e.preventDefault(); revertToPickers(); });
      return;
    }
    if (contactSide.mode === 'pick') {
      host.innerHTML = `<label>Client</label><div id="naContactPick"></div>`;
      contactPicker = ContactPicker(E('naContactPick'), {
        placeholder: 'Search contacts…',
        onSelect: (cid, row) => {
          contactSide.selectedId = cid;
          contactSide.fixedLabel = `${cid} - ${(row && row.contact_name) || ('Contact ' + cid)}`;
          // Collapse this side to a confirmed line (with a change link).
          contactSide.mode = 'fixed';
          contactSide.drove = true;
          renderContactSide();
          maybeCrossPopulateCasesFromContact();
        },
      });
    }
  }

  // Render the CASE side into its host according to caseSide.mode.
  function renderCaseSide() {
    const host = E(caseSide.pickerHostId);
    if (!host) return;
    destroyCasePicker();
    host.innerHTML = '';

    if (caseSide.mode === 'none') return;

    if (caseSide.mode === 'fixed') {
      const chgLink = caseSide.drove
        ? ` <a href="#" id="naCaseChange" class="na-change">change</a>` : '';
      host.innerHTML = `<div class="na-fixed"><b>Case:</b> ${escAttr(caseSide.fixedLabel)}${chgLink}</div>`;
      const chg = E('naCaseChange');
      if (chg) chg.addEventListener('click', (e) => { e.preventDefault(); revertToPickers(); });
      return;
    }
    if (caseSide.mode === 'list') {
      const list = caseSide.list || [];
      const lockNote = caseSide.crossPopulated
        ? ` <a href="#" id="naCaseChange" class="na-change">change</a>` : '';
      let sel = `<select id="naCaseSel" style="width:300px;">`;
      if (caseSide.allowEmpty) sel += `<option value="" selected>— none —</option>`;
      list.forEach(c => {
        const typeLabel = fmtCaseType(c);
        const label = escText(caseLabelOf(c)) + (typeLabel ? `  ·  ${escText(typeLabel)}` : '');
        sel += `<option value="${escAttr(c.case_id)}">${label}</option>`;
      });
      sel += `</select>`;
      host.innerHTML = `<label>Case${caseSide.allowEmpty ? ' (optional)' : ''}</label>${sel}${lockNote}`;
      const selEl = E('naCaseSel');
      const listRow = () => list.find(c => String(c.case_id) === String(caseSide.selectedId));
      const listCaseType = () => {
        const row = listRow();
        return row ? (row.case_type || null) : null;
      };
      const listCaseBrand = () => {
        const row = listRow();
        return row ? row.brand_id : null;
      };
      caseSide.selectedId = selEl ? (selEl.value || null) : null;
      caseSide.caseType = listCaseType();
      setCaseBrand(listCaseBrand());
      naLoadTypes();
      if (selEl) selEl.addEventListener('change', () => {
        caseSide.selectedId = selEl.value || null;
        caseSide.caseType = listCaseType();
        setCaseBrand(listCaseBrand());
        naLoadTypes();
      });
      const chg = E('naCaseChange');
      if (chg) chg.addEventListener('click', (e) => { e.preventDefault(); revertToPickers(); });
      return;
    }
    if (caseSide.mode === 'pick') {
      host.innerHTML = `<label>Case (optional)</label><div id="naCasePick"></div>`;
      casePicker = CasePicker(E('naCasePick'), {
        placeholder: 'Search cases…',
        onSelect: (cid, row) => {
          caseSide.selectedId = cid;
          caseSide.caseType = (row && row.case_type) || null;
          setCaseBrand(row ? row.brand_id : null);
          naLoadTypes();
          caseSide.fixedLabel = caseLabelOf(row || { case_id: cid });
          // Collapse this side to a confirmed line (with a change link) so the
          // raw typed query no longer lingers in the input.
          caseSide.mode = 'fixed';
          caseSide.drove = true;
          renderCaseSide();
          maybeCrossPopulateContactsFromCase();
        },
      });
    }
  }

  // ── Revert both sides to their pickers (shell two-sided "change") ────────
  // Only affects sides that the user drove or that were cross-populated — a
  // caller-fixed or caller-list side (case / contact) is left untouched.
  function revertToPickers() {
    if (contactSide.drove || contactSide.crossPopulated) {
      contactSide.mode = 'pick';
      contactSide.drove = false;
      contactSide.crossPopulated = false;
      contactSide.selectedId = null;
      contactSide.list = null;
      renderContactSide();
    }
    if (caseSide.drove || caseSide.crossPopulated) {
      caseSide.mode = 'pick';
      caseSide.drove = false;
      caseSide.crossPopulated = false;
      caseSide.selectedId = null;
      caseSide.caseType = null;
      caseSide.list = null;
      setCaseBrand(null);
      renderCaseSide();
      naLoadTypes();
    }
  }

  // ── Cross-population (shell two-sided behavior) ──────────────────────────
  // When the contact side resolves and the case side is a free picker OR an
  // already cross-populated list, (re)fetch that contact's cases and present
  // them as an optional select. Skip when the case side is caller-owned
  // (fixed / caller list / none).
  async function maybeCrossPopulateCasesFromContact() {
    if (caseSide.mode !== 'pick' && !caseSide.crossPopulated) return;
    const cid = contactSide.selectedId;
    if (!cid) return;
    try {
      const data = await P.apiSend(`/api/contacts/${cid}/cases`, 'GET');
      caseSide.list = (data && data.cases) || [];
      caseSide.allowEmpty = true;
      caseSide.crossPopulated = true;
      caseSide.drove = false;
      caseSide.mode = 'list';
      caseSide.selectedId = null;
      renderCaseSide();
    } catch (err) {
      // Soft-fail: leave the picker as-is.
      console.error('[newApptDialog] load contact cases failed:', err && err.message);
    }
  }

  // When the case side resolves and the contact side is a free picker OR an
  // already cross-populated list, (re)fetch that case's contacts and present
  // them as a required select defaulting to Primary. Skip when the contact
  // side is caller-owned (fixed / caller list).
  async function maybeCrossPopulateContactsFromCase() {
    if (contactSide.mode !== 'pick' && !contactSide.crossPopulated) return;
    const cid = caseSide.selectedId;
    if (!cid) return;
    try {
      const data = await P.apiSend(`/api/cases/${cid}/contacts`, 'GET');
      contactSide.list = (data && data.contacts) || [];
      contactSide.required = true;
      contactSide.defaultPrimary = true;
      contactSide.crossPopulated = true;
      contactSide.drove = false;
      contactSide.mode = 'list';
      contactSide.selectedId = null;
      renderContactSide();
    } catch (err) {
      console.error('[newApptDialog] load case contacts failed:', err && err.message);
    }
  }

  // ── Confirmation-message recompute (SMS/email auto-fill) ─────────────────
  function recompute() {
    const dt = E('naDate') ? E('naDate').value : '';
    const date = dt
      ? new Date(dt).toLocaleString('en-US', { month:'short', day:'numeric', hour:'numeric', minute:'2-digit' }).replace(',', ' at')
      : '';
    const hasCom = (E('naSMS') && E('naSMS').checked) || (E('naEmail') && E('naEmail').checked);
    if (E('naConfirmMsg')) {
      E('naConfirmMsg').style.display = hasCom ? '' : 'none';
      if (hasCom && dt) {
        const len  = E('naLen') ? E('naLen').value : '';
        const plat = (document.querySelector('input[name="naPlatform"]:checked') || {}).value || '';
        const type = E('naType') ? E('naType').value : '';
        E('naConfirmMsg').value = `This is to confirm that I scheduled you for a ${len} minute ${plat} ${type} on ${date}.  To view or cancel it: ${ycBrandPick.manageLink('naBrand')}`;
      }
    }
  }

  // ── Slot picker (scheduler slice 4) ───────────────────────────────────────
  // Primary path: pick a date → fetch GET /api/availability for that single
  // day (provider = naWith, length = naLen, granularity 15, buffer 0,
  // min_notice 0 — staff deliberately book tighter than clients) → tap a slot.
  // Selecting a slot writes the same hidden #naDate datetime-local value the
  // dialog has always submitted, so recompute() and preConfirm() are
  // untouched. "Enter time manually" reveals #naDate and bypasses the picker
  // entirely — internal users may book over blocks/conflicts deliberately.
  const slotState = { seq: 0, timer: null, manual: false };

  function renderSlotMsg(msg) {
    const el = E('naSlotMsg');
    if (el) el.textContent = msg || '';
  }

  function renderSlots(starts) {
    const host = E('naSlots');
    if (!host) return;
    host.innerHTML = '';
    const cur = E('naDate') ? E('naDate').value : '';
    (starts || []).forEach((s) => {            // s = 'YYYY-MM-DD HH:mm' firm-local
      const iso = s.replace(' ', 'T');
      const btn = document.createElement('button');
      btn.type = 'button';                      // inside the <form> — never submit
      btn.className = 'na-slot' + (iso === cur ? ' na-slot-sel' : '');
      // Zone-less ISO parses as browser-local and prints browser-local, so the
      // wall-clock digits round-trip regardless of the viewer's timezone.
      btn.textContent = new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      btn.addEventListener('click', () => {
        if (E('naDate')) E('naDate').value = iso; // same underlying submit value
        host.querySelectorAll('.na-slot-sel').forEach(b => b.classList.remove('na-slot-sel'));
        btn.classList.add('na-slot-sel');
        recompute();
      });
      host.appendChild(btn);
    });
  }

  async function fetchSlots() {
    const date = E('naSlotDate') ? E('naSlotDate').value : '';
    const prov = E('naWith') ? E('naWith').value : '';
    const len  = E('naLen') ? parseInt(E('naLen').value, 10) : NaN;

    renderSlots([]);
    if (!date) { renderSlotMsg('Pick a date.'); return; }
    if (!prov) { renderSlotMsg('Pick who the appointment is with.'); return; }
    if (!Number.isInteger(len) || len < 1) {
      renderSlotMsg('Pick an appointment type (or enter a length) to see open slots.');
      return;
    }

    const seq = ++slotState.seq;
    renderSlotMsg('Loading open slots…');
    try {
      const data = await P.apiSend('/api/availability', 'GET', {
        providers: prov, length: len, from: date, to: date,
        granularity: 15, buffer: 0, min_notice: 0,
      });
      if (seq !== slotState.seq) return;        // superseded — don't clobber
      const starts = (data && data.slots && data.slots[prov]) || [];
      if (starts.length === 0) {
        renderSlots([]);
        renderSlotMsg('No open slots this day — "enter time manually" below to override.');
      } else {
        renderSlotMsg('');
        renderSlots(starts);
      }
    } catch (err) {
      if (seq !== slotState.seq) return;
      renderSlotMsg('Could not load slots: ' + ((err && err.message) || 'error'));
    }
  }

  function scheduleSlotFetch() {
    if (slotState.manual) return;
    clearTimeout(slotState.timer);
    slotState.timer = setTimeout(fetchSlots, 250);
  }

  function setManualMode(on) {
    slotState.manual = on;
    if (E('naSlotPicker'))   E('naSlotPicker').style.display = on ? 'none' : '';
    if (E('naDate'))         E('naDate').style.display       = on ? '' : 'none';
    if (E('naManualToggle')) E('naManualToggle').textContent = on ? 'use slot picker' : 'enter time manually';
    if (!on) scheduleSlotFetch();
  }

  Swal.fire({
    title: 'Schedule Appointment',
    customClass: { popup: 'yc-popup', htmlContainer: 'na-html' },
    // .yc-stack: on phones every control goes full width (style.css).
    html: `<div class="yc-stack">
      <div id="naContactHost" class="na-field"></div>
      <div id="naCaseHost" class="na-field"></div>
      <div class="na-section-label">With</div>
      <select id="naWith" style="width:300px;">${withOptions}</select><br>
      <form onchange="newApptDialog._recompute && newApptDialog._recompute()">
      ${ycBrandPick.html('naBrand', 300)}
      <!-- U2b: options from the registry, surface=follow_up (filled in
           didOpen; hardcoded fallback on failure — see ycApptTypeOptions). -->
      <select id="naTypeSelect" style="width:300px"
        onchange="ycApptTypePick(this,{type:'naType',len:'naLen',key:'naKey',otherSpan:'naOtherSpan'})">
        <option disabled selected>Appointment Type:</option>
        <option value="">Other</option>
      </select><br>
      <input type="hidden" id="naKey">
      <span id="naOtherSpan" style="display:none">
        <input id="naType" style="width:240px" placeholder="Other Appointment Type">
        <input id="naLen" style="width:60px" maxlength="3" oninput="this.value=isNaN(this.value)?'':this.value" placeholder="length">
      </span><br>
      <label class="yc-flabel">Method</label>
      <!-- nowrap spans: a wrapping line breaks BETWEEN options, never between a radio and its label -->
      <span style="white-space:nowrap"><input style="width:auto" type="radio" id="naTel" name="naPlatform" value="telephone" checked>
      <label for="naTel">Telephone</label></span>
      <span style="white-space:nowrap"><input style="width:auto" type="radio" id="naZoom" name="naPlatform" value="Zoom">
      <label for="naZoom">Zoom</label></span>
      <span style="white-space:nowrap"><input style="width:auto" type="radio" id="naInPerson" name="naPlatform" value="in-person">
      <label for="naInPerson">In-person</label></span><br>
      <div id="naSlotPicker">
        <div class="na-slot-row">
          <label for="naSlotDate">Date</label>
          <input type="date" id="naSlotDate" style="width:160px;">
        </div>
        <div id="naSlots" class="na-slots"></div>
        <div id="naSlotMsg" class="na-slot-msg yc-hint"></div>
      </div>
      <a href="#" id="naManualToggle" class="na-manual-toggle">enter time manually</a><br>
      <input type="datetime-local" class="swal2-input" id="naDate" style="display:none;"><br>
      <textarea id="naNote" placeholder="Appointment Notes (optional)" style="height:60px;width:300px;"></textarea><br>
      <label class="yc-flabel">Confirmation</label>
      <span style="white-space:nowrap"><input style="width:auto" type="checkbox" id="naSMS"> <label for="naSMS">SMS</label></span>
      <span style="white-space:nowrap"><input style="width:auto" type="checkbox" id="naEmail"> <label for="naEmail">Email</label></span><br>
      </form>
      <textarea id="naConfirmMsg" style="display:none;height:60px;width:300px;resize:none;"></textarea>
    </div>`,
    showCancelButton: true,
    confirmButtonText: 'Schedule',
    showLoaderOnConfirm: true,
    allowOutsideClick: () => !Swal.isLoading(),

    didOpen: () => {
      newApptDialog._recompute = recompute;
      if (defaultWith && E('naWith')) E('naWith').value = defaultWith;
      if (E('naBrand')) E('naBrand').addEventListener('change', () => { brandTouched = true; });
      ycBrandPick.fill('naBrand').then(followCaseBrand);
      // U2b — registry-fed type picker (fallback list on failure). renderCaseSide
      // above also calls naLoadTypes() for list mode; this covers fixed / pick.
      naLoadTypes();
      if (opts.defaultDate && E('naDate')) E('naDate').value = opts.defaultDate;
      renderContactSide();
      renderCaseSide();
      recompute();

      // Slot picker wiring (scheduler slice 4)
      const toggle = E('naManualToggle');
      if (toggle) toggle.addEventListener('click', (e) => {
        e.preventDefault();
        setManualMode(!slotState.manual);
      });
      if (E('naSlotDate')) {
        // Default the picker date: defaultDate's date part, else today
        // (en-CA → YYYY-MM-DD in the browser's local zone).
        E('naSlotDate').value = opts.defaultDate
          ? String(opts.defaultDate).slice(0, 10)
          : new Date().toLocaleDateString('en-CA');
        E('naSlotDate').addEventListener('change', scheduleSlotFetch);
      }
      // Provider / type / custom-length changes re-query. The inline
      // onchange attributes (which write naType/naLen) run before these
      // listeners, so naLen is current when fetchSlots reads it.
      if (E('naWith'))       E('naWith').addEventListener('change', scheduleSlotFetch);
      if (E('naTypeSelect')) E('naTypeSelect').addEventListener('change', scheduleSlotFetch);
      if (E('naLen'))        E('naLen').addEventListener('input', scheduleSlotFetch);
      scheduleSlotFetch();
    },

    preConfirm: async () => {
      // Resolve contact (always required)
      const contactId = contactSide.selectedId;
      if (!contactId) {
        Swal.showValidationMessage('Pick a client for the appointment.');
        return false;
      }
      const apptWith = E('naWith') ? E('naWith').value : '';
      if (!apptWith) {
        Swal.showValidationMessage('Pick who the appointment is with.');
        return false;
      }
      const apptType = E('naType') ? E('naType').value : '';
      const apptLen  = E('naLen')  ? E('naLen').value  : '';
      const dtRaw    = E('naDate') ? E('naDate').value : '';
      const platform = (document.querySelector('input[name="naPlatform"]:checked') || {}).value || '';
      const note     = E('naNote') ? E('naNote').value : '';

      if (!apptType || !apptLen || !dtRaw) {
        Swal.showValidationMessage('Please complete all the mandatory fields.');
        return false;
      }
      const apptDate = dtRaw.replace('T', ' ') + ':00';
      const apptWhen = whenDate(apptDate);
      if (apptWhen !== 'future') {
        Swal.showValidationMessage(apptWhen === 'past' ? 'Please choose a future date.' : `${FIRM_ZONE_UNSET}, so an appointment time cannot be checked`);
        return false;
      }

      const apptKey = E('naKey') ? E('naKey').value : '';
      const body = {
        contact_id:    contactId,
        appt_type:     apptType,
        ...(apptKey ? { type_key: apptKey } : {}),   // U2b: registry pick → key travels with the label
        appt_length:   apptLen,
        appt_platform: platform,
        appt_date:     apptDate,
        appt_with:     apptWith,
        note,
        confirm_sms:     E('naSMS')   ? E('naSMS').checked   : false,
        confirm_email:   E('naEmail') ? E('naEmail').checked : false,
        confirm_message: E('naConfirmMsg') ? E('naConfirmMsg').value : '',
      };
      const naBrand = ycBrandPick.value('naBrand');
      if (naBrand) body.brand_id = naBrand;
      const useCaseId = caseSide.selectedId;
      if (useCaseId != null && useCaseId !== '') body.case_id = useCaseId;

      try {
        const data = await P.apiSend('/api/appts', 'POST', body);
        return { data };
      } catch (err) {
        Swal.showValidationMessage((err && err.message) || 'Failed to create appointment');
        return false;
      }
    },

    willClose: () => {
      destroyContactPicker();
      destroyCasePicker();
      clearTimeout(slotState.timer);
      slotState.seq++;                 // invalidate any in-flight fetch
      dialogClosed = true;             // a late brand list must not move the next dialog's Brand box
      delete newApptDialog._recompute;
    },

  }).then((result) => {
    if (!result.isConfirmed || !result.value) return;
    const { data } = result.value;
    Toast.fire({
      icon:  data.status || 'success',
      title: data.title || (data.status === 'success' ? 'Success' : 'Error'),
      text:  data.message,
    });
    if (data.status === 'success' && typeof opts.onCreated === 'function') {
      opts.onCreated(data);
    }
  });
}


/* ──────────────────────────────────────────────────────────────────────────
   newEventDialog(opts)   (shared event creator / editor)

   One dialog for creating OR editing an "event" — a first-class dated
   case/contact obligation (confirmation hearing, docs deadline, internal
   milestone). DISTINCT from appts: an event links to ONE target — a case, OR
   a contact, OR nothing (internal). So there is a SINGLE optional link picker,
   NOT newApptDialog's two-sided cross-constrain.

   opts (all optional):
     // ── link target — pick ONE form: ──
     linkFixed: { type:'case'|'contact', id, label }
                  Locked link line (entity pages pass this). No picker shown.
     linkPick:  true
                  Shell mode: user chooses None / Case / Contact / Case #
                  (docket), then a CasePicker / ContactPicker is mounted —
                  Case # is a plain opaque text input (no picker, no shape
                  validation).
     (neither ⇒ treated as linkPick.)

     event:       <existing event row>   EDIT mode (prefill + PATCH). Omit = CREATE.
     defaultDate: 'YYYY-MM-DD'           prefill the date on create.
     onSaved:     fn(data)               after success (create OR edit).

   BOTH link options are CREATE-ONLY. In edit mode the link renders as a locked
   line and neither column is sent: an event's entity is fixed at creation
   (Slice 4 Phase B), and PATCHing either one is a 400. See the "CREATE ONLY"
   block in preConfirm.

   Reminder (verified editable via PATCH — the route threads body.reminder to
   updateEvent's { reminder } option): a reminder is offered in BOTH create and
   edit mode. In edit mode the existing reminder task is NOT shown (reminders
   are separate task rows); leaving the reminder user blank = reminders left
   untouched; choosing a user = (re)spawn one reminder task.

   Blocks calendar of (events.event_with): timed events block booking
   availability. Default "Everyone (firm-wide)" = event_with NULL = blocks
   every provider (historic behavior); picking a provider blocks only theirs;
   "Nobody" = event_with 0 = a timed event that carves no calendar at all
   (the engine's NULL-or-provider-id filters naturally exclude 0).
   All-day events never block availability — the field hides with the time
   row and is sent null, like event_length.
   ────────────────────────────────────────────────────────────────────────── */
async function newEventDialog(opts = {}) {
  // The Type select's labels come from the registry (loaded once per page).
  await loadEventTypeOptions();
  const isEdit = !!(opts.event && opts.event.event_id);
  const ev     = opts.event || {};

  // ── Date/time helpers (DB returns event_date as an ISO datetime string and
  //    event_time as 'HH:MM:SS' | null). Normalize for the inputs. ──────────
  const toDateInput = (d) => {
    if (!d) return '';
    const s = String(d);
    const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : '';
  };
  const toTimeInput = (t) => {
    if (t == null || t === '') return '';
    const m = String(t).match(/(\d{2}:\d{2})/);
    return m ? m[1] : '';
  };

  // ── Link side ────────────────────────────────────────────────────────────
  // mode: 'fixed' (locked line) | 'pick' (None/Case/Contact chooser + picker)
  const link = {
    mode:        opts.linkFixed && opts.linkFixed.id != null ? 'fixed' : 'pick',
    fixedType:   opts.linkFixed ? opts.linkFixed.type : null,
    fixedId:     opts.linkFixed ? opts.linkFixed.id : null,
    fixedLabel:  opts.linkFixed ? (opts.linkFixed.label || `${opts.linkFixed.type} ${opts.linkFixed.id}`) : '',
    // 'pick' working state:
    kind:        'none',     // 'none' | 'case' | 'contact'  (the chosen link type)
    selId:       null,       // resolved id
    selLabel:    '',         // resolved label (for the confirmed line)
  };

  // EDIT prefill of the pick side from the existing event's link.
  if (!isEdit) {
    // create — nothing to prefill
  } else if (link.mode === 'pick') {
    if (ev.event_link_type === 'case' && ev.event_link_id != null) {
      link.kind = 'case';
      link.selId = String(ev.event_link_id);
      link.selLabel = ev.link_label || ev.case_number_display || String(ev.event_link_id);
    } else if (ev.event_link_type === 'contact' && ev.event_link_id != null) {
      link.kind = 'contact';
      link.selId = String(ev.event_link_id);
      link.selLabel = ev.link_label || ev.contact_name || `Contact #${ev.event_link_id}`;
    } else if (ev.event_link_type === 'case_number' && ev.event_link_id != null) {
      // Docket link — opaque free text, prefills the Case # input.
      link.kind = 'case_number';
      link.selId = String(ev.event_link_id);
      link.selLabel = String(ev.event_link_id);
    }
  }

  // ── Type select (the registry's labels — see loadEventTypeOptions) ───────
  const TYPE_OPTIONS = getEventTypeOptions();
  const existingType = isEdit ? (ev.event_type || '') : '';
  const typeIsOther  = !!existingType && !TYPE_OPTIONS.includes(existingType);

  // ── firmData users for the reminder "to" select ──────────────────────────
  const firm = (typeof window !== 'undefined' && window.firmData)
    ? window.firmData
    : ((P && P.firmData) || {});
  // Active staff only (firmData `active`; user_type drops Automation — a
  // reminder to user 0 reaches nobody). No keep-current: the select never
  // shows an existing reminder ("leave blank to keep existing").
  const reminderUsers = (firm.users || []).filter(u => u.user_type && u.active !== false && !(u.ai && !u.as_staff)).sort((a, b) => a.user - b.user);
  const reminderUserOptions = reminderUsers
    .map(u => `<option value="${u.user}">${escAttr(u.user_name)}</option>`)
    .join('');

  // ── "Blocks calendar of" (events.event_with) ─────────────────────────────
  // Scopes which provider's booking availability a timed event blocks:
  // '' → NULL = blocks EVERYONE (firm-wide — the historic default);
  // a does_appts user id = blocks only that provider. All-day events never
  // block availability, so the field lives inside neTimeWrap (hidden when
  // all-day) and is sent null for all-day events, same as event_length.
  const existingWith = isEdit && ev.event_with != null ? String(ev.event_with) : '';
  // New choices: active providers only (does_appts + firmData `active`). An
  // edit KEEPS the stored provider whatever filter excludes it (inactive, no
  // longer does_appts, or missing from the list) — listed and selected — so an
  // unchanged save never silently becomes "Everyone". '' and '0' are the
  // Everyone / Nobody options above, never a user (user 0 is Automation).
  const keepWith = existingWith && existingWith !== '0' ? existingWith : null;
  const blocksWithUsers = (firm.users || [])
    .filter(u => String(u.user) === keepWith || (u.does_appts && u.active !== false && !u.ai))
    .sort((a, b) => a.user - b.user);
  const blocksWithOptions = blocksWithUsers
    .map(u => `<option value="${u.user}"${String(u.user) === existingWith ? ' selected' : ''}>${escAttr(u.user_name)} only</option>`)
    .join('') +
    (keepWith && !blocksWithUsers.some(u => String(u.user) === keepWith)
      ? `<option value="${escAttr(keepWith)}" selected>User #${escAttr(keepWith)} only</option>` : '');

  // ── Active picker handle (destroy on close / on link-kind switch) ────────
  let picker = null;
  function destroyPicker() { if (picker) { picker.destroy(); picker = null; } }

  // EDIT MODE: the link is DISPLAY ONLY — see the "CREATE ONLY" block in
  // preConfirm for why. Derived straight off the event row so the locked line
  // reads the same whether or not the caller passed linkFixed.
  function editLinkLine() {
    const t = ev.event_link_type;
    if (t === 'case') {
      return { noun: 'Case',
               label: ev.link_label || ev.case_number_display || String(ev.event_link_id ?? '') };
    }
    if (t === 'contact') {
      return { noun: 'Contact',
               label: ev.link_label || ev.contact_name || ('Contact #' + ev.event_link_id) };
    }
    if (t === 'case_number') {
      // The docket, verbatim. Opaque free text — never parsed or validated.
      return { noun: 'Case #', label: String(ev.event_link_id ?? '') };
    }
    return { noun: 'Link', label: 'none (internal)' };
  }

  // Render the link area according to link.mode / link.kind.
  function renderLink() {
    const host = E('neLinkHost');
    if (!host) return;
    destroyPicker();
    host.innerHTML = '';

    // An event's entity is decided when it is created (Slice 4 Phase B). A
    // picker here would offer a change the server rejects with a 400, so edit
    // mode shows the current link locked.
    if (isEdit) {
      const L = editLinkLine();
      host.innerHTML = `<div class="na-fixed"><b>${L.noun}:</b> ${escAttr(L.label)}`
        + ` <span class="yc-hint">(set at creation)</span></div>`;
      return;
    }

    if (link.mode === 'fixed') {
      const noun = link.fixedType === 'case' ? 'Case' : 'Contact';
      host.innerHTML = `<div class="na-fixed"><b>${noun}:</b> ${escAttr(link.fixedLabel)}</div>`;
      return;
    }

    // pick mode: kind chooser + (confirmed line | picker)
    const chooser = `
      <label>Link to</label>
      <select id="neLinkKind">
        <option value="none"${link.kind === 'none' ? ' selected' : ''}>— none (internal) —</option>
        <option value="case"${link.kind === 'case' ? ' selected' : ''}>Case</option>
        <option value="contact"${link.kind === 'contact' ? ' selected' : ''}>Contact</option>
        <option value="case_number"${link.kind === 'case_number' ? ' selected' : ''}>Case #</option>
      </select>
      <div id="neLinkPickHost" style="margin-top:0.35em;"></div>`;
    host.innerHTML = chooser;

    const kindSel = E('neLinkKind');
    if (kindSel) kindSel.addEventListener('change', () => {
      link.kind = kindSel.value;
      link.selId = null;
      link.selLabel = '';
      renderLinkPick();
    });
    renderLinkPick();
  }

  // Render the picker / confirmed-line inside neLinkPickHost for the chosen kind.
  function renderLinkPick() {
    const ph = E('neLinkPickHost');
    if (!ph) return;
    destroyPicker();
    ph.innerHTML = '';

    if (link.kind === 'none') return;

    // Case # (docket): plain opaque text input — NO picker, NO shape
    // validation (equality-only matching server-side). Must precede the
    // confirmed-line block so an edit-prefilled docket renders as the input.
    if (link.kind === 'case_number') {
      ph.innerHTML = `<input id="neDocketInput" placeholder="24-46274-mlo"
        value="${escAttr(link.selId || '')}" style="width:100%;">`;
      const inp = E('neDocketInput');
      if (inp) inp.addEventListener('input', () => { link.selId = inp.value; });
      return;
    }

    // Already resolved → confirmed line + change link.
    if (link.selId != null) {
      const noun = link.kind === 'case' ? 'Case' : 'Contact';
      ph.innerHTML = `<div class="na-fixed"><b>${noun}:</b> ${escAttr(link.selLabel)}`
        + ` <a href="#" id="neLinkChange" class="na-change">change</a></div>`;
      const chg = E('neLinkChange');
      if (chg) chg.addEventListener('click', (e) => {
        e.preventDefault();
        link.selId = null;
        link.selLabel = '';
        renderLinkPick();
      });
      return;
    }

    // Mount the appropriate picker.
    const pickDiv = document.createElement('div');
    ph.appendChild(pickDiv);
    if (link.kind === 'case') {
      picker = CasePicker(pickDiv, {
        placeholder: 'Search cases…',
        onSelect: (cid, row) => {
          link.selId = String(cid);
          const numRaw = (row && (row.case_number_full || row.case_number)) || '';
          link.selLabel = (numRaw && numRaw !== cid) ? numRaw : `Case ${cid}`;
          renderLinkPick();
        },
      });
    } else if (link.kind === 'contact') {
      picker = ContactPicker(pickDiv, {
        placeholder: 'Search contacts…',
        onSelect: (cid, row) => {
          link.selId = String(cid);
          link.selLabel = `${cid} - ${(row && row.contact_name) || ('Contact ' + cid)}`;
          renderLinkPick();
        },
      });
    }
  }

  // ── All-day toggle: show/hide Time + Length ──────────────────────────────
  function applyAllDay() {
    const chk = E('neAllDay');
    const on  = chk ? chk.checked : false;
    const tw  = E('neTimeWrap');
    if (tw) tw.style.display = on ? 'none' : '';
  }

  // ── Type "Other" toggle ──────────────────────────────────────────────────
  function applyTypeOther() {
    const sel = E('neTypeSelect');
    const otherWrap = E('neTypeOtherWrap');
    if (!sel || !otherWrap) return;
    otherWrap.style.display = sel.value === '__other__' ? '' : 'none';
  }

  const initAllDay = isEdit
    ? (ev.event_all_day === 1 || ev.event_all_day === '1' || ev.event_all_day === true)
    : false;

  Swal.fire({
    title: isEdit ? 'Edit Event' : 'New Event',
    customClass: { popup: 'yc-popup', htmlContainer: 'na-html ne-html' },
    width: 560,
    html: `
      <div class="ne-form">
        <div class="ne-grid">
          <div class="ne-row ne-full">
            <label>Title</label>
            <input id="neTitle" placeholder="Event title"
                   value="${escAttr(isEdit ? (ev.event_title || '') : '')}">
          </div>

          <div class="ne-row">
            <label>Type</label>
            <select id="neTypeSelect"
                    onchange="newEventDialog._applyTypeOther && newEventDialog._applyTypeOther()">
              <option value=""${!existingType ? ' selected' : ''}>— select —</option>
              ${TYPE_OPTIONS.map(t =>
                `<option value="${escAttr(t)}"${(!typeIsOther && existingType === t) ? ' selected' : ''}>${escAttr(t)}</option>`
              ).join('')}
              <option value="__other__"${typeIsOther ? ' selected' : ''}>Other…</option>
            </select>
            <span id="neTypeOtherWrap" style="display:${typeIsOther ? '' : 'none'};margin-top:0.3em;">
              <input id="neTypeOther" placeholder="Custom type"
                     value="${escAttr(typeIsOther ? existingType : '')}">
            </span>
          </div>

          <div class="ne-row">
            <label>Date</label>
            <input id="neDate" type="date"
                   value="${toDateInput(isEdit ? ev.event_date : (opts.defaultDate || ''))}">
          </div>

          <div id="neLinkHost" class="ne-row ne-full"></div>

          <div class="ne-row ne-allday ne-full">
            <label>
              <input type="checkbox" id="neAllDay"
                     onchange="newEventDialog._applyAllDay && newEventDialog._applyAllDay()"${initAllDay ? ' checked' : ''}>
              All-day event
            </label>
          </div>

          <div id="neTimeWrap" class="ne-row ne-full" style="display:${initAllDay ? 'none' : ''};">
            <div class="ne-grid" style="gap:0.5em 0.8em;">
              <div class="ne-row">
                <label>Time</label>
                <input id="neTime" type="time"
                       value="${toTimeInput(isEdit ? ev.event_time : '')}">
              </div>
              <div class="ne-row">
                <label>Length (min, optional)</label>
                <input id="neLength" inputmode="numeric"
                       oninput="this.value=this.value.replace(/[^0-9]/g,'')"
                       placeholder="${isEdit ? 'e.g. 60' : 'default'}"
                       value="${escAttr(isEdit && ev.event_length != null ? ev.event_length : '')}">
              </div>
              <div class="ne-row ne-full">
                <label>Blocks calendar of</label>
                <select id="neBlocksWith">
                  <option value=""${!existingWith ? ' selected' : ''}>Everyone (firm-wide)</option>
                  <option value="0"${existingWith === '0' ? ' selected' : ''}>Nobody (doesn't block)</option>
                  ${blocksWithOptions}
                </select>
              </div>
            </div>
          </div>

          <div class="ne-row">
            <label>Location (optional)</label>
            <input id="neLocation"
                   value="${escAttr(isEdit ? (ev.event_location || '') : '')}">
          </div>

          <div class="ne-row">
            <label>Link / URL (optional)</label>
            <input id="neLink"
                   value="${escAttr(isEdit ? (ev.event_link || '') : '')}">
          </div>

          <div class="ne-row ne-full">
            <label>Note (optional)</label>
            <textarea id="neNote">${escAttr(isEdit ? (ev.event_note || '') : '')}</textarea>
          </div>

          <div class="ne-section">Reminder${isEdit ? ' — leave blank to keep existing' : ' (optional)'}</div>
          <div class="ne-row">
            <label>Remind</label>
            <select id="neRemindTo">
              <option value="">— no reminder —</option>
              ${reminderUserOptions}
            </select>
          </div>
          <div class="ne-row">
            <label>On date</label>
            <input id="neRemindDate" type="date">
          </div>
        </div>
      </div>
    `,
    showCancelButton: true,
    confirmButtonText: isEdit ? 'Save' : 'Create',
    showLoaderOnConfirm: true,
    allowOutsideClick: () => !Swal.isLoading(),

    didOpen: () => {
      newEventDialog._applyAllDay   = applyAllDay;
      newEventDialog._applyTypeOther = applyTypeOther;
      renderLink();
      applyTypeOther();
      applyAllDay();
    },

    preConfirm: async () => {
      const title = E('neTitle') ? E('neTitle').value.trim() : '';
      if (!title) { Swal.showValidationMessage('Title is required.'); return false; }

      // Type (select value, or the Other free-text)
      let type = '';
      const typeSel = E('neTypeSelect');
      if (typeSel) {
        type = typeSel.value === '__other__'
          ? (E('neTypeOther') ? E('neTypeOther').value.trim() : '')
          : typeSel.value;
      }

      const date = E('neDate') ? E('neDate').value : '';
      if (!date) { Swal.showValidationMessage('Date is required.'); return false; }

      const allDay = E('neAllDay') ? E('neAllDay').checked : false;
      let time = '';
      let length = '';
      let blocksWith = '';
      if (!allDay) {
        time = E('neTime') ? E('neTime').value : '';
        if (!time) { Swal.showValidationMessage('Time is required (or check All day).'); return false; }
        length = E('neLength') ? E('neLength').value.trim() : '';
        blocksWith = E('neBlocksWith') ? E('neBlocksWith').value : '';
      }

      const location = E('neLocation') ? E('neLocation').value.trim() : '';
      const urlLink  = E('neLink')     ? E('neLink').value.trim()     : '';
      const note     = E('neNote')     ? E('neNote').value            : '';

      // Reminder
      const remindTo   = E('neRemindTo')   ? E('neRemindTo').value   : '';
      const remindDate = E('neRemindDate') ? E('neRemindDate').value : '';
      if (remindTo && !remindDate) {
        Swal.showValidationMessage('Pick a reminder date (or clear the reminder user).');
        return false;
      }

      // Resolve link target. CREATE ONLY.
      //
      // Slice 4 Phase B removed event_link_type / event_link_id from
      // UPDATE_ALLOWED in services/eventService.js: a relink invalidates the
      // natural key findDuplicateEvent is built on, so PATCH now 400s with
      // "blocked fields: event_link_type, event_link_id" on either column.
      //
      // This dialog kept sending them on edit — via this block, or via an
      // `else if (isEdit)` fallback that set both to null to "allow clearing a
      // link on edit". One branch or the other always fired, so EVERY edit
      // save 400'd from the day Phase B shipped until 2026-08-20. Both are now
      // gated on create, and renderLink() shows the link locked in edit mode
      // so the UI stops offering a change the server will refuse.
      //
      // To move an event: cancel it and create it on the right entity.
      let linkType = null, linkId = null;
      if (isEdit) {
        // no-op — identity is creation-time
      } else if (link.mode === 'fixed') {
        linkType = link.fixedType;
        linkId   = String(link.fixedId);
      } else if (link.kind === 'case_number') {
        const inp = E('neDocketInput');
        const docket = String((inp ? inp.value : link.selId) || '').trim();
        if (!docket) {
          Swal.showValidationMessage('Enter a case # (docket), or choose "none".');
          return false;
        }
        linkType = 'case_number';
        linkId   = docket;   // opaque — sent verbatim (trimmed only)
      } else if (link.kind === 'case' || link.kind === 'contact') {
        if (!link.selId) {
          Swal.showValidationMessage(`Pick a ${link.kind} to link, or choose "none".`);
          return false;
        }
        linkType = link.kind;
        linkId   = String(link.selId);
      }

      const body = {
        event_title:    title,
        event_type:     type || null,
        event_date:     date,
        event_all_day:  allDay ? 1 : 0,
        event_time:     allDay ? null : time,
        event_length:   allDay ? null : (length !== '' ? Number(length) : null),
        event_with:     allDay ? null : (blocksWith !== '' ? Number(blocksWith) : null),
        event_location: location || null,
        event_link:     urlLink || null,
        event_note:     note || null,
      };
      // Unreachable on edit — linkType stays null there (see above).
      if (linkType) {
        body.event_link_type = linkType;
        body.event_link_id   = linkId;
      }
      if (remindTo) {
        body.reminder = { to: Number(remindTo), date: remindDate };
      }

      try {
        const data = isEdit
          ? await P.apiSend(`/api/events/${ev.event_id}`, 'PATCH', body)
          : await P.apiSend('/api/events', 'POST', body);
        return { data };
      } catch (err) {
        Swal.showValidationMessage((err && err.message) || 'Failed to save event');
        return false;
      }
    },

    willClose: () => {
      destroyPicker();
      delete newEventDialog._applyAllDay;
      delete newEventDialog._applyTypeOther;
    },

  }).then((result) => {
    if (!result.isConfirmed || !result.value) return;
    const { data } = result.value;
    Toast.fire({
      icon:  data.status || 'success',
      title: data.title || (data.status === 'success' ? 'Success' : 'Error'),
      text:  data.message,
    });
    if (data.status === 'success' && typeof opts.onSaved === 'function') {
      opts.onSaved(data);
    }
  });
}


/* ──────────────────────────────────────────────────────────────────────────
   eventComplete(id, onDone)  /  eventCancel(id, onDone)

   Shared row-action helpers (shell now, entity pages later). Each confirms,
   then PATCHes the status endpoint, Toasts the result, and on success calls
   onDone?.(). Mirror how apptUpdate is invoked from the tables (callback).
   ────────────────────────────────────────────────────────────────────────── */
function eventComplete(id, onDone) {
  Swal.fire({
    customClass: { popup: 'yc-popup' },
    title: 'Mark this event complete?',
    icon: 'question',
    showCancelButton: true,
    confirmButtonText: 'Mark complete',
    showLoaderOnConfirm: true,
    allowOutsideClick: () => !Swal.isLoading(),
    preConfirm: async () => {
      try {
        return { data: await P.apiSend(`/api/events/${id}/complete`, 'PATCH') };
      } catch (err) {
        Swal.showValidationMessage((err && err.message) || 'Failed to complete event');
        return false;
      }
    },
  }).then((result) => {
    if (!result.isConfirmed || !result.value) return;
    const { data } = result.value;
    Toast.fire({ icon: data.status || 'success', title: data.title || 'Done!', text: data.message });
    if (data.status === 'success' && typeof onDone === 'function') onDone();
  });
}

function eventCancel(id, onDone) {
  Swal.fire({
    customClass: { popup: 'yc-popup' },
    title: 'Cancel this event?',
    text: 'This also removes it from the calendar.',
    icon: 'warning',
    showCancelButton: true,
    confirmButtonText: 'Cancel event',
    cancelButtonText: 'Keep',
    showLoaderOnConfirm: true,
    allowOutsideClick: () => !Swal.isLoading(),
    preConfirm: async () => {
      try {
        return { data: await P.apiSend(`/api/events/${id}/cancel`, 'PATCH', { delete_gcal: true }) };
      } catch (err) {
        Swal.showValidationMessage((err && err.message) || 'Failed to cancel event');
        return false;
      }
    },
  }).then((result) => {
    if (!result.isConfirmed || !result.value) return;
    const { data } = result.value;
    Toast.fire({ icon: data.status || 'success', title: data.title || 'Canceled', text: data.message });
    if (data.status === 'success' && typeof onDone === 'function') onDone();
  });
}


/* ──────────────────────────────────────────────────────────────────────────
   eventCompleteDeadline(id, onDone)  /  eventCancelDeadline(id, onDone)
   (U9b-P2)

   The DEADLINE twins of eventComplete/eventCancel: same confirm-PATCH-Toast-
   onDone shape, plus the one question a deadline has that no other kind does.
   Complete asks met | moot; Cancel asks cancelled | moot. 'missed' is never
   offered — the nightly sweep writes it for a deadline whose date passed
   untouched; a person marking one complete is not describing a miss.

   These are copies of eventform.html's efCompleteDeadline/efCancelDeadline/
   efPatchStatus, which live inside that pane and so cannot be reached from
   the shell. Keep the wording and the retry rule in step until eventform is
   moved onto these (ref/plans.md).

   eventPatchStatus: send the resolution, and if the server rejects it (400)
   send the same action without one and let the server write its own §3.7
   default — a cached page against a rolled-back server must not turn "mark
   this met" into a deadline that stays open. Any other status propagates.
   ────────────────────────────────────────────────────────────────────────── */
async function eventPatchStatus(id, path, body, resolution) {
  const url = `/api/events/${id}${path}`;
  try {
    return await P.apiSend(url, 'PATCH', { ...body, resolution });
  } catch (err) {
    if (!err || err.status !== 400) throw err;
    console.warn('[event] resolution ' + JSON.stringify(resolution) +
      ' rejected (400: ' + (err.message || '') + ') — retrying without it');
    return await P.apiSend(url, 'PATCH', body);
  }
}

function eventCompleteDeadline(id, onDone) {
  Swal.fire({
    customClass: { popup: 'yc-popup' },
    title: 'Complete this deadline',
    input: 'radio',
    inputValue: 'met',
    inputOptions: { met: 'Met — the obligation was satisfied', moot: 'Moot — it stopped applying' },
    icon: 'question',
    showCancelButton: true,
    confirmButtonText: 'Mark complete',
    showLoaderOnConfirm: true,
    allowOutsideClick: () => !Swal.isLoading(),
    preConfirm: async (choice) => {
      try {
        return { data: await eventPatchStatus(id, '/complete', {}, choice === 'moot' ? 'moot' : 'met') };
      } catch (err) {
        Swal.showValidationMessage((err && err.message) || 'Failed to complete event');
        return false;
      }
    },
  }).then((result) => {
    if (!result.isConfirmed || !result.value) return;
    const { data } = result.value;
    Toast.fire({ icon: data.status || 'success', title: data.title || 'Done!', text: data.message });
    if (data.status === 'success' && typeof onDone === 'function') onDone();
  });
}

function eventCancelDeadline(id, onDone) {
  Swal.fire({
    customClass: { popup: 'yc-popup' },
    title: 'Cancel this deadline?',
    html: 'This also removes it from the calendar.' +
      '<label style="display:flex;align-items:center;gap:8px;margin-top:14px;font-size:0.88rem;text-align:left">' +
      '<input type="checkbox" id="evMoot" style="width:15px;height:15px">' +
      '<span>It no longer applies (moot), rather than being called off</span></label>',
    icon: 'warning',
    showCancelButton: true,
    confirmButtonText: 'Cancel deadline',
    cancelButtonText: 'Keep',
    showLoaderOnConfirm: true,
    allowOutsideClick: () => !Swal.isLoading(),
    preConfirm: async () => {
      const moot = !!(document.getElementById('evMoot') || {}).checked;
      try {
        return { data: await eventPatchStatus(id, '/cancel', { delete_gcal: true }, moot ? 'moot' : 'cancelled') };
      } catch (err) {
        Swal.showValidationMessage((err && err.message) || 'Failed to cancel event');
        return false;
      }
    },
  }).then((result) => {
    if (!result.isConfirmed || !result.value) return;
    const { data } = result.value;
    Toast.fire({ icon: data.status || 'success', title: data.title || 'Canceled', text: data.message });
    if (data.status === 'success' && typeof onDone === 'function') onDone();
  });
}


/* ──────────────────────────────────────────────────────────────────────────
   splitDocket(raw)  (Phase 4.1 — moved here as the single JS source)

   Parse a typed docket into { short, full, ok }.
     "25-44545-mar" → { short:'25-44545', full:'25-44545-mar', ok:true }
     "25-44545"     → { short:'25-44545', full:null,          ok:true }
     ""             → { short:'',         full:null,          ok:true }
     unparseable    → { short:<raw>,      full:null,          ok:false }

   Pure (no DOM/closure deps). The ##-#####-@@@ docket shape is
   BANKRUPTCY-SPECIFIC client-side convenience only — it is never a server
   gate. CaseAdoptDialog uses it as a pre-fill. (casedetails.html keeps its
   own copy by deliberate choice — accepted drift risk, see Phase 4.1 notes.)
   ────────────────────────────────────────────────────────────────────────── */
function splitDocket(raw) {
  const v = (raw || '').trim();
  if (!v) return { short: '', full: null, ok: true };
  const m = /^(\d{2}-\d{5})(-[A-Za-z]+)$/.exec(v);
  if (m) return { short: m[1], full: v, ok: true };
  if (/^\d{2}-\d{5}$/.test(v)) return { short: v, full: null, ok: true };
  // Doesn't match either shape — keep raw in the short column, leave full
  // null so we never persist a malformed "full". ok:false drives the hint.
  return { short: v, full: null, ok: false };
}


/* ──────────────────────────────────────────────────────────────────────────
   NewCaseForm(prefill, onSuccess)  (Phase 4.2 — orphan-case create-new)

   Create a brand-new case from scratch, optionally pre-filled with a docket
   carried over from CaseAdoptDialog's create-new branch. Structural sibling of
   newContact's create path: it POSTs to the SAME known-good intake endpoint
   (/api/intake/case) rather than writing a parallel INSERT — that endpoint is
   the only path that correctly satisfies the cases table's ~45 mostly-NOT-NULL
   columns (via implicit defaults under non-strict sql_mode) and inserts the
   Primary case_relate row.

   prefill (all keys optional):
     case_number          string  → #ncf-num   (opaque, editable)
     case_number_full     string  → #ncf-full  (opaque, editable)
     primary_contact_id   number  → pre-select the ContactPicker
     primary_contact_name string  → display label for the pre-selected contact
     suppressOpen         bool    → if true, do NOT auto-open the new case file

   Docket values are displayed as-is. NewCaseForm does NOT re-split — the caller
   (CaseAdoptDialog) already applied splitDocket. case_number / case_number_full
   stay OPAQUE here too: no shape parsing, client or server.

   onSuccess(data) receives the raw /api/intake/case response
   ({ status, action:'created', id, case_relate }).

   Required to submit: a primary contact selected AND a non-empty case_type.
   Docket fields are both optional. On 409 (collision) → validation message,
   dialog stays open (no force path — collisions hard-block, matching the
   adopt dialog).

   Success/open behavior mirrors newContact: default opens the new case file
   via the resolved addFile, UNLESS prefill.suppressOpen is set.

   "+ New client" (the shell's plain Cases-tab call only): when the client
   isn't on file yet, hand off to newContact — the New Client dialog already
   creates contact + case (+ first appt) in one go — carrying the picker's
   search term (phone / email / name, same sniff as case.html's add-contact
   hand-off) and the chosen case type/subtype — refused while a docket is
   typed (nothing to carry it). Shown only with no contact,
   no docket and no onSuccess: newContact has no docket fields, and its
   onSuccess hands back a contact on its client path, not this dialog's case
   result — so those callers (contact.html, CaseAdoptDialog, courtReview)
   would lose something across the hand-off.
   ────────────────────────────────────────────────────────────────────────── */
function NewCaseForm(prefill = {}, onSuccess = null) {
  let picker = null;
  let selectedContactId = (prefill.primary_contact_id != null)
    ? prefill.primary_contact_id
    : null;
  const canNewClient = selectedContactId == null
    && !prefill.case_number && !prefill.case_number_full
    && typeof onSuccess !== 'function';

  // Type select is map-driven (fe-case_types via getCaseTypeMap). The 'Other'
  // free-text override is preserved: selecting 'Other' reveals an input that,
  // when non-empty, replaces case_type (types stay opaque free text). Subtype
  // select cascades from the chosen type; hidden when the type has none.
  const typeMap = getCaseTypeMap();
  const typeKeys = Object.keys(typeMap);
  const typeOptions = typeKeys
    .map((t, i) => `<option${i === 0 ? ' selected' : ''}>${escAttr(t)}</option>`)
    .join('');

  const prefName = prefill.primary_contact_name
    ? escAttr(prefill.primary_contact_name)
    : '';

  Swal.fire({
    title: 'Create new case',
    html: `
      <!-- a field label like its siblings (was a section heading) -->
      <div class="ncf-field"><label>Primary contact</label><div id="ncf-picker-mount"></div>
        ${canNewClient ? `<div class="cad-create-row"><button type="button" id="ncf-new-client" class="cad-create-btn">+ New client</button></div>` : ''}
      </div>
      <div id="ncf-dup-warn" style="display:none;margin:8px 0;padding:8px;border:1px solid var(--warn);background:var(--warn-soft);color:var(--warn);border-radius:6px;text-align:left;font-size:0.88em"></div>

      <div class="ncf-field">
        <label for="ncf-type">Case type</label>
        <select id="ncf-type">
          ${typeOptions}
        </select>
      </div>
      <div class="ncf-field" id="ncf-subtype-wrap" style="display:none;">
        <label for="ncf-subtype">Subtype</label>
        <select id="ncf-subtype"></select>
      </div>
      <div class="ncf-field">
        <input type="text" id="ncf-other-type" placeholder="Enter case type" style="display:none;">
      </div>
      <div class="ncf-field" id="ncf-channel-wrap" style="display:none;">
        <label for="ncf-channel">Channel</label>
        <select id="ncf-channel"></select>
      </div>

      <div class="ncf-section-label">Docket (optional)</div>
      <div class="ncf-docket-row">
        <div class="ncf-field">
          <label for="ncf-num">Case number</label>
          <input type="text" id="ncf-num" value="${escAttr(prefill.case_number || '')}">
        </div>
        <div class="ncf-field">
          <label for="ncf-full">Case number (full)</label>
          <input type="text" id="ncf-full" value="${escAttr(prefill.case_number_full || '')}">
        </div>
      </div>
    `,
    showCancelButton: true,
    showConfirmButton: true,
    confirmButtonText: 'Create case',
    cancelButtonText: 'Cancel',
    showCloseButton: true,
    showLoaderOnConfirm: true,
    customClass: { popup: 'yc-popup', htmlContainer: 'ncf-html' },
    allowOutsideClick: () => !Swal.isLoading(),

    didOpen: () => {
      const confirmBtn = Swal.getConfirmButton();
      ycLeadChannel.fill(E('ncf-channel-wrap'), E('ncf-channel'));
      // Enable confirm only once a contact is selected. If we have a prefill
      // contact, start enabled and seed the picker's input with the name.
      if (confirmBtn) confirmBtn.disabled = (selectedContactId == null);

      // Cascading subtype: repopulate from the map on every type change.
      // Blank first option = "no subtype" (subtype is always optional).
      // 'Other' additionally reveals the free-text type override.
      const syncNcfType = () => {
        const t = E('ncf-type').value;
        const subs = typeMap[t] || [];
        const subSel = E('ncf-subtype');
        subSel.innerHTML = `<option value="" selected>—</option>`
          + subs.map(s => `<option>${escAttr(s)}</option>`).join('');
        E('ncf-subtype-wrap').style.display = subs.length ? '' : 'none';
        E('ncf-other-type').style.display = (t === 'Other') ? '' : 'none';
        ncfCheckDupes();
      };

      /* Duplicate-open-case warning (2026-08 — merge prevention).
         The lead+filed duplicate pattern exists because a second case gets
         created beside a client's existing open case instead of the docket
         being adopted onto it. Non-blocking: warn with the list of the
         contact's non-Closed/Concluded cases of the SAME type so the user
         can bail out and use the adopt flow (or knowingly proceed —
         adversary proceedings etc. are legitimate second cases).
         Fires on contact select and on type change; results cached per
         contact so re-toggling type doesn't refetch. */
      let ncfDupeCache = { cid: null, cases: [] };
      async function ncfCheckDupes() {
        const warn = E('ncf-dup-warn');
        if (!warn) return;
        if (selectedContactId == null) { warn.style.display = 'none'; return; }
        try {
          if (ncfDupeCache.cid !== selectedContactId) {
            const r = await P.apiSend(`/api/contacts/${selectedContactId}/cases`, 'GET');
            ncfDupeCache = { cid: selectedContactId, cases: r.cases || [] };
          }
        } catch { warn.style.display = 'none'; return; }
        const typeRaw = E('ncf-type').value;
        const otherTxt = (E('ncf-other-type') && E('ncf-other-type').value || '').trim();
        const curType = (typeRaw === 'Other' && otherTxt) ? otherTxt : typeRaw;
        const open = ncfDupeCache.cases.filter(c =>
          c.case_type === curType && !['Closed', 'Concluded'].includes(c.case_stage));
        if (!open.length) { warn.style.display = 'none'; return; }
        const list = open.map(c => {
          const num = c.case_number_full || c.case_number || c.case_id;
          return `<b>${escAttr(num)}</b> (${escAttr(c.case_stage)})`;
        }).join(', ');
        const hasDocketInput =
          ((E('ncf-num') && E('ncf-num').value) || (E('ncf-full') && E('ncf-full').value) || '').trim() !== '';
        const docketlessOpen = open.some(c => !c.case_number && !c.case_number_full);
        warn.innerHTML =
          `&#9888; This contact already has ${open.length} open ${escAttr(curType)} `
          + `case${open.length > 1 ? 's' : ''}: ${list}.`
          + ((hasDocketInput && docketlessOpen)
              ? ' If this docket belongs to one of them, cancel and adopt the docket onto that case instead of creating a duplicate.'
              : ' Only continue if this is genuinely a new, separate case.');
        warn.style.display = '';
      }
      E('ncf-type').addEventListener('change', syncNcfType);
      syncNcfType();

      picker = ContactPicker(E('ncf-picker-mount'), {
        placeholder: 'Search contacts…',
        initialQuery: prefName && (selectedContactId == null) ? prefName : '',
        onSelect: (cid) => {
          selectedContactId = cid;
          if (confirmBtn) confirmBtn.disabled = false;
          ncfCheckDupes();
        },
      });

      // If a primary contact was pre-supplied, show its name in the input so
      // the user sees who's attached without re-searching. They can still type
      // to change it (which re-runs the search and re-selects on click).
      if (selectedContactId != null && prefName) {
        const inp = E('ncf-picker-mount') && E('ncf-picker-mount').querySelector('.cp-input');
        if (inp) inp.value = prefill.primary_contact_name;
      }

      // Client not on file → the New Client dialog (see header). Read the
      // search term and type BEFORE Swal.close(): willClose destroys the picker.
      const ncBtn = E('ncf-new-client');
      if (ncBtn) ncBtn.addEventListener('click', () => {
        // The New Client dialog has no docket fields — refuse rather than
        // drop one the user typed here.
        if (E('ncf-num').value.trim() || E('ncf-full').value.trim()) {
          Swal.showValidationMessage("A docket can't carry over to New client — clear it and add it on the case afterwards.");
          return;
        }
        const term   = picker ? picker.getQuery() : '';
        const digits = term.replace(/\D/g, '');
        const ncPrefill = {
          case_type:       E('ncf-type').value,
          case_other_type: (E('ncf-other-type').value || '').trim(),
          case_subtype:    E('ncf-subtype').value,
        };
        if (digits.length === 10)    ncPrefill.phone = digits;
        else if (term.includes('@')) ncPrefill.email = term;
        else if (term)               ncPrefill.name  = term;
        if (prefill.suppressOpen) ncPrefill.suppressOpen = true;
        Swal.close();
        newContact(ncPrefill);
      });
    },

    preConfirm: async () => {
      // Validate: a primary contact and a non-empty case_type.
      if (selectedContactId == null) {
        Swal.showValidationMessage('Pick a primary contact for the case.');
        return false;
      }
      const typeRaw = E('ncf-type').value;
      // 'Other' + non-empty free text = custom opaque type. Empty free text
      // falls back to the literal 'Other' (it's a real category now).
      const otherTxt = (E('ncf-other-type') && E('ncf-other-type').value || '').trim();
      const caseType = (typeRaw === 'Other' && otherTxt) ? otherTxt : typeRaw;
      if (!caseType) {
        Swal.showValidationMessage('Select a case type.');
        return false;
      }
      // Subtype select only carries a value when the chosen type has subtypes
      // (it's repopulated blank-first on every type change), so a stale value
      // can't leak across types.
      const caseSubtype = (E('ncf-subtype') && E('ncf-subtype').value || '').trim();

      // Docket fields — opaque, optional. Trim; empty → null (match intake's
      // empty→null handling). No shape parsing.
      const num  = (E('ncf-num')  && E('ncf-num').value  || '').trim();
      const full = (E('ncf-full') && E('ncf-full').value || '').trim();

      const body = {
        contact_id: selectedContactId,
        case_type:  caseType,
        // The subtype select was read but never SENT (pre-T8 bug): every case
        // created here landed with case_subtype NULL. Empty → omit, so a type
        // with no subtypes sends exactly what it used to.
        ...(caseSubtype ? { case_subtype: caseSubtype } : {}),
        case_number:      num  || null,
        case_number_full: full || null,
      };

      try {
        const data = await P.apiSend('/api/intake/case', 'POST', body);
        await ycLeadChannel.save(data && data.id, E('ncf-channel'));
        return { data };
      } catch (err) {
        // apiSend throws ApiError with err.status + err.body (parsed JSON).
        // 409 = docket collision → surface the server message, stay open.
        const msg = (err && err.body && err.body.message) || err.message || 'Failed to create case';
        Swal.showValidationMessage(msg);
        return false;
      }
    },

    willClose: () => {
      if (picker) picker.destroy();
    },

  }).then((result) => {
    if (!result.isConfirmed || !result.value) return; // cancelled / closed
    const { data } = result.value;

    Toast.fire({
      icon: data.status === 'success' ? 'success' : 'error',
      title: data.status === 'success' ? 'Case created' : 'Error',
      text: data.message,
    });

    if (data.status === 'success') {
      if (!prefill.suppressOpen) {
        const openFile = _resolveAddFile();
        if (openFile) openFile(data.id, 'case', data.id);
      }
      if (typeof onSuccess === 'function') onSuccess(data);
    }
  });
}


/* ──────────────────────────────────────────────────────────────────────────
   CaseAdoptDialog(value, onDone)  (Phase 4.1 — orphan-case adopt-existing)

   value = the orphan log_link_id (a docket string). Attaches that docket to
   an EXISTING case picked via CasePicker, by writing the case's
   case_number / case_number_full columns. Once written, listLog's JOIN
   (log_link = case_number OR = case_number_full) reattributes the orphan log
   rows automatically — no log-row UPDATE.

   Structural sibling of OrphanAdoptDialog. No force/overwrite path: collisions
   and "target already has a different docket" both hard-block (409 → stay open).

   Flow:
     1. splitDocket(value) → pre-fill two editable fields.
     2. SWAL: header + #cad-num / #cad-full inputs (+ soft hint if !ok),
        embedded CasePicker, impact-preview area, [Cancel] [Adopt].
        Adopt disabled until a case is picked.
     3. On pick / on field-edit (debounced) → fetch case-docket-preview with
        the CURRENT field values → render "N rows (DATE–DATE)".
     4. Adopt: PATCH /api/cases/:case_id/docket. 409 → validation message,
        stay open. Success → onDone({action:'adopted', case_id}).
   ────────────────────────────────────────────────────────────────────────── */
async function CaseAdoptDialog(value, onDone = null) {
  const parts = splitDocket(value);

  let selectedCase = null;   // { case_id, case }
  let picker = null;
  let previewTimer = null;
  let previewSeq = 0;        // guard against out-of-order preview responses

  const hintHtml = parts.ok
    ? ''
    : `<div class="cad-hint">Doesn't look like a standard docket — check the fields below.</div>`;

  // Build the params object for the preview/patch from the CURRENT field
  // values. Trim; omit empties entirely (URLSearchParams would otherwise
  // serialize null as the literal "null").
  function currentDocketVals() {
    const num  = (E('cad-num')  && E('cad-num').value  || '').trim();
    const full = (E('cad-full') && E('cad-full').value || '').trim();
    return { num, full };
  }

  function renderPreview(text, isCount) {
    const el = E('cad-preview');
    if (!el) return;
    el.textContent = '';
    if (!text) return;
    if (isCount) {
      // text is { count, range, caseLabel } — build with spans, no innerHTML.
      const strong = document.createElement('span');
      strong.className = 'cad-count';
      strong.textContent = String(text.count);
      el.appendChild(document.createTextNode('Adopting this will link '));
      el.appendChild(strong);
      el.appendChild(document.createTextNode(
        ` log row${text.count === 1 ? '' : 's'}` +
        (text.range ? ` (${text.range})` : '') +
        (text.caseLabel ? ` to ${text.caseLabel}.` : '.')
      ));
    } else {
      el.textContent = text;
    }
  }

  async function refreshPreview() {
    if (!selectedCase) return;
    const { num, full } = currentDocketVals();
    if (!num && !full) {
      renderPreview('Enter a case number to preview affected rows.', false);
      return;
    }
    const params = {};
    if (num)  params.case_number = num;
    if (full) params.case_number_full = full;

    const mySeq = ++previewSeq;
    try {
      const data = await P.apiSend('/api/log/case-docket-preview', 'GET', params);
      if (mySeq !== previewSeq) return; // stale
      const count = (data && Number(data.count)) || 0;
      const c = selectedCase.case || {};
      const caseLabel = c.case_number_full || c.case_number || c.case_id || 'the case';
      if (count === 0) {
        renderPreview('No log rows currently match these values (you can still adopt to pre-assign).', false);
      } else {
        const e = data.earliest_log_date, l = data.latest_log_date;
        const range = (e && l) ? (e === l ? e : `${e}–${l}`) : '';
        renderPreview({ count, range, caseLabel }, true);
      }
    } catch (err) {
      if (mySeq !== previewSeq) return;
      renderPreview('Preview unavailable.', false);
    }
  }

  function schedulePreview() {
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = setTimeout(refreshPreview, 300);
  }

  const result = await Swal.fire({
    title: 'Adopt case docket',
    html: `
      <div class="oad-header">
        <div class="oad-value">${escAttr(value)}</div>
      </div>
      ${hintHtml}
      <div class="cad-fields">
        <div class="cad-field">
          <label for="cad-num">Case number</label>
          <input type="text" id="cad-num" value="${escAttr(parts.short || '')}">
        </div>
        <div class="cad-field">
          <label for="cad-full">Case number (full)</label>
          <input type="text" id="cad-full" value="${escAttr(parts.full || '')}">
        </div>
      </div>
      <div class="cad-section-label">Find the case to attach this docket to</div>
      <div id="cad-picker-mount"></div>
      <div class="cad-create-row">
        <button type="button" id="cadCreateNew" class="cad-create-btn"><i class="fa-solid fa-folder-plus"></i>&nbsp;Create new case with this docket</button>
      </div>
      <div id="cad-preview" class="cad-preview"></div>
    `,
    showCancelButton: true,
    showConfirmButton: true,
    confirmButtonText: 'Adopt',
    cancelButtonText: 'Cancel',
    showCloseButton: true,
    customClass: { popup: 'yc-popup', htmlContainer: 'cad-html' },
    allowOutsideClick: true,

    didOpen: () => {
      const confirmBtn = Swal.getConfirmButton();
      if (confirmBtn) confirmBtn.disabled = true;

      picker = CasePicker(E('cad-picker-mount'), {
        placeholder: 'Search cases…',
        onSelect: (cid, row) => {
          selectedCase = { case_id: cid, case: row };
          if (confirmBtn) confirmBtn.disabled = false;
          refreshPreview();
        },
      });

      // Recompute preview when either docket field is edited (debounced).
      ['cad-num', 'cad-full'].forEach((id) => {
        const inp = E(id);
        if (inp) inp.addEventListener('input', schedulePreview);
      });

      // Create-new branch: close this dialog and hand off to NewCaseForm,
      // carrying the CURRENT field values (the user may have edited the
      // splitDocket pre-fill, or cleared one field for a partial docket).
      // The picked case (if any) is irrelevant here — create always makes a
      // NEW case — so we don't pass it. NewCaseForm opens the new case file on
      // success (default behavior); onDone re-renders the log so the
      // formerly-orphan rows now resolve to the new case.
      const createBtn = E('cadCreateNew');
      if (createBtn) {
        createBtn.addEventListener('click', () => {
          const { num, full } = currentDocketVals();
          if (previewTimer) clearTimeout(previewTimer);
          if (picker) picker.destroy();
          Swal.close();
          NewCaseForm(
            { case_number: num || null, case_number_full: full || null },
            (data) => {
              if (typeof onDone === 'function') {
                onDone({ action: 'created', case_id: data.id });
              }
            }
          );
        });
      }
    },

    preConfirm: async () => {
      const { num, full } = currentDocketVals();
      if (!num && !full) {
        Swal.showValidationMessage('Enter at least one of case number / full');
        return false;
      }
      if (!selectedCase) {
        Swal.showValidationMessage('Pick a case to attach this docket to.');
        return false;
      }
      const body = { case_number: num || null, case_number_full: full || null };
      try {
        await P.apiSend(`/api/cases/${encodeURIComponent(selectedCase.case_id)}/docket`, 'PATCH', body);
        return true;
      } catch (err) {
        // ApiError: err.status + err.body (parsed JSON). 409 → conflict/guard.
        const msg = (err && err.body && err.body.message) || err.message || 'Adopt failed';
        Swal.showValidationMessage(msg);
        return false;
      }
    },

    willClose: () => {
      if (previewTimer) clearTimeout(previewTimer);
      if (picker) picker.destroy();
    },
  });

  if (!result.isConfirmed) return;

  Toast.fire({ icon: 'success', title: 'Docket adopted' });
  if (typeof onDone === 'function') {
    onDone({ action: 'adopted', case_id: selectedCase.case_id });
  }
}


/* ──────────────────────────────────────────────────────────────────────────
   OrphanAdoptDialog(value, type, onDone, opts)

   type ∈ {'phone','email'}. Replaces the orphan-row "+ Add as new contact"
   affordance with an attach-or-create dialog. Also the comms hub's "add to
   client" (public/comms.html), which passes opts:
     opts.earliest  'YYYY-MM-DD' — another earliest sighting (the hub's first
                    readable mail with the address: a store-only mailbox logs
                    nothing). The start-date default is the EARLIER of it and
                    the log's own earliest row; anything not a date is ignored.
     opts.name      the display name the mail carried: the contact search
                    starts with it, and Create new prefills it.

   Flow:
     1. Parallel: contact-lookup (suggested matches) + orphan-earliest
        (default start date).
     2. SWAL with: formatted value + "Earliest seen" line, editable start-date
        input, suggested-match attach buttons, an embedded ContactPicker,
        a "Create new contact" button, and [Cancel] [Attach].
     3. Attach: POST /api/contact-{phones|emails} (force in query). On 409
        conflict → confirm force-transfer → retry with ?force=true.
        On 400 with body.same_contact (the chosen contact ALREADY holds the
        value as an active row, its start_date just doesn't reach the log) →
        offer to backdate that row's start_date to the chosen date via
        PATCH /api/contact-{phones|emails}/:id instead of stacking a
        duplicate row. If the existing row already covers the chosen date,
        nothing to write — the feed row was stale; re-render via onDone.
        On success → onDone({action:'attached', contact_id, force_used}).
     4. Create new: close, call newContact with the value + chosen start date
        prefilled, the value marked checked (newContact looks up only the
        others; it always creates with duplicate='duplicate').

   onDone is invoked ONLY on the attach success path. The create-new path
   delegates file-opening to newContact's own addFile call.
   ────────────────────────────────────────────────────────────────────────── */
async function OrphanAdoptDialog(value, type, onDone = null, opts = {}) {
  if (type !== 'phone' && type !== 'email') {
    console.error('OrphanAdoptDialog: invalid type', type);
    return;
  }
  const isPhone = type === 'phone';
  const displayValue = isPhone ? fmtPhone(value) : value;
  const lookupParam = isPhone ? { phone: value } : { email: value };

  // ── Fire the two reads in parallel (fail-soft on either) ──
  const [lookupRes, earliestRes] = await Promise.allSettled([
    P.apiSend('/api/contact-lookup', 'GET', lookupParam),
    P.apiSend('/api/log/orphan-earliest', 'GET', { type, value }),
  ]);

  const matches = (lookupRes.status === 'fulfilled' && lookupRes.value && Array.isArray(lookupRes.value.matches))
    ? lookupRes.value.matches
    : [];
  const logEarliest = (earliestRes.status === 'fulfilled' && earliestRes.value)
    ? (earliestRes.value.earliest_log_date || null)
    : null;
  const o = (opts && typeof opts === 'object') ? opts : {};
  const seenEarliest = /^\d{4}-\d{2}-\d{2}$/.test(String(o.earliest || '')) ? String(o.earliest) : null;
  // ISO dates sort as strings: the earlier of the two sightings.
  const earliest = [logEarliest, seenEarliest].filter(Boolean).sort()[0] || null;
  const knownName = typeof o.name === 'string' ? o.name.trim() : '';

  const today = new Date().toISOString().slice(0, 10);
  const defaultStart = earliest || today;

  // selected contact: { contact_id, contact_name } — set by suggested match
  // OR by the ContactPicker. The two are mutually exclusive.
  let selected = null;
  let picker = null;

  // Build suggested-matches HTML (only if ≥1)
  function matchSourceLabel(m) {
    const parts = [];
    if (m.matched_by_phone) parts.push(`phone: ${m.matched_by_phone.source}`);
    if (m.matched_by_email) parts.push(`email: ${m.matched_by_email.source}`);
    return parts.join(', ');
  }

  const matchesHtml = matches.length
    ? `<div class="oad-section-label">Suggested matches</div>` +
      matches.map((m) => `
        <div class="oad-match" data-cid="${m.contact_id}">
          <div>
            <div class="oad-match-name">${escAttr(m.contact_name || ('Contact ' + m.contact_id))}</div>
            <div class="oad-match-src">${escAttr(matchSourceLabel(m))}</div>
          </div>
          <button type="button" class="oad-attach-suggested" data-cid="${m.contact_id}"
                  data-cname="${escAttr(m.contact_name || ('Contact ' + m.contact_id))}">Attach</button>
        </div>`).join('')
    : '';

  const earliestHtml = earliest
    ? `<div class="yc-hint">Earliest seen ${earliest}</div>`
    : '';

  // A contact that holds the value NOW (a row read before someone attached
  // it): Create new takes it from them — createContact ends their row.
  const srcOf = (m) => isPhone ? m.matched_by_phone : m.matched_by_email;
  const holder = matches.find((m) => srcOf(m) && srcOf(m).source === 'child_active');
  const holderHtml = holder
    ? `<div class="yc-hint">Create new takes this ${type} from <b>${escAttr(holder.contact_name || ('Contact ' + holder.contact_id))}</b> — it ends on their record.</div>`
    : '';

  // Capture the chosen start date at confirm time. Set by preConfirm so the
  // post-dialog attach flow can read it after the modal closes.
  let chosenStartDate = defaultStart;

  const result = await Swal.fire({
    title: isPhone ? 'Attach phone to contact' : 'Attach email to contact',
    html: `
      <div class="oad-header">
        <div class="oad-value">${escAttr(displayValue)}</div>
        ${earliestHtml}
      </div>
      <div class="oad-startdate-row">
        <label for="oadStartDate">Start date on contact&nbsp;</label>
        <input type="date" id="oadStartDate" value="${defaultStart}">
      </div>
      <div id="oadMatches">${matchesHtml}</div>
      <div style="margin:0.5em 0;">
        <button type="button" id="oadCreateNew" class="oad-create-btn"><i class="fa-solid fa-user-plus"></i>&nbsp;Create new contact</button>
        ${holderHtml}
      </div>
      <div class="oad-section-label">Or search for another contact…</div>
      <div id="oadPicker"></div>
    `,
    showCancelButton: true,
    showConfirmButton: true,
    confirmButtonText: 'Attach',
    cancelButtonText: 'Cancel',
    showCloseButton: true,
    customClass: { popup: 'yc-popup', htmlContainer: 'oad-html' },

    didOpen: () => {
      const confirmBtn = Swal.getConfirmButton();
      if (confirmBtn) confirmBtn.disabled = true;

      function markSelected(cid) {
        document.querySelectorAll('#oadMatches .oad-match').forEach((el) => {
          el.classList.toggle('oad-selected', String(el.getAttribute('data-cid')) === String(cid));
        });
      }

      function setSelected(cid, cname) {
        selected = { contact_id: cid, contact_name: cname };
        if (confirmBtn) confirmBtn.disabled = false;
      }

      // Suggested-match attach buttons → set selection (mutually exclusive
      // with picker). Clicking immediately also confirms for one-click attach.
      document.querySelectorAll('.oad-attach-suggested').forEach((btn) => {
        btn.addEventListener('click', () => {
          const cid = parseInt(btn.getAttribute('data-cid'), 10);
          const cname = btn.getAttribute('data-cname');
          setSelected(cid, cname);
          markSelected(cid);
          Swal.clickConfirm();
        });
      });

      // ContactPicker → selecting clears suggested-match highlight and enables Attach
      picker = ContactPicker(E('oadPicker'), {
        placeholder: 'Search contacts…',
        initialQuery: knownName,
        onSelect: (cid, row) => {
          setSelected(cid, row.contact_name);
          markSelected(null);
        },
      });

      // Create-new button: close this dialog, hand off to newContact.
      // checked: newContact skips the lookup for this value — this dialog
      // already listed its matches, so it still creates a fresh contact —
      // and checks any other phone/email typed there (one an active holder
      // has would move to the new contact). onSuccess
      // bubbles a 'created' event up through onDone so the caller (the
      // shell) can re-render the log tab at its current page.
      E('oadCreateNew').addEventListener('click', () => {
        const chosenDate = (E('oadStartDate') && E('oadStartDate').value) || defaultStart;
        if (picker) picker.destroy();
        Swal.close();
        const prefill = { checked: isPhone ? { phone: value } : { email: value } };
        if (knownName) prefill.name = knownName;
        if (isPhone) { prefill.phone = value; prefill.phone_start_date = chosenDate; }
        else         { prefill.email = value; prefill.email_start_date = chosenDate; }
        newContact(prefill, () => {
          if (typeof onDone === 'function') onDone({ action: 'created' });
        });
      });
    },

    // No network here — capturing the start date and validating a selection
    // exists. The attach POST runs AFTER this modal closes, so the 409
    // force-confirm doesn't nest a second SWAL inside this one (nesting
    // tears down the single shared modal instance).
    preConfirm: () => {
      if (!selected) {
        Swal.showValidationMessage('Pick a contact to attach to, or Create new.');
        return false;
      }
      chosenStartDate = (E('oadStartDate') && E('oadStartDate').value) || defaultStart;
      return true;
    },

    // Dropdown is in-flow inside the popup now, so clicking it is an inside
    // click — outside-click dismissal is safe to allow again.
    allowOutsideClick: true,
  });

  if (picker) picker.destroy();

  // Dialog dismissed (cancel / close / create-new path which called Swal.close()
  // without confirming) → nothing to attach.
  if (!result.isConfirmed || !selected) return;

  // ── Attach flow (sequential, non-nested SWALs) ──
  const endpoint = isPhone ? '/api/contact-phones' : '/api/contact-emails';
  const body = { contact_id: selected.contact_id, start_date: chosenStartDate };
  if (isPhone) body.phone = value; else body.email = value;

  let forceUsed = false;
  try {
    await P.apiSend(endpoint, 'POST', body);
  } catch (err) {
    // apiSend throws ApiError with err.status + err.body (parsed JSON).
    // The dedicated routes surface the service's conflict descriptor as
    // response.conflict on a 409, and the same-contact marker as
    // response.same_contact on a 400.

    // ── Same-contact collision: the chosen contact already holds this
    // value as an active row — the only thing to fix is the window.
    // Offer to pull the row's start_date back to the chosen date.
    const sameContact = (err && err.body && err.body.same_contact) || null;
    if (sameContact) {
      const rowStart    = sameContact.start_date || null;
      const recipient   = selected.contact_name || ('contact ' + selected.contact_id);
      if (rowStart == null || rowStart <= chosenStartDate) {
        // The existing row already covers the chosen date — the orphan
        // row in the feed was stale. Nothing to write; re-render.
        Toast.fire({ icon: 'info', title: 'Already attached',
                     text: `${recipient} already holds this ${type} for that date.` });
        if (typeof onDone === 'function') {
          onDone({ action: 'attached', contact_id: selected.contact_id, force_used: false });
        }
        return;
      }
      const confirmBackdate = await Swal.fire({
        customClass: { popup: 'yc-popup' },
        title: 'Already on this contact',
        html: `<b>${escAttr(recipient)}</b> already has this ${isPhone ? 'phone' : 'email'}, ` +
              `starting <b>${escAttr(rowStart)}</b>.<br>` +
              `Move the start date back to <b>${escAttr(chosenStartDate)}</b>?`,
        icon: 'question',
        showCancelButton: true,
        confirmButtonText: 'Move start date',
        cancelButtonText: 'Cancel',
      });
      if (!confirmBackdate.isConfirmed) return;
      try {
        await P.apiSend(`${endpoint}/${sameContact.id}`, 'PATCH',
                        { start_date: chosenStartDate });
      } catch (err2) {
        // e.g. the overlap guard: a prior holder's window blocks the
        // backdate — the message names the boundary date to use.
        Toast.fire({ icon: 'error', title: 'Start-date update failed', text: err2.message || '' });
        return;
      }
      Toast.fire({ icon: 'success', title: 'Start date updated' });
      if (typeof onDone === 'function') {
        onDone({ action: 'attached', contact_id: selected.contact_id, force_used: false });
      }
      return;
    }

    const conflict = (err && err.body && err.body.conflict) || null;
    const isConflict = (err && err.status === 409) || !!conflict;
    if (!isConflict) {
      Toast.fire({ icon: 'error', title: 'Attach failed', text: err.message || '' });
      return;
    }

    const donorName = (conflict && conflict.contact_name) ? conflict.contact_name : 'another contact';
    const recipientName = selected.contact_name || ('contact ' + selected.contact_id);
    const confirmForce = await Swal.fire({
      customClass: { popup: 'yc-popup' },
      title: 'Already in use',
      html: `This ${isPhone ? 'phone' : 'email'} is active on <b>${escAttr(donorName)}</b>.<br>` +
            `Force-transfer it to <b>${escAttr(recipientName)}</b>? ` +
            `(Ends their ownership yesterday.)`,
      icon: 'warning',
      showCancelButton: true,
      confirmButtonText: 'Force-transfer',
      cancelButtonText: 'Back',
    });
    if (!confirmForce.isConfirmed) {
      // User backed out of the transfer — re-open the picker dialog so they
      // can choose a different contact or Create new.
      return OrphanAdoptDialog(value, type, onDone, opts);
    }
    try {
      await P.apiSend(endpoint + '?force=true', 'POST', body);
      forceUsed = true;
    } catch (err2) {
      Toast.fire({ icon: 'error', title: 'Force-transfer failed', text: err2.message || '' });
      return;
    }
  }

  Toast.fire({ icon: 'success', title: 'Attached' });
  if (typeof onDone === 'function') {
    onDone({ action: 'attached', contact_id: selected.contact_id, force_used: forceUsed });
  }
}


/* ── LogAboutDialog (About-link S3) ──────────────────────────────────────────
   Set / change / remove the SECONDARY "what it's about" attribution
   (log_about_type / log_about_id) on a log row. Backed by
   PUT /api/log/:id/about; never touches the primary identity link.

   Fetches the row fresh via GET /api/log/:id rather than trusting the feed's
   copy (showLogDetails precedent) — the badge may be stale if another tab
   changed the link.

   UI scope is deliberately case | contact only. The API accepts the full
   8-type enum; the other six are automation/API territory and get no picker.
   A pre-existing about of another type still displays in the "currently
   linked" line and can be removed or replaced here.

   SWAL single-instance rule (AssetPicker precedent): no nested Swal while
   open. Remove is a deny-button, writes happen in preConfirm/preDeny with
   Swal.showValidationMessage on failure, Toasts fire only after close.

   Sync: DELIBERATELY SILENT on the bus (review fix S3-1). An about-link
   write changes a LOG row, not a cases/contacts column — but every current
   `case:X` / `contact:X` yc_refetch subscriber refetches ENTITY data (full
   case GET, cases-list reload, Kanban reload), so an emit here would wake
   three unrelated surfaces to guaranteed no-ops while the one surface that
   did change (the log feed) has no subscription. The local feed refreshes
   via onDone. When log feeds grow a bus subscription, add the emit WITH the
   reader, not before it. */
async function LogAboutDialog(logId, onDone = null) {
  let entry;
  try {
    const r = await P.apiSend('/api/log/' + encodeURIComponent(logId), 'GET');
    entry = (r && (r.data || r.entry)) || null;
  } catch (err) {
    Toast.fire({ icon: 'error', title: 'Could not load log row', text: err.message });
    return;
  }
  if (!entry) { Toast.fire({ icon: 'error', title: 'Log row not found' }); return; }

  const cur = entry.log_about_type
    ? { type: String(entry.log_about_type), id: String(entry.log_about_id) }
    : null;

  let picker = null;      // active Case/Contact picker instance
  let sel    = null;      // { type, id, label } — the user's pick

  function setChosen() {
    const el = E('lab-chosen');
    if (!el) return;
    el.textContent = sel ? ('Selected: ' + sel.label) : '';
  }

  function mountPicker(kind) {
    const host = E('lab-picker');
    if (!host) return;
    if (picker && typeof picker.destroy === 'function') picker.destroy();
    sel = null;
    setChosen();
    if (kind === 'contact') {
      picker = ContactPicker(host, {
        placeholder: 'Search contacts\u2026',
        onSelect: (id, row) => {
          sel = { type: 'contact', id: String(id),
                  label: (row && row.contact_name) || ('Contact ' + id) };
          setChosen();
        }
      });
    } else {
      picker = CasePicker(host, {
        placeholder: 'Search cases\u2026',
        onSelect: (id, row) => {
          const r = row || {};
          sel = { type: 'case', id: String(id),
                  label: r.case_number_full || r.case_number || String(id) };
          setChosen();
        }
      });
    }
    if (typeof picker.focus === 'function') picker.focus();
  }

  const result = await Swal.fire({
    customClass: { popup: 'yc-popup', htmlContainer: 'lab-html' },
    title: 'Link log entry',
    html: `
      <div style="text-align:left">
        <div id="lab-current" class="lab-current"></div>
        <div class="lab-kind-row">
          <label><input type="radio" name="lab-kind" value="case" checked> Case</label>
          <label><input type="radio" name="lab-kind" value="contact"> Contact</label>
        </div>
        <div id="lab-picker"></div>
        <div id="lab-chosen" class="lab-chosen"></div>
      </div>
    `,
    showCancelButton: true,
    showDenyButton: !!cur,
    confirmButtonText: 'Link',
    denyButtonText: 'Remove link',
    cancelButtonText: 'Cancel',
    focusConfirm: false,
    didOpen: () => {
      // "Currently linked" line — textContent only; the label can carry an
      // attacker-supplied about_id (set via raw API).
      if (cur) {
        const el = E('lab-current');
        let label;
        if (cur.type === 'case') {
          label = 'case ' + (entry.about_case_number || cur.id);
        } else if (cur.type === 'contact') {
          label = 'contact ' + (entry.about_contact_name || cur.id);
        } else {
          label = cur.type + ' ' + cur.id;
        }
        el.textContent = 'Currently linked to ' + label + '.';
      }
      document.querySelectorAll('input[name="lab-kind"]').forEach((r) => {
        r.addEventListener('change', () => mountPicker(r.value));
      });
      mountPicker('case');
    },
    preConfirm: async () => {
      if (!sel) { Swal.showValidationMessage('Pick a case or contact first'); return false; }
      try {
        await P.apiSend('/api/log/' + encodeURIComponent(logId) + '/about', 'PUT',
                        { about_type: sel.type, about_id: sel.id });
        return { action: 'set' };
      } catch (err) {
        Swal.showValidationMessage('Link failed: ' + err.message);
        return false;
      }
    },
    preDeny: async () => {
      try {
        await P.apiSend('/api/log/' + encodeURIComponent(logId) + '/about', 'PUT',
                        { about_type: 'none' });
        return { action: 'removed' };
      } catch (err) {
        Swal.showValidationMessage('Remove failed: ' + err.message);
        return false;
      }
    },
  });

  if (picker && typeof picker.destroy === 'function') picker.destroy();

  if (result.isConfirmed && result.value) {
    Toast.fire({ icon: 'success', title: 'Linked' });
    if (onDone) onDone();
  } else if (result.isDenied && result.value) {
    Toast.fire({ icon: 'success', title: 'Link removed' });
    if (onDone) onDone();
  }
}
