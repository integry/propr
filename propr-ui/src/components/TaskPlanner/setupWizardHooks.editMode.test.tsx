import { useState } from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useFileHandling, useBranchesLoader, useRepoInfoLoader, useDraftSettingsPersistence, type PlannerConfig } from './setupWizardHooks';
import { getRepoBranches, updateDraft, uploadAttachment, type PlannerDraft } from '../../api/proprApi';
import { resizeImage } from './imageUtils';
import { baseConfig, createDeferred, makeDraft } from './setupWizardHooks.testUtils';

vi.mock('../../api/proprApi', () => ({ uploadAttachment: vi.fn(), removeAttachment: vi.fn(), abortGeneration: vi.fn(), getInstanceCatalog: vi.fn(), getRepoBranches: vi.fn(), createDraft: vi.fn(), updateDraft: vi.fn(), generatePlan: vi.fn() }));
vi.mock('../../api/repoIndexingApi', () => ({ getRepositoriesIndexingStatus: vi.fn() }));
vi.mock('../../api/userRepoPreferencesApi', () => ({ getUserRepoPreferences: vi.fn() }));
vi.mock('../../hooks/usePlannerSettings', () => ({ savePlannerSettings: vi.fn() }));
vi.mock('./imageUtils', () => ({ resizeImage: vi.fn() }));

const mockGetRepoBranches = vi.mocked(getRepoBranches);
const mockUpdateDraft = vi.mocked(updateDraft);

describe('setupWizardHooks existing draft branch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps an existing draft baseBranch when the repository catalog resolves after mount in edit mode', async () => {
    vi.useFakeTimers();
    try {
      const draft = makeDraft({ context_config: { baseBranch: 'main' } });
      const { result, rerender } = renderHook(({ catalogRepo, catalogBaseBranch }) => {
        const [config, setConfig] = useState<PlannerConfig>(baseConfig);
        useBranchesLoader(catalogRepo, catalogBaseBranch, setConfig, false);
        useRepoInfoLoader(false, draft, setConfig);
        useDraftSettingsPersistence(draft.draft_id, config, draft);
        return config;
      }, { initialProps: { catalogRepo: '', catalogBaseBranch: '' } });
      await vi.advanceTimersByTimeAsync(0);
      expect(result.current.baseBranch).toBe('main');

      rerender({ catalogRepo: 'integry/other', catalogBaseBranch: 'develop' });
      await vi.advanceTimersByTimeAsync(1_100);

      expect(result.current.baseBranch).toBe('main');
      expect(mockGetRepoBranches).not.toHaveBeenCalled();
      expect(mockUpdateDraft).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('files prepared across the first autosave', () => {
  it.each([true, false])('only uploads to the original composer (same history entry: %s)', async (sameEntry) => {
    window.history.replaceState({ key: 'compose', idx: 0 }, '', '/studio/new');
    const pending = createDeferred<File>();
    vi.mocked(resizeImage).mockReturnValueOnce(pending.promise);
    vi.mocked(uploadAttachment).mockReset().mockResolvedValue({ id: 'image', originalName: 'mock.png', tokenEstimate: 1 });
    const file = new File(['mock'], 'mock.png', { type: 'image/png' });
    const { result, rerender } = renderHook(({ draft }: { draft?: PlannerDraft }) =>
      useFileHandling(!draft, draft, vi.fn(), vi.fn()), { initialProps: {} });
    let upload!: Promise<void>;
    act(() => { upload = result.current.handleUpload(file); });
    window.history.replaceState(sameEntry ? window.history.state : { key: 'other', idx: 1 }, '', '/studio/draft-1');
    rerender({ draft: makeDraft() });
    await act(async () => { pending.resolve(file); await upload; });
    if (sameEntry) expect(uploadAttachment).toHaveBeenCalledWith('draft-1', file);
    else expect(uploadAttachment).not.toHaveBeenCalled();
    window.history.replaceState(null, '', '/');
  });
});
