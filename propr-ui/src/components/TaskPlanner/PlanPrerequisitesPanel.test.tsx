import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DraftWithPlan, PlanPrerequisite, PlanWaitingStart } from '../../api/plannerTypes';

const updatePlanPrerequisites = vi.fn();
const cancelPlanWaitingStart = vi.fn();
const listPrerequisiteCandidates = vi.fn();
vi.mock('../../api/planPrerequisitesApi', () => ({
  updatePlanPrerequisites: (...args: unknown[]) => updatePlanPrerequisites(...args),
  cancelPlanWaitingStart: (...args: unknown[]) => cancelPlanWaitingStart(...args),
  listPrerequisiteCandidates: (...args: unknown[]) => listPrerequisiteCandidates(...args),
  updatePlanDeferredGeneration: vi.fn(),
}));
vi.mock('../../api/plannerApi', () => ({ updateExecutionSettings: vi.fn(), reviseDraft: vi.fn(), pauseDraft: vi.fn(), resumeDraft: vi.fn() }));
vi.mock('../ui/useToast', () => ({ useToast: () => ({ addToast: vi.fn() }) }));
vi.mock('./ApprovedPlanHeader', () => ({ ApprovedPlanHeader: () => null }));
vi.mock('./ApprovedPlanFooter', () => ({ PlanFooterStats: () => null }));
vi.mock('./PlanIssuesManager', () => ({ default: () => <div data-testid="issues-manager" /> }));

const { PlanPrerequisitesPanel } = await import('./PlanPrerequisitesPanel');
const { ApprovedPlanView } = await import('./ApprovedPlanView');

const libraryPlan: PlanPrerequisite = { planId: 'plan-a', name: 'Library plan', repository: 'acme/lib', landedAt: null };
const schemaPlan: PlanPrerequisite = { planId: 'plan-c', name: 'Schema plan', repository: 'acme/app', landedAt: '2026-12-06T12:00:00.000Z' };
const waiting: PlanWaitingStart = { waiting: true, source: 'mcp', requestedAt: '2026-12-06T10:00:00.000Z', requestedBy: 'octo', waitingFor: [libraryPlan], issues: [10, 20] };

beforeEach(() => {
  updatePlanPrerequisites.mockReset(); cancelPlanWaitingStart.mockReset(); listPrerequisiteCandidates.mockReset();
});

describe('Plan prerequisites in the plan view', () => {
  it('shows each prerequisite with landed / not landed, and the waiting state in place of the running state', () => {
    const draft = { draft_id: 'plan-b', repository: 'acme/app', status: 'executed', plan_json: [], context_config: {},
      dependsOnPlans: [libraryPlan, schemaPlan], waitingStart: waiting } as unknown as DraftWithPlan;
    render(<MemoryRouter><ApprovedPlanView draft={draft} /></MemoryRouter>);
    const rows = screen.getAllByTestId('plan-prerequisite');
    expect(within(rows[0]).getByText('Library plan')).toBeInTheDocument();
    expect(within(rows[0]).getByText('acme/lib')).toBeInTheDocument();
    expect(within(rows[0]).getByText('Not landed')).toBeInTheDocument();
    expect(within(rows[1]).getByText('Landed')).toBeInTheDocument();
    const notice = screen.getByTestId('plan-waiting-start');
    expect(notice).toHaveTextContent('Waiting for: Library plan (acme/lib)');
    expect(within(notice).getByRole('button', { name: 'Cancel start' })).toBeEnabled();
  });

  it('cancels the waiting start', async () => {
    cancelPlanWaitingStart.mockResolvedValue({ cancelled: true, waitingStart: null });
    const onChanged = vi.fn();
    render(<PlanPrerequisitesPanel draftId="plan-b" prerequisites={[libraryPlan]} waitingStart={waiting} canEdit onChanged={onChanged} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel start' }));
    await waitFor(() => expect(cancelPlanWaitingStart).toHaveBeenCalledWith('plan-b'));
    await waitFor(() => expect(screen.queryByTestId('plan-waiting-start')).not.toBeInTheDocument());
    expect(onChanged).toHaveBeenCalled();
  });

  it('adds one of the user\'s plans and removes a prerequisite', async () => {
    listPrerequisiteCandidates.mockResolvedValue([
      { draft_id: 'plan-b', repository: 'acme/app', name: 'This plan', initial_prompt: '', status: 'executed', updated_at: '', created_at: '' },
      { draft_id: 'plan-c', repository: 'acme/app', name: 'Schema plan', initial_prompt: '', status: 'executed', updated_at: '', created_at: '' },
    ]);
    updatePlanPrerequisites.mockResolvedValueOnce([libraryPlan, schemaPlan]).mockResolvedValueOnce([schemaPlan]);
    render(<PlanPrerequisitesPanel draftId="plan-b" prerequisites={[libraryPlan]} waitingStart={null} canEdit />);
    fireEvent.click(screen.getByRole('button', { name: 'Add prerequisite' }));
    const select = await screen.findByRole('combobox', { name: 'Wait for' });
    await waitFor(() => expect(within(select).getByRole('option', { name: 'Schema plan (acme/app)' })).toBeInTheDocument());
    // The plan itself is never offered.
    expect(within(select).queryByRole('option', { name: /This plan/ })).not.toBeInTheDocument();
    fireEvent.change(select, { target: { value: 'plan-c' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(updatePlanPrerequisites).toHaveBeenCalledWith('plan-b', ['plan-a', 'plan-c']));
    await waitFor(() => expect(screen.getAllByTestId('plan-prerequisite')).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Library plan' }));
    await waitFor(() => expect(updatePlanPrerequisites).toHaveBeenLastCalledWith('plan-b', ['plan-c']));
    await waitFor(() => expect(screen.getAllByTestId('plan-prerequisite')).toHaveLength(1));
  });

  it('shows the server\'s refusal of a cycle', async () => {
    listPrerequisiteCandidates.mockResolvedValue([{ draft_id: 'plan-c', repository: 'acme/app', name: 'Schema plan', initial_prompt: '', status: 'executed', updated_at: '', created_at: '' }]);
    updatePlanPrerequisites.mockRejectedValue(new Error('These prerequisites would create a cycle: plan-b → plan-c → plan-b.'));
    render(<PlanPrerequisitesPanel draftId="plan-b" prerequisites={[]} waitingStart={null} canEdit />);
    fireEvent.click(screen.getByRole('button', { name: 'Add prerequisite' }));
    const select = await screen.findByRole('combobox', { name: 'Wait for' });
    await waitFor(() => expect(within(select).getByRole('option', { name: 'Schema plan (acme/app)' })).toBeInTheDocument());
    fireEvent.change(select, { target: { value: 'plan-c' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/cycle/);
  });

  it('offers no changes once the plan has started', () => {
    render(<PlanPrerequisitesPanel draftId="plan-b" prerequisites={[schemaPlan]} waitingStart={null} canEdit={false} />);
    expect(screen.getByText('Landed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove|Add prerequisite/ })).not.toBeInTheDocument();
  });
});
