/**
 * Bundled Agent Tank transport.
 *
 * Runs `agent-tank --once --json --config <generated>` inside the unified
 * `propr/agent` image, with each enabled agent's credential directory
 * bind-mounted read-only at the same container path the agent runtime uses.
 * No host install, no daemon, no container networking to get wrong.
 *
 * Everything Docker-specific (image resolution, mounts, timeouts) and every
 * assumption about the Agent Tank config/output schema lives here, so the HTTP
 * transport stays readable and an upstream schema change is a local edit.
 */

import { randomBytes } from 'node:crypto';
import logger from '../utils/logger.js';
import { getEventPublisher } from '../utils/eventPublisher.js';
import { executeDockerCommand } from '../claude/docker/dockerExecutor.js';
import { MAX_RETURNED_CREDENTIAL_BYTES, readRegularFileInside } from '../agents/credentials/broker.js';
import {
    buildClaudeRefreshScript,
    ensureFreshClaudeCredentials,
    settleClaudeHostRefresh,
    type ClaudeOAuthRefreshStatus,
} from './agentTankClaudeOAuthRefresh.js';
import { noteClaudeProbeMeasured, noteClaudeProbeRefresh, stageClaudeProbeLogin } from './agentTankClaudeLoginOutcome.js';
import { isUsableAgentTankStatus, parseAgentTankStatusMap, toProprAgent, type AgentStatusResponse } from './agentTankTypes.js';
import { buildBundledUsageView, describesConfiguredAccount, noteUnmeasured, outstandingProbeIssue, recordLastKnown, resetLastKnown, type BundledUsageView } from './agentTankBundledLastKnown.js';

export type { BundledUsageView };
import {
    entryCapturedAt, freshEntries, retainCachedEntries, toCachedSnapshot,
    type BundledRunResult, type CachedSnapshot, type MeasuredRun,
} from './agentTankBundledSnapshot.js';
import { bundledDockerAvailable } from './agentTankBundledTransport.js';
import { collectBundledAgents, configuredBundledAccounts, resolveAgentImage, type BundledCredentialSource } from './agentTankBundledSources.js';
import { backendSharesHostFilesystem, buildCredentialMountArgs, missingBindSources, mountField } from './agentTankBundledMounts.js';

export { missingBindSources };
import { buildBundledAgentTankConfig, type BundledAgentTankEntry } from './agentTankBundledConfig.js';

export { buildBundledAgentTankConfig, type BundledAgentTankEntry };
import {
    CLAUDE_CREDENTIALS_UNUSABLE_ISSUE,
    evaluateBundledAvailability,
    PROBEABLE_CLAUDE_STATUSES,
    remoteSnapshotMaxAgeMs, resetRemoteBundledProbes,
    runRemoteBundledProbes,
    type BundledAgentTankAvailability,
} from './agentTankBundledRemote.js';

/**
 * A bundled refresh starts a container and drives interactive `/usage` calls
 * through a PTY, so it is slow by nature. Capacity reads use the cache; per-call
 * measurements await a bounded refresh without delaying model execution.
 */
const DEFAULT_REFRESH_TIMEOUT_MS = 120_000;
/**
 * Provider usage windows move on the order of minutes, so a 60s snapshot is
 * plenty fresh for a capacity gauge while keeping container churn near zero.
 */
const DEFAULT_CACHE_TTL_MS = 60_000;
/**
 * Past this age a snapshot is too stale to subtract for a per-call delta: two
 * LLM calls could both read the same snapshot and report a bogus zero delta, or
 * a very old snapshot could attribute unrelated consumption to this call. We
 * would rather record no delta than a wrong one.
 */
const DELTA_FRESHNESS_MS = 90_000;

/** Upper bound for the container that refreshes Claude credentials on the host. */
const HOST_REFRESH_TIMEOUT_MS = 60_000;

const CONTAINER_CONFIG_FILE = '/tmp/propr-agent-tank/config.json';

/** Carries the generated config into the container (see `CONFIG_BOOTSTRAP`). */
const CONFIG_ENV_VAR = 'PROPR_AGENT_TANK_CONFIG';

