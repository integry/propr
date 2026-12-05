import type { Knex } from 'knex';
import type { AutomationExtensions, ExtensionLibraryItems, ExtensionLibraryRevision } from '@propr/shared';

type SkillReplacements = NonNullable<ExtensionLibraryRevision['replacedSkills']>;

/**
 * Replacement records of the next revision: those of `previous` whose target
 * is still in the library, plus the swap `replaced` when there is one. Earlier
 * ids replaced by the swapped bundle point straight at its replacement.
 */
export function nextSkillReplacements(previous: ExtensionLibraryRevision, items: ExtensionLibraryItems, replaced?: { from: string; to: string }): SkillReplacements {
  const current = new Set(items.skills.map(s => s.bundleId));
  const entries = Object.entries(previous.replacedSkills ?? {}).map(([from, to]) => [from, to === replaced?.from ? replaced.to : to]);
  if (replaced) entries.push([replaced.from, replaced.to]);
  return Object.fromEntries(entries.filter(([from, to]) => !current.has(from) && current.has(to)));
}

/**
 * Explicit skill ids as the current library names them. A run snapshot, or a
 * definition read before a sync, may still name the bundle the sync replaced.
 */
export function currentSkillIds(skills: readonly string[], library: ExtensionLibraryRevision): string[] {
  const replacements = new Map(Object.entries(library.replacedSkills ?? {}));
  return [...new Set(skills.map(id => replacements.get(id) ?? id))];
}

/**
 * Point every automation that explicitly adds `from` at `to`. Bumps the
 * definition revision, so an editor holding the old selection gets a 409
 * instead of writing it back. The caller holds the library's write lock.
 */
export async function migrateAutomationSkill(trx: Knex.Transaction, from: string, to: string): Promise<void> {
  if (!await trx.schema.hasTable('agent_definitions') || !await trx.schema.hasColumn('agent_definitions', 'extensions')) return;
  const rows = await trx('agent_definitions').whereNotNull('extensions').select('id', 'extensions');
  for (const row of rows) {
    let extensions: AutomationExtensions | null; try { extensions = JSON.parse(row.extensions); } catch { continue; }
    if (!extensions?.skills?.includes(from)) continue;
    const skills = [...new Set(extensions.skills.map(id => (id === from ? to : id)))];
    await trx('agent_definitions').where({ id: row.id }).update({ extensions: JSON.stringify({ ...extensions, skills }), revision: trx.raw('revision + 1'), updated_at: Date.now() });
  }
}
