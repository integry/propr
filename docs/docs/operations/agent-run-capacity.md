---
sidebar_label: "Agent-run capacity"
title: "Read and change agent-run capacity"
description: "What the agent-run limit, per-agent ceilings, queue workers and repository slots each limit, how to read them through REST, MCP and the CLI, and how to change ceilings safely."
---
# Agent-run capacity

Several independent limits decide when an agent container may start. This page explains each one, how to read what they enforce right now, and how to change the per-agent ceilings without interrupting work. The mechanism itself is described in [Physical agent-run admission](../architecture/agent-run-admission.md).

## The limits and how they combine

| Limit | Configured by | What it bounds | Where a job waits |
| --- | --- | --- | --- |
| **Global agent-run limit** | `PROPR_AGENT_RUN_LIMIT` with `PROPR_INSTANCE_ID` (self-hosted opt-in); Hosted: the `WORKER_CONCURRENCY` entitlement | Agent executions running at once across every API and worker process of the instance, on every runner (Docker, Sprites, Fly Machines, operator runners) together. | At the admission boundary, just before the container, Sprite run or Machine is created. |
| **Per-agent ceiling** | `PROPR_AGENT_RUN_ALIAS_LIMITS` | Agent executions one direct agent alias may run at once, on any runner, inside the global limit. | Queue jobs are **deferred** (delayed in the queue, worker released); other launches wait at the boundary. |
| **Per-runner limit** | The lower of the limit the runner infers and the runner definition's `limit` (see below) | Executions on that runner at once, inside the global limit. On Fly Machines, build Machines and Machines kept past their run count against it too. | At the admission boundary, with wait reason `runner_limit`. |
| **Nested executions per parent** | `PROPR_AGENT_RUN_NESTED_LIMIT` (default 4) | Executions charged under one running parent (tasks of an orchestrating goal, analyses for an automation run). | Refused, never queued. |
| **Queue worker concurrency** | `WORKER_CONCURRENCY` per worker (or the persisted `worker_concurrency` setting with `CONFIG_REPO`) | Jobs each worker process runs at once, agent or not. | In the queue's waiting state. |
| **Repository workflow slots** | `limits.max_parallel_tasks` in `.propr/workflow.yml` | Runs of one repository at once. | Deferred in the queue. |

A launch needs room in **every** limit that applies to it. The per-agent ceiling never reserves capacity: an agent below its ceiling still needs a free global slot, and slots an agent does not use are available to every other agent. A queue job holds its worker slot while it waits at the admission boundary for the global limit; it releases it while it is deferred for an agent ceiling or a repository limit.

**Subscription usage is a different thing.** Provider quota (Claude, Codex and other subscriptions, measured by [Agent Tank](./agent-tank.md)) is reported by `get_provider_usage`, `get_provider_status` and the automation routes `GET /api/automation-definitions/:id/capacity`. Those "capacity" routes answer "how much of the provider subscription is left", not "how many containers may run". The admission report below never includes subscription usage, and the usage routes never include admission.

## Reading what admission enforces

The same report is available three ways:

| Surface | How |
| --- | --- |
| REST | `GET /api/agent-run-admission` (any signed-in member; see the [API reference](./api-reference.md)) |
| MCP | `get_agent_run_admission` (read scope) |
| CLI | `propr admission` for a table, `propr admission --json` for the raw response |

The report contains:

