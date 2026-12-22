---
sidebar_label: "Operate runners"
title: "Operate runners"
description: "Add a runner by join command or over SSH on Linux and macOS, add provider-backed runners, set scaling limits, rates and cost, revoke, upgrade, recover after a crash and clean up machines a provider left behind."
---
# Operate runners

This guide covers the operator's tasks for runners: adding them, sizing them,
pricing them, and keeping them healthy. For how runners work, see
[Runner architecture](../architecture/runners.md). For the Settings page,
`propr runner` and the MCP tools, see [Manage and observe runners](./runners.md).

## Before you start

- **Supported hosts.**
  - **Linux `amd64`** with Docker Engine is native and recommended.
  - **Apple Silicon macOS** with Docker Desktop runs the Linux `amd64` agent
    image under emulation. The runner is shown as emulated, and runs are
    slower.
  - Native `arm64` images are **not available yet**.
- **On the runner machine.** Install Docker and the ProPR CLI
  (`npm install -g propr-cli`, Node.js 22 or newer). The account that runs the
  runner must be able to run `docker info` without `sudo`. The machine needs
  outbound HTTPS to the instance and to the registry that serves the agent
  image. It needs no inbound ports.
- **On the instance.**
  - **Agent-run admission.** A runner preference list needs admission:
    `PROPR_AGENT_RUN_LIMIT` with `PROPR_INSTANCE_ID`, or the Hosted
    entitlement.
  - **An address runners reach.** Runners dial `API_PUBLIC_URL`, or
    `PROPR_RUNNER_INSTANCE_URL` when it is set. The address must reach the API
    and forward WebSocket upgrades on `/api/runners/connect`. A hosted UI
    tunnel URL works.
  - **The agent image by digest.** Set
    `PROPR_REMOTE_RUNNER_IMAGE=<registry>/<name>@sha256:<digest>` on the API
    and workers, or in the runner's settings. The runner pulls exactly that
    image. A tag is refused.
  - **ProPR MCP.** Runs reach ProPR MCP through the runner's loopback forward
    unless a public MCP URL is configured. `PROPR_INTERNAL_API_URL` must then be
    a plain `http://` URL on a loopback, private or internal address.

## Add a runner with the join command

1. In **Settings > Runners**, choose **Add remote runner**, or run
   `propr runner add <name> [--label gpu]`. The instance creates the runner
   and a `remote` definition with the same id, then shows the join command
   with a one-time token. The token is shown once. It expires after an hour
   unless you choose another lifetime with `--expires-in`, up to 24 hours.
2. On the runner machine, run the join command as the account that will run
   the runner:

   ```bash
   propr runner join 'https://propr.example.com' --token 'prre_<id>.<secret>' --no-connect && propr runner install
   ```

   `join` generates the runner's key, enrols, pins the instance's host key,
   pulls and probes the agent image, and checks whether it can enforce
   restricted networking. It prints, for example, `Restricted network
   enforced through the egress proxy.` With `--no-connect` it then exits;
   without that flag it stays connected in the foreground and the shell
   never reaches `install` during normal operation.
   `install` writes a service definition and prints the commands that start
   it.
3. Start the service with the printed commands (see below), then check:
   - `propr runner status` on the runner shows it connected;
   - `propr runner list` on your workstation shows `connected`, and its health
     is `ok`;
   - **Test connection** in Settings verifies the runner session without
     interrupting a run. It does not check protocol compatibility, image readiness, or available slots.
     The runner row shows the last recorded image and emulation details, when
     available; `propr runner join` probes the image during setup.
4. Add the runner to an agent: choose its runners and their order in the agent
   editor.

If the token expired or was lost before the machine joined, issue a new one
with **New join token** or `propr runner token <id>`. The old token stops
working.

### Linux (systemd)

`propr runner install` writes a **user** unit to
`~/.config/systemd/user/propr-runner.service` and prints:

```bash
systemctl --user daemon-reload
systemctl --user enable --now propr-runner.service
loginctl enable-linger "$USER"   # start at boot, before anyone logs in
```

For a system unit in `/etc/systemd/system`, join as the account the runner
runs as (`sudo -u <account> propr runner join ...`), then use
`sudo propr runner install --system --user <account>` and
`sudo systemctl daemon-reload && sudo systemctl enable --now propr-runner.service`.
The unit gets that account's home and its `~/.propr/runner` (or `--config-dir`,
which must be owned by the account), never root's.
Logs: `journalctl --user -u propr-runner -f`, or without `--user` for a
system unit.

