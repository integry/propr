import type { RecordedGitHubTokenScope } from '@propr/shared';

export function GitHubTokenScopes({ scopes }: { scopes?: { entries: RecordedGitHubTokenScope[]; hasMore: boolean } }) {
  if (!scopes?.entries.length) return null;
  return <section aria-label="GitHub token access" className="rounded-lg border border-slate-200 bg-white p-3 text-sm">
    <h2 className="font-semibold">GitHub token access</h2>
    {scopes.entries.map((scope, index) => <details key={`${scope.recordedAt}-${index}`} className="mt-2">
      <summary>{scope.kind === 'agent' ? 'Agent' : 'Clone transport'} · {scope.authMode} · {scope.repositories.length + scope.omittedRepositories} granted repositories</summary>
      <dl className="ml-3 mt-2 space-y-1">
        <dt>Permissions</dt><dd>{Object.entries(scope.permissions).map(([name, level]) => `${name}: ${level}`).join(', ')}</dd>
        <dt>Repository access</dt><dd>{scope.repositorySelection === 'installation' ? 'Installation-wide' : 'Selected repositories'}</dd>
        <dt>Granted repositories</dt><dd>{scope.repositories.map(repo => `${repo.fullName} (#${repo.id})`).join(', ')}{scope.omittedRepositories > 0 && ` · ${scope.omittedRepositories} not shown`}</dd>
        <dt>Optional reads dropped</dt><dd>{scope.droppedOptionalPermissions.join(', ') || 'None'}</dd>
        <dt>Expires</dt><dd>{scope.expiresAt ?? 'Not reported'}</dd>
      </dl>
    </details>)}
    {scopes.hasMore && <p>Showing the most recent grants.</p>}
  </section>;
}
