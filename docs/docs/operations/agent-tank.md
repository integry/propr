---
sidebar_label: "Agent Tank Usage Tracking"
title: "Track coding agent usage limits with Agent Tank"
description: "Enable Agent Tank to show live provider capacity and record per-call usage deltas alongside ProPR LLM log entries."
---
# Agent Tank Usage Tracking

[Agent Tank](https://agenttank.io) monitors the usage limits of your AI coding agent CLIs. ProPR integrates with it to show live provider capacity in the Web UI and to record per-call usage deltas alongside every LLM log entry.

Agent Tank is open source ([github.com/integry/agent-tank](https://github.com/integry/agent-tank)) and never sends usage data to any remote service. With a Docker daemon it runs entirely on your own machine; on an instance without one (Sprites, Fly Machines), each refresh sends private copies of the agents' credential files to a short-lived Sprite or Fly Machine in your own Sprites or Fly account (see [Bundled Mode Without Docker](#bundled-mode-without-docker-sprites-fly-machines)). The integration is **off by default**; if you never turn it on, ProPR works exactly the same, you just don't get the capacity bars.

This page covers what Agent Tank tracks, the three integration modes, and what you see once it is enabled.

## What Agent Tank Tracks

Agent Tank is for **subscription-based** coding agents whose CLI exposes session or rate-limit information — for example Claude Code Pro/Max, Antigravity CLI on a supported plan, and ChatGPT Codex. It reads the limits the CLI already reports.

It is **not** an API-spend tracker. For pay-as-you-go API key billing or per-request cost, use the provider's own billing dashboard, or ProPR's [LLM Log](./metrics.md), which records cost per call.

| Provider | How Agent Tank reads it | Metrics surfaced in ProPR |
|---|---|---|
| Claude (`claude`) | Runs the CLI's `/usage` command, or the Anthropic OAuth usage API in `--claude-api` mode | Current session, weekly (all models), and per-model weekly windows (Sonnet/Opus/Haiku) |
| Codex (`codex`) | JSON-RPC `account/rateLimits/read`, falling back to `/status` | 5-hour session limit and weekly limit |
| [Grok Build](../features/agents-and-models.md#grok-build) (`grok`) | Grok billing proxy or `grok usage --json` with the selected subscription | Weekly and monthly percentages when reported, with reset times when available. Not API key usage. |
| Antigravity (`agy`) | Runs the CLI's `/usage` command | Per-model and per-pool quota availability and reset windows |

The bundled Agent Tank also reads OpenCode Go subscription usage for accounts with Go credentials. It does not report usage for other OpenCode plans or Vibe.

### How It Gets The Data

Agent Tank queries the provider through its CLI or usage API, using the configured account. In bundled mode without a Docker daemon, the probe runs on a Sprite or Fly Machine in your own account and copies of the credential files go to it (see [Bundled Mode Without Docker](#bundled-mode-without-docker-sprites-fly-machines)). Specifically, it does **not**:

- scrape provider websites
- read browser cookies or depend on a logged-in browser session
- MITM or inspect network traffic
- send usage data to any remote service
- rely on log-file heuristics

This matters for ProPR: the usage numbers in the sidebar come from the provider's own usage report, the same one you would see if you ran the CLI yourself; no estimation is involved. For Grok, the bundled Agent Tank uses the billing proxy with an xAI login and the CLI for a unified session. With both credentials, a proxy authorization failure (HTTP 401 or 403) can fall back to the CLI. For Claude, ProPR runs Agent Tank in its Claude API mode (`claudeApi`, the config form of `--claude-api`), which reads the Anthropic OAuth usage API with the account's own token instead of driving `/usage` in a pseudo-terminal (see [Bundled Mode](#bundled-mode-recommended)).

## The Three Integration Modes

The integration is a single setting with three states. Choose it in **Settings → LLM Usage Tracking**, with `propr tank`, or bootstrap it with `AGENT_TANK_MODE` on first boot.

| Mode | What it does | When to use it |
|---|---|---|
| `disabled` | **Default.** Nothing is contacted or started. No usage tracking at all. | You don't want capacity bars. |
| `bundled` | ProPR runs the Agent Tank CLI **inside the `propr/agent` image** on demand, against your configured agent credentials. | Almost everyone. No host install, no daemon, no networking. |
| `external` | ProPR talks HTTP to an Agent Tank daemon **you** run yourself. | You already run Agent Tank, want its web dashboard, or want to track credentials ProPR doesn't manage. |

Upgrades are transparent: an installation that had the integration enabled before bundled mode existed loads as `external` with exactly the URL it had, and a disabled one stays disabled.

### Bundled Mode (Recommended)

The `propr/agent` image already contains `claude`, `codex`, `grok` and `agy`, and ProPR already knows where each configured agent's credentials live. Bundled mode uses both: for each configured account refresh it starts a short-lived container from the agent image, mounts only that account's credential directory **read-only** at the path that agent's runtime uses, and runs `agent-tank --once --json`.

That means:

- **Nothing to install.** No `npm install -g agent-tank`, no daemon to keep alive, no second copy of the agent CLIs.
- **No networking.** There is no HTTP endpoint and therefore no `localhost` vs `host.docker.internal` mistake to make.
- **Same credentials as your runs.** Bundled Agent Tank inspects exactly the directories the agents themselves use, so the numbers describe the accounts doing the work. The mounts are read-only, so a usage probe can never modify or corrupt them.
- **Private provider state.** Claude, Codex and Grok receive only a copy of their authentication file in a private, writable container directory. Codex can initialize its SQLite state there. Claude is read through Agent Tank's Claude API mode (`claudeApi: true` in the generated config, the `--claude-api` flag): the Anthropic OAuth usage API, called with the copied token, because in a disposable container the Claude CLI's `/usage` in a pseudo-terminal times out or returns no windows. Codex and Antigravity are still read through their CLIs. Host sessions, databases, plugins, and MCP configuration are not copied. Antigravity receives a copy of its token and its onboarding state (`antigravity-cli/cache/onboarding.json`). If the store has no onboarding state, as after a login through ProPR, the copy gets a minimal one marking onboarding complete. Otherwise agy would open its first-run wizard instead of its prompt. Runtime state and credential copies disappear when the refresh container is removed.
- **A cached snapshot, not a live daemon.** Starting a container and driving `/usage` through a pseudo-terminal takes time, so ProPR caches the result and refreshes out of band. Per-call tracking reuses a fresh baseline or starts a refresh alongside the model call on a cold worker. After the call it awaits a new refresh, bounded by `AGENT_TANK_BUNDLED_TIMEOUT_MS`. Reading usage (the sidebar, `/api/config/agent-tank/usage` and `/status`) never waits for a probe: it answers from the cache, or from the last measurement marked stale once the cache has expired, and starts the refresh in the background. Open sidebars receive the new numbers over the socket when it finishes. Only the sidebar's refresh button (`POST /api/config/agent-tank/refresh`) waits for a fresh run.

Enable it with:

```bash
propr tank bundled
```

Bundled usage tracking needs to verify the same subscription login the probe uses. If a custom Docker mount is visible only to the daemon, or the probe's login file is unreadable, the row shows **Account unverified** and withholds previous numbers. Coding runs and sign-in still work independently. For a containerized ProPR backend, use the standard same-path bind mounts or a ProPR-managed login to make the actual store visible to both the backend and the probe. An unrelated task API key cannot verify a subscription login. Bundled Docker refreshes also verify the exact login input inside the probe before using its private copy. If the Docker host's bind changed behind the backend's mount, a refresh withholds the earlier reading instead of attributing the new login's quota to it.

A confirmed account switch clears previous numbers and history from the account's views. A failed quota probe can keep a marked stale reading for the same verified login, but does not advance its measurement time. An external Agent Tank daemon manages its own logins; ProPR can ask it to refresh, but a cached response is not a confirmation that this request completed.

#### Bundled Mode Without Docker (Sprites, Fly Machines)

An instance launched on Fly has no Docker daemon (the app image carries the `docker` CLI only). There, bundled mode runs the same `agent-tank --once --json` on the agent runtime your agents use instead of in a local container:

- **Sprites:** on the temporary login Sprite, which the task pool never counts — with the Free Plan's 3 Sprites, tasks keep their 2 and the probe takes the one reserved for logins. Sprite provisioning installs the pinned Agent Tank next to the agent CLIs.
- **Fly Machines:** in a short-lived Machine from `PROPR_FLY_IMAGE`, only while another Machine stays free under `PROPR_FLY_MACHINES_MAX`, so a probe never takes the slot a queued run needs. If ProPR never comes back to destroy it (a crash, or a deploy during a probe), the Machine stops by itself a minute after `AGENT_TANK_REMOTE_TIMEOUT_MS`. Sooner than that, a restarted ProPR destroys it, at startup and before the next login or probe, once the process that started it has stopped renewing its lease in Redis (about a minute), or at once when its deadline has passed.

Only the files Agent Tank reads (Claude's `.credentials.json` and the account fields of `.claude.json`, Codex's and Grok's `auth.json` files, Antigravity's token and onboarding state, written the same way as on the Docker path) are copied from the managed credential store on the volume, as private files of the agent user; the Sprite or Machine is destroyed as soon as the output is read. An expired Claude token is refreshed in-process against that store first, so the rotated token is saved on the volume rather than lost with the sandbox. The probe runs Agent Tank with the same config and environment as the Docker container: Claude is read in Agent Tank's Claude API mode (`claudeApi`, the OAuth usage API), Codex and Antigravity are read through their CLIs, Antigravity’s self-update is turned off, and every copied file is readable only by the agent user (mode `0600`).

To keep costs bounded, the cache, refresh cadence and coalescing of concurrent refreshes stay the same as on Docker. A deployment can additionally set `AGENT_TANK_REMOTE_MIN_INTERVAL_MS` so each runtime starts at most one probe per interval (off by default; the Settings refresh button is not held back). A probe that finds no free capacity is skipped, not queued, and nothing starts while the instance drains for an idle stop. A `--legacy-docker` Fly deploy runs dockerd in its Machine and keeps using the Docker path.

A skipped, still-running or failed probe never empties the sidebar. Each account's last successful measurement stays on display for up to a day (`AGENT_TANK_LAST_KNOWN_MAX_AGE_MS`), greyed and marked "as of 12m ago", with the probe's reason on hover. Configured-account measurements are kept in the shared SQLite database, so a restarted control plane or worker can use them without waiting for a sidebar or a new probe. Before the first measurement, the Usage block says what it waits for (for example a free Fly Machine). Capacity decisions never use these kept measurements: they expire after the polling cadence as before.

When neither a Docker daemon nor a Sprites / Fly Machines runtime is available, detection does not offer bundled mode, and Settings and `propr doctor` show why instead of a silent `bundled_run_failed`.

If two enabled agents use the same provider, each configured alias is probed separately with its own credential source. External daemons must serve a matching account ID at `/status/<alias>`. A provider-wide result is never substituted for a secondary alias.

### Account measurements and admission

The API, history recorder, pool router and unattended cost gate use the same normalized windows from the same account. Each window carries its provider-reported percentage, model scope (if any), measurement time and absolute reset time when supplied. A model-specific limit does not stand in for the whole account. Changing the credential path, runtime, daemon or configured account identity for an alias invalidates its old measurements. A credential replaced in-place outside ProPR without changing its configuration is not detected from the path alone; explicitly refresh before relying on its new reading.

For API and worker processes to share measurements, give them the same runtime configuration and, in bundled mode, the same resolved credential paths. After upgrading, bundled account charts start with the first account-scoped measurement. Older provider-only history cannot be safely attributed to an alias.

Both full and minimal deployments coordinate refreshes using short, renewable SQLite leases. A cold worker can request its own measurement. Other workers join an in-flight probe for that account; at most two account probes run concurrently across the deployment. A crashed owner ages out, a late result cannot overwrite a successor, and a failed refresh backs off for 15 seconds. The provider's timestamp is authoritative: reading a cached response never makes it newer.

| Consumer | How it uses the observation |
|---|---|
| Sidebar and history | A failed probe is explicitly marked. The last measurement may remain visible for up to a day; a missed measurement is not a new data point or zero usage. |
| Capped synthetic routing | Needs a fresh account-wide window for its configured cap (five minutes). Missing, stale or failed telemetry is not a quota reading. An uncapped entry does not start a probe. |
| Unattended agent cost gate | Uses a cached measurement up to an hour old, even if a subsequent refresh failed. It never starts a probe. Unknown usage does not block a run. |
| Per-task usage deltas | Requires two comparable measurements for the same configured account, approximately bracketing the call; a changed account or elapsed quota window is not subtracted. |

The queue preflight waits up to two seconds for usage before it can defer a job. A probe that has already started keeps running. During execution, including failover, the router can wait for a free probe slot and the measurement within a single transport timeout (`AGENT_TANK_BUNDLED_TIMEOUT_MS`, default 120 seconds, or 25 seconds for an external daemon). Timing out never makes stale data eligible.

A subscription cap is an admission threshold, not a reservation of future spend. Concurrent admitted calls may consume quota before the next measurement. Runner capacity is tracked separately: an available runner does not imply available provider quota, and refreshes do not reserve runner slots for tasks.

### External Mode

Use this when you run Agent Tank yourself. Install and start it on the host that runs your agent CLIs:

```bash
npm install -g agent-tank   # or run it directly with: npx agent-tank
agent-tank                  # auto-discovers installed CLIs, serves dashboard + API
```

By default it serves the dashboard and HTTP API at `http://127.0.0.1:3456` and, when Docker is available, also binds the Docker bridge gateway addresses so containers on the same host can reach it (see [Networking](#networking-propr-to-an-external-agent-tank) below). Building it compiles the native `node-pty` module, so the host needs Node.js 18+, Python 3.8+, and C/C++ build tools — see the [Agent Tank README](https://github.com/integry/agent-tank#installation-notes) if the build fails.

You need at least one supported CLI installed, authenticated, and on the `PATH` **of the host running Agent Tank**. In a normal ProPR install those CLIs live inside `propr/agent` rather than on the host, which is the friction bundled mode removes.

Common flags:

```bash
agent-tank --claude --codex     # monitor only specific agents
agent-tank --port 8080          # custom port
agent-tank --background         # detach and keep running after the terminal closes
agent-tank --no-docker          # bind localhost only (skip Docker bridge binding)
agent-tank --claude-api         # use the Anthropic OAuth usage API for Claude (faster refresh)
```

Then point ProPR at it:

```bash
propr tank external --url http://host.docker.internal:3456
```

#### Networking: ProPR To An External Agent Tank

ProPR's shipped default URL is `http://0.0.0.0:3456`; the `propr tank` CLI client defaults to `http://127.0.0.1:3456`. The default only reaches Agent Tank when the ProPR backend runs directly on the host (a source checkout running `npm run daemon`/`npm run worker`). In the standard install the backend runs in Docker, where `0.0.0.0` and `localhost` resolve to the container itself — set the URL to `http://host.docker.internal:3456` there, which is exactly what the detection banner offers to do for you.

Change the URL in two situations:

- **Agent Tank runs on another host.** Point the setting at that host's address, and start Agent Tank with `--host 0.0.0.0` so it listens beyond localhost.
- **ProPR reaches Agent Tank across a Docker network.** From inside a container, `localhost` refers to the container itself. Use `http://host.docker.internal:3456` to reach an Agent Tank on the container's host — this is the URL the detection banner probes — or the service name when Agent Tank runs as a service on the same Docker network.

Agent Tank's own bind addresses support the container case: by default it listens on `127.0.0.1` plus, when Docker is available, the **private** Docker bridge gateway addresses, so same-host containers can reach it without it being exposed on a public interface. `--no-docker` restricts it to localhost, which Docker containers cannot reach.

This whole section is why bundled mode exists — none of it applies there.

## Choosing The Mode

There are three ways to set it. All write the same backend setting.

**Detection banner (easiest).** While tracking is off, the dashboard shows a dismissible banner offering to turn it on in one click. If a daemon is already answering at `http://host.docker.internal:3456` the banner offers `external` pointed at it; otherwise it offers `bundled`, as long as at least one enabled Claude, Codex, or Antigravity agent has a credential directory to inspect.

**Settings → LLM Usage Tracking.** Pick one of the three modes. The **Daemon URL** field only appears for `external`, because an external URL means nothing in the other two. The section shows a live status indicator so you can confirm the mode works before relying on it.

**CLI (`propr tank`).** Configure it on a running stack from the terminal:

```bash
propr tank                                          # show the current mode (plus URL, for external)
propr tank bundled                                  # run Agent Tank inside the agent image
propr tank external --url http://127.0.0.1:3456     # use your own daemon
propr tank off                                      # disable
```

`propr tank on` still works as a deprecated alias for `propr tank external` — that is what it has always meant — and prints a note saying so.

Because this is a backend setting rather than a stack container, `propr tank` talks to the running ProPR backend — start the stack first (`propr start`).

## Environment Variables

- `AGENT_TANK_MODE` — `disabled`, `bundled`, or `external`. Imported on startup when no Agent Tank configuration has been stored.
- `AGENT_TANK_URL` — initial service URL imported with the mode. Applies to `external` mode only.
- `AGENT_TANK_BUNDLED_TIMEOUT_MS` — how long a bundled refresh container may run before it is abandoned (default `120000`).
- `AGENT_TANK_BUNDLED_CACHE_TTL_MS` — how long a bundled snapshot stays fresh before the next refresh starts a container (default `60000`).
- `AGENT_TANK_REMOTE_MIN_INTERVAL_MS` — without Docker, an optional least time between two usage probes on a Sprite or Fly Machine per runtime (default `0`, off).
- `AGENT_TANK_LAST_KNOWN_MAX_AGE_MS` — how long the sidebar keeps showing an account's last successful bundled measurement, marked stale, while no new one arrives (default `86400000`, one day). Display only.
- `AGENT_TANK_REMOTE_TIMEOUT_MS` — how long a probe on a Sprite or Fly Machine may take, provisioning included, before it is abandoned (default `600000`).
- `ANALYSIS_AGENT_TANK_TIMEOUT_MS` — per-request timeout for the pre/post-call usage probes (kept short so tracking never slows a task).

## What You See Once Enabled

- **Sidebar usage bars.** A per-provider Usage section shows each provider's windows (Claude session/weekly, Codex 5-hour/weekly, Grok weekly/monthly, Antigravity per-model) as color-coded bars with reset countdowns, refreshed every 60 seconds, with a manual refresh button.
- **Usage history overlay.** Hover a metric row in the sidebar (tap it on a touch screen) to see how that metric moved over its last two periods: a 5-hour session shows the last 10 hours, a weekly limit the last 14 days. A dashed marker separates the previous period from the current one.
- **Usage chart in Analytics.** The Analytics page plots every provider's metrics on one 0–100% usage chart over the last 24 hours to 14 days, with toggles to show only some providers or metrics, and a table view of each series' latest, lowest and highest value.
- **Per-call usage deltas.** Around each agent run ProPR snapshots usage before and after the call, computes the delta per metric, and stores it next to the [LLM Log](./metrics.md) entry. The task detail context strip shows a compact session/weekly delta chip for the run.
- **Agents cost gate.** Before an unattended [agent](../features/agents.md#cost-control) run (scheduled, API, CLI or MCP trigger, or an `auto` acting step) starts, ProPR compares the agent provider's session and weekly usage with the instance's pause threshold (`agent_run_usage_pause_percent`, default 90%). Over the threshold, the run is deferred until the session window resets or skipped. The **Run now** button on the Agents page warns first when the provider is over the threshold. The gate only reads the snapshot Agent Tank already has (at most an hour old) and never starts a refresh or a bundled container.
- **Capacity in your metrics.** Provider capacity pressure becomes a first-class signal alongside cost and cycle time — see [Metrics](./metrics.md).

In bundled mode a baseline must be fresh when acquired near the start of the call; it does not expire while a long task runs. The post-call snapshot comes from a refresh started after the call finishes. A short call that finishes before its baseline is ready, a failed or timed-out refresh, or unchanged provider data produces no delta rather than a guessed measurement.

{/* SCREENSHOT PLACEHOLDER (P3 — needs a running Agent Tank instance; interim: the site's ui-agent-tank.png): Capture the sidebar Usage section with Agent Tank enabled, showing provider rows (for example Claude and Codex) with colored usage bars and percentages, and one provider expanded to show its session and weekly metrics. Requires a running Agent Tank instance configured in Settings. */}

### Where Usage History Comes From

ProPR records a point for every metric each time it reads Agent Tank (the sidebar, the 60-second usage watcher while anyone is connected, and the MCP usage tool), storing a changed value at once and an unchanged one at most every 10 minutes. It keeps 15 days, enough for two weekly periods. Bundled mode relies on this record alone, because its Agent Tank container is discarded after every run.

In external mode, ProPR prefers the daemon's own history when the daemon is Agent Tank 0.10 or newer with history enabled (`GET /history/:id` reports `store: "sqlite"`): the daemon keeps refreshing while no ProPR tab is open, so its history has fewer gaps. An older daemon, or one with `--no-history`, falls back to ProPR's record. Both use the same metric keys, so switching modes doesn't split a series.

ProPR reads both Agent Tank response formats: the 0.10 `{ "providers": [...] }` format and the 0.9.x map keyed by agent. An external daemon can be upgraded before or after ProPR. The bundled image ships Agent Tank 0.11.0.

## Best-Effort By Design

The integration never delays starting the model call. Returning its result may wait for the bounded post-call usage refresh. If Agent Tank is disabled, unreachable, slow, or — in bundled mode — the agent image is missing or the container fails:

- the pre/post-call usage probes are skipped or time out quietly,
- the LLM call runs and completes normally with no usage delta recorded, and
- in external mode, the sidebar Usage section hides itself. In bundled mode a failed, skipped or still-running probe does not hide it: each account's last measurement stays on display, marked stale with the reason (see [Bundled Mode Without Docker](#bundled-mode-without-docker-sprites-fly-machines)), and before the first measurement the Usage block says what it is waiting for.

So a missing Agent Tank degrades to "no current capacity bars," and the work itself completes normally. The Agents cost gate fails open the same way: without usage data, agent runs proceed as if capacity were available.

## Troubleshooting

- **Sidebar is empty in bundled mode.** Confirm the agent image is built and at least one enabled agent is authenticated. `docker run --rm propr/agent:latest agent-tank --version` proves the image ships the CLI; a task that runs successfully proves the credentials are mounted. From a source checkout, `scripts/verify-agent-tank-image.sh` proves the whole path end to end: it runs bundled mode against your own credentials (mounted read-only, no provider entrypoint) and fails unless every provider actually returns usage numbers.
- **"Bundled Agent Tank unavailable" right after selecting bundled.** The run worked but produced no usable usage, so there is nothing to monitor. Either it described no provider at all — bundled mode inspects enabled `claude`, `codex`, `grok`, `antigravity` and `opencode` agents, so an installation with only Vibe or with no OpenCode Go credentials can land here — or every provider it did describe returned an error (see `Timeout waiting for usage data` below). A provider key alone is not readiness: ProPR reports ready only once at least one provider's usage actually came back.
- **Sidebar is empty / "unreachable" in external mode.** Confirm Agent Tank is running (`http://127.0.0.1:3456` in a browser) and that the URL ProPR uses is reachable *from inside the container* — typically `http://host.docker.internal:3456`, since `localhost` there resolves to the container itself. Avoid `--no-docker` when ProPR runs in Docker. Bundled mode sidesteps all of this.
- **Claude shows "Login expired" in the Usage block.** The provider rejected the stored login of the Claude account the probe inspects (the first enabled one): the pre-probe token refresh was refused (HTTP 400/401), or a Claude run failed with "OAuth session expired and could not be refreshed". This happens when the refresh token was revoked, or rotated by a run whose write-back was lost. **Coding agents** shows the same agent as "Authentication expired", and runs on it post "Claude login on this instance expired; log in again in Coding agents". Log in again from Edit agent; the state clears as soon as the stored login changes, or once a later run or token refresh succeeds with that same login.
- **Grok usage is missing or stale.** Check that the selected agent has a [subscription login](../features/agents-and-models.md#grok-build), not just an API key. Renew an expired login and refresh. Use Agent Tank 0.11.0 or later for Grok support in an external installation.
- **No agents found by Agent Tank.** At least one supported CLI must be installed and authenticated. In bundled mode that means an enabled ProPR agent of that type whose credential directory exists on the Docker host; in external mode, a CLI on the `PATH` of the host running Agent Tank.
- **"This ProPR backend is too old to support bundled Agent Tank mode."** The UI or CLI is newer than the backend it is talking to. Upgrade the backend, or stay on external mode until you do — `disabled` and `external` keep working across that version gap.
- **`Timeout waiting for process to become ready` for Antigravity.** agy never reached its prompt. Agent Tank accepts the folder-trust prompt itself, but not the sign-in screen or agy's first-run wizard (colour scheme, then Terms of Service). Bundled mode marks onboarding complete in its private copy, so run `agy` once in a terminal with the same account to see which screen it stops on.
- **`Timeout waiting for usage data`.** Make sure the CLI works and is authenticated on its own (no pending trust/auth/update prompts). For Claude, try `--claude-api` in external mode.

For deeper operational context, see [Metrics](./metrics.md).
