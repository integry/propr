import { createHash } from 'node:crypto';
import { findEnvKeys } from '@earendil-works/pi-ai/compat';
import { getBuiltinProviders } from '@earendil-works/pi-ai/providers/all';
import { describePiAuthStoreRefusal, getPiLoginProviders, interpretPiAuthCheckResult, isValidAgentLoginProvider,
    parsePiAuthCheckResult, piAuthStoreRefusalReason, type PiAuthStoreRefusal } from '@propr/shared';
import { AgentConfigPathUnavailableError, resolveConfigPath } from '../../../config/agentConfigPaths.js';
import { MAX_RETURNED_CREDENTIAL_BYTES, readRegularFileInside } from '../../credentials/broker.js';
import type { AgentConfig, AgentCredentialCheckResult } from '../../types.js';
import { runAgent } from '../../runtime/registry.js';
import { toPiCliModel } from '../piModelIds.js';
import { buildPiProbeRunSpec, forwardablePiEnvVars, renderPiDockerInvocation, type PiDockerInvocation, type PiRunInvocation } from './piDockerArgsBuilder.js';

/** A host store can be unavailable on containerized installs that use an environment API key. */
export function resolvePiConfigPath(config: AgentConfig): string | undefined {
    try {
        return resolveConfigPath(config.configPath);
    } catch (error) {
        if (error instanceof AgentConfigPathUnavailableError) return undefined;
        throw error;
    }
}

