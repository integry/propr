import {
  PluginDeliveryError, PLUGIN_HANDLER_TIMEOUT_MS,
  type PluginConnectionCheckInput, type PluginConnectionCheckResult, type PluginContext, type PluginRunnerDestroyInput, type PluginRunnerDestroyReceipt, type PluginRunnerListInput, type PluginRunnerListResult, type PluginRunnerMachineState,
  type PluginRunnerPriceInput, type PluginRunnerPriceResult, type PluginRunnerProvisionInput, type PluginRunnerProvisionResult, type PluginRunnerSettings, type PluginRunnerStatusInput, type PluginRunnerStatusResult,
} from '@propr/shared';
import { ProviderApiError, checkProviderToken, providerRequest, record, settingText, type ProviderService } from '../_shared/providerHttp.js';

/**
 * The Fly Machines API (https://docs.fly.io/machines/api/), through
 * `ctx.http('api-token')`: ProPR sends the app's deploy token, stored as
 * printed (`FlyV1 fm2_…`, its own scheme), as the whole `Authorization`
 * header (`authorization: raw`) to `api.machines.dev` only.
 *
 * Each run gets a one-off Machine of the agent image in the runner's
 * dedicated app: no services (nothing public), `restart: no` and
 * `auto_destroy`, so the Machine is destroyed once its one run ends; core
 * still calls `destroy` and reaps orphans through `list`. The Machine's
 * metadata carries `propr-instance`, `propr-provisioning-id`, `propr-runner`
 * and `propr-plugin`, and its name is `propr-<provisioning id>`, so a retried
 * `provision` finds the first attempt's Machine instead of starting another;
 * `list` filters by the plugin and the instance, and `status` and `destroy`
 * check the provisioning id before reporting or destroying a Machine.
 *
 * The Machine receives only the ephemeral runner's environment
 * (`PROPR_RUNNER_URL`, `PROPR_RUNNER_TOKEN`, `PROPR_RUNNER_EPHEMERAL=1`): the
 * token is a one-time enrolment token of a kind=ephemeral runner, valid for
 * one run and expiring with the runner's join timeout. The agent image's
 * entrypoint runs `propr runner run --ephemeral`, which removes the token from
 * its environment once it has joined and keeps its key in a private
 * temporary directory; no file is written with it, and nothing prints it.
 */

export const API = 'https://api.machines.dev/v1';
export const CONNECTION = 'api-token';
export const PLUGIN_LABEL = 'fly-machines';
export const RUNNER_ENVIRONMENT = ['PROPR_RUNNER_URL', 'PROPR_RUNNER_TOKEN', 'PROPR_RUNNER_EPHEMERAL'] as const;

const service: ProviderService = {
  name: 'Fly Machines',
  connection: CONNECTION,
  notConnected: 'Fly.io is not connected yet. Set a deploy token of the runner app under Connections.',
  refused: status => status === 401
    ? 'Fly.io did not accept the saved deploy token: it is incomplete, expired or revoked. Replace it under Plugins > Fly Machines > Connect'
    : 'the saved deploy token has no access to the runner app: it was revoked or belongs to another app. Replace it under Plugins > Fly Machines > Connect',
};

interface FlyMachine { id: string; name: string; state: string; metadata: Record<string, string>; exitCode: number | null }

/** The exit code of the Machine's latest `exit` event (its main process ended), or null. */
function lastExitCode(events: unknown): number | null {
  if (!Array.isArray(events)) return null;
  const exits = events.map(record).filter(event => event?.type === 'exit')
    .sort((a, b) => (typeof b?.timestamp === 'number' ? b.timestamp : 0) - (typeof a?.timestamp === 'number' ? a.timestamp : 0));
  const code = record(record(exits[0]?.request)?.exit_event)?.exit_code;
  return typeof code === 'number' && Number.isInteger(code) ? code : null;
}

const APP = /^[a-z0-9][a-z0-9-]{1,62}$/;
const REGION = /^[a-z]{3}$/;
const IMAGE = /^[a-z0-9][a-z0-9._/:-]{0,254}(?:@sha256:[a-f0-9]{64})?$/;
const MACHINE_ID = /^[a-z0-9]{1,40}$/;

