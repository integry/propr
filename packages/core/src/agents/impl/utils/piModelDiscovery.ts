import fs from 'fs';
import { buildDynamicLlmLabel, formatPiTokenCount, parsePiListModelsOutput, piDiscoveredModelId, registerDiscoveredModelInfo, type ModelInfo, type PiDiscoveredModel } from '@propr/shared';
import type { AgentConfig } from '../../types.js';
import { redactSecrets } from '../../../utils/secretRedaction.js';
import { forwardablePiEnvVars, PI_CONTAINER_RUNTIME_HOME, PI_CONTAINER_SOURCE_DIR, type PiDockerInvocation } from './piDockerArgsBuilder.js';
import { createContainerExecutionId } from './containerExecutionId.js';
import { runDockerForPiAuthCheck, type PiAuthCheckRunner } from './piAuthCheck.js';

/** Tells pi-entrypoint.sh to skip the post-run OAuth write-back. */
export const PI_NO_WRITE_BACK_ENV = 'PROPR_PI_NO_WRITE_BACK';

/**
 * `docker run` arguments for `pi --list-models`, scoped to the agent's own
 * credentials. Pi lists models for providers with configured credentials from
 * its bundled catalog (`PI_OFFLINE=1`, the entrypoint default), so the run
 * needs no network. The host Pi dir is mounted read-only and the entrypoint's
 * write-back is switched off: Pi runs as node on a disposable copy, and
 * nothing it does there (a token refresh included) reaches the host.
 */
export function buildPiModelDiscoveryDockerArgs(params: { config: AgentConfig; configPath?: string; taskId?: string }): PiDockerInvocation {
    const { config, configPath } = params;
    const secretEnv = forwardablePiEnvVars(config.envVars);
    const configMountArgs = configPath && fs.existsSync(configPath) ? ['-v', `${configPath}:${PI_CONTAINER_SOURCE_DIR}:ro`] : [];
    const containerName = `${(config.alias || 'pi').replace(/[^a-zA-Z0-9_.-]/g, '-').replace(/^[^a-zA-Z0-9]+/, '').slice(0, 64) || 'pi'}-list-models-${createContainerExecutionId(params.taskId)}`;
    return {
        args: [
            // Root only long enough for the entrypoint to import the read-only
            // credentials; Pi itself runs as node (su-exec in pi-entrypoint.sh).
            'run', '--pull=never', '--rm', '-i', '--name', containerName.slice(0, 128), '--security-opt', 'no-new-privileges', '--network', 'none', '--user', '0:0',
            ...configMountArgs,
            '-e', 'PROPR_AGENT_TYPE=pi',
            '-e', `PROPR_PI_SOURCE_DIR=${PI_CONTAINER_SOURCE_DIR}`,
            '-e', `PROPR_PI_RUNTIME_HOME=${PI_CONTAINER_RUNTIME_HOME}`,
            '-e', `${PI_NO_WRITE_BACK_ENV}=1`,
            '-e', 'PI_OFFLINE=1',
            ...Object.keys(secretEnv).flatMap(name => ['-e', name]),
            config.dockerImage,
            'pi', '--list-models',
        ],
        secretEnv,
        configEnv: {},
    };
}

/** The last lines of stderr, credential values redacted, for an error message. */
function stderrDetail(stderr: string, secretEnv: Record<string, string>): string {
    let text = stderr.trim().split('\n').slice(-3).join(' ');
    // Values the run was given are removed by value, whatever their shape.
    for (const value of Object.values(secretEnv)) if (value && value.length >= 4) text = text.split(value).join('[REDACTED]');
    return redactSecrets(text).slice(0, 500) || 'no output';
}

/**
 * Runs the discovery. Pi's listing is the only accepted result: a non-zero
 * exit is a docker or entrypoint failure, reported with redacted stderr.
 */
export async function runPiModelDiscovery(invocation: PiDockerInvocation, options: { timeoutMs?: number; run?: PiAuthCheckRunner } = {}): Promise<PiDiscoveredModel[]> {
    const { stdout, stderr, exitCode } = await (options.run ?? runDockerForPiAuthCheck)(invocation.args, invocation.secretEnv, options.timeoutMs ?? 60_000);
    if (exitCode !== 0) {
        throw new Error(`pi --list-models could not run (exit code ${exitCode ?? 'none'}): ${stderrDetail(stderr, invocation.secretEnv)}`);
    }
    return parsePiListModelsOutput(stdout);
}

/**
 * ProPR model details for a discovered model ProPR's catalog does not list:
 * the dynamic `llm-pi~<id>` label, a readable name and Pi's context window.
 */
export function buildPiDiscoveredModelInfo(model: PiDiscoveredModel, names: { shortName: (id: string) => string; name: (id: string) => string }): ModelInfo {
    const id = piDiscoveredModelId(model);
    return {
        id,
        name: names.name(id),
        shortName: names.shortName(id),
        shortAlias: model.model.toLowerCase().replace(/[^a-z0-9-]+/g, ''),
        githubLabel: buildDynamicLlmLabel('pi', id),
        contextWindow: formatPiTokenCount(model.contextWindow),
        maxTokens: model.contextWindow ?? 0,
        openRouterId: model.provider === 'openrouter' ? model.model : '',
    };
}

/** Registers discovered models' details where the catalog has no entry. */
export function registerPiDiscoveredModels(models: readonly ModelInfo[], isCatalogModel: (id: string) => boolean): void {
    for (const info of models) if (!isCatalogModel(info.id)) registerDiscoveredModelInfo(info);
}
