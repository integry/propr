import { isBetaAgentRuntime, runtimeLabel } from '@propr/shared';
import { formatSpillDelay, type AgentRunnerPlacement } from './agentRunner';
import { COMPUTE_COST_SOURCE_LABELS, formatComputeCost, formatMemory, formatWallTime, pickComputeUsage } from './computeUsage';
import type { ComputeUsage, HistoryItem } from './types';

const SETUP = {
  machine: 'Provision machine', connect: 'Connect to runner', slot: 'Get runner slot', pull: 'Pull agent image',
  create: 'Create container', upload: 'Upload run files', start: 'Start container', clone: 'Clone repository',
  probe: 'Check agent image', 'runtime-image': 'Prepare runtime image', reattach: 'Reattach to container',
} as const;
const STATES = { disconnected: 'Disconnected', reconnected: 'Reconnected', lost: 'Connection lost', revoked: 'Runner revoked' } as const;
const PROVIDER_REMOVAL_LABEL = 'Provider confirmed the ephemeral machine is gone';
const ARCHITECTURES = ['amd64', 'arm64', 'x86_64', 'aarch64', '386', 'arm'] as const;

type Remote = NonNullable<NonNullable<HistoryItem['metadata']>['remoteRunner']>;
type PhaseStatus = 'Started' | 'Completed' | 'Failed';
export interface RunnerFact { label: string; value: string; code?: boolean }
export interface RunnerMoment { label: string; status?: PhaseStatus; at?: string; durationMs?: number }
export interface RunnerAttemptDetails {
  name?: string;
  setup: RunnerMoment[];
  connection: RunnerMoment[];
  teardown?: RunnerMoment[];
  emulatedArchitecture?: string;
}

type PhaseStart = { row: RunnerMoment; time: number | undefined };
interface AttemptBuilder extends RunnerAttemptDetails { waiting: Map<string, PhaseStart>; reap?: RunnerMoment; providerRemoval?: RunnerMoment }

const isRemoteEvent = (event: unknown) =>
  event === 'agent.runner.startup' || event === 'agent.runner.connection' || event === 'agent.runner.emulation';
const hasKey = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);
const fact = (label: string, value: string, code = false): RunnerFact => ({ label, value, code });
const number = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

// Only structured runner labels / container names, never the event reason, detail,
// templates, host paths, signed image URLs, run handles, or session credentials.
function identifier(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(value)) return;
  return /^(?:gh[pousr]_+|github_pat_|sk-|xox[baprs]-|propr_dot_)/i.test(value) ? undefined : value;
}

const timeOf = (value: unknown) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
};
const elapsed = (start: number | undefined, end: number | undefined) =>
  start !== undefined && end !== undefined && end >= start ? end - start : undefined;

function addSetup(attempt: AttemptBuilder, remote: Remote, at?: string) {
  const { step, status } = remote;
  if (typeof step !== 'string' || !hasKey(SETUP, step) || (status !== 'started' && status !== 'completed' && status !== 'failed')) return;
  const label = SETUP[step as keyof typeof SETUP];
  const runner = identifier(remote.runner);
  // Do not guess a pair across physical runners or unnamed container attempts.
  const key = attempt.name && runner ? `${runner}:${step}` : undefined;
  const start = key ? attempt.waiting.get(key) : undefined;
  if (status === 'started') {
    const row: RunnerMoment = { label, status: 'Started', at };
    attempt.setup.push(row);
    if (key) attempt.waiting.set(key, { row, time: timeOf(at) });
    return;
  }
  const outcome = status === 'completed' ? 'Completed' : 'Failed';
  if (start && key) {
    Object.assign(start.row, { status: outcome, at, durationMs: elapsed(start.time, timeOf(at)) });
    attempt.waiting.delete(key);
  } else {
    attempt.setup.push({ label, status: outcome, at });
  }
}

function addConnection(attempt: AttemptBuilder, remote: Remote, at?: string) {
  const { state } = remote;
  if (typeof state !== 'string' || !hasKey(STATES, state)) return;
  const durationMs = state === 'disconnected' ? undefined : elapsed(timeOf(remote.since), timeOf(at));
  attempt.connection.push({ label: STATES[state as keyof typeof STATES], at, durationMs });
}

function addTeardown(attempt: AttemptBuilder, remote: Remote, at?: string): boolean {
  // Match the exact attempt. Never use free-text reasons, handles or unrecognized outcomes.
  if (!attempt.name) return false;
  if (remote.outcome === 'provider_machine_removed') {
    // Read older receipts that were stored as standalone timeline rows.
    attempt.providerRemoval ??= { label: PROVIDER_REMOVAL_LABEL, at };
    return true;
  }
  const removal = remote.outcome === 'confirmed' ? 'Execution confirmed gone'
    : remote.outcome === 'lease_elapsed' ? 'Lease elapsed; removal not confirmed'
    : remote.outcome === 'unconfirmed' ? 'Removal not confirmed' : undefined;
  if (!removal) return false;
  // A managed provider's holder can be released without a positive removal report.
  const label = remote.slotReleased === true ? `${removal}; admission holder released` : removal;
  (attempt.teardown ??= []).push({ label, at });
  return true;
}

