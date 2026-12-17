type AgentRefreshMode = 'inspect' | 'prepare' | 'runtime';

/** Serialize registry refreshes without coalescing a full reload into a runtime-only update. */
export class AgentRegistryRefreshQueue {
    private pending?: { mode: AgentRefreshMode; promise: Promise<void> };

    constructor(private readonly refresh: (mode: AgentRefreshMode) => Promise<void>) {}

    request(mode: AgentRefreshMode, afterConfigWrite = false): Promise<void> {
        if (this.pending) {
            const next = () => this.request(mode);
            // An in-flight read may predate the commit. A narrow refresh also
            // cannot satisfy a full request (or vice versa).
            if (afterConfigWrite || (mode === 'runtime') !== (this.pending.mode === 'runtime')) {
                return this.pending.promise.then(next, next);
            }
            if (mode === 'prepare' && this.pending.mode !== 'prepare') return this.pending.promise.then(next);
            return this.pending.promise;
        }
        const promise = this.refresh(mode).finally(() => { this.pending = undefined; });
        this.pending = { mode, promise };
        return promise;
    }
}