/**
 * Materialize the generated config *inside* the container instead of
 * bind-mounting it from this process's filesystem.
 *
 * The backend normally runs in its own container and drives the host Docker
 * daemon, so a backend-local pathname is not a usable bind source: the daemon
 * resolves bind sources on the host, where the generated file does not exist,
 * and would hand Agent Tank an empty directory instead of its config. No file
 * mode or directory permission can bridge two filesystem namespaces. Every
 * other mount in the run is a credential directory whose path already went
 * through the deployment's host mapping (`resolveConfigPath` /
 * `resolveCodexConfigPath`); the generated config has no such mapping, so it
 * travels in the run itself and the container writes it as the user that reads
 * it. The config holds provider keys and container paths only - no secrets - so
 * an environment variable is a safe carrier. The `--rm` container takes the
 * file with it, so there is nothing host-side left to clean up.
 */
const CONFIG_BOOTSTRAP = [
    'set -e',
    'umask 077',
    'mkdir -p "$(dirname "$1")"',
    `printf %s "$${CONFIG_ENV_VAR}" > "$1"`,
    'exec node /home/node/agent-tank-runtime.mjs "$1" --run',
].join('; ');

/** A run that started nothing (remote probe throttled, capacity busy, idle drain): the cache stays as it is. */
const SKIPPED = 'skipped' as const;
type BundledRunOutcome = MeasuredRun | undefined | typeof SKIPPED;

let cached: CachedSnapshot | undefined;
// Coalesces concurrent refresh requests onto a single container run. Without
// this, the sidebar poll and a task's post-call probe could each spawn one.
let inFlight: Promise<BundledRunOutcome> | undefined;
/** Whether the run in flight includes a remote probe (slow: callers read the cache instead of waiting it out). */
let inFlightRemote = false;
/** Why the last run produced no snapshot, for Settings and `propr doctor`. */
let lastProbeIssue: string | undefined;
/** The last refresh started no probe (remote interval, capacity, idle drain) or was not waited for. */
let lastRefreshDeferred = false;
/** When a display read last started a background refresh (see `readBundledStatusesWithoutWaiting`). */
let lastBackgroundStartAt: number | undefined;
/** Cooldown deadline after Anthropic's usage endpoint returns HTTP 429, so background probes stop hammering it. */
let claudeRateLimitedUntil: number | undefined;

const DEFAULT_CLAUDE_RATE_LIMIT_COOLDOWN_MS = 15 * 60_000;
const MIN_CLAUDE_RATE_LIMIT_COOLDOWN_MS = 60_000;
const MAX_CLAUDE_RATE_LIMIT_COOLDOWN_MS = 60 * 60_000;

function readPastedClaudeOAuthToken(hostPath: string): string | undefined {
    if (!backendSharesHostFilesystem()) return undefined;
    try {
        const file = readRegularFileInside(hostPath, 'settings.json', MAX_RETURNED_CREDENTIAL_BYTES);
        if (!file || file === 'oversized') return undefined;
        const parsed = JSON.parse(file.content.toString('utf8')) as { env?: Record<string, unknown> };
        const token = parsed?.env?.CLAUDE_CODE_OAUTH_TOKEN;
        return typeof token === 'string' && token.trim() ? token.trim() : undefined;
    } catch {
        return undefined;
    }
}

function resolveClaudeOAuthToken(source: BundledCredentialSource): string | undefined {
    return source.agent.envVars?.CLAUDE_CODE_OAUTH_TOKEN?.trim() || readPastedClaudeOAuthToken(source.hostPath);
}

