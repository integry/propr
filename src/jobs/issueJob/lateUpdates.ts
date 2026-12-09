import { resolveIssueUpdateOrder, type IssueUpdate } from '@propr/core';

/**
 * Splits text into lines the way intake compares it: CRLF and CR line endings
 * are equivalent to LF, so text from a rejected edit cannot reappear as a new
 * line merely because a later edit changed its line ending. Indentation and
 * trailing spaces are kept; they are meaningful Markdown.
 */
function bodyLines(text: string): string[] {
    return text.replace(/\r\n?/g, '\n').split('\n');
}

type DiffOp = { kind: 'same' | 'removed' | 'added'; line: string };

/** Beyond this many line pairs, fall back to matching lines by content. */
const MAX_LCS_CELLS = 4_000_000;

function lineOperations(a: readonly string[], b: readonly string[]): DiffOp[] {
    const n = a.length, m = b.length;
    if ((n + 1) * (m + 1) > MAX_LCS_CELLS) {
        // Conservative: any line present on both sides counts as unchanged, so
        // unchanged text is never presented as an addition.
        const before = new Set(a), after = new Set(b);
        return [...a.filter(line => !after.has(line)).map(line => ({ kind: 'removed' as const, line })),
            ...b.map(line => ({ kind: before.has(line) ? 'same' as const : 'added' as const, line }))];
    }
    const width = m + 1;
    const lcs = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            lcs[i * width + j] = a[i] === b[j] ? lcs[(i + 1) * width + j + 1] + 1 : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
        }
    }
    const ops: DiffOp[] = [];
    let i = 0, j = 0;
    while (i < n && j < m) {
        if (a[i] === b[j]) { ops.push({ kind: 'same', line: a[i] }); i++; j++; }
        else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) ops.push({ kind: 'removed', line: a[i++] });
        else ops.push({ kind: 'added', line: b[j++] });
    }
    while (i < n) ops.push({ kind: 'removed', line: a[i++] });
    while (j < m) ops.push({ kind: 'added', line: b[j++] });
    return ops;
}

/**
 * The edit's actual hunks, without context lines. Lines the edit left
 * unchanged never appear, even between changed lines: they may come from an
 * earlier edit that was rejected. When `authorizedLines` is given, only
 * authorized text is reproduced: an added line that already existed in the
 * edited body without being authorized (text an editor only moved) is
 * withheld rather than attributed to them, and a removed line outside the
 * authorized scope (rejected text the editor deleted) is counted, not quoted.
 */
export function renderIssueBodyDiff(before: string, after: string, authorizedLines?: ReadonlySet<string>): string {
    const a = bodyLines(before), b = bodyLines(after);
    const previous = new Set(a);
    const unauthorized = (line: string) => Boolean(authorizedLines && line.trim() && !authorizedLines.has(line));
    const ops = lineOperations(a, b);
    const hunks: string[] = [];
    let withheldMoved = 0, withheldRemoved = 0;
    let oldLine = 1, newLine = 1;
    for (let k = 0; k < ops.length;) {
        if (ops[k].kind === 'same') { oldLine++; newLine++; k++; continue; }
        const removed: string[] = [], added: string[] = [];
        const start = { old: oldLine, new: newLine };
        for (; k < ops.length && ops[k].kind !== 'same'; k++) {
            const { kind, line } = ops[k];
            if (kind === 'removed') {
                oldLine++;
                if (unauthorized(line)) withheldRemoved++;
                else removed.push(line);
                continue;
            }
            newLine++;
            if (previous.has(line) && unauthorized(line)) withheldMoved++;
            else added.push(line);
        }
        if (!removed.length && !added.length) continue;
        hunks.push([`@@ -${start.old},${removed.length} +${start.new},${added.length} @@`,
            ...removed.map(line => `-${line}`), ...added.map(line => `+${line}`)].join('\n'));
    }
    const plural = (count: number) => `${count} ${count === 1 ? 'line' : 'lines'}`;
    if (withheldMoved) hunks.push(`(${plural(withheldMoved)} moved from unauthorized text withheld)`);
    if (withheldRemoved) hunks.push(`(${plural(withheldRemoved)} of unauthorized text removed; content withheld)`);
    return hunks.join('\n');
}

