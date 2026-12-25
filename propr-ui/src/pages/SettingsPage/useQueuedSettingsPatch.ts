import { useCallback, useRef } from 'react';
import { updateSettings } from '../../api/proprApi';
import { getAuthenticatedApiReadScopeGeneration, isCommittedConfigWriteError } from '../../api/apiClient';
import type { SettingsEdit, SettingsEditJournal } from './settingsEditJournal';

export type FailedSettings = Map<string, { message: string; scope: number }>;

interface SaveCallbacks {
  journal: SettingsEditJournal;
  failures: FailedSettings;
  beginSave: () => boolean;
  completeSave: (warnings?: string[]) => void;
  failSave: (error: unknown, fallback: string) => void;
  reconcileSaveFailure: (error: unknown) => Promise<unknown>;
}

/** Serialize explicit patches and fence delayed writes to the original connection. */
export function useQueuedSettingsPatch({ journal, failures, beginSave, completeSave, failSave, reconcileSaveFailure }: SaveCallbacks) {
  const queue = useRef<Promise<void>>(Promise.resolve());
  return useCallback((patch: Record<string, unknown>, edit: SettingsEdit) => {
    if (!Object.keys(patch).length) {
      journal.finish(edit, 'settled');
      return Promise.resolve();
    }
    const scope = edit.scope;
    const scopeIsCurrent = () => scope === getAuthenticatedApiReadScopeGeneration();
    const save = async () => {
      if (!scopeIsCurrent() || !beginSave()) {
        journal.finish(edit, 'failed');
        return;
      }
      try {
        const result = await updateSettings(patch);
        journal.finish(edit, 'settled');
        if (scopeIsCurrent()) {
          for (const name of Object.keys(patch)) failures.delete(name);
          completeSave(result.warnings);
        }
      } catch (err) {
        const committed = isCommittedConfigWriteError(err);
        // A committed write is not replayed over the authoritative refresh.
        journal.finish(edit, committed ? 'settled' : 'failed');
        if (!scopeIsCurrent()) return;
        const reconciledError = await reconcileSaveFailure(err);
        if (!scopeIsCurrent()) return;
        if (!committed) {
          const message = (reconciledError as Error).message || 'Failed to save settings';
          for (const name of Object.keys(patch)) failures.set(name, { message, scope });
        }
        failSave(reconciledError, 'Failed to save settings');
      }
    };
    const pending = queue.current.then(save);
    queue.current = pending;
    return pending;
  }, [journal, failures, beginSave, completeSave, failSave, reconcileSaveFailure]);
}
