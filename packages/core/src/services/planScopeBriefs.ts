/**
 * The plan briefs (`task_drafts.initial_prompt`) of the plans issues belong
 * to, read so review, validation and fix prompts can carry the brief's
 * "Constraints", "Out of scope" and "Non-goals" sections. Nothing is stored:
 * the briefs are read each time a prompt is built.
 */
import type { Knex } from 'knex';
import { db } from '../db/connection.js';
import logger from '../utils/logger.js';

export interface PlanScopeBrief {
    draftId: string;
    name: string | null;
    /** The plan brief as written; empty when the plan has none. */
    brief: string;
}

/**
 * The briefs of every plan holding one of `issueNumbers` (`plan_issues`), in
 * draft id order. A failed read resolves to no brief (logged) rather than
 * failing the prompt it would have added to.
 */
export async function loadPlanBriefsForIssues(
    repository: string, issueNumbers: readonly number[], { database = db }: { database?: Knex } = {},
): Promise<PlanScopeBrief[]> {
    if (issueNumbers.length === 0) return [];
    try {
        const draftIds = database('plan_issues').where({ repository }).whereIn('issue_number', [...issueNumbers])
            .whereNotNull('draft_id').distinct('draft_id');
        const rows = await database('task_drafts').where({ repository }).whereIn('draft_id', draftIds)
            .orderBy('draft_id', 'asc').select('draft_id', 'name', 'initial_prompt') as Array<{ draft_id: string; name?: string | null; initial_prompt?: string | null }>;
        return rows.map(row => ({ draftId: row.draft_id, name: row.name ?? null, brief: row.initial_prompt ?? '' }));
    } catch (error) {
        logger.warn({ repository, issueNumbers, error: (error as Error).message }, 'Could not read the plan briefs of linked issues; continuing without plan constraints');
        return [];
    }
}
