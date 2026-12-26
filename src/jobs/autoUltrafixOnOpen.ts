import { extractLlmFromLabels, getConfigStrict, getAuthenticatedOctokit, isAutoUltrafixOnOpenEnabledForRepository, isEpicBranch, hasValidTriggerLabel,
    loadPrReviewModel, loadUltrafixReviewPanelSize, loadUltrafixMaxCycles, loadUltrafixPauseSeconds, loadUltrafixRatingGoal, loadUltrafixValidation,
    withUltrafixLabelTransition } from '@propr/core';
import { clearUltrafixStateIfCurrent, invalidateUltrafixAutomaticWork, loadState, startLoop } from './ultrafixOrchestrationService.js';
import { enqueueNextStep } from './ultrafixLoopContinuationHelpers.js';
import type { UltrafixContinuationParams } from './ultrafixLoopContinuation.js';

import { publishReviewStatus } from './proprReviewStatus.js';
import { AUTO_OPEN_MARKER_TTL_SECONDS, autoOpenMarker } from './ultrafixAutomaticWorkEpoch.js';

type StartParams = Pick<UltrafixContinuationParams, 'owner' | 'repo' | 'pullRequestNumber' | 'redisClient' | 'correlatedLogger' | 'correlationId'>;

export async function autoUltrafixOnOpen(params: StartParams, createdByPropr = false): Promise<void> {
    const { owner, repo, pullRequestNumber: pr, redisClient } = params;
    if (!await isAutoUltrafixOnOpenEnabledForRepository(owner, repo)) return;
    await withUltrafixLabelTransition(redisClient, { owner, repo, pr }, async () => {
        const octokit = await getAuthenticatedOctokit();
        const { data } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: pr });
        if (data.state !== 'open' || data.draft || isEpicBranch(data.head.ref)
            || data.labels.some(label => ['no-auto-ultrafix', 'ultrafix'].includes(label.name.toLowerCase()))) return;
        if (!createdByPropr && !await hasValidTriggerLabel(data.labels)) return;
        const marker = autoOpenMarker(owner, repo, pr);
        if (await redisClient.get(marker) === data.head.sha) return;
        const previous = await loadState(redisClient, owner, repo, pr);
        if (previous?.active || (previous?.completionStatus && (!previous.lastActionHead || previous.lastActionHead === data.head.sha))) return;
        const [goal, maxCycles, pauseSeconds, reviewModel, validation, reviewPanelSize] = await Promise.all([
            loadUltrafixRatingGoal(), loadUltrafixMaxCycles(), loadUltrafixPauseSeconds(), loadPrReviewModel(), loadUltrafixValidation(), loadUltrafixReviewPanelSize(),
        ]);
        let roles: Pick<NonNullable<UltrafixContinuationParams['ultrafixMeta']>, 'reviewModel' | 'fixModel' | 'pins' | 'independent'> = { reviewModel };
        if (await getConfigStrict('ultrafix_independent', false)) {
            const { resolveLoopPins } = await import('./ultrafixPins.js');
            const prModel = extractLlmFromLabels(data.labels, process.env.MODEL_LABEL_PATTERN ?? '^llm-(.+)$', pr, params.correlatedLogger);
            const pins = await resolveLoopPins(reviewModel || prModel || 'default', prModel, params.correlatedLogger);
            roles = { independent: true, pins, reviewModel: pins.reviewer.agentAlias + ':' + pins.reviewer.model,
                fixModel: pins.fixer.agentAlias + ':' + pins.fixer.model };
        }
        const workEpoch = await invalidateUltrafixAutomaticWork(redisClient, owner, repo, pr);
        const settings = { goal, maxCycles, pauseSeconds, ...roles, validation, reviewPanelSize, workEpoch };
        await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/labels', { owner, repo, issue_number: pr, labels: ['ultrafix'] });
        try {
            await startLoop(redisClient, { owner, repo, pr, ...settings }, false);
            await enqueueNextStep({ ...params, completedAction: 'review', ultrafixMeta: { mode: 'ultrafix', instructions: '', ...settings } }, 'review', 0, 1);
        } catch (error) {
            if (await clearUltrafixStateIfCurrent(redisClient, { owner, repo, pr }, workEpoch)) {
                const summary = 'Automatic Ultrafix failed to start. Comment `/ultrafix` to retry.';
                await Promise.allSettled([
                    publishReviewStatus({ owner, repo, headSha: data.head.sha, state: 'failure', title: 'Automatic Ultrafix failed to start', summary }),
                    octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner, repo, issue_number: pr, body: summary }),
                ]);
                await octokit.request('DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}', { owner, repo, issue_number: pr, name: 'ultrafix' });
            }
            throw error;
        }
        await redisClient.set(marker, data.head.sha, 'EX', AUTO_OPEN_MARKER_TTL_SECONDS);
    });
}