function addReap(attempt: AttemptBuilder, remote: Remote) {
  if (attempt.name && remote.step === 'slot' && remote.status === 'completed' && timeOf(remote.reapedAt) !== undefined) {
    attempt.reap = { label: 'Runner reported lease cleanup', at: remote.reapedAt };
  }
}

function addProviderRemoval(attempt: AttemptBuilder, remote: Remote) {
  const at = remote.providerMachineRemovedAt;
  if (attempt.name && remote.step === 'machine' && remote.status === 'completed' && timeOf(at) !== undefined) {
    attempt.providerRemoval = { label: PROVIDER_REMOVAL_LABEL, at };
  }
}

function recordAttempt(attempts: Map<string, AttemptBuilder>, item: HistoryItem) {
  const { event, remoteRunner } = item.metadata ?? {};
  if (!remoteRunner || (!isRemoteEvent(event) && event !== 'agent.runner.teardown')) return;
  const name = identifier(remoteRunner.run);
  const lookup = name ?? '';
  const attempt: AttemptBuilder = attempts.get(lookup) ?? { name, setup: [], connection: [], waiting: new Map() };
  const at = timeOf(item.timestamp) === undefined ? undefined : item.timestamp;
  if (event === 'agent.runner.teardown' && !addTeardown(attempt, remoteRunner, at)) return;
  if (event === 'agent.runner.startup') {
    addSetup(attempt, remoteRunner, at);
    addReap(attempt, remoteRunner);
    addProviderRemoval(attempt, remoteRunner);
  }
  if (event === 'agent.runner.connection') addConnection(attempt, remoteRunner, at);
  if (event === 'agent.runner.emulation' && ARCHITECTURES.some(architecture => architecture === remoteRunner.architecture)) {
    attempt.emulatedArchitecture = remoteRunner.architecture ?? undefined;
  }
  if (name || attempt.setup.length || attempt.connection.length || attempt.emulatedArchitecture) attempts.set(lookup, attempt);
}

function usageFacts(usage: ComputeUsage | undefined): RunnerFact[] {
  if (!usage) return [];
  const timings = [['Run wall time', usage.wallTimeMs], ['Queue time', usage.queueMs], ['Provisioning time', usage.provisioningMs], ['Restore time', usage.restoreMs]] as const;
  const memory = [['Peak memory', usage.peakMemoryBytes], ['Average memory', usage.avgMemoryBytes]] as const;
  const source = usage.costSource && hasKey(COMPUTE_COST_SOURCE_LABELS, usage.costSource) ? COMPUTE_COST_SOURCE_LABELS[usage.costSource] : undefined;
  return [
    ...timings.flatMap(([label, value]) => number(value) ? [fact(label, formatWallTime(value))] : []),
    ...memory.flatMap(([label, value]) => number(value) ? [fact(label, formatMemory(value))] : []),
    ...(number(usage.cpuSeconds) ? [fact('CPU', `${usage.cpuSeconds.toFixed(1)} CPU-s`)] : []),
    ...(number(usage.costUsd) ? [fact('Estimated compute cost', `${formatComputeCost(usage.costUsd)}${source ? ` (${source})` : ''}`)] : []),
  ];
}

function latest(history: HistoryItem[], matches: (item: HistoryItem) => boolean): HistoryItem | undefined {
  for (let index = history.length - 1; index >= 0; index -= 1) if (matches(history[index])) return history[index];
}

const cliVersion = (value: unknown) =>
  typeof value === 'string' && /^v?\d+(?:\.\d+){1,3}(?:[-+][\w.-]{1,48})?$/i.test(value) ? value : undefined;

function runtimeFacts(history: HistoryItem[]): RunnerFact[] {
  const runtime = latest(history, item => item.metadata?.event === 'agent.runtime')?.metadata?.agentRuntime;
  if (!runtime) return [];
  const effective = cliVersion(runtime.cliVersion);
  const configured = cliVersion(runtime.configuredCliVersion);
  const image = typeof runtime.image === 'string' ? /(?:^|@)(sha256:[a-f0-9]{64})$/i.exec(runtime.image)?.[1] : undefined;
  const agent = identifier(runtime.agentAlias);
  const displayVersion = (version: string) => agent ? `${agent} · ${version}` : version;
  return [
    ...(effective ? [fact('Effective agent CLI', displayVersion(effective), true)] : []),
    ...(configured && configured !== effective ? [fact('Configured agent CLI', displayVersion(configured), true)] : []),
    ...(image ? [fact('Configured agent image digest', image, true)] : []),
  ];
}

