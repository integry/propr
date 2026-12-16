/** A Dot merge must not fall through to a normal push, continuation or salvage. */
export class DotMergePublicationRefusedError extends Error {
    constructor() { super('Dot merge publication refused: the original PR branch is no longer an eligible exact destination.'); }
}
