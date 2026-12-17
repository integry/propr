import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DotSetupGuide } from './DotSetupGuide';

describe('DotSetupGuide', () => {
  it('distinguishes confirmed, missing, and not-yet-seen evidence without claiming a connection', () => {
    const onRecheck = vi.fn();
    render(<DotSetupGuide health={{
      agentId: 'dot', status: 'error', dotSetupStatus: 'worker_not_configured',
      dotSetupChecks: { mcpHttps: 'verified', workerRegistration: 'not_configured', workerPolling: 'not_verified' },
    }} onRecheck={onRecheck} />);
    expect(screen.getByText(/1 of 3 verified. Next: register a worker/)).toBeInTheDocument();
    const [https, registration, polling] = screen.getAllByRole('listitem', { hidden: true });
    expect(within(https).getByText('Verified', { exact: true })).toBeInTheDocument();
    expect(within(registration).getByText('Needs setup')).toBeInTheDocument();
    expect(within(polling).getByText('Not seen yet')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check again', hidden: true }));
    expect(onRecheck).toHaveBeenCalledOnce();
  });

  it('keeps recheck available to focus while checking but blocks duplicate activation', () => {
    const onRecheck = vi.fn();
    const { rerender } = render(<DotSetupGuide health={{ status: 'checking' }} onRecheck={onRecheck} />);
    const check = screen.getByRole('button', { name: 'Check again', hidden: true });
    expect(check).not.toBeDisabled();
    expect(check).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(check);
    expect(onRecheck).not.toHaveBeenCalled();

    rerender(<DotSetupGuide health={{ agentId: 'dot', status: 'ready' }} onRecheck={onRecheck} />);
    expect(check).not.toHaveAttribute('aria-disabled');
    fireEvent.click(check);
    expect(onRecheck).toHaveBeenCalledOnce();

    rerender(<DotSetupGuide onRecheck={onRecheck} readOnly />);
    expect(check).toBeDisabled();
    fireEvent.click(check);
    expect(onRecheck).toHaveBeenCalledOnce();
  });

  it('treats a legacy configured response as registration only, not verified polling', () => {
    render(<DotSetupGuide health={{ agentId: 'dot', status: 'ready', dotSetupStatus: 'configured' }} />);
    expect(screen.getByText(/1 of 3 verified. Some steps could not be verified/)).toBeInTheDocument();
    const [https, registration, polling] = screen.getAllByRole('listitem', { hidden: true });
    expect(within(https).getByText('Could not verify')).toBeInTheDocument();
    expect(within(registration).getByText('Verified', { exact: true })).toBeInTheDocument();
    expect(within(polling).getByText('Could not verify')).toBeInTheDocument();
    expect(screen.queryByText('Check again')).not.toBeInTheDocument();
  });
});