type RenderedUpdate = { author: string; issuedAt: string; orderUncertain?: true; issueComment?: string; bodyDiff?: string };

/**
 * Renders updates in resolved chronological order, extending the authorized
 * lines only with accepted additions. The map preserves that order.
 */
function renderUpdates(updates: readonly IssueUpdate[], authorizedBody: string | null | undefined): Map<string, RenderedUpdate> {
    const authorized = new Set(bodyLines(authorizedBody ?? ''));
    const rendered = new Map<string, RenderedUpdate>();
    const { ordered, uncertain } = resolveIssueUpdateOrder(updates, authorizedBody);
    for (const update of ordered) {
        const base = { author: update.actor, issuedAt: new Date(update.time).toISOString(), ...(uncertain.has(update.id) ? { orderUncertain: true as const } : {}) };
        if (update.kind === 'comment') {
            rendered.set(update.id, { ...base, issueComment: update.text });
            continue;
        }
        const bodyDiff = renderIssueBodyDiff(update.before ?? '', update.text, authorized);
        bodyDiff.split('\n').filter(line => line.startsWith('+')).forEach(line => authorized.add(line.slice(1)));
        rendered.set(update.id, { ...base, bodyDiff });
    }
    return rendered;
}

export interface IssueUpdatePromptOptions {
    /** Updates applied by earlier invocations of this run; they remain part of the authorized scope. */
    applied?: readonly IssueUpdate[];
    /** The trigger-time body the prompt was built from. */
    authorizedBody?: string | null;
}

type UpdateStatus = 'applied_earlier' | 'new' | 'new_received_late';

export function issueUpdatePrompt(updates: readonly IssueUpdate[], continuation: boolean, options: IssueUpdatePromptOptions = {}): string {
    if (!updates.length) return '';
    const applied = options.applied ?? [];
    const rendered = renderUpdates([...applied, ...updates], options.authorizedBody);
    const intro = [
        'Updates to the issue from authorized maintainers, in chronological order. Use the latest authorized scope if an update changes the original issue: the latest is the last in this order, not the last received. Entries marked "orderUncertain" were issued in the same second as other entries and their relative order could not be established: their position does not decide precedence among them. Where such entries conflict, do not pick one by position; implement the parts they agree on, and report the unresolved conflict in your summary so a maintainer can settle it. Lines beginning with minus in a bodyDiff were removed and are not instructions.',
        continuation ? 'Continue the existing implementation at this turn boundary, preserving unrelated work already present in the worktree. Reassess and validate the changes before reporting completion.' : '',
    ];
    if (!applied.length) return [...intro, JSON.stringify([...rendered.values()], null, 2)].filter(Boolean).join('\n\n');
    // One history in effective order: a delayed update issued before one already
    // applied is older context and must not be presented as superseding it.
    const fresh = new Set(updates.map(update => update.id));
    const order = [...rendered.keys()];
    const lastApplied = order.reduce((last, id, index) => fresh.has(id) ? last : index, -1);
    const status = (id: string, index: number): UpdateStatus => !fresh.has(id) ? 'applied_earlier' : index < lastApplied ? 'new_received_late' : 'new';
    const history = order.map((id, index) => ({ status: status(id, index), ...rendered.get(id) }));
    return [
        ...intro,
        'The complete authorized update history of this run. Entries with status "applied_earlier" were applied in earlier turns; they still define the current scope and explain why the worktree differs from the original issue. Apply the entries with status "new" now. An entry with status "new_received_late" was received only now but was issued before updates already applied: treat it as older context, and wherever it conflicts with a later entry, the later entry is the current scope.',
        JSON.stringify(history, null, 2),
    ].filter(Boolean).join('\n\n');
}

