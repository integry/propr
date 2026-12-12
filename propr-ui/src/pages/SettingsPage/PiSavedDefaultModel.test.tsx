import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AgentConfigModal from './AgentConfigModal';
import { discoverPiModels } from '../../api/piModelDiscoveryApi';
import { argon, googleDiscovery, keyedAgent, piAgent } from './piModelDiscovery.testUtils';

vi.mock('../../api/agentVersionApi', () => ({
  getAgentVersions: vi.fn().mockResolvedValue({ agentType: 'pi', defaultVersion: '1.6.1', availableTags: [], recentVersions: [] }),
}));
vi.mock('../../api/proprApi', () => ({ getOpenCodeModels: vi.fn().mockResolvedValue({ models: [] }) }));
vi.mock('../../api/piModelDiscoveryApi', () => ({ discoverPiModels: vi.fn() }));

beforeEach(() => {
  vi.mocked(discoverPiModels).mockReset();
});

describe('AgentConfigModal saved Pi default', () => {
  const renderSavedArgonDefaultWithoutKey = async (onSave = vi.fn()) => {
    vi.mocked(discoverPiModels).mockResolvedValue(googleDiscovery);
    render(<AgentConfigModal agent={{ ...keyedAgent, defaultModel: argon.id }} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);
    await screen.findByRole('region', { name: 'Google Gemini' });
    fireEvent.change(screen.getByLabelText(/^GEMINI_API_KEY/), { target: { value: '' } });
    return { onSave, codex: screen.getByRole('region', { name: 'OpenAI (ChatGPT subscription)' }) };
  };

  it('keeps a saved default that stays enabled after its key is cleared and another model is enabled', async () => {
    const { onSave, codex } = await renderSavedArgonDefaultWithoutKey();
    fireEvent.click(within(codex).getByRole('checkbox', { name: 'GPT-6 Luna' }));

    expect(screen.getByRole('radio', { name: 'Set Pi Gemini 4 Argon as default', hidden: true })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(screen.getByText('Select a default model from a provider with credentials.')).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('forgets a saved default once it is disabled, so re-enabling it makes it automatic', async () => {
    const { onSave, codex } = await renderSavedArgonDefaultWithoutKey();
    const argonBox = () => screen.getByRole('checkbox', { name: 'Pi Gemini 4 Argon', hidden: true });
    const astraBox = () => within(codex).getByRole('checkbox', { name: 'Pi GPT-6.2 Astra' });
    [argonBox, astraBox, argonBox, astraBox].forEach(box => fireEvent.click(box()));

    expect(within(codex).getByRole('radio', { name: 'Set Pi GPT-6.2 Astra as default' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave.mock.calls[0][0]).toMatchObject({ defaultModel: piAgent.defaultModel });
  });
});
