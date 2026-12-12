/** Only a missing value opts in by default. Corrupt stored values fail closed. */
export function normalizeEpicSubPrCoverage(value: unknown): 'on' | 'off' {
  return value === undefined || value === 'on' ? 'on' : 'off';
}
