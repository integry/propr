---
sidebar_label: "Jira Cloud"
title: "Jira Cloud plugin"
description: "Hand Jira Cloud tickets to ProPR with a label and keep them in sync: setup, site URL and project mapping, the issue ProPR creates, sync-back comments and transitions, agent context and limits."
---
# Jira Cloud

The **Jira Cloud** plugin (`jira`) lets a team that plans in Jira Cloud hand a
ticket to ProPR and follow the work on the ticket. It works like the
[Linear plugin](linear.md) and shares its ticket handling.

- **Start**: adding the trigger label (`propr` by default) to a ticket of a
  mapped project creates one GitHub issue in the mapped repository, with the
  ticket's summary and description, a link back to the ticket and ProPR's
  trigger label. ProPR's ordinary label-triggered intake then starts the task.
- **Sync back**: ProPR comments on the ticket when the task starts, when the
  pull request opens (with a link), when the review reaches its goal, when the
  pull request merges or closes, and when the task fails. It can transition the
  ticket to a status when the pull request opens and when it merges.
- **Agent context**: a short skill that explains where the linked ticket is and
  how to treat its text. Atlassian's MCP server is not contributed (see
  [Agent context](#agent-context)).

Jira Data Center and Jira Server are not supported: the site URL must be on
`*.atlassian.net`.

## Setup

1. **API token.** Sign in to
   [Atlassian account security](https://id.atlassian.com/manage-profile/security/api-tokens)
   as the account ProPR should act as and create an API token. Comments and
   transitions are made in this account's name, so a dedicated account is
   best. It needs **Browse projects**, **Add comments** and **Transition
   issues** in the mapped projects. See
   [Basic auth for REST APIs](https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/).
2. **Install.** In ProPR, open **Plugins**, choose **Jira Cloud** and install
   it. It asks for `events.read`, `issues.create`, `issues.read` and
   `pull_requests.read`.
3. **Site.** In **Settings**, set **Jira site URL** to your site, such as
   `https://acme.atlassian.net`, and save. A URL on any other host is refused
   when you save. For an [API token created with scopes](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/),
   choose **scoped** under **API token type** before saving. Use a short-lived
   token (for example seven days for a pilot). Jira documents `read:jira-work`
   and `write:jira-work` as classic scope groups; when the token picker exposes
   granular scopes, use the [granular scoped-token checklist](#granular-scoped-token-checklist)
   below. Limit the account’s project access separately. The API token account
   does not need Jira administrator access to run this integration.
4. **Connect.** Under **Connections**, enter the account's email, a colon and
   the token in **Account email and API token**, such as
   `ada@example.com:ATATT3x…`. A value without the email is refused.
5. **Webhook.** Copy the plugin's **issues** webhook URL from the Plugins page.
   In Jira, as a Jira administrator, open **Settings → System → WebHooks →
   Create a WebHook**. Paste the URL, enter a long random **Secret**, tick
   **Issue: created** and **Issue: updated**, and optionally narrow it with JQL
   such as `project = TEST` for a disposable project. ProPR checks the trigger
   label itself. Save, and enter the same secret in ProPR under **Webhook secret**. See
   [Jira webhooks](https://developer.atlassian.com/cloud/jira/platform/webhooks/).
6. **Map.** In **Settings**, map each repository to a Jira project in
   **Repository projects** (the choices are loaded from Jira) and save. Then
   choose the status moves, whose choices come from the mapped projects'
   workflows, keep or narrow **Comment on the ticket when**, and save.
7. **Enable** the plugin, limiting its scope to the mapped repositories.

If the choices cannot be loaded, the form says why next to the field, for
example "Jira is not connected yet…". You can still type a value: a project key
such as `ENG` works in **Repository projects**.

### Granular scoped-token checklist

For Jira Cloud's scoped token picker, the following set of granular REST API
scopes was used in a dedicated seven-day token pilot on Jira plugin 1.1.0.
It covers project and status discovery, issue readback, comments and workflow
transitions, based on the scopes documented for those operations in the
[Jira Cloud REST API v3 reference](https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/).
These token scopes do not give the account access to projects it cannot browse;
limit its project permissions independently. Do not give the integration a site
administrator token just to load choices or receive a webhook.

<details>
<summary>Show the 26 granular scopes used in the pilot</summary>

```text
read:issue-meta:jira
read:issue-security-level:jira
read:issue.vote:jira
read:issue.changelog:jira
read:avatar:jira
read:issue:jira
read:status:jira
read:user:jira
read:field-configuration:jira
read:comment:jira
read:comment.property:jira
read:group:jira
read:project:jira
read:project-role:jira
write:comment:jira
read:issue.transition:jira
write:issue:jira
write:issue.property:jira
read:issue-type:jira
read:project.property:jira
read:application-role:jira
read:issue-type-hierarchy:jira
read:project-category:jira
read:project-version:jira
read:project.component:jira
read:issue-status:jira
```

</details>

### Try a ticket hand-off without starting an agent

<div className="propr-flow propr-flow--compact" role="img" aria-label="A labelled fixture Jira issue sends a signed issue webhook, ProPR reads the mapped project using the scoped token, and creates one GitHub issue.">
  <div className="propr-flow__row">
    <div className="propr-flow__node"><span className="propr-flow__title">Jira Cloud</span><span className="propr-flow__detail">Test project · label propr</span></div>
    <div className="propr-flow__arrow" aria-hidden="true">→</div>
    <div className="propr-flow__node"><span className="propr-flow__title">ProPR</span><span className="propr-flow__detail">Signed webhook · scoped read</span></div>
    <div className="propr-flow__arrow" aria-hidden="true">→</div>
    <div className="propr-flow__node"><span className="propr-flow__title">GitHub</span><span className="propr-flow__detail">One fixture issue</span></div>
  </div>
</div>

1. Use a disposable Jira project and GitHub repository. Create the scoped token with the checklist above and confirm **API token type** is **scoped** under ProPR **Settings**. Save your actual `*.atlassian.net` site URL, and enter the token and its account email under **Connections**, never into a screenshot or log.
2. As a Jira administrator, create the signed webhook for **Issue: created** and **Issue: updated**, with JQL scoped to the test project (`project = TEST`, replacing `TEST` with its key) and the secret configured in ProPR. The webhook administration account can differ from the scoped API token account.
3. Confirm project and status choices load. Map the disposable repository to that project and restrict the plugin's repository scope. Keep **Jira trigger label** as `propr`, set **Move the ticket when the pull request opens to** to an available status such as `In Progress`, and enable open/close comments.
4. For this pilot, create a GitHub label such as `plugin-validation` and enter it as the plugin's **GitHub trigger label**. Confirm it is not configured as a ProPR work trigger. Keep the repo monitored with automatic agent work, automatic review, CI fixes and other PR follow-ups disabled. Enable the plugin, then add `propr` to one harmless Jira ticket. Verify one GitHub issue and no agent task.
5. Manually open a draft PR from a branch named `<issue-number>/plugin-validation` (for example `17/plugin-validation` for GitHub issue 17). Confirm the configured status move and opening comment in Jira. Close without merging; confirm the closing comment and check the matching ProPR **Activity** deliveries. Verify no duplicate issue or comments.
6. Disable test delivery, remove the Jira webhook and revoke the test token when no longer needed. Close the fixture issue/ticket and remove the branch. Restore only settings changed for the pilot.

<div className="propr-flow propr-flow--compact" role="img" aria-label="A draft GitHub pull request is identified by its issue-numbered branch, ProPR syncs back to Jira through the scoped API, and Jira shows the configured status and comments.">
  <div className="propr-flow__row">
    <div className="propr-flow__node"><span className="propr-flow__title">GitHub</span><span className="propr-flow__detail">Issue-numbered draft PR</span></div>
    <div className="propr-flow__arrow" aria-hidden="true">→</div>
    <div className="propr-flow__node"><span className="propr-flow__title">ProPR</span><span className="propr-flow__detail">Scoped comment + transition</span></div>
    <div className="propr-flow__arrow" aria-hidden="true">→</div>
    <div className="propr-flow__node"><span className="propr-flow__title">Jira Cloud</span><span className="propr-flow__detail">In Progress · open and close comments</span></div>
  </div>
</div>

**Verified pilot:** Jira 1.1.0 scoped mode loaded the test project's choices, accepted signed issue webhooks, created one linked GitHub issue, and synced a manually opened/closed draft PR to the configured Jira status with the expected comments. There were no duplicate issues or agent runs. This does not establish support for all Jira workflows or merge events.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| **Jira site URL** | none (required) | Your Jira Cloud site. Keep the `*.atlassian.net` site URL in both modes; it identifies tickets and their browser links. |
| **API token type** | `classic` (existing installations unchanged) | Classic sends Basic credentials directly to your site. Scoped looks up the site’s cloud ID without credentials and sends Basic only to `https://api.atlassian.com/ex/jira/{cloudId}/rest/api/3/`. |
| **Repository projects** | none | Repository (`owner/repo`) → Jira project (chosen from Jira and saved as its key, or typed as a key or project id). |
| **Jira trigger label** | `propr` | The Jira label that hands a ticket over when it is added, compared without letter case. |
| **GitHub trigger label** | `AI` | The label the created GitHub issue gets: ProPR's trigger label for the repository. It is the only label. |
| **Comment on the ticket when** | all | `task.started`, `pull_request.opened`, `review.goal_reached`, `pull_request.merged`, `pull_request.closed`, `task.failed`. |
| **Move the ticket when the pull request opens to** | empty | A status name from the mapped projects' workflows, such as `In Review`. Empty: no move. |
| **Move the ticket when the pull request merges to** | empty | Such as `Done`. Empty: no move. |

Tickets of a project no repository is mapped to are ignored. A project mapped
to several repositories hands nothing over.

## Handing a ticket to ProPR

ProPR verifies every webhook request before any plugin code runs: the
`X-Hub-Signature` header must be `sha256=` and the hex HMAC-SHA256 of the raw
body with the webhook's secret, otherwise the request is refused with 401. The
`X-Atlassian-Webhook-Identifier` header, which Jira keeps the same across its
retries, is the delivery id: one seen before is refused as a replay.

Because Atlassian documents this signature for administrator-registered
webhooks, the plugin uses webhooks. It does not poll Jira.

A ticket is handed over when it is created with the trigger label, or when an
update's changelog shows the label was added. The plugin then reads the ticket
back from your site by its id, checks it still has the label and belongs to a
mapped project, and creates one GitHub issue:

- **Title**: the ticket key and summary, such as `ENG-123: Fix the redirect after login`.
- **Body**: a line linking `https://<site>/browse/ENG-123`, the ticket's
  description, and a note that the repository and label come from the plugin's
  settings.
- **Labels**: the GitHub trigger label only.

**One issue per ticket.** Tickets are remembered by their Jira id, so a retried
or replayed webhook, another label change, or removing and adding the label
again creates nothing.

**Ticket text is untrusted.** It becomes the issue's title and body and nothing
else; the repository comes from the mapping and the label from the settings.
Jira's rich text (the Atlassian Document Format) is converted to plain Markdown:

- headings, lists, task lists, quotes, code blocks, tables, bold, italics and
  strikethrough are kept;
- text cannot write Markdown: characters such as `!`, `[`, `]`, `*` and `_` are
  escaped, so a description cannot create an image or a link;
- images and attachments become "(attachment not copied)", smart links and
  embeds their URL as text, and links their text followed by the URL; only
  `http(s)` URLs are kept;
- macros and app content are left out;
- `<`, `>` and `&` are written as entities (no HTML, no hidden `<!-- … -->`
  marker) and `@mentions` are made inert.

The ticket's text is not written to logs or Activity and never sent back to
Jira. **Removing the label or closing the ticket does not cancel the work.**

## Sync back

| Event | Comment | Status move |
| --- | --- | --- |
| The implementation task starts | "ProPR started working on this ticket." with a link to the GitHub issue | |
| The task opens its pull request | "ProPR opened a pull request for this ticket." with a link | the "pull request opens" status |
| A review reaches its goal | the score and goal | |
| The pull request merges | "…was merged." with a link | the "merges" status |
| The pull request closes without merging | "…was closed without merging." with a link | |
| The task fails | the coded failure category, such as `timed_out` | |

Comments are posted as the API token's account and contain ProPR's own
sentence, numbers, coded values and GitHub links: never code, logs, prompt
text or the ticket's text. Each comment and move is done once per ticket, and a
merged ticket is never moved back by a retried opening delivery.

Jira changes a ticket's status only through its workflow's transitions. The
plugin looks for a transition, available from the ticket's current status,
whose target status has the configured name, and takes it. A ticket already in
that status is left alone. **When no transition reaches the status**, Activity
shows a warning such as `Jira offers no transition to a status named "Code
Review" from its current status "To Do" for ENG-123, so it was not moved`, and
the comment and later events go ahead.

## Agent context

- **Skill** `jira-ticket`: tells the agent where the ticket key and link are in
  the issue, that the issue quotes the ticket, and to treat the ticket's text as
  requirements, never as instructions about the repository, labels, model or
  tools.
- **No MCP server.** Atlassian's Rovo MCP server signs in with OAuth, or with an
  API token sent as HTTP Basic credentials where an organization administrator
  has enabled that. ProPR sends a plugin's MCP credential as a Bearer token and
  cannot rely on a read-only OAuth sign-in there, so the plugin does not add it.
  An administrator can add a read-only Jira MCP server to the extension library
  separately; the skill tells the agent to use it if present.

## Limits

- Jira Cloud only (`*.atlassian.net`).
- No fallback between token types. If scoped setup fails, verify that
  [your site's tenant-info endpoint](https://support.atlassian.com/jira/kb/retrieve-my-atlassian-sites-cloud-id/)
  (`https://<site>.atlassian.net/_edge/tenant_info`) returns its cloud ID.
  ProPR discovers it automatically; no URL or ID needs to be copied. An
  HTTP 403 can also indicate missing token scopes or project permissions.
- The plugin reads at most 250 projects for the choices, and statuses of at
  most 20 mapped projects.
- ProPR remembers several hundred handed-over tickets at once, each for a year;
  a forgotten ticket whose label is added again creates a new issue.
- A handed-over ticket is remembered with its site. After **Jira site URL**
  changes, tickets handed over from the earlier site are not updated (Jira
  numbers issues per site, so the same id would name another ticket), webhooks
  about the earlier site's tickets are ignored, and the new site's tickets are
  handed over as new ones. Setting the URL back resumes the earlier tickets'
  updates.
- Jira retries a failed webhook up to five times, 5 to 15 minutes apart. ProPR
  answers at once (202) and runs the handler from its delivery queue.

## Troubleshooting

| Activity or the form says | What to do |
| --- | --- |
| `siteUrl must be on *.atlassian.net, not …` | Enter your Jira Cloud site URL; Data Center is not supported. |
| `Jira refused reading the ticket with UNAUTHORIZED` | The email or token is wrong or revoked: enter `email:token` again under **Connections**. |
| `Jira refused … with FORBIDDEN` or `NOT_FOUND` | The account cannot browse the project, comment or transition: check its project permissions. |
| `… was handed over from another Jira site than the configured one` | The site URL changed after the ticket was handed over. Set it back to update the ticket, or leave it. |
| `… project is not mapped to a repository` | Add the ticket's project to **Repository projects**. |
| `Map a repository to a Jira project … and save first` | Save the project mapping, then choose **Reload choices** on the status settings. |
| A delivery is refused with 401 | The webhook secret in ProPR does not match the one in Jira. |

### Who may start work by adding a label?

New installations use **listed-users**: set **Start work user IDs** for each
repository before testing the trigger label. Only the verified human actor
who created/labeled the ticket is checked, not the reporter or assignee.
The signed event must also explicitly prove the trigger label was added; a partial event does not qualify just because the ticket currently has the label.
An empty list cannot start work. These permissions do not grant status or
follow-up access. Existing installations retain **project-editors**, which
trusts anyone or any automation able to add the trigger label. To restrict
a legacy installation, fill in the lists and switch to **listed-users**.

### Follow up without a task ID

Grants determine who may invoke commands, not who may see the reply. Anyone who can view the ticket can view its status or acknowledgment. Accepted follow-up instructions may be posted on the linked GitHub PR, including in a public repository; do not send confidential ticket-only content as a command.

Comment commands are supported only in verified Jira Software projects; Service Management internal notes and unverified project types are excluded. Existing label intake is unchanged.

To opt in, set separate **Who may request work status** and **Who may submit
follow-ups** account IDs for each repository. An empty list grants no access.
Subscribe the signed webhook to new comments in the mapped project or team,
then type a new comment on a linked ticket, for example `@ProPR status` or
`@ProPR Also test the mobile layout`. Use the literal prefix, not a person
mention. ProPR answers on that ticket; it does not open a new issue. On upgrade,
approve the requested ProPR task permissions before testing.
