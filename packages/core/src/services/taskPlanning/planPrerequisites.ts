/**
 * Plan prerequisites: a plan may wait for other plans (in any repository) to land before it starts.
 *
 * Stored in `task_draft_dependencies` (`draft_id` waits for `depends_on_draft_id`). They can be set
 * while the plan has not started; a plan cannot depend on itself and a change that would create a
 * cycle is refused. A plan another plan depends on cannot be deleted.
 */
import type { Knex } from 'knex';
import { db } from '../../db/connection.js';
import { lockPlanRow, planStartInProgress } from './planStartAdmission.js';

/** At most this many prerequisites per plan. */
export const MAX_PLAN_PREREQUISITES = 20;

export type PlanPrerequisiteErrorCode =
    | 'PLAN_PREREQUISITE_SELF'
    | 'PLAN_PREREQUISITE_CYCLE'
    | 'PLAN_PREREQUISITE_NOT_FOUND'
    | 'PLAN_PREREQUISITE_LIMIT'
    | 'PLAN_ALREADY_STARTED'
    | 'PLAN_START_IN_PROGRESS'
    | 'PLAN_HAS_DEPENDENTS';

/** A refused prerequisite change or plan deletion; `status` is the HTTP status the routes answer with. */
export class PlanPrerequisiteError extends Error {
    constructor(readonly code: PlanPrerequisiteErrorCode, message: string, readonly status: number, readonly details?: Record<string, unknown>) {
        super(message);
        this.name = 'PlanPrerequisiteError';
    }
}

/** A prerequisite plan as the plan surfaces report it. */
export interface PlanPrerequisite {
    planId: string;
    name: string | null;
    /** `owner/repo` of the prerequisite plan. */
    repository: string;
    /** When the prerequisite landed in its base branch; null while it has not. */
    landedAt: string | null;
}

/** A plan that depends on another. */
export interface PlanDependent {
    planId: string;
    name: string | null;
    repository: string;
}

interface DatabaseOption { database?: Knex }

/** The row fields a caller's read check receives for each requested prerequisite. */
export interface PrerequisiteCandidate {
    draft_id: string;
    user_id: string | null;
    repository: string;
    name: string | null;
}

/** The plan's prerequisites, in the order they were added. */
export async function listPlanPrerequisites(draftId: string, { database = db }: DatabaseOption = {}): Promise<PlanPrerequisite[]> {
    const rows = await database('task_draft_dependencies as d')
        .join('task_drafts as p', 'p.draft_id', 'd.depends_on_draft_id')
        .where('d.draft_id', draftId)
        .orderBy('d.created_at').orderBy('d.depends_on_draft_id')
        .select('p.draft_id', 'p.name', 'p.repository', 'p.landed_at') as Array<{ draft_id: string; name: string | null; repository: string; landed_at: unknown }>;
    return rows.map(row => ({ planId: row.draft_id, name: row.name ?? null, repository: row.repository, landedAt: landedAtOf(row.landed_at) }));
}

/** The prerequisites of each plan, for list views. */
export async function listPlanPrerequisiteIds(draftIds: string[], { database = db }: DatabaseOption = {}): Promise<Map<string, string[]>> {
    const byPlan = new Map<string, string[]>();
    if (!draftIds.length) return byPlan;
    const rows = await database('task_draft_dependencies').whereIn('draft_id', draftIds)
        .orderBy('created_at').orderBy('depends_on_draft_id').select('draft_id', 'depends_on_draft_id') as Array<{ draft_id: string; depends_on_draft_id: string }>;
    for (const row of rows) byPlan.set(row.draft_id, [...byPlan.get(row.draft_id) ?? [], row.depends_on_draft_id]);
    return byPlan;
}

/** The prerequisites that have not landed yet. */
export async function unlandedPlanPrerequisites(draftId: string, options: DatabaseOption = {}): Promise<PlanPrerequisite[]> {
    return (await listPlanPrerequisites(draftId, options)).filter(prerequisite => !prerequisite.landedAt);
}

