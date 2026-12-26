import { DASHBOARD_AI_ACTIVITY_AVAILABLE } from '@propr/shared';
import type { FocusEvent, ReactNode } from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CurrentUser } from '../../api/proprTypes';
import { AuthProvider } from '../../contexts/AuthContext';
import * as runtimeMode from '../../config/runtimeMode';

const apiMocks = vi.hoisted(() => ({
  getSettings: vi.fn(), updateSettings: vi.fn(),
  getFollowupKeywords: vi.fn(), updateFollowupKeywords: vi.fn(),
  getFollowupIgnoreKeywords: vi.fn(), updateFollowupIgnoreKeywords: vi.fn(),
  getPrLabel: vi.fn(), updatePrLabel: vi.fn(),
  getPrimaryProcessingLabels: vi.fn(), updatePrimaryProcessingLabels: vi.fn(),
  getAgents: vi.fn(), getInstanceCatalog: vi.fn(),
  getSummarizationSettings: vi.fn(), updateSummarizationSettings: vi.fn(),
  triggerReindexAll: vi.fn(),
}));
vi.mock('../../api/proprApi', () => apiMocks);
vi.mock('../../api/revertApi', () => ({
  getAgentTankSettings: vi.fn(async () => ({ mode: 'disabled', enabled: false, url: '' })),
  getAgentTankStatus: vi.fn(), updateAgentTankSettings: vi.fn(),
}));

import ExperimentalSettingsSection from './ExperimentalSettingsSection';
import SettingsNavigation from './SettingsNavigation';
import { parseLoadedData } from './parseLoadedData';
import { useSettingsState } from './useSettingsState';
import { CommittedConfigWriteError, setAuthenticatedApiReadIdentity } from '../../api/apiClient';

const user = { id: 'account-a', username: 'example', permissions: [] } as unknown as CurrentUser;
const Wrapper = ({ children }: { children: ReactNode }) => <AuthProvider user={user}>{children}</AuthProvider>;

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(runtimeMode, 'isDesktopRuntime').mockReturnValue(false);
  apiMocks.getSettings.mockResolvedValue({ worker_concurrency: 4 });
  for (const read of [apiMocks.getFollowupKeywords, apiMocks.getFollowupIgnoreKeywords, apiMocks.getPrimaryProcessingLabels]) {
    read.mockResolvedValue([]);
  }
  apiMocks.getPrLabel.mockResolvedValue('AI');
  apiMocks.getAgents.mockResolvedValue([]);
  apiMocks.getInstanceCatalog.mockResolvedValue({ agents: [], repositories: [] });
  apiMocks.getSummarizationSettings.mockResolvedValue({ enabled: false, agent_alias: '' });
  apiMocks.updateSettings.mockReset().mockResolvedValue({ success: true });
});
afterEach(() => { setAuthenticatedApiReadIdentity(null); vi.restoreAllMocks(); });

