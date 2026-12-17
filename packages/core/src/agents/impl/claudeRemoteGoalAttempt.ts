import logger from '../../utils/logger.js';
import { prepareAgentGitAccess } from '../agentGitAccess.js';
import { resolveAgentLaunchConfigPath } from '../../config/agentConfigPaths.js';
import type { ClaudeRuntimeReasoningLevel } from '../../config/configManager.js';
import { verifyWorktreePostExecution } from '../../claude/claudeHelpers.js';
import { GoalSessionStateError, type RemoteGoalSessionStage } from '../runtime/goalSessionState.js';
import type { AgentConfig, AgentExecutionResult, AgentTaskOptions } from '../types.js';
import { executeClaudeRemoteGoal } from './claudeRemoteGoal.js';
import { buildClaudeRunSpec } from './utils/dockerArgsBuilder.js';
import { claudeGoalSessionLayout, prepareClaudeGoalSessionStore } from './utils/claudeGoalSessionCarry.js';
import { failedExecutionResult } from './utils/failedAgentExecution.js';

export interface ClaudeRemoteGoalAttempt {
    config: AgentConfig;
    maxTurns: number;
    timeoutMs: number;
    model: string;
    sessionId: string;
    transcriptPath: string;
    /** The session has a saved transcript to resume. */
    resumable: boolean;
    effectiveReasoningLevel?: ClaudeRuntimeReasoningLevel | '';
    /** The worktree's git content before the attempt (see verifyWorktreeStructure). */
    worktreeGitContent: string | null;
}

/**
 * One attempt of a Claude native goal on Sprites or Fly Machines: every step
 * is one ordinary run that resumes the session from its carried transcript,
 * and corrections, questions, pauses and model changes apply at step
 * boundaries (see claudeRemoteGoal.ts). Docker goals keep their live session.
 */
export async function runClaudeRemoteGoalAttempt(options: AgentTaskOptions, attempt: ClaudeRemoteGoalAttempt): Promise<AgentExecutionResult> {
    const { config, model, sessionId, effectiveReasoningLevel } = attempt;
    const { worktreePath, issueRef, systemPrompt, tools, environment, taskId } = options;
    // Questions need a control that can record blockers and pause the goal for the answer.
    const questions = Boolean(options.goalControl?.reportBlocker && options.goalControl.awaitOperator);
    const diagnostics = { provider: config.type, agent: config.id, configPath: config.configPath, credentials: config.envVars };
    const buildRunSpec = async ({ resume, session }: { resume: boolean; session: RemoteGoalSessionStage }) => {
        const { githubToken, gitMountArgs } = await prepareAgentGitAccess(options);
        return buildClaudeRunSpec(config, attempt.maxTurns, {
            worktreePath, githubToken, gitMountArgs, modelName: model, issueNumber: issueRef.number,
            systemPrompt, tools, environment, taskId, reasoningLevel: effectiveReasoningLevel, executionMode: 'goal',
            ...(resume ? { resumeSessionId: sessionId } : { sessionId }),
            remoteGoalSession: session, boundaryOperatorQuestions: questions,
        });
    };
    let response: AgentExecutionResult;
    try {
        response = await executeClaudeRemoteGoal({ ...options, resumeSessionId: attempt.resumable ? sessionId : undefined }, {
            step: {
                config, storeDir: prepareClaudeGoalSessionStore(resolveAgentLaunchConfigPath(config)), layout: claudeGoalSessionLayout(sessionId),
                runOptions: { agentAlias: config.alias, diagnostics, timeout: attempt.timeoutMs, model, cwd: worktreePath, worktreePath, taskId },
            },
            buildRunSpec, sessionId, transcriptPath: attempt.transcriptPath, model, timeoutMs: attempt.timeoutMs, questions, runtime: config.runtime,
        });
    } catch (error) {
        if (!(error instanceof GoalSessionStateError)) throw error;
        // The saved session cannot be carried (for example it outgrew the seed cap): every retry fails the same way.
        return { ...failedExecutionResult(error, { model, executionTimeMs: 0 }), goalSessionUnusable: true };
    }
    if (effectiveReasoningLevel) response.reasoningLevel = effectiveReasoningLevel;
    if (response.success) verifyWorktreePostExecution(worktreePath, issueRef.number, attempt.worktreeGitContent);
    logger.info({ taskId, sessionId, success: response.success, error: response.error, agentAlias: config.alias }, 'Claude remote goal attempt finished');
    return response;
}
