import { RemoteLoginCleanupError } from '@propr/core';
import type { DockerCommandResult } from './agentLoginDockerProcess.js';

import { AgentLoginConflictError } from './agentLoginErrors.js';

type Retry = () => Promise<void>;
type Cleanup = { retry: Retry; pending?: Promise<void> };

/** A failed teardown keeps only the cleanup operation, not a session or transcript.
 * A new start can try once to finish it; simultaneous starts share that attempt. */
export class PendingLoginCleanup {
  private readonly paths = new Map<string, Cleanup>();

  has(keys: string[]): boolean {
    return keys.some(key => this.paths.has(key));
  }

  remember(keys: string[], retry: Retry): void {
    const cleanup = { retry };
    for (const key of keys) this.paths.set(key, cleanup);
  }

  async remove(keys: string[], operation: Retry): Promise<void> {
    try { await operation(); }
    catch (error) { this.remember(keys, error instanceof RemoteLoginCleanupError ? error.retry : operation); }
  }

  async recheck(keys: string[]): Promise<void> {
    for (const key of keys) {
      const cleanup = this.paths.get(key);
      if (!cleanup) continue;
      cleanup.pending ??= Promise.resolve().then(cleanup.retry).then(() => {
        for (const [path, owner] of this.paths) if (owner === cleanup) this.paths.delete(path);
      }).catch(error => {
        if (error instanceof RemoteLoginCleanupError) cleanup.retry = error.retry;
        throw new AgentLoginConflictError();
      }).finally(() => { cleanup.pending = undefined; });
      await cleanup.pending;
    }
  }
}

export function dockerRemoval(run: (args: string[]) => Promise<DockerCommandResult>, name: string): Retry {
  return async () => {
    try { await run(['rm', '-f', name]); }
    catch (error) {
      if (!/no such container/i.test((error as Error).message)) throw error;
    }
  };
}
