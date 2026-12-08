import { FLY_UPDATE_TOKEN_ENV, FlyUpdateApiError } from '@propr/shared';
import { FlyUpdateError } from './flyUpdateError.js';
import { FLY_SETTINGS_TOKEN_SECRET, type FlyTokenCandidate } from './flyTokens.js';
import { createFlyAppMachinesClient } from './rollbackGuard.js';

/** The app secret calls a token pasted in Settings needs (the Machines API; stubbed in tests). */
export interface FlyTokenSecrets {
  /** Writes `value` as the app secret `name`, authorized with `token`. */
  set(input: { app: string; token: string; name: string; value: string }): Promise<void>;
  /** Deletes the app secret `name`, authorized with `token`. */
  remove(input: { app: string; token: string; name: string }): Promise<void>;
}

/** The app secrets through the Machines API from inside the Machine. */
export function machinesApiTokenSecrets(baseUrl: string): FlyTokenSecrets {
  return {
    set: ({ app, token, name, value }) => createFlyAppMachinesClient({ app, token, baseUrl }).setAppSecret(name, value),
    remove: ({ app, token, name }) => createFlyAppMachinesClient({ app, token, baseUrl }).deleteAppSecret(name),
  };
}

/**
 * A token pasted in Settings, as the Machines an update or a rollback starts
 * get it (S2): copied to the app secret {@link FLY_SETTINGS_TOKEN_SECRET},
 * which they read by name, so its value is never written into a Machine
 * config (`files` or `env`), where anyone who can read the app's Machines
 * would see it.
 */
export function createFlyTokenSecret(secrets: FlyTokenSecrets) {
  return {
    /**
     * Makes `candidate` readable by name. Nothing for a token that already is
     * a Fly secret. Throws (nothing is started) when the secret cannot be set.
     */
    async ensure(app: string, candidate: FlyTokenCandidate): Promise<void> {
      if (candidate.source !== 'volume') return;
      try {
        await secrets.set({ app, token: candidate.token, name: FLY_SETTINGS_TOKEN_SECRET, value: candidate.token });
      } catch (error) {
        const denied = error instanceof FlyUpdateApiError && (error.status === 401 || error.status === 403);
        throw new FlyUpdateError(denied ? 'TOKEN_INSUFFICIENT' : 'FLY_API_FAILED', denied ? 403 : 502,
          `The token saved in Settings could not be stored as the Fly secret ${FLY_SETTINGS_TOKEN_SECRET} (${error instanceof Error ? error.message : String(error)}), `
          + 'which the Machines an update or a rollback starts read it from (it is never written into a Machine config). Nothing was changed. '
          + `Set it with \`fly secrets set ${FLY_UPDATE_TOKEN_ENV}=<deploy token> -a ${app}\` instead.`);
      }
    },
    /** Deletes the secret a removed token was copied to; best effort (a failure is logged with how to remove it by hand). */
    async forget(app: string, token: string): Promise<void> {
      await secrets.remove({ app, token, name: FLY_SETTINGS_TOKEN_SECRET }).catch(error => {
        console.warn(`[update] The Fly secret ${FLY_SETTINGS_TOKEN_SECRET} could not be removed (${error instanceof Error ? error.message : String(error)}); remove it with \`fly secrets unset ${FLY_SETTINGS_TOKEN_SECRET} -a ${app}\`.`);
      });
    },
  };
}
