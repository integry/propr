import { goalProviderAnswersQuestions } from '@propr/shared';
import { executeDockerCommand, type ExecutionResult } from '../claude/docker/dockerExecutor.js';
import { parseAntigravityJsonl } from './impl/utils/antigravityOutputParser.js';
import { hasNativeGoalControl } from '../goals.js';
import type { Agent, AgentType } from './types.js';

export interface GoalCapability {
    agentId: string;
    agentAlias: string;
    agentType: AgentType;
    goalCapable: boolean;
    lifecycle: {
        launch: 'native-goal' | 'goal-prompt';
        resume: 'native-goal' | 'whole-session';
        runningInput: 'live-steer' | 'safe-boundary-resume';
    } | null;
    /** The runtime the agent's goals run on, when goals are supported. */
    runtime?: string;
    /** `boundary` on runtimes that run goals as steps (Sprites, Fly Machines): input applies at the next boundary. */
    steering?: 'live' | 'boundary';
    controls: {
        liveInput: boolean;
        inputAtBoundary: boolean;
        modelAtBoundary: boolean;
        pauseAtBoundary: boolean;
        /**
         * The running goal can ask the operator a question that is shown under
         * "Needs you" and answered with goal input (Codex `requestUserInput`,
         * Claude's injected `ask_operator` tool).
         */
        operatorQuestions: boolean;
    };
    reason?: string;
}

type DockerExecutor = (
    command: string,
    args: string[],
    options?: Parameters<typeof executeDockerCommand>[2],
) => Promise<ExecutionResult>;

const REQUIRED_CODEX_GOAL_METHODS = [
    'thread/goal/get',
    'thread/goal/set',
    'thread/goal/clear',
] as const;
const FAILURE_CACHE_TTL_MS = 30_000;

function controlsFor(agent: Agent): GoalCapability['controls'] {
    const operatorQuestions = goalProviderAnswersQuestions(agent.config.type);
    return hasNativeGoalControl(agent.config.type)
        ? { liveInput: true, inputAtBoundary: true, modelAtBoundary: true, pauseAtBoundary: true, operatorQuestions }
        : { liveInput: false, inputAtBoundary: true, modelAtBoundary: true, pauseAtBoundary: true, operatorQuestions };
}

function lifecycleFor(agent: Agent): NonNullable<GoalCapability['lifecycle']> {
    return hasNativeGoalControl(agent.config.type)
        ? { launch: 'native-goal', resume: 'native-goal', runningInput: 'live-steer' }
        : { launch: 'goal-prompt', resume: 'whole-session', runningInput: 'safe-boundary-resume' };
}

function supportedCapability(agent: Agent): GoalCapability {
    return {
        agentId: agent.config.id,
        agentAlias: agent.config.alias,
        agentType: agent.config.type,
        goalCapable: true,
        lifecycle: lifecycleFor(agent),
        controls: controlsFor(agent),
    };
}

export const GOAL_CAPABILITY_COMMANDS: Partial<Record<AgentType, string>> = {
    claude: 'claude',
    codex: 'codex',
    antigravity: 'agy',
    grok: 'grok',
    pi: 'pi',
};

interface JsonMessage {
    id?: number;
    type?: string;
    subtype?: string;
    session_id?: string;
    result?: unknown;
    error?: { code?: number; message?: string };
}

function parseJsonLines(output: string): JsonMessage[] {
    const messages: JsonMessage[] = [];
    for (const line of output.split('\n')) {
        try { messages.push(JSON.parse(line) as JsonMessage); } catch { /* provider diagnostic */ }
    }
    return messages;
}

/** Retained for consumers that inspect recorded legacy handshakes. New probes use the schema. */
export function codexHandshakeSupportsNativeGoal(output: string): boolean {
    const messages = parseJsonLines(output);
    const initialized = messages.some(message => message.id === 1 && message.result !== undefined && !message.error);
    const goalProbes = [2, 3, 4, 5].map(id => messages.find(message => message.id === id));
    if (!initialized || goalProbes.some(probe => !probe)) return false;
    return goalProbes.every(probe => probe?.error?.code !== -32601
        && !/method not found|unknown method/i.test(probe?.error?.message || ''));
}