export function piAuthProvider(model: string): string {
    let provider: string;
    try {
        ({ provider } = toPiCliModel(model));
    } catch {
        throw new Error('Choose a Pi model that includes a provider.');
    }
    if (!isValidAgentLoginProvider(provider)) throw new Error('Choose a Pi model with a valid provider.');
    return provider;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
const nonEmpty = (value: unknown) => typeof value === 'string' && Boolean(value.trim());

export function getConfiguredPiEnvKeys(provider: string, env: Record<string, string>): string[] {
    // Pi also searches process.env. Only values forwarded to the agent count here.
    return findEnvKeys(provider, env)?.filter(name => Object.hasOwn(env, name) && nonEmpty(env[name])) ?? [];
}

function refusedPiAuthStore(provider: string, refusal: PiAuthStoreRefusal): AgentCredentialCheckResult {
    return { status: 'invalid', provider, reason: piAuthStoreRefusalReason(refusal), message: describePiAuthStoreRefusal(refusal, provider) };
}

function storedAuthType(entry: unknown): 'api_key' | 'oauth' | undefined {
    if (!isObject(entry)) return undefined;
    if (entry.type === 'api_key' && nonEmpty(entry.key)) return 'api_key';
    if (entry.type === 'oauth' && (nonEmpty(entry.access) || nonEmpty(entry.refresh))) return 'oauth';
}

function parseStoredPiAuth(
    content: Buffer | undefined,
    provider: string,
    modelProviders: string[],
    envHasKey: (id: string) => boolean,
): AgentCredentialCheckResult {
    let store: unknown = {};
    try {
        if (content?.length) store = JSON.parse(content.toString('utf8'));
    } catch {
        return refusedPiAuthStore(provider, 'invalid');
    }
    if (!isObject(store)) return refusedPiAuthStore(provider, 'invalid');
    const providers = new Set([provider, ...modelProviders, ...Object.keys(store).filter(isValidAgentLoginProvider)]);
    const providerStatuses: NonNullable<AgentCredentialCheckResult['providerStatuses']> = Object.fromEntries(
        [...providers].map(id => [id, envHasKey(id) || storedAuthType(store[id]) ? 'ready' : Object.hasOwn(store, id) ? 'invalid' : 'not_ready']),
    );
    const authType = envHasKey(provider) ? 'api_key' : storedAuthType(store[provider]);
    if (authType) return { status: 'ready', provider, authType, providerStatuses };
    if (providerStatuses[provider] === 'not_ready') {
        const hasOtherCredentials = Object.values(providerStatuses).includes('ready');
        return { status: 'not_ready', provider, providerStatuses,
            reason: hasOtherCredentials ? 'different_provider_configured' : 'credentials_not_configured',
            message: hasOtherCredentials
                ? 'Credentials are available for another Pi provider. Log in to the default model’s provider or choose a model from a provider with credentials.'
                : 'No login is stored for this agent. Log in from Edit agent, then check again.' };
    }
    return { status: 'invalid', provider, providerStatuses, reason: 'invalid_state', message: describe('invalid', provider) };
}

/** Preserve the CLI verdict for its provider and use the local store for the rest. */
export function withStoredPiProviderStatuses(checked: AgentCredentialCheckResult, stored: AgentCredentialCheckResult): AgentCredentialCheckResult {
    if (!stored.providerStatuses || !stored.provider) return checked;
    if (checked.provider === stored.provider && checked.status === 'not_ready'
        && checked.reason === 'credentials_not_configured' && stored.status === 'not_ready') {
        return { ...stored, checkedProvider: checked.checkedProvider };
    }
    return {
        ...checked,
        providerStatuses: { ...stored.providerStatuses, ...(checked.provider && { [checked.provider]: checked.status }) },
    };
}

function storedPiAuth(config: AgentConfig, provider: string, configPath = resolvePiConfigPath(config)): { fingerprint: string; result: AgentCredentialCheckResult } {
    let content: Buffer | undefined;
    let refusal: PiAuthStoreRefusal | undefined;
    try {
        const file = configPath ? readRegularFileInside(configPath, 'auth.json', MAX_RETURNED_CREDENTIAL_BYTES) : undefined;
        if (file === 'oversized') refusal = 'oversized';
        else content = file?.content;
    } catch {
        refusal = 'unreadable';
    }
    const env = forwardablePiEnvVars(config.envVars);
    const keysByProvider = new Map<string, string[]>(getBuiltinProviders().map(id => [id, getConfiguredPiEnvKeys(id, env)]));
    const hasKey = (id: string) => Boolean(keysByProvider.get(id)?.length);
    const keyedProviders = [...keysByProvider.keys()].filter(hasKey);
    const modelProviders = [...new Set([...getPiLoginProviders(config.supportedModels, config.defaultModel), ...keyedProviders])];
    const fingerprint = createHash('sha256').update(JSON.stringify([provider, configPath, refusal,
        keysByProvider.get(provider)?.map(name => [name, env[name]]), modelProviders.map(id => [id, hasKey(id)])]))
        .update(content ?? '').digest('hex');
    const result = refusal ? refusedPiAuthStore(provider, refusal) : parseStoredPiAuth(content, provider, modelProviders, hasKey);
    if (result.providerStatuses || !keyedProviders.length) return { fingerprint, result };

    // Refusing the store does not affect credentials Pi receives through its environment.
    const providerStatuses = { [provider]: result.status, ...Object.fromEntries(keyedProviders.map(id => [id, 'ready' as const])) };
    return {
        fingerprint,
        result: keyedProviders.includes(provider)
            ? { status: 'ready', provider, authType: 'api_key', providerStatuses }
            : { ...result, providerStatuses },
    };
}

/** Provider IDs with a stored login or configured API key. No CLI run is needed. */
export function getStoredPiProviders(config: AgentConfig, configPath?: string): string[] {
    const { result } = storedPiAuth(config, 'anthropic', configPath);
    return Object.entries(result.providerStatuses ?? (result.provider ? { [result.provider]: result.status } : {}))
        .filter(([, status]) => status === 'ready')
        .map(([provider]) => provider);
}

const remoteChecks = new Map<string, {
    fingerprint: string;
    controller: AbortController;
    result: Promise<AgentCredentialCheckResult>;
}>();

/** Remote readiness reads the same store Pi runs receive, without acquiring compute. */
export function checkStoredPiCredentials(config: AgentConfig, model: string): AgentCredentialCheckResult {
    const stored = storedPiAuth(config, piAuthProvider(model));
    const pending = remoteChecks.get(config.id);
    if (pending && pending.fingerprint !== stored.fingerprint) pending.controller.abort();
    return stored.result;
}

/** Coalesce repeated explicit requests, including while a check is waiting for capacity. */
export function runRemotePiAuthCheck(config: AgentConfig, provider: string, configPath: string | undefined): Promise<AgentCredentialCheckResult> {
    const { fingerprint, result } = storedPiAuth(config, provider, configPath);
    const pending = remoteChecks.get(config.id);
    if (pending) {
        if (pending.fingerprint === fingerprint && !pending.controller.signal.aborted) return pending.result;
        pending.controller.abort();
        return Promise.resolve(result);
    }
    const controller = new AbortController();
    const invocation = buildPiAuthCheckRunSpec({ config, configPath, provider });
    const latestResult = () => {
        const latest = storedPiAuth(config, provider, configPath);
        if (controller.signal.aborted || latest.fingerprint !== fingerprint) return latest.result;
    };
    const probe = runPiAuthCheck(invocation, provider, { config, signal: controller.signal })
        .then(checked => latestResult() ?? withStoredPiProviderStatuses(checked, result), error => {
            const latest = latestResult();
            if (latest) return latest;
            throw error;
        }).finally(() => remoteChecks.delete(config.id));
    remoteChecks.set(config.id, { fingerprint, controller, result: probe });
    return probe;
}

/**
 * `docker run` arguments for `pi auth check --provider <p> --json --no-refresh`.
 * The host Pi dir is mounted read-only: the check never refreshes a token, so
 * the entrypoint's write-back has nothing to write. It reads local state only,
 * so it runs with no network and no workspace.
 */
export function buildPiAuthCheckRunSpec(params: { config: AgentConfig; configPath?: string; provider: string; taskId?: string }): PiRunInvocation {
    const { provider } = params;
    if (!isValidAgentLoginProvider(provider)) throw new Error(`Invalid Pi provider "${provider}"`);
    return buildPiProbeRunSpec(params, 'auth-check', ['pi', 'auth', 'check', '--provider', provider, '--json', '--no-refresh']);
}

export function buildPiAuthCheckDockerArgs(params: Parameters<typeof buildPiAuthCheckRunSpec>[0]): PiDockerInvocation & PiRunInvocation {
    const invocation = buildPiAuthCheckRunSpec(params);
    return { ...invocation, ...renderPiDockerInvocation(invocation) };
}

function describe(status: AgentCredentialCheckResult['status'], provider: string, reason?: string): string | undefined {
    if (status === 'ready') return undefined;
    if (reason === 'provider_not_found') return `Pi does not know the provider "${provider}". Check the agent's Pi models.`;
    if (status === 'not_ready') {
        return `Pi has no credentials for ${provider}. Log in with \`pi auth login ${provider}\`, or set the provider's API key in the agent's environment variables.`;
    }
    return `Pi's ${provider} credentials are invalid${reason ? ` (${reason})` : ''}. Log in to ${provider} again.`;
}

/**
 * Reads `pi auth check --json` output through the shared result contract
 * (`parsePiAuthCheckResult` in @propr/shared): only Pi's result line is a
 * check result, so an exit code without it is never trusted.
 */
export function parsePiAuthCheckOutput(stdout: string, exitCode: number | null, provider: string): AgentCredentialCheckResult {
    const parsed = parsePiAuthCheckResult(stdout);
    if (!parsed) throw new Error(`pi auth check failed${exitCode === null ? '' : ` with exit code ${exitCode}`} without a result`);
    const { status, reason, authType } = parsed;
    const reportedProvider = parsed.provider ?? provider;
    const message = describe(status, reportedProvider, reason);
    return { status, provider: reportedProvider, ...(reason && { reason }), ...(authType && { authType }), ...(message && { message }) };
}

export interface PiAuthCheckCommandResult { stdout: string; stderr: string; exitCode: number | null }
export type PiAuthCheckRunner = (args: string[], env: Record<string, string>, timeoutMs: number) => Promise<PiAuthCheckCommandResult>;

export type PiProbeOptions = { timeoutMs?: number; config?: AgentConfig; run?: PiAuthCheckRunner; signal?: AbortSignal };

export function runPiProbe(invocation: PiRunInvocation | PiDockerInvocation, { timeoutMs = 60_000, config, run, signal }: PiProbeOptions): Promise<PiAuthCheckCommandResult> {
    if (run) {
        const { args, secretEnv } = 'spec' in invocation ? renderPiDockerInvocation(invocation) : invocation;
        return run(args, secretEnv, timeoutMs);
    }
    if (!('spec' in invocation)) throw new Error('A Pi probe requires a run spec');
    return runAgent(config, invocation.spec, {
        timeout: timeoutMs,
        signal,
        extraEnvVars: invocation.secretEnv,
        networkPolicyExempt: 'Pi local credential and model catalog probe (no network)',
    });
}

/**
 * Runs the check. Without Pi's JSON result line the run is a docker or
 * entrypoint failure, reported with its stderr, whatever the exit code (an
 * entrypoint `set -e` failure exits 1, the same as "no credentials").
 */
export async function runPiAuthCheck(invocation: PiRunInvocation | PiDockerInvocation, provider: string, options: PiProbeOptions = {}): Promise<AgentCredentialCheckResult> {
    const { stdout, stderr, exitCode } = await runPiProbe(invocation, options);
    if (!parsePiAuthCheckResult(stdout)) {
        const detail = stderr.trim().split('\n').slice(-3).join(' ').slice(0, 500) || 'no output';
        throw new Error(`pi auth check could not run (exit code ${exitCode ?? 'none'}): ${detail}`);
    }
    const result = withPiAuthStoreRefusal(parsePiAuthCheckOutput(stdout, exitCode, provider), stderr);
    return result.provider === provider ? { ...result, checkedProvider: provider } : result;
}

/**
 * A store the entrypoint refused to import is reported as damaged, not
 * missing (`interpretPiAuthCheckResult` in @propr/shared), with an
 * actionable message. A missing store keeps Pi's result.
 */
export function withPiAuthStoreRefusal(result: AgentCredentialCheckResult, stderr: string): AgentCredentialCheckResult {
    const interpreted = interpretPiAuthCheckResult(result, stderr);
    if (!interpreted.refusal) return result;
    const provider = result.provider ?? '';
    return { status: 'invalid', ...(result.provider && { provider }), reason: interpreted.reason, message: describePiAuthStoreRefusal(interpreted.refusal, provider || 'the provider') };
}
