---
sidebar_label: "Hetzner Cloud"
title: "Hetzner Cloud plugin"
description: "A host runner type on Hetzner Cloud servers: setup, the bootstrap handoff that keeps the enrolment token out of cloud-init user data, labels, pricing and a smoke test."
---
# Hetzner Cloud

The **Hetzner Cloud** plugin (`hetzner-cloud`) is an official
[plugin](../features/plugins.md) that adds a **host** [runner
provider](./authoring.md#runner-providers). ProPR creates a Hetzner Cloud
server when runs wait for a runner of this type and deletes it once it has
been idle; each server runs the long-lived ProPR runner and holds several
runs. The folder is `packages/plugins/hetzner-cloud/`; its README has the
setup steps and the smoke-test checklist against a real project.

## Why Hetzner Cloud

The host provider needs a service that creates a server from a stock image
with a boot script, tags servers so they can be listed exactly, returns prices
through its API and answers each call well inside the 30-second handler limit.
Hetzner Cloud meets each:

- `POST /v1/servers` creates a server from the stock `ubuntu-24.04` image
  with cloud-init user data and answers at once, before the server boots.
- Server **labels** carry the instance and provisioning ids, and
  `label_selector` lists exactly the servers of one instance.
- Server names are unique per project, so a retried `provision` with the same
  provisioning id cannot create a second server.
- `GET /v1/server_types` returns each type's hourly and monthly price per
  location, so `price` needs no price list of its own.

## What a server does at boot

The boot script (`bootScript.ts`, rendered into the server's user data):

1. Redeems the **one-time bootstrap code** at the instance
   (`POST /api/runners/bootstrap`) for the runner's enrolment token, held in
   memory only.
2. Installs Docker (and keeps containers away from the metadata service).
3. Installs Node.js and `propr-cli`, and pulls the agent image.
4. Runs `propr runner join` with the token in that process's environment.
5. Installs and starts the `propr-runner` systemd service, which reconnects
   with the runner's own key; no token is needed again.

### The enrolment token never enters user data

cloud-init keeps a server's user data on disk
(`/var/lib/cloud/instance/user-data.txt`) and Hetzner's metadata service keeps
serving it to every process on the server, so the plugin never puts the
enrolment token there. ProPR passes `provision` a bootstrap handoff
(`input.bootstrap`): a URL and a one-time code. The instance stores the token
sealed under a key derived from the code (only the code's hash is kept), hands
it out to the first redemption only and forgets it at the token's expiry. The
copy of the code cloud-init keeps is therefore spent once the server has
booted; a server whose code was redeemed by anything else fails to join and is
destroyed at the join timeout. The script's output goes to a root-only log
file, not the console, and nothing prints the code or the token.

## Setup

1. Create a Hetzner Cloud project for ProPR's runners only and a **Read &
   Write** API token in it.
2. Install **Hetzner Cloud** on the Plugins page and approve
   `runners.provision`.
3. Enter the token under **Connections**; set **Maximum servers** and **USD per
   EUR** under **Settings**. ProPR checks the token when you save it (one
   `GET /v1/servers`): a token Hetzner rejects is not saved. A **Read-only**
   token passes this check, as Hetzner has no request that reports a token's
   permission short of a write; the first server ProPR creates then fails with
   "set a token with read and write access".
4. Create a runner of kind `plugin` with `"plugin": "hetzner-cloud"`,
   `"provider": "server"` and the settings below; enable the plugin.

| Runner setting | Meaning |
| --- | --- |
| `provider.location` | Location (`fsn1`, `nbg1`, `hel1`, `ash`, `hil`, `sin`). |
| `provider.serverType` | An x86 server type, such as `cx42`. Select a type that lists your location; Arm types cannot run the ProPR agent image. |
| `provider.image` | Stock image; default `ubuntu-24.04`. |
| `provider.agentImage` | Agent image to pull at boot (by digest). |
| `provider.cliVersion` | `propr-cli` version to install; default `latest`. |
| `maxMachines`, `idleSeconds` | The runner's maximum servers and idle time (core scaling settings). |

Before ordering a server, ProPR checks the exact server type and location.
Already configured types remain usable until Hetzner's published retirement
date for that location, provided capacity is available.

## Labels and cleanup

Every server is labelled `propr-instance`, `propr-provisioning-id`,
`propr-runner` and `propr-plugin=hetzner-cloud`. `list` selects by the
instance and plugin labels, so orphan cleanup only ever sees this instance's
servers; `status` and `destroy` check the provisioning label before reporting
or deleting a server.

## Price

`price` reads the server type's net hourly price in the runner's location from
the API, adds the net hourly price of the primary IPv4 each server gets (billed
by Hetzner apart from the server, from `GET /v1/pricing`), and converts the sum
(euros, without VAT) at the plugin's **USD per EUR** rate.

## Outbound hosts

The handlers call `api.hetzner.cloud` only.

## Live acceptance

Besides the smoke-test checklist in the plugin's README, the runner acceptance
run **A5** exercises this provider against a real account: a waiting run
starts a machine, the run completes, the machine is destroyed after the idle
time, the run's cost and its source are recorded, and a machine deleted outside
ProPR is noticed. See
[Runner acceptance](../operations/runner-acceptance.md#a5-and-a6-official-provider-plugins-against-a-real-account)
for the commands and the recorded outcome.
