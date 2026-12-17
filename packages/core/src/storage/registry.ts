import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { assertRepositoryClonePath } from '../git/repositoryPaths.js';
import { repositoryStorageLifecycle, assertRealDirectory, storageControlRoot } from './lifecycle.js';
import { repositoryIdentity, repositoryMetadataFingerprint, type RepositoryIdentity } from './repositorySafety.js';

export interface CacheRecord { id: string; owner: string; name: string; identity: RepositoryIdentity; commonIdentity?: RepositoryIdentity; metadataFingerprint: string }
const cacheId = (owner: string, name: string) => createHash('sha256').update(`${owner}/${name}`).digest('hex');

async function gitDirectoryIdentity(directory: string): Promise<RepositoryIdentity> {
  const common = path.join(directory, '.git');
  await assertRealDirectory(common);
  const stat = await fs.lstat(common);
  return { device: stat.dev, inode: stat.ino };
}

/** An unregistered, replaced, or symlinked clone is not permission to remove any local ref. */
export async function isRegisteredRepositoryCache(directory: string, owner: string, name: string): Promise<boolean> {
  try {
    assertRepositoryClonePath(directory, process.env.GIT_CLONES_BASE_PATH || '/tmp/git-processor/clones', owner, name);
    const root = path.join(storageControlRoot(), 'repositories');
    await assertRealDirectory(root);
    const id = cacheId(owner, name);
    const recordPath = path.join(root, `${id}.json`);
    const stat = await fs.lstat(recordPath);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) return false;
    const record = JSON.parse(await fs.readFile(recordPath, 'utf8')) as CacheRecord;
    const identity = await repositoryIdentity(directory);
    const commonIdentity = await gitDirectoryIdentity(directory);
    return record.id === id && record.owner === owner && record.name === name
      && record.identity?.device === identity.device && record.identity.inode === identity.inode
      && record.commonIdentity?.device === commonIdentity.device && record.commonIdentity.inode === commonIdentity.inode;
  } catch { return false; }
}
export async function registerRepositoryCache(directory: string, owner: string, name: string): Promise<void> {
  assertRepositoryClonePath(directory, process.env.GIT_CLONES_BASE_PATH || '/tmp/git-processor/clones', owner, name);
  const identity = await repositoryIdentity(directory);
  const commonIdentity = await gitDirectoryIdentity(directory);
  const metadataFingerprint = await repositoryMetadataFingerprint(directory);
  await repositoryStorageLifecycle.exclusive(async () => {
    const root = path.join(storageControlRoot(), 'repositories');
    await fs.mkdir(root, { recursive: true });
    await assertRealDirectory(root);
    const id = cacheId(owner, name);
    const temporary = path.join(root, randomUUID());
    await fs.writeFile(temporary, JSON.stringify({ id, owner, name, identity, commonIdentity, metadataFingerprint } satisfies CacheRecord), { flag: 'wx' });
    await fs.rename(temporary, path.join(root, `${id}.json`));
  });
}
