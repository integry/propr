# Fly Machines

The **Fly Machines** plugin (`fly-machines`) adds an **ephemeral** runner
type: for each run, ProPR starts the agent image as a one-off Fly Machine with
a one-run join token in its environment. The image's entrypoint runs
`propr runner run --ephemeral`; the runner joins, runs that one run and exits,
and Fly destroys the Machine (`restart: no`, `auto_destroy`). ProPR still
calls `destroy` when the run ends and reaps orphans with `list`.

It is the reference example of an `ephemeral` runner provider (see
[Runner providers](../../../docs/docs/plugins/authoring.md#runner-providers)).

What it never does:

- It never gives the Machine more than the ephemeral runner's environment
  (`PROPR_RUNNER_URL`, `PROPR_RUNNER_TOKEN`, `PROPR_RUNNER_EPHEMERAL=1`). The
  token is a one-time enrolment token of a `kind=ephemeral` runner: one run,
  expiring with the runner's join timeout. The runner removes it from its
  environment once joined and keeps its key in a private temporary directory;
  nothing writes or prints it. No `files` or `mounts` are added to the Machine.
- It never exposes the Machine: no services, so nothing is public; the
  runner dials out to the instance.
- It never touches a Machine it did not create for this instance: each
  Machine's metadata carries `propr-instance`, `propr-provisioning-id`,
  `propr-runner` and `propr-plugin=fly-machines`; `list` filters by the plugin
  and the instance, and `status` and `destroy` check the provisioning id first.
- It calls only `api.machines.dev`.
- It does not price runs. Fly publishes compute rates on its pricing page, but
  the Machines API returns none, and the plugin does not scrape the page. If
  API-backed pricing becomes mandatory, the fallback is ECS Fargate `RunTask`
  with the AWS Price List API, not a change to this plugin.

## Files

| File | What |
| --- | --- |
| `manifest.json` | The `machine` runner provider, its settings and the deploy token connection. |
| `handlers.ts` | `provision`, `status`, `destroy` and `list`. |
| `fly.ts` | The Machines API calls. |
| `fixtures/` | Machines API answers the tests use. |

## Setup

1. Create a **dedicated Fly app** for ProPR's runners (`fly apps create
   propr-runners`). Give it no services and no public IP addresses.
2. Create a deploy token of that app: `fly tokens create deploy -a
   propr-runners`. It manages that app's Machines only.
3. Make sure Fly can pull the agent image (`PROPR_REMOTE_RUNNER_IMAGE`, by
   digest): a public registry, or Fly's registry after `fly auth docker`.
4. In ProPR, open **Plugins**, choose **Fly Machines** and install it. Approve
   the `runners.provision` permission: the plugin starts billable Machines
   that receive repository and agent credentials over the runner connection.
5. Under **Connections**, paste the deploy token as printed.
6. Set `PROPR_RUNNER_INSTANCE_URL` (or `API_PUBLIC_URL`) to the URL Machines
   reach the instance at (on Fly, the runner port, `https://<app>.fly.dev:8443`).
7. Create a runner of kind `plugin` in the runner settings:

   ```json
   { "id": "fly", "kind": "plugin", "limit": 4, "settings": {
       "plugin": "fly-machines", "provider": "machine",
       "maxMachines": 4, "joinTimeoutSeconds": 300,
       "provider.app": "propr-runners", "provider.region": "fra",
       "provider.image": "registry.fly.io/propr-runners@sha256:…",
       "provider.cpus": 2, "provider.memoryMb": 4096 } }
   ```

8. Enable the plugin.

## Permissions

| Permission | Why |
| --- | --- |
| `runners.provision` | Start and destroy runner Machines in the Fly app. |

## Settings

The plugin has no plugin-wide settings. Runner settings (`provider.<key>`):

| Setting | Default | Meaning |
| --- | --- | --- |
| `app` | (required) | The dedicated Fly app the Machines run in. |
| `image` | (required) | The agent image by digest. |
| `region` | empty | Fly region code, such as `fra`; empty lets Fly choose. |
| `cpuKind` | `shared` | `shared` or `performance`. |
| `cpus` | `2` | CPUs per Machine. |
| `memoryMb` | `4096` | Memory per Machine, a multiple of 256. |

## Smoke-test checklist

Run these against a real Fly.io organization, in a dedicated smoke-test app,
before the plugin ships, and record the result in the pull request. Confirm
access to the approved test account before creating anything.

- [ ] `npm run plugins:check`, `npm run lint -w @propr/plugins` and
      `npx tsx --test packages/plugins/test/fly-machines.test.ts` pass.
- [ ] Install, connect and enable the plugin on a test instance; the Plugins
      page shows no enable blockers.
- [ ] A waiting run makes the instance call `provision`; the handler returns
      the Machine id in well under 30 seconds, without waiting for the join.
- [ ] `fly machine status <id> -a <app>` shows the four `propr-*` metadata
      keys, `restart: no`, `auto_destroy: true` and no services.
- [ ] The Machine's process runs as uid 0 (`processes[].user: root`): the
      runner starts with `--ephemeral` instead of refusing.
- [ ] The runner joins, runs exactly one run, exits, and Fly destroys the
      Machine; ProPR's `destroy` of the destroyed Machine succeeds.
- [ ] **No token logged:** `fly logs -a <app>` for the Machine shows no
      `prre_…` token; the run's output shows none either.
- [ ] **No token persisted:** in a run, `grep -r prre_ / --exclude-dir=proc`
      inside the guest finds nothing, and `/proc/1/environ` of the runner no
      longer holds it after the join.
- [ ] The token cannot be reused: enrolling with it again answers 401.
- [ ] A Machine started by hand in the app, and one whose metadata names
      another `propr-instance`, are not listed and never destroyed.
- [ ] Stopping the worker mid-run and restarting it: `list` finds the
      orphaned Machine and it is destroyed.
- [ ] A wrong token fails `provision` with a message that says to set the
      deploy token; disabling the plugin stops new Machines.
- [ ] Disable and uninstall the plugin: no Machine is left in the app.

## Documentation

- [Fly Machines plugin page](../../../docs/docs/plugins/fly-machines.md)
- [Writing an official plugin](../../../docs/docs/plugins/authoring.md)
- [Plugins: the manifest format](../../../docs/docs/features/plugins.md)
- [Machines API](https://docs.fly.io/machines/api/)
- [Fly.io pricing](https://fly.io/docs/about/pricing/)
