import { AGENT_RUNNERS_CONFIG_KEY, parseAgentRunnerDefinitions, type AgentRunnerDefinition } from '@propr/shared';
import type { Knex } from 'knex';
import logger from '../../utils/logger.js';
import { setAgentRunnerDefinitions } from './runtimeSelection.js';

/**
 * Operator-defined runners stored with the instance settings. Built-in runners
 * (`docker`, `sprites`, `fly-machines`) are synthesised from the environment
 * and never stored.
 */
export async function readAgentRunnerDefinitions(): Promise<AgentRunnerDefinition[]> {
    const { getConfigStrict } = await import('../../config/configStore.js');
    const { runners, errors } = parseAgentRunnerDefinitions(await getConfigStrict<unknown>(AGENT_RUNNERS_CONFIG_KEY, []));
    if (errors.length > 0) logger.warn({ errors }, 'Ignoring invalid stored agent runner definitions');
    return runners;
}

/**
 * Reload the operator-defined runners into this process. Instances of runners
 * whose definition changed or was removed are closed and rebuilt on next use.
 * A failed read keeps the definitions already loaded.
 */
export async function loadAgentRunnerDefinitions(): Promise<AgentRunnerDefinition[] | undefined> {
    try {
        const runners = await readAgentRunnerDefinitions();
        setAgentRunnerDefinitions(runners);
        return runners;
    } catch (error) {
        logger.error({ error: (error as Error).message }, 'Failed to load agent runner definitions; keeping the previous ones');
        return undefined;
    }
}

/** Validate and store the operator-defined runners; refuses the whole list when any entry is invalid. */
export async function saveAgentRunnerDefinitions(value: unknown): Promise<AgentRunnerDefinition[]> {
    const { runners, errors } = parseAgentRunnerDefinitions(value);
    if (errors.length > 0) throw new Error(`Invalid agent runner definitions: ${errors.join('; ')}`);
    const { saveConfig } = await import('../../config/configStore.js');
    if (!await saveConfig(AGENT_RUNNERS_CONFIG_KEY, runners)) throw new Error('Could not save agent runner definitions');
    return runners;
}

/** One transactional edit of the runner list. The first write reserves SQLite's writer; other DBs lock the config row. */
export async function mutateAgentRunnerDefinitions<T>(
    database: Knex,
    edit: (runners: AgentRunnerDefinition[]) => { value: T; changed: boolean },
): Promise<{ value: T; changed: boolean }> {
    const { getConfigWithClient, saveConfig } = await import('../../config/configStore.js');
    return database.transaction(async trx => {
        await trx('system_configs').insert({
            key: AGENT_RUNNERS_CONFIG_KEY, value: '[]', created_at: trx.fn.now(), updated_at: trx.fn.now(),
        }).onConflict('key').ignore();
        if (trx.client.config.client !== 'better-sqlite3' && trx.client.config.client !== 'sqlite3') {
            await trx('system_configs').where({ key: AGENT_RUNNERS_CONFIG_KEY }).forUpdate().first('key');
        }
        const { runners, errors } = parseAgentRunnerDefinitions(await getConfigWithClient<unknown>(AGENT_RUNNERS_CONFIG_KEY, [], trx, true));
        if (errors.length > 0) throw new Error(`Invalid agent runner definitions: ${errors.join('; ')}`);
        const result = edit(runners);
        if (result.changed) {
            const checked = parseAgentRunnerDefinitions(runners);
            if (checked.errors.length > 0) throw new Error(`Invalid agent runner definitions: ${checked.errors.join('; ')}`);
            await saveConfig(AGENT_RUNNERS_CONFIG_KEY, checked.runners, trx);
        }
        return result;
    });
}
