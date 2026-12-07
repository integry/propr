/**
 * Live runner connections held by this process. The transport that accepts a
 * runner registers a close callback here once the connection is
 * authenticated; revoking the runner calls it so the connection ends at once
 * rather than when the runner next reconnects (which revocation also refuses).
 */
export type RunnerConnectionClose = (reason: string) => void | Promise<void>;

const connections = new Map<string, Set<RunnerConnectionClose>>();

/** Register a live connection of `runnerId`; returns the function that unregisters it. */
export function registerRunnerConnection(runnerId: string, close: RunnerConnectionClose): () => void {
    const entries = connections.get(runnerId) ?? new Set<RunnerConnectionClose>();
    entries.add(close);
    connections.set(runnerId, entries);
    return () => {
        const current = connections.get(runnerId);
        if (!current) return;
        current.delete(close);
        if (current.size === 0) connections.delete(runnerId);
    };
}

export function runnerConnectionCount(runnerId: string): number {
    return connections.get(runnerId)?.size ?? 0;
}

/** Close every live connection of `runnerId` held by this process; returns how many were closed. */
export async function closeRunnerConnections(runnerId: string, reason: string): Promise<number> {
    const entries = connections.get(runnerId);
    if (!entries) return 0;
    connections.delete(runnerId);
    const closers = [...entries];
    await Promise.allSettled(closers.map(async close => close(reason)));
    return closers.length;
}
