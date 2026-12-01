import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { parse, stringify } from 'smol-toml';
import { pypiLockSchema, type PypiLock } from '@propr/shared';
import { ExtensionError, ExtensionPackageError } from './extensionErrors.js';
import { startPackageInstallProxy } from './packageInstallEgress.js';
import { PUBLIC_PYPI_REGISTRY } from './packageRegistry.js';
import { PYPI_TARGET, pypiConsoleScripts, pypiProjectName, pypiVersionKey, pypiWheelRank, type resolvePypiPackage } from './pypiPackageRegistry.js';

const exec = promisify(execFile);
const UV_FLAGS = ['--no-config', '--no-cache', '--no-python-downloads', '--no-progress', '--color', 'never'];
const WHEEL_FLAGS = ['--only-binary', ':all:', '--python-version', PYPI_TARGET.python, '--python-platform', PYPI_TARGET.platform];
type UvRunner = (args: string[], cwd: string, environment: NodeJS.ProcessEnv) => Promise<void>;

const runUv: UvRunner = async (args, cwd, environment) => {
  const proxy = await startPackageInstallProxy(environment, { ecosystem: 'pypi' });
  try {
    await exec('uv', [...UV_FLAGS, ...args], {
      cwd, timeout: 5 * 60_000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024,
      // No inherited uv/pip config, index credentials, or proxy bypass rules.
      env: { PATH: environment.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: cwd, TMPDIR: cwd, HTTPS_PROXY: proxy.url, HTTP_PROXY: proxy.url, ALL_PROXY: proxy.url },
    });
  } finally { await proxy.close(); }
};

const uvError = (error: unknown) => error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
function wheelProblem(stderr: string): string | undefined {
  const diagnostic = stderr.replace(/\s+/g, ' ');
  const hint = /Wheels are required for `([a-z0-9][a-z0-9._-]*)` because building from source is disabled/i.exec(diagnostic);
  return hint?.[1] ?? /(?:because|and) ([a-z0-9][a-z0-9._-]*)(?:[<>=!~][a-z0-9!=<>,.!+*-]+)? (?:has|does not have) (?:no |a |only |any )?(?:usable |compatible )?(?:wheel|source distribution)/i.exec(diagnostic)?.[1];
}

/** Resolve once on save. Persist only public wheel URLs and SHA-256 values from the registry lock. */
export async function lockPypiPackage(resolved: Awaited<ReturnType<typeof resolvePypiPackage>>, environment: NodeJS.ProcessEnv, uv = runUv): Promise<PypiLock> {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'propr-pypi-lock-'));
  const root = `${resolved.package}==${resolved.version}`;
  try {
    const requirements = path.join(work, 'requirements.in');
    const lockPath = path.join(work, 'pylock.toml');
    await fs.writeFile(requirements, `${root}\n`);
    try {
      await uv(['pip', 'compile', ...WHEEL_FLAGS, '--no-sources', '--default-index', `${PUBLIC_PYPI_REGISTRY}/simple`, '--format', 'pylock.toml', '-o', lockPath, requirements], work, environment);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        throw new ExtensionError(503, 'PyPI package resolution requires uv in the ProPR application environment');
      }
      const stderr = uvError(error);
      const dependency = wheelProblem(stderr);
      if (dependency) throw new ExtensionError(400, `${dependency} has no compatible wheel for the agent image. Source builds are unsupported.`);
      throw new ExtensionError(400, `Could not resolve PyPI wheels for ${root}. All dependencies must come from public PyPI and have compatible wheels.`);
    }
    const raw = await fs.readFile(lockPath, 'utf8');
    if (Buffer.byteLength(raw) > 8 * 1024 * 1024) throw new ExtensionError(400, `The dependency lock for ${root} is too large`);
    return parsePypiLock(raw, resolved);
  } finally { await fs.rm(work, { recursive: true, force: true }); }
}

const rawLockSchema = z.object({
  packages: z.array(z.object({
    name: pypiLockSchema.element.shape.name,
    version: pypiLockSchema.element.shape.version,
    marker: pypiLockSchema.element.shape.marker,
    wheels: z.array(z.object({ url: z.string(), hashes: z.object({ sha256: z.string() }) })).optional(),
    archive: z.never().optional(),
    directory: z.never().optional(),
    vcs: z.never().optional(),
  })),
});

