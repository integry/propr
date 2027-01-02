import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import AgentConfigModal from './AgentConfigModal';
import { AGENT_DEFAULTS } from '../../config/modelDefinitions';

vi.mock('../../api/agentVersionApi', () => ({
  getAgentVersions: vi.fn().mockResolvedValue({
    agentType: 'codex', defaultVersion: '0.180.0',
    availableTags: [], recentVersions: [],
  }),
}));

vi.mock('../../api/proprApi', () => ({
  getOpenCodeModels: vi.fn().mockResolvedValue({ models: [] }),
}));

describe('initial Dot provider choice', () => {
  it('starts a preselected new Dot disabled, then enables an untouched local provider draft', () => {
    const onSave = vi.fn();
    render(<AgentConfigModal agent={null} initialType="dot" onboarding existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);
    const enabled = screen.getByRole('checkbox', { name: 'Enabled' });
    expect(enabled).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: /^codex$/i }));
    expect(enabled).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Add Agent & Log In' }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ type: 'codex', enabled: true }), { loginAfterSave: true });
  });

  it('preserves intentionally disabled local and Dot drafts when switching from preselected Dot', () => {
    const onSave = vi.fn();
    render(<AgentConfigModal agent={null} initialType="dot" onboarding existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);
    const enabled = screen.getByRole('checkbox', { name: 'Enabled' });
    fireEvent.click(screen.getByRole('button', { name: /^codex$/i }));
    expect(enabled).toBeChecked();
    fireEvent.click(enabled);
    fireEvent.click(screen.getByRole('button', { name: /^dot$/i }));
    expect(enabled).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: /^codex$/i }));
    expect(enabled).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Add Agent & Log In' }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ type: 'codex', enabled: false }), { loginAfterSave: true });
  });

  it('does not replace an explicit Enabled choice on initially selected Dot', () => {
    render(<AgentConfigModal agent={null} initialType="dot" onboarding existingAliases={[]} onClose={vi.fn()} onSave={vi.fn()} />);
    const enabled = screen.getByRole('checkbox', { name: 'Enabled' });
    fireEvent.click(enabled);
    fireEvent.click(enabled);
    fireEvent.click(screen.getByRole('button', { name: /^codex$/i }));
    expect(enabled).not.toBeChecked();
  });

  it('keeps initially disabled saved Dot disabled when changing its provider', () => {
    render(<AgentConfigModal agent={{
      id: 'dot-disabled', type: 'dot', alias: 'dot-disabled', enabled: false, dockerImage: '', configPath: '',
      supportedModels: AGENT_DEFAULTS.dot.defaultModels,
    }} existingAliases={[]} onClose={vi.fn()} onSave={vi.fn()} />);
    const enabled = screen.getByRole('checkbox', { name: 'Enabled' });
    expect(enabled).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: /^codex$/i }));
    expect(enabled).not.toBeChecked();
  });

});
