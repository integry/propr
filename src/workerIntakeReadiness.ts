import type { Redis } from 'ioredis';
import { DelayedError, type Job } from 'bullmq';
import {
    AgentRegistry, DURABLE_ISSUE_JOB, checkRemoteRuntimeReadiness, checkStoredPiCredentials, getPreferredModelForAgent,
    loadAgents, loadSettings, loadSyntheticAgents, logger, publishAgentIntakeReadiness, resolveAgentRunnerList, selectedAgentRunner,
    type AgentConfig, type AgentIntakeReadiness, type JobResult, type ListedAgentRunner,
} from '@propr/core';
import { readStoredAgentAuth } from '../packages/api/services/agentCredentialStore.js';
import { deferAutomaticCiFallbackPreflight } from './jobs/prAutomaticCiBatch.js';
import { probeDockerApi } from './workerDockerReadiness.js';
import type { BeforeWithdrawal } from './workerFactory.js';

type IntakeJob = Pick<Job, 'id' | 'name' | 'data' | 'token' | 'moveToDelayed'> & Partial<Pick<Job, 'timestamp'>>;
type CheckWithdrawn = (job: IntakeJob, beforeWithdrawal?: BeforeWithdrawal) => Promise<string | null>;

async function checkIntakeIntent(job: IntakeJob, check: CheckWithdrawn, beforeWithdrawal?: BeforeWithdrawal): Promise<string | null> {
    // Durable parents do their own intent read before trigger labels are projected.
    if (job.name === DURABLE_ISSUE_JOB) return null;
    try {
        return await check(job, beforeWithdrawal);
    } catch (error) {
        if (job.name === 'processPullRequestComment' && job.data?.automaticCiCooldown) await deferAutomaticCiFallbackPreflight(job, error);
        throw error;
    }
}

async function readCommentWithdrawal(job: IntakeJob, redis: Pick<Redis, 'get'>): Promise<JobResult | null> {
    if (job.name !== 'processPullRequestComment' || !job.id) return null;
    const signal = await redis.get(`worker:abort:${job.id}`);
    if (!signal) return null;
    let abort: { reason?: unknown; commentId?: unknown } | null = null;
    try { abort = JSON.parse(signal); } catch { /* Legacy abort signal. */ }
    if (abort?.reason !== 'comment_deleted' && abort?.reason !== 'comment_edited') return null;
    const { commentId } = abort;
    const canIdentifySource = job.data?.automaticCiCooldown && typeof commentId === 'number' && Number.isSafeInteger(commentId) && commentId > 0;
    return { status: 'cancelled', reason: abort.reason, ...(canIdentifySource ? { automaticCiWithdrawnCommentId: commentId } : {}) };
}

export function guardWorkerIntake(
    isReady: () => boolean, redis: Pick<Redis, 'get'>, preventWithdrawnJob: CheckWithdrawn,
): (job: IntakeJob, beforeWithdrawal?: BeforeWithdrawal) => Promise<JobResult | null> {
    return async (job, beforeWithdrawal) => {
        // A finished implementation with a retained checkpoint has its own
        // live withdrawal check. It requires GitHub, not an available agent.
        if (job.name === 'processGitHubIssue' && (job.data as { issuePublication?: unknown } | null)?.issuePublication) return null;
        const requiresReadiness = [DURABLE_ISSUE_JOB, 'processGitHubIssue', 'processPullRequestComment', 'processMergeConflict'].includes(job.name);
        const delay = async (): Promise<never> => {
            await job.moveToDelayed(Date.now() + 30_000, job.token);
            throw new DelayedError();
        };
        if (requiresReadiness && !isReady()) return delay();
        const reason = await checkIntakeIntent(job, preventWithdrawnJob, beforeWithdrawal);
        if (reason === 'issue_already_processing') return { status: 'skipped', reason };
        if (reason) return { status: 'cancelled', reason };

        // A webhook may have set the abort signal during the live intent read.
        const withdrawn = await readCommentWithdrawal(job, redis);
        if (withdrawn) return withdrawn;
        if (requiresReadiness && !isReady()) return delay();
        return null;
    };
}

