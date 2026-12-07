import type { Request, Response } from 'express';
import {
  PROPR_VERSION,
  UPDATE_CHANNELS,
  defaultChannelLookups,
  formatBuildLabel,
  machineConfigForPlan,
  planChannelUpdate,
  runningBuildFromEnv,
  type ChannelLookups,
  type ChannelUpdatePlan,
  type UpdatableMachineConfig,
  type UpdateChannel,
} from '@propr/shared';

/**
 * Settings → Updates, update channel (#4119): Stable (releases) or
 * Development (the nightly `main` build).
 *
 * `GET` plans without changing anything: the latest build on the channel, its
 * date, how many commits it is ahead of the running build, a compare link and
 * whether git ancestry allows the move. `POST` applies an allowed plan to this
 * instance's own Fly Machine: the image is pinned by digest
 * (`propr/app:dev-<sha>@sha256:…`) and, on Development, the matching
 * `propr/agent:dev-<sha>` is recorded for Fly Machines agent runs. Fly
 * restarts the Machine and migrations run on boot. Dev builds are unreleased,
 * so a Development update needs `confirm: true`.
 *
 * The update uses an app-scoped Fly deploy token (`fly tokens create deploy -a
 * <app>`): `PROPR_FLY_UPDATE_TOKEN`, or one passed with the request and not
 * stored. It never reuses the agent runtime's `PROPR_FLY_API_TOKEN`.
 */

const FLY_MACHINES_API = 'https://api.machines.dev/v1';

export interface UpdateChannelRouteDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  lookups?: ChannelLookups;
  version?: string;
}

interface FlyMachine { id?: string; region?: string; config?: UpdatableMachineConfig }
interface ApplyBody { channel?: unknown; version?: unknown; confirm?: unknown; token?: unknown }
interface ApplyRequest {
  channel: UpdateChannel;
  target?: string;
  machine: { app: string; machineId: string };
  token: string;
  confirmed: boolean;
}

export interface UpdateChannelStatus {
  running: ReturnType<typeof runningBuildFromEnv> & { label: string };
  fly: { app: string; machineId: string; tokenConfigured: boolean } | null;
  plan: Omit<ChannelUpdatePlan, 'running'> | null;
  error?: string;
}

function channelOf(value: unknown): UpdateChannel | undefined {
  return UPDATE_CHANNELS.includes(value as UpdateChannel) ? value as UpdateChannel : undefined;
}

function flyAuthorization(token: string): string {
  const trimmed = token.trim();
  return /^FlyV1\s/.test(trimmed) ? trimmed : `Bearer ${trimmed}`;
}

