// public/automation/recordLink.js
//
// ─────────────────────────────────────────────────────────────
// A run (an execution, a delivery, an enrollment) you opened in an Automations
// pane has a link (AUTO_UI S1, 2026-11-30).
//
// The workspace URL already names the open sub-page and, since P13, the open
// workflow / sequence template:  ?open=firm:more~moreAutomations~workflows~27.
// The manager's record grammar also accepted `workflows~<id>~execution` — a
// cold boot of that URL opened the execution's modal — but nothing ever
// REPORTED an open run upward, so the address bar dropped it at once, the
// link was neither visible nor copyable, and hooks / triggers / jobs / ingest
// runs had no URL form at all. Found live 2026-11-30 (execution 11299).
//
// This module is the pane side of the fix, shared by the seven panes the same
// way fnPicker.js / paramsMapping.js are (a plain <script src>, API on
// window):
//
//   ycRecordLink.report(id, record)
//       Tell the manager which record this pane shows now. `record` is the
//       manager's vocabulary for the pane (automationManager.html
//       RECORD_KINDS): omitted = the pane's PRIMARY record (a workflow, a
//       hook, a rule, a job), 'execution' / 'enrollment' = a run. id null =
//       nothing open. The manager validates and owns the report upward; an
//       older manager build, an unframed page or a cross-origin parent make
//       this a silent no-op — the same posture as wfReportOpenRecord.
//
//   ycRecordLink.buttonHtml()
//       The "Copy link" button a viewer mounts next to its title. The inline
//       handler names `ycRecordLink.copy`, which no element or document member
//       can shadow (the inline-handler scope trap, CLAUDE.md).
//
//   ycRecordLink.copy(btn)
//       Copies THE ADDRESS BAR — window.top's URL, the shell's canonical
//       workspace URL, which carries the report above once the shell has
//       synced it (a queued microtask; a click comes long after). The pane
//       never builds the URL itself: the shell owns the grammar, the firm-page
//       head (firm:more) and its aliases, and a pane-built copy would drift
//       from them. Only the shell's `files` list is dropped: the colleague
//       opening the link should get the run, not this user's open case files.
//       Clipboard API first (same-origin frame, user gesture); a hidden
//       textarea + execCommand('copy') when it refuses. The button flashes the
//       outcome in place — no Swal, so it works inside a Swal modal and in a
//       plain panel alike.
// ─────────────────────────────────────────────────────────────

(function () {
  'use strict';

  function hostOf() {
    try {
      if (window.parent === window || !window.frameElement) return null;
      return window.parent;
    } catch (_) { return null; }   // cross-origin parent
  }

  function report(id, record) {
    const p = hostOf();
    if (!p) return false;
    try {
      if (typeof p.ycSubRecordChanged !== 'function') return false;
      p.ycSubRecordChanged(window.frameElement, id == null ? null : id, record);
      return true;
    } catch (_) { return false; }   // host mid-navigation, or an older build
  }

  /** The link to copy: the top window's URL without the shell's open-files list. */
  function linkUrl() {
    let href;
    try { href = window.top.location.href; }
    catch (_) { href = window.location.href; }   // cross-origin top: our own, better than nothing
    try {
      const u = new URL(href);
      const open = u.searchParams.get('open') || '';
      // `open=file:N` indexes INTO the files list — dropping the list would
      // break it. Only a workspace/panel link sheds the files.
      if (!/^file:/.test(open)) u.searchParams.delete('files');
      return u.toString();
    } catch (_) { return href; }
  }

  function flash(btn, text, ok) {
    if (!btn) return;
    const orig = btn.dataset.rlLabel || btn.innerHTML;
    btn.dataset.rlLabel = orig;
    btn.innerHTML = `<i class="fa-solid ${ok ? 'fa-check' : 'fa-triangle-exclamation'}"></i> ${text}`;
    clearTimeout(btn._rlTimer);
    btn._rlTimer = setTimeout(() => { btn.innerHTML = orig; }, 1600);
  }

  async function writeClipboard(text) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) { /* fall through to the textarea path */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:-1000px;left:-1000px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand && document.execCommand('copy');
      ta.remove();
      return !!ok;
    } catch (_) { return false; }
  }

  async function copy(btn) {
    const url = linkUrl();
    const ok = await writeClipboard(url);
    flash(btn, ok ? 'Copied' : 'Copy failed', ok);
    return ok;
  }

  function buttonHtml() {
    return '<button type="button" class="yc-copy-link" title="Copy a link to this record" ' +
      'onclick="ycRecordLink.copy(this)" ' +
      'style="font-size:11px;padding:3px 9px;border:1px solid var(--border);background:transparent;' +
      'color:var(--text);border-radius:6px;cursor:pointer;white-space:nowrap">' +
      '<i class="fa-solid fa-link"></i> Copy link</button>';
  }

  window.ycRecordLink = { report, copy, buttonHtml, linkUrl };
})();
