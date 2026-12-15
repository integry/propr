/**
 * The `propr runner` protocol: messages between an instance and a runner
 * process that manages Docker on its own machine and executes runs for that
 * instance. Both sides compile against these definitions; the protocol is
 * carried over an abstract duplex {@link RunnerChannel}, so any transport
 * (an in-process pair, stdio, a WebSocket) can carry it.
 *
 * Delivery model: every event of a run is written to the runner's on-disk
 * spool and sent with its spool `offset` and `end`. The instance acknowledges
 * offsets; after a dropped channel the runner replays from the last
 * acknowledged offset (or the offset the instance names on resume), so
 * nothing is lost and nothing is sent twice. Past the per-run spool cap the
 * oldest unacknowledged events are dropped and replaced by one explicit
 * `truncated` marker covering the dropped range.
 *
 * Self-fencing: every run has a lease the instance renews. A lapsed lease
 * makes the runner stop and remove the run on its own and report it at once
 * when the channel is up. The report is kept on disk and repeated in every
 * `hello` until the instance acknowledges it (`reaped-ack`) or welcomes a
 * `hello` that carried it.
 */
import type { DockerRenderableRunSpec } from './agentRunDocker.js';

/** Version 2 requires probe-image and build-runtime-image; v1 cannot safely start these runs. */
export const RUNNER_PROTOCOL_VERSION = 2;
/** Protocol versions an instance of this build accepts from a runner. */
export const SUPPORTED_RUNNER_PROTOCOL_VERSIONS: readonly number[] = [RUNNER_PROTOCOL_VERSION];

/** Default spool cap per run: unacknowledged events beyond it are dropped behind a truncation marker. */
export const DEFAULT_RUNNER_SPOOL_CAP_BYTES = 64 * 1024 * 1024;
/** How long a run survives a dropped channel without lease renewal, so it can be reattached. */
export const DEFAULT_RUNNER_GRACE_MS = 3 * 60 * 1000;
/** Lease a `start` request gets when it names none. */
export const DEFAULT_RUNNER_LEASE_MS = 60 * 1000;
/** Unacknowledged event bytes a runner keeps in flight per run; the rest waits in the spool. */
export const DEFAULT_RUNNER_SEND_WINDOW_BYTES = 1024 * 1024;

/** Labels on every runner container, so a restarted runner finds and reaps its own containers. */
export const RUNNER_CONTAINER_LABELS = {
    runner: 'propr.runner.id',
    instance: 'propr.runner.instance',
    /** SHA-256 of the run's admission token (the token itself never lands in a label). */
    admission: 'propr.runner.admission',
    run: 'propr.runner.run',
} as const;

export type RunnerStream = 'stdout' | 'stderr';

/** Whether the agent image runs natively on the runner's Docker engine or under emulation. */
export type RunnerImageExecution = 'native' | 'emulated' | 'unknown';

/**
 * The agent image is built for linux/amd64 only (`Dockerfile.agent` pins
 * `AGENT_PLATFORM`). A runner passes this platform to every pull, run and
 * build, so an arm64 engine never resolves another manifest of a multi-arch
 * reference, nor builds a derived image that mixes architectures.
 */
export const RUNNER_AGENT_IMAGE_PLATFORM = 'linux/amd64';
export const RUNNER_AGENT_IMAGE_ARCHITECTURE = 'amd64';

/** Command the run probe starts the agent image with: it only proves the image's binaries execute on this engine. */
export const RUNNER_IMAGE_PROBE_COMMAND: readonly string[] = ['true'];

/** Labels on derived runtime package images a runner builds, so it finds, reuses and prunes its own. */
export const RUNNER_RUNTIME_IMAGE_LABELS = {
    marker: 'dev.propr.runner.runtime-image',
    baseDigest: 'dev.propr.runner.base-digest',
    packagesDigest: 'dev.propr.runner.packages-digest',
} as const;
/** Repository of derived runtime package images on a runner. */
export const RUNNER_RUNTIME_IMAGE_REPOSITORY = 'propr/runner-runtime';
/** How long a runner keeps a derived image no run used. */
export const DEFAULT_RUNNER_RUNTIME_IMAGE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