describe('ExperimentalSettingsSection', () => {
  it.runIf(DASHBOARD_AI_ACTIVITY_AVAILABLE)('groups voice briefings and dashboard AI summaries under one opt-in heading', () => {
    const onChange = vi.fn();
    render(<ExperimentalSettingsSection dashboardSummaryEnabled={false} onDashboardSummaryChange={onChange} />, { wrapper: Wrapper });

    // The Experimental category names the page, so the section does not repeat it.
    expect(screen.queryByRole('heading', { name: 'Experimental' })).toBeNull();
    const section = screen.getByRole('region', { name: 'Opt-in features' });
    expect(within(section).getByRole('checkbox', { name: 'Enable voice briefings' })).not.toBeChecked();
    const summary = within(section).getByRole('checkbox', { name: 'Dashboard AI summaries' });
    expect(summary).not.toBeChecked();
    expect(within(section).getByText('Shows a one-line activity summary on the dashboard for everyone. Each update costs one LLM call.')).toBeInTheDocument();

    fireEvent.click(summary);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it.skipIf(DASHBOARD_AI_ACTIVITY_AVAILABLE)('hides the paused summary toggle even with a saved opt-in, without affecting voice', () => {
    const onChange = vi.fn();
    render(<ExperimentalSettingsSection dashboardSummaryEnabled onDashboardSummaryChange={onChange} />, { wrapper: Wrapper });
    expect(screen.queryByRole('checkbox', { name: 'Dashboard AI summaries' })).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Enable voice briefings' })).toBeEnabled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each(['experimental', 'voice', ...(DASHBOARD_AI_ACTIVITY_AVAILABLE ? ['dashboard summary'] : [])])('is found by a settings search for %j', query => {
    render(
      <SettingsNavigation sections={[{
        id: 'experimental',
        category: 'experimental',
        searchText: 'experimental features opt-in voice briefings dashboard AI summary summaries',
        content: <ExperimentalSettingsSection dashboardSummaryEnabled onDashboardSummaryChange={vi.fn()} />,
      }]} />,
      { wrapper: Wrapper },
    );
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search settings' }), { target: { value: query } });
    fireEvent.click(screen.getByRole('button', { name: query === 'dashboard summary' ? /Dashboard AI summaries|Opt-in features/ : /Experimental ›/ }));
    expect(screen.getByRole('checkbox', { name: 'Enable voice briefings' })).toBeVisible();
    const summary = screen.queryByRole('checkbox', { name: 'Dashboard AI summaries' });
    if (DASHBOARD_AI_ACTIVITY_AVAILABLE) expect(summary).toBeChecked();
    else expect(summary).not.toBeInTheDocument();
  });
});

describe('dashboard AI summaries setting', () => {
  it('loads off unless the server reports an explicit opt-in', () => {
    const load = (settings: object) => parseLoadedData([settings, {}, {}, {}, {}, {}, {}, {}]).settings;
    expect(load({})).toMatchObject({ dashboard_summary_enabled: false });
    expect(load({ dashboard_summary_enabled: false })).toMatchObject({ dashboard_summary_enabled: false });
    expect(load({ dashboard_summary_enabled: true })).toMatchObject({ dashboard_summary_enabled: true });
  });

  it('is never written by an unrelated settings save, only by its own toggle', async () => {
    const { result } = renderHook(() => useSettingsState());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.settings.dashboard_summary_enabled).toBe(false);

    act(() => { result.current.handleDefaultAgentChange('codex'); });
    await waitFor(() => expect(apiMocks.updateSettings).toHaveBeenCalledTimes(1));
    expect(apiMocks.updateSettings.mock.calls[0][0]).not.toHaveProperty('dashboard_summary_enabled');

    await act(async () => { await result.current.handleDashboardSummaryChange(true); });
    expect(apiMocks.updateSettings).toHaveBeenLastCalledWith({ dashboard_summary_enabled: true });
    expect(result.current.settings.dashboard_summary_enabled).toBe(true);
  });
});


describe('field-scoped settings autosaves', () => {
  it('only writes an explicit edit, never retired selections from the loaded snapshot', async () => {
    const retired = ['claude:claude-fable-5-2'];
    apiMocks.getSettings.mockResolvedValue({
      default_agent_alias: 'claude',
      ultrafix_escalation_models: retired,
      ultrafix_review_models: retired,
    });
    const { result } = renderHook(() => useSettingsState());
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.handleDefaultAgentChange('codex'));
    await waitFor(() => expect(apiMocks.updateSettings).toHaveBeenCalledExactlyOnceWith({ default_agent_alias: 'codex' }));
    expect(result.current.settings.ultrafix_escalation_models).toEqual(retired);
    expect(result.current.settings.ultrafix_review_models).toEqual(retired);
    act(() => result.current.handleEscalationModelsChange([]));
    await waitFor(() => expect(apiMocks.updateSettings).toHaveBeenLastCalledWith({ ultrafix_escalation_models: [] }));
  });

  it('does not save untouched controls on blur and sends only the edited, normalized field', async () => {
    const { result } = renderHook(() => useSettingsState());
    await waitFor(() => expect(result.current.loading).toBe(false));
    const blur = (name: string) => result.current.triggerSettingsSave({ currentTarget: { name } } as FocusEvent<HTMLInputElement>);
    act(() => blur('worker_concurrency'));
    expect(apiMocks.updateSettings).not.toHaveBeenCalled();
    act(() => {
      result.current.setSettingDraft('worker_concurrency', '3');
      result.current.setSettingDraft('default_max_cost_usd', '12.50');
      blur('worker_concurrency');
    });
    await waitFor(() => expect(apiMocks.updateSettings).toHaveBeenCalledExactlyOnceWith({ worker_concurrency: 3 }));
    act(() => blur('default_max_cost_usd'));
    await waitFor(() => expect(apiMocks.updateSettings).toHaveBeenLastCalledWith({ default_max_cost_usd: 12.5 }));
  });

  it('does not report all changes saved when a separate field was rejected', async () => {
    const { result } = renderHook(() => useSettingsState());
    await waitFor(() => expect(result.current.loading).toBe(false));
    apiMocks.updateSettings.mockRejectedValueOnce(new Error('Unsupported review model'));
    act(() => result.current.handleReviewPanelModelsChange(['claude:obsolete']));
    await waitFor(() => expect(result.current.saveStatus).toBe('error'));
    act(() => result.current.handleDefaultAgentChange('codex'));
    await waitFor(() => expect(apiMocks.updateSettings).toHaveBeenLastCalledWith({ default_agent_alias: 'codex' }));
    await waitFor(() => expect(result.current.saveStatus).toBe('error'));
    expect(result.current.globalError).toBe('Unsupported review model');
    act(() => result.current.handleReviewPanelModelsChange([]));
    await waitFor(() => expect(result.current.saveStatus).toBe('saved'));
  });

  it('does not send a queued edit or uncommitted draft into a new account/instance scope', async () => {
    setAuthenticatedApiReadIdentity('account-a');
    const { result } = renderHook(() => useSettingsState());
    await waitFor(() => expect(result.current.loading).toBe(false));
    let release!: () => void;
    apiMocks.updateSettings.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve({ success: true });
    }));
    act(() => {
      result.current.handleDefaultAgentChange('codex');
      result.current.handleReviewPanelModelsChange(['codex:gpt-6-astra']);
      result.current.setSettingDraft('worker_concurrency', '3');
    });
    await waitFor(() => expect(apiMocks.updateSettings).toHaveBeenCalledExactlyOnceWith({ default_agent_alias: 'codex' }));
    setAuthenticatedApiReadIdentity('account-b');
    await act(async () => {
      release();
      result.current.triggerSettingsSave({ currentTarget: { name: 'worker_concurrency' } } as FocusEvent<HTMLInputElement>);
    });
    expect(apiMocks.updateSettings).toHaveBeenCalledExactlyOnceWith({ default_agent_alias: 'codex' });
  });

  it('keeps the queued reviewer pool in sync with what actually commits after a refresh', async () => {
    let persisted = { default_agent_alias: 'claude', ultrafix_review_models: ['claude:opus'] };
    apiMocks.getSettings.mockImplementation(async () => ({ ...persisted }));
    let commitFirst!: () => void;
    apiMocks.updateSettings.mockImplementationOnce(patch => new Promise((_, reject) => {
      commitFirst = () => {
        persisted = { ...persisted, ...patch };
        reject(new CommittedConfigWriteError(500, { committed: true, error: 'Synthetic committed error' }));
      };
    })).mockImplementation(async patch => { persisted = { ...persisted, ...patch }; return { success: true }; });
    const { result } = renderHook(() => useSettingsState());
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => {
      result.current.handleDefaultAgentChange('codex');
      result.current.handleReviewPanelModelsChange(['codex:astra']);
    });
    await waitFor(() => expect(apiMocks.updateSettings).toHaveBeenCalledExactlyOnceWith({ default_agent_alias: 'codex' }));
    await act(async () => commitFirst());
    await waitFor(() => expect(result.current.saveStatus).toBe('saved'));
    expect(persisted.ultrafix_review_models).toEqual(['codex:astra']);
    expect(result.current.settings.ultrafix_review_models).toEqual(['codex:astra']);
  });

  it('preserves queued edits, repeated selections and a focused draft across a committed-write refresh', async () => {
    apiMocks.getSettings.mockResolvedValueOnce({ default_agent_alias: 'claude', worker_concurrency: 4 });
    const { result } = renderHook(() => useSettingsState());
    await waitFor(() => expect(result.current.loading).toBe(false));
    let rejectWrite!: (error: Error) => void;
    apiMocks.updateSettings.mockImplementationOnce(() => new Promise((_, reject) => { rejectWrite = reject; }));
    let finishRefresh!: () => void;
    apiMocks.getSettings.mockImplementationOnce(() => new Promise(resolve => {
      finishRefresh = () => resolve({ default_agent_alias: 'codex', worker_concurrency: 4, ultrafix_review_models: [] });
    }));
    act(() => result.current.handleDefaultAgentChange('codex'));
    await waitFor(() => expect(apiMocks.updateSettings).toHaveBeenCalledExactlyOnceWith({ default_agent_alias: 'codex' }));
    act(() => {
      result.current.handleReviewPanelModelsChange(['codex:gpt-6-astra']);
      result.current.handleDefaultAgentChange('claude');
      result.current.handleDefaultAgentChange('codex-tg');
      result.current.setSettingDraft('worker_concurrency', '7');
    });
    await act(async () => rejectWrite(Object.assign(new Error('Saved, but notification failed'), { committed: true })));
    await waitFor(() => expect(finishRefresh).toBeTypeOf('function'));
    expect(result.current.loading).toBe(false);
    // The operator can keep editing the mounted field while the refresh is pending.
    act(() => result.current.setSettingDraft('worker_concurrency', '8'));
    await act(async () => finishRefresh());
    await waitFor(() => expect(apiMocks.updateSettings.mock.calls).toEqual([
      [{ default_agent_alias: 'codex' }],
      [{ ultrafix_review_models: ['codex:gpt-6-astra'] }],
      [{ default_agent_alias: 'claude' }],
      [{ default_agent_alias: 'codex-tg' }],
    ]));
    expect(result.current.settings.default_agent_alias).toBe('codex-tg');
    expect(result.current.settings.ultrafix_review_models).toEqual(['codex:gpt-6-astra']);
    expect(result.current.settings.worker_concurrency).toBe('8');
    expect(result.current.saveStatus).not.toBe('saved');
    act(() => result.current.triggerSettingsSave({ currentTarget: { name: 'worker_concurrency' } } as FocusEvent<HTMLInputElement>));
    await waitFor(() => expect(apiMocks.updateSettings).toHaveBeenLastCalledWith({ worker_concurrency: 8 }));
    await waitFor(() => expect(result.current.saveStatus).toBe('saved'));
  });

  it('reports queued edits unapplied and blocks further writes when a committed refresh fails', async () => {
    const { result } = renderHook(() => useSettingsState());
    await waitFor(() => expect(result.current.loading).toBe(false));
    let rejectWrite!: (error: Error) => void;
    apiMocks.updateSettings.mockImplementationOnce(() => new Promise((_, reject) => { rejectWrite = reject; }));
    apiMocks.getSettings.mockRejectedValueOnce(new Error('offline'));
    act(() => result.current.handleDefaultAgentChange('codex'));
    await waitFor(() => expect(apiMocks.updateSettings).toHaveBeenCalledExactlyOnceWith({ default_agent_alias: 'codex' }));
    act(() => {
      result.current.handleReviewPanelModelsChange(['codex:gpt-6-astra']);
      result.current.setSettingDraft('worker_concurrency', '8');
    });
    await act(async () => rejectWrite(Object.assign(new Error('Saved, but notification failed'), { committed: true })));
    await waitFor(() => expect(result.current.globalError).toContain('Pending edits were not applied'));
    expect(result.current.settings.ultrafix_review_models).toEqual(['codex:gpt-6-astra']);
    expect(result.current.settings.worker_concurrency).toBe('8');
    act(() => result.current.triggerSettingsSave({ currentTarget: { name: 'worker_concurrency' } } as FocusEvent<HTMLInputElement>));
    expect(apiMocks.updateSettings).toHaveBeenCalledExactlyOnceWith({ default_agent_alias: 'codex' });
    expect(result.current.saveStatus).toBe('error');
  });

  it('discards an old-scope refresh response without dispatching its queued edits or drafts', async () => {
    setAuthenticatedApiReadIdentity('account-a');
    const { result } = renderHook(() => useSettingsState());
    await waitFor(() => expect(result.current.loading).toBe(false));
    let rejectWrite!: (error: Error) => void;
    apiMocks.updateSettings.mockImplementationOnce(() => new Promise((_, reject) => { rejectWrite = reject; }));
    let finishRefresh!: () => void;
    apiMocks.getSettings.mockImplementationOnce(() => new Promise(resolve => {
      finishRefresh = () => resolve({ default_agent_alias: 'old-account-value' });
    }));
    act(() => result.current.handleDefaultAgentChange('codex'));
    await waitFor(() => expect(apiMocks.updateSettings).toHaveBeenCalledExactlyOnceWith({ default_agent_alias: 'codex' }));
    act(() => {
      result.current.handleReviewPanelModelsChange(['codex:gpt-6-astra']);
      result.current.setSettingDraft('worker_concurrency', '8');
    });
    await act(async () => rejectWrite(Object.assign(new Error('Saved, but notification failed'), { committed: true })));
    await waitFor(() => expect(finishRefresh).toBeTypeOf('function'));
    setAuthenticatedApiReadIdentity('account-b');
    await act(async () => finishRefresh());
    act(() => result.current.triggerSettingsSave({ currentTarget: { name: 'worker_concurrency' } } as FocusEvent<HTMLInputElement>));
    expect(apiMocks.updateSettings).toHaveBeenCalledExactlyOnceWith({ default_agent_alias: 'codex' });
    expect(result.current.settings.default_agent_alias).not.toBe('old-account-value');
  });

  it('serializes quick successive edits without restoring any previous snapshot', async () => {
    const { result } = renderHook(() => useSettingsState());
    await waitFor(() => expect(result.current.loading).toBe(false));
    let release!: () => void;
    apiMocks.updateSettings.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve({ success: true });
    }));
    act(() => {
      result.current.handleDefaultAgentChange('codex');
      result.current.handleReviewPanelModelsChange(['codex:gpt-6-astra']);
      result.current.handleDefaultAgentChange('claude');
    });
    await waitFor(() => expect(apiMocks.updateSettings).toHaveBeenCalledExactlyOnceWith({ default_agent_alias: 'codex' }));
    await act(async () => release());
    await waitFor(() => expect(apiMocks.updateSettings.mock.calls).toEqual([
      [{ default_agent_alias: 'codex' }],
      [{ ultrafix_review_models: ['codex:gpt-6-astra'] }],
      [{ default_agent_alias: 'claude' }],
    ]));
    expect(result.current.settings.default_agent_alias).toBe('claude');
    expect(result.current.settings.ultrafix_review_models).toEqual(['codex:gpt-6-astra']);
  });
});
