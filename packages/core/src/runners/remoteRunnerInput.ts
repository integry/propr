import {
    AGENT_RUNNER_ID_PATTERN,
    REMOTE_RUNNER_KIND_PATTERN,
    REMOTE_RUNNER_LABEL_PATTERN,
    REMOTE_RUNNER_MAX_LABELS,
    REMOTE_RUNNER_NAME_MAX_LENGTH,
    RUNNER_ENROLMENT_TOKEN_MAX_TTL_MS,
    RUNNER_ENROLMENT_TOKEN_TTL_MS,
    isBuiltInAgentRunnerId
} from '@propr/shared';
import { randomBytes } from 'node:crypto';

/** Minimum enrolment token lifetime an administrator may request. */
const MIN_TOKEN_TTL_MS = 60_000;

export class RemoteRunnerError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly code: string
    ) {
        super(message);
        this.name = 'RemoteRunnerError';
    }
}

export function invalid(message: string, code: string): RemoteRunnerError {
    return new RemoteRunnerError(message, 400, code);
}

export function normalizeName(value: unknown): string {
    const name = typeof value === 'string' ? value.trim() : '';
    // eslint-disable-next-line no-control-regex
    if (!name || name.length > REMOTE_RUNNER_NAME_MAX_LENGTH || /[\u0000-\u001f\u007f]/.test(name)) {
        throw invalid(`name must be 1 to ${REMOTE_RUNNER_NAME_MAX_LENGTH} printable characters`, 'INVALID_RUNNER_NAME');
    }
    return name;
}

export function normalizeId(value: unknown): string {
    if (value === undefined || value === null || value === '') return `runner-${randomBytes(4).toString('hex')}`;
    const id = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!AGENT_RUNNER_ID_PATTERN.test(id)) {
        throw invalid('id must start with a letter and contain at most 32 lowercase letters, digits or hyphens', 'INVALID_RUNNER_ID');
    }
    if (isBuiltInAgentRunnerId(id)) throw invalid(`"${id}" is a built-in runner id`, 'INVALID_RUNNER_ID');
    return id;
}

export function normalizeKind(value: unknown): string {
    if (value === undefined || value === null || value === '') return 'remote';
    const kind = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!REMOTE_RUNNER_KIND_PATTERN.test(kind)) {
        throw invalid('kind must start with a letter and contain at most 32 lowercase letters, digits or hyphens', 'INVALID_RUNNER_KIND');
    }
    return kind;
}

export function normalizeLabels(value: unknown): string[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > REMOTE_RUNNER_MAX_LABELS
        || !value.every(label => typeof label === 'string' && REMOTE_RUNNER_LABEL_PATTERN.test(label.trim()))) {
        throw invalid(`labels must be a list of at most ${REMOTE_RUNNER_MAX_LABELS} labels such as "gpu" or "region:eu"`, 'INVALID_RUNNER_LABELS');
    }
    return [...new Set(value.map(label => label.trim()))];
}

export function normalizeTtl(value: unknown): number {
    if (value === undefined || value === null) return RUNNER_ENROLMENT_TOKEN_TTL_MS;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < MIN_TOKEN_TTL_MS || value > RUNNER_ENROLMENT_TOKEN_MAX_TTL_MS) {
        throw invalid(`The enrolment token lifetime must be between ${MIN_TOKEN_TTL_MS / 1000} seconds and ${RUNNER_ENROLMENT_TOKEN_MAX_TTL_MS / 1000} seconds`, 'INVALID_ENROLMENT_TOKEN_TTL');
    }
    return Math.trunc(value);
}

export function optionalText(value: unknown, field: string): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || !value.trim() || value.length > 200) throw invalid(`${field} must be a string of at most 200 characters`, 'INVALID_RUNNER_PROVIDER');
    return value.trim();
}
