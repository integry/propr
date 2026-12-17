import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import AgentConfigModal from './AgentConfigModal';
import CliVersionSelector from './CliVersionSelector';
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
    expect(screen.getByText('Dot worker setup', { exact: true })).toBeInTheDocument();
    expect(screen.getByText(/Chosen by the worker/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add Agent' }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      type: 'dot', alias: 'dot', enabled: false, configPath: '', dockerImage: '',
      supportedModels: ['dot-gpt-6.3-astra'], cliVersionType: undefined, runtime: undefined,
    }), { loginAfterSave: false });
  });
  it('restores an enabled local draft after inspecting Dot without enabling Dot itself', () => {
    const onSave = vi.fn();
    render(<AgentConfigModal agent={null} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);
    const enabled = screen.getByRole('checkbox', { name: 'Enabled' });
    expect(enabled).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: /^dot$/i }));
    expect(enabled).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: /^claude$/i }));
    expect(enabled).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Add Agent & Log In' }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ type: 'claude', enabled: true }), { loginAfterSave: true });
  });

  it('does not replace an explicit Enabled choice or enable an initially disabled edit', () => {
    const onSave = vi.fn();
    render(<AgentConfigModal agent={{
      id: 'local-disabled', type: 'claude', alias: 'local-disabled', enabled: false,
      dockerImage: AGENT_DEFAULTS.claude.dockerImage, configPath: AGENT_DEFAULTS.claude.configPath,
      supportedModels: AGENT_DEFAULTS.claude.defaultModels,
    }} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);
    const enabled = screen.getByRole('checkbox', { name: 'Enabled' });
    fireEvent.click(screen.getByRole('button', { name: /^dot$/i }));
    expect(enabled).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: /^claude$/i }));
    expect(enabled).not.toBeChecked();
    fireEvent.click(enabled);
    fireEvent.click(screen.getByRole('button', { name: /^dot$/i }));
    expect(enabled).not.toBeChecked();
    fireEvent.click(enabled);
    fireEvent.click(enabled);
    fireEvent.click(screen.getByRole('button', { name: /^claude$/i }));
    expect(enabled).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ type: 'claude', enabled: false }), { loginAfterSave: false });
  });

  it('keeps a saved disabled Dot disabled when editing only its alias', () => {
    const onSave = vi.fn();
    render(<AgentConfigModal agent={{
      id: 'dot-disabled', type: 'dot', alias: 'dot-disabled', enabled: false, dockerImage: '', configPath: '',
      supportedModels: AGENT_DEFAULTS.dot.defaultModels,
    }} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);
    expect(screen.getByRole('checkbox', { name: 'Enabled' })).not.toBeChecked();
    fireEvent.change(screen.getByLabelText('ID / Alias'), { target: { value: 'dot-renamed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ alias: 'dot-renamed', type: 'dot', enabled: false }), { loginAfterSave: false });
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

    render(<AgentConfigModal agent={null} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);

    fireEvent.click(screen.getByRole('button', { name: 'OpenCode' }));

    expect(screen.getByLabelText('ID / Alias')).toHaveValue(AGENT_DEFAULTS.opencode.defaultAlias);
    expect(screen.queryByLabelText('Config path')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Log in to a new account' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('option', { name: `Default (${AGENT_DEFAULTS.opencode.defaultCliVersion})` })).toBeInTheDocument();

    const defaultOpenCodeModel = AGENT_MODELS.opencode[0];
    expect(screen.getByText(defaultOpenCodeModel.name)).toBeInTheDocument();
    expect(screen.queryByText(defaultOpenCodeModel.id)).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(defaultOpenCodeModel.githubLabel)).toBeInTheDocument();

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
    expect(screen.queryByText(/agent-credentials\//)).not.toBeInTheDocument();
  });

  it('names the model controls, resets a custom trigger, and keeps the generated label', () => {
    render(<AgentConfigModal agent={null} existingAliases={[]} onClose={vi.fn()} onSave={vi.fn()} />);
    const table = screen.getByRole('table', { name: 'Supported models' });
    expect(within(table).getAllByRole('columnheader').map(header => header.textContent)).toEqual([
      'Use', 'Default', 'Model', 'GitHub trigger', 'Reasoning',
    ]);
    const model = AGENT_MODELS.claude[0];
    const field = within(table).getByRole('textbox', { name: `Custom label for ${model.name}` });
    fireEvent.change(field, { target: { value: 'custom-opus' } });
    expect(field).toHaveValue('custom-opus');
    fireEvent.click(within(table).getByRole('button', { name: `Reset GitHub label for ${model.name}` }));
    expect(field).toHaveValue('');
    expect(field).toHaveAttribute('placeholder', model.githubLabel);
    const reveal = within(table).getByRole('button', { name: `Generated GitHub trigger for ${model.name}` });
    expect(reveal).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(reveal);
    expect(reveal).toHaveAttribute('aria-expanded', 'true');
    expect(within(table).getByText(model.githubLabel)).toBeVisible();
    fireEvent.click(reveal);
    expect(within(table).queryByText(model.githubLabel)).not.toBeInTheDocument();
  });

  it('only shows an override input after choosing another CLI version mode', () => {
    render(<AgentConfigModal agent={null} existingAliases={[]} onClose={vi.fn()} onSave={vi.fn()} />);
    const cliMode = screen.getByRole('combobox', { name: 'CLI Version' });
    expect(cliMode).toHaveValue('default');
    expect(screen.queryByRole('textbox', { name: 'Custom CLI version' })).not.toBeInTheDocument();
    fireEvent.change(cliMode, { target: { value: 'custom' } });
    expect(screen.getByRole('textbox', { name: 'Custom CLI version' })).toBeVisible();
  });

  it('discloses a restricted CLI override and only resets it on explicit request', () => {
    const onVersionTypeChange = vi.fn();
    const props = {
      agentType: 'claude' as const,
      restriction: 'Sprites uses the pinned CLI version',
      pinnedVersion: '2.1.195',
      versionData: null,
      versionLoading: false,
      onVersionTypeChange,
      onVersionChange: vi.fn(),
    };
    const { rerender } = render(<CliVersionSelector {...props} cliVersionType="specific" cliVersion="2.1.77" />);
    expect(screen.getByRole('combobox', { name: 'CLI Version' })).toBeDisabled();
    expect(screen.getByText('2.1.77')).toBeVisible();
    expect(onVersionTypeChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Use runtime default' }));
    expect(onVersionTypeChange).toHaveBeenCalledWith('default');
    rerender(<CliVersionSelector {...props} cliVersionType="default" />);
    expect(screen.queryByRole('button', { name: 'Use runtime default' })).not.toBeInTheDocument();
    expect(screen.queryByText('2.1.77')).not.toBeInTheDocument();
  });

  it('allows a new agent to reuse an existing config directory instead of logging in', () => {
    const onSave = vi.fn();
    render(<AgentConfigModal agent={null} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);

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
    render(<AgentConfigModal agent={null} existingAliases={[]} onClose={vi.fn()} onSave={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'OpenCode' }));

    expect(await screen.findByText('Opencode OpenAI GPT-5.5')).toBeInTheDocument();
    expect(screen.queryByText('opencode-openai/gpt-5.5')).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('llm-opencode~opencode-openai/gpt-5.5')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('ID / Alias'), { target: { value: 'opencode2' } });

    expect(screen.getByPlaceholderText('llm-opencode2~opencode-openai/gpt-5.5')).toBeInTheDocument();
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

    expect(screen.getByPlaceholderText(`llm-codex2-${model.githubLabel.slice('llm-codex-'.length)}`)).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(model.githubLabel)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('ID / Alias'), { target: { value: 'codex3' } });

    expect(screen.getByPlaceholderText(`llm-codex3-${model.githubLabel.slice('llm-codex-'.length)}`)).toBeInTheDocument();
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

  it('shows a saved default outside the catalog and supported models so it can be enabled', () => {
    const onSave = vi.fn();
    const legacy = 'historical-codex-variant';
    render(<AgentConfigModal agent={{
      id: 'legacy-codex', type: 'codex', alias: 'codex', enabled: true,
      dockerImage: AGENT_DEFAULTS.codex.dockerImage, configPath: AGENT_DEFAULTS.codex.configPath,
      supportedModels: [AGENT_MODELS.codex[0].id], defaultModel: legacy,
    }} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);
    const table = screen.getByRole('table', { name: 'Supported models' });
    const row = within(table).getByRole('rowheader', { name: /Historical Codex Variant/i }).closest('tr')!;
    const radio = within(row).getByRole('radio');
    expect(radio).toBeChecked();
    expect(radio).toBeDisabled();
    fireEvent.click(within(row).getByRole('checkbox'));
    expect(radio).toBeEnabled();
    fireEvent.click(radio);
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ defaultModel: legacy, supportedModels: [AGENT_MODELS.codex[0].id, legacy] }),
      { loginAfterSave: false },
    );
  });

  it('uses the visible legacy inventory for Select all without silently replacing the saved default', () => {
    const onSave = vi.fn();
    const legacy = 'historical-codex-variant';
    render(<AgentConfigModal agent={{
      id: 'legacy-codex', type: 'codex', alias: 'codex', enabled: true,
      dockerImage: AGENT_DEFAULTS.codex.dockerImage, configPath: AGENT_DEFAULTS.codex.configPath,
      supportedModels: [AGENT_MODELS.codex[0].id], defaultModel: legacy,
    }} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);
    const table = screen.getByRole('table', { name: 'Supported models' });
    const row = () => within(table).getByRole('rowheader', { name: /Historical Codex Variant/i }).closest('tr')!;
    const radio = () => within(row()).getByRole('radio');
    const selectAll = () => fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    selectAll();
    expect(within(row()).getByRole('checkbox')).toBeChecked();
    expect(radio()).toBeChecked();
    save();
    expect(onSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ defaultModel: legacy, supportedModels: expect.arrayContaining([legacy]) }),
      { loginAfterSave: false },
    );

    fireEvent.click(screen.getByRole('button', { name: 'Deselect all' }));
    expect(within(table).getAllByRole('checkbox').every(input => !(input as HTMLInputElement).checked)).toBe(true);
    expect(radio()).toBeDisabled();
    expect(radio()).not.toBeChecked();
    onSave.mockClear();
    save();
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText('At least one model is required')).toBeVisible();

    selectAll();
    expect(within(row()).getByRole('checkbox')).toBeChecked();
    expect(radio()).not.toBeChecked();
    expect(within(table).getByRole('radio', { name: `Set ${AGENT_MODELS.codex[0].name} as default` })).toBeChecked();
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
    expect(reasoningSelect).toHaveDisplayValue('Use configured effort');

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
