---
sidebar_label: "Runners"
title: "Manage and observe runners"
description: "Settings > Runners, propr runner, the MCP runner tools, live runner updates, runner events for plugins, runner health alerts, and where a run executed."
---
# Runners

A **runner** is where agent runs execute: the built-in `docker`, `sprites` and
`fly-machines` runners, operator-defined runners stored with the instance
settings, remote machines running `propr runner`, and provider-backed runners
whose machines an installed plugin provisions. Agents list the runners they may
use in order of preference; a run waits on the first and spills to the next
after `PROPR_AGENT_RUNNER_SPILL_SECONDS` (see
[Agent-run capacity](./agent-run-capacity.md)).

To add, size, price, revoke, upgrade or recover runners, see
[Operate runners](./runner-operations.md). For how runners work, see
[Runner architecture](../architecture/runners.md). The recorded acceptance on
real machines is in [Runner acceptance](./runner-acceptance.md).

## What each runner shows

Every surface reads the same model (`GET /api/admin/runners/status`):

| Field | Meaning |
| --- | --- |
| Kind | `docker`, `sprites`, `fly-machines`, `remote`, `ephemeral`, or `plugin` (provider-backed). |
| OS / architecture, emulation | What a remote runner reports about its host, and whether it runs the amd64 agent image under emulation (slower). |
| Connection, last seen | `connected`, `disconnected`, `pending` (not enrolled yet) or `revoked` for enrolled runners; `not_applicable` for runners of the worker host. |
| Capabilities | Bind mounts, restricted networking, ProPR MCP transports, reattach, runtime packages, Extension Library classes. |
| Limit | **Inferred** by the runner from its resources, **operator-set** on its definition, and the **effective** limit admission enforces (the lower of the two). |
| Running, waiting | From the admission ledger, with the reasons launches wait (runner limit, global limit, agent ceiling, recovering, starting). |
| Rate and source | The runner's own rate (`operator`), its provider's price (`provider`), `PROPR_COMPUTE_RATES` (`rate_table`) or `none`, with the hourly list price. |
| Packages | The runtime package status for the runner. |
| Machines | Provider-backed runners: each machine with its state, age and cost so far. |
| Health | `ok`, `disabled`, `disconnected`, or `at_limit` (full for `PROPR_RUNNER_AT_LIMIT_ALERT_SECONDS`, default 300). |

Built-in runners are configured from the environment: their limit, rate and
enabled state cannot be changed from these surfaces. Define a runner of the
same kind to manage it.

## Settings

**Settings > Runners** lists every runner and offers, to administrators:

- **Add remote runner**: creates the runner and shows the join command with a
  one-time enrolment token (`propr runner join <url> --token <token> --no-connect && propr runner install`)
  and the same command over SSH. The token is shown once and expires
  (one hour by default).
- **New join token** (a remote runner that has not joined yet): replaces the
  token when it was lost or expired before the machine joined, and shows the
  join command again. The previous token stops working.
- **Add provider runner**: pick a runner provider of an installed plugin; its
  settings form is generated from the plugin's manifest, plus the scaling
  limits (maximum machines, warm machines, runs per machine, idle and join timeouts).
- **Set limit**, **Set rate**, **Enable** / **Disable**, **Revoke** (remote runners) and **Test connection**.

The agent editor lets you choose the runners an agent may use and order them.

The page updates without a reload: runner state changes (connected,
disconnected, revoked, limit or settings changed, machine starting or destroyed), running
and waiting counts and the CPU and memory load runners report arrive over the
socket (`subscribe:runners`, event `runner:update`). Only roles that may see
instance settings (`instance.manage_settings`) can join; load updates are
throttled to one per runner every five seconds.

## CLI

```bash
propr runner list [--json]
propr runner add <name> [--id <id>] [--label <label>] [--ssh <user@host>]
propr runner add <name> --provider <plugin>/<provider> --max-machines <n> [--setting key=value ...]
propr runner token <id> [--expires-in <seconds>] [--ssh <user@host>]   # new join token for a runner not joined yet
propr runner set <id> [--max-machines <n>] [--setting key=value ...] [--unset key ...]   # change a provider runner in place
propr runner limit <id> <n|none>
propr runner rate <id> --per-hour <usd> | --monthly <usd> | --clear
propr runner enable <id>
propr runner disable <id>
propr runner revoke <id> [--yes]
```

Use the first column of `propr runner list` for `<id>`. If the definition
`gpu` points to `mac-1`, `token gpu` and `revoke gpu` act on the enrolled
machine `mac-1`, affecting every alias of that machine. The listed definition
takes precedence over a same-named machine. An enrolled id that is not a
definition id still works directly. Limit, rate, settings, enable and disable
apply to the definition itself. See
[Change a provider runner's settings](./runner-operations.md#change-a-provider-runners-settings).

`propr admission` adds a per-runner table; `propr status` (when the local stack
is running) and `propr remote-status` add one row per runner with its health.

## MCP

- `list_runners` (instance-settings permission) returns the runner model above.
- `set_runner_limit` (member-administration permission) sets or clears an operator limit.
- `get_agent_run_admission` reports, per runner, its connection, effective
  limit, counts, wait reasons and the tasks on it.

## Runner events for plugins

Four events are published for plugins and MCP clients:

| Event | When |
| --- | --- |
| `runner.connected` | An enrolled runner's session opened. |
| `runner.disconnected` | Its session ended (closed, keepalive timeout, revoked). |
| `runner.at_limit` | The runner had no free slot, with launches waiting, for the alert window; once per episode. |
| `runner.provision_failed` | A provider plugin could not provision a machine (`retrying` says whether it tries again). |

The machines a provider plugin starts enrol as runners of their own, but
agents name the provider-backed runner, not its machines: a machine's session
opening or ending publishes no `runner.connected` / `runner.disconnected`
(the Runners page still shows the machine starting, joining and being destroyed).

**Where they are published.** The event journal is per repository; runner
events belong to no repository. Rather than a second, instance-wide journal,
they are written to the same journal (`repository_events`) in the `runner`
domain under one reserved instance stream, `_instance/runners` (GitHub owner
names cannot start with `_`, so no repository shares it). Plugins subscribe to
them like to any event (`on: runner.disconnected`), with the same cursors,
retries, retention (30 days) and delivery log; a plugin limited to some
repositories still receives them. The Slack, Discord, Teams and outbound
webhooks plugins can report them.

## Health alerts

`/api/status` carries one row per runner and a warning for each runner that an
enabled agent lists and that is `disconnected` or `at_limit`
(`runner_disconnected`, `runner_at_limit`). The system health watcher pushes the
change to connected clients, and administrators get a system alert in the
inbox, resolved when the runner recovers.

## Where a run executed

The task page shows the runner the latest run executed on. The timeline's
placement event (`agent.runner`) names the runner and, when the run spilled,
the runner it waited on and for how long ("spilled from `gpu-box` after 1m 30s").

Select a run in the task timeline and open **Run details** to inspect what that
run recorded: its runner, placement, container name, setup and connection
events, and measured usage. **Observed runner** is used when the history does
not identify a configured runner for that attempt. **Effective agent CLI** is
the CLI version recorded for the agent profile at dispatch. A different
**Configured agent CLI** is shown when recorded, for example if a newly
configured version is still being prepared. The **Configured agent image
digest** is from the profile's image reference. These entries are not
independent measurements of the remote executable or image. Setup durations
are only shown when both ends of a step were recorded on the same runner and
container.
The disclosure omits missing measurements and does not infer a provider machine
ID or teardown outcome from the timeline text.
