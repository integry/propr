/** Repository names are case insensitive; Git branch names are not.
 * ":default" cannot be a Git ref and selects an entry that follows the default branch. */
export const DEFAULT_BRANCH_SELECTOR = ':default';

interface BranchEntry { name: string; baseBranch?: string }

export function matchesMonitoredBranch(entry: BranchEntry, name: string, branch?: string): boolean {
  return entry.name.toLowerCase() === name.toLowerCase()
    && (entry.baseBranch?.trim() || DEFAULT_BRANCH_SELECTOR) === (branch?.trim() || DEFAULT_BRANCH_SELECTOR);
}

export function selectMonitoredBranch<T extends BranchEntry>(entries: readonly T[], name: string, branch?: string): T {
  const named = entries.filter(entry => entry.name.toLowerCase() === name.toLowerCase());
  if (!named.length) throw new Error(`Repository "${name}" is not being monitored`);
  const matches = branch === undefined ? named : named.filter(entry => matchesMonitoredBranch(entry, name, branch));
  if (matches.length === 1) return matches[0];
  const choices = named.map(entry => entry.baseBranch || DEFAULT_BRANCH_SELECTOR).join(', ');
  throw new Error(`Repository "${name}": ${matches.length ? 'ambiguous branch' : 'branch not found'}. Select one of: ${choices}`);
}
