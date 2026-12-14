import type { IssueRef } from '../utils/workerStateManager.types.js';

/** The issue or pull request a task acts on. */
export interface IntentTarget {
    repoOwner: string;
    repoName: string;
    number: number;
    kind: 'issue' | 'pr';
    triggeringLabel?: string;
    /** Only these local triggers may release processing labels; [] means none. */
    releaseProcessingFor?: string[];
}

function retainedScope(data: Record<string, unknown>) {
    const scope = data.processingLabelPending === true ? [] : data.releaseProcessingFor;
    return Array.isArray(scope) ? { releaseProcessingFor: scope.filter(item => typeof item === 'string') } : {};
}

export function taskIntentTarget(data: Record<string, unknown>, type = typeof data.type === 'string' ? data.type : undefined): IntentTarget | null {
    // Goals, imports and system maintenance are not issue implementations.
    if (data.goalId || data.taskDescription || !type || !['issue', 'pr-comment', 'review', 'merge_conflict'].includes(type)) return null;
    const repository = typeof data.repository === 'string' ? data.repository.split('/') : [];
    const repoOwner = typeof data.repoOwner === 'string' ? data.repoOwner : repository[0];
    const repoName = typeof data.repoName === 'string' ? data.repoName : repository[1];
    const pr = data.pullRequestNumber ?? data.prNumber;
    const kind = pr !== undefined || ['pr-comment', 'review', 'merge_conflict'].includes(type) ? 'pr' : 'issue';
    const number = pr ?? data.number ?? data.issueNumber;
    if (!repoOwner || !repoName || typeof number !== 'number' || number <= 0) return null;
    return { repoOwner, repoName, number, kind, ...retainedScope(data),
        ...(typeof data.triggeringLabel === 'string' ? { triggeringLabel: data.triggeringLabel } : {}) };
}

export function sameResource(a: IntentTarget, b: IntentTarget): boolean {
    return a.kind === b.kind && a.number === b.number
        && a.repoOwner.toLowerCase() === b.repoOwner.toLowerCase()
        && a.repoName.toLowerCase() === b.repoName.toLowerCase();
}

/** Only ordinary single-model label deliveries have an unambiguous initial marker check. */
function checksInitialMarker(data: Record<string, unknown>): data is Record<string, unknown> & { initialProcessingMarkers: string[] } {
    return !!data.isChildJob && data.hasDispatchSibling === false && !data.isRetryFromRateLimit && !data.replacesTaskId
        && Array.isArray(data.initialProcessingMarkers) && data.initialProcessingMarkers.length > 0;
}

// The parent only dispatches children. Even when it remains in the queue
// beside a child, it cannot authorize that child's processing-label delete.
function labelDispatcher(data: Record<string, unknown>): boolean {
    return !data.isChildJob && (Array.isArray(data.legacyProcessingMarkers) || Array.isArray(data.durableTriggerExclusions));
}

export function startsWithoutClaim(data: Record<string, unknown>): boolean {
    return labelDispatcher(data) || checksInitialMarker(data);
}

/** A new child must not start or clean up behind another worker's label.
 * No general ownership inference: a resumed job may see its own marker. */
export function initialProcessingMarker(
    data: Record<string, unknown>, labels: Array<string | { name?: string }> = [],
): string | undefined {
    if (!checksInitialMarker(data)) return;
    const markers = new Set(data.initialProcessingMarkers.map((name: string) => name.toLowerCase()));
    return labels.map(label => typeof label === 'string' ? label : label.name).find(name => name && markers.has(name.toLowerCase()));
}

/** The job data fields a task keeps in its state; `requestedBy` names a plugin that created the task. */
export const TASK_INTENT_CARRIED_FIELDS = ['triggeringLabel', 'modelName', 'agentAlias', 'correlationId', 'requestedBy'] as const;

/** Persist only the small reference needed for intent, display and task identity. */
export function taskIntentIssueRef(data: object, target: IntentTarget): IssueRef {
    const fields = data as Record<string, unknown>;
    return {
        number: target.number, repoOwner: target.repoOwner, repoName: target.repoName,
        type: target.kind === 'pr' ? 'pr-comment' : 'issue',
        ...(target.kind === 'pr' ? { pullRequestNumber: target.number } : {}),
        // A queued or deferred task is not evidence that we added a label.
        ...(target.kind === 'issue' && startsWithoutClaim(fields) ? { processingLabelPending: true } : {}),
        // Runtime recovery must match both SQLite history and the Redis task
        // state to the exact issue-dispatch occurrence, not just its issue.
        ...(target.kind === 'issue' && typeof fields.durableDispatchId === 'string'
            ? { durableDispatchId: fields.durableDispatchId } : {}),
        ...Object.fromEntries(TASK_INTENT_CARRIED_FIELDS.flatMap(key =>
            typeof fields[key] === 'string' ? [[key, fields[key]]] : [])),
    };
}

/** A queued child can be paired with an already confirmed worker. Prefer
 * the persisted state. When the job has never started, allow no cleanup. */
export function withdrawalCandidate(target: IntentTarget, data: Record<string, unknown>, state: { issueRef: IssueRef } | null): IntentTarget {
    const pending = labelDispatcher(data) || (state?.issueRef ? state.issueRef.processingLabelPending === true : checksInitialMarker(data));
    return pending ? { ...target, releaseProcessingFor: [] } : target;
}

export function withdrawalScope(target: IntentTarget, candidates: Iterable<{ target: IntentTarget }>): IntentTarget {
    const refs = Array.from(candidates, entry => entry.target);
    // A closure stops every trigger. Preserve the union of local claims for
    // delayed cleanup, not the list of all configured processing labels.
    if (!refs.some(ref => ref.releaseProcessingFor || ref.triggeringLabel)) return target;
    const owned = refs.flatMap(ref => !ref.releaseProcessingFor && ref.triggeringLabel ? [ref.triggeringLabel] : []);
    return { ...target, releaseProcessingFor: [...new Set(owned)] };
}

export function withdrawalLabels(target: IntentTarget, triggers: string[], staleDone: string[]): string[] {
    // Direct worker cleanup has no sibling scan: only its own trigger is
    // evidence. Leave unscoped, triggerless legacy requests unchanged.
    const scope = target.releaseProcessingFor ?? (target.triggeringLabel ? [target.triggeringLabel] : triggers);
    return [...new Set(triggers)].flatMap(trigger => [
        ...(scope.includes(trigger) ? [`${trigger}-processing`] : []),
        `${trigger}-waiting`, ...staleDone.filter(label => label === `${trigger}-done`),
    ]);
}
