/**
 * Entry of a rollback's restore-only boot (see rollbackRestore.ts). Started
 * in place of the app's command, from the image the Machine runs, by the
 * first restart of a rollback; never imported by the API.
 *
 * Only rollbackRestoreEnv.js is imported up front: it prepares the
 * environment as a normal Fly boot does before anything loads `@propr/core`
 * (F3), and loads the restore after.
 */
import { runRollbackRestoreBoot } from './rollbackRestoreEnv.js';

/** Fly stops this process once it accepts the switch; exit on our own only if it does not. */
const WAIT_FOR_SWITCH_MS = 5 * 60_000;

runRollbackRestoreBoot().then(result => {
  console.log(`[update-rollback] ${result.status === 'switched' ? 'switch requested; waiting for Fly to restart the Machine' : result.status === 'aborted' ? 'put the Machine back as it was' : 'nothing to do'}`);
  setTimeout(() => process.exit(0), WAIT_FOR_SWITCH_MS);
}, (error: unknown) => {
  // Exiting non-zero lets Fly restart this boot, which retries (a restored database goes straight to the switch).
  // A boot that keeps failing is noticed by the rollback guard, which then switches the Machine itself.
  console.error(`[update-rollback] failed: ${error instanceof Error ? error.message : String(error)}`);
  setTimeout(() => process.exit(1), 10_000);
});
