import type { Knex } from 'knex';
import { PluginSdkError } from '@propr/shared';
import { db } from '../db/connection.js';
import { loadPrimaryProcessingLabels } from '../config/configManager.js';
import { readIssueDispatchMode } from '../queue/issueDispatchCutover.js';
import { issueDispatchLedger } from '../queue/issueDispatchLedger.js';
import { githubDispatchIdentity, reserveIssueIngress } from '../services/issueDispatchIngress.js';
import type { PluginCommandRun } from './pluginCommands.js';
import type { IssueJobData } from '../queue/taskQueue.types.js';

type Coordinates = { repoOwner: string; repoName: string; number: number };
type Issue = { id?: number; state: string; labels: string[]; pull_request?: unknown };

class IneligibleCommand extends Error {}

export async function tryReservePluginCommand({
    issueId, commentId, userId, triggeringLabel, pluginCommand, readIssue, primaryLabels, issueBodySnapshot, issueUpdatesSince, ...target
}: Coordinates & Partial<Pick<IssueJobData, 'issueBodySnapshot' | 'issueUpdatesSince'>> & {
    issueId: number; commentId: number; userId: string; triggeringLabel: string; pluginCommand: PluginCommandRun; primaryLabels: string[]; readIssue: () => Promise<Issue>;
}, database = db) {
    const mode = await readIssueDispatchMode(database);
    if (mode === 'legacy') return null;
    if (mode === 'transition') throw new Error('Issue dispatch is paused for cutover');
    const ledger = issueDispatchLedger(database);
    const observedGeneration = await ledger.readGeneration(githubDispatchIdentity(issueId));
    const current = await readIssue();
    const ineligible = current.id !== issueId || current.pull_request || current.state !== 'open'
        || primaryLabels.some(label => ['processing', 'done', 'cancelled'].some(suffix => current.labels.includes(`${label}-${suffix}`)));
    const receipt = await reserveIssueIngress(ledger, {
        issueId, observedGeneration, source: { kind: 'plugin', commandIntent: `comment:${commentId}` },
        // A comment command was delivered by event intake, even if a polling worker later runs its matrix.
        // The body the command's delivery carried is the authorized scope, not one read at dispatch.
        data: { ...target, userId, triggeringLabel, pluginCommand, pollingOnly: false,
            ...(issueBodySnapshot ? { issueBodySnapshot } : {}), ...(issueUpdatesSince !== undefined ? { issueUpdatesSince } : {}), durableRouteLabels: current.labels, durableLabels: { add: [triggeringLabel] } },
        validate: async () => { if (ineligible) throw new IneligibleCommand(); },
    }).catch((error: unknown) => {
        if (error instanceof IneligibleCommand) return { outcome: 'busy' as const };
        throw error;
    });
    return receipt.outcome;
}

export async function tryReservePluginTask(database: Knex, {
    requestedBy, callId, intentId, readIssue, authorize, ...target
}: Coordinates & {
    requestedBy: string; callId: string; intentId: string; readIssue: () => Promise<{ id?: number; state: string; labels: string[] }>; authorize: () => Promise<void>;
}): Promise<string | null> {
    const mode = await readIssueDispatchMode(database);
    if (mode === 'legacy') return null;
    if (mode === 'transition') throw new PluginSdkError('unavailable', 'Issue dispatch is paused for cutover');
    const issue = await readIssue();
    if (!issue.id) throw new PluginSdkError('unavailable', 'The issue has no stable ID');
    const ledger = issueDispatchLedger(database);
    const observedGeneration = await ledger.readGeneration(githubDispatchIdentity(issue.id));
    const [triggeringLabel = 'AI'] = await loadPrimaryProcessingLabels();
    await authorize();
    const receipt = await reserveIssueIngress(ledger, {
        issueId: issue.id, observedGeneration, source: { kind: 'plugin', commandIntent: `sdk:${requestedBy}:${intentId}` },
        data: { ...target, requestedBy, triggeringLabel, correlationId: callId, durableRouteLabels: issue.labels, durableLabels: { add: [triggeringLabel] } },
        validate: async () => { if (issue.state !== 'open') throw new PluginSdkError('unavailable', 'The issue is closed'); },
    });
    if (receipt.outcome === 'busy' || receipt.outcome === 'stale') throw new PluginSdkError('unavailable', 'Another dispatch owns this issue');
    return 'jobId' in receipt ? receipt.jobId : null;
}