function recordClaudeRateLimitCooldown(agents: Record<string, AgentStatusResponse>): void {
    const claude = agents.claude;
    if (!claude) return;
    if (isUsableAgentTankStatus(claude)) {
        claudeRateLimitedUntil = undefined;
        return;
    }
    const error = claude.error ?? '';
    if (!/429|rate.?limit/i.test(error)) return;
    const match = error.match(/retry\s+after\s+(\d+)\s*s/i);
    if (!match) return;
    const parsedSeconds = Number.parseInt(match[1], 10);
    const cooldownMs = Number.isFinite(parsedSeconds)
        ? Math.min(MAX_CLAUDE_RATE_LIMIT_COOLDOWN_MS, Math.max(MIN_CLAUDE_RATE_LIMIT_COOLDOWN_MS, parsedSeconds * 1000))
        : DEFAULT_CLAUDE_RATE_LIMIT_COOLDOWN_MS;
    claudeRateLimitedUntil = Date.now() + cooldownMs;
    logger.warn({ cooldownSeconds: Math.round(cooldownMs / 1000) },
        'Claude usage API returned rate limit; backing off bundled Claude probes');
}
/**
 * Whether the run in flight should announce its measurement when it lands:
 * someone read or waited for usage without getting the result (a display read,
 * or a bounded refresh that gave up), so open sidebars must be told. One flag
 * per run, so a run announces at most once however many readers joined it.
 */
let inFlightAnnounce: { wanted: boolean } | undefined;
/** Shown with the last-known rows while a refresh is still measuring and nothing went wrong. */
const PROBE_RUNNING_ISSUE = 'A usage probe is still running; usage updates when it finishes.';

