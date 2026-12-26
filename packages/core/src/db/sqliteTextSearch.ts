/** A SQLite connection capable of registering a deterministic scalar function. */
export interface SqliteTextSearchConnection {
  function(
    name: string,
    options: { deterministic: true; directOnly: true },
    callback: (value: unknown) => string | null,
  ): unknown;
}

/**
 * SQLite's built-in lower() only handles ASCII. Use JavaScript's Unicode
 * lowercase mapping for literal text search, retaining NULL as non-matching.
 * Register on each connection, not just once on a Knex pool.
 */
export function registerSqliteTextSearch(connection: SqliteTextSearchConnection): void {
  connection.function('propr_unicode_lower', { deterministic: true, directOnly: true }, value =>
    typeof value === 'string' ? value.toLowerCase() : null);
}
