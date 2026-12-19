import type { Readable } from 'node:stream';
import type { ResolvedNetworkPolicy } from '../../network/networkPolicy.js';
import type { AgentConfig, AgentType } from '../types.js';
import type { AgentRunComputeUsage } from './computeUsage.js';

/**
 * Runtime-neutral description of one coding-agent run.
 *
 * Providers describe *what* to run (image, command, environment, mounts,
 * resources, network) and an {@link AgentRuntime} decides *how*: the Docker
 * runtime renders it to `docker run` argv, other runtimes (remote Docker,
 * Podman, Fly Machines, Sprites) map the same fields to their own APIs.
 *
 * `env`, `mounts` and `envFiles` carry a shared `order` so a runtime whose
 * flags are positional (Docker: later `-e` wins) reproduces the provider's
 * declaration order exactly. Runtimes without positional semantics can ignore it.
 */
export interface AgentRunSpec {
    profile: AgentRunProfile;
    /** Stable run name (Docker container name). */
    name: string;
    /** Command line after the image: the provider CLI and its switches. */
    args: string[];
    /** Overrides the image entrypoint. Usually set through {@link AgentRunSpec.repoSetup}. */
    entrypoint?: string;
    /** Keep stdin open: the prompt (or a stream-json control channel) arrives on it. */
    stdin: boolean;
    /** Docker image pull policy for a local probe. */
    pull?: 'never';
    workdir: string;
    /** `uid:gid` the entry process starts as; the image user when omitted. */
    user?: string;
    workspace: AgentRunWorkspace;
    env: AgentRunEnvVar[];
    mounts: AgentRunMount[];
    /** Host env files whose variables the runtime loads into the run. */
    envFiles: AgentRunEnvFile[];
    resources?: AgentRunResources;
    network: AgentRunNetwork;
    security: AgentRunSecurity;
    /** MCP servers the run is granted (tokens travel through `env` by name only). */
    mcpGrant?: AgentRunMcpGrant;
    labels: Record<string, string>;
    /** Wraps the provider entrypoint with the repository setup hook / workflow wrapper. */
    repoSetup?: AgentRunRepoSetup;
}

export interface AgentRunProfile {
    agentType: AgentType;
    image: string;
    /** Agent alias the run is charged to, when it has one. */
    alias?: string;
}

/**
 * How the task workspace reaches the run:
 * - `bind`: the worker's worktree is bind-mounted at `containerPath` (identical paths on both sides);
 * - `clone`: the run clones the repository at the task base commit with a short-lived,
 *   repository-scoped token and returns its result through a temporary ref (or a bundle
 *   read back through the runtime file API). The worker applies it to its own worktree.
 * - `none`: an empty sandbox directory with no workspace result to return.
 */
export type WorkspaceTransportMode = 'bind' | 'clone' | 'none';

export interface AgentRunWorkspace {
    /** Scratch analysis can use an empty sandbox directory on runtimes without bind mounts. */
    kind?: 'scratch' | 'repository';
    /** Worker worktree. Bind-mounted in `bind` mode; the result lands here in `clone` mode. */
    hostPath: string;
    containerPath: string;
    readOnly: boolean;
    /** Use `none` for commands without a checkout. Omit to let dispatch select the workspace transport. */
    mode?: WorkspaceTransportMode | 'none';
    /**
     * Set with `mode: 'bind'` when the caller reads files back from the workspace on the instance
     * (see `withHostWorkspace`): what needs it, for the refusal on a runner that cannot bind-mount.
     */
    hostWorkspaceFor?: string;
    /** Set by the clone transport: what the run clones and where it returns the result. */
    clone?: AgentRunWorkspaceClone;
    /**
     * Clone mode only: a worktree with uncommitted changes (earlier goal steps'
     * work) is cloned from a commit carrying them instead of being refused. The
     * result is applied over them as usual. Ignored when the agent owns git.
     */
    carryUncommitted?: boolean;
}

export interface AgentRunWorkspaceClone {
    /** Credential-free fetch URL of the repository. */
    remote: string;
    /** Ref the worker published the base commit to; the run fetches it. */
    baseRef: string;
    baseCommit: string;
    /** Branch name checked out in the sandbox (the worker's task branch). */
    branch: string;
    /** Ref the run pushes its result snapshot to; absent for read-only workspaces. */
    resultRef?: string;
    /** Sandbox directory holding the result status and the bundle fallback (runtime file API). */
    resultDir: string;
    /**
     * Bootstrap/finalize script run as the outermost wrapper: clones, runs the
     * repository setup wrapper and provider entrypoint, then returns the result.
     */
    script: string;
}

