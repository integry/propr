const REFRESH_UNAVAILABLE_CODE = 'GITHUB_TOKEN_REFRESH_UNAVAILABLE';
export const GITHUB_TOKEN_REFRESH_UNAVAILABLE_EVENT = 'propr:github-token-refresh-unavailable';

export const reportGitHubTokenRefreshError = (code: unknown): boolean => {
  if (code !== REFRESH_UNAVAILABLE_CODE) return false;
  window.dispatchEvent(new Event(GITHUB_TOKEN_REFRESH_UNAVAILABLE_EVENT));
  return true;
};
