export const NO_EXCLUSION_CASES: Record<string, Record<string, unknown>> = {
    plain: {
        pullRequestNumber: 42, combinedCommentBody: '/review', commentHistory: 'some history\n',
        originalTaskSpec: '---\n**Issue #7:** Add retries\n**Body:**\n## Requirements\n\n- Retry failed uploads.\n---\n',
        repoOwner: 'integry', repoName: 'propr', prDiff: 'diff --git a/x b/x',
    },
    withDeclinesAndScope: {
        pullRequestNumber: 42, combinedCommentBody: '/review', commentHistory: '',
        originalTaskSpec: 'Objective text',
        authorizedFollowups: '---\n**Scope decision** (comment 9, 2026-12-01T00:00:00Z, requested by @owner)\nF3 is not required.\n---\n',
        acceptanceCriteria: [{ id: 'AC1', text: 'Retries happen' }],
        declinedFindings: '- **F3** — declined as `immaterial` (review comment 5; fix summary comment 6)\n  - Fix agent\'s explanation: rare',
        addressedFindings: '- F1: fixed in abc',
        repoOwner: 'integry', repoName: 'propr', prDiff: 'diff --git a/x b/x',
        diffStats: { filesChanged: 1, additions: 2, deletions: 1 },
    },
    epic: {
        pullRequestNumber: 50, combinedCommentBody: '/review', commentHistory: '', originalTaskSpec: '**Epic plan:** P',
        epicPlan: 'Plan: P\n1 of 1 plan issues merged into the epic branch.', epicScope: 'rules', epicScopeIssues: 'issues',
        repoOwner: 'integry', repoName: 'propr', prDiff: 'diff --git a/x b/x',
    },
};
