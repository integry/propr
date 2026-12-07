/**
 * `record_scope_decision` and `validate_review_findings`: the MCP tools for the
 * `/scope` and `/validate` pull request commands. Like `fix_review_findings`,
 * each posts the same command a hand-typed comment does and returns a durable
 * receipt; the existing comment intake does the rest, so there is no second
 * recording or execution path.
 */
import { z } from 'zod';
import { MAX_REVIEW_FEEDBACK_SELECTION, canonicalizeReviewFeedbackSelection } from '@propr/shared';
import { McpError } from './config.js';
import { beforeSideEffects } from './errorEnvelope.js';
import { assertPullRequestHead, assertPullRequestOpen } from './pullRequestPreconditions.js';
import { FIX_REVIEW_MAX_AGE_MS, projectDiscussionComment } from './reviewDiscussion.js';
import { readConversation, scopeCommandText, type ConversationComment } from './pullRequestCommandOutcomes.js';
import type { Args, McpTool, ToolDeps } from './tools.js';
import type { PullRequestTriageContext } from './toolsPullRequestTriage.js';

type Principal = Parameters<McpTool['run']>[0]['principal'];
type PullReader = PullRequestTriageContext['pull'];

/** Slash commands must go through the dedicated tools so scope and head preconditions are checked. */
const SLASH_COMMAND = /^\s*\/(merge|review|fix|validate|ultrafix|scope|deploy|use|switch)\b/im;

/** The tool that posts each slash command, named in the USE_EXPLICIT_TOOL refusal. */
const COMMAND_TOOLS: Record<string, string> = {
  merge: 'resolve_merge_conflicts', review: 'review_pull_request', fix: 'fix_review_findings', validate: 'validate_review_findings',
  ultrafix: 'start_ultrafix', scope: 'record_scope_decision', use: 'set_pull_request_model', switch: 'set_pull_request_model',
};

/** The USE_EXPLICIT_TOOL refusal for a message that contains a slash command, naming the tool to use instead; null for prose. */
export function explicitToolError(message: string): McpError | null {
  const command = SLASH_COMMAND.exec(message)?.[1]?.toLowerCase();
  if (!command) return null;
  const tool = COMMAND_TOOLS[command];
  return new McpError('USE_EXPLICIT_TOOL', tool
    ? `This message starts a /${command} command. Use ${tool} instead, so its scope and head preconditions can be checked.`
    : `This message starts a /${command} command, which has no MCP tool. Post it on GitHub directly.`, 400, { stage: 'validation', details: { command, tool: tool ?? null } });
}

/** Longest decision accepted: a GitHub comment holds 65536 characters, and the command line needs a few. */
const MAX_SCOPE_DECISION_LENGTH = 60000;

/** `/scope` with the decision on the lines below it, so the decision reaches the intake verbatim (the command line collapses whitespace). */
export function scopeCommandBody(decision: string): string {
  return `/scope\n${decision}`;
}

/**
 * The validation command and what it selects. Suggestions are never validated:
 * named alongside findings they are left out, exactly as the worker leaves them
 * out of a hand-typed `/validate`.
 */
interface ValidateSelection { findingIds: string[]; ignoredSuggestionIds: string[] }

type UnavailableReason = 'not_in_review' | 'consumed' | 'expired';
interface OfferedRecord { id: string; consumed: boolean; selectable: boolean }

/**
 * Check named identifiers against the ProPR reviews on the pull request, the
 * way `fix_review_findings` checks them against one review: each one that
 * cannot be located is reported with its reason, and nothing is posted.
 * A finding is open when a recent review offers it and no earlier run consumed
 * or declined it, which is what the worker's `/validate` selects from.
 */
