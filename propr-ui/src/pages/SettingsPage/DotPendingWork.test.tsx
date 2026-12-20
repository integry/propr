import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AgentHealthResult } from '../../api/agentHealthApi';
import type { AgentConfig } from '../../api/proprApi';
import { AgentCardHealth } from './AgentCardHealth';
import { DotPendingWork } from './DotPendingWork';

const ready: AgentHealthResult = { status: 'ready', agentId: 'dot' };
const enqueuedAt = '2026-12-18T00:00:00.000Z';

describe('Dot pending work', () => {
  it('distinguishes unchecked, checking, unavailable and empty snapshots without its own refresh', () => {
    const { rerender } = render(<DotPendingWork health={ready} />);
    expect(screen.getByText('Not checked')).toBeVisible();
    const summary = screen.getByText('Pending work').closest('summary')!;
    expect(summary.parentElement).not.toHaveAttribute('open');
    fireEvent.click(summary);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    rerender(<DotPendingWork health={{ status: 'checking' }} />);
    expect(screen.getByText('Checking…')).toBeVisible();
    rerender(<DotPendingWork health={{ ...ready, dotPendingWork: { status: 'unavailable' } }} />);
    expect(screen.getByText('Unavailable')).toBeVisible();
    expect(screen.queryByText('No pending work')).not.toBeInTheDocument();
    rerender(<DotPendingWork health={{ ...ready, dotPendingWork: { status: 'checked', entries: [], hasMore: false } }} />);
    expect(screen.getByText('No pending work')).toBeVisible();
  });

  it('shows capped, age-labelled rows with scoped eligibility', () => {
    render(<DotPendingWork health={{ ...ready, dotPendingWork: {
      status: 'checked', hasMore: true, entries: [
        { enqueuedAt, kind: 'review', eligibility: 'eligible' },
        { enqueuedAt, kind: 'execute', eligibility: 'not_claimable' },
        { enqueuedAt, kind: 'plan', eligibility: 'unknown' },
      ],
    } }} />);
    for (const label of ['3+ pending', 'PR review', 'Implementation', 'Plan', 'Awaiting pickup',
      'No eligible worker', 'Worker eligibility unverified', 'Showing the oldest 3 entries.']) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    const ages = screen.getAllByText(/Queued/);
    expect(ages).toHaveLength(3);
    expect(ages[0]).toHaveAttribute('datetime', enqueuedAt);
    expect(ages[0]).toHaveAttribute('title', expect.stringContaining('Queued'));
  });

  it('keeps the existing last-poll evidence and only adds pending work to an editable, enabled Dot card', () => {
    const dot: AgentConfig = { id: 'dot', alias: 'dot', type: 'dot', enabled: true, configPath: '', dockerImage: '', supportedModels: [] };
    const props = { health: { ...ready, dotSetupStatus: 'configured' as const, dotSetupChecks: {
      mcpHttps: 'verified' as const, workerRegistration: 'not_configured' as const, workerPolling: 'not_verified' as const,
    }, dotWorkerSetup: {
      endpointUrl: 'https://fixture.invalid/api/mcp/dot', oauthAuthorization: 'authorized' as const, lastOAuthPollAt: enqueuedAt,
    } }, onLogin: vi.fn(), onRecheck: vi.fn(), modelActions: [] };
    const { rerender } = render(<AgentCardHealth agent={dot} readOnly={false} {...props} />);
    expect(screen.getByText('Pending work')).toBeInTheDocument();
    expect(screen.getByText(/Last checked for work:/)).toHaveClass('sr-only');
    expect(screen.getAllByRole('button', { name: 'Refresh status' })).toHaveLength(1);
    rerender(<AgentCardHealth agent={dot} readOnly {...props} />);
    expect(screen.queryByText('Pending work')).not.toBeInTheDocument();
    rerender(<AgentCardHealth agent={{ ...dot, enabled: false }} readOnly={false} {...props} />);
    expect(screen.queryByText('Pending work')).not.toBeInTheDocument();
    rerender(<AgentCardHealth agent={{ ...dot, type: 'codex' }} readOnly={false} {...props} />);
    expect(screen.queryByText('Pending work')).not.toBeInTheDocument();
  });
});
