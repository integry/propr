import { formatRelativeTime as formatSharedRelativeTime } from '../utils/dateFormat';
import { Fragment } from 'react';
import { ListStatus, type ListStatusKind } from '../components/ui/ListStatus';
import { IssueSummary } from '../api/proprApi';

/**
 * Computes the effective display status for a draft based on its status and issue summary.
 * If a draft has status 'executed' (issues created) but all issues are merged,
 * the effective status should be 'merged'.
 */
export const getEffectiveStatus = (status: string, issueSummary: IssueSummary | null | undefined): string => {
  if (status === 'executed' && issueSummary && issueSummary.total > 0) {
    if (issueSummary.merged === issueSummary.total) {
      return 'merged';
    }
  }
  return status;
};

// SQLite CURRENT_TIMESTAMP ('YYYY-MM-DD HH:mm:ss') is UTC without a zone suffix;
// `new Date` would read it as browser-local time.
const ZONELESS_DATE_TIME = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/;

/** Parses an API timestamp, treating zone-less date-times as UTC. Returns null when unparseable. */
export const parseApiTimestamp = (value: string | null | undefined): Date | null => {
  if (!value) return null;
  const trimmed = value.trim();
  const zoneless = ZONELESS_DATE_TIME.exec(trimmed);
  const date = new Date(zoneless ? `${zoneless[1]}T${zoneless[2]}Z` : trimmed);
  return Number.isNaN(date.getTime()) ? null : date;
};

/**
 * The shared relative age (`5m ago`, `Nov 2, 2026`) for an API timestamp, reading zone-less date-times as UTC.
 * Missing or unparseable timestamps render as an empty label rather than "NaN days ago".
 */
export const formatRelativeTime = (dateString: string | null | undefined, now: number = Date.now()): string =>
  formatSharedRelativeTime(parseApiTimestamp(dateString), now);

function planStatusKind(status: string): ListStatusKind {
  switch (status) {
    case 'draft':
    case 'merged':
    case 'failed':
    case 'paused':
    case 'cancelled':
    case 'completed':
      return status;
    case 'executing':
    case 'generating':
    case 'refining':
      return 'running';
    case 'review':
      return 'attention';
    default:
      return 'neutral';
  }
}

export const getStatusLabel = (status: string): string => {
  switch (status) {
    case 'merged':
      return 'Merged';
    case 'executed':
      return 'Issues Created';
    case 'executing':
      return 'Creating Issues';
    case 'pr_created':
      return 'PR Created';
    case 'review':
      return 'In Review';
    case 'approved':
      return 'Approved';
    case 'generating':
      return 'Generating';
    case 'refining':
      return 'Refining';
    case 'draft':
      return 'Draft';
    case 'failed':
      return 'Failed';
    default:
      return status.charAt(0).toUpperCase() + status.slice(1);
  }
};

const getRepositoryOwner = (repository: string): string | null => (repository.includes('/') ? repository.split('/')[0] : null);

/** Whether the listed repositories span more than one owner, so short names could collide. */
export const hasMultipleRepositoryOwners = (repositories: string[]): boolean =>
  new Set(repositories.map(getRepositoryOwner).filter(Boolean)).size > 1;

/**
 * "integry/propr" reads as "propr" when every listed row shares the organization. Lists that
 * span owners keep it, so same-named forks or mirrors stay distinguishable.
 */
export const getRepositoryShortName = (repository: string, keepOwner = false): string =>
  keepOwner ? repository : repository.split('/').pop() || repository;

/**
 * Collapses a plan title (which may fall back to a raw markdown prompt) into a
 * single plain-text line so table rows never render headings or line breaks.
 */
export const toSingleLinePlainText = (value: string): string => value
  .replace(/```[\s\S]*?```/g, ' ')
  .replace(/^\s{0,3}#{1,6}\s+/gm, '')
  .replace(/\s#{1,6}\s+/g, ' ')
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/(\*\*|__|`)/g, '')
  .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
  .replace(/\s+/g, ' ')
  .trim();

const pluralize = (count: number, singular: string, plural = `${singular}s`) => `${count} ${count === 1 ? singular : plural}`;

/** Issue counts as plain labelled tokens: "3 issues · 1 running · 1 in review · 1 pending". */
export const getIssueSummaryTokens = (summary: IssueSummary | null | undefined): string[] => {
  if (!summary || summary.total === 0) return [];
  const tokens = [pluralize(summary.total, 'issue')];
  if (summary.processing > 0) tokens.push(`${summary.processing} running`);
  if (summary.in_review) tokens.push(`${summary.in_review} in review`);
  if (summary.pending > 0) tokens.push(`${summary.pending} pending`);
  if (summary.merged > 0) tokens.push(`${summary.merged} merged`);
  if (summary.closed > 0) tokens.push(`${summary.closed} closed`);
  return tokens;
};

export const renderIssueSummary = (summary: IssueSummary | null | undefined): React.ReactNode => {
  const tokens = getIssueSummaryTokens(summary);
  if (tokens.length === 0) {
    return <span className="text-xs text-slate-500">No issues</span>;
  }

  // Each count stays whole; on a narrow row the line wraps between counts instead of running off the edge.
  return (
    <span data-testid="plan-issue-summary" className="inline-flex min-w-0 flex-wrap items-center gap-x-1 font-mono text-xs text-slate-500">
      {/* The spaces between counts are not laid out in the flex line but keep the text "3 issues • 1 running". */}
      {tokens.map((token, index) => (
        <Fragment key={token}>
          {index > 0 && ' '}
          <span className="whitespace-nowrap">{index > 0 ? `• ${token}` : token}</span>
        </Fragment>
      ))}
    </span>
  );
};

/**
 * Renders the unified Status Strip combining issue metrics and status (without time).
 * It wraps: the status badge moves under the counts rather than past the row's right edge.
 */
export const renderStatusStrip = (
  summary: IssueSummary | null | undefined,
  effectiveStatus: string
): React.ReactNode => {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
      {/* Issue summary - grouped tightly */}
      {renderIssueSummary(summary)}
      <ListStatus kind={planStatusKind(effectiveStatus)} label={getStatusLabel(effectiveStatus)} />
    </div>
  );
};
