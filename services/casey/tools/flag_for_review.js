// flag_for_review — file THIS chat for the firm's review (Casey v2 S4b, design
// §4.8). The model calls it when it is stuck, when the user is plainly
// frustrated, or on its own after three consecutive failures of one tool;
// the prompt (lib/caseyPrompt.js v2.5) says when. It files an issue report of
// kind `casey` through the REAL route, over loopback, AS THE USER — exactly as
// the page's flag button does — so the rate limit, the attribution, the IT
// email and the Support Inbox are the same code (routes/api.issueReports.js;
// the request itself is ./issueReportPost.js, shared with message_it since S7).
// One flag per turn (ctx.turn.flagged); a second call in the same turn is
// answered with the first report's id and files nothing. Without a chat (the
// SU test route) it validates and files nothing (`dry_run`).
'use strict';

const { ToolError } = require('./index_error');
const { postReport, claimTurn } = require('./issueReportPost');

const NOTE_MAX = 1000;

module.exports = {
  name: 'flag_for_review',
  description: 'Flag THIS conversation for the firm\'s review, with a one-line note on what went wrong (a route that refused, an answer you could not verify, a question you could not handle, a user who is plainly unhappy with the result). A reviewer reads the whole chat and fixes the cause — usually by writing you a note. Use it once per turn at most; say in your answer that you flagged the chat. It never changes any record.',
  input_schema: {
    type: 'object',
    properties: {
      note: { type: 'string', minLength: 1, maxLength: NOTE_MAX, description: 'What went wrong, in one or two lines — for the reviewer, not the user.' },
    },
    required: ['note'],
  },
  untrusted: false,
  async run(ctx, input) {
    const note = String(input.note || '').trim();
    if (!note) throw new ToolError('BAD_INPUT', 'note is required');
    const chatId = ctx.card && ctx.card.chatId;
    if (!chatId) return { dry_run: true, note, message: 'validated; without a chat nothing is filed' };
    const h = ctx.headers || {};
    if (!h.authorization) throw new ToolError('NO_AUTH', 'the caller has no Authorization header to act with');   // before the claim: nothing may throw between claiming and settling
    const claim = await claimTurn(ctx, 'flagging', 'FLAG_FAILED', 'this turn\'s flag already failed; do not retry it this turn');
    if (claim && claim.first) return { report_id: claim.first, already: true, message: 'this turn already flagged the chat — nothing more was filed' };
    try {
      const { id, emailed } = await postReport(ctx, {
        kind: 'casey', note: `[flagged by Casey] ${note}`.slice(0, 4000), page_url: null,
        context: { casey: { chat_id: Number(chatId), seq: null, model: (ctx.turn && ctx.turn.model) || null, prompt_version: (ctx.turn && ctx.turn.promptVersion) || null, by: 'casey', tool_use_id: ctx.card.toolUseId || null } },
      }, { failCode: 'FLAG_FAILED', timeoutMessage: 'the report route did not answer in time — the report MAY have been filed (it emails IT before answering); do not flag again this chat' });
      if (ctx.turn) ctx.turn.flagged = id;
      if (claim) claim.settle.res(id);
      return { report_id: id, emailed, message: 'filed for review' };
    } catch (e) { if (claim) claim.settle.rej(e); throw e; }
  },
};
