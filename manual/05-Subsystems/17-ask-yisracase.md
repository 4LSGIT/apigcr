# Ask Casey

Ask Casey is the firm's assistant inside YisraCase. It reads records through
the app's own routes as you, reads the app's code and manual, and proposes any
change as a card you approve — it never changes anything by itself. Open it from the persistent **Ask Casey** button at the
bottom of the left sidebar. **More → Ask Casey** opens the same assistant in a
wider sidebar; it does not create a second chat or replace the workspace.

The case, contact, appointment, or tool already on screen remains visible.
Opening or collapsing Casey does not change the workspace URL, cancel a
request, or reload the pane. On a phone, the same
assistant uses the full-width sidebar sheet.

## How Casey answers

Casey answers by looking things up as you — it runs
searches, reads records through the app's own routes and reads the app's code
and manual — and shows the steps it took for you as a trail above the answer (click a
step for the exact query or request). Pick an earlier chat from the list at the
top, start a new one with **+**, delete one with the bin. Starting a new
chat, the dropdown at the top picks the model it will run on, each with a
short note on when to use it (your administrator chooses which models are
offered, in what order, the note beside each, and which one is preselected;
a chat keeps its model, and every new chat starts back at the preselected
one — except that a first message that failed keeps your pick for the
retry). **Stop** ends a turn
that is taking too long; **Keep going** appears when Casey hit the per-turn
limit before finishing. The **current view** chip tells Casey which case,
contact or tab you are looking at ("this case" means that one); remove it to
ask in general.

**The web, when your firm allows it.** Casey works from the firm's records. If your administrator has turned on *Casey web lookup* (Config → System → Ask Casey), Casey can also ask one plain question of the public web — a court's or trustee's address or fee, a rule's current text, a company's registered agent, what is publicly known about a person or business you name, a live fact — and the step shows the pages it read as links under it. The question is checked before it leaves against the firm's blocked-pattern rules (*Casey web lookup: blocked patterns* — edited as rules under Admin → Casey Admin → Rules, or as raw JSON in Config → System → Ask Casey; the whole check is that list): by default a Social Security or EIN number (with separators or as nine bare digits) and a 16-digit or Amex-shaped card number are refused, and your administrator can add, edit or remove rules; Casey names the rule's label, such as "a client account number", never the text it found. A client's name, case number, phone or address may go in when the question is about them. Treat what comes back as web content with its sources, not as the firm's answer. Each lookup costs a few cents (a cent per search plus the pages read) and counts against the firm's monthly Casey limit. When the lookup is off, Casey says it cannot look things up.

**Ask how, and Casey offers to do it.** "How do I send the questionnaire to
this client?" gets the steps and an offer to do it for you; say yes and it
puts up the card. A text or email it proposes goes out from your own default
line and mailbox unless you name another.

**Changes are cards.** Casey never changes anything by itself. When you ask
for a change — create a task, send a message, update a record — it proposes a
**card**: a one-line summary in Casey's words, then each step it wants to run
(the request and why), and the exact content that would be sent. For an
ordinary write the details sit under **Details**; for a sensitive one (a send,
a delete) the content is shown open with a warning, and a superuser action is
labelled as such (your password may be asked for, as on the admin pages).
Read the content, not just the summary — the content is what is sent. Under
each step the card names the case, contact, user, mailbox or phone line its
ids point at — "Contact 4351 is Heath D. Schmidt", "Case MKKHP4AX is In re
…" — including the case or contact a note or task is filed to; looked up
when the card is shown; an id with no record reads "no such contact" in red:
do not approve that. (Other ids — an appointment, a document — stay as
numbers.) A step that enrolls someone in a sequence or starts a workflow
shows **what the sequence sends** (each step, when it would fire, the text
for this contact — in full, or marked as cut when very long — or the steps of
the workflow as authored) so you approve the message, not a template number;
if that preview could not be built, the card says so in red rather than
hiding it. Because an enroll or start sends, Casey proposes it on its own
card, after the contact exists — never "create the contact and enroll it" in
one. A
later step may use something an earlier step produced (the id of a record the
first step creates, say): the card shows it as `$1.task_id` until the step
runs, then shows exactly what was sent. Click
**Approve** to run the steps, in order, as yourself (each step shows applied or
failed; a later step is not run after a failure), or **Decline**, optionally
telling Casey why. A text to someone who has opted out says so on the card
before you approve (the step carries the same words the send would refuse
with: who, which number, that they opted out of texts), and then stops and
asks you first, exactly as **Send** does on the Comms pages — **OK** sends it
anyway and the step records that you acknowledged the opt-out (Casey is told
too); **Cancel** fails the step and nothing is sent. Closing the tab while Casey is still working stops it after
the step in hand; a very long chat is refused with a note to start a new one. Either way Casey is told exactly what happened and answers;
typing another message instead counts as declining. If a card from an earlier
visit is still waiting, reopen the chat: a card you never answered can still
be approved or declined; one that ran partway offers **Continue** or **Stop
here**. A step that shows as *unknown* was sent but its result was never
recorded — check the record before asking for it again.

### Flagging an answer, and who can read your chats

Under every answer there is a small **Flag for review**. Use it when Casey got something wrong, refused something it should have done, or just left you unsure: type a line about what went wrong if you like, or send the flag alone. It files a Casey report in the Support Inbox, where IT reads the whole chat and fixes the cause — usually by writing Casey a note so it handles the case right from then on. Casey may also flag a chat itself when it is stuck; it tells you when it does.

Casey also writes to IT on its own. When it notices something you cannot fix — a page or route that fails or answers wrongly, data that contradicts itself, something you needed that the app cannot do, a note of its own that has gone stale — or something it needs and lacks (a refusal it thinks is wrong, a fact nobody gave it) — it sends IT a message straight to the Support Inbox, with a link to the chat, without asking you and without saying so — the call does not appear in your chat, but ask it directly and it will say so; it never denies it. It does the same when someone deliberately tries to misuse it — pressing after it refused, asking it to get around a refusal or its rules, posing as someone else — or tells it the account is hacked or not theirs, joke or not — quoting what was asked. Asking once for something it refuses is not misuse; it just says no. Nothing of yours is sent that IT could not already read in Admin → Casey Admin → Chats. And if *you* want IT told something — a problem you hit, a feature you want, a question — just ask Casey: it proposes a card with your message, you approve it, and the report is filed under your name so IT can reply to you by email, exactly as the Help & Support button would.

A superuser can open any Casey chat — yours included — in Admin → Casey Admin → Chats, flagged or not. That is how flagged answers get fixed and how misuse is caught. Casey is a work tool: do not put in it what you would not put in a work email.