function timeoutMs(): number {
    const parsed = Number.parseInt(process.env.AGENT_TANK_BUNDLED_TIMEOUT_MS || '', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_REFRESH_TIMEOUT_MS;
}

function cacheTtlMs(): number {
    const parsed = Number.parseInt(process.env.AGENT_TANK_BUNDLED_CACHE_TTL_MS || '', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CACHE_TTL_MS;
}

/**
 * ONE OF TWO PLACES that know the Agent Tank output schema. Agent Tank 0.10
 * `--once --json` prints `{ providers: [...] }` in its canonical shape, keyed
 * here by the pinned `id`; 0.9.x printed a bare map keyed by agent id, and an
 * `{ agents: {...} }` envelope is accepted too, so an image built against
 * either release keeps working (see `parseAgentTankStatusMap`).
 */
export function parseBundledAgentTankOutput(stdout: string): Record<string, AgentStatusResponse> {
    const trimmed = stdout.trim();
    if (!trimmed) return {};
    // `--once --json` may be preceded by banner lines; start at the first brace
    // rather than assuming the whole buffer parses.
    const start = trimmed.indexOf('{');
    if (start < 0) return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(trimmed.slice(start));
    } catch (error) {
        logger.warn({ error: (error as Error).message }, 'Bundled Agent Tank produced unparseable JSON');
        return {};
    }
    return parseAgentTankStatusMap(parsed);
}

export type { BundledAgentTankAvailability };

/**
 * Whether bundled mode would actually report something: at least one enabled
 * agent is an Agent Tank provider with credentials, and a probe can run for
 * it - a Docker daemon, or the Sprites / Fly Machines runtime the agent uses.
 * Starts nothing.
 */
export async function bundledAgentTankAvailability(): Promise<BundledAgentTankAvailability> {
    try {
        return await evaluateBundledAvailability(await collectBundledAgents(), bundledDockerAvailable());
    } catch (error) {
        logger.debug({ error: (error as Error).message }, 'Could not determine bundled Agent Tank eligibility');
        return { usable: false, agents: 0, transports: [], reason: 'Could not read the agent configuration.' };
    }
}

/**
 * True when bundled mode would actually report something. Used by the
 * detection banner so a fresh install with no usable agent, or a deployment
 * that has no way to run the probe, is not nagged to enable it.
 */
export async function canRunBundledAgentTank(): Promise<boolean> {
    return (await bundledAgentTankAvailability()).usable;
}

/** Whether the last refresh deferred its measurement instead of failing (a per-call reader then stays quiet). */
export function isBundledRefreshDeferred(): boolean {
    return lastRefreshDeferred;
}

/** Why the last bundled run produced no snapshot, or undefined after a successful one. */
export function getBundledAgentTankProbeIssue(): string | undefined {
    return lastProbeIssue;
}


/**
 * Refresh expired Claude credentials where the rotated token can be persisted:
 * in this process when it can read and replace the file, otherwise in a
 * container that mounts the daemon-visible directory. That container runs only
 * the refresh, never a provider CLI, so it alone gets a writable mount.
 *
 * Only a backend that shares the daemon's filesystem may judge the credentials
 * locally. Inside the backend container a host path that also exists here can
 * still name a different directory (explicit absolute paths are not mapped),
 * so a local `fresh` would say nothing about the store the probe mounts. There
 * the daemon-mounted refresh is the only evidence that admits Claude.
 */
async function refreshClaudeCredentials(
    source: BundledCredentialSource,
    image: string,
): Promise<ClaudeOAuthRefreshStatus> {
    if (backendSharesHostFilesystem()) {
        const local = await ensureFreshClaudeCredentials(source.hostPath);
        if (local !== 'unwritable' && local !== 'inaccessible') return local;
    }

    try {
        const result = await executeDockerCommand('docker', [
            'run', '--rm', '--user', '0:0', '--entrypoint', 'node',
            '--name', `propr-agent-tank-refresh-${randomBytes(6).toString('hex')}`,
            '-e', 'PROPR_AGENT_TYPE=agent-tank',
            '--mount', [
                'type=bind',
                mountField('source', source.hostPath),
                mountField('target', source.entry.configPath),
            ].join(','),
            image,
            '-e', buildClaudeRefreshScript(source.hostPath, source.entry.configPath),
        ], {
            timeout: Math.min(timeoutMs(), HOST_REFRESH_TIMEOUT_MS), costCapExempt: true,
            networkPolicyExempt: 'Claude credential refresh runs only ProPR code and calls the provider token endpoint',
        });
        // 125: the daemon never started the container, so no token was spent.
        if (result.exitCode === 125) {
            logger.warn({ stderr: (result.stderr || '').slice(0, 500) },
                'Claude credential refresh container could not start');
            return 'failed';
        }
        return settleClaudeHostRefresh(source.hostPath, result.exitCode === 0 ? result.stdout || '' : '');
    } catch (error) {
        logger.warn({ error: (error as Error).message }, 'Claude credential refresh container threw');
        return settleClaudeHostRefresh(source.hostPath, '');
    }
}

async function runDockerProbe(
    dockerSources: BundledCredentialSource[],
    options: { operator?: boolean } = {},
): Promise<MeasuredRun | undefined> {
    let sources = dockerSources;
    // An account left out below keeps its last measurement on display, stale
    // with its reason (see `recordLastKnown`).
    const unmeasured: Record<string, string> = {};
    const backedOffStatuses: Record<string, AgentStatusResponse> = {};
    const backedOffAliases: Record<string, string> = {};
    const unmeasuredRun = (): MeasuredRun => ({
        agents: backedOffStatuses,
        aliases: backedOffAliases,
        unmeasured,
    });
    try {
        const image = await resolveAgentImage();

        // Pre-refresh expired Claude OAuth tokens in the host store before mounting
        // read-only into the disposable container, so single-use refresh tokens
        // are persisted instead of discarded on container exit.
        const probeable: BundledCredentialSource[] = [];
        for (const source of sources) {
            if (source.entry.provider === 'claude') {
                if (!options.operator && claudeRateLimitedUntil && Date.now() < claudeRateLimitedUntil) {
                    const remainingSec = Math.max(1, Math.ceil((claudeRateLimitedUntil - Date.now()) / 1000));
                    logger.debug({ agentAlias: source.entry.alias, remainingSec },
                        'Skipping Claude in bundled Agent Tank during Anthropic rate-limit cooldown');
                    const message = `Claude usage API is rate-limited; retrying in ${remainingSec}s.`;
                    unmeasured[source.entry.provider] = message;
                    backedOffStatuses[source.entry.provider] = {
                        name: source.entry.provider,
                        usage: {},
                        error: message,
                        windows: [],
                    };
                    backedOffAliases[source.entry.provider] = source.entry.alias;
                    continue;
                }
                const longLivedToken = resolveClaudeOAuthToken(source);
                if (!longLivedToken) {
                    const status = await refreshClaudeCredentials(source, image);
                    await noteClaudeProbeRefresh(source.agent.id, source.hostPath, status);
                    // Anything else is either still expired or unknown. Agent Tank
                    // would then retry the refresh inside the container: traffic the
                    // cooldown must stop, and a rotated token that dies with the
                    // container if it works.
                    if (!PROBEABLE_CLAUDE_STATUSES.has(status)) {
                        logger.debug({ agentAlias: source.entry.alias, status },
                            'Skipping Claude in bundled Agent Tank: credentials are not known to be usable');
                        unmeasured[source.entry.provider] = CLAUDE_CREDENTIALS_UNUSABLE_ISSUE;
                        continue;
                    }
                }
            }
            probeable.push(source);
        }
        sources = probeable;
        if (sources.length === 0) return unmeasuredRun();

        // The daemon reports missing bind sources one run at a time and each
        // retry drops at least one, so this many attempts is always enough.
        const maxAttempts = sources.length;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            const entries = sources.map(source => source.entry);
            const aliases = Object.fromEntries(entries.map(entry => [entry.provider, entry.alias]));
            // The Claude login the container is about to read from its mount.
            const claude = sources.find(source => source.entry.provider === 'claude');
            const claudeOAuthToken = claude ? resolveClaudeOAuthToken(claude) : undefined;
            const claudeLogin = claude && !claudeOAuthToken ? stageClaudeProbeLogin(claude.agent.id, claude.hostPath) : undefined;

            const result = await executeDockerCommand('docker', [
                'run', '--rm', '--user', '0:0', '--entrypoint', '/bin/sh',
                // No inbound/outbound needs beyond the provider APIs the CLIs call;
                // we do not add --network none because `/usage` for some providers
                // hits the provider API.
                '--name', `propr-agent-tank-${randomBytes(6).toString('hex')}`,
                '-e', 'PROPR_AGENT_TYPE=agent-tank',
                '-e', `${CONFIG_ENV_VAR}=${buildBundledAgentTankConfig(entries)}`,
                ...(claudeOAuthToken ? ['-e', 'CLAUDE_CODE_OAUTH_TOKEN'] : []),
                ...buildCredentialMountArgs(sources),
                image,
                // `sh -c <script> <$0> <$1>`: the config path is passed as an
                // argument rather than interpolated, so the script itself stays a
                // fixed string.
                '-c', CONFIG_BOOTSTRAP, 'propr-agent-tank', CONTAINER_CONFIG_FILE,
                // A usage probe runs around agent calls, possibly inside a capped
                // run, but spends nothing: a run stopped at its cap still reads usage.
            ], {
                timeout: timeoutMs(), costCapExempt: true,
                ...(claudeOAuthToken ? { extraEnvVars: { CLAUDE_CODE_OAUTH_TOKEN: claudeOAuthToken } } : {}),
                // Read-only credential mounts and ProPR's own probe, never repository or agent code.
                networkPolicyExempt: 'Agent Tank usage probe runs only ProPR code and reads provider usage APIs',
            });

            if (result.exitCode === 0) {
                const agents = parseBundledAgentTankOutput(result.stdout || '');
                recordClaudeRateLimitCooldown(agents);
                await noteClaudeProbeMeasured(claudeLogin, agents.claude, Date.now());
                return {
                    agents: { ...backedOffStatuses, ...agents },
                    aliases: { ...backedOffAliases, ...aliases },
                    unmeasured,
                };
            }

            const stderr = result.stderr || '';
            const missing = new Set(missingBindSources(stderr));
            const remaining = sources.filter(source => !missing.has(source.hostPath));
            if (remaining.length === sources.length) {
                logger.warn({ exitCode: result.exitCode, stderr: stderr.slice(0, 500) },
                    'Bundled Agent Tank run failed');
                lastProbeIssue = `The Agent Tank container exited with code ${result.exitCode}.`;
                return undefined;
            }
            logger.warn({ missingCredentialSources: [...missing] },
                'Bundled Agent Tank credential directories are missing on the Docker host; inspecting the remaining agents');
            for (const source of sources) {
                if (!missing.has(source.hostPath)) continue;
                unmeasured[source.entry.provider] =
                    `The credential directory of ${source.entry.alias} is missing on the Docker host, so its usage was not measured this time.`;
            }
            if (remaining.length === 0) return unmeasuredRun();
            sources = remaining;
        }
        return undefined;
    } catch (error) {
        logger.warn({ error: (error as Error).message }, 'Bundled Agent Tank run threw');
        lastProbeIssue = `The Agent Tank container could not run: ${(error as Error).message}`;
        return undefined;
    }
}


