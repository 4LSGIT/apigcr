// services/casey/loop.js — Casey v2 S2: the tool-use loop (ref/CASEY_V2_DESIGN.md
// §4.6; as built §9 S2).
//
// runTurn(db, opts) runs ONE user turn of one chat: it appends the user
// message, calls the model with the six S1 tools (aiService.converse), runs
// every tool_use block AS THE USER (services/casey/tools.runTool with the
// request's own ctx), appends the results as tool_result blocks, and repeats
// until the model answers in text. Each event is written to `send` as the
// route streams it (NDJSON). State is the raw block array in casey_messages,
// stored EXACTLY as sent or received, so the next turn — on any instance —
// replays it byte-for-byte (thinking blocks are bound to the model and to the
// exact prefix).
//
// The prefix is kept constant by construction: the system prompt and the tool
// definitions are byte-identical per deploy (lib/caseyPrompt.signature), the
// model and effort are frozen on the chat, and everything volatile — the time,
// who is asking — rides in the FIRST text block of each user message
// (contextBlock), never in `system`. A chat built under another signature (a
// deploy changed the prompt or a tool) has its stored thinking blocks dropped
// before the call — the API accepts a history without them; it refuses one
// with blocks bound to a different prefix — and that drop is made PERMANENT by
// raising casey_chats.thinking_floor_seq to the first row kept (chats.js
// loadMessages strips below the floor on every later load); the chat is
// re-stamped on release, together with the floor, never without it. A 400
// whose provider message names thinking (the binding tripped anyway) gets the
// same treatment once within the turn — floor = the request's last message.
// A history whose last stored row is an assistant tool_use with no result (an
// instance killed mid-round) is REPAIRED on load: the new user message opens
// with one is_error tool_result per orphan, so the chat stays valid; an
// assistant answer that is empty or still carries tool_use under a non-tool
// stop is stored text-only for the same reason.
//
// Where the loop STOPS, and what it stores:
//   end_turn (or anything but tool_use)  the blocks verbatim; final.text = the text blocks
//   tool_use                             the blocks verbatim, then one user message of
//                                        tool_result blocks (envelope JSON, is_error when
//                                        ok:false), and round again
//   max_tokens                           nothing stored; ONE retry at MAX_TOKENS_RETRY;
//                                        a second cut stores a TEXT-ONLY assistant message
//                                        (the cut blocks cannot be replayed) → limited
//   refusal                              a text-only assistant message; no tool runs
//   budget (MAX_TOOL_CALLS or MAX_TURN_MS reached after a round of tools)
//                                        the tool_result message gets a closing text block
//                                        telling the model to answer now; one more call; a
//                                        tool_use answer to THAT is stored text-only → limited
//   a model error                        the turn fails (error line). The rows already
//                                        stored this turn stay — they are what was sent —
//                                        except when only the opening user row exists:
//                                        that one is removed (and a chat created by this
//                                        turn with it) so the retry is a clean retry.
//   a 400 naming thinking                once: drop the stored thinking blocks and retry
//                                        (the binding tripped despite the signature)
//   a CARD (S3b: an api_write in a round) the round's results are stored as usual — the
//                                        api_write result says "card N proposed" — then
//                                        the turn ENDS with a `card` line and a final whose
//                                        text is empty. The browser executes on Approve;
//                                        the outcome comes back as the FIRST text block of
//                                        the next user message (cards.outcomeText, built
//                                        from the ledger): POST /api/casey/turn/resume
//                                        runs that turn with no user text; a plain turn
//                                        while a card is still open resolves it first
//                                        (proposed → declined implicitly) and prepends the
//                                        outcome to the user's words. So no tool_use ever
//                                        waits for a result across turns, and no row is
//                                        edited. One api_write per round: a second in the
//                                        same round is refused ONE_CARD_PER_ROUND.
// `limited: true` on the final lets S3 offer "Keep going". A client that
// disconnects does not stop the turn: it runs to a consistent end and the
// transcript shows it. The spend cap (services/casey/spend.js) is checked
// before EVERY model call. Tools of one round run in parallel; results keep
// the model's order.
'use strict';

const { DateTime } = require('luxon');
const aiService = require('../aiService');
const tools = require('./tools');
const chats = require('./chats');
const cards = require('./cards');
const notes = require('./notes');   // S4a: the firm's notes (the global note in the prompt, the family notes on lookup_routes hits)
const spend = require('./spend');
const caseyPrompt = require('../../lib/caseyPrompt');
const { isSuperuser, verifyElevationToken, stepupEnabled } = require('../../lib/auth.superuser');

