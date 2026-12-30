import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_DEFAULTS } from '@propr/shared';
import {
    AGENT_IMAGE_NAME,
    AGENT_TYPES,
    DEFAULT_AGENT_DOCKER_IMAGES,
    DEFAULT_AGENT_EXECUTION_TIMEOUT_MS
} from '../packages/core/src/agents/constants.js';
import { CONTAINER_CONFIG_PATHS } from '../packages/core/src/agents/types.js';
import { AGENT_CLI_PACKAGES, AGENT_CLI_TAGS, AGENT_DEFAULT_VERSIONS } from '../packages/core/src/agents/version/types.js';
import { computeContentHash, findAgentCliVersionConflicts, generateAgentBundleImageTag, getAvailableVersions, getDefaultAgentCliVersionMatrix, resolveVersion } from '../packages/core/src/agents/version/versionService.js';
import { clearNpmCache } from '../packages/core/src/agents/version/npmClient.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
    globalThis.fetch = originalFetch;
    clearNpmCache();
});

/**
 * Run the real build script against a sandbox copy of the repository so the
 * bundled Agent Tank version guard executes for real without reaching Docker,
 * the notices generator or this repository's launcher manifest (`--only none`
 * selects no image to build).
 */
function runBuildImagesGuard(
    options: { agentTankVersion?: string; dockerfile?: (content: string) => string } = {}
): { status: number | null; stdout: string; stderr: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-tank-pin-'));
    try {
        fs.mkdirSync(path.join(root, 'scripts'));
        fs.mkdirSync(path.join(root, 'docker', 'launcher'), { recursive: true });
        fs.copyFileSync('scripts/build-images.sh', path.join(root, 'scripts', 'build-images.sh'));
        const dockerfile = fs.readFileSync('Dockerfile.agent', 'utf8');
        fs.writeFileSync(
            path.join(root, 'Dockerfile.agent'),
            options.dockerfile ? options.dockerfile(dockerfile) : dockerfile
        );
        fs.writeFileSync(
            path.join(root, 'package.json'),
            JSON.stringify({ name: 'propr-build-guard-sandbox', version: '0.0.0-test', license: 'Apache-2.0' })
        );

        const env: NodeJS.ProcessEnv = { ...process.env, GIT_SHA: 'nogit' };
        if (options.agentTankVersion) {
            env.AGENT_TANK_CLI_VERSION = options.agentTankVersion;
        } else {
            delete env.AGENT_TANK_CLI_VERSION;
        }

        const result = spawnSync('bash', ['scripts/build-images.sh', '--only', 'none'], {
            cwd: root,
            encoding: 'utf8',
            env
        });
        return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

describe('agent version management', () => {
    test('bundled CLI versions agree across the installer, image labels and runtime defaults', () => {
        const dockerfile = fs.readFileSync(new URL('../Dockerfile.agent', import.meta.url), 'utf8');
        const build = fs.readFileSync(new URL('../scripts/build-images.sh', import.meta.url), 'utf8');
        for (const agent of ['antigravity', 'opencode', 'grok'] as const) {
            const key = `${agent.toUpperCase()}_CLI_VERSION`;
            const version = AGENT_DEFAULTS[agent].defaultCliVersion;
            assert.strictEqual(AGENT_DEFAULT_VERSIONS[agent], version);
            const pins = [...dockerfile.matchAll(new RegExp(`^ARG ${key}=(.+)$`, 'gm'))];
            assert.deepStrictEqual(pins.map(match => match[1]), [version, version]);
            assert.ok(build.includes(`${key}="\${${key}:-${version}}"`));
        }
        assert.ok(dockerfile.includes(`ARG GROK_CLI_PINNED_VERSION=${AGENT_DEFAULT_VERSIONS.grok}\n`));
    });

    test('includes OpenCode in core agent configuration constants', () => {
        assert.ok(AGENT_TYPES.includes('opencode'));
        assert.strictEqual(CONTAINER_CONFIG_PATHS.opencode, '/home/node/.config/opencode');
        assert.strictEqual(AGENT_DEFAULTS.opencode.configPath, '~/.config/opencode');
        assert.strictEqual(AGENT_DEFAULTS.opencode.npmPackage, '@opencode/cli');
        assert.strictEqual(AGENT_CLI_PACKAGES.opencode, '@opencode/cli');
        assert.deepStrictEqual(AGENT_CLI_TAGS.opencode, ['latest', 'beta', 'dev']);
        assert.strictEqual(AGENT_DEFAULTS.opencode.defaultCliVersion, '2.7.0');
        assert.strictEqual(AGENT_DEFAULT_VERSIONS.opencode, '2.7.0');
        assert.strictEqual(AGENT_IMAGE_NAME, 'propr/agent');
        assert.strictEqual(DEFAULT_AGENT_DOCKER_IMAGES.opencode, 'propr/agent:latest');
    });

    test('resolves OpenCode dist tags against the @opencode/cli npm package', async () => {
        let fetchedUrl = '';
        globalThis.fetch = (async (input: string | URL | Request) => {
            fetchedUrl = input.toString();
            return new Response(JSON.stringify({
                name: '@opencode/cli',
                'dist-tags': { latest: '9.8.7' },
                versions: { '9.8.7': { name: '@opencode/cli', version: '9.8.7' } },
                time: { '9.8.7': '2026-05-29T00:00:00.000Z' }
            }), {
                status: 200,
                headers: { 'content-type': 'application/json' }
            });
        }) as typeof fetch;

        const resolved = await resolveVersion('opencode', 'tag', 'latest');

        assert.strictEqual(resolved, '9.8.7');
        assert.match(fetchedUrl, /\/@opencode%2Fcli$/);
    });

    test('bundles the Pi CLI in the agent image version matrix', () => {
        assert.ok((AGENT_TYPES as readonly string[]).includes('pi'));
        assert.strictEqual(AGENT_CLI_PACKAGES.pi, '@earendil-works/pi-coding-agent');
        assert.deepStrictEqual(AGENT_CLI_TAGS.pi, ['latest']);
        assert.strictEqual(AGENT_DEFAULT_VERSIONS.pi, '1.12.0');
        assert.strictEqual(getDefaultAgentCliVersionMatrix().pi, '1.12.0');
    });

    test('resolves Pi versions against the scoped npm package', async () => {
        const fetchedUrls: string[] = [];
        globalThis.fetch = (async (input: string | URL | Request) => {
            fetchedUrls.push(input.toString());
            return new Response(JSON.stringify({
                name: '@earendil-works/pi-coding-agent',
                'dist-tags': { latest: '1.12.0' },
                versions: {
                    '1.11.0': { name: '@earendil-works/pi-coding-agent', version: '1.11.0' },
                    '1.12.0': { name: '@earendil-works/pi-coding-agent', version: '1.12.0' }
                },
                time: { '1.11.0': '2026-12-21T00:00:00.000Z', '1.12.0': '2026-12-25T00:00:00.000Z' }
            }), { status: 200, headers: { 'content-type': 'application/json' } });
        }) as typeof fetch;

        assert.strictEqual(await resolveVersion('pi', 'default'), '1.12.0');
        assert.strictEqual(await resolveVersion('pi', 'tag', 'latest'), '1.12.0');
        assert.strictEqual(await resolveVersion('pi', 'specific', '1.11.0'), '1.11.0');
        assert.ok(fetchedUrls.length > 0);
        for (const url of fetchedUrls) assert.match(url, /\/@earendil-works%2Fpi-coding-agent$/);

        const available = await getAvailableVersions('pi');
        assert.strictEqual(available.packageName, '@earendil-works/pi-coding-agent');
        assert.strictEqual(available.defaultVersion, '1.12.0');
        assert.deepStrictEqual(available.availableTags, [{ tag: 'latest', version: '1.12.0' }]);
    });

    test('the Pi CLI version is part of the unified bundle image tag', () => {
        const versions = getDefaultAgentCliVersionMatrix();
        const before = generateAgentBundleImageTag(versions, 'abc123');
        versions.pi = '1.7.0';
        assert.notStrictEqual(generateAgentBundleImageTag(versions, 'abc123'), before);
    });

    test('reports conflicting CLI versions among enabled aliases of one agent type', () => {
        const conflicts = findAgentCliVersionConflicts([
            { type: 'claude', alias: 'claude-stable', cliVersionResolved: '2.1.220', enabled: true },
            { type: 'claude', alias: 'claude-next', cliVersionResolved: '2.2.0', enabled: true },
            { type: 'codex', alias: 'codex', cliVersionResolved: '1.0.0', enabled: true }
        ]);

        assert.strictEqual(conflicts.length, 1);
        assert.strictEqual(conflicts[0].agentType, 'claude');
        assert.deepStrictEqual(conflicts[0].aliases, ['claude-stable', 'claude-next']);
        assert.deepStrictEqual([...conflicts[0].versions].sort(), ['2.1.220', '2.2.0']);
    });

    test('ignores disabled aliases and matching versions when detecting conflicts', () => {
        assert.deepStrictEqual(findAgentCliVersionConflicts([
            { type: 'claude', alias: 'claude-stable', cliVersionResolved: '2.1.220', enabled: true },
            { type: 'claude', alias: 'claude-old', cliVersionResolved: '2.0.0', enabled: false },
            { type: 'claude', alias: 'claude-copy', cliVersionResolved: '2.1.220', enabled: true }
        ]), []);
    });

    test('generates unified bundle image tags', () => {
        const versions = getDefaultAgentCliVersionMatrix();
        versions.opencode = '2.4.2';
        assert.match(generateAgentBundleImageTag(versions, 'abc123'), /^propr\/agent:bundle-[0-9a-f]{12}-abc123$/);
    });

    test('keeps agent image build fallbacks aligned with core metadata', () => {
        const agentDockerfile = fs.readFileSync('Dockerfile.agent', 'utf8');
        const buildScript = fs.readFileSync('scripts/build-images.sh', 'utf8');

        assert.match(agentDockerfile, new RegExp(`^ARG OPENCODE_CLI_VERSION=${AGENT_DEFAULT_VERSIONS.opencode}$`, 'm'));
        assert.match(agentDockerfile, new RegExp(`^ARG VIBE_CLI_VERSION=${AGENT_DEFAULT_VERSIONS.vibe}$`, 'm'));
        const rootPackage = JSON.parse(fs.readFileSync('package.json', 'utf8'));
        const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
        assert.strictEqual(rootPackage.dependencies['@anthropic-ai/claude-code'], AGENT_DEFAULT_VERSIONS.claude);
        assert.strictEqual(lock.packages['node_modules/@anthropic-ai/claude-code'].version, AGENT_DEFAULT_VERSIONS.claude);
        const piPins = [...agentDockerfile.matchAll(/^ARG PI_CLI_VERSION=(.+)$/gm)].map(match => match[1]);
        assert.strictEqual(piPins.length, 2, 'the pi-cli stage and the final stage both pin PI_CLI_VERSION');
        assert.deepStrictEqual(new Set(piPins), new Set([AGENT_DEFAULT_VERSIONS.pi]));
        assert.match(agentDockerfile, /npm install -g "@earendil-works\/pi-coding-agent@\$\{PI_CLI_VERSION\}"/);
        assert.match(agentDockerfile, /^COPY --from=pi-cli \/usr\/local\/lib\/node_modules\/@earendil-works /m);
        assert.match(agentDockerfile, /dev\.propr\.agent\.pi\.version="\$\{PI_CLI_VERSION\}"/);
        for (const flag of ['--mode', '--print', '--model', '--thinking', '--tools', '--no-builtin-tools', '--session-dir', '--no-approve']) {
            assert.ok(agentDockerfile.includes(` ${flag} `) || agentDockerfile.includes(` ${flag};`), `Dockerfile.agent must verify pi --help lists ${flag}`);
        }
        assert.match(buildScript, new RegExp(`^PI_CLI_VERSION="\\$\\{PI_CLI_VERSION:-${AGENT_DEFAULT_VERSIONS.pi}\\}"$`, 'm'));
        assert.match(buildScript, /"--build-arg" "PI_CLI_VERSION=\$PI_CLI_VERSION"/);
        assert.match(buildScript, new RegExp(`^CLAUDE_CLI_VERSION="\\$\\{CLAUDE_CLI_VERSION:-${AGENT_DEFAULT_VERSIONS.claude}\\}"$`, 'm'));
        assert.match(buildScript, new RegExp(`^CODEX_CLI_VERSION="\\$\\{CODEX_CLI_VERSION:-${AGENT_DEFAULT_VERSIONS.codex}\\}"$`, 'm'));
    });

    test('pins the bundled Agent Tank version identically in the Dockerfile and the build script', () => {
        const agentDockerfile = fs.readFileSync('Dockerfile.agent', 'utf8');
        const buildScript = fs.readFileSync('scripts/build-images.sh', 'utf8');

        const pinned = agentDockerfile.match(/^ARG AGENT_TANK_CLI_VERSION=(\d+\.\d+\.\d+)$/m)?.[1];
        assert.ok(pinned, 'Dockerfile.agent must pin ARG AGENT_TANK_CLI_VERSION');
        assert.match(buildScript, new RegExp(`^AGENT_TANK_CLI_VERSION="\\$\\{AGENT_TANK_CLI_VERSION:-${pinned}\\}"$`, 'm'));
    });

    test('changing the pinned Agent Tank version changes the generated bundle image tag', () => {
        // Only the Dockerfile literal feeds the content hash, which is exactly
        // why the build script default must never drift from it.
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-bundle-tag-'));
        const dockerfile = fs.readFileSync('Dockerfile.agent', 'utf8');
        const versions = getDefaultAgentCliVersionMatrix();

        fs.writeFileSync(path.join(root, 'Dockerfile.agent'), dockerfile);
        const before = generateAgentBundleImageTag(versions, computeContentHash(root));

        fs.writeFileSync(
            path.join(root, 'Dockerfile.agent'),
            dockerfile.replace(/ARG AGENT_TANK_CLI_VERSION=\d+\.\d+\.\d+/g, 'ARG AGENT_TANK_CLI_VERSION=9.9.9')
        );
        const after = generateAgentBundleImageTag(versions, computeContentHash(root));

        assert.notStrictEqual(before, after);
        fs.rmSync(root, { recursive: true, force: true });
    });

    test('refuses to build the agent image with an Agent Tank version the Dockerfile does not pin', () => {
        // The Agent Tank version reaches the bundle tag only through the
        // Dockerfile literal, so an environment override would install a
        // different binary and still produce the byte-identical tag.
        const mismatch = runBuildImagesGuard({ agentTankVersion: '9.9.9' });

        assert.notStrictEqual(mismatch.status, 0);
        assert.match(mismatch.stderr, /AGENT_TANK_CLI_VERSION=9\.9\.9 does not match the Dockerfile\.agent pin \(\d+\.\d+\.\d+\)/);
        assert.doesNotMatch(mismatch.stdout, /agent tag:/);

        // Every stage's pin is checked, so a Dockerfile whose final-stage ARG
        // drifts from the installing stage is rejected too - the label would
        // otherwise advertise a version the image does not carry.
        const drifted = runBuildImagesGuard({
            dockerfile: content => content.replace(/ARG AGENT_TANK_CLI_VERSION=(\d+\.\d+\.\d+)$/m, 'ARG AGENT_TANK_CLI_VERSION=9.9.9')
        });
        assert.notStrictEqual(drifted.status, 0);
        assert.match(drifted.stderr, /does not match the Dockerfile\.agent pin/);

        // The pinned version itself still builds: the guard rejects drift, not
        // the supported way of setting the variable.
        const pinned = runBuildImagesGuard({
            agentTankVersion: fs.readFileSync('Dockerfile.agent', 'utf8').match(/^ARG AGENT_TANK_CLI_VERSION=(\d+\.\d+\.\d+)$/m)?.[1]
        });
        assert.strictEqual(pinned.status, 0);
        assert.match(pinned.stdout, /agent tag: {2}bundle-/);
    });

    test('defaults every coding agent task execution to 24 hours', () => {
        const envExample = fs.readFileSync('.env.example', 'utf8');
        const timeoutEnvVars = [
            'CLAUDE_TIMEOUT_MS',
            'CODEX_TIMEOUT_MS',
            'ANTIGRAVITY_TIMEOUT_MS',
            'OPENCODE_TIMEOUT_MS',
            'VIBE_TIMEOUT_MS'
        ];
        const agentSources = [
            'packages/core/src/agents/impl/ClaudeAgent.ts',
            'packages/core/src/agents/impl/CodexAgent.ts',
            'packages/core/src/agents/impl/AntigravityAgent.ts',
            'packages/core/src/agents/impl/OpenCodeAgent.ts',
            'packages/core/src/agents/impl/VibeAgent.ts',
            'packages/core/src/claude/claudeService.ts'
        ];

        assert.strictEqual(DEFAULT_AGENT_EXECUTION_TIMEOUT_MS, 86_400_000);
        for (const envVar of timeoutEnvVars) {
            assert.match(envExample, new RegExp(`^${envVar}=86400000$`, 'm'));
        }
        for (const sourcePath of agentSources) {
            assert.match(
                fs.readFileSync(sourcePath, 'utf8'),
                /DEFAULT_AGENT_EXECUTION_TIMEOUT_MS/,
                `${sourcePath} should use the shared task execution timeout`
            );
        }
    });

    test('uses Debian/glibc package management for the unified agent image', () => {
        const agentDockerfile = fs.readFileSync('Dockerfile.agent', 'utf8');

        assert.match(agentDockerfile, /^ARG AGENT_PLATFORM=linux\/amd64$/m);
        assert.match(agentDockerfile, /^ARG AGENT_NODE_DEFAULT_VERSION=22\.\d+\.\d+$/m);
        assert.match(agentDockerfile, /^FROM --platform=\$\{AGENT_PLATFORM\} node:22\.\d+\.\d+-bookworm-slim@sha256:[a-f0-9]{64} AS node-pinned$/m);
        assert.match(agentDockerfile, /^FROM --platform=\$\{AGENT_PLATFORM\} scratch AS final$/m);
        assert.match(agentDockerfile, /https:\/\/cli\.github\.com\/packages stable main/);
        assert.match(agentDockerfile, /^ARG GITHUBCLI_KEYRING_SHA256=[0-9a-f]{64}$/m);
        assert.match(agentDockerfile, /^ARG CURL_VERSION_PREFIX=/m);
        assert.match(agentDockerfile, /apt_version_arg\(\) /);
        assert.match(agentDockerfile, /gh_apt="\$\(apt_version_arg gh "\$GH_VERSION_PREFIX" true\)"/);
        assert.doesNotMatch(agentDockerfile, /apt_version_arg util-linux "\$UTIL_LINUX_VERSION_PREFIX"/);
        assert.doesNotMatch(agentDockerfile, /setpriv --version/);
        assert.doesNotMatch(agentDockerfile, /\bNOPASSWD\b/);
        assert.match(agentDockerfile, /link_npm_bin @anthropic-ai\/claude-code claude/);
        assert.match(agentDockerfile, /link_npm_bin @openai\/codex codex/);
        assert.match(agentDockerfile, /ln -sf \/opt\/opencode\/bin\/opencode \/usr\/local\/bin\/opencode/);
        assert.match(agentDockerfile, /ln -sf \/home\/node\/\.local\/bin\/agy \/usr\/local\/bin\/agy/);
        assert.match(agentDockerfile, /FROM agent-base AS claude-cli/);
        assert.match(agentDockerfile, /FROM agent-base AS codex-cli/);
        assert.match(agentDockerfile, /FROM agent-base AS antigravity-cli/);
        assert.match(agentDockerfile, /FROM agent-base AS opencode-cli/);
        assert.match(agentDockerfile, /FROM agent-base AS vibe-cli/);
        assert.doesNotMatch(agentDockerfile, /\bapk add\b/);
    });

    test('launches ownership-repairing agent entrypoints as root before dropping privileges', () => {
        const claudeDockerArgs = fs.readFileSync('packages/core/src/agents/impl/utils/dockerArgsBuilder.ts', 'utf8');
        const codexDockerArgs = fs.readFileSync('packages/core/src/agents/impl/utils/codexDockerArgsBuilder.ts', 'utf8');
        const antigravityDockerArgs = fs.readFileSync('packages/core/src/agents/impl/utils/antigravityDockerArgsBuilder.ts', 'utf8');

        for (const [name, source] of Object.entries({ claudeDockerArgs, codexDockerArgs, antigravityDockerArgs })) {
            assert.match(source, /capAdd: \['CHOWN'\]/, `${name} should grant CHOWN for mounted config repair`);
            assert.match(source, /user: '0:0'/, `${name} should start as root so the entrypoint can repair config ownership`);
        }
    });

    test('shared agent entrypoint recognizes raw dispatcher commands', () => {
        const entrypoint = fs.readFileSync('scripts/agent-entrypoint.sh', 'utf8');
        const vibeAgent = fs.readFileSync('packages/core/src/agents/impl/VibeAgent.ts', 'utf8');
        const vibeDockerEnvironment = fs.readFileSync('packages/core/src/agents/impl/utils/vibeDockerEnvironment.ts', 'utf8');

        assert.match(entrypoint, /opencode-run\|\/usr\/local\/bin\/opencode-run\) agent_type=opencode/);
        assert.match(entrypoint, /\/home\/node\/antigravity-entrypoint\.sh/);
        assert.match(entrypoint, /exec "\$1" "\$\{@:2\}"/);
        assert.match(entrypoint, /bash\|sh\|\/bin\/bash\|\/bin\/sh/);
        assert.match(vibeAgent, /import \{ buildVibeDockerEnvVars(, [^}]+)? \} from '\.\/utils\/vibeDockerEnvironment\.js'/);
        assert.match(vibeAgent, /const envVars = buildVibeDockerEnvVars\(this\.config,/);
        assert.match(vibeAgent, /assembleVibeRunSpec\(\{[\s\S]*\benvVars\b[\s\S]*\}\)/);
        assert.match(vibeDockerEnvironment, /envVars\.push\('-e', 'PROPR_AGENT_TYPE=vibe'\)/);
    });

    test('records proprietary release artifact provenance in the unified agent image', () => {
        const agentDockerfile = fs.readFileSync('Dockerfile.agent', 'utf8');

        assert.match(agentDockerfile, /antigravity-cli\.source/);
        assert.match(agentDockerfile, /antigravity-cli\.sha512/);
        assert.match(agentDockerfile, /antigravity-cli\.version/);
    });

    test('returns OpenCode package tags and default version metadata', async () => {
        globalThis.fetch = (async () => new Response(JSON.stringify({
            name: '@opencode/cli',
            'dist-tags': { latest: '2.7.0', beta: '0.0.0-beta-19507', dev: '0.0.0-dev-1359' },
            versions: {
                '2.7.0': { name: '@opencode/cli', version: '2.7.0' },
                '2.5.1': { name: '@opencode/cli', version: '2.5.1' }
            },
            time: {
                '2.7.0': '2026-12-29T08:43:09.858Z',
                '2.5.1': '2026-06-25T00:00:00.000Z'
            }
        }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
        })) as typeof fetch;

        const metadata = await getAvailableVersions('opencode');

        assert.strictEqual(metadata.agentType, 'opencode');
        assert.strictEqual(metadata.packageName, '@opencode/cli');
        assert.strictEqual(metadata.defaultVersion, '2.7.0');
        assert.deepStrictEqual(metadata.availableTags, [
            { tag: 'latest', version: '2.7.0' },
            { tag: 'beta', version: '0.0.0-beta-19507' },
            { tag: 'dev', version: '0.0.0-dev-1359' }
        ]);
    });
});
