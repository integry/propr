import type { Knex } from 'knex';
import { getConfigWithClient } from '../../config/configStore.js';
import type { RepoToMonitor } from '../../config/configManager.js';

export const dotWorkerRepositoryPattern = /^[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;

/** The exact repository scope of an OAuth claim and its displayed evidence. */
export async function monitoredDotWorkerRepositories(database: Knex): Promise<string[]> {
  const repos = await getConfigWithClient<RepoToMonitor[]>('repos_to_monitor', [], database, true);
  if (!Array.isArray(repos)) return [];
  return [...new Set(repos.flatMap(repo => repo?.enabled === true && typeof repo.name === 'string'
    && repo.name.length <= 255 && dotWorkerRepositoryPattern.test(repo.name) ? [repo.name.toLowerCase()] : []))];
}
