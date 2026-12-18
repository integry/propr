/** A Dot merge must not fall through to a normal push, continuation or remote salvage writes. */
export class DotMergePublicationRefusedError extends Error {
    constructor() { super('Dot merge publication refused: the original PR branch is no longer an eligible exact destination.'); }
}


/** This failure belongs to the owning job, not to the push salvage ladder. */
export class DotMergePublicationStoppedError extends Error {}

/** The remote accepted the merge. A later failure must bypass every salvage rung. */
export class DotMergeAlreadyPublishedError extends DotMergePublicationStoppedError {
    constructor(cause: unknown) { super('Dot merge was published before recording its checkpoint.', { cause }); }
}

/** The pre-send guard could not prove ownership; do not touch the retained worktree. */
export class DotMergeOwnershipUnverifiedError extends DotMergePublicationStoppedError {
    constructor(cause: unknown) { super('Dot merge was not sent because publication ownership could not be verified.', { cause }); }
}