export function newIssueUpdates(updates: readonly IssueUpdate[], seen: ReadonlySet<string>): IssueUpdate[] {
    return updates.filter(update => !seen.has(update.id));
}

interface BoundaryOptions<Result extends { success: boolean }> {
    read: () => Promise<IssueUpdate[]>;
    canContinue: () => Promise<boolean>;
    execute: (prompt: string, continuation: boolean) => Promise<Result>;
    record: (updates: IssueUpdate[], outcome: 'applied' | 'agent_failed' | 'no_boundary', continuation: boolean) => Promise<void>;
    /** The trigger-time body; body diffs are attributed against it. */
    authorizedBody?: string | null;
    /**
     * Called once, before the initial invocation is built, with the updates
     * read for it. Returns which updates that invocation's ordinary context
     * carries (a trigger-time comment, for example), whether read now or
     * stored only later. One stored later is reconciled with the initial
     * invocation's outcome, without being delivered again, only when its
     * ordering evidence confirms the precedence that invocation gave it:
     * ordered before every update delivered through the update stream. If it
     * is ordered after one, or its order is uncertain, the agent may have
     * implemented the earlier update as the latest scope, so it is delivered
     * in a continuation carrying the complete ordered history instead.
     */
    ordinaryContext?: (initial: readonly IssueUpdate[]) => (update: IssueUpdate) => boolean;
}

/**
 * Ordinary-context updates whose stored ordering evidence does not confirm the
 * precedence ordinary context gave them: ordered after an update delivered
 * through the update stream, or not ordered against one with certainty.
 */
function contextPrecedenceChanged(context: readonly IssueUpdate[], streamed: readonly IssueUpdate[], authorizedBody: string | null | undefined): Set<string> {
    if (!context.length || !streamed.length) return new Set();
    const { ordered, uncertain } = resolveIssueUpdateOrder([...streamed, ...context], authorizedBody);
    const streamIds = new Set(streamed.map(update => update.id));
    const firstStreamed = ordered.findIndex(update => streamIds.has(update.id));
    return new Set(context.filter(update => uncertain.has(update.id) || ordered.findIndex(entry => entry.id === update.id) > firstStreamed)
        .map(update => update.id));
}

