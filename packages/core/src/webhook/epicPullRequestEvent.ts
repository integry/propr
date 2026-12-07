import type { PullRequestEvent } from '@octokit/webhooks-types';
import type logger from '../utils/logger.js';
import { handleEpicPRCreationOnMerge, handleEpicPRLabelCleanup, settleEpicMergeHandoffOnClose } from './epicPRHandler.js';
import { recordPlanLandingOnEpicClose } from './planLandingHandler.js';

/**
 * Runs the epic handling of a pull request event, in order: epic PR creation and merge progress,
 * the plan landing of a merged epic PR, the settlement of a `merge` epic PR's auto-merge handoff,
 * then the epic label cleanup.
 */
export async function handleEpicPullRequestEvent(
    payload: PullRequestEvent,
    correlationId: string,
    correlatedLogger: ReturnType<typeof logger.withCorrelation>,
): Promise<void> {
    await handleEpicPRCreationOnMerge(payload, correlationId, correlatedLogger);
    // A merged epic PR lands its plan in the base branch, whoever merged it.
    await recordPlanLandingOnEpicClose(payload, correlatedLogger);
    // A `merge` epic PR handed to auto-merge records its finalization once it merges or closes.
    await settleEpicMergeHandoffOnClose(payload, correlatedLogger);
    await handleEpicPRLabelCleanup(payload, correlationId, correlatedLogger);
}
