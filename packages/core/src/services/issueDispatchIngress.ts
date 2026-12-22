import type { Knex } from 'knex';
import { kickIssueDispatchPublication } from '../queue/issueDispatchPublication.js';
import type { IssueJobData } from '../queue/taskQueue.types.js';
import type { issueDispatchLedger } from '../queue/issueDispatchLedger.js';
import { reserveProjectedDispatch, type DispatchOccurrences } from './issueDispatchProjection.js';

type Ledger = ReturnType<typeof issueDispatchLedger>;
type ConnectLabelReceipt = Parameters<Ledger['reserve']>[0]['connectLabelReceipt'];

export type DispatchSource =
    | { kind: 'label'; timelineEvent: string }
    | { kind: 'submission'; submissionId: string; generation: number }
    | { kind: 'retry'; requestId: number }
    | { kind: 'followup'; sourceTask: string; fingerprint: string }
    | { kind: 'plan'; occurrenceId: string }
    | { kind: 'plugin'; commandIntent: string };

export function dispatchSourceKey(source: DispatchSource): string {
    switch (source.kind) {
        case 'label':
            if (!/^[1-9][0-9]*$/.test(source.timelineEvent)) throw new Error('Issue trigger needs a verified timeline event');
            return `github-label:${source.timelineEvent}`;
        case 'submission': return `submission:${source.submissionId}:${source.generation}`;
        case 'followup': return `followup:${source.sourceTask}:${source.fingerprint}`;
        case 'retry': return `retry:${source.requestId}`;
        case 'plan': return `plan:${source.occurrenceId}`;
        case 'plugin': return `plugin:${source.commandIntent}`;
    }
}

/** GitHub's numeric issue ID is shared by polling and webhooks and does
 * not change on repository rename. This avoids aliases acquiring two slots. */
export function githubDispatchIdentity(issueId: number): string {
    if (!Number.isSafeInteger(issueId) || issueId < 1) throw new RangeError('Invalid GitHub issue ID');
    return `github/issue/${issueId}`;
}

export async function reserveIssueIngress(
    ledger: Ledger,
    { issueId, observedGeneration, source, data, occurrence, validate, connectLabelReceipt }: {
        issueId: number; observedGeneration: number; source: DispatchSource;
        data: IssueJobData; occurrence?: Omit<DispatchOccurrences, 'repository' | 'issueNumber'>;
        validate?: (trx: Knex.Transaction) => Promise<void>;
        connectLabelReceipt?: ConnectLabelReceipt;
    },
) {
    if (![data.repoOwner, data.repoName].every(v => /^[A-Za-z0-9_.-]+$/.test(v))
        || !Number.isSafeInteger(data.number) || data.number < 1) throw new Error('Invalid issue dispatch target');
    const repository = `${data.repoOwner}/${data.repoName}`;
    const receipt = await reserveProjectedDispatch(ledger, {
        issue: githubDispatchIdentity(issueId),
        observedGeneration,
        requireDurable: true,
        connectLabelReceipt,
        jobPrefix: `issue-${data.repoOwner.toLowerCase()}-${data.repoName.toLowerCase()}-${data.number}`,
        requestKey: dispatchSourceKey(source),
        parentPayload: { ...data, isChildJob: false },
        intent: source,
    }, { ...occurrence, repository, issueNumber: data.number }, validate);
    if (receipt.outcome === 'accepted' || receipt.outcome === 'replay') kickIssueDispatchPublication(ledger, receipt.identity.dispatch_id);
    return receipt;
}
