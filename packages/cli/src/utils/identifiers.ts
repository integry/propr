/** Reject only missing/blank identifiers. Do not normalize nonblank IDs: the
 * backend owns their format and case, and callers may use opaque identifiers. */
export function requireNonBlankId(value: string, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must not be empty or whitespace-only.`);
  }
  return value;
}

/** Guard a single path segment before encoding it, so it cannot become a list path. */
export function encodeId(value: string, label: string): string {
  return encodeURIComponent(requireNonBlankId(value, label));
}
