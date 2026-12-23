import { createHash } from 'node:crypto';
import type { SyntheticAgentConfig } from '@propr/shared';
import { ClaudeAgent } from '../../packages/core/src/agents/impl/ClaudeAgent.js';
import { CodexAgent } from '../../packages/core/src/agents/impl/CodexAgent.js';
import { verifiedLocalCliVersion } from '../../packages/core/src/agents/localCatalogImage.js';
import type { Agent, AgentConfig, AnalyzeOptions } from '../../packages/core/src/agents/types.js';
import { SyntheticRoutingService } from '../../packages/core/src/services/syntheticRoutingService.js';

type Member = 'verified' | 'opt-out' | 'old' | 'remote' | 'codex';
export const claudeModel = 'claude-opus-5-6';

/** Real selection and Claude preflight, with synthetic image labels and no provider or credential access. */
export async function syntheticReviewAgents(members: [Member, Member], firstSucceeds = false) {
    const calls: Array<{ alias: string; prompt: string; options: AnalyzeOptions }> = [];
    const agents = await Promise.all(members.map(async (kind, i): Promise<Agent> => {
        const alias = i === 0 ? 'primary' : 'fallback';
        const model = kind === 'codex' ? 'gpt-6.3-astra' : claudeModel;
        const version = kind === 'old' ? '2.1.352' : '2.1.357';
        const config: AgentConfig = {
            alias, id: alias, type: kind === 'codex' ? 'codex' : 'claude', enabled: true, configPath: '/unused',
            supportedModels: [model], defaultModel: model, runtime: kind === 'remote' ? 'remote-test' : 'docker',
            cliVersionType: 'specific', cliVersion: version, cliVersionResolved: version,
            dockerImage: 'propr/runtime-agent:' + createHash('sha256').update(alias + kind).digest('hex').slice(0, 16),
            envVars: kind === 'opt-out' ? { CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' } : {},
        };
        const agent = kind === 'codex' ? new CodexAgent(config) : new ClaudeAgent(config);
        if (agent instanceof ClaudeAgent) await verifiedLocalCliVersion(config, async () => version);
        agent.analyze = async (prompt, options = {}) => {
            if (agent instanceof ClaudeAgent) await agent.verifiedCliVersionForModel(options.model);
            calls.push({ alias, prompt, options });
            return i === 0 && !firstSucceeds
                ? { success: false, response: '', error: 'provider timeout', modelUsed: model, executionTimeMs: 1, providerCostUsd: 1 }
                : { success: true, response: '## Overall Evaluation\nok', modelUsed: model, executionTimeMs: 1, providerCostUsd: 3 };
        };
        return agent;
    }));
    const byAlias = (alias: string) => agents.find(agent => agent.config.alias === alias);
    const pool: SyntheticAgentConfig = {
        id: 'pool', alias: 'pool', enabled: true, defaultModel: 'review',
        models: [{ id: 'review', enabled: true, strategy: 'usage_based', members: agents.map(({ config }, i) => ({
            id: config.id, directAgentAlias: config.alias, model: config.defaultModel!, enabled: true, priority: i === 0 ? 10 : 1,
        })) }],
    };
    const pools = [pool];
    const router = new SyntheticRoutingService({
        getDirectAgent: byAlias, loadSyntheticConfigs: async () => pools, aliasCapacity: async () => true,
        usageSnapshotProvider: { getSnapshot: async () => null },
    });
    return { calls, agents, pools, registry: { getAgentByAlias: byAlias, beginRoutingSession: router.begin.bind(router) } };
}
