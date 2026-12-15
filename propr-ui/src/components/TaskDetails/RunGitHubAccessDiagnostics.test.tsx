import { createRef } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { RecordedGitHubTokenScope } from '@propr/shared';
import { RunGitHubAccessDiagnostics } from './RunGitHubAccessDiagnostics';

const grant: RecordedGitHubTokenScope = {
  kind: 'agent', authMode: 'relay', permissions: { contents: 'read', issues: 'write' },
  repositorySelection: 'selected', repositories: [{ id: 2, fullName: 'org/b' }, { id: 1, fullName: 'org/a' }],
  droppedOptionalPermissions: ['checks', 'actions'], omittedRepositories: 0,
  recordedAt: '2026-12-14T01:00:00Z', expiresAt: null,
};

describe('RunGitHubAccessDiagnostics', () => {
  it('omits empty diagnostics', () => {
    const { container, rerender } = render(<RunGitHubAccessDiagnostics />);
    expect(container).toBeEmptyDOMElement();
    rerender(<RunGitHubAccessDiagnostics scopes={{ entries: [], hasMore: false }} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('groups equivalent reissues without losing individual grant times or exposing unrelated fields', () => {
    const repeat = {
      ...grant, recordedAt: '2026-12-14T02:00:00Z', expiresAt: '2026-12-14T03:00:00Z',
      permissions: { issues: 'write', contents: 'read' }, repositories: [...grant.repositories].reverse(),
      droppedOptionalPermissions: ['actions', 'checks'], token: 'not-for-display',
    };
    const { container } = render(<RunGitHubAccessDiagnostics scopes={{ entries: [grant, repeat], hasMore: true }} />);
    const summary = screen.getByText('Diagnostics · GitHub access');
    expect(summary.closest('details')).not.toHaveAttribute('open');
    fireEvent.click(summary);
    expect(summary.closest('details')).toHaveAttribute('open');
    expect(screen.getAllByText(/Agent · relay/)).toHaveLength(1);
    fireEvent.click(screen.getByText('Agent · relay · 2 repositories · 2 grants'));
    expect(screen.getByText(grant.recordedAt)).toBeInTheDocument();
    expect(screen.getByText(repeat.recordedAt).parentElement).toHaveTextContent(repeat.expiresAt);
    expect(screen.getByText(/Expires: Not reported/)).toBeInTheDocument();
    expect(screen.getByText('contents: read, issues: write')).toBeInTheDocument();
    expect(screen.getByText('checks, actions')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Granted repositories'));
    expect(screen.getByText('org/a (#1)')).toBeInTheDocument();
    expect(screen.getByText('org/b (#2)')).toBeInTheDocument();
    expect(screen.getByText('Showing the most recent grants.')).toBeInTheDocument();
    expect(container).not.toHaveTextContent('not-for-display');
  });

  it('uses response-local groups to deduplicate partial grants without guessing at hidden repositories', () => {
    const partial = { ...grant, omittedRepositories: 212 };
    render(<RunGitHubAccessDiagnostics defaultOpen scopes={{ entries: [
      { ...partial, grantGroup: 1 }, { ...partial, grantGroup: 1 }, { ...partial, grantGroup: 2 },
    ], hasMore: false }} />);
    expect(screen.getAllByText(/Agent · relay · 214 repositories/)).toHaveLength(2);
    expect(screen.getByText('Agent · relay · 214 repositories · 2 grants')).toBeInTheDocument();
    expect(screen.getAllByText('Granted repositories · 212 not shown')).toHaveLength(2);
  });

  it('keeps distinct and partially visible repository sets separate and forwards the disclosure ref', () => {
    const entries: RecordedGitHubTokenScope[] = [
      grant, { ...grant, kind: 'clone-transport' }, { ...grant, authMode: 'app' },
      { ...grant, repositorySelection: 'installation' }, { ...grant, droppedOptionalPermissions: [] },
      { ...grant, permissions: { ...grant.permissions, contents: 'write' } },
      { ...grant, repositories: [grant.repositories[0], { id: 3, fullName: 'org/c' }] },
      { ...grant, omittedRepositories: 1 }, { ...grant, omittedRepositories: 1 },
    ];
    const ref = createRef<HTMLDetailsElement>();
    render(<RunGitHubAccessDiagnostics ref={ref} scopes={{ entries, hasMore: false }} />);
    expect(ref.current?.open).toBe(false);
    ref.current!.open = true;
    expect(ref.current?.querySelectorAll(':scope > details')).toHaveLength(entries.length);
    expect(screen.getAllByText('Granted repositories · 1 not shown')).toHaveLength(2);
    expect(screen.getByText('Installation-wide')).toBeInTheDocument();
    expect(screen.queryByText('Showing the most recent grants.')).toBeNull();
  });
});
