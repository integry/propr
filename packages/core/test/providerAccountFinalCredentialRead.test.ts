import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import knex from 'knex';
import type { Agent, AgentConfig } from '../src/agents/types.js';

// Model an asynchronous password KDF that yields after it has consumed the
// credential, letting a real auth-store write interleave before its result.
// This helper remains valid for usage probes but native account pins must not
// call it after the last read. A controlled yield makes the old failure
// reproducible without depending on CPU speed or any timer threshold.
let interleave: (() => void) | undefined;
await mock.module('../src/services/accountUsageTokenDigest.js', { namedExports: {
    accountUsageTokenDigest: async () => {
        if (interleave) {
            await new Promise<void>(resolve => setImmediate(resolve));
            interleave();
        }
        return 'fixture-digest-from-asynchronous-probe';
    },
} });
const { providerAccountCredentialContext } = await import('../src/services/providerAccountCredentialContext.js');
const { SyntheticRoutingService } = await import('../src/services/syntheticRoutingService.js');
const { projectProviderAccountGroups } = await import('../src/config/providerAccountGroups.js');
const { up: migrateBindings } = await import('../src/db/migrations/20261224010000_provider_account_task_bindings.js');
const { up: migrateCursors } = await import('../src/db/migrations/20260830000000_create_synthetic_routing_cursors.js');
const { db: globalDb } = await import('../src/db/connection.js');
after(() => globalDb.destroy());

test('a native Pi task cannot invoke a changed login through an async digest after the final credential read', async t => {
    const home = mkdtempSync(path.join(tmpdir(), 'propr-native-credential-final-read-'));
    const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    t.after(async () => { interleave = undefined; await db.destroy(); rmSync(home, { recursive: true, force: true }); });
    await db.schema.createTable('tasks', table => table.string('task_id').primary());
    await migrateBindings(db); await migrateCursors(db);
    await db('tasks').insert({ task_id: 'pinned-fixture' });
    const model = 'pi-anthropic/claude-opus-5-6';
    const config: AgentConfig = { id: 'pi-fixture', alias: 'pi-fixture', type: 'pi', enabled: true,
        configPath: home, dockerImage: 'fixture', supportedModels: [model], defaultModel: model };
    const auth = path.join(home, 'auth.json');
    const save = (refresh: string) => writeFileSync(auth, JSON.stringify({ anthropic: { type: 'oauth', refresh } }));
    const original = 'synthetic-old-login', replacement = 'synthetic-new-login';
    save(original);
    const deps = { env: { SESSION_SECRET: 'synthetic-private-root-for-final-credential-read' } };
    let usedLogin: string | undefined, finalReads = 0, confirming = false;
    const physical = { config, healthCheck: async () => true,
        analyze: async () => { usedLogin = JSON.parse(readFileSync(auth, 'utf8')).anthropic.refresh; return { success: true, response: '', modelUsed: model, executionTimeMs: 1 }; },
        executeTask: async () => ({ success: true, logs: '', modifiedFiles: [], modelUsed: model, executionTimeMs: 1 }),
    } satisfies Agent;
    const router = new SyntheticRoutingService({ database: db, loadSyntheticConfigs: async () => projectProviderAccountGroups(['pi'], [config], []),
        getDirectAgent: alias => alias === config.alias ? physical : undefined,
        accountReady: async () => true, aliasCapacity: async () => true,
        accountCredentialContext: (agent, selectedModel) => {
            if (confirming && ++finalReads === 2) interleave = () => save(replacement);
            return providerAccountCredentialContext(agent, selectedModel, deps);
        }, usageSnapshotProvider: { getSnapshot: async () => null },
    });
    const session = router.begin({ requestedAgentAlias: 'accounts-pi', requestedModel: model, requiredTokens: 0, taskId: 'pinned-fixture' });
    const prior = await session.select();
    const bound = await db('provider_account_task_bindings').first('scope_key');
    assert.ok(bound?.scope_key); assert.equal(bound.scope_key, prior.physicalAccountScope);
    confirming = true;
    await session.analyze('fixture');
    assert.equal(finalReads, 2);
    assert.equal(usedLogin, original, 'the physical call must not see a different credential than the durable pin');
    assert.equal((await providerAccountCredentialContext(config, model, deps))?.scope, bound.scope_key);
    // Normal reauthentication still changes scope, so a later retry is fenced.
    interleave = undefined; confirming = false; save(replacement);
    assert.notEqual((await providerAccountCredentialContext(config, model, deps))?.scope, bound.scope_key);
    await assert.rejects(router.begin({ requestedAgentAlias: 'accounts-pi', requestedModel: model, requiredTokens: 0, taskId: 'pinned-fixture' }).select(), /bound provider account/);
});
