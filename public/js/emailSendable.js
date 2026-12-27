// public/js/emailSendable.js
//
// YCEmailSendable.filterSelect(select, apiSend, { preferred, keep })
// YCEmailSendable.load(apiSend)      → Set of addresses | null (could not be read)
// YCEmailSendable.only(list, allowed) → the {email, …} entries in it (null = all)
//
// The page half of the send check on staff email (E1b): the server refuses a
// staff login that sends from a mailbox's address without Send on that mailbox
// (services/mailboxService.js staffEmailSendGate). The pickers that send
// directly fill themselves from the shell's firmData.emailFrom (every sender:
// automation, brand and settings editors need them all, so it is not filtered at
// the source); this leaves in ONE of them the senders the signed-in user may use:
// GET /api/email-senders/sendable. The mail twin of js/phoneSendable.js.
//
//   - a sender the user may not use is REMOVED — never shown, then refused;
//   - an option with an empty value ("— Select sender —", "— none —") is never
//     removed, and a select that has one is NEVER given a sender the user did
//     not pick: when the selected one went, the empty option is selected. The
//     sending forms count on it (their "BUG FIX, not decoration" comment);
//   - a select without one (Communicate): `preferred` (the user's default) when
//     it is still there, else the first left;
//   - `keep`: a value that stays although it is not allowed, saying so (My
//     profile: opening the page must not change the stored default);
//   - a change of the selection fires `change`, so the signature follows;
//   - no sender left → the empty option says so and the select is disabled —
//     unless the empty option is itself a choice ("— none —");
//   - the list cannot be read → the select stays as it was; the server decides.
//
// campaign.html rebuilds its one select for text, marketing and plain email, so
// it filters the LIST (load + only) before drawing.
//
// Builds DOM with createElement/textContent only. filterSelect resolves
// { filtered: boolean, sendable: number|null }.
(function (root) {
  'use strict';

  const NONE = 'No address you can send from — ask whoever manages the mailboxes';

  async function load(apiSend) {
    if (typeof apiSend !== 'function') return null;
    try {
      const data = await apiSend('/api/email-senders/sendable', 'GET');
      return data && Array.isArray(data.senders) ? new Set(data.senders.map((s) => String(s && s.email))) : null;
    } catch (_) {
      return null;
    }
  }

  const only = (list, allowed) => (allowed ? (list || []).filter((e) => allowed.has(String(e.email))) : list || []);

  async function filterSelect(select, apiSend, opts) {
    const o = opts || {};
    const allowed = select ? await load(apiSend) : null;
    if (!allowed) return { filtered: false, sendable: null };
    const before = select.value;
    for (const opt of Array.from(select.options)) {
      if (opt.value === '' || allowed.has(opt.value)) continue;
      if (o.keep && opt.value === o.keep) {
        if (!opt.dataset.noSend) { opt.dataset.noSend = '1'; opt.textContent += ' — you can’t send from it'; }
      } else opt.remove();
    }
    const senders = Array.from(select.options).filter((x) => x.value !== '');
    let empty = Array.from(select.options).find((x) => x.value === '') || null;
    if (!senders.length && !(empty && !empty.disabled)) {
      if (!empty) {
        empty = select.ownerDocument.createElement('option');
        empty.value = '';
        empty.disabled = true;
        select.appendChild(empty);
      }
      empty.textContent = NONE;
      select.disabled = true;
    }
    // before === '' on a select with no empty option: its default was no option at all
    if (!Array.from(select.options).some((x) => x.value === before)) {
      const pref = o.preferred != null ? senders.find((x) => x.value === String(o.preferred)) : null;
      (empty || pref || senders[0]).selected = true;
    }
    if (select.value !== before) {
      select.dispatchEvent(new select.ownerDocument.defaultView.Event('change', { bubbles: true }));
    }
    return { filtered: true, sendable: senders.length };
  }

  root.YCEmailSendable = { filterSelect, load, only, NONE };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.YCEmailSendable;
})(typeof window !== 'undefined' ? window : globalThis);
