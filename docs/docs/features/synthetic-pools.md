---
sidebar_label: "Synthetic Pools"
title: "Pool agent accounts for capacity and failover"
description: "Create virtual agent pools to rotate accounts, balance capacity, and retry eligible calls without changing task routing."
---

# Synthetic Pools

Synthetic pools give a stable virtual agent/model identity to a set of existing direct agent accounts. They are useful for rotating between two accounts from one provider, balancing capacity, or failing over to a different provider without changing repository, planner, review, or issue configuration.

## Concepts

- A **synthetic agent** is a virtual coding agent. It has an alias and one or more synthetic models but no provider credentials of its own.
- A **synthetic model** is a virtual model ID exposed in ProPR's instance catalog and model selectors.
- A **pool member** is one direct-agent alias and one physical model supported by that direct agent. A synthetic agent can never be a member of another pool.
- A **priority tier** is the set of currently eligible members with the same priority, from 0 through 100. Routing considers only the highest eligible tier.
- A **usage cap** makes a member ineligible when its current session or weekly usage reaches a configured percentage.
- **Failover** retries a synthetic call on another eligible member after a retryable physical failure.

Synthetic choices use a neutral layers icon in the UI because the pool is not owned by a provider. Task lists keep their model column concise by showing the virtual model. Playground results, task details, task-history attempts, and LLM logs also show the physical agent/model that actually ran.

## Configure in the Web UI

Installation administrators can open **Coding Agents → Synthetic Pools** to create, edit, enable, disable, or delete pools. Each virtual model supports **Round robin** or **Usage based** routing, an enabled state, and one or more direct members. Each member has an enabled state, priority, and optional session and weekly maximum percentages.

The member picker contains only configured direct agents and their supported physical models. Disabled direct agents remain visible for correcting existing configuration but are not eligible at runtime. Demo mode is read-only and disables every mutation.

Backend validation is authoritative. A rejected save keeps the editor and unsaved values open and associates a validation message with its nested model/member field when the response contains a field path.

### Automatic accounts for one provider

Under **Coding agents → Direct agents → Account switching**, enable automatic selection for the provider.
Choose the provider’s **accounts (automatic)** option and the exact model in the repository or task selector. Codex, Claude, Antigravity, Grok, OpenCode, Vibe and Pi can be enabled separately. Dot has its own connected-worker routing.
Upgrade the server and all workers and apply the database migration before enabling a group.
Native rotation uses the instance’s existing private credential trust root (first configured `PROPR_CREDENTIAL_ENCRYPTION_KEY`, `SYSTEM_TASK_SECRET`, or `SESSION_SECRET`), with at least 32 characters and no example placeholder. Keep it identical across the API and workers. A missing or invalid root makes automatic account selection unavailable; named account pins still work. Drain grouped tasks before rotating the root: saved account bindings cannot silently resume under a different key.
Enabling a group does not change any existing repository, agent default, or direct account pin.
It creates no editable synthetic pool. Keep using Synthetic Pools for cross-agent/model fallback.

Automatic routing considers only enabled accounts of that provider with the exact selected model, a ready runner, and a distinct, verifiable local execution credential context. With bundled Agent Tank, fresh applicable subscription windows influence rotation for Codex, Claude, Grok and Antigravity. Known exhausted accounts are skipped. When some measured accounts have over 10% remaining across their applicable windows, measured accounts below that threshold are deprioritized; accounts with unknown quota still take turns. If all measured accounts are low, rotation includes all non-exhausted eligible accounts. Antigravity's distinct model groups and Grok's weekly/monthly windows remain separate; unrelated model limits do not block a run.
OpenCode, Vibe and Pi currently use ordinary round robin; OpenCode Go usage does not describe every OpenCode model or credential. Missing, stale, unavailable or unverified usage is also ordinary round robin, not a claim that quota remains. Manually disable an exhausted or otherwise unavailable physical account. An external alias-only Agent Tank reading cannot prove that the local execution credential owns the reported quota.
Capacity is charged and credentials are handled under the chosen physical account; a running call is not replayed with another account. Task history records the chosen account alongside the group.
Disabling rotation hides the group for new work; change saved group selectors to a physical account first. Profiles with custom environment overrides are excluded because they can override which credentials execute. Accounts with ambiguous custom provider or credential configuration remain available as explicit direct selections, not automatic rotation members. For Vibe and Pi, configured local credentials must identify the selected provider; OpenCode needs a supported login store or an explicitly supported free model. Shared credential homes, aliases and symlinks are not extra account slots. Different login stores may still be the same subscription: ProPR can identify matching local credential inputs, not prove distinct provider billing accounts.
If a verified active CLI is below the catalog minimum for the model, that account is excluded. Readiness is not a paid provider entitlement probe.
Persistent tasks keep the selected account across worker restarts and retries; a changed credential context, removed account, or known exhausted bound account does not silently replace it. A new task may choose another eligible account before its initial invocation. To retry with another account after work has started, start a new task after disabling the unavailable account; a started task is not automatically replayed.
Native goals and explicit Playground account picks remain direct.

### Same-provider round robin

