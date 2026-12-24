import { createHmac } from 'node:crypto';
import { validateSessionSecret } from '@propr/shared';

export type ProviderAccountFingerprint = (domain: 'credential' | 'configuration' | 'legacy-account' | 'tank-proof' | 'free-context' | 'account-key' | 'binding', value: string | Buffer) => string;

/** Native account pins rely on the same stable private trust root as the
 * other credential-custody services. A domain-specific HMAC key is derived
 * once per reading; neither it nor its root is persisted or returned. */
export function createProviderAccountFingerprint(environment: NodeJS.ProcessEnv = process.env): ProviderAccountFingerprint | undefined {
    const root = environment.PROPR_CREDENTIAL_ENCRYPTION_KEY?.trim()
        || environment.SYSTEM_TASK_SECRET?.trim() || environment.SESSION_SECRET?.trim();
    // Never use a publicly documented placeholder, weak root, or process-local
    // random fallback: workers must verify the same durable account binding.
    if (!root || validateSessionSecret(root)) return undefined;
    const key = createHmac('sha256', root).update('propr.provider-account-context.v2').digest();
    return (domain, value) => createHmac('sha256', key).update(domain).update('\0').update(value).digest('hex');
}
