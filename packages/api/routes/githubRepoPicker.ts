import type { Octokit } from '@octokit/core';
import { DEFAULT_PROPR_GH_RELAY_URL, parseTruthyEnvValue, resolveGithubAuthMode } from '@propr/shared';
import { isValidGitHubRepositoryPath } from './githubRepositoryPath.js';

/** Match core's startup auth inference, including its default relay URL. */
export function configuredPickerInstallationId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const { mode } = resolveGithubAuthMode({
    demoMode: parseTruthyEnvValue(env.PROPR_DEMO_MODE),
    ghAuthMode: env.GH_AUTH_MODE,
    relayUrl: env.PROPR_GH_RELAY_URL?.trim() || DEFAULT_PROPR_GH_RELAY_URL,
    relayToken: env.PROPR_GH_RELAY_TOKEN,
    appId: env.GH_APP_ID,
    privateKeyPath: env.GH_PRIVATE_KEY_PATH,
    installationId: env.GH_INSTALLATION_ID,
  });
  return mode === 'app' ? env.GH_INSTALLATION_ID?.trim() : undefined;
}

function readRepositoryName(name: unknown): string {
  if (typeof name !== 'string') throw new Error('Invalid installation repository page');
  const segments = name.split('/');
  if (segments.length !== 2 || !isValidGitHubRepositoryPath(segments[0], segments[1])) {
    throw new Error('Invalid installation repository page');
  }
  return name;
}

// The installation is chosen by the server, never by the client. This endpoint
// returns the intersection of this installation's repositories and this user's
// access. Unlike GET /installation/repositories, it needs no worker credential.
export async function listUserInstallationRepos(octokit: Octokit, installationId: string): Promise<string[]> {
  const id = Number(installationId);
  if (!/^\d+$/.test(installationId) || !Number.isSafeInteger(id) || id < 1) {
    throw new Error('Invalid configured installation');
  }
  const names = new Map<string, string>();
  let total: number | undefined;
  for (let page = 1; ; page++) {
    const { data, headers } = await octokit.request('GET /user/installations/{installation_id}/repositories', {
      installation_id: id, per_page: 100, page,
    });
    total ??= data.total_count;
    if (!Array.isArray(data.repositories) || data.repositories.length > 100
      || !Number.isSafeInteger(total) || total < 0 || data.total_count !== total) break;
    for (const repo of data.repositories) {
      const name = readRepositoryName(repo?.full_name);
      const key = name.toLowerCase();
      if (names.has(key)) throw new Error('Duplicate installation repository');
      names.set(key, name);
    }
    const hasNext = /rel="next"/i.test(headers.link ?? '');
    if (!hasNext && names.size === total) return [...names.values()];
    if (!hasNext || names.size >= total || data.repositories.length !== 100) break;
  }
  // An incomplete inventory must never be treated as an empty installation.
  throw new Error('Incomplete installation repository list');
}
