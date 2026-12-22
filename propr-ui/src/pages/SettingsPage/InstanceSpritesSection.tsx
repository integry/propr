import { useCallback, useEffect, useState } from 'react';
import SpriteTokenForm from './SpriteTokenForm';
import { Loader2 } from 'lucide-react';
import { FLY_SETUP_DOCS } from '@propr/shared';
import { getInstanceSprites, removeInstanceSprites, updateSpriteVersion, updateSpriteCapacity, type InstanceSprites, type SpriteCapacity } from '../../api/instanceSpritesApi';
import { AgentConfirmDialog } from '../../components/Agents/AgentConfirmDialog';
import { useCurrentUser } from '../../contexts/AuthContext';
import { SettingsSection, SettingsStatus, type SettingsStatusTone } from './SettingsLayout';
import { canManageAgentRuntime } from './settingsPermissions';
import { formatDateTime } from '../../utils/dateFormat';

const plural = (count: number) => `${count} Sprite${count === 1 ? '' : 's'}`;
const button = 'inline-flex items-center gap-2 rounded border px-3 py-2 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50';

function headerState(sprites: InstanceSprites | null, error: string | null): { tone: SettingsStatusTone; label: string } {
  if (error && !sprites) return { tone: 'error', label: 'Unavailable' };
  if (!sprites) return { tone: 'pending', label: 'Loading…' };
  if (sprites.fallbackChanged === 'changed') return { tone: 'warn', label: 'Verify environment token' };
  if (sprites.fallbackChanged === 'removed') return { tone: 'warn', label: 'Environment token removed' };
  if (!sprites.configured) return { tone: 'pending', label: 'No Sprites token' };
  if (sprites.count === 0) return { tone: 'ok', label: 'No Sprites' };
  return { tone: sprites.busy > 0 ? 'warn' : 'ok', label: sprites.busy > 0 ? `${plural(sprites.count)} · ${sprites.busy} in use` : plural(sprites.count) };
}

/**
 * The Sprites this instance created (`propr-<marker>-*`). They belong to the
 * Sprites organization, not the Fly app, so deleting the app leaves them
 * behind; removing them here is the step before deleting the deployment.
 */
export default function InstanceSpritesSection() {
  const user = useCurrentUser();
  if (!canManageAgentRuntime(user)) return null;
  return <InstanceSpritesControls />;
}

function SpritesDetails({ sprites }: { sprites: InstanceSprites }) {
  if (sprites.fallbackChanged) return null;
  if (!sprites.configured) {
    return (
      <div className="space-y-2 text-slate-600">
        <p>No Sprites token is set on this instance, so there are no Sprites to list.</p>
        <p>To use an environment token on Fly, set <code>SPRITES_TOKEN</code> as an app secret, then rerun <code>propr deploy fly</code> with the original options. Fly can list a new secret before the app container receives it. An image-only update or a restart is not enough.</p>
        <p>On other hosts, set <code>SPRITES_TOKEN</code> in the ProPR app and worker environment, then restart those processes. You can also use <code>PROPR_SPRITES_TOKEN</code>.</p>
        <p><a className="font-medium text-teal-700 underline" href={FLY_SETUP_DOCS + '#add-secrets-after-deployment'}>Fly runtime token setup</a></p>
        <p>If an earlier token created Sprites, delete those named <code>propr-&lt;marker&gt;-*</code> in the Sprites dashboard.</p>
      </div>
    );
  }
  return (
    <>
      <p className="text-slate-600">
        {sprites.prefix
          ? <>Name prefix: <code data-testid="instance-sprites-prefix">{sprites.prefix}</code></>
          : 'This instance has not created a Sprite yet.'}
      </p>
      {sprites.count > 0 && (
        <ul className="divide-y divide-slate-100 rounded border border-slate-200" aria-label="Sprites of this instance">
          {sprites.sprites.map(sprite => (
            <li key={sprite.name} className="flex flex-wrap items-baseline justify-between gap-x-4 px-3 py-2">
              <code className="break-all text-slate-900">{sprite.name}</code>
              <span className="text-slate-500">{[sprite.status, sprite.createdAt && `created ${formatDateTime(sprite.createdAt) || sprite.createdAt}`].filter(Boolean).join(' · ')}</span>
            </li>
          ))}
        </ul>
      )}
      {sprites.busy > 0 && <p className="text-amber-700">An agent run is using a Sprite. Wait for it to finish before you remove them.</p>}
    </>
  );
}

