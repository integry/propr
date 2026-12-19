import type { Connection } from 'ssh2';
import type { RemoteRunnerConnectionAttempt } from './remoteRunnerService.js';
import type { RunnerSessionDirectory } from './runnerSessionDirectory.js';
import type { RunnerFenceQueue, RunnerFenceSchedule, RunnerFenceScope } from './runnerSessionFences.js';

/** The WebSocket (or other byte transport) a runner session arrived on. */
export interface RunnerSessionTransport {
    /** Ends the transport with a close code the runner reads (see `RUNNER_SESSION_CLOSE`). */
    close(code: number, reason: string): void;
}

export interface RunnerSessionHubOptions {
    /** The instance host private key, in the OpenSSH format (see `opensshPrivateKey`). */
    hostKey: () => Promise<string>;
    /** Accepts only the enrolled key of an active runner; throws a `RemoteRunnerError` to refuse. */
    authenticate: (attempt: RemoteRunnerConnectionAttempt) => Promise<unknown>;
    onConnected?: (runnerId: string) => Promise<void>;
    /** Called when a runner has no session left anywhere: it is marked disconnected. */
    onDisconnected?: (runnerId: string) => Promise<void>;
    /**
     * Fences the admission holders on a runner whose session stayed gone past
     * the lease window: only those admitted by `scope.admittedUntil`, never
     * work admitted after the runner reconnected.
     */
    fenceHolders?: (runnerId: string, scope: RunnerFenceScope) => Promise<number>;
    /**
     * Whether the runner may still use its session (it is not revoked). Checked
     * before each protocol channel is opened and on every record refresh, so a
     * runner revoked through another API process loses its session here too.
     */
    isActive?: (runnerId: string) => Promise<boolean>;
    directory?: RunnerSessionDirectory;
    fences?: RunnerFenceQueue;
    /** Deadlines live sessions' holders keep pushing forward; one that passes means the holder died. */
    watches?: RunnerFenceSchedule;
    /** How often the holder refreshes its session records (default `RUNNER_SESSION_RECORD_REFRESH_MS`). */
    recordRefreshMs?: number;
    /** This API process, as recorded in the directory. */
    holderId?: string;
    /** The internal base URL other processes reach this API process at (read when a runner connects). */
    advertiseUrl?: string | (() => string);
    keepaliveIntervalMs?: number;
    keepaliveCountMax?: number;
    /** How long a disconnected runner's holders stay before they are fenced (the runner's grace window). */
    leaseWindowMs?: number;
    /** How long a connection may take to authenticate. */
    handshakeTimeoutMs?: number;
    /** How often due fences are checked. */
    fenceSweepMs?: number;
    now?: () => number;
}

/** A runner session held by the hub (internal to the hub). */
export interface RunnerHubSession {
    id: string;
    runnerId: string;
    client: Connection;
    transport: RunnerSessionTransport;
    forwardReady: Promise<void>;
    markForwardReady: () => void;
    /** Whether the runner offered its probe forward (asked for before its protocol forward, so known once that is ready). */
    probeForward: boolean;
    loginForward: boolean;
    /** Settles once the fence owed to an earlier disconnect is cancelled (or carried out); no channel opens before. */
    fenceCleared: Promise<void>;
    markFenceCleared: () => void;
    /** Set when another session of this runner replaced this one. */
    replaced: boolean;
    ended: boolean;
    end: (code: number, reason: string) => void;
    /** Announcement, refreshes and teardown of the session run one after another, in this chain. */
    lifecycle: Promise<void>;
}
