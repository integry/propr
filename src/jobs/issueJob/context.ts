/**
 * Job context initialization for GitHub issue processing.
 */

import { Job, UnrecoverableError } from 'bullmq';
import {
  logger, generateCorrelationId, getStateManager, loadSettings, resolveLlmLabel, AgentRegistry, NoDefaultModelConfiguredError
} from '@propr/core';
import { buildIssueTaskId, DOT_MODEL_ID } from '@propr/shared';
import type { IssueJobData, Agent } from '@propr/core';
import type { JobContext } from './types.js';
import { getPrimaryProcessingLabels, getPrLabel } from './config.js';

function validateDotIssueRoute(modelName: string | undefined, agent: Agent | undefined): void {
  if (modelName?.toLowerCase().startsWith('dot-')
    && (agent?.config.type !== 'dot' || !agent.config.enabled || !agent.config.supportedModels.includes(modelName))) {
    // A persisted child already has a route/receipt identity. Do not silently
    // rewrite it or replay a Dot model through an unrelated provider.
    throw new UnrecoverableError('This issue task does not have an enabled Dot agent for its model. Reapply the trigger label after checking the agent settings.');
  }
}

export async function initializeJobContext(job: Job<IssueJobData>): Promise<JobContext> {
  const { id: jobId, name: jobName, data: issueRef } = job;
  const correlationId = issueRef.correlationId || generateCorrelationId();
  const correlatedLogger = logger.withCorrelation(correlationId);
  const stateManager = getStateManager();

  if (issueRef.issuePublication) return initializePublicationContext(job, correlationId, correlatedLogger, stateManager);

  const primaryProcessingLabels = await getPrimaryProcessingLabels();
  const triggeringLabel = issueRef.triggeringLabel || primaryProcessingLabels[0] || 'AI';

  // Get agent alias from job data, or resolve from model name, or use default
  const registry = AgentRegistry.getInstance();
  await registry.ensureInitialized();

  let agentAlias = issueRef.agentAlias;
  let modelName = issueRef.modelName;

  // If agentAlias is missing but we have a modelName, try to resolve the agent from the model
  if (!agentAlias && modelName) {
    const resolution = await resolveLlmLabel(modelName);
    agentAlias = resolution.agentAlias;
    // Legacy Dot jobs may carry a short trigger token instead of a concrete ID.
    if (resolution.model === DOT_MODEL_ID) modelName = resolution.model;
    correlatedLogger.debug({ originalModel: modelName, resolvedAgent: agentAlias }, 'Resolved agent from model name');
  }

  // Fallback to default agent if still missing
  if (!agentAlias) {
    // First, try to use the configured default agent from settings
    try {
      const settings = await loadSettings();
      if (settings.default_agent_alias) {
        const configuredAgent = registry.getAgentByAlias(settings.default_agent_alias as string);
        if (configuredAgent && configuredAgent.config.enabled) {
          agentAlias = settings.default_agent_alias as string;
          correlatedLogger.debug({ configuredDefaultAgent: agentAlias }, 'Using default agent from settings');
        }
      }
    } catch (settingsError) {
      correlatedLogger.debug({ error: (settingsError as Error).message }, 'Failed to load default agent from settings, using first available agent');
    }

    // If still no agent, fall back to the first valid enabled agent
    if (!agentAlias) {
      const allAgents = registry.getAllAgents();
      const firstValidAgent = allAgents.find((agent: Agent) => agent.config.enabled);
      if (firstValidAgent) {
        agentAlias = firstValidAgent.config.alias;
        correlatedLogger.debug({ firstValidAgent: agentAlias }, 'Using first valid enabled agent');
      } else {
        // Last resort: use the registry default if it is configured.
        const defaultAgent = registry.getDefaultAgent();
        if (!defaultAgent) throw new NoDefaultModelConfiguredError();
        agentAlias = defaultAgent.config.alias;
        correlatedLogger.debug({ fallbackAgent: agentAlias }, 'No enabled agents found, using fallback');
      }
    }
  }

  // Get model if still missing (use agent's default model)
  const agent = registry.getAgentByAlias(agentAlias);
  validateDotIssueRoute(modelName, agent);
  if (!agent) throw new Error(`Configured agent not found: ${agentAlias}`);
  modelName = modelName || agent.config.defaultModel;
  if (!modelName) {
    throw new NoDefaultModelConfiguredError();
  }

  const taskId = buildIssueTaskId({
    repoOwner: issueRef.repoOwner,
    repoName: issueRef.repoName,
    issueNumber: issueRef.number,
    agentAlias,
    modelName,
    correlationId,
  });

  return {
    jobId, jobName, issueRef, correlationId, correlatedLogger, stateManager, agentAlias, modelName, taskId,
    AI_PROCESSING_TAG: `${triggeringLabel}-processing`,
    AI_DONE_TAG: `${triggeringLabel}-done`,
    AI_WAITING_TAG: `${triggeringLabel}-waiting`,
    AI_PRIMARY_TAG: triggeringLabel,
    PR_LABEL: await getPrLabel()
  };
}

/** Publication uses the already pinned run even when the agent is no longer configured. */
function initializePublicationContext(
  job: Job<IssueJobData>, correlationId: string, correlatedLogger: JobContext['correlatedLogger'], stateManager: JobContext['stateManager'],
): JobContext {
  const { id: jobId, name: jobName, data: issueRef } = job;
  if (!issueRef.issuePublication || !issueRef.correlationId || !issueRef.agentAlias || !issueRef.modelName) throw new Error('Pending publication has no pinned agent selection');
  const { agentAlias, modelName, issuePublication: { triggeringLabel } } = issueRef;
  return {
    jobId, jobName, issueRef, correlationId, correlatedLogger, stateManager, agentAlias, modelName,
    taskId: buildIssueTaskId({ repoOwner: issueRef.repoOwner, repoName: issueRef.repoName, issueNumber: issueRef.number, agentAlias, modelName, correlationId }),
    AI_PROCESSING_TAG: `${triggeringLabel}-processing`,
    AI_DONE_TAG: `${triggeringLabel}-done`,
    AI_WAITING_TAG: `${triggeringLabel}-waiting`,
    AI_PRIMARY_TAG: triggeringLabel,
    PR_LABEL: issueRef.issuePublication.prLabel,
  };
}