/** A variable without `value` is inherited from the launching process environment. */
export interface AgentRunEnvVar {
    name: string;
    value?: string;
    order: number;
}

export interface AgentRunEnvFile {
    path: string;
    order: number;
}

export type AgentRunMountPurpose =
    | 'workspace' | 'git' | 'credential' | 'logs' | 'prompt' | 'runtime-home' | 'data' | 'scratch';

export type AgentRunMount =
    | {
        type: 'bind';
        source: string;
        target: string;
        readOnly: boolean;
        purpose: AgentRunMountPurpose;
        order: number;
        /** Docker spelling: `-v src:dst:mode` (default) or `--mount type=bind,...`. */
        syntax?: 'volume' | 'mount';
        /** Set when the source is a provider's canonical credential store (see the credential broker). */
        credentialStore?: AgentRunCredentialStore;
    }
    | {
        type: 'tmpfs';
        target: string;
        options: string;
        purpose: AgentRunMountPurpose;
        order: number;
    };

/**
 * Marks a bind of a provider's host credential store. With per-run
 * credentials enabled, the runtime layer replaces the source with a per-run
 * copy holding only the provider manifest's files and writes refreshed tokens
 * back afterwards; the legacy mode binds the canonical store directly.
 */
export interface AgentRunCredentialStore {
    provider: AgentType;
    store: 'config' | 'data';
    /**
     * `false` for runs that rely on provider state persisting in the store
     * between launches (goal sessions resumed by id): they keep the direct mount.
     */
    perRun: boolean;
}

export interface AgentRunResources {
    /** Run an init process as PID 1 that reaps zombies. */
    init: boolean;
    memory: string;
    memorySwap: string;
    cpus: string;
    pidsLimit: string;
}

export interface AgentRunNetwork {
    /** The default network (`bridge`), a specific network (`named`), or an isolated command (`none`). */
    mode: 'bridge' | 'named' | 'none';
    name: string;
    /**
     * Set at dispatch when the effective network policy (the run's, or the
     * enforced instance policy) restricts outbound traffic. A runtime given
     * this must confine the run to it; one that cannot is refused before launch.
     */
    restriction?: AgentRunNetworkRestriction;
    /**
     * The runtime-neutral network policy, attached at dispatch: `open`, or
     * `restricted` with the complete host/port allowlist (the agent's base
     * list plus instance and repository additions). Runtimes other than
     * Docker enforce this; Docker derives the same allowlist from
     * {@link AgentRunNetwork.restriction} inside its egress proxy.
     */
    policy?: AgentRunNetworkPolicy;
}

export type AgentRunNetworkRestriction = ResolvedNetworkPolicy & { mode: 'restricted' };

export type AgentRunNetworkMode = 'open' | 'restricted';

/** One allowed destination: an exact host, a `*.` wildcard zone or an IP literal, and the ports it may use. */
export interface AgentRunEgressRule {
    host: string;
    /** `*.example.com`: subdomains of `host`, never `host` itself. */
    wildcard: boolean;
    ports: number[];
}

export interface AgentRunNetworkPolicy {
    mode: AgentRunNetworkMode;
    /** Every destination a `restricted` run may reach; empty for `open`. */
    allow: AgentRunEgressRule[];
    /**
     * IP literals that may be private, loopback or link-local addresses
     * (only the instance's own entries); every other rule reaches public
     * addresses only.
     */
    privateAddressAllow: AgentRunEgressRule[];
    /** Where a restricted policy came from. */
    source?: ResolvedNetworkPolicy['source'];
}

export interface AgentRunSecurity {
    noNewPrivileges: boolean;
    /** Additional runtime security options in declaration order (e.g. `seccomp=unconfined`). */
    securityOpts: string[];
    capAdd: string[];
    capDrop: string[];
    readOnlyRootFilesystem: boolean;
}

