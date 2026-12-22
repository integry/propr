import { useMemo } from 'react';
import { formatDateTime } from '../../utils/dateFormat';
import { formatSpillDelay } from './agentRunner';
import { COMPUTE_LIST_PRICE_NOTE } from './computeUsage';
import { runnerRunDetails, type RunnerAttemptDetails, type RunnerFact, type RunnerMoment } from './runnerRunDetails';
import type { HistoryItem } from './types';

function Facts({ facts }: { facts: RunnerFact[] }) {
  if (!facts.length) return null;
  return (
    <dl className="space-y-1">
      {facts.map(({ label, value, code }) => (
        <div key={label} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <dt className="text-slate-500">{label}</dt>
          <dd className={`min-w-0 max-w-full [overflow-wrap:anywhere] text-slate-800${code ? ' font-mono' : ''}`}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Moments({ title, moments }: { title: string; moments: RunnerMoment[] }) {
  if (!moments.length) return null;
  return (
    <div className="space-y-0.5">
      <p className="font-medium text-slate-900">{title}</p>
      <ol aria-label={title} className="divide-y divide-slate-100">
        {moments.map(({ label, status, at, durationMs }, index) => (
          <li key={`${label}:${index}`} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 py-0.5">
            <span className="text-slate-800">{label}</span>
            {status && <span className={status === 'Failed' ? 'text-rose-700' : 'text-slate-500'}>{status}</span>}
            {durationMs !== undefined && <span className="font-mono text-slate-700">{formatSpillDelay(durationMs)}</span>}
            {at && (!status || durationMs === undefined) && <time className="text-slate-500" dateTime={at}>{formatDateTime(at)}</time>}
          </li>
        ))}
      </ol>
    </div>
  );
}

function Attempt({ attempt }: { attempt: RunnerAttemptDetails }) {
  const facts = [
    ...(attempt.name ? [{ label: 'Run / container name', value: attempt.name, code: true }] : []),
    ...(attempt.emulatedArchitecture ? [{ label: 'Emulated image architecture', value: attempt.emulatedArchitecture }] : []),
  ];
  return (
    <section aria-label={attempt.name ? `Runner attempt ${attempt.name}` : 'Runner attempt without a recorded container name'}
      className="min-w-0 space-y-2 border-t border-slate-100 pt-2">
      <Facts facts={facts} />
      <Moments title="Runner setup" moments={attempt.setup} />
      <Moments title="Runner connection" moments={attempt.connection} />
      {attempt.teardown && <Moments title="Runner teardown" moments={attempt.teardown} />}
    </section>
  );
}

/** A single, keyboard-native disclosure in the selected run; no new API reads. */
export function RunnerRunDetails({ history }: { history: HistoryItem[] }) {
  const detail = useMemo(() => runnerRunDetails(history), [history]);
  if (!detail) return null;
  return (
    <details data-testid="runner-run-details" className="min-w-0 rounded-md border border-slate-200 bg-white px-2.5 text-xs">
      <summary className="cursor-pointer rounded py-2 font-medium text-slate-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600">Run details</summary>
      <div className="mt-1 space-y-2 pb-2">
        <Facts facts={detail.facts} />
        {detail.attempts.map(attempt => <Attempt key={attempt.name ?? 'unnamed'} attempt={attempt} />)}
        {detail.usage.length > 0 && (
          <div className="space-y-1 border-t border-slate-100 pt-2">
            <p className="font-medium text-slate-900">Measured usage</p>
            <Facts facts={detail.usage} />
            {detail.usage.some(fact => fact.label === 'Estimated compute cost') && <p className="text-slate-500" title={COMPUTE_LIST_PRICE_NOTE}>Listed estimate, not the provider invoice.</p>}
          </div>
        )}
      </div>
    </details>
  );
}
