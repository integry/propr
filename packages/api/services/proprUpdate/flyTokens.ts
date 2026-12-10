import { FLY_UPDATE_TOKEN_ENV, type FlyRollbackRestoreToken } from '@propr/shared';
import type { UpdateStore } from './updateStore.js';

/** Fly secret `propr deploy fly --idle-shutdown` stores: also an app-scoped deploy token. */
const FLY_MACHINE_STOP_TOKEN_ENV = 'PROPR_FLY_MACHINE_STOP_TOKEN';
/**
 * The Fly app secret a token pasted in Settings is copied to before a guard
 * or a rollback's restore-only boot needs it: those Machines read it by name,
 * so its value never appears in a Machine config (S2).
 */
export const FLY_SETTINGS_TOKEN_SECRET = 'PROPR_FLY_SETTINGS_TOKEN';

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

/**
 * The Fly secret a Machine started for an update or a rollback reads the
 * token from. A token pasted in Settings is read from
 * {@link FLY_SETTINGS_TOKEN_SECRET}, which must be set first (see
 * flySelfUpdate.ts): a token value is never handed to a Machine config.
 */
export function flyTokenFileSource(candidate: FlyTokenCandidate): FlyRollbackRestoreToken {
  if (candidate.source === 'fly_secret') return { secretName: FLY_UPDATE_TOKEN_ENV };
  if (candidate.source === 'idle_stop_token') return { secretName: FLY_MACHINE_STOP_TOKEN_ENV };
  return { secretName: FLY_SETTINGS_TOKEN_SECRET };
}

/**
 * Why a pasted token is refused before it is even tried, or null. Only a
 * personal access token (`fo1_…`, `fly auth token` of an older account), which
 * reaches every app and organization of its user, is told apart and refused.
 * Accepting a macaroon (`FlyV1 fm2_…`) does not establish its scope: deploy
 * tokens scoped to one app and organization-wide tokens share that format
 * (the prompt shows `FLY_TOKEN_SCOPE_WARNING` before a token is saved).
 */
export function flyTokenFormatProblem(token: string, app: string): string | null {
  const trimmed = token.trim();
  if (/^(FlyV1\s+)?fm\d_/.test(trimmed)) return null;
  return `This is not a Fly deploy token: it would reach every app of its account. Create one scoped to this app with \`fly tokens create deploy -a ${app}\` and paste it here.`;
}
