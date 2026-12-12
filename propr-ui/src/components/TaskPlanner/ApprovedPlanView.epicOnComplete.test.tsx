import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DraftWithPlan } from '../../api/proprApi';

const updateExecutionSettings = vi.fn();
const addToast = vi.fn();
vi.mock('../../api/plannerApi', () => ({
  updateExecutionSettings: (...args: unknown[]) => updateExecutionSettings(...args),
  reviseDraft: vi.fn(), pauseDraft: vi.fn(), resumeDraft: vi.fn(),
}));
vi.mock('../ui/useToast', () => ({ useToast: () => ({ addToast }) }));
vi.mock('./ApprovedPlanHeader', () => ({ ApprovedPlanHeader: () => null }));
vi.mock('./ApprovedPlanFooter', () => ({ PlanFooterStats: () => null }));
// The issue manager renders the execution options; this stand-in shows the policy it receives.
vi.mock('./PlanIssuesManager', () => ({
  default: ({ useEpic, epicOnComplete, onEpicOnCompleteChange }: {
    useEpic?: boolean; epicOnComplete?: string; onEpicOnCompleteChange?: (value: string) => void;
  }) => useEpic ? (
    <select aria-label="When the epic completes" value={epicOnComplete} onChange={event => onEpicOnCompleteChange?.(event.target.value)}>
      <option value="none">none</option><option value="review">review</option><option value="merge">merge</option>
    </select>
  ) : null,
}));

const { ApprovedPlanView } = await import('./ApprovedPlanView');

const draftWith = (contextConfig: Record<string, unknown>) => ({
  draft_id: 'draft-1', repository: 'acme/repo', status: 'executed', plan_json: [], context_config: contextConfig,
}) as unknown as DraftWithPlan;
const renderView = (draft: DraftWithPlan) => render(<MemoryRouter><ApprovedPlanView draft={draft} /></MemoryRouter>);

beforeEach(() => { updateExecutionSettings.mockReset(); addToast.mockReset(); });

describe('ApprovedPlanView epic completion policy', () => {
  it('reads the stored policy when the plan loads (a page reload)', () => {
    renderView(draftWith({ useEpic: true, epicOnComplete: 'merge' }));
    expect(screen.getByRole('combobox', { name: 'When the epic completes' })).toHaveValue('merge');
  });

  it('defaults to none when the plan stores no policy', () => {
    renderView(draftWith({ useEpic: true }));
    expect(screen.getByRole('combobox', { name: 'When the epic completes' })).toHaveValue('none');
  });

  it('saves a change through the execution settings route and keeps what the server returns', async () => {
    updateExecutionSettings.mockResolvedValue({ success: true, useEpic: true, autoMerge: false, epicOnComplete: 'review',
      runUltrafix: false, ultrafixGoal: null, ultrafixMaxCycles: null });
    renderView(draftWith({ useEpic: true }));
    fireEvent.change(screen.getByRole('combobox', { name: 'When the epic completes' }), { target: { value: 'review' } });
    await waitFor(() => expect(updateExecutionSettings).toHaveBeenCalledWith('draft-1', { epicOnComplete: 'review' }));
    expect(screen.getByRole('combobox', { name: 'When the epic completes' })).toHaveValue('review');
  });

  it('restores the previous policy and shows the error when the server refuses it', async () => {
    updateExecutionSettings.mockRejectedValue(new Error('epicOnComplete can only be set on a plan that uses an epic (useEpic: true)'));
    renderView(draftWith({ useEpic: true, epicOnComplete: 'none' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'When the epic completes' }), { target: { value: 'merge' } });
    await waitFor(() => expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error',
      message: expect.stringMatching(/uses an epic/) })));
    expect(screen.getByRole('combobox', { name: 'When the epic completes' })).toHaveValue('none');
  });

  it('shows no control for a plan that does not use an epic', () => {
    renderView(draftWith({ useEpic: false, epicOnComplete: 'review' }));
    expect(screen.queryByRole('combobox', { name: 'When the epic completes' })).not.toBeInTheDocument();
  });
});
