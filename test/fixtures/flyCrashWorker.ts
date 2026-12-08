/**
 * A worker process driving one Fly agent run against {@link LocalMachines} (see
 * flyWorkerCrashRecovery.test.ts, which kills it mid-run).
 *
 * argv: machinesRoot taskId [guestOrphanTimeoutMs]
 * stdout: `exit <code>` once the run settles
 */
import { FlyMachinesRuntime } from '../../packages/core/src/agents/runtime/flyMachinesRuntime.ts';
import { flyCrashRunSpec } from './flyCrashRunSpec.ts';
import { LocalMachines, localFlyEnv } from './flyLocalMachines.ts';

const [root, taskId, guestOrphanTimeoutMs] = process.argv.slice(2);
const api = new LocalMachines(root);
if (guestOrphanTimeoutMs) api.guestOrphanTimeoutMs = Number(guestOrphanTimeoutMs);
const runtime = new FlyMachinesRuntime(api, localFlyEnv(), async () => []);
const run = runtime.start(flyCrashRunSpec(), { taskId, timeout: 600_000 });
const result = await run.wait();
await run.release?.();
process.stdout.write(`exit ${result.exitCode}\n`);
process.exit(0);
