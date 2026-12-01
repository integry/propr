import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { buildDynamicLlmLabel, formatPiTokenCount, parsePiListModelsOutput, piDiscoveredModelId, registerDiscoveredModelInfo, type ModelInfo, type PiDiscoveredModel } from '@propr/shared';
import { MAX_RETURNED_CREDENTIAL_BYTES, readRegularFileInside } from '../../credentials/broker.js';
import type { AgentConfig } from '../../types.js';
import { redactSecrets } from '../../../utils/secretRedaction.js';
import { buildPiProbeRunSpec, forwardablePiEnvVars, PI_NO_WRITE_BACK_ENV, renderPiDockerInvocation, type PiDockerInvocation, type PiRunInvocation } from './piDockerArgsBuilder.js';
import { getConfiguredPiEnvKeys, getStoredPiProviders, resolvePiConfigPath, runPiProbe, type PiProbeOptions } from './piAuthCheck.js';

export { PI_NO_WRITE_BACK_ENV } from './piDockerArgsBuilder.js';

/** Pi lists models from its offline catalog and the agent's read-only credentials. */
export function buildPiModelDiscoveryRunSpec(params: { config: AgentConfig; configPath?: string; taskId?: string }): PiRunInvocation {
    return buildPiProbeRunSpec(params, 'list-models', ['pi', '--list-models'], { [PI_NO_WRITE_BACK_ENV]: '1', PI_OFFLINE: '1' });
}

export function buildPiModelDiscoveryDockerArgs(params: Parameters<typeof buildPiModelDiscoveryRunSpec>[0]): PiDockerInvocation & PiRunInvocation {
    const invocation = buildPiModelDiscoveryRunSpec(params);
    return { ...invocation, ...renderPiDockerInvocation(invocation) };
}

export interface PiDiscoveryEnvKeys {
    names: string[];
    /** Interpolated keys require every referenced variable. Built-in aliases are alternatives. */
    requireAll?: true;
}

function configObject(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function readPiDiscoveryConfig(configPath: string | undefined, file: 'auth.json' | 'models.json', maxBytes: number) {
    if (!configPath) return {};
    try {
        const content = readRegularFileInside(configPath, file, maxBytes);
        if (!content || content === 'oversized') return {};
        const json = content.content.toString('utf8').replace(/^\uFEFF/, '');
        // Pi's models.json accepts comments. Preserve quoted strings while removing them.
        return configObject(JSON.parse(file === 'models.json'
            ? json.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, token => token.startsWith('"') ? token : ' ')
            : json));
    } catch {
        return {};
    }
}

function configuredEnvKeys(value: string, env: Record<string, string>, overrides: unknown): string[] {
    if (value.startsWith('!')) return [];
    const scoped = configObject(overrides);
    const references = value.matchAll(/\$[$!]|\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g);
    return [...new Set([...references].map(([, braced, bare]) => braced ?? bare)
        .filter(name => name && Object.hasOwn(env, name) && env[name].trim() && !scoped[name]))];
}

/** Saved environment keys a listed provider uses. Values stay on the server. */
export async function getPiDiscoveryProviderEnvKeys(config: AgentConfig, providers: readonly string[]): Promise<Record<string, PiDiscoveryEnvKeys>> {
    const env = forwardablePiEnvVars(config.envVars);
    if (!providers.length || !Object.keys(env).length) return {};
    const { getBuiltinProviders } = await import('@earendil-works/pi-ai/providers/all');
    const builtins = new Set<string>(getBuiltinProviders());
    const configPath = resolvePiConfigPath(config);
    const auth = readPiDiscoveryConfig(configPath, 'auth.json', MAX_RETURNED_CREDENTIAL_BYTES);
    const custom = configObject(readPiDiscoveryConfig(configPath, 'models.json', 8 * 1024 * 1024).providers);
    return Object.fromEntries(providers.flatMap(provider => {
        const credential = configObject(auth[provider]);
        if (credential.type === 'oauth' && typeof credential.access === 'string'
            && typeof credential.refresh === 'string' && typeof credential.expires === 'number'
            && (credential.access.trim() || credential.refresh.trim())) return [];
        const settings = configObject(custom[provider]);
        const storedKey = credential.type === 'api_key' && typeof credential.key === 'string' && credential.key.trim()
            ? credential.key : undefined;
        const key = storedKey ?? settings.apiKey;
        if (typeof key === 'string') {
            const names = configuredEnvKeys(key, env, storedKey ? credential.env : undefined);
            return names.length ? [[provider, { names, requireAll: true }]] : [];
        }
        const names = builtins.has(provider) ? getConfiguredPiEnvKeys(provider, env) : [];
        return names.length ? [[provider, { names }]] : [];
    }));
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
    const providers = getStoredPiProviders(config, configPath);
    if (!providers.length && !Object.keys(config.envVars ?? {}).length) return [];
    const version = config.cliVersionResolved || config.cliVersion;
    if (version && version !== PI_AI_VERSION) return undefined;
    const available = getBuiltinProviders().filter(provider => providers.includes(provider));
    if (available.length !== providers.length || (!providers.length && Object.keys(config.envVars ?? {}).length)) return undefined;
    const env = forwardablePiEnvVars(config.envVars);
    const resolvedKeys = new Set(available.flatMap(provider => getConfiguredPiEnvKeys(provider, env)));
    // Other forwarded variables may enable authentication that requires the runtime (e.g. AWS credentials).
    if (Object.entries(env).some(([name, value]) => value.trim() && !resolvedKeys.has(name))) return undefined;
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
