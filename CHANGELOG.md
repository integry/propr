# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Earlier auto-merge branch updates (opt-in).** With `auto_merge.require_up_to_date`,
  `update_before_ci` lets the next eligible ordinary PR update before waiting for
  its old-head CI. The same turn and update limits apply; the updated head must
  pass all merge gates including its own CI.
- **Official plugins.** Administrators can install, configure and enable 12
  built-in plugins from the **Plugins** page: Slack, Discord, Microsoft Teams,
  outbound webhooks, Linear, Jira Cloud, Sentry, Notion, Cloudflare and Vercel
  preview deployments, and Hetzner Cloud and Fly Machines runner providers.
  The plugins support notifications, signed events, ticket hand-off and sync,
  linked Notion context, preview deployments and on-demand runner provisioning.
  Connections, repository mappings and permissions are configured per plugin;
  see the [official plugin catalog](docs/docs/plugins/catalog.md).
- **Start and follow up on work from Slack, Discord, Linear and Jira.** Slack
  app mentions and Discord thread commands can start work, and linked threads
  can request status or add instructions without a task ID. Linear and Jira
  tickets use the trigger label to start work and signed ticket comments to
  request status or follow up on linked work. Independent repository-scoped
  actor grants control each action; notification-only webhooks cannot receive
  commands, and ordinary chat does not authorize work. New tracker installs
  require listed actors for label-triggered intake; existing installs retain
  their previous project-editor policy until explicitly changed. See the
  [Slack](docs/docs/plugins/slack.md), [Discord](docs/docs/plugins/discord.md),
  [Linear](docs/docs/plugins/linear.md) and [Jira](docs/docs/plugins/jira.md)
  setup guides.
- **Dot agent (experimental).** Connect Dots as external coding agents through
  the separate, scoped MCP worker endpoint while ProPR retains Git and task
  orchestration. Name each separately authorized connection, optionally pin
  repositories to one or more Dots, or let eligible Dots take round-robin turns.
  An optional authenticated SMTP email wake nudges a compatible Dot to check
  the queue, without sending task details. Polling remains the fallback. See
  [Dot agent setup](docs/docs/features/dot-agent.md).
