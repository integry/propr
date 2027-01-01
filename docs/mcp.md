# Authenticated MCP

ProPR exposes `/api/mcp` through the official TypeScript MCP SDK. It serves
the **2026-07-28 stateless protocol and 2025-11-25 Streamable HTTP** on the
same URL using `createMcpHandler({ legacy: 'stateless' })` and one catalog.
There is no session-global selected instance. MCP authentication is separate
from the existing GitHub-bearer API middleware.

## Enable through Settings

Administrators can open **Settings → Integrations → MCP Server**, confirm enablement
and choose a scope ceiling. With `MCP_ENABLED` unset, this UI-managed path derives
an HTTPS origin from `MCP_PUBLIC_ORIGIN`, `API_PUBLIC_URL` or the GitHub callback,
and derives its encryption key from `MCP_ENCRYPTION_KEY` or the existing credential,
system-task or session secret chain. It persists an instance identity. Preserve
these secrets across restarts. A changed key turns MCP off (**Reconnect required**)
until an administrator revokes all connections; clients then reconnect.
`MCP_ENABLED=false` forces MCP off; `true` selects the explicit environment-managed
setup below. With the hosted UI tunnel, MCP through Connect is on by default; see
[MCP works automatically with the hosted UI tunnel](#mcp-works-automatically-with-the-hosted-ui-tunnel).
See the [illustrated connection guide](docs/features/mcp.md).

## Direct instance setup

Configure an ordinary working ProPR instance, including GitHub browser OAuth,
its existing session secret, Redis, agents and repository access. Then set:

```dotenv
MCP_ENABLED=true
MCP_PUBLIC_ORIGIN=https://your-instance.example
MCP_INSTANCE_ID=your-stable-instance-identifier
MCP_ENCRYPTION_KEY=<32 random bytes, base64 encoded>
```

Generate the encryption key with `openssl rand -base64 32`. Store it in the
instance secret manager; do not paste it into chat. Preserve the instance ID
and key across restarts. Missing/invalid required configuration fails startup
with an explicit diagnostic. MCP is disabled by default and cannot be enabled
in demo mode. Normal API rate limits remain in effect; OAuth endpoints also
use the SDK's rate limits. No default key or administrator session is created.
An `/api/mcp` request body is limited to 1 MiB; a larger one is answered
`413` before authentication. One tool call's arguments may contain at most
15,000 array elements and object keys combined; a larger call returns a tool
error without running the tool.

The reverse proxy must route `/api/mcp`, `/.well-known/*`, `/authorize`,
`/token`, `/register`, `/revoke`, `/mcp/*` and the existing `/api/auth/*` routes
to this API. Preserve the MCP protocol and parameter headers. Do not cache
private responses or buffer streaming output. The canonical public origin
must match the externally visible API origin; frontend UI links continue to
use `FRONTEND_URL`. Every tool result's `links.ui` is a page under
`FRONTEND_URL` (or the GitHub page for a pull request, or the API-served
artifact viewer); without `FRONTEND_URL`, results that are not a task, plan,
goal or submission omit `links.ui` rather than point at the API origin, which
serves no UI. Set the existing `GH_OAUTH_CALLBACK_URL` to the instance's
GitHub callback `/api/auth/github/callback`, and register that exact URL in
the GitHub OAuth application. This GitHub callback is distinct from the
chat client's OAuth callback.

Discovery endpoints:

* `/.well-known/oauth-protected-resource/api/mcp`
* `/.well-known/oauth-authorization-server`

Use the exact `https://your-instance.example/api/mcp` as the OAuth `resource`
in authorization, code exchange and refresh. Public clients use
authorization-code + S256 PKCE. Codes last 60 seconds and are consumed
transactionally. Access tokens last 15 minutes. Refresh tokens rotate;
reuse revokes the entire 30-day grant, including newly rotated access tokens.
GitHub credentials are separately encrypted server-side and never returned
to clients. Instance membership, allowlist and repository access are checked
again for every call. The connected-app page is `/mcp/apps`. Consent shows each requested permission with optional scopes unchecked initially. Keep them unchecked for read-only access; select a requested subset when needed. Consent and refresh cannot add unrequested permissions.

## Start a one-off task

Call `create_task` with execute scope, an enabled `repository`, an `instruction`
(up to 50,000 characters), and a stable `idempotencyKey`. This creates a GitHub
issue and starts the ordinary issue implementation workflow immediately, without
a plan or goal. Repository write access is required. Optional `agentAlias` and
`model` select supported routing; otherwise instance defaults apply.

Optional automation matches `implement_plan`. `runUltrafix` (review scope) runs
the review/fix loop on the resulting pull request as soon as it opens, bounded by
`ultrafixGoal` (1-10, defaults to the instance `ultrafix_rating_goal`) and
`ultrafixMaxCycles` (1-10, default 3); both bounds apply only when `runUltrafix`
is true. An omitted `ultrafixGoal` is resolved from the instance setting when
the call is made, so it always matches what the Settings page shows; the same
holds for all Ultrafix starts. To select roles, pass `reviewModel`, `fixModel` and
`independent: true` to `implement_plan`, `run_ultrafix` or `start_ultrafix`; e.g.
`/ultrafix model=codex:gpt-5.3-codex fixModel=claude:claude-sonnet-4-6 independent=true`.
Strict starts resolve both roles into distinct physical models before taking over a loop.
Later steps keep those pins across retries and escalation; a missing or disabled pin
stops the loop instead of substituting an agent. The instance default
`ultrafix_independent` is off; explicitly pass `independent=false` to override it.
Goal resolution also applies to `implement_plan`, `run_ultrafix` (`goal`) and `start_ultrafix`. `run_ultrafix` (`validation`),
`start_ultrafix` (`ultrafixValidation`) and `implement_plan` (`ultrafixValidation`, stored as the plan's
setting) accept `off`, `static` or `on_stall` to choose when the loop validates findings before a fix;
omitted, the plan's setting and then the instance `ultrafix_validation` apply. `autoMerge` (merge scope) merges
the pull request once it is ready. Both opt-ins are applied as the shared
`ultrafix` and `auto-merge` issue labels, so removing a label stops the
automation exactly as it does for planned work.

```json
{
  "repository": "owner/repo",
  "instruction": "Fix the invoice date format",
  "runUltrafix": true,
  "ultrafixGoal": 8,
  "ultrafixMaxCycles": 3,
  "idempotencyKey": "invoice-date-fix-001"
}
```

The receipt includes `submissionId`, `submissionState`, the GitHub issue URL
when known, and `taskId` once associated. Acceptance or queueing is not task
completion. Poll `get_operation` using its suggested delay, or read
`get_task_submission` with `repository` and `submissionId`. Once a task is
associated, the ordinary task progress, logs and cancellation tools apply.

If submission fails or issue creation is uncertain, use `retry_task_submission`
with the same `repository` and `submissionId` and a new mutation
`idempotencyKey`. It reconciles or dispatches the existing submission safely.
Repeating `create_task` with its original key returns its durable receipt;
using a different key starts a separate request. MCP direct task submission
currently accepts text instructions; file uploads remain available in the UI.

## Automations

Automations are saved, reusable definitions that run on demand, on a schedule or on a
subscribed event and produce a free-form report (see the [Automations guide](docs/features/agents.md)). With read scope, `list_automation_definitions` (optional
`repository` filter) and `get_automation_definition` show your automations, including the
schedule, next run, `eventTriggers`, capabilities and autonomy mode;
`get_automation_definition_contract` returns the shared field contract, including
`runTriggers` (with `event`) and `eventTriggers` (the events, here `plan.issue_blocked`,
their reason kinds and `maxRunsPerIssue`, the loop bound of 3 runs per issue of a plan), and
`list_automation_templates` returns the template catalog: the shipped templates (for
example daily issue triage) and those of enabled plugins, marked with the plugin's id and
name. A template creates nothing; it is a starting point for a new automation.
`list_automation_runs` lists a definition's runs newest first without report bodies,
and `get_automation_run` (legacy alias `get_agent_run`) returns one run with its report.
Its `githubGrants` field shows effective agent and clone-transport GitHub access for the
linked tasks: grant mode, permissions, repository IDs/names, optional reads lost and
expiry. Hidden or truncated repository names are counted, never disclosed. Older runs
without recorded grants return an empty list; this does not assert that they had no access. A run started by an event has
`trigger: "event"` and `triggerEvent`: the repository, plan, execution, issue number,
reason kind and text, and links to the plan and the issue. A report over 200 KB is
truncated with `reportTruncated: true`; the full report is at the run's `url`.

With execute scope, `trigger_automation_run` starts a run now:

```json
{
  "definitionId": "3f0c1d9e-1d2b-4c55-9a51-6e2f8f1a7b10",
  "source": "chat: weekly competitor check",
  "idempotencyKey": "competitor-scan-2026-10-07"
}
```

The receipt carries `runId`, the run `state` and `created`, with
`continuation.automationRunId`. Repeating the call with the same `idempotencyKey`
returns the same run. Runs are cost-gated: when provider usage is near its limit
the run is created `deferred` (retried after the usage window resets) or
`skipped` instead of `queued`. Poll `get_operation`: its `targetState` reports
the run's `state`, `reportedAt` and `finishedAt`, and the receipt becomes
`completed` once the run completes, is rejected or is skipped, and `failed` when
the run fails.

Whether a run acts on its report depends on the automation's autonomy mode:
`dry_run` only reports, `auto` acts immediately, and `preview` waits in
`awaiting_approval` for `approve_automation_run` (optional `note` for the acting step)
or `reject_automation_run`.

Every repository of a definition must be in the grant; otherwise the automation is
hidden from lists and its tools fail with `REPOSITORY_FORBIDDEN`. Tokens that
ProPR issues to a running agent cannot call `trigger_automation_run`,
`approve_automation_run` or `reject_automation_run` (`AGENT_RECURSION_FORBIDDEN`), so an
agent never starts or approves automation runs.

Automation runs are also MCP clients. A report run with the `propr_mcp` capability,
and every acting step of a `preview` or `auto` automation, receives a delegated
grant from the internal client **ProPR Agent**. The grant acts as the agent's
owner, is limited to the definition's repositories, and carries `read` scope for
the report run or `read`, `plan`, `execute` and `review` for the acting step
(plus `merge` only when the definition has the `merge` capability), never
`deploy`, `publish` or `manage`. Like any grant it is
re-checked against membership and GitHub access on every call, listed under
connected apps and recorded in the MCP access log. It expires after two hours
at the latest and is revoked as soon as its step ends. Issuing it requires
MCP to be enabled (`MCP_DISABLED` otherwise) and a current GitHub
authorization for the owner (`GITHUB_AUTHORIZATION_REQUIRED` otherwise).

### Naming and compatibility

See [Automations: naming and compatibility](./docs/features/agents.md#naming-and-compatibility)
for canonical names, legacy receipts, backend-first upgrade requirements and the
MCP alias retirement plan.

## Client compatibility and verified upstream details

Verified against published npm packages on 2026-09-10:
`@modelcontextprotocol/server`, `node`, `client` 2.0.0 and
`@modelcontextprotocol/sdk` 1.30.0. v2 provides both protocol eras; its OAuth
helpers cover Resource Servers. The maintained v1 SDK supplies Authorization
Server routing and validation, with a durable ProPR provider. The lockfile
records the exact installed package versions.

Sources: [July specification](https://modelcontextprotocol.io/specification/2026-07-28),
[authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization),
[official TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk).

CIMD metadata uses a public HTTPS URL, bounded 32 KiB JSON, five-second
timeout, no redirects and DNS-pinned public addresses. DCR remains available.
Only public PKCE clients (`none`) are supported. New CIMD documents with
`token_endpoint_auth_methods_supported` are intersected with `none`; a legacy
`private_key_jwt` preference does not override that supported intersection. Empty, non-string or whitespace-containing method names/preferences are rejected, as are unsupported grant/response-type arrays. DCR still binds the singular method to `none`.

Use the exact callback displayed by the host; never register wildcard
callbacks. [ChatGPT's official authentication guide](https://developers.openai.com/plugins/build/auth)
currently documents callback-ID-specific
`https://chatgpt.com/connector/oauth/{callback_id}` and the stable
`https://chatgpt.com/connector_platform_oauth_redirect` for compatible issuer
identification modes. Its management page supplies the actual URL and CIMD
document. ProPR advertises issuer-response identification and includes `iss`
matching the metadata issuer (including its trailing slash) on success/denial.

[Claude's authentication reference](https://claude.com/docs/connectors/building/authentication)
documents `https://claude.ai/api/mcp/auth_callback` for hosted surfaces.
Native Claude Code uses loopback callbacks. **Verified compatibility
limitation:** ProPR enforces exact callback matching including loopback
ports, whereas the SDK/Claude CIMD flow supports RFC 8252 ephemeral-port
matching. Use DCR registering the actual callback or a fixed-port registered
client for native hosts. The [Claude Code guide](https://code.claude.com/docs/en/mcp)
documents `--callback-port` and HTTP transport setup. Hosted Claude CIMD does
not need the loopback exception. No live ChatGPT/Claude OAuth session has
been exercised by the local fixture tests.

## MCP works automatically with the hosted UI tunnel

A Plus user provisions a Connect tunnel, runs the existing
`propr tunnel setup --token … --url … --start`, and adds
`https://mcp.propr.dev/mcp` to their MCP client. There are no MCP-specific
settings and no extra commands. The public gateway uses the
[implemented Connect contract](mcp-connect-contract.md).

Hosted UI tunnel mode means `PROPR_UI_TUNNEL_ENABLED=true` with
`PROPR_INSTANCE_ID` set. Each derived value below applies only when its
explicit variable is unset:

| Setting | Derived value in tunnel mode |
| --- | --- |
| `MCP_PUBLIC_ORIGIN` | The tunnel API origin, `https://t-<PROPR_INSTANCE_ID>.propr.dev` (same derivation as the tunnel-mode `API_PUBLIC_URL`) |
| `MCP_INSTANCE_ID` | `PROPR_INSTANCE_ID`, the tunnel id Connect has on record |
| `MCP_ENCRYPTION_KEY` | A random 32-byte key generated on first start and stored in `<data dir>/mcp/encryption-key` (owner-only; on Windows the `<data dir>/mcp` directory's ACL is restricted to the account running ProPR), next to the SQLite database |
| `MCP_CONNECT_TRUST` | `true`; Connect is the authorization server |
| `MCP_ENABLED` | On by default; **Settings → Integrations & MCP → MCP Server → Allow MCP clients through ProPR Connect** turns it off |

On startup, the API runs the same flow as `npm run mcp:connect:register`: it
creates or loads the persistent P-256 instance key and registers with Connect
using the existing `GH_INSTALLATION_ID` and `PROPR_GH_RELAY_TOKEN`. A current
registration is left alone. A missing, stale (older than a day) or rejected
registration, or one for another tunnel id, is sent again, with exponential
backoff after a failure (5 s doubling up to 15 minutes). A Connect outage never
delays API startup. `GET /health`, `GET /api/status` and the Settings page
report `connect_mcp`: `registered`, `pending`, `failed:<code>` or `disabled`.
They never include secrets.

Keep the data directory in backups with the database. The key is reused on
every start and never regenerated silently. If it is missing after first use
(its fingerprint is recorded in the database), MCP reports
`failed:KEY_MISSING` instead of creating a new one, because a new key would
orphan every connection and the registration. Restore the file, or set
`MCP_ENCRYPTION_KEY` to the original value. A changed file reports
`failed:KEY_CHANGED`. Re-provisioning the tunnel changes `PROPR_INSTANCE_ID`;
the instance then registers a new identity and users reconnect.

The tunnel-mode default applies the Settings scope ceiling (default `read`,
`plan`, `review`); widen it there if clients need more. Plus is enforced by
Connect: a Community installation's registration is refused and shows
`failed:ACCESS_REVOKED`.

`MCP_ENABLED=false` still forces MCP off. `MCP_ENABLED=true` keeps the
environment-managed contract (the Settings toggle no longer applies, and
invalid configuration fails startup), but unset values are still derived.
`MCP_CONNECT_TRUST=false` opts out of Connect. Outside tunnel mode nothing
changes: Connect requires the explicit settings below.

Default-on only makes the instance reachable *through Connect*. It adds no
public unauthenticated surface. MCP requests are accepted only with a valid
Connect-signed delegation bound to the signed-in GitHub user, installation
membership, Plus, and the instance id and key thumbprint, which the instance
validates online. It fails closed when that validation is unavailable. The
existing `/api/mcp` local authorization checks still apply: add each intended
user through the Access settings and configure the allowed repositories.

### Advanced: explicit Connect settings

Custom deployments can set the values explicitly; explicit values always win.
Direct OAuth works independently of Connect trust.

1. Complete the existing operator/browser relay and `propr tunnel setup` flow.
   Keep its `GH_INSTALLATION_ID`, `PROPR_GH_RELAY_URL`, `PROPR_GH_RELAY_TOKEN`,
   `PROPR_UI_TUNNEL_ENABLED=true`, `PROPR_UI_TUNNEL_TOKEN` and `PROPR_INSTANCE_ID`.
   The last value is the **tunnel registry UUID**. An operator configuring a
   tunnel outside that flow can set `MCP_CONNECT_TUNNEL_ID` to the active
   registry `tunnel_id` shown by Connect. This is not Cloudflare's separate
   `cf_tunnel_id`.
2. Configure the direct setup variables above in the same instance environment.
   An explicit `MCP_INSTANCE_ID` is a UUID or a 16–100 character identifier;
   generate one with `node -e 'console.log(require("node:crypto").randomUUID())'`.
   Keep `MCP_ENCRYPTION_KEY` in the operator secret manager and point
   `DB_FILENAME` at the running API's durable SQLite database. Use the actual
   API public origin for `MCP_PUBLIC_ORIGIN`.
3. Opt in:

   ```dotenv
   MCP_CONNECT_TRUST=true
   MCP_CONNECT_ISSUER=https://mcp.propr.dev
   ```

   Issuer defaults to that canonical origin when trust is enabled. JWKS,
   public resource, validation and handoff URLs are derived from it. The old
   `MCP_CONNECT_INTROSPECTION_*`, `MCP_CONNECT_INSTALLATION_ID` and configurable
   JWKS URL belong to the incompatible proposal and are no longer used.
4. Outside tunnel mode, after the ordinary instance database migrations, run
   from the core checkout with the **same environment and database** as the API:

   ```sh
   DOTENV_CONFIG_PATH=/path/to/instance/.env npm run mcp:connect:register
   ```

   In a built installation the equivalent entry point is
   `DOTENV_CONFIG_PATH=/path/to/instance/.env node dist/scripts/mcp-connect-register.js`.
   In tunnel mode the same command repairs the automatic registration by hand.
   It generates a P-256 key once, persists it encrypted in SQLite before making
   a network request, signs registration, and stores the verified registration
   receipt. It prints only the public instance/resource identifiers. It never
   asks an operator to construct or paste JWTs. Retry it after a network
   failure; it reuses the same identity. A changed explicit `MCP_INSTANCE_ID`
   cannot overwrite an existing identity.
5. Restart the API with the matching configuration. Add each intended user
   through the existing Access settings and configure the allowed repositories.
   Connect membership alone does not create local access. Connect a public
   client to `https://mcp.propr.dev/mcp`, then explicitly select its
   installation, requested permissions and repositories in the Connect browser
   consent flow. GitHub credential handoff happens server-to-server on the
   first request.

Secrets belong only in operator/browser setup, never chat inputs or public
OAuth client traffic. Keep SQLite and its encryption key together across
upgrades and backups. Losing either requires explicit operator recovery and
fresh consent; do not reset a key automatically. Reprovisioning a tunnel or
changing the registered key/instance invalidates old grants permanently. Update
the tunnel configuration, rerun registration and obtain fresh consent. Rotating
a connector secret for the same tunnel leaves the MCP identity unchanged.

The existing managed tunnel routes `/api/*`, which covers delegated MCP. It does
not automatically expose direct `/.well-known`, `/authorize`, `/mcp/consent`, etc.
To offer **direct OAuth through a domain**, use the complete reverse-proxy routes
listed in direct setup; public Connect clients use Connect's discovery/consent.

## Tools and ordinary workflows

The [capability matrix](mcp-coverage.md) maps supported operations to tools.
`tools/list` is authoritative for the current user's scopes and instance
permissions. Scope families are `read`, `plan`, `publish`, `execute`, `review`,
`merge`, `deploy`, `manage`; scopes never grant extra GitHub or instance access.
Repository restrictions are explicit lists. Administrative tools additionally
require the existing `instance.manage_settings`, `instance.manage_agents`,
`instance.manage_runtime` or `instance.manage_members` permission. Goal and plan ownership is preserved.
Ordinary repository task history follows the existing shared repository model;
native goal tasks remain private and can only be mutated through goal controls.

Instance administrators with `instance.manage_runtime` also get the
maintenance tools: `list_followup_handoffs` and `get_followup_handoff` show the
pull request follow-ups whose publication is still owed: handoffs in automatic
recovery and holds that wait for an operator and block every later command on
their pull request. Released handoffs are left out of the list unless
`includeReleased` is true; page it with `offset` and `limit` (default 20, at
most 100) and the returned `nextOffset`;
`resume_followup_handoff` re-arms one and runs its recovery pass, and
`release_followup_handoff` stops tracking it so the next command can run (the
branch is freed, files and commits are never deleted; a worktree that still
holds unpublished work is released only with force set to true). The same
decisions are in Settings → Maintenance → Held follow-ups.

Instance administrators with `instance.manage_settings` can read plugin state
with `list_plugins` and `get_plugin`. `list_plugins` returns one compact row
per plugin of this ProPR's registry (and per installed plugin an upgrade
removed from it): its state (available, installed or enabled), available and
installed manifest versions, whether it needs approval, the permissions waiting
for approval, why enabling is refused right now, and each connection's state.
`get_plugin` adds the public manifest, settings, repository limit, granted
permissions, package-server secret acknowledgements and the newest management
events of the plugin audit trail. Both are read-only: installing, configuring,
connecting, enabling, approving and uninstalling go through the
[plugin REST API](docs/features/plugins.md#installing-a-plugin). Connection
secrets are write-only and never appear in either result.

Start with `get_connection`, `list_repositories`, `list_models` and
`resolve_reference`. Resolve ambiguity before mutating. `create_plan` creates
a draft (with plan items it opens in Studio at Review, so its issues can be
read before publishing); `publish_plan` creates GitHub issues with the non-executing
`propr-planned` label. `create_plan` and `update_plan` accept up to 50 items,
including optional native GitHub `issueType` and up to 20 internal prerequisites
(`dependsOn`) per item. If any item supplies `blockedByIssues` (up to 20
existing GitHub issue references per item), the submitted plan is limited to 29
items to keep MCP inputs bounded. Omit empty `blockedByIssues` lists in larger
plans; use Studio to edit larger plans with external prerequisites. `publish_plan`
still accepts stored plans of up to 50 issues, including external prerequisites;
`implement_plan` starts at most 50 issues per call. Studio has no such item limit. `implement_plan` requires selected issue numbers and
models and uses the existing implementation handler. Auto-merge defaults off
and additionally requires merge scope. `create_goal` explicitly starts work.

Every plan item has a stable `id`, unique within the plan, and may list in
`dependsOn` the ids of its direct prerequisites, other items in the same plan
that must be implemented first. `create_plan` and `update_plan` (and the web UI's draft update) assign an
id to items sent without one, never change an existing id, and reject with
`PLAN_INVALID` a duplicate id or a `dependsOn` entry that names no item, the item
itself, or closes a cycle; the message names the item, and `details.errors`
lists every problem. Ids and `dependsOn` survive refinement, plan revisions and
restore. Plans without `dependsOn` are valid and are the default. Plans sent
through these tools are stored as written; only generated and refined plans have
indirect prerequisites removed from `dependsOn`. On
publication each issue in `get_plan.issues` records `plan_item_id` and
`depends_on_issues`, its prerequisites as issue numbers; issues published
before dependencies existed read `null` and `[]`. Scheduling does not use
these edges yet: epic queues still follow plan order.

Once every issue of the plan exists, `publish_plan` adds GitHub issue
dependencies in a second pass: each issue is marked **blocked by** each of its
prerequisite issues, with the caller's GitHub credential (the web UI's
finalize uses the GitHub App installation). The links need the repository
**Issues: write** permission. The step is best effort and idempotent: existing
links are listed first and never duplicated, so a resumed or repeated
publication is safe. A failed link (missing permission, GitHub API unavailable,
issue dependencies not enabled for the repository) never fails the
publication; the result's `dependencyLinks.links` lists each link with status
`created`, `existing` or `failed` and its error, and `get_plan.dependencyLinks`
shows the counts and the links that were not created. A plan without
dependencies makes no extra GitHub calls and reports no `dependencyLinks`.
Sub-issue links are not created, because plans have no parent tracking issue
to attach them to.

`generate_repository_improvements` answers "what should we work on next?"
with the same generator as the web UI **Improve** tab. Pass `categories`
(`code-quality`, `performance`, `security`, `testing`, `documentation`,
`architecture`, `new-features`, `tech-debt`, `ux-ui`, `scalability`) and/or a
non-blank `customPrompt`, plus optional `branch`, `referenceRepository` (also
checked against your grant), `model` and `contextLevel` (0–100, default 50).
It needs `plan` scope and returns an `accepted` receipt without waiting for
the model. Poll `get_operation`: the lifecycle moves to `running`, then
`completed` with `result.suggestions` (`{ title, description }`),
`result.metadata` and the `estimatedDurationMs`/`actualDurationMs`/
`isHistoricalEstimate` timings, or `failed` with a structured error such as
`IMPROVEMENTS_OUTPUT_INVALID`. Generation runs in the API process; a receipt
that has not settled after 30 minutes (for example after a restart) becomes
`unknown` with `IMPROVEMENTS_OUTCOME_UNAVAILABLE`, and a new key starts a new
generation. Suggestions are not saved anywhere else; turn the ones you want
into work with `create_task`, `create_plan` or `create_goal`.

`create_goal` accepts the same creation contract as the goal API and web UI;
`get_goal_capabilities` returns it as `creation` beside the supported agents
and models. Each agent's `controls.operatorQuestions` is true when its running
goals can ask a question that `send_goal_input` answers (Codex, and Claude
through its `ask_operator` tool). `launchStrategy` is `direct` or `orchestrate`. `maxParallelTasks`
is an integer from 1 to 32 and defaults to 1 over MCP (the API and UI leave it
unset when omitted). `checkpointIntervalMinutes` is 5–120 (default 15) and is
rejected for orchestrated goals. `ultrafix: true` asks the goal agent to run
Ultrafix before delivery; omitted or `false` keeps it disabled. Ultrafix never
merges, never expands repository access and does not change the final
draft-PR delivery; `create_goal` still needs `execute` scope and repository
access, and merging still requires `merge_pull_request` with merge scope. An
unsupported agent/model, an invalid strategy/cadence combination or an
inaccessible repository is rejected before any work starts.
`/merge` means updating a PR branch; `merge_pull_request` separately requires
the exact head and satisfied checks/reviews/branch protection.

**Plan prerequisites and waiting starts.** `create_plan` and `update_plan`
accept `dependsOnPlans`: ids of your plans, in any repository of your grant,
that must land before this plan starts (a plan lands when its epic pull request
merges, or, without an epic, when its last issue merges). `update_plan` with
`[]` clears them. They can change only while the plan has not started (an
`update_plan` that changes only `dependsOnPlans` is accepted on a published
plan); otherwise the call fails with `PLAN_ALREADY_STARTED`, and while a start
of the plan is under way (its prerequisites were checked and it may dispatch)
with `PLAN_START_IN_PROGRESS`; a start that is refused lets them change again.
A self-dependency
fails with `PLAN_PREREQUISITE_SELF`, a change that would close a cycle with
`PLAN_PREREQUISITE_CYCLE` (`details.cycle` lists the plan ids; a plan outside
your grant's repositories is listed as `null`), and a plan that
is not yours or outside your grant with `PLAN_PREREQUISITE_NOT_FOUND`; nothing is
changed then. `get_plan` returns `dependsOnPlans` with each prerequisite's
`planId`, `name`, `repository` and `landedAt`, and `waitingStart`. `delete_plan`
refuses a plan another plan depends on with `PLAN_HAS_DEPENDENTS`
(`details.dependents`). A linked plan in a repository your grant does not cover
still counts (the plan still waits for it, the delete is still refused), but
`dependsOnPlans`, `waitingFor` and `details.dependents` list it as
`{ "hidden": true }` with its `planId`, `name`, `repository` and `landedAt` null,
and messages only count it. The `plan` / `waiting` event lists in `waitingFor`
only the prerequisites in the plan's own repository and counts the others in
`waitingForElsewhere`.

`implement_plan` on a plan with a prerequisite that has not landed dispatches
nothing and claims no issue. It stores the request (issues, models and
settings) and answers `status: "waiting"` with `waitingFor`, the prerequisites
it waits for; `get_plan.waitingStart` shows it (`source`, `requestedAt`,
`issues`, `waitingFor`). Another `implement_plan` while waiting replaces the
stored request (`replaced: true`); `cancel_plan_start` removes it. When the last
prerequisite lands, ProPR runs the stored `implement_plan` call again, as you,
under the grant that made it, with a new idempotency key (`plan-start-` and
the start's execution id): scopes, repository
access, the preflight, the spend ceiling and the pause rules apply as they are
then. A paused plan waits until `resume_plan`. A refused automatic start leaves
the plan not waiting, with one Inbox notification and one `plan` /
`start_refused` event (`code`, `reason`); a grant revoked or expired in the
meantime refuses it too. The refusal is stored before the start is released, and
an event or notification that could not be recorded then is recorded by the
recovery sweep, without running the refused start again. The recovery sweep starts waiting plans whose landing
it finds was not acted on, and finishes an automatic start interrupted by a
stop: the request stays stored until the start's outcome is recorded, and the
recovery reuses the same idempotency key, so a call that already ran is
replayed, not repeated. A start interrupted after dispatching some of its
issues and not others starts only the rest: their execution receipts from the
interrupted call are released and `implement_plan` runs for them alone. An
issue counts as started once it was dispatched, or once a sequential or graph
execution that began meanwhile holds it; another start of only some of the
requested issues leaves the others to this start. While MCP has not been
turned on since the API process started, those receipts cannot be released, so
the interrupted start is held (neither run nor refused) until MCP is
available. `cancel_plan_start` does not cancel a start that is
already running. When every prerequisite has already landed,
`implement_plan` behaves exactly as without prerequisites.

**Generating a plan when its prerequisites land.** `create_plan` and
`update_plan` accept `onPrerequisitesLanded` for a plan with a prompt and no
items: `none` (default), `generate` (when the last prerequisite lands the plan
is generated against the base branch head and left at `review`, with one Inbox
notification) or `generate_and_start` (generated, published like
`publish_plan`, then started like `implement_plan` for every generated issue).
`generate_and_start` needs `executionSettings`, given in the same call or
stored before: `models` (1 to 4) and the other `implement_plan` options
(`useEpic`, `autoMerge`, `epicExecution`, `maxParallel`, `epicAdvanceOn`,
`epicOnComplete`, `runUltrafix`, `ultrafixGoal`, `ultrafixMaxCycles`,
`ultrafixValidation`, `maxPlanCostUsd`), without `issues`. They are stored in
the plan's execution settings; a later `executionSettings` replaces them all,
so an option it omits is cleared. Refused: either value without `dependsOnPlans`,
or a `dependsOnPlans: []` that would leave such a plan without prerequisites
(`PLAN_DEFERRED_GENERATION_NO_PREREQUISITES`); either value on a plan without a
prompt or that already has items (`PLAN_DEFERRED_GENERATION_NOT_DRAFT`);
`generate_and_start` without execution settings
(`PLAN_EXECUTION_SETTINGS_REQUIRED`). `get_plan` returns `onPrerequisitesLanded`,
`executionSettings` (null without models) and `deferredGeneration`: null before
the chain ran, else its `runId` and `step` (`generating`, `generated`,
`publishing`, `published`, `start_requested` (the start is stored and has not
run yet), `done` (a `generate` plan was notified, or a `generate_and_start`
plan's start ran), or `stopped` with `failedStep` and `reason`; a refused start
is `stopped` with `failedStep: "start"`).

The start runs `implement_plan` again as you, under the grant that saved the
setting, exactly as a waiting start does: scopes, the preflight, the spend
ceiling and the pause rules apply then. Each step writes a `plan` event:
`generation_started`, `generated` (`itemCount`) or `generation_failed`
(`reason`). A failed step stops the chain and sends one Inbox notification
naming it: a failed generation leaves the plan `failed` and publishes nothing;
a failed publication starts nothing; a refused start (`plan` / `start_refused`)
leaves the issues published and nothing started. Nothing is retried. A
failure notification that could not be recorded stays owed and the recovery
sweep delivers it, without retrying the step. The recovery sweep resumes a
chain a stop interrupted from its last completed step: it generates a plan
whose generation never started, and publishes and starts a generated plan that
was not published, without generating it twice. A publication interrupted
after it created some issues is not resumed: the plan is `failed`, with one
`generation_failed` event and one notification naming the publication step
and the issues created, for a person to finish. A generation or publication
that completed just before the stop is recorded from the plan's state and not
run again; a start that ran or was refused later is recorded once known.

With `implement_plan` and `useEpic: true`, `epicExecution` defaults to
`"sequential"`. Exactly the selected issue numbers run in publication order
(`plan_issues.id`), regardless of their order in the request. The first issue
starts immediately; the rest are durably queued. Sequential epics accept one
model per issue. `epicExecution: "parallel"` restores the previous fan-out,
including comparisons with up to four models. A parallel epic still records a
queue that starts nothing; once all of its issues are merged or closed, it
labels the epic PR for completion, like a sequential epic. A parallel epic is
rejected while a non-epic queue runs for the plan. Non-epic calls keep fan-out and
ignore these epic execution options.

`epicOnComplete` sets the plan's epic finalization policy, stored with the plan
and returned by `get_plan`: `none` (default) leaves the completed epic's pull
request a draft; `review` and `merge` mark it ready for review once the epic
completes and start Ultrafix on it once, with the plan's Ultrafix goal and cycle
limit or the instance defaults. When that loop reaches its goal, `merge` merges the
pull request through auto-merge and `review` sends a "ready to merge" notification;
any other loop end merges nothing and sends a "needs attention" notification. A value other than `none` without
`useEpic: true` is refused with `INVALID_INPUT`. An epic start whose effective policy (the requested one, else the
plan's stored one) is `review` or `merge` requires review scope, and `merge` additionally requires merge scope,
like `runUltrafix` and `autoMerge`. See
[When the epic completes](./docs/features/planning.md#when-the-epic-completes).

`epicExecution: "graph"` schedules the selected issues by the dependencies the
plan recorded for them (`dependsOn`, stored on each published issue). An issue
is ready when every prerequisite is merged into the epic branch; a prerequisite
that is not part of the execution counts as satisfied only once it is merged.
The first ready issue in publication order starts immediately and establishes
the epic branch; the queue then starts every other ready issue, at most
`maxParallel` (1–20, unbounded when omitted) in flight at once, in publication
order, and starts more as issues merge. The limit is stored on the execution
and enforced where the queue claims issues: each claim runs under a lock on the
execution row and is a compare-and-set on the issue's own row, so concurrent
advances, the reconcile sweep and a restart never exceed it or start an issue
twice. An issue holds its slot from its claim until it merges (a blocked issue
keeps its slot), and an issue someone started by hand also counts. Downstream
issues branch from the epic branch, so they contain their prerequisites' merged
work; stacked PRs are not used. A prerequisite that is blocked or closed without
merge keeps its dependents pending, reported as waiting on it, while other
branches keep running; reopening, fixing and merging it releases them. The
execution completes, and finalizes the epic PR once, when every issue is done.
Graph mode requires `useEpic: true` and one model, and advances only on merge;
`maxParallel` is accepted only with `"graph"`. Other combinations, and a
selection in which no issue is ready, are rejected before anything is claimed.
So is a selection containing an issue whose prerequisite never got an issue
because its creation failed at publication: that prerequisite can never merge,
so leave the dependant out or run a sequential epic.
Sequential and parallel are the two edge cases of the same scheduler: a chain
with a limit of one, and a graph without edges and without a limit; their
behaviour is unchanged. The repository-level `limits.max_parallel_tasks`
admission stays an independent cap. An orchestrating goal's `maxParallelTasks`
is not enforced through this queue yet (goals and plans are not linked); that
is a planned follow-up.

`epicAdvanceOn` defaults to `"merged"`: only a merged queue head releases its
successor. A closed head (including a failed task reconciled to closed) leaves
the queue active and records a human-readable `blockedReason`. If the head was
closed because its PR was closed without merging, reopening, fixing and merging
that PR releases the queue. A source issue you closed by hand stays closed. Choose
`epicAdvanceOn: "terminal"` to advance on any core terminal issue status
(currently merged or closed). Issues already in an eligible terminal state
are skipped. `pause_plan` holds the next issue, and `resume_plan` starts the
held head. Periodic recovery repairs missed advances and retries a head still
pending fifteen minutes after dispatch. Unselected pending issues never
start through this queue.

The web UI, CLI and REST API feed the same queue. **Implement Epic** queues
every remaining pending issue; a non-epic implementation with auto-merge
queues the remaining pending issues behind the one it starts. Both advance
like `epicAdvanceOn: "terminal"`, so a failed or closed issue does not stop
the plan. A finished non-epic queue never labels an epic PR, even if the plan
ran as an epic earlier.
Non-epic MCP calls start only their selected issues. No other path advances a
plan: a plan already running when you upgrade has no queue, so once its
current issue finishes, start the next pending issue again (with **Implement
Epic** for an epic).

The implementation result includes `executionMode`, `advanceOn`, `started`
and `queued`. `get_plan.epicQueue` and `get_operation.targetState.epicQueue`
expose `issues`, `cursor`, `head`, `status`, `advanceOn` and `blockedReason`
(null when no queue exists), plus `executionMode` (`sequential`, `parallel` or
`graph`) and `maxParallel` (1 for sequential, null when unbounded). A parallel or
graph queue has a null `head`. Each `issueStates` entry reports `schedule`
(`waiting`, `ready`, `in_flight`, `done`, `skipped` or `blocked`), the issue's
`dependsOn` (for sequential, the issue before it) and `waitingOn`, the
prerequisites it still waits for. A graph result also reports `maxParallel`,
and `started` lists every issue the queue started at once. Sequential receipts remain `accepted` until the
queue is completed; dispatching the first issue or opening its PR does not
complete the operation. Queue status is `active`, `completed` or `cancelled`.
Both new arguments are optional, so omitting them preserves existing
idempotency receipt hashes.

**Blocked issues.** An issue of an execution that becomes blocked reports `blockedKind` and
`blockedReason` in its `issueStates` entry. The kinds are `closed_unmerged`
(closed without merge under the merged advance policy), `missing_from_plan`,
`dispatch_failed`, `agent_blocked` (the run stopped on a blocker the agent
reported), `awaiting_human_merge`, `label_handoff` (processing labels not
released yet) and `setup_not_ready`. `epicQueue.executionId` names the
execution; the actions below require it.

Becoming blocked is recorded once as a durable event, in the same transaction
as the state change, whichever process observed it. Repeated sweeps and
repeated status notifications of the same blocked state (same kind and reason)
record nothing more; a different blocker on the same issue resolves the old one
as `replaced` and records a new event, and clearing a blocker records its
resolution (`cleared`, `retried`, `skipped` or `settled`). `list_plan_blocked_events`
lists an execution's events oldest first; poll it with the last `nextCursor` to
read only new events instead of re-reading the whole plan. Each new blocker
raises one Inbox notification of kind `plan`, linking to the plan, for the plan
owner and the repository's recipients, deduplicated per blocked state; an
`agent_blocked` blocker keeps only its existing task notification. Every event
is also published as plan-domain realtime activity (`blocked`, or `progressed`
for a resolution), so open views update without a refresh.

`skip_plan_issue` marks a `pending` or `blocked` issue `skipped`, and the queue
treats it as finished for scheduling: a sequential execution moves on to the
next issue. In a graph execution its dependents stay `waiting` and report the
skipped prerequisite in `waitingOnSkipped`; they start only after a skip with
`satisfiesDependents: true` (skipping again with it releases them). Skipping
never closes or edits the GitHub issue. `retry_plan_issue` clears a `blocked`
issue's blocker and dispatches it again under the normal guards (a paused plan
holds it; a graph starts it once ready within `maxParallel`): a
`dispatch_failed` or `missing_from_plan` issue is dispatched (or re-checked)
now, an `agent_blocked` issue goes back to pending first, a `closed_unmerged`
issue is reopened first, and `awaiting_human_merge` and `label_handoff` keep
their claim and are re-evaluated. `setup_not_ready` is refused with
`NOT_RETRYABLE`. A retry works for issues started by `implement_plan`; the
implementation receipt is not consulted. Both actions take `expectedState` to be
refused with `STATE_CHANGED` after a change, are refused with `STALE_EXECUTION`
for a newer or finished execution, `IN_FLIGHT` for an issue in flight and
`ALREADY_DONE` for a done one, and are idempotent: repeating one returns
`already_skipped` or `already_retried`. The REST API exposes the same three
operations under `/api/planner/drafts/{id}/execution-queue`.

Every mutation needs an 8–128 character `idempotencyKey`. Keep it unchanged
across retries of the same action, and repeat the same arguments exactly.
Omitting an optional argument and supplying it are different payloads. Reusing a key with different arguments
returns `IDEMPOTENCY_CONFLICT`. Receipts survive restarts; `get_operation`
returns accepted/completed/failed/running/unknown plus available target state.
An interrupted or uncertain external operation is not blindly replayed.
Inspect the target before using a new key. Publication marks a draft busy
before issuing GitHub requests; partial publication remains inspectable in
`plan_issues` and the draft, with marker comments identifying the operation.
A publication cut off by a server restart leaves its draft claimed as `active`.
The publishing attempt renews that claim before each issue and aborts an issue
request that outlives the renewal by one minute, so `publish_plan` with
`resume: true` and a new key takes the claim over once it has gone unrenewed
for two minutes, adopting marked issues before creating missing ones. An
earlier resume fails with `PRECONDITION_FAILED` and `details.claimLapsesAt`.
Automatic recovery of uncertain external effects is not implemented.

### Searching and reading repository files

`search_repository_files` and `read_repository_file` let an agent find and
read source code over MCP without cloning the repository. Both are `read`
scope, read-only, and check the grant, instance configuration and current
GitHub access for the repository before touching git; an inaccessible
repository is `REPOSITORY_FORBIDDEN` (403). Both read the instance's managed
clone at an exact commit resolved from `ref`, else `branch`, else the
repository's configured base branch, so the answer never depends on what is
checked out. Every result reports the resolved `ref` and `commit`; pass that
`commit` as `ref` to keep a multi-step loop on one snapshot.

The managed clone is a cache shared with worker runs, whose local branches
are not kept up to date, so each call refreshes the requested ref from
GitHub before resolving it: a branch, `origin/<branch>`, `refs/heads/…` or tag
is fetched and resolved through the fetched copy, and `HEAD` means GitHub's
default branch, not the clone's checkout. A short name is resolved as a tag
before a branch, as git does; that a short name is *not* a tag is remembered
for a minute, so a tag created on GitHub with the same name as a branch is
seen up to a minute late. Full commit SHAs already in the clone are answered
without a fetch. A branch or tag GitHub no longer has is `REF_NOT_FOUND`
even if the clone still holds an old copy, and a tag deleted on GitHub never
shadows a surviving branch of the same name. An abbreviated SHA resolves only
as a commit id, never through a same-named local branch. If GitHub cannot be reached and the
ref is cached, the result is answered from the cached commit and carries a
`refCaveat` saying it may be behind; with nothing cached the call fails with
`REPOSITORY_RETRIEVAL_FAILED`. Retrieval never checks out or moves branches
in the shared clone; it only clones a repository that has no clone yet.

`search_repository_files` returns paths, never file contents:

| Parameter | Meaning |
| --- | --- |
| `repository` | Exact `owner/name` in the grant. |
| `query` | 1–1000 characters. |
| `mode` | `semantic` (default) or `literal`. |
| `branch`, `ref` | Optional. `ref` may be a branch, tag, `origin/<branch>`, fully qualified ref or commit SHA (either case). `branch` also selects the index used by semantic search. |
| `path` | Optional repository-relative prefix (`src/` or a partial name such as `src/auth`). Absolute paths, `..` segments and backslashes are `INVALID_PATH`; names such as `CHANGELOG..md` are allowed. |
| `caseSensitive` | Literal mode only; defaults to case-insensitive. |
| `offset`, `limit` | Pagination; `limit` defaults to 20 and is at most 100. |

```jsonc
// semantic
{ "repository": "acme/web", "mode": "semantic", "query": "token validation", "ref": "main", "commit": "4f1c…",
  "pathPrefix": null,
  "matches": [{ "path": "src/auth/token.ts", "score": 87.5, "reasons": ["semantic", "path-match"] }],
  "pagination": { "offset": 0, "limit": 20, "totalMatches": 7, "nextOffset": null },
  "freshness": { "indexBranch": "main", "indexingStatus": "completed", "lastIndexedAt": "2026-10-01T00:00:00.000Z",
                 "lastIndexedHash": "4f1c…", "usedIndex": true, "stale": false },
  "keywordsDetected": ["token", "validation"] }
// literal
{ "repository": "acme/web", "mode": "literal", "query": "validateToken(", "ref": "main", "commit": "4f1c…", "pathPrefix": "src/",
  "matches": [{ "path": "src/auth/login.ts", "matchCount": 2,
                "lineMatches": [{ "lineNumber": 4, "text": "  if (!validateToken(token)) throw new Error('denied');" }] }],
  "pagination": { "offset": 0, "limit": 20, "totalMatches": 1, "nextOffset": null },
  "scanTruncated": false,
  "literalSearchCaveat": "Files Git classifies as binary (including text files marked -diff) are skipped and not counted. An empty result does not rule out matches in skipped files. Case-insensitive Unicode matching requests a UTF-8 locale and depends on installed Git and locale support." }
```

Semantic mode ranks files with the planner's relevance engine: indexed file
summaries (`semantic`), path matches (`path-match`) and git history
(`git-history`), reported per file in `reasons`. `freshness` says how much to
trust the ranking. When the branch has never been indexed, indexing is in
progress or failed, no default agent is configured, or summaries contribute
nothing, the search still answers from path and history heuristics with
`usedIndex: false`, `stale: true` and a `caveat`. An index built from an older
commit keeps `usedIndex: true` but sets `stale: true` and a caveat naming both
commits, because recently changed files may be ranked from outdated summaries.
An index that does not record the commit it was built from is treated the same
way, since its summaries cannot be verified against the searched commit. When
the requested branch has no index but `HEAD` does, the `HEAD` index is used and
`freshness.indexBranch` is `"HEAD"`. Index the branch with `index_repository` to remove the caveat. Repeating or
paging the same semantic query reuses the ranking for up to a minute while the
resolved commit and index build are unchanged, so walking `nextOffset` does
not rerun the ranking.

Literal mode is an exact, fixed-string (non-regex) `git grep` of the resolved
commit. It needs no index and so carries no `freshness`. Each file reports its
total `matchCount` and up to five `lineMatches` (text capped at 500
characters). The `literalSearchCaveat` identifies the deliberate search scope:
files Git classifies as binary are skipped and not counted, including text
files marked `-diff` in Git attributes. Case-insensitive search requests a
UTF-8 locale; Unicode case matching depends on the installed Git and locale.
No match is an ordinary result with an empty `matches` array and
`totalMatches: 0`, not an error or proof that skipped files contain no match. Follow
`pagination.nextOffset` until it is `null` to see every file. A page whose
previews would not fit in the 256 KiB response ends early, with `nextOffset`
pointing at the first file left out. The grep output is streamed with a
budget (10000 matching files or 64 MiB of output); when it runs out,
`scanTruncated` is `true`, `totalMatches` is a lower bound and later files may
also match, so narrow the query or `path`. If the budget ran out partway
through a file, that file carries `countTruncated: true` and its `matchCount`
is a lower bound; every other file's count is complete.

`read_repository_file` reads one text file from the git object database:

| Parameter | Meaning |
| --- | --- |
| `repository`, `branch`, `ref` | As for search. |
| `path` | Repository-relative file path. |
| `startLine` | First line, 1-based; default 1. |
| `endLine` | Optional last line, inclusive; must be ≥ `startLine`. |
| `maxLines` | Default 800, at most 1000. |
| `maxBytes` | Default 120000, at most 200000; counts UTF-8 bytes including newlines between returned lines. |

```json
{ "repository": "acme/web", "path": "src/auth/login.ts", "ref": "main", "commit": "4f1c…",
  "content": "import { validateToken } from './token';\n…", "startLine": 1, "endLine": 800,
  "totalLines": 2140, "totalBytes": 81234, "returnedBytes": 31877, "truncated": true, "nextStartLine": 801 }
```

Only whole lines are returned. When `maxLines`, `maxBytes` or the response
limit stops the read before `endLine` (or the end of the file), `truncated` is
`true` and `nextStartLine` is where to continue; otherwise `nextStartLine` is
`null`. The response limit counts the content once JSON-encoded, so text with
many quotes, backslashes or control characters can stop before `maxBytes`.
`content` is the file's text exactly as committed (a `.json` file is not
reformatted); only credential-shaped strings such as GitHub tokens are masked
as `[redacted]` (a mask never spans a line break, so line numbers are unchanged), and `returnedBytes` is the UTF-8 size of the `content`
actually returned. A `startLine` past the end returns empty content. Failures are `FILE_NOT_FOUND`
(404) for a path absent at that commit, `REF_NOT_FOUND` (404) for an unknown
ref, `BINARY_FILE` (400), `INVALID_PATH` (400) for traversal, absolute or
backslash paths, directories and symbolic links (the message names the link
target to read instead), `INVALID_REF` (400) for a malformed ref,
`FILE_TOO_LARGE` (413) for a blob over 20 MiB, a single line larger than
`maxBytes` (the message gives the `maxBytes` that would read it, when one
exists) or a line too large for any response, and
`REPOSITORY_RETRIEVAL_FAILED` (502, retryable) when cloning or fetching from
GitHub fails, or 500 for a local git or ranking failure.

A search-then-read loop looks like this:

1. Locate candidates: `search_repository_files` with
   `{ "repository": "acme/web", "query": "where are session tokens validated" }`.
   Check `freshness.caveat`; if present, prefer a literal search to confirm.
2. Confirm the exact symbol and pin the snapshot: `search_repository_files` with
   `{ "repository": "acme/web", "mode": "literal", "query": "validateToken(", "path": "src/", "caseSensitive": true }`,
   then reuse the returned `commit` as `ref` in every later call.
3. Read around a match: `read_repository_file` with
   `{ "repository": "acme/web", "ref": "<commit>", "path": "src/auth/login.ts", "startLine": 1, "endLine": 60 }`,
   using a match's `lineNumber` to pick the window.
4. Continue a long file from `nextStartLine` while `truncated` is `true`, and
   page further search results from `pagination.nextOffset`.

`get_repository_context` remains the tool for indexed directory and file
summaries; use these two tools when the agent needs the code itself.

## Errors

Every tool failure uses one structured `error` envelope. `code` is the stable,
machine-readable reason; `message` is a safe operator explanation; `stage`
identifies where the failure occurred; `retryable` says whether repeating the
same request can reasonably succeed without changing its inputs; and `status`
is the corresponding HTTP-style status. `details` contains bounded diagnostic
state such as a failed merge precondition or current pull-request snapshot.
`cause`, when present, is the sanitized lower-level `{ code, message }` that
caused the higher-level workflow error.

`stage` is one of `validation`, `authorization`, `precondition`, `github`,
`transport`, `database`, `queue`, `workflow`, `internal`, or `null` when no
more precise boundary is known. A retryable error is not an instruction to
retry immediately: respect `retryAfterSeconds`, re-read any mutable target and
reuse the original `idempotencyKey` only for the exact same action and inputs.
A non-retryable error usually needs changed input, authorization, configuration
or target state.

For mutations, a connection or server failure can happen after an external
side effect. Such a receipt is `unknown` with `error.code: "OUTCOME_UNKNOWN"`
and a sanitized `cause` describing the original failure. It is deliberately
not retryable: inspect the receipt's artifacts and the target in GitHub or
ProPR before deciding whether a new action is safe. A failure raised while a
mutation is still reading (for example the pull request or merge-state read
before a merge) issued no write, so it is reported with its ordinary code and
`retryable` flag instead.

Stable codes introduced by the observable operator surface are:

| Code | Meaning |
| --- | --- |
| `INVALID_INPUT` | Arguments failed schema or semantic validation, including a missing or doubled exactly-one-of argument (`taskId` or `pullRequest` for `list_visual_previews`, `pullRequest` or `issue` for `get_comment_attachment`, `goalId` or `taskId` for `get_agent_activity`). |
| `NOT_FOUND` | The target does not exist or is not visible to you, for example an unknown pull request number. |
| `GITHUB_*`: `GITHUB_AUTH_FAILED`, `GITHUB_FORBIDDEN`, `GITHUB_NOT_FOUND`, `GITHUB_RATE_LIMITED`, `GITHUB_REJECTED`, `GITHUB_UNAVAILABLE`, `GITHUB_RESPONSE_INVALID` | GitHub rejected, denied, could not find, throttled or could not serve the request, or returned a response the tool could not act on. |
| `UPSTREAM_*`: `UPSTREAM_TIMEOUT`, `UPSTREAM_UNREACHABLE` | A non-GitHub upstream timed out or could not be reached. |
| `DATABASE_BUSY` | SQLite is temporarily busy; retry after the indicated delay. |
| `PLAN_INVALID` | A plan is incomplete or malformed and cannot be published, or its item ids or `dependsOn` are invalid (duplicate id, unknown or self reference, cycle). |
| `STALE_REVISION` | The supplied `expectedRevision` no longer matches the plan (a genuine optimistic-concurrency conflict). `details.currentRevision`, when present, is the revision a fresh read would return. |
| `PLAN_NOT_DELETABLE` | `delete_plan` refused the plan because of its status, not its revision: it is generating, refining or executing published work. `details.status` is the blocking status. |
| `PUBLISH_FAILED` | Publication failed before any issue was created; the plan claim was released. `details.currentRevision` is the revision to pass when retrying. |
| `PUBLISH_PARTIAL` | Some publication effect may exist; inspect the saved publication state and resume explicitly. |
| `PULL_REQUEST_ALREADY_MERGED`, `PULL_REQUEST_CLOSED`, `PULL_REQUEST_DRAFT` | The pull-request lifecycle does not permit the requested action. |
| `CHECKS_FAILING`, `CHECKS_PENDING`, `REVIEW_REQUIRED`, `CHANGES_REQUESTED`, `BRANCH_BEHIND_BASE`, `MERGE_CONFLICT`, `BRANCH_PROTECTION_BLOCKED`, `MERGE_STATE_UNKNOWN`, `MERGE_REJECTED` | A specific guarded-merge precondition or GitHub merge decision blocked the merge. |
| `COMMAND_NOT_PICKED_UP` | Event intake did not associate the posted command with a worker before the bounded deadline. |
| `ULTRAFIX_CYCLE_FAILED` | A tracked ultrafix cycle ended in failure. |
| `REFINEMENT_OUTPUT_INVALID` | Planner refinement ended without a valid replacement plan. |
| `DOCS_UNAVAILABLE`, `DOC_NOT_FOUND` | Bundled documentation is unavailable or the stable path does not exist. |
| `PREVIEW_NOT_FOUND`, `PREVIEW_NOT_RENDERABLE`, `PREVIEW_TOO_LARGE` | Preview evidence is absent, is metadata-only/invalid, or cannot fit the MCP response bound. |
| `SETTING_ENVIRONMENT_MANAGED` | A setting is controlled by deployment environment and is read-only through MCP. |
| `CONFIRMATION_REQUIRED` | The requested configuration change needs its explicit safety confirmation flag. |
| `INVALID_PATH` | A repository path is absolute, contains a `..` segment or backslashes, or names a directory or symbolic link where a file is required. |
| `FILE_NOT_FOUND`, `REF_NOT_FOUND` | `read_repository_file` found no such file at the resolved commit, or the requested ref does not exist. |
| `BINARY_FILE`, `FILE_TOO_LARGE` | The file is binary, or is too large (or has a line too long) to return as bounded text. |
| `INVALID_REF` | A `ref` or `branch` is malformed: it starts with `-`, contains whitespace, control characters, `..`, `~`, `^`, `:`, `?`, `*`, `[`, `\`, `@{` or `//`, is `@`, starts or ends with `/`, ends with `.`, or has a component starting with `.` or ending with `.lock` (the rules of `git check-ref-format`). |
| `REPOSITORY_RETRIEVAL_FAILED` | Repository search or read could not complete: 502 and retryable when cloning or fetching from GitHub failed with nothing cached to answer from, 500 for a local git or relevance-engine failure. |

## Did it actually happen? Following a receipt

Every mutation returns an `operationId`. Follow it with `get_operation` until
its `lifecycle.state` is terminal. Lifecycle states are `accepted` (durably
recorded), `running` (backend work observed), `completed`, `failed`,
`cancelled`, and `unknown` (the outcome cannot yet be proved). Tool-specific
top-level states such as `queued` or `posted` add context but do not mean the
work completed.

The lifecycle includes `acceptedAt`, `startedAt` and `finishedAt` timestamps,
plus stable `artifacts` such as submission, task, comment and pull-request
identities. Its `progress` is tool-specific. For `run_ultrafix` and `start_ultrafix`, progress names
the goal, maximum cycles, current `cycle`, phase, last score, per-cycle review
and fix task IDs, and terminal outcome (`goal_reached`, `cycles_exhausted`,
`style_findings_only`, `epic_incomplete`, `findings_disputed`, `stalled`, `stopped` or `failed`). `epic_incomplete`
means a partial review of an epic PR whose plan issues were not all merged met
the goal; it is not a success. `findings_disputed` means a finding a fix cycle
declined was raised a third time by a review, so the loop stopped for a person
to decide (fix it, or record the decision with `/scope`); it is not a success. `stalled` means the review
score did not improve for `ultrafix_stall_limit` reviews in a row, so the loop
stopped before another fix for a person to check whether the findings converge;
it is not a success. `style_findings_only` means the
latest review's remaining blockers were all stylistic, so no further fix
was scheduled. The lifecycle summary distinguishes reaching the goal from merely
exhausting the allowed cycles.

If the handle is no longer in the conversation, use `list_operations`. It is a
bounded, newest-first receipt index and does not itself refresh backend
trackers. For example, “what did I start in the last hour?” is:

```json
{ "sinceMinutes": 60, "limit": 20 }
```

To find one kind of work, add an exact tool filter:

```json
{ "sinceMinutes": 60, "tool": "run_ultrafix", "limit": 20 }
```

Each result includes `refreshWith: "get_operation"`; call that tool with the
selected `operationId` when current backend progress is needed.

Poll at the returned interval (normally three seconds); never unboundedly
poll in one request. `cancel_operation`, `cancel_goal` and `cancel_task`
distinguish a cancellation request from a stopped backend. A completed
external effect cannot be cancelled. PR command receipts identify the
GitHub comment while normal configured event intake starts the work.

Uploads are limited to 192 KiB per call and allowed file types. Plan uploads
use existing attachment processing; goal uploads are delivered as goal input
and also require execute scope. Read owned upload artifacts in 48 KiB chunks.
`get_attachment` also reads existing browser-uploaded plan/goal files (up to
the native 10 MiB limit) in 48 KiB chunks. Owned MCP uploads have authenticated
browser download links under `/mcp/artifacts/{id}`. Task changes default to a
file summary; request `detail: "diff"` with an exact path for 16 KiB chunks.
An absolute `path`, a `..` segment or a backslash is `INVALID_PATH`, as for
`read_repository_file`.
No tool downloads arbitrary remote URLs. Secret entry and browser push/login
flows stay in the browser. Tool responses are bounded at 256 KiB and redact
credential fields and recognizable token strings.

`list_plans` takes an optional `status` filter alongside `offset`/`limit`:
`active` (every plan that has not merged or failed), any persisted plan status
(`draft`, `generating`, `refining`, `review`, `approved`, `executed`,
`executing`, `pr_created`, `merged`, `failed`) or `all`, the default. The filter
runs in the query, so `offset` and `limit` page the filtered set.

List tools return bounded summaries rather than requiring one read per item.
Task and goal entries include a concise title/summary, agent and model, linked
pull request state, lifecycle timestamps, elapsed milliseconds, and a failure
reason when applicable. Plan entries aggregate issue progress, agent/model
assignments, and pull requests; `pull_request_count` counts every pull request
and `pull_requests_truncated` is true when the bounded `pull_requests` list
leaves some out (`get_plan` lists every issue with its pull request). A task's
`agent_alias` falls back to the agent its execution recorded when submission
routing named none, and the task then reports the model that agent ran. TODO entries include their category and linked
plan. Full objectives, prompts, and TODO bodies remain available from the
corresponding `get_*` tool without inflating large list pages.

Every timestamp in an MCP result is ISO 8601 UTC ending in `Z`, whichever store
wrote it (SQLite `YYYY-MM-DD HH:MM:SS` text, zone-less ISO text and epoch
milliseconds are converted at the MCP boundary; field names do not change).
Stored values and the REST API keep their own formats.

Submission reads (`get_task_submission`, `list_task_submissions`) report
`state` and `submissionState` from the task the submission follows once it was
dispatched: a submission whose task is running, completed, failed or cancelled
reports that stage rather than `queued`. A goal's pull request artifact whose
merge ProPR has observed is reported as `merged` (not draft) and is not counted
in `artifactStats.openPullRequests`.

`get_agent_activity` reads exactly one authorized `goalId` or `taskId`. It
defaults to the 20 most recent entries and returns newest-first, timestamped
pages with `nextOffset` for older narration. Each entry is whitespace-normalized
and capped at 500 characters. The feed includes assistant progress commentary
and a separate current-focus value when available; raw provider reasoning, raw
protocol envelopes, tool inputs, and tool results are excluded.
`includeReasoningSummaries: true` opts in to Codex app-server reasoning summaries.

`get_agent_run_admission` reports what agent-run admission enforces right now:
`admission.enabled`, the global limit and its source, and globally and per
direct agent the ceiling, the executions holding a slot by state, nested
executions apart from those holders, launches waiting split by reason
(`globalLimit`, `agentCeiling`, `runnerLimit`, a recovering holder, or a first
reply still pending) and queue jobs deferred until their agent has capacity.
`runners` gives the same holder and waiter counts per runner (Docker, Sprites,
Fly Machines, operator runners), with each runner's own limit, its connection,
its effective limit, `waitReasons` (one sentence per reason with its count) and
the tasks on it. It also
lists queue worker concurrency and repository workflow slots, each labelled.
With admission off it says so and still returns those limits. `global.configuration`
compares the stored limit and generation with the configured ones; when
`admitting` is false (`mismatch` or `missing`) every launch is refused and the
summary says so instead of showing free capacity. Task IDs and repositories appear
only within the grant; tokens, container IDs and environment values never do.
It is not subscription usage: provider quota comes from `get_provider_usage`
and `get_provider_status`. See the operations guide "Agent-run capacity" for
the fields and for changing ceilings safely.

`list_runners` lists every runner agents can run on with its kind, operating
system and architecture, emulation, connection, last seen, capabilities,
inferred, operator-set and effective limit, running and waiting counts, rate and
its source, package status, load and health; provider-backed runners also list
their machines with state, age and cost so far. It needs the instance-settings
permission. `set_runner_limit` sets a runner's operator limit, or clears it with
`null`, under the member-administration permission every runner change uses;
built-in runners are configured from the environment and refuse. See the
operations guide "Runners".
## Idempotency and retries

Three idempotency key contracts exist. They differ in format and in whether a
key is required:

| Surface | Key | Format | Required |
| --- | --- | --- | --- |
| Every MCP mutation | `idempotencyKey` argument | 8–128 characters matching `[\w.-]` (letters, digits, underscore, dot, hyphen) | Yes; a missing or malformed key is rejected before anything runs |
| REST `POST /api/task-submissions` and `POST /api/goals` | `Idempotency-Key` header | Any string up to 255 characters | Yes; a missing or longer key is `400` |
| REST `POST /api/automation-definitions/{id}/runs` | `Idempotency-Key` header | Any string up to 255 characters | No; without a key every call creates a run |

**Same key, same payload, replays. Same key, different payload, conflicts.** An
MCP key is scoped to your user and grant. Repeating a mutation with the same
key and exactly the same arguments returns the original durable receipt and
does not act again; the same key with any other argument (including an omitted
optional one) is `IDEMPOTENCY_CONFLICT` (409). A REST task submission or goal
creation repeated with the same key and body returns the existing submission or
goal (and resumes a submission that stopped part way); a different body is
`409`. An automation run key is scoped to its definition: repeating it returns
the existing run with `created: false`.

**Uncertain outcomes are not replayed.** A receipt in state `unknown` with
`error.code: "OUTCOME_UNKNOWN"` means an external effect may have happened (see
[Errors](#errors)). Do not repeat the call with a new key until you have
inspected the receipt's artifacts and the target. For a direct task submission,
`retry_task_submission` reconciles uncertain issue creation without opening a
second issue.

**How an MCP key reaches REST.** Goal mutations pass your `idempotencyKey`
through as the REST `Idempotency-Key`. `create_task` does not: it creates the
REST submission with the key `mcp-{operationId}`, where `operationId` is the
receipt's handle, so submission keys of different clients, grants and the web
UI never collide. Read the submission with `get_task_submission` and its
`submissionId`, not with your MCP key.

**`implement_plan` claims each issue once.** Starting a plan issue records an
execution claim for it. A second `implement_plan` with a new key that selects an
issue an earlier receipt already owns is refused with
`IMPLEMENTATION_ALREADY_REQUESTED` (409); inspect the plan and the earlier
operation with `get_plan` and `get_operation` instead of retrying.

**One running epic execution per plan.** A sequential or graph `implement_plan`
cannot add issues to an epic execution that is still running for the same plan:
its order and dependency edges are fixed when it starts. The call is refused
with `EPIC_EXECUTION_ACTIVE` (409, retryable) before anything is claimed or
labelled; `details` names the execution and the issues it is still running.
Retry once that execution has finished.

### Following a submission through replacement attempts

ProPR replaces an issue task automatically when its run is lost with its worker
(cause `infra_lost`, one replacement per lineage) or ends with a transient
provider error (cause `provider_transient`, up to the **Provider failure
replacements** setting, default 2). Only issue tasks are replaced. Goal tasks
are never replaced (goals use their own recovery), and neither are pull request
follow-up, review or automation tasks. A replacement is a new task for the same
issue, so it has a new task ID.

A task submission therefore has two task pointers. `get_task_submission` and
`list_task_submissions` return both:

- `firstTaskId`: the submission's first execution. It never changes.
- `latestTaskId`: the newest execution of the submission's issue, which is a
  replacement attempt or a label retry.
- `taskId` is kept for compatibility. Over MCP it is the task `progress.task`
  follows, which is `latestTaskId`. In the REST response of
  `GET /api/task-submissions/{key}` it is `firstTaskId`.

A `get_operation` receipt stays bound to the execution it already resolved, so
its `taskId` can lag behind; its `latestTaskId` still shows where the
submission moved.

`get_task` returns a `lineage` object for every task: `attemptNumber` (1 for
the original run), `rootTaskId`, `replacesTaskId`, `replacedByTaskId`,
`replacementCause` (why this attempt was created: `infra_lost`,
`provider_transient`, or null for the original run) and `replacementState` (the
replacement decision about this attempt: `pending`, `dispatched`, `skipped`,
`exhausted`, or null). `lineage.attempts` lists every attempt oldest first, with
`taskId`, `attemptNumber`, `replacementCause`, `state` and `createdAt`, only
when the task was replaced or is a replacement. `list_tasks` rows of a
replacement lineage add `attemptNumber`, `replacesTaskId` and
`replacedByTaskId`; a first and only attempt omits them. To follow work to its
end, read `latestTaskId`, or follow `replacedByTaskId` until it is null.

When no replacement follows a failure, the task's events (`get_task_events`)
contain an entry whose `metadata.event` is `replacement.skipped` and whose
`metadata.reason` is one of
`disabled`, `cap_reached`, `budget_exhausted`, `user_cancelled`,
`issue_closed`, `watchdog_stop`, `cost_cap_stop`, `blocked_stop`, `goal_task`,
`unsupported_task` or `replacement_not_started`. `replacement.exhausted`
follows when `cap_reached` or `budget_exhausted` ends the lineage. A dispatched replacement is
recorded as `replacement.dispatched`.

## Operating an instance from a chat client

This is the flow the operator surface is built for: find out what is happening,
drill into one piece of work, act on its pull request, and check afterwards what
the connected app actually did. Every tool and argument below is the shipped
one; `tools/list` remains authoritative for the current grant.

**1. What is happening right now.** `get_current_activity` covers every
repository in the grant at once — omit `repository` unless you want one:

```json
{ "limit": 10, "includeRoutine": false }
```

It answers with `asOf`, the `repositories` it actually read, and five sections:
`runningTasks`, `activeGoals`, `plansInProgress`, `queued` and `blockers`. Each
section carries `count`, `items` and `truncated`. Blockers are the work waiting
on a human: failed tasks, a goal paused with no result, and blocking Inbox
cards. Routine notification noise is filtered out; `includeRoutine: true` keeps
it. A repository the credential can no longer read is skipped. Running, queued
and blocked work is read with one query across every granted repository, up to
100 (the largest grant); past that bound `repositoriesTruncated` is true,
`repositoriesNotScanned` counts the repositories left out, and the summary says
so. `get_recent_activity` covers the same repositories.

When the question is specifically about implementation work and the pull
requests it produced, `get_work_overview` is the shorter starting point. It
joins each task to current head, review, checks, mergeability, newest ProPR
review and ultrafix state with one bounded GraphQL request per repository:

```json
{ "state": "active", "limit": 20, "includeChecks": true }
```

Use `state: "recent"` with `sinceMinutes`, or `state: "all"`, when completed
work belongs in the answer. `githubLookups` reports the requested/completed
enrichment count and whether the bounded lookup was truncated.

For spend rather than progress, `get_cost_breakdown` returns the same rows as
`GET /api/stats/cost`: recorded agent executions grouped by any of `day`,
`repository`, `agent`, `model`, `reasoning_level`, `execution_type` and
`outcome`, each with `executions`, `tasks`, input/output/cache tokens and
`cost_usd`, the compute usage agent runtimes reported (`compute_runs`,
`compute_wall_time_ms`, `compute_queue_ms`, `compute_cpu_seconds` and `compute_cost_usd`), plus
`totals`:

```json
{ "period": "30d", "groupBy": ["repository", "model", "outcome"] }
```

Without `repository` it covers the repositories in the grant (`repositories`
lists them); executions with no task have no repository and are left out. A
dimension that was never recorded, or a group with no recorded cost, is
`null` rather than a guess or `0`; so are the CPU and compute cost of a group
no runtime measured or priced. `get_task` reports the same compute usage for
one task under `computeUsage`.

For what already finished, `get_recent_activity` merges one newest-first
timeline — terminal tasks, opened and merged pull requests, finished goals,
published plans, reviews, ultrafix loops and blocking notifications:

```json
{ "sinceMinutes": 120, "limit": 30 }
```

Use `since`/`until` instead of `sinceMinutes` for an exact window; the maximum
window is seven days. Follow `nextOffset` for older entries. `scanTruncated`
means the scan budget ran out, not that nothing else happened.

**2. Drill into the goal or task behind an item.** Both listings now take an
optional `repository` and a `state` filter (`active`, `completed`, `failed`,
`all`), so `list_goals` with `{ "state": "active" }` is a grant-wide question.
One read then gives the depth:

```json
{ "repository": "acme/web", "goalId": "0d6e1f7c-1a2b-4c3d-8e9f-0a1b2c3d4e5f" }
```

`get_goal` returns the existing goal projection plus `currentActivity`
(`currentFocus` and the newest narration entries), `progress` (task counts,
recent terminal transitions, elapsed time and checkpoint state), `pendingInput`
(`waitingForOperator`, `reason`, `undeliveredInputs`, `lastInputAt`) and `pullRequests`
(`number`, `state`, `role`). `goal.attention` lists each open blocker — see
[Goals waiting on you](#goals-waiting-on-you). `get_task` with `{ "repository", "taskId" }` adds
`latestEvents`, `currentActivity`, `timing`, `changesSummary` counts and the
task's `pullRequest`. `changesSummary` is `null` when nothing is persisted — it
never reports zero for unknown.

#### Waiting for goal progress

Instead of polling `get_goal`, call `wait_goal`. It blocks for at most
`timeoutSeconds` (default 15, maximum 30) and returns an ordinary structured
result either way:

```json
{ "repository": "acme/web", "goalId": "0d6e1f7c-1a2b-4c3d-8e9f-0a1b2c3d4e5f",
  "until": "terminal", "timeoutSeconds": 30 }
```

| `until` | Matches |
| --- | --- |
| `completed`, `failed`, `cancelled` | The goal's persisted result. A cancellation request is not `cancelled`. |
| `paused` | A pause the worker confirmed with no queued resume. A pause request is not `paused`. |
| `terminal` | Any of completed, failed or cancelled. |
| `checkpoint` | A checkpoint published after the cursor — never an older one. |
| `blocked` | The goal's agent opened a question or approval for you. Without a cursor, a still-open blocker of the current attempt matches immediately. Read the question with `get_goal` or `list_goal_attention`. |
| omitted | Any new durable goal event after the cursor, including a blocker opening or closing. |

The result carries `outcome` (`matched`, `timed_out` or `unreachable`),
`cursor`, `condition`, `matchedImmediately`, the triggering `event` (`kind`
`lifecycle` with `state`/`previousState`, `checkpoint` with the commit and
pull request, or `blocker` with `blocker.id`, `blocker.status` (`open`,
`resolved` or `superseded`) and `blocker.category`) and the current `goal` projection (`lifecycleState`,
`requestedState`, `resultState`, `goalCompleted`, `pauseConfirmed`, checkpoint
count, final PR). `timed_out` is not a goal failure: call `wait_goal` again with
the returned cursor. The `goal` projection is current, so on a timeout it can
already show a state such as `failed` whose event the next call reports. `unreachable` means the goal ended and no event after the
cursor can ever match, so retrying with that cursor is futile. That covers a
condition the final state can never satisfy, such as `paused` on a completed
goal, and a terminal event that is already at or behind `afterCursor`, such as
`terminal` resumed from the cursor of the goal's completion event. It returns
at once instead of waiting out the timeout.

Every field of the `goal` projection is read from one goal row, so
`lifecycleState`, `resultState`, `terminal` and `goalCompleted` always agree
with each other. The `event` is history and may be older than the projection.
`event.occurredAt` uses the same UTC `YYYY-MM-DD HH:MM:SS` format as the
projection's `updatedAt` and `completedAt`.

Events come from a durable, monotonic per-goal journal that the database appends
in the same transaction as each goal or checkpoint write, so a finished child
task, an idle agent turn or a duplicate notification can never create one.
Without `afterCursor`, a state condition that already holds matches immediately;
otherwise only events after the current boundary count. With `afterCursor`, only
newer events count and transitions that happened between calls are replayed in
order, so retrying or reconnecting with the last cursor never misses or repeats a
transition. A malformed cursor or a position never issued for this goal
(`CURSOR_INVALID`), another goal's cursor (`CURSOR_WRONG_GOAL`) or one whose
history this goal's journal no longer holds (`CURSOR_EXPIRED`) fails with
`details.recovery` instead of silently skipping history: omit `afterCursor` and
read the goal with `get_goal`.

Every call re-checks repository authorization and goal ownership, and an open
wait re-checks ownership and the grant before each read, so a revoked grant
stops receiving events. Closing the HTTP connection releases the wait; it never
pauses or cancels the goal. The endpoint is stateless, so a
`notifications/cancelled` message arrives on a separate request and cannot reach
an open wait: disconnecting is the way to cancel one early. One user may hold at
most 16 concurrent waits on each API server (`WAIT_LIMIT`, HTTP 429). The count
is shared with `propr goal wait`, so CLI follow loops and MCP waits draw on the
same 16, and the error message reports how many are open.

Before sending a correction, read what has already been sent with
`list_goal_inputs`, then:

```json
{ "repository": "acme/web", "goalId": "0d6e1f7c-1a2b-4c3d-8e9f-0a1b2c3d4e5f",
  "kind": "instruction",
  "message": "Cover the 502 retry path before opening the PR.",
  "idempotencyKey": "retry-502-correction-1" }
```

`send_goal_input` queues the correction durably. `kind` distinguishes the
request and an omitted `kind` means an instruction; both kinds persist the same
durable goal input this backend supports. A retry must repeat its original
arguments exactly, including leaving `kind` out when it was omitted: reusing an
idempotency key with a different `kind` returns `IDEMPOTENCY_CONFLICT` rather
than sending a second correction. Acceptance means
the input was queued for the next provider boundary, not that the agent has read
or acted on it — confirm with `get_goal` or `list_goal_inputs`.

#### Waiting for repository changes

A coordinator that needs to know when a pull request, an epic queue or a plan
issue changed does not have to poll several reads and diff them. ProPR
appends every such change to a durable per-repository journal, and two
read-scope tools consume it:

- `list_repository_events` returns the events after a cursor, in journal
  order: `{events, cursor, truncated}`. `limit` is at most 100;
  `truncated` means more matching events follow the returned cursor.
- `wait_repository_events` takes the same arguments plus `timeoutSeconds`
  (default 15, maximum 30). It returns at once when matching events already
  exist after the cursor, and otherwise blocks until one is appended or the
  timeout passes: `{outcome, events, cursor, waitedMs, timeoutSeconds}` with
  `outcome` `events` or `timeout`. A timeout returns the cursor unchanged.

Both filter with `domains` (`pull_request`, `epic_queue`, `plan_issue`),
`types`, `pullRequest` and `planId` (a plan UUID, as for
`list_plan_blocked_events`):

| Domain | Types |
| --- | --- |
| `pull_request` | `opened`, `head_changed`, `review_scored`, `ultrafix_started`, `ultrafix_ended`, `auto_merge_decision`, `merged`, `closed` |
| `epic_queue` | `started`, `advanced`, `blocked`, `completed`, `finalization_failed` (a finalization step, such as marking the epic pull request ready for review, failed; `payload.step`, `payload.prNumber`, `payload.error`), `finalized` (the Ultrafix loop on the completed epic's pull request ended and the plan's policy was applied; `payload.prNumber`, `payload.result`: `merged`, `ready_to_merge` or `needs_attention`, `payload.outcome`, `payload.score`) |
| `plan_issue` | `status_changed` |

Each event carries `cursor`, `domain`, `type`, `repository`, `entityId`,
`payload` (identifiers and small scalars only, never PR bodies, comment text,
diffs or logs) and `occurredAt`, plus `pullRequest`, `issueNumber`, `planId`
and `head` when they apply. Events are hints: read the current state before
acting on one.

**The cursor contract.** A cursor is an opaque string bound to one
repository. Delivery is at-least-once and ordered: keep the cursor of the
last event you processed and pass it back as `afterCursor`, and you never
miss an event. A call without `afterCursor` starts at the current end of the
journal, so it returns the current cursor and no history, unless you pass
`fromStart: true` to read the retained history (30 days). Page through that
history with the returned cursor while `truncated` is true; a cursor issued
inside retained history stays valid until retention next prunes the
repository, after which it is `CURSOR_EXPIRED`. Cursor errors carry a recovery
hint:

| Code | Meaning |
| --- | --- |
| `CURSOR_INVALID` | Malformed, or not issued by this instance. Recover as for `CURSOR_EXPIRED`. |
| `CURSOR_WRONG_REPOSITORY` | Issued for another repository. |
| `CURSOR_EXPIRED` | Older than the retained journal, so events after it may be gone. Recover in this order: list once without `afterCursor` and save the returned cursor, then re-read the state (for example `get_pull_request_readiness`), then resume from the saved cursor. Taking the cursor first means a change made while you re-read is still delivered after it. An expired cursor is never reported as an empty result. |

`WAIT_LIMIT` means too many repository event waits are open for you on this
server (the limit counts CLI, REST and MCP waits together). `WAIT_ABORTED`
means the call was cancelled; nothing changed. Your access to the repository
is checked as for `list_pull_requests`, and events of other repositories are
never returned.

**Coordinator loop.** Wait for changes to a pull request, then read its
readiness instead of re-reading everything:

```json
{ "repository": "acme/web", "pullRequest": 42, "timeoutSeconds": 30 }
```

1. Call `wait_repository_events` with the arguments above (no cursor the
   first time).
2. On `outcome` `events`, call `get_pull_request_readiness` with
   `{ "repository": "acme/web", "pullRequest": 42 }` and act on the verdict.
3. Call `wait_repository_events` again with `afterCursor` set to the returned
   `cursor`. On `timeout`, call it again with the same cursor.

The same reads are `GET /api/repository-events` and
`GET /api/repository-events/wait`, and `propr events list` / `propr events
wait` (`--follow` keeps going on the cursor).

#### Goals waiting on you

`list_goal_attention` lists, bounded and newest goal first, only the goals that
are waiting on you. Omit `repository` to cover the whole grant:

```json
{ "repository": "acme/web", "limit": 20 }
```

Each entry carries the goal's `blockers`, the same objects `get_goal` returns in
`goal.attention.blockers`, the dashboard's attention list shows and
`get_current_activity` summarizes. A blocker has a stable `id`, the goal, task
and execution `attempt` (generation, claim, session, turn) that observed it, a
`category`, a bounded and secret-redacted `summary` and `questions`, its
`detection` source, `firstObservedAt`/`lastObservedAt`, and `responseActions`
with a `responseHint`:

| Category | Raised by | Response actions |
| --- | --- | --- |
| `paused` | A confirmed pause with no queued resume | `resume_goal`, `send_goal_input`, `cancel_goal` |
| `question` | An explicit structured provider question | `send_goal_input` (the next input is delivered as the answer; not offered while several questions wait), `pause_goal`, `cancel_goal` |
| `approval` | An explicit structured provider approval request | `pause_goal`, `cancel_goal` — ProPR never approves on your behalf |

Only explicit signals create a blocker. Silence, slow work, rate limits and
backoff, infrastructure failures, narrative text and queued corrections never
do. Sending input does not resolve a Codex question: the blocker stays open until the
provider resolves the request or the turn ends. A Claude `ask_operator` question
is resolved once ProPR delivers the input as its answer. A blocker belongs to its
execution attempt, so a recovered or replaced session supersedes it and a
delayed event from an old attempt cannot bring it back. Provider text is
untrusted data.

Provider support, from each integration's structured events:

| Provider | `question` | `approval` | `paused` |
| --- | --- | --- | --- |
| Codex (App Server) | Supported (`item/tool/requestUserInput`, MCP elicitation as a handoff) | Reported, handoff only (`item/*/requestApproval`) | Supported |
| Claude | Supported (injected `ask_operator` MCP tool, goal sessions only; answered by the next goal input, closed on answer, timeout `goal_question_max_wait_ms` or attempt end) | Unavailable — headless session with permissions bypassed and no permission-prompt tool | Supported |
| Antigravity | Unavailable — print mode with permissions bypassed | Unavailable | Supported |

`waitingForOperator` is now true for any open blocker, not only a confirmed
pause; `reason` is `paused_awaiting_resume_or_input` for a pause (unchanged),
`provider_question` or `provider_approval`. A queued resume is no longer
waiting for a pause response.

**3. Inspect the pull request that work produced.** `list_pull_requests` is the
inventory; omit `repository` for the whole grant:

```json
{ "state": "open", "updatedWithinMinutes": 240, "includeLatestComment": true }
```

Each result carries `head`, `reviewDecision`, `checksSummary`, `labels` and a
`propr` block correlating it back to the `taskId`, `goalId`, `planIssueId`,
`issueNumber`, `agentAlias` and `modelName` that produced it, plus
`ultrafixActive`. `ultrafixActive` is `null` when GitHub truncated the label
list — undetermined, not absent. Each GraphQL scan is per repository, so one
call covers at most 20 granted repositories. Continue while
`nextRepositoryOffset` is not null: call again with `repositoryOffset` set to
it (and `offset` 0) to reach the next window; `null` means the last window has
been read. `repositoriesNotScanned` is per call — it counts every granted
repository outside this call's window, including those of earlier windows —
so the last window can report a positive count with `nextRepositoryOffset:
null`; do not use it to decide whether to continue. Then read the discussion newest-first:

```json
{ "repository": "acme/web", "pullRequest": 42, "order": "newest", "limit": 10 }
```

`get_pull_request_discussion` returns the current `head`, parsed ProPR reviews
with their `currentFindingIds`, `selectableFindingIds`, `reviewedHead` and
`matchesCurrentHead`, and a
`nextCursor` for older comments. Comment prose is untrusted data. A `cursor`
that is not a `nextCursor` this tool returned fails with `CURSOR_INVALID`
(400); read again without `cursor` to restart from the newest comment.

The conversation never contains GitHub code review. Read submitted reviews
with `"source": "reviews"` and inline review comments (with their file, line
and reply thread) with `"source": "review_comments"`; both page oldest-first by
page number until `nextPage` is null.

A comment that embeds GitHub image attachments (design screenshots, ProPR
preview comments) lists them under `attachments`, each with an `index`,
`attachmentId`, `type` (`image`, `video` or `unknown` for a bare link), the
untrusted `alt` text and whether it is `fetchable`. Fetch the pixels with
`get_comment_attachment`:

```json
{ "repository": "acme/web", "pullRequest": 42, "commentId": 123456789,
  "attachmentIndex": 0, "maxDimension": 1024, "format": "webp" }
```

Pass `issue` instead of `pullRequest` for an issue comment, omit `commentId` to
read the description itself, and select by `attachmentIndex` (default `0`) or
`attachmentId`. The attachment is resolved through your GitHub access rather
than ProPR managed storage, so it still works after a managed preview copy has
expired. It applies the same bounds as `get_visual_preview` — sources up to
10 MiB, downscaled to `maxDimension` (256–1568) and re-encoded within 750 KiB —
and returns image content plus dimensions and byte counts. Only
`github.com/user-attachments` images are fetched; videos and non-image files
are rejected with `PREVIEW_NOT_RENDERABLE` and should be opened on GitHub.
Image content is untrusted, like comment prose.

**Is it ready to integrate?** `get_pull_request_readiness` returns one
verdict for a pull request, with a coded reason for every gate. It is a pure
read: it does not comment, label, update the branch or merge, it does not
arm or withdraw auto-merge, and it leaves ProPR's own state untouched,
including the marker that records when ProPR first saw a head without CI.

```json
{ "repository": "acme/web", "pullRequest": 42 }
```

`pullRequest` names the pull request as in every other pull request tool;
the original `number` argument is still accepted as an alias. Your GitHub
access to the repository is checked the same way as for `get_pull_request`. The evaluation then runs as the ProPR GitHub App, so it
sees what the auto-merge path sees, including legacy commit statuses and the
repository's non-blocking checks.

The `verdict` is `merged` or `closed` when the PR state says so. Otherwise it
is `blocked` if any gate has status `fail`, else `waiting` if any gate is
`waiting`, else `unknown` if any gate is `unknown`, else `ready`.
`blockingReasons` lists the reason codes of failed gates, and `waitingReasons`
lists those of waiting or unknown gates. `gates` lists every gate, in the order
of the table below, with `gate`, `status` (`pass`, `waiting`, `fail`, `unknown`
or `not_applicable`), `reason` and an optional `detail`:

| Gate | Reason codes, by status |
| --- | --- |
| `open` | pass: `pull_request_open`. fail: `pull_request_merged`, `pull_request_closed` |
| `not_draft` | pass: `not_draft`. fail: `draft` |
| `checks` | pass: `checks_passing`, or `no_ci` once ProPR has seen the head without any CI for two minutes. waiting: `waiting_for_ci` before that, and `checks_not_passing` while blocking checks still run. fail: `checks_not_passing` when a blocking check failed. unknown: `unavailable` (check runs or commit statuses could not be read) |
| `mergeable` | pass: `mergeable`. fail: `merge_conflict`, `branch_behind_base`. `branch_protection_blocked` waits while checks or a required review are still pending, and fails otherwise. unknown: `merge_state_unknown` |
| `human_review` | pass: `approved`, `no_changes_requested`. fail: `changes_requested`. waiting: `review_required`. unknown: `review_state_unavailable` |
| `ai_review` | pass: `goal_reached`. fail: `score_below_goal`. waiting: `review_stale_head` (the latest review is of another head). `no_review` is not applicable, or waiting when the PR has the `ultrafix` label. unknown: `review_scores_unavailable` |
| `ultrafix` | pass: `ultrafix_succeeded`, `ultrafix_failed_review_reached` (the loop failed, then a manual review of the current head reached the goal). fail: `ultrafix_failed` (also after a manual `/review` or `/fix`). waiting: `ultrafix_active`, `ultrafix_pending` (label present, no loop has completed). unknown: `ultrafix_state_unavailable`. not applicable: `ultrafix_not_requested` |
| `active_work` | pass: `no_active_work`. waiting: `propr_work_active`. unknown: `active_work_unavailable`. An unreadable queue is never reported as idle |
| `policy` | The auto-merge policy reason. pass: `armed`. fail: `skipped_protected_path`, `skipped_disabled`, `skipped_empty_diff`, and, whatever the policy says, `ultrafix_failed` or `review_failed` when auto-merge is requested but refused for that reason. unknown: `skipped_policy_invalid`, `skipped_diff_unavailable`, `auto_merge_request_unavailable` (no direct label and the linked issue could not be read), `pull_request_changed` (the head or base moved while the policy was evaluated). not applicable: `auto_merge_not_requested` |

`ai_review` never holds a PR that ProPR is not reviewing. The newest score of
the latest review job counts. `review` reports its `score`, its `goal` (the
cycle's Ultrafix goal, or `ultrafix_rating_goal` for a plain `/review`),
`goalReached`, `reviewedHead` and `matchesCurrentHead`, and is null when there
is no review. `ultrafix` reports `active`, `completionStatus` and
`labelPresent`, and is null when the loop state could not be read.

The policy is read only when the PR or its linked issue carries the
`auto-merge` label. Otherwise the gate is not applicable and cannot change the
verdict. `autoMerge` reports eligibility as `eligible`, `ineligible` or
`transient`, with a reason: `pr_label`, `linked_issue_label`,
`no_auto_merge_label`, `epic_without_label`, `epic_incomplete`, `ultrafix_active`,
`ultrafix_failed`, `ultrafix_not_succeeded`, `review_failed`, `ultrafix_state_unavailable`,
`review_unavailable`, `epic_progress_unavailable` or `linked_issue_unavailable`. `ultrafix_failed`: a finished Ultrafix
loop failed and no manual review of the current head has reached the goal since; a manual `/review` or
`/fix` does not clear it. `review_failed`: the newest ProPR review of the current head did not reach its
goal (a score below it, a merge blocker or a partial review); a review of an older head does not count.
`review_unavailable` (transient): the stored review of a requested PR's current head could not be read,
so the merge waits rather than assume the review passed.
Both come from the stored review scores, not from the `ProPR review` status. Its `policy` field is null when auto-merge was not
requested. `checks` repeats the CI reason, with the names in `blockingFailed`
and `blockingPending` and the `nonBlockingCount`. The same verdict is served
at `GET /api/pull-requests/{number}/readiness?repository=owner/repo` and by
`propr pr readiness <number> --json`. A pull request that does not exist, or
that the App cannot see, fails with `PULL_REQUEST_NOT_FOUND`.

**4. Act on it at a known head.** The append-only
`review_pull_request`, `fix_review_findings`, `validate_review_findings`,
`record_scope_decision`, `run_ultrafix` and
`comment_on_pull_request` tools make `expectedHead` optional. When it is
omitted, the tool uses the current head from its own pull-request read and
returns that SHA as `resolvedHead` with `headSource: "server"`. Supplying
`expectedHead` requires that no commits arrived since you read the PR; the
receipt returns the same SHA with `headSource: "caller"`, while a mismatch
fails with `STALE_HEAD` at the `precondition` stage and reports both
`expectedHead` and `currentHead`.

```json
{ "repository": "acme/web", "pullRequest": 42,
  "message": "Also cover the 502 retry path before merging.",
  "idempotencyKey": "pr-42-retry-followup-1" }
```

`comment_on_pull_request` posts an ordinary follow-up comment, which is how
ProPR queues a scoped refinement. A message that starts a slash command is
rejected with `USE_EXPLICIT_TOOL`, whose message and `details.tool` name the
tool to use: `review_pull_request`, `fix_review_findings` (with
`reviewCommentId` and explicit `findingIds` and/or `suggestionIds`, plus
optional `instructions`), `validate_review_findings` for `/validate`,
`record_scope_decision` for `/scope`, `start_ultrafix` or `run_ultrafix`, so
their scope and optional head preconditions are checked. Each posted marker
records the resolved SHA, so review/fix tracking is identical in both modes.
`fix_review_findings` needs at
least one identifier across the two arrays; an identifier the referenced review
does not currently offer is rejected by name rather than dropped. Selecting a
suggestion does not change how merge blockers are treated.

A review produced for an older head is not refused. Like a hand-typed `/fix`,
the fix is re-anchored onto the current resolved head: the receipt returns
`reviewedHead`, `resolvedHead` (the head the fix runs against) and
`reanchored: true`. ProPR compares the two heads and lists each selected record
under `applied` (with `touchedPaths` naming cited files that changed since the
review) or `skipped` (`reason: "code_removed"` with `removedPaths`, when every
file the record cites was deleted and no surviving file gained lines the code
could have moved into). Only applied records are posted in the
`/fix` command; `findingIds` and `suggestionIds` report exactly those.
`comparison` is `same_head`, `compared`, or `unavailable` when the changes since
the review could not be read (for example after a force-push), in which case
every record is posted. A moved head alone never refuses the call, so an MCP
caller can fix whatever a hand-typed `/fix` comment could. The call is refused
only where the selection genuinely cannot be carried out, each with its own
code at the `precondition` stage:

- `NOT_A_REVIEW` (422): `reviewCommentId` is not a parseable ProPR review.
- `FINDINGS_UNAVAILABLE` (409): a selected identifier cannot be located in the
  review. `details.unavailable` lists each one with its `kind` and a `reason`:
  `not_in_review` (a typo, or the wrong review), `consumed` (an earlier `/fix`
  already addressed it) or `expired` (the review is older than the seven days
  `/fix` reads back). `details.offeredFindingIds` and
  `details.offeredSuggestionIds` list what the review still offers.
- `FINDINGS_CODE_REMOVED` (409): every selected record was skipped as
  `code_removed`, so no `/fix` is left to post. `details` carries
  `reviewedHead`, `currentHead` and the skipped records.

To refuse a moved head outright, pass `expectedHead`: a mismatch is still
`STALE_HEAD`. `expectedHead` pins the pull request head, not the review's, so a
current `expectedHead` with a review of an older head is re-anchored as above.
Retries must preserve whether `expectedHead` was omitted or supplied; changing
that argument while reusing an idempotency key returns `IDEMPOTENCY_CONFLICT`.

`review_pull_request` takes an optional `model`. Omit it to review with the
model the PR is already routed to. Pass one alias (any name `list_models`
accepts, such as `gpt-6-fable`) to request that model's review, or a list of
up to 8 aliases to fan out one independent review per model in a single call.
That is the same as posting one `/review <model>` comment per model on GitHub,
which `instructions` cannot do because it rejects slash commands:

```json
{ "repository": "acme/web", "pullRequest": 42,
  "expectedHead": "6f1c0a1d1e2f3a4b5c6d7e8f90a1b2c3d4e5f607",
  "model": ["gpt-6-fable", "gpt-6-astra"],
  "idempotencyKey": "pr-42-review-fable-astra-1" }
```

Every alias is resolved against the enabled agent models before anything is
posted. If any alias is unknown or disabled the whole call fails with
`UNKNOWN_MODEL`. If two aliases resolve to the same agent model it fails with
`DUPLICATE_MODEL`. In both cases no review is posted, and
`details.rejectedModels` lists each rejected alias with its own `code` and
`message`. A rejected model is never dropped or swapped for a fallback. A model
review never touches the PR's `llm-*` labels, so it neither re-routes the PR
nor changes which model later default reviews use. Use
`set_pull_request_model` for that.

With `model`, the receipt carries a `reviews` array, one entry per requested
model in request order:

```json
{ "state": "posted", "resolvedHead": "6f1c…f607", "headSource": "caller",
  "reviews": [
    { "model": "gpt-6-fable", "agentAlias": "codex", "resolvedModel": "gpt-6-fable",
      "commentId": 9001, "url": "https://github.com/acme/web/pull/42#issuecomment-9001",
      "expectedHead": "6f1c…f607", "resolvedHead": "6f1c…f607", "headSource": "caller", "state": "posted" },
    { "model": "gpt-6-astra", "agentAlias": "codex", "resolvedModel": "gpt-6-astra",
      "commentId": 9002, "url": "https://github.com/acme/web/pull/42#issuecomment-9002",
      "expectedHead": "6f1c…f607", "resolvedHead": "6f1c…f607", "headSource": "caller", "state": "posted" } ] }
```

A single model also returns the usual flat `commentId`, `url`, `model`,
`agentAlias` and `resolvedModel`. Every review in a fan-out is pinned to the
same head: the first one uses the head check above, and each later one reads
the PR again and must find it still open at that head. If a push or close
happens part-way, the models already posted stay posted. The rest are reported
with `state: "not_posted"` and an `error` (for example `STALE_HEAD` with
`expectedHead`/`currentHead`), and nothing is posted for them. If a later
comment fails to post, that model is reported as `rejected` when GitHub refused
it (nothing was posted) or `unknown` when it may have posted. Check the PR for an
`unknown` model before you request it again; it is never retried for you. Every
model after it is `not_posted`, and the reviews already posted are still
returned. The operation receipt then follows each posted comment separately,
even when only one was posted. Each `reviews` entry gains the `taskId` and
`taskState` of the task that picked it up. The lifecycle artifacts list
`commentIds` (or `commentId` when only one comment was posted) and `taskIds`. The operation completes once every
posted review has finished. It fails with `REVIEW_FAILED` only when all of
them failed, and it becomes `unknown` if a review is never picked up.
Account-level limits, such as a model the provider account cannot run, show up
as that model's failed review rather than as a rejection at call time.

The state-changing `merge_pull_request`, `update_pull_request_branch`,
`resolve_merge_conflicts`, `start_ultrafix`, `stop_ultrafix`,
`set_pull_request_model`, `close_pull_request`, `approve_pull_request_workflow_runs` and `revert_pull_request_commit` tools still require
`expectedHead`. The pin
prevents them from acting on unseen code; for `start_ultrafix` and
`stop_ultrafix`, a moved head may contain a fix the loop should still see.

`set_pull_request_model` routes the PR to exactly one enabled model by
converging the managed `llm-*` labels the repository already defines:

```json
{ "repository": "acme/web", "pullRequest": 42,
  "expectedHead": "6f1c0a1d1e2f3a4b5c6d7e8f90a1b2c3d4e5f607",
  "model": "claude-opus-5",
  "idempotencyKey": "pr-42-route-opus-1" }
```

It never creates a label: an undefined one fails with `MODEL_LABEL_MISSING`, and
a label list too long to read completely fails with
`MODEL_LABEL_LOOKUP_INCOMPLETE` rather than claiming the label is absent.

`update_pull_request_labels` adds and removes plain labels on an open PR, for
example the instance trigger label (`get_ai_primary_tag`) that hands the PR to
ProPR. Like `comment_on_pull_request` it makes `expectedHead` optional and
reports `resolvedHead`. Only labels the repository already defines are added
(`LABEL_MISSING` otherwise); a label already present is not added again and one
already absent is not removed. Managed labels are refused with `MANAGED_LABEL`:
`llm-*` belongs to `set_pull_request_model` and the ultrafix circuit-breaker
label to `start_ultrafix` and `stop_ultrafix`.

```json
{ "repository": "acme/web", "pullRequest": 42,
  "add": ["AI"], "remove": ["needs-triage"],
  "idempotencyKey": "pr-42-hand-to-propr-1" }
```

`close_pull_request` closes an open PR without merging, for a submission that
should not proceed at all: a duplicate, out of scope, invalid or harmful. The
reason is posted as a comment before the close, so the submitter sees why. It
requires `expectedHead`, so only the revision the caller examined is closed, and
refuses merged or already closed PRs. The branch is kept and the PR can be
reopened in GitHub. When the submitter could fix the PR, use
`comment_on_pull_request` instead.

```json
{ "repository": "acme/web", "pullRequest": 57,
  "expectedHead": "6f1c0a1d1e2f3a4b5c6d7e8f90a1b2c3d4e5f607",
  "reason": "Duplicate of #56, which carries the more complete description.",
  "idempotencyKey": "pr-57-close-duplicate-1" }
```

`approve_pull_request_workflow_runs` approves the GitHub Actions runs of an
open PR that wait for a maintainer, which is how CI starts for a fork or a
first-time contributor. The runs execute the PR's code on the repository's
runners, so approve only after reading the whole diff. It requires
`expectedHead` and approves only the runs waiting on that head; runs on other
heads and runs that already started are left alone. A PR that changes workflow
or action definitions under `.github/workflows` or `.github/actions` is refused
with `CI_CONFIGURATION_CHANGED` (the paths are in `details`), because that is
what the maintainer gate exists for: approve those in GitHub. The receipt lists
the runs approved; an empty list means nothing was waiting. GitHub refusing the
approval for lack of Actions write access fails with `ACTIONS_WRITE_REQUIRED`.

```json
{ "repository": "acme/web", "pullRequest": 58,
  "expectedHead": "9a8b7c6d5e4f30211203f4e5d6c7b8a9908f7e6d",
  "idempotencyKey": "pr-58-approve-ci-1" }
```
Concurrent routings of one pull request are serialized; a routing that loses
that serialization to another before writing fails with
`MODEL_LABEL_LEASE_LOST` instead of adding a second label. Read the pull
request labels again before retrying.

`stop_ultrafix` clears the ultrafix circuit breaker by removing the `ultrafix`
label, so the loop starts no further cycle. It is listed under execute scope,
additionally requires review scope, and requires
`expectedHead` plus `idempotencyKey`. Its receipt reports `wasActive` and
`circuitBreaker: "cleared"` and says plainly that a cycle already running may
still finish — inspect the pull request to confirm.

`start_ultrafix` is its counterpart: it re-arms the loop on an open pull request
without anyone typing `/ultrafix` in GitHub. It takes the same `repository`,
`pullRequest`, required `expectedHead` and `idempotencyKey`, plus optional
`ultrafixGoal` and `ultrafixMaxCycles` that default to the instance
`ultrafix_rating_goal` and `ultrafix_max_cycles`. A moved head fails with
`STALE_HEAD` before anything is posted. The tool posts the same `/ultrafix`
command a hand-typed comment does, so the normal intake re-adds the `ultrafix`
label and starts the loop exactly as it would from GitHub. It is listed under
execute scope and additionally requires review scope.

```json
{ "repository": "acme/web", "pullRequest": 42,
  "expectedHead": "6f1c0a1d1e2f3a4b5c6d7e8f90a1b2c3d4e5f607",
  "idempotencyKey": "pr-42-ultrafix-restart-1" }
```

The receipt reports the resolved `goal` and `maxCycles`, the posted
`commentId`, `wasActive` (whether the label was already present) and
`circuitBreaker: "requested"`. Follow it with `get_operation`; its lifecycle and
progress are the same as `run_ultrafix`, and `stop_ultrafix` marks it as
stopping.

`update_pull_request_branch` only covers a branch that merges cleanly: it calls
GitHub's update-branch endpoint, which GitHub rejects with `GITHUB_REJECTED`
("merge conflict") when the branch conflicts with its base. For that case use
`resolve_merge_conflicts`, the MCP equivalent of typing `/merge` on the pull
request. It takes `repository`, `pullRequest`, required `expectedHead` and
`idempotencyKey`; a moved head fails with `STALE_HEAD` before anything is
posted. The tool posts the same `/merge` command a hand-typed comment does, so
the normal intake merges the base branch into the PR branch and lets an agent
resolve the conflicts. Like `/merge`, it only runs on pull requests that carry
a ProPR processing label; without one the call fails with
`PULL_REQUEST_NOT_MANAGED` and nothing is posted. It is listed under execute
scope and never merges the pull request itself.

```json
{ "repository": "acme/web", "pullRequest": 42,
  "expectedHead": "6f1c0a1d1e2f3a4b5c6d7e8f90a1b2c3d4e5f607",
  "idempotencyKey": "pr-42-resolve-conflicts-1" }
```

The receipt reports the posted `commentId`, `resolvedHead` and `baseBranch`.
Follow it with `get_operation`: it is `running` once the merge task picks up
the comment, then `completed` or `failed` with that task, and `unknown` with
`COMMAND_NOT_PICKED_UP` if no worker picks it up.
Pickup requires a merge-conflict task that explicitly records this command's
`commentId`; an unrelated follow-up that merely reads the comment as context
does not count. Retry the same request with the same `idempotencyKey` and
arguments to retrieve its receipt without posting another `/merge` comment.

**Record a scope decision.** `record_scope_decision` is the MCP equivalent of
typing `/scope <decision>` on the pull request. It takes `repository`,
`pullRequest`, `decision` (the decision text; several lines are fine),
`idempotencyKey` and optional `expectedHead`, and needs execute and review
scope. An empty or whitespace-only decision fails with `INVALID_INPUT` and a
moved `expectedHead` with `STALE_HEAD`, both before anything is posted. The tool
posts the same `/scope` command a hand-typed comment does, with the decision
verbatim on the lines below the command and no receipt marker, so the existing
intake records and acknowledges it, and reviews and fix runs read it exactly as
one typed by hand. No agent run starts.

```json
{ "repository": "acme/web", "pullRequest": 42,
  "decision": "The retry cap moves to a separate PR.",
  "idempotencyKey": "pr-42-scope-retry-cap" }
```

The receipt reports `commentId`, `url`, `resolvedHead`/`headSource` and the
recorded `decision`. `get_operation` reports `completed` once ProPR's
acknowledgement is posted (`targetState.acknowledgementCommentId`), `failed`
with `SCOPE_DECISION_REFUSED` and the reason when the intake refused the command
(for example the follow-up assignment gate refused its author), and `unknown`
with `COMMAND_NOT_PICKED_UP` when nothing answered within the pickup window.
Editing the comment on GitHub withdraws the decision; recording a changed one
takes a new call. `get_pull_request_discussion` marks every `/scope` comment
with `scopeDecision`: `true` while ProPR's acknowledgement still binds its body
(a decision in force), `false` when it was never acknowledged or an edit unbound
it, and `null` when more comments followed it than one read covers and none of
those read acknowledged it, so its state is unknown. Other comments have no
`scopeDecision` field.

**Validate findings before a fix.** `validate_review_findings` is the MCP
equivalent of `/validate [F# ...]`. It takes `repository`, `pullRequest`,
`idempotencyKey`, optional `findings` (F# ids; S# ids are accepted but never
validated, as with `/validate`) and optional `expectedHead`, with the head
handling and receipt shape of `fix_review_findings`. It requires execute and
review scope, like `record_scope_decision`. Omitting `findings` posts a
bare `/validate`, which validates every open merge blocker. Named ids are checked
against the ProPR reviews on the pull request first: one that is not offered
fails with `FINDINGS_UNAVAILABLE` and a per-id `reason` of `not_in_review`,
`consumed` or `expired` in `details.unavailable`, and naming only suggestions
fails with `INVALID_INPUT`; nothing is posted in either case. When the last
seven days of conversation hold more comments than one read covers and a named
id was not found among them, the call fails with `FINDINGS_LOOKUP_INCOMPLETE`
(409) instead, listing them in `details.unresolvedIds`. The receipt
reports `findingIds` (null for the default selection) and
`ignoredSuggestionIds`. `get_operation` follows the validation task to its
terminal state and then returns `result.validation`: `findingIds`, one
`verdicts` entry per finding (`findingId`, `reviewCommentId`, `verdict` of
`confirmed`, `not_reproduced`, `not_testable` or null when the run gave none,
and the `evidence` line the validation comment reports), the comment's
`commentUrl` and a `summary`. A `not_reproduced` finding is declined, exactly as
by hand.

**5. Follow a one-off task.** After `create_task`, keep both the returned
`operationId` and `submissionId`. The submission view explains the handoff from
GitHub issue creation to worker execution:

```json
{ "repository": "acme/web", "submissionId": "9ab36d7e-11c5-4f83-8dd4-986f9a2237c1" }
```

`get_task_submission.progress.stage` advances through `submitted`,
`issue_created`, `queued`, `running` and a terminal `completed`, `failed` or
`cancelled` stage. Its progress includes the issue, associated task, pull
request and a concise next action. Follow the mutation itself with
`get_operation`; only its terminal lifecycle proves the launch receipt's
backend outcome.

**6. Look at the result.** Preview evidence is discovered from one exact task
or pull request:

```json
{ "repository": "acme/web", "pullRequest": 42 }
```

Call `list_visual_previews`, then pass an image result's `previewId` to
`get_visual_preview` with an optional `maxDimension` and `format`. The latter
returns bounded image content plus dimensions and byte counts. Video previews
are metadata-only in MCP and should be opened on the linked GitHub pull request.
An empty list with `previewsEnabled: false` means preview publication is not
enabled for that repository, not that an image fetch failed. When the managed
original of a published preview has expired, fetch the image embedded in the
preview comment with `get_comment_attachment` instead.

**7. Ask ProPR about itself.** Use `search_docs` for product behavior and
operator procedures, then pass the stable result `path` and optional `section`
to `get_doc`. Use `list_docs` to browse pages; this guide is `mcp/guide`.

```json
{ "query": "ultrafix progress", "limit": 5 }
```

For configuration reachability, `find_setting` answers where a setting lives,
whether MCP can read or change it, required permissions/scopes, and whether a
restart is needed:

```json
{ "query": "bot whitelist" }
```

**8. Read the MCP log.** Every one of the calls above left exactly one row in
the durable MCP access log, including the denials. An administrator with the
`instance.manage_settings` instance permission reads them:

```sh
# Authenticated as an administrator, with the same session the web UI uses.
curl -s "$API/api/admin/mcp/logs?clientId=$CLIENT&limit=50"
curl -s "$API/api/admin/mcp/logs?outcome=denied&since=2026-09-24T00:00:00Z"
curl -s "$API/api/admin/mcp/logs/stats"
```

Rows are newest-first and filterable by `ownerId`, `clientId`, `repository`,
`name`, `kind` (`tool`, `resource`, `prompt`, `auth`), `outcome` (`success`,
`denied`, `error`), `since` and `until`, with `page`/`limit` up to 200. Each row
carries the surface and name, the grant and client identity, the repository,
scope, `readOnly`, status, outcome, error code, duration, result size and the
durable `operationId` of a mutation. It carries no tool arguments, message
bodies or result payloads. `/logs/stats` summarizes a window of at most the
30-day retention period into outcome counts, top tools, clients, repositories
and error codes, and p50/p95 durations. The connected-apps page at `/mcp/apps`
shows the same activity per app as a last-used time and a 24-hour request count.

## Resources, prompts, text and voice

Resource URIs use `propr://instances/{instance_id}/`: `connection`,
`repositories`, `models`, `notifications`, `notifications/{id}`, `activity`,
`activity/recent`, `plans/{id}`,
`goals/{id}`, `tasks/{id}`, `changes/{task_id}`, `repositories/{owner}/{repo}`,
`repositories/{owner}/{repo}/pulls`,
`repositories/{owner}/{repo}/pulls/{number}`, `submissions/{id}`,
`repositories/{owner}/{repo}/previews/{previewId}`, `docs/{path}`,
`artifacts/{id}` and `{plans|goals}/{parent_id}/attachments/{id}`. `activity` and `activity/recent`
read `get_current_activity` and `get_recent_activity` with their defaults.
Reads invoke the same tool guards. Links never confer access. Tools provide
the same essential data without relying on a host's resource UI.

Prompts are `plan_change`, `implement_plan`, `start_goal`, `check_progress`,
`review_and_improve_pr`, `diagnose_failure`, `prepare_handoff` and
`operator_briefing`, which walks the read-only digest → drill-in flow above.
Retrieval only
returns instructions, never mutates product state. Natural-language content
and repository data are not authorization.

Examples for text or a host's supported voice interface:

* “Find my reliability plan in acme/web-app and tell me what is still running.”
* “Draft a plan to improve retry handling. Let me review it before publishing.”
* “Publish that exact revision, then implement issues 31 and 32 with this model.”
* “Start a direct goal to investigate flaky tests; pause it after the first findings.”
* “Review PR 44, fix the findings, then show me the current checks before merging.”

Hosts differ in voice/MCP availability. This server does not claim that every
host or voice mode supports MCP. Durable IDs and concise summaries make
continuation possible without process/session conversation memory.

## The propr skill over MCP (Skills extension)

The server also serves the bundled `propr` operator skill, the same files
`propr skill install` copies into a local agent, through the MCP Skills
extension ([SEP-2640](https://modelcontextprotocol.io/extensions/skills/overview),
extension identifier `io.modelcontextprotocol/skills`). A connector-only user
gets the skill from the connection itself, without installing the CLI.

* **Declaration.** The initialize result declares
  `capabilities.extensions["io.modelcontextprotocol/skills"]` (an empty object)
  together with the `resources` capability. `directoryRead` is not declared:
  `resources/directory/read` is not implemented.
* **Discovery.** `skills/list` returns one entry, `skill://propr/SKILL.md`, with
  the SKILL.md frontmatter verbatim and a complete manifest of the skill's files
  (SKILL.md and supporting files such as `agents/openai.yaml`), each with its
  URI, `sha256:` digest and size in bytes. `skills/get` returns the same entry
  for that URI and error -32602 for any other.
* **Reading.** `resources/read` serves every manifest file at its
  `skill://propr/...` URI, byte-identical to the file the entry describes, so a
  client's digest check passes. An unknown `skill://` URI returns -32602.
  Each read is recorded in the MCP access log as a resource read named skill.
* **Pointer.** The server instructions name `skill://propr/SKILL.md`, so a
  model can ask its host to confirm it with `skills/get` even when the host
  does not list skills on its own.
* **Access.** Every authenticated grant sees the skill. Listing and reading it
  needs no scope: it contains instructions only, no instance data, and does not
  vary by grant or instance.
* **Unchanged surface.** `resources/list`, `tools/list` and `prompts/list` are
  unchanged: the skill is not listed as an ordinary resource. The only visible
  addition for a client that does not know the extension is the `skill://`
  entry in `resources/templates/list`, which the SDK registers so that
  `resources/read` can serve the files.

The served files come from `packages/cli/skill/propr`, the single source of
truth. The API build copies that directory to
`dist/packages/api/mcp/skill/propr`, the app image ships that copy, and the
image smoke check compares it with the checkout by SHA-256.

**Which clients load it.** Only a host that implements the Skills extension
lists and loads the skill: it has to send `skills/list` or `skills/get`, read
the files with `resources/read`, verify their digests and frontmatter, and ask
the user before activating the skill. Host support is still uneven and partly
self-reported. ProPR's implementation is exercised in CI against the official
TypeScript SDK's host helper (`SkillsClient` from
`@modelcontextprotocol/client/ext/skills`) and the official SEP-2640 server
conformance scenarios, not against a chat host. A client
that does not support the extension ignores the declaration and sees the
server exactly as before; for those clients, `propr skill install` remains the
way to give an agent the skill.

## Verification, rollout and rollback

Run `npm run test:mcp` for local OAuth, both SDK eras, signed delegation,
operation, activity digest, goal/task depth, pull request surface and access log
tests, including the end-to-end operator-surface regression in
`packages/api/test/mcpOperatorSurface.test.ts`, which drives one session from
`get_current_activity` through the goal, task and pull request behind it to the
access rows it leaves. The combined observable-surface regression in
`packages/api/test/mcpObservableSurface.test.ts` follows a one-off task and
ultrafix receipt through completion, exercises overview, merge/publication
failures, docs, settings and previews, and checks documented tool names against
the admin catalog. `npm run test:mcp:browser` additionally needs Playwright and
Chromium (`CHROMIUM_PATH`, default `/usr/bin/chromium`). Set
`MCP_CAPTURE_PREVIEWS=true` only when capturing changed UI evidence.

Recorded local results (2026-09-10):

| Check | Result |
| --- | --- |
| `npm run test:mcp` | 11 tests passed, zero failures/skips |
| `MCP_CAPTURE_PREVIEWS=true npm run test:mcp:browser` | 1 passed; Chromium desktop and 390px mobile consent/revocation |
| First targeted backend regression batch | 9 files, 85 tests passed |
| Shared-handler regression batch | 7 files, 61 tests passed (some overlap with the first batch) |
| `npm run typecheck`, `npm run typecheck -w @propr/api`, `npm run build` | Passed |
| ESLint on MCP, its tests and affected API/shared handlers | Zero errors; 11 complexity/parameter-count/nesting warnings |

The first regression batch covered authentication/token refresh, redirects,
Connect, goals, notifications, rate limits, instance/route authorization and
planner background lifecycle. The second covered token refresh, goals, task
cancellation, planner operation guards, implementation triggers and revert
guards. Run selected files through `node scripts/run-test-suite.mjs <files>`
for isolated databases and the repository's standard test environment.

The local integration fixtures exercise both official SDK clients and the
real SQLite migrations, draft creation/update/publication, implementation
label orchestration and queueing, followup, review/fix/ultrafix and guarded
merge, goal lifecycle, TODOs, notifications, settings and attachment upload/read.
GitHub, queue transport and agent capability boundaries are fixtures;
task-history transitions at the worker boundary are simulated. Concurrent
implementation requests are asserted to enqueue once. Existing backend
regression suites also exercise the shared handlers and authorization.
This is not a verified live end-to-end agent implementation/review/merge, live
GitHub OAuth, Connect tunnel, or hosted-client voice session. See the checklist
for remaining cross-repository and operator acceptance work.

Back up SQLite and the encryption key before enabling. The migrations add
`mcp_records`, `mcp_operations`, `mcp_access_log`, and a revision
counter/trigger on task drafts. Access rows are pruned to a 30-day window and a
200,000-row ceiling by an opportunistic sweep, so the table stays bounded
without a background timer; anything older is answered from backups.
Disabling `MCP_ENABLED` and restarting removes MCP/OAuth routes while preserving
grants for a later rollback. Revoke grants first when access must not resume.
Do not delete receipt rows while clients may retry: they are deduplication
evidence. Full migration rollback removes MCP storage and the trigger; export
needed audit/receipt evidence before that destructive operator action.
Issue execution claims live in `mcp_records` and prevent a new idempotency key
from launching an already requested issue again. Following an uncertain
partial publication/implementation, an operator must reconcile the receipt,
GitHub markers, issue labels and queue state before explicitly recovering it.
No deployment, auto-merge activation or production migration was performed.

### Scoped GitHub token preflight

With execute scope and instance runtime-management permission, call
`check_scoped_agent_token` with an enabled `repository`. The backend mints the same
GitHub agent grant as a launch, verifies repository read access and dry-run push
denial, and revokes the diagnostic credential. A separately known private
repository outside the grant is checked when available; the result says
`not_applicable` if there is no real negative control. The report contains the
scope and statuses, never the token, and creates no task, branch, or push.
`implement_plan` runs this preflight before dispatch; a failure refuses the
start with `PLAN_AGENT_TOKEN_PREFLIGHT_FAILED` and cannot be bypassed with
`acknowledgePreflight`. The CLI equivalent is `propr check --repo owner/name --json`.

### Multiple monitored branches of one repository

Repository configuration entries use the repository name and the exact, case-sensitive base branch. Create a second entry with `create_repository_configuration` and its own `baseBranch`. To get, update or remove an entry, pass `selectBranch`; `baseBranch` on update changes the selected entry’s branch. Use `:default` to select an entry without an explicit base branch. The CLI equivalents are `propr repo add owner/repo -b release`, `propr repo toggle owner/repo -b release --disable`, and `propr repo remove owner/repo -b release`. Repository-wide settings still apply to every branch.
