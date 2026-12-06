/**
 * Ultrafix validation mode: whether a loop runs a finding validation (the
 * `/validate` run) before a fix, so findings that cannot be reproduced are
 * declined instead of fixed.
 *
 * - `off`: never.
 * - `static`: before every fix, for the selected findings whose evidence
 *   carries no `executed:` provenance label (the reviewer only reasoned about
 *   them).
 * - `on_stall`: only once the loop's stall count reaches
 *   {@link ULTRAFIX_VALIDATION_STALL_THRESHOLD}, for all selected findings.
 *
 * Precedence: the `/ultrafix validate=` key, then the plan's setting, then the
 * instance `ultrafix_validation` setting.
 */

export const ULTRAFIX_VALIDATION_MODES = ['off', 'static', 'on_stall'] as const;

export type UltrafixValidationMode = typeof ULTRAFIX_VALIDATION_MODES[number];

/** Instance default for `ultrafix_validation`. */
export const DEFAULT_ULTRAFIX_VALIDATION_MODE: UltrafixValidationMode = 'on_stall';

/** Stall count from which an `on_stall` loop validates before each fix. */
export const ULTRAFIX_VALIDATION_STALL_THRESHOLD = 2;

export function isUltrafixValidationMode(value: unknown): value is UltrafixValidationMode {
    return typeof value === 'string' && (ULTRAFIX_VALIDATION_MODES as readonly string[]).includes(value);
}

/** The error a caller shows for a value that is not a validation mode. */
export function ultrafixValidationModeError(field: string, value: unknown): string {
    return `${field} must be one of ${ULTRAFIX_VALIDATION_MODES.join(', ')}, got '${String(value)}'`;
}

/**
 * Whether a finding's evidence says the failure was demonstrated by running
 * something: the review contract labels such provenance `executed:` (as
 * opposed to `static trace:` or `proposed regression:`).
 */
export function hasExecutedProvenance(evidence: string | null | undefined): boolean {
    return /(^|[^\w-])executed\s*:/i.test(evidence ?? '');
}
