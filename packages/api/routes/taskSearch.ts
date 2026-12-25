import type { Knex } from 'knex';

/**
 * One literal substring predicate for run filtering and grouped-run matching.
 * INSTR treats %, _ and backslash as ordinary characters. Decode valid JSON
 * before matching its scalar values and object keys, rather than looking for
 * user text in JSON's escaped serialization. Historical non-JSON job data
 * remains searchable as text. Every user value is bound, not interpolated.
 */
export function taskSearchPredicate(db: Knex, search: string): Knex.Raw {
  const term = search.toLowerCase();
  return db.raw(`(
    instr(propr_unicode_lower(t.repository), ?) > 0
    OR instr(CAST(t.issue_number AS TEXT), ?) > 0
    OR CASE WHEN json_valid(t.initial_job_data) THEN EXISTS (
      SELECT 1 FROM json_tree(t.initial_job_data) AS field
      WHERE (typeof(field.key) = 'text' AND instr(propr_unicode_lower(field.key), ?) > 0)
        OR (field.type NOT IN ('object', 'array') AND instr(propr_unicode_lower(
          CASE WHEN field.type IN ('true', 'false', 'null') THEN field.type
               ELSE CAST(field.atom AS TEXT) END
        ), ?) > 0)
    ) ELSE instr(propr_unicode_lower(t.initial_job_data), ?) > 0 END
  )`, [term, term, term, term, term]);
}
