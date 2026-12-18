import type { Knex } from 'knex';
import { USAGE_TIPS_DAY_MS, type UsageTipSignals } from '@propr/shared';

export const INDEXING_TIP_ID = 'indexing-options';
export const INDEXING_TIP_WINDOW_DAYS = 7;
export const INDEXING_TIP_WINDOW_MS = INDEXING_TIP_WINDOW_DAYS * USAGE_TIPS_DAY_MS;
const SAMPLE_LIMIT = 1000;
const SLOW_BATCH_MS = 120_000;

type IndexingTipSignals = {
  indexingRepeatedFailures: boolean | null;
  indexingRepeatedSlowBatches: boolean | null;
};

/** Check the two newest completed batches for each exact repository and phase.
 * Query only counts and flags; no repository names, payloads or errors leave SQLite. */
export async function readIndexingTipSignals(database: Knex, now: number): Promise<IndexingTipSignals> {
  try {
    const [row] = await database.raw(`
      WITH sample AS (
        SELECT log_id, repository, work_type, work_repository, success, duration_ms, end_time,
               CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END AS meta
        FROM llm_logs
        WHERE execution_type = 'summarization'
        ORDER BY log_id DESC LIMIT ?
      ), indexing AS (
        SELECT log_id, lower(work_repository) AS repo, json_extract(meta, '$.phase') AS phase,
               success, duration_ms,
               CASE
                 WHEN typeof(end_time) IN ('integer', 'real') THEN end_time
                 WHEN end_time <> '' AND end_time NOT GLOB '*[^0-9]*' THEN CAST(end_time AS INTEGER)
                 ELSE CAST(round(unixepoch(end_time, 'subsec') * 1000) AS INTEGER)
               END AS completed_ms
        FROM sample
        WHERE work_type = 'repository'
          AND lower(repository) = lower(work_repository)
          AND work_repository LIKE '%_/%_' AND work_repository NOT LIKE '%/%/%'
          AND json_extract(meta, '$.phase') IN ('batch_summarization', 'directory_aggregation')
          AND json_extract(meta, '$.source') IS NULL
      ), ranked AS (
        SELECT ROW_NUMBER() OVER (PARTITION BY repo, phase ORDER BY completed_ms DESC, log_id DESC) AS rank,
               repo, phase, success, duration_ms
        FROM indexing
        WHERE completed_ms BETWEEN ? AND ?
      ), recent AS (
        SELECT sum(CASE WHEN success = 0 THEN 1 ELSE 0 END) = 2 AS repeated_failures,
               sum(CASE WHEN success = 1 AND typeof(duration_ms) IN ('integer', 'real')
                        AND duration_ms BETWEEN ? AND ? THEN 1 ELSE 0 END) = 2 AS repeated_slow
        FROM ranked WHERE rank <= 2 GROUP BY repo, phase
      )
      SELECT coalesce(max(repeated_failures), 0) AS failures, coalesce(max(repeated_slow), 0) AS slow
      FROM recent`, [SAMPLE_LIMIT, now - INDEXING_TIP_WINDOW_MS, now, SLOW_BATCH_MS, Number.MAX_SAFE_INTEGER]);
    return { indexingRepeatedFailures: row.failures === 1, indexingRepeatedSlowBatches: row.slow === 1 };
  } catch {
    return { indexingRepeatedFailures: null, indexingRepeatedSlowBatches: null };
  }
}

export function indexingUsageTipReason(signals: UsageTipSignals): string | null {
  const period = `in the last ${INDEXING_TIP_WINDOW_DAYS} days`;
  if (signals.indexingRepeatedFailures === true) {
    return `Indexing batches failed repeatedly for a repository ${period}. Check recent indexing runs to see what failed.`;
  }
  if (signals.indexingRepeatedSlowBatches === true) {
    return `Consecutive indexing batches took at least two minutes each ${period}. Check recent indexing runs to see where time is going.`;
  }
  return null;
}
