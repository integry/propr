import { describe, expect, it } from 'vitest';
import { AGENT_MODELS, AGENT_DEFAULTS } from '../../config/modelDefinitions';
import type { AgentConfig, AgentCliVersionState } from '../../api/proprApi';
import { localEffectiveVersion, modelNeedsUpgrade } from './CatalogInventoryContext';
import { buildStandardSelectableModels, incompatibleDraftModel } from './modelSelectionHelpers';

const saved: AgentConfig = { id: 'a', alias: 'my-codex', type: 'codex', enabled: true, dockerImage: AGENT_DEFAULTS.codex.dockerImage,
  configPath: AGENT_DEFAULTS.codex.configPath, supportedModels: [] };
const state: AgentCliVersionState = { agentId: saved.id, type: saved.type, alias: saved.alias,
  status: 'preparing', configuredVersion: '1.2.0', effectiveVersion: '1.0.0', localCatalogVersion: '1.0.0' };
const model = { ...AGENT_MODELS.codex[0], minAgentVersion: '1.1.0' };
describe('catalog CLI compatibility', () => {
  it('uses the active local version instead of the pending configured one', () => {
    const version = localEffectiveVersion(saved, saved, 'docker', state);
    expect(version).toBe('1.0.0');
    expect(modelNeedsUpgrade(model, version)).toBe(true);
    expect(modelNeedsUpgrade(model, '1.1.0')).toBe(false);
  });
  it('never applies a local version to other runners, rerouted drafts or another agent', () => {
    for (const runtime of [undefined, 'runner-id', 'sprites', 'fly-machines']) expect(localEffectiveVersion(saved, saved, runtime, state)).toBeUndefined();
    expect(localEffectiveVersion(saved, { ...saved, runtime: ['docker', 'other'] }, 'docker', state)).toBeUndefined();
    expect(localEffectiveVersion(saved, { ...saved, runtime: 'docker' }, 'docker', state)).toBeUndefined();
    expect(localEffectiveVersion(saved, { ...saved, type: 'claude' }, 'docker', state)).toBeUndefined();
    expect(localEffectiveVersion(saved, saved, 'docker', { ...state, agentId: 'other' })).toBeUndefined();
    expect(localEffectiveVersion(saved, saved, 'docker', { ...state, localCatalogVersion: undefined })).toBeUndefined();
    expect(modelNeedsUpgrade(model, undefined)).toBe(false);
  });
  it('blocks new draft selections at save time while leaving existing ones untouched', () => {
    const blocked = () => true;
    const existing = { ...saved, supportedModels: [model.id] };
    expect(incompatibleDraftModel([model], [model.id], undefined, existing, blocked)).toBeUndefined();
    expect(incompatibleDraftModel([model], [model.id], undefined, saved, blocked)).toBe(model);
    expect(incompatibleDraftModel([model], [model.id], model.id, existing, blocked)).toBe(model);
    expect(incompatibleDraftModel([model], [model.id], model.id, { ...existing, defaultModel: model.id }, blocked)).toBeUndefined();
  });
  it('only offers the installed provider inventory plus original saved/default/discovered choices', () => {
    const row = { ...model, id: 'gpt-new', name: 'Updated model' };
    const rows = buildStandardSelectableModels('codex', ['discovered'], ['saved'], 'old-default', [row]);
    expect(rows.map(m => m.id)).toEqual([row.id, 'discovered', 'saved', 'old-default']);
    expect(rows[0].name).toBe('Updated model');
  });
});