/** The plans that list this plan as a prerequisite. */
export async function listPlanDependents(draftId: string, { database = db }: DatabaseOption = {}): Promise<PlanDependent[]> {
    const rows = await database('task_draft_dependencies as d')
        .join('task_drafts as p', 'p.draft_id', 'd.draft_id')
        .where('d.depends_on_draft_id', draftId)
        .orderBy('p.created_at').orderBy('p.draft_id')
        .select('p.draft_id', 'p.name', 'p.repository') as Array<{ draft_id: string; name: string | null; repository: string }>;
    return rows.map(row => ({ planId: row.draft_id, name: row.name ?? null, repository: row.repository }));
}

/** Refuses deleting a plan another plan depends on, naming the dependents. */
export async function assertPlanDeletable(draftId: string, options: DatabaseOption = {}): Promise<void> {
    const dependents = await listPlanDependents(draftId, options);
    if (!dependents.length) return;
    const names = dependents.map(dependent => `"${dependent.name || dependent.planId}" (${dependent.repository})`).join(', ');
    throw new PlanPrerequisiteError('PLAN_HAS_DEPENDENTS',
        `This plan is a prerequisite of ${names}. Remove it from their prerequisites before deleting it.`, 409, { dependents });
}

/**
 * Whether the plan has started: one of its issues left `pending`, it has an execution queue, or it
 * reached a terminal or pull-request status. A waiting plan has not started.
 */
export async function planHasStarted(draftId: string, { database = db }: DatabaseOption = {}): Promise<boolean> {
    const draft = await database('task_drafts').where({ draft_id: draftId }).first('status') as { status?: string | null } | undefined;
    if (!draft) return false;
    if (['pr_created', 'merged'].includes(draft.status ?? '')) return true;
    const issue = await database('plan_issues').where({ draft_id: draftId }).whereNot('status', 'pending').first('id');
    if (issue) return true;
    const queue = await database('epic_execution_queues').where({ draft_id: draftId }).first('draft_id').catch(() => undefined);
    return Boolean(queue);
}

export interface SetPlanPrerequisitesOptions extends DatabaseOption {
    /**
     * The caller may add a plan only when it can read it under the plan access rules. Called for
     * each prerequisite not already on the plan; false refuses it as not found.
     */
    canRead: (candidate: PrerequisiteCandidate) => boolean | Promise<boolean>;
    /** The clock start admissions are judged by (tests). */
    now?: () => number;
}

/**
 * Replaces the plan's prerequisites. Refuses a self-dependency, an unknown or unreadable plan, a
 * change to a plan that has started or whose start has been admitted (see `planStartAdmission`),
 * and a change that would create a cycle. Setting the same list again is accepted at any time.
 *
 * The change runs in one transaction under the plan row's lock, the same lock a start's admission
 * takes, so a start and a prerequisite change are ordered: a change made first is seen by the
 * start's waiting check, and a change made after an admission is refused.
 */
