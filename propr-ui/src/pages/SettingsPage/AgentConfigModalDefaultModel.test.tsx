import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import AgentConfigModal from './AgentConfigModal';
import { AGENT_DEFAULTS } from '../../config/modelDefinitions';
import { buildSelectableModels } from './modelSelectionHelpers';

vi.mock('../../api/agentVersionApi', () => ({
  getAgentVersions: vi.fn().mockResolvedValue({
    agentType: 'opencode',
    defaultVersion: '1.15.12',
    availableTags: [],
    recentVersions: [],
  }),
}));

vi.mock('../../api/proprApi', () => ({
  getOpenCodeModels: vi.fn().mockResolvedValue({
    models: ['opencode-openai/gpt-5.5', 'opencode-openai/gpt-5.5-fast'],
  }),
}));

describe('AgentConfigModal default model selection', () => {
  const models = buildSelectableModels('claude', []).slice(0, 3);
  const [first, second, third] = models;
  const renderClaude = (defaultModel?: string, supportedModels: string[] = []) => {
    const onSave = vi.fn();
    render(
      <AgentConfigModal
        agent={{
          id: 'agent-claude-2', type: 'claude', alias: 'claude2', enabled: true,
          dockerImage: AGENT_DEFAULTS.claude.dockerImage, configPath: AGENT_DEFAULTS.claude.configPath,
          supportedModels, defaultModel,
        }}
        existingAliases={['claude2']}
        onClose={vi.fn()}
        onSave={onSave}
      />
    );
    return onSave;
  };
  const defaultRadio = (name: string) => screen.getByRole('radio', { name: `Set ${name} as default` });
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

  it('makes the first enabled model the default', () => {
    const onSave = renderClaude();
    fireEvent.click(screen.getByRole('checkbox', { name: second.name }));
    expect(defaultRadio(second.name)).toBeChecked();
    save();
    expect(onSave.mock.calls[0][0]).toMatchObject({ supportedModels: [second.id], defaultModel: second.id });
  });

  it('picks the first model when Select all runs without a default', () => {
    const onSave = renderClaude();
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    expect(defaultRadio(first.name)).toBeChecked();
    save();
    expect(onSave.mock.calls[0][0]).toMatchObject({ defaultModel: first.id });
  });

  it('falls back to the next enabled model when the default is deselected', () => {
    const onSave = renderClaude(first.id, [first.id, second.id]);
    fireEvent.click(screen.getByRole('checkbox', { name: first.name }));
    expect(defaultRadio(second.name)).toBeChecked();
    save();
    expect(onSave.mock.calls[0][0]).toMatchObject({ supportedModels: [second.id], defaultModel: second.id });
  });

  it('keeps a chosen default when other models are toggled', () => {
    const onSave = renderClaude(first.id, [first.id, second.id]);
    fireEvent.click(defaultRadio(second.name));
    fireEvent.click(screen.getByRole('checkbox', { name: third.name }));
    fireEvent.click(screen.getByRole('checkbox', { name: first.name }));
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    expect(defaultRadio(second.name)).toBeChecked();
    save();
    expect(onSave.mock.calls[0][0]).toMatchObject({ defaultModel: second.id });
  });
});
