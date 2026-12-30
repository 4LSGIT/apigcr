/* public/js/ycDraftView.js — the view of ONE message draft (an email or a
 * text) that an AI connection filed for the signed-in person (message drafts
 * D2; ref/MCP_OAUTH_DESIGN.md §15.2). It is the one door for a filed draft,
 * and it is not a compose box: nothing puts text into a box the person takes
 * for their own typing.
 *
 *   window.ycDraftView.openPending()   opens the draft THIS PAGE'S OWN address
 *                                      named when it loaded (?draft=<digits>),
 *                                      once; no arguments
 *   window.ycDraftView.forget()        drops that id and closes the view
 *                                      (the shell's logout)
 *   window.ycDraftView.close()         closes it (not while a send is going)
 *   window.ycDraftView.isOpen()        → boolean
 *
 * THE RULES
 *   1. ONE WAY IN. The id is read from this page's address ONCE, when this
 *      file loads, and kept here in a closure: digits only (one `draft`
 *      parameter, a whole number above zero); anything else is ignored. The
 *      shell calls openPending() after sign-in (public/index.html
 *      loadUserContext); the id is then used up and the parameter is taken
 *      out of the address bar. It is written to no storage. No function here
 *      takes an id or any text: no launcher item, no message from a frame and
 *      no pane can name a draft to open or hand this view a word.
 *      ONE VIEW AT A TIME: when the address named a filed snippet too and its
 *      view (public/js/ycSnippetView.js) is open, the draft is not opened; its
 *      id is dropped and its parameter taken out all the same.
 *   2. WHO MAY OPEN IT IS DECIDED BY THE SERVER. GET /api/mcp-drafts/:id
 *      answers the draft's owner, and with ONE 404 for everything else. This
 *      file shows that 404 as one sentence, whatever the cause.
 *   3. NOTHING IS SENT ON OPEN. Opening fetches and shows. Send is the
 *      person's own act on the Send button, and ONE act is ONE send: a click,
 *      or Enter / Space pressed while the button itself has the focus — which
 *      it gets only from the person's own Tab presses (it is last in the
 *      order) or their click, never from this file. A held key starts
 *      nothing. While a send is going the button is off, and so are Discard
 *      and Close.
 *   4. EVERYTHING FROM THE DRAFT IS TEXT. What cannot be changed (From, the
 *      app's name, the message it answers, whose each address is) is put on
 *      the page with textContent, with hidden and direction-changing
 *      characters SHOWN as ⟨U+202E⟩ (public/js/ycHiddenText.js). What can be
 *      changed (To, Cc, Subject, the message) is the value of a plain
 *      textarea — never markup, never a link, never cut short: each wraps, and
 *      every recipient is also written out in full under its field. When what
 *      is about to be sent holds such a character, a block says so and shows
 *      each field with the characters marked.
 *   5. WHOSE ADDRESS IS IT. Under To and Cc each address or number is written
 *      out once — an address twice in To and Cc is one recipient, as the send
 *      route counts it — with the contact it belongs to in YisraCase, as the
 *      server found it: this page's words first, then the contact's NAME in a
 *      box of its own with the contact's id, so a name cannot pass for this
 *      page's words. The row looks the same whether or not a contact was
 *      found, but for one thing: "not a contact in YisraCase" is set apart.
 *      The page vouches for nobody. A recipient the person typed reads
 *      "changed by you, not checked" until the server has been asked about it
 *      (when the field is left); it never keeps another address's answer. An
 *      address holding a letter that is not a plain English letter is flagged
 *      (ycHiddenText.hasOtherLetters). A reply that goes to nobody at the
 *      address of the message it answers says so above the recipients; when
 *      that address cannot be read, a notice says so instead of nothing.
 *   6. THE SEND IS THE ORDINARY ONE. Send calls POST /api/mail/send or
 *      POST /api/phone-lines/:id/sms through the shell's apiSend, with the
 *      person's own login, by way of ycOptoutAck.send (public/js/optoutAck.js)
 *      as the compose boxes do: the access check, the superuser's password
 *      step, the opted-out warning, the question asked while the firm is
 *      closed and the limits are those routes' own. An email goes as
 *      body_text, never body_html. A reply names the stored message and says
 *      quote_original false: the person never saw the original's text here,
 *      so it is not carried out with their answer. The mailbox's signature is
 *      added as the mail hub's composer adds it by default, and the view says
 *      so and lets the person leave it off.
 *   7. SENT ONCE. What is sent is what the boxes hold when Send is pressed:
 *      they are read again then, and if the recipients are not the ones the
 *      rows under them showed, the rows are redrawn and a second press is
 *      asked for. Before a send the view reads the draft again: one that was
 *      sent or discarded meanwhile, whose sender can no longer send, or that
 *      no longer opens is shown as that, and nothing is sent. Then it MARKS
 *      the draft (POST /api/mcp-drafts/:id/sending: the server counts one
 *      more started send and answers this call's own count) and calls the
 *      send route only when that succeeded AND the count is exactly one more
 *      than the count the re-read just showed: anything else means another
 *      start was made in between, and this press stops. The page remembers
 *      the count of its own latest start (myStart). A draft whose count is
 *      not 0 and not that number — read on open or on the re-read — carries
 *      a start this page does not account for, and is shown with a warning:
 *      it may or may not have gone out. The send
 *      carries an Idempotency-Key made of the draft's id and a SHA-256 of
 *      exactly what is being sent: a second press, a retry or another tab
 *      with the same words is answered with the first result and sends
 *      nothing more; words the person changed are a new message. When the
 *      send route's answer is a refusal made before anything was dispatched
 *      (any 4xx, a declined prompt), the view says this press sent nothing.
 *      When no answer came, or a server error did, it says it is NOT KNOWN
 *      whether the message went and keeps saying so for as long as the page
 *      is open — beside every later "not sent" and beside a discard too.
 *      While an attempt is unknown (on this page, or by the server's count),
 *      Send stays off until the person ticks that they checked. A ticked
 *      start makes the count this page's own, so it asks for no further
 *      tick; but where it went over a start made elsewhere, what became of
 *      THAT start is known by the tick alone, and the page's words keep to
 *      "may or may not" for as long as it is open (vouched). At the count
 *      where the server starts no further send there is no Send. A send made
 *      WITH the tick is a deliberate new send: the send routes keep the first
 *      key's claim after a failure they cannot vouch for, so the same key
 *      would be refused for good; a ticked send carries the same key plus
 *      `:r<n>.<page>` (n: the ticked attempts for this draft on this page, the
 *      same until one settles; page: eight hex digits drawn when this file
 *      loaded, so a reloaded page never meets its own earlier claim). After a
 *      success it tells the server (POST /api/mcp-drafts/:id/sent), which only
 *      records; when that fails the view says the message WAS sent and the
 *      record was not made.
 *   8. EDITS LIVE HERE ONLY. Nothing the person types is saved to the draft;
 *      closing the view drops it.
 *
 * Draws in the shell document, z-index 1053 — the filed snippet's view's
 * layer; the two are never open together (rule 1). SweetAlert2 (1060) appears
 * on top: the Discard question, the closed-firm question, the password step.
 * Keys typed inside stop at its root; Tab cycles inside; a key aimed behind it
 * is stopped (Esc closes) unless it is aimed at a SweetAlert.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  var PARAM = 'draft';
  var ID_RE = /^[1-9]\d{0,15}$/;
  var READ_URL = '/api/mcp-drafts/';
  var MAIL_URL = '/api/mail/send';
  var SMS_URL = function (lineId) { return '/api/phone-lines/' + lineId + '/sms'; };
  var VALUE_MAX = 254;             // characters of one recipient the lookup takes
  var REF_MAX = 512;               // characters of the reference /sent takes
  var KEY_PREFIX = 'mcpdraft:';

  var T = Object.freeze({
    heading: 'Message draft from an AI connection',
    loading: 'Loading…',
    notFound: 'No draft opens from this link for your account. A link opens only for the person whose AI connection filed it.',
    loadFailed: 'The draft could not be loaded. Close this and open the link again.',
    gone: 'This draft no longer opens for your account, or drafts have been switched off. Nothing was sent.',
    goneMaybe: 'This draft no longer opens for your account, or drafts have been switched off. An earlier attempt may or may not have sent it. Look in the mailbox or the conversation.',
    intro: 'An AI app you connected wrote this draft. Nobody has sent it. It goes out only if you press Send, and then it is sent by you, under your own login.',
    introPlain: 'An AI app you connected wrote this draft.',
    introMaybe: 'An AI app you connected wrote this draft. It goes out only if you press Send, and then it is sent by you, under your own login.',
    nameLabel: 'The name the app gave itself (its own word, not verified)',
    kindEmail: 'Email',
    kindSms: 'Text message',
    warn: 'Read all of it and check who it goes to before you press Send. It is sent as you and cannot be taken back. Send it only if you asked your AI app for exactly this.',
    editHint: 'You may change anything except From. What you change stays on this page: it is not saved to the draft.',
    fromLabel: 'From',
    fromHint: 'To send from somewhere else, discard this draft and ask your AI app again.',
    toLabel: 'To',
    ccLabel: 'Cc',
    toHintEmail: 'Addresses, separated by commas. To and Cc together: at most {n}.',
    toHintSms: 'One US phone number.',
    subjectLabel: 'Subject',
    bodyLabel: 'Message',
    replyLabel: 'In reply to',
    replyHint: 'The message it answers is not quoted in what you send.',
    replyGone: 'This draft answers a message you can no longer read, so it cannot be sent from here. Discard it and ask your AI app again.',
    replyGoneLine: 'a message you can no longer read',
    noSubject: '(no subject)',
    sigOn: 'Add this mailbox\'s signature under the message. It is not shown here.',
    sigNone: 'No signature is added.',
    whoKnown: 'a contact in YisraCase, named:',
    whoNoName: '(no name)',
    whoId: 'contact {id}',
    otherLetters: 'This address holds letters that are not plain English letters. Check it character by character.',
    replyNotSender: 'This reply does not go to the person who wrote the message it answers.',
    replySenderUnread: 'The address of the person who wrote the message this answers could not be read. Check who this goes to.',
    recipientsChanged: 'The recipients changed. Check them and press Send again.',
    whoUnknown: 'not a contact in YisraCase',
    whoUnchecked: 'changed by you, not checked',
    hidden: 'What you are about to send holds {n} hidden, direction-changing or unusual-space character(s). They are shown here as ⟨U+…⟩ so you can see them. Take them out unless you put them there yourself.',
    countChars: '{c} characters, {l} line(s). Scroll the box to read all of it.',
    sent: 'Sent {when}. This draft cannot be sent again.',
    sentNoTime: 'Sent. This draft cannot be sent again.',
    discardedState: 'Discarded {when}. It was not sent and can no longer be sent from here.',
    discardedNoTime: 'Discarded. It was not sent and can no longer be sent from here.',
    discardedMaybe: 'Discarded {when}. An earlier attempt may or may not have sent it. It can no longer be sent from here.',
    discardedMaybeNoTime: 'Discarded. An earlier attempt may or may not have sent it. It can no longer be sent from here.',
    noAccess: 'You can no longer send from the mailbox or phone line this draft names: your access changed, or it is gone. It cannot be sent from here. Discard it and ask your AI app again.',
    readOnly: 'You can read this mailbox or phone line but may not send from it, so this draft cannot be sent from here. Ask whoever manages it for Send access, or discard the draft.',
    cannotSend: ' It cannot be sent from here.',
    noShell: 'Sending is not available on this page.',
    needTo: 'Not sent: add at least one address in To.',
    needNumber: 'Not sent: To must be one US phone number, 10 digits.',
    tooMany: 'Not sent: To and Cc together may hold at most {n} addresses.',
    badAddress: 'Not sent: every entry in To and Cc must be an email address, with nothing else around it.',
    needSubject: 'Not sent: add a subject.',
    longSubject: 'Not sent: the subject may be at most {n} characters.',
    needBody: 'Not sent: the message is empty.',
    longBody: 'Not sent: the message may be at most {n} characters.',
    checking: 'Checking the draft…',
    recheckFailed: 'Not sent: the draft could not be checked just now. Try again.',
    changedMeanwhile: 'Not sent: this draft changed since you opened it.',
    markFailed: 'Not sent: the draft could not be marked. Try again.',
    startLimit: 'Not sent: a send was started from this draft too many times. It can no longer be sent from here. Discard it and ask your AI app again.',
    startLimitState: 'A send was started from this draft too many times. It can no longer be sent from here. Discard it and ask your AI app again.',
    startedBefore: 'A send from this draft was started {when}. It may or may not have gone out. Look in the mailbox or the conversation before you send it.',
    startedBeforeNoTime: 'A send from this draft was started before. It may or may not have gone out. Look in the mailbox or the conversation before you send it.',
    startedKept: 'An earlier attempt from this draft may or may not have sent this message.',
    sending: 'Sending…',
    notSentClosed: 'Not sent. You chose not to send while the firm is closed.',
    notSentOptout: 'Not sent. You chose not to send to a recipient who has opted out.',
    notSentPassword: 'Not sent. Your password was not confirmed.',
    notSent: 'Not sent. The server answered: ',
    notSentPlain: 'Not sent. The server refused the message.',
    unknown: 'It is not known whether this message was sent: no answer came back. Look in the mailbox or the conversation before you do anything else. Do not send it again unless you have checked that it did not go.',
    unknownServer: 'The server reported a failure: {words}. YisraCase cannot be sure nothing went out. Look in the mailbox or the conversation before you send it again.',
    unknownEarlier: 'It is not known whether this message was sent: an earlier attempt to send exactly this did not finish. Look in the mailbox or the conversation before you do anything else.',
    unknownKept: 'An earlier attempt on this page may or may not have sent this message.',
    ackUnknown: 'I have checked, and this message did not go out. Let me send it.',
    sentRecorded: 'Sent.',
    sentNotRecorded: 'The message WAS sent. YisraCase could not record that on this draft, so this link may still show it as waiting. Do not send it again.',
    discardTitle: 'Discard this draft?',
    discardText: 'It will not be sent, and it can no longer be sent from this link. This cannot be undone.',
    discardTextMaybe: 'It can no longer be sent from this link. Discarding does not take back a message that already went out: an earlier attempt may or may not have sent it. This cannot be undone.',
    discardFailed: 'The draft could not be discarded.',
    escDirty: 'You changed this draft. Press Close to leave without sending; your changes are not saved.',
  });

  // ── the id this page's address named (rule 1) ────────────────────────
  function idFromAddress() {
    try {
      var all = new URL(window.location.href).searchParams.getAll(PARAM);
      if (all.length !== 1 || !ID_RE.test(all[0])) return null;
      var n = Number(all[0]);
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    } catch (_) { return null; }
  }
  /** Take the parameter out of the address bar, whatever it held. */
  function scrubAddress() {
    try {
      var u = new URL(window.location.href);
      if (!u.searchParams.has(PARAM)) return;
      u.searchParams.delete(PARAM);
      var qs = u.searchParams.toString();
      window.history.replaceState(window.history.state, '', u.pathname + (qs ? '?' + qs : '') + u.hash);
    } catch (_) { /* Safari throttles replaceState: a stale bar must not break the page */ }
  }
  var pending = idFromAddress();
  var unknownIds = {};             // rule 7: drafts whose send got no answer on this page, for as long as the page is open
  var myStart = {};                // rule 7: draft id → the count the server gave THIS page's own latest start
  var vouched = {};                // rule 7: drafts where this page started a TICKED send over a start it did not make. That
                                   // earlier start's end is known by the person's tick alone: it changes this page's WORDS
                                   // only, never whether it sends or asks for a tick. Kept as long as myStart is: the page's life.
  var STARTS_MAX = 200;            // services/mcpDrafts SEND_STARTS_MAX: at this count the server starts no further send
  var tickedDone = {};             // rule 7: draft id → ticked sends from this page that have settled
  // Eight hex digits for this page load (rule 7). Not a secret: it only keeps a reloaded page's ticked key off its own earlier one.
  var PAGE = (function () {
    try {
      var a = new Uint32Array(1);
      window.crypto.getRandomValues(a);
      return ('0000000' + a[0].toString(16)).slice(-8);
    } catch (_) { return ('0000000' + Math.floor(Math.random() * 4294967296).toString(16)).slice(-8); }
  })();

  // ── text (pure) ──────────────────────────────────────────────────────
  // What is SHOWN rather than drawn (rule 4): the ONE definition is public/js/ycHiddenText.js. Without it nothing
  // is shown at all (these throw; open() reports it).
  function scan(v, keep) { return window.ycHiddenText.scan(v, keep); }
  function visible(v, keep) { return scan(v, keep).text; }
  var BODY_KEEP = '\n\t\r';
  function fill(text, map) { return String(text).replace(/\{(\w+)\}/g, function (m, k) { return Object.prototype.hasOwnProperty.call(map, k) ? String(map[k]) : m; }); }
  function whenText(iso) {
    var d = new Date(iso);
    if (!iso || isNaN(d.getTime())) return '';
    try { return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); } catch (_) { return d.toISOString(); }
  }
  function lineCount(v) { var t = String(v == null ? '' : v); return t ? t.split(/\r\n|[\n\r\u2028\u2029]/).length : 0; }
  /** The entries of a To or Cc field: split on commas, semicolons and white space. */
  function emailList(text) { return String(text == null ? '' : text).split(/[\s,;]+/).filter(function (x) { return !!x; }); }
  /**
   * To and Cc as they are SENT → { to: [...], cc: [...] }: one address once, compared without regard to case, To
   * before Cc — the send route's own reading (mailboxSendService.validateSendBody), so the rows shown are the recipients sent.
   */
  function recipientsFrom(toText, ccText) {
    var seen = {};
    var once = function (list) {
      return list.filter(function (a) {
        var k = '$' + a.trim().toLowerCase();
        if (seen[k]) return false;
        seen[k] = true;
        return true;
      });
    };
    var to = once(emailList(toText));
    return { to: to, cc: once(emailList(ccText)) };
  }
  /** The address in a stored From line ("Name <a@b>" or "a@b"), lower case, or null when none can be read. */
  function addressIn(line) {
    var t = String(line == null ? '' : line).trim();
    var m = /<([^<>\s]+@[^<>\s]+)>\s*$/.exec(t);
    var a = m ? m[1] : (/^[^\s@<>"(),;:]+@[^\s@<>"(),;:]+$/.test(t) ? t : null);
    return a === null ? null : a.toLowerCase();
  }
  /** A US number as ten digits, or null (the phone route's own reading: 10 digits, optionally +1 / 1 before them). */
  function tenOf(text) {
    var raw = String(text == null ? '' : text).trim();
    if (!/^[\d\s().+-]*$/.test(raw)) return null;
    var d = raw.replace(/\D/g, '');
    if (d.length === 11 && d.charAt(0) === '1') d = d.slice(1);
    return d.length === 10 ? d : null;
  }
  /** One spelling per recipient, for "have we asked about this one": an address in lower case, a number as ten digits. */
  function keyOf(channel, v) {
    if (channel === 'sms') { var t = tenOf(v); return t === null ? 'raw:' + String(v).trim() : t; }
    return String(v).trim().toLowerCase();
  }
  function sha256Hex(text) {
    var subtle = window.crypto && window.crypto.subtle;
    if (!subtle || typeof subtle.digest !== 'function' || typeof window.TextEncoder !== 'function') return Promise.reject(new Error('no digest'));
    return Promise.resolve(subtle.digest('SHA-256', new window.TextEncoder().encode(text))).then(function (buf) {
      return Array.prototype.map.call(new Uint8Array(buf), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    });
  }

  // ── DOM ──────────────────────────────────────────────────────────────
  // Every rule is scoped by the id: style.css's global input / textarea / button rules (and its dark-theme button
  // rule) lose to it on specificity, never on load order. Field labels and hints take the shell's own classes
  // (.yc-flabel, .yc-hint: scripts.js dialog CSS); nothing here sets their font or colour.
  var CSS = [
    '#ycDraftView { position: fixed; inset: 0; z-index: 1053; display: flex; align-items: flex-start; justify-content: center;',
    '  padding: 6vh 16px 16px; box-sizing: border-box; }',
    '#ycDraftView[hidden] { display: none; }',
    '#ycDraftView .ydv-back { position: absolute; inset: 0; background: var(--backdrop); }',
    '#ycDraftView .ydv-box { position: relative; display: flex; flex-direction: column; width: 720px; max-width: 100%;',
    '  max-height: 88vh; min-height: 0; box-sizing: border-box; overflow: hidden; text-align: left;',
    '  font-family: var(--ui); background: var(--surface); color: var(--text); border: 1px solid var(--border-strong);',
    '  border-radius: var(--radius); box-shadow: var(--shadow-drawer); outline: none; }',
    '#ycDraftView .ydv-head { flex: 0 0 auto; display: flex; align-items: center; gap: 8px; min-width: 0;',
    '  padding: 6px 6px 6px 16px; border-bottom: 1px solid var(--border); }',
    '#ycDraftView .ydv-head h2 { flex: 1 1 auto; min-width: 0; margin: 0; font-size: var(--fs-lg); font-weight: 600; color: var(--text);',
    '  overflow-wrap: anywhere; }',
    '#ycDraftView .ydv-x { flex: 0 0 auto; width: var(--ctl-h); height: var(--ctl-h); min-width: 0; margin: 0; padding: 0;',
    '  cursor: pointer; font-size: var(--fs); background: transparent; color: var(--text-muted); border: 0;',
    '  border-radius: var(--radius-sm); }',
    // one scrolling column: its children are plain blocks, so none of them is squashed
    '#ycDraftView .ydv-body { flex: 1 1 auto; min-height: 0; min-width: 0; overflow-x: hidden; overflow-y: auto; padding: 10px 16px; }',
    '#ycDraftView .ydv-body > * { margin: 0 0 10px; max-width: 100%; box-sizing: border-box; }',
    '#ycDraftView .ydv-body > *:last-child { margin-bottom: 0; }',
    '#ycDraftView .ydv-body > [hidden] { display: none; }',
    '#ycDraftView .ydv-msg, #ycDraftView .ydv-intro { font-size: var(--fs); color: var(--text); overflow-wrap: anywhere; }',
    '#ycDraftView .ydv-intro { font-weight: 600; }',
    '#ycDraftView .ydv-facts { font-size: var(--fs-sm); color: var(--text-muted); overflow-wrap: anywhere; }',
    '#ycDraftView .ydv-name { padding: 6px 10px; font-size: var(--fs-sm); line-height: 1.45; overflow-wrap: anywhere;',
    '  color: var(--text); background: var(--surface-sunken); border: 1px dashed var(--border-strong); border-radius: var(--radius-sm); }',
    '#ycDraftView .ydv-warn, #ycDraftView .ydv-note { display: flex; gap: 8px; align-items: flex-start; padding: 8px 10px;',
    '  font-size: var(--fs-sm); line-height: 1.4; color: var(--text); border: 1px solid var(--border-strong);',
    '  border-radius: var(--radius-sm); overflow-wrap: anywhere; }',
    '#ycDraftView .ydv-warn { background: var(--warn-soft); border-left: 3px solid var(--warn-fill); }',
    '#ycDraftView .ydv-warn i { flex: 0 0 auto; margin-top: 2px; color: var(--warn); }',
    '#ycDraftView .ydv-warn > div, #ycDraftView .ydv-warn > span, #ycDraftView .ydv-note > span { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }',
    '#ycDraftView .ydv-note { background: var(--surface-sunken); }',
    '#ycDraftView .ydv-field > .yc-flabel { display: block; margin: 0 0 4px; }',
    '#ycDraftView .ydv-field > .yc-hint { display: block; margin: 4px 0 0; overflow-wrap: anywhere; }',
    '#ycDraftView .ydv-field > .yc-hint:empty, #ycDraftView .ydv-field > .yc-hint[hidden] { display: none; }',
    '#ycDraftView .ydv-field[hidden] { display: none; }',
    '#ycDraftView .ydv-fixed { padding: 6px 10px; font-size: var(--fs); line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere;',
    '  color: var(--text); background: var(--surface-sunken); border: 1px solid var(--border); border-radius: var(--radius-sm); }',
    '#ycDraftView textarea.ydv-in { display: block; width: 100%; max-width: 100%; min-width: 0; margin: 0; padding: 6px 10px; box-sizing: border-box;',
    '  resize: vertical; font-family: var(--ui); font-size: var(--fs); line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere;',
    '  color: var(--text); background: var(--surface); border: 1px solid var(--border-strong); border-radius: var(--radius-sm); }',
    '#ycDraftView textarea.ydv-in.ydv-line { min-height: calc(1.45em + 14px); height: calc(1.45em + 14px); }',
    '#ycDraftView textarea.ydv-in.ydv-text { min-height: 160px; height: 34vh; max-height: 60vh; }',
    '#ycDraftView textarea.ydv-in[readonly] { background: var(--surface-sunken); }',
    '#ycDraftView textarea.ydv-in:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }',
    // whose each address is (rule 5): one row per recipient, written out in full; an unknown one is set apart
    '#ycDraftView .ydv-who { margin: 6px 0 0; }',
    '#ycDraftView .ydv-who:empty { display: none; }',
    '#ycDraftView .ydv-who-row { margin: 0 0 4px; padding: 4px 8px; font-size: var(--fs-sm); line-height: 1.4; overflow-wrap: anywhere;',
    '  color: var(--text); border: 1px solid var(--border); border-left: 3px solid var(--border-strong); border-radius: var(--radius-sm); }',
    '#ycDraftView .ydv-who-row:last-child { margin-bottom: 0; }',
    '#ycDraftView .ydv-who-val { font-family: var(--mono); font-size: 12px; overflow-wrap: anywhere; }',
    '#ycDraftView .ydv-who-is { overflow-wrap: anywhere; }',
    // a contact's name is the contact record's word, not this page's: boxed, as the app's own name is. A found contact
    // gets NO look of its own (the page vouches for nobody); only "not a contact" and "not checked" are set apart
    '#ycDraftView .ydv-who-name { display: inline-block; max-width: 100%; box-sizing: border-box; margin: 1px 0; padding: 0 6px; vertical-align: baseline;',
    '  overflow-wrap: anywhere; color: var(--text); background: var(--surface-sunken); border: 1px dashed var(--border-strong); border-radius: var(--radius-sm); }',
    '#ycDraftView .ydv-who-id { color: var(--text-muted); overflow-wrap: anywhere; }',
    '#ycDraftView .ydv-who-flag { display: block; margin: 2px 0 0; font-weight: 600; overflow-wrap: anywhere; }',
    '#ycDraftView .ydv-who-row.is-unknown, #ycDraftView .ydv-who-row.is-unchecked, #ycDraftView .ydv-who-row.is-odd { background: var(--warn-soft); border-left: 3px solid var(--warn-fill); }',
    '#ycDraftView .ydv-who-row.is-unknown .ydv-who-is, #ycDraftView .ydv-who-row.is-unchecked .ydv-who-is { font-weight: 600; }',
    '#ycDraftView .ydv-marked { margin: 6px 0 0; padding: 6px 8px; font-family: var(--mono); font-size: 12px; line-height: 1.45;',
    '  white-space: pre-wrap; overflow-wrap: anywhere; max-height: 30vh; overflow: auto; background: var(--surface); color: var(--text);',
    '  border: 1px solid var(--border-strong); border-radius: var(--radius-sm); }',
    '#ycDraftView .ydv-sig { display: flex; align-items: flex-start; gap: 8px; min-width: 0; margin: 6px 0 0; padding: 0;',
    '  font-size: var(--fs-sm); font-weight: 400; line-height: 1.4; color: var(--text); text-align: left; overflow-wrap: anywhere; }',
    '#ycDraftView .ydv-sig[hidden] { display: none; }',
    '#ycDraftView .ydv-sig input, #ycDraftView .ydv-ack input { flex: 0 0 auto; width: auto; min-width: 0; height: auto; margin: 2px 0 0; padding: 0; }',
    '#ycDraftView .ydv-sig span, #ycDraftView .ydv-ack span { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }',
    '#ycDraftView .ydv-status { font-size: var(--fs-sm); color: var(--text); overflow-wrap: anywhere; white-space: pre-wrap; }',
    '#ycDraftView .ydv-status:empty { display: none; }',
    '#ycDraftView .ydv-status.is-error { color: var(--danger); font-weight: 600; }',
    '#ycDraftView .ydv-foot { flex: 0 0 auto; display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px;',
    '  padding: 8px 16px; border-top: 1px solid var(--border); }',
    '#ycDraftView .ydv-ack { flex: 1 1 100%; display: flex; align-items: flex-start; gap: 8px; min-width: 0; margin: 0; padding: 0;',
    '  font-size: var(--fs-sm); font-weight: 400; line-height: 1.4; color: var(--text); text-align: left; cursor: pointer; overflow-wrap: anywhere; }',
    '#ycDraftView .ydv-ack[hidden] { display: none; }',
    '#ycDraftView .ydv-btn { height: var(--ctl-h); min-width: 0; margin: 0; padding: 0 14px; cursor: pointer; font-size: var(--fs-sm);',
    '  background: var(--surface); color: var(--text); border: 1px solid var(--border-strong); border-radius: var(--radius-sm); }',
    '#ycDraftView .ydv-btn[hidden] { display: none; }',
    '#ycDraftView .ydv-btn:disabled { opacity: .55; cursor: default; }',
    '#ycDraftView .ydv-send { background: var(--accent); color: var(--accent-text); border-color: var(--accent); font-weight: 600; }',
    '#ycDraftView .ydv-x:hover, #ycDraftView .ydv-btn:not(.ydv-send):not(:disabled):hover { background: var(--hover); color: var(--text); }',
    '#ycDraftView .ydv-x:focus-visible, #ycDraftView .ydv-btn:focus-visible, #ycDraftView .ydv-sig input:focus-visible, #ycDraftView .ydv-ack input:focus-visible {',
    '  outline: 2px solid var(--accent); outline-offset: 1px; }',
    '@media (max-width: 768px) {',
    '  #ycDraftView { padding: 0; }',
    '  #ycDraftView .ydv-box { width: 100%; height: 100%; max-width: none; max-height: none; border: 0; border-radius: 0;',
    '    padding-bottom: env(safe-area-inset-bottom); }',
    '  #ycDraftView .ydv-body, #ycDraftView .ydv-foot { padding-left: 12px; padding-right: 12px; }',
    '  #ycDraftView textarea.ydv-in.ydv-text { height: 30vh; }',
    '}',
  ].join('\n');

  var D = null;                    // the DOM, built on first open
  // The open view: { id, d (the draft as the server gave it), edit { to, cc, subject, body, sig }, known (recipient
  // key → contacts | null), dirty, sending, unknown, done ({ recorded, warnings } once this page sent it), gone, from }
  var S = null;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function button(cls, text, act) {
    var b = el('button', cls, text);
    b.type = 'button';
    b.setAttribute('data-ydv', act);
    return b;
  }
  var fieldSeq = 0;
  /** A labelled field: the shell's label and hint classes, a plain textarea (never contenteditable). */
  function field(name, label, lineOnly) {
    var wrap = el('div', 'ydv-field ydv-f-' + name);
    var lab = el('label', 'yc-flabel', label);
    var input = el('textarea', 'ydv-in ' + (lineOnly ? 'ydv-line' : 'ydv-text'));
    input.id = 'ydvIn' + (++fieldSeq) + name;
    lab.setAttribute('for', input.id);
    input.rows = lineOnly ? 1 : 8;
    input.spellcheck = !lineOnly || name === 'subject';
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('autocapitalize', lineOnly && name !== 'subject' ? 'off' : 'sentences');
    input.setAttribute('data-ydv-field', name);
    var hint = el('span', 'yc-hint');
    wrap.appendChild(lab);
    wrap.appendChild(input);
    wrap.appendChild(hint);
    return { wrap: wrap, label: lab, input: input, hint: hint };
  }
  function fixed(name, label) {
    var wrap = el('div', 'ydv-field ydv-f-' + name);
    wrap.appendChild(el('span', 'yc-flabel', label));
    var value = el('div', 'ydv-fixed');
    var hint = el('span', 'yc-hint');
    wrap.appendChild(value);
    wrap.appendChild(hint);
    return { wrap: wrap, value: value, hint: hint };
  }

  function ensureDom() {
    if (D && D.root.isConnected) return D;
    if (!document.getElementById('ycDraftViewCss')) {
      var st = el('style');
      st.id = 'ycDraftViewCss';
      st.textContent = CSS;
      document.head.appendChild(st);
    }
    var root = el('div');
    root.id = 'ycDraftView';
    root.hidden = true;
    var back = el('div', 'ydv-back');
    var boxEl = el('div', 'ydv-box');
    boxEl.setAttribute('role', 'dialog');
    boxEl.setAttribute('aria-modal', 'true');
    boxEl.setAttribute('aria-labelledby', 'ydvTitle');
    boxEl.tabIndex = -1;
    var head = el('div', 'ydv-head');
    var h = el('h2', null, T.heading);
    h.id = 'ydvTitle';
    var x = button('ydv-x', null, 'close');
    x.setAttribute('aria-label', 'Close');
    x.appendChild(el('i', 'fa-solid fa-xmark'));
    head.appendChild(h);
    head.appendChild(x);

    var body = el('div', 'ydv-body');
    var msg = el('div', 'ydv-msg');
    msg.setAttribute('aria-live', 'polite');
    var intro = el('div', 'ydv-intro', T.intro);
    var nameWrap = el('div', 'ydv-field ydv-namewrap');
    nameWrap.appendChild(el('span', 'yc-flabel', T.nameLabel));
    var name = el('div', 'ydv-name');
    nameWrap.appendChild(name);
    var facts = el('div', 'ydv-facts');
    var state = el('div', 'ydv-note ydv-state');
    state.setAttribute('role', 'note');
    var stateText = el('span');
    state.appendChild(stateText);
    var warn = el('div', 'ydv-warn ydv-read');
    warn.setAttribute('role', 'note');
    warn.appendChild(el('i', 'fa-solid fa-triangle-exclamation'));
    warn.appendChild(el('span', null, T.warn + ' ' + T.editHint));
    // rule 7: the server's mark of a send this page did not start
    var started = el('div', 'ydv-warn ydv-started');
    started.setAttribute('role', 'note');
    started.appendChild(el('i', 'fa-solid fa-triangle-exclamation'));
    var startedText = el('span');
    started.appendChild(startedText);
    // rule 5: a reply that goes to nobody at the address of the message it answers
    var replyTo = el('div', 'ydv-warn ydv-replyto');
    replyTo.setAttribute('role', 'note');
    replyTo.appendChild(el('i', 'fa-solid fa-triangle-exclamation'));
    var replyToText = el('span', null, T.replyNotSender);
    replyTo.appendChild(replyToText);
    var from = fixed('from', T.fromLabel);
    var sigWrap = el('label', 'ydv-sig');
    var sig = el('input', 'ydv-sig-box');
    sig.type = 'checkbox';
    sigWrap.appendChild(sig);
    sigWrap.appendChild(el('span', null, T.sigOn));
    from.wrap.appendChild(sigWrap);
    var sigNone = el('span', 'yc-hint ydv-signone', T.sigNone);
    from.wrap.appendChild(sigNone);
    var reply = fixed('reply', T.replyLabel);
    var to = field('to', T.toLabel, true);
    var toWho = el('div', 'ydv-who ydv-who-to');
    to.wrap.appendChild(toWho);
    var cc = field('cc', T.ccLabel, true);
    var ccWho = el('div', 'ydv-who ydv-who-cc');
    cc.wrap.appendChild(ccWho);
    var subject = field('subject', T.subjectLabel, true);
    var text = field('body', T.bodyLabel, false);
    var hid = el('div', 'ydv-warn ydv-hidden');
    hid.setAttribute('role', 'note');
    hid.appendChild(el('i', 'fa-solid fa-eye-slash'));
    var hidBox = el('div');
    var hidText = el('div');
    var hidList = el('div');
    hidBox.appendChild(hidText);
    hidBox.appendChild(hidList);
    hid.appendChild(hidBox);
    var status = el('div', 'ydv-status');
    status.setAttribute('aria-live', 'polite');
    [msg, intro, nameWrap, facts, state, started, warn, from.wrap, reply.wrap, replyTo, to.wrap, cc.wrap, subject.wrap, text.wrap, hid, status].forEach(function (n) { body.appendChild(n); });

    var foot = el('div', 'ydv-foot');
    // The tick-box of rule 7: a row of its own above the buttons. Never ticked by this file.
    var ackWrap = el('label', 'ydv-ack');
    var ack = el('input', 'ydv-ack-box');
    ack.type = 'checkbox';
    ackWrap.appendChild(ack);
    ackWrap.appendChild(el('span', null, T.ackUnknown));
    ackWrap.hidden = true;
    var discard = button('ydv-btn ydv-discard', 'Discard', 'discard');
    var close = button('ydv-btn ydv-close', 'Close', 'close');
    var send = button('ydv-btn ydv-send', 'Send', 'send');
    [ackWrap, discard, close, send].forEach(function (n) { foot.appendChild(n); });

    boxEl.appendChild(head);
    boxEl.appendChild(body);
    boxEl.appendChild(foot);
    root.appendChild(back);
    root.appendChild(boxEl);
    document.body.appendChild(root);

    root.addEventListener('keydown', onKey);
    root.addEventListener('keyup', onKeyUp);
    root.addEventListener('click', onClick);
    root.addEventListener('input', onInput);
    root.addEventListener('change', onChange);
    back.addEventListener('mousedown', function (e) { e.preventDefault(); });
    D = { root: root, box: boxEl, x: x, body: body, msg: msg, intro: intro, nameWrap: nameWrap, name: name, facts: facts, state: state, stateText: stateText,
      started: started, startedText: startedText, replyTo: replyTo, replyToText: replyToText, warn: warn, from: from, sigWrap: sigWrap, sig: sig, sigNone: sigNone, reply: reply, to: to, toWho: toWho, cc: cc, ccWho: ccWho, subject: subject, text: text,
      hid: hid, hidText: hidText, hidList: hidList, status: status, foot: foot, ackWrap: ackWrap, ack: ack, discard: discard, close: close, send: send };
    return D;
  }

  function inputs() { return [D.to.input, D.cc.input, D.subject.input, D.text.input]; }
  /** Everything off the screen but the heading and Close: the start of every open, and of every close. */
  function blank() {
    [D.intro, D.nameWrap, D.facts, D.state, D.started, D.replyTo, D.warn, D.from.wrap, D.reply.wrap, D.to.wrap, D.cc.wrap, D.subject.wrap, D.text.wrap, D.hid, D.ackWrap, D.sigWrap, D.sigNone].forEach(function (n) { n.hidden = true; });
    [D.name, D.facts, D.stateText, D.startedText, D.from.value, D.from.hint, D.reply.value, D.reply.hint, D.to.hint, D.cc.hint, D.subject.hint, D.text.hint, D.toWho, D.ccWho,
      D.hidText, D.hidList, D.status, D.msg].forEach(function (n) { n.textContent = ''; });
    inputs().forEach(function (n) { n.value = ''; n.readOnly = false; });
    D.status.classList.remove('is-error');
    D.ack.checked = false;                     // rule 7: the tick never outlives what it was given for
    D.ack.disabled = false;
    D.sig.checked = false;
    D.sig.disabled = false;
    D.msg.hidden = false;
    [D.discard, D.send].forEach(function (n) { n.hidden = true; n.disabled = false; });
    D.close.disabled = false;
    D.x.disabled = false;
  }

  function setStatus(t, isError) {
    D.status.textContent = t;
    D.status.classList.toggle('is-error', !!isError);
    // The status line is the last thing in a long scrolling column: what it says must be where the person is looking.
    if (t) { try { if (typeof D.status.scrollIntoView === 'function') D.status.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (_) { /* it stays where it is */ } }
  }
  /**
   * Does the draft carry a started send this page does not account for (rule 7)? No start at all: no. The count of
   * this page's own latest start: no. Any other count: yes — one was started elsewhere, or after this page's own.
   */
  function startedElsewhere(mine) {
    if (!mine.d) return false;
    if (mine.d.send_starts === 0 && !mine.d.send_started_at) return false;
    return mine.d.send_starts !== myStart[mine.id];
  }
  /** Has the draft reached the count at which the server starts no further send? Then there is no Send to offer. */
  function atLimit(mine) { return !!mine.d && isCount(mine.d.send_starts, STARTS_MAX); }
  /** A whole number of started sends, zero or more, as an answer gives it — or not one. */
  function isCount(v, min) { return typeof v === 'number' && isFinite(v) && Math.floor(v) === v && v >= min; }
  /** May an earlier attempt have sent this draft, for all this page knows? Then no sentence here says it was not sent. */
  function maybeSent(mine) { return mine.unknown === true || startedElsewhere(mine); }
  /**
   * The same question for the page's WORDS alone: also yes where the only thing that says an earlier start from
   * elsewhere went nowhere is the person's own tick. It asks for no tick and decides no send.
   */
  function mayHaveGone(mine) { return maybeSent(mine) || vouched[mine.id] === true; }
  /** A "not sent" about THIS press, with what is still not known beside it (rule 7). */
  function fail(mine, text) {
    setStatus(mayHaveGone(mine) ? text + '\n' + (mine.unknown ? T.unknownKept : T.startedKept) : text, true);
  }

  // ── opening (rule 3: fetch and show, nothing else) ───────────────────
  /** Is this the answer GET /api/mcp-drafts/:id gives for draft `id`? Only what the view relies on is asked. */
  function draftOf(r, id) {
    var d = r && r.status === 'success' ? r.draft : null;
    if (!d || typeof d !== 'object' || d.id !== id || typeof d.body !== 'string') return null;
    if (d.channel !== 'email' && d.channel !== 'sms') return null;
    if (['waiting', 'sent', 'discarded'].indexOf(d.state) < 0) return null;
    if (!d.from || typeof d.from !== 'object' || !Number.isSafeInteger(d.from.id) || d.from.id < 1) return null;
    var rc = d.recipients;
    if (!rc || typeof rc !== 'object') return null;
    var texts = function (a) { return Array.isArray(a) && a.every(function (v) { return typeof v === 'string'; }); };
    if (d.channel === 'email' ? !(texts(rc.to) && texts(rc.cc)) : typeof rc.to !== 'string') return null;
    if (d.channel === 'email' && typeof d.subject !== 'string') return null;
    // The mark of a started send is text or absent. Anything else is not an answer to rely on.
    if (d.send_started_at != null && (typeof d.send_started_at !== 'string' || !d.send_started_at)) return null;
    // The count of started sends is a whole number, zero or more: the page's reading of "was one started elsewhere" rests on it.
    if (!isCount(d.send_starts, 0)) return null;
    return d;
  }
  function open(id) {
    ensureDom();
    var from = S ? S.from : document.activeElement;
    var mine = S = { id: id, d: null, edit: null, known: {}, shown: '', dirty: false, sending: false, unknown: unknownIds[id] === true, done: null, gone: false, from: from };
    blank();
    D.msg.textContent = T.loading;
    D.root.hidden = false;
    document.addEventListener('keydown', onGuardKey, true);
    D.box.focus();                             // the dialog itself: never Send
    Promise.resolve().then(function () {
      if (typeof window.apiSend !== 'function') throw new Error('apiSend is not available');
      return window.apiSend(READ_URL + id, 'GET');
    }).then(function (r) {
      if (S !== mine) return;
      var d = draftOf(r, id);
      if (!d) throw new Error('unexpected answer');
      mine.d = d;
      var email = d.channel === 'email';
      mine.edit = {
        to: email ? d.recipients.to.join(', ') : d.recipients.to,
        cc: email ? d.recipients.cc.join(', ') : '',
        subject: email ? d.subject : '',
        body: d.body,
        sig: d.from.signature === true,        // the mail hub's composer adds it by default (rule 6)
      };
      (Array.isArray(d.who) ? d.who : []).forEach(function (w) {
        if (!w || typeof w.value !== 'string') return;
        mine.known[keyOf(d.channel, w.value)] = contactsOf(w.contacts);
      });
      render(mine);
    }).catch(function (e) {
      if (S !== mine) return;
      blank();
      D.msg.textContent = e && e.status === 404 ? T.notFound : T.loadFailed;
    });
  }

  /** The server's list of contacts for one recipient → [{ name (text, '' when none), id (a whole number, or null) }, …], or null: nobody. */
  function contactsOf(list) {
    if (!Array.isArray(list) || !list.length) return null;
    var found = list.filter(function (c) { return !!c && typeof c === 'object'; }).map(function (c) {
      return { name: typeof c.name === 'string' && c.name.trim() ? c.name : '', id: Number.isSafeInteger(c.contact_id) && c.contact_id > 0 ? c.contact_id : null };
    });
    return found.length ? found : null;
  }

  /** Why Send is not offered, in words — or '' (it is). The server's own answers; this file reads no role. */
  function whyNoSend(mine) {
    var d = mine.d;
    if (mine.done) return mine.done.recorded && mine.done.at ? fill(T.sent, { when: mine.done.at }) : T.sentNoTime;
    if (d.state === 'sent') { var w = whenText(d.sent_at); return w ? fill(T.sent, { when: w }) : T.sentNoTime; }
    if (d.state === 'discarded') {
      var x = whenText(d.discarded_at), maybe = mayHaveGone(mine);
      return x ? fill(maybe ? T.discardedMaybe : T.discardedState, { when: x }) : (maybe ? T.discardedMaybeNoTime : T.discardedNoTime);
    }
    if (d.from.can_send !== true) {
      if (d.from.why === 'cannot_send') return (typeof d.from.why_text === 'string' && d.from.why_text ? visible(d.from.why_text) : 'This mailbox or phone line cannot send.') + T.cannotSend;
      return d.from.why === 'read_only' ? T.readOnly : T.noAccess;
    }
    if (d.reply && d.reply.unavailable === true) return T.replyGone;
    if (typeof window.apiSend !== 'function') return T.noShell;
    // The limit of started sends: the server starts no other, so there is no Send to offer. Discard stays.
    if (atLimit(mine)) return T.startLimitState;
    return '';
  }
  /** Is the draft at an end (sent or discarded, here or as the server says)? Then nothing can be changed. */
  function ended(mine) { return !!mine.done || mine.d.state !== 'waiting'; }

  function render(mine) {
    var d = mine.d, email = d.channel === 'email', e = mine.edit;
    blank();
    D.msg.hidden = true;
    var name = typeof d.client_name === 'string' ? d.client_name.trim() : '';
    D.name.textContent = visible(name);          // alone on its own labelled line: it cannot pass for this page's words
    D.nameWrap.hidden = !name;
    var facts = [email ? T.kindEmail : T.kindSms];
    var when = whenText(d.created_at);
    if (when) facts.push('Filed ' + when);
    D.facts.textContent = facts.join(' · ');
    var fromName = typeof d.from.name === 'string' ? d.from.name.trim() : '';
    var fromAddr = typeof d.from.address === 'string' ? d.from.address : '';
    D.from.value.textContent = fromAddr ? visible(fromName ? fromName + ' <' + fromAddr + '>' : fromAddr) : '(not shown: you have no access to it)';
    D.from.hint.textContent = T.fromHint;
    var lim = d.limits && typeof d.limits === 'object' ? d.limits : {};
    D.to.hint.textContent = email ? fill(T.toHintEmail, { n: Number.isSafeInteger(lim.recipients_max) ? lim.recipients_max : 5 }) : T.toHintSms;
    D.to.input.value = e.to;
    D.cc.input.value = e.cc;
    D.subject.input.value = e.subject;
    D.text.input.value = e.body;
    [D.intro, D.facts, D.from.wrap, D.to.wrap, D.text.wrap].forEach(function (n) { n.hidden = false; });
    D.cc.wrap.hidden = !email;
    D.subject.wrap.hidden = !email;
    var hasReply = email && !!d.reply && typeof d.reply === 'object';
    D.reply.wrap.hidden = !hasReply;
    if (hasReply) {
      D.reply.value.textContent = d.reply.unavailable === true ? T.replyGoneLine
        : [visible(d.reply.from), visible(d.reply.subject) || T.noSubject, whenText(d.reply.date)].filter(function (p) { return !!p; }).join(' · ');
      D.reply.hint.textContent = T.replyHint;
    }
    var why = whyNoSend(mine), over = ended(mine);
    D.stateText.textContent = why;
    D.state.hidden = !why;
    drawMaybe(mine);
    D.warn.hidden = !!why;
    D.send.hidden = !!why;
    D.discard.hidden = over;
    inputs().forEach(function (n) { n.readOnly = over; });
    // The signature, as the hub's composer offers it: a tick-box when this mailbox has one of its own (rule 6).
    var canSig = email && d.from.signature === true;
    D.sigWrap.hidden = !canSig || over;
    D.sigNone.hidden = !email || canSig || over;
    D.sig.checked = canSig && e.sig === true;
    if (mine.done && !mine.done.recorded) setStatus(T.sentNotRecorded, true);
    else if (mine.done) setStatus([T.sentRecorded].concat(mine.done.warnings).join('\n'), false);
    else if (mine.unknown && !why) setStatus(T.unknownKept, true);
    drawLive(mine);
    fitAll();
  }
  /** The first line, and the warning of a send this page did not start: both from what is known NOW (rule 7). */
  function drawMaybe(mine) {
    var why = whyNoSend(mine);
    // "Nobody has sent it" only where that is so, as far as this page can know.
    D.intro.textContent = why ? T.introPlain : (mayHaveGone(mine) ? T.introMaybe : T.intro);
    var show = !why && startedElsewhere(mine);
    var w = show ? whenText(mine.d.send_started_at) : '';
    D.startedText.textContent = show ? (w ? fill(T.startedBefore, { when: w }) : T.startedBeforeNoTime) : '';
    D.started.hidden = !show;
  }

  /** What depends on what is typed: whose each recipient is, the hidden-character block, the size line, Send. */
  function drawLive(mine) {
    var d = mine.d, email = d.channel === 'email', e = mine.edit;
    var rc = email ? recipientsFrom(e.to, e.cc) : { to: String(e.to).trim() ? [String(e.to).trim()] : [], cc: [] };
    drawWho(D.toWho, d.channel, rc.to, mine.known);
    drawWho(D.ccWho, d.channel, rc.cc, mine.known);
    mine.shown = shownKey(d.channel, rc);        // rule 7: what the rows showed, for the press that follows
    // rule 5: a reply that goes to nobody at the address of the message it answers
    var sender = email && d.reply && typeof d.reply === 'object' && d.reply.unavailable !== true ? addressIn(d.reply.from) : null;
    var isReply = email && !!d.reply && typeof d.reply === 'object' && d.reply.unavailable !== true;
    // An address that cannot be read is said, not passed over: the check below could not be made.
    D.replyToText.textContent = sender === null ? T.replySenderUnread : T.replyNotSender;
    D.replyTo.hidden = !isReply || ended(mine) || (sender !== null && rc.to.concat(rc.cc).some(function (a) { return a.trim().toLowerCase() === sender; }));
    var c = e.body.length, l = lineCount(e.body);
    D.text.hint.textContent = fill(T.countChars, { c: c, l: l });
    var parts = [[T.toLabel, e.to, ''], [T.ccLabel, email ? e.cc : '', ''], [T.subjectLabel, email ? e.subject : '', ''], [T.bodyLabel, e.body, BODY_KEEP]];
    var n = 0;
    D.hidList.textContent = '';
    parts.forEach(function (p) {
      var s = scan(p[1], p[2]);
      if (!s.n) return;
      n += s.n;
      var row = el('div', 'ydv-marked');
      row.setAttribute('data-ydv-marked', p[0]);
      row.textContent = p[0] + ': ' + s.text;
      D.hidList.appendChild(row);
    });
    D.hidText.textContent = n ? fill(T.hidden, { n: n }) : '';
    D.hid.hidden = !n || ended(mine);
    syncSend();
  }
  /** One spelling of the recipients as the rows show them: the question "are these the ones the person saw?" (rule 7). */
  function shownKey(channel, rc) {
    var k = function (v) { return keyOf(channel, v); };
    return JSON.stringify([rc.to.map(k), rc.cc.map(k)]);
  }
  function drawWho(box, channel, values, known) {
    box.textContent = '';
    values.forEach(function (v) {
      var k = keyOf(channel, v);
      var asked = Object.prototype.hasOwnProperty.call(known, k);
      var found = asked ? known[k] : null;
      var odd = channel === 'email' && window.ycHiddenText.hasOtherLetters(v);
      var row = el('div', 'ydv-who-row ' + (!asked ? 'is-unchecked' : found ? 'is-known' : 'is-unknown') + (odd ? ' is-odd' : ''));
      row.appendChild(el('span', 'ydv-who-val', visible(v)));
      row.appendChild(document.createTextNode(' — '));
      // This page's words first; then, for a contact, the contact record's own name in a box of its own, and its id.
      row.appendChild(el('span', 'ydv-who-is', !asked ? T.whoUnchecked : found ? T.whoKnown : T.whoUnknown));
      (found || []).forEach(function (c, i) {
        row.appendChild(document.createTextNode(i ? ', ' : ' '));
        row.appendChild(c.name ? el('span', 'ydv-who-name', visible(c.name)) : el('span', 'ydv-who-noname', T.whoNoName));
        if (c.id !== null) {
          row.appendChild(document.createTextNode(' '));
          row.appendChild(el('span', 'ydv-who-id', '(' + fill(T.whoId, { id: c.id }) + ')'));
        }
      });
      if (odd) row.appendChild(el('span', 'ydv-who-flag', T.otherLetters));
      box.appendChild(row);
    });
  }
  /** Send and the tick-box, from the state as it is now. The tick is only ever READ here, or cleared. */
  function syncSend() {
    if (!S || !D || !S.d) return;
    var need = maybeSent(S) && !D.send.hidden;
    if (!need) D.ack.checked = false;
    D.ackWrap.hidden = !need;
    D.ack.disabled = !!S.sending;
    D.send.disabled = !!S.sending || (need && !D.ack.checked);
  }
  /** A one-line field grows to hold what it wraps to, so none of it lies out of sight (jsdom has no layout: left alone there). */
  function fit(ta) {
    try {
      if (!ta.scrollHeight) return;
      ta.style.height = 'auto';
      ta.style.height = (ta.scrollHeight + 2) + 'px';
    } catch (_) { /* a field that cannot be measured keeps its size, and scrolls */ }
  }
  function fitAll() { if (D) [D.to.input, D.cc.input, D.subject.input].forEach(fit); }

  function close(force) {
    if (!S) return;
    if (S.sending && force !== true) return;     // rule 3: not while a send is going (forget() — a sign-out — still closes)
    var s = S;
    S = null;
    document.removeEventListener('keydown', onGuardKey, true);
    if (D) { blank(); D.root.hidden = true; }
    try {
      if (s.from && s.from.isConnected && typeof s.from.focus === 'function') s.from.focus();
    } catch (_) { /* gone */ }
  }

  // ── editing (rule 8) and whose a typed recipient is (rule 5) ─────────
  function onInput(e) {
    if (!S || !S.d || !S.edit || ended(S)) return;
    var t = e.target, name = t && t.getAttribute ? t.getAttribute('data-ydv-field') : null;
    if (!name || !Object.prototype.hasOwnProperty.call(S.edit, name)) return;
    // A subject, an address list and a number are one line: a pasted line break becomes a space.
    if (name !== 'body' && /[\r\n]/.test(t.value)) t.value = t.value.replace(/[\r\n]+/g, ' ');
    S.edit[name] = t.value;
    S.dirty = true;
    if (name !== 'body') fit(t);
    drawLive(S);
  }
  function onChange(e) {
    if (!S || !S.d) return;
    var t = e.target;
    if (t === D.ack) { syncSend(); return; }
    if (t === D.sig) { if (!ended(S)) { S.edit.sig = D.sig.checked === true; S.dirty = true; } return; }
    var name = t && t.getAttribute ? t.getAttribute('data-ydv-field') : null;
    if (name === 'to' || name === 'cc') askWho(S);
  }
  /** Ask the server whose each recipient is that it has not been asked about (rule 5). A failure leaves them "not checked". */
  function askWho(mine) {
    var d = mine.d, e = mine.edit;
    if (ended(mine) || typeof window.apiSend !== 'function') return;
    var rc = d.channel === 'email' ? recipientsFrom(e.to, e.cc) : null;
    var all = rc ? rc.to.concat(rc.cc) : (String(e.to).trim() ? [String(e.to).trim()] : []);
    var seen = {}, values = [];
    all.forEach(function (v) {
      var k = keyOf(d.channel, v);
      if (Object.prototype.hasOwnProperty.call(mine.known, k) || seen[k] || v.length > VALUE_MAX) return;
      seen[k] = true;
      values.push(v);
    });
    var max = d.limits && Number.isSafeInteger(d.limits.recipients_max) ? Math.max(1, d.limits.recipients_max) : 5;
    values = values.slice(0, max);
    if (!values.length) return;
    Promise.resolve().then(function () { return window.apiSend(READ_URL + mine.id + '/who', 'POST', { values: values }); }).then(function (r) {
      if (S !== mine || !r || r.status !== 'success' || !Array.isArray(r.who)) return;
      // By position: the answer for the n-th value asked is the n-th row, and only when it names that value.
      values.forEach(function (v, i) {
        var w = r.who[i];
        if (w && w.value === v) mine.known[keyOf(d.channel, v)] = contactsOf(w.contacts);
      });
      drawLive(mine);
    }, function () { /* they stay "not checked" */ });
  }

  // ── Send (rules 6 and 7) ─────────────────────────────────────────────
  /** → { path, body } exactly as it will be sent, or { error } in words. The send route is the authority; this mirrors its bounds. */
  function payloadOf(mine) {
    var d = mine.d, e = mine.edit, lim = d.limits && typeof d.limits === 'object' ? d.limits : {};
    var bodyMax = Number.isSafeInteger(lim.body_max) ? lim.body_max : (d.channel === 'email' ? 200000 : 1000);
    if (d.channel === 'sms') {
      var ten = tenOf(e.to);
      if (ten === null) return { error: T.needNumber };
      var message = e.body.trim();
      if (!message) return { error: T.needBody };
      if (message.length > bodyMax) return { error: fill(T.longBody, { n: bodyMax }) };
      return { path: SMS_URL(d.from.id), body: { to: ten, message: message } };
    }
    var rc = recipientsFrom(e.to, e.cc), to = rc.to, cc = rc.cc;   // one address once, as the route sends it (rule 5)
    var max = Number.isSafeInteger(lim.recipients_max) ? lim.recipients_max : 5;
    var subjectMax = Number.isSafeInteger(lim.subject_max) ? lim.subject_max : 500;
    if (!to.length) return { error: T.needTo };
    if (to.length + cc.length > max) return { error: fill(T.tooMany, { n: max }) };
    if (!to.concat(cc).every(function (a) { return /^[^\s@<>"(),;:]+@[^\s@<>"(),;:]+$/.test(a); })) return { error: T.badAddress };
    var subject = e.subject.replace(/\s+/g, ' ').trim();
    if (!subject) return { error: T.needSubject };
    if (subject.length > subjectMax) return { error: fill(T.longSubject, { n: subjectMax }) };
    if (!e.body.trim()) return { error: T.needBody };
    if (e.body.length > bodyMax) return { error: fill(T.longBody, { n: bodyMax }) };
    // body_text, never body_html (rule 6). The key order is fixed: the Idempotency-Key is a hash of this text.
    var body = { mailbox_id: d.from.id, to: to, subject: subject, body_text: e.body };
    if (cc.length) body.cc = cc;
    if (d.from.signature === true) body.signature = e.sig === true;
    if (d.in_reply_to_message_fk != null) {
      body.in_reply_to_message_fk = d.in_reply_to_message_fk;
      body.quote_original = false;             // the person never saw the original's text here
    }
    return { path: MAIL_URL, body: body };
  }
  function busy(mine, on) {
    mine.sending = on;
    if (S !== mine) return;
    D.discard.disabled = on;
    D.close.disabled = on;
    D.x.disabled = on;
    D.sig.disabled = on;
    inputs().forEach(function (n) { n.readOnly = on || ended(mine); });
    syncSend();
  }
  /** The route's own words, as text — never more than a line or two of them. */
  function serverWords(e) {
    var m = e && e.body && typeof e.body.message === 'string' ? e.body.message : (e && e.body && typeof e.body.error === 'string' ? e.body.error : '');
    return visible(m).slice(0, 600);
  }
  /** What a failed send was → { unknown, text }. A 4xx is a refusal made before anything was dispatched (rule 7). */
  function failureOf(e) {
    if (e && e.optoutDeclined === true) return { unknown: false, text: T.notSentOptout };
    var st = e && Number.isInteger(e.status) ? e.status : 0;
    var b = e && e.body && typeof e.body === 'object' ? e.body : {};
    if (st === 409 && b.idempotency && typeof b.idempotency === 'object') return { unknown: true, text: T.unknownEarlier };
    if (st === 409 && b.code === 'FIRM_CLOSED') return { unknown: false, text: T.notSentClosed };
    if (st === 401) return { unknown: false, text: T.notSentPassword };
    var words = serverWords(e);
    if (st >= 400 && st < 500) return { unknown: false, text: words ? T.notSent + words : T.notSentPlain };
    // A server error, whatever its words say — "not sent" included: the route cannot vouch for what a provider did.
    return { unknown: true, text: words ? fill(T.unknownServer, { words: words.replace(/[\s.]+$/, '') }) : T.unknown };
  }
  /** The draft stopped opening (rule 2's one 404): nothing but that sentence and Close is left. */
  function showGone(mine) {
    mine.gone = true;
    var maybe = mayHaveGone(mine);
    blank();
    D.msg.textContent = maybe ? T.goneMaybe : T.gone;
  }

  /** What the boxes hold NOW → the edit model's own shape (rule 7: what is sent is what the person sees). */
  function fromBoxes(mine) {
    var one = function (v) { return String(v == null ? '' : v).replace(/[\r\n]+/g, ' '); };
    var email = mine.d.channel === 'email';
    return {
      to: one(D.to.input.value), cc: email ? one(D.cc.input.value) : '', subject: email ? one(D.subject.input.value) : '',
      body: String(D.text.input.value == null ? '' : D.text.input.value),
      sig: email && mine.d.from.signature === true ? D.sig.checked === true : mine.edit.sig,
    };
  }

  async function send() {
    if (!S || S.sending || !S.d || S.gone || D.send.hidden || D.send.disabled) return;
    var mine = S, id = mine.id;
    if (whyNoSend(mine)) return;
    var ticked = maybeSent(mine);
    if (ticked && !D.ack.checked) return;
    // 0. What the boxes hold now (rule 7). Recipients other than the rows showed: redraw, ask, and wait for a second press.
    var now = fromBoxes(mine), was = mine.shown, e0 = mine.edit;
    if (now.to !== e0.to || now.cc !== e0.cc || now.subject !== e0.subject || now.body !== e0.body || now.sig !== e0.sig) {
      mine.edit = now;
      mine.dirty = true;
      drawLive(mine);
      fitAll();
      if (mine.shown !== was) {
        D.ack.checked = false;
        syncSend();
        setStatus(T.recipientsChanged, true);
        askWho(mine);
        return;
      }
    }
    var built = payloadOf(mine);
    if (built.error) { fail(mine, built.error); return; }
    D.ack.checked = false;                     // one tick is one send
    busy(mine, true);
    D.box.focus();                             // rule 3: Send does not hold the focus across a send
    setStatus(T.checking, false);
    // 1. The draft as the server holds it NOW (rule 7).
    var fresh;
    try {
      fresh = draftOf(await window.apiSend(READ_URL + id, 'GET'), id);
      if (!fresh) throw new Error('unexpected answer');
    } catch (e) {
      busy(mine, false);
      if (S !== mine) return;
      if (e && e.status === 404) showGone(mine); else fail(mine, T.recheckFailed);
      return;
    }
    if (S !== mine) { mine.sending = false; return; }
    var changed = fresh.state !== 'waiting' || fresh.from.can_send !== true || (fresh.reply && fresh.reply.unavailable === true)
      || fresh.channel !== mine.d.channel || fresh.from.id !== mine.d.from.id || fresh.in_reply_to_message_fk !== mine.d.in_reply_to_message_fk;
    if (changed) {
      mine.d = fresh;
      busy(mine, false);
      render(mine);
      if (!ended(mine) && !whyNoSend(mine)) fail(mine, T.changedMeanwhile);
      return;
    }
    // A start this page does not account for, and the person has not said they checked THAT one: stop and say so.
    var stopStarted = function (at, count) {
      mine.d = Object.assign({}, mine.d, { send_started_at: at, send_starts: count });
      busy(mine, false);
      if (S !== mine) return;
      // The count just read is the limit: no warning-and-tick, since no further send can be started. Send goes.
      if (atLimit(mine)) { render(mine); fail(mine, T.startLimit); return; }
      drawMaybe(mine);
      syncSend();
      var w = whenText(at);
      setStatus(w ? fill(T.startedBefore, { when: w }) : T.startedBeforeNoTime, true);
    };
    // The tick answers for the count the page showed when it was given: a count that moved since is a new start.
    var shownCount = mine.d.send_starts;
    mine.d = Object.assign({}, mine.d, { send_started_at: fresh.send_started_at, send_starts: fresh.send_starts });
    if (startedElsewhere(mine) && (!ticked || fresh.send_starts !== shownCount)) { stopStarted(fresh.send_started_at, fresh.send_starts); return; }
    var overAnother = startedElsewhere(mine);   // this (ticked) start goes over one this page did not make
    // 2. One key for exactly these words (rule 7). A ticked send is a deliberate new send: its own key.
    var key;
    try {
      key = KEY_PREFIX + id + ':' + (await sha256Hex(JSON.stringify([built.path, built.body]))).slice(0, 40)
        + (ticked ? ':r' + ((tickedDone[id] || 0) + 1) + '.' + PAGE : '');
    } catch (_) {
      busy(mine, false);
      if (S === mine) fail(mine, T.noShell);
      return;
    }
    if (S !== mine) { mine.sending = false; return; }
    // 3. The mark: the server counts one more started send. The send route is called only when this succeeded.
    var marked;
    try {
      marked = await window.apiSend(READ_URL + id + '/sending', 'POST', {});
      if (!marked || marked.status !== 'success' || marked.id !== id || typeof marked.send_started_at !== 'string' || !marked.send_started_at || !isCount(marked.send_starts, 1)) throw new Error('unexpected answer');
    } catch (e) {
      busy(mine, false);
      if (S !== mine) return;
      var mb = e && e.body && typeof e.body === 'object' ? e.body : {};
      if (e && e.status === 404) { showGone(mine); return; }
      if (e && e.status === 409 && (mb.code === 'draft_sent' || mb.code === 'draft_discarded')) {
        mine.d = Object.assign({}, mine.d, mb.code === 'draft_sent'
          ? { state: 'sent', sent_at: typeof mb.sent_at === 'string' ? mb.sent_at : null }
          : { state: 'discarded', discarded_at: typeof mb.discarded_at === 'string' ? mb.discarded_at : null, send_starts: isCount(mb.send_starts, 0) ? mb.send_starts : mine.d.send_starts });
        render(mine);
        return;
      }
      if (e && e.status === 409 && mb.code === 'draft_start_limit') {
        // No further send can be started: the draft is drawn without Send (whyNoSend), and this press is said.
        mine.d = Object.assign({}, mine.d, { send_starts: isCount(mb.send_starts, STARTS_MAX) ? mb.send_starts : STARTS_MAX });
        render(mine);
        fail(mine, T.startLimit);
        return;
      }
      fail(mine, T.markFailed);
      return;
    }
    if (S !== mine) { mine.sending = false; return; }
    // This call's own count is one more than the count just read: nothing was started in between, and this start is
    // the page's own. Any other count: another start got in between — stop; the tick, and a press, start again.
    if (marked.send_starts !== fresh.send_starts + 1) { stopStarted(marked.send_started_at, marked.send_starts); return; }
    myStart[id] = marked.send_starts;
    if (overAnother) vouched[id] = true;
    mine.d = Object.assign({}, mine.d, { send_started_at: marked.send_started_at, send_starts: marked.send_starts });
    setStatus(T.sending, false);
    // 4. The ordinary send, as the compose boxes make it (rule 6).
    var r;
    try {
      var api = window.apiSend, headers = { 'Idempotency-Key': key };
      r = window.ycOptoutAck && typeof window.ycOptoutAck.send === 'function'
        ? await window.ycOptoutAck.send(api, built.path, 'POST', built.body, headers)
        : await api(built.path, 'POST', built.body, headers);
      if (!r || r.status !== 'success') throw new Error('unexpected answer');
    } catch (e) {
      if (ticked) tickedDone[id] = (tickedDone[id] || 0) + 1;   // settled: the next ticked send is another one
      var f = failureOf(e);
      if (f.unknown) { mine.unknown = true; unknownIds[id] = true; }
      busy(mine, false);
      if (S !== mine) return;
      // This page's own start was the last the server gives: Send goes with it (whyNoSend).
      if (atLimit(mine)) render(mine); else drawMaybe(mine);
      if (f.unknown) setStatus(f.text, true); else fail(mine, f.text);
      return;
    }
    if (ticked) tickedDone[id] = (tickedDone[id] || 0) + 1;
    // 5. Sent. Tell the server, which only records (rule 7).
    var ref = refOf(mine.d.channel, r);
    var warnings = Array.isArray(r.warnings) ? r.warnings.filter(function (w) { return !!w && typeof w.message === 'string' && w.message; }).map(function (w) { return visible(w.message).slice(0, 600); }).slice(0, 10) : [];
    mine.done = { recorded: false, at: '', warnings: warnings };
    delete unknownIds[id];
    mine.unknown = false;
    try {
      var a = await window.apiSend(READ_URL + id + '/sent', 'POST', ref === null ? {} : { provider_message_id: ref });
      if (!a || a.status !== 'success') throw new Error('unexpected answer');
      mine.done.recorded = true;
      mine.done.at = whenText(a.sent_at);
    } catch (_) { /* said below: the message WAS sent */ }
    mine.sending = false;
    if (S !== mine) return;
    busy(mine, false);
    render(mine);
  }
  /** The reference the send route answered, as text of a size /sent takes, or null. */
  function refOf(channel, r) {
    var v = channel === 'email' ? r.provider_message_id : (r.result && typeof r.result === 'object' ? r.result.id : null);
    if (typeof v === 'number' && isFinite(v)) v = String(v);
    return typeof v === 'string' && v.length > 0 && v.length <= REF_MAX ? v : null;
  }

  // ── Discard ──────────────────────────────────────────────────────────
  function confirmDiscard(maybe) {
    var Sw = window.Swal, text = maybe ? T.discardTextMaybe : T.discardText;
    if (Sw && typeof Sw.fire === 'function') {
      return Promise.resolve(Sw.fire({
        icon: 'warning', titleText: T.discardTitle, text: text,
        showCancelButton: true, confirmButtonText: 'Discard', cancelButtonText: 'Keep', focusCancel: true,
      })).then(function (r) { return !!(r && r.isConfirmed); }, function () { return false; });
    }
    try { return Promise.resolve(window.confirm(T.discardTitle + ' ' + text) === true); } catch (_) { return Promise.resolve(false); }
  }
  async function discard() {
    if (!S || S.sending || !S.d || S.gone || D.discard.hidden || D.discard.disabled) return;
    var mine = S;
    D.discard.disabled = true;
    var yes = await confirmDiscard(mayHaveGone(mine));
    if (S !== mine) return;
    if (!yes || mine.sending) { D.discard.disabled = false; return; }
    var r;
    try {
      r = await window.apiSend(READ_URL + mine.id + '/discard', 'POST', {});
      if (!r || r.status !== 'success') throw new Error('unexpected answer');
    } catch (e) {
      if (S !== mine) return;
      if (e && e.status === 404) { showGone(mine); return; }
      if (e && e.status === 409 && e.body && e.body.code === 'draft_sent') {
        mine.d = Object.assign({}, mine.d, { state: 'sent', sent_at: typeof e.body.sent_at === 'string' ? e.body.sent_at : null });
        render(mine);
        return;
      }
      D.discard.disabled = false;
      fail(mine, T.discardFailed);
      return;
    }
    if (S !== mine) return;
    mine.d = Object.assign({}, mine.d, { state: 'discarded', discarded_at: typeof r.discarded_at === 'string' ? r.discarded_at : null,
      send_starts: isCount(r.send_starts, 0) ? r.send_starts : mine.d.send_starts });
    render(mine);
  }

  // ── events ───────────────────────────────────────────────────────────
  function usable(n) {
    if (n.hidden || n.disabled) return false;
    for (var p = n.parentNode; p && p !== D.root; p = p.parentNode) if (p.hidden) return false;
    return true;
  }
  function focusables() {
    // Send is LAST: reaching it takes the person's own Tab presses.
    return [D.x, D.sig, D.to.input, D.cc.input, D.subject.input, D.text.input, D.ack, D.discard, D.close, D.send].filter(function (n) { return !!n && n.isConnected && usable(n); });
  }
  function onGuardKey(e) {
    var t = e.target;
    if (D.root.contains(t)) return;
    if (t && t.closest && t.closest('.swal2-container')) return;   // a shell prompt: the Discard question, the closed-firm question, the password step
    e.stopPropagation();
    if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); onEscape(); return; }
    if (e.key === 'Tab') e.preventDefault();
    D.box.focus();
  }
  function onEscape() {
    if (!S || S.sending) return;
    if (S.dirty && S.d && !ended(S) && !S.gone) { setStatus(T.escDirty, false); return; }   // typed words are not dropped by one key
    close();
  }
  function isActivationKey(e) { return e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar'; }
  function onKey(e) {
    e.stopPropagation();                       // nothing behind the view hears a key typed in it
    if (!S) return;
    if (e.key === 'Escape') {
      if (e.isComposing) return;
      e.preventDefault(); onEscape(); return;
    }
    if (e.key === 'Tab') {
      var f = focusables(), at = f.indexOf(document.activeElement);
      e.preventDefault();
      if (f.length) f[at < 0 ? 0 : (at + (e.shiftKey ? -1 : 1) + f.length) % f.length].focus();
      return;
    }
    // A one-line field takes no line break.
    if (e.key === 'Enter' && (e.target === D.to.input || e.target === D.cc.input || e.target === D.subject.input)) { e.preventDefault(); return; }
    // Rule 3. Enter or Space ON the Send button, while it has the focus, is the person's act: handled here, once.
    // The browser's own activation is cancelled (here, and for Space on keyup), so one press is never two sends;
    // a held key (repeat) and a key with a modifier start nothing.
    if (isActivationKey(e) && e.target === D.send) {
      e.preventDefault();
      if (!e.repeat && !e.isComposing && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && document.activeElement === D.send) send();
    }
  }
  function onKeyUp(e) {
    e.stopPropagation();
    if (isActivationKey(e) && D && e.target === D.send) e.preventDefault();   // Space activates a button on keyup
  }
  function onClick(e) {
    if (!S) return;
    var t = e.target.closest ? e.target.closest('button') : null;
    if (!t || !D.root.contains(t)) return;
    var act = t.getAttribute('data-ydv');
    if (act === 'close') close();
    else if (act === 'send') send();
    else if (act === 'discard') discard();
  }

  window.ycDraftView = Object.freeze({
    // No parameters, on purpose (rule 1): whatever a caller passes is ignored.
    openPending: function openPending() {
      var id = pending;
      pending = null;
      scrubAddress();
      if (id === null) return false;
      // One view at a time (rule 1): the filed snippet's, when the address named one too.
      try { if (window.ycSnippetView && typeof window.ycSnippetView.isOpen === 'function' && window.ycSnippetView.isOpen()) return false; } catch (_) { return false; }
      open(id);
      return true;
    },
    forget: function forget() { pending = null; scrubAddress(); close(true); },
    close: function () { close(); },
    isOpen: function () { return !!S; },
    _tenOf: tenOf,
    _emailList: emailList,
    _recipientsFrom: recipientsFrom,
    _addressIn: addressIn,
  });
})();
