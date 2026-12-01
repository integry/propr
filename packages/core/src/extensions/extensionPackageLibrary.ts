import type { ExtensionLibraryPackageServer, ExtensionLibraryRevision, ExtensionLibraryServer, ExtensionSecretAcknowledgement } from '@propr/shared';
import { packageSecretServers } from './extensionCredentials.js';
import { ExtensionError } from './extensionErrors.js';
import { lockPypiPackage } from './pypiPackageInstall.js';
import { pypiProjectName, pypiVersionKey, resolvePypiPackage } from './pypiPackageRegistry.js';
import { resolveNpmPackage } from './packageRegistry.js';

type PypiServer = Extract<ExtensionLibraryPackageServer, { ecosystem: 'pypi' }>;

const pypiIdentity = (server: PypiServer) => `${pypiProjectName(server.package)}==${pypiVersionKey(server.version)}`;

async function pinPypiServer(server: PypiServer, saved: ExtensionLibraryServer[], environment: NodeJS.ProcessEnv): Promise<PypiServer> {
  const identity = pypiIdentity(server);
  const previous = saved.find(s => s.kind === 'package' && s.ecosystem === 'pypi' && pypiIdentity(s) === identity);
  if (previous?.kind === 'package' && previous.ecosystem === 'pypi' && previous.integrity && previous.pypiLock) {
    // Selecting another console script on the same wheel must keep the dependency lock.
    if (server.bin !== previous.bin) await resolvePypiPackage(server, undefined, previous.integrity);
    return { ...server, integrity: previous.integrity, pypiLock: previous.pypiLock };
  }
  const resolved = await resolvePypiPackage(server);
  return { ...server, integrity: resolved.integrity, pypiLock: await lockPypiPackage(resolved, environment) };
}

/**
 * Record registry hashes for each package. PyPI items on the same exact
 * version share a pinned wheel lock across revisions. Pins come from the
 * previous revision or the registry.
 */
export async function pinPackageServers(servers: ExtensionLibraryServer[], saved: ExtensionLibraryServer[], environment: NodeJS.ProcessEnv): Promise<ExtensionLibraryServer[]> {
  const pinned: ExtensionLibraryServer[] = [];
  for (const server of servers) {
    if (server.kind !== 'package') { pinned.push(server); continue; }
    if (server.ecosystem === 'pypi') {
      pinned.push(await pinPypiServer(server, [...saved, ...pinned], environment));
    } else {
      const previous = saved.find(s => s.kind === 'package' && s.name === server.name && s.ecosystem === 'npm' && s.package === server.package && s.version === server.version && s.bin === server.bin);
      const integrity = previous?.kind === 'package' && previous.integrity ? previous.integrity : (await resolveNpmPackage(server, environment)).integrity;
      pinned.push({ ...server, integrity });
    }
  }
  return pinned;
}

const acknowledgementBinding = (value: { package: string; version: string; secretEnv: string[] }) => JSON.stringify([value.package, value.version, [...value.secretEnv].sort()]);

/** Validate the names a save acknowledges: package servers with secret variables only. */
export function parseAcknowledgements(value: unknown, servers: ExtensionLibraryServer[]): string[] {
  if (value === undefined) return [];
  const names = packageSecretServers(servers).map(s => s.name);
  if (!Array.isArray(value) || value.length > names.length || value.some(name => typeof name !== 'string' || !names.includes(name))) throw new ExtensionError(400, 'Invalid secret acknowledgement');
  return value as string[];
}

/**
 * The acknowledgements a new revision records. A package server with secret
 * variables needs one: carried from the base revision while its package,
 * version and secret variable names are unchanged, otherwise given by this
 * save (`acknowledged`) and recorded with the actor and time. With `carry`
 * (a change that alters no server) existing ones carry over unchanged.
 */
// eslint-disable-next-line max-params -- the base revision, new servers, acknowledged names, actor and time are explicit inputs
export function secretAcknowledgements(previous: ExtensionLibraryRevision, servers: ExtensionLibraryServer[], acknowledged: readonly string[] | 'carry', actor: string, now: number): Record<string, ExtensionSecretAcknowledgement> {
  const result: Record<string, ExtensionSecretAcknowledgement> = {};
  for (const server of packageSecretServers(servers)) {
    const carried = previous.acknowledgements && Object.hasOwn(previous.acknowledgements, server.name) ? previous.acknowledgements[server.name] : undefined;
    const previousServer = previous.servers.find(item => item.name === server.name);
    if (carried && previousServer?.kind === 'package' && previousServer.ecosystem === server.ecosystem
      && acknowledgementBinding(carried) === acknowledgementBinding(server)) result[server.name] = carried;
    else if (acknowledged !== 'carry' && acknowledged.includes(server.name)) result[server.name] = { actor, at: now, package: server.package, version: server.version, secretEnv: [...server.secretEnv] };
    else if (acknowledged !== 'carry') throw new ExtensionError(400, `Confirm that the secret variables of ${server.name} are readable by the agent and scripts in the task container before saving`);
  }
  return result;
}
