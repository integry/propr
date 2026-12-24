import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { bundledModelCatalog } from '@propr/shared';
import { discoverPiModels, type PiModelDiscoveryResult } from '../../api/piModelDiscoveryApi';
import AgentConfigModal from './AgentConfigModal';
import { CatalogInventoryContext } from './CatalogInventoryContext';
import { discovery, piAgent } from './piModelDiscovery.testUtils';

vi.mock('../../api/agentVersionApi', () => ({
  getAgentVersions: vi.fn().mockResolvedValue({ agentType: 'pi', defaultVersion: '1.6.1', availableTags: [], recentVersions: [] }),
}));
vi.mock('../../api/proprApi', () => ({ getOpenCodeModels: vi.fn().mockResolvedValue({ models: [] }) }));
vi.mock('../../api/piModelDiscoveryApi', () => ({ discoverPiModels: vi.fn() }));

describe('installed Pi presets and discovery', () => {
  it('shows new presets during discovery, but requires account evidence for the actual model choice', async () => {
    const shipped = bundledModelCatalog().agents.pi;
    const seed = shipped[0];
    const unlocked = { ...seed, id: 'pi-openai-codex/gpt-fixture-fresh', name: 'Pi Fixture Fresh' };
    const omitted = { ...seed, id: 'pi-openai-codex/gpt-fixture-omitted', name: 'Pi Fixture Omitted' };
    const locked = { ...seed, id: 'pi-anthropic/claude-fixture-locked', name: 'Pi Fixture Locked' };
    let finish!: (result: PiModelDiscoveryResult) => void;
    vi.mocked(discoverPiModels).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const onSave = vi.fn();
    render(<CatalogInventoryContext.Provider value={{ agents: { pi: [...shipped, unlocked, omitted, locked] } }}>
      <AgentConfigModal agent={{ ...piAgent, supportedModels: [], defaultModel: undefined }}
        existingAliases={[]} onClose={vi.fn()} onSave={onSave} modelsOnly />
    </CatalogInventoryContext.Provider>);
    const availableAfterLogin = () => screen.getByText('Available after login').closest('details')!;
    availableAfterLogin().open = true;
    const radio = (name: string) => within(availableAfterLogin()).getByRole('radio', { name: `Set ${name} as default`, hidden: true });
    expect(radio(unlocked.name)).toBeDisabled();
    expect(radio(locked.name)).toBeDisabled();
    const proven = { ...discovery.models[0], id: unlocked.id, model: 'gpt-fixture-fresh', name: unlocked.name };
    await act(async () => finish({ ...discovery, models: [...discovery.models, proven] }));
    const openAI = await screen.findByRole('region', { name: 'OpenAI (ChatGPT subscription)' });
    fireEvent.click(within(openAI).getByRole('checkbox', { name: unlocked.name }));
    expect(within(openAI).getByRole('radio', { name: `Set ${unlocked.name} as default` })).toBeChecked();
    expect(screen.queryByRole('checkbox', { name: omitted.name, hidden: true })).not.toBeInTheDocument();
    expect(radio(locked.name)).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave.mock.calls[0][0]).toMatchObject({ defaultModel: unlocked.id, supportedModels: [unlocked.id] });
    expect(discoverPiModels).toHaveBeenCalledTimes(1);
  });
});
