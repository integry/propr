# Discord

Posts short ProPR notifications to Discord through channel webhooks (embeds):
pull requests opened, merged or closed, review scores below or at/above a
threshold, Ultrafix outcomes, failed tasks and epic queues blocked or
completed. Messages link to the pull request, the issue and the task in ProPR.
They never contain code, logs, prompt text, tool output or credentials.

The full reference (events, message format, retries) is
[`docs/docs/plugins/discord.md`](../../../docs/docs/plugins/discord.md).

## Setup

1. In Discord, open the channel's **Edit Channel** › **Integrations** ›
   **Webhooks**, choose **New Webhook** and **Copy Webhook URL**
   (`https://discord.com/api/webhooks/<id>/<token>`).
2. In ProPR, open **Plugins**, choose **Discord** and install it. Notifications use `events.read`; optional thread commands also declare `tasks.read`, `tasks.followup` and `issues.create`.
3. Under **Connections**, paste the URL into **Default webhook URL**. It must be
   on `discord.com`, `discordapp.com`, `ptb.discord.com` or `canary.discord.com`, under `/api/webhooks/` or `/api/v10/webhooks/`. ProPR stores it sealed and never shows it again; the
   handler never sees it.
4. Choose **Add webhook URL** to save an additional channel destination, then
   select it under **Repository destinations** for an individual `owner/repo`.
   **None** mutes the repository; unmapped repositories use Default. Removing a
   named destination does not reroute repositories to Default.
