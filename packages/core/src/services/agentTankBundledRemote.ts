/**
 * The bundled Agent Tank runner's path without a Docker daemon: one probe per
 * remote runtime (Sprites, Fly Machines) the agents use, see
 * `agentTankRemoteProbe.ts`. Kept apart from the Docker path in
 * `agentTankBundledRunner.ts`, which decides between the two.
 *
 * Probe costs stay bounded:
 * - the runner's cache, refresh cadence and in-flight coalescing apply
 *   unchanged (a deployment may opt into a least time between two probes per
 *   runtime with `AGENT_TANK_REMOTE_MIN_INTERVAL_MS`; off by default, and an
 *   operator's explicit refresh is never held back by it);
 * - a probe never waits for capacity a queued agent run needs (the login
 *   Sprite, or a Fly Machine only while another stays free), it is skipped;
 * - nothing starts while the instance drains for an idle stop.
 */

import fs from 'node:fs';
import type { AgentConfig } from '../agents/types.js';
import { isIdleShutdownPending } from '../idle/idleShutdownListener.js';
import logger from '../utils/logger.js';
import { quotaRefreshPin } from './accountUsageClaudeRenewal.js';
import { ensureFreshClaudeCredentials, type ClaudeOAuthRefreshStatus } from './agentTankClaudeOAuthRefresh.js';
import { noteClaudeProbeRefresh, stageClaudeProbeLogin, type ClaudeProbeLogin } from './agentTankClaudeLoginOutcome.js';
import type { MeasurementProblem } from './agentTankBundledSnapshot.js';
import { resolveBundledTransport, type BundledAgentTankTransport } from './agentTankBundledTransport.js';
import { runRemoteAgentTankProbe, type RemoteAgentTankBackend } from './agentTankRemoteProbe.js';

/** A Remote probe may provision its Sprite (minutes) first, so it gets a longer bound than the Docker run. */
const DEFAULT_REMOTE_TIMEOUT_MS = 10 * 60_000;
/**
 * Optional least time between two remote probes per runtime. Off by default:
 * the existing cache and per-call refreshes set the cadence, as on Docker.
 */
const DEFAULT_REMOTE_MIN_INTERVAL_MS = 0;

/** Nothing to refresh, or already refreshed: the probe cannot rotate a token. */
export const PROBEABLE_CLAUDE_STATUSES: ReadonlySet<ClaudeOAuthRefreshStatus> = new Set<ClaudeOAuthRefreshStatus>([
    'fresh', 'refreshed', 'unrefreshable', 'unavailable',
]);

/** What the runner knows of one account to inspect. */
export interface BundledRemoteSource {
    agent: AgentConfig;
    /** The credential store on this instance's filesystem. */
    hostPath: string;
    entry: { provider: string; alias: string };
}

export interface RemoteBundledRun {
    /**
     * Agent Tank output of each probe that ran, with the alias inspected per
     * provider and when that probe returned: runtimes are probed one after
     * another, so a later, slower one must not make this measurement look newer.
     */
    results: Array<{
        stdout: string; aliases: Record<string, string>; measuredAt: number;
        /** The Claude login staged for that probe, when it inspected a Claude account. */
        claudeLogin?: ClaudeProbeLogin;
    }>;
    /** At least one runtime started nothing (no capacity, idle drain, an opted-in interval). */
    skipped: boolean;
    /**
     * Provider key -> alias of each account this run produced no new
     * measurement for (its runtime skipped, failed or is unavailable, or the
     * account could not be prepared for the probe). Its previous snapshot is still
     * the latest one, so the runner keeps it instead of dropping it.
     */
    retained: Record<string, string>;
    /**
     * Provider key -> why its runtime produced nothing (no free capacity, a
     * failed probe), for each retained account whose runtime gave a reason.
     * The Usage display marks those rows stale with this reason alongside.
     */
    unmeasured: Record<string, MeasurementProblem>;
    /** Why a runtime produced nothing, for Settings and `propr doctor`. */
    issue?: string;
}

/** When each remote runtime last started a probe. */
const startedAt = new Map<string, number>();

function positiveEnv(name: string, fallback: number, allowZero = false): number {
    const parsed = Number.parseInt(process.env[name] || '', 10);
    return Number.isFinite(parsed) && (parsed > 0 || (allowZero && parsed === 0)) ? parsed : fallback;
}

/**
 * The oldest remote measurement still handed out while no new probe can run
 * (no capacity, idle drain, an opted-in interval): any configured probe
 * interval plus one probe's time bound, the age a measurement reaches between
 * two probes that do run. Past it
 * the measurement no longer describes current usage and readers get nothing.
 */
