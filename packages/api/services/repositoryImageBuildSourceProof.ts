import { Octokit } from '@octokit/core';
import { githubUserGrantService, type GitHubUserGrantResolution } from '../githubUserGrantService.js';
import { isUserWhitelisted } from '../userWhitelist.js';
import { ImageSourceError, inspectImageSource, readImageRepositoryIdentity, sameImageRepository, type ImageMonitor } from './repositoryImageSource.js';

type Candidate = Awaited<ReturnType<typeof inspectImageSource>>;

/** The controller never receives OAuth credentials. Resolve the original
 * requesting user's durable grant and independently check the live exact source
 * outside SQLite transactions. Missing/revoked grants fail closed. */
export async function proveQueuedImageSource(actorId: string, monitor: ImageMonitor, approved: Candidate, deps: {
  resolveGrant?: (id: string) => Promise<GitHubUserGrantResolution>;
  createClient?: (token: string) => Octokit;
  inspect?: typeof inspectImageSource;
  isAllowed?: typeof isUserWhitelisted;
} = {}): Promise<void> {
  const { resolveGrant = id => githubUserGrantService.resolve(id), createClient = token => new Octokit({ auth: token }),
    inspect = inspectImageSource, isAllowed = isUserWhitelisted } = deps;
  const deny = () => new ImageSourceError(409, 'The queued repository source can no longer be authorized.');
  async function access() {
    const grant = await resolveGrant(actorId);
    if (grant.status !== 'active') throw deny();
    const client = createClient(grant.accessToken);
    const request = { signal: AbortSignal.timeout(15_000) };
    const [owner, repo] = monitor.name.split('/');
    const [user, repository] = await Promise.all([
      client.request('GET /user', { request }),
      client.request('GET /repos/{owner}/{repo}', { owner, repo, request }),
    ]);
    if (String(user.data.id) !== actorId || !isAllowed(user.data.login)) throw deny();
    const identity = readImageRepositoryIdentity(repository.data, monitor.name);
    if (!sameImageRepository(identity, approved)) throw deny();
    return identity;
  }
  try {
    const first = await access();
    const source = await inspect(monitor, first);
    if (!sameImageRepository(source, await access()) || source.sourceKey !== approved.sourceKey ||
        source.sourceDigest !== approved.sourceDigest) throw deny();
  } catch {
    // Never return GitHub response/error details, account identifiers or credentials.
    throw deny();
  }
}
