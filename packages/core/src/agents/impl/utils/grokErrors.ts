const failureMessages = {
    auth: 'Grok authentication failed. Check this agent’s sign-in or API key, then retry.',
    verification: 'Grok could not verify credentials. Check the connected account or API key, and make sure ProPR can reach xAI.',
    quota: 'Grok usage limit reached. Check the account usage before retrying.',
    model: 'Grok rejected the selected model. Choose a model available to this account and CLI.',
    config: 'Grok CLI rejected a launch option or configuration. Check the agent configuration and CLI version.',
} as const;

export type GrokFailure = keyof typeof failureMessages;

const codes: Readonly<Record<GrokFailure, readonly string[]>> = {
    auth: ['401', 'unauthenticated', 'unauthorized', 'authentication_error', 'auth_required', 'invalid_api_key'],
    verification: [],
    quota: ['429', 'rate_limit_exceeded', 'resource_exhausted', 'insufficient_quota', 'quota_exceeded'],
    model: ['model_not_found', 'invalid_model', 'unsupported_model', 'model_not_available'],
    config: ['invalid_config', 'configuration_error', 'unknown_argument'],
};

const patterns: ReadonlyArray<readonly [GrokFailure, RegExp]> = [
    ['auth', /^(?:401 unauthorized|authentication (?:failed|required)|session (?:has )?expired)[.!]?$/i],
    // Grok emits this same hint for missing or rejected credentials and for provider
    // transport failure: 2.0.21 on one line, 2.0.25 as the first line of a longer hint.
    ['verification', /^Not signed in\. To authenticate without a browser, (?:set XAI_API_KEY|run:)$/],
    ['quota', /^(?:429 too many requests|(?:rate limit|quota) exceeded|usage limit reached)[.!]?$/i],
    ['model', /^(?:(?:unknown|invalid|unsupported) model(?:[: ]+['"]?grok-[\w.-]+['"]?)?|model ['"]?grok-[\w.-]+['"]? (?:not found|is (?:unavailable|not available)))[.!]?$/i],
    ['config', /^(?:(?:invalid|failed to (?:load|parse|read)) (?:grok )?config(?:uration)?|unexpected argument ['"](?:--output-format|--permission-mode|--model|-m|--single|-p)['"] found|a value is required for ['"](?:--single <PROMPT>|-p)['"] but none was supplied)[.!]?$/i],
];

export function grokFailureMessage(kind: GrokFailure): string {
    return failureMessages[kind];
}

// Grok 2.0.25's complete multi-line hint in a native error envelope. Only this
// exact text is recognised, so provider-supplied multi-line text never matches.
const GROK_NOT_SIGNED_IN_HINT = 'Not signed in. To authenticate without a browser, run:\n  grok login --device-code\n\n'
    + 'Alternatively, set the XAI_API_KEY environment variable or run `grok login` on a machine with a browser.';

function failureCode(value: unknown): GrokFailure | undefined {
    if (typeof value !== 'string' && typeof value !== 'number') return undefined;
    const code = String(value).trim().toLowerCase();
    return (Object.keys(codes) as GrokFailure[]).find(kind => codes[kind].includes(code));
}

function failureLine(value: unknown): GrokFailure | undefined {
    if (typeof value !== 'string' || value.length > 256 || /[\r\n]/.test(value)) return undefined;
    // eslint-disable-next-line no-control-regex -- Strip terminal colors before checking the complete diagnostic line.
    const line = value.replace(/\u001b\[[0-9;]*m/g, '').trim().replace(/^error:\s*/i, '');
    return patterns.find(([, pattern]) => pattern.test(line))?.[0];
}

function failureRecord(record: Record<string, unknown>): GrokFailure | undefined {
    return failureCode(record.code) ?? failureCode(record.status) ?? failureCode(record.statusCode)
        ?? (record.message === GROK_NOT_SIGNED_IN_HINT ? 'verification' : failureLine(record.message));
}

/** Match a known native error category, never include the provider payload in the result. */
export function grokFailureFromRecord(record: Record<string, unknown>): GrokFailure | undefined {
    if (record.type !== 'error') return undefined;
    const nested = record.error;
    return failureRecord(record)
        ?? (nested && typeof nested === 'object' && !Array.isArray(nested)
            ? failureRecord(nested as Record<string, unknown>)
            : undefined);
}

export function grokFailureFromStderr(stderr: string): GrokFailure | undefined {
    const limit = 8192;
    const lines = stderr.slice(-limit).split(/\r?\n/);
    if (stderr.length > limit) lines.shift(); // Do not match the tail of a truncated line.
    for (const line of lines.slice(-32).reverse()) {
        const failure = failureLine(line);
        if (failure) return failure;
    }
    return undefined;
}