const { firmTz } = require('../../lib/firmTime');

// Every model Casey v2 can run on (lib/settingsRegistry.js casey_v2_model's
// options — the same list, pinned by tests/caseyLoop.test.js). The firm narrows
// it to the MENU a user picks from for a NEW chat with casey_v2_models
// (settingModels) and preselects one with casey_v2_model (settingModel) — S3a-2,
// Fred 2026-11-22: "the user should be able to select the model for each new
// chat, with a list chosen in settings". And the effort menu.
const MODELS = Object.freeze(['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-fable-5-1']);   // the built-in menu order (S3a-3): everyday → difficult → the most complex
const DEFAULT_MODEL = 'claude-sonnet-5-6';   // side-by-side 2026-12-23 (design §9 S14): Opus's answers on nearly every question at ~40 % of its cost; Opus and Fable stay on the menu
// What the page shows for each model (the id stays the value sent back): a label and a note. The notes are
// Fred's words (2026-11-22) and the built-in text; casey_v2_model_notes overrides them per model (settingModelNotes).
const MODEL_LABELS = Object.freeze({
  'claude-sonnet-5-6': Object.freeze({ label: 'Sonnet 5.6', hint: 'for basic needs' }),
  'claude-opus-5-6': Object.freeze({ label: 'Opus 5.6', hint: 'for the difficult ones' }),
  'claude-fable-5-1': Object.freeze({ label: 'Fable 5.1', hint: 'use sparingly — only for the most complex' }),
});
const NOTE_MAX = 160;   // a note longer than this is cut (the settings form refuses one at save)
const EFFORTS = Object.freeze(['low', 'medium', 'high']);
const DEFAULT_EFFORT = 'medium';

const MAX_TOOL_CALLS = 40;             // per turn
const MAX_TURN_MS = 5 * 60 * 1000;     // per turn
const MAX_TOKENS = 16000;              // per model call (thinking + answer)
const MAX_TOKENS_RETRY = 64000;        // the one retry after a max_tokens cut
const HEARTBEAT_MS = 15000;
const CALL_TIMEOUT_FLOOR_MS = 120000;   // every model call gets at least this, whatever is left of the turn budget
const TEXT_MAX = 4000;                 // the user's message
const MAX_CHAT_CHARS = 1500000;        // S3c: the stored history's JSON length a chat may reach before it must be left; 409 past it, before anything streams. Every model in MODELS has a 1M-token context; a tool-heavy chat measured ~0.38 tokens per character (chat 60, 2027-01-01), so this is ~590k tokens with the prompt, leaving ~400k for the turn. A model with a smaller context needs a smaller limit
const PROMPT_KEY = 'casey_v2_turn';

const BUDGET_NOTE = (calls, secs) =>
  `[This turn's tool budget is spent: ${calls} tool calls, ${secs} s. Answer the user now from what you have — do not call another tool. Say what is still unverified.]`;
const CUT_NOTE = '[Casey\'s answer was cut off at the output limit. Ask a narrower question, or ask Casey to continue.]';
const DECLINED_NOTE = '[Casey declined to continue this request.]';
const EMPTY_NOTE = '[Casey returned no answer.]';
const INTERRUPTED_RESULT = JSON.stringify({ ok: false, error: { code: 'INTERRUPTED', message: 'this tool call was interrupted before a result was recorded (the previous turn did not finish); call it again if you still need it' } });
const BUDGET_STOP_NOTE = '[Casey ran out of tool budget for this turn before answering. Ask it to continue.]';
const STOPPED_NOTE = '[Stopped by the user.]';
const ONE_CARD_RESULT = (first) => ({ ok: false, tool: 'api_write', error: { code: 'ONE_CARD_PER_ROUND', message: `only one card per turn: ${first} is the card of this round; propose this one after its outcome` }, ms: 0 });
// What the page sends as the user's text for "Keep going" on a limited turn.
const CONTINUE_TEXT = 'Keep going from where you stopped: finish the lookups you had planned and answer.';
const CONTEXT_MAX = 300;   // the page's own words about where the user is, cut