const asMachine = (value: unknown): FlyMachine | null => {
  const machine = record(value);
  if (!machine || typeof machine.id !== 'string' || typeof machine.state !== 'string') return null;
  const metadata = Object.fromEntries(Object.entries(record(record(machine.config)?.metadata) ?? {}).filter((pair): pair is [string, string] => typeof pair[1] === 'string'));
  return { id: machine.id, name: typeof machine.name === 'string' ? machine.name : '', state: machine.state, metadata, exitCode: lastExitCode(machine.events) };
};

/** A Machine's state as a runner machine's. `restart: no`: a stopped Machine never comes back. */
export function machineState(state: string): PluginRunnerMachineState {
  switch (state) {
    case 'started': return 'running';
    case 'created': case 'starting': case 'replacing': case 'updating': case 'launch_failed_retry': return 'starting';
    case 'destroying': case 'destroyed': return 'gone';
    default: return 'failed'; // stopping, stopped, suspended, failed
  }
}

export const machineName = (provisioningId: string): string => `propr-${provisioningId}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 63);

interface MachineSettings { app: string; region: string; image: string; cpuKind: 'shared' | 'performance'; cpus: number; memoryMb: number }

const wholeNumber = (settings: PluginRunnerSettings, key: string, fallback: number) => {
  const value = typeof settings[key] === 'string' && String(settings[key]).trim() ? Number(settings[key]) : settings[key];
  return typeof value === 'number' && Number.isInteger(value) ? value : fallback;
};

export function machineSettings(settings: PluginRunnerSettings): MachineSettings {
  const app = settingText(settings, 'app');
  const region = settingText(settings, 'region');
  const image = settingText(settings, 'image');
  const cpuKind = settingText(settings, 'cpuKind', 'shared');
  const cpus = wholeNumber(settings, 'cpus', 2);
  const memoryMb = wholeNumber(settings, 'memoryMb', 4096);
  if (!APP.test(app)) throw new PluginDeliveryError('Set the runner\'s Fly app (provider.app): the dedicated app the Machines run in', { permanent: true });
  if (region && !REGION.test(region)) throw new PluginDeliveryError('The runner\'s Region (provider.region) must be a Fly region code such as fra', { permanent: true });
  if (!IMAGE.test(image)) throw new PluginDeliveryError('Set the runner\'s Agent image (provider.image) to registry/name@sha256:<digest>', { permanent: true });
  if (cpuKind !== 'shared' && cpuKind !== 'performance') throw new PluginDeliveryError('The runner\'s CPU kind (provider.cpuKind) is shared or performance', { permanent: true });
  if (cpus < 1 || cpus > 16) throw new PluginDeliveryError('The runner\'s CPUs (provider.cpus) must be from 1 to 16', { permanent: true });
  if (memoryMb < 256 || memoryMb > 131072 || memoryMb % 256 !== 0) throw new PluginDeliveryError('The runner\'s Memory (provider.memoryMb) must be a multiple of 256 MB', { permanent: true });
  return { app, region, image, cpuKind, cpus, memoryMb };
}

const ownedBy = (machine: FlyMachine, provisioningId: string) => machine.metadata['propr-provisioning-id'] === provisioningId && machine.metadata['propr-plugin'] === PLUGIN_LABEL;
const appUrl = (app: string) => `${API}/apps/${app}/machines`;

/** The app's Machines whose metadata matches `filter`; the API filters, and so does this function. */
async function machinesWith(ctx: PluginContext, app: string, filter: Record<string, string>): Promise<FlyMachine[]> {
  const query = Object.entries(filter).map(([key, value]) => `metadata.${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
  const { body } = await providerRequest<unknown[]>(ctx, service, `${appUrl(app)}?${query}`);
  return (Array.isArray(body) ? body : []).map(asMachine)
    .filter((machine): machine is FlyMachine => machine !== null && Object.entries(filter).every(([key, value]) => machine.metadata[key] === value));
}

// A 404 may instead mean that the token cannot see the app. Never promote
// that (or an unclassified error body) into evidence that a machine is gone.
const machineNotFound = (body: unknown): boolean => record(body)?.error === 'machine not found';

