import { DEFAULT_MAX_PROVIDER_REPLACEMENTS, parseMaxProviderReplacements } from '@propr/shared';

export function coreSettingsDefaults(settings: Record<string, unknown>) {
  const defaults = { worker_concurrency: parseInt(process.env.WORKER_CONCURRENCY || '5', 10), github_user_whitelist: [], analysis_model_fast: '', planner_context_model: '', planner_generation_model: '' };
  return {
    default_agent_alias: settings.default_agent_alias as string | undefined,
    planner_peer_review_enabled: settings.planner_peer_review_enabled ?? false,
    planner_peer_review_models: settings.planner_peer_review_models ?? [],
    planner_peer_review_panel_size: settings.planner_peer_review_panel_size ?? 2,
    planner_peer_review_max_cycles: settings.planner_peer_review_max_cycles ?? 1,
    worker_concurrency: settings.worker_concurrency ?? defaults.worker_concurrency,
    github_user_whitelist: settings.github_user_whitelist ?? defaults.github_user_whitelist,
    analysis_model_fast: settings.analysis_model_fast ?? defaults.analysis_model_fast,
    planner_context_model: settings.planner_context_model ?? defaults.planner_context_model,
    planner_generation_model: settings.planner_generation_model ?? defaults.planner_generation_model,
    max_provider_replacements: parseMaxProviderReplacements(settings.max_provider_replacements)
      ?? DEFAULT_MAX_PROVIDER_REPLACEMENTS,
    pr_review_prompt: typeof settings.pr_review_prompt === 'string' ? settings.pr_review_prompt : '',
    pr_review_context_enabled: typeof settings.pr_review_context_enabled === 'boolean' ? settings.pr_review_context_enabled : true,
    pr_review_context_model: typeof settings.pr_review_context_model === 'string' ? settings.pr_review_context_model : '',
    // Preserve the absence of an override; clients and admission use the same schema defaults.
    ...(Object.hasOwn(settings, 'plugin_outbound_endpoint_limit') && { plugin_outbound_endpoint_limit: settings.plugin_outbound_endpoint_limit }),
    ...(Object.hasOwn(settings, 'plugin_chat_destination_limit') && { plugin_chat_destination_limit: settings.plugin_chat_destination_limit }),
  };
}
