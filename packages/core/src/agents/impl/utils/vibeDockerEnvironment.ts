import { currentVibeModel } from '@propr/shared';
import type { AgentConfig, AgentToolPolicy } from '../../types.js';
import { vibeToolPolicyArgs } from '../../mcpLaunch/vibeMcpLaunch.js';
import logger from '../../../utils/logger.js';
import { getForwardedVibeEnvVars } from './vibeAgentHelpers.js';
import { buildVibeRepositoryScoutConfig } from './repositoryScoutMcpServer.js';
import { VIBE_CONTAINER_RUNTIME_HOME } from './vibeExportUsage.js';

/**
 * Container path for Vibe session logs. User configs carry an absolute host
 * `session_logging.save_dir` that is missing (and uncreatable) in the
 * container, so Vibe exits with code 2 before running. Vibe's environment
 * layer outranks config.toml, so this pins the session store inside the
 * runtime home, where `readLatestVibeSessionTokenUsage` looks for it.
 */
export const VIBE_CONTAINER_SESSION_SAVE_DIR = `${VIBE_CONTAINER_RUNTIME_HOME}/logs/session`;

export const VIBE_DISABLED_TOOLS_ENV = 'VIBE_DISABLED_TOOLS';
/** Vibe built-in tools ProPR turns off by default. */
export const VIBE_DEFAULT_DISABLED_TOOLS: readonly string[] = ['web_search'];

/**
 * Stdio secret values live only inside VIBE_MCP_SERVERS. Their environment
 * names go into the diagnostic credentials so captured output redacts them.
 */
export function vibeStdioSecretEnv(toolPolicy: AgentToolPolicy | undefined): Record<string, string> {
    return Object.assign({}, ...(toolPolicy?.localMcpServers ?? []).map(server => server.env)) as Record<string, string>;
}

export function buildVibeDockerEnvVars(config: AgentConfig, params: { cleanModelName?: string; mode: 'execute' | 'analysis'; maxTurns: number; runtimeHomePath?: string; repositoryInspection?: boolean; toolPolicy?: AgentToolPolicy }): string[] {
    const cleanModelName = params.cleanModelName && currentVibeModel(params.cleanModelName);
    const { mode, maxTurns, runtimeHomePath, repositoryInspection = false, toolPolicy } = params;
    const forwardedEnvVars = getForwardedVibeEnvVars(config.envVars, true);
    for (const envVar of forwardedEnvVars.skipped) logger.warn({ agentAlias: config.alias, envVar }, 'Skipping invalid Vibe Docker environment variable');
    const envVars = forwardedEnvVars.dockerArgs;
    // Vibe 3.2.3 adds a built-in `web_search` tool that runs without asking.
    // Keep runs as they were before it: Vibe's environment layer appends this
    // list to any `disabled_tools` in config.toml. An operator-set
    // VIBE_DISABLED_TOOLS (`[]` turns web search back on) replaces it.
    if (!Object.hasOwn(config.envVars ?? {}, VIBE_DISABLED_TOOLS_ENV)) {
        envVars.push('-e', `${VIBE_DISABLED_TOOLS_ENV}=${JSON.stringify(VIBE_DEFAULT_DISABLED_TOOLS)}`);
    }
    envVars.push('-e', 'PROPR_AGENT_TYPE=vibe');
    // Vibe 3.2 signs in with OIDC by default and then ignores API keys, which
    // a headless run cannot complete. ProPR authenticates with stored
    // MISTRAL_API_KEY credentials, so keep the API-key flow.
    envVars.push('-e', 'VIBE_CLI_OIDC_ENABLED=0');
    if (cleanModelName) envVars.push('-e', `VIBE_ACTIVE_MODEL=${cleanModelName}`);
    // Vibe's bundled catalog does not include Mistral-hosted GLM. Its nested
    // environment layer merges this preset with existing user/provider config,
    // including in read-only analysis runs, without editing host credentials.
    if (cleanModelName === 'zai-glm-5-4' || cleanModelName === 'zai-glm-5-3') {
        envVars.push('-e', `VIBE_MODELS__${cleanModelName}=${JSON.stringify({
            name: cleanModelName,
            alias: cleanModelName,
            provider: 'mistral',
            thinking: 'high',
            input_price: 1.4,
            cached_input_price: 0.14,
            output_price: 4.4,
        })}`);
    }
    envVars.push('-e', 'VIBE_SOURCE_HOME=/home/node/.vibe');
    envVars.push('-e', `VIBE_SESSION_LOGGING__SAVE_DIR=${VIBE_CONTAINER_SESSION_SAVE_DIR}`);
    if (runtimeHomePath) envVars.push('-e', 'VIBE_RUNTIME_HOME=/tmp/propr-vibe-home', '-e', 'HOME=/tmp/propr-vibe-home');
    if (mode === 'analysis') {
        const analysisDirs = ['VIBE_READ_ONLY_CONFIG=1', 'XDG_CACHE_HOME=/tmp/propr-vibe-cache', 'XDG_CONFIG_HOME=/tmp/propr-vibe-config', 'XDG_DATA_HOME=/tmp/propr-vibe-data', 'UV_CACHE_DIR=/tmp/propr-uv-cache', 'HOME=/tmp/propr-vibe-home', 'VIBE_RUNTIME_HOME=/tmp/propr-vibe-home', 'XDG_STATE_HOME=/tmp/propr-vibe-state', 'PIP_CACHE_DIR=/tmp/propr-pip-cache', 'PYTHONPYCACHEPREFIX=/tmp/propr-python-cache'];
        for (const dir of analysisDirs) envVars.push('-e', dir);
    }
    if (repositoryInspection) {
        envVars.push('-e', 'PROPR_REPOSITORY_INSPECTION=1');
        envVars.push('-e', `PROPR_REPOSITORY_SCOUT_VIBE_CONFIG=${buildVibeRepositoryScoutConfig()}`);
    }
    envVars.push('-e', `VIBE_MAX_TURNS=${maxTurns}`);
    // Names only, after operator variables so their envVars cannot change them:
    // docker copies the values (tokens, stdio secrets) from its own environment.
    if (toolPolicy) for (const name of Object.keys(vibeToolPolicyArgs(toolPolicy).env)) envVars.push('-e', name);
    return envVars;
}
