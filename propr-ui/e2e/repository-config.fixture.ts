import { createHash } from 'node:crypto';
import type { Route } from '@playwright/test';

export interface RepositoryConfigWrite<T> {
  repos_to_monitor: T[];
  expectedRevision?: string;
}

// Model the API's raw-snapshot revision, including recovery after a later GET.
export function repositoryConfigFixture<T>(initialRepos: T[], onSave: (write: RepositoryConfigWrite<T>) => void, exposeRevision = true) {
  let repos = initialRepos;
  const revision = () => createHash('sha256').update(JSON.stringify(repos)).digest('hex');
  return {
    get repos() { return repos; },
    async respond(route: Route) {
      const isWrite = route.request().method() === 'POST';
      if (isWrite) {
        const write = route.request().postDataJSON() as RepositoryConfigWrite<T>;
        if (write.expectedRevision !== revision()) {
          return route.fulfill({ status: 409, json: { code: 'STALE_REVISION', error: 'Configuration changed' } });
        }
        repos = write.repos_to_monitor;
        onSave(write);
      }
      return route.fulfill({
        headers: exposeRevision ? { 'X-ProPR-Config-Revision': revision(), 'Access-Control-Expose-Headers': 'X-ProPR-Config-Revision' } : undefined,
        json: { ...(isWrite ? { success: true } : {}), repos_to_monitor: repos },
      });
    },
  };
}
