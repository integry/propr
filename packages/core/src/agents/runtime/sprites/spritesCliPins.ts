import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** The checkout whose `Dockerfile.agent` pins the Sprite agent CLIs and whose `scripts/` provisioning uploads. */
export const projectRoot = () => process.env.PROPR_ROOT
    || (existsSync(path.join(process.cwd(), 'Dockerfile.agent')) ? process.cwd() : '/usr/src/app');
const pinNames = ['CLAUDE_CLI_VERSION', 'CODEX_CLI_VERSION', 'ANTIGRAVITY_CLI_VERSION', 'ANTIGRAVITY_CLI_RELEASE_ID', 'ANTIGRAVITY_CLI_SHA512',
    // OpenCode, and Mistral Vibe on its uv-managed Python (the image's uv and interpreter pins).
    'OPENCODE_CLI_VERSION', 'PI_CLI_VERSION', 'VIBE_CLI_VERSION', 'VIBE_PYTHON_VERSION', 'UV_VERSION',
    // Agent Tank, for the bundled usage probe that runs on a Sprite when the instance has no Docker daemon.
    'AGENT_TANK_CLI_VERSION',
    // The static ffmpeg for video previews (Dockerfile.agent's ffmpeg-static stage).
    'FFMPEG_STATIC_VERSION', 'FFMPEG_STATIC_RELEASE', 'FFMPEG_STATIC_ARCHIVE', 'FFMPEG_STATIC_SHA256'] as const;
export type SpritesCliPins = Record<typeof pinNames[number], string>;

const pinsByRoot = new Map<string, SpritesCliPins>();

export function readSpritesCliPins(root = projectRoot()): SpritesCliPins {
    const cached = pinsByRoot.get(root);
    if (cached) return cached;
    const dockerfile = readFileSync(path.join(root, 'Dockerfile.agent'), 'utf8');
    const pins = Object.fromEntries(pinNames.map(name => {
        const value = new RegExp(`^ARG ${name}=([a-zA-Z0-9.+_-]+)$`, 'm').exec(dockerfile)?.[1]
            // UV_VERSION is now an optional build override. The shipped default
            // lives in the literal pinned FROM; a Sprite still installs its tag.
            ?? (name === 'UV_VERSION' ? /^FROM (?:--platform=\S+ )?ghcr\.io\/astral-sh\/uv:([a-zA-Z0-9.+_-]+)@sha256:[a-f0-9]{64} AS uv-pinned$/m.exec(dockerfile)?.[1] : undefined);
        if (!value) throw new Error(`Missing ${name} pin in Dockerfile.agent`);
        return [name, value];
    })) as SpritesCliPins;
    pinsByRoot.set(root, Object.freeze(pins));
    return pins;
}

const setupFiles = ['sprites-agent-setup.sh', 'sprites-launcher.py', 'sprites-mcp-forward.sh', 'gh-wrapper.sh', 'extension-stdio-bridge.mjs',
    'claude-entrypoint.sh', 'codex-entrypoint.sh', 'antigravity-entrypoint.sh', 'opencode-entrypoint.sh', 'vibe-entrypoint.sh',
    'pi-entrypoint.sh', 'pi-credentials.py', 'oauth_refresh_policy.py', 'privileged-post-task.sh', 'task-file-transfer.py', 'opencode-credentials.py',
    'opencode-run.sh', 'vibe-prompt-file-runner.py'];

/**
 * What provisioning uploads next to `sprites-agent-setup.sh`: name on the
 * Sprite and source path. Agent Tank's local upstream fixes travel as
 * `agent-tank.patch`, applied after the pinned install like in Dockerfile.agent.
 */
export function spriteSetupUploads(root = projectRoot()): Array<[string, string]> {
    const uploads: Array<[string, string]> = setupFiles.map(file => [file, path.join(root, 'scripts', file)]);
    const patch = path.join(root, 'patches', `agent-tank-${readSpritesCliPins(root).AGENT_TANK_CLI_VERSION}.patch`);
    if (existsSync(patch)) uploads.push(['agent-tank.patch', patch]);
    return uploads;
}
