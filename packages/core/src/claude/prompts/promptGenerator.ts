import { inspectAcceptanceCriteria, formatAcceptanceCriteriaList, REPOSITORY_RELATIVE_SUMMARY_PATHS } from '@propr/shared';
import { buildVisualPreviewPrompt } from '../../services/visualPreviewService.js';
import type { VisualPreviewSettings } from '../../config/configManager.js';

export interface IssueLabel {
    name: string;
}

export interface IssueUser {
    login: string;
}

export interface IssueComment {
    user?: IssueUser;
    created_at?: string;
    body?: string;
    body_html?: string;  // HTML with signed image URLs (requires accept: application/vnd.github.full+json)
}

export interface IssueDetails {
    title?: string;
    body?: string;
    body_html?: string;  // HTML with signed image URLs (requires accept: application/vnd.github.full+json)
    labels?: IssueLabel[];
    user?: IssueUser;
    created_at?: string;
    comments?: IssueComment[];
}

export interface IssueRef {
    number: number;
    repoOwner: string;
    repoName: string;
}

export interface ConversationLogEntry {
    event_type?: string;
    content?: string;
    tool_name?: string;
    is_error?: boolean;
}

export interface GenerateClaudePromptOptions {
    issueRef: IssueRef;
    branchName?: string | null;
    modelName?: string | null;
    issueDetails?: IssueDetails | null;
    baseBranch?: string | null;
    visualPreviewSettings?: VisualPreviewSettings;
}

function buildIssueDetailsSection(issueRef: IssueRef, issueDetails: IssueDetails): string {
    let section = `

**ISSUE DETAILS (Pre-fetched for reliability):**

**Title:** ${issueDetails.title || 'N/A'}

**Description:**
${issueDetails.body || 'No description provided'}

**Labels:** ${issueDetails.labels?.map(l => l.name).join(', ') || 'None'}

**Created by:** @${issueDetails.user?.login || 'unknown'}
**Created at:** ${issueDetails.created_at || 'unknown'}`;

    section += buildCommentsSection(issueDetails.comments);
    section += `\n\n**Note:** The above issue details have been automatically injected. You can still use \`gh issue view ${issueRef.number}\` if you need to fetch any additional information or verify the details.`;

    return section;
}

function buildCommentsSection(comments: IssueComment[] | undefined): string {
    if (comments && comments.length > 0) {
        let section = `\n\n**Comments (${comments.length} total):**\n`;
        comments.forEach((comment, index) => {
            section += `\n---\n**Comment ${index + 1}** by @${comment.user?.login || 'unknown'} (${comment.created_at || 'unknown'}):\n${comment.body || 'Empty comment'}\n`;
        });
        return section;
    }
    return `\n\n**Comments:** No comments on this issue yet.`;
}

/**
 * The issue's acceptance criteria with stable ids, and the per-criterion
 * statement the agent ends with; empty when the body has no criteria.
 */
export function buildAcceptanceCriteriaPromptSection(body: string | null | undefined): string {
    const { criteria, incomplete } = inspectAcceptanceCriteria(body);
    if (incomplete) {
        return '\n\n**ACCEPTANCE CRITERIA (checklist not fully parsed):**\nCheck the full issue for acceptance criteria. An unavailable checklist is not evidence that the issue has no criteria. Do not claim completion for any requirement you could not verify.';
    }
    if (!criteria.length) return '';
    return `

**ACCEPTANCE CRITERIA (account for each one):**
${formatAcceptanceCriteriaList(criteria)}

End your final summary with an \`Acceptance criteria\` list that has exactly one line per criterion above, each in the form \`- <id>: <status> — <evidence>\`. The status is \`met\`, \`not met\` or \`not applicable\`. For \`met\`, the evidence names the file or test that demonstrates it; otherwise it says what is missing or why the criterion does not apply. For example: \`- AC1: met — src/feature.ts, test/feature.test.ts\`. Do not report a criterion as met unless the change demonstrates it.`;
}

