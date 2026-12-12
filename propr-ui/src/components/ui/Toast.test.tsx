import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ToastProvider } from './Toast';
import { useToast } from './useToast';

const showToast = (onUndo: () => void) => {
  function Example() {
    const { addToast } = useToast();
    return (
      <button type="button" onClick={() => addToast({ type: 'undo', message: 'Task archived', onUndo, duration: Infinity })}>
        Archive
      </button>
    );
  }
  render(<ToastProvider><Example /></ToastProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
};

describe('toast controls', () => {
  it('announces new messages and allows dismissal without undoing', async () => {
    const onUndo = vi.fn();
    showToast(onUndo);
    expect(screen.getByText('Task archived').closest('[aria-live="polite"]')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss message' }));
    await waitFor(() => expect(screen.queryByText('Task archived')).toBeNull());
    expect(onUndo).not.toHaveBeenCalled();
  });

  it('keeps Undo independent of dismiss', async () => {
    const onUndo = vi.fn();
    showToast(onUndo);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(onUndo).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByText('Task archived')).toBeNull());
  });
});