async function machineById(ctx: PluginContext, app: string, machineId: string): Promise<{ machine: FlyMachine | null; absent: boolean }> {
  if (!MACHINE_ID.test(machineId)) throw new PluginDeliveryError('Invalid Fly Machine id', { permanent: true });
  const { status, body } = await providerRequest<unknown>(ctx, service, `${appUrl(app)}/${machineId}`, {}, [404]);
  if (status === 404) return { machine: null, absent: machineNotFound(body) };
  const machine = asMachine(body);
  if (!machine || machine.id !== machineId) throw new PluginDeliveryError('Fly returned an invalid Machine record');
  return { machine, absent: false };
}

/** Start the one-off Machine (or find the one an earlier attempt started). Returns at once; the runner joins on its own. */
export async function provisionMachine(input: PluginRunnerProvisionInput, ctx: PluginContext): Promise<PluginRunnerProvisionResult> {
  if (input.mode !== 'ephemeral') throw new PluginDeliveryError('The Fly Machines provider runs ephemeral runners only', { permanent: true });
  const settings = machineSettings(input.settings);
  const metadata: Record<string, string> = {
    'propr-instance': input.tags['propr-instance'],
    'propr-provisioning-id': input.tags['propr-provisioning-id'],
    'propr-runner': input.tags['propr-runner'],
    'propr-plugin': PLUGIN_LABEL,
  };
  const findExisting = async () => (await machinesWith(ctx, settings.app, { 'propr-plugin': PLUGIN_LABEL, 'propr-provisioning-id': input.provisioningId }))[0];
  if (input.attempt > 1) {
    const existing = await findExisting();
    if (existing) return { machineId: existing.id, state: 'starting' };
  }
  // Only the ephemeral runner's own variables: nothing else the core sends ends up in the Machine.
  const env = Object.fromEntries(RUNNER_ENVIRONMENT.filter(key => input.environment[key] !== undefined).map(key => [key, input.environment[key]]));
  if (env.PROPR_RUNNER_EPHEMERAL !== '1' || !env.PROPR_RUNNER_TOKEN) throw new PluginDeliveryError('provision was not given an ephemeral runner\'s environment', { permanent: true });
  try {
    const { body } = await providerRequest<unknown>(ctx, service, appUrl(settings.app), {
      method: 'POST',
      json: {
        name: machineName(input.provisioningId),
        ...(settings.region ? { region: settings.region } : {}),
        config: {
          image: settings.image,
          env,
          metadata,
          guest: { cpu_kind: settings.cpuKind, cpus: settings.cpus, memory_mb: settings.memoryMb },
          // One run, then gone: never restarted, destroyed by Fly when it exits.
          restart: { policy: 'no' },
          auto_destroy: true,
          // The image's entrypoint starts `propr runner run --ephemeral`, which must run as uid 0.
          processes: [{ name: 'runner', user: 'root' }],
        },
      },
    });
    const machine = asMachine(body);
    if (!machine) throw new PluginDeliveryError('Fly Machines started no Machine');
    return { machineId: machine.id, state: 'starting' };
  } catch (error) {
    // A Machine with this name exists: an earlier attempt started it, and its answer was lost.
    if (error instanceof ProviderApiError && (error.status === 409 || error.status === 422)) {
      const existing = await findExisting();
      if (existing) return { machineId: existing.id, state: 'starting' };
    }
    throw error;
  }
}

export async function machineStatus(input: PluginRunnerStatusInput, ctx: PluginContext): Promise<PluginRunnerStatusResult> {
  const { app } = machineSettings(input.settings);
  const { machine } = await machineById(ctx, app, input.machineId);
  if (!machine || !ownedBy(machine, input.provisioningId)) return { state: 'gone' };
  // A Machine whose main process exited before its runner joined (an image without the runner mode exits 64) says so.
  return { state: machineState(machine.state), detail: `Fly Machine ${machine.state}${machine.exitCode === null ? '' : ` (its process exited with code ${machine.exitCode})`}` };
}

