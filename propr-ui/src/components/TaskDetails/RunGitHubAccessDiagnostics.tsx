import { forwardRef, useMemo } from 'react';
import type { RecordedGitHubTokenScope } from '@propr/shared';

interface DiagnosticsProps {
  scopes?: { entries: RecordedGitHubTokenScope[]; hasMore: boolean };
  defaultOpen?: boolean;
}

function groupGrants(entries: RecordedGitHubTokenScope[]) {
  const groups = new Map<string, RecordedGitHubTokenScope[]>();
  entries.forEach((scope, index) => {
    // Newer task detail responses compare complete grants before filtering.
    // With legacy responses, matching visible names and counts are not enough
    // to show that two partial grants cover the same set.
    const key = scope.grantGroup !== undefined ? `server:${scope.grantGroup}`
      : scope.omittedRepositories > 0 ? `partial:${index}` : JSON.stringify([
      scope.kind, scope.authMode, scope.repositorySelection,
      Object.keys(scope.permissions).sort().map(name => [name, scope.permissions[name]]),
      [...scope.droppedOptionalPermissions].sort(),
      [...scope.repositories].sort((a, b) => a.id - b.id).map(repo => [repo.id, repo.fullName]),
    ]);
    const group = groups.get(key);
    if (group) group.push(scope);
    else groups.set(key, [scope]);
  });
  return Array.from(groups.entries());
}

export const RunGitHubAccessDiagnostics = forwardRef<HTMLDetailsElement, DiagnosticsProps>(
  function RunGitHubAccessDiagnostics({ scopes, defaultOpen = false }, ref) {
    const groups = useMemo(() => groupGrants(scopes?.entries ?? []), [scopes?.entries]);
    if (!groups.length && !scopes?.hasMore) return null;

    return (
      <details ref={ref} open={defaultOpen} className="min-w-0 text-xs text-slate-600 [overflow-wrap:anywhere]">
        <summary className="cursor-pointer py-2 font-medium">Diagnostics · GitHub access</summary>
        {groups.map(([key, grants]) => {
          const scope = grants[0];
          const count = scope.repositories.length + scope.omittedRepositories;
          return (
            <details key={key} className="border-t border-slate-200 py-2">
              <summary className="cursor-pointer font-medium text-slate-800">
                {scope.kind === 'agent' ? 'Agent' : 'Clone transport'} · {scope.authMode} · {count} {count === 1 ? 'repository' : 'repositories'}
                {grants.length > 1 && ` · ${grants.length} grants`}
              </summary>
              <dl className="mt-2 space-y-2 pl-3 [&_dt]:font-medium [&_dt]:text-slate-800">
                <div>
                  <dt>Grant history</dt>
                  <dd>
                    <ul>
                      {grants.map(({ recordedAt, expiresAt }, index) => (
                        <li key={index}>
                          <time dateTime={recordedAt}>{recordedAt}</time> · Expires: {expiresAt ?? 'Not reported'}
                        </li>
                      ))}
                    </ul>
                  </dd>
                </div>
                <div>
                  <dt>Permissions</dt>
                  <dd>{Object.entries(scope.permissions).map(([name, level]) => `${name}: ${level}`).join(', ') || 'None'}</dd>
                </div>
                <div>
                  <dt>Optional reads dropped</dt>
                  <dd>{scope.droppedOptionalPermissions.join(', ') || 'None'}</dd>
                </div>
                <div>
                  <dt>Repository access</dt>
                  <dd>{scope.repositorySelection === 'installation' ? 'Installation-wide' : 'Selected repositories'}</dd>
                </div>
              </dl>
              <details className="mt-2 pl-3">
                <summary className="cursor-pointer">Granted repositories{scope.omittedRepositories > 0 && ` · ${scope.omittedRepositories} not shown`}</summary>
                <ul>
                  {scope.repositories.map(repo => <li key={repo.id}>{repo.fullName} (#{repo.id})</li>)}
                </ul>
              </details>
            </details>
          );
        })}
        {scopes?.hasMore && <p>Showing the most recent grants.</p>}
      </details>
    );
  },
);
