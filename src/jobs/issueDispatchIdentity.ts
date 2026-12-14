import type { IssueJobData } from '@propr/core';

/** Matches the durable ledger's child identity, including route boundaries. */
export function durableIssueChildKey(data: Pick<IssueJobData, 'agentAlias' | 'modelName' | 'baseBranch'>): string {
    return JSON.stringify([data.agentAlias, data.modelName, data.baseBranch]);
}