// Docker's reference grammar (distribution/reference): an optional registry host (`host[:port]/`),
// lowercase path components joined by `.`, `_`, `__` or dashes, an optional tag, then the digest.
const REFERENCE_DOMAIN_COMPONENT = '(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])';
const REFERENCE_DOMAIN = `${REFERENCE_DOMAIN_COMPONENT}(?:\\.${REFERENCE_DOMAIN_COMPONENT})*(?::[0-9]+)?`;
const REFERENCE_PATH_COMPONENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const REFERENCE_TAG = '[\\w][\\w.-]{0,127}';
const DIGEST_REFERENCE = new RegExp(
    `^(?:${REFERENCE_DOMAIN}/)?${REFERENCE_PATH_COMPONENT}(?:/${REFERENCE_PATH_COMPONENT})*(?::${REFERENCE_TAG})?@sha256:[a-f0-9]{64}$`,
);
const PACKAGES_DIGEST = /^[a-f0-9]{16,64}$/;

/** Whether `image` names an image by digest (`name@sha256:<64 hex>`, a tag before the digest allowed). */
export function isDigestImageReference(image: string): boolean {
    return DIGEST_REFERENCE.test(image);
}

/** Execution of the agent image on an engine of `engineArchitecture`: the image platform is fixed. */
export function runnerImageExecution(engineArchitecture: string, imageArchitecture: string | null = RUNNER_AGENT_IMAGE_ARCHITECTURE): RunnerImageExecution {
    if (!engineArchitecture) return 'unknown';
    return (imageArchitecture ?? RUNNER_AGENT_IMAGE_ARCHITECTURE) === engineArchitecture ? 'native' : 'emulated';
}

/**
 * The derived runtime package image for `baseImage` (by digest) and a package
 * list digest: one tag per pair, so a run reuses it and a changed list (or a
 * new agent image) gets a new one.
 */
export function runnerRuntimeImageTag(baseImage: string, packagesDigest: string): string {
    const digest = /@sha256:([a-f0-9]{64})$/.exec(baseImage)?.[1];
    if (!digest) throw new Error(`Derived runtime images are built from an image by digest (name@sha256:...), not ${baseImage}`);
    if (!PACKAGES_DIGEST.test(packagesDigest)) throw new Error(`Invalid package list digest: ${packagesDigest}`);
    return `${RUNNER_RUNTIME_IMAGE_REPOSITORY}:${digest.slice(0, 16)}-${packagesDigest.slice(0, 16)}`;
}

/** Whether `image` is a derived runtime package image (built on the runner, never pulled from a registry). */
export function isRunnerRuntimeImage(image: string): boolean {
    return image.startsWith(`${RUNNER_RUNTIME_IMAGE_REPOSITORY}:`);
}

/** How to let an engine run linux/amd64 images, for the host the runner reports. */
export function agentImageEmulationAdvice(os: string, engineOperatingSystem?: string): string {
    const desktop = os === 'darwin' || /docker desktop/i.test(engineOperatingSystem ?? '');
    if (desktop) {
        return 'In Docker Desktop, open Settings > General and turn on "Use Rosetta for x86_64/amd64 emulation on Apple Silicon" '
            + '(or keep the default QEMU emulation), apply and restart, then test the runner again.';
    }
    return 'Install amd64 emulation on the host with `docker run --privileged --rm tonistiigi/binfmt --install amd64` '
        + '(or your distribution\'s qemu-user-static and binfmt-support packages), then test the runner again.';
}

/** Why the agent image did not start on a runner, and how to enable emulation there. */
export function agentImageProbeRefusal(input: { image: string; engineArchitecture: string; os: string; engineOperatingSystem?: string; reason: string }): string {
    const reason = input.reason.trim().split('\n').filter(Boolean).slice(-3).join(' ').slice(0, 500);
    return `The agent image ${input.image} is ${RUNNER_AGENT_IMAGE_PLATFORM} only and did not start on this runner's ${input.engineArchitecture || 'unknown'} Docker engine`
        + `${reason ? ` (${reason})` : ''}. ${agentImageEmulationAdvice(input.os, input.engineOperatingSystem)}`;
}

