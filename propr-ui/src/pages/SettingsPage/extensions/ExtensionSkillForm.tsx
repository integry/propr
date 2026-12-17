import { useId, useRef, useState, type FormEvent } from 'react';
import type { ExtensionLibrarySkill, ExtensionSkillBundle } from '@propr/shared';
import { resolveGithubSkillRef, type GithubSkillSourceUpdate } from '../../../api/extensionProfilesApi';
import { useGithubRefs } from './useGithubRefs';
import { isFullCommit } from './extensionValidation';
import { ExtensionItemLimits } from './ExtensionItemLimits';
import { ManagedDefinitionNote } from './ExtensionManagedItem';
import { ExtensionSkillSource, SkillBundleDetails } from './ExtensionSkillImport';
import { NEW_ITEM_LIMITS, labelClass, inputClass, buttonClass, primaryButtonClass, type ExtensionChoices, type ItemLimitFields } from './extensionUi';
import { useDiscardGuard } from './useDiscardGuard';
import { PendingEntryProvider, usePendingEntries } from './pendingEntries';
import { ExtensionFormActions } from './ExtensionFormActions';

function useSkillSource(initial?: ExtensionLibrarySkill, initialBundle?: ExtensionSkillBundle) {
  const github = initial && !initial.managedBy && initialBundle?.source.kind === 'github' ? initialBundle.source : undefined;
  const originalRef = github?.trackingBranch ? `refs/heads/${github.trackingBranch}` : '';
  const [selectedRef, setSelectedRef] = useState(originalRef);
  const [commit, setCommit] = useState(github?.commit ?? '');
  const { refs, status } = useGithubRefs(github?.repository ?? '', Boolean(github));
  const sourceChanged = Boolean(github && (originalRef !== selectedRef || (!selectedRef && github.commit !== commit)));
  async function resolveUpdate(): Promise<GithubSkillSourceUpdate | undefined> {
    if (!github || !sourceChanged) return undefined;
    if (selectedRef.startsWith('refs/heads/')) return { trackingBranch: selectedRef.slice('refs/heads/'.length) };
    return { commit: selectedRef ? (await resolveGithubSkillRef(github.repository, selectedRef)).commit : commit };
  }
  return { github, selectedRef, setSelectedRef, originalRef, commit, setCommit, refs, status, resolveUpdate,
    changed: sourceChanged, invalid: Boolean(github && !selectedRef && !isFullCommit(commit)) };
}

function GithubSourceFields({ source }: { source: ReturnType<typeof useSkillSource> }) {
  const { github, selectedRef, setSelectedRef, originalRef, commit, setCommit, refs, status } = source;
  if (!github) return null;
  return (
    <div className="space-y-2">
      <label className={labelClass}>GitHub source
        <select className={inputClass} value={selectedRef} onChange={event => setSelectedRef(event.target.value)}>
          <option value="">Lock to commit</option>
          {originalRef && !refs.some(ref => ref.ref === originalRef) && <option value={originalRef}>Track branch {github.trackingBranch}</option>}
          {refs.map(ref => <option key={ref.ref} value={ref.ref}>{ref.kind === 'branch' ? 'Track branch' : 'Lock to tag'} {ref.name}</option>)}
        </select>
      </label>
      {status && <p role="status">{status}</p>}
      {!selectedRef && <label className={labelClass}>Exact 40-character commit
        <input className={inputClass} value={commit} onChange={event => setCommit(event.target.value.trim())} aria-invalid={!isFullCommit(commit)} />
      </label>}
    </div>
  );
}

/**
 * Add or edit one skill: a new skill first picks or imports its bundle, then
 * both set the item limits. Saving writes the library at once.
 */
export function ExtensionSkillForm({ initial, pluginName, bundle: initialBundle, available, choices, onImported, onSave, onCancel }: {
  /** The saved skill being edited; absent for a new one. */
  initial?: ExtensionLibrarySkill;
  /** The managing plugin's display name, for a skill a plugin contributes. */
  pluginName?: string;
  bundle?: ExtensionSkillBundle;
  /** Imported bundles not yet in the library. */
  available: ExtensionSkillBundle[];
  choices: ExtensionChoices;
  onImported: (bundle: ExtensionSkillBundle) => void;
  onSave: (skill: ExtensionLibrarySkill, source?: GithubSkillSourceUpdate) => Promise<void>;
  onCancel: () => void;
}) {
  const titleId = useId();
  const [bundle, setBundle] = useState(initialBundle);
  const source = useSkillSource(initial, initialBundle);
  const [limits, setLimits] = useState<ItemLimitFields>(() => (initial
    ? { repositories: initial.repositories, agents: initial.agents, autoApply: initial.autoApply } : NEW_ITEM_LIMITS));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const formRef = useRef<HTMLFormElement>(null);
  const [openedLimits] = useState(() => JSON.stringify(limits));
  const [typedSource, setTypedSource] = useState(false);
  // Text typed into another repository or agent field but not yet added.
  const entries = usePendingEntries();
  const dirty = source.changed || bundle?.id !== initialBundle?.id || JSON.stringify(limits) !== openedLimits || (!bundle && typedSource) || entries.pending;
  const guard = useDiscardGuard(formRef, dirty && !busy, onCancel);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!bundle) { setError('Choose or import a skill bundle first.'); return; }
    setBusy(true); setError('');
    try {
      const update = await source.resolveUpdate();
      await onSave({ bundleId: bundle.id, enabled: initial?.enabled ?? true, ...limits, ...(initial?.managedBy ? { managedBy: initial.managedBy } : {}) }, update);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  const label = initial ? `Edit skill ${initialBundle?.name ?? initial.bundleId}` : 'Add skill';
  return (
    <form ref={formRef} aria-labelledby={titleId} onSubmit={event => void submit(event)} onKeyDown={guard.onKeyDown} data-testid="extension-skill-form"
      className="space-y-4 rounded-md border border-teal-200 bg-white p-3 sm:p-4">
      <h5 id={titleId} className="text-sm font-semibold">{label}</h5>
      {initial?.managedBy && <ManagedDefinitionNote managedBy={initial.managedBy} pluginName={pluginName} />}
      <PendingEntryProvider value={entries.report}>
        <fieldset disabled={busy} className="min-w-0 space-y-4">
          {bundle ? (
            <div className="rounded-md border border-slate-200 p-3">
              <p className="text-sm font-semibold">{bundle.name}</p>
              <SkillBundleDetails bundle={bundle} />
              {!initial && <button type="button" className={`${buttonClass} mt-2`} onClick={() => setBundle(undefined)}>Choose another bundle</button>}
            </div>
          ) : (
            <ExtensionSkillSource available={available} repositories={choices.repositories} onBusy={setBusy} onError={setError} onInput={setTypedSource}
              onBundle={next => { onImported(next); setBundle(next); }} />
          )}
          <GithubSourceFields source={source} />
          <ExtensionItemLimits item={limits} choices={choices} onChange={patch => setLimits(value => ({ ...value, ...patch }))} />
        </fieldset>
      </PendingEntryProvider>
      {error && <p role="alert" className="rounded-md bg-red-50 p-2 text-sm text-red-800">{error}</p>}
      <ExtensionFormActions>
        <button type="submit" className={primaryButtonClass} disabled={busy || !bundle || source.invalid}>{initial ? 'Save skill' : 'Add skill'}</button>
        <button type="button" className={buttonClass} disabled={busy} onClick={guard.requestClose}>Cancel</button>
      </ExtensionFormActions>
      {guard.dialog}
    </form>
  );
}
