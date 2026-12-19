import { isIP } from 'node:net';
import { join } from 'node:path';
import { compileEgressAllowlist, parseEgressAllowEntry } from './egressAllowlist.js';
import { SOCKET_NAME } from './egressBridge.js';
import { EgressDenialRecorder, startEgressProxy, upstreamProxiesFromEnv, type EgressProxyStats } from './egressProxy.js';
import type { RunnerEgressPolicy, RunnerEgressRule } from './runnerProtocol.js';

function entries(rules: RunnerEgressRule[], privateOnly = false) {
    return rules.flatMap(({ host, wildcard, ports }) => {
        if (typeof wildcard !== 'boolean' || !Array.isArray(ports) || !ports.length || (privateOnly && (wildcard || !isIP(host)))) {
            throw new Error('Invalid runner egress rule');
        }
        return ports.map(port => {
            const entry = `${wildcard ? '*.' : ''}${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
            const parsed = parseEgressAllowEntry(entry);
            if (typeof parsed === 'string' || parsed.host !== host || parsed.wildcard !== wildcard || parsed.port !== port) {
                throw new Error('Invalid runner egress destination');
            }
            return entry;
        });
    });
}

export type { EgressProxyStats };

/** Counts of several proxy lifetimes serving one run (a runner restarted in between). */
export function mergeEgressStats(...all: EgressProxyStats[]): EgressProxyStats {
    const recorder = new EgressDenialRecorder();
    for (const stats of all) recorder.merge(stats);
    return recorder.stats();
}

/** The directory is the runner's bind source for the run's container. */
export function startRunnerProxy(directory: string, policy: RunnerEgressPolicy, upstreamProxies = upstreamProxiesFromEnv()) {
    return startEgressProxy({
        socketPath: join(directory, SOCKET_NAME),
        allowlist: compileEgressAllowlist(entries(policy.allow)),
        addressAllowlist: compileEgressAllowlist(entries(policy.privateAddressAllow, true)),
        upstreamProxies,
    });
}
