import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { ChevronRight, Loader2 } from 'lucide-react';
import { AgentConfirmDialog } from '../../../components/Agents/AgentConfirmDialog';
import { CodeChip } from '../../../components/ui/CodeChip';
import { RelativeTime } from '../../../components/ui/RelativeTime';
import { formatCount } from '../../../utils/dateFormat';
import {
  revokeRunner, rotateRunnerEnrolmentToken, setRunnerEnabled, setRunnerLimit, setRunnerRate, testRunnerConnection,
  type RotateRunnerEnrolmentTokenResponse, type RunnerConnectionTestResult, type RunnerProviderType, type RunnerStatus,
} from '../../../api/runnersApi';
import { RunnerJoinDialog } from './RunnerDialogs';
import { EditProviderSettingsAction } from './EditProviderRunnerDialog';
import {
  BUILT_IN_REFUSAL, CONNECTION_CLASSES, CONNECTION_LABELS, HEALTH_CLASSES, HEALTH_LABELS, MACHINE_STATE_CLASSES, RATE_FIELDS,
  describeRate, describeWaitReasons, formatAge, formatLimit, formatLoad, formatMachineCost, formatPlatform, formatRunnerRate,
  parseWholeNumber, rateDraftOf, rateFromDraft, type RateDraft,
} from './runnerFormat';

const META_LABEL = 'text-[10px] font-bold uppercase tracking-wider text-slate-500';
const smallButton = 'rounded-sm border px-2 py-1 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50';
const neutralSmall = `${smallButton} border-slate-300 bg-white text-slate-700 hover:bg-slate-50`;
const smallInput = 'w-28 rounded-sm border border-slate-300 bg-white px-2 py-1 font-mono text-xs text-slate-900 focus:border-teal-500 focus:outline-none focus:ring-1 focus:ring-teal-500';

export function ConnectionBadge({ runner }: { runner: Pick<RunnerStatus, 'connection'> }) {
  return (
    <span data-testid="runner-connection" className={`inline-flex items-center rounded-sm border px-1.5 py-0.5 text-[11px] font-medium leading-4 ${CONNECTION_CLASSES[runner.connection]}`}>
      {CONNECTION_LABELS[runner.connection]}
    </span>
  );
}

function Meta({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className={META_LABEL}>{label}</dt>
      <dd className="mt-0.5 min-w-0 text-xs text-slate-700">{children}</dd>
    </div>
  );
}

function Chips({ values, empty = '—' }: { values: string[]; empty?: string }) {
  if (!values.length) return <span className="text-slate-400">{empty}</span>;
  return <span className="flex flex-wrap gap-1">{values.map(value => <CodeChip key={value}>{value}</CodeChip>)}</span>;
}