/** The menu for a new chat: casey_v2_models (a csv of ids) ∩ MODELS, in the CSV's order — the list is the dropdown (S3a-3);
 *  duplicates dropped. Blank = all of MODELS in the built-in order; a non-blank list with nothing valid in it = [DEFAULT_MODEL]
 *  alone (fail closed toward the cheapest, never toward all). */
function settingModels() {
  const v = require('../../lib/firmConfig').cfg('casey_v2_models'); // lazy require (convention)
  const on = new Set(String(v == null ? '' : v).split(',').map((s) => s.trim()).filter(Boolean));
  if (!on.size) return [...MODELS];
  const menu = [...on].filter((m) => MODELS.includes(m));
  return menu.length ? menu : [DEFAULT_MODEL];
}
/** Per-model notes from casey_v2_model_notes (a JSON object id → text): known ids with a non-empty string, trimmed and cut
 *  to NOTE_MAX. Anything else — invalid JSON, an unknown id, a non-string — is ignored; the code's note stands (an array has
 *  no model-id key, so it falls out the same way; the registry's check refuses one at save). */
function settingModelNotes() {
  const v = require('../../lib/firmConfig').cfg('casey_v2_model_notes'); // lazy require (convention)
  let parsed = null;
  try { parsed = v ? JSON.parse(v) : null; } catch (_) { parsed = null; }
  if (!parsed || typeof parsed !== 'object') return {};
  const out = {};
  for (const id of MODELS) {
    const t = parsed[id];
    if (typeof t === 'string' && t.trim()) out[id] = t.trim().slice(0, NOTE_MAX);
  }
  return out;
}
/** The model preselected for a new chat: casey_v2_model when it is on the menu, else DEFAULT_MODEL when that is, else the menu's first. */
function settingModel() {
  const menu = settingModels();
  const v = require('../../lib/firmConfig').cfg('casey_v2_model'); // lazy require (convention)
  if (menu.includes(v)) return v;
  return menu.includes(DEFAULT_MODEL) ? DEFAULT_MODEL : menu[0];
}
/** What boot hands the page: the menu as [{id, label, hint, default}] — the firm's note when it set one, else the code's. */
function modelMenu() {
  const def = settingModel();
  const notes = settingModelNotes();
  return settingModels().map((id) => { const base = MODEL_LABELS[id] || { label: id, hint: '' }; return { id, label: base.label, hint: notes[id] || base.hint, default: id === def }; });
}
/** S9: the firm's casey_web_lookup switch — on unless the row is '0' (Casey flag polarity; seeded '0' at S9 so it starts dark). */
function settingWebLookup() {
  return require('../../lib/firmConfig').cfg('casey_web_lookup') !== '0'; // lazy require (convention)
}
function settingEffort() {
  const v = require('../../lib/firmConfig').cfg('casey_v2_effort'); // lazy require (convention)
  return EFFORTS.includes(v) ? v : DEFAULT_EFFORT;
}

/** The shell's description of where the user is (one line), or the placeholder. Plain text, cut. */
function pageLine(context) {
  if (!context || typeof context !== 'object') return 'Page: (none)';
  const parts = [];
  for (const [k, label] of [['label', ''], ['case_id', 'case '], ['contact_id', 'contact ']]) {
    const v = context[k];
    if (v == null || v === '') continue;
    parts.push(label + String(v).replace(/[\r\n\t]+/g, ' ').trim());
  }
  if (!parts.length) return 'Page: (none)';
  return `Page: ${parts.join('; ').slice(0, CONTEXT_MAX)}`;
}

/** The volatile first block of a user message, and the facts it was built from. */
function contextBlock({ auth, headers, tenant, now, context }) {
  const utc = DateTime.fromJSDate(now, { zone: 'utc' });
  const local = utc.setZone(firmTz());
  const roles = Array.isArray(auth.roles) ? auth.roles : [];
  const su = auth.type !== 'api_key' && isSuperuser(auth);
  const elevated = su && (!stepupEnabled() || !!verifyElevationToken((headers || {})['x-su-elevation'], auth.userId, tenant));
  const who = auth.type === 'api_key' ? `machine key ${auth.key_label || ''}`.trim() : `${auth.username || 'unknown'} (user_id ${auth.userId})`;
  const text = [
    '[context — refreshed each turn]',
    `Now: ${local.toFormat('cccc yyyy-LL-dd HH:mm ZZZZ')} (${firmTz()}); UTC ${utc.toISO({ suppressMilliseconds: true })}`,
    `Acting as: ${who}; roles: ${roles.join(', ') || 'none'}; superuser: ${su ? 'yes' : 'no'}; elevation live: ${elevated ? 'yes' : 'no'}`,
    pageLine(context),
  ].join('\n');
  return { text, meta: { now: utc.toISO(), zone: firmTz(), user_id: auth.userId ?? null, username: auth.username ?? null, roles, superuser: su, elevated, ...(context ? { page: context } : {}) } };
}