/**
 * How a run reaches its granted ProPR MCP servers:
 * - `private-network`: it joins a private network (the API-only Compose
 *   network) where the MCP URL resolves;
 * - `reachable-url`: the URL is reachable from the runtime's default network
 *   (a public or explicitly configured endpoint) and the run authenticates
 *   with its per-run grant token only;
 * - `ssh-reverse-forward`: the URL is a loopback listener inside the run that a
 *   per-run SSH reverse forward from the worker carries to the internal API
 *   (Sprites without a public MCP URL); the grant token is still required;
 * - `runner-forward`: the URL is a loopback listener inside a run on a remote
 *   runner, whose connections the runner's own protocol connection carries to
 *   the worker and on to the internal API; the grant token is still required.
 */
export type AgentRunMcpTransport = 'private-network' | 'reachable-url' | 'ssh-reverse-forward' | 'runner-forward';

export interface AgentRunMcpGrant {
    servers: string[];
    /** Network the run must join to reach the granted servers. */
    network?: string;
    transport: AgentRunMcpTransport;
    /**
     * The ProPR MCP URL a `reachable-url` or `ssh-reverse-forward` grant names, so a runtime that
     * confines egress (Sprites) can allow exactly that endpoint.
     */
    url?: string;
}

export interface AgentRunRepoSetup {
    agentType: AgentType;
    /** Shell the wrapper runs (`/bin/bash`). */
    shell: string;
    /** Wrapper script: the setup hook or the repository workflow wrapper. */
    script: string;
    /** Image entrypoint the wrapper `exec`s after setup. */
    providerEntrypoint: string;
    env: Array<Omit<AgentRunEnvVar, 'order'>>;
}

/** How a runtime confines a restricted run's outbound traffic to its allowlist. */
export interface AgentRuntimeRestrictedNetworkEnforcement {
    /** Stable identifier, e.g. `egress-proxy-socket` for Docker. */
    method: string;
    /** One sentence for operators: what the run gets and what it cannot reach. */
    description: string;
}

/** What a runtime can do with each class of Extension Library item. */
export interface AgentRuntimeExtensionCapabilities {
    /** Library skill bundles, readable at `/opt/propr/extensions/<bundle id>` in the run. */
    skills: boolean;
    /** URL MCP servers, reached through the ProPR extension gateway with the run's grant token. */
    remoteMcp: boolean;
    /** npm package (stdio) MCP servers, installed from their pinned, integrity-checked lock files and run next to the agent. */
    packageMcp: boolean;
    /**
     * Operator catalog stdio servers: executables that must already exist in
     * the run's image. Absent means the same as `packageMcp`.
     */
    catalogMcp?: boolean;
}

export interface AgentRuntimeCapabilities {
    /**
     * Extension Library classes the runtime can apply to a run. Absent means
     * every class on Docker and none on any other runtime. A run is refused
     * only for the classes its runtime lacks; auto-applied items of such a
     * class are dropped for that run with a visible note instead.
     */
    extensions?: AgentRuntimeExtensionCapabilities;
    /**
     * The runtime installs the instance runtime packages (Settings → runtime
     * packages) before a run. A runtime without it is refused every run while
     * packages are configured. Absent counts as supported only for Docker.
     */
    supportsRuntimePackages?: boolean;
    /** Host paths can be bind-mounted (workspace, git metadata, credentials). */
    supportsBindMounts: boolean;
    /**
     * Outbound traffic can be confined to {@link AgentRunNetwork.policy}. A
     * runtime without it is refused every restricted run before launch.
     */
    supportsRestrictedNetwork: boolean;
    /** How restricted runs are confined; set whenever `supportsRestrictedNetwork` is. */
    restrictedNetworkEnforcement?: AgentRuntimeRestrictedNetworkEnforcement;
    /** The run can join a private network that reaches ProPR MCP services. */
    supportsMcpPrivateNetwork: boolean;
    /**
     * The run can reach an MCP endpoint at a reachable URL with its per-run
     * grant token: the fallback when private networking is unavailable.
     * Absent counts as supported (any runtime with outbound HTTP has it).
     */
    supportsMcpReachableUrl?: boolean;
    /**
     * The runtime can carry ProPR MCP into the run over a per-run SSH reverse
     * forward from the worker (`ssh-reverse-forward`), so no public URL is needed.
     */
    supportsMcpReverseForward?: boolean;
    /**
     * The runtime can carry ProPR MCP into the run over a forward on a remote
     * runner's connection (`runner-forward`), so no public URL is needed.
     */
    supportsMcpRunnerForward?: boolean;
    /** A worker can reattach to a run it did not start (after restart). */
    reattach: boolean;
    /** Workspace transports the runtime can run; `['bind']` when bind mounts are supported and this is omitted. */
    workspaceTransports?: readonly WorkspaceTransportMode[];
}

