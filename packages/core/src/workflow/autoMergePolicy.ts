/**
 * Repository auto-merge policy (`auto_merge` in `.propr/workflow.yml`) and the
 * pure, fail-closed decision on whether ProPR may arm GitHub auto-merge.
 */

export type AutoMergePolicyMethod = 'merge' | 'squash' | 'rebase';
export const AUTO_MERGE_METHODS: readonly AutoMergePolicyMethod[] = ['merge', 'squash', 'rebase'];
export const AUTO_MERGE_MAX_PROTECTED_PATHS = 200;
/** Default and ceiling for `auto_merge.max_branch_updates_per_hour`. */
export const AUTO_MERGE_DEFAULT_BRANCH_UPDATES_PER_HOUR = 3;
export const AUTO_MERGE_MAX_BRANCH_UPDATES_PER_HOUR = 30;
/**
 * Repository policy itself always needs a human, whatever the configuration says.
 * A directory pattern protects `.propr` itself as well as its descendants, so a
 * symlink or file named `.propr` cannot install repository configuration unattended.
 */
export const ALWAYS_PROTECTED_PATHS: readonly string[] = ['.propr'];

export interface AutoMergeConfig {
    enabled?: boolean;
    method?: AutoMergePolicyMethod;
    protected_paths?: string[];
    /** Update a behind branch from its base and wait for CI on the new head before merging. */
    require_up_to_date?: boolean;
    /** With require_up_to_date, update the next ordinary PR before waiting for its old-head CI. */
    update_before_ci?: boolean;
    /** Most branch updates ProPR requests for one PR in any hour (with `require_up_to_date`). */
    max_branch_updates_per_hour?: number;
}

export type AutoMergeReason =
    | 'armed'
    | 'skipped_protected_path'
    | 'skipped_disabled'
    | 'skipped_empty_diff'
    | 'skipped_policy_invalid'
    | 'skipped_diff_unavailable'
    | AutoMergeUpToDateReason;

/**
 * Decisions taken by `auto_merge.require_up_to_date` after every other gate
 * allowed the merge: the head did not contain the latest base commit.
 */
export type AutoMergeUpToDateReason =
    | 'updated_branch'
    | 'waiting_for_ci_updated_head'
    | 'waiting_branch_update_pending'
    | 'waiting_branch_update_serialized'
    | 'waiting_branch_update_rate_limited'
    | 'waiting_branch_update_conflict'
    | 'waiting_branch_update_failed'
    | 'waiting_base_comparison_unavailable';

/** Where ProPR would arm auto-merge; recorded with each decision. */
export type AutoMergeOpportunity = 'initial_pr' | 'ultrafix_goal' | 'epic_queue_advance' | 'new_head' | 'check_merge';

/** A policy read from the base branch: absent (`config` undefined), valid, or unusable. */
export type AutoMergePolicyInput =
    | { status: 'valid'; config?: AutoMergeConfig }
    | { status: 'invalid'; error: string };

export interface AutoMergeDecisionContext {
    opportunity: AutoMergeOpportunity;
}

export interface AutoMergeDecision {
    arm: boolean;
    reason: AutoMergeReason;
    opportunity: AutoMergeOpportunity;
    /** Changed paths that matched a protected pattern (only for `skipped_protected_path`). */
    matchedPaths?: string[];
    /** Configured method; undefined means the repository default. Only set when armed. */
    method?: AutoMergePolicyMethod;
    /** Human-readable detail for invalid policy decisions. */
    detail?: string;
    /** Set only when armed with `require_up_to_date`: the per-PR hourly update allowance. */
    upToDate?: { maxBranchUpdatesPerHour: number; updateBeforeCi?: true };
}

