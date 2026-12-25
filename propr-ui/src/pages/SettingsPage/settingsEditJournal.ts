import type { Settings } from './types';

type DraftValue = string | number | boolean;
type DisplayValue = Settings[keyof Settings];
type EditState = 'draft' | 'queued' | 'settled' | 'failed';

export interface SettingsEdit<T = DisplayValue> {
  readonly revision: number;
  readonly name: string;
  readonly value: T;
  readonly scope: number;
  state: EditState;
}

interface RefreshBoundary {
  revision: number;
  outstanding: ReadonlySet<number>;
}

/** A bounded journal of the latest explicit intent per field, in its UI representation. */
export class SettingsEditJournal {
  private revision = 0;
  private latest = new Map<string, SettingsEdit>();

  register<T extends DisplayValue>(name: string, value: T, scope: number, state: 'draft' | 'queued'): SettingsEdit<T> {
    const edit = { revision: ++this.revision, name, value, scope, state };
    this.latest.set(name, edit);
    return edit;
  }

  takeDraft(name: string, scope: number): SettingsEdit<DraftValue> | undefined {
    const edit = this.latest.get(name);
    if (!edit || edit.scope !== scope || edit.state !== 'draft') return;
    if (typeof edit.value !== 'string' && typeof edit.value !== 'number' && typeof edit.value !== 'boolean') return;
    edit.state = 'queued';
    return edit as SettingsEdit<DraftValue>;
  }

  /** A completion changes only its own intent, never a later edit to the same field. */
  finish(edit: SettingsEdit, state: 'settled' | 'failed'): void {
    edit.state = state;
  }

  refreshBoundary(scope: number): RefreshBoundary {
    return {
      revision: this.revision,
      outstanding: new Set([...this.latest.values()].filter(edit => edit.scope === scope && (edit.state === 'queued' || edit.state === 'draft')).map(edit => edit.revision)),
    };
  }

  /** Apply edits that are still pending, or that settled while this read was in flight. */
  restore(settings: Settings, scope: number, boundary: RefreshBoundary): Settings {
    const next = { ...settings };
    for (const edit of this.latest.values()) {
      if (edit.scope !== scope || edit.state === 'failed') continue;
      if (edit.state === 'queued' || edit.state === 'draft' || edit.revision > boundary.revision || boundary.outstanding.has(edit.revision)) {
        Object.assign(next, { [edit.name]: edit.value });
      }
    }
    return next;
  }

  pendingState(scope: number): 'queued' | 'draft' | undefined {
    const edits = [...this.latest.values()].filter(edit => edit.scope === scope);
    if (edits.some(edit => edit.state === 'queued')) return 'queued';
    if (edits.some(edit => edit.state === 'draft')) return 'draft';
  }
}