export type AgentRunLiveness = 'running' | 'stopped' | 'not_found' | 'unavailable';

export interface AgentRunInspection {
    diagnostics?: readonly string[];
    liveness: AgentRunLiveness;
    id?: string;
    name: string;
}

/** Outcome of a finished run. Mirrors the executor result so callers keep their parsing. */
export interface AgentRunResult {
    stdout: string;
    stderr: string;
    exitCode: number | null;
    messageTimestamps: Map<string, string>;
    timedOut?: boolean;
    timeoutMs?: number;
    costCapExceeded?: boolean;
    watchdogTrip?: unknown;
    /** What the sandbox consumed: wall time, CPU, memory and (once priced) cost. */
    computeUsage?: AgentRunComputeUsage;
}

export interface AgentRunHandle<Result extends AgentRunResult = AgentRunResult> {
    readonly spec: AgentRunSpec;
    /**
     * Live output from the moment the stream is first read. A runtime bounds
     * what it holds for a slow reader: output past its limit is dropped (with
     * a notice in the stream), never applied as backpressure on the agent.
     */
    readonly stdout: Readable;
    readonly stderr: Readable;
    /** Settles with the run's outcome; rejects like the executor (abort, ownership loss). */
    wait(): Promise<Result>;
    /** Asks the run to exit with `signal`, forcing it after `timeoutMs`. */
    stop(signal?: NodeJS.Signals, timeoutMs?: number): Promise<void>;
    /**
     * Ends the run at a goal boundary (pause, input, model change) without
     * cancelling it. Offered by runtimes whose results come back only when a run
     * ends (Sprites, Fly Machines). A started agent is signalled and the run
     * settles as usual, with its workspace and runtime-home results returned and
     * `interrupted` set on the result. A run whose agent has not started yet
     * never starts it and rejects with {@link AgentRunInterruptedBeforeStartError}.
     * Returns at once; idempotent.
     */
    interrupt?(): void;
    inspect(): Promise<AgentRunInspection>;
    isAlive(): Promise<boolean>;
    /**
     * Runtime file API: a file from the run's filesystem after it finished, or
     * null when it does not exist. Offered by runtimes that keep a finished
     * clone-mode run until {@link AgentRunHandle.release}.
     */
    readFile?(path: string): Promise<Buffer | null>;
    /** Discards what the runtime kept of a finished run (e.g. the stopped container). Idempotent. */
    release?(): Promise<void>;
    /**
     * Keeps what the runtime kept of the run until {@link AgentRunHandle.release} is
     * called explicitly, cancelling any automatic removal of an unreleased run. A
     * runtime that removes unreleased runs on its own must offer this, so a caller
     * holding the only copy of a result there can keep it. Idempotent. A runtime
     * whose kept run holds shared capacity (a pooled Sprite and its lease) may
     * still give it back after a longer bound instead of keeping it indefinitely.
     */
    retain?(): void;
    /** Location of the retained sandbox result when the runtime uses a generated machine name. */
    readonly recoveryLocation?: string;
}

/** What a launch knows of the agent's configuration: its runtime and CLI version selection. */
export type AgentRunConfigSelection = Pick<AgentConfig, 'runtime'>
    & Partial<Pick<AgentConfig, 'type' | 'id' | 'alias' | 'cliVersionType' | 'cliVersion' | 'cliVersionResolved'>>;

/**
 * What of a run `unsupportedAgentConfig` reads: its agent type. Extension
 * preparation asks it before the run's spec exists, so it must not need more.
 */
export interface AgentRunConfigSpec { profile: Pick<AgentRunProfile, 'agentType'> }

/**
 * The runner's side of physical agent-run admission: every execution on any
 * runner holds a slot in the one Redis ledger, and capacity is released only
 * once the runner confirms the execution gone.
 */
