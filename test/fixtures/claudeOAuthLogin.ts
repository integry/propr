/** Synthetic Claude credentials: never sourced from a real provider or account. */
export const fixtureClaudeOAuthLogin = (label: string, extra: Record<string, unknown> = {}) => JSON.stringify({
    claudeAiOauth: { accessToken: `fixture-access-${label}`, refreshToken: `fixture-refresh-${label}`, expiresAt: 2_000_000_000_000, ...extra },
});
