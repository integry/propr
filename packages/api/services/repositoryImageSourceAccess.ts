import type { Request } from 'express';
import { Octokit } from '@octokit/core';
import { resolveGitHubMetadataToken } from '../githubMetadataAuth.js';
import { readImageRepositoryIdentity, type ImageRepositoryIdentity, ImageSourceError } from './repositoryImageSource.js';

/** Each call reads fresh repository identity with the requesting browser's OAuth grant.
 * No installation token, cached repository access or name-only authorization is accepted. */
export async function proveImageSourceAccess(
  req: Request, repository: string,
  createClient: (token: string) => Octokit = token => new Octokit({ auth: token }),
): Promise<ImageRepositoryIdentity> {
  try {
    const token = await resolveGitHubMetadataToken(req);
    const [owner, repo] = repository.split('/');
    const { data } = await createClient(token).request('GET /repos/{owner}/{repo}', {
      owner, repo, request: { signal: AbortSignal.timeout(15_000) },
    });
    return readImageRepositoryIdentity(data, repository);
  } catch {
    throw new ImageSourceError(403, 'Exact repository read access could not be verified.');
  }
}
