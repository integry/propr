import {
  PLUGIN_SETTING_OPTIONS_LIMITS, PluginDeliveryError,
  type PluginConnectionCheckResult, type PluginContext, type PluginRunnerDestroyInput, type PluginRunnerListInput, type PluginRunnerListResult, type PluginRunnerMachineState,
  type PluginRunnerPriceInput, type PluginRunnerPriceResult, type PluginRunnerProvisionInput, type PluginRunnerProvisionResult, type PluginRunnerSettings,
  type PluginRunnerStatusInput, type PluginRunnerStatusResult, type PluginSettingOption,
} from '@propr/shared';
import { ProviderApiError, checkProviderToken, providerRequest, record, settingText, type ProviderService } from '../_shared/providerHttp.js';
import { renderBootScript } from './bootScript.js';

/**
 * The Hetzner Cloud API (https://docs.hetzner.cloud/reference/cloud), through
 * `ctx.http('api-token')`: ProPR sends the project's API token as a Bearer
 * token to `api.hetzner.cloud` only.
 *
 * Every server is created with the labels `propr-instance`,
 * `propr-provisioning-id`, `propr-runner` and `propr-plugin`, and named
 * `propr-<provisioning id>`: Hetzner refuses a second server with the same
 * name in a project (`uniqueness_error`), so a retried `provision` finds the
 * first attempt's server by its label instead of creating another. `list`
 * selects by the instance and plugin labels, and `status` and `destroy` check
 * a server's provisioning label before reporting or deleting it, so the
 * plugin never touches a server it did not create for this instance.
 */

export const API = 'https://api.hetzner.cloud/v1';
export const CONNECTION = 'api-token';
export const PLUGIN_LABEL = 'hetzner-cloud';
export const DEFAULT_IMAGE = 'ubuntu-24.04';
export const DEFAULT_USD_PER_EUR = 1.1;
const PAGE_SIZE = 50;
const MAX_PAGES = 10;

const service: ProviderService = {
  name: 'Hetzner Cloud',
  connection: CONNECTION,
  notConnected: 'Hetzner Cloud is not connected yet. Set a Read & Write API token of the project under Connections.',
  reason: body => {
    const error = record(record(body)?.error);
    return typeof error?.code === 'string' ? error.code : null;
  },
};

interface HetznerServer { id: number; name: string; status: string; labels: Record<string, string> }
interface PriceEntry { location: string; price_hourly: { net: string; gross: string } }
interface HetznerServerTypeLocation {
  name: string;
  available?: boolean;
  deprecation: { unavailable_after: string } | null;
}
interface HetznerServerType {
  name: string;
  cores: number;
  memory: number;
  architecture?: string;
  locations?: HetznerServerTypeLocation[];
  prices: PriceEntry[];
}
interface ServerTypePage { server_types?: HetznerServerType[]; meta?: { pagination?: { next_page?: number | null } } }

/** Hetzner label values: at most 63 characters, alphanumeric at both ends, `-_.` inside. */
const LABEL_VALUE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?)$/;
const SLUG = /^[a-z0-9][a-z0-9.-]{0,62}$/;

function labelValue(value: string, what: string): string {
  if (!LABEL_VALUE.test(value)) throw new PluginDeliveryError(`The ${what} cannot be a Hetzner label value (at most 63 letters, digits, -, _ and .)`, { permanent: true });
  return value;
}

