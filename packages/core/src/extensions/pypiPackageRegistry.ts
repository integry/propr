import { inflateRawSync } from 'node:zlib';
import {
  extensionPackageBinSchema, pypiLockSchema, pypiPackageNameSchema, pypiPackageVersionSchema,
  type ExtensionPackageResolution, type PypiLock,
} from '@propr/shared';
import { ExtensionError } from './extensionErrors.js';
import { PUBLIC_PYPI_REGISTRY, registryGet, selectPackageBin } from './packageRegistry.js';

// Match the managed agent image (Debian bookworm, amd64, Vibe's CPython 3.12).
export const PYPI_TARGET = { python: '3.12', platform: 'x86_64-manylinux_2_36' };
export const pypiProjectName = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '-');
export const pypiVersionKey = (version: string) => version.replace(/^(\d+(?:\.\d+)*!)?(\d+(?:\.\d+)*)/, (_, epoch = '', release: string) =>
  epoch.replace(/^0!$/, '') + release.split('.').map(part => part.replace(/^0+(?=\d)/, '')).join('.').replace(/(?:\.0)+$/, ''));

const wheelSchema = pypiLockSchema.element.shape.wheels.element;

/** Rank the wheel tags supported by the managed task image. */
export function pypiWheelRank(url: string): number {
  const filename = new URL(url).pathname.split('/').pop()!;
  const tag = /-([\w.]+)-([\w.]+)-([\w.]+)\.whl$/.exec(filename);
  if (!tag) return 0;
  const [, python, abi, platform] = tag;
  const compatibility = Math.max(0, ...platform.split('.').map(tag => {
    const manylinux = /^manylinux_2_(\d+)_x86_64$/.exec(tag);
    if (manylinux) return Number(manylinux[1]) <= 36 ? Number(manylinux[1]) + 3 : 0;
    return ({ any: 1, linux_x86_64: 2, manylinux1_x86_64: 8, manylinux2010_x86_64: 15, manylinux2014_x86_64: 20 })[tag] ?? 0;
  }));
  if (!compatibility) return 0;
  const pythonRank = Math.max(0, ...python.split('.').map(tag => {
    if (tag === 'cp312') return ({ cp312: 100, abi3: 99, none: 98 })[abi] ?? 0;
    const cpython = /^cp3(\d{1,2})$/.exec(tag);
    if (abi === 'abi3' && cpython && Number(cpython[1]) >= 2 && Number(cpython[1]) < 12) return 60 + Number(cpython[1]);
    if (abi !== 'none') return 0;
    if (tag === 'py312') return 50;
    if (tag === 'py3') return 49;
    const generic = /^py3(\d{1,2})$/.exec(tag);
    return generic && Number(generic[1]) < 12 ? 10 + Number(generic[1]) : 0;
  }));
  return pythonRank ? pythonRank * 100 + compatibility : 0;
}

/** Console entry points belong to this wheel, independent of other installed packages. */
export function pypiConsoleScripts(text: string): Record<string, string> {
  const bins: Record<string, string> = Object.create(null);
  let consoleScripts = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('[')) consoleScripts = line === '[console_scripts]';
    else if (consoleScripts) {
      // Only a module and callable, passed to a fixed launcher as data.
      const match = /^([^=]+?)\s*=\s*([\w.]+:[\w.]+)\s*(?:\[[^\]]*\])?$/.exec(line);
      if (match && extensionPackageBinSchema.safeParse(match[1]).success) bins[match[1]] = match[2];
    }
  }
  return bins;
}

type PypiGet = (url: string, range?: string) => Promise<{ status: number; body: Buffer }>;
const publicGet: PypiGet = (url, range) => registryGet(url, false, undefined, range);
const METADATA_LIMIT = 1024 * 1024;

