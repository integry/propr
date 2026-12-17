import { getConfigStrict } from './configStore.js';
import { loadAutoResolveRepositoryConfigs } from './mergeConflictSettings.js';
import type { RepoToMonitor } from './configManager.js';

export type CleanBranchUpdateMode = 'off' | 'failing_or_active' | 'all_open';

export function resolveCleanBranchUpdateMode(repository: string, repos: readonly RepoToMonitor[], instance: unknown): CleanBranchUpdateMode {
    const entries = repos.filter(entry => entry.name?.trim().toLowerCase() === repository.trim().toLowerCase());
    if (!entries.some(entry => entry.enabled)) return 'off';
    const override = entries.find(entry => typeof entry.autoUpdateCleanBranches === 'boolean')?.autoUpdateCleanBranches;
    if (override === false) return 'off';
    if (instance === 'all_open' || instance === 'failing_or_active') return instance;
    return override && instance === 'off' ? 'failing_or_active' : 'off';
}

export async function loadCleanBranchUpdateSettings(
    readRepos = loadAutoResolveRepositoryConfigs,
    readMode = () => getConfigStrict<unknown>('clean_branch_update_mode', 'off'),
) {
    const [repos, mode] = await Promise.all([readRepos(), readMode()]);
    return (repository: string) => resolveCleanBranchUpdateMode(repository, repos, mode);
}
