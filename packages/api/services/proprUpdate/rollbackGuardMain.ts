/**
 * Entry of the rollback guard Machine (see rollbackGuard.ts). Started by the
 * Machine config's `init.exec` from the image the instance ran before an
 * update; never imported by the API.
 */
import { runRollbackGuardFromEnv } from './rollbackGuardServer.js';

try {
  runRollbackGuardFromEnv();
} catch (error) {
  console.error(`[update-guard] could not start: ${(error as Error).message}`);
  process.exit(1);
}
