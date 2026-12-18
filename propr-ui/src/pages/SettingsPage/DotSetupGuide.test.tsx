import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { DotSetupGuide } from './DotSetupGuide';
import { DotStatusRefresh } from './DotStatusRefresh';

describe('DotSetupGuide', () => {
  it('distinguishes confirmed requirements, missing setup, and transient activity', () => {
    render(<DotSetupGuide health={{
      agentId: 'dot', status: 'error', dotSetupStatus: 'worker_not_configured',
      dotSetupChecks: { mcpHttps: 'verified', workerRegistration: 'not_configured', workerPolling: 'not_verified' },
    }} />);
    fireEvent.click(screen.getByText('Dot worker setup'));
    const requirements = screen.getByRole('list', { name: 'Setup requirements' });
    const [https, registration] = within(requirements).getAllByRole('listitem');
    expect(within(https).getByText('Verified', { exact: true })).toBeVisible();
    expect(within(registration).getByText('Needs setup')).toBeVisible();
    const activity = screen.getByRole('list', { name: 'Activity' });
    expect(within(activity).getByText('No recent activity')).toBeVisible();
    expect(screen.queryByText('Connected')).not.toBeInTheDocument();
  });

  it('does not ask a registered legacy worker without a covered repository to register again', () => {
    render(<MemoryRouter><DotSetupGuide health={{
      agentId: 'dot', status: 'error', dotSetupStatus: 'repository_not_configured',
      dotSetupChecks: { mcpHttps: 'verified', workerRegistration: 'not_configured', workerPolling: 'not_verified' },
    }} /></MemoryRouter>);
    fireEvent.click(screen.getByText('Dot worker setup'));
    const [, registration, repository] = within(screen.getByRole('list', { name: 'Setup requirements' })).getAllByRole('listitem');
    expect(within(registration).getByText('Verified')).toBeVisible();
    expect(within(repository).getByText(/covered by this worker’s registration/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Repositories' })).toHaveAttribute('href', '/repositories');
    expect(screen.getByText('Repository required')).toBeVisible();
    expect(screen.queryByText(/start the external worker loop/)).not.toBeInTheDocument();
  });

  it('treats a legacy configured response as registration only, not verified polling', () => {
    render(<DotSetupGuide health={{ agentId: 'dot', status: 'ready', dotSetupStatus: 'configured' }} />);
    expect(screen.getByText('Setup unverified')).toBeVisible();
    const [https, registration, polling] = screen.getAllByRole('listitem', { hidden: true });
    expect(within(https).getByText('Unverified')).toBeInTheDocument();
    expect(within(registration).getByText('Verified', { exact: true })).toBeInTheDocument();
    expect(within(polling).getByText('Unverified')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Refresh status' })).not.toBeInTheDocument();
  });
});

describe('DotStatusRefresh', () => {
  it('stays focusable during a request, blocks duplicates, and respects read-only', () => {
    const onRefresh = vi.fn();
    const { rerender } = render(<DotStatusRefresh checking onRefresh={onRefresh} includesPendingWork />);
    const button = screen.getByRole('button', { name: 'Refresh status' });
    button.focus();
    expect(button).toHaveFocus();
    expect(button).not.toBeDisabled();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription(/pending work.*does not start a worker or claim work/i);
    fireEvent.click(button);
    expect(onRefresh).not.toHaveBeenCalled();

    rerender(<DotStatusRefresh checking={false} onRefresh={onRefresh} />);
    expect(button).toHaveFocus();
    expect(button).not.toHaveAttribute('aria-disabled');
    expect(button).toHaveAccessibleDescription(/Updates setup and activity/);
    fireEvent.click(button);
    expect(onRefresh).toHaveBeenCalledOnce();

    rerender(<DotStatusRefresh checking={false} onRefresh={onRefresh} readOnly />);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onRefresh).toHaveBeenCalledOnce();
  });
});