### macOS (launchd)

Docker Desktop runs in the user's session, so the runner is a **launchd user
agent**, not a daemon.

1. In Docker Desktop, open **Settings > General** and turn on **Use Rosetta
   for x86_64/amd64 emulation on Apple Silicon**, or keep the default QEMU.
   Apply and restart Docker Desktop.
2. Run the join command. `install` writes
   `~/Library/LaunchAgents/dev.propr.runner.plist` and prints:

   ```bash
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.propr.runner.plist
   launchctl kickstart -k gui/$(id -u)/dev.propr.runner
   ```

3. Logs go to `~/Library/Logs/propr-runner.log`.

If Docker is not reachable at startup, the dial-out runner waits and retries
instead of letting the service manager restart it. The retry delay backs off
from 5 seconds to at most 30 seconds; each retry logs one line. Start Docker
Desktop or the Docker service on that machine. While waiting, `propr runner
status` shows the reason locally. The instance can only see the runner once it
has reached Docker and connected. Configuration errors such as a denied Docker
socket still fail normally.

The agent starts at login and restarts when the process fails. A refused
runner (revoked, or its key no longer accepted) exits with status 0 under
launchd, so launchd does not restart it endlessly. When the Mac sleeps, the
runner notices the wall-clock jump on wake, drops the stale session and
reconnects at once. Runs whose lease lapsed during sleep are removed and
reported when it reconnects. To keep a Mac runner available, keep it awake
(**System Settings > Battery > Options > Prevent automatic sleeping when the
display is off** on power), and keep the user logged in.

## Add a runner over SSH

When you can reach the machine over SSH, bootstrap it from your workstation.

- **Join over SSH.** Use `propr runner add <name> --ssh user@host`, or
  `propr runner token <id> --ssh user@host` for an existing runner. Either
  prints an SSH command that tries `~/.local/bin` before the remote shell’s
  default `PATH`. If the personal installation is missing or stale, it checks
  the default `PATH` instead. Both `runner join` and `runner install` must be
  supported by the same CLI before it uses the enrolment token.

  If the check fails, install or update `propr-cli` on the remote user’s
  non-interactive `PATH`. For an `nvm` install, open an interactive SSH shell,
  select the Node version there, and run the separately printed local join
  command in that shell. Alternatively, add the selected version’s bin directory
  to the remote `PATH` before rerunning the SSH command. Joining this way still
  writes absolute Node and CLI paths into the service definition.

  The generated SSH command supplies the token in the remote runner's
  environment, but the SSH command itself contains it. Treat both printed
  commands as secrets: they can appear in process arguments and shell
  history. Then run the printed service commands over the same SSH connection,
  for example `ssh user@host 'systemctl --user enable --now propr-runner.service && loginctl enable-linger $USER'`.
  The runner then dials out like any joined runner: SSH is only the bootstrap.
- **macOS over SSH.** `launchctl bootstrap gui/<uid>` needs the user's GUI
  session, so the user must be logged in at the Mac. A non-interactive SSH
  session may also lack Homebrew and Docker Desktop on `PATH`. In an SSH
  shell on the Mac, run `export PATH=/opt/homebrew/bin:/usr/local/bin:$PATH`
  before using the separately printed local join command if needed.
- **Driving a runner directly over SSH.** `ssh user@host propr runner run --transport stdio`
  speaks the runner protocol on the SSH session's stdin and stdout. ProPR's
  live acceptance suite (`test/remoteRunner.live.test.ts`) uses this to test
  a host before it joins.

## Add a provider-backed runner

A provider plugin starts machines on demand and destroys them when idle.

1. Install the plugin on the **Plugins** page, approve `runners.provision`,
   enter its connection (for example the Hetzner API token or a Fly deploy
   token) and enable it. See [Hetzner Cloud](../plugins/hetzner-cloud.md) and
   [Fly Machines](../plugins/fly-machines.md).
2. Choose **Add provider runner** in **Settings > Runners**, pick the provider,
   and fill in its settings and the scaling limits. Or use the CLI:

   ```bash
   propr runner add cloud --provider hetzner-cloud/server --max-machines 4 \
     --runs-per-machine 2 --idle-seconds 900 --setting location=fsn1 --setting serverType=cx42
   ```

3. Add the runner to an agent. The first waiting run starts a machine, and the
   Runners page shows it `provisioning`, `starting`, `ready` once its runner
   joined, then `destroying` and `destroyed`.

Machines reach the instance at `PROPR_RUNNER_INSTANCE_URL`, or `API_PUBLIC_URL`
when that is unset.

