import fs from 'fs';
import path from 'node:path';
import type { AgentConfig, AgentToolPolicy } from '../../types.js';
import type { PiThinkingLevel } from '../../../config/configManagerReasoning.js';
import { buildAgentGitCredentialArgs, buildAgentGitMountArgs } from '../../agentGitAccess.js';
import { agentContainerNetwork } from '../../agentContainerNetwork.js';
import { piToolPolicyArgs } from '../../agentToolPolicy.js';
import { applyAgentRunLaunchWrapper } from '../../../claude/docker/repoSetupWrapper.js';
import { resolveAgentContainerResources } from '../../agentContainerResources.js';
import { AGENT_WORKSPACE_PATH, AgentRunSpecBuilder, agentRunMcpGrant, agentRunNetwork } from '../../runtime/agentRunSpec.js';
import { renderDockerRunArgs } from '../../runtime/dockerRunArgs.js';
import { PI_CONTAINER_SOURCE_DIR } from '../../runtime/remoteRunMounts.js';
import type { AgentRunSpec } from '../../runtime/types.js';
import { openCodeEnvVarRejection } from '../openCodeEnvForwarding.js';
import { supportedPiThinkingLevel, toPiCliModel } from '../piModelIds.js';
import { createContainerExecutionId } from './containerExecutionId.js';
import { buildPiRepositoryScoutArgs, buildPiRepositoryScoutConfig, REPOSITORY_SCOUT_CONTAINER_ROOT } from './repositoryScoutMcpServer.js';
import { PI_GOAL_SESSION_DIR_ENV, piGoalSessionCliArgs, piGoalSessionRunDir, type PiGoalSession } from './piGoalSession.js';
import { REMOTE_GOAL_SESSION_DIR, REMOTE_GOAL_SESSION_SEED, goalSessionCarryCommand } from '../../runtime/goalSessionState.js';

/** Root-only traversal protects the write-back mount from Pi and repository hooks. */
export { PI_CONTAINER_SOURCE_DIR } from '../../runtime/remoteRunMounts.js';
/**
 * The disposable Pi home pi-entrypoint.sh creates fresh for each run and
 * chowns to node; nothing is bind-mounted under it, so no path in it is ever
 * root-owned.
 */
export const PI_CONTAINER_RUNTIME_HOME = '/tmp/propr-pi-home';
export const PI_CONTAINER_SESSION_DIR = `${PI_CONTAINER_RUNTIME_HOME}/agent/sessions`;
export const PI_NO_WRITE_BACK_ENV = 'PROPR_PI_NO_WRITE_BACK';
/** pi-entrypoint.sh writes this variable's value to `<PI_CODING_AGENT_DIR>/mcp.json`. */
export const PI_MCP_CONFIG_ENV = 'PROPR_PI_MCP_CONFIG';

/** Variables pi-entrypoint.sh and ProPR own; a configured value would break the run's isolation. */
const RESERVED_PI_ENV_NAMES = new Set([
    'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR', 'PROPR_PI_SOURCE_DIR', 'PROPR_PI_RUNTIME_HOME',
    'PROPR_PI_CREDENTIALS_HELPER', 'PROPR_PI_MCP_CONFIG', 'PROPR_PI_GOAL_SESSION_DIR', 'PROPR_PI_LOGIN', 'PROPR_PI_NODE_PATH',
    'PROPR_AGENT_TYPE', PI_NO_WRITE_BACK_ENV, 'HOME', 'USER', 'PATH',
]);

export interface PiDockerArgsParams {
    config: AgentConfig;
    worktreePath: string;
    /** Resolved host Pi agent dir; mounted only when it exists. */
    configPath?: string;
    modelName: string;
    thinkingLevel?: PiThinkingLevel | null;
    issueNumber: number;
    taskId?: string;
    executionType?: string;
    mode?: 'execute' | 'analysis';
    gitMountArgs?: string[];
    /**
     * Analysis only: the read-only repository scout. Every built-in tool is
     * off and the ProPR repository MCP server is the only tool surface.
     */
    repositoryInspection?: boolean;
    /** Task runs only: the run's MCP servers and skills (ProPR MCP, extension library). */
    toolPolicy?: AgentToolPolicy;
    /** Goal runs only: the goal's persisted session store and how to open its session. */
    goalSession?: PiGoalSession;
    /** Per-execution variables (goal mode and admission parent); passed by name like secrets. */
    environment?: Record<string, string>;
}

export interface PiRunInvocation {
    spec: AgentRunSpec;
    /** Values are passed by name so they stay out of Docker argv. */
    secretEnv: Record<string, string>;
    configEnv: Record<string, string>;
}

