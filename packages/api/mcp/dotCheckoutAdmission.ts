import { DotCheckoutStore, type DotCheckoutPin } from '@propr/core';

type ReadPin = () => Promise<DotCheckoutPin | null>;
type Store = Pick<DotCheckoutStore, 'worktree'>;

/** Shared by the authenticated binary export and the model-callable text reads. */
export class DotCheckoutAdmission {
  private readonly active = new Set<string>();

  constructor(private readonly store: Store = new DotCheckoutStore()) {}

  reserve(id: string): (() => void) | undefined {
    if (this.active.size >= 2 || this.active.has(id)) return;
    this.active.add(id);
    return () => { this.active.delete(id); };
  }

  async open({ readPin, signal, expectedBaseSha }: { readPin: ReadPin; signal: AbortSignal; expectedBaseSha?: string }) {
    signal.throwIfAborted();
    const pin = await readPin();
    if (!pin || (expectedBaseSha !== undefined && pin.baseSha !== expectedBaseSha)) throw new Error('Pinned checkout unavailable');
    const worktree = await this.store.worktree(pin, signal);
    if (!worktree) throw new Error('Pinned checkout unavailable');
    const stillAuthorized = async () => {
      signal.throwIfAborted();
      const current = await readPin();
      return !!current && current.id === pin.id && current.repository === pin.repository &&
        current.baseSha === pin.baseSha && current.expiresAt === pin.expiresAt;
    };
    const stillPinned = async () => {
      if (await this.store.worktree(pin, signal) !== worktree) return false;
      // The Git/filesystem validation above can take time. Check authorization
      // last, before any text or archive bytes are returned to the worker.
      const authorized = await stillAuthorized();
      signal.throwIfAborted();
      return authorized;
    };
    return { pin, worktree, stillAuthorized, stillPinned };
  }
}