/** Why a runner could not pull the agent image the instance named. */
export function agentImagePullRefusal(image: string, reason: string): string {
    const detail = reason.trim().split('\n').filter(Boolean).slice(-3).join(' ').slice(0, 500);
    const registry = image.includes('/') && /[.:]|^localhost$/.test(image.split('/')[0]) ? image.split('/')[0] : 'docker.io';
    return `The runner could not pull the agent image ${image} (${RUNNER_AGENT_IMAGE_PLATFORM}) from ${registry}${detail ? `: ${detail}` : ''}. `
        + `Check that the runner host reaches ${registry} and, for a private registry, is logged in (docker login ${registry}).`;
}

/** What the run probe found: the image started, natively or under emulation. */
export interface RunnerImageProbe {
    image: string;
    /** The image's architecture as the engine records it. */
    architecture: string | null;
    engineArchitecture: string;
    execution: Exclude<RunnerImageExecution, 'unknown'>;
}

export interface RunnerCapabilities {
    runnerId: string;
    /** Host operating system of the runner process (`linux`, `darwin`). */
    os: string;
    /** Host CPU architecture, normalised to Docker's names (`amd64`, `arm64`). */
    hostArchitecture: string;
    docker: {
        version: string;
        /** Operating system of the engine (`linux`; Docker Desktop's VM on macOS). */
        engineOs: string;
        engineArchitecture: string;
        /** Engine description (`Docker Desktop`, `Ubuntu 24.04`). */
        operatingSystem?: string;
        /** CPUs and memory Docker reports for running containers. */
        cpus: number;
        memoryBytes: number;
    };
    runningCount: number;
    /** The agent image's platform on this host, when a capability request named one. */
    agentImage?: {
        image: string;
        architecture: string | null;
        execution: RunnerImageExecution;
    };
    /** Workspace transports the runner accepts (never host bind mounts). */
    workspaceTransports: Array<'clone' | 'none'>;
    /** True when the runner confines egress: its allowlist proxy, or the service hosting a disposable runner. */
    restrictedNetwork: boolean;
    /** A disposable container accepts exactly one run. */
    limit?: 1;
    /**
     * The runner keeps a run's stdin open on request (`start` with `interactiveStdin`) and writes to it
     * (`write-stdin`): an interactive agent login runs this way. Absent on runners built before it.
     */
    interactiveStdin?: boolean;
    /** Interactive output is buffered only in memory and excluded from container logging. */
    transientInteractiveOutput?: boolean;
}

/**
 * A run spec as the runner receives it: rendered by the instance, with no
 * provider or GitHub knowledge required to execute it. Host binds and env
 * files are refused: files arrive as {@link RunnerUploadFile}s.
 */
export interface RunnerRunSpec extends DockerRenderableRunSpec {
    network: {
        mode?: 'bridge' | 'named' | 'none';
        name: string;
        /** Set when the run must be confined to an allowlist. */
        restriction?: unknown;
        policy?: { mode: 'open' } | RunnerEgressPolicy;
    };
}

export interface RunnerEgressRule { host: string; wildcard: boolean; ports: number[] }
export interface RunnerEgressPolicy {
    mode: 'restricted';
    allow: RunnerEgressRule[];
    privateAddressAllow: RunnerEgressRule[];
}

export type RunnerUploadPurpose = 'credential' | 'prompt' | 'skill' | 'package-lock' | 'other';

/** A file placed in the run before it starts: root-owned and read-only for the agent. */
export interface RunnerUploadFile {
    /** Absolute path inside the run. */
    path: string;
    contentBase64: string;
    purpose: RunnerUploadPurpose;
    /** Read and execute for everyone (`0555`) instead of read-only (`0444`). */
    executable?: boolean;
}

