import { FLY_UPDATE_TOKEN_ENV, type FlyRollbackRestoreToken } from '@propr/shared';
import type { UpdateStore } from './updateStore.js';

/** Fly secret `propr deploy fly --idle-shutdown` stores: also an app-scoped deploy token. */
const FLY_MACHINE_STOP_TOKEN_ENV = 'PROPR_FLY_MACHINE_STOP_TOKEN';

export type FlyTokenSource = 'fly_secret' | 'volume' | 'idle_stop_token';

export interface FlyTokenCandidate {
  source: FlyTokenSource;
  token: string;
}

/**
 * Tokens that may update this Machine, most specific first. The agent-runtime
 * token is never used: it is often org-wide. The idle-stop token is the
 * app-scoped deploy token `propr deploy fly` created, and every candidate is
 * verified against this app's Machine before it is used.
 */
export function flyTokenCandidates(env: NodeJS.ProcessEnv, store: Pick<UpdateStore, 'readToken'>): FlyTokenCandidate[] {
  const candidates: FlyTokenCandidate[] = [];
  const secret = env[FLY_UPDATE_TOKEN_ENV]?.trim();
  if (secret) candidates.push({ source: 'fly_secret', token: secret });
  const stored = store.readToken();
  if (stored) candidates.push({ source: 'volume', token: stored });
  const stop = env[FLY_MACHINE_STOP_TOKEN_ENV]?.trim();
  if (stop) candidates.push({ source: 'idle_stop_token', token: stop });
  return candidates;
}

/** How a Machine started for an update or a rollback gets a token: the Fly secret by name, else its value. */
export function flyTokenFileSource(candidate: FlyTokenCandidate): FlyRollbackRestoreToken {
  if (candidate.source === 'fly_secret') return { secretName: FLY_UPDATE_TOKEN_ENV };
  if (candidate.source === 'idle_stop_token') return { secretName: FLY_MACHINE_STOP_TOKEN_ENV };
  return { value: candidate.token };
}
