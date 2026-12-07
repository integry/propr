import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, ExternalLink, Loader2 } from 'lucide-react';
import type { UpdateChannel } from '@propr/shared';
import { applyUpdateChannel, getUpdateChannel, type UpdateChannelApplied, type UpdateChannelStatus } from '../../api/updateChannelApi';
import { AgentConfirmDialog } from '../../components/Agents/AgentConfirmDialog';
import { useCurrentUser } from '../../contexts/AuthContext';
import { SettingsSection, SettingsStatus, type SettingsStatusTone } from './SettingsLayout';
import { canManageAgentRuntime } from './settingsPermissions';
import { formatDateTime } from '../../utils/dateFormat';

type Plan = NonNullable<UpdateChannelStatus['plan']>;

const button = 'inline-flex items-center gap-2 rounded border px-3 py-2 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50';

const CHANNELS: Array<{ value: UpdateChannel; label: string; help: string }> = [
  { value: 'stable', label: 'Stable', help: 'Published releases. Recommended.' },
  { value: 'dev', label: 'Development', help: 'The latest nightly build of main: unreleased, for trying changes before a release.' },
];

function headerState(status: UpdateChannelStatus | null, error: string | null): { tone: SettingsStatusTone; label: string } {
  if (error && !status) return { tone: 'error', label: 'Unavailable' };
  if (!status) return { tone: 'pending', label: 'Checking…' };
  return { tone: status.plan?.decision.allowed ? 'warn' : 'ok', label: status.running.label };
}

/**
 * Settings → Updates: the Stable or Development channel of a Fly deployment
 * (#4119). Development offers the latest nightly `main` build with its date,
 * how far it is ahead of the running build and a compare link. Moves follow
 * git ancestry, updates pin the image by digest, and a dev build needs an
 * explicit admin confirmation.
 */
export default function UpdateChannelSection() {
  const user = useCurrentUser();
  if (!canManageAgentRuntime(user)) return null;
  return <UpdateChannelControls />;
}