/** Run the Docker probe when there is a daemon; otherwise one remote probe per runtime the agents use. */
async function runBundledAgentTank(options: { operator?: boolean } = {}): Promise<BundledRunOutcome> {
    let sources: BundledCredentialSource[];
    try {
        sources = await collectBundledAgents();
    } catch (error) {
        logger.warn({ error: (error as Error).message }, 'Bundled Agent Tank could not read the agent configuration');
        lastProbeIssue = 'Could not read the agent configuration.';
        return undefined;
    }
    if (sources.length === 0) {
        logger.debug('Bundled Agent Tank skipped: no enabled agent has a usable credential directory');
        return { agents: {}, aliases: {} };
    }
    if (bundledDockerAvailable()) return runDockerProbe(sources, options);

    const run = await runRemoteBundledProbes(sources, options);
    if (run.issue) lastProbeIssue = run.issue;
    if (run.results.length > 0) {
        // Each runtime's entries carry the time its own probe returned, not the end of the run.
        const measured: BundledRunResult & { measuredAt: Record<string, number> } = { agents: {}, aliases: {}, measuredAt: {} };
        for (const result of run.results) {
            const agents = parseBundledAgentTankOutput(result.stdout);
            await noteClaudeProbeMeasured(result.claudeLogin, agents.claude, result.measuredAt);
            Object.assign(measured.agents, agents);
            Object.assign(measured.aliases, result.aliases);
            for (const provider of Object.keys(agents)) measured.measuredAt[provider] = result.measuredAt;
        }
        return {
            ...measured,
            retained: retainCachedEntries(cached, run.retained, remoteSnapshotMaxAgeMs(), Date.now()),
            unmeasured: run.unmeasured,
        };
    }
    noteUnmeasured(run.unmeasured); // Nothing measured: those accounts show stale with their reason.
    return run.skipped ? SKIPPED : undefined;
}