export async function runIssueUpdateTurns<Result extends { success: boolean }>(options: BoundaryOptions<Result>) {
    const seen = new Set<string>();
    const applied = new Set<string>();
    // Every fresh invocation restates the scope already accepted in this run.
    const appliedUpdates: IssueUpdate[] = [];
    // Updates delivered through the update stream, which tells the agent the last is the latest scope.
    const streamed: IssueUpdate[] = [];
    // Ordinary-context updates settled with the initial invocation's outcome; they are not redirected.
    const contextSettled = new Set<string>();
    let inContext: (update: IssueUpdate) => boolean = () => false;
    // The initial invocation's outcome, once it has run.
    const initial: { outcome?: 'applied' | 'agent_failed' } = {};
    const settle = async (updates: IssueUpdate[], outcome: 'applied' | 'agent_failed', continuation: boolean) => {
        if (!updates.length || !await options.canContinue()) return;
        if (outcome === 'applied') updates.forEach(update => { applied.add(update.id); appliedUpdates.push(update); });
        await options.record(updates, outcome, continuation);
    };
    const readPending = async () => {
        const updates = newIssueUpdates(await options.read(), seen);
        const { outcome } = initial;
        if (!outcome) return updates;
        // Ordinary context stored only after the initial invocation was built:
        // reconcile it with that invocation's outcome instead of delivering it
        // again, unless its ordering evidence shows that invocation could have
        // given a stream update precedence over it.
        const context = updates.filter(inContext);
        const reorder = outcome === 'applied' ? contextPrecedenceChanged(context, streamed, options.authorizedBody) : new Set<string>();
        const delivered = context.filter(update => !reorder.has(update.id));
        delivered.forEach(update => { seen.add(update.id); contextSettled.add(update.id); });
        await settle(delivered, outcome, false);
        return updates.filter(update => !inContext(update) || reorder.has(update.id));
    };
    const run = async (updates: IssueUpdate[], continuation: boolean, delivered: IssueUpdate[] = []) => {
        [...updates, ...delivered].forEach(update => seen.add(update.id));
        streamed.push(...updates);
        delivered.forEach(update => contextSettled.add(update.id));
        const prompt = issueUpdatePrompt(updates, continuation, { applied: appliedUpdates, authorizedBody: options.authorizedBody });
        const result = await options.execute(prompt, continuation);
        await settle([...updates, ...delivered], result.success ? 'applied' : 'agent_failed', continuation);
        return result;
    };

    const first = await readPending();
    inContext = options.ordinaryContext?.(first) ?? inContext;
    let result = await run(first.filter(update => !inContext(update)), false, first.filter(inContext));
    initial.outcome = result.success ? 'applied' : 'agent_failed';
    // Normal providers do not all expose a live steer channel. Run the new
    // instructions against the same worktree at the next safe turn boundary.
    for (let pass = 0; result.success && pass < 2; pass++) {
        const pending = await readPending();
        if (!pending.length || !await options.canContinue()) break;
        result = await run(pending, true);
    }
    const remaining = await readPending();
    if (remaining.length && await options.canContinue()) await options.record(remaining, 'no_boundary', true);
    return { result, applied, contextSettled };
}

/**
 * The comments that existed when processing was triggered; later comments
 * reach the agent only through authorized intake. Comment and trigger
 * timestamps have one-second resolution, so a comment in the trigger's own
 * second may have been posted after the trigger. The comment list cannot
 * place it: a deleted comment shifts every later position. Such a comment is
 * admitted only if `authorize` accepts it on the terms intake applies to late
 * updates; it is excluded when no authorization is given or the check fails.
 */
export async function triggerTimeComments<Comment extends { id: number; created_at?: string | null }>(comments: readonly Comment[],
    trigger: { since: number; retryCommentId?: number; authorize?: (comment: Comment) => Promise<boolean> }): Promise<Comment[]> {
    const { since, retryCommentId, authorize } = trigger;
    const sorted = [...comments].sort((x, y) => x.id - y.id);
    const admitted = await Promise.all(sorted.map(async comment => {
        if (comment.id === retryCommentId || !comment.created_at) return true;
        const created = Date.parse(comment.created_at);
        if (created < since) return true;
        if (created >= since + 1000 || !authorize) return false;
        return authorize(comment).catch(() => false);
    }));
    return sorted.filter((_, index) => admitted[index]);
}

/**
 * Removes from ordinary comment context each comment in the trigger's own
 * second that intake also stored as a late update. Such a comment may postdate
 * the trigger, so it belongs to the ordered update stream: there its stored
 * record keeps the ordering evidence (its timestamp, comment id, and the issue
 * body it observed) against body edits in that second, and its outcome is
 * recorded and counted like any other update. Earlier comments, the retry
 * request, and same-second comments intake has not stored stay ordinary context.
 */
export function withoutStoredTriggerSecondComments<Comment extends { id: number; created_at?: string | null }>(comments: readonly Comment[],
    stored: readonly IssueUpdate[], trigger: { since: number; retryCommentId?: number }): Comment[] {
    const storedIds = new Set(stored.flatMap(update => update.kind === 'comment' && update.commentId !== undefined ? [update.commentId] : []));
    return comments.filter(comment => comment.id === trigger.retryCommentId || !comment.created_at
        || Date.parse(comment.created_at) < trigger.since || !storedIds.has(comment.id));
}
