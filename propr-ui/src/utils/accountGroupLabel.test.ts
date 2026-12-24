import { it, expect } from 'vitest';
import { GROUPABLE_ACCOUNT_PROVIDERS, QUOTA_AWARE_ACCOUNT_PROVIDERS, providerAccountAlias, reservedAccountAlias } from '@propr/shared';
import { accountGroupLabel, accountProviderName, savedSelectionLabel, unavailableAccountName } from './accountGroupLabel';

it('gives every physical provider an intentional stable label, saved alias and unavailable Playground name', () => {
  for (const type of GROUPABLE_ACCOUNT_PROVIDERS) {
    const alias = providerAccountAlias(type);
    const name = accountProviderName(type);
    expect(reservedAccountAlias(alias)).toBe(true);
    expect(accountGroupLabel({alias,type,kind:'provider_group'})).toBe(`${name} accounts (automatic)`);
    expect(accountGroupLabel({alias,type,kind:'direct'})).toBeUndefined();
    expect(savedSelectionLabel(alias)).toBe(`${name} accounts (automatic)`);
    expect(unavailableAccountName(`provider-accounts/${type}`)).toBe(`${name} accounts`);
  }
  expect(GROUPABLE_ACCOUNT_PROVIDERS).toHaveLength(7);
  expect([...QUOTA_AWARE_ACCOUNT_PROVIDERS].sort()).toEqual(['antigravity','claude','codex','grok']);
  expect(reservedAccountAlias('accounts-dot')).toBe(false);
  expect(unavailableAccountName('provider-accounts/dot')).toBe('Unavailable account');
});

it('keeps new automatic provider targets distinct from existing physical pins and absent defaults', async () => {
  const { agentDisplayName, defaultRunner } = await import('../components/Agents/agentPresentation');
  const { buildImplementationAgentOptions, buildAllModelOptions } = await import('../pages/SettingsPage/modelSelectionHelpers');
  const { AGENT_MODELS } = await import('@propr/shared');
  for (const type of GROUPABLE_ACCOUNT_PROVIDERS) {
    const alias = providerAccountAlias(type);
    const model = AGENT_MODELS[type][0]?.id ?? 'fixture-model-one';
    const physical = { alias: `${type}-original`, type, enabled:true, supportedModels:[model], kind:'direct' as const };
    const grouped = { alias, type, enabled:true, supportedModels:[model], kind:'provider_group' as const };
    const label = `${accountProviderName(type)} accounts (automatic)`;
    const options = buildImplementationAgentOptions([physical, grouped]);
    expect(options).toContainEqual({value:alias,label,isRecommended:false});
    expect(options.some(opt => opt.value===physical.alias && opt.label===physical.alias)).toBe(true);
    expect(buildAllModelOptions([physical,grouped]).map(opt=>opt.value)).toEqual([`${physical.alias}:${model}`,`${alias}:${model}`]);
    expect(agentDisplayName(alias,[physical,grouped])).toBe(label);
    expect(defaultRunner([physical],alias)?.label).toBe(`${label} (unavailable)`);
  }
});
