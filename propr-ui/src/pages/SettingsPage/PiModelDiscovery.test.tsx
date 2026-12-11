import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AgentConfigModal from './AgentConfigModal';
import { discoverPiModels, type PiModelDiscoveryResult } from '../../api/piModelDiscoveryApi';
import { argon, discovery, entry, googleDiscovery, keyedAgent, piAgent } from './piModelDiscovery.testUtils';
import { groupPiDiscoveredModels } from './piAgentFieldsUtils';
import { buildSelectableModels, getModelGithubLabel } from './modelSelectionHelpers';

vi.mock('../../api/agentVersionApi', () => ({
  getAgentVersions: vi.fn().mockResolvedValue({ agentType: 'pi', defaultVersion: '1.6.1', availableTags: [], recentVersions: [] }),
}));
vi.mock('../../api/proprApi', () => ({ getOpenCodeModels: vi.fn().mockResolvedValue({ models: [] }) }));
vi.mock('../../api/piModelDiscoveryApi', () => ({ discoverPiModels: vi.fn() }));

beforeEach(() => {
  vi.mocked(discoverPiModels).mockReset();
});

describe('Pi model discovery helpers', () => {
  it('groups discovered models by provider label and filters them', () => {
    const groups = groupPiDiscoveredModels(discovery.models, '');
    expect(groups.map(group => group.label)).toEqual(['OpenAI (ChatGPT subscription)', 'OpenRouter']);
    expect(groupPiDiscoveredModels(discovery.models, 'qwen').flatMap(group => group.models.map(model => model.id)))
      .toEqual(['pi-openrouter/qwen/qwen3-coder']);
    expect(groupPiDiscoveredModels(discovery.models, 'chatgpt luna').flatMap(group => group.models.map(model => model.id)))
      .toEqual(['pi-openai-codex/gpt-6-luna']);
  });

  it('gives discovered Pi models the dynamic llm-<alias>~ label and a readable name', () => {
    const [model] = buildSelectableModels('pi', ['pi-openai-codex/gpt-6-luna']).filter(info => info.id === 'pi-openai-codex/gpt-6-luna');
    expect(model.name).toBe('GPT-6 Luna via OpenAI (ChatGPT subscription)');
    expect(getModelGithubLabel('pi', 'pi', model)).toBe('llm-pi~pi-openai-codex/gpt-6-luna');
    const long = buildSelectableModels('pi', ['pi-openrouter/some-vendor/an-extremely-long-model-name-v2']).find(info => info.id.includes('extremely'))!;
    const label = getModelGithubLabel('pi', 'pi', long);
    expect(label.length).toBeLessThanOrEqual(50);
    expect(label).toMatch(/^llm-pi~.+-[0-9a-z]+$/);
  });
});

