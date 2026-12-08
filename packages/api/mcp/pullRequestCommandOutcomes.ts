/**
 * Reading the outcome of the two pull request commands that report back on
 * GitHub rather than through a task alone:
 *
 * - `/scope`: ProPR records a decision by posting an acknowledgement whose
 *   trailing footer completes the command comment and binds a digest of its
 *   body (`scopeCommand.ts` in core). That same footer is what reviews read, so
 *   it is the only evidence used here; an edit that changes the body unbinds it.
 * - `/validate`: the validation task records each verdict in its history, and
 *   the "Finding validation" comment carries the evidence line per finding.
 */
import {
  acknowledgedScopeDigests, buildCommandMeta, parseSlashCommand, refusedCommentKey, scopeBodyDigest,
} from '@propr/core';
import type { McpPrincipal } from './policy.js';
import type { ToolDeps } from './tools.js';

/** A conversation comment as the scope reader needs it. */
export interface ConversationComment {
  id: number;
  body?: string | null;
  html_url?: string;
  created_at?: string;
  user?: { login?: string } | null;
}

/** Pages of 100 read in one scan (scope acknowledgements, open findings) before it stops and reports itself incomplete. */
export const MAX_CONVERSATION_PAGES = 20;

/**
 * Conversation comments of a pull request, oldest first. `since` narrows the
 * scan to comments created or edited at or after that time (GitHub filters on
 * `updated_at`, which is never earlier than `created_at`), so a read that only
 * needs what followed a known comment does not start at the oldest one.
 * `complete` is false when the scan stopped at `MAX_CONVERSATION_PAGES` with
 * comments left unread: a comment missing from such a read may still exist.
 */
export async function readConversation(
  principal: McpPrincipal, target: { repository: string; pullRequest: number }, options: { since?: string } = {},
): Promise<{ comments: ConversationComment[]; complete: boolean }> {
  const [owner, repo] = target.repository.split('/');
  const comments: ConversationComment[] = [];
  for (let page = 1; page <= MAX_CONVERSATION_PAGES; page++) {
    const { data } = await principal.github.request('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
      owner, repo, issue_number: target.pullRequest, per_page: 100, page, ...(options.since ? { since: options.since } : {}),
    }) as { data: ConversationComment[] };
    const list = Array.isArray(data) ? data : [];
    comments.push(...list);
    if (list.length < 100) return { comments, complete: true };
  }
  return { comments, complete: false };
}

/** The earliest valid `created_at` among `comments`, as an ISO timestamp; undefined when none has one. */
function earliestCreated(comments: ReadonlyArray<ConversationComment>): string | undefined {
  const times = comments.map(comment => Date.parse(comment.created_at ?? '')).filter(Number.isFinite);
  return times.length ? new Date(Math.min(...times)).toISOString() : undefined;
}

/** The decision of a `/scope` command comment, or null when the comment is not one (or names no decision). */
export function scopeCommandText(body: string | null | undefined): string | null {
  const parsed = parseSlashCommand(body);
  if (!parsed || parsed.command !== 'scope') return null;
  const meta = buildCommandMeta(parsed);
  return meta.mode === 'scope' && meta.text ? meta.text : null;
}

/**
 * Whether ProPR acknowledged this comment as a scope decision and the
 * acknowledgement still binds the body now on GitHub: `bound` is what reviews
 * treat as a decision in force; `unbound` was acknowledged but edited since.
 */
export function scopeDecisionState(comment: ConversationComment, conversation: readonly ConversationComment[]): 'bound' | 'unbound' | 'none' {
  const digests = acknowledgedScopeDigests(conversation.map(item => ({ user: item.user?.login ? { login: item.user.login } : null, body: item.body ?? null })), comment.id);
  if (digests.size === 0) return 'none';
  return digests.has(scopeBodyDigest(comment.body ?? '')) ? 'bound' : 'unbound';
}

/**
 * Mark the `/scope` comments of a discussion page: `scopeDecision` is true on a
 * decision in force and false on a `/scope` comment that was never acknowledged
 * or was unbound by an edit. Other comments are left unmarked. The conversation
 * is read only when the page holds a `/scope` comment, because the
 * acknowledgement may sit on another page, and only from the earliest such
 * comment on (an acknowledgement always follows its command). When that read
 * stops before the end without finding an acknowledgement, `scopeDecision` is
 * null: the scan cannot tell an unacknowledged comment from one acknowledged
 * further on.
 */
export async function markScopeDecisions(
  principal: McpPrincipal, target: { repository: string; pullRequest: number },
  page: ReadonlyArray<ConversationComment>, projected: Array<Record<string, unknown>>,
): Promise<void> {
  const scopeIndexes = page.flatMap((comment, index) => scopeCommandText(comment.body) !== null ? [index] : []);
  if (scopeIndexes.length === 0) return;
  const { comments: conversation, complete } = await readConversation(principal, target, { since: earliestCreated(scopeIndexes.map(index => page[index])) });
  for (const index of scopeIndexes) {
    // The page body is the one the digest must match; the conversation read may be a moment newer.
    const state = scopeDecisionState(page[index], conversation);
    projected[index].scopeDecision = state === 'none' && !complete ? null : state === 'bound';
  }
}

const SCOPE_REFUSED_MESSAGE = 'ProPR did not record the scope decision: the follow-up assignment gate refused the /scope comment because its author is not assigned to the pull request. '
  + 'Ask an assignee or a maintainer to assign you, then record the decision again.';

export interface ScopeDecisionObservation {
  state: 'completed' | 'failed' | 'pending';
  targetState?: Record<string, unknown>;
  failure?: { code: string; message: string; stage: string; retryable: boolean; status: number };
}

