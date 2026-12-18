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

import { getOpenCodeModels } from '../../api/proprApi';

describe('OpenCode model discovery in AgentConfigModal', () => {
  it('explains unavailable OpenCode discovery by the model picker and recovers on retry', async () => {
    const discover = vi.mocked(getOpenCodeModels);
    const dynamicModelId = 'opencode-openai/gpt-5.5-fast';
    const model = buildSelectableModels('opencode', [dynamicModelId], false)[0];
    discover.mockRejectedValueOnce(new Error('No local Docker daemon and no supported remote runtime are available to list OpenCode models.'));
    discover.mockResolvedValueOnce({ models: [dynamicModelId] });
    render(<AgentConfigModal
      agent={{ id: 'existing', type: 'opencode', alias: 'my-opencode', enabled: true,
        dockerImage: 'propr/agent:latest', configPath: '~/.config/opencode',
        supportedModels: AGENT_DEFAULTS.opencode.defaultModels, defaultModel: AGENT_DEFAULTS.opencode.defaultModels[0] }}
      existingAliases={[]} onClose={vi.fn()} onSave={vi.fn()}
    />);
    expect(await screen.findByText(/No local Docker daemon.*Built-in models are still available/)).toBeVisible();
    expect(screen.getByRole('table', { name: 'Supported models' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Retry model discovery' }));
    expect(await screen.findByRole('checkbox', { name: model.name })).toBeVisible();
    expect(screen.queryByText(/No local Docker daemon/)).not.toBeInTheDocument();
    expect(discover).toHaveBeenLastCalledWith('existing');
  });
});