describe('AgentConfigModal Pi model discovery', () => {
  it('makes the first enabled ready model the default', async () => {
    vi.mocked(discoverPiModels).mockResolvedValueOnce(discovery);
    const onSave = vi.fn();
    render(<AgentConfigModal agent={{ ...piAgent, supportedModels: [], defaultModel: undefined }}
      existingAliases={[]} onClose={vi.fn()} onSave={onSave} modelsOnly />);
    const openAI = await screen.findByRole('region', { name: 'OpenAI (ChatGPT subscription)' });
    fireEvent.click(within(openAI).getByRole('checkbox', { name: 'Pi GPT-6.2 Astra' }));
    expect(within(openAI).getByRole('radio', { name: 'Set Pi GPT-6.2 Astra as default' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave.mock.calls[0][0]).toMatchObject({ defaultModel: piAgent.defaultModel, supportedModels: [piAgent.defaultModel] });
  });

  it('makes the first enabled model the default before its credentials are confirmed and explains what is missing', async () => {
    vi.mocked(discoverPiModels).mockRejectedValueOnce(new Error('Could not discover models'));
    const onSave = vi.fn();
    render(<AgentConfigModal agent={{ ...piAgent, supportedModels: [], defaultModel: undefined }}
      existingAliases={[]} onClose={vi.fn()} onSave={onSave} modelsOnly />);
    await screen.findByRole('alert');
    const unavailable = screen.getByText('Available after login').closest('details')!;
    unavailable.open = true;
    fireEvent.click(within(unavailable).getByRole('checkbox', { name: 'Pi Claude Opus 5.5', hidden: true }));
    expect(screen.getByRole('radio', { name: 'Set Pi Claude Opus 5.5 as default', hidden: true })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(screen.getByText('Select a default model from a provider with credentials.')).toBeInTheDocument();
    expect(screen.queryByText(/choose a default model/i)).not.toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('makes an unavailable first checkbox selection the default but blocks saving while the probe is pending or failed', async () => {
    let rejectDiscovery!: (error: Error) => void;
    vi.mocked(discoverPiModels).mockImplementationOnce(() => new Promise((_, reject) => { rejectDiscovery = reject; }));
    const onSave = vi.fn();
    render(<AgentConfigModal agent={{ ...piAgent, supportedModels: [], defaultModel: undefined }}
      existingAliases={[]} onClose={vi.fn()} onSave={onSave} modelsOnly refreshPiModels />);
    const unavailable = screen.getByText('Available after login').closest('details')!;
    unavailable.open = true;
    const gemini = () => screen.getByRole('checkbox', { name: 'Pi Gemini 4 Argon' });
    const save = screen.getByRole('button', { name: 'Save Changes' });
    const selectGeminiAndTrySaving = () => {
      fireEvent.click(gemini());
      const radio = screen.getByRole('radio', { name: 'Set Pi Gemini 4 Argon as default' });
      expect(radio).toBeDisabled();
      expect(radio).toBeChecked();
      fireEvent.click(save);
      expect(screen.getByText('Select a default model from a provider with credentials.')).toBeInTheDocument();
      expect(onSave).not.toHaveBeenCalled();
    };

    expect(screen.getByRole('status')).toHaveTextContent('Checking models…');
    selectGeminiAndTrySaving();
    await act(async () => rejectDiscovery(new Error('Could not discover models')));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not discover models');
    fireEvent.click(gemini());
    selectGeminiAndTrySaving();

    vi.mocked(discoverPiModels).mockResolvedValueOnce(discovery);
    fireEvent.click(screen.getByRole('button', { name: 'Discover models' }));
    const openAI = await screen.findByRole('region', { name: 'OpenAI (ChatGPT subscription)' });
    fireEvent.click(within(openAI).getByRole('checkbox', { name: 'Pi GPT-6.2 Astra' }));
    fireEvent.click(save);
    expect(onSave.mock.calls[0][0]).toMatchObject({
      defaultModel: piAgent.defaultModel,
      supportedModels: [argon.id, piAgent.defaultModel],
    });
  });

  it('requires readiness for a first custom model during and after a failed probe', async () => {
    let rejectDiscovery!: (error: Error) => void;
    vi.mocked(discoverPiModels).mockImplementationOnce(() => new Promise((_, reject) => { rejectDiscovery = reject; }));
    const onSave = vi.fn();
    render(<AgentConfigModal agent={{ ...piAgent, supportedModels: [], defaultModel: undefined }}
      existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);

    fireEvent.change(screen.getByLabelText('Pi model provider'), { target: { value: 'google' } });
    const addCustomModel = (model: string) => {
      fireEvent.change(screen.getByLabelText('Pi model', { exact: true }), { target: { value: model } });
      fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    };
    const save = screen.getByRole('button', { name: 'Save Changes' });
    addCustomModel('custom-gemini');
    const customModel = screen.getByRole('checkbox', { name: /Custom Gemini/ });
    const customDefault = screen.getByRole('radio', { name: /Custom Gemini/ });
    expect(customModel).toBeChecked();
    expect(customDefault).toBeDisabled();
    expect(customDefault).toBeChecked();
    fireEvent.click(save);
    expect(screen.getByText('Select a default model from a provider with credentials.')).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();

    await act(async () => rejectDiscovery(new Error('Could not discover models')));
    fireEvent.click(customModel);
    addCustomModel('another-gemini');
    expect(screen.getByRole('radio', { name: /Another Gemini/ })).toBeChecked();
    fireEvent.click(save);
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/^GEMINI_API_KEY/), { target: { value: 'test-draft-key' } });
    expect(screen.getByRole('radio', { name: /Another Gemini/ })).toBeChecked();
    fireEvent.click(save);
    expect(onSave.mock.calls[0][0]).toMatchObject({
      defaultModel: 'pi-google/another-gemini',
      supportedModels: ['pi-google/another-gemini'],
    });
  });

  it('requires new evidence after a refresh starts and preserves the saved default after a failure', async () => {
    let rejectRefresh!: (error: Error) => void;
    vi.mocked(discoverPiModels).mockResolvedValueOnce(googleDiscovery).mockImplementationOnce(
      () => new Promise((_, reject) => { rejectRefresh = reject; }),
    );
    const onSave = vi.fn();
    const props = { agent: keyedAgent, existingAliases: [], onClose: vi.fn(), onSave };
    const { unmount } = render(<AgentConfigModal {...props} modelsOnly />);
    const google = await screen.findByRole('region', { name: 'Google Gemini' });
    fireEvent.click(within(google).getByRole('radio', { name: 'Set Pi Gemini 4 Argon as default' }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh models' }));

    const save = screen.getByRole('button', { name: 'Save Changes' });
    expect(screen.getByRole('status')).toHaveTextContent('Checking models…');
    fireEvent.click(save);
    expect(onSave).not.toHaveBeenCalled();
    await act(async () => rejectRefresh(new Error('Could not discover models')));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not discover models');
    fireEvent.click(save);
    expect(onSave).not.toHaveBeenCalled();

    unmount();
    vi.mocked(discoverPiModels).mockRejectedValueOnce(new Error('Could not discover models'));
    render(<AgentConfigModal {...props} modelsOnly />);
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave.mock.calls[0][0]).toMatchObject({ defaultModel: keyedAgent.defaultModel });
  });

  it('uses the probe for unchanged saved keys and uses edited keys for grouping and default selection', async () => {
    vi.mocked(discoverPiModels).mockResolvedValue(discovery);
    const onSave = vi.fn();
    const agent = {
      ...keyedAgent,
      envVars: { ...keyedAgent.envVars, ANTHROPIC_API_KEY: 'test-saved-anthropic' },
    };
    render(<AgentConfigModal agent={agent} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);

    const codex = await screen.findByRole('region', { name: 'OpenAI (ChatGPT subscription)' });
    const gemini = screen.getByLabelText(/^GEMINI_API_KEY/);
    const defaultName = 'Set Pi Gemini 4 Argon as default';
    const unavailable = screen.getByText('Available after login').closest('details')!;
    expect(screen.queryByRole('region', { name: 'Anthropic' })).not.toBeInTheDocument();
    expect(within(unavailable).getByRole('checkbox', { name: 'Pi Claude Opus 5.5', hidden: true })).not.toBeChecked();
    expect(within(unavailable).getByRole('radio', { name: defaultName, hidden: true })).toBeDisabled();

    fireEvent.click(within(codex).getByRole('checkbox', { name: 'Pi GPT-6.2 Astra' }));
    fireEvent.change(gemini, { target: { value: '  test-saved-key  ' } });
    expect(within(unavailable).getByRole('radio', { name: defaultName, hidden: true })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(gemini, { target: { value: 'test-draft-key' } });
    const google = screen.getByRole('region', { name: 'Google Gemini' });
    expect(within(google).getByRole('radio', { name: defaultName })).toBeChecked();
    fireEvent.change(gemini, { target: { value: 'test-saved-key' } });
    expect(within(unavailable).getByRole('radio', { name: defaultName, hidden: true })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave).not.toHaveBeenCalled();
  });

  it('moves models backed only by a cleared saved key out of the ready list even after refresh', async () => {
    let finishRefresh!: (result: PiModelDiscoveryResult) => void;
    vi.mocked(discoverPiModels).mockResolvedValueOnce(googleDiscovery).mockImplementationOnce(
      () => new Promise(resolve => { finishRefresh = resolve; }),
    );
    const onSave = vi.fn();
    render(<AgentConfigModal agent={keyedAgent} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);

    const google = await screen.findByRole('region', { name: 'Google Gemini' });
    const argonDefault = within(google).getByRole('radio', { name: 'Set Pi Gemini 4 Argon as default' });
    const key = screen.getByLabelText(/^GEMINI_API_KEY/);
    fireEvent.click(argonDefault);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh models' }));
    fireEvent.change(key, { target: { value: '   ' } });
    await act(async () => finishRefresh(googleDiscovery));

    expect(screen.queryByRole('region', { name: 'Google Gemini' })).not.toBeInTheDocument();
    const unavailable = screen.getByText('Available after login').closest('details')!;
    expect(within(unavailable).getByRole('radio', { name: 'Set Pi Gemini 4 Argon as default', hidden: true })).toBeDisabled();
    expect(within(unavailable).getByRole('checkbox', { name: /Gemini Custom/, hidden: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(screen.getByText('Select a default model from a provider with credentials.')).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(key, { target: { value: 'test-replacement' } });
    expect(screen.getByRole('radio', { name: 'Set Pi Gemini 4 Argon as default' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave.mock.calls[0][0]).toMatchObject({ defaultModel: argon.id, envVars: { GEMINI_API_KEY: 'test-replacement' } });
  });

  it('blocks saving a broken existing default during discovery and suggests only a ready replacement', async () => {
    let finishDiscovery!: (result: PiModelDiscoveryResult) => void;
    vi.mocked(discoverPiModels).mockImplementationOnce(() => new Promise(resolve => { finishDiscovery = resolve; }));
    const onSave = vi.fn();
    render(<AgentConfigModal agent={{ ...keyedAgent, defaultModel: argon.id, supportedModels: [argon.id] }}
      existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);

    fireEvent.change(screen.getByLabelText(/^GEMINI_API_KEY/), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave).not.toHaveBeenCalled();
    await act(async () => finishDiscovery({ ...googleDiscovery, models: [argon, discovery.models[1]] }));

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Make Pi GPT-6.2 Astra the default' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave.mock.calls[0][0]).toMatchObject({ defaultModel: piAgent.defaultModel, envVars: undefined });
  });

  it('falls back to a cleared-key provider model only with the credentials message on model removal or a key edit', async () => {
    vi.mocked(discoverPiModels).mockResolvedValue(googleDiscovery);
    const onSave = vi.fn();
    render(<AgentConfigModal agent={keyedAgent} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);
    const codex = await screen.findByRole('region', { name: 'OpenAI (ChatGPT subscription)' });
    fireEvent.change(screen.getByLabelText(/^GEMINI_API_KEY/), { target: { value: '' } });
    fireEvent.click(within(codex).getByRole('checkbox', { name: 'Pi GPT-6.2 Astra' }));
    fireEvent.change(screen.getByLabelText(/^GEMINI_API_KEY/), { target: { value: '   ' } });
    const unavailable = screen.getByText('Available after login').closest('details')!;
    expect(within(unavailable).getByRole('radio', { name: 'Set Pi Gemini 4 Argon as default', hidden: true })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(screen.getByText('Select a default model from a provider with credentials.')).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('keeps a chosen default selected after its key is cleared and another model is enabled', async () => {
    vi.mocked(discoverPiModels).mockResolvedValue(googleDiscovery);
    const onSave = vi.fn();
    render(<AgentConfigModal agent={keyedAgent} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);
    const google = await screen.findByRole('region', { name: 'Google Gemini' });
    const codex = screen.getByRole('region', { name: 'OpenAI (ChatGPT subscription)' });
    const argonDefault = 'Set Pi Gemini 4 Argon as default';
    fireEvent.click(within(google).getByRole('radio', { name: argonDefault }));
    const key = screen.getByLabelText(/^GEMINI_API_KEY/);
    fireEvent.change(key, { target: { value: '' } });
    fireEvent.click(within(codex).getByRole('checkbox', { name: 'GPT-6 Luna' }));

    expect(screen.getByRole('radio', { name: argonDefault, hidden: true })).toBeChecked();
    expect(within(codex).getByRole('radio', { name: 'Set Pi GPT-6.2 Astra as default' })).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(screen.getByText('Select a default model from a provider with credentials.')).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(key, { target: { value: 'test-saved-key' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave.mock.calls[0][0]).toMatchObject({ defaultModel: argon.id });
  });

  it('forgets a chosen default once it is disabled, so re-enabling it makes it automatic', async () => {
    vi.mocked(discoverPiModels).mockResolvedValue(googleDiscovery);
    const onSave = vi.fn();
    render(<AgentConfigModal agent={keyedAgent} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);
    const google = await screen.findByRole('region', { name: 'Google Gemini' });
    fireEvent.click(within(google).getByRole('radio', { name: 'Set Pi Gemini 4 Argon as default' }));
    fireEvent.change(screen.getByLabelText(/^GEMINI_API_KEY/), { target: { value: '' } });
    const argonBox = () => screen.getByRole('checkbox', { name: 'Pi Gemini 4 Argon', hidden: true });
    const codex = screen.getByRole('region', { name: 'OpenAI (ChatGPT subscription)' });
    const astraBox = () => within(codex).getByRole('checkbox', { name: 'Pi GPT-6.2 Astra' });
    [argonBox, astraBox, argonBox, astraBox].forEach(box => fireEvent.click(box()));

    expect(within(codex).getByRole('radio', { name: 'Set Pi GPT-6.2 Astra as default' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave.mock.calls[0][0]).toMatchObject({ defaultModel: piAgent.defaultModel });
  });

  it('moves an automatic default to the only ready model when a provider key is entered', async () => {
    vi.mocked(discoverPiModels).mockResolvedValue(discovery);
    const onSave = vi.fn();
    render(<AgentConfigModal agent={{ ...piAgent, supportedModels: [], defaultModel: undefined }}
      existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);
    await screen.findByRole('region', { name: 'OpenAI (ChatGPT subscription)' });
    const unavailable = screen.getByText('Available after login').closest('details')!;
    unavailable.open = true;
    fireEvent.click(within(unavailable).getByRole('checkbox', { name: 'Pi Claude Opus 5.5', hidden: true }));
    fireEvent.click(within(unavailable).getByRole('checkbox', { name: 'Pi Gemini 4 Argon', hidden: true }));
    expect(screen.getByRole('radio', { name: 'Set Pi Claude Opus 5.5 as default', hidden: true })).toBeChecked();

    fireEvent.change(screen.getByLabelText(/^GEMINI_API_KEY/), { target: { value: 'test-new-key' } });
    expect(screen.getByRole('radio', { name: 'Set Pi Gemini 4 Argon as default', hidden: true })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave.mock.calls[0][0]).toMatchObject({ defaultModel: argon.id });
  });

  it('keeps a discovered provider ready when its stored login survives removal of the saved key', async () => {
    vi.mocked(discoverPiModels).mockResolvedValue({ ...googleDiscovery, providerEnvKeys: {} });
    const onSave = vi.fn();
    render(<AgentConfigModal agent={keyedAgent} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);
    const google = await screen.findByRole('region', { name: 'Google Gemini' });
    fireEvent.change(screen.getByLabelText(/^GEMINI_API_KEY/), { target: { value: '' } });
    fireEvent.click(within(google).getByRole('radio', { name: 'Set Pi Gemini 4 Argon as default' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave.mock.calls[0][0]).toMatchObject({ defaultModel: argon.id, envVars: undefined });
  });

  it('requires all the saved keys referenced by a custom provider', async () => {
    const custom = entry('custom', 'local-model', 'Local Model', '64K');
    vi.mocked(discoverPiModels).mockResolvedValue({
      ...discovery,
      models: [custom, ...discovery.models],
      providers: ['custom', ...discovery.providers],
      providerEnvKeys: { custom: { names: ['CUSTOM_API_KEY', 'CUSTOM_TOKEN'], requireAll: true } },
    });
    const onSave = vi.fn();
    render(<AgentConfigModal agent={{
      ...piAgent, defaultModel: custom.id, supportedModels: [custom.id, piAgent.defaultModel],
      envVars: { CUSTOM_API_KEY: 'test-key', CUSTOM_TOKEN: 'test-token' },
    }} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);

    await screen.findByRole('region', { name: 'Custom' });
    fireEvent.change(screen.getByLabelText(/^CUSTOM_TOKEN/), { target: { value: '' } });
    expect(screen.queryByRole('region', { name: 'Custom' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave).not.toHaveBeenCalled();
  });

  it('uses the current key for defaults even when a refresh returns saved credentials', async () => {
    let finishRefresh!: (result: PiModelDiscoveryResult) => void;
    vi.mocked(discoverPiModels).mockResolvedValueOnce(discovery).mockImplementationOnce(
      () => new Promise(resolve => { finishRefresh = resolve; }),
    );
    const agent = { ...piAgent, defaultModel: piAgent.supportedModels[1] };
    render(<AgentConfigModal agent={agent} existingAliases={[]} onClose={vi.fn()} onSave={vi.fn()} />);
    await screen.findByRole('button', { name: 'Make Pi GPT-6.2 Astra the default' });
    const sonnetKey = screen.getByLabelText(/^ANTHROPIC_API_KEY/);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh models' }));
    fireEvent.change(sonnetKey, { target: { value: 'test-anthropic' } });
    await act(async () => finishRefresh(discovery));

    const anthropic = screen.getByRole('region', { name: 'Anthropic' });
    const sonnetDefault = within(anthropic).getByRole('radio', { name: 'Set Pi Claude Sonnet 5.5 as default' });
    expect(sonnetDefault).toBeEnabled();
    expect(screen.queryByText('Pi Claude Sonnet 5.5 needs a provider login.')).not.toBeInTheDocument();

    const openAI = screen.getByRole('region', { name: 'OpenAI (ChatGPT subscription)' });
    fireEvent.click(within(openAI).getByRole('radio', { name: 'Set Pi GPT-6.2 Astra as default' }));
    fireEvent.click(sonnetDefault);
    expect(sonnetDefault).toBeChecked();

    fireEvent.click(within(openAI).getByRole('radio', { name: 'Set Pi GPT-6.2 Astra as default' }));
    fireEvent.click(within(openAI).getByRole('checkbox', { name: 'Pi GPT-6.2 Astra' }));
    expect(sonnetDefault).toBeChecked();

    // Whitespace no longer provides readiness for the selected provider.
    fireEvent.change(sonnetKey, { target: { value: '   ' } });
    const unavailable = screen.getByText('Available after login').closest('details')!;
    expect(within(unavailable).getByRole('radio', { name: 'Set Pi Claude Sonnet 5.5 as default', hidden: true })).toBeDisabled();
  });

  it('groups discovered models, disables unavailable defaults and offers to switch an existing default', async () => {
    vi.mocked(discoverPiModels).mockResolvedValue(discovery);
    const onSave = vi.fn();
    render(<AgentConfigModal agent={{ ...piAgent, defaultModel: piAgent.supportedModels[1] }}
      existingAliases={[]} onClose={vi.fn()} onSave={onSave} modelsOnly />);

    const codex = await screen.findByRole('region', { name: 'OpenAI (ChatGPT subscription)' });
    expect(discoverPiModels).toHaveBeenCalledWith('pi-1', false);
    expect(within(codex).getByRole('checkbox', { name: 'Pi GPT-6.2 Astra' })).toBeChecked();
    const availableAfterLogin = screen.getByText('Available after login').closest('details')!;
    expect(availableAfterLogin).not.toHaveAttribute('open');
    expect(within(availableAfterLogin).getByRole('radio', { name: 'Set Pi Claude Sonnet 5.5 as default', hidden: true })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Make Pi GPT-6.2 Astra the default' }));
    expect(within(codex).getByRole('radio', { name: 'Set Pi GPT-6.2 Astra as default' })).toBeChecked();

    fireEvent.change(screen.getByLabelText('Filter discovered models'), { target: { value: 'qwen' } });
    expect(screen.queryByRole('checkbox', { name: /^GPT-6 Luna/ })).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /^Qwen3 Coder/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Filter discovered models'), { target: { value: '' } });

    fireEvent.click(within(codex).getByRole('checkbox', { name: /^GPT-6 Luna/ }));
    expect(within(codex).getByText('272K')).toBeInTheDocument();
    expect(screen.queryByText('pi-openai-codex/gpt-6-luna', { exact: true })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave.mock.calls[0][0]).toMatchObject({
      defaultModel: 'pi-openai-codex/gpt-6.2-astra',
      supportedModels: [...piAgent.supportedModels, 'pi-openai-codex/gpt-6-luna'],
    });

    fireEvent.click(screen.getByRole('button', { name: 'Refresh models' }));
    await waitFor(() => expect(discoverPiModels).toHaveBeenLastCalledWith('pi-1', true));
  });

  it('suggests the selected provider’s discovered models and accepts custom IDs', async () => {
    vi.mocked(discoverPiModels).mockResolvedValue(discovery);
    const onSave = vi.fn();
    render(<AgentConfigModal agent={piAgent} existingAliases={[]} onClose={vi.fn()} onSave={onSave} modelsOnly />);
    await screen.findByRole('region', { name: 'OpenAI (ChatGPT subscription)' });
    const input = screen.getByLabelText('Pi model', { exact: true });
    const suggestions = document.getElementById(input.getAttribute('list')!) as HTMLDataListElement;
    expect([...suggestions.options].map(option => option.value)).toContain('GPT-6 Luna');
    fireEvent.change(input, { target: { value: 'GPT-6 Luna' } });
    fireEvent.click(screen.getByRole('button', { name: /^Add$/ }));
    fireEvent.change(input, { target: { value: 'custom-test-model' } });
    fireEvent.click(screen.getByRole('button', { name: /^Add$/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave.mock.calls[0][0].supportedModels).toEqual([
      ...piAgent.supportedModels, 'pi-openai-codex/gpt-6-luna', 'pi-openai-codex/custom-test-model',
    ]);
  });

  it('shows a discovery failure and leaves selected models intact', async () => {
    vi.mocked(discoverPiModels).mockRejectedValue(new Error('Could not discover models'));
    render(<AgentConfigModal agent={piAgent} existingAliases={[]} onClose={vi.fn()} onSave={vi.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not discover models');
    expect(screen.getByRole('checkbox', { name: 'Pi GPT-6.2 Astra' })).toBeChecked();
  });
});
