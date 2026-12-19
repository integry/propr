/**
 * One-time bootstrap handoff of a provisioned runner machine's enrolment token.
 *
 * Some services can pass a new machine nothing but its boot script: cloud-init
 * user data, which the guest keeps on disk (`/var/lib/cloud/instance/`) and
 * the metadata service keeps serving to every process on the machine. A runner
 * provider of such a service puts a one-time bootstrap code in the boot
 * script instead of the enrolment token, and the boot script redeems the code
 * at `POST /api/runners/bootstrap` for the token, which it keeps in memory
 * and hands to `propr runner join` in that process's environment only.
 *
 * - The code is redeemed once: the row is deleted by the redemption, so the
 *   copy cloud-init keeps on disk is spent once the machine has booted, and a
 *   machine whose code someone else redeemed first fails to join (and is
 *   destroyed at the join timeout) instead of joining silently twice.
 * - The token is stored sealed with AES-256-GCM under a key derived from the
 *   code; only the code's SHA-256 is stored, so the table alone never yields
 *   a token.
 * - A handoff expires with its token.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { Knex } from 'knex';

export const RUNNER_BOOTSTRAP_TABLE = 'runner_bootstrap_handoffs';
const CODE_PREFIX = 'prbc_';
const CODE = /^prbc_[A-Za-z0-9_-]{43}$/;

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const keyOf = (code: string) => createHash('sha256').update('propr-runner-bootstrap\u0000').update(code).digest();

function seal(code: string, token: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', keyOf(code), iv);
    const sealed = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), sealed].map(part => part.toString('base64url')).join('.');
}

function unseal(code: string, value: string): string | null {
    const [iv, tag, sealed] = value.split('.').map(part => Buffer.from(part, 'base64url'));
    if (!iv || !tag || !sealed) return null;
    try {
        const decipher = createDecipheriv('aes-256-gcm', keyOf(code), iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(sealed), decipher.final()]).toString('utf8');
    } catch {
        return null;
    }
}

export interface RunnerBootstrapHandoffOptions { database: Knex; now?: () => number }

export class RunnerBootstrapHandoffs {
    private readonly database: Knex;
    private readonly now: () => number;

    constructor(options: RunnerBootstrapHandoffOptions) {
        this.database = options.database;
        this.now = options.now ?? Date.now;
    }

    /** Store `token` sealed for `ttlMs` and return the one-time code that redeems it. Expired handoffs are removed on the way. */
    async create(input: { runnerId: string; token: string; ttlMs: number }): Promise<{ code: string; expiresAt: number }> {
        const now = this.now();
        const code = `${CODE_PREFIX}${randomBytes(32).toString('base64url')}`;
        const expiresAt = now + input.ttlMs;
        await this.database.transaction(async trx => {
            await trx(RUNNER_BOOTSTRAP_TABLE).where('expires_at', '<=', now).delete();
            // A machine runner has one outstanding token: a retried provision's fresh token replaces the earlier handoff.
            await trx(RUNNER_BOOTSTRAP_TABLE).where({ runner_id: input.runnerId }).delete();
            await trx(RUNNER_BOOTSTRAP_TABLE).insert({ code_hash: sha256(code), runner_id: input.runnerId, sealed: seal(code, input.token), expires_at: expiresAt, created_at: now });
        });
        return { code, expiresAt };
    }

    /** The token a code hands off, once: null for a malformed, unknown, already redeemed or expired code. */
    async redeem(code: unknown): Promise<string | null> {
        if (typeof code !== 'string' || !CODE.test(code)) return null;
        const hash = sha256(code);
        const row = await this.database.transaction(async trx => {
            const found = await trx(RUNNER_BOOTSTRAP_TABLE).where({ code_hash: hash }).first() as { sealed: string; expires_at: number | string } | undefined;
            if (!found) return undefined;
            // Deleted before it is answered: a second redemption, concurrent or later, finds nothing.
            const deleted = await trx(RUNNER_BOOTSTRAP_TABLE).where({ code_hash: hash }).delete();
            return deleted === 1 ? found : undefined;
        });
        // Looked up by the SHA-256 of a 256-bit random code: nothing to compare in constant time.
        if (!row) return null;
        if (Number(row.expires_at) <= this.now()) return null;
        return unseal(code, row.sealed);
    }

    /** Remove a runner's outstanding handoff (its machine is destroyed). */
    async revoke(runnerId: string): Promise<void> {
        await this.database(RUNNER_BOOTSTRAP_TABLE).where({ runner_id: runnerId }).delete();
    }
}
