import { fireEvent, render, screen, within } from '@testing-library/react';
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
    fireEvent.change(screen.getByRole('combobox', { name: 'Subagent model' }), { target: { value: 'gpt-6.3-astra' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Subagent reasoning effort' }), { target: { value: 'medium' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Subagent model' }), { target: { value: ':custom' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Custom subagent model ID' }), { target: { value: 'not a model' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Agent' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a lowercase model ID');
    fireEvent.click(screen.getByRole('button', { name: 'claude' }));
    expect(screen.queryByRole('group', { name: 'Subagent defaults' })).not.toBeInTheDocument();
    fireEvent.click(dot);
    expect(screen.getByRole('combobox', { name: 'Subagent model' })).toHaveValue('');
    expect(screen.getByRole('combobox', { name: 'Subagent reasoning effort' })).toHaveValue('');
    expect(screen.queryByText(/Enter a lowercase model ID/)).not.toBeInTheDocument();
  });

  it('offers known model-specific efforts and explains when changing models clears an incompatible effort', () => {
    render(<AgentConfigModal agent={null} existingAliases={[]} onClose={vi.fn()} onSave={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dot' }));
    const model = screen.getByRole('combobox', { name: 'Subagent model' });
    const effort = screen.getByRole('combobox', { name: 'Subagent reasoning effort' });
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    fireEvent.change(model, { target: { value: 'gpt-6.3-astra' } });
    expect(within(effort).getByRole('option', { name: 'Ultra' })).toBeInTheDocument();
    fireEvent.change(effort, { target: { value: 'ultra' } });
    fireEvent.change(model, { target: { value: 'gpt-5.5' } });
    expect(within(effort).queryByRole('option', { name: 'Ultra' })).not.toBeInTheDocument();
    expect(within(effort).queryByRole('option', { name: 'Max' })).not.toBeInTheDocument();
    expect(effort).toHaveValue('');
    expect(screen.getByText(/Ultra is not supported by this model/)).toBeInTheDocument();
  });

  it('preserves a stored custom ID and an older unsupported effort until changed', () => {
    const saved = buildAgentConfig({ ...createNewAgentFormData(), type: 'dot', alias: 'my-worker',
      dotSubagentDefaults: { model: 'gpt-5.5', reasoningEffort: 'max' } });
    const onSave = vi.fn();
    const view = render(<AgentConfigModal agent={saved} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);
    expect(screen.getByRole('combobox', { name: 'Subagent reasoning effort' })).toHaveValue('max');
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave.mock.calls[0][0].dotSubagentDefaults).toEqual(saved.dotSubagentDefaults);
    view.unmount();
    render(<AgentConfigModal agent={{ ...saved, dotSubagentDefaults: { model: 'custom-worker-model', reasoningEffort: 'ultra' } }}
      existingAliases={[]} onClose={vi.fn()} onSave={vi.fn()} />);
    expect(screen.getByRole('textbox', { name: 'Custom subagent model ID' })).toHaveValue('custom-worker-model');
    expect(screen.getByRole('combobox', { name: 'Subagent reasoning effort' })).toHaveValue('ultra');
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
