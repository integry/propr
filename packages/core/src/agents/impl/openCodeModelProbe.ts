import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentConfig } from '../types.js';
import { AGENT_WORKSPACE_PATH, AgentRunSpecBuilder } from '../runtime/agentRunSpec.js';
import { runAgent } from '../runtime/registry.js';
import { toProprOpenCodeExternalModelId } from './openCodeModelIds.js';
import { openCodeEnvVarRejection } from './openCodeEnvForwarding.js';

const CONFIG = '/home/node/.config/opencode';
const DATA_SOURCE = '/home/node/.local/share/opencode-source';
const DATA_HOME = '/tmp/propr-opencode-models-data';
const TIMEOUT_MS = 55_000;
const MAX_OUTPUT = 1024 * 1024;
// Provider IDs and model IDs, including nested IDs (e.g. OpenRouter).
const MODEL = /^[\w][\w.-]{0,80}\/[\w][\w./:@+~-]{0,220}$/;
const PROVIDER_KEY = /(?:_API_?KEY|_AUTH_TOKEN|_ACCESS_TOKEN)$/i;
const CONTROL_PLANE = /^(?:PROPR|GH|GITHUB|FLY|SPRITES|SSH|OPENCODE_AUTH)_/i;

// Only a fixed catalog command, no repository/agent workflow. OpenCode 2
// uses a private service so no instance-wide service file is created;
// 1.x does not support --standalone. The broker supplies a private source
// store; these copies remain in the guest and nothing is sent back.
const DISCOVER = `
set -eu
umask 077
mkdir -p "$XDG_DATA_HOME/opencode"
for file in auth.json account.json; do
  source="${DATA_SOURCE}/$file"
  # The broker also supports file logins nested under the config directory.
  # The separate data copy wins for each file, including an empty auth.json.
  if [ ! -e "$source" ]; then source="${CONFIG}/xdg-data/opencode/$file"; fi
  [ ! -f "$source" ] || cp -- "$source" "$XDG_DATA_HOME/opencode/$file"
done
cd "$XDG_DATA_HOME"
version="$(opencode --version </dev/null)"
case "$version" in
  1.*|"opencode v1."*) exec opencode models </dev/null ;;
  *) exec opencode models --standalone </dev/null ;;
esac
`;

export class OpenCodeModelProbeError extends Error {
    constructor(message: string, readonly status: 409 | 502 | 504 = 502) {
        super(message);
        this.name = 'OpenCodeModelProbeError';
    }
}

export interface OpenCodeModelProbeStores { config: string; data?: string }

/** Existing provider key settings may select models. Do not copy launch
 * controls, application credentials or arbitrary environment variables. */
function addProviderKeys(builder: AgentRunSpecBuilder, vars: AgentConfig['envVars']): void {
    for (const [key, value] of Object.entries(vars ?? {})) {
        if (PROVIDER_KEY.test(key) && !CONTROL_PLANE.test(key) && !openCodeEnvVarRejection(key, value)) {
            builder.env(key, value);
        }
    }
}

export function buildOpenCodeModelProbeSpec(config: AgentConfig, stores: OpenCodeModelProbeStores) {
    const builder = new AgentRunSpecBuilder({
        agentType: 'opencode', image: config.dockerImage, alias: config.alias, name: `propr-opencode-models-${randomUUID()}`,
        stdin: false,
        workspace: { mode: 'none', hostPath: '', containerPath: AGENT_WORKSPACE_PATH, readOnly: true },
        // Both existing remote runtimes enforce an isolated network namespace
        // for workspace-free probes. Catalog discovery is not a provider API call.
        network: { mode: 'none', name: 'none' },
    });
    addProviderKeys(builder, config.envVars);
    builder.env('OPENCODE_CONFIG_DIR', CONFIG)
        .env('OPENCODE_CONFIG_PROJECT_DISABLE', '1')
        .env('OPENCODE_DISABLE_CLAUDE_CODE', '1')
        .env('OPENCODE_DISABLE_EXTERNAL_SKILLS', '1')
        .env('XDG_DATA_HOME', DATA_HOME)
        .env('NO_COLOR', '1')
        .credentialBind(stores.config, CONFIG, true, { provider: 'opencode', store: 'config', perRun: true });
    if (stores.data) builder.credentialBind(stores.data, DATA_SOURCE, true, { provider: 'opencode', store: 'data', perRun: true });
    return builder.command('/bin/bash', '-c', DISCOVER).build();
}

async function ensureFileBasedLogin(stores: OpenCodeModelProbeStores): Promise<void> {
    // The remote broker currently transports file-based logins. A native
    // OpenCode database can contain private sessions as well as an
    // authoritative credential table; never upload it or fall back to a
    // leftover auth.json after a 2.x logout. Refuse rather than returning a
    // misleading free-only catalog. Includes the supported nested data path.
    for (const path of [stores.data && join(stores.data, 'opencode.db'), join(stores.config, 'xdg-data/opencode/opencode.db')]) {
        if (!path) continue;
        try {
            await lstat(path);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
            throw new OpenCodeModelProbeError('OpenCode’s saved credential store could not be checked. Verify the configured OpenCode credential paths.', 409);
        }
        throw new OpenCodeModelProbeError('This OpenCode credential store contains a database. Remote discovery supports file-based OpenCode logins only; use a Docker-backed instance to list models from this store.', 409);
    }
}

export async function runRemoteOpenCodeModelProbe(
    config: AgentConfig, stores: OpenCodeModelProbeStores, {
        signal = AbortSignal.timeout(TIMEOUT_MS), run = runAgent,
    }: { signal?: AbortSignal; run?: typeof runAgent } = {},
): Promise<string[]> {
    await ensureFileBasedLogin(stores);
    signal.throwIfAborted();
    if (config.runtime !== 'sprites' && config.runtime !== 'fly-machines') {
        throw new OpenCodeModelProbeError('No supported remote runtime is configured for OpenCode model discovery.', 409);
    }
    const result = await run(config, buildOpenCodeModelProbeSpec(config, stores), {
        agentAlias: config.alias, timeout: TIMEOUT_MS, signal,
        networkPolicyExempt: 'OpenCode local credential and model catalog probe (no network)',
    });
    if (signal.aborted || result.timedOut) throw new OpenCodeModelProbeError('OpenCode model discovery timed out. Check runtime availability and try again.', 504);
    if (result.exitCode !== 0 || result.outputIncomplete || Buffer.byteLength(result.stdout) > MAX_OUTPUT) {
        throw new OpenCodeModelProbeError('OpenCode could not list models on the configured runtime. Check the agent login and runtime, then try again.');
    }
    const models = [...new Set(result.stdout.split(/\r?\n/).map(line => line.trim()).filter(line => MODEL.test(line)).map(toProprOpenCodeExternalModelId))];
    if (!models.length) throw new OpenCodeModelProbeError('OpenCode did not return a model catalog. Check the agent login and runtime, then try again.');
    return models;
}
