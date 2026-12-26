/** Repository names are case insensitive; Git branch names are not.
 * ":default" cannot be a Git ref and selects an entry that follows the default branch. */
export const DEFAULT_BRANCH_SELECTOR = ':default';

// Preserve legal Unicode whitespace in Git refs. Only ASCII padding at the
// form/CLI boundary retains its existing shorthand for an unspecified branch.
function isAsciiBranchPadding(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d);
}

export function trimGitBranchInput(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && isAsciiBranchPadding(value.charCodeAt(start))) start++;
  while (start < end && isAsciiBranchPadding(value.charCodeAt(end - 1))) end--;
  return value.slice(start, end);
}

interface BranchEntry { name: string; baseBranch?: string }

export function matchesMonitoredBranch(entry: BranchEntry, name: string, branch?: string): boolean {
  return entry.name.toLowerCase() === name.toLowerCase()
    && (trimGitBranchInput(entry.baseBranch ?? '') || DEFAULT_BRANCH_SELECTOR) === (trimGitBranchInput(branch ?? '') || DEFAULT_BRANCH_SELECTOR);
}

/** Omit `branch` to select the only entry of a repository; an explicit blank selector is rejected. */
export function selectMonitoredBranch<T extends BranchEntry>(entries: readonly T[], name: string, branch?: string): T {
  // An explicit blank is never a selection: omit the selector, or name `:default` literally.
  if (branch !== undefined && !trimGitBranchInput(branch)) throw new Error(`Repository "${name}": branch selector must not be empty. Use ${DEFAULT_BRANCH_SELECTOR} for an unspecified base branch.`);
  const named = entries.filter(entry => entry.name.toLowerCase() === name.toLowerCase());
  if (!named.length) throw new Error(`Repository "${name}" is not being monitored`);
  const matches = branch === undefined ? named : named.filter(entry => matchesMonitoredBranch(entry, name, branch));
  if (matches.length === 1) return matches[0];
  const choices = named.map(entry => entry.baseBranch || DEFAULT_BRANCH_SELECTOR).join(', ');
  throw new Error(`Repository "${name}": ${matches.length ? 'ambiguous branch' : 'branch not found'}. Select one of: ${choices}`);
}