function SpriteCapacityForm({ capacity, onSave }: { capacity: SpriteCapacity; onSave: (size: number) => Promise<void> }) {
  const [poolSize, setPoolSize] = useState(String(capacity.poolSize));
  const [saving, setSaving] = useState(false);
  const size = Number(poolSize);
  const canSave = !saving && Number.isSafeInteger(size) && size >= 1 && size <= capacity.maxPoolSize && size !== capacity.poolSize;

  return (
    <form className="space-y-2" onSubmit={async event => {
      event.preventDefault();
      if (!canSave) return;
      setSaving(true);
      try { await onSave(size); }
      finally { setSaving(false); }
    }}>
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 font-medium text-slate-900" htmlFor="sprite-task-pool-size">
          Task pool size
          <input id="sprite-task-pool-size" type="number" min={1} max={capacity.maxPoolSize} step={1} value={poolSize}
            onChange={event => setPoolSize(event.target.value)} disabled={saving} required
            aria-describedby="sprite-task-pool-note" className="w-24 rounded border border-slate-300 px-3 py-2" />
        </label>
        <button type="submit" className={`${button} border-slate-300 text-slate-700 hover:bg-slate-50`} disabled={!canSave}>
          {saving ? 'Saving…' : 'Save pool size'}
        </button>
      </div>
      <p className="text-slate-600">Worker concurrency: {capacity.workerConcurrency} jobs per worker</p>
      <p id="sprite-task-pool-note" className="text-slate-600">
        The Free Plan allows 3 Sprites per organization. Keep one Sprite available for logins in your token’s limit.
      </p>
    </form>
  );
}

/** The two Sprites versions, and when each is the right choice. */
const SPRITE_VERSIONS: ReadonlyArray<{ value: 1 | 2; label: string; hint: string }> = [
  { value: 1, label: 'Sprites 1', hint: 'Your Fly organization still creates new Sprites on Sprites 1. The default.' },
  { value: 2, label: 'Sprites 2', hint: 'Your Fly organization creates new Sprites on Sprites 2 (switched in Fly). Larger result files, up to 256 MiB each.' },
];