export function createUpdateChannelRoutes(deps: UpdateChannelRouteDeps = {}) {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const lookups = deps.lookups ?? defaultChannelLookups({ fetchImpl, githubToken: env.PROPR_UPDATE_GITHUB_TOKEN?.trim() || undefined });
  const version = deps.version ?? PROPR_VERSION;

  const running = () => runningBuildFromEnv(env, version);
  const fly = () => {
    const app = env.FLY_APP_NAME?.trim();
    const machineId = env.FLY_MACHINE_ID?.trim();
    return app && machineId ? { app, machineId, tokenConfigured: Boolean(env.PROPR_FLY_UPDATE_TOKEN?.trim()) } : null;
  };

  async function plan(channel: UpdateChannel, target?: string): Promise<ChannelUpdatePlan> {
    return planChannelUpdate({ running: running(), channel, ...(target ? { version: target } : {}) }, lookups);
  }

  async function getStatus(req: Request, res: Response): Promise<void> {
    const build = running();
    const channel = channelOf(req.query.channel) ?? build.channel;
    const body: UpdateChannelStatus = { running: { ...build, label: formatBuildLabel(build) }, fly: fly(), plan: null };
    try {
      const planned: Partial<ChannelUpdatePlan> = await plan(channel);
      delete planned.running;
      body.plan = planned as UpdateChannelStatus['plan'];
    } catch (error) {
      body.error = error instanceof Error ? error.message : 'Could not check for updates';
    }
    res.json(body);
  }

  async function machineRequest<T>(method: string, path: string, token: string, payload?: unknown): Promise<T> {
    const response = await fetchImpl(`${FLY_MACHINES_API}${path}`, {
      method,
      headers: { Authorization: flyAuthorization(token), Accept: 'application/json', ...(payload ? { 'Content-Type': 'application/json' } : {}) },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 401 || response.status === 403) {
      throw Object.assign(new Error('The Fly token cannot update this app; create one with `fly tokens create deploy -a <app>`'), { status: 403, code: 'FLY_TOKEN_REFUSED' });
    }
    if (!response.ok) throw Object.assign(new Error(`Fly Machines API ${method} returned HTTP ${response.status}`), { status: 502, code: 'FLY_API_FAILED' });
    return await response.json() as T;
  }

  /** The channel, target, Machine and token of an apply request, or the refusal to send. */
  function readApplyRequest(body: ApplyBody): ApplyRequest | { status: number; error: string; code: string } {
    const channel = channelOf(body.channel);
    if (!channel) return { status: 400, error: 'channel must be stable or dev', code: 'INVALID_CHANNEL' };
    const machine = fly();
    if (!machine) return { status: 409, error: 'This instance is not running on a Fly Machine', code: 'NOT_ON_FLY' };
    const token = (typeof body.token === 'string' && body.token.trim()) || env.PROPR_FLY_UPDATE_TOKEN?.trim();
    if (!token) return { status: 409, error: 'Add an app-scoped Fly deploy token (fly tokens create deploy -a <app>)', code: 'FLY_TOKEN_REQUIRED' };
    const target = typeof body.version === 'string' && body.version.trim() ? body.version.trim() : undefined;
    return { channel, target, machine, token, confirmed: body.confirm === true };
  }

  async function applyUpdate(req: Request, res: Response): Promise<void> {
    const request = readApplyRequest((req.body ?? {}) as ApplyBody);
    if ('status' in request) {
      res.status(request.status).json({ error: request.error, code: request.code });
      return;
    }
    const { channel, target, machine, token } = request;

    let update: ChannelUpdatePlan;
    try {
      update = await plan(channel, target);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Could not plan the update', code: 'PLAN_FAILED' });
      return;
    }
    if (!update.decision.allowed || !update.appImage) {
      res.status(409).json({ error: update.decision.message, code: 'MOVE_REFUSED', decision: update.decision });
      return;
    }
    if (update.decision.requiresConfirmation && !request.confirmed) {
      res.status(428).json({ error: 'Development builds are unreleased; confirm the update', code: 'CONFIRMATION_REQUIRED' });
      return;
    }

    const path = `/apps/${encodeURIComponent(machine.app)}/machines/${encodeURIComponent(machine.machineId)}`;
    try {
      const current = await machineRequest<FlyMachine>('GET', path, token);
      if (!current.config) throw Object.assign(new Error('Fly returned the Machine without its config'), { status: 502, code: 'FLY_API_FAILED' });
      const config = machineConfigForPlan(current.config, update);
      await machineRequest<FlyMachine>('POST', path, token, { config, ...(current.region ? { region: current.region } : {}), skip_launch: false });
      res.status(202).json({
        image: update.appImage,
        agentImage: update.agentImage ?? null,
        previousImage: current.config.image ?? null,
        target: update.targetLabel,
        message: 'Fly is restarting the Machine with the new image; migrations run on boot.',
      });
    } catch (error) {
      const status = (error as { status?: number }).status ?? 502;
      res.status(status).json({ error: error instanceof Error ? error.message : 'The update failed', code: (error as { code?: string }).code ?? 'FLY_API_FAILED' });
    }
  }

  return { getStatus, applyUpdate };
}
