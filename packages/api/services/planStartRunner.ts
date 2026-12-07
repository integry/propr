import { installDeferredPlanGeneration, installPlanPrerequisiteStarts, setPlanStartRunner, startReadyWaitingPlans } from '@propr/core';
import { runStoredMcpStart } from '../mcp/planStartRunner.js';
import { runStoredQueueStart } from '../routes/planExecutionQueueHandlers.js';

/** How often this process looks for waiting plans whose prerequisites have all landed. */
const SWEEP_INTERVAL_MS = 60_000;

/**
 * Makes this process start waiting plans: registers the runner that replays a stored start through
 * the path it was requested on (`implement_plan` or the execution-queue route), subscribes it to plan
 * landings (with the deferred generation of plans set to generate then), and sweeps for waiting plans whose landing this process did not see (another process
 * recorded it, or a crash). Returns a function that stops the sweep.
 */
export function installPlanStartRunner(): () => void {
  setPlanStartRunner((draftId, request, execution) => request.source === 'mcp'
    ? runStoredMcpStart(draftId, request, execution) : runStoredQueueStart(draftId, request));
  installPlanPrerequisiteStarts();
  // A landing recorded in this process (a webhook, a merge) also generates the deferred plans waiting for it.
  installDeferredPlanGeneration();
  const sweep = setInterval(() => { void startReadyWaitingPlans().catch(() => undefined); }, SWEEP_INTERVAL_MS);
  sweep.unref();
  return () => clearInterval(sweep);
}
