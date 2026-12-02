/**
 * yc-forms.js — YisraCase Forms Utility Library
 *
 * Provides the YCForm class: init, populate, collect, validate, autosave,
 * save, draft recovery, repeaters, masks, dirty-checking, and view/edit toggle.
 *
 * Usage:
 *   <script src="/js/yc-forms.js"></script>
 *   <script>
 *     const form = new YCForm({ formKey: '...', linkType: '...', ... });
 *     form.init();
 *   </script>
 */

class YCForm {
  /**
   * Whether a stored checkbox value means "ticked". A checkbox's value
   * arrives as a boolean from collect() / a draft, as 0 / 1 from a tinyint
   * column, or as the strings '0' / '1' / 'true' / 'false' from JSON or a
   * query string — so plain truthiness is wrong for '0' and 'false' (both are
   * non-empty strings), and so is `!!String(value)`, which is what populate()
   * did through _formatForDisplay until 2026-11-11: a draft's Restore ticked
   * every box the draft left unticked, and the next Save submitted true.
   */
  static checkboxOn(value) {
    if (value === true || value === 1) return true;
    if (value === false || value === 0 || value === null || value === undefined) return false;
    const s = String(value).trim().toLowerCase();
    return s === '1' || s === 'true' || s === 'on' || s === 'yes';
  }