function placementFacts(placement?: AgentRunnerPlacement): RunnerFact[] {
  const spill = identifier(placement?.spilled?.from);
  const spillMs = placement?.spilled?.afterMs;
  const skipped = Array.isArray(placement?.skipped) ? [...new Set(placement.skipped.flatMap(entry => identifier(entry?.runner) ?? []))] : [];
  return [
    ...(spill ? [fact('Spill from', number(spillMs) ? `${spill} after ${formatSpillDelay(spillMs)}` : spill)] : []),
    ...(skipped.length ? [fact('Skipped runners', skipped.join(', '))] : []),
  ];
}

function runAttempts(history: HistoryItem[], placementName?: string): RunnerAttemptDetails[] {
  const attempts = new Map<string, AttemptBuilder>();
  for (const item of history) recordAttempt(attempts, item);
  if (placementName && !attempts.has(placementName)) attempts.set(placementName, { name: placementName, setup: [], connection: [], waiting: new Map() });
  return [...attempts.values()].map(({ name, setup, connection, teardown, reap, providerRemoval, emulatedArchitecture }) => ({
    name, setup, connection, teardown: providerRemoval || reap ? [...(teardown ?? []), ...(providerRemoval ? [providerRemoval] : []), ...(reap ? [reap] : [])] : teardown,
    emulatedArchitecture,
  }));
}

function observedRunnerRuntime(usage?: ComputeUsage): string | undefined {
  const kind = usage?.runtime;
  if (kind === 'remote') return 'Remote runner';
  return kind && isBetaAgentRuntime(kind) ? runtimeLabel(kind) : undefined;
}

function providerRunner(history: HistoryItem[], run?: string): string | undefined {
  if (!run) return undefined;
  const parents = new Set<string>();
  for (const { metadata } of history) {
    const remote = metadata?.remoteRunner;
    if (metadata?.event !== 'agent.runner.startup' || remote?.step !== 'machine' || remote.run !== run) continue;
    if (remote.status !== 'started' && remote.status !== 'completed' && remote.status !== 'failed') continue;
    const parent = identifier(remote.runner);
    if (parent) parents.add(parent);
  }
  // The provider emits 'machine' under the configured parent ID, whereas
  // later connection/setup records use the enrolled machine runner ID.
  return parents.size === 1 ? parents.values().next().value : undefined;
}

function currentPlacement(history: HistoryItem[], remote?: HistoryItem) {
  const item = latest(history, item => item.metadata?.event === 'agent.runner' && identifier(item.metadata.agentRunner?.runner) !== undefined);
  const placement = item?.metadata?.agentRunner;
  const placementName = identifier(placement?.run);
  const remoteName = identifier(remote?.metadata?.remoteRunner?.run);
  const laterAttempt = item && remote && placementName && remoteName && placementName !== remoteName
    && history.lastIndexOf(remote) > history.lastIndexOf(item);
  return { placement: laterAttempt ? undefined : placement, placementName };
}

function observedRunner(remote?: Remote, usage?: ComputeUsage) {
  const measuredRunner = usage?.runner === usage?.runtime ? undefined : identifier(usage?.runner);
  return identifier(remote?.runner) ?? measuredRunner;
}

function recordedRunner(history: HistoryItem[], usage?: ComputeUsage) {
  const event = latest(history, item => isRemoteEvent(item.metadata?.event) && identifier(item.metadata?.remoteRunner?.runner) !== undefined);
  const remote = event?.metadata?.remoteRunner;
  const { placement, placementName } = currentPlacement(history, event);
  const configured = identifier(placement?.runner) ?? providerRunner(history, identifier(remote?.run));
  const observed = observedRunner(remote, usage);
  const runner = configured ? fact('Runner', configured, true) : observed ? fact('Observed runner', observed, true) : undefined;
  return { placement, placementName, runner };
}

/** Project only recorded evidence from the selected task-run history. */
export function runnerRunDetails(history: HistoryItem[]) {
  const usage = pickComputeUsage(history);
  const { placement, placementName, runner } = recordedRunner(history, usage);
  const attempts = runAttempts(history, placementName);
  const runtime = observedRunnerRuntime(usage);
  if (!runner && !attempts.length && !runtime) return null;
  const facts = [
    ...(runner ? [runner] : runtime ? [fact('Execution runtime', runtime)] : []),
    ...placementFacts(placement), ...runtimeFacts(history),
  ];
  return { facts, usage: usageFacts(usage), attempts };
}
