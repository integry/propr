import { z } from 'zod';
import { FOLLOWUP_DISPATCH_ID_REGEX } from '../routes/validation.js';
import { component, querySet } from './schemas.js';

const dispatchId = z.string().regex(FOLLOWUP_DISPATCH_ID_REGEX).meta({ format: 'uuid' }).optional();

export const TaskFollowupRequest = component('TaskFollowupRequest', z.object({
  body: z.string().min(1).max(65_536).describe('Comment text posted on the task\'s pull request or issue.'),
  target: z.literal('pull_request').optional().describe('Force the comment onto the pull request.'),
}));

export const TaskFollowupResult = component('TaskFollowupResult', z.object({
  success: z.boolean(),
  state: z.enum(['queued', 'batched', 'handled', 'refused', 'failed', 'unknown']),
  posted: z.boolean(),
  commentId: z.number().int().optional(),
  dispatchId: dispatchId.describe('An issue retry accepted before its comment is posted; use this receipt to look up its runs.'),
  jobId: z.string().optional(),
  sourceTaskId: z.string(),
  intent: z.literal('issue').optional().describe('Present when a failed implementation without a pull request was retried on its issue.'),
  issueNumber: z.number().int().optional().describe('The issue a retry was queued on.'),
  restartedRequest: z.object({
    state: z.enum(['queued', 'failed', 'unknown']),
    commentId: z.number().int().describe('The earlier request\'s comment, whose instructions the restarted run carries.'),
  }).optional().describe('Present when, instead of posting this follow-up, an earlier issue retry whose start was never confirmed was restarted for its own requester.'),
  message: z.string().optional().describe('Explains a refusal, failure, or uncertain submission.'),
}), 'Result of posting a follow-up comment. `state: unknown` means inspect the job before retrying.');

export const TaskFollowupRuns = component('TaskFollowupRuns', z.object({
  sourceTaskId: z.string(),
  commentId: z.number().int().optional(),
  dispatchId: dispatchId.describe('The exact requested durable receipt, when looked up by dispatch ID.'),
  posted: z.boolean().optional().describe('Whether the durable follow-up comment was confirmed on GitHub.'),
  settled: z.boolean().optional().describe('Whether the durable dispatch finished; no more runs will be created.'),
  runs: z.array(z.object({
    taskId: z.string(),
    status: z.string().describe('The run\'s latest state, lowercased; `queued` until it records one.'),
  })).describe('Empty until the run the follow-up requested has started.'),
}), 'The runs an issue follow-up started, for the signed-in user who requested it.');

export const TaskReviewResult = component('TaskReviewResult', TaskFollowupResult.extend({
  commandMode: z.literal('review'),
  posted: z.boolean().optional(),
  commentId: z.number().int().optional(),
}), 'Idempotent review receipt. Only queued or batched confirms acceptance; unknown requires inspection.');

export const TaskFollowupRunsQuery = querySet('TaskFollowupRunsQuery', z.object({
  commentId: z.string().regex(/^[1-9]\d{0,15}$/).optional().describe('The comment ID from the receipt. Pass this or dispatchId, not both.'),
  dispatchId: dispatchId.describe('The durable dispatch ID from the receipt. Pass this or commentId, not both.'),
}));
