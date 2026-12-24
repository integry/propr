/** Only these adapters expose both short- and long-window, account-scoped telemetry. */
export const GROUPABLE_ACCOUNT_PROVIDERS = ['codex', 'claude'] as const;
export type AccountGroupProvider = typeof GROUPABLE_ACCOUNT_PROVIDERS[number];

export function isAccountGroupProvider(value: unknown): value is AccountGroupProvider {
  return GROUPABLE_ACCOUNT_PROVIDERS.some(provider => provider === value);
}
export function providerAccountAlias(provider: AccountGroupProvider): string { return `accounts-${provider}`; }

/** Existing aliases are grandfathered. Never allow a saved group selector to become a physical account. */
export function reservedAccountAlias(alias: string): boolean {
  return GROUPABLE_ACCOUNT_PROVIDERS.some(provider => providerAccountAlias(provider) === alias);
}
