import type { HostedLiteBalanceView, HostedLiteCreditView } from '@propr/shared';

// Preserve fractional minutes: always express the last 1..59 seconds explicitly.
function duration(seconds: number): string {
  const minutes = Math.floor(seconds / 60), remainder = seconds % 60;
  return minutes ? `${minutes.toLocaleString()} min${remainder ? ` ${remainder} sec` : ''}` : `${remainder} sec`;
}
function timestamp(epoch: number) {
  const iso = new Date(epoch * 1000).toISOString();
  return <time dateTime={iso}>{iso.replace('T', ' ').replace('.000Z', ' UTC')}</time>;
}
function Credit({ label, credit }: { label: string; credit: HostedLiteCreditView }) {
  return <li><span className="font-medium">{label}</span>: {duration(credit.remainingSeconds)} · {credit.spendable ? 'Available' : 'Frozen, not included in available time'} · Expires {timestamp(credit.expiresAt)}</li>;
}

/** Mount only in an authorized Hosted Lite instance view once there is a real
 * transport. No request, fallback to cached balances, or launch action here. */
export default function HostedLiteBalance({ balance }: { balance?: HostedLiteBalanceView }) {
  if (!balance) return null;
  return <section aria-label="Hosted Lite agent time" className="rounded-md border border-slate-200 bg-white p-3 text-sm text-slate-700">
    <h3 className="font-semibold">Hosted Lite agent time</h3>
    {balance.state === 'unavailable' ? <p role="status">Balance unavailable. No estimate is shown.</p> : <>
      <p className="mt-1"><strong>{duration(balance.spendableSeconds)}</strong> available as of {timestamp(balance.readAt)}.</p>
      <p className="text-xs text-slate-500">Time held for runs and frozen credit are excluded.</p>
      <ul className="mt-2 space-y-1">
        {balance.allowance ? <Credit label={balance.allowance.kind === 'trial' ? 'Trial allowance' : 'Monthly allowance'} credit={balance.allowance} /> : <li>No current plan allowance.</li>}
        {balance.packs.map((pack, i) => <Credit key={i} label={`Time pack ${i + 1}`} credit={pack} />)}
        {balance.packs.length === 0 && <li>No unexpired time packs.</li>}
      </ul>
    </>}
  </section>;
}
