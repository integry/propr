import { describe, expect, it } from 'vitest';
import type { AgentExecutionRuntimeCapability } from '@propr/shared';
import {
  applyCredentialSetup,
  credentialSetupConfigPath,
  credentialSetupState,
  createNewAgentFormData,
  setupAfterAgentTypeChange,
  validCustomConfigPath,
  type AgentFormData,
} from './agentCredentialSetupUtils';
import { AGENT_DEFAULTS } from '../../config/modelDefinitions';

const runtime = {
  existingConfigRefusals: { opencode: 'No default OpenCode config', pi: 'No default Pi config' },
} as AgentExecutionRuntimeCapability;
const config = (type: 'opencode' | 'pi'): AgentFormData => ({
  ...createNewAgentFormData(), type, configPath: AGENT_DEFAULTS[type].configPath,
});

describe('remote existing config setup', () => {
  it.each(['', '  ', '~/.config/opencode', 'somewhere', '/', '//', '/srv/../', '/srv:other', '/srv/one\nnext'])(
    'does not submit %j as a custom worker directory', path => {
      expect(validCustomConfigPath(path)).toBe(false);
      expect(credentialSetupState({ ...config('opencode'), configPath: path }, runtime,
        { agent: null, setup: 'custom' }).invalidExistingConfig).toBe(true);
    },
  );

  it('switches from a stock path to blank, preserves a valid custom path and trims it before submit', () => {
    const defaults = config('opencode');
    expect(credentialSetupConfigPath(defaults, 'custom')).toBe('');
    const draft = { ...defaults, configPath: '   /srv/opencode   ' };
    expect(credentialSetupConfigPath(draft, 'custom')).toBe(draft.configPath);
    expect(credentialSetupState(draft, runtime, { agent: null, setup: 'custom' }).invalidExistingConfig).toBe(false);
    expect(applyCredentialSetup(draft, 'custom', undefined).configPath).toBe('/srv/opencode');
  });

  it('resets a provider-specific Add setup without changing an existing-config mode', () => {
    expect(setupAfterAgentTypeChange('custom', 'pi')).toBe('login');
    expect(setupAfterAgentTypeChange('custom', 'vibe')).toBe('login');
    expect(setupAfterAgentTypeChange('api-key', 'opencode')).toBe('login');
    expect(setupAfterAgentTypeChange('existing', 'opencode')).toBe('existing');
  });

  it('keeps unresolved active stock choices blocked but permits disabled and models-only edits', () => {
    const agent = { ...config('opencode'), id: 'existing' };
    const check = (form: AgentFormData, modelsOnly = false) => credentialSetupState(form, runtime,
      { agent, setup: 'login', modelsOnly }).invalidExistingConfig;
    expect(check(agent)).toBe(true);
    expect(check({ ...agent, enabled: false })).toBe(false);
    expect(check(agent, true)).toBe(false);
    expect(check({ ...agent, configPath: '/srv/opencode' })).toBe(false);
  });

  it('preserves Pi optional-store edits and never carries an unselected new key', () => {
    const pi = { ...config('pi'), id: 'existing-pi', envVars: { OPENROUTER_API_KEY: 'synthetic-saved-key' } };
    expect(credentialSetupState(pi, runtime, { agent: pi, setup: 'login' }).invalidExistingConfig).toBe(false);
    const draftKey = { name: 'ANTHROPIC_API_KEY', value: 'synthetic-draft-key' };
    expect(applyCredentialSetup(pi, 'existing', draftKey)).toBe(pi);
    expect(applyCredentialSetup(pi, 'api-key', { name: 'UNRECOGNIZED_VAR', value: 'synthetic' })).toBe(pi);
    expect(applyCredentialSetup(pi, 'api-key', draftKey).envVars).toEqual({ ...pi.envVars, [draftKey.name]: draftKey.value });
  });
});
