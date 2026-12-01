import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { buildDynamicLlmLabel, formatPiTokenCount, parsePiListModelsOutput, piDiscoveredModelId, registerDiscoveredModelInfo, type ModelInfo, type PiDiscoveredModel } from '@propr/shared';
import type { AgentConfig } from '../../types.js';
import { redactSecrets } from '../../../utils/secretRedaction.js';
import { buildPiProbeRunSpec, PI_NO_WRITE_BACK_ENV, renderPiDockerInvocation, type PiDockerInvocation, type PiRunInvocation } from './piDockerArgsBuilder.js';
import { getStoredPiProviders, runPiProbe, type PiProbeOptions } from './piAuthCheck.js';

export { PI_NO_WRITE_BACK_ENV } from './piDockerArgsBuilder.js';

/** Pi lists models from its offline catalog and the agent's read-only credentials. */
export function buildPiModelDiscoveryRunSpec(params: { config: AgentConfig; configPath?: string; taskId?: string }): PiRunInvocation {
    return buildPiProbeRunSpec(params, 'list-models', ['pi', '--list-models'], { [PI_NO_WRITE_BACK_ENV]: '1', PI_OFFLINE: '1' });
}

export function buildPiModelDiscoveryDockerArgs(params: Parameters<typeof buildPiModelDiscoveryRunSpec>[0]): PiDockerInvocation & PiRunInvocation {
    const invocation = buildPiModelDiscoveryRunSpec(params);
    return { ...invocation, ...renderPiDockerInvocation(invocation) };
}

/**
 * Remote agents can list built-in models from Pi's pinned catalogue and their
 * local credential store. A custom catalogue or CLI version needs Pi itself.
 */
export async function discoverStoredPiModels(config: AgentConfig, configPath: string | undefined): Promise<PiDiscoveredModel[] | undefined> {
    const [{ getBuiltinModels, getBuiltinProviders }, { PI_AI_VERSION }] = await Promise.all([
        import('@earendil-works/pi-ai/providers/all'),
        import('@earendil-works/pi-ai'),
    ]);
    if (configPath && existsSync(join(configPath, 'models.json'))) return undefined;
    const providers = getStoredPiProviders(config);
    if (!providers.length && !Object.keys(config.envVars ?? {}).length) return [];
    const version = config.cliVersionResolved || config.cliVersion;
    if (version && version !== PI_AI_VERSION) return undefined;
    const available = getBuiltinProviders().filter(provider => providers.includes(provider));
    if (available.length !== providers.length || (!providers.length && Object.keys(config.envVars ?? {}).length)) return undefined;
    return available.flatMap(provider => getBuiltinModels(provider).map(model => ({
        provider,
        model: model.id,
        contextWindow: model.contextWindow,
        maxOutput: model.maxTokens,
        thinking: Boolean(model.reasoning),
        images: model.input.includes('image'),
    }))).sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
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
export async function runPiModelDiscovery(invocation: PiRunInvocation | PiDockerInvocation, options: PiProbeOptions = {}): Promise<PiDiscoveredModel[]> {
    const { stdout, stderr, exitCode } = await runPiProbe(invocation, options);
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
