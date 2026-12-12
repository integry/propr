import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * What the Fly self-update keeps on the data volume (#4118), under
 * `<DATA_DIR>/propr-update` (mode 0700, files 0600, written atomically):
 *
 *   fly-update-token   the app-scoped deploy token pasted in Settings,
 *                      AES-256-GCM encrypted with the instance credential
 *                      secret like other stored credentials
 *   fly-update.json    the last update: from/to image and version, phase
 *
 * The volume survives the restart into the new image, so the new process can
 * confirm the update and a rollback can find the image it replaced.
 */

const DEFAULT_DATA_DIR = '/usr/src/app/data';
const TOKEN_FILE = 'fly-update-token';
const RECORD_FILE = 'fly-update.json';
const ENCRYPTION_CONTEXT = 'propr:fly-update-token:v1';

export type FlyUpdatePhase = 'restarting' | 'completed' | 'failed' | 'rolling_back' | 'rolled_back' | 'replaced';

export interface FlyUpdateRecord {
  phase: FlyUpdatePhase;
  /** Whether the record is an update or a rollback (a `failed` phase alone does not say). */
  action?: 'update' | 'rollback';
  fromImage: string;
  toImage: string;
  fromVersion: string | null;
  toVersion: string | null;
  startedAt: string;
  finishedAt?: string;
  /** Plain-language outcome or failure; never contains a token. */
  message?: string;
  /**
   * When a rollback's restore-only boot started switching the Machine back
   * from this update's image (set on a `restarting` update): the boot that
   * then finds the previous version running knows the update was undone,
   * rather than never applied.
   */
  rolledBackAt?: string;
  /**
   * Set when the rollback guard rolled this update back by itself (the new
   * version crashed on boot, or never reported healthy): why, worded to
   * follow "because".
   */
  automaticRollback?: { reason: string; at: string };
  /** Where the database the rollback replaced (the one the new version left) is kept on the volume, when one was restored. */
  keptDatabase?: string;
  /** A notification to administrators is owed for this record (sent by the next boot that can, then cleared). */
  notifyPending?: boolean;
}

export interface UpdateStore {
  readToken(): string | null;
  writeToken(token: string): void;
  removeToken(): void;
  hasToken(): boolean;
  readRecord(): FlyUpdateRecord | null;
  writeRecord(record: FlyUpdateRecord): void;
}

export function updateStoreDir(env: NodeJS.ProcessEnv): string {
  return join(env.DATA_DIR?.trim() || DEFAULT_DATA_DIR, 'propr-update');
}

function encryptionKey(env: NodeJS.ProcessEnv): Buffer {
  const secret = env.PROPR_CREDENTIAL_ENCRYPTION_KEY?.trim()
    || env.SYSTEM_TASK_SECRET?.trim()
    || env.SESSION_SECRET?.trim();
  if (!secret) throw new Error('A credential encryption secret (SESSION_SECRET) is required to store the Fly update token');
  return createHash('sha256').update(ENCRYPTION_CONTEXT).update('\0').update(secret).digest();
}

export function encryptUpdateToken(token: string, env: NodeJS.ProcessEnv): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(env), iv);
  const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join('.');
}

export function decryptUpdateToken(value: string, env: NodeJS.ProcessEnv): string {
  const [version, iv, tag, data] = value.trim().split('.');
  if (version !== 'v1' || !iv || !tag || !data) throw new Error('The stored Fly update token is not in a known format');
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(env), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
}

export function createUpdateStore(env: NodeJS.ProcessEnv = process.env, dir: string = updateStoreDir(env)): UpdateStore {
  const ensureDir = () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  };
  const write = (name: string, value: string) => {
    ensureDir();
    const target = join(dir, name);
    const temporary = join(dir, `.${name}.${randomBytes(6).toString('hex')}.tmp`);
    try {
      writeFileSync(temporary, value, { mode: 0o600, flag: 'wx' });
      renameSync(temporary, target);
      chmodSync(target, 0o600);
    } finally {
      rmSync(temporary, { force: true });
    }
  };
  const read = (name: string): string | null => {
    const target = join(dir, name);
    return existsSync(target) ? readFileSync(target, 'utf8') : null;
  };
  return {
    readToken() {
      const sealed = read(TOKEN_FILE);
      if (!sealed) return null;
      try {
        return decryptUpdateToken(sealed, env);
      } catch {
        // A rotated SESSION_SECRET makes it unreadable: ask for the token again.
        return null;
      }
    },
    writeToken(token) {
      write(TOKEN_FILE, `${encryptUpdateToken(token.trim(), env)}\n`);
    },
    removeToken() {
      rmSync(join(dir, TOKEN_FILE), { force: true });
    },
    hasToken() {
      return existsSync(join(dir, TOKEN_FILE));
    },
    readRecord() {
      const raw = read(RECORD_FILE);
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw) as FlyUpdateRecord;
        return parsed && typeof parsed.phase === 'string' && typeof parsed.toImage === 'string' ? parsed : null;
      } catch {
        return null;
      }
    },
    writeRecord(record) {
      write(RECORD_FILE, `${JSON.stringify(record, null, 2)}\n`);
    },
  };
}