/** The server name of a provisioning id. */
export const serverName = (provisioningId: string): string => `propr-${provisioningId}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 63).replace(/-+$/, '');

const asServer = (value: unknown): HetznerServer | null => {
  const server = record(value);
  if (!server || typeof server.id !== 'number' || typeof server.status !== 'string') return null;
  const labels = Object.fromEntries(Object.entries(record(server.labels) ?? {}).filter((pair): pair is [string, string] => typeof pair[1] === 'string'));
  return { id: server.id, name: typeof server.name === 'string' ? server.name : '', status: server.status, labels };
};

/** A server's state as a runner machine's. */
export function machineState(status: string): PluginRunnerMachineState {
  switch (status) {
    case 'running': return 'running';
    case 'initializing': case 'starting': case 'migrating': case 'rebuilding': case 'unknown': return 'starting';
    case 'deleting': return 'gone';
    default: return 'failed'; // off, stopping: a runner server is never stopped on purpose
  }
}

/** The servers whose labels match `selector` (`key=value,…`), every page up to the limit. */
async function serversLabelled(ctx: PluginContext, selector: Record<string, string>): Promise<HetznerServer[]> {
  const query = Object.entries(selector).map(([key, value]) => `${key}=${value}`).join(',');
  const servers: HetznerServer[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { body } = await providerRequest<{ servers?: unknown[]; meta?: { pagination?: { next_page?: number | null } } }>(
      ctx, service, `${API}/servers?label_selector=${encodeURIComponent(query)}&per_page=${PAGE_SIZE}&page=${page}`);
    for (const entry of body?.servers ?? []) {
      const server = asServer(entry);
      // Selected by Hetzner; checked again here, so a selector Hetzner ignored never widens the list.
      if (server && Object.entries(selector).every(([key, value]) => server.labels[key] === value)) servers.push(server);
    }
    if (!body?.meta?.pagination?.next_page) break;
  }
  return servers;
}

async function serverById(ctx: PluginContext, machineId: string): Promise<HetznerServer | null> {
  if (!/^\d{1,20}$/.test(machineId)) return null;
  const { status, body } = await providerRequest<{ server?: unknown }>(ctx, service, `${API}/servers/${machineId}`, {}, [404]);
  return status === 404 ? null : asServer(body?.server);
}

const ownedBy = (server: HetznerServer, provisioningId: string) => server.labels['propr-provisioning-id'] === provisioningId && server.labels['propr-plugin'] === PLUGIN_LABEL;

interface ServerSettings { location: string; serverType: string; image: string; agentImage: string; cliPackage: string }

export function serverSettings(settings: PluginRunnerSettings): ServerSettings {
  const location = settingText(settings, 'location');
  const serverType = settingText(settings, 'serverType');
  const image = settingText(settings, 'image', DEFAULT_IMAGE);
  const cliVersion = settingText(settings, 'cliVersion', 'latest');
  if (!SLUG.test(location)) throw new PluginDeliveryError('Set the runner\'s Location (provider.location), such as fsn1', { permanent: true });
  if (!SLUG.test(serverType)) throw new PluginDeliveryError('Set the runner\'s Server type (provider.serverType), such as cx32', { permanent: true });
  if (!SLUG.test(image)) throw new PluginDeliveryError('The runner\'s Image (provider.image) must be a Hetzner image name such as ubuntu-24.04', { permanent: true });
  if (!/^[A-Za-z0-9.+-]{1,64}$/.test(cliVersion)) throw new PluginDeliveryError('The runner\'s ProPR CLI version (provider.cliVersion) must be a version or dist-tag', { permanent: true });
  return { location, serverType, image, agentImage: settingText(settings, 'agentImage'), cliPackage: `propr-cli@${cliVersion}` };
}

/** Validate the selected tuple before a billable create; cleanup never consults this evolving catalog. */
async function validateNewServerType(settings: ServerSettings, ctx: PluginContext): Promise<void> {
  const { location, serverType } = settings;
  const { body } = await providerRequest<ServerTypePage>(ctx, service, `${API}/server_types?name=${encodeURIComponent(serverType)}`);
  if (!Array.isArray(body?.server_types)) throw new PluginDeliveryError('Hetzner did not return a readable Server type catalog; no server was created');
  const type = body.server_types.find(entry => entry?.name === serverType);
  if (!type) throw new PluginDeliveryError(`The Hetzner Server type ${serverType} no longer exists; choose a current x86 type`, { permanent: true });
  if (typeof type.architecture !== 'string' || !type.architecture) throw new PluginDeliveryError('Hetzner did not report the Server type architecture; no server was created');
  if (type.architecture !== 'x86') {
    throw new PluginDeliveryError(`The Hetzner Server type ${serverType} is not x86; ProPR runner images require linux/amd64`, { permanent: true });
  }
  if (!Array.isArray(type.locations)) throw new PluginDeliveryError('Hetzner did not return a readable location catalog for the Server type; no server was created');
  const offer = type.locations.find(entry => entry?.name === location);
  if (!offer) {
    throw new PluginDeliveryError(`Hetzner does not offer ${serverType} in ${location}; change the runner's Location or Server type`, { permanent: true });
  }
  if (offer.deprecation !== null) {
    const cutoff = typeof offer.deprecation?.unavailable_after === 'string' ? Date.parse(offer.deprecation.unavailable_after) : NaN;
    if (!Number.isFinite(cutoff)) throw new PluginDeliveryError('Hetzner did not return a readable retirement date for the selected Server type and Location; no server was created');
    if (cutoff <= Date.now()) {
      throw new PluginDeliveryError(`Hetzner retired ${serverType} in ${location}; choose a current Server type`, { permanent: true });
    }
  }
  if (offer.available === false) {
    throw new PluginDeliveryError(`Hetzner has no current capacity for ${serverType} in ${location}; no server was created`, { retryAfterMs: 5 * 60_000 });
  }
}

