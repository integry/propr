import { ultrafixRoleOptions, type UltrafixRoles, type UltrafixValidationMode } from '@propr/shared';

export interface PlannerUltrafixSettings extends UltrafixRoles {
    runUltrafix: boolean;
    goal: number | null;
    maxCycles: number | null;
    /** The plan's validation mode; absent or null: the instance value. */
    validation?: UltrafixValidationMode | null;
}

export interface ImplementationPrUltrafixTrigger extends UltrafixRoles {
    goal: number | null;
    maxCycles: number | null;
    /** Passed on as the `validate=` key of the automatic `/ultrafix`. */
    validation: UltrafixValidationMode | null;
}

/**
 * Resolve the single Ultrafix bootstrap, if any, for an implementation PR.
 *
 * A source-issue label is an independent opt-in, but Planner settings retain
 * ownership of their configured overrides when both inputs are present.
 */
export function resolveImplementationPrUltrafixTrigger(
    sourceIssueLabels: ReadonlyArray<{ name: string }>,
    plannerSettings: PlannerUltrafixSettings,
): ImplementationPrUltrafixTrigger | null {
    const hasSourceIssueLabel = sourceIssueLabels.some((label) => label.name === 'ultrafix');
    if (!hasSourceIssueLabel && !plannerSettings.runUltrafix) return null;

    return {
        goal: plannerSettings.runUltrafix ? plannerSettings.goal : null,
        maxCycles: plannerSettings.runUltrafix ? plannerSettings.maxCycles : null,
        // A plan-wide setting: it applies however the pull request's loop was requested.
        ...ultrafixRoleOptions({ ...plannerSettings }),
        validation: plannerSettings.validation ?? null,
    };
}
