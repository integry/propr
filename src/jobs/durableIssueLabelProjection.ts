import { detectVerifiedBotUsername, getAuthenticatedOctokit, logger, readTriggerApplicationEvidence, safeAddLabel, safeRemoveLabel, type IssueJobData } from '@propr/core';

/** Apply only from a fenced parent; replay expresses the same desired label
 * state, and a delayed loser never reaches GitHub. */
export async function publishOwnedLabels(
    data: IssueJobData,
    recordAppTrigger: (key: string) => Promise<void>,
): Promise<boolean> {
    if (!data.durableLabels) return true;
    const trigger = data.triggeringLabel;
    const projectsTrigger = trigger && data.durableLabels.add.includes(trigger);
    const [octokit, bot] = await Promise.all([
        getAuthenticatedOctokit(), projectsTrigger ? detectVerifiedBotUsername() : null,
    ]);
    const context = {
        octokit,
        owner: data.repoOwner,
        repo: data.repoName,
        issueNumber: data.number,
        logger: logger.withCorrelation(data.correlationId ?? 'durable-dispatch'),
    };
    for (const label of data.durableLabels.remove ?? []) {
        if (!await safeRemoveLabel(context, label)) throw new Error(`Could not clear ${label} for accepted issue dispatch`);
    }
    for (const label of data.durableLabels.add) {
        if (!await safeAddLabel(context, label)) throw new Error(`Could not apply ${label} for accepted issue dispatch`);
    }
    if (!projectsTrigger || !bot) return true;
    const evidence = await readTriggerApplicationEvidence({ ...context, targetLabels: [trigger], staleMarkers: [] });
    if (!evidence.activeApplicationId || !evidence.actor) return false;
    // A real user might have already applied the label. Never consume a
    // newly ordered human request as though it came from this app projection.
    if (evidence.actor.login.toLowerCase() === bot.toLowerCase()) {
        await recordAppTrigger(`github-label:${evidence.activeApplicationId}`);
    }
    return true;
}
