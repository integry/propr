import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getManagedAgentConfigPath } from '@propr/shared';
import AgentConfigModal from './AgentConfigModal';
import { discoverPiModels, type PiModelDiscoveryResult } from '../../api/piModelDiscoveryApi';
import { groupPiDiscoveredModels } from './piAgentFieldsUtils';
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
