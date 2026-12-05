/**
 * Instance setting for the per-PR automatic merge-conflict resolution cap
 * within the rolling 24-hour window, shared across core, API, MCP and CLI.
 */

export const AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_SETTING = 'auto_resolve_merge_conflicts_max_attempts';
export const DEFAULT_AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS = 3;
export const AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MIN = 1;
export const AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MAX = 50;

/**
 * Parses a stored or caller-supplied max-attempts value. `system_configs.value`
 * is TEXT, so valid integers may arrive as numbers or stringified integers
 * (including JSON-quoted strings). Booleans, floats, NaN and out-of-range
 * values return `null`.
 */
export function parseAutoResolveMergeConflictsMaxAttempts(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value)
      && value >= AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MIN
      && value <= AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MAX
      ? value
      : null;
  }
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/^"(.*)"$/, '$1').trim();
  if (!/^\d+$/.test(normalized)) return null;
  const parsed = Number(normalized);
  return Number.isSafeInteger(parsed)
    && parsed >= AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MIN
    && parsed <= AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MAX
    ? parsed
    : null;
}

export function isAutoResolveMergeConflictsMaxAttempts(value: unknown): value is number {
  return typeof value === 'number' && parseAutoResolveMergeConflictsMaxAttempts(value) !== null;
}