export interface WorkerIntakeReadinessDeps {
    agents: readonly AgentConfig[];
    defaultAgent?: AgentConfig;
    legacyDefault?: boolean;
    defaultRoutes?: ReadonlyArray<{ alias: string; model: string }>;
    runtimeReady: (agent?: AgentConfig) => Promise<boolean>;
    credentialsReady: (agent: AgentConfig, model: string | undefined) => Promise<boolean>;
}

export async function evaluateWorkerIntakeReadiness(deps: WorkerIntakeReadinessDeps): Promise<AgentIntakeReadiness> {
    const { agents, defaultAgent, legacyDefault, defaultRoutes, runtimeReady, credentialsReady } = deps;
    const runtimeAgents = await Promise.all(agents.map(async agent => await runtimeReady(agent) ? agent : null));
    const runnable = runtimeAgents.filter(agent => agent !== null);
    if (agents.length === 0) return await runtimeReady() ? 'agent_credentials_missing' : 'runtime_unavailable';
    if (!runnable.length) return 'runtime_unavailable';

    const model = (agent: AgentConfig) => agent.defaultModel?.trim()
        || (legacyDefault ? getPreferredModelForAgent(agent) ?? undefined : undefined);
    const routed = defaultRoutes?.flatMap(route => {
        const agent = runnable.find(candidate => candidate.alias === route.alias && candidate.supportedModels.includes(route.model));
        return agent ? [{ agent, model: route.model }] : [];
    });
    // A default pool with every member down is not the instance down: work assigned to another runnable agent
    // still goes on (as with a single default agent below), and the pool's own runs report their runners' state.
    const candidates = routed?.length ? routed : runnable.map(agent => ({ agent, model: model(agent) }));

    if (!candidates.length) return 'runtime_unavailable';
    const authenticated = (await Promise.all(candidates.map(async candidate =>
        await credentialsReady(candidate.agent, candidate.model) ? candidate : null)))
        .filter(candidate => candidate !== null);
    if (!authenticated.length) return 'agent_credentials_missing';

    // A configured default must lead to a runnable, authenticated agent.
    if (!defaultAgent || !model(defaultAgent)) return 'default_model_missing';
    if (defaultRoutes) return 'ready';
    // Every runner of the default agent down (stopped, asleep, revoked) is not the instance down: another agent can
    // still run (`authenticated` is not empty here), so intake goes on, and the default agent's own runs report
    // their runners' state on their issues instead of every agent's work stopping silently.
    if (!runnable.some(agent => agent.id === defaultAgent.id)) return 'ready';
    return authenticated.some(({ agent }) => agent.id === defaultAgent.id) ? 'ready' : 'agent_credentials_missing';
}

/**
 * Whether any runner an agent lists can take its work, checked in list order and
 * skipping runners that refuse (disabled, a failing provider plugin, revoked).
 */
export async function anyListedRunnerReady(
    listed: readonly Pick<ListedAgentRunner, 'runner' | 'refusal'>[], ready: (runnerId: string) => Promise<boolean>,
): Promise<boolean> {
    for (const entry of listed) {
        if (entry.refusal) continue;
        if (await ready(entry.runner.id)) return true;
    }
    return false;
}

