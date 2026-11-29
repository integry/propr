import { describePiAuthStoreRefusal, interpretPiAuthCheckResult, parsePiAuthCheckResult } from '@propr/shared';
import type { AgentConfig, AgentCredentialCheckResult } from '../../types.js';
import { runAgent } from '../../runtime/registry.js';
import { buildPiProbeRunSpec, renderPiDockerInvocation, type PiDockerInvocation, type PiRunInvocation } from './piDockerArgsBuilder.js';

/**
 * `docker run` arguments for `pi auth check --provider <p> --json --no-refresh`.
 * The host Pi dir is mounted read-only: the check never refreshes a token, so
 * the entrypoint's write-back has nothing to write. It reads local state only,
 * so it runs with no network and no workspace.
 */
export function buildPiAuthCheckRunSpec(params: { config: AgentConfig; configPath?: string; provider: string; taskId?: string }): PiRunInvocation {
    const { provider } = params;
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(provider)) throw new Error(`Invalid Pi provider "${provider}"`);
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

export type PiProbeOptions = { timeoutMs?: number; config?: AgentConfig; run?: PiAuthCheckRunner };

export function runPiProbe(invocation: PiRunInvocation | PiDockerInvocation, { timeoutMs = 60_000, config, run }: PiProbeOptions): Promise<PiAuthCheckCommandResult> {
    if (run) {
        const { args, secretEnv } = 'spec' in invocation ? renderPiDockerInvocation(invocation) : invocation;
        return run(args, secretEnv, timeoutMs);
    }
    if (!('spec' in invocation)) throw new Error('A Pi probe requires a run spec');
    return runAgent(config, invocation.spec, {
        timeout: timeoutMs,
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
    return withPiAuthStoreRefusal(parsePiAuthCheckOutput(stdout, exitCode, provider), stderr);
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
