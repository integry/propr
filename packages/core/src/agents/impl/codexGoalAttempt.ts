import { prepareAgentGitAccess } from '../agentGitAccess.js';
import { resolveNativeGoalLaunch } from '../runtime/registry.js';
import { GoalSessionStateError } from '../runtime/goalSessionState.js';
import type { AgentConfig, AgentExecutionResult, AgentTaskOptions } from '../types.js';
import { executeCodexAppServerGoal } from './codexAppServer.js';
import { buildCodexRemoteGoalStepRunSpec, executeCodexRemoteGoal } from './codexRemoteGoal.js';
import {
    assertCodexGoalResumableOnDocker, CODEX_GOAL_SESSION_LAYOUT, CodexGoalStoreError, prepareCodexGoalStore,
} from './utils/codexGoalSessionCarry.js';

/**
 * One attempt of a Codex native goal: the live App Server session on Docker,
 * or boundary steps on Sprites and Fly Machines (see codexRemoteGoal.ts). A
 * thread lives where its goal started, so a goal is refused on the other kind
 * of runtime, as is a thread too large to carry: a retry would fail the same way.
 */
export async function runCodexGoalAttempt(config: AgentConfig, options: AgentTaskOptions, timeoutMs: number): Promise<AgentExecutionResult> {
    try {
        const { runner, remote } = resolveNativeGoalLaunch(config);
        const goalConfig = { ...config, runtime: runner.id };
        if (!remote) {
            assertCodexGoalResumableOnDocker(options.goalId, options.resumeSessionId);
            return await executeCodexAppServerGoal(goalConfig, options, timeoutMs);
        }
        return await executeRemoteGoalSteps(goalConfig, options, timeoutMs);
    } catch (error) {
        if (!(error instanceof CodexGoalStoreError || error instanceof GoalSessionStateError)) throw error;
        return {
            success: false, error: error.message, logs: error.message, executionTimeMs: 0, modifiedFiles: [],
            modelUsed: options.model || config.defaultModel || 'unknown', goalSessionUnusable: true,
        };
    }
}

async function executeRemoteGoalSteps(config: AgentConfig, options: AgentTaskOptions, timeoutMs: number): Promise<AgentExecutionResult> {
    if (!options.goalId) throw new Error('Codex goal steps need the goal identity to keep their thread');
    const model = options.model || config.defaultModel;
    const cleanModel = model?.includes(':') ? model.split(':').pop() : model;
    return executeCodexRemoteGoal(options, {
        step: {
            config, storeDir: prepareCodexGoalStore(options.goalId, options.resumeSessionId), layout: CODEX_GOAL_SESSION_LAYOUT,
            runOptions: {
                agentAlias: config.alias, timeout: timeoutMs, model: cleanModel,
                diagnostics: { provider: config.type, agent: config.id, configPath: config.configPath, credentials: config.envVars },
                cwd: options.worktreePath, worktreePath: options.worktreePath, taskId: options.taskId,
            },
        },
        buildRunSpec: async session => {
            const { githubToken, gitMountArgs } = await prepareAgentGitAccess(options);
            return buildCodexRemoteGoalStepRunSpec(config, {
                worktreePath: options.worktreePath, githubToken, gitMountArgs, issueNumber: options.issueRef.number,
                environment: options.environment, taskId: options.taskId,
            }, session);
        },
        model: cleanModel, timeoutMs, runtime: config.runtime,
    });
}
