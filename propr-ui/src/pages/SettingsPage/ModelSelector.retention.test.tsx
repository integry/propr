import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ModelSelector from './ModelSelector';

describe('Opus 5.6 retention disclosure', () => {
  it.each([
    ['claude', 'claude-opus-5-6', 'claude-sonnet-5-6'],
    ['pi', 'pi-anthropic/claude-opus-5-6', 'pi-anthropic/claude-sonnet-5-6'],
  ] as const)('explains the requirement next to the %s default control', (agentType, opus, sonnet) => {
    render(<ModelSelector agentType={agentType} agentAlias={agentType}
      supportedModels={[opus, sonnet]} defaultModel={sonnet}
      groups={[{ label: 'Available models', modelIds: [opus, sonnet] }]}
      errors={{}} onModelToggle={vi.fn()} onDefaultModelChange={vi.fn()}
      onSelectAll={vi.fn()} onDeselectAll={vi.fn()} onCustomLabelChange={vi.fn()} onReasoningLevelChange={vi.fn()} />);
    const opusRow = screen.getByRole('row', { name: /Opus 5\.6/i });
    const sonnetRow = screen.getByRole('row', { name: /Sonnet 5\.6/i });
    expect(within(opusRow).getByText(/30-day data retention.*zero data retention/i)).toBeVisible();
    expect(within(opusRow).getByRole('radio')).toHaveAccessibleDescription(/30-day data retention/i);
    expect(within(sonnetRow).queryByText(/data retention/i)).toBeNull();
    expect(within(sonnetRow).getByRole('radio')).not.toHaveAttribute('aria-describedby');
  });
});
