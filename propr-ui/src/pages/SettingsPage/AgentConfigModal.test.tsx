import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import AgentConfigModal from './AgentConfigModal';
import { AGENT_DEFAULTS, AGENT_MODELS } from '../../config/modelDefinitions';
import { getManagedAgentConfigPath } from '@propr/shared';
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

describe('AgentConfigModal', () => {
  it('adds Dot as a disabled external worker, without CLI or credentials', () => {
    const onSave = vi.fn();
    render(<AgentConfigModal agent={null} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: /^dot$/i }));
    expect(screen.getByText(/Dot uses an external MCP worker/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add Agent' }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      type: 'dot', alias: 'dot', enabled: false, configPath: '', dockerImage: '',
      supportedModels: ['dot-gpt-6.3-astra'], cliVersionType: undefined, runtime: undefined,
    }), { loginAfterSave: false });
  });
  it('preserves distinct migrated effort labels when editing and saving an Antigravity agent', () => {
    const onSave = vi.fn();
    const labels = {
      'antigravity-gemini-3.8-flash-low': 'quick-work',
      'antigravity-gemini-3.8-flash-high': 'deep-review',
      'antigravity-claude-opus-4.6-thinking': 'old-opus',
    };
    render(<AgentConfigModal
      agent={{ id: 'migrated', type: 'antigravity', alias: 'antigravity', enabled: true,
        dockerImage: 'propr/agent:latest', configPath: '~/.gemini',
        supportedModels: ['antigravity-gemini-4-hydrogen', 'antigravity-claude-opus-5.5'],
        defaultModel: 'antigravity-gemini-4-hydrogen', modelCustomLabels: labels }}
      existingAliases={[]} onClose={vi.fn()} onSave={onSave}
    />);
    fireEvent.change(screen.getByLabelText('ID / Alias'), { target: { value: 'edited-antigravity' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave.mock.calls[0][0].modelCustomLabels).toEqual(labels);
  });

  it('adds a loginable agent with an isolated managed credential path and requests login', () => {
    const onSave = vi.fn();

    render(
      <AgentConfigModal
        agent={null}
        existingAliases={[]}
        onClose={vi.fn()}
        onSave={onSave}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'OpenCode' }));

    expect(screen.getByLabelText('ID / Alias')).toHaveValue(AGENT_DEFAULTS.opencode.defaultAlias);
    expect(screen.queryByLabelText('Config path')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Log in to a new account' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(AGENT_DEFAULTS.opencode.defaultCliVersion)).toBeInTheDocument();

    const defaultOpenCodeModel = AGENT_MODELS.opencode[0];
    expect(screen.getByText(defaultOpenCodeModel.name)).toBeInTheDocument();
    expect(screen.queryByText(defaultOpenCodeModel.id)).not.toBeInTheDocument();
    expect(screen.getByText(defaultOpenCodeModel.githubLabel)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Add Agent & Log In' }));

    const [savedAgent, saveOptions] = onSave.mock.calls[0];
    expect(savedAgent).toEqual(expect.objectContaining({
      type: 'opencode',
      alias: AGENT_DEFAULTS.opencode.defaultAlias,
      dockerImage: AGENT_DEFAULTS.opencode.dockerImage,
      configPath: getManagedAgentConfigPath(savedAgent.id, 'opencode'),
      supportedModels: AGENT_DEFAULTS.opencode.defaultModels,
      defaultModel: AGENT_DEFAULTS.opencode.defaultModels[0],
      cliVersionType: 'default',
      cliVersionResolved: AGENT_DEFAULTS.opencode.defaultCliVersion,
    }));
    expect(saveOptions).toEqual({ loginAfterSave: true });
  });

  it('allows a new agent to reuse an existing config directory instead of logging in', () => {
    const onSave = vi.fn();
    render(
      <AgentConfigModal
        agent={null}
        existingAliases={[]}
        onClose={vi.fn()}
        onSave={onSave}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Use existing config' }));
    const configPath = screen.getByLabelText('Config path');
    expect(configPath).toHaveValue(AGENT_DEFAULTS.claude.configPath);
    fireEvent.change(configPath, { target: { value: '/srv/credentials/claude-work' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Agent' }));

    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ configPath: '/srv/credentials/claude-work' }),
      { loginAfterSave: false },
    );
  });

  it('explains keyring-only agy logins for an existing Antigravity config and the file token of the managed login', () => {
    render(<AgentConfigModal agent={null} existingAliases={[]} onClose={vi.fn()} onSave={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Antigravity' }));
    expect(screen.getByText(/runs agy inside a container with no OS keyring, so it always saves a file token/)).toBeInTheDocument();
    expect(screen.queryByTestId('antigravity-keyring-hint')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Use existing config' }));
    expect(screen.getByTestId('antigravity-keyring-hint')).toHaveTextContent('AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy');
    expect(screen.getByTestId('antigravity-keyring-hint')).toHaveTextContent('~/.gemini/antigravity-cli/antigravity-oauth-token');
  });

  it('adds discovered OpenCode provider models to the supported model selector', async () => {
    render(
      <AgentConfigModal
        agent={null}
        existingAliases={[]}
        onClose={vi.fn()}
        onSave={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'OpenCode' }));

    expect(await screen.findByText('Opencode OpenAI GPT-5.5')).toBeInTheDocument();
    expect(screen.queryByText('opencode-openai/gpt-5.5')).not.toBeInTheDocument();
    expect(screen.getByText('llm-opencode~opencode-openai/gpt-5.5')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('ID / Alias'), { target: { value: 'opencode2' } });

    expect(screen.getByText('llm-opencode2~opencode-openai/gpt-5.5')).toBeInTheDocument();
  });

  it('uses the agent alias in long model labels', () => {
    const model = AGENT_MODELS.codex[0];

    render(
      <AgentConfigModal
        agent={{
          id: 'agent-codex-2',
          type: 'codex',
          alias: 'codex2',
          enabled: true,
          dockerImage: AGENT_DEFAULTS.codex.dockerImage,
          configPath: AGENT_DEFAULTS.codex.configPath,
          supportedModels: [model.id],
          defaultModel: model.id,
        }}
        existingAliases={['codex2']}
        onClose={vi.fn()}
        onSave={vi.fn()}
      />
    );

    expect(screen.getByText(`llm-codex2-${model.githubLabel.slice('llm-codex-'.length)}`)).toBeInTheDocument();
    expect(screen.queryByText(model.githubLabel)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('ID / Alias'), { target: { value: 'codex3' } });

    expect(screen.getByText(`llm-codex3-${model.githubLabel.slice('llm-codex-'.length)}`)).toBeInTheDocument();
  });

  it('shows OpenCode models already saved on an agent even when they are not static defaults', async () => {
    render(
      <AgentConfigModal
        agent={{
          id: 'agent-opencode-openai',
          type: 'opencode',
          alias: 'opencode',
          enabled: true,
          dockerImage: AGENT_DEFAULTS.opencode.dockerImage,
          configPath: AGENT_DEFAULTS.opencode.configPath,
          supportedModels: ['opencode-openai/gpt-5.5'],
          defaultModel: 'opencode-openai/gpt-5.5',
        }}
        existingAliases={['opencode']}
        onClose={vi.fn()}
        onSave={vi.fn()}
      />
    );

    expect(await screen.findByText('Opencode OpenAI GPT-5.5')).toBeInTheDocument();
    expect(screen.queryByText('opencode-openai/gpt-5.5')).not.toBeInTheDocument();
  });

  it('saves a model-specific reasoning level for Codex agents', () => {
    const onSave = vi.fn();
    const model = AGENT_MODELS.codex[0];

    render(
      <AgentConfigModal
        agent={{
          id: 'agent-codex',
          type: 'codex',
          alias: 'codex',
          enabled: true,
          dockerImage: AGENT_DEFAULTS.codex.dockerImage,
          configPath: AGENT_DEFAULTS.codex.configPath,
          supportedModels: [model.id],
          defaultModel: model.id,
        }}
        existingAliases={['codex']}
        onClose={vi.fn()}
        onSave={onSave}
      />
    );

    const reasoningSelect = screen.getByRole('combobox', {
      name: `Reasoning level for ${model.name}`,
    });
    expect(reasoningSelect).toHaveDisplayValue('System default');

    fireEvent.change(reasoningSelect, { target: { value: 'xhigh' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        modelReasoningLevels: { [model.id]: 'xhigh' },
      }),
      { loginAfterSave: false }
    );
  });

  it('marks a legacy cross-agent reasoning value as unsupported', () => {
    const model = AGENT_MODELS.codex[0];

    render(
      <AgentConfigModal
        agent={{
          id: 'agent-codex',
          type: 'codex',
          alias: 'codex',
          enabled: true,
          dockerImage: AGENT_DEFAULTS.codex.dockerImage,
          configPath: AGENT_DEFAULTS.codex.configPath,
          supportedModels: [model.id],
          defaultModel: model.id,
          modelReasoningLevels: { [model.id]: 'ultracode' },
        }}
        existingAliases={['codex']}
        onClose={vi.fn()}
        onSave={vi.fn()}
      />
    );

    expect(screen.getByRole('combobox', {
      name: `Reasoning level for ${model.name}`,
    })).toHaveDisplayValue('Ultracode (unsupported for Codex)');
  });
});

 it('offers one Antigravity entry per model with model-specific reasoning choices', () => {
    render(<AgentConfigModal agent={null} existingAliases={[]} onClose={vi.fn()} onSave={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /^Antigravity$/ }));
    const carbon = screen.getByLabelText('Reasoning level for Antigravity Gemini 4 Carbon');
    expect(carbon).toHaveValue('');
    expect(Array.from(carbon.querySelectorAll('option')).map(option => option.value)).toEqual(['', 'low', 'medium', 'high']);
    for (const retired of ['Gemini 4 Argon', 'Gemini 3.8 Flash']) {
      expect(screen.queryByText(`Antigravity ${retired}`)).not.toBeInTheDocument();
      expect(screen.queryByLabelText(`Reasoning level for Antigravity ${retired}`)).not.toBeInTheDocument();
    }
    // Gemini 4 Hydrogen and Neon also offer XHigh, labelled as supported.
    for (const name of ['Hydrogen', 'Neon']) {
      const select = screen.getByLabelText(`Reasoning level for Antigravity Gemini 4 ${name}`);
      expect(Array.from(select.querySelectorAll('option')).map(option => option.value)).toEqual(['', 'low', 'medium', 'high', 'xhigh']);
      expect(Array.from(select.querySelectorAll('option')).map(option => option.textContent)).toContain('XHigh');
    }
    expect(screen.queryByLabelText('Reasoning level for Antigravity Gemini 3.1 Pro')).not.toBeInTheDocument();
    const oss = screen.getByLabelText('Reasoning level for Antigravity GPT-OSS 120B');
    expect(Array.from(oss.querySelectorAll('option')).map(option => option.value)).toEqual(['', 'medium']);
    expect(screen.queryByText('Antigravity Claude Opus 5.5 High')).not.toBeInTheDocument();
 });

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