/** Read the ZIP directory and the entry_points.txt member, leaving wheel code on the registry. */
async function wheelConsoleScripts(get: PypiGet, url: string, size: number): Promise<Record<string, string>> {
  const unavailable = () => new ExtensionError(502, 'The PyPI wheel console-script metadata could not be read');
  const read = async (start: number, length: number) => {
    if (start < 0 || length < 1 || length > METADATA_LIMIT || start + length > size) throw unavailable();
    const response = await get(url, `bytes=${start}-${start + length - 1}`);
    if (response.status !== 206 || response.body.length !== length) throw unavailable();
    return response.body;
  };
  let tail = await read(size - 22, 22);
  let end = 0;
  if (tail.readUInt32LE(0) !== 0x06054b50 || tail.readUInt16LE(20) !== 0) {
    const length = Math.min(size, 65_557);
    tail = await read(size - length, length);
    for (end = tail.length - 22; end >= 0; end--) {
      if (tail.readUInt32LE(end) === 0x06054b50 && end + 22 + tail.readUInt16LE(end + 20) === tail.length) break;
    }
  }
  if (end < 0) throw unavailable();
  const directory = await read(tail.readUInt32LE(end + 16), tail.readUInt32LE(end + 12));
  for (let offset = 0; offset + 46 <= directory.length;) {
    if (directory.readUInt32LE(offset) !== 0x02014b50) throw unavailable();
    const nameSize = directory.readUInt16LE(offset + 28);
    const name = directory.toString('utf8', offset + 46, offset + 46 + nameSize);
    if (/^[^/]+\.dist-info\/entry_points\.txt$/.test(name)) {
      const headerOffset = directory.readUInt32LE(offset + 42);
      const header = await read(headerOffset, 30);
      if (header.readUInt32LE(0) !== 0x04034b50) throw unavailable();
      const contents = await read(headerOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28), directory.readUInt32LE(offset + 20));
      const compression = directory.readUInt16LE(offset + 10);
      if (compression === 0) return pypiConsoleScripts(contents.toString('utf8'));
      if (compression !== 8) throw unavailable();
      try { return pypiConsoleScripts(inflateRawSync(contents, { maxOutputLength: METADATA_LIMIT }).toString('utf8')); }
      catch { throw unavailable(); }
    }
    offset += 46 + nameSize + directory.readUInt16LE(offset + 30) + directory.readUInt16LE(offset + 32);
  }
  return {};
}

export async function resolvePypiPackage(input: { package: unknown; version: unknown; bin?: unknown }, get: PypiGet = publicGet, integrity?: string): Promise<ExtensionPackageResolution & { wheel: PypiLock[number]['wheels'][number] }> {
  const name = pypiPackageNameSchema.safeParse(input.package);
  if (!name.success) throw new ExtensionError(400, 'Enter a PyPI project name');
  const version = pypiPackageVersionSchema.safeParse(input.version);
  if (!version.success) throw new ExtensionError(400, 'Enter an exact PyPI version such as 1.2.3');
  if (input.bin !== undefined && !extensionPackageBinSchema.safeParse(input.bin).success) throw new ExtensionError(400, 'Invalid console script name');
  const project = pypiProjectName(name.data);
  const response = await get(`${PUBLIC_PYPI_REGISTRY}/pypi/${project}/${encodeURIComponent(version.data)}/json`);
  if (response.status === 404) throw new ExtensionError(404, `${project}==${version.data} was not found on PyPI`);
  const unavailable = () => new ExtensionError(502, 'PyPI returned invalid release metadata');
  if (response.status !== 200) throw unavailable();
  let release: { info?: { name?: string; version?: string }; urls?: Array<{ url?: string; size?: number; digests?: { sha256?: string }; packagetype?: string }> };
  try { release = JSON.parse(response.body.toString('utf8')); } catch { throw unavailable(); }
  if (typeof release?.info?.name !== 'string' || pypiProjectName(release.info.name) !== project || !pypiPackageVersionSchema.safeParse(release.info.version).success
    || pypiVersionKey(release.info.version!) !== pypiVersionKey(version.data) || !Array.isArray(release.urls)) throw unavailable();
  const wheels = release.urls.flatMap(file => {
    const parsed = wheelSchema.safeParse({ url: file?.url, sha256: file?.digests?.sha256 });
    if (file?.packagetype !== 'bdist_wheel' || !parsed.success || !Number.isSafeInteger(file.size) || file.size! < 22) return [];
    const rank = pypiWheelRank(parsed.data.url);
    return rank ? [{ wheel: parsed.data, size: file.size!, rank }] : [];
  }).sort((a, b) => b.rank - a.rank || a.wheel.url.localeCompare(b.wheel.url));
  const artifact = integrity ? wheels.find(item => `sha256-${item.wheel.sha256}` === integrity) : wheels[0];
  if (!artifact && integrity) throw new ExtensionError(409, 'PyPI no longer lists the saved wheel hash');
  if (!artifact) throw new ExtensionError(400, `${project}==${version.data} has no compatible wheel for the agent image. Source builds are unsupported.`);
  const bins = await wheelConsoleScripts(get, artifact.wheel.url, artifact.size);
  const bin = selectPackageBin(project, bins, input.bin as string | undefined);
  return { ecosystem: 'pypi', package: project, version: release.info.version!, integrity: `sha256-${artifact.wheel.sha256}`, bin, bins: Object.keys(bins).sort(), wheel: artifact.wheel };
}