export type PiDockerInvocation = Omit<PiRunInvocation, 'spec'> & { args: string[] };

export function renderPiDockerInvocation({ spec, ...env }: PiRunInvocation): PiDockerInvocation {
    return { ...env, args: renderDockerRunArgs(spec) };
}

/** The agent's configured env vars that may reach Pi (provider API keys and the like). */
export function forwardablePiEnvVars(envVars: Record<string, string> | undefined): Record<string, string> {
    const forwarded: Record<string, string> = {};
    for (const [key, value] of Object.entries(envVars ?? {})) {
        if (typeof value !== 'string' || openCodeEnvVarRejection(key, value) || RESERVED_PI_ENV_NAMES.has(key) || key.startsWith('PROPR_')) continue;
        forwarded[key] = value;
    }
    return forwarded;
}

/**
 * `pi -p --mode json` arguments after the image; the prompt arrives on stdin,
 * which is always closed after it (an open stdin makes `pi -p` wait forever).
 *
 * Tools mirror the other runtimes' analysis policy: an analysis is tool-less
 * (`--no-tools` also drops MCP and the codemode runner), as Claude disables
 * its native file tools on a read-only workspace. The scout alone gets tools,
 * and only the repository MCP server's.
 */
export function buildPiCliArgs(params: { modelName: string; thinkingLevel?: PiThinkingLevel | null; mode: 'execute' | 'analysis'; repositoryInspection?: boolean; toolPolicyArgs?: string[]; goalSession?: PiGoalSession }): string[] {
    if (params.repositoryInspection && params.mode !== 'analysis') throw new Error('Repository inspection requires analysis mode');
    if (params.goalSession && params.mode !== 'execute') throw new Error('A Pi goal session requires execute mode');
    // One source of truth for the thinking level: `--thinking` only. The
    // caller's level already ranks the model id's suffix against ProPR's
    // levels; the suffix alone applies when no level was resolved. A level the
    // model rejects (GPT-6.3 Astra: `off`, `minimal`) is raised to its lowest.
    const { model, thinking } = toPiCliModel(params.modelName);
    const requestedThinking = params.thinkingLevel ?? thinking;
    const effectiveThinking = requestedThinking && supportedPiThinkingLevel(params.modelName, requestedThinking);
    const args = ['pi', '-p', '--mode', 'json', '--model', model];
    if (effectiveThinking) args.push('--thinking', effectiveThinking);
    if (params.mode === 'analysis') {
        // Lightweight analysis keeps nothing and runs no tool that can write.
        args.push('--no-session');
        if (params.repositoryInspection) return [...args, ...buildPiRepositoryScoutArgs()];
        args.push('--no-tools');
    } else {
        // A goal keeps its session across runs; a task's session is disposable.
        args.push(...(params.goalSession ? piGoalSessionCliArgs(params.goalSession) : ['--session-dir', PI_CONTAINER_SESSION_DIR]), ...(params.toolPolicyArgs ?? []));
    }
    // Never trust repository-provided .pi/ extensions, settings, MCP servers or
    // prompts. AGENTS.md / CLAUDE.md context files still load.
    args.push('--no-approve');
    return args;
}

function buildPiContainerName(alias: string, taskType: string, taskId: string | undefined, modelName: string): string {
    const suffix = `-${createContainerExecutionId(taskId)}`;
    const prefix = `${alias || 'pi'}-${taskType}-${modelName}`
        .replace(/[^a-zA-Z0-9_.-]/g, '-').replace(/^[^a-zA-Z0-9]+/, '').slice(0, 120 - suffix.length).replace(/[^a-zA-Z0-9]+$/, '');
    return `${prefix || 'pi'}${suffix}`.slice(0, 128);
}

/**
 * What reaches the container through the docker client's environment:
 * provider keys, the GitHub token (never for the credential-free scout), the
 * run's MCP tokens and stdio bridge secrets (stdio servers inherit Pi's
 * environment), and the generated `mcp.json`.
 */
