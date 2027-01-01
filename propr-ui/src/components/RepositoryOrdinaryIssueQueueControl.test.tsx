import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { RepositoryOrdinaryIssueQueueControl } from './RepositoryOrdinaryIssueQueueControl';

const repo = { id: 'fixture', name: 'fixture/repo', enabled: true };

describe('RepositoryOrdinaryIssueQueueControl', () => {
  it('is off by default, saves priority order plus blocker flag and explains durable activation', () => {
    const save = vi.fn();
    render(<RepositoryOrdinaryIssueQueueControl repo={repo} onUpdate={save} isReadOnly={false} />);
    expect(screen.getByText('Activation instructions')).toBeTruthy();
    const button = screen.getByRole('button', { name: 'Save issue queue settings' });
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Issue priority labels for fixture/repo' }), { target: { value: 'p2\np1\nP2' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Respect blocked-by links for fixture/repo' }));
    fireEvent.click(button);
    expect(save).toHaveBeenCalledWith('fixture', { priorityLabels: ['p2', 'p1'], respectBlockedBy: true });
  });
  it('rejects invalid labels and does not offer edits in read-only mode', () => {
    const save = vi.fn();
    const { rerender } = render(<RepositoryOrdinaryIssueQueueControl repo={repo} onUpdate={save} isReadOnly={false} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'x'.repeat(51) } });
    fireEvent.click(screen.getByRole('button', { name: 'Save issue queue settings' }));
    expect(screen.getByRole('alert')).toHaveTextContent('50 characters');
    expect(save).not.toHaveBeenCalled();
    rerender(<RepositoryOrdinaryIssueQueueControl repo={repo} onUpdate={save} isReadOnly />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
