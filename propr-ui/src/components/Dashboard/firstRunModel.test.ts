import { describe, expect, it } from 'vitest';
import type { InstanceCatalogAgent } from '@propr/shared';
import { validReadinessCatalog } from '../../hooks/instanceCatalogReadiness';
import { checkableAgents, configKey, explainCheck, hasConfiguredModel } from './firstRunModel';

const direct: InstanceCatalogAgent = { id: 'a', alias: 'my-agent', type: 'codex', enabled: true, defaultModel: 'm', supportedModels: ['m'] };
describe('first-run eligibility and readiness', () => {
  it('only offers enabled direct accounts with a probe identity and a usable default', () => {
    const agents: InstanceCatalogAgent[] = [direct, { ...direct, kind: 'provider_group' }, { ...direct, kind: 'synthetic' },
      { ...direct, id: undefined }, { ...direct, type: undefined }, { ...direct, defaultModel: 'old' }, { ...direct, enabled: false }];
    expect(checkableAgents({ agents, repositories: [] })).toEqual([direct]);
    expect(hasConfiguredModel({ ...direct, defaultModel: '' })).toBe(false);
    expect(hasConfiguredModel({ ...direct, kind: 'synthetic' })).toBe(true);
    expect(configKey({ ...direct, defaultModel: 'different' })).not.toBe(configKey(direct));
  });
  it('distinguishes malformed catalog entries from documented legacy fields', () => {
    expect(validReadinessCatalog({ agents: [{ id: 'a', alias: 'my-agent', enabled: true }], repositories: [] })).toBe(false);
    expect(validReadinessCatalog({ agents: [null], repositories: [] })).toBe(false);
    expect(validReadinessCatalog({ agents: [direct], repositories: [{ name: 'sample/app' }] })).toBe(false);
    expect(validReadinessCatalog({ agents: [{ ...direct, id: undefined, type: undefined }], repositories: [] })).toBe(true);
  });
  it('never applies another agent’s response or mistakes external registration for worker liveness', () => {
    expect(explainCheck(direct, { agentId: 'b', status: 'ready' }).ok).toBe(false);
    const dot = { ...direct, type: 'dot' as const };
    expect(explainCheck(dot, { agentId: 'a', status: 'ready', dotSetupStatus: 'configured' }).ok).toBe(false);
    expect(explainCheck(dot, { agentId: 'a', status: 'ready', dotSetupChecks: {
      mcpHttps: 'verified', workerRegistration: 'verified', workerPolling: 'verified',
    } }).ok).toBe(true);
  });
  it.each(['rate_limit', 'auth_required', 'runtime_unavailable', 'preparation_failed', 'unknown'] as const)(
    'represents %s as unverified, without showing raw provider errors', code => {
      const result = explainCheck(direct, { agentId: 'a', status: 'error', errorCode: code, error: 'private upstream detail' });
      expect(result.ok).toBe(false);
      expect(result.message).not.toContain('private upstream detail');
    },
  );
  it('does not silently poll preparing jobs or confuse disabled with success', () => {
    expect(explainCheck(direct, { agentId: 'a', status: 'preparing' })).toMatchObject({ ok: false, message: expect.stringMatching(/check again/i) });
    expect(explainCheck(direct, { agentId: 'a', status: 'disabled' }).ok).toBe(false);
  });
});