function MachinesTable({ runner }: { runner: RunnerStatus }) {
  if (!runner.provider) return null;
  const { provider } = runner;
  return (
    <div className="sm:col-span-2 lg:col-span-3" data-testid="runner-machines">
      <p className={META_LABEL}>
        Machines · <span className="font-mono normal-case tracking-normal">{provider.plugin}/{provider.provider}</span>
        <span className="ml-2 font-normal normal-case tracking-normal text-slate-500">
          max {provider.maxMachines} · min warm {provider.minWarm} · {provider.runsPerMachine} run{provider.runsPerMachine === 1 ? '' : 's'}/machine · idle {formatAge(provider.idleSeconds)}
        </span>
      </p>
      {runner.machines.length === 0 ? (
        <p className="mt-1 text-xs text-slate-500">No machines right now; one starts when a run needs it.</p>
      ) : (
        <table className="mt-1 w-full table-fixed border-t border-slate-200 text-left text-xs">
          <thead>
            <tr className={META_LABEL}>
              <th className="w-2/5 py-1 pr-2 font-bold">Machine</th>
              <th className="py-1 pr-2 font-bold">State</th>
              <th className="py-1 pr-2 font-bold">Age</th>
              <th className="py-1 text-right font-bold">Cost so far</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {runner.machines.map(machine => (
              <tr key={machine.provisioningId} data-testid="runner-machine">
                <td className="truncate py-1 pr-2 font-mono text-slate-800" title={machine.lastError ?? machine.machineId ?? machine.provisioningId}>
                  {machine.machineId ?? machine.provisioningId}
                  {machine.lastError && <span className="ml-1 font-sans text-red-700">· {machine.lastError}</span>}
                </td>
                <td className={`py-1 pr-2 ${MACHINE_STATE_CLASSES[machine.state]}`}>
                  {machine.state}
                  {machine.outdated && (
                    <span className="ml-1 text-amber-700" data-testid="runner-machine-outdated"
                      title="Started with provider settings this runner no longer has: it takes no new runs and is retired once its runs end">· old settings, retiring</span>
                  )}
                </td>
                <td className="py-1 pr-2 font-mono text-slate-600">{formatAge(machine.ageSeconds)}</td>
                <td className="py-1 text-right font-mono text-slate-700">{formatMachineCost(machine.costUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function LimitForm({ runner, onSaved }: { runner: RunnerStatus; onSaved: (runner: RunnerStatus | null) => void }) {
  const id = useId();
  const [value, setValue] = useState(runner.limits.operator?.toString() ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (limit: number | null) => {
    setBusy(true);
    setError(null);
    try { onSaved((await setRunnerLimit(runner.id, limit)).runner); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const parsed = parseWholeNumber(value, 'Limit', 1);
    if (parsed.error) { setError(parsed.error); return; }
    void save(parsed.value!);
  };
  return (
    <form onSubmit={submit} className="flex flex-wrap items-center gap-2" aria-label={`Limit of ${runner.id}`}>
      <label htmlFor={id} className="text-xs text-slate-700">Operator limit</label>
      <input id={id} className={smallInput} inputMode="numeric" value={value} onChange={event => setValue(event.target.value)} disabled={busy} placeholder="none" />
      <button type="submit" className={neutralSmall} disabled={busy}>Save limit</button>
      <button type="button" className={neutralSmall} disabled={busy || runner.limits.operator === null} onClick={() => { setValue(''); void save(null); }}>Clear</button>
      {error && <span role="alert" className="text-xs text-red-700">{error}</span>}
    </form>
  );
}

function RateForm({ runner, onSaved }: { runner: RunnerStatus; onSaved: (runner: RunnerStatus | null) => void }) {
  const id = useId();
  const [draft, setDraft] = useState<RateDraft>(() => rateDraftOf(runner.rate));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (rate: Parameters<typeof setRunnerRate>[1]) => {
    setBusy(true);
    setError(null);
    try { onSaved((await setRunnerRate(runner.id, rate)).runner); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const parsed = rateFromDraft(draft);
    if ('error' in parsed) { setError(parsed.error); return; }
    void save(parsed.rate);
  };
  return (
    <form onSubmit={submit} className="space-y-2" aria-label={`Rate of ${runner.id}`}>
      <div className="flex flex-wrap items-end gap-3">
        {RATE_FIELDS.map(field => (
          <label key={field.key} htmlFor={`${id}-${field.key}`} className="flex flex-col gap-0.5 text-xs text-slate-700">
            {field.label}
            <input id={`${id}-${field.key}`} className={smallInput} inputMode="decimal" value={draft[field.key]} disabled={busy}
              onChange={event => { const next = event.target.value; setDraft(current => ({ ...current, [field.key]: next })); }} />
          </label>
        ))}
        <label className="flex items-center gap-1.5 pb-1 text-xs text-slate-700">
          <input type="checkbox" checked={draft.billedWhileIdle} disabled={busy}
            onChange={event => { const checked = event.target.checked; setDraft(current => ({ ...current, billedWhileIdle: checked })); }} />
          Billed while idle
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className={neutralSmall} disabled={busy}>Save rate</button>
        <button type="button" className={neutralSmall} disabled={busy || runner.rate === null}
          onClick={() => { setDraft(rateDraftOf(null)); void save(null); }}>Clear rate</button>
        {error && <span role="alert" className="text-xs text-red-700">{error}</span>}
      </div>
    </form>
  );
}

function EnrolmentFact({ enrolment }: { enrolment: NonNullable<RunnerStatus['enrolment']> }) {
  return (
    <Meta label="Enrolment">
      <span className="font-mono">{enrolment.runnerId}</span> · {enrolment.state}
      {enrolment.publicKeyFingerprint && <span className="block truncate font-mono text-[11px] text-slate-500" title={enrolment.publicKeyFingerprint}>{enrolment.publicKeyFingerprint}</span>}
      {enrolment.enrolledAt && <span className="block text-[11px] text-slate-500">Enrolled <RelativeTime value={enrolment.enrolledAt} /></span>}
      {enrolment.labels.length > 0 && <span className="mt-1 block"><Chips values={enrolment.labels} /></span>}
    </Meta>
  );
}

function PackagesFact({ packages }: { packages: RunnerStatus['packages'] }) {
  return (
    <Meta label="Packages">
      {packages
        ? <span className={packages.status === 'failed' ? 'text-red-700' : undefined} title={packages.error}>
          {packages.status}{packages.activePackages.length ? ` · ${packages.activePackages.join(', ')}` : ''}
        </span>
        : <span className="text-slate-400">—</span>}
    </Meta>
  );
}

/** Limits, rate, waiting launches, packages, capabilities, users, enrolment and machines. */
function RunnerFacts({ runner }: { runner: RunnerStatus }) {
  return (
    <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
      <Meta label="Limits">
        <span className="font-mono" title={runner.limits.inferredSource ?? undefined}>
          inferred {formatLimit(runner.limits.inferred)} · operator {formatLimit(runner.limits.operator)} · effective {formatLimit(runner.limits.effective)}
        </span>
        {runner.limits.inferredSource && <span className="block text-[11px] text-slate-500">{runner.limits.inferredSource}</span>}
      </Meta>
      <Meta label="Rate">
        <span title={describeRate(runner.rate)}>{formatRunnerRate(runner)}</span>
        {runner.rate && <span className="block text-[11px] text-slate-500">{describeRate(runner.rate)}</span>}
      </Meta>
      <Meta label="Waiting">{describeWaitReasons(runner.waitReasons)}</Meta>
      <PackagesFact packages={runner.packages} />
      <Meta label="Capabilities"><Chips values={runner.capabilities} /></Meta>
      <Meta label="Used by"><Chips values={runner.usedBy} empty="No enabled agent lists it" /></Meta>
      {runner.enrolment && <EnrolmentFact enrolment={runner.enrolment} />}
      {runner.atLimitSince && <Meta label="Full since"><RelativeTime value={runner.atLimitSince} /></Meta>}
      <MachinesTable runner={runner} />
    </dl>
  );
}

/**
 * A pending runner whose join token was lost or expired joins with a new one:
 * replace the token (the old one stops working) and show the join command again.
 */
function NewJoinTokenButton({ runner, enrolledRunnerId, onChanged }: {
  runner: RunnerStatus;
  enrolledRunnerId: string;
  onChanged: (runner: RunnerStatus | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rotated, setRotated] = useState<RotateRunnerEnrolmentTokenResponse | null>(null);
  const rotate = async () => {
    setBusy(true);
    setError(null);
    try { setRotated(await rotateRunnerEnrolmentToken(enrolledRunnerId)); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  return (
    <>
      <button type="button" className={neutralSmall} disabled={busy}
        title="Issue a new one-time join token for this runner; the previous token stops working" onClick={() => void rotate()}>
        {busy && <Loader2 className="mr-1 inline h-3 w-3 animate-spin" aria-hidden="true" />}New join token
      </button>
      {error && <span role="alert" className="text-xs text-red-700 [overflow-wrap:anywhere]">{error}</span>}
      {rotated && (
        <RunnerJoinDialog title={`New join token for ${runner.id}`} join={rotated.join} token={rotated.enrolment}
          onClose={() => { setRotated(null); onChanged(null); }} />
      )}
    </>
  );
}

function revokeTitle(id: string, machine: string): string {
  return id === machine ? `Revoke runner ${id}?` : `Revoke runner ${id} (machine ${machine})?`;
}

/** The runner's details and actions, in the inspector tint under its row. */
function RunnerDetails({ runner, providerTypes, onChanged }: { runner: RunnerStatus; providerTypes: RunnerProviderType[]; onChanged: (runner: RunnerStatus | null) => void }) {
  const [busy, setBusy] = useState<'enable' | 'test' | 'revoke' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<RunnerConnectionTestResult | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const enrolledId = runner.enrolment?.runnerId;
  const [editing, setEditing] = useState<'limit' | 'rate' | null>(null);
  const builtInTitle = runner.builtIn ? BUILT_IN_REFUSAL : undefined;

  const run = async <T,>(kind: 'enable' | 'test' | 'revoke', action: () => Promise<T>, done: (result: T) => void) => {
    setBusy(kind);
    setError(null);
    try { done(await action()); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(null); }
  };
  const saved = (next: RunnerStatus | null) => { setEditing(null); onChanged(next); };

  return (
    <div className="border-t border-slate-200 bg-slate-50 px-3 py-3 sm:px-4" data-testid="runner-details">
      <RunnerFacts runner={runner} />

      {editing === 'limit' && <div className="mt-3 border-t border-slate-200 pt-3"><LimitForm runner={runner} onSaved={saved} /></div>}
      {editing === 'rate' && <div className="mt-3 border-t border-slate-200 pt-3"><RateForm runner={runner} onSaved={saved} /></div>}

      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-200 pt-3" role="group" aria-label={`Actions for ${runner.id}`}>
        <button type="button" className={neutralSmall} disabled={busy !== null}
          onClick={() => void run('test', () => testRunnerConnection(runner.id), setTest)}>
          {busy === 'test' && <Loader2 className="mr-1 inline h-3 w-3 animate-spin" aria-hidden="true" />}Test connection
        </button>
        <button type="button" className={neutralSmall} disabled={runner.builtIn} title={builtInTitle} aria-pressed={editing === 'limit'}
          onClick={() => setEditing(current => (current === 'limit' ? null : 'limit'))}>Set limit</button>
        <button type="button" className={neutralSmall} disabled={runner.builtIn} title={builtInTitle} aria-pressed={editing === 'rate'}
          onClick={() => setEditing(current => (current === 'rate' ? null : 'rate'))}>Set rate</button>
        <EditProviderSettingsAction runner={runner} providerTypes={providerTypes} onChanged={onChanged} />
        <button type="button" className={neutralSmall} disabled={runner.builtIn || busy !== null} title={builtInTitle}
          onClick={() => void run('enable', () => setRunnerEnabled(runner.id, !runner.enabled), result => onChanged(result.runner))}>
          {busy === 'enable' && <Loader2 className="mr-1 inline h-3 w-3 animate-spin" aria-hidden="true" />}{runner.enabled ? 'Disable' : 'Enable'}
        </button>
        {runner.enrolment?.state === 'pending' && <NewJoinTokenButton runner={runner} enrolledRunnerId={runner.enrolment.runnerId} onChanged={onChanged} />}
        {enrolledId && (
          <button type="button" className={`${smallButton} border-red-300 bg-white text-red-700 hover:bg-red-50`}
            disabled={busy !== null || runner.connection === 'revoked'} onClick={() => setConfirmRevoke(enrolledId)}>Revoke</button>
        )}
        {test && (
          <span role="status" data-testid="runner-test-result" className={`text-xs ${test.ok ? 'text-teal-700' : 'text-red-700'}`}>
            {test.ok ? 'Reachable' : 'Unreachable'}: {test.detail} · <RelativeTime value={test.testedAt} />
          </span>
        )}
        {error && <span role="alert" className="text-xs text-red-700 [overflow-wrap:anywhere]">{error}</span>}
      </div>

      {confirmRevoke && confirmRevoke === enrolledId && (
        <AgentConfirmDialog title={revokeTitle(runner.id, confirmRevoke)} confirmLabel={busy === 'revoke' ? 'Revoking…' : 'Revoke runner'} tone="danger"
          busy={busy === 'revoke'} onCancel={() => setConfirmRevoke(null)}
          onConfirm={() => void run('revoke', () => revokeRunner(confirmRevoke), () => { setConfirmRevoke(null); onChanged(null); })}>
          <p>The machine&apos;s key stops working at once: its connections close and runs it holds are fenced. To use the machine again, add it as a new remote runner.</p>
        </AgentConfirmDialog>
      )}
    </div>
  );
}

function RunnerCounts({ runner }: { runner: RunnerStatus }) {
  const held = runner.connection === 'revoked' && runner.running > 0;
  return (
    <>
      <span data-testid="runner-counts">
        <span className={runner.running > 0 ? 'font-medium text-teal-700' : ''}>{formatCount(runner.running)} {held ? 'held' : 'running'}</span>
        {' · '}
        <span title={describeWaitReasons(runner.waitReasons)} className={runner.waiting > 0 ? 'font-medium text-amber-700' : ''} data-testid="runner-waiting">
          {formatCount(runner.waiting)} waiting
        </span>
        {' / '}
        <span className="font-mono" title={`Inferred ${formatLimit(runner.limits.inferred)}, operator ${formatLimit(runner.limits.operator)}`}>
          limit {formatLimit(runner.limits.effective)}
        </span>
      </span>
      {held && (
        <span className="basis-full text-amber-800" data-testid="revoked-capacity">
          {runner.enrolment?.revokedAt ? <RelativeTime value={runner.enrolment.revokedAt} prefix="Revoked" titlePrefix="Revoked" /> : 'Revocation time unknown'}.
          {' '}The machine cannot reconnect to confirm cleanup.{' '}
          {runner.oldestHeldSince ? <RelativeTime value={runner.oldestHeldSince} prefix="Oldest slot acquired" titlePrefix="Oldest slot acquired" /> : 'Slot age unknown'}.
        </span>
      )}
    </>
  );
}

/**
 * One runner as a two-line row: what it is and where it stands, then its
 * live counts, limit, rate and load. Expanding it opens its details and actions.
 */
export function RunnerRow({ runner, providerTypes = [], expanded, onToggle, onChanged }: {
  runner: RunnerStatus;
  /** The provider types of installed plugins: editing a provider runner's settings uses its type's fields. */
  providerTypes?: RunnerProviderType[];
  expanded: boolean;
  onToggle: () => void;
  onChanged: (runner: RunnerStatus | null) => void;
}) {
  const detailsId = useId();
  const platform = formatPlatform(runner);
  const load = formatLoad(runner.load);
  return (
    <li className={`${runner.enabled ? '' : 'opacity-70'}`} data-testid="runner-row" data-runner-id={runner.id}>
      <div className="flex items-start gap-2 px-3 py-2 sm:px-4">
        <button type="button" onClick={onToggle} aria-expanded={expanded} aria-controls={detailsId}
          aria-label={`${expanded ? 'Hide' : 'Show'} details of ${runner.id}`}
          className="mt-0.5 rounded-sm p-0.5 text-slate-500 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500">
          <ChevronRight className={`h-4 w-4 transition-transform ${expanded ? 'rotate-90' : ''}`} aria-hidden="true" />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
            <CodeChip className="font-semibold">{runner.id}</CodeChip>
            {runner.name && runner.name !== runner.id && <span className="truncate font-medium text-slate-900">{runner.name}</span>}
            <span className="font-mono">{runner.kind}</span>
            {runner.builtIn && <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">built-in</span>}
            {platform && <span className="font-mono">{platform}</span>}
            {runner.emulated && (
              <span className="rounded-sm border border-amber-300 px-1 text-[10px] font-bold uppercase tracking-wider text-amber-700"
                title="Runs execute the amd64 agent image under emulation, so they are slower">emulated</span>
            )}
            {runner.connection !== 'not_applicable' && <ConnectionBadge runner={runner} />}
            {!runner.enabled && <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">disabled</span>}
            <span className="ml-auto whitespace-nowrap">
              {runner.lastSeenAt ? <RelativeTime value={runner.lastSeenAt} prefix="seen" titlePrefix="Last seen" /> : runner.connection === 'not_applicable' ? null : 'never seen'}
            </span>
          </div>
          <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-700">
            <RunnerCounts runner={runner} />
            <span className="font-mono text-slate-600" title={describeRate(runner.rate)}>{formatRunnerRate(runner)}</span>
            {load && <span className="font-mono text-slate-600" data-testid="runner-load" title="Live load of its runs">{load}</span>}
            {runner.health !== 'ok' && <span className={`font-medium ${HEALTH_CLASSES[runner.health]}`} data-testid="runner-health">{HEALTH_LABELS[runner.health]}</span>}
            {runner.usedBy.length > 0 && (
              <span className="min-w-0 truncate text-slate-500" title={runner.usedBy.join(', ')}>used by {runner.usedBy.join(', ')}</span>
            )}
          </div>
        </div>
      </div>
      <div id={detailsId} hidden={!expanded}>
        {expanded && <RunnerDetails runner={runner} providerTypes={providerTypes} onChanged={onChanged} />}
      </div>
    </li>
  );
}
