import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AgentHealthResult } from '../../api/agentHealthApi';
import { DotSetupGuide } from './DotSetupGuide';

const endpoint = 'https://propr-fixture.example/api/mcp/dot';
const legacyHealth: AgentHealthResult = {
  status: 'ready', agentId: 'dot', dotSetupStatus: 'configured',
  dotSetupChecks: { mcpHttps: 'verified', workerRegistration: 'verified', workerPolling: 'verified' },
};

describe('Dot worker OAuth setup', () => {
  it('cannot complete the OAuth checklist with a recent legacy poll alone', () => {
    const { rerender } = render(<DotSetupGuide health={{
      ...legacyHealth, dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'authorized', oauthPolling: 'not_seen' },
    }} />);
    expect(screen.getByText('2 of 3 verified. Next: check for work in an open chat.')).toBeInTheDocument();
    const [resource, authorization, poll] = screen.getAllByRole('listitem', { hidden: true });
    expect(within(resource).getByText(endpoint)).toBeInTheDocument();
    expect(within(authorization).getByText('Authorized')).toBeInTheDocument();
    expect(within(authorization).getByText(/existing ProPR sign-in/)).toBeInTheDocument();
    expect(within(poll).getByText('Not seen yet')).toBeInTheDocument();
    expect(within(poll).getByText('start propr loop in foreground')).toBeInTheDocument();
    expect(within(poll).getByText(/checks connectivity only/)).toBeInTheDocument();
    expect(within(poll).queryByText('OAuth worker seen recently')).not.toBeInTheDocument();

    rerender(<DotSetupGuide health={{
      ...legacyHealth, dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'authorized', oauthPolling: 'recent' },
    }} />);
    expect(screen.getByText('3 of 3 verified')).toBeInTheDocument();
    expect(within(poll).getByText('OAuth worker seen recently')).toBeInTheDocument();
  });

  it('treats an older OAuth response without dedicated polling status as unknown', () => {
    render(<DotSetupGuide health={{
      ...legacyHealth, dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'authorized' },
    }} />);
    expect(screen.getByText('2 of 3 verified. Some steps could not be verified.')).toBeInTheDocument();
    const [, , poll] = screen.getAllByRole('listitem', { hidden: true });
    expect(within(poll).getByText('Could not verify')).toBeInTheDocument();
    expect(within(poll).getByText(/does not prove this chat is still connected/)).toBeInTheDocument();
  });

  it.each(['disabled', 'not_authorized', 'unknown'] as const)(
    'never lets a stale OAuth poll complete the setup after authorization becomes %s',
    oauthAuthorization => {
      render(<DotSetupGuide health={{
        ...legacyHealth, dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization, oauthPolling: 'recent' },
      }} />);
      expect(screen.getByText(/^1 of 3 verified/)).toBeInTheDocument();
      expect(screen.queryByText('OAuth worker seen recently')).not.toBeInTheDocument();
      const [, authorization, poll] = screen.getAllByRole('listitem', { hidden: true });
      if (oauthAuthorization === 'disabled') {
        expect(screen.getByText(/Next: check MCP Execute access/)).toBeInTheDocument();
        expect(within(authorization).getByText('Unavailable')).toBeInTheDocument();
      }
      expect(within(poll).getByText(oauthAuthorization === 'unknown' ? 'Could not verify' : 'Requires authorization')).toBeInTheDocument();
    },
  );

  it.each([undefined, 'http://fixture.example/api/mcp/dot', 'https://fixture.example/api/mcp', 'https://fixture.example/api/mcp/dot?hidden=fixture', '//fixture.example/api/mcp/dot', 'https://user:fixture@fixture.example/api/mcp/dot'])(
    'keeps the existing checklist without an advertised safe worker endpoint (%s)',
    endpointUrl => {
      render(<DotSetupGuide health={{
        ...legacyHealth, dotWorkerSetup: endpointUrl ? { endpointUrl, oauthAuthorization: 'authorized' } : undefined,
      }} />);
      expect(screen.getByText('Worker registration')).toBeInTheDocument();
      expect(screen.getByText('Client polling')).toBeInTheDocument();
      expect(screen.getByText('3 of 3 verified')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Copy Dot MCP URL', hidden: true })).not.toBeInTheDocument();
      expect(screen.queryByText('Worker polling')).not.toBeInTheDocument();
    },
  );

  it('shows a stale but known last check in the collapsed summary and exact local time when expanded', () => {
    const lastOAuthPollAt = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    const { container, rerender } = render(<DotSetupGuide health={{
      ...legacyHealth, dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'authorized', oauthPolling: 'not_seen', lastOAuthPollAt },
    }} />);
    const summary = container.querySelector('summary')!;
    const time = within(summary).getByText('Last checked for work: 3h ago');
    expect(time).toHaveAttribute('datetime', lastOAuthPollAt);
    expect(time).toHaveAttribute('title');
    expect(within(summary).getByText('2 of 3 verified')).toBeInTheDocument();
    expect(within(summary).queryByText(/Next: check for work/)).not.toBeInTheDocument();
    fireEvent.click(within(summary).getByText('Dot worker setup'));
    const [, , check] = screen.getAllByRole('listitem');
    expect(within(check).getByText('No recent worker activity')).toBeInTheDocument();
    expect(check.querySelector('time')).toHaveAttribute('datetime', lastOAuthPollAt);
    expect(check.querySelector('time')?.textContent).not.toBe('3h ago');

    rerender(<DotSetupGuide health={{
      ...legacyHealth, dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'authorized', oauthPolling: 'not_seen', lastOAuthPollAt: null },
    }} />);
    expect(container.querySelector('time')).toBeNull();
    expect(screen.getByText('No check for new work recorded in the last 7 days.')).toBeInTheDocument();
    expect(within(summary).getByText('2 of 3 verified. Next: check for work in an open chat.')).toBeInTheDocument();

    rerender(<DotSetupGuide health={{
      ...legacyHealth, dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'not_authorized', oauthPolling: 'not_seen', lastOAuthPollAt },
    }} />);
    expect(container.querySelector('time')).toBeNull();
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
