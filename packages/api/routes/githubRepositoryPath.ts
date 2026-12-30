// GitHub owner and repository path segments. Anything else (a decoded `../`,
// a slash, whitespace) is refused before a GitHub request is built.
const GITHUB_OWNER_SEGMENT = /^[A-Za-z0-9_-]{1,100}$/;
const GITHUB_REPOSITORY_SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/;

export function isValidGitHubRepositoryPath(owner: unknown, repo: unknown): boolean {
  return typeof owner === 'string' && typeof repo === 'string'
    && GITHUB_OWNER_SEGMENT.test(owner) && GITHUB_REPOSITORY_SEGMENT.test(repo)
    && repo !== '.' && repo !== '..';
}