function parsePypiLock(raw: string, resolved: Awaited<ReturnType<typeof resolvePypiPackage>>): PypiLock {
  const unavailable = () => new ExtensionError(502, 'PyPI returned an invalid wheel lock');
  let document;
  try { document = parse(raw); } catch { throw unavailable(); }
  const lock = rawLockSchema.safeParse(document);
  if (!lock.success) throw unavailable();
  let pinnedRoot = false;
  const entries = lock.data.packages.map(pkg => {
    const isRoot = pypiProjectName(pkg.name) === resolved.package && pypiVersionKey(pkg.version) === pypiVersionKey(resolved.version);
    const candidates = (pkg.wheels ?? []).flatMap(wheel => {
      const parsed = pypiLockSchema.element.shape.wheels.element.safeParse({ url: wheel.url, sha256: wheel.hashes.sha256 });
      if (!parsed.success) throw unavailable();
      const rank = pypiWheelRank(parsed.data.url);
      return rank ? [{ wheel: parsed.data, rank }] : [];
    }).sort((a, b) => b.rank - a.rank || a.wheel.url.localeCompare(b.wheel.url)).map(candidate => candidate.wheel);
    if (!candidates.length) {
      throw new ExtensionError(400, `${pkg.name} has no compatible wheel for the agent image. Source builds are unsupported.`);
    }
    if (!isRoot) return { name: pkg.name, version: pkg.version, marker: pkg.marker, wheels: [candidates[0]] };
    if (!candidates.some(wheel => wheel.url === resolved.wheel.url && wheel.sha256 === resolved.wheel.sha256)) {
      throw new ExtensionError(409, 'PyPI returned inconsistent hashes for the selected wheel; check the package again');
    }
    pinnedRoot = true;
    return { name: pkg.name, version: pkg.version, marker: pkg.marker, wheels: [resolved.wheel] };
  });
  const result = pypiLockSchema.safeParse(entries);
  if (!pinnedRoot || !result.success) throw unavailable();
  if (Buffer.byteLength(JSON.stringify(result.data)) > 64 * 1024) throw new ExtensionError(400, `The dependency lock for ${resolved.package} is too large`);
  return result.data;
}

export const PYPI_SITE_PACKAGES = 'site-packages';

export async function installPypiPackage(server: { package: string; version: string; integrity?: string; pypiLock?: PypiLock }, directories: { work: string; home: string }, environment: NodeJS.ProcessEnv, uv = runUv): Promise<Record<string, string>> {
  const lock = pypiLockSchema.safeParse(server.pypiLock);
  if (!lock.success) throw new ExtensionPackageError('package_unavailable', 'The PyPI package has no valid recorded wheel lock');
  const root = lock.data.find(pkg => pypiProjectName(pkg.name) === pypiProjectName(server.package) && pypiVersionKey(pkg.version) === pypiVersionKey(server.version));
  if (root?.wheels.length !== 1 || `sha256-${root.wheels[0].sha256}` !== server.integrity) {
    throw new ExtensionPackageError('package_integrity_mismatch', 'The PyPI wheel lock does not match the saved package hash');
  }
  const lockPath = path.join(directories.home, 'pylock.toml');
  const target = path.join(directories.work, PYPI_SITE_PACKAGES);
  await fs.writeFile(lockPath, stringify({
    'lock-version': '1.0', 'created-by': 'uv',
    packages: lock.data.map(({ name, version, marker, wheels }) => ({
      name, version, ...(marker === undefined ? {} : { marker }),
      wheels: wheels.map(({ url, sha256 }) => ({ url, hashes: { sha256 } })),
    })),
  }));
  try {
    await uv(['pip', 'sync', ...WHEEL_FLAGS, '--require-hashes', '--no-index', '--link-mode', 'copy', '--target', target, lockPath], directories.home, environment);
  } catch (error) {
    if (/Hash mismatch for /i.test(uvError(error))) throw new ExtensionPackageError('package_integrity_mismatch', 'A PyPI wheel does not match its saved SHA-256 hash');
    throw new ExtensionPackageError('package_unavailable', `Pinned PyPI wheels for ${server.package} could not be installed`);
  }

  // Read only the pinned distribution's console scripts. A dependency may
  // publish an identically named script in the shared bin directory.
  const directoriesInTarget = await fs.readdir(target, { withFileTypes: true });
  const dist = directoriesInTarget.find(entry => {
    const match = /^(.*?)-([^-]+)\.dist-info$/.exec(entry.name);
    return entry.isDirectory() && match && pypiProjectName(match[1]) === pypiProjectName(root.name) && pypiVersionKey(match[2]) === pypiVersionKey(root.version);
  });
  if (!dist) throw new ExtensionPackageError('package_integrity_mismatch', 'Installed PyPI package does not match the pinned version');
  return pypiConsoleScripts(await fs.readFile(path.join(target, dist.name, 'entry_points.txt'), 'utf8'));
}
