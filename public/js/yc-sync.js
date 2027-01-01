/* public/js/yc-sync.js — the YisraCase sync bus (Slice 1)
 *
 * Cross-frame + cross-browser-tab data consistency. One announcement channel:
 * a writer says "case AAAA's case_stage is now Filed", and every frame in
 * every tab that cares updates itself. No hub, no fanout, no hop counter —
 * BroadcastChannel is same-origin broadcast by construction and reaches every
 * frame at any depth AND every other browser tab of this app.
 *
 * Design: ref/YISRACASE_STORE_AND_BUS_DESIGN_V2.md
 *
 * ── THE ONE RULE (design §3.6) ──────────────────────────────────────────────
 *
 *   A HANDLER TRIGGERED BY A BUS MESSAGE MUST NEVER EMIT.
 *
 * This is load-bearing, and it is the only thing standing between this file
 * and an infinite loop. It holds today because every write path is a USER
 * gesture and every bus handler is a programmatic paint:
 *
 *   · bindValue sets `.value` in script → no `change` event fires → no PATCH
 *     → no response → no sniff → no emit.
 *   · YCForm.refresh() populates; it never saves.
 *   · checklistView's subscriber writes cl.body and repaints; it never calls
 *     saveBody().
 *
 * If you add a subscriber, it may read, merge, and paint. It may NOT call an
 * API writer, dispatch a synthetic `change`, or call YC.emit. Keep it that
 * way.
 *
 * ── What rides the bus ───────────────────────────────────────────────────────
 *
 * VALUES, not invalidations (§3.1): `{field: newValue}`. A subscriber never
 * has to re-fetch to find out what changed. Emits are idempotent — the same
 * message delivered twice is a no-op, which is why duplicate coverage (a
 * writer that both auto-sniffs and emits explicitly) is free.
 *
 * SCALARS only. Aggregate arrays (a contact's phones/emails/addresses) do NOT
 * ride the bus; they refresh through the existing `form-saved` path.
 *
 * ── RESERVED FIELD: `yc_refetch` (design §3.1 amendment, v2.2 + v2.3) ───────
 *
 * `yc_refetch` CARRIES NO VALUE. It means "refetch this entity". On an
 * otherwise values-only bus it exists for changes whose values the sniff
 * cannot honestly recover. There are now two such shapes:
 *
 *   1. THE CHANGE IS AN ABSENCE (v2.2). The cross-contact transfer, on two
 *      endpoints: `PATCH /api/contacts/:id?force=true` (the contact-form save)
 *      and `POST /api/contact-{phones,emails}?force=true` (the revive flow).
 *      Both move a phone/email row OFF a donor contact; nothing about the
 *      donor has a new `{column: value}` — a child row simply left. One
 *      message per unique donor.
 *
 *   2. THE RESPONSE DOES NOT CARRY THE VALUES (v2.3, appts + events). Every
 *      appt/event write endpoint is a marker for this reason — see the
 *      appt/event matcher comments below for the per-endpoint detail.
 *
 *   3. THE CHANGE IS NOT A SET OF COLUMNS AT ALL (v2.4). The case merge moves
 *      every child record of one case onto another and deletes the source; the
 *      intake endpoints bring a whole row into existence. Neither has a
 *      `{column: value}` form worth carrying — see those matchers below.
 *
 * A handler receiving it MUST NOT merge it into entity state — it is not a
 * column. Answer it with a refetch and return.
 *
 * ── RESERVED FIELD: `yc_pipeline` (bus audit, Oct 2026) ─────────────────────
 *
 * The narrow sibling: "this case's DERIVED pipeline state changed; its cases
 * columns did not." Emitted by the requirement-override matcher — an override
 * flips a Steps-panel status that lives in case_requirement_overrides, so
 * there is no column diff to carry and a full `yc_refetch` would buy a case
 * GET for a row that did not change. case.html answers it with loadPipeline()
 * alone (same echo fence and visibility parking as the advance signature).
 * Same non-column rule: never merged into entity state.
 *
 * ── Addresses ───────────────────────────────────────────────────────────────
 *
 *   'case:AAAAAAAA'  'contact:1001'  'appt:55'  'event:12'
 *   'setting:fe-case_types'   ← Slice 2: an app_settings row, not an entity
 *   'document:412'            ← Documents S3: one `documents` row
 *   'doclink:case:AAAAAAAA'   ← Documents S3: the SET of documents on a target
 *   'checklist:case:AAAAAAAA' ← A10: the SET of notes & lists on a record
 *                               (the doclink split again — see its matchers)
 *   'form:case:AAAAAAAA'      ← A12: a record's form rows (drafts,
 *                               submissions, adopted submissions) — a
 *                               refetch marker
 *   'relations:contact:1001'  ← a contact's relation set (both ends of a
 *                               contact_relations row) — a refetch marker
 *   'roles:contact:1001'      ← a contact's role rows — a refetch marker
 *   'task:12' 'triggerrule:5' 'bookingview:3' 'availhours:8' 'availblock:2'
 *   'closeddays:firm'         ← rows behind a list page: refetch markers, read
 *                               through YC.refetchOn
 *   'phone:6:3135550001'      ← T3: one phone line's conversation with one number
 *                               (the only event is a tag marker)
 *
 * Subscribe to a specific entity, or to `'case:*'` for every case (the Cases
 * tab's "something, somewhere, changed" subscription). The wildcard is a
 * PREFIX match on the type, so 'case:*' never matches 'contact:1'.
 *
 * `appt:*` / `event:*` carry TWO kinds of traffic and a reader must cope with
 * both: `{yc_refetch:1}` markers from the sniff (every write endpoint), and
 * real note values from checklistView's explicit emit (`{appt_note: '…'}` /
 * `{event_note: '…'}`, the only writer that knows what it wrote). EVERY
 * CURRENT READER IS A QUERY VIEW — a case's appt table, the shell's Appts tab,
 * the calendar — so the correct handling of ANY message on these addresses is
 * "refetch", never "parse the fields". Wildcard readers must not branch on
 * field names. A future entity-scoped reader (one open appointment) may read
 * the note value; nothing does today.
 *
 * `setting:<key>` carries ONE field, `value` — the raw stored string, exactly
 * as app_settings holds it (JSON-stringified for structured settings).
 * Consumers parse; the bus does not. See applyFeSetting in scripts.js, which
 * mirrors /api/firm-data's fe-* semantics for the frontend settings map.
 *
 * ── TWO DOCUMENT TYPES, AND THE SPLIT IS THE POINT (Documents S3) ──────────
 *
 * `document:<id>` is a `documents` ROW: its title, doc_type, tags, status, or
 * a freshly-minted shared_link. Real values — the PATCH and /share responses
 * both carry the written value — so a view holding that row merges and
 * repaints with NO fetch at all.
 *
 * `doclink:<link_type>:<link_id>` is a TARGET'S LINK SET: "which documents
 * hang off case AAAA". Linking a document to a case writes a `document_links`
 * row and does not touch `documents` at all, so announcing it as a change to
 * the document would be a lie, and announcing it as `case:AAAA` would cost
 * every open case file a full-payload refetch for a table it does not read.
 * The address names the thing that actually changed. `{yc_refetch:1}`, because
 * a link set has no `{column: value}` form.
 *
 * The practical consequence, and the reason this is worth two types: the
 * GLOBAL documents page subscribes to `document:*` only, so a link change
 * anywhere costs it nothing; a case's Documents widget also subscribes to its
 * own exact `doclink:case:AAAA` and refetches on that alone.
 *
 * The type wildcard is a prefix match on everything before the FIRST colon, so
 * `doclink:*` matches `doclink:case:AAAA` and `document:*` never does.
 *
 * ── WHAT THE SNIFF CANNOT SEE (the carve-out list, v2.5) ────────────────────
 *
 * `_sniff` is called from ONE place: the success-return point of index.html's
 * `apiSend`. Three paths reach the server without passing it, and all three are
 * silent with no error anywhere:
 *
 *   1. `apiSend`'s 204 return          — above the hook (see the comment there)
 *   2. `apiSend`'s responseType fork   — 'blob' / 'text' / 'response', likewise
 *   3. EXTERNAL-MODE YCForm            — `YCForm._api` (public/js/yc-forms.js
 *      :2021) forks on `config.external` and issues a bare
 *      `fetch(config.baseUrl + url)`, never touching `apiSend` at all. Public
 *      form submissions therefore announce nothing. Correct today (an external
 *      submission writes `form_submissions`, not case/contact scalars, and no
 *      external frame subscribes anyway — design §6), but it is a THIRD
 *      sniff-blind transport, not a variant of the first two: widening the
 *      hook inside apiSend would not reach it.
 *
 * Plus the standing one: SERVER-SIDE writers (workflows, court pipeline,
 * sequences, Cloud Tasks) never involve a browser. That is Slice 4's whole job.
 */