function buildPiContainerEnv(params: { config: AgentConfig; githubToken: string; repositoryInspection: boolean; toolPolicy?: AgentToolPolicy; environment?: Record<string, string> }): { secretEnv: Record<string, string>; configEnv: Record<string, string>; cliArgs?: string[] } {
    const policy = params.toolPolicy ? piToolPolicyArgs(params.toolPolicy) : undefined;
    const secretEnv: Record<string, string> = { ...forwardablePiEnvVars(params.config.envVars) };
    // ProPR's own per-run values (goal mode, the admission parent and its signing key).
    for (const [name, value] of Object.entries(params.environment ?? {})) {
        if (typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !RESERVED_PI_ENV_NAMES.has(name)) secretEnv[name] = value;
    }
    if (params.githubToken && !params.repositoryInspection) Object.assign(secretEnv, { GH_TOKEN: params.githubToken, GITHUB_TOKEN: params.githubToken });
    if (policy) Object.assign(secretEnv, policy.env);
    const mcpConfig = params.repositoryInspection ? buildPiRepositoryScoutConfig() : policy?.mcpConfig;
    return { secretEnv, configEnv: mcpConfig ? { [PI_MCP_CONFIG_ENV]: mcpConfig } : {}, cliArgs: policy?.cliArgs };
}

/** Host paths of every `-v`/`--volume` mount in a docker argument list, read-only ones included. */
function volumeHostPaths(mountArgs: string[]): string[] {
    const hostPaths: string[] = [];
    for (const [index, arg] of mountArgs.entries()) {
        if (arg !== '-v' && arg !== '--volume') continue;
        const [hostPath] = (mountArgs[index + 1] ?? '').split(':');
        if (hostPath) hostPaths.push(hostPath);
    }
    return hostPaths;
}

/**
 * The host Pi dir's mount under the root-only source parent. Docker would
 * create a missing host directory, so only an existing source is mounted, and
 * never one that overlaps another mount the task can read: a read-only
 * workspace (analysis, the scout's repository root) is a second path to the
 * same credential files just as a writable one is.
 */
function checkPiConfigMountOverlap(params: { configPath?: string; taskReadablePaths: string[]; gitMountArgs: string[] }): void {
    const { configPath } = params;
    if (!configPath || !fs.existsSync(configPath)) return;
    const source = fs.realpathSync(configPath);
    for (const hostPath of [...params.taskReadablePaths, ...volumeHostPaths(params.gitMountArgs)]) {
        const readable = fs.existsSync(hostPath) ? fs.realpathSync(hostPath) : path.resolve(hostPath);
        if (source === readable || source.startsWith(path.join(readable, path.sep)) || readable.startsWith(path.join(source, path.sep))) {
            throw new Error('The Pi credential source overlaps a task-readable container mount');
        }
    }
}

function piRunWorkspace(params: PiDockerArgsParams, analysis: boolean, workspaceFree: boolean) {
    const { worktreePath, configPath, repositoryInspection, goalSession } = params;
    const gitMountArgs = repositoryInspection ? [] : params.gitMountArgs ?? buildAgentGitMountArgs(worktreePath, false, analysis);
    const sessionPaths = !goalSession ? [] : goalSession.remote ? [goalSession.remote.outDir, ...(goalSession.remote.seedPath ? [goalSession.remote.seedPath] : [])] : [goalSession.hostDir];
    if (!workspaceFree) checkPiConfigMountOverlap({ configPath, taskReadablePaths: [worktreePath, ...sessionPaths], gitMountArgs });
    const workspace: AgentRunSpec['workspace'] = {
        hostPath: worktreePath,
        containerPath: repositoryInspection ? REPOSITORY_SCOUT_CONTAINER_ROOT : AGENT_WORKSPACE_PATH,
        readOnly: analysis,
        ...(workspaceFree && { mode: 'none' }),
    };
    return { workspace, gitMountArgs };
}

/**
 * `docker run` arguments for one Pi run. The container starts as root only so
 * pi-entrypoint.sh can seed and chown the disposable Pi home; every Pi process
 * runs as node.
 */