/** Create the server (or find the one an earlier attempt created). Returns at once; the server boots and joins on its own. */
export async function provisionServer(input: PluginRunnerProvisionInput, ctx: PluginContext): Promise<PluginRunnerProvisionResult> {
  if (input.mode !== 'host') throw new PluginDeliveryError('The Hetzner Cloud provider runs host runners only', { permanent: true });
  if (!input.bootstrap) {
    throw new PluginDeliveryError('This ProPR instance offers no bootstrap handoff; the Hetzner Cloud provider never puts the enrolment token in a server\'s user data. Update ProPR.', { permanent: true });
  }
  const settings = serverSettings(input.settings);
  const labels: Record<string, string> = {
    'propr-instance': labelValue(input.tags['propr-instance'], 'instance id (PROPR_INSTANCE_ID)'),
    'propr-provisioning-id': labelValue(input.tags['propr-provisioning-id'], 'provisioning id'),
    'propr-runner': labelValue(input.tags['propr-runner'], 'runner id'),
    'propr-plugin': PLUGIN_LABEL,
  };
  const provisioningSelector = { 'propr-plugin': PLUGIN_LABEL, 'propr-instance': labels['propr-instance'], 'propr-provisioning-id': labels['propr-provisioning-id'] };
  const maxServers = typeof ctx.settings.maxServers === 'number' ? ctx.settings.maxServers : 0;
  if (maxServers > 0) {
    const servers = await serversLabelled(ctx, { 'propr-plugin': PLUGIN_LABEL, 'propr-instance': labels['propr-instance'] });
    const existing = servers.find(server => ownedBy(server, input.provisioningId));
    if (existing) return { machineId: String(existing.id), state: 'starting' };
    if (servers.length >= maxServers) {
      throw new PluginDeliveryError(`This instance already has ${servers.length} Hetzner servers, the plugin's maximum (Maximum servers); the server is not created`, { retryAfterMs: 5 * 60_000 });
    }
  } else if (input.attempt > 1) {
    const [existing] = await serversLabelled(ctx, provisioningSelector);
    if (existing) return { machineId: String(existing.id), state: 'starting' };
  }
  let userData: string;
  try {
    userData = renderBootScript({ instanceUrl: input.instanceUrl, bootstrapUrl: input.bootstrap.url, bootstrapCode: input.bootstrap.code, agentImage: settings.agentImage, cliPackage: settings.cliPackage });
  } catch (error) {
    throw new PluginDeliveryError(`The boot script could not be rendered: ${(error as Error).message}. Check the runner's Agent image and the instance URL.`, { permanent: true });
  }
  await validateNewServerType(settings, ctx);
  try {
    const { body } = await providerRequest<{ server?: unknown }>(ctx, service, `${API}/servers`, {
      method: 'POST',
      json: {
        name: serverName(input.provisioningId), server_type: settings.serverType, image: settings.image, location: settings.location,
        labels, user_data: userData, start_after_create: true, public_net: { enable_ipv4: true, enable_ipv6: true },
      },
    });
    const server = asServer(body?.server);
    if (!server) throw new PluginDeliveryError('Hetzner Cloud created no server');
    return { machineId: String(server.id), state: 'starting' };
  } catch (error) {
    // The catalog's availability can change between the preflight and the create.
    if (error instanceof ProviderApiError && error.status === 412 && error.code === 'resource_unavailable') {
      throw new PluginDeliveryError(`Hetzner could not create ${settings.serverType} in ${settings.location}: provider capacity changed or a required resource is unavailable`,
        { retryAfterMs: error.retryAfterMs });
    }
    // A server with this name exists: an earlier attempt created it, and its answer was lost.
    if (error instanceof ProviderApiError && error.status === 409 && error.reason === 'uniqueness_error') {
      const [existing] = await serversLabelled(ctx, provisioningSelector);
      if (existing) return { machineId: String(existing.id), state: 'starting' };
      throw new PluginDeliveryError(`A server named ${serverName(input.provisioningId)} exists in the project but was not created by this plugin; it is left alone`, { permanent: true });
    }
    throw error;
  }
}

