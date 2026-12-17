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
  it('distinguishes authorizing the worker from starting the loop in an open chat', () => {
    const { rerender } = render(<DotSetupGuide health={{
      ...legacyHealth, dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'authorized' },
      dotSetupChecks: { ...legacyHealth.dotSetupChecks!, workerPolling: 'not_verified' },
    }} />);
    expect(screen.getByText('2 of 3 verified. Next: start the loop in an open chat.')).toBeInTheDocument();
    const [resource, authorization, poll] = screen.getAllByRole('listitem', { hidden: true });
    expect(within(resource).getByText(endpoint)).toBeInTheDocument();
    expect(within(authorization).getByText('Authorized')).toBeInTheDocument();
    expect(within(authorization).getByText(/existing ProPR sign-in/)).toBeInTheDocument();
    expect(within(poll).getByText('Not seen yet')).toBeInTheDocument();
    expect(within(poll).getByText('start propr loop')).toBeInTheDocument();
    expect(within(poll).getByText('stop propr loop')).toBeInTheDocument();
    expect(within(poll).queryByText('Worker seen recently')).not.toBeInTheDocument();

    rerender(<DotSetupGuide health={{
      ...legacyHealth, dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'authorized' },
    }} />);
    expect(screen.getByText('3 of 3 verified')).toBeInTheDocument();
    expect(within(poll).getByText('Worker seen recently')).toBeInTheDocument();
  });

  it('does not turn a legacy registration or instance-wide poll into OAuth authorization or this chat’s status', () => {
    render(<DotSetupGuide health={{
      ...legacyHealth, dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'unknown' },
    }} />);
    expect(screen.getByText(/^2 of 3 verified/)).toBeInTheDocument();
    const [, authorization, poll] = screen.getAllByRole('listitem', { hidden: true });
    expect(within(authorization).getByText('Could not verify')).toBeInTheDocument();
    expect(within(poll).getByText(/not that this chat is still connected/)).toBeInTheDocument();
  });

  it('guides an administrator to MCP Execute access when authorization is disabled', () => {
    render(<DotSetupGuide health={{
      ...legacyHealth, dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'disabled' },
    }} />);
    expect(screen.getByText(/Next: check MCP Execute access/)).toBeInTheDocument();
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Authorized')).not.toBeInTheDocument();
  });

  it.each([undefined, 'http://fixture.example/api/mcp/dot', 'https://fixture.example/api/mcp', 'https://fixture.example/api/mcp/dot?hidden=fixture', '//fixture.example/api/mcp/dot', 'https://user:fixture@fixture.example/api/mcp/dot'])(
    'keeps the existing checklist without an advertised safe worker endpoint (%s)',
    endpointUrl => {
      render(<DotSetupGuide health={{
        ...legacyHealth, dotWorkerSetup: endpointUrl ? { endpointUrl, oauthAuthorization: 'authorized' } : undefined,
      }} />);
      expect(screen.getByText('Worker registration')).toBeInTheDocument();
      expect(screen.getByText('Client polling')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Copy Dot MCP URL', hidden: true })).not.toBeInTheDocument();
      expect(screen.queryByText('Worker polling')).not.toBeInTheDocument();
    },
  );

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
