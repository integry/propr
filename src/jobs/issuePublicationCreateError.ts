const TRANSIENT_STATUS = new Set([408, 500, 502, 503, 504]);
const TRANSIENT_TRANSPORT = new Set([
    'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN',
    'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);

function statusOf(error: unknown): number | undefined {
    if (!error || typeof error !== 'object') return undefined;
    const failure = error as { status?: number; response?: { status?: number } };
    const status = failure.status ?? failure.response?.status;
    return Number.isInteger(status) ? status : undefined;
}

export function isDefinitiveCreateRejection(error: unknown): boolean {
    const status = statusOf(error);
    return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

export function isTransientCreateTransport(error: unknown): boolean {
    // Limit cause traversal; do not infer a transport failure from a message.
    for (let depth = 0; depth < 3 && error && typeof error === 'object'; depth++) {
        const status = statusOf(error);
        if (status !== undefined) return TRANSIENT_STATUS.has(status);
        const failure = error as { code?: string; cause?: unknown };
        if (typeof failure.code === 'string' && TRANSIENT_TRANSPORT.has(failure.code)) return true;
        error = failure.cause;
    }
    return false;
}

/** Emitted only after an unbound PR create and exact but inconclusive read-back. */
export class IssuePublicationCreateUncertain extends Error {
    readonly retryAt: number;

    constructor(notBefore = 0) {
        super('GitHub did not confirm the pull request after an interrupted create');
        this.retryAt = Math.max(Date.now() + 60_000, notBefore);
    }
}