/**
 * Where a posted `/scope` comment stands: `completed` once ProPR's
 * acknowledgement binds it, `failed` when the intake recorded a refusal for it,
 * otherwise `pending` (the caller applies the pickup deadline).
 */
export async function observeScopeDecision(
  deps: ToolDeps, principal: McpPrincipal, target: { repository: string; pullRequest: number; commentId: number },
): Promise<ScopeDecisionObservation> {
  const [owner, repo] = target.repository.split('/');
  // The command comment itself, then only what followed it: the acknowledgement
  // is posted after the command, however long the conversation was before it.
  // A scan that stops early without the acknowledgement stays pending.
  let comment: ConversationComment | undefined;
  try {
    comment = (await principal.github.request('GET /repos/{owner}/{repo}/issues/comments/{comment_id}', { owner, repo, comment_id: target.commentId }) as { data: ConversationComment }).data;
  } catch (error) {
    if ((error as { status?: number }).status !== 404) throw error;
  }
  const conversation = comment ? (await readConversation(principal, target, { since: earliestCreated([comment]) })).comments : [];
  const acknowledgement = comment ? conversation.find(item => item.id !== comment.id && acknowledgedScopeDigests(
    [{ user: item.user?.login ? { login: item.user.login } : null, body: item.body ?? null }], comment.id).size > 0) : undefined;
  if (comment && acknowledgement) {
    return { state: 'completed', targetState: {
      state: 'completed', commentId: target.commentId, acknowledgementCommentId: acknowledgement.id,
      acknowledgementUrl: acknowledgement.html_url ?? null, bound: scopeDecisionState(comment, conversation) === 'bound',
    } };
  }
  let refused = false;
  try {
    refused = Boolean(await deps.redisClient.get(refusedCommentKey({ owner, repo, prNumber: target.pullRequest, commentId: target.commentId })));
  } catch { /* An unreadable refusal record leaves the decision pending; the pickup deadline still applies. */ }
  if (refused) {
    return {
      state: 'failed', targetState: { state: 'failed', commentId: target.commentId, reason: SCOPE_REFUSED_MESSAGE },
      failure: { code: 'SCOPE_DECISION_REFUSED', message: SCOPE_REFUSED_MESSAGE, stage: 'workflow', retryable: false, status: 409 },
    };
  }
  return { state: 'pending' };
}

export interface FindingVerdictReport {
  findingId: string;
  reviewCommentId: number | null;
  verdict: string | null;
  evidence: string | null;
}

export interface ValidationReport {
  findingIds: string[];
  verdicts: FindingVerdictReport[];
  commentUrl: string | null;
  summary: string | null;
}

const SECTION_HEADING = /^##[ \t]+Finding Validation[ \t]*$/i;
const SECTION_ITEM = /^- \*\*(F[1-9]\d*)\*\*(?: \(`([a-z_]+)`\))?:[ \t]*(.*)$/;

/** Evidence per finding from the comment's Finding Validation section, exactly as the comment reports it. */
function validationEvidence(body: string): Map<string, string> {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const items = new Map<string, string>();
  const start = lines.findIndex(line => SECTION_HEADING.test(line.trim()));
  if (start === -1) return items;
  for (const raw of lines.slice(start + 1)) {
    const line = raw.trim();
    if (!line) continue;
    const match = SECTION_ITEM.exec(line);
    if (!match) break;
    if (!items.has(match[1])) items.set(match[1], match[3].trim());
  }
  return items;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * The per-finding verdicts of a finished `/validate` task, from its history
 * metadata, with each finding's evidence line from the validation comment. A
 * selected finding the run gave no verdict reports `verdict: null`. Undefined
 * when the metadata carries no validation outcome.
 */
export function validationReport(metadata: unknown): ValidationReport | undefined {
  const data = record(metadata);
  if (data.commandMode !== 'validate') return undefined;
  const validation = record(data.validation);
  const comment = record(data.githubComment);
  const body = typeof comment.body === 'string' ? comment.body : '';
  const evidence = validationEvidence(body);
  const recorded = Array.isArray(validation.verdicts) ? validation.verdicts.map(record) : [];
  const findingIds = Array.isArray(validation.findingIds) ? validation.findingIds.filter((id): id is string => typeof id === 'string') : [];
  return {
    findingIds,
    verdicts: findingIds.map(findingId => {
      const verdict = recorded.find(item => item.findingId === findingId);
      const reviewCommentId = Number(verdict?.commentId);
      return {
        findingId,
        reviewCommentId: Number.isSafeInteger(reviewCommentId) && reviewCommentId > 0 ? reviewCommentId : null,
        verdict: typeof verdict?.verdict === 'string' ? verdict.verdict : null,
        evidence: evidence.get(findingId) ?? null,
      };
    }),
    commentUrl: typeof comment.url === 'string' ? comment.url : null,
    summary: typeof data.notificationRecap === 'string' ? data.notificationRecap : null,
  };
}

/**
 * Follow a posted `/scope` comment to ProPR's acknowledgement (completed) or a
 * recorded refusal (failed), writing the outcome onto the receipt. False while
 * neither exists, so the caller applies the pickup deadline like any other
 * command comment.
 */
export async function trackScopeDecision(deps: ToolDeps, principal: McpPrincipal, context: {
  row: { repository: string | null };
  result: { commentId?: number; pullRequest?: number };
  receipt: Record<string, unknown>;
}): Promise<boolean> {
  const { row, result, receipt } = context;
  if (!result.commentId || !result.pullRequest || !row.repository) return false;
  const observed = await observeScopeDecision(deps, principal, { repository: row.repository, pullRequest: result.pullRequest, commentId: result.commentId });
  if (observed.state === 'pending') return false;
  receipt.state = observed.state;
  receipt.targetState = observed.targetState;
  if (observed.failure) receipt.lifecycleFailure = observed.failure;
  return true;
}
