import { createHash, randomBytes } from 'node:crypto';
import type { Knex } from 'knex';
import {
    AGENT_RUNNER_ID_PATTERN, REMOTE_RUNNER_IMAGE_SETTING, RUNNER_ENROLMENT_TOKEN_PREFIX, isDigestImageReference,
    type RemoteRunner, type RemoteRunnerAgentImageStatus, type RemoteRunnerCapacity,
    type RemoteRunnerEnrolmentResult, type RemoteRunnerEnrolmentToken, type RemoteRunnerState
} from '@propr/shared';
import logger from '../utils/logger.js';
import { fenceAgentRunnerHolders, releaseRevokedRunnerHolders } from '../agents/agentRunAdmissionRunnerFence.js';
import { INSTANCE_SYSTEM_AUDIT_ACTOR, writeInstanceAudit, type InstanceAuditParty } from '../services/instanceAudit.js';
import { closeRunnerConnections } from './runnerConnections.js';
import { requireUsableRunnerHostKey } from './runnerHostKey.js';
import { constantTimeEqual, parseRunnerPublicKey, verifyRunnerSignature } from './runnerKeys.js';
import {
    RemoteRunnerError, invalid, normalizeId, normalizeKind, normalizeLabels, normalizeName, normalizeTtl, optionalText
} from './remoteRunnerInput.js';

export { RemoteRunnerError };

interface RunnerRow {
    id: string;
    name: string;
    kind: string;
    public_key: string | null;
    public_key_fingerprint: string | null;
    enrolment_token_hash: string | null;
    enrolment_token_expires_at: string | number | Date | null;
    state: RemoteRunnerState;
    last_seen_at: string | number | Date | null;
    connected_at?: string | number | Date | null;
    disconnected_at?: string | number | Date | null;
    reported_capacity: string | null;
    labels: string;
    provider_plugin: string | null;
    provider_machine_id: string | null;
    created_by_user_id: string | null;
    enrolled_at: string | number | Date | null;
    revoked_at: string | number | Date | null;
    created_at: string | number | Date;
    updated_at: string | number | Date;
}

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

export interface RemoteRunnerServiceDeps {
    database: Knex;
    environment?: NodeJS.ProcessEnv;
    now?: () => number;
    /** Fence the admission holders executing on a runner; defaults to the Redis admission ledger. */
    fenceHolders?: (runnerId: string) => Promise<number>;
    /** Close the live connections of a runner; defaults to this process's connection registry. */
    closeConnections?: (runnerId: string, reason: string) => Promise<number>;
    /** Release a revoked runner's remaining admission holders; defaults to the Redis admission ledger. */
    releaseHolders?: (runnerId: string) => Promise<number>;
}