export type RunnerLifecycleState = 'created' | 'started' | 'exited' | 'removed';

export type RunnerRunEvent =
    | { kind: 'network.egress'; stats: import('./egressStats.js').EgressProxyStats }
    | {
        kind: 'output';
        stream: RunnerStream;
        /** Byte offset of this chunk within its stream (stdout and stderr count separately). */
        streamOffset: number;
        dataBase64: string;
    }
    | {
        kind: 'lifecycle';
        state: RunnerLifecycleState;
        exitCode?: number | null;
        /** Why the run stopped or was removed (`lease-expired`, `stopped`, `removed`). */
        reason?: string;
    }
    | {
        kind: 'sample';
        atMs: number;
        /** Cumulative CPU seconds the run used so far. */
        cpuSeconds?: number;
        memoryBytes?: number;
    }
    | {
        kind: 'startup';
        /** `pull`, `create`, `upload`, `start`. */
        step: string;
        status: 'started' | 'progress' | 'completed' | 'failed';
        detail?: string;
    }
    | {
        /** Events in `[offset, end)` were dropped at the spool cap before they were acknowledged. */
        kind: 'truncated';
        droppedBytes: number;
    };

export interface RunnerRunState {
    runId: string;
    state: 'created' | 'running' | 'exited';
    exitCode?: number | null;
    /** Offset the instance acknowledged last. */
    ackedOffset: number;
    /** Offset after the last event in the spool. */
    endOffset: number;
    leaseExpiresAt: number;
}

/** A run the runner stopped and removed on its own. */
export interface RunnerReapedRun {
    runId: string;
    reason: 'lease-expired';
    /** Epoch milliseconds the lease lapsed. */
    leaseExpiredAt: number;
    reapedAt: number;
    /** Reaped by a restarted runner (the lease lapsed while it was down). */
    whileDown: boolean;
}

export interface RunnerCollectedFile {
    path: string;
    /** Null when the file does not exist in the run. */
    contentBase64: string | null;
}

export interface RunnerInspection {
    runId: string;
    exists: boolean;
    running: boolean;
    exitCode: number | null;
    ackedOffset: number;
    endOffset: number;
    leaseExpiresAt: number;
}

/** Requests the instance sends, keyed by operation. */
export interface RunnerRequestMap {
    capabilities: { request: { op: 'capabilities'; image?: string }; result: RunnerCapabilities };
    /** Pulls the image by digest (for {@link RUNNER_AGENT_IMAGE_PLATFORM}) unless present; `user` is its configured USER. */
    'prepare-image': { request: { op: 'prepare-image'; image: string }; result: { image: string; architecture: string | null; user?: string | null } };
    /** Pulls the image when missing and starts it with {@link RUNNER_IMAGE_PROBE_COMMAND}; fails with {@link agentImageProbeRefusal}'s message. */
    'probe-image': { request: { op: 'probe-image'; image: string }; result: RunnerImageProbe };
    /**
     * Builds (or reuses) the derived image of `baseImage` with the runtime
     * packages, tagged {@link runnerRuntimeImageTag}. `dockerfile` is the
     * instance's generated Dockerfile; it must start `FROM <baseImage>`.
     */
    'build-runtime-image': {
        request: { op: 'build-runtime-image'; baseImage: string; packagesDigest: string; dockerfile: string };
        result: { image: string; reused: boolean };
    };
    start: {
        request: {
            op: 'start';
            runId: string;
            spec: RunnerRunSpec;
            files: RunnerUploadFile[];
            leaseMs?: number;
            /** Admission identity of the run; only its digest is stored, in a container label. */
            admissionToken?: string;
            /** Written to the run's stdin, which is then closed (needs `spec.stdin`). */
            stdinBase64?: string;
            /**
             * Keep the run's stdin open for `write-stdin` instead (needs `spec.stdin`; not with `stdinBase64`).
             * Only a runner whose capabilities report `interactiveStdin` accepts it.
             */
            interactiveStdin?: boolean;
        };
        result: { runId: string; container: string; leaseExpiresAt: number };
    };
    'renew-lease': { request: { op: 'renew-lease'; runId: string; leaseMs?: number }; result: { leaseExpiresAt: number } };
    /** Bytes for the stdin of a run started with `interactiveStdin`, in order; `end` closes it. */
    'write-stdin': { request: { op: 'write-stdin'; runId: string; dataBase64?: string; end?: boolean }; result: { written: number } };
    stop: { request: { op: 'stop'; runId: string; signal?: string; timeoutMs?: number }; result: { exitCode: number | null } };
    inspect: { request: { op: 'inspect'; runId: string }; result: RunnerInspection };
    collect: {
        request: { op: 'collect'; runId: string; files?: string[]; directories?: string[] };
        result: { files: RunnerCollectedFile[] };
    };
    remove: { request: { op: 'remove'; runId: string }; result: { removed: boolean } };
    'open-forward': {
        request: { op: 'open-forward'; runId: string; forwardId: string; port: number };
        /** Loopback port inside the run the listener accepts connections on. */
        result: { forwardId: string; port: number };
    };
    'close-forward': { request: { op: 'close-forward'; runId: string; forwardId: string }; result: { closed: boolean } };
}

