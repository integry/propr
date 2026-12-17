import { UnrecoverableError } from 'bullmq';

export async function isUnresolvedPRCommentModel(error: unknown): Promise<boolean> {
    const { ReviewModelResolutionError } = await import('@propr/core');
    return Boolean(ReviewModelResolutionError && error instanceof ReviewModelResolutionError);
}

export async function rejectUnresolvedPRCommentModel(error: unknown, requests: ReadonlyArray<{ id: number; author: string }>): Promise<void> {
    if (await isUnresolvedPRCommentModel(error)) throw new PRCommentModelAdmissionError(requests);
}

/** Terminal unstarted failures bypass execution handling; the queue finalizer publishes one receipt. */
export function rethrowPRCommentModelAdmissionError(error: unknown): void {
    if (error instanceof PRCommentAdmissionError) throw error;
}

export class PRCommentAdmissionError extends UnrecoverableError {
    readonly requests: Array<{ id: number; author: string }>;

    constructor(message: string, requests: ReadonlyArray<{ id: number; author: string }>) {
        super(message);
        this.requests = requests.map(({ id, author }) => ({ id, author }));
    }
}

/** No agent was selected. Retrying the same persisted job cannot repair its model label. */
export class PRCommentModelAdmissionError extends PRCommentAdmissionError {
    constructor(requests: ReadonlyArray<{ id: number; author: string }>) {
        super('The pull request’s model label does not identify a unique enabled agent with that model selected. '
            + 'Remove or replace the stale label, or enable the intended agent and model. Then post the request again.', requests);
    }
}

/** Never launch a second writer while the first one's runtime cannot be determined. */
export class PRCommentUnknownLaunchError extends PRCommentAdmissionError {
    constructor(requests: ReadonlyArray<{ id: number; author: string }>) {
        super('The worker could not verify where an earlier attempt ran after the pull request’s model label became unavailable. '
            + 'Confirm that the earlier agent has stopped and resolve any outstanding follow-up handoff before posting the request again.', requests);
    }
}