function SpriteVersionForm({ version, disabled, saving, onSave }: {
  version: 1 | 2; disabled: boolean; saving: boolean; onSave: (value: 1 | 2) => Promise<void>;
}) {
  const [draftVersion, setDraftVersion] = useState(version);
  return (
    <fieldset className="space-y-2" disabled={disabled} aria-describedby="sprites-version-note">
      <legend className="font-medium text-slate-900">Sprites version</legend>
      <p id="sprites-version-note" className="text-slate-600">
        Fly creates new Sprites on Sprites 1 or Sprites 2, as your Fly organization’s default says. Pick the same version here:
        ProPR talks to each one differently, and a run on the other version fails instead of starting.
      </p>
      <div className="space-y-2">
        {SPRITE_VERSIONS.map(option => (
          <label key={option.value} className="flex cursor-pointer items-start gap-2 rounded border border-slate-200 px-3 py-2 has-[:checked]:border-teal-600 has-[:checked]:bg-teal-50/40">
            <input type="radio" name="sprites-version" value={option.value} checked={draftVersion === option.value}
              onChange={() => setDraftVersion(option.value)} className="mt-1" />
            <span>
              <span className="font-medium text-slate-900">{option.label}</span>
              {option.value === version && <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600">in use</span>}
              <span className="block text-slate-600">{option.hint}</span>
            </span>
          </label>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className={`${button} border-slate-300 text-slate-700 hover:bg-slate-50`}
          disabled={draftVersion === version} onClick={() => void onSave(draftVersion)}>
          {saving ? 'Saving…' : 'Save version'}
        </button>
        <span className="text-slate-500">
          Applies to new runs and logins. Doesn’t change Fly’s default or move existing Sprites; active runs finish on their version.
        </span>
      </div>
    </fieldset>
  );
}

function tokenFormState(sprites: InstanceSprites | null, error: string | null) {
  return { source: sprites?.tokenSource, fallbackChanged: sprites?.fallbackChanged, listUnavailable: Boolean(error && !sprites) };
}

function InstanceSpritesControls() {
  const [sprites, setSprites] = useState<InstanceSprites | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [savingVersion, setSavingVersion] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);

  /** A reload after a removal keeps its outcome on screen; a manual refresh clears it. */
  const load = useCallback(async (clearOutcome = true) => {
    setLoading(true);
    try {
      setSprites(await getInstanceSprites());
      if (clearOutcome) { setError(null); setMessage(null); }
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const remove = async () => {
    if (!sprites) return;
    setRemoving(true);
    setError(null);
    setMessage(null);
    try {
      const result = await removeInstanceSprites(sprites.count);
      setMessage(`Removed ${plural(result.deleted)}.`);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setRemoving(false);
      setConfirming(false);
      await load(false);
    }
  };

  const saveVersion = async (draftVersion: 1 | 2) => {
    setSavingVersion(true);
    setError(null);
    setMessage(null);
    try {
      const { version } = await updateSpriteVersion(draftVersion);
      setSprites(current => current && { ...current, version });
      setMessage(`Sprites ${version} saved for new runs and logins.`);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setSavingVersion(false);
    }
  };

  const saveCapacity = async (size: number) => {
    setError(null);
    setMessage(null);
    try {
      const capacity = await updateSpriteCapacity(size);
      setSprites(current => current && { ...current, capacity });
      setMessage('Sprite pool size saved.');
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const state = headerState(sprites, error);
  const busy = loading || removing || savingVersion;
  const { version, versionUnavailable, capacity } = sprites ?? {};

  return (
    <SettingsSection
      title="Agent runtime"
      description="Sprites this instance created for agent runs. They belong to the Sprites organization of the Sprites token, not to the Fly app, so deleting the app leaves them behind and they keep using the organization's Sprite slots (3 on the Free Plan). Remove them before you delete the app."
      status={<SettingsStatus tone={state.tone} role="status">{state.label}</SettingsStatus>}
    >
      <div className="max-w-2xl space-y-4 text-[12px] leading-5" data-testid="instance-sprites">
        <SpriteTokenForm {...tokenFormState(sprites, error)} reload={load} />
        {versionUnavailable
          ? <p role="alert" className="text-red-700">Could not read the Sprites version. Refresh to try again.</p>
          : version && <SpriteVersionForm key={`version-${version}`} version={version} disabled={busy} saving={savingVersion} onSave={saveVersion} />}
        {capacity && <SpriteCapacityForm key={`capacity-${capacity.poolSize}`} capacity={capacity} onSave={saveCapacity} />}
        {sprites && <SpritesDetails sprites={sprites} />}
        {error && <p role="alert" className="text-red-700">{error}</p>}
        {message && <p role="status" className="text-emerald-700">{message}</p>}
        <div className="flex flex-wrap items-center gap-3">
          {sprites?.configured && sprites.count > 0 && (
            <button type="button" className={`${button} border-red-300 text-red-700 hover:bg-red-50`} disabled={busy || sprites.busy > 0} onClick={() => setConfirming(true)}>
              Remove all Sprites of this instance
            </button>
          )}
          <button type="button" className={`${button} border-slate-300 text-slate-700 hover:bg-slate-50`} disabled={busy} onClick={() => void load()}>
            {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            {loading ? 'Checking…' : 'Refresh'}
          </button>
        </div>
      </div>
      {confirming && sprites && (
        <AgentConfirmDialog
          title={`Remove ${plural(sprites.count)}?`}
          confirmLabel={removing ? 'Removing…' : `Remove ${plural(sprites.count)}`}
          tone="danger"
          busy={removing}
          onConfirm={() => void remove()}
          onCancel={() => setConfirming(false)}
        >
          <p>This deletes the {plural(sprites.count)} named <code>{sprites.prefix}*</code> from the Sprites organization, including warm checkouts. The next agent run creates a new Sprite. This cannot be undone.</p>
        </AgentConfirmDialog>
      )}
    </SettingsSection>
  );
}
