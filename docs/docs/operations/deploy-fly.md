---
sidebar_label: "Deploy to Fly"
title: "Run the control plane on a Fly Machine with propr deploy fly"
description: "propr deploy fly runs the slim control plane and Redis on one small Fly Machine, keeps SQLite and Redis on a volume, sets secrets, enrolls Connect and the GitHub relay, and supports Docker agents with --legacy-docker."
---
# Deploy to Fly

`propr deploy fly` runs the ProPR control plane on **one small Fly Machine**:

- the all-in-one app container (daemon, worker and API in one Node process, with the API serving the Web UI) — see [Slim Control Plane](./configuration-reference.md#slim-control-plane-all-in-one);
- Redis in the **same Machine**, bound to loopback;
- SQLite and the Redis append-only file on a Fly **volume**.

The published `propr/app` image from the CLI's launcher manifest is deployed as it is. Remote agent runtimes run without a Docker daemon on the control-plane Machine.

Agents run on Sprites by default. Select `--agent-runtime fly-machines` for a separate Fly agent app, or `--legacy-docker` to run Docker agents on the control-plane Machine. Set `PROPR_ADMIN_USERS` to at least one administrator’s GitHub login in the stack `.env` or shell environment. See [Run ProPR on Fly](../tutorials/setup-fly.md#deploy-the-machine) for runtime credentials and repository setup.

```bash
propr deploy fly --app my-propr \
  --tunnel-token <connector-token> --tunnel-url https://t-<id>.propr.dev
```

The API is then at `https://my-propr.fly.dev`, and you sign in from the hosted UI at `https://app.propr.dev` through ProPR Connect (see [Browser sign-in](#browser-sign-in)). Run `propr remote https://my-propr.fly.dev` to point the CLI at it.

On a fresh volume, add and enable an agent in **Settings → Agents** before labeling an issue. For headless Claude, [install its settings after deployment](../tutorials/setup-fly.md#install-headless-claude-credentials) so the file lands on the mounted volume.

## Browser sign-in

The deployed API needs a way to sign browsers in, and the command stops before creating anything on Fly, `--dry-run` included, when it has none:

| Sign-in | What the deploy needs |
| --- | --- |
| ProPR Connect, from `https://app.propr.dev` | `--tunnel-token` and `--tunnel-url` (see [GitHub relay and Connect](#github-relay-and-connect)). The command enrolls the relay token Connect needs. |
| GitHub device sign-in, on `https://<app>.fly.dev` | A relay token: the one the command enrolls when you are logged in with `propr login`, or `PROPR_GH_RELAY_TOKEN` in the stack `.env`. No tunnel and no OAuth App. Browsers sign in at the app's own URL with a code from GitHub (see [Device sign-in](./github-auth.md#device-sign-in)). A relay other than the hosted one also needs `PROPR_GH_DEVICE_CLIENT_ID`. |
| GitHub OAuth, on `https://<app>.fly.dev` | `GH_OAUTH_CLIENT_ID` and `GH_OAUTH_CLIENT_SECRET` in the stack `.env`, from a GitHub App or OAuth App whose callback URL is `https://<app>.fly.dev/api/auth/github/callback`. The deploy sets that callback itself and prints it. |
| None (read-only demo) | `PROPR_DEMO_MODE=true` in the stack `.env`. A later deploy that selects Connect or GitHub sign-in sets `PROPR_DEMO_MODE=false`, so the retained Fly secret cannot keep the API in demo mode. |

A relay-only deploy (no tunnel flags, no OAuth client, not a demo) uses device sign-in, and the command pins `PROPR_GH_RELAY_URL` next to an existing relay token so the API finds it. An OAuth client in the stack `.env` takes precedence over device sign-in. Device sign-in checks users against `GH_INSTALLATION_ID`, so a stack whose own GitHub App (`GH_APP_ID`) keeps GitHub API calls next to a relay token is refused: pass `--relay` to hand API calls to the relay App, use the tunnel flags, or add the own App's OAuth client. Fly secret values cannot be read back, so an OAuth client left on the app by an earlier deploy does not count; keep it in the stack `.env`. The summary prints a `Sign-in:` line with the method the deploy chose.

```bash
# Device sign-in on https://my-propr.fly.dev: logged in with `propr login`, no tunnel flags
propr deploy fly --app my-propr
# GitHub OAuth instead: the same command with GH_OAUTH_CLIENT_ID and GH_OAUTH_CLIENT_SECRET in the stack .env
```

## How it reaches Fly

| Fly access | What the command does |
| --- | --- |
| `flyctl` (or `fly`) on `PATH` | Uses your `fly auth login` session. Writes `fly.toml` and `propr-machine.json` to `--out` (default `./propr-fly`), creates the app and volume, stages secrets with `fly secrets import --stage` (values go over stdin, never argv), then runs `fly deploy --image <manifest image> --ha=false` from the `--out` directory. `fly.toml` points at `propr-machine.json` by absolute path, because flyctl resolves `machine_config` against its working directory rather than the config file. |
| No flyctl | Uses the Machines API (`https://api.machines.dev/v1`) with `--token` or `FLY_API_TOKEN`, for example from `fly tokens create org`. It creates the app, allocates a shared IPv4 and an IPv6, creates the volume, sets secrets, then creates the Machine, or updates it in place on a later run, and waits until it starts. |

Use `--backend flyctl` or `--backend api` to choose explicitly. Before creating anything, a `--volume-size` over 5 GB is checked against the plan of the org that owns the app: an existing app's own org, or `--org` for a new app. The command reads the plan from Fly's GraphQL API (`organization.paidPlan`) with the same token or `fly auth` session. When the org is on the Free plan, the command stops with a message that the Free plan caps volumes at 5 GB (see [Fly Free plan](#fly-free-plan)). If the plan cannot be read, the deploy goes on and logs that. Every step can be rerun: an existing app, volume or Machine is reused and updated. A reused volume smaller than `--volume-size` is extended to that size before any secret is set, and the deploy stops if Fly does not then report the new size. With the Machines API the command refuses to run when two control-plane Machines exist, because one SQLite volume supports exactly one.

`--dry-run` writes `fly.toml` and `propr-machine.json`, prints the secret **names** it would set and the summary, and contacts nothing. With `--legacy-docker` the summary includes the persistent root filesystem size and its cost while stopped. A dry run does not read the org's plan; with a volume over 5 GB it prints a note that a real run will check it. It stops on the same configuration errors as a real run, such as missing [browser sign-in](#browser-sign-in).

## Machine layout

| Container | Image | Role |
| --- | --- | --- |
| `redis` | `redis:7-alpine` (manifest) | `--bind 127.0.0.1`, AOF and RDB in `/usr/src/app/data/redis`, `noeviction` so BullMQ keys are never evicted |
| `app` | `propr/app:<version>` (manifest) | `node dist/src/allInOne.js`, listening on `0.0.0.0:4000`; starts after Redis is healthy; health check `GET /health` |
| `tunnel` | `cloudflare/cloudflared` (manifest) | Only with Connect enrolled (see below) |
| `docker` | `docker:27-dind` | Only with `--legacy-docker` |

The volume (`propr_data`, 1 GB, encrypted) is mounted at `/usr/src/app/data`, the same path the local stack uses, and `DB_FILENAME=/usr/src/app/data/propr.sqlite`. The app container gets `PROPR_CONTAINERIZED=1`, `NODE_ENV=production`, `REDIS_HOST=127.0.0.1`, `PROPR_AGENT_RUNTIME`, and `API_PUBLIC_URL`, `FRONTEND_URL` and `GH_OAUTH_CALLBACK_URL` set to the public URL. `PROPR_TRUSTED_PROXY_PEERS=172.16.0.0/12` trusts the Fly proxy's forwarded client address and HTTPS scheme. `PROPR_INTERNAL_API_URL=http://127.0.0.1:4000` points the worker's internal API calls (ProPR MCP grants, the Sprites MCP forward) at the API in the same container.

**ProPR MCP is on by default** with GitHub sign-in: the app container gets `MCP_ENABLED=true`, `MCP_PUBLIC_ORIGIN=https://<app>.fly.dev` and `MCP_INSTANCE_ID=propr-fly-<app>`, and the deploy generates `MCP_ENCRYPTION_KEY` (below). Automations and agents with the `propr_mcp` capability need it; a fresh instance's Settings toggle starts off. MCP clients still sign in with GitHub through OAuth. Sprites runs reach it over the public URL, or over the SSH reverse forward with `PROPR_SPRITES_MCP_TRANSPORT=forward` (see [ProPR MCP from Sprites](../architecture/agent-runtime.md#propr-mcp-from-sprites)). The forward changes only how agent runs connect: MCP remains enabled at `https://<app>.fly.dev/api/mcp` for OAuth clients either way. To stop serving it publicly, set `MCP_ENABLED=false`. Any `MCP_ENABLED`, `MCP_PUBLIC_ORIGIN` or `MCP_INSTANCE_ID` in the stack `.env` leaves MCP to that configuration, so `MCP_ENABLED=false` turns it off. Demo mode and the Connect tunnel get none of these defaults: the API enables MCP through Connect by itself.

These values are plain Machine env. Everything secret is a Fly **app secret** and never appears in `fly.toml`, `propr-machine.json` or the output.

In a multi-container Machine, Fly passes app secrets only to the containers that list them by name. So the `app` container lists every secret the app has after the deploy, including ones an earlier deploy left (the command reads the app's secret names first), and the `tunnel` container lists `TUNNEL_TOKEN`. `propr-machine.json` contains these names, never the values.

## Secrets

| Secret | Source |
| --- | --- |
| Stack `.env` entries | `<stack root>/.env` when present, or `--env-file <path>`. Skipped: empty values, host paths (`HOST_*`), and every key the deploy sets itself (ports, Redis, database path, URLs, `NODE_ENV`, `PROPR_INDEXING`, the agent runtime and, with `--legacy-docker`, the clone, worktree and egress paths under `/usr/src/app/data/propr-shared`). Turn this off with `--no-env-file`. |
| `SESSION_SECRET` | Generated only when the app does not have one yet, so a redeploy does not sign everyone out. A `SESSION_SECRET` in the `.env` is uploaded as is. |
| `SYSTEM_TASK_SECRET` | Generated the same way (32 random bytes, kept on redeploy). It signs system tasks such as reverts and the worker's requests for run-scoped ProPR MCP grants; without it every automation and agent run that needs ProPR MCP is refused. A `SYSTEM_TASK_SECRET` in the `.env` or the environment is uploaded as is, the `.env` one first. |
| `MCP_ENCRYPTION_KEY` | Generated the same way (32 random bytes, base64) when the deploy turns ProPR MCP on. A key in the `.env` is uploaded as is. |
| `PROPR_GH_PRIVATE_KEY_B64` | The GitHub App key from `--github-app-key` or `HOST_GH_PRIVATE_KEY`, base64; a `PROPR_GH_PRIVATE_KEY_B64` already in the `.env` is uploaded as is. The Machine writes it to `/etc/propr/github-app.pem` (mode 0400) and sets `GH_PRIVATE_KEY_PATH`. A redeploy without a key keeps the earlier one wired in the same way. |
| `GH_AUTH_MODE`, `PROPR_GH_RELAY_URL`, `PROPR_GH_RELAY_TOKEN`, `GH_INSTALLATION_ID` | The GitHub relay enrollment (below). |
| `GITHUB_EVENT_INTAKE_MODE` | Written on every run, see [GitHub event intake](#github-event-intake). |
| `SPRITES_TOKEN` | `--sprites-token` or `SPRITES_TOKEN`. Without it agent runs on Sprites fail, and the command says so. |
| `PROPR_FLY_API_TOKEN` | `--agent-fly-token`, for the Fly Machines agent runtime. The deploy token is never reused for agents. |
| `PROPR_UI_TUNNEL_TOKEN`, `TUNNEL_TOKEN` | `--tunnel-token`. A tunnel token in the stack `.env` is **not** copied: two connectors on one tunnel would split traffic, so moving the tunnel to Fly is explicit. |

## GitHub relay and Connect

**GitHub relay.** When the stack brings neither its own GitHub App (`GH_APP_ID` plus a key) nor a relay token, and you are logged in with `propr login`, the command enrolls a new relay token labelled `fly:<app>@<host>`, just as `propr relay enroll` does. A read-only demo (`PROPR_DEMO_MODE=true`) without the tunnel flags is not enrolled, since it has no GitHub access. Connect sign-in (below) also needs a relay token, even with your own GitHub App: with the tunnel flags and no relay token, the command enrolls one. If it cannot enroll (not logged in, or `--no-relay`), it stops before creating anything on Fly. Your own GitHub App keeps GitHub API calls (`GH_AUTH_MODE=app`), with or without the tunnel flags and even next to a relay token, unless the `.env` sets `GH_AUTH_MODE` itself. The App's `GH_INSTALLATION_ID` must then be in the `.env`, or the command stops before creating anything. Relay credentials without an own App set `GH_AUTH_MODE=relay`. The deploy writes the mode on every run because Fly secrets are only added or replaced, never removed: a mode, relay token or installation id from an earlier deploy stays on the app, and an earlier `GH_AUTH_MODE` would otherwise outrank this run's credentials. A run without any GitHub credentials leaves the earlier ones in place. Fly cannot read back that earlier `GH_AUTH_MODE`, so when the app holds both a relay token and an own App, the run sets polling, which works with either mode, unless the `.env` sets `GH_AUTH_MODE`. The event intake an earlier deploy set cannot be read back either, and a demo deploy's intake may not start once demo mode is off, so it is not kept. `--relay` always enrolls and switches GitHub API calls to the relay, and `--no-relay` never enrolls. The installation id must belong to the shared ProPR App: an own App's `GH_INSTALLATION_ID` is never reused, so the id is discovered when you have exactly one; otherwise pass `--installation <id>`.

### GitHub event intake

Left unset, `GITHUB_EVENT_INTAKE_MODE` means `routing_websocket`, and without a relay token that mode stops the daemon and with it the whole all-in-one process. So every deploy writes a mode the Machine can run:

| GitHub credentials after the deploy | Intake |
| --- | --- |
| Demo mode (`PROPR_DEMO_MODE=true`) | `direct_webhook`. Nothing is ingested: demo mode makes no GitHub calls and the API turns `POST /webhook` off. |
| Relay auth and a relay token (this run's or an earlier deploy's) | `routing_websocket` |
| Your own GitHub App (`GH_AUTH_MODE=app`, including next to a Connect relay token) | `direct_webhook` when `GH_WEBHOOK_SECRET` is set, otherwise `polling` |

A `GITHUB_EVENT_INTAKE_MODE` in the stack `.env` is kept if the Machine can run it, under the same rules the daemon checks at boot. For example, `routing_websocket` with `--no-relay` and no relay token is refused. A deploy with no GitHub credentials at all, which happens with `--no-relay` and no own App outside demo mode, stops before any secret is set. The deploy log prints a `GitHub event intake:` line.

**ProPR Connect.** To drive the Fly instance from the hosted UI at `https://app.propr.dev`, pass the values that ProPR Connect shows for `propr tunnel setup`:

```bash
propr deploy fly --app my-propr --tunnel-token <connector-token> --tunnel-url https://t-<id>.propr.dev
```

This adds the `cloudflared` container, which reads `TUNNEL_TOKEN` so the token stays off argv, and maps `api` to loopback so Connect's `http://api:4000` ingress reaches the app. It also sets the same env as `propr tunnel setup`: `PROPR_INSTANCE_ID`, `PROPR_UI_PUBLIC_API_URL`, the hosted `FRONTEND_URL`, `PROPR_WEB_AUTH_MODE=connect`, and `loopback` as a trusted proxy peer. Stop the local stack's tunnel first if the same instance was running locally.

## Idle shutdown

[Idle shutdown](./idle-shutdown.md) defaults to 15 minutes. Use `--idle-shutdown [after]` to set a duration from 1m to 24h. The CLI sets `PROPR_IDLE_SHUTDOWN=on`, the restart policy `on-failure`, `min_machines_running = 0` and proxy autostart, and prints the `/wake` URL. When the instance has been idle for that long, the app stops the **whole Machine** through the Machines API. An app exit alone would not stop it: Redis and any other container of the Machine would keep it `started`, unreachable and billed. A request to the UI, API, MCP or webhook URL, or the Connect wake ping, starts the stopped Machine again. A live test woke a stopped Machine to a 200 in about 11 seconds.

Use `--no-idle-shutdown` to keep the Machine running. This sets the restart policy to `always` and `min_machines_running = 1`. Fly proxy autostop stays off in both modes because it is traffic-based and could stop the Machine during an agent run with no HTTP traffic.

The Machine stops itself with an app-scoped deploy token, stored as the `PROPR_FLY_MACHINE_STOP_TOKEN` secret and never copied from the stack `.env`:

- **flyctl backend:** the first idle-shutdown deploy creates it with `fly tokens create deploy --app <app>`. Later deploys keep it.
- **Machines API backend:** the API cannot create tokens, and the `--token` you deploy with may be org-wide, so it is never stored. Create an app-scoped token with `fly tokens create deploy --app <app>` and pass it with `--machine-stop-token`. Without it the deploy stops before it uploads any secret.

If the Machines API does not accept the stop, the app exits 1 instead and the restart policy starts it again, so the Machine stays reachable.

## Legacy mode: Docker in the Machine

`--legacy-docker` keeps the Docker agent runtime by running a Docker daemon in a `docker` container of the same Machine. The app container reaches it at `DOCKER_HOST=tcp://127.0.0.1:2375`, which is loopback only. Clones, worktrees and egress sockets move to `/usr/src/app/data/propr-shared` on the Fly volume. Fly mounts the Machine's volume at the same path in every container, so agent bind mounts resolve inside the daemon. Earlier releases used a `temp_dir` scratch volume mounted into both containers instead. On a live Machine that volume never mounted (`cannot stat /upper/dev/vdb/propr_shared`), so the `docker` container exited on every start. The boot script now stops with an error if the Fly volume is not mounted in the `docker` container, rather than creating the shared directory on that container's own filesystem. Every boot applies two fixes learned on Fly:

1. **ext4 loop mount for overlay2.** Without it, `dockerd` would fall back to the slow `vfs` driver on the Machine's overlay root filesystem. `/var/lib/docker` is an ext4 image (`/var/lib/propr-docker/docker.ext4`, the root filesystem size minus 4 GB for the Machine's own container images), checked with `e2fsck -p` and loop-mounted before `dockerd` starts, so the storage driver is `overlay2`. When the superblock says the filesystem was cleanly unmounted, needs no journal recovery or scheduled check, and already fills the image, the check and resize are skipped and the image is mounted at once. The boot script logs each step as `propr-dockerd-boot: <step> (+<seconds>s, machine uptime <seconds>s)`, so a slow start can be traced to a step or to `dockerd` itself (its `API listen` line follows `starting dockerd`). After a redeploy with a larger `--rootfs-size`, the next boot grows the existing image and its filesystem (`resize2fs`) in place and keeps its contents; it never shrinks it.
2. **Stale PID cleanup.** After an unclean stop, `/var/run/docker*` and `/run/containerd` PID files and sockets make `dockerd` refuse to start. They are removed first.

The app container does not wait for the `docker` container: it starts once Redis is healthy, so the API answers `/health`, `/wake` and the request that woke a stopped Machine while `dockerd` is still starting. Fly's proxy gives up on a waking request after about 45 seconds, and `dockerd` alone took about 34 seconds to listen in a live wake. The worker waits instead: with `PROPR_DOCKER_STARTUP_WAIT_SECONDS=300` (set by the deploy) it polls the Docker API every second before it prepares agent images or takes a task, logs `Waiting for the Docker API before preparing agent images` and then `Docker API is reachable`, and after 5 minutes continues with its usual image recovery.

The image is on the Machine's **persistent root filesystem**, not on the Fly volume. The Machine is created with `rootfs.size_gb` (`--rootfs-size`, default 20 GB, at least 10) and `rootfs.persist: "always"`, so pulled images survive restarts. The volume stays at the 1 GB default and holds SQLite, Redis and the shared clones and worktrees, but not Docker images. Fly's 5 GB volume cap on the Free plan does not apply to the root filesystem. A stopped Machine's persistent root filesystem is billed at $0.15/GB-month, which is $3.00/month for 20 GB, and the summary prints that cost. Deployments from earlier releases kept the image at `/usr/src/app/data/docker.ext4` on the volume. The first boot after a redeploy deletes that file, so the images are pulled again. Fly volumes never shrink, so the volume keeps its earlier size.

**Sizing.** Before it builds an agent image, the worker requires 12 GiB free on Docker's storage filesystem, because a build can hold about 4 GB of packages plus intermediate layers at once. The Docker filesystem gets the root filesystem minus 4 GB, so the space left for retained images is roughly the root filesystem minus 16 GB:

| `--rootfs-size` | Docker filesystem | Room for retained images after the 12 GiB build reserve |
| --- | --- | --- |
| 10 (the minimum accepted) | 6 GB | none: an agent image build is refused for lack of space |
| 20 (the default) | 16 GB | about 4 GB, roughly one agent image |
| 30 | 26 GB | about 14 GB, several agent images |

Use **20 GB or more**. Size it as 4 GB headroom + 12 GB build reserve + the images you want to keep (about 4 GB per agent image), e.g. `--rootfs-size 30` if you run several agent types. The minimum of 10 boots `dockerd` but cannot build an agent image. Each extra GB costs $0.15/month while the Machine is stopped. Clones and worktrees go on the volume, not the root filesystem. For repositories larger than a few hundred MB, or several concurrent tasks, raise `--volume-size`; anything up to 5 GB fits the Free plan.

Legacy mode defaults to 2048 MB of memory and accepts `--memory 1024` or more. `dockerd` runs next to the app and Redis on a 1 GB Machine but not on 512 MB, and agent containers need room on top of that. The `docker` container must be allowed to create loop devices and mount filesystems. Prefer Sprites or Fly Machines agents where you can.

## Size, memory and cost

The default Machine is **shared-cpu-1x with 1 GB**.

| Measurement | Value | Source |
| --- | --- | --- |
| Multi-container (`full`) stack, idle on a 1 GB Fly Machine | ~450 MB (api ~170, worker ~115, indexing-worker ~90, ui ~35 MB, plus the daemon); ~366 MB free | [Setup → control-plane memory](../tutorials/setup.md) |
| All-in-one module-load baseline (what this deploy runs), x86_64, Node 22 | ~254 MB, versus ~800 MB summed over the four separate processes | same table |

The all-in-one process plus Redis fits comfortably in 1 GB. 512 MB is the stretch target and is not the default: steady-state usage grows with active tasks, open UI sessions and indexing. These numbers have not yet been re-measured on a live `propr deploy fly` Machine.

Fly prices for Ashburn (`iad`), from Fly's pricing page as of November 2026:

| Item | Price |
| --- | --- |
| shared-cpu-1x, 1 GB, running all month | $6.70/month |
| shared-cpu-1x, 512 MB, running all month | $3.69/month |
| Volume | $0.15/GB-month (1 GB default: $0.15/month) |
| Stopped Machine | $0.15/GB-month of root filesystem |
| Shared IPv4, IPv6, inbound transfer | free (a dedicated IPv4 is $2/month and is not allocated) |

Always on, the default deployment costs about **$6.85/month**, above the Free plan's $5 of monthly usage. Opting into [idle shutdown](#idle-shutdown) reduces compute charges. While the Machine is stopped, you still pay for its root filesystem and volume. With `--legacy-docker` the persistent root filesystem costs $0.15/GB-month while the Machine is stopped ($3.00/month for the default 20 GB). The Free plan allows up to 3 Machines, and this deployment uses one.

### Fly Free plan

Fly rejects volumes over 5 GB on the Free plan (`Volumes larger than 5GB aren't included in the Free plan`). These choices fit:

| Item | Fits the Free plan |
| --- | --- |
| Machine | shared-cpu-1x, 1 GB (the default) |
| Volume | 1 GB (the default); anything up to 5 GB |
| Agents | Sprites via the [Fly deployment tutorial](../tutorials/setup-fly.md#deploy-the-machine) |
| Idle shutdown | on after 15 minutes (see [Idle shutdown](#idle-shutdown)) |
| Docker agents | `--legacy-docker` with a volume up to 5 GB (1 GB by default; it also holds clones and worktrees). Docker images go on the persistent root filesystem (`--rootfs-size`, 20 GB or more, see [sizing](#legacy-mode-docker-in-the-machine)), which the volume cap does not limit. A 20 GB persistent root filesystem with `dockerd` on overlay2 ran on a Free-plan shared-cpu-1x, 1 GB Machine (`--memory 1024`; the legacy default is 2048 MB); 512 MB was not enough. |

The command checks the cap before it creates anything: with a `--volume-size` over 5 GB on a Free-plan org, it stops and suggests the default.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `--app <name>` | required | Fly app name; URL `https://<name>.fly.dev` |
| `--org <slug>` | `personal` | Organization to create the app in |
| `--region <code>` | `iad` | Region for the Machine and volume |
| `--memory <mb>` / `--cpus <n>` | `1024` / `1` | Machine size (shared CPU) |
| `--volume <name>` / `--volume-size <gb>` | `propr_data` / `1` | Volume for SQLite and Redis; at most 5 GB on the Fly Free plan |
| `--image <ref>` | manifest `images.app` | Deploy a different app image |
| `--agent-runtime <runtime>` | `sprites` | `sprites`, `fly-machines`, or `docker` (with `--legacy-docker`) |
| `--sprites-token`, `--agent-fly-token` | — | Agent runtime credentials, stored as secrets |
| `--root`, `--env-file`, `--no-env-file` | stack `.env` | Where secrets come from |
| `--github-app-key <path>` | `HOST_GH_PRIVATE_KEY` | Own GitHub App private key |
| `--relay`, `--no-relay`, `--relay-url`, `--installation` | auto | GitHub relay enrollment |
| `--tunnel-token`, `--tunnel-url`, `--instance-id` | — | ProPR Connect hosted UI tunnel |
| `--idle-shutdown [after]` | `15m` | Stop the whole Machine after it has been idle this long (`1m` to `24h`), see [Idle shutdown](#idle-shutdown) |
| `--no-idle-shutdown` | — | Keep the Machine running when idle |
| `--machine-stop-token <token>` | created with flyctl | App-scoped stop token. Required with `--backend api` when idle shutdown is enabled and the app has no stop token. |
| `--legacy-docker` | off | Docker daemon in the Machine |
| `--rootfs-size <gb>` | `20` | With `--legacy-docker`: persistent root filesystem for Docker images (at least 10; use 20 or more, because 10 leaves less than the 12 GiB agent image build reserve) |
| `--token <token>`, `--backend auto\|flyctl\|api` | `auto` | How to reach Fly |
| `--out <dir>` | `./propr-fly` | Where generated files go |
| `--dry-run` | — | Write the files and print the plan only. With `--update`: print the update (or rollback) plan and the running-work warning, and change nothing |
| `--update` | — | Only move the running control-plane Machine to a newer ProPR release, see [Update a running deployment](#update-a-running-deployment) |
| `--version <x.y.z>` | latest | With `--update`: the stable release to install |
| `--rollback` | — | With `--update`: switch back to the image recorded before the last update |
| `--yes` | — | With `--update`: accepted for compatibility; the update warns about running work and does not wait for it |
| `--machine <id>` | the control plane | With `--update`: the Machine to update when the app has several |

## Update a running deployment

Three ways move a deployment to a newer ProPR release. All of them run migrations on boot, and the volume keeps every secret and setting.

- **Settings → About & updates** (one click, administrators who manage the runtime). The instance switches its own Machine to `docker.io/propr/app:<version>` with `POST /v1/apps/<app>/machines/<id>` (`skip_launch: false`), waits for the instance to report the new version (through `GET /api/admin/updates`, which a [Connect](./hosted-ui-tunnel.md) tunnel routes; `/health` is not routed there) and offers a rollback. It uses the app-scoped deploy token in the `PROPR_FLY_UPDATE_TOKEN` secret, which `propr deploy fly` creates with flyctl, or asks for one (`fly tokens create deploy -a <app>`) and stores it encrypted on the volume. A pasted token must be a Fly macaroon (`FlyV1 fm2_…`); a personal access token (`fo1_…`) is refused. That format does not prove the token is scoped to this app: an organization token has the same format and can also read this Machine, so ProPR cannot tell it apart and the prompt warns about this before saving. A broader token gives the instance, its rollback guard and the `PROPR_FLY_SETTINGS_TOKEN` secret access beyond this app, so paste only a token from `fly tokens create deploy -a <app>`. Because the rollback guard and a rollback's restore-only boot run as separate Machines, a pasted token is also copied to the app secret `PROPR_FLY_SETTINGS_TOKEN`, and those Machines read it by name, from the env var Fly sets from each app secret (a container of a `propr deploy fly` Machine gets it in its `secrets` list): a token value is never written into a Machine config (`files` or `env`), where anyone who can read the app's Machines would see it. It is not mounted as a file either: Fly expects a secret mounted with `files[].secret_name` to be base64-encoded and destroys a Machine whose secret is not. A token that cannot be stored as that secret is not saved. **Remove** in Settings deletes the secret too. The idle-stop token (`PROPR_FLY_MACHINE_STOP_TOKEN`) is also an app-scoped deploy token and is accepted. The agent-runtime token is never used.
- **The CLI.** No environment file and no full redeploy:

  ```bash
  propr deploy fly --update --app my-propr              # the latest stable release
  propr deploy fly --update --app my-propr --version 0.10.0
  propr deploy fly --update --app my-propr --rollback   # back to the image before the last update
  propr deploy fly --update --app my-propr --dry-run    # print the plan, change nothing
  ```

  It finds the control-plane Machine and changes only its ProPR image; Redis, the tunnel, secrets, mounts and services stay as they are. It uses `--token`/`FLY_API_TOKEN`, or the `fly auth login` session when flyctl is installed, and with flyctl it also creates the `PROPR_FLY_UPDATE_TOKEN` secret so later updates work from the UI.
- **Rerun `propr deploy fly`** with the same flags and environment file. A newer CLI deploys the image from its launcher manifest.

`--update` and the UI apply the same checks:

- Only a newer stable `X.Y.Z` release; a downgrade or a pre-release is refused.
- An update or rollback restarts the Machine like any Fly deploy, and interrupts whatever runs. Before it starts, the UI and the CLI show what the idle detector last saw running, as a warning ("N runs in progress will be interrupted"; agent runs, queued jobs, goals, follow-ups, Connect deliveries). In the UI, **Update anyway** (or **Roll back anyway**) goes on; the CLI prints it and goes on. Nothing is paused, held back or waited for.
- The target image must exist on Docker Hub (a registry manifest check) before the Machine is switched. The update deploys it by the digest its tag pointed to at that check (`docker.io/propr/app:X.Y.Z@sha256:…`), so the tag being pushed again between the check and the switch cannot change what runs. The image it replaces is recorded pinned to the digest the Machine actually runs (from the Machines API), and a rollback goes back to that digest. When the Machines API reports no digest for the image the Machine runs, the update is refused before anything changes, from Settings and from the CLI alike: a tag alone can be pushed again, so it is never recorded as the image to roll back to. Pin the Machine to the image it runs (`fly image show` gives the digest, then `fly machine update <id> --image docker.io/propr/app:X.Y.Z@sha256:…`) and update again.
- A switch request that Fly does not answer (a timeout or a lost connection, also when Fly stops the instance before its answer arrives) is not taken for a refused one. The Machine is read: when it shows the new image, the update goes on as accepted. When it may still switch, the rollback guard and the pending record stay, and the UI waits for the new version as usual; the CLI says how to check and roll back. Only a switch Fly refuses (an error status) is recorded as failed.
- The replaced image is recorded in the Machine metadata (`propr-previous-image`) and on the volume for a rollback. A completed rollback consumes it, so a second rollback does not switch back to the image just rolled back from; retrying a failed rollback keeps its target. An update from Settings also starts a rollback guard first: a temporary Machine on the current image that joins the app's HTTP service without health checks, sends every ordinary request on to the instance (with `fly-replay`, so the app keeps serving while the guard runs), and rolls the instance back when the page asks (with a one-time key, addressed with `fly-force-instance-id`). The page asks for the update in two steps: the first checks it and starts the guard, and answers with the guard and its key; only the second switches the Machine. Fly stops the instance as soon as it accepts the switch, so the answer to the second request may never arrive: the page already holds the guard (also across a reload of the tab) and waits for the new version all the same. So **Roll back** works although the instance is down.
- **Automatic rollback.** After the switch, the guard rolls the update back by itself when the new version is unhealthy: it exits three times without being asked to (Fly's own stop for the switch does not count; the Machines API lists only a Machine's last five events, so the guard reads the Machine every few seconds and counts every exit it has seen), or `/health` does not report the new version within ten minutes of the switch, whichever comes first. It is the same rollback as the one-click one (below: the database is restored first). While the tab that started the update is open, it shows "The new version isn't starting. Rolling back automatically in m:ss" when either condition is close (a crash loop waits a minute for it), with **Roll back now** and **Keep waiting**, which moves the automatic rollback ten minutes later, once. With no tab open, the guard acts at the deadline on its own. Once Fly stops restarting the new version (its `restart.max_retries` used up, so the Machine stays `stopped` after a crash), waiting cannot help: the guard rolls back at once, also after **Keep waiting**. A slow first boot that becomes healthy before the deadline is left alone. Afterwards, Settings on the version rolled back to says "Automatically rolled back from X to Y because …" and where the new version's database was kept, and administrators get a system-failure notification: those stored in **Access** and those named in `PROPR_ADMIN_USERS` (which a Fly launch's setup writes). When none can be resolved, the notification stays pending for the next start and the log says so. A tab that kept waiting for the update ends its wait once the instance answers on the earlier version and its last-update record says the update was rolled back, and shows that record's message.
- **The rollback stays reachable while the instance is down.** The tab's update and rollback state renders at the top level of the dashboard, before and apart from the user, session and Settings loading. While the instance cannot be reached (refusing connections or hanging), the guard replays nothing to it: a page load gets a small standalone rollback page within a few seconds (inline HTML and script, which reads the key from the tab's session storage and calls the guard), an API call a JSON 503 and anything else (scripts, the service worker, the manifest) an empty 503, so neither the page nor the browser waits on the instance. A page load is any `GET` in navigate mode or whose `Accept` includes `text/html`, so a page load the dashboard's service worker passes on (Chrome sends it with `Sec-Fetch-Dest: empty`) also gets the rollback page. The service worker gives up on a page load after eight seconds, and serves the cached shell instead of a 5xx answer with no body, which Chrome would otherwise replace with its own error page. The guard's service gets a TCP check of its own, so the proxy routes to it only once it listens. Another tab or browser does not hold the key. Every message after an update names `propr deploy fly --update --rollback --app <app>`, which needs nothing from the instance.
- The guard removes itself (`auto_destroy`) once the instance reports the new version, a minute after a rollback it ran ended, or after 30 minutes when the update never switched; an update that switched and is not up keeps it until its automatic rollback could run. A guard for an update that was never started is removed after ten minutes. From a terminal, roll back with `--update --rollback`.
- The newer version may migrate the database, and the image a rollback goes back to refuses to start on a database migrated past it. That image may also predate everything described here, so a rollback asks nothing of it but to boot. Every boot on a Fly Machine first records, in `propr-update/` on the volume, which version it is and which migrations the database had; before applying migrations to an existing database it also copies the database (`VACUUM INTO`), while nothing else uses it, so the copy is exactly what the previous version left. If the copy cannot be made, no migration is applied and the boot stops, so the previous image still starts; the record (written before the copy is attempted, and again once it failed) says so, and a rollback switches back without a restore. The next boot of that version tries the copy again. `PROPR_UPDATE_DB_SNAPSHOT=off` migrates without the copy (the record is still kept, so a rollback after such a migration is refused rather than attempted). A rollback (the page, the guard, or `--update --rollback`) runs in two restarts through the Machines API: the Machine first restarts on the image it runs now in a restore-only boot (`PROPR_UPDATE_ROLLBACK` in its env, the app-scoped token from its Fly secret as an env var; a dashboard launch keeps its command, whose script starts Redis and then that boot). That boot restores the copy when the running version applied migrations, keeping the replaced database on the volume (`propr-update/rolled-back-database-*.sqlite`), and then switches the Machine to the previous image with its own command. Fly applies an update to a Machine it stopped without starting it, so after every rollback update (the guard's and the CLI's) a Machine that is `stopped`, or reaches `stopped` before the rollback ended, is started (`POST …/machines/<id>/start`), and the start is retried until it runs. Like a normal dashboard-launch boot, the restore-only boot first applies what the setup wizard saved on the volume (GitHub App or relay credentials, the boot secrets, the env derived from the app name), without the wizard; it never talks to GitHub, so it switches GitHub auth off for itself and starts whatever GitHub settings it finds. A guard watching the rollback reports it as failed when the restore-only boot keeps failing (three exits Fly did not ask for) or has not switched the Machine within ten minutes; a rollback under way keeps the guard up until then, past its 30 minutes. The guard then stops: it changes nothing more on the Machine, and the page shows the error and names `propr deploy fly --update --rollback --app <app>`, the fallback that finishes the rollback from a terminal. A new image that failed before it migrated (an import error, a failed launch stage) left no record of its own, because every version records before it applies a migration: the database is then checked against the migrations the version rolled back to ships, as that version recorded them when it booted on this volume (every boot on a Fly Machine records them in `propr-update/migration-inventories.json`), and the rollback needs no restore when nothing beyond them was applied. Migrations the failed version still has to apply prove nothing (it may have applied some before it stopped). A version rolled back to that recorded no migration list (a release published before these records, or one that never booted on this volume) counts as unknown: the rollback refuses to switch to it, and says so. When the copy is missing, or what the running version applied cannot be told, it switches nothing (a boot never replaces a lost record with one saying the running version applied nothing: a restart after the copy is deleted keeps the record, and one after the record is lost records that what it applied is unknown): the Machine comes back as it was, and Settings shows why. Settings says beforehand what a rollback does to the database, asks you to confirm a restore (changes made since the update are discarded), and does not offer a rollback that could not start. The image rolled back to may also predate the version in `/health` and `GET /api/admin/updates`, so neither is how a rollback is confirmed: `--update --rollback` waits until the Machines API shows the Machine started on the previous image with its own command and `/health` answers, and reports a restore-only boot that put the Machine back as refused. A rollback from Settings starts a guard of its own on the image it leaves, which reads the same and answers the page (`POST /api/updates/fly/guard/rollback/status` with its key); a rollback through the update's guard asks that guard. `--update --rollback` refuses an image without the restore-only boot (its `dev.propr.rollback-restore` label, read from the Machines API or Docker Hub), and needs the `PROPR_FLY_UPDATE_TOKEN` secret, which it creates with flyctl.

The deployment's `fly.toml` (or the repository's, for a dashboard launch) still pins the older image. A later `fly deploy` or dashboard **Deploy** with that pin goes back to it. The newer version already migrated the database, so the older image stops at boot with a message that names this cause and leaves the database unchanged. To keep the new version, redeploy from an up-to-date integry/propr `main`, or rerun `propr deploy fly` with a current CLI.

### Development channel

Settings → About & updates can also move an instance to the latest nightly build of `main` (**Development** channel; **Stable** is the default). `.github/workflows/dev-app-image.yml` runs once a day (and on `workflow_dispatch`, under the same rules): when no dev build was published yet that UTC day, `main` moved since the last dev build and the PR's CI passed, it builds the app, agent, UI and docs images with `scripts/build-images.sh` for linux/amd64 only, with `PROPR_BUILD_CHANNEL=dev`. It publishes matching `dev-<full sha>` tags, verifies the digests and promotes the `:dev` tags with `docker.io/propr/app:dev` last. It keeps the last seven builds. Otherwise it does nothing. The app image records its channel, commit and build date (`PROPR_BUILD_CHANNEL`, `PROPR_BUILD_SHA`, `PROPR_BUILD_DATE`, the `dev.propr.channel` label), and `/health` reports them in `build`. A dev build identifies as `dev-<full sha>` wherever an update compares versions (`version` in `/health`, the update record, the rollback guard, the database records in `propr-update/`). The matching dev agent image is for [local Docker installs](../tutorials/setup-local.md#nightly-docker-builds); Fly does not switch `PROPR_FLY_IMAGE` per channel.

- "The PR's CI passed" means: the pull request that produced the head of `main` is found with `GET /repos/integry/propr/commits/<sha>/pulls` and must be merged with `merge_commit_sha` equal to that commit (`main` is squash-merged, and the test suite runs on `pull_request`, so the merge commit has no test checks of its own). Every check run on that PR's final head commit (`GET /repos/integry/propr/commits/<pr head sha>/check-runs`, paginated) must have completed with `success`, `skipped` or `neutral`. The push-triggered runs on the head of `main` (CodeQL and the docs push) still count: a failed one skips the day; a `cancelled` one does not when a newer run of the same workflow on that commit succeeded. A direct push with no merged PR, or a PR whose checks are still running, skips the day. The Nightly Test Suite (Tier 3) is not the gate.
- "Current dev build" is what `docker.io/propr/app:dev` names (its `org.opencontainers.image.revision` label), read from Docker Hub in the background with the release check (`PROPR_UPDATE_CHECK=off` and `PROPR_AIR_GAPPED=1` turn both off).
- An update to it sets the Machine image to `docker.io/propr/app:dev-<sha>@sha256:<digest>` (the digest of the `dev-<sha>` tag, never the moving `:dev`), through the same prepare/start, rollback guard, automatic rollback and database restore as a stable update. `POST /api/admin/updates/fly/prepare` takes `{ channel: 'dev', confirmDevelopment: true }`; without the confirmation it answers `DEVELOPMENT_CONFIRMATION_REQUIRED`.
- Moves that involve a dev build follow git ancestry, read with the GitHub compare API (`GET /repos/integry/propr/compare/<running>...<target>`, the running release as its `vX.Y.Z` tag): the target must be `ahead` of the running build. dev → newer dev needs the target commit to descend from the running one; stable → dev needs the dev commit to descend from the running release; dev → stable needs the release commit to contain the running dev commit. Otherwise the update is refused (`INVALID_TARGET` with `reason` `not_descendant` or `dev_not_in_release`); when GitHub cannot be asked, nothing changes (`ANCESTRY_UNAVAILABLE`). A dev instance cannot go back to an older stable release, whose code may lack migrations the dev build applied, until a newer release that includes it ships.
- `propr deploy fly --update` keeps stable updates only, and refuses to update a dev instance (move it from Settings). `--update --rollback` works after a dev update: it returns to the image the update replaced.

## Troubleshooting

- **First boot is slow.** The first start pulls the app image, which can take a few minutes; the Machines API backend waits up to 5 minutes. Watch it with `fly logs --app <app>`.
- **Agent runs fail at once.** Check the agent runtime credential: `SPRITES_TOKEN` for Sprites, `PROPR_FLY_API_TOKEN` for Fly Machines.
- **A container crash-loops after a redeploy that changed the layout.** `flyctl deploy` merges `propr-machine.json` into the Machine's live config and keeps keys the file leaves out. The file therefore sends Machine `volumes` and every container's `mounts` as `[]`, which clears them. After deploying, the command checks the Machine. If any of those keys are still there, it destroys the Machine, waits for the data volume to detach and deploys again, so the new Machine attaches the same volume with SQLite and Redis intact. A stale key that survives even that stops the deploy with an error. To inspect the live config, use `fly machine status <machine-id> --app <app> --display-config`.
- **Sign-in redirects to the wrong host.** The URLs follow the deploy: `https://<app>.fly.dev` without a tunnel, or `https://t-<id>.propr.dev` with Connect. Redeploy after you add or remove the tunnel flags.

### Register repositories after first boot

Pass `--repo owner/repo` to `propr deploy fly` to add repositories through the running API with an instance administrator’s GitHub token. For a manual or headless deployment, point the CLI at the instance with `propr remote https://<app>.fly.dev` and use `propr repo add owner/repo`.