function collectJsonStrings(value: unknown, strings: Set<string>): void {
    if (typeof value === 'string') {
        strings.add(value);
        return;
    }
    if (Array.isArray(value)) {
        for (const item of value) collectJsonStrings(item, strings);
        return;
    }
    if (value && typeof value === 'object') {
        for (const item of Object.values(value as Record<string, unknown>)) collectJsonStrings(item, strings);
    }
}

/** Verify all native goal methods from Codex's generated experimental protocol schema. */
export function codexSchemaSupportsNativeGoal(output: string): boolean {
    try {
        const strings = new Set<string>();
        collectJsonStrings(JSON.parse(output), strings);
        return REQUIRED_CODEX_GOAL_METHODS.every(method => strings.has(method));
    } catch {
        return false;
    }
}

function cliHelpHasOption(output: string, option: string): boolean {
    const escaped = option.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^\\s*(?:-[^\\s,]+,?\\s+)?${escaped}(?:[\\s=<\\[]|$)`, 'm').test(output);
}

/** Claude goal mode needs persisted noninteractive sessions and exact-session resume. */
export function claudeHelpSupportsWholeSession(output: string): boolean {
    return ['--print', '--resume', '--output-format', '--no-session-persistence']
        .every(option => cliHelpHasOption(output, option));
}

/**
 * Claude native goals run `/goal` inside a live stream-json session: ProPR
 * assigns the session identity up front, steers input over stdin, and resumes
 * the exact session (which restores its goal) after a boundary.
 */
export function claudeHelpSupportsNativeGoal(output: string): boolean {
    return ['--print', '--resume', '--session-id', '--input-format', '--output-format']
        .every(option => cliHelpHasOption(output, option));
}

const CLAUDE_GOAL_PROBE_SEPARATOR = '===PROPR-CLAUDE-GOAL-PROBE===';

/**
 * `claude -p /goal` is a local command: with no goal set it prints its usage
 * without authentication or network access. Runtimes without a noninteractive
 * `/goal` send the text to the model instead, which fails offline.
 */
export function claudeGoalCommandProbeSucceeded(output: string): boolean {
    for (const line of output.split('\n')) {
        try {
            const message = JSON.parse(line) as { type?: string; result?: unknown };
            if (message.type === 'result' && typeof message.result === 'string') {
                return /No goal set\. Usage: `\/goal <condition>`/.test(message.result);
            }
        } catch { /* help text and entrypoint diagnostics */ }
    }
    return false;
}

/** Antigravity goal mode needs noninteractive stream output and exact-conversation resume. */
export function antigravityHelpSupportsWholeSession(output: string): boolean {
    return ['--print', '--conversation', '--output-format', '--disable-slash-commands']
        .every(option => cliHelpHasOption(output, option));
}

/**
 * Pi goals are whole sessions: print mode with JSON events, a ProPR-assigned
 * session ID for a new goal, an exact session file to resume, and a session
 * directory outside Pi's disposable home.
 */
export function piHelpSupportsWholeSession(output: string): boolean {
    return ['-p', '--mode', '--session', '--session-id', '--session-dir', '--no-session']
        .every(option => cliHelpHasOption(output, option));
}

const ANTIGRAVITY_GOAL_PROBE_SEPARATOR = '===PROPR-ANTIGRAVITY-GOAL-PROBE===';
/** The description Antigravity registers for its native `/goal` slash command. */
export const ANTIGRAVITY_GOAL_COMMAND_DESCRIPTION = 'Run until the specified goal is completely finished.';

/**
 * Print mode answers slash commands only after authenticating, so an offline
 * probe cannot run `/goal`. The CLI binary registers the command with a fixed
 * description; its presence proves the native goal command is built in.
 */
export function antigravityGoalCommandProbeSucceeded(output: string): boolean {
    return /^[1-9]\d*\s*$/m.test(output.trim());
}

export function claudeSessionIdentity(output: string): string | undefined {
    const init = parseJsonLines(output).find(message =>
        message.type === 'system' && message.subtype === 'init');
    return init?.session_id;
}

export function antigravityConversationIdentity(output: string): string | undefined {
    const parsed = parseAntigravityJsonl(output);
    return parsed.hasStreamEnvelopes && parsed.terminalStatus === 'success' && !parsed.protocolError
        ? parsed.conversationId
        : undefined;
}

function unsupportedCapability(agent: Agent, reason: string): GoalCapability {
    return {
        agentId: agent.config.id,
        agentAlias: agent.config.alias,
        agentType: agent.config.type,
        goalCapable: false,
        lifecycle: null,
        controls: { liveInput: false, inputAtBoundary: false, modelAtBoundary: false, pauseAtBoundary: false, operatorQuestions: false },
        reason,
    };
}

async function probeCodex(agent: Agent, executor: DockerExecutor): Promise<GoalCapability> {
    const schemaCommand = [
        'set -eu',
        'schema_dir="$(mktemp -d)"',
        'codex app-server generate-json-schema --experimental --out "$schema_dir" >/dev/null',
        'cat "$schema_dir/ClientRequest.json"',
    ].join('; ');
    const result = await executor('docker', [
        'run', '--rm', '--network', 'none', '--entrypoint', '/bin/sh',
        agent.config.dockerImage, '-c', schemaCommand,
    ], { timeout: 30_000 });
    return result.exitCode === 0 && codexSchemaSupportsNativeGoal(result.stdout)
        ? supportedCapability(agent)
        : unsupportedCapability(agent, 'Pinned Codex App Server schema does not expose native goal get, set, and clear methods');
}

async function probeClaude(agent: Agent, executor: DockerExecutor): Promise<GoalCapability> {
    const probeCommand = [
        'claude --help',
        `echo '${CLAUDE_GOAL_PROBE_SEPARATOR}'`,
        'claude -p /goal --output-format stream-json --verbose --no-session-persistence',
    ].join('; ');
    const result = await executor('docker', [
        'run', '--rm', '--network', 'none', '--entrypoint', '/bin/sh',
        agent.config.dockerImage, '-c', probeCommand,
    ], { timeout: 60_000 });
    const [help, goalProbe = ''] = result.stdout.split(CLAUDE_GOAL_PROBE_SEPARATOR);
    if (!claudeHelpSupportsNativeGoal(`${help}\n${result.stderr}`)) {
        return unsupportedCapability(agent, 'Pinned Claude runtime does not expose stream-json sessions with --session-id and exact --resume support');
    }
    return claudeGoalCommandProbeSucceeded(goalProbe)
        ? supportedCapability(agent)
        : unsupportedCapability(agent, 'Pinned Claude runtime does not provide a noninteractive native /goal command');
}

async function probeAntigravity(agent: Agent, executor: DockerExecutor): Promise<GoalCapability> {
    const probeCommand = [
        'agy --help',
        `echo '${ANTIGRAVITY_GOAL_PROBE_SEPARATOR}'`,
        `grep -c -a -F '${ANTIGRAVITY_GOAL_COMMAND_DESCRIPTION}' "$(readlink -f "$(command -v agy)")" || true`,
    ].join('; ');
    const result = await executor('docker', [
        'run', '--rm', '--network', 'none', '--entrypoint', '/bin/sh',
        agent.config.dockerImage, '-c', probeCommand,
    ], { timeout: 30_000 });
    const [help, goalProbe = ''] = result.stdout.split(ANTIGRAVITY_GOAL_PROBE_SEPARATOR);
    if (!antigravityHelpSupportsWholeSession(`${help}\n${result.stderr}`)) {
        return unsupportedCapability(agent, 'Pinned Antigravity runtime does not expose noninteractive --conversation resume and slash-command support');
    }
    return antigravityGoalCommandProbeSucceeded(goalProbe)
        ? supportedCapability(agent)
        : unsupportedCapability(agent, 'Pinned Antigravity runtime does not provide the native /goal command');
}

async function probePi(agent: Agent, executor: DockerExecutor): Promise<GoalCapability> {
    // The entrypoint is bypassed: no Pi dir is seeded and nothing is mounted. The
    // offline switches keep Pi's startup catalog and update checks off the network.
    const result = await executor('docker', [
        'run', '--rm', '--network', 'none', '-e', 'PI_OFFLINE=1', '-e', 'PI_SKIP_VERSION_CHECK=1', '-e', 'PI_TELEMETRY=0',
        '--entrypoint', '/bin/sh', agent.config.dockerImage, '-c', 'pi --help',
    ], { timeout: 30_000 });
    return piHelpSupportsWholeSession(`${result.stdout}\n${result.stderr}`)
        ? supportedCapability(agent)
        : unsupportedCapability(agent, 'Pinned Pi runtime does not expose print-mode JSON sessions with --session-id, --session and --session-dir');
}

/** Capability-probe the configured runtime without authentication or provider inference. */
export async function probeGoalCapability(
    agent: Agent,
    executor: DockerExecutor = executeDockerCommand,
): Promise<GoalCapability> {
    if (!agent.goalCapable) return unsupportedCapability(agent, 'Provider does not implement goal-session mode');
    try {
        if (agent.config.type === 'codex') return await probeCodex(agent, executor);
        if (agent.config.type === 'claude') return await probeClaude(agent, executor);
        if (agent.config.type === 'antigravity') return await probeAntigravity(agent, executor);
        if (agent.config.type === 'pi') return await probePi(agent, executor);
        return unsupportedCapability(agent, 'Provider has no proven goal-session transport');
    } catch (error) {
        return unsupportedCapability(agent, `Capability introspection failed: ${(error as Error).message}`);
    }
}

/**
 * Goals on Sprites and Fly Machines run as boundary steps. Those runtimes run
 * the agent CLI ProPR pins (Sprites) or builds into its agent image (Fly
 * Machines), so the session flags a goal step uses ship with ProPR and are not
 * probed with a local Docker run, which a Fly deployment has no daemon for.
 * Input and model changes apply at the next boundary, never live.
 */
export function remoteGoalCapability(agent: Agent, runtime: string): GoalCapability {
    if (!agent.goalCapable) return unsupportedCapability(agent, 'Provider does not implement goal-session mode');
    return {
        ...supportedCapability(agent),
        // A native goal (Antigravity's `/goal`) still launches and resumes natively; only its steering waits for a boundary.
        lifecycle: { ...lifecycleFor(agent), runningInput: 'safe-boundary-resume' },
        controls: { ...controlsFor(agent), liveInput: false },
        runtime,
        steering: 'boundary',
    };
}

interface CachedGoalCapability {
    capability: GoalCapability;
    expiresAt: number;
}

export class GoalCapabilityProbe {
    private cache = new Map<string, CachedGoalCapability>();

    constructor(
        private readonly failureCacheTtlMs = FAILURE_CACHE_TTL_MS,
        private readonly now: () => number = Date.now,
        private readonly probe: (agent: Agent) => Promise<GoalCapability> = probeGoalCapability,
    ) {}

    clear(): void {
        this.cache.clear();
    }

    async getAll(agents: Agent[], options: { force?: boolean } = {}): Promise<GoalCapability[]> {
        const { goalRuntimeRefusal } = await import('./runtime/agentExecutionCapabilities.js');
        const { isRemoteGoalRuntime, resolveAgentRuntimeKind, runsRemoteGoalSteps } = await import('./runtime/registry.js');
        const { effectiveAgentRuntimeName } = await import('./runtime/agentRuntimePackageProfile.js');
        const { agentRunnerKind, selectedAgentRuntimeNames } = await import('./runtime/runtimeSelection.js');
        const environment = { PROPR_AGENT_RUNTIME: await effectiveAgentRuntimeName(null) };
        return Promise.all(agents.map(async agent => {
            // Boundary-mode goals (Sprites, Fly Machines) run on the first runner listed; native goal
            // sessions ignore a runner list's order and run on its Docker runner, when it lists one.
            const kinds = selectedAgentRuntimeNames(agent.config, environment).map(agentRunnerKind);
            const runtime = runsRemoteGoalSteps(agent.config, environment)
                ? resolveAgentRuntimeKind(agent.config, environment)
                : kinds.find(kind => !goalRuntimeRefusal(kind, agent.config.type)) ?? kinds[0];
            const refusal = goalRuntimeRefusal(runtime, agent.config.type);
            if (refusal) return unsupportedCapability(agent, refusal);
            if (isRemoteGoalRuntime(runtime)) return remoteGoalCapability(agent, runtime);
            const cached = this.cache.get(agent.config.id);
            if (!options.force && cached && cached.expiresAt > this.now()) return cached.capability;
            const capability = await this.probe(agent);
            this.cache.set(agent.config.id, {
                capability,
                expiresAt: capability.goalCapable ? Number.POSITIVE_INFINITY : this.now() + this.failureCacheTtlMs,
            });
            return capability;
        }));
    }
}
