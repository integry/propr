import type { Knex } from 'knex';
import { GitHubRateLimitError } from '../auth/githubRateLimit.js';
import { db } from '../db/connection.js';
import type { DeliveryDisposition } from '../intake/routingWebSocketProtocol.js';
import { readIssueDispatchMode } from '../queue/issueDispatchCutover.js';
import { CONNECT_ISSUE_LABEL_RECEIPTS, type ConnectIssueLabelReceiptRow } from '../queue/issueDispatchLedger.js';

/** Identity of the original authenticated label delivery. No credentials or payload body. */
export interface ConnectIssueLabelBinding {
    installationId: string;
    deliveryId: string;
    repositoryId: number;
    issueId: number;
    repository: string;
    number: number;
    trigger: string;
    senderId: string;
    observedAt: number;
}

function bindingKey(binding: ConnectIssueLabelBinding): string {
    return JSON.stringify([
        1, binding.repositoryId, binding.repository, binding.issueId, binding.number,
        binding.trigger, binding.senderId, binding.observedAt,
    ]);
}

export function connectIssueLabelReceiptRow(binding: ConnectIssueLabelBinding, seatConsumed: boolean): ConnectIssueLabelReceiptRow {
    return {
        installation_id: binding.installationId, delivery_id: binding.deliveryId,
        binding: bindingKey(binding), seat_consumed: seatConsumed,
    };
}

/** Safe to consult before live validation: an existing receipt only replays
 * the ACK for an admission already committed. It never schedules new work. */
export async function readConnectIssueLabelReceipt(
    binding: ConnectIssueLabelBinding, database: Knex = db,
): Promise<DeliveryDisposition | null> {
    const record = await database<ConnectIssueLabelReceiptRow>(CONNECT_ISSUE_LABEL_RECEIPTS)
        .where({ installation_id: binding.installationId, delivery_id: binding.deliveryId })
        .first('binding', 'seat_consumed');
    if (!record) return null;
    if (record.binding !== bindingKey(binding)) throw new Error('Connect issue label delivery binding changed');
    return { status: 'accepted', billing: { seatConsumed: Boolean(record.seat_consumed) } };
}

export async function supportsConnectIssueLabelReceipt(database: Knex = db): Promise<boolean> {
    return await readIssueDispatchMode(database) === 'durable';
}

/** A matching installation cooldown from a read that cannot have reserved work. */
export class ConnectIssueLabelPreAdmissionCooldown extends Error {
    constructor(readonly binding: ConnectIssueLabelBinding, readonly retryAt: number, cause?: unknown) {
        super('Connect issue label verification is waiting for GitHub', { cause });
        this.name = 'ConnectIssueLabelPreAdmissionCooldown';
    }
}

export async function withConnectLabelPreAdmissionRead<T>(
    binding: ConnectIssueLabelBinding | undefined, read: () => Promise<T>,
): Promise<T> {
    try {
        return await read();
    } catch (error) {
        if (binding && error instanceof GitHubRateLimitError && Number.isSafeInteger(error.retryAt)
            && error.installationId === binding.installationId) {
            throw new ConnectIssueLabelPreAdmissionCooldown(binding, error.retryAt, error);
        }
        throw error;
    }
}