(function () {
  'use strict';

  // Idempotent on double-load: two <script> tags, or a page that loads this
  // and is then re-entered, must not blow away live subscriptions.
  if (window.YC) return;

  var CHANNEL = 'yc-sync';
  var LOG_MAX = 50;
  var REFETCH_MS = 250;          // YC.refetchOn: quiet time before a list is read again
  var REFETCH_RETRY_MS = 1000;   // …and how often a hidden or busy one is asked again

  /* addr -> field -> [handlers]. '*' is a legitimate key in the field map;
     'case:*' is a legitimate key in the addr map. Both are resolved at
     dispatch time, never at subscribe time. */
  var subs = Object.create(null);

  var bc = null;
  var warnedNoBc = false;

  /* ── AUTO-EMIT CIRCUIT BREAKER (Slice 3c) ──────────────────────────────────
     A rate limit on the SNIFF path only. `YC.emit` is exempt: those call sites
     are hand-placed and auditable (there is one, checklistView.saveBody).
     The auto path is not auditable the same way, and here is the specific
     reason it needs a floor rather than a review:

       A form's per-form `code` hook lives in the DATABASE, not the repo. Those
       hooks run inside `form.refresh()`, which runs inside a bus-triggered form
       push — so a hook that WRITES is a handler that emits, one indirection
       away from §3.6, and no amount of reading public/ can prove none does.
       An idempotent hook-write self-terminates (the second identical PATCH
       diffs empty and `emit` drops it). A value-varying one — a timestamp, a
       counter, a re-derive that never settles — would not.

     The breaker caps that, and any future loop of any shape, generically. It is
     preferred over the obvious alternative (a suppress-the-sniff flag held
     around each push window) because a flag cannot tell a loop from a
     legitimate cross-frame write that happens to land inside the window, and
     would swallow the second kind to stop the first. This never does: under the
     threshold it is invisible, and over it the only thing lost is the tail of a
     burst that was already pathological.

     Tuned well above human speed and well below a runaway: eight auto-emits to
     ONE address inside four seconds. A rapid human editing one case does not
     reach it (each field is one emit and a save takes a second); a loop reaches
     it in a few hundred milliseconds. Per-ADDRESS, so a genuine burst across
     many rows (a bulk action announcing fifty different cases) is unaffected. */
  var BREAKER_MAX_EMITS = 8;
  var BREAKER_WINDOW_MS = 4000;
  var breakerHits   = Object.create(null);   // addr -> [timestamp, …] in window
  var breakerWarned = Object.create(null);   // addr -> true while tripped

  /**
   * Should this AUTO emit be allowed through?
   *
   * @param   {string} addr
   * @returns {boolean} false → drop it (and warn, once per addr per window)
   */
  function breakerAllows(addr) {
    var now = Date.now();
    var hits = breakerHits[addr];
    if (!hits) hits = breakerHits[addr] = [];

    // Prune the window. Timestamps are pushed in order, so a shift-from-front
    // walk is enough.
    while (hits.length && (now - hits[0]) > BREAKER_WINDOW_MS) hits.shift();
    // Window fully expired → the address is forgiven, and a later trip warns
    // again rather than staying silent forever.
    if (!hits.length) delete breakerWarned[addr];

    if (hits.length >= BREAKER_MAX_EMITS) {
      if (!breakerWarned[addr]) {
        breakerWarned[addr] = true;
        console.warn('[yc-sync] auto-emit rate limit hit for ' + addr +
                     ' (>' + BREAKER_MAX_EMITS + ' in ' + BREAKER_WINDOW_MS +
                     'ms) — dropping further sniffed emits to this address. ' +
                     'Something is probably writing in a loop.');
      }
      return false;
    }

    hits.push(now);
    return true;
  }

  /**
   * The sniff's emit. Identical to `YC.emit` except that it is rate-limited.
   *
   * The empty-fields check is done HERE, before the breaker sees the address,
   * so a matcher that keeps announcing nothing cannot spend the budget that a
   * real message would need. (`emit` drops empties too — this is the same
   * guard, moved earlier, not a second one.)
   */
  function autoEmit(addr, changes, origin) {
    if (!addr) return;
    var fields = normalize(changes);
    if (!Object.keys(fields).length) return;
    if (!breakerAllows(String(addr))) return;
    YC.emit(addr, fields, origin);
  }

  /**
   * Normalize a changes object to `{field: newValue}`.
   *
   * Two input shapes are accepted, deliberately:
   *   · the API diff shape `{field: {from, to}}` — what caseService and
   *     contactService put in `data.changes`
   *   · a plain `{field: value}` — what an explicit emit sends, and what the
   *     new advance/docket `changes` keys carry
   *
   * A `{from, to}` object is recognised by having a `to` key, not by having
   * exactly two keys: `{from, to}` is the shape those services build, and a
   * legitimate scalar column value is never an object.
   */
  function normalize(changes) {
    var out = {};
    if (!changes || typeof changes !== 'object') return out;
    for (var k in changes) {
      if (!Object.prototype.hasOwnProperty.call(changes, k)) continue;
      var v = changes[k];
      if (v && typeof v === 'object' && !Array.isArray(v) &&
          Object.prototype.hasOwnProperty.call(v, 'to')) {
        out[k] = v.to;
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  /** 'case:AAAA' -> 'case'. Everything before the FIRST colon. */
  function typeOf(addr) {
    var s = String(addr || '');
    var i = s.indexOf(':');
    return i === -1 ? s : s.slice(0, i);
  }

  /* Which subscription keys a concrete address should be delivered to: the
     address itself, and its type wildcard. */
  function addrKeysFor(addr) {
    return [String(addr), typeOf(addr) + ':*'];
  }

  function dispatch(msg) {
    if (!msg || !msg.addr || !msg.fields) return;

    // Ring buffer — the traceability answer. `origin` says who wrote it.
    YC._log.push(msg);
    if (YC._log.length > LOG_MAX) YC._log.shift();

    var keys = addrKeysFor(msg.addr);
    for (var i = 0; i < keys.length; i++) {
      var byField = subs[keys[i]];
      if (!byField) continue;

      // A '*' subscriber gets the whole fields object once; a field
      // subscriber gets it only if its field is present.
      var buckets = [];
      if (byField['*']) buckets.push(byField['*']);
      for (var f in msg.fields) {
        if (!Object.prototype.hasOwnProperty.call(msg.fields, f)) continue;
        if (byField[f]) buckets.push(byField[f]);
      }

      for (var b = 0; b < buckets.length; b++) {
        // Copy: a handler that unsubscribes itself must not shift the array
        // out from under this loop.
        var list = buckets[b].slice();
        for (var h = 0; h < list.length; h++) {
          try {
            list[h](msg.fields, msg);
          } catch (err) {
            // One bad subscriber must never cost the others their message.
            console.warn('[yc-sync] handler failed for ' + msg.addr + ':', err);
          }
        }
      }
    }
  }

  function openChannel() {
    try {
      bc = new BroadcastChannel(CHANNEL);
      bc.onmessage = function (e) {
        // BC skips the sender's own context, so anything arriving here is
        // from another frame or another browser tab.
        try { dispatch(e && e.data); } catch (err) {
          console.warn('[yc-sync] dispatch failed:', err);
        }
      };
    } catch (err) {
      bc = null;
      if (!warnedNoBc) {
        warnedNoBc = true;
        console.warn('[yc-sync] BroadcastChannel unavailable — ' +
                     'this frame will only see its own emits.', err);
      }
    }
  }

  var YC = {
    _log: [],

    /**
     * Announce a change.
     *
     * @param {string} addr    'case:AAAA' | 'contact:1001' | 'appt:5' | 'event:9'
     * @param {object} changes {field:{from,to}} or {field: value}
     * @param {string} origin  trace string, e.g. 'checklistView:saveBody'
     */
    emit: function (addr, changes, origin) {
      if (!addr) return;
      var fields = normalize(changes);
      /* Nothing changed → nothing to say. This is the guard that keeps a no-op
         PATCH (same value written twice) off the bus entirely.

         IT ALSO SWALLOWS A NARROW CLASS OF REAL WRITES, and that is worth
         knowing rather than rediscovering: `changes` is built by
         domainEvents.buildChanges, which compares through `_diffNorm` —
         and `_diffNorm` TRIMS. Saving `"Filed "` over `"Filed"` writes the
         database and produces an empty diff, so the bus says nothing and a
         second frame keeps showing the untrimmed value until it reloads.
         Whitespace-only edits, in other words. Left alone deliberately: the
         normalization is the producer's, it is right for the trigger system it
         was written for, and a whitespace-only difference is not a difference
         anyone is looking at. Fix it at `_diffNorm` if it ever matters, never
         by loosening this guard. */
      if (!Object.keys(fields).length) return;

      var msg = {
        addr:   String(addr),
        fields: fields,
        origin: origin || null,
        ts:     Date.now(),
      };

      // Local first, then the wire. Local dispatch is what keeps the WRITING
      // frame's own state current (BC deliberately skips the sender).
      dispatch(msg);
      if (bc) {
        try { bc.postMessage(msg); }
        catch (err) { console.warn('[yc-sync] postMessage failed:', err); }
      }
    },

    /**
     * Subscribe.
     *
     * @param {string}   addr   'case:AAAA', or 'case:*' for every case
     * @param {string}   field  a column name, or '*' for any
     * @param {function} fn     (fields, msg) => void — MUST NOT EMIT (§3.6)
     * @returns {function} unsubscribe
     */
    on: function (addr, field, fn) {
      if (typeof fn !== 'function') return function () {};
      var a = String(addr);
      var f = String(field || '*');
      var byField = subs[a] || (subs[a] = Object.create(null));
      var list = byField[f] || (byField[f] = []);
      list.push(fn);

      var done = false;
      return function unsubscribe() {
        if (done) return;
        done = true;
        var i = list.indexOf(fn);
        if (i !== -1) list.splice(i, 1);
      };
    },

    /**
     * Bind one field to one input element.
     *
     * THE DIRTY GUARD is the whole point: a bus message must never eat what
     * the user is in the middle of typing. Two fences —
     *   · the element is focused (they are in it right now)
     *   · data-yc-dirty="1" (they typed and have not saved; binding sites set
     *     this on input and clear it on a successful save)
     *
     * Sets `.value` programmatically, which fires no `change` event — that is
     * what makes this safe under §3.6.
     *
     * NOT for YCForm-managed fields: those refresh through YCForm.refresh(),
     * which carries its own dirty and typing fences.
     */
    bindValue: function (addr, field, el) {
      if (!el) return function () {};
      return YC.on(addr, field, function (fields) {
        if (!Object.prototype.hasOwnProperty.call(fields, field)) return;
        if (el === document.activeElement) return;
        if (el.dataset && el.dataset.ycDirty === '1') return;
        var v = fields[field];
        el.value = v == null ? '' : v;
      });
    },

    /**
     * Keep a LIST current: call `reload` after any message on `addrs`.
     *
     * A message marks the list stale; the reload runs REFETCH_MS after the last
     * one. It waits (asking again every REFETCH_RETRY_MS) while the page is
     * off screen or `opts.busy()` is true, and a message that lands during a
     * reload brings another: nothing is dropped, so a card that writes eight
     * rows in a row ends on the eighth. There is no echo fence, by choice — a
     * page's own write costs it one more GET of its list.
     *
     * `reload` is a GET. It MUST NOT write or emit (§3.6).
     *
     * @param {string[]} addrs        e.g. ['task:*']
     * @param {function} reload       () => void | Promise
     * @param {{busy?: function}} [opts]
     */
    refetchOn: function (addrs, reload, opts) {
      var busy = opts && opts.busy;
      var stale = false, running = false, timer = null;

      function onScreen() {
        if (document.hidden) return false;
        var fe = null;
        try { fe = window.frameElement; } catch (_) { /* cross-origin parent */ }
        return !fe || fe.getBoundingClientRect().width > 0;
      }
      function arm(ms) { clearTimeout(timer); timer = setTimeout(flush, ms); }
      function flush() {
        if (!stale || running) return;
        if (!onScreen() || (busy && busy())) { arm(REFETCH_RETRY_MS); return; }
        stale = false;
        running = true;
        Promise.resolve().then(reload).catch(function (err) {
          console.warn('[yc-sync] list reload failed:', err);
        }).then(function () {
          running = false;
          if (stale) arm(REFETCH_MS);
        });
      }
      addrs.forEach(function (addr) {
        YC.on(addr, '*', function () {
          stale = true;
          if (!running) arm(REFETCH_MS);
        });
      });
    },

    /**
     * Shell-only hook, called from index.html's apiSend at the success-return
     * point. Turns "an API call just succeeded" into an emit, with no work at
     * the writer.
     *
     * This is why the forget-to-emit bug class does not exist: every frame's
     * API traffic funnels through the shell's single apiSend (iframes alias
     * it, deep frames call window.top.apiSend), so ONE hook covers every
     * current and future writer of these five endpoints.
     *
     * ── GETTER CONTRACT v2 (Slice 2b) ────────────────────────────────────
     *
     * A matcher's getter is called `(responseBody, urlCapture)` and may return
     * EITHER of two shapes:
     *
     *   · a FIELDS OBJECT — `{field: value}` or the API `{field:{from,to}}`
     *     diff. One emit, to `${type}:${urlCapture}`. This is the original
     *     contract and every pre-2b getter still uses it.
     *
     *   · an ARRAY of `{addr, fields}` — one emit per entry, each carrying the
     *     same `auto:` origin. The address comes from the ENTRY, which is what
     *     lets one response announce (a) more than one entity and (b) an
     *     entity the URL never named. Two things need that: the transfer
     *     donor (a second contact, absent from the URL) and the app-settings
     *     CREATE route (no `/:key` segment at all — the key is in the body).
     *
     * An empty array emits nothing; an entry whose fields normalize to empty
     * is skipped by `emit` itself. Idempotence and `_log` are per-emit and
     * unchanged — each entry is an independent message.
     *
     * @param {string} method    'PATCH' | 'POST' | 'PUT' | …
     * @param {string} endpoint  the path as passed to apiSend
     * @param {*}      body      the parsed response body
     */
    _sniff: function (method, endpoint, body) {
      var m = String(method || '').toUpperCase();
      /* PUT admitted for Slice 2 (app-settings is a PUT route). DELETE admitted
         for Slice 3c, and that was a DELIBERATE ACT, not a loosening:
         `DELETE /api/cases/:id/contacts/:contactId` is the app's first sniffed
         write that is a delete, and the Slice-3 test that pinned "DELETE
         reaches no matcher" said in as many words that the GATE, not the
         matcher, would be the thing to change. This is that change.

         The gate is still a gate — GET and HEAD never reach a matcher, which is
         what makes §3.6 structural: every subscriber answers with a GET, and a
         GET can never announce. Below the gate, EVERY matcher now names its own
         verbs (the 4th element), so admitting a verb here can no longer widen
         anything by accident: a matcher opts in or it does not run. */
      if (m !== 'PATCH' && m !== 'POST' && m !== 'PUT' && m !== 'DELETE') return;

      // STRIP THE QUERY STRING before matching. The 409 cross-contact
      // transfer retries as `PATCH /api/contacts/:id?force=true`
      // (contact-form.html:696, :1399) — the save most likely to have just
      // moved data between two contacts is exactly the one a bare regex
      // would miss.
      var path = String(endpoint || '').split('?')[0];

      for (var i = 0; i < MATCHERS.length; i++) {
        var hit = MATCHERS[i][0].exec(path);
        if (!hit) continue;                       // first match wins, and ends the scan
        // Optional 4th element: the methods THIS endpoint actually accepts.
        // Absent = the global gate above is the whole rule (the original four,
        // which are PATCH/POST endpoints and have no other verb).
        var methods = MATCHERS[i][3];
        /* CONTINUE, NOT RETURN (Slice 3c). A matcher that matches the PATH but
           rejects the VERB is not an answer — it is a matcher that does not
           apply, and the scan should carry on to one that might. Live since
           the draft DELETE matcher (yc-sync matchers slice) shares
           /api/forms/draft with the draft POST matcher: without the continue,
           the POST entry would eat every DELETE on that path. */
        if (methods && methods.indexOf(m) === -1) continue;
        var type = MATCHERS[i][1];
        // hit[1] is `undefined` for a capture-less matcher (POST /api/app-settings).
        // Such a matcher MUST return the array shape and supply its own addrs.
        var id = hit[1];
        var origin = 'auto:' + m + ' ' + endpoint;

        var out = null;
        try { out = MATCHERS[i][2](body, id); } catch (_) { out = null; }
        if (!out || typeof out !== 'object') return;

        if (Array.isArray(out)) {
          for (var e = 0; e < out.length; e++) {
            var ent = out[e];
            if (!ent || typeof ent !== 'object' || !ent.addr) continue;
            // autoEmit drops a message whose fields normalize to empty, so the
            // per-entry empty check is that same guard, not a second one.
            autoEmit(ent.addr, ent.fields, origin);
          }
          return;
        }

        if (!Object.keys(out).length) return;
        autoEmit(type + ':' + id, out, origin);
        return;
      }
    },
  };

  /* Endpoint -> (type, where the diff lives in the response, methods).
     Order matters only in that the bare `/api/cases/:id` pattern is anchored
     ($), so it cannot swallow /docket, /pipeline/advance or /contacts.

     THE 4th ELEMENT IS NOW MANDATORY IN PRACTICE (Slice 3c). The four Slice-1
     matchers used to omit it and lean on the global method gate — which was
     fine while that gate was PATCH/POST/PUT, and stopped being fine the moment
     the gate had to admit DELETE for the case_relate matcher below. An omitted
     list means "whatever the gate allows", which is a coupling that turns every
     future gate widening into a silent widening of these four. Verified against
     the routes 2026-08-24: `PATCH /api/cases/:id` (api.cases.js:86),
     `PATCH /api/contacts/:id` (api.contacts.js:135),
     `PATCH /api/cases/:id/docket` (api.cases.js:169),
     `POST /api/cases/:id/pipeline/advance` (api.pipeline.js:57),
     `POST /api/cases/:id/pipeline/move` (api.pipeline.js) — no other verb
     exists on any of them (GET aside, which the gate drops). */
  var MATCHERS = [
    [/^\/api\/cases\/([A-Za-z0-9_-]+)$/,                    'case',    function (r) { return r && r.data && r.data.changes; }, ['PATCH']],
    /* Contacts. TWO entities can change in one response, so this is the array
       shape (getter contract v2).

       Entry 1 is the recipient, semantics unchanged from Slice 1: the scalar
       `data.changes` diff, skipped when empty exactly as before.

       The REST are transfer donors. `PATCH /api/contacts/:id?force=true` with a
       cross-contact phone/email collision MOVES the child row: it is ended on
       the donor and created on the recipient (contactService `_applyPhonePlan`
       / `_applyEmailPlan`, step 5 assembles `data.transferred_from`). The
       donor's change is therefore an ABSENCE — a row left — which has no
       `{column: value}` form, so it gets `yc_refetch` instead. See the
       reserved-field note in the header.

       Response shape (verified): `data.transferred_from` =
       `[{kind, from_contact_id, from_contact_name, phone|email, closed_*_id}]`.

       DEDUPED PER DONOR: transferring a phone AND an email from the same donor
       produces two array items and must produce ONE message — a refetch is a
       refetch, and two would cost that page a second round-trip for nothing.

       The recipient is excluded from the donor list defensively: a donor id
       equal to the id being written is a same-contact move, where nothing was
       left behind and the recipient emit already covers it. */
    [/^\/api\/contacts\/(\d+)$/,                            'contact', function (r, id) {
      var out = [];
      var d = (r && r.data) || null;

      var changes = d && d.changes;
      if (changes && typeof changes === 'object' && Object.keys(changes).length) {
        out.push({ addr: 'contact:' + id, fields: changes });
      }

      var tf = d && d.transferred_from;
      if (Array.isArray(tf)) {
        var seen = Object.create(null);
        for (var i = 0; i < tf.length; i++) {
          var from = tf[i] && tf[i].from_contact_id;
          if (from == null || from === '') continue;
          var key = String(from);
          if (key === String(id)) continue;      // same-contact move: nothing left
          if (seen[key]) continue;               // phone + email, one donor, one message
          seen[key] = true;
          out.push({ addr: 'contact:' + key, fields: { yc_refetch: 1 } });
        }
      }

      return out;
    }, ['PATCH']],
    [/^\/api\/cases\/([A-Za-z0-9_-]+)\/docket$/,            'case',    function (r) { return r && r.changes; }, ['PATCH']],
    [/^\/api\/cases\/([A-Za-z0-9_-]+)\/pipeline\/advance$/, 'case',    function (r) { return r && r.changes; }, ['POST']],
    /* Cross-pipeline move (api.pipeline.js). Same payload contract as the
       advance it wraps — `changes` at the TOP LEVEL — except the service also
       merges the membership write (case_type/case_subtype) into it, so one
       message carries everything a move touched. A noop advance whose
       membership DID change (the phantom fix-up) still carries `changes` with
       just the membership fields, so the board and the Cases tab hear it. */
    [/^\/api\/cases\/([A-Za-z0-9_-]+)\/pipeline\/move$/,    'case',    function (r) { return r && r.changes; }, ['POST']],
    /* Requirement overrides (set + clear). Derived Steps state changed with
       NO cases-column diff, so the marker is `yc_pipeline` (header), not
       values and not `yc_refetch`. Unconditional: both verbs change the
       derived status by definition, and the response ({override} / cleared
       result) carries nothing the sniff could verify. Cost accepted: the
       board's case:* subscriber refetches a board an override cannot have
       changed — debounced, and cheaper than teaching the board to parse
       field names. */
    [/^\/api\/cases\/([A-Za-z0-9_-]+)\/pipeline\/requirements\/[^/]+\/override$/, 'case',
      function () { return { yc_pipeline: 1 }; }, ['POST', 'DELETE']],

    /* CASE ↔ CONTACT LINKS (Slice 3c). `case_relate` — who is attached to this
       case and in what role. Four verbs, ONE matcher, because every write to
       this family has the same consequence for every open surface:

         POST   /api/cases/:id/contacts               attach a contact
         PATCH  /api/cases/:id/contacts/:contactId    change the relate_type
         DELETE /api/cases/:id/contacts/:contactId    detach

       (`GET` is the fourth route and the gate drops it before we get here.)

       ── WHY THIS MATTERS MORE THAN IT LOOKS ────────────────────────────────
       The PRIMARY contact is not a column on `cases` — it is the case_relate
       row whose type is 'Primary'. So the case's client name and phone, the
       Cases-tab row, the Kanban card's headline and every "who is this case
       about" surface in the app all derive from a table the bus did not watch.
       Changing a Primary from one contact to another wrote nothing to `cases`,
       announced nothing, and left every other open surface naming the wrong
       person until its next full load.

       A MARKER, not values, and there is no honest alternative: `PATCH` returns
       `{status, message}`, `DELETE` returns `{status, message}`, and `POST`
       returns the service result — none of them the case's new client list, and
       "who is Primary now" is a query over the table rather than a column
       anybody could carry. The URL names the case, which is the entity whose
       readers care.

       DELETE IS THE POINT. Detaching is the destructive half and the half a
       stale surface renders most wrongly (a removed client keeps showing). It
       is also the app's first sniffed DELETE, which is why `_sniff`'s global
       gate was widened for this slice — see the comment there. */
    [/^\/api\/cases\/([A-Za-z0-9_-]+)\/contacts(?:\/\d+)?$/, 'case',   markerGetter, ['POST', 'PATCH', 'DELETE']],

    /* BOOKING LINK (Slice 3c). `POST /api/contacts/:id/booking-link` mints
       `contacts.contact_token` when the contact has none and returns it either
       way (routes/booking.js:972). Callers: bookingviewsmanager's link helper,
       videoManager's insert dialog, and js/videoInsert.js on every video send.

       REAL VALUES, not a marker — one of the few writes that can honestly carry
       its own change. `contact_token` IS the column, and the response IS the
       written value, so `{contact_token: token}` merges into `entityData.contact`
       on any open contact file and the page is correct with no refetch at all.

       ── MINT AND RETURN ARE INDISTINGUISHABLE. ACCEPTED. ───────────────────
       All three success branches (already had one, minted one, lost the mint
       race and re-read the winner's) return the same `{success:true, token}`.
       A get-or-mint that WROTE NOTHING therefore announces too. Harmless by
       idempotence — a contact file merges a value it already holds and paints
       nothing — but it does cost the shell's Contacts tab a refetch on the
       `contact:*` wildcard. Left as-is deliberately: distinguishing them needs a
       route change (echo a `minted` flag) for a saving of one list fetch on a
       button nobody presses in a loop. Revisit with the route, not here.

       Fails closed on a missing or empty token, the `createGetter` rule: no
       value, no message. */
    [/^\/api\/contacts\/(\d+)\/booking-link$/, 'contact',
      function (r) {
        return (r && typeof r.token === 'string' && r.token) ? { contact_token: r.token } : null;
      },
      ['POST']],

    /* CASE MERGE (Slice 3b). `POST /api/cases/:survivor/merge` absorbs another
       case: every child record (appts, tasks, checklists, events, log rows,
       form submissions, signing requests, sequences) is repointed onto the
       survivor, the survivor's empty columns are additively filled from the
       loser, docket values may be adopted, and the loser row is deleted.

       A `yc_refetch` MARKER, not values, and this is the clearest case for one
       in the system: the survivor's change is mostly a change in what is
       ATTACHED to it. `data.fields.filled` names the columns that were filled
       but not their values, and no field list could represent "eleven log rows
       and three appointments moved here".

       ── SURVIVOR ONLY. MANAGER DECISION, RECORDED. ──────────────────────────
       Nothing is emitted to the absorbed case, deliberately. A remote page
       still sitting on the loser would answer a refetch with a GET for a row
       that no longer exists and land in a 404 error state — strictly worse
       than showing stale-but-readable data, for a rare race (the same absorbed
       case open in a second window at the moment of the merge). The WRITING
       page already self-handles: mergeCaseDialog replaces its body with a "was
       merged into X" notice and opens the survivor. A "deleted" bus concept is
       future work if it ever earns its keep.

       ── FAILS CLOSED ONCE, AND OPEN ONCE. BOTH DELIBERATE. ──────────────────
       1. DRY RUN — FAILS CLOSED. The preview and the real merge are THE SAME
          ENDPOINT with the same 200 shape; only `data.dry_run` tells them
          apart. A preview writes nothing, so announcing one would cost every
          open surface a refetch for a dialog someone opened and may yet cancel.
          The check is TRUTHY (`if (d.dry_run) return null;`), so a dry run
          stays silent in every spelling the producer might use.
       2. SHAPE — FAILS OPEN, REVERSED IN SLICE 3c. A plan that has LOST the
          `dry_run` key now ANNOUNCES.

          This block used to require the key to be present AND boolean-false,
          and argued that a missing key is a contract change the matcher should
          not guess at. Third-pass review reversed that judgement, and the old
          reasoning ("a wrong emit reaches every open frame and a missing one
          only delays one page to its next reload") was simply wrong about the
          second half. The two failure modes are not comparable:

            · a MISSING emit on a real merge reopens the exact HIGH this
              matcher exists to close — a survivor that has absorbed another
              case, silently, on EVERY open surface, until each one reloads.
              Not "one page".
            · a WRONG emit on a preview costs one idempotent refetch per open
              surface. The refetch returns correct data. Nobody sees a bug.

          So an unrecognised shape defaults to announcing. THE REMAINING
          TRADEOFF, stated so it is not rediscovered in production: if a future
          refactor drops `dry_run` from the plan, DRY RUNS START ANNOUNCING
          (harmless refetches) rather than merges going silent (stale
          survivors). The producer side is pinned by
          tests/caseMergeShapes.test.js so that refactor breaks a test at the
          service, not here. */
    [/^\/api\/cases\/([A-Za-z0-9_-]+)\/merge$/,             'case',    mergeGetter, ['POST']],

    /* app_settings UPDATE (Slice 2). PUT-ONLY on purpose —
       routes/api.appSettings.js has exactly one per-key writer and it is a PUT.
       The 4th element states that, rather than leaning on "no such route
       exists" to keep a PATCH from announcing a setting change.

       The emitted field is `value` — the RAW stored string, byte-for-byte what
       app_settings holds (JSON-stringified for structured settings). The bus
       does not parse; applyFeSetting (scripts.js) does, mirroring the fe-*
       semantics of /api/firm-data.

       Key charset: `.` is included defensively. No live key contains one
       (verified 2026-08-23) and the POST create route's KEY_RE forbids it, but
       app_settings is also writable from the DB console, which has no such
       rule. NOT DECODED: a key needing percent-encoding in the URL would match
       as its escaped form and address `setting:fe%2Dx` — accepted, because
       KEY_RE forbids every character that would need escaping and the live
       table is clean (re-verified 2026-08-24). Decode here if that changes. */
    [/^\/api\/app-settings\/([A-Za-z0-9_.\-]+)$/,           'setting', function (r) {
      return r && r.setting && typeof r.setting.value === 'string'
        ? { value: r.setting.value } : null;
    }, ['PUT']],

    /* app_settings CREATE (Slice 2b). The create route is `POST` on the BARE
       collection path — there is no `/:key` segment to capture, so the address
       cannot come from the URL. It comes from the response instead
       (`res.status(201).json({status:'success', setting: row})`), which is the
       whole reason the getter contract grew the array shape.

       This closes Slice-2 close-out Finding 2 with ZERO settings.html edits.
       Every open frame's `setting:*` / `setting:fe-…` subscriber already
       handles the message, and that includes the WRITING shell: `emit`
       dispatches locally before it hits the wire, so index.html's `setting:*`
       subscriber updates that realm's `firmData.settings` on the echo. The
       create handler in caseconfig/firm.html (Automation variables) not
       calling `loadFirmData()` therefore does not matter for any frame that
       is open.

       Fails closed on a non-string value, same as the PUT matcher: the route
       refuses non-strings with a 400, so that shape can only come from a
       future/altered response, and broadcasting an object would silently
       change every subscriber's contract. */
    [/^\/api\/app-settings$/,                               'setting', function (r) {
      var s = r && r.setting;
      if (!s || typeof s.key !== 'string' || !s.key) return null;
      if (typeof s.value !== 'string') return null;
      return [{ addr: 'setting:' + s.key, fields: { value: s.value } }];
    }, ['POST']],

    /* app_settings RESTORE (settings arc, 2026-10). POST
       /api/app-settings/:key/restore puts a key's value back to what it was
       before one of its versions (app_settings_versions) — a write on the same
       `setting:<key>` entity as the PUT, through a route the PUT matcher cannot
       see: that pattern is anchored at the key, so `/restore` never reaches it.
       The response is the PUT's own (`{status, setting: {key, value,
       updated_at}}` — routes/api.appSettings.js), so the getter is the PUT's:
       the RAW stored string as `value`, never parsed. An unchanged restore
       answers the same shape with the current value and announces it again —
       harmless, emits are idempotent.

       The address comes from the URL, like the PUT's (same key charset, same
       NOT-DECODED note). POST-only: the route has no other verb, and the 4th
       element says so rather than leaning on that.

       Fails closed on a non-string value, same as the PUT matcher: the route
       never answers one (it refuses non-strings with a 400 and stores only
       strings), so that shape can only come from a future/altered response,
       and broadcasting an object would silently change every subscriber's
       contract. */
    [/^\/api\/app-settings\/([A-Za-z0-9_.\-]+)\/restore$/,   'setting', function (r) {
      return r && r.setting && typeof r.setting.value === 'string'
        ? { value: r.setting.value } : null;
    }, ['POST']],

    /* Contact phone / email REVIVE (Slice 2c) — the SECOND transfer endpoint.
       `contact-form.html`'s reviveRow (:1399) brings an ended row back with
       `POST /api/contact-{phones,emails}` and retries `?force=true` on a 409,
       which ends the value on whoever currently holds it. Same donor absence
       as the aggregate PATCH path, different endpoint, and — the trap —
       A DIFFERENT RESPONSE SHAPE:

         PATCH /api/contacts/:id  →  data.transferred_from = [{ from_contact_id, kind, … }]
         POST  /api/contact-phones →      transferred_from =  { contact_id, contact_name, phone_id }

       Top level, not under `data`. SINGULAR object, not an array. And the id
       key is `contact_id`, not `from_contact_id` — a getter copied from the
       contacts matcher would read `undefined` and silently announce nothing.
       Verified against contactPhoneService/contactEmailService createContact*.

       Every successful create now announces the RECIPIENT too. The contact
       page's echo fence coalesces the writing frame, while other open frames
       finally learn that the aggregate changed. A forced phone/email transfer
       additionally announces the donor. Address creates have no donor but use
       the same recipient contract. PATCH responses carry the updated row and
       likewise announce its parent contact. */
    [/^\/api\/contact-phones$/, 'contact', contactSubrecordGetter('phone', true), ['POST']],
    [/^\/api\/contact-emails$/, 'contact', contactSubrecordGetter('email', true), ['POST']],
    [/^\/api\/contact-addresses$/, 'contact', contactSubrecordGetter('address', false), ['POST']],
    [/^\/api\/contact-phones\/\d+$/, 'contact', contactSubrecordGetter('phone', false), ['PATCH']],
    [/^\/api\/contact-emails\/\d+$/, 'contact', contactSubrecordGetter('email', false), ['PATCH']],
    [/^\/api\/contact-addresses\/\d+$/, 'contact', contactSubrecordGetter('address', false), ['PATCH']],

    /* CONTACT CREATE (bus audit, Oct 2026). Parity with the intake matchers
       below: an intake-created contact announced, a NewContactForm one did
       not — so the Contacts tab (index.html's contact:* subscriber) in any
       OTHER tab or browser window missed manual creations until a hand
       refresh. The creating form needs no message; it has the row in the
       response. routes/api.contacts.js spreads createContact's
       {contact_id, contact_name} at the TOP level — not under `data`, so
       createGetter (appt/event shape) does not fit. Fail-closed on a
       missing id. */
    [/^\/api\/contacts$/, 'contact', function (r) {
      var id = r && r.contact_id;
      if (id == null || id === '') return null;
      return [{ addr: 'contact:' + id, fields: { yc_refetch: 1 } }];
    }, ['POST']],

    /* CONTACT RELATIONS AND ROLES (yc-sync matchers slice, after A6). The
       contact page's Relationships tab, the contact form's Roles section and
       the Ask Casey relation / role cards write these; each announces the SET
       on the contact that changed, never `contact:<id>` — a relation or a role
       row is not the contacts row, and `contact:` would cost every open
       contact file a full refetch (form push included) and the shell's
       Contacts tab a reload, for tables neither reads. Markers: no route
       answers a `{column: value}` form of "the relations of contact 77".

         relations:contact:<id>  POST   /api/contact-relations       { relation }
                                 PATCH  /api/contact-relations/:id   { relation }
                                 DELETE /api/contact-relations/:id   { deleted_id,
                                        contact_a_id, contact_b_id } — the route
                                        reads the row first for this echo
           BOTH ends: a relation shows on each contact's tab (projected to its
           perspective). Reader: public/contact.html's Relationships tab.
         roles:contact:<id>      POST   /api/contacts/:id/roles
                                 PATCH  /api/contacts/:id/roles/:rowId
                                 DELETE /api/contacts/:id/roles/:rowId
           The URL names the contact (the route refuses a row of another
           contact with a 404), so no echo is needed; a DELETE that removed no
           row ({removed: 0}) is silent. Reader: public/forms/contact-form.html's
           Roles section.
       Fails closed without an id on either side. The role-type catalog
       (/api/contact-role-types) is not matched — settings, not a contact. */
    [/^\/api\/contact-relations$/,          'relations', relationsGetter, ['POST']],
    [/^\/api\/contact-relations\/\d+$/,     'relations', relationsGetter, ['PATCH', 'DELETE']],
    [/^\/api\/contacts\/(\d+)\/roles$/,       'roles',     rolesGetter, ['POST']],
    [/^\/api\/contacts\/(\d+)\/roles\/\d+$/,  'roles',     rolesGetter, ['PATCH', 'DELETE']],

    /* ── APPOINTMENTS & EVENTS (Slice 3) ──────────────────────────────────
       These matchers RETIRE the `appt-updated` / `event-updated` postMessage
       system. That system worked by having each writer post to the shell,
       which then walked its own iframes calling refreshAppts()/refreshEvents()
       — so it reached the shell's direct children and nothing else, and never
       another browser tab. Every writer already funnels through the shell's
       apiSend, so the sniff covers them all with no writer edits at all,
       including the four that never posted (apptform2's linkCase/createCase,
       both PATCH sites, and every future writer of these endpoints).

       ALL OF THEM EMIT A MARKER, `{yc_refetch:1}`, and the honesty of that is
       endpoint-specific:

         PATCH /api/appts/:id     `{status, message, updated_fields}` — a raw
                                  UPDATE. The NAMES of the written columns come
                                  back; the VALUES do not. Nothing to announce
                                  but the need.
         POST  /api/appts/:id/attended, /no-show, /api/appts/cancel,
               /api/appts/reschedule
                                  `{status, title, message}` — status actions
                                  whose whole effect (appt_status, log rows,
                                  sequence enrollment, a successor appt) is far
                                  wider than any field list.
         PATCH /api/events/:id, /complete, /cancel
                                  these DO return the fresh row under `data`.
                                  A marker is emitted anyway, for uniformity:
                                  every reader today is a query view that
                                  refetches regardless, so carrying values
                                  would buy nothing and would fork the
                                  appt/event reader contract into two shapes.
                                  Values-on-event is a clean future extension
                                  — return `r.data` instead of the marker here
                                  — the day a reader wants them.

       No DELETE matchers: neither resource has a DELETE route (verified
       2026-08-24). Cancel is the delete analogue and is covered above. The
       global method gate in _sniff still drops DELETE before any matcher runs.

       No `/api/events/batch` matcher: it has no client-side caller (workflows
       and the court pipeline call it server-side, where there is no apiSend to
       sniff). Server-side writers stay invisible to the bus until the Slice-4
       change feed — see the design doc's accepted costs. */
    [/^\/api\/appts\/(\d+)$/,                        'appt',  markerGetter,          ['PATCH']],
    [/^\/api\/appts\/(\d+)\/(?:attended|no-show)$/,  'appt',  markerGetter,          ['POST']],
    [/^\/api\/appts$/,                               'appt',  createGetter('appt_id'),  ['POST']],
    [/^\/api\/appts\/cancel$/,                       'appt',  bodyIdGetter('appt'),  ['POST']],
    [/^\/api\/appts\/reschedule$/,                   'appt',  rescheduleGetter,      ['POST']],

    [/^\/api\/events\/(\d+)$/,                       'event', markerGetter,          ['PATCH']],
    [/^\/api\/events\/(\d+)\/(?:complete|cancel)$/,  'event', markerGetter,          ['PATCH']],
    [/^\/api\/events$/,                              'event', createGetter('event_id'), ['POST']],

    /* ── INTAKE CREATE / UPDATE (Slice 3b) ────────────────────────────────
       The app's TWO entity-creation endpoints, and until now the only writes
       of a whole case or contact that no open surface ever heard about. Every
       other matcher announces a change to a row somebody may be looking at;
       these announce a row's EXISTENCE, which is what the `case:*` / `contact:*`
       query views (the shell's Cases and Contacts tabs, the Kanban board) need
       in order to show it without a manual refresh.

       Callers, all through the shell's apiSend: scripts.js's NewCaseForm
       (:1855 both endpoints, :3308 case-only), forms/issn.html (:959 contact),
       apptform2.html (:696 case, the appointment dialog's inline create),
       and formInbox's adopt flow.

       Markers, not values. The responses carry an id and a name, never a row —
       and a create has no `{from, to}` diff to carry in the first place.

       ── BOTH ACTIONS ANNOUNCE, and the reason is not symmetry ──────────────
       `POST /api/intake/contact` is an UPSERT: it resolves the payload's
       phone/email against existing contacts and, on a match, fills blank
       columns and adds the phone/email. That update writes real columns to a
       contact that may be open in three frames, so it matters to open surfaces
       exactly as much as a create does — arguably more, since a create has no
       open surface yet. (A match under a DIFFERENT name writes nothing but
       still answers action 'updated' + name_conflict — services/intakeService.js
       NAME REVIEW; the refetch it announces is then a harmless no-op.)

       ── FAILS CLOSED ON `action`, AND THAT IS LOAD-BEARING ────────────────
       `POST /api/intake/case` has a THIRD success shape the other endpoints
       have no analogue for: `{status:'success', action:'found', id}`, returned
       when an active case of the same type already exists for the contact and
       is reused (routes/api.intake.js). NOTHING IS WRITTEN on that path — it
       is a lookup that returns an id. Announcing it would make every "create a
       case" click that lands on an existing case cost a refetch on every open
       Cases tab, Kanban board and case file, for a row that did not change.
       So the getters allow-list `created` and `updated`; anything else,
       including `found` and any action a future branch adds, is silent until
       someone deliberately widens the list.

       Error shapes (the 400/409/500 branches, which are the majority of the
       `res.json` sites in these two handlers) are structurally unreachable
       here: apiSend throws on a non-ok response before the sniff hook runs. */
    [/^\/api\/intake\/contact$/, 'contact', intakeGetter('contact'), ['POST']],
    [/^\/api\/intake\/case$/,    'case',    intakeGetter('case'),    ['POST']],

    /* ── DOCUMENTS (S3) ───────────────────────────────────────────────────
       Readers: public/documents.html, in both of its modes — the global page
       and the per-case / per-contact widget iframed into case.html and
       contact.html. Two of them are typically open at once (a case tab and
       the More panel), which is exactly the coherence problem the bus exists
       for: retagging a document in the case widget must not leave the global
       list showing the old tags.

       ── PATCH CARRIES VALUES. It is one of the few writes on this bus that
       honestly can: `PATCH /api/documents/:id` responds with the WHOLE fresh
       row (routes/api.documents.js → `{status, document}`), so the four
       human-owned columns are right there. A view holding the row merges them
       and repaints with no round-trip — §3.1's values-not-invalidations, paid
       out. Deliberately NOT the whole row: `path`, `rev`, `content_hash` and
       friends are the SYNC's business and no S3 surface renders them, so
       carrying them would put churn on the bus that nothing reads.

       `status` is in the set and that is load-bearing rather than cosmetic —
       a PATCH to 'deleted' is how a row leaves the default (active-only)
       listing, and a reader that merged the other three but not this one
       would keep a deleted document on screen looking perfectly normal.

       STATE, NOT A DIFF, unlike the case/contact matchers: documentService's
       update() returns the row rather than a `changes` object, so a PATCH that
       wrote nothing new still announces the current values. Idempotent — a
       subscriber merges what it already holds and repaints one row, with no
       fetch — and the alternative (teaching the service to build a diff purely
       for the bus) buys nothing a reader can tell apart.

       ── /share CARRIES ITS VALUE TOO. `shared_link` IS the column and the
       response IS the stored string (the route returns what setSharedLink
       persisted, post-clamp, not what Dropbox handed back). Get-or-create, so
       a second call on an already-shared row announces the same value again —
       harmless by idempotence, `emit` drops an unchanged diff. Fails closed on
       a non-string: the field feeds a "public link exists" marker, and
       announcing `undefined` would clear that marker on every open view.

       ── LINKS ANNOUNCE THE TARGET, NOT THE DOCUMENT, and both verbs go
       through ONE matcher and ONE getter because they have identical
       consequences: the set of documents on that case/contact changed.

       DELETE IS WHY THE ROUTE ECHOES. The sniff sees the response body and
       never the request body, and `DELETE /:id/links` used to answer
       `{status, removed:true}` — a detach with no address. The route now
       echoes `{link_type, link_id}` on BOTH verbs (POST's `links` array lists
       every target and marks none of them as the one just touched, so it
       cannot serve either). Same move routes/api.appts.js made for
       POST /api/appts/cancel; see bodyIdGetter.

       `POST /api/documents/register` had no matcher until A11X (2026-11-17):
       its callers were admin/debug and the S2 smoke test, and the id it
       would address was one no current view was holding. Ask Casey's
       document.register.v1 card is a UI registering a document now, and the
       view that must hear it is the GLOBAL Documents page — its Unlinked list
       is where a hand-registered file lands — which subscribes to
       `document:*` and refetches on a `yc_refetch` marker. So the matcher
       announces `document:<new id>` with the marker (registerGetter: the
       route's `document.id`, fail-closed without one): a refetch, never
       field values, because a brand-new row is placed by the list query.

       ── THAT DAY ARRIVED (S4), AND IT IS STILL NOT `register`. ────────────
       `POST /api/documents/upload-commit` is a UI registering a document a
       user is looking at — a staffer uploading from a case tab — so it gets a
       matcher. It reuses docLinkGetter UNCHANGED, and the reason is the same
       one that getter was written for: the thing other frames must react to is
       not the new row (nobody is holding an id that did not exist a second
       ago) but the TARGET'S SET — the case whose document list is now one file
       longer. The uploader's own frame does not need the bus at all; it has the
       row in the commit response and inserts it optimistically.

       A GLOBAL upload commits with no target and the route echoes no
       link_type. docLinkGetter fails closed on that, which is exactly right:
       an unattached file changed no target's set, so there is nothing to
       announce and no frame that would act on it. */
    [/^\/api\/documents\/(\d+)$/, 'document', function (r) {
      var d = r && r.document;
      if (!d || typeof d !== 'object') return null;
      return {
        title:    d.title,
        doc_type: d.doc_type,
        tags:     d.tags,
        status:   d.status,
      };
    }, ['PATCH']],

    [/^\/api\/documents\/(\d+)\/share$/, 'document', function (r) {
      return (r && typeof r.shared_link === 'string' && r.shared_link)
        ? { shared_link: r.shared_link } : null;
    }, ['POST']],

    [/^\/api\/documents\/(\d+)\/links$/, 'document', docLinkGetter,
      ['POST', 'DELETE']],

    // S4 — a staff upload landed and was linked. Announces the TARGET, not the
    // new row; see the note above. No capture group, so the getter's array
    // return is what addresses it (contract v2), as it is for the links pair.
    [/^\/api\/documents\/upload-commit$/, 'document', docLinkGetter, ['POST']],

    // A11X — a document registered by hand (Ask Casey's register card). The
    // row is NEW and unlinked, so the global Documents page's list is what
    // changed: a refetch marker on the new row's own address (see the note
    // above). created:false (the row existed — refreshed) announces too: the
    // route re-wrote its name / path / size from Dropbox.
    [/^\/api\/documents\/register$/, 'document', registerGetter, ['POST']],

    // Generate (G2) is upload-commit's twin and was missed when S4 added that
    // matcher: a UI (generateForm, esign sendForm, documents.html) filing a
    // GENERATED document onto the case/contact being viewed. The route already
    // echoes top-level link_type/link_id (documentGenerateService's return,
    // spread by the route), so docLinkGetter plugs in unchanged and a global
    // generate with no target fails closed exactly as upload-commit does.
    [/^\/api\/documents\/generate$/, 'document', docLinkGetter, ['POST']],

    /* GUIDED RE-LINK (A11.1). `POST /api/documents/relink {case_id,
       folder_path}` — the Documents relink panel's confirm, and Ask Casey's
       folder card — changes TWO things about one case, so it is the array
       shape: the case's `case_dropbox` field (the folder link, rewritten through updateCase
       with the folder's shared link — a real VALUE: the answer carries it as
       `result.shared_link`, and case.html merges it like any case column) and
       the case's DOCUMENT SET (the sync's links outside the folder detached,
       the files inside attached — `doclink:case:<id>`, the address the case's
       Documents tab already refetches on). Read off `result`, the route's
       answer `{status, result: applyRelink's return}`: `case_id` addresses
       both. A no-op until A11.1: the panel repaints itself, and nothing else
       was told.
       FAILS CLOSED on a skip: with the sync switched off the route answers
       `{result: {skipped: true}}` and wrote nothing, so nothing is announced.
       A missing case_id, or a missing / non-string shared link, announces
       nothing either (the column value would be a lie; the set marker alone
       would be honest but half the change — never a partial). */
    [/^\/api\/documents\/relink$/, 'case', relinkGetter, ['POST']],

    /* CHECKLISTS (A10). Every write Ask Casey's checklist cards make — which
       are also the Notes & Lists board's own new-list, add-item, rename /
       check, edit and delete writes — announces the RECORD whose
       notes-and-lists set changed, as `checklist:<link_type>:<link>`: the
       doclink split again. A
       list belongs to its record's board, not to the record's row, so
       `case:<id>` would cost every open case file a full refetch (header,
       tables, form push) for a table it does not read, and every Cases tab a
       list reload. The board (checklistView.html) subscribes to `checklist:*`
       and reloads for its own record and its case's contact groups.
         POST  /checklists            201 — the new row (link_type, link)
         POST  /checklists/:id/items  201 — the WHOLE list (link_type, link)
         PATCH /checkitems/:id        the item row + `checklist` {id,
                                      link_type, link}, which the route
                                      echoes for this (the row has no link)
         DELETE /checkitems/:id       {status, message} + the same
                                      `checklist` echo
         PATCH /checklists/:id        the WHOLE list (its link AFTER the
                                      write) + `moved_from` {link_type, link}
                                      only when the PATCH re-homed it — the
                                      board it left must hear too
         DELETE /checklists/:id       {status, message} + the deleted row's
                                      {id, link_type, link}, echoed for this
         PUT /checklists/:id/items/order  the WHOLE list in its new order
                                      (link_type, link) — A10X's atomic
                                      reorder
         POST /checklists/upsert-items   {status, checklist: the WHOLE docs
                                      list} — the case's Docs Needed upsert
                                      (A10X: Casey's upsert card and the
                                      sending form call it from a browser;
                                      it announced nothing before)
       Fails closed on an unlinked list (link NULL — no record's board shows
       it) and on a missing echo. The id captures are digits-only, so
       /checklists/upsert-items can never match the add-item or the per-list
       matcher. These routes live at the ROOT (/checklists, not
       /api/checklists). */
    [/^\/checklists$/,               'checklist', checklistGetter(false), ['POST']],
    [/^\/checklists\/(\d+)\/items$/, 'checklist', checklistGetter(false), ['POST']],
    [/^\/checklists\/(\d+)\/items\/order$/, 'checklist', checklistGetter(false), ['PUT']],
    [/^\/checklists\/upsert-items$/, 'checklist', checklistGetter(true), ['POST']],
    [/^\/checkitems\/(\d+)$/,        'checklist', checklistGetter(true),  ['PATCH', 'DELETE']],
    [/^\/checklists\/(\d+)$/,        'checklist', checklistGetter(false), ['PATCH', 'DELETE']],

    /* FORMS (A12). A saved draft, a submission, and a submission adopted
       onto a record announce the RECORD whose form rows changed, as
       `form:<link_type>:<link_id>` — a marker (`yc_refetch`): a draft is a
       whole payload, never a `{column: value}` diff, and the reader re-reads
       GET /api/forms/latest for its own form anyway. Not `case:<id>`: the
       form rows are not the case row, and that would cost every open case
       file a full refetch on every autosave. The reader is YCForm itself
       (public/js/yc-forms.js _setupSync) in every form host that loads this
       file, plus two list readers: forms/submissionsWidget.html (a record's
       Forms tab, its own record) and formInbox.html (every record), both of
       which skip a draft save (neither lists drafts). The external form
       page (render.html in external mode, POST /api/ext/forms/…) loads no
       bus, so an external submit is announced by nothing.
         POST  /api/forms/draft                  { id, updated_at } + the
                                                 additive { form_key,
                                                 link_type, link_id } echo the
                                                 route carries for this (the
                                                 service row has no link)
         POST  /api/forms/submit                 { id, version, updated_at }
                                                 + the same additive echo —
                                                 a stock save's submission
                                                 (YCForm save() step 4,
                                                 contact-form's custom save).
                                                 A new row, no diff: a
                                                 marker. Without it a form
                                                 submitted before it ever
                                                 saved a draft announced
                                                 nothing (its cleanup DELETE
                                                 deleted no row, below).
                                                 A stock save therefore
                                                 announces twice when a
                                                 draft existed (this, then
                                                 the DELETE); the list
                                                 readers coalesce, YCForm
                                                 fences its own echo of
                                                 both (_api stamps them)
         PATCH /api/forms/submissions/:id/link   { id, link_type, link_id,
                                                 version, … } — the TARGET
         POST  /api/forms/submissions/submit-draft  { link_type, link_id, … }
                                                 — the submission landed and
                                                 the draft is gone; PLUS the
                                                 record's own field diff when
                                                 the form patched it
                                                 (`patch_target` {type, id} +
                                                 `changes`, the shape PATCH
                                                 /api/cases/:id and
                                                 /api/contacts/:id announce —
                                                 the page's chain announced
                                                 that PATCH and nothing else)
         DELETE /api/forms/draft                 { deleted } + the additive
                                                 { form_key, link_type,
                                                 link_id } echo of its query
                                                 string — the draft banner's
                                                 Discard, the page's post-submit
                                                 cleanup, A12.2's discard card.
                                                 SILENT unless deleted === true:
                                                 a DELETE that matched no row
                                                 changed nothing. Its own entry
                                                 on the POST's path — the verb
                                                 miss continues the scan.
       Fails closed without a link (an unlinked '' row belongs to no record).
       Not matched: the PDF routes (A12.2's filing card sends POST …/pdf/file,
       a document write announced by nothing today) (ref/plans.md). */
    [/^\/api\/forms\/draft$/,                         'form', formGetter, ['POST']],
    [/^\/api\/forms\/submit$/,                        'form', formGetter, ['POST']],
    [/^\/api\/forms\/draft$/,                         'form', formDiscardGetter, ['DELETE']],
    [/^\/api\/forms\/submissions\/(\d+)\/link$/, 'form', formGetter, ['PATCH']],
    [/^\/api\/forms\/submissions\/submit-draft$/,   'form', submitDraftGetter, ['POST']],
    /* Mail triage (A13) — the comms hub's ONE-message writes, which the Ask
       Casey mail cards send and the hub itself sends (Mark unread, the case
       tag). Before A13 no /api/mail route had a matcher and neither reader
       loaded this file, so a read or a link made in one frame was invisible
       to an open hub or Comms tab until it reloaded; no log writer anywhere
       announces either (POST /api/log, PUT /api/log/:id/about — none). Both
       announce the MESSAGE as `mail:<id>` with REAL VALUES; the link also
       announces the case's communications set as `comms:case:<case_id>` (a
       marker — the Comms tab re-reads its feed). Not `case:<id>`: a log row
       is not the case row, and that would cost every open case file a full
       refetch.
         POST / DELETE /api/mail/messages/:id/read   { id, unread }
         POST /api/mail/messages/:id/case-link        { id, log_id,
                                                       log_created, case:
                                                       {case_id, case_number} }
         DELETE /api/mail/messages/:id/case-link      { id, log_id, case:
                                                       {case_id, case_number} }
                                                     — the UNLINK (A13X): the
                                                     message as `mail:<id>`
                                                     {log_id, case_id: null}
                                                     (the log row stays; the
                                                     case goes) + the OLD
                                                     case's `comms:case:<id>`
                                                     marker, so its Comms tab
                                                     drops the item.
         POST /api/mail/read                          { marked, ids? } — the
                                                     BULK read (A13X): with
                                                     `ids` (the {ids} form,
                                                     ≤ 50 of them) one
                                                     `mail:<id>` {unread:
                                                     false} each; more than
                                                     50, or no ids (the {all}
                                                     form), ONE `mail:bulk`
                                                     marker — the hub re-reads
                                                     its list and counts.
                                                     SILENT when marked is 0.
         POST /api/mail/messages/:id/tags,
         DELETE /api/mail/messages/:id/tags/:tagId    { id, thread_key, changed }
                                                     — a tag on the message's
                                                     CONVERSATION (T2): one
                                                     `mail:<id>` {tags_changed:
                                                     1, thread_key}. A marker,
                                                     not the tags (fields are
                                                     scalars): the hub re-reads
                                                     them for the rows it shows
                                                     of that conversation.
                                                     SILENT when nothing
                                                     changed. POST /api/comm-tags
                                                     (the list) is not matched:
                                                     the hub reads the list each
                                                     time it is opened.
         POST /api/phone-lines/:id/conversations/:party/tags,
         DELETE /api/phone-lines/:id/conversations/:party/tags/:tagId
                                                     { line_id, other_party,
                                                     changed } — a tag on one
                                                     line's conversation with
                                                     one number (T3): one
                                                     `phone:<line>:<number>`
                                                     {tags_changed: 1, line_id,
                                                     other_party}, a marker as
                                                     above. The phone's read
                                                     marks are not matched.
       Readers: public/comms.html (the hub's list and open conversation) and
       public/entityCommunications.html (a case's or contact's Comms tab).
       Fails closed without the id / case. Not matched: the views, image
       senders, send. */
    [/^\/api\/mail\/messages\/(\d+)\/read$/,      'mail', mailReadGetter, ['POST', 'DELETE']],
    [/^\/api\/mail\/messages\/(\d+)\/tags$/,      'mail', mailTagsGetter, ['POST']],
    [/^\/api\/mail\/messages\/(\d+)\/tags\/\d+$/, 'mail', mailTagsGetter, ['DELETE']],
    [/^\/api\/phone-lines\/(\d+)\/conversations\/\d+\/tags$/,      'phone', phoneTagsGetter, ['POST']],
    [/^\/api\/phone-lines\/(\d+)\/conversations\/\d+\/tags\/\d+$/, 'phone', phoneTagsGetter, ['DELETE']],
    [/^\/api\/mail\/messages\/(\d+)\/case-link$/, 'mail', mailCaseLinkGetter, ['POST']],
    [/^\/api\/mail\/messages\/(\d+)\/case-link$/, 'mail', mailCaseUnlinkGetter, ['DELETE']],
    [/^\/api\/mail\/read$/,                        'mail', mailBulkReadGetter, ['POST']],
    /* File attachments (email attachments S3) — ONE email's attachments filed
       to a case from Comms (POST /api/mail/messages/:id/attachments/file):
       a file that landed (or was moved in) changed the case's DOCUMENT SET
       (`doclink:case:<id>`, the address its Documents tab refetches on — as
       upload-commit); with Link on, the email went on the case's log, which
       is case-link's announcement exactly (`mail:<id>` {log_id, case_id} +
       `comms:case:<id>`). Fails closed: an answer for another message, no
       case, nothing landed and nothing linked. */
    [/^\/api\/mail\/messages\/(\d+)\/attachments\/file$/, 'mail', mailFileGetter, ['POST']],
    /* Follow-ups (F4, routes/api.followups.js) — the six actions on one item.
       `changes` is the item's own scalar diff (state, snooze_until,
       owner_user_id, closed_*), announced on `followup:<id>`. A restore that
       finds the person already has an open item writes only an event on the
       dropped one and answers `merged_into`: that open item is announced with
       `yc_refetch` (its list row's facts are the server's to recompute). A
       second click answers changed:false with an empty diff: silent.
       F4b: a flag answers `changes: { flagged }` (the read model's open-flag
       field; the item's own columns are untouched), so every open
       Follow-ups frame repaints its Flagged chip. Report a problem (no item)
       writes no follow-up row and is not here. */
    [/^\/api\/followups\/(\d+)\/(?:done|snooze|not-needed|reassign|task|restore|flag)$/, 'followup', followupGetter, ['POST']],

    /* LIST PAGES (casey-bus, 2027-01-01). Writes Casey is asked for beside an
       open Tasks / Trigger rules / Booking Views / Availability page. Markers:
       every reader is a query view. The answers that name no row (PATCH and
       DELETE answer `{status}`) are addressed from the URL. */
    [/^\/api\/tasks$/, 'task', idGetter('task', function (r) { return r.task_id; }), ['POST']],
    [/^\/api\/tasks\/(\d+)(?:\/(?:complete|delete|reopen|transfer))?$/, 'task', markerGetter, ['PATCH']],
    [/^\/api\/triggers\/rules$/, 'triggerrule', idGetter('triggerrule', function (r) { return r.rule && r.rule.id; }), ['POST']],
    [/^\/api\/triggers\/rules\/(\d+)$/, 'triggerrule', markerGetter, ['PUT', 'DELETE']],
    [/^\/api\/booking-views$/, 'bookingview', idGetter('bookingview', function (r) { return r.id; }), ['POST']],
    [/^\/api\/booking-views\/(\d+)$/, 'bookingview', markerGetter, ['PATCH', 'DELETE']],
    [/^\/api\/user-availability$/, 'availhours', idGetter('availhours', function (r) { return r.id; }), ['POST']],
    [/^\/api\/user-availability\/(\d+)$/, 'availhours', markerGetter, ['PATCH', 'DELETE']],
    [/^\/api\/availability-blocks$/, 'availblock', idGetter('availblock', function (r) { return r.id; }), ['POST']],
    [/^\/api\/availability-blocks\/(\d+)$/, 'availblock', markerGetter, ['PATCH', 'DELETE']],
    // One list per firm: no id to name. /preview stores nothing and is not matched.
    [/^\/api\/closed-days$/, 'closeddays', function () { return [{ addr: 'closeddays:firm', fields: { yc_refetch: 1 } }]; }, ['PUT']],
  ];

  /**
   * Collection-path create whose new id `pick` reads off the answer.
   * Fails closed: no id, no message (the createGetter rule).
   *
   * @param   {string}   type
   * @param   {function} pick (body) => id
   * @returns {function(object): (Array|null)}
   */
  function idGetter(type, pick) {
    return function (r) {
      var id = r && typeof r === 'object' ? pick(r) : null;
      if (id == null || id === '') return null;
      return [{ addr: type + ':' + id, fields: { yc_refetch: 1 } }];
    };
  }

  /**
   * Follow-ups action writes. `{changed, item, changes, merged_into?}`
   * (routes/api.followups.js). Fails closed on anything but a non-empty
   * object diff; `merged_into` must be a positive integer id other than
   * the item's own.
   */
  function followupGetter(r, id) {
    var out = [];
    var c = r && r.changes;
    if (c && typeof c === 'object' && !Array.isArray(c) && Object.keys(c).length) {
      out.push({ addr: 'followup:' + id, fields: c });
    }
    var into = r && r.merged_into;
    if (into > 0 && Math.floor(into) === into && String(into) !== String(id)) {   // a number: Math.floor('77') !== '77'
      out.push({ addr: 'followup:' + into, fields: { yc_refetch: 1 } });
    }
    return out;
  }

  /**
   * Contact relation writes — both ends' relation sets.
   *
   * @param   {object} r  `{status, relation:{contact_a_id, contact_b_id, …}}`
   *                      (POST / PATCH) or `{status, deleted_id, contact_a_id,
   *                      contact_b_id}` (DELETE)
   * @returns {Array|null}
   */
  function relationsGetter(r) {
    if (!r || typeof r !== 'object') return null;
    var row = (r.relation && typeof r.relation === 'object') ? r.relation : r;
    var out = [];
    var seen = Object.create(null);
    [row.contact_a_id, row.contact_b_id].forEach(function (id) {
      if (id == null || id === '' || seen[String(id)]) return;
      seen[String(id)] = true;
      out.push({ addr: 'relations:contact:' + id, fields: { yc_refetch: 1 } });
    });
    return out.length ? out : null;
  }

  /**
   * Contact role writes — the contact's role set, addressed from the URL.
   *
   * @param   {object} r   `{status, id}` | `{status, removed}`
   * @param   {string} id  the URL capture (the contact)
   * @returns {Array|null}
   */
  function rolesGetter(r, id) {
    if (!id || !r || typeof r !== 'object') return null;
    if (Object.prototype.hasOwnProperty.call(r, 'removed') && Number(r.removed) < 1) return null;
    return [{ addr: 'roles:contact:' + id, fields: { yc_refetch: 1 } }];
  }

  /**
   * Mail read state (A13): the message, with the value the route answered.
   *
   * @param   {object} r   `{status, id, unread}`
   * @param   {string} id  the URL capture
   * @returns {Array|null}
   */
  function mailReadGetter(r, id) {
    if (!r || typeof r !== 'object' || !id) return null;
    if (typeof r.unread !== 'boolean' || String(r.id) !== String(id)) return null;
    return [{ addr: 'mail:' + id, fields: { unread: r.unread } }];
  }

  /**
   * A tag put on or taken off a mail conversation (T2): that its tags changed,
   * and which conversation. Silent when nothing changed.
   *
   * @param   {object} r   `{status, id, thread_key, changed}`
   * @param   {string} id  the URL capture (the message)
   * @returns {Array|null}
   */
  function mailTagsGetter(r, id) {
    if (!r || typeof r !== 'object' || !id || String(r.id) !== String(id) || r.changed !== true) return null;
    return [{ addr: 'mail:' + id, fields: { tags_changed: 1, thread_key: r.thread_key == null ? null : String(r.thread_key) } }];
  }

  /**
   * A tag put on or taken off one line's conversation with one number (T3): that
   * its tags changed, and which conversation. Silent when nothing changed.
   *
   * @param   {object} r     `{status, line_id, other_party, changed}`
   * @param   {string} line  the URL capture (the phone line)
   * @returns {Array|null}
   */
  function phoneTagsGetter(r, line) {
    if (!r || typeof r !== 'object' || !line || String(r.line_id) !== String(line) || !r.other_party || r.changed !== true) return null;
    return [{ addr: 'phone:' + line + ':' + r.other_party, fields: { tags_changed: 1, line_id: r.line_id, other_party: String(r.other_party) } }];
  }

  /**
   * File attachments (email attachments S3): the case's document set when a
   * file landed or moved in; the message and the case's comms when linked.
   *
   * @param   {object} r   `{status, id, case:{case_id}, files:[{status}], refiled:{moved}|null, linked, log_id}`
   * @param   {string} id  the URL capture
   * @returns {Array|null}
   */
  function mailFileGetter(r, id) {
    if (!r || typeof r !== 'object' || !id || String(r.id) !== String(id)) return null;
    var c = r['case'];
    var caseId = c && c.case_id;
    if (caseId == null || caseId === '') return null;
    var out = [];
    var files = Array.isArray(r.files) ? r.files : [];
    var landed = files.some(function (f) { return f && f.status === 'filed'; }) ||
      !!(r.refiled && Number(r.refiled.moved) > 0);
    if (landed) out.push({ addr: 'doclink:case:' + caseId, fields: { yc_refetch: 1 } });
    if (r.linked === true && r.log_id != null) {
      out.push({ addr: 'mail:' + id, fields: { log_id: r.log_id, case_id: caseId } });
      out.push({ addr: 'comms:case:' + caseId, fields: { yc_refetch: 1 } });
    }
    return out.length ? out : null;
  }

  /**
   * Mail case link (A13): the message's log row and case, and the case's
   * communications set.
   *
   * @param   {object} r   `{status, id, log_id, log_created, case:{case_id}}`
   * @param   {string} id  the URL capture
   * @returns {Array|null}
   */
  function mailCaseLinkGetter(r, id) {
    if (!r || typeof r !== 'object' || !id || String(r.id) !== String(id)) return null;
    var c = r['case'];
    var caseId = c && c.case_id;
    if (caseId == null || caseId === '' || r.log_id == null) return null;
    return [
      { addr: 'mail:' + id, fields: { log_id: r.log_id, case_id: caseId } },
      { addr: 'comms:case:' + caseId, fields: { yc_refetch: 1 } },
    ];
  }

  /* A13X: the bulk announcement switches from per-id values to one marker
     past this many ids — a 500-id Mark read is one list re-read, not 500
     row repaints across every open hub. */
  var MAIL_BULK_ANNOUNCE_MAX = 50;

  /**
   * Mail case UNLINK (A13X): the message's log row with NO case, and the
   * communications set of the case it came off.
   *
   * @param   {object} r   `{status, id, log_id, case:{case_id}}` — the OLD case
   * @param   {string} id  the URL capture
   * @returns {Array|null}
   */
  function mailCaseUnlinkGetter(r, id) {
    if (!r || typeof r !== 'object' || !id || String(r.id) !== String(id)) return null;
    var c = r['case'];
    var caseId = c && c.case_id;
    if (caseId == null || caseId === '' || r.log_id == null) return null;
    return [
      { addr: 'mail:' + id, fields: { log_id: r.log_id, case_id: null } },
      { addr: 'comms:case:' + caseId, fields: { yc_refetch: 1 } },
    ];
  }

  /**
   * Bulk mark-read (A13X): each marked message with its real value when the
   * route named them (≤ MAIL_BULK_ANNOUNCE_MAX), else ONE `mail:bulk` marker.
   * Silent when nothing was marked.
   *
   * @param   {object} r  `{status, marked, ids?}`
   * @returns {Array|null}
   */
  function mailBulkReadGetter(r) {
    if (!r || typeof r !== 'object' || !(Number(r.marked) > 0)) return null;
    var ids = Array.isArray(r.ids) ? r.ids.filter(function (x) { return Number.isInteger(Number(x)) && Number(x) > 0; }) : null;
    if (ids && ids.length && ids.length <= MAIL_BULK_ANNOUNCE_MAX) {
      return ids.map(function (x) { return { addr: 'mail:' + Number(x), fields: { unread: false } }; });
    }
    return [{ addr: 'mail:bulk', fields: { yc_refetch: 1 } }];
  }

  /**
   * Form writes — announce the RECORD whose form rows changed (A12).
   *
   * Array return (getter contract v2): the address is the record, which the
   * draft / submit URL never names; every route it serves answers
   * `link_type` / `link_id`.
   *
   * @param   {object} r  the parsed response body
   * @returns {Array|null}
   */
  function formGetter(r) {
    if (!r || typeof r !== 'object') return null;
    var t = r.link_type;
    var l = r.link_id;
    if (typeof t !== 'string' || !t) return null;
    if (l == null || l === '') return null;
    return [{ addr: 'form:' + t + ':' + l, fields: { yc_refetch: 1 } }];
  }

  /**
   * DELETE /api/forms/draft — the form marker, only when a row was deleted.
   *
   * @param   {object} r  `{status, deleted, form_key, link_type, link_id}`
   * @returns {Array|null}
   */
  function formDiscardGetter(r) {
    if (!r || typeof r !== 'object' || r.deleted !== true) return null;
    return formGetter(r);
  }

  /**
   * POST /api/forms/submissions/submit-draft — the form marker (formGetter),
   * plus `case:<id>` / `contact:<id>` with the patch's `changes` when the
   * submit wrote the record (an empty diff announces no record change).
   */
  function submitDraftGetter(r) {
    var out = formGetter(r) || [];
    var t = r && r.patch_target;
    var ch = r && r.changes;
    if (t && (t.type === 'case' || t.type === 'contact') && t.id != null && t.id !== '' &&
        ch && typeof ch === 'object' && Object.keys(ch).length) {
      out.push({ addr: t.type + ':' + t.id, fields: ch });
    }
    return out.length ? out : null;
  }

  /**
   * Checklist writes — announce the RECORD whose notes-and-lists set changed.
   *
   * Array return (getter contract v2): the address is the list's link, which
   * no URL names. `nested` reads it from the /checkitems echo
   * (`r.checklist`) and from the upsert-items answer's `checklist` (the whole
   * docs list); the list routes answer the list row (or, for the DELETE,
   * its echoed {id, link_type, link}) itself. A re-homing PATCH also names
   * the board the list LEFT (`moved_from`), announced beside its new one.
   * Each address fails closed on its own: an unlinked side is skipped.
   *
   * @param   {boolean} nested
   * @returns {function(object): (Array|null)}
   */
  function checklistGetter(nested) {
    function addrOf(row) {
      if (!row || typeof row !== 'object') return null;
      var t = row.link_type;
      var l = row.link;
      if (typeof t !== 'string' || !t) return null;
      if (l == null || l === '') return null;
      return 'checklist:' + t + ':' + l;
    }
    return function (r) {
      var out = [];
      var now = addrOf(nested ? (r && r.checklist) : r);
      if (now) out.push({ addr: now, fields: { yc_refetch: 1 } });
      var was = nested ? null : addrOf(r && r.moved_from);
      if (was && was !== now) out.push({ addr: was, fields: { yc_refetch: 1 } });
      return out.length ? out : null;
    };
  }

  /**
   * The id is in the URL — announce the need against it.
   *
   * Legacy OBJECT return (getter contract v1): `_sniff` addresses it as
   * `${type}:${urlCapture}`, which is exactly right when the URL names the
   * row. Non-capturing groups in those patterns keep hit[1] on the id.
   *
   * @param   {*}      _r  response body — deliberately unread
   * @param   {string} id  the URL capture
   * @returns {object|null}
   */
  function markerGetter(_r, id) {
    return id ? { yc_refetch: 1 } : null;
  }

  /**
   * Collection-path CREATE: the id exists only in the response body.
   *
   * Array return (getter contract v2), for the same reason the app-settings
   * create matcher uses it — there is no `/:id` segment to capture, so the
   * address has to come from the entry.
   *
   * FAILS CLOSED. A body without the id key announces nothing rather than
   * emitting `appt:undefined`, which would address a row that does not exist
   * and log a message no subscriber can act on. The revive getter is the
   * precedent.
   *
   * @param   {string} idKey 'appt_id' (POST /api/appts) | 'event_id' (POST /api/events)
   * @returns {function(object): (Array|null)}
   */
  function createGetter(idKey) {
    var type = idKey === 'appt_id' ? 'appt' : 'event';
    return function (r) {
      // Both create routes wrap the row under `data` — appts as the service
      // result `{appt_id, appt, appt_date_utc}`, events as the hydrated row
      // itself. `data[idKey]` reads correctly against both.
      var d = r && r.data;
      var id = d && d[idKey];
      if (id == null || id === '') return null;
      return [{ addr: type + ':' + id, fields: { yc_refetch: 1 } }];
    };
  }

  /**
   * Collection-path ACTION whose subject is named in the REQUEST body.
   *
   * `POST /api/appts/cancel` takes `{appt: <id>}` and the sniff never sees a
   * request body — so routes/api.appts.js echoes the service's canonical
   * `appt_id` back in the response purely for this. Same fail-closed rule as
   * createGetter: no id, no message.
   *
   * @param   {string} type 'appt'
   * @returns {function(object): (Array|null)}
   */
  function bodyIdGetter(type) {
    return function (r) {
      var id = r && r.appt_id;
      if (id == null || id === '') return null;
      return [{ addr: type + ':' + id, fields: { yc_refetch: 1 } }];
    };
  }

  /**
   * Reschedule — the one write that touches TWO appointments.
   *
   * "Now" ends the old appt as Rescheduled AND creates a successor; "later"
   * only marks the old one. The route echoes `appt_id` (old) always and
   * `new_appt_id` when there is a successor, so both are announced.
   *
   * Announcing both is belt and braces for TODAY — every reader is a wildcard
   * query view, so either message alone would already trigger the refetch —
   * and correctness for tomorrow, when an entity-scoped `appt:<id>` reader
   * exists. Deduped defensively; the two ids can never actually collide.
   */
  function rescheduleGetter(r) {
    var out = [];
    var seen = Object.create(null);
    var ids = [r && r.appt_id, r && r.new_appt_id];
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      if (id == null || id === '') continue;
      if (seen[String(id)]) continue;
      seen[String(id)] = true;
      out.push({ addr: 'appt:' + id, fields: { yc_refetch: 1 } });
    }
    return out;
  }

  /**
   * Case merge — announce the SURVIVOR, and only on a real merge.
   *
   * Array return (getter contract v2) even though the URL names the survivor:
   * the address comes from `data.survivor_id` because the BODY is the
   * authority on what actually happened. The route builds it from
   * `req.params.id`, so the two agree by construction today; reading the body
   * means a future asymmetry announces the case the server says it merged
   * rather than the one the caller asked about.
   *
   * See the matcher comment for the survivor-only decision and both
   * fail-closed rules.
   *
   * @param   {object} r  `{status:'success', data: <merge plan>}`
   * @returns {Array|null}
   */
  function mergeGetter(r) {
    var d = r && r.data;
    if (!d || typeof d !== 'object') return null;
    /* TRUTHY, not strictly-false (changed Slice 3c). A truthy `dry_run` is a
       preview and stays silent; a MISSING one now announces.

       The old rule was `!== false`, which treated a lost key as a shape change
       and went quiet. That is the wrong side of the asymmetry, and the two
       failure modes are not comparable:

         · a MISSING emit on a real merge reopens the exact HIGH this matcher
           was added to close — a survivor absorbing another case, silently, on
           every open surface, until someone reloads.
         · a WRONG emit on a preview costs one idempotent refetch per open
           surface. The refetch is correct data. Nobody sees a bug.

       So the default for an unrecognised shape is now "announce". The dry-run
       silence itself is unchanged and still deliberate — it is keyed on the
       flag being THERE and true, which is what the producer actually sends
       (caseService.mergeCases:1402, pinned by a producer test). */
    if (d.dry_run) return null;
    var survivor = d.survivor_id;
    if (survivor == null || survivor === '') return null;
    return [{ addr: 'case:' + survivor, fields: { yc_refetch: 1 } }];
  }

  /**
   * Intake create/update — announce the row the response names.
   *
   * Array return (getter contract v2) for the app-settings-create reason: the
   * endpoint is a bare collection path with no `/:id` segment, so the address
   * exists only in the body.
   *
   * `id` is the key both handlers share. The contact handler also echoes
   * `contact_id` (the same value); the case handler has no such alias, so `id`
   * is the one field to read against both.
   *
   * @param   {string} type 'contact' (POST /api/intake/contact)
   *                      | 'case'    (POST /api/intake/case)
   * @returns {function(object): (Array|null)}
   */
  function intakeGetter(type) {
    return function (r) {
      if (!r || typeof r !== 'object') return null;
      // The allow-list, not a denylist: `found` writes nothing, and a future
      // action must be considered before it announces. See the matcher note.
      if (r.action !== 'created' && r.action !== 'updated') return null;
      var id = r.id;
      if (id == null || id === '') return null;
      return [{ addr: type + ':' + id, fields: { yc_refetch: 1 } }];
    };
  }

  /**
   * Document link / unlink — announce the TARGET whose set changed.
   *
   * Array return (getter contract v2), and not because the URL lacks an id:
   * it has one (`/api/documents/:id/links`) and this getter deliberately does
   * NOT use it. The document row is untouched by a link write — only
   * `document_links` changes — so `document:<id>` would be the wrong address
   * and would make the global documents page refetch for a change it cannot
   * see. The entity that changed is the target's link set.
   *
   * Reads the ECHOED `link_type` / `link_id`, which both verbs now return.
   * Fails closed on either being missing: an address built from `undefined`
   * reaches no subscriber and buries a real contract change in a log nobody
   * reads. The route pins the echo on its side.
   *
   * @param   {object} r `{status, ..., link_type, link_id}`
   * @returns {Array|null}
   */
  function docLinkGetter(r) {
    if (!r || typeof r !== 'object') return null;
    var t = r.link_type;
    var i = r.link_id;
    if (typeof t !== 'string' || !t) return null;
    if (i == null || i === '') return null;
    return [{ addr: 'doclink:' + t + ':' + i, fields: { yc_refetch: 1 } }];
  }

  /**
   * Document register (A11X) — announce the NEW row by marker. The route
   * answers `{status, created, document}`; the row's id is the address and
   * the only thing read. Fails closed without a positive id.
   *
   * @param   {object} r `{status, created, document: {id, …}}`
   * @returns {Array|null}
   */
  function registerGetter(r) {
    var d = r && r.document;
    var id = d && typeof d === 'object' ? Number(d.id) : NaN;
    if (!(id > 0)) return null;
    return [{ addr: 'document:' + id, fields: { yc_refetch: 1 } }];
  }

  /**
   * Guided re-link (A11.1) — announce the case's new Dropbox link by VALUE and
   * its document set by marker. See the matcher comment for the fail-closed
   * rules.
   *
   * @param   {object} r `{status, result: {case_id, shared_link, …} | {skipped}}`
   * @returns {Array|null}
   */
  function relinkGetter(r) {
    var x = r && r.result;
    if (!x || typeof x !== 'object' || x.skipped) return null;
    var id = x.case_id;
    if (typeof id !== 'string' || !id) return null;
    if (typeof x.shared_link !== 'string' || !x.shared_link) return null;
    return [
      { addr: 'case:' + id, fields: { case_dropbox: x.shared_link } },
      { addr: 'doclink:case:' + id, fields: { yc_refetch: 1 } },
    ];
  }

  /** Getter for contact-subrecord create/update responses. The returned row
   * owns the recipient id; phone/email force-create may also own a donor id. */
  function contactSubrecordGetter(rowKey, includeDonor) {
    return function (r) {
      var row = r && r[rowKey];
      var recipient = row && row.contact_id;
      var out = [];
      if (recipient != null && recipient !== '') out.push({ addr: 'contact:' + recipient, fields: { yc_refetch: 1 } });
      if (includeDonor) {
        var tf = r && r.transferred_from;
        if (tf && typeof tf === 'object' && !Array.isArray(tf)) {
          var donor = tf.contact_id;
          if (donor != null && donor !== '' && String(donor) !== String(recipient)) {
            out.push({ addr: 'contact:' + donor, fields: { yc_refetch: 1 } });
          }
        }
      }
      return out.length ? out : null;
    };
  }

  openChannel();
  window.YC = YC;
})();