/** The history without thinking / redacted_thinking blocks (an assistant row left empty becomes one text block). */
function stripThinking(messages) {
  return messages.map((m) => (m.role !== 'assistant' || !Array.isArray(m.content) ? m : { role: 'assistant', content: chats.stripThinkingBlocks(m.content) }));
}

/** The page's context object, bounded: three known keys, strings cut to CONTEXT_MAX; anything else dropped. */
function sanitizeContext(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return null;
  const out = {};
  for (const k of ['label', 'case_id', 'contact_id']) {
    const v = c[k];
    if (typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, CONTEXT_MAX);
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = String(v);
  }
  return Object.keys(out).length ? out : null;
}

/** tool_use ids of the last stored message when it is an assistant row that never got its results (an interrupted round). */
function orphanToolUses(rows) {
  const last = rows[rows.length - 1];
  if (!last || last.role !== 'assistant' || !Array.isArray(last.content)) return [];
  return last.content.filter((b) => b && b.type === 'tool_use' && b.id).map((b) => b.id);
}

const textOf = (content) => (Array.isArray(content) ? content.filter((b) => b && b.type === 'text').map((b) => b.text).join('') : '');
const toolResultBlock = (id, env) => ({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(env), ...(env.ok ? {} : { is_error: true }) });
const addUsage = (sum, u) => { for (const k of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) sum[k] = (sum[k] || 0) + (Number(u && u[k]) || 0); return sum; };

/**
 * @param {object} db
 * @param {object} o
 * @param {object} o.ctx        tools.ctxFromRequest(req, 'casey') — the caller's identity
 * @param {number|null} o.chatId  an existing chat of this user, or null for a new one
 * @param {string} o.text       the user's message (may be blank on a resume — the card's outcome is the message then)
 * @param {number|null} [o.cardId]  S3b resume: the card of this chat whose outcome opens the turn (approved or declined; 409 otherwise)
 * @param {object} [o.context]  the page's words about where the user is ({label, case_id, contact_id}) → the context block's Page line
 * @param {Function} o.send     (event) → void, one NDJSON line
 * @param {Function} [o.begin]  called once, before the first event, when the turn is claimed
 * @param {Function} [o.converse]  aiService.converse (injected by tests)
 * @param {number} [o.heartbeatMs] [o.maxCalls] [o.maxMs] [o.maxTokens] [o.now]  test knobs
 * @returns {Promise<{ok:true, final:object} | {ok:false, error:object}>}
 * @throws httpError (status 400 / 404 / 409 / 429) BEFORE begin() — the route answers JSON
 */
