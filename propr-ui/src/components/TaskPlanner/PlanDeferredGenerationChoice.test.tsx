import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanPrerequisite } from '../../api/plannerTypes';

const updatePlanDeferredGeneration = vi.fn();
vi.mock('../../api/planPrerequisitesApi', () => ({
  updatePlanPrerequisites: vi.fn(),
  cancelPlanWaitingStart: vi.fn(),
  listPrerequisiteCandidates: vi.fn(),
  updatePlanDeferredGeneration: (...args: unknown[]) => updatePlanDeferredGeneration(...args),
}));

const { PlanPrerequisitesPanel } = await import('./PlanPrerequisitesPanel');

const libraryPlan: PlanPrerequisite = { planId: 'plan-a', name: 'Library plan', repository: 'acme/lib', landedAt: null };
const deferred = (overrides: Record<string, unknown> = {}) => ({ value: 'none' as const, executionSettings: null, progress: null, canChoose: true, ...overrides });

beforeEach(() => { updatePlanDeferredGeneration.mockReset(); });

describe('The choice of what happens when the prerequisites land', () => {
  it('is shown next to the prerequisites as a three-way choice, and saves generate', async () => {
    updatePlanDeferredGeneration.mockResolvedValue({ onPrerequisitesLanded: 'generate', executionSettings: null });
    const onChanged = vi.fn();
    render(<PlanPrerequisitesPanel draftId="plan-d" prerequisites={[libraryPlan]} waitingStart={null} canEdit onChanged={onChanged} deferredGeneration={deferred()} />);
    const group = screen.getByRole('radiogroup', { name: 'When the prerequisites land' });
    expect(within(group).getAllByRole('radio').map(radio => (radio as HTMLInputElement).value)).toEqual(['none', 'generate', 'generate_and_start']);
    expect(within(group).getByRole('radio', { name: 'Wait only' })).toBeChecked();
    fireEvent.click(within(group).getByRole('radio', { name: 'Generate the plan' }));
    await waitFor(() => expect(updatePlanDeferredGeneration).toHaveBeenCalledWith('plan-d', { onPrerequisitesLanded: 'generate' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(within(group).getByRole('radio', { name: 'Generate the plan' })).toBeChecked();
  });

  it('saves generate and start with the model and the chaining setting', async () => {
    updatePlanDeferredGeneration.mockResolvedValue({ onPrerequisitesLanded: 'generate_and_start',
      executionSettings: { models: [{ agent_alias: 'claude', model_name: 'opus' }], useEpic: true, autoMerge: false } });
    render(<PlanPrerequisitesPanel draftId="plan-d" prerequisites={[libraryPlan]} waitingStart={null} canEdit
      deferredGeneration={deferred({ defaultModel: 'claude:opus' })} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Generate and start' }));
    // Nothing is saved before its settings are confirmed.
    expect(updatePlanDeferredGeneration).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Start with model')).toHaveValue('claude:opus');
    expect(screen.getByRole('checkbox', { name: 'Epic' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(updatePlanDeferredGeneration).toHaveBeenCalledWith('plan-d', { onPrerequisitesLanded: 'generate_and_start',
      executionSettings: { models: [{ agent_alias: 'claude', model_name: 'opus' }], useEpic: true, autoMerge: false } }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Update' })).toBeInTheDocument());
  });

  it('shows the server\'s refusal and keeps the saved choice', async () => {
    updatePlanDeferredGeneration.mockRejectedValue(new Error('onPrerequisitesLanded "generate" needs at least one prerequisite plan.'));
    render(<PlanPrerequisitesPanel draftId="plan-d" prerequisites={[libraryPlan]} waitingStart={null} canEdit deferredGeneration={deferred()} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Generate the plan' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/needs at least one prerequisite/);
    expect(screen.getByRole('radio', { name: 'Wait only' })).toBeChecked();
  });

  it('is not offered without prerequisites, and is read-only for a plan that was already generated', () => {
    const { unmount } = render(<PlanPrerequisitesPanel draftId="plan-d" prerequisites={[]} waitingStart={null} canEdit deferredGeneration={deferred()} />);
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    unmount();
    render(<PlanPrerequisitesPanel draftId="plan-d" prerequisites={[libraryPlan]} waitingStart={null} canEdit={false}
      deferredGeneration={deferred({ value: 'generate', canChoose: false, progress: { runId: 'run', step: 'done' } })} />);
    expect(screen.getByRole('radio', { name: 'Generate the plan' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Wait only' })).toBeDisabled();
    expect(screen.getByTestId('plan-deferred-generation-progress')).toHaveTextContent('Generated and ready for review.');
  });
});
