import { simpleGit, type SimpleGit } from 'simple-git';

/**
 * Repository hooks are untrusted code and must never execute in the host-side
 * worker. Validation belongs in the sandboxed agent and in CI.
 *
 * Per-command configuration overrides both `.git/hooks` and any repository
 * `core.hooksPath` setting without mutating the repository's configuration.
 */
export const DISABLED_GIT_HOOKS_PATH = '/dev/null';

/**
 * Process-local configuration used by configureGitAuthentication. simple-git
 * rejects every other guarded variable supplied through `.env()`.
 */
export const GIT_AUTHENTICATION_ENVIRONMENT = [
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_KEY_0',
    'GIT_CONFIG_VALUE_0',
    'GIT_CONFIG_KEY_1',
    'GIT_CONFIG_VALUE_1',
] as const;

// Even Git versions that do not honor GIT_NO_LAZY_FETCH must never be able to
// contact a promisor remote (including a local/file remote) in cleanup.
const LOCAL_ONLY_GIT_ENVIRONMENT = {
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
} as const;

export function createHooklessGit(baseDir?: string, { localOnly = false }: { localOnly?: boolean } = {}): SimpleGit {
    const git = simpleGit({
        ...(baseDir ? { baseDir } : {}),
        // Git 2.54+ auto maintenance defaults to geometric repacking, which
        // ignores gc.auto and deletes packs in a detached process.
        config: [
            `core.hooksPath=${DISABLED_GIT_HOOKS_PATH}`, 'gc.auto=0', 'maintenance.auto=false',
            'gc.worktreePruneExpire=never', 'gc.pruneExpire=never',
        ],
        allowEnvironment: localOnly
            ? [...GIT_AUTHENTICATION_ENVIRONMENT, ...Object.keys(LOCAL_ONLY_GIT_ENVIRONMENT)]
            : GIT_AUTHENTICATION_ENVIRONMENT,
        // simple-git treats every hooksPath override as potentially dangerous.
        // This one is a fixed, non-executable sink rather than caller input.
        unsafe: {
            allowUnsafeHooksPath: true,
            // configureGitAuthentication supplies credentials only through
            // process-local config and clears (rather than runs) helpers.
            allowUnsafeConfigEnvCount: true,
            allowUnsafeCredentialHelper: true,
            // Local-only verification supplies only the fixed /dev/null config sink.
            allowUnsafeConfigPaths: localOnly,
        },
    });
    return localOnly ? git.env({ PATH: process.env.PATH, LANG: 'C', ...LOCAL_ONLY_GIT_ENVIRONMENT }) : git;
}
