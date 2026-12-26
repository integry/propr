import { createHash } from 'node:crypto';
import type { Route } from '@playwright/test';
import type { MonitoredRepo } from '../src/api/proprApi';

export function repositoryRevision(snapshot: unknown): string {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

export function repositoryRevisionHeaders(snapshot: unknown): Record<string, string> {
  return {
    'X-ProPR-Config-Revision': repositoryRevision(snapshot),
    'Access-Control-Expose-Headers': 'X-ProPR-Config-Revision',
    'Cache-Control': 'no-store',
  };
}

export interface RepositoryConfigWrite {
  repos_to_monitor: MonitoredRepo[];
  expectedRevision: string;
}

/** One persisted snapshot can be shared by independent browser contexts. */
export function repositoryConfigFixture(initial: MonitoredRepo[]) {
  let repos = structuredClone(initial);
  const writes: MonitoredRepo[][] = [];
  const attempts: RepositoryConfigWrite[] = [];
  return {
    get repos() { return repos; },
    writes,
    attempts,
    async respond(route: Route, exposeRevision = true) {
      if (route.request().method() === 'POST') {
        const body = route.request().postDataJSON() as RepositoryConfigWrite;
        attempts.push(body);
        if (body.expectedRevision !== repositoryRevision(repos)) {
          return route.fulfill({ status: 409, json: { code: 'STALE_REVISION', error: 'Configuration changed.' } });
        }
        repos = structuredClone(body.repos_to_monitor);
        writes.push(repos);
      }
      return route.fulfill({
        json: { success: true, repos_to_monitor: repos },
        ...(exposeRevision ? { headers: repositoryRevisionHeaders(repos) } : {}),
      });
    },
  };
}

export type RepositoryConfigFixture = ReturnType<typeof repositoryConfigFixture>;
