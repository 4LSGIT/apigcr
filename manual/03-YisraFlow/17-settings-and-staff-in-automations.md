# 17 — Settings and staff in automations: setting and user placeholders

An automation should never name a person. A task's assignee, the recipient of a staff email or text, the address an alert goes to: each of these is read from an app setting, or looked up from a user id that is already in the data. When someone leaves, covers for a colleague or changes address, one setting is edited in Config and every workflow, sequence, rule, hook and scheduled job follows.

Two placeholders do this. Both are written inside double curly braces, like every other placeholder.

**The setting placeholder** is the word setting, a dot, and the setting's key: setting.office_alerts_to gives the stored value. For a setting that holds staff (a user picker or a list of users) add a field: setting.office_alerts_to.id is the first active user's id, and setting.office_alerts_to.email, .phone and .name give every active user's email, phone or name, joined with a comma and a space.

**The user placeholder** looks a person up from an id found in the data: user(PATH).FIELD, where PATH is a workflow variable, an event field or a setting, and FIELD is id, email, phone or name. For example user(apptWith).email is the email of the user whose id is in the variable apptWith, and user(appt.appt_with).phone reads the id from an event field in a rule.

## Where each one works

| Where | Setting placeholder | User placeholder |
|---|---|---|
| Workflow steps (every step type: params, set_vars, webhook url, headers and body, custom code input) | Yes | Yes |
| Sequence steps (sms, email, task, internal function, webhook) | Yes, with modifiers such as default | No. Use users.default_email, users.default_phone or users.user_name, which already follow the appointment's provider |
| Trigger rule, email rule and phone rule actions, and hook targets, of type internal function (the params mapping) | Yes | Yes |
| Rule actions and hook targets of type http | Yes: in the body template, the url and header values | No |
| Scheduled jobs that run on their own (webhook url, headers and body; internal function params; custom code input) | Yes | No |
| Message templates sent through the resolver (appointment messages, campaigns, booking pages) | Yes | No |
| CTA links | No | No |

A scheduled job or a rule that starts a workflow or a sequence gets both placeholders inside that workflow or sequence.

## In a rule or hook: the params mapping is a template

In a trigger rule, an email or phone rule, or a hook target that runs an internal function, each value of the params mapping is one of four things:

- a path into the event, such as subject or appt.appt_with;
- a literal in single quotes, such as 'court_efile';
- the dollar sign alone, meaning the whole event;
- **a template**: any value that contains double curly braces. A template mixes event fields, setting placeholders and user placeholders with plain text, and may use the hook transforms after a pipe (trim, uppercase, regex and the rest).

So a rule emails staff directly, with no lookup step: the to value is the setting placeholder for office_alerts_to with the email field, and the subject can be the words Court e-file followed by the event's subject placeholder. A value that is exactly one placeholder keeps its original type (a list stays a list); a value with text around it becomes text. Only top-level values are templates; a nested object is passed through untouched.

## The rules both placeholders follow

- **Active staff only.** A user counts when their account is authorized. A deactivated user is skipped, so a setting that names only deactivated people gives an empty value.
- **Order matters.** The id field is the first active user in the order the setting lists them.
- **Empty means nobody.** A blank setting, or an id that matches no active user, gives an empty value. The step then fails where it would use it: a task with no assignee is refused, and an email or text with no recipient is not sent. One exception: a calendar event whose reminder has no assignee is still created, without the reminder task, and an alert is raised.
- **Mistakes stop the step.** A setting key that does not exist, a key spelled with different capital letters, a staff field on a setting that is not a staff setting, a user placeholder whose PATH holds something that is not an id, or an unknown field: the workflow step fails before it runs (its error policy decides whether the run continues), a rule action fails with the message, and a scheduled job fails and retries as usual. In a sequence step an unknown key is left unresolved instead, which fails the send.
- **Secrets never resolve.** A setting marked secret (API keys, tokens, passwords) cannot be read by any placeholder, anywhere. The step or action fails.
- **One pass.** A value is filled in once and never read again for placeholders. Text that arrives from outside, such as an email subject containing a setting placeholder, is delivered as that literal text.
- **In a workflow step, a user placeholder cannot read the step's own result** (this.something). Store the id with set_vars and use the variable in a later step.

## The staff settings in use

These are in Config, under Firm, in the routing section. Automations read them; change the person there, not in the automation.

| Setting key | Who it names |
|---|---|
| office_alerts_to | Office alerts: e-sign and upload alerts, trustee problems, court e-file notices, forwarded notices |
| default_task_assignee | Automated case-work tasks: appointment follow-ups, the filed-case notice, contract and questionnaire call tasks |
| deadline_tasks_to | Case-deadline reminders and the approaching-deadline tasks |
| lead_followup_assignee | Website-lead follow-up: spam-drop alerts, hand-offs and escalations |
| billing_tasks_to | Billing tasks and payment notices |
| appt_report_to | The daily appointment report (blank turns the report off) |
| feedback_notify_to | The email for each Client Feedback Survey submission |
| it_tasks_to | Tasks about a broken automation or a record the automation could not use |
| email_attachments_reviewer | Reviews documents that arrive by email |
| intake_review_assignee | Reviews intake matches that need a person |
| email_it | The IT address for technical notices (an address, not a user) |
| court_summary_to | Recipients of the court activity summary (addresses) |
| lead_summary_to | Recipients of the website-lead summary (addresses) |

## How to do common things

- **Assign a task to whoever handles deadlines:** set assigned_to to the setting placeholder deadline_tasks_to with the id field.
- **Email the office-alerts person from an email rule:** set the to value of a send_email or forward_as_email action to the setting placeholder office_alerts_to with the email field.
- **Text the staff member an appointment is with, from a sequence:** use users.default_phone.
- **Email a task's assignee from a workflow:** put the assignee's id in a variable, then use the user placeholder on that variable with the email field.
- **Add a second person to an alert:** add them to the setting in Config. Email and name fields then include both; the id field is still the first.
- **Someone is away or has left:** change the settings that name them. No automation needs editing.
- **Replace a get_setting step followed by a lookup_user step:** one setting placeholder with a field does the same work.

## Checking what a placeholder gives

The workflow step tester, the rule editor's test, the hook test and the sequence preview all fill these placeholders the way a real run does, and show a bad one as an error. The hook dry-run view fills event fields but not settings.