/** Validate a parsed `auto_merge` block; returns an error message or null. */
export function validateAutoMergeConfig(value: unknown): string | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 'auto_merge must be a mapping';
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
        if (!['enabled', 'method', 'protected_paths', 'require_up_to_date', 'update_before_ci', 'max_branch_updates_per_hour'].includes(key)) return `unknown field auto_merge.${key}`;
    }
    if (record.enabled !== undefined && typeof record.enabled !== 'boolean') return 'auto_merge.enabled must be a boolean';
    if (record.require_up_to_date !== undefined && typeof record.require_up_to_date !== 'boolean') return 'auto_merge.require_up_to_date must be a boolean';
    if (record.update_before_ci !== undefined && typeof record.update_before_ci !== 'boolean') return 'auto_merge.update_before_ci must be a boolean';
    const updates = record.max_branch_updates_per_hour;
    if (updates !== undefined && (!Number.isSafeInteger(updates) || (updates as number) < 1 || (updates as number) > AUTO_MERGE_MAX_BRANCH_UPDATES_PER_HOUR)) {
        return `auto_merge.max_branch_updates_per_hour must be an integer from 1 to ${AUTO_MERGE_MAX_BRANCH_UPDATES_PER_HOUR}`;
    }
    if (record.method !== undefined && !AUTO_MERGE_METHODS.includes(record.method as AutoMergePolicyMethod)) {
        return 'auto_merge.method must be one of merge, squash or rebase';
    }
    if (record.protected_paths !== undefined) return validatePathGlobList(record.protected_paths, 'auto_merge.protected_paths', AUTO_MERGE_MAX_PROTECTED_PATHS);
    return null;
}

/**
 * Validate a list of repository-root-anchored globs (`auto_merge.protected_paths`,
 * `review.risk_paths`); returns an error message or null.
 */
export function validatePathGlobList(paths: unknown, field: string, maxItems: number): string | null {
    if (!Array.isArray(paths) || paths.length > maxItems) return `${field} must be an array of at most ${maxItems} globs`;
    for (const [index, pattern] of paths.entries()) {
        if (typeof pattern !== 'string' || !pattern.trim() || pattern.includes('\0')) {
            return `${field}[${index}] must be a nonempty string without NUL bytes`;
        }
        const glob = trimTrailingSlashes(normalizePath(pattern));
        if (glob.split('/').some(part => part === '..')) return `${field}[${index}] must not contain '..' segments`;
        const unsupported = unsupportedPathGlob(glob);
        if (unsupported) return `${field}[${index}] ${unsupported}`;
        try {
            compileProtectedPathGlob(pattern);
        } catch {
            return `${field}[${index}] is not a valid glob`;
        }
    }
    return null;
}

/** Check only the supported configuration grammar, leaving the matcher unchanged. */
function unsupportedPathGlob(glob: string): string | null {
    if (!glob || glob.split('/').every(part => part === '.')) {
        return `must name a nonempty repository-relative path or glob (use '**' to select all paths)`;
    }
    if (glob.replace(/^(?:\.\/)+/, '').startsWith('!')) {
        return `does not support leading '!' negation; list positive globs only`;
    }
    // Recognize character classes exactly as the matcher does, including a literal
    // first ']' and unmatched '['. Braces inside a class remain literal characters.
    let noMoreClasses = false;
    for (let index = 0; index < glob.length; index++) {
        const char = glob[index];
        if (char === '[' && !noMoreClasses) {
            const close = glob.indexOf(']', index + 2);
            if (close !== -1) { index = close; continue; }
            noMoreClasses = true;
        }
        if (char === '{' || char === '}') {
            return `does not support braces outside a character class; list alternatives separately or use '[{]' and '[}]' for literal braces`;
        }
    }
    return null;
}

/**
 * Normalize a configured pattern. Only patterns are normalized: changed filenames
 * come from Git, where a backslash or surrounding whitespace is a literal character.
 */
function normalizePath(path: string): string {
    return path.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/{2,}/g, '/');
}

/** Strip trailing slashes with a linear scan (a `/\/+$/` regex backtracks quadratically). */
function trimTrailingSlashes(path: string): string {
    let end = path.length;
    while (end > 0 && path[end - 1] === '/') end--;
    return path.slice(0, end);
}