- `admission.enabled`: whether admission is on. With admission off the report says so, `admission.global` is `null`, `agents` is empty, and the other limits are still returned. Nothing errors.
- `admission.global`: the limit and its source (`PROPR_AGENT_RUN_LIMIT` or `hosted_entitlement`), the admission generation, the nested limit and its source, and:
  - `configuration`: the limit and generation stored in Redis (`stored`), compared with the configured ones above. `status` is `current` (they match), `uninitialized` (nothing stored yet; the first admission stores them), `pending_generation` (the configured generation is higher: the next admission attempt fences and removes every older reservation, then switches), `mismatch` (same generation with another limit, a lower generation, or an unreadable stored record) or `missing` (nothing stored while holder records remain). With `mismatch` or `missing`, `admitting` is `false`: admission refuses every launch, so `limit` minus `inUse` is not free capacity, and `propr admission` prints `refused` instead of the limit. Runner identities (Docker daemon IDs, provider accounts) are neither shown nor compared: the report does not query any runner, so a runner endpoint change still reads as `current` here while admission refuses it.
  - `inUse` and `holders` (`reserved`, `running`, `draining`, `recovering`): top-level executions, each taking one global slot. `recovering` includes holders whose lease expired: the next admission attempt recovers them. Isolated standalone holders on remote runners still count, but only their runner is excluded if healthy capacity remains. Other unconfirmed and generation recovery still block new starts.
  - `nested`: executions charged under a parent, shown apart from holders: `chargedUnderParent` (same agent as the parent, no second slot) and `countedAgainstOtherAgent` (another agent, which counts against that agent's ceiling).
  - `waiting`: launches waiting at the boundary, split into `globalLimit`, `agentCeiling`, `runnerLimit`, `recovering` and `starting` (registered, first reply pending).
  - `deferred`: queue jobs delayed until an agent has capacity.
  - `unattributedHolders`: holders without an agent alias (records written before ceilings existed, or the documented global-only exemption).
- `agents[]`: one entry per direct agent with a ceiling or with current work (including jobs still deferred for an agent whose ceiling was removed): `ceiling` (`null` = global limit only), `inUse` (what the ceiling is compared with), `holders`, `nested`, `waiting`, `deferred`, and `tasks` (task ID, state, wait reason).
- `runners[]`: one entry per runner with a limit or with current work: `runner` (its id), `limit` (the runner definition's `limit`; `null` = global limit only), `inUse` (what the limit is compared with), `holders` (top-level executions on it, by state), `nested` (`chargedUnderParent`: nested on the parent's own runner; `countedAgainstLimit`: nested from a parent on another runner) and `waiting` (launches waiting for this runner, by reason). Tasks in `agents[].tasks` name their `runner`.
- `queueWorkers`: worker job slots in use and in total (summed from the concurrency each live worker reports; `null` when a worker has not reported).
- `repositoryWorkflowSlots`: per repository whose running work carries a limit, slots in use, the limit and jobs waiting for a slot. The list is complete (every such repository the caller may see). A repository with a limit but nothing running is not listed. When Redis could not be read, `repositoryWorkflowSlots.unavailable` says why and the empty list means unknown, not idle; `propr admission` then prints `unavailable` instead of `none in use`.

Each limit outside admission carries a `label` saying what it is. A waiting launch's reason comes from the same atomic decision that admits it, so the split matches what admission enforces.

### What the report never shows

No holder tokens, container IDs, Docker daemon identity, instance ID, Redis keys or environment values other than the limits themselves. Counts always cover all work. Task IDs and repository names are included only for callers allowed to see them: in REST, tasks that exist (members can read every task), none for the read-only demo viewer; in MCP, tasks and repositories inside the grant that the repository policy allows.

### Logs and the task timeline

The admission log lines `Physical agent admission waiting` and `Physical agent admitted` carry `agentAlias` (`null` for an unattributed launch), the ceiling (`aliasLimit`) when there is one, and the reason for the wait (`waitReason`: `global_limit`, `alias_limit` or `recovering`; on the admitted line, the last reason it waited for, `null` when it was admitted at once, and `waitedMs`). A deferred task's timeline row reads `Waiting for agent capacity: <alias> (limit N)` with metadata `agentCapacityAliases` and `agentCapacityCeilings`; when a later deferral waits for a different agent or ceiling, it starts a new row instead of rewording the old one.

### Hosted Fleet queue status

`GET /api/internal/hosted/queue` reports `waiting`, `active` and `deferred`. Jobs deferred for an agent ceiling or a repository limit sit in BullMQ's delayed state and come back by themselves, so they are pending work: a drain is not complete while `deferred` is above zero. Delayed jobs that are only waiting out a retry backoff are not counted. The count covers the whole delayed set, however large.

## Changing per-agent ceilings

Set `PROPR_AGENT_RUN_ALIAS_LIMITS` to comma-separated `alias=N` entries of **direct** agent aliases, for example `local-llama=1,claude-prod=3`. Each `N` is a positive integer no greater than the global limit; each alias appears once; synthetic aliases are rejected (the direct agent a synthetic agent routes to is charged). Set the **same value on the API and every worker** and restart them. An invalid value stops the process at startup, so a typo never leaves an agent uncapped.

- **No drain.** Ceilings are not part of the fenced admission identity: every acquire passes the current value. Raising or lowering a ceiling needs no generation bump and no drain.
- **Raising** takes effect for new admissions as soon as a restarted process runs. Jobs already deferred for that agent re-enter when one of its holders is released, and at the latest after their backoff (at most five minutes).
- **Lowering** never stops running work. Running executions finish normally; the agent admits nothing new until `inUse` falls below the new ceiling, and its queue jobs are deferred meanwhile. The report can briefly show `inUse` above `ceiling`.
- **Removing** an entry (or unsetting the variable) leaves that agent limited by the global limit only. Jobs already deferred for it re-enter after their backoff and then proceed without a ceiling check. Until then the report still lists that agent, with `ceiling: null`, and counts those jobs in `deferred`.
- **Rollback** is the same operation with the previous value: restore it on every process and restart. Nothing in Redis needs editing.

## Per-runner limits

Each runner infers how many runs it can hold, and the operator can set a lower `limit` on its definition. Admission enforces the lower of the two, read again before every acquire attempt:

| Runner | Inferred limit |
| --- | --- |
| Docker | The CPUs and memory `docker info` reports, divided by the per-run limits (`AGENT_CONTAINER_CPU_LIMIT`, `AGENT_CONTAINER_MEMORY_LIMIT`); the lower of the two, and at least one. Without `AGENT_CONTAINER_CPU_LIMIT` the per-run CPU limit is the one containers are launched with, the worker's CPUs up to four, not the daemon's. On Docker Desktop these are the CPUs and memory assigned to its Linux VM, not the Mac's totals. Read once and refreshed every five minutes; a failed read keeps the last one, and with no reading the runner infers no limit. |
| Sprites | The task pool size: the Settings override (Redis), else `PROPR_SPRITES_MAX` or the default, within `PROPR_SPRITES_TOKEN_MAX` less the login Sprite. |
| Fly Machines | `PROPR_FLY_MACHINES_MAX`; unlimited without it. |
| Remote runner (`remote`) | The CPUs and memory the runner's Docker engine reports (in its `capabilities`), divided by the per-run limits as for Docker, and at least one. It is cached for a minute. While the runner is not connected, its last report stands; before any report, nothing is inferred. A runner refused for its protocol version infers 0. |
| Ephemeral runner (`ephemeral`) | 1: a disposable runner accepts exactly one run. |
| Provider-backed runner (`plugin`) | `maxMachines` × `runsPerMachine` (one run per machine on an `ephemeral` provider). The machines themselves are bounded separately: by `maxMachines` per runner and by `PROPR_PROVIDER_MACHINES_MAX` (default 10) for every provider runner together. |

`PROPR_FLY_MACHINES_MAX` also seeds the operator limit of the built-in `fly-machines` runner. Set a runner's operator limit with `propr runner limit <id> <n|none>` or **Settings > Runners > Set limit**. `propr admission` and **Settings > Runners** show the inferred, operator and effective limits side by side. See [Operate runners](./runner-operations.md#scaling-limits). Each runtime reports its inference through `AgentRuntime.capacity()`, with its source and, where known, the provider-side usage counted beside admitted runs.

- **No drain.** Like per-agent ceilings, runner limits are outside the fenced admission identity: an operator change (or a new `docker info` reading) applies to the next acquire, including those of runs already waiting.
- **Lowering** a limit below the number of running runs stops none of them. The runner admits nothing new until its count is under the limit.
- **Fly Machines share one limit through the ledger.** An admitted run's agent Machine is charged to its admission holder. Build Machines, Machines kept past their run (for credential or workspace recovery, or a create whose outcome is unknown), login Machines and build Machines an earlier worker left are entries of the runner's usage set beside the ledger (`…:usage:fly-machines`), which every worker's acquire counts. Each entry is renewed by the worker that owns it. When that worker stops, its entries keep counting: about a minute later another worker serving the runner adopts them, renews them, and frees each one only once Fly confirms its Machine destroyed (or, for a Machine never found, once the lost-create window has passed). Each entry is bound to the Fly app its Machine lives in: only a worker configured with that app adopts it, so a worker pointed at another app never frees it. Adoption takes the entry over: a worker that stalled past its lease can no longer renew or remove it, and checks it still owns its entry immediately before each Machine create, so it creates nothing once its capacity was given away. Machines kept past their run are recorded even while the runner has no limit, so a limit set later counts them. A build Machine started by an admitted run never waits: the run's holder already reserved its slot. A nested run charged under its parent's slot on the same runner takes its own usage entry for its Machine (and any build Machine it starts); when the runner is full it is refused at once rather than queued behind its own parent. With admission off there is no shared ledger, and `PROPR_FLY_MACHINES_MAX` stays a limit per worker process, as before.

## Changing the global limit

The global limit is different: it is part of the stored admission configuration, fenced by a **generation**. Changing `PROPR_AGENT_RUN_LIMIT` (or the Hosted entitlement) without also raising `PROPR_AGENT_RUN_GENERATION` makes admission refuse with `configuration/daemon mismatch`, and draining does not clear it; the report then shows `configuration.status: mismatch` with the stored limit and generation. To change it:

1. Pick a new, never-used generation (increment the last one) and lower any ceiling that would exceed the new limit.
2. If running work should finish, stop intake and wait until the report shows no holders, waiting launches or deferred jobs.
3. Set the new limit and generation on every process together and restart them. Until the first admission attempt switches it, the report shows `pending_generation`; afterwards `current`.

The first admission with the new generation fences every older reservation, removes their containers and releases them before anything new starts: work still running under the old generation is interrupted, which is why step 2 matters. **Rollback** is another change: the previous limit with a **new, higher** generation, never the old generation number. See [Fleet resize](../architecture/agent-run-admission.md#fleet-resizereconcile-integration).

## Rolling restarts with mixed versions

Admission has had three incompatible protocol changes. **Do not roll across any of these boundaries**; each needs the coordinated drain below.

- **`nested-v1`** (nested admission). Its configuration identity prefixes the Docker daemon ID with `propr-agent-admission/nested-v1/`.
- **`runners-v1`** (one admission ledger for every runner). The stored configuration's `daemon` field is exactly `propr-agent-admission/runners-v1/ledger`. Each runner's own identity (a Docker daemon ID, a Sprites account, a Fly app) is fenced separately in `propr:agent-admission:{sha256(PROPR_INSTANCE_ID)}:runners`. Holder records carry the runner id and the execution handle. Sprites and Fly Machines runs take holders for the first time, so their runs count against `PROPR_AGENT_RUN_LIMIT`, `PROPR_AGENT_RUN_ALIAS_LIMITS` and the Hosted entitlement.
- **`runners-v2`** (per-runner limits). The same layout, with the `daemon` field `propr-agent-admission/runners-v2/ledger`. The acquire also counts the runner's usage set (`…:usage:<runner id>`), and Fly build Machines, Machines kept past their run and login Machines are recorded there instead of in each worker's memory. A `runners-v1` worker ignores that set: beside `runners-v2` workers it would admit a run, and create a Machine, while the set already fills `PROPR_FLY_MACHINES_MAX`. The protocol change makes the two refuse each other's ledger instead.

Old and new processes use the same holder keys, but their configuration identities differ in the `daemon` field. Legacy acquire compares the whole identity, and legacy recovery compares that field even across a generation bump. Both directions therefore fail closed, even after a generation bump or when the holders hash is empty. This keeps a `nested-v1` worker from recovering a holder it cannot interpret: a Sprites or Fly holder, or a container on another Docker runner's daemon. It also keeps an older worker from admitting runs uncounted beside the new ledger, or, for `runners-v1`, beside the provider resources in the usage set.

**ProPR 0.9.4 to 0.9.5 also crosses the BullMQ v5/v6 boundary.** Follow the [BullMQ queue upgrade guide](./bullmq-upgrade.md) even when admission is disabled. The admission procedure below supplements that guide: take and verify matched, restorable pre-upgrade Redis and SQLite snapshots before changing the ledger or migrating either store, and keep intake fenced until the queue checks also pass. If reverting after v6 writes, fence intake, resolve surviving runner resources with the existing version, quiesce all processes, and restore the matched pre-upgrade Redis and SQLite snapshots together with the old binaries. Do not reverse the ledger in place against v6-written state or point v5 at it. Reconcile later tasks and external effects before reopening intake.

For an upgrade across an admission boundary (and for rollback when the BullMQ snapshot restore above is not required):

1. Stop new intake and all sources of new executions, including scheduled work, API analysis and indexing. Let the existing version finish or cancel its work and complete recovery. Confirm no holders, nested executions, waiting launches or deferred jobs remain; an older queue response without `deferred` means unknown, so inspect delayed capacity jobs too.
2. Stop **every** API, worker, indexing worker and other execution process for the instance. Ensure no suspended process or in-flight create/removal can resume. Confirm that no execution of the instance survives on any runner. On each Docker daemon, look for containers labelled `propr.agent-admission.instance=sha256(PROPR_INSTANCE_ID)`. On Sprites, look for agent sessions on the deployment's task Sprites. On Fly Machines, look for **every** Machine the instance created in the app, not only running `propr-<uuid>` agent Machines: stopped agent Machines kept for recovery, image build Machines and login Machines occupy capacity too, and the other protocol cannot see them (a `runners-v1` worker keeps them only in its memory; a `runners-v2` worker records them in the usage set, which `runners-v1` never reads). Destroy them with the existing version or by hand. A zero holder count alone is insufficient. Resolve surviving work with the existing version before proceeding.
3. With all execution processes stopped, verify the instance's holders hash is empty. Delete **only** its admission configuration key (`propr:agent-admission:{sha256(PROPR_INSTANCE_ID)}:config`) in the correct Redis database. On a rollback from `runners-v1` or `runners-v2` to `nested-v1`, also delete its runners key (`…:runners`). Across the `runners-v1`/`runners-v2` boundary, in either direction, confirm each runner's usage set (`…:usage:<runner id>`) is empty once its Machines are destroyed, and delete it and its owners hash (`…:usage:<runner id>:owners`) if entries remain after the provider shows nothing; the runners key can stay. Keep the instance ID, Redis endpoint and runner endpoints unchanged; never clear holder records to force an upgrade.
4. Deploy the target version to every execution process with matching limits, generation and per-agent policy, then restart and resume intake. The first admission checks emptiness and initializes the new identity. Under `runners-v1` and `runners-v2`, each runner's first admission also checks that runner's emptiness and registers its identity (a runner already registered keeps its entry). Confirm capacity reports show `current`. Keep incompatible old processes stopped: their acquire and recovery calls will be refused after initialization.

The stopped interval is required because legacy release has no configuration check, and a process already holding a recovery result could resume after a reset. Checking Redis and runner emptiness while processes can still mutate either system does not close that avoidable window. Redis and the runners do not offer a shared atomic operation; the procedure relies on quiescing all execution processes before resetting the configuration.

### Runner protocol version

The runner protocol between the instance and `propr runner` processes is versioned separately from admission (currently v2: `RUNNER_PROTOCOL_VERSION`). An instance refuses a runner whose version it does not support, and a refused runner infers a limit of 0, so nothing is admitted on it. Crossing a runner protocol version takes the same kind of drain on the runners: disable them and wait for their runs to finish, upgrade the instance, install the matching CLI on every runner and restart it. See [Upgrade the runner process](./runner-operations.md#upgrade-the-runner-process). The coordinated drain for the admission protocol change (`nested-v1` to `runners-v2`) is described above and in the release notes.

### Changing a runner's endpoint

A runner's identity must not change while it has holders. A different Docker daemon behind the same runner id, another Sprites token or another Fly app is refused with `runner identity mismatch for runner <id>` until the runner is drained. Recovery in another process confirms removal only through a runner whose current identity matches the stored one, because an absence on another daemon or account proves nothing. To move a runner, drain its work, stop the processes that launch on it, and delete its entry from the runners hash (`HDEL …:runners <runner id>`). Then restart with the new endpoint. Other runners keep running. Two runners with different identities (for example two Docker daemons) are separate runner ids and need nothing of this.

Rolling restarts **within the same protocol** remain supported. Each process admits by its own `PROPR_AGENT_RUN_ALIAS_LIMITS`; while values differ, the report shows the policy of the API that answered. Use the same policy on every process for consistent ceilings.
