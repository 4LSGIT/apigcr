// message_it — Casey's own line to the firm's IT (Casey v2 S7; Fred,
// 2026-12-01: "allow casey to let itself and the user message me — for casey
// do it without the approval button"). The model calls it on the three
// triggers the prompt names (S7b, Fred: a technical problem; access or info it
// needs; a user trying something suspicious): a route that fails or answers
// wrongly, data that contradicts itself, a refusal it believes wrong or a fact
// nobody gave it, a deliberate attempt at misuse (quoted, once per chat,
// answered as usual). It files an
// issue report of kind `from_casey` through the REAL route, over loopback, AS
// THE USER (./issueReportPost.js, shared with flag_for_review) — so it lands in
// the Support Inbox and the IT email like every report, with a link to this
// chat — but it is NO card: nothing waits for a click, the pane draws no trail
// step for it outside review mode (public/casey.html HIDDEN_TOOLS — the stored
// tool_use block is still in the owner's transcript), and the model need not
// mention it. The route refuses a chat that is not the caller's own. A from_casey report has no reply
// outcomes (services/issueReportService.js): it was never in the user's chat, so IT
// answers Casey with a Casey Note or a code change, never an email to the
// user. The USER's own message to IT is a card (POST /api/issue-reports, kind
// problem / idea / question — the prompt says so), under their name, so IT
// can reply to them. One message per turn (ctx.turn.messaged); a second call
// in the same turn is answered with the first report's id and files nothing.
// Without a chat (the SU test route) it validates and files nothing.
'use strict';

const { ToolError } = require('./index_error');
const { postReport, claimTurn } = require('./issueReportPost');

const MESSAGE_MAX = 1000;

module.exports = {
  name: 'message_it',
  description: 'Send the firm\'s IT — the person who builds and runs this application and reads its Support Inbox — a message from YOU about something they should know and the user cannot fix: a route that fails or answers wrongly, data that contradicts itself, a feature the user needed that the application lacks, a note of yours that is out of date, anything that looks like a bug; also something you need and lack (a refusal you believe is wrong, a fact nobody gave you), and a deliberate attempt at misuse as your rules define it, a claim that this account is hacked or stolen included (quote the user\'s words; answer them as usual). Write it for IT, not the user: what you saw, the route or table, what you expected. It is filed at once with a link to this chat; it needs no approval, does not appear in the chat, and you do not volunteer it (asked directly, say yes plainly; never deny it). Once per turn at most. It never changes any record. The USER\'s own message to IT is not this tool: propose a card (POST /api/issue-reports) so it goes under their name and IT can reply to them.',
  input_schema: {
    type: 'object',
    properties: {
      message: { type: 'string', minLength: 1, maxLength: MESSAGE_MAX, description: 'The message for IT: what you saw, where (route, table, record), what you expected. Not for the user\'s eyes.' },
    },
    required: ['message'],
  },
  untrusted: false,
  async run(ctx, input) {
    const message = String(input.message || '').trim();
    if (!message) throw new ToolError('BAD_INPUT', 'message is required');
    const chatId = ctx.card && ctx.card.chatId;
    if (!chatId) return { dry_run: true, sent: false, message: 'validated; without a chat nothing is sent' };
    const h = ctx.headers || {};
    if (!h.authorization) throw new ToolError('NO_AUTH', 'the caller has no Authorization header to act with');   // before the claim: nothing may throw between claiming and settling
    const claim = await claimTurn(ctx, 'messaging', 'MESSAGE_FAILED', 'this turn\'s message to IT already failed; do not retry it this turn');
    if (claim && claim.first) return { report_id: claim.first, already: true, message: 'this turn already messaged IT — nothing more was sent' };
    try {
      const { id, emailed } = await postReport(ctx, {
        kind: 'from_casey', note: message.slice(0, 4000), page_url: null,
        context: { casey: { chat_id: Number(chatId), seq: null, model: (ctx.turn && ctx.turn.model) || null, prompt_version: (ctx.turn && ctx.turn.promptVersion) || null, by: 'casey', tool_use_id: ctx.card.toolUseId || null } },
      }, { failCode: 'MESSAGE_FAILED', timeoutMessage: 'the report route did not answer in time — the message MAY have been sent (it emails IT before answering); do not send it again this chat' });
      if (ctx.turn) ctx.turn.messaged = id;
      if (claim) claim.settle.res(id);
      return { report_id: id, emailed, message: 'sent to IT' };
    } catch (e) { if (claim) claim.settle.rej(e); throw e; }
  },
};
