import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getManagedAgentConfigPath } from '@propr/shared';
import AgentConfigModal from './AgentConfigModal';
import { discoverPiModels, type PiModelDiscoveryResult } from '../../api/piModelDiscoveryApi';
import { describePiDiscoveredModelRef, groupPiDiscoveredModels, piModelDetails } from './piAgentFieldsUtils';
import { buildSelectableModels, getModelGithubLabel } from './modelSelectionHelpers';

vi.mock('../../api/agentVersionApi', () => ({
  getAgentVersions: vi.fn().mockResolvedValue({ agentType: 'pi', defaultVersion: '1.6.1', availableTags: [], recentVersions: [] }),
}));
vi.mock('../../api/proprApi', () => ({ getOpenCodeModels: vi.fn().mockResolvedValue({ models: [] }) }));
vi.mock('../../api/piModelDiscoveryApi', () => ({ discoverPiModels: vi.fn() }));

const piAgent = {
  id: 'pi-1', type: 'pi' as const, alias: 'pi', enabled: true, dockerImage: 'propr/agent:test',
  configPath: getManagedAgentConfigPath('pi-1', 'pi'),
  supportedModels: ['pi-openai-codex/gpt-6.2-astra', 'pi-anthropic/claude-sonnet-5-5'],
  defaultModel: 'pi-openai-codex/gpt-6.2-astra',
};

const entry = (provider: string, model: string, shortName: string, contextWindowLabel: string, inCatalog = false) => ({
  id: `pi-${provider}/${model}`, provider, model, name: `Pi ${shortName}`, shortName, contextWindowLabel,
  thinking: true, images: provider !== 'openrouter', githubLabel: `llm-pi~pi-${provider}/${model}`, inCatalog,
});

const discovery: PiModelDiscoveryResult = {
  agentId: 'pi-1',
  models: [
    entry('openai-codex', 'gpt-6-luna', 'GPT 6 Luna', '272K'),
    entry('openai-codex', 'gpt-6.2-astra', 'GPT-6.2 Astra', '1.05M', true),
    entry('openrouter', 'qwen/qwen3-coder', 'Qwen3 Coder', '262K'),
    entry('openrouter', 'mistralai/devstral-2512', 'Devstral 2', '262K', true),
  ],
  providers: ['openai-codex', 'openrouter'],
  catalog: [
    { id: 'pi-anthropic/claude-opus-5-5', provider: 'anthropic', credentialed: false },
    { id: 'pi-anthropic/claude-sonnet-5-5', provider: 'anthropic', credentialed: false },
    { id: 'pi-openai-codex/gpt-6.2-astra', provider: 'openai-codex', credentialed: true },
    { id: 'pi-google/gemini-4-argon', provider: 'google', credentialed: false },
    { id: 'pi-openrouter/mistralai/devstral-2512', provider: 'openrouter', credentialed: true },
  ],
  discoveredAt: '2026-11-28T00:00:00.000Z',
  expiresAt: '2026-11-28T00:05:00.000Z',
  cached: false,
};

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

  it('describes a vendor path and variant in readable words, never as the raw ref', () => {
    expect(describePiDiscoveredModelRef('qwen/qwen3-coder:free')).toBe('Qwen / Qwen3 Coder Free');
    expect(describePiDiscoveredModelRef('mistralai/devstral-2512')).toBe('Mistralai / Devstral 2512');
    expect(describePiDiscoveredModelRef('gpt-6-luna')).toBeUndefined();
  });

  it('marks uncredentialed providers as needing a login and keeps Pi context windows', () => {
    const details = piModelDetails(discovery);
    expect(details['pi-anthropic/claude-opus-5-5']).toEqual({ notice: 'needs login' });
    expect(details['pi-openai-codex/gpt-6-luna']).toEqual({ contextWindow: '272K' });
    expect(details['pi-openai-codex/gpt-6.2-astra']?.notice).toBeUndefined();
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
  it('needs a saved agent before it can discover models', () => {
    render(<AgentConfigModal agent={null} existingAliases={[]} onClose={vi.fn()} onSave={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'pi' }));
    expect(screen.getByRole('button', { name: 'Discover models' })).toBeDisabled();
    expect(discoverPiModels).not.toHaveBeenCalled();
  });

  it('lists discovered models by provider, adds one as pi-<provider>/<model> and flags uncredentialed catalog providers', async () => {
    vi.mocked(discoverPiModels).mockResolvedValue(discovery);
    const onSave = vi.fn();
    render(<AgentConfigModal agent={piAgent} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);

    fireEvent.click(screen.getByRole('button', { name: 'Discover models' }));
    await waitFor(() => expect(discoverPiModels).toHaveBeenCalledWith('pi-1', false));
    const panel = await screen.findByTestId('pi-model-discovery');
    const codex = within(panel).getByRole('region', { name: 'OpenAI (ChatGPT subscription)' });
    expect(within(codex).getByText('GPT 6 Luna')).toBeInTheDocument();
    expect(within(codex).getByRole('button', { name: 'GPT-6.2 Astra added' })).toBeDisabled();
    expect(within(panel).getByText(/No credentials for Anthropic, Google Gemini/)).toBeInTheDocument();
    // Raw model refs stay internal: OpenRouter rows say vendor and model in words.
    for (const model of discovery.models) expect(within(panel).queryByText(model.model)).not.toBeInTheDocument();
    const openRouter = within(panel).getByRole('region', { name: 'OpenRouter' });
    expect(within(openRouter).getByText('Qwen / Qwen3 Coder')).toBeInTheDocument();

    // The catalog models of providers without credentials are flagged in the model list.
    expect(screen.getAllByText('needs login')).toHaveLength(3);

    fireEvent.change(within(panel).getByLabelText('Filter discovered models'), { target: { value: 'qwen' } });
    expect(within(panel).queryByText('GPT 6 Luna')).not.toBeInTheDocument();
    fireEvent.change(within(panel).getByLabelText('Filter discovered models'), { target: { value: '' } });

    const codexAgain = within(panel).getByRole('region', { name: 'OpenAI (ChatGPT subscription)' });
    fireEvent.click(within(codexAgain).getByRole('button', { name: 'Add GPT 6 Luna (OpenAI (ChatGPT subscription))' }));
    expect(within(codexAgain).getByRole('button', { name: 'GPT 6 Luna added' })).toBeDisabled();
    // Added to the model list with its dynamic label and Pi's context window.
    expect(screen.getByText('llm-pi~pi-openai-codex/gpt-6-luna')).toBeInTheDocument();
    expect(screen.getAllByText('272K').length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0].supportedModels).toEqual([...piAgent.supportedModels, 'pi-openai-codex/gpt-6-luna']);

    vi.mocked(discoverPiModels).mockResolvedValue({ ...discovery, cached: false });
    fireEvent.click(within(panel).getByRole('button', { name: 'Refresh models' }));
    await waitFor(() => expect(discoverPiModels).toHaveBeenLastCalledWith('pi-1', true));
  });

  it('shows a discovery failure without changing the models', async () => {
    vi.mocked(discoverPiModels).mockRejectedValue(new Error('Could not discover models'));
    render(<AgentConfigModal agent={piAgent} existingAliases={[]} onClose={vi.fn()} onSave={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Discover models' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not discover models');
    expect(screen.queryByText('needs login')).not.toBeInTheDocument();
  });
});