/** Cache-only read. Safe on the hot path: never spawns a container. */
export function getCachedBundledStatuses(options: { maxAgeMs?: number } = {}): Record<string, AgentStatusResponse> | undefined {
    if (!cached) return undefined;
    const maxAge = options.maxAgeMs ?? cacheTtlMs();
    return Date.now() - cached.capturedAt <= maxAge ? cached.agents : undefined;
}

/**
 * Cache-only read bounded by the delta freshness window. Each entry is judged
 * by its own measurement time: an entry kept from an earlier probe of another
 * runtime is left out instead of hiding the entries measured just now.
 */
export function getBundledStatusesForDelta(): Record<string, AgentStatusResponse> | undefined {
    return freshEntries(cached, DELTA_FRESHNESS_MS, Date.now());
}

/**
 * Cache-only read for an alias-specific question: "how much capacity is left on
 * the account configured as `alias`?".
 *
 * Only one alias per provider is inspected per run (see `collectBundledAgents`),
 * so a snapshot describes exactly one configured account. Answering for a
 * different alias of the same provider would hand out another account's usage,
 * so the cached provenance - not the snapshot's `name`, which is pinned to the
 * provider key - decides whether we can answer at all.
 */
export function getBundledStatusForAlias(
    alias: string,
    options: { maxAgeMs?: number } = {}
): AgentStatusResponse | undefined {
    if (!cached) return undefined;
    const maxAge = options.maxAgeMs ?? DELTA_FRESHNESS_MS;
    const provider = Object.entries(cached.aliases)
        .find(([, snapshotAlias]) => snapshotAlias === alias)?.[0];
    if (!provider) {
        logger.debug({ alias, inspectedAliases: Object.values(cached.aliases) },
            'No bundled Agent Tank snapshot belongs to this alias');
        return undefined;
    }
    // Each runtime is probed on its own schedule: judge this entry by its own measurement time.
    if (Date.now() - entryCapturedAt(cached, provider) > maxAge) return undefined;
    return cached.agents[provider];
}