export type RunnerOperation = keyof RunnerRequestMap;
export type RunnerRequest = RunnerRequestMap[RunnerOperation]['request'];
export type RunnerResult<Op extends RunnerOperation> = RunnerRequestMap[Op]['result'];

/**
 * Bytes of one connection through a run's loopback forward, in either
 * direction. A forward id is unique across all of a runner's runs.
 */
export interface RunnerForwardMessage {
    type: 'forward';
    forwardId: string;
    connectionId: number;
    action: 'open' | 'data' | 'end';
    dataBase64?: string;
    /**
     * On `end` only: why the runner ended the connection abnormally (say, it overflowed its bounded
     * buffer). It may follow a plain `end` of the same connection (the run had half-closed it):
     * the connection is gone either way, and the instance stops sending on it.
     */
    reason?: string;
}

export type RunnerToInstanceMessage =
    | {
        type: 'hello';
        ephemeral?: boolean;
        restrictedNetwork?: boolean;
        protocolVersion: number;
        runnerId: string;
        instanceHash?: string;
        runs: RunnerRunState[];
        /** Runs stopped and removed on their own since the last connection. */
        reaped: RunnerReapedRun[];
    }
    | { type: 'response'; id: number; ok: true; result: unknown }
    | { type: 'response'; id: number; ok: false; error: string }
    | { type: 'event'; runId: string; offset: number; end: number; event: RunnerRunEvent }
    | { type: 'run-reaped'; report: RunnerReapedRun }
    | RunnerForwardMessage;

export type InstanceToRunnerMessage =
    | {
        type: 'welcome';
        protocolVersion: number;
        /** Offsets the instance already holds, per run: replay resumes there instead of at the acknowledged offset. */
        resume?: Record<string, number>;
    }
    | { type: 'refused'; message: string }
    | { type: 'request'; id: number; request: RunnerRequest }
    | { type: 'ack'; runId: string; offset: number }
    /** Confirms receipt of a `run-reaped` report, so the runner stops repeating it. */
    | { type: 'reaped-ack'; runId: string; reapedAt: number }
    | RunnerForwardMessage;

export type RunnerProtocolNegotiation =
    | { ok: true; version: number }
    | { ok: false; message: string };

/**
 * Whether an instance accepts a runner's protocol version. A refusal names
 * both the runner's version and the versions the instance supports.
 */
export function negotiateRunnerProtocol(
    runnerVersion: unknown,
    supported: readonly number[] = SUPPORTED_RUNNER_PROTOCOL_VERSIONS,
): RunnerProtocolNegotiation {
    if (typeof runnerVersion === 'number' && supported.includes(runnerVersion)) return { ok: true, version: runnerVersion };
    const instanceVersions = supported.length === 1 ? `version ${supported[0]}` : `versions ${supported.join(', ')}`;
    return {
        ok: false,
        message: `Runner protocol version ${String(runnerVersion)} is not supported: this instance supports runner protocol ${instanceVersions}. Upgrade the runner and instance together, then restart the runner.`,
    };
}

