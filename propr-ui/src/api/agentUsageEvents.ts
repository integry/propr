let accountRevision = 0;
let serverScope: string | undefined;
let nextRead = 0;
let newestReply = 0;
const listeners = new Set<() => void>();

export const getAgentUsageAccountRevision = (): number => accountRevision;

export function subscribeAgentUsageAccountChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** A confirmed login can invalidate a view even without a socket. */
export function notifyAgentUsageAccountChanged(): void {
  accountRevision += 1;
  listeners.forEach(listener => listener());
}

export function beginAgentUsageRead() {
  return { revision: accountRevision, id: ++nextRead };
}

/** A watcher or direct read may be the first evidence of an external CLI
 * switch. A response started before a newer scope cannot reset this tag. */
export function observeAgentUsageScope(
  read: ReturnType<typeof beginAgentUsageRead>, scope: string | undefined, signal?: AbortSignal,
): void {
  if (!scope || signal?.aborted || read.revision !== accountRevision || read.id < newestReply) return;
  newestReply = read.id;
  const changed = serverScope !== undefined && scope !== serverScope;
  serverScope = scope;
  if (changed) notifyAgentUsageAccountChanged();
}