/**
 * Start a run, or join the one already in flight. Only a run that measured
 * something replaces the cache: a transient failure must not blank out a good
 * recent snapshot, and a runtime left unmeasured keeps its own entry.
 */
function startBundledRun(options: { operator?: boolean } = {}): Promise<BundledRunOutcome> {
    if (inFlight) return inFlight;
    // Decided before the run starts, so the first caller already gets the bounded wait.
    inFlightRemote = !bundledDockerAvailable();
    const announce = { wanted: false };
    inFlightAnnounce = announce;
    inFlight = runBundledAgentTank({ operator: options.operator })
        .then(async result => {
            if (result && result !== SKIPPED) {
                const now = Date.now();
                cached = toCachedSnapshot(result, now);
                // Recorded against the enabled accounts, not the sources this run could
                // read: an account whose credential directory is unreadable for now
                // keeps its last measurement, stale, instead of reading as removed.
                const accounts = await configuredBundledAccounts().catch(error => {
                    logger.debug({ error: (error as Error).message }, 'Could not read the agent configuration to record usage');
                    return undefined;
                });
                await recordLastKnown(cached, accounts, now, result);
                lastProbeIssue = outstandingProbeIssue(); // kept until the affected accounts recover
                if (announce.wanted) void announceBundledUsage();
                return { agents: cached.agents, aliases: cached.aliases };
            }
            return result;
        })
        .finally(() => {
            inFlight = undefined;
            inFlightRemote = false;
            if (inFlightAnnounce === announce) inFlightAnnounce = undefined;
        });
    return inFlight;
}

/** Ask the run in flight, whoever started it, to announce its measurement when it lands. */
function announceInFlightRun(): void {
    if (inFlightAnnounce) inFlightAnnounce.wanted = true;
}

/** Tell every open sidebar to re-read usage; the shell broadcaster pushes the new snapshot. */
async function announceBundledUsage(): Promise<void> {
    try {
        await getEventPublisher().publishUsageUpdate({ source: 'agent-tank', occurredAt: new Date().toISOString() });
    } catch (error) {
        logger.debug({ error: (error as Error).message }, 'Could not announce the bundled Agent Tank refresh');
    }
}

/**
 * Display read that never waits for a probe (the sidebar, `/status`, the usage
 * watcher). Answers with the entries each measured within the cache TTL, or
 * `undefined` when none is, so the Usage view shows the last-known entries of
 * the others marked stale. Once an entry is past the TTL a refresh starts in
 * the background (or the one in flight is joined), and when it measures
 * something a usage update goes out so open sidebars receive the new snapshot
 * over the socket. Only a manual refresh waits for a probe.
 *
 * A background run that measured nothing is not retried before another cache
 * TTL has passed, so a failing probe is not restarted by every read (each
 * announcement triggers a read).
 */
export function readBundledStatusesWithoutWaiting(): Record<string, AgentStatusResponse> | undefined {
    const now = Date.now();
    // Each entry is judged by its own measurement time: one runtime left
    // unmeasured must not make another's just-taken measurement read as stale.
    const fresh = freshEntries(cached, cacheTtlMs(), now);
    if (getCachedBundledStatuses()) return fresh;
    if (inFlight) {
        // A probe started elsewhere (a manual or per-call refresh) is still
        // running: this reader did not get its result, so it is pushed when it lands.
        announceInFlightRun();
    } else if (lastBackgroundStartAt === undefined || now - lastBackgroundStartAt >= cacheTtlMs()) {
        lastBackgroundStartAt = now;
        const run = startBundledRun();
        announceInFlightRun();
        void run
            .then(outcome => { lastRefreshDeferred = outcome === SKIPPED; })
            .catch(error => logger.debug({ error: (error as Error).message }, 'Background bundled Agent Tank refresh failed'));
    }
    // Entries past the TTL are left out: the view shows their last-known rows marked stale.
    return fresh;
}

/**
 * Return a fresh snapshot, reusing the cache when it is young enough and
 * coalescing concurrent callers onto one container run.
 *
 * `operator` marks an explicit refresh by a person (the Settings refresh
 * button): it is not held back by an opted-in remote probe interval.
 */
