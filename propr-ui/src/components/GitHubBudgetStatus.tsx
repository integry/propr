import type { GitHubRateBudget } from '../api/proprTypes';
import { useCurrentUser, userHasPermission } from '../contexts/AuthContext';
import { formatDateTime } from '../utils/dateFormat';

export default function GitHubBudgetStatus({ budgets, sharedInstances = 0 }: {
  budgets?: GitHubRateBudget[];
  sharedInstances?: number;
}) {
  const user = useCurrentUser();
  return (
    <>
      {budgets?.map(({ resource, remaining, limit, resetAt }) => (
        <div key={resource} className="flex items-center justify-between gap-2 text-sm" title={`GitHub budget resets ${formatDateTime(resetAt)}`}>
          <span className="text-slate-700">GitHub {resource === 'core' ? 'REST' : 'GraphQL'}</span>
          <span className={`font-medium ${remaining < limit * 0.1 ? 'text-amber-700' : 'text-slate-500'}`}>
            {remaining.toLocaleString()} / {limit.toLocaleString()} left
          </span>
        </div>
      ))}
      {sharedInstances > 1 && userHasPermission(user, 'instance.manage_settings') && (
        <p className="rounded bg-amber-50 px-2 py-1 text-xs text-amber-800">
          {sharedInstances} instances share this installation’s GitHub API budget.
        </p>
      )}
    </>
  );
}
