import type { RemoteRunner, RemoteRunnerCapacity, RemoteRunnerState } from '@propr/shared';
import type { InstanceAuditParty } from '../services/instanceAudit.js';

/** A `remote_runners` row as the database returns it. */
export interface RunnerRow {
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

export function toIso(value: string | number | Date | null): string | null {
    if (value === null || value === undefined) return null;
    const date = value instanceof Date ? value : new Date(typeof value === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? `${value.replace(' ', 'T')}Z` : value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

export function parseJson<T>(value: string | null, fallback: T): T {
    if (!value) return fallback;
    try { return JSON.parse(value) as T; } catch { return fallback; }
}

export function toRunner(row: RunnerRow): RemoteRunner {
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

export function runnerParty(row: Pick<RunnerRow, 'id' | 'name'>): InstanceAuditParty {
    return { id: `runner:${row.id}`, username: row.name };
}
