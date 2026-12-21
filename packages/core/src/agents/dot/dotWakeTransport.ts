import nodemailer from 'nodemailer';

const SUBJECT = 'ProPR queue wake';
const MESSAGE = 'Check the ProPR queue for new work.';
const TIMEOUT_MS = 10_000;
const TOTAL_TIMEOUT_MS = 20_000;

// Accept only a single literal address, never a display name, group, quoted local part,
// list, or control characters. Restrict recipients to the Dotmail service boundary.
const LOCAL = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/i;
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function mailbox(value: unknown): string | null {
    if (typeof value !== 'string' || value.length > 254 || /\s/.test(value)) return null;
    const [local, domain, extra] = value.split('@');
    return local && local.length <= 64 && domain && extra === undefined && LOCAL.test(local) && HOST.test(domain)
        ? `${local}@${domain.toLowerCase()}` : null;
}

export function normalizeDotWakeRecipient(value: unknown): string | null {
    const address = mailbox(value);
    return address?.endsWith('@dotmail.com') ? address : null;
}

function readRelay(env: NodeJS.ProcessEnv) {
    const { DOT_WAKE_SMTP_HOST: host, DOT_WAKE_SMTP_USER: user, DOT_WAKE_SMTP_PASSWORD: pass } = env;
    const sender = mailbox(env.DOT_WAKE_FROM);
    const portText = env.DOT_WAKE_SMTP_PORT ?? '587';
    const port = Number(portText);
    if (!host || host.length > 253 || /\s/.test(host) || !HOST.test(host) || !/^\d{1,5}$/.test(portText)
        || port < 1 || port > 65535 || !sender || !user?.trim() || !pass?.trim() || /\p{Cc}/u.test(user + pass)) return null;
    const secure = port === 465;
    return {
        sender,
        options: {
            host,
            port,
            secure,
            requireTLS: !secure,
            tls: { minVersion: 'TLSv1.2' as const, rejectUnauthorized: true },
            auth: { user, pass },
            forceAuth: true,
            disableFileAccess: true,
            disableUrlAccess: true,
            connectionTimeout: TIMEOUT_MS,
            greetingTimeout: TIMEOUT_MS,
            socketTimeout: TIMEOUT_MS,
        },
    };
}

/** Configuration hint only. This does not contact the relay or verify that it owns the sender. */
export function dotWakeRelayFrom(env = process.env): string | null {
    return readRelay(env)?.sender ?? null;
}

export async function sendDotWakeEmail(recipient: string): Promise<void> {
    const address = normalizeDotWakeRecipient(recipient);
    const relay = readRelay(process.env);
    if (!address || !relay) throw new Error('Dot wake email is not configured');
    try {
        const sender = relay.sender;
        const info = await nodemailer.createTransport(relay.options).sendMail({
            from: sender,
            to: address,
            envelope: { from: sender, to: [address] },
            subject: SUBJECT,
            text: MESSAGE,
            signal: AbortSignal.timeout(TOTAL_TIMEOUT_MS),
        });
        if (info.accepted.length !== 1 || info.accepted[0] !== address || info.rejected.length) {
            throw new Error('Relay did not accept the Dot wake email recipient');
        }
    } catch {
        // Provider errors can contain relay credentials, recipients and SMTP response text.
        // Do not leak them via the queue or worker logs.
        throw new Error('Dot wake email delivery failed');
    }
}
