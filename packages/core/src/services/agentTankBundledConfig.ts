/**
 * The Agent Tank config both bundled paths generate: the Docker probe in
 * `agentTankBundledRunner.ts` and the remote probe in `agentTankRemoteProbe.ts`.
 * One builder keeps the two from drifting apart. In particular neither sets
 * `claudeApi`: Claude is read through its CLI's `/usage` in a pseudo-terminal,
 * Agent Tank's default, like every other provider.
 */

/** One entry of the generated Agent Tank `agents` array. */
export interface BundledAgentTankEntry {
    /** Agent Tank provider key (`claude`, `codex`, `agy`). */
    provider: string;
    /** ProPR alias of the agent whose credentials are mounted for that provider. */
    alias: string;
    /** Container path holding that provider's credentials. */
    configPath: string;
}

/**
 * ONE OF TWO PLACES that know the Agent Tank config file schema (the other is
 * `parseBundledAgentTankOutput`). Verified against integry/agent-tank
 * `src/agent-config.js`: each entry takes `provider` (claude | codex | agy), an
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