Create two direct Codex agents, such as `codex-account-a` and `codex-account-b`, using separate credential directories. Add both with the same physical model to one enabled virtual model, give both priority 100, and choose **Round robin**. Successful calls rotate between the two accounts using a cursor shared by the workers.

### Usage-based selection

**Usage based** still honors strict priority first. Within the highest eligible tier it selects the member with the most normalized headroom below its configured caps. If no caps are configured, all members have equal headroom; use round robin when deterministic rotation is the goal.

## Primary and fallback recipe

For cross-provider primary/fallback routing:

1. Add the primary member at priority 100.
2. Optionally set its weekly maximum to 80%.
3. Add the fallback member at priority 0.
4. Use either strategy; strategy only chooses among members inside the selected priority tier.

The priority-0 member is not mixed into normal traffic. It becomes eligible for selection only when every higher-priority member is disabled, capped, unavailable, too small for the call's context, or has failed during that call. This priority-100 primary plus priority-0 fallback pattern is the recommended way to reserve fallback capacity.

## Context-aware early selection

ProPR can select a route early so planning and task setup retain one stable physical choice. Before the first physical invocation it finalizes the required prompt plus output reserve. If the selected model's context limit is too small, ProPR reselects without counting that member as a failed attempt.

Every later failover applies the same context requirement. A smaller-context fallback can therefore be skipped even when it is healthy: sending a prompt that cannot fit would only create a misleading provider failure.

## Usage data and degraded pools

A capped member requires a fresh Agent Tank sample for its exact direct-agent alias. Provider-wide, differently named, stale, and unknown data cannot authorize a capped member. The default freshness window is five minutes and can be changed with `SYNTHETIC_USAGE_FRESHNESS_MS`. If a valid fallback is available, the pool selects it. If temporary telemetry loss leaves no usable member, queued work retries on the same job with bounded backoff, without using a worker slot or consuming an execution attempt between probes. The task timeline shows **Waiting for fresh subscription usage**, separate from runner capacity. A disabled monitor, a known subscription limit, or a persistent absence of usable telemetry still refuses capped routing. Leave a member uncapped only if you intend routing to proceed without subscription evidence.

Model-specific windows remain visible in Agent Tank, but cannot stand in for all-account percentages in the existing session and weekly caps. These checks are admission thresholds, not guarantees against concurrent consumption.

Uncapped pools do not require Agent Tank. If no member of a synthetic model is currently eligible, the pool reports **Degraded**. This does not mark its unrelated direct agents unhealthy; direct-agent health remains independent.

## Failure retries and workspace preservation

A retryable physical error fails over to the next eligible, not-yet-attempted member. Every physical attempt is recorded as a separate history entry with the virtual identity, physical agent/model, attempt number, and selection reason. These attempts remain part of one task: ProPR does not create extra tasks or extra worktrees.

Implementation retries reuse the same task workspace and branch, so edits made before a provider failure remain available to the fallback. Explicit user cancellation, security-policy failures, invalid configuration, and prompts that exceed the context limit are not retried on another member.

## CLI

The CLI manages the same complete configuration document:

```bash
propr agent pool list
propr agent pool list --json > pools.json
propr agent pool apply pools.json
cat pools.json | propr agent pool apply -
propr agent pool delete balanced-pool
propr agent pool delete balanced-pool --json
```

`pool list --json` emits `{ "synthetic_agents": [...] }`. That file can be passed unchanged to `pool apply`; `apply` also accepts the array itself. Full-document replacement keeps nested multi-model configuration unambiguous and makes review, backup, and automation straightforward. Backend validation messages, including nested field paths, are printed without being rewritten.

An abbreviated two-tier document looks like this (synthetic agent and member IDs must be UUIDs; model IDs use lowercase letters, numbers and hyphens):

```json
{
  "synthetic_agents": [{
    "id": "11111111-1111-4111-8111-111111111111",
    "alias": "balanced-pool",
    "enabled": true,
    "defaultModel": "balanced",
    "models": [{
      "id": "balanced",
      "displayName": "Balanced",
      "enabled": true,
      "strategy": "usage_based",
      "members": [
        {
          "id": "22222222-2222-4222-8222-222222222222",
          "directAgentAlias": "codex-primary",
          "model": "gpt-5.6-sol",
          "enabled": true,
          "priority": 100,
          "usageLimits": { "weeklyMaxPercent": 80 }
        },
        {
          "id": "33333333-3333-4333-8333-333333333333",
          "directAgentAlias": "claude-fallback",
          "model": "claude-sonnet-5",
          "enabled": true,
          "priority": 0
        }
      ]
    }]
  }]
}
```

## Next steps

- [Agent Tank Usage Tracking](/docs/operations/agent-tank)
- [Observability And Control](/docs/features/observability)

### When all eligible members fail

ProPR records each physical member's own failure. A synthetic pool is retried for a usage limit only when every enabled member was refused by its provider usage limit or a measured configured usage cap. Disabled members are ignored; unavailable, unverified, authentication-failed or otherwise failed members prevent a quota-only retry. A fresh retry can use the first member whose limit clears, so the earliest known reset (or the usual one-hour check for a confirmed limit with no reliable reset time) determines the wait. The notification names the actual limited providers, not the pool's display type. Native account groups keep their existing account-binding rules.