// A diagnostic read must not turn a successful delete into a handler timeout. The
// runtime aborts the ctx (including an outstanding HTTP request) when the handler returns.
const REMOVAL_READBACK_MS = 1_000;
async function removedAfterDelete(ctx: PluginContext, app: string, receipt: PluginRunnerDestroyReceipt, started: number): Promise<boolean> {
  if (ctx.signal.aborted || performance.now() - started > PLUGIN_HANDLER_TIMEOUT_MS - 2 * REMOVAL_READBACK_MS) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      machineById(ctx, app, receipt.removedMachineId).then(({ machine, absent }) =>
        absent || (machine?.state === 'destroyed' && ownedBy(machine, receipt.provisioningId))),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), REMOVAL_READBACK_MS); }),
    ]);
  } catch {
    return false;
  } finally { clearTimeout(timer); }
}

/** Destroy the Machine (force-stopping it); done when it is already gone. A Machine of another provisioning is never destroyed. */
export async function destroyMachine(input: PluginRunnerDestroyInput, ctx: PluginContext): Promise<PluginRunnerDestroyReceipt | void> {
  const { app } = machineSettings(input.settings);
  const started = performance.now();
  const receipt = input.machineId ? { removedMachineId: input.machineId, provisioningId: input.provisioningId } : undefined;
  let machines: FlyMachine[];
  if (receipt) {
    const { machine } = await machineById(ctx, app, receipt.removedMachineId);
    if (!machine) return; // idempotent success, but ownership was not observed on this call
    machines = [machine];
  } else {
    machines = await machinesWith(ctx, app, { 'propr-plugin': PLUGIN_LABEL, 'propr-provisioning-id': input.provisioningId });
  }
  for (const machine of machines) {
    if (!ownedBy(machine, input.provisioningId)) {
      ctx.log.warn('Not destroying a Machine whose metadata names another provisioning', { machineId: machine.id });
      continue;
    }
    if (machine.state === 'destroyed') {
      if (receipt) return receipt;
      continue;
    }
    const { status, body } = await providerRequest(ctx, service, `${appUrl(app)}/${machine.id}?force=true`, { method: 'DELETE' }, [404]);
    // A successful DELETE is an acknowledgement, not an observation of absence.
    if (receipt && (status === 404 ? machineNotFound(body) : await removedAfterDelete(ctx, app, receipt, started))) return receipt;
  }
}

const PROPR_TAGS = ['propr-instance', 'propr-provisioning-id', 'propr-runner'] as const;

export async function listMachines(input: PluginRunnerListInput, ctx: PluginContext): Promise<PluginRunnerListResult> {
  const { app } = machineSettings(input.settings);
  const machines = await machinesWith(ctx, app, { 'propr-plugin': PLUGIN_LABEL, 'propr-instance': input.instance });
  return {
    machines: machines.filter(machine => machine.state !== 'destroyed').map(machine => ({
      machineId: machine.id,
      tags: Object.fromEntries(PROPR_TAGS.filter(key => machine.metadata[key] !== undefined).map(key => [key, machine.metadata[key]])),
      state: machineState(machine.state),
    })),
  };
}

/** Apps a connection check looks at, at most: one request each. */
const CHECK_APPS = 3;

/**
 * The connection check of the deploy token. A Fly deploy token belongs to one
 * app, and the app is a runner setting, not a plugin setting: the check lists
 * this plugin's Machines (read-only) in the app of each configured Fly Machine
 * runner, up to three apps. A token Fly rejects for one of them (401 or 403)
 * is refused. With no runner yet there is nothing to check the token against:
 * Fly has no request that tells a deploy token is valid without naming its
 * app, so the token is saved unverified and checked by the first run.
 */
