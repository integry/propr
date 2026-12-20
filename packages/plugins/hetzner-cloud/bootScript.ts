/**
 * The boot script of a Hetzner Cloud runner server: the server's cloud-init
 * user data, rendered from `BOOT_SCRIPT_TEMPLATE` by `renderBootScript`.
 *
 * On a stock Ubuntu image it installs Docker, Node.js and the ProPR CLI
 * (`propr-cli`), pulls the agent image, joins the instance with
 * `propr runner join` and installs the runner as a systemd service.
 *
 * **No enrolment token in user data.** cloud-init keeps its user data on the
 * server's disk (`/var/lib/cloud/instance/user-data.txt`) and Hetzner's
 * metadata service keeps serving it, so the script carries only a one-time
 * bootstrap code (`PluginRunnerProvisionInput.bootstrap`). Its first step
 * redeems the code at the instance (`POST /api/runners/bootstrap`) for the
 * token: from then on the copy on disk is spent. The token is held in a shell
 * variable (never exported, never in a file or a command line) and handed to
 * `propr runner join` in that one process's environment; the runner stores
 * only its own key and identity in `/var/lib/propr-runner`, as any joined
 * runner does.
 *
 * **Nothing secret on the console.** cloud-init copies a script's output to
 * the server's console; this script sends its own output to a root-only log
 * file instead, never runs with `set -x` and never prints the code or the
 * token. Containers are kept away from the metadata service (it serves user
 * data to every process on the server) with a `DOCKER-USER` rule.
 *
 * Every value is checked by `renderBootScript` against a strict pattern and
 * inserted single-quoted, so no value can change the script.
 */

export const BOOT_SCRIPT_TEMPLATE = `#!/bin/bash
# ProPR runner boot script (hetzner-cloud plugin). It holds no enrolment
# token: only a one-time bootstrap code, redeemed below for the token.
set -euo pipefail
umask 077
export HOME=/root DEBIAN_FRONTEND=noninteractive
# Output to a root-only file, not the console. Never add set -x.
exec >>/var/log/propr-runner-boot.log 2>&1

INSTANCE_URL={{instanceUrl}}
BOOTSTRAP_URL={{bootstrapUrl}}
BOOTSTRAP_CODE={{bootstrapCode}}
AGENT_IMAGE={{agentImage}}
CLI_PACKAGE={{cliPackage}}
RUNNER_HOME=/var/lib/propr-runner

step() { printf '%s propr-runner-boot: %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1"; }

# 1. Redeem the one-time code first: once redeemed, the copy cloud-init keeps
#    on disk is worthless. The token stays in this shell's memory.
step 'redeeming the bootstrap code'
response=$(printf '{"code":"%s"}' "$BOOTSTRAP_CODE" | curl -fsS --retry 5 --retry-connrefused --retry-delay 5 --max-time 30 \\
  -X POST -H 'content-type: application/json' --data-binary @- "$BOOTSTRAP_URL") || { step 'the bootstrap code was refused'; exit 1; }
unset BOOTSTRAP_CODE
token=$(printf '%s' "$response" | python3 -c 'import json, sys; print(json.load(sys.stdin)["token"])') || { step 'no token in the bootstrap answer'; exit 1; }
unset response
if [[ ! "$token" =~ ^prre_[A-Za-z0-9._-]+$ ]]; then step 'the bootstrap answer is not an enrolment token'; exit 1; fi

# 2. Docker, with containers kept away from the metadata service.
step 'installing Docker and Node.js'
apt-get update -q
apt-get install -y -q ca-certificates curl gnupg docker.io
systemctl enable --now docker
iptables -I DOCKER-USER -d 169.254.169.254 -j DROP || step 'could not add the metadata rule'
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y -q nodejs

# 3. The ProPR CLI and the agent image.
step 'installing the ProPR CLI'
npm install -g --no-fund --no-audit "$CLI_PACKAGE"
if [ -n "$AGENT_IMAGE" ]; then
  step 'pulling the agent image'
  docker pull --platform linux/amd64 "$AGENT_IMAGE"
fi

# 4. Join: the token reaches propr runner join in its environment only.
#    (join also pulls the agent image the instance names, by digest.)
step 'joining the instance'
install -d -m 700 "$RUNNER_HOME"
PROPR_RUNNER_HOME="$RUNNER_HOME" PROPR_RUNNER_TOKEN="$token" propr runner join "$INSTANCE_URL" --config-dir "$RUNNER_HOME" --no-connect
unset token

# 5. Run the joined runner as a service: it reconnects with its key, no token.
step 'starting the runner service'
propr runner install --system --config-dir "$RUNNER_HOME"
systemctl daemon-reload
systemctl enable --now propr-runner.service
step 'done'
`;

export interface BootScriptValues {
  instanceUrl: string;
  bootstrapUrl: string;
  bootstrapCode: string;
  /** Empty to leave the pull to `propr runner join`. */
  agentImage: string;
  /** `propr-cli` or `propr-cli@<version>`. */
  cliPackage: string;
}

const HTTP_URL = /^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~%/-]*)?$/;
const PATTERNS: Record<keyof BootScriptValues, RegExp> = {
  instanceUrl: HTTP_URL,
  bootstrapUrl: HTTP_URL,
  bootstrapCode: /^prbc_[A-Za-z0-9_-]{16,128}$/,
  agentImage: /^(?:[a-z0-9][a-z0-9._/:-]{0,254}(?:@sha256:[a-f0-9]{64})?)?$/,
  cliPackage: /^propr-cli(?:@[A-Za-z0-9.+-]{1,64})?$/,
};

/** A value as a single-quoted shell word. Values are already restricted to characters without quotes. */
const quoted = (value: string) => `'${value}'`;

/** The boot script with `values` in place; throws when a value does not have its expected shape (the message names the value, never repeats it). */
export function renderBootScript(values: BootScriptValues): string {
  for (const key of Object.keys(PATTERNS) as (keyof BootScriptValues)[]) {
    if (!PATTERNS[key].test(values[key])) throw new Error(`The boot script's ${key} has an unexpected shape`);
  }
  return BOOT_SCRIPT_TEMPLATE.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => quoted(values[key as keyof BootScriptValues]));
}