export async function serverStatus(input: PluginRunnerStatusInput, ctx: PluginContext): Promise<PluginRunnerStatusResult> {
  const server = await serverById(ctx, input.machineId);
  if (!server || !ownedBy(server, input.provisioningId)) return { state: 'gone' };
  return { state: machineState(server.status), detail: `Hetzner server ${server.status}` };
}

/** Delete the server; done when it is already gone. A server whose labels name another provisioning is never deleted. */
export async function destroyServer(input: PluginRunnerDestroyInput, ctx: PluginContext): Promise<void> {
  const servers = input.machineId
    ? [await serverById(ctx, input.machineId)].filter((server): server is HetznerServer => server !== null)
    : await serversLabelled(ctx, { 'propr-plugin': PLUGIN_LABEL, 'propr-provisioning-id': input.provisioningId });
  for (const server of servers) {
    if (!ownedBy(server, input.provisioningId)) {
      ctx.log.warn('Not deleting a server whose labels name another provisioning', { serverId: server.id });
      continue;
    }
    await providerRequest(ctx, service, `${API}/servers/${server.id}`, { method: 'DELETE' }, [404]);
  }
}

const PROPR_TAGS = ['propr-instance', 'propr-provisioning-id', 'propr-runner'] as const;

export async function listServers(input: PluginRunnerListInput, ctx: PluginContext): Promise<PluginRunnerListResult> {
  const servers = await serversLabelled(ctx, { 'propr-plugin': PLUGIN_LABEL, 'propr-instance': input.instance });
  return {
    machines: servers.map(server => ({
      machineId: String(server.id),
      tags: Object.fromEntries(PROPR_TAGS.filter(key => server.labels[key] !== undefined).map(key => [key, server.labels[key]])),
      state: machineState(server.status),
    })),
  };
}

/** The net hourly price (EUR) of the primary IPv4 every server gets (`enable_ipv4`) in a location; 0 when the API lists none. */
async function primaryIpv4Price(region: string | undefined, ctx: PluginContext): Promise<number> {
  const { body } = await providerRequest<{ pricing?: { primary_ips?: { type?: unknown; prices?: PriceEntry[] }[] } }>(ctx, service, `${API}/pricing`);
  const ipv4 = body?.pricing?.primary_ips?.find(entry => entry.type === 'ipv4');
  const net = Number(ipv4?.prices?.find(entry => !region || entry.location === region)?.price_hourly?.net);
  return Number.isFinite(net) && net > 0 ? net : 0;
}

/**
 * The hourly price of a server in a location, from the API's prices (EUR, without VAT), in USD at the plugin's
 * rate: the server type, plus the primary IPv4 Hetzner bills apart from it for as long as the server has it.
 */