function escapeRegExp(text: string): string {
    return text.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

/** A compiled protected-path glob. */
export interface ProtectedPathMatcher {
    test(path: string): boolean;
}

type CharTest = (char: string) => boolean;

interface GlobState {
    epsilon: number[];
    edges: Array<{ accepts: CharTest; to: number }>;
}

const anyChar: CharTest = () => true;
const notSlash: CharTest = char => char !== '/';
const isSlash: CharTest = char => char === '/';

/** A one-character test with the case-insensitive, dotAll semantics of the original regex. */
function singleCharTest(source: string): CharTest {
    const regex = new RegExp(`^${source}$`, 'is');
    return char => regex.test(char);
}

/**
 * Compile a protected-path glob. Patterns are anchored at the repository root:
 * `*` and `?` stay within one path segment, `**` spans any number of segments,
 * and `[...]` is a character class. `*` matches dotfiles. A pattern that matches a
 * directory protects everything below it, so `docs` and `docs/` equal `docs/**`.
 * Matching is case-insensitive so a differently cased path cannot slip through, and
 * wildcards match line terminators, which Git allows in filenames. Throws on a glob
 * that does not compile (such as a reversed `[z-a]` range); validation rejects those.
 *
 * The glob becomes a state machine that is simulated over the filename, so matching
 * takes time proportional to filename length times pattern length. A backtracking
 * regex would explore exponentially many splits for patterns such as `*a*a*a*b`.
 */
export function compileProtectedPathGlob(pattern: string): ProtectedPathMatcher {
    const glob = trimTrailingSlashes(normalizePath(pattern));
    const states: GlobState[] = [];
    const addState = (): number => states.push({ epsilon: [], edges: [] }) - 1;
    let current = addState();
    const consume = (accepts: CharTest) => {
        const next = addState();
        states[current].edges.push({ accepts, to: next });
        current = next;
    };
    // `[^/]*` or `.*`: a looping state entered without consuming anything.
    const repeat = (accepts: CharTest) => {
        const next = addState();
        states[current].epsilon.push(next);
        states[next].edges.push({ accepts, to: next });
        current = next;
    };
    for (let index = 0; index < glob.length; index++) {
        const char = glob[index];
        if (char === '*') {
            const doubleStar = glob[index + 1] === '*';
            const atSegmentStart = index === 0 || glob[index - 1] === '/';
            const followedBySlash = glob[index + 2] === '/';
            const wholeSegment = doubleStar && atSegmentStart && (followedBySlash || index + 2 === glob.length);
            // `**/` matches zero or more directories; a trailing `**` matches anything;
            // any other `*` (including `**` inside a segment) stays within one segment.
            if (wholeSegment && followedBySlash) {
                // Zero directories, or any text ending in `/`.
                const directories = addState();
                const next = addState();
                states[current].epsilon.push(next, directories);
                states[directories].edges.push({ accepts: anyChar, to: directories }, { accepts: isSlash, to: next });
                current = next;
            } else {
                repeat(wholeSegment ? anyChar : notSlash);
            }
            index += wholeSegment && followedBySlash ? 2 : doubleStar ? 1 : 0;
        } else if (char === '?') {
            consume(notSlash);
        } else if (char === '[') {
            const close = glob.indexOf(']', index + 2);
            if (close === -1) { consume(singleCharTest('\\[')); continue; }
            let body = glob.slice(index + 1, close);
            const negated = body.startsWith('!') || body.startsWith('^');
            if (negated) body = body.slice(1);
            consume(singleCharTest(`[${negated ? '^/' : ''}${body.replace(/[\\\]]/g, '\\$&')}]`));
            index = close;
        } else {
            consume(singleCharTest(escapeRegExp(char)));
        }
    }
    // Matching a directory protects its descendants: accept the pattern itself, or
    // the pattern followed by `/` and anything.
    const accepting = new Set([current]);
    const descendants = addState();
    states[current].edges.push({ accepts: isSlash, to: descendants });
    states[descendants].edges.push({ accepts: anyChar, to: descendants });
    accepting.add(descendants);

    const closure = (active: Set<number>): Set<number> => {
        const stack = [...active];
        while (stack.length) {
            for (const next of states[stack.pop()!].epsilon) {
                if (!active.has(next)) { active.add(next); stack.push(next); }
            }
        }
        return active;
    };
    return {
        test(path: string): boolean {
            let active = closure(new Set([0]));
            for (let index = 0; index < path.length && active.size; index++) {
                const char = path[index];
                const next = new Set<number>();
                for (const state of active) {
                    for (const edge of states[state].edges) if (edge.accepts(char)) next.add(edge.to);
                }
                active = closure(next);
            }
            for (const state of active) if (accepting.has(state)) return true;
            return false;
        },
    };
}

/**
 * Changed paths matched by any protected pattern, including the always-protected ones.
 * Filenames are matched verbatim: rewriting a literal `\\` to `/` would move the
 * file into a different directory and let it slip past segment-scoped wildcards.
 */
export function findProtectedPaths(changedFiles: readonly string[], protectedPaths: readonly string[] = []): string[] {
    const matchers = [...ALWAYS_PROTECTED_PATHS, ...protectedPaths].map(compileProtectedPathGlob);
    const matched = new Set<string>();
    for (const file of changedFiles) {
        if (matchers.some(matcher => matcher.test(file))) matched.add(file);
    }
    return [...matched].sort();
}

/**
 * Decide whether auto-merge may be armed. Every uncertainty fails closed:
 * an unusable policy, an unknown method, a missing or empty diff never arm.
 * `changedFiles` is null when the diff could not be fetched.
 */
export function decideAutoMerge(
    policy: AutoMergePolicyInput,
    changedFiles: readonly string[] | null,
    context: AutoMergeDecisionContext,
): AutoMergeDecision {
    const { opportunity } = context;
    const skip = (reason: Exclude<AutoMergeReason, 'armed'>, extra: Partial<AutoMergeDecision> = {}): AutoMergeDecision =>
        ({ arm: false, reason, opportunity, ...extra });
    if (policy.status !== 'valid') return skip('skipped_policy_invalid', { detail: policy.error });
    const config = policy.config ?? {};
    const invalid = config === null || typeof config !== 'object' ? 'auto_merge must be a mapping' : validateAutoMergeConfig(config);
    if (invalid) return skip('skipped_policy_invalid', { detail: invalid });
    if (config.enabled === false) return skip('skipped_disabled');
    if (!Array.isArray(changedFiles)) return skip('skipped_diff_unavailable');
    const files = changedFiles.filter(file => typeof file === 'string' && file !== '');
    if (files.length === 0) return skip('skipped_empty_diff');
    const matchedPaths = findProtectedPaths(files, config.protected_paths);
    if (matchedPaths.length) return skip('skipped_protected_path', { matchedPaths });
    return {
        arm: true, reason: 'armed', opportunity,
        ...(config.method ? { method: config.method } : {}),
        ...(config.require_up_to_date === true
            ? { upToDate: { maxBranchUpdatesPerHour: config.max_branch_updates_per_hour ?? AUTO_MERGE_DEFAULT_BRANCH_UPDATES_PER_HOUR,
                ...(config.update_before_ci === true ? { updateBeforeCi: true as const } : {}) } }
            : {}),
    };
}

const REASON_TEXT: Record<Exclude<AutoMergeReason, 'armed'>, string> = {
    skipped_protected_path: 'the PR changes protected paths',
    skipped_disabled: '`auto_merge.enabled` is false in the base branch `.propr/workflow.yml`',
    skipped_empty_diff: 'the PR diff is empty',
    skipped_policy_invalid: 'the base branch `.propr/workflow.yml` could not be read or is invalid',
    skipped_diff_unavailable: 'the PR diff could not be fetched from GitHub',
    updated_branch: 'the branch was behind its base, so ProPR updated it and will merge once CI passes on the updated head',
    waiting_for_ci_updated_head: 'CI has not passed yet on the head ProPR updated from the base branch',
    waiting_branch_update_pending: 'a branch update ProPR requested has not produced a new head yet',
    waiting_branch_update_serialized: 'another PR in this repository is being brought up to date first',
    waiting_branch_update_rate_limited: 'the hourly limit of branch updates for this PR (`auto_merge.max_branch_updates_per_hour`) was reached',
    waiting_branch_update_conflict: 'the branch is behind its base and cannot be updated without resolving merge conflicts',
    waiting_branch_update_failed: 'GitHub refused to update the branch from its base',
    waiting_base_comparison_unavailable: 'GitHub could not tell whether the branch contains the latest base commit',
};

const MAX_LISTED_PATHS = 5;

/** One-line explanation for a skipped decision, suitable for a PR comment. */
export function describeAutoMergeDecision(decision: AutoMergeDecision): string {
    if (decision.arm) return 'Auto-merge armed.';
    let why = REASON_TEXT[decision.reason as Exclude<AutoMergeReason, 'armed'>] ?? decision.reason;
    if (decision.reason === 'skipped_protected_path' && decision.matchedPaths?.length) {
        const listed = decision.matchedPaths.slice(0, MAX_LISTED_PATHS).map(path => `\`${path.replace(/`/g, '')}\``).join(', ');
        const more = decision.matchedPaths.length > MAX_LISTED_PATHS ? ` and ${decision.matchedPaths.length - MAX_LISTED_PATHS} more` : '';
        why += ` (${listed}${more})`;
    }
    return `⏸️ **Auto-merge not armed** (\`${decision.reason}\`): ${why}. The \`auto-merge\` label stays in place; a maintainer can review and merge or enable auto-merge manually.`;
}