  constructor(config) {
    this.config = Object.assign({
      formKey:       '',
      formTitle:     '',                 // template title; rides onSubmit workflow initData as form_title
      schemaVersion: 1,
      linkType:      '',
      linkId:        '',
      container:     '',
      dataMode:      'live',             // 'live' = always from entity table; 'snapshot' = from latest submission once one exists
      autosave:      false,
      autosaveMs:    3000,
      readonly:      true,
      external:      false,
      baseUrl:       '',
      submitUrl:     '',             // external mode: where save() POSTs { case_id?, values }
      // D1 server drafts (external mode only). Defaults are OFF, so every
      // existing host keeps localStorage-only drafts with no config change.
      serverDrafts:  false,          // template opted in AND the server said so
      draftUrl:      '',             // POST/DELETE /api/ext/forms/:key/draft
      externalDraft: null,           // the draft the GET payload already carried
      fields:        {},
      repeaters:     {},
      validation:    {},
      endpoints:     {},
      apiMap:        {},
      onSubmit:      {},
      onLoad:        null,
      onSave:        null,
      onError:       null,
    }, config);

    this.el = document.querySelector(this.config.container);
    if (!this.el) {
      console.error(`[YCForm] Container not found: ${this.config.container}`);
      return;
    }

    // State
    this._original = {};           // Snapshot of data at load time (for dirty-checking)
    this._lastAutosaveJson = '';   // JSON string of last autosaved data
    this._autosaveTimer = null;
    this._draftData = null;        // Stored draft from server (for recovery)
    this._submittedData = null;    // Latest submitted row from server
    this._liveData = null;         // Data from the source entity table
    this._draftConflict = false;   // A12: a newer draft arrived over the bus while
                                   // this form held unsaved typing — autosave holds
                                   // until the banner's Restore / Discard (or a save).
    this._lastDraftWrite = 0;      // A12: when this frame last wrote a draft or a submission (echo fence).
    this._extDraftSeen = null;     // External (D1) server drafts: the server draft's updated_at this page last
                                   // saw (the GET's draft, its own last save's answer); null = it holds none.
                                   // Sent as expected_updated_at; the route refuses (409) a save over a draft
                                   // saved since — by the firm, or by the client on another device.
    this._extDraftConflict = false; // ...and that 409 arrived: autosave holds until a reload (or a discard).
    this._draftSeen = null;        // { id, updated_at } of the draft row this form's autosave may
                                   // replace — sent as the draft POST's precondition (null: none held).
    this._userEditSeq = 0;         // Bumped on every TRUSTED user input/change.
                                   // Lets refresh()/save() tell "onLoad wrote this
                                   // field" from "the user typed into it while we
                                   // were awaiting" — see resetBaseline().

    // Capture-phase delegation: sees every field in the form, including repeater
    // rows created later. Synthetic events (isTrusted === false) are ignored on
    // purpose — only a human counts as a user edit.
    // NB: assumes repeater containers live inside this.el. All current ones do.
    const bump = (e) => { if (e.isTrusted) this._userEditSeq++; };
    this.el.addEventListener('input', bump, true);
    this.el.addEventListener('change', bump, true);

    // DOM refs
    this._headerEl = document.querySelector('.yc-form-header');
    this._toggleInput = document.getElementById('toggleBtn');
    this._toggleLabel = document.getElementById('toggleLabel');
    this._warningEl = document.getElementById('warning');
    this._saveStatusEl = document.getElementById('saveStatus');
    this._saveBtnEl = document.getElementById('saveBtn');
    this._draftBannerEl = document.getElementById('draftBanner');
    
    // Expose for parent page access (dirty-check, populate push)
    window.ycForm = this;
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // INIT
  // ═══════════════════════════════════════════════════════════════════════════

  async init() {
    try {
      // 0. Show loading overlay
      this._showLoading(true);

      // 1. Set up toggle
      this._setupToggle();

      // 2. Set up masks
      this._setupMasks();

      // 2b. Single-field format validation on focus loss (D4 A2)
      this._setupBlurValidation();

      // 2c. Keystroke filter for type=number inputs (D4 A3)
      this._setupNumberGuard();

      // 3. Auto-inject textarea counters
      this._setupTextareaCounters();

      // 4. Set up repeater add/remove buttons
      this._setupRepeaters();

      // 5. Set up conditional logic
      this._setupConditionals();

      // 5b. Set up tag inputs
      this._setupTagInputs();

      // 5c. Set up locked field click messages
      this._setupLockedFieldMessages();

      // 5d. Copy-on-click for view mode (delegated — covers repeater rows
      // created later). No-op on forms that never enter .yc-readonly.
      this._setupCopyOnView();

      // 6. Apply initial readonly state
      this.setReadonly(this.config.readonly);

// 7. Fetch live data — prefer parent's entityData, fall back to API
// N4 (X2.1): `&& !this.config.external` is defence in depth. External mode is
// unreachable here today because projectDefinition never emits `endpoints`, so
// this whole block is skipped — but if a future projection change ever let one
// through, external mode would silently become a fetcher of authed staff URLs.
// Cheaper to state the invariant than to rely on a distant allowlist holding.
if (this.config.endpoints.load && !this.config.external) {
  try {
    let loadResult = null;

    // Check parent for pre-fetched entity data
    if (!this.config.external) {
      try {
        const P = window.parent;
        const path = this.config.endpoints.load.path;
        if (P.entityData && path && P.entityData[path]) {
          // Wrong-entity guard: an injected/embedded form whose linkId differs
          // from the parent's open entity must NOT populate from the parent's
          // data. Derive the PK column from linkType (case → case_id,
          // contact → contact_id, …). If the parent's entity object carries
          // that PK and it doesn't loosely equal our linkId (!= — string/
          // number tolerant), skip the fast-path and fall through to the API
          // fetch below. Entities without the PK property keep the old
          // behavior (all five existing forms' ids always match today).
          const entity = P.entityData[path];
          const pk = this.config.linkType + '_id';
          const wrongEntity = entity && typeof entity === 'object' &&
                              (pk in entity) && entity[pk] != this.config.linkId;
          if (!wrongEntity) {
            loadResult = P.entityData;
          }
        }
      } catch (_) { /* cross-origin or no parent */ }
    }

    // Fall back to API call if parent data wasn't available
    if (!loadResult) {
      loadResult = await this._api(
        this.config.endpoints.load.url,
        this.config.endpoints.load.method || 'GET'
      );
    }
    

    const path = this.config.endpoints.load.path;
    if (path && loadResult[path]) {
      this._liveData = loadResult[path];
    } else {
      this._liveData = loadResult.data || loadResult;
    }
    this._loadResult = loadResult;
  } catch (err) {
    console.warn('[YCForm] Could not load live data:', err);
    this._liveData = null;
  }
}

      // 8. Fetch latest draft + submission.
      //    External mode (X2): /api/forms/latest is an authed staff route —
      //    external drafts were localStorage-only (EXTERNAL_FORMS_DESIGN
      //    §5.3 item 8; anonymous server drafts would collide globally on the
      //    draft_key generated column). The localStorage record carries the
      //    same { data, updated_at, schema_version } shape, so the banner /
      //    restore / version-warning machinery below runs unchanged.
      //
      //    D1: a template may opt into SERVER drafts (external.serverDrafts),
      //    in which case the one /api/ext GET already carried the server
      //    record and there are two candidates. No extra request — the
      //    renderer threads it in as config.externalDraft.
      let latest = { submitted: null, draft: null };
      if (this.config.external) {
        latest.draft = this.config.serverDrafts
          ? this._pickExternalDraft(this.config.externalDraft, this._readLocalDraft())
          : this._readLocalDraft();
      } else {
        try {
          latest = await this._api(
            `/api/forms/latest?form_key=${encodeURIComponent(this.config.formKey)}&link_type=${encodeURIComponent(this.config.linkType)}&link_id=${encodeURIComponent(this.config.linkId)}`,
            'GET'
          );
        } catch (err) {
          console.warn('[YCForm] Could not fetch form submissions:', err);
        }
      }
      this._submittedData = latest.submitted;
      this._draftData = latest.draft;
      if (!this.config.external) this._draftSeen = YCForm._draftRef(latest.draft);
      else if (this.config.serverDrafts) {
        // The SERVER row's stamp (not the picked candidate's: a newer device-local
        // copy may have won the pick, but the precondition names the server row).
        const sd = this.config.externalDraft;
        this._extDraftSeen = sd && sd.updated_at != null ? sd.updated_at : null;
      }

      // 9. Decide what data to populate
      const dataSource = this._resolveDataSource();

      // 10. Populate
      this.populate(dataSource);

      // 11. Show save status from latest submission
      this._showLastSaved();

      // 11b. Show snapshot banner (persistent for snapshot-mode forms)
      this._showSnapshotBanner();

      // 12. Start autosave listener if enabled
      if (this.config.autosave) {
        this._startAutosave();
      }

      // 13. Callback (may be async — e.g., resolver calls for extra data)
      if (this.config.onLoad) {
        await this.config.onLoad(dataSource);
      }

      // 13c. Re-baseline after onLoad (it may have modified field values)
      this.resetBaseline();

      // 13b. Re-evaluate conditionals now that data is populated
      //      (initial evaluation in _setupConditionals ran before populate)
      this._evaluateConditionals();

      // 13d. Listen for this record's form writes from other frames (A12).
      //     A host that loads yc-sync.js late calls _setupSync() again.
      this._initDone = true;
      this._setupSync();

      // 14. Hide loading
      this._showLoading(false);

    } catch (err) {
      console.error('[YCForm] init error:', err);
      this._showLoading(false);
      if (this.config.onError) this.config.onError(err);
    }
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // DATA SOURCE RESOLUTION
  // ═══════════════════════════════════════════════════════════════════════════

  _resolveDataSource() {
    const draft = this._draftData;
    const submitted = this._submittedData;
    const live = this._mergeApiData(this._liveData);
    const submittedData = submitted ? (typeof submitted.data === 'string' ? JSON.parse(submitted.data) : submitted.data) : null;
    const isSnapshot = this.config.dataMode === 'snapshot';

    // Determine the "base" data (what we show if there's no draft to recover)
    let base;
    if (isSnapshot) {
      // Snapshot mode: once a submission exists, it IS the truth.
      // Only use live data as pre-fill when no submission exists yet.
      base = submittedData || live || {};
    } else {
      // Live mode: always start from the entity table.
      // Submissions are just history.
      base = live || {};
    }

    // Draft recovery check
    if (draft) {
      const draftTime = new Date(draft.updated_at).getTime();
      const submittedTime = submitted ? new Date(submitted.updated_at).getTime() : 0;

      if (draftTime > submittedTime) {
        // Draft is newer than latest submission (or no submission exists)
        this._showDraftBanner(draft, submitted);
      }
      // Either way, default to base data — user clicks "Restore" to load draft
    }

    return base;
  }

  /**
   * Apply apiMap to translate API field names to form field names.
   */
  _mergeApiData(apiData) {
    if (!apiData) return null;
    const mapped = {};
    const reverseMap = {};

    // Build reverse map: apiFieldName → formFieldName
    for (const [apiName, formName] of Object.entries(this.config.apiMap)) {
      reverseMap[apiName] = formName;
    }

    for (const [key, value] of Object.entries(apiData)) {
      const formName = reverseMap[key] || key;
      mapped[formName] = value;
    }
    return mapped;
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // DRAFT BANNER
  // ═══════════════════════════════════════════════════════════════════════════

  _showDraftBanner(draft, submitted) {
    if (!this._draftBannerEl) return;

    const timestampEl = document.getElementById('draftTimestamp');
    const restoreBtn = document.getElementById('draftRestore');
    const discardBtn = document.getElementById('draftDiscard');
    const bannerText = this._draftBannerEl.querySelector('span');

    // Format timestamp
    const dt = new Date(draft.updated_at);
    if (timestampEl) timestampEl.textContent = dt.toLocaleString();

    // Schema version mismatch warning
    if (draft.schema_version !== this.config.schemaVersion) {
      let warningEl = this._draftBannerEl.querySelector('.yc-draft-warning');
      if (!warningEl) {
        warningEl = document.createElement('div');
        warningEl.className = 'yc-draft-warning';
        this._draftBannerEl.appendChild(warningEl);
      }
      warningEl.textContent = 'This draft was saved with an older version of this form.';
    }

    // Set appropriate banner text
    if (!submitted) {
      if (bannerText) bannerText.innerHTML = `You have an unsaved draft from <strong>${dt.toLocaleString()}</strong>`;
    }

    // Restore button
    if (restoreBtn) {
      restoreBtn.onclick = () => {
        const draftPayload = typeof draft.data === 'string' ? JSON.parse(draft.data) : draft.data;
        // populate() ends with resetBaseline(), which would make the restored
        // draft the clean state — save() would then see an empty diff and
        // silently never submit ("No changes to save"). Keep the baseline at
        // the pre-restore state so the form is honestly dirty after restore.
        const prevOriginal = this._original;
        const prevAutosaveJson = this._lastAutosaveJson;
        this.populate(draftPayload);
        this._original = prevOriginal;
        this._lastAutosaveJson = prevAutosaveJson;
        this.el.classList.add('yc-dirty');
        this._markChangedFields();
        // populate() alone doesn't re-evaluate conditionals (init does it in
        // step 13b) — restored values may show/hide sections.
        this._evaluateConditionals();
        this._draftConflict = false;   // A12: the newer draft is the form's now
        if (!this.config.external) this._draftSeen = YCForm._draftRef(draft);   // its row is the one autosave replaces
        this._draftBannerEl.style.display = 'none';
      };
    }

    // Discard button
    if (discardBtn) {
      discardBtn.onclick = async () => {
        if (this.config.external) {
          // D1: when the server holds a draft, discard means BOTH — leaving
          // the server row would resurrect the discarded answers on the next
          // device (or the next reload). Best-effort: a failed DELETE must
          // not leave the banner up, and the local clear happens either way.
          if (this.config.serverDrafts && this.config.linkId) {
            try {
              await this._api(
                `${this.config.draftUrl}?case_id=${encodeURIComponent(this.config.linkId)}`,
                'DELETE'
              );
              this._extDraftSeen = null;           // no row: the next autosave expects none
              this._extDraftConflict = false;      // the newer draft is gone with it
            } catch (err) {
              console.warn('[YCForm] Server draft discard failed:', err);
            }
          }
          this._clearLocalDraft();                 // X2: localStorage draft
        } else {
          try {
            await this._api(
              `/api/forms/draft?form_key=${encodeURIComponent(this.config.formKey)}&link_type=${encodeURIComponent(this.config.linkType)}&link_id=${encodeURIComponent(this.config.linkId)}`,
              'DELETE'
            );
          } catch (err) {
            console.warn('[YCForm] Draft discard failed:', err);
          }
        }
        this._draftData = null;
        this._draftConflict = false;   // A12: the newer draft is gone
        this._draftBannerEl.style.display = 'none';
      };
    }

    this._draftBannerEl.style.display = 'flex';
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // POPULATE
  // ═══════════════════════════════════════════════════════════════════════════

  populate(data) {
    if (!data || typeof data !== 'object') data = {};
    const parsed = typeof data === 'string' ? JSON.parse(data) : data;

    // Populate regular fields
    for (const [fieldName, fieldConfig] of Object.entries(this.config.fields)) {
      const el = this.el.querySelector(fieldConfig.el);
      if (!el) continue;

      let value = parsed[fieldName];
      if (value === undefined || value === null) value = '';

      // A checkbox is read from the RAW value (checkboxOn): _formatForDisplay
      // would turn false / 0 into a non-empty string and tick the box.
      if (fieldConfig.type === 'checkbox') {
        el.checked = YCForm.checkboxOn(value);
        continue;
      }

      // Format value for display
      value = this._formatForDisplay(value, fieldConfig);

      if (fieldConfig.type === 'select') {
        el.value = value;
      } else if (fieldConfig.type === 'radio') {
        const radios = this.el.querySelectorAll(`input[name="${el.getAttribute('name')}"]`);
        radios.forEach(r => { r.checked = r.value === String(value); });
      } else if (fieldConfig.type === 'tags') {
        this._setTags(fieldName, String(value));
      } else if (fieldConfig.type === 'checkgroup') {
        this._setCheckgroup(el, String(value));
      } else {
        el.value = value;
      }
    }

    // Populate repeaters
    for (const [repKey, repConfig] of Object.entries(this.config.repeaters)) {
      const items = parsed[repKey];
      if (!Array.isArray(items)) continue;

      // Clear existing items
      const container = document.querySelector(repConfig.container);
      if (!container) continue;
      container.querySelectorAll('.yc-repeater-item').forEach(el => el.remove());

      // Add items
      items.forEach(itemData => {
        this._addRepeaterItemWithData(repKey, itemData);
      });
    }

    // Everything written above is machine-written, so it IS the clean state.
    this.resetBaseline();

    // Tell layered UI that field VALUES were replaced wholesale. populate()
    // writes the DOM directly, so NO input/change event fires — a consumer
    // that only watches user gestures cannot see a draft restore at all, and
    // 'yc:conditionals' is useless as a substitute because it also fires on
    // every keystroke. Low-frequency by construction: init step 10, the draft
    // banner's Restore, and refreshFromParent. Purely informational — nothing
    // in yc-forms listens, and a form with no listener pays one dispatch.
    this.el.dispatchEvent(new CustomEvent('yc:populated', { bubbles: true }));
  }


  /**
   * Re-load from data the parent just refreshed, WITHOUT destroying user input.
   *
   * Mirrors init() steps 10 → 13 → 13c → 13b — the ONLY ordering in which onLoad's
   * field writes land BEFORE the dirty baseline is taken. The parent pages used to
   * inline this by hand and dropped both the `await` and the re-baseline, so every
   * value an onLoad computed (debtor_name, derived dates, the awaited attorney
   * lookup) landed after the baseline and the form reported dirty forever — on a
   * form nobody had touched. Call this instead of hand-rolling the sequence.
   *
   * @param {object}  [opts]
   * @param {*}       [opts.liveData]    fresh entity row → this._liveData
   * @param {*}       [opts.loadResult]  fresh full parent payload → this._loadResult
   * @param {boolean} [opts.force=false] repopulate even if dirty. ONLY for a
   *                                     post-save refresh, where the pending
   *                                     changes ARE the ones just persisted.
   * @returns {Promise<'skipped-dirty'|'kept-user-edits'|'refreshed'>}
   */
  async refresh(opts = {}) {
    // Unsaved edits pending: populate() would overwrite them in the DOM. Never clobber.
    if (!opts.force && this.isDirty()) return 'skipped-dirty';

    if (opts.liveData != null) this._liveData = opts.liveData;
    if (opts.loadResult != null) this._loadResult = opts.loadResult;

    const seq = this._userEditSeq;

    this.populate(this._resolveDataSource());               // 10 (also baselines)

    if (this.config.onLoad) {
      await this.config.onLoad(this._resolveDataSource());  // 13 — AWAITED
    }

    // The await above is a window in which the user can type into the form we just
    // repopulated. If they did, re-baselining would swallow that edit permanently:
    // invisible to isDirty(), to autosave, and to versionGuard's recovery. Leave the
    // form dirty instead — a cosmetic false-positive beats discarding someone's work.
    if (this._userEditSeq !== seq) {
      this._evaluateConditionals();
      return 'kept-user-edits';
    }

    this.resetBaseline();                                   // 13c
    this._evaluateConditionals();                           // 13b
    return 'refreshed';
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // COLLECT — gather all current field values
  // ═══════════════════════════════════════════════════════════════════════════

  collect() {
    const data = {};

    // Regular fields — ALL fields are collected, including hidden and readonly
    for (const [fieldName, fieldConfig] of Object.entries(this.config.fields)) {
      const el = this.el.querySelector(fieldConfig.el);
      if (!el) continue;

      if (fieldConfig.type === 'checkbox') {
        data[fieldName] = el.checked;
      } else if (fieldConfig.type === 'radio') {
        const checked = this.el.querySelector(`input[name="${el.getAttribute('name')}"]:checked`);
        data[fieldName] = checked ? checked.value : '';
      } else if (fieldConfig.type === 'tags') {
        data[fieldName] = this._getTags(fieldName);
      } else if (fieldConfig.type === 'checkgroup') {
        data[fieldName] = this._getCheckgroup(el);
      } else {
        let val = el.value;
        // Strip mask formatting for raw value
        val = this._stripMask(val, fieldConfig);
        data[fieldName] = val;
      }
    }

    // Repeaters
    for (const [repKey, repConfig] of Object.entries(this.config.repeaters)) {
      const container = document.querySelector(repConfig.container);
      if (!container) continue;

      const items = [];
      container.querySelectorAll('.yc-repeater-item').forEach(itemEl => {
        const item = {};
        for (const [fName, fConfig] of Object.entries(repConfig.fields)) {
          const input = itemEl.querySelector(`[name="${fName}"]`);
          if (input) {
            item[fName] = fConfig.type === 'checkbox' ? input.checked : input.value;
          }
        }
        items.push(item);
      });
      data[repKey] = items;
    }

    return data;
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // DIRTY CHECKING & DIFF
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Re-baseline dirty tracking to the form's CURRENT field values.
   *
   * isDirty() is `collect() !== _original`. ANY value written after the last
   * snapshot — an onLoad computing a derived date, a select whose options land
   * late, an async lookup resolving — makes a form nobody touched report dirty
   * forever. Call this once those writes have settled and the form is honestly
   * clean again.
   *
   * Sets BOTH _original (isDirty/getDiff) and _lastAutosaveJson (autosaveTick),
   * or the next keystroke autosaves a draft full of machine-computed values.
   *
   * ONLY call when the current values are known to be machine-written. Baselining
   * over a user's pending edit makes that edit invisible to isDirty(), to autosave,
   * AND to versionGuard's unsaved-work preservation — i.e. silently discarded.
   * refresh() and save() fence this with _userEditSeq; do the same at any new
   * call site.
   */
  resetBaseline() {
    this._original = JSON.parse(JSON.stringify(this.collect()));
    this._lastAutosaveJson = JSON.stringify(this._original);
    this.el.classList.remove('yc-dirty');
    this.el.querySelectorAll('.yc-changed').forEach(el => el.classList.remove('yc-changed'));
  }

  isDirty() {
    return JSON.stringify(this.collect()) !== JSON.stringify(this._original);
  }

  getDiff() {
    const current = this.collect();
    const diff = {};

    for (const key of Object.keys(current)) {
      const oldVal = this._original[key];
      const newVal = current[key];

      // Deep compare for arrays/objects (repeaters)
      if (JSON.stringify(oldVal) !== JSON.stringify(newVal)) {
        diff[key] = [oldVal === undefined ? null : oldVal, newVal];
      }
    }

    return diff;
  }

  /**
   * Is this form field backed by a date control?
   *
   * Two sources, because they disagree: config.type is 'date' for date inputs
   * but 'text' for datetime-local (render.html's YC_TYPE maps schema
   * 'datetime' -> 'text' and lets YCForm auto-detect the element, same as
   * _formatForDisplay does). So check the config first, then the live element.
   *
   * Used ONLY by the PATCH builders — see _buildPatchPayload.
   */
  _isDateField(fieldName) {
    const fc = this.config.fields[fieldName];
    if (!fc) return false;
    if (fc.type === 'date') return true;
    const el = this.el.querySelector(fc.el);
    return !!(el && (el.type === 'date' || el.type === 'datetime-local'));
  }

  /**
   * A cleared date input yields ''. Sent to a MySQL DATE column under the
   * server's non-strict sql_mode that becomes '0000-00-00', which reads back
   * as 1899-11-30 and is then indistinguishable from a real date — and, being
   * non-empty, permanently suppresses render.html's fill-when-empty `derive`
   * rules on that field. Send null instead.
   *
   * Server-side lib/blankDateToNull.js is the authoritative guard; this is the
   * belt that keeps the wire honest. Non-date fields keep '' — it is a
   * legitimate value for a varchar.
   */
  _nullIfBlankDate(fieldName, value) {
    if (value !== '' && value !== null && value !== undefined) return value;
    return this._isDateField(fieldName) ? null : value;
  }

  /**
   * Build the PATCH payload: only changed fields, excluding readonly fields.
   * Uses reverse apiMap to convert form field names back to API column names.
   */
  _buildPatchPayload() {
    const diff = this.getDiff();
    const payload = {};

    // Build forward map: formFieldName → apiFieldName
    const forwardMap = {};
    for (const [apiName, formName] of Object.entries(this.config.apiMap)) {
      forwardMap[formName] = apiName;
    }

    for (const [fieldName, [_oldVal, newVal]] of Object.entries(diff)) {
      // Skip readonly fields
      const fieldConfig = this.config.fields[fieldName];
      if (fieldConfig && fieldConfig.readonly) continue;

      // Map back to API column name
      const apiName = forwardMap[fieldName] || fieldName;
      payload[apiName] = this._nullIfBlankDate(fieldName, newVal);
    }

    return payload;
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // VALIDATION
  // ═══════════════════════════════════════════════════════════════════════════

  validate() {
    let isValid = true;
    let firstUndisplayed = null;

    // Clear all errors first
    this.el.querySelectorAll('.yc-error').forEach(el => {
      el.classList.remove('visible');
      el.textContent = '';
    });

    for (const [fieldName, rules] of Object.entries(this.config.validation)) {
      const r = this._evaluateField(fieldName, rules);
      if (!r) continue;

      if (r.error) {
        isValid = false;
        if (r.errorEl) {
          r.errorEl.textContent = r.error;
          r.errorEl.classList.add('visible');
        } else if (!firstUndisplayed) {
          // No .yc-error element in this field's markup — remember it so we
          // can surface the message some other way instead of a silently
          // dead Save button.
          firstUndisplayed = { fieldName, error: r.error };
        }
      }
    }

    // Never fail validation invisibly: if any error had nowhere to render,
    // toast it; otherwise a generic nudge toward the highlighted fields.
    if (!isValid) {
      if (firstUndisplayed) {
        this._toast('error', firstUndisplayed.fieldName.replace(/_/g, ' '), firstUndisplayed.error);
      } else {
        this._toast('error', 'Please fix the highlighted fields');
      }
    }

    return isValid;
  }

  /**
   * Evaluate ONE field against a rules object — the loop body validate() ran
   * inline before D4, extracted verbatim so the on-blur path (A2) reuses the
   * SAME value extraction, rule cascade and error-element lookup instead of
   * growing a second validation system. Returns null when the field has no
   * config or no element in the DOM; otherwise { el, errorEl, error } with
   * error === null when every rule passed. Does NOT paint: validate() clears
   * everything then paints its whole scope, validateFieldOnBlur() paints one
   * field's own .yc-error and nothing else — the painting policy is the
   * difference between the two callers, so it lives in them.
   */
  _evaluateField(fieldName, rules) {
    const fieldConfig = this.config.fields[fieldName];
    if (!fieldConfig) return null;

    const el = this.el.querySelector(fieldConfig.el);
    if (!el) return null;

    // Extract the value the same way collect() does. Reading el.value
    // directly is wrong for: radio (first radio's value attr regardless of
    // checked state — required always passed), checkgroup (container has no
    // value), tags (original element is hidden/empty), checkbox (checked
    // state matters, not value).
    let raw;
    if (fieldConfig.type === 'checkbox') {
      raw = el.checked ? 'true' : '';
    } else if (fieldConfig.type === 'radio') {
      const checked = this.el.querySelector(`input[name="${el.getAttribute('name')}"]:checked`);
      raw = checked ? checked.value : '';
    } else if (fieldConfig.type === 'tags') {
      raw = this._getTags(fieldName);
    } else if (fieldConfig.type === 'checkgroup') {
      raw = this._getCheckgroup(el);
    } else {
      raw = el.value;
    }
    const value = String(raw).trim();
    const wrapper = el.closest('.yc-field');
    const errorEl = wrapper
      ? wrapper.querySelector('.yc-error')
      : el.parentElement.querySelector('.yc-error');
    let error = null;

    // Required
    if (rules.required && !value) {
      error = 'This field is required';
    }

    // Min length
    if (!error && rules.minLength && value.length > 0 && value.length < rules.minLength) {
      error = `Minimum ${rules.minLength} characters`;
    }

    // Max length
    if (!error && rules.maxLength && value.length > rules.maxLength) {
      error = `Maximum ${rules.maxLength} characters`;
    }

    // Email
    if (!error && rules.email && value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      error = 'Enter a valid email address';
    }

    // Pattern
    if (!error && rules.pattern && value && !rules.pattern.test(value)) {
      error = rules.patternMessage || 'Invalid format';
    }

    // Mask validation
    if (!error && rules.mask && value) {
      const maskValid = this._validateMask(value, rules.mask);
      if (!maskValid) {
        error = `Invalid ${rules.mask} format`;
      }
    }

    // Number (D4 A3): strict plain-decimal format first — a native
    // type=number input sanitizes most junk to '' but scientific notation
    // ("1e9") is a valid floating-point string and pasted values bypass the
    // keystroke filter entirely — then the DECLARED bounds only. Never
    // invents a bound: a loaded negative on a field whose author set no min
    // must not block Save.
    if (!error && rules.number && value) {
      if (!/^-?(\d+(\.\d+)?|\.\d+)$/.test(value)) {
        error = 'Enter a valid number';
      } else {
        const num = parseFloat(value);
        if (rules.number.min != null && num < Number(rules.number.min)) {
          error = `Must be at least ${rules.number.min}`;
        } else if (rules.number.max != null && num > Number(rules.number.max)) {
          error = `Must be at most ${rules.number.max}`;
        }
      }
    }

    // Custom
    if (!error && rules.custom) {
      const customResult = rules.custom(value, this.collect());
      if (customResult !== true) {
        error = customResult || 'Invalid value';
      }
    }

    return { el, errorEl, error };
  }

  /**
   * D4 A2 — validate ONE field's FORMAT rules and paint (or clear) only that
   * field's own .yc-error. Format rules = mask, email, pattern, number: the
   * "the value you typed is malformed" class, judgeable from this field
   * alone the moment focus leaves it. Deliberately excluded:
   *   required / requiredWhen(custom) — completeness rules; erroring a blank
   *     field on tab-through is the nagging A2 forbids, and the card gate /
   *     Save remain the backstop for them;
   *   minLength/maxLength — untouched to keep hand-built hosts byte-stable
   *     (maxlength is already a native attribute; minLength mid-typing is a
   *     judgment call this slice doesn't need to make);
   *   custom — may read OTHER fields (via collect()), so it can fire before
   *     the user has reached those fields; gate-only keeps it honest.
   * Empty value ⇒ every format rule passes ⇒ any prior error CLEARS — a
   * blank optional field is never nagged, and deleting a bad value is a fix.
   */
  validateFieldOnBlur(fieldName) {
    const all = this.config.validation[fieldName];
    if (!all) return true;
    const sub = {};
    for (const k of ['mask', 'email', 'pattern', 'patternMessage', 'number']) {
      if (all[k] !== undefined) sub[k] = all[k];
    }
    if (!Object.keys(sub).some((k) => k !== 'patternMessage')) return true;
    const r = this._evaluateField(fieldName, sub);
    if (!r) return true;
    if (r.errorEl) {
      if (r.error) {
        r.errorEl.textContent = r.error;
        r.errorEl.classList.add('visible');
      } else {
        r.errorEl.textContent = '';
        r.errorEl.classList.remove('visible');
      }
    }
    return !r.error;
  }

  /**
   * D4 A2 wiring. `focusout` and NOT `change`, deliberately:
   *   - focusout bubbles (blur doesn't), so one delegated listener covers
   *     repeater rows created later — the constructor's bump() pattern;
   *   - it fires AFTER the element's own 'blur' listener, so the mask
   *     formatter (_applyMaskListeners) has already reformatted the value
   *     this judges;
   *   - it fires AFTER 'change', so it cannot interleave with the two
   *     consumers change already has (the conditional engine's re-eval and
   *     render.html's card auto-advance) — no shared event, no interaction
   *     to reason about. Auto-advance additionally type-guards to
   *     radio/select/checkbox, none of which carry format rules, so even a
   *     shared event couldn't advance on a text blur — but not sharing is
   *     the stronger guarantee;
   *   - unlike change it also fires when a restored draft's pre-filled bad
   *     value is merely tabbed through, which is exactly when a client
   *     should learn the phone number they saved last week is junk.
   * Non-control targets (the Next button, dots) bail on the matches() check
   * before any per-field work.
   */
  _setupBlurValidation() {
    this.el.addEventListener('focusout', (e) => {
      const t = e.target;
      if (!t || !t.matches || !t.matches('input, select, textarea')) return;
      const name = t.getAttribute('name');
      if (name && this.config.fields[name]
          && this.el.querySelector(this.config.fields[name].el) === t) {
        this.validateFieldOnBlur(name);
        return;
      }
      // Hand-built hosts may register fields by id selector — scan only the
      // rule-carrying fields (a field without rules cannot error).
      for (const [fn, fc] of Object.entries(this.config.fields)) {
        if (!this.config.validation[fn]) continue;
        if (this.el.querySelector(fc.el) === t) { this.validateFieldOnBlur(fn); return; }
      }
    });
  }

  /**
   * D4 A3 — keystroke filter for every type=number input under this form
   * (delegated, so repeater clones are covered). Blocks the characters a
   * native number input ACCEPTS but this application never wants typed:
   * 'e'/'E' (scientific notation) and '+' always; '-' unless the element's
   * own min attribute declares negatives legal (min < 0 — render.html writes
   * the attribute from the definition, hand-built markup declares its own).
   * Attribute-driven on purpose: the DOM is the one source both generated
   * and hand-built inputs share. Modifier chords (Ctrl/Cmd/Alt) pass —
   * shortcuts are not typing. Paste bypasses keystrokes entirely; the
   * `number` validation rule (blur + gate) is the backstop for that.
   */
  _setupNumberGuard() {
    this.el.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target;
      if (!t || t.tagName !== 'INPUT' || t.type !== 'number') return;
      if (e.key === 'e' || e.key === 'E' || e.key === '+') { e.preventDefault(); return; }
      if (e.key === '-') {
        const min = parseFloat(t.getAttribute('min'));
        if (!(isFinite(min) && min < 0)) e.preventDefault();
      }
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SAVE (explicit)
  // ═══════════════════════════════════════════════════════════════════════════

  async save() {
    // Guard against double-click
    if (this._saving) return;

    // 1. Validate
    if (!this.validate()) return;

    // 2. Check for changes
    const diff = this.getDiff();
    if (Object.keys(diff).length === 0) {
      this._toast('success', 'No changes to save');
      if (this.config.readonly) this.setReadonly(true);
      return;
    }

    this._saving = true;
    this._showLoading(true);

    try {
      this._showStatus('Saving...', true);

      // 3. PATCH to real table (if configured)
      if (this.config.onSubmit.patch) {
        const patchPayload = this._buildPatchPayload();
        if (Object.keys(patchPayload).length > 0) {
          await this._api(
            this.config.onSubmit.patch.url,
            this.config.onSubmit.patch.method || 'PATCH',
            patchPayload
          );
        }
      }

      // 4. Record submission. External mode (X2): the authed /api/forms/submit
      //    is unreachable and its body shape (client-named link_type/link_id)
      //    is exactly what the external surface must never accept — the
      //    external route takes { case_id?, values } and resolves linkage
      //    server-side (EXTERNAL_FORMS_DESIGN §2 inversion rule). Its success
      //    body is minimal ({ status }), so external submitResult carries no
      //    id/version — every later consumer is internal-gated.
      let submitResult;
      if (this.config.external) {
        const extBody = { values: this.collect() };
        if (this.config.linkId) extBody.case_id = this.config.linkId;
        submitResult = await this._api(this.config.submitUrl, 'POST', extBody);
        this._clearLocalDraft();                   // 4b equivalent
      } else {
        submitResult = await this._api('/api/forms/submit', 'POST', {
          form_key:       this.config.formKey,
          link_type:      this.config.linkType,
          link_id:        this.config.linkId,
          schema_version: this.config.schemaVersion,
          data:           this.collect(),
        });

        // 4b. Clean up the now-superseded draft row (non-blocking). Leaving it
        // keeps dead rows around and invites a confusing draft banner on a
        // timestamp tie.
        this._api(
          `/api/forms/draft?form_key=${encodeURIComponent(this.config.formKey)}&link_type=${encodeURIComponent(this.config.linkType)}&link_id=${encodeURIComponent(this.config.linkId)}`,
          'DELETE'
        ).catch(err => console.warn('[YCForm] Draft cleanup failed (non-blocking):', err));
      }
      this._draftData = null;
      this._draftConflict = false;   // A12: a save supersedes any pending draft
      if (this._draftBannerEl) this._draftBannerEl.style.display = 'none';


      // 5. Trigger workflow(s) (if configured, fire-and-forget).
      //    X3.4: `onSubmit.workflows` (1–3 entries) beside the legacy
      //    singular `workflow` — every entry fires with the same assembly,
      //    each with its OWN initData overrides; failures are independent
      //    and non-blocking. Mirrored exactly by the external route.
      const wfList = Array.isArray(this.config.onSubmit.workflows)
        ? this.config.onSubmit.workflows
        : (this.config.onSubmit.workflow ? [this.config.onSubmit.workflow] : []);
      const wfValues = wfList.length ? this.collect() : null;
      for (const wfConfig of wfList) {
        // Spread form data as top-level vars so workflow can use {{fieldName}} directly.
        // System fields override any collisions. Custom initData overrides form data.
        const initData = Object.assign(
          {},
          wfValues,                      // form field values as base
          wfConfig.initData || {},       // custom overrides from config
          {                              // system fields always win
            form_key:      this.config.formKey,
            // The template's human title, so a SHARED workflow can name the
            // form it is reporting on without per-form initData. Mirrors the
            // external route. Hand-written form hosts that pass no formTitle
            // send '' and the workflow falls back to the key.
            form_title:    this.config.formTitle || '',
            link_type:     this.config.linkType,
            link_id:       this.config.linkId,
            submission_id: submitResult.id,
            // X5.1: per-form "archive as PDF" flag. Always present (true or
            // false) so a workflow gate reads a defined variable. Mirrors the
            // external route exactly.
            make_pdf:      !!this.config.onSubmit.pdf,
            // The collected values as ONE object, mirroring the external
            // route's `_values`. A shared workflow's custom_code step sees
            // only its explicit `input`, so without this a wf40-style generic
            // formatter dispatched from the INTERNAL surface has nothing to
            // format. Assigned last: it wins over any field or initData key
            // that happened to be named _values.
            _values:       wfValues,
          }
        );
        this._api(`/workflows/${wfConfig.id}/start`, 'POST', initData).catch(err => {
          console.warn('[YCForm] Workflow trigger failed (non-blocking):', err);
        });
      }

      // 6. Log the diff (internal only — /api/log is an authed staff route;
      //    the external route records the submission itself)
      if (!this.config.external) try {
        await this._api('/api/log', 'POST', {
          type:      'form',
          link_type: this.config.linkType,
          link_id:   this.config.linkId,
          by:        0,
          data: JSON.stringify({
            form_key: this.config.formKey,
            action:   'form_submit',
            version:  submitResult.version,
            changes:  JSON.stringify(diff),
          }),
        });
      } catch (err) {
        console.warn('[YCForm] Audit log failed (non-blocking):', err);
      }

      // 7. Reset state
      this.resetBaseline();

      // 8. Update status
      this._showStatus('Saved just now');

      // 8b. Update submission metadata for snapshot banner (internal only —
      //     the external success body deliberately carries no id/version)
      if (!this.config.external) {
        let currentUserName = null;
        try {
          currentUserName = window.parent.firmData?.currentUser?.user_name || null;
        } catch (_) { /* cross-origin */ }

        this._submittedData = {
          version: submitResult.version,
          updated_at: submitResult.updated_at,
          user_name: currentUserName,
          submitted_by: null,
        };
        this._showSnapshotBanner();
      }

      // 9. Return to view mode (only if the form uses view/edit toggle)
      if (this.config.readonly) {
        this.setReadonly(true);
      }

      // 10. Success toast
      this._toast('success', 'Saved successfully');

      // 11. Callback & parent notification
      //
      // onSave is AWAITED, then we re-baseline. It may write fields — issn.html
      // sets cd_id/cd_contact_id for a co-debtor it just created — and those
      // writes land after step 7's baseline, leaving the form dirty forever.
      // Skip the re-baseline if the user typed during the await (same fence as
      // refresh()): a phantom-dirty form beats a silently discarded edit.
      //
      // Second argument: { diff } — step 2's pre-save diff, { field: [before,
      // after] } for exactly the fields THIS save changed. Step 7 has already
      // re-baselined, so onSave cannot work it out itself. A hook that writes
      // fields to another record (issn's contact write-back) uses it to send
      // only what the user changed: a snapshot-mode form loads the saved
      // submission, not the live record, so "every non-empty field" would
      // revert that record to the snapshot.
      const seqBeforeOnSave = this._userEditSeq;
      if (this.config.onSave) await this.config.onSave(submitResult, { diff });
      if (this._userEditSeq === seqBeforeOnSave) this.resetBaseline();
      if (!this.config.external) {
        try {
          window.parent.postMessage({
            type: 'form-saved',
            form: this.config.formKey,
            linkType: this.config.linkType,
            linkId: this.config.linkId,
          }, '*');
        } catch (_) { /* no parent */ }
      }

    } catch (err) {
      console.error('[YCForm] Save error:', err);
      this._showStatus('Save failed!');
      this._toast('error', 'Save failed', err.message);
      if (this.config.onError) this.config.onError(err);
    } finally {
      this._saving = false;
      this._showLoading(false);
      this._syncResume();
    }
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // AUTOSAVE
  // ═══════════════════════════════════════════════════════════════════════════

  _startAutosave() {
    // Listen for input/change events on the entire form
    this.el.addEventListener('input', () => this._onFieldChange());
    this.el.addEventListener('change', () => this._onFieldChange());
  }

  _onFieldChange() {
    // Update dirty state
    if (this.isDirty()) {
      this.el.classList.add('yc-dirty');
      this._markChangedFields();
    } else {
      this.el.classList.remove('yc-dirty');
      this.el.querySelectorAll('.yc-changed').forEach(el => el.classList.remove('yc-changed'));
    }

    // Reset autosave timer
    if (this._autosaveTimer) clearTimeout(this._autosaveTimer);
    this._autosaveTimer = setTimeout(() => this.autosaveTick(), this.config.autosaveMs);
  }

  _markChangedFields() {
    for (const [fieldName, fieldConfig] of Object.entries(this.config.fields)) {
      const el = this.el.querySelector(fieldConfig.el);
      if (!el) continue;

      const wrapper = el.closest('.yc-field');
      if (!wrapper) continue;

      let currentVal;
      if (fieldConfig.type === 'checkbox') {
        currentVal = el.checked;
      } else if (fieldConfig.type === 'tags') {
        currentVal = this._getTags(fieldName);
      } else if (fieldConfig.type === 'checkgroup') {
        currentVal = this._getCheckgroup(el);
      } else {
        currentVal = el.value;
      }
      currentVal = this._stripMask(String(currentVal), fieldConfig);

      let origVal = this._original[fieldName];
      if (origVal === undefined || origVal === null) origVal = '';
      origVal = String(origVal);

      if (currentVal !== origVal) {
        wrapper.classList.add('yc-changed');
      } else {
        wrapper.classList.remove('yc-changed');
      }
    }
  }

  async autosaveTick() {
    if (!this.config.autosave) return;

    const currentJson = JSON.stringify(this.collect());
    if (currentJson === this._lastAutosaveJson) return; // No-op: nothing changed

    // External mode (X2): localStorage drafts (§5.3 item 8) — same record
    // shape the banner machinery reads. localStorage can throw (private
    // browsing, quota) — a failed draft save degrades silently.
    //
    // D1: when the template opted in AND the link resolved, the SERVER is the
    // draft store and the local copy is only a fallback. Anonymous or
    // opted-out forms take the untouched local path below.
    if (this.config.external) {
      if (this.config.serverDrafts && this.config.linkId) {
        // The route refused an earlier save (409): the server draft was saved
        // since this page loaded — by our office (a staff form, an Ask Casey
        // card) or on another device. Hold: saving would replace it whole, and
        // a device-local copy would out-rank it on the next load (pick-newer).
        // The typing stays on screen; a reload shows the newer draft.
        if (this._extDraftConflict) {
          this._showStatus(YCForm.EXT_DRAFT_CONFLICT_STATUS);
          return;
        }
        try {
          const res = await this._api(this.config.draftUrl, 'POST', {
            case_id: this.config.linkId,
            values:  this.collect(),
            expected_updated_at: this._extDraftSeen,   // the precondition (null: holds none)
          });
          if (res && res.updated_at != null) this._extDraftSeen = res.updated_at;
          // Server is now the source of truth. Drop the local copy so a stale
          // device-local draft can never out-rank it on a later boot — the
          // pick-newer rule would otherwise resurrect older answers whenever
          // clocks or a failed sync left the local record ahead.
          this._clearLocalDraft();
          this._lastAutosaveJson = currentJson;
          this._showStatus('Draft saved just now');
          return;
        } catch (err) {
          if (err && err.status === 409 && err.body && err.body.status === 'conflict') {
            // Refused, nothing written, never retried — and NOT the device-local
            // fallback below (that copy would hide the newer server draft).
            this._extDraftConflict = true;
            this._showStatus(YCForm.EXT_DRAFT_CONFLICT_STATUS);
            return;
          }
          // A draft save is a convenience, never a failure mode. Fall through
          // to the device-local write and say so honestly in the status.
          console.warn('[YCForm] Server draft save failed — falling back to this device:', err);
        }
      }
      try {
        this._draftStore().setItem(this._localDraftKey(), JSON.stringify({
          data: this.collect(),
          updated_at: new Date().toISOString(),
          schema_version: this.config.schemaVersion,
        }));
        this._lastAutosaveJson = currentJson;
        // "(locally)" whenever the BROWSER is the store — an anonymous form, a
        // template that never opted into server drafts, or a server save that
        // just failed. The unqualified "Draft saved just now" (the server path
        // above, and the internal path below) is a promise this write cannot
        // keep: an unlinked form's copy lives in sessionStorage and dies with
        // the tab, and even the linked localStorage copy is this device only.
        // A client who reads "saved" and comes back on another phone finds an
        // empty form, which is worse than being told the truth up front.
        this._showStatus('Draft saved just now (locally)');
      } catch (err) {
        console.warn('[YCForm] Local draft save failed:', err);
      }
      return;
    }

    // A12: a newer draft (someone else's, or an Ask Casey card) is waiting —
    // heard over the sync bus while this form held unsaved typing, or answered
    // by the route's 409 below. Saving would replace it whole: hold until the
    // banner's Restore or Discard decides.
    if (this._draftConflict) {
      this._showStatus('Draft not saved — a newer draft is waiting: Restore or Discard it first');
      return;
    }

    // The precondition: the draft row this form last saw (_draftSeen), or
    // null when it holds none. The route refuses the save (409) when the row
    // moved since — another browser's autosave, an Ask Casey card — which the
    // sync bus cannot announce across browsers.
    const seen = this._draftSeen;
    try {
      this._showStatus('Saving draft...', true);

      const res = await this._api('/api/forms/draft', 'POST', {
        form_key:            this.config.formKey,
        link_type:           this.config.linkType,
        link_id:             this.config.linkId,
        schema_version:      this.config.schemaVersion,
        data:                this.collect(),
        expected_draft_id:   seen ? seen.id : null,
        expected_updated_at: seen ? seen.updated_at : null,
      });

      this._draftSeen = YCForm._draftRef(res);
      this._lastAutosaveJson = currentJson;
      this._showStatus('Draft saved just now');
    } catch (err) {
      if (err && err.status === 409 && err.body && err.body.status === 'conflict') {
        // Refused, nothing written — never retried. A newer draft: the same
        // banner and hold the bus raises. None (the row that refused it was
        // gone again by the re-read): nothing to protect, so the next change
        // saves. (A draft discarded or submitted elsewhere is no 409: the
        // route saves a new one — it replaces nothing this form has not seen.)
        const d = err.body.draft || null;
        this._draftData = d;
        if (d) {
          this._draftConflict = true;
          this._showDraftBanner(d, this._submittedData);
          this._showStatus(`Draft not saved — ${d.user_name || 'someone'} saved a newer draft at ${new Date(d.updated_at).toLocaleString()}: Restore or Discard it first`);
        } else {
          this._draftSeen = null;
          if (this._draftBannerEl) this._draftBannerEl.style.display = 'none';
          this._showStatus('Draft not saved — the draft changed elsewhere; your next change saves it');
        }
        return;
      }
      console.warn('[YCForm] Autosave failed:', err);
      this._showStatus('Draft save failed');
    }
  }

  /** { id, updated_at } of a draft row (GET latest's draft, a draft POST's answer, a 409's draft), or null. */
  static _draftRef(row) {
    return row && row.id != null && row.updated_at != null ? { id: row.id, updated_at: row.updated_at } : null;
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // SYNC BUS (A12) — another frame saved a draft of, or adopted a submission
  // onto, THIS record's forms
  //
  // public/js/yc-sync.js announces POST and DELETE /api/forms/draft, POST
  // /api/forms/submit, PATCH /api/forms/submissions/:id/link and POST
  // /api/forms/submissions/submit-draft as `form:<link_type>:<link_id>` — above all
  // an Ask Casey card applied from the assistant pane, which an open form used
  // to stay blind to until it was reloaded. Active only when the host page
  // loads yc-sync.js (window.YC), in internal mode, with a record.
  //
  // §3.6: the handler never emits. syncLatest() is one GET plus refresh(),
  // which populates and never saves; the autosave it may HOLD is a write it
  // prevents, not one it makes.
  //
  // FENCES, in order:
  //   · its own echo — this frame POSTed or DELETEd a draft, or POSTed a
  //     submission, within SYNC_ECHO_MS (_api stamps it), so the message is
  //     its own write;
  //   · the browser tab hidden, mid-save, mid-re-read, or the caret in a field
  //     of the form: PARKED in _syncStale and re-run when the page becomes
  //     visible (visibilitychange), the focus leaves the field (focusout), or
  //     the save / re-read that was running ends (_syncResume — nothing else
  //     wakes a park set while _saving or _syncing was true; before it, a
  //     message arriving mid-save or mid-re-read stayed parked until the
  //     user's next act, so the form sat stale with no banner).
  //   NOT parked: a frame merely off screen (its host's inner tab not the
  //   showing one). Chromium fires no resize inside an already-laid-out iframe
  //   whose host flips display, and nothing else tells a nested form frame it
  //   is shown again (index.html pingBecameVisible reaches only the frames
  //   directly in the div it shows; case.html's / contact.html's inner tabs
  //   ping nothing), so a parked message stayed stale until the user was
  //   already typing in the stale form. An unseen re-read destroys nothing:
  //   only a clean form is repopulated (refresh()'s dirty check), and a dirty
  //   one gets the banner and the held autosave whether it is seen or not.
  // Then: refetch GET /api/forms/latest; a clean form repopulates through
  // refresh() (whose data source raises the draft banner); a form with unsaved
  // typing is never repopulated — it shows the newer draft's banner and holds
  // its autosave (_draftConflict): the next autosave would replace the newer
  // draft whole (its precondition is the row syncLatest just read). Across
  // browsers, where no bus reaches, the draft POST's own 409 raises the same
  // banner and hold (autosaveTick).
  // ═══════════════════════════════════════════════════════════════════════════

  _setupSync() {
    if (this._syncOn || !this._initDone || this.config.external) return;
    const YC = window.YC;
    if (!YC || typeof YC.on !== 'function') return;
    if (!this.config.formKey || !this.config.linkType || !this.config.linkId) return;
    this._syncOn = true;
    this._syncStale = false;
    const addr = ('form:' + this.config.linkType + ':' + this.config.linkId).toLowerCase();
    YC.on('form:*', '*', (_fields, msg) => {
      if (!msg || String(msg.addr || '').toLowerCase() !== addr) return;
      if (Date.now() - this._lastDraftWrite < YCForm.SYNC_ECHO_MS) return;   // our own write, echoed
      this._syncStale = true;
      this._syncPoll();
    });
    const later = () => setTimeout(() => this._syncPoll(), 0);
    document.addEventListener('visibilitychange', later);
    document.addEventListener('focusout', later);
  }

  // Only the browser tab hiding parks — never the frame's own size (FENCES above).
  _syncShown() {
    return document.visibilityState !== 'hidden';
  }

  _syncBusy() {
    if (this._saving || this._syncing) return true;
    const a = document.activeElement;
    if (!a || a === document.body || !this.el.contains(a)) return false;
    if (a.isContentEditable || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT') return true;
    return a.tagName === 'INPUT' && !/^(checkbox|radio|button|submit|reset)$/i.test(a.type || '');
  }

  async _syncPoll() {
    if (!this._syncStale || !this._syncShown() || this._syncBusy()) return;
    this._syncStale = false;
    this._syncing = true;
    try { await this.syncLatest(); }
    catch (err) { console.warn('[YCForm] sync refetch failed:', err); }
    finally { this._syncing = false; this._syncResume(); }
  }

  // Run out a park set while a save or a re-read was running (FENCES above):
  // the busy flag is clear by the next macrotask, and a park the caret still
  // holds returns early here and waits for focusout as before.
  _syncResume() {
    if (this._syncStale) setTimeout(() => this._syncPoll(), 0);
  }

  /**
   * Re-read this record's latest draft + submission and show them WITHOUT
   * destroying user input.
   * @returns {Promise<'skipped-dirty'|'kept-user-edits'|'refreshed'>}
   */
  async syncLatest() {
    const latest = await this._api(
      `/api/forms/latest?form_key=${encodeURIComponent(this.config.formKey)}&link_type=${encodeURIComponent(this.config.linkType)}&link_id=${encodeURIComponent(this.config.linkId)}`,
      'GET'
    );
    this._submittedData = (latest && latest.submitted) || null;
    this._draftData = (latest && latest.draft) || null;
    this._draftSeen = YCForm._draftRef(this._draftData);   // the row there now (none: null)
    const outcome = await this.refresh();   // repopulates ONLY a clean form; never saves
    const d = this._draftData;
    const s = this._submittedData;
    const newer = !!d && (!s || new Date(d.updated_at).getTime() > new Date(s.updated_at).getTime());
    if (outcome !== 'refreshed') {
      // Unsaved typing: never repopulated. Offer the newer draft, hold autosave.
      if (newer) { this._draftConflict = true; this._showDraftBanner(d, s); }
    } else {
      this._draftConflict = false;
    }
    if (!newer && this._draftBannerEl) { this._draftConflict = false; this._draftBannerEl.style.display = 'none'; }
    this._showLastSaved();
    return outcome;
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // EXTERNAL LOCAL DRAFTS (X2 — EXTERNAL_FORMS_DESIGN §5.3.8)
  //
  // External mode has no server draft identity (anonymous drafts would
  // collide globally on the draft_key generated column), so drafts live in
  // localStorage, keyed per form + link. Every access is try/caught:
  // localStorage may be unavailable (private browsing) or throw on write —
  // drafts are a convenience, never a failure mode.
  // ═══════════════════════════════════════════════════════════════════════════

  _localDraftKey() {
    return 'ycExtDraft:' + this.config.formKey + ':' + (this.config.linkId || 'anon');
  }

  /**
   * Which store backs the external draft (X2.1, §9 co-review F4).
   *
   * LINKED (a resolved case_id) → localStorage: the key is per-case, the
   * device belongs to that client, and surviving a browser restart is the
   * point.
   *
   * ANONYMOUS → sessionStorage. The key would otherwise be a single shared
   * slot ('…:anon') for EVERY anonymous visitor on the device, and anonymous
   * is the normal path for a degrade-mode intake form — so visitor 2 got a
   * draft-recovery banner offering to restore visitor 1's answers, on a
   * bankruptcy intake form (debts, garnishments, lawsuits), on exactly the
   * shared family/library/workplace devices that receive SMS intake links.
   * sessionStorage is per-tab and dies with it, which still satisfies
   * §5.3.8's intent (survive an accidental reload) with no cross-visitor
   * bleed.
   */
  _draftStore() {
    return this.config.linkId ? localStorage : sessionStorage;
  }

  _readLocalDraft() {
    try {
      const raw = this._draftStore().getItem(this._localDraftKey());
      if (!raw) return null;
      const d = JSON.parse(raw);
      if (!d || typeof d !== 'object' || !d.data) return null;
      return d;                       // { data, updated_at, schema_version }
    } catch (err) {
      return null;
    }
  }

  _clearLocalDraft() {
    try { this._draftStore().removeItem(this._localDraftKey()); } catch (_) { /* ok */ }
  }

  /**
   * D1 — which external draft wins when both a server record and a device
   * record exist: the NEWER by updated_at.
   *
   * Both carry the same { data, updated_at, schema_version } shape, so the
   * winner drops straight into the existing banner/restore machinery.
   *
   * Ties and unparseable timestamps go to the SERVER. It is the shared record
   * — the one the client's other device wrote and the one submit clears — so
   * preferring it is both the safer default and the one that keeps two
   * devices converging. A local record only wins by being strictly newer,
   * which happens exactly when the last server save failed and the fallback
   * write in autosaveTick caught it.
   *
   * (Normally there is no contest: a successful server save clears the local
   * copy. Both present means a save failed, or the form was filled once
   * before the template opted in.)
   */
  _pickExternalDraft(server, local) {
    if (!server || !server.data) return local || null;
    if (!local || !local.data) return server;
    const st = Date.parse(server.updated_at);
    const lt = Date.parse(local.updated_at);
    return (Number.isFinite(st) && Number.isFinite(lt) && lt > st) ? local : server;
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // LOCKED FIELD CLICK MESSAGES
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * When a user clicks a locked field that has a data-yc-locked-msg attribute,
   * show a brief informational toast explaining why the field can't be edited.
   */
  _setupLockedFieldMessages() {
    this.el.querySelectorAll('.yc-field-locked').forEach(field => {
      field.addEventListener('click', (e) => {
        // Only fire when the form is NOT in full readonly mode
        // (in readonly mode everything is locked, no need to explain individual fields)
        if (this.el.classList.contains('yc-readonly')) return;

        // Find the input/select/textarea inside this field
        const input = field.querySelector('input, select, textarea');
        if (!input) return;

        const msg = input.dataset.ycLockedMsg;
        if (!msg) return;

        this._toast('info', msg);
      });
    });
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // COPY-ON-CLICK (VIEW MODE)
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * View-mode copy-to-clipboard for ALL fields. While the form has
   * .yc-readonly, clicking a field copies its value to the clipboard.
   *
   * One delegated listener on the form root — repeater rows are destroyed
   * and rebuilt by populate() on every load/save, so per-element listeners
   * would be lost. Delegation covers them automatically.
   *
   * How clicks arrive in view mode:
   *   - Regular .yc-field inputs have pointer-events:none → the click lands
   *     on the .yc-field wrapper; we resolve the control from there.
   *   - Repeater text inputs use readOnly (still clickable) → the click
   *     lands on the input directly.
   *   - Repeater selects/checkboxes are disabled → browsers dispatch no
   *     click event at all → naturally excluded.
   *   - Tags fields hide their input in readonly → special-cased to copy
   *     the pill texts.
   *
   * Forms that never enter .yc-readonly (casedetails, issn,
   * external fill-in forms) are unaffected — the handler returns
   * immediately.
   *
   * Opt-out: data-yc-no-copy on a control or any ancestor.
   */
  _setupCopyOnView() {
    this.el.addEventListener('click', (e) => this._handleCopyClick(e));
  }

  _handleCopyClick(e) {
    // Only active in view mode
    if (!this.el.classList.contains('yc-readonly')) return;

    // Never hijack controls that stay interactive in view mode
    // (advanced ⚙ toggles, history buttons, links, tag-remove buttons)
    if (e.target.closest('button, a')) return;

    // Explicit opt-out
    if (e.target.closest('[data-yc-no-copy]')) return;

    // Don't clobber an in-progress text selection (repeater inputs remain
    // selectable in view mode)
    const sel = window.getSelection();
    if (sel && sel.toString()) return;

    // ── Tags field: copy pill texts ──
    const tagsWrap = e.target.closest('.yc-tags-wrap');
    if (tagsWrap) {
      const tags = Array.from(tagsWrap.querySelectorAll('.yc-tag-pill .yc-tag-text'))
        .map(el => el.textContent.trim())
        .filter(Boolean);
      if (tags.length) this._copyWithToast(tags.join(', '));
      return;
    }

    // ── Direct hit on a control (repeater readOnly inputs) ──
    let control = e.target.closest('input, select, textarea');

    // ── Otherwise resolve through the .yc-field wrapper ──
    if (!control) {
      const field = e.target.closest('.yc-field');
      if (!field) return;
      const candidates = Array.from(field.querySelectorAll('input, select, textarea'))
        .filter(el => this._isCopyable(el));
      // Only copy when unambiguous (radio/checkbox groups resolve to zero)
      if (candidates.length !== 1) return;
      control = candidates[0];
    }

    if (!this._isCopyable(control)) return;

    // In-input selection guard (Firefox doesn't reflect input selection in
    // window.getSelection)
    if (typeof control.selectionStart === 'number' &&
        control.selectionStart !== control.selectionEnd) return;

    let val = '';
    if (control.tagName === 'SELECT') {
      // Copy the visible label, not the option value — but skip empty-value
      // placeholder options ("-- select --")
      if (!control.value) return;
      const opt = control.options[control.selectedIndex];
      val = opt ? opt.text.trim() : '';
    } else {
      val = (control.value || '').trim();
    }
    if (!val) return;

    this._copyWithToast(val);
  }

  /**
   * A control is copyable if it's a visible text-like input, select, or
   * textarea. Checkboxes, radios, hidden inputs, and the tags typing input
   * (handled via pills) are excluded.
   */
  _isCopyable(el) {
    if (!el || el.hasAttribute('data-yc-no-copy')) return false;
    if (el.classList.contains('yc-tags-input')) return false;
    // Exclude hidden elements (e.g. the original element behind a tags widget)
    if (el.offsetParent === null) return false;
    if (el.tagName === 'SELECT' || el.tagName === 'TEXTAREA') return true;
    if (el.tagName !== 'INPUT') return false;
    const t = (el.type || 'text').toLowerCase();
    return !['checkbox', 'radio', 'button', 'submit', 'reset',
             'file', 'hidden', 'range', 'color', 'image'].includes(t);
  }

  async _copyWithToast(text) {
    const ok = await this._copyText(text);
    if (ok) this._toast('success', 'Copied', text);
    else this._toast('error', 'Copy failed');
  }

  async _copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      // Fallback (older browsers / clipboard permission edge cases)
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      } catch (e2) {
        return false;
      }
    }
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // READONLY TOGGLE
  // ═══════════════════════════════════════════════════════════════════════════

  setReadonly(on) {
    const toggleWrap = this._toggleInput ? this._toggleInput.closest('.yc-toggle') : null;

    if (on) {
      this.el.classList.add('yc-readonly');
      if (this._saveBtnEl) this._saveBtnEl.style.display = 'none';
      if (this._warningEl) this._warningEl.style.display = 'none';
      if (this._toggleInput) this._toggleInput.checked = false;
      if (this._toggleLabel) this._toggleLabel.textContent = 'View Mode';
      if (toggleWrap) toggleWrap.classList.remove('yc-toggle-edit');
    } else {
      this.el.classList.remove('yc-readonly');
      if (this._saveBtnEl) this._saveBtnEl.style.display = 'block';
      if (this._warningEl) this._warningEl.style.display = 'block';
      if (this._toggleInput) this._toggleInput.checked = true;
      if (this._toggleLabel) this._toggleLabel.textContent = 'Edit Mode';
      if (toggleWrap) toggleWrap.classList.add('yc-toggle-edit');

      // Re-apply field-level locks
      for (const [fieldName, fieldConfig] of Object.entries(this.config.fields)) {
        if (!fieldConfig.readonly) continue;
        const el = this.el.querySelector(fieldConfig.el);
        if (!el) continue;
        const wrapper = el.closest('.yc-field');
        if (wrapper) wrapper.classList.add('yc-field-locked');
      }
    }
  }

  _setupToggle() {
    if (!this._toggleInput) return;

    this._toggleInput.addEventListener('change', () => {
      this.setReadonly(!this._toggleInput.checked);
    });

    // Clicking the side labels also toggles
    const toggleWrap = this._toggleInput.closest('.yc-toggle');
    if (toggleWrap) {
      const viewLabel = toggleWrap.querySelector('.yc-toggle-label-view');
      const editLabel = toggleWrap.querySelector('.yc-toggle-label-edit');
      if (viewLabel) viewLabel.addEventListener('click', () => this.setReadonly(true));
      if (editLabel) editLabel.addEventListener('click', () => this.setReadonly(false));
    }

    // Save button
    if (this._saveBtnEl) {
      this._saveBtnEl.addEventListener('click', () => this.save());
    }
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // REPEATERS
  // ═══════════════════════════════════════════════════════════════════════════

  _setupRepeaters() {
    // Bind "Add" buttons
    this.el.querySelectorAll('.yc-repeater-add').forEach(btn => {
      const repKey = btn.dataset.repeater;
      if (repKey) {
        btn.addEventListener('click', () => this.addRepeaterItem(repKey));
      }
    });
  }

  addRepeaterItem(repKey) {
    this._addRepeaterItemWithData(repKey, null);
    this._onFieldChange(); // trigger dirty check
  }

  _addRepeaterItemWithData(repKey, data) {
    const repConfig = this.config.repeaters[repKey];
    if (!repConfig) return;

    const container = document.querySelector(repConfig.container);
    const template = document.querySelector(repConfig.template);
    if (!container || !template) return;

    const clone = template.content.cloneNode(true);
    const itemEl = clone.querySelector('.yc-repeater-item') || clone.firstElementChild;

    // Populate with data if provided
    if (data) {
      for (const [fName, fConfig] of Object.entries(repConfig.fields)) {
        const input = itemEl.querySelector(`[name="${fName}"]`);
        if (input) {
          if (fConfig.type === 'checkbox') {
            input.checked = YCForm.checkboxOn(data[fName]);
          } else {
            input.value = data[fName] || '';
          }
        }
      }
    }

    // Bind remove button
    const removeBtn = itemEl.querySelector('.yc-repeater-remove');
    if (removeBtn) {
      removeBtn.addEventListener('click', () => {
        itemEl.remove();
        this._onFieldChange();
      });
    }

    // Insert before the "Add" button
    const addBtn = container.querySelector('.yc-repeater-add');
    if (addBtn) {
      container.insertBefore(clone, addBtn);
    } else {
      container.appendChild(clone);
    }
  }

  removeRepeaterItem(repKey, index) {
    const repConfig = this.config.repeaters[repKey];
    if (!repConfig) return;

    const container = document.querySelector(repConfig.container);
    if (!container) return;

    const items = container.querySelectorAll('.yc-repeater-item');
    if (items[index]) {
      items[index].remove();
      this._onFieldChange();
    }
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // MASKS
  // ═══════════════════════════════════════════════════════════════════════════

  _setupMasks() {
    this.el.querySelectorAll('[data-yc-mask]').forEach(el => {
      const maskType = el.dataset.ycMask;
      this._applyMaskListeners(el, maskType);
    });

    // Also apply masks from validation config
    for (const [fieldName, rules] of Object.entries(this.config.validation)) {
      if (!rules.mask) continue;
      const fieldConfig = this.config.fields[fieldName];
      if (!fieldConfig) continue;
      const el = this.el.querySelector(fieldConfig.el);
      if (el && !el.dataset.ycMask) {
        el.dataset.ycMask = rules.mask;
        this._applyMaskListeners(el, rules.mask);
      }
    }
  }

  _applyMaskListeners(el, maskType) {
    el.addEventListener('blur', () => {
      el.value = this._formatMask(el.value, maskType);
    });
    // Format on input for currency
    if (maskType === 'currency') {
      el.addEventListener('input', () => {
        // Allow typing, format on blur
      });
    }
  }

  _formatMask(value, maskType) {
    if (!value) return '';
    const digits = value.replace(/\D/g, '');

    switch (maskType) {
      case 'phone':
        if (digits.length === 10) {
          return digits.replace(/^(\d{3})(\d{3})(\d{4})$/, '($1) $2-$3');
        }
        return value;

      case 'ssn':
        if (digits.length === 9) {
          return digits.replace(/^(\d{3})(\d{2})(\d{4})$/, '$1-$2-$3');
        }
        return value;

      case 'zip':
        if (digits.length === 5) return digits;
        if (digits.length === 9) return digits.replace(/^(\d{5})(\d{4})$/, '$1-$2');
        return value;

      case 'ein':
        if (digits.length === 9) {
          return digits.replace(/^(\d{2})(\d{7})$/, '$1-$2');
        }
        return value;

      case 'currency': {
        const num = parseFloat(value.replace(/[^\d.-]/g, ''));
        if (isNaN(num)) return value;
        return '$' + num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      }

      default:
        return value;
    }
  }

  _stripMask(value, fieldConfig) {
  if (!fieldConfig) return value;
  // Check fieldConfig.mask first (if explicitly set)
  if (fieldConfig.mask) {
    return this._stripMaskByType(value, fieldConfig.mask);
  }
  // Fall back to element's data-yc-mask attribute
  const el = this.el.querySelector(fieldConfig.el);
  if (el && el.dataset.ycMask) {
    return this._stripMaskByType(value, el.dataset.ycMask);
  }
  return value;
}

  _stripMaskByType(value, maskType) {
    if (!value) return value;
    switch (maskType) {
      case 'phone':
      case 'ssn':
      case 'zip':
      case 'ein':
        return value.replace(/\D/g, '');
      case 'currency':
        return value.replace(/[^\d.-]/g, '');
      default:
        return value;
    }
  }

  _validateMask(value, maskType) {
    const digits = value.replace(/\D/g, '');
    switch (maskType) {
      case 'phone': return digits.length === 10;
      case 'ssn':   return digits.length === 9;
      case 'zip':   return digits.length === 5 || digits.length === 9;
      case 'ein':   return digits.length === 9;
      case 'email': return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
      default:      return true;
    }
  }

  _formatForDisplay(value, fieldConfig) {
    if (value === null || value === undefined) return '';

    // Date fields: normalize to YYYY-MM-DD for <input type="date">
    if (fieldConfig.type === 'date') {
      if (!value) return '';
      const str = (value instanceof Date) ? value.toISOString() : String(value);
      const dateOnly = str.split('T')[0];
      if (/^\d{4}-\d{2}-\d{2}$/.test(dateOnly) && !isNaN(new Date(dateOnly))) {
        return dateOnly;
      }
      return '';
    }

    const v = String(value);

    // Auto-detect datetime-local inputs and normalize to YYYY-MM-DDTHH:MM
    const el = this.el.querySelector(fieldConfig.el);
    if (el && el.type === 'datetime-local' && v) {
      const str = (value instanceof Date) ? value.toISOString() : v;
      const local = str.replace('Z', '').split('.')[0].slice(0, 16);
      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local)) return local;
      return '';
    }

    // Check for mask
    const maskType = (el && el.dataset.ycMask) || null;
    if (maskType) return this._formatMask(v, maskType);

    return v;
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // TEXTAREA COUNTERS (auto-injected for textarea[maxlength])
  // ═══════════════════════════════════════════════════════════════════════════

  _setupTextareaCounters() {
    this.el.querySelectorAll('textarea[maxlength]').forEach(textarea => {
      const max = parseInt(textarea.getAttribute('maxlength'), 10);
      if (isNaN(max)) return;

      // Check if counter already exists
      if (textarea.parentElement.querySelector('.yc-char-counter')) return;

      const counter = document.createElement('small');
      counter.className = 'yc-char-counter';
      counter.textContent = `${textarea.value.length}/${max}`;
      textarea.parentElement.appendChild(counter);

      textarea.addEventListener('input', () => {
        counter.textContent = `${textarea.value.length}/${max}`;
      });
    });
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // CONDITIONAL LOGIC
  // ═══════════════════════════════════════════════════════════════════════════

  _setupConditionals() {
    // data-yc-show-any (showWhenAny, 2026-09-04): OR lists join the selector.
    // A node may carry either attribute or both.
    const conditionalEls = this.el.querySelectorAll('[data-yc-show-when],[data-yc-show-any]');
    if (conditionalEls.length === 0) return;

    // Evaluate on load
    this._evaluateConditionals();

    // Re-evaluate on change
    this.el.addEventListener('change', () => this._evaluateConditionals());
    this.el.addEventListener('input', () => this._evaluateConditionals());
  }

  /**
   * The watched field's current value as the conditional engine sees it, or
   * NULL when the field cannot be resolved at all.
   *
   * null is distinct from '' on purpose and is load-bearing: an unresolvable
   * watch field leaves the conditional node's display UNTOUCHED (the original
   * engine's early `return`), rather than hiding a node whose condition can
   * never be evaluated.
   */
  _condFieldValue(watchField) {
    const watchEl = this.el.querySelector(`[name="${watchField}"]`);
    if (!watchEl) {
      // Checkgroup fallback (Slice 2.5A): checkgroup member checkboxes carry
      // no name attribute, so a checkgroup can never match the [name=…]
      // lookup — resolve the container instead. Value is the comma-joined
      // selection (_getCheckgroup), incl. the Other free text. The change/
      // input listeners on this.el already cover the member checkboxes
      // (they're inside the form root), so no extra binding is needed.
      const grid = this.el.querySelector(`[data-yc-checkgroup="${watchField}"]`);
      if (!grid) return null;
      return this._getCheckgroup(grid);
    }
    if (watchEl.type === 'checkbox') return watchEl.checked ? 'true' : 'false';
    if (watchEl.type === 'radio') {
      const checked = this.el.querySelector(`input[name="${watchField}"]:checked`);
      return checked ? checked.value : '';
    }
    return watchEl.value;
  }

  /**
   * One normalized condition { op, value } against an already-resolved value.
   * Extracted verbatim from the original _evaluateConditionals if/else chain
   * so the legacy attribute path and the showWhenAny JSON path share ONE
   * implementation of every operator — two copies would drift.
   */
  _matchCondValue(currentVal, cond) {
    if (!cond || typeof cond !== 'object') return false;
    switch (cond.op) {
      case 'includes': {
        // includes op (Slice 2.5A, checkgroup targets): show when ANY of the
        // wanted values is present in the comma-joined current selection.
        const want = (Array.isArray(cond.value) ? cond.value : [cond.value])
          .map(v => String(v == null ? '' : v).trim()).filter(Boolean);
        const have = String(currentVal).split(',').map(v => v.trim());
        return want.some(w => have.includes(w));
      }
      case 'in': {
        const vals = (Array.isArray(cond.value) ? cond.value : [cond.value])
          .map(v => String(v == null ? '' : v));
        return vals.includes(currentVal);
      }
      case 'notEmpty': return !!currentVal;
      case 'neq':      return currentVal !== String(cond.value == null ? '' : cond.value);
      case 'eq':       return currentVal === String(cond.value == null ? '' : cond.value);
      default:         return false;
    }
  }

  /**
   * One condition against one named field. Returns true/false, or NULL when
   * the field is unresolvable (see _condFieldValue).
   */
  _matchCond(watchField, cond) {
    const currentVal = this._condFieldValue(watchField);
    if (currentVal === null) return null;
    return this._matchCondValue(currentVal, cond);
  }

  /**
   * The legacy attribute triple → a normalized condition, or null when none
   * of the three value attributes is set (which the original chain treated as
   * "never show"). Precedence — includes, then values, then value — and the
   * '*' / '!' sentinels are the original's, unchanged.
   */
  _condFromAttrs(el) {
    const showValue    = el.dataset.ycShowValue;
    const showValues   = el.dataset.ycShowValues;
    const showIncludes = el.dataset.ycShowIncludes;
    if (showIncludes) {
      return { op: 'includes', value: showIncludes.split(',').map(v => v.trim()).filter(Boolean) };
    }
    if (showValues) {
      return { op: 'in', value: showValues.split(',').map(v => v.trim()) };
    }
    if (showValue) {
      if (showValue === '*')          return { op: 'notEmpty' };
      if (showValue.startsWith('!'))  return { op: 'neq', value: showValue.slice(1) };
      return { op: 'eq', value: showValue };
    }
    return null;
  }

  _evaluateConditionals() {
    this.el.querySelectorAll('[data-yc-show-when],[data-yc-show-any]').forEach(el => {
      let show      = true;
      let evaluated = false;

      // ── AND half: the original single-condition attribute triple. Order of
      //    operations is the original's exactly (resolve the field FIRST, so
      //    an unresolvable watch field still leaves the node untouched even
      //    when no value attribute is present) — legacy DOM and legacy
      //    behavior are byte-identical.
      if (el.dataset.ycShowWhen !== undefined) {
        const currentVal = this._condFieldValue(el.dataset.ycShowWhen);
        if (currentVal === null) return;
        const cond = this._condFromAttrs(el);
        show      = cond === null ? false : this._matchCondValue(currentVal, cond);
        evaluated = true;
      }

      // ── OR half (showWhenAny): one attribute carrying the JSON-serialized
      //    condition array. JSON rather than a delimited encoding because
      //    option VALUES legitimately contain commas — a delimiter here would
      //    be the same latent corruption the checkgroup join already suffers.
      //    A node carrying BOTH attributes ANDs the two results.
      const anyRaw = el.dataset.ycShowAny;
      if (anyRaw !== undefined) {
        let list = null;
        try { list = JSON.parse(anyRaw); } catch (e) { list = null; }
        if (Array.isArray(list) && list.length) {
          let hit = false, resolvable = false;
          for (let i = 0; i < list.length; i++) {
            const c = list[i];
            const r = this._matchCond(c && c.field, c);
            if (r === null) continue;             // this term is unresolvable
            resolvable = true;
            if (r === true) { hit = true; break; }
          }
          // No term resolvable and no AND half either → nothing to decide on;
          // leave the node alone, same posture as the AND half's early return.
          if (!resolvable && !evaluated) return;
          show      = show && hit;
          evaluated = true;
        }
      }

      if (!evaluated) return;
      el.style.display = show ? '' : 'none';
    });

    // ── Announce completion (D2-H). Layers built ON TOP of the engine —
    //    render.html's card navigation is the only one today — have to
    //    recompute from the engine's FULL trigger set, not from a guessed
    //    subset of DOM events. Guessing was the defect: the card layer
    //    refreshed on `change` while the engine also runs on `input` (so the
    //    nav stayed stale until blur) and after a draft restore, which fires
    //    no DOM event at all (so the nav never refreshed). Emitting HERE means
    //    every caller — the change/input listeners, init step 13b, refresh(),
    //    the restore handler — announces for free, and no future caller can
    //    forget to.
    //
    //    Consumers are read-only observers by contract: dispatchEvent reports
    //    a listener's exception to the global handler rather than rethrowing,
    //    so a broken consumer cannot break the restore/refresh paths that call
    //    us, and nothing here re-enters the engine.
    this.el.dispatchEvent(new CustomEvent('yc:conditionals', { bubbles: true }));
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // TAGS INPUT — pill-based tag editor
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Transform fields with type 'tags' from a plain textarea/input into
   * a pill-based tag editor. The original element is hidden; a wrapper
   * with pills + text input is created in its place.
   */
  _setupTagInputs() {
    for (const [fieldName, fieldConfig] of Object.entries(this.config.fields)) {
      if (fieldConfig.type !== 'tags') continue;

      const origEl = this.el.querySelector(fieldConfig.el);
      if (!origEl) continue;

      // Hide the original element
      origEl.style.display = 'none';

      // Create wrapper
      const wrap = document.createElement('div');
      wrap.className = 'yc-tags-wrap';
      wrap.dataset.ycTagField = fieldName;

      // Create text input for adding tags
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'yc-tags-input';
      input.placeholder = 'Type and press Enter...';
      wrap.appendChild(input);

      // Insert after the original element
      origEl.parentNode.insertBefore(wrap, origEl.nextSibling);

      // Click on wrapper focuses the input
      wrap.addEventListener('click', () => input.focus());

      // Key handlers
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ',') {
          e.preventDefault();
          this._addTagFromInput(fieldName, input);
        }
        // Backspace on empty input removes last tag
        if (e.key === 'Backspace' && !input.value) {
          const pills = wrap.querySelectorAll('.yc-tag-pill');
          if (pills.length) {
            pills[pills.length - 1].remove();
            this._onFieldChange();
          }
        }
      });

      // Also add on blur (if there's text)
      input.addEventListener('blur', () => {
        this._addTagFromInput(fieldName, input);
      });
    }
  }

  /**
   * Add a tag pill from the text input value.
   */
  _addTagFromInput(fieldName, input) {
    const raw = input.value.trim().replace(/,/g, '');
    if (!raw) return;

    // Don't add duplicates
    const existing = this._getTagsArray(fieldName);
    if (existing.map(t => t.toLowerCase()).includes(raw.toLowerCase())) {
      input.value = '';
      return;
    }

    const wrap = this.el.querySelector(`[data-yc-tag-field="${fieldName}"]`);
    if (!wrap) return;

    this._createPill(wrap, raw, input);
    input.value = '';
    this._onFieldChange();
  }

  /**
   * Create a single tag pill element and insert it before the input.
   */
  _createPill(wrap, text, beforeEl) {
    const pill = document.createElement('span');
    const colorIndex = this._tagColorIndex(text);
    pill.className = `yc-tag-pill yc-tag-color-${colorIndex}`;

    const textSpan = document.createElement('span');
    textSpan.className = 'yc-tag-text';
    textSpan.textContent = text;
    pill.appendChild(textSpan);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'yc-tag-remove';
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      pill.remove();
      this._onFieldChange();
    });
    pill.appendChild(removeBtn);

    // Insert before the text input
    const input = beforeEl || wrap.querySelector('.yc-tags-input');
    wrap.insertBefore(pill, input);
  }

  /**
   * Set tags on a field by clearing existing pills and creating new ones.
   * Called by populate().
   */
  _setTags(fieldName, commaString) {
    const wrap = this.el.querySelector(`[data-yc-tag-field="${fieldName}"]`);
    if (!wrap) return;

    // Remove existing pills
    wrap.querySelectorAll('.yc-tag-pill').forEach(p => p.remove());

    // Parse and create pills
    if (!commaString) return;
    const tags = commaString.split(',').map(t => t.trim()).filter(Boolean);
    const input = wrap.querySelector('.yc-tags-input');
    tags.forEach(tag => this._createPill(wrap, tag, input));
  }

  /**
   * Get tags from a field as a comma-separated string.
   * Called by collect().
   */
  _getTags(fieldName) {
    return this._getTagsArray(fieldName).join(',');
  }

  /**
   * Get tags from a field as an array.
   */
  _getTagsArray(fieldName) {
    const wrap = this.el.querySelector(`[data-yc-tag-field="${fieldName}"]`);
    if (!wrap) return [];
    return Array.from(wrap.querySelectorAll('.yc-tag-pill .yc-tag-text'))
      .map(el => el.textContent.trim())
      .filter(Boolean);
  }

  /**
   * Deterministic color index from tag text (0-9).
   * Same tag always gets the same color.
   */
  _tagColorIndex(text) {
    let hash = 0;
    for (let i = 0; i < text.length; i++) {
      hash = ((hash << 5) - hash) + text.charCodeAt(i);
      hash |= 0; // Convert to 32bit integer
    }
    return Math.abs(hash) % 10;
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // CHECKGROUP — multi-select checkbox groups collected as comma-separated string
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Get checked values from a checkgroup container as a comma-separated string.
   * Handles "Other" checkbox: if checked and a text input with data-yc-other exists,
   * its value is appended.
   */
  _getCheckgroup(containerEl) {
    const values = [];
    containerEl.querySelectorAll('input[type="checkbox"]:checked').forEach(cb => {
      if (cb.dataset.ycOther !== undefined) {
        // "Other" checkbox — get the associated text input value
        const otherInput = containerEl.querySelector('[data-yc-other-text]');
        if (otherInput && otherInput.value.trim()) {
          values.push(otherInput.value.trim());
        }
      } else {
        values.push(cb.value);
      }
    });
    return values.join(',');
  }

  /**
   * Set checkgroup state from a comma-separated string.
   * Checks matching checkboxes, fills "Other" text if a value doesn't match any checkbox.
   */
  _setCheckgroup(containerEl, commaString) {
    if (!commaString) {
      containerEl.querySelectorAll('input[type="checkbox"]').forEach(cb => { cb.checked = false; });
      const otherInput = containerEl.querySelector('[data-yc-other-text]');
      if (otherInput) otherInput.value = '';
      const otherDiv = containerEl.querySelector('.yc-other-text');
      if (otherDiv) otherDiv.style.display = 'none';
      return;
    }

    const values = commaString.split(',').map(v => v.trim()).filter(Boolean);
    const checkboxValues = new Set();

    // Collect all known checkbox values (excluding "Other")
    containerEl.querySelectorAll('input[type="checkbox"]:not([data-yc-other])').forEach(cb => {
      checkboxValues.add(cb.value);
    });

    // Check matching checkboxes
    const otherValues = [];
    containerEl.querySelectorAll('input[type="checkbox"]').forEach(cb => { cb.checked = false; });

    values.forEach(val => {
      const matchingCb = containerEl.querySelector(`input[type="checkbox"][value="${CSS.escape(val)}"]`);
      if (matchingCb) {
        matchingCb.checked = true;
      } else {
        otherValues.push(val);
      }
    });

    // If there are unmatched values, check the "Other" checkbox and fill the text
    const otherCb = containerEl.querySelector('input[type="checkbox"][data-yc-other]');
    const otherDiv = otherCb ? otherCb.closest('.yc-check-grid').querySelector('.yc-other-text') : null;

    if (otherValues.length > 0) {
      const otherInput = containerEl.querySelector('[data-yc-other-text]');
      if (otherCb) otherCb.checked = true;
      if (otherInput) otherInput.value = otherValues.join(', ');
      if (otherDiv) otherDiv.style.display = '';
    } else {
      if (otherDiv) otherDiv.style.display = 'none';
    }
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // SNAPSHOT BANNER — persistent "submitted by" bar for snapshot-mode forms
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * For snapshot-mode forms, show a persistent info banner when a submission exists.
   * Different from the draft recovery banner — this is always visible, not dismissable.
   */
  _showSnapshotBanner() {
    if (this.config.dataMode !== 'snapshot' || !this._submittedData) return;

    let banner = document.querySelector('.yc-snapshot-banner');
    if (!banner) {
      banner = document.createElement('div');
      banner.className = 'yc-snapshot-banner';
      // Insert after the form header, before the draft banner
      const header = document.querySelector('.yc-form-header');
      if (header && header.nextSibling) {
        header.parentNode.insertBefore(banner, header.nextSibling);
      } else {
        document.body.prepend(banner);
      }
    }

    const { version, user_name, updated_at } = this._submittedData;
    const dt = new Date(updated_at);
    const name = user_name || 'Unknown';
    banner.innerHTML = `<span class="yc-snapshot-icon">📋</span> Version ${version} — Submitted by ${name} on ${dt.toLocaleDateString()} at ${dt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
    banner.style.display = 'flex';
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // TABS
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Call this from your form's HTML to set up tab switching:
   *   form.setupTabs('.yc-tab-bar', '.yc-tab-panel');
   */
  setupTabs(barSelector, panelSelector) {
    const bar = this.el.querySelector(barSelector) || document.querySelector(barSelector);
    if (!bar) return;

    const buttons = bar.querySelectorAll('button');
    const panels = this.el.querySelectorAll(panelSelector) || document.querySelectorAll(panelSelector);

    buttons.forEach((btn, i) => {
      btn.addEventListener('click', () => {
        buttons.forEach(b => b.classList.remove('active'));
        panels.forEach(p => p.classList.remove('active'));
        btn.classList.add('active');
        if (panels[i]) panels[i].classList.add('active');
      });
    });
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // STATUS DISPLAY, LOADING & TOASTS
  // ═══════════════════════════════════════════════════════════════════════════

  _showStatus(text, showSpinner = false) {
    if (!this._saveStatusEl) return;
    if (showSpinner) {
      this._saveStatusEl.innerHTML = `<span class="spinner"></span> ${text}`;
    } else {
      this._saveStatusEl.textContent = text;
    }
  }

  _showLastSaved() {
    if (!this._submittedData) return;
    const { user_name, updated_at } = this._submittedData;
    const dt = new Date(updated_at);
    const timeStr = dt.toLocaleString();
    const name = user_name || 'Unknown';
    this._showStatus(`Last saved by ${name} at ${timeStr}`);
  }

  /**
   * Show/hide a loading overlay on the form.
   * Creates the overlay element on first call.
   */
  _showLoading(on) {
    if (!this._loadingEl) {
      this._loadingEl = document.createElement('div');
      this._loadingEl.className = 'yc-loading-overlay';
      this._loadingEl.innerHTML = '<div class="yc-loading-spinner"></div><div class="yc-loading-text">Loading...</div>';
      this.el.style.position = 'relative';
      this.el.appendChild(this._loadingEl);
    }
    this._loadingEl.style.display = on ? 'flex' : 'none';
  }

  /**
   * Show a brief toast notification inside the form.
   * Uses SweetAlert2 Toast if available, otherwise a built-in mini-toast.
   */
  _toast(icon, title, text = '') {
    // Try SweetAlert2 Toast (matches rest of app)
    if (typeof Swal !== 'undefined') {
      const Toast = Swal.mixin({
        toast: true,
        position: 'top-end',
        showConfirmButton: false,
        timer: 2500,
        timerProgressBar: true,
        didOpen: (toast) => {
          toast.onmouseenter = Swal.stopTimer;
          toast.onmouseleave = Swal.resumeTimer;
        },
      });
      Toast.fire({ icon, title, text: text || undefined });
      return;
    }

    // Fallback: built-in mini-toast
    let toastEl = document.querySelector('.yc-toast');
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'yc-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = text ? `${title}: ${text}` : title;
    toastEl.className = `yc-toast yc-toast-${icon} visible`;
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      toastEl.classList.remove('visible');
    }, 2500);
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // API CLIENT
  // ═══════════════════════════════════════════════════════════════════════════

  async _api(url, method, body) {
    // Replace {linkId}, {linkType}, {formKey} placeholders
    url = url.replace(/\{linkId\}/g, this.config.linkId);
    url = url.replace(/\{linkType\}/g, this.config.linkType);
    url = url.replace(/\{formKey\}/g, this.config.formKey);

    if (this.config.external) {
      // External mode: direct fetch
      const opts = {
        method,
        headers: { 'Content-Type': 'application/json' },
      };
      if (body && method !== 'GET') {
        opts.body = JSON.stringify(body);
      }
      const resp = await fetch(this.config.baseUrl + url, opts);
      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        const err = new Error(errData.message || `HTTP ${resp.status}`);
        err.status = resp.status;   // the draft POST's 409 is read by autosaveTick
        err.body = errData;
        throw err;
      }
      return resp.json();
    } else {
      // Internal mode: relay through parent iframe chain.
      // A12: stamp this frame's own draft writes at the start AND when they
      // settle — the bus announces a write when its response lands, and the
      // form must not take its own autosave for someone else's draft. The
      // DELETE too (yc-sync matchers slice): the banner's Discard and the
      // post-submit cleanup are announced as well, and this frame already
      // shows their outcome. And the submission POST (save() step 4 — and
      // contact-form's custom save, which calls this same _api): it is
      // announced too, and save() has already re-baselined the form and set
      // "Saved just now"; unfenced, the echo re-reads and refresh() re-runs
      // populate() + onLoad and _showLastSaved() overwrites that status. The
      // cleanup DELETE's start stamp happens to land first today; this one
      // does not depend on it.
      const ownPath = String(url).split('?')[0];
      if (((method === 'POST' || method === 'DELETE') && ownPath === '/api/forms/draft') ||
          (method === 'POST' && ownPath === '/api/forms/submit')) {
        this._lastDraftWrite = Date.now();
        const p = window.parent.apiSend(url, method, body);
        // A draft DELETE that succeeded (the banner's Discard, save()'s cleanup,
        // contact-form's mirrored cleanup) leaves no row: the next autosave
        // expects none. Registered before the caller's await, so it runs first.
        const gone = method === 'DELETE' && ownPath === '/api/forms/draft';
        Promise.resolve(p).then(() => { this._lastDraftWrite = Date.now(); if (gone) this._draftSeen = null; }, () => { this._lastDraftWrite = Date.now(); });
        return p;
      }
      return window.parent.apiSend(url, method, body);
    }
  }
}


// ═══════════════════════════════════════════════════════════════════════════
// GLOBAL EXPORT
// ═══════════════════════════════════════════════════════════════════════════

// A12: how long after this frame's own draft POST / DELETE or submission POST settles
// a bus message for the same record is taken as its echo (checklistView's CL_ECHO_MS).
YCForm.SYNC_ECHO_MS = 1500;
// The external (D1) draft POST's 409 — the status line the public form shows and keeps showing
// while it holds (Fred's wording, 2026-11-14). The typing stays on screen; a reload re-reads the draft.
YCForm.EXT_DRAFT_CONFLICT_STATUS = 'Draft not saved \u2014 this form was updated since you opened it (by our office, or on another device). Reload to see the latest version.';

window.YCForm = YCForm;