export async function serverPrice(input: PluginRunnerPriceInput, ctx: PluginContext): Promise<PluginRunnerPriceResult | null> {
  if (!SLUG.test(input.size)) return null;
  const { body } = await providerRequest<{ server_types?: HetznerServerType[] }>(ctx, service, `${API}/server_types?name=${encodeURIComponent(input.size)}`);
  const type = body?.server_types?.find(entry => entry.name === input.size);
  const price = type?.prices?.find(entry => !input.region || entry.location === input.region);
  const serverNet = Number(price?.price_hourly?.net);
  if (!Number.isFinite(serverNet) || serverNet < 0) return null;
  const net = serverNet + await primaryIpv4Price(input.region, ctx);
  const rate = typeof ctx.settings.usdPerEur === 'number' && ctx.settings.usdPerEur > 0 ? ctx.settings.usdPerEur : DEFAULT_USD_PER_EUR;
  return { perHourUsd: Math.round(net * rate * 1e6) / 1e6 };
}

export async function locationChoices(ctx: PluginContext): Promise<PluginSettingOption[]> {
  const { body } = await providerRequest<{ locations?: { name?: unknown; city?: unknown; country?: unknown }[] }>(ctx, service, `${API}/locations`);
  return (body?.locations ?? []).filter(l => typeof l.name === 'string' && SLUG.test(l.name))
    .map(l => ({ value: String(l.name), label: `${String(l.name)}${typeof l.city === 'string' ? ` (${l.city}${typeof l.country === 'string' ? `, ${l.country}` : ''})` : ''}` }));
}

export async function serverTypeChoices(ctx: PluginContext): Promise<PluginSettingOption[]> {
  const options = new Map<string, PluginSettingOption>();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { body } = await providerRequest<ServerTypePage>(ctx, service, `${API}/server_types?per_page=${PAGE_SIZE}&page=${page}`);
    if (!Array.isArray(body?.server_types)) throw new PluginDeliveryError('Hetzner did not return a readable Server type catalog');
    for (const type of body.server_types) {
      if (typeof type?.name !== 'string' || !SLUG.test(type.name) || type.architecture !== 'x86' || !Array.isArray(type.locations)) continue;
      const locations = [...new Set(type.locations.filter(offer => offer?.deprecation === null && typeof offer.name === 'string' && SLUG.test(offer.name)).map(offer => offer.name))].sort();
      if (!locations.length || !Number.isFinite(type.cores) || !Number.isFinite(type.memory)) continue;
      // The settings-options SDK does not pass a selected Location. Annotate each
      // choice, then reject unsupported combinations again immediately before create.
      const suffix = locations.join(', ');
      options.set(type.name, {
        value: type.name,
        label: `${type.name}: ${type.cores} vCPU, ${type.memory} GB · ${suffix.length > 100 ? `${suffix.slice(0, 99)}…` : suffix}`,
      });
      if (options.size >= PLUGIN_SETTING_OPTIONS_LIMITS.options) return [...options.values()];
    }
    if (!body.meta?.pagination?.next_page) break;
  }
  return [...options.values()];
}

/**
 * The connection check of the API token: one read-only request, a page of one
 * server of the project. A token Hetzner rejects (401, or 403 for a token
 * without access) is refused. A Read-only token passes: Hetzner has no request
 * that reports a token's permission, and only a write tells the two apart
 * (403 `forbidden`), so the check would have to send one. The first server
 * ProPR creates reports it instead, with the same instruction.
 */
export async function checkApiToken(ctx: PluginContext): Promise<PluginConnectionCheckResult> {
  const result = await checkProviderToken(ctx, service, `${API}/servers?per_page=1`, (status, code) =>
    `Hetzner Cloud refused the API token (HTTP ${status}${code ? `, ${code}` : ''}). Create a Read & Write API token in the project (Security, API tokens) and paste it whole.`);
  return result.status === 'verified' ? { status: 'verified', reason: 'Hetzner Cloud accepted the token. Creating servers needs Read & Write access, which is confirmed when the first server is created.' } : result;
}
