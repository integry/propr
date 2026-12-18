import type { Knex } from 'knex';
import type { DotAgentWork } from '@propr/core';

const MAX_SHOWN = 10;
const INDEX = 'dot_agent_work_new_pending_deadline';
type WorkKind = DotAgentWork['kind'];
type Eligibility = 'eligible' | 'not_claimable' | 'unknown';
type PendingWorkerScope = ReadonlySet<string> | undefined;

export type DotPendingWork = { status: 'unavailable' } | {
  status: 'checked';
  entries: { kind: WorkKind | 'review'; enqueuedAt: string; eligibility: Eligibility }[];
  hasMore: boolean;
};

interface PendingRow {
  repository: string;
  kind: WorkKind;
  enqueued_at: number;
  review_result_timeout_ms: number | null;
}

/**
 * Administrative snapshot, not an MCP queue tool: neither this query nor its
 * response includes payloads, leases, work references or client identities.
 * Reclaimable leases don't count as new work. Require the migrated queue index
 * so a mixed-version installation cannot silently fall back to a history scan.
 */
export async function readDotPendingWork(database: Knex,
  canClaim: ((repository: string) => Eligibility) | undefined, now = Date.now()): Promise<DotPendingWork> {
  try {
    const rows = await database
      .from<PendingRow>(database.raw(`dot_agent_work INDEXED BY ${INDEX}`))
      .select('repository', 'kind', 'enqueued_at', 'review_result_timeout_ms')
      .whereRaw("state IN ('pending', 'awaiting') AND attempts = 0")
      .where('work_expires_at', '>', now)
      .orderBy([{ column: 'enqueued_at' }, { column: 'id' }]).limit(MAX_SHOWN + 1);
    return {
      status: 'checked', hasMore: rows.length > MAX_SHOWN,
      entries: rows.slice(0, MAX_SHOWN).map(row => ({
        kind: row.kind === 'analyze' && row.review_result_timeout_ms !== null ? 'review' : row.kind,
        enqueuedAt: new Date(row.enqueued_at).toISOString(),
        eligibility: canClaim?.(row.repository) ?? 'unknown',
      })),
    };
  } catch {
    // Includes an uninitialized DB or a deployment still running its migration.
    return { status: 'unavailable' };
  }
}

/** Positive evidence comes from the same repo scope as authenticated claims; a failed check isn't a denial. */
export function pendingDotWorkerEligibility(options: {
  mcpStatus: 'verified' | 'not_configured' | 'unknown';
  legacy: PendingWorkerScope;
  oauth: PendingWorkerScope;
}): (repository: string) => Eligibility {
  const { mcpStatus, legacy, oauth } = options;
  return repository => {
    if (mcpStatus === 'not_configured') return 'not_claimable';
    if (mcpStatus === 'unknown') return 'unknown';
    if (legacy?.has(repository) || oauth?.has(repository)) return 'eligible';
    return legacy && oauth ? 'not_claimable' : 'unknown';
  };
}