async function runTurn(db, {
  ctx, chatId = null, text, context = null, model = null, cardId = null, send, begin = () => {},
  converse = aiService.converse, heartbeatMs = HEARTBEAT_MS,
  maxCalls = MAX_TOOL_CALLS, maxMs = MAX_TURN_MS, maxTokens = MAX_TOKENS, maxTokensRetry = MAX_TOKENS_RETRY,
  now = () => new Date(),
} = {}) {
  const userText = typeof text === 'string' ? text.trim() : '';
  if (!userText && cardId == null) throw spend.httpError(400, 'text is required');
  if (userText.length > TEXT_MAX) throw spend.httpError(400, `text is longer than ${TEXT_MAX} characters`);
  if (cardId != null && chatId == null) throw spend.httpError(400, 'a card resume needs its chat_id');
  const auth = ctx && ctx.auth;
  if (!auth || auth.userId == null) throw spend.httpError(401, 'a signed-in user is required');
  const userId = auth.userId;
  // The user's pick (S3a-2): a NEW chat only — an open chat keeps the model its thinking blocks are bound to — and only off the firm's menu.
  if (model != null && chatId != null) throw spend.httpError(400, 'model applies to a new chat only; an open chat keeps the model it was created on');
  if (model != null && !settingModels().includes(model)) throw spend.httpError(400, 'That model is not on the menu');

  // S9: web_lookup is offered only while the firm has it on — the tool list is part of the signature, so a flip drops open chats' stored thinking once (by design).
  const defs = tools.definitions().filter((d) => d.name !== 'web_lookup' || settingWebLookup());
  // S4a: the firm's notes (services/casey/notes.js), read once per turn: the
  // global note is part of the system text and of the signature (an edit is a
  // prompt change), the family notes ride with lookup_routes hits (ctx.notes).
  const noteDoc = await notes.current(db);
  const sig = caseyPrompt.signature(defs, noteDoc);
  const system = caseyPrompt.systemText(noteDoc);

  // ---- The chat: existing (mine, free) or new; claimed before anything streams ----
  let chat;
  let created = false;
  if (chatId != null) {
    chat = await chats.getChat(db, chatId, userId);
    if (!chat) throw spend.httpError(404, 'No such chat');
    await spend.assertSpendAllowed(db);
    if (!(await chats.claimTurn(db, chat.id, userId))) throw spend.httpError(409, 'A turn is already running in this chat');
  } else {
    await spend.assertSpendAllowed(db);
    const id = await chats.createChat(db, { userId, text: userText, model: model || settingModel(), effort: settingEffort(), promptVersion: sig });
    chat = await chats.getChat(db, id, userId);
    created = true;
    if (!(await chats.claimTurn(db, chat.id, userId))) throw spend.httpError(409, 'A turn is already running in this chat');
  }
  // S3b: the card whose outcome opens this turn. A resume names it (approved or
  // declined → resumed; anything else is nothing to report, or already reported).
  // A plain turn while a card is still open resolves it first — a proposed card
  // is declined implicitly, an approved one stands — so the model always hears
  // what became of its card before the user's next words.
  let outcomeCard = null;
  let outcomePrev = null;   // the card's state before the resume — restored when the turn is rolled back before the model heard it
  try {
    if (cardId != null) {
      const c = await cards.getCard(db, cardId, userId);
      if (!c || c.chat_id !== chat.id) throw spend.httpError(404, 'No such card in this chat');
      if (c.status === 'proposed') throw spend.httpError(409, 'Nothing to report yet: approve or decline the card first');
      if (c.status === 'resumed') throw spend.httpError(409, 'That card\'s outcome was already sent');
      outcomePrev = { status: c.status, implicit: false };
      outcomeCard = await cards.resumeCard(db, c.id, userId);
      if (!outcomeCard) throw spend.httpError(409, 'That card\'s outcome was already sent');
    } else {
      const resolved = await cards.resolveForTurn(db, chat.id, userId);   // → { card, prev } or null
      if (resolved) { outcomeCard = resolved.card; outcomePrev = resolved.prev; }
    }
  } catch (e) {
    await chats.releaseTurn(db, chat.id).catch(() => {});
    throw e;
  }

  const started = Date.now();
  const stored = [];                       // message row ids stored this turn, in order
  const toolCalls = [];                    // every tool call of the turn, for the final
  const usage = {};
  let cost = 0;
  let calls = 0;
  let limited = false;
  let stripped = chat.prompt_version !== sig;   // an older prefix: thinking blocks cannot replay
  let floorSeq = Number(chat.thinking_floor_seq) || 0;   // raised below; written on release with the re-stamp
  let floorRaised = false;                                // a re-stamp after a strip is only right once the floor covers it
  let lastSeq = 0;
  let heartbeat = null;
  const via = `casey:c${chat.id}`;
  const toolCtx = { ...ctx, via, notes: noteDoc, turn: { chatId: chat.id, model: chat.model, promptVersion: sig, flagged: null, messaged: null } };   // S4b: one SHARED holder per turn — flag_for_review files once per turn and records the report id here; S7: message_it likewise (messaged)
  const elapsedS = () => Math.round((Date.now() - started) / 1000);

  const fail = (status, message, detail) => { send({ type: 'error', status, message, ...(detail ? { detail } : {}) }); return { ok: false, error: { status, message, detail } }; };
  const store = async (role, content, meta) => { const r = await chats.appendMessage(db, chat.id, role, content, meta); stored.push(r.id); lastSeq = r.seq; return r; };

  // ---- The history: loaded BEFORE the stream begins, so a chat that has outgrown the context window is a plain 409
  // (the claim is released in finally; nothing is stored) rather than a model error on every turn (S3c size guard).
  let rows;
  let chatChars = 0;
  try {
    rows = await chats.loadMessages(db, chat.id, { thinkingFloorSeq: floorSeq });
    chatChars = rows.reduce((n, m) => n + JSON.stringify(m.content).length, 0);
    if (chatChars > MAX_CHAT_CHARS) throw spend.httpError(409, `This chat is too long to continue (${chatChars.toLocaleString('en-US')} characters stored; the limit is ${MAX_CHAT_CHARS.toLocaleString('en-US')}). Start a new chat.`);
  } catch (e) {
    if (created) { try { await chats.deleteChat(db, chat.id, userId); } catch (_) { /* best effort */ } }   // no empty chat lingers (as rollbackIfOpening did when the load ran after begin)
    else { try { await chats.releaseTurn(db, chat.id); } catch (_) { /* best effort */ } }
    if (outcomeCard) { try { await cards.revertResume(db, outcomeCard.id, userId, outcomePrev); } catch (_) { /* best effort */ } }
    throw e;
  }
  try {
    begin();
    heartbeat = heartbeatMs > 0 ? setInterval(() => send({ type: 'heartbeat' }), heartbeatMs) : null;
    if (heartbeat && heartbeat.unref) heartbeat.unref();
    send({ type: 'chat', id: chat.id, title: chat.title, model: chat.model, effort: chat.effort, created, prompt_version: sig });

    // ---- This turn's user message ----
    const history = rows.map((m) => ({ role: m.role, content: m.content }));
    const orphans = orphanToolUses(rows);
    const cb = contextBlock({ auth, headers: ctx.headers, tenant: ctx.tenant, now: now(), context: sanitizeContext(context) });
    const userMessage = { role: 'user', content: [
      ...orphans.map((id) => ({ type: 'tool_result', tool_use_id: id, content: INTERRUPTED_RESULT, is_error: true })),   // repair: results first, then the turn
      { type: 'text', text: cb.text },
      ...(outcomeCard ? [{ type: 'text', text: cards.outcomeText(outcomeCard) }] : []),   // S3b: what became of the card, before the user's words
      ...(userText ? [{ type: 'text', text: userText }] : [])] };
    const opening = await store('user', userMessage.content, {
      context: cb.meta, ...(orphans.length ? { repaired_tool_uses: orphans } : {}),
      ...(outcomeCard ? { card_outcome: { card_id: outcomeCard.id, status: outcomeCard.status, decline_note: outcomeCard.decline_note || null, steps: outcomeCard.steps.map((s) => s.status) } } : {}),
    });
    if (stripped) { floorSeq = Math.max(floorSeq, opening.seq); floorRaised = true; }   // everything before this turn is unreplayable from now on
    let messages = [...(stripped ? stripThinking(history) : history), userMessage];

    let maxTok = maxTokens;
    let retriedCut = false;
    let retriedBinding = false;
    let budgetSpent = false;

    for (;;) {
      // A Stop from the page (POST /api/casey/turn/stop sets casey_chats.stop_requested_at;
      // the claim cleared it at the start of this turn): end here, before another model
      // call, with the history consistent — the last round's results are already stored.
      if (await chats.stopRequested(db, chat.id)) {
        const row = await store('assistant', [{ type: 'text', text: STOPPED_NOTE }], { altered: 'stopped' });
        return finish(row, STOPPED_NOTE, { stopped: true });
      }
      // Spend, then the model.
      try { await spend.assertSpendAllowed(db); } catch (e) { return await rollbackIfOpening(fail(e.status || 429, e.message)); }
      const r = await converse(db, {
        messages, system, tools: defs, model: chat.model, effort: chat.effort, max_tokens: maxTok,
        consumerRef: spend.consumerRef(userId, chat.id), promptKey: PROMPT_KEY, promptVersion: sig, thinkingDisplay: 'summarized',
        timeout_ms: Math.max(CALL_TIMEOUT_FLOOR_MS, maxMs - (Date.now() - started) + 30000), logContent: false,   // the floor: the closing call after a budget note still gets a real deadline
        onEvent: (ev) => {
          if (ev.type === 'text') send({ type: 'delta', text: ev.text });
          else if (ev.type === 'thinking') send({ type: 'thinking', text: ev.text });
        },
      });
      if (!r.ok) {
        // The thinking binding tripped (a prefix the signature did not see): drop the
        // blocks before the request's last message, once, and make it permanent (the
        // floor); r.api is the provider's own message, present whatever logContent is.
        if (!retriedBinding && !stripped && r.status === 400 && /thinking/i.test(String((r.api && r.api.message) || ''))) {
          retriedBinding = true; stripped = true;
          floorSeq = Math.max(floorSeq, lastSeq); floorRaised = true;
          messages = [...stripThinking(messages.slice(0, -1)), messages[messages.length - 1]];
          continue;
        }
        return await rollbackIfOpening(fail(r.error === 'timeout' ? 504 : 502, `The model call failed (${r.error})`, r.detail));
      }
      addUsage(usage, r.usage);
      cost += Number(r.cost_cents) || 0;
      const meta = { ai_call_id: r.callId, stop_reason: r.stop_reason, usage: r.usage, cost_cents: r.cost_cents, ms: r.latency_ms };
      const toolUses = r.content.filter((b) => b && b.type === 'tool_use');
      const answerText = textOf(r.content);

      if (r.stop_reason === 'max_tokens') {
        if (!retriedCut) { retriedCut = true; maxTok = maxTokensRetry; send({ type: 'reset' }); continue; }   // nothing stored; the same request, larger; the streamed text starts over
        limited = true;
        const row = await store('assistant', [{ type: 'text', text: answerText || CUT_NOTE }], { ...meta, altered: 'max_tokens' });
        return finish(row, answerText || CUT_NOTE);
      }
      if (r.stop_reason === 'refusal') {
        const row = await store('assistant', [{ type: 'text', text: answerText || DECLINED_NOTE }], { ...meta, altered: 'refusal' });
        return finish(row, answerText || DECLINED_NOTE);
      }
      if (r.stop_reason === 'tool_use' && toolUses.length) {
        if (budgetSpent) {                                    // the model ignored the budget note
          limited = true;
          const row = await store('assistant', [{ type: 'text', text: answerText || BUDGET_STOP_NOTE }], { ...meta, altered: 'budget' });
          return finish(row, answerText || BUDGET_STOP_NOTE);
        }
        await store('assistant', r.content, meta);
        messages.push({ role: 'assistant', content: r.content });
        const firstWrite = toolUses.find((b) => b.name === 'api_write' && !(r.partial.length && r.partial.includes(r.content.indexOf(b)))) || null;   // S3b: one card per round — the first api_write that arrived whole
        const results = await Promise.all(toolUses.map(async (b) => {
          send({ type: 'tool_call', id: b.id, name: b.name, input: b.input });
          const env = r.partial.length && r.partial.includes(r.content.indexOf(b))
            ? { ok: false, tool: b.name, error: { code: 'BAD_INPUT', message: 'the tool call\'s input did not arrive whole' }, ms: 0 }
            : (b.name === 'api_write' && b !== firstWrite) ? ONE_CARD_RESULT(firstWrite.id)
            : await tools.runTool(b.name, { ...toolCtx, card: { chatId: chat.id, toolUseId: b.id } }, b.input);
          const summary = { id: b.id, name: b.name, ok: env.ok, code: env.ok ? null : (env.error && env.error.code) || null, bytes: env.bytes ?? null, ms: env.ms, truncated: !!env.truncated,
            ...(b.name === 'web_lookup' && env.ok && env.data && Array.isArray(env.data.sources) ? { sources: env.data.sources.map((s) => ({ title: s.title, url: s.url })) } : {}) };   // S9: the pages a web lookup read, shown under the step
          send({ type: 'tool_result', ...summary });          // as each finishes
          return { block: toolResultBlock(b.id, env), summary, env };
        }));
        calls += toolUses.length;
        const content = results.map((x) => x.block);          // the model's order, whatever finished first
        toolCalls.push(...results.map((x) => x.summary));
        const umeta = { tool_calls: results.map((x) => x.summary) };
        const proposed = firstWrite ? results.find((x) => x.summary.id === firstWrite.id) : null;
        const newCardId = proposed && proposed.env.ok && proposed.env.data && proposed.env.data.card_id ? proposed.env.data.card_id : null;
        if (newCardId) umeta.card_id = newCardId;
        if (calls >= maxCalls || Date.now() - started >= maxMs) {
          budgetSpent = true; limited = true;   // whatever the model answers next, it answered under the budget note
          if (!newCardId) { content.push({ type: 'text', text: BUDGET_NOTE(calls, elapsedS()) }); umeta.budget_note = true; }   // a card ends the turn anyway; the outcome message is the next prompt
        }
        // S9: a web lookup is a model call of its own (consumer_ref …:web) — its cost joins the turn's figure and the results row's meta, so the pane and the review add it up.
        const webCost = results.reduce((s, x) => s + (x.summary.name === 'web_lookup' && x.env.ok && x.env.data ? Number(x.env.data.cost_cents) || 0 : 0), 0);
        if (webCost) { cost += webCost; umeta.cost_cents = Math.round(webCost * 10000) / 10000; }
        const row = await store('user', content, umeta);
        messages.push({ role: 'user', content });
        if (newCardId) {
          // The turn ends on the card: the browser takes over (Approve runs the
          // steps as the user; Decline / Resume bring the outcome back as the next
          // user message). Nothing more is asked of the model now.
          const card = await cards.presentFor(db, await cards.getCard(db, newCardId, userId));   // S6d-5: with the opt-out hints
          send({ type: 'card', card });
          return finish(row, '', { card_id: newCardId });
        }
        continue;
      }
      // end_turn, or any other stop with no tool call: the answer. An empty block
      // list, or tool_use blocks under a non-tool stop, cannot be stored as is (an
      // empty assistant message is a 400 on every later turn; a tool_use without
      // its result likewise): text-only then.
      const storable = toolUses.length === 0 && r.content.some((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '');   // a thinking-only or blank answer is not replayable either
      const shown = storable ? answerText : (answerText.trim() ? answerText : EMPTY_NOTE);
      const row = await store('assistant', storable ? r.content : [{ type: 'text', text: shown }], storable ? meta : { ...meta, altered: 'unstorable' });
      return finish(row, shown);
    }
  } catch (err) {
    console.error('[casey loop] turn failed:', err);
    return await rollbackIfOpening(fail(500, 'The turn failed', String(err && err.message || err)));
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    // Re-stamp only when the floor covers the strip: a turn that needed a strip but failed before raising the floor
    // (nothing stored) keeps its old prompt_version, so the next turn strips again instead of replaying old blocks.
    try { await chats.releaseTurn(db, chat.id, { promptVersion: (stripped && !floorRaised) ? null : sig, thinkingFloorSeq: floorSeq }); } catch (e) { console.error('[casey loop] release failed:', e.message); }
  }

  function finish(row, answerText, extra = {}) {
    const body = {
      chat_id: chat.id, message_id: row.id, seq: row.seq, text: answerText, usage, cost_cents: Math.round(cost * 10000) / 10000,
      calls, tool_calls: toolCalls, limited, stopped: false, card_id: null, chat_chars: chatChars, max_chat_chars: MAX_CHAT_CHARS, ms: Date.now() - started, model: chat.model, effort: chat.effort, prompt_version: sig, ...extra,
    };
    send({ type: 'final', body });
    return { ok: true, final: body };
  }

  // A failure with only the opening user row stored (or none, and a chat this
  // turn created): remove it, and the chat with it, so a retry is clean.
  async function rollbackIfOpening(result) {
    if (stored.length <= 1 && (stored.length === 1 || created || outcomeCard)) {
      try {
        if (created) await chats.deleteChat(db, chat.id, userId);
        else if (stored.length) await chats.deleteMessages(db, chat.id, stored);
        if (outcomeCard) await cards.revertResume(db, outcomeCard.id, userId, outcomePrev);   // the model never heard it: the card is open again (also when the turn died before its first store — review S6)
        result.rolled_back = true;
      } catch (e) { console.error('[casey loop] rollback failed:', e.message); }
    }
    return result;
  }
}

module.exports = {
  runTurn, contextBlock, pageLine, sanitizeContext, stripThinking, orphanToolUses, settingModel, settingModels, settingModelNotes, modelMenu, settingEffort,
  MODELS, MODEL_LABELS, NOTE_MAX, DEFAULT_MODEL, EFFORTS, DEFAULT_EFFORT, MAX_TOOL_CALLS, MAX_TURN_MS, MAX_TOKENS, MAX_TOKENS_RETRY, HEARTBEAT_MS, CALL_TIMEOUT_FLOOR_MS, TEXT_MAX, MAX_CHAT_CHARS, PROMPT_KEY,
  BUDGET_NOTE, CUT_NOTE, DECLINED_NOTE, BUDGET_STOP_NOTE, EMPTY_NOTE, STOPPED_NOTE, CONTINUE_TEXT, CONTEXT_MAX, INTERRUPTED_RESULT, ONE_CARD_RESULT,
};
