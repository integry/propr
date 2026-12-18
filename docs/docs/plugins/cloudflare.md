---
sidebar_label: "Cloudflare"
title: "Cloudflare plugin"
description: "Deploy a pull request as a Cloudflare Pages or Workers preview from a /deploy comment, through Cloudflare's API MCP server: setup, the API token permissions to grant, the preview workflow and its limits, rollbacks and a smoke test."
---
# Cloudflare

The **Cloudflare** plugin (`cloudflare`) deploys a pull request to Cloudflare
when someone comments `/deploy` (or `/deploy-cloudflare`) on it. ProPR queues
one follow-up task; the agent deploys the pull request's branch as a
**preview** with Cloudflare's API MCP server and replies on the pull request
with the URL and how to roll back. The plugin is declarative: it has no
handlers. The agent performs the deploy, so the same write-authorization rules
apply as to any write server.

- **Read server** `cloudflare`: Cloudflare's API MCP server,
  `https://mcp.cloudflare.com/mcp`, with a **read-only API token**, applied
  automatically. It offers only `docs`, `search` and `whoami`: it searches
  Cloudflare's documentation and API specification and cannot call other
  endpoints, so it stays read-only whatever token it is given. `execute`,
  which calls any endpoint, is offered by the write server only.
- **Write server** `cloudflare-write`: the same server with a **deploy API
  token**. Not applied automatically by default. The `/deploy` command
  attaches it only when write access is authorized for that run. The agent makes every API call of
  the deploy through it, the reads included.
- **Skill** `cloudflare-deploy`: detect a Pages project or a Worker and the
  framework, request a preview of the existing project, and report the URL
  and how to roll back.
- **Commands** `/deploy` (shared with other deployment plugins) and
  `/deploy-cloudflare`, on pull requests.
- **Automation template** "Deploy preview when review reaches the goal
  (Cloudflare)": a dry-run report, offered while the plugin is enabled. It
  lists pull requests whose review reached the goal; it does not check for an
  existing preview, because the read server cannot read deployments.

## How a preview is made

| Project | What `/deploy` does |
| --- | --- |
| Pages project connected to Git | Reads the project's production branch first; when the pull request's head branch is the production branch, nothing is deployed, because that would be a production deployment. Pages builds a branch name, not a commit, so the agent also checks that the project's connected repository is the pull request's head repository; a pull request from a fork, or a project whose source cannot be read, gets nothing deployed. Otherwise creates a deployment of the pull request's branch (Pages' "create deployment" endpoint with `branch`); Cloudflare builds it as a preview. The agent reads the new deployment's commit and reports it as this pull request's preview only when it is the head commit. |
| Worker with Workers Builds | A push to a non-production branch already builds a Preview: the agent finds the build of exactly the head commit (not another build of the same branch name) and reports its Preview URL. A build of the production branch is never reported as a preview. |
| Direct Upload Pages project, or a Worker deployed with Wrangler only | Nothing is deployed: that needs Wrangler on a build machine. The reply says the project needs a Git connection or Workers Builds. |

This is the workflow the plugin asks the agent to follow. See
[Production](#production) for what the provider actually enforces.

## Write access and who can run it

`/deploy` and `/deploy-cloudflare` need write access. Each runs only when:

1. an administrator switched on **Allow this command to use write access** for
   it under the plugin's **Commands** (off at install), and
2. the commenter has write, maintain or admin permission on the repository.

Otherwise ProPR replies with which of the two is missing and starts nothing.
See [Plugin Commands](../features/pr-commands.md#plugin-commands).

## Production

ProPR instructs both commands to request previews only and decline
`/deploy production`. There is no setting to request production. In the
Git-connected workflow, merging into the configured production branch can
trigger a production build outside the command.

**This is not a production access control.** The write server uses
[Cloudflare's `execute` tool](https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/#available-tools)
with the deploy token. ProPR does not enforce a preview target on each API
call. Cloudflare Pages Edit is not preview-only. If production must be
unreachable, use a dedicated preview project in a separate Cloudflare
account with no production sites and scope the token to that account.
Leave command write access off if you cannot isolate it.

## Permissions to grant

Create two **account API tokens**, each limited to one account and without
Client IP Address Filtering (Cloudflare's MCP server does not support it):

| Connection | Permissions |
| --- | --- |
| Read-only API token | Account Settings Read |
| Deploy API token | Account Settings Read, Cloudflare Pages Edit, Workers Scripts Read, Workers CI Read |

Cloudflare Pages Edit is the narrowest permission that creates a Pages
deployment. The deploy token also needs the Read permissions because the
agent reads the project, its deployments and Workers Builds through the write
server. The read server has no tool that calls an arbitrary endpoint, so its
token needs Account Settings Read only (for `whoami`).

## Setup

1. In Cloudflare, create the two tokens. For preview testing, use the
   isolated account described in [Production](#production).
2. In ProPR, **Plugins → Cloudflare → Install** (no permissions asked).
3. **Connections**: set both tokens.
4. **Settings**: **Account ID**, **Default project per repository** (`owner/repo`
   → Pages project or Worker name; unmapped repositories use the `name` in
   their Wrangler configuration).
5. Optional: limit the plugin to the repositories deployed with Cloudflare.
6. **Enable**, then switch on write access for `/deploy` and
   `/deploy-cloudflare` under **Commands**.

With another deployment plugin enabled (such as [Vercel](./vercel.md)), choose
under **Commands** which plugin plain `/deploy` runs. Without a choice, `/deploy`
replies naming `/deploy-cloudflare` and the other plugin's command;
`/deploy-cloudflare` always runs this plugin.

## Rolling back

- A **preview** never receives production traffic: nothing needs rolling back.
  Delete it from the project's **Deployments** list if you want it gone.
- **Pages production:** **Deployments → … → Rollback to this deployment** on a
  previous production deployment.
- **Worker production:** **Deployments → … → Rollback**, or `wrangler rollback`.

## Sources

- [Cloudflare's own MCP servers](https://developers.cloudflare.com/agents/model-context-protocol/mcp-servers-for-cloudflare/) and the [cloudflare/mcp README](https://github.com/cloudflare/mcp): endpoint, tools (`docs`, `search`, `execute`, `whoami`), API token authentication
- [Create Pages deployment](https://developers.cloudflare.com/api/resources/pages/subresources/projects/subresources/deployments/methods/create/), [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/)
- [API token permissions](https://developers.cloudflare.com/fundamentals/api/reference/permissions/)
- [Pages rollbacks](https://developers.cloudflare.com/pages/configuration/rollbacks/), [Workers rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)

The plugin's README (`packages/plugins/cloudflare/README.md`) has the manual
smoke-test checklist.

## No Netlify plugin

ProPR does not ship a Netlify plugin. The official MCP server's
[direct `deploy-site` tool](https://github.com/netlify/netlify-mcp/blob/4cb0266758ceef6a234a481a0b2980a55b314b39/src/tools/deploy-tools/deploy-site.ts#L17-L34)
returns a command to publish to an existing site and offers no preview target.
[Netlify Agent Runners](https://github.com/netlify/netlify-mcp/blob/4cb0266758ceef6a234a481a0b2980a55b314b39/src/tools/agent-runner-tools/start-run.ts#L20-L35)
can build previews of their own changes, but that is not a direct preview
deploy of the exact pull request head that ProPR selected.
[Netlify Deploy Previews](https://docs.netlify.com/deploy/deploy-types/deploy-previews/)
can still build automatically from a connected Git repository.
