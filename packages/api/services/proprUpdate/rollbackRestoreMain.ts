/**
 * Entry of a rollback's restore-only boot (see rollbackRestore.ts). Started
 * in place of the app's command, from the image the Machine runs, by the
 * first restart of a rollback; never imported by the API.
 *
 * Only `@propr/shared` is imported up front: rollbackRestoreEnv.js prepares
 * the environment as a normal Fly boot does before anything loads
 * `@propr/core` (F3), and loads the restore after.
 */

/** Fly stops this process once it accepts the switch; exit on our own only if it does not. */
const WAIT_FOR_SWITCH_MS = 5 * 60_000;

async function main(): Promise<string> {
  const { runRollbackRestoreBoot } = await import('./rollbackRestoreEnv.js');
  const result = await runRollbackRestoreBoot();
  return result.status === 'switched' ? 'switch requested; waiting for Fly to restart the Machine' : result.status === 'aborted' ? 'put the Machine back as it was' : 'nothing to do';
}

main().then(outcome => {
  console.log(`[update-rollback] ${outcome}`);
  setTimeout(() => process.exit(0), WAIT_FOR_SWITCH_MS);
}, (error: unknown) => {
  // Exiting non-zero lets Fly restart this boot, which retries (a restored database goes straight to the switch).
  // A boot that keeps failing is reported by the rollback guard, which names the CLI rollback to finish it.
  console.error(`[update-rollback] failed: ${error instanceof Error ? error.message : String(error)}`);
  setTimeout(() => process.exit(1), 10_000);
});
