import { fireEvent, render, screen } from '@testing-library/react';
import { vi, it, expect } from 'vitest';
import AgentModelSelector from './AgentModelSelector';
import type { InstanceCatalogAgent } from '@propr/shared';
import { resolvePlanIssueDefaultSelection } from './planIssueDefaultSelection';

const physical: InstanceCatalogAgent = { alias: 'weekend', type: 'codex', kind: 'direct', enabled: true, supportedModels: ['gpt-6-luna'], defaultModel: 'gpt-6-luna' };

it('retains the unavailable saved group and model without a write on render; replacement is explicit', () => {
  const agentChange = vi.fn(), modelChange = vi.fn();
  const { rerender } = render(<AgentModelSelector agents={[physical]} selectedAgent="accounts-codex" selectedModel="gpt-6.3-astra" onAgentChange={agentChange} onModelChange={modelChange} />);
  expect(screen.getByTitle('Select AI agent')).toHaveValue('accounts-codex');
  expect(screen.getByRole('option', { name: /Codex accounts.*unavailable/ })).toBeDisabled();
  expect(screen.getByTitle('Select model')).toHaveValue('gpt-6.3-astra');
  expect(screen.getByRole('option', { name: /GPT-6.3 Astra.*unavailable/ })).toBeDisabled();
  rerender(<AgentModelSelector agents={[]} selectedAgent="accounts-codex" selectedModel="gpt-6.3-astra" onAgentChange={agentChange} onModelChange={modelChange} />);
  expect(screen.getByTitle('Select AI agent')).toHaveValue('accounts-codex');
  expect(agentChange).not.toHaveBeenCalled(); expect(modelChange).not.toHaveBeenCalled();
  rerender(<AgentModelSelector agents={[physical]} selectedAgent="accounts-codex" selectedModel="gpt-6.3-astra" onAgentChange={agentChange} onModelChange={modelChange} />);
  fireEvent.change(screen.getByTitle('Select AI agent'), { target: { value: 'weekend' } });
  expect(agentChange).toHaveBeenCalledWith('weekend'); expect(modelChange).toHaveBeenCalledWith('gpt-6-luna');
});

it('does not turn a missing group default into the first physical account', () => {
  expect(resolvePlanIssueDefaultSelection([physical], 'accounts-codex')).toEqual({ agentAlias: 'accounts-codex', modelName: null });
});

it('retains explicitly selected model when that model was removed from the group', () => {
  render(<AgentModelSelector agents={[physical, { alias: 'accounts-codex', kind: 'provider_group', type: 'codex', enabled: true, supportedModels: ['gpt-6-luna'] }]} selectedAgent="accounts-codex" selectedModel="gpt-6.3-astra" onAgentChange={vi.fn()} onModelChange={vi.fn()} />);
  expect(screen.getByTitle('Select model')).toHaveValue('gpt-6.3-astra');
  expect(screen.getByRole('option', { name: /GPT-6.3 Astra.*unavailable/ })).toBeDisabled();
});
