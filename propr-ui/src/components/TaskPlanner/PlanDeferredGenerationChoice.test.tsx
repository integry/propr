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

const agents = [{ alias: 'claude', enabled: true, supportedModels: ['claude-opus-5-5', 'claude-sonnet-5-5'], defaultModel: 'claude-opus-5-5' }];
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
      executionSettings: { models: [{ agent_alias: 'claude', model_name: 'claude-sonnet-5-5' }], useEpic: true, autoMerge: false } });
    render(<PlanPrerequisitesPanel draftId="plan-d" prerequisites={[libraryPlan]} waitingStart={null} canEdit
      deferredGeneration={deferred({ defaultModel: 'claude:claude-opus-5-5', agents })} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Generate and start' }));
    // Nothing is saved before its settings are confirmed.
    expect(updatePlanDeferredGeneration).not.toHaveBeenCalled();
    const select = screen.getByLabelText('Start with model');
    // The models are offered by their display names; the raw identifiers are only the selection values.
    expect(within(select).getAllByRole('option').map(option => option.textContent)).toEqual(['Claude Opus 5.5', 'Claude Sonnet 5.5']);
    expect(within(select).getByRole('option', { name: 'Claude Opus 5.5' })).toHaveProperty('selected', true);
    fireEvent.change(select, { target: { value: 'claude:claude-sonnet-5-5' } });
    expect(screen.getByRole('checkbox', { name: 'Epic' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(updatePlanDeferredGeneration).toHaveBeenCalledWith('plan-d', { onPrerequisitesLanded: 'generate_and_start',
      executionSettings: { models: [{ agent_alias: 'claude', model_name: 'claude-sonnet-5-5' }], useEpic: true, autoMerge: false } }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Update' })).toBeInTheDocument());
  });

  it('shows a stored model by its display name, never its raw identifier', () => {
    render(<PlanPrerequisitesPanel draftId="plan-d" prerequisites={[libraryPlan]} waitingStart={null} canEdit
      deferredGeneration={deferred({ value: 'generate_and_start', agents: [],
        executionSettings: { models: [{ agent_alias: 'claude', model_name: 'claude-opus-5-5' }], useEpic: true } })} />);
    const select = screen.getByLabelText('Start with model');
    expect(within(select).getByRole('option', { name: 'Claude Opus 5.5' })).toHaveProperty('selected', true);
    expect(screen.getByTestId('plan-deferred-generation')).not.toHaveTextContent(/claude:|claude-opus-5-5/);
  });

  it('reads a start that has not run as requested, a ran start as started, and a refused start as stopped', () => {
    const settings = { models: [{ agent_alias: 'claude', model_name: 'claude-opus-5-5' }], useEpic: true };
    const show = (progress: Record<string, unknown>) => render(<PlanPrerequisitesPanel draftId="plan-d" prerequisites={[libraryPlan]} waitingStart={null} canEdit={false}
      deferredGeneration={deferred({ value: 'generate_and_start', canChoose: false, executionSettings: settings, progress: { runId: 'run', ...progress } })} />);
    const requested = show({ step: 'start_requested' });
    expect(screen.getByTestId('plan-deferred-generation-progress')).toHaveTextContent('Start requested; it has not run yet.');
    expect(screen.getByTestId('plan-deferred-generation-progress')).not.toHaveTextContent('started');
    requested.unmount();
    const ran = show({ step: 'done' });
    expect(screen.getByTestId('plan-deferred-generation-progress')).toHaveTextContent('Generated, published and started.');
    ran.unmount();
    show({ step: 'stopped', failedStep: 'start', reason: 'The plan start preflight found 1 error.' });
    expect(screen.getByTestId('plan-deferred-generation-progress')).toHaveTextContent('Stopped. The start step failed: The plan start preflight found 1 error.');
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
