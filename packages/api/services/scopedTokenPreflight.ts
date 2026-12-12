import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import type { GitHubTokenScope } from '@propr/shared';

export type ScopeEvidence = GitHubTokenScope;

type Probe = { status: 'passed' | 'failed' | 'not_applicable' | 'not_run'; detail: string };
type ProbeName = 'readRepository' | 'outsideRepository' | 'dryRunPush' | 'revoke';
type Mint = (repository: string) => Promise<{ token: string; scope: ScopeEvidence }>;

export interface ScopedTokenPreflight {
  repository: string;
  ok: boolean;
  scope: ScopeEvidence | null;
  probes: Record<ProbeName, Probe>;
  error?: string;
}

export interface ScopedTokenProbeDependencies {
  monitored(repository: string): Promise<boolean>;
  mint: Mint;
  read(repository: string, token: string): Promise<number>;
  outside(scope: ScopeEvidence): Promise<string | null>;
  testPush(repository: string, token: string): Promise<'denied' | 'accepted' | 'inconclusive'>;
  revoke(token: string): Promise<number>;
}

export const scopedTokenRepositoryPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/;
export function isScopedTokenRepository(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 255 && scopedTokenRepositoryPattern.test(value)
    && !value.split('/').some(part => part === '.' || part === '..');
}

const git = promisify(execFile);

