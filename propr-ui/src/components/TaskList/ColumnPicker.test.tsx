import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ColumnPicker } from './ColumnPicker';
import { useTaskColumns } from './useTaskColumns';

function Harness() {
  const settings = useTaskColumns();
  return (
    <>
      <ColumnPicker {...settings} />
      <output>{settings.columns.join(', ')}</output>
      <button type="button">Elsewhere</button>
    </>
  );
}

const trigger = () => screen.getByRole('button', { name: 'Columns' });
const open = () => {
  fireEvent.click(trigger());
  return screen.getByRole('group', { name: 'Task columns' });
};
const expected = 'Task / PR, Repo, Status, Agent, Duration, Updated, Score';

describe('Task column preferences', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('lets the user opt into assignees and remembers the selection in schema order', () => {
    const { unmount } = render(<Harness />);
    expect(screen.getByRole('status')).toHaveTextContent(expected);
    const panel = open();
    expect(trigger()).toHaveAttribute('aria-controls', panel.id);
    expect(within(panel).queryByRole('checkbox', { name: 'Status' })).toBeNull();
    expect(within(panel).queryByRole('checkbox', { name: 'Task / PR' })).toBeNull();
    const assignees = within(panel).getByRole('checkbox', { name: 'Assignees' });
    expect(assignees).not.toBeChecked();
    fireEvent.click(assignees);
    fireEvent.click(within(panel).getByRole('checkbox', { name: 'Repository' }));
    expect(screen.getByRole('status')).toHaveTextContent('Task / PR, Status, Agent, Assignees, Duration, Updated, Score');
    fireEvent.keyDown(assignees, { key: 'Escape' });
    expect(trigger()).toHaveFocus();
    expect(trigger()).toHaveAttribute('aria-expanded', 'false');
    unmount();

    render(<Harness />);
    expect(within(open()).getByRole('checkbox', { name: 'Assignees' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Repository' })).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Restore defaults' }));
    expect(screen.getByRole('status')).toHaveTextContent(expected);
    expect(trigger()).toHaveFocus();
  });

  it('closes on an outside pointer or focus change', () => {
    render(<Harness />);
    open();
    fireEvent.pointerDown(document.body);
    expect(trigger()).toHaveAttribute('aria-expanded', 'false');
    open();
    fireEvent.focusIn(screen.getByRole('button', { name: 'Elsewhere' }));
    expect(trigger()).toHaveAttribute('aria-expanded', 'false');
  });

  it.each(['[', '{}', '["Status", "Assignees", "Unknown"]'])('falls back for a damaged preference: %s', value => {
    localStorage.setItem('propr.tasks.hiddenColumns.v1', value);
    render(<Harness />);
    expect(screen.getByRole('status')).toHaveTextContent(expected);
  });

  it('still works in memory when the browser denies storage', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Storage disabled'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage disabled'); });
    render(<Harness />);
    fireEvent.click(within(open()).getByRole('checkbox', { name: 'Assignees' }));
    expect(screen.getByRole('status')).toHaveTextContent('Agent, Assignees, Duration');
  });
});
