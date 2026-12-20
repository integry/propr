import { realpathSync } from 'node:fs';
import path from 'node:path';
import {
  applyPastedCredential, isLegacyOpenCodeDatabase, lstatInside, mergeOpenCodeLogin, openCodeDatabaseInUse, readCredentialStoreFile,
  type CredentialStoreWrite,
} from '@propr/core';
import type { ReturnedLoginFile } from './agentCredentialStore.js';

const refusal = 'Existing OpenCode store left unchanged. Sign in locally with opencode auth login, or use a new managed agent.';

function existingLoginFile(root: string, file: string): Buffer | undefined {
  try { return readCredentialStoreFile(root, file); }
  catch { throw new Error(refusal); }
}

function legacyEntries(content: Buffer): Record<string, unknown> {
  const validated = applyPastedCredential('opencode-auth-json', content.toString('utf8'), undefined);
  return JSON.parse(validated.toString('utf8'));
}

/** Only a per-agent managed store may switch away from existing legacy login files. Nothing is deleted. */
function managedLegacyAuth(root: string, managed: boolean): Buffer {
  if (!managed) throw new Error(refusal);
  try {
    if (realpathSync(root) !== path.resolve(root)) throw new Error();
    const content = existingLoginFile(root, 'auth.json');
    if (!content) throw new Error();
    const record = JSON.parse(content.toString('utf8'));
    // A previous 1.x logout legitimately leaves an empty provider object.
    if (!record || typeof record !== 'object' || Array.isArray(record) || Object.keys(record).length > 0) legacyEntries(content);
    return content;
  } catch { throw new Error(refusal); }
}

/** Under the data-store lock, publish only the login material authoritative for this OpenCode version. */
export function openCodeLoginWrites(
  root: string, files: readonly ReturnedLoginFile[], { managed }: { managed: boolean },
): CredentialStoreWrite[] {
  const database = files.find(file => file.store === 'data' && file.path === 'opencode.db');
  if (openCodeDatabaseInUse(root)) throw new Error(refusal);
  const current = existingLoginFile(root, 'opencode.db');

  // A 2.x login is authoritative, even with no rows. Never fall back to stale auth.json.
  if (database && !isLegacyOpenCodeDatabase(database.content)) {
    const legacy = !current && lstatInside(root, 'auth.json') ? managedLegacyAuth(root, managed) : null;
    const content = mergeOpenCodeLogin(database.content, current);
    return [{
      path: 'opencode.db', content, expectedOpenCodeDatabase: current ?? null,
      // Creating the first 2.x snapshot supersedes auth.json for remote runs,
      // not on disk. Refuse a concurrent legacy login/logout as well as a new DB.
      ...(current ? {} : { expectedOpenCodeLegacyAuth: legacy }),
    }];
  }

  // 1.x can produce a session database alongside auth.json. Keep session state out
  // of the returned login and preserve the operator's other providers.
  if (current && !isLegacyOpenCodeDatabase(current)) throw new Error(refusal);
  const auth = files.find(file => file.store === 'data' && file.path === 'auth.json')
    ?? files.find(file => file.store === 'config' && file.path === 'xdg-data/opencode/auth.json');
  const existing = existingLoginFile(root, 'auth.json');
  let before;
  try { before = existing ? legacyEntries(existing) : {}; }
  catch { throw new Error(refusal); }
  try {
    if (!auth) throw new Error();
    const entries = { ...before, ...legacyEntries(auth.content) };
    return [{ path: 'auth.json', content: Buffer.from(JSON.stringify(entries) + '\n') }];
  } catch { throw new Error('OpenCode returned no usable login. Complete provider sign-in and try again.'); }
}
