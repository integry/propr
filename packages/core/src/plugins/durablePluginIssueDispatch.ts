import type { Knex } from 'knex';
import { PluginSdkError } from '@propr/shared';
import { db } from '../db/connection.js';
import { loadPrimaryProcessingLabels } from '../config/configManager.js';
import { readIssueDispatchMode } from '../queue/issueDispatchCutover.js';
import { issueDispatchLedger } from '../queue/issueDispatchLedger.js';
import { githubDispatchIdentity, reserveIssueIngress } from '../services/issueDispatchIngress.js';
import { generateCorrelationId } from '../utils/logger.js';
import type { PluginCommandRun } from './pluginCommands.js';

type Coordinates = { repoOwner: string; repoName: string; number: number };

export async function tryReservePluginCommand({
    issueId, commentId, userId, triggeringLabel, pluginCommand, busy, ...target
}: Coordinates & {
    issueId: number; commentId: number; userId: string; triggeringLabel: string; pluginCommand: PluginCommandRun; busy: boolean;
}) {
    const mode = await readIssueDispatchMode(db);
    if (mode === 'legacy') return null;
    if (mode === 'transition') throw new Error('Issue dispatch is paused for cutover');
    if (busy) return 'busy';
    const ledger = issueDispatchLedger(db);
    const observedGeneration = await ledger.readGeneration(githubDispatchIdentity(issueId));
    const receipt = await reserveIssueIngress(ledger, {
        issueId, observedGeneration, source: { kind: 'plugin', commandIntent: `comment:${commentId}` },
        data: { ...target, userId, triggeringLabel, pluginCommand, durableLabels: { add: [triggeringLabel] } },
    });
    return receipt.outcome;
}

export async function tryReservePluginTask(database: Knex, {
    requestedBy, readIssue, authorize, ...target
}: Coordinates & {
    requestedBy: string; readIssue: () => Promise<{ id?: number; state: string }>; authorize: () => Promise<void>;
}): Promise<string | null> {
    const mode = await readIssueDispatchMode(database);
    if (mode === 'legacy') return null;
    if (mode === 'transition') throw new PluginSdkError('unavailable', 'Issue dispatch is paused for cutover');
    const issue = await readIssue();
    if (issue.state !== 'open' || !issue.id) throw new PluginSdkError('unavailable', 'The issue is closed or has no stable ID');
    const ledger = issueDispatchLedger(database);
    const observedGeneration = await ledger.readGeneration(githubDispatchIdentity(issue.id));
    const [triggeringLabel = 'AI'] = await loadPrimaryProcessingLabels();
    const correlationId = generateCorrelationId();
    await authorize();
    const receipt = await reserveIssueIngress(ledger, {
        issueId: issue.id, observedGeneration, source: { kind: 'plugin', commandIntent: `sdk:${correlationId}` },
        data: { ...target, requestedBy, triggeringLabel, correlationId, durableLabels: { add: [triggeringLabel] } },
    });
    if (receipt.outcome === 'busy' || receipt.outcome === 'stale') throw new PluginSdkError('unavailable', 'Another dispatch owns this issue');
    return 'jobId' in receipt ? receipt.jobId : null;
}
