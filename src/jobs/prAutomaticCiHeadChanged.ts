export class AutomaticCiHeadChanged extends Error {
    constructor() {
        super('This CI batch was superseded by a change to the pull request head.');
    }
}
