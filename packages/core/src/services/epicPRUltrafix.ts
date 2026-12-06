/**
 * Starts Ultrafix on a completed epic's pull request. The trigger itself (posting the system
 * `/ultrafix` command and starting the loop) lives in the application, which registers it at
 * startup, so core never imports application code.
 */
export interface EpicPRUltrafixRequest {
    owner: string;
    repo: string;
    prNumber: number;
    /** The plan whose finalization policy started the loop; keys the once-only marker. */
    draftId: string;
    /** The plan's `ultrafixGoal`, or null for the instance default. */
    goal: number | null;
    /** The plan's `ultrafixMaxCycles`, or null for the instance default. */
    maxCycles: number | null;
}

/** `started` posted the command; the others found the loop already started for this epic PR. */
export type EpicPRUltrafixOutcome = 'started' | 'loop_active' | 'already_requested';

export type EpicPRUltrafixTrigger = (request: EpicPRUltrafixRequest) => Promise<EpicPRUltrafixOutcome>;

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
export function resolveEpicPRUltrafixSettings(contextConfig: unknown): { goal: number | null; maxCycles: number | null } {
    const context = parseContext(contextConfig);
    const goal = context.ultrafixGoal;
    const maxCycles = context.ultrafixMaxCycles;
    return {
        goal: Number.isInteger(goal) && (goal as number) >= ULTRAFIX_GOAL_MIN && (goal as number) <= ULTRAFIX_GOAL_MAX
            ? goal as number : null,
        maxCycles: Number.isInteger(maxCycles) && (maxCycles as number) >= 1 ? maxCycles as number : null,
    };
}