export interface AgentRuntimeAdmission {
    /**
     * Where the holder is taken: `launch` when the runtime's own launch path
     * admits (Docker: `executeDockerCommand` keeps its create, register, start
     * sequence); `dispatch` when `runAgent` takes it before `start` and passes
     * it in {@link AgentExecutionAdmission}.
     */
    readonly boundary: 'launch' | 'dispatch';
    /** Fenced per runner in the ledger (a Docker daemon ID, a provider account and app); must not change while its holders remain. */
    identity(): Promise<string>;
    /** Refuses the runner's first registration in a ledger while executions of `instance` survive on it. */
    assertEmpty(instance: string, runner: string): Promise<void>;
    /**
     * Removes one execution by the handle it attached (Docker `rm -f` of the
     * container, killing the Sprite session or deleting the Sprite, destroying
     * the Fly Machine) and resolves only once the runner confirms it gone.
     * Recovery calls it for a holder whose owner stopped renewing.
     */
    removeExecution(handle: string): Promise<void>;
    /**
     * The owner's own confirmation once its run settled, before its capacity is
     * released. An absent hook provides no affirmative cleanup proof for an attached execution.
     * An ordinary disconnect estimate is not confirmed removal and may not
     * release an attached enrolled remote holder.
     */
    confirmExecutionGone?(handle: string): Promise<void | 'lease_elapsed'>;
}

/** The admission holder a `dispatch`-boundary run executes under (taken by `runAgent`). */
export interface AgentExecutionAdmission {
    /** The runner the holder is charged to. */
    readonly runner: string;
    /**
     * A nested execution charged under its parent's slot on the same runner. The runner limit was not
     * applied to it, so the provider resources it creates take their own, separately counted capacity.
     */
    readonly runnerShared?: boolean;
    /**
     * Records the execution handle on the holder. Call it before the execution
     * can start (after reserving the provider resource, before the agent runs);
     * it rejects when the holder was lost, and the run must then not start.
     */
    attach(handle: string): Promise<void>;
    /**
     * Confirms the holder is still live, immediately before the attached
     * execution begins running (the Fly start gate, the Sprite session spawn).
     * Absence seen by a recovery is only safe to release if nothing can start
     * afterwards; this rejects once recovery released the holder, and the run
     * must then not start.
     */
    confirmHeld(): Promise<void>;
    /** Aborted when the holder is lost: the run must stop. */
    readonly signal: AbortSignal;
}

/**
 * How many runs a runner can hold, as the runner itself infers it. The
 * effective limit admission enforces is the lower of this and the operator's
 * limit on the runner definition (see `effectiveAgentRunnerLimit`).
 */
export interface AgentRuntimeCapacity {
    /** Runs the runner can hold; null when nothing bounds it (e.g. Fly Machines without `PROPR_FLY_MACHINES_MAX`). */
    limit: number | null;
    /** Where the inference came from, for operators: e.g. `docker info: 8 CPUs / 2 per run, 15.6 GiB / 4 GiB per run`. */
    source: string;
    /**
     * Provider-side usage counted against the limit beside admitted runs, when
     * known: Sprites checked out of the task pool, Fly build Machines and
     * Machines kept past their run.
     */
    used?: number;
}

export interface AgentRuntime<Options = unknown, Result extends AgentRunResult = AgentRunResult> {
    readonly kind: string;
    readonly capabilities: AgentRuntimeCapabilities;
    /** Fetch a connected runner's enforcement declaration before checking restricted placement. */
    refreshNetworkCapability?(): Promise<void>;
    /** How this runtime's executions take part in admission. Absent: refused while admission is enabled. */
    readonly admission?: AgentRuntimeAdmission;
    /** The runner's inferred limit and its source. Absent: the runner infers no limit (only the operator's applies). */
    capacity?(): Promise<AgentRuntimeCapacity>;
    close?(): Promise<void>;
    /** Check for an execution by task ID, including runs started by another worker. */
    inspectTaskLiveness?(taskId: string): Promise<AgentRunLiveness>;
    start(spec: AgentRunSpec, options?: Options): AgentRunHandle<Result>;
    /**
     * For runtimes without bind mounts: why a bind cannot be provided another
     * way (uploaded files, credential-broker copies, empty log directories), or
     * undefined when the runtime materialises it. Absent: every bind is refused.
     */
    unsupportedMount?(mount: Extract<AgentRunMount, { type: 'bind' }>): string | undefined;
    /**
     * Why the runtime cannot run the agent as configured (e.g. a CLI version it
     * does not provide), or undefined when it can. Checked before every launch;
     * `config` is null for the instance's default agent.
     */
    unsupportedAgentConfig?(config: AgentRunConfigSelection | null, spec: AgentRunConfigSpec): string | undefined;
}