export function buildPiRunSpec(params: PiDockerArgsParams, githubToken: string, workspaceFree = false): PiRunInvocation {
    const { config, configPath, modelName, thinkingLevel, issueNumber, taskId, executionType, mode = 'execute', repositoryInspection = false, goalSession } = params;
    const analysis = mode === 'analysis';
    if (repositoryInspection && !analysis) throw new Error('Repository inspection requires analysis mode');
    if (goalSession && analysis) throw new Error('A Pi goal session requires execute mode');
    // Tool policies (MCP servers, extension items) only apply to task runs.
    const toolPolicy = analysis ? undefined : params.toolPolicy;
    const { secretEnv, configEnv, cliArgs: toolPolicyArgs } = buildPiContainerEnv({ config, githubToken, repositoryInspection, toolPolicy, environment: analysis ? undefined : params.environment });
    const { workspace, gitMountArgs } = piRunWorkspace(params, analysis, workspaceFree);
    const containerName = buildPiContainerName(config.alias, executionType || (issueNumber === 0 ? 'analysis' : `issue-${issueNumber}`), taskId, modelName);
    const builder = new AgentRunSpecBuilder({
        agentType: 'pi', image: config.dockerImage, alias: config.alias, name: containerName, stdin: true, user: '0:0',
        network: agentRunNetwork(agentContainerNetwork(toolPolicy)), mcpGrant: agentRunMcpGrant(toolPolicy),
        workspace,
    });
    if (!workspaceFree) builder.workspaceMount().dockerOptions(gitMountArgs, 'git');
    addPiEnvironment(builder, configPath, false, goalSession);
    if (analysis) builder.env('PROPR_REPO_SETUP', '0');
    for (const name of [...Object.keys(secretEnv), ...Object.keys(configEnv)]) builder.env(name);
    builder.dockerOptions(buildAgentGitCredentialArgs(), 'credential');
    const cliArgs = buildPiCliArgs({ modelName, thinkingLevel, mode, repositoryInspection, toolPolicyArgs, goalSession });
    // A remote goal step unpacks the saved session before Pi starts and packs it after Pi exits.
    builder.command(...(goalSession?.remote ? goalSessionCarryCommand(cliArgs) : cliArgs));
    const spec = builder.build();
    if (analysis) spec.resources = resolveAgentContainerResources();
    else applyAgentRunLaunchWrapper(spec, 'pi');
    return { spec, secretEnv, configEnv };
}

function addPiEnvironment(builder: AgentRunSpecBuilder, configPath: string | undefined, readOnly: boolean, goalSession?: PiGoalSession): void {
    if (configPath && fs.existsSync(configPath)) {
        // Docker binds the canonical store directly for Pi's root-only, per-entry write-back.
        // Remote runtimes materialize the same declaration through the credential broker.
        // A Docker goal keeps the direct mount; remote runtimes always stage a per-run copy.
        builder.credentialBind(configPath, PI_CONTAINER_SOURCE_DIR, readOnly, { provider: 'pi', store: 'config', perRun: !goalSession || !!goalSession.remote });
    }
    if (goalSession?.remote) {
        // The runtime creates the session directory for the run and returns its archive parts; the seed travels as a read-only run file.
        builder.bind(goalSession.remote.outDir, REMOTE_GOAL_SESSION_DIR, false, 'runtime-home');
        if (goalSession.remote.seedPath) builder.bind(goalSession.remote.seedPath, REMOTE_GOAL_SESSION_SEED, true, 'prompt');
    } else if (goalSession) {
        builder.bind(goalSession.hostDir, piGoalSessionRunDir(goalSession), false, 'data');
    }
    if (goalSession) builder.env(PI_GOAL_SESSION_DIR_ENV, piGoalSessionRunDir(goalSession));
    builder.env('PROPR_AGENT_TYPE', 'pi')
        .env('PROPR_PI_SOURCE_DIR', PI_CONTAINER_SOURCE_DIR)
        .env('PROPR_PI_RUNTIME_HOME', PI_CONTAINER_RUNTIME_HOME);
}

export function buildPiDockerArgs(params: PiDockerArgsParams, githubToken: string): PiDockerInvocation {
    return renderPiDockerInvocation(buildPiRunSpec(params, githubToken));
}

/** Offline Pi commands read a disposable copy of the agent's configuration. */
export function buildPiProbeRunSpec(params: { config: AgentConfig; configPath?: string; taskId?: string }, probe: string,
    command: string[], env: Record<string, string> = {}): PiRunInvocation {
    const { config, configPath, taskId } = params;
    const alias = (config.alias || 'pi').replace(/[^a-zA-Z0-9_.-]/g, '-').replace(/^[^a-zA-Z0-9]+/, '').slice(0, 64) || 'pi';
    const secretEnv = forwardablePiEnvVars(config.envVars);
    const builder = new AgentRunSpecBuilder({
        agentType: 'pi', image: config.dockerImage, alias: config.alias, name: `${alias}-${probe}-${createContainerExecutionId(taskId)}`.slice(0, 128),
        stdin: true, user: '0:0', network: { mode: 'none', name: 'none' },
        workspace: { hostPath: '', containerPath: AGENT_WORKSPACE_PATH, readOnly: true, mode: 'none' },
    });
    addPiEnvironment(builder, configPath, true);
    for (const [name, value] of Object.entries(env)) builder.env(name, value);
    for (const name of Object.keys(secretEnv)) builder.env(name);
    const spec = builder.command(...command).build();
    spec.pull = 'never';
    return { spec, secretEnv, configEnv: {} };
}
