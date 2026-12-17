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
    expect(applyCredentialSetup(draft, 'custom').configPath).toBe('/srv/opencode');
  });

  it('resets a provider-specific Add setup without changing an existing-config mode', () => {
    expect(setupAfterAgentTypeChange('custom', 'pi')).toBe('login');
    expect(setupAfterAgentTypeChange('custom', 'vibe')).toBe('login');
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

  it('holds a refused Add draft until it falls back to login or the user explicitly chooses custom', () => {
    const form = { ...config('opencode'), configPath: '/srv/previous-provider' };
    expect(credentialSetupState(form, runtime, { agent: null, setup: 'existing' })).toMatchObject({
      invalidExistingConfig: true, resetRefusedAddSetup: true,
    });
    expect(credentialSetupState(form, runtime, { agent: null, setup: 'custom' })).toMatchObject({
      invalidExistingConfig: false, resetRefusedAddSetup: false,
    });
  });

  it('preserves the pre-existing optional Pi store on Edit', () => {
    const pi = { ...config('pi'), id: 'existing-pi' };
    expect(credentialSetupState(pi, runtime, { agent: pi, setup: 'login' })).toMatchObject({
      invalidExistingConfig: false, resetRefusedAddSetup: false,
    });
    expect(applyCredentialSetup(pi, 'existing')).toBe(pi);
  });
});
