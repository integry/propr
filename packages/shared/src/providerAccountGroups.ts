/** Physical coding-agent adapters. Dot has its own connected-worker routing. */
export const GROUPABLE_ACCOUNT_PROVIDERS = ['codex', 'claude', 'antigravity', 'grok', 'opencode', 'vibe', 'pi'] as const;
/** Bundled Agent Tank can prove model-relevant subscription usage for these adapters. */
export const QUOTA_AWARE_ACCOUNT_PROVIDERS: readonly AccountGroupProvider[] = ['codex', 'claude', 'antigravity', 'grok'];
export type AccountGroupProvider = typeof GROUPABLE_ACCOUNT_PROVIDERS[number];

export function isAccountGroupProvider(value: unknown): value is AccountGroupProvider {
  return GROUPABLE_ACCOUNT_PROVIDERS.some(provider => provider === value);
}
export function providerAccountAlias(provider: AccountGroupProvider): string { return `accounts-${provider}`; }

/** Existing aliases are grandfathered. Never allow a saved group selector to become a physical account. */
export function reservedAccountAlias(alias: string): boolean {
  return GROUPABLE_ACCOUNT_PROVIDERS.some(provider => providerAccountAlias(provider) === alias);
}