## Change a provider runner's settings

A provider runner's settings can be changed in place. The runner keeps its id,
so the agents that list it need no change. In **Settings > Runners**, open the
runner and choose **Edit settings**: the dialog has the same fields as adding
it, filled with the current values. Or use the CLI, naming only what changes:

```bash
propr runner set cloud --setting serverType=cx52
propr runner set cloud --setting location=hel1 --max-machines 6 --idle-seconds 1800
propr runner set cloud --unset image
```

The CLI keeps every setting you do not name. The API route
(`PUT /api/admin/runners/<id>/settings`) replaces them all: scaling limits it
does not send take their defaults, and provider settings it does not send are
cleared. The settings are checked as when the runner was added. The plugin and
provider cannot be changed; add a new runner for another provider. The run
limit and rate keep their own commands (`propr runner limit`,
`propr runner rate`). Each change is written to the instance audit log as
`runner_settings_changed`.

What happens to the machines:

- **Scaling limits** (`maxMachines`, `minWarm`, `runsPerMachine`,
  `idleSeconds`, `joinTimeoutSeconds`) apply to every machine on the worker's
  next pass. Lowering `maxMachines` below the machines running destroys none of
  them: no new machine starts until enough are destroyed, and idle ones go the
  usual way after `idleSeconds`.
- **Provider settings** (for example the server type or location): runs
  already on a machine finish there. A machine started with the old settings
  takes no new runs and is destroyed as soon as it holds none, without waiting
  for `idleSeconds` and even under `minWarm`. New machines use the new
  settings. The Runners page and `propr runner list` mark such a machine as
  having old settings until it is gone.