export function remoteSnapshotMaxAgeMs(): number {
    return positiveEnv('AGENT_TANK_REMOTE_MIN_INTERVAL_MS', DEFAULT_REMOTE_MIN_INTERVAL_MS, true)
        + positiveEnv('AGENT_TANK_REMOTE_TIMEOUT_MS', DEFAULT_REMOTE_TIMEOUT_MS);
}

/** Test seam. */
export function resetRemoteBundledProbes(): void {
    startedAt.clear();
}

/**
 * Refresh expired Claude credentials in-process, in the managed store on this
 * instance's (writable) volume, before its files are copied to the probe. A
 * token rotated in the disposable copy would be lost; one rotated here is
 * persisted. Only a usable result admits Claude to the probe.
 */
async function refreshClaudeInStore(source: BundledRemoteSource): Promise<boolean> {
    const status = await ensureFreshClaudeCredentials(source.hostPath);
    await noteClaudeProbeRefresh(source.agent.id, source.hostPath, status);
    // The exact-account caller rebinds and retries before starting a remote probe.
    if (status === 'refreshed' && quotaRefreshPin(source.hostPath)) return false;
    if (PROBEABLE_CLAUDE_STATUSES.has(status)) return true;
    logger.debug({ agentAlias: source.entry.alias, status },
        'Skipping Claude in the remote Agent Tank probe: credentials are not known to be usable');
    return false;
}

/** Why a configured account was left out of its runtime's probe before it started. */
export const CLAUDE_CREDENTIALS_UNUSABLE_ISSUE =
    'Claude Code credentials could not be refreshed, so its usage was not measured this time.';

function credentialStoreMissingIssue(alias: string): string {
    return `The credential store of ${alias} is not on this instance, so its usage was not measured this time.`;
}

/**
 * Accounts still configured that a probe left out before it started (provider ->
 * alias and reason). They are not removed: their last measurement is kept and
 * shown stale with the reason until a probe measures them again.
 */
type Unprepared = Record<string, { alias: string; issue: string }>;

type GroupOutcome =
    | { status: 'ok'; stdout: string; aliases: Record<string, string>; unprepared: Unprepared; claudeLogin?: ClaudeProbeLogin }
    | { status: 'skipped'; issue?: string }
    | { status: 'failed'; issue: string };

function drainingForIdleStop(runtime: string): boolean {
    if (!isIdleShutdownPending()) return false;
    logger.debug({ runtime }, 'Remote Agent Tank probe skipped: the instance is draining for an idle stop');
    return true;
}

async function runGroup(backend: RemoteAgentTankBackend, group: BundledRemoteSource[], operator: boolean): Promise<GroupOutcome> {
    const { runtime } = backend;
    if (drainingForIdleStop(runtime)) return { status: 'skipped' };
    const last = startedAt.get(runtime);
    if (!operator && last !== undefined && Date.now() - last < positiveEnv('AGENT_TANK_REMOTE_MIN_INTERVAL_MS', DEFAULT_REMOTE_MIN_INTERVAL_MS, true)) {
        logger.debug({ runtime }, 'Remote Agent Tank probe skipped: the last one started too recently');
        return { status: 'skipped' };
    }
    // The probe copies the store from this filesystem: a directory that is not here has nothing to copy.
    const sources: BundledRemoteSource[] = [];
    const unprepared: Unprepared = {};
    for (const source of group) {
        const { provider, alias } = source.entry;
        if (!fs.existsSync(source.hostPath)) {
            unprepared[provider] = { alias, issue: credentialStoreMissingIssue(alias) };
            continue;
        }
        if (provider === 'claude' && !await refreshClaudeInStore(source)) {
            unprepared[provider] = { alias, issue: CLAUDE_CREDENTIALS_UNUSABLE_ISSUE };
            continue;
        }
        sources.push(source);
    }
    if (sources.length === 0) return { status: 'ok', stdout: '', aliases: {}, unprepared };
    // A drain may have begun while a Claude token refresh was awaited: nothing starts after it.
    if (drainingForIdleStop(runtime)) return { status: 'skipped' };

    startedAt.set(runtime, Date.now());
    // The Claude login the probe copies from the store as it starts.
    const claude = sources.find(source => source.entry.provider === 'claude');
    const claudeLogin = claude && stageClaudeProbeLogin(claude.agent.id, claude.hostPath);
    const outcome = await runRemoteAgentTankProbe(backend, sources.map(source => ({
        provider: source.entry.provider, agentType: source.agent.type, alias: source.entry.alias, hostPath: source.hostPath,
    })), { timeoutMs: positiveEnv('AGENT_TANK_REMOTE_TIMEOUT_MS', DEFAULT_REMOTE_TIMEOUT_MS) });
    switch (outcome.status) {
        // Accounts the probe could not prepare (no usable credential file) stay configured, unmeasured.
        case 'ok':
            return { status: 'ok', stdout: outcome.stdout, aliases: outcome.aliases, unprepared: { ...unprepared, ...outcome.skipped }, claudeLogin };
        case 'empty':
            return { status: 'ok', stdout: '', aliases: {}, unprepared: { ...unprepared, ...outcome.skipped } };
        case 'capacity':
            // Nothing ran: the next request may try again once a slot is free.
            startedAt.delete(runtime);
            logger.info({ runtime, reason: outcome.message }, 'Remote Agent Tank probe skipped: no free capacity');
            return { status: 'skipped', issue: `The usage probe waits for free ${runtime} capacity so it never delays an agent run. ${outcome.message}` };
        default:
            logger.warn({ runtime, reason: outcome.message }, 'Remote Agent Tank probe failed');
            return { status: 'failed', issue: `The usage probe on ${runtime} failed: ${outcome.message}` };
    }
}

