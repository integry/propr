/** A Dot merge must not fall through to a normal push, continuation or remote salvage writes. */
export class DotMergePublicationRefusedError extends Error {
    constructor() { super('Dot merge publication refused: the original PR branch is no longer an eligible exact destination.'); }
}


/** The remote accepted the merge. A later failure must bypass every salvage rung. */
export class DotMergeAlreadyPublishedError extends Error {
    constructor(cause: unknown) { super('Dot merge was published before recording its checkpoint.', { cause }); }
}