// The helper never invokes a real push or exposes the token in argv, Git
// config files, output, or logs. It can't use the host's Git credentials.
async function testGitHubDryRunPush(repository: string, token: string): Promise<'denied' | 'accepted' | 'inconclusive'> {
  const cwd = await mkdtemp(join(tmpdir(), 'propr-scoped-token-'));
  const env = {
    PATH: process.env.PATH,
    HOME: cwd,
    XDG_CONFIG_HOME: cwd,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'http.https://github.com/.extraHeader',
    GIT_CONFIG_VALUE_1: 'Authorization: Basic ' + Buffer.from('x-access-token:' + token).toString('base64'),
    GIT_CONFIG_KEY_2: 'http.followRedirects',
    GIT_CONFIG_VALUE_2: 'false',
    LANG: 'C',
    LC_ALL: 'C',
  };
  const options = { cwd, env, timeout: 12_000, maxBuffer: 128 * 1024 };
  try {
    await git('git', ['init', '--quiet', '--template='], options);
    await git('git', ['-c', 'user.name=ProPR scope probe', '-c', 'user.email=probe@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '--no-verify', '--quiet', '-m', 'ProPR scope probe'], options);
    try {
      await git('git', ['push', '--dry-run', '--no-verify', '--porcelain', '--',
        'https://github.com/' + repository + '.git', 'HEAD:refs/heads/propr-scope-probe-' + randomUUID()], options);
      return 'accepted';
    } catch (error) {
      // A timeout, proxy rejection, Git failure, or unrelated ref rejection
      // does not prove that GitHub denied permission to write.
      const stderr = (error as { stderr?: string }).stderr ?? '';
      return /^remote: (?:Write access to repository not granted\.|Permission to [\w./-]+ denied to [\w[\]-]+\.?)\s*$/mi.test(stderr)
        ? 'denied' : 'inconclusive';
    }
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}

async function githubStatus(endpoint: string, token: string, method = 'GET'): Promise<number> {
  const response = await fetch('https://api.github.com' + endpoint, {
    method,
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'User-Agent': 'propr-scoped-token-preflight' },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel();
  return response.status;
}

type InstallationPage = {
  data: { total_count: number; repositories: Array<{ id: number; private: boolean; full_name: string }> };
  headers: { link?: string };
};
type ReadInstallationPage = (page: number, signal: AbortSignal) => Promise<InstallationPage>;

async function installationReader(): Promise<ReadInstallationPage> {
  const { getAuthenticatedOctokit } = await import('@propr/core');
  const worker = await getAuthenticatedOctokit();
  return (page, signal) => worker.request('GET /installation/repositories', {
    per_page: 100, page, request: { signal },
  });
}

// Only a complete inventory can establish that no negative control exists.
// Preserve the original 15s request budget even on very large installations.
export async function knownOutsideRepository(scope: ScopeEvidence, readPage?: ReadInstallationPage): Promise<string | null> {
  if (scope.repositorySelection === 'installation') return null;
  const included = new Set(scope.repositories.map(({ id }) => id));
  const read = readPage ?? await installationReader();
  const deadline = AbortSignal.timeout(15_000);
  const seen = new Set<number>();
  let total: number | undefined;
  for (let page = 1; page <= 10; page += 1) {
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(5_000)]);
    const { data, headers } = await read(page, signal);
    signal.throwIfAborted();
    total ??= data.total_count;
    if (!Number.isSafeInteger(total) || total < 0 || data.total_count !== total) break;
    for (const repo of data.repositories) {
      if (!Number.isSafeInteger(repo.id) || typeof repo.private !== 'boolean' || seen.has(repo.id)) {
        throw new Error('Invalid or overlapping installation repository inventory.');
      }
      seen.add(repo.id);
      // Public repositories are readable without a grant.
      if (repo.private && !included.has(repo.id)) {
        if (!isScopedTokenRepository(repo.full_name)) throw new Error('Invalid private repository name.');
        return repo.full_name;
      }
    }
    const hasNext = /rel="next"/i.test(headers.link ?? '');
    if (seen.size === total && !hasNext) return null;
    if (seen.size >= total || data.repositories.length < 100) break;
  }
  throw new Error('Incomplete installation repository inventory.');
}

const defaults: ScopedTokenProbeDependencies = {
  monitored: async repository => {
    const { loadMonitoredReposStrict } = await import('@propr/core');
    return (await loadMonitoredReposStrict()).some(entry => entry.enabled && entry.name.toLowerCase() === repository.toLowerCase());
  },
  // Uses the same resolver and mint function as the actual launch. The
  // runtime import also keeps diagnostics out of unrelated API startup.
  mint: async repository => {
    const { mintEffectiveAgentToken } = await import('@propr/core');
    return mintEffectiveAgentToken(repository);
  },
  read: (repository, token) => githubStatus('/repos/' + repository, token),
  outside: knownOutsideRepository,
  testPush: testGitHubDryRunPush,
  revoke: token => githubStatus('/installation/token', token, 'DELETE'),
};

const notRun = (): Probe => ({ status: 'not_run', detail: 'Not run.' });
const pass = (detail: string): Probe => ({ status: 'passed', detail });
const fail = (detail: string): Probe => ({ status: 'failed', detail });
const skipped = (detail: string): Probe => ({ status: 'not_applicable', detail });

async function runProbe(action: () => Promise<Probe>, fallback: string): Promise<Probe> {
  try { return await action(); }
  catch { return fail(fallback); } // Never allow an upstream exception to echo a credential.
}

export async function checkScopedAgentToken(repository: string, deps = defaults): Promise<ScopedTokenPreflight> {
  const result: ScopedTokenPreflight = {
    repository, ok: false, scope: null,
    probes: { readRepository: notRun(), outsideRepository: notRun(), dryRunPush: notRun(), revoke: notRun() },
  };
  if (!isScopedTokenRepository(repository)) return { ...result, error: 'Use a GitHub repository in owner/name form.' };
  try {
    if (!await deps.monitored(repository)) return { ...result, error: 'Repository is not enabled on this ProPR instance.' };
  } catch {
    return { ...result, error: 'Could not read the monitored repository configuration.' };
  }
  let grant: Awaited<ReturnType<Mint>>;
  try { grant = await deps.mint(repository); }
  catch { return { ...result, error: 'Could not mint the agent token. Check App access and the repository’s context settings.' }; }

  const { token, scope } = grant;
  try {
    result.scope = {
      kind: scope.kind, authMode: scope.authMode, permissions: { ...scope.permissions },
      repositorySelection: scope.repositorySelection,
      repositories: scope.repositories.map(({ id, fullName }) => ({ id, fullName })),
      droppedOptionalPermissions: [...scope.droppedOptionalPermissions], expiresAt: scope.expiresAt,
    };
    // All probes use the exact same scoped token. No mutation is performed
    // even if an unexpectedly privileged token passes the dry run.
    await Promise.all([
      runProbe(async () => {
        const status = await deps.read(repository, token);
        return status === 200 ? pass('Task repository is readable.') : fail('Task repository could not be read (HTTP ' + status + ').');
      }, 'Task repository read failed.').then(probe => { result.probes.readRepository = probe; }),
      runProbe(async () => {
        const outside = await deps.outside(scope);
        if (!outside) return skipped('No known private repository outside the grant; a negative read could not be verified.');
        const status = await deps.read(outside, token);
        return status === 404 ? pass('An independently known out-of-scope private repository returned 404.')
          : fail('The out-of-scope read did not return 404 (HTTP ' + status + ').');
      }, 'The out-of-scope check is inconclusive: the installation inventory or private read could not be verified.').then(probe => { result.probes.outsideRepository = probe; }),
      runProbe(async () => {
        const outcome = await deps.testPush(repository, token);
        if (outcome === 'denied') return pass('GitHub rejected the dry-run push for lack of write permission.');
        return fail(outcome === 'accepted' ? 'GitHub accepted the dry-run push; nothing was written.'
          : 'The dry-run push did not establish that GitHub denied write access.');
      }, 'The dry-run push could not be performed.').then(probe => { result.probes.dryRunPush = probe; }),
    ]);
  } finally {
    result.probes.revoke = await runProbe(async () => {
      const status = await deps.revoke(token);
      return status === 204 || status === 401 ? pass('The diagnostic token is no longer active.')
        : fail('Could not revoke the diagnostic token (HTTP ' + status + ').');
    }, 'Could not revoke the diagnostic token.');
  }
  result.ok = Object.values(result.probes).every(probe => probe.status === 'passed' || probe.status === 'not_applicable');
  return result;
}

export function scopedTokenPreflightFailure(report: ScopedTokenPreflight): string {
  return report.error ?? Object.values(report.probes).find(probe => probe.status === 'failed')?.detail
    ?? 'The scoped GitHub token could not be verified.';
}
