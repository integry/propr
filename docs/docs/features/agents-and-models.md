---
sidebar_position: 5
sidebar_label: "Agents and Models"
title: "Choose coding agents and models for each task"
description: "Configure supported coding agents, credentials, model labels, and per-phase routing for planning, implementation, and review."
---

# Agents and Models

ProPR runs coding work through configurable agents. Each agent is a CLI tool that runs in the unified `propr/agent` Docker image, with an isolated credential directory mounted into its container. Models are addressed by stable ProPR model IDs that work everywhere a model can be chosen: issue labels, the Web UI, the CLI (`-a`/`-m`), and PR commands (`/switch`, `/use`, `/review <model>`).

The canonical catalog lives in `packages/shared/src/modelDefinitions.ts`. The tables below reflect that file; if they ever disagree, the source file wins. Custom model IDs can also be added per agent in the Web UI (**AI Agents**) or with `propr agent add`.

## Use multiple accounts for the same model

If you have two Codex accounts, open **Coding agents → Direct agents → Account switching** and turn on **Codex**. In the repository or task model selector, choose **Codex accounts (automatic)** and the exact model. New runs take turns between eligible accounts; selecting a named account still pins work to that account. Each supported physical coding-agent provider can be enabled separately. Account switching uses trustworthy quota when available and ordinary round robin otherwise. For prerequisites, usage limits and unavailable accounts, see [automatic provider accounts](./synthetic-pools.md#automatic-accounts-for-one-provider). Use [synthetic pools](./synthetic-pools.md) when you want to route across different agents or models.

## Update the model list

Open **Coding agents** to see whether a newer model catalog is available and when it last changed. This check reads only a small manifest from the official `https://catalog.propr.dev/models/v1/` feed. An administrator with permission to manage agents can apply the advertised revision, then edit an agent and select its new models. Applying does not switch accounts, select a default, grant provider access, update a CLI, or rebuild the image. Without network access, ProPR keeps the last installed list (or the list shipped with ProPR).

When ProPR itself is upgraded, it keeps compatible models added by the applied feed and incorporates new bundled models and corrections. New shipped identities or retirements take precedence over an old feed. A feed that reuses a nickname (for example, `astra`) does not silently reroute a current account: the new model remains selectable by its exact ID and an unambiguous label. The displayed revision and last-change date identify the published feed that was applied; a note indicates when the effective list includes local compatibility adjustments.

Availability is checked against the manifest’s last 32 distinct model-list revisions, not by comparing timestamps. A fresh binary will never offer a still-older published list. If the site has not caught up, check again after publication. If the installed list is outside that window or from a custom build, upgrade to a recent official ProPR build to reestablish a common revision. Ordinary ProPR commits and identical publications do not consume the lookback. An installation applying successive updates can advance from its last applied revision without having to upgrade the binary on each change.

Version 1 updates model metadata only for the existing agent types. Adding or removing an agent type changes the feed schema. New executables, CLI capabilities and credential flows still require a ProPR update.

A model may list a minimum CLI version. If your active local image is older, select a newer CLI in the existing agent settings and let its Docker image finish rebuilding before selecting the model. A saved version preference is not evidence that the image has changed. If the running version is unknown, or the agent uses a remote runner, verify the CLI there. The catalog does not replace signed-in model discovery or change Dot’s external-worker contract.

## What Routing Solves

Different agents are better at different work, and most teams hold a mix of subscription access, API access, and provider-specific limits. ProPR treats the agent and model as routing decisions within a single workflow: the same issue intake, planning, PR creation, comment handling, and task history apply whichever agent runs the task.

Use routing when you want to:

- Choose a default agent for routine implementation
- Use a stronger or different model for reviews
- Compare outputs from multiple models
- Keep using subscription-backed CLI credentials where available
- Fall back to another provider when rate limits or quota are tight
- Preserve the same PR follow-up workflow across providers

For virtual routing across several configured direct agents, see [Synthetic Pools](./synthetic-pools.md).

## Supported Agents

| Agent | Type | Docker image | Existing host credentials |
|-------|------|--------------|------------------|
| Claude Code (Anthropic) | `claude` | `propr/agent` | `HOST_CLAUDE_DIR` → `~/.claude` |
| Codex (OpenAI) | `codex` | `propr/agent` | `HOST_CODEX_DIR` → `~/.codex` |
| Antigravity (Google, multi-model) | `antigravity` | `propr/agent` | `HOST_ANTIGRAVITY_DIR` → `~/.gemini` (authenticate with `agy login`) |
| OpenCode | `opencode` | `propr/agent` | `HOST_OPENCODE_XDG_DIR` → `~/.config/opencode` (plus data dir; see below) |
| Mistral Vibe | `vibe` | `propr/agent` | `HOST_VIBE_DIR` → `~/.vibe` (plus `HOST_VIBE_PROMPT_CACHE_DIR`/`VIBE_PROMPT_CACHE_DIR` for the prompt cache) |
| [Grok Build](#grok-build) | `grok` | `propr/agent` | `HOST_GROK_DIR` → `~/.grok` |
| Pi coding agent | `pi` | `propr/agent` | `HOST_PI_DIR` → `~/.pi/agent` (or provider API keys such as `OPENROUTER_API_KEY` in the agent's environment variables) |

When adding Claude, Codex, Antigravity, OpenCode, Grok, or Pi in the Web UI, choose **Log in to a new account**, **Paste a key or token** (Claude, Codex, Grok and OpenCode) or **Use existing config**. Pi also offers **API keys in env vars**. Direct login saves the agent first, starts its configured image, and writes credentials to a new directory owned by that agent. This makes it possible to attach several accounts from the same provider without sharing or overwriting their login state. The dialog displays authorization links and accepts confirmation codes or terminal-menu input. Vibe continues to use `MISTRAL_API_KEY` or a pre-populated config. A Pi login signs in to one provider at a time; see [Pi](#pi).

To sign an existing agent in again, or into another account, choose **Log in** in the agent card's menu (⋯); **Edit agent** keeps the credential setup it was added with.

### Paste credentials instead of logging in

**Paste a key or token** stores a credential in the agent's credential store without an interactive login. It works on every runtime (Docker, Sprites and Fly Machines), because each one is written to a file the provider's credential manifest declares:

| Agent | Credential | Where ProPR stores it | Get it from |
| --- | --- | --- | --- |
| Claude Code | Anthropic API key | `ANTHROPIC_API_KEY` in the `env` of `settings.json` | [Anthropic Console → API keys](https://console.anthropic.com/settings/keys) |
| Claude Code | Subscription token | `CLAUDE_CODE_OAUTH_TOKEN` in the `env` of `settings.json` | `claude setup-token` on any machine with Claude Code ([authentication](https://code.claude.com/docs/en/iam)) |
| Codex | OpenAI API key | `auth.json`, as `codex login --with-api-key` writes it | [OpenAI API keys](https://platform.openai.com/api-keys) |
| Codex | ChatGPT login | the pasted `auth.json` | `~/.codex/auth.json` after `codex login` on another machine ([authentication](https://developers.openai.com/codex/auth)) |
| Grok Build | Grok subscription login | the pasted `auth.json` | `~/.grok/auth.json` after `grok login --device-auth` |
| OpenCode | Provider logins | the pasted `auth.json` in the OpenCode data store | `~/.local/share/opencode/auth.json` after `opencode auth login` |

Storing one Claude method removes the other, so a stale key never wins over a new token. A successful Claude interactive login removes both, in a local Docker container as on Sprites or Fly Machines, because a pasted value would otherwise override the new login; a failed or cancelled login leaves them in place. Other `settings.json` keys are kept. The values are write-only: the dialog, the API (`GET /api/agents/<id>/credentials`) and the logs only ever show whether a credential is set and its last four characters. To replace a credential, paste a new value; **Remove** deletes it. Both also hold for runs already in progress: a run that started before the change does not write its refreshed copy of the old credential back over the replacement, or restore a removed one. The same applies to a new interactive login. Vibe keeps its **Mistral API Key** field, which is stored in the agent configuration and redacted from API responses.

### Interactive login without Docker

When the agent runs on Sprites, Fly Machines or a runner and the instance has no local Docker daemon (for example an instance launched from the Fly dashboard), **Log in to &lt;agent&gt;** runs the provider's login CLI on that runtime instead of a local container:

- **Sprites:** the login takes a Sprite from the pool and runs the CLI with a TTY over the Sprites API. A new Sprite is provisioned first, which takes a few minutes.
- **Fly Machines:** the login starts an ephemeral `propr-login-*` Machine from `PROPR_FLY_IMAGE` and drives the CLI through the Machines exec API. A `propr-login-*` Machine that no running ProPR process owns any more (the API restarted during a login or usage probe) is destroyed at startup and before the next login or probe, so it does not keep a `PROPR_FLY_MACHINES_MAX` slot.

- **Runners:** when the agent lists an enrolled runner or a provider-backed runner (for example a Fly Machines or Hetzner Cloud plugin runner), the login runs on the first enabled one as a run of the agent image: the CLI runs as the agent user under `script`, which gives it a terminal, with no repository and no credential uploaded. A provider-backed runner first takes a machine, starting one when none has room (as long as for a run, about a minute and a half on Fly Machines); the machine is released when the login ends, so an ephemeral one is destroyed right after. Enrolled runners and shared provider machines use a separate login connection, so signing in does not interrupt work already running. A runner that lacks this support refuses the login without interrupting its work. Update its ProPR CLI (or the provider's runner image), or use **Paste a key or token**. An agent that lists no runner able to host the login fails with that message instead of a Docker error, and **Paste a key or token** works on every runner.

The dialog streams the output and accepts input as it does with Docker. When the CLI exits successfully, ProPR copies the login files the provider manifest declares (for example `.credentials.json` or `auth.json`) into the agent's credential store, then deletes the Sprite or destroys the Machine. OpenCode 2 keeps its login as a row of its `opencode.db` database rather than in `auth.json`; the remote login sends only a compact credential database (a fresh database is over 1 MiB, the returned-file limit). ProPR validates the login and imports credentials into its own snapshot, preserving other providers. A user’s OpenCode database is never replaced by a remote login or copied into managed runs. Remote runs use legacy login files only when no database is present or the database is confirmed to be 1.x. Signing in to a ProPR-managed account with OpenCode 2 switches remote runs to its new login without deleting the old `auth.json`. Sign in again to any other providers you still use; a leftover `auth.json` is not used after a 2.x logout. For an existing local database, sign in on the host with `opencode auth login`, or use a new managed agent for remote login.

Only one login per agent credential directory can be open. Starting another, from a second tab or by another administrator, says the login is open elsewhere and offers **Take over**, which cancels the open login (its dialog shows it was taken over) and starts a new one. Sprites reserve one temporary Sprite for logins beyond the task pool. Fly Machines logins share the `PROPR_FLY_MACHINES_MAX` limit with runs. A login waits up to 30 seconds for its slot. Sprites health checks use a read-only API request and can run while all Sprites are busy.

On these instances the agent card's health check reports the remote runtime instead of preparing a local Docker image: the runtime token is accepted by its API, the CLI version (Sprites) or `PROPR_FLY_IMAGE` (Fly Machines) resolves, and the agent has a credential its runs use: a pasted credential or stored login, an API key in the agent's environment variables (for Vibe also `MISTRAL_API_KEY` in ProPR's environment or settings), Vibe's `.env` with `MISTRAL_API_KEY`, or a provider `options.apiKey` in OpenCode's config file. An OpenCode agent that offers a built-in free model needs none. It does not start a Sprite or Machine for the check.

Direct-login accounts use the portable saved path `~/.propr/agent-credentials/<agent-id>/…`. ProPR maps it automatically to `~/.propr/agent-credentials` for native and Compose installs, or to `PROPR_DATA_DIR/agent-credentials` for the launcher container. You do not enter a host path. The generated provider subdirectory is mounted read-write so its CLI can refresh auth state, and the agent image normalizes ownership before dropping to its unprivileged runtime user.

To reuse an account that is already authenticated on the host, select **Use existing config** and provide its config path. Launcher deployments also expose that path with the matching `HOST_*` setting. You can authenticate existing paths with a host CLI or `propr agent login <type>`; both CLI and Web login actions run the configured agent image, avoiding host/image CLI version drift. Gemini CLI was discontinued upstream; Gemini models route through Antigravity.

For Antigravity, an existing `~/.gemini` works only if it contains the file token `antigravity-cli/antigravity-oauth-token`. On macOS and Linux desktops with a keyring, `agy` keeps its login in the OS keyring instead, which agent containers cannot read; ProPR then reports the agent as not ready. Sign in once with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy` (your keyring login keeps working), or use the managed login, which runs `agy` in a container with no keyring and always writes the file token. See [Antigravity troubleshooting](../architecture/agent-runtime.md#troubleshooting-run-agy-to-log-in-although-you-are-signed-in).

### Grok Build

In **Coding agents**, add **Grok**, choose an alias and enable the models your account can use. The agent image bundles Grok CLI 2.0.31. Choose one credential source:

- **Subscription:** choose **Log in to a new account**. ProPR runs `grok login --device-auth` in the image. Open the URL on a trusted device and complete the code prompt. To reuse a login, choose **Use existing config** and point to the directory containing `auth.json`, not the file. On a Docker host, `propr agent login grok` runs the image's login interactively. You can also use **Paste a key or token** → **Grok subscription login** with the complete `auth.json`.
- **API key:** set `XAI_API_KEY` in the agent's environment variables for API billing, not in the subscription field. The agent setting takes precedence over the worker's environment. Use a separate config directory without a subscription login for key-only runs.

For tasks and analyses, a recognized subscription in `auth.json` takes precedence: ProPR withholds the API key. This checks the credential format, not expiry or plan access. If the login expires, sign in again; ProPR does not retry the failed call with a key. Conversely, if no subscription is recognized, a configured key can be used. For subscription-only operation, leave the key unset on both the agent and the worker.

**On a shared server**, prefer a separate managed login per account. For a host login, create `~/.grok` as the intended user before starting Compose. Keep the directory private (mode `0700`) and credential files owner-only (`0600`). The launcher maps `HOST_GROK_DIR` to `GROK_CONFIG_PATH`. Workers need write access to save refreshed credentials. ProPR stages only `auth.json` and `config.toml` from the store for a run. Keep credentials and device codes out of repositories, issues and logs.

Add one of these labels alongside `AI` to select a model. **Grok 4.7 High** is a distinct model choice, not a `level-high` override.

| Model | GitHub label |
| --- | --- |
| Grok 4.7 | `llm-grok-47` |
| Grok 4.7 High | `llm-grok-47high` |
| Grok 4.6 | `llm-grok-46` |
| Grok 4.5 | `llm-grok-45` |

**What ProPR can see.** [Bundled Agent Tank](../operations/agent-tank.md) can show weekly or monthly subscription percentages and reset times when reported. It cannot infer remaining requests, per-model limits, short-term throttling or API spend. Missing or stale data does not mean zero usage. Check the selected account and refresh the sidebar; if authentication fails, verify the mounted directory and renew the login. An available image does not prove that the account can run a given model.

**What runs support.** Grok handles tasks and analysis, not goal sessions. ProPR does not inject extension-library items, skills or ProPR MCP servers into Grok runs. The CLI runs with `--permission-mode bypassPermissions`; tool restrictions expressed in the prompt are not access controls. Use the container and network policy to enforce isolation. Check task output for CLI failures: ProPR does not collect native Grok log files. Token and cost fields are available only when the CLI reports them.

### Pi

Pi routes to many providers, so its model IDs name the provider: `pi-<provider>/<model>` runs as `pi --model <provider>/<model>` (for example `pi-openrouter/mistralai/mistral-medium-3-5`). Add any provider/model Pi knows to the agent's supported models; an optional `:<thinking>` suffix (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) pins a thinking level. ProPR sends exactly one level, as `--thinking` (the suffix never reaches `--model`): a task's explicit reasoning level wins, then the agent's reasoning setting for that model, then the suffix, then the global default (`ultra` and `ultracode` run at `max`). Provider IDs are stored lowercase. PR titles show the underlying model.

Mistral retired Devstral 2 (`devstral-2512`) on 2026-07-31, and OpenRouter and Pi 1.9.0 and later no longer offer it. The Pi preset `pi-openrouter/mistralai/devstral-2512` is replaced by Mistral Medium 3.5 through OpenRouter (`pi-openrouter/mistralai/mistral-medium-3-5`, label `llm-pi-mistral-medium35`), the model Mistral names as its replacement. Saved Devstral 2 selections, the `llm-pi-devstral2` label and the `pi-devstral2` alias run on Mistral Medium 3.5, and on startup Pi agents replace the Devstral 2 preset with it, keeping its custom label and reasoning setting.

The bundled Pi is 1.12.0. From 1.9.0 its `codemode.inlineBudget` defaults to 0 (was 3000) and the `codemode` tool description is about a third as long; this mainly changes runs with tools on.

Claude Opus 5.6 (`pi-anthropic/claude-opus-5-6`, label `llm-pi-opus56`, alias `pi-opus56`) and Claude Sonnet 5.6 (`pi-anthropic/claude-sonnet-5-6`, label `llm-pi-sonnet56`, alias `pi-sonnet56`) are the Pi Anthropic presets and need Pi 1.11.0 or later. Claude Opus 5.5 and Claude Sonnet 5.5 (`llm-pi-opus55`, `llm-pi-sonnet55`) stay selectable as legacy presets, folded under **Show legacy models** on the agent card, and saved selections of them keep running on them.

GPT-6.3 Astra (`pi-openai-codex/gpt-6.3-astra`) is the Pi preset behind the `llm-pi-astra` label and the `pi-astra` alias. GPT-6.2 Astra (`pi-openai-codex/gpt-6.2-astra`) stays selectable as a legacy preset with the label `llm-pi-gpt62-astra`, and saved selections of it keep running on it. On startup, a Pi agent that has GPT-6.2 Astra selected is offered GPT-6.3 Astra once, next to it; its default model, custom labels and reasoning settings stay as they are. GPT-6.3 Astra rejects the `off` and `minimal` thinking levels, so ProPR runs it at `low` when a task, model setting, suffix or global default asks for either.

Pi has three credential choices in the agent dialog:

- **Use existing config** mounts a host Pi agent directory (`~/.pi/agent`, or `HOST_PI_DIR`/`PI_CONFIG_PATH` for launcher and Compose installs) that you signed in to with `pi auth login` on the host.
- **Log in to a new account** creates a managed `~/.propr/agent-credentials/<agent-id>/.pi/agent` and runs `pi auth login <provider> --no-browser` in the agent image. Depending on the provider, the dialog shows a device code, a URL whose code you paste back, or a URL whose final redirect URL you paste back. Choose **API key** in the login dialog to run `pi auth login <provider> --api-key` and type the key at Pi's prompt instead. `propr agent login <pi-agent> --provider <provider> [--api-key]` does the same from the CLI. The provider defaults to the default model's provider, and you can log in again for each provider your models use.
- **API keys in env vars** stores provider keys such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY` or `GEMINI_API_KEY` in the agent's environment variables. No host directory is needed.

**Discover models** (in the dialog of a saved Pi agent) lists the models the agent's own credentials can use. ProPR runs `pi --list-models` in the agent image with no network, the credential directory mounted read-only, the agent's API-key variables passed by name, and Pi running as `node` on a disposable copy; nothing it does is written back, so OAuth tokens are never refreshed on the host. Results are grouped by provider with a search filter for long lists such as OpenRouter. **Add** stores a model as `pi-<provider>/<model>`; it gets the dynamic `llm-<alias>~<model>` label (hashed when longer than 50 characters) and Pi's context window when ProPR's catalog has no entry for it. Catalog models whose provider has no credentials are marked **needs login**. The result is cached per agent and credential state for 5 minutes; **Refresh models** asks Pi again. The same data is available from `GET /api/agents/<agent-id>/discovered-models` (`POST .../discovered-models/refresh` to refresh) and the `discover_agent_models` MCP tool.

The health check runs `pi auth check --provider <provider> --json --no-refresh`: it reports whether credentials for the health-check model's provider are ready, missing (`not_ready`) or invalid, without spending tokens or refreshing OAuth tokens. See [Agent Runtime](../architecture/agent-runtime.md#pi) for the disposable agent directory and the token refresh write-back rules.

Each run is `pi -p --mode json --no-approve` with the prompt on stdin, so repository `.pi/` extensions, settings and prompts are never trusted; `AGENTS.md` and `CLAUDE.md` still load. Task sessions go to a disposable directory inside the container; goal sessions are kept per goal (see [Goal sessions](#goal-sessions)). ProPR records the full event stream (messages, thinking, tool calls and tool results) as the task's execution events, sums token usage over every response, and uses the provider-reported cost when every response carries one. The live view shows the same events while the task runs.

Analysis runs (AI reviews, PR and task summaries, commit subjects, plan generation and repository indexing) use the same JSON parser and success rule, on a read-only workspace with no saved session and no tools (`--no-tools`), like the other agents. The review context scout is the only analysis with tools, and only ProPR's repository MCP tools: ProPR writes an `mcp.json` with just the `propr_repository` server into the disposable agent dir and runs Pi with `--no-builtin-tools`, an allowlist of the three `mcp__propr_repository__*` tools, `--no-extensions --extension builtin:mcp`, `--no-skills`, `--no-prompt-templates` and `--no-approve`. `bash`, `edit`, `write` and `read` are unavailable, and no host or repository `mcp.json`, extension or skill loads. The repository is mounted read-only at the scout server's root and the scout gets no git credentials.

Pi task runs receive the [extension library](./agent-extensions.md) and the `propr` MCP server for automations the same way: through a ProPR-generated `mcp.json` that names token variables (`Bearer ${PROPR_EXTENSION_MCP_0_TOKEN}`) and never their values, plus one `--skill /opt/propr/extensions/<id>` per staged skill bundle with `--no-skills`. MCP calls made from Pi's `codemode` scripts appear in the execution events as their own tool events, named `<server>/<tool>`. Pi has no web tool of its own, so a run's web restriction is a prompt notice only.

## Goal sessions

Codex, Claude and Antigravity run goals on their native goal support. Pi runs goals as whole sessions: ProPR keeps each goal's Pi session in its own owner-only directory outside Pi's disposable agent directory and resumes it with `--session` at every boundary. Antigravity goals use its `/goal` command in a persistent CLI conversation: ProPR streams activity, saves the conversation ID, and delivers checkpoints, operator input, pause and cancel by interrupting at the next finished step and resuming that exact conversation. Availability is checked against the configured image's CLI capabilities.

Keep Antigravity's mounted configuration directory across goal attempts, since it holds the goal conversation. Pi goal sessions are kept under `/tmp/git-processor/pi-goal-sessions/<goal-id>` (`PI_GOAL_SESSIONS_PATH`) and removed when the goal is deleted. See [Goals](./goals.md) for checkpoint, pause/resume, cancellation, and draft PR behavior.

## Agent Configuration

The Web UI includes a Coding agents page for configuring coding agents. Each agent entry defines:

- Agent type (claude, codex, antigravity, opencode, vibe, grok, pi)
- A unique alias (lowercase alphanumeric and hyphens)
- An enable toggle
- The Docker image (predefined per agent type)
- A ProPR-managed login or an existing credential/config path
- The supported model list (toggle individual models on or off)
- The default model
- Optional per-model custom labels
- Optional environment variables and an API key
- The agent CLI version (default or a pinned custom version)

The model IDs you enable here become the durable names used by labels and slash commands.

### Changing an agent's CLI version

A CLI version change is saved immediately, but it takes effect only after the worker has prepared the agent image for that version, which can take several minutes. Until then runs keep using the previously prepared image and its CLI version; they do not wait, and one image never mixes versions. While the change is pending:

- **AI Agents** shows the version being prepared and the version runs use now on the agent's entry, and reports when the new version is in effect or why preparation failed.
- The save response (REST `POST /api/config/agents` and MCP `update_agent_configuration`) returns a warning and a `cliVersionStates` entry (`preparing`, `ready` or `failed`). `GET /api/config/agents` and MCP `get_agent_configuration` return `cliVersionStates` with the configured version (`configuredVersion`) next to the one in effect (`effectiveVersion`). A `failed` entry has `automaticRetry: true` when preparation is retried without operator action, including after a recovery circuit's cooldown (its end is in `nextRetryAt`); only a failure caused by disk pressure needs an operator. The **AI Agents** page keeps checking such an entry and shows when the version takes effect.
- Each run records the agent CLI version and image it used on the task timeline, under the run step, including later runs of the same task that use the same version. A run that used the previous version while the configured one was still being prepared says so there.

Reverting to a version whose image still exists, such as the default, takes effect quickly.

For an interactive login, choose direct login while adding the agent or choose **Log in** from an existing entry's **⋯** actions menu. Open the authorization URL shown in the dialog and send a confirmation code or requested response when prompted. Login sessions are private to the dashboard user who started them, permit only one writer per credential directory, expire after ten minutes of inactivity, and are not persisted in task or LLM logs.

{/* SCREENSHOT PLACEHOLDER (P2 — interim: the site's ui-agents.png): Capture the AI Agents page with the add-agent modal open for Claude: the new-account/existing-config credential choice, alias, enable toggle, and supported models with one default selected. */}

## Reasoning Levels

The system setting `model_reasoning_level` applies to Claude, Codex, and Antigravity agent invocations, including implementation runs and lightweight analysis runs such as planning context, plan generation, and PR review. Short task-title generation does not inherit the system setting, avoiding high-cost reasoning for a trivial summary; a model-specific reasoning override or `level-*` label still applies. Leave the setting empty to use the default effort (Antigravity starts from medium and resolves it against the selected model's supported levels). Each supported model can also set one of its native reasoning levels in the agent configuration; that model-specific value overrides the system setting. An explicit run selection or issue or PR `level-*` label has the highest precedence and overrides both.

Valid system preference and `level-*` label values are `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `ultracode`, and `auto`. ProPR resolves the requested effort against the selected agent and model's vocabulary. Codex maps `ultracode` to `ultra` and omits `auto`; Claude maps `ultra` to `max` and passes `auto` through as Claude Code's adaptive effort mode. Antigravity chooses the closest supported level at or below the request, falling back to the model's lowest level when necessary; `auto` starts from medium (High for Helium, its documented default). For example, `xhigh` or `max` becomes high for Claude 5.5 and Gemini 4 Carbon, and GPT-OSS always uses medium. Model configuration offers only the selected model's supported levels; reasoning effort is separate from its base model label.

Reasoning flags require Claude Code >= 2.1.68 and Codex CLI >= 0.144.0. Saving a global or model-specific reasoning level surfaces a non-blocking warning for enabled agents pinned below those versions. If the mismatch remains, ProPR also fails an affected run before starting the CLI with a version-specific error.

## Model Labels

Every model has a GitHub label of the form `llm-<agent>-<model-alias>`. Add one to an issue (together with your trigger label, such as `AI`) to route that issue to the model. The same identity follows the run through the system: task records show the selected agent and model, and branch names include the model identifier for traceability.

Adding **several** model labels to one issue fans the work out into one job per model label: each model gets its own run, its own worktree and branch, and its own pull request. Compare the PRs, merge the best one, and close the rest. If a `base-<branch>` label is also present, the fan-out is per base × per model.

```text
AI
llm-claude-fable52
llm-codex-astra
```

This issue produces two tasks and two pull requests — one per model.

The same aliases work in PR comments (the `llm-` prefix is optional; the raw catalog model ids are accepted too):

```
/switch claude-fable52      # future follow-ups on this PR use this model
/use codex-astra            # one follow-up with this model
/review claude-fable52 codex-astra   # independent reviews from two models
```

See [PR Slash Commands](./pr-commands.md) for full command syntax.

## Claude Code Models

Claude Opus 5.6 is the default Claude model and the target of the plain `opus` alias. Claude Fable 5.2, Claude Sonnet 5.6, and Claude Haiku 5.5 are the targets of the plain `fable`, `sonnet`, and `haiku` aliases, so labels such as `llm-claude-fable` and `llm-claude-haiku` also select them. Claude Opus 5.5, Claude Sonnet 5.5, and Claude Fable 5.1 are now legacy models: they stay available through `llm-claude-opus55`, `llm-claude-sonnet55`, `llm-claude-fable51` and their explicit aliases. When an existing Claude agent is first offered Opus 5.6, a previous Opus 5.5 (or Opus 5) default moves to 5.6. An agent without catalog history keeps its saved model selection. To stay on Opus 5.5, select it as the agent default; subsequent restarts preserve that choice.

**Before using Opus 5.6:** For both Claude and Pi's Anthropic provider, [Anthropic requires 30-day data retention](https://platform.claude.com/docs/en/models/opus-5-6/migration-guide) unless it confirms your organization qualifies to use Opus 5.6 with zero data retention (ZDR). Using the explicit model ID does not change this requirement.

| Model | Label | Context |
|-------|-------|---------|
| Claude Opus 5.6 | `llm-claude-opus56` | 1M |
| Claude Fable 5.2 | `llm-claude-fable52` | 1M |
| Claude Sonnet 5.6 | `llm-claude-sonnet56` | 1M |
| Claude Haiku 5.5 | `llm-claude-haiku55` | 1M |
| Claude Opus 5.5 | `llm-claude-opus55` | 1M |
| Claude Sonnet 5.5 | `llm-claude-sonnet55` | 1M |
| Claude Fable 5.1 | `llm-claude-fable51` | 1M |
| Claude Fable 5 | `llm-claude-fable5` | 1M |
| Claude Opus 5 | `llm-claude-opus5` | 1M |
| Claude Sonnet 5 | `llm-claude-sonnet5` | 1M |
| Claude Opus 4.8 | `llm-claude-opus48` | 1M |
| Claude Opus 4.7 | `llm-claude-opus47` | 1M |
| Claude Opus 4.6 | `llm-claude-opus46` | 1M |
| Claude Sonnet 4.6 | `llm-claude-sonnet46` | 1M |
| Claude Opus 4.5 (deprecated) | `llm-claude-opus45` | 200K |
| Claude Haiku 4.5 | `llm-claude-haiku45` | 200K |

Some models require a minimum agent CLI version (for example, Fable 5.2 requires Claude Code ≥ 2.1.321); ProPR records this in the catalog and the agent image is kept current. Claude Opus 5.6 and Sonnet 5.6 require Claude Code ≥ 2.1.354. ProPR bundles 2.1.357, passes the explicit model IDs, and offers these models to existing accounts once their configured CLI supports them. Reviews use 1M when the active local image is verified to support 5.6; unknown images, remote runners, mutable tags such as `propr/agent:latest`, and `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` use a conservative 200K budget. If a synthetic reviewer fails over, ProPR refits the review to the next member and reports omissions from the prompt that member received. A known-incompatible CLI refuses an explicit 5.6 request rather than running a different model. A model missing from a CLI's bundled model catalog is still added once that CLI runs it, with `minAgentVersion` set to the version verified to run it.

Anthropic retired Claude Sonnet 4.5 on 2026-11-30, and it is no longer offered for new selections. Claude runs launched with a saved Sonnet 4.5 selection, alias or `llm-claude-sonnet45` label use Claude Sonnet 5.5.

Anthropic retires Claude Opus 4.5 on 2027-01-22. Until then it runs as selected; from that date, Claude runs launched with a saved Opus 4.5 selection, alias or `llm-claude-opus45` label use Claude Opus 5.5.

## Codex Models

{/* GPT-6.1 Sol capability/cost wording verified 2026-10-01: https://developers.openai.com/api/docs/models/gpt-6.1-sol */}
{/* GPT-6.1 Terra wording and pricing verified 2026-11-12: https://developers.openai.com/api/docs/models/gpt-6.1-terra */}
{/* GPT-6.2 Astra/Sol run on Codex 0.169.0 with a ChatGPT sign-in (checked 2026-11-17) and are in the Codex 0.170.0 bundled catalog (checked 2026-11-18); pricing from OpenRouter openai/gpt-6.2-astra and openai/gpt-6.2-sol, checked 2026-11-17. */}
{/* GPT-6.3 Astra is in the Codex 0.177.3 bundled catalog with minimal_client_version 0.177.0 and a 272K default context_window (checked 2026-12-12); pricing from OpenRouter openai/gpt-6.3-astra, checked 2026-12-12. */}
GPT-6.3 Astra is the recommended default for the most demanding implementation, research, and security work, and the target of the `astra` alias and the `llm-codex-astra` label. It costs the same as GPT-6.2 Astra and offers the same reasoning levels in ProPR, `low` to `ultra`; Codex's new `persistent` level is not offered. GPT-6.2 Sol is the recommended Sol: near-Astra capability at a lower cost. GPT-6.1 Terra is a fast, efficient option at half of Sol's price, and GPT-6 Luna is the fastest and lowest-cost GPT-6 option. GPT-6.2 Astra, GPT-6 Astra and GPT-6.1 Sol are now legacy models: they stay available through `llm-codex-gpt62-astra`, `llm-codex-gpt6-astra` and `llm-codex-gpt61-sol` and their explicit aliases, and saved selections of them are kept. GPT-6 Sol remains available for existing workflows. GPT-6.3 Astra requires Codex CLI >= 0.177.0, GPT-6.2 Astra and GPT-6.2 Sol require >= 0.169.0, GPT-6.1 Sol requires >= 0.153.0, GPT-6 Sol and GPT-6 Luna require >= 0.155.0, and GPT-6.1 Terra requires >= 0.165.0. The bundled Codex CLI is pinned to 0.178.0. From Codex 0.176.0 approval requests go to the user by default; ProPR runs Codex with `--dangerously-bypass-approvals-and-sandbox`, which 0.178.0 still accepts, so runs are unchanged.

| Model | Label | Context |
|-------|-------|---------|
| GPT-6.3 Astra | `llm-codex-astra` | 1.05M |
| GPT-6.2 Sol | `llm-codex-gpt62-sol` | 1.05M |
| GPT-6.1 Terra | `llm-codex-gpt61-terra` | 1.05M |
| GPT-6 Luna | `llm-codex-gpt6-luna` | 1.05M |
| GPT-6.2 Astra | `llm-codex-gpt62-astra` | 1.05M |
| GPT-6 Astra | `llm-codex-gpt6-astra` | 1.05M |
| GPT-6.1 Sol | `llm-codex-gpt61-sol` | 1.05M |
| GPT-6 Sol | `llm-codex-gpt6-sol` | 1.05M |
| GPT-5.6 Sol | `llm-codex-gpt56-sol` | 1.05M |
| GPT-5.6 Terra | `llm-codex-gpt56-terra` | 1.05M |
| GPT-5.6 Luna | `llm-codex-gpt56-luna` | 1.05M |
| GPT-5.5 | `llm-codex-gpt55` | 1M |
| GPT-5.5 Pro | `llm-codex-gpt55-pro` | 1M |
| GPT-5.4 | `llm-codex-gpt54` | 1M |
| GPT-5.4 Pro | `llm-codex-gpt54-pro` | 1M |
| GPT-5.4 Mini | `llm-codex-gpt54-mini` | 400K |
| GPT-5.4 Nano | `llm-codex-gpt54-nano` | 400K |
| GPT-5.3 Codex | `llm-codex-gpt53-codex` | 400K |
| GPT-5.3 Codex Spark | `llm-codex-spark` | 400K |
| GPT-5.2 | `llm-codex-gpt52` | 400K |
| GPT-5 Mini | `llm-codex-gpt5-mini` | 400K |
| GPT-5 Nano | `llm-codex-gpt5-nano` | 400K |

## Antigravity Models

Antigravity is a multi-model CLI: one container and credential mount expose several backing models. All entries have a 1M context window.

| Model | Label |
|-------|-------|
| Gemini 4 Hydrogen | `llm-antigravity-hydrogen` |
| Gemini 4 Neon | `llm-antigravity-neon` |
| Gemini 4 Carbon | `llm-antigravity-carbon` |
| Gemini Helium | `llm-antigravity-helium` |
| Claude Sonnet 5.5 | `llm-antigravity-sonnet55` |
| Claude Opus 5.5 | `llm-antigravity-opus55` |
| GPT-OSS 120B | `llm-antigravity-gpt-oss-120b` |

Each model has one catalog entry and base label. Select reasoning effort separately using a per-model override in AI Agents, an issue label such as `level-low`, `level-medium`, or `level-high`, or the system reasoning preference. Explicit run / label selections take precedence over per-model overrides; otherwise the closest supported effort to the system preference is used. Claude 5.5 and Gemini 4 Carbon support low, medium, and high; Gemini 4 Hydrogen, Gemini 4 Neon and Gemini Helium also support xhigh (`level-xhigh`); GPT-OSS always uses medium. A higher level than a model supports runs at the closest supported level below it.

Antigravity no longer offers Gemini 3.8 Flash (or the older 3.6 and 3.7 Flash), Gemini 4 Argon, or Gemini 3.1 Pro. On startup, ProPR migrates saved selections for these models to Gemini 4 Hydrogen, including an agent whose default model was one of them; new Antigravity agents default to Gemini 4 Hydrogen. Existing `llm-antigravity-flash38`, `llm-antigravity-argon` and Pro labels still work as compatibility aliases, and saved effort selections are preserved.

{/* Gemini 4 Hydrogen IDs from the agy 1.5.8 binary; pricing from OpenRouter google/gemini-4-hydrogen, checked 2026-11-13. agy login availability on Google AI Pro from the #3733 /model screenshot (Neon, Argon, Hydrogen). */}
Gemini 4 Hydrogen, the fast member of the Gemini 4 family, needs Antigravity CLI 1.5.8 or later. It is a new model and replaces none of the others; ProPR prices it at $1.50 per million input tokens and $7.50 per million output tokens. The 1.5.8 release notes list it for Gemini API key (`GEMINI_API_KEY`), Application Default Credentials and enterprise gateway sign-ins; `agy login` accounts on a Google AI Pro subscription also have it in the `/model` list, alongside Gemini 4 Neon and Argon, so it works with the sign-in set up above. If `agy models` on your account does not list `gemini-4-hydrogen-*`, remove Gemini 4 Hydrogen from the agent's models.

{/* Gemini 4 Neon IDs from the agy 1.5.12 binary; pricing from OpenRouter google/gemini-4-neon, checked 2026-11-19. */}
Gemini 4 Neon (`gemini-4-neon-low`, `-medium`, `-high` and `-xhigh`) needs Antigravity CLI 1.5.12 or later. It is a new model and replaces none of the others; ProPR prices it at $3 per million input tokens and $15 per million output tokens. The 1.5.12 release notes list it for Gemini API key (`GEMINI_API_KEY`) accounts and 1.5.13 adds Application Default Credentials (`AGY_ADC_AUTH`) and enterprise model gateways, and `agy login` accounts on a Google AI Pro subscription also have it in the `/model` list, so it works with the sign-in set up above.

{/* Gemini 4 Carbon IDs from the agy 1.5.8 and 1.5.12 binaries; pricing from OpenRouter google/gemini-4-carbon, checked 2026-11-19. */}
Gemini 4 Carbon (`gemini-4-carbon-low`, `-medium` and `-high`) needs Antigravity CLI 1.5.8 or later. It is a new model and replaces none of the others; ProPR prices it at $2 per million input tokens and $10 per million output tokens. With `agy login` it is available only on a Google AI Ultra subscription: a Google AI Pro account lists it in `/model` as unavailable. The 1.5.8 release notes also offer it to Gemini API key (`GEMINI_API_KEY`) and Application Default Credentials (`AGY_ADC_AUTH`) sign-ins. If your account is not on Ultra, remove Gemini 4 Carbon from the agent's models.

Gemini Helium needs Antigravity CLI 1.6.1 or later. [Antigravity documents](https://antigravity.google/docs/models/#gemini-helium) up to 512K tokens and four effort levels: Low, Medium, High (default), and Extra High. ProPR passes the selected level as `--model gemini-helium --effort <level>` and checks the runner's CLI version before starting the prompt. Gemini 4 Hydrogen stays the default for new ProPR Antigravity agents. ProPR estimates token cost using [Google's standard global API rates](https://cloud.google.com/model-garden/pricing): $1.50 per million input, $0.075 per million cached input, and $7.50 per million output tokens. These estimates are not Antigravity plan charges.

From Antigravity CLI 1.5.9, the agent has a `run_workflow` tool that runs a Python script to hand parts of a task to several subagents and combine their results. On large tasks this can use more tokens and take longer than a single agent working alone.

Antigravity CLI 1.5.10 waits longer before it gives up. When the model API asks it to wait before retrying, it now waits up to 4 minutes instead of ending the turn. It also waits up to 10 minutes, instead of 5, before it treats a silent high-effort response as stalled. ProPR's stall watchdog (`AGENT_STALL_TIMEOUT_MS`, default 10 minutes of silence) is not shorter than either wait, and `--print-timeout` follows the task timeout (`ANTIGRAVITY_TIMEOUT_MS`), so neither cuts these waits short. If XHigh runs are stopped as stalled, raise `AGENT_STALL_TIMEOUT_MS`. In 1.5.10 the `--sandbox` terminal sandbox that ProPR uses for repository inspection also blocks reading `~/.config` and `~/.git-credentials`. Repository inspection runs without git credentials, so this changes nothing for ProPR.

The bundled Antigravity CLI is 1.6.7. Without credentials, `-p` and `--input-format stream-json` exit immediately with sign-in instructions. The CLI treats unsupported locations as non-retryable even if a response has started streaming. In local `accept-edits` and `auto` sessions it recognizes writes inside a workspace opened through a symlink. Protected paths and explicit `ask` rules still apply.

Its 62 built-in model IDs are unchanged from 1.6.6 and include Gemini Helium (`gemini-helium-low`, `-medium`, `-high` and `-xhigh`); in 1.6.1 Helium came only from the signed-in account's model list. That list names the Gemini element models without the generation ("Gemini Neon (High)"), while the names built into the binary keep it ("Gemini 4 Neon (High)"). ProPR identifies Hydrogen, Neon, Carbon and Helium runs under either name. In 1.6.2, print mode (`-p`) no longer hangs, `--print-timeout` also applies to slash commands such as the `/goal` launch, `--model` is no longer overridden by a model in `--settings`, an edit with no replacement text is rejected, and up to 16 tool calls run in parallel. From 1.6.2 a saved `allow` rule no longer overrides an `ask` rule for the same target. The permissions ProPR writes for repository inspection contain no `ask` rules, and tasks run with `--dangerously-skip-permissions`; an `ask` rule in your own `antigravity-cli/settings.json` still applies to tasks, and headless runs soft-deny such a tool call rather than wait. From 1.6, `read_file` output, including the tool output in `--output-format stream-json`, no longer starts each line with a line number. ProPR shows tool output as the CLI reports it and does not read those numbers, so task logs show file contents without them and nothing else changes. 1.6 also adds a shared local CLI server (`agy server`, `--server`, `--no-server`) and an Agent View (`agy agentview`); ProPR's headless `-p` runs pass none of these. 1.5.32 added support for organization-managed controls in `admin_settings.json` and tightens checks on broad permission grants. From 1.5.31, when `--model` picks a model family other than the account's default, the CLI uses that family's server-configured default effort instead of `medium`. ProPR passes `--effort` for Helium; other Antigravity catalog models continue to use agy's own default effort. From 1.5.30 a saved command-prefix permission no longer covers a command that sets `PATH`, `HOME`, `LD_*`, `NODE_OPTIONS`, `GIT_*` or similar variables: such a command needs an exact match. ProPR saves no command permissions (tasks run with `--dangerously-skip-permissions`, and repository inspection denies all commands and allows only its MCP server), so its runs are unchanged. From 1.5.30 a `PreToolUse` hook that returns `{}` allows the call. Sessions signed in with Application Default Credentials (`AGY_ADC_AUTH`) now fetch their model list from Google Cloud at startup. ProPR's Antigravity model list is its own and does not come from that fetch, and an `AGY_ADC_AUTH` agent still needs no file token. The fetch goes to Google Cloud API hosts (such as `aiplatform.googleapis.com`) that are not in the Antigravity network defaults, so if ADC runs fail on restricted networking, add those hosts to the network allowlist. From 1.5.28 a resumed conversation whose model was removed from the catalog falls back to an available default model instead of failing, a non-retryable quota-exceeded response fails at once instead of being retried as a rate limit, `agy login --status` reports whether the CLI is signed in (exit code 0 or 1), `/codesearch` is removed, and the CLI caps its own `GOMAXPROCS` at 4 without changing the value shell commands inherit. From 1.5.25 a user or workspace `PreToolUse` hook in `hooks.json` that fails to run no longer blocks the tool call, and from 1.5.27 a hook that answers `ask` or `deny` for a tool without static permission resources is denied in headless `-p` runs instead of being allowed. ProPR adds no hooks of its own, so this, like the 1.5.30 change for hooks that return `{}`, only affects tasks in repositories or accounts that define such hooks. Gemini 4 Neon was first added to the model list in 1.5.12. From 1.5.11, with a Gemini API key (`GEMINI_API_KEY`), which has no account quota, `/usage`, `/quota` and `/credits` explain that and point to the key's usage in AI Studio, and in `-p` runs they exit with code 2. ProPR's own prompts do not use these commands. From 1.5.12 the CLI retries a request automatically after a brief connection problem, such as a reset connection or a response that broke off partway through, instead of ending the turn with an error. Before 1.5.13, a `--output-format stream-json` run that succeeded after such a retry still reported result status `ERROR` with the failed attempt's error, so ProPR could count a recovered goal step as failed; 1.5.13 reports `SUCCESS`. 1.5.13 also runs independent searches, reads and edits together, so tasks take fewer turns, and no longer starts a swarm unless you type `/swarm`. The `-p` and `--print-timeout` options and exit codes ProPR relies on are unchanged.

:::note[Gemini Enterprise review policy]
ProPR runs Antigravity tasks with `--dangerously-skip-permissions` and repository inspection with `--sandbox`, so the Auto Agent Mode that Antigravity CLI 1.5.7 made the default for headless runs does not change how ProPR runs approve actions. From Antigravity CLI 1.5.2, when a Gemini Enterprise admin requires review of agent actions, that flag no longer approves actions outside the workspace in headless runs: the CLI denies them. Work inside the task's worktree is unaffected, but a step that needs a path outside it fails instead of running. Ask the admin to relax the review requirement for the account ProPR uses if tasks need such actions.
:::

## OpenCode Models

Built-in free models:

| Model | Label | Context |
|-------|-------|---------|
| Big Pickle | `llm-opencode-big-pickle` | 200K |
| DeepSeek V4.1 Flash Free | `llm-opencode-deepseek-v41-flash-free` | 200K |
| Flint 1.1 Free | `llm-opencode-flint11-free` | 262K |
| Hy4 Flash Free | `llm-opencode-hy4-flash-free` | 1M |
| Iceman Free | `llm-opencode-iceman-free` | 262K |
| MiMo V2.6 Flash Free | `llm-opencode-mimo-v26-flash-free` | 200K |
| Nemotron 3.5 Lightning Free | `llm-opencode-nemotron35-lightning-free` | 262K |
| Nemotron 3.5 Super VL Free | `llm-opencode-nemotron35-super-vl-free` | 1M |

OpenCode rotates its free models on its servers, and a retired one fails with "Model not found". When ProPR starts, it removes retired free models from OpenCode agents and moves a retired default to the model that replaced it. Saved selections, aliases and labels for a retired model also run on its replacement: Ling 3.0 Flash Fin Free and GLM 5.3 Flash Free on DeepSeek V4.1 Flash Free, MiMo V2.5 Free on MiMo V2.6 Flash Free, Nemotron 3 Ultra Free on Nemotron 3.5 Super VL Free, Muse Spark 1.2/1.3 Contributor Free, Beam Free and LongCat 2.5 Free on Big Pickle, and Flint 40B Free on Flint 1.1 Free.

OpenCode resolves its free models against the models.dev catalog. Each ProPR run starts OpenCode with a fresh database, which knows only the catalog built into the CLI, so before running an OpenCode Zen model ProPR lists the models once to fetch the current catalog (at most `OPENCODE_CATALOG_REFRESH_TIMEOUT` seconds, default 30). This lets OpenCode 2.5.1 run Flint 1.1 Free, which is newer than the CLI. If models.dev cannot be reached, the run uses the built-in catalog. From OpenCode 2.5.1, Claude plan limits come back as quota errors with their reset time instead of being retried.

The agent image bundles OpenCode 2.7.0. OpenCode can also use any provider/model authenticated through its direct-login dialog or on the host. Editing a saved OpenCode agent checks its model catalog. When local Docker is unavailable, ProPR checks on the agent’s configured Sprites or Fly Machines runtime using its saved file-based login in an isolated sandbox, with no credential write-back. Native OpenCode database stores are not uploaded or replaced by legacy credentials for remote discovery; use a Docker-backed instance to discover models from those stores. The built-in catalog remains available if discovery is unavailable.

You can also run `opencode models` after a host `opencode auth login`, then register the IDs with ProPR's `opencode-` prefix (for example `opencode-openai/gpt-5.5`). Dynamic OpenCode labels use a `~` separator — `llm-<agent-alias>~<propr-opencode-model-id>`, for example `llm-opencode~opencode-openai/gpt-5.5`. The `~` format is a stable public contract: the labels persist on GitHub issues and are resolved for routing at execution time.

For an existing host account, install the CLI, run `opencode auth login`, and use `~/.config/opencode` as the agent config path. OpenCode 2 stores provider credentials in the database under `~/.local/share/opencode`, which the worker mounts into agent containers when `HOST_OPENCODE_DATA_DIR` is set (or inferred from the default config path). A direct-login account instead keeps both directories inside its own managed agent root. See [OpenCode in the Agent Runtime Reference](../architecture/agent-runtime.md#opencode) for the full host setup and the auth-data fallback options.

## Mistral Vibe Models

| Model | Label | Context |
|-------|-------|---------|
| Mistral Medium 3.5 | `llm-vibe-mistral` | 256K |
| GLM 5.4 | `llm-vibe-glm` | 1M |
| GLM 5.3 (legacy) | `llm-vibe-glm53` | 1M |

The `glm` alias selects GLM 5.4. Use `glm53` to stay on GLM 5.3. Saved GLM 5.2 selections and existing `llm-vibe-glm52` labels run on GLM 5.3.

Vibe uses CLI 3.2.10. ProPR sets `VIBE_HEADLESS_KEEP_PROCESSES=false` so successful headless runs clean up background processes. From 3.2.5, Vibe may ask some API-key holders to move to a Mistral account sign-in when they start it. Vibe's source shows that prompt only when OIDC is enabled, and ProPR sets `VIBE_CLI_OIDC_ENABLED=0`, so ProPR runs shouldn't see it. This hasn't been confirmed with a signed-in headless run yet. Vibe 3.2 signs in with OIDC by default; ProPR sets `VIBE_CLI_OIDC_ENABLED=0` for its runs so stored `MISTRAL_API_KEY` credentials keep working. Vibe 3.2.3 adds a built-in `web_search` tool that runs without asking; ProPR turns it off by setting `VIBE_DISABLED_TOOLS=["web_search"]`, which Vibe adds to any `disabled_tools` in your `config.toml`. To use it, set `VIBE_DISABLED_TOOLS` in the agent's environment variables, for example to `[]`; your value then replaces ProPR's. From 3.2, commands the agent runs no longer get `CI=true` from Vibe. Vibe 3.2 no longer builds in Mistral Medium 3.5: it runs only when Mistral's model catalog lists it for your plan, and otherwise Vibe warns and runs Mistral Large 4. GLM runs through Mistral with the same `MISTRAL_API_KEY` or Vibe credentials; no separate Z.ai account is needed. Select GLM 5.4 or GLM 5.3 in **AI Agents**, per-task model controls, or the CLI. Mistral Medium remains the default. Existing agents gain these choices on load; custom/local models, credentials, explicit CLI pins, and supported defaults are preserved. Retired hosted Devstral defaults move to Mistral Medium. Use the default CLI version for the verified GLM integration.

## Choosing Models per Phase

Planning, implementation, review, and follow-ups can each use a different agent or model:

- Defaults per agent are configured in the Web UI (**AI Agents**) or `propr agent add -d <model>`.
- Planner models are settings keys: `planner_context_model`, `planner_generation_model`, and `analysis_model_fast` (see `propr setting get`).
- Reviews use the configured `pr_review_model` unless a model is named in the `/review` command.
- Per-task overrides: issue labels, `propr issue implement -a <agent> -m <model>`, `/switch`, and `/use`.

## Next steps

- [ProPR CLI](/docs/features/propr-cli)
- [Issue To Pull Request Walkthrough](/docs/tutorials/end-to-end-workflow)
