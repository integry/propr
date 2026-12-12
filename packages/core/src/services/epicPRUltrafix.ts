import type { Redis } from 'ioredis';
import { ultrafixRoleOptions, type UltrafixRoles, epicPRUltrafixCommandKey, parseEpicPRUltrafixMarker } from '@propr/shared';

/**
 * Starts Ultrafix on a completed epic's pull request. The trigger itself (posting the system
 * `/ultrafix` command and starting the loop) lives in the application, which registers it at
 * startup, so core never imports application code.
 */
export interface EpicPRUltrafixRequest extends UltrafixRoles {
    owner: string;
    repo: string;
    prNumber: number;
    /** The plan whose finalization policy started the loop; keys the once-only marker. */
    draftId: string;
    /** The plan's `ultrafixGoal`, or null for the instance default. */
    goal: number | null;
    /** The plan's `ultrafixMaxCycles`, or null for the instance default. */
    maxCycles: number | null;
    /**
     * Rechecks the finalizer's authority (its lease, and that the plan is not paused). The trigger
     * calls it after its awaited lookups, right before posting or dispatching the command, and again
     * after the awaited post, right before starting the loop from the posted command.
     */
    canStart?: () => Promise<boolean>;
}

/**
 * `started` posted (or dispatched) the command; `loop_active` and `already_requested` found the
 * loop already started for this epic PR. The start is still owed after `pending` (another start
 * holds the claim and has not confirmed a dispatch, or the comment handler ignored the command as a
 * duplicate delivery and no loop started from it yet) and `deferred` (authority was lost before
 * the command was posted or dispatched; a command already posted stays on the PR and is dispatched
 * from that comment when finalization runs again): finalization must run again.
 */
export type EpicPRUltrafixOutcome = 'started' | 'loop_active' | 'already_requested' | 'pending' | 'deferred';

/** Whether the outcome leaves the epic PR's Ultrafix start owed. */
export function epicPRUltrafixStillOwed(outcome: EpicPRUltrafixOutcome): boolean {
    return outcome === 'pending' || outcome === 'deferred';
}

export type EpicPRUltrafixTrigger = (request: EpicPRUltrafixRequest) => Promise<EpicPRUltrafixOutcome>;

/**
 * Whether a comment as GitHub delivers it is an epic PR Ultrafix command that epic finalization
 * registered before posting it: by one of ProPR's logins, carrying the marker for this pull request,
 * with that plan's registration present. Only finalization starts the loop from such a command, and
 * only while it holds the plan's start authority, so a plan paused while the command was being posted
 * keeps the start owed. Finalization's own dispatch omits the marker, so it never matches.
 */
export async function isRegisteredEpicPRUltrafixCommand(
    redis: Pick<Redis, 'get'>,
    pullRequest: { owner: string; repo: string; prNumber: number },
    comment: { body: string; user: { login: string } },
    configuredBotUsernames: Set<string>,
): Promise<boolean> {
    if (!configuredBotUsernames.has(comment.user.login)) return false;
    const marked = parseEpicPRUltrafixMarker(comment.body);
    if (!marked || marked.prNumber !== pullRequest.prNumber) return false;
    const { owner, repo, prNumber } = pullRequest;
    return Boolean(await redis.get(epicPRUltrafixCommandKey(owner, repo, prNumber, marked.draftId)));
}

let trigger: EpicPRUltrafixTrigger | null = null;

/** Registers (or, with null, clears) the trigger that starts Ultrafix on an epic PR. */
export function setEpicPRUltrafixTrigger(next: EpicPRUltrafixTrigger | null): void {
    trigger = next;
}

export function getEpicPRUltrafixTrigger(): EpicPRUltrafixTrigger | null {
    return trigger;
}

const ULTRAFIX_GOAL_MIN = 1;
const ULTRAFIX_GOAL_MAX = 10;

function parseContext(contextConfig: unknown): Record<string, unknown> {
    if (contextConfig && typeof contextConfig === 'object' && !Array.isArray(contextConfig)) {
        return contextConfig as Record<string, unknown>;
    }
    if (typeof contextConfig !== 'string') return {};
    try {
        const parsed = JSON.parse(contextConfig) as unknown;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
        return {};
    }
}

/**
 * The plan's Ultrafix bounds for its epic PR. They apply whether or not the plan asked for
 * Ultrafix on its issue PRs; an unset or invalid value falls back to the instance default (null).
 */
export function resolveEpicPRUltrafixSettings(contextConfig: unknown): UltrafixRoles & { goal: number | null; maxCycles: number | null } {
    const context = parseContext(contextConfig);
    const goal = context.ultrafixGoal;
    const maxCycles = context.ultrafixMaxCycles;
    return {
        ...ultrafixRoleOptions(context),
        goal: Number.isInteger(goal) && (goal as number) >= ULTRAFIX_GOAL_MIN && (goal as number) <= ULTRAFIX_GOAL_MAX
            ? goal as number : null,
        maxCycles: Number.isInteger(maxCycles) && (maxCycles as number) >= 1 ? maxCycles as number : null,
    };
}
