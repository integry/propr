/**
 * Entry of a rollback's restore-only boot (see rollbackRestore.ts). Started
 * in place of the app's command, from the image the Machine runs, by the
 * first restart of a rollback; never imported by the API.
 *
 * Only `@propr/shared` is imported up front. A rollback the guard took over
 * (its plan carries `takeover`, see rollbackTakeover.ts) loads nothing but the
 * file system and the Machines API; any other loads rollbackRestoreEnv.js,
 * which prepares the environment as a normal Fly boot does before anything
 * loads `@propr/core` (F3), and loads the restore after.
 */
import { FLY_ROLLBACK_RESTORE_ENV, type FlyRollbackRestorePlan } from '@propr/shared';

/** Fly stops this process once it accepts the switch; exit on our own only if it does not. */
const WAIT_FOR_SWITCH_MS = 5 * 60_000;

function takeoverPlan(): FlyRollbackRestorePlan | null {
  try {
    const plan = JSON.parse(process.env[FLY_ROLLBACK_RESTORE_ENV] ?? '') as FlyRollbackRestorePlan;
    return plan && plan.takeover ? plan : null;
  } catch {
    return null;
  }
}

async function main(): Promise<string> {
  const plan = takeoverPlan();
  if (plan) {
    const { runRollbackTakeoverFromEnv } = await import('./rollbackTakeover.js');
    const result = await runRollbackTakeoverFromEnv(plan);
    if (result.status === 'refused') {
      // Left as it is: staying up keeps Fly from restarting this boot; the refusal is on the volume and the Machine.
      setInterval(() => undefined, 60 * 60_000);
      return 'nothing was switched: the database needs restoring first (see above); staying up so Fly does not restart this boot';
    }
    return result.status === 'switched' ? 'switch requested; waiting for Fly to restart the Machine' : 'nothing to do';
  }
  const { runRollbackRestoreBoot } = await import('./rollbackRestoreEnv.js');
  const result = await runRollbackRestoreBoot();
  return result.status === 'switched' ? 'switch requested; waiting for Fly to restart the Machine' : result.status === 'aborted' ? 'put the Machine back as it was' : 'nothing to do';
}

main().then(outcome => {
  console.log(`[update-rollback] ${outcome}`);
  if (!outcome.startsWith('nothing was switched')) setTimeout(() => process.exit(0), WAIT_FOR_SWITCH_MS);
}, (error: unknown) => {
  // Exiting non-zero lets Fly restart this boot, which retries (a restored database goes straight to the switch).
  // A boot that keeps failing is noticed by the rollback guard, which then takes the rollback over.
  console.error(`[update-rollback] failed: ${error instanceof Error ? error.message : String(error)}`);
  setTimeout(() => process.exit(1), 10_000);
});
