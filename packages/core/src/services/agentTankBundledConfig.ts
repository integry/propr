/**
 * The Agent Tank config both bundled paths generate: the Docker probe in
 * `agentTankBundledRunner.ts` and the remote probe in `agentTankRemoteProbe.ts`.
 * One builder keeps the two from drifting apart.
 *
 * The Docker probe hands {@link buildBundledAgentTankConfig}'s output to
 * `scripts/agent-tank-runtime.mjs` inside the agent image, which copies the
 * allowlisted credential files into private homes and turns on `claudeApi`
 * when a Claude account is probed. A Sprite or Fly Machine has no such script
 * (Sprites carry only the CLIs), so the remote probe applies the same policy
 * itself through the constants and {@link buildRuntimeAgentTankConfig} below.
 * `test/agentTankRemoteProbe.test.ts` runs the script and the remote probe on
 * the same stores and requires the same files, modes and config.
 */

/** Use the same budget for starting a bundled probe and joining it during routing. */
export function bundledProbeTimeoutMs(): number {
    const parsed = Number.parseInt(process.env.AGENT_TANK_BUNDLED_TIMEOUT_MS || '', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 120_000;
}

/** One entry of the generated Agent Tank `agents` array. */
export interface BundledAgentTankEntry {
    /** Agent Tank provider key (`claude`, `codex`, `grok`, `agy`, `opencode`). */
    provider: string;
    /** ProPR alias of the agent whose credentials are mounted for that provider. */
    alias: string;
    /** Container path holding that provider's credentials. */
    configPath: string;
}

/** One login input that the bundled probe actually stages for each provider. */
export const AGENT_TANK_LOGIN_FILES: Readonly<Record<string, string>> = Object.freeze({
    claude: '.credentials.json',
    codex: 'auth.json',
    grok: 'auth.json',
    agy: 'antigravity-cli/antigravity-oauth-token',
    opencode: 'auth.json',
});

/**
 * The only files Agent Tank reads per provider, relative to the config home:
 * `PROVIDER_FILES` of `scripts/agent-tank-runtime.mjs`. Sessions, SQLite
 * databases, MCP servers and plugins are never copied.
 */
export const AGENT_TANK_PROVIDER_FILES: Readonly<Record<string, readonly string[]>> = Object.freeze({
    claude: [AGENT_TANK_LOGIN_FILES.claude],
    codex: [AGENT_TANK_LOGIN_FILES.codex],
    grok: [AGENT_TANK_LOGIN_FILES.grok],
    agy: [AGENT_TANK_LOGIN_FILES.agy, 'antigravity-cli/cache/onboarding.json'],
    opencode: [AGENT_TANK_LOGIN_FILES.opencode],
});

/** Keys of `.claude.json` kept for Claude (`CLAUDE_PROFILE_KEYS` of `scripts/agent-tank-runtime.mjs`). */
export const AGENT_TANK_CLAUDE_PROFILE_KEYS: readonly string[] = Object.freeze(['hasCompletedOnboarding', 'lastOnboardingVersion', 'oauthAccount', 'userID']);

/**
 * Onboarding state written for Antigravity when the store has none
 * (`AGY_ONBOARDING` of `scripts/agent-tank-runtime.mjs`). Signed in but
 * without `onboarding.json`, agy opens its first-run wizard (colour scheme,
 * then Terms of Service and data use) instead of its prompt, and Agent Tank
 * fails with "Timeout waiting for process to become ready". A managed login
 * stores only the token, so a store filled by one never has this file.
 */
export const AGENT_TANK_AGY_ONBOARDING: Readonly<{ path: string; content: string }> = Object.freeze({
    path: 'antigravity-cli/cache/onboarding.json',
    content: '{"onboardingComplete":true}',
});

/**
 * Environment the agent image gives Agent Tank and the CLIs it spawns on the
 * Docker path (the image's `ENV` plus the `docker run -e` values) that a
 * remote command started with `env -i` would otherwise lack. Without
 * `AGY_CLI_DISABLE_AUTO_UPDATE`, Antigravity replaces its own binary while
 * Agent Tank waits for its prompt, and the probe fails with "Process exited
 * during spawn".
 */
export const AGENT_TANK_RUNTIME_ENVIRONMENT: Readonly<Record<string, string>> = Object.freeze({
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    PROPR_AGENT_TYPE: 'agent-tank',
});

/**
 * ONE OF TWO PLACES that know the Agent Tank config file schema (the other is
 * `parseBundledAgentTankOutput`). Verified against integry/agent-tank
 * `src/agent-config.js`: each entry takes `provider` (claude | codex | grok | agy), an
 * optional `id`, and a `configPath` that is handed to the CLI as its config
 * home (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CLI_HOME`). If upstream
 * renames keys, change only this function.
 *
 * There is no place in this schema for the ProPR alias, which is why the alias
 * of the account each entry was built from is tracked separately (see
 * `BundledRunResult.aliases`) instead of being recovered from the output.
 */
export function buildBundledAgentTankConfig(entries: BundledAgentTankEntry[]): string {
    return JSON.stringify({
        agents: entries.map(entry => ({
            provider: entry.provider,
            // Pin the id to the provider key so the output map is keyed exactly
            // like the HTTP `/status` response every downstream consumer parses.
            id: entry.provider,
            configPath: entry.configPath,
        })),
        // `--once` already skips the HTTP server; disabling Docker bridge
        // detection stops Agent Tank from shelling out to a `docker` binary that
        // deliberately does not exist inside the agent image.
        dockerAccess: false,
    }, null, 2);
}

/**
 * The config Agent Tank actually runs with: {@link buildBundledAgentTankConfig}
 * after `scripts/agent-tank-runtime.mjs` has prepared it. Like the script, it
 * sets `claudeApi` whenever a Claude account is probed: in these sandboxes
 * the Claude CLI's `/usage` in a pseudo-terminal times out or returns no windows.
 */
export function buildRuntimeAgentTankConfig(entries: BundledAgentTankEntry[]): string {
    const config = JSON.parse(buildBundledAgentTankConfig(entries)) as Record<string, unknown>;
    if (entries.some(entry => entry.provider === 'claude')) config.claudeApi = true;
    return JSON.stringify(config);
}
