import { createHmac, randomBytes } from 'node:crypto';
import type { AgentStatusResponse } from './agentTankTypes.js';

const credentialRoots = new WeakMap<AgentStatusResponse, string>();
/** Private provenance stays on this response object: never serialize credential paths or scope hashes. */
export function bindAccountUsageIdentity(status: AgentStatusResponse, scope: string, credentialRoot?: string): AgentStatusResponse {
  Object.defineProperty(status, 'accountScope', { value: scope });
  if (credentialRoot) credentialRoots.set(status, credentialRoot);
  return status;
}
export function localUsageCredentialRoot(status: AgentStatusResponse): string | undefined { return credentialRoots.get(status); }


const USAGE_EPOCH_KEY = 'agent_usage_view_key';
const transientKey = randomBytes(32).toString('hex');
let sharedKey: Promise<string> | undefined;

async function usageViewKey(): Promise<string> {
  const { db } = await import('../db/connection.js');
  const { getConfigStrict } = await import('../config/configStore.js');
  const existing = await getConfigStrict(USAGE_EPOCH_KEY, '');
  if (existing) return existing;
  await db('system_configs').insert({
    key: USAGE_EPOCH_KEY, value: JSON.stringify(randomBytes(32).toString('hex')),
    created_at: db.fn.now(), updated_at: db.fn.now(),
  }).onConflict('key').ignore();
  return await getConfigStrict(USAGE_EPOCH_KEY, '') || transientKey;
}

/** An opaque browser invalidation tag, not a credential or the raw ledger
 * scope. Normally stable across API instances sharing the same database. */
export async function accountUsageViewRevision(scopes: ReadonlyMap<string, string>): Promise<string | undefined> {
  if (!scopes.size) return undefined;
  sharedKey ??= usageViewKey().catch(() => { sharedKey = undefined; return transientKey; });
  const key = await sharedKey;
  const identities = [...scopes].sort(([left], [right]) => left.localeCompare(right));
  return createHmac('sha256', key).update(JSON.stringify(identities)).digest('base64url');
}

export function usageSnapshotAccountScopes(rows: Record<string, AgentStatusResponse>): Map<string, string> {
  return new Map(Object.entries(rows).flatMap(([alias, row]) => typeof row.accountScope === 'string' ? [[alias, row.accountScope]] : []));
}
