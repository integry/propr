/**
 * Binding scope exclusions (issue #4109): an issue's "Out of scope" /
 * "Non-goals" sections and a plan brief's "Constraints" / "Out of scope" /
 * "Non-goals" sections limit what a review counts as a merge blocker, reach
 * fix runs as constraints, and leave a prompt without them byte-identical.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildEpicReviewContext, closeConnection } from '@propr/core';
import { extractIssueScopeExclusions, extractPlanScopeConstraints, SCOPE_EXCLUSION_EXCEPTIONS } from '@propr/shared';
import { NO_EXCLUSION_CASES } from './fixtures/reviewPromptNoExclusionsOptions.js';

const { buildReviewPrompt, buildReviewPromptWithinBudget } = await import('../src/jobs/reviewPromptBuilder.js');
const { epicScopeExclusionSources, formatScopeExclusionsForFix, githubIssueBodyReader, resolveScopeExclusions } = await import('../src/jobs/reviewScopeExclusions.js');
const { buildPrompt } = await import('../src/jobs/prCommentJobUtils.js');

test.after(async () => {
    await closeConnection();
});

const ISSUE_WITH_EXCLUSIONS = [
    '## Problem', '', 'Uploads fail.', '',
    '## Out of scope', '',
    '- Races between concurrent processes and crashes at one exact point.',
    '- Do not add locks, leases or recovery paths.', '',
    '### Note under the section', 'Still excluded.', '',
    '```markdown', '# Not a heading inside a fence', '```', '',
    '## Acceptance criteria', '', '1. Retries happen.',
].join('\n');

const ISSUE_WITHOUT_EXCLUSIONS = '## Problem\n\nUploads fail.\n\n## Acceptance criteria\n\n1. Retries happen.\n';

const BRIEF = [
    '# Billing rework', '', 'Rewrite the billing pipeline so invoices are generated nightly.', '',
    '## Constraints', '', '- SQLite only.', '',
    '## Rollout', '', 'Ship behind a flag. SECRET-ROLLOUT-DETAIL', '',
    '## Non-goals:', '', '- Multi-currency support.',
].join('\n');

const BRIEF_WITHOUT_SECTIONS = '# Billing rework\n\nRewrite the billing pipeline. Constraints are discussed later.\n';

const noBriefs = async () => [];

function reviewOptions(overrides: Record<string, unknown> = {}) {
    return {
        pullRequestNumber: 42, combinedCommentBody: '/review', commentHistory: '', originalTaskSpec: 'Objective text',
        repoOwner: 'integry', repoName: 'propr', prDiff: 'diff --git a/x b/x', ...overrides,
    };
}

describe('extraction by heading', () => {
    test('an issue\'s "Out of scope" section runs to the next heading of its level, ignoring fenced headings', () => {
        const [section, ...rest] = extractIssueScopeExclusions(ISSUE_WITH_EXCLUSIONS);
        assert.equal(rest.length, 0);
        assert.equal(section.heading, 'Out of scope');
        assert.match(section.text, /^- Races between concurrent processes/);
        assert.match(section.text, /### Note under the section\nStill excluded\./);
        assert.match(section.text, /# Not a heading inside a fence/);
        assert.doesNotMatch(section.text, /Acceptance criteria|Retries happen/);
    });

    test('any heading level, case-insensitively, with emphasis, a colon or a hyphen; "Non-goals" too', () => {
        for (const heading of ['# OUT OF SCOPE', '#### Out-of-scope:', '## **Out of Scope**', '### Non-goals', '## Non goals']) {
            const sections = extractIssueScopeExclusions(`${heading}\n\n- excluded\n`);
            assert.equal(sections.length, 1, heading);
            assert.equal(sections[0].text, '- excluded');
        }
        assert.deepEqual(extractIssueScopeExclusions('## Out of scope for now\n\n- not matched\n'), []);
        assert.deepEqual(extractIssueScopeExclusions('Out of scope: races.\n'), []);
        assert.deepEqual(extractIssueScopeExclusions(ISSUE_WITHOUT_EXCLUSIONS), []);
        assert.deepEqual(extractIssueScopeExclusions('## Out of scope\n\n## Next\n'), [], 'an empty section adds nothing');
    });

    test('a plan brief contributes only its Constraints, Out of scope and Non-goals sections', () => {
        const sections = extractPlanScopeConstraints(BRIEF);
        assert.deepEqual(sections.map(section => [section.heading, section.text]), [['Constraints', '- SQLite only.'], ['Non-goals:', '- Multi-currency support.']]);
        assert.deepEqual(extractPlanScopeConstraints(BRIEF_WITHOUT_SECTIONS), []);
        assert.deepEqual(extractIssueScopeExclusions('## Constraints\n\n- not an issue exclusion\n'), []);
    });
});

describe('review prompt (AC1, AC2, AC9)', () => {
    test('an issue\'s "Out of scope" section is presented as binding exclusions with the rule and its exceptions', async () => {
        const scopeExclusions = await resolveScopeExclusions({
            repository: 'integry/propr', linkedIssues: [{ number: 7, body: ISSUE_WITH_EXCLUSIONS }], loadPlanBriefs: noBriefs,
        });
        assert.ok(scopeExclusions);
        const prompt = buildReviewPrompt(reviewOptions({ originalTaskSpec: `**Issue #7:** Uploads\n${ISSUE_WITH_EXCLUSIONS}`, scopeExclusions }));
        assert.match(prompt, /\*\*BINDING SCOPE EXCLUSIONS \(the issue's "Out of scope" \/ "Non-goals" sections and the plan's constraints\):\*\*/);
        assert.match(prompt, /---\n\*\*Out of scope\*\* \(issue #7\)\n- Races between concurrent processes and crashes at one exact point\.\n- Do not add locks, leases or recovery paths\./);
        assert.match(prompt, /A finding that falls under an exclusion is not a merge blocker: report it as an S# suggestion whose title or description names the exclusion it falls under \(its heading and origin\), and do not lower the score for it\./);
        assert.ok(prompt.includes(SCOPE_EXCLUSION_EXCEPTIONS));
        assert.match(prompt, /An exclusion never covers: a failure of an acceptance criterion; a security or authorization defect; data loss or corruption on the normal, single-process path; a regression in behaviour that existed before this pull request\. Such findings stay F# blockers/);
        assert.match(prompt, /For everything the exclusions do not cover, the original objective stays a scope anchor, not an exhaustive list of correctness invariants\./);
        // The full issue text stays in the objective, framed as before.
        assert.match(prompt, /\*\*ORIGINAL PR OBJECTIVE \(scope anchor, not an exhaustive list of correctness invariants\):\*\*\n\*\*Issue #7:\*\* Uploads\n## Problem/);
    });

    test('review prompts without exclusions match the frozen byte-level expectations', async () => {
        const expected = JSON.parse(readFileSync(new URL('./fixtures/reviewPromptNoExclusions.json', import.meta.url), 'utf8')) as Record<string, string>;
        const scopeExclusions = await resolveScopeExclusions({
            repository: 'integry/propr', linkedIssues: [{ number: 7, body: ISSUE_WITHOUT_EXCLUSIONS }], loadPlanBriefs: async () => [{ draftId: 'd1', name: 'Billing', brief: BRIEF_WITHOUT_SECTIONS }],
        });
        assert.equal(scopeExclusions, undefined);
        assert.deepEqual(Object.keys(expected).sort(), Object.keys(NO_EXCLUSION_CASES).sort());
        for (const [name, options] of Object.entries(NO_EXCLUSION_CASES)) {
            assert.equal(buildReviewPrompt({ ...options, ...(scopeExclusions !== undefined && { scopeExclusions }) } as never), expected[name], name);
        }
    });

    test('a /scope decision is listed after the exclusions and overrides a conflicting one', () => {
        const prompt = buildReviewPrompt(reviewOptions({
            scopeExclusions: '---\n**Out of scope** (issue #7)\n- Races between concurrent processes.\n---\n',
            authorizedFollowups: '---\n**Scope decision** (comment 9, 2026-12-08T00:00:00Z, requested by @owner)\nRaces in the uploader are in scope again.\n---\n',
        }));
        const exclusion = prompt.indexOf('- Races between concurrent processes.');
        const decision = prompt.indexOf('Races in the uploader are in scope again.');
        assert.ok(exclusion > 0 && decision > exclusion, 'the newer decision follows the exclusion it overrides');
        assert.ok(prompt.indexOf('**ORIGINAL PR OBJECTIVE') < prompt.indexOf('**BINDING SCOPE EXCLUSIONS'));
        assert.match(prompt, /A `\/scope` decision or authorized follow-up request in the section that follows is newer than the issue and the plan: where it conflicts with an exclusion, it overrides the exclusion\./);
    });

    test('the budget keeps the rules when it has to drop the exclusions, and trims them after the objective', () => {
        const scopeExclusions = `---\n**Out of scope** (issue #7)\n${'- excluded area\n'.repeat(400)}---\n`;
        const result = buildReviewPromptWithinBudget(reviewOptions({ scopeExclusions, originalTaskSpec: 'objective '.repeat(2000) }), 12_000);
        const labels = result.trimmedSections.map(trim => trim.section);
        assert.ok(labels.includes('original PR objective'));
        if (labels.includes('binding scope exclusions')) assert.ok(labels.indexOf('original PR objective') < labels.indexOf('binding scope exclusions'));
        assert.match(result.prompt, /\*\*BINDING SCOPE EXCLUSIONS/);
        assert.match(result.prompt, /A finding that falls under an exclusion is not a merge blocker/);
    });
});

describe('plan constraints (AC3)', () => {
    test('a plan issue\'s review carries the brief\'s sections and no other part of the brief, besides the issue\'s own', async () => {
        const requested: number[][] = [];
        const scopeExclusions = await resolveScopeExclusions({
            repository: 'integry/propr', linkedIssues: [{ number: 7, body: ISSUE_WITH_EXCLUSIONS }],
            loadPlanBriefs: async (_repository, issueNumbers) => {
                requested.push([...issueNumbers]);
                return [{ draftId: 'd1', name: 'Billing', brief: BRIEF }];
            },
        });
        assert.deepEqual(requested, [[7]]);
        const prompt = buildReviewPrompt(reviewOptions({ scopeExclusions }));
        assert.match(prompt, /\*\*Out of scope\*\* \(issue #7\)/);
        assert.match(prompt, /---\n\*\*Constraints\*\* \(plan "Billing" brief\)\n- SQLite only\.\n---/);
        assert.match(prompt, /---\n\*\*Non-goals:\*\* \(plan "Billing" brief\)\n- Multi-currency support\.\n---/);
        assert.doesNotMatch(prompt, /SECRET-ROLLOUT-DETAIL|nightly|Billing rework/);
    });

    test('a brief without such a section adds nothing', async () => {
        const withIssue = await resolveScopeExclusions({
            repository: 'integry/propr', linkedIssues: [{ number: 7, body: ISSUE_WITH_EXCLUSIONS }],
            loadPlanBriefs: async () => [{ draftId: 'd1', name: 'Billing', brief: BRIEF_WITHOUT_SECTIONS }],
        });
        const issueOnly = await resolveScopeExclusions({ repository: 'integry/propr', linkedIssues: [{ number: 7, body: ISSUE_WITH_EXCLUSIONS }], loadPlanBriefs: noBriefs });
        assert.equal(withIssue, issueOnly);
        assert.doesNotMatch(withIssue!, /plan/);
    });
});

describe('epic pull requests (AC4)', () => {
    test('the epic review carries the plan brief\'s sections and the exclusions of every plan issue', async () => {
        const context = buildEpicReviewContext({
            repository: 'integry/propr',
            pullRequest: { number: 900, headBranch: '100-epic-abc', headSha: 'head' },
            draft: {
                draft_id: 'draft-1', name: 'Billing', initial_prompt: BRIEF,
                plan_json: [
                    { id: 'a', title: 'Resolver', body: '## Requirements\n\nResolve.\n\n## Out of scope\n\n- Crash recovery.\n', issue_number: 100 },
                    { id: 'b', title: 'Prompt', body: '## Requirements\n\nRender.\n\n## Non-goals\n\n- Localisation.\n', issue_number: 101 },
                    { id: 'c', title: 'Docs', body: 'Document it.', issue_number: 102 },
                ],
            },
            planIssues: [
                { issue_number: 100, pr_number: 200, status: 'merged', plan_item_id: 'a' },
                { issue_number: 101, pr_number: 201, status: 'merged', plan_item_id: 'b' },
                { issue_number: 102, pr_number: null, status: 'pending', plan_item_id: 'c' },
            ],
            queue: null, latestReviews: new Map(), previousReviewHeadSha: null,
        });
        assert.equal(context.plan.brief, BRIEF);
        const scopeExclusions = await resolveScopeExclusions({
            repository: 'integry/propr', epic: epicScopeExclusionSources(context),
            // The epic PR links its first plan issue; it is not listed twice. Another linked issue is added.
            linkedIssues: [{ number: 100, body: '## Out of scope\n\n- Crash recovery.\n' }, { number: 55, body: '## Out of scope\n\n- Theming.\n' }],
            loadPlanBriefs: async () => { throw new Error('an epic review reads its plan from the epic context'); },
        });
        const prompt = buildReviewPrompt(reviewOptions({ epicPlan: 'Plan: Billing', scopeExclusions }));
        assert.match(prompt, /\*\*Constraints\*\* \(plan "Billing" brief\)\n- SQLite only\./);
        assert.match(prompt, /\*\*Non-goals:\*\* \(plan "Billing" brief\)\n- Multi-currency support\./);
        assert.match(prompt, /\*\*Out of scope\*\* \(plan issue #100\)\n- Crash recovery\./);
        assert.match(prompt, /\*\*Non-goals\*\* \(plan issue #101\)\n- Localisation\./);
        assert.match(prompt, /\*\*Out of scope\*\* \(issue #55\)\n- Theming\./);
        assert.equal(prompt.match(/Crash recovery/g)?.length, 1);
        assert.doesNotMatch(prompt, /SECRET-ROLLOUT-DETAIL/);
    });
});

describe('epic exclusions read the plan issues\' current bodies (AC4)', () => {
    const context = {
        plan: { draftId: 'd1', name: 'Billing', brief: BRIEF },
        issues: [
            { issueNumber: 100, body: '## Out of scope\n\n- SNAPSHOT-100 crash recovery.\n' },
            { issueNumber: 101, body: '## Requirements\n\nRender.\n' },
            { issueNumber: 102, body: '## Out of scope\n\n- SNAPSHOT-102 theming.\n' },
        ],
    } as never;

    test('a published issue edited after the plan was written applies its current section, not the plan snapshot', async () => {
        const reads: number[] = [];
        const current: Record<number, string | null> = {
            100: '## Out of scope\n\n- CURRENT-100 races between workers.\n',
            101: '## Requirements\n\nRender.\n\n## Non-goals\n\n- CURRENT-101 localisation.\n',
            102: null,
        };
        const scopeExclusions = await resolveScopeExclusions({
            repository: 'integry/propr', epic: epicScopeExclusionSources(context), linkedIssues: [],
            readIssueBody: async number => { reads.push(number); return { body: current[number] }; },
        });
        assert.deepEqual(reads.sort(), [100, 101, 102]);
        assert.match(scopeExclusions!, /\*\*Out of scope\*\* \(plan issue #100\)\n- CURRENT-100 races between workers\./);
        assert.match(scopeExclusions!, /\*\*Non-goals\*\* \(plan issue #101\)\n- CURRENT-101 localisation\./);
        // The section removed from issue #102 (its body is now empty) no longer applies.
        assert.doesNotMatch(scopeExclusions!, /SNAPSHOT/);
        assert.match(scopeExclusions!, /\*\*Constraints\*\* \(plan "Billing" brief\)\n- SQLite only\./);
    });

    test('a linked plan issue\'s body fetched for this prompt is used without reading it again', async () => {
        const reads: number[] = [];
        const scopeExclusions = await resolveScopeExclusions({
            repository: 'integry/propr', epic: epicScopeExclusionSources(context),
            linkedIssues: [{ number: 100, body: '## Out of scope\n\n- LINKED-100 retries.\n' }],
            readIssueBody: async number => { reads.push(number); return { body: '' }; },
        });
        assert.deepEqual(reads.sort(), [101, 102]);
        assert.match(scopeExclusions!, /\*\*Out of scope\*\* \(plan issue #100\)\n- LINKED-100 retries\./);
        assert.equal(scopeExclusions!.match(/LINKED-100/g)?.length, 1);
        assert.doesNotMatch(scopeExclusions!, /SNAPSHOT/);
    });

    test('over GitHub, a failed read falls back to the plan item body and is logged', async () => {
        const warnings: string[] = [];
        const github = {
            request: async (_route: string, params: { owner: string; repo: string; issue_number: number }) => {
                assert.deepEqual([params.owner, params.repo], ['integry', 'propr']);
                if (params.issue_number === 102) throw new Error('Not Found');
                return { data: { body: params.issue_number === 100 ? '## Out of scope\n\n- GITHUB-100 leases.\n' : null } };
            },
        };
        const readIssueBody = githubIssueBodyReader(github, { repoOwner: 'integry', repoName: 'propr', pullRequestNumber: 300 }, { warn: (_o: unknown, message: string) => { warnings.push(message); } } as never);
        const scopeExclusions = await resolveScopeExclusions({ repository: 'integry/propr', epic: epicScopeExclusionSources(context), linkedIssues: [], readIssueBody });
        assert.match(scopeExclusions!, /\(plan issue #100\)\n- GITHUB-100 leases\./);
        assert.doesNotMatch(scopeExclusions!, /SNAPSHOT-100/);
        assert.match(scopeExclusions!, /\(plan issue #102\)\n- SNAPSHOT-102 theming\./);
        assert.equal(warnings.length, 1);
    });
});

describe('fix runs (AC5)', () => {
    test('a fix prompt for a plan issue\'s PR carries the same exclusions as constraints, before the scope decisions', async () => {
        const scopeExclusions = await resolveScopeExclusions({
            repository: 'integry/propr', linkedIssues: [{ number: 7, body: ISSUE_WITH_EXCLUSIONS }],
            loadPlanBriefs: async () => [{ draftId: 'd1', name: 'Billing', brief: BRIEF }],
        });
        const base = {
            pullRequestNumber: 42, combinedCommentBody: '/fix', commentHistory: '', originalTaskSpec: 'Objective',
            worktreeInfo: { worktreePath: '/w', branchName: 'b' } as never, repoOwner: 'integry', repoName: 'propr', commentCount: 1,
            scopeDecisionsSection: '**Recorded Scope Decisions:**\n- Scope decision, comment 9\n',
        };
        const prompt = buildPrompt({ ...base, scopeExclusionsSection: formatScopeExclusionsForFix(scopeExclusions) });
        assert.match(prompt, /\*\*Scope Exclusions and Plan Constraints:\*\*/);
        assert.match(prompt, /They are constraints to respect, not work to implement: do not build, extend or add recovery code for anything they exclude/);
        assert.ok(prompt.includes(scopeExclusions!));
        assert.match(prompt, /\*\*Constraints\*\* \(plan "Billing" brief\)\n- SQLite only\./);
        assert.ok(prompt.indexOf('**Scope Exclusions and Plan Constraints:**') < prompt.indexOf('**Recorded Scope Decisions:**'));
        assert.equal(buildPrompt({ ...base, scopeExclusionsSection: formatScopeExclusionsForFix(undefined) }), buildPrompt(base));
    });
});
