import { createHash, randomBytes } from 'node:crypto';
import { AGENT_RUNNER_ID_PATTERN, RUNNER_ENROLMENT_TOKEN_PREFIX, type RemoteRunner, type RemoteRunnerEnrolmentToken } from '@propr/shared';
import { RemoteRunnerError } from './remoteRunnerInput.js';

export interface CreateRemoteRunnerInput {
    name: string;
    /** Runner id; generated when absent. Shares the runner id syntax of `agent_runners`. */
    id?: string;
    kind?: string;
    labels?: string[];
    /** Enrolment token lifetime; defaults to one hour, at most one day. */
    tokenTtlMs?: number;
    /** Set for a runner a provider plugin provisions. */
    providerPlugin?: string;
    providerMachineId?: string;
}

export interface RemoteRunnerWithToken {
    runner: RemoteRunner;
    enrolment: RemoteRunnerEnrolmentToken;
}

export interface RemoteRunnerRevocation {
    runner: RemoteRunner;
    /** Live connections of this runner closed in this process. */
    closedConnections: number;
    /** Admission holders on this runner fenced by this revocation. */
    fencedHolders: number;
}

export interface RemoteRunnerConnectionAttempt {
    runnerId: string;
    /** The public key the connecting runner presents. */
    publicKey: string;
    /** The challenge the instance issued for this connection. */
    challenge: Buffer | string;
    /** The runner's Ed25519 signature of the challenge (base64 or bytes). */
    signature: Buffer | string;
}

export function hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
}

export function newToken(runnerId: string): string {
    return `${RUNNER_ENROLMENT_TOKEN_PREFIX}${runnerId}.${randomBytes(32).toString('base64url')}`;
}

/** The runner id an enrolment token names, or null when it is not one. */
export function tokenRunnerId(token: string): string | null {
    if (!token.startsWith(RUNNER_ENROLMENT_TOKEN_PREFIX)) return null;
    const body = token.slice(RUNNER_ENROLMENT_TOKEN_PREFIX.length);
    const separator = body.indexOf('.');
    if (separator <= 0) return null;
    const runnerId = body.slice(0, separator);
    return AGENT_RUNNER_ID_PATTERN.test(runnerId) ? runnerId : null;
}

export const TOKEN_REFUSED = () => new RemoteRunnerError('The enrolment token is invalid or has already been used', 401, 'ENROLMENT_TOKEN_INVALID');
