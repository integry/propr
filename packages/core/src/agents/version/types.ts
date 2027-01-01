/**
 * Version management types and constants for agent CLI tools.
 */

import { AGENT_IMAGE_NAME } from '../constants.js';
import type { AgentType } from '../types.js';

// Re-export CliVersionType from configManager for convenience
// (it's the canonical definition there since it's part of AgentConfig)
export type { CliVersionType } from '../../config/configManager.js';

/**
 * Package names for each agent CLI.
 */
export const AGENT_CLI_PACKAGES: Record<AgentType, string> = {
    claude: '@anthropic-ai/claude-code',
    codex: '@openai/codex',
    antigravity: 'https://antigravity.google/cli/install.sh',
    opencode: '@opencode/cli',
    vibe: 'mistral-vibe',
    dot: '',
    grok: 'https://x.ai/cli/unified/install.sh',
    pi: '@earendil-works/pi-coding-agent'
} as const;

/**
 * Available package tags for each agent type.
 * These are the common tags that can be selected in the UI.
 */
export const AGENT_CLI_TAGS: Record<AgentType, string[]> = {
    claude: ['stable', 'latest', 'next'],
    codex: ['latest', 'alpha'],
    antigravity: ['latest'],
    opencode: ['latest', 'beta', 'dev'],
    vibe: ['latest'],
    grok: ['latest'],
    dot: [],
    pi: ['latest']
};

/**
 * Default CLI versions for each agent type.
 * These are used when cliVersionType is 'default'.
 */
export const AGENT_DEFAULT_VERSIONS: Record<AgentType, string> = {
    claude: '2.1.357',
    codex: '0.180.0',
    antigravity: '1.6.7',
    opencode: '2.7.0',
    vibe: '3.2.10',
    grok: '2.0.31',
    dot: '',
    pi: '1.12.0'
};

/** The single repository used for every managed agent execution. */
export { AGENT_IMAGE_NAME };

/**
 * Files that contribute to the Docker image content hash.
 * When any of these files change, a new image should be built.
 */
export const AGENT_BUNDLE_CONTENT_FILES = [
    'Dockerfile.agent',
    'packages/cli/src/commands/runnerCommands.ts',
    'packages/cli/src/commands/runnerDialOutCommands.ts',
    'packages/cli/src/runner/attach.ts',
    'packages/cli/src/runner/backend.ts',
    'packages/cli/src/runner/dialOut.ts',
    'packages/cli/src/runner/dockerBackend.ts',
    'packages/cli/src/runner/egress.ts',
    'packages/cli/src/runner/forwardSidecar.ts',
    'packages/cli/src/runner/joinConfig.ts',
    'packages/cli/src/runner/processBackend.ts',
    'packages/cli/src/runner/runner.ts',
    'packages/cli/src/runner/runtimeImages.ts',
    'packages/cli/src/runner/serviceInstall.ts',
    'packages/cli/src/runner/spool.ts',
    'packages/cli/src/runner/stdioChannel.ts',
    'packages/cli/src/runner/transientSpool.ts',
    'packages/cli/src/utils/positiveInteger.ts',
    'packages/shared/src/agentRunDocker.ts',
    'packages/shared/src/agentRunners.ts',
    'packages/shared/src/claudeCodeConnectors.ts',
    'packages/shared/src/computeUsageParsers.ts',
    'packages/shared/src/egressAllowlist.ts',
    'packages/shared/src/egressBridge.ts',
    'packages/shared/src/egressConnect.ts',
    'packages/shared/src/egressProxy.ts',
    'packages/shared/src/egressStats.ts',
    'packages/shared/src/pluginRunnerProviders.ts',
    'packages/shared/src/remoteRunners.ts',
    'packages/shared/src/runnerEgress.ts',
    'packages/shared/src/runnerExports.ts',
    'packages/shared/src/runnerProtocol.ts',
    'packages/shared/src/runnerTransport.ts',
    'packages/shared/src/tarArchive.ts',
    'packages/cli/src/agentRunner.ts',
    'scripts/agent-entrypoint.sh',
    'scripts/agent-tank-runtime.mjs',
    'patches/agent-tank-0.11.0.patch',
    'scripts/claude-entrypoint.sh',
    'scripts/codex-entrypoint.sh',
    'scripts/antigravity-entrypoint.sh',
    'scripts/opencode-entrypoint.sh',
    'scripts/opencode-credentials.py',
    'scripts/privileged-post-task.sh',
    'scripts/task-file-transfer.py',
    'scripts/oauth_refresh_policy.py',
    'scripts/propr-pnpm-seed-consumer.cjs',
    'scripts/opencode-run.sh',
    'scripts/vibe-entrypoint.sh',
    'scripts/vibe-prompt-file-runner.py',
    'scripts/grok-entrypoint.sh',
    'scripts/pi-entrypoint.sh',
    'scripts/pi-credentials.py',
    'scripts/gh-wrapper.sh',
    'scripts/extension-stdio-bridge.mjs',
    'NOTICE',
    'THIRD_PARTY_LICENSES.md'
] as const;

/**
 * NPM package info response from registry.
 */
export interface NpmPackageInfo {
    name: string;
    'dist-tags': Record<string, string>;
    versions: Record<string, NpmVersionInfo>;
    time: Record<string, string>;
}

/**
 * NPM version info from registry.
 */
export interface NpmVersionInfo {
    version: string;
    name: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    [key: string]: any;
}

/**
 * Available versions response for the API.
 */
export interface AvailableVersionsResponse {
    agentType: AgentType;
    packageName: string;
    defaultVersion: string;
    availableTags: Array<{ tag: string; version: string }>;
    recentVersions: Array<{ version: string; publishedAt: string }>;
}

/**
 * Result from building a versioned Docker image.
 */
export interface VersionedImageBuildResult {
    success: boolean;
    imageTag: string;
    error?: string;
}
