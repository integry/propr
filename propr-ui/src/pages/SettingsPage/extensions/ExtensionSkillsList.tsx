import { useState } from 'react';
import { EXTENSION_LIBRARY_LIMITS, type ExtensionLibrarySkill } from '@propr/shared';
import { syncGithubSkill, updateGithubSkillSource, type GithubSkillSourceUpdate } from '../../../api/extensionProfilesApi';
import { ExtensionItemRow } from './ExtensionItemRow';
import { ExtensionSkillForm } from './ExtensionSkillForm';
import { itemNotes } from './extensionNotes';
import { withSkill } from './libraryEdits';
import { RUN_LIMITS, buttonClass, runLimitExcess, skillRef } from './extensionUi';
import type { ExtensionLibraryState } from './useExtensionLibrary';

/** The library's skills: one row each with its enabled switch, and the add/edit form. */
export function ExtensionSkillsList({ state }: { state: ExtensionLibraryState }) {
  /** The open form and, when editing, the saved skill it was opened on. */
  const [editing, setEditing] = useState<{ opened?: ExtensionLibrarySkill } | null>(null);
  const library = state.library!;
  const skills = library.skills;
  const bundles = [...new Map([...state.bundles, ...library.skillBundles].map(bundle => [bundle.id, bundle])).values()];
  const bundleOf = (id: string) => bundles.find(bundle => bundle.id === id);
  const nameOf = (id: string) => bundleOf(id)?.name ?? id;
  const available = bundles.filter(bundle => !skills.some(skill => skill.bundleId === bundle.id));
  const tracked = skills.filter(skill => {
    const source = bundleOf(skill.bundleId)?.source;
    return !skill.managedBy && source?.kind === 'github' && source.trackingBranch;
  });
  const [syncing, setSyncing] = useState<string>();
  const [syncErrors, setSyncErrors] = useState<Record<string, string>>({});
  const sync = async (targets: ExtensionLibrarySkill[]) => {
    let updated = 0;
    let current = 0;
    state.setNotice('');
    setSyncErrors({});
    try {
      for (const { bundleId } of targets) {
        setSyncing(bundleId);
        try {
          const result = await syncGithubSkill(bundleId);
          const sha = result.commit.slice(0, 7);
          if (result.status === 'updated') {
            state.adoptSkill(bundleId, result);
            updated++;
          } else current++;
          if (targets.length === 1) state.setNotice(result.status === 'updated'
            ? `${result.bundle.name} synced to ${sha}.` : `${result.bundle.name} is already up to date at ${sha}.`);
        } catch (error) {
          setSyncErrors(errors => ({ ...errors, [bundleId]: (error as Error).message }));
        }
      }
      if (targets.length > 1) state.setNotice(`Tracked skills: ${updated} updated, ${current} already up to date, ${targets.length - updated - current} failed.`);
    } finally { setSyncing(undefined); }
  };
  const kindOf = (id: string) => {
    const source = bundleOf(id)?.source;
    if (source?.kind === 'github') return `Skill from GitHub · ${source.trackingBranch ? 'Tracking ' + source.trackingBranch : 'Locked'} @ ${source.commit.slice(0, 7)}`;
    return source?.kind === 'plugin' ? 'Skill from a plugin' : 'Skill archive';
  };
  const full = skills.length >= EXTENSION_LIBRARY_LIMITS.bundles;
  const excess = runLimitExcess(skills, state.choices, RUN_LIMITS.skills);
  const save = async (skill: ExtensionLibrarySkill, source?: GithubSkillSourceUpdate) => {
    const opened = editing?.opened;
    const added = opened === undefined;
    if (source && opened) {
      withSkill(skills, skill, opened);
      const { repositories, agents, autoApply } = skill;
      const result = await updateGithubSkillSource(opened.bundleId, source, { repositories, agents, autoApply }, library.revision);
      state.adoptSkill(opened.bundleId, result);
    } else await state.save(items => ({ ...items, skills: withSkill(items.skills, skill, opened) }));
    setEditing(null);
    state.setNotice(added ? `Skill ${nameOf(skill.bundleId)} added.` : `Skill ${nameOf(skill.bundleId)} saved.`);
  };
  const form = (skill?: ExtensionLibrarySkill) => (
    <ExtensionSkillForm initial={skill} pluginName={skill?.managedBy && state.pluginNames[skill.managedBy.plugin]} bundle={skill ? bundleOf(skill.bundleId) : undefined} available={available} choices={state.choices}
      onImported={state.addBundle} onSave={save} onCancel={() => setEditing(null)} />
  );
  return (
    <section aria-labelledby="extension-skills-heading" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 id="extension-skills-heading" className="text-sm font-semibold">Skills</h4>
        {tracked.length > 1 && <button type="button" className={buttonClass} disabled={Boolean(syncing || editing)} onClick={() => void sync(tracked)}>Sync all tracked</button>}
        {editing === null && <button type="button" className={buttonClass} disabled={full || Boolean(syncing)} onClick={() => setEditing({})}>Add skill</button>}
      </div>
      {full && <p className="text-xs text-slate-500">The library holds at most {EXTENSION_LIBRARY_LIMITS.bundles} skills.</p>}
      {excess && (
        <p role="note" className="rounded-md bg-amber-50 p-2 text-xs text-amber-900">
          {excess.count} skills can apply to {excess.repository} with {excess.agent}; only {RUN_LIMITS.skills} are used per run.
        </p>
      )}
      {editing && editing.opened === undefined && form()}
      {skills.length === 0 && !editing && <p className="text-sm text-slate-500">No skills yet.</p>}
      <ul className="space-y-2">
        {skills.map(skill => (editing?.opened?.bundleId === skill.bundleId ? <li key={skill.bundleId}>{form(editing.opened)}</li> : (
          <ExtensionItemRow key={skill.bundleId} testId="extension-skill" managedBy={skill.managedBy}
            pluginName={skill.managedBy && state.pluginNames[skill.managedBy.plugin]} name={nameOf(skill.bundleId)}
            kind={kindOf(skill.bundleId)}
            actions={tracked.includes(skill) && <button type="button" className={buttonClass} disabled={Boolean(syncing || editing)} onClick={() => void sync([skill])}>
              {syncing === skill.bundleId ? 'Syncing…' : 'Sync'}
            </button>}
            item={skill} enabled={state.shownEnabled(skillRef(skill), skill.enabled)} pending={state.isPending(skillRef(skill))}
            busy={editing !== null || Boolean(syncing)} notes={itemNotes(skill, { usage: state.usage, choices: state.choices })}
            onToggle={enabled => void state.toggle(skillRef(skill), nameOf(skill.bundleId), enabled)}
            onEdit={() => setEditing({ opened: skill })}
            onRemove={() => void state.remove(skillRef(skill), nameOf(skill.bundleId))}>
            {syncErrors[skill.bundleId] && <p role="alert" className="text-red-800">{syncErrors[skill.bundleId]}</p>}
          </ExtensionItemRow>
        )))}
      </ul>
    </section>
  );
}