function toIso(value: string | number | Date | null): string | null {
    if (value === null || value === undefined) return null;
    const date = value instanceof Date ? value : new Date(typeof value === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? `${value.replace(' ', 'T')}Z` : value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function parseJson<T>(value: string | null, fallback: T): T {
    if (!value) return fallback;
    try { return JSON.parse(value) as T; } catch { return fallback; }
}

function toRunner(row: RunnerRow): RemoteRunner {
    const labels = parseJson<unknown>(row.labels, []);
    const capacity = parseJson<unknown>(row.reported_capacity, null);
    return {
        id: row.id,
        name: row.name,
        kind: row.kind,
        state: row.state,
        publicKeyFingerprint: row.public_key_fingerprint,
        enrolmentTokenExpiresAt: row.enrolment_token_hash ? toIso(row.enrolment_token_expires_at) : null,
        lastSeenAt: toIso(row.last_seen_at),
        connectedAt: toIso(row.connected_at ?? null),
        disconnectedAt: toIso(row.disconnected_at ?? null),
        reportedCapacity: capacity && typeof capacity === 'object' && !Array.isArray(capacity) ? capacity as RemoteRunnerCapacity : null,
        labels: Array.isArray(labels) ? labels.filter((label): label is string => typeof label === 'string') : [],
        providerPlugin: row.provider_plugin,
        providerMachineId: row.provider_machine_id,
        createdByUserId: row.created_by_user_id,
        enrolledAt: toIso(row.enrolled_at),
        revokedAt: toIso(row.revoked_at),
        createdAt: toIso(row.created_at) ?? '',
        updatedAt: toIso(row.updated_at) ?? ''
    };
}

function runnerParty(row: Pick<RunnerRow, 'id' | 'name'>): InstanceAuditParty {
    return { id: `runner:${row.id}`, username: row.name };
}

function hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
}

function newToken(runnerId: string): string {
    return `${RUNNER_ENROLMENT_TOKEN_PREFIX}${runnerId}.${randomBytes(32).toString('base64url')}`;
}

/** The runner id an enrolment token names, or null when it is not one. */
function tokenRunnerId(token: string): string | null {
    if (!token.startsWith(RUNNER_ENROLMENT_TOKEN_PREFIX)) return null;
    const body = token.slice(RUNNER_ENROLMENT_TOKEN_PREFIX.length);
    const separator = body.indexOf('.');
    if (separator <= 0) return null;
    const runnerId = body.slice(0, separator);
    return AGENT_RUNNER_ID_PATTERN.test(runnerId) ? runnerId : null;
}

const TOKEN_REFUSED = () => new RemoteRunnerError('The enrolment token is invalid or has already been used', 401, 'ENROLMENT_TOKEN_INVALID');

/**
 * Remote runner enrolment, identity and revocation.
 *
 * Administrators create runners through the admin routes; the instance mints
 * enrolment tokens for runners it provisions itself through
 * {@link RemoteRunnerService.provisionRunner} and
 * {@link RemoteRunnerService.mintEnrolmentToken}. Every change is written to
 * the instance audit log in the same transaction.
 */
export class RemoteRunnerService {
    private readonly database: Knex;
    private readonly environment: NodeJS.ProcessEnv;
    private readonly now: () => number;
    private readonly fenceHolders: (runnerId: string) => Promise<number>;
    private readonly closeConnections: (runnerId: string, reason: string) => Promise<number>;
    private readonly releaseHolders: (runnerId: string) => Promise<number>;

    constructor(deps: RemoteRunnerServiceDeps) {
        this.database = deps.database;
        this.environment = deps.environment ?? process.env;
        this.now = deps.now ?? Date.now;
        this.fenceHolders = deps.fenceHolders ?? (runnerId => fenceAgentRunnerHolders(runnerId, { enrolled: true }));
        this.closeConnections = deps.closeConnections ?? closeRunnerConnections;
        this.releaseHolders = deps.releaseHolders ?? releaseRevokedRunnerHolders;
    }

    private nowIso(): string {
        return new Date(this.now()).toISOString();
    }

    private async row(trx: Knex | Knex.Transaction, id: string): Promise<RunnerRow | undefined> {
        return trx<RunnerRow>('runners').where({ id }).first();
    }

    private async requireRow(trx: Knex | Knex.Transaction, id: string): Promise<RunnerRow> {
        const row = await this.row(trx, id);
        if (!row) throw new RemoteRunnerError('Runner not found', 404, 'RUNNER_NOT_FOUND');
        return row;
    }

    async listRunners(): Promise<RemoteRunner[]> {
        const rows = await this.database<RunnerRow>('runners').select('*').orderBy('name', 'asc');
        return rows.map(toRunner);
    }

    async getRunner(id: string): Promise<RemoteRunner | null> {
        const row = await this.row(this.database, id);
        return row ? toRunner(row) : null;
    }

    /** Create a pending runner and its one-time enrolment token (administrator action). */
    async createRunner(actor: InstanceAuditParty, input: CreateRemoteRunnerInput): Promise<RemoteRunnerWithToken> {
        return this.create(actor, input, actor.id, 'runner_created');
    }

    /**
     * Create a pending runner the instance is about to provision and mint its
     * enrolment token, without going through the admin route. The token is
     * handed to the provisioned machine by the provider flow.
     */
    async provisionRunner(input: CreateRemoteRunnerInput & { providerPlugin: string }): Promise<RemoteRunnerWithToken> {
        if (!optionalText(input.providerPlugin, 'providerPlugin')) {
            throw invalid('providerPlugin is required for a provisioned runner', 'INVALID_RUNNER_PROVIDER');
        }
        return this.create(INSTANCE_SYSTEM_AUDIT_ACTOR, input, null, 'runner_provisioned');
    }

    private async create(
        actor: InstanceAuditParty,
        input: CreateRemoteRunnerInput,
        createdBy: string | null,
        action: string
    ): Promise<RemoteRunnerWithToken> {
        const name = normalizeName(input.name);
        const id = normalizeId(input.id);
        const kind = normalizeKind(input.kind);
        const labels = normalizeLabels(input.labels);
        const ttl = normalizeTtl(input.tokenTtlMs);
        const providerPlugin = optionalText(input.providerPlugin, 'providerPlugin');
        const providerMachineId = optionalText(input.providerMachineId, 'providerMachineId');
        const token = newToken(id);
        const now = this.nowIso();
        const expiresAt = new Date(this.now() + ttl).toISOString();
        return this.database.transaction(async trx => {
            if (await this.row(trx, id)) throw new RemoteRunnerError(`A runner with id "${id}" already exists`, 409, 'RUNNER_EXISTS');
            if (await trx('runners').where({ name }).first()) {
                throw new RemoteRunnerError(`A runner named "${name}" already exists`, 409, 'RUNNER_EXISTS');
            }
            await trx('runners').insert({
                id,
                name,
                kind,
                state: 'pending',
                enrolment_token_hash: hashToken(token),
                enrolment_token_expires_at: expiresAt,
                labels: JSON.stringify(labels),
                provider_plugin: providerPlugin,
                provider_machine_id: providerMachineId,
                created_by_user_id: createdBy,
                created_at: now,
                updated_at: now
            });
            await writeInstanceAudit(trx, { actor, target: { id: `runner:${id}`, username: name }, action });
            return { runner: toRunner(await this.requireRow(trx, id)), enrolment: { token, expiresAt } };
        });
    }

    /**
     * Replace the enrolment token of a pending runner (administrator action).
     * The previous token stops working. An enrolled runner keeps its key: revoke
     * it and create a new runner to enrol another machine.
     */
    async rotateEnrolmentToken(actor: InstanceAuditParty, id: string, options: { tokenTtlMs?: number } = {}): Promise<RemoteRunnerWithToken> {
        return this.mint(actor, id, options, 'runner_enrolment_token_rotated');
    }

    /**
     * Mint a fresh enrolment token for a pending runner the instance is about to
     * provision (for example after a provider retry), without the admin route.
     */
    async mintEnrolmentToken(id: string, options: { tokenTtlMs?: number } = {}): Promise<RemoteRunnerWithToken> {
        return this.mint(INSTANCE_SYSTEM_AUDIT_ACTOR, id, options, 'runner_enrolment_token_minted');
    }

    private async mint(actor: InstanceAuditParty, id: string, options: { tokenTtlMs?: number }, action: string): Promise<RemoteRunnerWithToken> {
        const ttl = normalizeTtl(options.tokenTtlMs);
        return this.database.transaction(async trx => {
            const row = await this.requireRow(trx, id);
            if (row.state === 'revoked') throw new RemoteRunnerError('This runner has been revoked', 409, 'RUNNER_REVOKED');
            if (row.state === 'active') {
                throw new RemoteRunnerError('This runner is already enrolled; revoke it and create a new runner to enrol another machine', 409, 'RUNNER_ALREADY_ENROLLED');
            }
            const token = newToken(id);
            const expiresAt = new Date(this.now() + ttl).toISOString();
            // Conditional on `pending`: the read above does not lock the row,
            // so an enrolment or revocation committing in between must make
            // this miss rather than restore a token on an active or revoked row.
            const updated = await trx('runners').where({ id, state: 'pending' }).update({
                enrolment_token_hash: hashToken(token),
                enrolment_token_expires_at: expiresAt,
                updated_at: this.nowIso()
            });
            if (updated !== 1) {
                const current = await this.requireRow(trx, id);
                if (current.state === 'active') {
                    throw new RemoteRunnerError('This runner is already enrolled; revoke it and create a new runner to enrol another machine', 409, 'RUNNER_ALREADY_ENROLLED');
                }
                throw new RemoteRunnerError('This runner has been revoked', 409, 'RUNNER_REVOKED');
            }
            await writeInstanceAudit(trx, { actor, target: runnerParty(row), action });
            return { runner: toRunner(await this.requireRow(trx, id)), enrolment: { token, expiresAt } };
        });
    }

    /**
     * The enrolment exchange. The one-time token is compared in constant time
     * and consumed; the runner's public key is stored and from then on is the
     * only key accepted for this runner id. Returns the instance host key the
     * runner pins.
     */
    async enrol(input: { token: unknown; publicKey: unknown; ephemeral?: boolean }): Promise<RemoteRunnerEnrolmentResult> {
        const token = typeof input.token === 'string' ? input.token.trim() : '';
        const publicKey = parseRunnerPublicKey(input.publicKey);
        if (!publicKey) throw invalid('publicKey must be an Ed25519 public key (SPKI PEM or base64 DER)', 'INVALID_RUNNER_PUBLIC_KEY');
        const runnerId = tokenRunnerId(token);
        if (!runnerId) throw TOKEN_REFUSED();
        // Resolve the host key and prove it is usable (the private key unseals
        // with the current credential root and matches) before consuming the
        // token, so a missing or changed root does not burn a one-time token
        // or let a runner pin a key this instance cannot sign with.
        const hostKey = await requireUsableRunnerHostKey(this.database, this.environment);
        const presented = hashToken(token);
        await this.database.transaction(async trx => {
            const row = await this.row(trx, runnerId);
            const stored = row?.enrolment_token_hash ?? '';
            // Compare even when nothing is stored, so timing does not reveal which ids exist.
            const matches = constantTimeEqual(presented, stored || hashToken(`${token}\0absent`));
            if (!row || !stored || row.state !== 'pending' || !matches) throw TOKEN_REFUSED();
            if ((row.kind === 'ephemeral') !== (input.ephemeral === true)) {
                throw new RemoteRunnerError('The enrolment token and runner must agree on ephemeral mode', 409, 'RUNNER_MODE_MISMATCH');
            }
            const expiresAt = new Date(toIso(row.enrolment_token_expires_at) ?? 0).getTime();
            if (!Number.isFinite(expiresAt) || expiresAt <= this.now()) {
                throw new RemoteRunnerError('The enrolment token has expired; ask an administrator for a new one', 401, 'ENROLMENT_TOKEN_EXPIRED');
            }
            const now = this.nowIso();
            // Single use: only the request that still sees this hash consumes it.
            const updated = await trx('runners')
                .where({ id: runnerId, state: 'pending', enrolment_token_hash: stored })
                .update({
                    ...(input.ephemeral ? { reported_capacity: JSON.stringify({ limit: 1 }) } : {}),
                    public_key: publicKey.pem,
                    public_key_fingerprint: publicKey.fingerprint,
                    state: 'active',
                    enrolment_token_hash: null,
                    enrolment_token_expires_at: null,
                    enrolled_at: now,
                    updated_at: now
                });
            if (updated !== 1) throw TOKEN_REFUSED();
            await writeInstanceAudit(trx, { actor: runnerParty(row), target: runnerParty(row), action: 'runner_enrolled' });
        });
        logger.info({ runnerId, publicKeyFingerprint: publicKey.fingerprint }, 'Runner enrolled');
        // The runner probes the agent image it is told before it connects (see `propr runner join`).
        const agentImage = this.environment[REMOTE_RUNNER_IMAGE_SETTING]?.trim();
        return { runnerId, ...(input.ephemeral ? { ephemeral: true } : {}), hostKey: hostKey.publicKey, hostKeyFingerprint: hostKey.fingerprint, ...(agentImage && isDigestImageReference(agentImage) ? { agentImage } : {}) };
    }

    /** Commit before sending start. Even a lost reply must never release the claim. */
    async authorizeRunnerStart(id: string, runId: string, ephemeral: boolean): Promise<void> {
        // A runner cannot evade its enrolment by omitting the ephemeral hello flag.
        if (!ephemeral) {
            const persistent = await this.database('runners').where({ id, state: 'active' }).whereNot('kind', 'ephemeral').first('id');
            if (!persistent) throw new RemoteRunnerError('Runner is not an active persistent runner', 409, 'RUNNER_MODE_MISMATCH');
            return;
        }
        const claimed = await this.database('runners')
            .where({ id, state: 'active', kind: 'ephemeral' }).whereNull('ephemeral_run_id')
            .update({ ephemeral_run_id: runId, updated_at: this.nowIso() });
        if (claimed !== 1) throw new RemoteRunnerError('Ephemeral runner is unavailable or already used', 409, 'EPHEMERAL_RUNNER_USED');
    }

    /**
     * Authenticate a runner connection: the runner must be active, present the
     * public key stored at enrolment, and sign the connection challenge with
     * it. Any other key, a pending or revoked runner, or an unknown id is
     * refused. Does not record the connection; see {@link recordConnected}.
     */
    async authenticateConnection(attempt: RemoteRunnerConnectionAttempt): Promise<RemoteRunner> {
        const refused = (reason: string) => {
            logger.warn({ runnerId: attempt.runnerId, reason }, 'Runner connection refused');
            return new RemoteRunnerError('Runner connection refused', 403, 'RUNNER_CONNECTION_REFUSED');
        };
        const row = typeof attempt.runnerId === 'string' ? await this.row(this.database, attempt.runnerId) : undefined;
        if (!row) throw refused('unknown runner');
        if (row.state === 'revoked') throw refused('revoked');
        if (row.state !== 'active' || !row.public_key) throw refused('not enrolled');
        const presented = parseRunnerPublicKey(attempt.publicKey);
        if (!presented || !constantTimeEqual(presented.pem, row.public_key)) throw refused('public key mismatch');
        if (!verifyRunnerSignature(row.public_key, attempt.challenge, attempt.signature)) throw refused('invalid challenge signature');
        return toRunner(row);
    }

    /** Whether the runner is active: a revoked, pending or deleted runner may not use a session it still holds. */
    async isActive(runnerId: string): Promise<boolean> {
        const row = await this.row(this.database, runnerId);
        return row?.state === 'active';
    }

    /** Record an authenticated connection: last seen, reported capacity and an audit entry. */
    async recordConnected(runnerId: string, details: { capacity?: RemoteRunnerCapacity | null } = {}): Promise<RemoteRunner> {
        return this.database.transaction(async trx => {
            const row = await this.requireRow(trx, runnerId);
            if (row.state !== 'active') throw new RemoteRunnerError('Runner connection refused', 403, 'RUNNER_CONNECTION_REFUSED');
            const now = this.nowIso();
            await trx('runners').where({ id: runnerId }).update({
                last_seen_at: now,
                connected_at: now,
                ...(details.capacity !== undefined ? { reported_capacity: details.capacity === null ? null : JSON.stringify(details.capacity) } : {}),
                updated_at: now
            });
            await writeInstanceAudit(trx, { actor: runnerParty(row), target: runnerParty(row), action: 'runner_connected' });
            return toRunner(await this.requireRow(trx, runnerId));
        });
    }

    /** Record that a runner's connection ended: it is marked disconnected. */
    async recordDisconnected(runnerId: string): Promise<void> {
        await this.database.transaction(async trx => {
            const row = await this.row(trx, runnerId);
            if (!row) return;
            const now = this.nowIso();
            await trx('runners').where({ id: runnerId }).update({ last_seen_at: now, connected_at: null, disconnected_at: now });
            await writeInstanceAudit(trx, { actor: runnerParty(row), target: runnerParty(row), action: 'runner_disconnected' });
        });
    }

    /**
     * Record the outcome of a run probe of the agent image on a runner (kept
     * with what it reports about itself): Settings and the connection test show
     * an emulated runner as such, and a refused one with why.
     */
    async recordAgentImageStatus(runnerId: string, status: RemoteRunnerAgentImageStatus): Promise<void> {
        await this.database.transaction(async trx => {
            const row = await this.row(trx, runnerId);
            if (!row) return;
            const current = parseJson<unknown>(row.reported_capacity, null);
            const capacity = current && typeof current === 'object' && !Array.isArray(current) ? current as RemoteRunnerCapacity : {};
            await trx('runners').where({ id: runnerId }).update({ reported_capacity: JSON.stringify({ ...capacity, agentImage: status }) });
        });
    }

    /** Update what a connected runner reports about itself, without an audit entry. */
    async recordHeartbeat(runnerId: string, capacity?: RemoteRunnerCapacity | null): Promise<void> {
        await this.database('runners').where({ id: runnerId, state: 'active' }).update({
            last_seen_at: this.nowIso(),
            ...(capacity !== undefined ? { reported_capacity: capacity === null ? null : JSON.stringify(capacity) } : {})
        });
    }

    /**
     * Revoke a runner (administrator action): its state becomes `revoked`, so
     * every reconnect is refused; its live connections are closed and its
     * holders in the admission ledger fenced. Revoking again repeats the
     * closing and fencing, so a revocation whose fencing failed can be retried.
     */
    async revokeRunner(actor: InstanceAuditParty, id: string): Promise<RemoteRunnerRevocation> {
        const runner = await this.database.transaction(async trx => {
            const row = await this.requireRow(trx, id);
            if (row.state !== 'revoked') {
                const now = this.nowIso();
                await trx('runners').where({ id }).update({
                    state: 'revoked',
                    enrolment_token_hash: null,
                    enrolment_token_expires_at: null,
                    revoked_at: now,
                    updated_at: now
                });
                await writeInstanceAudit(trx, { actor, target: runnerParty(row), action: 'runner_revoked' });
            }
            return toRunner(await this.requireRow(trx, id));
        });
        const closedConnections = await this.closeConnections(id, 'Runner revoked');
        let fencedHolders: number;
        try {
            fencedHolders = await this.fenceHolders(id);
        } catch (error) {
            logger.error({ runnerId: id, error: String(error) }, 'Could not fence the admission holders of a revoked runner');
            throw new RemoteRunnerError(
                'The runner is revoked and its reconnects are refused, but its running executions could not be fenced; revoke it again to retry',
                503,
                'RUNNER_FENCE_FAILED'
            );
        }
        logger.info({ runnerId: id, closedConnections, fencedHolders }, 'Runner revoked');
        return { runner, closedConnections, fencedHolders };
    }

    /**
     * Release the run slots still charged to a revoked runner (administrator action).
     * Revocation fences its runs and refuses its reconnects, so the runner can never
     * confirm their removal and they keep counting against the instance's limits. The
     * operator confirms instead, after checking that nothing of those runs is left on
     * the machine (the runner stops and removes them itself when their leases lapse).
     * Refused for a runner that is not revoked: its own confirmation is still possible.
     */
    async releaseRevokedRunnerRuns(actor: InstanceAuditParty, id: string): Promise<{ runner: RemoteRunner; releasedHolders: number }> {
        const row = await this.requireRow(this.database, id);
        if (row.state !== 'revoked') {
            throw new RemoteRunnerError(`Runner ${id} is not revoked; its runs are released when the runner confirms their removal`, 409, 'RUNNER_NOT_REVOKED');
        }
        let releasedHolders: number;
        try {
            releasedHolders = await this.releaseHolders(id);
        } catch (error) {
            logger.error({ runnerId: id, error: String(error) }, 'Could not release the admission holders of a revoked runner');
            throw new RemoteRunnerError('Could not release the runner\'s run slots; try again', 503, 'RUNNER_RELEASE_FAILED');
        }
        if (releasedHolders > 0) await writeInstanceAudit(this.database, { actor, target: runnerParty(row), action: 'runner_runs_released' });
        logger.info({ runnerId: id, releasedHolders }, 'Released the run slots of a revoked runner');
        return { runner: toRunner(row), releasedHolders };
    }

    /**
     * Delete a runner (administrator action). A runner that never enrolled is
     * deleted only while it still has no key: the delete is conditional on
     * that, so an enrolment committing concurrently makes it miss rather than
     * remove an enrolled identity unfenced. A runner that ever enrolled is
     * revoked (or, if already revoked, fenced again) first, so its connections
     * close and its holders are fenced before the record goes; when fencing
     * fails the record stays, revoked.
     */
    async deleteRunner(actor: InstanceAuditParty, id: string): Promise<void> {
        const deletedUnenrolled = await this.database.transaction(async trx => {
            const row = await this.requireRow(trx, id);
            if (row.public_key) return false;
            // Enrolment sets the key in the same update that activates the
            // runner, so a null key here means no identity can be lost.
            const removed = await trx('runners').where({ id }).whereNull('public_key').delete();
            if (removed !== 1) return false;
            await writeInstanceAudit(trx, { actor, target: runnerParty(row), action: 'runner_deleted' });
            return true;
        });
        if (deletedUnenrolled) return;
        // Revocation is terminal and moves the runner out of `pending`, so no
        // enrolment can follow it; fencing failure throws and keeps the record.
        await this.revokeRunner(actor, id);
        await this.database.transaction(async trx => {
            const row = await this.requireRow(trx, id);
            const removed = await trx('runners').where({ id, state: 'revoked' }).delete();
            if (removed !== 1) throw new RemoteRunnerError('Runner not found', 404, 'RUNNER_NOT_FOUND');
            await writeInstanceAudit(trx, { actor, target: runnerParty(row), action: 'runner_deleted' });
        });
    }
}

/** A service over the instance database, for core callers such as the runner provider flow. */
export async function createDefaultRemoteRunnerService(): Promise<RemoteRunnerService> {
    const { db } = await import('../db/connection.js');
    return new RemoteRunnerService({ database: db });
}

/**
 * Create a pending runner the instance is about to provision and mint its
 * one-time enrolment token, without going through the admin route.
 */
export async function mintProvisionedRunnerEnrolment(
    input: CreateRemoteRunnerInput & { providerPlugin: string }
): Promise<RemoteRunnerWithToken> {
    return (await createDefaultRemoteRunnerService()).provisionRunner(input);
}
