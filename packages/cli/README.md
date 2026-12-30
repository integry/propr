# ProPR CLI

Command-line interface for interacting with the ProPR backend. ProPR enables AI-powered automated implementation of GitHub issues and pull requests.

## Installation

```bash
npm install -g propr-cli
```

The host CLI requires Node.js 22 or newer. The Docker launcher image is separate
and remains dependency-free on Node 20 because it does not load the Ink-based
interactive CLI.

Using the CLI as the local stack control plane additionally requires a Linux
`amd64` host, a maintained Docker Engine release, direct read/write access to
`/var/run/docker.sock`, and the GitHub CLI (`gh`) for the guided setup's default
Connect login (or authenticate first with `propr login <token>`). Reserve 2 vCPU, 4 GB RAM, and 20 GB of free disk for
a single-task evaluation; 8 GB RAM or more is recommended for normal or
concurrent use. `propr check` validates Docker access before startup. See the
full [system requirements](https://docs.propr.dev/docs/tutorials/setup#system-requirements).

### Local Docker development channel

On a Linux AMD64 Docker engine, start a new stack with `propr setup --channel dev`.
To switch or refresh an existing CLI-managed stack, let tasks finish, make a
backup and run `propr start --channel dev --restart` with the same stack root.
Ordinary restarts stay pinned. Only after installing a compatible stable CLI
and verifying your backup, use `propr start --channel stable --restart --confirm-backup`.
Switching images does not roll back database migrations. See the [nightly Docker guide](https://docs.propr.dev/docs/tutorials/setup-local#nightly-docker-builds).

## Quick Start

```bash
# 1. Configure the backend URL
propr remote https://api.propr.example.com

# 2. Authenticate with GitHub (interactive via gh CLI)
propr login

# Or use a Personal Access Token directly
propr login ghp_xxxxxxxxxxxx

# 3. Set a default project
propr use owner/repo

# 4. Scaffold repo-local ProPR setup files
propr init

# 5. List available plans
propr plan list

# 6. Implement an issue
propr issue implement <draft-id>/<issue-number> --wait
```

## Configuration

ProPR CLI stores configuration in `~/.propr/config.json`.

```bash
propr remote <url>       # Set backend API URL
propr use <owner/repo>   # Set default project
propr login [token]      # Authenticate (interactive or PAT)
propr logout             # Clear stored token
```

## Compatibility Notes

In the control-plane CLI, `propr status` reports the local Docker stack. Use
`propr remote-status` for the backend health/queue status JSON that older
scripts may have read from `propr status --json`.

**Breaking:** running bare `propr` now performs the same environment checks as
`propr check` — including a Docker daemon probe that can take a few seconds —
and exits nonzero when required local stack prerequisites are missing. Scripts
or shell integrations that invoked bare `propr` to print help text should call
`propr --help` instead.

## Hosted UI Tunnel

ProPR Connect can provision a managed Cloudflare Tunnel so the hosted UI at
`https://app.propr.dev` can reach your local stack's API. Run the one-time setup
command shown in ProPR Connect from your initialized stack directory:

```bash
npm install -g propr-cli@latest
propr tunnel setup --token <connector-token> --url https://t-<id>.propr.dev --start
```

Connect-managed tunnels require `propr-cli` 0.8.6 or newer. The setup command
writes the tunnel token, instance id, hosted UI origin, public API URL, and
OAuth callback URL to the stack `.env`, records tunnel mode as enabled, and with
`--start` starts or recreates the stack so the API picks up the hosted URLs
immediately. If you have only the instance id, `--instance-id <id>` derives the
same public URL.

The public tunnel origin is always a bare `https://t-<id>.propr.dev` URL; ProPR
routes only `/api/*` and `/socket.io/*` through it, and the root URL
intentionally returns 404. The hosted UI itself stays on `https://app.propr.dev`
and calls the API through the per-instance tunnel host.

Useful follow-up commands:

```bash
propr tunnel verify      # check cloudflared + /api/status, /, /socket.io/
propr tunnel off         # stop only the sidecar; token/env values stay in .env
propr tunnel on          # restart the sidecar later
propr connect status --json --root /path/to/stack  # secret-free desktop discovery
```

`connect status` requires an explicit caller-owned stack root and never scans the
filesystem. Its JSON stdout contains no tokens, account/repository/host identity,
environment values, or paths. Exit codes are 0 ready, 2 known not ready, 3
incompatible, 4 invalid configuration/root, 5 timeout, and 1 internal failure.

`propr tunnel off` intentionally leaves the Connect-written `.env` values in
place. If you are switching the same stack back to a local or custom self-hosted
UI, remove or replace `PROPR_UI_PUBLIC_API_URL`, `API_PUBLIC_URL`,
`FRONTEND_URL`, and `GH_OAUTH_CALLBACK_URL` before restarting.

## Repository Setup

Use `propr init` from a repository root to scaffold `.propr` setup files used by agent execution containers.

```bash
propr init
cd .propr && npm install <package>
```

The generated `.propr/workflow.yml` scaffolds optional, versioned hooks, instructions, validation, previews and concurrency limits. See the [Repository workflow file reference](https://docs.propr.dev/docs/features/repository-workflow).

The generated `.propr/setup.sh` runs before each implementation execution. Use it for repository-local setup such as npm helper packages; install Debian system tools at the ProPR installation level with `propr runtime packages add <package> --wait`.

## Agent Runtime Packages

Runtime-package administration uses the installation runtime-management permission. After changing packages, replacing an agent base image, or pruning local images, verify the images ProPR currently uses:

```bash
propr runtime packages apply --wait
propr runtime packages verify
propr runtime packages verify --json
```

Verification is read-only and exits nonzero for desired/active drift, stale or missing images, missing packages, pinned-version mismatches, or incorrect runtime labels/final users. Package inspection runs in a short-lived network-disabled container. Use `propr runtime packages apply --wait` to rebuild an unhealthy profile, then run verification again. An empty runtime-package profile returns a successful explicit disabled result.

## ProPR Operator Agent Skill

`propr setup` detects configured agent tools and offers once to install the bundled ProPR Operator skill, showing every destination before writing. Skip the offer with `--no-skill`, or choose targets explicitly with `--install-skill codex,claude`. A setup-time skill error is reported with a recovery command and does not invalidate an otherwise healthy stack. Piped/CI setup never writes agent homes unless explicit targets are passed.

The standalone command manages only the ProPR skill:

```bash
propr skill install codex claude
propr skill status                 # all targets, with content identities
propr skill remove codex           # refuses modified or foreign content
propr skill install codex --force  # preserves a timestamped backup first
```

Target names map to `~/.codex/skills/propr` (or `$CODEX_HOME/skills/propr` when set), `~/.claude/skills/propr`, `~/.gemini/antigravity-cli/skills/propr`, `$XDG_CONFIG_HOME/opencode/skills/propr` (or `~/.config`), `~/.vibe/skills/propr`, and `~/.pi/agent/skills/propr` (or `$PI_CODING_AGENT_DIR/skills/propr` when set). Run `propr skill --help` for the exact mapping.

### Authentication

When no token is provided, `propr login` uses the GitHub CLI (`gh`) for interactive authentication:
- If you're already logged in to `gh`, your token is used automatically
- If not, `gh auth login` is launched interactively

To use a Personal Access Token instead:
1. Go to https://github.com/settings/tokens
2. Click "Generate new token (classic)"
3. Select scopes: `repo`, `read:org`
4. Run: `propr login <your-token>`

## Commands Reference

### Global Options

| Option | Description |
|--------|-------------|
| `-p, --project <project>` | Specify the target project (owner/repo) |
| `-V, --version` | Output the version number |
| `-h, --help` | Display help information; `propr help <command> [subcommand]` prints the same |

Project may be supplied globally (`propr -p owner/repo plan list`) or on a
command that advertises the option (`propr plan list -p owner/repo`). If both
forms are present, the nested command option wins; otherwise the global option
wins, followed by the configured default project. Project values are trimmed
and must use `owner/repo` format.

Most commands support `--json` (`-j`) for machine-readable output.

---

### Plans

Manage implementation plans for AI-powered issue resolution.

```bash
propr plan list                                  # List plans for default project
propr plan list -p owner/repo                    # List plans for specific project
propr plan create "Add dark mode" --wait         # Create plan and wait for generation
propr plan create "Fix bug" -b develop           # Target a specific branch
propr plan get <draft-id>                        # View plan details
propr plan get <draft-id> --json                 # View as JSON
propr plan generate <draft-id> --wait            # Trigger generation for existing draft
propr plan finalize <draft-id>                   # Create GitHub issues from plan items
propr plan issues <draft-id>                     # List plan issues
propr plan issues <draft-id> --json              # List issues as JSON
propr plan delete <draft-id>                     # Delete a plan (with confirmation)
propr plan delete <draft-id> --force             # Delete without confirmation
propr plan abort <draft-id>                      # Abort ongoing generation
```

| Option | Command | Description |
|--------|---------|-------------|
| `-p, --project` | `list`, `create` | Target project (owner/repo) |
| `-b, --branch` | `create` | Target branch (default: main) |
| `-w, --wait` | `create`, `generate` | Wait for plan generation to complete |
| `-j, --json` | `get`, `finalize`, `issues` | Output as JSON |
| `-f, --force` | `delete` | Skip confirmation prompt |

---

### Issue Implementation

Implement GitHub issues from plans using AI agents.

```bash
propr issue implement <draft-id>/<issue-number>              # Trigger implementation
propr issue implement <draft-id>/1 --wait                    # Wait for completion
propr issue implement <draft-id>/1 -a claude -m model-name   # Use specific agent/model
propr issue implement <draft-id>/1 -a opencode -m opencode-big-pickle
propr issue implement <draft-id>/1 --epic --auto-merge       # Epic PR + auto-merge
```

| Option | Description |
|--------|-------------|
| `-p, --project` | Target project (owner/repo) |
| `-w, --wait` | Wait for the implementation to complete |
| `-a, --agent` | Agent alias to use for implementation |
| `-m, --model` | Model name to use for implementation |
| `--epic` | Create an Epic PR to collect all related PRs |
| `--auto-merge` | Enable auto-merge when CI checks pass |

The issue ID format is `<draft-id>/<issue-number>` or `<draft-id>:<issue-number>`.

---

### Goals

Run [goals](../../docs/docs/features/goals.md) end to end: an agent pursues the objective autonomously until it opens a pull request.

```bash
propr goal capabilities                                   # Agents that can run goals, and why others cannot
propr goal create "Add rate limiting" --agent codex       # Create a goal and start work at once
propr goal list --state active
propr goal attention                                      # Goals waiting on you (pauses, questions, approvals)
propr goal inspect <goal-id>                              # State, progress, checkpoints, inputs and PRs
propr goal input <goal-id> "Also cover the admin endpoints"
propr goal inputs <goal-id>                               # Delivery history of inputs
propr goal wait <goal-id> --until terminal --timeout 3600 # Exit 0 matched, 2 timed out
propr goal pause|resume|cancel <goal-id>                  # Requests; the worker confirms them
propr goal model <goal-id> <model>                        # Applied at the next provider boundary
propr goal continue <goal-id> "Now add the VIN decoder pages"
```

Every goal command accepts `--json` and prints a `{ "version": 1, "kind": ... }` document; mutations accept `--idempotency-key`.

---

### Automations

Saved automations ("Automations" in the Web UI) are reusable prompts that run on demand or on a schedule and produce a report. This group is separate from `propr agent`, which manages coding-agent configurations.

```bash
propr automation list
propr automation templates                     # Shipped templates to start a new automation from
propr automation show <automation-id>
propr automation run <automation-id> --wait    # Idempotent with --idempotency-key
propr automation runs <automation-id> --limit 5
propr automation report <run-id> > report.md   # Report Markdown on stdout, metadata on stderr
propr automation approve <run-id> --note "Only the top two findings"
propr automation reject <run-id>
propr automation cancel <run-id>
```

---

### Tasks

View and manage implementation tasks. For a new instruction without an existing issue, use [New Task](../../docs/docs/features/launching-work.md) in the UI or MCP `create_task`; these create an ordinary issue implementation task.

```bash
propr task list                          # List all tasks
propr task list -s processing            # Filter by status
propr task list -p owner/repo            # Filter by project
propr task list --search "auth" -l 100   # Search with limit
propr task inspect                       # Inspect all active tasks
propr task inspect --state queued        # Fetch one exact lifecycle state
propr task inspect <task-id>             # Current details and full run history
propr task get <task-id>                 # View task details with history
propr task stop <task-id>                # Stop a running task
propr task delete <task-id>              # Delete a task (with confirmation)
propr task delete <task-id> --force      # Force delete active task
propr task revert owner/repo 123 abc 456 # Revert a commit from a PR
```

| Option | Command | Description |
|--------|---------|-------------|
| `-p, --project` | `list` | Filter by project (owner/repo) |
| `-s, --status` | `list` | Filter by status (see below) |
| `-l, --limit` | `list` | Max results (default: 50) |
| `--search` | `list` | Search by term |
| `-s, --state` | `inspect` | Fetch one exact lifecycle state |
| `-p, --project` | `inspect` | Filter active tasks by project |
| `-l, --limit` | `inspect` | Max combined results (default: 50) |
| `-j, --json` | `inspect` | Stable version 1 inspection JSON |
| `-f, --force` | `delete` | Force deletion of active tasks |
| `-o, --owner` | `revert` | Repo owner if not in owner/repo format |

**Status values:** `pending`, `queued`, `processing`, `completed`, `failed`, `cancelled`, `all`

`task inspect` is the focused, read-only operator workflow. With no ID it
requests the canonical active states from the server—`pending`, `queued`,
`processing`, `claude_execution`, and `post_processing`—so queued work is not
lost to client-side filtering. `--state` selects any one canonical lifecycle
state. With an ID, the command uses the task details endpoint and includes the
complete available run history.

Human output distinguishes queueing and execution and shows the task ID,
repository, title, state, agent/model, elapsed time, and last update. JSON is
versioned and always uses one of these top-level shapes:

```json
{"version":1,"kind":"task-list","states":["pending"],"tasks":[],"total":0}
{"version":1,"kind":"task-detail","task":{"id":"task-id","repository":"owner/repo","title":"Title","state":"processing","agent":"codex","model":"gpt-5.6-sol","elapsedMs":1200,"updatedAt":"2026-08-25T20:00:00.000Z","inProgress":true,"completed":false,"failed":false,"failureReason":null,"pr":null,"details":{},"history":[]}}
```

List task objects always contain `id`, `repository`, `title`, `state`, `agent`,
`model`, `elapsedMs`, and `updatedAt`. Unavailable values are `null`; timestamps
are ISO 8601 strings and durations are integer milliseconds.

---

### Follow-up Handoffs

Instance administrators can settle a held PR follow-up publication that blocks new follow-ups on a pull request.

```bash
propr handoffs list [--json]                                  # Every tracked handoff
propr handoffs inspect owner/repo 42                          # Phase, status, liveness and retained work
propr handoffs resume owner/repo 42 [--authorize-cancelled]   # Re-arm and run recovery for this PR only
propr handoffs release owner/repo 42 [--force]                # Stop tracking; never deletes files or commits
```

---

### Pull Requests

```bash
propr pr readiness 42                     # Ready to integrate? One coded reason per gate (read-only)
propr pr readiness 42 -p owner/repo -j
```

---

### Repository Events

Read the repository change journal after a cursor; delivery is at-least-once and ordered.

```bash
propr events list -p owner/repo --from-start -l 20
propr events list --after-cursor <cursor> --domain pull_request --json
propr events wait --after-cursor <cursor> --pr 42 --timeout 15   # Exit 2 on timeout
propr events wait --follow --json                                # One JSON line per event
```

Filters: `--domain`, `--type`, `--pr`, `--plan`, `-l, --limit`. Run `propr events list --help` for the domain and type lists.

---

### Repositories

Manage monitored repositories and their indexing.

```bash
propr repo list                              # List monitored repositories
propr repo add owner/repo                    # Add a repository
propr repo add owner/repo -a "Alias" -b dev  # With alias and branch
propr repo remove owner/repo                 # Remove a repository
propr repo toggle owner/repo --enable        # Enable monitoring
propr repo toggle owner/repo --disable       # Disable monitoring
propr repo toggle owner/repo --no-notifications # Suppress repository Inbox/push
propr repo toggle owner/repo --notifications  # Restore repository notifications
propr repo index owner/repo                  # Trigger full indexing
propr repo index owner/repo --incremental    # Incremental indexing
propr repo index owner/repo -b feature       # Index specific branch
propr repo status                            # View all indexing status
propr repo status owner/repo                 # View specific repo status
```

---

### Agents

Manage AI agent configurations for code implementation.

```bash
propr agent list                                         # List configured agents
propr agent add my-claude -t claude -m model1,model2     # Add an agent
propr agent add my-agent -t claude -m model -d model     # With default model
propr agent add test -t antigravity -m antigravity-gemini-4-hydrogen --disabled   # Add in disabled state
propr agent add opencode -t opencode -m opencode-big-pickle -d opencode-big-pickle --config-path /home/your-user/.config/opencode
propr agent add --file agent-config.json                 # From JSON file
cat config.json | propr agent add --file -               # From stdin
propr agent delete my-agent                              # Delete (with confirmation)
propr agent delete my-agent --force                      # Delete without confirmation
propr agent enable my-agent                              # Enable / disable without deleting
propr agent disable my-agent
propr agent login antigravity                            # Log in through the agent's own Docker image
propr agent login pi --provider anthropic                # Pi: one provider per login (add --api-key to save a key)
```

**Agent types:** `claude`, `codex`, `antigravity`, `opencode`, `vibe`, `pi`

#### Synthetic pools

`propr agent pool` replaces the complete, nested synthetic pool configuration in one document; JSON from `pool list --json` can be passed unchanged to `pool apply`.

```bash
propr agent pool list
propr agent pool list --json > pools.json
propr agent pool apply pools.json          # Or '-' for stdin
propr agent pool delete balanced-pool      # By ID or alias
```

For OpenCode agents, install and authenticate OpenCode on the host before adding the agent:

```bash
curl -fsSL https://opencode.ai/v2/install | bash
mkdir -p ~/.config/opencode
opencode auth login
```

Use `~/.config/opencode` as the agent's `configPath`. OpenCode 2 stores provider credentials in its database under `~/.local/share/opencode`. ProPR infers that data directory from the standard config path. Set `HOST_OPENCODE_DATA_DIR` when using a different host data directory.

The example model `opencode-big-pickle` is a built-in free OpenCode model. OpenCode's model list changes with auth providers; run `opencode models` after logging in and register any desired provider/model IDs with ProPR's `opencode-` prefix, such as `opencode-openai/gpt-5.5`. ProPR converts these IDs back to OpenCode's native `provider/model` syntax at execution time and does not add authenticated provider models by default.
Dynamic OpenCode GitHub labels use the format `llm-<agent-alias>~<propr-opencode-model-id>`, for example `llm-opencode~opencode-openai/gpt-5.5`. The `~` separator is an intentional public contract — these labels are persisted on GitHub issues and resolved later for execution routing.

**JSON file format** for `--file`:

```json
{
  "alias": "opencode",
  "type": "opencode",
  "models": ["opencode-big-pickle"],
  "defaultModel": "opencode-big-pickle",
  "dockerImage": "propr/agent:latest",
  "configPath": "/home/your-user/.config/opencode",
  "enabled": true,
  "envVars": {
    "XDG_DATA_HOME": "/home/node/.config/opencode/xdg-data"
  }
}
```

---

### To-Dos

Manage repository-level to-dos for tracking work items.

```bash
# List and filter
propr todo list                          # List open todos
propr todo list -a                       # All todos (open + completed)
propr todo list -d                       # Completed todos only
propr todo list -p owner/repo            # Specify project

# CRUD
propr todo get <todo-id>                 # View todo details
propr todo add "Fix login page"          # Create a todo
propr todo add "Task" -c <category-id>   # Create in a category
propr todo complete <todo-id>            # Mark as completed
propr todo complete <todo-id> --undo     # Reopen
propr todo delete <todo-id>              # Delete (with confirmation)

# Reorder and move
propr todo move <todo-id> 1              # Move to top of category
propr todo move <todo-id> 3              # Move to position 3
propr todo move <todo-id> 1 -c <cat-id>  # Move to different category
propr todo move <todo-id> 1 -c none      # Move to uncategorized
```

#### Categories

```bash
propr todo category list                          # List categories
propr todo category add "Bug fixes"               # Create a category
propr todo category rename <id> "New name"        # Rename a category
propr todo category delete <id>                   # Delete (todos go uncategorized)
propr todo category move <id> 1                   # Move to position
```

---

### Settings

```bash
propr setting get                                    # View all settings
propr setting get -k worker_concurrency              # View specific setting
propr setting update worker_concurrency 4            # Update a setting
propr setting update github_user_whitelist "a,b,c"   # Update whitelist
propr setting reindex-summaries [--ignore-cooldown]  # Queue summarization reindexing for every repository
```

Run `propr setting get --help` for every key with its description; the [CLI reference](../../docs/docs/features/propr-cli.md#settings-logs-and-system) has the same table.

---

### Logs

```bash
propr log list                       # List recent LLM logs
propr log list -m model-name         # Filter by model
propr log list --failed              # Failed executions only
propr log list --agent my-claude     # Filter by agent
propr log list --draft <draft-id>    # Filter by plan
propr log list --page 2 -l 100      # Pagination
```

---

### System

```bash
propr backend status     # Remote backend health (API, Redis, daemon, worker); same as remote-status
propr backend queue      # Queue statistics; same as queue
propr queue --json       # JSON output
propr admission [-j]     # Agent-run admission: global limit, per-agent ceilings, per-runner limits and waits, running/waiting/deferred work
propr status             # Local Docker stack status, not the backend
```

`propr admission` is not subscription usage; see `propr tank` for provider quota.

### Runners (administrators)

```bash
propr runner list [-j]                     # Runners: connection, limits (inferred/operator/effective), running, waiting, rate, packages, health; provider machines
propr runner add build-box --ssh ci@build-box   # Remote runner: prints the one-time join and SSH commands
propr runner add --provider hetzner/cloud --id hetzner --max-machines 3 --setting serverType=cpx31
propr runner limit <id> <n|none>
propr runner rate <id> --per-hour 0.12     # Or --per-cpu-second, --per-gib-hour, --monthly, --[no-]billed-while-idle, --clear
propr runner enable <id>
propr runner disable <id>
propr runner revoke <id> [--yes]
```

---

### Statistics

```bash
propr stats review-scores --period 30d           # Review quality per implementer model and effort
propr stats cost --group-by day,model --csv > cost.csv
propr stats cost -p owner/repo --period 7d -j
```

Without `--period` both cover all recorded time (MCP `get_cost_breakdown` defaults to 30 days). `--repository` and its alias `-p, --project` limit the report to one repository; `--group-by` defaults to `day`.

---

### CLI Configuration and Shell Completion

```bash
propr config list                                  # Active profile, remote, default project (token redacted)
propr config get defaultProject
propr config profile set staging --remote https://api.staging.example.com
propr config profile use staging
source <(propr completion bash)                    # Or: zsh > "${fpath[1]}/_propr", fish > ~/.config/fish/completions/propr.fish
```

---

## JSON Output

Most commands support `--json` (`-j`) for programmatic use:

```bash
propr plan list --json
propr task list -j
propr repo list --json | jq '.repos_to_monitor[].name'
```

---

## Programmatic Usage

The CLI package also exports modules for programmatic use:

```typescript
import {
  createConfigManager,
  createApiClient,
  resolveProject,
} from 'propr-cli';

const config = await createConfigManager();
const client = await createApiClient();
const response = await client.get('/api/status');
```

---

## Examples

### Complete Workflow

```bash
# Setup
propr remote https://api.propr.example.com
propr login
propr use myorg/myrepo

# Add and index a repository
propr repo add myorg/myrepo -b main
propr repo index myorg/myrepo

# Create an implementation plan and wait for generation
propr plan create "Add user authentication with JWT tokens" --wait

# Finalize plan to create GitHub issues
propr plan finalize <draft-id>

# View plan issues
propr plan issues <draft-id>

# Implement the first issue from the plan
propr issue implement <draft-id>/1 --wait --auto-merge

# Monitor tasks
propr task inspect
propr task inspect <task-id>
```

### Managing To-Dos

```bash
# Create categories and todos
propr todo category add "Sprint 1"
propr todo add "Implement auth" -c <category-id>
propr todo add "Write tests" -c <category-id>

# Prioritize by reordering
propr todo move <todo-id> 1              # Move to top priority

# Track progress
propr todo complete <todo-id>
propr todo list -d                       # View completed items
```

### Monitoring and Debugging

```bash
propr status                             # System health
propr queue                              # Queue statistics
propr log list --failed                  # Failed LLM executions
propr log list -l 100 --success          # Successful executions
propr task inspect                       # Queued and executing work
propr task inspect <task-id>             # Detailed task info and run history
```

### Managing Multiple Projects

```bash
# Switch default project
propr use org1/repo1
propr plan list

propr use org2/repo2
propr plan list

# Or use -p flag for one-off commands
propr plan list -p org3/repo3
propr todo list -p org3/repo3
```

---

## E2E Testing

End-to-end tests run against a live ProPR instance and exercise the full workflow: system health, repo management, todo CRUD, plan lifecycle (create → generate → finalize), and multi-model implementation across all agents (Claude, Antigravity, Codex, OpenCode).

### Prerequisites

- A running ProPR backend (e.g., `https://api.gitfix.dev`)
- GitHub authentication (via `gh auth login` or a token)
- A dedicated test repo on GitHub (e.g., `integry/propr-e2e-test`) — the tests will auto-add and index it if needed
- On the instance targeted by `PROPR_E2E_API_URL`, open **Settings → AI models & reasoning**. Select a **Planning → Summarization model** and enable **Knowledge base → Enable semantic codebase indexing**. A previously indexed repo is not evidence that indexing is still enabled.
- For the full suite, the **Planning → Plan generation model** must have a working provider account on that instance. Authenticating the CLI to the ProPR API does not authenticate the planner to its provider. If plan generation fails, model-matrix dispatch cannot be validated until plan creation succeeds.

### Environment Variables

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `PROPR_E2E_API_URL` | Yes | — | Backend URL |
| `PROPR_E2E_TOKEN` | No | `gh auth token` | GitHub token (falls back to `gh` CLI) |
| `PROPR_E2E_REPO` | Yes | — | Test repo (e.g., `integry/propr-e2e-test`) |
| `PROPR_E2E_SKIP_SLOW` | No | — | Set to `1` to skip plan/implementation tests |
| `PROPR_E2E_NO_CLEANUP` | No | — | Set to `1` to keep all created resources |
| `PROPR_E2E_MODEL_TASK_TIMEOUT_MS` | No | `1800000` | Maximum wait per live model-matrix phase (30 minutes) |

### Running

```bash
# Fast tests only (~20s) — system health, repos, settings, logs, tasks, agents, todo CRUD
PROPR_E2E_REPO=owner/repo PROPR_E2E_API_URL=https://api.example.com \
  PROPR_E2E_SKIP_SLOW=1 npm run test:e2e

# Full suite (~20-30min) — includes plan generation, all-models implementation, report
PROPR_E2E_REPO=owner/repo PROPR_E2E_API_URL=https://api.example.com \
  npm run test:e2e

# Keep everything for manual inspection
PROPR_E2E_REPO=owner/repo PROPR_E2E_API_URL=https://api.example.com \
  PROPR_E2E_NO_CLEANUP=1 npm run test:e2e
```

### Test Groups

| # | Group | Speed | What it tests |
|---|-------|-------|---------------|
| 1 | System health | Fast | API status, queue stats |
| 2 | Repositories | Fast | List repos, auto-add test repo, ensure indexed |
| 3 | Settings | Fast | Setting types and values |
| 4 | Logs | Fast | LLM log listing, filtering, pagination |
| 5 | Tasks | Fast | Task listing and repo filtering |
| 6 | Agents | Fast | Agent listing, stores available models |
| 7 | Todo CRUD | Fast | Full lifecycle: create → list → get → update → reorder → delete |
| 8 | Plan — greenfield | Slow | Create plan → generate → finalize → verify issues |
| 9 | Plan — brownfield | Slow | Same flow with a different prompt type |
| 10 | All-models | Slow | Creates multiple plans, tests multi-model parallel (all models on one issue) + single-model (each model on a separate issue) for every agent/model pair |
| 11 | Report | Slow | Writes markdown report, validates log fields |

### Report

After each full run, a markdown report is written to:

- **`test/reports/e2e-{timestamp}.md`** — timestamped report
- **`test/reports/latest.md`** — symlink to most recent

The report includes:

- **Plans** — ID, name, status, prompt, issues with their agent/model/task assignments
- **Multi-model parallel results** — all models implementing the same issue simultaneously, with state, duration, tokens, PR number, history entries, and log counts
- **Single-model results** — grouped by agent (Claude, Antigravity, Codex, OpenCode), showing each model's performance on its own issue
- **Totals** — models tested, tasks created, completion rate, token usage

### File Structure

```
test/
  e2e.test.ts          # Main test file (groups 1-11)
  e2e/
    helpers.ts          # Shared types, client setup, polling utilities
    report.ts           # Markdown report generator
  reports/              # Generated reports (gitignored)
    latest.md
    e2e-2026-03-18T18-55-26.md
```

---

## Troubleshooting

### Authentication Errors

```bash
propr logout
propr login          # Interactive login via gh CLI
```

Make sure your GitHub token has the required scopes: `repo` and `read:org`.

### Connection Errors

```bash
propr remote https://correct-api-url.example.com
propr status
```

### Task Failures

```bash
propr task get <task-id>
propr log list --draft <draft-id> --failed
```

---

## Getting Help

```bash
propr --help                    # General help
propr <command> --help          # Command group help
propr plan --help               # Plan commands
propr todo category --help      # Category commands
```

### Prepare a source-aligned Hosted Fleet preview (internal only)

The prepare-only packaging mode produces an installable `propr-cli` prerelease
without publishing npm packages, Docker images, tags, or deploying anything.
Stable `cli:pack` (dry run) and `cli:publish` behavior stays unchanged. See
[scripts/preview-package.md](scripts/preview-package.md) for the reviewed-input
format, source trust checks, output evidence, and later fleet handoff.
