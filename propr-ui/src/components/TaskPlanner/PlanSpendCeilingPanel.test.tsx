import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi, beforeEach } from 'vitest';

const updateExecutionSettings = vi.fn();
vi.mock('../../api/plannerApi', () => ({ updateExecutionSettings: (...args: unknown[]) => updateExecutionSettings(...args) }));

import { PlanSpendCeilingPanel } from './PlanSpendCeilingPanel';
import { ApprovedPlanHeader } from './ApprovedPlanHeader';
import type { PlanSpendCeiling } from '../../api/plannerTypes';

const ceiling: PlanSpendCeiling = { ceilingUsd: 20, source: 'plan', spentUsd: 20.5, remainingUsd: 0, reached: true };

describe('PlanSpendCeilingPanel', () => {
  beforeEach(() => updateExecutionSettings.mockReset());

  it('shows why a spend-ceiling pause happened, with both amounts and how to resume', () => {
    render(<PlanSpendCeilingPanel draftId="d1" ceiling={ceiling}
      pause={{ paused: true, reason: 'spend_ceiling', details: { spentUsd: 20.5, ceilingUsd: 20, source: 'plan' } }} />);
    const notice = screen.getByTestId('plan-spend-ceiling-paused');
    expect(notice.textContent).toContain('Plan paused: spend ceiling reached.');
    expect(notice.textContent).toContain('$20.50');
    expect(notice.textContent).toContain('$20.00');
    expect(notice.textContent).toContain('Running tasks and open pull requests continue');
    expect(notice.textContent).toContain('Raise or clear the ceiling, then resume');
    expect(screen.getByTestId('plan-spend-ceiling-status').textContent).toBe('Reached: $20.50 spent of $20.00');
  });

  it('shows no spend-ceiling notice for a manual pause', () => {
    render(<PlanSpendCeilingPanel draftId="d1" ceiling={null} pause={{ paused: true, reason: null, details: null }} />);
    expect(screen.queryByTestId('plan-spend-ceiling-paused')).toBeNull();
    expect(screen.getByTestId('plan-spend-ceiling-status').textContent).toBe('No spend ceiling');
  });

  it('saves a raised ceiling and clears it with an empty value', async () => {
    updateExecutionSettings.mockResolvedValue({ success: true });
    const onSaved = vi.fn();
    render(<PlanSpendCeilingPanel draftId="d1" ceiling={ceiling} pause={null} onSaved={onSaved} />);
    const input = screen.getByLabelText('Spend ceiling (USD)') as HTMLInputElement;
    expect(input.value).toBe('20');
    fireEvent.change(input, { target: { value: '35' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(updateExecutionSettings).toHaveBeenCalledWith('d1', { maxPlanCostUsd: 35 });
    // Let the first save settle (input re-enabled, value reset from the ceiling prop) before editing
    // again, so the post-save reset cannot overwrite the cleared value.
    await waitFor(() => {
      expect(input.disabled).toBe(false);
      expect(input.value).toBe('20');
      expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    });
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(2));
    expect(updateExecutionSettings).toHaveBeenLastCalledWith('d1', { maxPlanCostUsd: null });
  });

  it('names the instance default when the plan has no ceiling of its own', () => {
    render(<PlanSpendCeilingPanel draftId="d1" ceiling={{ ceilingUsd: 50, source: 'instance_default', spentUsd: 12, remainingUsd: 38, reached: false }} pause={null} />);
    expect(screen.getByTestId('plan-spend-ceiling-status').textContent).toBe('$38.00 left of $50.00 (instance default)');
    expect((screen.getByLabelText('Spend ceiling (USD)') as HTMLInputElement).placeholder).toBe('Default $50.00');
  });
});

describe('ApprovedPlanHeader pause badge', () => {
  const props = { planName: 'Plan', draftStatus: 'executed', isPaused: true, repository: 'acme/repo', baseBranch: 'main', isPauseLoading: false,
    isRevising: false, isDeleting: false, repoUrl: null, onPauseResume: vi.fn(), onRevise: vi.fn(), onDelete: vi.fn() };

  it('distinguishes a spend-ceiling pause from a manual pause', () => {
    const { unmount } = render(<MemoryRouter><ApprovedPlanHeader {...props} pauseReason="spend_ceiling" /></MemoryRouter>);
    expect(screen.getByTestId('plan-paused-badge').textContent).toBe('Paused: spend ceiling');
    unmount();
    render(<MemoryRouter><ApprovedPlanHeader {...props} pauseReason={null} /></MemoryRouter>);
    expect(screen.getByTestId('plan-paused-badge').textContent).toBe('Paused');
    expect(screen.getByTestId('plan-paused-badge').getAttribute('title')).toBe('Paused manually');
  });
});
