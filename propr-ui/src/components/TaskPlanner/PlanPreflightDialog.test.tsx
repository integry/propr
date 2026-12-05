import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PlanPreflightDialog } from './PlanPreflightDialog';
import { usePlanPreflightPrompt } from './usePlanPreflightPrompt';
import { PlanPreflightRefusedError, type PlanPreflightFindings } from '../../api/planIssuesApi';

const preflight: PlanPreflightFindings = {
  errors: [{ code: 'MISSING_ACCEPTANCE_CRITERIA', level: 'error', issueNumber: 12, message: '#12 has no acceptance criteria section the review can parse.' }],
  warnings: [{ code: 'NO_SPEND_CEILING', level: 'warning', issueNumber: null, message: 'No spend ceiling is set on the plan.' }],
};

describe('PlanPreflightDialog', () => {
  it('lists every error and warning and offers Start anyway', () => {
    const onStartAnyway = vi.fn();
    const onClose = vi.fn();
    render(<PlanPreflightDialog preflight={preflight} onClose={onClose} onStartAnyway={onStartAnyway} />);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByTestId('plan-preflight-errors').textContent).toContain('#12 has no acceptance criteria');
    expect(screen.getByTestId('plan-preflight-warnings').textContent).toContain('NO_SPEND_CEILING');
    fireEvent.click(screen.getByRole('button', { name: 'Start anyway' }));
    expect(onStartAnyway).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders nothing without a refused start', () => {
    render(<PlanPreflightDialog preflight={null} onClose={vi.fn()} onStartAnyway={vi.fn()} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('usePlanPreflightPrompt', () => {
  it('opens on a preflight refusal and retries the start acknowledged', async () => {
    const { result } = renderHook(() => usePlanPreflightPrompt());
    const retry = vi.fn(async () => undefined);
    expect(result.current.offer(new Error('other'), retry)).toBe(false);
    act(() => { expect(result.current.offer(new PlanPreflightRefusedError('refused', preflight), retry)).toBe(true); });
    expect(result.current.prompt?.preflight).toEqual(preflight);
    await act(async () => { await result.current.confirm(); });
    expect(retry).toHaveBeenCalledTimes(1);
    expect(result.current.prompt).toBeNull();
  });
});
