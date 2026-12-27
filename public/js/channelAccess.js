// public/js/channelAccess.js
//
// YCChannelAccess.mount(host, opts) → { reload(), close(), isBusy(), rename(head) }
//
// Who may Read / Send / Manage one mailbox or phone line, with the Everyone
// (all staff) entry: the ONE Access screen, used by mailboxAdmin.html (Channels:
// both kinds) and settings.html (Manage access).
// Routes: /api/mailboxes/:id/grants[/:grantId], /api/phone-lines/:id/grants[/:grantId]
// (services/mailboxService.js decides; a route pins its channel from the URL).
//
// opts:
//   apiSend     (path, method, body) → the parsed answer, or throws an Error
//               whose message is the server's (.status when it answered)
//   kind        'mailbox' | 'phone_line';  channelId
//   title       what the channel is called; sub, inactive: said beside it
//   named       how a question names it ("Remove X's access to …?"); default title
//   users       () → the people Add may offer (an array, or a promise of one);
//               asked again at every read, so a host that fetches them keeps them
//   viewer      { userId, su }
//   toast       (words) → says a change went through; without it the screen does
//   onChanged   ({ refused, read, everyone, self }) → a change was answered and
//               what is stored was read again (read: that worked). Called for a
//               change even when its screen has been closed since
//   onClosed    given = the screen has its own box, heading and Close button
//   person, empty, hint   words that differ from the kind's own (below)
//
// Rules:
//   - A change is sent once: its control stays off, in every screen of that
//     channel (also one opened since), until it is answered and drawn.
//   - What is shown after the last answer is what is stored: an answer is drawn
//     as it came only while no later change was sent; else read again.
//   - Refused, or the answer lost: what is stored is read again and shown under
//     the server's words. Not readable either: "—", and nothing left to tick.
//   - An answer for a screen that is closed draws nothing.
//   - The keyboard's place (person + box) survives a redraw, unless the person
//     has gone elsewhere.
//   - Giving up your own Manage asks first; a superuser keeps access, so is not asked.
// Server strings are set as text. The styles are its own (yc-acc-, theme.css
// tokens); labels and hints carry the shared classes, with their values.
(function (root) {
  'use strict';

  const FLAGS = [['can_read', 'Read'], ['can_send', 'Send'], ['can_manage', 'Manage']];
  const EVERYONE = 'Everyone (all staff)';
  const KINDS = {
    mailbox: {
      base: '/api/mailboxes/',
      empty: 'No grants — only superusers can use this mailbox.',
      hint: 'Changes save as you tick. A grant keeps at least one box ticked — use Remove to take access away.',
    },
    phone_line: {
      base: '/api/phone-lines/',
      empty: 'No grants — only superusers (and, read-only, attorneys) can use this line.',
      hint: "Read = this line's texts and calls in Comms → Phone. Send = texting from it (Comms, the contact Communicate tab, the sending forms). Manage = granting others. Changes save as you tick; a grant keeps at least one box — use Remove to take access away. Superusers need no grant; attorneys read every line without one; automations are never checked.",
    },
  };

  const STYLE = `
.yc-acc, .yc-acc * { box-sizing: border-box; }
.yc-acc { min-width: 0; color: var(--text); font-size: 12.5px; }
.yc-acc [hidden] { display: none; }
.yc-acc-boxed { margin: 12px 0; padding: 12px 14px; background: var(--surface); border: 1px solid var(--border); border-radius: 6px; }
.yc-acc-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 8px; }
.yc-acc-title { flex: 1 1 auto; min-width: 0; margin: 0; font-size: 13px; font-weight: 700; overflow-wrap: anywhere; }
.yc-acc-title .yc-acc-sub { display: inline; font-size: inherit; }
.yc-acc-sub { display: block; font-size: 11px; font-weight: 400; color: var(--text-muted); }
.yc-acc-badge { display: inline-block; font-size: 10.5px; font-weight: 400; line-height: 1.5; padding: 0 6px; border-radius: 8px; border: 1px solid var(--border); color: var(--text-muted); }
.yc-acc-badge.yc-acc-off { color: var(--warn); border-color: var(--warn); }
.yc-acc-msg { margin-bottom: 10px; padding: 8px 10px; border: 1px solid var(--danger); border-radius: 4px; background: var(--danger-soft); color: var(--danger-on-soft); font-size: 12px; overflow-wrap: anywhere; }
.yc-acc-msg:empty { display: none; }
.yc-acc-msg.yc-acc-ok { border-color: var(--ok); background: var(--ok-soft); color: var(--ok-on-soft); }
.yc-acc .yc-flabel { display: block; margin: 0; font-size: var(--fs-sm); font-weight: 700; color: var(--text); }
.yc-acc .yc-hint { display: block; margin: 4px 0 0; font-size: var(--fs-xs); font-weight: 400; color: var(--text-muted); line-height: 1.45; }
.yc-acc-all { margin-bottom: 10px; }
.yc-acc-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
.yc-acc-row label { display: inline-flex; align-items: center; gap: 5px; font-size: var(--fs-sm); cursor: pointer; }
.yc-acc-row select { min-width: 0; max-width: 100%; margin: 0; background: var(--surface-2); color: var(--text); border: 1px solid var(--border); border-radius: 4px; padding: 6px 8px; font: inherit; }
.yc-acc-scroll { overflow-x: auto; margin-bottom: 10px; }
.yc-acc-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.yc-acc-table th { padding: 4px 6px; border-bottom: 1px solid var(--border); text-align: left; font-weight: 600; font-size: 11px; color: var(--text-muted); }
.yc-acc-table td { padding: 6px; border-bottom: 1px solid var(--border); vertical-align: middle; }
.yc-acc-table tbody tr:last-child td { border-bottom: 0; }
.yc-acc-table .yc-acc-flag { width: 1%; text-align: center; white-space: nowrap; }
.yc-acc-table .yc-acc-name { overflow-wrap: anywhere; }
.yc-acc-table .yc-acc-none { color: var(--text-muted); }
.yc-acc-btn { flex: 0 0 auto; background: var(--surface-2); color: var(--text); border: 1px solid var(--border); border-radius: 4px; padding: 3px 8px; font: inherit; font-size: 11px; line-height: 1.3; white-space: nowrap; cursor: pointer; }
.yc-acc-btn:hover { border-color: var(--accent); }
.yc-acc-btn.yc-acc-primary { background: var(--accent); color: var(--accent-text); border-color: var(--accent); font-weight: 600; }
.yc-acc-btn.yc-acc-danger { color: var(--danger); border-color: var(--danger); }
.yc-acc-btn.yc-acc-danger:hover:not(:disabled) { background: var(--danger-fill); color: var(--fill-text); }
.yc-acc-btn:disabled { opacity: 0.5; cursor: not-allowed; }
@media (max-width: 560px) {
  .yc-acc-boxed { padding: 10px; }
  .yc-acc-table, .yc-acc-table tbody { display: block; width: 100%; }
  .yc-acc-table thead { display: none; }
  .yc-acc-table tr[data-grant] { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; padding: 8px 0; border-bottom: 1px solid var(--border); }
  .yc-acc-table tr[data-grant]:last-child { border-bottom: 0; }
  .yc-acc-table tr[data-grant] td { display: block; width: auto; min-width: 0; padding: 0; border: 0; }
  .yc-acc-table tr[data-grant] td.yc-acc-name { flex: 1 0 100%; }
  .yc-acc-table tr[data-grant] td[data-label] { display: inline-flex; align-items: center; gap: 4px; }
  .yc-acc-table tr[data-grant] td[data-label]::before { content: attr(data-label); font-size: 11px; color: var(--text-muted); }
  .yc-acc-table tr[data-grant] td:last-child { margin-left: auto; }
}`;

  const screens = new Set();  // the open ones
  const flights = new Map();  // 'kind:id' → the controls whose change is on its way
  let made = 0;

  const showing = (key) => [...screens].filter((s) => s.key === key);
  const busy = (key, control) => (flights.has(key) && flights.get(key).has(control));
  function hold(key, control) {
    if (!flights.has(key)) flights.set(key, new Set());
    flights.get(key).add(control);
  }
  function release(key, control) {
    flights.get(key).delete(control);
    if (!flights.get(key).size) flights.delete(key);
  }

  const nameOf = (u) => u.user_name || u.username || ('user ' + u.user);
  const wordsOf = (err) => String((err && err.message) || err);

  // A refused change in words, shown once what is stored has been read.
  function refusedWords(err) {
    const e = err || {};
    const words = String(e.message || 'Update failed').replace(/[.\s]+$/, '');
    return (e.status === 409 || e.status === 404 ? 'Someone else changed this meanwhile. ' : '') + words + '.';
  }

  function mount(host, opts) {
    const doc = host.ownerDocument;
    const kind = KINDS[opts.kind];
    const key = `${opts.kind}:${opts.channelId}`;
    const url = `${kind.base}${encodeURIComponent(opts.channelId)}/grants`;
    const viewer = opts.viewer || {};
    const id = `yc-acc-${++made}`;
    const words = {
      person: opts.person || 'User',
      empty: opts.empty || kind.empty,
      hint: opts.hint == null ? kind.hint : opts.hint,
    };
    let head = opts;

    let grants = null;          // the people; null = not known
    let everyone;               // the Everyone grant; null = none; undefined = not known (its ticks are off limits)
    let loading = true;         // nothing has been read yet
    let lost = false;           // the viewer gave up their own Manage here
    let users = null;           // null = not known
    let usersError = '';
    let asks = 0;               // for the users; only the newest answer counts
    let refused = '';           // why the last change was turned down; stands until the next change
    let loadError = '';
    let note = null;            // { text, ok }: anything else to say
    let sent = 0;               // changes made on this screen
    let reads = 0;              // only the newest read draws
    let reading = false;
    let newest = null;
    let focus = '';             // data-acc of the control the keyboard goes back to
    let closed = false;

    for (const s of [...screens]) if (s.host === host) s.close();
    if (!doc.getElementById('yc-acc-style')) {
      const style = doc.createElement('style');
      style.id = 'yc-acc-style';
      style.textContent = STYLE;
      doc.head.appendChild(style);
    }

    // ── DOM ──
    function el(tag, attrs, ...kids) {
      const n = doc.createElement(tag);
      for (const [k, v] of Object.entries(attrs || {})) {
        if (v === true) n.setAttribute(k, '');
        else if (v !== false && v != null) n.setAttribute(k, v);
      }
      n.append(...kids.filter((x) => x != null && x !== ''));
      return n;
    }
    const button = (text, look, attrs) => el('button', { type: 'button', class: `yc-acc-btn ${look}`.trim(), ...attrs }, text);
    const tick = (label, attrs) => el('label', {}, el('input', { type: 'checkbox', ...attrs }), ` ${label}`);

    const title = el('h3', { class: 'yc-acc-title' });
    const msg = el('div', { class: 'yc-acc-msg', role: 'status', 'data-acc-msg': true });
    const allBoxes = FLAGS.slice(0, 2).map(([f, label]) => tick(label, { 'data-acc': `all:${f}`, 'data-acc-all': f, 'aria-label': `${label} for ${EVERYONE}`, disabled: true }));
    const tbody = el('tbody', { 'data-acc-people': true });
    const picker = el('select', { 'data-acc': 'user', 'data-acc-user': true });
    const newBoxes = FLAGS.map(([f, label]) => tick(label, { 'data-acc': `new:${f}`, 'data-acc-new': f, checked: f === 'can_read' }));
    const add = button('Add', 'yc-acc-primary', { 'data-acc': 'add', 'data-acc-act': 'add' });
    const spaced = (nodes) => nodes.flatMap((n) => [' ', n]);
    const box = el('div', { class: `yc-acc${opts.onClosed ? ' yc-acc-boxed' : ''}`, 'data-channel': key },
      opts.onClosed ? el('div', { class: 'yc-acc-head' }, title, ' ', button('Close', '', { 'data-acc': 'close', 'data-acc-act': 'close' })) : null,
      msg,
      el('div', { class: 'yc-acc-all', role: 'group', 'aria-labelledby': `${id}-all` },
        el('div', { class: 'yc-acc-row' }, el('span', { class: 'yc-flabel', id: `${id}-all` }, EVERYONE), ...spaced(allBoxes)), ' ',
        el('span', { class: 'yc-hint' }, 'Every staff member, now and in future, gets what is ticked here; untick both to take it away. Manage is always given by name.')),
      el('div', { class: 'yc-acc-scroll' }, el('table', { class: 'yc-acc-table' },
        el('thead', {}, el('tr', {}, el('th', {}, words.person), ...FLAGS.map(([, label]) => el('th', { class: 'yc-acc-flag' }, label)), el('th', { class: 'yc-acc-flag' }))),
        tbody)),
      el('div', { class: 'yc-acc-row' }, picker, ...spaced(newBoxes), ' ', add),
      words.hint ? el('span', { class: 'yc-hint' }, words.hint) : null);

    const $$ = (sel) => [...box.querySelectorAll(sel)];
    const grantOf = (n) => (grants || []).find((g) => String(g.id) === n.closest('tr[data-grant]').dataset.grant);

    // ── Drawing ──
    function drawHead() {
      title.replaceChildren(`Access — ${head.title}`);
      if (head.sub) title.append(' ', el('span', { class: 'yc-acc-sub' }, head.sub));
      if (head.inactive) title.append(' ', el('span', { class: 'yc-acc-badge yc-acc-off' }, 'inactive'));
      picker.setAttribute('aria-label', `Person to give access to ${head.title}`);
    }

    function drawMsg() {
      const could = loadError ? `Couldn't load access: ${loadError}` : '';
      if (note) msg.textContent = note.text;
      else if (refused) msg.textContent = `${refused} ${could || (reading ? '' : 'What is shown now is what is stored.')}`.trim();
      else msg.textContent = could || (usersError ? `Couldn't load users: ${usersError}` : '');
      msg.classList.toggle('yc-acc-ok', !!(note && note.ok));
    }

    function say(text, ok) {
      refused = '';
      note = text ? { text, ok: !!ok } : null;
      drawMsg();
      const said = note;
      if (ok) root.setTimeout(() => { if (note === said) { note = null; drawMsg(); } }, 3000);
    }

    function row(g) {
      const who = nameOf(g);
      return el('tr', { 'data-grant': g.id },
        el('td', { class: 'yc-acc-name' }, who,
          ...(Number(g.user) === Number(viewer.userId) ? [' ', el('span', { class: 'yc-acc-badge' }, 'you')] : []),
          ...(g.user_auth === 'disabled' ? [' ', el('span', { class: 'yc-acc-badge yc-acc-off' }, 'disabled')] : []),
          ' ', el('span', { class: 'yc-acc-sub' }, `granted by ${g.granted_by_username || ('user ' + g.granted_by)}`)),
        ...FLAGS.map(([f, label]) => el('td', { class: 'yc-acc-flag', 'data-label': label },
          el('input', { type: 'checkbox', 'data-acc': `g:${g.id}:${f}`, 'data-acc-flag': f, checked: !!g[f], 'aria-label': `${label} for ${who}` }))),
        el('td', { class: 'yc-acc-flag' }, button('Remove', 'yc-acc-danger', { 'data-acc': `g:${g.id}:remove`, 'data-acc-act': 'remove' })));
    }

    // What may be pressed now. Changes no tick: one on its way shows as pressed
    // until a read draws its row again, then what that read found stored.
    function setAble() {
      allBoxes.forEach((l) => { l.firstChild.disabled = everyone === undefined || busy(key, 'all'); });
      $$('tr[data-grant]').forEach((tr) => {
        const mine = `g:${tr.dataset.grant}:`;
        const boxes = [...tr.querySelectorAll('[data-acc-flag]')];
        const going = boxes.map((b) => busy(key, b.dataset.acc));
        const removing = busy(key, `${mine}remove`);
        boxes.forEach((b, i) => { b.disabled = going[i] || removing; });
        tr.querySelector('[data-acc-act="remove"]').disabled = removing || going.includes(true);
      });
      const noAdd = loading || lost || !picker.value || busy(key, 'add');
      [picker, add, ...newBoxes.map((l) => l.firstChild)].forEach((n) => { n.disabled = noAdd; });
    }

    function drawAll() {
      allBoxes.forEach((l) => { l.firstChild.checked = !!(everyone && everyone[l.firstChild.dataset.accAll]); });
      const line = (text) => [el('tr', {}, el('td', { colspan: 5, class: 'yc-acc-none' }, text))];
      tbody.replaceChildren(...(grants === null ? line(loading ? 'Loading…' : '—')
        : grants.length ? grants.map(row)
          : line(everyone ? 'No one has access by name.' : words.empty)));
      drawPicker();
      drawMsg();
    }

    function drawPicker() {
      const taken = new Set((grants || []).map((g) => Number(g.user)));
      const choices = (users || []).filter((u) => !taken.has(Number(u.user)));
      const before = picker.value;
      picker.replaceChildren(...(choices.length
        ? choices.map((u) => el('option', { value: u.user }, nameOf(u)))
        : [el('option', { value: '' }, users ? 'No one left to add' : usersError ? '—' : 'Loading…')]));
      if (choices.some((u) => String(u.user) === before)) picker.value = before;
    }

    // Runs `change` and gives the keyboard back the control it was on, now or
    // when that can be used again — never away from where the person has gone.
    function keepingFocus(change) {
      const at = doc.activeElement;
      if (at && box.contains(at) && at.dataset.acc) focus = at.dataset.acc;
      else if (at && at !== doc.body) focus = '';
      change();
      setAble();
      if (!focus) return;
      const to = $$('[data-acc]').find((n) => n.dataset.acc === focus);
      if (to && to.disabled) return;
      focus = '';
      if (to && doc.activeElement !== to) to.focus();
    }
    const draw = () => keepingFocus(drawAll);
    const sync = () => keepingFocus(() => {});

    // ── Reading ──
    async function readUsers() {
      const mine = ++asks;
      let list = null;
      let failed = '';
      try {
        list = (await opts.users()) || [];
      } catch (err) {
        failed = wordsOf(err);
      }
      if (closed || mine !== asks) return;
      if (list) users = list; // a failed read takes nothing away: what was known, and the person chosen, stay
      usersError = failed;
      keepingFocus(() => { drawPicker(); drawMsg(); }); // not the people: a tick may be on its way
    }

    // Reads and draws what is stored, `why` = a refused change's words over it.
    // True when read. A read overtaken by a newer one answers what that one does.
    function read(why) {
      const mine = ++reads;
      reading = true;
      readUsers();
      newest = (async () => {
        let all = null;
        let failed = '';
        try {
          const data = await opts.apiSend(url, 'GET');
          all = Array.isArray(data && data.grants) ? data.grants : [];
        } catch (err) {
          failed = wordsOf(err);
        }
        if (closed) return false;
        if (why) { refused = why; note = null; }
        if (mine !== reads) { if (!reading) drawMsg(); return newest; }
        reading = loading = false;
        loadError = failed;
        if (failed) note = null;
        else lost = false;
        grants = all && all.filter((g) => g.everyone !== true);
        everyone = all ? all.find((g) => g.everyone === true) || null : undefined;
        draw();
        return !failed;
      })();
      return newest;
    }

    // ── Changing ──
    // A change to this channel was answered; this screen shows what it left.
    async function settle({ err, answer, control, nth, input, body, gone, done }) {
      let ok = true;
      if (gone) {
        lost = true;
        grants = null;
        everyone = undefined;
        reads++; // a read on its way would only say it may not
        reading = false;
        newest = Promise.resolve(false); // what that read answers now
        draw();
        return false;
      }
      if (!err && control === 'add') newBoxes.forEach((l) => { l.firstChild.checked = l.firstChild.dataset.accNew === 'can_read'; });
      // In place only when this is the newest change and its row was not redrawn
      // since: an older answer does not know what the later ones stored.
      if (!err && input && tbody.contains(input) && !reading && nth === sent) {
        const g = grantOf(input);
        Object.assign(g, (answer && answer.grant) || body);
        input.closest('tr').querySelectorAll('[data-acc-flag]').forEach((b) => {
          if (b === input || !busy(key, b.dataset.acc)) b.checked = !!g[b.dataset.accFlag];
        });
      } else ok = await read(err ? refusedWords(err) : '');
      if (ok && !err && !opts.toast) say(done, true);
      return ok;
    }

    async function change({ control, method, grant, body, done, input, self = false, gone = false }) {
      const nth = ++sent;
      hold(key, control);
      say('');
      showing(key).forEach((s) => s.sync());
      let answer; let err = null;
      try {
        answer = await opts.apiSend(url + (grant ? `/${encodeURIComponent(grant.id)}` : ''), method, body);
      } catch (e) {
        err = e || {};
      }
      if (!err && opts.toast) opts.toast(done);
      const shown = await Promise.all(showing(key).map((s) => s.settle({ err, answer, control, nth, input, body, gone: gone && !err, done })));
      release(key, control);
      showing(key).forEach((s) => s.sync());
      if (opts.onChanged) opts.onChanged({ refused: !!err, read: shown.includes(true), everyone: control === 'all', self });
    }

    const isMe = (g) => Number(g.user) === Number(viewer.userId);
    const named = () => head.named || head.title;

    // The first tick makes the Everyone grant, a later one changes it, unticking the last removes it.
    function tickEveryone(input) {
      if (everyone === undefined || busy(key, 'all')) return;
      const next = Object.fromEntries(allBoxes.map((l) => [l.firstChild.dataset.accAll, l.firstChild.checked]));
      const about = { control: 'all', done: 'Access updated' };
      if (!everyone) change({ ...about, method: 'POST', body: { everyone: true, ...next } });
      else if (!next.can_read && !next.can_send) change({ ...about, method: 'DELETE', grant: everyone });
      else change({ ...about, method: 'PATCH', grant: everyone, body: { [input.dataset.accAll]: input.checked } });
    }

    function tickPerson(input) {
      const g = grantOf(input);
      const flag = input.dataset.accFlag;
      if (!g || busy(key, input.dataset.acc)) return;
      if (!input.checked && !FLAGS.some(([f]) => f !== flag && g[f])) {
        input.checked = true;
        say('A grant keeps at least one box ticked — use Remove to take access away.');
        return;
      }
      const gone = isMe(g) && !viewer.su && flag === 'can_manage' && !input.checked;
      if (gone && !root.confirm(`Stop managing ${named()}? You can't give Manage back to yourself — a superuser or another manager would have to.`)) {
        input.checked = true;
        return;
      }
      change({ control: input.dataset.acc, method: 'PATCH', grant: g, body: { [flag]: input.checked }, done: 'Access updated', input, self: isMe(g), gone });
    }

    function addPerson() {
      if (!picker.value || busy(key, 'add')) return;
      const body = { user: Number(picker.value) };
      newBoxes.forEach((l) => { body[l.firstChild.dataset.accNew] = l.firstChild.checked; });
      if (!FLAGS.some(([f]) => body[f])) { say('Tick at least one of Read, Send, Manage.'); return; }
      change({ control: 'add', method: 'POST', body, done: 'Access granted', self: isMe(body) });
    }

    function removePerson(btn) {
      const g = grantOf(btn);
      if (!g || busy(key, btn.dataset.acc)) return;
      const gone = isMe(g) && !viewer.su;
      if (!root.confirm(gone
        ? `Remove your own access to ${named()}? You lose Manage on it too.`
        : `Remove ${nameOf(g)}'s access to ${named()}?`)) return;
      change({ control: btn.dataset.acc, method: 'DELETE', grant: g, done: 'Access removed', self: isMe(g), gone });
    }

    function close() {
      closed = true;
      screens.delete(screen);
      box.remove();
    }

    box.addEventListener('change', (e) => {
      if (e.target.dataset.accAll) tickEveryone(e.target);
      else if (e.target.dataset.accFlag) tickPerson(e.target);
    });
    box.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-acc-act]');
      if (!btn) return;
      if (btn.dataset.accAct === 'add') addPerson();
      else if (btn.dataset.accAct === 'remove') removePerson(btn);
      else { close(); opts.onClosed(); }
    });

    const screen = { key, host, close, settle, sync };
    screens.add(screen);
    drawHead();
    draw();
    host.appendChild(box);
    read('').then(() => { if (opts.onClosed && !closed && box.scrollIntoView) box.scrollIntoView({ block: 'nearest' }); });

    return {
      reload: () => read(''),
      close,
      isBusy: () => flights.has(key),
      rename: (h) => { head = h; drawHead(); },
    };
  }

  root.YCChannelAccess = { mount };
}(window));