export async function checkDeployToken(input: PluginConnectionCheckInput, ctx: PluginContext): Promise<PluginConnectionCheckResult> {
  const apps = [...new Set(input.runners.map(runner => settingText(runner.settings, 'app')).filter(app => APP.test(app)))].slice(0, CHECK_APPS);
  if (!apps.length) {
    return { status: 'unverified', reason: 'Not checked yet: a Fly deploy token belongs to one app, and no Fly Machine runner names its app yet. It is checked when the first run starts a Machine.' };
  }
  const unverified: string[] = [];
  for (const app of apps) {
    const guidance = apps.length === 1
      ? `Create one with fly tokens create deploy -a ${app} and paste it whole, FlyV1 included.`
      : 'One deploy token covers one Fly app. Check the configured apps in Settings > Runners. Keep access to old apps until their runner machines are cleaned up.';
    const result = await checkProviderToken(ctx, service, `${appUrl(app)}?metadata.propr-plugin=${PLUGIN_LABEL}`, (status, code) => {
      const why = status === 401
        ? 'Fly.io did not accept this token: it is incomplete, expired or revoked'
        : `This token has no access to the Fly app ${app}, the app the runner Machines run in. A deploy token works for one app only, so it is probably for another app, or it was revoked`;
      return `${why} (HTTP ${status}${code ? `, ${code}` : ''}). ${guidance}`;
    });
    if (result.status === 'refused') return result;
    if (result.status === 'unverified') unverified.push(/HTTP 404/.test(result.reason) ? `Fly.io has no app ${app} that this token can see: check the runner's Fly app` : `${app}: ${result.reason}`);
  }
  if (unverified.length) return { status: 'unverified', reason: unverified.join('; ') };
  return { status: 'verified', reason: `The token can read the Machines of ${apps.join(', ')}.` };
}

/**
 * Fly's published list prices, taken from https://fly.io/pricing.md on 2026-12-15 (also
 * https://docs.fly.io/about/pricing). Machines bill by the second while running; a running Machine's
 * root filesystem is not billed separately (only a stopped one's is). Prices are per month (730 hours)
 * in Ashburn (iad): a preset per CPU count with its included memory, more memory at $6.00 per GB per
 * month, and a region's price is the Ashburn price times its multiplier, applied to CPU and memory.
 * Reservations and discounts are not applied. Fly answers no price through its API, so a change of
 * Fly's prices needs this table updated; an operator rate (`propr runner rate`) replaces it.
 */
export const FLY_PRICES = {
  source: 'https://fly.io/pricing.md',
  takenOn: '2026-12-15',
  hoursPerMonth: 730,
  extraMemoryPerGbMonth: 6,
  presets: {
    shared: { includedMbPerCpu: 256, perMonth: { 1: 2.19, 2: 4.39, 4: 8.78, 6: 13.16, 8: 17.55 } as Record<number, number> },
    performance: {
      includedMbPerCpu: 2048,
      perMonth: { 1: 33.0, 2: 66.0, 4: 132.01, 6: 198.01, 8: 264.01, 10: 330.01, 12: 396.02, 14: 462.02, 16: 528.02 } as Record<number, number>,
    },
  },
  regionMultipliers: {
    ewr: 1.0, iad: 1.0, ams: 1.038, arn: 1.038, yyz: 1.115, cdg: 1.135, lhr: 1.135, fra: 1.154, sjc: 1.192,
    lax: 1.2, dfw: 1.25, ord: 1.25, sin: 1.269, syd: 1.269, jnb: 1.303, nrt: 1.308, gru: 1.615,
  } as Record<string, number>,
} as const;

/**
 * The hourly list price (USD) of a Machine of `size` (`<cpuKind>:<cpus>:<memoryMb>`, the provider's
 * `machine.size` settings) in `region`; null for a guest Fly has no preset for, or a region the table
 * does not list (or none: Fly then picks the region).
 */
export function machinePrice(input: PluginRunnerPriceInput): PluginRunnerPriceResult | null {
  const [cpuKind, cpusText, memoryText, ...rest] = input.size.split(':');
  if (rest.length || (cpuKind !== 'shared' && cpuKind !== 'performance')) return null;
  const cpus = Number(cpusText);
  const memoryMb = Number(memoryText);
  const multiplier = input.region && Object.hasOwn(FLY_PRICES.regionMultipliers, input.region) ? FLY_PRICES.regionMultipliers[input.region] : undefined;
  const preset = FLY_PRICES.presets[cpuKind];
  const base = Object.hasOwn(preset.perMonth, cpus) ? preset.perMonth[cpus] : undefined;
  if (multiplier === undefined || base === undefined || !Number.isInteger(memoryMb) || memoryMb <= 0) return null;
  const extraGb = Math.max(0, memoryMb - cpus * preset.includedMbPerCpu) / 1024;
  const perMonth = (base + extraGb * FLY_PRICES.extraMemoryPerGbMonth) * multiplier;
  return { perHourUsd: Math.round(perMonth / FLY_PRICES.hoursPerMonth * 1e6) / 1e6 };
}