export async function checkWorkerIntakeReadiness(registry: AgentRegistry): Promise<AgentIntakeReadiness> {
    const [configs, settings, syntheticAgents] = await Promise.all([loadAgents(), loadSettings(), loadSyntheticAgents()]);
    const explicit = typeof settings.default_agent_alias === 'string'
        ? registry.getAgentByAlias(settings.default_agent_alias) : undefined;
    const defaultAgent = (explicit ?? registry.getDefaultAgent())?.config;
    const legacyDefault = configs.length === 0;
    const direct = configs.filter(agent => agent.enabled);
    const legacy = legacyDefault ? registry.getAgentById('default-claude-agent')?.config : undefined;
    const agents = legacy ? [legacy] : direct;
    const syntheticModel = syntheticAgents.find(agent => agent.enabled && agent.id === defaultAgent?.id)
        ?.models.find(model => model.enabled && model.id === defaultAgent?.defaultModel);
    const defaultRoutes = syntheticModel?.members.filter(member => member.enabled)
        .map(member => ({ alias: member.directAgentAlias, model: member.model }));
    let docker: Promise<boolean> | undefined;
    const runnerReady = async (runnerId: string, agent?: AgentConfig): Promise<boolean> => {
        try {
            // The runner's own settings (e.g. its token) configure the check, as they configure its runs.
            const { kind: runtime, environment, id } = selectedAgentRunner(runnerId);
            if (runtime === 'docker') {
                docker ??= probeDockerApi().then(() => true, () => false);
                return docker;
            }
            // With no agent, use the built-in Claude runtime requirements to
            // distinguish a missing runtime from a configured one awaiting login.
            const probe = agent ?? { type: 'claude', cliVersionType: 'default' } as AgentConfig;
            const readiness = await checkRemoteRuntimeReadiness(probe, runtime, environment, { runnerId: id });
            return readiness?.ready ?? true;
        } catch {
            return false;
        }
    };
    /**
     * An agent can take work when any runner it lists can: placement skips refused
     * runners and spills down the list, so a revoked or disconnected first runner
     * (a laptop asleep, say) must not mark the agent, and through the default agent
     * the whole instance, unavailable while a later runner is ready.
     */
    const runtimeReady = async (agent?: AgentConfig): Promise<boolean> => {
        let listed: ListedAgentRunner[];
        try { listed = resolveAgentRunnerList(agent); } catch { return false; }
        return anyListedRunnerReady(listed, id => runnerReady(id, agent));
    };
    const readiness = await evaluateWorkerIntakeReadiness({
        agents, defaultAgent, legacyDefault, defaultRoutes, runtimeReady,
        credentialsReady: async (agent, model) => {
            if (agent.type === 'pi') {
                const probeModel = model ?? agent.supportedModels[0];
                if (probeModel) return checkStoredPiCredentials(agent, probeModel).status === 'ready';
            }
            const configured = agent.type === 'opencode' && model ? { ...agent, supportedModels: [model] } : agent;
            return (await readStoredAgentAuth(configured)).status === 'ready';
        },
    });
    return readiness === 'ready' && registry.getOperationalStatus().unifiedAgentImage.status !== 'ready'
        ? 'worker_unavailable' : readiness;
}

export function startWorkerIntakeReadiness(redis: Redis, workerId: string) {
    let mainWorkerStarted = false;
    // Until the first evaluation after the agent registry is loaded and the
    // main worker runs, any blocker would describe half-loaded configuration.
    // Report the worker as starting so intake defers work instead of skipping it.
    let readiness: AgentIntakeReadiness = 'worker_starting';
    let expiresAt = 0;
    let checking: Promise<void> | undefined;
    let rerun = false;
    let closing = false;

    const evaluate = async (): Promise<AgentIntakeReadiness> => {
        if (!mainWorkerStarted) return 'worker_starting';
        return checkWorkerIntakeReadiness(AgentRegistry.getInstance())
            .catch(error => {
                logger.warn({ error: (error as Error).message }, 'Could not check worker agent readiness');
                return 'worker_unavailable' as const;
            });
    };

    const refresh = (): void => {
        if (closing) return;
        if (checking) {
            rerun = true;
            return;
        }
        checking = evaluate()
            .then(async checkedReadiness => {
                if (closing) return;
                readiness = checkedReadiness;
                await publishAgentIntakeReadiness(redis, workerId, readiness);
                expiresAt = Date.now() + 90_000;
            })
            .catch(error => logger.warn({ error: (error as Error).message }, 'Could not publish worker agent readiness'))
            .finally(() => {
                checking = undefined;
                if (rerun) {
                    rerun = false;
                    refresh();
                }
            });
    };
    refresh();
    const interval = setInterval(refresh, 30_000);

    return {
        refresh,
        markMainWorkerStarted() {
            mainWorkerStarted = true;
            refresh();
        },
        isReady: () => readiness === 'ready' && Date.now() < expiresAt,
        close() {
            closing = true;
            clearInterval(interval);
            return publishAgentIntakeReadiness(redis, workerId, null);
        },
    };
}