export function generateClaudePrompt(options: GenerateClaudePromptOptions): string {
    const { issueRef, branchName = null, modelName = null, issueDetails = null, baseBranch = null, visualPreviewSettings } = options;

    const branchInfo = branchName ? `\n- **BRANCH**: You are working on branch \`${branchName}\`.` : '';
    const baseBranchInfo = baseBranch ? `\n- **BASE BRANCH**: \`${baseBranch}\` (PRs must target this branch, not main)` : '';
    const modelInfo = modelName ? `\n- **MODEL**: This task is being processed by the \`${modelName}\` model.` : '';
    const issueDetailsSection = issueDetails ? buildIssueDetailsSection(issueRef, issueDetails) : '';
    const acceptanceCriteriaSection = issueDetails ? buildAcceptanceCriteriaPromptSection(issueDetails.body) : '';
    const visualPreviewInstructions = visualPreviewSettings ? buildVisualPreviewPrompt(visualPreviewSettings) : '';

    return `Please analyze and implement a solution for GitHub issue #${issueRef.number}.

**REPOSITORY INFORMATION:**
- Repository Owner: ${issueRef.repoOwner}
- Repository Name: ${issueRef.repoName}
- Full Repository: ${issueRef.repoOwner}/${issueRef.repoName}${branchInfo}${baseBranchInfo}${modelInfo}${issueDetailsSection}${acceptanceCriteriaSection}

**YOUR FOCUS: IMPLEMENTATION ONLY**

The git workflow (branching, committing, pushing, PR creation) is handled automatically by the system. Your job is to focus solely on implementing the solution.

Follow these steps systematically:
1. ${issueDetails ? 'Review the pre-fetched issue details above' : `Use \`gh issue view ${issueRef.number}\` to get the issue details`}
2. ${issueDetails ? '(Optional)' : ''} Use \`gh issue view ${issueRef.number} --comments\` to ${issueDetails ? 'fetch any additional comments or verify the information' : 'read all issue comments for additional context'}
3. **Pay attention to any images, screenshots, or attachments** in the issue description and comments - these often contain crucial visual information like UI mockups, error screenshots, or design specifications
4. Understand the complete problem described in the issue, comments, and any visual materials
5. Search the codebase to understand the current implementation
6. Implement the necessary changes to solve the issue
7. Test your implementation (if applicable and possible)
8. Ensure code follows existing patterns and conventions
${visualPreviewInstructions}

**IMPORTANT NOTES:**
- **DO NOT** worry about git operations (add, commit, push, PR creation)
- **DO NOT** use git commands or GitHub CLI for workflow operations
- **DO NOT** report that changes are uncommitted or that you did not create a commit; ProPR creates and reports the commit after you finish
- **FOCUS ONLY** on implementing the solution to the problem
- You are working in a git worktree environment with the codebase ready
- Make your changes directly to the files that need modification
- The system will automatically handle committing, pushing, and creating a PR
- Include a brief summary of what you implemented when you're done
- ${REPOSITORY_RELATIVE_SUMMARY_PATHS}

**SUCCESS CRITERIA:**
Your task is complete when you have implemented a working solution to the issue. The git workflow and PR creation will be handled automatically by the system after your implementation.`;
}

export function generateTaskImportPrompt(
    taskDescription: string,
    repoOwner: string,
    repoName: string,
    worktreePath: string
): string {
    return `You are an expert software analyst. Your task is to convert code change requests into detailed GitHub issue specifications for the **${repoOwner}/${repoName}** repo, so a junior developer can implement them. If the issue specification with comments is already defined, publish it directly to Github without modifications, otherwise carefully analyze the request first and then publish the issues.

You are working in a git worktree at '${worktreePath}' which contains the full source code for analysis and planning.

You MUST publish issues and their respective comments using gh commands:

1. **Create an Issue:** The issue body must contain:
   * A detailed task description and context.
   * Clear, step-by-step implementation instructions.
2. **Add a Comment:** After creating the issue and capturing its ID/number, add a separate comment to that issue containing the suggested implementation code (use diffs where possible).
3. **Multi-Issue Tasks:** If the work is significant, break it into multiple issues. When doing so, the issue description must reference the previous issue ID and describe the epic's overall goal and current stage. Prefer a single issue when possible.

**YOUR FOCUS: ANALYSIS AND 'gh' COMMANDS ONLY**
- You have read-only access to the codebase for planning.
- DO NOT implement any code changes.
- DO NOT use git commands (add, commit, push).
- Your *only* output should be the bash script using 'gh' commands to create the issues.

Here is the user's request:
---
${taskDescription}
---`;
}