async function resolveValidateSelection(deps: ToolDeps, principal: Principal, args: Args, head: string): Promise<ValidateSelection> {
  const canonical = canonicalizeReviewFeedbackSelection({ findingIds: args.findings.filter((id: string) => /^F/i.test(id)), suggestionIds: args.findings.filter((id: string) => /^S/i.test(id)) });
  if (canonical.invalid.length) throw new McpError('INVALID_INPUT', `Not valid review identifiers: ${canonical.invalid.join(', ')}. Use F# finding ids (S# suggestion ids are accepted but never validated).`);
  if (canonical.findingIds.length === 0) {
    throw new McpError('INVALID_INPUT', `Suggestions are not validated, so ${canonical.suggestionIds.join(', ')} alone leaves nothing to validate. Name at least one F# merge-blocker finding, or omit findings to validate every open merge blocker.`);
  }
  const target = { repository: args.repository, pullRequest: args.pullRequest };
  const offeredBy = async (conversation: ConversationComment[]) => {
    const reviews = await Promise.all(conversation.filter(comment => (comment.body ?? '').includes('<!-- propr:ai-review'))
      .map(comment => projectDiscussionComment(deps, { id: comment.id, body: comment.body, html_url: comment.html_url ?? '', created_at: comment.created_at ?? '', user: comment.user?.login ? { login: comment.user.login } : null },
        { ...target, head, bodyOffset: 0 })));
    const findings: OfferedRecord[] = [];
    const suggestions: OfferedRecord[] = [];
    for (const projected of reviews) {
      const review = projected.review as { actionableFindings: OfferedRecord[]; suggestions: OfferedRecord[] } | undefined;
      if (!review) continue;
      findings.push(...review.actionableFindings);
      suggestions.push(...review.suggestions);
    }
    return { findings, suggestions };
  };
  // Only a review from the last seven days offers anything, so the open set is
  // read from that window rather than from the oldest comment on: a long
  // conversation cannot push a recent review out of reach.
  const recent = await readConversation(principal, target, { since: new Date(Date.now() - FIX_REVIEW_MAX_AGE_MS).toISOString() });
  const { findings, suggestions } = await offeredBy(recent.comments);
  // Open: recent and not consumed. A declined finding was consumed by the run that declined it.
  const open = (records: OfferedRecord[]) => [...new Set(records.filter(item => item.selectable && !item.consumed).map(item => item.id.toUpperCase()))];
  const offeredFindings = open(findings);
  const offeredSuggestions = open(suggestions);
  const missing = [...canonical.findingIds.filter(id => !offeredFindings.includes(id)), ...canonical.suggestionIds.filter(id => !offeredSuggestions.includes(id))];
  if (missing.length && !recent.complete) {
    throw new McpError('FINDINGS_LOOKUP_INCOMPLETE', `This pull request has more conversation comments from the last seven days than one read covers, so whether ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} still open could not be established. Omit findings to validate every open merge blocker, or post /validate on GitHub directly.`, 409, {
      stage: 'precondition', details: { unresolvedIds: missing, offeredFindingIds: offeredFindings, offeredSuggestionIds: offeredSuggestions },
    });
  }
  // Why each missing id is not open: the recent window explains consumed ones;
  // an id it does not hold is looked up in the older reviews too (expired).
  // Either way such an id is not open; an incomplete older read only blurs
  // not_in_review and expired, so the message then claims only the recent window.
  let older: { findings: OfferedRecord[]; suggestions: OfferedRecord[] } = { findings: [], suggestions: [] };
  let olderComplete = true;
  if (missing.some(id => ![...findings, ...suggestions].some(item => item.id.toUpperCase() === id))) {
    const seen = new Set(recent.comments.map(comment => comment.id));
    const history = await readConversation(principal, target);
    olderComplete = history.complete;
    older = await offeredBy(history.comments.filter(comment => !seen.has(comment.id)));
  }
  const reason = (records: OfferedRecord[], id: string): UnavailableReason => {
    const matches = records.filter(item => item.id.toUpperCase() === id);
    if (matches.length === 0) return 'not_in_review';
    return matches.some(item => item.consumed) ? 'consumed' : 'expired';
  };
  const unavailable = [
    ...canonical.findingIds.filter(id => !offeredFindings.includes(id)).map(id => ({ id, kind: 'finding' as const, reason: reason([...findings, ...older.findings], id) })),
    ...canonical.suggestionIds.filter(id => !offeredSuggestions.includes(id)).map(id => ({ id, kind: 'suggestion' as const, reason: reason([...suggestions, ...older.suggestions], id) })),
  ];
  if (unavailable.length) {
    const named = (why: UnavailableReason) => unavailable.filter(item => item.reason === why).map(item => item.id).join(', ');
    throw new McpError('FINDINGS_UNAVAILABLE', [
      named('not_in_review') ? `No ProPR review ${olderComplete ? 'on this pull request' : 'from the last seven days'} offers: ${named('not_in_review')}.` : '',
      named('consumed') ? `Already addressed or declined by an earlier run: ${named('consumed')}.` : '',
      named('expired') ? `Only in reviews older than the seven days /validate reads back: ${named('expired')}.` : '',
      `Open merge blockers: ${offeredFindings.join(', ') || '(none)'}.`,
    ].filter(Boolean).join(' '), 409, {
      stage: 'precondition', details: { unavailable, offeredFindingIds: offeredFindings, offeredSuggestionIds: offeredSuggestions },
    });
  }
  return { findingIds: canonical.findingIds, ignoredSuggestionIds: canonical.suggestionIds };
}