5. In **Settings**, keep or narrow **Events to post**, set a **Review threshold**
   from 1 to 10 (empty uses the review's goal, or 8) and the **ProPR address** for task links.
6. **Enable** the plugin.

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | Default and legacy webhook URL connections (`token` with `secretUrl`), the settings and the subscriptions. |
| `handlers.ts` | `notify`: posts one message per selected event to its destination. |
| `format.ts` | The Discord message format and how its error answers read. |
| `fixtures/messages.json` | Hand-written expected request bodies, one per event kind. |
| `fixtures/responses.json` | Discord answers: accepted, rate limited, refused. |
| `../_shared/notifications.ts`, `../_shared/chatDelivery.ts` | Wording, destinations and delivery shared with the other chat plugins. |
| `../test/chatNotifications.test.ts` | Handler tests against the fixtures. |

## Manual smoke test

CI cannot reach Discord. Run this against a test channel.

- [ ] Pasting a URL on another host (for example `https://hooks.example.com/x`)
      into **Default webhook URL** is refused with a message naming the
      accepted hosts. The real webhook URL is accepted, and the page shows only
      *Stored by …*, never the URL.
- [ ] Set **ProPR address**, enable the plugin and let ProPR open a pull request
      in an enabled repository. One message arrives: *Pull request #N opened in
      owner/repo*, with links to the pull request and the issue.
- [ ] Merge it. A *merged* message arrives. Close another without merging: a
      *closed without merging* message arrives.
- [ ] Let a review score below the threshold and one at or above it. Each
      arrives with the score and threshold; deselect
      `review.at_or_above_threshold` and only low scores arrive.
- [ ] When a task fails (cancelling one does not count: that is
      `task.cancelled`, which is not posted), a *task failed* message with the failure category and a **Task in ProPR** link arrives,
      and the link opens the task.
- [ ] Run Ultrafix to the end and block or complete an epic queue: each posts
      one message with its outcome.
- [ ] No message shows code, diffs, logs, prompt text, a pull request title or
      the webhook URL.
- [ ] Choose **Add webhook URL**, save another channel, and map a repository to
      the new destination: its events arrive there only. Map it to `none`: nothing
      arrives for it.
- [ ] Deselect every event and merge a pull request: nothing is posted.
- [ ] Send a burst of events (merge several pull requests at once). If
      Discord answers `429`, the delivery shows *retrying* with the next
      attempt after its `Retry-After`, and the message arrives once.
- [ ] No message pings anyone: `@everyone` is never in a message and
      `allowed_mentions` is empty.
- [ ] Delete the webhook in Discord and merge a pull request. The delivery is
      *failed* at once with `Unknown Webhook, code 10015`, and is not retried.
- [ ] Clear **Default webhook URL**. The next delivery is *failed* with *The
      Discord webhook URL of the default webhook is not set*.

Discord answers a successful post with `204 No Content`; a refusal such as `404 {"message": "Unknown Webhook", "code": 10015}`
fails the delivery with `…HTTP 404 (Unknown Webhook, code 10015); it is not retried…`.

## Optional: commands in a Discord thread

The notification webhook alone cannot accept commands. Ordinary messages, user roles and server membership do not authorize any ProPR work.

1. In the Discord Developer Portal create a dedicated application with **Guild Install**. Install it to your test server with the `applications.commands` and `bot` scopes. Give the bot **View Channel** and **Send Messages in Threads** in the intended channel only. Do not grant Administrator or privileged Gateway intents. In private threads, add the bot. People also need the usual Discord permission to use application commands.
2. In ProPR → Plugins → Discord, save the **application public key** and **bot token** in their separate connection fields. Enable **Discord thread commands**, set the numeric application and server IDs, and map each repository to one distinct parent text channel. Use Discord Developer Mode → Copy ID. Enter exact user IDs separately for **status**, **follow-ups** and **start** under each repository. There are no wildcard or inherited grants. Review the plugin capabilities when installing or upgrading. Each user grant applies to one action; giving someone status access does not let them change or start work.
3. For each notification webhook on which you want to open PR threads, save its original webhook URL with `?wait=true` (or `&wait=true` if it already has a query). With this option Discord returns the created message ID: ProPR can then bind its own “PR opened” notification to that exact pull request. Ordinary notifications still work without it. Leave **PR opened** selected. Older messages are not retroactively bound.
4. Save the private **interactions** webhook URL from ProPR as the application's **Interactions Endpoint URL** in Discord. The signed PING returns PONG. Register the [guild slash command](fixtures/application-command.json) once with the official [Create Guild Application Command](https://docs.discord.com/developers/interactions/application-commands#create-guild-application-command) endpoint: POST that JSON to `/api/v10/applications/{application_id}/guilds/{guild_id}/commands`. Use a protected operator token; do not paste it in chat, logs or source. Do not bulk overwrite the guild’s other commands.
5. On a new ProPR “PR opened” embed, select **Create Thread**. Inside it, use **/propr status** or **/propr followup instructions:…**. In a new unlinked thread in a mapped channel, **/propr start instructions:…** creates a labeled issue and binds it to the thread. Set **Issue label for new work** to match your repository intake. Merely sending text does nothing. Status may be visible to others in the thread; no source code, task prompts, credentials or logs are included in responses.

ProPR retains up to 200 recent thread bindings. When old links retire, use a fresh thread for new work; retired threads never become new start targets. Commands not processed within 24 hours expire.

The signed command ID, actor ID and instructions are held for processing; never put secrets in instructions. The interaction token and full request are not saved. A private “Received” only acknowledges intake, not successful execution. Look for the bot’s thread reply and plugin Activity. A duplicate interaction does not enqueue a second delivery. If a start’s outcome is uncertain, check the repository and Activity before creating more work. Disable thread commands or revoke a grant to stop queued commands; outbound notifications remain available.

[Discord interactions](https://docs.discord.com/developers/interactions/receiving-and-responding) · [Discord threads](https://docs.discord.com/developers/topics/threads)

## Vendor documentation

Checked while implementing (November 2026):

- [Execute Webhook](https://docs.discord.com/developers/resources/webhook#execute-webhook)
- [Embed object and embed limits](https://docs.discord.com/developers/resources/message#embed-object)
- [Rate limits (429 body retry_after in seconds, Retry-After header, invalid request limit)](https://docs.discord.com/developers/topics/rate-limits)
- [Intro to Webhooks](https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks)