/** Probe `sources` on the remote runtimes their agents use. Never throws. */
export async function runRemoteBundledProbes(
    sources: readonly BundledRemoteSource[],
    { operator = false }: { operator?: boolean } = {},
): Promise<RemoteBundledRun> {
    const groups = new Map<string, { backend: RemoteAgentTankBackend; sources: BundledRemoteSource[] }>();
    const issues = new Set<string>();
    const run: RemoteBundledRun = { results: [], skipped: false, retained: {}, unmeasured: {} };
    /** A configured account this run cannot measure keeps its last measurement, with the reason. */
    const leaveUnmeasured = (source: BundledRemoteSource, issue: string | undefined, scope: MeasurementProblem['scope']) => {
        run.retained[source.entry.provider] = source.entry.alias;
        if (issue) run.unmeasured[source.entry.provider] = { reason: issue, scope };
    };
    for (const source of sources) {
        let transport: BundledAgentTankTransport;
        try {
            transport = await resolveBundledTransport(source.agent, false);
        } catch (error) {
            transport = { kind: 'unavailable', reason: (error as Error).message };
        }
        if (transport.kind === 'remote') {
            const group = groups.get(transport.runtime) ?? { backend: transport.backend, sources: [] };
            group.sources.push(source);
            groups.set(transport.runtime, group);
        } else if (transport.kind === 'unavailable') {
            issues.add(transport.reason);
            leaveUnmeasured(source, transport.reason, 'probe');
        }
    }
    if (groups.size === 0) logger.warn({ reason: [...issues].join(' ') }, 'Bundled Agent Tank cannot run here');

    for (const group of groups.values()) {
        const outcome = await runGroup(group.backend, group.sources, operator);
        if (outcome.status === 'ok') {
            run.results.push({ stdout: outcome.stdout, aliases: outcome.aliases, measuredAt: Date.now(), claudeLogin: outcome.claudeLogin });
            for (const source of group.sources) {
                const unprepared = outcome.unprepared[source.entry.provider];
                if (unprepared?.alias !== source.entry.alias) continue;
                issues.add(unprepared.issue);
                leaveUnmeasured(source, unprepared.issue, 'provider');
            }
        } else {
            if (outcome.status === 'skipped') run.skipped = true;
            if (outcome.issue) issues.add(outcome.issue);
            for (const source of group.sources) leaveUnmeasured(source, outcome.issue, 'probe');
        }
    }
    if (issues.size) run.issue = [...issues].join(' ');
    return run;
}

/** Whether bundled mode can run here, and why not when it cannot. */
export interface BundledAgentTankAvailability {
    usable: boolean;
    /** Enabled agents with credentials Agent Tank could inspect. */
    agents: number;
    /** Where the probe runs: `docker`, `sprites`, `fly-machines`. */
    transports: string[];
    /** Why it cannot run (or cannot run for some agents). */
    reason?: string;
}

export const NO_BUNDLED_SOURCES_REASON = 'No enabled Claude Code, Codex or Antigravity agent has credentials for Agent Tank to inspect.';

/** Where the probe would run for each source, without starting anything. */
export async function evaluateBundledAvailability(
    sources: readonly Pick<BundledRemoteSource, 'agent'>[],
    docker: boolean,
): Promise<BundledAgentTankAvailability> {
    if (sources.length === 0) return { usable: false, agents: 0, transports: [], reason: NO_BUNDLED_SOURCES_REASON };
    const transports = new Set<string>();
    const reasons = new Set<string>();
    for (const source of sources) {
        const transport = await resolveBundledTransport(source.agent, docker);
        if (transport.kind === 'docker') transports.add('docker');
        else if (transport.kind === 'remote') transports.add(transport.runtime);
        else reasons.add(transport.reason);
    }
    const reason = reasons.size ? [...reasons].join(' ') : undefined;
    return { usable: transports.size > 0, agents: sources.length, transports: [...transports], ...(reason ? { reason } : {}) };
}