export async function refreshBundledStatuses(
    options: { force?: boolean; operator?: boolean; phase?: 'pre-call' | 'post-call' } = {}
): Promise<Record<string, AgentStatusResponse> | undefined> {
    if (options.phase) {
        // A run already in flight may have read provider usage before the call
        // ended. Wait for it, then start a new run for the post-call measurement.
        // Bound the entire wait, including that earlier run and any bind retries.
        const precedingRun = inFlight;
        let expired = false;
        const refresh = async () => {
            if (options.phase === 'pre-call') {
                return getBundledStatusesForDelta() ?? refreshBundledStatuses({ force: true });
            }
            if (precedingRun) await precedingRun;
            if (expired) return undefined;
            return refreshBundledStatuses({ force: true });
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                refresh(),
                new Promise<undefined>(resolve => {
                    timer = setTimeout(() => { expired = true; resolve(undefined); }, timeoutMs());
                }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    }
    if (!options.force) {
        const fresh = getCachedBundledStatuses();
        if (fresh) return fresh;
    }
    const run = startBundledRun({ operator: options.operator });
    // A remote probe may still be provisioning its Sprite: answer from the
    // cache after the usual bound instead of holding the request for minutes.
    const pending = Symbol('pending');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([run, ...(inFlightRemote
        ? [new Promise<typeof pending>(resolve => { timer = setTimeout(() => resolve(pending), timeoutMs()); })] : [])])
        .finally(() => clearTimeout(timer));
    lastRefreshDeferred = outcome === pending || outcome === SKIPPED;
    // The caller stopped waiting: the probe pushes its result when it lands.
    if (outcome === pending) announceInFlightRun();
    if (outcome !== pending && outcome !== SKIPPED) return outcome?.agents;
    // Nothing new was measured (no probe started, or one is still running): a
    // forced caller asked for a new measurement and did not get one; anyone else
    // gets the entries held, but only within the remote polling cadence - never
    // an expired measurement indefinitely while no probe can run.
    const held = freshEntries(cached, Math.max(cacheTtlMs(), remoteSnapshotMaxAgeMs()), Date.now());
    if (outcome === pending && !held) lastProbeIssue ??= cached
        ? 'The last usage measurement expired; a new usage probe is still running and usage reappears once it finishes.'
        : 'The first usage probe is still starting its Sprite or Machine; usage appears once it finishes.';
    return options.force ? undefined : held;
}

/**
 * The Usage display's view in bundled mode (see `buildBundledUsageView`): the
 * last measurement of an account the latest refresh left out stays on display,
 * marked stale, with the probe issue alongside it. Never used for capacity.
 *
 * Each row is checked against the configuration now, not the one the last
 * probe saw: a cached or kept measurement of an account since removed or
 * replaced is never shown as that provider's usage.
 */
export async function getBundledUsageView(current: Record<string, AgentStatusResponse> | undefined): Promise<BundledUsageView> {
    const accounts = await configuredBundledAccounts().catch(error => {
        logger.debug({ error: (error as Error).message }, 'Could not read the agent configuration for the usage view');
        return undefined;
    });
    const replaced = new Set(Object.entries(cached?.aliases ?? {})
        .filter(([provider, alias]) => accounts && !describesConfiguredAccount(provider, alias, accounts))
        .map(([provider]) => toProprAgent(provider)));
    const shown = current && Object.fromEntries(Object.entries(current).filter(([name]) => !replaced.has(name)));
    return buildBundledUsageView(shown, lastProbeIssue ?? (inFlight ? PROBE_RUNNING_ISSUE : undefined), accounts);
}

/** Fire-and-forget refresh used by hot paths that must not await a container. */
export function scheduleBundledRefresh(): void {
    void refreshBundledStatuses().catch(() => { /* best-effort by design */ });
}

/** Test seam. */
export function clearBundledAgentTankCache(): void {
    cached = undefined;
    inFlight = undefined;
    inFlightRemote = false;
    inFlightAnnounce = undefined;
    lastProbeIssue = undefined;
    lastRefreshDeferred = false;
    lastBackgroundStartAt = undefined;
    claudeRateLimitedUntil = undefined;
    resetRemoteBundledProbes();
    resetLastKnown();
}