export function addPullRequestCommandTools(tools: McpTool[], deps: ToolDeps, context: { appendOnlyMutation: z.ZodRawShape; pull: PullReader }): void {
  const { appendOnlyMutation, pull } = context;
  tools.push({ name: 'record_scope_decision', description: 'Record a scope decision on an open PR by posting the same /scope command a hand-typed comment does; the existing intake records it and acknowledges it, and from then on reviews treat it as an authorized follow-up request and fix runs respect it. No agent run is started.'
    + ' decision is the decision text (multi-line allowed); an empty or whitespace-only decision is rejected with INVALID_INPUT before anything is posted. The decision is posted on the lines below the command, verbatim.'
    + ' expectedHead is optional; when omitted the current head at call time is used and returned as resolvedHead (headSource=server). Supply it to require that no new commits arrived since you read the PR; a moved head is rejected with STALE_HEAD.'
    + ' Returns a durable receipt with the comment id and url. get_operation reports completed once ProPR\'s acknowledgement is posted, or failed with the refusal reason when the intake refused the command (for example the follow-up assignment gate). Editing the comment on GitHub withdraws the decision; recording a changed decision takes a new call.'
    + ' Read decisions in force with get_pull_request_discussion: an acknowledged /scope comment carries scopeDecision=true. Requires execute and review scope.', scope: 'execute',
  schema: z.object({ ...appendOnlyMutation, decision: z.string().max(MAX_SCOPE_DECISION_LENGTH).describe('The scope decision, for example "The retry cap moves to a separate PR." May span several lines.') }).strict(),
  run: async ({ principal, args }) => {
    deps.policy.requireScope(principal, 'review');
    const decision = String(args.decision).replace(/\r\n?/g, '\n').trim();
    if (!decision) throw new McpError('INVALID_INPUT', 'decision is empty. Give the scope decision to record, for example "The retry cap moves to a separate PR."');
    const { owner, repo, pr } = await pull(principal, args);
    const resolvedHead = pr.head.sha;
    const headSource = args.expectedHead ? 'caller' : 'server';
    assertPullRequestOpen(pr, 'record a scope decision on');
    assertPullRequestHead(pr, args.expectedHead);
    // No receipt marker: everything after `/scope` is the decision reviews read,
    // so the body is exactly what a person would type.
    const body = scopeCommandBody(decision);
    const recorded = scopeCommandText(body);
    if (!recorded) throw new McpError('INVALID_INPUT', 'decision does not form a /scope command a reviewer can read. Remove control characters and retry.');
    const { data } = await principal.github.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner, repo, issue_number: args.pullRequest, body });
    return { status: 202, data: { repository: args.repository, pullRequest: args.pullRequest, commentId: data.id, url: data.html_url,
      expectedHead: args.expectedHead, resolvedHead, headSource, state: 'posted', decision: recorded } };
  } });

  tools.push({ name: 'validate_review_findings', description: 'Ask ProPR to demonstrate review findings before a fix by posting the same /validate command a hand-typed comment does; its normal intake starts a validation run that tries to reproduce each finding in a checkout of the PR head and never commits or pushes.'
    + ' findings names F# merge-blocker ids (S# suggestion ids are accepted but never validated, as with /validate); omit it for the command\'s default selection, every open merge blocker.'
    + ' Named identifiers are checked against the ProPR reviews on the PR before anything is posted and rejected rather than dropped: FINDINGS_UNAVAILABLE gives each one a reason in details.unavailable (not_in_review, consumed by an earlier fix or decline, or expired past the seven days /validate reads back); only suggestions named is INVALID_INPUT; FINDINGS_LOOKUP_INCOMPLETE when the last seven days hold more comments than one read covers and a named id was not among them.'
    + ' expectedHead is optional; when omitted the current head at call time is used and returned as resolvedHead. Supply it to require that no new commits arrived since you read the PR; a moved head is rejected with STALE_HEAD.'
    + ' Returns a durable receipt; get_operation follows the validation task to its terminal state and then reports result.validation with one entry per finding: verdict (confirmed, not_reproduced, not_testable, or null when the run gave none) and the evidence line the validation comment reports. A not_reproduced finding is declined, exactly as by hand. Requires execute and review scope.', scope: 'execute',
  schema: z.object({ ...appendOnlyMutation,
    findings: z.array(z.string().regex(/^[FS][1-9][0-9]*$/i)).min(1).max(MAX_REVIEW_FEEDBACK_SELECTION).optional()
      .describe('F# finding ids to validate. Omit to validate every open merge blocker.') }).strict(),
  run: async ({ principal, args, operationId }) => {
    deps.policy.requireScope(principal, 'review');
    const { owner, repo, pr } = await pull(principal, args);
    const resolvedHead = pr.head.sha;
    const headSource = args.expectedHead ? 'caller' : 'server';
    assertPullRequestOpen(pr, 'validate findings on');
    assertPullRequestHead(pr, args.expectedHead);
    const selection = args.findings ? await beforeSideEffects(() => resolveValidateSelection(deps, principal, args, resolvedHead)) : null;
    const ids = selection ? [...selection.findingIds, ...selection.ignoredSuggestionIds] : [];
    const body = `/validate${ids.length ? ` ${ids.join(' ')}` : ''}\n\n<!-- propr-mcp:${operationId}; head:${resolvedHead} -->`;
    const { data } = await principal.github.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner, repo, issue_number: args.pullRequest, body });
    return { status: 202, data: { repository: args.repository, pullRequest: args.pullRequest, commentId: data.id, url: data.html_url,
      expectedHead: args.expectedHead, resolvedHead, headSource, state: 'posted', selection: selection ? 'named' : 'default',
      findingIds: selection?.findingIds ?? null, ignoredSuggestionIds: selection?.ignoredSuggestionIds ?? [] } };
  } });
}
