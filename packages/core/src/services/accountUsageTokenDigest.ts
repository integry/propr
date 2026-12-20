import { scrypt } from 'node:crypto';
import { promisify } from 'node:util';
import { usageTokenDigestInput } from './agentTankBundledProof.js';

const asyncScrypt = promisify(scrypt);
const digest = async (token: string) => (await asyncScrypt(...usageTokenDigestInput(token)) as Buffer).toString('hex');

/** A scan may resolve many aliases while other requests are also reading usage.
 * Bound native jobs process-wide; identical in-flight tokens share only the
 * calculation, never the caller's account revision or a cached identity. */
export function createUsageTokenDigester(derive = digest) {
    const pending = new Map<string, Promise<string>>();
    const waiting: Array<() => void> = [];
    let active = 0;
    async function run(token: string): Promise<string> {
        if (active < 2) active++;
        else await new Promise<void>(resolve => waiting.push(resolve));
        try { return await derive(token); }
        finally {
            const next = waiting.shift();
            if (next) next(); // Hand off this slot, even on failure.
            else active--;
        }
    }
    return (token: string): Promise<string> => {
        const existing = pending.get(token);
        if (existing) return existing;
        const result = run(token).finally(() => pending.delete(token));
        pending.set(token, result);
        return result;
    };
}

export const accountUsageTokenDigest = createUsageTokenDigester();
