/** Resolves the GitHub model label that a queued issue's agent and model selection dispatches with. */
export async function queuedModelLabel(selection: { agent_alias: string; model_name: string }): Promise<string | null> {
  const { AgentRegistry } = await import('../../agents/AgentRegistry.js');
  const { catalogModel } = await import('../../config/modelCatalogView.js');
  const { agentSupportsSavedModel, buildAgentModelLlmLabel, buildDynamicLlmLabel, currentAntigravityModel, currentOpenCodeModel, currentPiModel, reservedAccountAlias } = await import('@propr/shared');
  const { toProprOpenCodeModelId } = await import('../../agents/impl/openCodeUtils.js');
  const registry = AgentRegistry.getInstance();
  await registry.ensureInitialized();
  // A queued retired Antigravity, OpenCode or Pi model dispatches with the model it now runs on.
  const modelName = currentPiModel(currentOpenCodeModel(currentAntigravityModel(selection.model_name)));
  const modelInfo = catalogModel(modelName);
  // The account group is an explicit routing choice. Missing/disabled group or model
  // is not permission to bill a different direct account, including during queue repair.
  if (reservedAccountAlias(selection.agent_alias)) {
    const group = registry.getAgentByAlias(selection.agent_alias);
    return group?.config.enabled && group.config.supportedModels.includes(selection.model_name)
      ? buildDynamicLlmLabel(selection.agent_alias, selection.model_name) : null;
  }
  const agent = registry.getAgentByAlias(selection.agent_alias) ?? registry.getAllAgents().find(candidate =>
    candidate.config.supportedModels.some(model => model.toLowerCase() === modelName.toLowerCase()
      || (candidate.config.type === 'opencode' && model.toLowerCase() === toProprOpenCodeModelId(modelName).toLowerCase()))
    || agentSupportsSavedModel(candidate.config, modelName));
  if (!agent) return modelInfo?.githubLabel ?? null;
  if (modelInfo?.githubLabel) return buildAgentModelLlmLabel(agent.config.type, agent.config.alias, modelInfo);
  const model = agent.config.type === 'opencode' ? toProprOpenCodeModelId(modelName) : modelName;
  return buildDynamicLlmLabel(agent.config.alias, model);
}
