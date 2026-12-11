import { describeProprVersion } from '@propr/shared';
import type { ChannelMove, DevChannelStatus, ProprUpdateStatus, UpdateChannel } from '../../api/proprUpdateApi';
import { formatDateTime } from '../../utils/dateFormat';
import { PRIMARY_BUTTON } from './AboutUpdatesProgress';

/**
 * The update channel of Settings → About & updates (#4119): Stable (the
 * default) offers releases; Development offers the latest nightly build of
 * main. Moves that involve a development build follow git ancestry, which the
 * instance reads from GitHub (`dev.move`, `dev.stableMove`).
 */

/** `2026-12-09`-style date of a build, for people. */
const buildDate = (value: string | null | undefined) => (value ? formatDateTime(value) || value : null);

export function ChannelPicker({ channel, onChange, disabled }: { channel: UpdateChannel; onChange(channel: UpdateChannel): void; disabled: boolean }) {
  const option = (value: UpdateChannel, label: string, hint: string) => (
    <label className="flex cursor-pointer items-start gap-2">
      <input
        type="radio"
        name="propr-update-channel"
        value={value}
        className="mt-1"
        checked={channel === value}
        disabled={disabled}
        onChange={() => onChange(value)}
      />
      <span>
        <span className="font-medium text-slate-900">{label}</span>
        <span className="block text-slate-600">{hint}</span>
      </span>
    </label>
  );
  return (
    <fieldset className="space-y-2" data-testid="update-channel">
      <legend className="mb-1 text-slate-500">Update channel</legend>
      {option('stable', 'Stable', 'Tested releases. Recommended.')}
      {option('dev', 'Development', 'The latest nightly build of main: unreleased changes, a day after they land.')}
    </fieldset>
  );
}

function MoveRefused({ move }: { move: ChannelMove }) {
  if (!move.problem) return null;
  return (
    <p className="text-amber-800" role="note" data-testid="channel-move-refused">
      {move.problem.message}{' '}
      <a className="text-primary-700 underline" href={move.compareUrl} target="_blank" rel="noreferrer">Compare</a>
    </p>
  );
}

function DevBuildDetails({ latest, move }: { latest: NonNullable<DevChannelStatus['latest']>; move: ChannelMove | null }) {
  const ahead = !move ? null
    : move.allowed ? `${move.aheadBy} commit${move.aheadBy === 1 ? '' : 's'} ahead of the running build`
      : move.problem?.code === 'same_version' ? 'This instance runs it' : 'Not ahead of the running build';
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
      <div>
        <dt className="text-slate-500">Current dev build (latest nightly)</dt>
        <dd className="mt-0.5 font-medium text-slate-900" data-testid="dev-latest">{describeProprVersion(latest.version, latest.builtAt)}</dd>
      </div>
      <div>
        <dt className="text-slate-500">Built</dt>
        <dd className="mt-0.5 font-medium text-slate-900">{buildDate(latest.builtAt) ?? 'Unknown'}</dd>
      </div>
      {move && (
        <div className="sm:col-span-2">
          <dt className="text-slate-500">Compared with this instance</dt>
          <dd className="mt-0.5 text-slate-900" data-testid="dev-ahead">
            {ahead}{' · '}<a className="text-primary-700 underline" href={move.compareUrl} target="_blank" rel="noreferrer">Compare changes</a>
          </dd>
        </div>
      )}
    </dl>
  );
}

/** The latest nightly build, or why it is missing, and why moving to it is refused or could not be judged. */
function DevBuildSummary({ dev, move }: { dev: DevChannelStatus; move: ChannelMove | null }) {
  const { latest, error } = dev;
  if (!latest) {
    // Right after a boot the first background read has not finished yet: that is not "none published".
    const text = error ? `The latest nightly build could not be read: ${error}`
      : dev.checkedAt ? 'No nightly build has been published yet.'
        : 'Checking for the latest nightly build…';
    return <p className="text-slate-600" data-testid="dev-latest-missing">{text}</p>;
  }
  const refused = move?.problem && move.problem.code !== 'same_version' ? move : null;
  return (
    <>
      <DevBuildDetails latest={latest} move={move} />
      {refused && <MoveRefused move={refused} />}
      {!move && error && <p className="text-amber-700">Whether it includes the running build could not be read from GitHub: {error}</p>}
    </>
  );
}

/**
 * The Development channel: the latest nightly build (its date, how many
 * commits it is ahead of the running build and a compare link), the warning,
 * and the update to it when git ancestry allows it.
 */
export function DevelopmentChannel({ status, canUpdate, busy, active, onUpdate }: {
  status: ProprUpdateStatus;
  canUpdate: boolean;
  busy: boolean;
  /** An update or prompt is in progress: no second one is offered. */
  active: boolean;
  onUpdate(version: string): void;
}) {
  const dev = status.dev;
  if (!dev || !dev.enabled) return <p className="text-slate-600">The development channel is unavailable while the release check is off.</p>;
  const { latest } = dev;
  // Only a comparison read for the build shown describes it (commits ahead, compare link, whether it may be installed).
  const move = latest && dev.move?.target === latest.version ? dev.move : null;
  const offer = latest && move?.allowed && canUpdate && !active ? latest : null;
  return (
    <div className="space-y-2" data-testid="dev-channel">
      <p className="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-amber-900" role="note" data-testid="dev-build-warning">{dev.warning}</p>
      <DevBuildSummary dev={dev} move={move} />
      {offer && (
        <button type="button" className={PRIMARY_BUTTON} disabled={busy} onClick={() => onUpdate(offer.version)} data-testid="dev-update">
          {busy ? 'Starting…' : `Update to ${describeProprVersion(offer.version, offer.builtAt)}`}
        </button>
      )}
      <p className="text-slate-600">
        You can&apos;t move back to an older stable release from a development build: only to a newer development build, or to the next release once it includes this build.
      </p>
    </div>
  );
}

/** On a development build with the Stable channel chosen: why the latest release is not offered, when it is not. */
export function StableFromDevelopment({ status }: { status: ProprUpdateStatus }) {
  const move = status.dev?.stableMove;
  // A refusal read for another release does not describe the latest one.
  if (status.build?.channel !== 'dev' || !move || move.allowed || move.target !== status.latest?.version) return null;
  return <MoveRefused move={move} />;
}

/** The update channel picker and, on Development, the latest nightly build; older instances report no channel. */
export function ChannelSection({ status, canUpdate, channel, onChannel, active, busy, restarting, onUpdateDev }: {
  status: ProprUpdateStatus; canUpdate: boolean; channel: UpdateChannel; onChannel(channel: UpdateChannel): void;
  active: boolean; busy: boolean; restarting: boolean; onUpdateDev(version: string): void;
}) {
  if (status.dev === undefined) return null;
  return (
    <>
      <ChannelPicker channel={channel} onChange={onChannel} disabled={busy || restarting} />
      {channel === 'dev'
        ? <DevelopmentChannel status={status} canUpdate={canUpdate} busy={busy} active={active} onUpdate={onUpdateDev} />
        : <StableFromDevelopment status={status} />}
    </>
  );
}