function ChannelPicker({ channel, disabled, onSelect }: { channel: UpdateChannel | null; disabled: boolean; onSelect: (value: UpdateChannel) => void }) {
  return (
    <fieldset className="space-y-2">
      <legend className="font-medium text-slate-900">Channel</legend>
      {CHANNELS.map(option => (
        <label key={option.value} className="flex items-start gap-2">
          <input type="radio" name="update-channel" value={option.value} checked={channel === option.value}
            disabled={disabled} onChange={() => onSelect(option.value)} className="mt-1" />
          <span>
            <span className="font-medium text-slate-900">{option.label}</span>
            {option.value === 'stable' && <span className="text-slate-500"> (default)</span>}
            <span className="block text-slate-600">{option.help}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

function DevBuildWarning() {
  return (
    <div role="note" className="flex gap-2 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-amber-900">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <p>
        Development builds are <strong>unreleased</strong>. They run every database migration merged to main, so once this
        instance runs one you can only return to Stable when a release contains that build. You cannot move back to an older release.
      </p>
    </div>
  );
}

/** A refused move; for dev → older stable the message explains the migrations and offers to wait for the next release. */
function PlanRefusal({ decision }: { decision: Plan['decision'] }) {
  if (decision.allowed) return null;
  return (
    <p className={decision.code === 'already-running' ? 'text-slate-600' : 'text-amber-800'} data-testid="update-channel-refusal">
      {decision.message}
    </p>
  );
}

function PlanSummary({ plan }: { plan: Plan }) {
  const ahead = typeof plan.aheadBy === 'number' && plan.aheadBy > 0 ? plan.aheadBy : 0;
  return (
    <div className="space-y-1 rounded border border-slate-200 px-3 py-2" data-testid="update-channel-plan">
      <p className="text-slate-900">
        {plan.channel === 'dev' ? 'Latest nightly build' : 'Latest release'}: <code>{plan.targetLabel ?? 'none'}</code>
        {plan.builtAt && <span className="text-slate-500"> · built {formatDateTime(plan.builtAt) || plan.builtAt}</span>}
      </p>
      {ahead > 0 && (
        <p className="text-slate-600" data-testid="update-channel-ahead">
          {ahead} commit{ahead === 1 ? '' : 's'} ahead of {plan.runningLabel}
        </p>
      )}
      {plan.compareUrl && (
        <a href={plan.compareUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-slate-700 underline">
          Compare changes on GitHub <ExternalLink className="h-3 w-3" aria-hidden="true" />
        </a>
      )}
      <PlanRefusal decision={plan.decision} />
      {plan.appImage && <p className="break-all text-slate-500">Image: <code>{plan.appImage}</code></p>}
    </div>
  );
}

function DeployTokenField({ app, token, onChange }: { app?: string; token: string; onChange: (value: string) => void }) {
  return (
    <label className="flex flex-col gap-1 font-medium text-slate-900">
      Fly deploy token
      <input type="password" autoComplete="off" value={token} onChange={event => onChange(event.target.value)}
        className="rounded border border-slate-300 px-3 py-2 font-normal" placeholder="fly tokens create deploy -a <app>" />
      <span className="font-normal text-slate-600">An app-scoped token for {app}. It is used for this update only and is not stored; set <code>PROPR_FLY_UPDATE_TOKEN</code> to skip this step.</span>
    </label>
  );
}

function ConfirmUpdateDialog({ plan, applying, onConfirm, onCancel }: { plan: Plan; applying: boolean; onConfirm: (acknowledged: boolean) => void; onCancel: () => void }) {
  const [acknowledged, setAcknowledged] = useState(false);
  const dev = plan.channel === 'dev';
  return (
    <AgentConfirmDialog
      title={`Update to ${plan.targetLabel}?`}
      confirmLabel={applying ? 'Updating…' : 'Update and restart'}
      tone={dev ? 'danger' : 'primary'}
      busy={applying || (dev && !acknowledged)}
      onConfirm={() => onConfirm(acknowledged)}
      onCancel={onCancel}
    >
      <p>Fly restarts this Machine with <code className="break-all">{plan.appImage}</code>. Running agent tasks are interrupted, and migrations run on boot.</p>
      {dev && (
        <label className="mt-3 flex items-start gap-2">
          <input type="checkbox" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} className="mt-1" />
          <span>I understand this development build is unreleased, and that I cannot move back to an older release once it has run.</span>
        </label>
      )}
    </AgentConfirmDialog>
  );
}

function useUpdateChannel() {
  const [channel, setChannel] = useState<UpdateChannel | null>(null);
  const [status, setStatus] = useState<UpdateChannelStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (selected: UpdateChannel | null) => {
    setLoading(true);
    try {
      // Without a selection the server answers for the running build's channel (Stable unless a dev build runs).
      const next = await getUpdateChannel(selected ?? undefined);
      setStatus(next);
      setChannel(next.plan?.channel ?? selected ?? next.running.channel);
      setError(null);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(null); }, [load]);
  return { channel, setChannel, status, error, setError, loading, load };
}

function CheckDetails({ status, channel, loading }: { status: UpdateChannelStatus | null; channel: UpdateChannel | null; loading: boolean }) {
  const plan = status?.plan ?? null;
  return (
    <>
      {loading && !plan && <p className="flex items-center gap-2 text-slate-600"><Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />Checking for the latest build…</p>}
      {status?.error && <p role="alert" className="text-red-700">{status.error}</p>}
      {plan && <PlanSummary plan={plan} />}
      {status && !status.fly && <p className="text-slate-600">One-click updates are available when ProPR runs on a Fly Machine. Use <code>propr deploy fly --update{channel === 'dev' ? ' --channel dev' : ''}</code> instead.</p>}
    </>
  );
}

function UpdateOutcome({ error, applied }: { error: string | null; applied: UpdateChannelApplied | null }) {
  return (
    <>
      {error && <p role="alert" className="text-red-700">{error}</p>}
      {applied && <p role="status" className="text-emerald-700">{applied.message} Rollback target: <code>{applied.previousImage ?? 'unknown'}</code>.</p>}
    </>
  );
}

interface UpdateActionsProps {
  targetLabel?: string;
  showUpdate: boolean;
  canApply: boolean;
  canCheck: boolean;
  loading: boolean;
  onUpdate: () => void;
  onCheck: () => void;
}

function UpdateActions({ targetLabel, showUpdate, canApply, canCheck, loading, onUpdate, onCheck }: UpdateActionsProps) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      {showUpdate && (
        <button type="button" className={`${button} border-slate-900 bg-slate-900 text-white hover:bg-slate-800`} disabled={!canApply} onClick={onUpdate}>
          Update to {targetLabel}
        </button>
      )}
      <button type="button" className={`${button} border-slate-300 text-slate-700 hover:bg-slate-50`} disabled={!canCheck} onClick={onCheck}>
        {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
        {loading ? 'Checking…' : 'Check again'}
      </button>
    </div>
  );
}

/** Whether the latest build can be applied from this page, and whether a token must be pasted first. */
function updateAvailability(status: UpdateChannelStatus | null, token: string, busy: boolean) {
  const plan = status?.plan;
  const fly = status?.fly ?? null;
  const allowed = Boolean(plan?.decision.allowed && plan.appImage && fly);
  const needsToken = allowed && !fly?.tokenConfigured;
  return { allowed, needsToken, canApply: allowed && !busy && (!needsToken || Boolean(token.trim())) };
}

export function UpdateChannelControls() {
  const { channel, setChannel, status, error, setError, loading, load } = useUpdateChannel();
  const [confirming, setConfirming] = useState(false);
  const [token, setToken] = useState('');
  const [applying, setApplying] = useState(false);
  const [applied, setApplied] = useState<UpdateChannelApplied | null>(null);

  const select = (value: UpdateChannel) => {
    if (value === channel) return;
    setApplied(null);
    setChannel(value);
    void load(value);
  };

  const apply = async (acknowledged: boolean) => {
    if (!channel) return;
    setApplying(true);
    setError(null);
    try {
      setApplied(await applyUpdateChannel({ channel, confirm: channel === 'dev' ? acknowledged : true, token: token.trim() || undefined }));
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setConfirming(false);
      setApplying(false);
    }
  };

  const plan = status?.plan ?? null;
  const state = headerState(status, error);
  const busy = loading || applying;
  const { allowed, needsToken, canApply } = updateAvailability(status, token, busy);

  return (
    <SettingsSection
      title="Updates"
      description="The build this instance runs and the channel it updates from. Stable follows published releases; Development follows the latest nightly build of main."
      status={<SettingsStatus tone={state.tone} role="status">{state.label}</SettingsStatus>}
    >
      <div className="max-w-2xl space-y-4 text-[12px] leading-5" data-testid="update-channel">
        {status && <p className="text-slate-600">Running <code data-testid="update-channel-running">{status.running.label}</code>.</p>}
        <ChannelPicker channel={channel} disabled={busy} onSelect={select} />
        {channel === 'dev' && <DevBuildWarning />}
        <CheckDetails status={status} channel={channel} loading={loading} />
        {needsToken && <DeployTokenField app={status?.fly?.app} token={token} onChange={setToken} />}
        <UpdateOutcome error={error} applied={applied} />
        <UpdateActions targetLabel={plan?.targetLabel} showUpdate={allowed} canApply={canApply} canCheck={!busy && Boolean(channel)} loading={loading}
          onUpdate={() => setConfirming(true)} onCheck={() => channel && void load(channel)} />
      </div>
      {confirming && plan && (
        <ConfirmUpdateDialog plan={plan} applying={applying} onConfirm={acknowledged => void apply(acknowledged)} onCancel={() => setConfirming(false)} />
      )}
    </SettingsSection>
  );
}