- **`/preview` on pull requests.** Request capture-only visual evidence for the
  accepted PR head without committing, pushing or deploying. Bare `/preview`
  uses the repository's configured formats; `/preview image` and `/preview video`
  select PNG or MP4 with optional guidance. Standalone capture requires visual
  previews enabled, a provisioned local Docker capture image and a repository
  recipe. See [visual previews](docs/docs/features/visual-previews.md#capture-an-existing-pr-without-changing-it).
- **Model catalog updates without a ProPR upgrade.** **Coding agents** reports
  whether the official model feed has a newer revision and when it last changed.
  Administrators can apply the update explicitly, then select new models per
  agent. Existing selections, credentials and images do not change; models that
  need a newer CLI still require an appropriate image or runner CLI update. See
  [updating the model list](docs/docs/features/agents-and-models.md#update-the-model-list).

- **Automatic provider account selection**: opt in per physical coding-agent provider to rotate new tasks across eligible accounts with the selected model. Verified applicable subscription quota informs rotation for Codex, Claude, Antigravity and Grok; missing quota, OpenCode, Vibe and Pi use round robin. Existing account pins and cross-agent synthetic pools are unchanged.

- **Claude Opus 5.6 and Claude Sonnet 5.6**: added to the Claude model catalog
  (`llm-claude-opus56`, `llm-claude-sonnet56`, 1M context). Opus 5.6 is now the
  default Claude model and the target of the plain `opus` alias; Sonnet 5.6 is
  the target of `sonnet`. Both keep the 5.5 prices ($4 / $20 and $2 / $10 per
  MTok). Claude Opus 5.5 and Claude Sonnet 5.5 move to legacy and stay
  selectable through `llm-claude-opus55`, `llm-claude-sonnet55` and their
  explicit aliases. Claude agents still defaulting to Opus 5.5 (or Opus 5) are
  migrated once when first offered 5.6. To stay on Opus 5.5, select it as the
  agent default; later restarts preserve that choice. With Claude or Pi's
  Anthropic provider, Opus 5.6 requires 30-day data retention unless Anthropic
  confirms your organization qualifies for zero data retention (ZDR).
  Both models require Claude Code 2.1.354 or later. ProPR bundles 2.1.357
  as a one-time exception to its stable-only policy (npm `latest`, not `stable`,
  at the time of the bump). Accounts with an older CLI pin keep their
  existing default until they upgrade; 5.5 remains selectable afterwards.
  Antigravity and OpenCode keep their 5.5 entries.
- **Pi Claude Opus 5.6 and Claude Sonnet 5.6**: added to the Pi catalog as
  `pi-anthropic/claude-opus-5-6` (`llm-pi-opus56`, `pi-opus56`) and
  `pi-anthropic/claude-sonnet-5-6` (`llm-pi-sonnet56`, `pi-sonnet56`), 1M
  context, for Pi 1.11.0 or later. Pi Claude Opus 5.5 and Sonnet 5.5 move to
  legacy and stay selectable through `llm-pi-opus55` and `llm-pi-sonnet55`.
- **Runners: agent runs on other machines.** A machine with Docker joins an
  instance with `propr runner join <url> --token <token> --no-connect && propr runner install`
  (a systemd unit on Linux, a launchd user agent on macOS). It dials out, so it
  works behind NAT with no inbound ports. Agents list runners in order of
  preference, and a run spills to the next runner after
  `PROPR_AGENT_RUNNER_SPILL_SECONDS` (default 60).
  - Runner output is spooled on disk and replayed in order after a dropped
    connection. A run that loses its runner past the grace window (3 minutes)
    is removed by the runner itself before its slot is reused.
  - Provider plugins (Hetzner Cloud servers, one-off Fly Machines) start
    machines on demand and destroy them when idle.
  - Each run's compute cost is priced at its runner's operator rate, the
    provider's price or `PROPR_COMPUTE_RATES`, and shows its source.
  - Runners are managed in **Settings > Runners**, with `propr runner` and with
    the MCP runner tools.
  - Supported runner hosts: Linux `amd64` native and recommended; Apple
    Silicon macOS through Docker Desktop emulation (the runner is shown as
    emulated). Native `arm64` images are not available yet.
  - See the new [Runner architecture](docs/docs/architecture/runners.md),
    [Operate runners](docs/docs/operations/runner-operations.md) and
    [Runner acceptance](docs/docs/operations/runner-acceptance.md) pages. A
    `Runner End-to-End` CI job drives a runner against a second Docker
    daemon, and `test/remoteRunner.live.test.ts` drives a real runner on a
    second host over SSH. (#4076, #4092)

- **Visual previews on Fly and local Docker.** The agent image now includes
  headless Chromium's system libraries and fonts (the list Sprite setup
  installs) and a static `ffmpeg` with libx264, so screenshots and H.264
  MP4/GIF recordings work on Fly Machines and local Docker. `ffmpeg` is a
  pinned FFmpeg-Builds release checked against a SHA-256 committed in
  `Dockerfile.agent`, not Debian's package, which would add about 420 MiB.
  Sprite setup installs the same checksum-verified binary and logs a warning
  when the libraries or `ffmpeg` cannot be installed. `propr admission`
  and `propr doctor` report whether image and video previews are available, so
  a failed install or a custom `PROPR_FLY_IMAGE` without them shows the reason. (#4115)

- **`ProPR review` status on pull requests.** After every review ProPR
  publishes its result on the reviewed commit as a `ProPR review` check run,
  or a commit status when the GitHub App may not create check runs: success
  when the review reached the goal and was complete, failure with the score,
  goal and blocker count otherwise, and in progress while an Ultrafix loop
  runs. It is information only: ProPR never treats it as CI, waits on it or
  merges by it. New Apps request Checks write access; the
  `review_status_check_enabled` setting (on by default) turns it off. (#4047)
- **MCP tools for `/scope` and `/validate`.** `record_scope_decision` posts a
  `/scope` decision and its receipt completes when ProPR acknowledges it (or
  fails with the refusal reason); `validate_review_findings` posts `/validate`
  for named or all open findings and its receipt reports each finding's verdict
  and evidence. `get_pull_request_discussion` marks `/scope` comments whose
  decision is in force with `scopeDecision`, and `comment_on_pull_request`
  names the tool to use when a message starts a slash command. (#4122)
- **Graph epics follow dependencies edited on GitHub.** When a graph epic
  starts, resumes or retries an issue, ProPR reads the GitHub "blocked by"
  links of its unstarted issues: links between plan issues replace their
  stored prerequisites, and an open issue outside the plan holds its dependant
  until the recovery sweep sees it closed (shown as the blocked reason in
  `get_plan`, the execution queue and the Planner). Only plans whose links were
  all written at publish are read back; a cycle is a `DEPENDENCY_CYCLE`
  preflight error and a failed read changes nothing. The
  `plan_dependency_links_readback` setting (on by default) turns it off. (#4074)
- **Epic tracking issue.** With the `epic_tracking_issue_enabled` setting on
  (off by default), starting an epic plan creates one GitHub issue
  `[Epic] <plan name>` with the plan's brief, a task list of its issues and a
  link to the epic PR, and attaches each plan issue as a GitHub sub-issue
  (the task list is the fallback when sub-issues are unavailable). Its number
  is returned by `get_plan` and the REST plan response as `epicTrackingIssue`,
  the epic PR links it, issues published later are attached, and ProPR closes
  it as completed when the plan lands. Labels and comments on it start no
  task. (#4073)

- **Gemini Helium (Antigravity)**: Google's successor to Gemini 4 Hydrogen,
  released 2026-12-18, is in the Antigravity catalog as
  `antigravity-gemini-helium` (label `llm-antigravity-helium`, alias `helium`,
  512K context). It requires Antigravity CLI 1.6.1 or later and passes the
  selected Low, Medium, High (default), or Extra High effort to `agy`. Token
  costs are estimates based on Google's standard global API rates, not
  Antigravity plan charges. Gemini 4 Hydrogen stays the ProPR default. (#4374)

### Changed

- The agent image now bundles Antigravity CLI 1.6.7 and Mistral Vibe 3.2.10.
  Vibe fixes headless JSON and text output for large conversation histories.
  ProPR keeps `VIBE_HEADLESS_KEEP_PROCESSES=false` so background processes
  stop when a headless run finishes successfully.

- **Bundled agent versions (December 22 update).** Pi 1.11.0, with ProPR's own
  `@earendil-works/pi-ai` moved to 1.11.0 to match Pi. Pi 1.11.0 adds Claude
  Opus 5.6 and Sonnet 5.6 to its `anthropic` provider. The CLI flags ProPR
  passes and Pi's built-in login providers are unchanged.
- **Bundled Antigravity CLI 1.6.2 (December 22 update).** The agent image
  pins Antigravity CLI 1.6.2 (release `5702762789470208`, SHA-512 checked
  against the official release manifest). Model labels, aliases and other
  agent versions are unchanged. For ProPR's headless runs, print mode (`-p`)
  no longer hangs, `--print-timeout` also bounds slash commands such as the
  goal launch, `--model` is no longer overridden by a model in `--settings`,
  an edit with no replacement text is rejected, and up to 16 tool calls run
  in parallel. Gemini Helium is now built into the binary's model catalog.
  From 1.6.2 a saved `allow` rule no longer overrides an `ask` rule for the
  same target; the permissions ProPR writes for repository inspection have
  no `ask` rules, so its runs cannot wait for an approval.
- **Bundled agent versions (December 19 update).** Claude Code 2.1.352 (npm
  `stable`), Codex 0.179.0, Antigravity CLI 1.6.1, OpenCode 2.6.6, Mistral
  Vibe 3.2.7 and Grok CLI 2.0.25 (pinned to the SHA-256 published in xAI's
  feed). Model labels, aliases and legacy models are unchanged. Antigravity
  1.6 no longer puts line numbers in front of `read_file` output, so task logs
  show file contents without them. The 1.6.1 account model list drops the
  "4" from Gemini element model names ("Gemini Neon (High)"), so runs that
  report either spelling are matched to Hydrogen, Neon, Carbon or Helium.
  From Claude Code 2.1.348, `claude -p` stops instead of resuming a goal
  session started on a Claude subscription if the agent has since been
  switched to a Console API key. (#4373)
- **Bundled agent versions (December 15 update).** Claude Code 2.1.345 (npm
  `stable`) and Antigravity CLI 1.5.31. Model labels, aliases and legacy
  models are unchanged. Antigravity 1.5.31 runs a non-default model family at
  that family's server-configured default effort instead of `medium`, so
  effort and cost of such runs may change. (#4277)
- **Bundled agent versions (December 13 update).** Grok CLI 2.0.21 (pinned
  to the SHA-256 published in xAI's feed) and Codex 0.177.4. Model labels,
  aliases and legacy models are unchanged. (#4248)
- **Bundled agent versions (December 12 update).** Codex 0.177.3, Antigravity
  CLI 1.5.30, Pi 1.10.0 and Mistral Vibe 3.2.3, with ProPR's own
  `@earendil-works/pi-ai` moved to 1.10.0 to match Pi. Vibe 3.2.3's new
  built-in `web_search` tool, which runs without asking, is turned off for
  ProPR runs (`VIBE_DISABLED_TOOLS`); setting that variable on the agent
  overrides it. (#4231)
- **GPT-6.3 Astra is the `astra` model (December 12 update).** The `astra`
  alias and the `llm-codex-astra` and `llm-pi-astra` labels now run GPT-6.3
  Astra (Codex 0.177.0 or later). GPT-6.2 Astra stays selectable as a legacy
  model through `llm-codex-gpt62-astra` and `llm-pi-gpt62-astra`, and saved
  selections of it keep running on it. Pi agents that use GPT-6.2 Astra are
  offered GPT-6.3 Astra once, and Pi runs of GPT-6.3 Astra use the `low`
  thinking level instead of `off` or `minimal`, which it rejects. (#4231)
- **Bundled agent versions (December 10 update).** Antigravity CLI 1.5.28,
  OpenCode 2.5.1 and Pi 1.9.0, with ProPR's own `@earendil-works/pi-ai` moved
  to 1.9.0 to match Pi. Before an OpenCode Zen run, the run wrapper now lists
  the models once so OpenCode fetches the current models.dev catalog into its
  fresh database. (#4165)
- **Model catalog (December 10 update).** Pi's Devstral 2 preset, retired by
  Mistral, is replaced by Mistral Medium 3.5 through OpenRouter, and OpenCode
  Flint 40B Free by Flint 1.1 Free. Saved selections, aliases and labels of
  the retired models run on their replacements, and Pi agents move to Mistral
  Medium 3.5 on startup. (#4165)
- **Bundled agent versions.** Claude Code 2.1.332, Codex 0.175.0, Antigravity
  CLI 1.5.27, OpenCode 2.5.0, Mistral Vibe 3.2.2 and Pi 1.8.0. Codex 0.175.0
  exits on `-c` keys outside its legacy list, so the repository scout now turns
  off the image viewer with `features.view_image=false` instead of
  `tools.view_image=false`. Vibe runs set `VIBE_CLI_OIDC_ENABLED=0` so stored
  API keys keep working now that Vibe signs in with OIDC by default. (#4158)
- **Model catalog.** Claude Sonnet 4.5, retired on 2026-11-30, and OpenCode
  Beam Free and LongCat 2.5 Free are no longer offered for new selections.
  Saved selections, aliases and labels run on Claude Sonnet 5.5 and Big
  Pickle. Claude Opus 4.5 runs on Claude Opus 5.5 from its retirement on
  2027-01-22. (#4158)

### Fixed

- **A suspended GitHub App installation is no longer reported as a bad relay
  token.** With relay auth (`PROPR_GH_RELAY_TOKEN`), every refused token
  request said "Check PROPR_GH_RELAY_TOKEN". ProPR Connect pauses a shared-App
  installation whose events no instance consumes, which can happen after you
  switch from Connect to polling. The error now says Connect is lifting the
  pause and when to retry. Your next token request lifts it, so a polling
  instance recovers by itself. A suspension Connect will not lift points to the
  installation's GitHub settings, and GitHub permission refusals are reported
  as GitHub's.

- **Antigravity no longer defaults to the discontinued Gemini 3.8 Flash.**
  agy rejects `gemini-3.8-flash-*`, so every Antigravity run without an
  explicit model failed. Gemini 3.8 Flash is gone from the catalog and new
  Antigravity agents default to Gemini 4 Hydrogen. On startup, agents that
  list or default to Gemini 3.6, 3.7 or 3.8 Flash move to Hydrogen, and
  saved selections, the `flash38` alias and `llm-antigravity-flash38` labels
  run on Hydrogen at the saved effort. Old reports still show Gemini 3.8
  Flash. (#4151)

### Upgrade notes

- **Required for every 0.9.4 → 0.9.5 upgrade: BullMQ 5 to 6.** This is a
  coordinated stop/start, **not a rolling upgrade**, even when agent-run
  admission is disabled. Fence new intake and scheduled work, drain active
  jobs (including remote agent runs), and stop every API, daemon, worker,
  indexing worker, all-in-one instance and external producer or consumer that
  touches the queues. With all writers stopped, take and verify restorable,
  consistent **Redis and SQLite snapshots** before any queue or database
  migration. Check each Redis endpoint/database and custom queue, preserve
  intentionally paused work and inspect any external repeat schedules as
  described in the [BullMQ queue upgrade guide](docs/docs/operations/bullmq-upgrade.md).
  Start only matching v6 binaries, verify queue health and a controlled task,
  then restore intake. Never mix v5 and v6, flush Redis, or point v5 at Redis
  data written by v6. To roll back after v6 writes, quiesce all processes,
  restore both matched pre-upgrade snapshots and old binaries together, and
  reconcile any later work before reopening intake.
- **Coordinated drain for the admission protocol change.** Agent-run
  admission moves from `nested-v1` (0.9.4) to `runners-v2`, one ledger with
  per-runner limits for every runner. Old and new processes refuse each
  other's configuration, so **do not roll** across this upgrade. On an
  instance with admission on (`PROPR_AGENT_RUN_LIMIT` and `PROPR_INSTANCE_ID`,
  or Hosted):
  1. Stop new intake and every source of new executions: scheduled work, API
     analysis and indexing.
  2. Let running work finish, or cancel it. Wait until `propr admission` shows
     no holders, nested executions, waiting launches or deferred jobs.
  3. Stop **every** API, worker and indexing worker process. Confirm no
     execution survives on any runner: Docker containers labelled
     `propr.agent-admission.instance`, Sprites sessions, Fly Machines.
  4. After the matched Redis and SQLite snapshots above are verified, delete
     only the instance's admission configuration key,
     `propr:agent-admission:{sha256(PROPR_INSTANCE_ID)}:config`, in the
     instance's Redis database.
  5. Deploy the new version to every process with the same limits and
     generation. Complete the BullMQ pre-start checks, start matching binaries,
     verify queue health and capacity, and only then reopen intake.

  For rollback, first drain the admission ledger and resolve all surviving
  runner resources with the existing version. The BullMQ rollback requirements
  above take precedence over an in-place admission key reset: do not put old
  binaries on v6-written Redis data.
  Instances without admission skip this additional admission-ledger procedure,
  but must still complete the coordinated BullMQ upgrade. The full
  admission procedure is in
  [Agent-run capacity: rolling restarts with mixed versions](docs/docs/operations/agent-run-capacity.md#rolling-restarts-with-mixed-versions).
- **Runner protocol v2.** Runners that joined a pre-release build of this
  version must be upgraded together with the instance. Disable them, upgrade
  the instance, run `npm install -g propr-cli@<version>` on each runner,
  restart its service, then run **Test connection**. An instance refuses a
  runner whose protocol version it does not support, and the message names
  both versions.
- **Runner settings.** To place runs on joined machines, set `API_PUBLIC_URL`
  (or `PROPR_RUNNER_INSTANCE_URL`) to a URL runners can reach, which must
  forward WebSocket upgrades on `/api/runners/connect`. Also set
  `PROPR_REMOTE_RUNNER_IMAGE` to the agent image by digest. Existing agents
  keep their single runtime: nothing is placed on a runner until an agent
  lists it.

## [0.9.4] - 2026-12-01

### Added

- **Run ProPR on Fly.io (beta).** Launch from a GitHub fork in the Fly dashboard.
  The root `fly.toml` pulls the released `propr/app` image. The first-visit
  wizard uses a code from the Machine logs, connects GitHub, registers the
  repositories you select, checks the selected agent runtime, and signs in
  the first administrator. The shared ProPR App through ProPR Connect is the
  default. One GitHub device sign-in handles enrollment and dashboard login,
  with a GitHub token fallback where device flow is unavailable. This route
  receives events over the Connect relay. The advanced path creates your own
  GitHub App and uses its OAuth sign-in. The dashboard launch provisions one
  Machine with 512 MB RAM, 512 MB swap, and a persistent 1 GB data volume.
  (#3852, #3915, #3924, #3930)
- **`propr deploy fly`.** Deploy the control plane and Redis in one Machine
  with a persistent data volume, via flyctl or the Machines API. The CLI
  defaults to Sprites and a 1 GB control plane. Choose Fly Machines with
  `--agent-runtime fly-machines` or Docker-in-Docker with `--legacy-docker`.
  Legacy Docker uses a persistent root filesystem (20 GB by default,
  adjustable with `--rootfs-size`) for images, with a 5 GB volume preflight on
  Fly's Free Plan. The command can reuse relay credentials on redeploy and
  maps new secrets into the app container. GitHub event intake defaults to
  the Connect relay with relay credentials, or direct webhooks or polling
  with your own App. The CLI generates session and system task secrets and
  enables ProPR MCP by default for GitHub sign-in deploys unless explicitly
  configured. The Fly guide includes deployment and cost examples.
  (#3775, #3787, #3815, #3888)
- **Pluggable agent runtimes.** Docker remains the default for existing
  installs. An agent's runtime overrides the instance default
  (`PROPR_AGENT_RUNTIME`). Sprites restore a clean checkpoint for each run.
  Fly Machines start a new Machine per run in a dedicated agent app.
  Claude Code, Codex, Antigravity, OpenCode, Mistral Vibe and Pi run on all
  three runtimes. Remote runs cover repository tasks, PR follow-ups, reviews,
  Ultrafix and the repository-free Playground. On Docker-less instances you
  can paste credentials or log in interactively on the selected runtime.
  Settings shows runtime compatibility, including features that are
  unavailable. (#3773, #3791, #3796, #3801, #3853, #3865, #3894, #3901, #3902)
  - Sprites use `SPRITES_TOKEN` (or `PROPR_SPRITES_TOKEN`). The task pool
    defaults to two (`PROPR_SPRITES_MAX`), with a separate login slot within
    the token's capacity (`PROPR_SPRITES_TOKEN_MAX`, normally three total).
    Health checks take no slot. Tasks wait for capacity for up to 10 minutes
    by default (`PROPR_SPRITES_QUEUE_TIMEOUT`). Set the pool size or remove this
    instance's Sprites in **Settings → Maintenance → Agent runtime**. Removing
    the Fly app alone leaves its Sprites in the Sprites organization. (#3927)
  - Fly Machines use `PROPR_FLY_APP`, an app-scoped `PROPR_FLY_API_TOKEN` and
    `PROPR_FLY_IMAGE`. The wizard offers the released agent image and defaults
    the cap to the Free Plan's remaining Machine slots. On a manually
    configured worker, `PROPR_FLY_MACHINES_MAX` is optional and unset by
    default. Agent Machines default to `shared-cpu-2x`, 2048 MB RAM and a 300 s
    boot timeout. Runs wait and retry when Fly reports the organization's
    Machine limit. The **Build Fly agent image** workflow is available for
    operators who want a custom image. (#3823)
  - Remote workspaces clone with scoped credentials and return changes via a
    temporary result ref or a bundle. Docker keeps mounted host worktrees by
    default and can opt into this with `PROPR_WORKSPACE_TRANSPORT=clone`.
    Restricted networking works on Docker and Sprites. Fly Machines refuse
    restricted runs. Remote runtimes do not offer Docker host bind mounts.
    Run metrics distinguish provisioning and execution from capacity wait
    and record compute cost where available. (#3776, #3778, #3783, #3793)
- **Runtime packages and extensions on Fly.** Sprites install instance
  packages in their checkpoint. Fly Machines can reuse a derived package
  image from Fly's registry, with a start-time install fallback. Both
  runtimes support skill bundles and package and URL MCP servers, including
  stateful and OAuth URL servers. Operator catalog stdio servers require
  Docker. Sprites use a reachable ProPR MCP URL by default and can use a
  per-run SSH forward (`PROPR_SPRITES_MCP_TRANSPORT=forward`) to reach the control plane. The
  default `auto` uses the forward when no reachable URL is configured. Fly Machines can use Fly's private
  network for MCP. (#3816, #3817, #3818, #3825, #3826)
- **Visual previews on Sprites and Connect Plus.** Sprites provision
  Chromium dependencies and fonts for browser captures. Connect Plus can
  show inline visual previews in GitHub without a GitHub upload token.
  **Connect Plus inline images** defaults to **Public repositories only**.
  Private and internal repositories get authenticated originals by
  default. Enabling **Allow public image links** makes future inline images
  accessible to anyone with their URL. (#3909, #3941, #3949)
- **Idle shutdown and wake.** The single-process control plane can stop when
  work and sessions are idle. It is off by default for existing installs.
  Enable it in **Settings → Maintenance → Idle shutdown** or with
  `PROPR_IDLE_SHUTDOWN=on`; the default window is 15 minutes
  (`PROPR_IDLE_SHUTDOWN_AFTER`). Dashboard and CLI Fly deployments default to
  idle shutdown after 15 minutes. Uncheck the wizard option or pass
  `--no-idle-shutdown` to keep Fly running. Only the CLI's multi-container Fly
  layout needs an app-scoped stop token (`PROPR_FLY_MACHINE_STOP_TOKEN`).
  Requests wake the Fly Machine. Connect accepts a wake hint before shutdown
  and replays cached deliveries on reconnect. Direct webhook deployments
  recover failed GitHub deliveries after a cold start. Without Connect,
  scheduled work keeps the instance awake unless an external scheduler is
  configured with `PROPR_IDLE_SCHEDULED_WAKE=external`. The Settings page,
  `propr check` and status API show shutdown blockers and the last wake.
  (#3772, #3812, #3922, #3946)
- **Single-process hosting.** The `minimal` profile and `propr all-in-one`
  run the API, worker and daemon together and serve the UI from the API.
  (#3771)
- **Pi coding agent.** Configure an existing `~/.pi/agent` directory,
  managed login, or provider API keys. Pi supports task and analysis runs,
  live and stored output, and resumable goals. **Discover models** lists
  provider models from the agent's own credentials and marks catalog
  models that still need login. Setup starts with login, then offers the
  discovered models. `PI_TIMEOUT_MS` defaults to 24 hours.
  `PI_CONFIG_PATH` and the launcher's `HOST_PI_DIR` are optional paths for
  reusing host credentials. (#3839, #3849, #3856, #3857, #3858, #3859, #3869, #3934)
- **Connect a coding agent.** Copy MCP setup instructions for Claude Code,
  Codex, Claude.ai, Cursor and other clients. Settings reports whether
  external MCP is reachable. Relay-enrolled instances on any host can use
  GitHub device sign-in with `PROPR_WEB_AUTH_MODE=device`. (#3868, #3937, #3947)
- **Local MCP servers from PyPI packages.** Add a pinned PyPI package as a
  local MCP server in the Extension Library. ProPR resolves exact versions,
  installs hash-checked wheels with `uv` through the restricted egress proxy
  (`pypi.org` and its file host only) and launches the package's console
  script. PyPI servers need the Docker runtime; Sprites and Fly Machines skip
  them. (#3958)
- **Import an existing plan in Planner Studio.** Start a plan from pasted
  text or uploaded files, from the UI or with the `propr` CLI. Changing the
  draft's repository keeps its attachments. (#3957, #3968)
- **Save draft goals.** Save a goal and start it later. (#3810)

### Changed

- **Server and service images use Node 24.** Source checkouts use Node 24 via
  `.nvmrc`. Published npm packages keep their Node 22 compatibility ranges
  and agent images keep their existing Node version. (#3866)
- **Bundled agent versions.** Claude Code 2.1.330, Codex 0.171.0, Antigravity
  CLI 1.5.15, OpenCode 2.4.2, Mistral Vibe 3.1.5 and Pi 1.6.1. OpenCode and
  Vibe use their new major-series runners. OpenCode keeps using a series 1
  host's `auth.json` or a series 2 host's credential database, as applicable.
  Vibe uses prompt files and keeps session logs in its runtime home.
  Antigravity keeps saved conversations by default. Newly configured
  Orchestrator planner and executor roles default to high effort if offered,
  otherwise the highest offered level. Existing effort settings are
  preserved. Gemini 4 Hydrogen is available on Google AI Pro through
  `agy` sign-in. (#3744, #3753, #3850, #3861)
- **Extensions and ProPR MCP for more agents.** Antigravity, OpenCode 2.x,
  Vibe 3 and Pi can receive Extension Library items and the `propr` MCP
  capability alongside Claude Code and Codex. The task view explains
  unavailable extensions. Extension runs use the selected run configuration:
  OpenCode excludes MCP and skill sources from its host and project
  configuration, and Vibe disables Mistral cloud connectors and removes
  host MCP entries. OpenCode 1.x does not support these integrations.
  (#3846, #3850, #3851, #3861)
- **Per-run credentials.** Task and analysis runs receive disposable copies
  of the provider's credential and config files. Supported refreshes are
  written back only while the saved credentials still match the run's
  starting copy. A login made during a run takes precedence. OpenCode and
  Antigravity can save refreshed credentials on shutdown and support host
  stores owned by a different user. (#3777, #3855, #3877, #3884)
- **Settings replace duplicated environment configuration.**
  `GITHUB_REPOS_TO_MONITOR` is ignored, including on first boot. Add
  repositories in **Repositories** or with `propr repo add`. Manage labels
  and follow-up keywords in **Workflow & PR rules**, validation workflow
  selection in **Repositories → Automation**, and analysis and planner
  models in **AI models & reasoning**. Startup warns about retired
  variables. (#3885)
- **Agent commits use short imperative subjects.** Issue and follow-up
  commits have a subject of up to 72 characters and put the run summary in
  the body. The configured summarization model supplies the subject, with
  the issue or PR title as fallback. The conventional type follows the
  change. Agent attribution is in the `ProPR-Agent` trailer. (#3749)
- **Disk-pressure deferral.** Issue jobs wait for disk space before consuming
  an attempt, for up to one hour by default
  (`WORKTREE_DISK_PRESSURE_MAX_WAIT_MS`; set `0` to disable waiting). If space
  does not return, ProPR posts the reason and takes the associated plan
  issue out of processing. (#3862)
- **Fewer GitHub API calls.** Merge-conflict sweeps read each page of open
  pull requests in one GraphQL request, repeated pushes are coalesced, and
  configuration reads are cached briefly. ProPR tracks the installation's
  remaining rate budget across processes and defers background work while
  it is low, instead of exhausting it. (#3952)
- **No intake before setup.** An instance without a usable agent runtime,
  agent credentials or default model leaves labeled issues and PR
  follow-ups alone, shows why on the dashboard and status page, and picks
  skipped issues up once setup is complete. (#3956)

### Fixed

- PR follow-up retries can reclaim their own locks, and follow-up admission
  checks for live runs on the selected runtime. Fly task links in PRs open
  the task page, remote traces no longer show phantom retries or negative
  durations, and workspace file citations in summaries link to files at
  the PR head on GitHub. Live worktree scans include unstaged new files.
  (#3885, #3910, #3911, #3928, #3943)
- Review suggestions formatted as bold-label bullets are included in valid
  reviews. Antigravity and Pi show tool activity and preserve final answers
  in task output and PR follow-ups. (#3840, #3876, #3882)
- The worker repairs missing Git objects in cached repositories and retries
  interrupted fetches. Single-commit repositories can be prepared without
  looking up a nonexistent parent. (#3757, #3885)
- **AI Agents** shows when a requested CLI version is being prepared, which
  version runs now and whether preparation failed. Docker agents use an
  init process to reap exited child processes. (#3751, #3755)
- A temporary GitHub token renewal outage leaves the browser session
  recoverable with retry and sign-out controls. Device sign-in returns MCP
  clients to their consent screen. Claude Code auth failure alerts require
  an affected, enabled agent. (#3880, #3933, #3938)
- Antigravity managed login opens the interactive account menu and explains
  how to use Google OAuth. Installations with keyring-only host sign-in can
  use managed login or sign in with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy`.
  OpenCode's Sprite login renders the terminal menu correctly.
  (#3897, #3900)
- Sprites recover pool capacity after worker restarts or Redis inventory loss.
  Logins and task admission wait for the recovery check before creating a
  replacement. (#3800, #3886, #3905)
- All-in-one shutdown exits within `PROPR_SHUTDOWN_TIMEOUT_MS` (50 seconds by
  default), even if a component is still starting. An unfinished idle
  drain restarts the control plane so it can keep serving requests. (#3775)
- OpenCode provider-reported costs are recorded instead of zero, a partial
  step total no longer replaces the whole-run estimate, and execution
  details for long conversations are persisted reliably. (#3780, #3782, #3961)
- The REST comment poller applies follow-up ignore keywords, so ProPR's own
  status comments are not queued as follow-ups. ProPR's comments link bot
  accounts to their GitHub App instead of an unrelated user. (#3963, #3967)
- The Antigravity health check probes current Gemini 4 models and no longer
  reports an invalid model or a startup notice as a sign-in problem. (#3971)
- Wake-overflow notices reach environment administrators
  (`PROPR_ADMIN_USERS`). (#3953)

## [0.9.3] - 2026-11-20

### Added

- **Gemini 4 Neon (Antigravity)**: Google's new Gemini 4 model is in the
  Antigravity catalog as `antigravity-gemini-4-neon` (label
  `llm-antigravity-neon`, alias `neon`, 1M context). Like Gemini 4 Hydrogen it
  offers `xhigh` effort, launched as `gemini-4-neon-xhigh`; low, medium and
  high run as `gemini-4-neon-<effort>`. Usage is priced at $3/M input and
  $15/M output. It needs Antigravity CLI 1.5.12 and supersedes no model. The
  1.5.12 release notes list it only for `GEMINI_API_KEY` accounts, but
  `agy login` accounts on Google AI Pro also have it.
- **Gemini 4 Carbon (Antigravity)**: Gemini 4 Carbon is in the Antigravity
  catalog as `antigravity-gemini-4-carbon` (label `llm-antigravity-carbon`,
  alias `carbon`, 1M context). It offers low, medium and high effort, run as
  `gemini-4-carbon-<effort>`; XHigh runs at high. Usage is priced at $2/M
  input and $10/M output. It needs Antigravity CLI 1.5.8 and supersedes no
  model. With `agy login` it is available only to Google AI Ultra
  subscribers; Google AI Pro accounts should remove it from the agent's
  models.
- **Release rollout check**: `npm run release:rollout -- --version <x.y.z>`
  (`scripts/verify-release-rollout.mjs`) says where a release is live. It
  checks the GitHub release and its checked-in summary, the four Docker Hub
  images and their `latest` tags, the `propr-cli` npm `latest` tag,
  app.propr.dev, demo.propr.dev, the Linux and macOS desktop pre-releases
  and the site, and prints `ok`, `missing` or `stale` for each. It uses only
  public, unauthenticated reads, exits non-zero unless every target is `ok`,
  supports `--json`, and writes a table to the run summary in GitHub Actions.
  Release Rollout runs it as its last job, so each run summary says where the
  release is live. A desktop release counts only when it is a pre-release.
- **Release Rollout workflow**: `.github/workflows/release-rollout.yml`
  builds the desktop previews and the preview CLI bundle from one release tag.
  It replaces seven manual dispatches with hand-copied digests and run ids.
  It starts by itself when Docker Images succeeds for a tag push, or by hand
  with `release_tag`. It uses the tag commit as the source revision and calls
  the existing workflows in order: the runtime images (agent, then app/UI),
  then in parallel the Linux draft, signing and signed publication, the macOS
  preview, and the preview CLI bundle. Every protected environment and its
  approval is unchanged and no new secret is introduced. A re-run skips the
  runtime images and preview pre-releases that already exist.
- **Release follow-ups**: Release Rollout ends by writing the follow-ups
  outside this repository (`scripts/release-followups.mjs`): the ProPR Hosted
  repin in `integry/propr-fleet` with the preview CLI bundle run, artifact,
  tarball sha256 and the three image references; the release `published_at`
  and desktop pre-release tags for `integry/propr-site`; and the demo move in
  `integry/propr-deploy` when demo.propr.dev does not report the release yet.
  With the optional `RELEASE_FOLLOWUP_ISSUES_TOKEN` secret it opens them as
  issues; without it the run summary carries their exact text to file by
  hand. With the optional deploy-on-release secrets it runs the documented
  SSH deploy of the demo. The Preview CLI Bundle workflow now outputs its
  artifact name and id, tarball and sha256.

### Changed

- **Bundled Codex CLI 0.170.0, Claude Code 2.1.328 and Antigravity CLI
  1.5.12**: the `propr/agent` image moves from Codex 0.169.0, Claude Code
  2.1.326 and Antigravity CLI 1.5.10. OpenCode stays on 1.19.6 and Mistral
  Vibe on 2.25.8.
  - Codex 0.170.0 bundles GPT-6.2 Astra (272K) and GPT-6.2 Sol (500K) in its
    model catalog, matching the review context budget ProPR already used. The
    catalog also raises GPT-6.1 Sol from 272K to 500K, so reviews on GPT-6.1
    Sol now get the larger budget. GPT-6.2 Astra and Sol still need only Codex
    0.169.0. The `codex exec` flags ProPR passes, including `--trust`, are
    unchanged.
  - Claude Code 2.1.328 fixes headless `claude -p` runs that hung when a
    model-settings fetch stalled (now a 10-second timeout), and some
    `--disallowedTools` rules with parentheses now apply as written. WebFetch
    refuses URLs over 2,000 characters. Automatic compaction rebuilds the
    system prompt, as `/compact` already did. Its new
    `CLAUDE_CODE_DISABLE_DEFERRED_TOOL_RESUME` setting only matters for hooks
    that defer tool calls, which ProPR does not install, and its subagent-wait
    changes apply only with `CLAUDE_CODE_FORK_SUBAGENT=0`, which ProPR does
    not set. The bundled model catalog is unchanged.
  - Antigravity 1.5.12 is release `5281398513336320`, SHA-512 checked against
    Google's linux_amd64 install manifest. It retries requests automatically
    after a brief connection problem instead of ending the turn, and adds
    Gemini 4 Neon (see Added). With a `GEMINI_API_KEY`, `/usage`, `/quota` and
    `/credits` exit with code 2 in `-p` runs; ProPR's own prompts do not use
    them. The `-p`, `--print-timeout` and exit-code behaviour ProPR relies on
    is unchanged.
- **PR status line saves the App's rate limit**: when the GitHub App
  installation has fewer than 500 API requests left in its current rate limit
  window, ProPR skips status-line edits that would only change the check
  counts, and reads the checks again when the limit resets, or after 10
  minutes if that comes first. Each skip is logged with the requests left;
  nothing is posted on the pull request. Changes you wait on (a run starting
  or finishing, a review score, ready to merge, a suspension), title renames,
  the pull request itself, summaries, review comments and labels are still
  written. The status text is unchanged.
- **Automation run list: a preview that tells runs apart**: a run's preview
  (`reportPreview` in the API, the MCP `list_automation_runs` tool and the
  CLI) now skips headings, including the title every run repeats, and shows
  the first sentence of the report body, or its first item when the body
  starts with a list or quote. A report that is only headings still previews
  as its title. The columns of the run list now line up across rows, whether
  a row shows "5h ago" or "Sep 28, 2026".
- **Every GitHub release starts with a readable summary**: the release body is
  now the checked-in `release-notes/v<version>.md`, with **Highlights** and
  **Upgrade notes** sections, followed by GitHub's generated list of merged
  pull requests. `npm run release:verify` fails when the current version's
  summary is missing, empty, lacks a section or still has a placeholder. The
  history starts with `release-notes/v0.9.2.md`.
- **Release app/UI commit tag**: a release now tags its linux/amd64-only
  `propr/app` and `propr/ui` images `release-<commit SHA>` instead of the bare
  commit SHA. The bare `propr/app:<SHA>` and `propr/ui:<SHA>` tags are left to
  the two-architecture preview runtime manifests that the desktop previews and
  the preview CLI bundle pin. The `<version>` and `latest` tags are unchanged,
  and docs, agent and launcher images keep the bare SHA tag.
- **Hosted UI deploy fails when it did not deploy**: the release's
  **Deploy hosted UI (app.propr.dev)** job now receives the Cloudflare
  secrets of its environment (`secrets: inherit`), and when either secret is
  missing it fails with a "Hosted UI not deployed" error and a run-summary
  line saying how to recover, instead of skipping and ending green. It runs
  after `latest` promotion, so it is the last release step. The images, npm
  package and GitHub release are not affected.

### Removed

- **OpenCode GLM 5.3 Flash Free**: OpenCode Zen no longer serves
  `glm-5.3-flash-free` (the paid `glm-5.3-flash` remains), and runs failed
  with `Model not found: opencode/glm-5.3-flash-free`. It is removed from the
  free-model catalog. Saved selections, the `glm53-flash-free` alias and the
  `llm-opencode-glm53-flash-free` label now run on DeepSeek V4.1 Flash Free,
  and a saved default moves there when ProPR starts.
- **Vendored picomatch builds**: GitHub withdrew advisory GHSA-fc5q-39xc-vjpf
  on 2026-11-18, and the picomatch maintainers do not treat it as a security
  issue. The patched builds that 0.9.2 added under `vendor/` because the
  advisory had no fixed release are removed, along with their package
  overrides and checks. ProPR installs upstream picomatch from the npm registry
  again (4.0.7, and 2.3.2 for `anymatch`, `micromatch` and `readdirp`). The
  vendored `braces` build is unchanged.

### Fixed

- **Follow-up CI suspension is visible on the pull request, and runner problems
  no longer start a code follow-up**: while a follow-up suspends validation, the
  PR's status block says CI is suspended until the follow-up finishes, that
  re-running checks before then has no effect, and how many runs it cancelled;
  the text goes away when the suspension ends. A CI failure whose evidence shows
  only a runner or infrastructure problem (runner shutdown or lost
  communication, or a network, mirror or registry error in a setup/install
  step, with no test, type or lint failure) no longer starts a follow-up;
  instead the status block names the failed job, says it looks like a runner
  or network problem and that re-running the failed jobs fixes it. ProPR does
  not re-run the jobs itself. A failure still counts as a code failure, with
  the normal CI-failure comment and follow-up, when two or more steps of the
  job failed, when a step ran after the failed one (for example an
  `always()` cleanup step that lost the runner after tests failed), or when
  the job's steps cannot be read.
- **CI-failure comment names the failed jobs an aggregate job depends on**:
  with **Auto CI follow-up** on, a failed GitHub Actions job that directly
  `needs` jobs that also failed in the same workflow run (for example a
  `Run Full Test Suite` gate over a failed `Full Test Suite Shard 3/4`) now
  gets the line "Depends on the failed job(s): <names>. It may have failed
  only because they did; check them first." in its section, so the follow-up
  agent looks at those jobs first. Every failed job still keeps its own
  evidence section; nothing is folded, dropped or reordered, and sections stay
  in the order the checks were reported. ProPR reads only the job names and
  `needs` of the workflow file at the failing commit, never what the steps
  run. When the workflow file cannot be read or parsed, or a job name does not
  map to exactly one job, no line is added.
- **Follow-up comments are always picked up**: a pull request that ProPR
  opened through its retry path, or found during final validation, now gets
  the `AI` and model labels, so plain follow-up comments on it are accepted
  instead of being dropped. A pull request that already lacks the `AI` label
  needs it added by hand. A follow-up comment stored while another job for
  the pull request was running is now picked up by a queued job instead of
  expiring unread after an hour.
- **Follow-up runs no longer fail with "a branch named … already exists"**:
  the worker checks for an existing local branch the same way
  `git worktree add -b` does, and when git still reports the branch as
  existing it reuses it safely: a branch behind the remote moves forward, a
  diverged one restarts from the remote head with its local commits kept under
  `refs/propr/superseded/…`, and a branch held by a worktree whose folder is
  gone is released. A branch whose tip commit is missing fails with a message
  naming it.
- **A run that did not open its pull request is reported as failed**: when
  the agent succeeded and its changes were committed but opening the pull
  request (or an earlier publication step) failed, the task now ends as
  failed with status `publication_failed` instead of completing as "no
  changes". The issue comment names the failed step, for example "❌ Opening
  the pull request failed. The changes were committed (`c1e1862`) and pushed
  to `<branch>`, so no pull request was opened.", and the issue keeps its
  `AI` label without getting `AI-done`. A pull request that final validation
  opens counts as the run's outcome.
- **Runs that end while the agent is still waiting are flagged**: when the
  agent's last message says it is still working, waiting or about to do more,
  the issue comment reads "AI Processing Ended Unconfirmed" and a follow-up
  reply reads "⚠️ Committed follow-up changes" instead of a clean success,
  with a warning that the run ended before the agent confirmed completion and
  the reason. The check is part of the existing summary-selection request, so
  it costs no extra call, and it applies only when a summarization model is
  configured.
- **Repeated bot comments post once**: the rate-limit, "Execution
  Cancelled", "AI processing has started" and "Failed to resolve merge
  conflicts" notices now post one comment and update it on a repeat, with
  "_Reported N times; last at <time> UTC._". No rate-limit notice is posted
  when the retry is due within 2 minutes. The reset time in the rate-limit
  notice now reads dated resets such as `resets Nov 20, 1am (UTC)` and named
  time zones, and shows the date when the reset is more than 20 hours away,
  instead of falling back to the next hour.
- **`AI` and `llm-*` labels are applied once**: creating a pull request makes
  a single label call, and the retry, existing-pull-request and final
  validation paths send only the labels the pull request does not have yet.
- **Touch tap targets**: on touch layouts, the dashboard's "N earlier
  updates" toggle, the repository **Select** rows, the automation editor's
  Schedule, Event trigger and Autonomy segmented controls, and the Inbox
  Dismiss button take taps across at least 32×32 px, and the expanded
  earlier-update rows are 32 px tall. Desktop layouts are unchanged.
- **Maintenance shows running follow-ups as Running**: in **Settings →
  Maintenance → Held follow-ups**, a follow-up whose agent is working right
  now is listed as Running, with a link to its task, instead of In recovery.
- **LLM Log**: type chips and the type filter show readable labels for every
  execution type ("PR review", "PR review context scout", "Title
  generation"), the usage badge wraps without stray `|` separators, and the
  Type and Model columns widen on wide screens so long model names are no
  longer cut off.

## [0.9.2] - 2026-11-18

### Added

- **Epic progress in the epic PR's title, status line and progress comment**:
  an open epic pull request now shows how many of its issues are merged into
  the epic branch. Its status line reads, for example, `🔨 3 of 5 issues
  merged · #3475 in progress (Ultrafix cycle 4 of 10, last review 6/10)`,
  and with `prTitleStatus` on its title slot is followed by the count
  (`◑ 3/5 [Epic] Scheduler primitives`). While the epic is working, a pie
  circle chosen from the count replaces 🔨 so it is told apart from an
  ordinary working pull request: `○` none merged, `◔` under half, `◑` half
  to under three quarters, `◕` three quarters or more but not all; `⚠️` and
  `✅` (`✅ 5/5` once all are merged) are unchanged, and an older `🔨 N/M`
  epic title is rewritten to its circle on its next update. New epic PRs are
  created with `○ 0/N` and the line in their body. The epic is `working` while a sub-PR
  or issue is being worked on or the plan's queue starts an issue now (its
  prerequisites are merged and a slot is free),
  `needs_attention` when nothing runs and a sub-PR needs you or is ready and
  waits to be merged into the epic branch, the queue is paused or the epic
  conflicts with its base, and `ready` once every issue is merged and its
  own checks pass; an epic shows no review score. The title is renamed only
  when a sub-PR merges or the state changes. Independently of the setting,
  the epic progress comment now lists what is **In progress** (open sub-PRs
  with their state, issues started without a PR) and what is **Up next**,
  and it is updated when a sub-PR opens, changes status or merges and when
  an issue starts, without a GitHub write when nothing changed. The counts
  come from the existing epic merge progress computation.
- **PR state in the pull request title**: with the repository setting
  `prTitleStatus` on (the default), each open pull request ProPR created
  starts its title with one status slot: `🔨` while it is being worked on,
  `⚠️` when it needs you and `✅` when it is ready, the last two followed by
  the latest review score as a solid circled digit ❶–❿ (`✅❽`). New pull requests are
  created with `🔨`, so creation costs no rename; after that the title changes
  only when the state or the shown score changes, ⚠️ and ✅ wait about 30
  seconds so a run that is about to start causes no extra rename, and no
  update is sent when the title is already right. Only the slot is ever
  replaced, a slot you remove stays off until the state changes, and the slot
  is removed when the pull request is merged or closed. ProPR's merges (MCP
  `merge_pull_request`, its own merge after checks, and native auto-merge)
  pass a commit title without the slot, task titles and notifications use the
  title without it, and `[Epic]` detection and the web UI accept titles with
  or without it. Turning the setting off removes the slot on the next change.
- **Pull request status**: ProPR now computes one status for each pull
  request it created: `working`, `needs_attention`, `ready` or `none`, with a
  detail of what is happening (activity, Ultrafix cycle, latest review score,
  passed/failed/pending checks, the reason it needs you, and epic issue
  progress). A review score alone never makes a pull request `ready`: its
  checks on the current head must have completed and passed, and GitHub
  must have confirmed that the PR does not conflict with its base. A freshly
  pushed head that has no checks reported yet stays `working` (`Waiting for
  CI`) for up to 10 minutes, or 2 minutes in a repository that has reported
  no checks in the last 30 days, and is then treated as having no CI; a
  review score from an older head does not make it `needs_attention` while
  its checks are pending or absent. When several reviews scored the same
  head (one per review model), the lowest score counts, and an open blocker
  from any of them keeps the pull request at `needs_attention` ("review has
  open blockers") even at the goal. If the
  review score, Ultrafix state or queued work can't be read, no status is
  reported. ProPR keeps
  that status as one live line at the top of the body of every open pull
  request it created, in every repository; there is no setting for it. Only
  the text between its markers is ever rewritten, other ProPR body writers
  keep it, and it is removed when the pull request is merged or closed. A
  push to the base branch refreshes the open ProPR pull requests into it, so
  one that starts to conflict doesn't keep reading ready, and the worker
  brings every open ProPR pull request up to date when it starts, including
  ones opened before this release. The
  line is at most 512 characters, and new descriptions keep that much room
  free for it.
  `get_pull_request`, `list_pull_requests` and `get_work_overview` return the
  same status as `proprStatus`. The new repository setting `prTitleStatus`
  (on by default; Repositories → Automation,
  `update_repository_configuration`, `propr repo toggle owner/repo
  --pr-title-status <on|off>`) controls only whether the pull request title
  shows the state as a leading emoji (see **PR state in the pull request
  title** above). See [PR Status](docs/docs/features/pr-status.md).
- **Automations: run on a blocked epic issue**: an automation can subscribe to
  the new `plan.issue_blocked` event (`eventTriggers` on the definition, the
  **Event trigger** setting in the editor) and is then run once per blocked
  epic queue issue, with the event (repository, plan, execution, issue,
  reason kind and text, plan and issue links) as its input. The trigger is
  opt-in, limited to the automation's repositories and optionally to some
  repositories and blocker reasons. The daemon consumes the durable blocked-event
  log with a cursor per automation, so each event starts at most one run, also
  across restarts; events from while an automation was disabled are not run.
  Event runs are unattended `event` runs under the usual autonomy, capabilities,
  grants and cost gate, and at most 3 run for the same issue of a plan.
- **Extension library replaces extension profiles**: instance administrators
  now manage one instance-wide extension library of MCP servers and skill
  bundles instead of separately scoped profiles. Each item has optional
  limits (repositories, agents) and **Apply automatically** (on by default
  for new items); every save creates a new library revision. Enabled items
  with **Apply automatically** whose limits match apply on their own to
  Claude and Codex issue tasks (however they were started, including retries
  and replacement attempts), pull request follow-ups and automation runs,
  resolved against the current library when the task's container is created;
  running tasks keep the items they started with. A run carries at most 8 MCP
  servers (counting ProPR's own) and 8 skill bundles. Write servers reach only
  automation action phases and the initial task of a New Task submission that
  ticks **Allow write servers for this task's first run**. A Codex run whose
  operator `config.toml` sets a custom model provider or profile, or whose
  workspace has `.codex/config.toml`, launches without its auto-applied items
  instead of failing. The labels `disable-mcps`, `disable-skills` and
  `disable-extensions` on the issue (issue tasks) or pull request (follow-ups)
  remove auto-applied servers, skills or both from that run; they never add
  items and do not affect automation runs. New Task's **Run without
  extensions** switch adds `disable-extensions` to the issue it creates, and
  New Task shows read-only which items will apply. Settings → Agent
  extensions & packages → Skills & MCP servers is now two flat lists, **MCP
  servers** and **Skills**, with an enable checkbox per row that saves at
  once; a switched-off item keeps its settings and stored secret. Automations
  can add further items, including ones without **Apply automatically**, under
  **Additional extensions** in their editor. HTTPS MCP servers can use **OAuth
  sign-in**: an administrator connects the server once from Settings in their
  own browser, ProPR signs in as its own OAuth client (pre-registered client,
  Client ID Metadata Document or Dynamic Client Registration, with PKCE), and
  Core holds the tokens encrypted and refreshes them; agent containers never
  see a token. A server that is not connected or needs sign-in is skipped, and
  a refused refresh moves it to **Needs sign-in** with one Inbox notification.
  Each run records the applied, added, omitted and skipped items in an
  `extensions.resolved` task event. **Upgrading:** at the first API or worker
  start, existing profile servers and skills are copied into the library as
  items with the same repository and agent limits and `autoApply: false`, and
  automations that selected a profile add those items explicitly, so no run
  changes until you turn **Apply automatically** on for an item. Queued New
  Task submissions keep their selection for their initial task, but extension
  profiles can no longer be selected on New Task. See
  [Instance agent extensions](docs/docs/features/agent-extensions.md).
- **Local MCP servers from npm packages**: administrators can add a third kind
  of library MCP server, **Local package**, from Settings: an npm package at an
  exact version (ranges and tags are rejected), an optional executable, fixed
  arguments, plain variables and write-only secret variables. Saving and
  **Check** look the version up in the registry and pin its SHA-512 integrity
  value; nothing runs in Settings. The worker installs each pinned package once
  into its own cache with `--ignore-scripts`, outside every task workspace,
  through a proxy that reaches only the registry's host and port (dependency
  tarball URLs, redirects, git and `file:` sources are refused); a
  run mounts it read-only, checks the files against the integrity value
  (a changed install is skipped and recorded as `package_integrity_mismatch`)
  and starts it through the stdio bridge for Claude and Codex. Secret variables
  are readable inside the task container, so saving a server that has them
  needs an explicit acknowledgement, recorded with the library revision. The
  run's `extensions.resolved` event lists package servers with their versions.
  PyPI packages are not supported yet. New route
  `POST /api/instance/extensions/v1/packages/resolve`.
- **Per-agent ceilings: jobs wait off the worker**: with
  `PROPR_AGENT_RUN_ALIAS_LIMITS` set, issue runs, PR follow-ups and reviews,
  goal attempts, automation report and action runs, merge-conflict resolution
  and task import check their direct agent's ceiling as soon as the agent is
  known. A job on a saturated agent is delayed in the queue (no retry
  consumed, no provider failure, no replacement or fallback), keeps one
  **Waiting for Agent Capacity** row on its timeline, and is woken oldest
  first when that agent frees up, including when the capacity was held by the
  API process. Synthetic agents skip a saturated member for another member of
  the same priority tier and remember the chosen member across the wait.
  Without a per-agent policy nothing changes.
- **Gemini 4 Hydrogen (Antigravity)**: Google's fast Gemini 4 model, released
  2026-11-12, is in the Antigravity catalog as `antigravity-gemini-4-hydrogen`
  (label `llm-antigravity-hydrogen`, alias `hydrogen`, 1M context). It is the
  only Antigravity model that offers `xhigh` effort, launched as
  `gemini-4-hydrogen-xhigh`; low, medium and high run as
  `gemini-4-hydrogen-<effort>`. Usage is priced at $1.50/M input and $7.50/M
  output. It needs Antigravity CLI 1.5.8 and supersedes no model. Its
  availability to `agy login` accounts has not yet been confirmed.
- **Review quality by effort**: `GET /api/stats/review-scores` adds `by_effort`,
  the same figures per implementer model and reasoning level, with PRs whose
  level was never recorded grouped under `unknown`; `models` keeps the
  per-model totals. The review-scores CSV now has one row per model and effort
  (new `implementer_reasoning_level` column), `propr stats review-scores` prints
  model, effort, merged PRs, runs to merge and cost per merged PR, and the
  Analytics "Agent efficacy by model" pane shows effort under each model.
  Levels are recorded from this release on; earlier runs show as `unknown`.
- **LLM cost export**: `GET /api/stats/cost` (JSON) and `GET /api/stats/cost.csv`
  group recorded agent executions by any of day, repository, agent, model,
  reasoning level, execution type and outcome, with executions, tasks,
  input/output/cache tokens and cost in USD per row. They take the Analytics
  `period` and `repository` filters and are in the OpenAPI spec and
  `@propr/client` types. `propr stats cost [--period] [--repository]
  [--group-by] [--json|--csv]` and the MCP read tool `get_cost_breakdown`
  return the same data. See the Cost export section of the metrics docs.
- **Claude goals can ask you a question**: Claude goal sessions now get an
  `ask_operator` tool. It takes one question (up to 1,000 characters,
  optionally with 2-10 suggested answers) and waits for your reply. The
  question shows under "Needs you", and the next goal input you send is
  returned to Claude as the answer. Pause and cancel still work while it
  waits. After the new `goal_question_max_wait_ms` instance setting (default
  24 hours), or shortly before the attempt's agent timeout if that comes
  first, Claude is told nobody answered. The tool runs inside the container and needs no network access or
  new credentials. Ordinary task runs never get it.
  `get_goal_capabilities` reports question support as
  `controls.operatorQuestions`.
- **Automation templates**: a versioned catalog of automation templates ships
  in `@propr/shared`, generated from `packages/shared/automation-templates/`
  and checked in CI against the automation definition contract
  (`npm run automation-templates:check`). The new-automation form offers
  **Start from a template**, and the empty Automations list shows the
  templates; choosing one only fills the form, always in `dry_run`, with a
  note on what to review (repositories, schedule, autonomy) before saving.
  The first template is **Daily issue triage**: a report of issues that need
  a human, likely duplicates, proposed severity and security labels and stale
  issues. The catalog is also served by
  `GET /api/automation-definitions/templates`, the MCP read tool
  `list_automation_templates` and `propr automation templates`.
- **Instruction learning loop template**: a weekly automation template that
  reads recent pull request discussions through ProPR's MCP tools and
  proposes short additions to, or removals from, the repository's agent
  instructions (`AGENTS.md`, `.propr/instructions.md` or the workflow
  `instructions` file). Each candidate cites at least two pull requests where
  the same correction was made; the report also lists stale instructions and
  warns when the instruction files grow too long. With autonomy raised, the
  acting step creates one ProPR task that opens a pull request with the cited
  changes for review.
- **MCP `get_pull_request_discussion` review sources**: `source: "reviews"`
  pages a pull request's submitted GitHub reviews and
  `source: "review_comments"` its inline review comments (file, line, reply
  thread). The default conversation read never included either, so the
  Instruction learning loop now reads all three.
- **Weekly codebase drift report template**: a weekly automation template
  that reports the last 7 days of merged changes (what changed and why, by
  area), newly added code that duplicates existing helpers (both locations,
  only for pairs the run has read after searching by name and by behaviour),
  growth per top-level area with the largest new files, and suggested
  consolidations. With autonomy raised, the acting step saves the
  consolidations as repository To-Dos. The default review guidance now also
  asks reviewers to check new helpers for duplicates and flag them under the
  `complexity` category when the review uses it.
- **GPT-6.2 Astra and GPT-6.2 Sol**: GPT-6.2 Astra (`gpt-6.2-astra`, $8 / $40
  per million tokens) is the new Codex default, the target of the `astra`
  alias and the `llm-codex-astra` label, and the recommended Codex model for
  plan generation and PR review. GPT-6.2 Sol (`gpt-6.2-sol`, alias
  `gpt62-sol`, label `llm-codex-gpt62-sol`, $2 / $10) is the recommended Sol.
  Both need Codex 0.169.0 or later, the bundled version: they are not in its
  bundled model catalog, but signed-in accounts take the model list from the
  server. Reviews use a 272K Codex runtime window for GPT-6.2 Astra and 500K
  for GPT-6.2 Sol. GPT-6 Astra (`gpt6-astra`, `llm-codex-gpt6-astra`) and
  GPT-6.1 Sol (`gpt61-sol`, `llm-codex-gpt61-sol`) stay selectable as legacy
  models; agents, saved selections and labels that name them explicitly keep
  using them.
- **Claude Fable 5.2 and GPT-6.1 Terra**: Claude Fable 5.2 (`claude-fable-5-2`,
  label `llm-claude-fable52`, 1M context, $8 / $40 per million tokens with
  cache reads at 2.5% of input) is the new target of the plain `fable` and
  `claude-fable` aliases and of the recommended plan-generation and PR-review
  models. It needs Claude Code 2.1.321 or later. Claude Fable 5.1 stays
  available as a legacy model through `fable51`, `claude-fable-5-1` and
  `llm-claude-fable51`. GPT-6.1 Terra (`gpt-6.1-terra`, label
  `llm-codex-gpt61-terra`, $1 / $5) is added to the Codex catalog; it needs
  Codex 0.165.0 or later, and reviews use its 500K Codex runtime window.
- **Auto-merge: up-to-date branches**: the new `auto_merge.require_up_to_date`
  option in `.propr/workflow.yml` (default `false`) makes ProPR's own
  auto-merge behave like a merge queue. A labelled PR that passes every other
  gate but is behind its base is updated through GitHub's update-branch API
  (pinned to the evaluated head) instead of merged, and merges only after CI
  passes on the updated head. One PR per repository (the oldest eligible) is
  updated at a time, each PR gets at most `max_branch_updates_per_hour`
  (default 3) updates, and conflicts use the opt-in automatic conflict
  resolution or leave an explaining comment. The comparison and the merge are
  serialised per repository under a renewed, token-checked ownership that is
  confirmed just before the merge, so two current PRs cannot merge together.
  Waiting PRs, including PRs outside a plan, are retried by the auto-merge
  sweep. GitHub's native auto-merge is not armed under the option (ProPR withdraws
  its own earlier request). Every decision is recorded with the auto-merge
  timeline event.
- **Review digest in agent pull requests**: agent pull request descriptions
  (issue runs) and the completion comments of follow-up and `/fix` runs that
  publish a commit now include a **Review digest** after the summary. It
  lists the issue's acceptance criteria with the agent's statement for each,
  the changed files grouped as high, normal and low risk with lines added and
  removed (and why a file is high risk), dependencies the diff adds to a
  dependency manifest, the result of each repository validation command
  (`Passed`, `Failed (exit 1)`), and the diff size. CI and workflow files,
  `.propr/**`, agent configuration such as `CLAUDE.md` and `.claude/**`,
  lockfiles, dependency manifests, migrations and auth- or payment-looking
  paths are high risk; docs and tests are low risk. The new
  `.propr/workflow.yml` field `review.risk_paths` (at most 200 globs, matched
  like `auto_merge.protected_paths`) marks more paths high risk without
  affecting auto-merge. The digest lists at most 50 files, never contains
  diff content, and is left out when the run has no diff. It is also
  recorded on the task timeline as a **Review digest** entry. PR templates
  can move or remove it with the new `digest` section and `{{digest}}`
  placeholder. See [Pull request templates](docs/docs/features/pr-templates.md#review-digest).
- **Acceptance criteria checklist**: when an issue body has an **Acceptance
  criteria** heading (any level, any case), its top-level list items become
  criteria `AC1`, `AC2` and so on (at most 20 criteria, up to 300 characters
  each). The implementation prompt lists them and asks the agent to end its
  summary with one line per criterion (`- AC1: met — src/feature.ts`). The
  review digest shows each statement, and a criterion the agent did not
  report on as **not addressed**. `/review` receives the same ids from the
  linked issue and verifies each one against the diff. An unmet criterion is
  a merge blocker with category `requirement` that names its id. Issues
  without the heading are unchanged.
- **Validation results on the task timeline**: each run with workflow
  `validation` commands adds a `repository.validation` event to task
  history, for example "Repository validation failed: 1 passed, 1 failed,
  1 not run", with each command's status (`passed`, `failed`, `timed_out`,
  `killed`, `not_run`, `not_observed`) and exit code. Gating and the
  markdown report are unchanged.
- **Agents can stop and report a blocker**: with `on_blocker: report` in
  `.propr/workflow.yml` (default `continue`), an agent that cannot complete
  the task as asked reverts partial work and ends its final message with a
  top-level `PROPR_BLOCKED: <reason>` line. ProPR then commits nothing and
  opens no PR. It comments the reason on the issue, or states it in the
  `/fix` or follow-up comment. The done label is not added, an epic queue
  holds on the issue with that reason, and Ultrafix stops with
  `fix_step_blocked`. The task ends `completed` with terminal reason
  `blocked`, is not retried or replaced, and raises an Inbox warning.
  `propr init` scaffolds the key commented out.
- **Pull request readiness verdict**: `GET
  /api/pull-requests/:number/readiness?repository=owner/repo`, the MCP tool
  `get_pull_request_readiness` and `propr pr readiness <number> [--json]`
  return one verdict (`ready`, `waiting`, `blocked`, `unknown`, `merged` or
  `closed`) with a coded reason for every gate: `open`, `not_draft`,
  `checks`, `mergeable`, `human_review`, `ai_review`, `ultrafix`,
  `active_work` and `policy`. `blockingReasons` and `waitingReasons` list
  the codes that hold it. The read has no side effects: it never comments,
  labels, updates the branch, merges, or arms or withdraws auto-merge. It is
  served only for an enabled configured repository the caller can read on
  GitHub, then evaluated as the ProPR GitHub App, so it sees what auto-merge
  sees. See the
  [API reference](docs/docs/operations/api-reference.md#pull-request-readiness).
- **Repository change events**: ProPR now appends pull request changes
  (`opened`, `head_changed`, `review_scored`, `ultrafix_started`,
  `ultrafix_ended`, `auto_merge_decision`, `merged`, `closed`), epic queue
  changes (`started`, `advanced`, `blocked`, `completed`) and plan issue
  `status_changed` to a per-repository journal kept for 30 days.
  Coordinators read it with `GET /api/repository-events`, MCP
  `list_repository_events` or `propr events list`, and wait for the next
  matching event (up to 30 seconds per call) with `GET
  /api/repository-events/wait`, MCP `wait_repository_events` or `propr
  events wait` (exit 2 on timeout, `--follow` to keep going). Filters are
  `domains`, `types`, `pullRequest` and `planId`. Delivery is ordered and
  at-least-once from an opaque per-repository cursor. A cursor that is too
  old fails with `CURSOR_EXPIRED` and a recovery hint instead of returning
  an empty result. Events carry identifiers only, never PR bodies, comments
  or diffs.
- **Retry lineage for tasks and submissions**: `get_task_submission`,
  `list_task_submissions` and `GET /api/task-submissions/{key}` return
  `firstTaskId` and `latestTaskId`, so a client can follow a submission
  whose issue task was replaced after a lost worker or a transient provider
  error. MCP `get_task` returns a `lineage` object (`attemptNumber`,
  `replacesTaskId`, `replacedByTaskId`, `replacementCause`,
  `replacementState`, and `attempts` when there was more than one), and
  `GET /api/task/{taskId}/history` returns the same in `taskInfo`.
  `docs/mcp.md` and the API reference gained an "Idempotency and retries"
  section on the three idempotency key contracts.
- **Release or resume held follow-ups from Settings and MCP**: a follow-up
  handoff held for an operator blocks every later command on its pull
  request. Administrators with `instance.manage_runtime` now settle it under
  **Settings → Maintenance → Held follow-ups**, which lists held and
  recovering follow-ups with reason, branch, task and next step and offers
  **Resume** and **Release** (with confirmation). Released ones are under
  **Show released (N)**. *Also release if it has unpublished work* forces a
  release, and ticking *Publish the cancelled work* lets **Resume** publish
  cancelled work. MCP gains `list_followup_handoffs`,
  `get_followup_handoff`, `resume_followup_handoff` and
  `release_followup_handoff`; the list shows only repositories the client
  may read. After a release, post the command again.
- **Automation acting steps can review, approve CI, label, close and merge**:
  acting grants now carry the `review` scope, so the acting step can request
  `review_pull_request`, `fix_review_findings`, `run_ultrafix` and
  `start_ultrafix`. New execute-scope MCP tools:
  `update_pull_request_labels` (plain labels only; never creates one, and
  leaves `llm-*` and `ultrafix` alone), `close_pull_request` (posts the
  reason first and needs `expectedHead`) and
  `approve_pull_request_workflow_runs` (approves runs waiting on a fork or
  first-time contributor at `expectedHead`; refuses PRs that change workflow
  or action files under `.github`, with `CI_CONFIGURATION_CHANGED`). A new
  `merge` capability, shown as **Merge pull requests** in the automation
  editor and off by default, adds the `merge` scope to the acting step only.
  It is not available for agents without ProPR tools.
- **Automation runs that change nothing are flagged**: a completed run is
  marked **No change** in the run history and run detail when its report was
  empty, was the same as the previous run's report (compared by a hash of
  the text with dates, times and this automation's run ids normalised), or
  its acting step made no mutating MCP call. Runs from before this release
  are not flagged. The REST run payload, MCP `get_automation_run` and
  `list_automation_runs`, `propr automation runs` and `propr automation
  report` carry `reportNovelty` (`new`, `unchanged` or `empty`),
  `actingMutations` and `noChangeReason` (`empty_report`,
  `unchanged_report` or `no_op_action`). After 3 consecutive unproductive
  scheduled runs the owner gets one Inbox notification; the next productive
  scheduled run resets the count, and manual runs do not count. The
  instance setting `automation_unproductive_run_threshold` (1–50, default
  3; `propr setting update` or MCP `update_execution_settings`, not in the
  Settings UI) sets the number. The new per-automation option **Pause the
  schedule after N runs in a row with nothing new** (`pauseWhenUnproductive`,
  off by default) also turns the schedule off when the notification fires.
- **Automations: Repeat schedule without writing cron**: the editor's
  **Schedule** row is now **Off** or **Repeat**. Repeat reads `Every [N]
  [minutes | hours | day | week]`, with an hour and minute picker in UTC for
  days and weeks and Mon–Sun toggles for weeks. It offers only rhythms that
  repeat exactly: every 15, 20 or 30 minutes; every 1, 2, 3, 4, 6, 8 or 12
  hours; every day at a time; and chosen weekdays at a time (at least one
  day stays ticked). Turning a schedule on starts from every day at 09:00
  UTC. The controls write the same 5-field UTC cron as before (every 3
  hours saves `0 */3 * * *`, Mon–Fri at 09:00 saves `0 9 * * 1-5`), so the
  API, storage and scheduler are unchanged. **Use a cron expression** still
  takes a typed expression, with the presets. An automation opens in the
  plain controls only when they give back exactly its stored expression;
  anything else (`@daily`, `15 9,17 * * 1-5`) opens as the expression and is
  saved untouched. The next-run preview and validation show either way.
- **Automations list: search and repository filter**: the Automations
  screen uses the same header as Goals and Plans: same height and title,
  a repository filter (**All Repos** or one repository) and **Search
  automations**. Search matches automation names only, ignores case, waits
  400 ms after typing and is capped at 500 characters. An automation shows
  under a repository when it runs there; one with no repositories shows only
  under All Repos. Both are kept in the URL (`?repository=`, `?search=`), so
  Back, reload, opening an automation and its runs keep them. When nothing
  matches, the list says `No automations match “…”` or `No automations in
  owner/repo`, with **Clear filters**. The **New automation** header button
  is gone; the button stays in the empty state.
- **Spend on failed attempts**: a run that ends in an error, a usage limit,
  a timeout or a cancellation now records one execution with
  `success = false` and the tokens and cost it used, instead of recording
  nothing or zero, and each execution is counted once even when it is
  recorded twice. The Analytics page shows "$X on failed attempts" under
  Total spend for the selected period. `/api/stats/overview` adds
  `usage.successful_cost_usd` and `usage.failed_cost_usd`,
  `/api/stats/dashboard` adds `recordedSpendSuccessful` and
  `recordedSpendFailed`, and each model's usage adds `successful_cost_usd`,
  `failed_cost_usd` and `failed_runs`. Existing fields keep their meaning.
- **Token-outlier alerts**: after each agent execution is recorded, its
  total tokens are compared with the median of the last successful
  executions for the same repository, model and execution type. A run above
  `token_outlier_multiplier` (default 4) times that median and above
  `token_outlier_min_tokens` (default 500,000) sends every instance member
  one `warning` Inbox notification per task with the observed and baseline
  counts; no alert fires until `token_outlier_baseline_runs` (default 20,
  minimum 8) baseline executions exist. With `token_outlier_pause_alerts`
  set (off by default), a repository's scheduled automation runs are
  skipped, with the reason in the run history, once it raised that many
  alerts within `token_outlier_pause_window_hours` (default 24). Manual and
  API, MCP or CLI triggers are never paused. Change the settings with MCP
  `update_execution_settings` or `propr setting update`. See the
  Token-outlier alerts section of the metrics docs.
- **Software factory concept page**: a new Concepts page describes the
  loops ProPR runs on its own (review and fix, CI repair, conflicts, epic
  queues, goals, automations, outside drivers), what caps each one, how they
  run in parallel and how much autonomy each gets, with links to the
  feature pages.

### Changed

- **Bounded goal and task pages**: `GET /api/goals` without a `limit` now
  returns one page of 50 goals (at most 200 per request; follow
  `nextOffset`). Every goal page, including that first one, is now newest
  created first, so following `nextOffset` neither skips nor repeats a goal;
  the read without paging parameters no longer sorts by latest update.
  `GET /api/tasks` accepts at most `limit=200`. The web
  console walks the goal pages, and `propr task list --limit` rejects values
  above 200.
- **Bundled Claude Code 2.1.326, Codex 0.169.0, Antigravity CLI 1.5.10 and
  OpenCode CLI 1.19.6**: the `propr/agent` image moves from Claude Code
  2.1.316, Codex 0.166.0, Antigravity CLI 1.4.0 and OpenCode CLI 1.19.5.
  Mistral Vibe stays on 2.25.8.
  - Claude Code: 2.1.323 validates `--settings` at startup, which ProPR does
    not pass. 2.1.325 asks for permission before sandboxed Bash commands and
    before read-only git commands in other repositories, and 2.1.326 refuses
    more tool calls in bypass permissions mode when no one can be asked,
    including file-tool writes to its sign-in files such as
    `.credentials.json`. ProPR runs are unaffected: tasks and goals pass
    `--dangerously-skip-permissions`, analysis runs use `--tools ''` or the
    repository-scout MCP allow-list, ProPR never turns on Claude Code's
    sandbox, and ordinary repository work (edits, git, npm) still runs. The
    new 2.1.326 startup warning for incomplete `--tools`, `--allowedTools`
    and `--disallowedTools` entries is not triggered by ProPR's values.
  - Codex 0.169.0 stops `codex exec` from loading the repository's
    `.codex/config.toml` and project MCP servers in an untrusted workspace.
    Through 0.168.0, every bypass-mode run saved that trust in the mounted
    `config.toml` without being asked. Codex task runs now pass `--trust`,
    which saves the same entry and still respects a workspace marked
    `untrusted`. 0.168.0 rejects the flag, so the entrypoint adds it only when
    `codex exec --help` lists it and a pinned older CLI keeps working.
    Repository inspection and exclusive extension MCP runs stay untrusted.
    Goal runs need no flag: `codex app-server` saves the trust entry when it
    starts the goal's thread, as it did in 0.168.0, and also leaves a
    workspace marked `untrusted` alone. Codex 0.167 rewords the Daybreak
    provider refusal that ProPR's `daybreak=false` override already avoids.
  - Antigravity 1.5.10 is release `5253791805734912`, SHA-512 checked against
    Google's linux_amd64 install manifest, which has moved to
    `antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json`.
    The catalog keeps Gemini 3.8 Flash, Gemini 4 Argon, Claude Opus/Sonnet
    5.5 and GPT-OSS 120B and adds Gemini 4 Hydrogen (see above). Gemini 4
    Carbon (ADC sign-ins only) and the new Orchestrator model (Gemini
    Enterprise and Application Default Credentials only) are not added.
  - From Antigravity 1.5.0, a run cut short by `--print-timeout` exits with
    code `3`, prints an `AGY_ERROR` line and writes `[agy] print timeout
    after ...` to stderr. ProPR always passes `--print-timeout`, and now
    records such a task as timed out with the CLI's explanation, instead of a
    generic failure. Analysis runs no longer accept the partial answer, and
    native goal attempts report the same message.
  - From Antigravity 1.5.2, `-p --dangerously-skip-permissions` denies
    actions outside the workspace when a Gemini Enterprise admin requires
    review. The Agents and Models page documents this. 1.5.5 fixes `agy -p`
    sometimes never exiting after printing its result. From 1.5.7, headless
    sessions with no saved Agent Mode start in Auto instead of Default;
    ProPR always passes `--dangerously-skip-permissions` (tasks and goals) or
    `--sandbox` (repository inspection), so its runs are unaffected. 1.5.9
    gives every user the `run_workflow` tool, which lets the agent fan work
    out to subagents from a Python script, so large headless tasks may use
    more tokens and run longer; `-p`, `--print-timeout` and exit codes are
    unchanged. 1.5.10 retries rate-limit waits for up to 4 minutes, counts a
    silent high-effort response as stalled after 10 minutes instead of 5,
    and its `--sandbox` used for repository inspection no longer reads
    `~/.config` or `~/.git-credentials`.
  - OpenCode 1.19.6 adds three free models to the catalog: Hy4 Flash Free
    (`llm-opencode-hy4-flash-free`, 1M), Iceman Free
    (`llm-opencode-iceman-free`, 262K) and LongCat 2.5 Free
    (`llm-opencode-longcat25-free`, 1M). Each passed a live run that included a
    tool call. Inkling 2 Small Free is also listed but is not added: it
    refused every run with "This model is not available in your country". The
    existing eight free models stay.
- **Faster pull request checks**: `Validate Changes` runs its lint, typecheck
  and build gate before the browser smoke test and skips the browser run when
  the gate fails, so a lint error is reported in minutes instead of after an
  hour. The browser specs run on four workers on hosted runners (two on
  rootless workers) instead of one.
- **MCP plans can hold 50 issues**: `create_plan`, `update_plan` and
  `publish_plan` accept up to 50 plan issues (previously 20), and
  `implement_plan` starts up to 50 issues per call. Plans made in Studio were
  never limited; this lets MCP clients manage the same larger plans. To keep
  headroom for a 50-issue plan whose issues each name prerequisites, one tool
  call's arguments may now hold 15,000 array elements and object keys
  (previously 10,000).
- **Automation runs in the task list**: a run's row is labelled `Automation`
  instead of `#agent-ru` (the start of its task id), and its title is the
  automation's name without the `Agent:` prefix.
- **Shorter link to a preview's original**: a visual preview whose full-size
  original is kept in ProPR Connect now shows a short `Full-size original`
  link under the image, instead of a sign-in and retention sentence followed
  by a separate link.
- **Review blockers carry a category; Ultrafix stops on style-only
  findings**: every `F#` merge blocker now has a **Category**: `correctness`,
  `requirement`, `security`, `tests`, `complexity` or `style`. Blockers in
  review comments written before this release are read as `correctness`.
  The default review guidance now asks reviewers to flag unrequested
  complexity (abstractions, options or platform support the issue did not
  ask for) as `complexity`, and a placeholder version reported as done
  (stubbed code, skipped or deleted tests, a "for now" implementation) as
  `requirement`. The review prompt also gets the diff size and the
  effective objective's word count as context; size alone is never a
  blocker. When every remaining blocker is `style`, Ultrafix schedules no
  further fix and posts its "stopped before reaching its goal" comment,
  which says that only stylistic findings remain. The MCP Ultrafix lifecycle
  outcome for that case is `style_findings_only`.
- **Removing a trigger after `-done` no longer cancels**: once an issue
  carries `<trigger>-done`, removing `<trigger>` no longer stops the other
  models of the same request. Use the Web UI stop action or
  `propr task stop`.
- **Docker Compose: existing env file, data directory and UI API origin**:
  `PROPR_ENV_FILE` loads an existing backend env file under the local
  `.env`; `PROPR_DATA_DIR` mounts an absolute data directory at the same
  path, and backends refuse to start if a relative `DB_FILENAME` would put
  the database outside it. `PROPR_UI_PUBLIC_API_URL` sets the web UI's API
  origin at container start (empty keeps same-origin access behind a
  reverse proxy). `REDIS_HOST`/`REDIS_PORT` defaults no longer override
  imported values. The API's default `FRONTEND_URL` and
  `GH_OAUTH_CALLBACK_URL` are now `localhost` instead of `gitfix.dev`.
- **`propr init` and docs: fresh-worktree recipes**: the scaffolded
  `.propr/setup.sh` and `.propr/workflow.yml` now include commented examples
  for recreating a git-ignored `.env` from `.env.example` and running code
  generation in `after_create`. A new Fresh worktrees section in the
  repository workflow docs covers per-run databases and other shared
  resources.
- **Repository search opens the repository**: choosing a repository in
  global search (Enter, click or **Open repository**) now opens the
  Repositories page with that repository, and the highlighted branch,
  selected. Its tasks are behind a separate **Tasks** button, or **Tasks for
  <repo> →** on narrow screens.
- **Settings: Maintenance and Experimental categories, shorter texts**: a
  new Maintenance category, shown only to administrators, holds **Held
  follow-ups** and Instance data. General moved to the bottom as
  **Experimental**, its section is renamed **Opt-in features**, and
  `?tab=general` still opens it. Settings now opens on AI models & reasoning
  by default. Helper texts that explained mechanics are cut to a line, with
  the details moved to the docs. Category names, headings, labels and
  buttons use sentence case ("AI models & reasoning", "Workflow & PR
  rules"); settings search and MCP `find_setting` still match the old
  wording. **Skills & MCP servers → Add server** checks name and URL as you
  leave each field: the URL must be `https://`, port 443, not localhost.
  **Add server** stays disabled until both are valid, and leaving a
  half-filled form asks "Discard changes?".
- **Automations editor and run history are easier to read**: form errors
  appear under the field in words ("Enter a name.", "Run at most every 15
  minutes."), and a failed save scrolls to the first one. **Merge pull
  requests** is disabled under **Report only**. Leaving with unsaved input
  asks "Discard unsaved changes?" in the app's own dialog, and New task now
  uses that dialog instead of the browser's. Schedules read in words in the
  list, the editor and on runs ("Every 3 hours", "Every weekday at 07:00
  UTC", "Every Mon, Wed, Fri at 09:00 UTC"), with the cron in a tooltip. The
  run history shows each report's first line, as plain text of up to 160
  characters, as soon as the list loads, with no hover needed. The same
  `reportPreview` field is returned by MCP `list_automation_runs` and
  `propr automation runs --json`. The API's 404 now says `Automation not
  found` (REST and MCP).
- **Navigation, page titles and not-found pages**: opening a task or Inbox
  item from its list adds a history entry. Back returns to the list at its
  scroll position, and moving between items with j/k does not add entries.
  A selected repository has its own address, `/repositories/<owner>/<repo>`
  (plus `?branch=` when several entries track it), so it survives reload,
  Back and Forward. Unknown or malformed task, goal, plan and automation ids
  show one not-found screen ("Task not found", with a link back to the
  list). Every browser tab reads `<Page> · ProPR`. On short windows the
  sidebar's Usage block folds to one line, so every item stays reachable.
  The AI agents page is now **Coding agents**.
- **Studio and Plans: queue states**: a skipped issue shows **Skipped** and a
  held one **Blocked** instead of Queued. The footer counts each state
  separately, the same way the Plans list does, and rows show their
  prerequisites ("After #N"). Long issue titles wrap to two lines at every
  width. **Release dependents** is now **Start #12, #13**, and a Skip that
  leaves dependents waiting reads **Skip (keep #12 waiting)**. Blocked
  reasons are shown in plain words.
- **One format for times, counts and repositories; phone fixes**: times use
  one style across the UI: `5m ago`, `2h ago` or `3d ago` for the last seven
  days, then a date such as `Nov 2, 2026`, with the full local time in the
  tooltip. Counts have thousands separators, and completed or merged items
  are grey everywhere. Repositories show as one chip with the short name and
  the owner in the tooltip. The LLM Log and MCP Log tables fit the pane, and
  wide Analytics tables keep the first column pinned. On touch screens,
  small controls get a 32 px tap area and global search drops its keyboard
  hints. In a short window the task page uses a one-line header so more of
  the timeline shows.
- **Run summary picked when the last message is not one**: when a
  successful issue run or PR implementation follow-up ends with more than
  one assistant message and a **Summarization model** is set, one small call
  to that model picks which of the last six messages is the summary. The
  completion comment and the commit subject both use the pick. If the model
  finds none, the comment says "The agent did not provide a summary." and
  the commit subject falls back to the issue title (`fix(ai): Resolve issue
  #N - <title>`) or "Apply follow-up changes from PR comment". A timeout
  (30 seconds), error or invalid answer keeps the last message, as before.
  The call is logged as execution type `summary-selection`. Without a
  Summarization model, nothing changes.
- **One CI-failure comment per commit**: with **Auto CI follow-up** on,
  another check failing on the same head commit is added to that commit's
  existing "CI failed" comment instead of posting a new comment, so it
  starts no second follow-up, and editing that comment does not restart the
  running one. This is best effort: two failures delivered at almost the
  same moment can still post two comments, or the later edit can drop the
  earlier check, and if the comments cannot be read or edited ProPR posts a
  new comment rather than drop the report. The comment's `Commit:` now links
  to the commit, and a separate `Run:` line links to the job run.

### Deprecated

- **Claude Sonnet 4.5**: Anthropic retires `claude-sonnet-4-5-20250929` on
  2026-11-30. It stays selectable until then; from that date, Claude runs
  launched with a saved Sonnet 4.5 selection, alias or `llm-claude-sonnet45`
  label use Claude Sonnet 5.5.
  Opus 4.5 and Haiku 4.5 are unaffected.

### Fixed

- **Repository filters only reach repositories this instance configures**:
  the `repository` filter of the stats, cost, review-score, dashboard, task,
  pull request score, to-do, media, planner draft and goal list routes
  matches a configured repository
  in any capitalization (`integry/PROPR` finds `integry/propr`) and answers
  404 `REPOSITORY_NOT_ACCESSIBLE` for one that is not configured or that the
  caller cannot read, instead of an empty 200. `all` keeps working.
- **Goals no longer expose host paths**: goal responses no longer carry
  `worktreePath`, the goal's worktree path on the API host.
- **API errors are JSON, with basic security headers**: a malformed,
  undecodable, oversized or wrongly encoded request body, an unknown route and
  any unhandled error now get a JSON `{ "error", "code" }` response with the
  right status (400, 413, 415, 404, 500) instead of Express's HTML page, which
  outside production included a stack trace and container paths. Responses no
  longer send `X-Powered-By`, carry `X-Content-Type-Options: nosniff`, send
  `Access-Control-Allow-Credentials` only to an allowed `Origin`, and 401s
  carry `WWW-Authenticate: Bearer`. `GET /api/activity` answers 400 for a
  `limit` outside 1–200 or a negative or non-integer `offset` instead of
  returning the whole log or a 500; the GitHub branch and workflow proxies
  answer 400 for an invalid owner or repository name; `GET
  /api/agent-definitions/templates` serves the template catalog like
  `/api/automation-definitions/templates`; and `GET /api/task/{id}/history`,
  `/live-details` and `/file-changes` answer 404 for a task id ProPR does not
  know instead of an empty, pending-looking task.
- **PR status line and review digest wording**: the status line no longer
  counts skipped checks as passed (`checks: 35 passed, 12 skipped`), its
  update time carries the date (`updated Nov 16 13:59 UTC`), a review below
  the goal reads as one score (`⚠️ Needs you · review 6/10, goal 8`), and a
  running loop names itself once (`🔨 Ultrafix cycle 3 of 10`). A cancelled
  check run is no longer reported as failed: one that a newer run of the same
  check replaced (a re-run job, or a newer run of the same workflow; a
  same-named job of another workflow does not count) is left out, and one
  nothing replaced shows as cancelled and keeps the pull request at
  `needs_attention`. A check cancelled before its matrix expanded
  (`${{ matrix.platform }}`) counts as replaced only by a newer run of the
  same workflow, and names that still hold `${{` are never listed. When only check counts change, the body is edited
  at most once every 30 seconds; a change of state is still written at once.
  The review digest leaves out the Validation evidence section when no
  validation command is configured or ran, and acceptance-criterion evidence
  keeps its own inline code instead of showing literal backticks. The PR
  status docs now say that a merge made on GitHub while the title has the
  status slot keeps it in GitHub's default merge commit message.
- **Epic progress counts plan issues, and every epic comment shows the same
  count**: "N of M issues merged" now counts the plan's issues whose pull
  request is merged into the epic branch. A pull request without a plan issue
  (a fix opened by hand into the epic branch) no longer changes N or M, two
  pull requests for one issue count it once, and an issue closed as not
  planned leaves M and, on the next update, the epic body's issue list and
  `Fixes` lines. The progress comment, the "Epic ready for final merge"
  comment (`All N issues have been merged`), the status line and the title
  use the same numbers, and a merged epic's progress comment no longer shows
  a progress bar and `⏳ 75%` next to "merged".
- **Connected apps page shows a full page of apps**: `/mcp/apps` counted
  revoked and expired grants towards each page of 50 and hid them afterwards,
  so an account that had reconnected apps many times saw one or two apps per
  page. Pages now hold 50 active apps.
- **Consent shows that it is working**: after **Allow selected access** or
  **Deny** the MCP consent page shows a progress message, relabels the button
  and ignores a second click, instead of looking unchanged until the app
  takes over.
- **CI runs on Ubuntu 24.04 again**: hosted Linux jobs name `ubuntu-24.04`
  instead of `ubuntu-latest`, which GitHub moved to Ubuntu 26.04. The desktop
  RPM build fails under that image's `rpmbuild`, so two desktop tests failed
  in every full test suite run.
- **MCP-created plans open in Studio at Review**: `create_plan` called with
  plan items stored the draft as `draft`, so Studio opened it at Define and
  showed no issues until it was published. A draft created or updated with
  plan items is now stored as `review`; prompt-only drafts stay `draft`. A
  migration moves existing drafts that already hold plan items to `review`.
- **CI: Chromium install no longer hangs for an hour**: on GitHub-hosted
  runners `scripts/ci-install-chromium.sh` bounds apt with
  `Acquire::Retries=3` and 30-second HTTP/HTTPS timeouts, limits each
  `playwright install --with-deps chromium` attempt to 3 minutes and retries a
  timed-out attempt once. Any other failure still fails the step. Every
  workflow step that installs Chromium has a 10-minute `timeout-minutes`, and
  `.propr/setup.sh` bounds its browser download. The self-hosted path is
  unchanged.
- **Release: hosted UI deploy builds `@propr/shared` first**: the v0.9.1
  release published everything except app.propr.dev, because the
  `Deploy hosted UI` job ran `npm run build -w propr-ui` after a clean
  `npm ci`, where `packages/shared/dist` does not exist yet. The deploy steps
  now live in a reusable `.github/workflows/hosted-ui-deploy.yml` that builds
  `@propr/shared` before the UI, and `npm run deploy:hosted-ui` does the same.
  Maintainers can (re)deploy an already-published release by dispatching that
  workflow from `main` with `release_tag` (for example `v0.9.1`). It checks out
  the tag, confirms `package.json` has the tag's version, deploys with the
  pinned wrangler and verifies the served bundle. Re-running the failed job of
  a tag run reuses the tag's broken workflow, so it cannot fix that release.
- **A PR command that could not start now says so**: a `/fix`, `/review`,
  `/ultrafix`, `/switch` or `/use` comment that failed before any work began
  (most often because the worker's worktree disk was below
  `WORKTREE_ADMISSION_RESERVE_BYTES`) used to look ignored on GitHub. Once
  its queue retries are spent, ProPR now comments `❌ ProPR could not start
  on …` on the pull request with the cause: for disk pressure, free space on
  the worker host; otherwise the sanitized error. The comment marks the
  command as processed, so post it again once the cause is fixed.
- **Automation agents can reach ProPR's MCP server**: agent containers
  carrying a run-scoped MCP grant were started on Docker's default bridge,
  where the default `http://api:4000/api/mcp` does not resolve, so the
  `propr` tools were silently unavailable. In the bundled Compose stack such
  containers now join a new API-only network, `<project>_propr-agent-mcp`,
  which gives no access to Redis or the other services on `propr-net`;
  recreate the API service when upgrading. Elsewhere, set
  `PROPR_AGENT_DOCKER_NETWORK`. The worker logs a warning when a grant ends
  without a single recorded MCP call.
- **Fork pull requests get CI follow-ups, Ultrafix check handling and
  auto-merge**: GitHub links no pull request to a fork's head commit, so
  failed checks on fork PRs were never matched to their PR. ProPR now scans
  the repository's open pull requests for the head SHA (up to 500).
- **Epic queue releases the finished issue's labels**: when an epic queue
  advances, it now removes the trigger and `-processing` labels it applied
  to the finished issue. It waits only while that issue's worker task is
  still running, so a stopped run or a PR merged by hand no longer blocks
  the queue. A run that ends without changes and fails to remove its trigger
  label is finished later (labels, comment, plan status) by a retry or a
  daemon sweep every 5 minutes, so the next epic issue still starts.
- **Releasing a held follow-up whose worktree folder is gone**: when the
  folder had been deleted and its Git registration was already detached,
  release was refused with `worktree_holds_unpublished_work` even though the
  branch was free. Such a release now succeeds.
- **Repository indexing status no longer sticks at "indexing"**: the status
  was written after the job was queued, so a quick incremental index that
  finished in the meantime was shown as still indexing. It is now written
  first. A request the queue rejects restores the previous status, so the
  next full reindex isn't turned into a resume.
- **Web UI fixes**:
  - Text you select in an automation run report, task detail, goal, Studio
    or Inbox preview is no longer dropped by a background refresh: Markdown
    is no longer rebuilt when nothing changed, and a finished run is loaded
    once.
  - Analytics → Repository performance counts only queued and running tasks
    as "In progress". Cancelled, skipped and superseded tasks are under a
    new **Other** column, and the per-repository success rate uses the same
    rule as the page header.
  - **Add skill** shows "Confirmed import commit" only for a full commit
    that was checked against the repository.
- **Bot comments say what failed**: "⚠️ Review output was invalid." now
  says whether the output could not be parsed, was empty, or cited files the
  pull request does not change, and no longer offers `/fix`; "❌ Review
  failed." always gives a reason; the parent comment's "Posted N reviews"
  leaves out failed reviews and marks their links "(failed)". Issue and
  follow-up failure comments open with a plain cause ("Provider
  authentication failed.", "The agent process stopped unexpectedly.", "The
  run timed out.") and a task link, drop "Comment ID: 0" and "Please check
  the logs", and show an upstream HTML error page as its status
  (`HTTP 403`). Completion reports no longer show a `<synthetic>` model or
  zero token and cost lines. New pull request bodies carry one **View task**
  link instead of the Detailed Logs and Latest Conversation Messages blocks.
- **Ultrafix no longer ends a running loop as failed**: the sweep that
  recovers stranded Ultrafix loops could miss a review that was just
  queued, waiting for agent capacity or in a queue state it did not scan,
  re-arm the loop and supersede that review, so the loop ended as failed
  right after CI passed. Each queued step is now recorded and looked up
  before the sweep acts, and a step that is still live is left alone. The
  "stopped before reaching its goal" comment for repeated step failures
  names that cause instead of "Max cycles were exhausted", and the `ultrafix`
  label is now removed on every failed finish, including "CI did not
  settle". A step the worker refuses for lack of disk space no longer counts
  as a failed step: Ultrafix posts one "⏳ Ultrafix is waiting for free disk
  space on the worker" comment instead of a "could not start" comment per
  attempt, and retries the same step after 2, 5, 10, 20 and 20 minutes. If
  every retry is refused, the loop stops with a comment that says the worker
  had no free disk space and gives the last score and the cycle it stopped
  in. Other work that pushes a new commit in the meantime replaces the
  waiting step.
- **Ultrafix stop comments and multi-model goals**: the "stopped before
  reaching its goal" comment, including the "CI did not settle" one, now
  gives the score of the loop's last review (`Last score: 6/10`) instead of
  `unknown` when the loop stopped after a fix, and says `Stopped in cycle 5
  of 10.`, the same count the PR status line shows. A leftover `ultrafix`
  label is removed when the pull request is merged or closed. When a cycle
  is reviewed by several models, the cycle reaches the goal only if every
  reviewer meets it without blockers, instead of whichever review was posted
  last.
- **Epic queue keeps order around skipped issues**: an issue behind a
  skipped issue is no longer reported ready ahead of unfinished earlier
  issues: the skip passes its dependents on to its own prerequisites, so the
  issue is `waiting` on the unfinished one. In a sequential queue no issue is
  ready while an earlier one is neither done nor skipped.
  `GET /api/planner/drafts/{id}/issues` adds an `execution` object per issue
  (queue `state` including `skipped`, `schedule`, `dependsOn`, `waitingOn`,
  `waitingOnSkipped`, `skipSatisfiesDependents`; `null` outside the
  execution), answers 400 for a negative or non-integer `page` or a `limit`
  below 1, and is now in the OpenAPI spec.
- **Older image on a newer database says so**: starting a ProPR version
  older than the one that last migrated its database now stops with "This
  database was migrated by a newer ProPR version (N newer migrations,
  latest: <name>). Start that version or newer, or restore a backup taken
  before the upgrade." and exit code 1, instead of knex's "migration
  directory is corrupt" error and a stack trace.
- **MCP results agree with ProPR's own records**: every tool result now
  writes time fields (`*_at`, `*At`, `timestamp`, `*Time`, `since`, `until`)
  as ISO 8601 UTC with `Z`, instead of a mix of SQLite text, zone-less ISO
  strings and epoch milliseconds. `get_goal` and the goal REST routes report
  a pull request ProPR saw merge as `merged` and no longer count it in
  `artifactStats.openPullRequests`; `get_task_submission` and
  `list_task_submissions` report the task's stage once it runs instead of
  staying `queued`; `list_tasks` fills a missing agent, with the model it
  ran, from the execution record; and `list_plans` rows carry
  `pull_requests_truncated` when their short pull request list leaves some
  out. A `cursor` that `get_pull_request_discussion` did not return fails
  with `CURSOR_INVALID` (400) instead of `INTERNAL_ERROR`, an unknown pull
  request number is `NOT_FOUND`, a missing or doubled exactly-one-of argument
  (`list_visual_previews`, `get_comment_attachment`, `get_agent_activity`) is
  `INVALID_INPUT`, and an absolute or `..` `path` for `get_task_changes` is
  `INVALID_PATH`. Summaries count what the tool listed (`3 pull requests in
  this page.`) rather than another array in the result. `links.ui` points at
  a `FRONTEND_URL` page, GitHub or the artifact viewer; without
  `FRONTEND_URL`, results that are not a task, plan, goal or submission omit
  it instead of linking to the API origin.
- **MCP activity covers every granted repository**: `get_current_activity`
  and `get_recent_activity` read up to 100 repositories instead of silently
  stopping at 20, report `repositoriesNotScanned`, and say in their summary
  when some were not scanned. `list_pull_requests` still scans 20 per call,
  but only repositories in the grant count towards them, and
  `nextRepositoryOffset` (passed back as `repositoryOffset`) reaches the rest.
- **MCP results keep numeric token fields**: result redaction no longer
  drops a field whose name contains `token` when it holds only numbers,
  booleans or null, so token counts and token settings come back as the
  REST API returns them. String values under such keys are still removed.
- **CLI help, responses and settings**: `propr --help` lists every command
  and subcommand (including `stats`, `pr`, `events`, `setup`, `connect`,
  `goal attention|continue|wait`, `plan generate|finalize|issues`), `propr
  help task list` shows that subcommand's help, `-j` works wherever `--json`
  does, `events` takes `-l` for `--limit` and both `stats` subcommands take
  `-p, --project`. Help examples name current model ids. An HTML page,
  non-JSON body or malformed JSON from the remote, including error pages,
  now fails with "The remote did not return a ProPR API response" and exit
  code 1 instead of being read as data. `propr task get` on an unknown id
  prints "Task not found" and exits 1. `propr login` checks the token
  against `/api/auth/user` when a remote is set, and does not save a token
  the remote rejects. `plan list` takes `--limit` (up to 100) and
  `--offset` and prints the next-page command; `repo list` gains a **PR
  title status** column; `remote-status` shows indexing and no longer
  crashes on a partial response. `propr setting get` and `propr setting
  update` now handle `agent_run_usage_pause_percent` (50-100).
  `find_setting` ignores accents, matches plurals, finds the token-outlier,
  usage-pause, pause-when-unproductive, held follow-up and extension library
  settings, and returns nothing for a query in a script no setting uses.

### Security

- **picomatch denial of service (GHSA-fc5q-39xc-vjpf)**: every published
  `picomatch` up to 4.0.7 compiles single-branch repeated extglobs such as
  `+(*)` or `+(*a)` to regexes that backtrack exponentially, and there is no
  fixed release. Both picomatch lines now install from reviewed, vendored builds
  with a guard that matches such extglobs as literal text: `vendor/picomatch`
  (4.0.7, for `vite`, `vitest`, `tinyglobby` and the other `picomatch@4`
  users) and `vendor/picomatch-v2` (2.3.2, for `micromatch`, `anymatch` and
  `readdirp`, which `fast-glob`, Repomix and `chokidar` use). Both builds also
  remove backslashes in a single pass, so a pattern with many unclosed `[`
  no longer takes time that grows with the square of its length. The runtime and
  desktop packaging audits pass again without an audit exception; see
  [dependency audit exceptions](docs/dependency-audit-exceptions.md).
- **hono and `@hono/node-server` advisories**: `hono` moves from 4.13.12 to
  4.13.18 and `@hono/node-server`, which the MCP SDK uses, from 2.1.5 to
  2.1.8, past advisories published against the earlier versions.

## [0.9.1] - 2026-11-01

### Added

- **macOS desktop preview releases without an Apple Developer account**: a new manual, main-only
  `desktop-macos-preview.yml` workflow builds unsigned ProPR Desktop DMG and ZIP packages for Intel (`x64`) and Apple
  Silicon (`arm64`) on native macOS runners. It builds from a frozen `source_revision`, pins the `propr/app`, `propr/ui`
  and `propr/agent` runtime digests, and applies the existing local ad-hoc signature on arm64. It runs the existing
  unsigned-package validation and native lifecycle checks, and writes `SHA256SUMS` plus a GitHub build provenance
  attestation for every asset. It stages a draft first, then publishes it as a GitHub pre-release (never the latest
  release) through the protected `desktop-macos-preview-publication` environment, tagged
  `desktop-macos-preview-v<version>-<commit>`. The workflow uses no secrets, and these builds never self-update. The
  [desktop guide](docs/docs/operations/desktop-application.md#macos-preview-builds) explains where to download them and
  how to verify them with `shasum -a 256 -c` and `gh attestation verify`. The Linux preview now binds its identity with
  the same shared script.
- **Hosted UI release deploy**: the release workflow now deploys
  `app.propr.dev` (the `propr-hosted-ui` Worker) after the GitHub release is
  published, for tag pushes and manual releases. Until now it was deployed only
  by hand, so v0.9.0 left it on 0.8.15. The new job builds `propr-ui` from the
  exact release ref and runs `wrangler deploy` in the protected
  `hosted-ui-production` environment, the only place the Cloudflare token
  lives. It then checks that the served bundle contains the released version.
  If the environment secrets are missing, it skips with a notice instead of
  failing the release. `npm run deploy:hosted-ui` still works for manual
  deploys. `scripts/setup-hosted-ui-environment.sh` creates the environment and
  stores its secrets. Token scope and setup are in Operations > Hosted UI
  Release Deploy.

### Changed

- **Bundled Claude Code 2.1.316 and Codex 0.166.0**: the `propr/agent` image
  moves from Claude Code 2.1.293 and Codex 0.160.0. The flags, stream-json and
  `codex exec --json` events, app-server goal calls, log locations and
  context windows ProPR relies on are unchanged. Codex runs on ProPR's OpenAI
  provider now pass `daybreak=false`: Codex 0.163+ refuses to start `exec` when
  a mounted `config.toml` has Daybreak on for any provider but the built-in
  `openai` one. Claude Code transcripts also record each API request's system
  prompt and tools, so `~/.claude/projects` grows faster.

### Fixed

- **Demo mode shows the whole product again**: with `PROPR_DEMO_MODE=true` the demo
  visitor is a read-only viewer of every instance permission, so Access, the AI
  agents page, MCP logs and every Settings category render as they do for an
  administrator. The viewer permissions authorize `GET`/`HEAD` only and only while
  demo mode is on; writes are still refused with `405 DEMO_MODE_READ_ONLY`.
  Management reads that would probe live installation state (Agent Tank status
  and history, runtime packages, agent images and versions, login sessions,
  visual preview credentials, follow-up handoffs) answer `403
  DEMO_MODE_LIVE_DATA_UNAVAILABLE`. Goals list every goal of the demo
  repositories, and the Inbox shows a representative Inbox from the curated
  database, limited to the demo repositories and without host health events.
- **Agent image on rootless and restricted Docker hosts**: `propr/agent` (and the
  managed preview agent image) no longer contains overlayfs whiteouts. Earlier
  images carried about 150 opaque-directory markers (`.wh..wh..opq`) in the
  system-package layer, which hosts that cannot set trusted overlay xattrs refuse
  to unpack: for example OrbStack or Docker 29 with the containerd image store
  failed with `failed to convert whiteout file "etc/bash_completion.d/.wh..wh..opq":
  operation not permitted` (#3399). Some builders mark every directory a layer
  creates as opaque, COPY destinations included, so Dockerfile.agent now
  assembles the image in internal stages and publishes it as a single layer
  (`FROM scratch` + `COPY --from=agent-image-build / /`) with the image config
  re-declared exactly. The Node base is pinned to `node:22.23.4-bookworm-slim` so
  the re-declared `NODE_VERSION`/`YARN_VERSION` stay exact. The image content is
  unchanged, but it no longer shares layers with a locally pulled `node` image or
  with other agent bundle tags, so pulling a new bundle downloads the whole image. The release, preview-agent and
  restricted-network smokes now `docker save` the built image and fail if any
  layer contains a `.wh.` entry (`scripts/check-image-whiteouts.sh`).

### Security

- **minimatch denial of service (GHSA-g3hv-75wg-m249)**: Repomix context
  packing and the desktop packager's `@electron/asar` now resolve `minimatch`
  11.0.3 (and `glob` 14.0.3) through scoped npm overrides. The runtime and
  desktop packaging audits pass again without an audit exception. Dev-only
  tooling (ESLint, nodemon, the deb/rpm makers) still uses older minimatch until
  those upstreams update; see
  [dependency audit exceptions](docs/dependency-audit-exceptions.md).
- **joi denial of service in the docs build (GHSA-4528-x5fx-h6hg)**: the
  documentation site's build tooling now resolves `joi` 17.13.9. Only the docs
  build used the affected version; the runtime packages and images never did.

## [0.9.0] - 2026-10-30

Covers every change merged since v0.8.15. This section records delivered source
changes; it does not announce published packages, images, desktop installers or a
release tag. The [coverage audit](docs/release-0.9.0-audit.md) covers changes
through `de0c884b6`. Changes that break a v0.8.15 contract are marked
**Breaking**; a contract change to an interface added since v0.8.15 is marked
**Contract change**.

### Added

- **Goals and native execution**: launch long-running objectives with Claude Code,
  Codex or Antigravity, follow their progress and artifacts, and send corrective
  inputs. Antigravity runs goals through its built-in `/goal` command; inputs,
  pauses and model changes are applied at the next finished step and the same
  conversation resumes. Pause/resume/cancel controls and capability-aware input
  delivery preserve work across execution boundaries. Goal timelines show operator
  corrections verbatim, and published checkpoints render as a `CHECKPOINT` card
  instead of raw JSON.
- **Goal CLI, blockers and waits**: the `propr goal` command group covers
  `capabilities`, `create`, `list`, `inspect`, `input`, `inputs`, `pause`,
  `resume`, `cancel`, `model`, `attention` and `wait`, with `--json` output and
  idempotent retries. Goals that need you (a confirmed pause, or a Codex question
  or approval) appear as durable blockers in the goal console's **Needs you**
  panel, the goal list, the dashboard, `propr goal attention` and MCP
  `list_goal_attention`, each naming the action that resolves it; ProPR never
  approves on your behalf. MCP `wait_goal` and `propr goal wait` wait with a
  finite deadline for a confirmed state or a new checkpoint, and a resumable
  cursor means a reconnect never misses or repeats a transition. MCP
  `create_goal` accepts `ultrafix` and `maxParallelTasks` (default 1 over MCP).
- **Automations**: saved prompts that run on demand or on a UTC cron schedule
  (15-minute minimum) and produce a free-form Markdown report. Create them on the
  **Automations** page (old `/agents` links redirect), trigger them with **Run
  now**, `POST /api/automation-definitions/:id/runs` (with an
  `Idempotency-Key`), MCP `trigger_automation_run` or `propr automation run
  --wait`, and read the report in the UI, over MCP or with `propr automation
  report`. Each run is an isolated ProPR
  task that never commits or pushes, with up to 10 repositories read-only,
  optional web access, up to 10 input files and up to 5 previous reports as
  context. Autonomy is **Dry run** (report only, the default), **Preview +
  approve** (an acting step waits for your approval, with an Inbox notice) or
  **Auto**. The acting step works only through ProPR MCP tools with a
  short-lived grant limited to the automation's repositories; it can create
  tasks, plans, goals, to-dos and PR comments, and cannot merge, deploy, change
  settings or trigger other automations. Acting and ProPR tool access need
  Claude Code or Codex. Unattended runs are skipped or deferred when Agent Tank reports
  usage at or above `agent_run_usage_pause_percent` (default 90%); missed
  schedule slots coalesce into one run. New MCP tools:
  `list_automation_definitions`, `get_automation_definition`,
  `get_automation_definition_contract`, `list_automation_runs`,
  `get_automation_run`, `trigger_automation_run`, `approve_automation_run` and
  `reject_automation_run`; the `/api/agent-definitions` and `/api/agent-runs`
  routes and `*_agent_*` tool names remain as deprecated aliases. New optional
  environment variables
  `PROPR_INTERNAL_API_URL` and `PROPR_AGENT_MCP_URL`. See the
  [Agents guide](docs/docs/features/agents.md).
- **New Task**: launch a single instruction against a repository without planning
  a multi-issue project. New Task and New Goal share one dialog with a **Prompt**
  field, docked attachments and collapsed **Advanced Options**; New Task
  preselects your last repository, agent and model, and repository pickers list
  starred repositories first. Repository and to-do shortcuts prefill the request,
  attached images are embedded in the created GitHub issue, and the resulting
  issue, task and pull request remain traceable.
- **Plan revision history**: inspect saved plan snapshots and restore a prior
  version; each revision is labelled **Generated**, **Refined**, **Manual edit**,
  **Restored** or **Renamed**. Refinement retains the complete plan and rejects
  partial output instead of overwriting the plan with a fragment; file-based
  generation validates every issue before accepting output, with guarded syntax
  repair when needed.
- **Sequential epics**: **Implement Epic** in the UI, CLI, API and MCP
  `implement_plan` queues the selected issues in publication order, runs one at a
  time and advances durably after each merge. Over MCP the default holds a failed
  or closed head until it is fixed and merged, `epicAdvanceOn: "terminal"` moves
  past it, and `epicExecution: "parallel"` restores fan-out and multi-model
  comparisons. Pause/resume holds and releases the next issue. Plans already
  running at upgrade have no queue; restart them from their next pending issue.
- **Inbox, PWA and Web Push**: install the web app, opt into browser notifications,
  choose personal categories and quiet hours, and suppress repository notifications
  without stopping automation. Inbox opens the relevant task, plan or goal and
  supports paging and synchronized dismissal.
- **Authenticated MCP**: administrators enable the server and bound its scopes;
  users consent to repositories and manage connected apps. Operator tools cover
  current/recent activity, goals and corrective inputs, plans, tasks, PRs and
  review control. Status filters and a payload-free administrative access log
  make activity easier to inspect. One-off MCP tasks support explicit Ultrafix
  and auto-merge options with the corresponding scopes.
- **MCP tools**: `list_operations` and a receipt lifecycle (`accepted`,
  `running`, `completed`, `failed`, `cancelled`) followed through to completion,
  including `/review`, `/fix` and Ultrafix progress; `get_work_overview` for
  running and recent tasks with their PR checks, review and Ultrafix state;
  `list_task_submissions`; `start_ultrafix`; `review_pull_request` with one or
  up to 8 review models; `generate_repository_improvements` for the **Improve**
  tab; `search_repository_files` (semantic or literal) and
  `read_repository_file` to find and read code without cloning;
  `list_visual_previews`, `get_visual_preview` and `get_comment_attachment` for
  images on tasks, PRs and comments; `get_trigger_access_configuration` and
  `update_trigger_access_configuration`; and `list_docs`, `get_doc`,
  `search_docs` and `find_setting`, answered from the documentation bundled with
  the running version. A generated "Where each setting lives" docs page uses the
  same settings catalog.
- **HTTP API reference and `@propr/client`**: an OpenAPI 3.1 spec generated from
  the API route registry, with each route's authentication and required
  permission and a common error envelope (`code`, `message`, `hint`), rendered as
  an "API reference" page under Operations in the docs. `@propr/client` gains
  typed task and task submission methods, generated `ProprApi.*` types and a
  README covering authentication, examples and Socket.IO events.
- **Desktop application**: browser-approved pairing, saved accounts and instances,
  guided local setup on Linux and on macOS with Docker Desktop, connection
  diagnostics, native menus and notifications, and separate
  application/runtime version displays. Linux/macOS packaging and Linux preview
  verification are present; Linux previews embed a digest-pinned managed agent
  image built from the same commit. Distribution remains subject to the
  documented release gates, Windows package validation remains paused, and agent
  tasks run on amd64 only.
- **Visual previews**: repository capture settings, GitHub attachments, optional
  Plus managed originals, task/goal galleries and zoomable image viewing. Private
  PR images use authenticated media access in web and desktop.
- **Synthetic pools**: virtual models route among direct agent/model members using
  priority tiers, usage limits, scheduling and failover.
- **Repository workflow file**: an optional `.propr/workflow.yml`, read from the
  base-branch commit for every implementation and PR follow-up, defines lifecycle
  hooks (`after_create`, `before_run`, `after_run`, `before_remove`), an
  instructions file appended to prompts, `validation` commands whose results are
  added to the completion summary, preview types, `limits.max_parallel_tasks`,
  `limits.max_cost_usd`, `auto_merge` and `network`. An invalid file fails the
  run before the agent starts. `propr init` scaffolds a commented example, and a
  JSON schema is published for editors.
- **Pull request templates**: an optional `.propr/pr-template.md` shapes the
  title and description of the pull requests ProPR opens, with sections such as
  `title`, `summary`, `run` and `trailer` and `{{placeholder}}` substitution.
  Untrusted values are sanitized and HTML-escaped. Without the file, ProPR adds
  the repository's GitHub pull request template under its own summary (per
  repository, on by default: `propr repo toggle --no-github-pr-template`).
  `propr repo validate` checks a template locally. A template that cannot be read
  or rendered falls back to the default description and never fails a run.
- **Auto-merge policy with protected paths**: an `auto_merge` block in
  `.propr/workflow.yml` (`enabled`, `method`, `protected_paths`, with `.propr/**`
  always protected) gates every point where ProPR arms GitHub auto-merge or
  merges an `auto-merge` PR. The policy is read from the base branch and the
  changed files from a fresh GitHub fetch, and anything unreadable means no
  auto-merge. A skip is recorded with a reason code, commented on the PR and
  leaves the label for a person; a new head that violates the policy disarms
  auto-merge ProPR armed. A skipped Epic head waits for a human merge.
- **Per-run spend caps**: a run whose estimated cost reaches its cap is stopped
  while it executes and its partial work is published. The cap comes from a
  per-task `maxCostUsd` (task submissions, MCP `create_task`, `propr issue
  implement --max-cost`), then `limits.max_cost_usd` in `.propr/workflow.yml`,
  then the instance `default_max_cost_usd`. It covers implementations,
  follow-ups, `/fix`, Ultrafix cycles and reviews; retries share the budget.
  Capped runs end with `cost_cap_exceeded`, notify the Inbox and comment on the
  issue or PR, and task details show spend against the cap.
- **Agent watchdog**: an agent that produces no output for 10 minutes (30
  minutes while a tool runs silently), or streams 50 consecutive whitespace-only
  deltas, is stopped instead of holding its worker slot until the 24-hour
  timeout. Partial work is published, the task ends `stalled` or
  `degenerate_output`, and the Inbox and GitHub comment explain the stop.
  Thresholds are instance settings under **Settings → Sandbox & Network →
  Agent watchdog** and apply to the next run.
- **Automatic replacement runs**: an issue task lost with its worker gets one
  replacement, and a run that ends on a transient provider error (5xx,
  overloaded, connection reset) gets up to `max_provider_replacements` (default
  2). Replacements reuse the agent, model and overrides, continue the pushed
  branch and receive what remains of the spend cap; user and withdrawal
  cancellations, timeouts, watchdog and spend-cap stops and goal tasks are never
  replaced. Task details show "Attempt N of M", the Inbox shows one
  "Replacement started" card, and the final failure comment links every attempt.
- **Push salvage and rejection diagnosis**: when the final push of a run fails,
  ProPR retries with a fresh token, then pushes to a
  `refs/propr/rescue/<taskId>` ref, then writes a git bundle under
  `<DATA_DIR>/rescue/`, then keeps the worktree, so the agent's commits are never
  lost. The rejection is classified (`push_protection` with GitHub's unblock URL,
  `ruleset_or_branch_protection`, `non_fast_forward`, `auth`, `network`,
  `unknown`) and shown with the exact recovery command in task details,
  `propr task get` and the failure comment. An issue run whose push fails now
  ends failed. Rescue refs and bundles are pruned after
  `PUSH_RESCUE_RETENTION_DAYS` (default 14).
- **Restricted network mode**: an optional `restricted` mode starts agent
  containers with `--network none`; their only route out is a per-run HTTP/HTTPS
  allowlist proxy on the worker, reached through a Unix socket. No privileged
  containers, `NET_ADMIN` or iptables are needed. The default allowlist covers
  the agent's provider API, GitHub, npm and PyPI; the instance and each
  repository's `network.allow` add exact hosts, `*.domain` wildcards or
  `host:port`. DNS resolves on the worker, and loopback, private and link-local
  addresses (including cloud metadata) are refused unless the instance lists
  the IP. The instance sets the default mode (`open` by default) and can
  enforce restricted mode across repositories (**Settings → Sandbox & Network →
  Agent network**, `propr setting update`, MCP `update_execution_settings`). Issue
  runs, PR commands, reviews, goals and indexing are covered; Automation runs
  follow restricted mode only when the instance enforces it, and plan generation
  is not covered. Each restricted issue, PR, review or goal run records one
  timeline event listing every denied host. Claude Code, Codex, OpenCode and
  Vibe run behind the proxy; Antigravity falls back to open networking with a
  warning, or is refused when restricted mode is enforced.
  Requires a Linux Docker host that shares `PROPR_EGRESS_SOCKET_DIR` with the
  worker; the bundled Compose files and launcher mount it.
- **Ultrafix escalation**: an opt-in instance policy
  (`ultrafix_escalation_enabled`) raises the implementing model's reasoning
  effort one tier at a time when review scores stop improving for
  `ultrafix_escalation_patience` reviews, then hands off to the next model in
  `ultrafix_escalation_models`, skipping models Agent Tank reports at their
  usage limit.
- **Review scores and agent efficacy**: every `/review` and Ultrafix review with a
  parsed score is stored with the reviewer and implementer model, and PR merge
  outcomes are recorded. Analytics shows **Agent efficacy by model** (evaluated
  PRs, initial and final score, score delta, average runs to merge, merge rate),
  task details show a PR's score history, `propr stats review-scores` prints the
  summary, `GET /api/stats/review-scores` (and `.csv`) serves it, and MCP
  `get_pull_request` includes `scoreHistory`. Earlier scores are not backfilled.
- **Withdrawing work**: closing an issue or removing its trigger label cancels its
  queued and running implementation work, and closing a PR without merging
  cancels its follow-ups, reviews and Ultrafix loop. Webhooks act immediately,
  polling catches the rest, and workers re-check GitHub before starting.
  Withdrawal cancellations are terminal and never retried; reopen and reapply
  the label to restart.
- **GitHub App from the CLI**: `propr github-app create` registers a private
  GitHub App through GitHub's manifest flow, verifies the installation, writes
  the private key and `.env`, and configures direct webhooks and GitHub login;
  `propr github-app manifest` writes the files for manual registration, and
  `--no-browser` works over SSH. `propr setup` offers **Create it for me** for a
  custom App, with Connect remaining the default.
- **Bundled Agent Tank**: Agent Tank usage tracking has three modes, **Disabled**
  (default), **Bundled** and **External**. Bundled mode runs Agent Tank inside
  the agent image with nothing to install; external mode points at your own
  daemon. Set it in **Settings → Integrations & MCP → Agent Tank**, with
  `propr tank bundled|external|off` or MCP `update_provider_policy`. Existing
  settings migrate.
- **Agent Tank 0.10.0**: the bundled CLI moves to 0.10.0, and ProPR reads its
  canonical `{ "providers": [...] }` response format as well as the 0.9.x map,
  so an external daemon can be upgraded independently. Antigravity's separately
  tracked **Gemini 4 Argon** quota appears in the sidebar under its own
  *Gemini 4 Argon* group.
- **Agent Tank usage history**: a unified usage chart on the Analytics page
  plots every provider's session, weekly and per-model metrics over the last
  24 hours to 14 days, with provider and metric toggles. Hovering (or tapping)
  a metric in the sidebar Usage section opens a chart of that metric over its
  last two periods: 10 hours for a 5-hour session, 14 days for a weekly limit.
  History comes from an external Agent Tank 0.10+ daemon when it keeps one.
  Otherwise ProPR records its own, in a new `agent_tank_usage_history` table
  kept for 15 days, served by `GET /api/config/agent-tank/history`.
- **Epic merge progress**: when a child PR merges into an epic branch, ProPR
  updates a single "x of y PRs merged" tracking comment on the epic PR in
  place, and posts a one-time *Epic fully merged* confirmation comment once
  the final child PR has merged.
- **MCP `resolve_merge_conflicts`**: the MCP equivalent of typing `/merge` on a
  pull request. It posts the same `/merge` command, whose intake merges the base
  branch into the PR branch and resolves conflicts with an agent. It requires
  `expectedHead` (a moved head fails with `STALE_HEAD`) and an `idempotencyKey`,
  refuses a PR without a ProPR processing label with `PULL_REQUEST_NOT_MANAGED`,
  and returns a durable receipt that `get_operation` follows to the merge task.
  `update_pull_request_branch` is unchanged and still covers the clean case
  GitHub can update itself.
- **Claude Haiku 5.5**: added to the Claude model catalog
  (`llm-claude-haiku55`, 1M context) and made the target of the plain `haiku`
  alias. The bundled Claude Code CLI moves to 2.1.293, the first release that
  serves Haiku 5.5. Agent health checks and the summarization and context
  analysis recommendations now prefer it. Existing agents gain the model on
  startup.
- **Gemini 4 Argon**: added to the Antigravity model catalog
  (`llm-antigravity-argon`, 1M context, low/medium/high reasoning) and
  recommended for plan generation and PR review. Gemini 3.8 Flash remains the
  Antigravity default. The bundled Antigravity CLI moves to 1.4.0, the first
  release that serves Argon. Existing agents gain the model on startup.
- **Antigravity CLI model IDs**: ProPR now launches Gemini 4 Argon, Claude
  Opus 5.5, Claude Sonnet 5.5 and GPT-OSS 120B with the IDs `agy models` lists
  (for example `gemini-4-argon-high` and `claude-opus-5-5-high`) instead of
  display names such as `Gemini 4 Argon (High)`. Runs that report either form
  are still matched to the requested model.
- **Auto CI follow-up**: an opt-in repository setting (**Repositories →
  Automation**, `propr repo toggle owner/repo --auto-ci-followup`) posts one
  comment per failing check on a PR's current head, naming the check, commit and
  failure output, and that comment starts follow-up work. Cancelled checks and
  gates that failed only because their shards were cancelled are not reported.
  While Ultrafix waits for CI, failures whose webhook was missed are recovered.
- **Continue a finished goal**: failed, completed and cancelled goals can be
  reopened with **Continue goal**, `POST /api/goals/:goalId/continue`, MCP
  `continue_goal` or `propr goal continue <goal-id> [message]`, on the same
  agent, branch, PR and session; the agent is told why the goal stopped. A
  merged PR continues on a fresh branch and draft PR, a closed one gets a new
  draft PR, and a removed worktree is rebuilt from the remote branch.
- **Agent extension profiles**: instance administrators manage MCP servers and
  skill bundles under **Settings → Agent Extensions & Packages**
  (`/api/instance/extensions/v1`), which also holds the agent MCP/skills
  configuration and **Agent runtime packages** previously under **Integrations
  & MCP**. Profiles are revisioned and scoped to agents and repositories, and
  New Task and Automations can select one for Claude Code or Codex runs. HTTPS
  MCP tools are allow-listed, operator stdio servers come from
  `PROPR_EXTENSION_CATALOG_FILE`, and skills are imported from a tar archive or
  a pinned GitHub commit. Skill runs need Docker Engine 25+.
- **Follow-up publication recovery**: when a worker dies while publishing a
  PR follow-up, ProPR resumes the missing publication step instead of losing or
  repeating it. Administrators inspect and act on held handoffs with `propr
  handoffs list|inspect|resume|release` or `GET /api/admin/followup-handoffs`
  and its `resume` and `release` routes (`instance.manage_runtime`); release
  never deletes retained files. A hold that can publish nothing more is released
  by a new PR comment or after `FOLLOWUP_HOLD_AUTO_RELEASE_HOURS` (default 24).
- **Desktop menus, shortcuts and sign-in**: on Linux the frameless window has
  an **Application menu** button (also `F10`/`Alt+F`); **File** adds New Task,
  New Goal, New Automation and New To-do, and every menu action has a shortcut.
  Desktop sign-in works with GitHub OAuth apps that expire user access tokens,
  renewing the token before it expires and asking you to sign in again only when
  the refresh grant is revoked or expired.

- **Task assignment**: tasks are assigned through their GitHub issue or pull
  request. Tasks shows an **Assignees** column and an **Assignee** filter
  (`?assignee=me|unassigned|<logins>`, `propr task list --assignee`, MCP
  `list_tasks`), and task details can change assignees (`GET`/`PUT
  /api/task/:taskId/assignees`). The opt-in `followup_requires_assignment`
  setting takes follow-ups on an assigned PR only from its assignees, and
  per-repository auto-assignment (`propr repo toggle --auto-assign`,
  `--auto-assign-to`, `--auto-assign-review`) assigns the PR when work
  finishes. Goals, plans, automations and to-dos show their creator.
- **Instance data**: administrators can download a one-time SQLite database
  export and review per-repository storage with guarded, confirmed cache
  cleanup under **Settings → Integrations & MCP → Instance data**, also served
  under `/api/instance/storage/v1`. Automatic idle-cache cleanup is opt-in.

### Changed

- **Navigation and dashboard**: The primary creation action follows the page: New Task by default,
  New Plan in Plans/Planner Studio and New Goal in Goals. Quick add to-do offers
  Add another after saving. Work and system navigation are grouped;
  Goals, repository settings and connected apps have revised layouts. The dashboard
  shows Needs attention, Happening now, Completed and Historical stats, with a
  repository filter and documentation-derived usage tips;
  Completed loads an entry's earlier updates when you expand it. The AI activity
  summary bar above the dashboard is experimental and off by default: enable
  **Dashboard AI summaries** under Settings → General → Experimental, next to
  Voice briefings. Each update is an LLM call on the summarization model; while it
  is off the dashboard shows no bar and requests no summary. `Cmd/Ctrl+K`
  opens a command palette with category tabs and a live preview pane. Lists
  share one loading skeleton. Broader reporting lives in Analytics. On phones the
  bottom bar is Dashboard, Tasks, **Create** (a sheet with New Task, Goal, Plan,
  Automation and To-do), Inbox and More.
- **Tasks console**: Tasks is one ledger with a row per task (status, agent,
  duration, score, a **Merged** state and a run-count chip summarizing earlier
  runs) and 25 tasks per page. From 1280px wide a task opens in a side pane
  (`?task=` survives reloads; `j`/`k` move between rows, `Esc` closes); the full
  task page lists every run in a timeline and switches screenshots, trace and
  changed files per run. Task details group metadata, list the largest file
  changes first and move **Delete** into the overflow menu.
- **Analytics**: one console with a timeframe selector (24 hours to all time,
  kept in the URL as `?period=`; the stats API accepts the same `period`). A
  totals band and a **Delivery** band (runs per task, first-time pass, time to
  merge, autonomy) sit over daily activity bars for runs and tasks, repository
  performance, a per-model table counting runs, task status and token
  consumption with cache hit rate and savings from caching. Rows open the
  filtered Tasks list or the LLM log. Token totals include cache tokens, and
  tasks are counted per issue or PR rather than per run. The dashboard's
  Historical stats use the same aggregation and window, so the figures match.
- **Planner Studio**: plans move through a **Define › Review › Execute** stepper.
  Define has a **Scope** control (**Focused**, **Expanded**, **Full Scan**) and a
  docked composer for task size, model and context export. Review adds a step
  tab bar, a collapsible, reorderable **Plan Outline** and a **Jump to task**
  sheet on phones. Execute toggles between **Epic PR** and **Individual Tasks**,
  shows issues in one matrix with per-row agent overrides, and **Queue
  Remaining** starts the first pending issue and chains the rest (individual
  tasks chain only with auto-merge on). Plan statuses are simplified, with
  "Ready for Review" now **In Review**.
- **Coding Agents screen**: compact model chips copy their alias on click,
  providers collapse, and **Log in**, **Edit path** and **Delete provider** moved
  into each provider's actions menu. Opening the screen checks each enabled agent
  with a short prompt to a cheap model (`POST /api/agents/:agentId/health`); a
  failing agent shows **Rate Limit Exceeded** with its quota usage,
  **Authentication Expired** with **Log in**, or **Agent unavailable**, and
  **Check again** reruns the check.
- **Live activity**: push-driven refresh, hidden-tab reconciliation, append-based
  logs, cached/coalesced reads and bounded output reduce polling and rendering work.
- **Review commands**: `/fix F20 S3 S5` can select findings and optional suggestions
  together, and `/fix all` selects every pending blocker and suggestion. Every
  review comment ends with a copyable `/fix F# S#` line to trim. Unknown or
  malformed identifiers reject the whole selection. `F#` and `S#` sequences
  persist independently per PR. Suggestions remain optional and do not extend
  Ultrafix or change score gates. Multiline instructions are preserved.
- **MCP behaviour**: tool failures return a structured error with `code`,
  `message`, `stage` and `retryable`, with secrets and absolute paths redacted.
  `expectedHead` is optional on `review_pull_request`, `fix_review_findings`,
  `run_ultrafix` and `comment_on_pull_request`; supplying it still rejects a
  moved head. `fix_review_findings` re-anchors findings onto a newer head like a
  typed `/fix`; it refuses only with `NOT_A_REVIEW`, `FINDINGS_UNAVAILABLE` (with
  a per-ID `reason`) or `FINDINGS_CODE_REMOVED`. MCP request bodies are limited
  to 1 MiB (larger ones get `413` before authentication). `merge_pull_request` names the failed precondition (for example
  `CHECKS_FAILING` or `MERGE_CONFLICT`). `publish_plan` accepts `resume: true` to
  continue a partly published plan. `delete_plan` deletes idle and finished
  plans without a revision and reports `PLAN_NOT_DELETABLE` separately from
  `STALE_REVISION`. An omitted Ultrafix goal now uses the instance
  `ultrafix_rating_goal` instead of 9.
- **CI cancellation**: an opt-in repository setting cancels only explicitly selected
  workflows on the exact PR head being replaced. Interrupted/no-change follow-ups
  retain restart obligations; closed PR cleanup uses the same opt-in policy.
  Per-repository non-blocking check patterns keep selected checks from delaying
  ProPR automation, Ultrafix and Epic advancement while preserving their visible
  GitHub results.
- **Agent models**: Claude Code adds Claude Opus 5.5 (the new default), Fable
  5.1, Sonnet 5.5 and Haiku 5.5, bundled at Claude Code 2.1.293. Codex adds GPT-6
  Astra (the new default), GPT-6.1 Sol, GPT-6 Sol and GPT-6 Luna on Codex CLI
  0.160.0. Antigravity lists one entry per model (Gemini 3.8 Flash by default,
  Gemini 4 Argon, Claude Sonnet 5.5, Claude Opus 5.5, GPT-OSS 120B) on
  Antigravity CLI 1.4.0, with a separate reasoning selector instead of
  effort-suffixed entries; saved suffixed selections
  and labels still resolve. OpenCode defaults to Big Pickle and lists the free
  models OpenCode CLI 1.19.5 serves: Beam Free, DeepSeek V4.1 Flash Free, Flint
  40B Free, GLM 5.3 Flash Free, MiMo V2.6 Flash Free, Nemotron 3.5 Lightning
  Free and Nemotron 3.5 Super VL Free. Mistral Vibe adds GLM 5.3 and GLM 5.2 on the same Mistral
  credentials (Vibe 2.25.8, Python 3.12). Older models remain selectable behind
  the legacy fold. GitHub comments and commit messages show model display names.
- **OpenCode CLI 1.19.5**: the agent image bundles OpenCode CLI 1.19.5 (was
  1.18.31). OpenCode had rotated its server-side free models, so every run on
  Ling 3.0 Flash Fin Free failed with "Model not found"; the free-model catalog
  now matches what 1.19.5 lists and serves.
- **Read-only agent GitHub access**: implementation, follow-up, review-fix and
  direct-goal containers receive a read-only installation token, and the
  worktree's `.git` and shared clones are mounted read-only; ProPR performs every
  push, merge, comment and label itself. The repository setting
  `contextRepositories` limits the token and mounted clones to the task
  repository plus a list. Orchestrated goals keep write access.
- **Voice briefings**: experimental and off by default; enable per account,
  instance and device in Settings.
- **Security and operations**: durable instance roles, scoped repository access,
  guarded agent runtimes and desktop network/credential boundaries; improved
  health signals, rootless CI worker routing and change-aware validation.
- **Breaking — canonical Fable and Haiku labels**: `llm-claude-fable` and
  `llm-claude-haiku` (and the `claude-fable` / `claude-haiku` model names) now
  select Claude Fable 5.1 and Claude Haiku 5.5, matching the plain `fable` and
  `haiku` aliases. Previously the labels selected Fable 5 and Haiku 4.5, which
  are now labelled `llm-claude-fable5` and `llm-claude-haiku45`.
- **Contract change — `GET /api/stats/dashboard`** reports its daily series as
  `dailyTasks` (tasks created per UTC day, the series the Analytics activity
  chart plots) and no longer reports `dailyCompleted` (completions per day). The
  endpoint is new since v0.8.15, so only clients built against pre-release main
  are affected. The bundled dashboard reads `dailyTasks`, and still draws
  `dailyCompleted` from an older server; a script that read `dailyCompleted`
  should read `dailyTasks`.
- **Repository to-dos**: launching a task from a to-do (**Run task**, MCP
  `create_task` with `todoIds`, or a submission retry) now marks the to-do
  completed once its GitHub issue exists and records that issue
  (`linkedIssueRepository`, `linkedIssueNumber`, `linkedTaskId`). The REST API,
  MCP `list_todos`/`get_todo`, the CLI and the Web UI carry the link, and the
  UI shows a `#<issue number>` chip opening the issue on active and completed
  to-dos. Only the submitting user's to-dos in the issue's repository are
  touched, and a failed to-do write never fails the submission.
- **Instance access**: role assignments are now described as assigned
  instance roles instead of "explicit" assignments across the **Access** page,
  the `add_instance_member` MCP description, the `MEMBER_EXISTS` error and the
  docs. After adding a user, the page offers to add them to the GitHub trigger
  whitelist; after removing one, it offers to remove them from it. Both offers
  reuse the existing `github_user_whitelist` setting with revision checks, are
  skipped when the whitelist is empty or would become empty, and can be
  declined.
- **Ultrafix CI wait comment**: the "Ultrafix is waiting for CI before the next
  `/review`" comment is now edited in place with the wait's outcome instead of
  staying on the PR next to it. The review that runs once blocking checks pass
  turns it into its "AI Code Review Complete" comment, and a CI wait timeout
  turns it into the "CI did not settle" stop comment.
- **Inbox triage**: from 1280px wide, selecting a task-backed item opens a
  **Triage Verdict** beside the queue (`?notification=<id>`) with the full task
  or review summary, findings with `path:line`, visual previews, a short diff,
  `/fix`, `/review` and `/ultrafix` for the newest run, and **Inspect in
  Tasks**. `j`/`k` step through the queue and `x` dismisses.
- **Follow Up and PR commands from the app**: the Follow Up dialog names the
  issue or PR it will post to (`followupTarget` in task history) and is disabled
  when the target cannot be resolved. On a failed issue run with no PR, `POST
  /api/tasks/:taskId/followup` posts the request on the issue and queues a new
  run with the same model, and the page links to it (`GET
  /api/tasks/:taskId/followup-runs`); a PR command there returns 400 and a run
  that has not failed, a closed issue or a queued run returns 409. `/fix`,
  `/review` and `/ultrafix` sent from task details or Inbox run as the
  signed-in user; **Review** uses the new `POST /api/tasks/:taskId/review`.
  Follow-up results report `queued`, `batched`, `handled`, `refused`, `failed`
  or `unknown`, and `GET /api/tasks` adds `reviewOutcome`; runs whose review
  came back clean no longer offer `/fix`.
- **Reviews honour accepted follow-ups**: `/review` judges a PR against its
  original objective plus the follow-up requests ProPR completed; a follow-up
  overrides only what it explicitly changes, and `/fix S#` selections never
  become requirements.
- **Visual evidence**: task and goal captures show on a full-width stage with
  a **Fit** / **100%** toggle that keeps the image's aspect ratio, a measured
  resolution chip and numbered capture tabs, replacing the mock browser window.
- **Shown defaults**: New Task's **Advanced Options** preselect the instance's
  default agent and model, and a plan's **Run ultrafix after PR** shows the
  instance's minimum review score and maximum loops (`ultrafixDefaults` in the
  instance catalog). Unchanged fields still follow the instance setting.
- **Worktree disk reclaim**: finished worktrees whose contents are all stored
  in Git are removed (branches are kept) instead of being left on disk. A daemon
  sweep (`WORKTREE_SWEEP_INTERVAL_MS`, default 1 hour) removes worktrees idle
  for `WORKTREE_RETENTION_HOURS` (default 24) that are not used by a running
  container, unfinished goal or held follow-up;
  `WORKTREE_RETENTION_STRATEGY=always_keep` turns removal off. With
  `keep_for_hours` a failed run's worktree is now actually kept, detached so its
  branch is free for a retry.
- **SQLite driver**: `better-sqlite3` 13.0.3 (SQLite 3.53.4) replaces 11.x and
  fixes a native abort on Node 24. Installs outside the Docker images must
  reinstall dependencies from the updated lockfile to rebuild the native
  module.
- **Settings layout**: Settings is split into categories (General, AI Models &
  Reasoning, Workflow & PR Rules, Ultrafix & Escalation, Sandbox & Network,
  Agent Extensions & Packages, Integrations & MCP, Notifications) with a
  keyboard-navigable rail, and **Rating Goal** is now **Target Review Score**.
  Setting keys are unchanged, and old `?tab=` links still resolve.
- **Worker disk admission**: workers admit new jobs only while the worktree
  filesystem keeps `WORKTREE_ADMISSION_RESERVE_BYTES` (default 2 GiB) free plus
  `WORKTREE_TASK_BUDGET_BYTES` (default 1 GiB) per admitted task; unknown
  capacity refuses work. No files are deleted to make room.

### Removed

- **Post-implementation analysis**: the execution analysis that rated each run's
  prompt, efficiency and implementation is gone, with the analysis worker
  service (upgrades remove its container), `GET /api/task/:taskId/analysis`, the
  task details analysis panel, critique score pills and the **Auto-Followup Score
  Threshold** setting. "Post-Implementation Analysis Model" is now **Fast
  Analysis Model**, used by `/review` to gather context. `/review`, review scores
  and Ultrafix are unaffected.
- **iptables firewall**: the allowlist firewall script (`scripts/init-firewall.sh`)
  needed privileged containers, so no entrypoint ran it. The script and the agent
  image's `iptables` package are gone; restricted network mode replaces them.
- **Retired models**: Antigravity Gemini 3.1 Pro, which Antigravity CLI 1.4.0
  no longer offers (agents that list it switch to Gemini 4 Argon on startup,
  keeping any saved Pro reasoning override; `llm-antigravity-pro` and the `pro`
  alias select Gemini 4 Argon, and saved low/high Pro routes run on Argon at the
  same effort); Antigravity Gemini 3.6 and 3.7 Flash, which Antigravity CLI
  1.4.0 no longer serves (agents that list them switch to Gemini 3.8 Flash on
  startup, keeping any saved reasoning override; saved defaults, routes, review
  and plan selections, `llm-antigravity-flash36`/`flash37` labels and the
  `flash36`/`flash37` aliases select Gemini 3.8 Flash, and saved effort routes
  run on it at the same effort; runs that reported the old models still match);
  Antigravity Gemini 3.5 Flash (its labels no longer resolve); OpenCode Ling 3.0
  Flash Fin Free, MiMo V2.5 Free, Muse Spark 1.2 and 1.3 Contributor Free and
  Nemotron 3 Ultra Free, which OpenCode no longer serves, and the earlier
  DeepSeek V4 Flash Free, Laguna S 2.1 Free, Ling 3.0 Flash Free, MiniMax M3
  Free and North Mini Code Free (OpenCode agents drop them on startup; saved
  defaults, selections, routes, aliases and labels run on a current free model:
  DeepSeek V4.1 Flash Free for the Ling and DeepSeek models, MiMo V2.6 Flash
  Free for MiMo, Nemotron 3.5 Super VL Free for Nemotron 3 Ultra, Big Pickle for
  the rest); Vibe Devstral Small, whose saved defaults move to Mistral Medium.
- **Legacy Compose files**: `docker-compose.prod.yml`, the root `Dockerfile` it
  built and the unused `docker-compose.claude.yml` overlay are gone; deploy with
  the launcher or the prebuilt images.

### Fixed

- **OpenCode failure reasons**: a failed OpenCode task now shows why it failed,
  for example `Model not found: opencode/ling-3.0-flash-fin-free. Did you mean:
  …`, instead of only "Unexpected server error. Check server logs for details."
  The OpenCode wrapper sends OpenCode's error-level log to stderr, and ProPR
  replaces OpenCode's generic error with the logged cause that has the same
  `ref`. A generic error that follows a specific one no longer hides it. The
  reason stays a single bounded, redacted line.
- **Claude config on launcher-managed installs**: Claude agent runs no longer
  fail with "Claude configuration file not found at: /home/node/.claude.json /
  A backup file exists at: …" after the first run. The launcher mounts the
  host's `.claude.json` (next to `HOST_CLAUDE_DIR`, or `HOST_CLAUDE_JSON`)
  read-only, and each agent container works on a private copy, or on a minimal
  config when the host has none. Agent runs keep their config backups in the
  container, so they no longer add stub backups to, or prune, the host's
  `~/.claude/backups`. `propr check` reports whether the file is present and
  mounted.
- **Database migration failures**: when the launcher's migration phase fails,
  the startup error now names the migration error (for example a corrupt
  migration directory) instead of an unrelated tini init warning or Node's
  source-location line. The message is one line of at most 500 characters.
- **Agent failure reasons**: a failed task, goal, agent run or PR follow-up now
  reports the agent or CLI error line (for example Antigravity's `error:
  invalid model selection …`) instead of the container entrypoint's preamble.
  The reason is one line of at most 500 characters, never raw container output;
  a message ProPR wrote itself keeps its own first line. Task-state reasons and
  last-error messages are also redacted.
- **Ultrafix and CI**: a loop paused on failing CI resumes when green `check_run`
  or `check_suite` events or polling show the build fixed, and a deferred step
  survives restarts and failed jobs. Review readiness honours the repository's
  non-blocking check patterns; when blocking CI defers a review ProPR posts one
  comment naming the checks, and stops the loop with "CI did not settle" after
  `ultrafix_ci_wait_timeout_ms` (default 2 hours). Check events without PR
  numbers, notably for fork PRs, are matched to their PRs by commit. Existing
  GitHub Apps must subscribe to the **Check suite** event; `propr check --verify`
  reports it missing.
- **Merge-conflict auto-resolution**: detection no longer skips most conflicts.
  ProPR waits for GitHub to compute mergeability, checks open PRs when their
  base branch moves, sweeps periodically, and records a reason for every skip;
  resolution creates a real merge commit and leaves the remote untouched on
  failure. A per-repository **Auto-resolve merge conflicts** override (Always,
  Never or the instance default) is available in repository settings,
  `propr repo toggle --auto-resolve-conflicts` and MCP.
- **Publishing runs**: follow-up and `/fix` agents edit the writable workspace
  instead of the read-only worktree path, issue implementations refresh GitHub
  credentials before pushing, and parallel tasks on one repository no longer fail
  or re-clone on Git config lock contention.
- **Notifications**: deferred reviews no longer send a "ready for review"
  notification. Inbox shows "Inbox unavailable offline" instead of hanging, and
  reloads on reconnect.
- **Web, mobile and WebKit**: list search on phones for Tasks, Plans and Goals,
  repository tabs and the sidebar fit narrow screens, Tasks pagination no longer
  overlaps pages, New Task attachment recovery works in Safari, and lightbox
  keyboard focus no longer strands in WebKit. When the toolbar search field is
  hidden, `Cmd/Ctrl+K` and the desktop Search command open a search sheet, and
  the phone menu has a Search button. Dialogs, creation sheets, diffs, the
  planner, Playground and to-do rows stay usable at 320px, in short or zoomed
  windows and above the on-screen keyboard; drafts, open tasks and panel state
  survive resizing across the 1280px layout breakpoint.
- **Third-party notices**: the notices generator refuses to produce a
  `THIRD_PARTY_LICENSES.md` without the full Claude Code and Anthropic SDK license
  texts and a complete production dependency inventory, so images no longer ship
  incomplete notices.
- **Auto-merge without GitHub auto-merge**: when GitHub refuses to arm
  auto-merge because the repository's **Allow auto-merge** setting is off,
  ProPR merges directly through its usual gates and comments on the PR
  suggesting the setting. A merge is blocked whenever CI status cannot be read.
- **Follow-ups and retries**: a PR comment job blocked behind an earlier held
  follow-up waits in place instead of queueing a cancelled task every minute,
  and stops once the PR is merged or closed. A deleted worktree is rebuilt from
  the local branch so unpushed commits still publish. A scheduled retry after a
  provider usage limit runs the request it was waiting for instead of skipping
  it as `already_processed`, and a successful automatic retry ends Completed.
- **Worker restarts**: a stalled job that is delivered again first stops the
  agent containers of its earlier attempt, so two agents never run side by side.
  Branches held by leftover or deleted worktrees are freed without deleting
  files, and storage claims whose process is gone no longer block admission.
  A storage lifecycle gate left by a crashed holder, for example a worker
  killed for running out of memory, is reclaimed instead of freezing every
  worker; waits on the gate are logged, and recovery steps no longer pile up
  behind a stuck one. A live goal whose saved worktree was pruned is rebuilt
  from its published branch on recovery, or fails cleanly, instead of
  relaunching endlessly while showing as running.
- **Run outcomes**: a Claude Code run that exits nonzero after streaming a
  successful result is reported as failed. A New Task whose first job fails
  before any task exists is marked failed with the cause instead of staying
  queued. A Codex goal no longer fails with "expected active turn id" when a
  checkpoint acknowledgement arrives after the turn finished.
- **Agent credential directories**: login, health checks and task runs
  resolve each provider's credential directory the same way (`HOST_CLAUDE_DIR`,
  `HOST_CODEX_DIR`, `HOST_ANTIGRAVITY_DIR`, `HOST_OPENCODE_XDG_DIR`,
  `HOST_VIBE_DIR` or the matching `*_CONFIG_PATH`). A containerized install with
  no mapping now fails with an error naming the variable instead of using
  `/root`.
- **Task records**: completed tasks keep their file diffs and line counts,
  execution logs open from the API in multi-container installs, each run shows
  the model that actually ran, review tasks are labelled Review, automation
  report tasks show their model without Follow Up, and plan issues return to
  **In Review** once follow-up work ends.
- **Desktop runtime**: published runtimes run agents and health checks on the
  signed managed agent image instead of building a local bundle, GitHub
  authorization recovery renews the user grant on the configured callback
  origin, a failed sign-in shows its error, and a failed log write no longer
  raises a main-process error dialog.
- **Agent image recovery**: when the base agent image is pruned, the worker
  rebuilds the runtime image in the background, and health checks report that
  the image is being prepared instead of failing with "manifest unknown".
  An agent image build or pull interrupted by `propr stop`, a restart or a
  crashed worker no longer leaves the next start without agents for up to 45
  minutes: a stopping worker aborts the build and releases the build slot, and
  a slot whose holder container or process is gone is reclaimed. Waits for a
  live holder are logged, and the image status reads "waiting for build slot
  held by …". A slot taken by an earlier release records no holder, so it
  cannot be proven abandoned and is still only freed when its lease expires
  (up to 45 minutes); status shows it as "an unidentified holder". To recover
  sooner, stop ProPR and delete the `propr:agent-image-build:slot` Redis key.
- Bounded SQLite lock retries and explicit transaction replay rules protect
  concurrent workers and goal heartbeat writes.
- Durable task reconciliation, worktree cleanup before lock release, follow-up
  retries, fork PR handling and merged-PR completion avoid lost or repeated work.
- Plan prompt autosave, full-plan refinement, title preservation and partial
  generation rejection prevent silent loss of planning content. **Generate**
  creates exactly one draft and moves to Review without a reload, malformed
  refinement JSON is repaired in place, and when Claude restarts an answer after
  its output limit only the restarted copy is kept.
- Private preview diagnostics, notification cleanup, live logs, partial indexing
  retries, model-aware review concurrency and alias-aware usage pricing.
- **Reproducible third-party notices**: `scripts/generate-notices.sh` no longer
  stamps the build day into `THIRD_PARTY_LICENSES.md`. The `Generated:` date
  comes from the last commit that changed `package-lock.json`. `NOTICES_DATE`
  or `SOURCE_DATE_EPOCH` override it. Rebuilding the same commit on a later
  day, for example when re-running a failed release publish, now produces the
  same agent bundle tag. The committed notice also stays byte-identical to the
  one baked into the images.
- **Multi-model runs on one issue**: when one request asks for several models
  (API, CLI, MCP or several `llm-*` labels) and a model's job starts after
  another model already finished, it no longer logs "Issue already has
  'AI-done' tag. Skipping." and drops that model. Every model of the same
  dispatch runs and opens its own branch and PR whatever the worker
  concurrency. Jobs that really are stale, such as duplicate deliveries of a
  finished task or jobs dispatched after the issue was already done, are still
  skipped. A skipped job's task no longer stays `pending` forever: it ends
  `cancelled` with "Skipped because the issue was already completed by another
  run." or, when the trigger label was removed, the label-removed reason.

### Security

- **Dependency advisories**: runtime dependencies are patched, including
  `simple-git` 4.0.2 (critical advisories),
  `@modelcontextprotocol/sdk` 1.32.1, `sharp` 0.35.5, `hono` 4.13.12,
  `proxy-addr`, `fast-copy`, `argv-parser` and `tinypool`; process-local Git
  authentication now strips inherited Git, editor, pager and SSH overrides.
  Later updates include `@modelcontextprotocol/server` 2.4.0,
  `@modelcontextprotocol/node` 2.1.2, `@hono/node-server` 2.1.5
  (GHSA-rmxm-3fg6-px4f), `ip-address` 10.7.4 and Electron 45.
  Desktop packaging and documentation build tooling are patched as well.
- **Breaking — agent environment values redacted**: `GET`/`POST
  /api/config/agents` and `propr agent list`/`add --json` return each agent
  `envVars` value as `[REDACTED]`; saving the marker back keeps the stored
  value.

## [0.8.15] - 2026-08-15

ProPR 0.8.15 is the first public release.

### Added

- **Expanded coding-agent support**: added Antigravity Gemini 3.7 Flash High,
  Medium, and Low models with a pinned packaged CLI and strict no-fallback
  verification, plus an opt-in bundled ProPR orchestration skill for supported
  coding agents.
- **Connect Plus experience**: eligible Community Connect accounts can see and
  dismiss a privacy-safe capacity banner, and start the Connect Plus purchase
  path while preserving their authorized GitHub installation and billing choice.

### Changed

- **Validated public setup path**: documented Apple Silicon Docker Desktop,
  ProPR data-folder handoff, and safe CLI installation and management of the
  bundled Agent Skill.

### Fixed

- **Task stopping**: `propr task stop` sends one URL-encoded request to the
  supported task `/stop` endpoint and never uses the obsolete `/cancel` route.
- **Release hardening**: incorporated setup, migration, authentication, CLI
  validation, and Agent Tank reliability fixes validated for the public package.

## [0.8.14] - 2026-08-14

### Changed

- **Configurable live-E2E timeout**: model tasks can override the live-E2E
  timeout while retaining a bounded default when no override is configured.
- **Safe coding-agent installation guidance**: added a copyable,
  non-destructive setup prompt with human authorization gates and documented
  Node.js 22 and 24 as the validated CLI runtimes.
- **Packaged production defaults**: generated stacks set an explicit
  production runtime, publish API and UI ports on loopback by default, and
  wire browser-visible frontend and CORS origins.

### Fixed

- **Interrupted setup recovery**: fresh and migrated stacks without a durable
  administrator can safely resume `propr setup` after pre-authentication
  interruption.
- **CLI task stop compatibility**: `propr task stop` uses the canonical
  singular endpoint while the API continues accepting `cancel` as a
  compatibility alias.
- **CLI task deletion compatibility**: `propr task delete` uses the canonical
  endpoint while the API continues accepting the singular compatibility alias.
- **Hosted UI tunnel isolation**: tunnel authority is scoped per browser tab,
  popup OAuth uses the active managed tunnel, logout and navigation preserve
  the active flow, and copied, raw, or foreign authority is rejected.

### Security

- **UI dependency refresh**: updated the transitive `nanoid` resolution to
  3.3.18, addressing GHSA-2v37-7h3g-55p8 without upgrading `postcss`.

## [0.8.13] - 2026-08-13

### Fixed

- **Setup root persistence**: fresh `propr setup` runs retain the normalized
  stack root across later configuration saves, so rootless CLI commands target
  the configured stack from any working directory.

## [0.8.12] - 2026-08-12

### Changed

- **Guided setup defaults**: clean installs now use ProPR Connect and the
  default ProPR GitHub App, including guided GitHub login and App installation.

### Fixed

- **Local UI API routing**: production UI containers receive the browser-visible
  API origin, so local `/api/*` requests reach the backend instead of the static
  UI server.
- **Setup failure handling**: missing authentication, invalid intake settings,
  and unhealthy backend startup stop setup before dependent configuration or UI
  launch.
- **Connect authentication boundaries**: local login is limited to exact
  loopback callbacks while managed tunnels, custom OAuth Apps, and explicit
  operator modes retain their supported behavior.

## [0.8.11] - 2026-08-12

### Changed

- **Supported install contract**: release documentation now states the tested
  Linux `amd64` baseline, practical host sizing, Docker requirements, and
  Docker Hub as the canonical distribution registry.

### Fixed

- **Planner issue dispatch**: routing selectors are applied before the `AI`
  trigger label, preventing one planned issue from starting both on `main` and
  on its generated epic branch.
- **CLI read reliability**: transient transport failures on idempotent API
  reads retry briefly without retrying mutations or HTTP error responses.

## [0.8.10] - 2026-08-12

### Fixed

- **Resumable image publication**: partial Docker Hub releases preserve the
  first commit-scoped artifact and complete missing immutable tags safely even
  when a later rebuild produces a different digest.
- **Ultrafix deferred actions**: API continuation sweeps initialize the issue
  queue before checking conflicts or enqueueing the next review/fix action.
- **Source Compose compatibility**: backend development and legacy production
  images use Node 22, matching ProPR's declared runtime requirement.

## [0.8.9] - 2026-08-12

### Changed

- **Adaptive agent resources**: default container CPU limits now scale to the
  detected host capacity while preserving explicit operator overrides.

### Fixed

- **First-run repository activation**: repositories selected in setup or
  Settings load without a legacy config repository, reload live, and filter
  routed events before processing begins.
- **Retryable issue failures**: failed or zero-change interrupted agent runs no
  longer create empty pull requests or receive a misleading done label.
- **Review container reliability**: retries and concurrent review commands use
  unique Docker container names while preserving task ownership labels.
- **Release retries**: Docker Hub publication and npm artifact reconciliation
  are deterministic and safely resumable after partial workflow failures.

## [0.8.8] - 2026-08-11

### Added

- **Managed Connect login**: hosted tunnel instances can authenticate through
  the shared ProPR GitHub App without requiring users to create a separate
  OAuth App, while preserving verified GitHub identity and redirect state.
- **Guided agent validation**: setup prepares safe credential mounts, checks
  selected agents from the worker image, and prints exact login/recovery
  commands when an agent is not ready.

### Changed

- **Issue-driven Ultrafix**: an exact `ultrafix` label on a source issue now
  starts Ultrafix automatically on its generated implementation PR.

### Fixed

- **Agent and E2E reliability**: bundled runtimes remain executable,
  Antigravity initializes disposable state correctly, model-task failures are
  surfaced, and configured task coverage is tracked deterministically.
- **Review correctness**: emphasized scores are accepted and incomplete diff
  coverage fails closed instead of producing an overconfident review.
- **Safe runtime paths and logs**: model IDs cannot escape generated worktree
  paths, credentials are redacted from worktree diagnostics, and setup rejects
  unsafe agent credential mount paths before creating directories.
- **Deployment defaults**: Compose Redis ports remain bound to loopback rather
  than being exposed on public interfaces.
- **Release validation**: workspace dependencies are built before package
  typechecks, and agent runner code satisfies the release's zero-warning gate.

## [0.8.7] - 2026-08-09

### Added

- **Release validation**: pull requests and nightly runs now exercise the
  complete server/UI suite on Node.js 22 with isolated Redis, while release
  metadata discovery automatically includes publishable `@propr/*` workspaces.
- **Per-agent Web login**: adding Claude, Codex, Antigravity, or OpenCode can
  now create and authenticate an isolated account directly, without entering a
  host path. Managed credentials live below ProPR's credential root and allow
  multiple accounts from the same provider; existing host config remains an
  explicit alternative.
- **Review and PR decomposition workflows**: `/split` can create an authorized,
  idempotent PR-splitting operation, while model-aware context scouting enriches
  reviews within a configurable context budget and can be disabled per instance.
- **Instance administration**: explicit administrator roles separate privileged
  instance management from ordinary authenticated access.
- **Documentation**: security overview (trust boundaries, isolation, network
  surface, user-whitelist gating), evaluator FAQ, glossary, consolidated
  configuration reference (shipped vs code defaults), and a symptom-organized
  troubleshooting guide; intro gains a "First 15 Minutes" panel and the
  hosted-UI-tunnel docs are canonicalized to the deployment guide.

### Changed

- **Notification API contract (0.8.6)**: Push eligibility is opt-in at both the
  user-preference and producer-assignment layers; object-form recipients now
  require an explicit `pushEnabled` boolean. Synthesized preference entries use
  `updatedAt: null`, while persisted entries retain an ISO-8601 timestamp.
  Downstream `@propr/shared` consumers should handle the nullable timestamp when
  adopting the new notification API. No notification UI or production event
  producer existed in this repository to migrate.
- **Focused AI reviews**: reviews now evaluate the stated PR scope, keep
  suggestions separate from `/fix`, assign durable incremental finding IDs,
  explain blockers and suggestions in human-readable sections, and acknowledge
  implementation strengths without inflating the score.
- **Scope-safe Ultrafix cycles**: follow-up reviews and fixes retain the original
  PR objective, consume only current actionable findings, and preserve command
  ownership when comments are batched or superseded.

### Fixed

- **Fail-closed runtime safety**: webhook and merge checks require verified
  signals, configuration writes reconcile post-commit failures, and planner
  cancellation/live progress are isolated by generation run ID.
- **Task lifecycle ownership**: revision-ordered socket updates, fenced Docker
  execution and teardown, stale-task reconciliation, and reliable PR-comment
  finalization prevent older work from overwriting or terminating newer work.
- **Ultrafix orchestration**: CI readiness is action-aware (failed checks may be
  fixed, while reviews wait for a settled exact head); manual commands cancel
  superseded automatic jobs; fresh-loop startup, label teardown, terminal side
  effects, and deferred work are protected by renewable ownership and epochs.
- **Release and agent reliability**: nightly model coverage is deterministically
  bounded, immutable artifacts are preflighted, production image smoke coverage
  is restored, failed unified-agent image builds recover cleanly, and remote
  downloads plus Antigravity release artifacts are verified and pinned.
- **Event delivery and CI reporting**: routing WebSocket health requires an
  application heartbeat, direct webhook traffic is rate-limited, and CI creates
  a fresh failure comment only when a check actually fails.
- **Web UI**: dead `/agents` link in the no-models helper (now `/ai-agents`)
  plus a catch-all 404 route; "Planner Studio" tab title; Agent Tank banner
  reframed to rate-limit capacity; human-readable API error messages;
  actionable empty states; contextual docs links from Settings.
- **Docs/config drift**: `.env.example` tunnel hostnames updated to
  `t-<id>.propr.dev`; Node.js 22+ requirement stated consistently; stale
  OpenCode `CLI_VERSION` and `WORKER_CONCURRENCY` default corrected.
- **Agent login reliability**: normalize managed credential ownership, remove
  stack-scoped orphan login containers on startup, pull missing agent images,
  preserve split terminal escape sequences, accept agent aliases consistently,
  renew active sessions, and harden dialog lifecycle and keyboard behavior.

### Security

- The production API now mounts the Docker socket to create short-lived,
  authenticated agent-login containers. Docker-socket access is root-equivalent
  host access; deployment and security documentation now call out this trust
  boundary explicitly.
- OAuth state is validated, strong session secrets are mandatory, WebSocket
  subscriptions are authenticated, public API and webhook routes are
  rate-limited, and direct API runs bind to loopback by default.
- Untrusted input parsing and repository filesystem paths are bounded and
  contained; subprocesses execute without a shell; failed uploads are cleaned
  up; agent containers receive explicit resource limits; and local CLI state is
  created with private permissions.
- CodeQL and dependency-review gates now run in CI, preview checkouts are pinned,
  vulnerable transitive dependencies were refreshed, and a security policy was
  added.

## [0.8.5] - 2026-06-30

### Added

- **Hosted UI tunnel (ProPR Connect)**: optional CLI-managed `cloudflared`
  sidecar that exposes a local stack to the hosted UI at `app.propr.dev` through
  a per-instance `https://t-<id>.propr.dev` proxy. Includes shared tunnel
  constants, `propr tunnel on|off|verify`, tunnel diagnostics in `propr status`
  (and `--json`), runtime-configurable UI API base URL, and `.env.example`
  guidance. The tunnel only routes `/api/*` and `/socket.io/*`; the proxy root
  intentionally returns 404. See the hosted UI tunnel docs for setup.
- **`/api/compatibility` endpoint**: a new, intentionally unauthenticated API
  route that returns non-sensitive build metadata (`version`,
  `apiCompatibility`, `uiCompatibility`) so the hosted UI can detect an
  incompatible local stack before login. It exposes no user or repository data;
  operators evaluating their unauthenticated API surface should note that the
  exact release version is now readable pre-auth.

### Changed

- **Explicit routing delivery acknowledgements**: the routing WebSocket intake
  service now ACKs each forwarded GitHub delivery with an authoritative
  `status` (`accepted`, `blocked`, or `ignored`), plus an optional `reason`
  (e.g. `unsupported_event`, `user_not_allowed`, `limit_reached`) and `billing`
  metadata. The webhook dispatcher may return a disposition to drive this;
  returning nothing is treated as a plain `accepted`. ProPR remains the only
  source of truth for repo/user policy; the relay forwards every eligible-looking
  trigger and records the result. See the ProPR Connect docs for the delivery
  acknowledgement contract.
- `propr check --json` remains machine-readable but now reports the additional
  check rows introduced by the grouped check output, including CLI version and
  configured agent validation rows.
- `propr start` now verifies ProPR-published service image freshness and may
  pull a stale local tag before starting; use `PROPR_SKIP_REMOTE_IMAGE_CHECK=1`
  to skip registry probes in offline or latency-sensitive environments.
- **CORS scheme hardening**: the shared CORS origin validator now only trusts
  `http:`/`https:` origins on its cookie-domain and localhost branches, so an
  unusual scheme (e.g. `file:`, `chrome-extension:`) on a cookie-domain
  subdomain or on `localhost`/`127.0.0.1` is no longer allowed. `http:` is
  deliberately still accepted for cookie-domain subdomains so existing
  `http://<sub>.<cookie-domain>` PR-preview environments keep working — the
  tunnel work does not change that. Local development and explicit `FRONTEND_URL`
  origins are unaffected.
- **Enqueue failures now propagate from `processDetectedIssue`**: a failure to
  add an issue to the work queue is re-thrown instead of being swallowed, so the
  routing intake path withholds the ACK and the delivery is redelivered. All
  callers handle this: the polling loop catches it per-repository and continues
  to the next cycle, and the direct-webhook handler awaits the processor before
  ACKing so a throw returns HTTP 500 (GitHub then redelivers).

## [0.8.3] - 2026-06-16

### Added

- **OpenCode agent**: first-class support for the OpenCode CLI runtime — Docker
  image and entrypoint, runtime adapter, agent registry registration, frontend
  configuration, ProPR CLI command, model-alias and GitHub-label resolution,
  live-details/task-stream parsing, and dynamic model discovery.
- **Vibe (Mistral) agent**: new Mistral-backed agent with API-key configuration,
  shared-agent registry entry, runtime adapter, and Vibe branding.
- **CLI control plane**: manage the local Docker stack and relay GitHub tokens
  from the `@propr/cli` package; CLI-driven setup is now the primary path.
- **User whitelist gating**: dashboard/CLI access and issue-label triggers can be
  restricted to a configured set of users.
- **Background GitHub session refresh**: expired GitHub session tokens are now
  refreshed in the background (resolves the logout redirect loop).
- **Summarization fallback**: configurable fallback model with quota-aware retry
  so repository indexing survives provider rate limits and outages.
- **Claude Fable 5** model support.
- **Offline full-text documentation search**.
- Extensive documentation: Web UI Guide, Agent Tank usage-tracking guide,
  Secure VPS Deployment tutorial (with optional Cloudflare Zero Trust layer),
  Repository Best Practices guide, CLI control-plane docs, and a rebuilt docs
  home page.

### Changed

- **Renamed the Gemini agent integration to Antigravity** across runtime, Docker
  images, entrypoints, credentials, parsers, model IDs, and documentation; added
  support for the Antigravity CLI runtime.
- Modernized the header system-status menu and compacted the Settings page into
  horizontal rows with numeric inputs.
- Cleaned up dashboard stats tables and humanized model names.
- Codex planner now caps and budgets prompt/context size using the usable input
  window, with priority-based context packing and reduced metadata overhead.
- Epic chains now require a child PR merge before starting the next issue.
- Docker Hub metadata is synced on release (non-blocking).
- Documentation defaults to Claude Opus 4.8 in examples and gives the CLI equal
  footing in setup tutorials.

### Fixed

- Summarization: stop prompt-too-long failures masquerading as parse errors;
  improve fallback parsing and reliability; scope batch limits by model.
- Indexing: recover from partial summarization failures without a full reindex;
  dedupe prioritized jobs; refresh summarization config between batches; cap
  repository summary batch size/file count; skip generated capture artifacts.
- Pricing: correct OpenRouter slugs for `gemini-3.1-pro`, `nemotron-3-ultra`, and
  native `opencode-go/*` models.
- Antigravity: deliver prompts via stdin to avoid `E2BIG`, use CLI display names
  for `--model`, estimate implementation tokens from the full transcript, and
  fix token usage / log filtering.
- Vibe: numerous runtime fixes for live-log streaming, transcript parsing,
  credential loading, container permissions, and token/cost reporting.
- TaskWatcher: fix `EMFILE` error by switching to polling.
- Metrics: stop infinite task-analysis recursion in the analysis processor.
- Fix default GitHub bot username and use the ProPR app bot for system commits.

[Unreleased]: https://github.com/integry/propr/compare/v0.9.4...HEAD
[0.9.4]: https://github.com/integry/propr/compare/v0.9.3...v0.9.4
[0.9.3]: https://github.com/integry/propr/compare/v0.9.2...v0.9.3
[0.9.2]: https://github.com/integry/propr/compare/v0.9.1...v0.9.2
[0.9.1]: https://github.com/integry/propr/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/integry/propr/compare/v0.8.15...v0.9.0
[0.8.15]: https://github.com/integry/propr/compare/v0.8.14...v0.8.15
[0.8.14]: https://github.com/integry/propr/compare/v0.8.13...v0.8.14
[0.8.13]: https://github.com/integry/propr/releases/tag/v0.8.13
[0.8.12]: https://github.com/integry/propr/releases/tag/v0.8.12
[0.8.11]: https://github.com/integry/propr/releases/tag/v0.8.11
[0.8.10]: https://github.com/integry/propr/releases/tag/v0.8.10
[0.8.9]: https://github.com/integry/propr/releases/tag/v0.8.9
[0.8.8]: https://github.com/integry/propr/releases/tag/v0.8.8
[0.8.7]: https://github.com/integry/propr/releases/tag/v0.8.7
[0.8.5]: https://github.com/integry/propr/releases/tag/v0.8.5
[0.8.3]: https://github.com/integry/propr/releases/tag/v0.8.3
[0.8.2]: https://github.com/integry/propr/releases/tag/v0.8.2
