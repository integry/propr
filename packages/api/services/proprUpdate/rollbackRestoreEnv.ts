/**
 * The environment of a rollback's restore-only boot (rollbackRestore.ts),
 * prepared before anything imports `@propr/core` (F3).
 *
 * A Fly dashboard launch keeps much of its configuration on the volume, where
 * the setup wizard saved it (GitHub App or relay credentials, the boot
 * secrets, the env derived from the app name), and its normal boot
 * (src/flyLaunch.ts) fills the environment from there before it starts the
 * control plane. The restore-only boot replaces that entry, so it does the
 * same here, without the wizard: the boot never waits for a setup.
 *
 * GitHub is never used by this boot, but `@propr/core` checks the GitHub auth
 * config when it loads and exits the process when it finds none, which would
 * only make Fly restart this boot forever. So GitHub auth is switched off for
 * this process (GH_AUTH_MODE=demo): whatever the volume or Fly secrets hold,
 * the boot reaches the restore and the switch. A step that cannot be done
 * (an unreadable volume, no FLY_APP_NAME) is reported and skipped, never fatal.
 *
 * Only `@propr/shared` and the launch store helpers (which import nothing
 * else) are imported here.
 */
import { existsSync } from 'node:fs';
import { FLY_LAUNCH_ENV } from '@propr/shared';
import { ensureBootSecrets, flyLaunchEnablesMcp } from '../../../../src/flyLaunch/bootSecrets.js';
import { applyLaunchEnv, readLaunchConfig } from '../../../../src/flyLaunch/launchConfig.js';
import { createLaunchStore, launchStoreDir } from '../../../../src/flyLaunch/launchStore.js';
import type { RollbackRestoreOverrides, RollbackRestoreResult } from './rollbackRestore.js';

export interface PreparedRollbackRestoreEnv {
  /** Names the launch store on the volume filled (setup values and boot secrets); never values. */
  applied: string[];
  /** Steps that could not be done; the boot goes on without them. */
  problems: string[];
}

export function prepareRollbackRestoreEnv(
  env: NodeJS.ProcessEnv = process.env,
  log: (message: string) => void = message => console.log(`[update-rollback] ${message}`),
): PreparedRollbackRestoreEnv {
  const prepared: PreparedRollbackRestoreEnv = { applied: [], problems: [] };
  if (env[FLY_LAUNCH_ENV] === '1') {
    try {
      const store = createLaunchStore(launchStoreDir(env));
      // As src/flyLaunch.ts decides it: before any default is applied.
      const mcp = flyLaunchEnablesMcp({ ...env });
      const secrets = ensureBootSecrets(env, store);
      prepared.applied.push(...secrets.fromVolume, ...secrets.generated);
      const applied = applyLaunchEnv(env, store, readLaunchConfig(store), { mcp, keyExists: existsSync });
      prepared.applied.push(...applied.applied);
    } catch (error) {
      prepared.problems.push(`the setup saved on the volume could not be applied (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  // The restore never talks to GitHub; @propr/core would exit at load on a missing or unreadable GitHub config.
  env.GH_AUTH_MODE = 'demo';
  log(`environment prepared: values from the volume: [${prepared.applied.join(', ')}]; GitHub auth is off for this boot`);
  for (const problem of prepared.problems) log(problem);
  return prepared;
}

/**
 * The restore-only boot: the environment first, then (only then) the restore,
 * whose modules load `@propr/core`. `overrides` replace the Machines API, the
 * database restore and the release of held work (tests).
 */
export async function runRollbackRestoreBoot(
  env: NodeJS.ProcessEnv = process.env,
  overrides: RollbackRestoreOverrides = {},
): Promise<RollbackRestoreResult> {
  prepareRollbackRestoreEnv(env);
  const { runRollbackRestoreFromEnv } = await import('./rollbackRestore.js');
  return runRollbackRestoreFromEnv(env, overrides);
}
