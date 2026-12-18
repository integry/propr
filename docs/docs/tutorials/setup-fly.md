---
title: Run ProPR on Fly
description: Deploy one control-plane Machine, run agents on Sprites or Fly Machines, and budget for idle shutdown.
---

# Run ProPR on Fly

One shared-CPU Machine runs the API, UI, worker and Redis. A 1 GB volume keeps SQLite and the Redis queue across stops. Agents run in your Sprites organization or in a separate Fly app. **The default 1 GB control plane costs about $6.85 per 30 days always on.** To target $5 including agent runs, enable idle shutdown and measure how much of the month the Machine spends awake.

## Budget for a small installation

The full control plane measured about 450 MB idle on a 1 GB Fly Machine. The slim Node process measured about 254 MB at module load on x86-64. That second measurement excludes steady-state work and Redis. In live checks, HTTP requests woke the Machine and returned 200 in about 10–20 seconds (16 seconds in Amsterdam). These measurements inform the sizing below. The dollar amounts are estimates for Ashburn, USD per 30 days. [Memory measurements](./setup.md#control-plane-footprint) · [Wake measurement](../operations/deploy-fly.md#idle-shutdown) · [Fly rates](https://docs.fly.io/about/pricing)

| Control-plane scenario | Running compute | 1 GB volume | Stopped root filesystem | Subtotal |
| --- | ---: | ---: | ---: | ---: |
| 1 GB, always on (default) | $6.70 | $0.15 | $0 | $6.85 |
| 512 MB, always on (stretch target) | $3.69 | $0.15 | $0 | $3.84 |
| 1 GB, awake 4 h/day | $1.12 | $0.15 | $0.125 per GB | $1.52 with 2 GB rootfs |
| 1 GB, stopped all month | $0 | $0.15 | $0.15 per GB | $0.45 with 2 GB rootfs |

Four hours per day and a 2 GB root filesystem are example inputs. Substitute the billed rootfs size and running seconds from your organization. The four-hour example leaves **$3.48** for all agent compute, Sprite storage, snapshots, egress and other Fly usage. A shared-CPU 2x, 2 GB agent Machine adds about $0.019 per running hour in Ashburn. For Sprites, compare the organization’s usage before and after a representative batch, including cold provisioning and checkpoint storage. Model-provider charges are separate.

The live Sprite checks provide a baseline for interpreting the first run’s cost:

| Observed work | Measurement | Budget impact |
| --- | --- | --- |
| Create a bare Sprite | ~36 s | Allow additional time to install the agent CLIs. |
| Provision a Sprite with all pinned agent CLIs and complete two clone runs | 143–187 s total | Include the full setup and both runs in the first-run budget. |
| Run a warm CLI version check through the clone transport | 40–55 s per warm run | Wall time alone cannot price CPU and memory usage. |
| Run a small Claude Code edit on a Sprite | ~234 MB peak RSS, $0.031 model cost reported | Track the model charge separately from the Fly allowance. |

These are individual test runs. A real issue also spends time running the agent and its tests. [Sprite timing measurements](https://github.com/integry/propr/issues/3765) · [Small-edit measurements](https://github.com/integry/propr/issues/3764)

On the **personal Free plan**, adding a card gives $5 monthly usage, up to three Machines, three Sprites and 5 GB per volume. Count stopped Machines too when planning capacity, to be safe. One control plane leaves at most two Machine slots for agents. For the Sprites runtime, setup starts with two task Sprites and one slot for interactive logins.

> **Fly Machines on the Free Plan.** An organization can have **3 Machines, stopped ones included**. With the Fly Machines runtime every agent run creates a Machine, so beside the control plane at most **2 agent runs** can run at once, fewer if other apps in the organization have Machines. When the limit is hit, Fly refuses the create with `HTTP 422: Your organization has reached its machine limit`: the run retries it for up to 5 minutes and then fails. On the Free Plan use Sprites (`RUNTIME=sprites`), or add `PROPR_FLY_MACHINES_MAX` to the environment file set to the free Machine slots: 3 minus the control plane and other apps' Machines, usually `PROPR_FLY_MACHINES_MAX=2`. Runs over that cap wait for a free slot instead of failing, a slot is freed only once the run's Machine is destroyed or Fly reports it gone, and a build Machine for the runtime packages image takes a slot too while it exists. The cap is counted per worker process: with several workers, the effective limit is `PROPR_FLY_MACHINES_MAX` × workers, so split the free slots between them. [Fly Machines capacity](../architecture/agent-runtime.md#fly-machines)

Exhausting the $5 automatically switches the organization to Pay As You Go and bills the **whole month from the first cent**. A manual upgrade has the same billing effect. Check Billing for other workloads sharing that allowance. [Fly Free plan](https://docs.fly.io/about/free-plan)

### Worked example for a busy installation

The ProPR maintainers use their own production instance to run ProPR’s development. Over the 30 days ending November 25, 2026, it handled about 175 agent runs a day (about 5,250 in the month) and used about 650 agent-hours. The median run lasted about 3 minutes, with about 90% under 20 minutes and 99% under 50 minutes.

At least one run was active about 40% of the time. One run was active about 19% of the time, two about 11%, three about 5%, and four or more about 5%. The peak was about 10 concurrent runs. The control plane (API, worker, indexing, Redis and daemon) used about 2 GB of RAM. On disk, it held about 10 GB of data and about 16 GB of worktrees.

**Monthly Fly budget** = always-on control-plane Machine cost + (provisioned volume GB × monthly rate per GB) + (agent-hours × runner hourly rate).

Add about 7% to the runner hours for ephemeral Machine boot time. For this profile, start with a shared-CPU control-plane Machine with 2 GB of RAM, about 26 GB of volume capacity before headroom, and roughly 700 billable runner-hours if all runs use ephemeral Machines. The estimates below use Ashburn as a reference for Machine pricing. Use the rates for your Machine sizes and region. [Fly pricing](https://docs.fly.io/about/pricing)

| Setup | What runs where | Estimated Fly cost per month at the time of writing |
| --- | --- | ---: |
| Lean | Fly control plane and shared-CPU Machines as runners, for example with 4 shared CPUs and 4 GB of RAM per Machine. | About $40–50 |
| Comfortable | Fly control plane and Sprites or performance Machines, for example with 2 performance CPUs and 4 GB of RAM per Machine. | About $65–90 |
| Hybrid (planned) | Control plane and up to five concurrent runners on your own host. Allow roughly 50–130 billable shared-CPU runner-hours for bursts beyond five. [Runner-pools proposal](https://github.com/integry/propr/issues/3806#issue-body) | About $2–5 for Fly runners only |

This all-Fly profile requires **Pay As You Go**. The Free plan’s three Machines leave two runner slots after the control plane, and the separate three-Sprite limit is also below peak demand. The proposed volume exceeds the 5 GB per-volume limit. Peak concurrency determines how many runner slots you need, overlapping runs add to billed agent-hours, and worktrees account for most of the volume. Those figures tell you more about cost than the run count alone.

Fly bills Sprites for actual CPU and memory usage. Agents spend much of their time waiting for the model, so the Sprite estimate is provisional until the maintainers can use measured `compute_*` usage from their production instance. All estimates exclude model subscriptions and usage billed through API keys. [Sprite pricing](https://fly.io/sprites/#pricing)

## Deploy from the Fly dashboard

You can launch ProPR from the [Fly dashboard](https://fly.io/dashboard) with **Launch an App → From GitHub**, without installing `flyctl` or the ProPR CLI. Fly pulls the released image from Docker Hub, then ProPR's first-visit setup wizard runs in the browser. The dashboard deploys the version pinned in `fly.toml` on the branch or tag you select. An up-to-date `main` gets the latest release once its image is published.

1. In the Fly dashboard, choose **Launch an App → From GitHub**. Pick `integry/propr`, or paste its URL, `https://github.com/integry/propr`. Select the `main` branch (or a release tag), and choose the organization, app name and region. Leave **Config path** at the default. You don't need a fork; see [When to fork](#when-to-fork). The repository's root `fly.toml` pins the `docker.io/propr/app:<version>` image and configures the `propr_data` 1 GB volume, a shared-CPU 1x Machine with 512 MB and 512 MB of swap (see [Machine size](#machine-size)), the `/health` check and auto-start. The instance generates its secrets on first boot.
2. **Find the setup code in the logs.** ProPR issues a one-time setup code once per boot and reprints it every minute until it's claimed, so it stays near the end of the logs even if you open them late. It stores only the code's hash, so a restart issues a new code.
   1. **Where to look.** Open the app's page in the Fly dashboard, then **Live Logs** (`https://fly.io/apps/<app>/monitoring`). Wait until the deploy shows the Machine as started.
   2. **What to look for.** The code sits between two banner lines:

      ```text
      fly-launch: ======================================================
      fly-launch: ProPR setup code: XXXX-XXXX-XXXX
      fly-launch: open https://<app>.fly.dev/setup and enter it to set up this instance.
      fly-launch: ======================================================
      ```

      If the log view has a search or filter box, type `setup code` to find the line.
   3. **From the CLI.** Run `fly logs -a <app> --no-tail | grep -A1 "setup code"`.
   4. **If the code isn't there** after a minute, for example because the Machine restarted or the log view lost its place, restart the Machine: the app's **Machines** page → **Restart**, or `fly machine restart -a <app>`. Watch Live Logs for a fresh code. Each restart before the claim issues a new code and invalidates the earlier ones, so always use the **most recent** code.
   5. **If the log says** `setup at https://<app>.fly.dev/setup was already claimed by a browser; continue there`, setup has been claimed. Continue in the browser that claimed it. If you lost that browser session, see [What the instance keeps on the volume](#what-the-instance-keeps-on-the-volume).

   The root `fly.toml` leaves `primary_region` unset, so check the deployed Machine's region in the dashboard. It can differ from the launch form's displayed default.
3. Open `https://<app>.fly.dev/setup` and enter the code. The first browser to enter it claims the instance; anyone else, even with the code, is shut out.
4. **Connect GitHub.** Choose one of two paths:
   - **Use the ProPR App (recommended, the default).** The same path `propr deploy fly` takes (see [GitHub relay and Connect](../operations/deploy-fly.md#github-relay-and-connect)): the shared ProPR App delivers GitHub events through ProPR Connect, so the instance needs no public webhook and no App of its own.
     1. Select **Install the ProPR App on GitHub** and install it on the repositories ProPR should work on.
     2. Connect has to know who you are before it issues this instance a relay token. `propr deploy fly` takes your token from `propr login`; the wizard uses GitHub's device flow with the shared App instead. Select **Sign in with GitHub**: the wizard shows a one-time code and a link to `github.com/login/device`. Enter the code there and authorize the ProPR App. The wizard page checks back on its own, at the interval GitHub sets, and continues once you've authorized. The code works only in the browser that claimed setup and expires after about 15 minutes; **Cancel and go back** drops it.
        - **Fallback: paste a token.** GitHub enables the device flow per App. While it is off for the ProPR App, GitHub answers `device_flow_disabled` and the wizard says *Device sign-in isn't enabled for the ProPR App yet* and offers the token field instead. The field is also always under **Paste a GitHub token instead**. Create a [fine-grained token](https://github.com/settings/personal-access-tokens/new) with the shortest expiry and **no** permissions (Connect only reads who you are), and paste it. A token from `gh auth token` works too.
        - With a relay of your own (`PROPR_GH_RELAY_URL`), the device flow needs the client ID of that relay's GitHub App in `PROPR_GH_DEVICE_CLIENT_ID`, with Device Flow enabled on that App.
     3. The wizard asks Connect which installations that account can use. It takes the only one, or lists them for you to pick. After a device sign-in you just pick; the wizard holds that sign-in in memory for up to 10 minutes and uses it once. After a pasted token, paste it again with your pick: it was not kept. Connect then enrolls a relay token labelled `fly:<app>@<host>`, as the CLI labels it. The wizard verifies the relay token by listing the installed repositories. These are the repositories you can choose to monitor at **Finish**.
     4. The wizard also uses the GitHub token to read your profile and verify access to the selected installation. It keeps the verified identity and the relay token. It discards the GitHub token after these checks, so you can delete a pasted token on GitHub right after. Enrolling requires the **owner** of the account where the App is installed (an organization owner for an organization).
   - **Advanced: Create your own GitHub App.** Use this when you want no ProPR-hosted service in the path. The wizard sends GitHub an App manifest with this instance's webhook (`/webhook`), sign-in callback and setup URLs filled in. Leave the organization empty for your personal account. GitHub returns the App's credentials to the instance, which stores them on the volume. Then **install the App** on the repositories you want to make available for selection at **Finish**.
5. **Confirm the administrator.** On the ProPR App path, select **Continue as administrator** to make the verified account the first administrator (`PROPR_ADMIN_USERS`). Select **Use a different GitHub account** to sign in with another account that can access the enrolled installation. If a pasted token cannot verify installation access, use **Sign in with GitHub** at this step. This requires Device Flow to be enabled on the App. With your own GitHub App, sign in using its OAuth callback.
6. **Choose the agent runtime.** Only the chosen option's fields are shown. Each choice is checked before it is saved, and the next step shows what the check found, for example `Token works · organization personal · 3 of 3 Sprites free`:
   - **Sprites (the default):** select **Create Token** on Fly's [Sprites tokens page](https://fly.io/dashboard/personal/sprites/tokens). The link opens the personal organization; for another one, switch organization there. Scope the token as the wizard suggests:
     1. **Name prefix:** the prefix shown in the wizard, `propr-<16 hex>-`. ProPR names every Sprite of this instance with it. It is derived from the instance ID (the app name, unless a `PROPR_INSTANCE_ID` secret sets one), or read from the marker ProPR keeps on the volume once it has run.
     2. **Max Sprites:** 3 on the Free Plan. This allows two parallel tasks and one login.
     3. **Expiry:** optional.

     The check lists Sprites under that prefix, so a token scoped to it passes.

     The Sprites belong to the Sprites organization, not to the Fly app, so they outlive a deleted app. Remove them first: see [Removing ProPR](#removing-propr).
   - **Fly Machines:** everything is prefilled:
     - The **agent app** is `<app>-agents`. The wizard shows one command that creates the app and its deploy token, `fly apps create <agent-app> && fly tokens create deploy --app <agent-app> --expiry 8760h`. In the dashboard, create a new app, then use its **Tokens** page → **Create deploy token**. Never paste an organization or personal token.
     - The **agent image** is the published `propr/agent:<version>` for this instance's version, pulled from Docker Hub, so nothing is built.
     - **Agent Machines at once** is 3 minus this app's Machines, so usually 2. The wizard counts them on the private network, or assumes the one a dashboard launch creates. Lower it if other apps in the organization have Machines too.

     Under **Advanced**, you can build your own image from `Dockerfile.agent` instead. Add a `FLY_API_TOKEN` Actions secret to the fork and run its **Build Fly agent image** workflow; the job summary shows the `registry.fly.io/<agent-app>@sha256:…` reference. An image in the agent app's own registry also lets ProPR [preinstall runtime packages](../architecture/agent-runtime.md#derived-fly-images) once. With the Docker Hub image, they install at each Machine start.
   - **Not yet:** the control plane starts without an agent runtime. ProPR ignores labeled issues and PR follow-ups until it has a usable runtime, agent credentials and a default model. It leaves the original labels and comments in place, and the dashboard's **Needs attention** panel and `propr doctor` show why intake is paused. Add `SPRITES_TOKEN` as a Fly secret, or set `PROPR_AGENT_RUNTIME=fly-machines` with the `PROPR_FLY_*` settings. Then configure an agent and its default model in **Settings → Agents**. Previously skipped issues that still have their trigger label are picked up on the next scan.
7. **Finish.** Use the repository picker to choose which repositories this instance should monitor. All boxes are unchecked by default. When you finish setup, ProPR starts monitoring only the repositories you selected. You can add or remove repositories later on the **Repositories** page. If another ProPR instance already monitors a repository you select, both instances will process its events.

   **Sleep when idle to save Fly compute** is checked by default. The Machine stops after 15 minutes without work. Uncheck it to keep the Machine running when idle. Opening the dashboard or receiving a GitHub event wakes it in about 10–20 seconds. On the ProPR App path, finishing with idle shutdown enabled registers the instance's `/wake` URL with Connect. See [Idle shutdown and wake](#idle-shutdown-and-wake).

   The wizard closes for good and ProPR starts in the same Machine. On the ProPR App path, the browser that finished setup opens the dashboard signed in as the first administrator. With your own GitHub App, sign in when the dashboard opens. Add a model provider in **Settings → Agents** and label an issue `AI` in a monitored repository.

   The automatic dashboard session uses your verified identity. Features that need a personal GitHub credential, such as authorizing MCP browser access, require a regular GitHub sign-in.

### When to fork

A fork of `integry/propr` is optional. Launch from your fork instead (pick it in step 1) only when you want to:

- keep a changed `fly.toml`, for example 1 GB of memory (see [Machine size](#machine-size));
- deploy your own changes (see [Deploy your own changes](#deploy-your-own-changes));
- build your own agent image with the fork's **Build Fly agent image** workflow (step 6, **Fly Machines → Advanced**);
- get deploy-on-push from GitHub (see [Updates](#updates)).

### Deploy your own changes

To build a fork or an unreleased branch, select it in the app’s GitHub deployment settings and set **Config path** to `deploy/fly/source/fly.toml`. Fly builds `docker/Dockerfile.app.prod` from the selected checkout.

With `flyctl`, you can deploy the same source configuration to an existing Fly app. Run this from the root of your checkout. [Fly deploy reference](https://docs.fly.io/flyctl/cmd/fly_deploy)

```bash
fly deploy --app <app> --config deploy/fly/source/fly.toml
```

The wizard uses ProPR's own look, with a small **on Fly.io** badge naming the instance's `<app>.fly.dev` host. The badge links to the app's Fly dashboard page. Like the ProPR Web UI, the wizard has a single light theme. The step bar shows done, current and upcoming steps. Every link that leaves the wizard opens in a new tab, and progress is kept on the volume. Each submit button is disabled at once and shows a spinner with what it is doing (**Checking…**, **Connecting…**, **Saving…**, **Starting…**), so a slow check cannot be sent twice. A failed check shows the same step again with the error. The wizard screens, in order:

![Setup code entry, the first step of the wizard](/img/screenshots/fly-launch/wizard-claim.png)

![The GitHub step: the ProPR App first and recommended, your own App as the advanced choice](/img/screenshots/fly-launch/wizard-github-choice.png)

![Advanced: creating your own GitHub App from a manifest with the instance's URLs](/img/screenshots/fly-launch/wizard-github-app.png)

On the ProPR App path, the **Administrator** step shows the verified GitHub account and lets you confirm it or sign in with a different account.

![The agent runtime step: Sprites by default, with the token page and the scope to use](/img/screenshots/fly-launch/wizard-runtime.png)

![Fly Machines chosen: the agent app, its one-line create command, the published agent image and the computed Machines default](/img/screenshots/fly-launch/wizard-runtime-fly-machines.png)

![The last step: what the runtime check found, and optional idle shutdown](/img/screenshots/fly-launch/wizard-finish.png)

### What the instance keeps on the volume

Everything lives in `/usr/src/app/data/fly-launch/` (mode 0700; each file 0600). It survives restarts, deploys and idle stops.

| File | Contents |
| --- | --- |
| `secrets.json` | `SESSION_SECRET`, `SYSTEM_TASK_SECRET` and `MCP_ENCRYPTION_KEY`, generated once on first boot (the secrets `propr deploy fly` generates). Values are never logged. |
| `config.json` | What the wizard saved. ProPR App path: `GH_AUTH_MODE=relay`, the relay URL and token (`PROPR_GH_RELAY_URL`, `PROPR_GH_RELAY_TOKEN`), the installation (`GH_INSTALLATION_ID`), `GITHUB_EVENT_INTAKE_MODE=routing_websocket`, the relay token's label and id, and `PROPR_WEB_AUTH_MODE=device`. Your own App: App ID, installation, webhook secret and OAuth client. Both: administrator, runtime tokens, idle shutdown. GitHub user tokens for enrollment and administrator sign-in are discarded. |
| `github-app.pem` | The GitHub App private key from the manifest flow (your own App only). |
| `setup.json` | The setup code hash and claim, until setup is done. |

A **Fly secret always wins** over a stored value, so you can override anything from the app's **Secrets** page in the dashboard, for example a rotated `SPRITES_TOKEN` or a relay token from `propr relay enroll`. An instance whose environment already has GitHub credentials (`GH_APP_ID`, a Connect relay token, or demo mode) never shows the wizard. Instances deployed with `propr deploy fly` are unaffected: they run the control plane directly and keep using their Fly secrets.

If you lose the browser session that claimed setup, run `fly ssh console -C "rm /usr/src/app/data/fly-launch/setup.json"`, restart the Machine and use the new code. Steps already completed stay done.

### Idle shutdown and wake

In a dashboard launch, ProPR and Redis share one container, so ProPR exiting stops the Machine: idle shutdown needs no Machine stop token. `fly.toml` restarts the Machine only on failure, keeps Fly's traffic-based autostop off and keeps `auto_start_machines` on, so a request (the UI, an MCP client or a GitHub webhook) starts a stopped Machine again. Use the last wizard step to turn off idle shutdown.

How events reach a stopped Machine depends on the GitHub path:

- **ProPR App path (Connect intake).** GitHub delivers to Connect, not to the Machine. Finishing setup with idle shutdown enabled registers `https://<app>.fly.dev/wake` as this relay token's Connect wake target (`PUT /v1/wake-target`); if Connect refuses it, Finish shows the error and you can retry or uncheck the idle shutdown option. While the Machine is stopped, Connect keeps its deliveries (on the free tier the newest 25, for one hour; see [Idle shutdown](../operations/idle-shutdown.md)). When one arrives, Connect pings `/wake`, Fly's proxy starts the Machine, and Connect automatically replays the cached deliveries once the instance reconnects. Before stopping, the instance sends a wake hint with `POST /v1/wake-hint` and waits for a successful HTTP response. If the relay has lost the wake target, the instance re-registers its saved URL and stays up until a later idle drain.
- **Your own App (direct webhooks).** A webhook starts the Machine through Fly's proxy. A cold start takes 15 to 20 seconds, and GitHub gives up on a webhook after 10 seconds without retrying it. The instance recovers the failed deliveries from the App's delivery history after it wakes. If you left it off, the idle shutdown control in Settings works as on any instance. If you turned it on in the wizard, that choice acts like environment configuration and wins over the Settings control; set the Fly secret `PROPR_IDLE_SHUTDOWN=off` to turn it off.

### Machine size

The launch configs start with a **512 MB** Machine and `swap_size_mb = 512`, so an always-on instance fits the Free Plan's $5 monthly credit: about $3.20 per month running 24/7, against about $5.70 at 1 GB. `propr deploy fly` keeps its 1 GB default.

Measured on the full stack (ProPR and Valkey in one container, MCP on, webhook intake), the container used about 380 MB at the boot peak, about 280 MB idle, and about 300 MB under heavy HTTP load (UI, API and MCP, about 1,000 concurrent requests) with the 512 MB cap, with no OOM kill or restart. Those measurements did not include repository clones, inline indexing or a live agent run. The swap absorbs short spikes from these, so they slow down rather than kill the Machine. Check **Metrics** in the app's dashboard after your first runs.

For large repositories, heavy indexing, or a Machine that keeps using swap, give it 1 GB:

```bash
fly scale memory 1024 --app <app>
```

Or open the app's **Scaling** page in the dashboard and pick 1 GB. The change restarts the Machine, and the volume keeps everything. A later deploy applies the repository's `fly.toml` again and goes back to 512 MB. To keep 1 GB without a fork, run `fly scale memory 1024` again after each deploy. Or [fork](#when-to-fork) and edit `memory` under `[[vm]]` in your fork's `fly.toml` (or in `deploy/fly/source/fly.toml`).

### Updates

ProPR checks GitHub for the latest stable release in the background (cached for a few hours, never on the startup path). **Settings → About & updates** shows the running version, the latest version and a link to its release notes, and administrators see an **Update** badge on **Settings** when a newer release is out. Set `PROPR_UPDATE_CHECK=off` to turn the check off; `PROPR_AIR_GAPPED=1` turns it off on a deployment without internet access, together with the one-click update.

There are three ways to update a Fly deployment.

**From the UI (one click).** On Fly, **Settings → About & updates** offers **Update to vX.Y.Z** to administrators who manage the runtime. ProPR switches its own Machine to `docker.io/propr/app:<version>` through the Machines API, Fly restarts the Machine, and migrations run on boot as on every deploy. The page shows the progress and waits until the instance reports the new version (it asks through `/api/admin/updates`, so this works through a [Connect](../operations/hosted-ui-tunnel.md) tunnel too).

- The first time, it asks for a Fly deploy token scoped to this app: run `fly tokens create deploy -a <app>` and paste it. The token is checked against this Machine and stored encrypted on the volume (`propr-update/`). ProPR cannot verify the token's scope: an organization token also passes the check and would give the instance access to other apps, so don't paste one. A deployment made with `propr deploy fly` already has one in the `PROPR_FLY_UPDATE_TOKEN` Fly secret. ProPR never uses the agent-runtime token for this.
- Only newer stable releases are installed, never a downgrade. The target image must exist on Docker Hub before the Machine is switched.
- The update restarts the Machine like any Fly deploy. Before it starts, the page shows what is running (from the idle detector's current status) as a warning, such as "2 runs in progress will be interrupted"; **Update anyway** goes on. Nothing is paused or waited for, and a rollback from Settings warns the same way.
- The image the Machine ran before is recorded in its metadata and on the volume. **Roll back** switches back to it; once the rollback is confirmed, it is not offered again for that image. Before switching, the update also starts a small temporary Machine on the current image (the rollback guard). The page receives the guard before it asks for the switch, so it keeps waiting, with the guard, even when the restart cuts off the answer (or the tab is reloaded). **Roll back** on the page goes through that guard, so it works while the instance itself is down, also after a reload: the guard then answers with a small rollback page of its own. If the new version exits three times, or is not healthy within ten minutes of the switch, the guard rolls back by itself (an open page shows a countdown first, with **Roll back now** and **Keep waiting**, which adds ten minutes once), restoring the database first, and Settings then says why. The guard removes itself once the instance is back, or once the rollback ended. From a terminal, `propr deploy fly --update --rollback --app <app>` does the same.
- Before the new version migrates the database, it copies the database to the volume (if the copy cannot be made, it does not migrate, so the previous version still starts). If you roll back after the new version migrated it, the Machine first restarts on the new version once more, which restores that copy and then switches the Machine to the previous version: the previous version only has to start, so this works for any earlier release. Changes made since the update are discarded, so Settings asks you to confirm; the replaced database is kept on the volume. When the copy is missing, or the previous version recorded no list of the migrations it ships (a release published before these records), Settings does not offer the rollback and says why.

#### Development channel

**Settings → About & updates** has an **Update channel**: **Stable** (the default) offers releases as above; **Development** offers the current dev build, so the instance can run recent `main` without waiting for a release.

- **"Current dev build" means the latest nightly build.** A scheduled workflow builds `main` at most once a UTC day (a manual run included), and only when `main` moved since the last build and the PR's CI passed: the pull request merged as that commit passed every check on its final head, and no push-triggered run on the commit (CodeQL, docs) failed. A commit pushed to `main` without a pull request is not built. It publishes matching app, agent, UI and docs images for linux/amd64 as `dev-<full sha>`, then promotes their `:dev` tags with `docker.io/propr/app:dev` last. The last seven builds are retained. Unlike [local Docker installs](setup-local.md#nightly-docker-builds), switching channels on Fly changes only the app image. Fly Machines agent runs keep their configured image.
- The Development panel shows the latest nightly build as `dev @ <short sha> (<date>)`, how many commits it is ahead of the running build, and a link comparing the two on GitHub. A dev instance shows its own version the same way, here and in `/health` (`build`).
- Dev builds are unreleased. **Update to dev @ …** shows a warning and needs an administrator to confirm it. The update then goes through the same steps as a stable one: the Machine is switched to `docker.io/propr/app:dev-<sha>@sha256:<digest>` (pinned by digest, never the moving `:dev` tag, so a restart runs the same bits and a rollback has an exact target), with the same rollback guard, automatic rollback and database restore.
- Which moves are allowed follows git history, not version numbers: a newer dev build must include the commit you run; a move from a release to a dev build needs the dev build to include that release; and a move from a dev build to a release needs the release to include the dev commit you run.
- **You can't move back to an older stable release from a dev build** until a newer release ships that includes it: the dev build may already have applied database migrations the older release lacks. Settings says so and offers to wait for the next release. **Roll back** (and `propr deploy fly --update --rollback`) still returns to the image the last update replaced, restoring the database copy taken before it.
- `propr deploy fly --update` still offers stable updates only. A Fly dashboard **Deploy** still runs the stable image pinned in `fly.toml`.

**From the CLI.** `propr deploy fly --update --app <app>` does the same without an environment file or a full redeploy; see [Deploy to Fly](../operations/deploy-fly.md#update-a-running-deployment).

**With the Fly dashboard's Deploy.** Without a fork, use **Deploy** in the app's dashboard to redeploy from `integry/propr` `main`. Fly pulls the image version now pinned in its `fly.toml`.

With a fork, keep it current with GitHub's **Sync fork** button. If the app is connected with deploy-on-push (the dashboard's GitHub deployment settings), each sync triggers a deploy. Otherwise, use **Deploy** in the dashboard. With the default config, Fly pulls the image version pinned in the updated `fly.toml`.

If the pin has changed and the release image is still being published, wait for publication and deploy again. Database migrations run on boot, and the volume keeps every secret and setting.

:::caution The `fly.toml` pin
After an update from the UI or the CLI, the Machine runs a newer image than the one your repository's `fly.toml` pins. A later **Deploy** from the Fly dashboard with the older pin puts the Machine back on the older image. Because the newer version already migrated the database, the older image refuses to start with a message naming the newer migrations and this cause, and it does not change the database. To keep the new version on future dashboard deploys, redeploy from an up-to-date integry/propr `main` (with a fork, sync it first).
:::

### Removing ProPR

Deleting the Fly app does not delete its Sprites. **The Sprites belong to your Sprites organization, not to the Fly app**, so a deleted instance's Sprites stay there (cold), keep using the organization's Sprite slots (3 on the Free Plan) and make later creates fail with `The Free plan is limited to 3 sprites`. Before you delete the app:

1. Open **Settings → Maintenance → Agent runtime** and select **Remove all Sprites of this instance**. The confirmation names how many Sprites it deletes (all named `propr-<marker>-*`, the prefix shown there and in the wizard). It refuses while an agent run is using a Sprite, and deletes nothing if the count changed since you confirmed. The same action is `POST /api/admin/sprites/remove` with `{ "count": <n> }` from `GET /api/admin/sprites`.
2. Or, if the instance is already gone, delete the Sprites named `propr-<marker>-*` in the [Sprites dashboard](https://fly.io/dashboard/personal/sprites) of the token's organization.

Then delete the app; Fly deletes its Machines and volume with it. With the Fly Machines runtime, also delete the agent app (`<app>-agents`). Agent Machines are destroyed after each run, but the app and its deploy token remain.

### Dashboard launch compared with `propr deploy fly`

| | Dashboard launch | `propr deploy fly` |
| --- | --- | --- |
| Needs | A browser (a fork is optional) | `flyctl`, the ProPR CLI, an environment file |
| Image | Released `propr/app` image pinned in `fly.toml` | Released `propr/app` image, or `--image` |
| Machine layout | One container: ProPR plus Redis (Valkey) with the same persistence flags | Separate app and Redis containers in one Machine (plus optional tunnel or Docker) |
| Generated secrets | On first boot, stored on the volume | By the CLI, stored as Fly secrets |
| GitHub App | The shared ProPR App through ProPR Connect (default; relay token enrolled in the wizard), or your own App created with the manifest flow | ProPR Connect (relay token enrolled with your `propr login` token), or your own App from the env file |
| Browser sign-in | GitHub device flow with the ProPR App, or OAuth with your own App | [Device flow, managed tunnel, or GitHub OAuth](../operations/deploy-fly.md#browser-sign-in) |
| Agent runtime | Sprites or Fly Machines, chosen and checked in the wizard | `--agent-runtime` and the env file; also legacy Docker |
| Idle shutdown | On by default at 15 minutes. The ProPR App path registers the Connect wake URL during setup. | On by default at 15 minutes with an app-scoped stop token. Use `--no-idle-shutdown` to keep the Machine running. |
| Machine memory | 512 MB plus 512 MB swap; `fly scale memory 1024` for more | 1 GB |
| Updates | **Settings → About & updates**, or redeploy from the dashboard (or sync your fork) | **Settings → About & updates**, `propr deploy fly --update`, or rerun `propr deploy fly` |

Both use the same env, health check, volume, CPU and stop settings. The dashboard launch defaults to 512 MB plus swap, and the CLI defaults to 1 GB. The released-image config and the build-from-source config are generated from the CLI's builders with `npx tsx packages/cli/scripts/render-fly-launch-toml.ts`.

## Deploy the Machine

> **Fly.io support is in beta**, including Fly deployment and the Sprites and Fly Machines runtimes. See [runtime capabilities](../architecture/agent-runtime.md) and [share feedback](https://github.com/integry/propr/issues).

Install the ProPR CLI and sign in with `fly auth login`. Choose an available app name and a private environment file (mode 0600) with one literal `NAME=value` per line.

```bash
export APP=my-propr ORG=personal REGION=iad RUNTIME=sprites
export ENV_FILE=/absolute/private/path/fly.env
```

Set `PROPR_ADMIN_USERS` to your GitHub login or a comma-separated list of administrator logins. For Sprites, the CLI defaults to `WORKER_CONCURRENCY=2` and `PROPR_SPRITES_MAX=2`. Change the Sprite task pool size in **Settings → Maintenance → Agent runtime**. The CLI generates a session secret and a system task secret on first deploy and keeps both on redeploys.

- **Your own GitHub App.** Add `GH_APP_ID`, `GH_INSTALLATION_ID`, `PROPR_GH_PRIVATE_KEY_B64` (single-line base64 PEM) and `GH_WEBHOOK_SECRET` to the file. For browser sign-in add `GH_OAUTH_CLIENT_ID` and `GH_OAUTH_CLIENT_SECRET`, with callback `https://<app>.fly.dev/api/auth/github/callback`. Install the App on the repository with [ProPR’s GitHub permissions](../operations/github-auth.md#create-your-own-app). Set its signed JSON webhook to `https://<app>.fly.dev/webhook` and subscribe to issue and pull request events. The CLI mounts the key at `/etc/propr/github-app.pem` and selects direct webhook intake.
- **Shared ProPR App without a tunnel.** Install the shared ProPR App on the repository and sign in with `propr login`. The CLI enrolls a relay token, and browsers sign in at `https://<app>.fly.dev` with [GitHub device sign-in](../operations/github-auth.md#device-sign-in): no OAuth App is needed.
- **ProPR Connect.** Install the shared ProPR App on the repository, sign in with `propr login` and pass the Connect tunnel flags when deploying. The CLI can enroll the relay token and configure browser sign-in and event delivery. [GitHub relay and Connect](../operations/deploy-fly.md#github-relay-and-connect)

For **Sprites**, add your organization's `SPRITES_TOKEN` (or `PROPR_SPRITES_TOKEN`) to the file. For **Fly Machines**, set `RUNTIME=fly-machines` in your shell and add the separate agent app name (`PROPR_FLY_APP`), its deploy token (`PROPR_FLY_API_TOKEN`) and the unified agent image digest (`PROPR_FLY_IMAGE`) to the file. On the Free Plan, also add `PROPR_FLY_MACHINES_MAX=2` (3 Machines minus the control plane; subtract other apps' Machines too). [Fly Machines runtime requirements](../architecture/agent-runtime.md#fly-machines)

Both runtimes support Claude Code, Codex, Antigravity CLI, OpenCode, Mistral Vibe and Pi. Goals run on both runtimes for Pi and Antigravity CLI, in steps: each step is one run, and checkpoints become commits on the goal's draft PR. Pause, input and model changes end the running step (Antigravity at its next finished step); the goal then pauses, or resumes the same session or conversation with your message. Corrections apply at the next boundary, not live as on Docker. Cancel stops a Pi step at once, and an Antigravity step at its next finished step. An Antigravity goal started on Docker continues on Docker, where its conversation is kept. Claude Code and Codex goals still need Docker: their boundary-mode steps on Sprites and Fly Machines are not enabled until they have been verified on real runs. For restricted outbound networking on Fly, choose Sprites.

Instance runtime packages (Settings → Agent runtime packages) are installed on each Sprite when it is provisioned, and changing the list replaces warm Sprites. On Fly Machines, the first run after the list changes builds a derived agent image with the packages installed: a short-lived `propr-build-*` Machine in the agent app runs `apt-get`, and the worker pushes the result to `registry.fly.io/<agent-app>:propr-packages-<hash>`. Every later run with the same list and agent image starts from that image's digest with nothing to install, on any worker; a changed list or a new `PROPR_FLY_IMAGE` builds a new one. `PROPR_FLY_API_TOKEN` therefore needs push access to the agent app's repository. If the image cannot be built, the run installs the packages at Machine start instead. Package names are checked against the agent image's Debian package index when the list is saved, and again before a derived image build, a fallback start-time install and a new Sprite, so a misspelled name is refused without starting a Machine or Sprite. A derived image or warm Sprite already built with the list keeps being used even if the archive later drops a name or pinned version. Old `propr-packages-*` tags are not deleted automatically. [Derived Fly images](../architecture/agent-runtime.md#derived-fly-images) For tools a single repository needs, install them in `.propr/setup.sh` instead, which runs before every run on both runtimes. [Runtime packages per runtime](../architecture/agent-runtime.md#runtime-packages)

For headless Claude, optionally add `CLAUDE_SETTINGS_B64` to the file. Use single-line base64 of a settings JSON containing an `env` object with a dedicated `ANTHROPIC_API_KEY`. You can skip this and set up credentials in the Web UI after deployment instead, see [Agent credentials](#agent-credentials).

```bash
propr deploy fly --app "$APP" --org "$ORG" --region "$REGION" \
  --agent-runtime "$RUNTIME" --env-file "$ENV_FILE" --repo owner/repo
```

With `--repo`, the CLI waits for the API after deployment and adds the repository using the GitHub credentials from `propr login` or `GH_TOKEN`. Use an instance administrator’s credentials. Pass multiple repositories after `--repo`, or add them later in **Repositories** or with `propr remote "https://$APP.fly.dev"` followed by `propr repo add owner/repo`. Existing entries keep their saved settings.

The CLI uses its launcher manifest’s app image. When testing an unreleased checkout, pass `--image` with a published control-plane image built from that checkout.

### Sleep when idle with the CLI

Idle shutdown is **on by default** after 15 minutes without work. Use `--idle-shutdown <after>` to set a different duration or `--no-idle-shutdown` to keep the Machine running. The flyctl backend creates an app-scoped stop token. With the Machines API backend, create one with `fly tokens create deploy --app "$APP"` and pass it using `--machine-stop-token`.

Direct webhooks wake the Machine, and ProPR requests redelivery from the GitHub App’s delivery history after a cold start. Polling keeps the Machine awake. If you deploy with ProPR Connect, register `https://<app>.fly.dev/wake` as the instance’s Connect wake target so GitHub events can wake it. The relay must acknowledge the wake hint before the Machine stops and replay events after it reconnects. [Idle shutdown and wake](../operations/idle-shutdown.md#how-it-wakes)

### Add secrets after deployment

For credentials such as the Sprites token, the Fly Machines deploy token or the GitHub OAuth client secrets, add the entries to your private environment file and rerun the deploy command above. You can also pass a runtime token to that full deploy without putting its value on the command line:

```bash
propr deploy fly --app "$APP" --env-file "$ENV_FILE" --sprites-token-file "$SPRITES_TOKEN_FILE"
```

Keep the original deployment options. For Fly Machines instead, use `--agent-fly-token-file` with the **agent app's** deploy token. These options read one line from a private file; use `-` for a pipe or stdin redirection. On Unix, the file must belong to the user running the command and have no group or other permissions (`chmod 600`); a symlink is allowed only if its opened target meets those checks. On Windows, use a file restricted to your account, since the CLI does not inspect Windows access-control lists. The file-supplied value takes precedence over the existing runtime token mapping. This does not change how the CLI signs in to Fly to deploy its control plane.

If you set a secret directly on the control-plane app, rerun `propr deploy fly` with the same app and deployment options. Use the environment file from the original deploy and update any entries there that would overwrite the secrets you just set. A restart or `--update` alone does not add a new secret mapping.

The redeploy reads the names from `fly secrets list` and adds the corresponding environment variable mappings to the ProPR app container. A standard shared ProPR App deployment can reuse its enrolled token and deploy-managed relay URL without `propr login`. Pass `--relay` to enroll a replacement token. If you set `PROPR_GH_RELAY_URL` in your environment file, keep it there for device sign-in. For a custom relay, also keep `PROPR_GH_DEVICE_CLIENT_ID` in the file.

Fly can report a new secret as **Deployed** before that mapping exists. After redeploying with a Sprites token, verify it by running an agent configured for Sprites.

### Install headless Claude credentials

If you supplied `CLAUDE_SETTINGS_B64`, run this after deployment for the Claude agent with ID `claude`. It writes the settings to the managed credential directory on the mounted volume, where they survive idle stops and restarts. The SSH command prints the installed file’s byte count. After rotating the secret, follow [Add secrets after deployment](#add-secrets-after-deployment) and then run the SSH command again.

```bash title="Install headless Claude settings"
setup=$(base64 <<'JS' | tr -d '\n'
import { chmod, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { getManagedAgentConfigPath, getManagedAgentConfigRelativePath } from '@propr/shared';

const config = getManagedAgentConfigPath('claude', 'claude');
const dir = join(process.env.PROPR_MANAGED_CREDENTIALS_DIR, getManagedAgentConfigRelativePath(config));
const settings = Buffer.from(process.env.CLAUDE_SETTINGS_B64 || '', 'base64');
if (!settings.length) throw new Error('CLAUDE_SETTINGS_B64 decoded to empty settings');

await mkdir(dir, { recursive: true, mode: 0o700 });
await chmod(dir, 0o700);
const file = join(dir, 'settings.json');
const temp = join(dir, `.settings-${randomUUID()}`);
try {
  await writeFile(temp, settings, { flag: 'wx', mode: 0o600 });
  await rename(temp, file);
} finally {
  await rm(temp, { force: true });
}
const { size } = await stat(file);
if (!size) throw new Error('Installed Claude settings.json is empty');
console.log(size);
JS
)
flyctl ssh console --app "$APP" --container app -C "sh -c 'cd /usr/src/app && echo $setup | base64 -d | node --input-type=module'"
```

### Agent credentials

A Fly instance has no Docker daemon, so agent credentials are set up in one of two ways in **Settings → Agents**. Both write to the agent's managed credential directory on the mounted volume, which both runtimes read.

- **Paste a key or token.** When adding the agent, choose **Paste a key or token**: an Anthropic API key or a `claude setup-token` token for Claude Code, an OpenAI API key or a copied `~/.codex/auth.json` for Codex. To change it later, open **Edit** on the agent card. The value is never shown again, only that it is set and its last four characters. [Paste credentials](../features/agents-and-models.md#paste-credentials-instead-of-logging-in)
- **Log in interactively.** Choose **Log in to a new account**, or **Log in** on the agent card. The login CLI runs on the agent runtime: on a Sprite with `--agent-runtime sprites`, or on an ephemeral `propr-login-*` Machine from `PROPR_FLY_IMAGE` with `--agent-runtime fly-machines`. A new Sprite takes a few minutes to provision. When the login finishes, ProPR copies the login files into the agent's store and deletes the Sprite or Machine. Sprites logins have a dedicated slot. Fly Machines logins share the `PROPR_FLY_MACHINES_MAX` limit. A login waits up to 30 seconds for its slot. [Interactive login without Docker](../features/agents-and-models.md#interactive-login-without-docker)

The agent card then shows **Ready** when the runtime token is valid, the CLI version or agent image resolves and the agent has a credential. It never prepares a local agent image on these instances.

### Verify an issue run

1. Confirm that `https://<app>.fly.dev/health` returns HTTP 200.
2. Configure at least one agent. In **Settings → Agents**, add an agent, choose its alias and default model, paste a key or token or sign in to the provider (see [Agent credentials](#agent-credentials)) and enable the agent. For headless Claude setup with `CLAUDE_SETTINGS_B64`, use the MCP tool `create_agent_configuration` with agent ID `claude` to use the settings installed on the volume. Set an alias, supported models and a default model you can access. New MCP configurations start disabled, so call `update_agent_configuration` with `enabled: true`.
3. Apply `llm-<alias>` to a small issue to select that agent’s default model (for example, `llm-claude` for alias `claude`), then add the `AI` trigger label. Check that its PR contains the requested edit and that the task’s compute usage names the selected runtime.

To check idle wake, close the UI, wait until `fly machine list --app "$APP"` shows `stopped`, then apply the same labels to another issue. Use Fly’s Machine list to observe the transition to `started`. Visiting the instance yourself would also wake it.

When tearing down an installation with idle shutdown enabled, find the ID of the stop token (named `propr idle stop` when created by the CLI) with `fly tokens list --app "$APP"` and run `fly tokens revoke <id>` before destroying the app. The deploy token stays active after app deletion.

### Visual previews on Fly runtimes

[Visual previews](../features/visual-previews.md) need a headless browser, and video previews also need `ffmpeg`. Preview files come back from both runtimes; what differs is what each runtime provides:

- **Fly Machines.** The published `propr/agent` image includes Chromium's system libraries, the fonts it renders with and a static `ffmpeg` with libx264 from 0.9.5 on. The `ffmpeg` is a pinned, checksum-verified FFmpeg-Builds binary rather than Debian's package, which would add about 420 MiB to every Machine's image. Each repository installs its own Playwright browser build during the run, so the image does not ship a browser. Images built from `Dockerfile.agent` by the **Build Fly agent image** workflow include the same set. A custom `PROPR_FLY_IMAGE` needs them too: Chromium's system libraries (the `VISUAL_PREVIEW_APT_VERSION_PREFIXES` list in `Dockerfile.agent`) and `ffmpeg` with libx264. Without them, runs finish without previews. Adding the libraries as instance runtime packages works, but with a Docker Hub image they install again at every Machine start.
- **Sprites.** Sprite setup installs the same libraries with apt and the same static `ffmpeg` (the worker passes the `FFMPEG_STATIC_*` pins from `Dockerfile.agent`; the archive must match the pinned SHA-256), and keeps them in the clean checkpoint. The static build is x86_64 only. If either install fails, setup continues without previews. The worker logs a `ProPR Sprite setup: Warning:` line, and the next Sprite retries the install.

`propr admission` (and `GET /api/agent-run-admission`, MCP `get_agent_run_admission`) reports whether image and video previews are available on the default runtime and why not. On Sprites it shows the result of the latest Sprite setup. On Fly Machines it is judged from `PROPR_FLY_IMAGE`: a published image older than 0.9.5 reports previews unavailable, and a custom image reports them unknown with the list of what it needs.

### Extensions on Fly runtimes

Agents on Sprites and Fly Machines get these extensions:

| What the agent gets | Sprites | Fly Machines |
| --- | --- | --- |
| Skills, commands, agents and instruction files in the provider config directory | Yes | Yes |
| Repository skills, `AGENTS.md` and `CLAUDE.md` | Yes | Yes |
| Library skill bundles | Yes | Yes |
| Library URL MCP servers | Yes, through the ProPR extension gateway (over the SSH reverse forward without a public URL) | Yes, through the ProPR extension gateway |
| Library package (stdio) MCP servers | Yes, installed while the Sprite is provisioned | Yes, installed at Machine start |
| Operator catalog stdio servers | No | No |
| ProPR MCP | Yes, at the reachable URL or over the SSH reverse forward | Yes, at the reachable URL |

Package servers are installed inside the Sprite or Machine from the worker's verified install, with `npm ci` and no lifecycle scripts, so the Sprite or Machine must reach the npm registry. A Sprite is provisioned with the run's package servers before its clean checkpoint. Warm Sprites are kept per package-server set: a run reuses one built for its set, and at `PROPR_SPRITES_MAX` the least recently used idle Sprite built for another set is deleted to make room. A Fly Machine installs them before the agent starts, within 10 minutes. A failed install fails the run with the end of npm's output. Runs report the install time as `packageServerInstallMs` in compute usage.

An auto-applied operator catalog stdio server is dropped from a Fly run. The task timeline and the issue or pull request comment name the dropped server. A run that adds one explicitly is refused with an error naming the server. To use them, run that agent on Docker. See [Extensions by runtime](../architecture/agent-runtime.md#extensions-by-runtime).

## Who can access the work

You control the Fly organization, volume, GitHub installation and model credentials. Fly hosts the repository contents and credentials needed during a run. A cloud agent receives a scoped workspace clone and per-run provider credentials. The worker retrieves the result, handles credential refresh and publishes the PR. Sprites restore a clean checkpoint between leases. Fly Machines are destroyed after result collection. Limit GitHub installation access to intended repositories, use separate agent and control-plane tokens, and treat users who can trigger tasks as able to run code on your account. ProPR Connect can relay events and wake requests. It does not supply the agent compute.

## Nightly smoke fixture

The **Fly end-to-end smoke** GitHub Actions workflow runs on manual dispatch by default. To enable the nightly run at 04:17 UTC, set the repository variable `FLY_E2E_NIGHTLY` to `true`. Each run consumes Fly and model usage and opens an issue and a PR in the fixture repository. On the Free plan, it shares the organization’s three Machine slots and three Sprite slots with other workloads. Use a dedicated Fly organization and a disposable, initialized GitHub repository with `AI` and `llm-claude` labels, no other ProPR worker and no unrelated traffic. Set repository variables `FLY_E2E_ORG` and `FLY_E2E_REPO` (owner/name). Configure these Actions secrets:

| Secret | Fixture access |
| --- | --- |
| `FLY_E2E_TOKEN` | Fly organization token from `fly tokens create org -o <test-org>`. The workflow derives a Machine stop token locally, scoped to the disposable app and valid for at most two hours. |
| `FLY_E2E_SPRITES_TOKEN` | Test Sprites org access to create, run and delete Sprites. Not needed for a `fly-machines` run without the extensions check; with it, that run hosts its OAuth fixture on a Sprite. |
| `FLY_E2E_GITHUB_TOKEN` | Fine-grained fixture repository PAT with read and write access to Issues and Pull requests. No Contents access is required. The fixture App reads the generated file and deletes test branches. |
| `FLY_E2E_APP_ENV` | Private environment file containing `PROPR_ADMIN_USERS` (fixture administrator’s GitHub login), `GH_APP_ID`, `GH_INSTALLATION_ID`, `PROPR_GH_PRIVATE_KEY_B64` and `CLAUDE_SETTINGS_B64` containing the test account’s API-key settings described above. For the other agents see [Agent input](#agent-input) |
| `FLY_E2E_APP_ENV_EXTRA` | Optional. More `KEY=value` lines in the same format, for example `VIBE_ENV_B64=…` and `OPENCODE_CONFIG_B64=…`, appended to `FLY_E2E_APP_ENV` wherever the workflow reads the app env: the credential-key check and the env file passed to the deployed instance. GitHub can't show or append to a secret, so this adds keys without rewriting `FLY_E2E_APP_ENV`. Its values are masked in the log, and a key that is already in `FLY_E2E_APP_ENV` fails the run. Empty or unset, only `FLY_E2E_APP_ENV` is used. |
| `FLY_E2E_GH_OAUTH_CLIENT_ID` | The fixture GitHub App’s client ID. The workflow writes it to the env file as `GH_OAUTH_CLIENT_ID` so `propr deploy fly` has a browser sign-in method. |
| `FLY_E2E_GH_OAUTH_CLIENT_SECRET` | A client secret generated in the fixture App’s settings, written as `GH_OAUTH_CLIENT_SECRET`. CI never signs in through the browser, so the App’s callback URL can stay a placeholder. |

Install a dedicated fixture GitHub App with access to read the issue and write the branch and PR. In the App registration, select **Webhook → Active**, set the placeholder URL to `https://example.invalid/webhook` and save. Under **Permissions & events → Subscribe to events**, select **Issues** and **Pull request** and save. Complete this once before running the workflow. [GitHub App registration settings](https://docs.github.com/en/apps/maintaining-github-apps/modifying-a-github-app-registration)

The nightly run uses Sprites. A manual dispatch can set the `agent_runtime` input to `fly-machines` instead. That run also creates a disposable agent app, builds and pushes `Dockerfile.agent` to it, and gives the control plane a deploy token scoped to that app.

Each run points the App webhook at the disposable Machine and sets a fresh signing secret. Before idle shutdown, it configures the runtime package `figlet`, which the agent image lacks, the same way Settings applies a package list, and records the list’s digest. The fixture issue asks for a file whose first line is the app name and whose second line is the output of `figlet -v | head -1`. After confirming delivery of the new fixture issue, the workflow waits for idle shutdown and adds the `AI` label. It reports the wake record’s redelivery count and verifies the linked PR, the figlet banner on the file’s second line, and the install log after the stop with the same digest (`Installed agent runtime packages on Sprite`, or `… at Fly Machine start` for Fly Machines). It prints that log’s `packagesDigest`, `packageCount` and `installMs`, and checks for a successful execution on the selected `compute_runtime`. Teardown restores the placeholder URL, closes the fixture issue and PR, and deletes the temporary compute, including the agent app.

### Agent input

The `agent` input (`claude`, `codex`, `vibe`, `opencode`, `antigravity` or `pi`, default `claude`; nightly runs use Claude Code) selects the agent the fixture issue runs on, through its `llm-<agent>` label. The workflow configures it as Claude is configured: an agent with ID and alias `<agent>` on its managed credential directory, with one credential file from `FLY_E2E_APP_ENV` (or `FLY_E2E_APP_ENV_EXTRA`) installed there. Every runtime then copies that file to the run as part of the agent configuration's credential store. The run adds no repository secrets.

| Agent | `FLY_E2E_APP_ENV` or `FLY_E2E_APP_ENV_EXTRA` key (single-line base64) | Installed as |
| --- | --- | --- |
| Claude Code | `CLAUDE_SETTINGS_B64` | `settings.json` with an `env` object holding `ANTHROPIC_API_KEY` |
| Codex | `CODEX_AUTH_B64` | `auth.json` (Codex's login, for example `{"OPENAI_API_KEY": "…"}`) |
| Mistral Vibe | `VIBE_ENV_B64` | `.env` with `MISTRAL_API_KEY=…` |
| OpenCode | `OPENCODE_CONFIG_B64` | `opencode.json` with a provider and its `options.apiKey` |
| Antigravity CLI | `ANTIGRAVITY_TOKEN_B64` | `antigravity-cli/antigravity-oauth-token` from an Antigravity CLI login |
| Pi | `PI_AUTH_B64` | `auth.json` with credentials for the configured Pi model’s provider |

`PROPR_E2E_<AGENT>_MODEL` in the same file overrides the agent's default model; OpenCode's must name the configured provider (for example `openrouter/…`). When the selected agent's key is missing, the run says so in its summary and skips. The step summary names the agent and the CLI version `Dockerfile.agent` pins for it, and the linked PR. Before upload, the worker log is searched for Fly token fragments (`redact_fly_tokens`) and for every credential value in the installed file; on Fly Machines the agent image the run built and the derived image are searched for those values too. A last step checks that no app, Machine or Sprite of the run is left. The fixture repository needs the `llm-<agent>` label for each agent you run.

### Extension Library check

Dispatch the workflow with the **extensions** input checked to also verify Extension Library items on the remote runtime. For nightly runs, set the repository variable `FLY_E2E_NIGHTLY_EXTENSIONS` to `true`. The check runs on the selected `agent_runtime` (Sprites or Fly Machines).

Before the idle stop, the workflow adds the `FLY_E2E_GITHUB_TOKEN` user to `PROPR_ADMIN_USERS`, claims the administrator role and calls the same API as **Settings → Extensions**. It adds six items, each auto-applied to issue tasks in the fixture repository:

- a skill bundle with one `SKILL.md` that gives a token unique to the run;
- the package MCP server `@modelcontextprotocol/server-everything` 2.3.1, pinned in the workflow by version and integrity value. The run fails if the registry resolves another integrity value. The agent calls its `echo` tool;
- four URL MCP servers, called through the ProPR extension gateway (over the SSH reverse forward on Sprites):

| Server | Endpoint | Session | Authentication |
| --- | --- | --- | --- |
| `url-stateful` | `https://mcptest.io/fixtures/echo/mcp` (tool `echo`, argument `message`) | stateful | none |
| `url-stateless` | `https://mcp.deepwiki.com/mcp` (tool `read_wiki_structure`) | stateless | none |
| `url-bearer` | `https://mcptest.io/fixtures/auth-bearer/mcp` (tool `echo`) | stateful | Bearer: the fixture's published token |
| `url-oauth` | a disposable OAuth server on a Fly Machine (Sprites runs) or a Sprite (Fly Machines runs) (tool `echo`) | stateful | OAuth |

The OAuth server is `.github/fly-e2e/oauth-mcp-fixture.mjs`: a minimal OAuth 2.1 authorization server and MCP endpoint with protected resource metadata, dynamic registration, PKCE, an auto-approving consent, rotating refresh tokens, 90-second access tokens (so Core refreshes them during the run) and `Mcp-Session-Id` sessions. The Free plan allows three Sprites and three Machines per organization, so the fixture runs in the pool the run's agents don't use. On a Sprites run it is a single Fly Machine (`node:22-slim` with the fixture file) in its own disposable app `propr-e2e-oauth-<run>`, reached at `https://propr-e2e-oauth-<run>.fly.dev` through the Fly proxy; with the control plane that is two of the three Machines, and the app never auto-stops, so its OAuth state lasts the run. On a Fly Machines run it is a service on a Sprite of the same name with a public URL, leaving the Machines to the agents. Either way the workflow uses the same fixture and URL checks, the step summary names the host, and a teardown step destroys the app or deletes the Sprite whatever failed. Its `/stats` endpoint reports counters only.

The Bearer server is saved with a wrong token first, and **Test connections** must report it not reachable within a minute; the workflow then stores the published token. The workflow signs in to `url-oauth` without a browser through the Settings API: **Check sign-in** (`/oauth/check`), **Connect** (`/oauth/start`), the fixture's consent redirect and ProPR's callback, in one cookie session. A final **Test connections** must report each URL server reachable with the session mode and authentication in the table. A Sprites or Fly Machines run checks the same four.

In this mode the fixture issue asks for an eight-line file: the app name, the `figlet` banner, the skill token, the package server's `echo` output (`Echo: MCP-OK-<run>`), the stateful echo (`URL-STATEFUL-OK-<run>`), `URL-STATELESS-OK-<run>` when the DeepWiki call returned a non-empty result, the Bearer echo (`URL-BEARER-OK-<run>`) and the OAuth echo (`URL-OAUTH-OK-<run>`). The verify step checks all eight lines. It also finds the `Extension Library items applied to this run` log record with `skills` and `packageServers` of at least 1 and `urlServers=4`, and the matching `Installed package MCP servers on Sprite` record (`… at Fly Machine start` on Fly Machines). For the URL servers it requires an `Opened extension URL MCP upstream session` record per server with the expected session mode and authentication, a `Closed extension URL MCP upstream session` record per server with at least one tool call (and the `DELETE` sent for stateful sessions), and fixture statistics showing at least one token refresh, the OAuth echo and a deleted session. The step summary shows `extensionDigest`, `packageServersDigest`, the install time and a table of each URL server's session mode, authentication, tool calls and token refreshes.