- **A runner blocked by a failed provision** ("its last machine could not be
  provisioned", for example a server type the location has no capacity for) is
  tried again at once with new provider settings, instead of after the
  cooldown.

Built-in runners and remote runners have no settings to edit; set their limit
or rate instead.

## Scaling limits

The built-in `docker`, `sprites` and `fly-machines` entries are read-only.
Use an operator-defined runner of the same kind for a custom limit.

| Setting | Where | Effect |
| --- | --- | --- |
| Operator limit | `propr runner limit <id> <n>` (or `none`), **Set limit** | Concurrent runs on the runner. The effective limit is the lower of this and the inferred limit. It applies to the next admission without a drain, and lowering it stops no running run. |
| Inferred limit | Reported by the runner | Remote runner: the engine's CPUs and memory divided by `AGENT_CONTAINER_CPU_LIMIT` and `AGENT_CONTAINER_MEMORY_LIMIT`. Ephemeral: 1. Provider: `maxMachines × runsPerMachine`. |
| `maxMachines` | Provider runner | Hard cap on machines at once, 1–100. This is your spend guard. |
| `minWarm` | Provider runner | Host machines kept running while idle (default 0). |
| `runsPerMachine` | Provider runner (host mode) | Runs one machine holds at once (default 2). Ephemeral providers always hold 1. |
| `idleSeconds` | Provider runner | Idle time before a host machine above `minWarm` is destroyed (default 600). |
| `joinTimeoutSeconds` | Provider runner | Time a new machine has to join before it is destroyed (default 600). |
| `PROPR_PROVIDER_MACHINES_MAX` | Worker environment | Machines of all provider runners together (default 10). |
| `PROPR_AGENT_RUNNER_SPILL_SECONDS` | Worker environment | How long a run waits on its preferred runner before the next listed runner may take it (default 60, `0` spills at once). |
| `PROPR_RUNNER_AT_LIMIT_ALERT_SECONDS` | API environment | How long a runner must be full, with runs waiting, before `at_limit` is raised (default 300). |

`propr admission` shows each runner's effective limit, its running and waiting
counts, and why launches wait (`runner_limit`, `global_limit`, …). See
[Agent-run capacity](./agent-run-capacity.md#per-runner-limits).

## Rates and cost

Each run's compute cost is priced at its runner's rate. The source is shown
with the cost (`costSource`) on the task page, in `propr stats cost` and in
`get_cost_breakdown`:

| Source | Set by |
| --- | --- |
| `runner_rate` | `propr runner rate <id> --per-hour 0.12`, or `--monthly 80` for an owned machine (billed while idle, so its idle cost is reported too), or **Set rate**. |
| `provider_price` | The provider plugin's price handler, with no operator rate set. Hetzner Cloud prices from its API, converted at the plugin's **USD per EUR** setting. Fly Machines prices from Fly's published list prices built into the plugin (no reservations or discounts); a runner without a region is unpriced and falls through to the next source. |
| `rate_table` | `PROPR_COMPUTE_RATES`, keyed by runner id, then by kind. For example `{"build-box":{"perHourUsd":0.05},"remote":{"perHourUsd":0.03}}`. |
| none | No rate is known. The run is shown unpriced; ProPR never guesses. |

`propr runner rate <id> --clear` removes the operator rate, so the provider's
price or the rate table applies. Prices are list prices: discounts, free
allowances and taxes are not included.

## Set a coding agent’s runners from the CLI

```bash
propr agent add my-claude --type claude --model claude-opus-5-5 --runtime flym4,docker
propr agent set my-claude --runtime opensuse-runner,docker
propr agent list
```

The first runner is preferred; additional IDs are fallbacks in the order shown.
Use configured placement runner IDs, or a built-in ID such as `docker`.
If you have runner-management access, `propr runner list` shows the definitions;
an enrollment alone is not a placement runner. Unknown runner IDs are refused.

`propr agent set` updates only the selected agent’s runtime preference for
future placements without resending the whole agent list or changing an active
run. This command requires permission to manage agents, not runners. Use an
updated API, daemon and all workers together for immediate propagation. Older
processes do not recognize the runtime-only refresh notification.

When adding with `--file`, use `"runtime": "flym4"` or
`"runtime": ["flym4", "docker"]`. An explicit `--runtime` overrides the file.
Omit it when adding to keep instance-default placement. `propr agent list --json`
keeps the full runtime value for scripts.

## Revoke a runner

```bash
propr runner revoke <id>       # or Settings > Runners > Revoke
```

Revocation is immediate:

- The runner's state becomes `revoked`, and its session is closed in whichever
  API process holds it.
- Every admission holder on the runner is fenced. A run in flight fails on the
  instance, with the revocation on its task timeline. Its slot stays charged
  unless ProPR already has confirmed cleanup; revocation and an elapsed lease
  cannot release it. The runner still tries to remove runs once their leases lapse.
- The runner's reconnects are refused (close code 4403). The process keeps
  supervising its runs until their leases lapse and they are removed, then
  exits with code 78, or 0 under launchd. Its service manager does not restart
  it.
- A provider machine whose runner is revoked is destroyed.

If fencing failed (`RUNNER_FENCE_FAILED`), run `revoke` again: it repeats the
closing and fencing. To reuse the machine, add a new runner and run its join
command there with the new token: the machine enrols as the new runner and the
old identity is moved to `~/.propr/runner/replaced/`.

### Release the slots of a revoked runner's runs

A revoked runner can never confirm that its fenced runs are gone, so their
slots stay charged against the instance, alias and runner limits. Once you
have checked that nothing of those runs is left on the machine (the runner
process removes them itself when their leases lapse; `docker ps` there shows
no `propr-runner-*` container), confirm it:

```bash
propr runner release <id>      # asks first; --yes skips the question
```

Before release, `propr runner list` and **Settings → Runners** show remaining slots as **held**, not confirmed live runs. The revocation time comes from the enrolled machine; the oldest slot age starts at admission to the runner definition, not at revocation or the last heartbeat. Older records without a reliable timestamp show an unknown age.

Only the slots of that revoked machine are released, nested executions first.
The command is refused for a runner that is not revoked: an active runner
confirms its own removals. Do not run it while a run of that machine may still
be going; it would then no longer count against the run limits.

Deleting the runner waits for this: while a revoked runner still holds slots,
`propr runner delete` is refused (`RUNNER_RUNS_HELD`) and the runner stays
revoked, since the release needs its record. Release the slots, then delete it.

## Upgrade the runner process

Upgrade the instance and its runners together. Keep work drained when switching
between pre-release builds that change cleanup confirmation, even when the
wire protocol number stays the same: do not mix old and new workers or
runner supervisors during that rollout.

1. **Drain** the runner: run `propr runner disable <id>` and wait until
   `propr admission` shows nothing running on it. For an upgrade that crosses
   a runner protocol version (v1 to v2 in this release), drain every runner,
   because a v1 runner has no capacity for new runs on a v2 worker.
2. Upgrade the instance (API and every worker).
3. On each runner machine, install the matching CLI with
   `npm install -g propr-cli@<version>`, then restart the service:
   - Linux: `systemctl --user restart propr-runner`;
   - macOS: `launchctl kickstart -k gui/$(id -u)/dev.propr.runner`.
4. Confirm the CLI matches the instance version, then run **Test connection**
   to verify the runner session. Run `propr runner enable <id>` and verify a
   disposable task on that runner. A protocol mismatch is refused when the
   worker opens its run-control channel, not by the connection check.

A restart without a protocol change does not need a drain: the new process
adopts the running containers by their labels. The service file records the
paths of Node and the CLI. If Node moved (for example a new `nvm` version),
run `propr runner install` again.

Provider machines install the CLI version from their settings when they boot
(`provider.cliVersion` on Hetzner Cloud). New machines get the new version;
destroy idle ones to roll them over.

## Recover after a crash

| What crashed | What happens | What to do |
| --- | --- | --- |
| The runner process | Containers keep running. The restarted process (the service manager restarts it) finds them by label, adopts runs whose lease is still valid, and removes and reports those whose lease lapsed while it was down. A second `propr runner run` started while the first still supervises runs relays through its attach endpoint instead of being refused. | Nothing. Output written while no process was attached is not replayed, and the stream marks the gap. |
| The runner machine (reboot) | Leases lapse during the outage. On boot, the runner removes the lapsed runs and reports them. The instance fails those runs and frees their slots only once removal is confirmed. An owning worker's ordinary grace estimate is not removal proof. | Check that the service started: `propr runner status`. |
| The network (NAT timeout, Wi-Fi) | The runner reconnects with backoff (1 s doubling to 1 min). Within the grace window, runs continue and missed output is replayed in order. Past it, the run fails and the runner removes it. | Nothing. Raise both grace values together if outages are longer than 3 minutes. |
| An API process holding sessions | Runners reconnect to another API process. The pending disconnect fence is kept in Redis and carried out by a surviving or restarted API process. | Nothing. |
| A worker | Holders stop renewing. Recovery removes their executions through the runner, and admission waits with `recovering` until that is confirmed. | Restart the worker. Unconfirmed holders stay charged as `recovering`; revocation cannot free them. |

An attached standalone remote execution with unconfirmed removal can be isolated
in the same admission generation. Permanent revocation quarantines it instead. A
transient disconnect permits confirmed cleanup after reconnect when an acquire needs the
slot. Permanent revocation does not reopen that channel. The enrolled runner cannot take
new work, but healthy runners may use spare capacity. The execution still
counts against the instance limit, its agent alias and its runner. If it fills an
applicable limit (for example one charged execution on an instance with limit
one), work waiting on that limit stays blocked. Nested and generation recovery
also continue to block new starts until cleanup is confirmed. For a runner
revoked before this behavior was available, repeating revocation can apply the
fence again if the enrolled runner record still exists. Do not delete admission
keys or assume a stopped supervisor or expired lease stopped its containers.
If cleanup cannot be confirmed through the runner, the instance operator
verifies the machine and confirms it with `propr runner release <id>` (see
[Release the slots of a revoked runner's runs](#release-the-slots-of-a-revoked-runners-runs)).
The quarantine never releases a slot automatically.

A runner can also be connected but still unable to confirm removal. If a
container creation lost its Docker client reply, or the supervisor died while
create was outstanding, a negative engine listing does not prove that the request
cannot complete later. A generic Docker CLI failure cannot distinguish an
engine refusal from a lost reply. The runner keeps the run charged until it can
confirm cleanup; if that evidence never arrives, involve the instance operator
to verify the engine's state and coordinate a drain. Do not clear the runner's
state files or admission records to recover a slot.

## Clean up machines a provider left behind

The controller destroys orphans by itself: a periodic `list` finds machines
tagged with this instance that it no longer tracks, and destroys them. A
failed `destroy` is retried with backoff and raised as a system alert,
because a surviving machine keeps costing money. To check by hand:

1. **Settings > Runners** lists each provider runner's machines with their
   state, age and cost so far. `propr runner list --json` shows the same.
2. Compare with the service:
   - **Hetzner Cloud:** servers labelled `propr-instance=<hash>` and
     `propr-plugin=hetzner-cloud`;
   - **Fly Machines:** `fly machine list -a <app>` with the
     `propr-instance` metadata.
3. A machine still present but no longer listed in ProPR is an orphan. Delete
   it on the service. ProPR never touches machines tagged for another instance
   or created by hand without its tags.
4. Before uninstalling a provider plugin, remove its runner definitions, so
   their machines are destroyed while the plugin can still call `destroy`.

A machine deleted outside ProPR is noticed too. When its runner disconnects,
the controller asks the service for its status, at most once a minute. A
machine the service reports gone is dropped, and a new one is started when
runs wait.
