import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { RepositoriesPageHeader } from './RepositoriesPageHeader';

describe('RepositoriesPageHeader', () => {
  const handlers = () => ({
    onAddRepository: vi.fn(),
    onToggleShowHidden: vi.fn(),
    showHiddenRepos: false,
    hiddenCount: 2,
  });

  it.each([
    'Demo mode is read-only',
    'Sign in to manage repositories',
    'Administrator access required',
  ])('keeps repository controls disabled with the correct reason: %s', (readOnlyReason) => {
    const props = handlers();
    render(<RepositoriesPageHeader {...props} readOnlyReason={readOnlyReason} />);
    const add = screen.getByRole('button', { name: '+ Add Repository' });
    expect(add).toBeDisabled();
    expect(add).toHaveAttribute('title', readOnlyReason);
    expect(screen.getByRole('checkbox', { name: 'Show hidden (2)' })).toBeDisabled();
    fireEvent.click(add);
    expect(props.onAddRepository).not.toHaveBeenCalled();
  });

  it('lets authorized users add a repository and show hidden repositories', () => {
    const props = handlers();
    render(<RepositoriesPageHeader {...props} />);
    const add = screen.getByRole('button', { name: '+ Add Repository' });
    expect(add).toHaveAttribute('title', 'Add Repository');
    fireEvent.click(add);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show hidden (2)' }));
    expect(props.onAddRepository).toHaveBeenCalledOnce();
    expect(props.onToggleShowHidden).toHaveBeenCalledOnce();
  });
});
