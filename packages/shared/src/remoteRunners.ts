/**
 * Remote runners: machines outside the instance that execute agent runs for it.
 * A runner handles repository tokens and provider credentials for every run it
 * receives, so adding one is an explicit administrator action: the instance
 * issues a one-time enrolment token, the runner presents it with the public key
 * it generated on first start, and from then on only that key is accepted for
 * that runner id. The runner pins the instance host key returned at enrolment.
 */

export const REMOTE_RUNNER_STATES = ['pending', 'active', 'revoked'] as const;
export type RemoteRunnerState = typeof REMOTE_RUNNER_STATES[number];

/**
 * Setting (worker and API environment, or a `remote` runner's settings) naming
 * the agent image remote runners pull, by digest from its registry, e.g.
 * `ghcr.io/acme/propr-agent@sha256:<64 hex>`.
 */
export const REMOTE_RUNNER_IMAGE_SETTING = 'PROPR_REMOTE_RUNNER_IMAGE';

/** Prefix of every enrolment token, so a leaked token is recognisable. */
export const RUNNER_ENROLMENT_TOKEN_PREFIX = 'prre_';

/** Default lifetime of an enrolment token. */
export const RUNNER_ENROLMENT_TOKEN_TTL_MS = 60 * 60 * 1000;

/** The longest lifetime an enrolment token may be given. */
export const RUNNER_ENROLMENT_TOKEN_MAX_TTL_MS = 24 * 60 * 60 * 1000;

/** Runner kinds share the runtime name syntax of runner ids. */
export const REMOTE_RUNNER_KIND_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** A label such as `gpu`, `region:eu` or `arch/arm64`. */
export const REMOTE_RUNNER_LABEL_PATTERN = /^[a-z0-9][a-z0-9._:/-]{0,62}$/i;
export const REMOTE_RUNNER_MAX_LABELS = 32;
export const REMOTE_RUNNER_NAME_MAX_LENGTH = 80;

/** The outcome of the last run probe of the agent image on a runner. */
export interface RemoteRunnerAgentImageStatus {
    image: string;
    /** `refused` when the image did not start (or could not be pulled); `error` says why. */
    execution: 'native' | 'emulated' | 'refused';
    engineArchitecture?: string;
    error?: string;
    probedAt: string;
}

/** What a runner last reported about its capacity; free-form beyond these fields. */
export interface RemoteRunnerCapacity {
    /** The last agent image probe (enrolment, connection test or the first run). */
    agentImage?: RemoteRunnerAgentImageStatus;
    [key: string]: unknown;
}

/** A runner as listed to administrators. Never carries a token or token hash. */
export interface RemoteRunner {
    id: string;
    name: string;
    kind: string;
    state: RemoteRunnerState;
    /** SHA-256 fingerprint of the enrolled public key (`SHA256:<base64>`), null until enrolment. */
    publicKeyFingerprint: string | null;
    /** When the outstanding enrolment token expires; null when none is outstanding. */
    enrolmentTokenExpiresAt: string | null;
    lastSeenAt: string | null;
    /** When the runner's current session was established; null while it has none. */
    connectedAt: string | null;
    /** When the runner's last session ended (keepalive timeout, close or revocation); null before the first. */
    disconnectedAt: string | null;
    reportedCapacity: RemoteRunnerCapacity | null;
    labels: string[];
    /** Plugin that provisioned this runner, for runners a provider plugin created. */
    providerPlugin: string | null;
    /** The provider's machine id, for runners a provider plugin created. */
    providerMachineId: string | null;
    createdByUserId: string | null;
    enrolledAt: string | null;
    revokedAt: string | null;
    createdAt: string;
    updatedAt: string;
}

/** A one-time enrolment token, shown once when issued. */
export interface RemoteRunnerEnrolmentToken {
    token: string;
    expiresAt: string;
}

/** Returned to the runner by the enrolment exchange. */
export interface RemoteRunnerEnrolmentResult {
    ephemeral?: boolean;
    runnerId: string;
    /** The instance host public key (Ed25519, SPKI PEM) the runner pins. */
    hostKey: string;
    /** SHA-256 fingerprint of the host key (`SHA256:<base64>`). */
    hostKeyFingerprint: string;
    /** The agent image by digest the runner pulls and probes, when the instance names one (`PROPR_REMOTE_RUNNER_IMAGE`). */
    agentImage?: string;
}
