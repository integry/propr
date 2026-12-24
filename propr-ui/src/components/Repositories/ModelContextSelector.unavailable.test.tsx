import { fireEvent, render, screen } from '@testing-library/react';
import { vi, it, expect } from 'vitest';
import ModelContextSelector from './ModelContextSelector';

it('keeps an unavailable saved group model in repository chat and offers an explicit replacement', () => {
  const change = vi.fn();
  const { rerender } = render(<ModelContextSelector agents={[]} selectedModel="accounts-claude:claude-opus-5-5"
    onModelChange={change} contextLevel={50} onContextLevelChange={vi.fn()} />);
  expect(screen.getByRole('combobox')).toHaveValue('accounts-claude:claude-opus-5-5');
  expect(screen.getByRole('option', { name: /Claude accounts.*Claude Opus 5.5.*unavailable/ })).toBeDisabled();
  expect(change).not.toHaveBeenCalled();
  rerender(<ModelContextSelector agents={[{ alias:'weekend', enabled: true, supportedModels:['claude-opus-5-5'], type:'claude' }]}
    selectedModel="accounts-claude:claude-opus-5-5" onModelChange={change} contextLevel={50} onContextLevelChange={vi.fn()} />);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'weekend:claude-opus-5-5' } });
  expect(change).toHaveBeenCalledWith('weekend:claude-opus-5-5');
});
