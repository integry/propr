import { execFile } from 'child_process';
import fs from 'fs';
import { describePiAuthStoreRefusal, interpretPiAuthCheckResult, parsePiAuthCheckResult } from '@propr/shared';
import type { AgentConfig, AgentCredentialCheckResult } from '../../types.js';
import { forwardablePiEnvVars, PI_CONTAINER_RUNTIME_HOME, PI_CONTAINER_SOURCE_DIR, type PiDockerInvocation } from './piDockerArgsBuilder.js';
import { createContainerExecutionId } from './containerExecutionId.js';

/**
 * `docker run` arguments for `pi auth check --provider <p> --json --no-refresh`.
 * The host Pi dir is mounted read-only: the check never refreshes a token, so
 * the entrypoint's write-back has nothing to write. It reads local state only,
 * so it runs with no network and no workspace.
 */
export function buildPiAuthCheckDockerArgs(params: { config: AgentConfig; configPath?: string; provider: string; taskId?: string }): PiDockerInvocation {
    const { config, configPath, provider } = params;
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(provider)) throw new Error(`Invalid Pi provider "${provider}"`);
    const secretEnv = forwardablePiEnvVars(config.envVars);
    const configMountArgs = configPath && fs.existsSync(configPath) ? ['-v', `${configPath}:${PI_CONTAINER_SOURCE_DIR}:ro`] : [];
    const containerName = `${(config.alias || 'pi').replace(/[^a-zA-Z0-9_.-]/g, '-').replace(/^[^a-zA-Z0-9]+/, '').slice(0, 64) || 'pi'}-auth-check-${createContainerExecutionId(params.taskId)}`;
    return {
        args: [
            'run', '--pull=never', '--rm', '-i', '--name', containerName.slice(0, 128), '--security-opt', 'no-new-privileges', '--network', 'none', '--user', '0:0',
            ...configMountArgs,
            '-e', 'PROPR_AGENT_TYPE=pi',
            '-e', `PROPR_PI_SOURCE_DIR=${PI_CONTAINER_SOURCE_DIR}`,
            '-e', `PROPR_PI_RUNTIME_HOME=${PI_CONTAINER_RUNTIME_HOME}`,
            ...Object.keys(secretEnv).flatMap(name => ['-e', name]),
            config.dockerImage,
            'pi', 'auth', 'check', '--provider', provider, '--json', '--no-refresh',
        ],
        secretEnv,
        configEnv: {},
    };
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

/** Runs docker with the secrets in its client environment only, never in argv. */
export const runDockerForPiAuthCheck: PiAuthCheckRunner = (args, env, timeoutMs) => new Promise((resolve, reject) => {
    execFile('docker', args, { env: { ...process.env, ...env }, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        const code = (error as { code?: unknown } | null)?.code;
        if (error && typeof code !== 'number') {
            reject(new Error((error as { killed?: boolean }).killed ? 'pi auth check timed out' : String(stderr || error.message).trim()));
            return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: error ? (code as number) : 0 });
    });
});

/**
 * Runs the check. Without Pi's JSON result line the run is a docker or
 * entrypoint failure, reported with its stderr, whatever the exit code (an
 * entrypoint `set -e` failure exits 1, the same as "no credentials").
 */
export async function runPiAuthCheck(invocation: PiDockerInvocation, provider: string, options: { timeoutMs?: number; run?: PiAuthCheckRunner } = {}): Promise<AgentCredentialCheckResult> {
    const { stdout, stderr, exitCode } = await (options.run ?? runDockerForPiAuthCheck)(invocation.args, invocation.secretEnv, options.timeoutMs ?? 60_000);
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
