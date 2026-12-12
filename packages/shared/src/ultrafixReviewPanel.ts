/**
 * Ultrafix multi-agent review panel settings: controls how many distinct
 * reviewers run in parallel during each Ultrafix review cycle, which reviewer
 * pool/models they draw from, and whether the PR's authoring agent/provider is
 * excluded when picking reviewers from the pool.
 */

export const ULTRAFIX_REVIEW_PANEL_SIZE_MIN = 1;
export const ULTRAFIX_REVIEW_PANEL_SIZE_MAX = 5;
export const DEFAULT_ULTRAFIX_REVIEW_PANEL_SIZE = 1;
export const DEFAULT_ULTRAFIX_REVIEW_EXCLUDE_AUTHOR = true;
export const DEFAULT_PR_REVIEW_USE_PANEL = false;

export interface UltrafixReviewPanelSettings {
  panelSize: number;
  models: string[];
  excludeAuthor: boolean;
}

export function isUltrafixReviewPanelSize(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= ULTRAFIX_REVIEW_PANEL_SIZE_MIN
    && value <= ULTRAFIX_REVIEW_PANEL_SIZE_MAX;
}

export function parseUltrafixReviewPanelSize(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return isUltrafixReviewPanelSize(raw) ? raw : null;
  }
  if (typeof raw === 'string' && /^\s*\d+\s*$/.test(raw)) {
    const parsed = Number(raw.trim());
    return isUltrafixReviewPanelSize(parsed) ? parsed : null;
  }
  return null;
}

export function ultrafixReviewPanelSizeError(field: string, value: unknown): string {
  return `${field} must be an integer between ${ULTRAFIX_REVIEW_PANEL_SIZE_MIN} and ${ULTRAFIX_REVIEW_PANEL_SIZE_MAX}, got '${String(value)}'`;
}
