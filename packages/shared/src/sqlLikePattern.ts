/** Escape a literal for a SQL LIKE pattern using backslash as its ESCAPE character.
 * Append intentional wildcards only after escaping the literal text.
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, match => `\\${match}`);
}