/** One end of a duplex message channel between an instance and a runner. */
export interface RunnerChannel<Incoming, Outgoing> {
    /** Sends a message; a message sent on a closed channel is lost. */
    send(message: Outgoing): void;
    onMessage(listener: (message: Incoming) => void): void;
    onClose(listener: (reason: string) => void): void;
    close(reason?: string): void;
    readonly closed: boolean;
    /**
     * Bytes `send` accepted that the transport has not taken yet, on a
     * transport that buffers (a byte stream); absent on one that does not.
     * Producers without flow control of their own (a loopback forward) pause
     * while it is high, so a slow reader cannot grow it without bound.
     */
    readonly bufferedBytes?: number;
    /** Calls `listener` once, when the buffered bytes have drained (or the channel closed). */
    whenDrained?(listener: () => void): void;
}

export type RunnerSideChannel = RunnerChannel<InstanceToRunnerMessage, RunnerToInstanceMessage>;
export type InstanceSideChannel = RunnerChannel<RunnerToInstanceMessage, InstanceToRunnerMessage>;

class InProcessEnd<Incoming, Outgoing> implements RunnerChannel<Incoming, Outgoing> {
    peer!: InProcessEnd<Outgoing, Incoming>;
    private readonly messageListeners: Array<(message: Incoming) => void> = [];
    private readonly closeListeners: Array<(reason: string) => void> = [];
    private isClosed = false;

    get closed(): boolean { return this.isClosed; }

    send(message: Outgoing): void {
        if (this.isClosed) return;
        // A JSON round trip keeps the in-process channel honest about what a real transport carries.
        const copy = JSON.parse(JSON.stringify(message)) as Outgoing;
        const peer = this.peer;
        queueMicrotask(() => { if (!peer.isClosed) peer.deliver(copy); });
    }

    onMessage(listener: (message: Incoming) => void): void { this.messageListeners.push(listener); }
    onClose(listener: (reason: string) => void): void { this.closeListeners.push(listener); }

    close(reason = 'closed'): void {
        if (this.isClosed) return;
        this.shut(reason);
        this.peer.shut(reason);
    }

    private deliver(message: Incoming): void {
        for (const listener of this.messageListeners) listener(message);
    }

    private shut(reason: string): void {
        if (this.isClosed) return;
        this.isClosed = true;
        queueMicrotask(() => { for (const listener of this.closeListeners) listener(reason); });
    }
}

/**
 * Two connected channel ends in one process, with no network involved.
 * Messages are delivered asynchronously and in order; closing either end
 * drops the connection for both, losing anything still undelivered.
 */
export function createInProcessRunnerChannelPair(): { runner: RunnerSideChannel; instance: InstanceSideChannel } {
    const runner = new InProcessEnd<InstanceToRunnerMessage, RunnerToInstanceMessage>();
    const instance = new InProcessEnd<RunnerToInstanceMessage, InstanceToRunnerMessage>();
    runner.peer = instance;
    instance.peer = runner;
    return { runner, instance };
}

const RUNNER_MESSAGE_TYPES = new Set(['hello', 'response', 'event', 'run-reaped', 'forward']);
const INSTANCE_MESSAGE_TYPES = new Set(['welcome', 'refused', 'request', 'ack', 'reaped-ack', 'forward']);

function hasType(value: unknown, types: Set<string>): boolean {
    return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string'
        && types.has((value as { type: string }).type);
}

export function isRunnerToInstanceMessage(value: unknown): value is RunnerToInstanceMessage {
    return hasType(value, RUNNER_MESSAGE_TYPES);
}

export function isInstanceToRunnerMessage(value: unknown): value is InstanceToRunnerMessage {
    return hasType(value, INSTANCE_MESSAGE_TYPES);
}
