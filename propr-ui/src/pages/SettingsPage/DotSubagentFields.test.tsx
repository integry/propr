import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import AgentConfigModal from './AgentConfigModal';
import { buildAgentConfig, createNewAgentFormData } from './agentCredentialSetupUtils';

vi.mock('../../api/agentVersionApi', () => ({
  getAgentVersions: vi.fn().mockResolvedValue(null),
}));

describe('Dot defaults are not ordinary agent model settings', () => {
  it('clears a Dot draft if the provider is changed before saving', () => {
    const onSave = vi.fn();
    render(<AgentConfigModal agent={null} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);
    const dot = screen.getByRole('button', { name: /^Dot$/ });
    fireEvent.click(dot);
    fireEvent.change(screen.getByRole('textbox', { name: 'Subagent model ID' }), { target: { value: 'gpt-6.3-astra' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Subagent reasoning effort' }), { target: { value: 'medium' } });
    fireEvent.click(screen.getByRole('button', { name: 'claude' }));
    expect(screen.queryByRole('group', { name: 'Subagent defaults' })).not.toBeInTheDocument();
    fireEvent.click(dot);
    expect(screen.getByRole('textbox', { name: 'Subagent model ID' })).toHaveValue('');
    expect(screen.getByRole('combobox', { name: 'Subagent reasoning effort' })).toHaveValue('');
  });

  it('normalizes each preference independently and refuses to carry defaults to other agent types', () => {
    const draft = createNewAgentFormData();
    expect(buildAgentConfig({ ...draft, type: 'dot', dotSubagentDefaults: { model: '  test-model ' } }).dotSubagentDefaults)
      .toEqual({ model: 'test-model' });
    expect(buildAgentConfig({ ...draft, type: 'dot', dotSubagentDefaults: { model: '  ', reasoningEffort: 'max' } }).dotSubagentDefaults)
      .toEqual({ reasoningEffort: 'max' });
    expect(buildAgentConfig({ ...draft, type: 'dot', dotSubagentDefaults: { model: '', reasoningEffort: undefined } }).dotSubagentDefaults)
      .toEqual({});
    expect(buildAgentConfig({ ...draft, type: 'dot' }).dotSubagentDefaults).toBeUndefined();
    expect(buildAgentConfig({ ...draft, dotSubagentDefaults: { model: 'another-model' } }).dotSubagentDefaults).toBeUndefined();
  });
});