export async function setPlanPrerequisites(draftId: string, prerequisiteIds: readonly string[],
    { database = db, canRead, now = Date.now }: SetPlanPrerequisitesOptions): Promise<PlanPrerequisite[]> {
    const requested = [...new Set(prerequisiteIds)];
    if (requested.includes(draftId)) throw new PlanPrerequisiteError('PLAN_PREREQUISITE_SELF', 'A plan cannot depend on itself.', 400, { planId: draftId });
    if (requested.length > MAX_PLAN_PREREQUISITES) {
        throw new PlanPrerequisiteError('PLAN_PREREQUISITE_LIMIT', `A plan can have at most ${MAX_PLAN_PREREQUISITES} prerequisites.`, 400);
    }
    const work = async (trx: Knex) => {
        const current = (await trx('task_draft_dependencies').where({ draft_id: draftId }).select('depends_on_draft_id') as Array<{ depends_on_draft_id: string }>)
            .map(row => row.depends_on_draft_id);
        const unchanged = current.length === requested.length && requested.every(id => current.includes(id));
        if (unchanged) return;
        const draft = await lockPlanRow<{ start_admission?: unknown; pending_start?: unknown }>(trx, draftId, ['start_admission', 'pending_start']);
        if (draft && planStartInProgress(draft, now)) {
            throw new PlanPrerequisiteError('PLAN_START_IN_PROGRESS',
                'A start of this plan has been admitted and is running, so its prerequisites cannot change now. They can change again if the start is refused.', 409);
        }
        if (await planHasStarted(draftId, { database: trx })) {
            throw new PlanPrerequisiteError('PLAN_ALREADY_STARTED', 'Prerequisites can only be changed before the plan starts.', 409);
        }
        await assertReadable(trx, requested.filter(id => !current.includes(id)), canRead);
        const cycle = await findCycle(trx, draftId, requested);
        if (cycle) {
            throw new PlanPrerequisiteError('PLAN_PREREQUISITE_CYCLE',
                `These prerequisites would create a cycle: ${cycle.join(' → ')}.`, 409, { cycle });
        }
        await trx('task_draft_dependencies').where({ draft_id: draftId }).delete();
        // created_at keeps the requested order.
        const base = Date.now();
        for (const [index, id] of requested.entries()) {
            await trx('task_draft_dependencies').insert({ draft_id: draftId, depends_on_draft_id: id, created_at: new Date(base + index).toISOString() });
        }
    };
    if ((database as Knex.Transaction).isTransaction) await work(database);
    else await database.transaction(trx => work(trx));
    return listPlanPrerequisites(draftId, { database });
}

/** Refuses prerequisites the caller cannot read, as not found. */
async function assertReadable(database: Knex, added: string[], canRead: SetPlanPrerequisitesOptions['canRead']): Promise<void> {
    if (!added.length) return;
    const rows = await database('task_drafts').whereIn('draft_id', added).select('draft_id', 'user_id', 'repository', 'name') as PrerequisiteCandidate[];
    const readable = new Set<string>();
    for (const row of rows) if (await canRead(row)) readable.add(row.draft_id);
    const missing = added.filter(id => !readable.has(id));
    if (missing.length) {
        throw new PlanPrerequisiteError('PLAN_PREREQUISITE_NOT_FOUND', `Prerequisite plan not found: ${missing.join(', ')}.`, 404, { planIds: missing });
    }
}

/**
 * Walks the prerequisites of each requested plan; a walk that reaches `draftId` means the change
 * would close a cycle. Returns the cycle (starting and ending with `draftId`), or null.
 */
async function findCycle(database: Knex, draftId: string, requested: readonly string[]): Promise<string[] | null> {
    const parent = new Map<string, string>();
    const queue: string[] = [];
    for (const id of requested) {
        if (parent.has(id)) continue;
        parent.set(id, draftId);
        queue.push(id);
    }
    while (queue.length) {
        const frontier = queue.splice(0, queue.length);
        const edges = await database('task_draft_dependencies').whereIn('draft_id', frontier)
            .select('draft_id', 'depends_on_draft_id') as Array<{ draft_id: string; depends_on_draft_id: string }>;
        for (const edge of edges) {
            if (edge.depends_on_draft_id === draftId) {
                const chain: string[] = [];
                for (let node: string | undefined = edge.draft_id; node && node !== draftId; node = parent.get(node)) chain.push(node);
                return [draftId, ...chain.reverse(), draftId];
            }
            if (parent.has(edge.depends_on_draft_id)) continue;
            parent.set(edge.depends_on_draft_id, edge.draft_id);
            queue.push(edge.depends_on_draft_id);
        }
    }
    return null;
}

function landedAtOf(value: unknown): string | null {
    if (value === null || value === undefined || value === '') return null;
    if (value instanceof Date) return value.toISOString();
    return String(value);
}
