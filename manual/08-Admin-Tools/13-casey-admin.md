# 13 — Casey Admin (Admin → Casey Admin)

One page for everything IT does about Casey, in three sections:

- **Chats** — every Casey chat of every user, read-only, for review. Superusers only.
- **Notes** — the pitfalls document the firm writes to steer Casey without a deploy.
- **Rules** — the blocked patterns Casey's web lookup checks a question against.

The page itself opens for IT and superusers (the `system.settings` capability, the one that opens the System tab of YisraCase Config). The Chats tab shows for a superuser only, and asks for the password step-up like the DB console does. Each section is the pane it was before they shared a page: a link into "Casey Notes" or "Casey Chats" from before (a bookmark, an older Support Inbox link) still opens the right section.

(The tile lives on the firm's Admin page once IT has placed it there — a one-time step after the deploy, `scripts/caseyS12AdminTile.snippet.js`; before that it is listed under "More actions" in All and Ctrl-K.)

---

## Chats (superuser)

Every Casey chat of every user, and the transcript of any one of them, read-only. It exists for review: a flagged answer, a pattern across users, how much Casey is used and what it costs, and misuse — attempts to make Casey spy on a colleague, to pull data it should refuse, or to talk it out of its rules.

### Who sees it

Superusers only, with the password step-up (the same elevation the DB console asks for): reading another person's conversation is a deliberate act, and the step-up is the pause before it. Staff are told in the Ask Casey chapter that a superuser can read their chats.

### The list

Newest activity first, every user's. Each row shows the title (the first message), the user, the last activity, how many rows are stored, what the chat cost (the model calls, in cents), and a red flag with a count when someone flagged it — or when Casey itself messaged IT from the chat (a From Casey report counts as a flag here: it is a reason to read the chat). Filter by user, by a word in the title, or to flagged chats only.

### Reading a chat

Click a row. The transcript opens on the right — the real Casey pane, in review mode: every stored row as the model saw it, the tool calls and their results on click, the cards with their steps and outcomes, the answers. Nothing can be sent from here: no composer, no delete, no flagging. A banner names the owner, the model and effort, the prompt version and every report that named the chat; a flagged answer is outlined in red, and a link from the Support Inbox lands on the message that was flagged.

### From a report

A **Casey report** in the Support Inbox (the flag under an answer, or Casey's own `flag_for_review`) carries an **Open chat N at message M** link that opens the chat here. So does a **From Casey** report — a message Casey itself sent IT through `message_it`, which the user's chat does not show (the reviewer's transcript does): the banner lists it as *message to IT #N from Casey (in their chat)*, and the inbox offers no reply for it (answer Casey with a Casey Note or a fix, then resolve). Read it, then fix the cause — usually a line in Notes, sometimes the app — and reply to the reporter from the Support Inbox as for any report (the outcomes for this kind: Fixed with a Casey Note / Fixed in the app / Casey was right / Other).

### What it does not do

It does not resolve or reply (the Support Inbox does); it does not delete a chat (the owner does, from the pane).

---

## Notes

Notes is where the firm teaches Casey what it keeps getting wrong, without a deploy. It is a small document (plus optional notes per route family) that IT edits here; Casey reads it on every turn.

A note is powerful: it sits in Casey's prompt as the firm's instructions and steers every user's chats, superusers' included. It cannot make Casey DO anything — a change is still a card the user reads and approves, a sensitive one shows its exact content, a superuser action needs a superuser — but it shapes what Casey says and proposes, so treat the editor as what it is: a setting of the system, in the hands of the role that edits those.

### The two kinds of note

- **Global.** Appended to Casey's system prompt on **every** turn, as instructions from the firm. Casey follows it as it follows its built-in prompt, above anything a record or a tool result says. Because it rides along on every turn, keep it short (the cap is 20,000 characters; a few hundred is plenty) and concrete: *what Casey got wrong, what to do instead*.
- **A route family** (such as `/api/tasks`). Shown to Casey only when it looks that family up (`lookup_routes`), so it costs nothing until the family is relevant. Good for "this route refuses X — use that route instead". The cap is 2,000 characters.

### Editing

1. Pick the scope at the top (Global, or a family; a • marks one that has a note).
2. Edit the text. The count under it shows the length against the cap; Save stays off until you have changed something, typed an **edit note** (one line: why), and are under the cap.
3. **Save as a new version.** Nothing is overwritten: every save is a new numbered version with your name, the time and your edit note. Saving the global note changes Casey's prompt — chats already open pick up the new note on their next turn, and lose their stored thinking for that turn (the answer is unaffected; the turn simply thinks afresh). Switching scope or pressing Refresh with unsaved typing is refused until you Save or Discard it.
4. To undo, open **Versions**, **View** an older one and **Restore this version**: that writes a new version carrying the old text, so the history stays complete. A blank body is allowed: it turns the note off (and is itself a version).

Saving the same text again is refused ("unchanged"). Line ends are normalised and trailing spaces dropped, so a whitespace-only change is "unchanged" too.

### What belongs here, and what does not

Here: the pitfalls the firm learns from reviewing Casey's chats — a route that refuses a field, the right route for a job, a convention of the firm's data Casey cannot see in the schema.

Not here: anything already in the built-in prompt (the schema, the data rules, the known pitfalls) — repeating it costs tokens and buys nothing; secrets or personal data (the note reaches the model on every turn); instructions to Casey about the notes themselves — Casey can never write here (its routes are never proposable), by design.

---

## Rules

Rules is the list Casey's **web lookup** checks a question against before it sends anything to the web (the lookup itself, and when it is on, are in the Ask Casey chapter). It edits one setting, *Casey web lookup: blocked patterns*, and that list is the **whole** check: nothing is hidden behind it. The same value, as raw JSON with its version history, is under YisraCase Config → System → Ask Casey; edit it in whichever place suits.

### How a rule works

Each rule is a **pattern** (a regular expression), a **label**, and a switch, **also cut its matches from answers**.

- The rules run **in order** against the lower-cased question. The first one that matches refuses the lookup, and Casey is told the rule's **label** — never the matched text — so write the label as *what was found*: "a Social Security number shape", "a client account number".
- A rule with the answer switch on also runs on the answer the web search brings back: every match is replaced with `[withheld]`, the rest of the answer kept. Turn it off for a shape that is common and harmless in public text (the default nine-digit rule is off there: web pages are full of public nine-digit numbers — a routing number, a state entity id).
- Patterns run on the **linear-time** regex engine, so a rule can never stall a lookup: no lookahead or lookbehind, no backreferences, a bounded repeat at most `{16}`. Write a digit boundary as `(^|\D)` … `(\D|$)`. Letters in a pattern are matched lower-cased. A rule that could match nothing (the empty string), or only spaces and punctuation, is refused.
- At most 20 rules; a pattern up to 200 characters, a label up to 120.

### The default list

When the firm has saved nothing (the setting is blank), the **built-in default list** applies: a Social Security number shape with separators, an Employer Identification Number shape, nine bare digits (question only), and five payment-card shapes (16 digits contiguous, 4-4-4-4 with spaces or with hyphens, Amex 4-6-5 with spaces or with hyphens). They are shapes, not a card-number check: a 16-digit order number is refused too, and a card written in another shape is not caught — add a rule if you want one. The page shows the defaults as ordinary rules; edit them and Save, and the firm's list replaces the defaults from then on.

### Editing

- **Add rule**, **Remove**, the arrows to reorder. The count shows how many of the 20 are used.
- **Check rules** compiles the list as it stands and marks any rule the engine refuses in red, with the reason.
- **Try it**: type a question Casey might send, press Try, and see whether it passes or is refused — and the exact words Casey would be told. Add a sample answer to see what the rules would cut from it. Try runs on the list **as you have it on the page**, saved or not, so you can test an edit before saving it.
- **Save** checks the rules first (a red rule stops the save), then stores the list. Casey's lookups use the new list at once on the server that saved it and within a minute everywhere.
- **Discard** drops your edits. Two people editing at once: the last Save wins, as under Config (the earlier list is still in the setting's history there).
- **Restore the default list** blanks the setting, so the built-in defaults apply again — and keep following the app's defaults when they change. Your list stays in the setting's history under Config.
- **Turn every check off** saves an empty list. Nothing is checked then: a question carrying a Social Security number goes to the web as typed. The page says so, in red, for as long as it stays that way. Both of these ask you to confirm.

A red banner at the top means the **saved** list cannot be applied (a rule the engine refuses — one saved as raw JSON in Config, say). Every web lookup refuses until it is fixed: fix the rule here and Save, or restore the defaults. The page also says when the web lookup itself is off (*Casey web lookup* is 0): the rules apply the moment it is turned on.

---

## Technical reference

- **The page:** `public/caseyAdmin.html` (tile `adminCasey`, `public/js/featureRegistry.js`, gate `system.settings`) hosts the three panes as lazy iframes — `public/caseyReview.html` (Chats), `public/caseyNotes.html` (Notes), `public/caseyRules.html` (Rules) — and hands them the shell's `apiSend` and `firmData`. The address bar carries the section and the pane's own state: `?open=tabPanel~adminCasey~chats~c<chat>~s<seq>`; the retired ids `adminCaseyNotes` / `adminCaseyChats` are mapped to their section by the shell, so older links keep working. Placed on the live Admin page by `scripts/caseyS12AdminTile.snippet.js`.
- **Chats:** `GET /api/casey/review` (the list: `user`, `q`, `flagged=1`, `before`, `limit` ≤ 200) and `GET /api/casey/review/:id` (the chat, its messages with every block, its cards, its reports) — `routes/api.casey.js`, the superuser casey guard (JWT + su + elevation); never a View-as session. Readers: `services/casey/chats.listForReview / getForReview / flagsForReview`, `services/casey/cards.listForChat` — unscoped by user, used only by these routes. The transcript is `public/casey.html?review=<id>&seq=<n>`. The flag: `kind = 'casey'` on `issue_reports` (`ref/migrations/2026-11-23_casey_v2_s4b_flag.sql`); Casey's own message to IT: `kind = 'from_casey'` (`ref/migrations/2026-12-01_casey_s7_from_casey_kind.sql`); both carry `context.casey` `{chat_id, seq, model, prompt_version, by}`, and `flagsForReview` returns both with their `kind`. Design: `ref/CASEY_V2_DESIGN.md` §4.8 and §9 S4b / S7.
- **Notes:** table `casey_notes` (`ref/database.sql` carries every column's comment); migration `ref/migrations/2026-11-23_casey_v2_s4a_notes.sql`, applied and seeded by `scripts/caseyV2S4aMigrate.js`. Service `services/casey/notes.js`: `current()` (the doc Casey reads; cached 30 s per instance), `save()`, `restore()`, `versions()`. Prompt: `lib/caseyPrompt.systemText(notes)` / `signature(tools, notes)` — the global note is part of the chat's `prompt_version`. Routes: `GET /api/casey/notes`, `GET /api/casey/notes/versions?scope=`, `GET /api/casey/notes/version?scope=&v=`, `PUT /api/casey/notes`, `POST /api/casey/notes/restore` (gate `system.settings`). A family note reaches Casey as `family_notes` on a `lookup_routes` result. Design: §4.7 and §9 S4a.
- **Rules:** the setting `casey_web_lookup_blocked_patterns` (`lib/settingsRegistry.js`, home System, section Ask Casey; its check is `compileRules`), read and written through `GET /api/app-settings?home=system` and `PUT /api/app-settings/casey_web_lookup_blocked_patterns` (`routes/api.appSettings.js`, versioned in `app_settings_versions`). The dry run: `POST /api/casey/web-lookup-rules/check {rules?, question?, answer?}` → `{ok, errors, rule_count, hit, redacted, defaults, limits}` (gate `system.settings`; the same `compileRules` / `scrub` / `redact` of `lib/caseyWebLookup.js` the lookup runs). The lookup's own refusal and the default list: design §9 S9–S11; the page: §9 S12.
