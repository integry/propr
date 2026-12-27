type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };
const success = <T>(value: T): ValidationResult<T> => ({ ok: true, value });
const failure = <T>(error: string): ValidationResult<T> => ({ ok: false, error });

/** Keeps a stored selection usable regardless of how it was written: trimmed, de-duplicated, empty entries dropped. */
export function normalizeStoredWorkflowSelection(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const selection: string[] = [];
  for (const entry of value) {
    const workflow = typeof entry === 'string' ? entry.trim() : '';
    if (workflow && !selection.some(existing => existing.toLowerCase() === workflow.toLowerCase())) selection.push(workflow);
  }
  return selection;
}

/** Upper bounds on the stored selection: a workflow identity is a path, a file name, a display name or a numeric ID. */
const MAX_CANCEL_CI_WORKFLOWS = 50;
const MAX_CANCEL_CI_WORKFLOW_LENGTH = 255;

/**
 * The exact workflows follow-up CI cancellation may cancel for a repository.
 * Only explicit, complete identities are accepted — never a pattern — because
 * everything on this list is permission to cancel that workflow's runs.
 */
export function normalizeWorkflowSelection(value: unknown, repoName: string): ValidationResult<string[]> {
  if (value === undefined || value === null) return success([]);
  if (!Array.isArray(value)) {
    return failure(`Invalid cancelCiDuringFollowupWorkflows format for ${repoName}: must be an array of workflow names, paths or IDs`);
  }
  if (value.length > MAX_CANCEL_CI_WORKFLOWS) {
    return failure(`Invalid cancelCiDuringFollowupWorkflows format for ${repoName}: at most ${MAX_CANCEL_CI_WORKFLOWS} workflows`);
  }
  const selection: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') {
      return failure(`Invalid cancelCiDuringFollowupWorkflows format for ${repoName}: every workflow must be a string`);
    }
    const workflow = entry.trim();
    if (!workflow) continue;
    if (workflow.length > MAX_CANCEL_CI_WORKFLOW_LENGTH) {
      return failure(`Invalid cancelCiDuringFollowupWorkflows format for ${repoName}: a workflow must be ${MAX_CANCEL_CI_WORKFLOW_LENGTH} characters or fewer`);
    }
    if (!selection.some(existing => existing.toLowerCase() === workflow.toLowerCase())) selection.push(workflow);
  }
  return success(selection);
}

/** Check run name patterns that never block automation (`*` matches any text). */
export function normalizeNonBlockingChecks(value: unknown, repoName: string): ValidationResult<string[]> {
  if (value === undefined || value === null) return success([]);
  if (!Array.isArray(value)) return failure(`Invalid nonBlockingChecks format for ${repoName}: must be an array of check run names`);
  if (value.length > MAX_CANCEL_CI_WORKFLOWS) return failure(`Invalid nonBlockingChecks format for ${repoName}: at most ${MAX_CANCEL_CI_WORKFLOWS} checks`);
  const checks: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return failure(`Invalid nonBlockingChecks format for ${repoName}: every check must be a string`);
    const check = entry.trim();
    if (!check) continue;
    if (check.length > MAX_CANCEL_CI_WORKFLOW_LENGTH) {
      return failure(`Invalid nonBlockingChecks format for ${repoName}: a check must be ${MAX_CANCEL_CI_WORKFLOW_LENGTH} characters or fewer`);
    }
    if (/^\*+$/.test(check)) return failure(`Invalid nonBlockingChecks format for ${repoName}: a pattern must name a check, not match every check`);
    if (!checks.some(existing => existing.toLowerCase() === check.toLowerCase())) checks.push(check);
  }
  return success(checks);
}
