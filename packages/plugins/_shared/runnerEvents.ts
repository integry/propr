import { AGENT_RUNNER_ID_PATTERN, cappedText, type RepositoryEvent } from '@propr/shared';

/**
 * Readers of the instance-level `runner` journal events (written to the
 * reserved `_instance/runners` stream, not a repository), shared by the
 * notification plugins. Uses SDK types only.
 *
 * Every value is checked before it reaches a message: identifiers and coded
 * values must match their patterns, numbers must be numbers. The one text a
 * runner event carries, a failed provision's `error` (the provider plugin's
 * message, already clipped by ProPR with the enrolment token removed), is
 * passed through `runnerErrorSummary` first: one short line, with URLs cut
 * to their host and anything that looks like a credential replaced.
 */

/** A coded value (a kind, an agent alias, a plugin or provider id): short, without spaces. */
const CODE = /^[A-Za-z0-9._:/@+-]{1,64}$/;
export const runnerCode = (value: unknown): string | null => (typeof value === 'string' && CODE.test(value) ? value : null);
export const runnerCount = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null);

/** The runner id of an event: the payload's `runner`, else the entity id; null when neither is a runner id. */
export function runnerId(event: Pick<RepositoryEvent, 'entityId' | 'payload'>): string | null {
  for (const value of [event.payload.runner, event.entityId]) {
    if (typeof value === 'string' && AGENT_RUNNER_ID_PATTERN.test(value)) return value;
  }
  return null;
}

/** An enrolled runner's display name when it is plain (letters, digits, spaces and simple punctuation), else null. */
export function runnerDisplayName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return /^[A-Za-z0-9 ._:/@+()-]{1,80}$/.test(name) ? name : null;
}

/** The agent aliases of `usedBy` that are coded values, without duplicates. */
export const runnerUsedBy = (value: unknown): string[] => (Array.isArray(value) ? [...new Set(value.map(runnerCode).filter((v): v is string => v !== null))] : []);

/** A sustained time for display: `45s`, `6m`, `1h 5m`. */
export function runnerDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

/** The longest error summary shown. */
export const RUNNER_ERROR_LIMIT = 200;

/**
 * A provider error as one short line safe to post: control characters and
 * markup brackets removed, URLs cut to their scheme and host, bearer tokens,
 * `key=value` credentials, known token prefixes and long opaque strings
 * replaced with `[redacted]`, clipped to `RUNNER_ERROR_LIMIT` characters.
 * Null for no text.
 */
export function runnerErrorSummary(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let text = value
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\b([a-z][a-z0-9+.-]*):\/\/(?:[^\s/@]*@)?([^\s/?#:@]+)[^\s]*/gi, '$1://$2')
    .replace(/\b(bearer|basic|token)\s+[^\s,;]+/gi, '$1 [redacted]')
    .replace(/\b([\w-]*(?:token|secret|password|passwd|apikey|api_key|api-key|key|authorization|credential)s?)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;)\]}]+)/gi, '$1$2[redacted]')
    .replace(/\b(?:gh[pousr]_|github_pat_|xox[abprs]-|sk-|glpat-|AKIA)[A-Za-z0-9_-]{6,}/g, '[redacted]')
    .replace(/[A-Za-z0-9_+/=-]{32,}/g, '[redacted]')
    .replace(/[<>`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  if (text.length > RUNNER_ERROR_LIMIT) text = `${cappedText(text, RUNNER_ERROR_LIMIT - 1).trimEnd()}…`;
  return text;
}
