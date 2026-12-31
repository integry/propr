/** Only call this classifier on an error from the trusted Git publication boundary. */
export function isWorkflowPublicationDenied(error: unknown): boolean {
    const message = error instanceof Error ? error.message : '';
    return /refusing to allow a GitHub App to create or update workflow [^\r\n]+ without [`'"]?workflows[`'"]? permission/i.test(message);
}

export const WORKFLOW_PUBLICATION_DENIED = 'GitHub refused publication because the GitHub App lacks Workflows permission. Automatic publication stopped; an operator must inspect the failure.';

/** A permanent refusal, not a transient token or transport error. */
export class WorkflowPublicationDeniedError extends Error {
    constructor(cause: unknown) { super(WORKFLOW_PUBLICATION_DENIED, { cause }); }
}
