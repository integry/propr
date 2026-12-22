import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { startupStep } from '../startupStep.js';
import { sealExtensionSecrets, unsealExtensionSecrets } from '../../../extensions/privateSecrets.js';
import { spritesAdmissionIdentity } from './spritesAdmission.js';

// Not a legal plugin id. These rows inherit native export's plugin-secret stripping.
const owner = '$runtime:sprites';
const pointer = 'active';
type Fields = Record<string, string>;
export type SpriteCredential = { token?: string; source: 'settings' | 'environment' | 'none'; identity?: string; revision: string; organization?: string; fallbackChanged?: 'changed' | 'removed' };
type SpriteCredentialState = SpriteCredential & { environmentIdentity?: string; clearedPrefix?: string };
export const environmentSpriteToken = (env: NodeJS.ProcessEnv) => env.PROPR_SPRITES_TOKEN?.trim() || env.SPRITES_TOKEN?.trim() || undefined;
export const spriteEnvironmentCredential = (env: NodeJS.ProcessEnv): SpriteCredential => {
    const token = environmentSpriteToken(env);
    return { token, source: token ? 'environment' : 'none', revision: '', identity: token ? spritesAdmissionIdentity(token) : undefined };
};
export class SpriteCredentialError extends Error {
    constructor(readonly status: number, message: string) { super(message); }
}
export class SpriteCredentialStore {
    constructor(private readonly db: Knex, private readonly env: NodeJS.ProcessEnv) {}
    private rows(client: Knex, key: string) { return client('plugin_secrets').where({ plugin_id: owner, connection_name: key }); }
    private async aad(client: Knex, key: string) {
        const row = await client('extension_instance_identity').where({ id: 1 }).first('instance_id');
        if (!row?.instance_id) throw new Error('Instance credential identity unavailable');
        return `runtime/sprites/${row.instance_id}/${key}`;
    }
    private async read(key: string, client = this.db): Promise<Fields | undefined> {
        const row = await this.rows(client, key).first('sealed');
        return row ? unsealExtensionSecrets(row.sealed, await this.aad(client, key), this.env) : undefined;
    }
    private async write(key: string, value: Fields, actor: string, client: Knex) {
        const sealed = sealExtensionSecrets(value, await this.aad(client, key), this.env);
        const row = { plugin_id: owner, connection_name: key, sealed, set_at: Date.now(), set_by: actor };
        await client('plugin_secrets').insert(row).onConflict(['plugin_id', 'connection_name']).merge();
    }
    // A changed fallback is not trusted by the runtime, but it does not prevent
    // Settings from reading the durable organization and compare-and-save revision.
    async current(client = this.db): Promise<SpriteCredentialState> {
        const environment = spriteEnvironmentCredential(this.env);
        const environmentIdentity = environment.identity;
        const value = await this.read(pointer, client);
        if (!value) return { ...environment, environmentIdentity };
        if (!value.revision || !value.identity) throw new Error('Invalid Sprite credential state');
        const fallbackChanged = !value.token && (environmentIdentity ?? '') !== (value.fallback ?? '')
            ? environmentIdentity ? 'changed' : 'removed'
            : undefined;
        const token = value.token || (fallbackChanged ? undefined : environment.token);
        return { token, source: value.token ? 'settings' : token ? 'environment' : 'none', revision: value.revision,
            identity: value.identity, organization: value.organization || undefined, fallbackChanged, environmentIdentity, clearedPrefix: value.clearedPrefix || undefined };
    }
    async checkAuthority(check: (client: Knex) => Promise<void>) { await check(this.db); }
    async save(before: SpriteCredentialState, change: { token: string | null; organization: string; actor: string; clearedPrefix?: string; verifiedFallback?: string }, check: (client: Knex) => Promise<void>): Promise<void> {
        const { token, organization, actor, clearedPrefix, verifiedFallback } = change;
        await this.db.transaction(async trx => {
            await check(trx);
            const now = await this.current(trx);
            if (now.revision !== before.revision || now.environmentIdentity !== before.environmentIdentity || now.token !== before.token) throw new SpriteCredentialError(409, 'The token changed during verification. Refresh and retry.');
            const identity = now.identity || (token && spritesAdmissionIdentity(token));
            if (!identity) throw new SpriteCredentialError(409, 'No Sprites token to clear.');
            // Never stamp an environment value as trusted merely because a saved
            // token was set. Clear verifies the exact fallback before promoting it.
            const fallback = !token && verifiedFallback ? spritesAdmissionIdentity(verifiedFallback) : '';
            if (!token && fallback !== (now.environmentIdentity ?? '')) throw new SpriteCredentialError(409, 'The environment token changed during verification. Refresh and retry.');
            await this.write(pointer, { token: token ?? '', organization, identity, revision: randomUUID(), fallback, ...(clearedPrefix && { clearedPrefix }) }, actor, trx);
            const action = token ? 'set_token' : before.fallbackChanged ? 'verify_environment' : 'clear_token';
            await trx('plugin_audit').insert({ plugin_id: owner, action, actor, at: Date.now(), detail: '{}' });
        });
    }
    /** A separate sealed, per-execution copy lives only until the provider confirms removal.
     * Hash binds the credential to the exact run, never just a pooled Sprite name. */
    async attach(raw: string, token: string, signal: AbortSignal, attach: (handle: string) => Promise<void>) {
        const key = this.runKey(raw);
        await this.write(key, { token }, 'worker', this.db);
        try { await startupStep(signal, () => attach('pinned/' + raw)); }
        catch (error) {
            // The caller cannot upload or open a start gate before this returns.
            // Even an ambiguous ledger attach cannot refer to an execution that started.
            await this.write(key, { done: 'yes' }, 'worker', this.db);
            throw error;
        }
    }
    private runKey(raw: string) { return 'run:' + createHash('sha256').update(raw).digest('hex'); }
    async recover(handle: string, remove: (token: string, raw: string) => Promise<void>): Promise<void> {
        if (!handle.startsWith('pinned/')) {
            const token = environmentSpriteToken(this.env);
            const state = await this.read(pointer);
            // Before the first Settings write, legacy handles did not carry a
            // credential. Once we have an identity, do not accept absence in a
            // different environment credential as evidence of removal.
            if (!token || (state && spritesAdmissionIdentity(token) !== state.identity)) throw new Error('Original environment credential unavailable for legacy Sprite execution');
            try { return await remove(token, handle); }
            catch { throw new Error('Could not confirm removal with the original Sprite credential. Keep it valid and retry cleanup.'); }
        }
        const raw = handle.slice(7);
        const key = this.runKey(raw);
        const value = await this.read(key);
        if (value?.done === 'yes') return;
        if (!value?.token) throw new Error('Original Sprite execution credential unavailable');
        try { await remove(value.token, raw); }
        catch { throw new Error('Could not confirm removal with the original Sprite credential. Keep it valid and retry cleanup.'); }
        // Do not infer completion from a missing row. A token-free tombstone makes
        // repeated cleanup safe after a crash between provider and ledger acknowledgement.
        await this.write(key, { done: 'yes' }, 'worker', this.db);
    }
}
export async function instanceSpriteCredentials() {
    const { db } = await import('../../../db/connection.js');
    return new SpriteCredentialStore(db, process.env);
}
