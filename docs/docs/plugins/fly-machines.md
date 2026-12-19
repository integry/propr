---
sidebar_label: "Fly Machines"
title: "Fly Machines plugin"
description: "An ephemeral runner type on one-off Fly Machines: setup, the one-run join credential, metadata tags, cleanup and a smoke test."
---
# Fly Machines

The **Fly Machines** plugin (`fly-machines`) is an official
[plugin](../features/plugins.md) that adds an **ephemeral** [runner
provider](./authoring.md#runner-providers). For each run, ProPR starts the
agent image as a one-off Fly Machine; the runner inside joins, runs that one
run and exits, and the Machine is destroyed. The folder is
`packages/plugins/fly-machines/`; its README has the setup steps and the
smoke-test checklist against a real account.

## Why Fly Machines

The ephemeral provider needs a service that starts a container image on
demand with an environment, destroys it when it exits, tags it for exact
listing and answers well inside the 30-second handler limit. The Machines API
meets each:

- `POST /v1/apps/{app}/machines` starts the agent image with `env`, a
  `restart: no` policy and `auto_destroy`, and answers before the Machine has
  booted.
- Machine **metadata** carries the instance and provisioning ids, and
  `GET …/machines?metadata.<key>=<value>` lists by them.
- Machine names are unique in an app, so a retried `provision` finds the first
  attempt's Machine.
- A dedicated app with no services keeps the Machines private.

## Price

The Machines API returns no prices, so the plugin carries Fly's **published
list prices** ([fly.io/pricing.md](https://fly.io/pricing.md), also on
[Fly's pricing page](https://docs.fly.io/about/pricing)), as of 2026-12-15. A
run's rate is the hourly price of the runner's guest in its region:

- the preset for the CPU kind and CPU count (`shared-cpu-2x`, `performance-4x`,
  …) at its Ashburn monthly price, which includes 256 MB (shared) or 2 GB
  (performance) per CPU;
- more memory at $6.00 per GB per month;
- times the region's multiplier (1.000 in iad and ewr, 1.154 in fra, up to
  1.615 in gru), over 730 hours a month.

For example, `shared`, 2 CPUs, 4096 MB in `fra` is ($4.39 + 3.5 GB × $6.00) ×
1.154 / 730 = **$0.040137 an hour**. A running Machine's root filesystem is not
billed separately, and the run bills only while its Machine exists, which is
how ProPR measures it.

Reservations, discounts and plan credits are not applied, so this is an upper
bound of what Fly charges. A runner without a region (Fly then picks one), a
region the table does not list, or a CPU count Fly has no preset for is
unpriced. Set the runner's own rate to replace the list price:
`propr runner rate <id> --per-hour <usd>`. The table is updated with the
plugin when Fly changes its prices.

## The Machine and its join credential

Each Machine gets only the ephemeral runner's environment:
`PROPR_RUNNER_URL`, `PROPR_RUNNER_TOKEN` and `PROPR_RUNNER_EPHEMERAL=1`. The
token is a one-time enrolment token of a `kind=ephemeral` runner, which takes
exactly one run and expires with the runner's join timeout. The image's
entrypoint runs `propr runner run --ephemeral` as uid 0 (the Machine's process
runs as `root`); it removes the token from its environment once joined and
keeps its key in a temporary directory that is deleted on exit. The plugin
adds no files, mounts or services.

## Setup

1. Create a dedicated Fly app for the runners, with no services or public IPs,
   and a deploy token for it (`fly tokens create deploy -a <app>`).
2. Install **Fly Machines** on the Plugins page and approve
   `runners.provision`; paste the token under **Connections** whole, as
   printed, `FlyV1 ` included. ProPR sends it as the whole `Authorization`
   header, as Fly expects, and refuses a token without that prefix as it is
   entered. When you save it, ProPR lists this plugin's Machines in the app of
   each Fly Machine runner and refuses a token Fly rejects for one of them. A
   deploy token belongs to one app, which is a runner setting: before the first
   runner exists there is nothing to check it against, so it is saved as
   **not verified** and checked by the first run. Use the same dedicated app
   for all runners that share this connection. Turning a runner off stops new
   placements, not machine cleanup, so keep access to its app until cleanup
   is complete. A refused save leaves the previous token unchanged.
3. Create a runner of kind `plugin` with `"plugin": "fly-machines"`,
   `"provider": "machine"` and the settings below; enable the plugin.

| Runner setting | Meaning |
| --- | --- |
| `provider.app` | The dedicated Fly app. |
| `provider.image` | Agent image by digest (`PROPR_REMOTE_RUNNER_IMAGE`). |
| `provider.region` | Fly region code; empty lets Fly choose. |
| `provider.cpuKind`, `provider.cpus`, `provider.memoryMb` | Machine size; default shared, 2 CPUs, 4096 MB. |

## Metadata and cleanup

Every Machine's metadata carries `propr-instance`, `propr-provisioning-id`,
`propr-runner` and `propr-plugin=fly-machines`. `list` filters by the plugin
and the instance, so orphan cleanup only ever sees this instance's Machines;
`status` and `destroy` check the provisioning id first. `destroy` force-stops
and destroys a Machine and succeeds when it is already gone.

## Outbound hosts

The handlers call `api.machines.dev` only.

## Live acceptance

Besides the smoke-test checklist in the plugin's README, the runner acceptance
run **A6** exercises this provider against a real account: a waiting run
starts a machine, the run completes, the machine is destroyed after the idle
time, the run's cost and its source are recorded, and a machine deleted outside
ProPR is noticed. The run's cost shows source `provider_price`, from the list prices above. See
[Runner acceptance](../operations/runner-acceptance.md#a5-and-a6-official-provider-plugins-against-a-real-account)
for the commands and the recorded outcome.
