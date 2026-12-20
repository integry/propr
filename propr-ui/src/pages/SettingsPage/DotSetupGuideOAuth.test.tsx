import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import type { AgentHealthResult } from '../../api/agentHealthApi';
import { DotSetupGuide } from './DotSetupGuide';

const endpoint = 'https://propr-fixture.example/api/mcp/dot';
const legacyHealth: AgentHealthResult = {
  status: 'ready', agentId: 'dot', dotSetupStatus: 'configured',
  dotSetupChecks: { mcpHttps: 'verified', workerRegistration: 'verified', workerPolling: 'verified' },
};

const oauthOnly: AgentHealthResult = {
  ...legacyHealth,
  dotSetupChecks: { mcpHttps: 'verified', workerRegistration: 'not_configured', workerPolling: 'not_verified' },
};

describe('Dot worker OAuth setup', () => {
  it('separates durable OAuth setup from legacy and recent OAuth activity', () => {
    const { container, rerender } = render(<DotSetupGuide health={{
      ...legacyHealth, dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'authorized', oauthPolling: 'not_seen' },
    }} />);
    const summary = container.querySelector('summary')!;
    expect(within(summary).getByText('Setup unverified')).toBeVisible();
    fireEvent.click(summary);
    const [resource, authorization, repository] = within(screen.getByRole('list', { name: 'Setup requirements' })).getAllByRole('listitem');
    const activity = screen.getByRole('list', { name: 'Activity' });
    expect(within(resource).getByText(endpoint)).toBeVisible();
    expect(within(authorization).getByText('Authorized')).toBeVisible();
    expect(within(repository).getByText('Repository access')).toBeVisible();
    expect(within(repository).getByText('Unverified')).toBeVisible();
    expect(within(activity).getByText('Unverified')).toBeVisible();
    expect(within(activity).queryByText('start propr loop in foreground')).not.toBeInTheDocument();
    expect(container.querySelector('time')).toBeNull();

    rerender(<DotSetupGuide health={{
      ...legacyHealth, dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'authorized', oauthPolling: 'recent' },
    }} />);
    expect(within(summary).getByText('Setup complete')).toBeVisible();
    expect(within(activity).getByText('Recent activity')).toBeVisible();
    expect(within(activity).getByText(/does not confirm a live connection/)).toBeVisible();
    // A recent heartbeat need not include a last work check.
    expect(container.querySelector('time')).toBeNull();
  });

  it('treats an older OAuth response without dedicated polling status as unknown', () => {
    render(<DotSetupGuide health={{
      ...oauthOnly, dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'authorized' },
    }} />);
    expect(screen.getByText('Setup complete')).toBeVisible();
    const [, , activity] = screen.getAllByRole('listitem', { hidden: true });
    expect(within(activity).getByText('Unverified')).toBeInTheDocument();
  });

  it.each(['disabled', 'not_authorized', 'unknown'] as const)(
    'never attributes stale OAuth activity after authorization becomes %s',
    oauthAuthorization => {
      const { container } = render(<DotSetupGuide health={{
        ...legacyHealth, dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization, oauthPolling: 'recent', lastOAuthPollAt: new Date().toISOString() },
      }} />);
      expect(screen.queryByText('Setup complete')).not.toBeInTheDocument();
      expect(screen.queryByText('Recent activity', { exact: true })).not.toBeInTheDocument();
      expect(container.querySelector('time')).toBeNull();
      const [, authorization, activity] = screen.getAllByRole('listitem', { hidden: true });
      if (oauthAuthorization === 'disabled') {
        expect(within(authorization).getByText('Unavailable')).toBeInTheDocument();
        expect(within(authorization).getByText(/Allow Execute/)).toBeInTheDocument();
      }
      expect(within(activity).getByText(oauthAuthorization === 'unknown' ? 'Unverified' : 'Authorization required')).toBeInTheDocument();
    },
  );

  it.each([undefined, 'http://fixture.example/api/mcp/dot', 'https://fixture.example/api/mcp', 'https://fixture.example/api/mcp/dot?hidden=fixture', '//fixture.example/api/mcp/dot', 'https://user:fixture@fixture.example/api/mcp/dot'])(
    'keeps the legacy checklist without an advertised safe worker endpoint (%s)',
    endpointUrl => {
      render(<DotSetupGuide health={{
        ...legacyHealth, dotWorkerSetup: endpointUrl ? { endpointUrl, oauthAuthorization: 'authorized' } : undefined,
      }} />);
      expect(screen.getByText('Worker registration')).toBeInTheDocument();
      expect(screen.getByText('Client polling')).toBeInTheDocument();
      expect(screen.getByText('Setup complete')).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Copy Dot MCP URL', hidden: true })).not.toBeInTheDocument();
      expect(screen.queryByText('Worker activity')).not.toBeInTheDocument();
    },
  );

  it('shows just one last work check, relative on screen and exact in the tooltip and accessible text', () => {
    const lastOAuthPollAt = new Date(Date.now() - 12 * 60_000).toISOString();
    const { container, rerender } = render(<DotSetupGuide health={{
      ...legacyHealth, dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'authorized', oauthPolling: 'not_seen', lastOAuthPollAt },
    }} />);
    const summary = container.querySelector('summary')!;
    const time = within(summary).getByText('Last checked 12m ago');
    expect(time).toHaveAttribute('datetime', lastOAuthPollAt);
    expect(time).toHaveAttribute('title', expect.stringMatching(/^Last checked for work: .+local time/));
    expect(within(summary).getByText(time.getAttribute('title')!)).toHaveClass('sr-only');
    expect(within(summary).getByText('Setup complete')).toBeVisible();
    fireEvent.click(summary);
    const [, , activity] = screen.getAllByRole('listitem');
    expect(within(activity).getByText('No recent activity')).toBeVisible();
    expect(container.querySelectorAll('time')).toHaveLength(1);

    rerender(<DotSetupGuide health={{
      ...oauthOnly, dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'authorized', oauthPolling: 'not_seen', lastOAuthPollAt: null },
    }} />);
    expect(container.querySelector('time')).toBeNull();
    expect(screen.getByText('start propr loop in foreground')).toBeVisible();
  });

  it.each([false, true])('shows missing OAuth repository coverage with readOnly=%s', readOnly => {
    const { container } = render(<MemoryRouter><DotSetupGuide readOnly={readOnly} health={{
      agentId: 'dot', status: 'error', errorCode: 'runtime_unavailable', dotSetupStatus: 'repository_not_configured',
      dotSetupChecks: { mcpHttps: 'verified', workerRegistration: 'not_configured', workerPolling: 'not_verified' },
      dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'authorized', oauthPolling: 'recent', lastOAuthPollAt: new Date().toISOString() },
    }} /></MemoryRouter>);
    const summary = container.querySelector('summary')!;
    expect(within(summary).getByText('Needs repository')).toBeVisible();
    fireEvent.click(summary);
    const setup = screen.getByRole('list', { name: 'Setup requirements' });
    expect(within(setup).getByText('Authorized')).toBeVisible();
    expect(within(setup).getByText('Repository access')).toBeVisible();
    if (readOnly) {
      expect(screen.queryByRole('link', { name: 'Repositories' })).not.toBeInTheDocument();
      expect(screen.getByText('Ask an administrator to enable a monitored repository.')).toBeVisible();
    } else {
      expect(screen.getByRole('link', { name: 'Repositories' })).toHaveAttribute('href', '/repositories');
    }
    expect(screen.getByRole('list', { name: 'Activity' })).toHaveTextContent('Repository required');
    expect(screen.queryByText('start propr loop in foreground')).not.toBeInTheDocument();
    expect(screen.queryByText('Recent activity', { exact: true })).not.toBeInTheDocument();
    expect(container.querySelector('time')).toBeNull();
  });

  it('does not infer repository access from a disabled agent’s checklist', () => {
    render(<DotSetupGuide health={{
      agentId: 'dot', status: 'disabled', dotSetupChecks: oauthOnly.dotSetupChecks,
      dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'authorized', oauthPolling: 'not_seen' },
    }} />);
    fireEvent.click(screen.getByText('Dot worker setup'));
    expect(screen.getByText('Setup unverified')).toBeVisible();
    expect(screen.getByRole('list', { name: 'Setup requirements' })).toHaveTextContent(/Repository access.*Unverified/);
    expect(screen.queryByText('start propr loop in foreground')).not.toBeInTheDocument();
  });

  it('copies just the endpoint and announces success or a manual fallback without losing focus', async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const write = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('fixture'));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write } });
    try {
      render(<DotSetupGuide health={{
        ...legacyHealth, dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'not_authorized' },
      }} />);
      fireEvent.click(screen.getByText('Dot worker setup'));
      const copy = screen.getByRole('button', { name: 'Copy Dot MCP URL' });
      copy.focus();
      fireEvent.click(copy);
      expect(write).toHaveBeenCalledExactlyOnceWith(endpoint);
      expect(await screen.findByText('Dot MCP URL copied.')).toHaveAttribute('role', 'status');
      expect(copy).toHaveFocus();
      fireEvent.click(copy);
      expect(await screen.findByText('Could not copy the URL. Select it to copy it manually.')).toHaveAttribute('role', 'status');
      expect(copy).toHaveFocus();
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });
});
