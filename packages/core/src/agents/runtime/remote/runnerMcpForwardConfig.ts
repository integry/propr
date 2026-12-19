/**
 * Static shape of the loopback forward that carries ProPR MCP (and the
 * extension gateway of URL MCP servers) into a run on a remote runner, over
 * the runner's own protocol connection (`runner-forward`). Kept free of the
 * connection so transport planning can import it cheaply.
 *
 * Inside the run the runner's forward sidecar listens on
 * `127.0.0.1:`{@link RUNNER_MCP_FORWARD_PORT}; every connection the agent
 * opens there reaches the worker as forward messages on the runner
 * connection, and the worker relays it to the internal ProPR API. The rule is
 * the one of the Sprites SSH reverse forward: the relay keeps the agent's
 * `Host` header, so the internal API must be a plain `http://` URL on a
 * loopback, private or internal address.
 */
import { internalApiForwardTarget, isInternalForwardHost, type SpritesMcpForwardTarget } from '../sprites/spritesMcpForwardConfig.js';

export const RUNNER_MCP_FORWARD_HOST = '127.0.0.1';
/** Distinct from the Sprites listener, so a grant's URL alone names its transport. */
export const RUNNER_MCP_FORWARD_PORT = 39081;
/**
 * `auto` (default): a public MCP URL when one is configured (an unpinned
 * `PROPR_AGENT_MCP_URL` or `API_PUBLIC_URL` on a public address), the runner
 * forward otherwise; `forward`: always the runner forward.
 */
export const RUNNER_MCP_TRANSPORT_ENV = 'PROPR_RUNNER_MCP_TRANSPORT';
export type RunnerMcpTransportPreference = 'auto' | 'forward';

export type RunnerMcpForwardTarget = SpritesMcpForwardTarget;

export function runnerMcpTransportPreference(environment: NodeJS.ProcessEnv = process.env): RunnerMcpTransportPreference | { reason: string } {
    const value = environment[RUNNER_MCP_TRANSPORT_ENV]?.trim().toLowerCase();
    if (!value || value === 'auto') return 'auto';
    if (value === 'forward') return 'forward';
    return { reason: `${RUNNER_MCP_TRANSPORT_ENV} must be "auto" or "forward"` };
}

/** Where the worker relays forwarded connections, and the loopback URL the agent's MCP config names. */
export function runnerMcpForwardTarget(environment: NodeJS.ProcessEnv = process.env): RunnerMcpForwardTarget | { reason: string } {
    return internalApiForwardTarget(environment, RUNNER_MCP_FORWARD_PORT, 'the runner forward');
}

/** Whether `url` is the runner forward's loopback listener (any base path). */
export function isRunnerMcpForwardUrl(url: string | undefined): boolean {
    if (!url) return false;
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'http:' && parsed.hostname === RUNNER_MCP_FORWARD_HOST
            && parsed.port === String(RUNNER_MCP_FORWARD_PORT) && !parsed.username && !parsed.password;
    } catch { return false; }
}

/** Whether a reachable MCP URL is public, so a remote machine can reach it without the forward. */
export function isPublicMcpUrl(url: string): boolean {
    try {
        const parsed = new URL(url);
        if (!['http:', 'https:'].includes(parsed.protocol)) return false;
        const host = parsed.hostname.startsWith('[') ? parsed.hostname.slice(1, -1) : parsed.hostname;
        if (!host) return false;
        return !isInternalForwardHost(host);
    } catch { return false; }
}
