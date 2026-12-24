---
sidebar_label: "Discord"
title: "Discord plugin"
description: "Post ProPR notifications to Discord channels as embeds through channel webhooks: setup, events, destinations, message format and retries."
---
# Discord

The **Discord** plugin (`discord`) posts short ProPR notifications to Discord
channels as embeds, through [channel webhooks](https://docs.discord.com/developers/resources/webhook#execute-webhook).

It is an official [plugin](../features/plugins.md) built only on the plugin
interface: a manifest, [handlers](../features/plugins.md#handlers) and
[event subscriptions](../features/plugins.md#event-subscriptions). The Slack,
Discord and Microsoft Teams plugins share their event selection, wording and
delivery rules (`packages/plugins/_shared/`); only the message format differs.

## Setup

For an isolated smoke test, skip to the [private-channel walkthrough](#test-one-notification-in-a-private-channel)
and leave the plugin off until the test repository and single event are configured.

1. In Discord, open the channel's **Edit Channel** › **Integrations** ›
   **Webhooks**, choose **Create Webhook** (or **New Webhook**), name it (for example *ProPR*) and
   **Copy Webhook URL**: `https://discord.com/api/webhooks/<id>/<token>`. See
   [Intro to Webhooks](https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks).
2. In ProPR, open **Plugins**, choose **Discord** and install it. Notifications use `events.read`. The optional app also declares `tasks.read`, `tasks.followup` and `issues.create`; upgrading an existing installation must not silently grant them.
3. Under **Connections**, paste the URL into **Default webhook URL**. ProPR
   stores it sealed and never shows it again. Use Default for the single-channel
   setup below; additional destinations are optional.
4. Under **Connections**, choose **Add webhook URL** to add another channel's
   webhook. Give it a name, then select that name in **Repository destinations**
   for each repository that should use it.
5. Before enabling, set the plugin's repository limit to the intended
   repositories and narrow **Events to post** as needed. Runner events ignore
   repository limits and concern the whole instance: deselect them unless the
   Default channel is intended to receive those alerts. Set **ProPR address**
   so messages link to the task.
6. **Enable** the plugin only after checking the repository and event scope.

### Test one notification in a private channel

<div className="propr-flow propr-flow--compact" role="img" aria-label="Opening a draft PR in the test repository should produce one Discord embed with its link. Closing the same PR should leave the channel unchanged.">
  <div className="propr-flow__row">
    <div className="propr-flow__node"><span className="propr-flow__title">Open the draft</span><span className="propr-flow__detail">One test repository</span></div>
    <div className="propr-flow__arrow" aria-hidden="true">→</div>
    <div className="propr-flow__node"><span className="propr-flow__title">Check the channel</span><span className="propr-flow__detail">One embed linking to the PR</span></div>
    <div className="propr-flow__arrow" aria-hidden="true">→</div>
    <div className="propr-flow__node"><span className="propr-flow__title">Close the draft</span><span className="propr-flow__detail">No second message</span></div>
  </div>
</div>

1. **Prepare the channel.** Create an invite-only Discord test server. In its
   **#general** channel, open **Edit Channel → Integrations → Webhooks**,
   choose **Create Webhook** (or **New Webhook**) and give it a name. Install
   Discord in ProPR (permission: `events.read`) and keep it off. Copy the
   webhook URL directly into **Default webhook URL** and save. Don't paste
   the URL in chat, a GitHub issue, or a screenshot.
2. **Limit the test.** Before enabling the plugin, limit it to one disposable
   repository with automatic agent work and PR follow-ups turned off. Under
   **Events to post**, select only `pull_request.opened`, then enable the
   plugin. Leave *all* runner events off: those apply to the entire instance,
   even when a repository limit is set.
3. **Check both outcomes.** Open a harmless draft PR in that repository. Look for
   exactly one embed in **#general**, follow its link back to the same PR, and
   check the opened event in plugin **Activity**. Close the draft without
   merging. The channel should still contain only the original embed.
4. **Clean up.** Disable the test plugin, **Clear** its saved webhook URL, and
   delete the webhook in Discord under **Edit Channel → Integrations → Webhooks**.
   The channel and repository can be reused without leaving a posting credential active.

**What the live test proved:** With plugin v1.1.0, Discord received one embed for
the opened PR, with the correct link; ProPR recorded a successful delivery in
701 ms. Closing the PR produced no second message, although **Activity** marked
the close event **Succeeded**. On affected builds, that status alone doesn't
prove a message was sent; check the receiving channel. This is a posting-only
webhook: it doesn't read replies, receive commands, or start agent work.

## Optional: commands in a Discord thread

The notification webhook alone cannot accept commands. Ordinary messages, user roles and server membership do not authorize any ProPR work.

1. In the Discord Developer Portal create a dedicated application with **Guild Install**. Install it to your test server with the `applications.commands` and `bot` scopes. Give the bot **View Channel** and **Send Messages in Threads** in the intended channel only. Do not grant Administrator or privileged Gateway intents. In private threads, add the bot. People also need the usual Discord permission to use application commands.
2. In ProPR → Plugins → Discord, save the **application public key** and **bot token** in their separate connection fields. Enable **Discord thread commands**, set the numeric application and server IDs, and map each repository to one distinct parent text channel. Use Discord Developer Mode → Copy ID. Enter exact user IDs separately for **status**, **follow-ups** and **start** under each repository. There are no wildcard or inherited grants. Review the plugin capabilities when installing or upgrading. Each user grant applies to one action; giving someone status access does not let them change or start work.
3. For each notification webhook on which you want to open PR threads, save its original webhook URL with `?wait=true` (or `&wait=true` if it already has a query). With this option Discord returns the created message ID: ProPR can then bind its own “PR opened” notification to that exact pull request. Ordinary notifications still work without it. Leave **PR opened** selected. Older messages are not retroactively bound.
4. Save the private **interactions** webhook URL from ProPR as the application's **Interactions Endpoint URL** in Discord. The signed PING returns PONG. Register the [guild slash command](https://github.com/integry/propr/blob/main/packages/plugins/discord/fixtures/application-command.json) once with the official [Create Guild Application Command](https://docs.discord.com/developers/interactions/application-commands#create-guild-application-command) endpoint: POST that JSON to `/api/v10/applications/{application_id}/guilds/{guild_id}/commands`. Use a protected operator token; do not paste it in chat, logs or source. Do not bulk overwrite the guild’s other commands.
5. On a new ProPR “PR opened” embed, select **Create Thread**. Inside it, use **/propr status** or **/propr followup instructions:…**. In a new unlinked thread in a mapped channel, **/propr start instructions:…** creates a labeled issue and binds it to the thread. Set **Issue label for new work** to match your repository intake. Merely sending text does nothing. Status may be visible to others in the thread; no source code, task prompts, credentials or logs are included in responses.

ProPR retains up to 200 recent thread bindings. When old links retire, use a fresh thread for new work; retired threads never become new start targets. Commands not processed within 24 hours expire.

The signed command ID, actor ID and instructions are held for processing; never put secrets in instructions. The interaction token and full request are not saved. A private “Received” only acknowledges intake, not successful execution. Look for the bot’s thread reply and plugin Activity. A duplicate interaction does not enqueue a second delivery. If a start’s outcome is uncertain, check the repository and Activity before creating more work. Disable thread commands or revoke a grant to stop queued commands; outbound notifications remain available.

[Discord interactions](https://docs.discord.com/developers/interactions/receiving-and-responding) · [Discord threads](https://docs.discord.com/developers/topics/threads)

### The webhook URL is a secret

Anyone with the URL can post to the channel, so ProPR treats it as a credential.
It is stored as a [webhook URL connection](../features/plugins.md#webhook-url-connections)
(a sealed `token` connection), never shown again, and never seen by the
plugin's handler: ProPR substitutes it when the request is sent and removes it
from the response, logs and error messages. A URL is accepted only on
`discord.com`, `discordapp.com`, `ptb.discord.com` and `canary.discord.com`, with a path under `/api/webhooks/` or `/api/v10/webhooks/`. Clearing the connection stops the plugin posting there.

The instance limit for additional named webhook destinations is 25 by default (1–64 under **Settings → Integrations & MCP → Plugin destination limits**). It is counted separately per chat plugin. Lowering it preserves saved URLs and existing repository routes; Default and legacy URLs do not consume named slots.

## What is posted

| Choice in **Events to post** | Posted when |
| --- | --- |
| `pull_request.opened` | ProPR opens a pull request. |
| `review.below_threshold` | A review scores below the **Review threshold**. |
| `review.at_or_above_threshold` | A review scores at or above the **Review threshold**. |
| `pull_request.ultrafix_ended` | An Ultrafix run ends, with its outcome (`goal_reached`, `cycles_exhausted`, `style_findings_only`, `stopped` or `failed`) and final score. |
| `pull_request.merged` | A pull request is merged. |
| `pull_request.closed` | A pull request is closed without merging. |
| `task.failed` | A task fails, with its coded failure category, agent, model, attempts and duration. |
| `epic_queue.blocked` | An epic queue is blocked, with the issue it is blocked at. |
| `epic_queue.completed` | An epic queue completes. |
| `runner.connected` | An enrolled runner connects, with the agents that use it: *Runner `gpu-box` connected (used by claude-prod, codex)*. |
| `runner.disconnected` | An enrolled runner disconnects: *Runner `gpu-box` disconnected (used by claude-prod, codex)*. |
| `runner.at_limit` | A runner has had no free slot, with launches waiting on it, for the alert window (5 minutes unless `PROPR_RUNNER_AT_LIMIT_ALERT_SECONDS` sets another), once per episode: *Runner `gpu-box` has been at its limit (4/4, 3 waiting) for 6m*. |
| `runner.provision_failed` | A provider plugin could not provision a machine for a provider-backed runner: *Runner `cloud-pool`: provider plugin hetzner/cx could not provision a machine (attempt 3, giving up): …*, ending with the provider's error. |

A new installation selects all of them but `runner.connected`. An installation
made before runner events existed keeps its saved selection: select the runner
events in **Events to post** to receive them. The review threshold is the **Review
threshold** setting and uses the 1–10 review scale. Leave it empty to use
the review's own goal, or 8 for an ordinary review. A score equal to the threshold is "at or above".

Messages are short: one title line, a few facts and links to the pull
request, the issue and, when **ProPR address** is set, the task in the ProPR UI.
They are built only from numbers, identifiers, coded states (such as
`timed_out` or `goal_reached`) and links made from the repository name. They
never contain code, diffs, logs, prompt text, agent or tool output, pull
request or issue titles, free-text reasons (such as the Ultrafix reason or why
an epic queue is blocked) or credentials. The one exception is a failed
provision's error from the provider plugin, which is reduced to one line of at
most 200 characters, with URLs cut to their scheme and host and anything that
looks like a credential replaced with `[redacted]`. A test sends every event with
sentinel values in each of those places and checks that none reaches a
message, a log line or a result (`packages/plugins/test/chatNotifications.test.ts`).

### Destinations

Unlisted repositories use **Default webhook URL**. Under **Repository
destinations**, choose a saved webhook by name for an individual repository, or
choose **None** to mute it. Repository names are compared without letter case.
Existing `webhook-2`, `webhook-3` and `webhook-4` mappings still work; there is no
need to re-enter those URLs.

Named URLs are write-only. To move a repository to a different URL, add the
new destination and update its mapping explicitly. Removing a destination
leaves any old mapping unavailable: its events are not sent to the default
webhook and do not count as delivery failures. A retry stays bound to its
original named destination; it is skipped if the repository has since been
reassigned or muted. Newly added destinations do not receive earlier events.
To limit the plugin to some repositories altogether, use its repository limit.

Runner events concern the whole ProPR instance, not a repository: they always
go to the default webhook, whatever **Repository destinations** says, carry no
GitHub links, and are posted even when the plugin is limited to some
repositories.

## Message format

A message is one [embed](https://docs.discord.com/developers/resources/message#embed-object):
its title (at most 256 characters) links to the pull request, or to the first
link; its colour follows the outcome; the facts are inline fields (at most 25);
its description holds the links. The user name is *ProPR* and
`allowed_mentions` is empty, so no message can ping anyone. Markdown characters
in values are escaped.

```json
{
  "username": "ProPR",
  "allowed_mentions": { "parse": [] },
  "embeds": [{
    "title": "Pull request #12 merged in acme/api",
    "url": "https://github.com/acme/api/pull/12",
    "color": 3046706,
    "fields": [],
    "description": "[Pull request #12](https://github.com/acme/api/pull/12) · [Issue #9](https://github.com/acme/api/issues/9)"
  }]
}
```

Discord answers `204 No Content`. Errors are JSON such as
`{"message": "Unknown Webhook", "code": 10015}`; the failure message repeats the
message and code.

## Delivery, retries and failures

Each selected event is one `POST` of JSON to its destination's webhook URL. The
delivery appears in the plugin's **Activity**.

- **Rate limits.** A `429` is retried after the service's `Retry-After`
  header (or, without it, the `retry_after` seconds in Discord's JSON body). The delivery shows *retrying* with the next attempt at that time.
- **Server errors and timeouts** (`408`, `425`, `5xx`, network failures) are
  retried on the dispatcher's schedule, or after `Retry-After` when given.
- **Refusals.** Any other non-2xx answer marks the delivery *failed* at once,
  with a message such as `Discord refused the message to the default webhook with
  HTTP 404 (…); it is not retried. Check its webhook URL and that the channel
  still exists`. The service's own short error code is included when it gives
  one; its URL never is.
- **Missing or refused URL.** The plugin cannot be enabled without the
  default webhook URL, and it cannot be cleared while the plugin is enabled.
  An unset webhook URL fails the delivery with `The Discord webhook URL of
  the default webhook is not set. Set it under Connections` (or the name of
  the optional webhook Repository destinations sends to). A stored URL that no longer passes the host check fails it
  too. After fixing the setting, use **Retry** on the failed delivery.

A retried message can be posted twice if the service accepted it but its answer
was lost; the services offer no idempotency key for webhook posts.
### Service limits

Discord rate-limits each webhook. A `429` carries `Retry-After` and a
JSON body whose `retry_after` is in seconds
([rate limits](https://docs.discord.com/developers/topics/rate-limits)). Repeated
`401`, `403` and `429` answers can get an IP address blocked for a while, and so
can retrying a webhook that answers `404`, which is why ProPR never retries a
refusal.

## Settings

| Setting | Description |
| --- | --- |
| **Events to post** (`events`) | The events above; all but `runner.connected` by default. |
| **Review threshold** (`reviewThreshold`) | 1 to 10. Leave empty to use the review's goal, or 8 for an ordinary review. |
| **ProPR address** (`proprUrl`) | The address people open ProPR at. Messages link to the task when it is set. |
| **Repository destinations** (`repositoryDestinations`) | `owner/repo` → a named webhook, Default or None. |

## Testing it

CI cannot reach Discord, so the handler is tested against hand-written
fixtures of the service's payload format and error answers
(`packages/plugins/discord/fixtures/`). The plugin's
[README](https://github.com/integry/propr/blob/main/packages/plugins/discord/README.md)
has a manual smoke-test checklist. To see the setup and both expected results,
use the [private-channel walkthrough](#test-one-notification-in-a-private-channel).

## Vendor documentation

- [Execute Webhook](https://docs.discord.com/developers/resources/webhook#execute-webhook)
- [Embed object and limits](https://docs.discord.com/developers/resources/message#embed-object)
- [Rate limits](https://docs.discord.com/developers/topics/rate-limits)
- [Intro to Webhooks](https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks)
