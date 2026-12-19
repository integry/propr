# Hetzner Cloud

The **Hetzner Cloud** plugin (`hetzner-cloud`) adds a **host** runner type:
ProPR creates a Hetzner Cloud server from a stock Ubuntu image when runs wait
for the runner, and deletes it when it has been idle. The server's boot script
installs Docker, pulls the agent image and joins the instance with
`propr runner join`, then runs the joined runner as a systemd service that
holds several runs.

It is the reference example of a `host` runner provider (see
[Runner providers](../../../docs/docs/plugins/authoring.md#runner-providers)).

What it never does:

- It never puts the enrolment token in the server's user data. cloud-init
  keeps user data on disk and the metadata service keeps serving it, so the
  boot script carries only a **one-time bootstrap code**. The script's first
  step redeems the code at the instance (`POST /api/runners/bootstrap`) for
  the token, keeps it in a shell variable and passes it to `propr runner join`
  in that process's environment only. The runner stores its own key and
  identity in `/var/lib/propr-runner`, as any joined runner does.
- It never prints the code or the token: the script sends its output to the
  root-only `/var/log/propr-runner-boot.log` instead of the console, and never
  runs with `set -x`.
- It never touches a server it did not create for this instance: every server
  is labelled `propr-instance`, `propr-provisioning-id`, `propr-runner` and
  `propr-plugin=hetzner-cloud`; `list` selects by the instance and plugin
  labels, and `status` and `destroy` check the provisioning label first.
- It calls only `api.hetzner.cloud`. The server itself reaches the instance,
  the Ubuntu and NodeSource package mirrors, npm and the agent image registry.

## Files

| File | What |
| --- | --- |
| `manifest.json` | The `server` runner provider, its settings and the API token connection. |
| `handlers.ts` | `provision`, `status`, `destroy`, `list`, `price` and the setting choices. |
| `hetzner.ts` | The Hetzner Cloud API calls. |
| `bootScript.ts` | The boot script template (cloud-init user data) and its renderer. |
| `fixtures/` | Hetzner API answers the tests use. |

## Setup

1. In the Hetzner Cloud Console, create a **project for ProPR's runners
   only**, and in it a **Read & Write** API token (Security, API tokens). The
   token can manage every server in the project.
2. In ProPR, open **Plugins**, choose **Hetzner Cloud** and install it.
   Approve the `runners.provision` permission: the plugin starts billable
   servers that receive repository and agent credentials over the runner
   connection.
3. Under **Connections**, enter the API token.
4. In **Settings**, set **Maximum servers** (default 10, across every Hetzner
   runner of this instance) and **USD per EUR** (Hetzner prices are in euros).
5. Set `PROPR_RUNNER_INSTANCE_URL` (or `API_PUBLIC_URL`) to the URL servers
   reach the instance at, and `PROPR_REMOTE_RUNNER_IMAGE` to the agent image
   by digest.
6. Create a runner of kind `plugin` in the runner settings:

   ```json
   { "id": "hetzner", "kind": "plugin", "limit": 8, "settings": {
       "plugin": "hetzner-cloud", "provider": "server",
       "maxMachines": 4, "runsPerMachine": 2, "minWarm": 0,
       "idleSeconds": 900, "joinTimeoutSeconds": 900,
       "provider.location": "fsn1", "provider.serverType": "cx42",
       "provider.cliVersion": "0.9.4",
       "provider.agentImage": "ghcr.io/example/propr-agent@sha256:…" } }
   ```

   The maximum servers of one runner is its `maxMachines`; its idle time is
   `idleSeconds`. Give `joinTimeoutSeconds` room for the boot script (package
   installs take a few minutes).
7. Enable the plugin.

## Permissions

| Permission | Why |
| --- | --- |
| `runners.provision` | Create and delete runner servers in the Hetzner project. |

## Settings

Plugin settings:

| Setting | Default | Meaning |
| --- | --- | --- |
| `maxServers` | `10` | The most servers this instance has at once across every Hetzner runner; 0 for no plugin limit. |
| `usdPerEur` | `1.1` | Converts the API's euro prices to the US dollars run costs are in. |

Runner settings (`provider.<key>`):

| Setting | Default | Meaning |
| --- | --- | --- |
| `location` | (required) | Hetzner location, such as `fsn1`, `nbg1`, `hel1`, `ash`, `hil`, `sin`. |
| `serverType` | (required) | An x86 Hetzner server type, such as `cx42`. Choose a type that lists the runner's location; the agent image requires `linux/amd64`, so Arm types are not supported. |
| `image` | `ubuntu-24.04` | The stock image the server starts from. |
| `agentImage` | empty | The agent image pulled at boot; empty leaves the pull to `propr runner join`. |
| `cliVersion` | `latest` | The `propr-cli` version installed to join; pin it to the instance's version. |

The server type choices list non-deprecated locations next to each x86 type.
Before creating a server, ProPR checks the exact type and location again.
Already configured types can be used until Hetzner's published retirement
date for that location. An unavailable combination is refused before create;
capacity can still change after the check, in which case Hetzner can refuse
the request and ProPR treats capacity refusals as retryable.

## Price

`price` reads the server type's hourly price in the runner's location from
`GET /v1/server_types` (the API's `prices[].price_hourly.net`, euros without
VAT) and converts it at **USD per EUR**.

## Smoke-test checklist

Run these against a real Hetzner Cloud project before the plugin ships, and
record the result in the pull request. Confirm access to the approved test
project before creating anything.

- [ ] `npm run plugins:check`, `npm run lint -w @propr/plugins` and
      `npx tsx --test packages/plugins/test/hetzner-cloud.test.ts` pass.
- [ ] Install, connect and enable the plugin on a test instance; the Plugins
      page shows no enable blockers and the runner's Location and Server type
      choices load from the API.
- [ ] A waiting run makes the instance call `provision`; the handler returns
      the server id in well under 30 seconds, without waiting for boot.
- [ ] The server in the Cloud Console carries the four `propr-*` labels and
      is named `propr-prv-…`.
- [ ] **Bootstrap handoff:** the server's user data (Cloud Console, or
      `/var/lib/cloud/instance/user-data.txt` on the server) holds a
      `prbc_…` code and no `prre_…` token; redeeming that code again with
      `curl` answers 401 once the server has booted.
- [ ] **No token on disk or console:** on the server,
      `grep -r prre_ /var/lib/cloud /var/log /root /etc /var/lib/propr-runner`
      finds nothing, and the server's console output (Cloud Console, Console)
      shows no code or token.
- [ ] The runner joins, `propr runner status` on the server shows it
      connected, and a run completes on it.
- [ ] A container on the server cannot reach `169.254.169.254`.
- [ ] `status` reports `starting` while booting and `running` afterwards.
- [ ] After the idle time the instance calls `destroy` and the server is
      deleted; `destroy` of an already deleted server succeeds.
- [ ] A server created by hand in the project, and one labelled with another
      `propr-instance`, are not listed and never deleted.
- [ ] `price` returns the Console's hourly price for the type and location,
      converted at the configured rate.
- [ ] A wrong token fails `provision` with a message that says to set a
      Read & Write token; disabling the plugin stops new servers.
- [ ] Disable and uninstall the plugin: no server is left in the project.

## Documentation

- [Hetzner Cloud plugin page](../../../docs/docs/plugins/hetzner-cloud.md)
- [Writing an official plugin](../../../docs/docs/plugins/authoring.md)
- [Plugins: the manifest format](../../../docs/docs/features/plugins.md)
- [Hetzner Cloud API reference](https://docs.hetzner.cloud/reference/cloud)
- [cloud-init user data](https://cloudinit.readthedocs.io/en/latest/explanation/format.html)
